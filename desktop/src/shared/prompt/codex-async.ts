// The questions Codex asks while it keeps working (its request_user_input_async tool,
// codex-rs/tui/src/bottom_pane/async_questions/), collapsed: two rows above its message box. A port of HerdrKit's
// CodexAsyncQuestions.swift, read from Codex 0.179.0's published screens and source, not from a live pane.
//
//       ? 2 questions · 15s
//         ⇧← to answer
//
//     › Ask Codex to do anything
//
// The seconds show once 20 or fewer are left; questions nobody opened go after 30. They are read off a screen Chat
// already reads (src/main/chat/live-reads.ts), never one asked for this.

import { isStopBinding, type StopBinding } from "../agent-stop";
import { isCodexBox } from "../chat/live-screen";

export interface CodexAsyncQuestions {
  readonly count: number;
  /** The seconds left before Codex drops them; null when it shows none. */
  readonly seconds: number | null;
}

/** Shift+Left, as Herdr's `pane.send_keys` names it: opens the questions in Codex. */
export const codexAsyncOpenKey = "shift+left";
const answerRow = "\u{21E7}\u{2190} to answer";
const countRow = /^\? ([1-9][0-9]{0,2}) (questions?)(?: \u{B7} ([1-9]?[0-9])s)?$/u;

/** "Codex has 2 questions". */
export const codexAsyncLine = ({ count }: CodexAsyncQuestions): string => `Codex has ${count} question${count === 1 ? "" : "s"}`;
/** "15s left"; null when Codex shows no time. */
export const codexAsyncTime = ({ seconds }: CodexAsyncQuestions): string | null => (seconds === null ? null : `${seconds}s left`);

export const sameCodexAsync = (a: CodexAsyncQuestions | null, b: CodexAsyncQuestions | null): boolean =>
  a === b || (a !== null && b !== null && a.count === b.count && a.seconds === b.seconds);

const rowsOf = (screen: string): string[] => screen.replaceAll("\r\n", "\n").split("\n");
const indentOf = (row: string): number => /^ */.exec(row)![0].length;

/** The two rows and where they stand; null when they do not, one under the other, right above Codex's message box. */
function find(rows: readonly string[]): { questions: CodexAsyncQuestions; at: number } | null {
  const text = rows.map((row) => row.replaceAll("\u{A0}", " "));
  const box = text.findLastIndex((row) => row.trim() !== "" && !row.startsWith(" "));
  if (box < 0 || !isCodexBox(text[box]!)) return null;
  let below = box - 1;
  while (below >= 0 && text[below]!.trim() === "") below -= 1;
  // Both rows stand in from the margin, the second further than the first.
  if (below < 1 || text[below]!.trim() !== answerRow) return null;
  const inset = indentOf(text[below - 1]!);
  if (inset === 0 || indentOf(text[below]!) <= inset) return null;
  const found = countRow.exec(text[below - 1]!.trim());
  if (found === null) return null;
  const count = Number(found[1]);
  if ((found[2] === "question") !== (count === 1)) return null;
  return { questions: { count, seconds: found[3] === undefined ? null : Number(found[3]) }, at: below - 1 };
}

/**
 * The questions on `screen`; null unless both rows stand right above Codex's message box with at most blank rows
 * between (the same words anywhere else, a reply's or a draft's, are not Codex's).
 */
export const codexAsyncQuestions = (screen: string): CodexAsyncQuestions | null => find(rowsOf(screen))?.questions ?? null;

/** `screen` without the two rows: a live reply right above them is not read on into them. */
export function withoutCodexAsync(screen: string): string {
  const rows = rowsOf(screen);
  const found = find(rows);
  return found === null ? screen : rows.toSpliced(found.at, 2).join("\n");
}

/** "Answer in Terminal", as the page sends it: the pane, and the agent and connection it showed. */
export interface CodexAsyncOpenRequest {
  readonly hostId: string;
  readonly paneId: string;
  readonly binding: StopBinding;
}

/**
 * What the press did. Only `opened` and `unconfirmed` (Herdr did not answer) wrote the key: `gone`, the rows were no
 * longer there; `unread`, the pane could not be read; `withdrawn`, the pane or its connection changed meanwhile.
 */
export type CodexAsyncOpened = "opened" | "gone" | "unread" | "withdrawn" | "unconfirmed";

/** A well-formed press from the page (anything else is refused). */
export function isCodexAsyncOpenRequest(value: unknown): value is CodexAsyncOpenRequest {
  if (typeof value !== "object" || value === null) return false;
  const { hostId, paneId, binding } = value as Record<string, unknown>;
  const isId = (id: unknown): boolean => typeof id === "string" && id !== "" && id.length <= 256;
  return isId(hostId) && isId(paneId) && isStopBinding(binding);
}
