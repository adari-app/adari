import { spawn, spawnSync } from "node:child_process";
import { createHmac, generateKeyPairSync, randomBytes, randomUUID } from "node:crypto";
import { EventEmitter } from "node:events";
import {
  chmodSync, existsSync, linkSync, lstatSync, mkdirSync, mkdtempSync, readFileSync, realpathSync, renameSync, rmSync,
  symlinkSync, unlinkSync, writeFileSync,
} from "node:fs";
import { createServer } from "node:net";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";

import { buildSync } from "esbuild";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

import { defaultMaxExecStdinBytes, SshCommandPool } from "../src/main/backends/ssh-exec";
import { PushWatcherManager } from "../src/main/push-watcher";
import * as storage from "../src/main/push-watcher-host";
import {
  deriveMachineRevisionKey,
  emptyStatus,
  runRemoteWatcher,
  STALE_PAIRING_ERROR,
  watcherCommand,
  type WatcherExecutor,
} from "../src/main/push-watcher-ssh";
import { IPC, type HostView, type PushWatcherStatus } from "../src/shared/ipc-contract";
import { elements } from "./support/fake-hooks";
import { appInfo, flush, loadSettings, mountSettings, settingsBridge, sshHost, thisMac } from "./support/settings-page";

vi.mock("react", async importOriginal => {
  const actual = await importOriginal<typeof import("react")>();
  const { fakeReact } = await import("./support/fake-hooks");
  const hooks = { ...fakeReact, useLayoutEffect: fakeReact.useEffect };
  return { ...actual, ...hooks, default: { ...actual, ...hooks } };
});
vi.mock("node:child_process", async importOriginal => {
  const actual = await importOriginal<typeof import("node:child_process")>();
  return { ...actual, spawn: vi.fn(actual.spawn) };
});
const handlers = vi.hoisted(() => new Map<string, (...args: unknown[]) => unknown>());
vi.mock("electron", () => ({
  ipcMain: { handle: (channel: string, listener: (...args: unknown[]) => unknown) => handlers.set(channel, listener), on: () => undefined },
}));
const { registerIpc } = await import("../src/main/ipc");
const { APP_ORIGIN } = await import("../src/main/protocol");
const actualChildProcess = await vi.importActual<typeof import("node:child_process")>("node:child_process");
await loadSettings();

const script = resolve("../relay/watcher/watcher.mjs");
const savedHostId = randomUUID();
const publishToken = "a".repeat(64);
const routingSecret = "b".repeat(64);
const bearer = "c".repeat(64);
const relayOrigin = "https://relay.invalid";
const e2eePublicKey = Buffer.from(generateKeyPairSync("x25519").publicKey.export({ format: "jwk" }).x!, "base64url").toString("base64");
const config = {
  backend: "herdr", routeId: randomUUID(), relayUrl: relayOrigin + "/", savedHostId, publishToken,
  routingSecret, e2eePublicKey, mutedWorkspaces: ["w1"], enabledCategories: ["needs_attention"],
};
const sampleRevision = "rev-abcdefghijk-lmnopqrstuv-wxyz0123456-7890ABCDEF";
const bundledWatcherModule = buildSync({
  entryPoints: ["src/main/push-watcher-host.ts"],
  platform: "node",
  target: "node22",
  format: "esm",
  bundle: true,
  write: false,
}).outputFiles[0]!.text;

let home: string, dir: string, path: string, socket: string;
let manager: PushWatcherManager;
const local = (opts: Partial<ConstructorParameters<typeof PushWatcherManager>[0]> = {}) =>
  new PushWatcherManager({ isDemo: false, machines: () => [thisMac], executor: () => null, home, script, storage, ...opts });
const write = (patch: object = {}, target = path) =>
  writeFileSync(target, JSON.stringify({ ...config, socketPath: socket, ...patch }), { mode: 0o600 });
const safe = (value: unknown) => {
  const text = JSON.stringify(value);
  for (const secret of [publishToken, routingSecret, bearer, e2eePublicKey, "publishToken", "routingSecret", "deviceToken", "revokeToken", socket])
    expect(text.includes(secret)).toBe(false);
};
const dead = (pid: number) => expect(() => process.kill(pid, 0)).toThrow();
const readLeaseRecord = (file = path + ".pid") => {
  const parsed = JSON.parse(readFileSync(file, "utf8")) as storage.LeaseRecord;
  expect(parsed.v).toBe(1);
  return parsed;
};
const readLeasePid = (file = path + ".pid"): storage.ProcessLeaseRecord => {
  const parsed = readLeaseRecord(file);
  expect(parsed.owner === "local" || parsed.owner === "detached").toBe(true);
  return parsed as storage.ProcessLeaseRecord;
};
async function currentLocalTarget(mgr = manager) {
  const [st] = await mgr.status();
  expect(st?.savedHostId).toBeTruthy();
  expect(st?.revision).toBeTruthy();
  return { id: st!.savedHostId!, rev: st!.revision! };
}

beforeEach(() => {
  vi.mocked(spawn).mockClear();
  home = mkdtempSync(join(tmpdir(), "push-"));
  dir = join(home, ".adari", "push-relay");
  path = join(dir, savedHostId + ".json");
  socket = join(home, "test.sock");
  mkdirSync(dir, { recursive: true, mode: 0o700 });
  manager = local();
});
afterEach(async () => {
  vi.useRealTimers();
  await manager.shutdown();
  rmSync(home, { recursive: true, force: true });
});

describe("private phone pairings", () => {
  it("recognizes only canonical config names and both backend shapes with opaque revision", async () => {
    expect(await manager.status()).toEqual([emptyStatus("local")]);
    write();
    const [herdrStatus] = await manager.status();
    expect(herdrStatus).toMatchObject({ ...emptyStatus("local"), backend: "herdr", relayOrigin, savedHostId });
    expect(storage.isValidRevision(herdrStatus?.revision)).toBe(true);
    safe(herdrStatus);
    write({ backend: "tmux", socketPath: undefined });
    const [tmuxStatus] = await manager.status();
    expect(tmuxStatus?.backend).toBe("tmux");
    expect(storage.isValidRevision(tmuxStatus?.revision)).toBe(true);
    expect(tmuxStatus?.revision).not.toBe(herdrStatus?.revision);
    renameSync(path, join(dir, randomUUID() + ".json"));
    expect((await manager.status())[0]?.state).toBe("error");
    expect(spawn).not.toHaveBeenCalled();
  });

  it.each([
    ["group writable ancestor", () => chmodSync(join(home, ".adari"), 0o770)],
    ["world writable directory", () => chmodSync(dir, 0o707)],
    ["readable directory", () => chmodSync(dir, 0o750)],
    ["group writable file", () => chmodSync(path, 0o620)],
    ["world writable file", () => chmodSync(path, 0o602)],
    ["readable file", () => chmodSync(path, 0o644)],
    ["non-regular file", () => { unlinkSync(path); mkdirSync(path); }],
    ["file symlink", () => linkInstead(path)],
    ["directory symlink", () => linkInstead(dir)],
    ["ancestor symlink", () => linkInstead(join(home, ".adari"))],
    ["state symlink", () => symlinkSync(path, path + ".state")],
    ["oversized", () => writeFileSync(path, readFileSync(path, "utf8").padEnd(65537))],
    ["malformed JSON", () => writeFileSync(path, "Bearer " + bearer)],
    ["missing socket", () => write({ socketPath: undefined })],
    ["relative socket", () => write({ socketPath: "relative" })],
    ["tmux socket", () => write({ backend: "tmux" })],
    ["bad public key", () => write({ e2eePublicKey: Buffer.alloc(32).toString("base64") })],
    ["extra credential", () => write({ revokeToken: bearer })],
    ["device credential", () => write({ deviceToken: bearer })],
    ["invalid category", () => write({ enabledCategories: ["private"] })],
    ["URL with embedded bearer", () => write({ relayUrl: "https://" + bearer + ".invalid" })],
    ["credentials in URL", () => write({ relayUrl: "https://user:password@relay.invalid" })],
  ] as const)("refuses %s without exposing input", async (_, corrupt) => {
    write();
    const { id, rev } = await currentLocalTarget();
    corrupt();
    const status = await manager.start("local", id, rev);
    safe(status);
    expect(status.state).toBe("error");
    expect(spawn).not.toHaveBeenCalled();
  });

  it("accepts 65536 bytes and refuses ambiguous or switched pairings on Remove", async () => {
    write();
    writeFileSync(path, readFileSync(path, "utf8").padEnd(65536));
    const { id, rev } = await currentLocalTarget();
    expect(id).toBe(savedHostId);
    const other = randomUUID();
    const next = join(dir, other + ".json");
    writeFileSync(next, JSON.stringify({ ...config, savedHostId: other, socketPath: socket }), { mode: 0o600 });
    expect((await manager.remove("local", id, rev)).state).toBe("error");
    unlinkSync(path);
    const switched = await manager.remove("local", id, rev);
    expect(switched.state).toBe("error");
    expect(switched.lastError).toBe(STALE_PAIRING_ERROR);
    expect(existsSync(next)).toBe(true);
  });

  it("blocks Remove when a delayed second-host refresh replaced pairing A with B", async () => {
    write();
    const secondHost = sshHost("slow-vps", "Slow VPS");
    let releaseSlow!: () => void;
    const slowPending = new Promise<void>(resolvePending => { releaseSlow = resolvePending; });
    const slowExec = vi.fn(async () => {
      await slowPending;
      return { stdout: "null", stderr: "", exitCode: 0 };
    });
    const slowExecutor: WatcherExecutor = { exec: slowExec };
    const dual = new PushWatcherManager({
      isDemo: false,
      machines: () => [thisMac, secondHost],
      executor: id => (id === secondHost.id ? slowExecutor : null),
      home,
      script,
      storage,
    });
    try {
      // Initial status snapshot shows pairing A on local.
      const initialA = (await Promise.all([
        dual.status().then(list => list.find(s => s.machineId === "local")!),
        (async () => {
          await vi.waitFor(() => expect(slowExec).toHaveBeenCalledTimes(1));
          releaseSlow();
        })(),
      ]))[0];
      expect(initialA.savedHostId).toBe(savedHostId);
      const revA = initialA.revision!;

      // Replace pairing A with sole valid pairing B on disk, then start a slow status refresh
      // where the second host is still pending so renderer has not seen B yet.
      let releaseSecondRefresh!: () => void;
      const secondPending = new Promise<void>(resolvePending => { releaseSecondRefresh = resolvePending; });
      slowExec.mockImplementationOnce(async () => {
        await secondPending;
        return { stdout: "null", stderr: "", exitCode: 0 };
      });
      const idB = randomUUID();
      const pathB = join(dir, idB + ".json");
      unlinkSync(path);
      write({ savedHostId: idB }, pathB);

      let refreshSettled = false;
      const refreshInFlight = dual.status();
      void refreshInFlight.then(() => { refreshSettled = true; });
      await vi.waitFor(() => expect(slowExec).toHaveBeenCalledTimes(2));
      expect(refreshSettled).toBe(false);

      // User confirms Remove for captured (savedHostId=A, revision=revA) while slow refresh is still pending.
      const removeResult = await dual.remove("local", savedHostId, revA);
      expect(refreshSettled).toBe(false);
      expect(removeResult.state).toBe("error");
      expect(removeResult.lastError).toBe(STALE_PAIRING_ERROR);
      expect(existsSync(pathB)).toBe(true);
      safe(removeResult);

      releaseSecondRefresh();
      const refreshed = await refreshInFlight;
      expect(refreshSettled).toBe(true);
      expect(refreshed.find(s => s.machineId === "local")?.savedHostId).toBe(idB);
    } finally {
      await dual.shutdown();
    }
  });

  it("blocks Remove after atomic same-ID route rotation on both local and remote hosts", async () => {
    write();
    const { id, rev } = await currentLocalTarget();

    // Atomically replace <savedHostId>.json with a rotated route under the SAME savedHostId.
    const tmpRotate = path + ".rotate";
    write({ routeId: randomUUID(), relayUrl: "https://rotated.invalid/" }, tmpRotate);
    renameSync(tmpRotate, path);

    const localRes = await manager.remove("local", id, rev);
    expect(localRes.state).toBe("error");
    expect(localRes.lastError).toBe(STALE_PAIRING_ERROR);
    expect(existsSync(path)).toBe(true);
    expect(JSON.parse(readFileSync(path, "utf8")).relayUrl).toBe("https://rotated.invalid/");

    // Now test the same atomic rotation over the remote SSH standalone helper.
    const revKey = randomBytes(32).toString("hex");
    const executor: WatcherExecutor = {
      async exec(command, _timeout, _max, stdin) {
        const result = spawnSync("/bin/sh", ["-c", command], {
          env: { HOME: home, PATH: process.env.PATH }, input: stdin, encoding: "utf8", timeout: 9000,
        });
        return { stdout: result.stdout, stderr: result.stderr, exitCode: result.status ?? 1 };
      },
    };
    const remoteBefore = await runRemoteWatcher(executor, "status", "vps", null, null, bundledWatcherModule, revKey);
    expect(remoteBefore.savedHostId).toBe(savedHostId);
    expect(storage.isValidRevision(remoteBefore.revision)).toBe(true);

    // Atomically rotate route again under the exact same savedHostId before remote Remove runs.
    const tmpRotate2 = path + ".rotate2";
    write({ routeId: randomUUID(), relayUrl: "https://rotated-two.invalid/" }, tmpRotate2);
    renameSync(tmpRotate2, path);

    const remoteRemoved = await runRemoteWatcher(
      executor,
      "remove",
      "vps",
      remoteBefore.savedHostId!,
      remoteBefore.revision!,
      bundledWatcherModule,
      revKey,
    );
    expect(remoteRemoved.state).toBe("error");
    expect(remoteRemoved.lastError).toBe(STALE_PAIRING_ERROR);
    expect(existsSync(path)).toBe(true);
    expect(JSON.parse(readFileSync(path, "utf8")).relayUrl).toBe("https://rotated-two.invalid/");
  });

  it("re-verifies revision after stop wait during Remove and aborts if rotated mid-stop", async () => {
    write();
    const { id, rev } = await currentLocalTarget();
    let releaseStop!: () => void;
    const stopGate = new Promise<void>(resolveStop => { releaseStop = resolveStop; });
    const rotatingMgr = local({
      storage: {
        ...storage,
        stopExternalLease: async () => {
          await stopGate;
          return true;
        },
      },
    });
    const [before] = await rotatingMgr.status();
    expect(before?.savedHostId).toBe(id);
    const removing = rotatingMgr.remove("local", before!.savedHostId!, before!.revision!);
    await flush();
    // Atomically rotate the pairing while Remove is waiting for stopExternalLease to finish.
    const tmpRotate = path + ".mid-stop";
    write({ routeId: randomUUID(), relayUrl: "https://mid-stop-rotated.invalid/" }, tmpRotate);
    renameSync(tmpRotate, path);
    releaseStop();
    const res = await removing;
    expect(res.state).toBe("error");
    expect(res.lastError).toBe(STALE_PAIRING_ERROR);
    expect(existsSync(path)).toBe(true);
    expect(JSON.parse(readFileSync(path, "utf8")).relayUrl).toBe("https://mid-stop-rotated.invalid/");
    expect(rev).not.toBe("");
    await rotatingMgr.shutdown();
  });
});

function linkInstead(file: string) {
  renameSync(file, file + ".old");
  symlinkSync(file + ".old", file);
}

describe("This Mac supervision", () => {
  it("runs real watcher polls against an empty Unix roster, stops and waits for quit without orphans", async () => {
    write();
    const server = createServer(client => client.once("data", () => client.end('{"id":"watch","result":{"agents":[]}}\n')));
    await new Promise<void>((done, fail) => server.once("error", fail).listen(socket, done));
    try {
      for (const quit of [false, true]) {
        const { id, rev } = await currentLocalTarget();
        const result = await manager.start("local", id, rev);
        expect(result.state).toBe("starting");
        const pid = vi.mocked(spawn).mock.results.at(-1)!.value.pid;
        expect(pid).toBeGreaterThan(1);
        expect(readLeasePid()).toEqual({ v: 1, owner: "local", pid, savedHostId, configPath: realpathSync(path) });
        safe(vi.mocked(spawn).mock.calls.at(-1));
        await vi.waitFor(() => expect(existsSync(path + ".state")).toBe(true));
        expect((await manager.status())[0]?.state).toBe("running");
        if (quit) {
          const preventDefault = vi.fn();
          await new Promise<void>(resolveQuit => manager.beforeQuit({ preventDefault }, resolveQuit));
          expect(preventDefault).toHaveBeenCalledOnce();
          await expect(manager.start("local", id, rev)).rejects.toThrow();
        } else {
          expect((await manager.stop("local", id, rev)).state).toBe("stopped");
          expect(existsSync(path + ".pid")).toBe(false);
          unlinkSync(path + ".state");
        }
        dead(pid);
      }
    } finally {
      server.close();
    }
  });

  it("serializes rapid starts, stop and removal including state", async () => {
    write();
    writeFileSync(path + ".state", "{}", { mode: 0o600 });
    const { id, rev } = await currentLocalTarget();
    const results = await Promise.all([
      manager.start("local", id, rev),
      manager.start("local", id, rev),
      manager.stop("local", id, rev),
      manager.remove("local", id, rev),
    ]);
    expect(results[2]?.state).toBe("stopped");
    expect(results[3]?.savedHostId).toBeNull();
    expect(spawn).toHaveBeenCalledTimes(1);
    dead(vi.mocked(spawn).mock.results[0]!.value.pid);
    expect(existsSync(path) || existsSync(path + ".state") || existsSync(path + ".pid")).toBe(false);
  });

  it("caps retries after failed spawns and cancels pending retries on stop", async () => {
    write();
    const { id, rev } = await currentLocalTarget();
    vi.useFakeTimers();
    vi.mocked(spawn).mockImplementation(() => {
      const child = new EventEmitter();
      queueMicrotask(() => child.emit("close", 1));
      return child as never;
    });
    try {
      await manager.start("local", id, rev);
      await vi.advanceTimersByTimeAsync(999);
      expect(spawn).toHaveBeenCalledTimes(1);
      await vi.advanceTimersByTimeAsync(60_000);
      expect(spawn).toHaveBeenCalledTimes(4);
      expect((await manager.status())[0]?.state).toBe("error");
      await manager.start("local", id, rev);
      await manager.stop("local", id, rev);
      await vi.advanceTimersByTimeAsync(60_000);
      expect(spawn).toHaveBeenCalledTimes(5);
    } finally {
      vi.mocked(spawn).mockReset();
    }
  });

  it("waits for a stubborn child, escalates to SIGKILL and resumes quit once", async () => {
    write();
    const { id, rev } = await currentLocalTarget();
    vi.useFakeTimers();
    const child = Object.assign(new EventEmitter(), { pid: 12345, kill: vi.fn() });
    vi.mocked(spawn).mockReturnValueOnce(child as never);
    await manager.start("local", id, rev);
    const event = { preventDefault: vi.fn() };
    const quit = vi.fn();
    manager.beforeQuit(event, quit);
    manager.beforeQuit(event, quit);
    expect(child.kill.mock.calls).toEqual([["SIGTERM"]]);
    await vi.advanceTimersByTimeAsync(1500);
    expect(child.kill.mock.calls).toEqual([["SIGTERM"], ["SIGKILL"]]);
    expect(quit).not.toHaveBeenCalled();
    child.emit("close");
    await flush();
    expect(quit).toHaveBeenCalledOnce();
    expect(manager.beforeQuit(event, quit)).toBe(false);
  });

  it("bounds quit recovery if kill throws or close never arrives after SIGKILL", async () => {
    write();
    const { id, rev } = await currentLocalTarget();
    vi.useFakeTimers();
    // Case 1: close never arrives after SIGKILL.
    const hung = Object.assign(new EventEmitter(), { pid: process.pid, kill: vi.fn() });
    vi.mocked(spawn).mockReturnValueOnce(hung as never);
    await manager.start("local", id, rev);
    const event1 = { preventDefault: vi.fn() };
    const quit1 = vi.fn();
    expect(manager.beforeQuit(event1, quit1)).toBe(true);
    await vi.advanceTimersByTimeAsync(1500);
    expect(hung.kill.mock.calls).toEqual([["SIGTERM"], ["SIGKILL"]]);
    expect(quit1).not.toHaveBeenCalled();
    await vi.advanceTimersByTimeAsync(1600);
    await flush();
    expect(quit1).toHaveBeenCalledOnce();
    expect(existsSync(path + ".pid")).toBe(false);

    // Case 2: both SIGTERM and SIGKILL throw without emitting close.
    const mgr2 = local();
    const { id: id2, rev: rev2 } = await currentLocalTarget(mgr2);
    const failing = Object.assign(new EventEmitter(), {
      pid: process.pid,
      kill: vi.fn(() => { throw new Error("EPERM"); }),
    });
    vi.mocked(spawn).mockReturnValueOnce(failing as never);
    await mgr2.start("local", id2, rev2);
    const event2 = { preventDefault: vi.fn() };
    const quit2 = vi.fn();
    expect(mgr2.beforeQuit(event2, quit2)).toBe(true);
    expect(failing.kill.mock.calls).toEqual([["SIGTERM"], ["SIGKILL"]]);
    await vi.advanceTimersByTimeAsync(1600);
    await flush();
    expect(quit2).toHaveBeenCalledOnce();
    expect(existsSync(path + ".pid")).toBe(false);
  });

  it("refuses every mutation in demo mode and when disconnected", async () => {
    write();
    for (const isDemo of [true, false]) {
      const blocked = new PushWatcherManager({
        isDemo, home, script, storage, machines: () => [{ ...thisMac, state: "offline" }], executor: () => null,
      });
      for (const action of ["start", "stop", "remove"] as const) {
        await expect(blocked[action]("local", savedHostId, sampleRevision)).rejects.toThrow();
      }
      if (isDemo) expect(await blocked.status()).toEqual([]);
    }
    expect(existsSync(path)).toBe(true);
    expect(spawn).not.toHaveBeenCalled();
  });
});

describe("unified local and SSH ownership on one HOME", () => {
  const execLocalShell: WatcherExecutor = {
    exec(command, _timeout, _max, stdin) {
      return new Promise((resolveExec, rejectExec) => {
        const proc = actualChildProcess.spawn("/bin/sh", ["-c", command], {
          env: { HOME: home, PATH: process.env.PATH },
          stdio: ["pipe", "pipe", "pipe"],
        });
        let stdout = "";
        let stderr = "";
        proc.stdout.setEncoding("utf8");
        proc.stderr.setEncoding("utf8");
        proc.stdout.on("data", chunk => { stdout += chunk; });
        proc.stderr.on("data", chunk => { stderr += chunk; });
        proc.on("error", rejectExec);
        proc.on("close", code => resolveExec({ stdout, stderr, exitCode: code ?? 1 }));
        if (stdin !== undefined) proc.stdin.end(stdin);
        else proc.stdin.end();
      });
    },
  };

  it("recognizes detached SSH watcher locally, preserves it on quit, and stops/removes cleanly", async () => {
    write();
    const revKey = randomBytes(32);
    const revKeyHex = revKey.toString("hex");
    const bundledPath = join(home, "watcher.mjs");
    writeFileSync(bundledPath, bundledWatcherModule, { mode: 0o700 });
    const localMgr = local({ script: bundledPath, revisionKey: revKey });

    // Start detached via SSH helper.
    const remoteStatus = await runRemoteWatcher(execLocalShell, "status", "vps", null, null, bundledWatcherModule, revKeyHex);
    const remoteStart = await runRemoteWatcher(
      execLocalShell, "start", "vps", remoteStatus.savedHostId!, remoteStatus.revision!, bundledWatcherModule, revKeyHex,
    );
    expect(remoteStart.state).toBe("running");
    const detachedLease = readLeasePid();
    expect(detachedLease.owner).toBe("detached");

    try {
      // Inspect locally on This Mac -> recognizes detached owner as running.
      const [localBefore] = await localMgr.status();
      expect(localBefore?.state).toBe("running");

      // Local Start refuses to spawn a second watcher and keeps the same detached PID.
      vi.mocked(spawn).mockClear();
      const localStart = await localMgr.start("local", localBefore!.savedHostId!, localBefore!.revision!);
      expect(localStart.state).toBe("running");
      expect(spawn).not.toHaveBeenCalled();
      expect(readLeasePid().pid).toBe(detachedLease.pid);

      // Desktop beforeQuit stops ONLY supervised local children and leaves detached watcher alive!
      const quitMgr = local({ script: bundledPath, revisionKey: revKey });
      const preventDefault = vi.fn();
      const quit = vi.fn();
      expect(quitMgr.beforeQuit({ preventDefault }, quit)).toBe(false);
      expect(preventDefault).not.toHaveBeenCalled();
      expect(() => process.kill(detachedLease.pid, 0)).not.toThrow();

      // Explicit local Stop withdraws lease and stops the detached watcher cleanly.
      const localStopped = await localMgr.stop("local", localBefore!.savedHostId!, localBefore!.revision!);
      expect(localStopped.state).toBe("stopped");
      dead(detachedLease.pid);
      expect(existsSync(path + ".pid")).toBe(false);

      // Start detached again, then explicit local Remove cleans up config, .state, .pid, and .mjs.
      writeFileSync(path + ".state", "{}", { mode: 0o600 });
      const remoteStart2 = await runRemoteWatcher(
        execLocalShell, "start", "vps", remoteStatus.savedHostId!, remoteStatus.revision!, bundledWatcherModule, revKeyHex,
      );
      expect(remoteStart2.state).toBe("running");
      const pid2 = readLeasePid().pid;
      const [localBeforeRemove] = await localMgr.status();
      const removed = await localMgr.remove("local", localBeforeRemove!.savedHostId!, localBeforeRemove!.revision!);
      expect(removed).toEqual(emptyStatus("local"));
      dead(pid2);
      for (const suffix of ["", ".state", ".pid", ".mjs"]) {
        expect(existsSync(path + suffix)).toBe(false);
      }
    } finally {
      await localMgr.shutdown();
      try { unlinkSync(path + ".pid"); } catch { /* already gone */ }
    }
  });

  it("recognizes local supervised watcher via SSH helper and stops/removes cleanly without respawn", async () => {
    write();
    const revKey = randomBytes(32);
    const revKeyHex = revKey.toString("hex");
    const bundledPath = join(home, "watcher.mjs");
    writeFileSync(bundledPath, bundledWatcherModule, { mode: 0o700 });
    const localMgr = local({ script: bundledPath, revisionKey: revKey });

    try {
      const { id, rev } = await currentLocalTarget(localMgr);
      await localMgr.start("local", id, rev);
      const localLease = readLeasePid();
      expect(localLease.owner).toBe("local");

      // SSH helper sees local supervised watcher as running and refuses to spawn a duplicate.
      const remoteInspect = await runRemoteWatcher(execLocalShell, "status", "vps", null, null, bundledWatcherModule, revKeyHex);
      expect(remoteInspect.state).toBe("running");
      const remoteStart = await runRemoteWatcher(
        execLocalShell, "start", "vps", remoteInspect.savedHostId!, remoteInspect.revision!, bundledWatcherModule, revKeyHex,
      );
      expect(remoteStart.state).toBe("running");
      expect(readLeasePid().pid).toBe(localLease.pid);

      // SSH Stop withdraws lease -> local child exits itself cleanly -> local manager does NOT respawn
      // even past the first 1s retry window.
      vi.mocked(spawn).mockClear();
      const remoteStop = await runRemoteWatcher(
        execLocalShell, "stop", "vps", remoteInspect.savedHostId!, remoteInspect.revision!, bundledWatcherModule, revKeyHex,
      );
      expect(remoteStop.state).toBe("stopped");
      dead(localLease.pid);
      await new Promise(resolveDelay => setTimeout(resolveDelay, 1350));
      expect(spawn).not.toHaveBeenCalled();
      expect(existsSync(path + ".pid")).toBe(false);
      expect((await localMgr.status())[0]?.state).toBe("stopped");

      // Start locally again, then SSH Remove stops it and deletes config, .state, .pid, and .mjs.
      writeFileSync(path + ".state", "{}", { mode: 0o600 });
      writeFileSync(path + ".mjs", "// leftover", { mode: 0o600 });
      await localMgr.start("local", id, rev);
      const pid2 = readLeasePid().pid;
      const remoteInspect2 = await runRemoteWatcher(execLocalShell, "status", "vps", null, null, bundledWatcherModule, revKeyHex);
      expect(remoteInspect2.state).toBe("running");
      const remoteRemoved = await runRemoteWatcher(
        execLocalShell, "remove", "vps", remoteInspect2.savedHostId!, remoteInspect2.revision!, bundledWatcherModule, revKeyHex,
      );
      expect(remoteRemoved).toEqual(emptyStatus("vps"));
      dead(pid2);
      for (const suffix of ["", ".state", ".pid", ".mjs"]) {
        expect(existsSync(path + suffix)).toBe(false);
      }
    } finally {
      await localMgr.shutdown();
    }
  });

  it("keeps revocable backoff intent across retries so SSH Stop or beforeQuit prevents respawn", async () => {
    write();
    const revKey = randomBytes(32);
    const revKeyHex = revKey.toString("hex");
    const bundledPath = join(home, "watcher.mjs");
    writeFileSync(bundledPath, bundledWatcherModule, { mode: 0o700 });
    const localMgr = local({ script: bundledPath, revisionKey: revKey });

    try {
      const { id, rev } = await currentLocalTarget(localMgr);
      await localMgr.start("local", id, rev);
      const firstLease = readLeasePid();
      expect(firstLease.owner).toBe("local");
      await vi.waitFor(async () => expect((await localMgr.status())[0]?.state).toBe("running"));

      // Capture the remote target before the unexpected child exit.
      const remoteBefore = await runRemoteWatcher(execLocalShell, "status", "vps", null, null, bundledWatcherModule, revKeyHex);
      expect(remoteBefore.state).toBe("running");

      // Fake only setTimeout/clearTimeout so real child exit + SSH helper run normally
      // while we can advance deterministically past all retry windows (1s + 2s + 4s).
      vi.useFakeTimers({ toFake: ["setTimeout", "clearTimeout"] });
      vi.mocked(spawn).mockClear();

      // Terminate only our own test child to simulate an unexpected crash.
      process.kill(firstLease.pid, "SIGKILL");
      await vi.waitFor(() => {
        const rec = readLeaseRecord();
        expect(rec.owner).toBe("local-backoff");
      });
      expect(lstatSync(path + ".pid").mode & 0o777).toBe(0o600);
      expect((await localMgr.status())[0]?.state).toBe("starting");

      // SSH Stop during the backoff window recognizes and withdraws local-backoff, returning stopped.
      const remoteStop = await runRemoteWatcher(
        execLocalShell, "stop", "vps", remoteBefore.savedHostId!, remoteBefore.revision!, bundledWatcherModule, revKeyHex,
      );
      expect(remoteStop.state).toBe("stopped");
      expect(existsSync(path + ".pid")).toBe(false);

      // Advance past all retry intervals (1s + 2s + 4s = 7s) and confirm zero respawn.
      await vi.advanceTimersByTimeAsync(10_000);
      expect(spawn).not.toHaveBeenCalled();
      expect(existsSync(path + ".pid")).toBe(false);
      expect((await localMgr.status())[0]?.state).toBe("stopped");

      // Verify beforeQuit also cleans up an active local-backoff intent belonging to this desktop process.
      vi.useRealTimers();
      await localMgr.start("local", id, rev);
      const secondLease = readLeasePid();
      await vi.waitFor(async () => expect((await localMgr.status())[0]?.state).toBe("running"));
      vi.useFakeTimers({ toFake: ["setTimeout", "clearTimeout"] });
      vi.mocked(spawn).mockClear();
      process.kill(secondLease.pid, "SIGKILL");
      await vi.waitFor(() => {
        expect(readLeaseRecord().owner).toBe("local-backoff");
      });
      const preventDefault = vi.fn();
      const quit = vi.fn();
      expect(localMgr.beforeQuit({ preventDefault }, quit)).toBe(false);
      expect(existsSync(path + ".pid")).toBe(false);
      await vi.advanceTimersByTimeAsync(10_000);
      expect(spawn).not.toHaveBeenCalled();
    } finally {
      vi.useRealTimers();
      await localMgr.shutdown();
    }
  });

  it("preserves a running local watcher and its lease when a second pairing causes ambiguity", async () => {
    write();
    const revKey = randomBytes(32);
    const bundledPath = join(home, "watcher.mjs");
    writeFileSync(bundledPath, bundledWatcherModule, { mode: 0o700 });
    const localMgr = local({ script: bundledPath, revisionKey: revKey });

    const otherId = randomUUID();
    const otherPath = join(dir, otherId + ".json");
    try {
      const { id, rev } = await currentLocalTarget(localMgr);
      await localMgr.start("local", id, rev);
      const leaseBefore = readLeasePid();
      expect(leaseBefore.owner).toBe("local");
      await vi.waitFor(async () => expect((await localMgr.status())[0]?.state).toBe("running"));

      // Add a second valid phone pairing so discovery throws ambiguity.
      write({ savedHostId: otherId }, otherPath);

      expect((await localMgr.status())[0]?.state).toBe("error");
      expect((await localMgr.start("local", id, rev)).state).toBe("error");
      expect((await localMgr.stop("local", id, rev)).state).toBe("error");
      expect((await localMgr.remove("local", id, rev)).state).toBe("error");

      // Both configs survive, the healthy watcher stays alive, and its lease remains intact.
      expect(existsSync(path)).toBe(true);
      expect(existsSync(otherPath)).toBe(true);
      expect(() => process.kill(leaseBefore.pid, 0)).not.toThrow();
      expect(readLeasePid()).toEqual(leaseBefore);

      // Removing the second pairing restores normal visibility and clean stop.
      unlinkSync(otherPath);
      expect((await localMgr.status())[0]?.state).toBe("running");
      expect((await localMgr.stop("local", id, rev)).state).toBe("stopped");
      dead(leaseBefore.pid);
      expect(existsSync(path + ".pid")).toBe(false);
    } finally {
      await localMgr.shutdown();
    }
  });

  it.each([
    ["stop", true],
    ["remove", true],
    ["stop", false],
    ["remove", false],
  ] as const)("never withdraws or stops a replacement detached watcher started during local %s (rotated=%s)", async (action, rotate) => {
    write();
    const revKey = randomBytes(32);
    const revKeyHex = revKey.toString("hex");
    const bundledPath = join(home, "watcher.mjs");
    writeFileSync(bundledPath, bundledWatcherModule, { mode: 0o700 });
    const localMgr = local({ script: bundledPath, revisionKey: revKey });

    let replacementPid: number | null = null;
    try {
      const { id, rev } = await currentLocalTarget(localMgr);

      // Wrap the real child so SIGTERM genuinely terminates it while close delivery to stopLocal
      // pauses at a controlled gate.
      let releaseClose!: () => void;
      const closeGate = new Promise<void>(resolveGate => { releaseClose = resolveGate; });
      let childExited!: () => void;
      const childExitedPromise = new Promise<void>(resolveExit => { childExited = resolveExit; });
      vi.mocked(spawn).mockImplementationOnce((...args) => {
        const real = actualChildProcess.spawn(...args);
        const proxy = Object.assign(new EventEmitter(), {
          get pid() { return real.pid; },
          get exitCode() { return real.exitCode; },
          get signalCode() { return real.signalCode; },
          kill: (sig?: NodeJS.Signals | number) => real.kill(sig),
        });
        real.once("spawn", () => proxy.emit("spawn"));
        real.on("error", err => proxy.emit("error", err));
        real.once("close", (code, sig) => {
          childExited();
          void closeGate.then(() => proxy.emit("close", code, sig));
        });
        return proxy as never;
      });

      await localMgr.start("local", id, rev);
      const localLease = readLeasePid();
      expect(localLease.owner).toBe("local");
      await vi.waitFor(async () => expect((await localMgr.status())[0]?.state).toBe("running"));

      // Begin local Stop or Remove; wait until the real local child has exited while stopLocal is still paused.
      const pending = localMgr[action]("local", id, rev);
      await childExitedPromise;
      dead(localLease.pid);

      // While teardown is paused, optionally rotate the pairing under the SAME UUID and start a real
      // detached replacement watcher through the SSH helper.
      if (rotate) {
        const tmpRotate = path + ".replace";
        write({ routeId: randomUUID(), relayUrl: "https://replacement.invalid/" }, tmpRotate);
        renameSync(tmpRotate, path);
      }
      const remoteBefore = await runRemoteWatcher(execLocalShell, "status", "vps", null, null, bundledWatcherModule, revKeyHex);
      expect(remoteBefore.savedHostId).toBe(savedHostId);
      const remoteStarted = await runRemoteWatcher(
        execLocalShell, "start", "vps", remoteBefore.savedHostId!, remoteBefore.revision!, bundledWatcherModule, revKeyHex,
      );
      expect(remoteStarted.state).toBe("running");
      const replacementLease = readLeasePid();
      expect(replacementLease.owner).toBe("detached");
      expect(replacementLease.pid).not.toBe(localLease.pid);
      replacementPid = replacementLease.pid;

      // Resume local teardown and await Stop/Remove.
      releaseClose();
      const result = await pending;
      expect(result.state).toBe("error");
      if (rotate) {
        expect(result.lastError).toBe(STALE_PAIRING_ERROR);
      }

      // Replacement detached watcher must remain alive with its lease and config file intact
      // even past its 250ms cooperative lease check interval.
      await new Promise(resolveWait => setTimeout(resolveWait, 350));
      expect(() => process.kill(replacementLease.pid, 0)).not.toThrow();
      expect(readLeasePid()).toEqual(replacementLease);
      expect(existsSync(path)).toBe(true);
      if (rotate) {
        expect(JSON.parse(readFileSync(path, "utf8")).relayUrl).toBe("https://replacement.invalid/");
      }
    } finally {
      await localMgr.shutdown();
      if (replacementPid !== null) {
        const st = await runRemoteWatcher(execLocalShell, "status", "vps", null, null, bundledWatcherModule, revKeyHex);
        if (st.savedHostId && st.revision && st.state === "running") {
          await runRemoteWatcher(execLocalShell, "stop", "vps", st.savedHostId, st.revision, bundledWatcherModule, revKeyHex);
        }
      }
    }
  });

  it("interoperates across local and SSH helpers when HOME traverses a permitted system symlink and still rejects untrusted symlinks", async () => {
    const symlinkBase = process.platform === "darwin" ? "/tmp" : tmpdir();
    const symlinkHome = mkdtempSync(join(symlinkBase, "push-syslink-"));
    const canonicalHome = realpathSync(symlinkHome);
    if (process.platform === "darwin") {
      expect(symlinkHome).not.toBe(canonicalHome);
    }
    const symlinkDir = join(symlinkHome, ".adari", "push-relay");
    const symlinkConfig = join(symlinkDir, savedHostId + ".json");
    const canonicalConfig = join(canonicalHome, ".adari", "push-relay", savedHostId + ".json");
    const symlinkSocket = join(symlinkHome, "test.sock");
    const symlinkScript = join(symlinkHome, "watcher.mjs");
    const untrustedLink = join(home, "untrusted-home-link");
    mkdirSync(symlinkDir, { recursive: true, mode: 0o700 });
    write({ socketPath: symlinkSocket }, symlinkConfig);
    writeFileSync(symlinkScript, bundledWatcherModule, { mode: 0o700 });
    symlinkSync(canonicalHome, untrustedLink);

    const execWithHome = (targetHome: string): WatcherExecutor => ({
      exec(command, _timeout, _max, stdin) {
        return new Promise((resolveExec, rejectExec) => {
          const proc = actualChildProcess.spawn("/bin/sh", ["-c", command], {
            env: { HOME: targetHome, PATH: process.env.PATH },
            stdio: ["pipe", "pipe", "pipe"],
          });
          let stdout = "";
          let stderr = "";
          proc.stdout.setEncoding("utf8");
          proc.stderr.setEncoding("utf8");
          proc.stdout.on("data", chunk => { stdout += chunk; });
          proc.stderr.on("data", chunk => { stderr += chunk; });
          proc.on("error", rejectExec);
          proc.on("close", code => resolveExec({ stdout, stderr, exitCode: code ?? 1 }));
          if (stdin !== undefined) proc.stdin.end(stdin);
          else proc.stdin.end();
        });
      },
    });

    const revKey = randomBytes(32);
    const revKeyHex = revKey.toString("hex");
    const symlinkMgr = local({ home: symlinkHome, script: symlinkScript, revisionKey: revKey });
    const canonicalMgr = local({ home: canonicalHome, script: symlinkScript, revisionKey: revKey });
    const server = createServer(client => client.once("data", () => client.end('{"id":"watch","result":{"agents":[]}}\n')));
    await new Promise<void>((done, fail) => server.once("error", fail).listen(symlinkSocket, done));

    try {
      // Untrusted user symlink to the exact same directory is still rejected.
      expect(() => storage.discover(untrustedLink, "local", revKey)).toThrow();
      expect(storage.isConfigPresentAndSafe(join(untrustedLink, ".adari", "push-relay", savedHostId + ".json"))).toBe(false);
      expect(storage.isConfigPresentAndSafe(symlinkConfig)).toBe(true);

      // Start local watcher through symlinked HOME + symlinked watcher.mjs path.
      const { id, rev } = await currentLocalTarget(symlinkMgr);
      await symlinkMgr.start("local", id, rev);
      const localLease = readLeasePid(canonicalConfig + ".pid");
      expect(localLease.owner).toBe("local");
      expect(localLease.configPath).toBe(canonicalConfig);
      // Confirm the spawned watcher actually runs its poll loop (did not exit early on argv[1] vs import.meta.url).
      await vi.waitFor(() => expect(existsSync(canonicalConfig + ".state")).toBe(true));

      // Both symlinked and canonical SSH HOME views recognize the running local watcher.
      const sshViaSymlink = await runRemoteWatcher(execWithHome(symlinkHome), "status", "vps", null, null, bundledWatcherModule, revKeyHex);
      const sshViaCanonical = await runRemoteWatcher(execWithHome(canonicalHome), "status", "vps", null, null, bundledWatcherModule, revKeyHex);
      expect(sshViaSymlink.state).toBe("running");
      expect(sshViaCanonical.state).toBe("running");
      expect(sshViaSymlink.revision).toBe(sshViaCanonical.revision);

      // SSH Stop via canonical HOME withdraws the lease and stops the local watcher cleanly.
      const stoppedLocal = await runRemoteWatcher(
        execWithHome(canonicalHome), "stop", "vps", sshViaCanonical.savedHostId!, sshViaCanonical.revision!, bundledWatcherModule, revKeyHex,
      );
      expect(stoppedLocal.state).toBe("stopped");
      dead(localLease.pid);
      expect(existsSync(canonicalConfig + ".pid")).toBe(false);

      // Start detached via SSH with symlinked HOME; local manager on canonical HOME sees and stops it.
      const detachedStarted = await runRemoteWatcher(
        execWithHome(symlinkHome), "start", "vps", sshViaSymlink.savedHostId!, sshViaSymlink.revision!, bundledWatcherModule, revKeyHex,
      );
      expect(detachedStarted.state).toBe("running");
      const detachedLease = readLeasePid(canonicalConfig + ".pid");
      expect(detachedLease.owner).toBe("detached");
      expect(detachedLease.configPath).toBe(canonicalConfig);

      const [seenLocally] = await canonicalMgr.status();
      expect(seenLocally?.state).toBe("running");
      const stoppedDetached = await canonicalMgr.stop("local", seenLocally!.savedHostId!, seenLocally!.revision!);
      expect(stoppedDetached.state).toBe("stopped");
      dead(detachedLease.pid);
      expect(existsSync(canonicalConfig + ".pid")).toBe(false);
    } finally {
      server.close();
      await symlinkMgr.shutdown();
      await canonicalMgr.shutdown();
      try {
        const st = await runRemoteWatcher(execWithHome(canonicalHome), "status", "vps", null, null, bundledWatcherModule, revKeyHex);
        if (st.savedHostId && st.revision && st.state === "running") {
          await runRemoteWatcher(execWithHome(canonicalHome), "stop", "vps", st.savedHostId, st.revision, bundledWatcherModule, revKeyHex);
        }
      } catch { /* best-effort cleanup */ }
      rmSync(canonicalHome, { recursive: true, force: true });
    }
  });
});

describe("portable Linux /proc PID verification and atomic/abandoned leases", () => {
  it("verifies Linux /proc uid and exact NUL-separated argv, rejecting mismatches and unavailable /proc", () => {
    const procRoot = join(home, "mock-proc");
    const uid = process.getuid!();
    mkdirSync(join(procRoot, "self"), { recursive: true });
    mkdirSync(join(procRoot, "4242"), { recursive: true });
    mkdirSync(join(procRoot, "4243"), { recursive: true });
    mkdirSync(join(procRoot, "4244"), { recursive: true });
    mkdirSync(join(procRoot, "4245"), { recursive: true });
    mkdirSync(join(procRoot, "4246"), { recursive: true });

    writeFileSync(
      join(procRoot, "4242", "cmdline"),
      Buffer.from(["/usr/bin/node", path + ".mjs", path, "--background", ""].join("\0"), "utf8"),
    );
    writeFileSync(
      join(procRoot, "4243", "cmdline"),
      Buffer.from(["/opt/adari/electron", "/opt/adari/resources/watcher.mjs", path, "--local", ""].join("\0"), "utf8"),
    );
    // Spoofed argv with spaces inside one argument instead of NUL-separated elements.
    writeFileSync(
      join(procRoot, "4244", "cmdline"),
      Buffer.from(["/usr/bin/python3", `${path}.mjs ${path} --background`, ""].join("\0"), "utf8"),
    );
    // Malformed argv with an extra empty fifth argument (double trailing NUL).
    writeFileSync(
      join(procRoot, "4245", "cmdline"),
      Buffer.from(["/usr/bin/node", path + ".mjs", path, "--background", "", ""].join("\0"), "utf8"),
    );
    // Malformed argv missing the final terminating NUL.
    writeFileSync(
      join(procRoot, "4246", "cmdline"),
      Buffer.from(["/usr/bin/node", path + ".mjs", path, "--background"].join("\0"), "utf8"),
    );

    const linuxInspector: storage.ProcessInspector = {
      platform: "linux",
      uid,
      procRoot,
      alive: () => true,
    };

    const detachedLease: storage.ProcessLeaseRecord = { v: 1, owner: "detached", pid: 4242, savedHostId, configPath: path };
    const localLease: storage.ProcessLeaseRecord = { v: 1, owner: "local", pid: 4243, savedHostId, configPath: path };
    const spoofedLease: storage.ProcessLeaseRecord = { v: 1, owner: "detached", pid: 4244, savedHostId, configPath: path };
    const extraEmptyArgLease: storage.ProcessLeaseRecord = { v: 1, owner: "detached", pid: 4245, savedHostId, configPath: path };
    const unterminatedLease: storage.ProcessLeaseRecord = { v: 1, owner: "detached", pid: 4246, savedHostId, configPath: path };

    expect(storage.ownsLease(detachedLease, path, linuxInspector)).toBe(true);
    expect(storage.ownsLease(localLease, path, linuxInspector)).toBe(true);
    // Owner mismatch (detached PID checked as local) -> rejected.
    expect(storage.ownsLease({ ...detachedLease, owner: "local" }, path, linuxInspector)).toBe(false);
    // Spoofed single-arg string with spaces -> rejected.
    expect(storage.ownsLease(spoofedLease, path, linuxInspector)).toBe(false);
    // Extra empty fifth argument -> rejected.
    expect(storage.ownsLease(extraEmptyArgLease, path, linuxInspector)).toBe(false);
    // Unterminated final argument -> rejected.
    expect(storage.ownsLease(unterminatedLease, path, linuxInspector)).toBe(false);
    // Process scan also ignores malformed cmdlines when no valid watcher PID is present.
    expect(storage.hasAnyLiveWatcherProcess(path, { ...linuxInspector, listProcPids: () => [4244, 4245, 4246] })).toBe(false);
    // Wrong UID -> rejected.
    expect(storage.ownsLease(detachedLease, path, { ...linuxInspector, uid: uid + 1 })).toBe(false);
    // Non-existent PID when dead -> false.
    expect(storage.ownsLease({ ...detachedLease, pid: 9999 }, path, { ...linuxInspector, alive: () => false })).toBe(false);
    // Non-existent /proc/<pid> while alive(pid) is true -> fail closed!
    expect(() => storage.ownsLease({ ...detachedLease, pid: 9999 }, path, linuxInspector)).toThrow("Cannot verify watcher");
    // Unavailable /proc (missing /proc/self) -> fail closed!
    expect(() => storage.ownsLease(detachedLease, path, { ...linuxInspector, procRoot: join(home, "no-proc") }))
      .toThrow("Cannot verify watcher");
    // macOS ps unavailable while PID alive -> fail closed!
    expect(() => storage.ownsLease(detachedLease, path, {
      platform: "darwin",
      uid,
      alive: () => true,
      psCommand: () => { throw new Error("ENOENT"); },
    })).toThrow("Cannot verify watcher");
    // Unsupported platform -> fail closed!
    expect(() => storage.ownsLease(detachedLease, path, { platform: "win32", uid, alive: () => true }))
      .toThrow("Cannot verify watcher");

    // Process scan for abandoned-lease recovery finds live Linux watcher and returns false when absent.
    expect(storage.hasAnyLiveWatcherProcess(path, linuxInspector)).toBe(true);
    expect(storage.hasAnyLiveWatcherProcess(join(dir, randomUUID() + ".json"), linuxInspector)).toBe(false);
  });

  it("refuses Linux empty-lease recovery on EACCES/EPERM while skipping vanished PIDs", () => {
    write();
    const key = randomBytes(32);
    const discovered = storage.discover(home, "local", key)!;
    const pidFile = path + ".pid";
    const uid = process.getuid!();
    writeFileSync(pidFile, "", { mode: 0o600 });

    const errno = (code: string) => Object.assign(new Error(code), { code });

    // Live same-uid candidate whose cmdline read fails with EACCES -> refuse recovery!
    const eaccesInspector: storage.ProcessInspector = {
      platform: "linux",
      uid,
      procAvailable: () => true,
      listProcPids: () => [5001],
      readProcStat: () => ({ uid, isDirectory: true }),
      readProcCmdline: () => { throw errno("EACCES"); },
    };
    expect(() => storage.inspectLease(discovered, eaccesInspector)).toThrow("Cannot verify watcher");

    // Live same-uid candidate whose cmdline read fails with EPERM -> refuse recovery!
    const epermInspector: storage.ProcessInspector = {
      ...eaccesInspector,
      readProcCmdline: () => { throw errno("EPERM"); },
    };
    expect(() => storage.inspectLease(discovered, epermInspector)).toThrow("Cannot verify watcher");

    // Vanished PID (ENOENT/ESRCH on stat or cmdline while dead) -> skipped cleanly so recovery succeeds.
    const vanishedInspector: storage.ProcessInspector = {
      platform: "linux",
      uid,
      procAvailable: () => true,
      listProcPids: () => [5002, 5003],
      readProcStat: pid => (pid === 5002 ? null : { uid, isDirectory: true }),
      readProcCmdline: () => { throw errno("ESRCH"); },
      alive: () => false,
    };
    expect(storage.inspectLease(discovered, vanishedInspector)).toMatchObject({ state: "stopped", abandonedEmpty: expect.any(Object) });

    // Missing cmdline while PID is still reported alive -> fail closed!
    const liveUnreadableInspector: storage.ProcessInspector = {
      ...vanishedInspector,
      alive: () => true,
    };
    expect(() => storage.inspectLease(discovered, liveUnreadableInspector)).toThrow("Cannot verify watcher");
  });

  it("recovers safely from an abandoned 0-byte lease through PushWatcherManager and rejects unsafe files", async () => {
    write();
    const key = randomBytes(32);
    const discovered = storage.discover(home, "local", key)!;
    const pidFile = path + ".pid";
    const bundledPath = join(home, "watcher.mjs");
    writeFileSync(bundledPath, bundledWatcherModule, { mode: 0o700 });

    // Real PushWatcherManager path (no fake empty process list): recovers an abandoned 0-byte
    // private lease BEFORE spawning the local child so the newly spawned child is not rejected.
    writeFileSync(pidFile, "", { mode: 0o600 });
    const realMgr = local({ script: bundledPath, revisionKey: key });
    try {
      const [before] = await realMgr.status();
      expect(before?.state).toBe("stopped");
      const started = await realMgr.start("local", before!.savedHostId!, before!.revision!);
      expect(started.state).toBe("starting");
      await vi.waitFor(async () => expect((await realMgr.status())[0]?.state).toBe("running"));
      const lease = readLeasePid(pidFile);
      expect(lease.owner).toBe("local");
      expect(() => process.kill(lease.pid, 0)).not.toThrow();
      const stopped = await realMgr.stop("local", before!.savedHostId!, before!.revision!);
      expect(stopped.state).toBe("stopped");
      dead(lease.pid);
      expect(existsSync(pidFile)).toBe(false);
    } finally {
      await realMgr.shutdown();
    }

    const noLive: storage.ProcessInspector = { platform: "darwin", uid: process.getuid!(), psAllCommands: () => "" };
    // Abandoned 0-byte file when a live watcher IS running -> fails closed.
    writeFileSync(pidFile, "", { mode: 0o600 });
    const hasLive: storage.ProcessInspector = {
      platform: "darwin",
      uid: process.getuid!(),
      psAllCommands: () => `/usr/bin/node ${path}.mjs ${path} --background\n`,
    };
    expect(() => storage.inspectLease(discovered, hasLive)).toThrow("Active watcher without lease");

    // Hard-linked 0-byte file -> rejected as unsafe!
    const extraLink = path + ".pid.hardlink";
    linkSync(pidFile, extraLink);
    expect(() => storage.inspectLease(discovered, noLive)).toThrow("Unsafe watcher file");
    unlinkSync(extraLink);

    // Symlink -> rejected as unsafe!
    unlinkSync(pidFile);
    symlinkSync(path, pidFile);
    expect(() => storage.inspectLease(discovered, noLive)).toThrow("Unsafe watcher file");
    unlinkSync(pidFile);

    // Wrong permissions (0644) -> rejected as unsafe!
    writeFileSync(pidFile, "", { mode: 0o644 });
    expect(() => storage.inspectLease(discovered, noLive)).toThrow("Unsafe watcher file");
  });
});

describe("SSH watcher", () => {
  it("sends stdin and EOF over the authenticated exec channel and enforces maxStdinBytes", async () => {
    const channel = Object.assign(new EventEmitter(), {
      stderr: new EventEmitter(),
      close: vi.fn(),
      end: vi.fn(() => {
        channel.emit("data", Buffer.from("null"));
        channel.emit("close", 0);
      }),
    });
    const client = Object.assign(new EventEmitter(), {
      exec: vi.fn((_command, ready) => ready(undefined, channel)), end: vi.fn(), destroy: vi.fn(),
    });
    const connect = vi.fn(async () => client as never);
    const pool = new SshCommandPool({} as never, {} as never, connect);
    try {
      // Oversized stdin (256 KiB + 1 byte) rejected BEFORE acquiring an SSH client.
      await expect(pool.exec("true", 5000, 2048, "x".repeat(defaultMaxExecStdinBytes + 1))).rejects.toThrow("limit");
      expect(connect).not.toHaveBeenCalled();

      // Multi-byte UTF-8 stdin whose JS length <= limit but byte length > limit rejected before connect.
      const multibyte = "\u2603".repeat(Math.floor(defaultMaxExecStdinBytes / 3) + 1); // 3 bytes per char
      expect(multibyte.length).toBeLessThan(defaultMaxExecStdinBytes);
      expect(Buffer.byteLength(multibyte, "utf8")).toBeGreaterThan(defaultMaxExecStdinBytes);
      await expect(pool.exec("true", 5000, 2048, multibyte)).rejects.toThrow("limit");
      expect(connect).not.toHaveBeenCalled();

      // Exact boundary (256 KiB) succeeds.
      await expect(pool.exec("true", 5000, 2048, "x".repeat(defaultMaxExecStdinBytes))).resolves.toMatchObject({ exitCode: 0 });
      expect(connect).toHaveBeenCalledTimes(1);

      // Normal start payload has plenty of headroom under defaultMaxExecStdinBytes.
      const startCmd = watcherCommand("start", "remote", savedHostId, sampleRevision, bundledWatcherModule);
      expect(Buffer.byteLength(startCmd.stdin, "utf8")).toBeLessThan(defaultMaxExecStdinBytes);
      await expect(pool.exec(startCmd.command, 5000, 2048, startCmd.stdin)).resolves.toMatchObject({ exitCode: 0 });

      // Omitted stdin works without calling channel.end.
      channel.end.mockClear();
      client.exec.mockImplementationOnce((_cmd, ready) => {
        const noStdinCh = Object.assign(new EventEmitter(), { stderr: new EventEmitter(), close: vi.fn(), end: vi.fn() });
        ready(undefined, noStdinCh);
        queueMicrotask(() => { noStdinCh.emit("data", Buffer.from("ok")); noStdinCh.emit("close", 0); });
        return client;
      });
      await expect(pool.exec("echo ok", 5000, 2048)).resolves.toMatchObject({ stdout: "ok", exitCode: 0 });

      // Normal status command delivers stdin and keeps program out of command string.
      await runRemoteWatcher(pool, "status", "remote", null, null, "/* test program */");
      expect(channel.end).toHaveBeenCalledWith(expect.stringContaining("/* test program */"));
      expect(client.exec.mock.calls.at(-1)?.[0]).not.toContain("test program");
    } finally {
      pool.close();
    }
  });

  it("closes late-delivered SSH channels with zero writes after timeout", async () => {
    vi.useFakeTimers();
    let deliver!: (err: Error | undefined, ch: unknown) => void;
    const client = Object.assign(new EventEmitter(), {
      exec: vi.fn((_command, ready) => { deliver = ready; }), end: vi.fn(), destroy: vi.fn(),
    });
    const pool = new SshCommandPool({} as never, {} as never, async () => client as never);
    try {
      const pending = pool.exec("cat", 1000, 2048, "payload");
      const caught = pending.catch(e => e);
      await vi.advanceTimersByTimeAsync(1000);
      expect(await caught).toBeInstanceOf(Error);
      const lateChannel = Object.assign(new EventEmitter(), { stderr: new EventEmitter(), close: vi.fn(), end: vi.fn() });
      deliver(undefined, lateChannel);
      expect(lateChannel.close).toHaveBeenCalledOnce();
      expect(lateChannel.end).not.toHaveBeenCalled();
    } finally {
      pool.close();
    }
  });

  it("executes the actual standalone stdin program locally through inspect, install, stop and removal", async () => {
    const revKey = randomBytes(32).toString("hex");
    const executor: WatcherExecutor = {
      async exec(command, _timeout, _max, stdin) {
        safe(command);
        expect(command).not.toContain(savedHostId);
        expect(command).toContain("node --input-type=module -");
        expect(stdin).toContain("process.versions.node");
        expect(stdin).not.toContain(publishToken);
        expect(stdin).not.toContain(routingSecret);
        const result = spawnSync("/bin/sh", ["-c", command], {
          env: { HOME: home, PATH: process.env.PATH }, input: stdin, encoding: "utf8", timeout: 9000,
        });
        safe(result.stdout);
        safe(result.stderr);
        expect(result.status).toBe(0);
        return { stdout: result.stdout, stderr: result.stderr, exitCode: result.status! };
      },
    };
    const run = (action: "start" | "stop" | "remove" | "status", target?: { id: string; rev: string }) =>
      runRemoteWatcher(
        executor,
        action,
        "vps",
        action === "status" ? null : target!.id,
        action === "status" ? null : target!.rev,
        bundledWatcherModule,
        revKey,
      );
    expect(await run("status")).toEqual(emptyStatus("vps"));
    write({ backend: "tmux", socketPath: undefined });
    expect((await run("status")).backend).toBe("tmux");
    write();
    const inspected = await run("status");
    expect(inspected.backend).toBe("herdr");
    const target = { id: inspected.savedHostId!, rev: inspected.revision! };
    expect(existsSync(path + ".mjs")).toBe(false);
    // A stale legacy PID now belongs to this test runner. It must not be mistaken for the watcher.
    writeFileSync(path + ".pid", String(process.pid), { mode: 0o600 });
    expect((await run("status")).state).toBe("stopped");
    expect((await run("start", target)).state).toBe("running");
    const pid = readLeasePid().pid;
    expect(lstatSync(path + ".pid").mode & 0o777).toBe(0o600);
    expect(lstatSync(path + ".mjs").mode & 0o777).toBe(0o600);
    expect((await run("status")).state).toBe("running");
    expect((await run("start", target)).state).toBe("running");
    expect(readLeasePid().pid).toBe(pid);
    expect((await run("stop", target)).state).toBe("stopped");
    dead(pid);
    expect(existsSync(path)).toBe(true);
    writeFileSync(path + ".state", "{}", { mode: 0o600 });
    await run("start", target);
    const second = readLeasePid().pid;
    expect(await run("remove", target)).toEqual(emptyStatus("vps"));
    dead(second);
    for (const suffix of ["", ".state", ".mjs", ".pid"]) expect(existsSync(path + suffix)).toBe(false);
  });

  it("keeps actions and untrusted input out of the shell and enforces Node 22.13", async () => {
    const request = watcherCommand("start", "$(exit 1)" + bearer, null, null, "TEST");
    expect(request.command).toBe(watcherCommand("stop", "host", null, null, "").command);
    safe(request.command);
    const result = await runRemoteWatcher(
      { exec: async () => ({ stdout: "", stderr: bearer, exitCode: 22 }) },
      "start",
      "host",
      savedHostId,
      sampleRevision,
      "",
    );
    const { command, stdin } = watcherCommand("status", "vps", null, null, bundledWatcherModule);
    const oldNode = spawnSync("/bin/sh", ["-c", command], {
      env: { HOME: home, PATH: process.env.PATH },
      input: 'Object.defineProperty(process.versions, "node", { value: "22.12.0" });\n' + stdin,
    });
    expect(oldNode.status).toBe(22);
    expect(result.lastError).toContain("22.13");
    safe(result);
  });

  it("serializes remote requests and refuses queued work if the host has been replaced", async () => {
    const host = sshHost("vps", "Server");
    let release!: () => void;
    const pending = new Promise<void>(resolvePending => { release = resolvePending; });
    const exec = vi.fn(async () => {
      await pending;
      return {
        stdout: JSON.stringify({ savedHostId, relayOrigin, backend: "tmux", revision: sampleRevision, running: true }),
        stderr: "",
        exitCode: 0,
      };
    });
    let executor = { exec };
    const remote = new PushWatcherManager({ isDemo: false, script, home, machines: () => [host], executor: () => executor });
    const started = remote.start(host.id, savedHostId, sampleRevision);
    const queued = remote.remove(host.id, savedHostId, sampleRevision);
    await flush();
    expect(exec).toHaveBeenCalledOnce();
    executor = { exec };
    release();
    await started;
    await expect(queued).rejects.toThrow("disconnected");
    expect(exec).toHaveBeenCalledOnce();
  });

  it("derives a distinct per-machine revision key for each SSH host without exposing the root key", async () => {
    write();
    const rootKey = randomBytes(32);
    const rootKeyHex = rootKey.toString("hex");
    const hostA = sshHost("vps-a", "VPS A");
    const hostB = sshHost("vps-b", "VPS B");
    const captured = new Map<string, string>();
    const makeExec = (machineId: string): WatcherExecutor => ({
      exec: vi.fn(async (_cmd, _timeout, _max, stdin) => {
        captured.set(machineId, stdin ?? "");
        return { stdout: "null", stderr: "", exitCode: 0 };
      }),
    });
    const execA = makeExec(hostA.id);
    const execB = makeExec(hostB.id);
    const multi = new PushWatcherManager({
      isDemo: false,
      machines: () => [thisMac, hostA, hostB],
      executor: id => (id === hostA.id ? execA : id === hostB.id ? execB : null),
      home,
      script,
      storage,
      revisionKey: rootKey,
    });
    try {
      const statuses = await multi.status();
      const localStatus = statuses.find(s => s.machineId === "local");
      expect(localStatus?.revision).toBe(storage.discover(home, "local", rootKey)?.revision);

      const extractKey = (stdin: string) => {
        const line = stdin.split("\n")[0]!;
        const json = line.replace(/^const watcherRequest = /, "").replace(/;$/, "");
        return (JSON.parse(json) as { revisionKey: string }).revisionKey;
      };
      const stdinA = captured.get(hostA.id)!;
      const stdinB = captured.get(hostB.id)!;
      expect(stdinA).not.toContain(rootKeyHex);
      expect(stdinB).not.toContain(rootKeyHex);

      const expectedA = createHmac("sha256", rootKey).update("push-watcher-machine:" + hostA.id).digest("hex");
      const expectedB = createHmac("sha256", rootKey).update("push-watcher-machine:" + hostB.id).digest("hex");
      expect(extractKey(stdinA)).toBe(expectedA);
      expect(extractKey(stdinB)).toBe(expectedB);
      expect(deriveMachineRevisionKey(rootKey, hostA.id)).toBe(expectedA);
      expect(expectedA).not.toBe(expectedB);
    } finally {
      await multi.shutdown();
    }
  });

  it("rejects unsafe PID and script destinations without following symlinks", async () => {
    write();
    const revKey = randomBytes(32).toString("hex");
    const statusRes = spawnSync("/bin/sh", ["-c", watcherCommand("status", "vps", null, null, bundledWatcherModule, revKey).command], {
      env: { HOME: home, PATH: process.env.PATH },
      input: watcherCommand("status", "vps", null, null, bundledWatcherModule, revKey).stdin,
      encoding: "utf8",
    });
    const rev = (JSON.parse(statusRes.stdout) as { revision: string }).revision;
    const before = readFileSync(path);
    for (const suffix of [".pid", ".mjs"]) {
      symlinkSync(path, path + suffix);
      const { command, stdin } = watcherCommand("start", "vps", savedHostId, rev, bundledWatcherModule, revKey);
      const result = spawnSync("/bin/sh", ["-c", command], { env: { HOME: home, PATH: process.env.PATH }, input: stdin, encoding: "utf8" });
      expect(result.status).toBe(1);
      expect(result.stdout + result.stderr).toBe("");
      expect(readFileSync(path).equals(before)).toBe(true);
      unlinkSync(path + suffix);
    }
  });
});

describe("redacted watcher IPC and Machines", () => {
  it("rebuilds status at the IPC boundary and validates (machineId, savedHostId, revision)", async () => {
    const host = sshHost("vps", "Server");
    const response = {
      savedHostId,
      relayOrigin,
      backend: "tmux",
      revision: sampleRevision,
      running: true,
      publishToken,
      routingSecret,
      lastError: "Bearer " + bearer,
    };
    const executor = { exec: vi.fn(async () => ({ stdout: JSON.stringify(response), stderr: bearer, exitCode: 0 })) };
    const pushWatcher = new PushWatcherManager({ isDemo: false, machines: () => [host], executor: () => executor, script, home });
    const info = { demo: false };
    registerIpc({ info, pushWatcher } as never);
    const call = (channel: string, ...args: unknown[]) => handlers.get(channel)!({ senderFrame: { url: APP_ORIGIN }, sender: { id: 3 } }, ...args);
    const result = await call(IPC.pushWatcherStatus);
    expect(result).toEqual([{
      machineId: host.id, savedHostId, relayOrigin, backend: "tmux", revision: sampleRevision, state: "running", lastError: null,
    }]);
    safe(result);
    response.relayOrigin = "https://" + bearer + ".invalid";
    safe(await call(IPC.pushWatcherStart, host.id, savedHostId, sampleRevision));
    executor.exec.mockRejectedValueOnce(Error("Bearer " + bearer + routingSecret));
    const error = await call(IPC.pushWatcherStop, host.id, savedHostId, sampleRevision);
    safe(error);
    expect(error).toMatchObject({ state: "error" });
    expect(() => call(IPC.pushWatcherStatus, 1)).toThrow();
    expect(() => call(IPC.pushWatcherStart, host.id)).toThrow();
    expect(() => call(IPC.pushWatcherStart, host.id, savedHostId)).toThrow();
    expect(() => call(IPC.pushWatcherStart, host.id, "", sampleRevision)).toThrow();
    expect(() => call(IPC.pushWatcherStart, host.id, savedHostId, "x".repeat(129))).toThrow();
    expect(() => call(IPC.pushWatcherStart, { id: host.id }, savedHostId, sampleRevision)).toThrow();
    expect(() => call(IPC.pushWatcherStop, host.id, savedHostId, sampleRevision, "extra")).toThrow();
    info.demo = true;
    expect(await call(IPC.pushWatcherStatus)).toEqual([]);
    expect(() => call(IPC.pushWatcherRemove, host.id, savedHostId, sampleRevision)).toThrow();
  });

  it("shows accurate states, binds captured confirmation target, and hides controls in demo and showcase", async () => {
    const rev1 = "rev-11111111111-22222222222-33333333333-4444444444";
    const rev2 = "rev-AAAAAAAAAAA-BBBBBBBBBBB-CCCCCCCCCCC-DDDDDDDDDD";
    let state: PushWatcherStatus = { ...emptyStatus("local"), savedHostId, relayOrigin, backend: "herdr", revision: rev1 };
    const pushWatcher = {
      status: vi.fn(async () => [state, { ...state, machineId: "tmux", backend: "tmux", state: "running" }, emptyStatus("vps")]),
      start: vi.fn(async () => (state = { ...state, state: "running" })),
      stop: vi.fn(async () => (state = { ...state, state: "stopped" })),
      remove: vi.fn(async () => (state = emptyStatus("local"))),
    };
    const bridge = { ...settingsBridge().bridge, pushWatcher };
    const run = mountSettings("machines", { bridge, hosts: [
      thisMac, sshHost("tmux", "Linux"), sshHost("vps", "Other"), sshHost("down", "Down", { state: "offline" }),
    ] });
    await flush();
    const row = (id: string) => run.find(el => el.props["data-push-watcher"] === id);
    const text = (id: string) => elements(row(id)).map(e => e.props.children).filter(c => typeof c === "string");
    const click = async (title: string) => {
      const button = elements(row("local")).find(el => el.props.children === title)!;
      expect(button.props.disabled).toBe(false);
      (button.props.onClick as () => void)();
      await flush();
    };
    expect(text("local")).toContain("Ready (stopped)");
    expect(text("local")).toContain(relayOrigin);
    expect(text("tmux")).toContain("Running · tmux");
    expect(text("vps")).toContain("Not paired");
    expect(elements(row("down")).filter(el => el.type === "button").map(el => el.props.disabled)).toEqual([true, true]);
    await click("Start watcher");
    expect(pushWatcher.start).toHaveBeenCalledWith("local", savedHostId, rev1);
    expect(text("local")).toContain("Running · Herdr");
    await click("Stop");
    expect(pushWatcher.stop).toHaveBeenCalledWith("local", savedHostId, rev1);
    await click("Remove config");
    expect(pushWatcher.remove).not.toHaveBeenCalled();

    // Even if a refresh replaces the pairing while the dialog is open, confirm sends the captured (savedHostId, rev1)!
    const otherId = randomUUID();
    state = { ...emptyStatus("local"), savedHostId: otherId, relayOrigin: "https://other.invalid", backend: "tmux", revision: rev2 };
    const refreshBtn = run.all(el => el.type === "button" && el.props.children === "Refresh")[0]!;
    (refreshBtn.props.onClick as () => void)();
    await flush();
    (run.find(el => el.props["data-confirm"] === "watcher")!.props.onClick as () => void)();
    await flush();
    expect(pushWatcher.remove).toHaveBeenCalledWith("local", savedHostId, rev1);
    expect(text("local")).toContain("Not paired");
    run.view.unmount();

    // Demo mode hides the section and skips polling.
    pushWatcher.status.mockClear();
    const demo = mountSettings("machines", { bridge, extra: { info: { ...appInfo, demo: true } } });
    await flush();
    expect(demo.find(el => el.props["data-set-sec"] === "mobile-push")).toBeUndefined();
    expect(pushWatcher.status).not.toHaveBeenCalled();
    demo.view.unmount();

    // Showcase mode (info.demo === false, only demo hosts) also hides the section and skips polling.
    pushWatcher.status.mockClear();
    const demoOnlyHost: HostView = { ...sshHost("demo-1", "Demo Mac"), kind: "demo", address: "demo" } as HostView;
    const showcase = mountSettings("machines", { bridge, hosts: [demoOnlyHost], extra: { info: { ...appInfo, demo: false } } });
    await flush();
    expect(showcase.find(el => el.props["data-set-sec"] === "mobile-push")).toBeUndefined();
    expect(pushWatcher.status).not.toHaveBeenCalled();
    showcase.view.unmount();
  });

  it("masks account names and origins when Hide emails is on and never flashes unmasked on section switch", async () => {
    let hideEmailsPref = false;
    let deferPrefs: ((value: { hideEmails: boolean }) => void) | null = null;
    const usagePrefs = vi.fn(() => {
      if (hideEmailsPref) {
        return new Promise<{ hideEmails: boolean }>(resolvePrefs => { deferPrefs = resolvePrefs; });
      }
      return Promise.resolve({ hideEmails: false });
    });
    const bridge = {
      ...settingsBridge().bridge,
      usagePrefs,
      pushWatcher: {
        status: vi.fn(async () => [{
          ...emptyStatus("id"), savedHostId, backend: "tmux" as const, relayOrigin, revision: sampleRevision,
        }]),
        start: vi.fn(),
        stop: vi.fn(),
        remove: vi.fn(),
      },
    };
    const hosts = [sshHost("id", "person@example.invalid")];
    const run = mountSettings("machines", { bridge, hosts });
    await flush();
    const words = () => {
      const row = run.find(el => el.props["data-push-watcher"] === "id");
      return elements(row).map(e => e.props.children).filter(c => typeof c === "string").join(" ");
    };
    expect(words()).toContain(relayOrigin);
    expect(words()).toContain("person@example.invalid");

    // Leave Machines -> Usage, enable Hide emails, then return to Machines with usagePrefs still pending.
    run.rerender({ section: "usage" });
    await flush();
    hideEmailsPref = true;
    run.rerender({ section: "machines" });

    // Even BEFORE usagePrefs resolves on the first frame back in Machines, labels and origin are masked!
    expect(words()).toContain("Relay hidden");
    expect(words()).not.toContain("person@");
    expect(words()).not.toContain(relayOrigin);

    deferPrefs!({ hideEmails: true });
    await flush();
    expect(words()).toContain("Relay hidden");
    expect(words()).not.toContain("person@");
    expect(words()).not.toContain(relayOrigin);
    run.view.unmount();
  });
});
