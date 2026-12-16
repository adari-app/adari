export interface HostKeyIdentity {
  algorithm: string;
  fingerprint: string;
}

/** Base64 is case sensitive. An algorithm change is a different identity. */
export function normalizedHostKey(key: HostKeyIdentity): string {
  const algorithm = key.algorithm.trim().toLowerCase();
  const digest = key.fingerprint.trim().replace(/^sha256:/i, "").replace(/=$/, "");
  if (!/^[a-z0-9@._+-]+$/.test(algorithm) || !/^[A-Za-z0-9+/]{43}$/.test(digest)) {
    throw new Error("Invalid SSH host key identity.");
  }
  return `${algorithm} SHA256:${digest}`;
}

export class MachineIdentity {
  readonly key: string;
  private readonly endpoints = new Set<string>();
  constructor(readonly machineId: string, key: HostKeyIdentity, primary: string) {
    this.key = normalizedHostKey(key);
    this.endpoints.add(primary);
  }

  verify(route: string, presented: HostKeyIdentity): boolean {
    if (normalizedHostKey(presented) !== this.key) return false;
    this.endpoints.add(route);
    return true;
  }

  get routes(): readonly string[] { return [...this.endpoints]; }
}

/** Driven by the caller's clock. No timer or network work in the policy. */
export class RouteUpgradeController {
  private due = Infinity;
  private generation = 0;
  private running = false;
  private preferred: string | null = null;
  private active: string | null = null;

  constructor(private readonly machine: MachineIdentity, private readonly intervalMs = 60_000, private readonly now = Date.now) {}

  update(active: string | null, preferred: string | null): void {
    if (this.active === active && this.preferred === preferred) return;
    this.active = active;
    this.preferred = preferred;
    this.generation++;
    this.due = active && preferred && active !== preferred ? this.now() + this.intervalMs : Infinity;
  }

  async tick(probe: (route: string) => Promise<HostKeyIdentity | null>): Promise<string | null> {
    const route = this.preferred;
    if (!route || this.running || this.now() < this.due) return null;
    const generation = this.generation;
    this.running = true;
    this.due = this.now() + this.intervalMs;
    try {
      const key = await probe(route);
      if (generation !== this.generation || !key || !this.machine.verify(route, key)) return null;
      this.update(route, route);
      return route;
    } catch { return null; }
    finally { this.running = false; }
  }
}

export class ReconnectBackoffLadder {
  private step = 0;
  constructor(private readonly random = Math.random) {}

  nextDelayMs(): number {
    const steps = [2000, 4000, 8000, 15000, 30000, 60000];
    const base = steps[this.step]!;
    this.step = Math.min(this.step + 1, steps.length - 1);
    return Math.round(base * (0.8 + 0.4 * Math.min(1, Math.max(0, this.random()))));
  }

  reset(_reason: "connected" | "manual" | "wake" | "routeChange"): void { this.step = 0; }
}
