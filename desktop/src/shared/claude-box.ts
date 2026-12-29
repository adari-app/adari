// The rules of Claude Code's prompt box, for every reader that finds
// the box by them (approval-modes.ts, chat/live-screen.ts, update-mark.ts).
// The twin of Sources/HerdrKit/ClaudeBoxRule.swift.
//
// - 2.1.318 draws both rules as `─` only, the pane's width.
// - 2.1.319 draws the session's name in the top rule: a run of `─`, one space,
//   the name (cut with `…` when it does not fit), one trailing space. Its
//   bottom rule is still `─` only.
// - 2.1.303 drew a name with one `─` after it ("──── my-session ─"); a name
//   in the middle of the rule reads too.
//
// A screen whose last rule carries a label is no box: the bottom rule is
// plain in every version.

const dash = "\u{2500}"; // ─

/** At least four dashes, a space, one label (no `─`, not starting blank), then nothing, a space, or more dashes. */
const titledRule = /^\u{2500}{4,} [^\u{2500}\s][^\u{2500}]*?(?: ?\u{2500}+)? ?$/u;

/** The bottom rule (and 2.1.318's top rule): dashes only, at least 8. */
export function isClaudeBottomRule(line: string): boolean {
  return [...line].length >= 8 && [...line].every((c) => c === dash);
}

/** The top rule: plain, or titled with one label. */
export function isClaudeTopRule(line: string): boolean {
  return isClaudeBottomRule(line) || ([...line].length >= 8 && titledRule.test(line));
}

/**
 * The box's rules in `lines` (each as its reader trims it): the last rule of
 * either kind is the bottom and must be plain; the nearest rule of either kind
 * above it is the top. Null: no such pair (a ruled transcript line under the
 * box, a lone rule).
 */
export function claudeBoxRules(lines: readonly string[]): { readonly top: number; readonly bottom: number } | null {
  let bottom = -1;
  for (let index = lines.length - 1; index >= 0; index -= 1) {
    if (isClaudeTopRule(lines[index]!)) {
      bottom = index;
      break;
    }
  }
  if (bottom < 0 || !isClaudeBottomRule(lines[bottom]!)) return null;
  for (let index = bottom - 1; index >= 0; index -= 1) if (isClaudeTopRule(lines[index]!)) return { top: index, bottom };
  return null;
}

/** One drawn character of a styled row: the character, and whether it was dim or shown inverted (the caret). */
export interface StyledCell {
  readonly char: string;
  readonly dim: boolean;
  readonly inverse: boolean;
}

/**
 * A styled read's rows, each character with the style it was drawn in; every escape sequence itself left out.
 * Dim carries across a row's end, as on the terminal: it ends only at SGR 22 or 0 or a full reset (ESC c), so a
 * dim suggestion wrapped onto the next row reads dim there too. Inverted (the caret) is read row by row.
 */
export function styledRows(styled: string): StyledCell[][] {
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
 * Whether a prompt box's styled body cells (everything past `❯`) hold real typed text.
 * Any non-blank, non-dim, non-inverse character is typed text. A non-blank, non-dim inverse character
 * (the block caret resting on a lone typed glyph) also counts as typed text unless the box contains dim
 * suggestion text (in which case the inverse cell is the caret sitting over the first placeholder cell).
 * A blank inverse cell (cursor space) or dim cells alone are not typed text.
 */
export function hasTypedBoxCells(cells: readonly StyledCell[]): boolean {
  let hasInverseNonBlank = false;
  let hasDimNonBlank = false;
  for (const cell of cells) {
    if (cell.char.trim() === "") continue;
    if (cell.dim) {
      hasDimNonBlank = true;
    } else if (cell.inverse) {
      hasInverseNonBlank = true;
    } else {
      return true;
    }
  }
  return hasInverseNonBlank && !hasDimNonBlank;
}

/** Keep the frame and footer intact. Only dim cells inside the box are Claude's suggestions or status hints.
 * When a valid prompt box holds no typed cells past `❯` (only dim suggestions, whitespace, and/or the inverted
 * caret over a space or placeholder), blank the entire box body past `❯` so it reads empty.
 * Plain text beside a draft, even the words of a hint, could be Terminal typing and must stay. */
export function claudeInputScreen(screen: string): string {
  if (!screen.includes("\u001b")) return screen;
  const rows = styledRows(screen);
  const plain = rows.map((cells) => cells.map((cell) => cell.char).join(""));
  const rules = claudeBoxRules(plain.map((line) => line.trim()));
  if (rules !== null && rules.bottom - rules.top >= 2) {
    const first = rows[rules.top + 1]!;
    const mark = first.findIndex((cell) => cell.char === "\u276F");
    const validFirst = mark >= 0 && first.slice(0, mark).every((cell) => cell.char.trim() === "");
    if (validFirst) {
      const body = [first.slice(mark + 1), ...rows.slice(rules.top + 2, rules.bottom)].flat();
      if (!hasTypedBoxCells(body)) {
        plain[rules.top + 1] = first.slice(0, mark + 1).map((cell) => cell.char).join("");
        for (let i = rules.top + 2; i < rules.bottom; i += 1) plain[i] = "";
        return plain.join("\n");
      }
    }
    for (let i = rules.top + 1; i < rules.bottom; i += 1) {
      plain[i] = rows[i]!.map((cell) => (cell.dim && cell.char !== "\u276F" ? " " : cell.char)).join("");
    }
  }
  return plain.join("\n");
}
