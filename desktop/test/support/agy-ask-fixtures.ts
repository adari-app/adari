// Antigravity CLI's question dialog for the tests: the samples of CLI 1.6.2 (Tests/Fixtures/agy-ask, read from their
// place in the repo, the Swift tests' own), the call its transcript holds, and a pane that draws and answers the dialog
// as the CLI was seen to (a port of Tests/HerdrKitTests/AntigravityAskFake.swift).

import { readFileSync } from "node:fs";
import path from "node:path";

import { readAgyAskCall, type AgyAskCall, type AgyAskCallQuestion } from "../../src/shared/prompt/agy-ask-call";
import { repoRoot } from "./swift-fixtures";

const folder = path.join(repoRoot, "Tests/Fixtures/agy-ask");
export const agyAskFile = (name: string): string => readFileSync(path.join(folder, name), "utf8");

/** The recorded screens. */
export const A = {
  first: agyAskFile("1of3-55x40-1.6.2.txt"),
  tall: agyAskFile("1of3-55x100-1.6.2.txt"),
  short: agyAskFile("1of3-55x24-more-below-1.6.2.txt"),
  answered: agyAskFile("1of3-answered-1.6.2.txt"),
  markerOn3: agyAskFile("1of3-marker-on-3-1.6.2.txt"),
  multi: agyAskFile("2of3-multi-1.6.2.txt"),
  ticked: agyAskFile("2of3-multi-two-ticked-1.6.2.txt"),
  last: agyAskFile("3of3-submit-1.6.2.txt"),
  after: agyAskFile("after-submit-1.6.2.txt"),
} as const;

const lines = (name: string): string[] => agyAskFile(name).split("\n").filter((line) => line !== "");
/** The whole transcript (questions as objects), and the short one (questions a cut JSON string). */
export const fullLines = lines("transcript_full-1.6.2.jsonl");
export const cutLines = lines("transcript-1.6.2.jsonl");

/** The call as the full transcript holds it. */
export const agyCall: AgyAskCall = (() => {
  const step = JSON.parse(fullLines[1]!) as { tool_calls: { args: unknown }[]; truncated_fields?: unknown };
  const call = readAgyAskCall(step.tool_calls[0]!.args, step.truncated_fields);
  if (call === null) throw new Error("the sample call does not read");
  return call;
})();

export const asked = (question: string, options: readonly string[], isMulti = false): AgyAskCallQuestion => ({ question, options, isMulti });

/** Greedy words, the next rows at column 0, as the samples wrap them. An option's words wrap two cells short of the edge. */
function wrap(text: string, width: number, option = false): string[] {
  const rows: string[] = [];
  for (const word of text.split(" ").filter((part) => part !== "")) {
    const last = rows.at(-1);
    const room = option && rows.length > 1 ? width - 1 : width;
    if (last !== undefined && last.length + 1 + word.length <= room) rows[rows.length - 1] = `${last} ${word}`;
    else rows.push(word);
  }
  return rows;
}

/**
 * A pane that draws and answers the dialog as CLI 1.6.2 was seen to. A key whose effect was not seen live is recorded
 * in `unseen`, never acted on.
 */
export class FakeAgyAsk {
  /** The question on show, from 0. */
  question = 0;
  markers: number[];
  picks: Set<number>[];
  closed = false;
  submitted: number[][] | null = null;
  readonly keys: string[] = [];
  readonly unseen: string[] = [];
  /** Reads after a key that still show the screen before it. */
  staleReads = 0;
  /** Runs after the key of this count took. */
  afterKey: ((count: number) => void) | null = null;
  /** The hint of a last tick-box question names Enter as the key that submits (not seen live). */
  lastMultiHint = "↑/↓ Navigate · ← Back · space Toggle · enter Submit All";
  /** What the pane shows once the dialog is gone. */
  after: string = A.after;
  /** Rows of the agent's own above the dialog. */
  above: readonly string[] = ["? an earlier row", ""];
  private readonly tops: number[];
  private stale: { left: number; readonly text: string } | null = null;

  constructor(
    readonly call: AgyAskCall = agyCall,
    /** `optionRows`: the rows the options may take ("↓ N more" included); null shows them all. */
    public size: { width: number; optionRows: number | null } = { width: 55, optionRows: null },
  ) {
    this.markers = call.questions.map(() => 1);
    this.picks = call.questions.map(() => new Set<number>());
    this.tops = call.questions.map(() => 1);
  }

  send(key: string): void {
    const before = this.text();
    this.keys.push(key);
    this.act(key);
    if (this.staleReads > 0) this.stale = { left: this.staleReads, text: before };
    this.afterKey?.(this.keys.length);
  }

  /** The picks as sorted lists. */
  picked(): number[][] {
    return this.picks.map((picks) => [...picks].sort((a, b) => a - b));
  }

  private act(key: string): void {
    if (this.closed) {
      this.unseen.push(`${key} after the dialog`);
      return;
    }
    const q = this.question;
    const { options, isMulti } = this.call.questions[q]!;
    const marker = this.markers[q]!;
    const isLast = q === this.call.questions.length - 1;
    if (key === "Up") this.markers[q] = Math.max(1, marker - 1);
    else if (key === "Down") this.markers[q] = Math.min(options.length + 1, marker + 1);
    else if (key === "Left") this.question = Math.max(0, q - 1);
    else if (key === "Right") this.question = Math.min(this.call.questions.length - 1, q + 1);
    else if (marker > options.length) this.unseen.push(`${key} on the write-in row`);
    else if (key === "Space" && isMulti) this.toggle(q, marker);
    else if (key === "Enter" && !isMulti) this.pick(marker);
    else if (key === "Enter" && isLast) this.submit();
    else if (!isMulti && /^[1-9]$/.test(key) && Number(key) <= options.length) this.pick(Number(key));
    else this.unseen.push(`${key} on question ${q + 1}`);
  }

  toggle(question: number, option: number): void {
    const picks = this.picks[question]!;
    if (!picks.delete(option)) picks.add(option);
  }

  private pick(option: number): void {
    this.picks[this.question] = new Set([option]);
    this.markers[this.question] = option;
    if (this.question === this.call.questions.length - 1) this.submit();
    else this.question += 1;
  }

  private submit(): void {
    this.submitted = this.picked();
    this.closed = true;
  }

  read(): string {
    if (this.stale !== null && this.stale.left > 0) {
      this.stale.left -= 1;
      return this.stale.text;
    }
    return this.text();
  }

  text(): string {
    return this.closed ? this.after : `${[...this.above, ...this.rows()].join("\n")}\n`;
  }

  /** The dialog's rows, from its title to the last one. */
  rows(): string[] {
    const { width } = this.size;
    const q = this.question;
    const { question, isMulti } = this.call.questions[q]!;
    const isLast = q === this.call.questions.length - 1;
    let hint = "↑/↓ Navigate";
    if (q > 0) hint += " · ← Back";
    if (!isLast) hint += " · → Next";
    hint += isMulti ? " · space Toggle · enter" : isLast ? " · enter Submit All · esc Skip" : " · enter Select · esc Skip";
    if (isLast && isMulti) hint = this.lastMultiHint;
    const tail = "⚑ 1 needs you · alt+[ agents";
    return [
      "Question",
      "─".repeat(width),
      "",
      ...wrap(`Question ${q + 1}/${this.call.questions.length}: ${question}`, width),
      "",
      ...this.block(),
      "",
      `  ${hint}`.slice(0, width).trimEnd(),
      // A pane too narrow for the tail cuts its end.
      `esc to cancel${" ".repeat(Math.max(2, width - 13 - tail.length))}${tail}`.slice(0, width),
    ];
  }

  private block(): string[] {
    const q = this.question;
    const { options, isMulti } = this.call.questions[q]!;
    const marker = this.markers[q]!;
    const drawn = [...options, "Write-in..."].map((label, at) => {
      const number = at + 1;
      const isPicked = this.picks[q]!.has(number);
      const mark = number > options.length ? "" : isMulti ? (isPicked ? "[x] " : "[ ] ") : isPicked ? "✓ " : "";
      // "#" stands for the marker's two cells.
      const rows = wrap(`#${number}. ${mark}${label}`, this.size.width - 1, true);
      return [(number === marker ? "> " : "  ") + rows[0]!.slice(1), ...rows.slice(1)];
    });
    const room = this.size.optionRows;
    if (room === null || drawn.reduce((sum, rows) => sum + rows.length, 0) <= room) return drawn.flat();
    // Whole options from `top`, the marked one always among them.
    const endOf = (top: number): number => {
      let end = top;
      let used = drawn[top - 1]!.length + (top > 1 ? 1 : 0);
      while (end < drawn.length && used + drawn[end]!.length + (end + 1 < drawn.length ? 1 : 0) <= room) {
        used += drawn[end]!.length;
        end += 1;
      }
      return end;
    };
    let top = Math.min(this.tops[q]!, marker);
    while (endOf(top) < marker) top += 1;
    this.tops[q] = top;
    const end = endOf(top);
    return [...(top > 1 ? [`  ↑ ${top - 1} more`] : []), ...drawn.slice(top - 1, end).flat(), ...(end < drawn.length ? [`  ↓ ${drawn.length - end} more`] : [])];
  }
}
