// The menu above the message box: an agent's own commands and skills, opened
// by one of the agent's characters typed first into an empty box ("/" for
// Antigravity CLI, Claude Code, Codex and Grok; "$" for Codex's skills, as
// Codex's own box has it), or its skills alone, opened at the start of a word
// in the middle of a message (Claude Code's "/", Codex's "$": slashWordOpeners).
// A pick puts the character, the name and one space in the box (in a message,
// in place of that word) and sends nothing: the person presses Send as for any
// message.
//
// Claude Code's list also holds the skills and commands of its plugins that
// are switched on, named `<plugin>:<name>` as the CLI names them, after the
// person's own (slashPlugins, pluginSwitchedOn, pluginFolders).
//
// The table (slashOpeners) equals Tests/Fixtures/slash-menu/table.json, as
// HerdrKit's SlashMenu.swift does (test/slash-menu.test.ts and
// SlashMenuTests keep both equal to it). Pure code: main/chat/slash-entries.ts
// reads the folders, the renderer's SlashMenu.tsx shows the list.

import { contextSettingsPaths, isConfinedPath, isPluginKey } from "./context-meter";
import { agyBuiltin, claudeBuiltin, codexBuiltin } from "./slash-builtin";

/**
 * What one character lists: Antigravity CLI's one list, Claude Code's one list (or only its skills, in the middle
 * of a message), Codex's commands or its skills, Grok's commands.
 */
export type SlashSource = "agy" | "claude" | "claude-skills" | "codex-commands" | "codex-skills" | "grok-commands";

export interface SlashOpener {
  readonly character: string;
  readonly source: SlashSource;
}

/**
 * One row: the name without its character, and one line of description. A plugin's row names its plugin
 * (`plugin`); its name is `<plugin>:<name>`.
 */
export interface SlashEntry {
  readonly name: string;
  readonly description: string;
  readonly plugin?: string;
}

/**
 * Per agent kind, the characters that open its menu and what each lists. An agent with no row has no menu
 * (its "/" lines go as before). Adding an agent is one row here and its source.
 */
export const slashOpeners: Readonly<Record<string, readonly SlashOpener[]>> = {
  agy: [{ character: "/", source: "agy" }],
  claude: [{ character: "/", source: "claude" }],
  codex: [
    { character: "/", source: "codex-commands" },
    { character: "$", source: "codex-skills" },
  ],
  grok: [{ character: "/", source: "grok-commands" }],
};

/**
 * Per agent kind, the characters that open its menu at the start of a word in the middle of a message, and what
 * each lists: skills only (a command there does nothing). Claude Code takes "/name" anywhere in a message, Codex
 * "$name"; no other agent has a row. Equals the fixture's `inWords`.
 */
export const slashWordOpeners: Readonly<Record<string, readonly SlashOpener[]>> = {
  claude: [{ character: "/", source: "claude-skills" }],
  codex: [{ character: "$", source: "codex-skills" }],
};

/** Not listed, though they still go when typed in full: the commands that end the agent or its sign-in. */
export const slashLeftOut: readonly string[] = ["exit", "quit", "logout", "login"];

/** A file of a commands or skills folder: only its start is read. */
export const slashFileBytes = 4_096;
/**
 * At most this many entries of one folder are read (the first by name); the plugins' rows fill only what the
 * person's own leave of this many (slashPluginRowsLeft).
 */
export const slashFolderEntries = 300;
/** A description is cut to this many characters. */
export const slashDescriptionLength = 200;
/** A kept list is read again when the menu opens after this long (and after a reconnect). */
export const slashRereadMs = 5 * 60_000;

export function slashOpenersFor(kind: string | null | undefined): readonly SlashOpener[] {
  if (kind === null || kind === undefined) return [];
  const key = kind.toLowerCase();
  return Object.hasOwn(slashOpeners, key) ? slashOpeners[key]! : [];
}

export function slashOpener(kind: string | null | undefined, character: string): SlashOpener | null {
  return slashOpenersFor(kind).find((opener) => opener.character === character) ?? null;
}

export function slashWordOpenersFor(kind: string | null | undefined): readonly SlashOpener[] {
  if (kind === null || kind === undefined) return [];
  const key = kind.toLowerCase();
  return Object.hasOwn(slashWordOpeners, key) ? slashWordOpeners[key]! : [];
}

/** The opener of a word in the middle of a message (`word`), or of the start of the empty box. */
export function slashOpenerOf(kind: string | null | undefined, character: string, word: boolean): SlashOpener | null {
  if (!word) return slashOpener(kind, character);
  return slashWordOpenersFor(kind).find((opener) => opener.character === character) ?? null;
}

const nameRule = /^[A-Za-z][A-Za-z0-9_:.-]{0,127}$/;

/** A name the menu lists: one a typed command line takes (slash-command.ts), at most 128 characters. */
export const isEntryName = (name: string): boolean => nameRule.test(name);

const leftOut = (name: string): boolean => slashLeftOut.includes(name.toLowerCase());

const rows = (table: readonly (readonly [string, string])[]): readonly SlashEntry[] =>
  table.map(([name, description]) => ({ name, description })).filter((entry) => !leftOut(entry.name));

const builtin: Readonly<Record<SlashSource, readonly SlashEntry[]>> = {
  agy: rows(agyBuiltin),
  claude: rows(claudeBuiltin),
  // The CLI's list marks none of its rows as a skill: in a message, only the person's and the project's.
  "claude-skills": [],
  "codex-commands": rows(codexBuiltin),
  "codex-skills": [],
  "grok-commands": [],
};

/** The rows a source has built in (none for skills alone and Grok's), the left-out ones gone. */
export function builtinEntries(source: SlashSource): readonly SlashEntry[] {
  return builtin[source];
}

/** By name: the same order in both apps (names are ASCII). */
const byName = (a: SlashEntry, b: SlashEntry): number => {
  const left = a.name.toLowerCase();
  const right = b.name.toLowerCase();
  if (left !== right) return left < right ? -1 : 1;
  return a.name < b.name ? -1 : a.name > b.name ? 1 : 0;
};

/** The person's and the project's rows first, then the plugins', each by name. */
const ownFirst = (a: SlashEntry, b: SlashEntry): number =>
  (a.plugin === undefined) !== (b.plugin === undefined) ? (a.plugin === undefined ? -1 : 1) : byName(a, b);

/**
 * The menu's rows: the built-in ones in the CLI's order, then the others (the person's and the project's, then
 * the plugins') by name, or Grok's in its own order; each name once (the first kept), never a left-out one.
 */
export function slashEntries(source: SlashSource, extra: readonly SlashEntry[]): SlashEntry[] {
  const seen = new Set<string>();
  const out: SlashEntry[] = [];
  const add = (entry: SlashEntry): void => {
    if (!isEntryName(entry.name) || leftOut(entry.name) || seen.has(entry.name)) return;
    seen.add(entry.name);
    out.push(entry);
  };
  for (const entry of builtinEntries(source)) add(entry);
  for (const entry of source === "grok-commands" ? extra : [...extra].sort(ownFirst)) add(entry);
  return out;
}

/** A plugin's row's name after `<plugin>:` (lowercased), or null for any other row. */
function afterPlugin(entry: SlashEntry, name: string): string | null {
  if (entry.plugin === undefined) return null;
  const prefix = `${entry.plugin.toLowerCase()}:`;
  return name.startsWith(prefix) ? name.slice(prefix.length) : null;
}

/**
 * Typing on filters: names that start with the text first (a plugin's row also by the start of its name after
 * the colon), then names that hold it, each in the list's order; the plugins' rows after all the others.
 */
export function filterEntries(entries: readonly SlashEntry[], query: string): SlashEntry[] {
  const text = query.toLowerCase();
  if (text === "") return [...entries];
  const starts: SlashEntry[] = [];
  const holds: SlashEntry[] = [];
  const pluginStarts: SlashEntry[] = [];
  const pluginHolds: SlashEntry[] = [];
  for (const entry of entries) {
    const name = entry.name.toLowerCase();
    const plugin = entry.plugin !== undefined;
    if (name.startsWith(text) || afterPlugin(entry, name)?.startsWith(text) === true) (plugin ? pluginStarts : starts).push(entry);
    else if (name.includes(text)) (plugin ? pluginHolds : holds).push(entry);
  }
  // The plugins' rows after every row of the person's own and the built-in ones: they arrive last, and joining
  // the open menu they only add to its end.
  return [...starts, ...holds, ...pluginStarts, ...pluginHolds];
}

// MARK: - opening and closing

/** Whether the menu may show for a pane at all: an agent pane whose kind has a row, nothing being attached. */
export function slashMenuAllowed(pane: { readonly isAgent: boolean; readonly kind: string | null | undefined; readonly attachments: number }): boolean {
  return pane.isAgent && pane.attachments === 0 && slashOpenersFor(pane.kind).length > 0;
}

/**
 * Whether the menu may open in the middle of a message: an agent pane whose kind has a row of slashWordOpeners.
 * Pictures and files may be attached: a skill's name in the middle leaves the Send an ordinary message with them.
 */
export function slashWordMenuAllowed(pane: { readonly isAgent: boolean; readonly kind: string | null | undefined }): boolean {
  return pane.isAgent && slashWordOpenersFor(pane.kind).length > 0;
}

/** An open menu stays while the box starts with its character and holds no space and no second line. */
export function slashMenuHolds(character: string, text: string): boolean {
  return text.startsWith(character) && !/\s/.test(text);
}

/**
 * The character the menu is open with after an edit from `before` to `after`, or null (closed). It opens only
 * when the box was empty and the edit put one of `characters` there alone (never in the middle of a message);
 * open, it stays while slashMenuHolds.
 */
export function slashMenuAfterEdit(open: string | null, before: string, after: string, characters: readonly string[]): string | null {
  if (open !== null) return slashMenuHolds(open, after) ? open : null;
  return before === "" && characters.includes(after) ? after : null;
}

/** The text the list is filtered by: what follows the character. */
export function slashMenuQuery(character: string, text: string): string {
  return text.startsWith(character) ? text.slice(character.length) : "";
}

// MARK: - a word in the middle of a message

/** Where the menu is open: the character, and the place of the word it opened on (null: the start of the empty box). */
export interface SlashMenuOpen {
  readonly character: string;
  readonly at: number | null;
}

const isSpace = (character: string | undefined): boolean => character !== undefined && /\s/.test(character);

/**
 * A word in the middle of a message that the menu stands on: the word at `at` starts with `character` right after
 * white space, with words before it (the box's first word is the start rule's), the caret inside it, and the text
 * from the character to the caret holds no white space. A path is never one: the word (up to its end, past the
 * caret) holds no "/" after its character. The query (what follows the character up to the caret), or null.
 */
export function slashWordQuery(text: string, caret: number, at: number, character: string): string | null {
  const from = at + character.length;
  if (at <= 0 || caret < from || caret > text.length || !text.startsWith(character, at)) return null;
  if (!isSpace(text[at - 1]) || text.slice(0, at).trim() === "") return null;
  const typed = text.slice(from, caret);
  if (/\s/.test(typed)) return null;
  let end = caret;
  while (end < text.length && !isSpace(text[end])) end += 1;
  return text.slice(from, end).includes("/") ? null : typed;
}

/** One edit of the box: the text before and after, the caret after it, and whether it was typed (not pasted, not an input method's). */
export interface SlashMenuEdit {
  readonly before: string;
  readonly after: string;
  readonly caret: number;
  readonly typed: boolean;
}

/**
 * Where the menu is open after an edit. At the start of the empty box, as slashMenuAfterEdit (`characters`). In a
 * message, one of `wordCharacters` typed alone right after white space, with words before it and the caret at the
 * end of its word, opens it there; open there, it stays while slashWordQuery stands (a second "/", white space or
 * the caret leaving the word close it).
 */
export function slashMenuOnEdit(open: SlashMenuOpen | null, edit: SlashMenuEdit, characters: readonly string[], wordCharacters: readonly string[]): SlashMenuOpen | null {
  if (open !== null) {
    if (open.at === null) return slashMenuHolds(open.character, edit.after) ? open : null;
    return slashWordQuery(edit.after, edit.caret, open.at, open.character) === null ? null : open;
  }
  const start = slashMenuAfterEdit(null, edit.before, edit.after, characters);
  if (start !== null) return { character: start, at: null };
  if (!edit.typed || edit.after.length !== edit.before.length + 1) return null;
  for (const character of wordCharacters) {
    const at = edit.caret - character.length;
    if (at <= 0 || edit.after.slice(0, at) + edit.after.slice(edit.caret) !== edit.before) continue;
    if (slashWordQuery(edit.after, edit.caret, at, character) === "" && (edit.caret === edit.after.length || isSpace(edit.after[edit.caret]))) return { character, at };
  }
  return null;
}

/** Where the menu is open after the caret moved (no edit): in a message, it closes once the caret leaves its word. */
export function slashMenuOnCaret(open: SlashMenuOpen | null, text: string, caret: number): SlashMenuOpen | null {
  if (open === null || open.at === null) return open;
  return slashWordQuery(text, caret, open.at, open.character) === null ? null : open;
}

/** The text an open menu filters by, or null when it no longer stands (slashMenuHolds, or slashWordQuery in a message). */
export function slashMenuText(open: SlashMenuOpen, text: string, caret: number): string | null {
  if (open.at === null) return slashMenuHolds(open.character, text) ? slashMenuQuery(open.character, text) : null;
  return slashWordQuery(text, caret, open.at, open.character);
}

/**
 * A pick in a message: only the word, from its character to the caret, becomes the character, the name and one
 * space; the rest of the text stays, and the caret goes right after what was put.
 */
export function slashPickInWord(text: string, at: number, caret: number, character: string, name: string): { readonly text: string; readonly caret: number } {
  const put = slashPickText(character, name);
  return { text: text.slice(0, at) + put + text.slice(caret), caret: at + put.length };
}

/** What a pick puts in the box: the character, the name and one space. Nothing is sent. */
export function slashPickText(character: string, name: string): string {
  return `${character}${name} `;
}

export interface SlashMenuKeyPress {
  readonly key: string;
  readonly shiftKey: boolean;
  readonly metaKey: boolean;
  readonly ctrlKey: boolean;
  readonly altKey: boolean;
  readonly isComposing?: boolean;
}

export type SlashMenuKeyAction = { readonly type: "move"; readonly index: number } | { readonly type: "pick"; readonly index: number } | { readonly type: "close" };

/**
 * A key while the list shows `count` rows with `index` marked: Up and Down move (round the ends), Return or Tab
 * picks, Esc closes. Null: the key is the box's own (no rows, a modifier held, an input method composing).
 */
export function slashMenuKey(press: SlashMenuKeyPress, index: number, count: number): SlashMenuKeyAction | null {
  if (count <= 0 || press.isComposing === true || press.metaKey || press.ctrlKey || press.altKey || press.shiftKey) return null;
  const at = Math.min(Math.max(index, 0), count - 1);
  switch (press.key) {
    case "ArrowDown":
      return { type: "move", index: (at + 1) % count };
    case "ArrowUp":
      return { type: "move", index: (at - 1 + count) % count };
    case "Enter":
    case "Tab":
      return { type: "pick", index: at };
    case "Escape":
      return { type: "close" };
    default:
      return null;
  }
}

/**
 * In a message the list shows only once a letter follows the character ("/h", "$h"): a lone "/" or "$", or a first
 * character that is not a letter ("$5", "/1"), shows none. The rows are still read from the character on.
 */
export function slashWordShows(query: string): boolean {
  return /^\p{L}/u.test(query);
}

/**
 * Whether the menu in a message closes for good at `query`: a first character that is not a letter, or no row
 * matching (`matching`, the rows the query filters, counted once main has answered: not while `waiting`). A lone
 * character keeps it open, showing nothing.
 */
export function slashWordCloses(query: string, matching: number, waiting: boolean): boolean {
  return query !== "" && (!slashWordShows(query) || (matching === 0 && !waiting));
}

/**
 * A key while the list shows `count` rows in a message, `index` marked (null: none yet). The list is only an offer
 * until the person reaches for it: Down marks the first row, and from then on Up and Down move (round the ends) and
 * Return picks the marked row; Tab picks the marked row, or the first when none is marked; Esc closes. With no row
 * marked, Return and Up (and every other key) are the box's own (null), as if no list showed.
 */
export function slashWordKey(press: SlashMenuKeyPress, index: number | null, count: number): SlashMenuKeyAction | null {
  if (count <= 0 || press.isComposing === true || press.metaKey || press.ctrlKey || press.altKey || press.shiftKey) return null;
  const at = index === null ? null : Math.min(Math.max(index, 0), count - 1);
  switch (press.key) {
    case "ArrowDown":
      return { type: "move", index: at === null ? 0 : (at + 1) % count };
    case "ArrowUp":
      return at === null ? null : { type: "move", index: (at - 1 + count) % count };
    case "Enter":
      return at === null ? null : { type: "pick", index: at };
    case "Tab":
      return { type: "pick", index: at ?? 0 };
    case "Escape":
      return { type: "close" };
    default:
      return null;
  }
}

// MARK: - the files: front matter

const clean = (text: string): string => text.replace(/\s+/g, " ").trim();

/** One line of description: white space folded, cut to slashDescriptionLength characters. */
export function slashDescription(text: string | undefined): string {
  return Array.from(clean(text ?? ""))
    .slice(0, slashDescriptionLength)
    .join("")
    .trim();
}

function quoted(text: string): string {
  const quote = text[0]!;
  let out = "";
  for (let index = 1; index < text.length; index += 1) {
    const character = text[index]!;
    if (quote === "'" && character === "'") {
      if (text[index + 1] === "'") {
        out += "'";
        index += 1;
        continue;
      }
      return out;
    }
    if (quote === '"' && character === "\\" && index + 1 < text.length) {
      const next = text[index + 1]!;
      out += next === "n" || next === "t" ? " " : next;
      index += 1;
      continue;
    }
    if (quote === '"' && character === '"') return out;
    out += character;
  }
  return out;
}

/**
 * A file's front matter (`---` lines around `key: value` lines): its plain keys and values (quoted, folded
 * and literal values made one line). An empty map when the file has none; null when it opens and does not
 * close within the text read (the file is passed over).
 */
export function frontMatter(text: string): ReadonlyMap<string, string> | null {
  const lines = text.replace(/^﻿/, "").split(/\r?\n/);
  if (lines[0]?.trimEnd() !== "---") return new Map();
  let end = -1;
  for (let index = 1; index < lines.length; index += 1) {
    const line = lines[index]!.trimEnd();
    if (line === "---" || line === "...") {
      end = index;
      break;
    }
  }
  if (end < 0) return null;
  const out = new Map<string, string>();
  for (let index = 1; index < end; index += 1) {
    const match = /^([A-Za-z_][A-Za-z0-9_-]*):(?:[ \t]+(.*))?$/.exec(lines[index]!);
    if (match === null) continue;
    const key = match[1]!;
    const value = (match[2] ?? "").trim();
    const more: string[] = [];
    while (index + 1 < end && /^[ \t]/.test(lines[index + 1]!)) {
      more.push(lines[index + 1]!.trim());
      index += 1;
    }
    if (out.has(key)) continue;
    let read: string;
    if (/^[>|][+-]?[0-9]?$/.test(value)) read = more.join(" ");
    else if (value.startsWith('"') || value.startsWith("'")) read = quoted([value, ...more].join(" "));
    else read = [value.replace(/[ \t]+#.*$/, ""), ...more].join(" ");
    out.set(key, clean(read));
  }
  return out;
}

/** A command file (`<name>.md`): its name from the file's, its description from front matter when there is one. */
export function commandEntry(fileName: string, text: string): SlashEntry | null {
  if (!fileName.endsWith(".md")) return null;
  const name = fileName.slice(0, -3);
  if (!isEntryName(name)) return null;
  const matter = frontMatter(text);
  if (matter === null) return null;
  return { name, description: slashDescription(matter.get("description")) };
}

/** A skill's SKILL.md: its name and description from front matter (the folder's name when it names none). */
export function skillEntry(folderName: string, text: string): SlashEntry | null {
  const matter = frontMatter(text);
  if (matter === null) return null;
  const named = matter.get("name") ?? "";
  const name = named === "" ? folderName : named;
  if (!isEntryName(name)) return null;
  return { name, description: slashDescription(matter.get("description")) };
}

// MARK: - the folders

export interface SlashFolder {
  readonly path: string;
  readonly kind: "commands" | "skills";
  /** A plugin's folder: the plugin's name, its rows' first part. */
  readonly plugin?: string;
}

/** An absolute path of plain components (isConfinedPath of the path in itself). */
const isPlainPath = (path: string): boolean => isConfinedPath(path, path);

/**
 * The folders a source lists from, the only places its reads may go, in this order: Antigravity CLI's
 * `.agents/skills` in the machine's home and in the pane's folder; Claude Code's `commands` and `skills` in the
 * config folder its transcript sits under (`<config>/projects/<slug>/<session>.jsonl`, inside home, as the context
 * ring's settings are found) and `.claude/commands` and `.claude/skills` in the pane's folder; Codex's `skills` in
 * the Codex home its rollout sits under, then the same two `.agents/skills` folders as Antigravity CLI's (each
 * when known: a missing one takes nothing from the others). None for the other sources (built in, or Grok's
 * lines). Of one name in two folders, the first folder's row shows (slashEntries keeps the first).
 */
export function slashFolders(source: SlashSource, transcriptPath: string, cwd: string | null, home: string): SlashFolder[] {
  const out: SlashFolder[] = [];
  const add = (path: string, kind: SlashFolder["kind"]): void => {
    if (isPlainPath(path) && !out.some((folder) => folder.path === path)) out.push({ path, kind });
  };
  // The shared skills folders: the machine's home's `.agents/skills`, then the pane's.
  const sharedSkills = (): void => {
    const userHome = home.replace(/\/+$/, "");
    if (userHome !== "" && isPlainPath(userHome)) add(`${userHome}/.agents/skills`, "skills");
    const project = cwd?.replace(/\/+$/, "") ?? "";
    if (project !== "" && isPlainPath(project)) add(`${project}/.agents/skills`, "skills");
  };
  if (source === "agy") {
    sharedSkills();
  } else if (source === "claude" || source === "claude-skills") {
    const config = claudeConfigFolder(transcriptPath, home);
    if (config !== null) {
      if (source === "claude") add(`${config}/commands`, "commands");
      add(`${config}/skills`, "skills");
    }
    const project = cwd?.replace(/\/+$/, "") ?? "";
    if (project !== "" && isPlainPath(project)) {
      if (source === "claude") add(`${project}/.claude/commands`, "commands");
      add(`${project}/.claude/skills`, "skills");
    }
  } else if (source === "codex-skills") {
    const config = contextSettingsPaths("codex", transcriptPath, null, home)[0]?.path;
    if (config?.endsWith("/config.toml") === true) add(`${config.slice(0, -"/config.toml".length)}/skills`, "skills");
    sharedSkills();
  }
  return out;
}

/**
 * Whether a source's folders share the menu's slashFolderEntries rows in all (each folder reads only what the
 * ones before it leave), rather than that many each: Codex's skills, whose three folders are one list.
 */
export function slashFoldersShareRows(source: SlashSource): boolean {
  return source === "codex-skills";
}

/** Claude Code's config folder its transcript sits under (as the context ring's settings are found), or null. */
function claudeConfigFolder(transcriptPath: string, home: string): string | null {
  const settings = contextSettingsPaths("claude", transcriptPath, null, home)[0]?.path;
  return settings?.endsWith("/settings.json") === true ? settings.slice(0, -"/settings.json".length) : null;
}

/**
 * Where a folder and its entries may really be (links followed): the machine's home, and for the pane's own
 * folders (`<pane>/.claude/...` or `<pane>/.agents/...`) also the pane's folder. A plugin's folders: home only.
 * A real path outside every root is passed over.
 */
export function slashFolderRoots(folder: SlashFolder, cwd: string | null, home: string): string[] {
  const project = cwd?.replace(/\/+$/, "") ?? "";
  const pane =
    folder.plugin === undefined &&
    project !== "" &&
    isPlainPath(project) &&
    (folder.path.startsWith(`${project}/.claude/`) || folder.path.startsWith(`${project}/.agents/`));
  return pane && project !== home ? [project, home] : [home];
}

/** Whether a real path (links followed) is inside one of `roots`. */
export function insideRoots(roots: readonly string[], real: string): boolean {
  return roots.some((root) => isConfinedPath(real, root));
}

/**
 * Whether an entry's real path (links followed) is one the menu reads: inside `roots`, and a file of the expected
 * name (a command's `.md`, a skill's `SKILL.md`, case aside as a Mac's disk has it). That it is a regular file is
 * the reader's to check before it reads.
 */
export function slashEntryTarget(folder: SlashFolder, roots: readonly string[], real: string): boolean {
  if (!insideRoots(roots, real)) return false;
  const base = (real.split("/").at(-1) ?? "").toLowerCase();
  return folder.kind === "commands" ? base.endsWith(".md") && base.length > 3 : base === "skill.md";
}

/** One entry found in a folder, with the real path of the file it was read from. */
export interface SlashFound {
  readonly entry: SlashEntry;
  readonly file: string;
  readonly kind: SlashFolder["kind"];
}

/**
 * Each real file once: the same file reached through two links (two folders, or two names in one) is one row,
 * the one first in the menu's order (by name); the rest keep their order.
 */
export function onePerFile(found: readonly SlashFound[]): SlashFound[] {
  const first = new Map<string, SlashFound>();
  for (const item of found) {
    const kept = first.get(item.file);
    if (kept === undefined || byName(item.entry, kept.entry) < 0) first.set(item.file, item);
  }
  return found.filter((item) => first.get(item.file) === item);
}

/** A folder's entry worth reading: a command's `<name>.md`, or a skill's folder (no hidden one). */
export function folderCandidate(folder: SlashFolder, name: string): boolean {
  if (name === "" || name.startsWith(".") || name.includes("/") || name.length > 255) return false;
  return folder.kind === "commands" ? name.endsWith(".md") && isEntryName(name.slice(0, -3)) : true;
}

/** The entries of a listing that are read: the candidates, by name, at most slashFolderEntries of them. */
export function folderReads(folder: SlashFolder, names: readonly string[]): { readonly name: string; readonly path: string }[] {
  return names
    .filter((name) => folderCandidate(folder, name))
    .sort((a, b) => (a < b ? -1 : a > b ? 1 : 0))
    .slice(0, slashFolderEntries)
    .map((name) => ({ name, path: folder.kind === "commands" ? `${folder.path}/${name}` : `${folder.path}/${name}/SKILL.md` }));
}

// MARK: - Claude Code's plugins

/** The most read of the plugin list: a larger one is passed over (the menu shows as without plugins). */
export const slashPluginListBytes = 64 * 1_024;
/** At most this many switched-on plugins are read (the first by key). */
export const slashPluginLimit = 32;
/** At most this many entries of one plugin's key are looked at. */
const pluginEntriesPerKey = 8;

/** A plugin of the list that applies to the pane: its key, its name (the key's part before "@") and its folder as listed. */
export interface SlashPlugin {
  readonly key: string;
  readonly name: string;
  readonly installPath: string;
}

/** Claude Code's plugin list for a transcript: `<config>/plugins/installed_plugins.json`, or null. */
export function pluginListPath(transcriptPath: string, home: string): string | null {
  const config = claudeConfigFolder(transcriptPath, home);
  return config === null ? null : `${config}/plugins/installed_plugins.json`;
}

/**
 * The settings files that say which plugins are switched on, nearest first: the pane folder's
 * `.claude/settings.local.json`, its `.claude/settings.json`, then `<config>/settings.json` (the context ring's
 * files, contextSettingsPaths, in the other order).
 */
export function pluginSettingsPaths(transcriptPath: string, cwd: string | null, home: string): string[] {
  return contextSettingsPaths("claude", transcriptPath, cwd, home)
    .map((file) => file.path)
    .reverse();
}

const asRecord = (value: unknown): Record<string, unknown> | null =>
  typeof value === "object" && value !== null && !Array.isArray(value) ? (value as Record<string, unknown>) : null;

/** By key, as both apps order bytes. */
const byKey = (a: string, b: string): number => (a < b ? -1 : a > b ? 1 : 0);

/**
 * The plugins of the list's text that apply to the pane, by key: a well-formed key (isPluginKey), and the first
 * of its entries that applies: one with a `projectPath` when the pane's folder (`cwd`) is that folder or inside
 * it, one without a `projectPath` when its scope is "user" (or not given). Its `installPath` must be an absolute
 * path of plain components inside `home` (where it really leads is the reader's to check). Null when the text is
 * not the list's shape (`{"plugins": {...}}`).
 */
export function slashPlugins(text: string, cwd: string | null, home: string): SlashPlugin[] | null {
  let value: unknown;
  try {
    value = JSON.parse(text);
  } catch {
    return null;
  }
  const plugins = asRecord(asRecord(value)?.["plugins"]);
  if (plugins === null) return null;
  const pane = cwd?.replace(/\/+$/, "") ?? "";
  const out: SlashPlugin[] = [];
  for (const key of Object.keys(plugins).sort(byKey)) {
    const entries = plugins[key];
    if (!isPluginKey(key) || !Array.isArray(entries)) continue;
    for (const item of entries.slice(0, pluginEntriesPerKey)) {
      const entry = asRecord(item);
      const installPath = entry?.["installPath"];
      if (entry === null || typeof installPath !== "string" || !isConfinedPath(installPath, home)) continue;
      const project = entry["projectPath"];
      const applies =
        project === undefined
          ? entry["scope"] === undefined || entry["scope"] === "user"
          : typeof project === "string" && isPlainPath(project) && pane !== "" && isConfinedPath(pane, project);
      if (!applies) continue;
      out.push({ key, name: key.slice(0, key.indexOf("@")), installPath });
      break;
    }
  }
  return out;
}

/**
 * Whether a plugin is switched on: the nearest settings file that names its key in `enabledPlugins` decides
 * (`files` nearest first, each keepEnabledPlugins's map); a key named nowhere is off.
 */
export function pluginSwitchedOn(key: string, files: readonly ReadonlyMap<string, boolean>[]): boolean {
  for (const file of files) {
    const on = file.get(key);
    if (on !== undefined) return on;
  }
  return false;
}

/** A plugin's folders under its real folder: `commands` (not for skills alone) and `skills`. */
export function pluginFolders(plugin: string, real: string, source: SlashSource): SlashFolder[] {
  const out: SlashFolder[] = [];
  if (!isPlainPath(real)) return out;
  if (source === "claude") out.push({ path: `${real}/commands`, kind: "commands", plugin });
  out.push({ path: `${real}/skills`, kind: "skills", plugin });
  return out;
}

/**
 * A plugin's row for an entry of its folders: `<plugin>:<name>`, when the name holds no colon of its own and the
 * whole is a name the menu lists; null otherwise (passed over).
 */
export function pluginRow(plugin: string, entry: SlashEntry): SlashEntry | null {
  const name = `${plugin}:${entry.name}`;
  if (plugin.includes(":") || entry.name.includes(":") || !isEntryName(name)) return null;
  return { name, description: entry.description, plugin };
}

/** How many plugins' rows fit after `own` rows of the person's and the project's: the menu's 300 in all. */
export function slashPluginRowsLeft(own: number): number {
  return Math.max(0, slashFolderEntries - own);
}

// MARK: - Grok's lines

/**
 * The commands of a Grok `available_commands_update` line (`params.update.availableCommands`, each a name and a
 * description), at most slashFolderEntries; null for any other line.
 */
export function grokCommandsOfLine(text: string): SlashEntry[] | null {
  if (!text.includes("available_commands_update")) return null;
  let object: unknown;
  try {
    object = JSON.parse(text);
  } catch {
    return null;
  }
  const update = asRecord(asRecord(asRecord(object)?.["params"])?.["update"]);
  if (update?.["sessionUpdate"] !== "available_commands_update" || !Array.isArray(update["availableCommands"])) return null;
  const out: SlashEntry[] = [];
  for (const item of update["availableCommands"] as unknown[]) {
    const command = asRecord(item);
    const raw = typeof command?.["name"] === "string" ? (command["name"] as string) : "";
    const name = raw.startsWith("/") ? raw.slice(1) : raw;
    if (!isEntryName(name)) continue;
    const description = typeof command?.["description"] === "string" ? (command["description"] as string) : "";
    out.push({ name, description: slashDescription(description) });
    if (out.length >= slashFolderEntries) break;
  }
  return out;
}

/** The newest `available_commands_update` line a Grok session's reader has seen (by its offset in the file). */
export class GrokSlashCommands {
  private at = -1;
  private list: readonly SlashEntry[] = [];

  /** One whole line at `offset` (a line from earlier in the file never replaces a newer one). */
  line(text: string, offset: number): void {
    if (offset <= this.at) return;
    const found = grokCommandsOfLine(text);
    if (found === null) return;
    this.at = offset;
    this.list = found;
  }

  get entries(): readonly SlashEntry[] {
    return this.list;
  }

  reset(): void {
    this.at = -1;
    this.list = [];
  }
}
