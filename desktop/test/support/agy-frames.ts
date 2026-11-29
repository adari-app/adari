// Antigravity CLI's file questions drawn as its frames draw them, content invented: the outside-the-workspace form
// (three choices and "Reason: outside workspace", as seen on the create question; the edit question's assumed alike),
// a file cut short with its "… N more lines (f for full diff)" row, and the two-choice form of the 1.5.13 samples.

export const agyWidth = 120;
export const allowCreation = "Yes, allow creation";
export const nonWorkspace = "Yes, and always allow non-workspace access";
export const denyCreation = "No, deny creation";
export const acceptChange = "Yes, accept this change";
export const rejectChange = "No, reject this change";
export const outsideReason = "Reason: outside workspace";
export const editHint = "  shift+tab to auto-approve file edits";
/** What agy prints above a question in a conversation (a done step), so a frame that fits has rows over its title. */
export const agyAbove = ["> Write the report to the other folder.", "", "● Explored 1 file (notes.txt) (ctrl+o to expand)", ""];

export interface FileAskShape {
  readonly kind?: "create" | "edit";
  readonly path?: string;
  /** The file's rows shown (numbered 1 up). */
  readonly fileRows?: number;
  /** "… N more lines (f for full diff)" under them; null: none. */
  readonly more?: number | null;
  /** The reason rows (the create question's after the file; the edit question's beside its hint). */
  readonly reasons?: readonly string[];
  readonly labels?: readonly string[];
  /** The marked choice, from 1. */
  readonly marked?: number;
  /** The edit question: its hint row before its reason row (true) or after it. */
  readonly hintFirst?: boolean;
  readonly above?: readonly string[];
}

/** A row's words, then the right-hand words at the screen's right edge. */
export const rightAligned = (left: string, right: string, width = agyWidth): string => left + " ".repeat(Math.max(2, width - left.length - [...right].length)) + right;

/** A diff row as agy draws it: the line's number right-aligned in three cells, two spaces, its mark, two spaces, the text. */
export const diffRow = (number: number, mark: "+" | "-", text: string): string => `${String(number).padStart(3)}  ${mark}  ${text}`;

/** A file question as agy draws it, from the rows above it to its last row. */
export function fileAsk(shape: FileAskShape = {}): string {
  const kind = shape.kind ?? "create";
  const create = kind === "create";
  const fileRows = shape.fileRows ?? 2;
  const more = shape.more ?? null;
  const labels = shape.labels ?? (create ? [allowCreation, nonWorkspace, denyCreation] : [acceptChange, nonWorkspace, rejectChange]);
  const marked = shape.marked ?? 2;
  const reasons = shape.reasons ?? [outsideReason];
  const total = fileRows + (more ?? 0);
  const rows = [
    ...(shape.above ?? agyAbove),
    create ? "Create file" : "Pending edit",
    "─".repeat(agyWidth),
    "",
    `${shape.path ?? "/tmp/elsewhere/report.py"}  +${total}${create ? "" : " -1"}`,
    ...(create ? [] : [diffRow(1, "-", "first line before")]),
    ...Array.from({ length: fileRows }, (_, at) => diffRow(at + 1, "+", at === 0 ? "first line of the file" : `line ${at + 1} of the file`)),
    ...(more === null ? [] : [`  … ${more} more ${more === 1 ? "line" : "lines"} (f for full diff)`]),
    ...(create ? reasons : ["", ...(shape.hintFirst === false ? [...reasons, editHint] : [editHint, ...reasons])]),
    "",
    create ? "Allow creation of this file?" : "Accept this file edit?",
    ...labels.map((label, at) => `${at + 1 === marked ? ">" : " "} ${at + 1}. ${label}`),
    "",
    "  ↑/↓ Navigate · f full diff",
    rightAligned("esc to cancel", "auto · Gemini 4 Neon · high"),
  ];
  return `${rows.join("\n")}\n`;
}

/** The last `count` rows of a screen, as a read of that many lines returns them. */
export function lastRows(text: string, count: number): string {
  const rows = text.replace(/\n$/u, "").split("\n");
  return `${rows.slice(-count).join("\n")}\n`;
}

/** A pane's read: the last `lines` rows of `screen`, each size asked for kept. */
export function reader(screen: string): { read: (lines: number) => Promise<string>; sizes: number[] } {
  const sizes: number[] = [];
  return {
    sizes,
    read: async (lines: number) => {
      sizes.push(lines);
      return lastRows(screen, lines);
    },
  };
}
