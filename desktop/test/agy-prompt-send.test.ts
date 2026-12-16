// Ordinary Chat messages to an Antigravity CLI pane go as one agent.prompt
// after the pre-send screen read and binding checks, while slash commands,
// hidden picks, Compact, and other paste-route agents keep their existing paths.

import { readFileSync } from "node:fs";
import path from "node:path";

import { afterEach, describe, expect, it, vi } from "vitest";

import { HerdrClient } from "../src/main/herdr/client";
import { RequestTimedOutError } from "../src/main/herdr/errors";
import {
  agyScreenUnreadText,
  guardTexts,
  messageRoute,
  notTakenText,
  pasteEnd,
  pasteStart,
  planSend,
  promptRefusal,
  sendBound,
  takerName,
  typedCommandChangedText,
  unconfirmedText,
  type SendSite,
} from "../src/main/herdr/send";
import { APIError } from "../src/main/herdr/wire";
import { PromptService, realPromptClock } from "../src/main/prompt/prompts";
import { ComposerDrafts, sendDraft } from "../src/renderer/components/composer-drafts";
import { agyPreSendReadMs, agySendReadMs, agyViewOpenText } from "../src/shared/agy-input";
import { joinedMessage } from "../src/shared/attachments";
import { PaneReadGate } from "../src/shared/chat/live-reader";
import { IPC, type CommandAnswerEvent, type SendReceipt } from "../src/shared/ipc-contract";
import { agySurveyQuestion } from "../src/shared/prompt/matcher";
import { answerTexts } from "../src/shared/prompt/view";
import { paneChangedTexts, runChangedText, type SendBinding } from "../src/shared/send-binding";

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
const draftKey = `${hostId}/${paneId}`;
const rule = "─".repeat(119);
const rightRow = (left: string, right: string): string =>
  left + " ".repeat(Math.max(2, 119 - left.length - Array.from(right).length)) + right;

const idleScreen = [rule, ">", rule, rightRow("? for shortcuts", "auto · Sample Model · medium")].join("\n");
const workingScreen = ["  Working on the request.", "⣽  Generating...", rule, ">", rule, rightRow("esc to cancel", "auto · Sample Model · medium")].join("\n");
const openViewIdle = [
  rule,
  ">",
  rule,
  "└ Context Usage",
  "  Token usage summary",
  "  ↑/↓ Scroll · esc Close",
  rightRow("", "auto · Sample Model · medium"),
].join("\n");
const openViewWorking = [
  "  Working on the request.",
  "⣽  Generating...",
  rule,
  ">",
  rule,
  "└ Context Usage",
  "  Token usage summary",
  "  ↑/↓ Scroll · esc Close",
  rightRow("esc to cancel", "auto · Sample Model · medium"),
].join("\n");
const surveyScreen = [
  "Finished the edit.",
  "",
  agySurveyQuestion,
  "[1] Good  [2] Fine  [3] Bad  [0] Skip",
  "",
  rightRow("? for shortcuts", "auto · Sample Model · high"),
].join("\n");
const questionFixture = (name: string): string => readFileSync(path.join(__dirname, "fixtures/antigravity", `${name}.txt`), "utf8");
const questionNames = ["trust-119", "command-ask", "create-file-ask", "edit-file-ask"] as const;

type WireRequest = {
  readonly id: string;
  readonly method: string;
  readonly params: { readonly target?: string; readonly pane_id?: string; readonly text?: string; readonly keys?: string[] };
};

interface PaneState {
  exists: boolean;
  terminalID: string;
  kind: string;
  status: string;
  inputPending: boolean;
  session: string | null;
  arrival: number;
  connection: number;
  inputs: number;
}

interface HarnessOptions {
  readonly events?: boolean;
  readonly status?: string;
  readonly screen?: string | null;
  readonly screens?: readonly (string | null)[];
  readonly readDelayMs?: number;
  readonly promptError?: Error | null;
  readonly onRequest?: (req: WireRequest, state: PaneState) => void;
}

function createHarness(options: HarnessOptions = {}) {
  handlers.clear();
  const requests: WireRequest[] = [];
  const methods: string[] = [];
  const timeoutOptions: (number | undefined)[] = [];
  const state: PaneState = {
    exists: true,
    terminalID: "t1",
    kind: "agy",
    status: options.status ?? "idle",
    inputPending: false,
    session: "s1",
    arrival: 1,
    connection: 1,
    inputs: 0,
  };
  let readIndex = 0;
  const client = new HerdrClient({
    roundTrip: async (line, rtOptions) => {
      const req = JSON.parse(line) as WireRequest;
      requests.push(req);
      methods.push(req.params.keys === undefined ? req.method : `${req.method} ${req.params.keys.join(" ")}`);
      timeoutOptions.push(rtOptions?.timeoutMs);
      if (req.method === "pane.read" && options.readDelayMs !== undefined) {
        await new Promise((resolve) => setTimeout(resolve, options.readDelayMs));
      }
      options.onRequest?.(req, state);
      if (req.method === "agent.prompt" && options.promptError !== undefined && options.promptError !== null) {
        if (options.promptError instanceof APIError) {
          return JSON.stringify({ id: req.id, error: { code: options.promptError.code, message: options.promptError.serverMessage } });
        }
        throw options.promptError;
      }
      if (req.method === "pane.read") {
        const next =
          options.screens !== undefined
            ? options.screens[Math.min(readIndex, options.screens.length - 1)]
            : options.screen !== undefined
              ? options.screen
              : state.status === "working"
                ? workingScreen
                : idleScreen;
        readIndex += 1;
        if (next === null) throw new Error("pane.read failed");
        return JSON.stringify({ id: req.id, result: { read: { text: next } } });
      }
      if (req.method === "session.snapshot") {
        return JSON.stringify({
          id: req.id,
          result: { snapshot: { version: "0", protocol: 22, workspaces: [], tabs: [], panes: [], agents: [] } },
        });
      }
      return JSON.stringify({ id: req.id, result: { type: "ok" } });
    },
    close: () => undefined,
  });
  const backend = {
    prompt: client.prompt.bind(client),
    sendInput: client.sendInput.bind(client),
    sendText: client.sendText.bind(client),
    agentKeys: client.agentSendKeys.bind(client),
    paneText: client.paneText.bind(client),
    promptIO: () => ({
      paneRead: client.paneRead.bind(client),
      paneSendKeys: client.paneSendKeys.bind(client),
    }),
  };
  const takeSnapshot = async (): Promise<boolean> => {
    await client.sessionTopology();
    return true;
  };
  const hosts = {
    fresh: takeSnapshot,
    current: options.events === true ? async () => true : takeSnapshot,
    refresh: takeSnapshot,
    eventsLive: () => options.events === true,
    backend: () => backend,
    connection: () => state.connection,
    connectionIdentity: () => ({ incarnation: 1, epoch: 1 }),
    pane: () => (state.exists ? { paneID: paneId, terminalID: state.terminalID, agent: state.kind, agentStatus: state.status } : null),
    agent: () =>
      state.exists && state.kind !== ""
        ? {
            paneID: paneId,
            terminalID: state.terminalID,
            agent: state.kind,
            agentStatus: state.status,
            inputPending: state.inputPending,
            ...(state.session === null ? {} : { agentSession: { source: `herdr:${state.kind}`, agent: state.kind, kind: "id", value: state.session } }),
          }
        : null,
    run: () => ({ connection: state.connection, arrival: state.arrival }),
  };
  const gate = new PaneReadGate();
  const answers: CommandAnswerEvent["answer"][] = [];
  registerIpc({
    hosts,
    chat: {},
    terminals: {},
    paneInputs: { generation: () => state.inputs },
    cursorReads: { gate, noteScreen: () => undefined },
    prompts: new PromptService(hosts as never, () => undefined, realPromptClock, gate),
    pickSettleMs: 0,
  } as never);
  const event = {
    senderFrame: { url: `${APP_ORIGIN}/index.html` },
    sender: {
      isDestroyed: () => false,
      send: (channel: string, payload: CommandAnswerEvent) => {
        if (channel === IPC.paneCommandAnswer) answers.push(payload.answer);
      },
    },
  };
  const sendIpc = handlers.get(IPC.paneSend)!;
  const binding = (extra: Partial<SendBinding> = {}): SendBinding => ({
    terminalID: "t1",
    isAgent: true,
    kind: "agy",
    session: "s1",
    run: { connection: 1, arrival: 1 },
    ...extra,
  });
  return {
    state,
    requests,
    methods,
    timeoutOptions,
    answers,
    send: (text: string, extra?: Partial<SendBinding>) => sendIpc(event, hostId, paneId, text, binding(extra)) as Promise<SendReceipt>,
    promptRequests: () => requests.filter((req) => req.method === "agent.prompt"),
    writeRequests: () => requests.filter((req) => req.method === "agent.prompt" || req.method === "pane.send_text" || req.method === "pane.send_input" || req.method === "agent.send_keys"),
  };
}

afterEach(() => vi.useRealTimers());

describe("Antigravity CLI ordinary messages use one agent.prompt after the screen read", () => {
  it("routes ordinary agy messages to prompt while keeping paste agents unchanged", () => {
    expect(messageRoute(true, "agy")).toBe("prompt");
    expect(messageRoute(true, "AGY")).toBe("prompt");
    expect(planSend("hello", { isAgent: true, kind: "agy" })).toEqual({ kind: "prompt", text: "hello" });
    expect(planSend("/context", { isAgent: true, kind: "agy" })).toEqual({
      kind: "input",
      text: `${pasteStart}/context${pasteEnd}`,
      keys: ["Enter"],
    });
    expect(planSend("/compact", { isAgent: true, kind: "agy" }, true)).toEqual({
      kind: "typed",
      text: "/compact",
      keys: ["Enter"],
    });
    for (const kind of ["grok", "cursor", "gemini", "opencode", "pi"]) {
      expect(messageRoute(true, kind), kind).toBe("paste");
      expect(planSend("hello", { isAgent: true, kind }), kind).toEqual({
        kind: "input",
        text: `${pasteStart}hello${pasteEnd}`,
        keys: ["Enter"],
      });
    }
    expect(takerName("agy")).toBe("Antigravity CLI");
  });

  it("idle and done pane with events live: exactly two requests (pane.read then agent.prompt)", async () => {
    for (const status of ["idle", "done"] as const) {
      const h = createHarness({ events: true, status });
      await h.send("summarize the patch");
      expect(h.methods, status).toEqual(["pane.read", "agent.prompt"]);
      expect(h.promptRequests(), status).toEqual([
        expect.objectContaining({ method: "agent.prompt", params: { target: paneId, text: "summarize the patch" } }),
      ]);
      expect(h.timeoutOptions[1], status).toBe(60_000);
    }
  });

  it("idle pane with events not live: snapshot, pane.read, pre-write snapshot, agent.prompt, and post-send refresh", async () => {
    const h = createHarness({ events: false, status: "idle" });
    await h.send("summarize the patch");
    expect(h.methods).toEqual(["session.snapshot", "pane.read", "session.snapshot", "agent.prompt", "session.snapshot"]);
    expect(h.promptRequests()).toEqual([
      expect.objectContaining({ method: "agent.prompt", params: { target: paneId, text: "summarize the patch" } }),
    ]);
  });

  it("sends exact unframed characters for line breaks, tabs, long messages, non-command leading /, leading !, and attachments", async () => {
    const longBody = Array.from({ length: 400 }, (_, i) => `line ${i}: invented text for length check`).join("\n");
    const attachmentA = "/home/sample/.adari-attachments-0123456789abcdef0123456789abcdef/attachment-11111111-1111-1111-1111-111111111111.png";
    const attachmentB = "/home/sample/.adari-attachments-0123456789abcdef0123456789abcdef/attachment-22222222-2222-2222-2222-222222222222.pdf";
    const cases: readonly [string, string][] = [
      ["line breaks", "first line\nsecond line\r\nthird line"],
      ["tab", "column one\tcolumn two"],
      ["long message", longBody],
      ["path with leading slash", "/Users/sample/notes.md read this file"],
      ["slash with non-letter", "/123 check that number"],
      ["multiline leading slash", "/context\nand explain the second line"],
      ["leading bang", "!git status --short"],
      ["leading bang sentence", "!important: check the edge cases"],
      ["text with picture and file attachments", joinedMessage("review both files", [attachmentA, attachmentB])],
      ["picture attachment only", joinedMessage("", [attachmentA])],
    ];
    for (const [label, text] of cases) {
      const h = createHarness({ events: true });
      await h.send(text);
      expect(h.methods, label).toEqual(["pane.read", "agent.prompt"]);
      expect(h.promptRequests()[0]?.params, label).toEqual({ target: paneId, text });
    }
  });

  it("refuses control characters with prompt-route wording and writes nothing", async () => {
    const h = createHarness({ events: true });
    await expect(h.send("bad\u0007bell")).rejects.toThrow("Not sent: the text has control characters that cannot be sent safely.");
    expect(h.requests).toEqual([]);
  });

  it("refuses every pre-write guard condition with zero prompt or text written", async () => {
    // 1. Each of Antigravity CLI's four questions on the screen read.
    for (const name of questionNames) {
      const h = createHarness({ events: true, screen: questionFixture(name) });
      await expect(h.send("hello"), name).rejects.toThrow(promptRefusal(new APIError("agent_blocked", "agent is blocked")));
      expect(h.writeRequests(), name).toEqual([]);
    }

    // 2. Feedback survey on the screen read.
    {
      const h = createHarness({ events: true, screen: surveyScreen });
      await expect(h.send("hello")).rejects.toThrow(answerTexts.surveyFeedback);
      expect(h.writeRequests()).toEqual([]);
    }

    // 3. Open view that stays open: one Esc only, no prompt written.
    {
      const h = createHarness({ events: true, screens: [openViewIdle, openViewIdle, openViewIdle] });
      await expect(h.send("hello")).rejects.toThrow(agyViewOpenText);
      expect(h.methods).toEqual(["pane.read", "agent.send_keys Escape", "pane.read", "pane.read"]);
      expect(h.promptRequests()).toEqual([]);
    }

    // 4. Screen read not coming (timed out at 10 s and failed twice).
    {
      vi.useFakeTimers();
      const slow = createHarness({ events: true, readDelayMs: agyPreSendReadMs + 1_000 });
      const pending = slow.send("hello").then(
        () => "sent",
        (error: Error) => error.message,
      );
      await vi.advanceTimersByTimeAsync(agyPreSendReadMs);
      expect(await pending).toBe(agyScreenUnreadText);
      expect(slow.writeRequests()).toEqual([]);
      vi.useRealTimers();

      const failed = createHarness({ events: true, screen: null });
      await expect(failed.send("hello")).rejects.toThrow(agyScreenUnreadText);
      expect(failed.writeRequests()).toEqual([]);
    }

    // 5. Run changed during the pre-write read.
    {
      const h = createHarness({
        events: true,
        onRequest: (req, state) => {
          if (req.method === "pane.read") state.arrival += 1;
        },
      });
      await expect(h.send("hello")).rejects.toThrow(runChangedText({ isAgent: true, kind: "agy" }));
      expect(h.writeRequests()).toEqual([]);
    }

    // 6. Session changed (and vanished) during the pre-write read.
    {
      const changed = createHarness({
        events: true,
        onRequest: (req, state) => {
          if (req.method === "pane.read") state.session = "s2";
        },
      });
      await expect(changed.send("hello")).rejects.toThrow(paneChangedTexts.changedAgent);
      expect(changed.writeRequests()).toEqual([]);

      const vanished = createHarness({
        events: true,
        onRequest: (req, state) => {
          if (req.method === "pane.read") state.session = null;
        },
      });
      await expect(vanished.send("hello")).rejects.toThrow("Not sent: the app could not check that agy is still in its pane. The text is kept.");
      expect(vanished.writeRequests()).toEqual([]);
    }

    // 7. Program in the pane changed (terminalID changed, exited to shell, another agent kind).
    {
      const moved = createHarness({
        events: true,
        onRequest: (req, state) => {
          if (req.method === "pane.read") state.terminalID = "t2";
        },
      });
      await expect(moved.send("hello")).rejects.toThrow(paneChangedTexts.otherProgram);
      expect(moved.writeRequests()).toEqual([]);

      const exited = createHarness({
        events: true,
        onRequest: (req, state) => {
          if (req.method === "pane.read") state.kind = "";
        },
      });
      await expect(exited.send("hello")).rejects.toThrow(paneChangedTexts.exited("agy"));
      expect(exited.writeRequests()).toEqual([]);

      const otherKind = createHarness({
        events: true,
        onRequest: (req, state) => {
          if (req.method === "pane.read") state.kind = "codex";
        },
      });
      await expect(otherKind.send("hello")).rejects.toThrow(paneChangedTexts.changedAgent);
      expect(otherKind.writeRequests()).toEqual([]);
    }

    // 8. Pane gone during the pre-write read.
    {
      const h = createHarness({
        events: true,
        onRequest: (req, state) => {
          if (req.method === "pane.read") state.exists = false;
        },
      });
      await expect(h.send("hello")).rejects.toThrow(paneChangedTexts.paneGone);
      expect(h.writeRequests()).toEqual([]);
    }

    // 9. Pane became blocked / inputPending during the pre-write read: stopped right before agent.prompt.
    {
      const blocked = createHarness({
        events: true,
        onRequest: (req, state) => {
          if (req.method === "pane.read") state.status = "blocked";
        },
      });
      await expect(blocked.send("hello")).rejects.toThrow(promptRefusal(new APIError("agent_blocked", "agent is blocked")));
      expect(blocked.writeRequests()).toEqual([]);

      const pending = createHarness({
        events: true,
        onRequest: (req, state) => {
          if (req.method === "pane.read") state.inputPending = true;
        },
      });
      await expect(pending.send("hello")).rejects.toThrow(promptRefusal(new APIError("agent_blocked", "agent is blocked")));
      expect(pending.writeRequests()).toEqual([]);
    }

    // 10. Terminal typed into since (for a typed hidden command guarded by inputGeneration): nothing written.
    {
      const typed = createHarness({
        events: true,
        onRequest: (req, state) => {
          if (req.method === "pane.read") state.inputs += 1;
        },
      });
      await expect(typed.send("/compact", { atPromptOnly: true })).rejects.toThrow(typedCommandChangedText);
      expect(typed.writeRequests()).toEqual([]);
    }
  });

  it("reports non-stale terminal-manager refusals of agent.prompt in Claude/Codex words, keeps draft text, and never retries", async () => {
    const cases: readonly [APIError, string][] = [
      [new APIError("agent_not_ready", "not ready"), "Not sent: the agent is not ready for a message yet. The text is kept."],
      [new APIError("pane_not_found", "no such pane"), "Not sent: Herdr refused the message (pane_not_found). The text is kept."],
      [new APIError("agent_not_found", "no agent"), "Not sent: Herdr refused the message (agent_not_found). The text is kept."],
    ];
    for (const [error, expectedNote] of cases) {
      const h = createHarness({ events: true, promptError: error });
      const drafts = new ComposerDrafts();
      drafts.edit(draftKey, "keep this draft");
      let settled!: () => void;
      const done = new Promise<void>((resolve) => (settled = resolve));
      drafts.subscribe(() => {
        if (!drafts.get(draftKey).sending) settled();
      });
      expect(sendDraft(drafts, (_host, _pane, text) => h.send(text).then(() => undefined), hostId, paneId)).toBe(true);
      await done;
      expect(drafts.get(draftKey).text, error.code).toBe("keep this draft");
      expect(drafts.get(draftKey).error, error.code).toBe(expectedNote);
      expect(h.promptRequests(), error.code).toHaveLength(1);
      expect(h.methods, error.code).toEqual(["pane.read", "agent.prompt"]);
    }
  });

  it("reports agent.prompt timeouts once without retrying (unconfirmed when it may have landed, not taken when never sent)", async () => {
    const landed = createHarness({ events: true, promptError: new RequestTimedOutError(60, true) });
    await expect(landed.send("check status")).rejects.toThrow(unconfirmedText);
    expect(landed.promptRequests()).toHaveLength(1);

    const unsent = createHarness({ events: true, promptError: new RequestTimedOutError(60, false) });
    await expect(unsent.send("check status")).rejects.toThrow(notTakenText("Antigravity CLI"));
    expect(unsent.promptRequests()).toHaveLength(1);
  });

  it("working pane: reads once for open views then sends one agent.prompt, and refuses an open view with zero Esc", async () => {
    // Working with no open view: pane.read then agent.prompt (events live).
    const live = createHarness({ events: true, status: "working", screen: workingScreen });
    await live.send("follow up");
    expect(live.methods).toEqual(["pane.read", "agent.prompt"]);
    expect(live.promptRequests()[0]?.params).toEqual({ target: paneId, text: "follow up" });

    // Working with events not live: snapshot, pane.read, pre-write snapshot, agent.prompt, post-send snapshot.
    const polling = createHarness({ events: false, status: "working", screen: workingScreen });
    await polling.send("follow up");
    expect(polling.methods).toEqual(["session.snapshot", "pane.read", "session.snapshot", "agent.prompt", "session.snapshot"]);

    // Working with open view: 1 read, zero Esc, zero agent.prompt.
    const viewOpen = createHarness({ events: true, status: "working", screen: openViewWorking });
    await expect(viewOpen.send("follow up")).rejects.toThrow(agyViewOpenText);
    expect(viewOpen.methods).toEqual(["pane.read"]);

    // Working when the 3 s view read times out: still sends one agent.prompt.
    vi.useFakeTimers();
    const slow = createHarness({ events: true, status: "working", readDelayMs: agySendReadMs + 1_000 });
    const sending = slow.send("follow up");
    await vi.advanceTimersByTimeAsync(agySendReadMs);
    await sending;
    expect(slow.methods).toEqual(["pane.read", "agent.prompt"]);
  });

  it("keeps the exact b4aeec67 requests for a slash command line to the same pane", async () => {
    const h = createHarness({ events: true, screens: [idleScreen, openViewIdle, idleScreen] });
    await h.send("/context");
    await new Promise((resolve) => setTimeout(resolve, 20));
    expect(h.promptRequests()).toEqual([]);
    expect(h.methods.slice(0, 3)).toEqual(["pane.read", "pane.send_text", "agent.send_keys Enter"]);
    expect(h.requests[1]?.params).toEqual({ pane_id: paneId, text: `${pasteStart}/context${pasteEnd}` });
    expect(h.answers).toEqual([{ kind: "view", text: "  Token usage summary", stillOpen: false }]);
  });

  it("preserves sendBound direct-site behavior for idle agy pane without IPC", async () => {
    const calls: unknown[][] = [];
    const site: SendSite = {
      writer: {
        prompt: async (pane, text) => void calls.push(["prompt", pane, text]),
        sendInput: async (pane, text, keys) => void calls.push(["input", pane, text, keys]),
        sendText: async (pane, text) => void calls.push(["text", pane, text]),
        agentKeys: async (pane, keys) => void calls.push(["keys", pane, keys]),
      },
      fresh: async () => true,
      pane: () => ({ paneID: paneId, terminalID: "t1", agent: "agy", agentStatus: "idle" }) as never,
      agent: () => ({ paneID: paneId, terminalID: "t1", agent: "agy", agentStatus: "idle", agentSession: { source: "herdr:agy", kind: "id", value: "s1" } }) as never,
      run: () => ({ connection: 1, arrival: 1 }),
      agyScreen: async () => idleScreen,
    };
    const binding: SendBinding = { terminalID: "t1", isAgent: true, kind: "agy", session: "s1", run: { connection: 1, arrival: 1 } };
    await sendBound(site, paneId, "plain message", binding);
    expect(calls).toEqual([["prompt", paneId, "plain message"]]);
  });
});

describe("fresh destination re-check before Antigravity CLI prompt write", () => {
  type LivePane = {
    exists: boolean;
    terminalID: string;
    kind: string | null;
    status: string;
    inputPending: boolean;
    session: string | null;
    arrival: number;
  };

  function createDeferred<T>() {
    let resolve!: (value: T) => void;
    const promise = new Promise<T>((done) => {
      resolve = done;
    });
    return { promise, resolve };
  }

  function createSnapshotHarness(options: {
    events: boolean;
    status?: "idle" | "working";
    secondFresh?: "ok" | "false" | "reject";
  }) {
    const initial: LivePane = {
      exists: true,
      terminalID: "t1",
      kind: "agy",
      status: options.status ?? "idle",
      inputPending: false,
      session: "s1",
      arrival: 1,
    };
    const hostState: LivePane = { ...initial };
    let cached: LivePane = { ...initial };
    let snapshotCalls = 0;
    const methods: string[] = [];
    const writes: string[] = [];
    const readStarted = createDeferred<void>();
    const readResult = createDeferred<string>();
    const client = new HerdrClient({
      roundTrip: async (line) => {
        const req = JSON.parse(line) as { id: string; method: string; params: Record<string, unknown> };
        methods.push(req.method);
        if (req.method === "session.snapshot") {
          return JSON.stringify({ id: req.id, result: { snapshot: { version: "0.9.5", protocol: 22, workspaces: [], tabs: [], panes: [], agents: [] } } });
        }
        if (req.method === "pane.read") {
          readStarted.resolve();
          return JSON.stringify({ id: req.id, result: { read: { text: await readResult.promise } } });
        }
        if (req.method === "agent.prompt" || req.method === "pane.send_text" || req.method === "agent.send_keys") {
          writes.push(req.method);
        }
        return JSON.stringify({ id: req.id, result: null });
      },
      close: () => undefined,
    });
    const site: SendSite = {
      writer: {
        prompt: client.prompt.bind(client),
        sendInput: client.sendInput.bind(client),
        sendText: client.sendText.bind(client),
        agentKeys: client.agentSendKeys.bind(client),
      },
      fresh: async () => {
        if (options.events) return true;
        snapshotCalls += 1;
        await client.sessionTopology();
        if (snapshotCalls > 1) {
          if (options.secondFresh === "false") return false;
          if (options.secondFresh === "reject") throw new Error("snapshot timed out");
        }
        cached = { ...hostState };
        return true;
      },
      pane: () =>
        cached.exists
          ? ({ paneID: paneId, terminalID: cached.terminalID, agent: cached.kind ?? undefined, agentStatus: cached.status } as never)
          : null,
      agent: () =>
        cached.exists && cached.kind !== null
          ? ({
              paneID: paneId,
              agent: cached.kind,
              agentStatus: cached.status,
              inputPending: cached.inputPending,
              ...(cached.session === null ? {} : { agentSession: { source: `herdr:${cached.kind}`, agent: cached.kind, kind: "id", value: cached.session } }),
            } as never)
          : null,
      run: () => ({ connection: 1, arrival: cached.arrival }),
      agyScreen: () => client.paneRead(paneId, 40),
    };
    const binding: SendBinding = {
      terminalID: "t1",
      isAgent: true,
      kind: "agy",
      session: "s1",
      run: { connection: 1, arrival: 1 },
    };
    const drafts = new ComposerDrafts();
    const submit = async (text = "keep this draft"): Promise<{ error: string | null; draftText: string }> => {
      drafts.edit(draftKey, text);
      let done!: () => void;
      const settled = new Promise<void>((resolve) => {
        done = resolve;
      });
      const unsub = drafts.subscribe(() => {
        if (!drafts.get(draftKey).sending) done();
      });
      sendDraft(drafts, () => sendBound(site, paneId, text, binding), hostId, paneId);
      await settled;
      unsub();
      return { error: drafts.get(draftKey).error, draftText: drafts.get(draftKey).text };
    };
    return {
      hostState,
      methods,
      writes,
      readStarted,
      readResult,
      submit,
    };
  }

  it("refuses with zero writes and keeps the draft when a fresh snapshot reveals run, session, terminal id, program, or missing-session change", async () => {
    const cases: readonly [string, (state: LivePane) => void, string][] = [
      ["run counter", (s) => void (s.arrival += 1), runChangedText({ isAgent: true, kind: "agy" })],
      ["session", (s) => void (s.session = "s2"), paneChangedTexts.changedAgent],
      ["terminal id", (s) => void (s.terminalID = "t2"), paneChangedTexts.otherProgram],
      ["program kind", (s) => void (s.kind = "codex"), paneChangedTexts.changedAgent],
      ["agent exited", (s) => void (s.kind = null), guardTexts.exited("agy")],
      ["session unknown", (s) => void (s.session = null), guardTexts.unchecked("agy")],
      ["pane gone", (s) => void (s.exists = false), paneChangedTexts.paneGone],
    ];
    for (const timing of ["during read", "just after read"] as const) {
      for (const [label, mutate, expectedNote] of cases) {
        const h = createSnapshotHarness({ events: false, status: "idle" });
        const resultPromise = h.submit("keep this draft");
        await h.readStarted.promise;
        if (timing === "during read") mutate(h.hostState);
        h.readResult.resolve(idleScreen);
        if (timing === "just after read") queueMicrotask(() => mutate(h.hostState));
        const result = await resultPromise;
        expect(h.writes, `${timing} / ${label}`).toEqual([]);
        expect(h.methods, `${timing} / ${label}`).toEqual(["session.snapshot", "pane.read", "session.snapshot"]);
        expect(result.error, `${timing} / ${label}`).toBe(expectedNote);
        expect(result.draftText, `${timing} / ${label}`).toBe("keep this draft");
      }
    }
  });

  it("refuses with zero writes and could-not-check words when the second snapshot fails or rejects", async () => {
    for (const mode of ["false", "reject"] as const) {
      const h = createSnapshotHarness({ events: false, secondFresh: mode });
      const resultPromise = h.submit("keep this draft");
      await h.readStarted.promise;
      h.readResult.resolve(idleScreen);
      const result = await resultPromise;
      expect(h.writes, mode).toEqual([]);
      expect(h.methods, mode).toEqual(["session.snapshot", "pane.read", "session.snapshot"]);
      expect(result.error, mode).toBe(guardTexts.unchecked("agy"));
      expect(result.error, mode).not.toContain("Return");
      expect(result.draftText, mode).toBe("keep this draft");
    }
  });

  it("refuses with zero writes when blocked or inputPending becomes visible only through the second fresh snapshot", async () => {
    const dialogCases: readonly [string, (state: LivePane) => void][] = [
      ["blocked", (s) => void (s.status = "blocked")],
      ["inputPending", (s) => void (s.inputPending = true)],
    ];
    const expectedNote = promptRefusal(new APIError("agent_blocked", "agent is blocked"));
    for (const timing of ["during read", "just after read"] as const) {
      for (const [label, mutate] of dialogCases) {
        const h = createSnapshotHarness({ events: false, status: "idle" });
        const resultPromise = h.submit("keep this draft");
        await h.readStarted.promise;
        if (timing === "during read") mutate(h.hostState);
        h.readResult.resolve(idleScreen);
        if (timing === "just after read") queueMicrotask(() => mutate(h.hostState));
        const result = await resultPromise;
        expect(h.writes, `${timing} / ${label}`).toEqual([]);
        expect(h.methods, `${timing} / ${label}`).toEqual(["session.snapshot", "pane.read", "session.snapshot"]);
        expect(result.error, `${timing} / ${label}`).toBe(expectedNote);
        expect(result.draftText, `${timing} / ${label}`).toBe("keep this draft");
      }
    }
  });

  it("re-checks a fresh snapshot before writing on a working Antigravity CLI pane too", async () => {
    const h = createSnapshotHarness({ events: false, status: "working" });
    const resultPromise = h.submit("follow up");
    await h.readStarted.promise;
    h.hostState.session = "s2";
    h.readResult.resolve(workingScreen);
    const result = await resultPromise;
    expect(h.writes).toEqual([]);
    expect(h.methods).toEqual(["session.snapshot", "pane.read", "session.snapshot"]);
    expect(result.error).toBe(paneChangedTexts.changedAgent);
    expect(result.draftText).toBe("follow up");
  });

  it("keeps the events-live trace at pane.read + agent.prompt and events-off trace at read, snapshot, prompt", async () => {
    const live = createSnapshotHarness({ events: true, status: "idle" });
    const liveDone = live.submit("hello live");
    await live.readStarted.promise;
    live.readResult.resolve(idleScreen);
    expect((await liveDone).error).toBeNull();
    expect(live.methods).toEqual(["pane.read", "agent.prompt"]);

    const polling = createSnapshotHarness({ events: false, status: "idle" });
    const pollingDone = polling.submit("hello polling");
    await polling.readStarted.promise;
    polling.readResult.resolve(idleScreen);
    expect((await pollingDone).error).toBeNull();
    expect(polling.methods).toEqual(["session.snapshot", "pane.read", "session.snapshot", "agent.prompt"]);
  });

  it("keeps Claude Code and Codex ordinary message request traces unchanged (no added snapshot)", async () => {
    for (const kind of ["claude", "codex"] as const) {
      for (const events of [true, false] as const) {
        const methods: string[] = [];
        const client = new HerdrClient({
          roundTrip: async (line) => {
            const req = JSON.parse(line) as { id: string; method: string };
            methods.push(req.method);
            if (req.method === "session.snapshot") {
              return JSON.stringify({ id: req.id, result: { snapshot: { version: "0.9.5", protocol: 22, workspaces: [], tabs: [], panes: [], agents: [] } } });
            }
            return JSON.stringify({ id: req.id, result: null });
          },
          close: () => undefined,
        });
        const site: SendSite = {
          writer: {
            prompt: client.prompt.bind(client),
            sendInput: client.sendInput.bind(client),
            sendText: client.sendText.bind(client),
            agentKeys: client.agentSendKeys.bind(client),
          },
          fresh: async () => {
            if (events) return true;
            await client.sessionTopology();
            return true;
          },
          pane: () => ({ paneID: paneId, terminalID: "t1", agent: kind, agentStatus: "idle" }) as never,
          agent: () => ({ paneID: paneId, agent: kind, agentStatus: "idle", agentSession: { source: `herdr:${kind}`, agent: kind, kind: "id", value: "s1" } }) as never,
          run: () => ({ connection: 1, arrival: 1 }),
        };
        const binding: SendBinding = { terminalID: "t1", isAgent: true, kind, session: "s1", run: { connection: 1, arrival: 1 } };
        await sendBound(site, paneId, "ordinary message", binding);
        expect(methods, `${kind} events=${String(events)}`).toEqual(events ? ["agent.prompt"] : ["session.snapshot", "agent.prompt"]);
      }
    }
  });

  it("uses paste-route wording when refusing a slash command line with a control character on Antigravity CLI", () => {
    expect(planSend("/context example\u0007", { isAgent: true, kind: "agy" })).toEqual({
      kind: "refused",
      reason: "Not sent: the text has control characters that cannot be pasted safely.",
    });
    expect(planSend("ordinary\u0007message", { isAgent: true, kind: "agy" })).toEqual({
      kind: "refused",
      reason: "Not sent: the text has control characters that cannot be sent safely.",
    });
  });
});

describe("Antigravity CLI stale agent_blocked / agent_input_pending fallback", () => {
  const blockedNote = "Not sent: Herdr says the agent is waiting for an answer in its terminal. The text is kept.";
  const draftScreen = (body: string): string => {
    const lines = body.split("\n");
    const boxRows = lines.map((line, idx) => (idx === 0 ? `> ${line}` : `  ${line}`));
    return [rule, ...boxRows, rule, rightRow("", "auto · Sample Model · medium")].join("\n");
  };

  it("falls back to bracketed paste + Enter when agy agent.prompt rejects with agent_blocked or agent_input_pending on a clean empty idle screen", async () => {
    const body = "first line\nsecond line";
    for (const code of ["agent_blocked", "agent_input_pending"] as const) {
      const h = createHarness({
        events: true,
        screens: [idleScreen, idleScreen, draftScreen(body)],
        promptError: new APIError(code, "stale"),
      });
      const drafts = new ComposerDrafts();
      drafts.edit(draftKey, body);
      let settled!: () => void;
      const done = new Promise<void>((resolve) => (settled = resolve));
      drafts.subscribe(() => {
        if (!drafts.get(draftKey).sending) settled();
      });
      expect(sendDraft(drafts, (_host, _pane, text) => h.send(text).then(() => undefined), hostId, paneId)).toBe(true);
      await done;
      expect(drafts.get(draftKey).text, code).toBe("");
      expect(drafts.get(draftKey).error, code).toBeNull();
      expect(h.methods, code).toEqual(["pane.read", "agent.prompt", "pane.read", "pane.send_text", "pane.read", "agent.send_keys Enter"]);
      expect(h.promptRequests(), code).toHaveLength(1);
      const pasteReq = h.requests.find((req) => req.method === "pane.send_text");
      expect(pasteReq?.params, code).toEqual({ pane_id: paneId, text: `${pasteStart}${body}${pasteEnd}` });
      const enterReq = h.requests.find((req) => req.method === "agent.send_keys");
      expect(enterReq?.params, code).toEqual({ target: paneId, keys: ["Enter"] });
      expect(h.answers, code).toEqual([]);
    }
  });

  it("refuses with zero paste or Enter keys when the re-read screen shows a non-empty draft, question, approval prompt, survey, open view, working state, or unreadable screen", async () => {
    const blockedScreens: readonly [string, string | null][] = [
      ["non-empty-draft", draftScreen("leftover terminal draft")],
      ...questionNames.map((name): [string, string] => [name, questionFixture(name)]),
      ["survey", surveyScreen],
      ["open-view-idle", openViewIdle],
      ["open-view-working", openViewWorking],
      ["working", workingScreen],
      ["unreadable", null],
      ["unknown-text", "waiting for confirmation\n"],
    ];
    for (const code of ["agent_blocked", "agent_input_pending"] as const) {
      for (const [label, secondScreen] of blockedScreens) {
        const h = createHarness({
          events: true,
          screens: [idleScreen, secondScreen, secondScreen],
          promptError: new APIError(code, "blocked"),
        });
        const drafts = new ComposerDrafts();
        drafts.edit(draftKey, "keep this draft");
        let settled!: () => void;
        const done = new Promise<void>((resolve) => (settled = resolve));
        drafts.subscribe(() => {
          if (!drafts.get(draftKey).sending) settled();
        });
        expect(sendDraft(drafts, (_host, _pane, text) => h.send(text).then(() => undefined), hostId, paneId)).toBe(true);
        await done;
        expect(drafts.get(draftKey).text, `${code}/${label}`).toBe("keep this draft");
        expect(drafts.get(draftKey).error, `${code}/${label}`).toBe(blockedNote);
        expect(h.promptRequests(), `${code}/${label}`).toHaveLength(1);
        const pasteOrKeys = h.requests.filter((req) => req.method === "pane.send_text" || req.method === "pane.send_input" || req.method === "agent.send_keys");
        expect(pasteOrKeys, `${code}/${label}`).toEqual([]);
      }
    }
  });

  it("refuses cleanly with zero paste or Enter keys when pane, connection, run, terminal, kind, or session (including nil to named) changes before fallback", async () => {
    const mutations: readonly [string, (state: PaneState) => void, string][] = [
      ["pane gone", (s) => void (s.exists = false), paneChangedTexts.paneGone],
      ["connection changed", (s) => void (s.connection += 1), runChangedText({ isAgent: true, kind: "agy" })],
      ["run changed", (s) => void (s.arrival += 1), runChangedText({ isAgent: true, kind: "agy" })],
      ["terminal changed", (s) => void (s.terminalID = "t2"), paneChangedTexts.otherProgram],
      ["agent exited", (s) => void (s.kind = ""), guardTexts.exited("agy")],
      ["kind changed", (s) => void (s.kind = "codex"), paneChangedTexts.changedAgent],
      ["session changed", (s) => void (s.session = "s2"), paneChangedTexts.changedAgent],
      ["session vanished", (s) => void (s.session = null), guardTexts.unchecked("agy")],
    ];
    for (const [label, mutate, expectedNote] of mutations) {
      const h = createHarness({
        events: true,
        screens: [idleScreen, idleScreen],
        promptError: new APIError("agent_blocked", "stale"),
        onRequest: (req, state) => {
          if (req.method === "agent.prompt") mutate(state);
        },
      });
      await expect(h.send("do not paste"), label).rejects.toThrow(expectedNote);
      const pasteOrKeys = h.requests.filter((req) => req.method === "pane.send_text" || req.method === "pane.send_input" || req.method === "agent.send_keys");
      expect(pasteOrKeys, label).toEqual([]);
    }

    // Session changing from nil to named must also refuse cleanly at pre-paste and pre-Return gates.
    const nilToNamed = createHarness({
      events: true,
      screens: [idleScreen, idleScreen],
      promptError: new APIError("agent_blocked", "stale"),
      onRequest: (req, state) => {
        if (req.method === "agent.prompt") state.session = "s-new";
      },
    });
    nilToNamed.state.session = null;
    await expect(nilToNamed.send("do not paste", { session: null })).rejects.toThrow(paneChangedTexts.changedAgent);
    expect(nilToNamed.requests.filter((req) => req.method === "pane.send_text" || req.method === "agent.send_keys")).toEqual([]);

    const nilToNamedBeforeReturn = createHarness({
      events: true,
      screens: [idleScreen, idleScreen, draftScreen("do not press enter")],
      promptError: new APIError("agent_blocked", "stale"),
      onRequest: (req, state) => {
        if (req.method === "pane.send_text") state.session = "s-new";
      },
    });
    nilToNamedBeforeReturn.state.session = null;
    await expect(nilToNamedBeforeReturn.send("do not press enter", { session: null })).rejects.toThrow(
      guardTexts.noReturn("agy", "another agent is in this pane now"),
    );
    expect(nilToNamedBeforeReturn.requests.filter((req) => req.method === "agent.send_keys")).toEqual([]);
  });

  it("always verifies post-paste screen before Enter, even when Herdr reports done, and withholds Enter on approval, empty box, or unreadable screen", async () => {
    // Stale blocked snapshot on post-paste check with pasted text visible still presses Enter.
    const cleanAfterPaste = createHarness({
      events: true,
      screens: [idleScreen, idleScreen, draftScreen("hello stale snapshot")],
      promptError: new APIError("agent_blocked", "stale"),
      onRequest: (req, state) => {
        if (req.method === "agent.prompt") {
          state.status = "blocked";
          state.inputPending = true;
        }
      },
    });
    await cleanAfterPaste.send("hello stale snapshot");
    expect(cleanAfterPaste.methods).toEqual(["pane.read", "agent.prompt", "pane.read", "pane.send_text", "pane.read", "agent.send_keys Enter"]);

    // Approval prompt appearing after paste while Herdr still reports done (not blocked) withholds Enter.
    const approvalWhileDone = createHarness({
      events: true,
      status: "done",
      screens: [idleScreen, idleScreen, questionFixture("create-file-ask")],
      promptError: new APIError("agent_blocked", "stale"),
    });
    await expect(approvalWhileDone.send("stop on done approval")).rejects.toThrow(guardTexts.noReturn("agy", "agy is waiting for an answer now"));
    expect(approvalWhileDone.methods).toEqual(["pane.read", "agent.prompt", "pane.read", "pane.send_text", "pane.read"]);

    // Empty box after paste withholds Enter.
    const emptyAfterPaste = createHarness({
      events: true,
      status: "idle",
      screens: [idleScreen, idleScreen, idleScreen],
      promptError: new APIError("agent_blocked", "stale"),
    });
    await expect(emptyAfterPaste.send("empty box after paste")).rejects.toThrow(
      guardTexts.noReturn("agy", "agy's screen did not show the message in its box before its Return"),
    );
    expect(emptyAfterPaste.methods).toEqual(["pane.read", "agent.prompt", "pane.read", "pane.send_text", "pane.read"]);

    // Unreadable post-paste screen withholds Enter.
    const unreadAfterPaste = createHarness({
      events: true,
      status: "idle",
      screens: [idleScreen, idleScreen, null, null],
      promptError: new APIError("agent_blocked", "stale"),
    });
    await expect(unreadAfterPaste.send("unread after paste")).rejects.toThrow(
      guardTexts.noReturn("agy", "agy's screen did not show the message in its box before its Return"),
    );
    expect(unreadAfterPaste.requests.filter((req) => req.method === "agent.send_keys")).toEqual([]);
  });

  it("keeps non-agy agents (Claude and Codex) refusing agent_blocked and agent_input_pending with zero fallback", async () => {
    for (const kind of ["claude", "codex"] as const) {
      for (const code of ["agent_blocked", "agent_input_pending"] as const) {
        const calls: unknown[][] = [];
        let screenReads = 0;
        const site: SendSite = {
          writer: {
            prompt: async (pane, text) => {
              calls.push(["prompt", pane, text]);
              throw new APIError(code, "blocked");
            },
            sendInput: async (pane, text, keys) => void calls.push(["input", pane, text, keys]),
            sendText: async (pane, text) => void calls.push(["text", pane, text]),
            agentKeys: async (pane, keys) => void calls.push(["keys", pane, keys]),
          },
          fresh: async () => true,
          pane: () => ({ paneID: paneId, terminalID: "t1", agent: kind, agentStatus: "idle" }) as never,
          agent: () => ({ paneID: paneId, terminalID: "t1", agent: kind, agentStatus: "idle", agentSession: { source: `herdr:${kind}`, kind: "id", value: "s1" } }) as never,
          run: () => ({ connection: 1, arrival: 1 }),
          agyScreen: async () => {
            screenReads += 1;
            return idleScreen;
          },
        };
        const binding: SendBinding = { terminalID: "t1", isAgent: true, kind, session: "s1", run: { connection: 1, arrival: 1 } };
        await expect(sendBound(site, paneId, "hello", binding), `${kind}/${code}`).rejects.toThrow(blockedNote);
        expect(calls, `${kind}/${code}`).toEqual([["prompt", paneId, "hello"]]);
        expect(screenReads, `${kind}/${code}`).toBe(0);
      }
    }
  });
});
