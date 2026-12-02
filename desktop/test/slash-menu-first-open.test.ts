// The menu above the Mac's message box the first time it opens on a pane,
// main's answer held 2 s on the fake clock: what shows before the answer,
// what shows when it lands with no further key, and what typing it again
// shows. On the real Composer (the small hooks host, a fake bridge).

import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

import { decodeSessionTopology } from "../src/main/herdr/wire";
import type { HostView } from "../src/shared/ipc-contract";
import type { SidebarRow } from "../src/shared/sidebar-model";
import { elements, find, HookHost } from "./support/fake-hooks";

vi.mock("react", async (importOriginal) => {
  const actual = await importOriginal<typeof import("react")>();
  const { fakeReact } = await import("./support/fake-hooks");
  return { ...actual, ...fakeReact, default: { ...actual, ...fakeReact } };
});

const { Composer } = await import("../src/renderer/components/MainPane");
const { composerDrafts } = await import("../src/renderer/components/composer-drafts");
const { pendingMessages } = await import("../src/renderer/chat/chat-state");
const { commandRows } = await import("../src/renderer/chat/command-rows");
const { slashMenuEntries } = await import("../src/renderer/chat/slash-menu-entries");
const { ChatService, slashTranscriptWaitMs } = await import("../src/main/chat/service");

const answerMs = 2_000;
const skills = [
  { name: "humanize", description: "Plain words" },
  { name: "chart-kit", description: "Draws charts" },
];

let asked: unknown[][] = [];

beforeEach(() => {
  vi.useFakeTimers();
  asked = [];
  composerDrafts.clear();
  commandRows.clear();
  pendingMessages.clear();
  slashMenuEntries.clear();
  vi.stubGlobal("window", {
    herdrDesktop: {
      sendToPane: () => Promise.resolve(),
      // Main reads the rows on a slow link: each answer lands answerMs after it was asked.
      slashEntries: (...args: unknown[]) => {
        asked.push(args);
        return new Promise((resolve) => setTimeout(() => resolve(skills), answerMs));
      },
      copyText: () => undefined,
    },
  });
});

afterEach(() => {
  vi.useRealTimers();
});

function hostOf(agent: string, session = "s-1"): HostView {
  const topology = decodeSessionTopology({
    version: "0.9.5",
    protocol: 22,
    workspaces: [],
    tabs: [],
    panes: [
      { pane_id: "w1:p1", terminal_id: "t1", workspace_id: "w1", tab_id: "w1:t1", focused: false, agent_status: "idle", agent, revision: 1 },
      { pane_id: "w1:p2", terminal_id: "t2", workspace_id: "w1", tab_id: "w1:t1", focused: false, agent_status: "idle", agent, revision: 1 },
    ],
    layouts: [],
    agents: [
      { pane_id: "w1:p1", agent, agent_status: "idle", agent_session: { source: `herdr:${agent}`, agent, kind: "id", value: session } },
      { pane_id: "w1:p2", agent, agent_status: "idle", agent_session: { source: `herdr:${agent}`, agent, kind: "id", value: "s-9" } },
    ],
  });
  return { id: "mac-mini", name: "Mac mini", state: "connected", topology, run: { connection: 1, arrivals: { "w1:p1": 1, "w1:p2": 1 } } } as unknown as HostView;
}

const rowOf = (kind: string, paneID = "w1:p1") => ({ paneID, name: "Notes", workspaceLabel: "notes", kind, isAgent: true, status: "idle" }) as unknown as SidebarRow;

function box(agent: string, paneID = "w1:p1") {
  const ui = new HookHost(Composer as (props: object) => unknown, { host: hostOf(agent), row: rowOf(agent, paneID) });
  ui.render();
  const textarea = () => find(ui.tree, "textarea")!;
  const value = () => textarea().props["value"] as string;
  let caret = 0;
  const element = { style: {} as Record<string, string>, scrollHeight: 24, focus: () => undefined, setSelectionRange: (start: number) => (caret = start) };
  const attach = () => {
    const ref = textarea().props["ref"] as { current: unknown } | undefined;
    if (ref !== undefined) ref.current = element;
  };
  attach();
  const type = (next: string, at = next.length) => {
    caret = at;
    (textarea().props["onChange"] as (e: unknown) => void)({ target: { value: next, selectionStart: at }, nativeEvent: { inputType: "insertText", isComposing: false } });
    attach();
  };
  /** Types each character at the caret, as a person does. */
  const typeOn = (characters: string) => {
    for (const character of characters) {
      const text = value();
      type(text.slice(0, caret) + character + text.slice(caret), caret + character.length);
    }
  };
  const rows = () => elements(ui.tree).filter((e) => e.type === "div" && typeof e.props["className"] === "string" && (e.props["className"] as string).startsWith("sm-row"));
  const rowNames = () => rows().map((row) => (elements(row).find((e) => e.props["className"] === "sm-n")?.props["children"] as string) ?? "");
  const marked = () => rows().filter((row) => row.props["className"] === "sm-row on").length;
  /** Lets the fake clock run `ms` with no key pressed; nothing renders the box but the store's own change. */
  const wait = async (ms: number) => {
    await vi.advanceTimersByTimeAsync(ms);
    attach();
  };
  return { ui, value, type, typeOn, rowNames, marked, wait, caret: () => caret };
}

describe("the first open on a pane, main answering 2 s later", () => {
  it('"/" typed, then "hum" before the answer (Claude Code): nothing before, the skill when it lands, the same typed again', async () => {
    const b = box("claude");
    b.typeOn("/");
    b.typeOn("hum");
    await b.wait(answerMs - 1);
    expect(b.rowNames()).toEqual([]);
    await b.wait(1);
    expect(b.rowNames()).toEqual(["/humanize"]);
    expect(b.value()).toBe("/hum");
    // One open, one question to main.
    expect(asked).toEqual([["mac-mini", "w1:p1", "/"]]);
    b.type("");
    b.typeOn("/hum");
    // Typed again: the rows at once, and main asked once more (it answers from what it keeps).
    expect(b.rowNames()).toEqual(["/humanize"]);
    expect(asked).toHaveLength(2);
  });

  it('"$hum" typed at once (Codex): nothing before, the skill when it lands, the same typed again', async () => {
    const b = box("codex");
    b.typeOn("$hum");
    await b.wait(answerMs - 1);
    expect(b.rowNames()).toEqual([]);
    await b.wait(1);
    expect(b.rowNames()).toEqual(["$humanize"]);
    expect(b.value()).toBe("$hum");
    expect(asked).toEqual([["mac-mini", "w1:p1", "$"]]);
    b.type("");
    b.typeOn("$hum");
    expect(b.rowNames()).toEqual(["$humanize"]);
    expect(asked).toHaveLength(2);
  });

  it('a space then "/hum" in the middle of a message (Claude Code): nothing before, the skill when it lands, no row marked', async () => {
    const b = box("claude");
    b.type("tidy this", 9);
    b.typeOn(" /hum");
    await b.wait(answerMs - 1);
    expect(b.rowNames()).toEqual([]);
    await b.wait(1);
    expect(b.rowNames()).toEqual(["/humanize"]);
    expect(b.marked()).toBe(0);
    expect(b.value()).toBe("tidy this /hum");
    expect(b.caret()).toBe(14);
    expect(asked).toEqual([["mac-mini", "w1:p1", "/", true]]);
    // Typed again in a new word: the rows at once.
    b.typeOn(" /hum");
    expect(b.rowNames()).toEqual(["/humanize"]);
  });

  it('Codex: a space then "$hum" in the middle of a message waits for the answer, then shows the skill', async () => {
    const b = box("codex");
    b.type("tidy this", 9);
    b.typeOn(" $hum");
    await b.wait(answerMs - 1);
    expect(b.rowNames()).toEqual([]);
    await b.wait(1);
    expect(b.rowNames()).toEqual(["$humanize"]);
    expect(b.marked()).toBe(0);
  });

  it("typed again while main is still reading: no second question, and the rows show when the one answer lands", async () => {
    const b = box("codex");
    b.typeOn("$hum");
    await b.wait(500);
    b.type("");
    b.typeOn("$hum");
    expect(asked).toHaveLength(1);
    await b.wait(answerMs - 500);
    expect(b.rowNames()).toEqual(["$humanize"]);
    expect(asked).toHaveLength(1);
  });

  it("the person typed on before the answer: nothing opens when it lands", async () => {
    const b = box("claude");
    b.typeOn("/hum please");
    await b.wait(answerMs);
    expect(b.rowNames()).toEqual([]);
    expect(b.value()).toBe("/hum please");
    const c = box("codex");
    c.type("tidy this", 9);
    c.typeOn(" $hum and more");
    await c.wait(answerMs);
    expect(c.rowNames()).toEqual([]);
  });

  it("rows read for one pane never show in another pane's box", async () => {
    const first = box("codex");
    first.typeOn("$hum");
    await first.wait(answerMs);
    expect(first.rowNames()).toEqual(["$humanize"]);
    // The other pane's box, opened with main's answer for it held: nothing of the first pane's shows.
    const answers: ((rows: unknown) => void)[] = [];
    vi.stubGlobal("window", {
      herdrDesktop: {
        sendToPane: () => Promise.resolve(),
        slashEntries: (...args: unknown[]) => {
          asked.push(args);
          return new Promise((resolve) => answers.push(resolve));
        },
        copyText: () => undefined,
      },
    });
    const second = box("codex", "w1:p2");
    second.typeOn("$hum");
    await second.wait(answerMs);
    expect(second.rowNames()).toEqual([]);
    expect(asked.at(-1)).toEqual(["mac-mini", "w1:p2", "$"]);
    answers.shift()!([{ name: "chart-kit", description: "Draws charts" }]);
    await second.wait(0);
    second.type("$");
    expect(second.rowNames()).toEqual(["$chart-kit"]);
  });
});

/**
 * Main's real ChatService for a Codex pane whose Chat is open in the window: its transcript is still being looked for
 * (on a slow link) until `found()`; a skill sits in its home's skills folder. The box's bridge asks it.
 */
function codexChat() {
  const home = "/home/sam";
  const session = "0198f0e0-0000-7000-8000-000000000001";
  const rollout = `${home}/.codex/sessions/2026/12/01/rollout-2026-12-01T00-00-00-${session}.jsonl`;
  const files: Record<string, string> = {
    [`${home}/.codex/skills/humanize/SKILL.md`]: "---\nname: humanize\ndescription: Plain words\n---\n",
    [rollout]: `${JSON.stringify({ timestamp: "2026-12-01T00:00:00.000Z", type: "session_meta", payload: { id: session, cwd: "/work/app" } })}\n`,
  };
  const has = (path: string): boolean => path in files || Object.keys(files).some((file) => file.startsWith(`${path}/`));
  const looking: ((path: string | null) => void)[] = [];
  const lists: string[] = [];
  const reader = {
    locate: () => new Promise<string | null>((resolve) => looking.push(resolve)),
    home: async () => home,
    realpath: async (path: string) => (has(path) ? path : null),
    list: async (folder: string) => {
      lists.push(folder);
      return [...new Set(Object.keys(files).filter((file) => file.startsWith(`${folder}/`)).map((file) => file.slice(folder.length + 1).split("/")[0]!))];
    },
    size: async (path: string) => files[path]?.length ?? 0,
    read: async (path: string) => new TextEncoder().encode(files[path] ?? ""),
  };
  const agent = { paneID: "w1:p1", agent: "codex", cwd: "/work/app", agentSession: { source: "herdr:codex", agent: "codex", kind: "id", value: session } };
  const hosts = {
    backend: () => ({ kind: "herdr", transcripts: () => reader }),
    pane: () => ({ paneID: "w1:p1", agent: "codex", cwd: "/work/app", terminalID: "t1" }),
    agent: () => agent,
    hostAgentPanes: () => ["w1:p1"],
    connection: () => 1,
  };
  const service = new ChatService(hosts as never, "chat", { pollIntervalMs: 5 });
  const owner = { id: 1, send: () => undefined, isDestroyed: () => false } as never;
  service.open(owner, "mac-mini", "w1:p1");
  const questions: unknown[][] = [];
  vi.stubGlobal("window", {
    herdrDesktop: {
      sendToPane: () => Promise.resolve(),
      slashEntries: (hostId: string, paneId: string, character: string, word?: boolean, more?: boolean) => {
        questions.push([hostId, paneId, character, word, more]);
        return service.slashEntries(owner, hostId, paneId, character, word === true, more === true);
      },
      copyText: () => undefined,
    },
  });
  return {
    service,
    owner,
    questions,
    lists,
    /** The transcript is found. */
    found: () => {
      for (const answer of looking.splice(0)) answer(rollout);
    },
    looking: () => looking.length,
  };
}

const sleep = (ms: number) => new Promise((resolve) => setTimeout(resolve, ms));

describe("the first open while the pane's Chat is still finding its transcript", () => {
  it("Codex: main waits for the transcript, then answers: the skill shows in that open with no second typing", async () => {
    vi.useRealTimers();
    const m = codexChat();
    try {
      await sleep(20);
      expect(m.looking()).toBeGreaterThan(0);
      const b = box("codex");
      b.typeOn("$hum");
      await sleep(20);
      expect(b.rowNames()).toEqual([]);
      // Still asking: nothing is read before the transcript is found.
      expect(m.lists).toEqual([]);
      m.found();
      await sleep(80);
      b.ui.render();
      expect(b.rowNames()).toEqual(["$humanize"]);
      expect(b.value()).toBe("$hum");
      // One open, one question, one read of the folder.
      expect(m.questions).toHaveLength(1);
      expect(m.lists).toEqual(["/home/sam/.codex/skills"]);
      b.type("");
      b.typeOn("$hum");
      await sleep(80);
      b.ui.render();
      expect(b.rowNames()).toEqual(["$humanize"]);
      expect(m.questions).toHaveLength(2);
      expect(m.lists).toEqual(["/home/sam/.codex/skills"]);
    } finally {
      m.service.closeAll();
    }
  });

  it("Codex, a word in a message: the list waits open, and the skill shows when the transcript is found", async () => {
    vi.useRealTimers();
    const m = codexChat();
    try {
      await sleep(20);
      const b = box("codex");
      b.type("tidy this", 9);
      b.typeOn(" $hum");
      await sleep(20);
      expect(b.rowNames()).toEqual([]);
      m.found();
      await sleep(80);
      b.ui.render();
      expect(b.rowNames()).toEqual(["$humanize"]);
      expect(b.marked()).toBe(0);
      expect(m.questions).toEqual([["mac-mini", "w1:p1", "$", true, undefined]]);
    } finally {
      m.service.closeAll();
    }
  });

  it("the person typed on (a space) before the transcript was found: nothing opens when it is", async () => {
    vi.useRealTimers();
    const m = codexChat();
    try {
      await sleep(20);
      const b = box("codex");
      b.typeOn("$hum please");
      m.found();
      await sleep(80);
      b.ui.render();
      expect(b.rowNames()).toEqual([]);
      expect(b.value()).toBe("$hum please");
    } finally {
      m.service.closeAll();
    }
  });
});

describe("main's wait for the transcript has its ends", () => {
  it("answers as before after 20 s when the transcript is still not found", async () => {
    vi.useRealTimers();
    const m = codexChat();
    try {
      await sleep(20);
      vi.useFakeTimers();
      let answered: unknown = "none yet";
      void m.service.slashEntries(m.owner, "mac-mini", "w1:p1", "$").then((answer) => (answered = answer));
      await vi.advanceTimersByTimeAsync(slashTranscriptWaitMs - 1);
      expect(answered).toBe("none yet");
      await vi.advanceTimersByTimeAsync(1);
      expect(answered).toBeNull();
      expect(m.lists).toEqual([]);
    } finally {
      vi.useRealTimers();
      m.service.closeAll();
    }
  });

  it("answers at once when the window's Chat goes while it waits", async () => {
    vi.useRealTimers();
    const m = codexChat();
    await sleep(20);
    let answered: unknown = "none yet";
    const asked = m.service.slashEntries(m.owner, "mac-mini", "w1:p1", "$").then((answer) => (answered = answer));
    await sleep(20);
    expect(answered).toBe("none yet");
    m.service.close(m.owner);
    await asked;
    expect(answered).toBeNull();
  });

  it("Codex's / (its built-in commands) and a question for more never wait", async () => {
    vi.useRealTimers();
    const m = codexChat();
    try {
      await sleep(20);
      expect(m.looking()).toBeGreaterThan(0);
      expect(await m.service.slashEntries(m.owner, "mac-mini", "w1:p1", "/")).toEqual([]);
      expect(await m.service.slashEntries(m.owner, "mac-mini", "w1:p1", "$", false, true)).toBeNull();
    } finally {
      m.service.closeAll();
    }
  });
});
