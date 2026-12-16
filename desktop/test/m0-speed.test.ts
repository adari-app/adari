// Regression tests for M0.2 speed, wire-diet, remote keep-awake, push-based
// Changes refresh, and WAN prefetch backlog cleanup.

import { spawn } from "node:child_process";
import { existsSync, mkdirSync, mkdtempSync, renameSync, rmSync, symlinkSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import { gzipSync } from "node:zlib";
import { createElement } from "react";
import { renderToStaticMarkup } from "react-dom/server";

import { afterEach, describe, expect, it, vi } from "vitest";

import { AdaptiveMachineBackend } from "../src/main/backends/adaptive-backend";
import type { SshCommandExecutor } from "../src/main/backends/ssh-exec";
import { TmuxHostBackend } from "../src/main/backends/tmux-backend";
import type { HerdrHostBackend } from "../src/main/herdr/backend";
import type { PinningHostKeyPolicy } from "../src/main/herdr/host-key-pinning";
import type { SshHostConfig } from "../src/main/herdr/ssh";
import {
  decodeGzipSingleMember,
  RelayClient,
  relayLaunchCommand,
  relayPingEveryMs,
  relaySilenceMs,
} from "../src/main/herdr/relay";
import { relayScript } from "../src/main/herdr/relay-script";
import type { SessionTopology } from "../src/main/herdr/wire";
import { HostRegistry, hostSnapshotFingerprint } from "../src/main/hosts";
import {
  isRemoteMacHost,
  RemoteKeepAwakeController,
  remoteKeepAwakeCommand,
  remoteKeepAwakeGraceMs,
  type KeepAwakeHandle,
} from "../src/main/keep-awake";
import { ChangesService, changesPushDebounceMs } from "../src/main/changes/service";
import { gitOutput } from "../src/shared/changes/git";
import { ChatService, type ChatHosts } from "../src/main/chat/service";
import { ChatWarmGate } from "../src/shared/chat/shelf";
import type { HostView } from "../src/shared/ipc-contract";
import {
  BoundedLruCache,
  clearMarkdownParseCache,
  markdownParseCacheStats,
  parseMarkdownCached,
  splitStreamingMarkdown,
} from "../src/renderer/chat/markdown-cache";
import { clearHighlightCache, highlightCached, highlightCacheStats } from "../src/renderer/chat/highlight";
import { Turn } from "../src/renderer/chat/ChatView";
import { makeTurn } from "../src/shared/chat/model";
import { topology } from "./support/sidebar-fixture";
import { eventually, reply, text, user } from "./support/chat-lines";

const cleanups: (() => void)[] = [];

afterEach(() => {
  vi.useRealTimers();
  clearMarkdownParseCache();
  clearHighlightCache();
  for (const fn of cleanups.splice(0).reverse()) {
    try {
      fn();
    } catch {
      // best-effort cleanup
    }
  }
});

function makeMockRelay(helloFrame: Record<string, unknown> = { relay: "hello", v: 1, caps: ["locate", "gzip", "git_watch"] }) {
  const sent: Record<string, unknown>[] = [];
  const pipe = {
    write: (frame: string) => {
      for (const raw of frame.split("\n")) {
        if (raw !== "") sent.push(JSON.parse(raw) as Record<string, unknown>);
      }
    },
    close: () => undefined,
  };
  const client = new RelayClient(pipe, "/fake/herdr.sock");
  const out = (frame: Record<string, unknown>): void => {
    client.data(Buffer.from(`${JSON.stringify(frame)}\n`));
  };
  out(helloFrame);
  return { client, sent, out, close: () => client.close() };
}

class StubBackend implements HerdrHostBackend {
  readonly kind = "demo" as const;
  wakeCalls = 0;
  wakeDeferred: (() => void) | null = null;
  constructor(
    public answer: () => Promise<SessionTopology>,
    private readonly holdWake = false,
  ) {}
  snapshot(): Promise<SessionTopology> {
    return this.answer();
  }
  liveness(event: "visible" | "hidden" | "wake"): Promise<void> | void {
    if (event !== "wake") return;
    this.wakeCalls += 1;
    if (!this.holdWake) return Promise.resolve();
    return new Promise<void>((resolve) => {
      this.wakeDeferred = resolve;
    });
  }
  sendInput(): Promise<void> {
    return Promise.resolve();
  }
  prompt(): Promise<void> {
    return Promise.resolve();
  }
  sendText(): Promise<void> {
    return Promise.resolve();
  }
  agentKeys(): Promise<void> {
    return Promise.resolve();
  }
  transcripts(): null {
    return null;
  }
  openTerminal(): Promise<never> {
    return Promise.reject(new Error("no terminal"));
  }
  close(): void {}
}

describe("Deliverable 1: drop no-op host snapshots (W1) and idle-only relay pings (W26)", () => {
  it("HostRegistry skips onChange for identical snapshots with advancing fetchedAtMs, and emits on genuine transitions", async () => {
    let clock = 1_000;
    const emitted: HostView[][] = [];
    const base = topology();
    let current = base;
    const backend = new StubBackend(() => Promise.resolve(current));
    const registry = new HostRegistry((hosts) => emitted.push(hosts), () => clock);
    cleanups.push(() => registry.close());

    registry.add({ id: "h1", name: "Mac", kind: "ssh", address: "mac.local", platform: "macOS" }, backend);
    await registry.refresh("h1");
    const countAfterConnect = emitted.length;
    expect(countAfterConnect).toBeGreaterThanOrEqual(2);

    // Repeating identical snapshots with advancing clock must NOT trigger onChange.
    clock += 10_000;
    await registry.refresh("h1");
    clock += 10_000;
    await registry.refresh("h1");
    expect(emitted.length).toBe(countAfterConnect);
    expect(hostSnapshotFingerprint(registry.list())).toBe(hostSnapshotFingerprint(emitted.at(-1)!));

    // Genuine transition: pane status change must emit immediately.
    current = {
      ...base,
      agents: base.agents.map((a, i) => (i === 0 ? { ...a, agentStatus: "working" } : a)),
      panes: base.panes.map((p, i) => (i === 0 ? { ...p, agentStatus: "working" } : p)),
    };
    clock += 1_000;
    await registry.refresh("h1");
    expect(emitted.length).toBe(countAfterConnect + 1);

    // Genuine transition: error / offline state must emit immediately.
    backend.answer = () => Promise.reject(new Error("connection dropped"));
    clock += 1_000;
    await registry.refresh("h1");
    expect(emitted.length).toBe(countAfterConnect + 2);
    expect(emitted.at(-1)![0]?.state).toBe("offline");
  });

  it("RelayClient sends periodic keepalive pings only when idle, postpones on inbound frames, and still drops after 30 s silence", async () => {
    vi.useFakeTimers();
    const r = makeMockRelay();
    cleanups.push(r.close);
    await r.client.hello;

    let deadReason: string | null = null;
    r.client.keepAlive(
      () => true,
      (reason) => {
        deadReason = reason;
      },
    );

    const pingCount = () => r.sent.filter((f) => f["relay"] === "ping").length;

    // Inbound frame at 6 s postpones the 10 s periodic ping until 16 s.
    await vi.advanceTimersByTimeAsync(6_000);
    expect(pingCount()).toBe(0);
    r.out({ relay: "event", id: "sub1", data: "{}" });

    await vi.advanceTimersByTimeAsync(4_000); // t = 10 s (only 4 s idle)
    expect(pingCount()).toBe(0);

    await vi.advanceTimersByTimeAsync(5_999); // t = 15.999 s (9.999 s idle)
    expect(pingCount()).toBe(0);

    await vi.advanceTimersByTimeAsync(1); // t = 16 s (full 10 s idle)
    expect(pingCount()).toBe(1);
    expect(deadReason).toBeNull();

    // No pong arrives: silence drop fires at 30 s after last inbound frame (t = 36 s).
    await vi.advanceTimersByTimeAsync(relaySilenceMs - relayPingEveryMs - 1);
    expect(deadReason).toBeNull();
    await vi.advanceTimersByTimeAsync(1);
    expect(deadReason).toBe("the relay went silent");
  });
});

describe("Deliverable 2: block-split live markdown and bounded cross-mount LRU caches (W7, W8, W16)", () => {
  it("splits settled top-level blocks from liveTail while keeping unclosed fences and blank lines inside fences intact", () => {
    const withClosedFence = [
      "# Heading",
      "",
      "First paragraph.",
      "",
      "```ts",
      "const a = 1;",
      "",
      "const b = 2;",
      "```",
      "",
      "Streaming tail...",
    ].join("\n");
    const split1 = splitStreamingMarkdown(withClosedFence);
    expect(split1.settledBlocks).toEqual([
      "# Heading",
      "First paragraph.",
      "```ts\nconst a = 1;\n\nconst b = 2;\n```",
    ]);
    expect(split1.liveTail).toBe("Streaming tail...");

    // Unclosed code fence with internal blank lines must stay wholly in liveTail.
    const withUnclosedFence = [
      "Intro block",
      "",
      "```swift",
      "let x = 1",
      "",
      "let y = 2",
    ].join("\n");
    const split2 = splitStreamingMarkdown(withUnclosedFence);
    expect(split2.settledBlocks).toEqual(["Intro block"]);
    expect(split2.liveTail).toBe("```swift\nlet x = 1\n\nlet y = 2");

    // 4-backtick fence is not closed by 3 backticks; tilde fence ignores backticks.
    const nested = "A\n\n````md\n```\n\nstill open";
    const split3 = splitStreamingMarkdown(nested);
    expect(split3.settledBlocks).toEqual(["A"]);
    expect(split3.liveTail).toBe("````md\n```\n\nstill open");
  });

  it("enforces entry and char budgets in BoundedLruCache and never caches streaming live tails (W8)", () => {
    const lru = new BoundedLruCache<number>(2, 10);
    lru.set("a", 1, 5);
    lru.set("b", 2, 5);
    // Access "a" so "b" becomes LRU.
    expect(lru.get("a")).toBe(1);
    lru.set("c", 3, 5);
    expect(lru.get("a")).toBe(1);
    expect(lru.get("b")).toBeUndefined();
    expect(lru.get("c")).toBe(3);
    // Oversized item does not evict existing cache contents.
    lru.set("huge", 99, 11);
    expect(lru.get("huge")).toBeUndefined();
    expect(lru.stats().entries).toBe(2);

    // Streaming tails with cacheable=false must never enter parse or highlight caches.
    clearMarkdownParseCache();
    clearHighlightCache();
    parseMarkdownCached("Settled block", true);
    for (let i = 1; i <= 25; i += 1) {
      parseMarkdownCached(`Streaming prefix ${"x".repeat(i)}`, false);
      highlightCached(`const n = ${i};`, "ts", false);
    }
    expect(markdownParseCacheStats().entries).toBe(1);
    expect(highlightCacheStats().entries).toBe(0);

    // Finalized / settled parse and highlight hit the cross-mount caches.
    parseMarkdownCached("Settled block", true);
    expect(markdownParseCacheStats().hits).toBe(1);
    highlightCached("const ok = true;", "ts", true);
    highlightCached("const ok = true;", "ts", true);
    expect(highlightCacheStats().entries).toBe(1);
    expect(highlightCacheStats().hits).toBe(1);
  });
});

describe("Deliverable 3: parallel wake reconnect with per-host deduplication (W11)", () => {
  it("wakes all enabled hosts in parallel and deduplicates rapid double wake events per host", async () => {
    const a = new StubBackend(() => Promise.resolve(topology()), true);
    const b = new StubBackend(() => Promise.resolve(topology()), true);
    const registry = new HostRegistry(() => undefined);
    cleanups.push(() => registry.close());
    registry.add({ id: "mac-a", name: "Mac A", kind: "ssh", address: "a.local", platform: "macOS" }, a);
    registry.add({ id: "mac-b", name: "Mac B", kind: "ssh", address: "b.local", platform: "macOS" }, b);
    await registry.refreshAll();

    // Trigger two rapid wake events (e.g. resume + unlock-screen) back-to-back.
    const first = registry.reconnectAllOnWake();
    const second = registry.reconnectAllOnWake();
    // Both hosts must be woken in parallel, and each host woken exactly once.
    expect(a.wakeCalls).toBe(1);
    expect(b.wakeCalls).toBe(1);
    expect(a.wakeDeferred).not.toBeNull();
    expect(b.wakeDeferred).not.toBeNull();

    a.wakeDeferred!();
    b.wakeDeferred!();
    await Promise.all([first, second]);

    // After completion, a subsequent wake runs fresh.
    const third = registry.reconnectAllOnWake();
    expect(a.wakeCalls).toBe(2);
    expect(b.wakeCalls).toBe(2);
    a.wakeDeferred!();
    b.wakeDeferred!();
    await third;
  });
});

describe("Deliverable 4: remote keep-awake (caffeinate -i)", () => {
  it("acquires on working remote macOS host, debounces 60 s grace, re-acquires during grace, skips Linux/disabled, tears down cleanly with zero orphans", async () => {
    vi.useFakeTimers();
    const starts: { hostId: string; command: string; closed: boolean; onExit: () => void }[] = [];
    const controller = new RemoteKeepAwakeController({
      graceMs: remoteKeepAwakeGraceMs,
      startHold: async (hostId, command, onExit) => {
        const record = { hostId, command, closed: false, onExit };
        starts.push(record);
        return {
          close: () => {
            record.closed = true;
          },
        };
      },
    });
    cleanups.push(() => controller.close());

    expect(isRemoteMacHost({ kind: "ssh", platform: "macOS" })).toBe(true);
    expect(isRemoteMacHost({ kind: "ssh", platform: "Linux" })).toBe(false);
    expect(isRemoteMacHost({ kind: "local", platform: "macOS" })).toBe(false);
    expect(isRemoteMacHost({ kind: "demo", platform: "macOS" })).toBe(false);

    // Linux and local hosts are never kept awake even when working.
    controller.observe([
      { id: "linux-1", kind: "ssh", state: "connected", platform: "Linux", workingCount: 2 },
      { id: "this-mac", kind: "local", state: "connected", platform: "macOS", workingCount: 2 },
      { id: "mac-1", kind: "ssh", state: "connected", platform: "macOS", workingCount: 1 },
    ]);
    await Promise.resolve();
    expect(starts).toHaveLength(1);
    expect(starts[0]?.hostId).toBe("mac-1");
    expect(starts[0]?.command).toBe(remoteKeepAwakeCommand);
    expect(starts[0]?.closed).toBe(false);

    // Drop to 0 working panes: must remain held for 60 s grace period.
    controller.observe([{ id: "mac-1", kind: "ssh", state: "connected", platform: "macOS", workingCount: 0 }]);
    await vi.advanceTimersByTimeAsync(59_000);
    expect(starts[0]?.closed).toBe(false);
    expect(controller.isHolding("mac-1")).toBe(true);

    // Re-acquire during grace: cancels timer, zero extra spawns.
    controller.observe([{ id: "mac-1", kind: "ssh", state: "connected", platform: "macOS", workingCount: 1 }]);
    await vi.advanceTimersByTimeAsync(10_000);
    expect(starts).toHaveLength(1);
    expect(starts[0]?.closed).toBe(false);

    // Drop to 0 again and let the full 60 s grace expire -> releases cleanly.
    controller.observe([{ id: "mac-1", kind: "ssh", state: "connected", platform: "macOS", workingCount: 0 }]);
    await vi.advanceTimersByTimeAsync(60_000);
    expect(starts[0]?.closed).toBe(true);
    expect(controller.isHolding("mac-1")).toBe(false);

    // Re-acquire, then disconnect -> immediate teardown (no grace wait).
    controller.observe([{ id: "mac-1", kind: "ssh", state: "connected", platform: "macOS", workingCount: 1 }]);
    await Promise.resolve();
    expect(starts).toHaveLength(2);
    controller.observe([{ id: "mac-1", kind: "ssh", state: "offline", platform: "macOS", workingCount: 1 }]);
    expect(starts[1]?.closed).toBe(true);
    expect(controller.isHolding("mac-1")).toBe(false);

    // Disabled preference prevents acquire and releases active hold immediately.
    controller.observe([{ id: "mac-1", kind: "ssh", state: "connected", platform: "macOS", workingCount: 1 }]);
    await Promise.resolve();
    expect(starts).toHaveLength(3);
    controller.setEnabled(false);
    expect(starts[2]?.closed).toBe(true);
    controller.observe([{ id: "mac-1", kind: "ssh", state: "connected", platform: "macOS", workingCount: 2 }]);
    await Promise.resolve();
    expect(starts).toHaveLength(3);

    // Zero orphan when disconnected while startHold is still pending in flight.
    let resolveLate: ((h: KeepAwakeHandle) => void) | null = null;
    let lateClosed = false;
    const orphanCtrl = new RemoteKeepAwakeController({
      startHold: () =>
        new Promise<KeepAwakeHandle>((resolve) => {
          resolveLate = resolve;
        }),
    });
    orphanCtrl.observe([{ id: "mac-2", kind: "ssh", state: "connected", platform: "macOS", workingCount: 1 }]);
    orphanCtrl.observe([{ id: "mac-2", kind: "ssh", state: "offline", platform: "macOS", workingCount: 0 }]);
    resolveLate!({
      close: () => {
        lateClosed = true;
      },
    });
    await Promise.resolve();
    expect(lateClosed).toBe(true);
    orphanCtrl.close();
  });
});

describe("Deliverable 5: push-based Changes refresh via relay git_watch", () => {
  it("adari-relay.pl watches standard repos and linked git worktrees and falls back cleanly on non-git folders", async () => {
    const dir = mkdtempSync(path.join(tmpdir(), "git-watch-"));
    cleanups.push(() => rmSync(dir, { recursive: true, force: true }));

    // 1. Standard repo
    const repo = path.join(dir, "repo");
    mkdirSync(path.join(repo, ".git"), { recursive: true });
    writeFileSync(path.join(repo, ".git", "HEAD"), "ref: refs/heads/main\n");
    writeFileSync(path.join(repo, ".git", "index"), "idx-v1");

    // 2. Linked worktree (.git file pointing to gitdir)
    const wtGitDir = path.join(repo, ".git", "worktrees", "wt1");
    mkdirSync(wtGitDir, { recursive: true });
    writeFileSync(path.join(wtGitDir, "HEAD"), "ref: refs/heads/feat\n");
    writeFileSync(path.join(wtGitDir, "index"), "wt-idx-v1");
    const wt = path.join(dir, "wt1");
    mkdirSync(wt, { recursive: true });
    writeFileSync(path.join(wt, ".git"), `gitdir: ${wtGitDir}\n`);

    // 3. Non-git folder
    const plain = path.join(dir, "plain");
    mkdirSync(plain, { recursive: true });

    const launch = relayLaunchCommand("default", relayScript);
    const perlStart = launch.indexOf("PERL=$(command -v perl");
    const perlExec = launch.slice(perlStart, -1);
    const child = spawn("/bin/sh", ["-c", `SOCKET=/dev/null; ${perlExec}`], {
      env: { ...process.env, HOME: dir, XDG_CONFIG_HOME: path.join(dir, "cfg") },
      stdio: ["pipe", "pipe", "ignore"],
    });
    cleanups.push(() => child.kill("SIGKILL"));

    const client = new RelayClient(
      {
        write: (frame: string) => void child.stdin!.write(frame),
        close: () => void child.kill("SIGKILL"),
      },
      path.join(dir, "cfg", "herdr", "herdr.sock"),
    );
    cleanups.push(() => client.close());
    child.stdout!.on("data", (chunk: Buffer) => client.data(chunk));
    child.on("close", () => client.close());

    expect(await client.hello).toBe(true);
    expect(client.supportsGitWatch).toBe(true);

    let repoChanges = 0;
    const repoHandle = client.watchGit(repo, {
      changed: () => {
        repoChanges += 1;
      },
      ended: () => undefined,
    });
    expect(repoHandle).not.toBeNull();

    let wtChanges = 0;
    const wtHandle = client.watchGit(wt, {
      changed: () => {
        wtChanges += 1;
      },
      ended: () => undefined,
    });
    expect(wtHandle).not.toBeNull();

    let plainEnded: string | null = null;
    client.watchGit(plain, {
      changed: () => undefined,
      ended: (reason) => {
        plainEnded = reason;
      },
    });
    expect(await eventually(() => plainEnded === "gone", 3_000)).toBe(true);

    // Mutate .git/index in standard repo and .git/HEAD in linked worktree.
    writeFileSync(path.join(repo, ".git", "index"), "idx-v2-changed");
    writeFileSync(path.join(wtGitDir, "HEAD"), "ref: refs/heads/other-branch\n");
    expect(await eventually(() => repoChanges >= 1 && wtChanges >= 1, 3_000)).toBe(true);

    repoHandle!.close();
    wtHandle!.close();
  });

  it("ChangesService debounces rapid git_changed bursts by 250 ms and cleans up watches on close", async () => {
    vi.useFakeTimers();
    let pushSink: { changed(): void; ended(reason: string): void } | null = null;
    let watchClosed = false;
    const events: { hostId: string; paneId: string; folder: string }[] = [];

    const nonce = "M0SPEED";
    const runner = {
      runReadOnlyCommand: async (command: string) => {
        if (command.includes("status")) {
          return gitOutput(
            [
              ["TOP", "/repo\n"],
              ["HEAD", "main\n"],
              ["OID", "0123456789abcdef0123456789abcdef01234567\n"],
              ["STATUS", ""],
              ["UNSTAGED", ""],
              ["STAGED", ""],
            ],
            nonce,
          );
        }
        return gitOutput(
          [
            ["OID", "0123456789abcdef0123456789abcdef01234567\n"],
            ["LOG", ""],
          ],
          nonce,
        );
      },
    };
    const backend = {
      kind: "demo" as const,
      changesRunner: () => runner,
      transcripts: () => null,
      watchGit: async (_folder: string, sink: { changed(): void; ended(reason: string): void }) => {
        pushSink = sink;
        return {
          close: () => {
            watchClosed = true;
          },
        };
      },
    } as unknown as HerdrHostBackend;
    const hostView: HostView = {
      id: "h1",
      name: "Mac",
      kind: "ssh",
      address: "mac.local",
      platform: "macOS",
      state: "connected",
      error: null,
      topology: topology(),
      fetchedAtMs: 1,
      authRefused: false,
      connection: 1,
      incarnation: 1,
      epoch: 1,
    };
    const paneId = hostView.topology!.panes[0]!.paneID;
    const service = new ChangesService(
      {
        list: () => [hostView],
        backend: () => backend,
      },
      {
        nonce: () => nonce,
        notifyUpdated: (_ownerId, event) => events.push(event),
      },
    );

    const res = await service.agent({ id: 7 }, "h1", paneId);
    expect(res?.git.kind).toBe("read");
    expect(pushSink).not.toBeNull();

    // Rapid burst of 4 changes coalesces into 1 debounced push after 250 ms.
    pushSink!.changed();
    await vi.advanceTimersByTimeAsync(100);
    pushSink!.changed();
    await vi.advanceTimersByTimeAsync(100);
    pushSink!.changed();
    await vi.advanceTimersByTimeAsync(changesPushDebounceMs - 1);
    expect(events).toHaveLength(0);
    await vi.advanceTimersByTimeAsync(1);
    expect(events).toHaveLength(1);
    expect(events[0]?.hostId).toBe("h1");
    expect(events[0]?.paneId).toBe(paneId);

    service.close({ id: 7 });
    expect(watchClosed).toBe(true);
  });
});

describe("Deliverable 6: WAN wire gzip guards (Card 557) and prefetch priority (Cards 559-564)", () => {
  it("rejects concatenated gzip members, trailing garbage bytes, and omitted-adjusted overflow", async () => {
    const member1 = gzipSync(Buffer.from("hello"));
    const member2 = gzipSync(Buffer.from("world"));
    const concatenated = Buffer.concat([member1, member2]);
    const trailingGarbage = Buffer.concat([member1, Buffer.from([0x00])]);

    expect(decodeGzipSingleMember(member1, 64)?.toString("utf8")).toBe("hello");
    expect(decodeGzipSingleMember(concatenated, 64)).toBeNull();
    expect(decodeGzipSingleMember(trailingGarbage, 64)).toBeNull();

    // RelayClient read rejects concatenated gzip members and omitted-adjusted cap overflow.
    const r = makeMockRelay();
    cleanups.push(r.close);
    await r.client.hello;

    const concatRead = r.client.read("/tmp/a.jsonl", 0, 1024, 5_000);
    const concatId = String(r.sent.at(-1)!["id"]);
    r.out({
      relay: "read",
      id: concatId,
      size: 10,
      ino: 1,
      offset: 0,
      encoding: "gzip",
      data: concatenated.toString("base64"),
    });
    await expect(concatRead).rejects.toThrow();

    // Remaining allowance check: limit=1024, omitted=1000 -> only 24 bytes remaining, so 64-byte payload fails.
    const overOmit = r.client.read("/tmp/b.jsonl", 0, 1024, 5_000, { omit: 256 });
    const omitId = String(r.sent.at(-1)!["id"]);
    r.out({
      relay: "read",
      id: omitId,
      size: 2048,
      ino: 2,
      offset: 0,
      omitted: [[0, 1000]],
      encoding: "gzip",
      data: gzipSync(Buffer.alloc(64, 0x61)).toString("base64"),
    });
    await expect(overOmit).rejects.toThrow();
  });

  it("ChatWarmGate yields background warming while an active host is catching up and immediately resumes when cleared", async () => {
    const gate = new ChatWarmGate();
    gate.setPriorityHost("hostA", true);
    let ran = false;
    const warmTask = gate.run("hostA", async () => {
      ran = true;
    });
    await Promise.resolve();
    expect(ran).toBe(false);
    gate.setPriorityHost("hostA", false);
    await warmTask;
    expect(ran).toBe(true);
  });

  it("switching from a loading chat to a parked held-history chat immediately re-triggers same-host sibling warming", async () => {
    const sidA1 = "66666666-6666-4666-8666-666666666661";
    const sidA2 = "66666666-6666-4666-8666-666666666662";
    const sidA3 = "66666666-6666-4666-8666-666666666663";
    const pathOf = (sid: string) => `/Users/fixture/.claude/projects/-proj/${sid}.jsonl`;

    const files = new Map<string, Uint8Array>([
      [pathOf(sidA1), new TextEncoder().encode(text([user("a1", "u-a1", 1), reply("r1", "r-a1", 2, true)]))],
      [pathOf(sidA2), new TextEncoder().encode(text(Array.from({ length: 12 }, (_, i) => user(`m ${i}`, `m-${i}`, i + 1))))],
      [pathOf(sidA3), new TextEncoder().encode(text([user("a3", "u-a3", 1), reply("r3", "r-a3", 2, true)]))],
    ]);
    let releaseA1: (() => void) | null = null;
    const transcripts = {
      locate: async (ref: { lookup: { id?: string; value?: string } }) => pathOf(ref.lookup.id ?? ref.lookup.value ?? sidA1),
      size: async (p: string) => files.get(p)!.length,
      read: async (p: string, offset: number, maxBytes: number) => {
        if (p === pathOf(sidA1)) {
          await new Promise<void>((resolve) => {
            releaseA1 = resolve;
          });
        }
        return files.get(p)!.subarray(offset, offset + maxBytes);
      },
    };
    const backend = { transcripts: () => transcripts } as unknown as HerdrHostBackend;
    const panes = [
      { hostId: "hostA", paneId: "pA1", session: sidA1, status: "idle" },
      { hostId: "hostA", paneId: "pA2", session: sidA2, status: "idle" },
      { hostId: "hostA", paneId: "pA3", session: sidA3, status: "idle" },
    ];
    const hosts = {
      backend: () => backend,
      pane: (_hostId: string, paneId: string) => {
        const p = panes.find((item) => item.paneId === paneId);
        return p === undefined ? null : { paneID: paneId, terminalID: `t-${paneId}`, agent: "claude", cwd: "/Users/fixture/proj", agentStatus: p.status };
      },
      agent: (_hostId: string, paneId: string) => {
        const p = panes.find((item) => item.paneId === paneId);
        return p === undefined
          ? null
          : {
              paneID: paneId,
              agent: "claude",
              cwd: "/Users/fixture/proj",
              agentStatus: p.status,
              agentSession: { source: "herdr:claude", agent: "claude", kind: "id", value: p.session },
            };
      },
      agentPanes: () => panes.map(({ hostId, paneId }) => ({ hostId, paneId })),
    } as unknown as ChatHosts;

    const service = new ChatService(hosts, "chat", { pollIntervalMs: 10, maxItems: 5, historyCap: 10 });
    cleanups.push(() => {
      releaseA1?.();
      service.closeAll();
    });

    const updates: { paneId: string; caughtUp?: boolean; timeline?: { newerWaiting?: boolean } }[] = [];
    const owner = {
      id: 1,
      isDestroyed: () => false,
      send: (_ch: string, event: unknown) => updates.push(event as { paneId: string; caughtUp?: boolean; timeline?: { newerWaiting?: boolean } }),
    };

    // Put pA2 into held older history (newerWaiting = true) first.
    service.open(owner, "hostA", "pA2");
    expect(await eventually(() => updates.some((u) => u.paneId === "pA2" && u.caughtUp === true), 2_000)).toBe(true);
    service.setFollowingNewest(owner, false);
    const extra = new TextEncoder().encode(text(Array.from({ length: 10 }, (_, i) => user(`n ${i}`, `n-${i}`, 50 + i))));
    const prev = files.get(pathOf(sidA2))!;
    const combined = new Uint8Array(prev.length + extra.length);
    combined.set(prev, 0);
    combined.set(extra, prev.length);
    files.set(pathOf(sidA2), combined);
    expect(await eventually(() => updates.at(-1)?.paneId === "pA2" && updates.at(-1)?.timeline?.newerWaiting === true, 2_000)).toBe(true);

    // Switch to slow loading chat pA1 (pA2 is parked with newerWaiting = true).
    panes[2]!.status = "working";
    service.open(owner, "hostA", "pA1");
    expect(await eventually(() => releaseA1 !== null, 2_000)).toBe(true);
    service.prefetch();
    expect(service.warmingKeys).toEqual([]);
    expect(service.warmedKeys).toEqual([]);

    // Switch from loading pA1 back to parked held-history pA2: sibling pA3 MUST warm immediately!
    service.open(owner, "hostA", "pA2");
    expect(await eventually(() => service.warmedKeys.some((key) => key.includes(sidA3)), 2_000)).toBe(true);
  });
});

describe("Transcript recovery, remote watches, keep-awake and streaming Markdown", () => {
  it("recovers a delayed transcript even when the host reports the same panes", async () => {
    const sid = "77777777-7777-4777-8777-777777777771";
    const transcriptPath = `/Users/fixture/.claude/projects/-proj/${sid}.jsonl`;
    let transcriptReady = false;
    const topo: SessionTopology = {
      ...topology(),
      panes: [
        {
          paneID: "w1:p1",
          terminalID: "t-1",
          workspaceID: "w1",
          tabID: "w1:t1",
          focused: true,
          cwd: "/Users/fixture/proj",
          agent: "claude",
          agentStatus: "idle",
          revision: 1,
        },
      ],
      agents: [
        {
          paneID: "w1:p1",
          agent: "claude",
          cwd: "/Users/fixture/proj",
          agentStatus: "idle",
          agentSession: { source: "herdr:claude", agent: "claude", kind: "id", value: sid },
        },
      ],
    };
    const payload = new TextEncoder().encode(text([user("hello", "u-1", 1), reply("delayed reply", "r-1", 2, true)]));
    const transcripts = {
      locate: async () => (transcriptReady ? transcriptPath : null),
      size: async () => payload.length,
      read: async (_p: string, offset: number, maxBytes: number) => payload.subarray(offset, offset + maxBytes),
    };
    const backend = {
      kind: "demo" as const,
      snapshot: async () => topo,
      transcripts: () => transcripts,
      close: () => undefined,
    } as unknown as HerdrHostBackend;

    let uiEmits = 0;
    let deliveredQuiet = 0;
    let clock = 1_000;
    let chat: ChatService | null = null;
    const registry = new HostRegistry(
      () => {
        uiEmits += 1;
        chat?.refresh();
      },
      () => clock,
      (s) => s,
      {
        delivered: (_hostId, _hosts, emitted) => {
          if (!emitted) {
            deliveredQuiet += 1;
            chat?.refresh();
          }
        },
      },
    );
    registry.add({ id: "h1", name: "Mac", kind: "ssh", address: "mac.local", platform: "macOS" }, backend);
    await registry.refresh("h1");
    expect(uiEmits).toBe(2); // add + first snapshot

    chat = new ChatService(registry, "chat", { pollIntervalMs: 10 });
    cleanups.push(() => {
      chat?.closeAll();
      registry.close();
    });
    const events: { state?: { status?: string; reason?: string } }[] = [];
    const owner = {
      id: 9,
      isDestroyed: () => false,
      send: (_ch: string, event: unknown) => events.push(event as { state?: { status?: string; reason?: string } }),
    };

    // Open chat while transcript does not exist yet -> unavailable.
    chat.open(owner, "h1", "w1:p1");
    expect(await eventually(() => events.some((e) => e.state?.status === "unavailable"), 2_000)).toBe(true);

    // Transcript appears later with NO topology change; poll advances clock and fires hooks.delivered(emitted=false).
    transcriptReady = true;
    clock += 5_000;
    await registry.refresh("h1");
    expect(uiEmits).toBe(2); // UI snapshot still deduplicated!
    expect(deliveredQuiet).toBe(1);
    expect(await eventually(() => events.some((e) => e.state?.status === "live"), 2_000)).toBe(true);
  });

  it("keeps the current SSH channel when an earlier keep-awake request finishes or exits late", async () => {
    interface PendingStart {
      resolve(handle: KeepAwakeHandle | null): void;
      onExit(): void;
    }
    const starts: PendingStart[] = [];
    const closedHandles: string[] = [];

    const makeHandle = (label: string): KeepAwakeHandle => ({
      close: () => {
        closedHandles.push(label);
      },
    });

    // Order A: offline -> reacquire before start 1 resolves; start 2 resolves first, then stale start 1 resolves.
    const ctrlA = new RemoteKeepAwakeController({
      startHold: (_hostId, _cmd, onExit) =>
        new Promise<KeepAwakeHandle | null>((resolve) => {
          starts.push({ resolve, onExit });
        }),
    });
    ctrlA.observe([{ id: "mac-1", kind: "ssh", state: "connected", platform: "macOS", connection: 1, workingCount: 1 }]);
    expect(starts).toHaveLength(1);
    ctrlA.observe([{ id: "mac-1", kind: "ssh", state: "offline", platform: "macOS", connection: 1, workingCount: 0 }]);
    ctrlA.observe([{ id: "mac-1", kind: "ssh", state: "connected", platform: "macOS", connection: 2, workingCount: 1 }]);
    expect(starts).toHaveLength(2);

    // Start 2 resolves first -> becomes active handle.
    starts[1]!.resolve(makeHandle("A-h2"));
    await Promise.resolve();
    expect(closedHandles).toEqual([]);

    // Stale start 1 resolves later -> must be closed immediately and must NOT overwrite A-h2!
    starts[0]!.resolve(makeHandle("A-h1-stale"));
    await Promise.resolve();
    expect(closedHandles).toEqual(["A-h1-stale"]);
    expect(ctrlA.isHolding("mac-1")).toBe(true);

    // Stale onExit from start 1 must NOT tear down live start 2!
    starts[0]!.onExit();
    expect(ctrlA.isHolding("mac-1")).toBe(true);

    // Closing controller closes the live A-h2 handle cleanly.
    ctrlA.close();
    expect(closedHandles).toEqual(["A-h1-stale", "A-h2"]);

    // Order B: stale start 1 resolves before start 2 resolves.
    starts.length = 0;
    closedHandles.length = 0;
    const ctrlB = new RemoteKeepAwakeController({
      startHold: (_hostId, _cmd, onExit) =>
        new Promise<KeepAwakeHandle | null>((resolve) => {
          starts.push({ resolve, onExit });
        }),
    });
    ctrlB.observe([{ id: "mac-1", kind: "ssh", state: "connected", platform: "macOS", connection: 1, workingCount: 1 }]);
    ctrlB.observe([{ id: "mac-1", kind: "ssh", state: "offline", platform: "macOS", connection: 1, workingCount: 0 }]);
    ctrlB.observe([{ id: "mac-1", kind: "ssh", state: "connected", platform: "macOS", connection: 2, workingCount: 1 }]);
    expect(starts).toHaveLength(2);

    starts[0]!.resolve(makeHandle("B-h1-stale"));
    await Promise.resolve();
    expect(closedHandles).toEqual(["B-h1-stale"]);
    expect(ctrlB.isHolding("mac-1")).toBe(true);

    starts[1]!.resolve(makeHandle("B-h2"));
    await Promise.resolve();
    ctrlB.close();
    expect(closedHandles).toEqual(["B-h1-stale", "B-h2"]);
  });

  it("watches relative worktrees under $HOME and refuses symlinks that lead outside it", async () => {
    const homeDir = mkdtempSync(path.join(tmpdir(), "gw-home-"));
    const outsideDir = mkdtempSync(path.join(tmpdir(), "gw-out-"));
    cleanups.push(() => rmSync(homeDir, { recursive: true, force: true }));
    cleanups.push(() => rmSync(outsideDir, { recursive: true, force: true }));

    // Legitimate repo and relative worktree inside $HOME.
    const repo = path.join(homeDir, "repo");
    mkdirSync(path.join(repo, ".git", "worktrees", "relwt"), { recursive: true });
    writeFileSync(path.join(repo, ".git", "HEAD"), "ref: refs/heads/main\n");
    writeFileSync(path.join(repo, ".git", "index"), "idx1");
    const relWtGit = path.join(repo, ".git", "worktrees", "relwt");
    writeFileSync(path.join(relWtGit, "HEAD"), "ref: refs/heads/rel\n");
    writeFileSync(path.join(relWtGit, "index"), "widx1");
    const relWt = path.join(homeDir, "relwt");
    mkdirSync(relWt, { recursive: true });
    writeFileSync(path.join(relWt, ".git"), "gitdir: ../repo/.git/worktrees/relwt\n");

    // Outside-HOME target repo.
    const outRepo = path.join(outsideDir, "secret");
    mkdirSync(path.join(outRepo, ".git"), { recursive: true });
    writeFileSync(path.join(outRepo, ".git", "HEAD"), "ref: refs/heads/main\n");
    writeFileSync(path.join(outRepo, ".git", "index"), "secret");

    // Symlinked .git dir escaping $HOME.
    const symGitRepo = path.join(homeDir, "sym-git");
    mkdirSync(symGitRepo, { recursive: true });
    symlinkSync(path.join(outRepo, ".git"), path.join(symGitRepo, ".git"));

    // Out-of-root gitdir: pointer.
    const escapeWt = path.join(homeDir, "escape-wt");
    mkdirSync(escapeWt, { recursive: true });
    writeFileSync(path.join(escapeWt, ".git"), `gitdir: ${path.join(outRepo, ".git")}\n`);

    // Symlinked index and symlinked HEAD.
    const symIndexRepo = path.join(homeDir, "sym-index");
    mkdirSync(path.join(symIndexRepo, ".git"), { recursive: true });
    writeFileSync(path.join(symIndexRepo, ".git", "HEAD"), "ref: refs/heads/main\n");
    symlinkSync(path.join(outRepo, ".git", "index"), path.join(symIndexRepo, ".git", "index"));

    const symHeadRepo = path.join(homeDir, "sym-head");
    mkdirSync(path.join(symHeadRepo, ".git"), { recursive: true });
    writeFileSync(path.join(symHeadRepo, ".git", "index"), "idx1");
    symlinkSync(path.join(outRepo, ".git", "HEAD"), path.join(symHeadRepo, ".git", "HEAD"));

    const launch = relayLaunchCommand("default", relayScript);
    const perlStart = launch.indexOf("PERL=$(command -v perl");
    const perlExec = launch.slice(perlStart, -1);
    const child = spawn("/bin/sh", ["-c", `SOCKET=/dev/null; ${perlExec}`], {
      env: { ...process.env, HOME: homeDir, XDG_CONFIG_HOME: path.join(homeDir, "cfg") },
      stdio: ["pipe", "pipe", "ignore"],
    });
    cleanups.push(() => child.kill("SIGKILL"));

    const client = new RelayClient(
      {
        write: (frame: string) => void child.stdin!.write(frame),
        close: () => void child.kill("SIGKILL"),
      },
      path.join(homeDir, "cfg", "herdr", "herdr.sock"),
    );
    cleanups.push(() => client.close());
    child.stdout!.on("data", (chunk: Buffer) => client.data(chunk));
    child.on("close", () => client.close());

    expect(await client.hello).toBe(true);

    const ended: Record<string, string | null> = {
      out: null,
      symGit: null,
      escapeWt: null,
      symIndex: null,
      symHead: null,
    };
    let relChanges = 0;
    const relHandle = client.watchGit(relWt, {
      changed: () => {
        relChanges += 1;
      },
      ended: () => undefined,
    });
    client.watchGit(outRepo, { changed: () => undefined, ended: (r) => void (ended["out"] = r) });
    client.watchGit(symGitRepo, { changed: () => undefined, ended: (r) => void (ended["symGit"] = r) });
    client.watchGit(escapeWt, { changed: () => undefined, ended: (r) => void (ended["escapeWt"] = r) });
    client.watchGit(symIndexRepo, { changed: () => undefined, ended: (r) => void (ended["symIndex"] = r) });
    client.watchGit(symHeadRepo, { changed: () => undefined, ended: (r) => void (ended["symHead"] = r) });

    expect(
      await eventually(() => Object.values(ended).every((reason) => reason === "gone"), 3_000),
    ).toBe(true);

    writeFileSync(path.join(relWtGit, "index"), "widx2-updated");
    expect(await eventually(() => relChanges >= 1, 3_000)).toBe(true);
    relHandle?.close();
  });

  it("keeps remote Macs awake through the tmux backend and skips Linux hosts", async () => {
    const heldCommands: string[] = [];
    let holdClosed = false;
    const executor: SshCommandExecutor = {
      exec: async () => ({ stdout: "", stderr: "", exitCode: 0 }),
      openExecHold: async (command) => {
        heldCommands.push(command);
        return {
          close: () => {
            holdClosed = true;
          },
        };
      },
      connectionEpoch: () => 1,
      connectedAt: () => 100,
      close: () => undefined,
    };
    const cfg: SshHostConfig = {
      host: "mac.local",
      port: 22,
      username: "user",
      privateKeyPath: "/dev/null",
      herdrSession: "default",
    };
    const policy = {} as unknown as PinningHostKeyPolicy;
    const baseDoctor = {
      shell: "/bin/zsh",
      home: "/Users/user",
      herdr: { installed: false, running: false, version: null, coreInstalled: false },
      tmux: { installed: true, running: true, sessionCount: 1, version: "3.4" },
      tools: { perl: true, gzip: true, base64: true, base64Flag: "-D" as const, socat: false, nc: true, git: true },
      clis: { claude: true, codex: false, opencode: false, agy: false, grok: false },
      recommendedBackend: "tmux" as const,
      summary: "tmux ready",
    };

    const macTmux = new TmuxHostBackend(cfg, policy, {
      executor,
      initialDoctor: {
        ...baseDoctor,
        os: "macos",
        arch: "arm64",
      },
    });
    const adaptive = new AdaptiveMachineBackend(cfg, policy, {
      preference: "tmux",
      executor,
      makeTmux: () => macTmux,
    });
    const handle = await adaptive.openKeepAwake(remoteKeepAwakeCommand, () => undefined);
    expect(handle).not.toBeNull();
    expect(heldCommands).toEqual([remoteKeepAwakeCommand]);
    handle!.close();
    expect(holdClosed).toBe(true);
    adaptive.close();

    // Linux tmux host must decline keep-awake.
    const linuxTmux = new TmuxHostBackend(cfg, policy, {
      executor,
      initialDoctor: {
        ...baseDoctor,
        os: "linux",
        arch: "x86_64",
      },
    });
    expect(await linuxTmux.openKeepAwake(remoteKeepAwakeCommand, () => undefined)).toBeNull();
    linuxTmux.close();
  });

  it("handles indented code fences, partial lines and tables as Markdown arrives", () => {
    const indentedClosed = "    ```ts\n    const a = 1;\n\n    const b = 2;\n    ```\n\nDone";
    expect(splitStreamingMarkdown(indentedClosed)).toEqual({
      settledBlocks: ["    ```ts\n    const a = 1;\n\n    const b = 2;\n    ```"],
      liveTail: "Done",
    });

    const indentedOpen = "Intro\n\n    ```ts\n    const a = 1;\n\n    const b = 2;";
    expect(splitStreamingMarkdown(indentedOpen)).toEqual({
      settledBlocks: ["Intro"],
      liveTail: "    ```ts\n    const a = 1;\n\n    const b = 2;",
    });

    // Single trailing newline never settles early.
    expect(splitStreamingMarkdown("partial\n")).toEqual({
      settledBlocks: [],
      liveTail: "partial\n",
    });

    // Streaming table chunks remain together in liveTail until a blank-line separator lands.
    expect(splitStreamingMarkdown("| a | b |\n")).toEqual({
      settledBlocks: [],
      liveTail: "| a | b |\n",
    });
    expect(splitStreamingMarkdown("| a | b |\n| - | - |\n| 1 | 2 |\n")).toEqual({
      settledBlocks: [],
      liveTail: "| a | b |\n| - | - |\n| 1 | 2 |\n",
    });
    expect(splitStreamingMarkdown("Para 1\n\n")).toEqual({
      settledBlocks: ["Para 1"],
      liveTail: "",
    });
  });
});

describe("Watching the original worktree and streaming edits to earlier messages", () => {
  const spawnInstrumentedRelay = (homeDir: string, scriptSource: string) => {
    const child = spawn("/usr/bin/perl", ["-e", scriptSource, "/nonexistent-herdr.sock"], {
      env: { ...process.env, HOME: homeDir },
      stdio: ["pipe", "pipe", "pipe"],
    });
    const client = new RelayClient(
      {
        write: (line) => {
          child.stdin.write(line);
        },
        close: () => {
          child.stdin.end();
          child.kill("SIGKILL");
        },
      },
      path.join(homeDir, "cfg", "herdr", "herdr.sock"),
    );
    child.stdout.on("data", (chunk: Buffer) => client.data(chunk));
    child.on("close", () => client.close());
    cleanups.push(() => {
      client.close();
      child.kill("SIGKILL");
    });
    return { child, client };
  };

  it("Fix 1 (registration barrier): swapping repo ancestor to an out-of-HOME symlink during registration emits git_gone with zero git_changed", async () => {
    const homeDir = mkdtempSync(path.join(tmpdir(), "gw-fix2-reg-home-"));
    const outsideDir = mkdtempSync(path.join(tmpdir(), "gw-fix2-reg-out-"));
    cleanups.push(() => rmSync(homeDir, { recursive: true, force: true }));
    cleanups.push(() => rmSync(outsideDir, { recursive: true, force: true }));

    const repoDir = path.join(homeDir, "repo");
    const repoGit = path.join(repoDir, ".git");
    mkdirSync(repoGit, { recursive: true });
    writeFileSync(path.join(repoGit, "HEAD"), "ref: refs/heads/main\n");
    writeFileSync(path.join(repoGit, "index"), "idx1");

    const outGit = path.join(outsideDir, ".git");
    mkdirSync(outGit, { recursive: true });
    writeFileSync(path.join(outGit, "HEAD"), "ref: refs/heads/outside\n");
    writeFileSync(path.join(outGit, "index"), "outside-secret-index");

    const readyFile = path.join(outsideDir, "reg-ready");
    const goFile = path.join(outsideDir, "reg-go");
    const barrierCode = `do { open my $bf, '>', '${readyFile}'; close $bf; my $t = 0; while (!-e '${goFile}' && $t++ < 400) { select(undef, undef, undef, 0.01) } };`;
    const instrumented = relayScript.replace("# relay-test: git-watch-barrier", barrierCode);
    expect(instrumented).not.toBe(relayScript);

    const { client } = spawnInstrumentedRelay(homeDir, instrumented);
    expect(await client.hello).toBe(true);
    expect(client.supportsGitWatch).toBe(true);

    let changed = 0;
    let endedReason: string | null = null;
    client.watchGit(repoDir, {
      changed: () => {
        changed += 1;
      },
      ended: (reason) => {
        endedReason = reason;
      },
    });

    // Wait until Perl reaches the barrier after lstat($gd) and before sysopen($dh).
    expect(await eventually(() => existsSync(readyFile), 3_000)).toBe(true);
    // Swap the repo ancestor to a symlink pointing outside $HOME.
    renameSync(repoDir, path.join(homeDir, "repo-moved"));
    symlinkSync(outsideDir, repoDir);
    writeFileSync(goFile, "go");

    expect(await eventually(() => endedReason === "gone", 3_000)).toBe(true);
    expect(changed).toBe(0);
  });

  it("Fix 1 (tick barrier): swapping repo ancestor to an out-of-HOME symlink on a tick emits git_gone with zero spurious git_changed", async () => {
    const homeDir = mkdtempSync(path.join(tmpdir(), "gw-fix2-tick-home-"));
    const outsideDir = mkdtempSync(path.join(tmpdir(), "gw-fix2-tick-out-"));
    cleanups.push(() => rmSync(homeDir, { recursive: true, force: true }));
    cleanups.push(() => rmSync(outsideDir, { recursive: true, force: true }));

    const repoDir = path.join(homeDir, "repo");
    const repoGit = path.join(repoDir, ".git");
    mkdirSync(repoGit, { recursive: true });
    writeFileSync(path.join(repoGit, "HEAD"), "ref: refs/heads/main\n");
    writeFileSync(path.join(repoGit, "index"), "idx1");

    const outGit = path.join(outsideDir, ".git");
    mkdirSync(outGit, { recursive: true });
    writeFileSync(path.join(outGit, "HEAD"), "ref: refs/heads/outside-changed\n");
    writeFileSync(path.join(outGit, "index"), "outside-different-index-bytes");

    const armFile = path.join(outsideDir, "tick-arm");
    const readyFile = path.join(outsideDir, "tick-ready");
    const goFile = path.join(outsideDir, "tick-go");
    const tickBarrier = `if (-e '${armFile}' && !-e '${readyFile}') { open my $bf, '>', '${readyFile}'; close $bf; my $t = 0; while (!-e '${goFile}' && $t++ < 400) { select(undef, undef, undef, 0.01) } }`;
    const instrumented = relayScript.replace("# relay-test: git-watch-tick-barrier", tickBarrier);
    expect(instrumented).not.toBe(relayScript);

    const { client } = spawnInstrumentedRelay(homeDir, instrumented);
    expect(await client.hello).toBe(true);

    let changed = 0;
    let endedReason: string | null = null;
    client.watchGit(repoDir, {
      changed: () => {
        changed += 1;
      },
      ended: (reason) => {
        endedReason = reason;
      },
    });

    // Confirm initial watch is live by mutating in-root index once.
    await new Promise((r) => setTimeout(r, 120));
    writeFileSync(path.join(repoGit, "index"), "idx2-in-root");
    expect(await eventually(() => changed >= 1, 3_000)).toBe(true);
    const changesBeforeSwap = changed;

    // Arm the tick barrier so the next tick pauses after git_dir_ok() and before fchdir().
    writeFileSync(armFile, "arm");
    expect(await eventually(() => existsSync(readyFile), 3_000)).toBe(true);

    // Swap repo ancestor to a symlink pointing outside $HOME (whose HEAD/index differ).
    renameSync(repoDir, path.join(homeDir, "repo-moved"));
    symlinkSync(outsideDir, repoDir);
    writeFileSync(goFile, "go");

    expect(await eventually(() => endedReason === "gone", 3_000)).toBe(true);
    expect(changed).toBe(changesBeforeSwap);
  });

  it("Fix 3: running Turn streams agentText and progress without polluting caches, then caches and reuses once settled", () => {
    clearMarkdownParseCache();
    clearHighlightCache();
    const noop = () => undefined;

    // Simulate 30 incremental growing prefixes of an unfinished Grok/planner turn with an open code fence.
    let accumulated = "```ts\nlet v = 0;\n";
    let progressText = "Checking step 0";
    for (let i = 1; i <= 30; i += 1) {
      accumulated = `\`\`\`ts\nconst step_${i} = ${i};`;
      progressText = `Checking step ${i} with \`code_${i}\``;
      const runningTurn = makeTurn("t-live", {
        isFinished: false,
        items: [
          { type: "progress", value: { id: "p-1", markdown: progressText, time: 1 } },
          { type: "agentText", value: { id: "a-1", markdown: accumulated, time: 2 } },
        ],
      });
      const html = renderToStaticMarkup(createElement(Turn, { turn: runningTurn, onCopy: noop, onMenu: noop }));
      expect(html).toContain(`step_${i}`);
      expect(html).toContain(`Checking step ${i}`);
    }

    // Streaming prefixes must NOT pollute parseCache or highlightCache.
    expect(markdownParseCacheStats().entries).toBe(0);
    expect(highlightCacheStats().entries).toBe(0);

    // Once the turn finishes, settled agentText and progress populate caches and reuse on re-render.
    const finalReply = `${accumulated}\n\`\`\``;
    const settledTurn = makeTurn("t-live", {
      isFinished: true,
      endedAt: 5,
      items: [
        { type: "progress", value: { id: "p-1", markdown: progressText, time: 1 } },
        { type: "agentText", value: { id: "a-1", markdown: finalReply, time: 2 } },
      ],
    });
    renderToStaticMarkup(createElement(Turn, { turn: settledTurn, onCopy: noop, onMenu: noop }));
    const parseAfterSettle = markdownParseCacheStats();
    const highlightAfterSettle = highlightCacheStats();
    expect(parseAfterSettle.entries).toBeGreaterThanOrEqual(2);
    expect(highlightAfterSettle.entries).toBeGreaterThanOrEqual(1);

    // Re-rendering the settled turn hits both caches without growing them.
    renderToStaticMarkup(createElement(Turn, { turn: settledTurn, onCopy: noop, onMenu: noop }));
    const parseAfterHit = markdownParseCacheStats();
    const highlightAfterHit = highlightCacheStats();
    expect(parseAfterHit.entries).toBe(parseAfterSettle.entries);
    expect(parseAfterHit.hits).toBeGreaterThan(parseAfterSettle.hits);
    expect(highlightAfterHit.entries).toBe(highlightAfterSettle.entries);
    expect(highlightAfterHit.hits).toBeGreaterThan(highlightAfterSettle.hits);
  });
});
