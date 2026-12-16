// Regression tests for post-54f0a63c chat freeze, IPC slot validation, LRU epoch
// retention, pendingResync cooldown recovery, reconnect resync, and IPC broadcast
// deduplication in ChatUpdates, ipc.ts, ChatService, LayoutService, HostRegistry,
// and ChatFeed.

import { describe, expect, it, vi } from "vitest";

const registered = vi.hoisted(() => ({
  handles: new Map<string, (...args: unknown[]) => unknown>(),
  listeners: new Map<string, (...args: unknown[]) => unknown>(),
}));

vi.mock("electron", () => ({
  ipcMain: {
    handle: (channel: string, listener: (...args: unknown[]) => unknown) => registered.handles.set(channel, listener),
    on: (channel: string, listener: (...args: unknown[]) => unknown) => registered.listeners.set(channel, listener),
  },
}));

const { registerIpc } = await import("../src/main/ipc");
const { APP_ORIGIN } = await import("../src/main/protocol");
const { IPC } = await import("../src/shared/ipc-contract");
const { ChatService } = await import("../src/main/chat/service");
const { LayoutService } = await import("../src/main/layouts");
const { HostRegistry } = await import("../src/main/hosts");
const { ChatUpdates, resyncRetryMs } = await import("../src/renderer/chat/chat-state");
const { emptyTimeline, makeTurn } = await import("../src/shared/chat/model");
const { ChatFeed } = await import("../src/shared/chat/feed");
const { sessionRefFromAgentSession } = await import("../src/shared/chat/locator");

import type { ChatHosts, ChatOwner } from "../src/main/chat/service";
import type { HerdrHostBackend } from "../src/main/herdr/backend";
import { decodeSessionTopology, type AgentInfo, type SessionTopology, type TopologyPaneInfo } from "../src/main/herdr/wire";
import type { ChatUpdateWireEvent } from "../src/renderer/chat/chat-state";
import type { TranscriptFileReader } from "../src/shared/chat/feed";
import type { ChatTurn } from "../src/shared/chat/model";
import type { ChatUpdateEvent, HerdrDesktopBridge, HostView, LayoutUpdateEvent } from "../src/shared/ipc-contract";
import { buildTailPatch } from "../src/shared/chat/shelf";
import { eventually } from "./support/chat-lines";

function makeClaudeLines(count: number, startIdx = 0): string {
  let out = "";
  for (let idx = startIdx; idx < startIdx + count; idx += 1) {
    out +=
      JSON.stringify({
        type: "user",
        uuid: `u-${idx}`,
        timestamp: new Date(1_700_000_000_000 + idx * 2_000).toISOString(),
        cwd: "/Users/fixture/proj",
        message: { role: "user", content: `question ${idx}` },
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
          content: [{ type: "text", text: `answer ${idx}` }],
        },
      }) +
      "\n";
  }
  return out;
}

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

function makeSnapshotEvent(hostId: string, paneId: string, turns: readonly ChatTurn[], follow: number, tailEpoch = "e1"): ChatUpdateWireEvent {
  return {
    hostId,
    paneId,
    state: { status: "live" },
    timeline: { ...emptyTimeline, turns },
    caughtUp: true,
    tailEpoch,
    follow,
  };
}

describe("Bug 1: tile-slot tailPatch mismatch resync through real ipc.ts", () => {
  it("recovers a tile-slot chat after a dropped tailPatch via real IPC.chatOpen and applies subsequent patches", async () => {
    const filePath = "/Users/fixture/.claude/projects/-Users-fixture-proj/session-tile.jsonl";
    let fileText = makeClaudeLines(11, 0);

    const reader: TranscriptFileReader = {
      locate: async () => filePath,
      size: async () => Buffer.byteLength(fileText, "utf8"),
      read: async (p, offset, maxBytes) => {
        if (p !== filePath) return new Uint8Array(0);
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
        agentSession: { source: "herdr:claude", agent: "claude", kind: "id", value: "session-tile" },
      }),
      agentPanes: () => [],
    };

    const service = new ChatService(hosts, IPC.chatUpdate, { pollIntervalMs: 10 }, {}, { tailPatchMinPrefix: 8 });
    registered.handles.clear();
    registered.listeners.clear();
    registerIpc({ chat: service } as never);

    const chatOpenListener = registered.listeners.get(IPC.chatOpen);
    expect(chatOpenListener).toBeTypeOf("function");

    const updates = new ChatUpdates();
    let dropNextPatch = false;
    let droppedPatches = 0;
    const openCalls: Array<{ hostId: string; paneId: string; slot: string | undefined; follow: number | undefined }> = [];
    const wireEvents: ChatUpdateWireEvent[] = [];

    let chatHandler: ((event: ChatUpdateEvent) => void) | null = null;
    const owner: ChatOwner = {
      id: 42,
      send: (_channel, payload) => {
        const wire = payload as ChatUpdateWireEvent;
        if (dropNextPatch && wire.tailPatch !== undefined) {
          dropNextPatch = false;
          droppedPatches += 1;
          return;
        }
        wireEvents.push(wire);
        chatHandler?.(wire as ChatUpdateEvent);
      },
      isDestroyed: () => false,
    };
    const ipcEvent = { senderFrame: { url: APP_ORIGIN }, sender: owner };

    const bridge = {
      onChatUpdate: (handler: (event: ChatUpdateEvent) => void) => {
        chatHandler = handler;
        return () => {
          chatHandler = null;
        };
      },
      onHostsChanged: () => () => undefined,
      openChat: (hostId: string, paneId: string, slot?: string, follow?: number) => {
        openCalls.push({ hostId, paneId, slot, follow });
        chatOpenListener!(ipcEvent, hostId, paneId, slot, follow);
      },
    } as unknown as HerdrDesktopBridge;

    updates.attach(bridge);

    const tileSlot = "h1:p1";
    const follow = updates.follow("h1", "p1", tileSlot);
    bridge.openChat("h1", "p1", tileSlot, follow);
    expect(await eventually(() => (updates.forPane("h1", "p1")?.timeline.turns.length ?? 0) === 11)).toBe(true);

    // Drop the compact tailPatch for turn 11 so turn 12 triggers a prefix/anchor mismatch.
    dropNextPatch = true;
    fileText += makeClaudeLines(1, 11);
    expect(await eventually(() => droppedPatches === 1)).toBe(true);

    // Turn 12 emits a tailPatch against turn 11, which mismatches renderer's 11 turns.
    // ChatUpdates must call bridge.openChat with the tracked tile slot ("h1:p1"), pass through
    // ipc.ts validation, trigger ChatService.open() full snapshot recovery, and keep updating.
    fileText += makeClaudeLines(1, 12);
    expect(await eventually(() => (updates.forPane("h1", "p1")?.timeline.turns.length ?? 0) === 13)).toBe(true);

    const resyncCall = openCalls[openCalls.length - 1];
    expect(resyncCall).toEqual({ hostId: "h1", paneId: "p1", slot: tileSlot, follow });

    // Confirm subsequent tailPatch updates still apply cleanly after recovery.
    const countBefore = wireEvents.length;
    fileText += makeClaudeLines(1, 13);
    expect(await eventually(() => (updates.forPane("h1", "p1")?.timeline.turns.length ?? 0) === 14)).toBe(true);
    const afterRecovery = wireEvents.slice(countBefore);
    expect(afterRecovery.some((event) => event.tailPatch !== undefined)).toBe(true);

    service.closeAll();
  });

  it("accepts empty string, undefined, and tile slots in ipc.ts chatOpen, chatClose, and chatBlobImage while rejecting invalid slots", async () => {
    const opened: Array<{ hostId: string; paneId: string; slot: string; follow: number | undefined }> = [];
    const closed: Array<{ slot: string }> = [];
    const blobs: Array<{ hostId: string; slot: string; name: string }> = [];

    registered.handles.clear();
    registered.listeners.clear();
    registerIpc({
      chat: {
        open: (_owner: unknown, hostId: string, paneId: string, slot: string, follow?: number) => {
          opened.push({ hostId, paneId, slot, follow });
        },
        close: (_owner: unknown, slot?: string) => {
          closed.push({ slot: slot ?? "" });
        },
        blobImage: async (_owner: unknown, blob: { readonly path: string }, place: { readonly hostId: string; readonly slot: string }) => {
          blobs.push({ hostId: place.hostId, slot: place.slot, name: blob.path });
          return { dataUrl: "data:image/png;base64,AA==" };
        },
      },
    } as never);

    const event = { senderFrame: { url: APP_ORIGIN }, sender: { id: 1 } };
    const chatOpen = registered.listeners.get(IPC.chatOpen)!;
    const chatClose = registered.listeners.get(IPC.chatClose)!;
    const chatBlob = registered.handles.get(IPC.chatBlobImage)!;

    chatOpen(event, "h1", "p1", "", 1);
    chatOpen(event, "h1", "p1", undefined, 2);
    chatOpen(event, "h1", "p1", "h1:p1", 3);
    // Invalid slots (non-string or oversized) must still be dropped.
    chatOpen(event, "h1", "p1", 123, 4);
    chatOpen(event, "h1", "p1", "x".repeat(600), 5);

    expect(opened).toEqual([
      { hostId: "h1", paneId: "p1", slot: "", follow: 1 },
      { hostId: "h1", paneId: "p1", slot: "", follow: 2 },
      { hostId: "h1", paneId: "p1", slot: "h1:p1", follow: 3 },
    ]);

    chatClose(event, "");
    chatClose(event, undefined);
    chatClose(event, "h1:p1");
    chatClose(event, "x".repeat(600));
    expect(closed).toEqual([{ slot: "" }, { slot: "" }, { slot: "h1:p1" }]);

    const sampleBlob = { path: "/tmp/transcript.jsonl", ino: 1, parts: [[0, 16]] };
    await expect(chatBlob(event, sampleBlob, "h1", "")).resolves.toEqual({ dataUrl: "data:image/png;base64,AA==" });
    await expect(chatBlob(event, sampleBlob, "h1", undefined)).resolves.toEqual({ dataUrl: "data:image/png;base64,AA==" });
    await expect(chatBlob(event, sampleBlob, "h1", "h1:p1")).resolves.toEqual({ dataUrl: "data:image/png;base64,AA==" });
    expect(() => chatBlob(event, sampleBlob, "h1", "x".repeat(600))).toThrow("bad request");
    expect(blobs).toEqual([
      { hostId: "h1", slot: "", name: "/tmp/transcript.jsonl" },
      { hostId: "h1", slot: "", name: "/tmp/transcript.jsonl" },
      { hostId: "h1", slot: "h1:p1", name: "/tmp/transcript.jsonl" },
    ]);
  });

  it("does not clear epochs for an actively followed pane during LRU eviction in retainSnapshot", () => {
    const updates = new ChatUpdates();
    const resyncs: Array<{ hostId: string; paneId: string; follow: number | undefined; slot: string | undefined }> = [];
    updates.setResyncHandler((hostId, paneId, follow, slot) => {
      resyncs.push({ hostId, paneId, follow, slot });
    });

    const activeFollow = updates.follow("h1", "active", "h1:active");
    const baseTurns = [makeUserTurn("t0", "hello", 100), makeUserTurn("t1", "world", 110)];
    updates.receive(makeSnapshotEvent("h1", "active", baseTurns, activeFollow, "epoch-5"));
    expect(updates.forPane("h1", "active")?.timeline.turns.length).toBe(2);

    // Open and receive 10 other panes to push "h1:active" out of the 8-entry retained LRU.
    for (let i = 0; i < 10; i += 1) {
      const paneId = `other-${i}`;
      const f = updates.follow("h1", paneId, `h1:${paneId}`);
      updates.receive(makeSnapshotEvent("h1", paneId, [makeUserTurn(`o-${i}`, `msg-${i}`, 200 + i)], f, "epoch-other"));
      updates.unfollow("h1", paneId, f);
    }

    // Active pane's epoch must still be retained: a valid tailPatch on "epoch-5" applies cleanly without resync.
    const t2 = makeUserTurn("t2", "next", 120);
    const nextTimeline = { ...emptyTimeline, turns: [...baseTurns, t2] };
    const patch = buildTailPatch(baseTurns, nextTimeline, "epoch-5", 1);
    expect(patch).not.toBeNull();
    updates.receive({
      hostId: "h1",
      paneId: "active",
      state: { status: "live" },
      timeline: emptyTimeline,
      caughtUp: true,
      follow: activeFollow,
      tailPatch: patch!,
    });
    expect(updates.forPane("h1", "active")?.timeline.turns.length).toBe(3);
    expect(resyncs).toHaveLength(0);

    // Verify a tailPatch with a DIFFERENT epoch triggers resync (confirming epoch-5 is still stored, not cleared to undefined).
    updates.receive({
      hostId: "h1",
      paneId: "active",
      state: { status: "live" },
      timeline: emptyTimeline,
      caughtUp: true,
      follow: activeFollow,
      tailPatch: {
        epoch: "epoch-wrong",
        basePrefixCount: 1,
        lastPrefixTurnId: "t0",
        lastPrefixTurnRevision: "rev",
        prefixHash: "hash",
        tailTurns: [t2],
        title: null,
        earlier: "none",
        newerWaiting: false,
      },
    });
    expect(resyncs).toEqual([{ hostId: "h1", paneId: "active", follow: activeFollow, slot: "h1:active" }]);
  });

  it("retries pendingResync after resyncRetryMs if a resync response is lost and recovers on full snapshot", () => {
    let clock = 10_000;
    const updates = new ChatUpdates(8, () => clock);
    const resyncs: Array<{ hostId: string; paneId: string; follow: number | undefined; slot: string | undefined }> = [];
    updates.setResyncHandler((hostId, paneId, follow, slot) => {
      resyncs.push({ hostId, paneId, follow, slot });
    });

    const follow = updates.follow("h1", "p1", "h1:p1");
    const turns = [makeUserTurn("t0", "a", 100), makeUserTurn("t1", "b", 110)];
    updates.receive(makeSnapshotEvent("h1", "p1", turns, follow, "e1"));

    const brokenPatch: ChatUpdateWireEvent = {
      hostId: "h1",
      paneId: "p1",
      state: { status: "live" },
      timeline: emptyTimeline,
      caughtUp: true,
      follow,
      tailPatch: {
        epoch: "e1",
        basePrefixCount: 5,
        lastPrefixTurnId: "t4",
        lastPrefixTurnRevision: "bad",
        prefixHash: "bad",
        tailTurns: [makeUserTurn("t5", "f", 150)],
        title: null,
        earlier: "none",
        newerWaiting: false,
      },
    };

    // First mismatch requests resync immediately.
    updates.receive(brokenPatch);
    expect(resyncs).toEqual([{ hostId: "h1", paneId: "p1", follow, slot: "h1:p1" }]);

    // Another mismatch inside the cooldown window does not spam resyncs.
    clock += resyncRetryMs - 1;
    updates.receive(brokenPatch);
    expect(resyncs).toHaveLength(1);

    // Once cooldown expires with no full snapshot received, resync retries.
    clock += 1;
    updates.receive(brokenPatch);
    expect(resyncs).toHaveLength(2);

    // Full snapshot clears pendingResync and restores live updates.
    const recovered = [...turns, makeUserTurn("t2", "c", 120)];
    updates.receive(makeSnapshotEvent("h1", "p1", recovered, follow, "e1"));
    expect(updates.forPane("h1", "p1")?.timeline.turns.length).toBe(3);

    // Subsequent mismatch immediately triggers resync again (no stale cooldown).
    clock += 10;
    updates.receive(brokenPatch);
    expect(resyncs).toHaveLength(3);
  });

  it("resyncs actively followed panes when observeHosts clears state on reconnect or run replacement", () => {
    const updates = new ChatUpdates();
    const resyncs: Array<{ hostId: string; paneId: string; follow: number | undefined; slot: string | undefined }> = [];
    updates.setResyncHandler((hostId, paneId, follow, slot) => {
      resyncs.push({ hostId, paneId, follow, slot });
    });

    const topo = (sessionValue: string): SessionTopology => ({
      version: "0.9.5",
      protocolVersion: 22,
      workspaces: [],
      tabs: [],
      panes: [
        {
          paneID: "p1",
          terminalID: "t1",
          workspaceID: "w1",
          tabID: "tab1",
          focused: true,
          cwd: "/proj",
          agent: "claude",
          agentStatus: "working",
          revision: 1,
        },
      ],
      agents: [
        {
          paneID: "p1",
          agent: "claude",
          cwd: "/proj",
          agentStatus: "working",
          agentSession: { source: "herdr:claude", agent: "claude", kind: "id", value: sessionValue },
        },
      ],
    });

    const host = (connection: number, sessionValue: string): Pick<HostView, "id" | "state" | "topology" | "connection"> => ({
      id: "h1",
      state: "connected",
      connection,
      topology: topo(sessionValue),
    });

    const follow = updates.follow("h1", "p1", "h1:p1");
    updates.observeHosts([host(1, "sess-1")]);
    updates.receive(makeSnapshotEvent("h1", "p1", [makeUserTurn("t0", "a", 100)], follow, "e1"));
    expect(resyncs).toHaveLength(0);

    // Connection bumps from 1 to 2: active pane is cleared and immediately resynced with its slot.
    updates.observeHosts([host(2, "sess-1")]);
    expect(updates.forPane("h1", "p1")).toBeNull();
    expect(resyncs).toEqual([{ hostId: "h1", paneId: "p1", follow, slot: "h1:p1" }]);
  });
});

describe("Bug 2 and Bug 3: IPC deduplication and scrolled-up ChatFeed follow", () => {
  it("deduplicates unchanged LayoutService emits", async () => {
    const sent: LayoutUpdateEvent[] = [];
    const layout = {
      tabId: "w1:t1",
      workspaceId: "w1",
      area: { x: 0, y: 0, width: 100, height: 40 },
      focusedPaneId: "w1:p1",
      panes: [{ paneId: "w1:p1", focused: true, rect: { x: 0, y: 0, width: 100, height: 40 } }],
      splits: [],
      zoomed: false,
    };
    const backend = {
      paneActions: () => ({ paneLayout: async () => ({ ...layout }) }),
    } as unknown as HerdrHostBackend;
    const service = new LayoutService(
      {
        backend: () => backend,
        pane: () => ({
          paneID: "w1:p1",
          terminalID: "t1",
          workspaceID: "w1",
          tabID: "w1:t1",
          focused: true,
          cwd: "/proj",
          agent: "claude",
          agentStatus: "idle",
          revision: 1,
        }),
        topology: () => null,
        refresh: async () => undefined,
      },
      IPC.layoutUpdate,
    );
    const owner = {
      id: 1,
      send: (_channel: string, payload: LayoutUpdateEvent) => sent.push(payload),
      isDestroyed: () => false,
    };

    service.watch(owner, "h1", "w1:p1");
    expect(await eventually(() => sent.length === 1)).toBe(true);

    // Rereading the exact same layout does not send a duplicate IPC event.
    await service.reread("h1");
    expect(sent).toHaveLength(1);

    // Accepting a changed layout emits immediately.
    service.accept("h1", { ...layout, zoomed: true });
    expect(sent).toHaveLength(2);

    // Accepting the same zoomed layout again does not emit.
    service.accept("h1", { ...layout, zoomed: true });
    expect(sent).toHaveLength(2);
    service.closeAll();
  });

  it("deduplicates unchanged HostRegistry metadata setters", async () => {
    let changes = 0;
    const registry = new HostRegistry(() => {
      changes += 1;
    });
    const backend = {
      snapshot: async () =>
        decodeSessionTopology({
          version: "0.9.5",
          protocol: 22,
          workspaces: [],
          tabs: [],
          panes: [],
          layouts: [],
          agents: [],
        }),
      connectionEpoch: () => 1,
      close: () => undefined,
    } as unknown as HerdrHostBackend;
    registry.add({ id: "h1", name: "Mac", kind: "local", address: "local", platform: "macOS" }, backend);
    await registry.refresh("h1");
    expect(registry.list()[0]?.state).toBe("connected");
    const afterAdd = changes;

    const integrations = {
      incarnation: 1,
      connection: 1,
      epoch: 1,
      items: [{ target: "claude", kind: "claude", name: "Claude Code", state: "current" as const, available: true }],
      outcomes: {},
    };
    registry.setIntegrations("h1", integrations);
    expect(changes).toBe(afterAdd + 1);
    registry.setIntegrations("h1", {
      incarnation: 1,
      connection: 1,
      epoch: 1,
      items: [{ target: "claude", kind: "claude", name: "Claude Code", state: "current" as const, available: true }],
      outcomes: {},
    });
    expect(changes).toBe(afterAdd + 1);

    const screens = {
      incarnation: 1,
      connection: 1,
      epoch: 1,
      panes: [{ paneId: "p1", kind: "codexHookReview" as const, terminalID: "t1" }],
    };
    registry.setStartScreens("h1", screens);
    expect(changes).toBe(afterAdd + 2);
    registry.setStartScreens("h1", {
      incarnation: 1,
      connection: 1,
      epoch: 1,
      panes: [{ paneId: "p1", kind: "codexHookReview" as const, terminalID: "t1" }],
    });
    expect(changes).toBe(afterAdd + 2);

    const shared = {
      incarnation: 1,
      connection: 1,
      epoch: 1,
      read: 1,
      place: "local/default",
      arrangement: null,
    };
    registry.setSharedSidebar("h1", shared);
    expect(changes).toBe(afterAdd + 3);
    registry.setSharedSidebar("h1", {
      incarnation: 1,
      connection: 1,
      epoch: 1,
      read: 1,
      place: "local/default",
      arrangement: null,
    });
    expect(changes).toBe(afterAdd + 3);
    registry.close();
  });

  it("handles scrolled-up streaming appends cleanly without dropping history or cloning prematurely", async () => {
    const filePath = "/Users/fixture/.claude/projects/-Users-fixture-proj/session-scroll.jsonl";
    let fileText = makeClaudeLines(4, 0);
    const reader: TranscriptFileReader = {
      locate: async () => filePath,
      size: async () => Buffer.byteLength(fileText, "utf8"),
      read: async (p, offset, maxBytes) => {
        if (p !== filePath) return new Uint8Array(0);
        const buf = Buffer.from(fileText, "utf8");
        return buf.subarray(offset, Math.min(buf.length, offset + maxBytes));
      },
    };
    const snapshots: Array<{ turns: number; newerWaiting: boolean }> = [];
    const feed = new ChatFeed(reader, { pollIntervalMs: 10, maxItems: 10, historyCap: 10 });
    feed.subscribe((update) => {
      snapshots.push({ turns: update.timeline.turns.length, newerWaiting: update.timeline.newerWaiting });
    });

    const ref = sessionRefFromAgentSession({ source: "herdr:claude", agent: "claude", kind: "id", value: "session-scroll" });
    feed.start(ref, ["/Users/fixture/proj"]);
    expect(await eventually(() => snapshots.some((s) => s.turns === 4))).toBe(true);

    // User scrolls up: below historyCap (8 items < 10), new turn appends without bumping newerWaiting.
    feed.setFollowingNewest(false);
    fileText += makeClaudeLines(1, 4);
    expect(await eventually(() => snapshots.some((s) => s.turns === 5 && s.newerWaiting === false))).toBe(true);

    // Exceeding historyCap (10 items) while scrolled up must hold top and set newerWaiting instead of shifting viewport.
    fileText += makeClaudeLines(2, 5);
    expect(await eventually(() => snapshots.some((s) => s.newerWaiting === true))).toBe(true);

    // Resuming follow drains the waiting lines.
    feed.setFollowingNewest(true);
    expect(await eventually(() => snapshots.at(-1)?.newerWaiting === false && (snapshots.at(-1)?.turns ?? 0) >= 5)).toBe(true);
    feed.stop();
  });
});
