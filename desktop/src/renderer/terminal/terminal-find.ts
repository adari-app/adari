// Pure terminal buffer search, scroll-offset conversion, and local Cmd+K clear helpers for TerminalView.

export interface TerminalFindMatch {
  readonly lineIndex: number;
  readonly start: number;
  readonly end: number;
}

/** Local-only ANSI sequence: ED3 (clear scrollback) + ED2 (clear screen) + CUP (cursor home). */
export const localClearEscapeSequence = "\x1b[3J\x1b[2J\x1b[H";

/** Finds all case-insensitive occurrences of `query` across terminal buffer lines. */
export function searchTerminalLines(lines: readonly string[], query: string): TerminalFindMatch[] {
  const needle = query.trim().toLowerCase();
  if (needle === "") return [];
  const matches: TerminalFindMatch[] = [];
  for (let lineIndex = 0; lineIndex < lines.length; lineIndex += 1) {
    const line = lines[lineIndex]!.toLowerCase();
    let from = 0;
    while (from <= line.length - needle.length) {
      const at = line.indexOf(needle, from);
      if (at < 0) break;
      matches.push({ lineIndex, start: at, end: at + needle.length });
      from = at + needle.length;
    }
  }
  return matches;
}

/** Reads all lines (scrollback + active viewport) from a ghostty-web terminal buffer. */
export function readTerminalBufferLines(buffer: {
  readonly length: number;
  getLine(y: number): { translateToString(trimRight?: boolean): string } | undefined;
}): string[] {
  const out: string[] = [];
  for (let y = 0; y < buffer.length; y += 1) {
    out.push(buffer.getLine(y)?.translateToString(true) ?? "");
  }
  return out;
}

/**
 * Converts a top-based buffer row index (`0` = oldest scrollback row) into ghostty-web's
 * bottom-based `scrollToLine` offset (`0` = live bottom, `scrollbackLength` = very top).
 */
export function terminalScrollOffsetForMatch(
  matchLineIndex: number,
  bufferLength: number,
  visibleRows: number,
): number {
  const rows = Math.max(1, Math.floor(visibleRows));
  const total = Math.max(rows, Math.floor(bufferLength));
  const scrollbackLength = Math.max(0, total - rows);
  const desiredTopRow = Math.max(
    0,
    Math.min(scrollbackLength, Math.floor(matchLineIndex) - Math.floor(rows / 3)),
  );
  return scrollbackLength - desiredTopRow;
}

export interface ClearableTerminalLike {
  write(data: string | Uint8Array): void;
  clearSelection?(): void;
  scrollToBottom?(): void;
  scrollToLine?(line: number): void;
}

/**
 * Performs a full local terminal clear (screen + local scrollback + cursor home + selection + viewport reset)
 * without sending any bytes to the remote PTY.
 */
export function clearTerminalLocally(term: ClearableTerminalLike): void {
  term.clearSelection?.();
  term.write(localClearEscapeSequence);
  if (typeof term.scrollToBottom === "function") {
    term.scrollToBottom();
  } else {
    term.scrollToLine?.(0);
  }
}
