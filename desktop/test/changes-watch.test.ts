import { execFileSync, execSync } from "node:child_process";
import { mkdirSync, mkdtempSync, realpathSync, renameSync, rmSync, watch, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, describe, expect, it, vi } from "vitest";
import { ChangesService } from "../src/main/changes/service";
import { fingerprintIntervalMs, watchChanges } from "../src/main/changes/watch";
import type { HerdrHostBackend } from "../src/main/herdr/backend";
import { decodeSessionTopology } from "../src/main/herdr/wire";
import { defaultChangesLimits, fingerprintCommand, gitOutput, notARepositoryMarker } from "../src/shared/changes/git";
import type { ReadOnlyCommandRunner } from "../src/shared/changes/reader";
import type { ChangesUpdatedEvent, HostView } from "../src/shared/ipc-contract";

/** Set by a test: stands in for the system's own file watcher. */
const systemWatch = vi.hoisted(() => ({ replaced: null as ((...args: never[]) => unknown) | null }));
vi.mock("node:fs", async importOriginal => {
  const actual = await importOriginal<typeof import("node:fs")>();
  return { ...actual, watch: (...args: never[]) => ((systemWatch.replaced ?? actual.watch) as (...args: never[]) => unknown)(...args) };
});

/** The two reads a local watch makes: the git folder, and a fingerprint that never changes. */
const gitFolder = (git: string): ReadOnlyCommandRunner => ({
  runReadOnlyCommand: async cmd => cmd.includes("--absolute-git-dir") ? git : "123 45",
});

afterEach(() => {
  vi.useRealTimers();
  systemWatch.replaced = null;
});

describe("Changes notifications", () => {
  it("gates remote reads on the fingerprint, debounces and stops after close", async () => {
    vi.useFakeTimers();
    const changed = vi.fn();
    const runReadOnlyCommand = vi.fn().mockResolvedValueOnce("1 123").mockResolvedValueOnce("1 123")
      .mockRejectedValueOnce(new Error("offline")).mockResolvedValue("2 456");
    const watcher = watchChanges("/repo", false, { runReadOnlyCommand }, undefined, changed);
    await vi.advanceTimersByTimeAsync(3 * fingerprintIntervalMs + 249);
    expect(runReadOnlyCommand).toHaveBeenCalledTimes(4);
    expect(changed).not.toHaveBeenCalled();
    await vi.advanceTimersByTimeAsync(1);
    expect(changed).toHaveBeenCalledTimes(1);
    watcher.close();
    await vi.advanceTimersByTimeAsync(10000);
    expect(runReadOnlyCommand).toHaveBeenCalledTimes(4);
    expect(runReadOnlyCommand.mock.calls[3]![2].aborted).toBe(true);
  });

  it("cancels a queued push and closes a watch that arrives after switching away", async () => {
    vi.useFakeTimers();
    const close = vi.fn();
    const notify = vi.fn();
    const watcher = watchChanges("/repo", false, { runReadOnlyCommand: async () => "" }, async (_, sink) => {
      sink.changed();
      return { close };
    }, notify);
    watcher.close();
    await vi.advanceTimersByTimeAsync(500);
    expect(close).toHaveBeenCalledOnce();
    expect(notify).not.toHaveBeenCalled();
  });

  it("detects repeated unstaged edits, staging and commits without refreshing the index", () => {
    const root = mkdtempSync(join(tmpdir(), "watch-'"));
    try {
      const env = { ...process.env, HOME: root, GIT_CONFIG_NOSYSTEM: "1" };
      const git = (...args: string[]) => execFileSync("git", ["-c", "user.name=Fixture", "-c", "user.email=test@example.invalid", ...args], { cwd: root, env });
      const read = () => execSync(fingerprintCommand(root), { env, encoding: "utf8" });
      const write = (s: string) => writeFileSync(join(root, "file name"), s);
      git("init", "-q");
      write("a");
      git("add", ".");
      git("commit", "-qm", "initial");
      const clean = read();
      expect(read()).toBe(clean);
      write("bb");
      const first = read();
      write("ccc");
      const second = read();
      git("add", ".");
      const staged = read();
      git("commit", "-qm", "updated");
      expect(new Set([clean, first, second, staged, read()]).size).toBe(5);
    } finally {
      rmSync(root, { recursive: true, force: true });
    }
  });

  it("pushes once for an atomic index replacement and once for a HEAD write, and for no other file", async () => {
    const root = realpathSync(mkdtempSync(join(tmpdir(), "watch-")));
    const git = join(root, ".git");
    mkdirSync(git);
    let event: ((type: string, file: string | null) => void) | null = null;
    const close = vi.fn();
    const watched = vi.fn((_dir: string, _options: object, listener: typeof event) => {
      event = listener;
      return { on: () => undefined, close };
    });
    systemWatch.replaced = watched;
    const notify = vi.fn();
    const watcher = watchChanges(root, true, gitFolder(git), undefined, notify, 20);
    try {
      await vi.waitFor(() => expect(event).not.toBeNull());
      expect(watched.mock.calls[0]![0]).toBe(git);
      for (const file of ["index.lock", "index.lock", "index"]) event!("rename", file);
      await vi.waitFor(() => expect(notify).toHaveBeenCalledTimes(1));
      event!("change", "HEAD");
      await vi.waitFor(() => expect(notify).toHaveBeenCalledTimes(2));
      for (const file of ["index.lock", "HEAD.lock", "config", "objects"]) event!("rename", file);
      await new Promise(resolve => setTimeout(resolve, 80));
      expect(notify).toHaveBeenCalledTimes(2);
    } finally {
      watcher.close();
      rmSync(root, { recursive: true, force: true });
    }
    expect(close).toHaveBeenCalledOnce();
  });

  it("handles atomic index replacement and HEAD writes on the local filesystem", { timeout: 30_000 }, async ctx => {
    const root = realpathSync(mkdtempSync(join(tmpdir(), "watch-")));
    const git = join(root, ".git");
    execFileSync("git", ["init", "-q", root], { env: { ...process.env, HOME: root, GIT_CONFIG_NOSYSTEM: "1" } });
    const notify = vi.fn();
    // A bare watcher on the same folder: what the system itself says. A Mac whose event service is overloaded sends
    // events many seconds late or never, to any watcher. Only then is this skipped, never when the system sent one.
    const heard = new Set<string | null>();
    const control = watch(git, { persistent: false }, (_, file) => void heard.add(file));
    const watcher = watchChanges(root, true, gitFolder(git), undefined, notify, 20);
    const pushedAfter = async (file: string, write: () => void) => {
      heard.clear();
      notify.mockClear();
      write();
      const said = () => heard.has(file) || notify.mock.calls.length > 0;
      await vi.waitFor(() => expect(said()).toBe(true), { timeout: 5000 }).catch(() => undefined);
      if (!said()) ctx.skip("the system sent no file event within 5 s");
      await vi.waitFor(() => expect(notify).toHaveBeenCalled(), { timeout: 5000 });
    };
    try {
      await new Promise(resolve => setTimeout(resolve, 80));
      await pushedAfter("index", () => {
        writeFileSync(join(git, "index.lock"), "fixture");
        renameSync(join(git, "index.lock"), join(git, "index"));
      });
      await pushedAfter("HEAD", () => writeFileSync(join(git, "HEAD"), "ref: refs/heads/test\n"));
    } finally {
      control.close();
      watcher.close();
      rmSync(root, { recursive: true, force: true });
    }
  });
});

function sshRepoHost(folder: string): HostView {
  return {
    id: "h1",
    name: "Remote",
    kind: "ssh",
    address: "remote.example:22",
    platform: "darwin",
    state: "connected",
    error: null,
    topology: decodeSessionTopology({
      version: "0.9.5",
      protocol: 22,
      workspaces: [{ workspace_id: "w1", number: 1, label: "repo", focused: true, pane_count: 1, tab_count: 1, active_tab_id: "w1:t1", agent_status: "idle" }],
      tabs: [{ tab_id: "w1:t1", workspace_id: "w1", number: 1, label: "", focused: true, pane_count: 1, agent_status: "idle" }],
      panes: [{ pane_id: "w1:p1", terminal_id: "t1", workspace_id: "w1", tab_id: "w1:t1", focused: true, cwd: folder, agent: "claude", agent_status: "idle", revision: 1 }],
      layouts: [],
      agents: [{ pane_id: "w1:p1", agent: "claude", agent_status: "idle" }],
    }),
    fetchedAtMs: 1,
  };
}

describe("ChangesService watch resilience (B3 and B4)", () => {
  it("catches up once when a tracked file changes during the initial log read with zero subsequent events", async () => {
    vi.useFakeTimers();
    const nonce = "B3NONCE";
    let dirty = false;
    const notifications: ChangesUpdatedEvent[] = [];
    const runner: ReadOnlyCommandRunner = {
      runReadOnlyCommand: async (command) => {
        if (command.includes(nonce) && command.includes("status --porcelain")) {
          return gitOutput([
            ["TOP", "/repo\n"],
            ["HEAD", "main\n"],
            ["OID", "0123456789abcdef0123456789abcdef01234567\n"],
            ["STATUS", dirty ? " M src/app.ts\0" : ""],
            ["UNSTAGED", dirty ? "1\t0\tsrc/app.ts\0" : ""],
            ["STAGED", ""],
          ], nonce);
        }
        if (command.includes(nonce) && command.includes("log --no-color")) {
          // Tracked file edit lands after status read clean, while initial log is in flight.
          dirty = true;
          return gitOutput([
            ["OID", "0123456789abcdef0123456789abcdef01234567\n"],
            ["LOG", ""],
          ], nonce);
        }
        // Fingerprint reflects the edited tree from the very first check onward (no later changes).
        return dirty ? "2 999" : "1 111";
      },
    };
    const host = sshRepoHost("/repo");
    const backend = {
      kind: "ssh" as const,
      transcripts: () => null,
      changesRunner: () => runner,
    } as unknown as HerdrHostBackend;
    const service = new ChangesService(
      { list: () => [host], backend: () => backend },
      { nonce: () => nonce, notifyUpdated: (_ownerId, event) => notifications.push(event), pushDebounceMs: 50 },
    );

    const first = (await service.agent({ id: 1 }, "h1", "w1:p1"))!;
    expect(first.git.kind === "read" && first.git.read.kind).toBe("repository");
    expect(first.git.kind === "read" && first.git.read.kind === "repository" ? first.git.read.status.files : []).toHaveLength(0);

    // Watch installs its first valid baseline and emits exactly one catch-up notification.
    await vi.advanceTimersByTimeAsync(50);
    expect(notifications).toHaveLength(1);

    const caughtUp = (await service.agent({ id: 1 }, "h1", "w1:p1"))!;
    expect(caughtUp.git.kind === "read" && caughtUp.git.read.kind === "repository" ? caughtUp.git.read.status.files.map(f => f.path) : []).toEqual(["src/app.ts"]);

    // Subsequent fingerprint intervals see the same tree and never loop.
    await vi.advanceTimersByTimeAsync(3 * fingerprintIntervalMs);
    expect(notifications).toHaveLength(1);
    service.closeAll();
  });

  it("keeps the watch alive and recovers via bounded retry after a transient status timeout, and tears down cleanly on close or notARepository", async () => {
    vi.useFakeTimers();
    const nonce = "B4NONCE";
    let mode: "clean" | "timeout" | "dirty" | "notRepo" = "clean";
    let fingerprint = "1 100";
    let relayClosed = 0;
    const notifications: ChangesUpdatedEvent[] = [];

    const runner: ReadOnlyCommandRunner = {
      runReadOnlyCommand: async (command, _limit, signal) => {
        if (command.includes(nonce) && command.includes("status --porcelain")) {
          if (mode === "timeout") {
            return new Promise<string>((_resolve, reject) => {
              signal?.addEventListener("abort", () => reject(new Error("aborted")), { once: true });
            });
          }
          if (mode === "notRepo") {
            return `${notARepositoryMarker}\n`;
          }
          return gitOutput([
            ["TOP", "/repo\n"],
            ["HEAD", "main\n"],
            ["OID", "0123456789abcdef0123456789abcdef01234567\n"],
            ["STATUS", mode === "dirty" ? " M recovered.ts\0" : ""],
            ["UNSTAGED", mode === "dirty" ? "2\t0\trecovered.ts\0" : ""],
            ["STAGED", ""],
          ], nonce);
        }
        if (command.includes(nonce) && command.includes("log --no-color")) {
          return gitOutput([
            ["OID", "0123456789abcdef0123456789abcdef01234567\n"],
            ["LOG", ""],
          ], nonce);
        }
        return fingerprint;
      },
    };
    const host = sshRepoHost("/repo");
    const backend = {
      kind: "ssh" as const,
      transcripts: () => null,
      changesRunner: () => runner,
      watchGit: async () => ({ close: () => { relayClosed += 1; } }),
    } as unknown as HerdrHostBackend;
    const service = new ChangesService(
      { list: () => [host], backend: () => backend },
      {
        nonce: () => nonce,
        limits: { ...defaultChangesLimits, timeoutMs: 200 },
        notifyUpdated: (_ownerId, event) => notifications.push(event),
        pushDebounceMs: 50,
        retryDelaysMs: [300, 600],
      },
    );

    // Initial repository read installs the watch; drain the one-shot watch creation catch-up.
    await service.agent({ id: 1 }, "h1", "w1:p1");
    await vi.advanceTimersByTimeAsync(50);
    notifications.length = 0;

    // Fingerprint advances for a new edit, then status times out once while host stays connected.
    fingerprint = "2 200";
    mode = "timeout";
    const timedOutPromise = service.agent({ id: 1 }, "h1", "w1:p1");
    await vi.advanceTimersByTimeAsync(200);
    const timedOut = (await timedOutPromise)!;
    expect(timedOut.git).toEqual({ kind: "read", read: { kind: "timedOut" } });
    expect(relayClosed).toBe(0);

    // Runner recovers without any further fingerprint change; scheduled retry triggers recovery.
    mode = "dirty";
    await vi.advanceTimersByTimeAsync(299);
    expect(notifications).toHaveLength(0);
    await vi.advanceTimersByTimeAsync(1);
    expect(notifications).toHaveLength(1);
    const recovered = (await service.agent({ id: 1 }, "h1", "w1:p1"))!;
    expect(recovered.git.kind === "read" && recovered.git.read.kind === "repository" ? recovered.git.read.status.files.map(f => f.path) : []).toEqual(["recovered.ts"]);
    expect(relayClosed).toBe(0);

    // Close during a pending retry cancels the timer with zero post-close callbacks.
    notifications.length = 0;
    mode = "timeout";
    const pendingRetryRead = service.agent({ id: 1 }, "h1", "w1:p1");
    await vi.advanceTimersByTimeAsync(200);
    await pendingRetryRead;
    service.close({ id: 1 });
    expect(relayClosed).toBe(1);
    await vi.advanceTimersByTimeAsync(5_000);
    expect(notifications).toHaveLength(0);

    // Confirmed non-repository still tears down the watch immediately.
    mode = "clean";
    await service.agent({ id: 2 }, "h1", "w1:p1");
    mode = "notRepo";
    const gone = (await service.agent({ id: 2 }, "h1", "w1:p1"))!;
    expect(gone.git).toEqual({ kind: "read", read: { kind: "notARepository" } });
    expect(relayClosed).toBe(2);
    service.closeAll();
  });
});
