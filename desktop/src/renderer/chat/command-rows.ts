// A command line you typed in the Chat box (`/model
// opus`) shows in Chat as a small command row (its chip), never as a bubble of
// yours: the transcript never shows a command as your message, so a bubble would
// wait as "Queued" for nothing. Per pane, renderer-wide, the newest three; a
// refused one leaves no row (the box keeps it with the note).
//
// Its answer: what the command printed is a row of the transcript's
// (`isCommandRow`); once that row shows, the command's own row goes, so the two
// read as one. An Antigravity CLI or Codex command's answer read off the screen
// shows under its chip, in memory only. A chip never outlives its answer: a chip
// with an answer stays with it until a newer turn starts, the pane's session
// changes, the next message or command is accepted, Chat leaves the pane, or its
// ten minutes end. A chip with no answer goes at the first of those or 30 s after
// it turned "Command sent", never while its answer is still being read.

import { commandRowToolName, isCommandRow, type ChatTimeline, type ChatToolCall, type ChatTurn } from "../../shared/chat/model";
import type { AgyCommandAnswer } from "../../shared/agy-input";
import type { SendReceipt } from "../../shared/ipc-contract";

export const commandRowLimit = 3;
/** A chip with its answer (and one still "Sending…") shows at most this long after it was sent. */
export const commandRowMs = 10 * 60_000;
/** A chip with no answer shows at most this long after it turned "Command sent" (while its answer is not being read). */
export const commandQuietMs = 30_000;
/**
 * An answer read still out this long after "Command sent" counts as ended (main bounds its reads at 10 s and an
 * Antigravity CLI view's closing at its own 10 s; one a newer send dropped tells nothing).
 */
export const commandReadMs = 60_000;
/** An output row this long (seconds) before its command was sent may still be its answer: the agent's clock and this one's differ a little. */
export const commandAnswerSlack = 60;
/**
 * A turn first seen after a command was sent, which started at most this long (seconds) before the send by its own
 * clock and had not ended by then, still counts as newer (the agent's clock and this one's differ a little). One that
 * ended before the send is history, whatever its start.
 */
export const commandTurnAllowance = 5;

export interface CommandRow {
  readonly id: string;
  readonly text: string;
  readonly state: "sending" | "sent";
  readonly at: number;
  /** When it turned "Command sent". */
  readonly sentAt?: number;
  /** In-memory screen answer read after an Antigravity CLI or Codex slash command (never persisted). */
  readonly answer?: AgyCommandAnswer;
  /** Main-process id of the background answer read for this command row. */
  readonly answerId?: string;
  /** Active Chat open epoch when this command was sent; a late answer after Chat closes is dropped. */
  readonly chatEpoch?: number | null;
  /** The last turn's anchor when the command was sent; a newer turn retires its answer. */
  readonly turnAnchor?: string | null;
  /** The pane's session as its Chat last knew it when the command was sent (null: none known yet). */
  readonly session?: string | null;
  /** The transcript rows that could answer a command (output rows, and messages) already there when it was sent. */
  readonly seen?: readonly string[];
}

/** Screen-backed commands can be shown even when their session has no transcript yet. */
export function showsUnavailableCommands(kind: string | null | undefined, commandCount: number): boolean {
  return readsCommandScreen(kind) && commandCount > 0;
}

function readsCommandScreen(kind: string | null | undefined): boolean {
  kind = kind?.toLowerCase();
  return kind === "agy" || kind === "codex";
}

/** Offers the terminal for a sent command with missing output or an open view. */
export function commandShowsTerminal(row: CommandRow, kind: string | null | undefined): boolean {
  return (row.answer?.kind === "view" && row.answer.stillOpen) ||
    row.answer?.kind === "none" ||
    (row.state === "sent" && readsCommandScreen(kind) && !hasShownCommandAnswer(row.answer));
}

/** Whether `answer` carries text shown under its chip (outcome a or b). */
export function hasShownCommandAnswer(answer: AgyCommandAnswer | undefined): answer is Extract<AgyCommandAnswer, { readonly kind: "view" | "inline" }> {
  return answer !== undefined && (answer.kind === "view" || answer.kind === "inline") && answer.text !== "";
}

/** Whether `row`'s answer is still being read: an answer read was bound to it and nothing came within `commandReadMs`. */
export function readingCommandAnswer(row: CommandRow, now: number): boolean {
  return row.state === "sent" && row.answerId !== undefined && row.answer === undefined && now - (row.sentAt ?? row.at) < commandReadMs;
}

/** Until when `row` shows (ms), by its own clock: "Sending…" and a chip with its answer, ten minutes; else 30 s or its read. */
function commandRowEnd(row: CommandRow): number {
  if (row.state === "sending" || hasShownCommandAnswer(row.answer)) return row.at + commandRowMs;
  const sentAt = row.sentAt ?? row.at;
  const quiet = sentAt + commandQuietMs;
  return row.answerId !== undefined && row.answer === undefined ? Math.max(quiet, sentAt + commandReadMs) : quiet;
}

/** Whether `row` shows at `now`. */
export function commandRowShown(row: CommandRow, now: number): boolean {
  if (row.state === "sending" || hasShownCommandAnswer(row.answer)) return now - row.at < commandRowMs;
  return now - (row.sentAt ?? row.at) < commandQuietMs || readingCommandAnswer(row, now);
}

/** The last turn's stable anchor for retiring in-memory command answers on a newer turn. */
export function commandTurnAnchor(turns: readonly ChatTurn[]): string | null {
  const turn = turns.at(-1);
  return turn === undefined ? null : JSON.stringify([turn.startedAt, turn.items[0]?.value.id ?? null]);
}

/**
 * True when `timeline` shows a newer turn than the one on screen when `row` was sent. With no turn on screen then (none
 * yet, or the timeline not loaded), only a turn that started after the send counts, by its own times: one with no
 * start time, or one that ended before the send (history loaded late), never does; one that started up to
 * `commandTurnAllowance` before it does only when it had not ended by the send.
 */
export function hasNewerTurn(row: Pick<CommandRow, "at" | "turnAnchor">, timeline: Pick<ChatTimeline, "turns">): boolean {
  const last = timeline.turns.at(-1);
  if (last === undefined) return false;
  const current = commandTurnAnchor(timeline.turns);
  if (row.turnAnchor !== undefined && row.turnAnchor !== null) return current !== row.turnAnchor;
  const sent = row.at / 1000;
  if (last.startedAt === null) return false;
  if (last.endedAt !== null && last.endedAt !== undefined && last.endedAt <= sent) return false;
  if (last.startedAt >= sent) return true;
  return last.startedAt >= sent - commandTurnAllowance && (last.endedAt === null || last.endedAt === undefined || last.endedAt > sent);
}

/** The ids of `timeline`'s rows that could answer a command: Claude Code's command output rows, and messages. */
function answerRowIds(timeline: Pick<ChatTimeline, "turns">): string[] {
  const ids: string[] = [];
  for (const turn of timeline.turns) {
    for (const item of turn.items) {
      if ((item.type === "toolCall" && isCommandRow(item.value)) || item.type === "user") ids.push(item.value.id);
    }
  }
  return ids;
}

/** Builds a Claude Code command output row (`ToolRow`) for an in-memory command answer. */
export function commandAnswerCall(row: CommandRow): ChatToolCall | null {
  if (!hasShownCommandAnswer(row.answer)) return null;
  return {
    id: `cmd-ans-${row.id}`,
    toolName: commandRowToolName,
    kind: "bash",
    target: row.text,
    state: "ok",
    resultSummary: null,
    detail: { type: "text", text: row.answer.text },
    time: null,
    finishedAt: null,
    program: null,
    moreCalls: 0,
    isUserShell: true,
  };
}

export class CommandRows {
  private readonly rows = new Map<string, CommandRow[]>();
  private readonly anchors = new Map<string, string | null>();
  /** Each pane's transcript rows that could answer a command, as its Chat last saw them. */
  private readonly answerRows = new Map<string, readonly string[]>();
  /** Each pane's last known session as its Chat saw it (a replacement by another retires the pane's chips). */
  private readonly sessions = new Map<string, string>();
  private readonly openChats = new Map<string, number>();
  /** Events may arrive before the invoke receipt. Keep them only for the currently sending row and Chat epoch. */
  private readonly earlyAnswers = new Map<string, { rowId: string; answers: Map<string, AgyCommandAnswer> }>();
  private readonly listeners = new Set<() => void>();
  private next = 0;
  private nextEpoch = 0;
  private revision = 0;

  constructor(private readonly clock: () => number = Date.now) {}

  subscribe = (listener: () => void): (() => void) => {
    this.listeners.add(listener);
    return () => this.listeners.delete(listener);
  };

  version = (): number => this.revision;

  private changed(): void {
    this.revision += 1;
    for (const listener of Array.from(this.listeners)) listener();
  }

  /** Keeps only `key`'s rows `keep` says yes to; tells the page when any went. */
  private retain(key: string, keep: (row: CommandRow) => boolean): void {
    const rows = this.rows.get(key);
    if (rows === undefined) return;
    const kept = rows.filter(keep);
    if (kept.length === rows.length) return;
    if (kept.length === 0) this.rows.delete(key);
    else this.rows.set(key, kept);
    this.changed();
  }

  /** Marks Chat for `key` open and returns its session epoch so late answers after close are dropped. */
  openChat(key: string): number {
    this.earlyAnswers.delete(key);
    this.nextEpoch += 1;
    const epoch = this.nextEpoch;
    this.openChats.set(key, epoch);
    return epoch;
  }

  /**
   * Chat for `key` leaves the pane (only if `epoch` still matches): every chip of the pane goes with its answer, so
   * coming back shows none from before; a send still on its way finds no row to mark.
   */
  closeChat(key: string, epoch?: number, _now?: number): void {
    if (epoch !== undefined && this.openChats.get(key) !== epoch) return;
    this.openChats.delete(key);
    this.earlyAnswers.delete(key);
    this.sessions.delete(key);
    this.answerRows.delete(key);
    this.retain(key, () => false);
  }

  /** Tracks the pane's current tail turn; once a newer turn starts, every chip sent before it goes (with its answer). */
  observeTimeline(key: string, timeline: Pick<ChatTimeline, "turns">, _now?: number): void {
    this.anchors.set(key, commandTurnAnchor(timeline.turns));
    this.answerRows.set(key, answerRowIds(timeline));
    this.retain(key, (row) => row.state === "sending" || !hasNewerTurn(row, timeline));
  }

  /**
   * Tracks the pane's session. Only a replacement retires chips: from one known session to another, every chip sent
   * under the one before goes (with its answer), and one still "Sending…" goes at its receipt. The first session the
   * pane names (none known before) is the one its chips were sent under; a snapshot naming none (an agent briefly
   * gone, a reconnect) changes nothing, so the same session again is no change.
   */
  observeSession(key: string, session: string | null): void {
    if (session === null) return;
    const before = this.sessions.get(key);
    this.sessions.set(key, session);
    if (before === undefined) {
      const rows = this.rows.get(key);
      if (rows !== undefined && rows.some((row) => row.session === null)) {
        this.rows.set(key, rows.map((row) => (row.session === null ? { ...row, session } : row)));
      }
      return;
    }
    if (before !== session) this.retain(key, (row) => row.state === "sending" || row.session === session);
  }

  /**
   * The pane's Chat shows its conversation cleared (`cleared`: the update's cleared session, null for none) after a
   * `/clear` from the box to a Codex pane: the cleared line is that command's answer, so every `/clear` chip of the
   * pane already sent goes (never left under the line as "Command sent", offering the terminal). Its answer read, if
   * still out, finds no chip. Nothing else changes.
   */
  observeCleared(key: string, cleared: string | null): void {
    if (cleared === null) return;
    this.retain(key, (row) => row.state === "sending" || squeezed(row.text) !== "/clear");
  }

  /** A command on its way: its row's id. */
  add(key: string, text: string, now: number = this.clock(), turnAnchor?: string | null): string {
    this.earlyAnswers.delete(key);
    this.next += 1;
    const id = `command-${this.next}`;
    const anchor = turnAnchor !== undefined ? turnAnchor : (this.anchors.get(key) ?? null);
    const chatEpoch = this.openChats.get(key) ?? null;
    const session = this.sessions.get(key) ?? null;
    const seen = this.answerRows.get(key) ?? [];
    const rows = [...(this.rows.get(key) ?? []), { id, text: text.trim(), state: "sending" as const, at: now, turnAnchor: anchor, chatEpoch, session, seen }];
    this.rows.set(key, rows.slice(-commandRowLimit));
    this.changed();
    return id;
  }

  /**
   * Marks `id` as sent ("Command sent" from `now`), takes away every other chip of `key` already sent (the next
   * command accepted retires them with their answers), and optionally binds `answerId` (async) or `answer` (sync).
   * One sent under a session the pane has since replaced goes at once instead (its chip would be the old session's).
   */
  sent(key: string, id: string, answer?: AgyCommandAnswer, answerId?: string, now: number = this.clock()): void {
    const rows = this.rows.get(key);
    if (rows === undefined || !rows.some((row) => row.id === id)) return;
    const current = this.sessions.get(key);
    const next: CommandRow[] = [];
    for (const row of rows) {
      if (row.id === id) {
        if (row.session !== null && row.session !== undefined && current !== undefined && row.session !== current) continue;
        next.push({
          ...row,
          state: "sent",
          sentAt: now,
          ...(answer === undefined ? {} : { answer }),
          ...(answerId === undefined ? {} : { answerId }),
        });
      } else if (row.state === "sending") {
        next.push(row);
      }
    }
    this.rows.set(key, next);
    const early = this.earlyAnswers.get(key);
    if (early?.rowId === id) {
      this.earlyAnswers.delete(key);
      const buffered = answerId === undefined ? undefined : early.answers.get(answerId);
      if (buffered !== undefined && answerId !== undefined && this.applyAnswer(key, answerId, buffered)) return;
    }
    this.changed();
  }

  /**
   * Delivers an asynchronous background answer to the matching chip only if Chat for `key` is still open on the same
   * epoch and the chip still exists. A receipt can bind a buffered answer to the same pending row.
   */
  applyAnswer(key: string, answerId: string, answer: AgyCommandAnswer): boolean {
    const currentEpoch = this.openChats.get(key);
    if (currentEpoch === undefined) return false;
    const rows = this.rows.get(key);
    if (rows === undefined) return false;
    const index = rows.findIndex((row) => row.answerId === answerId && row.state === "sent" && row.chatEpoch === currentEpoch);
    if (index < 0) {
      const pending = rows.findLast((row) => row.state === "sending" && row.chatEpoch === currentEpoch);
      if (pending === undefined) return false;
      const early = this.earlyAnswers.get(key);
      const answers = early?.rowId === pending.id ? early.answers : new Map<string, AgyCommandAnswer>();
      if (answers.size === commandRowLimit) answers.delete(answers.keys().next().value!);
      answers.set(answerId, answer);
      this.earlyAnswers.set(key, { rowId: pending.id, answers });
      return false;
    }
    const target = rows[index]!;
    // A chip whose time ended is gone, drawn again or not.
    if (!commandRowShown(target, this.clock())) return false;
    const currentAnchor = this.anchors.get(key);
    if (target.turnAnchor !== undefined && target.turnAnchor !== null && currentAnchor !== undefined && currentAnchor !== target.turnAnchor) {
      return false;
    }
    const next = rows.slice();
    next[index] = { ...target, answer };
    this.rows.set(key, next);
    this.changed();
    return true;
  }

  failed(key: string, id: string): void {
    if (this.earlyAnswers.get(key)?.rowId === id) this.earlyAnswers.delete(key);
    this.retain(key, (row) => row.id !== id);
  }

  /**
   * The next message to `key` was accepted: every chip of the pane already sent goes with its answer (and pending
   * async answer ids are dropped with them).
   */
  clearAnswers(key: string, _now?: number): void {
    this.earlyAnswers.delete(key);
    this.retain(key, (row) => row.state === "sending");
  }

  /** When the next of `key`'s chips shown at `now` goes by its time (ms), or null: the page draws again then. */
  nextEnd(key: string, now: number = this.clock()): number | null {
    const ends = this.forPane(key, now).map(commandRowEnd);
    return ends.length === 0 ? null : Math.min(...ends);
  }

  /** The pane's rows shown now, oldest first (commandRowShown); one whose time ended is not, and never comes back. */
  forPane(key: string, now: number = this.clock()): CommandRow[] {
    const rows = this.rows.get(key) ?? [];
    const shown = rows.filter((row) => commandRowShown(row, now));
    // A chip whose time ended is gone for good (a late answer finds no chip); nothing drawn changes, so no one is told.
    if (shown.length !== rows.length) {
      if (shown.length === 0) this.rows.delete(key);
      else this.rows.set(key, shown);
    }
    return shown;
  }

  clear(): void {
    this.rows.clear();
    this.anchors.clear();
    this.answerRows.clear();
    this.sessions.clear();
    this.openChats.clear();
    this.earlyAnswers.clear();
    this.changed();
  }
}

export const commandRows = new CommandRows();

/** A command line as compared: its runs of white space as one space, trimmed. */
const squeezed = (text: string): string => text.trim().split(/\s+/).join(" ");

/**
 * `rows` without those the timeline answered: each command row with a sent
 * state takes the oldest output row (`isCommandRow`), and when `matchUserMessages`
 * is true (Antigravity CLI panes only) the person's own message (`user`, such as
 * `/compact` recorded in the conversation file), of the same command line not yet
 * taken and timed no earlier than `commandAnswerSlack` before its send. One output
 * answers one command row; one with no time answers none. A chip with an
 * in-memory screen answer goes once a newer turn starts in the timeline.
 */
export function unansweredCommands(
  rows: readonly CommandRow[],
  timeline: Pick<ChatTimeline, "turns">,
  now: number = Date.now(),
  matchUserMessages: boolean = false,
): CommandRow[] {
  const outputs: { id: string; text: string; time: number }[] = [];
  for (const turn of timeline.turns) {
    for (const item of turn.items) {
      if (item.type === "toolCall" && isCommandRow(item.value) && item.value.time !== null) {
        outputs.push({ id: item.value.id, text: squeezed(item.value.target), time: item.value.time });
      } else if (matchUserMessages && item.type === "user" && item.value.time !== null) {
        outputs.push({ id: item.value.id, text: squeezed(item.value.text), time: item.value.time });
      }
    }
  }
  const taken = new Set<number>();
  const kept: CommandRow[] = [];
  for (const row of rows) {
    if (row.state === "sent" && outputs.length > 0) {
      const text = squeezed(row.text);
      // A row already there when the command was sent (another command's, an answered or claimed one) is never its.
      const seen = new Set(row.seen ?? []);
      const index = outputs.findIndex(
        (output, at) => !taken.has(at) && !seen.has(output.id) && output.text === text && output.time >= row.at / 1000 - commandAnswerSlack,
      );
      if (index >= 0) {
        taken.add(index);
        continue;
      }
    }
    // A newer turn retires a chip with its answer (the store drops it too, observeTimeline).
    if (hasShownCommandAnswer(row.answer) && hasNewerTurn(row, timeline)) continue;
    kept.push(row);
  }
  return kept;
}

/**
 * Sends a command line through the bound send with its row in Chat in place
 * of your bubble: the row says it is on its way, then that it went (binding any
 * async `commandAnswerId` or sync `commandAnswer`); a refusal takes the row away
 * and rejects (the box keeps the text and shows the note).
 */
export function sendCommandRow(
  send: (hostId: string, paneId: string, text: string) => Promise<SendReceipt | void>,
  hostId: string,
  paneId: string,
  text: string,
  rows: CommandRows = commandRows,
): Promise<void> {
  const key = `${hostId}/${paneId}`;
  const id = rows.add(key, text);
  return send(hostId, paneId, text).then(
    (receipt) => rows.sent(key, id, receipt?.commandAnswer, receipt?.commandAnswerId),
    (failure: unknown) => {
      rows.failed(key, id);
      throw failure;
    },
  );
}
