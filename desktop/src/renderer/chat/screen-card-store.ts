// What the card for a question no reader knows shows, and its clicks
// (ScreenCard.tsx). The twin of App/CompanionScreenCard.swift's model.
//
// It follows the live screen while it is on screen: a read when it opens and
// every 2.5 s. A click is the answer, and there is one at a time: main makes a
// fresh read for it and sends its key only when that read shows the rows the
// card showed at the click (shared/prompt/screen-keys.ts). Until the card shows
// what became of it (its key's effect, for 1.6 s at most: a read right after a
// key can still show the old question; or, when nothing went, a new reading),
// another click does nothing at all, so a quick second one never answers the
// next question. A card that goes away or out of sight drops its click, and
// tells main so.

import type { HerdrDesktopBridge } from "../../shared/ipc-contract";
import { sameRows, screenTexts, type ScreenCardPane, type ScreenPress, type ScreenPressResult, type ScreenReadResult } from "../../shared/prompt/screen-keys";
import { readScreenQuestion, shownMark, shownRows, type ScreenQuestion } from "../../shared/prompt/screen-question";

export type ScreenCardBridge = Pick<HerdrDesktopBridge, "readScreenCard" | "pressScreenKey" | "dropScreenCard">;

/** The wait between two reads while the card is on screen. */
export const followMs = 2_500;
/** The waits before each read that looks for a key's effect. */
export const settleMs: readonly number[] = [150, 250, 300, 400, 500];
/** A click this soon after the card's question changed was aimed at the one before it. */
export const holdMs = 500;

export interface ScreenCardClock {
  now(): number;
  sleep(ms: number): Promise<void>;
}

const realClock: ScreenCardClock = { now: () => Date.now(), sleep: (ms) => new Promise((resolve) => setTimeout(resolve, ms)) };

export interface ScreenCardState {
  /** The question as the last read showed it; null before the first one. */
  readonly question: ScreenQuestion | null;
  /** The pane takes keys for it. */
  readonly offersKeys: boolean;
  /** The last read failed. */
  readonly failed: boolean;
  readonly note: string | null;
  /** The key whose click is being checked or sent. */
  readonly sending: ScreenPress | null;
  /** "Show more above" is open. */
  readonly showsAbove: boolean;
  /** Counts the questions shown: the rows' view starts over at each. */
  readonly shownQuestions: number;
}

export const emptyScreenCard: ScreenCardState = {
  question: null,
  offersKeys: false,
  failed: false,
  note: null,
  sending: null,
  showsAbove: false,
  shownQuestions: 0,
};

/** The rows on the card, and the marked one's index. */
export function cardRows(state: ScreenCardState): readonly string[] {
  return state.question === null ? [] : shownRows(state.question, state.showsAbove);
}
export function cardMark(state: ScreenCardState): number | null {
  return state.question === null ? null : shownMark(state.question, state.showsAbove);
}

interface Click {
  readonly press: ScreenPress;
  /** The pane as the page showed it at the click. */
  readonly pane: ScreenCardPane;
  /** The rows the card showed at the click. */
  readonly rows: readonly string[];
  readonly withAbove: boolean;
}

/** The rows' words without the CLI's markers: the same while only the marker moves. */
function rowWords(question: ScreenQuestion): string[] {
  return question.rows.map((row) => row.replace(/[\u276F\u203A>\u25B6\u27A4\u25B8\u25CF\u25CB]/gu, " ").trim());
}

let cards = 0;

/** One card on one pane, agent, question and connection; another of any of them is another card. */
export class ScreenCardModel {
  private current: ScreenCardState = emptyScreenCard;
  private readonly listeners = new Set<() => void>();
  private readonly name = (cards += 1);
  /** Grows when the card's click is dropped: a click and reads from before it count for nothing. */
  private epoch = 0;
  /** Grows each time the card starts or stops following. */
  private run = 0;
  private following = false;
  /** The last click; `pressing`: it is being checked or sent, or its effect waited for. */
  private last: Promise<void> = Promise.resolve();
  private pressing = false;
  /** No click before the card shows this read, or a later one. */
  private needs = 0;
  private readsBegun = 0;
  private readShown = 0;
  private changedAt: number | null = null;
  /** The last text read and what it says: an unchanged screen is not parsed again. */
  private parsed: { readonly text: string; readonly question: ScreenQuestion } | null = null;

  constructor(
    private readonly bridge: ScreenCardBridge,
    /** The pane as the page shows it now; its binding follows Herdr's word on it. */
    private pane: ScreenCardPane,
    private readonly clock: ScreenCardClock = realClock,
  ) {}

  readonly subscribe = (listener: () => void): (() => void) => {
    this.listeners.add(listener);
    return () => this.listeners.delete(listener);
  };

  readonly state = (): ScreenCardState => this.current;

  setPane(pane: ScreenCardPane): void {
    this.pane = pane;
  }

  private set(change: Partial<ScreenCardState>): void {
    const keys = Object.keys(change) as (keyof ScreenCardState)[];
    if (keys.every((key) => Object.is(this.current[key], change[key]))) return;
    this.current = { ...this.current, ...change };
    for (const listener of Array.from(this.listeners)) listener();
  }

  // MARK: following the screen

  /** The card is on screen (true: it reads now, and every 2.5 s) or not (false: no read, and its click is dropped). */
  setOnScreen(onScreen: boolean): void {
    if (onScreen === this.following) return;
    this.following = onScreen;
    this.run += 1;
    if (onScreen) void this.follow(this.run);
    else this.drop();
  }

  private async follow(run: number): Promise<void> {
    while (run === this.run) {
      // A click reads for itself.
      if (!this.pressing) await this.read();
      if (run !== this.run) return;
      await this.clock.sleep(followMs);
    }
  }

  private get visit(): string {
    return `${this.name}.${this.epoch}`;
  }

  /**
   * The click is dropped: no key goes for it, here or in main. The keys stay drawn (a card that comes back into view has
   * not changed its height); its key may have gone before, so the next click waits for a new reading.
   */
  private drop(): void {
    if (this.pressing) {
      this.bridge.dropScreenCard?.(this.visit);
      this.needs = this.readsBegun + 1;
    }
    this.epoch += 1;
    this.pressing = false;
    this.set({ note: null, sending: null });
  }

  toggleAbove(): void {
    this.set({ showsAbove: !this.current.showsAbove });
  }

  /** One fresh read, shown unless a later one already is; null when it failed or the card went away meanwhile. */
  private async read(): Promise<ScreenQuestion | null> {
    const mine = this.epoch;
    const number = (this.readsBegun += 1);
    let result: ScreenReadResult;
    try {
      result = (await this.bridge.readScreenCard?.(this.pane)) ?? { type: "unread" };
    } catch {
      result = { type: "unread" };
    }
    if (mine !== this.epoch || result.type === "paused") return null;
    if (result.type === "unread") {
      this.unread(number);
      return null;
    }
    return this.take(number, result.text, result.keys);
  }

  private unread(number: number): void {
    if (number <= this.readShown) return;
    this.readShown = number;
    this.set({ failed: true, offersKeys: false });
  }

  /** Read `number`'s text, on the card unless a later one already is. */
  private take(number: number, text: string, keys: boolean): ScreenQuestion {
    const question = this.parsed?.text === text ? this.parsed.question : readScreenQuestion(text, this.pane.binding.kind);
    this.parsed = { text, question };
    if (number <= this.readShown) return question;
    this.readShown = number;
    const shown = this.current.question;
    const another = shown !== null && !sameRows(rowWords(shown), rowWords(question));
    if (another) this.changedAt = this.clock.now();
    this.set({
      question,
      offersKeys: question.asks && keys,
      failed: false,
      ...(this.current.note === screenTexts.failed ? { note: null } : {}),
      ...(another ? { shownQuestions: this.current.shownQuestions + 1, showsAbove: false } : {}),
    });
    return question;
  }

  // MARK: clicks

  /** A click on a key: it goes only when a read made for it shows the rows on the card now, and none is under way. */
  click(press: ScreenPress): void {
    if (this.pressing || this.readShown < this.needs || !this.following || !this.current.offersKeys) return;
    if (this.changedAt !== null && this.clock.now() - this.changedAt < holdMs) {
      this.set({ note: screenTexts.changed });
      return;
    }
    this.pressing = true;
    this.last = this.press({ press, pane: this.pane, rows: cardRows(this.current), withAbove: this.current.showsAbove }, this.epoch);
  }

  /** For tests: the last click is done. */
  settled(): Promise<void> {
    return this.last;
  }

  private async press(click: Click, mine: number): Promise<void> {
    await this.go(click, mine);
    if (mine !== this.epoch) return;
    this.pressing = false;
    this.set({ sending: null });
  }

  private async go(click: Click, mine: number): Promise<void> {
    this.set({ note: null, sending: click.press });
    const number = (this.readsBegun += 1);
    let result: ScreenPressResult;
    try {
      const { press, pane, rows, withAbove } = click;
      result = (await this.bridge.pressScreenKey?.({ ...pane, visit: this.visit, press, rows, withAbove })) ?? { type: "unread" };
    } catch {
      result = { type: "unread" };
    }
    if (mine !== this.epoch) return;
    switch (result.type) {
      case "dropped":
        // Main dropped it before its key (the window went out of sight): nothing went, and nothing to say.
        this.pressing = false;
        this.drop();
        return;
      case "unread":
        this.unread(number);
        this.set({ note: screenTexts.failed });
        return;
      case "busy":
      case "refused":
        this.set({ note: result.type === "busy" ? screenTexts.busy : result.note });
        await this.readAgain();
        return;
      case "changed":
        this.take(number, result.text, result.keys);
        this.set({ note: screenTexts.changed });
        return;
      case "unconfirmed":
        this.set({ note: result.note });
        break;
      case "sent":
        break;
    }
    await this.effect(click, mine);
  }

  /** The next click waits for a reading made after this moment. */
  private readAgain(): Promise<ScreenQuestion | null> {
    this.needs = this.readsBegun + 1;
    return this.read();
  }

  /** Waits until the screen shows what the click's key did, or for `settleMs`. */
  private async effect(click: Click, mine: number): Promise<void> {
    for (const wait of settleMs) {
      await this.clock.sleep(wait);
      if (mine !== this.epoch) return;
      const after = await this.readAgain();
      if (mine !== this.epoch) return;
      if (after !== null && !sameRows(shownRows(after, click.withAbove), click.rows)) return;
    }
  }
}
