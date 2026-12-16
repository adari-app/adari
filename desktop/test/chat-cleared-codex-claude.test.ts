// `/clear` sent from Chat's box to a Codex pane and to a Claude Code pane, with the repo's fakes and the screens and
// row shapes recorded on sample panes (Tests/Fixtures/codex-clear-screens.json, shared with HerdrKit's tests; the
// Claude Code transcript built here from the recorded row shapes). Conversation words are invented.
//
// Codex: after the Return its screen is the start screen again (the banner, blank rows, the empty box, the status
// rows) while Herdr's snapshot keeps naming the conversation from before; its next message starts a new session file,
// and only then is a new id named.
// Claude Code: within a second of the Return the snapshot names a new id, whose transcript holds only housekeeping
// rows and the command's own rows (a meta caveat, the `/clear` command line, a `local_command` system row).

import { readFileSync } from "node:fs";
import path from "node:path";

import { describe, expect, it, vi } from "vitest";

import { ChatService, type ChatHosts, type ChatOwner } from "../src/main/chat/service";
import type { HerdrHostBackend } from "../src/main/herdr/backend";
import { commandAnswerDeadlineMs, readCodexCommandAnswer, sendBound, type SendSite } from "../src/main/herdr/send";
import type { AgentInfo, TopologyPaneInfo } from "../src/main/herdr/wire";
import type { TranscriptSessionRef } from "../src/shared/chat/locator";
import type { ChatTimeline } from "../src/shared/chat/model";
import { droppedText, PendingMessages, placePending, type PaneScope } from "../src/shared/chat/pending";
import { agyClearedScreen } from "../src/shared/agy-input";
import { codexClearedScreen } from "../src/shared/codex-command";
import type { AgyCommandAnswer, ChatUpdateEvent, SendReceipt } from "../src/shared/ipc-contract";
import type { SendBinding } from "../src/shared/send-binding";
import { CommandRows, commandShowsTerminal, commandQuietMs, unansweredCommands } from "../src/renderer/chat/command-rows";
import { eventually, FakeTranscriptReader, json, reply, stamp, user, whole } from "./support/chat-lines";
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

const shared = JSON.parse(readFileSync(path.join(repoRoot, "Tests/Fixtures/codex-clear-screens.json"), "utf8")) as { readonly screens: readonly ClearScreen[] };
const screenOf = (name: string): string => shared.screens.find((screen) => screen.name === name)!.text;
/** The pane before the `/clear`: a turn above the box. */
const codexBefore = screenOf("evidence-before");
/** The evidence file's rows after the Return of `/clear`. */
const codexCleared = screenOf("evidence-after");
/** Antigravity CLI's cleared start screen (its own shared screens). */
const agyEvidence = (
  JSON.parse(readFileSync(path.join(repoRoot, "Tests/Fixtures/agy-clear-screens.json"), "utf8")) as { readonly screens: readonly ClearScreen[] }
).screens.find((screen) => screen.name === "evidence-200")!.text;

// MARK: - the two conversations of a pane

const proj = "/Users/fixture/proj";
const codexOld = "019c1a2b-3c4d-7e5f-8a9b-0c1d2e3f4a5b";
const codexNew = "019c1a2b-3c4d-7e5f-8a9b-9f8e7d6c5b4a";
const claudeOld = "5b1d7c2e-8f3a-4e6b-9c0d-1a2b3c4d5e6f";
const claudeNew = "7c2e8f3a-1d5b-4e6b-9c0d-6f5e4d3c2b1a";

const codexPath = (id: string): string => `/Users/fixture/.codex/sessions/2026/12/01/rollout-2026-12-01T09-00-00-${id}.jsonl`;
const claudePath = (id: string): string => `/Users/fixture/.claude/projects/-Users-fixture-proj/${id}.jsonl`;

/** A Codex rollout's lines: its header, then each message in turn (user, then the reply). */
function codexLines(id: string, turns: readonly (readonly [string, string])[], from = 0): string[] {
  const at = (second: number): string => `2026-12-01T09:00:${String(second).padStart(2, "0")}.000Z`;
  const lines = [json({ payload: { cli_version: "0.172.0", cwd: proj, id, originator: "codex_cli_rs", session_id: id, source: "cli", timestamp: at(from) }, timestamp: at(from), type: "session_meta" })];
  turns.forEach(([asked, answered], index) => {
    const second = from + 1 + index * 3;
    lines.push(json({ payload: { turn_id: `turn-${index}`, type: "task_started" }, timestamp: at(second), type: "event_msg" }));
    lines.push(json({ payload: { content: [{ text: asked, type: "input_text" }], id: `u${index}`, role: "user", type: "message" }, timestamp: at(second), type: "response_item" }));
    lines.push(
      json({ payload: { content: [{ text: answered, type: "output_text" }], id: `a${index}`, phase: "final_answer", role: "assistant", type: "message" }, timestamp: at(second + 1), type: "response_item" }),
    );
    lines.push(json({ payload: { turn_id: `turn-${index}`, type: "task_complete" }, timestamp: at(second + 2), type: "event_msg" }));
  });
  return lines;
}

/** The new Claude Code transcript right after `/clear`, by the recorded row shapes, in order. */
function claudeClearedRows(id: string, second: number): string[] {
  const base = { sessionId: id, timestamp: stamp(second) };
  return [
    json({ type: "custom-title", customTitle: "sample-pane-name-here-0001", sessionId: id }),
    json({ type: "agent-name", agentName: "sample-pane-name-here-0001", sessionId: id }),
    json({ type: "mode", mode: "auto", sessionId: id }),
    json({ type: "session-owner", owner: "sample", sessionId: id }),
    json({ type: "file-history-snapshot", messageId: "m-clear", isSnapshotUpdate: false, snapshot: { messageId: "m-clear", timestamp: stamp(second), trackedFileBackups: {} } }),
    user("<local-command-caveat>Caveat: the messages below were generated by the user while running local commands. DO NOT respond to these messages or otherwise consider them in your response unless the user explicitly asks you to.</local-command-caveat>", "c1", second, { isMeta: true, sessionId: id }),
    user("<command-name>/clear</command-name>\n            <command-message>clear</command-message>\n            <command-args></command-args>", "c2", second, { sessionId: id }),
    JSON.stringify({ type: "system", subtype: "local_command", level: "info", isMeta: false, isSidechain: false, content: "<local-command-stdout></local-command-stdout>", ...base, uuid: "c3" }),
  ];
}

const text = (lines: readonly string[]): string => lines.join("\n") + "\n";

/** The transcript reader: each conversation's file found by the id the snapshot names. */
class Conversations extends FakeTranscriptReader {
  constructor(private readonly pathOf: (id: string) => string) {
    super();
  }
  override async locate(session: TranscriptSessionRef): Promise<string | null> {
    this.calls.push("locate");
    return session.lookup.kind === "id" ? this.pathOf(session.lookup.id) : null;
  }
}

type Kind = "codex" | "claude";

/** A Mac with one pane "g" of `kind`; `named` is the conversation its snapshot names (null: none). */
function mac(kind: Kind) {
  const old = kind === "codex" ? codexOld : claudeOld;
  const reader = new Conversations(kind === "codex" ? codexPath : claudePath);
  if (kind === "codex") reader.put(codexPath(old), text(codexLines(old, [["Say hi back, nothing else.", "Hi!"]])), null);
  else reader.put(claudePath(old), text([user("Say hi back, nothing else.", "u1", 1, { sessionId: old }), reply("Hi!", "a1", 2, true)]), null);
  const world = { named: old as string | null, terminal: "t1" };
  const backend = { kind: "herdr", transcripts: () => reader } as unknown as HerdrHostBackend;
  const hosts: ChatHosts = {
    backend: () => backend,
    pane: () => ({ paneID: "g", terminalID: world.terminal, agent: kind, cwd: proj }) as never,
    agent: () =>
      ({
        paneID: "g",
        terminalID: world.terminal,
        agent: kind,
        cwd: proj,
        ...(world.named === null ? {} : { agentSession: { source: `herdr:${kind}`, agent: kind, kind: "id", value: world.named } }),
      }) as never,
    hostAgentPanes: () => ["g"],
  };
  const service = new ChatService(hosts, "chat", { pollIntervalMs: 5 });
  return { reader, world, service, old };
}

function windowOf(id: number) {
  const updates: ChatUpdateEvent[] = [];
  const owner = { id, send: (_channel: string, payload: ChatUpdateEvent) => updates.push(payload), isDestroyed: () => false } as unknown as ChatOwner;
  return { owner, updates, last: (): ChatUpdateEvent | undefined => updates.at(-1) };
}

const texts = (timeline: ChatTimeline): string[] =>
  timeline.turns.flatMap((turn) => turn.items.flatMap((item) => (item.type === "user" ? [item.value.text] : item.type === "agentText" ? [item.value.markdown] : [])));

const oldTurns = ["Say hi back, nothing else.", "Hi!"];

/** Shown as usual with the conversation from before. */
const showsOld = (update: ChatUpdateEvent | undefined): boolean =>
  update !== undefined && update.state.status === "live" && update.cleared === undefined && texts(update.timeline).join("|") === oldTurns.join("|");
/** Shown live with no turn and no cleared line: the page draws "No messages yet." (ChatView). */
const showsEmpty = (update: ChatUpdateEvent | undefined): boolean =>
  update !== undefined && update.state.status === "live" && update.cleared === undefined && update.timeline.turns.length === 0;

async function openedLive(service: ChatService, id: number) {
  const window = windowOf(id);
  service.open(window.owner, "mac", "g");
  expect(await eventually(() => window.last()?.state.status === "live" && (window.last()!.cleared !== undefined || texts(window.last()!.timeline).length === 2))).toBe(true);
  return window;
}

// MARK: - the Codex send of /clear

function codexPane(terminal: () => string): TopologyPaneInfo {
  return { paneID: "w1:p1", terminalID: terminal(), workspaceID: "w1", tabID: "w1:t1", focused: false, agentStatus: "idle", revision: 1n as never, agent: "codex" };
}

function codexAgent(terminal: () => string): AgentInfo {
  return { paneID: "w1:p1", agent: "codex", terminalID: terminal(), agentSession: { source: "herdr:codex", agent: "codex", kind: "id", value: codexOld } };
}

const bindCodex: SendBinding = { terminalID: "t1", isAgent: true, kind: "codex", session: codexOld, run: { connection: 1, arrival: 1 } };

/**
 * A Codex pane's Send site: the read for the command line gives `before`, each read after the Return `after(n)` (n from
 * 1). The clock moves `step` ms on each read after the Return, so the 10 s bound ends in a few reads.
 */
function codexSite(before: string, after: (read: number) => string, step = 2_500) {
  const log: unknown[][] = [];
  const answers: { answer: AgyCommandAnswer; word: unknown }[] = [];
  let cleared = 0;
  const clearedAt: number[] = [];
  let reads = 0;
  let heard!: () => void;
  const answered = new Promise<void>((resolve) => {
    heard = resolve;
  });
  const realNow = Date.now.bind(Date);
  let skew = 0;
  const clock = vi.spyOn(Date, "now").mockImplementation(() => realNow() + skew);
  const site: SendSite = {
    writer: {
      prompt: async (paneID: string, text: string) => void log.push(["prompt", paneID, text]),
      sendInput: async (paneID: string, text: string, keys: readonly string[]) => void log.push(["input", paneID, text, keys]),
      sendText: async (paneID: string, text: string) => void log.push(["text", paneID, text]),
      agentKeys: async (paneID: string, keys: readonly string[]) => void log.push(["agentKeys", paneID, keys]),
    },
    fresh: async () => {
      log.push(["fresh"]);
      return true;
    },
    pane: () => codexPane(() => "t1"),
    agent: () => codexAgent(() => "t1"),
    run: () => ({ connection: 1, arrival: 1 }),
    commandRead: async () => {
      log.push(["read"]);
      reads += 1;
      if (reads === 1) return before;
      skew += step;
      return after(reads - 1);
    },
    commandAnswer: (answer, word) => {
      answers.push({ answer, word });
      heard();
    },
    agyCleared: () => {
      cleared += 1;
      clearedAt.push(reads - 1);
    },
  };
  return {
    site,
    log,
    answers,
    cleared: () => cleared,
    clearedAt: () => clearedAt,
    reads: () => reads,
    done: async () => {
      await answered;
      clock.mockRestore();
    },
  };
}

const writes = (log: readonly unknown[][]): unknown[][] => log.filter((entry) => entry[0] !== "read");

// MARK: - Codex: what Chat shows

/** Shown cleared: live, no turn, the cleared Codex session named. */
const showsCleared = (update: ChatUpdateEvent | undefined): boolean =>
  update !== undefined && update.state.status === "live" && update.timeline.turns.length === 0 && update.cleared === codexOld;

describe("Codex: /clear accepted from Chat's box, the snapshot naming the conversation from before", () => {
  it("the send: the same requests as for any command line; the first read after the Return that shows the cleared start screen tells the clear once", async () => {
    const run = codexSite(codexBefore, () => codexCleared);
    await sendBound(run.site, "w1:p1", "/clear", bindCodex);
    await run.done();
    expect(writes(run.log)).toEqual([["fresh"], ["text", "w1:p1", "/clear"], ["fresh"], ["agentKeys", "w1:p1", ["Enter"]]]);
    expect(run.log.findIndex((entry) => entry[0] === "read")).toBeLessThan(run.log.findIndex((entry) => entry[0] === "text"));
    // Once the cleared start screen shows for /clear, polling stops immediately (no 40-RPC wait to the deadline).
    expect(run.reads() - 1).toBe(1);
    expect(run.answers).toEqual([{ answer: { kind: "none" }, word: "notFound" }]);
    // Told once, at the first read after the Return (before: never told).
    expect(run.cleared()).toBe(1);
    expect(run.clearedAt()).toEqual([1]);
  });

  it("a cleared screen only on a later read (the CLI draws it after the first read) tells it then", async () => {
    const run = codexSite(codexBefore, (read) => (read < 3 ? codexBefore : codexCleared));
    await sendBound(run.site, "w1:p1", "/clear", bindCodex);
    await run.done();
    expect(run.clearedAt()).toEqual([3]);
  });

  it("right after, after leaving and coming back, and in a second window: the cleared line and no turn from before", async () => {
    const { world, service } = mac("codex");
    try {
      const one = await openedLive(service, 1);
      expect(showsOld(one.last())).toBe(true);
      // The send's read told it (main's paneSend calls this, below); the snapshot names the same id.
      service.cleared("mac", "g", codexOld);
      expect(world.named).toBe(codexOld);
      expect(showsCleared(one.last())).toBe(true);
      service.refresh();
      expect(showsCleared(one.last())).toBe(true);
      service.close(one.owner);
      service.open(one.owner, "mac", "g");
      expect(showsCleared(one.last())).toBe(true);
      await new Promise((resolve) => setTimeout(resolve, 30));
      expect(showsCleared(one.last())).toBe(true);
      const two = windowOf(2);
      service.open(two.owner, "mac", "g");
      expect(await eventually(() => showsCleared(two.last()))).toBe(true);
      expect(two.updates.every((update) => texts(update.timeline).length === 0)).toBe(true);
      // The rows under the line still go with the update (they prove a message sent before the clear).
      expect(texts(one.last()!.feed!)).toEqual(oldTurns);
    } finally {
      service.closeAll();
    }
  });

  it("the first message after it: one bubble kept through the change of id, settled once by the new conversation, which then shows", async () => {
    const key = "mac/g";
    const scopes = (session: string): Map<string, PaneScope> => new Map([[key, { terminalID: "t1", session }]]);
    const kinds = new Map([[key, "codex"]]);
    const store = new PendingMessages();
    store.reconcile(scopes(codexOld), () => true, kinds);
    // Chat shows the conversation cleared (main's update says so).
    store.observe(key, emptyTimeline(), true, true, codexOld);
    const id = store.add(key, "Start the new one.", Date.UTC(2026, 11, 1, 9, 0, 30), { terminalID: "t1", session: codexOld }, false, "codex");
    store.delivered(id);
    expect(store.item(id)?.opens).toBe(codexOld);
    // Codex starts a new session file for it; the snapshot names its id: the bubble stays, now the new session's.
    store.reconcile(scopes(codexNew), () => true, kinds);
    expect(store.forPane(key).map((item) => [item.text, item.state, item.scope?.session, item.opens])).toEqual([["Start the new one.", "sent", codexNew, undefined]]);
    expect(store.droppedFor(key)).toBe(0);
    // Before its row: one bubble; its row lands: settled, once.
    const next = codexTimeline(codexLines(codexNew, [["Start the new one.", "Started."]], 30));
    expect(placePending(store.forPane(key), emptyTimeline()).waiting.map((item) => item.text)).toEqual(["Start the new one."]);
    store.observe(key, next, true, true);
    expect(store.forPane(key)).toEqual([]);
    expect(store.wasSettled(id)).toBe(true);
    expect(store.droppedFor(key)).toBe(0);
    expect(placePending(store.forPane(key), next).waiting).toEqual([]);
    expect(texts(next).filter((one) => one === "Start the new one.")).toHaveLength(1);

    const { reader, world, service } = mac("codex");
    try {
      const one = await openedLive(service, 1);
      service.cleared("mac", "g", codexOld);
      expect(showsCleared(one.last())).toBe(true);
      reader.put(codexPath(codexNew), text(codexLines(codexNew, [["Start the new one.", "Started."]], 30)), null);
      world.named = codexNew;
      service.refresh();
      expect(one.last()?.cleared).toBeUndefined();
      expect(await eventually(() => texts(one.last()?.timeline ?? emptyTimeline()).join("|") === "Start the new one.|Started.")).toBe(true);
      expect(one.last()?.cleared).toBeUndefined();
    } finally {
      service.closeAll();
    }
  });

  it("a message sent before the clear keeps today's rule: dropped with the previous session line at the change of id", () => {
    const key = "mac/g";
    const kinds = new Map([[key, "codex"]]);
    const store = new PendingMessages();
    store.reconcile(new Map([[key, { terminalID: "t1", session: codexOld }]]), () => true, kinds);
    store.observe(key, emptyTimeline(), true, true);
    const id = store.add(key, "An older message.", 1_000_000, { terminalID: "t1", session: codexOld }, false, "codex");
    store.delivered(id);
    store.observe(key, emptyTimeline(), true, true, codexOld);
    expect(store.item(id)?.opens).toBeUndefined();
    store.reconcile(new Map([[key, { terminalID: "t1", session: codexNew }]]), () => true, kinds);
    expect(store.forPane(key)).toEqual([]);
    expect(store.droppedFor(key)).toBe(1);
    expect(droppedText(store.droppedFor(key))).toBe("A message sent to the agent's previous session is no longer shown here.");
  });

  for (const [why, scope, kind] of [
    ["another program's conversation in the same terminal (Claude Code)", { terminalID: "t1", session: claudeNew }, "claude"],
    ["another terminal", { terminalID: "t2", session: codexNew }, "codex"],
    ["the agent kind not known", { terminalID: "t1", session: codexNew }, null],
  ] as const) {
    it(`a message sent while cleared is never adopted by ${why}`, () => {
      const key = "mac/g";
      const store = new PendingMessages();
      store.reconcile(new Map([[key, { terminalID: "t1", session: codexOld }]]), () => true, new Map([[key, "codex"]]));
      store.observe(key, emptyTimeline(), true, true, codexOld);
      const id = store.add(key, "Start the new one.", 1_000_000, { terminalID: "t1", session: codexOld }, false, "codex");
      store.delivered(id);
      store.reconcile(new Map([[key, scope]]), () => true, kind === null ? undefined : new Map([[key, kind]]));
      expect(store.forPane(key).some((item) => item.scope?.session === scope.session)).toBe(false);
    });
  }

  it("ends when the snapshot names another session, the run changes or the pane goes; a snapshot naming none changes nothing", async () => {
    const { world, service } = mac("codex");
    try {
      const one = await openedLive(service, 1);
      service.cleared("mac", "g", codexOld);
      world.named = null;
      service.refresh();
      world.named = codexOld;
      service.refresh();
      expect(await eventually(() => showsCleared(one.last()))).toBe(true);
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
});

// MARK: - Codex: what starts nothing

describe("a /clear to a Codex pane starts nothing unless the read after its Return shows the cleared start screen", () => {
  it("the shared screens read as they say (both apps read this file)", () => {
    expect(shared.screens.length).toBeGreaterThan(15);
    for (const screen of shared.screens) expect(codexClearedScreen(screen.text), `${screen.name}: ${screen.why}`).toBe(screen.cleared);
    // Another CLI's cleared screen is not Codex's, nor Codex's Antigravity's.
    expect(codexClearedScreen(agyEvidence)).toBe(false);
    expect(agyClearedScreen(codexCleared)).toBe(false);
  });

  for (const screen of shared.screens.filter((one) => !one.cleared)) {
    it(`the screen after the Return shows ${screen.why}`, async () => {
      const run = codexSite(codexBefore, () => screen.text);
      await sendBound(run.site, "w1:p1", "/clear", bindCodex);
      await run.done();
      expect(run.cleared()).toBe(0);
    });
  }

  for (const screen of shared.screens.filter((one) => one.cleared)) {
    it(`the screen after the Return shows ${screen.why}: told once, at the first read`, async () => {
      const run = codexSite(codexBefore, () => screen.text);
      await sendBound(run.site, "w1:p1", "/clear", bindCodex);
      await run.done();
      expect(run.cleared()).toBe(1);
      expect(run.clearedAt()).toEqual([1]);
    });
  }

  for (const line of ["/status", "/model", "/clear now", "/clear all"]) {
    it(`another command line, the start screen after its Return (a pane that never had a conversation): ${line}`, async () => {
      const run = codexSite(codexBefore, () => codexCleared);
      await sendBound(run.site, "w1:p1", line, bindCodex);
      await run.done();
      expect(run.cleared()).toBe(0);
    });
  }

  it("whitespace around /clear aside, it is /clear", async () => {
    const run = codexSite(codexBefore, () => codexCleared);
    await sendBound(run.site, "w1:p1", "  /clear  ", bindCodex);
    await run.done();
    expect(run.cleared()).toBe(1);
  });

  it("the read fails every time, lands past its bound, or the pane changed: nothing told", async () => {
    let told = 0;
    const cleared = (): void => {
      told += 1;
    };
    // Fails.
    expect(await readCodexCommandAnswer({ command: "/clear", beforeScreen: codexBefore, read: () => Promise.reject(new Error("unread")), check: () => null, wait: async () => undefined, now: steps(2_500), cleared })).toEqual({ kind: "none" });
    // Late: the clock passes the bound while the read is out.
    let clock = 0;
    await readCodexCommandAnswer({
      command: "/clear",
      beforeScreen: codexBefore,
      read: async () => {
        clock += commandAnswerDeadlineMs + 1;
        return codexCleared;
      },
      check: () => null,
      wait: async () => undefined,
      now: () => clock,
      cleared,
    });
    // The pane changed by the check after the read.
    let checks = 0;
    await readCodexCommandAnswer({ command: "/clear", beforeScreen: codexBefore, read: async () => codexCleared, check: () => (checks++ === 0 ? null : "pane changed"), wait: async () => undefined, now: steps(2_500), cleared });
    expect(told).toBe(0);
    // No read from before the line: /clear does not need beforeScreen and still tells cleared once!
    let readsNoBefore = 0;
    await readCodexCommandAnswer({
      command: "/clear",
      beforeScreen: null,
      read: async () => {
        readsNoBefore += 1;
        return codexCleared;
      },
      check: () => null,
      wait: async () => undefined,
      cleared,
    });
    expect(readsNoBefore).toBe(1);
    expect(told).toBe(1);
  });

  it("a failure telling it never escapes: stops immediately on cleared screen with no extra reads", async () => {
    let reads = 0;
    let clock = 0;
    const answer = await readCodexCommandAnswer({
      command: "/clear",
      beforeScreen: codexBefore,
      read: async () => {
        reads += 1;
        return codexCleared;
      },
      check: () => null,
      wait: async () => {
        clock += 2_500;
      },
      now: () => clock,
      cleared: () => {
        throw new Error("a window went away");
      },
    });
    expect(answer).toEqual({ kind: "none" });
    expect(reads).toBe(1);
  });

  it("a send while the read after the Return runs: the same requests and bytes as before; the read ends, telling nothing after it", async () => {
    let release!: () => void;
    const held = new Promise<void>((resolve) => {
      release = resolve;
    });
    let afterReads = 0;
    const run = codexSite(codexBefore, () => {
      afterReads += 1;
      return codexCleared;
    });
    // The first read after the Return is held until the next send went.
    const read = run.site.commandRead!;
    let first = true;
    run.site.commandRead = async (canStart, lines) => {
      if (run.reads() >= 1 && first) {
        first = false;
        await held;
      }
      return read.call(run.site, canStart, lines);
    };
    await sendBound(run.site, "w1:p1", "/clear", bindCodex);
    const before = run.log.length;
    await sendBound(run.site, "w1:p1", "Start the new one.", bindCodex);
    // An ordinary message to Codex: agent.prompt, no read, as before.
    expect(run.log.slice(before)).toEqual([["fresh"], ["prompt", "w1:p1", "Start the new one."]]);
    release();
    await run.done();
    expect(run.answers).toEqual([{ answer: { kind: "none" }, word: "untold" }]);
    expect(run.cleared()).toBe(0);
    expect(afterReads).toBeLessThanOrEqual(1);
  });
});

// MARK: - Claude Code: what Chat shows

describe("Claude Code: /clear accepted from Chat's box, the snapshot naming a new id within a second", () => {
  it("once a snapshot names the new id: the new transcript's command rows draw no turn; Chat shows it live and empty", async () => {
    const { reader, world, service } = mac("claude");
    try {
      const one = await openedLive(service, 1);
      expect(showsOld(one.last())).toBe(true);
      reader.put(claudePath(claudeNew), text(claudeClearedRows(claudeNew, 20)), null);
      // Until a snapshot names it, Chat follows the id it has.
      expect(showsOld(one.last())).toBe(true);
      const seen = one.updates.length;
      world.named = claudeNew;
      service.refresh();
      expect(await eventually(() => showsEmpty(one.last()))).toBe(true);
      // Never the old turns once the new id is named: what each update after it showed.
      const after = one.updates.slice(seen);
      expect(after.every((update) => texts(update.timeline).length === 0)).toBe(true);
      // Loading first (the page draws "Reading the transcript…"), then live with no turn ("No messages yet.").
      expect(after[0]?.state.status).toBe("loading");
      expect(after.slice(1).every((update) => update.state.status === "live")).toBe(true);
    } finally {
      service.closeAll();
    }
  });

  it("after leaving and coming back, and in a second window: live and empty", async () => {
    const { reader, world, service } = mac("claude");
    try {
      const one = await openedLive(service, 1);
      reader.put(claudePath(claudeNew), text(claudeClearedRows(claudeNew, 20)), null);
      world.named = claudeNew;
      service.refresh();
      expect(await eventually(() => showsEmpty(one.last()))).toBe(true);
      service.close(one.owner);
      service.open(one.owner, "mac", "g");
      expect(await eventually(() => showsEmpty(one.last()))).toBe(true);
      const two = windowOf(2);
      service.open(two.owner, "mac", "g");
      expect(await eventually(() => showsEmpty(two.last()))).toBe(true);
    } finally {
      service.closeAll();
    }
  });

  it("the first message after it, bound to the new id: one bubble, settled once by its row in the new conversation", () => {
    const key = "mac/g";
    const kinds = new Map([[key, "claude"]]);
    const store = new PendingMessages();
    store.reconcile(new Map([[key, { terminalID: "t1", session: claudeOld }]]), () => true, kinds);
    store.reconcile(new Map([[key, { terminalID: "t1", session: claudeNew }]]), () => true, kinds);
    const empty = claudeTimeline(claudeClearedRows(claudeNew, 20));
    expect(empty.turns).toEqual([]);
    store.observe(key, empty, true, true);
    const id = store.add(key, "Start the new one.", Date.parse(stamp(25)), { terminalID: "t1", session: claudeNew }, false, "claude");
    store.delivered(id);
    expect(store.forPane(key).map((item) => item.text)).toEqual(["Start the new one."]);
    const next = claudeTimeline([...claudeClearedRows(claudeNew, 20), user("Start the new one.", "u9", 26, { sessionId: claudeNew }), reply("Started.", "a9", 27, true)]);
    store.observe(key, next, true, true);
    expect(store.forPane(key)).toEqual([]);
    expect(store.wasSettled(id)).toBe(true);
    expect(store.droppedFor(key)).toBe(0);
    expect(texts(next)).toEqual(["Start the new one.", "Started."]);
  });

  it("the first message sent while the snapshot still named the old id: dropped once the new id is named, as for any message", () => {
    const key = "mac/g";
    const kinds = new Map([[key, "claude"]]);
    const store = new PendingMessages();
    store.reconcile(new Map([[key, { terminalID: "t1", session: claudeOld }]]), () => true, kinds);
    store.observe(key, claudeTimeline([user("Say hi back, nothing else.", "u1", 1, { sessionId: claudeOld }), reply("Hi!", "a1", 2, true)]), true, true);
    const id = store.add(key, "Start the new one.", Date.parse(stamp(25)), { terminalID: "t1", session: claudeOld }, false, "claude");
    store.delivered(id);
    store.reconcile(new Map([[key, { terminalID: "t1", session: claudeNew }]]), () => true, kinds);
    expect(store.forPane(key)).toEqual([]);
    expect(store.droppedFor(key)).toBe(1);
  });
});

// MARK: - the command's chip

describe("the /clear chip", () => {
  it("Codex: Command sent, its answer read finds none, Show the terminal, under the conversation from before, until its 30 s", () => {
    let now = 1_000_000;
    const rows = new CommandRows(() => now);
    const key = "mac/g";
    rows.openChat(key);
    rows.observeSession(key, codexOld);
    const id = rows.add(key, "/clear", now);
    rows.sent(key, id, undefined, "cmd-1", now);
    expect(rows.forPane(key).map((row) => row.state)).toEqual(["sent"]);
    now += 10_000;
    rows.applyAnswer(key, "cmd-1", { kind: "none" });
    const [row] = rows.forPane(key);
    expect(row !== undefined && commandShowsTerminal(row, "codex")).toBe(true);
    // The same session named all along: nothing retires it before its time.
    rows.observeSession(key, codexOld);
    rows.observeTimeline(key, { turns: [] });
    expect(unansweredCommands(rows.forPane(key), { turns: [] }, now)).toHaveLength(1);
    now = 1_000_000 + commandQuietMs - 1;
    expect(rows.forPane(key)).toHaveLength(1);
    now = 1_000_000 + commandQuietMs + 1;
    expect(rows.forPane(key)).toHaveLength(0);
  });

  it("Codex: once Chat shows the conversation cleared, the /clear chip goes (sent then or after); other chips stay", () => {
    let now = 1_000_000;
    const rows = new CommandRows(() => now);
    const key = "mac/g";
    rows.openChat(key);
    rows.observeSession(key, codexOld);
    const status = rows.add(key, "/status", now);
    rows.sent(key, status, undefined, "cmd-0", now);
    const id = rows.add(key, " /clear ", now);
    // The line shows while the chip is still on its way: it stays until it is sent.
    rows.observeCleared(key, codexOld);
    expect(rows.forPane(key).map((row) => row.text)).toEqual(["/status", "/clear"]);
    rows.sent(key, id, undefined, "cmd-1", now);
    // The next command accepted retires the one before, as always.
    expect(rows.forPane(key).map((row) => row.text)).toEqual(["/clear"]);
    rows.observeCleared(key, null);
    expect(rows.forPane(key)).toHaveLength(1);
    rows.observeCleared(key, codexOld);
    expect(rows.forPane(key)).toEqual([]);
    // Its answer read ends later and finds no chip.
    now += 10_000;
    expect(rows.applyAnswer(key, "cmd-1", { kind: "none" })).toBe(false);
    expect(rows.forPane(key)).toEqual([]);
    // Another command's chip under the line is not touched.
    const other = rows.add(key, "/status", now);
    rows.sent(key, other, undefined, "cmd-2", now);
    rows.observeCleared(key, codexOld);
    expect(rows.forPane(key).map((row) => row.text)).toEqual(["/status"]);
  });

  it("Claude Code: Command sent, no answer read; it goes once the pane's session is the new id", () => {
    let now = 1_000_000;
    const rows = new CommandRows(() => now);
    const key = "mac/g";
    rows.openChat(key);
    rows.observeSession(key, claudeOld);
    const id = rows.add(key, "/clear", now);
    rows.sent(key, id, undefined, undefined, now);
    const [row] = rows.forPane(key);
    expect(row !== undefined && commandShowsTerminal(row, "claude")).toBe(false);
    now += 1_000;
    rows.observeSession(key, claudeNew);
    expect(rows.forPane(key)).toEqual([]);
  });
});

// MARK: - main's Send of /clear to a Codex pane

describe("main's Send of /clear to a Codex pane", () => {
  it("tells Chat the session its binding named, for its machine and pane, once the screen after the Return shows the cleared start screen", async () => {
    registered.handles.clear();
    const { registerIpc } = await import("../src/main/ipc");
    const { APP_ORIGIN } = await import("../src/main/protocol");
    const { IPC } = await import("../src/shared/ipc-contract");
    const told: unknown[][] = [];
    let terminal = "t1";
    let reads = 0;
    const backend = {
      prompt: async () => undefined,
      sendInput: async () => undefined,
      sendText: async () => undefined,
      agentKeys: async () => undefined,
      promptIO: () => ({
        paneRead: async () => {
          reads += 1;
          // The pane moves on after a few reads after the Return: the answer read ends at its next check.
          if (reads >= 4) terminal = "t9";
          return reads === 1 ? codexBefore : codexCleared;
        },
        paneSendKeys: async () => undefined,
      }),
    };
    const answers: unknown[] = [];
    registerIpc({
      info: { version: "0", platform: "darwin" },
      hosts: {
        list: () => [],
        refreshAll: async () => undefined,
        refresh: async () => undefined,
        fresh: async () => true,
        backend: () => backend,
        pane: () => ({ paneID: "p1", terminalID: terminal, agent: "codex", agentStatus: "idle" }),
        agent: () => ({ paneID: "p1", terminalID: terminal, agent: "codex", agentStatus: "idle", agentSession: { source: "herdr:codex", kind: "id", value: codexOld } }),
        run: () => ({ connection: 1, arrival: 1 }),
      },
      prompts: { sendRead: async () => codexBefore },
      pickSettleMs: 0,
      chat: {
        cleared: (...args: unknown[]) => void told.push(args),
      },
      terminals: {},
    } as never);
    const event = {
      senderFrame: { url: `${APP_ORIGIN}/index.html` },
      sender: { isDestroyed: () => false, send: (channel: string, payload: unknown) => void (channel === IPC.paneCommandAnswer && answers.push(payload)) },
    };
    const binding: SendBinding = { terminalID: "t1", isAgent: true, kind: "codex", session: codexOld, run: { connection: 1, arrival: 1 } };
    const receipt = (await registered.handles.get(IPC.paneSend)!(event, "h1", "p1", "/clear", binding)) as SendReceipt;
    expect(receipt.commandAnswerId).toBeDefined();
    expect(await eventually(() => answers.length > 0, 5_000)).toBe(true);
    // Told once, for its machine and pane, with the session the binding named.
    expect(told).toEqual([["h1", "p1", codexOld]]);
  });
});

// MARK: - helpers

/** The whole file through the parser and builder the feed uses. */
function claudeTimeline(lines: readonly string[]): ChatTimeline {
  return whole(text(lines), "claude");
}

function codexTimeline(lines: readonly string[]): ChatTimeline {
  return whole(text(lines), "codex");
}

/** A clock that moves `ms` each time it is read after the first. */
function steps(ms: number): () => number {
  let at = -ms;
  return () => (at += ms);
}

function emptyTimeline(): ChatTimeline {
  return { turns: [], title: null, earlier: "none", newerWaiting: false };
}
