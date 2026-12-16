// Remote macOS keep-awake controller: holds a single lightweight `caffeinate -i`
// process bound to an SSH exec channel while >= 1 pane on a connected remote
// macOS host is working, releases after a 60-second grace period once zero
// panes are working, and releases immediately on disconnect, host removal,
// disabled user preference, or app quit. Never runs on Linux, local, or demo
// hosts, never requires sudo, and never edits system settings.

import type { HostView } from "../shared/ipc-contract";

/** Delay before releasing remote keep-awake after the last working pane finishes. */
export const remoteKeepAwakeGraceMs = 60_000;

/**
 * Bound to the SSH exec channel via `/bin/cat` reading stdin: when the SSH
 * channel closes (gracefully or on disconnect), `/bin/cat` hits EOF and exits,
 * causing `caffeinate -i` to release its idle-sleep assertion immediately with
 * zero orphan processes. The leading `uname -s` check provides defense-in-depth
 * so non-macOS hosts exit immediately without running caffeinate.
 */
export const remoteKeepAwakeCommand =
  '[ "$(uname -s)" = Darwin ] && [ -x /usr/bin/caffeinate ] && exec /usr/bin/caffeinate -i /bin/cat >/dev/null 2>&1';

export interface KeepAwakeHandle {
  close(): void;
}

export interface KeepAwakeClock {
  setTimeout(callback: () => void, delayMs: number): ReturnType<typeof setTimeout>;
  clearTimeout(timer: ReturnType<typeof setTimeout>): void;
}

export interface KeepAwakeHostInput {
  readonly id: string;
  readonly kind: HostView["kind"];
  readonly state: HostView["state"];
  readonly platform: string | null;
  readonly doctorOs?: string | null;
  readonly connection?: number;
  readonly workingCount: number;
}

export interface RemoteKeepAwakeOptions {
  /** Opens a channel-bound remote exec hold; returns null when unavailable. */
  readonly startHold: (hostId: string, command: string, onExit: () => void) => Promise<KeepAwakeHandle | null>;
  /** Grace period after workingCount drops to 0 (default 60_000 ms). */
  readonly graceMs?: number;
  /** User preference toggle (default true). */
  readonly enabled?: boolean;
  /** Injectable timer scheduler for deterministic unit tests. */
  readonly clock?: KeepAwakeClock;
}

const defaultClock: KeepAwakeClock = {
  setTimeout: (callback, delayMs) => setTimeout(callback, delayMs),
  clearTimeout: (timer) => clearTimeout(timer),
};

/**
 * True only for remote SSH hosts that are known to be macOS or have not yet
 * reported a non-macOS platform (in which case the remote command itself guards
 * on `uname -s = Darwin`). Always false for local, demo, and Linux hosts.
 */
export function isRemoteMacHost(host: Pick<KeepAwakeHostInput, "kind" | "platform" | "doctorOs">): boolean {
  if (host.kind !== "ssh") return false;
  const raw = (host.platform ?? host.doctorOs ?? "").trim().toLowerCase();
  if (raw === "") return true;
  return raw === "macos" || raw === "darwin";
}

/** Counts distinct panes currently in `working` state on a host snapshot. */
export function workingPaneCount(host: Pick<HostView, "topology">): number {
  const topology = host.topology;
  if (topology === null) return 0;
  const working = new Set<string>();
  for (const agent of topology.agents) {
    if (agent.agentStatus === "working") working.add(agent.paneID);
  }
  for (const pane of topology.panes) {
    if (pane.agentStatus === "working") working.add(pane.paneID);
  }
  return working.size;
}

export function keepAwakeHostInput(host: HostView): KeepAwakeHostInput {
  return {
    id: host.id,
    kind: host.kind,
    state: host.state,
    platform: host.platform,
    doctorOs: host.doctor?.os ?? null,
    connection: host.connection,
    workingCount: workingPaneCount(host),
  };
}

interface HostHoldState {
  generation: number;
  connection: number;
  handle: KeepAwakeHandle | null;
  starting: boolean;
  graceTimer: ReturnType<typeof setTimeout> | null;
  lastWorking: number;
}

export class RemoteKeepAwakeController {
  private readonly graceMs: number;
  private readonly clock: KeepAwakeClock;
  private readonly holds = new Map<string, HostHoldState>();
  /** Monotonic generation across all state lifecycles so replaced states never collide. */
  private nextGeneration = 0;
  /** Connection key where the remote hold exited immediately (e.g. non-macOS or no caffeinate). */
  private readonly unsupportedConnection = new Map<string, number>();
  private enabled: boolean;
  private closed = false;
  private lastSnapshots: readonly KeepAwakeHostInput[] = [];

  constructor(private readonly options: RemoteKeepAwakeOptions) {
    this.graceMs = options.graceMs ?? remoteKeepAwakeGraceMs;
    this.enabled = options.enabled ?? true;
    this.clock = options.clock ?? defaultClock;
  }

  get isEnabled(): boolean {
    return this.enabled;
  }

  /** Enables or disables remote keep-awake; disabling immediately releases all holds. */
  setEnabled(enabled: boolean): void {
    if (this.closed || this.enabled === enabled) return;
    this.enabled = enabled;
    if (!enabled) {
      this.releaseAll();
      return;
    }
    this.observe(this.lastSnapshots);
  }

  /** Active or starting host IDs (for diagnostics and unit tests). */
  activeHostIds(): string[] {
    return [...this.holds.keys()];
  }

  /** True when `hostId` currently has an active or starting keep-awake hold. */
  isHolding(hostId: string): boolean {
    return this.holds.has(hostId);
  }

  /** Observes HostRegistry HostView snapshots. */
  observeHosts(hosts: readonly HostView[]): void {
    this.observe(hosts.map(keepAwakeHostInput));
  }

  /** Observes normalized host states and acquires, debounces, or releases holds. */
  observe(hosts: readonly KeepAwakeHostInput[]): void {
    if (this.closed) return;
    this.lastSnapshots = hosts;
    if (!this.enabled) {
      this.releaseAll();
      return;
    }

    const seen = new Set<string>();
    for (const host of hosts) {
      seen.add(host.id);
      const connection = host.connection ?? 0;
      if (host.state !== "connected" || !isRemoteMacHost(host)) {
        this.releaseHost(host.id);
        continue;
      }

      const existing = this.holds.get(host.id);
      if (existing !== undefined && existing.connection !== connection) {
        // Reconnected on a new session: drop any stale hold from the previous connection.
        this.releaseHost(host.id);
      }

      if (host.workingCount >= 1) {
        if (this.unsupportedConnection.get(host.id) === connection) continue;
        this.acquireOrKeep(host.id, connection, host.workingCount);
      } else {
        this.scheduleGraceRelease(host.id);
      }
    }

    for (const hostId of this.holds.keys()) {
      if (!seen.has(hostId)) {
        this.releaseHost(hostId);
        this.unsupportedConnection.delete(hostId);
      }
    }
  }

  /** Immediately releases a host's hold on disconnect or removal. */
  releaseHost(hostId: string): void {
    const state = this.holds.get(hostId);
    if (state === undefined) return;
    this.holds.delete(hostId);
    state.generation = ++this.nextGeneration;
    if (state.graceTimer !== null) {
      this.clock.clearTimeout(state.graceTimer);
      state.graceTimer = null;
    }
    const handle = state.handle;
    state.handle = null;
    state.starting = false;
    try {
      handle?.close();
    } catch {
      // Best-effort channel close.
    }
  }

  /** Releases all active holds and clears all grace timers (e.g. on app quit). */
  releaseAll(): void {
    for (const hostId of this.holds.keys()) {
      this.releaseHost(hostId);
    }
  }

  close(): void {
    if (this.closed) return;
    this.closed = true;
    this.releaseAll();
    this.unsupportedConnection.clear();
  }

  private acquireOrKeep(hostId: string, connection: number, workingCount: number): void {
    const existing = this.holds.get(hostId);
    if (existing !== undefined) {
      existing.lastWorking = workingCount;
      if (existing.graceTimer !== null) {
        this.clock.clearTimeout(existing.graceTimer);
        existing.graceTimer = null;
      }
      if (existing.handle !== null || existing.starting) return;
    }

    const state: HostHoldState = existing ?? {
      generation: 0,
      connection,
      handle: null,
      starting: false,
      graceTimer: null,
      lastWorking: workingCount,
    };
    const gen = ++this.nextGeneration;
    state.generation = gen;
    state.connection = connection;
    state.starting = true;
    state.lastWorking = workingCount;
    this.holds.set(hostId, state);

    const onExit = (): void => {
      const current = this.holds.get(hostId);
      if (current !== state || current.generation !== gen) return;
      this.holds.delete(hostId);
      if (current.graceTimer !== null) {
        this.clock.clearTimeout(current.graceTimer);
        current.graceTimer = null;
      }
      current.handle = null;
      current.starting = false;
      // Avoid tight-looping if remote host exited immediately (e.g. non-macOS).
      this.unsupportedConnection.set(hostId, connection);
    };

    void this.options.startHold(hostId, remoteKeepAwakeCommand, onExit).then(
      (handle) => {
        const current = this.holds.get(hostId);
        if (this.closed || !this.enabled || current !== state || current.generation !== gen) {
          // Released or superseded while starting: close immediately so no orphan remains.
          try {
            handle?.close();
          } catch {
            // Best-effort close.
          }
          return;
        }
        current.starting = false;
        if (handle === null) {
          this.holds.delete(hostId);
          return;
        }
        current.handle = handle;
      },
      () => {
        const current = this.holds.get(hostId);
        if (current === state && current.generation === gen) {
          if (current.graceTimer !== null) {
            this.clock.clearTimeout(current.graceTimer);
            current.graceTimer = null;
          }
          this.holds.delete(hostId);
        }
      },
    );
  }

  private scheduleGraceRelease(hostId: string): void {
    const state = this.holds.get(hostId);
    if (state === undefined) return;
    state.lastWorking = 0;
    if (state.graceTimer !== null) return;
    const gen = state.generation;
    state.graceTimer = this.clock.setTimeout(() => {
      const current = this.holds.get(hostId);
      if (current !== state || current.generation !== gen) return;
      current.graceTimer = null;
      if (current.lastWorking === 0) {
        this.releaseHost(hostId);
      }
    }, this.graceMs);
  }
}
