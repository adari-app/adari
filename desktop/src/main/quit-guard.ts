// Hold Cmd+Q to quit guard when one or more agents are actively working.
// Instant quit when 0 agents are working; when N >= 1 agents are working, the
// first Cmd+Q arms a 1.5 s confirmation overlay and quits cleanly on a second
// press within 1.5 s or a sustained hold.

export const quitGuardWindowMs = 1_500;
export const quitGuardHoldMs = 550;

export interface QuitGuardState {
  readonly visible: boolean;
  readonly workingCount: number;
}

export type QuitDecision = "quit" | "armed";

export class QuitGuard {
  private armedAtMs: number | null = null;
  private timer: ReturnType<typeof setTimeout> | null = null;
  private lastWorkingCount = 0;

  constructor(
    private readonly onState: (state: QuitGuardState) => void,
    private readonly now: () => number = Date.now,
    private readonly windowMs: number = quitGuardWindowMs,
    private readonly holdMs: number = quitGuardHoldMs,
  ) {}

  isArmed(): boolean {
    if (this.armedAtMs === null) return false;
    return this.now() - this.armedAtMs <= this.windowMs;
  }

  /** Called on Cmd+Q menu press. Returns "quit" when safe to quit, or "armed" when showing overlay. */
  requestQuit(workingCount: number): QuitDecision {
    const active = Math.max(0, Math.floor(workingCount));
    if (active === 0) {
      this.disarm();
      return "quit";
    }
    const now = this.now();
    if (this.armedAtMs !== null && now - this.armedAtMs <= this.windowMs) {
      this.disarm();
      return "quit";
    }
    this.armedAtMs = now;
    this.lastWorkingCount = active;
    this.onState({ visible: true, workingCount: active });
    if (this.timer !== null) clearTimeout(this.timer);
    this.timer = setTimeout(() => {
      this.disarm();
    }, this.windowMs);
    return "armed";
  }

  /** Called when Cmd+Q auto-repeats while held down; quits once held past `holdMs`. */
  handleHoldRepeat(workingCount: number): QuitDecision | null {
    if (this.armedAtMs === null) return null;
    const now = this.now();
    if (now - this.armedAtMs > this.windowMs) {
      this.disarm();
      return null;
    }
    if (now - this.armedAtMs >= this.holdMs || workingCount <= 0) {
      this.disarm();
      return "quit";
    }
    return "armed";
  }

  /** Updates the live working count if the overlay is currently visible. */
  syncWorkingCount(workingCount: number): void {
    if (!this.isArmed()) return;
    const active = Math.max(0, Math.floor(workingCount));
    if (active === 0) {
      this.disarm();
      return;
    }
    if (active !== this.lastWorkingCount) {
      this.lastWorkingCount = active;
      this.onState({ visible: true, workingCount: active });
    }
  }

  disarm(): void {
    const wasArmed = this.armedAtMs !== null;
    this.armedAtMs = null;
    this.lastWorkingCount = 0;
    if (this.timer !== null) {
      clearTimeout(this.timer);
      this.timer = null;
    }
    if (wasArmed) {
      this.onState({ visible: false, workingCount: 0 });
    }
  }
}

/** Counts actively working agent panes across all connected host snapshots. */
export function countWorkingPanes(
  hosts: readonly { readonly state: string; readonly topology: { readonly panes: readonly { readonly agent?: string; readonly agentStatus: string }[] } | null }[],
): number {
  let count = 0;
  for (const host of hosts) {
    if (host.state !== "connected" || host.topology === null) continue;
    for (const pane of host.topology.panes) {
      if (pane.agent !== undefined && pane.agent !== "" && pane.agentStatus === "working") {
        count += 1;
      }
    }
  }
  return count;
}
