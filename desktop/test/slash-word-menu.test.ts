// The menu at the start of a word in the middle of a message (shared/slash-menu.ts,
// renderer/components/SlashMenu.tsx, main/chat/slash-entries.ts): Claude Code's
// "/" and Codex's "$" typed right after a space or a line break, with words
// before it and the caret at the end of its word, open a list of skills only;
// Codex's "/" and Grok's open nothing there. A path never stands as such a word
// (a second "/" closes it for good), nor does pasted or composed text. A pick
// replaces only that word; Esc, the caret leaving the word, white space or no
// row matching close it. The list shows once a letter follows the character, and
// it is only an offer: no row is marked, and Return, Up and every other key are
// the box's own until Down marks a row (Tab, a click or a marked Return picks).
// The Send that follows is an ordinary message, the same plan as the same words
// typed without the menu, with or without a picture.

import { readFileSync } from "node:fs";
import path from "node:path";

import { beforeEach, describe, expect, it, vi } from "vitest";

import { SlashFolderEntries, type SlashFolderReader } from "../src/main/chat/slash-entries";
import { planSend } from "../src/main/herdr/send";
import { decodeSessionTopology } from "../src/main/herdr/wire";
import { joinedMessage } from "../src/shared/attachments";
import { TranscriptNotFoundError } from "../src/shared/chat/feed";
import type { HostView } from "../src/shared/ipc-contract";
import type { SidebarRow } from "../src/shared/sidebar-model";
import { sendsAsCommand } from "../src/shared/slash-command";
import {
  builtinEntries,
  slashFolders,
  slashMenuOnCaret,
  slashMenuOnEdit,
  slashOpenerOf,
  slashPickInWord,
  slashWordMenuAllowed,
  slashWordOpeners,
  slashWordCloses,
  slashWordKey,
  slashWordQuery,
  slashWordShows,
  type SlashMenuKeyPress,
  type SlashMenuOpen,
} from "../src/shared/slash-menu";
import { elements, find, HookHost } from "./support/fake-hooks";
import { repoRoot } from "./support/swift-fixtures";

vi.mock("react", async (importOriginal) => {
  const actual = await importOriginal<typeof import("react")>();
  const { fakeReact } = await import("./support/fake-hooks");
  return { ...actual, ...fakeReact, default: { ...actual, ...fakeReact } };
});

const { Composer } = await import("../src/renderer/components/MainPane");
const { composerDrafts, draftKey } = await import("../src/renderer/components/composer-drafts");
const { pendingMessages } = await import("../src/renderer/chat/chat-state");
const { commandRows } = await import("../src/renderer/chat/command-rows");
const { slashMenuEntries } = await import("../src/renderer/chat/slash-menu-entries");

const table = JSON.parse(readFileSync(path.join(repoRoot, "Tests/Fixtures/slash-menu/table.json"), "utf8")) as {
  inWords: Record<string, { character: string; source: string }[]>;
};

// MARK: - the rule

/** Types `characters` one by one at the end of `start`, as a person does; where the menu is open after each. */
function typeAlong(start: string, characters: string, kind: string): (SlashMenuOpen | null)[] {
  const starts = (slashWordOpeners[kind] ?? []).map((opener) => opener.character);
  let text = start;
  let open: SlashMenuOpen | null = null;
  const out: (SlashMenuOpen | null)[] = [];
  for (const character of characters) {
    const after = text + character;
    open = slashMenuOnEdit(open, { before: text, after, caret: after.length, typed: true }, [], starts);
    text = after;
    out.push(open);
  }
  return out;
}

describe("the rule", () => {
  it("equals the shared fixture: Claude Code / and Codex $ in a word, skills only; no other agent", () => {
    expect(slashWordOpeners).toEqual(table.inWords);
    expect(slashOpenerOf("claude", "/", true)?.source).toBe("claude-skills");
    expect(slashOpenerOf("codex", "$", true)?.source).toBe("codex-skills");
    expect(slashOpenerOf("codex", "/", true)).toBeNull();
    expect(slashOpenerOf("grok", "/", true)).toBeNull();
    expect(slashOpenerOf("cursor", "/", true)).toBeNull();
    // Claude Code's built-in list marks none of its rows as a skill: none of them in a word.
    expect(builtinEntries("claude-skills")).toEqual([]);
  });

  it("opens after a space and after a line break, the caret at the end of its word", () => {
    expect(typeAlong("fix this with ", "/", "claude")).toEqual([{ character: "/", at: 14 }]);
    expect(typeAlong("first line\n", "/", "claude")).toEqual([{ character: "/", at: 11 }]);
    expect(typeAlong("use ", "$", "codex")).toEqual([{ character: "$", at: 4 }]);
    // Before a space with text after it: the caret is at the end of the word.
    expect(slashMenuOnEdit(null, { before: "fix  please", after: "fix / please", caret: 5, typed: true }, [], ["/"])).toEqual({ character: "/", at: 4 });
    // Not before a word that goes on after the caret.
    expect(slashMenuOnEdit(null, { before: "fix abc", after: "fix /abc", caret: 5, typed: true }, [], ["/"])).toBeNull();
  });

  it("not for Codex's / or Grok's there, nor after another character, nor with no word before it", () => {
    expect(typeAlong("use ", "/", "codex")).toEqual([null]);
    expect(typeAlong("look ", "/", "grok")).toEqual([null]);
    expect(typeAlong("look ", "/", "cursor")).toEqual([null]);
    expect(typeAlong("a", "/", "claude")).toEqual([null]);
    // Only white space before it: the line would start with the word and go as a command; not opened there.
    expect(typeAlong("  ", "/", "claude")).toEqual([null]);
    expect(typeAlong("\n", "$", "codex")).toEqual([null]);
  });

  it("a path never stands: ./a/b, src/a and a URL never open it, /Users/demo/a closes at its second / for good", () => {
    for (const path of ["./a/b", "src/a", "https://example.com/a/b", "~/notes/a"]) {
      expect(typeAlong("see ", path, "claude").every((open) => open === null)).toBe(true);
    }
    const users = typeAlong("see ", "/Users/demo/a", "claude");
    // "/" alone is a skill's start as much as a path's; the word's second "/" closes it, and nothing opens it again.
    expect(users.slice(0, 6).every((open) => open !== null)).toBe(true);
    expect(users.slice(6).every((open) => open === null)).toBe(true);
    // A word that already holds a "/" (the caret before it) is no menu either.
    expect(slashWordQuery("see /hu/x", 7, 4, "/")).toBeNull();
    expect(slashWordQuery("see /hu/x", 6, 4, "/")).toBeNull();
  });

  it("closes on white space and when the caret leaves the word; the query is what is typed after the character", () => {
    const open: SlashMenuOpen = { character: "/", at: 4 };
    expect(slashWordQuery("fix /hum", 8, 4, "/")).toBe("hum");
    expect(slashMenuOnEdit(open, { before: "fix /hum", after: "fix /hum ", caret: 9, typed: true }, [], ["/"])).toBeNull();
    expect(slashMenuOnEdit(open, { before: "fix /hum", after: "fix /hum\n", caret: 9, typed: true }, [], ["/"])).toBeNull();
    expect(slashMenuOnCaret(open, "fix /hum", 7)).toEqual(open);
    expect(slashMenuOnCaret(open, "fix /hum", 3)).toBeNull();
    expect(slashMenuOnCaret(open, "fix /hum", 4)).toBeNull();
    // Backspace over the character closes it.
    expect(slashMenuOnEdit(open, { before: "fix /", after: "fix ", caret: 4, typed: true }, [], ["/"])).toBeNull();
  });

  it("never for pasted or composed text, nor for more than the one character", () => {
    expect(slashMenuOnEdit(null, { before: "fix ", after: "fix /", caret: 5, typed: false }, [], ["/"])).toBeNull();
    expect(slashMenuOnEdit(null, { before: "fix ", after: "fix /hu", caret: 7, typed: true }, [], ["/"])).toBeNull();
  });

  it("a pick replaces only the word, in the middle of a three-line message with text after the caret", () => {
    const text = "first line\nfix this with /hu please\nthird line";
    const at = text.indexOf("/hu");
    expect(slashPickInWord(text, at, at + 3, "/", "humanize")).toEqual({
      text: "first line\nfix this with /humanize  please\nthird line",
      caret: at + "/humanize ".length,
    });
  });

  it("allowed for an agent with a row, with a picture attached too; never for a shell", () => {
    expect(slashWordMenuAllowed({ isAgent: true, kind: "claude" })).toBe(true);
    expect(slashWordMenuAllowed({ isAgent: true, kind: "codex" })).toBe(true);
    expect(slashWordMenuAllowed({ isAgent: true, kind: "grok" })).toBe(false);
    expect(slashWordMenuAllowed({ isAgent: false, kind: "claude" })).toBe(false);
  });
});

// MARK: - main: skills only, from the one read

describe("main's rows for a word", () => {
  const files: Record<string, string> = {
    "/home/sam/.claude/commands/ship-it.md": "---\ndescription: Ship\n---\n",
    "/home/sam/.claude/skills/humanize/SKILL.md": "---\nname: humanize\ndescription: Plain words\n---\n",
    "/work/app/.claude/commands/deploy.md": "---\ndescription: Deploy\n---\n",
    "/work/app/.claude/skills/lint-fix/SKILL.md": "---\nname: lint-fix\ndescription: Fixes lint\n---\n",
  };
  const encoder = new TextEncoder();
  const lists: string[] = [];
  const reader: SlashFolderReader = {
    locate: () => Promise.resolve(null),
    home: () => Promise.resolve("/home/sam"),
    realpath: (p) => Promise.resolve(p in files || Object.keys(files).some((f) => f.startsWith(`${p}/`)) ? p : null),
    list: (folder) => {
      lists.push(folder);
      const names = new Set<string>();
      for (const file of Object.keys(files)) if (file.startsWith(`${folder}/`)) names.add(file.slice(folder.length + 1).split("/")[0]!);
      return names.size === 0 ? Promise.reject(new TranscriptNotFoundError(folder)) : Promise.resolve([...names]);
    },
    size: (p) => (files[p] === undefined ? Promise.reject(new TranscriptNotFoundError(p)) : Promise.resolve(encoder.encode(files[p]).length)),
    read: (p, offset, max) => Promise.resolve(encoder.encode(files[p] ?? "").subarray(offset, offset + max)),
  };

  it("Claude Code: only the skills folders' rows, from the same kept read as its one list", async () => {
    lists.length = 0;
    const kept = new SlashFolderEntries(() => 5);
    const transcript = "/home/sam/.claude/projects/-work-app/0f4b.jsonl";
    const all = await kept.load(reader, "mac#1", "claude", transcript, "/work/app");
    expect(all.map((entry) => entry.name)).toEqual(["ship-it", "humanize", "deploy", "lint-fix"]);
    const listed = lists.length;
    const skills = await kept.load(reader, "mac#1", "claude-skills", transcript, "/work/app");
    expect(skills).toEqual([
      { name: "humanize", description: "Plain words" },
      { name: "lint-fix", description: "Fixes lint" },
    ]);
    expect(lists).toHaveLength(listed);
    expect(slashFolders("claude-skills", transcript, "/work/app", "/home/sam").map((folder) => folder.kind)).toEqual(["skills", "skills"]);
  });
});

// MARK: - the box

let sent: { text: string; binding: unknown }[] = [];
let asked: unknown[][] = [];
let answer: { name: string; description: string }[] | null = null;
let hold: (() => void) | null = null;

beforeEach(() => {
  sent = [];
  asked = [];
  answer = null;
  hold = null;
  composerDrafts.clear();
  commandRows.clear();
  pendingMessages.clear();
  slashMenuEntries.clear();
  vi.stubGlobal("window", {
    herdrDesktop: {
      sendToPane: (_h: string, _p: string, text: string, binding: unknown) => {
        sent.push({ text, binding });
        return Promise.resolve();
      },
      slashEntries: (...args: unknown[]) => {
        asked.push(args);
        if (hold !== null) return new Promise((resolve) => (hold = () => resolve(answer)));
        return Promise.resolve(answer);
      },
      copyText: () => undefined,
    },
  });
});

const flush = async (): Promise<void> => {
  for (let i = 0; i < 6; i += 1) await new Promise((resolve) => setTimeout(resolve, 0));
};

function hostOf(agent: string | null): HostView {
  const topology = decodeSessionTopology({
    version: "0.9.5",
    protocol: 22,
    workspaces: [],
    tabs: [],
    panes: [{ pane_id: "w1:p1", terminal_id: "t1", workspace_id: "w1", tab_id: "w1:t1", focused: false, agent_status: "idle", ...(agent === null ? {} : { agent }), revision: 1 }],
    layouts: [],
    agents: agent === null ? [] : [{ pane_id: "w1:p1", agent, agent_status: "idle", agent_session: { source: `herdr:${agent}`, agent, kind: "id", value: "s-1" } }],
  });
  return { id: "mac-mini", name: "Mac mini", state: "connected", topology, run: { connection: 1, arrivals: { "w1:p1": 1 } } } as unknown as HostView;
}

const rowOf = (kind: string | null) => ({ paneID: "w1:p1", name: "Notes", workspaceLabel: "notes", kind: kind ?? undefined, isAgent: kind !== null, status: "idle" }) as unknown as SidebarRow;
const key = draftKey("mac-mini", "w1:p1");
const skills = [
  { name: "humanize", description: "Plain words" },
  { name: "human-review", description: "A second look" },
  { name: "chart-kit", description: "Draws charts" },
];

function box(agent: string | null) {
  const ui = new HookHost(Composer as (props: object) => unknown, { host: hostOf(agent), row: rowOf(agent) });
  ui.render();
  const textarea = () => find(ui.tree, "textarea")!;
  const value = () => textarea().props["value"] as string;
  let caret = 0;
  const selection: number[] = [];
  // The box element the Composer's ref holds: the caret a pick asks for is recorded.
  const element = {
    style: {} as Record<string, string>,
    scrollHeight: 24,
    focus: () => undefined,
    setSelectionRange: (start: number) => {
      selection.push(start);
      caret = start;
    },
  };
  const attach = () => {
    const ref = textarea().props["ref"] as { current: unknown } | undefined;
    if (ref !== undefined) ref.current = element;
  };
  attach();
  /** An edit to `next`, the caret at `at` (the end when absent); `inputType` as the browser gives it. */
  const type = (next: string, at = next.length, inputType = "insertText", isComposing = false) => {
    caret = at;
    (textarea().props["onChange"] as (e: unknown) => void)({ target: { value: next, selectionStart: at }, nativeEvent: { inputType, isComposing } });
    attach();
  };
  /** Types each character at the caret, as a person does. */
  const typeOn = (characters: string) => {
    for (const character of characters) {
      const text = value();
      type(text.slice(0, caret) + character + text.slice(caret), caret + character.length);
    }
  };
  const moveTo = (start: number, end = start) => {
    caret = start;
    (textarea().props["onSelect"] as (e: unknown) => void)({ currentTarget: { selectionStart: start, selectionEnd: end } });
  };
  const press = (name: string) => {
    const event = {
      key: name,
      shiftKey: false,
      metaKey: false,
      ctrlKey: false,
      altKey: false,
      repeat: false,
      defaultPrevented: false,
      nativeEvent: { isComposing: false },
      preventDefault() {
        this.defaultPrevented = true;
      },
      stopPropagation: () => undefined,
    };
    (textarea().props["onKeyDown"] as (e: unknown) => void)(event);
    attach();
    return event;
  };
  const menu = () => find(ui.tree, "div", "slash-menu");
  const rows = () => elements(ui.tree).filter((e) => e.type === "div" && typeof e.props["className"] === "string" && (e.props["className"] as string).startsWith("sm-row"));
  const rowNames = () => rows().map((row) => (elements(row).find((e) => e.props["className"] === "sm-n")?.props["children"] as string) ?? "");
  const settle = async () => {
    await flush();
    ui.render();
    attach();
  };
  const marked = () => rowNames()[rows().findIndex((row) => row.props["className"] === "sm-row on")];
  const mouseDown = (index: number) => {
    const row = rows()[index]!;
    (row.props["onMouseDown"] as (e: unknown) => void)({ preventDefault: () => undefined });
  };
  return { ui, value, type, typeOn, moveTo, press, menu, rows, rowNames, marked, mouseDown, settle, selection, caret: () => caret };
}

describe("the box: a word in a message", () => {
  it("Claude Code: / after a space lists the person's and the project's skills only, asked apart from the start's list", async () => {
    answer = skills;
    const b = box("claude");
    b.typeOn("fix this with /");
    expect(asked).toEqual([["mac-mini", "w1:p1", "/", true]]);
    await b.settle();
    // The lone character shows nothing; the rows are read already and show with the first letter.
    expect(b.menu()).toBeUndefined();
    b.typeOn("h");
    expect(b.rowNames()).toEqual(["/human-review", "/humanize", "/chart-kit"]);
    expect(b.menu()?.props["aria-label"]).toBe("Skills");
    b.typeOn("um");
    expect(b.rowNames()).toEqual(["/human-review", "/humanize"]);
  });

  it("after a line break too; Codex's $ lists its skills there", async () => {
    answer = skills;
    const c = box("claude");
    c.typeOn("first line\n/");
    await c.settle();
    c.typeOn("h");
    expect(c.rowNames()).toHaveLength(3);
    composerDrafts.clear();
    slashMenuEntries.clear();
    asked = [];
    const x = box("codex");
    x.typeOn("use $");
    expect(asked).toEqual([["mac-mini", "w1:p1", "$", true]]);
    await x.settle();
    x.typeOn("c");
    expect(x.rowNames()).toEqual(["$chart-kit"]);
  });

  it("Codex's / and Grok's / open nothing in a message", async () => {
    answer = skills;
    for (const agent of ["codex", "grok"]) {
      composerDrafts.clear();
      const b = box(agent);
      b.typeOn("look at /");
      await b.settle();
      expect(b.menu()).toBeUndefined();
    }
    expect(asked).toEqual([]);
  });

  it("Antigravity CLI opens nothing in the middle of a message for / or $", async () => {
    answer = skills;
    expect(slashOpenerOf("agy", "/", true)).toBeNull();
    expect(slashOpenerOf("agy", "$", true)).toBeNull();
    expect(slashWordMenuAllowed({ isAgent: true, kind: "agy" })).toBe(false);
    for (const character of ["/", "$"]) {
      composerDrafts.clear();
      const b = box("agy");
      b.typeOn(`look at ${character}h`);
      await b.settle();
      expect(b.menu()).toBeUndefined();
    }
    expect(asked).toEqual([]);
  });

  it("a path typed in a message never shows a row once it is a path, and nothing opens it again in that word", async () => {
    answer = skills;
    for (const path of ["/Users/demo/a", "./a/b", "src/a", "https://example.com/a"]) {
      composerDrafts.clear();
      const b = box("claude");
      b.typeOn("see ");
      for (const character of path) {
        b.typeOn(character);
        await b.settle();
        const word = b.value().slice(4);
        // A word that holds a second "/" (or does not start with "/") shows nothing; "/U" holds "u" of "human..." only while it can.
        if (word.slice(1).includes("/") || !word.startsWith("/") || word.length >= 3) expect(b.menu()).toBeUndefined();
      }
    }
  });

  it("a pick replaces only the word in the middle of a three-line message, the caret right after it, nothing sent", async () => {
    answer = skills;
    const b = box("claude");
    b.type("first line\nfix this with  please\nthird line", 0);
    const at = "first line\nfix this with ".length;
    b.moveTo(at);
    b.typeOn("/");
    await b.settle();
    b.typeOn("huma");
    expect(b.rowNames()).toEqual(["/human-review", "/humanize"]);
    b.press("ArrowDown");
    b.press("ArrowDown");
    expect(b.press("Enter").defaultPrevented).toBe(true);
    await b.settle();
    expect(b.value()).toBe("first line\nfix this with /humanize  please\nthird line");
    expect(b.selection).toEqual([at + "/humanize ".length]);
    expect(b.menu()).toBeUndefined();
    expect(sent).toEqual([]);
  });

  it("Esc closes and leaves the text; typing on in that word does not open it again", async () => {
    answer = skills;
    const b = box("claude");
    b.typeOn("fix /");
    await b.settle();
    b.typeOn("h");
    expect(b.menu()).toBeDefined();
    expect(b.press("Escape").defaultPrevented).toBe(true);
    expect(b.value()).toBe("fix /h");
    expect(b.menu()).toBeUndefined();
    b.typeOn("u");
    await b.settle();
    expect(b.menu()).toBeUndefined();
  });

  it("the caret moved out of the word, or a selection, closes it", async () => {
    answer = skills;
    const b = box("claude");
    b.typeOn("fix /hu");
    await b.settle();
    expect(b.menu()).toBeDefined();
    b.moveTo(6);
    await b.settle();
    expect(b.menu()).toBeDefined();
    b.moveTo(2);
    await b.settle();
    expect(b.menu()).toBeUndefined();
    b.moveTo(7);
    await b.settle();
    expect(b.menu()).toBeUndefined();
    composerDrafts.clear();
    const c = box("claude");
    c.typeOn("fix /hu");
    await c.settle();
    c.moveTo(5, 7);
    await c.settle();
    expect(c.menu()).toBeUndefined();
  });

  it("white space, a second / and no row matching close it", async () => {
    answer = skills;
    const b = box("claude");
    b.typeOn("fix /hu");
    await b.settle();
    expect(b.menu()).toBeDefined();
    b.typeOn(" ");
    await b.settle();
    expect(b.menu()).toBeUndefined();
    composerDrafts.clear();
    const c = box("claude");
    c.typeOn("fix /zz");
    await c.settle();
    expect(c.menu()).toBeUndefined();
    // Backspace to a matching query: it stays closed (no row matching closed it).
    c.type("fix /", 5);
    await c.settle();
    expect(c.menu()).toBeUndefined();
  });

  it("waits for main's answer before no row closes it: the rows join when they come", async () => {
    answer = skills;
    hold = () => undefined;
    const b = box("claude");
    b.typeOn("fix /hu");
    await b.settle();
    expect(b.menu()).toBeUndefined();
    hold!();
    await b.settle();
    expect(b.rowNames()).toEqual(["/human-review", "/humanize"]);
  });

  it("never for pasted text or an input method's", async () => {
    answer = skills;
    const b = box("claude");
    b.typeOn("fix ");
    b.type("fix /", 5, "insertFromPaste");
    b.type("fix /h", 6, "insertFromPaste");
    b.type("fix ", 4);
    b.type("fix /", 5, "insertCompositionText", true);
    await b.settle();
    expect(b.menu()).toBeUndefined();
    expect(asked).toEqual([]);
  });

  it("with a picture attached it opens for skills in a message; the start of the box stays closed", async () => {
    answer = skills;
    composerDrafts.restore(key, "", [{ path: "/home/sam/.adari/uploads/a.png", name: "a.png", image: true }], []);
    const b = box("claude");
    b.typeOn("/");
    expect(b.menu()).toBeUndefined();
    expect(asked).toEqual([]);
    b.type("");
    b.typeOn("see /");
    await b.settle();
    b.typeOn("h");
    expect(b.rowNames()).toHaveLength(3);
  });

  it("not for a shell pane", () => {
    const b = box(null);
    b.typeOn("ls /");
    expect(b.menu()).toBeUndefined();
    expect(asked).toEqual([]);
  });
});

// MARK: - in a message the list is only an offer

const keyOf = (key: string, more: Partial<SlashMenuKeyPress> = {}): SlashMenuKeyPress => ({ key, shiftKey: false, metaKey: false, ctrlKey: false, altKey: false, ...more });

describe("in a message the list is only an offer", () => {
  // Skills whose names fit ordinary words: "users" a path's start, "HOME" a shell variable's, "name" a word's.
  const offers = [
    { name: "HOME", description: "Home things" },
    { name: "name", description: "Names things" },
    { name: "users", description: "Lists users" },
  ];

  it("the rule: no row marked, Down marks the first, Tab picks the first, Return and Up are the box's own until then", () => {
    expect(slashWordKey(keyOf("ArrowDown"), null, 3)).toEqual({ type: "move", index: 0 });
    expect(slashWordKey(keyOf("ArrowDown"), 0, 3)).toEqual({ type: "move", index: 1 });
    expect(slashWordKey(keyOf("ArrowDown"), 2, 3)).toEqual({ type: "move", index: 0 });
    expect(slashWordKey(keyOf("ArrowUp"), 0, 3)).toEqual({ type: "move", index: 2 });
    expect(slashWordKey(keyOf("Enter"), 1, 3)).toEqual({ type: "pick", index: 1 });
    expect(slashWordKey(keyOf("Tab"), 2, 3)).toEqual({ type: "pick", index: 2 });
    expect(slashWordKey(keyOf("Tab"), null, 3)).toEqual({ type: "pick", index: 0 });
    expect(slashWordKey(keyOf("Escape"), null, 3)).toEqual({ type: "close" });
    expect(slashWordKey(keyOf("Enter"), null, 3)).toBeNull();
    expect(slashWordKey(keyOf("ArrowUp"), null, 3)).toBeNull();
    expect(slashWordKey(keyOf("a"), null, 3)).toBeNull();
    expect(slashWordKey(keyOf("Tab", { shiftKey: true }), null, 3)).toBeNull();
    expect(slashWordKey(keyOf("ArrowDown", { isComposing: true }), null, 3)).toBeNull();
    expect(slashWordKey(keyOf("Escape"), null, 0)).toBeNull();
    // A letter first shows the list; a lone character, a digit or a sign does not, and those close it for good.
    expect(["h", "H", "é", "na"].map(slashWordShows)).toEqual([true, true, true, true]);
    expect(["", "5", "1", "-", "_", "~"].map(slashWordShows)).toEqual([false, false, false, false, false, false]);
    expect(slashWordCloses("", 0, false)).toBe(false);
    expect(slashWordCloses("5", 3, false)).toBe(true);
    expect(slashWordCloses("zz", 0, true)).toBe(false);
    expect(slashWordCloses("zz", 0, false)).toBe(true);
    expect(slashWordCloses("na", 1, false)).toBe(false);
  });

  /** Types `text` into a fresh box one character at a time, the rows read as they are asked for; which prefixes showed a list. */
  async function typeShowing(agent: string, text: string): Promise<{ b: ReturnType<typeof box>; showed: string[] }> {
    composerDrafts.clear();
    const b = box(agent);
    const showed: string[] = [];
    for (const character of text) {
      b.typeOn(character);
      await b.settle();
      if (b.menu() !== undefined) showed.push(b.value());
    }
    return { b, showed };
  }

  it("Return at every prefix of ordinary text sends it as typed, never a skill's name, the list showing or not", async () => {
    answer = offers;
    const cases: { agent: string; text: string; showing: string[] }[] = [
      { agent: "claude", text: "see /Users/demo/a.txt", showing: ["see /U", "see /Us", "see /Use", "see /User", "see /Users"] },
      { agent: "claude", text: "1 / 2", showing: [] },
      { agent: "claude", text: "cd /", showing: [] },
      { agent: "codex", text: "price is $5", showing: [] },
      { agent: "codex", text: "echo $HOME", showing: ["echo $H", "echo $HO", "echo $HOM", "echo $HOME"] },
      { agent: "claude", text: "fix with /na", showing: ["fix with /n", "fix with /na"] },
    ];
    for (const one of cases) {
      // The whole text once: where the list showed (each such prefix is a Return that once picked a skill).
      expect((await typeShowing(one.agent, one.text)).showed, one.text).toEqual(one.showing);
      for (let end = 1; end <= one.text.length; end += 1) {
        const prefix = one.text.slice(0, end);
        const { b } = await typeShowing(one.agent, prefix);
        sent = [];
        const enter = b.press("Enter");
        await flush();
        expect(enter.defaultPrevented, prefix).toBe(prefix.trim() !== "");
        expect(sent.map((message) => message.text), prefix).toEqual(prefix.trim() === "" ? [] : [prefix]);
      }
    }
  });

  it("'fix with /na': Down then Return picks name; Tab alone picks the first row; a click picks; Esc closes and the next Return sends as typed", async () => {
    answer = offers;
    let { b } = await typeShowing("claude", "fix with /na");
    expect(b.rowNames()).toEqual(["/name"]);
    expect(b.marked()).toBeUndefined();
    b.press("ArrowDown");
    expect(b.marked()).toBe("/name");
    expect(b.press("Enter").defaultPrevented).toBe(true);
    expect(b.value()).toBe("fix with /name ");
    ({ b } = await typeShowing("claude", "fix with /na"));
    expect(b.press("Tab").defaultPrevented).toBe(true);
    expect(b.value()).toBe("fix with /name ");
    ({ b } = await typeShowing("claude", "fix with /na"));
    b.mouseDown(0);
    expect(b.value()).toBe("fix with /name ");
    expect(sent).toEqual([]);
    ({ b } = await typeShowing("claude", "fix with /na"));
    expect(b.press("Escape").defaultPrevented).toBe(true);
    expect(b.menu()).toBeUndefined();
    b.press("Enter");
    await flush();
    expect(sent.map((message) => message.text)).toEqual(["fix with /na"]);
  });

  it("Down marks, then Up and Down move round the rows; a pointer over a row marks nothing; an edit unmarks", async () => {
    answer = offers;
    const { b } = await typeShowing("codex", "use $s");
    expect(b.rowNames()).toEqual(["$users"]);
    const many = await typeShowing("claude", "fix /e");
    expect(many.b.rowNames()).toEqual(["/HOME", "/name", "/users"]);
    (many.b.rows()[2]!.props["onMouseEnter"] as (() => void) | undefined)?.();
    expect(many.b.marked()).toBeUndefined();
    many.b.press("ArrowDown");
    many.b.press("ArrowDown");
    expect(many.b.marked()).toBe("/name");
    expect(many.b.press("ArrowUp").defaultPrevented).toBe(true);
    expect(many.b.marked()).toBe("/HOME");
    many.b.press("ArrowUp");
    expect(many.b.marked()).toBe("/users");
    many.b.typeOn("r");
    await many.b.settle();
    expect(many.b.rowNames()).toEqual(["/users"]);
    expect(many.b.marked()).toBeUndefined();
    many.b.press("Enter");
    await flush();
    expect(sent.map((message) => message.text)).toEqual(["fix /er"]);
  });

  it("Up with no row marked is the box's own: the list stays until the box moves the caret out of the word, then closes", async () => {
    answer = offers;
    composerDrafts.clear();
    const b = box("claude");
    b.type("first line\nfix  please\nthird line", 0);
    b.moveTo("first line\nfix ".length);
    b.typeOn("/");
    await b.settle();
    b.typeOn("na");
    await b.settle();
    expect(b.rowNames()).toEqual(["/name"]);
    const up = b.press("ArrowUp");
    expect(up.defaultPrevented).toBe(false);
    expect(b.value()).toBe("first line\nfix /na please\nthird line");
    expect(b.menu()).toBeDefined();
    // The browser moves the caret up a line: the caret rule closes the list.
    b.moveTo(4);
    await b.settle();
    expect(b.menu()).toBeUndefined();
    expect(sent).toEqual([]);
  });

  it("a lone / or $ after a space, $5 and /1 show no list in a message; / first in the empty box shows the whole list, first row marked, Return picks", async () => {
    answer = offers;
    for (const [agent, text] of [
      ["claude", "fix /"],
      ["codex", "use $"],
      ["codex", "pay $5"],
      ["claude", "see /1"],
    ] as const) {
      const { b, showed } = await typeShowing(agent, text);
      expect(showed, text).toEqual([]);
      expect(b.menu(), text).toBeUndefined();
    }
    // The rows are read from the character on, so they are ready when a letter comes.
    expect(asked.filter((one) => one[3] === true).length).toBeGreaterThan(0);
    composerDrafts.clear();
    const start = box("claude");
    start.typeOn("/");
    await start.settle();
    const all = start.rowNames();
    expect(all.length).toBeGreaterThan(offers.length);
    expect(all).toEqual(expect.arrayContaining(["/HOME", "/name", "/users"]));
    expect(start.marked()).toBe(all[0]);
    expect(start.press("Enter").defaultPrevented).toBe(true);
    expect(start.value()).toBe(`${all[0]!} `);
    expect(sent).toEqual([]);
  });
});

// MARK: - sending

describe("sending is unchanged", () => {
  const picture = "/home/sam/.adari/uploads/a.png";

  it("Claude Code: 'fix this with /name please' is the plan of the same words typed without the menu, with or without a picture", () => {
    const picked = slashPickInWord("fix this with /na", 14, 17, "/", "name");
    const text = `${picked.text}please`;
    expect(text).toBe("fix this with /name please");
    for (const paths of [[], [picture]]) {
      const joined = joinedMessage(text, paths);
      const plan = planSend(joined, { isAgent: true, kind: "claude" });
      expect(plan).toEqual(planSend(joinedMessage("fix this with /name please", paths), { isAgent: true, kind: "claude" }));
      expect(plan).toEqual({ kind: "prompt", text: joined });
      expect(sendsAsCommand("claude", joined, paths.length, true)).toBe(false);
    }
  });

  it("Codex: 'use $name here' is the plan of the same words typed without the menu, with or without a picture", () => {
    const picked = slashPickInWord("use $na", 4, 7, "$", "name");
    const text = `${picked.text}here`;
    expect(text).toBe("use $name here");
    for (const paths of [[], [picture]]) {
      const joined = joinedMessage(text, paths);
      const plan = planSend(joined, { isAgent: true, kind: "codex" });
      expect(plan).toEqual(planSend(joinedMessage("use $name here", paths), { isAgent: true, kind: "codex" }));
      expect(plan).toEqual({ kind: "prompt", text: joined });
      expect(sendsAsCommand("codex", joined, paths.length, true)).toBe(false);
    }
  });

  it("from the box: a message with a skill picked in it goes as a message (a bubble), not a command row", async () => {
    answer = skills;
    const b = box("claude");
    b.typeOn("fix this with /humani");
    await b.settle();
    b.press("Tab");
    await b.settle();
    b.moveTo(b.value().length);
    b.typeOn("please");
    expect(b.value()).toBe("fix this with /humanize please");
    b.press("Enter");
    await flush();
    expect(sent.map((one) => one.text)).toEqual(["fix this with /humanize please"]);
    expect(commandRows.forPane(key)).toEqual([]);
    expect((sent[0]!.binding as { typedLine?: boolean }).typedLine).toBeUndefined();
  });
});
