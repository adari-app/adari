// The keys of the card for a question no reader knows (screen-question.ts):
// their names, the words of the card, and the one press. The twin of
// App/CompanionScreenKey.swift and of the tap in App/CompanionScreenCard.swift.
//
// What it defends against: a key landing on another question than the one the
// person was looking at. A click is the answer, so each one makes a fresh read
// of its own first, and its one key goes only when that read shows the very
// rows the card showed at the click, the pane still waits for an answer, and
// nobody typed in the pane's Terminal meanwhile. Otherwise nothing goes and
// the card says so.
//
// The read, the comparison and the key are one step in the main process
// (src/main/prompt/screen-card.ts); the page lets one click go at a time
// (src/renderer/chat/screen-card-store.ts).

import { isStopBinding, type StopBinding } from "../agent-stop";
import { outcomeOf } from "./answerer";
import { agentName } from "./card";
import { marksWide, optionHasKey, optionWords, readScreenQuestion, screenKeys, shownRows, type NamedKey, type ScreenKey, type ScreenOption, type ScreenQuestion } from "./screen-question";

/** One key button of the card: a key with the hint's word for it, or a numbered option with its words. */
export type ScreenPress =
  | { readonly type: "key"; readonly key: ScreenKey; readonly word: string | null }
  | { readonly type: "number"; readonly number: number; readonly words: string; readonly isWide: boolean };

export const pressOfKey = (named: NamedKey): ScreenPress => ({ type: "key", key: named.key, word: named.word });
export const pressOfOption = (option: ScreenOption): ScreenPress => ({ type: "number", number: option.number, words: optionWords(option), isWide: option.isWide });

export function samePress(a: ScreenPress | null, b: ScreenPress | null): boolean {
  if (a === null || b === null) return a === b;
  if (a.type === "key") return b.type === "key" && a.key === b.key && a.word === b.word;
  return b.type === "number" && a.number === b.number && a.words === b.words && a.isWide === b.isWide;
}

/** The buttons a question has: its options with a number to press, then its keys. */
export function pressesOf(question: ScreenQuestion): { readonly options: readonly ScreenOption[]; readonly keys: readonly NamedKey[] } {
  return { options: question.options.filter(optionHasKey), keys: question.keys };
}

/** The key is one of the buttons this question has. */
export function offersPress(question: ScreenQuestion, press: ScreenPress): boolean {
  const { options, keys } = pressesOf(question);
  return options.some((option) => samePress(pressOfOption(option), press)) || keys.some((named) => samePress(pressOfKey(named), press));
}

/** The keys as Herdr's `pane.send_keys` names them. */
const herdrKeys: Readonly<Record<ScreenKey, string>> = {
  left: "Left",
  up: "Up",
  down: "Down",
  right: "Right",
  space: "Space",
  tab: "Tab",
  enter: "Enter",
  yes: "y",
  no: "n",
  escape: "Escape",
};

export function herdrKey(press: ScreenPress): string {
  return press.type === "number" ? String(press.number) : herdrKeys[press.key];
}

/** The key's own name, as a screen reader says it. */
export function pressName(press: ScreenPress): string {
  if (press.type === "number") return String(press.number);
  return press.key === "escape" ? "Esc" : herdrKeys[press.key];
}

const arrowLabels: Partial<Readonly<Record<ScreenKey, string>>> = { left: "\u2190", up: "\u2191", down: "\u2193", right: "\u2192" };

/**
 * The button's words: the arrows as glyphs, the others with what the hint row says they do ("Esc (cancel)"), and Enter
 * with the marked choice it takes ("Enter · Apply all").
 */
export function pressLabel(press: ScreenPress, question: ScreenQuestion): string {
  if (press.type === "number") return pressName(press);
  const label = arrowLabels[press.key] ?? (press.word === null ? pressName(press) : `${pressName(press)} (${press.word})`);
  return press.key === "enter" && question.markedWords !== null ? `${label} \u00B7 ${question.markedWords}` : label;
}

/** The key gives more than this one question asks: its button says so (`screenTexts.wide`). */
export function pressLasts(press: ScreenPress, question: ScreenQuestion): boolean {
  return press.type === "number" ? press.isWide : press.key === "enter" && marksWide(question);
}

export const screenTexts = {
  changed: "The screen changed. Check it and click again.",
  failed: "The pane could not be read, so nothing was sent.",
  /** Another answer or key is going to the pane. */
  busy: "Another answer is on its way to this pane, so nothing was sent.",
  refused: (reason: string) => `Not sent: ${reason}`,
  unconfirmed: "The key went out, but the Mac did not confirm it. Check the screen.",
  /** Under a screen that shows no question. */
  quiet: "This screen shows no question to answer from here.",
  /** Under a question the pane takes no key for now (its last answer is in doubt, or another is on its way). */
  held: "No key can go from here now. Look in the Terminal.",
  /** Where no key can go: the screen could not be read. */
  terminal: "The app cannot read this question\u2019s options; answer it in the Terminal.",
  wide: "This choice lasts beyond this question.",
  above: "Show more above",
  less: "Show less",
  openTerminal: "Open Terminal",
  /** The message box's note while such a question shows (the draft stays). */
  box: (kind: string | null | undefined) => `Not sent: ${agentName(kind)} is asking a question. Answer it in the card in Chat, then send. The text is kept.`,
} as const;

// MARK: - the press

/** What one press needs of the pane (main has it: screen-card.ts). */
export interface ScreenPressIO {
  /** A fresh read of the pane's last rows, begun now; null when it, or the connection it began on, failed. */
  read(): Promise<string | null>;
  /** The card went away, or its window went out of sight since the click. */
  dropped(): boolean;
  /** Whether keys may go to the pane now, by the text just read (its status, its agent, its question's reading). */
  allows(text: string): boolean;
  /** Nobody typed in the pane's Terminal since the click's read began. */
  untouched(): boolean;
  /** Types one key. */
  send(key: string): Promise<void>;
}

/** What the card showed at the click. */
export interface ShownScreen {
  readonly rows: readonly string[];
  /** "Show more above" was open: `rows` hold those too. */
  readonly withAbove: boolean;
}

export type ScreenPressResult =
  /** The one key went. */
  | { readonly type: "sent" }
  /** Nothing went: the read shows another screen, or the pane takes no key for this one. */
  | { readonly type: "changed"; readonly text: string; readonly keys: boolean }
  /** Nothing went, nothing to say: the click was dropped. */
  | { readonly type: "dropped" }
  | { readonly type: "unread" }
  | { readonly type: "busy" }
  /** The machine refused the key before typing it. */
  | { readonly type: "refused"; readonly note: string }
  /** The key went out and nothing came back. */
  | { readonly type: "unconfirmed"; readonly note: string };

export function sameRows(a: readonly string[], b: readonly string[]): boolean {
  return a.length === b.length && a.every((row, index) => row === b[index]);
}

/** One click's fresh read, and its one key when that read shows what the card showed. */
export async function pressScreenKey(io: ScreenPressIO, press: ScreenPress, shown: ShownScreen, agentKind: string | null): Promise<ScreenPressResult> {
  const text = await io.read();
  if (io.dropped()) return { type: "dropped" };
  if (text === null) return { type: "unread" };
  const question = readScreenQuestion(text, agentKind);
  const keys = question.asks && io.allows(text);
  if (!keys || !sameRows(shownRows(question, shown.withAbove), shown.rows) || !offersPress(question, press) || !io.untouched()) {
    return { type: "changed", text, keys };
  }
  // Nothing is awaited between the checks above and the key.
  try {
    await io.send(herdrKey(press));
  } catch (error) {
    const outcome = outcomeOf(error);
    return outcome.type === "refused" ? { type: "refused", note: screenTexts.refused(outcome.reason) } : { type: "unconfirmed", note: screenTexts.unconfirmed };
  }
  return { type: "sent" };
}

// MARK: - between the page and main

/** The pane a card reads and types into, bound to one agent, question and connection. */
export interface ScreenCardPane {
  readonly hostId: string;
  readonly paneId: string;
  /** The block main read the question in (PanePrompt.episode). */
  readonly episode: string;
  /** The agent, its block and the connection, as the page showed them. */
  readonly binding: StopBinding;
}

/** One click of a card; `visit` names the card while it is on screen (dropScreenCard drops every click of it). */
export interface ScreenPressRequest extends ScreenCardPane, ShownScreen {
  readonly visit: string;
  readonly press: ScreenPress;
}

export type ScreenReadResult =
  /** The pane's last rows, and whether keys may go to it now. */
  | { readonly type: "read"; readonly text: string; readonly keys: boolean }
  | { readonly type: "unread" }
  /** The pane was not read: the window is out of sight, or the pane shows another card's question now. */
  | { readonly type: "paused" };

const isText = (value: unknown, max: number): value is string => typeof value === "string" && value.length <= max;
const record = (value: unknown): Record<string, unknown> | null => (typeof value === "object" && value !== null ? (value as Record<string, unknown>) : null);
/** More than a read's rows, each longer than any pane is wide. */
const maxRows = 1_000;
const maxRow = 16_384;

export function isScreenCardPane(value: unknown): value is ScreenCardPane {
  const v = record(value);
  return v !== null && isText(v["hostId"], 256) && isText(v["paneId"], 256) && isText(v["episode"], 4_096) && isStopBinding(v["binding"]);
}

export function isScreenVisit(value: unknown): value is string {
  return isText(value, 64) && value !== "";
}

function isScreenPress(value: unknown): value is ScreenPress {
  const v = record(value);
  if (v === null) return false;
  if (v["type"] === "key") return (screenKeys as readonly unknown[]).includes(v["key"]) && (v["word"] === null || isText(v["word"], maxRow));
  const number = v["number"];
  return v["type"] === "number" && typeof number === "number" && Number.isInteger(number) && number >= 1 && number <= 9 && isText(v["words"], maxRows * maxRow) && typeof v["isWide"] === "boolean";
}

/** A well-formed click from the page (anything else is refused). */
export function isScreenPressRequest(value: unknown): value is ScreenPressRequest {
  if (!isScreenCardPane(value)) return false;
  const v = value as unknown as Record<string, unknown>;
  const rows = v["rows"];
  return (
    isScreenVisit(v["visit"]) &&
    isScreenPress(v["press"]) &&
    typeof v["withAbove"] === "boolean" &&
    Array.isArray(rows) &&
    rows.length <= maxRows &&
    rows.every((row) => isText(row, maxRow))
  );
}
