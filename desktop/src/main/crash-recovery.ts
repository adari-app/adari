// Crashed or unresponsive renderer auto-reload controller with crash-loop cap.
// Prevents infinite reload loops by capping recoveries within a rolling window.

export const maxRecoveriesPerWindow = 3;
export const recoveryWindowMs = 60_000;

export interface RecoveryEvent {
  readonly reason: string;
  readonly atMs: number;
}

export class CrashRecoveryGuard {
  private readonly timestamps: number[] = [];

  constructor(
    private readonly now: () => number = Date.now,
    private readonly maxCount: number = maxRecoveriesPerWindow,
    private readonly windowMs: number = recoveryWindowMs,
  ) {}

  /**
   * Records a crash/unresponsive event and returns true if auto-reload is allowed,
   * or false if the crash-loop cap has been reached.
   */
  allowReload(reason: string): boolean {
    if (reason === "clean-exit") return false;
    const now = this.now();
    const cutoff = now - this.windowMs;
    while (this.timestamps.length > 0 && this.timestamps[0]! < cutoff) {
      this.timestamps.shift();
    }
    if (this.timestamps.length >= this.maxCount) {
      return false;
    }
    this.timestamps.push(now);
    return true;
  }

  recentCount(): number {
    const cutoff = this.now() - this.windowMs;
    return this.timestamps.filter((t) => t >= cutoff).length;
  }

  reset(): void {
    this.timestamps.length = 0;
  }
}
