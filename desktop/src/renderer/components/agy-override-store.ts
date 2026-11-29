// The renderer's in-memory copy of each machine's Antigravity CLI shell
// auto-compact override (AGY_CLI_AUTO_COMPACT_OVERRIDE), kept per machine and
// connection. Main reads it once per connection when an Antigravity pane's
// context ring first shows, again after a reconnect, and again when the ring's
// card is opened and the kept answer is older than 10 minutes. Nothing is
// written to disk or logged.

import type { AgyCompactOverrideChange, AgyCompactOverrideView, HerdrDesktopBridge } from "../../shared/ipc-contract";

type OverrideBridge = Pick<HerdrDesktopBridge, "agyCompactOverride" | "onAgyCompactOverride">;

function isAgyOverrideView(value: unknown): value is AgyCompactOverrideView {
  if (typeof value !== "object" || value === null) return false;
  const candidate = value as Record<string, unknown>;
  if (typeof candidate["connection"] !== "string") return false;
  const limit = candidate["limit"];
  return limit === null || (typeof limit === "number" && Number.isFinite(limit) && limit > 0);
}

export class AgyOverrideStore {
  private readonly entries = new Map<string, AgyCompactOverrideView>();
  /** The connection last requested via ensure/cardOpened for each machine. */
  private readonly requested = new Map<string, string>();
  private readonly asked = new Set<string>();
  /** How many pushed updates main sent for each machine; an older invoke reply yields to a newer push. */
  private readonly told = new Map<string, number>();
  private readonly listeners = new Set<() => void>();
  private revision = 0;
  private detach: (() => void) | null = null;

  constructor(private readonly bridge: () => OverrideBridge | undefined) {}

  subscribe = (listener: () => void): (() => void) => {
    this.listeners.add(listener);
    return () => this.listeners.delete(listener);
  };

  version = (): number => this.revision;

  private changed(): void {
    this.revision += 1;
    for (const listener of Array.from(this.listeners)) listener();
  }

  /** The override in tokens for `hostId` on `connection`, or null when not read for that connection or not set. */
  limit(hostId: string, connection: string | null): number | null {
    if (connection === null) return null;
    const entry = this.entries.get(hostId);
    if (entry === undefined || entry.connection !== connection) return null;
    return entry.limit;
  }

  /** Asks main for the machine's override once per machine and connection when an Antigravity ring shows. */
  ensure(hostId: string, connection: string | null): void {
    if (connection === null) return;
    const bridge = this.bridge();
    if (bridge?.agyCompactOverride === undefined) return;
    if (this.requested.get(hostId) === connection) return;
    this.requested.set(hostId, connection);
    this.ask(bridge, hostId, connection, bridge.agyCompactOverride(hostId, false));
  }

  /** Tells main the ring's card was opened (main re-reads if the kept answer is older than 10 minutes). */
  cardOpened(hostId: string, connection: string | null): void {
    if (connection === null) return;
    const bridge = this.bridge();
    if (bridge?.agyCompactOverride === undefined) return;
    this.requested.set(hostId, connection);
    this.ask(bridge, hostId, connection, bridge.agyCompactOverride(hostId, true));
  }

  private ask(bridge: OverrideBridge, hostId: string, connection: string, answer: Promise<AgyCompactOverrideView | null>): void {
    this.listen(bridge);
    this.asked.add(hostId);
    const told = this.told.get(hostId) ?? 0;
    const newest = (): boolean => (this.told.get(hostId) ?? 0) === told;
    answer.then(
      (view) => {
        if (view === null) {
          if (this.requested.get(hostId) === connection) this.requested.delete(hostId);
          return;
        }
        if (isAgyOverrideView(view) && newest()) this.set(hostId, view);
      },
      () => {
        if (this.requested.get(hostId) === connection) this.requested.delete(hostId);
      },
    );
  }

  private set(hostId: string, view: AgyCompactOverrideView): void {
    const before = this.entries.get(hostId);
    if (before !== undefined && before.connection === view.connection && before.limit === view.limit) return;
    this.entries.set(hostId, view);
    this.changed();
  }

  private listen(bridge: OverrideBridge): void {
    if (this.detach !== null || bridge.onAgyCompactOverride === undefined) return;
    this.detach = bridge.onAgyCompactOverride((change: AgyCompactOverrideChange) => {
      if (typeof change?.hostId !== "string" || !isAgyOverrideView(change.view)) return;
      if (!this.asked.has(change.hostId)) return;
      this.told.set(change.hostId, (this.told.get(change.hostId) ?? 0) + 1);
      this.set(change.hostId, change.view);
    });
  }

  /** Resets in-memory state (tests). */
  clear(): void {
    this.entries.clear();
    this.requested.clear();
    this.asked.clear();
    this.told.clear();
    this.detach?.();
    this.detach = null;
    this.changed();
  }
}

export const agyOverrideStore = new AgyOverrideStore(() => (typeof window === "undefined" ? undefined : window.herdrDesktop));
