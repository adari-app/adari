// Antigravity CLI's input box at the bottom of its screen: what a Send to an idle or done agy pane must see before it
// writes anything (send.ts sendBoundNow). Built from agy 1.5.13's screens as `pane.read` gives them (40 lines, recent).

import { readRows, trimWhitespace, withoutEscapes } from "./prompt/matcher";

/** The Codex command baseline and working Antigravity view check share this pre-write wait bound. */
export const agySendReadMs = 3_000;

/** How long a Send to an idle or done agy pane waits for its pre-send screen read (its turn at the pane's read gate and one retry on failure included). */
export const agyPreSendReadMs = 10_000;

/** A rule: a row of `─` only, as wide as the screen (at least this many cells). */
const ruleRow = /^─{8,}$/u;
/** The mode line at the last row's right end: two to four parts joined by " · ", plain words only. */
const modeLine = /^[\w.()/+-]+(?: [\w.()/+-]+)*(?: · [\w.()/+-]+(?: [\w.()/+-]+)*){1,3}$/u;
/** The last row's left part with an empty box ("? for shortcuts") or a draft in it (blank). */
const modeRowLeft = new Set(["", "? for shortcuts"]);
/** The box's first row: `>`, then nothing or a space and the draft (or a greyed hint). */
const boxFirst = /^>(?: .*)?$/u;
/** A longer draft's next rows: indented by two spaces. */
const boxMore = /^ {2}\S/u;

/**
 * True only when the read's very bottom is agy's input box, seen whole (the README of the samples, the last section):
 *
 *     ───────────────────────────────────────────────
 *     > the draft, a greyed hint, or nothing
 *       a longer draft's next rows, indented by two spaces
 *     ───────────────────────────────────────────────
 *     ? for shortcuts            auto · Gemini 4 Hydrogen · low
 *
 * The last row with words (blank rows under it dropped) ends in the mode line, its left part "? for shortcuts" or blank,
 * and it never starts with "esc to cancel" (agy working, or one of its questions); right above it a rule; above that
 * the box (a `>` row, then rows indented by two spaces); above the box a second rule as wide as the first. Anything else
 * is not clear: a question (its last rows are its choices, its navigation row and "esc to cancel", with no box between
 * two rules), a question drawn only through its choices, a frame cut anywhere, a screen this does not know.
 */
export function agyInputClear(text: string): boolean {
  const rows = readRows(text).map((row) => withoutEscapes(row).replace(/ /gu, " ").replace(/\s+$/u, ""));
  let last = rows.length - 1;
  while (last >= 0 && rows[last] === "") last -= 1;
  // The mode row, a rule, at least one box row, a rule.
  if (last < 3) return false;
  const modeRow = rows[last]!;
  if (trimWhitespace(modeRow).startsWith("esc to cancel")) return false;
  const parts = trimWhitespace(modeRow).split(/ {2,}/u);
  const mode = parts.at(-1)!;
  const left = parts.length === 1 ? "" : parts.slice(0, -1).join("  ");
  if (parts.length > 2 || !modeLine.test(mode) || !modeRowLeft.has(left)) return false;
  // The mode line sits at the right end: nothing but blanks after it (trimmed above), and the row starts at the edge.
  if (modeRow.startsWith(" ") && left !== "") return false;
  const lowerRule = rows[last - 1]!;
  if (!ruleRow.test(lowerRule)) return false;
  // The box, bottom up: rows indented by two spaces, then its `>` row.
  let at = last - 2;
  while (at >= 0 && boxMore.test(rows[at]!)) at -= 1;
  if (at < 1 || !boxFirst.test(rows[at]!)) return false;
  const upperRule = rows[at - 1]!;
  return ruleRow.test(upperRule) && upperRule.length === lowerRule.length;
}

// MARK: - the last row's mode, model and level (agy 1.5.14), for the chips and the picks

/** The mode words the last row's right end may start with (no word: the session asks before edits and commands). */
const agyModeWords: Readonly<Record<string, string>> = { auto: "auto", "accept-edits": "acceptEdits", plan: "plan" };

/** What the last row of an agy screen says at its right end: the mode (approval-modes.ts ids; "default": none shown), the model and its level. */
export interface AgyStatusRow {
  readonly mode: string;
  readonly model: string;
  readonly level: string | null;
}

/** The screen's rows as agyInputClear reads them, the blank rows under the last row with words dropped. */
function agyRows(text: string): string[] {
  const rows = readRows(text).map((row) => withoutEscapes(row).replace(/ /gu, " ").replace(/\s+$/u, ""));
  let last = rows.length - 1;
  while (last >= 0 && rows[last] === "") last -= 1;
  return rows.slice(0, last + 1);
}

/** The last row's left part and right end ("? for shortcuts", "esc to cancel" or blank; the mode line), or null. */
function agyLastRow(rows: readonly string[]): { readonly left: string; readonly right: string } | null {
  if (rows.length < 2 || !ruleRow.test(rows[rows.length - 2]!)) return null;
  const row = rows[rows.length - 1]!;
  const parts = trimWhitespace(row).split(/ {2,}/u);
  if (parts.length > 2) return null;
  const right = parts.at(-1)!;
  const left = parts.length === 1 ? "" : parts[0]!;
  if (!modeLine.test(right) || !(modeRowLeft.has(left) || left === "esc to cancel")) return null;
  // The mode line sits at the right end: a row with words at its left starts at the edge.
  if (left !== "" && row.startsWith(" ")) return null;
  return { left, right };
}

/**
 * The mode, model and level at the right end of the screen's last row, right under a rule (the samples' rule): the
 * part after the mode word ("auto · Gemini 4 Hydrogen · low"), or the whole right end when no mode shows ("Gemini 4
 * Hydrogen · low": the mode that asks). Read while agy is idle or works (its left part "? for shortcuts", blank, or
 * "esc to cancel"); null when the row is not there or does not read so (a question, a frame cut, another screen).
 */
export function readAgyStatusRow(text: string): AgyStatusRow | null {
  const last = agyLastRow(agyRows(text));
  if (last === null) return null;
  const parts = last.right.split(" · ");
  const first = agyModeWords[parts[0]!];
  const mode = first ?? "default";
  const rest = first === undefined ? parts : parts.slice(1);
  if (rest.length === 0 || rest.length > 2) return null;
  const level = rest[1] ?? null;
  if (level !== null && !/^[a-z]{1,16}$/u.test(level)) return null;
  return { mode, model: rest[0]!, level };
}

/** The box's one row while it is empty: `>` alone, or its greyed hint for the mode ("Auto mode: … (shift+tab to cycle)"). */
const emptyBox = /^>(?: .*\(shift\+tab to cycle\))?$/u;

/**
 * agy idle with its box empty at the bottom: its input box seen whole (agyInputClear: never a question, a command list
 * or a working turn), the box one row that is `>` alone or its mode's hint, and the last row's left part
 * "? for shortcuts" (blank while a draft is in the box). What a typed `/model` or a Shift+Tab needs before it goes.
 */
export function agyBoxEmpty(text: string): boolean {
  if (!agyInputClear(text)) return false;
  const rows = agyRows(text);
  const last = agyLastRow(rows);
  return last !== null && last.left === "? for shortcuts" && rows.length >= 4 && emptyBox.test(rows[rows.length - 3]!) && ruleRow.test(rows[rows.length - 4]!);
}

/** A row of the banner's logo: block-drawing cells (spaces between them), from the row's start after spaces. */
const bannerLogo = "[\\u2580-\\u259F](?:[\\u2580-\\u259F ]*[\\u2580-\\u259F])?";
/** The banner's first row: its logo, then (two spaces or more on) the CLI's name and its version, nothing after. */
const bannerTitle = new RegExp(`^ *${bannerLogo} {2,}Antigravity CLI \\d+(?:\\.\\d+)+$`, "u");
/** The banner's next rows: its logo, then nothing or (two spaces or more on) a line of words (account, model, folder). */
const bannerMore = new RegExp(`^ *${bannerLogo}(?: {2,}\\S.*)?$`, "u");

/**
 * Antigravity CLI's screen right after a `/clear` (its start screen with nothing in its conversation), read row by row
 * as agyInputClear reads rows (escapes off, no-break spaces as spaces, trailing blanks off, blank rows under the last
 * row with words dropped):
 *
 *     (blank rows only)
 *           ▄▀▀▄        Antigravity CLI 1.5.20           the banner's first row: its logo, then the name and version
 *          ▀▀▀▀▀▀       an account (a plan)              its next rows: the logo, then nothing or a line of words
 *         ▀▀▀▀▀▀▀▀      a model (a level)
 *        ▄▀▀    ▀▀▄     a folder
 *       ▄▀▀      ▀▀▄
 *     (blank rows only)
 *     ──────────────────────────────────────────         the box's upper rule
 *     >                                                  the box, empty (`>` alone or its mode's hint)
 *     ──────────────────────────────────────────         its lower rule, as wide
 *     ? for shortcuts            auto · a model · low    the footer: "? for shortcuts", the mode line at its right end
 *
 * The box and the footer are agyBoxEmpty's (never a question, a list or view under the box, a turn running, a draft).
 * Anything else is not this screen: a row with words above the banner (a shell prompt: a fresh start) or between the
 * banner and the box (a message, a reply, a notice, a working row), the banner cut, a frame cut anywhere.
 */
export function agyClearedScreen(text: string): boolean {
  if (!agyBoxEmpty(text)) return false;
  const rows = agyRows(text);
  // The box's upper rule (agyBoxEmpty: the fourth row from the bottom); everything above it is the banner and blanks.
  const above = rows.slice(0, rows.length - 4);
  let at = 0;
  while (at < above.length && above[at] === "") at += 1;
  if (at >= above.length || !bannerTitle.test(above[at]!)) return false;
  at += 1;
  while (at < above.length && above[at] !== "" && bannerMore.test(above[at]!)) at += 1;
  return above.slice(at).every((row) => row === "");
}

/** The box's text when its input box is seen whole: its rows joined ("" when empty), or null. */
export function agyBoxDraft(text: string): string | null {
  if (!agyInputClear(text)) return null;
  if (agyBoxEmpty(text)) return "";
  const rows = agyRows(text);
  let at = rows.length - 3;
  const more: string[] = [];
  while (at >= 0 && boxMore.test(rows[at]!)) {
    more.unshift(rows[at]!.slice(2));
    at -= 1;
  }
  const head = rows[at]!.replace(/^> ?/u, "");
  return [head, ...more].join("\n");
}

/** A typed `/model <id>` command: single non-whitespace model id after `/model `. */
const modelCommand = /^\/model (\S+)$/u;
/** The command-list hint row under the box while a slash command is typed. */
const slashMenuHint = /^↑\/↓ Navigate\b/u;
/** The single narrowed `/compact` row in Antigravity CLI's slash command list. */
const compactMenuRow = /^>\s+\/compact(?:\s|$)/u;

/** The plain closed input box's read-back for a typed command (no list open under the box). */
function agyPlainTypedRead(screen: string, command: string): "shows" | "settling" | "differs" {
  const draft = agyBoxDraft(screen);
  if (draft === null) return "differs";
  if (draft === command) return "shows";
  return command.startsWith(draft) ? "settling" : "differs";
}

/**
 * Antigravity CLI's input box with a command or model list open under it: upper and lower rules of the same length
 * framing the box, one or more non-blank list rows (blank rows passed over), the navigation hint row, and the mode
 * line at the last row's right end with "esc to cancel" (or blank when `allowBlankLeft` is true) at its left. Null
 * for anything else.
 */
function agyOpenListRead(
  screen: string,
  allowBlankLeft: boolean,
): { readonly draft: string; readonly menuRows: readonly string[] } | null {
  const rows = agyRows(screen);
  if (rows.length < 6) return null;
  const lastRow = rows[rows.length - 1]!;
  const lastParts = trimWhitespace(lastRow).split(/ {2,}/u);
  if (lastParts.length > 2) return null;
  const right = lastParts.at(-1)!;
  const left = lastParts.length === 1 ? "" : lastParts[0]!;
  if (!modeLine.test(right)) return null;
  if (!(left === "esc to cancel" || (allowBlankLeft && left === ""))) return null;
  if (left !== "" && lastRow.startsWith(" ")) return null;
  if (left === "" && right.startsWith("esc to cancel")) return null;
  if (!slashMenuHint.test(trimWhitespace(rows[rows.length - 2]!))) return null;
  let lower = rows.length - 3;
  while (lower >= 0 && !ruleRow.test(rows[lower]!)) lower -= 1;
  if (lower < 2) return null;
  const menuRows = rows
    .slice(lower + 1, rows.length - 2)
    .map(trimWhitespace)
    .filter((row) => row !== "");
  if (menuRows.length === 0) return null;
  let at = lower - 1;
  const more: string[] = [];
  while (at >= 0 && boxMore.test(rows[at]!)) {
    more.unshift(rows[at]!.slice(2));
    at -= 1;
  }
  if (at < 1 || !boxFirst.test(rows[at]!)) return null;
  const upperRule = rows[at - 1]!;
  if (!ruleRow.test(upperRule) || upperRule.length !== rows[lower]!.length) return null;
  const draft = [rows[at]!.replace(/^> ?/u, ""), ...more].join("\n");
  return { draft, menuRows };
}

/** True when a trimmed open-list row is marked with `>` and its last whitespace-separated word is exactly `id`. */
function agyModelMenuRowMatches(row: string, id: string): boolean {
  if (!/^>\s+/u.test(row)) return false;
  const words = row.slice(1).trim().split(/\s+/u);
  return words.length > 0 && words.at(-1) === id;
}

/**
 * Antigravity CLI's screen after a typed `/model <id>` (`command`), for its Return: "shows" when its plain closed
 * input box holds exactly the command, or when `/model <id>` keeps an open one-row list below the box whose single
 * non-blank row (blank rows passed over) is marked with `>` and ends with the exact id above the navigation hint and
 * the mode row (with "esc to cancel" or blank on the left); "settling" while the box is empty or holds a beginning of
 * the command (closed box or open list); "differs" for anything else.
 */
export function agyTypedRead(screen: string, command: string): "shows" | "settling" | "differs" {
  const plain = agyPlainTypedRead(screen, command);
  if (plain === "shows" || plain === "settling") return plain;
  const modelId = modelCommand.exec(command)?.[1] ?? null;
  if (modelId === null) return "differs";
  const open = agyOpenListRead(screen, true);
  if (open === null) return "differs";
  if (open.draft === command) {
    return open.menuRows.length === 1 && agyModelMenuRowMatches(open.menuRows[0]!, modelId) ? "shows" : "differs";
  }
  return command.startsWith(open.draft) ? "settling" : "differs";
}

/**
 * Antigravity CLI's screen after typing `/compact`, before its Return: typing `/compact` narrows the slash command list
 * under the box to one marked `> /compact ...` row above the navigation hint and `esc to cancel` on the last row,
 * passing over any blank rows between the box's lower rule and the navigation hint (such as the blank row Antigravity
 * CLI 1.5.20 draws above the hint). Returns "shows" when the plain box holds `/compact` (if the list closed) or when
 * the box holds `/compact` with only that single non-blank marked `/compact` row below it; "settling" while the box is
 * empty or holds a prefix of `/compact` (with or without the slash list open); "differs" for anything else.
 */
export function agyCompactTypedRead(screen: string): "shows" | "settling" | "differs" {
  const plain = agyPlainTypedRead(screen, "/compact");
  if (plain === "shows" || plain === "settling") return plain;
  const open = agyOpenListRead(screen, false);
  if (open === null) return "differs";
  if (open.draft === "/compact") {
    return open.menuRows.length === 1 && compactMenuRow.test(open.menuRows[0]!) ? "shows" : "differs";
  }
  return "/compact".startsWith(open.draft) ? "settling" : "differs";
}

/** Antigravity CLI's own refusal of a `--model` id it does not know (model-unknown-1.5.14.txt's first line). */
const unknownModel = /^error: invalid model selection \(--model "[^"\n]*" --effort "[^"\n]*"\): model \S+ is not recognized\b/iu;

/**
 * That refusal's line in a pane's text (an `agy --model <id>` that ended at once with exit 1), up to "is not
 * recognized"; null when the text holds none. Only that whole shape counts.
 */
export function agyUnknownModelLine(text: string): string | null {
  for (const raw of text.split(/\r?\n/u)) {
    const found = unknownModel.exec(raw.trim());
    if (found !== null) return found[0];
  }
  return null;
}

// MARK: - open views under the box and inline slash command results

/** Shown when an open view does not close after one Esc before a send. */
export const agyViewOpenText = "Antigravity CLI is showing a view. Press Esc in the terminal, then send again.";

/** Shown on the command chip row when a view opened by a command stays open after one Esc. */
export const agyViewStillOpenText = "View is still open in the terminal";

/** A view Antigravity CLI drew under its input box (such as `/context`), idle or while a turn runs. */
export interface AgyOpenView {
  readonly kind: "idle" | "running";
  readonly header: string;
  readonly rows: readonly string[];
  readonly text: string;
}

/**
 * What Antigravity CLI showed on its screen right after a slash command sent from Chat (in memory only); a Codex pane's
 * answer is `inline` (codex-command.ts) or `none`, never a view.
 */
export type AgyCommandAnswer =
  | { readonly kind: "view"; readonly text: string; readonly stillOpen: boolean }
  | { readonly kind: "inline"; readonly text: string }
  | { readonly kind: "none" };

/** The hint row right above the last row of an open view ends with `esc Close`. */
const viewCloseHint = /(?:^|[\s·])esc Close$/u;

/** Classifies the last row of an open view: "idle" (`? for shortcuts` or blank on the left), "running" (`esc to cancel` at column 0), or null. */
function viewModeKind(lastRow: string): "idle" | "running" | null {
  const trimmed = trimWhitespace(lastRow);
  const parts = trimmed.split(/ {2,}/u);
  if (parts.length > 2) return null;
  const right = parts.at(-1)!;
  const left = parts.length === 1 ? "" : parts[0]!;
  if (!modeLine.test(right)) return null;
  if (left === "esc to cancel") return lastRow.startsWith(" ") ? null : "running";
  if (!modeRowLeft.has(left)) return null;
  return !(left !== "" && lastRow.startsWith(" ")) ? "idle" : null;
}

/** True when the row just above the mode row is an open view's hint row ending in `esc Close`. */
export function agyViewHintRow(screen: string): boolean {
  const rows = agyRows(screen);
  if (rows.length < 2) return false;
  return viewModeKind(rows[rows.length - 1]!) !== null && viewCloseHint.test(trimWhitespace(rows[rows.length - 2]!));
}

/**
 * Antigravity CLI's open view under its input box (such as `/context`):
 * - the input box framed by equal-width upper and lower rules,
 * - directly under the lower rule, a row starting with `└ `,
 * - just above the last (mode) row, a hint row ending with `esc Close`.
 * Returns `{ kind: "idle", ... }` when idle, `{ kind: "running", ... }` when the last row starts with `esc to cancel`,
 * or null when either mark or the box frame is absent.
 */
export function readAgyView(screen: string): AgyOpenView | null {
  const rows = agyRows(screen);
  if (rows.length < 6) return null;
  const kind = viewModeKind(rows[rows.length - 1]!);
  if (kind === null) return null;
  if (!viewCloseHint.test(trimWhitespace(rows[rows.length - 2]!))) return null;
  for (let lower = rows.length - 4; lower >= 2; lower -= 1) {
    const lowerRule = rows[lower]!;
    if (!ruleRow.test(lowerRule)) continue;
    const cornerRow = rows[lower + 1]!;
    if (!cornerRow.startsWith("└ ")) continue;
    let at = lower - 1;
    while (at >= 0 && boxMore.test(rows[at]!)) at -= 1;
    if (at < 1 || !boxFirst.test(rows[at]!)) continue;
    const upperRule = rows[at - 1]!;
    if (!ruleRow.test(upperRule) || upperRule.length !== lowerRule.length) continue;
    const body = rows.slice(lower + 2, rows.length - 2);
    while (body.length > 0 && body[body.length - 1] === "") body.pop();
    return { kind, header: cornerRow.slice(2).trim(), rows: body, text: body.join("\n") };
  }
  return null;
}

/** Rows above Antigravity CLI's input box, or null when no closed idle box sits at the bottom. */
function rowsAboveInputBox(screen: string): string[] | null {
  if (readAgyView(screen) !== null || !agyInputClear(screen)) return null;
  const rows = agyRows(screen);
  let at = rows.length - 3;
  while (at >= 0 && boxMore.test(rows[at]!)) at -= 1;
  const upperRule = at - 1;
  return upperRule > 0 ? rows.slice(0, upperRule) : [];
}

/** Extracts `> <command>` + `⎿` blocks from `aboveRows`. */
function extractCommandResults(aboveRows: readonly string[], command: string): string[] {
  const trimmed = command.trim();
  const name = trimmed.split(/\s+/u)[0] ?? "";
  if (!name.startsWith("/") || aboveRows.length === 0) return [];
  const results: string[] = [];
  for (let i = 0; i < aboveRows.length; i += 1) {
    const head = trimWhitespace(aboveRows[i]!);
    if (head !== `> ${name}` && head !== `> ${trimmed}`) continue;
    if (i + 1 >= aboveRows.length) break;
    const match = /^(\s*)⎿([ \t]*)(.*)$/u.exec(aboveRows[i + 1]!);
    if (match === null) continue;
    const contentIndent = match[1]!.length + 1 + match[2]!.length;
    const lines: string[] = [match[3]!];
    let j = i + 2;
    while (j < aboveRows.length) {
      const next = aboveRows[j]!;
      if (next === "") break;
      const nextTrim = trimWhitespace(next);
      if (nextTrim.startsWith("┃") || nextTrim.startsWith("|") || nextTrim === "esc to dismiss") break;
      if (next.startsWith(">") || nextTrim.startsWith("> /") || next.startsWith("●") || ruleRow.test(next)) break;
      if (!/^\s+\S/u.test(next)) break;
      let stripped = next;
      let removed = 0;
      while (removed < contentIndent && stripped.startsWith(" ")) {
        stripped = stripped.slice(1);
        removed += 1;
      }
      lines.push(stripped);
      j += 1;
    }
    while (lines.length > 0 && lines[lines.length - 1] === "") lines.pop();
    const answer = lines.join("\n").trim();
    if (answer !== "") results.push(answer);
    i = j - 1;
  }
  return results;
}

/**
 * Inline command results above Antigravity CLI's input box for `command`: rows `> <command name>` (or the full
 * trimmed command) followed immediately by a row starting with `⎿` and any indented continuation rows below it.
 * Empty when a view is open or the box is not seen whole at the bottom.
 */
export function agyCommandResults(screen: string, command: string): string[] {
  const above = rowsAboveInputBox(screen);
  return above === null ? [] : extractCommandResults(above, command);
}

/** Finds the last start index where `needle` appears contiguously in `haystack`, or -1. */
function lastSubarrayIndex(haystack: readonly string[], needle: readonly string[]): number {
  if (needle.length === 0 || needle.length > haystack.length) return -1;
  for (let start = haystack.length - needle.length; start >= 0; start -= 1) {
    let match = true;
    for (let k = 0; k < needle.length; k += 1) {
      if (haystack[start + k] !== needle[k]) {
        match = false;
        break;
      }
    }
    if (match) return start;
  }
  return -1;
}

/**
 * The new inline `⎿` result for `command` on `afterScreen` that was not already on `beforeScreen`, or null.
 * Requires `beforeScreen` and compares only within the window `beforeScreen` covered so an older result revealed
 * only by a longer read is never treated as new.
 */
export function newAgyCommandResult(beforeScreen: string | null, afterScreen: string, command: string): string | null {
  if (beforeScreen === null) return null;
  const afterAbove = rowsAboveInputBox(afterScreen);
  if (afterAbove === null || afterAbove.length === 0) return null;
  const beforeRows = agyRows(beforeScreen);
  const afterRows = agyRows(afterScreen);
  const beforeAbove = rowsAboveInputBox(beforeScreen) ?? beforeRows;
  let scopedAfter = afterAbove;
  if (afterAbove.length > beforeAbove.length) {
    const overlap = lastSubarrayIndex(afterAbove, beforeAbove);
    if (overlap > 0) {
      scopedAfter = afterAbove.slice(overlap);
    } else if (beforeRows.length >= 40 && afterRows.length > beforeRows.length) {
      const revealed = afterRows.length - beforeRows.length;
      scopedAfter = revealed < afterAbove.length ? afterAbove.slice(revealed) : [];
    }
  }
  const before = extractCommandResults(beforeAbove, command);
  const after = extractCommandResults(scopedAfter, command);
  if (after.length === 0) return null;
  if (after.length > before.length) return after.at(-1)!;
  if (before.length > 0 && after.at(-1)! !== before.at(-1)!) return after.at(-1)!;
  return null;
}
