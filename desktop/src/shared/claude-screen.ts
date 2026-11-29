// What Chat reads off Claude Code's screen around an Esc and a send (Claude
// Code 2.1.319, driven with `herdr agent prompt` and `herdr agent send-keys`):
//
// - Esc after Claude took a message but before any answer drops the message
//   from the conversation and puts its text back in Claude's own box; text
//   left there joins the next `agent.prompt` with no separator ("queued alpha"
//   + "line one" arrived as "queued alphaline one").
// - Ctrl+U deletes one line of the box (cursor to the line's start); a single
//   Esc at idle does not clear it, two open the rewind menu.
// - Queued messages show "Press up to edit queued messages" under the working
//   line; Esc then runs them at once as one prompt.
//
// The box and its draft are approval-modes.ts's readClaudeModeScreen (with
// claude-box.ts's rules); the working line is the live row's
// (chat/live-screen.ts). The twin of Sources/HerdrKit/ClaudeScreenFacts.swift.

import { readClaudeModeScreen } from "./approval-modes";
import { claudeBoxRules } from "./claude-box";
import { isClaudeWorkingLine } from "./chat/live-screen";
import type { ChatTimeline } from "./chat/model";

/**
 * Claude Code's hint while messages wait in its queue. 2.1.319 draws it inside
 * the box itself (`❯ Press up to edit queued messages`): a box whose only line is exactly this hint
 * is empty, as approval-modes.ts reads Claude's dimmed `Try "…"` suggestion.
 */
export const queuedHint = "Press up to edit queued messages";

/**
 * Claude Code 2.1.322 draws this line under a message waiting in its queue, below the running
 * turn (with the box's hint above). Either one on screen says the queue holds something.
 */
export const queuedSendNow = "ctrl+enter to send now";

/**
 * Ctrl+U and Backspace as Herdr's agent.send_keys names them: "ctrl+u" clears the box line, "Backspace" deletes one
 * character; the tmux-style "C-u" is refused with `invalid_key`.
 */
export const clearLineKey = "ctrl+u";
export const backspaceKey = "Backspace";

/** How many rows above the box the working line may stand (queued messages and tips go between). */
const workingSpan = 16;

/** What one read of a Claude Code screen says. */
export interface ClaudeScreenFacts {
  /** The box's text ("" when empty); null when no box is at the bottom (a dialog, a menu, not Claude). */
  readonly draft: string | null;
  /** The working line shows above the box. */
  readonly working: boolean;
  /** Messages wait in Claude's queue. */
  readonly queued: boolean;
}

/**
 * The rows Claude Code draws in its box on `screen`, blank ones included (0: no box). The draft
 * leaves blank rows out (approval-modes.ts reads it so for every feature), but Claude Code draws a message's
 * blank line as a row of its own and Ctrl+U clears one drawn row, so the keys that empty the box count these
 * (one row short per blank line left the message's first row behind).
 */
export function claudeBoxRows(screen: string): number {
  const lines = screen.split("\n").map((line) => line.trim());
  const rules = claudeBoxRules(lines);
  if (rules === null || readClaudeModeScreen(screen) === null) return 0;
  return Math.max(1, rules.bottom - rules.top - 1);
}

export function readClaudeScreenFacts(screen: string): ClaudeScreenFacts {
  const lines = screen.split("\n").map((line) => line.replace(/\s+$/u, ""));
  const box = readClaudeModeScreen(screen);
  const rules = claudeBoxRules(lines.map((line) => line.trim()));
  const top = rules?.top ?? lines.length;
  let working = false;
  for (let index = top - 1; index >= Math.max(0, top - workingSpan); index -= 1) {
    if (isClaudeWorkingLine(lines[index]!)) {
      working = true;
      break;
    }
  }
  // The hint alone in the box is no typed text (approval-modes.ts is left as other features read it).
  const draft = box === null ? null : box.draft === queuedHint ? "" : box.draft;
  return { draft, working, queued: screen.includes(queuedHint) || screen.includes(queuedSendNow) };
}

// MARK: - Text in Claude Code's box, by how it is drawn
//
// A plain read cannot tell what a person typed into Claude Code's box from the CLI's own dim suggested prompt
// (2.1.319 draws `❯`, a no-break space, then ESC[2m and the suggestion, then ESC[0m). A read with the styles kept
// (`pane.read` with strip_ansi false) can: the suggestion is dim, typed text is not.

/** One drawn character of a styled row: the character, and whether it was dim or shown inverted (the caret). */
interface StyledCell {
  readonly char: string;
  readonly dim: boolean;
  readonly inverse: boolean;
}

/**
 * A styled read's rows, each character with the style it was drawn in; every escape sequence itself left out.
 * Dim carries across a row's end, as on the terminal: it ends only at SGR 22 or 0 or a full reset (ESC c), so a
 * dim suggestion wrapped onto the next row reads dim there too. Inverted (the caret) is read row by row.
 */
function styledRows(styled: string): StyledCell[][] {
  const rows: StyledCell[][] = [];
  let cells: StyledCell[] = [];
  let dim = false;
  let inverse = false;
  for (let index = 0; index < styled.length; ) {
    const char = styled[index]!;
    if (char === "\n") {
      // A CR right before the row's end is no character of it.
      if (cells.at(-1)?.char === "\r") cells.pop();
      rows.push(cells);
      cells = [];
      inverse = false;
      index += 1;
      continue;
    }
    if (char !== "\u001b") {
      const point = styled.codePointAt(index)!;
      const whole = String.fromCodePoint(point);
      cells.push({ char: whole, dim, inverse });
      index += whole.length;
      continue;
    }
    const kind = styled[index + 1];
    if (kind === "[") {
      // A CSI sequence: parameters, then one final byte in @ to ~.
      let end = index + 2;
      while (end < styled.length && !/[@-~]/u.test(styled[end]!)) end += 1;
      if (styled[end] === "m") {
        // Parameters part at `;`. One with `:` is a single code with its sub-parameters (38:2::r:g:b, 4:3):
        // its numbers after the first are never codes of their own.
        const params = styled.slice(index + 2, end).split(";");
        for (let at = 0; at < params.length; at += 1) {
          const param = params[at]!;
          const head = param.split(":")[0]!;
          const code = head === "" ? 0 : Number(head);
          if (code === 38 || code === 48 || code === 58) {
            // A colour: its own numbers (38;5;n, 38;2;r;g;b, and the same for 48 and 58) are not codes either.
            if (!param.includes(":")) {
              if (params[at + 1] === "5") at += 2;
              else if (params[at + 1] === "2") at += 4;
            }
          } else if (code === 0) {
            dim = false;
            inverse = false;
          } else if (code === 2) dim = true;
          else if (code === 22) dim = false;
          else if (code === 7) inverse = true;
          else if (code === 27) inverse = false;
        }
      }
      index = end + 1;
    } else if (kind === "]") {
      // An OSC sequence, to BEL or ESC backslash.
      let end = index + 2;
      while (end < styled.length && styled[end] !== "\u0007" && !(styled[end] === "\u001b" && styled[end + 1] === "\\")) end += 1;
      index = styled[end] === "\u0007" ? end + 1 : end + 2;
    } else {
      // ESC c, a full reset: every style ends.
      if (kind === "c") {
        dim = false;
        inverse = false;
      }
      index += 2;
    }
  }
  if (cells.at(-1)?.char === "\r") cells.pop();
  rows.push(cells);
  return rows;
}

/**
 * A styled read of a Claude Code screen says its box holds text drawn as typed: some character in the box, past
 * the prompt mark, that is neither blank, nor dim (the CLI's suggested prompt), nor only the inverted caret.
 * false: the box is empty or holds only dim text. null: not known (no escape sequence in the read at all, so the
 * styles were not kept, or no box at the bottom).
 */
export function typedInBox(styled: string): boolean | null {
  if (!styled.includes("\u001b")) return null;
  const rows = styledRows(styled);
  const plain = rows.map((cells) => cells.map((cell) => cell.char).join("").trim());
  const rules = claudeBoxRules(plain);
  if (rules === null || rules.bottom - rules.top < 2) return null;
  const box = rows.slice(rules.top + 1, rules.bottom);
  const first = box[0]!;
  const mark = first.findIndex((cell) => cell.char === "\u276F");
  if (mark < 0 || first.slice(0, mark).some((cell) => cell.char.trim() !== "")) return null;
  const shown = [first.slice(mark + 1), ...box.slice(1)].flat();
  return shown.some((cell) => cell.char.trim() !== "" && !cell.dim && !cell.inverse);
}

/** The box's text and a message as the same words: every whitespace aside (the box wraps lines where it likes). */
export function sameBoxText(draft: string, sent: string): boolean {
  const squeeze = (text: string): string => text.replace(/\s+/gu, "");
  const left = squeeze(draft);
  return left !== "" && left === squeeze(sent);
}

// A Chat send with pictures, the twin of Sources/HerdrKit/ClaudeScreenFacts.swift
// (imagePaths, held, chipsFirst, settled, chips, remnant). Claude Code takes in each picture whose path a
// prompt carries and draws its `[Image #N]` chip; a Return that lands
// meanwhile is lost and the message stays in its box.

/** The image kinds Claude Code takes in from a path in a prompt (ClaudeScreenFacts.imageExtensions). */
export const imageExtensions: ReadonlySet<string> = new Set(["png", "jpg", "jpeg", "gif", "webp"]);

/** Every whitespace aside (the box wraps lines where it likes). */
function squeezed(text: string): string {
  return text.replace(/\s+/gu, "");
}

/** The words of `text`, split at any whitespace. */
function words(text: string): string[] {
  return text.split(/\s+/u).filter((word) => word !== "");
}

/**
 * ClaudeScreenFacts.imagePaths: the image paths a message carries: each word that is an absolute path (or one
 * under `~/`) to one of `imageExtensions`, as the composer appends an upload's path after the text (joinedMessage).
 */
export function imagePaths(text: string): string[] {
  return words(text).filter((word) => {
    if (!word.startsWith("/") && !word.startsWith("~/")) return false;
    const dot = word.lastIndexOf(".");
    if (dot < 0) return false;
    const extension = word.slice(dot + 1);
    return !extension.includes("/") && imageExtensions.has(extension.toLowerCase());
  });
}

/**
 * ClaudeScreenFacts.Held: how Claude's box holds a message sent to it. `none`: not there (empty, or other
 * text); `mine`: the message and nothing else, each picture as its path or its chip; `within`: the message with
 * other text around it (your typing, which `agent.prompt` joins with no separator).
 */
export type Held = "none" | "mine" | "within";

/** Claude Code's chip for a picture it took in, every whitespace aside (`[Image#18]`). */
const chipPattern = "\\[Image#[0-9]+\\]";

/** The in-place match (ClaudeScreenFacts.heldInPlace): each chip where its path was. */
function heldInPlace(draft: string, sent: string): Held {
  return heldInPlaceCounted(draft, sent).held;
}

/**
 * `heldInPlace` and the comparisons it made (ClaudeScreenFacts.heldInPlaceCounted), which tests count. A message
 * with no picture is its words joined, found in the box as they are (`findText`, as long as the box and the message
 * together); one with pictures is walked, each path as itself or a chip.
 */
export function heldInPlaceCounted(draft: string, sent: string): { held: Held; compared: number } {
  const paths = new Set(imagePaths(sent));
  const parts = words(sent);
  const text = squeezed(draft);
  if (parts.length === 0 || text === "") return { held: "none", compared: 0 };
  if (paths.size === 0) {
    const wanted = parts.join("");
    const found = findText(text, wanted);
    return { held: found.at < 0 ? "none" : wanted.length === text.length ? "mine" : "within", compared: found.compared };
  }
  const box = codePoints(text);
  const steps = new Steps();
  for (const word of parts) {
    if (paths.has(word)) steps.either(() => steps.word(word, false), () => steps.chip(false));
    else steps.word(word, false);
  }
  steps.done();
  if (lastEnd(steps.walk(box, 0)) === box.length) return { held: "mine", compared: steps.compared };
  // Ours with more around it: it starts no later than where its shortest drawing (each path as the shortest chip,
  // `[Image#0]`, where that is shorter) still fits.
  const shortest = parts.reduce((sum, word) => sum + Math.min([...word].length, paths.has(word) ? shortestChip : Infinity), 0);
  if (shortest > box.length) return { held: "none", compared: steps.compared };
  const within = steps.walk(box, 0, box.length - shortest).length > 0;
  return { held: within ? "within" : "none", compared: steps.compared };
}

/**
 * Where `text` first holds `wanted`, code unit for code unit as the expression it replaces read them (-1: nowhere), and
 * the comparisons made: at most twice the two lengths together, however alike the two are, as each comparison either
 * moves on in `text` or falls back along the part of `wanted` it had matched.
 */
function findText(text: string, wanted: string): { at: number; compared: number } {
  const size = wanted.length;
  if (size > text.length) return { at: -1, compared: 0 };
  if (size === 0) return { at: 0, compared: 0 };
  const units = new Uint16Array(size);
  for (let i = 0; i < size; i += 1) units[i] = wanted.charCodeAt(i);
  // back[i]: the length of the longest part of wanted's first i + 1 units that both starts and ends them, shorter than them.
  const back = new Int32Array(size);
  let compared = 0;
  for (let i = 1, k = 0; i < size; i += 1) {
    const unit = units[i]!;
    compared += 1;
    while (k > 0 && unit !== units[k]) {
      k = back[k - 1]!;
      compared += 1;
    }
    if (unit === units[k]) k += 1;
    back[i] = k;
  }
  for (let i = 0, k = 0; i < text.length; i += 1) {
    const unit = text.charCodeAt(i);
    compared += 1;
    while (k > 0 && unit !== units[k]) {
      k = back[k - 1]!;
      compared += 1;
    }
    if (unit === units[k]) k += 1;
    if (k === size) return { at: i + 1 - k, compared };
  }
  return { at: -1, compared };
}

/** `[Image#0]`, the shortest chip whitespace aside. */
const shortestChip = 9;

/**
 * A picture `box` shows at `at` (whitespace aside): Claude Code's chip, else the first of `paths` (sorted) there; its
 * end and which path it is (null: a chip). Null when none starts there.
 */
function squeezedPicture(box: string, at: number, paths: readonly string[]): { readonly end: number; readonly path: string | null } | null {
  const chip = squeezedChipEnd(box, at);
  if (chip !== null) return { end: chip, path: null };
  const path = paths.find((one) => box.startsWith(one, at));
  return path === undefined ? null : { end: at + path.length, path };
}

/** The end of Claude Code's chip `[Image#18]` standing at `at` in a box with its whitespace aside, or null. */
function squeezedChipEnd(box: string, at: number): number | null {
  if (!box.startsWith("[Image#", at)) return null;
  let here = at + "[Image#".length;
  const digits = here;
  while (here < box.length && box.charCodeAt(here) >= 48 && box.charCodeAt(here) <= 57) here += 1;
  return here > digits && box[here] === "]" ? here + 1 : null;
}

/** The pictures in `part`, read from its start: chips, and our paths by how often each shows. */
function pictures(part: string, paths: readonly string[]): { chips: number; paths: Map<string, number> } {
  let chips = 0;
  const found = new Map<string, number>();
  for (let at = 0; at < part.length; ) {
    const picture = squeezedPicture(part, at, paths);
    if (picture === null) {
      at += 1;
      continue;
    }
    if (picture.path === null) chips += 1;
    else found.set(picture.path, (found.get(picture.path) ?? 0) + 1);
    at = picture.end;
  }
  return { chips, paths: found };
}

const total = (counts: ReadonlyMap<string, number>): number => [...counts.values()].reduce((sum, count) => sum + count, 0);

/** The message's text with its image paths taken out, every whitespace aside. */
function caption(sent: string, paths: readonly string[]): string {
  const ours = new Set(paths);
  return words(sent)
    .filter((word) => !ours.has(word))
    .join("");
}

/**
 * `draft` against `sent` as Claude Code lays out a message whose pictures it takes in
 * (ClaudeScreenFacts.chipsFirst). A box with three pictures: `[Image #18] [Image #19] [Image #20]found this
 * on X` for "found this on X <path> <path> <path>": each picture first, as its chip or (not in yet) its path,
 * then the text with the paths taken out, no separator; a path still going in may stand after the text. Every
 * whitespace aside. `mine`: one picture of ours per path (chip or path) and the text, nothing else. `within`: the
 * text with at least that many pictures and more around it (your typing joined, a picture of yours).
 * The box is split where the most pictures stand before the text (a chip tried before a path, the paths sorted),
 * and the pictures on each side are then counted.
 */
function chipsFirst(draft: string, sent: string, paths: readonly string[]): Held {
  const box = squeezed(draft);
  if (box === "") return "none";
  const text = caption(sent, paths);
  const sorted = [...new Set(paths)].sort();
  const wanted = new Map<string, number>();
  for (const path of paths) wanted.set(path, (wanted.get(path) ?? 0) + 1);
  // Every picture that starts at a place: a chip first, then each of our paths in order.
  const starting = (at: number): number[] => {
    const ends: number[] = [];
    const chip = squeezedChipEnd(box, at);
    if (chip !== null) ends.push(chip);
    for (const path of sorted) if (box.startsWith(path, at)) ends.push(at + path.length);
    return ends;
  };
  // From the end back: `rest[at]`, only pictures from `at` to the end; `split[at]`, where the text stands after the
  // most pictures from `at` on (-1: nowhere).
  const rest = Array.from({ length: box.length + 1 }, () => false);
  const split = Array.from({ length: box.length + 1 }, () => -1);
  rest[box.length] = true;
  for (let at = box.length; at >= 0; at -= 1) {
    const ends = at < box.length ? starting(at) : [];
    if (at < box.length) rest[at] = ends.some((end) => rest[end]!);
    const deeper = ends.map((end) => split[end]!).find((found) => found >= 0);
    if (deeper !== undefined) split[at] = deeper;
    else if (box.startsWith(text, at) && rest[at + text.length] === true) split[at] = at;
  }
  const at = split[0]!;
  if (at >= 0) {
    const before = pictures(box.slice(0, at), sorted);
    const after = pictures(box.slice(at + text.length), sorted);
    const found = new Map(before.paths);
    for (const [path, count] of after.paths) found.set(path, (found.get(path) ?? 0) + count);
    if (before.chips + after.chips + total(found) === paths.length && [...found].every(([path, count]) => (wanted.get(path) ?? 0) >= count)) {
      return "mine";
    }
  }
  const all = pictures(box, sorted);
  if (all.chips + total(all.paths) >= paths.length && (text === "" || box.includes(text))) return "within";
  return "none";
}

/**
 * The box's text against `sent` (ClaudeScreenFacts.held), every whitespace
 * aside, each image path in `sent` matching itself or `[Image #N]`, in place or in Claude Code's own layout
 * (`chipsFirst`). Ours alone in either layout is `mine`; else ours with more around it in either is `within`.
 * `unsettled`: `sent` is a send of Chat's whose bubble the transcript has not settled, so Claude Code's placeholder
 * for pasted text may stand for runs of it (`heldPasted`); only then is such a box `mine`. Anything else is as the
 * words alone say.
 */
export function held(draft: string, sent: string, unsettled = false): Held {
  if (unsettled && heldPasted(draft, sent)) return "mine";
  return heldWords(draft, sent);
}

/** `held` by the words and pictures alone (no placeholder for pasted text stands for any of them). */
function heldWords(draft: string, sent: string): Held {
  const inPlace = heldInPlace(draft, sent);
  if (inPlace === "mine") return inPlace;
  const paths = imagePaths(sent);
  if (paths.length === 0) return inPlace;
  const laidOut = chipsFirst(draft, sent, paths);
  if (laidOut === "mine") return laidOut;
  return inPlace === "within" || laidOut === "within" ? "within" : "none";
}

/**
 * The box holds `sent`, a message Chat sent, and nothing else (ClaudeScreenFacts.isOwn): its words, each image
 * path as itself or Claude Code's chip, in place or chips first (`held` is `mine`). For a message with no image
 * path this is `sameBoxText`. Our own message in Claude's box (the clear before a send, its retry, the take-back
 * after an Esc) matches by this alone: text around it (`within`, your typing) or other text is never ours.
 * `unsettled`: as for `held` (a placeholder for pasted text stands for runs of an unsettled send only).
 */
export function isOwn(draft: string, sent: string, unsettled = false): boolean {
  return held(draft, sent, unsettled) === "mine";
}

/** The `[Image #N]` chips (ClaudeScreenFacts.chips) in `draft`, every whitespace aside (`[Image#18]`). */
export function boxChips(draft: string): string[] {
  return [...squeezed(draft).matchAll(new RegExp(chipPattern, "g"))].map((match) => match[0]);
}

/**
 * Claude's box as read right before a prompt's write (ClaudeBoxSteps.BoxBefore): its chips
 * and whether its queued-message hint showed. After the write only chips not here stand for the prompt's
 * pictures, and only a hint not here is the prompt's.
 */
export interface BoxBefore {
  readonly chips: ReadonlySet<string>;
  readonly queued: boolean;
}

/**
 * The box shows `sent` alone (ClaudeScreenFacts.settled(_:sent:before:); `held` is `mine`)
 * with every picture in (one chip per image path, none of its paths left), and every chip new since `before`
 * (none in the box before the write). Claude Code numbers each picture it takes in afresh, so an earlier
 * message's chips (the same caption, as many pictures) never stand for this prompt's. Only then may the
 * corrective Return go: one before the last chip is drawn is lost as Herdr's own was. `unsettled`: as for `held`.
 */
export function settled(draft: string, sent: string, before: BoxBefore, unsettled = false): boolean {
  if (held(draft, sent, unsettled) !== "mine") return false;
  const paths = imagePaths(sent);
  const box = squeezed(draft);
  if (paths.some((path) => box.includes(path))) return false;
  const chips = boxChips(draft);
  if (chips.length !== paths.length) return false;
  return chips.filter((chip) => !before.chips.has(chip)).length === paths.length;
}

/**
 * `draft` holds a piece of a message with pictures or of `sent` (ClaudeScreenFacts.remnant):
 * a chip, one of `sent`'s image paths, or `sent`'s text (its words, the paths taken out), every whitespace
 * aside. With `held` `none` (a picture missing, the caption changed, more text around): neither ours nor gone,
 * and never proof that ours went.
 */
export function remnant(draft: string, sent: string): boolean {
  const box = squeezed(draft);
  if (box === "") return false;
  if (new RegExp(chipPattern).test(box)) return true;
  const paths = imagePaths(sent);
  if (paths.some((path) => box.includes(path))) return true;
  const text = caption(sent, paths);
  return text !== "" && box.includes(text);
}

/**
 * The rows to clear for a box holding `draft`: the rows the read counted (`drawn`, blank rows
 * included: claudeBoxRows), never fewer than the draft's own rows.
 */
function clearRows(draft: string, drawn: number | undefined): number {
  return Math.max(1, draft.split("\n").length, drawn ?? 0);
}

/**
 * The keys that empty a box holding `draft` over `rows` drawn rows (blank ones included; the draft's
 * own rows when not given): per row, Ctrl+U then Backspace (the cursor stands at the end).
 */
export function boxClearKeys(draft: string, rows?: number): string[] {
  const count = clearRows(draft, rows);
  const keys: string[] = [];
  for (let row = 0; row < count; row += 1) keys.push(clearLineKey, backspaceKey);
  return keys;
}

/**
 * The keys that empty Claude's input row after Up pulled the queue into it (the cursor at its
 * end): Ctrl+U, and for each row above it Backspace (to the end of that row) and Ctrl+U again. One row is just
 * Ctrl+U (on 2.1.322: Up, then ctrl+u, and the turn runs on with nothing sent). `rows`: the drawn rows, blank
 * ones included (claudeBoxRows).
 */
export function pullClearKeys(draft: string, rows?: number): string[] {
  const count = clearRows(draft, rows);
  const keys = [clearLineKey];
  for (let row = 1; row < count; row += 1) keys.push(backspaceKey, clearLineKey);
  return keys;
}

/**
 * The width of Claude's box on `screen`, its bottom rule's length in
 * characters; null when no box is at the bottom. A row of the box that wraps is about this wide.
 */
export function claudeBoxWidth(screen: string): number | null {
  const lines = screen.split("\n").map((line) => line.trim());
  const rules = claudeBoxRules(lines);
  return rules === null ? null : [...lines[rules.bottom]!].length;
}

/** The box's own columns before its text: the prompt mark and a space (`❯ `), or the two spaces of a row under it. */
const boxIndent = 2;
/** How much shorter than the box a row may be and still be one Claude Code wrapped (its own margin). */
export const wrapSlack = 6;
/** A row break where the next row's first word would not fit after the row: a wrap at a space, or a newline. */
const wordWrap = "\u0001";
/** A row break after a full row: a wrap inside a word, at a space, or a newline. */
const fullWrap = "\u0002";

/**
 * `draft` (the box's rows, joined by newlines, as ClaudeScreenFacts reads them) with
 * each row break marked by what the screen can show it to be: after a full row any wrap (fullWrap); after a row too
 * short for that but where the next row's first word would not have fit, a wrap at a space (wordWrap); else a
 * newline only. Width not known: every break is a newline (a wrapped message then reads as not ours, and is left).
 */
function shownRows(draft: string, width: number | null): string {
  const rows = draft.split("\n");
  const limit = width === null ? null : width - boxIndent - wrapSlack;
  let shown = rows[0] ?? "";
  for (let index = 1; index < rows.length; index += 1) {
    const before = [...rows[index - 1]!].length;
    const next = [...(rows[index]!.split(/\s+/u)[0] ?? "")].length;
    const mark = limit === null ? "\n" : before >= limit ? fullWrap : before + 1 + next > limit ? wordWrap : "\n";
    shown += mark + rows[index]!;
  }
  return shown;
}

// MARK: - a message as steps the box is walked through
//
// Every match of a message against Claude's box walks the box's code points through steps made from the message,
// keeping every way the steps may stand so far, one code point at a time. No expression is built from the message:
// a message of any length is read in time that grows with the box and the message, and nothing runs out of stack.

/** A step that takes the code point in its argument. */
const takeChar = 0;
/** A place a wrap inside a word may stand (after a full row only): a `fullWrap`, or nothing. */
const wrapInWord = 1;
/** Between two words of a row: spaces, or a wrap at a space. */
const gapStep = 2;
/** A `gapStep`, or nothing. */
const gapOrNone = 3;
/** A newline of your message: a row break the screen shows (a soft one may be a newline too). */
const breakStep = 4;
/** One digit or more. */
const digitsStep = 5;
/** Any spaces, row breaks and wraps, or nothing. */
const looseStep = 6;
/** Goes on both with the next step and with the step in its argument, taking nothing. */
const eitherStep = 7;
/** Goes on with the step in its argument, taking nothing. */
const jumpStep = 8;
/** The steps are done. */
const doneStep = 9;

const space = 0x20;
const newline = 0x0a;
const wordWrapPoint = 0x01;
const fullWrapPoint = 0x02;

/** `text`'s code points. */
function codePoints(text: string): number[] {
  return Array.from(text, (char) => char.codePointAt(0)!);
}

/** The last place in `ends` (they come in order), or -1. */
function lastEnd(ends: readonly number[]): number {
  return ends.length === 0 ? -1 : ends[ends.length - 1]!;
}

/** Steps made from a message: each a kind and its argument. A walk keeps its own marks, so one walk runs at a time. */
class Steps {
  readonly kinds: number[] = [];
  readonly args: number[] = [];
  /** The ways the walks looked at, one per place each stood (what `heldInPlaceCounted` gives tests). */
  compared = 0;
  private seen: Int32Array | null = null;
  private mark = 0;

  add(kind: number, arg = 0): number {
    this.kinds.push(kind);
    this.args.push(arg);
    return this.kinds.length - 1;
  }

  /** `text` code point for code point (Claude Code's own words, such as `[Image`). */
  fixed(text: string): void {
    for (const char of text) this.add(takeChar, char.codePointAt(0)!);
  }

  /** A word of yours: its code points, with `spaced` a wrap allowed after each (as the screen shows it). */
  word(word: string, spaced: boolean): void {
    for (const char of word) {
      this.add(takeChar, char.codePointAt(0)!);
      if (spaced) this.add(wrapInWord);
    }
  }

  /** Claude Code's chip for a picture (`[Image #18]`): with `spaced` its space spaces or a wrap, else none. */
  chip(spaced: boolean): void {
    this.fixed("[Image");
    if (spaced) this.add(gapStep);
    this.fixed("#");
    this.add(digitsStep);
    this.fixed("]");
  }

  /** One way or the other. */
  either(first: () => void, second: () => void): void {
    const split = this.add(eitherStep);
    first();
    const jump = this.add(jumpStep);
    this.args[split] = this.kinds.length;
    second();
    this.args[jump] = this.kinds.length;
  }

  done(): this {
    this.add(doneStep);
    return this;
  }

  /**
   * Walks `box` from `from`: every place where the steps may be done, in order. `lastStart` (at `from` or later): they
   * may also start at any place up to it, and the walk stops at the first place they are done. A way is a step and,
   * for a step that repeats, whether it took one already; ways are kept once each.
   */
  walk(box: readonly number[], from: number, lastStart = -1): number[] {
    const anywhere = lastStart >= from;
    const { kinds, args } = this;
    if (this.seen === null) this.seen = new Int32Array(kinds.length * 2);
    const seen = this.seen;
    const pending: number[] = [];
    let done = false;
    const enter = (way: number, into: number[]): void => {
      pending.push(way);
      while (pending.length > 0) {
        const now = pending.pop()!;
        if (seen[now] === this.mark) continue;
        seen[now] = this.mark;
        into.push(now);
        const step = now >> 1;
        const kind = kinds[step]!;
        const again = (now & 1) === 1;
        if (kind === doneStep) done = true;
        else if (kind === eitherStep) pending.push((step + 1) << 1, args[step]! << 1);
        else if (kind === jumpStep) pending.push(args[step]! << 1);
        else if (kind === wrapInWord || kind === looseStep || (kind === gapOrNone && !again) || (again && (kind === gapStep || kind === gapOrNone || kind === digitsStep))) {
          pending.push((step + 1) << 1);
        }
      }
    };
    const ends: number[] = [];
    let now: number[] = [];
    let next: number[] = [];
    this.mark += 1;
    enter(0, now);
    if (done) {
      ends.push(from);
      if (anywhere) return ends;
    }
    for (let at = from; at < box.length && (now.length > 0 || at < lastStart); at += 1) {
      const char = box[at]!;
      this.mark += 1;
      done = false;
      next.length = 0;
      this.compared += now.length;
      for (const way of now) {
        const step = way >> 1;
        const kind = kinds[step]!;
        if (kind === takeChar) {
          if (char === args[step]) enter((step + 1) << 1, next);
        } else if (kind === wrapInWord) {
          if (char === fullWrapPoint) enter((step + 1) << 1, next);
        } else if (kind === gapStep || kind === gapOrNone) {
          if (char === space) enter((step << 1) | 1, next);
          else if ((way & 1) === 0 && (char === wordWrapPoint || char === fullWrapPoint)) enter((step + 1) << 1, next);
        } else if (kind === breakStep) {
          if (char === newline || char === wordWrapPoint || char === fullWrapPoint) enter((step + 1) << 1, next);
        } else if (kind === digitsStep) {
          if (char >= 0x30 && char <= 0x39) enter((step << 1) | 1, next);
        } else if (kind === looseStep) {
          if (char === space || char === newline || char === wordWrapPoint || char === fullWrapPoint) enter(step << 1, next);
        }
      }
      if (at + 1 <= lastStart) enter(0, next);
      [now, next] = [next, now];
      if (done) {
        ends.push(at + 1);
        if (anywhere) return ends;
      }
    }
    return ends;
  }
}

/** A logical line's words: whitespace only between them (the box trims each row). */
const lineWords = (line: string): string[] => line.split(/[^\S\n]+/u).filter((word) => word !== "");

/** Your message's lines as the box shows them: each trimmed, blank ones gone (the box shows no blank row). */
const messageLines = (text: string): string[][] =>
  text
    .split("\n")
    .map(lineWords)
    .filter((words) => words.length > 0);

/** `lines` as the screen shows them: words a gap apart, lines a row break apart, each of `paths` also as its chip. */
function lineSteps(steps: Steps, lines: readonly (readonly string[])[], paths: ReadonlySet<string>): void {
  lines.forEach((words, line) => {
    if (line > 0) steps.add(breakStep);
    words.forEach((word, index) => {
      if (index > 0) steps.add(gapStep);
      if (paths.has(word)) steps.either(() => steps.word(word, true), () => steps.chip(true));
      else steps.word(word, true);
    });
  });
}

/** A message's lines with its image paths taken out, blank ones gone. */
function captionLines(text: string, paths: ReadonlySet<string>): string[][] {
  return messageLines(text)
    .map((words) => words.filter((word) => !paths.has(word)))
    .filter((words) => words.length > 0);
}

/**
 * One message of yours as Claude's box may show it, exactly: its words with their
 * boundaries (a space between two words is spaces or a wrap; no space inside a word, only a wrap), its newlines as
 * row breaks, and each image path as itself or Claude Code's chip in its place; or, for a message with pictures,
 * one chip per picture first (each followed by spaces, a wrap, or nothing) and then its text (Claude Code's own layout).
 */
function messageSteps(steps: Steps, text: string): void {
  const all = imagePaths(text);
  const paths = new Set(all);
  const lines = messageLines(text);
  if (paths.size === 0) {
    lineSteps(steps, lines, paths);
    return;
  }
  steps.either(
    () => lineSteps(steps, lines, paths),
    () => {
      for (let picture = 0; picture < all.length; picture += 1) {
        steps.chip(true);
        steps.add(gapOrNone);
      }
      lineSteps(steps, captionLines(text, paths), new Set());
    },
  );
}

/**
 * Claude's box shows exactly `texts` (your messages, oldest first, joined by newlines as
 * Claude Code joins its queue) and nothing else. Unlike `isOwn`, a word boundary inside a row counts: `a bc` is not
 * `abc`. Only a row break the screen shows can stand for a wrap (`shownRows`, by the box's `width`).
 * `unsettled`: the texts are sends of Chat's the transcript has not settled, so Claude Code's placeholder for pasted
 * text may stand for runs of them, joined as Claude Code joins its queue (`shownPasted`, word boundaries kept); that is
 * tried first.
 */
export function showsExactly(draft: string, texts: readonly string[], width: number | null, unsettled = false): boolean {
  if (draft.trim() === "" || texts.length === 0) return false;
  if (unsettled && shownPasted(draft, texts.join("\n"), width)) return true;
  const steps = new Steps();
  texts.forEach((text, index) => {
    if (index > 0) steps.add(breakStep);
    messageSteps(steps, text);
  });
  const box = codePoints(shownRows(draft, width));
  return lastEnd(steps.done().walk(box, 0)) === box.length;
}

/**
 * A message with pictures as Claude Code draws it while a picture is
 * still going in (as recorded: `[Image #11] [Image #12]<caption><path>`): some of its pictures first, each as
 * its chip or its path (spaces, a wrap, or nothing after each), then the caption word for word (its word boundaries
 * kept, as `showsExactly` keeps them), then the rest as its paths still going in, at least one, each after spaces, a
 * wrap, or nothing. One picture per path in all, and each raw path drawn no more times than `text` holds it: Chat's
 * `abc /a.png /b.png` is never Terminal's `abc /a.png /a.png` (a path repeated past its count, another missing).
 * Raw paths drawn with nothing between them may be read more than one way (`/a.png~/b.png` is one path, or two):
 * the box is ours only when every whole reading draws the same paths, and then only if they are within the
 * message's own. Where two readings draw different paths, the box is not read as ours.
 */
function showsGoingIn(box: readonly number[], text: string): boolean {
  const all = imagePaths(text);
  if (all.length === 0) return false;
  const distinct = [...new Set(all)];
  const allowed = distinct.map((path) => all.filter((one) => one === path).length);
  const caption = new Steps();
  lineSteps(caption, captionLines(text, new Set(all)), new Set());
  caption.done();
  const chip = new Steps();
  chip.chip(true);
  chip.done();
  const raw = distinct.map((path) => {
    const steps = new Steps();
    steps.word(path, true);
    return steps.done();
  });
  const gap = new Steps();
  gap.add(gapOrNone);
  gap.done();
  // Where readings stand, each with how many times it drew each of our paths raw: two different drawings at most are
  // kept for a place, as two are enough to know the box reads two ways from there.
  type Ways = Map<number, (readonly number[])[]>;
  const same = (one: readonly number[], other: readonly number[]): boolean => one.every((count, index) => count === other[index]);
  const add = (drawings: (readonly number[])[], drawn: readonly number[]): void => {
    if (drawings.length < 2 && !drawings.some((known) => same(known, drawn))) drawings.push(drawn);
  };
  const keep = (ways: Ways, at: number, drawn: readonly number[]): void => {
    const known = ways.get(at);
    if (known === undefined) ways.set(at, [drawn]);
    else add(known, drawn);
  };
  const plus = (drawn: readonly number[], index: number): readonly number[] =>
    index < 0 ? drawn : drawn.map((count, at) => (at === index ? count + 1 : count));
  // The drawings of the whole readings found (two different ones at most).
  const whole: (readonly number[])[] = [];
  // `count` paths still going in from `from`, each after spaces, a wrap or nothing, ending at the box's end.
  const goingIn = (from: Ways, count: number): void => {
    let ways = from;
    for (let left = 0; left < count && ways.size > 0; left += 1) {
      const next: Ways = new Map();
      for (const [at, drawings] of ways) {
        for (const start of gap.walk(box, at)) {
          raw.forEach((steps, index) => {
            for (const end of steps.walk(box, start)) for (const drawn of drawings) keep(next, end, plus(drawn, index));
          });
        }
      }
      ways = next;
    }
    for (const drawn of ways.get(box.length) ?? []) add(whole, drawn);
  };
  let ways: Ways = new Map([[0, [distinct.map(() => 0)]]]);
  for (let first = 0; first < all.length && ways.size > 0; first += 1) {
    const captioned: Ways = new Map();
    for (const [at, drawings] of ways) for (const end of caption.walk(box, at)) for (const drawn of drawings) keep(captioned, end, drawn);
    goingIn(captioned, all.length - first);
    if (whole.length > 1) return false;
    const next: Ways = new Map();
    for (const [at, drawings] of ways) {
      [chip, ...raw].forEach((steps, place) => {
        for (const end of steps.walk(box, at)) {
          for (const after of gap.walk(box, end)) for (const drawn of drawings) keep(next, after, plus(drawn, place - 1));
        }
      });
    }
    ways = next;
  }
  return whole.length === 1 && whole[0]!.every((count, index) => count <= allowed[index]!);
}

/**
 * Claude's box holds exactly `text`, one message Chat sent, as a Send's cleanup may clear
 * it: `showsExactly` (word boundaries kept, each picture as its path or chip in place, or chips first), or a message
 * with pictures while one is still going in (`showsGoingIn`). Unlike `isOwn`, the caption's spaces count: Terminal's
 * `a bc [Image #18]` is never Chat's `abc` with a picture. Each raw path is counted
 * against its own allowance, never one path standing for another. `unsettled`: as for
 * `showsExactly` (a placeholder for pasted text stands for runs of an unsettled send only).
 */
export function showsOwnSend(draft: string, text: string, width: number | null, unsettled = false): boolean {
  if (showsExactly(draft, [text], width, unsettled)) return true;
  if (draft.trim() === "") return false;
  return showsGoingIn(codePoints(shownRows(draft, width)), text);
}

// MARK: - Claude Code's placeholder for pasted text
//
// Claude Code collapses a paste of many lines in its box into one placeholder: Chat's message of seven lines (four
// short paragraphs, an empty line between each), sent to Claude Code 2.1.330 and put back by an Esc, showed as
// `❯ [Pasted text #22 +7 lines]` and nothing else. The placeholder holds none of the words, so the box is read with it
// standing for a run of the message's own words (ClaudeScreenFacts.swift, the same rule). Only for a send of Chat's
// the transcript has not settled (`unsettled`), or, at the read after an Esc, the pane's last send settled into a
// message nothing answered yet (`unansweredMessage`): a paste of yours of as many lines is never ours.

/**
 * The most texts of its unsettled bubbles the page sends with an Esc's read or a Send (the newest); main refuses
 * more.
 */
export const maxUnsettledTexts = 64;

/** The texts of a pane's bubbles the transcript has not settled, oldest first, as the page sends them: the newest few. */
export function unsettledTexts(bubbles: readonly { readonly text: string }[]): string[] {
  return bubbles.map((bubble) => bubble.text).slice(-maxUnsettledTexts);
}

/**
 * Nothing answered your message `id` in `timeline`: it is there, and after it come only interrupt notices (the line
 * Claude Code writes after an Esc, which the parser turns into one). Anything else after it is an answer or a newer
 * prompt: the agent's text, a tool use, a progress update, subagents, a message from another session, a compaction,
 * another message of yours. Claude Code puts a message back in its box on an Esc before any answer; the read after
 * that Esc may then find it as the placeholder for pasted text (pending.ts `afterEscTexts`). Never with newer rows
 * waiting outside the timeline (`newerWaiting`): an answer may be among them.
 */
export function unansweredMessage(timeline: ChatTimeline, id: string): boolean {
  if (timeline.newerWaiting) return false;
  let seen = false;
  for (const turn of timeline.turns) {
    for (const item of turn.items) {
      if (!seen) {
        seen = item.type === "user" && item.value.id === id;
        continue;
      }
      if (item.type !== "notice" || item.value.kind !== "interrupted") return false;
    }
  }
  return seen;
}

/**
 * Claude Code's placeholder for pasted text, `[Pasted text #N +M lines]` (or `+M line`), every whitespace aside: its
 * line count M is group 1. The form with no count (`[Pasted text #N]`, one long line) is not read.
 */
const pastedChip = /\[Pastedtext#[0-9]+\+([0-9]+)line(?:s)?\]/u;

/** What may stand inside a placeholder the box wrapped, and next to one: a space, a newline or a wrap. */
const isLoose = (char: number): boolean => char === space || char === newline || char === wordWrapPoint || char === fullWrapPoint;

/** The place after any spaces, newlines and wraps from `at` (none taken unless `spaced`). */
function pastLoose(box: readonly number[], at: number, spaced: boolean): number {
  let here = at;
  if (spaced) while (here < box.length && isLoose(box[here]!)) here += 1;
  return here;
}

/**
 * Claude Code's placeholder for pasted text standing at `at` in `box` (`lead`: after any spaces, newlines and wraps):
 * its end and its line count, or null. `spaced`: the box's rows as the screen shows them, so the placeholder may wrap
 * anywhere (spaces, newlines and wraps between any two of its characters); else every whitespace aside.
 */
function pastedAt(box: readonly number[], at: number, spaced: boolean, lead: boolean): { readonly end: number; readonly count: number } | null {
  let here = lead ? pastLoose(box, at, spaced) : at;
  // Each of `text`'s characters in turn, any separation before each.
  const take = (text: string): boolean => {
    for (const char of text) {
      here = pastLoose(box, here, spaced);
      if (box[here] !== char.codePointAt(0)) return false;
      here += 1;
    }
    return true;
  };
  const isDigit = (place: number): boolean => place < box.length && box[place]! >= 0x30 && box[place]! <= 0x39;
  // One digit or more, spaces, newlines and wraps allowed between them: their value.
  const digits = (): number | null => {
    here = pastLoose(box, here, spaced);
    if (!isDigit(here)) return null;
    let value = 0;
    for (;;) {
      value = value * 10 + (box[here]! - 0x30);
      here += 1;
      const next = pastLoose(box, here, spaced);
      if (!isDigit(next)) return value;
      here = next;
    }
  };
  if (box[here] !== 0x5b) return null;
  here += 1;
  if (!take("Pastedtext#") || digits() === null || !take("+")) return null;
  const count = digits();
  if (count === null || !take("line")) return null;
  const plural = pastLoose(box, here, spaced);
  if (box[plural] === 0x73) here = plural + 1;
  if (!take("]")) return null;
  return { end: here, count };
}

/**
 * A placeholder's count fits a run of `lines` lines: the count is its lines, or its line breaks (one less). 2.1.330
 * showed seven lines as `+7 lines`; a count of breaks is allowed too, as the one observation cannot tell them apart.
 * A count is 1 or more, and a placeholder stands only for a run with a line break in it: a one-line message is
 * matched by its words alone.
 */
export function pastedFits(count: number, lines: number): boolean {
  return count >= 1 && lines >= 2 && (lines === count || lines === count + 1);
}

/**
 * `text`'s words, and before each the line breaks in the whitespace before it (0 for the first); `lead` and `trail`:
 * the line breaks before the first word and after the last (Chat sends them as they are).
 */
function spokenWords(text: string): { readonly words: string[]; readonly breaks: number[]; readonly lead: number; readonly trail: number } {
  const words: string[] = [];
  const breaks: number[] = [];
  let pending = 0;
  let lead = 0;
  for (const part of text.split(/(\s+)/u)) {
    if (part === "") continue;
    if (/^\s+$/u.test(part)) {
      pending += [...part].filter((char) => char === "\n").length;
      continue;
    }
    if (words.length === 0) lead = pending;
    breaks.push(words.length === 0 ? 0 : pending);
    words.push(part);
    pending = 0;
  }
  return { words, breaks, lead, trail: words.length === 0 ? 0 : pending };
}

/** What stands before a word: nothing (the first), a gap or a row break (after a word), any separation (after a placeholder or a picture). */
const leadNone = 0;
const leadGap = 1;
const leadBreak = 2;
const leadLoose = 3;

/** The most ways the walk below takes in one read; past it the box is not read as ours. */
const pastedWalkMost = 2_000_000;

/**
 * `box` from `from` is the words of a message (`breaks` before each) and nothing else, each word as itself (an image
 * path in `paths` also as Claude Code's chip), with at least one run of them shown as one placeholder whose count fits
 * the run's lines (`pastedFits`: two lines at least), and the rest as `ends` takes it. A run is whole words and
 * never takes in an image path: a picture shows as its path or its chip, never inside a placeholder. `spaced`: the box's rows as the screen shows them (`showsExactly`'s word boundaries kept); else
 * every whitespace aside (`isOwn`). The walk goes word by word, keeping each place the words so far may end once.
 * `blankBefore` and `blankAfter`: the message's line breaks before its first word and after its last. Chat sends them, and
 * whether Claude Code counts them in a placeholder was not seen: a run from the first word, or to the last, fits
 * its count by its lines as they are (trimmed) or with those breaks added (untrimmed), and by nothing between.
 */
function wordsWithPasted(
  spaced: boolean,
  box: readonly number[],
  from: number,
  words: readonly string[],
  breaks: readonly number[],
  paths: ReadonlySet<string>,
  ends: (at: number) => boolean,
  blankBefore = 0,
  blankAfter = 0,
): boolean {
  const made = new Map<string, Steps>();
  const wordEnds = (lead: number, index: number, at: number): number[] => {
    const word = words[index]!;
    const key = `${lead}/${paths.has(word) ? 1 : 0}/${word}`;
    let steps = made.get(key);
    if (steps === undefined) {
      const built = new Steps();
      if (lead === leadGap) built.add(gapStep);
      else if (lead === leadBreak) built.add(breakStep);
      else if (lead === leadLoose) built.add(looseStep);
      if (paths.has(word)) built.either(() => built.word(word, spaced), () => built.chip(spaced));
      else built.word(word, spaced);
      steps = built.done();
      made.set(key, steps);
    }
    return steps.walk(box, at);
  };
  // The line each word stands on (the breaks before it summed): the runs a count fits are found without walking them.
  const lineOf: number[] = [];
  breaks.forEach((count, index) => lineOf.push(index === 0 ? 0 : lineOf[index - 1]! + count));
  // The first word at or after `index` on a line at least `line` (words.length: none).
  const firstOnLine = (index: number, line: number): number => {
    let low = index;
    let high = words.length;
    while (low < high) {
      const middle = (low + high) >> 1;
      if (lineOf[middle]! >= line) high = middle;
      else low = middle + 1;
    }
    return low;
  };
  // Whitespace aside, past the last `[` the rest is the words' own letters, no chip or placeholder among them.
  const lastBracket = box.lastIndexOf(0x5b);
  const letters = Array.from({ length: words.length + 1 }, () => 0);
  for (let index = words.length - 1; index >= 0; index -= 1) letters[index] = letters[index + 1]! + [...words[index]!].length;
  // The first image path at or after each word (words.length: none): a placeholder's run stops before it.
  const nextPath = Array.from({ length: words.length + 1 }, () => words.length);
  for (let index = words.length - 1; index >= 0; index -= 1) nextPath[index] = paths.has(words[index]!) ? index : nextPath[index + 1]!;
  // For each word index, the ways the words before it may end: where, after what, a placeholder used.
  const after = { word: 0, pasted: 1, start: 2 } as const;
  const ways: Map<number, { readonly at: number; readonly after: number; readonly used: boolean }>[] = [];
  for (let index = 0; index <= words.length; index += 1) ways.push(new Map());
  const keep = (index: number, at: number, last: number, used: boolean): void => {
    const key = (at * 3 + last) * 2 + (used ? 1 : 0);
    if (!ways[index]!.has(key)) ways[index]!.set(key, { at, after: last, used });
  };
  keep(0, from, after.start, false);
  let taken = 0;
  for (let index = 0; index < words.length; index += 1) {
    for (const way of ways[index]!.values()) {
      taken += 1;
      if (taken > pastedWalkMost) return false;
      if (!spaced && way.at > lastBracket && box.length - way.at !== letters[index]) continue;
      const lead = way.after === after.start || !spaced ? leadNone : way.after === after.word ? (breaks[index] === 0 ? leadGap : leadBreak) : leadLoose;
      for (const end of wordEnds(lead, index, way.at)) keep(index + 1, end, after.word, way.used);
      const pasted = pastedAt(box, way.at, spaced, way.after !== after.start);
      if (pasted === null || pasted.count < 1) continue;
      // The runs from this word whose lines the count fits (`pastedFits`): `count` lines, or `count + 1`, and two
      // at least, and none past an image path.
      const first = firstOnLine(index, lineOf[index]! + Math.max(pasted.count, 2) - 1);
      const last = Math.min(firstOnLine(index, lineOf[index]! + pasted.count + 1), nextPath[index]!) - 1;
      for (let end = first; end <= last; end += 1) keep(end + 1, pasted.end, after.pasted, true);
      // The untrimmed count: a run from the first word counts the breaks before it, one to the last word those after.
      if ((index === 0 && blankBefore > 0) || blankAfter > 0) {
        const stop = nextPath[index]! - 1;
        const lastWord = words.length - 1;
        const untrimmed = (end: number): number => lineOf[end]! - lineOf[index]! + 1 + (index === 0 ? blankBefore : 0) + (end === lastWord ? blankAfter : 0);
        const fits = (end: number): void => {
          if (end <= stop && pastedFits(pasted.count, untrimmed(end))) keep(end + 1, pasted.end, after.pasted, true);
        };
        if (index === 0 && blankBefore > 0) {
          const low = Math.max(Math.max(pasted.count, 2) - blankBefore, 1);
          const high = pasted.count + 1 - blankBefore;
          if (high >= low) for (let end = firstOnLine(0, lineOf[0]! + low - 1); end < firstOnLine(0, lineOf[0]! + high); end += 1) fits(end);
        }
        if (blankAfter > 0) fits(lastWord);
      }
    }
  }
  for (const way of ways[words.length]!.values()) if (way.used && ends(way.at)) return true;
  return false;
}

/**
 * `box` is `sent` and nothing else with at least one placeholder standing for a run of its words: in place (each
 * image path as itself or its chip where it was), or in Claude Code's layout for pictures (`chipsFirst`: one picture
 * per path first, as its chip or its path, the caption after, a path still going in after it).
 */
function pastedHolds(spaced: boolean, box: readonly number[], sent: string): boolean {
  const { words, breaks, lead, trail } = spokenWords(sent);
  const all = imagePaths(sent);
  const ours = new Set(all);
  if (words.length === 0) return false;
  if (wordsWithPasted(spaced, box, 0, words, breaks, ours, (at) => at === box.length, lead, trail)) return true;
  if (all.length === 0) return false;
  // The caption: the words with the paths taken out (a path's line breaks go with the next word's).
  const caption: string[] = [];
  const gaps: number[] = [];
  let carry = 0;
  words.forEach((word, index) => {
    if (ours.has(word)) {
      carry += breaks[index]!;
      return;
    }
    gaps.push(caption.length === 0 ? 0 : carry + breaks[index]!);
    caption.push(word);
    carry = 0;
  });
  if (caption.length === 0) return false;
  const sorted = [...ours].sort();
  // A picture: Claude Code's chip, then each of our paths, with any separation before it or none.
  const shapes = (loose: boolean): Steps[] =>
    [null, ...sorted].map((path) => {
      const steps = new Steps();
      if (loose && spaced) steps.add(looseStep);
      if (path === null) steps.chip(spaced);
      else steps.word(path, spaced);
      return steps.done();
    });
  const plain = shapes(false);
  const loose = shapes(true);
  // One picture at `at` (`lead`: after any separation): the first that shows there, to its furthest end, and what it is
  // (a chip, or which of our paths).
  const picture = (lead: boolean, at: number): { readonly end: number; readonly path: string | null } | null => {
    for (const [index, steps] of (lead ? loose : plain).entries()) {
      const end = lastEnd(steps.walk(box, at));
      if (end >= 0) return { end, path: index === 0 ? null : sorted[index - 1]! };
    }
    return null;
  };
  const wanted = new Map<string, number>();
  for (const path of all) wanted.set(path, (wanted.get(path) ?? 0) + 1);
  // As many pictures as show from `at` to the end, or null when something else stands there.
  const trailing = (at: number): (string | null)[] | null => {
    const found: (string | null)[] = [];
    let here = at;
    while (here < box.length) {
      const next = picture(true, here);
      if (next === null || next.end === here) return null;
      found.push(next.path);
      here = next.end;
    }
    return found;
  };
  const allowed = (pictures: readonly (string | null)[]): boolean => {
    if (pictures.length !== all.length) return false;
    const left = new Map(wanted);
    for (const path of pictures) {
      if (path === null) continue;
      const count = left.get(path) ?? 0;
      if (count === 0) return false;
      left.set(path, count - 1);
    }
    return true;
  };
  // Each count of pictures first, then the caption with its placeholders, then the pictures still going in.
  const first: (string | null)[] = [];
  let at = 0;
  for (;;) {
    const start = at;
    const lead = [...first];
    const fits = wordsWithPasted(spaced, box, start, caption, gaps, new Set(), (end) => {
      const after = trailing(end);
      return after !== null && allowed([...lead, ...after]);
    });
    if (fits) return true;
    const next = picture(false, at);
    if (next === null || first.length >= all.length) return false;
    first.push(next.path);
    at = pastLoose(box, next.end, spaced);
  }
}

/** `held`'s placeholder rule (ClaudeScreenFacts.heldPasted): every whitespace aside. */
function heldPasted(draft: string, sent: string): boolean {
  const box = squeezed(draft);
  return pastedChip.test(box) && pastedHolds(false, codePoints(box), sent);
}

/**
 * `showsExactly`'s placeholder rule (ClaudeScreenFacts.shownPasted): the box's rows as the screen shows them
 * (`shownRows`), word boundaries kept for the words shown as words; a placeholder may wrap anywhere, and stand next
 * to a word with or without a space.
 */
function shownPasted(draft: string, text: string, width: number | null): boolean {
  if (!pastedChip.test(squeezed(draft))) return false;
  return pastedHolds(true, codePoints(shownRows(draft, width)), text);
}

/**
 * What Ctrl+U left of the pulled row is its start (`pulled`, as read after Up): the same rows up to
 * where it ends, a row break and the spaces of a wrap read as one space. Anything else is not ours to clear.
 */
export function pulledStart(left: string, pulled: string): boolean {
  const flat = (text: string): string => text.replace(/\s+/gu, " ").trim();
  const rest = flat(left);
  return rest !== "" && flat(pulled).startsWith(rest);
}

/** The most of your queued texts a take-back asks for (SentTexts keeps as many sends per pane). */
export const takeBackMost = 8;

/** What a take-back of your queued messages did (main/herdr/claude-box.ts takeBackQueued). */
export type QueuedTakeBack =
  /**
   * Nothing pressed, and nothing to say: a read of Claude's box showed no queue (it went, or the turn ended). Esc
   * stops as usual. Only that; a read that failed, a screen with no box, or a request
   * refused is `left`, so the press does not stop.
   */
  | { readonly type: "none" }
  /** Claude's input row held exactly `texts` (yours, oldest first) after Up and was proved empty after: they are Chat's again. */
  | { readonly type: "taken"; readonly texts: readonly string[]; readonly note: string }
  /** Nothing came back (`pressed`: Up, or Up and Ctrl+U, went first); the note says why and what to do. */
  | { readonly type: "left"; readonly note: string; readonly pressed: boolean };

/** The notes of a take-back, on the line under the box. No em dashes. */
export const takeBackTexts = {
  taken: "Taken back. Claude keeps working.",
  takenStillQueued: "Taken back. Claude Code still shows a queued message.",
  boxHasText: "Not taken back: Claude Code's box has other text. Esc again stops Claude.",
  notOurs: "Not taken back: the agent in this pane changed since you sent it.",
  changed: "Not taken back: the pane changed. Open Terminal to check Claude Code's box.",
  dialog: "Not taken back: Claude Code is asking something. Answer it first.",
  /** Herdr says the turn moved on since the send was queued (it ended, or another began). */
  alreadyGot: "Not taken back: Claude already received it.",
  /** Herdr showed another episode before Up: it may have gone as that turn's prompt. No key went. */
  notSure: "Not taken back: Claude may already have received it. Check the conversation before you send it again.",
  /** No box that reads at the bottom of Claude's screen (a dialog, a menu). No key went. */
  noBox: "Not taken back: Claude Code's box is not showing (a question or a menu may be open). Answer it in Terminal first.",
  /** The screen could not be read, or the request could not go. No key went. */
  unread: "Not taken back: Claude Code's screen could not be read. Esc again stops Claude.",
  /** More queued than a take-back asks for. */
  tooMany: `Not taken back: more than ${takeBackMost} of your messages are waiting. Open Terminal to take them back. Esc again stops Claude.`,
  /** The machine's connection is not the one the page shows. No key went. */
  connection: "Not taken back: the connection to this machine changed. Try again in a moment.",
  /** Up or a bubble's Take back with nothing of yours on Claude's screen (Esc stops then instead, with no note). */
  noQueue: "Not taken back: Claude Code shows no queued message. It may have gone to Claude already.",
  /** No session, or its transcript (Claude Code's queue record) could not be read. No key went. */
  unrecorded: "Not taken back: Claude Code's record of this session could not be read. Esc again stops Claude.",
  /** After Up, neither a pull nor a delivery showed in Claude Code's record in time. Nothing cleared. */
  notSureTaken: "Not sure it was taken back: check Claude's box in Terminal.",
  /** The pulled queue was not your texts alone. Nothing cleared. */
  alsoTerminal: "Not taken back: Claude's box also holds text typed in Terminal.",
  /** Claude received it, and Up left text in Claude's box that is not exactly yours. */
  alreadyGotBoxText: "Not taken back: Claude already received it. Claude's box now holds text; clear it in Terminal.",
  /** Pulled and cleared, but the empty box was not seen: your words are back here all the same. */
  takenCheckBox: "Taken back. Part of it may still show in Claude's box; clear it in Terminal before you send.",
} as const;

/** The cancelled message back in our box: its text first, then a newline and what you had typed. */
export function putBack(cancelled: string, composer: string): string {
  return composer === "" ? cancelled : `${cancelled}\n${composer}`;
}

export const claudeBoxTexts = {
  /** The box could not be emptied after one retry. */
  stillHasText: "Claude Code's box still has text. Open Terminal to clear it.",
  /** A send to a box holding our own message that would not empty. */
  notSentStillHasText: "Not sent: Claude Code's box still has text. Open Terminal to clear it.",
  /** A take-back left pulled or unknown text in Claude's row; no Send joins it. */
  pulledNotSent: "Not sent: Claude's box still holds the pulled message. Clear it in Terminal first.",
  /**
   * An Esc's put-back (the message back in Chat's box) was not read empty in Claude's box after: what is
   * left there may be a piece of it, so no Send joins it until a read shows the box empty.
   */
  leftNotSent: "Not sent: part of your earlier message may still be in Claude Code's box. Clear it in Terminal first. The text is kept.",
  /**
   * Your earlier message is still in Claude Code's box after its one corrective Return (its only copy: Chat
   * did not take it back): another message is never typed after it, and it is never cleared by the app.
   */
  stuckNotSent: "Not sent: your earlier message is still in Claude Code's box. Press Return in Terminal to send it, or clear it there. The text is kept.",
  /**
   * Claude Code's box holds text Chat did not put there (typed in the Terminal, drawn as typed, not the CLI's dim
   * suggestion): nothing is typed after it, nothing in the box is changed, and the message stays in Chat's box.
   */
  otherText: "Claude Code's box already holds text. Send or clear it in the Terminal, then send again.",
} as const;

/** After Herdr or the screen stops showing working, Esc still goes this long (the turn's edges). */
export const escGraceMs = 2_000;

/** The backstop: idle or done, no queue on screen, this long: a bubble may no longer say Queued. */
export const backstopMs = 5_000;

/**
 * A picture message to Claude Code that nothing has proved yet waits this long from its Return before its bubble
 * says Adari could not confirm it: the longest check on the screen (claude-box.ts settleMs for four pictures, 15 s,
 * and afterReturnMs, 5 s) and the Chat feed's longest wait between two reads of the transcript (chat/feed.ts
 * watchedBackstopMs, 10 s). Main reads Claude Code's record that long (send.ts watchRecord); the page waits that
 * long for the transcript.
 */
export const sendProofBoundMs = 30_000;

/**
 * Esc goes while Herdr's status or Claude's screen shows working, or
 * within 2 s after either last did; never at a settled idle (two Escs there
 * open Claude Code's rewind menu).
 */
export function escGoes(input: { readonly herdrWorking: boolean; readonly screenWorking: boolean; readonly lastWorkingMs: number | null; readonly nowMs: number }): boolean {
  if (input.herdrWorking || input.screenWorking) return true;
  return input.lastWorkingMs !== null && input.nowMs - input.lastWorkingMs < escGraceMs && input.nowMs >= input.lastWorkingMs;
}
