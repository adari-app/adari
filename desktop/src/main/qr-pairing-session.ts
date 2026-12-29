import { generateKeyPairSync, randomBytes } from "node:crypto";
import { readFile } from "node:fs/promises";
import { createConnection } from "node:net";
import os from "node:os";
import { join } from "node:path";

import type {
  PairingProvision, PairingSelection, PairingStart, PairingStatus, QrPairingBridge, QrPairingPendingState, ThisMacPairingInfo,
} from "../shared/ipc-contract";
import {
  coalescePairingEntries, encodePairingV2, instantPairingIneligibleReason, isRemotePairingHost, normalizePairingHost,
  pairingPreview, type PairingMachine,
} from "../shared/qr-pairing";
import { openSSHFingerprint, wireKeyFromOpenSSHLine } from "./herdr/host-key-pinning";
import { collectLocalPairingAddresses } from "./mosh-install";
import {
  bootstrapKeyBlob, bootstrapLine, isPreWriteKeyError, localKeys, remoteKeys, sshTimestamp, type KeyEdit, type PairingExec,
} from "./qr-pairing-keys";

export async function localFingerprint(directory: string): Promise<string | undefined> {
  for (const type of ["ed25519", "ecdsa", "rsa", "dsa"]) {
    try {
      const line = await readFile(join(directory, "ssh_host_" + type + "_key.pub"), "utf8");
      const wire = wireKeyFromOpenSSHLine(line);
      if (wire.toString("base64") !== line.trim().split(/\s+/)[1]) continue;
      return openSSHFingerprint(wire);
    } catch { /* A host may only have some key types. */ }
  }
  return undefined;
}

function priority(host: string): number {
  const [a, b = -1] = host.split(".").map(Number);
  if (a === 100 && b >= 64 && b <= 127) return 0;
  if (a === 10 || (a === 192 && b === 168) || (a === 172 && b >= 16 && b <= 31)) return 1;
  return host.endsWith(".local") ? 2 : 3;
}

export function localMachine(addresses: readonly string[], user: string, hostKeyFp?: string): PairingMachine | null {
  const seen = new Set<string>();
  const unique: string[] = [];
  for (const raw of addresses) {
    if (!isRemotePairingHost(raw)) continue;
    const normalized = normalizePairingHost(raw);
    if (!normalized || seen.has(normalized)) continue;
    seen.add(normalized);
    unique.push(raw);
  }
  const [host, ...routes] = unique.sort((a, b) => priority(a) - priority(b));
  if (!host) return null;
  const machine: PairingMachine = {
    label: "This Mac", user, host, backend: "auto", hostKeyFp,
    ...(routes.length ? { routes: routes.slice(0, 3) } : {}),
  };
  return pairingPreview({ v: 1, machines: [machine] }) ? machine : null;
}

function remoteLogin(): Promise<boolean> {
  return new Promise(resolve => {
    const socket = createConnection({ host: "127.0.0.1", port: 22 });
    const finish = (enabled: boolean) => {
      socket.destroy();
      resolve(enabled);
    };
    socket.once("connect", () => finish(true));
    socket.once("error", () => finish(false));
    socket.setTimeout(500, () => finish(false));
  });
}

export async function thisMacInfo(mosh: () => Promise<boolean>): Promise<ThisMacPairingInfo | null> {
  const [fingerprint, remoteLoginEnabled, moshInstalled] = await Promise.all([
    localFingerprint("/etc/ssh"), remoteLogin(), mosh().catch(() => false),
  ]);
  const machine = localMachine(collectLocalPairingAddresses(), os.userInfo().username, fingerprint);
  return machine && { machine, remoteLoginEnabled, moshInstalled };
}

export type RemotePairingLookup =
  | { readonly machine: PairingMachine; readonly exec: PairingExec }
  | { readonly reason: string }
  | null;

interface Dependencies {
  home: string;
  local: () => Promise<ThisMacPairingInfo | null>;
  remote: (id: string) => RemotePairingLookup;
  localAddresses?: () => readonly string[];
  isWindowVisible?: () => boolean;
  onPendingChange?: (state: QrPairingPendingState) => void;
}

interface Target {
  readonly id: string;
  readonly machine: PairingMachine;
  readonly exec?: PairingExec;
  readonly isThisMac?: boolean;
}

interface Session {
  readonly pid: string;
  readonly exp: number;
  readonly keyBlob: string;
  readonly targets: readonly Target[];
}

interface PendingRevocation {
  readonly pid: string;
  readonly exp: number;
  readonly keyBlob: string;
  readonly target: Target;
  readonly requireConfirmedDelete: boolean;
}

interface RemovalOverride {
  readonly id: string;
  readonly machine: PairingMachine;
  readonly exec: PairingExec;
}

function keyPair() {
  const { privateKey, publicKey } = generateKeyPairSync("ed25519");
  const der = privateKey.export({ type: "pkcs8", format: "der" });
  try {
    return {
      k: der.subarray(-32).toString("base64url"),
      publicKey: publicKey.export({ type: "spki", format: "der" }).subarray(-32),
    };
  } finally {
    der.fill(0);
  }
}

const seconds = () => Math.floor(Date.now() / 1000);
const REVOKE_ERROR = "Could not revoke the previous key. Reconnect or wait for expiry.";
const HIDDEN_ERROR = "Pairing window is not visible.";

function isSamePinnedAccount(a: PairingMachine, b: PairingMachine): boolean {
  return Boolean(a.hostKeyFp && b.hostKeyFp && a.hostKeyFp === b.hostKeyFp && a.user.trim() === b.user.trim());
}

export class QrPairingSession implements QrPairingBridge {
  private active: Session | null = null;
  private activeTimer?: ReturnType<typeof setTimeout>;
  private pending: PendingRevocation[] = [];
  private pendingTimer?: ReturnType<typeof setTimeout>;
  private lastPendingSignature = "";
  private generation = 0;
  private queue = Promise.resolve();
  private closing = false;
  private readonly sweeps = new Map<string, Promise<void>>();
  private readonly swept = new Set<string>();

  constructor(private readonly deps: Dependencies) {}

  async thisMacInfo() {
    return this.deps.local();
  }

  pendingState(): Promise<QrPairingPendingState> {
    return Promise.resolve(this.currentPendingState());
  }

  currentPendingState(): QrPairingPendingState {
    this.pruneExpiredPending();
    const labels = [...new Set(this.pending.map(entry => entry.target.machine.label))];
    const earliestExp = this.pending.length ? Math.min(...this.pending.map(entry => entry.exp)) : null;
    return { pendingCount: this.pending.length, labels, earliestExp };
  }

  private pruneExpiredPending(): boolean {
    const now = seconds();
    const before = this.pending.length;
    this.pending = this.pending.filter(entry => now < entry.exp);
    return this.pending.length !== before;
  }

  private schedulePendingTimer() {
    clearTimeout(this.pendingTimer);
    this.pendingTimer = undefined;
    if (!this.pending.length || this.closing) return;
    const earliest = Math.min(...this.pending.map(entry => entry.exp));
    this.pendingTimer = setTimeout(() => {
      this.pendingTimer = undefined;
      void this.enqueue(async () => {
        await this.retryPending();
      }).catch(() => undefined);
    }, Math.max(0, earliest * 1000 - Date.now()));
    this.pendingTimer.unref();
  }

  private notifyPending() {
    const state = this.currentPendingState();
    this.schedulePendingTimer();
    const signature = JSON.stringify(state);
    if (signature === this.lastPendingSignature) return;
    this.lastPendingSignature = signature;
    this.deps.onPendingChange?.(state);
  }

  private recordPending(entries: readonly PendingRevocation[]) {
    const now = seconds();
    for (const entry of entries) {
      if (now >= entry.exp) continue;
      const existingIndex = this.pending.findIndex(item =>
        item.pid === entry.pid
        && (item.target.exec
          ? Boolean(entry.target.exec) && isSamePinnedAccount(item.target.machine, entry.target.machine)
          : !entry.target.exec),
      );
      if (existingIndex === -1) {
        this.pending.push(entry);
      } else if (entry.requireConfirmedDelete && !this.pending[existingIndex]!.requireConfirmedDelete) {
        this.pending[existingIndex] = entry;
      }
    }
    this.notifyPending();
  }

  private async edit(target: Target, edit: KeyEdit) {
    const now = sshTimestamp(seconds());
    return target.exec ? remoteKeys(target.exec, edit, now) : localKeys(this.deps.home, edit, now);
  }

  private resolveRemovalTarget(target: Target, override?: RemovalOverride): Target | null {
    if (!target.exec) return target;
    if (override) {
      return isSamePinnedAccount(target.machine, override.machine)
        ? { id: override.id, machine: override.machine, exec: override.exec }
        : null;
    }
    const live = this.deps.remote(target.id);
    if (!live || !("exec" in live)) return null;
    if (!isSamePinnedAccount(target.machine, live.machine)) {
      return null;
    }
    return { id: target.id, machine: live.machine, exec: live.exec };
  }

  private async removeTarget(
    target: Target,
    pid: string,
    keyBlob: string,
    options?: { readonly override?: RemovalOverride; readonly requireConfirmedDelete?: boolean },
  ): Promise<boolean> {
    const resolved = this.resolveRemovalTarget(target, options?.override);
    if (!resolved) return false;
    try {
      const removed = await this.edit(resolved, { action: "remove", pid, keyBlob });
      return options?.requireConfirmedDelete ? removed : true;
    } catch {
      return false;
    }
  }

  private async revokeTargets(
    targets: readonly Target[],
    pid: string,
    exp: number,
    keyBlob: string,
    requireConfirmedDelete = false,
  ): Promise<PendingRevocation[]> {
    const failed: PendingRevocation[] = [];
    await Promise.all(targets.map(async target => {
      const ok = await this.removeTarget(target, pid, keyBlob, { requireConfirmedDelete });
      if (!ok && seconds() < exp) failed.push({ pid, exp, keyBlob, target, requireConfirmedDelete });
    }));
    return failed;
  }

  private async retryPending(match?: (entry: PendingRevocation) => boolean, override?: RemovalOverride) {
    this.pruneExpiredPending();
    if (!this.pending.length) {
      this.notifyPending();
      return;
    }
    const toRetry: PendingRevocation[] = [];
    const untouched: PendingRevocation[] = [];
    for (const entry of this.pending) {
      if (!match || match(entry)) toRetry.push(entry);
      else untouched.push(entry);
    }
    if (!toRetry.length) {
      this.notifyPending();
      return;
    }
    const remaining: PendingRevocation[] = [];
    await Promise.all(toRetry.map(async entry => {
      const matchingOverride = override && entry.target.exec && isSamePinnedAccount(entry.target.machine, override.machine)
        ? override
        : undefined;
      const ok = await this.removeTarget(entry.target, entry.pid, entry.keyBlob, {
        override: matchingOverride,
        requireConfirmedDelete: entry.requireConfirmedDelete,
      });
      if (!ok && seconds() < entry.exp) remaining.push(entry);
    }));
    const now = seconds();
    this.pending = [...untouched, ...remaining].filter(entry => now < entry.exp);
    this.notifyPending();
  }

  sweepLocal() {
    try { localKeys(this.deps.home, { action: "sweep" }, sshTimestamp(seconds())); }
    catch { /* Leave unsafe or inaccessible files alone. Provisioning reports the error. */ }
  }

  // Remote homes are only available as their saved, pinned connections come up.
  // Only successful startup sweeps are memoized so a transient failure retries on reconnect.
  sweepRemote(id: string) {
    if (this.closing || this.swept.has(id)) return;
    const existing = this.sweeps.get(id);
    if (existing) return existing;
    const remote = this.deps.remote(id);
    if (!remote || !("exec" in remote)) return;
    // A slow startup sweep must not delay another machine's cancellation or app quit.
    const sweep = this.edit({ id, ...remote }, { action: "sweep" }).then(
      () => { this.swept.add(id); },
      () => undefined,
    ).finally(() => {
      this.sweeps.delete(id);
    });
    this.sweeps.set(id, sweep);
    return sweep;
  }

  // Retries exact pending revocations when a matching connected/pinned host comes back online,
  // independent of the one-time startup sweep memoization. Never initiates a new SSH connection.
  hostConnected(id: string): Promise<void> {
    void this.sweepRemote(id);
    if (this.closing) return Promise.resolve();
    this.pruneExpiredPending();
    const live = this.deps.remote(id);
    if (!live || !("exec" in live)) return Promise.resolve();
    const hasMatch = this.pending.some(entry =>
      Boolean(entry.target.exec) && isSamePinnedAccount(entry.target.machine, live.machine),
    );
    if (!hasMatch) {
      this.notifyPending();
      return Promise.resolve();
    }
    return this.enqueue(async () => {
      const current = this.deps.remote(id);
      if (!current || !("exec" in current)) return;
      await this.retryPending(
        entry => Boolean(entry.target.exec) && isSamePinnedAccount(entry.target.machine, current.machine),
        { id, machine: current.machine, exec: current.exec },
      );
    }).catch(() => undefined);
  }

  private enqueue<T>(work: () => Promise<T>): Promise<T> {
    const result = this.queue.then(work);
    this.queue = result.then(() => undefined, () => undefined);
    return result;
  }

  private async clear() {
    const session = this.active;
    if (session) {
      this.active = null;
      clearTimeout(this.activeTimer);
      this.activeTimer = undefined;
      const failed = await this.revokeTargets(session.targets, session.pid, session.exp, session.keyBlob);
      if (failed.length) this.recordPending(failed);
    }
    if (this.pending.length) {
      await this.retryPending();
      if (this.pending.length) {
        throw new Error(REVOKE_ERROR);
      }
    }
  }

  private arm(session: Session) {
    this.active = session;
    clearTimeout(this.activeTimer);
    this.activeTimer = setTimeout(() => {
      if (this.active === session) void this.cancel().catch(() => undefined);
    }, Math.max(0, session.exp * 1000 - Date.now()));
    this.activeTimer.unref();
  }

  cancel(): Promise<void> {
    ++this.generation;
    return this.enqueue(() => this.clear());
  }

  windowHidden(): Promise<void> {
    ++this.generation;
    return this.enqueue(() => this.clear()).catch(() => undefined);
  }

  shutdown(timeoutMs = 3000): Promise<void> {
    this.closing = true;
    ++this.generation;
    clearTimeout(this.activeTimer);
    this.activeTimer = undefined;
    clearTimeout(this.pendingTimer);
    this.pendingTimer = undefined;
    const drain = this.enqueue(() => this.clear()).catch(() => undefined);
    let timer: ReturnType<typeof setTimeout> | undefined;
    const bounded = new Promise<void>(resolve => {
      timer = setTimeout(resolve, Math.max(0, timeoutMs));
      timer.unref();
    });
    return Promise.race([drain, bounded]).finally(() => {
      clearTimeout(timer);
      clearTimeout(this.activeTimer);
      clearTimeout(this.pendingTimer);
    });
  }

  private windowVisible(): boolean {
    return this.deps.isWindowVisible ? this.deps.isWindowVisible() : true;
  }

  start(selection: readonly PairingSelection[]): Promise<PairingStart> {
    if (!this.windowVisible()) return Promise.reject(new Error(HIDDEN_ERROR));
    const generation = ++this.generation;
    return this.enqueue(async () => {
      if (this.closing || generation !== this.generation) return { hosts: [], code: null };
      await this.clear();
      if (this.closing || generation !== this.generation) return { hosts: [], code: null };
      if (!this.windowVisible()) throw new Error(HIDDEN_ERROR);

      const sweeps = selection.flatMap(({ id }) => this.sweeps.get(id) ?? []);
      if (sweeps.length) await Promise.all(sweeps);
      if (this.closing || generation !== this.generation) return { hosts: [], code: null };
      if (!this.windowVisible()) throw new Error(HIDDEN_ERROR);

      // Refresh local host key fingerprint and Remote Login status live on every start/regenerate.
      const includesLocal = selection.some(item => item.id === "this-mac");
      const refreshedLocal = includesLocal ? await this.deps.local() : undefined;
      if (this.closing || generation !== this.generation) return { hosts: [], code: null };
      if (!this.windowVisible()) throw new Error(HIDDEN_ERROR);

      const orderedSelection = [
        ...selection.filter(item => item.id === "this-mac"),
        ...selection.filter(item => item.id !== "this-mac"),
      ];
      const eligible: Target[] = [];
      const hosts: PairingProvision[] = [];
      for (const { id, moshAuto } of orderedSelection) {
        if (id === "this-mac") {
          if (!refreshedLocal) {
            hosts.push({ id, status: "failed", reason: "No phone-reachable network address found for This Mac." });
            continue;
          }
          if (!refreshedLocal.remoteLoginEnabled) {
            hosts.push({ id, status: "failed", reason: "Turn on Remote Login in System Settings > General > Sharing." });
            continue;
          }
          if (!refreshedLocal.machine.hostKeyFp) {
            hosts.push({ id, status: "failed", reason: "SSH host key fingerprint unavailable on This Mac. Turn on Remote Login or use Address only." });
            continue;
          }
          const ineligible = instantPairingIneligibleReason(refreshedLocal.machine);
          if (ineligible) {
            hosts.push({ id, status: "failed", reason: ineligible });
            continue;
          }
          const machine = moshAuto ? { ...refreshedLocal.machine, terminalTransport: "moshAuto" as const } : refreshedLocal.machine;
          eligible.push({ id, machine, isThisMac: true });
          continue;
        }
        const entry = this.deps.remote(id);
        if (!entry) {
          hosts.push({ id, status: "failed", reason: "Connect this machine first." });
          continue;
        }
        if ("reason" in entry) {
          hosts.push({ id, status: "failed", reason: entry.reason });
          continue;
        }
        const ineligible = instantPairingIneligibleReason(entry.machine);
        if (ineligible) {
          hosts.push({ id, status: "failed", reason: ineligible });
          continue;
        }
        const machine = moshAuto ? { ...entry.machine, terminalTransport: "moshAuto" as const } : entry.machine;
        eligible.push({ id, machine, exec: entry.exec });
      }

      const knownLocalAddresses = [
        ...(this.deps.localAddresses?.() ?? []),
        ...(refreshedLocal ? [refreshedLocal.machine.host, ...(refreshedLocal.machine.routes ?? [])] : []),
      ];
      const targets = coalescePairingEntries(eligible, knownLocalAddresses);
      if (!targets.length) {
        return {
          hosts, code: null, error: "No machines ready. Try Address only.",
          ...(refreshedLocal !== undefined ? { thisMac: refreshedLocal } : {}),
        };
      }

      const pid = randomBytes(8).toString("hex");
      const exp = seconds() + 300;
      const { k, publicKey } = keyPair();
      const keyBlob = bootstrapKeyBlob(publicKey);
      const line = bootstrapLine(exp, pid, publicKey);

      type AddOutcome =
        | { readonly kind: "ok"; readonly target: Target }
        | { readonly kind: "prewrite"; readonly target: Target; readonly reason: string }
        | { readonly kind: "uncertain"; readonly target: Target; readonly reason: string };

      const outcomes = await Promise.all(targets.map(async (target): Promise<AddOutcome> => {
        try {
          await this.edit(target, { action: "add", pid, line });
          return { kind: "ok", target };
        } catch (error) {
          const reason = target.exec
            ? "Check SSH access, Python 3 and file permissions."
            : "Check .ssh permissions and symlinks.";
          return isPreWriteKeyError(error)
            ? { kind: "prewrite", target, reason }
            : { kind: "uncertain", target, reason };
        }
      }));

      const okTargets = outcomes.filter(o => o.kind === "ok").map(o => o.target);
      const uncertainOutcomes = outcomes.filter(o => o.kind === "uncertain");
      const prewriteOutcomes = outcomes.filter(o => o.kind === "prewrite");

      if (this.closing || generation !== this.generation || seconds() >= exp || !this.windowVisible()) {
        const [failedOk, failedUncertain] = await Promise.all([
          this.revokeTargets(okTargets, pid, exp, keyBlob, false),
          this.revokeTargets(uncertainOutcomes.map(o => o.target), pid, exp, keyBlob, true),
        ]);
        const failed = [...failedOk, ...failedUncertain];
        if (failed.length) this.recordPending(failed);
        return { hosts: [], code: null };
      }

      for (const item of prewriteOutcomes) {
        hosts.push({ id: item.target.id, status: "failed", reason: item.reason });
      }

      const unconfirmed: PendingRevocation[] = [];
      if (uncertainOutcomes.length) {
        await Promise.all(uncertainOutcomes.map(async item => {
          hosts.push({ id: item.target.id, status: "failed", reason: item.reason });
          const cleaned = await this.removeTarget(item.target, pid, keyBlob, { requireConfirmedDelete: true });
          if (!cleaned && seconds() < exp) {
            unconfirmed.push({ pid, exp, keyBlob, target: item.target, requireConfirmedDelete: true });
          }
        }));
      }

      // If any uncertain add write could not be confirmed removed, withhold this seed,
      // revoke every target that succeeded for this pid, and keep unconfirmed targets pending.
      if (unconfirmed.length) {
        const failedOk = await this.revokeTargets(okTargets, pid, exp, keyBlob, false);
        this.recordPending([...unconfirmed, ...failedOk]);
        return {
          hosts,
          code: null,
          revocationPending: true,
          error: "Could not confirm cleanup on an excluded machine. Reconnect it or wait for expiry before generating a new code.",
          ...(refreshedLocal !== undefined ? { thisMac: refreshedLocal } : {}),
        };
      }

      for (const target of okTargets) {
        hosts.push({ id: target.id, status: "provisioned" });
      }
      if (!okTargets.length) {
        return {
          hosts, code: null, error: "No machines ready. Try Address only.",
          ...(refreshedLocal !== undefined ? { thisMac: refreshedLocal } : {}),
        };
      }

      // Retain only public metadata for polling and revocation. The seed leaves main once, in the QR.
      const machines = okTargets.map(target => target.machine);
      const uri = encodePairingV2({ v: 2, exp, k, machines, pid });
      if (!uri || generation !== this.generation || this.closing || seconds() >= exp || !this.windowVisible()) {
        const failed = await this.revokeTargets(okTargets, pid, exp, keyBlob);
        if (failed.length) this.recordPending(failed);
        return { hosts: [], code: null, ...(!uri ? { error: "Select fewer machines to fit the code." } : {}) };
      }
      this.arm({ pid, exp, keyBlob, targets: okTargets });
      return {
        hosts,
        code: { uri, pid, exp },
        ...(refreshedLocal !== undefined ? { thisMac: refreshedLocal } : {}),
      };
    });
  }

  async status(pid: string): Promise<PairingStatus | null> {
    const session = this.active;
    if (!session || session.pid !== pid || seconds() >= session.exp) return null;
    const hosts = await Promise.all(session.targets.map(async target => {
      const live = this.resolveRemovalTarget(target);
      if (!live) return { id: target.id, consumed: false, unavailable: true };
      try {
        const present = await this.edit(live, { action: "status", pid, keyBlob: session.keyBlob });
        return { id: target.id, consumed: !present };
      } catch {
        return { id: target.id, consumed: false, unavailable: true };
      }
    }));
    if (session !== this.active || seconds() >= session.exp) return null;
    const paired = hosts.every(host => host.consumed);
    if (paired) {
      clearTimeout(this.activeTimer);
      this.activeTimer = undefined;
      this.active = null;
    }
    return { paired, hosts };
  }
}
