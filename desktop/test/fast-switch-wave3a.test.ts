// Wave 3A fast-switch tests:
// 1. Renderer 8-pane LRU snapshot retention (frame-0 paint + clean eviction).
// 2. Incremental tail-turn IPC patches (ChatService -> ChatUpdates).
// 3. Per-pane disk launch cache (12 panes/host, mode 0600, dirty-only writes, lazy reads, v1 compat, safe tool summary/diff).
// 4. Background pre-warming (warmLimit = 4, priority: needs_you -> working -> most recently active done).

import fs from "node:fs";
import os from "node:os";
import path from "node:path";

import { afterEach, describe, expect, it } from "vitest";

import { ChatService, type ChatHosts, type ChatOwner } from "../src/main/chat/service";
import type { HerdrHostBackend } from "../src/main/herdr/backend";
import { decodeSessionTopology, type AgentInfo, type TopologyPaneInfo } from "../src/main/herdr/wire";
import {
  LaunchCache,
  cacheWriteEveryMs,
  cachedChatBytes,
  cachedChatsPerHost,
  diskCacheFiles,
  displayTimeline,
  type CacheFiles,
} from "../src/main/launch-cache";
import { ChatUpdates, rendererSnapshotLimit, type ChatUpdateWireEvent } from "../src/renderer/chat/chat-state";
import { cachedResultSummaryBytes, safeCachedResultSummary, safeCachedToolDetail } from "../src/shared/chat/cache-cover";
import type { TranscriptFileReader } from "../src/shared/chat/feed";
import type { TranscriptSessionRef } from "../src/shared/chat/locator";
import { emptyTimeline, makeTurn, toolCall, type ChatItem, type ChatTimeline, type ChatTurn } from "../src/shared/chat/model";
import { applyTailPatch, buildTailPatch, orderWarmCandidates, turnRevision, warmLimit } from "../src/shared/chat/shelf";
import type { ChatUpdateEvent, HostView } from "../src/shared/ipc-contract";

const dirs: string[] = [];

function tempDir(): string {
  const base = process.env.HERDR_TEST_SCRATCH ?? os.tmpdir();
  const dir = fs.mkdtempSync(path.join(base, "fast-switch-wave3a-"));
  dirs.push(dir);
  return dir;
}

afterEach(() => {
  for (const dir of dirs.splice(0)) fs.rmSync(dir, { recursive: true, force: true });
});

function makeUserTurn(id: string, text: string, time = 100): ChatTurn {
  return makeTurn(id, {
    items: [
      { type: "user", value: { id: `${id}-u`, text, time, attachments: [] } },
      { type: "agentText", value: { id: `${id}-a`, markdown: `reply:${text}`, time: time + 1 } },
    ],
    startedAt: time,
    lastEventAt: time + 1,
    endedAt: time + 1,
    isFinished: true,
  });
}

function makeTimeline(turns: ChatTurn[], earlier: ChatTimeline["earlier"] = "none"): ChatTimeline {
  return { turns, title: null, earlier, newerWaiting: false, running: [] };
}

function liveEvent(hostId: string, paneId: string, turns: ChatTurn[], extra: Partial<ChatUpdateWireEvent> = {}): ChatUpdateWireEvent {
  return {
    hostId,
    paneId,
    state: { status: "live" },
    timeline: makeTimeline(turns),
    caughtUp: true,
    ...extra,
  };
}

function makeHostView(
  id: string,
  state: HostView["state"],
  panes: { paneId: string; session?: string; terminalID?: string }[],
  connection = 1,
): HostView {
  return {
    id,
    name: id,
    state,
    connection,
    topology: {
      version: "0.9.5",
      protocol: 22,
      workspaces: [],
      tabs: [],
      panes: panes.map((p) => ({
        paneID: p.paneId,
        terminalID: p.terminalID ?? `term-${p.paneId}`,
        workspaceID: "w1",
        tabID: "t1",
        focused: false,
        agent: "claude",
        agentStatus: "idle",
      })),
      layouts: [],
      agents: panes.map((p) => ({
        paneID: p.paneId,
        agent: "claude",
        agentStatus: "idle",
        ...(p.session === undefined
          ? {}
          : { agentSession: { source: "herdr:claude", agent: "claude", kind: "id", value: p.session } }),
      })),
    },
  } as unknown as HostView;
}

function sampleTopology(label = "main") {
  return decodeSessionTopology({
    version: "0.9.5",
    protocol: 22,
    workspaces: [{ workspace_id: "w1", number: 1, label, focused: true, pane_count: 1, tab_count: 1, active_tab_id: "w1:t1", agent_status: "idle" }],
    tabs: [{ tab_id: "w1:t1", workspace_id: "w1", number: 1, label, focused: true, pane_count: 1, agent_status: "idle" }],
    panes: [{ pane_id: "w1:p1", terminal_id: "term", workspace_id: "w1", tab_id: "w1:t1", focused: false, cwd: "/fixture", agent: "claude", agent_status: "idle", revision: 1 }],
    layouts: [],
    agents: [{ pane_id: "w1:p1", agent: "claude", agent_status: "idle", agent_session: { source: "herdr:claude", agent: "claude", kind: "id", value: "s-1" } }],
  });
}

function claudeTranscript(turnCount: number, prefix = "msg"): string {
  const lines: string[] = [];
  for (let i = 0; i < turnCount; i += 1) {
    const tUser = new Date(1_700_000_000_000 + i * 2_000).toISOString();
    const tBot = new Date(1_700_000_000_000 + i * 2_000 + 1_000).toISOString();
    lines.push(
      JSON.stringify({
        type: "user",
        uuid: `u-${i}`,
        timestamp: tUser,
        cwd: "/Users/fixture/proj",
        message: { role: "user", content: `${prefix} question ${i}` },
      }),
    );
    lines.push(
      JSON.stringify({
        type: "assistant",
        uuid: `a-${i}`,
        timestamp: tBot,
        cwd: "/Users/fixture/proj",
        message: {
          id: `m-${i}`,
          role: "assistant",
          stop_reason: "end_turn",
          content: [{ type: "text", text: `${prefix} answer ${i}` }],
        },
      }),
    );
  }
  return lines.join("\n") + "\n";
}

async function eventually(check: () => boolean, timeoutMs = 4_000): Promise<boolean> {
  const end = Date.now() + timeoutMs;
  while (Date.now() < end) {
    if (check()) return true;
    await new Promise((resolve) => setTimeout(resolve, 10));
  }
  return check();
}

describe("1. Renderer 8-pane LRU snapshot retention", () => {
  it("retains the last 8 live pane snapshots for frame-0 paint and evicts LRU beyond 8", () => {
    const updates = new ChatUpdates();
    expect(rendererSnapshotLimit).toBe(8);

    // Visit 8 panes and unfollow each; all 8 stay retained for frame-0 paint.
    for (let i = 1; i <= 8; i += 1) {
      const gen = updates.follow("h1", `p${i}`);
      updates.receive(liveEvent("h1", `p${i}`, [makeUserTurn(`t${i}`, `hello ${i}`)], { follow: gen }));
      updates.unfollow("h1", `p${i}`, gen);
    }
    expect(updates.retainedKeys()).toHaveLength(8);
    expect(updates.forPane("h1", "p1")?.timeline.turns[0]?.id).toBe("t1");
    expect(updates.forPane("h1", "p8")?.timeline.turns[0]?.id).toBe("t8");

    // Touch p1 so it becomes MRU, then add p9: p2 (oldest LRU) should be evicted, p1 retained.
    const gen1 = updates.follow("h1", "p1");
    expect(updates.forPane("h1", "p1")?.timeline.turns[0]?.id).toBe("t1");
    updates.unfollow("h1", "p1", gen1);

    const gen9 = updates.follow("h1", "p9");
    updates.receive(liveEvent("h1", "p9", [makeUserTurn("t9", "hello 9")], { follow: gen9 }));
    updates.unfollow("h1", "p9", gen9);

    expect(updates.retainedKeys()).toHaveLength(8);
    expect(updates.forPane("h1", "p2")).toBeNull();
    expect(updates.forPane("h1", "p1")?.timeline.turns[0]?.id).toBe("t1");
    expect(updates.forPane("h1", "p9")?.timeline.turns[0]?.id).toBe("t9");
  });

  it("seamlessly replaces retained snapshot when a fresh main update arrives", () => {
    const updates = new ChatUpdates();
    const gen = updates.follow("h1", "p1");
    updates.receive(liveEvent("h1", "p1", [makeUserTurn("t1", "old")], { follow: gen }));
    updates.unfollow("h1", "p1", gen);

    // Frame-0 read before follow() runs returns cached snapshot immediately.
    expect(updates.forPane("h1", "p1")?.timeline.turns[0]?.items[0]).toMatchObject({ type: "user", value: { text: "old" } });

    const seen: (ChatUpdateEvent | null)[] = [];
    const unsub = updates.subscribe(() => seen.push(updates.forPane("h1", "p1")));
    const genAgain = updates.follow("h1", "p1");
    // Still shows retained snapshot with zero blank flash before main replies.
    expect(updates.forPane("h1", "p1")?.timeline.turns[0]?.items[0]).toMatchObject({ type: "user", value: { text: "old" } });

    // Main delivers fresh snapshot: seamlessly replaces retained state.
    updates.receive(liveEvent("h1", "p1", [makeUserTurn("t1", "old"), makeUserTurn("t2", "fresh")], { follow: genAgain }));
    expect(updates.forPane("h1", "p1")?.timeline.turns).toHaveLength(2);
    expect(seen.at(-1)?.timeline.turns[1]?.id).toBe("t2");
    unsub();
    updates.unfollow("h1", "p1", genAgain);
  });

  it("evicts snapshots cleanly on host disconnect, pane removal, session replacement, and session clear", () => {
    const updates = new ChatUpdates();
    updates.observeHosts([
      makeHostView("h1", "connected", [
        { paneId: "p1", session: "s1" },
        { paneId: "p2", session: "s2" },
        { paneId: "p3", session: "s3" },
      ]),
      makeHostView("h2", "connected", [{ paneId: "p9", session: "s9" }]),
    ]);

    for (const [hostId, paneId] of [
      ["h1", "p1"],
      ["h1", "p2"],
      ["h1", "p3"],
      ["h2", "p9"],
    ] as const) {
      const gen = updates.follow(hostId, paneId);
      updates.receive(liveEvent(hostId, paneId, [makeUserTurn(`${paneId}-t`, `body ${paneId}`)], { follow: gen }));
      updates.unfollow(hostId, paneId, gen);
    }

    // 1. Session clear evicts p1 immediately.
    const genClear = updates.follow("h1", "p1");
    updates.receive({
      hostId: "h1",
      paneId: "p1",
      follow: genClear,
      state: { status: "live" },
      timeline: emptyTimeline,
      cleared: "Cleared",
    });
    updates.unfollow("h1", "p1", genClear);
    expect(updates.forPane("h1", "p1")).toBeNull();

    // 2. Pane removal (p2 gone) and session replacement (p3 s3 -> s3-new) evict both.
    updates.observeHosts([
      makeHostView("h1", "connected", [{ paneId: "p3", session: "s3-new" }]),
      makeHostView("h2", "connected", [{ paneId: "p9", session: "s9" }]),
    ]);
    expect(updates.forPane("h1", "p2")).toBeNull();
    expect(updates.forPane("h1", "p3")).toBeNull();
    expect(updates.forPane("h2", "p9")).not.toBeNull();

    // 3. Host disconnect evicts h2.
    updates.observeHosts([
      makeHostView("h1", "connected", [{ paneId: "p3", session: "s3-new" }]),
      makeHostView("h2", "offline", [{ paneId: "p9", session: "s9" }]),
    ]);
    expect(updates.forPane("h2", "p9")).toBeNull();
  });
});

describe("2. Incremental tail-turn IPC patches (ChatService -> ChatUpdates)", () => {
  it("emits compact tailPatch on live streaming ticks for long chats and preserves prefix turn identity", async () => {
    const transcriptPath = "/synthetic/claude/long.jsonl";
    let fileText = claudeTranscript(25, "turn");
    const reader: TranscriptFileReader<TranscriptSessionRef> = {
      locate: async () => transcriptPath,
      size: async () => Buffer.byteLength(fileText, "utf8"),
      read: async (_path, offset, maxBytes) => {
        const buf = Buffer.from(fileText, "utf8");
        return buf.subarray(offset, Math.min(buf.length, offset + maxBytes));
      },
    };
    const backend = { transcripts: () => reader } as unknown as HerdrHostBackend;
    const hosts: ChatHosts = {
      backend: () => backend,
      pane: (_h, p): TopologyPaneInfo => ({
        paneID: p,
        terminalID: "t1",
        workspaceID: "w1",
        tabID: "tab1",
        focused: true,
        cwd: "/Users/fixture/proj",
        agent: "claude",
        agentStatus: "working",
        revision: 1,
      }),
      agent: (_h, p): AgentInfo => ({
        paneID: p,
        agent: "claude",
        cwd: "/Users/fixture/proj",
        agentStatus: "working",
        agentSession: { source: "herdr:claude", agent: "claude", kind: "id", value: "session-long" },
      }),
      agentPanes: () => [],
    };

    const service = new ChatService(hosts, "chat:update", { pollIntervalMs: 10 }, {}, { tailPatchMinPrefix: 8 });
    const updates = new ChatUpdates();
    const wireEvents: ChatUpdateWireEvent[] = [];
    const owner: ChatOwner = {
      id: 1,
      send: (_channel, payload) => {
        const wire = payload as ChatUpdateWireEvent;
        wireEvents.push(wire);
        updates.receive(wire);
      },
      isDestroyed: () => false,
    };

    const gen = updates.follow("h1", "p1");
    service.open(owner, "h1", "p1", "", gen);

    expect(await eventually(() => (updates.forPane("h1", "p1")?.timeline.turns.length ?? 0) === 25)).toBe(true);
    const initialTurns = updates.forPane("h1", "p1")!.timeline.turns;
    const firstTurnRef = initialTurns[0]!;
    const middleTurnRef = initialTurns[15]!;
    const beforeCount = wireEvents.length;

    // Append one streaming turn (turn 25): main should send compact tailPatch, NOT all 26 turns.
    const nextIdx = 25;
    fileText +=
      JSON.stringify({
        type: "user",
        uuid: `u-${nextIdx}`,
        timestamp: new Date(1_700_000_100_000).toISOString(),
        cwd: "/Users/fixture/proj",
        message: { role: "user", content: "streaming question" },
      }) +
      "\n" +
      JSON.stringify({
        type: "assistant",
        uuid: `a-${nextIdx}`,
        timestamp: new Date(1_700_000_101_000).toISOString(),
        cwd: "/Users/fixture/proj",
        message: {
          id: `m-${nextIdx}`,
          role: "assistant",
          stop_reason: "end_turn",
          content: [{ type: "text", text: "streaming answer" }],
        },
      }) +
      "\n";

    expect(await eventually(() => (updates.forPane("h1", "p1")?.timeline.turns.length ?? 0) === 26)).toBe(true);
    const patchEvent = wireEvents.slice(beforeCount).find((e) => e.tailPatch !== undefined);
    expect(patchEvent).toBeDefined();
    expect(patchEvent!.timeline.turns).toEqual([]);
    expect(patchEvent!.tailPatch!.basePrefixCount).toBe(25);
    expect(patchEvent!.tailPatch!.tailTurns).toHaveLength(1);

    // Prefix turns keep exact object identity in renderer.
    const updatedTurns = updates.forPane("h1", "p1")!.timeline.turns;
    expect(updatedTurns[0]).toBe(firstTurnRef);
    expect(updatedTurns[15]).toBe(middleTurnRef);
    expect(updatedTurns[25]?.items[1]).toMatchObject({ type: "agentText", value: { markdown: "streaming answer" } });

    // Corrupt / mismatched tailPatch epoch is safely ignored without blanking, and full snapshot recovers cleanly.
    updates.receive({
      hostId: "h1",
      paneId: "p1",
      follow: gen,
      state: { status: "live" },
      timeline: emptyTimeline,
      tailPatch: {
        epoch: "wrong-epoch",
        basePrefixCount: 25,
        lastPrefixTurnId: "wrong-id",
        lastPrefixTurnRevision: "wrong-rev",
        prefixHash: "wrong-hash",
        tailTurns: [makeUserTurn("bad", "corrupt")],
        title: null,
        earlier: "none",
        newerWaiting: false,
      },
    });
    expect(updates.forPane("h1", "p1")?.timeline.turns).toHaveLength(26);

    // Full snapshot fallback replaces cleanly even after a mismatch.
    updates.receive(liveEvent("h1", "p1", [makeUserTurn("reset-1", "recovered")], { follow: gen, tailEpoch: "h1|p1|s|1|42" }));
    expect(updates.forPane("h1", "p1")?.timeline.turns.map((t) => t.id)).toEqual(["reset-1"]);

    updates.unfollow("h1", "p1", gen);
    service.closeAll();
  });
});

describe("3. Mac per-pane disk cache and safe tool projections", () => {
  it("stores up to 12 panes per host in individual 0600 files, writes only dirty panes, lazy-reads, and deletes evicted files", async () => {
    const dir = tempDir();
    let now = 10_000;
    const reads: string[] = [];
    const writes: string[] = [];
    const disk = diskCacheFiles(dir);
    const instrumented: CacheFiles = {
      read: (file, maxBytes) => {
        reads.push(file);
        return disk.read(file, maxBytes);
      },
      write: (file, text) => {
        writes.push(file);
        disk.write(file, text);
      },
      writeAsync: async (file, text, canCommit) => {
        writes.push(file);
        await disk.writeAsync!(file, text, canCommit);
      },
      remove: (file) => disk.remove(file),
      removeDir: (sub) => disk.removeDir?.(sub),
    };

    expect(cachedChatsPerHost).toBe(12);
    const cache = new LaunchCache(instrumented, () => now);
    cache.noteTopology("h1", sampleTopology("lab"));
    for (let i = 1; i <= 12; i += 1) {
      cache.noteChat("h1", `w1:p${i}`, makeTimeline([makeUserTurn(`t${i}`, `chat ${i}`)]));
    }
    await cache.flush();

    // Verify all 12 per-pane files + 1 host metadata file exist with mode 0600.
    const hostHash = LaunchCache.hostHash("h1");
    expect(fs.statSync(path.join(dir, `${hostHash}.json`)).mode & 0o777).toBe(0o600);
    for (let i = 1; i <= 12; i += 1) {
      const pFile = path.join(dir, LaunchCache.paneFileOf("h1", `w1:p${i}`));
      expect(fs.existsSync(pFile)).toBe(true);
      expect(fs.statSync(pFile).mode & 0o777).toBe(0o600);
    }

    // Ticking a single already-tracked pane writes ONLY that pane file (no host file or other panes).
    writes.length = 0;
    now += cacheWriteEveryMs;
    cache.noteChat("h1", "w1:p12", makeTimeline([makeUserTurn("t12", "chat 12 updated")]));
    await cache.flush();
    expect(writes).toEqual([LaunchCache.paneFileOf("h1", "w1:p12")]);

    // Adding pane 13 evicts pane 1 and deletes pane 1's file from disk.
    now += cacheWriteEveryMs;
    cache.noteChat("h1", "w1:p13", makeTimeline([makeUserTurn("t13", "chat 13")]));
    await cache.flush();
    expect(fs.existsSync(path.join(dir, LaunchCache.paneFileOf("h1", "w1:p1")))).toBe(false);
    expect(fs.existsSync(path.join(dir, LaunchCache.paneFileOf("h1", "w1:p13")))).toBe(true);

    // Fresh launch lazy-reads ONLY host metadata on load(), and reads ONLY requested pane on chat().
    reads.length = 0;
    const fresh = new LaunchCache(instrumented, () => now);
    const loaded = fresh.load("h1");
    expect(loaded?.topology?.workspaces[0]?.label).toBe("lab");
    expect(reads).toEqual([`${hostHash}.json`]);

    expect(fresh.chat("h1", "w1:p1")).toBeNull();
    expect(fresh.chat("h1", "w1:p12")?.turns[0]?.items[0]).toMatchObject({ type: "user", value: { text: "chat 12 updated" } });
    expect(reads).toEqual([`${hostHash}.json`, LaunchCache.paneFileOf("h1", "w1:p12")]);

    // forget() removes host file and all pane files.
    fresh.forget("h1");
    expect(fs.existsSync(path.join(dir, `${hostHash}.json`))).toBe(false);
    expect(fs.existsSync(path.join(dir, LaunchCache.paneFileOf("h1", "w1:p13")))).toBe(false);
  });

  it("maintains full backward compatibility reading legacy v1 combined host files", () => {
    const dir = tempDir();
    const hostHash = LaunchCache.hostHash("legacy-mac");
    const legacyPayload = {
      v: 1,
      topology: sampleTopology("legacy"),
      chats: {
        "w1:p1": makeTimeline([makeUserTurn("t1", "from v1")]),
      },
    };
    fs.writeFileSync(path.join(dir, `${hostHash}.json`), JSON.stringify(legacyPayload), { mode: 0o600 });

    const cache = new LaunchCache(diskCacheFiles(dir), () => 1_000);
    const loaded = cache.load("legacy-mac");
    expect(loaded?.topology?.workspaces[0]?.label).toBe("legacy");
    expect(cache.chat("legacy-mac", "w1:p1")?.turns[0]?.items[0]).toMatchObject({ type: "user", value: { text: "from v1" } });

    // Writing a second pane migrates both panes to v2 per-pane files without losing w1:p1.
    cache.noteChat("legacy-mac", "w1:p2", makeTimeline([makeUserTurn("t2", "from v2")]));
    cache.flushSync();

    const reloaded = new LaunchCache(diskCacheFiles(dir), () => 2_000);
    reloaded.load("legacy-mac");
    expect(reloaded.chat("legacy-mac", "w1:p1")?.turns[0]?.items[0]).toMatchObject({ type: "user", value: { text: "from v1" } });
    expect(reloaded.chat("legacy-mac", "w1:p2")?.turns[0]?.items[0]).toMatchObject({ type: "user", value: { text: "from v2" } });
  });

  it("preserves safe 1-line redacted resultSummary and numeric diff counts while stripping args, outputs, and hunks", () => {
    const redact = (text: string) => text.split("TOPSECRET").join("***");
    const summary = safeCachedResultSummary("+12 -4 TOPSECRET\nsecond line hidden", redact);
    expect(summary).toBe("+12 -4 ***");

    const longSummary = safeCachedResultSummary("x".repeat(300), redact);
    expect(longSummary).not.toBeNull();
    expect(Buffer.byteLength(longSummary!, "utf8")).toBeLessThanOrEqual(cachedResultSummaryBytes);

    const diffDetail = safeCachedToolDetail({
      type: "diff",
      diff: {
        files: ["/secret/path/file.ts"],
        added: 18,
        removed: 7,
        lines: [{ kind: "added", text: "const token = 'TOPSECRET'" }],
        moreLines: 9,
      },
    });
    expect(diffDetail).toEqual({
      type: "diff",
      diff: { files: [], added: 18, removed: 7, lines: [], moreLines: 0 },
    });
    expect(safeCachedToolDetail({ type: "bash", bash: { command: "echo TOPSECRET", outputTail: ["TOPSECRET"], exitCode: 0 } })).toEqual({ type: "none" });

    const editItem: ChatItem = {
      type: "toolCall",
      value: toolCall("tc-1", "edit", "Edit", "/Users/me/src/app.ts", {
        resultSummary: "+18 -7 TOPSECRET\nextra",
        state: "ok",
        detail: {
          type: "diff",
          diff: {
            files: ["/Users/me/src/app.ts"],
            added: 18,
            removed: 7,
            lines: [{ kind: "added", text: "secret hunk" }],
            moreLines: 3,
          },
        },
      }),
    };
    const projected = displayTimeline(makeTimeline([makeTurn("t1", { items: [editItem] })]), redact);
    const saved = projected.turns[0]!.items[0]!;
    expect(saved.type).toBe("toolCall");
    if (saved.type === "toolCall") {
      expect(saved.value.target).toBe("app.ts");
      expect(saved.value.resultSummary).toBe("+18 -7 ***");
      expect(saved.value.detail).toEqual({
        type: "diff",
        diff: { files: [], added: 18, removed: 7, lines: [], moreLines: 0 },
      });
    }
    const serialized = JSON.stringify(projected);
    expect(serialized).not.toContain("TOPSECRET");
    expect(serialized).not.toContain("secret hunk");
    expect(Buffer.byteLength(serialized, "utf8")).toBeLessThanOrEqual(cachedChatBytes);
  });
});

describe("4. Background pre-warming (warmLimit = 4, priority ordering)", () => {
  it("orders candidates needs_you -> working -> most recently active done with warmLimit = 4", () => {
    expect(warmLimit).toBe(4);
    const ordered = orderWarmCandidates([
      { key: "done-old", status: "done", activityAt: 100 },
      { key: "working-1", status: "working", activityAt: 50 },
      { key: "done-newest", status: "done", activityAt: 900 },
      { key: "needs-1", status: "needs_you", activityAt: 10 },
      { key: "done-mid", status: "done", activityAt: 500 },
      { key: "working-2", status: "working", activityAt: 20 },
      { key: "needs-2", status: "needs_you", activityAt: 30 },
    ]);
    expect(ordered).toEqual(["needs-1", "needs-2", "working-1", "working-2", "done-newest", "done-mid", "done-old"]);
  });
});

describe("5. Host removal, session replacement and chat resync", () => {
  it("removes orphaned and temporary cache files and blocks late writes after forgetting a host", async () => {
    const dir = tempDir();
    const disk = diskCacheFiles(dir);
    let now = 10_000;
    let releaseInFlight!: () => void;
    let enteredWrite!: () => void;
    const writeStarted = new Promise<void>((resolve) => {
      enteredWrite = resolve;
    });
    const inFlightGate = new Promise<void>((resolve) => {
      releaseInFlight = resolve;
    });
    let armedPause = false;

    const gatedFiles: CacheFiles = {
      read: (file, maxBytes) => disk.read(file, maxBytes),
      write: (file, text) => disk.write(file, text),
      writeAsync: async (file, text, canCommit) => {
        if (armedPause && file.includes("pane-")) {
          armedPause = false;
          enteredWrite();
          await inFlightGate;
        }
        await disk.writeAsync!(file, text, canCommit);
      },
      remove: (file) => disk.remove(file),
      removeDir: (sub) => disk.removeDir?.(sub),
    };

    const cache = new LaunchCache(gatedFiles, () => now);
    cache.noteTopology("h-forget", sampleTopology("wipe"));
    cache.noteChat("h-forget", "w1:p1", makeTimeline([makeUserTurn("t1", "first")]));
    await cache.flush();

    // Plant an unindexed orphan pane file and leftover temp file in `<hostHash>/`.
    const hostHash = LaunchCache.hostHash("h-forget");
    const hostDir = path.join(dir, hostHash);
    const orphanFile = path.join(hostDir, "pane-orphan-unindexed.json");
    const tempFile = path.join(hostDir, "pane-stale.123.1.tmp");
    fs.writeFileSync(orphanFile, '{"v":2}', { mode: 0o600 });
    fs.writeFileSync(tempFile, "partial", { mode: 0o600 });

    // Start an async flush that pauses mid-write, then call forget("h-forget") before it resumes.
    armedPause = true;
    now += cacheWriteEveryMs;
    cache.noteChat("h-forget", "w1:p1", makeTimeline([makeUserTurn("t1", "updated while flushing")]));
    const flushing = cache.flush();
    await writeStarted;

    cache.forget("h-forget");
    expect(fs.existsSync(path.join(dir, `${hostHash}.json`))).toBe(false);
    expect(fs.existsSync(hostDir)).toBe(false);
    expect(fs.existsSync(orphanFile)).toBe(false);
    expect(fs.existsSync(tempFile)).toBe(false);

    // Release the stalled write and drain pending cache work: nothing may be recreated on disk.
    releaseInFlight();
    await flushing;
    await cache.flush();

    expect(fs.existsSync(path.join(dir, `${hostHash}.json`))).toBe(false);
    expect(fs.existsSync(hostDir)).toBe(false);
  });

  it("drops active, retained and saved snapshots when a run without a session ID is replaced", async () => {
    const updates = new ChatUpdates();
    // Null-session pane (e.g. folder-resolved Claude/Grok with no agentSession).
    const hostRun1 = makeHostView("h1", "connected", [{ paneId: "p1", terminalID: "term-1" }], 1);
    updates.observeHosts([hostRun1]);

    const gen = updates.follow("h1", "p1");
    updates.receive(liveEvent("h1", "p1", [makeUserTurn("r1", "run 1 message")], { follow: gen }));
    expect(updates.forPane("h1", "p1")?.timeline.turns[0]?.id).toBe("r1");

    // 1. Direct evictPane clears BOTH active `panes` and `retained` while followed.
    updates.evictPane("h1", "p1");
    expect(updates.forPane("h1", "p1")).toBeNull();

    // Re-populate while followed on run 1, then replace terminalID (null-session restart).
    updates.receive(liveEvent("h1", "p1", [makeUserTurn("r1b", "run 1 again")], { follow: gen }));
    expect(updates.forPane("h1", "p1")?.timeline.turns[0]?.id).toBe("r1b");
    const hostRun2 = makeHostView("h1", "connected", [{ paneId: "p1", terminalID: "term-2" }], 1);
    updates.observeHosts([hostRun2]);
    expect(updates.forPane("h1", "p1")).toBeNull();

    // 2. Agent exits (no live agent on p1) and restarts in same terminalID: also evicted.
    updates.receive(liveEvent("h1", "p1", [makeUserTurn("r2", "run 2 message")], { follow: gen }));
    updates.unfollow("h1", "p1", gen);
    expect(updates.forPane("h1", "p1")?.timeline.turns[0]?.id).toBe("r2");

    const hostNoAgent = {
      ...hostRun2,
      topology: { ...hostRun2.topology!, agents: [] },
    } as HostView;
    updates.observeHosts([hostNoAgent]);
    expect(updates.forPane("h1", "p1")).toBeNull();

    // 3. Mac disk cache persists sessionKey and rejects stale pane cache when session changes.
    const dir = tempDir();
    const writer = new LaunchCache(diskCacheFiles(dir), () => 1_000);
    const topoA = sampleTopology("run-a");
    writer.noteTopology("h1", topoA);
    writer.noteChat("h1", "w1:p1", makeTimeline([makeUserTurn("ta", "session A body")]));
    writer.flushSync();

    const reader = new LaunchCache(diskCacheFiles(dir), () => 2_000);
    reader.load("h1");
    // Matches cached topology's session s-1 -> instant hit.
    expect(reader.chat("h1", "w1:p1")?.turns[0]?.id).toBe("ta");

    // Explicit mismatched sessionKey -> rejected.
    expect(reader.chat("h1", "w1:p1", "v1|term|claude|herdr:claude|claude|id|s-other|")).toBeNull();

    // Live topology arrives naming a new session s-2 on w1:p1 -> stale cached pane is rejected.
    const topoB = decodeSessionTopology({
      version: "0.9.5",
      protocol: 22,
      workspaces: [{ workspace_id: "w1", number: 1, label: "run-b", focused: true, pane_count: 1, tab_count: 1, active_tab_id: "w1:t1", agent_status: "idle" }],
      tabs: [{ tab_id: "w1:t1", workspace_id: "w1", number: 1, label: "run-b", focused: true, pane_count: 1, agent_status: "idle" }],
      panes: [{ pane_id: "w1:p1", terminal_id: "term", workspace_id: "w1", tab_id: "w1:t1", focused: false, cwd: "/fixture", agent: "claude", agent_status: "idle", revision: 2 }],
      layouts: [],
      agents: [{ pane_id: "w1:p1", agent: "claude", agent_status: "idle", agent_session: { source: "herdr:claude", agent: "claude", kind: "id", value: "s-2" } }],
    });
    reader.noteTopology("h1", topoB);
    expect(reader.chat("h1", "w1:p1")).toBeNull();
  });

  it("detects same-length edits and resyncs after a missed turn", async () => {
    // 1. Same-length text edit in an earlier item of a turn changes turnRevision and fails applyTailPatch.
    const turnA = makeUserTurn("t0", "hello world");
    const turnB = makeTurn("t0", {
      items: [
        { type: "user", value: { id: "t0-u", text: "HELLO WORLD", time: 100, attachments: [] } },
        turnA.items[1]!,
      ],
      startedAt: 100,
      lastEventAt: 101,
      endedAt: 101,
      isFinished: true,
    });
    expect(turnRevision(turnA)).not.toBe(turnRevision(turnB));

    const baseTurns = Array.from({ length: 10 }, (_, i) => makeUserTurn(`t-${i}`, `msg-${i}`, 100 + i * 10));
    const nextTurns = [...baseTurns, makeUserTurn("t-10", "msg-10", 200)];
    const patch = buildTailPatch(baseTurns, makeTimeline(nextTurns), "ep-1", 8);
    expect(patch).not.toBeNull();
    // Undefined previousEpoch must NEVER accept a patch.
    expect(applyTailPatch(makeTimeline(baseTurns), undefined, patch!)).toBeNull();
    // Mutating an earlier prefix turn (index 0, same text length) must fail prefixHash validation.
    const mutatedPrefix = [
      makeUserTurn("t-0", "MSG-0", 100),
      ...baseTurns.slice(1),
    ];
    expect(applyTailPatch(makeTimeline(mutatedPrefix), "ep-1", patch!)).toBeNull();

    // 2. End-to-end dropped intermediate turn 11 -> turn 12 triggers automatic resync and recovers full timeline.
    const transcriptPath = "/synthetic/claude/resync.jsonl";
    let fileText = claudeTranscript(11, "turn");
    const reader: TranscriptFileReader<TranscriptSessionRef> = {
      locate: async () => transcriptPath,
      size: async () => Buffer.byteLength(fileText, "utf8"),
      read: async (_path, offset, maxBytes) => {
        const buf = Buffer.from(fileText, "utf8");
        return buf.subarray(offset, Math.min(buf.length, offset + maxBytes));
      },
    };
    const backend = { transcripts: () => reader } as unknown as HerdrHostBackend;
    const hosts: ChatHosts = {
      backend: () => backend,
      pane: (_h, p): TopologyPaneInfo => ({
        paneID: p,
        terminalID: "t1",
        workspaceID: "w1",
        tabID: "tab1",
        focused: true,
        cwd: "/Users/fixture/proj",
        agent: "claude",
        agentStatus: "working",
        revision: 1,
      }),
      agent: (_h, p): AgentInfo => ({
        paneID: p,
        agent: "claude",
        cwd: "/Users/fixture/proj",
        agentStatus: "working",
        agentSession: { source: "herdr:claude", agent: "claude", kind: "id", value: "session-resync" },
      }),
      agentPanes: () => [],
    };

    const service = new ChatService(hosts, "chat:update", { pollIntervalMs: 10 }, {}, { tailPatchMinPrefix: 8 });
    const updates = new ChatUpdates();
    let dropNextPatch = false;
    let droppedPatches = 0;
    let resyncCalls = 0;
    const receivedWire: ChatUpdateWireEvent[] = [];

    const owner: ChatOwner = {
      id: 7,
      send: (_channel, payload) => {
        const wire = payload as ChatUpdateWireEvent;
        if (dropNextPatch && wire.tailPatch !== undefined) {
          dropNextPatch = false;
          droppedPatches += 1;
          return;
        }
        receivedWire.push(wire);
        updates.receive(wire);
      },
      isDestroyed: () => false,
    };

    updates.setResyncHandler((hostId, paneId, follow) => {
      resyncCalls += 1;
      service.open(owner, hostId, paneId, "", follow);
    });

    const gen = updates.follow("h1", "p1");
    service.open(owner, "h1", "p1", "", gen);
    expect(await eventually(() => (updates.forPane("h1", "p1")?.timeline.turns.length ?? 0) === 11)).toBe(true);

    const appendTurn = (idx: number): void => {
      fileText +=
        JSON.stringify({
          type: "user",
          uuid: `u-${idx}`,
          timestamp: new Date(1_700_000_000_000 + idx * 2_000).toISOString(),
          cwd: "/Users/fixture/proj",
          message: { role: "user", content: `turn question ${idx}` },
        }) +
        "\n" +
        JSON.stringify({
          type: "assistant",
          uuid: `a-${idx}`,
          timestamp: new Date(1_700_000_000_000 + idx * 2_000 + 1_000).toISOString(),
          cwd: "/Users/fixture/proj",
          message: {
            id: `m-${idx}`,
            role: "assistant",
            stop_reason: "end_turn",
            content: [{ type: "text", text: `turn answer ${idx}` }],
          },
        }) +
        "\n";
    };

    // Drop the compact tailPatch for turn 11.
    dropNextPatch = true;
    appendTurn(11);
    expect(await eventually(() => droppedPatches === 1)).toBe(true);
    expect(updates.forPane("h1", "p1")?.timeline.turns).toHaveLength(11);

    // Now turn 12 arrives: main sends a patch anchored on turn 11 -> renderer rejects it,
    // invokes resyncHandler, main sends full snapshot with all 13 turns (0..12) and a fresh epoch.
    appendTurn(12);
    expect(await eventually(() => (updates.forPane("h1", "p1")?.timeline.turns.length ?? 0) === 13)).toBe(true);
    expect(resyncCalls).toBe(1);
    const recoveredTurns = updates.forPane("h1", "p1")!.timeline.turns;
    expect(recoveredTurns[11]?.items[0]).toMatchObject({ type: "user", value: { text: "turn question 11" } });
    expect(recoveredTurns[12]?.items[0]).toMatchObject({ type: "user", value: { text: "turn question 12" } });

    // Subsequent turn 13 resumes incremental compact tailPatch delivery on the fresh epoch.
    const wireBefore13 = receivedWire.length;
    appendTurn(13);
    expect(await eventually(() => (updates.forPane("h1", "p1")?.timeline.turns.length ?? 0) === 14)).toBe(true);
    expect(receivedWire.slice(wireBefore13).some((e) => e.tailPatch !== undefined)).toBe(true);

    updates.unfollow("h1", "p1", gen);
    service.closeAll();
  });
});
