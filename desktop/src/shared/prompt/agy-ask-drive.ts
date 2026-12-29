// Answers Antigravity CLI's question dialog key by key: a fresh read of the screen after each key, and no key on a
// screen that is not the expected one (the Swift twin is Sources/HerdrKit/AntigravityAskDrive.swift, with the outcomes'
// words from App/CompanionAgyAskCard.swift).
//
// Keys, as seen live on CLI 1.6.2: a digit picks an option of a single choice and goes to the next question (on the
// last one it submits them all), space toggles the marked box, left and right go between questions keeping the answers,
// up and down move the marker. A digit goes only when the option it picks is drawn on the read just made and the marker
// is not on the write-in row. Not seen live, so never relied on: a digit on a tick-box question, anything on the
// write-in row, Esc. Enter goes only where the CLI's own hint names it.
//
// Two rules the phone does not have yet:
// - an earlier question seen again while the answer goes must hold the same picks as when it was last seen or set;
//   else nothing more goes, and the card says which question to check;
// - after the last key, a screen with any part of the dialog left on it (its title, a "Question N/M:" row, one of its
//   options) is not a success.

import {
  agyAskDialog,
  agyAskExpects,
  agyAskIsLast,
  agyAskIsMulti,
  agyAskMarker,
  agyAskOption,
  agyAskOptionCount,
  agyAskPartLeft,
  agyAskPicked,
  agyAskSameQuestion,
  type AgyAskDialog,
  type AgyAskPlan,
} from "./agy-ask";
import { outcomeOf } from "./answerer";
import { agyQuestion, agyTrace } from "./matcher";
import { readable } from "./quiet";

export type AgyAskStop =
  /** The screen is not the question the person answered. */
  | { readonly why: "changed" }
  /** A key showed no effect. */
  | { readonly why: "noEffect" }
  /** The screen shows another answer than the one picked. */
  | { readonly why: "notAsPicked" }
  /** An earlier question, not on the card, has no answer. */
  | { readonly why: "earlierUnanswered"; readonly question: number }
  /** Another question's picks are not what they were when last seen. */
  | { readonly why: "earlierChanged"; readonly question: number }
  /** Tick boxes on the last question, and the hint does not name the key that submits. */
  | { readonly why: "submitKeyUnknown" }
  /** An option past the ninth, and the hint does not name the key that picks it. */
  | { readonly why: "pickKeyUnknown" }
  /** The caller's gate closed (the connection, the agent, typing in the Terminal). */
  | { readonly why: "withdrawn" }
  | { readonly why: "unread" };

export type AgyAskEnd =
  /** The dialog is gone after the last key. */
  | { readonly type: "submitted" }
  /** The screen's one question is answered, and the next one shows. */
  | { readonly type: "moved" }
  /** The last key went, and the dialog did not go. */
  | { readonly type: "unsettled" }
  | { readonly type: "stopped"; readonly stop: AgyAskStop }
  /** A key's send failed: it may have gone. */
  | { readonly type: "failed"; readonly error: unknown };

export interface AgyAskRun {
  readonly end: AgyAskEnd;
  /** The keys that went, in order (the last one maybe not, when its send failed). */
  readonly keys: readonly string[];
  /** The last read's text; null when none came. */
  readonly screen: string | null;
  /** The key that submits every answer was sent, or its send failed. */
  readonly isSubmitting: boolean;
}

export interface AgyAskDriveIO {
  /** The pane's screen as its card is read. */
  read(): Promise<string>;
  send(key: string): Promise<void>;
  /** The wait before each read after a key. */
  settle(): Promise<void>;
  /** Asked right before every key, nothing awaited between: false sends nothing more. */
  maySend(): boolean;
}

/** The reads after a key, at most, for it to show. */
export const agyAskSettleReads = 10;
/** More keys than any real dialog takes. */
export const agyAskMaxKeys = 400;

class Halt extends Error {
  constructor(readonly end: AgyAskEnd) {
    super(end.type);
  }
}

const stop = (why: AgyAskStop): Halt => new Halt({ type: "stopped", stop: why });
const changed = (): Halt => stop({ why: "changed" });
const same = (a: AgyAskDialog, b: AgyAskDialog): boolean => JSON.stringify(a) === JSON.stringify(b);
/** The ticks both reads draw are the same. */
const sameTicks = (a: AgyAskDialog, b: AgyAskDialog): boolean => b.options.every((option) => (agyAskOption(a, option.number)?.tick ?? option.tick) === option.tick);

class Drive {
  readonly keys: string[] = [];
  screen: string | null = null;
  isSubmitting = false;
  /** Each question as last seen, or as last set here. */
  private readonly pages = new Map<number, AgyAskDialog>();

  constructor(
    private readonly io: AgyAskDriveIO,
    private readonly plan: AgyAskPlan,
  ) {}

  /** The whole answer. */
  async all(): Promise<AgyAskEnd> {
    try {
      this.screen = await this.io.read();
    } catch {
      throw stop({ why: "unread" });
    }
    let now = agyAskDialog(this.screen);
    if (now === null || !agyAskExpects(this.plan, now)) throw changed();
    this.pages.set(now.number, now);
    const source = this.plan.source;
    if (source.type === "call") {
      while (now.number > 1) now = await this.go(-1, now);
      while (!agyAskIsLast(now)) now = await this.answer(now);
      return this.submit(now);
    }
    if (now.number !== source.dialog.number) throw changed();
    if (!agyAskIsLast(now)) {
      await this.answer(now);
      return { type: "moved" };
    }
    // The earlier questions are not on this card: each must show an answer before all of them go.
    while (now.number > 1) {
      now = await this.go(-1, now);
      if (!now.options.some(agyAskPicked)) throw stop({ why: "earlierUnanswered", question: now.number });
    }
    while (!agyAskIsLast(now)) now = await this.go(1, now);
    return this.submit(now);
  }

  /** Answers a question that is not the last, reads the answer on the screen, and leaves the next one showing. */
  private async answer(from: AgyAskDialog): Promise<AgyAskDialog> {
    const wanted = this.plan.picks.get(from.number) ?? new Set<number>();
    const isMulti = agyAskIsMulti(from);
    if (isMulti === null) throw changed();
    if (isMulti) return this.go(1, await this.setBoxes(wanted, from));
    const pick = [...wanted][0];
    if (pick === undefined) throw changed();
    let now = await this.bring(pick, from);
    if (agyAskOption(now, pick)?.tick !== "picked") {
      const picked = await this.pickKey(pick, now);
      now = await this.press(picked.key, picked.now, (next) => next.number === from.number + 1);
      this.seen(now);
      // Back to see it took, then on.
      now = await this.bring(pick, await this.press("Left", now, (next) => next.number === from.number));
    }
    if (agyAskOption(now, pick)?.tick !== "picked") throw stop({ why: "notAsPicked" });
    this.pages.set(now.number, now);
    return this.go(1, now);
  }

  /** The last question: its answer's key submits them all (a single choice), or Enter does once its boxes are set. */
  private async submit(from: AgyAskDialog): Promise<AgyAskEnd> {
    const wanted = this.plan.picks.get(from.number);
    const isMulti = agyAskIsMulti(from);
    if (!agyAskIsLast(from) || isMulti === null || wanted === undefined) throw changed();
    let now = from;
    let key = "Enter";
    if (isMulti) {
      now = await this.setBoxes(wanted, now);
      if (agyAskOption(now, agyAskMarker(now))?.isWriteIn === true) now = await this.step(-1, now);
      if (!now.hint.includes("enter submit")) throw stop({ why: "submitKeyUnknown" });
    } else {
      const pick = [...wanted][0];
      if (pick === undefined) throw changed();
      const picked = await this.pickKey(pick, await this.bring(pick, now));
      now = picked.now;
      key = picked.key;
    }
    const before = this.screen ?? "";
    await this.sendKey(key, true);
    for (let read = 0; read < agyAskSettleReads; read += 1) {
      const text = await this.readAfter();
      if (text === null || !readable(text)) continue;
      this.screen = text;
      const dialog = agyAskDialog(text);
      if (dialog !== null) {
        if (agyAskExpects(this.plan, dialog)) continue;
        return { type: "unsettled" };
      }
      // Part of the dialog still drawn proves nothing.
      if (agyAskPartLeft(text, now, before)) continue;
      // Another question of the CLI's is proof too; the end of one this cannot read is not.
      if (agyQuestion(text, "") !== null || !agyTrace(text)) return { type: "submitted" };
    }
    return { type: "unsettled" };
  }

  /**
   * The key that picks `pick`, drawn on the read just made: its digit, or, past nine rows (a digit might wait for a
   * second one), the marker moved onto it and Enter where the hint names it.
   */
  private async pickKey(pick: number, from: AgyAskDialog): Promise<{ readonly key: string; readonly now: AgyAskDialog }> {
    if (agyAskOption(from, pick)?.isWriteIn !== false) throw changed();
    if (agyAskOptionCount(from) <= 9) return { key: String(pick), now: from };
    let now = from;
    while (agyAskMarker(now) !== pick) now = await this.step(pick > agyAskMarker(now) ? 1 : -1, now);
    if (!now.hint.includes(agyAskIsLast(now) ? "enter submit" : "enter select")) throw stop({ why: "pickKeyUnknown" });
    return { key: "Enter", now };
  }

  /** Moves the marker until option `number` is drawn and the marker is off the write-in row. */
  private async bring(number: number, from: AgyAskDialog): Promise<AgyAskDialog> {
    let now = from;
    while (agyAskOption(now, number) === null || agyAskOption(now, agyAskMarker(now))?.isWriteIn === true) {
      now = await this.step(number > agyAskMarker(now) ? 1 : -1, now);
    }
    return now;
  }

  /** Sets every box to its wanted state, looking at each one, hidden ones brought into view. */
  private async setBoxes(wanted: ReadonlySet<number>, from: AgyAskDialog): Promise<AgyAskDialog> {
    let now = from;
    const seen = new Map<number, boolean>();
    const numbers = Array.from({ length: agyAskOptionCount(from) - 1 }, (_, at) => at + 1);
    for (;;) {
      for (const option of now.options) {
        if (option.isWriteIn) continue;
        const isOn = option.tick === "on";
        // A box nobody here touched changed: someone else is answering.
        if (seen.has(option.number) && seen.get(option.number) !== isOn) throw changed();
        seen.set(option.number, isOn);
      }
      const marker = agyAskMarker(now);
      const wrong = numbers.find((number) => seen.has(number) && seen.get(number) !== wanted.has(number));
      const target = wrong ?? numbers.find((number) => !seen.has(number));
      if (target === undefined) {
        this.pages.set(now.number, now);
        return now;
      }
      if (wrong === undefined || marker !== wrong) {
        now = await this.step(target > marker ? 1 : -1, now);
        continue;
      }
      // It counts only on the question it was sent on: another question's marker and tick may look the same.
      const number = now.number;
      const tick = wanted.has(wrong) ? "on" : "off";
      now = await this.press("Space", now, (next) => next.number === number && agyAskMarker(next) === wrong && agyAskOption(next, wrong)?.tick === tick);
      seen.set(wrong, wanted.has(wrong));
    }
  }

  /** The marker one option down (1) or up (-1). */
  private step(way: 1 | -1, from: AgyAskDialog): Promise<AgyAskDialog> {
    const target = agyAskMarker(from) + way;
    if (target < 1 || target > agyAskOptionCount(from)) throw changed();
    return this.press(way > 0 ? "Down" : "Up", from, (now) => now.number === from.number && agyAskMarker(now) === target && sameTicks(from, now));
  }

  /** The next question (1) or the one before (-1), with the picks it had when last seen. */
  private async go(way: 1 | -1, from: AgyAskDialog): Promise<AgyAskDialog> {
    const now = await this.press(way > 0 ? "Right" : "Left", from, (next) => next.number === from.number + way);
    this.seen(now);
    return now;
  }

  /**
   * A question on show: seen before, its picks must be what they were. The questions a screen's card does not hold are
   * known by those reads alone, so there every option seen before must be seen again, with the same words and tick. A
   * question that is only the next one to show (the screen's card answers one alone) is nobody's answer yet.
   */
  private seen(now: AgyAskDialog): void {
    const source = this.plan.source;
    const was = this.pages.get(now.number);
    if (was !== undefined && (source.type === "call" || agyAskIsLast(source.dialog))) {
      const isAsWas = sameTicks(was, now) && (source.type === "call" || (agyAskSameQuestion(was, now) && was.options.every((option) => agyAskOption(now, option.number) !== null)));
      if (!isAsWas) throw stop({ why: "earlierChanged", question: now.number });
    }
    this.pages.set(now.number, now);
  }

  /**
   * One key, then reads until `took`: the screen before the key and a partly drawn one are waited on; any other dialog
   * ends the drive.
   */
  private async press(key: string, from: AgyAskDialog, took: (now: AgyAskDialog) => boolean): Promise<AgyAskDialog> {
    await this.sendKey(key, false);
    let last: AgyAskDialog | null = null;
    for (let read = 0; read < agyAskSettleReads; read += 1) {
      const text = await this.readAfter();
      if (text === null) continue;
      this.screen = text;
      last = agyAskDialog(text);
      if (last === null) continue;
      if (!agyAskExpects(this.plan, last)) throw changed();
      if (took(last)) return last;
      if (!same(last, from)) throw changed();
    }
    throw last === null ? changed() : stop({ why: "noEffect" });
  }

  /** One read after a key; null when it failed. */
  private async readAfter(): Promise<string | null> {
    await this.io.settle();
    try {
      return await this.io.read();
    } catch {
      return null;
    }
  }

  private async sendKey(key: string, submits: boolean): Promise<void> {
    if (this.keys.length >= agyAskMaxKeys) throw stop({ why: "noEffect" });
    if (!this.io.maySend()) throw stop({ why: "withdrawn" });
    this.keys.push(key);
    this.isSubmitting = submits;
    try {
      await this.io.send(key);
    } catch (error) {
      throw new Halt({ type: "failed", error });
    }
  }
}

/** Answers `plan` on the dialog the pane shows. Never throws: every way it ends is in the result. */
export async function driveAgyAsk(plan: AgyAskPlan, io: AgyAskDriveIO): Promise<AgyAskRun> {
  const drive = new Drive(io, plan);
  let end: AgyAskEnd;
  try {
    end = await drive.all();
  } catch (error) {
    end = error instanceof Halt ? error.end : { type: "failed", error };
  }
  return { end, keys: drive.keys, screen: drive.screen, isSubmitting: drive.isSubmitting };
}

// MARK: how it ended, for the card

export type AgyAskOutcome =
  /** Every answer went, and the dialog is gone. */
  | { readonly type: "sent" }
  /** The one question is answered, and the CLI shows the next. */
  | { readonly type: "moved" }
  /** The last key went, or may have, and nothing shows that it took. */
  | { readonly type: "unsettled"; readonly note: string }
  /** No key went: the screen shows something else. */
  | { readonly type: "changed" }
  /** No key went: the pane could not be read. */
  | { readonly type: "unread" }
  /** No key went: the caller's gate closed. */
  | { readonly type: "withdrawn" }
  /** It stopped, and the note says what happened and what is left to do. */
  | { readonly type: "refused"; readonly note: string };

const finishThere = "Nothing more was sent. Finish it in the Terminal.";

export const agyAskTexts = {
  /** The sent answers, as the card's label. */
  label: "your answers",
  unsettled: "The last key was sent, but the screen does not show that it took. Check in the Terminal.",
  maybeSent: "The last key may not have arrived, so your answers may not be sent. Check in the Terminal.",
  unconfirmed: `Stopped: the Mac did not confirm a key. ${finishThere}`,
  refused: (reason: string) => `Stopped part way: ${reason}. ${finishThere}`,
  /** `reason`: what closed the caller's gate, in the caller's words. */
  withdrawn: (reason: string | null) => `Stopped part way: ${reason ?? "the connection or the agent changed"}. ${finishThere}`,
  typed: "there was typing in its Terminal",
} as const;

export function agyAskStopText(stopped: AgyAskStop, reason: string | null = null): string {
  switch (stopped.why) {
    case "changed":
      return `Stopped: the screen no longer shows the question you answered. ${finishThere}`;
    case "noEffect":
      return `Stopped: a key had no effect on the screen. ${finishThere}`;
    case "notAsPicked":
      return `Stopped: the screen shows another answer than the one you picked. ${finishThere}`;
    case "earlierUnanswered":
      return `Not submitted: question ${stopped.question} has no answer yet. ${finishThere}`;
    case "earlierChanged":
      return `Not submitted: the answer to question ${stopped.question} changed while yours were being sent. Check question ${stopped.question} in the Terminal, then submit there.`;
    case "submitKeyUnknown":
      return `Your answers are set but not submitted: the screen does not name the key that submits them. ${finishThere}`;
    case "pickKeyUnknown":
      return `Not submitted: the screen does not name the key that picks your answer. ${finishThere}`;
    case "withdrawn":
      return agyAskTexts.withdrawn(reason);
    case "unread":
      return `Stopped: the screen could not be read. ${finishThere}`;
  }
}

/** The drive's end as the card shows it. `reason`: what closed the caller's gate, when it did. */
export function agyAskOutcome(run: AgyAskRun, reason: string | null = null): AgyAskOutcome {
  const { end } = run;
  switch (end.type) {
    case "submitted":
      return { type: "sent" };
    case "moved":
      return { type: "moved" };
    case "unsettled":
      return { type: "unsettled", note: agyAskTexts.unsettled };
    case "failed": {
      const sent = outcomeOf(end.error);
      if (sent.type === "refused") return { type: "refused", note: run.keys.length > 1 ? agyAskTexts.refused(sent.reason) : `Not sent: ${sent.reason}` };
      // Before the key that submits, a lost reply leaves the dialog waiting: said, and free to answer again.
      return run.isSubmitting ? { type: "unsettled", note: agyAskTexts.maybeSent } : { type: "refused", note: agyAskTexts.unconfirmed };
    }
    case "stopped":
      if (run.keys.length === 0 && (end.stop.why === "changed" || end.stop.why === "unread" || end.stop.why === "withdrawn")) return { type: end.stop.why };
      return { type: "refused", note: agyAskStopText(end.stop, reason) };
  }
}
