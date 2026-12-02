// `/clear` sent from Chat's box to an idle Antigravity CLI pane. The CLI starts a new conversation and redraws its start
// screen (the banner, then the empty box: Tests/Fixtures/agy-clear-screens.json, shared with HerdrKit's tests), but
// Herdr's snapshot keeps naming the conversation from before until the next message starts the new one (the id comes
// from the CLI's hook when a prompt starts). With the repo's fakes and a fake clock: once the read after the Return
// shows the cleared start screen, Chat shows the conversation cleared (one quiet line, none of its turns) in every
// window until the snapshot names another session, the run changes or the pane goes; the first message sent then
// belongs to the conversation it starts. Anything else starts nothing.

import { readFileSync } from "node:fs";
import path from "node:path";

import { describe, expect, it, vi } from "vitest";

import { ChatService, type ChatHosts, type ChatOwner } from "../src/main/chat/service";
import type { HerdrHostBackend } from "../src/main/herdr/backend";
import { agyClearedScreen, agyPreSendReadMs } from "../src/shared/agy-input";
import { commandAnswerDeadlineMs, pasteEnd, pasteStart, readAgyCommandAnswer, sendBound, type SendSite } from "../src/main/herdr/send";
import { ClearedChats, clearedMark, clearedText, goesOnAfter } from "../src/shared/chat/cleared";
import { ChatTimelineBuilder } from "../src/shared/chat/builder";
import { makeSessionRef, type TranscriptSessionRef } from "../src/shared/chat/locator";
import type { ChatTimeline } from "../src/shared/chat/model";
import { TranscriptParser } from "../src/shared/chat/parser";
import { droppedText, PendingMessages, pendingScopes, placePending, type PaneScope } from "../src/shared/chat/pending";
import type { ChatUpdateEvent, SendReceipt } from "../src/shared/ipc-contract";
import type { SendBinding } from "../src/shared/send-binding";
import { eventually, FakeTranscriptReader } from "./support/chat-lines";
import { repoRoot } from "./support/swift-fixtures";

const registered = vi.hoisted(() => ({ handles: new Map<string, (...args: unknown[]) => unknown>() }));
vi.mock("electron", () => ({
  ipcMain: {
    handle: (channel: string, listener: (...args: unknown[]) => unknown) => registered.handles.set(channel, listener),
    on: () => undefined,
  },
}));

// MARK: - the screens

interface ClearScreen {
  readonly name: string;
  readonly cleared: boolean;
  readonly why: string;
  readonly text: string;
}

const shared = JSON.parse(readFileSync(path.join(repoRoot, "Tests/Fixtures/agy-clear-screens.json"), "utf8")) as { readonly screens: readonly ClearScreen[] };
const screenOf = (name: string): string => shared.screens.find((screen) => screen.name === name)!.text;
/** The evidence file's rows after the Return of `/clear`. */
const clearedScreen = screenOf("evidence-200");
/** The pane before the `/clear`: the conversation from before under the banner, the box empty. */
const beforeScreen = screenOf("reply-under-banner");

// MARK: - an Antigravity CLI pane and its two conversations

const before = "7e1f0a2b-3c4d-4e5f-8a9b-0c1d2e3f4a5b";
const after = "9a8b7c6d-5e4f-4a3b-8c2d-1e0f9a8b7c6d";
const proj = "/Users/fixture/proj";
const logOf = (id: string): string => `/Users/fixture/.gemini/antigravity-cli/brain/${id}/.system_generated/logs/transcript_full.jsonl`;

const agyLine = (step: number, source: string, type: string, content: string, second: number): string =>
  JSON.stringify({ step_index: step, source, type, status: "DONE", created_at: `2026-11-28T09:${String(Math.floor(second / 60)).padStart(2, "0")}:${String(second % 60).padStart(2, "0")}Z`, content });
const ask = (step: number, text: string, second: number): string => agyLine(step, "USER_EXPLICIT", "USER_INPUT", `<USER_REQUEST>\n${text}\n</USER_REQUEST>`, second);
const answer = (step: number, text: string, second: number): string => agyLine(step, "MODEL", "PLANNER_RESPONSE", text, second);

/** The transcript reader, its file found by the conversation the snapshot names. */
class TwoConversations extends FakeTranscriptReader {
  override async locate(session: TranscriptSessionRef): Promise<string | null> {
    this.calls.push("locate");
    return session.lookup.kind === "id" ? logOf(session.lookup.id) : null;
  }
}

/** A Mac with one Antigravity CLI pane "g"; `named` is the conversation its snapshot names (null: none). */
function agyMac(kind = "agy") {
  const reader = new TwoConversations();
  reader.put(logOf(before), [ask(0, "say hi in three words", 0), answer(1, "Hello there, friend!", 2)].join("\n") + "\n", null);
  const world = { named: before as string | null, terminal: "t1", gone: false };
  const backend = { kind: "herdr", transcripts: () => reader } as unknown as HerdrHostBackend;
  const hosts: ChatHosts = {
    backend: () => backend,
    pane: () => (world.gone ? null : ({ paneID: "g", terminalID: world.terminal, agent: kind, cwd: proj } as never)),
    agent: () =>
      world.gone
        ? null
        : ({
            paneID: "g",
            terminalID: world.terminal,
            agent: kind,
            cwd: proj,
            ...(world.named === null ? {} : { agentSession: { source: kind === "agy" ? "herdr:antigravity_cli" : `herdr:${kind}`, agent: kind, kind: "id", value: world.named } }),
          } as never),
    hostAgentPanes: () => (world.gone ? [] : ["g"]),
  };
  const service = new ChatService(hosts, "chat", { pollIntervalMs: 5 });
  return { reader, world, service };
}

function windowOf(id: number) {
  const updates: ChatUpdateEvent[] = [];
  const owner = { id, send: (_channel: string, payload: ChatUpdateEvent) => updates.push(payload), isDestroyed: () => false } as unknown as ChatOwner;
  return { owner, updates, last: (): ChatUpdateEvent | undefined => updates.at(-1) };
}

const texts = (timeline: ChatTimeline): string[] =>
  timeline.turns.flatMap((turn) => turn.items.flatMap((item) => (item.type === "user" ? [item.value.text] : item.type === "agentText" ? [item.value.markdown] : [])));

const oldTurns = ["say hi in three words", "Hello there, friend!"];

/** Shown cleared: live, no turn, the cleared session named. */
const showsCleared = (update: ChatUpdateEvent | undefined): boolean =>
  update !== undefined && update.state.status === "live" && update.timeline.turns.length === 0 && update.cleared === before;
/** Shown as usual with the conversation from before. */
const showsOld = (update: ChatUpdateEvent | undefined): boolean =>
  update !== undefined && update.state.status === "live" && update.cleared === undefined && texts(update.timeline).join("|") === oldTurns.join("|");

async function openedLive(service: ChatService, id: number) {
  const window = windowOf(id);
  service.open(window.owner, "mac", "g");
  expect(await eventually(() => window.last()?.state.status === "live" && window.updates.some((update) => update.cleared !== undefined || texts(update.timeline).length === 2))).toBe(true);
  return window;
}

// MARK: - 1. what Chat's timeline shows after the clear

describe("after /clear is accepted on an Antigravity CLI pane whose snapshot keeps naming the conversation from before", () => {
  it("the cleared screen after the Return: the cleared line and no old turn, at once, after leaving and coming back, and in a second window", async () => {
    const { world, service } = agyMac();
    try {
      const one = await openedLive(service, 1);
      expect(showsOld(one.last())).toBe(true);
      // The /clear's read after the Return showed the cleared start screen (main's paneSend calls this; tested below).
      service.cleared("mac", "g", before);
      expect(world.named).toBe(before);
      expect(showsCleared(one.last())).toBe(true);
      service.refresh();
      expect(showsCleared(one.last())).toBe(true);
      // Left and opened again.
      service.close(one.owner);
      service.open(one.owner, "mac", "g");
      expect(showsCleared(one.last())).toBe(true);
      await new Promise((resolve) => setTimeout(resolve, 30));
      expect(showsCleared(one.last())).toBe(true);
      // A second window on the same pane.
      const two = windowOf(2);
      service.open(two.owner, "mac", "g");
      expect(await eventually(() => showsCleared(two.last()))).toBe(true);
      expect(two.updates.every((update) => texts(update.timeline).length === 0)).toBe(true);
      // Nothing of the conversation from before is changed: the feed still holds it (only not shown).
      expect(one.updates.filter((update) => update.cleared !== undefined).every((update) => update.timeline.turns.length === 0)).toBe(true);
    } finally {
      service.closeAll();
    }
  });

  it("the cleared line is the one quiet line in the timeline's place", () => {
    expect(clearedText).toBe("Conversation cleared. Your next message starts a new one.");
  });
});

// MARK: - ends

describe("the cleared state ends", () => {
  it("when the snapshot names another session: the new conversation shows as usual", async () => {
    const { reader, world, service } = agyMac();
    try {
      const one = await openedLive(service, 1);
      service.cleared("mac", "g", before);
      expect(showsCleared(one.last())).toBe(true);
      reader.put(logOf(after), [ask(0, "start the new one", 30), answer(1, "Started.", 31)].join("\n") + "\n", null);
      world.named = after;
      service.refresh();
      expect(one.last()?.cleared).toBeUndefined();
      expect(await eventually(() => one.last()?.state.status === "live" && texts(one.last()!.timeline)[0] === "start the new one")).toBe(true);
      expect(texts(one.last()!.timeline)).toEqual(["start the new one", "Started."]);
      // The session from before named again later is not cleared any more.
      world.named = before;
      service.refresh();
      expect(await eventually(() => showsOld(one.last()))).toBe(true);
    } finally {
      service.closeAll();
    }
  });

  it("when the pane's agent run changes (another terminal): the pane shows as usual", async () => {
    const { world, service } = agyMac();
    try {
      const one = await openedLive(service, 1);
      service.cleared("mac", "g", before);
      expect(showsCleared(one.last())).toBe(true);
      world.terminal = "t2";
      service.refresh();
      expect(await eventually(() => showsOld(one.last()))).toBe(true);
      world.terminal = "t1";
      service.refresh();
      expect(await eventually(() => showsOld(one.last()))).toBe(true);
    } finally {
      service.closeAll();
    }
  });

  it("when the pane goes: nothing is held for it after", async () => {
    const { world, service } = agyMac();
    try {
      const one = await openedLive(service, 1);
      service.cleared("mac", "g", before);
      world.gone = true;
      service.refresh();
      expect(one.last()?.cleared).toBeUndefined();
      expect(one.last()?.state.status).toBe("unavailable");
      world.gone = false;
      service.refresh();
      expect(await eventually(() => showsOld(one.last()))).toBe(true);
    } finally {
      service.closeAll();
    }
  });

  it("a snapshot naming no session between two with the same id changes nothing", async () => {
    const { world, service } = agyMac();
    try {
      const one = await openedLive(service, 1);
      service.cleared("mac", "g", before);
      world.named = null;
      service.refresh();
      // With no session named Chat says so, as it does today.
      expect(one.last()?.state).toEqual({ status: "unavailable", reason: "noSession" });
      world.named = before;
      service.refresh();
      expect(await eventually(() => showsCleared(one.last()))).toBe(true);
    } finally {
      service.closeAll();
    }
  });

  it("starts nothing when the snapshot already names another session, or the run is not running", () => {
    const store = new ClearedChats();
    const run = { terminalID: "t1", generation: 1, running: true };
    expect(store.start("mac", "g", before, run, after, { last: null })).toBe(false);
    expect(store.start("mac", "g", before, { ...run, running: false }, before, { last: null })).toBe(false);
    expect(store.shown("mac", "g", before)).toBeNull();
    expect(store.start("mac", "g", before, run, null, { last: null })).toBe(true);
    expect(store.shown("mac", "g", before)).toBe(before);
    expect(store.shown("mac", "g", null)).toBeNull();
    expect(store.observe("mac", "g", run, null)).toBe(false);
    expect(store.observe("mac", "g", { ...run, generation: 2 }, before)).toBe(true);
    expect(store.keys()).toEqual([]);
  });
});

// MARK: - 2. the first message sent after the clear

describe("the first message sent after the clear, when the snapshot then names the new conversation", () => {
  const key = "mac/g";
  const scopes = (session: string | null): Map<string, PaneScope> => new Map([[key, { terminalID: "t1", session }]]);
  /** The pane's agent kind by the snapshots. */
  const agy = new Map([[key, "agy"]]);
  const emptyShown = { turns: [], title: null, earlier: "none", newerWaiting: false } satisfies ChatTimeline;
  const newConversation = (): ChatTimeline => agyTimeline([ask(0, "start the new one", 30), answer(1, "Started.", 31)]);

  it("one bubble, kept through the session change, proved against the new conversation; never the previous session line", () => {
    const store = new PendingMessages();
    store.reconcile(scopes(before), () => true, agy);
    // Chat shows the pane cleared (main's update says so).
    store.observe(key, emptyShown, true, true, before);
    const sentAt = Date.UTC(2026, 10, 28, 9, 0, 29);
    const id = store.add(key, "start the new one", sentAt, { terminalID: "t1", session: before }, false, "agy");
    store.delivered(id);
    expect(store.forPane(key).map((item) => [item.text, item.state, item.opens])).toEqual([["start the new one", "sent", before]]);
    // The snapshot names the conversation the message started: the bubble stays, now the new session's.
    store.reconcile(scopes(after), () => true, agy);
    expect(store.forPane(key).map((item) => [item.text, item.state, item.scope?.session, item.opens])).toEqual([["start the new one", "sent", after, undefined]]);
    expect(store.droppedFor(key)).toBe(0);
    // A loading update of the new conversation settles nothing; its first rows land: the bubble goes into its message.
    store.observe(key, emptyShown, false);
    expect(store.forPane(key)).toHaveLength(1);
    store.observe(key, newConversation(), true, true);
    expect(store.forPane(key)).toEqual([]);
    expect(store.droppedFor(key)).toBe(0);
    expect(store.wasSettled(id)).toBe(true);
    // Never two: the message shows once, from the transcript.
    expect(texts(newConversation()).filter((text) => text === "start the new one")).toHaveLength(1);
  });

  it("rows read before the snapshot names the new conversation never settle it; once named, its rows do", () => {
    const store = new PendingMessages();
    store.reconcile(scopes(before), () => true, agy);
    store.observe(key, emptyShown, true, true, before);
    const id = store.add(key, "start the new one", Date.UTC(2026, 10, 28, 9, 0, 29), { terminalID: "t1", session: before }, false, "agy");
    store.delivered(id);
    store.observe(key, newConversation(), true, true);
    expect(store.forPane(key).map((item) => item.id)).toEqual([id]);
    store.reconcile(scopes(after), () => true, agy);
    expect(store.droppedFor(key)).toBe(0);
    store.observe(key, newConversation(), true, true);
    expect(store.forPane(key)).toEqual([]);
    expect(store.wasSettled(id)).toBe(true);
  });

  it("a message sent before the clear: as on main, dropped with the previous session line at the session change", () => {
    const store = new PendingMessages();
    store.reconcile(scopes(before), () => true, agy);
    store.observe(key, emptyShown, true, true);
    const id = store.add(key, "an older message", 1_000_000, { terminalID: "t1", session: before }, false, "agy");
    store.delivered(id);
    // Chat shows the pane cleared after it went: the older bubble keeps today's rules.
    store.observe(key, emptyShown, true, true, before);
    store.reconcile(scopes(after), () => true, agy);
    expect(store.forPane(key)).toEqual([]);
    expect(store.droppedFor(key)).toBe(1);
    expect(droppedText(store.droppedFor(key))).toBe("A message sent to the agent's previous session is no longer shown here.");
  });

  it("a message sent while cleared, the run then changed (another terminal): dropped as any message is", () => {
    const store = new PendingMessages();
    store.reconcile(scopes(before), () => true, agy);
    store.observe(key, emptyShown, true, true, before);
    const id = store.add(key, "start the new one", 1_000_000, { terminalID: "t1", session: before }, false, "agy");
    store.delivered(id);
    store.reconcile(new Map([[key, { terminalID: "t2", session: after }]]), () => true, agy);
    expect(store.forPane(key)).toEqual([]);
    expect(store.droppedFor(key)).toBe(1);
  });

  it("the Chat timeline then follows the new conversation and shows only its rows", async () => {
    const { reader, world, service } = agyMac();
    try {
      const one = await openedLive(service, 1);
      service.cleared("mac", "g", before);
      reader.put(logOf(after), [ask(0, "start the new one", 30), answer(1, "Started.", 31)].join("\n") + "\n", null);
      world.named = after;
      service.refresh();
      expect(await eventually(() => one.last()?.state.status === "live" && texts(one.last()!.timeline)[0] === "start the new one")).toBe(true);
      expect(texts(one.last()!.timeline)).toEqual(["start the new one", "Started."]);
      expect(one.last()?.cleared).toBeUndefined();
    } finally {
      service.closeAll();
    }
  });
});

// MARK: - 3. the read of the pane's screen after the Return of /clear

function clearSite(afterReturn: (read: number) => string | null | Promise<string | null>, kind = "agy") {
  const calls: unknown[][] = [];
  const noted: string[] = [];
  let clock = 0;
  let readCount = 0;
  let answered: unknown = undefined;
  let cleared = 0;
  const clearedAt: number[] = [];
  let done!: () => void;
  const answeredNow = new Promise<void>((resolve) => {
    done = resolve;
  });
  const site: SendSite = {
    writer: {
      prompt: async (_p, text) => void calls.push(["agent_prompt", text]),
      sendInput: async () => undefined,
      sendText: async (_p, text) => void calls.push(["send_text", text]),
      agentKeys: async (_p, keys) => void calls.push(["agent_keys", keys]),
    },
    fresh: async () => true,
    pane: () => ({ paneID: "p1", terminalID: "t1", agent: kind, agentStatus: "idle" }) as never,
    agent: () => ({ paneID: "p1", terminalID: "t1", agent: kind, agentStatus: "idle", agentSession: { source: `herdr:${kind}`, kind: "id", value: before } }) as never,
    run: () => ({ connection: 1, arrival: 1 }),
    agyScreen: async () => {
      readCount += 1;
      calls.push(["read"]);
      if (readCount === 1) return beforeScreen;
      return afterReturn(readCount - 1);
    },
    agyPause: async () => {
      clock += 250;
    },
    agyNow: () => clock,
    agyNoteScreen: (screen) => void noted.push(screen),
    agyCleared: () => {
      cleared += 1;
      clearedAt.push(readCount - 1);
    },
    commandAnswer: (found) => {
      answered = found;
      done();
    },
  };
  return {
    site,
    calls,
    noted,
    answeredNow,
    answer: () => answered,
    cleared: () => cleared,
    clearedAt,
    advance: (ms: number) => {
      clock += ms;
    },
  };
}

const binding = (kind = "agy"): SendBinding => ({ terminalID: "t1", isAgent: true, kind, session: before, run: { connection: 1, arrival: 1 } });

describe("the read of the pane's screen after the Return of /clear", () => {
  it("is the command answer's read, as on main: the same requests and bound; for the cleared screen it tells the cleared state once and its caller none", async () => {
    const run = clearSite(() => clearedScreen);
    await sendBound(run.site, "p1", "/clear", binding());
    await run.answeredNow;
    // One read before the write (the pre-send read, bound by agyPreSendReadMs as on main), the paste and the Return,
    // then the reads after it: every 250 ms to the 10 s bound, as on main.
    expect(agyPreSendReadMs).toBe(10_000);
    expect(run.calls.slice(0, 3)).toEqual([["read"], ["send_text", `${pasteStart}/clear${pasteEnd}`], ["agent_keys", ["Enter"]]]);
    const afterReads = run.calls.slice(3);
    expect(afterReads.every((call) => call[0] === "read")).toBe(true);
    expect(afterReads.length).toBe(commandAnswerDeadlineMs / 250);
    expect(run.answer()).toEqual({ kind: "none" });
    expect(run.noted.length).toBe(afterReads.length);
    // New: the first read after the Return that shows the cleared screen tells it, once.
    expect(run.cleared()).toBe(1);
    expect(run.clearedAt).toEqual([1]);
  });

  it("a cleared screen only on a later read (the CLI redraws after the first read) tells it then", async () => {
    const run = clearSite((read) => (read < 3 ? beforeScreen : clearedScreen));
    await sendBound(run.site, "p1", "/clear", binding());
    await run.answeredNow;
    expect(run.clearedAt).toEqual([3]);
  });
});

// MARK: - each case that starts nothing

describe("a /clear starts nothing unless the read after its Return shows the cleared screen", () => {
  it("the shared screens read as they say (both apps read this file)", () => {
    expect(shared.screens.length).toBeGreaterThan(10);
    for (const screen of shared.screens) expect(agyClearedScreen(screen.text), `${screen.name}: ${screen.why}`).toBe(screen.cleared);
  });

  const notCleared = shared.screens.filter((screen) => !screen.cleared);
  for (const screen of notCleared) {
    it(`the screen after the Return shows ${screen.why}`, async () => {
      const run = clearSite(() => screen.text);
      await sendBound(run.site, "p1", "/clear", binding());
      await run.answeredNow;
      expect(run.cleared()).toBe(0);
    });
  }

  it("the read fails every time", async () => {
    const run = clearSite(() => null);
    await sendBound(run.site, "p1", "/clear", binding());
    await run.answeredNow;
    expect(run.answer()).toEqual({ kind: "none" });
    expect(run.cleared()).toBe(0);
  });

  it("the read is late past its bound", async () => {
    let told = 0;
    let clock = 0;
    const found = await readAgyCommandAnswer({
      command: "/clear",
      beforeScreen,
      read: async () => {
        clock += commandAnswerDeadlineMs + 1;
        return clearedScreen;
      },
      pressEsc: async () => undefined,
      check: () => null,
      now: () => clock,
      wait: async () => undefined,
      cleared: () => {
        told += 1;
      },
    });
    expect(found).toEqual({ kind: "none" });
    expect(told).toBe(0);
  });

  it("the pane changed after the read (another terminal, typed input, another run)", async () => {
    let told = 0;
    let clock = 0;
    await readAgyCommandAnswer({
      command: "/clear",
      beforeScreen,
      read: async () => clearedScreen,
      pressEsc: async () => undefined,
      check: () => (clock++ === 0 ? null : "pane changed"),
      now: () => 0,
      wait: async () => undefined,
      maxReads: 3,
      cleared: () => {
        told += 1;
      },
    });
    expect(told).toBe(0);
  });

  for (const line of ["/clear now", "/clear all", "/clear\nmore"]) {
    it(`the command is /clear with other words after it: ${JSON.stringify(line)}`, async () => {
      const run = clearSite(() => clearedScreen);
      await sendBound(run.site, "p1", line, binding()).catch(() => undefined);
      await Promise.race([run.answeredNow, new Promise((resolve) => setTimeout(resolve, 50))]);
      expect(run.cleared()).toBe(0);
    });
  }

  it("whitespace around /clear aside, it is /clear", async () => {
    const run = clearSite(() => clearedScreen);
    await sendBound(run.site, "p1", "  /clear  ", binding());
    await run.answeredNow;
    expect(run.cleared()).toBe(1);
  });

  for (const line of ["/help", "/context", "/model gemini-4-hydrogen-low"]) {
    it(`another command: ${line}`, async () => {
      const run = clearSite(() => clearedScreen);
      await sendBound(run.site, "p1", line, binding());
      await run.answeredNow;
      expect(run.cleared()).toBe(0);
    });
  }

  for (const kind of ["codex", "claude"]) {
    it(`a ${kind} pane drawing the same rows`, async () => {
      const run = clearSite(() => clearedScreen, kind);
      await sendBound(run.site, "p1", "/clear", binding(kind)).catch(() => undefined);
      await new Promise((resolve) => setTimeout(resolve, 30));
      expect(run.cleared()).toBe(0);
    });
  }
});

// MARK: - main's Send: the session the send was bound to

describe("main's Send of /clear to an Antigravity CLI pane", () => {
  it("tells Chat the session its binding named, for its machine and pane, once the screen after the Return shows the cleared screen", async () => {
    registered.handles.clear();
    const { registerIpc } = await import("../src/main/ipc");
    const { APP_ORIGIN } = await import("../src/main/protocol");
    const { IPC } = await import("../src/shared/ipc-contract");
    const told: unknown[][] = [];
    const pane = { paneID: "p1", terminalID: "t1", agent: "agy", agentStatus: "idle" };
    const agent = { paneID: "p1", terminalID: "t1", agent: "agy", agentStatus: "idle", agentSession: { source: "herdr:antigravity_cli", kind: "id", value: before } };
    let terminal = "t1";
    const backend = {
      prompt: async () => undefined,
      sendInput: async () => undefined,
      sendText: async () => undefined,
      agentKeys: async () => undefined,
      promptIO: () => ({ paneRead: async () => clearedScreen, paneSendKeys: async () => undefined }),
    };
    registerIpc({
      info: { version: "0", platform: "darwin" },
      hosts: {
        list: () => [],
        refreshAll: async () => undefined,
        refresh: async () => undefined,
        fresh: async () => true,
        backend: () => backend,
        pane: () => ({ ...pane, terminalID: terminal }),
        agent: () => agent,
        run: () => ({ connection: 1, arrival: 1 }),
      },
      prompts: { sendRead: async () => beforeScreen },
      pickSettleMs: 0,
      chat: {
        cleared: (...args: unknown[]) => {
          told.push(args);
          // The pane moves on: the answer read ends at its next check.
          terminal = "t9";
        },
      },
      terminals: {},
    } as never);
    const event = { senderFrame: { url: `${APP_ORIGIN}/index.html` }, sender: { isDestroyed: () => false, send: () => undefined } };
    const receipt = (await registered.handles.get(IPC.paneSend)!(event, "h1", "p1", "/clear", binding())) as SendReceipt;
    expect(receipt.commandAnswerId).toBeDefined();
    expect(await eventually(() => told.length > 0, 5_000)).toBe(true);
    expect(told).toEqual([["h1", "p1", before]]);
  });
});

// MARK: - 4. Claude Code and Codex: the same two steps, from the code and the fakes (unchanged)

describe("Claude Code and Codex after a /clear (described, not changed)", () => {
  const key = "mac/g";
  for (const kind of ["claude", "codex"]) {
    it(`${kind}: a new id named right after the clear is followed at once; a message sent after it belongs to the new id`, async () => {
      const store = new PendingMessages();
      store.reconcile(new Map([[key, { terminalID: "t1", session: before }]]), () => true);
      store.reconcile(new Map([[key, { terminalID: "t1", session: after }]]), () => true);
      const id = store.add(key, "next", 1_000_000, { terminalID: "t1", session: after }, false, kind);
      store.delivered(id);
      store.reconcile(new Map([[key, { terminalID: "t1", session: after }]]), () => true);
      expect(store.forPane(key).map((item) => item.state)).toEqual(["sent"]);
      expect(store.droppedFor(key)).toBe(0);
      const ref = makeSessionRef(kind === "claude" ? "claude" : "codex", { kind: "id", id: after });
      expect(ref).not.toBeNull();
    });

    it(`${kind}: no id named after the clear changes nothing; a message sent then with the old id is dropped once a new id is named`, () => {
      const store = new PendingMessages();
      store.reconcile(new Map([[key, { terminalID: "t1", session: before }]]), () => true);
      const id = store.add(key, "next", 1_000_000, { terminalID: "t1", session: before }, false, kind);
      store.delivered(id);
      store.reconcile(new Map([[key, { terminalID: "t1", session: null }]]), () => true);
      expect(store.forPane(key).map((item) => item.state)).toEqual(["sent"]);
      store.reconcile(new Map([[key, { terminalID: "t1", session: after }]]), () => true);
      expect(store.forPane(key)).toEqual([]);
      expect(store.droppedFor(key)).toBe(1);
    });
  }
});

// MARK: - helpers

function agyTimeline(lines: readonly string[]): ChatTimeline {
  const parser = new TranscriptParser("antigravity");
  const builder = new ChatTimelineBuilder();
  let offset = 0;
  for (const line of lines) {
    builder.apply(parser.parse(line, offset).events, offset);
    offset += Buffer.byteLength(line) + 1;
  }
  return builder.timeline;
}

// MARK: - the conversation going on under the same id after the clear

describe("the conversation going on under the id it had at the clear", () => {
  it("a new message and its reply: shown again, whole, in every window", async () => {
    const { reader, service } = agyMac();
    try {
      const one = await openedLive(service, 1);
      const two = await openedLive(service, 2);
      service.cleared("mac", "g", before);
      expect(showsCleared(one.last())).toBe(true);
      expect(showsCleared(two.last())).toBe(true);
      reader.append(logOf(before), [ask(2, "Continue the same conversation", 24), answer(3, "Continued.", 25)].join("\n") + "\n");
      const whole = [...oldTurns, "Continue the same conversation", "Continued."];
      expect(await eventually(() => texts(one.last()?.timeline ?? emptyTimelineOf()).join("|") === whole.join("|"))).toBe(true);
      expect(await eventually(() => texts(two.last()?.timeline ?? emptyTimelineOf()).join("|") === whole.join("|"))).toBe(true);
      expect(one.last()?.cleared).toBeUndefined();
      expect(two.last()?.cleared).toBeUndefined();
      // Ended for good: the same rows read again keep it shown.
      service.refresh();
      expect(one.last()?.cleared).toBeUndefined();
    } finally {
      service.closeAll();
    }
  });

  it("a late tail of the turn alone ends it too", async () => {
    const { reader, service } = agyMac();
    try {
      const one = await openedLive(service, 1);
      service.cleared("mac", "g", before);
      expect(showsCleared(one.last())).toBe(true);
      reader.append(logOf(before), answer(2, "And one more line.", 23) + "\n");
      expect(await eventually(() => texts(one.last()?.timeline ?? emptyTimelineOf()).includes("And one more line."))).toBe(true);
      expect(one.last()?.cleared).toBeUndefined();
    } finally {
      service.closeAll();
    }
  });

  it("history loading and a read from the start change nothing", () => {
    const whole = agyTimeline([ask(0, "one", 1), answer(1, "two", 2), ask(2, "three", 3), answer(3, "four", 4)]);
    const newest = agyTimeline([ask(2, "three", 3), answer(3, "four", 4)]);
    const mark = clearedMark(newest);
    expect(goesOnAfter(whole, mark)).toBe(false);
    expect(goesOnAfter(newest, mark)).toBe(false);
    expect(goesOnAfter(emptyTimelineOf(), mark)).toBe(false);
    // Past it: a row after it, its row written on, any row after an empty feed, its row not there (shown).
    expect(goesOnAfter(agyTimeline([ask(2, "three", 3), answer(3, "four", 4), ask(4, "five", 5)]), mark)).toBe(true);
    expect(goesOnAfter(agyTimeline([ask(2, "three", 3), answer(3, "four and more", 4)]), mark)).toBe(true);
    expect(goesOnAfter(newest, clearedMark(emptyTimelineOf()))).toBe(true);
    expect(goesOnAfter(agyTimeline([ask(9, "other", 9)]), mark)).toBe(true);
    // The state ends by such a read only for the session it holds.
    const store = new ClearedChats();
    expect(store.start("mac", "g", before, { terminalID: "t1", generation: 1, running: true }, before, mark)).toBe(true);
    expect(store.read("mac", "g", before, whole)).toBe(false);
    expect(store.read("mac", "g", after, agyTimeline([ask(4, "five", 5)]))).toBe(false);
    expect(store.read("mac", "g", before, agyTimeline([ask(2, "three", 3), answer(3, "four", 4), ask(4, "five", 5)]))).toBe(true);
    expect(store.shown("mac", "g", before)).toBeNull();
  });

  it("with no Chat reading the pane live, a clear starts nothing (nothing to tell its going on by)", async () => {
    const { service } = agyMac();
    try {
      service.cleared("mac", "g", before);
      const one = await openedLive(service, 1);
      expect(showsOld(one.last())).toBe(true);
    } finally {
      service.closeAll();
    }
  });

  it("the rows under the line go with the update and still prove a message sent before the clear", async () => {
    const { service } = agyMac();
    try {
      const one = await openedLive(service, 1);
      service.cleared("mac", "g", before);
      expect(texts(one.last()!.feed!)).toEqual(oldTurns);
      const key = "mac/g";
      const store = new PendingMessages();
      store.reconcile(new Map([[key, { terminalID: "t1", session: before }]]), () => true, new Map([[key, "agy"]]));
      store.observe(key, emptyTimelineOf(), true, true);
      const id = store.add(key, "say it again", Date.UTC(2026, 10, 28, 9, 0, 20), { terminalID: "t1", session: before }, false, "agy");
      store.delivered(id);
      store.observe(key, agyTimeline([ask(0, "say hi in three words", 0), answer(1, "Hello there, friend!", 2), ask(2, "say it again", 21)]), true, true, before);
      expect(store.wasSettled(id)).toBe(true);
    } finally {
      service.closeAll();
    }
  });
});

describe("what a bubble claimed in one conversation never blocks a row of the next", () => {
  it("a settled first message, the clear, another message whose row has the same step id: one bubble, then one row", () => {
    const key = "mac/g";
    const agy = new Map([[key, "agy"]]);
    const store = new PendingMessages();
    store.reconcile(new Map([[key, { terminalID: "t1", session: before }]]), () => true, agy);
    store.observe(key, emptyTimelineOf(), true, true);
    const early = store.add(key, "Fold the original paper", Date.UTC(2026, 10, 28, 9, 0, 0), { terminalID: "t1", session: before }, false, "agy");
    store.delivered(early);
    store.observe(key, agyTimeline([ask(0, "Fold the original paper", 1)]), true, true);
    expect(store.wasSettled(early)).toBe(true);
    store.observe(key, emptyTimelineOf(), true, true, before);
    const first = store.add(key, "Use a clean sheet", Date.UTC(2026, 10, 28, 9, 0, 23), { terminalID: "t1", session: before }, false, "agy");
    store.delivered(first);
    store.reconcile(new Map([[key, { terminalID: "t1", session: after }]]), () => true, agy);
    const next = agyTimeline([ask(0, "Use a clean sheet", 25)]);
    // Before the row: one bubble.
    expect(placePending(store.forPane(key), emptyTimelineOf()).waiting.map((item) => item.text)).toEqual(["Use a clean sheet"]);
    store.observe(key, next, true, true);
    expect(store.wasSettled(first)).toBe(true);
    expect(store.forPane(key)).toEqual([]);
    // Then one row, never the bubble too, never Not sent.
    expect(placePending(store.forPane(key), next).waiting).toEqual([]);
    expect(store.markNotSent(key)).toBe(false);
    expect(texts(next)).toEqual(["Use a clean sheet"]);
  });
});

describe("whether a send opens the next conversation is its own pane's word", () => {
  it("another tile's later update never takes it from the tile showing the clear", () => {
    const key = "mac/g";
    const store = new PendingMessages();
    store.reconcile(new Map([[key, { terminalID: "t1", session: before }]]), () => true, new Map([[key, "agy"]]));
    store.observe(key, emptyTimelineOf(), true, true, before);
    store.observe("mac/another-pane", agyTimeline([ask(0, "elsewhere", 1)]), true, true);
    const id = store.add(key, "Fold the second sheet", Date.UTC(2026, 10, 28, 9, 0, 29), { terminalID: "t1", session: before }, false, "agy");
    expect(store.item(id)?.opens).toBe(before);
    store.reconcile(new Map([[key, { terminalID: "t1", session: after }]]), () => true, new Map([[key, "agy"]]));
    expect(store.forPane(key).map((item) => item.id)).toEqual([id]);
    expect(store.droppedFor(key)).toBe(0);
  });

  it("another pane's clear never makes this pane's send open, nor a send bound to another session", () => {
    const key = "mac/g";
    const store = new PendingMessages();
    store.observe("mac/another-pane", emptyTimelineOf(), true, true, before);
    store.observe(key, emptyTimelineOf(), true, true);
    const mine = store.add(key, "Not cleared here", Date.UTC(2026, 10, 28, 9, 0, 29), { terminalID: "t1", session: before }, false, "agy");
    expect(store.item(mine)?.opens).toBeUndefined();
    store.observe(key, emptyTimelineOf(), true, true, before);
    const other = store.add(key, "Bound elsewhere", Date.UTC(2026, 10, 28, 9, 0, 29), { terminalID: "t1", session: after }, false, "agy");
    expect(store.item(other)?.opens).toBeUndefined();
  });
});

describe("a message sent while cleared takes the new session only in the same run", () => {
  const key = "mac/g";
  function sentWhileCleared(): { store: PendingMessages; id: string } {
    const store = new PendingMessages();
    store.reconcile(new Map([[key, { terminalID: "t1", session: before }]]), () => true, new Map([[key, "agy"]]));
    store.observe(key, emptyTimelineOf(), true, true, before);
    const id = store.add(key, "Keep the kite with this agent", Date.UTC(2026, 10, 28, 9, 0, 29), { terminalID: "t1", session: before }, false, "agy");
    store.delivered(id);
    return { store, id };
  }

  it("another agent kind in the same terminal (by the snapshot): never adopted, as for any message", () => {
    const { store } = sentWhileCleared();
    const snapshot = pendingScopes([
      {
        id: "mac",
        topology: {
          panes: [{ paneID: "g", terminalID: "t1", agent: "codex" }],
          agents: [{ paneID: "g", agent: "codex", agentSession: { source: "herdr:codex", agent: "codex", kind: "id", value: after } }],
        },
      },
    ] as unknown as Parameters<typeof pendingScopes>[0]);
    expect(snapshot.kinds.get(key)).toBe("codex");
    store.reconcile(snapshot.scopes, snapshot.covers, snapshot.kinds);
    expect(store.forPane(key)).toEqual([]);
    expect(store.droppedFor(key)).toBe(1);
  });

  it("the kind or the terminal not known: never adopted", () => {
    const unknownKind = sentWhileCleared();
    unknownKind.store.reconcile(new Map([[key, { terminalID: "t1", session: after }]]), () => true);
    expect(unknownKind.store.forPane(key)).toEqual([]);
    const unknownTerminal = sentWhileCleared();
    unknownTerminal.store.reconcile(new Map([[key, { terminalID: "", session: after }]]), () => true, new Map([[key, "agy"]]));
    expect(unknownTerminal.store.forPane(key).every((item) => item.scope?.session !== after)).toBe(true);
  });

  it("the same kind and terminal: adopted", () => {
    const { store, id } = sentWhileCleared();
    store.reconcile(new Map([[key, { terminalID: "t1", session: after }]]), () => true, new Map([[key, "agy"]]));
    expect(store.forPane(key).map((item) => [item.id, item.scope?.session, item.opens])).toEqual([[id, after, undefined]]);
  });
});

describe("a failure while telling the clear never escapes", () => {
  it("the answer read goes on and is handled as for any command", async () => {
    let reads = 0;
    const answer = await readAgyCommandAnswer({
      command: "/clear",
      beforeScreen,
      read: async () => {
        reads += 1;
        return clearedScreen;
      },
      check: () => null,
      pressEsc: async () => {},
      cleared: () => {
        throw new Error("a window went away");
      },
      maxReads: 2,
      wait: async () => {},
    });
    expect(answer).toEqual({ kind: "none" });
    expect(reads).toBe(2);
  });

  it("one window failing is contained; the others are still told", async () => {
    const { service } = agyMac();
    try {
      const one = await openedLive(service, 1);
      const two = await openedLive(service, 2);
      const failing = one.owner as unknown as { send: (channel: string, payload: ChatUpdateEvent) => void };
      const send = failing.send;
      failing.send = () => {
        throw new Error("a window went away");
      };
      expect(() => service.cleared("mac", "g", before)).not.toThrow();
      expect(showsCleared(two.last())).toBe(true);
      failing.send = send;
    } finally {
      service.closeAll();
    }
  });
});

describe("both readers agree on a block cell, spaces, a tab and words", () => {
  it("not the cleared screen (the shared screen, read by the phone too)", () => {
    const screen = shared.screens.find((one) => one.name === "tab-before-banner-words")!;
    expect(screen.cleared).toBe(false);
    expect(agyClearedScreen(screen.text)).toBe(false);
  });
});

function emptyTimelineOf(): ChatTimeline {
  return { turns: [], title: null, earlier: "none", newerWaiting: false };
}
