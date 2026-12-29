// What Chat keeps for the card of Antigravity CLI's questions (the Swift app's CompanionAgyAskPicks): per pane the
// picks, the page on show, the form being sent, and how the last answer ended.
//
// - The pick is the answer. One question with one choice goes to the CLI at the click. Among several, one choice shows
//   the next question; tick boxes wait for Next or Submit; and nothing goes before the last page's Submit, because the
//   CLI takes all answers together. Main's drive then answers the dialog.
// - "Sent your answers" belongs to its own questions: it ends for good with the block it went in, or as soon as
//   anything else on the pane asks. A later permission or trust answer never brings it back.
// - Why an answer stopped stays until the person closes it, answers again, or another question shows.

import { stopBindingOf } from "../../shared/agent-stop";
import type { HerdrDesktopBridge, HostView } from "../../shared/ipc-contract";
import {
  agyAskForm,
  agyAskHasReview,
  agyAskMatch,
  agyAskPickSends,
  agyAskPlan,
  agyAskSameForm,
  type AgyAskForm,
  type AgyAskPage,
  type AgyAskPick,
} from "../../shared/prompt/agy-ask";
import type { AgyAskCall } from "../../shared/prompt/agy-ask-call";
import { agentName } from "../../shared/prompt/card";
import { agyKind, readingAgyAsk, readingMatch, sameFingerprint, type PromptFingerprint } from "../../shared/prompt/matcher";
import { readScreenQuestion } from "../../shared/prompt/screen-question";
import { agyAskKey, type AnswerResult, type PanePrompt } from "../../shared/prompt/view";
import { needsCards, type NeedsCardStore } from "./needs-card-store";

/** Option numbers by question number. */
export type AskPicks = ReadonlyMap<number, readonly number[]>;

/** Why the last answer did not go through, and what the pane showed as it ended. */
interface AskNote {
  readonly text: string;
  readonly form: AgyAskForm | null;
  readonly question: PromptFingerprint | null;
  /** The last key went and the screen did not show it take: the question still shown takes no second answer here. */
  readonly unsure: boolean;
}

interface AskState {
  /** The questions the picks and the page are for. */
  readonly form: AgyAskForm | null;
  readonly picks: AskPicks;
  /** An index into the form's pages, or their count for the picks with Submit. */
  readonly page: number;
  /** An answer is under way: these questions stay on show while the drive moves the dialog. */
  readonly driving: boolean;
  /** The answer went, in this block. */
  readonly sent: { readonly episode: string } | null;
  readonly note: AskNote | null;
}

const empty: AskState = { form: null, picks: new Map(), page: 0, driving: false, sent: null, note: null };

export interface AskCardView {
  readonly form: AgyAskForm;
  readonly picks: AskPicks;
  readonly page: number;
  readonly state: "asking" | "sending" | "sent" | "unsure";
}

export interface AskView {
  /** The card; null when the pane shows none of these questions (or one whose options are hidden, with no call on file). */
  readonly card: AskCardView | null;
  /** Why the last answer stopped. */
  readonly note: string | null;
}

export const noAsk: AskView = { card: null, note: null };

const keyOf = (hostId: string, paneId: string): string => `${hostId}\u0000${paneId}`;

/** The question the pane shows, read whole (Antigravity's dialog with options hidden too); null for none. */
function questionShown(prompt: PanePrompt | null, paneId: string): PromptFingerprint | null {
  if (prompt === null || prompt.reading === null) return null;
  const dialog = readingAgyAsk(prompt.reading);
  return dialog === null ? (readingMatch(prompt.reading)?.fingerprint ?? null) : agyAskMatch(dialog, paneId).fingerprint;
}

/**
 * The screen may be asking something, read or not. After an answer went, main gives no rows for a screen that asks
 * nothing (prompts.ts `observe`); a question the quiet rule does not know (quiet.ts) still counts.
 */
function asksSomething(prompt: PanePrompt, paneId: string): boolean {
  if (questionShown(prompt, paneId) !== null) return true;
  if (prompt.reading?.type !== "unmatched" || prompt.reading.lines.length === 0) return false;
  return !prompt.quiet || readScreenQuestion(prompt.reading.lines.join("\n"), agyKind).asks;
}

export const isPicked = (picks: AskPicks, page: AgyAskPage, option: number): boolean => picks.get(page.number)?.includes(option) === true;
export const isAnswered = (picks: AskPicks, page: AgyAskPage): boolean => (picks.get(page.number)?.length ?? 0) > 0;

const picksList = (picks: AskPicks): AgyAskPick[] => [...picks].filter(([, options]) => options.length > 0).map(([question, options]) => ({ question, options }));

/** Every question of the form has an answer it can take. */
export const canSubmit = (form: AgyAskForm, picks: AskPicks): boolean => agyAskPlan(form.source, picksList(picks)) !== null;

type AskBridge = Pick<HerdrDesktopBridge, "answerPrompt">;

export class AgyAskCards {
  private readonly states = new Map<string, AskState>();
  private readonly listeners = new Set<() => void>();
  private count = 0;

  constructor(private readonly prompts: Pick<NeedsCardStore, "subscribe" | "forPane">) {
    prompts.subscribe(() => this.follow());
  }

  readonly subscribe = (listener: () => void): (() => void) => {
    this.listeners.add(listener);
    return () => this.listeners.delete(listener);
  };

  readonly version = (): number => this.count;

  private changed(): void {
    this.count += 1;
    for (const listener of Array.from(this.listeners)) listener();
  }

  private state(hostId: string, paneId: string): AskState {
    return this.states.get(keyOf(hostId, paneId)) ?? empty;
  }

  private set(hostId: string, paneId: string, state: AskState): void {
    this.states.set(keyOf(hostId, paneId), state);
    this.changed();
  }

  /** Main pushed new readings: what ended, ends for good. */
  private follow(): void {
    let any = false;
    for (const [key, state] of this.states) {
      if (state.driving) continue;
      const [hostId, paneId] = key.split("\u0000") as [string, string];
      const next = this.after(state, this.prompts.forPane(hostId, paneId), paneId);
      if (next === state) continue;
      this.states.set(key, next);
      any = true;
    }
    if (any) this.changed();
  }

  /** The state once the pane shows `prompt`. */
  private after(state: AskState, prompt: PanePrompt | null, paneId: string): AskState {
    if (state.sent !== null && (prompt === null || prompt.episode !== state.sent.episode || asksSomething(prompt, paneId))) return empty;
    const note = state.note;
    const shown = questionShown(prompt, paneId);
    if (note === null || shown === null) return state;
    if (note.question !== null && sameFingerprint(shown, note.question)) return state;
    // Another page of the same questions: the note still says what is left to do there.
    const dialog = readingAgyAsk(prompt?.reading ?? null);
    const form = dialog === null || state.form === null ? null : agyAskForm(dialog, state.form.source.type === "call" ? state.form.source.call : null);
    return form !== null && note.form !== null && agyAskSameForm(form, note.form) ? state : { ...state, note: null };
  }

  /** What Chat shows for the pane: `call` is the one its transcript holds open. */
  view(hostId: string, paneId: string, prompt: PanePrompt | null, call: AgyAskCall | null): AskView {
    const state = this.state(hostId, paneId);
    const note = state.note?.text ?? null;
    if (state.form !== null && (state.driving || state.sent !== null)) {
      return { card: { form: state.form, picks: state.picks, page: state.page, state: state.driving ? "sending" : "sent" }, note };
    }
    const dialog = prompt === null ? null : readingAgyAsk(prompt.reading);
    const form = dialog === null ? null : agyAskForm(dialog, call);
    if (dialog === null || form === null) return { card: null, note };
    const { picks, page } = this.on(state, form);
    const asked = state.note?.question ?? null;
    const unsure = state.note?.unsure === true && asked !== null && sameFingerprint(asked, agyAskMatch(dialog, paneId).fingerprint);
    return { card: { form, picks, page, state: unsure ? "unsure" : "asking" }, note };
  }

  /** How the pane's answer stands, for the message box's note; null while its questions only wait, or none show. */
  answerState(hostId: string, paneId: string, prompt: PanePrompt | null): "sending" | "sent" | "unsure" | null {
    const { driving, sent, note } = this.state(hostId, paneId);
    if (driving) return "sending";
    if (sent !== null) return "sent";
    const shown = note?.unsure === true ? questionShown(prompt, paneId) : null;
    return shown !== null && note?.question != null && sameFingerprint(shown, note.question) ? "unsure" : null;
  }

  /** The picks and the page for `form`; other questions start again. */
  private on(state: AskState, form: AgyAskForm): AskState {
    return state.form !== null && agyAskSameForm(state.form, form) ? { ...state, form } : { ...state, form, picks: new Map(), page: 0 };
  }

  /** A click on an option: marked, then sent where it is the whole answer, or the next question shown after one choice. */
  async pick(bridge: AskBridge, host: HostView, paneId: string, form: AgyAskForm, page: AgyAskPage, option: number): Promise<AnswerResult | null> {
    this.toggle(host.id, paneId, form, page, option);
    if (agyAskPickSends(form)) return this.submit(bridge, host, paneId, form);
    if (!page.isMulti) this.turn(host.id, paneId, form, form.pages.indexOf(page) + 1);
    return null;
  }

  toggle(hostId: string, paneId: string, form: AgyAskForm, page: AgyAskPage, option: number): void {
    const state = this.on(this.state(hostId, paneId), form);
    if (state.driving || !page.options.some((candidate) => candidate.number === option)) return;
    const now = state.picks.get(page.number) ?? [];
    const next = !page.isMulti ? [option] : now.includes(option) ? now.filter((number) => number !== option) : [...now, option].sort((a, b) => a - b);
    this.set(hostId, paneId, { ...state, picks: new Map(state.picks).set(page.number, next) });
  }

  turn(hostId: string, paneId: string, form: AgyAskForm, page: number): void {
    const state = this.on(this.state(hostId, paneId), form);
    if (state.driving) return;
    const last = agyAskHasReview(form) ? form.pages.length : form.pages.length - 1;
    this.set(hostId, paneId, { ...state, page: Math.max(0, Math.min(page, last)) });
  }

  /** The person read why it stopped. */
  dismiss(hostId: string, paneId: string): void {
    this.set(hostId, paneId, { ...this.state(hostId, paneId), note: null });
  }

  /**
   * The picks for `form` go to main, bound to the agent, connection and block `host` and the reading show.
   * Resolves with the outcome, or null when nothing was asked.
   */
  async submit(bridge: AskBridge, host: HostView, paneId: string, form: AgyAskForm): Promise<AnswerResult | null> {
    const state = this.on(this.state(host.id, paneId), form);
    const prompt = this.prompts.forPane(host.id, paneId);
    const asked = questionShown(prompt, paneId);
    if (state.driving || bridge.answerPrompt === undefined || prompt === null || asked === null || !canSubmit(form, state.picks)) return null;
    this.set(host.id, paneId, { ...state, driving: true, sent: null, note: null });
    let result: AnswerResult;
    try {
      result = await bridge.answerPrompt({
        hostId: host.id,
        paneId,
        binding: stopBindingOf(host, paneId, agentName(agyKind)),
        fingerprint: asked,
        episode: prompt.episode,
        key: agyAskKey,
        ask: { call: form.source.type === "call" ? form.source.call : null, picks: picksList(state.picks) },
      });
    } catch (error) {
      result = { type: "refused", note: error instanceof Error ? error.message : String(error) };
    }
    const now = this.prompts.forPane(host.id, paneId);
    if (result.type === "sent") {
      // One question of the screen's own was answered and the next shows: nothing to call sent yet.
      const sent: AskState = { ...state, driving: false, sent: { episode: now?.episode ?? prompt.episode }, note: null };
      this.set(host.id, paneId, result.moved === true ? empty : this.after(sent, now, paneId));
      return result;
    }
    const dialog = now === null ? null : readingAgyAsk(now.reading);
    this.set(host.id, paneId, {
      ...state,
      driving: false,
      note: {
        text: result.note,
        form: dialog === null ? null : agyAskForm(dialog, form.source.type === "call" ? form.source.call : null),
        question: questionShown(now, paneId),
        unsure: result.type === "unsettled",
      },
    });
    return result;
  }
}

export const agyAskCards = new AgyAskCards(needsCards);
