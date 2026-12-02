// What a slash command sent from Chat's box to a Codex pane printed (`/status` and the like): Codex draws it as rows
// in the terminal's own scrollback, right under a row holding the command line, and its box is ready again at once.
// Its session file gains no line for it, so the screen is the only place the answer exists. Read from two reads of
// the pane's recent rows (`promptReadLines`, the bound the Antigravity CLI answer uses): one made for the command line
// before it was typed, one after its Return (send.ts readCodexCommandAnswer). HerdrKit's CodexCommandAnswer is its twin.

import { codexPlaceholders } from "./approval-modes";
import { isCodexBox } from "./chat/live-screen";
import { readRows, trimWhitespace, withoutEscapes } from "./prompt/matcher";

/** A read's rows as drawn: escapes off, no-break spaces as spaces, blanks at each row's end off. */
function drawnRows(text: string): string[] {
  return readRows(text).map((row) => withoutEscapes(row).replace(/ /gu, " ").replace(/\s+$/u, ""));
}

const isBlank = (row: string): boolean => trimWhitespace(row) === "";

/** A row at the left margin: its first cell is not a space (Codex's own rows, your messages, its box). */
const atMargin = (row: string): boolean => row !== "" && row[0] !== " ";

/** Codex says a turn runs (its Working row): such a screen holds no command's answer. */
const workingWords = "esc to interrupt";

/**
 * The index of Codex's box in `rows`: the last row at the margin, when it is the box ("›" and nothing, or a space and
 * the draft or its placeholder; a list's "› 1. …" row is none). Null for anything else (a list or a picker in its
 * place, a question, a screen this does not know).
 */
function boxIndex(rows: readonly string[]): number | null {
  for (let at = rows.length - 1; at >= 0; at -= 1) {
    const row = rows[at]!;
    if (isBlank(row) || !atMargin(row)) continue;
    return isCodexBox(row) ? at : null;
  }
  return null;
}

/**
 * Where the rows above the box are the command's own echo, top down: a row at the left margin (its first cell not a
 * space) whose text, white space at its right edge off, is exactly `command`. A row holding the command line after
 * leading spaces (a wrapped part of a reply, a line of a longer message, a tool's output) is never the echo.
 */
function commandRows(rows: readonly string[], box: number, command: string): number[] {
  const found: number[] = [];
  for (let at = 0; at < box; at += 1) {
    const row = rows[at]!;
    if (atMargin(row) && trimWhitespace(row) === command) found.push(at);
  }
  return found;
}

/**
 * The fewest rows with words the join must hold (all of the read before's, when it has fewer, but never one alone):
 * one row can recur by chance (a divider, a "Worked for" row, a detail of an answer); three in a row in the same
 * order rarely do. A read after the Return holds 120 rows and the read before 40, so an answer shorter than about 75
 * rows always leaves the read before's rows whole above it, and this bound only turns away a much taller one.
 */
export const codexJoinMinimum = 3;

/**
 * Whether `rows` from `end` upward are `block`'s rows from its end upward, the same text row for row, for every row
 * both still hold (the read after may begin inside `block`, or hold older rows above it), with at least `need` rows
 * with words among them.
 */
function joinsAt(rows: readonly string[], end: number, block: readonly string[], need: number): boolean {
  let words = 0;
  for (let back = 0; back <= end && back < block.length; back += 1) {
    const row = rows[end - back]!;
    if (row !== block[block.length - 1 - back]) return false;
    if (!isBlank(row)) words += 1;
  }
  return words >= need;
}

/**
 * The answer `command` printed on `after` (a read made after its Return), or null when there is none to show:
 * - `before` (a read made for this command line before it was typed) is known and shows Codex's box;
 * - `after` shows Codex's box ready: the last row at the margin is the box, and no row from the command row down says
 *   a turn runs ("esc to interrupt");
 * - the command row: the last row above that box at the left margin that holds exactly the command line as sent;
 * - the join: the rows right above the command row (blank rows there skipped) are the read before's rows above its
 *   box (blank rows at their end skipped), compared upward from their end, the same row for row for every row the
 *   read after still holds, and at least `codexJoinMinimum` rows with words among them (all of the read before's
 *   when it has fewer, never one alone); and those rows fit nowhere else above the command row (two fits leave the
 *   place unclear). When the read before held nothing above its box, nothing may be above the command row. A screen
 *   cleared between the reads, rows rewrapped by a resize, a reply between the read before and the command row, or a
 *   reply's own row holding the command line all fail it;
 * - between the command row and the box: only rows indented under the margin or blank (a row at the margin there is
 *   Codex's reply, a tool, its Working row or a message: not this command's answer), and at least one that is not
 *   blank.
 * The answer is those rows, blank rows at both ends dropped, every other character as drawn.
 * Exactly one more command row than the read before held is implied: counted on the joined rows, the rows above the
 * command row are the read before's own, and below it only indented rows.
 */
export function codexCommandAnswer(before: string | null, after: string, command: string): string | null {
  const line = trimWhitespace(command);
  if (before === null || line === "") return null;
  const beforeRows = drawnRows(before);
  const beforeBox = boxIndex(beforeRows);
  if (beforeBox === null) return null;
  const rows = drawnRows(after);
  const box = boxIndex(rows);
  if (box === null) return null;
  const at = commandRows(rows, box, line).at(-1);
  if (at === undefined) return null;
  if (rows.slice(at).some((row) => row.toLowerCase().includes(workingWords))) return null;
  let blockEnd = beforeBox;
  while (blockEnd > 0 && isBlank(beforeRows[blockEnd - 1]!)) blockEnd -= 1;
  const block = beforeRows.slice(0, blockEnd);
  const words = block.filter((row) => !isBlank(row)).length;
  let end = at - 1;
  while (end >= 0 && isBlank(rows[end]!)) end -= 1;
  if (words === 0) {
    // Nothing above the box before (a cleared screen): nothing above the command row now either.
    if (end >= 0) return null;
  } else {
    const need = Math.max(2, Math.min(codexJoinMinimum, words));
    if (end < 0 || !joinsAt(rows, end, block, need)) return null;
    for (let other = 0; other < end; other += 1) if (joinsAt(rows, other, block, need)) return null;
  }
  const between = rows.slice(at + 1, box);
  while (between.length > 0 && isBlank(between[0]!)) between.shift();
  while (between.length > 0 && isBlank(between.at(-1)!)) between.pop();
  if (between.length === 0 || between.some(atMargin)) return null;
  return between.join("\n");
}

/** The banner's title on Codex's start screen: after spaces, ">_ OpenAI Codex" and its version, nothing after. */
const codexBannerTitle = /^ +>_ OpenAI Codex \(v\d+(?:\.\d+)+\)$/u;

/** Codex's box while it is empty: its mark alone, or its mark and the placeholder. */
const emptyCodexBox = (row: string): boolean => row === "\u{203A}" || codexPlaceholders.some((placeholder) => row === `\u{203A} ${placeholder}`);

/** The most rows the folder under the banner's title takes on a cleared screen (a long path wrapped in a narrow pane). */
export const codexClearedFolderRows = 3;

/** The most rows the status under the box takes on a cleared screen (its fields wrapped in a narrow pane). */
export const codexClearedStatusRows = 5;

/** Words no status row of a cleared screen holds: a running turn's hint, a question card's or a picker's footer. */
const notStatusWords = ["esc to interrupt", "esc to cancel", "enter to confirm"];

/** The spaces before a row's first character. */
const indentOf = (row: string): number => /^ */u.exec(row)![0].length;

/**
 * Whether `rows`, read as one line, hold `words` (lowercase): each row trimmed and lowercased, joined by a space (a
 * hint wrapped between words) and joined by nothing (a hint wrapped inside a word), runs of white space as one space.
 */
function rowsSay(rows: readonly string[], words: string): boolean {
  const parts = rows.map((row) => trimWhitespace(row).toLowerCase());
  return [parts.join(" "), parts.join("")].some((joined) => joined.replace(/\s+/gu, " ").includes(words));
}

/** The most rows Codex's logo takes on a cleared screen (it grows with the pane; a 40-row read holds no more). */
export const codexClearedLogoRows = 40;

/**
 * A row of Codex's logo: only braille pattern characters (U+2800 to U+28FF) and spaces, at least one of them braille,
 * at any indent.
 */
const isCodexLogoRow = (row: string): boolean => /^[ \u{2800}-\u{28FF}]*$/u.test(row) && /[\u{2800}-\u{28FF}]/u.test(row);

/**
 * Codex's screen right after a `/clear` (its start screen with nothing in its conversation), read row by row as
 * `codexCommandAnswer` reads rows (escapes off, no-break spaces as spaces, blanks at each row's end off), blank rows
 * at the bottom dropped:
 *
 *     (blank rows only)
 *       >_ OpenAI Codex (v0.172.0)                    the banner's title: its name and version, nothing after
 *          /a/folder                                  its folder, if drawn: indented, starting with "/" or "~"; in a
 *          -wrapped                                   narrow pane up to 3 rows, each row after the first at the
 *                                                     first's indent and holding no space (the path's next part)
 *     (blank rows only)
 *                ⣀⣤⣴⣶⣶⣶⣶⣤⣀                           the logo, if drawn: one run of 1 to 40 rows, each only braille
 *              ⢠⣾⣿⣿⠿⠟⠛⠻⣿⣿⣿⣿⣷⣦⡀                       pattern characters (U+2800 to U+28FF) and spaces, at any indent
 *     (blank rows only)
 *     › Ask Codex to do anything                      the box, empty: its mark alone or with the placeholder
 *                                                     one blank row
 *       model medium · /a/folder                      the status rows: one to five, indented, " · " somewhere in
 *       ← for agents          ⚠ 7 warnings · f2 to view   them (read as one line); no running turn's hint ("esc to
 *                                                     interrupt") and no question's or picker's footer ("esc to
 *                                                     cancel", "enter to confirm"), whole or split across rows
 *
 * The banner or the logo is there, or both, the logo under the banner. Codex 0.172.0 drew the logo after a `/clear`
 * in a pane 60 cells wide and 40 rows tall, and none in one 20 rows tall; a read of a wide pane long after its clear
 * held the logo and no banner. Anything else is not this screen: a row with
 * words above the banner (a shell prompt: a fresh start) or anywhere else above the box that is not the banner's (a
 * message, a reply, a tool's row or output, a notice, an update line, a tip, a working row, also in the folder's place
 * or inside the logo), a second run of logo rows, more than 40 of them, only blank rows above the box, a draft in the
 * box, a picker or a question in its place, the banner cut, a frame cut anywhere. The start screen of a pane that never
 * had a conversation reads the same: only a `/clear` sent from the box asks this (send.ts readCodexCommandAnswer).
 * HerdrKit's CodexCommandAnswer.clearedScreen is its twin; both read Tests/Fixtures/codex-clear-screens.json.
 */
export function codexClearedScreen(text: string): boolean {
  const rows = drawnRows(text);
  while (rows.length > 0 && isBlank(rows.at(-1)!)) rows.pop();
  let top = rows.length;
  while (top > 0 && !isBlank(rows[top - 1]!) && !atMargin(rows[top - 1]!)) top -= 1;
  const status = rows.slice(top);
  if (status.length === 0 || status.length > codexClearedStatusRows || !rowsSay(status, " \u{B7} ")) return false;
  if (notStatusWords.some((words) => rowsSay(status, words))) return false;
  const box = top - 2;
  if (box < 0 || !isBlank(rows[top - 1]!) || !emptyCodexBox(rows[box]!)) return false;
  const above = rows.slice(0, box);
  let at = 0;
  while (at < above.length && isBlank(above[at]!)) at += 1;
  const banner = at < above.length && codexBannerTitle.test(above[at]!);
  if (banner) {
    at += 1;
    const folder = above[at];
    if (folder !== undefined && !isBlank(folder)) {
      const path = trimWhitespace(folder);
      if (atMargin(folder) || !(path.startsWith("/") || path.startsWith("~"))) return false;
      const indent = indentOf(folder);
      at += 1;
      for (let taken = 1; taken < codexClearedFolderRows && at < above.length; taken += 1) {
        const row = above[at]!;
        if (isBlank(row) || indentOf(row) !== indent || /\s/u.test(trimWhitespace(row))) break;
        at += 1;
      }
    }
    while (at < above.length && isBlank(above[at]!)) at += 1;
  }
  const logoStart = at;
  while (at < above.length && isCodexLogoRow(above[at]!)) at += 1;
  const logo = at - logoStart;
  if (logo > codexClearedLogoRows || (!banner && logo === 0)) return false;
  return above.slice(at).every(isBlank);
}
