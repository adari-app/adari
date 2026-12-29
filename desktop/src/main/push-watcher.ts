import { spawn, type ChildProcess } from "node:child_process";
import { randomBytes, randomUUID } from "node:crypto";
import { readFileSync } from "node:fs";
import { homedir } from "node:os";
import { pathToFileURL } from "node:url";

import type { HostView, PushWatcherBridge, PushWatcherStatus } from "../shared/ipc-contract";
import type { Pairing, StopLeaseTarget } from "./push-watcher-host";
import {
  deriveMachineRevisionKey,
  emptyStatus,
  runRemoteWatcher,
  STALE_PAIRING_ERROR,
  type WatcherAction,
  type WatcherExecutor,
} from "./push-watcher-ssh";

type HostStorage = Pick<
  typeof import("./push-watcher-host"),
  | "discover"
  | "isConfigPresentAndSafe"
  | "inspectLease"
  | "prepareLocalLease"
  | "acquireLocalLease"
  | "transitionLocalLeaseToBackoff"
  | "transitionBackoffLease"
  | "hasOwnedLease"
  | "hasBackoffLease"
  | "releaseLease"
  | "releaseBackoffLease"
  | "stopExternalLease"
  | "removePairing"
>;

interface Options {
  isDemo: boolean;
  machines(): readonly Pick<HostView, "id" | "kind" | "state">[];
  executor(id: string): WatcherExecutor | null;
  script: string;
  home?: string;
  executable?: string;
  storage?: HostStorage;
  revisionKey?: Buffer;
}

interface LocalRun {
  config: Pairing;
  state: PushWatcherStatus["state"];
  storage: HostStorage;
  child?: ChildProcess;
  backoffGeneration?: string;
  retry?: NodeJS.Timeout;
  attempts: number;
}

const failed = "Could not manage the watcher. Check the pairing and file permissions.";
const MAX_ARG_LENGTH = 128;

function isBoundedToken(value: unknown): value is string {
  return typeof value === "string" && value.length > 0 && value.length <= MAX_ARG_LENGTH && !value.includes("\0");
}

function isPairingChangedError(error: unknown): boolean {
  return error instanceof Error && (error as { code?: unknown }).code === "PAIRING_CHANGED";
}

function isBackoffCancelledError(error: unknown): boolean {
  return error instanceof Error && (error as { code?: unknown }).code === "BACKOFF_CANCELLED";
}

function makePairingChangedError(): Error {
  const err = new Error("Pairing changed") as Error & { code: string };
  err.name = "PairingChangedError";
  err.code = "PAIRING_CHANGED";
  return err;
}

/** One built-in This Mac, plus independently controlled, persistent SSH watchers. */
export class PushWatcherManager implements PushWatcherBridge {
  private readonly queues = new Map<string, Promise<unknown>>();
  private readonly revisionKey: Buffer;
  private readonly home: string;
  private local?: LocalRun;
  private closing = false;
  private quitPending = false;
  private stopping?: Promise<void>;

  constructor(private readonly options: Options) {
    this.home = options.home ?? homedir();
    this.revisionKey = options.revisionKey ?? randomBytes(32);
    if (this.revisionKey.length !== 32) throw Error("Invalid revision key");
  }

  status(): Promise<PushWatcherStatus[]> {
    if (this.options.isDemo || this.closing) return Promise.resolve([]);
    return Promise.all(
      this.options.machines()
        .filter(m => m.kind !== "demo" && !/[a-f0-9]{32}/i.test(m.id))
        .map(m => this.request(m.id, "status", null, null)),
    );
  }

  start(id: string, expectedSavedHostId: string, expectedRevision: string) {
    return this.request(id, "start", expectedSavedHostId, expectedRevision);
  }

  stop(id: string, expectedSavedHostId: string, expectedRevision: string) {
    return this.request(id, "stop", expectedSavedHostId, expectedRevision);
  }

  remove(id: string, expectedSavedHostId: string, expectedRevision: string) {
    return this.request(id, "remove", expectedSavedHostId, expectedRevision);
  }

  private request(
    id: string,
    action: WatcherAction,
    expectedSavedHostId: string | null,
    expectedRevision: string | null,
  ): Promise<PushWatcherStatus> {
    if (this.options.isDemo || this.closing) return Promise.reject(Error("Watcher unavailable"));
    if (!isBoundedToken(id) || /[a-f0-9]{32}/i.test(id)) return Promise.reject(Error("Unknown machine"));
    if (action !== "status" && (!isBoundedToken(expectedSavedHostId) || !isBoundedToken(expectedRevision))) {
      return Promise.reject(Error("Invalid pairing target"));
    }
    const machine = this.options.machines().find(m => m.id === id);
    if (!machine || machine.kind === "demo") return Promise.reject(Error("Unknown machine"));
    const executor = machine.kind === "ssh" ? this.options.executor(id) : null;
    const work = async (): Promise<PushWatcherStatus> => {
      const current = this.options.machines().find(m => m.id === id);
      if (this.closing || current?.kind !== machine.kind || current.state !== "connected" ||
          (current.kind === "ssh" && (!executor || executor !== this.options.executor(id)))) {
        if (action !== "status") throw Error("Machine disconnected");
        return emptyStatus(id, "Disconnected");
      }
      try {
        return executor
          ? await runRemoteWatcher(
              executor,
              action,
              id,
              expectedSavedHostId,
              expectedRevision,
              readFileSync(this.options.script, "utf8"),
              deriveMachineRevisionKey(this.revisionKey, id),
            )
          : await this.manageLocal(id, action, expectedSavedHostId, expectedRevision);
      } catch (error) {
        if (isPairingChangedError(error)) {
          return emptyStatus(id, STALE_PAIRING_ERROR);
        }
        // Neither a JSON parser exception, a filesystem path nor SSH output
        // is safe to send to a renderer or include in an Electron rejection.
        // Never stop a healthy supervised watcher on discovery ambiguity or validation errors;
        // only tear it down if its own specific config path is proven gone or unsafe.
        if (current.kind === "local" && this.local &&
            !this.local.storage.isConfigPresentAndSafe(this.local.config.path)) {
          await this.stopLocal();
        }
        return emptyStatus(id, failed);
      }
    };
    const next = (this.queues.get(id) ?? Promise.resolve()).then(work, work);
    this.queues.set(id, next);
    const done = () => { if (this.queues.get(id) === next) this.queues.delete(id); };
    void next.then(done, done);
    return next;
  }

  private async storage(): Promise<HostStorage> {
    return this.options.storage ?? await import(pathToFileURL(this.options.script).href);
  }

  private async manageLocal(
    id: string,
    action: WatcherAction,
    expectedSavedHostId: string | null,
    expectedRevision: string | null,
  ): Promise<PushWatcherStatus> {
    const storage = await this.storage();
    const config = storage.discover(this.home, id, this.revisionKey);
    if (this.closing) throw Error("Quitting");

    if (action === "status") {
      if (this.local && this.local.config.path !== config?.path &&
          !storage.isConfigPresentAndSafe(this.local.config.path)) {
        await this.stopLocal();
      }
      if (!config) return emptyStatus(id);
      return this.statusForLocalConfig(id, config, storage);
    }

    if (!config || config.savedHostId !== expectedSavedHostId || config.revision !== expectedRevision) {
      throw makePairingChangedError();
    }

    if (action === "stop" || action === "remove") {
      // Resolve and validate the single active owner BEFORE tearing down.
      let ownedLocal = false;
      let externalTarget: StopLeaseTarget = { kind: "none" };

      if (this.local && this.local.config.path === config.path && this.local.config.savedHostId === config.savedHostId) {
        const pid = this.local.child?.pid;
        const backoffGen = this.local.backoffGeneration;
        if (pid !== undefined && storage.hasOwnedLease(config.path, config.savedHostId, "local", pid)) {
          ownedLocal = true;
        } else if (backoffGen !== undefined && storage.hasBackoffLease(config.path, config.savedHostId, backoffGen)) {
          ownedLocal = true;
        }
      }

      if (!ownedLocal) {
        const inspected = storage.inspectLease(config);
        if (inspected.state === "running") {
          externalTarget = { kind: "lease", lease: inspected.lease };
        } else if (inspected.backoff) {
          externalTarget = { kind: "lease", lease: inspected.backoff };
        } else if (inspected.abandonedEmpty) {
          externalTarget = { kind: "abandoned-empty", ...inspected.abandonedEmpty };
        } else if (inspected.stale) {
          externalTarget = { kind: "stale" };
        }
      }

      if (ownedLocal) {
        // stopLocal releases ONLY the stopped local PID or backoff generation, never a successor's lease.
        await this.stopLocal();
      } else {
        if (this.local && this.local.config.path === config.path && !this.local.child && !this.local.backoffGeneration) {
          clearTimeout(this.local.retry);
          this.local = undefined;
        }
        await storage.stopExternalLease(config, undefined, externalTarget);
      }

      if (this.closing) throw Error("Quitting");

      // Re-verify live on-disk pairing and confirm no successor took ownership during teardown.
      const latest = storage.discover(this.home, id, this.revisionKey);
      if (!latest || latest.path !== config.path ||
          latest.savedHostId !== expectedSavedHostId || latest.revision !== expectedRevision) {
        throw makePairingChangedError();
      }
      const after = storage.inspectLease(latest);
      if (after.state === "running" || after.backoff) {
        throw Error("Watcher restarted");
      }

      if (action === "stop") {
        return {
          machineId: id,
          backend: latest.backend,
          savedHostId: latest.savedHostId,
          relayOrigin: latest.relayOrigin,
          revision: latest.revision,
          state: "stopped",
          lastError: null,
        };
      }

      storage.removePairing(latest, id, this.revisionKey);
      return emptyStatus(id);
    }

    // action === "start"
    if (this.local && this.local.config.path !== config.path &&
        !storage.isConfigPresentAndSafe(this.local.config.path)) {
      await this.stopLocal();
    }
    if (this.local && this.local.config.path === config.path && this.local.state !== "error") {
      const pid = this.local.child?.pid;
      const backoffGen = this.local.backoffGeneration;
      const ownsRunning = pid !== undefined && storage.hasOwnedLease(config.path, config.savedHostId, "local", pid);
      const ownsBackoff = this.local.config.revision === config.revision &&
        backoffGen !== undefined && storage.hasBackoffLease(config.path, config.savedHostId, backoffGen);
      const spawningNoPid = pid === undefined && backoffGen === undefined && this.local.child !== undefined;
      if (ownsRunning || ownsBackoff || spawningNoPid) {
        return {
          machineId: id,
          backend: config.backend,
          savedHostId: config.savedHostId,
          relayOrigin: config.relayOrigin,
          revision: config.revision,
          state: this.local.state,
          lastError: null,
        };
      }
      await this.stopLocal();
    }

    // Refuse to spawn a duplicate watcher if a detached or external watcher already holds the lease.
    const inspected = storage.inspectLease(config);
    if (inspected.state === "running") {
      clearTimeout(this.local?.retry);
      this.local = undefined;
      return {
        machineId: id,
        backend: config.backend,
        savedHostId: config.savedHostId,
        relayOrigin: config.relayOrigin,
        revision: config.revision,
        state: "running",
        lastError: null,
      };
    }

    // Recover any verified abandoned 0-byte lease or stale lease BEFORE spawning the local child
    // so acquireLocalLease never sees the newly spawned child itself as an unleased watcher.
    storage.prepareLocalLease(config);

    clearTimeout(this.local?.retry);
    this.local = { config, state: "starting", attempts: 0, storage };
    this.launch(this.local, id, storage);
    const state = this.local?.state ?? "stopped";
    return {
      machineId: id,
      backend: config.backend,
      savedHostId: config.savedHostId,
      relayOrigin: config.relayOrigin,
      revision: config.revision,
      state,
      lastError: state === "error" ? "Watcher stopped unexpectedly." : null,
    };
  }

  private statusForLocalConfig(id: string, config: Pairing, storage: HostStorage): PushWatcherStatus {
    const { backend, savedHostId, relayOrigin, revision } = config;
    if (this.local && this.local.config.path === config.path && this.local.config.savedHostId === savedHostId) {
      const pid = this.local.child?.pid;
      if (pid !== undefined) {
        if (storage.hasOwnedLease(config.path, savedHostId, "local", pid)) {
          return {
            machineId: id,
            backend,
            savedHostId,
            relayOrigin,
            revision,
            state: this.local.state,
            lastError: null,
          };
        }
        // Lease was withdrawn externally; fall through to disk inspection.
      } else if (this.local.backoffGeneration !== undefined) {
        const gen = this.local.backoffGeneration;
        if (this.local.config.revision === revision && storage.hasBackoffLease(config.path, savedHostId, gen)) {
          return {
            machineId: id,
            backend,
            savedHostId,
            relayOrigin,
            revision,
            state: this.local.state,
            lastError: null,
          };
        }
        // Backoff intent was withdrawn externally or pairing changed during backoff; cancel pending retries.
        clearTimeout(this.local.retry);
        this.local.backoffGeneration = undefined;
        if (this.local.config.revision !== revision) {
          storage.releaseBackoffLease(config.path, savedHostId, gen);
        }
        this.local = undefined;
      } else {
        const inspected = storage.inspectLease(config);
        if (inspected.state === "running") {
          clearTimeout(this.local.retry);
          this.local = undefined;
          return { machineId: id, backend, savedHostId, relayOrigin, revision, state: "running", lastError: null };
        }
        const state = this.local.state;
        return {
          machineId: id,
          backend,
          savedHostId,
          relayOrigin,
          revision,
          state,
          lastError: state === "error" ? "Watcher stopped unexpectedly." : null,
        };
      }
    }
    const inspected = storage.inspectLease(config);
    return {
      machineId: id,
      backend,
      savedHostId,
      relayOrigin,
      revision,
      state: inspected.state,
      lastError: null,
    };
  }

  private launch(run: LocalRun, id: string, storage: HostStorage): void {
    if (this.closing || this.local !== run) return;
    const expectedBackoffGeneration = run.attempts > 0 ? run.backoffGeneration : undefined;
    try {
      if (run.attempts > 0) {
        if (!expectedBackoffGeneration ||
            !storage.hasBackoffLease(run.config.path, run.config.savedHostId, expectedBackoffGeneration)) {
          // Another controller withdrew our backoff intent; cancel retries cleanly without spawning.
          clearTimeout(run.retry);
          run.backoffGeneration = undefined;
          this.local = undefined;
          return;
        }
      }
      const latest = storage.discover(this.home, id, this.revisionKey);
      if (!latest || latest.path !== run.config.path ||
          latest.savedHostId !== run.config.savedHostId || latest.revision !== run.config.revision) {
        if (run.attempts === 0) throw makePairingChangedError();
        if (expectedBackoffGeneration) {
          storage.releaseBackoffLease(run.config.path, run.config.savedHostId, expectedBackoffGeneration);
          run.backoffGeneration = undefined;
        }
        this.local = undefined;
        return;
      }
      if (run.attempts === 0 && storage.inspectLease(latest).state === "running") {
        clearTimeout(run.retry);
        this.local = undefined;
        return;
      }
      const child = spawn(this.options.executable ?? process.execPath, [this.options.script, run.config.path, "--local"], {
        stdio: "ignore",
        env: {
          HOME: this.home, ELECTRON_RUN_AS_NODE: "1",
          PATH: (process.env.PATH ?? "/usr/bin:/bin") + ":/opt/homebrew/bin:/usr/local/bin",
        },
      });
      if (child.pid) {
        try {
          storage.acquireLocalLease(latest, child.pid, undefined, expectedBackoffGeneration);
          run.backoffGeneration = undefined;
        } catch (error) {
          try { child.kill("SIGTERM"); } catch { /* ignore */ }
          throw error;
        }
      }
      run.child = child;
      child.once("spawn", () => { if (this.local === run && !this.closing) run.state = "running"; });
      // A failed spawn emits error then close. Handle both through close.
      child.on("error", () => undefined);
      child.once("close", () => {
        const exitedPid = child.pid;
        run.child = undefined;
        if (this.local !== run || this.closing) return;
        if (run.attempts >= 3) {
          if (exitedPid !== undefined) {
            if (!storage.hasOwnedLease(run.config.path, run.config.savedHostId, "local", exitedPid)) {
              this.local = undefined;
              return;
            }
            storage.releaseLease(run.config.path, run.config.savedHostId, "local", exitedPid);
          } else if (run.backoffGeneration !== undefined) {
            const gen = run.backoffGeneration;
            run.backoffGeneration = undefined;
            if (!storage.hasBackoffLease(run.config.path, run.config.savedHostId, gen)) {
              this.local = undefined;
              return;
            }
            storage.releaseBackoffLease(run.config.path, run.config.savedHostId, gen);
          }
          run.state = "error";
          return;
        }
        const nextGeneration = randomUUID();
        if (exitedPid !== undefined) {
          if (!storage.transitionLocalLeaseToBackoff(run.config, exitedPid, nextGeneration)) {
            // Another controller (e.g., SSH Stop/Remove) withdrew our lease. Do not respawn.
            this.local = undefined;
            return;
          }
        } else {
          if (!storage.transitionBackoffLease(run.config, run.backoffGeneration ?? null, nextGeneration)) {
            run.backoffGeneration = undefined;
            this.local = undefined;
            return;
          }
        }
        run.backoffGeneration = nextGeneration;
        run.state = "starting";
        run.retry = setTimeout(() => this.launch(run, id, storage), 1000 * 2 ** run.attempts++);
      });
    } catch (error) {
      if (isPairingChangedError(error)) {
        if (expectedBackoffGeneration) {
          storage.releaseBackoffLease(run.config.path, run.config.savedHostId, expectedBackoffGeneration);
          run.backoffGeneration = undefined;
        }
        this.local = undefined;
        throw error;
      }
      if (isBackoffCancelledError(error)) {
        run.backoffGeneration = undefined;
        this.local = undefined;
        return;
      }
      if (expectedBackoffGeneration) {
        storage.releaseBackoffLease(run.config.path, run.config.savedHostId, expectedBackoffGeneration);
        run.backoffGeneration = undefined;
      }
      run.state = "error";
    }
  }

  private stopLocal(): Promise<void> {
    if (this.stopping) return this.stopping;
    const run = this.local;
    this.local = undefined;
    clearTimeout(run?.retry);
    if (run && run.backoffGeneration) {
      const gen = run.backoffGeneration;
      run.backoffGeneration = undefined;
      run.storage.releaseBackoffLease(run.config.path, run.config.savedHostId, gen);
    }
    const child = run?.child;
    const pid = child?.pid;
    if (!child || !pid) return Promise.resolve();
    const isGone = (): boolean => {
      if (typeof child.exitCode === "number" || typeof child.signalCode === "string") return true;
      try {
        process.kill(pid, 0);
        return false;
      } catch (error) {
        return (error as NodeJS.ErrnoException).code === "ESRCH";
      }
    };
    this.stopping = new Promise<void>(resolve => {
      let done = false;
      let killTimer: NodeJS.Timeout | undefined;
      let postKillTimer: NodeJS.Timeout | undefined;
      const finish = () => {
        if (done) return;
        done = true;
        clearTimeout(killTimer);
        clearTimeout(postKillTimer);
        child.removeListener("close", finish);
        run.child = undefined;
        run.storage.releaseLease(run.config.path, run.config.savedHostId, "local", pid);
        this.stopping = undefined;
        resolve();
      };
      const escalate = () => {
        if (done) return;
        try {
          child.kill("SIGKILL");
        } catch {
          // If SIGKILL fails, still finish via the bounded post-escalation check.
        }
        let checks = 0;
        const pollPostKill = () => {
          if (done) return;
          checks += 1;
          if (isGone() || checks >= 15) {
            finish();
            return;
          }
          postKillTimer = setTimeout(pollPostKill, 100);
        };
        postKillTimer = setTimeout(pollPostKill, 100);
      };
      child.once("close", finish);
      killTimer = setTimeout(escalate, 1500);
      try {
        child.kill("SIGTERM");
      } catch {
        clearTimeout(killTimer);
        escalate();
      }
    });
    return this.stopping;
  }

  /** Block even queued starts before the first await. Remote installs persist. */
  shutdown(): Promise<void> {
    this.closing = true;
    return this.stopLocal();
  }

  beforeQuit(event: { preventDefault(): void }, quit: () => void): boolean {
    const waiting = this.stopping;
    const hasChild = this.local?.child?.pid !== undefined;
    const stopped = this.shutdown();
    if (waiting || hasChild) {
      event.preventDefault();
      if (!this.quitPending) {
        this.quitPending = true;
        void stopped.then(quit);
      }
      return true;
    }
    return false;
  }
}
