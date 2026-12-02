// Antigravity CLI's context ring, card, Compact and Chat compaction notice:
// - AgentSettingsReader("antigravity"): newest DONE PLANNER_RESPONSE (input_tokens + cache_read_tokens, model), newest
//   DONE CHECKPOINT (clears used until the next planner step), passing over non-DONE, tokenless and damaged lines.
// - agyModelWindow & contextView("agy"): 1M for the four families read live on 1.5.18, null for any other model, no tick.
// - ContextRing on an agy pane: renders ring and card, independent of AgentChips's screen-row chips.
// - Compact via IPC.paneSend + AgentPicks: types `/compact` and one Return only into an empty idle box, reads back
//   Antigravity CLI's narrowed single-row `/compact` menu before Return, holds while working or asking, ignores a second
//   press while held or running, and settles on a newer CHECKPOINT or the wait bound.
// - Chat: CHECKPOINT renders as the one-line compaction notice with no summary text; `/compact` USER_INPUT stays.

import { readFileSync } from "node:fs";
import path from "node:path";

import { beforeEach, describe, expect, it, vi } from "vitest";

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

const { AgentSettingsReader } = await import("../src/shared/agent-settings");
const { agyModelWindow, contextView } = await import("../src/shared/context-meter");
const { agyBoxEmpty, agyCompactTypedRead } = await import("../src/shared/agy-input");
const { ChatTimelineBuilder } = await import("../src/shared/chat/builder");
const { TranscriptParser } = await import("../src/shared/chat/parser");
const { registerIpc } = await import("../src/main/ipc");
const { APP_ORIGIN } = await import("../src/main/protocol");
const { IPC } = await import("../src/shared/ipc-contract");
const { notAtPromptText } = await import("../src/shared/send-binding");
const { typedCommandLeftText } = await import("../src/main/herdr/send");
const { decodeSessionTopology } = await import("../src/main/herdr/wire");
const { HookHost, elements } = await import("./support/fake-hooks");
const { ContextRing, contextCard } = await import("../src/renderer/components/ContextRing");
const { agentPicks, compactWaitMs, pickContext } = await import("../src/renderer/components/agent-picks");
const { shown } = await import("./support/chat-lines");

type HostView = import("../src/shared/ipc-contract").HostView;
type SendBinding = import("../src/shared/send-binding").SendBinding;
type SidebarRow = import("../src/shared/sidebar-model").SidebarRow;
type Node = { type: unknown; props: Record<string, unknown> };

const ipcEvent = { senderFrame: { url: APP_ORIGIN }, sender: { id: 1 } };
const idleFixture = (name: string): string => readFileSync(path.join(__dirname, "fixtures", "agy-input", `${name}.txt`), "utf8");
const rule = "─".repeat(119);
const statusLine = (left: string, right = "auto · Gemini 4 Hydrogen · low"): string =>
  left + " ".repeat(Math.max(2, 119 - left.length - right.length)) + right;

/** Screen after typing `/compact` in Antigravity CLI 1.5.18: box holds `/compact`, one narrowed menu row below it. */
function compactMenuScreen(typed = "/compact", menuRows?: readonly string[]): string {
  const rows = menuRows ?? ["> /compact  Compact the conversation now (summarize history to free up the context window)."];
  return [
    rule,
    `> ${typed}`,
    rule,
    ...rows,
    "  ↑/↓ Navigate · enter Select · tab Complete",
    statusLine("esc to cancel"),
  ].join("\n") + "\n";
}

const wideRule = "─".repeat(201);
const wideStatusLine = (left: string, right = "auto · Gemini 4 Neon · high"): string =>
  left + " ".repeat(Math.max(2, 201 - left.length - right.length)) + right;

/** Empty idle screen at 201 columns with a dismissible notice above the box (1.5.20 shape). */
function idleNoticeScreen1520(): string {
  return [
    "| A notice from the CLI (invented text).",
    "| Its second line.",
    "  esc to dismiss",
    wideRule,
    ">",
    wideRule,
    wideStatusLine("? for shortcuts"),
  ].join("\n") + "\n";
}

/** Screen after typing `/compact` in Antigravity CLI 1.5.20: 201 columns, notice above the box, blank row above the hint. */
function compactMenuScreen1520(
  typed = "/compact",
  menuRows: readonly string[] = [
    "> /compact  Compact the conversation now (summarize history to free up the context window).",
    "",
  ],
): string {
  return [
    "| A notice from the CLI (invented text).",
    "| Its second line.",
    "  esc to dismiss",
    wideRule,
    `> ${typed}`,
    wideRule,
    ...menuRows,
    "  ↑/↓ Navigate · enter Select · tab Complete",
    wideStatusLine("esc to cancel"),
  ].join("\n") + "\n";
}

/** Screen with `/` command list open (multiple rows and a `↓ N more` footer). */
function slashListScreen(): string {
  return compactMenuScreen("/", [
    "> /add-dir  Add a directory to the workspace",
    "  /clear    Clear the conversation",
    "  /compact  Compact the conversation now (summarize history to free up the context window).",
    "  ↓ 39 more",
  ]);
}

/** Screen with `/context` output open below the input box. */
function contextViewScreen(): string {
  return [
    rule,
    ">",
    rule,
    "Context Usage",
    "gemini-4-hydrogen-low · 27.4k/1M tokens (3%)",
    "",
    "  System prompt: 8.2k tokens (0.8%)",
    "  Messages: 19.2k tokens (1.9%)",
    "",
    statusLine("? for shortcuts"),
  ].join("\n") + "\n";
}

/** Screen while compacting is running. */
function compactWorkingScreen(): string {
  return [
    "  Compacting conversation...",
    "",
    rule,
    ">",
    rule,
    statusLine("esc to cancel"),
  ].join("\n") + "\n";
}

/** Invented Antigravity CLI compaction transcript matching the 1.5.18 shape. */
function compactionTranscript(): string[] {
  return [
    JSON.stringify({
      step_index: 0,
      source: "USER_EXPLICIT",
      type: "USER_INPUT",
      status: "DONE",
      created_at: "2026-11-28T01:26:40Z",
      content: "<USER_REQUEST>\nSummarize the notes file.\n</USER_REQUEST>",
    }),
    JSON.stringify({
      step_index: 1,
      source: "MODEL",
      type: "PLANNER_RESPONSE",
      status: "DONE",
      created_at: "2026-11-28T01:26:45Z",
      model: "gemini-4-hydrogen-low",
      input_tokens: 27_165,
      cache_read_tokens: 0,
      output_tokens: 120,
      content: "The notes file lists three milestones.",
    }),
    JSON.stringify({
      step_index: 2,
      source: "USER_EXPLICIT",
      type: "USER_INPUT",
      status: "DONE",
      created_at: "2026-11-28T01:27:00Z",
      content: "<USER_REQUEST>\nList the open items.\n</USER_REQUEST>",
    }),
    JSON.stringify({
      step_index: 3,
      source: "MODEL",
      type: "PLANNER_RESPONSE",
      status: "DONE",
      created_at: "2026-11-28T01:27:05Z",
      model: "gemini-4-hydrogen-low",
      input_tokens: 2_291,
      cache_read_tokens: 25_116,
      output_tokens: 88,
      content: "Two items remain open.",
    }),
    JSON.stringify({
      step_index: 4,
      source: "USER_EXPLICIT",
      type: "USER_INPUT",
      status: "DONE",
      created_at: "2026-11-28T01:27:20Z",
      content: "<USER_REQUEST>\n/compact\n</USER_REQUEST>",
    }),
    JSON.stringify({
      step_index: 5,
      source: "SYSTEM",
      type: "CHECKPOINT",
      status: "DONE",
      created_at: "2026-11-28T01:27:31Z",
      input_tokens: 3_672,
      cache_read_tokens: 25_358,
      output_tokens: 975,
      content: "# Resuming from a compaction\nPrivate checkpoint summary that must never appear in Chat.",
      truncated_fields: ["content"],
    }),
    JSON.stringify({
      step_index: 6,
      source: "USER_EXPLICIT",
      type: "USER_INPUT",
      status: "DONE",
      created_at: "2026-11-28T01:27:45Z",
      content: "<USER_REQUEST>\nContinue with item one.\n</USER_REQUEST>",
    }),
    JSON.stringify({
      step_index: 7,
      source: "MODEL",
      type: "PLANNER_RESPONSE",
      status: "DONE",
      created_at: "2026-11-28T01:27:50Z",
      model: "gemini-4-hydrogen-low",
      input_tokens: 2_201,
      cache_read_tokens: 23_060,
      output_tokens: 64,
      content: "Starting item one now.",
    }),
  ];
}

describe("Antigravity CLI settings reader", () => {
  it("reads input_tokens + cache_read_tokens and model from newest DONE PLANNER_RESPONSE, and clears used on CHECKPOINT until the next planner step", () => {
    const lines = compactionTranscript();
    const reader = new AgentSettingsReader("antigravity");
    let offset = 0;
    const feed = (line: string): number => {
      const at = offset;
      reader.line(line, at);
      offset += Buffer.byteLength(line) + 1;
      return at;
    };

    feed(lines[0]!);
    expect(reader.settings.used).toBeNull();
    expect(reader.settings.model).toBeNull();

    const at1 = feed(lines[1]!);
    expect(reader.settings.used).toBe(27_165);
    expect(reader.settings.usedAt).toBe(at1);
    expect(reader.settings.model).toBe("gemini-4-hydrogen-low");

    feed(lines[2]!);
    const at3 = feed(lines[3]!);
    expect(reader.settings.used).toBe(2_291 + 25_116);
    expect(reader.settings.usedAt).toBe(at3);
    expect(reader.settings.model).toBe("gemini-4-hydrogen-low");

    feed(lines[4]!);
    const at5 = feed(lines[5]!);
    // CHECKPOINT clears used (its own tokens are never context used) and records compactedAt.
    expect(reader.settings.used).toBeNull();
    expect(reader.settings.compactedAt).toBe(at5);
    expect(reader.settings.usedAt).toBe(at5);

    feed(lines[6]!);
    const at7 = feed(lines[7]!);
    expect(reader.settings.used).toBe(2_201 + 23_060);
    expect(reader.settings.usedAt).toBe(at7);
    expect(reader.settings.compactedAt).toBe(at5);
  });

  it("passes over non-DONE steps, tokenless steps, non-SYSTEM checkpoints, damaged lines, and older offsets read later", () => {
    const reader = new AgentSettingsReader("antigravity");
    reader.line("{ damaged json", 0);
    reader.line(
      JSON.stringify({
        step_index: 1,
        source: "MODEL",
        type: "PLANNER_RESPONSE",
        status: "RUNNING",
        model: "gemini-4-neon-high",
        input_tokens: 99_000,
        cache_read_tokens: 1_000,
      }),
      100,
    );
    reader.line(
      JSON.stringify({
        step_index: 2,
        source: "MODEL",
        type: "PLANNER_RESPONSE",
        status: "DONE",
        model: "gemini-4-neon-high",
      }),
      200,
    );
    expect(reader.settings.used).toBeNull();
    expect(reader.settings.model).toBe("gemini-4-neon-high");

    reader.line(
      JSON.stringify({
        step_index: 3,
        source: "MODEL",
        type: "PLANNER_RESPONSE",
        status: "DONE",
        model: "gemini-4-argon-medium",
        input_tokens: 12_000,
        cache_read_tokens: 30_000,
      }),
      500,
    );
    expect(reader.settings.used).toBe(42_000);
    expect(reader.settings.model).toBe("gemini-4-argon-medium");

    // Non-SYSTEM checkpoint is ignored.
    reader.line(JSON.stringify({ step_index: 4, source: "MODEL", type: "CHECKPOINT", status: "DONE" }), 600);
    expect(reader.settings.compactedAt).toBeNull();
    expect(reader.settings.used).toBe(42_000);

    // Non-DONE checkpoint is ignored.
    reader.line(JSON.stringify({ step_index: 5, source: "SYSTEM", type: "CHECKPOINT", status: "RUNNING" }), 700);
    expect(reader.settings.compactedAt).toBeNull();
    expect(reader.settings.used).toBe(42_000);

    // Older planner step read later (load earlier) never replaces a newer count.
    reader.line(
      JSON.stringify({
        step_index: 0,
        source: "MODEL",
        type: "PLANNER_RESPONSE",
        status: "DONE",
        model: "gemini-3.8-flash-low",
        input_tokens: 1_000,
        cache_read_tokens: 0,
      }),
      50,
    );
    expect(reader.settings.used).toBe(42_000);
    expect(reader.settings.model).toBe("gemini-4-argon-medium");
  });
});

describe("Antigravity CLI model windows and context view", () => {
  it("gives 1M for the four model families read on 1.5.18 and null for any other model", () => {
    for (const id of [
      "gemini-4-hydrogen-low",
      "gemini-4-hydrogen-xhigh",
      "gemini-4-neon-high",
      "gemini-4-argon-medium",
      "gemini-3.8-flash-low",
      "GEMINI-4-NEON-LOW",
    ]) {
      expect(agyModelWindow(id), id).toBe(1_000_000);
    }
    for (const other of [
      null,
      "",
      "gemini-4-hydrogen-",
      "claude-opus-5-5",
      "claude-sonnet-5-5",
      "gpt-oss-120b",
      "gemini-pro-orchestrator-neon",
      "gemini-5-alpha-high",
    ]) {
      expect(agyModelWindow(other), String(other)).toBeNull();
    }
  });

  it("computes the ring's numbers, colours, words and no tick for known and unknown models", () => {
    const known = contextView({ agent: "agy", used: 27_407, window: null, model: "gemini-4-hydrogen-low", limits: null, screenRemaining: null });
    expect(known).toEqual({
      used: 27_407,
      limit: 1_000_000,
      percent: 3,
      tickPercent: null,
      headline: "3% · 27.4k / 1M",
      tooltip: "27.4k of 1M",
      source: "the model's 1M window",
      level: "accent",
    });

    expect(contextView({ agent: "agy", used: 790_000, window: null, model: "gemini-4-neon-high", limits: null, screenRemaining: null }).level).toBe("accent");
    expect(contextView({ agent: "agy", used: 800_000, window: null, model: "gemini-4-neon-high", limits: null, screenRemaining: null }).level).toBe("amber");
    expect(contextView({ agent: "agy", used: 890_000, window: null, model: "gemini-4-neon-high", limits: null, screenRemaining: null }).level).toBe("amber");
    expect(contextView({ agent: "agy", used: 900_000, window: null, model: "gemini-4-neon-high", limits: null, screenRemaining: null }).level).toBe("red");

    const unknown = contextView({ agent: "agy", used: 27_407, window: null, model: "claude-opus-5-5", limits: null, screenRemaining: null });
    expect(unknown).toEqual({
      used: 27_407,
      limit: null,
      percent: null,
      tickPercent: null,
      headline: "27.4k used",
      tooltip: "27.4k used",
      source: null,
      level: "accent",
    });

    const empty = contextView({ agent: "agy", used: null, window: null, model: "gemini-4-hydrogen-low", limits: null, screenRemaining: null });
    expect(empty.headline).toBe("Not known yet");
    expect(empty.percent).toBeNull();
    expect(empty.tickPercent).toBeNull();
    expect(empty.source).toBe("the model's 1M window");

    expect(contextCard(known, null)).toMatchObject({ title: "Context", headline: "3% · 27.4k / 1M", source: "the model's 1M window", button: "Compact", disabled: false });
    expect(contextCard(known, "waits")).toMatchObject({ button: "Compact after this turn", disabled: false });
    expect(contextCard(known, "held")).toMatchObject({ button: "Compact after this turn", disabled: true });
    expect(contextCard(known, "running")).toMatchObject({ button: "Compacting…", disabled: true });
  });
});

describe("Antigravity CLI screen checks for Compact", () => {
  it("recognizes empty idle boxes and rejects drafts, command lists, /context views, questions and working screens", () => {
    expect(agyBoxEmpty(idleFixture("idle-start"))).toBe(true);
    expect(agyBoxEmpty(idleFixture("idle-after-reply"))).toBe(true);
    expect(agyBoxEmpty(idleFixture("idle-typed"))).toBe(false);
    expect(agyBoxEmpty(idleFixture("idle-two-lines"))).toBe(false);
    expect(agyBoxEmpty(slashListScreen())).toBe(false);
    expect(agyBoxEmpty(contextViewScreen())).toBe(false);
    expect(agyBoxEmpty(compactWorkingScreen())).toBe(false);
    expect(agyBoxEmpty(idleFixture("working"))).toBe(false);
    expect(agyBoxEmpty(readFileSync(path.join(__dirname, "fixtures", "antigravity", "create-file-ask.txt"), "utf8"))).toBe(false);
  });

  it("reads back /compact with its 1.5.18 single-row command list or plain closed box, and refuses extra text or multiple rows", () => {
    expect(agyCompactTypedRead(compactMenuScreen())).toBe("shows");
    expect(agyCompactTypedRead(compactMenuScreen("/com", ["> /compact  Compact the conversation now."]))).toBe("settling");
    expect(agyCompactTypedRead(slashListScreen())).toBe("settling");
    expect(agyCompactTypedRead(idleFixture("idle-after-reply"))).toBe("settling");
    // Extra text joined to `/compact`, another marked row, or multiple menu rows: differs.
    expect(agyCompactTypedRead(compactMenuScreen("/compact extra"))).toBe("differs");
    expect(
      agyCompactTypedRead(
        compactMenuScreen("/compact", [
          "> /compact  Compact the conversation now.",
          "  /compact-more  Another command",
        ]),
      ),
    ).toBe("differs");
    expect(agyCompactTypedRead(compactMenuScreen("/compact", ["> /clear  Clear the conversation"]))).toBe("differs");
    expect(agyCompactTypedRead(contextViewScreen())).toBe("differs");
    expect(agyCompactTypedRead(compactWorkingScreen())).toBe("differs");
    expect(agyCompactTypedRead(idleFixture("idle-typed"))).toBe("differs");
  });

  it("accepts the 1.5.20 screen with a blank row above the hint, a notice above the box, and multiple or leading blank rows", () => {
    expect(agyBoxEmpty(idleNoticeScreen1520())).toBe(true);
    expect(agyCompactTypedRead(compactMenuScreen1520())).toBe("shows");
    expect(
      agyCompactTypedRead(
        compactMenuScreen("/compact", [
          "> /compact  Compact the conversation now (summarize history to free up the context window).",
          "",
        ]),
      ),
    ).toBe("shows");
    expect(
      agyCompactTypedRead(
        compactMenuScreen1520("/compact", [
          "> /compact  Compact the conversation now (summarize history to free up the context window).",
          "",
          "",
        ]),
      ),
    ).toBe("shows");
    expect(
      agyCompactTypedRead(
        compactMenuScreen1520("/compact", [
          "",
          "> /compact  Compact the conversation now (summarize history to free up the context window).",
        ]),
      ),
    ).toBe("shows");
    expect(
      agyCompactTypedRead(
        compactMenuScreen1520("/compact", [
          "   ",
          "> /compact  Compact the conversation now (summarize history to free up the context window).",
          "\t  ",
        ]),
      ),
    ).toBe("shows");
    // 1.5.18 layout and prefix cases still hold.
    expect(agyCompactTypedRead(compactMenuScreen())).toBe("shows");
    expect(agyCompactTypedRead(compactMenuScreen1520("/com"))).toBe("settling");
    expect(agyCompactTypedRead(compactMenuScreen("/com"))).toBe("settling");
  });

  it("refuses a blank row paired with another non-blank row, a wrong marked row, a wrapped row, or only blank rows", () => {
    expect(agyCompactTypedRead(compactMenuScreen1520())).toBe("shows");
    expect(
      agyCompactTypedRead(
        compactMenuScreen1520("/compact", [
          "> /compact  Compact the conversation now.",
          "",
          "  /context  Show context usage",
        ]),
      ),
    ).toBe("differs");
    expect(
      agyCompactTypedRead(
        compactMenuScreen1520("/compact", [
          "> /context  Show context usage",
          "",
        ]),
      ),
    ).toBe("differs");
    expect(
      agyCompactTypedRead(
        compactMenuScreen1520("/compact", [
          "  /compact  Compact the conversation now.",
          "",
        ]),
      ),
    ).toBe("differs");
    expect(
      agyCompactTypedRead(
        compactMenuScreen1520("/compact", [
          "> /compact  Compact the conversation now",
          "  (summarize history to free up the context window).",
          "",
        ]),
      ),
    ).toBe("differs");
    expect(agyCompactTypedRead(compactMenuScreen1520("/compact", ["", ""]))).toBe("differs");
  });
});

describe("Antigravity CLI Compact through IPC.paneSend against a fake pane", () => {
  const bindingOf = (atPromptOnly = true): SendBinding => ({
    terminalID: "term",
    isAgent: true,
    kind: "agy",
    session: "session",
    run: { connection: 1, arrival: 1 },
    ...(atPromptOnly ? { atPromptOnly: true } : {}),
  });

  interface FakePane {
    readonly writes: unknown[][];
    readonly submitted: string[];
    status: string;
    inputPending: boolean;
    draft: string;
    shown: string | null;
    initialIdleScreen: string | null;
    compactMenu: ((draft: string) => string) | null;
    failing: boolean;
    joins: string;
    closeMenuOnCompact: boolean;
    writeGate: Promise<void> | null;
    compact(): Promise<unknown>;
    send(text: string): Promise<unknown>;
  }

  function makePane(): FakePane {
    registered.handles.clear();
    const p: FakePane = {
      writes: [],
      submitted: [],
      status: "idle",
      inputPending: false,
      draft: "",
      shown: null,
      initialIdleScreen: null,
      compactMenu: null,
      failing: false,
      joins: "",
      closeMenuOnCompact: false,
      writeGate: null,
      compact: async () => undefined,
      send: async () => undefined,
    };
    const gate = async (): Promise<void> => {
      if (p.writeGate !== null) await p.writeGate;
    };
    const screen = (): string => {
      if (p.failing) throw new Error("pane.read failed");
      if (p.shown !== null) return p.shown;
      if (!p.closeMenuOnCompact && p.draft.startsWith("/")) {
        if (p.compactMenu !== null) return p.compactMenu(p.draft);
        if (p.draft === "/compact") return compactMenuScreen("/compact");
        return compactMenuScreen(p.draft, ["> /compact  Compact the conversation now.", "  /clear    Clear the conversation"]);
      }
      if (p.draft === "" && p.initialIdleScreen !== null) return p.initialIdleScreen;
      const rows = idleFixture("idle-after-reply").replace(/\n+$/u, "").split("\n");
      rows[rows.length - 1] = statusLine(p.draft === "" ? "? for shortcuts" : "");
      if (p.draft !== "") {
        const [head, ...more] = p.draft.split("\n");
        rows.splice(rows.length - 3, 1, `> ${head}`, ...more.map((line) => `  ${line}`));
      }
      return `${rows.join("\n")}\n`;
    };
    const backend = {
      prompt: async (_paneId: string, text: string) => {
        await gate();
        p.writes.push(["prompt", text]);
      },
      sendInput: async (_paneId: string, text: string, keys: readonly string[]) => {
        await gate();
        p.writes.push(["input", text, keys]);
      },
      sendText: async (_paneId: string, text: string) => {
        await gate();
        p.writes.push(["text", text]);
        p.draft += text + p.joins;
      },
      agentKeys: async (_paneId: string, keys: readonly string[]) => {
        await gate();
        p.writes.push(["keys", keys]);
        if (keys.includes("Enter")) {
          p.submitted.push(p.draft);
          p.draft = "";
        }
      },
      promptIO: () => ({
        paneRead: async () => screen(),
        paneSendKeys: async (_paneId: string, keys: readonly string[]) => {
          p.writes.push(["keys", keys]);
        },
      }),
    };
    registerIpc({
      hosts: {
        backend: () => backend,
        pane: () => ({ paneID: "pane", terminalID: "term", workspaceID: "w1", tabID: "t1", focused: false, revision: 1, agent: "agy", agentStatus: p.status }),
        agent: () => ({
          paneID: "pane",
          terminalID: "term",
          agent: "agy",
          agentStatus: p.status,
          inputPending: p.inputPending,
          agentSession: { source: "herdr:agy", agent: "agy", kind: "id", value: "session" },
        }),
        run: () => ({ connection: 1, arrival: 1 }),
        fresh: async () => true,
        refresh: async () => undefined,
      },
      chat: { grokFiles: async () => undefined },
      paneInputs: { generation: () => 0 },
      prompts: { sendRead: async () => screen() },
      pickSettleMs: 0,
    } as never);
    const handleSend = registered.handles.get(IPC.paneSend)!;
    p.compact = () => handleSend(ipcEvent, "mini", "pane", "/compact", bindingOf(true)) as Promise<unknown>;
    p.send = (text) => handleSend(ipcEvent, "mini", "pane", text, bindingOf(false)) as Promise<unknown>;
    return p;
  }

  it("types `/compact` and one Return into an empty idle box with the 1.5.18 single-row slash menu (and with a closed box)", async () => {
    const withMenu = makePane();
    await withMenu.compact();
    expect(withMenu.writes).toEqual([["text", "/compact"], ["keys", ["Enter"]]]);
    expect(withMenu.submitted).toEqual(["/compact"]);

    const closed = makePane();
    closed.closeMenuOnCompact = true;
    await closed.compact();
    expect(closed.writes).toEqual([["text", "/compact"], ["keys", ["Enter"]]]);
    expect(closed.submitted).toEqual(["/compact"]);
  });

  it("writes nothing over a draft, open slash list, /context view, permission question, working turn or failed read", async () => {
    const draft = makePane();
    draft.shown = idleFixture("idle-typed");
    await expect(draft.compact()).rejects.toThrow("Not sent: Antigravity CLI's box has text in it. Send or clear it, then pick again.");
    expect(draft.writes).toEqual([]);

    for (const screen of [
      slashListScreen(),
      contextViewScreen(),
      compactWorkingScreen(),
      idleFixture("working"),
      readFileSync(path.join(__dirname, "fixtures", "antigravity", "create-file-ask.txt"), "utf8"),
    ]) {
      const blocked = makePane();
      blocked.shown = screen;
      await expect(blocked.compact()).rejects.toThrow("Not sent: Antigravity CLI's box is not on its screen now (a dialog or a list). Check its terminal.");
      expect(blocked.writes).toEqual([]);
    }

    const failed = makePane();
    failed.failing = true;
    await expect(failed.compact()).rejects.toThrow("Not sent: the pane did not answer. Check its terminal.");
    expect(failed.writes).toEqual([]);

    const working = makePane();
    working.status = "working";
    await expect(working.compact()).rejects.toThrow(notAtPromptText);
    expect(working.writes).toEqual([]);

    const asking = makePane();
    asking.inputPending = true;
    await expect(asking.compact()).rejects.toThrow(notAtPromptText);
    expect(asking.writes).toEqual([]);
  });

  it("refuses Return when extra text joins `/compact` before Return", async () => {
    const p = makePane();
    p.joins = " extra";
    await expect(p.compact()).rejects.toThrow(typedCommandLeftText("Antigravity CLI", "/compact", false));
    expect(p.writes).toEqual([["text", "/compact"]]);
    expect(p.submitted).toEqual([]);
  });

  it("types `/compact` and presses one Return on the 1.5.20 screen with a blank row above the hint and a notice above the box", async () => {
    const p = makePane();
    p.initialIdleScreen = idleNoticeScreen1520();
    p.compactMenu = (draft) => compactMenuScreen1520(draft);
    await p.compact();
    expect(p.writes).toEqual([["text", "/compact"], ["keys", ["Enter"]]]);
    expect(p.submitted).toEqual(["/compact"]);
  });

  it("withholds Return when a 1.5.20 blank-row menu also holds another non-blank row or marks another command", async () => {
    const clean = makePane();
    clean.initialIdleScreen = idleNoticeScreen1520();
    clean.compactMenu = (draft) => compactMenuScreen1520(draft);
    await clean.compact();
    expect(clean.submitted).toEqual(["/compact"]);

    const extraRow = makePane();
    extraRow.initialIdleScreen = idleNoticeScreen1520();
    extraRow.compactMenu = (draft) =>
      compactMenuScreen1520(draft, [
        "> /compact  Compact the conversation now.",
        "",
        "  /context  Show context usage",
      ]);
    await expect(extraRow.compact()).rejects.toThrow(typedCommandLeftText("Antigravity CLI", "/compact", false));
    expect(extraRow.writes).toEqual([["text", "/compact"]]);
    expect(extraRow.submitted).toEqual([]);

    const wrongMark = makePane();
    wrongMark.initialIdleScreen = idleNoticeScreen1520();
    wrongMark.compactMenu = (draft) =>
      compactMenuScreen1520(draft, [
        "> /context  Show context usage",
        "",
      ]);
    await expect(wrongMark.compact()).rejects.toThrow(typedCommandLeftText("Antigravity CLI", "/compact", false));
    expect(wrongMark.writes).toEqual([["text", "/compact"]]);
    expect(wrongMark.submitted).toEqual([]);
  });
});

describe("Antigravity CLI ContextRing and AgentPicks lifecycle", () => {
  let sent: { text: string; binding: SendBinding }[] = [];
  let sendResult: () => Promise<void> = async () => undefined;

  function agyHost(status = "idle", inputPending = false): HostView {
    const topology = decodeSessionTopology({
      version: "0.9.5",
      protocol: 22,
      workspaces: [],
      tabs: [],
      panes: [{ pane_id: "w1:p1", terminal_id: "t-7", workspace_id: "w1", tab_id: "w1:t1", focused: false, agent: "agy", agent_status: status, revision: 1 }],
      layouts: [],
      agents: [{ pane_id: "w1:p1", agent: "agy", agent_status: status, input_pending: inputPending }],
    });
    return { id: "host-a", name: "Host A", state: "connected", topology, run: { connection: 2, arrivals: { "w1:p1": 1 } } } as unknown as HostView;
  }

  const row = { paneID: "w1:p1", name: "Notes", workspaceLabel: "work", kind: "agy", isAgent: true, status: "idle" } as unknown as SidebarRow;
  const key = "host-a/w1:p1";
  const scope = { terminalID: "t-7", session: null };

  beforeEach(() => {
    agentPicks.clear();
    sent = [];
    sendResult = async () => undefined;
    vi.stubGlobal("window", {
      addEventListener: () => undefined,
      removeEventListener: () => undefined,
      herdrDesktop: {
        sendToPane: async (_host: string, _pane: string, text: string, binding: SendBinding) => {
          sent.push({ text, binding });
          return sendResult();
        },
        copyText: () => undefined,
      },
    });
  });

  const flush = async (): Promise<void> => {
    for (let i = 0; i < 8; i += 1) await Promise.resolve();
  };

  it("renders the ring on an Antigravity pane, opens its card with no tick, and leaves screen-row chips untouched", () => {
    const host = agyHost("idle");
    const context = pickContext(host, "w1:p1")!;
    agentPicks.receiveMode(key, { scope, run: context.binding.run ?? null, agent: "agy", mode: "auto", agyRow: { mode: "auto", model: "Gemini 4 Neon", level: "high" } });
    agentPicks.receive(
      key,
      { scope, model: "gemini-4-hydrogen-low", modelLabel: "gemini-4-hydrogen-low", effort: null, used: 27_407, window: null, compactedAt: null, usedAt: 400 },
      null,
    );
    // Chips still show the screen's row (Gemini 4 Neon / high), never overwritten by the older transcript turn.
    expect(agentPicks.chip(key, "model", context.binding).label).toBe("Gemini 4 Neon");
    expect(agentPicks.chip(key, "effort", context.binding).label).toBe("High");

    const ui = new HookHost(ContextRing as (props: object) => unknown, { host, row });
    ui.render();
    let all = elements(ui.tree) as Node[];
    const ringButton = all.find((e) => e.type === "button" && String(e.props["className"] ?? "").includes("ctx-ring"))!;
    expect(ringButton).toBeDefined();
    expect(ringButton.props["title"]).toBe("27.4k of 1M");

    // Open the card and check headline, source, no tick, and Compact button.
    (ringButton.props["onClick"] as () => void)();
    ui.render();
    all = elements(ui.tree) as Node[];
    expect(all.some((e) => e.props["className"] === "cc-tick")).toBe(false);
    const textOf = (cls: string) => all.find((e) => e.props["className"] === cls)?.props["children"];
    expect(textOf("cc-h")).toBe("3% · 27.4k / 1M");
    expect(textOf("cc-s")).toBe("the model's 1M window");
    const compactBtn = all.find((e) => e.type === "button" && String(e.props["className"] ?? "").includes("btn"))!;
    expect(compactBtn.props["children"]).toBe("Compact");
    expect(compactBtn.props["aria-disabled"]).toBe(false);
    ui.unmount();
  });

  it("holds Compact while working, ignores a second press while held or running, sends once at prompt, and settles on a newer CHECKPOINT", async () => {
    const working = agyHost("working");
    const workingCtx = pickContext(working, "w1:p1")!;
    agentPicks.receive(key, { scope, model: "gemini-4-hydrogen-low", modelLabel: "gemini-4-hydrogen-low", effort: null, used: 27_407, window: null, compactedAt: 100, usedAt: 400 }, null);

    agentPicks.pick(workingCtx, { kind: "compact", value: "compact", label: "Compact" });
    expect(agentPicks.compacting(key, workingCtx.binding)).toBe("held");
    // Second press while held does nothing.
    agentPicks.pick(workingCtx, { kind: "compact", value: "compact", label: "Compact" });
    await flush();
    expect(sent).toEqual([]);

    // Pane returns to idle: held Compact goes once.
    const idle = agyHost("idle");
    const idleCtx = pickContext(idle, "w1:p1")!;
    agentPicks.sync(key, idleCtx);
    await flush();
    expect(sent).toHaveLength(1);
    expect(sent[0]!.text).toBe("/compact");
    expect(sent[0]!.binding.atPromptOnly).toBe(true);
    expect(agentPicks.compacting(key, idleCtx.binding)).toBe("running");

    // Second press while running does nothing.
    agentPicks.pick(idleCtx, { kind: "compact", value: "compact", label: "Compact" });
    await flush();
    expect(sent).toHaveLength(1);

    // An older compaction (<= baseline 100) does not settle it.
    agentPicks.receive(key, { scope, model: "gemini-4-hydrogen-low", modelLabel: "gemini-4-hydrogen-low", effort: null, used: 27_407, window: null, compactedAt: 100, usedAt: 400 }, null);
    expect(agentPicks.compacting(key, idleCtx.binding)).toBe("running");

    // A newer CHECKPOINT (> 100) settles the compacting state.
    agentPicks.receive(key, { scope, model: "gemini-4-hydrogen-low", modelLabel: "gemini-4-hydrogen-low", effort: null, used: null, window: null, compactedAt: 900, usedAt: 900 }, null);
    expect(agentPicks.compacting(key, idleCtx.binding)).toBeNull();
  });

  it("expires compacting after the existing Compact wait bound if no CHECKPOINT arrives", async () => {
    vi.useFakeTimers();
    try {
      const idle = agyHost("idle");
      const ctx = pickContext(idle, "w1:p1")!;
      agentPicks.pick(ctx, { kind: "compact", value: "compact", label: "Compact" });
      await flush();
      expect(agentPicks.compacting(key, ctx.binding)).toBe("running");
      vi.advanceTimersByTime(compactWaitMs + 1);
      expect(agentPicks.compacting(key, ctx.binding)).toBeNull();
    } finally {
      vi.useRealTimers();
    }
  });
});

describe("Antigravity CLI Chat compaction notice", () => {
  it("shows CHECKPOINT as the one-line compaction notice with no summary text, keeps `/compact` USER_INPUT, and has 0 unknown steps", () => {
    const parser = new TranscriptParser("antigravity");
    const builder = new ChatTimelineBuilder();
    let offset = 0;
    for (const line of compactionTranscript()) {
      builder.apply(parser.parse(line, offset).events, offset);
      offset += Buffer.byteLength(line) + 1;
    }
    const built = builder.timeline;
    expect(shown(built)).toEqual([
      "user:Summarize the notes file.",
      "agent:The notes file lists three milestones.",
      "user:List the open items.",
      "agent:Two items remain open.",
      "user:/compact",
      "notice:Conversation compacted",
      "user:Continue with item one.",
      "agent:Starting item one now.",
    ]);
    expect(JSON.stringify(built)).not.toContain("Private checkpoint summary");
    expect(JSON.stringify(built)).not.toContain("Resuming from a compaction");
    expect(Object.fromEntries(parser.stats.unknownTypes)).toEqual({});
    expect(parser.stats.malformed).toBe(0);
  });

  it("does not emit a compaction notice for a non-DONE CHECKPOINT", () => {
    const parser = new TranscriptParser("antigravity");
    const result = parser.parse(
      JSON.stringify({
        step_index: 5,
        source: "SYSTEM",
        type: "CHECKPOINT",
        status: "RUNNING",
        created_at: "2026-11-28T01:27:31Z",
        content: "In progress summary",
      }),
      0,
    );
    expect(result.events).toEqual([]);
  });
});
