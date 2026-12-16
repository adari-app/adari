import { readFileSync } from "node:fs";

import { afterEach, describe, expect, it, vi } from "vitest";

import { HerdrClient } from "../src/main/herdr/client";
import { LiveReads, paneReadKey } from "../src/main/chat/live-reads";
import { PromptService, realPromptClock } from "../src/main/prompt/prompts";
import { StartScreenService, realStartScreenClock } from "../src/main/start-screens";
import { CommandRows, commandShowsTerminal, sendCommandRow } from "../src/renderer/chat/command-rows";
import { ComposerDrafts, sendDraft } from "../src/renderer/components/composer-drafts";
import { PaneReadGate } from "../src/shared/chat/live-reader";
import { IPC, type CommandAnswerEvent, type SendReceipt } from "../src/shared/ipc-contract";

const handlers = vi.hoisted(() => new Map<string, (...args: unknown[]) => unknown>());
vi.mock("electron", () => ({
  ipcMain: {
    handle: (channel: string, listener: (...args: unknown[]) => unknown) => handlers.set(channel, listener),
    on: () => undefined,
  },
}));

const { registerIpc } = await import("../src/main/ipc");
const { APP_ORIGIN } = await import("../src/main/protocol");

const hostId = "sample";
const paneId = "w1:p1";
const key = `${hostId}/${paneId}`;
const rule = "─".repeat(80);
const agyFooter = " ".repeat(50) + "auto · Sample Model · medium";
const agyIdle = [rule, ">", rule, agyFooter].join("\n");
const agyView = [
  rule, ">", rule, "└ Context Usage", "  Sample answer",
  "  ↑/↓ Scroll · pgup/pgdown Page · ctrl+end Bottom · ctrl+home Top · esc Close", agyFooter,
].join("\n");
const codexIdle = "› Ask Codex to do anything";
const codexOutput = "/status\n\n  Model: Sample Model\n\n" + codexIdle;
const hookReview = [
  "  Hooks need review", "  1 hook is new or changed.", "  Hooks can run outside the sandbox after you trust them.",
  "", "› 1. Review hooks", "  2. Trust all and continue", "  3. Continue without trusting (hooks won't run)",
  "", "  enter confirm · esc skip",
].join("\n");

type Kind = "claude" | "codex" | "agy";
type Request = { readonly id: string; readonly method: string; readonly params: { readonly text?: string; readonly keys?: string[] } };
type PaneState = { terminalID: string; status: string; session: string | null; arrival: number };
type LinkOptions = {
  events?: boolean;
  session?: boolean;
  offset?: number;
  readyAtRead?: number;
  delay?: (request: number) => number | undefined;
  before?: string;
  after?: string;
  screenAtRead?: (read: number) => string | undefined;
  atReply?: (request: Request, state: PaneState, readCount: number) => void;
};

function link(kind: Kind, options: LinkOptions = {}) {
  vi.useFakeTimers();
  vi.setSystemTime(0);
  handlers.clear();
  const requests: [string, number][] = [];
  const input: unknown[] = [];
  const landed: { text?: number; enter?: number; escape?: number; box?: number } = {};
  let screenReads = 0;
  let readsAfterReturn = 0;
  const session = options.session === false ? null : "s1";
  const state: PaneState = { terminalID: "t1", status: "idle", session, arrival: 1 };
  const before = options.before ?? (kind === "agy" ? agyIdle : codexIdle);
  const client = new HerdrClient({
    roundTrip: async (line) => {
      const { id, method, params } = JSON.parse(line) as Request;
      requests.push([params.keys === undefined ? method : `${method} ${params.keys.join(" ")}`, Date.now()]);
      // Model the write landing at the end of this fake's request latency, when the fake also acknowledges it.
      const ms = options.delay?.(requests.length) ?? ((requests.length + (options.offset ?? 0)) % 8 === 0 ? 2_000 : 300);
      const readCount = method === "pane.read" ? ++screenReads : screenReads;
      await new Promise((resolve) => setTimeout(resolve, ms));
      options.atReply?.({ id, method, params }, state, readCount);
      if (method === "pane.send_text" || method === "agent.prompt") {
        input.push(params.text);
        landed.text = Date.now();
        if (method === "agent.prompt") landed.enter = Date.now();
      }
      if (params.keys !== undefined) input.push(params.keys);
      if (method === "agent.send_keys" && params.keys?.[0] === "Enter") landed.enter = Date.now();
      if (method === "agent.send_keys" && params.keys?.[0] === "Escape") landed.escape = Date.now();
      if (method === "pane.read") {
        let text = before;
        if (landed.enter !== undefined && landed.escape === undefined && ++readsAfterReturn >= (options.readyAtRead ?? 1)) {
          text = options.after ?? (kind === "agy" ? agyView : codexOutput);
        }
        return JSON.stringify({ id, result: { read: { text: options.screenAtRead?.(readCount) ?? text } } });
      }
      const snapshot = { version: "0", protocol: 22, workspaces: [], tabs: [], panes: [], agents: [] };
      return JSON.stringify({ id, result: method === "session.snapshot" ? { snapshot } : null });
    },
    close: () => undefined,
  });
  const backend = {
    prompt: client.prompt.bind(client),
    sendInput: client.sendInput.bind(client),
    sendText: client.sendText.bind(client),
    agentKeys: client.agentSendKeys.bind(client),
    paneText: client.paneText.bind(client),
    promptIO: () => ({ paneRead: client.paneRead.bind(client) }),
  };
  const snapshot = async (): Promise<boolean> => {
    await client.sessionTopology();
    return true;
  };
  const hosts = {
    fresh: snapshot,
    current: options.events === true ? async () => true : snapshot,
    refresh: snapshot,
    eventsLive: () => options.events === true,
    backend: () => backend,
    connection: () => 1,
    connectionIdentity: () => ({ incarnation: 1, epoch: 1 }),
    pane: () => ({ paneID: paneId, terminalID: state.terminalID, agent: kind, agentStatus: state.status }),
    agent: () => ({ agent: kind, agentStatus: state.status, agentSession: state.session === null ? undefined : { agent: kind, kind: "id", value: state.session } }),
    run: () => ({ connection: 1, arrival: state.arrival }),
  };
  const gate = new PaneReadGate();
  const startScreens = new StartScreenService(hosts as never, realStartScreenClock, gate);
  registerIpc({
    hosts,
    chat: {},
    terminals: {},
    cursorReads: { gate, noteScreen: () => undefined },
    prompts: new PromptService(hosts as never, () => undefined, realPromptClock, gate),
    startScreens,
  } as never);
  const rows = new CommandRows();
  rows.openChat(key);
  const answers: CommandAnswerEvent["answer"][] = [];
  const event = {
    senderFrame: { url: `${APP_ORIGIN}/index.html` },
    sender: {
      isDestroyed: () => false,
      send: (channel: string, message: CommandAnswerEvent) => {
        if (channel !== IPC.paneCommandAnswer) return;
        answers.push(message.answer);
        rows.applyAnswer(key, message.answerId, message.answer);
      },
    },
  };
  const send = handlers.get(IPC.paneSend)!;
  const drafts = new ComposerDrafts();
  drafts.subscribe(() => {
    if (!drafts.get(key).sending && landed.box === undefined) landed.box = Date.now();
  });
  function submit(text: string) {
    drafts.edit(key, text);
    delete landed.box;
    const invoke = (h: string, p: string, t: string): Promise<SendReceipt> => send(event, h, p, t, {
      terminalID: "t1", kind, isAgent: true, session, run: { connection: 1, arrival: 1 },
    }) as Promise<SendReceipt>;
    expect(sendDraft(
      drafts,
      text.startsWith("/") ? (h, p, t) => sendCommandRow(invoke, h, p, t, rows) : async (h, p, t) => void await invoke(h, p, t),
      hostId,
      paneId,
    )).toBe(true);
    expect(drafts.get(key)).toMatchObject({ text: "", sending: true });
  }
  return { submit, requests, landed, drafts, rows, answers, input, gate, hosts, startScreens };
}

afterEach(() => vi.useRealTimers());

describe("sending from Chat on a slow link", () => {
  it.each([
    ["claude", "sample message", ["pane.read", "session.snapshot", "agent.prompt", "session.snapshot"], [900, 900, 900]],
    ["claude", "/context", ["session.snapshot", "pane.send_text", "session.snapshot", "agent.send_keys Enter", "session.snapshot"], [600, 1200, 1200]],
    ["codex", "sample message", ["session.snapshot", "agent.prompt", "session.snapshot"], [600, 600, 600]],
    ["codex", "/status", ["pane.read", "session.snapshot", "pane.send_text", "session.snapshot", "agent.send_keys Enter", "pane.read", "session.snapshot"], [600, 1200, 1200]],
    ["agy", "sample message", ["session.snapshot", "pane.read", "session.snapshot", "agent.prompt", "session.snapshot"], [1200, 1200, 1200]],
    ["agy", "/context", ["session.snapshot", "pane.read", "pane.send_text", "session.snapshot", "agent.send_keys Enter", "pane.read", "session.snapshot", "agent.send_keys Escape", "pane.read"], [900, 1500, 1500]],
  ] as const)("%s sends %s with ordered wire requests and frees the composer at the acknowledgement", async (kind, text, methods, times) => {
    const test = link(kind);
    test.submit(text);
    await vi.runAllTimersAsync();
    expect(test.drafts.get(key).error).toBeNull();
    expect(test.requests.map(([method]) => method)).toEqual(methods);
    const { text: typed, enter, box } = test.landed;
    expect([typed, enter, box]).toEqual(times);
    if (kind === "codex" && text === "/status") expect(test.requests.slice(0, 2)).toEqual([["pane.read", 0], ["session.snapshot", 0]]);
  });

  it.each([
    ["claude", "sample message", 300],
    ["codex", "sample message", 300],
    ["agy", "sample message", 600],
    ["claude", "/context", 600],
    ["codex", "/status", 900],
    ["agy", "/context", 900],
  ] as const)("%s sends %s with a current event snapshot and no topology request", async (kind, text, freeAt) => {
    const test = link(kind, { events: true });
    test.submit(text);
    await vi.runAllTimersAsync();
    expect(test.requests.some(([method]) => method === "session.snapshot")).toBe(false);
    expect(test.landed.box).toBe(freeAt);
  });

  it("reads a sessionless Codex pane for the start screen even for an ordinary message", async () => {
    const test = link("codex", { session: false, events: true });
    test.submit("sample message");
    await vi.runAllTimersAsync();
    expect(test.requests).toEqual([["pane.read", 0], ["agent.prompt", 300]]);
    expect(test.landed).toEqual({ text: 600, enter: 600, box: 600 });
  });

  it("reuses the sessionless Codex command's guarded screen as its baseline", async () => {
    const test = link("codex", { session: false, events: true });
    test.submit("/status");
    await vi.runAllTimersAsync();
    expect(test.requests).toEqual([["pane.read", 0], ["pane.send_text", 300], ["agent.send_keys Enter", 600], ["pane.read", 900]]);
    expect(test.landed).toEqual({ text: 600, enter: 900, box: 900 });
    expect(test.input).toEqual(["/status", ["Enter"]]);
    expect(test.rows.forPane(key)[0]?.answer).toEqual({ kind: "inline", text: "  Model: Sample Model" });
  });

  it("shows the Codex answer that lands 4.2 seconds after Return", async () => {
    const test = link("codex", { readyAtRead: 5 });
    test.submit("/status");
    await vi.runAllTimersAsync();
    expect(test.landed).toEqual({ text: 600, enter: 1200, box: 1200 });
    expect(test.rows.forPane(key)[0]?.answer).toEqual({ kind: "inline", text: "  Model: Sample Model" });
    expect(commandShowsTerminal(test.rows.forPane(key)[0]!, "codex")).toBe(false);
  });

  it("stops waiting for a late Codex baseline at three seconds; settled before the Return, it still counts", async () => {
    const test = link("codex", { delay: (request) => request === 1 ? 3_500 : undefined });
    test.submit("/status");
    await vi.runAllTimersAsync();
    expect(test.landed).toEqual({ text: 3300, enter: 3900, box: 3900 });
    expect(test.requests.filter(([method]) => method === "pane.read")).toHaveLength(2);
    expect(test.input).toEqual(["/status", ["Enter"]]);
    expect(commandShowsTerminal(test.rows.forPane(key)[0]!, "codex")).toBe(false);
  });

  it("confirms the idle view closed after one slow Escape, with the composer already free", async () => {
    const test = link("agy", { events: true, offset: 5, readyAtRead: 7 });
    test.submit("/context");
    await vi.runAllTimersAsync();
    expect(test.landed).toEqual({ text: 600, enter: 2600, box: 2600, escape: 8200 });
    expect(test.requests.slice(-2)).toEqual([["agent.send_keys Escape", 6200], ["pane.read", 8200]]);
    expect(test.input).toEqual(["\u001b[200~/context\u001b[201~", ["Enter"], ["Escape"]]);
    expect(test.answers).toEqual([{ kind: "view", text: expect.stringContaining("Sample answer"), stillOpen: false }]);
    expect(commandShowsTerminal(test.rows.forPane(key)[0]!, "agy")).toBe(false);
  });

  it("leaves a running view open and presses no Escape", async () => {
    const test = link("agy", { events: true, offset: 5, readyAtRead: 8, after: agyView.replace(agyFooter, "esc to cancel" + agyFooter) });
    test.submit("/context");
    await vi.runAllTimersAsync();
    expect(test.input).toEqual(["\u001b[200~/context\u001b[201~", ["Enter"]]);
    expect(test.answers).toEqual([{ kind: "view", text: expect.stringContaining("Sample answer"), stillOpen: true }]);
    expect(commandShowsTerminal(test.rows.forPane(key)[0]!, "agy")).toBe(true);
  });

  it.each([{ kind: "none" }, { kind: "inline", text: "  Sample answer" }] as const)(
    "attaches an early $kind event only after the matching receipt binds its chip", async (answer) => {
      const rows = new CommandRows();
      rows.openChat(key);
      await sendCommandRow(async () => {
        expect(rows.applyAnswer(key, "unrelated", { kind: "inline", text: "A different answer" })).toBe(false);
        expect(rows.applyAnswer(key, "early", answer)).toBe(false);
        return { check: null, commandAnswerId: "early" };
      }, hostId, paneId, "/status", rows);
      expect(rows.forPane(key)[0]?.answer).toEqual(answer);
      expect(commandShowsTerminal(rows.forPane(key)[0]!, "codex")).toBe(answer.kind === "none");
    },
  );

  it.each(["codex", "agy"] as const)("offers the terminal for a sent %s command when no result event comes", async (kind) => {
    const rows = new CommandRows();
    rows.openChat(key);
    await sendCommandRow(async () => ({ check: null, commandAnswerId: "without-result" }), hostId, paneId, "/status", rows);
    expect(commandShowsTerminal(rows.forPane(key)[0]!, kind)).toBe(true);
  });

  it("does not restore a buffered answer after closing and reopening Chat before the receipt", async () => {
    const rows = new CommandRows();
    const epoch = rows.openChat(key);
    await sendCommandRow(async () => {
      rows.applyAnswer(key, "old", { kind: "inline", text: "Old answer" });
      rows.closeChat(key, epoch);
      rows.openChat(key);
      return { check: null, commandAnswerId: "old" };
    }, hostId, paneId, "/status", rows);
    expect(rows.forPane(key)[0]?.answer).toBeUndefined();
    // Chat left the pane while the command was on its way: its chip went with it, and coming back shows none.
    expect(rows.forPane(key)).toEqual([]);
  });

  it("settles at ten seconds even when the first Codex answer read is still pending", async () => {
    const test = link("codex", { events: true, delay: (request) => request === 4 ? 11_000 : undefined });
    test.submit("/status");
    await vi.advanceTimersByTimeAsync(10_899);
    expect(test.landed.box).toBe(900);
    expect(test.answers).toEqual([]);
    await vi.advanceTimersByTimeAsync(1);
    expect(test.answers).toEqual([{ kind: "none" }]);
    await vi.runAllTimersAsync();
    expect(test.answers).toHaveLength(1);
  });

  it("waits for closure confirmation within its own ten seconds and reports an overdue confirmation once", async () => {
    const test = link("agy", { events: true, delay: (request) => request === 6 ? 11_000 : undefined });
    test.submit("/context");
    await vi.advanceTimersByTimeAsync(11_199);
    expect(test.landed).toEqual({ text: 600, enter: 900, box: 900, escape: 1500 });
    expect(test.answers).toEqual([]);
    await vi.advanceTimersByTimeAsync(1);
    expect(test.answers).toEqual([{ kind: "view", text: expect.stringContaining("Sample answer"), stillOpen: true }]);
    await vi.runAllTimersAsync();
    expect(test.requests.map(([method]) => method)).toEqual([
      "pane.read", "pane.send_text", "agent.send_keys Enter", "pane.read", "agent.send_keys Escape", "pane.read",
    ]);
    expect(test.answers).toHaveLength(1);
  });

  it("lets a new Antigravity safety read start while an older display footer is outstanding", async () => {
    const test = link("agy", { events: true, offset: 7 });
    const shown = { owner: { id: 1, isDestroyed: () => false }, hostId, paneId, slot: "" };
    const modes: string[] = [];
    const live = new LiveReads(test.hosts as never, () => [shown] as never, () => undefined, {
      gate: test.gate,
      mode: (_chat, event) => { if (event.agyRow != null) modes.push(event.agyRow.model); },
    });
    live.sync();
    test.submit("sample message");
    await vi.advanceTimersByTimeAsync(900);
    live.noteScreen(hostId, paneId, agyIdle.replace("Sample Model", "New Model"));
    await vi.runAllTimersAsync();
    expect(test.requests).toEqual([["pane.read", 0], ["pane.read", 0], ["agent.prompt", 300]]);
    expect(test.landed.box).toBe(600);
    expect(modes).toEqual(["New Model"]);
  });

  it("does not hold a Codex command baseline behind a display read queued on the shared gate", async () => {
    const test = link("codex", { events: true });
    const gateKey = paneReadKey(hostId, paneId);
    expect(test.gate.begin(gateKey)).toBe(true);
    setTimeout(() => test.gate.end(gateKey), 2_000);
    test.submit("/status");
    await vi.runAllTimersAsync();
    expect(test.requests.slice(0, 2)).toEqual([["pane.read", 0], ["pane.send_text", 300]]);
    expect(test.landed.box).toBe(900);
  });

  it.each([
    ["codex", hookReview, "asking whether to trust"],
    ["agy", readFileSync(new URL("./fixtures/antigravity/command-ask.txt", import.meta.url), "utf8"), "waiting for an answer"],
  ] as const)("keeps %s text out when the last pre-write screen shows a question", async (kind, before, refusal) => {
    const test = link(kind, { before, session: kind !== "codex" });
    test.submit(kind === "codex" ? "/status" : "/context");
    await vi.runAllTimersAsync();
    expect(test.requests).toEqual([["session.snapshot", 0], ["pane.read", 300]]);
    expect(test.input).toEqual([]);
    expect(test.drafts.get(key).error).toContain(refusal);
  });

  it("rechecks an unrecognized Antigravity screen once before refusing without input", async () => {
    const test = link("agy", { before: "A question is waiting", session: true });
    test.submit("/context");
    await vi.runAllTimersAsync();
    expect(test.requests).toEqual([["session.snapshot", 0], ["pane.read", 300], ["pane.read", 850]]);
    expect(test.input).toEqual([]);
    expect(test.drafts.get(key).error).toContain("could not read the agent's screen");
  });

  it("a newer start-screen check that sees a hook review after Codex text still stops Return", async () => {
    const test = link("codex", {
      events: true,
      session: false,
      screenAtRead: (read) => read === 2 ? hookReview : undefined,
      atReply: (request) => {
        if (request.method === "pane.send_text") void test.startScreens.sendGuard(hostId, paneId).read("codex", "t1");
      },
    });
    test.submit("/status");
    await vi.runAllTimersAsync();
    expect(test.requests).toEqual([["pane.read", 0], ["pane.send_text", 300], ["pane.read", 600]]);
    expect(test.input).toEqual(["/status"]);
    expect(test.drafts.get(key).error).toContain("no Return was pressed");
  });

  describe.each(["codex", "agy"] as const)("%s last-moment identity checks", (kind) => {
    const line = kind === "codex" ? "/status" : "/context";
    const changes = [
      ["program", (pane: PaneState) => { pane.terminalID = "t2"; }],
      ["run", (pane: PaneState) => { pane.arrival += 1; }],
      ["session", (pane: PaneState) => { pane.session = "s2"; }],
    ] as const;
    it.each(changes)("does not write when the %s changes during the pre-write read", async (_what, change) => {
      const test = link(kind, { atReply: (request, pane) => { if (request.method === "pane.read") change(pane); } });
      test.submit(line);
      await vi.runAllTimersAsync();
      expect(test.requests.map(([method]) => method).sort()).toEqual(["pane.read", "session.snapshot"]);
      expect(test.input).toEqual([]);
      expect(test.drafts.get(key).error).toMatch(/^Not sent/);
    });
    it.each([...changes, ["question", (pane: PaneState) => { pane.status = "blocked"; }]] as const)(
      "does not press Return when the %s changes after the text write", async (_what, change) => {
      const test = link(kind, { atReply: (request, pane) => { if (request.method === "pane.send_text") change(pane); } });
      test.submit(line);
      await vi.runAllTimersAsync();
      expect(test.requests.slice(-2).map(([method]) => method)).toEqual(["pane.send_text", "session.snapshot"]);
      expect(test.input).toEqual([kind === "codex" ? line : `\u001b[200~${line}\u001b[201~`]);
      expect(test.drafts.get(key).error).toContain("no Return was pressed");
    });
  });
});
