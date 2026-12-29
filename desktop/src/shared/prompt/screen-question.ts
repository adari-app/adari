// A question on a pane's screen that no reader knows, read only for what a
// person needs to answer it by hand: its rows as the CLI draws them, and the
// keys the screen itself names or shows. Nothing here says what an answer
// means; one key goes per click, and only while a fresh read shows the same
// rows (screen-keys.ts). The twin of Sources/HerdrKit/ScreenQuestion.swift.
//
// - Its rows start at the top of the question's frame when one is found: the
//   box or bar its choices stand in, or the nearest full-width rule above them
//   (with the title right over it, as Antigravity CLI draws its own).
//   Otherwise they are the read's last screenful, with the rest in `above`.
// - Its options are the numbered rows of the list the screen ends in, in order
//   from 1 (or from where the CLI scrolled them), in one column. A list that
//   can be read two ways (the marker on a row over it, another numbered run
//   right over it) gives none: the arrows are left.
// - Its keys are the ones its footer names, the last hint rows of the screen
//   ("↑/↓ Navigate · enter Select · esc Skip"). A key with a modifier is never
//   one of them.
// - An older question over it lends it nothing: what stands over an earlier
//   footer or "[y/N]" is not its choices, and a footer with choices under it is
//   the older one's. When it is unclear which choices are its own, it has no
//   numbers and no marked choice, only keys.
// - `asks` is false for a screen that waits for nothing: a message box, a
//   running turn, a finished reply, output under the hint row, a view that
//   only scrolls. Then there are no keys and no options.

import { agyInputClear, readAgyView } from "../agy-input";
import { isClaudeTopRule } from "../claude-box";
import { agyKind, collapse, isAgyWideChoice, normalisedLower, readRows, trimWhitespace, withoutEscapes } from "./matcher";
import { cells } from "./words";

/** `yes` and `no` are the `y` and `n` of a "[y/N]" question. */
export type ScreenKey = "left" | "up" | "down" | "right" | "space" | "tab" | "enter" | "yes" | "no" | "escape";

/** The card's keys, in the one order it shows them whatever the hint's. */
export const screenKeys: readonly ScreenKey[] = ["left", "up", "down", "right", "space", "tab", "enter", "yes", "no", "escape"];

/** A key the card offers, with the hint row's own word for it ("toggle", "submit all"); null without one. */
export interface NamedKey {
  readonly key: ScreenKey;
  readonly word: string | null;
}

/** A numbered option in view. */
export interface ScreenOption {
  readonly number: number;
  /** Its words on its own row, and the rows the pane's edge broke them over. */
  readonly label: string;
  /** The words beside or under its label; null without any. */
  readonly detail: string | null;
  /** The CLI's marker is on it: Enter picks it. */
  readonly marked: boolean;
  /** Its words give more than this one question asks ("always allow", "don't ask again"). */
  readonly isWide: boolean;
}

export interface ScreenQuestion {
  /** The rows the card shows, as drawn (escapes and the blanks at their ends gone). */
  readonly rows: readonly string[];
  /** The read's rows over them, for "Show more above"; empty when `rows` start at the frame's top. */
  readonly above: readonly string[];
  /** The screen ends in a question that keys can answer. */
  readonly asks: boolean;
  readonly options: readonly ScreenOption[];
  readonly keys: readonly NamedKey[];
  /** The rows the CLI says it hides ("↑ 2 more", "↓ 4 more"). */
  readonly hiddenAbove: number;
  readonly hiddenBelow: number;
  /** The marked row's index in `rows`, and its words; null without one. */
  readonly markedRow: number | null;
  readonly markedWords: string | null;
}

/** The rows of a screenful, when no frame top is found. */
export const screenful = 40;

/** All of an option's words. */
export function optionWords(option: ScreenOption): string {
  return option.detail === null ? option.label : `${option.label} ${option.detail}`;
}

/** One key types it: a list past 9 needs the arrows. */
export function optionHasKey(option: ScreenOption): boolean {
  return option.number >= 1 && option.number <= 9;
}

/** Enter would pick a choice that gives more than this one question asks. */
export function marksWide(question: ScreenQuestion): boolean {
  return question.markedWords !== null && isAgyWideChoice(question.markedWords);
}

/** The rows on show, those under "Show more above" with them when it is open. */
export function shownRows(question: ScreenQuestion, withAbove: boolean): readonly string[] {
  return withAbove ? [...question.above, ...question.rows] : question.rows;
}

/** The marked row's index in those. */
export function shownMark(question: ScreenQuestion, withAbove: boolean): number | null {
  return question.markedRow === null ? null : question.markedRow + (withAbove ? question.above.length : 0);
}

/** The rows the CLI hides, and how to reach them; null when it hides none and every option has a number to press. */
export function reachLine(question: ScreenQuestion): string | null {
  const parts = [
    ...(question.hiddenAbove > 0 ? [`${question.hiddenAbove} more above`] : []),
    ...(question.hiddenBelow > 0 ? [`${question.hiddenBelow} more below`] : []),
  ];
  if (parts.length > 0) return `${parts.join(", ")}. The arrow keys reach them.`;
  return question.options.some((option) => !optionHasKey(option)) ? "The arrow keys reach the choices past 9." : null;
}

// MARK: - reading

/** The rows of a read as drawn: escapes removed, no-break spaces as spaces, trailing blanks dropped. */
function drawnRows(text: string): string[] {
  return readRows(text).map((row) => withoutEscapes(row).replace(/\u00A0/gu, " ").replace(/\s+$/u, ""));
}

export function readScreenQuestion(text: string, agentKind: string | null = null): ScreenQuestion {
  const all = drawnRows(text);
  while (all.length > 0 && all[all.length - 1] === "") all.pop();
  while (all.length > 0 && all[0] === "") all.shift();
  const kind = agentKind?.toLowerCase() ?? null;
  const start = Math.max(0, all.length - screenful);
  const found = findQuestion(all, kind, text);
  if (found === null) {
    return { rows: all.slice(start), above: all.slice(0, start), asks: false, options: [], keys: [], hiddenAbove: 0, hiddenBelow: 0, markedRow: null, markedWords: null };
  }
  const top = frameTop(all, found.firstRow);
  // A list longer than the screenful: from the rows over it.
  const from = top ?? Math.min(start, Math.max(0, found.firstRow - 8));
  return {
    rows: all.slice(from),
    above: top === null ? all.slice(0, from) : [],
    asks: true,
    options: found.options,
    keys: offeredKeys(found, kind),
    hiddenAbove: found.hiddenAbove,
    hiddenBelow: found.hiddenBelow,
    markedRow: found.marked === null ? null : found.marked.row - from,
    markedWords: found.marked?.words ?? null,
  };
}

interface Marked {
  readonly row: number;
  readonly words: string;
}

/** The parts of a question at the end of a screen. */
interface Found {
  readonly options: readonly ScreenOption[];
  readonly hints: readonly NamedKey[];
  readonly letters: boolean;
  readonly hiddenAbove: number;
  readonly hiddenBelow: number;
  readonly marked: Marked | null;
  /** The first row of its choices, or of what stands for them. */
  readonly firstRow: number;
}

/** The rows with words the hint is looked for in, from the end. */
const hintRowCount = 5;

/** The question at the end of `rows`; null when the screen waits for no key. */
function findQuestion(rows: readonly string[], kind: string | null, text: string): Found | null {
  if (rows.length === 0 || showsMessageBox(rows)) return null;
  if (kind === agyKind && (agyInputClear(text) || readAgyView(text) !== null)) return null;

  // Its footer: the last hint row among the last rows with words (the rules left out), and the hint rows joined to it.
  const worded = rows.flatMap((row, index) => (row === "" || isRule(row) ? [] : [index]));
  const lastHint = worded.slice(-hintRowCount).findLast((index) => isHintRow(rows[index]!));
  const under = lastHint === undefined ? [] : worded.filter((index) => index > lastHint && !isRunning(rows[index]!));
  // Choices or a "[y/N]" under it: it is an older question's.
  const older = under.some((index) => isChoice(rows[index]!) || yesNo.test(rows[index]!));
  const footer: number[] = [];
  if (lastHint !== undefined) {
    // The agent wrote on under it: that question is over.
    if (under.some((index) => startsOutput(rows[index]!) || (!older && !endsFooter(rows, lastHint, index)))) return null;
    for (const index of older ? [] : worded.slice(0, worded.indexOf(lastHint) + 1).reverse()) {
      if (!isHintRow(rows[index]!) || (rows.slice(index, footer[0] ?? index).includes("") && !isInChoice(rows, index))) break;
      footer.unshift(index);
    }
  }
  const hints: NamedKey[] = [];
  let keySegments = 0;
  for (const index of footer) {
    const hint = hintKeys(rows[index]!)!;
    keySegments += hint.segments;
    for (const named of hint.keys) if (!hints.some((each) => each.key === named.key)) hints.push(named);
  }
  // A "[y/N]" that a turn, output, choices or another question stands under is answered.
  const yesNoRow = worded.slice(-3).findLast((index) => yesNo.test(rows[index]!));
  const letters = yesNoRow !== undefined && !rows.slice(yesNoRow + 1).some((row) => isRunning(row) || startsOutput(row) || isChoice(row) || asksAtEnd.test(row));
  let firstRow = footer[0] ?? worded.at(-1) ?? rows.length - 1;

  const end = footer[0] ?? rows.length;
  // What stands over an earlier footer or "[y/N]" is an older question's.
  const floor = lastIndex(rows.slice(0, end), (row, index) => (isHintRow(row) && !isInChoice(rows, index)) || (yesNo.test(row) && optionRow(row) === null)) + 1;
  let options: readonly ScreenOption[] = [];
  let marked: Marked | null = null;
  let listed = false;
  let twoWays = false;
  const list = numberedList(rows, floor, end);
  if (list !== null) {
    const over = Math.max(floor, list.first - 8);
    const asked = footer.length > 0 || list.marked !== null || rows.slice(over, list.first).some((row, at) => row.includes("?") && !agentWrote(rows, over + at));
    if (asked) {
      // With the cursor in a field under the list, only the keys the hint names are its own.
      options = list.fieldBelow || list.twoWays ? [] : list.options;
      marked = list.fieldBelow ? null : list.marked;
      firstRow = list.first;
      listed = true;
      twoWays = list.twoWays;
    }
  }
  if (!listed) {
    const plain = markedList(rows, floor, end);
    if (plain !== null) {
      marked = { row: plain.marked, words: plain.words };
      firstRow = plain.first;
    }
  }
  // What the CLI scrolled out of its list.
  let hiddenAbove = 0;
  let hiddenBelow = 0;
  for (let index = Math.max(floor, listed || marked !== null ? firstRow - 2 : end - 20); index < end; index += 1) {
    const more = hiddenCount(rows[index]!);
    if (more === null) continue;
    if (more.up) hiddenAbove = more.count;
    else hiddenBelow = more.count;
  }

  // A turn that runs under all of it: nothing waits.
  if (lastIndex(rows, isRunning) > Math.max(marked?.row ?? -1, footer[0] ?? -1, firstRow - 1)) return null;
  const names = new Set(hints.map((named) => named.key));
  const answers = names.has("enter") || names.has("space") || names.has("yes") || names.has("no") || (names.has("escape") && keySegments > 1);
  const last = rows.at(-1)!;
  const questionLast = last.indexOf("?") > last.search(/\S/u) && !agentWrote(rows, rows.length - 1);
  if (options.length === 0 && marked === null && !twoWays && !letters && !answers && !questionLast && !older) return null;
  return { options, hints, letters, hiddenAbove, hiddenBelow, marked, firstRow };
}

/** The keys the card offers, in one order whatever the hint's. */
function offeredKeys(found: Found, kind: string | null): NamedKey[] {
  const keys = [...found.hints];
  const add = (more: readonly ScreenKey[]): void => {
    for (const key of more) if (!keys.some((named) => named.key === key)) keys.push({ key, word: null });
  };
  // No hint to read: the plain set.
  if (found.hints.length === 0) add(["up", "down", "left", "right", "space", "enter", "escape"]);
  // A list with no number to press, or rows the CLI hides: the arrows reach them, Enter picks.
  if (found.hiddenAbove > 0 || found.hiddenBelow > 0) add(["up", "down"]);
  if (found.options.length === 0 && found.marked !== null) add(["up", "down", "enter"]);
  if (found.letters) add(["yes", "no"]);
  return screenKeys.flatMap((key) => {
    // Grok's Esc opens its scrollback; it cancels nothing.
    if (kind === "grok" && key === "escape") return [];
    const named = keys.find((each) => each.key === key);
    return named === undefined ? [] : [named];
  });
}

/**
 * The frame's first row: the box or bar around the choices, else the nearest rule over the question at least as wide
 * as every row under it, with a title right over that rule. Null when none is found.
 */
function frameTop(rows: readonly string[], firstRow: number): number | null {
  const bar = firstWord(rows[firstRow]!);
  if (bar === "\u2503" || bar === "\u2502") {
    let top = firstRow;
    while (top > 0 && firstWord(rows[top - 1]!) === bar) top -= 1;
    const corner = top > 0 ? firstWord(rows[top - 1]!) : null;
    return corner === "\u256D" || corner === "\u250C" ? top - 1 : top;
  }
  let widest = 0;
  let words = false;
  for (let index = rows.length - 1; index >= 0; index -= 1) {
    const row = rows[index]!;
    if (!isRule(row)) {
      widest = Math.max(widest, cells(row));
      if (index < firstRow && row !== "") words = true;
      continue;
    }
    // A rule between the question and its choices is inside the frame.
    if (index >= firstRow || !words || cells(row) + 2 < widest) continue;
    const titled = index > 0 && rows[index - 1] !== "" && (index === 1 || rows[index - 2] === "");
    return titled ? index - 1 : index;
  }
  return null;
}

// MARK: - the message box and a running turn

/**
 * A message box at the screen's end (a list or a view may hang under it): Claude Code's and Antigravity CLI's between
 * two rules, Grok's in a box, Codex's `›` over its status row. Numbered text typed in one is the box, not a list.
 */
export function showsMessageBox(rows: readonly string[]): boolean {
  return messageBoxRow(rows) !== null;
}

/** The row such a box starts at (its rule, its corner or Codex's `›`), in rows as drawn; null without one. */
function messageBoxRow(rows: readonly string[]): number | null {
  return ruledBox(rows) ?? corneredBox(rows) ?? codexBox(rows);
}

/** Choices, or a hint whose Enter picks one (not "Enter:send"): what stands under it is a question's, not a box's. */
function choosesUnder(rows: readonly string[]): boolean {
  return rows.some((row) => optionRow(row) !== null || hintKeys(row)?.keys.some((named) => named.key === "enter" && named.word?.startsWith("send") !== true) === true);
}

/** Between two rules, its first row a prompt. */
function ruledBox(rows: readonly string[]): number | null {
  for (let top = Math.max(0, rows.length - screenful); top + 1 < rows.length; top += 1) {
    if (!isClaudeTopRule(rows[top]!)) continue;
    const first = rows[top + 1]!;
    const glyph = first.charAt(0);
    if (glyph !== ">" && glyph !== "\u276F") continue;
    const bottom = rows.findIndex((row, index) => index > top && isRule(row));
    if (bottom < 0) continue;
    const inside = rows.slice(top + 1, bottom);
    // Antigravity CLI rules off each message in its transcript too: a blank row ends that one.
    if (isPrompt(first) && !(glyph === ">" && inside.includes(""))) return top;
    // A numbered row there is typed too, unless choices or a hint with Enter stand under it. So are blank rows in
    // Antigravity CLI's, whose drafts go on indented.
    if (choosesUnder(rows.slice(bottom))) continue;
    if (glyph === "\u276F" || (inside.slice(1).every((row) => row === "" || row.startsWith("  ")) && !rows.slice(bottom).some((row) => yesNo.test(row)))) return top;
  }
  return null;
}

/** The rows with words under Grok's box at most (its hints, a note). */
const underBoxRows = 6;
/** Grok's bottom edge carries its model ("╰──── Grok 4.7 Fast (high) ─╯"): only a message box has words there. */
const labelledEdge = /^\s*\u2570\u2500+ [^\u2500\s].*\u256F$/u;

/** In a box, its first row a prompt. */
function corneredBox(rows: readonly string[]): number | null {
  const worded = rows.flatMap((row, index) => (row === "" ? [] : [index]));
  const isBox = (top: number): { readonly plain: boolean } | null => {
    const inside = rows[top + 1]?.replace(/^[\s\u2502]+/u, "") ?? "";
    if (!/^[>\u276F](?:\s|$)/u.test(inside)) return null;
    return { plain: optionRow(inside) === null };
  };
  for (const index of worded.slice(-12)) {
    if (firstWord(rows[index]!) === "\u256D" && index + 2 < rows.length && isBox(index)?.plain === true) return index;
  }
  // A taller draft, or a numbered one: from the box's bottom edge up.
  const bottom = worded.slice(-(underBoxRows + 1)).findLast((index) => firstWord(rows[index]!) === "\u2570");
  if (bottom === undefined) return null;
  let top = bottom - 1;
  while (top > 0 && firstWord(rows[top]!) === "\u2502") top -= 1;
  if (top < 0 || top + 1 >= bottom || firstWord(rows[top]!) !== "\u256D") return null;
  const box = isBox(top);
  if (box === null) return null;
  return box.plain || labelledEdge.test(rows[bottom]!) || !choosesUnder(rows.slice(bottom + 1)) ? top : null;
}

/** Codex's status row ("gpt-6.1-sol low · ~/work"), or the row it draws in its place ("? for shortcuts", "100% context left"). */
const codexStatus = / \u00B7 |^\s*\? for shortcuts\b|\bcontext left\b/u;
/** Its status row of one short part ("gpt-6.1-sol", "~/work"). */
const shortStatus = /^\s*\S+(?: \S+){0,3}(?<![.?!:])$/u;

/**
 * Codex's: `›` at the row's start, what was typed (blank rows too), a blank row, then only its status row (no key in
 * it) and maybe one more. Its questions end in a hint row instead.
 */
function codexBox(rows: readonly string[]): number | null {
  const box = lastIndex(rows, (row) => row.startsWith("\u203A"));
  if (box < 0 || !/^\u203A(?:\s|$)/u.test(rows[box]!)) return null;
  const under = rows.flatMap((row, index) => (index > box && row !== "" ? [index] : []));
  const status = under.slice(-2).some((index) => {
    const row = rows[index]!;
    if (rows[index - 1] !== "" || isChoice(row)) return false;
    if (codexStatus.test(row)) return hintKeys(row) === null;
    // One short part tells little: what stands over it is all typed (indented), and no row names a key or asks.
    return shortStatus.test(row) && rows.slice(box + 1).every((each) => each === "" || each.startsWith("  ")) && rows.slice(index).every((each) => hintParts(each).segments === 0 && !yesNo.test(each));
  });
  return status ? box : null;
}

/** A prompt glyph, then nothing or words, and no numbered choice. */
function isPrompt(row: string): boolean {
  return optionRow(row) === null && /^.(?:\s|$)/u.test(row);
}

const running = /\((?:\d+[hms]\s*)+[·•]\s|^\s*[\u2801-\u28FF✻✽✶✳✢]+\s*\S[^?]*(?:…|\.\.\.)/u;

/** The row of a turn that runs ("✻ Pondering… (2s · esc to interrupt)", "⡿ Working..."). */
function isRunning(row: string): boolean {
  return running.test(row);
}

/** A row the agent wrote ("● Read(plan.md)", "• Ran the tests"). */
function startsOutput(row: string): boolean {
  return /^[\u25CF\u23FA\u2022]$/u.test(firstWord(row) ?? "");
}

/** The agent wrote the row at `index`: its mark is on it, or on a row over it with nothing but indented rows between. */
function agentWrote(rows: readonly string[], index: number): boolean {
  const from = lastIndex(rows.slice(0, index + 1), startsOutput);
  return from >= 0 && rows.slice(from + 1, index + 1).every((row) => row === "" || column(row) > column(rows[from]!));
}

/** A row that ends in a question. */
const asksAtEnd = /\p{L}.*\?$/u;

/** A hint row of a question, the last one's or an older one's. */
function isHintRow(row: string): boolean {
  return !isRunning(row) && !startsOutput(row) && optionRow(row) === null && hintKeys(row) !== null;
}

/** The row at `index` is right under a numbered choice, in the column of its words: that choice's own ("enter accept · esc" in Codex's search). */
function isInChoice(rows: readonly string[], index: number): boolean {
  const over = index === 0 ? null : optionRow(rows[index - 1]!);
  return over !== null && column(rows[index]!) >= over.words;
}

/** A part of a row that names a shortcut ("⇧→ main prompt", "ctrl+t transcript"). */
const shortcut = /(?:^|[\u00B7\u2022|\u2502]|\s{2})\s*(?:(?:ctrl|control|shift|alt|opt|option|cmd|super)[+-]|[\u2303\u21E7\u2325\u2318])\S/iu;

/**
 * The row at `index` under the hint row `hint` is the footer's too: right under it, with a shortcut in it, a status
 * row set to its right ("auto · Gemini 4 Hydrogen · low"), or the few last words the pane's edge broke off it. Any
 * other words there are output: the question is over.
 */
function endsFooter(rows: readonly string[], hint: number, index: number): boolean {
  const row = rows[index]!;
  const above = rows[index - 1]!;
  if (above === "") return false;
  if (shortcut.test(row) || (row.includes(" \u00B7 ") && column(row) > column(rows[hint]!))) return true;
  if (!/^ *\p{Ll}[\p{L} ]{0,30}$/u.test(row)) return false;
  // Another row at least as wide tells the pane's edge: the next word had no room.
  const widest = Math.max(...rows.slice(-screenful).map((each) => (each === above ? 0 : cells(each))));
  return cells(above) <= widest && cells(above) + 1 + cells(row.trim().split(" ")[0]!) > widest;
}

// MARK: - the numbered list

const numbered = /^[\s│┃]*(?:([❯›>▶➤▸→])\s*)?(\d{1,2})(?:[.)]\s+|\s+(?=\([○●]\)\s))(\S.*?)[\s│]*$/du;

interface OptionRow {
  readonly number: number;
  readonly text: string;
  readonly marked: boolean;
  /** The columns its number starts and ends at, and its words start at. */
  readonly start: number;
  readonly end: number;
  readonly words: number;
}

function optionRow(row: string): OptionRow | null {
  const found = numbered.exec(row);
  const at = found?.indices;
  if (found === null || at === undefined) return null;
  const radio = /^\(([○●])\) /u.exec(found[3]!);
  return {
    number: Number(found[2]),
    text: radio === null ? found[3]! : found[3]!.slice(radio[0].length),
    marked: found[1] !== undefined || radio?.[1] === "●",
    start: at[2]![0],
    end: at[2]![1],
    words: at[3]![0],
  };
}

interface FoundOption {
  readonly row: number;
  readonly option: OptionRow;
}

interface NumberedList {
  readonly options: readonly ScreenOption[];
  readonly first: number;
  readonly marked: Marked | null;
  /** The CLI's cursor stands in a field under the list: a number would be typed there. */
  readonly fieldBelow: boolean;
  /** Its marker, or another numbered run, says the choices may be other rows: no number is sure. */
  readonly twoWays: boolean;
}

/** The numbered list the rows from `floor` to `end` finish with; null without one, or when it reads two ways. */
function numberedList(rows: readonly string[], floor: number, end: number): NumberedList | null {
  const found = rows.slice(0, end).flatMap((row, index): FoundOption[] => {
    const option = index < floor ? null : optionRow(row);
    return option === null ? [] : [{ row: index, option }];
  });
  for (const last of [...found].reverse()) {
    const over = found.filter((each) => each.row < last.row && (each.option.start === last.option.start || each.option.end === last.option.end));
    const run = [last];
    for (const each of over.reverse()) {
      const next = run[0]!;
      if (next.option.number <= 1 || next.row - each.row > 60) break;
      // The CLI scrolled the list: what stands over "↑ 2 more" is not of it.
      if (rows.slice(each.row, next.row).some((row) => hiddenCount(row)?.up === true)) break;
      if (each.option.number !== next.option.number - 1) return null;
      run.unshift(each);
    }
    const first = run[0]!;
    const scrolled = rows.slice(Math.max(floor, first.row - 2), first.row).some((row) => hiddenCount(row)?.up === true);
    const more = rows.slice(last.row, end).some((row) => hiddenCount(row)?.up === false);
    if (!(scrolled || (first.option.number === 1 && (run.length > 1 || more)) || (run.length > 1 && first.row <= 3))) continue;
    // It ends the screen: under its last option's rows at most a few more with words ("Next", a notes field).
    const rest = rows.slice(wrappedEnd(rows, last.row + 1, end), end).filter((row) => row !== "" && !isRule(row) && hiddenCount(row) === null);
    if (rest.length > 3 || rest.some(isRunning)) return null;
    const options = run.map((item, at) => {
      const to = run[at + 1]?.row ?? end;
      return optionOf(item.option, rows.slice(item.row + 1, wrappedEnd(rows, item.row + 1, to)));
    });
    const marks = run.flatMap((item, at) => (options[at]!.marked ? [{ row: item.row, words: optionWords(options[at]!) }] : []));
    const fieldBelow = rest.some((row) => markerWords(row) !== null);
    // Another question, or a choice of one, under it: its own choices may be those.
    if (rest.some((row) => optionRow(row) !== null || asksAtEnd.test(row))) return { options: [], first: first.row, marked: null, fieldBelow, twoWays: true };
    const scope = Math.max(floor, lastIndex(rows.slice(0, first.row), isRule) + 1);
    // The marker is on a row over the list: that one is a choice, these may be its words.
    const outside = marks.length > 0 ? [] : rows.slice(0, first.row).flatMap((row, index) => (index >= scope && markerWords(row) !== null ? [index] : []));
    const before = found.filter((each) => each.row >= scope && each.row < first.row);
    if (outside.length > 0 || isRivalled(first, marks.length > 0, before, rows)) {
      const at = outside[0] ?? first.row;
      const mark = outside.length === 1 ? markerWords(rows[at]!)! : null;
      // Words between that are no choice's are another question's: the marked one is of the question before it.
      const own = mark !== null && rows.slice(at + 1, first.row).every((row) => row === "" || optionRow(row) !== null || column(row) >= mark.column);
      return { options: [], first: at, marked: own ? { row: at, words: collapse(mark.words) } : null, fieldBelow, twoWays: true };
    }
    return { options, first: first.row, marked: marks.length === 1 ? marks[0]! : null, fieldBelow, twoWays: false };
  }
  return null;
}

/**
 * Another numbered row stands over the list's `first` with nothing but its own words between, and the marker does not
 * tell the two apart: none on the list, one on each, or the list is nested in the other. Numbered steps with the
 * question's words under them are no rival, nor are steps over a marked list.
 */
function isRivalled(first: FoundOption, isMarked: boolean, before: readonly FoundOption[], rows: readonly string[]): boolean {
  const over = before.at(-1);
  if (over === undefined) return false;
  const between = rows.slice(over.row + 1, first.row);
  if (!between.every((row) => row === "" || column(row) >= over.option.words)) return false;
  return !isMarked || before.some((each) => each.option.marked) || (over.option.words <= first.option.start && !between.includes(""));
}

/** The column a row's words start at, a box's bar aside. */
function column(row: string): number {
  return row.length - row.replace(/^[ \u2502\u2503]+/u, "").length;
}

/** Where the rows from `from` stop going on with an option: a blank row, a rule, a "more" row, a box's edge or `to`. */
function wrappedEnd(rows: readonly string[], from: number, to: number): number {
  let end = from;
  while (end < to && rows[end] !== "" && !isRule(rows[end]!) && hiddenCount(rows[end]!) === null && firstWord(rows[end]!) !== "\u2570") end += 1;
  return end;
}

function optionOf(row: OptionRow, wrapped: readonly string[]): ScreenOption {
  let label = row.text;
  const detail: string[] = [];
  // Words set apart by a gap are the option's description (Codex's columns).
  const gap = label.indexOf("  ");
  if (gap >= 0) {
    detail.push(collapse(label.slice(gap + 2)));
    label = label.slice(0, gap);
  }
  for (const next of wrapped) {
    const indent = /^ */u.exec(next)![0].length;
    const words = collapse(next.replace(/^[ \u2502\u2503]+|[ \u2502\u2503]+$/gu, ""));
    // A row that starts left of the words was broken at the pane's edge: the same sentence goes on.
    if (indent < row.words && detail.length === 0) label += ` ${words}`;
    else detail.push(words);
  }
  const rest = detail.filter((words) => words !== "").join(" ");
  return { number: row.number, label, detail: rest === "" ? null : rest, marked: row.marked, isWide: isAgyWideChoice(rest === "" ? label : `${label} ${rest}`) };
}

// MARK: - a marked list without numbers

/** The words after a marker at a row's start, and their column; null for a row without one. */
function markerWords(row: string): { readonly words: string; readonly column: number } | null {
  const found = /^[ \u2502\u2503]*[❯›>▶➤▸→] +([^ ].*)$/su.exec(row);
  return found === null ? null : { words: found[1]!, column: row.length - found[1]!.length };
}

/** A choice's row: numbered, or with the marker on it. */
function isChoice(row: string): boolean {
  return optionRow(row) !== null || markerWords(row) !== null;
}

/** A block of two to forty rows right over `end`, exactly one of them marked, the others' words in its column. */
function markedList(rows: readonly string[], floor: number, end: number): { readonly first: number; readonly marked: number; readonly words: string } | null {
  let last = end - 1;
  while (last >= floor && (rows[last] === "" || hiddenCount(rows[last]!) !== null)) last -= 1;
  if (last < floor) return null;
  let first = last;
  while (first > floor && rows[first - 1] !== "" && !isRule(rows[first - 1]!)) first -= 1;
  if (last - first > 40) return null;
  const marks: { readonly row: number; readonly words: string; readonly column: number }[] = [];
  for (let index = first; index <= last; index += 1) {
    const mark = markerWords(rows[index]!);
    if (mark !== null) marks.push({ row: index, ...mark });
  }
  const mark = marks[0];
  if (mark === undefined || marks.length > 1) return null;
  const inColumn = (index: number): boolean => column(rows[index]!) === mark.column;
  // Its choices: the rows around the mark in one column (a question may stand right over them).
  let from = mark.row;
  while (from > first && inColumn(from - 1)) from -= 1;
  if (from === mark.row && !(mark.row < last && inColumn(mark.row + 1))) return null;
  return { first: from, marked: mark.row, words: collapse(mark.words) };
}

// MARK: - the hint rows

const glyphKeys: Readonly<Record<string, ScreenKey>> = {
  "\u2190": "left",
  "\u2191": "up",
  "\u2193": "down",
  "\u2192": "right",
  "\u23CE": "enter",
  "\u21B5": "enter",
};
const arrows: readonly ScreenKey[] = ["left", "up", "down", "right"];
const wordKeys: readonly (readonly [string, readonly ScreenKey[]])[] = [
  ["arrow keys", arrows],
  ["arrows", arrows],
  ["arrow", arrows],
  ["left", ["left"]],
  ["up", ["up"]],
  ["down", ["down"]],
  ["right", ["right"]],
  ["spacebar", ["space"]],
  ["space", ["space"]],
  ["tab", ["tab"]],
  ["enter", ["enter"]],
  ["return", ["enter"]],
  ["escape", ["escape"]],
  ["esc", ["escape"]],
  ["y", ["yes"]],
  ["n", ["no"]],
];
/** "ctrl+g", "shift+tab", "⌃x": never a key the card offers. */
const modifier = /^(?:(?:ctrl|control|shift|alt|opt|option|cmd|super)(?!\p{L})|[\u2303\u21E7\u2325\u2318])/u;
const separators = /\s+[·•|│]\s+|\s*[·•|│]\s*$|\s{2,}|\s+or\s+|,\s+/gu;

/**
 * The keys a hint row names, each with its word, and how many of its parts name a key at all; null for any other row.
 * A row counts when two of its parts do, or its one part says "<key> to ..." or "<key>: ...".
 */
export function hintKeys(row: string): { readonly keys: readonly NamedKey[]; readonly segments: number } | null {
  const { keys, segments, said } = hintParts(row);
  return segments > 1 || said ? { keys, segments } : null;
}

/** The same of any row, and whether a part says what its key does. */
function hintParts(row: string): { readonly keys: readonly NamedKey[]; readonly segments: number; readonly said: boolean } {
  const text = row.replace(/^[ \u2502\u2503()]+|[ \u2502\u2503()]+$/gu, "");
  const keys: NamedKey[] = [];
  let segments = 0;
  let said = false;
  let waiting: ScreenKey[] = [];
  for (const part of text.replace(separators, "\n").split("\n")) {
    if (part === "") continue;
    let words = normalisedLower(collapse(trimWhitespace(part)));
    for (const lead of ["press ", "use ", "hit "]) if (words.startsWith(lead)) words = words.slice(lead.length);
    if (modifier.test(words)) {
      segments += 1;
      continue;
    }
    const named = leadingKeys(words);
    if (named === null) continue;
    segments += 1;
    let word = named.rest;
    if (word.startsWith(":") || word === "to" || word.startsWith("to ")) {
      said ||= word.length > 2;
      word = word.slice(word.startsWith(":") ? 1 : 2);
    }
    word = word.trim();
    // "tab or esc to clear notes": the key before "or" does the same.
    if (word === "") {
      waiting.push(...named.keys);
      continue;
    }
    const short = word.split(" ").filter((each) => each !== "").length > 4 ? null : word;
    keys.push(...[...waiting, ...named.keys].map((key) => ({ key, word: short })));
    waiting = [];
  }
  keys.push(...waiting.map((key) => ({ key, word: null })));
  return { keys, segments, said };
}

/** The keys a part starts with ("↑/↓", "← →", "tab/arrow keys"), and what follows them. */
function leadingKeys(part: string): { readonly keys: readonly ScreenKey[]; readonly rest: string } | null {
  let rest = part;
  const keys: ScreenKey[] = [];
  while (rest !== "") {
    const glyph = glyphKeys[rest.charAt(0)];
    if (glyph !== undefined) {
      keys.push(glyph);
      rest = rest.slice(1);
    } else {
      const word = wordKeys.find(([name]) => rest.startsWith(name) && /^(?:$|[ :/])/u.test(rest.slice(name.length)));
      if (word === undefined) break;
      keys.push(...word[1]);
      rest = rest.slice(word[0].length);
    }
    if (rest.startsWith("/")) {
      rest = rest.slice(1);
      continue;
    }
    const next = rest.replace(/^ +/u, "");
    if (glyphKeys[next.charAt(0)] === undefined) break;
    rest = next;
  }
  return keys.length === 0 ? null : { keys, rest: rest.trim() };
}

// MARK: - rows

const yesNo = /[[(]y\/n(?:\/[a-z])?[\])]/iu;
const hidden = /^[\s│┃]*([↑↓])\s*(\d+)\s+more\b/u;

/** "↓ 4 more": the rows the CLI says it hides. */
function hiddenCount(row: string): { readonly up: boolean; readonly count: number } | null {
  const found = hidden.exec(row);
  return found === null ? null : { up: found[1] === "\u2191", count: Number(found[2]) };
}

/** A rule across the pane: `─`, `━`, `═` or `▔` alone, or Claude Code's with the session's name in it. */
function isRule(row: string): boolean {
  return /^([─━═▔])\1{7,}$/u.test(row) || isClaudeTopRule(row);
}

/** A row's first character that is no space. */
function firstWord(row: string): string | null {
  const found = /[^ ]/u.exec(row);
  return found === null ? null : found[0];
}

function lastIndex(rows: readonly string[], test: (row: string, index: number) => boolean): number {
  for (let index = rows.length - 1; index >= 0; index -= 1) if (test(rows[index]!, index)) return index;
  return -1;
}
