// A slash command sent from Chat's box to a Codex pane (`/status` and the like): Codex prints its answer as rows in the
// terminal's scrollback, under a row holding the command, and its box is ready again at once. The pane's recent rows are
// read once for the command line before it is typed and again after its Return (the Antigravity CLI answer's bound:
// promptReadLines rows, 250 ms after each reply within 10 s); the rows between the new command row and the box are
// its answer, shown under the command's chip with Claude Code's command output row, in memory only. Anything else (a
// list or a picker, a turn, a screen not placed) is no answer: the chip as before, with "Show the terminal".
// The screens are invented in the shape of a live 56-column `/status` read (its rows, columns and wrapping kept).

import { createElement } from "react";
import { renderToStaticMarkup } from "react-dom/server";
import { describe, expect, it, vi } from "vitest";

import { codexCommandAnswer } from "../src/shared/codex-command";
import { readCodexCommandAnswer, sendBound, codexAnswerReadLines, commandAnswerDeadlineMs, agyCommandAnswerPauseMs, type SendSite } from "../src/main/herdr/send";
import { agySendReadMs } from "../src/shared/agy-input";
import { promptReadLines } from "../src/shared/prompt/matcher";
import type { AgentInfo, TopologyPaneInfo } from "../src/main/herdr/wire";
import type { AgyCommandAnswer, SendReceipt } from "../src/shared/ipc-contract";
import type { SendBinding } from "../src/shared/send-binding";
import { CommandRows, commandAnswerCall, sendCommandRow, unansweredCommands } from "../src/renderer/chat/command-rows";
import { CommandOutput, commandRowLabel, ToolRow } from "../src/renderer/chat/ToolRows";

const registered = vi.hoisted(() => ({ handles: new Map<string, (...args: unknown[]) => unknown>() }));
vi.mock("electron", () => ({
  ipcMain: {
    handle: (channel: string, listener: (...args: unknown[]) => unknown) => registered.handles.set(channel, listener),
    on: () => undefined,
  },
}));

const { registerIpc } = await import("../src/main/ipc");
const { APP_ORIGIN } = await import("../src/main/protocol");
const { IPC } = await import("../src/shared/ipc-contract");

// MARK: - invented screens

/** `/status`'s answer as Codex draws it 56 columns wide (long rows wrapped by the CLI; every value invented). */
const status56 = [
  "  >_ OpenAI Codex (v0.180.4)",
  "",
  "  Visit https://example.test/settings/usage for up-to-",
  "  date information on rate limits and credits",
  "",
  "  Model:               model-7.1-test (reasoning high,",
  "                       summaries auto)",
  "  Model provider:      example",
  "  Directory:           /Users/sample/Projects/demo-work",
  "                       space/a-long-folder-name-to-wrap",
  "                       -here",
  "  Permissions:         Workspace (Approve for me)",
  "  Agents.md:           AGENTS.md",
  "  Account:             someone@example.test (Plus)",
  "  Workspace:",
  "                       0a1b2c3d-0000-4000-8000-00000000",
  "                       aa",
  "  Thread name:         Tidy the sample project",
  "  Collaboration mode:  Default",
  "  Session:",
  "                       1b2c3d4e-0000-4000-8000-00000000",
  "                       bb",
  "",
  "  Context window:      64% left (120K used / 333K)",
  "  5h limit:            [████████████████░░░░] 80% left",
  "                       (resets 3:10 PM)",
  "  Weekly limit:        [█████████████░░░░░░░] 65% left",
  "                       (resets 9:05 AM on 7 Dec)",
  "  Credits:             12 credits",
];

/** The same answer 120 columns wide: no row wrapped. */
const status120 = [
  "  >_ OpenAI Codex (v0.180.4)",
  "",
  "  Visit https://example.test/settings/usage for up-to-date information on rate limits and credits",
  "",
  "  Model:               model-7.1-test (reasoning high, summaries auto)",
  "  Model provider:      example",
  "  Directory:           /Users/sample/Projects/demo-workspace/a-long-folder-name-to-wrap-here",
  "  Permissions:         Workspace (Approve for me)",
  "  Agents.md:           AGENTS.md",
  "  Account:             someone@example.test (Plus)",
  "  Workspace:           0a1b2c3d-0000-4000-8000-00000000aa",
  "  Thread name:         Tidy the sample project",
  "  Collaboration mode:  Default",
  "  Session:             1b2c3d4e-0000-4000-8000-00000000bb",
  "",
  "  Context window:      64% left (120K used / 333K)",
  "  5h limit:            [████████████████░░░░] 80% left (resets 3:10 PM)",
  "  Weekly limit:        [█████████████░░░░░░░] 65% left (resets 9:05 AM on 7 Dec)",
  "  Credits:             12 credits",
];

const box = "› Ask Codex to do anything";
const footer56 = [
  "  model-7.1-test high · /Users/sample/Projects/demo-wo",
  "  rkspace · Tidy the sample project",
  "  ← for agents                 ⚠ 2 warnings · f2 to view",
];
const footer120 = [
  "  model-7.1-test high · /Users/sample/Projects/demo-workspace · Tidy the sample project",
  `  ← for agents${" ".repeat(64)}⚠ 2 warnings · f2 to view`,
];
/** Codex's last reply above the box before the command (56 columns). */
const history56 = ["• The sample project builds again; nothing else", "  changed.", ""];

/** A `pane.read` of `promptReadLines` rows: the last rows of the screen. */
const read40 = (rows: readonly string[]): string => rows.slice(-promptReadLines).join("\n");

const before56 = read40([...history56, box, "", ...footer56]);
const statusRows56 = [...history56, "/status", "", ...status56, "", "", box, "", ...footer56];
/** The read after the Return takes `codexAnswerReadLines` rows: here the whole screen, the reply above the command row
 * whole (a 40-row read would hold one row of it, and one row is never a join). */
const after56 = statusRows56.slice(-codexAnswerReadLines).join("\n");

const pad = (row: string, width: number): string => row + " ".repeat(Math.max(0, width - Array.from(row).length));
const history120 = ["• The sample project builds again; nothing else changed.", "  Two tests were added for it.", ""];
const before120 = read40([...history120, box, "", ...footer120].map((row) => pad(row, 120)));
const after120 = read40([...history120, "/status", "", ...status120, "", "", box, "", ...footer120].map((row) => pad(row, 120)));

/** A short answer, for two of the same command on one read (invented). */
const mcpOld = ["  MCP Tools", "", "    • No MCP tools available."];
const mcpNew = ["  MCP Tools", "", "    • docs-server: 2 tools (search, fetch)"];

const statusOn = (between: readonly string[], bottom: readonly string[] = [box, "", ...footer56]): string =>
  read40([...history56, "/status", "", ...between, "", ...bottom]);

// MARK: - the rows read

describe("a Codex command's answer read off the pane's rows", () => {
  it("is exactly the rows between the command row and the box, blank rows at both ends dropped (56 columns, wrapped)", () => {
    expect(after56.split("\n")).toHaveLength(statusRows56.length);
    expect(statusRows56.length).toBeGreaterThan(promptReadLines);
    expect(codexCommandAnswer(before56, after56, "/status")).toBe(status56.join("\n"));
    // The command line as sent, white space at its edges off.
    expect(codexCommandAnswer(before56, after56, "  /status ")).toBe(status56.join("\n"));
  });

  it("reads a 120-column pane's unwrapped rows as drawn there (blanks at each row's end off)", () => {
    expect(codexCommandAnswer(before120, after120, "/status")).toBe(status120.join("\n"));
  });

  it("is none when the same command row was on the screen before the send and nothing new came", () => {
    expect(codexCommandAnswer(after56, after56, "/status")).toBeNull();
    const once = read40(["/mcp", "", ...mcpOld, "", box, "", ...footer56]);
    expect(codexCommandAnswer(once, once, "/mcp")).toBeNull();
  });

  it("takes the last one when there is one more of the same command row after the send", () => {
    const before = read40(["/mcp", "", ...mcpOld, "", box, "", ...footer56]);
    const after = read40(["/mcp", "", ...mcpOld, "", "/mcp", "", ...mcpNew, "", box, "", ...footer56]);
    expect(codexCommandAnswer(before, after, "/mcp")).toBe(mcpNew.join("\n"));
  });

  it("is none with a turn running under the command row", () => {
    const working = read40([...history56, "/compact", "", "• Working (3s • esc to interrupt)", "", box, "", ...footer56]);
    expect(codexCommandAnswer(before56, working, "/compact")).toBeNull();
    // Indented under the margin, the Working row still says a turn runs.
    expect(codexCommandAnswer(before56, statusOn(["  Working (3s • esc to interrupt)"]), "/status")).toBeNull();
    // A row at the margin between them is Codex's own (a reply, a tool), never this command's answer.
    expect(codexCommandAnswer(before56, statusOn(["• Summary of the conversation so far.", "  It goes on here."]), "/status")).toBeNull();
  });

  it("is none with a list or a picker open in place of the box", () => {
    const picker = read40([
      ...history56,
      "/model",
      "",
      "  Select Model and Effort",
      "  Pick a model for this session",
      "",
      "› 1. model-7.1-test (current)  Fast and steady",
      "  2. model-7.2-test            Deeper",
      "",
      "  Press enter to confirm or esc to go back",
    ]);
    expect(codexCommandAnswer(before56, picker, "/model")).toBeNull();
  });

  it("is none while the box is not ready", () => {
    // A question at the bottom in its place.
    const asking = statusOn(status56, ["› 1. Yes, proceed (y)", "  2. No, and tell Codex what to do differently (esc)", "", "  Press enter to confirm or esc to cancel"]);
    expect(codexCommandAnswer(before56, asking, "/status")).toBeNull();
    // The command still in the box, Return not taken yet, its list under it.
    const notTaken = read40([...history56, "› /status", "", "  /status       show current session configuration and token usage"]);
    expect(codexCommandAnswer(before56, notTaken, "/status")).toBeNull();
    // The read before the send could not place Codex's box: no answer can be told apart.
    const pickerBefore = read40([...history56, "› 1. model-7.1-test (current)", "  2. model-7.2-test", "", "  Press enter to confirm or esc to go back"]);
    expect(codexCommandAnswer(pickerBefore, after56, "/status")).toBeNull();
    expect(codexCommandAnswer(null, after56, "/status")).toBeNull();
  });

  it("is none with no command row in the rows read (scrolled out above them)", () => {
    const rows = statusRows56.slice(statusRows56.indexOf("/status") + 1);
    expect(codexCommandAnswer(before56, read40(rows), "/status")).toBeNull();
  });

  it("is none with only blank rows between the command row and the box", () => {
    expect(codexCommandAnswer(before56, statusOn(["", ""]), "/status")).toBeNull();
  });

  it("never takes an indented row holding the command line for its echo: a wrapped reply's continuation", () => {
    const reply = read40([...history56, "• You can check the session's settings with", "  /status", "  when the prompt comes back.", "", box, "", ...footer56]);
    expect(codexCommandAnswer(before56, reply, "/status")).toBeNull();
  });

  it("never takes an indented row holding the command line for its echo: a line of a longer message of the person's", () => {
    const message = read40([...history56, "› Please read these two lines first:", "  /status", "  This is part of my message.", "", box, "", ...footer56]);
    expect(codexCommandAnswer(before56, message, "/status")).toBeNull();
  });

  it("never takes an indented row holding the command line for its echo: a tool's output", () => {
    const tool = read40([...history56, "• Ran an example tool", "  └ Example output", "    /status", "    More output of the tool", "", box, "", ...footer56]);
    expect(codexCommandAnswer(before56, tool, "/status")).toBeNull();
  });

  it("is none with two new echoes at the margin since the read before the send (whose rows cannot be told)", () => {
    const twice = read40([...history56, "/mcp", "", ...mcpOld, "", "/mcp", "", ...mcpNew, "", box, "", ...footer56]);
    expect(codexCommandAnswer(before56, twice, "/mcp")).toBeNull();
  });
});

// MARK: - the reads after the Return

describe("the reads after the Return", () => {
  it("are bounded as the Antigravity CLI answer's, press nothing, and end with none when nothing shows", async () => {
    let reads = 0;
    let clock = 0;
    const answer = await readCodexCommandAnswer({
      command: "/model",
      beforeScreen: before56,
      read: async () => {
        reads += 1;
        return before56;
      },
      check: () => null,
      wait: async (ms) => {
        clock += ms;
      },
      now: () => clock,
    });
    expect(answer).toEqual({ kind: "none" });
    expect(reads).toBe(commandAnswerDeadlineMs / agyCommandAnswerPauseMs);
    expect(clock).toBe(commandAnswerDeadlineMs);
  });

  it("take a later read's answer, and none when the pane changed meanwhile", async () => {
    const screens = [before56, before56, after56];
    const found = await readCodexCommandAnswer({ command: "/status", beforeScreen: before56, read: async () => screens.shift() ?? after56, check: () => null, wait: async () => undefined });
    expect(found).toEqual({ kind: "inline", text: status56.join("\n") });
    const changed = await readCodexCommandAnswer({ command: "/status", beforeScreen: before56, read: async () => after56, check: () => "pane changed", wait: async () => undefined });
    expect(changed).toEqual({ kind: "none" });
  });

  it("drop a read that settles after the ten seconds: no answer", async () => {
    let clock = 0;
    const answer = await readCodexCommandAnswer({
      command: "/status",
      beforeScreen: before56,
      read: async () => {
        clock = commandAnswerDeadlineMs + 1;
        return after56;
      },
      check: () => null,
      wait: async () => undefined,
      now: () => clock,
    });
    expect(answer).toEqual({ kind: "none" });
  });

  it("read nothing and say none when there was no read from before the line", async () => {
    let reads = 0;
    const answer = await readCodexCommandAnswer({
      command: "/status",
      beforeScreen: null,
      read: async () => {
        reads += 1;
        return after56;
      },
      check: () => null,
      wait: async () => undefined,
    });
    expect(answer).toEqual({ kind: "none" });
    expect(reads).toBe(0);
  });
});

// MARK: - the send

function codexPane(): TopologyPaneInfo {
  return { paneID: "w1:p1", terminalID: "t1", workspaceID: "w1", tabID: "w1:t1", focused: false, agentStatus: "idle", revision: 1n as never, agent: "codex" };
}

function codexAgent(): AgentInfo {
  return { paneID: "w1:p1", agent: "codex", terminalID: "t1", agentSession: { source: "herdr:codex", agent: "codex", kind: "id", value: "s-1" } };
}

const bindCodex: SendBinding = { terminalID: "t1", isAgent: true, kind: "codex", session: "s-1", run: { connection: 1, arrival: 1 } };

function codexSite(screens: (() => Promise<string>)[]) {
  const log: unknown[][] = [];
  const answers: AgyCommandAnswer[] = [];
  let heard!: () => void;
  const answered = new Promise<void>((resolve) => {
    heard = resolve;
  });
  const writer = {
    prompt: async (paneID: string, text: string) => void log.push(["prompt", paneID, text]),
    sendInput: async (paneID: string, text: string, keys: readonly string[]) => void log.push(["input", paneID, text, keys]),
    sendText: async (paneID: string, text: string) => void log.push(["text", paneID, text]),
    agentKeys: async (paneID: string, keys: readonly string[]) => void log.push(["agentKeys", paneID, keys]),
  };
  const site: SendSite = {
    writer,
    fresh: async () => {
      log.push(["fresh"]);
      return true;
    },
    pane: () => codexPane(),
    agent: () => codexAgent(),
    run: () => ({ connection: 1, arrival: 1 }),
    commandRead: () => {
      log.push(["read"]);
      const next = screens.shift();
      return next === undefined ? Promise.resolve(after56) : next();
    },
    commandAnswer: (answer) => {
      answers.push(answer);
      heard();
    },
  };
  /** The answer told, or "none told" when none came within `ms`. */
  const told = (ms = 3_000): Promise<AgyCommandAnswer | "none told"> =>
    Promise.race([answered.then(() => answers[0]!), new Promise<"none told">((resolve) => setTimeout(() => resolve("none told"), ms))]);
  return { site, log, answers, told, writer };
}

const writes = (log: readonly unknown[][]): unknown[][] => log.filter((entry) => entry[0] !== "read");

describe("a command line sent from the box to a Codex pane", () => {
  it("goes with the same keys as before, one read before its text and reads after its Return; its answer is told", async () => {
    const m = codexSite([async () => before56, async () => after56]);
    await sendBound(m.site, "w1:p1", "/status", bindCodex);
    // The bytes and keys, in their order, as on main (slash-command.test.ts "a bound command").
    expect(writes(m.log)).toEqual([["fresh"], ["text", "w1:p1", "/status"], ["fresh"], ["agentKeys", "w1:p1", ["Enter"]]]);
    // The read made for the command line comes before its text.
    expect(m.log.findIndex((entry) => entry[0] === "read")).toBeLessThan(m.log.findIndex((entry) => entry[0] === "text"));
    expect(await m.told()).toEqual({ kind: "inline", text: status56.join("\n") });
    expect(m.log.filter((entry) => entry[0] === "read")).toHaveLength(2);
    // Nothing is pressed for the person: no Esc, no second Return.
    expect(m.log.filter((entry) => entry[0] === "agentKeys")).toEqual([["agentKeys", "w1:p1", ["Enter"]]]);
  });

  it("an ordinary message makes no read and goes as agent.prompt as before", async () => {
    const m = codexSite([]);
    await sendBound(m.site, "w1:p1", "tidy the sample project", bindCodex);
    expect(m.log).toEqual([["fresh"], ["prompt", "w1:p1", "tidy the sample project"]]);
    expect(await m.told(300)).toBe("none told");
  });

  it("a read before the line that fails never holds the line back: same keys, no reads after, no answer", async () => {
    const m = codexSite([async () => Promise.reject(new Error("unread"))]);
    await sendBound(m.site, "w1:p1", "/status", bindCodex);
    expect(writes(m.log)).toEqual([["fresh"], ["text", "w1:p1", "/status"], ["fresh"], ["agentKeys", "w1:p1", ["Enter"]]]);
    expect(await m.told()).toEqual({ kind: "none" });
    expect(m.log.filter((entry) => entry[0] === "read")).toHaveLength(1);
  });

  it("a read before the line that settles after its three seconds but before the Return still counts: same keys, its answer told", async () => {
    const realNow = Date.now.bind(Date);
    let skew = 0;
    const clock = vi.spyOn(Date, "now").mockImplementation(() => realNow() + skew);
    try {
      const m = codexSite([
        async () => {
          // The read comes back once its three seconds have passed.
          skew = agySendReadMs + 500;
          return before56;
        },
      ]);
      await sendBound(m.site, "w1:p1", "/status", bindCodex);
      expect(writes(m.log)).toEqual([["fresh"], ["text", "w1:p1", "/status"], ["fresh"], ["agentKeys", "w1:p1", ["Enter"]]]);
      expect(await m.told()).toEqual({ kind: "inline", text: status56.join("\n") });
      expect(m.log.filter((entry) => entry[0] === "read")).toHaveLength(2);
    } finally {
      clock.mockRestore();
    }
  });

  it("/compact starts a turn: the same keys, no answer, and its chip shows once (Show the terminal, no answer row)", async () => {
    const working = read40([...history56, "/compact", "", "• Working (0s • esc to interrupt)", "", box, "", ...footer56]);
    vi.useFakeTimers();
    const m = codexSite([async () => before56, async () => working]);
    try {
      await sendBound(m.site, "w1:p1", "/compact", bindCodex);
      await vi.advanceTimersByTimeAsync(commandAnswerDeadlineMs);
    } finally {
      vi.useRealTimers();
    }
    expect(writes(m.log)).toEqual([["fresh"], ["text", "w1:p1", "/compact"], ["fresh"], ["agentKeys", "w1:p1", ["Enter"]]]);
    expect(await m.told(commandAnswerDeadlineMs + 500)).toEqual({ kind: "none" });
    const rows = new CommandRows();
    rows.openChat("h/p1");
    await sendCommandRow(async () => ({ check: null, commandAnswerId: "cmd-9" }), "h", "p1", "/compact", rows);
    expect(rows.applyAnswer("h/p1", "cmd-9", m.answers[0]!)).toBe(true);
    // Codex's record of the compaction's turn adds no row of the command's own: the chip stays, once, as "sent".
    const timeline = { turns: [{ startedAt: Date.now() / 1000, items: [] }] } as never;
    const shown = unansweredCommands(rows.forPane("h/p1"), timeline);
    expect(shown.map((row) => [row.text, row.state, row.answer])).toEqual([["/compact", "sent", { kind: "none" }]]);
    expect(commandAnswerCall(shown[0]!)).toBeNull();
  });

  it("a newer send to the pane drops the answer still being read", async () => {
    let release!: () => void;
    const held = new Promise<void>((resolve) => {
      release = resolve;
    });
    const m = codexSite([async () => before56, () => held.then(() => after56)]);
    await sendBound(m.site, "w1:p1", "/status", bindCodex);
    await sendBound(m.site, "w1:p1", "next message", bindCodex);
    release();
    // Settled by its id as none: no rows, and its chip follows its 30 seconds.
    expect(await m.told(600)).toEqual({ kind: "none" });
    expect(m.answers).toEqual([{ kind: "none" }]);
    // The read before the line and the first read after its Return were made; the message made none.
    expect(m.log.filter((entry) => entry[0] === "read")).toHaveLength(2);
  });
});

// MARK: - main and the page

describe("main tells the page, and the page shows it under the chip", () => {
  const eventWith = (pushed: unknown[][], pushedNow: () => void) => ({
    senderFrame: { url: `${APP_ORIGIN}/index.html` },
    sender: {
      isDestroyed: () => false,
      send: (...args: unknown[]) => {
        pushed.push(args);
        if (args[0] === IPC.paneCommandAnswer) pushedNow();
      },
    },
  });

  function codexIpc(screens: string[]) {
    registered.handles.clear();
    const requestedLines: (number | undefined)[] = [];
    const kept: unknown[] = [];
    const backend = {
      prompt: async () => undefined,
      sendInput: async () => undefined,
      sendText: async () => undefined,
      agentKeys: async () => undefined,
      promptIO: () => ({
        paneRead: async (_p: string, lines?: number) => {
          requestedLines.push(lines);
          return screens.shift() ?? after56;
        },
        paneSendKeys: async () => undefined,
      }),
    };
    registerIpc({
      info: { version: "0", platform: "darwin" },
      hosts: {
        list: () => [],
        refreshAll: async () => undefined,
        refresh: async () => undefined,
        fresh: async () => true,
        backend: () => backend,
        pane: () => codexPane(),
        agent: () => codexAgent(),
        run: () => ({ connection: 1, arrival: 1 }),
      },
      unproved: { keep: (...args: unknown[]) => void kept.push(args), outcome: () => undefined, release: () => undefined },
      chat: {},
      terminals: {},
    } as never);
    return { requestedLines, kept };
  }

  it("a Codex command line's answer goes to the page by its id, read with promptReadLines rows before and codexAnswerReadLines after, and is kept nowhere", async () => {
    const io = codexIpc([before56, after56]);
    const pushed: unknown[][] = [];
    let pushedNow!: () => void;
    const pushedDone = new Promise<void>((resolve) => {
      pushedNow = resolve;
    });
    const receipt = (await registered.handles.get(IPC.paneSend)!(eventWith(pushed, pushedNow), "h1", "w1:p1", "/status", bindCodex)) as SendReceipt;
    expect(receipt.commandAnswerId).toBeDefined();
    expect(receipt.commandAnswer).toBeUndefined();
    await pushedDone;
    expect(io.requestedLines).toEqual([promptReadLines, codexAnswerReadLines]);
    expect(pushed.filter((entry) => entry[0] === IPC.paneCommandAnswer)).toEqual([
      [IPC.paneCommandAnswer, { hostId: "h1", paneId: "w1:p1", answerId: receipt.commandAnswerId, answer: { kind: "inline", text: status56.join("\n") } }],
    ]);
    // Nothing of it is kept in drafts.json (the only store a Send writes).
    expect(io.kept).toEqual([]);
  });

  it("an ordinary message to a Codex pane through main reads nothing and has no answer id", async () => {
    const io = codexIpc([]);
    const receipt = (await registered.handles.get(IPC.paneSend)!(eventWith([], () => undefined), "h1", "w1:p1", "tidy the sample project", bindCodex)) as SendReceipt;
    expect(receipt.commandAnswerId).toBeUndefined();
    expect(io.requestedLines).toEqual([]);
  });

  it("shows the answer under the chip as the fixed-width row titled with the command, folded at 8 rows", () => {
    const rows = new CommandRows(() => 1_000);
    rows.openChat("h/p1");
    const id = rows.add("h/p1", "/status", 1_000);
    rows.sent("h/p1", id, undefined, "cmd-1", 1_000);
    expect(rows.applyAnswer("h/p1", "cmd-1", { kind: "inline", text: status56.join("\n") })).toBe(true);
    const row = rows.forPane("h/p1", 1_000)[0]!;
    const call = commandAnswerCall(row)!;
    const rowHtml = renderToStaticMarkup(createElement(ToolRow, { call }));
    expect(rowHtml).toContain(`<span class="v">${commandRowLabel}</span><span class="tg2">/status</span>`);
    expect(rowHtml).toContain('aria-expanded="false"');
    const html = renderToStaticMarkup(createElement(CommandOutput, { call, text: status56.join("\n"), chat: "" }));
    expect(html).toContain('class="tblock cmd-out"');
    expect(html).toContain('class="cmd-out-t folded" style="max-height:8lh"');
    expect(html).toContain(">Show all</button>");
    const inner = /<div class="cmd-out-t[^"]*"[^>]*>([\s\S]*?)<\/div>/.exec(html)![1]!;
    expect(inner.split("\n")).toHaveLength(status56.length);
  });

  it("no answer leaves the chip as it was, offering Show the terminal (no answer row)", () => {
    const rows = new CommandRows(() => 1_000);
    rows.openChat("h/p1");
    const id = rows.add("h/p1", "/model", 1_000);
    rows.sent("h/p1", id, undefined, "cmd-2", 1_000);
    expect(rows.applyAnswer("h/p1", "cmd-2", { kind: "none" })).toBe(true);
    const row = rows.forPane("h/p1", 1_000)[0]!;
    expect([row.text, row.state, row.answer]).toEqual(["/model", "sent", { kind: "none" }]);
    expect(commandAnswerCall(row)).toBeNull();
  });

  it("the answer goes when a newer turn starts and when the next message is sent", async () => {
    const turn = (id: string, startedAt: number) => ({ startedAt, items: [{ type: "user", value: { id, text: "hello", time: startedAt } }] });
    const first = { turns: [turn("u1", 900)] } as never;
    const rows = new CommandRows();
    rows.openChat("h/p1");
    rows.observeTimeline("h/p1", first, 1_000_000);
    await sendCommandRow(async () => ({ check: null, commandAnswerId: "cmd-3" }), "h", "p1", "/status", rows);
    expect(rows.applyAnswer("h/p1", "cmd-3", { kind: "inline", text: status56.join("\n") })).toBe(true);
    expect(unansweredCommands(rows.forPane("h/p1"), first)[0]?.answer).toEqual({ kind: "inline", text: status56.join("\n") });
    // A newer turn: gone.
    const newer = { turns: [turn("u1", 900), turn("u2", 2_000)] } as never;
    rows.observeTimeline("h/p1", newer);
    expect(rows.forPane("h/p1")[0]?.answer).toBeUndefined();

    // The next message sent (MainPane clears the pane's answers once it went): gone.
    const again = new CommandRows();
    again.openChat("h/p1");
    await sendCommandRow(async () => ({ check: null, commandAnswerId: "cmd-4" }), "h", "p1", "/status", again);
    expect(again.applyAnswer("h/p1", "cmd-4", { kind: "inline", text: status56.join("\n") })).toBe(true);
    again.clearAnswers("h/p1");
    expect(again.forPane("h/p1")[0]?.answer).toBeUndefined();
  });
});
