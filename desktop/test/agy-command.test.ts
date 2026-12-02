// Slash commands sent from Chat to an Antigravity CLI pane:
// - treated as a command chip (not a pending bubble), reaching the CLI the same way as before;
// - a command recorded in the conversation file (/compact) shows once from the transcript while its chip gives way;
// - right after Return, the pane's screen is read with the model pick's bound (8 reads, 250 ms pause):
//   (a) an open view (a `└ ` row under the box's lower rule and a hint row ending in `esc Close` just above the last row)
//       is read as the answer (drawn with Claude Code's command output row) and closed with one Esc;
//   (b) a new `> <command name>` and `⎿` row above the box gives the text after `⎿`;
//   (c) neither gives "Command sent" with "Show the terminal";
// - an answer lives only in memory, sits under its chip at the tail, survives the chip's 10-minute end while still last,
//   and goes on a newer turn, the next sent message, or closing Chat;
// - before any send to an Antigravity CLI pane, an open view is closed with one Esc; Esc is never pressed on any screen
//   lacking both marks of an open view.

import { readFileSync } from "node:fs";
import path from "node:path";

import { beforeEach, describe, expect, it, vi } from "vitest";

import {
  agyCommandResults,
  agyViewHintRow,
  agyViewOpenText,
  agyViewStillOpenText,
  newAgyCommandResult,
  readAgyView,
} from "../src/shared/agy-input";
import { isSlashCommand, sendsAsCommand } from "../src/shared/slash-command";
import { AntigravityTranscriptParser } from "../src/shared/chat/agents/antigravity-parser";
import { ChatTimelineBuilder } from "../src/shared/chat/builder";
import { isCommandRow } from "../src/shared/chat/model";
import { driveModePick } from "../src/main/herdr/mode-pick";
import {
  commandAnswerDeadlineMs,
  dismissAgyViewIfOpen,
  pasteEnd,
  pasteStart,
  readAgyCommandAnswer,
  sendBound,
  type AgyEscBudget,
  type SendSite,
} from "../src/main/herdr/send";
import { promptReadLines } from "../src/shared/prompt/matcher";
import { decodeSessionTopology } from "../src/main/herdr/wire";
import type { HostView, SendReceipt } from "../src/shared/ipc-contract";
import type { SendBinding } from "../src/shared/send-binding";
import type { SidebarRow } from "../src/shared/sidebar-model";
import { CommandRows, commandAnswerCall, commandRowMs, sendCommandRow, showsUnavailableCommands, unansweredCommands } from "../src/renderer/chat/command-rows";
import { HookHost, find } from "./support/fake-hooks";

const registered = vi.hoisted(() => ({ handles: new Map<string, (...args: unknown[]) => unknown>() }));
vi.mock("electron", () => ({
  ipcMain: {
    handle: (channel: string, listener: (...args: unknown[]) => unknown) => registered.handles.set(channel, listener),
    on: () => undefined,
  },
}));

vi.mock("react", async (importOriginal) => {
  const actual = await importOriginal<typeof import("react")>();
  const { fakeReact } = await import("./support/fake-hooks");
  return { ...actual, ...fakeReact, default: { ...actual, ...fakeReact } };
});

const { registerIpc, agyConfirmReads } = await import("../src/main/ipc");
const { APP_ORIGIN } = await import("../src/main/protocol");
const { IPC } = await import("../src/shared/ipc-contract");
const { parseCatalog } = await import("../src/shared/model-catalog");
const { Composer } = await import("../src/renderer/components/MainPane");
const { composerDrafts } = await import("../src/renderer/components/composer-drafts");
const { pendingMessages } = await import("../src/renderer/chat/chat-state");
const { commandRows } = await import("../src/renderer/chat/command-rows");

const event = { senderFrame: { url: APP_ORIGIN }, sender: { id: 1 } };
const idleFixture = (name: string): string => readFileSync(path.join(__dirname, "fixtures/agy-input", `${name}.txt`), "utf8");
const questionFixture = (name: string): string => readFileSync(path.join(__dirname, "fixtures/antigravity", `${name}.txt`), "utf8");
const modelsFixture = (): string => readFileSync(path.join(__dirname, "..", "fixtures", "agy", "models-1.5.14.txt"), "utf8");

// MARK: - Invented fixtures matching the live sample shapes and widths (119 and 201 columns)

const rightRow = (left: string, right: string, width: number): string =>
  left + " ".repeat(Math.max(2, width - left.length - Array.from(right).length)) + right;

/** 119-column Context Usage view (one turn done; figures invented; no environment-setting row). */
const contextView119Body = [
  "◉ ◉ ◉ ◉ ◉ ◉ ◉ ◉ ◉ □ □ □ □ □ □ □ □ □ □ □ □ □ □      Gemini 4 Hydrogen (Medium) · 51.2k/1.0M tokens (5.1%)",
  "□ □ □ □ □ □ □ □ □ □ □ □ □ □ □ □ □ □ □ □ □ □ □      Token usage by category",
  "□ □ □ □ □ □ □ □ □ □ □ □ □ □ □ □ □ □ □ □ □ □ □      ◉ User messages: 420 tokens (0.0%)",
  "□ □ □ □ □ □ □ □ □ □ □ □ □ □ □ □ □ □ □ □ □ □ □      ◉ Agent responses: 1.2k tokens (0.1%)",
  "□ □ □ □ □ □ □ □ □ □ □ □ □ □ □ □ □ □ □ □ □ □ □      ◉ Tool calls: 800 tokens (0.1%)",
  "□ □ □ □ □ □ □ □ □ □ □ □ □ □ □ □ □ □ □ □ □ □ □      ⛁ System prompt: 6.4k tokens (0.6%)",
  "□ □ □ □ □ □ □ □ □ □ □ □ □ □ □ □ □ □ □ □ □ □ □      ⛁ System tools: 9.2k tokens (0.9%)",
  "□ □ □ □ □ □ □ □ □ □ □ □ □ □ □ □ □ □ □ □ □ □ □      ⛁ Skills: 14.5k tokens (1.5%)",
  "□ □ □ □ □ □ □ □ □ □ □ □ □ □ □ □ □ □ □ □ □ □ □      ⛁ Subagents: 910 tokens (0.1%)",
  "□ □ □ □ □ □ □ □ □ □ □ □ □ □ □ □ □ □ □ □ □ □ □      □ Free space: 948.8k (94.9%)",
  "",
  "",
  "Related: /artifact · /skill · /rewind",
];

const contextView119 = [
  "─".repeat(119),
  ">",
  "─".repeat(119),
  "└ Context Usage",
  ...contextView119Body,
  "  ↑/↓ Scroll · pgup/pgdown Page · ctrl+end Bottom · ctrl+home Top · esc Close",
  rightRow("", "auto · Gemini 4 Hydrogen · medium", 119),
].join("\n");

/** 201-column Context Usage view (new session, no turn yet; figures invented; no environment-setting row). */
const grid40 = Array.from({ length: 40 }, () => "□").join(" ");
const contextView201Body = [
  `${grid40}     Gemini 4 Hydrogen (Low) · 0/1.0M tokens (0.0%)`,
  `${grid40}     Estimated usage (awaiting generation)`,
  `${grid40}     ◉ User messages: 0 tokens (0.0%)`,
  `${grid40}     ◉ Agent responses: 0 tokens (0.0%)`,
  `${grid40}     ◉ Tool calls: 0 tokens (0.0%)`,
  `${grid40}     □ Free space: 1.0M (100.0%)`,
  "",
  "",
  "Related: /artifact · /skill · /rewind",
];

const contextView201 = [
  "─".repeat(201),
  ">",
  "─".repeat(201),
  "└ Context Usage",
  ...contextView201Body,
  "  ↑/↓ Scroll · pgup/pgdown Page · ctrl+end Bottom · ctrl+home Top · esc Close",
  rightRow("", "auto · Gemini 4 Hydrogen · low", 201),
].join("\n");

/** Idle screen after `/model` set the model, with a notice above the box (201 columns, invented text). */
const modelSetScreen = [
  "> /model",
  "  ⎿  Model set to Gemini 4 Hydrogen (Medium)",
  "",
  "",
  " ┃ A new release is ready for this workspace.",
  " ┃ All standard models are available with normal limits.",
  " ┃ esc to dismiss",
  "─".repeat(201),
  ">",
  "─".repeat(201),
  rightRow("? for shortcuts", "auto · Gemini 4 Hydrogen · medium", 201),
].join("\n");

/** Idle screen with a notice carrying "esc to dismiss" above the box, no command output. */
const noticeAboveBoxScreen = [
  " ┃ A notice from the CLI (invented text).",
  " ┃ Its second line.",
  " ┃ esc to dismiss",
  "─".repeat(119),
  ">",
  "─".repeat(119),
  rightRow("? for shortcuts", "auto · Gemini 4 Hydrogen · medium", 119),
].join("\n");

/** Open slash list under a typed `/compact` (201 columns, invented notice). */
const compactTypedListScreen = [
  "| A notice from the CLI (invented text).",
  "| Its second line.",
  "  esc to dismiss",
  "─".repeat(201),
  "> /compact",
  "─".repeat(201),
  "> /compact  Compact the conversation now (summarize history to free up the context window).",
  "",
  "  ↑/↓ Navigate · enter Select · tab Complete",
  rightRow("esc to cancel", "auto · Gemini 4 Neon · high", 201),
].join("\n");

/** Open model list under a typed `/model <id>` (201 columns, invented notice). */
const modelTypedListScreen = [
  "| A notice from the CLI (invented text).",
  "| Its second line.",
  "  esc to dismiss",
  "─".repeat(201),
  "> /model gemini-4-hydrogen-high",
  "─".repeat(201),
  "> Gemini 4 Hydrogen (High)    gemini-4-hydrogen-high",
  "",
  "  ↑/↓ Navigate · enter Select · tab Complete",
  rightRow("esc to cancel", "auto · Gemini 4 Neon · high", 201),
].join("\n");

/** Screen with `esc Close` inside a message above the box, and no `└ ` row under the box. */
const escCloseInMessageScreen = [
  "> How do I dismiss the dialog?",
  "Press esc Close",
  "─".repeat(119),
  ">",
  "─".repeat(119),
  rightRow("? for shortcuts", "auto · Gemini 4 Hydrogen · medium", 119),
].join("\n");

/** Screen with a `└ ` row under the box, but no `esc Close` hint row above the last row. */
const cornerWithoutHintScreen = [
  "─".repeat(119),
  ">",
  "─".repeat(119),
  "└ Context Usage",
  "Some body row",
  "  ↑/↓ Navigate · enter Select · tab Complete",
  rightRow("", "auto · Gemini 4 Hydrogen · medium", 119),
].join("\n");

/** Idle screen with no open view (119 columns). */
const idle119 = [
  "─".repeat(119),
  ">",
  "─".repeat(119),
  rightRow("? for shortcuts", "auto · Gemini 4 Hydrogen · medium", 119),
].join("\n");

// MARK: - Item 7: Esc only on an open view with both marks (written first)

describe("Esc only on an open view with both marks", () => {
  const nonViewScreens: readonly [string, string][] = [
    ["a running turn's screen", idleFixture("working")],
    ["a notice with esc to dismiss above the box", noticeAboveBoxScreen],
    ["a command approval question", questionFixture("command-ask")],
    ["a file creation question", questionFixture("create-file-ask")],
    ["a file edit question", questionFixture("edit-file-ask")],
    ["the folder trust question", questionFixture("trust-119")],
    ["the list open under typed /compact", compactTypedListScreen],
    ["the list open under typed /model", modelTypedListScreen],
    ["a screen with esc Close in a message's text and no └ row under the box", escCloseInMessageScreen],
    ["a screen with a └ row under the box and no esc Close hint row", cornerWithoutHintScreen],
    ["an empty screen", ""],
    ["a screen the read cannot place", "random terminal text\nwithout a box\n"],
    ["a truncated view missing the box above └ ", "└ Context Usage\nbody\n  ↑/↓ Scroll · esc Close\n" + rightRow("", "auto · Gemini 4 Hydrogen · medium", 119)],
  ];

  for (const [label, screen] of nonViewScreens) {
    it(`never matches as an open view and never presses Esc: ${label}`, async () => {
      expect(readAgyView(screen)).toBeNull();
      const keys: string[][] = [];
      let reads = 0;
      const result = await dismissAgyViewIfOpen(
        screen,
        async () => {
          reads += 1;
          return screen;
        },
        async () => {
          keys.push(["Escape"]);
        },
        () => null,
        async () => undefined,
      );
      expect(result.pressedEsc).toBe(false);
      expect(keys).toEqual([]);
      expect(reads).toBe(0);
    });
  }

  it("never presses Esc during sendBound on any non-view screen", async () => {
    for (const [label, screen] of nonViewScreens) {
      const keys: string[][] = [];
      const site: SendSite = {
        writer: {
          prompt: async () => undefined,
          sendInput: async () => undefined,
          sendText: async () => undefined,
          agentKeys: async (_pane, sent) => void keys.push([...sent]),
        },
        fresh: async () => true,
        pane: () => ({ paneID: "p1", terminalID: "t1", agent: "agy", agentStatus: "idle" }) as never,
        agent: () => ({ paneID: "p1", terminalID: "t1", agent: "agy", agentStatus: "idle", agentSession: { source: "herdr:agy", kind: "id", value: "s1" } }) as never,
        run: () => ({ connection: 1, arrival: 1 }),
        agyScreen: async () => screen,
      };
      const binding: SendBinding = { terminalID: "t1", isAgent: true, kind: "agy", session: "s1", run: { connection: 1, arrival: 1 } };
      await sendBound(site, "p1", "hello", binding).catch(() => undefined);
      expect(keys.filter((entry) => entry.includes("Escape")), label).toEqual([]);
    }
  });
});

// MARK: - Item 1: A command sent from the box is a command, not a bubble

describe("command routing for Antigravity CLI from the box", () => {
  let sentRequests: { text: string; binding: SendBinding; resolve: (r?: SendReceipt) => void; reject: (e: Error) => void }[] = [];

  beforeEach(() => {
    sentRequests = [];
    composerDrafts.clear();
    commandRows.clear();
    pendingMessages.clear();
    vi.stubGlobal("window", {
      herdrDesktop: {
        sendToPane: (_h: string, _p: string, text: string, binding: SendBinding) =>
          new Promise<SendReceipt | void>((resolve, reject) => sentRequests.push({ text, binding, resolve, reject })),
        copyText: () => undefined,
      },
    });
  });

  const flush = async (): Promise<void> => {
    for (let i = 0; i < 6; i += 1) await Promise.resolve();
  };

  function composerFor(agent: string, status = "idle") {
    const topology = decodeSessionTopology({
      version: "0.9.5",
      protocol: 22,
      workspaces: [],
      tabs: [],
      panes: [{ pane_id: "w1:p1", terminal_id: "t1", workspace_id: "w1", tab_id: "w1:t1", focused: false, agent, agent_status: status, revision: 1 }],
      layouts: [],
      agents: [{ pane_id: "w1:p1", agent, agent_status: status, agent_session: { source: `herdr:${agent}`, agent, kind: "id", value: "s-1" } }],
    });
    const host = { id: "mac-a", name: "Mac A", state: "connected", topology, run: { connection: 1, arrivals: { "w1:p1": 1 } } } as unknown as HostView;
    const row = { paneID: "w1:p1", name: "Work", workspaceLabel: "work", kind: agent, isAgent: true, status } as unknown as SidebarRow;
    const ui = new HookHost(Composer as (props: object) => unknown, { host, row });
    ui.render();
    const textarea = () => find(ui.tree, "textarea")!;
    return {
      type: (value: string) => (textarea().props["onChange"] as (e: unknown) => void)({ target: { value } }),
      enter: () =>
        (textarea().props["onKeyDown"] as (e: unknown) => void)({ key: "Enter", shiftKey: false, nativeEvent: { isComposing: false }, preventDefault: () => undefined }),
      value: () => textarea().props["value"],
      error: () => find(ui.tree, "span", "cmp-note-t")?.props["children"],
    };
  }

  it("sendsAsCommand treats slash command lines on agy like Claude Code and Codex, never paths or ordinary messages", () => {
    expect(sendsAsCommand("agy", "/context", 0, false)).toBe(true);
    expect(sendsAsCommand("agy", "/model gemini-4-hydrogen-medium", 0, false)).toBe(true);
    expect(sendsAsCommand("agy", "/compact", 0, false)).toBe(true);
    expect(sendsAsCommand("AGY", "/context", 0, false)).toBe(true);
    expect(sendsAsCommand("agy", "/Users/dev/notes.md", 0, true)).toBe(false);
    expect(sendsAsCommand("agy", "please explain this", 0, true)).toBe(false);
    expect(sendsAsCommand("agy", "/context\nmore", 0, true)).toBe(false);
    // Other agents keep their existing rules.
    expect(sendsAsCommand("claude", "/context", 0, false)).toBe(true);
    expect(sendsAsCommand("codex", "/compact", 0, false)).toBe(true);
    expect(sendsAsCommand("grok", "/compact", 0, true)).toBe(true);
    expect(sendsAsCommand("grok", "/compact", 0, false)).toBe(false);
    expect(sendsAsCommand("cursor", "/compact", 0, true)).toBe(false);
    expect(isSlashCommand("/context")).toBe(true);
  });

  it("on an agy pane, a command line shows as a chip with no pending bubble; an ordinary message stays a bubble", async () => {
    const b = composerFor("agy");
    b.type("/context");
    b.enter();
    expect(sentRequests.map((item) => item.text)).toEqual(["/context"]);
    expect(pendingMessages.forPane("mac-a/w1:p1")).toEqual([]);
    expect(commandRows.forPane("mac-a/w1:p1").map((row) => [row.text, row.state])).toEqual([["/context", "sending"]]);
    sentRequests[0]!.resolve({ check: null, commandAnswer: { kind: "view", text: contextView119Body.join("\n"), stillOpen: false } });
    await flush();
    const after = commandRows.forPane("mac-a/w1:p1");
    expect(after).toHaveLength(1);
    expect(after[0]!.state).toBe("sent");
    expect(after[0]!.answer).toEqual({ kind: "view", text: contextView119Body.join("\n"), stillOpen: false });
    expect(pendingMessages.forPane("mac-a/w1:p1")).toEqual([]);
    expect(b.value()).toBe("");

    // Sending an ordinary message creates a pending bubble as today and clears the earlier command answer.
    b.type("Summarize the module");
    b.enter();
    expect(pendingMessages.forPane("mac-a/w1:p1").map((msg) => msg.text)).toEqual(["Summarize the module"]);
    sentRequests[1]!.resolve({ check: null });
    await flush();
    expect(commandRows.forPane("mac-a/w1:p1")[0]?.answer).toBeUndefined();
  });

  it("sends the command line to agy using the exact paste + Enter route as today", async () => {
    const calls: unknown[][] = [];
    const screens = [idle119, contextView119, idle119];
    let answer: unknown;
    let resolveAnswer!: () => void;
    const answered = new Promise<void>((resolve) => {
      resolveAnswer = resolve;
    });
    const site: SendSite = {
      writer: {
        prompt: async (_p, text) => void calls.push(["agent_prompt", text]),
        sendInput: async () => undefined,
        sendText: async (_p, text) => void calls.push(["send_text", text]),
        agentKeys: async (_p, keys) => void calls.push(["agent_keys", keys]),
      },
      fresh: async () => true,
      pane: () => ({ paneID: "p1", terminalID: "t1", agent: "agy", agentStatus: "idle" }) as never,
      agent: () => ({ paneID: "p1", terminalID: "t1", agent: "agy", agentStatus: "idle", agentSession: { source: "herdr:agy", kind: "id", value: "s1" } }) as never,
      run: () => ({ connection: 1, arrival: 1 }),
      agyScreen: async () => screens.shift() ?? idle119,
      agyPause: async () => undefined,
      commandAnswer: (found) => {
        answer = found;
        resolveAnswer();
      },
    };
    const binding: SendBinding = { terminalID: "t1", isAgent: true, kind: "agy", session: "s1", run: { connection: 1, arrival: 1 } };
    await sendBound(site, "p1", "/context", binding);
    await answered;
    expect(calls).toEqual([
      ["send_text", `${pasteStart}/context${pasteEnd}`],
      ["agent_keys", ["Enter"]],
      ["agent_keys", ["Escape"]],
    ]);
    expect(answer).toEqual({ kind: "view", text: contextView119Body.join("\n"), stillOpen: false });
  });
});

// MARK: - Items 3 & 5: Outcomes (a), (b), (c) and view closing

describe("reading the screen answer after an Antigravity CLI command", () => {
  it("outcome (a) at 119 columns: exact view rows, title is the command, one Esc closes it, Claude Code row draws it", async () => {
    const parsed = readAgyView(contextView119);
    expect(parsed).not.toBeNull();
    expect(parsed!.rows).toEqual(contextView119Body);

    const keys: string[][] = [];
    const screens = [contextView119, idle119];
    let readCount = 0;
    const answer = await readAgyCommandAnswer({
      command: "/context",
      beforeScreen: idle119,
      read: async () => {
        readCount += 1;
        return screens.shift() ?? idle119;
      },
      pressEsc: async () => void keys.push(["Escape"]),
      check: () => null,
      pause: async () => undefined,
      maxReads: agyConfirmReads,
    });
    expect(answer).toEqual({ kind: "view", text: contextView119Body.join("\n"), stillOpen: false });
    expect(keys).toEqual([["Escape"]]);
    expect(readCount).toBe(2);

    // Builds a Claude Code command row titled with the command and holding the exact view text.
    const row = { id: "cmd-1", text: "/context", state: "sent" as const, at: 1_000, answer: answer! };
    const call = commandAnswerCall(row)!;
    expect(isCommandRow(call)).toBe(true);
    expect(call.target).toBe("/context");
    expect(call.detail).toEqual({ type: "text", text: contextView119Body.join("\n") });
  });

  it("outcome (a) at 201 columns: exact view rows, trailing blank rows dropped, one Esc closes it", async () => {
    const withTrailingBlanks = [
      "─".repeat(201),
      ">",
      "─".repeat(201),
      "└ Context Usage",
      ...contextView201Body,
      "",
      "   ",
      "  ↑/↓ Scroll · pgup/pgdown Page · ctrl+end Bottom · ctrl+home Top · esc Close",
      rightRow("", "auto · Gemini 4 Hydrogen · low", 201),
    ].join("\n");
    expect(readAgyView(contextView201)?.rows).toEqual(contextView201Body);
    expect(readAgyView(withTrailingBlanks)?.rows).toEqual(contextView201Body);

    const keys: string[][] = [];
    const screens = [contextView201, idle119];
    const answer = await readAgyCommandAnswer({
      command: "/context",
      beforeScreen: idle119,
      read: async () => screens.shift() ?? idle119,
      pressEsc: async () => void keys.push(["Escape"]),
      check: () => null,
      pause: async () => undefined,
      maxReads: agyConfirmReads,
    });
    expect(answer).toEqual({ kind: "view", text: contextView201Body.join("\n"), stillOpen: false });
    expect(keys).toEqual([["Escape"]]);
  });

  it("outcome (a) when the view does not close: one Esc only, stillOpen is true", async () => {
    const keys: string[][] = [];
    const answer = await readAgyCommandAnswer({
      command: "/context",
      beforeScreen: idle119,
      read: async () => contextView119,
      pressEsc: async () => void keys.push(["Escape"]),
      check: () => null,
      pause: async () => undefined,
      maxReads: agyConfirmReads,
    });
    expect(answer).toEqual({ kind: "view", text: contextView119Body.join("\n"), stillOpen: true });
    expect(keys).toEqual([["Escape"]]);
    expect(agyViewHintRow(contextView119)).toBe(true);
    expect(agyViewStillOpenText).toContain("still open in the terminal");
  });

  it("outcome (b): reads new `> /model` and `⎿` answer above the box; pre-existing rows give nothing", async () => {
    expect(agyCommandResults(modelSetScreen, "/model gemini-4-hydrogen-medium")).toEqual(["Model set to Gemini 4 Hydrogen (Medium)"]);
    expect(newAgyCommandResult(idle119, modelSetScreen, "/model gemini-4-hydrogen-medium")).toBe("Model set to Gemini 4 Hydrogen (Medium)");
    // Rows that were already on the screen before the send give nothing.
    expect(newAgyCommandResult(modelSetScreen, modelSetScreen, "/model gemini-4-hydrogen-medium")).toBeNull();

    // Multi-line answer after `⎿`.
    const multiLineScreen = [
      "> /status",
      "  ⎿  Session active",
      "     Mode: auto",
      "",
      "─".repeat(119),
      ">",
      "─".repeat(119),
      rightRow("? for shortcuts", "auto · Gemini 4 Hydrogen · medium", 119),
    ].join("\n");
    expect(agyCommandResults(multiLineScreen, "/status")).toEqual(["Session active\nMode: auto"]);

    // Indented echoed command rows stop continuation of the earlier result.
    const indentedBefore = [
      "  > /model",
      "    ⎿ Model set to Gemini 4 Neon (High)",
      "─".repeat(201),
      ">",
      "─".repeat(201),
      rightRow("? for shortcuts", "auto · Gemini 4 Neon · high", 201),
    ].join("\n");
    const indentedAfter = [
      "  > /model",
      "    ⎿ Model set to Gemini 4 Neon (High)",
      "  > /model gemini-4-argon-high",
      "    ⎿ Model set to Gemini 4 Argon (High)",
      "      Applied to next turn",
      "─".repeat(201),
      ">",
      "─".repeat(201),
      rightRow("? for shortcuts", "auto · Gemini 4 Argon · high", 201),
    ].join("\n");
    expect(newAgyCommandResult(indentedBefore, indentedAfter, "/model gemini-4-argon-high")).toBe(
      "Model set to Gemini 4 Argon (High)\nApplied to next turn",
    );

    const keys: string[][] = [];
    const answer = await readAgyCommandAnswer({
      command: "/model gemini-4-hydrogen-medium",
      beforeScreen: idle119,
      read: async () => modelSetScreen,
      pressEsc: async () => void keys.push(["Escape"]),
      check: () => null,
      pause: async () => undefined,
      maxReads: agyConfirmReads,
    });
    expect(answer).toEqual({ kind: "inline", text: "Model set to Gemini 4 Hydrogen (Medium)" });
    expect(keys).toEqual([]);

    // Same screen before and after: returns outcome (c) after the bound, no stale answer.
    let staleReads = 0;
    const stale = await readAgyCommandAnswer({
      command: "/model gemini-4-hydrogen-medium",
      beforeScreen: modelSetScreen,
      read: async () => {
        staleReads += 1;
        return modelSetScreen;
      },
      pressEsc: async () => void keys.push(["Escape"]),
      check: () => null,
      pause: async () => undefined,
      maxReads: agyConfirmReads,
    });
    expect(stale).toEqual({ kind: "none" });
    expect(staleReads).toBe(agyConfirmReads);
    expect(keys).toEqual([]);
  });

  it("outcome (c): neither view nor inline result within the bound gives none with no Esc", async () => {
    const keys: string[][] = [];
    let reads = 0;
    let pauses = 0;
    const answer = await readAgyCommandAnswer({
      command: "/help",
      beforeScreen: idle119,
      read: async () => {
        reads += 1;
        return idle119;
      },
      pressEsc: async () => void keys.push(["Escape"]),
      check: () => null,
      pause: async () => {
        pauses += 1;
      },
      maxReads: agyConfirmReads,
    });
    expect(answer).toEqual({ kind: "none" });
    expect(reads).toBe(agyConfirmReads);
    expect(pauses).toBe(agyConfirmReads - 1);
    expect(keys).toEqual([]);
  });
});

// MARK: - Item 6: Never send into an open view across send paths

describe("never send into an open view", () => {
  function agySendSite(screens: string[]) {
    const calls: unknown[][] = [];
    let reads = 0;
    const site: SendSite = {
      writer: {
        prompt: async (_p, text) => void calls.push(["agent_prompt", text]),
        sendInput: async () => undefined,
        sendText: async (_p, text) => void calls.push(["send_text", text]),
        agentKeys: async (_p, keys) => void calls.push(["agent_keys", keys]),
      },
      fresh: async () => true,
      pane: () => ({ paneID: "p1", terminalID: "t1", agent: "agy", agentStatus: "idle" }) as never,
      agent: () => ({ paneID: "p1", terminalID: "t1", agent: "agy", agentStatus: "idle", agentSession: { source: "herdr:agy", kind: "id", value: "s1" } }) as never,
      run: () => ({ connection: 1, arrival: 1 }),
      agyScreen: async () => {
        reads += 1;
        return screens.length > 1 ? screens.shift()! : screens[0]!;
      },
      agyPause: async () => undefined,
    };
    const binding: SendBinding = { terminalID: "t1", isAgent: true, kind: "agy", session: "s1", run: { connection: 1, arrival: 1 } };
    return { site, binding, calls, reads: () => reads };
  }

  it("ordinary message while a view is open: presses Esc once, re-reads, then sends", async () => {
    const { site, binding, calls, reads } = agySendSite([contextView119, idle119]);
    await sendBound(site, "p1", "fix the parser", binding);
    expect(reads()).toBe(2);
    expect(calls).toEqual([
      ["agent_keys", ["Escape"]],
      ["agent_prompt", "fix the parser"],
    ]);
  });

  it("ordinary message while a view stays open: one Esc only, no send, exact refusal note", async () => {
    const { site, binding, calls } = agySendSite([contextView119, contextView119, contextView119]);
    await expect(sendBound(site, "p1", "fix the parser", binding)).rejects.toThrow(agyViewOpenText);
    expect(calls).toEqual([["agent_keys", ["Escape"]]]);
  });

  it("ordinary message with no view open: zero Esc and the same single read as on main", async () => {
    const { site, binding, calls, reads } = agySendSite([idle119]);
    await sendBound(site, "p1", "fix the parser", binding);
    expect(reads()).toBe(1);
    expect(calls).toEqual([["agent_prompt", "fix the parser"]]);
  });

  it("mode change (Permissions pick) on agy closes an open view once before cycling, and refuses if it stays open", async () => {
    const planScreen = ["─".repeat(119), ">", "─".repeat(119), rightRow("? for shortcuts", "plan · Gemini 4 Hydrogen · medium", 119)].join("\n");
    const keys: string[][] = [];
    const screens = [contextView119, idle119, idle119, planScreen];
    const done = await driveModePick(
      {
        read: async () => screens.shift() ?? planScreen,
        type: async () => undefined,
        keys: async (sent) => void keys.push([...sent]),
        check: () => null,
        wait: async () => undefined,
      },
      "agy",
      "plan",
    );
    expect(done.result).toEqual({ type: "set", mode: "plan" });
    expect(keys).toEqual([["Escape"], ["BTab"]]);

    // Stuck view: one Esc only, refused with the exact note, no Shift+Tab.
    const stuckKeys: string[][] = [];
    const stuck = await driveModePick(
      {
        read: async () => contextView119,
        type: async () => undefined,
        keys: async (sent) => void stuckKeys.push([...sent]),
        check: () => null,
        wait: async () => undefined,
      },
      "agy",
      "plan",
    );
    expect(stuck.result).toEqual({ type: "refused", note: agyViewOpenText, mode: null });
    expect(stuckKeys).toEqual([["Escape"]]);
  });

  it("IPC modelPick and context-card Compact on agy close an open view once, and refuse if it stays open", async () => {
    registered.handles.clear();
    const parsed = parseCatalog("agy", modelsFixture());
    if (!parsed.ok) throw new Error(parsed.reason);
    let viewOpen = true;
    let stuck = false;
    let draft = "";
    let level = "low";
    const writes: unknown[][] = [];
    const screenNow = (): string => {
      if (viewOpen) return contextView119;
      return ["─".repeat(119), draft === "" ? ">" : `> ${draft}`, "─".repeat(119), rightRow(draft === "" ? "? for shortcuts" : "", `auto · Gemini 4 Hydrogen · ${level}`, 119)].join("\n");
    };
    const backend = {
      prompt: async () => undefined,
      sendInput: async () => undefined,
      sendText: async (_p: string, text: string) => {
        writes.push(["send_text", text]);
        draft = text;
      },
      agentKeys: async (_p: string, keys: readonly string[]) => {
        writes.push(["agent_keys", [...keys]]);
        if (keys.includes("Escape") && !stuck) viewOpen = false;
        if (keys.includes("Enter")) {
          if (draft === "/model gemini-4-hydrogen-medium") level = "medium";
          draft = "";
        }
      },
      promptIO: () => ({
        paneRead: async () => screenNow(),
        paneSendKeys: async (_p: string, keys: readonly string[]) => {
          writes.push(["pane_keys", [...keys]]);
          if (keys.includes("Escape") && !stuck) viewOpen = false;
        },
      }),
    };
    const pane = { paneID: "p1", terminalID: "t1", agent: "agy", agentStatus: "idle" };
    const agent = { paneID: "p1", terminalID: "t1", agent: "agy", agentStatus: "idle", agentSession: { source: "herdr:agy", kind: "id", value: "s1" } };
    registerIpc({
      info: { version: "0", platform: "darwin" },
      hosts: {
        list: () => [],
        refreshAll: async () => undefined,
        refresh: async () => undefined,
        fresh: async () => true,
        backend: () => backend,
        pane: () => pane,
        agent: () => agent,
        run: () => ({ connection: 1, arrival: 1 }),
      },
      prompts: { sendRead: async () => screenNow() },
      modelCatalogs: { settled: async () => ({ models: parsed.models, loading: false, readAt: 1, error: null }) },
      pickSettleMs: 0,
      chat: {},
      terminals: {},
    } as never);
    const binding: SendBinding = { terminalID: "t1", isAgent: true, kind: "agy", session: "s1", run: { connection: 1, arrival: 1 } };

    // Model pick with an open view that closes on one Esc: succeeds.
    const modelPick = registered.handles.get(IPC.modelPick)!;
    const picked = await modelPick(event, "h1", "p1", { agent: "agy", model: "gemini-4-hydrogen-medium", effort: null }, binding);
    expect(picked).toMatchObject({ type: "agy", confirmed: true });
    expect(writes.filter((entry) => entry[0] === "agent_keys" && (entry[1] as string[]).includes("Escape"))).toHaveLength(1);

    // Context-card Compact with an open view that closes on one Esc: succeeds.
    viewOpen = true;
    writes.length = 0;
    const paneSend = registered.handles.get(IPC.paneSend)!;
    await paneSend(event, "h1", "p1", "/compact", { ...binding, atPromptOnly: true });
    expect(writes.filter((entry) => entry[0] === "agent_keys" && (entry[1] as string[]).includes("Escape"))).toHaveLength(1);

    // Stuck view on Compact: one Esc only, refused with exact note, nothing typed.
    viewOpen = true;
    stuck = true;
    writes.length = 0;
    await expect(paneSend(event, "h1", "p1", "/compact", { ...binding, atPromptOnly: true })).rejects.toThrow(agyViewOpenText);
    expect(writes).toEqual([["agent_keys", ["Escape"]]]);
  });
});

// MARK: - Items 2 & 4: Answer lifecycle, memory-only state, and `/compact` giving way

describe("answer lifecycle and /compact deduplication", () => {
  function agyTimeline(steps: readonly Record<string, unknown>[]) {
    const parser = new AntigravityTranscriptParser();
    const builder = new ChatTimelineBuilder();
    for (const step of steps) {
      const parsed = parser.parse(JSON.stringify(step));
      if (parsed !== null) builder.apply(parsed.events);
    }
    return builder.timeline;
  }

  it("/compact sent from the box: transcript shows user message + Compacted once, and the chip gives way", () => {
    const t0 = "2026-11-30T10:00:00.000Z";
    const t1 = "2026-11-30T10:00:02.000Z";
    const sentAt = Date.parse(t0);
    const rows = new CommandRows();
    const id = rows.add("h/p1", "/compact", sentAt);
    rows.sent("h/p1", id, { kind: "none" });

    // Before the conversation file updates, the chip is shown.
    const before = agyTimeline([]);
    expect(unansweredCommands(rows.forPane("h/p1", sentAt), before, sentAt).map((r) => r.text)).toEqual(["/compact"]);

    // Once the conversation file records USER_INPUT "/compact" and CHECKPOINT DONE, what Chat shows stays and the chip gives way.
    const after = agyTimeline([
      { step_index: 0, type: "USER_INPUT", source: "USER_EXPLICIT", content: "/compact", created_at: t0 },
      { step_index: 1, type: "CHECKPOINT", status: "DONE", created_at: t1 },
    ]);
    expect(after.turns).toHaveLength(1);
    expect(after.turns[0]!.items.map((item) => item.type)).toEqual(["user", "notice"]);
    expect(unansweredCommands(rows.forPane("h/p1", sentAt), after, sentAt, true)).toEqual([]);
  });

  it("an answer goes with its chip at the 10-minute chip limit, on a newer turn, on the next message, or on Chat close", async () => {
    const t0 = "2026-11-30T10:00:00.000Z";
    const t1 = "2026-11-30T10:15:00.000Z";
    const sentAt = Date.parse(t0) + 10_000;
    const rows = new CommandRows();
    const initial = agyTimeline([
      { step_index: 0, type: "USER_INPUT", source: "USER_EXPLICIT", content: "Hello", created_at: t0 },
      { step_index: 1, type: "PLANNER_RESPONSE", status: "DONE", content: "Hi.", created_at: t0 },
    ]);
    rows.observeTimeline("h/p1", initial);
    const id = rows.add("h/p1", "/context", sentAt);
    rows.sent("h/p1", id, { kind: "view", text: contextView119Body.join("\n"), stillOpen: false });

    // Shown with its answer within its ten minutes; past them, gone with its answer even while still the last thing.
    expect(unansweredCommands(rows.forPane("h/p1", sentAt), initial, sentAt)[0]!.answer).toEqual({ kind: "view", text: contextView119Body.join("\n"), stillOpen: false });
    const later = sentAt + commandRowMs + 60_000;
    const kept = unansweredCommands(rows.forPane("h/p1", later), initial, later);
    expect(kept).toEqual([]);

    // A newer turn starts in the conversation: the answer goes (and the expired chip goes with it).
    const nextTurn = agyTimeline([
      { step_index: 0, type: "USER_INPUT", source: "USER_EXPLICIT", content: "Hello", created_at: t0 },
      { step_index: 1, type: "PLANNER_RESPONSE", status: "DONE", content: "Hi.", created_at: t0 },
      { step_index: 2, type: "USER_INPUT", source: "USER_EXPLICIT", content: "Next task", created_at: t1 },
    ]);
    expect(unansweredCommands(rows.forPane("h/p1", later), nextTurn, later)).toEqual([]);

    // Next message sent or Chat closed: clearAnswers removes the answer from memory immediately.
    const freshRows = new CommandRows();
    await sendCommandRow(
      async () => ({ check: null, commandAnswer: { kind: "inline", text: "Model set to Gemini 4 Hydrogen (Medium)" } }),
      "h",
      "p1",
      "/model gemini-4-hydrogen-medium",
      freshRows,
    );
    expect(freshRows.forPane("h/p1")[0]?.answer).toEqual({ kind: "inline", text: "Model set to Gemini 4 Hydrogen (Medium)" });
    freshRows.clearAnswers("h/p1");
    expect(freshRows.forPane("h/p1")[0]?.answer).toBeUndefined();
  });
});

// MARK: - During-turn views, one-Esc budget, async box-free answer reads, same-window diff, and agent scoping

describe("during-turn open views, one-Esc budget, non-blocking answer reads, and riders", () => {
  /** View open while a turn runs (201 columns, invented numbers, environment-setting row omitted). */
  const contextViewDuringTurnBody = [
    "□ □ □ □ □ □ □ □ □ □ □ □ □ □ □ □ □ □ □ □     Gemini 4 Hydrogen (Low) · 0/1.0M tokens (0.0%)",
    "□ □ □ □ □ □ □ □ □ □ □ □ □ □ □ □ □ □ □ □     Estimated usage (awaiting generation)",
    "□ □ □ □ □ □ □ □ □ □ □ □ □ □ □ □ □ □ □ □     ◉ User messages: 0 tokens (0.0%)",
    "□ □ □ □ □ □ □ □ □ □ □ □ □ □ □ □ □ □ □ □     ◉ Agent responses: 0 tokens (0.0%)",
    "□ □ □ □ □ □ □ □ □ □ □ □ □ □ □ □ □ □ □ □     □ Free space: 1.0M (100.0%)",
    "",
    "",
    "Related: /artifact · /skill · /rewind",
  ];

  const contextViewDuringTurn201 = [
    "  A line of the answer being written.",
    "",
    "⣽  Generating...",
    "─".repeat(201),
    ">",
    "─".repeat(201),
    "└ Context Usage",
    ...contextViewDuringTurnBody,
    "  ↑/↓ Scroll · pgup/pgdown Page · ctrl+end Bottom · ctrl+home Top · esc Close",
    rightRow("esc to cancel", "auto · Gemini 4 Hydrogen · low", 201),
  ].join("\n");

  const workingNoViewScreen = [
    "  Working on the request.",
    "⣽  Generating...",
    "─".repeat(201),
    ">",
    "─".repeat(201),
    rightRow("esc to cancel", "auto · Gemini 4 Hydrogen · low", 201),
  ].join("\n");

  it("classifies a view open while a turn runs as kind 'running' with rows and presses zero Esc", async () => {
    const parsed = readAgyView(contextViewDuringTurn201);
    expect(parsed).toEqual({
      kind: "running",
      header: "Context Usage",
      rows: contextViewDuringTurnBody,
      text: contextViewDuringTurnBody.join("\n"),
    });
    expect(readAgyView(contextView119)?.kind).toBe("idle");
    expect(readAgyView(contextView201)?.kind).toBe("idle");

    const keys: string[][] = [];
    let reads = 0;
    const dismissed = await dismissAgyViewIfOpen(
      contextViewDuringTurn201,
      async () => {
        reads += 1;
        return contextViewDuringTurn201;
      },
      async () => void keys.push(["Escape"]),
      () => null,
      async () => undefined,
    );
    expect(dismissed.closed).toBe(false);
    expect(dismissed.pressedEsc).toBe(false);
    expect(dismissed.refused).toBe(agyViewOpenText);
    expect(keys).toEqual([]);
    expect(reads).toBe(0);
  });

  it("never sends a message, command, Compact, Model pick, or mode change into a view open during a turn (zero Esc)", async () => {
    // 1. Ordinary message and box slash command while working with open view: 1 read, 0 Esc, nothing sent.
    for (const payload of ["hello while working", "/context"]) {
      const writes: [string, unknown][] = [];
      let reads = 0;
      const site: SendSite = {
        writer: {
          prompt: async (_p, text) => void writes.push(["agent_prompt", text]),
          sendInput: async () => undefined,
          sendText: async (_p, text) => void writes.push(["send_text", text]),
          agentKeys: async (_p, keys) => void writes.push(["agent_keys", [...keys]]),
        },
        fresh: async () => true,
        pane: () => ({ paneID: "p1", terminalID: "t1", agent: "agy", agentStatus: "working" }) as never,
        agent: () => ({ paneID: "p1", terminalID: "t1", agent: "agy", agentStatus: "working", agentSession: { source: "herdr:agy", kind: "id", value: "s1" } }) as never,
        run: () => ({ connection: 1, arrival: 1 }),
        agyScreen: async () => {
          reads += 1;
          return contextViewDuringTurn201;
        },
      };
      const binding: SendBinding = { terminalID: "t1", isAgent: true, kind: "agy", session: "s1", run: { connection: 1, arrival: 1 } };
      await expect(sendBound(site, "p1", payload, binding)).rejects.toThrow(agyViewOpenText);
      expect(reads).toBe(1);
      expect(writes).toEqual([]);
    }

    // 2. Working turn with no view: sent as before with 1 screen read.
    {
      const writes: [string, unknown][] = [];
      let reads = 0;
      const site: SendSite = {
        writer: {
          prompt: async (_p, text) => void writes.push(["agent_prompt", text]),
          sendInput: async () => undefined,
          sendText: async (_p, text) => void writes.push(["send_text", text]),
          agentKeys: async (_p, keys) => void writes.push(["agent_keys", [...keys]]),
        },
        fresh: async () => true,
        pane: () => ({ paneID: "p1", terminalID: "t1", agent: "agy", agentStatus: "working" }) as never,
        agent: () => ({ paneID: "p1", terminalID: "t1", agent: "agy", agentStatus: "working", agentSession: { source: "herdr:agy", kind: "id", value: "s1" } }) as never,
        run: () => ({ connection: 1, arrival: 1 }),
        agyScreen: async () => {
          reads += 1;
          return workingNoViewScreen;
        },
      };
      const binding: SendBinding = { terminalID: "t1", isAgent: true, kind: "agy", session: "s1", run: { connection: 1, arrival: 1 } };
      await sendBound(site, "p1", "follow up", binding);
      expect(reads).toBe(1);
      expect(writes).toEqual([["agent_prompt", "follow up"]]);
    }

    // 3. Permissions mode change while open view during turn: 0 Esc, no Shift+Tab, exact note.
    {
      const keys: string[][] = [];
      const res = await driveModePick(
        {
          read: async () => contextViewDuringTurn201,
          type: async () => undefined,
          keys: async (k: readonly string[]) => void keys.push([...k]),
          check: () => null,
          wait: async () => undefined,
        },
        "agy",
        "plan",
      );
      expect(res.result).toMatchObject({ type: "refused", note: agyViewOpenText });
      expect(keys).toEqual([]);
    }

    // 4. Compact and Model pick while screen shows running-turn open view: 0 Esc, nothing typed, exact note.
    {
      registered.handles.clear();
      const parsed = parseCatalog("agy", modelsFixture());
      if (!parsed.ok) throw new Error("expected agy catalog");
      const writes: [string, unknown][] = [];
      const backend = {
        prompt: async () => undefined,
        sendInput: async () => undefined,
        sendText: async (_p: string, text: string) => void writes.push(["send_text", text]),
        agentKeys: async (_p: string, keys: readonly string[]) => void writes.push(["agent_keys", [...keys]]),
        promptIO: () => ({
          paneRead: async () => contextViewDuringTurn201,
          paneSendKeys: async (_p: string, keys: readonly string[]) => void writes.push(["pane_keys", [...keys]]),
        }),
      };
      const pane = { paneID: "p1", terminalID: "t1", agent: "agy", agentStatus: "idle" };
      const agent = { paneID: "p1", terminalID: "t1", agent: "agy", agentStatus: "idle", agentSession: { source: "herdr:agy", kind: "id", value: "s1" } };
      registerIpc({
        info: { version: "0", platform: "darwin" },
        hosts: {
          list: () => [],
          refreshAll: async () => undefined,
          refresh: async () => undefined,
          fresh: async () => true,
          backend: () => backend,
          pane: () => pane,
          agent: () => agent,
          run: () => ({ connection: 1, arrival: 1 }),
        },
        prompts: { sendRead: async () => contextViewDuringTurn201 },
        modelCatalogs: { settled: async () => ({ models: parsed.models, loading: false, readAt: 1, error: null }) },
        pickSettleMs: 0,
        chat: {},
        terminals: {},
      } as never);
      const event = { senderFrame: { url: `${APP_ORIGIN}/index.html` }, sender: { isDestroyed: () => false, send: () => undefined } };
      const binding: SendBinding = { terminalID: "t1", isAgent: true, kind: "agy", session: "s1", run: { connection: 1, arrival: 1 } };
      await expect(registered.handles.get(IPC.paneSend)!(event, "h1", "p1", "/compact", { ...binding, atPromptOnly: true })).rejects.toThrow(agyViewOpenText);
      await expect(registered.handles.get(IPC.modelPick)!(event, "h1", "p1", { agent: "agy", model: "gemini-4-hydrogen-medium", effort: null }, binding)).rejects.toThrow(agyViewOpenText);
      expect(writes).toEqual([]);
    }
  });

  it("command sent while a turn runs that opens a view shows the answer with zero Esc and stillOpen true", async () => {
    const writes: [string, unknown][] = [];
    let gotAnswer: unknown = null;
    let resolveAnswer!: () => void;
    const answered = new Promise<void>((resolve) => {
      resolveAnswer = resolve;
    });
    const site: SendSite = {
      writer: {
        prompt: async () => undefined,
        sendInput: async () => undefined,
        sendText: async (_p, text) => void writes.push(["send_text", text]),
        agentKeys: async (_p, keys) => void writes.push(["agent_keys", [...keys]]),
      },
      fresh: async () => true,
      pane: () => ({ paneID: "p1", terminalID: "t1", agent: "agy", agentStatus: "working" }) as never,
      agent: () => ({ paneID: "p1", terminalID: "t1", agent: "agy", agentStatus: "working", agentSession: { source: "herdr:agy", kind: "id", value: "s1" } }) as never,
      run: () => ({ connection: 1, arrival: 1 }),
      agyScreen: async () => workingNoViewScreen,
      commandRead: async () => contextViewDuringTurn201,
      commandAnswer: (answer) => {
        gotAnswer = answer;
        resolveAnswer();
      },
      agyPause: async () => undefined,
    };
    const binding: SendBinding = { terminalID: "t1", isAgent: true, kind: "agy", session: "s1", run: { connection: 1, arrival: 1 } };
    await sendBound(site, "p1", "/context", binding);
    await answered;
    expect(gotAnswer).toEqual({ kind: "view", text: contextViewDuringTurnBody.join("\n"), stillOpen: true });
    expect(writes.filter((entry) => entry[0] === "agent_keys" && (entry[1] as string[]).includes("Escape"))).toEqual([]);
  });

  it("presses at most one Esc per send when two views appear across pre-send stages", async () => {
    // Direct budget test: first view consumes Esc, second view presses zero Esc and refuses.
    const budget: AgyEscBudget = { used: false };
    const directKeys: string[][] = [];
    const first = await dismissAgyViewIfOpen(
      contextView119,
      async () => idle119,
      async () => void directKeys.push(["Escape"]),
      () => null,
      async () => undefined,
      budget,
    );
    expect(first.closed).toBe(true);
    expect(directKeys).toEqual([["Escape"]]);

    const second = await dismissAgyViewIfOpen(
      contextView201,
      async () => idle119,
      async () => void directKeys.push(["Escape"]),
      () => null,
      async () => undefined,
      budget,
    );
    expect(second.closed).toBe(false);
    expect(second.pressedEsc).toBe(false);
    expect(second.refused).toBe(agyViewOpenText);
    expect(directKeys).toEqual([["Escape"]]);

    // End-to-end IPC Compact: ready() closes view 1 with 1 Esc, then sendRead sees view 2 -> zero second Esc, nothing typed.
    registered.handles.clear();
    const writes: [string, unknown][] = [];
    let readyReadCount = 0;
    const backend = {
      prompt: async () => undefined,
      sendInput: async () => undefined,
      sendText: async (_p: string, text: string) => void writes.push(["send_text", text]),
      agentKeys: async (_p: string, keys: readonly string[]) => void writes.push(["agent_keys", [...keys]]),
      promptIO: () => ({
        paneRead: async () => {
          readyReadCount += 1;
          return readyReadCount === 1 ? contextView119 : idle119;
        },
        paneSendKeys: async (_p: string, keys: readonly string[]) => void writes.push(["pane_keys", [...keys]]),
      }),
    };
    const pane = { paneID: "p1", terminalID: "t1", agent: "agy", agentStatus: "idle" };
    const agent = { paneID: "p1", terminalID: "t1", agent: "agy", agentStatus: "idle", agentSession: { source: "herdr:agy", kind: "id", value: "s1" } };
    registerIpc({
      info: { version: "0", platform: "darwin" },
      hosts: {
        list: () => [],
        refreshAll: async () => undefined,
        refresh: async () => undefined,
        fresh: async () => true,
        backend: () => backend,
        pane: () => pane,
        agent: () => agent,
        run: () => ({ connection: 1, arrival: 1 }),
      },
      // sendBound's pre-send read sees a second view after ready() already closed the first!
      prompts: { sendRead: async () => contextView201 },
      pickSettleMs: 0,
      chat: {},
      terminals: {},
    } as never);
    const event = { senderFrame: { url: `${APP_ORIGIN}/index.html` }, sender: { isDestroyed: () => false, send: () => undefined } };
    const binding: SendBinding = { terminalID: "t1", isAgent: true, kind: "agy", session: "s1", run: { connection: 1, arrival: 1 } };
    await expect(registered.handles.get(IPC.paneSend)!(event, "h1", "p1", "/compact", { ...binding, atPromptOnly: true })).rejects.toThrow(agyViewOpenText);
    expect(writes).toEqual([["agent_keys", ["Escape"]]]);
  });

  it("frees the box at Return, supersedes in-flight answer reads on a newer send, stops on question or 10 s, and drops answers for closed/missing chips", async () => {
    // 1. sendBound resolves BEFORE the first answer read completes; a newer send goes through and drops the first read's result and Esc.
    const writes: [string, unknown][] = [];
    let releaseRead1!: (screen: string) => void;
    let read1Started = false;
    let answerReads = 0;
    const answers: unknown[] = [];
    const writer = {
      prompt: async (_p: string, text: string) => void writes.push(["agent_prompt", text]),
      sendInput: async () => undefined,
      sendText: async (_p: string, text: string) => void writes.push(["send_text", text]),
      agentKeys: async (_p: string, keys: readonly string[]) => void writes.push(["agent_keys", [...keys]]),
    };
    const binding: SendBinding = { terminalID: "t1", isAgent: true, kind: "agy", session: "s1", run: { connection: 1, arrival: 1 } };
    const baseSite: SendSite = {
      writer,
      fresh: async () => true,
      pane: () => ({ paneID: "p1", terminalID: "t1", agent: "agy", agentStatus: "idle" }) as never,
      agent: () => ({ paneID: "p1", terminalID: "t1", agent: "agy", agentStatus: "idle", agentSession: { source: "herdr:agy", kind: "id", value: "s1" } }) as never,
      run: () => ({ connection: 1, arrival: 1 }),
      agyScreen: async () => idle119,
    };

    const cmdSite: SendSite = {
      ...baseSite,
      commandRead: () => {
        answerReads += 1;
        read1Started = true;
        return new Promise<string>((resolve) => {
          releaseRead1 = resolve;
        });
      },
      commandAnswer: (answer) => void answers.push(answer),
    };

    // First send returns immediately at Return ack, before read1 resolves!
    await sendBound(cmdSite, "p1", "/context", binding);
    expect(writes).toEqual([
      ["send_text", `${pasteStart}/context${pasteEnd}`],
      ["agent_keys", ["Enter"]],
    ]);

    // Second send goes through right away while read1 is still in flight.
    await sendBound(baseSite, "p1", "next message", binding);
    expect(writes).toEqual([
      ["send_text", `${pasteStart}/context${pasteEnd}`],
      ["agent_keys", ["Enter"]],
      ["agent_prompt", "next message"],
    ]);

    // Now read1 finally returns an open view: because send 2 superseded send 1, no Esc is pressed and no rows are
    // delivered; the read is settled by its id as none, so its chip follows its 30 seconds.
    if (read1Started) releaseRead1(contextView119);
    for (let i = 0; i < 6; i += 1) await Promise.resolve();
    expect(answerReads).toBeLessThanOrEqual(1);
    expect(answers).toEqual([{ kind: "none" }]);
    expect(writes.filter((entry) => entry[0] === "agent_keys" && (entry[1] as string[]).includes("Escape"))).toEqual([]);

    // 2. Question on screen stops answer reading immediately with zero Esc.
    let questionReads = 0;
    const questionKeys: string[][] = [];
    const qAnswer = await readAgyCommandAnswer({
      command: "/status",
      beforeScreen: idle119,
      read: async () => {
        questionReads += 1;
        return questionFixture("command-ask");
      },
      pressEsc: async () => void questionKeys.push(["Escape"]),
      check: () => null,
      pause: async () => undefined,
    });
    expect(qAnswer).toEqual({ kind: "none" });
    expect(questionReads).toBe(1);
    expect(questionKeys).toEqual([]);

    // 3. The 10-second deadline ends answer reading with the same pause after each read.
    let clock = 10_000;
    let timedReads = 0;
    const timedAnswer = await readAgyCommandAnswer({
      command: "/status",
      beforeScreen: idle119,
      read: async () => {
        timedReads += 1;
        clock += 1_500;
        return idle119;
      },
      pressEsc: async () => undefined,
      check: () => null,
      wait: async (ms) => {
        clock += ms;
      },
      now: () => clock,
    });
    expect(timedAnswer).toEqual({ kind: "none" });
    expect(timedReads).toBe(6);
    expect(clock - 10_000).toBeLessThan(commandAnswerDeadlineMs + 1_500);

    // 4. Late answer after Chat closed (even if reopened) or chip missing is dropped.
    const rows = new CommandRows();
    const epoch1 = rows.openChat("h/p1");
    const cmdId = rows.add("h/p1", "/context", 1_000);
    rows.sent("h/p1", cmdId, undefined, "ans-1", 1_000);
    rows.closeChat("h/p1", epoch1, 1_001);
    expect(rows.applyAnswer("h/p1", "ans-1", { kind: "inline", text: "Late" })).toBe(false);
    // Reopening Chat gets a new epoch: old answerId is still dropped.
    rows.openChat("h/p1");
    expect(rows.applyAnswer("h/p1", "ans-1", { kind: "inline", text: "Late" })).toBe(false);
    expect(rows.forPane("h/p1", 1_002)[0]?.answer).toBeUndefined();
  });

  it("ignores an older inline result within 80 rows but outside the 40-row beforeScreen, and uses promptReadLines (40) in IPC", async () => {
    const filler = Array.from({ length: 40 }, (_, i) => `  log line ${i + 1}`);
    const before40 = [
      ...filler.slice(4),
      "─".repeat(119),
      ">",
      "─".repeat(119),
      rightRow("? for shortcuts", "auto · Gemini 4 Hydrogen · medium", 119),
    ].join("\n");
    const after80Same = [
      "> /model",
      "  ⎿  Model set to Gemini 4 Neon (High)",
      ...filler,
      "─".repeat(119),
      ">",
      "─".repeat(119),
      rightRow("? for shortcuts", "auto · Gemini 4 Hydrogen · medium", 119),
    ].join("\n");
    expect(newAgyCommandResult(before40, after80Same, "/model gemini-4-hydrogen-medium")).toBeNull();

    // Also verify IPC.paneSend requests promptReadLines (40) for agy command answer reads and pushes via IPC.paneCommandAnswer.
    registered.handles.clear();
    const requestedLines: number[] = [];
    const pushed: unknown[][] = [];
    let pushedResolve!: () => void;
    const pushedDone = new Promise<void>((resolve) => {
      pushedResolve = resolve;
    });
    const backend = {
      prompt: async () => undefined,
      sendInput: async () => undefined,
      sendText: async () => undefined,
      agentKeys: async () => undefined,
      promptIO: () => ({
        paneRead: async (_p: string, lines?: number) => {
          if (lines !== undefined) requestedLines.push(lines);
          return modelSetScreen;
        },
        paneSendKeys: async () => undefined,
      }),
    };
    const pane = { paneID: "p1", terminalID: "t1", agent: "agy", agentStatus: "idle" };
    const agent = { paneID: "p1", terminalID: "t1", agent: "agy", agentStatus: "idle", agentSession: { source: "herdr:agy", kind: "id", value: "s1" } };
    registerIpc({
      info: { version: "0", platform: "darwin" },
      hosts: {
        list: () => [],
        refreshAll: async () => undefined,
        refresh: async () => undefined,
        fresh: async () => true,
        backend: () => backend,
        pane: () => pane,
        agent: () => agent,
        run: () => ({ connection: 1, arrival: 1 }),
      },
      prompts: { sendRead: async () => idle119 },
      pickSettleMs: 0,
      chat: {},
      terminals: {},
    } as never);
    const event = {
      senderFrame: { url: `${APP_ORIGIN}/index.html` },
      sender: {
        isDestroyed: () => false,
        send: (...args: unknown[]) => {
          pushed.push(args);
          if (args[0] === IPC.paneCommandAnswer) pushedResolve();
        },
      },
    };
    const binding: SendBinding = { terminalID: "t1", isAgent: true, kind: "agy", session: "s1", run: { connection: 1, arrival: 1 } };
    const receipt = (await registered.handles.get(IPC.paneSend)!(event, "h1", "p1", "/model gemini-4-hydrogen-medium", binding)) as SendReceipt;
    expect(receipt.commandAnswerId).toBeDefined();
    expect(receipt.commandAnswer).toBeUndefined();
    await pushedDone;
    expect(requestedLines).toEqual([promptReadLines]);
    expect(pushed).toEqual([
      [
        IPC.paneCommandAnswer,
        {
          hostId: "h1",
          paneId: "p1",
          answerId: receipt.commandAnswerId,
          answer: { kind: "inline", text: "Model set to Gemini 4 Hydrogen (Medium)" },
        },
      ],
    ]);
  });

  it("clears earlier answers on a second command, and scopes transcript user-message matching to Antigravity CLI only", () => {
    const rows = new CommandRows();
    const id1 = rows.add("h/p1", "/context", 1_000);
    rows.sent("h/p1", id1, { kind: "view", text: contextView119Body.join("\n"), stillOpen: true }, undefined, 1_000);
    expect(rows.forPane("h/p1", 1_000)[0]?.answer).toBeDefined();

    // A second accepted command immediately removes the first command's answer, and its chip with it.
    const id2 = rows.add("h/p1", "/status", 2_000);
    rows.sent("h/p1", id2, undefined, "ans-2", 2_000);
    expect(rows.forPane("h/p1", 2_000).map((r) => ({ text: r.text, answer: r.answer }))).toEqual([{ text: "/status", answer: undefined }]);

    // Claude Code, Codex, and Grok (matchUserMessages = false, default): a matching .user message does NOT hide the chip.
    const t0 = Date.parse("2026-11-30T10:00:00.000Z");
    const chipRows = new CommandRows();
    const cid = chipRows.add("h/p-other", "/compact", t0);
    chipRows.sent("h/p-other", cid, undefined, undefined, t0);
    const parser = new AntigravityTranscriptParser();
    const builder = new ChatTimelineBuilder();
    const parsed = parser.parse(JSON.stringify({ step_index: 0, type: "USER_INPUT", source: "USER_EXPLICIT", content: "/compact", created_at: "2026-11-30T10:00:01.000Z" }));
    if (parsed !== null) builder.apply(parsed.events);
    expect(unansweredCommands(chipRows.forPane("h/p-other", t0), builder.timeline, t0).map((r) => r.text)).toEqual(["/compact"]);
    expect(unansweredCommands(chipRows.forPane("h/p-other", t0), builder.timeline, t0, false).map((r) => r.text)).toEqual(["/compact"]);
    expect(unansweredCommands(chipRows.forPane("h/p-other", t0), builder.timeline, t0, true)).toEqual([]);

    // A screen-backed command can show without a transcript.
    for (const other of ["claude", "grok"]) {
      expect(showsUnavailableCommands(other, 1), other).toBe(false);
    }
    expect(showsUnavailableCommands("agy", 1)).toBe(true);
    expect(showsUnavailableCommands("codex", 1)).toBe(true);
    expect(showsUnavailableCommands("agy", 0)).toBe(false);
  });
});
