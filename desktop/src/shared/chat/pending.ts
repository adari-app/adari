// Your sent messages before the transcript has them. Send shows the message at
// once as a pending bubble at the end of the chat ("Queued" while the agent
// works); once a user message with the same text appears in the transcript
// after it was sent, the bubble goes and the real message stays at its place,
// so it is never shown twice. Two sends of the same words are two bubbles, each
// matched to its own message. A send that failed leaves no bubble (its text
// stays in the box with the note). Not seen after ten minutes, the bubble says
// so; nothing is ever sent again. Per pane, renderer-wide, so a bubble survives
// switching panes and tabs.
//
// The rules:
// - Each send has a baseline. Sent while Chat holds the pane's live
//   transcript, it is what Chat showed then (its user messages and its last
//   item); otherwise, if the first live timeline delivered after the send
//   already holds an unclaimed matching message strictly newer than the send,
//   it settles into it at once (oldest first, no negative slack); otherwise
//   that first live timeline becomes its baseline so prior history stays
//   excluded. Only a message placed after the baseline counts; the clock slack
//   applies on top of that.
// - A send made while the pane's own Chat said its session's transcript was
//   not found (`noTranscript`, told by the sender; Pi and Claude Code name a
//   session before they write its file with the first message): that file did
//   not exist then, so the pane's first live transcript after it holds no
//   history from before it. There the send settles into the first message of
//   its text and attachments not taken by another bubble, in its terminal and
//   session, timed no more than the clock slack before it or with no time (one
//   bubble, at the message's place, no note). Nothing there: that timeline is
//   its baseline as usual. Until a live transcript of the pane comes, the
//   backstop does not call it Not sent (at most `notSentWhileWorkingMs`).
// - Both sides are normalised by the same visible-text rules
//   (pasted_content unwrapped, uploads and image markers out, whitespace).
// - Bubbles belong to the pane's terminal and agent session; each
//   snapshot reconciles them (reconcile): a pane gone or no longer an agent's
//   forgets its own, and a new terminal or session drops them with a quiet line.
// - What Chat showed of a pane is a baseline only while the
//   pane stays live and the same: an update that is not live, or a snapshot
//   with another terminal or session (a known session no longer named counts),
//   lets it go, so a send in that gap takes the next live timeline.
// - After your stop, once a later send's bubble goes, the older
//   ones still waiting go with it (a stopped message Claude Code took back
//   never matches).
// - A bubble also settles when its text is contained in a later message of
//   yours (a queued_command too), the interrupt line taken off
//   first: Claude Code's joined queue after an Esc, glued text from older
//   builds, a message absorbed mid-turn. A message Esc cancelled before
//   any answer comes back to the box (takeBack): its bubble goes, or the
//   message it settled into is hidden. The backstop (PendingBackstop): idle or
//   done for 5 s with no queue on Claude's screen, a bubble still waiting turns
//   "Not sent"; one tap puts its text back in the box.
// - A Claude Code send is shown sent by Claude's own record, not by its
//   screen: the composer empties at the Return, and a bubble main's check
//   could not prove waits until the bound (sendProofBoundMs) before it says
//   so (`unconfirmed`, with Show the terminal and Put back); one seen still in
//   Claude's box after its one corrective Return says that (`inBox`). Neither
//   is put back nor typed again by the app; both still settle by the match.
// - A picture message past its Return (`typed`) is kept by main in drafts.json
//   until the transcript settles it, Put back or Dismiss (`kept`; released
//   then, onReleased), with where its session's transcript stood (its
//   baseline's last item, a line id of Claude Code's own, onHistory). A page
//   reload or an app start brings it back as its bubble (`restore`), never into
//   the composer. It settles only by its own message: one of its own session
//   placed after that item; an identical one before it, or in another
//   session, never settles it nor releases its copy. One kept with no such
//   item settles by nothing but Put back or Dismiss (or, once its record
//   proved it, into its session's newest unclaimed message of its text). One
//   the record proved (`proved`) is never turned Not sent by the screen
//   backstop. One brought back (or one sent in this run whose item Chat no
//   longer reads) shows at the bottom only while it may still be waiting: once
//   a live timeline of its own session cannot tell its message (its item not
//   on show, or no item kept) and holds a turn a message of yours began after it
//   went (or, brought back, a message of its text), it is not shown while main looks for its
//   own record in the session's file (`looking`, onLook, kept-look.ts, bounded
//   in bytes and time; one delivery is one bubble's, the oldest first); found
//   delivered, it goes and its copy is released; not found with a later turn,
//   one sending or sent turns "could not confirm" at its place in time (Show
//   the terminal, Put back, Dismiss), and main's word never turns it Sent again
//   in this run; not found with no later turn, it stays as it was. A new session in its pane turns every unproved one "could not
//   confirm" at once, still in the box included, its destination kept: the new
//   session never settles it. A receipt that comes after its bubble settled
//   releases its copy and ends its check at once.
// - A message sent while Chat showed the pane's conversation cleared (`/clear` from the box, cleared.ts: the timeline
//   it followed was the cleared one, its session the one the bubble went to) belongs to the conversation it starts
//   (`opens`): when the snapshot names another session in the same terminal for the same agent kind (both known), the
//   bubble takes that session as its own, kept with its baseline (the cleared, empty timeline), and settles in the new
//   conversation by the ordinary rules; it is never dropped with the quiet line for it. Until then the old
//   conversation's rows never settle it. Another kind or terminal, or one not known, is as for any message. Whether a
//   send opens is told by its own pane's latest update, whatever another tile showed since. A message sent before the
//   clear keeps the rules above, and is still proved by the conversation's rows under the cleared line (`observe`).
// - A user message taken as a bubble's match is claimed for the pane's session it was read in: a new session in the
//   pane starts with no claims (Antigravity's step ids start again at 0 in each conversation).
// - The attachments count too. The same number in all, and every path the
//   transcript names is one you sent, as many times; its images with no path
//   (inline, or an [Image #N] marker) stand for the rest only then.
// - A shell line (`shellCommand`: a `!` command sent to Claude Code, no attachment) is run at once, never queued,
//   and Claude Code records it as a command row of yours (`<bash-input>`), not as your message. Its bubble settles
//   into the first such row of its command (or a message of its own text) after its baseline, by the same baseline,
//   clock slack, terminal, session and not-found-transcript rules. It never says Queued and is never taken back
//   (Esc, Up, the Take back link, the texts read after an Esc); the stop rule and containment neither settle it nor
//   take it as the newer send.
// - Antigravity CLI (`agy`) takes its whole queue as one message when the turn ends, joined by line breaks, with
//   whatever else was queued or typed there; a stop puts the queue back into its box, not sent; and the next send
//   from Chat is typed right behind what the box holds, on its last line with nothing between. In place of the
//   containment and stop rules above, its bubbles are settled by one walk through the record (`settleAgy`): a line of
//   your message settles one bubble at most, and a bubble the stop put back goes with the first message after the
//   stop, matched or not. Between the two it is no longer queued (`stopped`: no label, never Not sent; `inBox` when
//   the read after a Stop in Chat saw it in the box, `heldInBox`).

import type { SessionTopology } from "../../main/herdr/wire";
import type { UnprovedSend } from "../drafts";
import { agentKind, agentSession, runsAgent } from "../send-binding";
import { interruptedThen, unwrapPasted } from "./claude-parser";
import { queuedAs } from "../claude-queue-record";
import { backstopMs, sendProofBoundMs, unansweredMessage, unsettledTexts } from "../claude-screen";
import { ChatAttachmentText } from "./tools";
import { isCommandRow, type ChatItem, type ChatQueuePop, type ChatTimeline, type ChatToolCall, type ChatUserMessage } from "./model";

/**
 * While the agent works, a bubble the transcript
 * never showed turns "Not sent" this long after it went (the one late
 * state; idle or done, the 5 s backstop comes first).
 */
export const notSentWhileWorkingMs = 10 * 60_000;
/** Transcript times come from the agent's machine: its clock may be behind this one by this much. */
export const clockSlackSeconds = 120;

/**
 * `notSent`, the backstop's: never seen, the agent idle with nothing queued; a tap puts it back in the box.
 * `terminalOnly`: Herdr took it for a pane with no session named, so no
 * transcript can confirm it; it is never turned Not sent and never put back (a second send would send it twice).
 * `unconfirmed`: a picture message to Claude Code whose keys and Return went, and that neither the check after it,
 * Claude Code's record nor the transcript showed by the bound (sendProofBoundMs): it says so, with Show the
 * terminal and Put back (only on that press). It still settles when the transcript shows it.
 * `inBox`: the check saw it still in Claude Code's box after its one corrective Return: the terminal holds it,
 * unsent; it says so with Show the terminal, and is never put back on the app's word (that would make two copies).
 * It settles when the transcript shows it (a Return pressed in the terminal).
 */
export type PendingState = "sending" | "sent" | "notSent" | "terminalOnly" | "unconfirmed" | "inBox";

/** The pane's terminal and agent session a bubble belongs to. */
export interface PaneScope {
  readonly terminalID: string;
  /** Null when not known yet. */
  readonly session: string | null;
}

export interface PendingMessage {
  /** Local id (the bubble's key). */
  readonly id: string;
  /** The pane: `hostId/paneId` (composer-drafts' draftKey). */
  readonly key: string;
  readonly text: string;
  /** The text as the transcript will show it, for matching. */
  readonly match: string;
  /** What it carries besides its text, for matching. */
  readonly attachments: MatchAttachments;
  readonly sentAtMs: number;
  readonly state: PendingState;
  /** The terminal and session it was sent to; null when not known. */
  readonly scope: PaneScope | null;
  /**
   * Sent with no usable session, as it went: Herdr named none
   * for the pane and Chat was not showing its transcript live. Kept from the send on, whatever Chat shows later
   * (loading, switched away, a session named before its next effect): once Herdr takes it, it is `terminalOnly`.
   */
  readonly noSession?: true;
  /**
   * Sent while the pane's own Chat said its session's transcript was not found (the sender tells it, never derived
   * from which pane Chat follows): the first live transcript after it may already hold it (adoptedMatch).
   */
  readonly noTranscript?: true;
  /** Main keeps it in drafts.json under this id until the transcript settles it, Put back or Dismiss. */
  readonly kept?: string;
  /** Main's check after its Return (the receipt's id), ended when the bubble settles. */
  readonly check?: string;
  /** Past its Return with main's check still pending: a candidate for Esc's take-back while Claude works. */
  readonly checking?: true;
  /** Claude Code's record showed it: the screen backstop never turns it Not sent. */
  readonly proved?: true;
  /** Brought back from drafts.json after a reload or a start: the first live transcript that holds it settles it. */
  readonly restored?: true;
  /** A shell line (`shellCommand`): its command as compared. It settles into its command row and is never queued. */
  readonly shell?: string;
  /** Brought back and not shown while main looks for its own record in its session's file (onLook, `looked`). */
  readonly looking?: true;
  /**
   * Sent while Chat showed this session cleared (`/clear` from the box): the message starts the conversation that
   * replaces it, so the next session the pane's snapshot names in its terminal for its agent kind is its own (reconcile).
   */
  readonly opens?: string;
  /** The agent kind it was sent to (lowercased), with `opens`. */
  readonly opensKind?: string;
  /** Sent to Antigravity CLI: its own joined-queue and stop rules. */
  readonly agy?: true;
  /** Antigravity CLI's record shows a stop after it went, and no message of yours since: not queued any more. */
  readonly stopped?: true;
}

/**
 * The command of a shell line: a send to Claude Code (`kind` "claude") with no attachment whose visible text (as
 * `matchText` has it) is a `!` and then a command. Null for anything else: a `!` later in the text, a lone `!`, a
 * picture or file, another agent. Leading white space and several lines are allowed: a leading `!` after any spaces
 * turns Claude Code's box to its shell mode, and the transcript's `<bash-input>` keeps every line of the command.
 * The command is as written (`commandOf`): only the `!`, the white space after it and both ends come off.
 */
export function shellCommand(text: string, kind: string | null): string | null {
  if (kind?.toLowerCase() !== "claude" || sentAttachments(text).count > 0) return null;
  if (!matchText(text).startsWith("!")) return null;
  return commandOf(unwrapPasted(text.replace(/\r\n?/g, "\n")));
}

/**
 * The command of a `!` line as written, else null: line endings as `\n`, both ends trimmed, the `!` and the white
 * space after it off, nothing inside changed (the transcript's `<bash-input>` comes trimmed the same way).
 */
function commandOf(text: string): string | null {
  const line = text.replace(/\r\n?/g, "\n").trim();
  if (!line.startsWith("!")) return null;
  const command = line.slice(1).trim();
  return command === "" ? null : command;
}

/** A command row of yours: a `!` command the transcript shows (a slash command's output row is no `!` command's). */
function shellRow(item: ChatItem): item is Extract<ChatItem, { type: "toolCall" }> {
  return item.type === "toolCall" && item.value.isUserShell && !isCommandRow(item.value);
}

/** A command row as a message of yours with its text a `!` and the command, for a shell line's match. */
function shellMessage(call: ChatToolCall): ChatUserMessage {
  return { id: call.id, text: `!${call.target}`, time: call.time, attachments: [] };
}

/**
 * Whether `message` of yours is what `item` went as, by the literal rule: its text and attachments. A shell line's
 * whole `!` line as written (`writtenLine`): nothing inside it squeezed.
 */
function sameSend(item: PendingMessage, message: ChatUserMessage): boolean {
  const text = item.shell === undefined ? matchText(message.text) === item.match : writtenLine(message.text) === writtenLine(item.text);
  return text && attachmentsMatch(item.attachments, shownAttachments(message));
}

/** A text as written: pasted tags unwrapped, line endings as `\n`, both ends trimmed, nothing inside changed. */
function writtenLine(text: string): string {
  return unwrapPasted(text.replace(/\r\n?/g, "\n")).trim();
}

/** Whether a command row of yours (as `shellMessage` gives it) is shell line `item`'s: its command as written. */
function sameCommand(item: PendingMessage, row: ChatUserMessage): boolean {
  return item.shell !== undefined && commandOf(row.text) === item.shell;
}

/** A message of yours, or a command row of yours as `shellMessage` gives it, with its place among the items. */
interface Placed {
  readonly message: ChatUserMessage;
  readonly index: number;
}

/** A timeline flattened once: its items, your messages, and (only when asked for) your command rows, in order. */
interface Flat {
  readonly pops: readonly ChatQueuePop[];
  readonly items: readonly ChatItem[];
  readonly users: readonly Placed[];
  readonly rows: readonly Placed[];
}

/** `timeline` flattened once (`Flat`); `rows`: your command rows too, built only when a shell line waits. */
function flatten(timeline: ChatTimeline, rows: boolean): Flat {
  const items = timeline.turns.flatMap((turn) => turn.items);
  const users: Placed[] = [];
  const shellRows: Placed[] = [];
  items.forEach((item, index) => {
    if (item.type === "user") users.push({ message: item.value, index });
    else if (rows && shellRow(item)) shellRows.push({ message: shellMessage(item.value), index });
  });
  return { items, users, rows: shellRows, pops: timeline.queuePopped ?? [] };
}

/** What a bubble's end tells main: its kept copy (drafts.json) and its check, when it had them. */
export type ReleasedSend = Pick<PendingMessage, "id" | "kept" | "check">;

/** `item` with no check pending any more (it left sending). */
function withoutChecking(item: PendingMessage): PendingMessage {
  if (item.checking !== true) return item;
  const { checking: _checking, ...rest } = item;
  return rest;
}

/** Small clock jitter allowed when matching an unseen named popAll at an unchanged anchor (never 120 s). */
const popClockJitterSeconds = 2;
/** Short-lived window for a consumed-pop credit after take-back retires a bubble before the feed polls its popAll. */
const dismissedPopCreditMs = 15_000;
/** Per pane, popAll ids remembered as already consumed by a dismissed-pop credit. */
const consumedPopIdsKept = 64;

/** What the chat held at (or first after) the send: only messages after it may be the match. */
interface Baseline {
  /** Queue records already present at send, or processed since then. */
  readonly seenPops: Set<string>;
  /** Your messages it held. */
  readonly before: ReadonlySet<string>;
  /** Its last item; null for an empty chat. */
  readonly anchor: string | null;
}

/** Live pop baseline for a restored `sent` bubble once observed in its matching session. */
interface PopBaseline {
  readonly seenPops: Set<string>;
  readonly anchor: string | null;
}

/** Short-lived credit for a bubble retired directly by take-back so its delayed popAll never consumes a newer resend. */
interface DismissedPopCredit {
  readonly text: string;
  readonly sentAtMs: number;
  readonly knownPops: ReadonlySet<string>;
  readonly dismissedAtMs: number;
}

/** What a message carries besides its text. */
export interface MatchAttachments {
  /** The paths known, each as often as it is there. */
  readonly paths: readonly string[];
  /** Every attachment, its path known or not (an inline image, an [Image #N] marker). */
  readonly count: number;
}

/** The attachments of the text you sent, read as the transcript's parser reads your message. */
export function sentAttachments(text: string): MatchAttachments {
  const extracted = ChatAttachmentText.extract(unwrapPasted(text.replace(/\r\n?/g, "\n")));
  const paths = extracted.attachments.flatMap((attachment) => (attachment.path === null ? [] : [attachment.path]));
  return { paths, count: extracted.attachments.length + extracted.imageMarkers };
}

/** The attachments of a message in the transcript. */
export function shownAttachments(message: ChatUserMessage): MatchAttachments {
  const paths = message.attachments.flatMap((attachment) => (attachment.path === null ? [] : [attachment.path]));
  return { paths, count: message.attachments.length };
}

/**
 * The same attachments: as many in all, and every path the transcript names is
 * one you sent, as many times. Its images with no path (inline, numbered) stand
 * for the rest, which the count makes as many.
 */
export function attachmentsMatch(sent: MatchAttachments, shown: MatchAttachments): boolean {
  if (sent.count !== shown.count) return false;
  const left = new Map<string, number>();
  for (const path of sent.paths) left.set(path, (left.get(path) ?? 0) + 1);
  for (const path of shown.paths) {
    const count = left.get(path) ?? 0;
    if (count === 0) return false;
    left.set(path, count - 1);
  }
  return true;
}

/** The text as Chat shows your message: pasted tags unwrapped, uploads and image markers out, whitespace runs as one space. */
export function matchText(text: string): string {
  return ChatAttachmentText.extract(unwrapPasted(text.replace(/\r\n?/g, "\n")))
    .text.replace(/\s+/g, " ")
    .trim();
}

/** The lines of `text` that hold something, each as `matchText` shows it. */
function visibleLines(text: string): string[] {
  return ChatAttachmentText.extract(unwrapPasted(text.replace(/\r\n?/g, "\n")))
    .text.split("\n")
    .map((line) => line.replace(/\s+/g, " ").trim())
    .filter((line) => line !== "");
}

/** The lines of a message (`visibleLines`); null for one a bubble took. */
type Lines = (string | null)[];

/**
 * Takes the first stretch of `lines` that is `match` (as `matchText` gives it): from the start of a line to the end of a
 * line, whatever its line breaks. False: there is none.
 */
function takeLines(lines: Lines, match: string): boolean {
  for (let start = 0; match !== "" && start < lines.length; start += 1) {
    let at = 0;
    for (let index = start; index < lines.length; index += 1) {
      const line = lines[index]!;
      if (line === null || !match.startsWith(line, at)) break;
      at += line.length;
      if (at === match.length) {
        lines.fill(null, start, index + 1);
        return true;
      }
      if (match[at] !== " ") break;
      at += 1;
    }
  }
  return false;
}

/** Which of `matches` (oldest first) `text` holds as whole lines, each in a stretch of its own. */
export function linesHeld(text: string, matches: readonly string[]): boolean[] {
  const lines: Lines = visibleLines(text);
  return matches.map((match) => takeLines(lines, match));
}

/**
 * Takes the lines `match` covers at the end of `lines` when it was typed behind one of `texts`: right before it, on the
 * line it starts on, stands that text's last line. False: it does not end so, or a bubble has one of those lines.
 */
function takeBehind(lines: Lines, match: string, texts: readonly string[]): boolean {
  let start = lines.length;
  let tail = "";
  while (start > 0 && tail.length < match.length) {
    start -= 1;
    const line = lines[start]!;
    if (line === null) return false;
    tail = tail === "" ? line : `${line} ${tail}`;
  }
  if (match === "" || !tail.endsWith(match)) return false;
  const head = tail.slice(0, tail.length - match.length).trimEnd();
  const ends = texts.flatMap((text) => visibleLines(text).slice(-1));
  if (!ends.some((end) => head === end || head.endsWith(` ${end}`))) return false;
  lines.fill(null, start);
  return true;
}

/** Your messages in the timeline, in order. */
export function userMessages(timeline: ChatTimeline): ChatUserMessage[] {
  return timeline.turns.flatMap((turn) => turn.items.flatMap((item) => (item.type === "user" ? [item.value] : [])));
}

/** The baseline `flat` makes: your messages, and for a shell line (`shell`) your command rows too (`flat` has them). */
function baselineOf(flat: Flat, shell: boolean): Baseline {
  const held = shell ? [...flat.users, ...flat.rows] : flat.users;
  return {
    before: new Set(held.map((placed) => placed.message.id)),
    anchor: flat.items.at(-1)?.value.id ?? null,
    seenPops: new Set(flat.pops.map((pop) => pop.id)),
  };
}

/** Herdr took it and nothing settled it: sent, or past its Return with its check still running; never a shell line. */
export function mayBeQueued(item: PendingMessage): boolean {
  if (item.shell !== undefined || item.stopped === true) return false;
  return item.state === "sent" || (item.state === "sending" && item.checking === true);
}

/** A single pop takes one copy, or one contiguous run joined by Claude. Prefer the newest copy. */
function poppedRun<T extends { readonly text: string }>(content: string, candidates: readonly T[]): readonly T[] {
  if (candidates.length === 0 || content.trim() === "") return [];
  const normalized = matchText(content);
  const attachments = sentAttachments(content);
  const lines = content.split(/\r\n?|\n/).length;
  for (let end = candidates.length; end > 0; end -= 1) {
    for (let start = end - 1; start >= Math.max(0, end - lines); start -= 1) {
      const run = candidates.slice(start, end);
      const texts = run.map((item) => item.text);
      if (queuedAs(content, texts)) return run;
      const joined = texts.join("\n");
      if (normalized !== "" && normalized === matchText(joined) && attachmentsMatch(sentAttachments(joined), attachments)) return run;
    }
  }
  return [];
}

/** `placed` after the baseline's anchor in `flat` (all of them when the anchor is no longer in the timeline). */
function messagesAfter(flat: Flat, placed: readonly Placed[], baseline: Baseline): ChatUserMessage[] {
  const at = baseline.anchor === null ? -1 : flat.items.findIndex((item) => item.value.id === baseline.anchor);
  return placed.flatMap((one) => (one.index > at ? [one.message] : []));
}

/**
 * The place in `flat` of the last item `baseline` held (-1: none): its last item, or, that item no longer on show, the
 * last of your messages it held (older history read since is before them).
 */
function baselineEnd(flat: Flat, baseline: Baseline): number {
  const anchor = flat.items.findIndex((item) => item.value.id === baseline.anchor);
  return anchor >= 0 ? anchor : (flat.users.findLast((placed) => baseline.before.has(placed.message.id))?.index ?? -1);
}

/** As T3 Code's optimistic send: "Sending…" shows only for a send still unconfirmed this long after it went. */
export const sendingLabelAfterMs = 1_500;

/**
 * What the bubble says under the text ("" for nothing: the message shows at once as a normal one, "Sending…"
 * only once it is still unconfirmed after 1.5 s; "Queued" while the agent works).
 */
export function pendingLabel(message: PendingMessage, agentWorking: boolean, nowMs: number): string {
  if (message.state === "notSent") return notSentLabel;
  if (message.state === "terminalOnly") return terminalOnlyLabel;
  if (message.state === "unconfirmed") return notConfirmedLabel;
  if (message.state === "inBox") return message.agy === true ? agyInBoxLabel : inBoxLabel;
  // Antigravity CLI put its queue back in its box: not queued, and nothing here says where its words are now.
  if (message.stopped === true) return "";
  // No late label of its own; the backstop turns it "Not sent". A shell line runs at once: never queued.
  if (agentWorking && message.shell === undefined) return "Queued";
  if (message.state === "sending") return nowMs - message.sentAtMs >= sendingLabelAfterMs ? "Sending…" : "";
  return "Sent";
}

/**
 * Where a "Not sent" bubble stands in `timeline`:
 * before the first turn that began after it went (the turns' count: after
 * them all). Never below anything newer.
 */
export function notSentPlace(sentAtMs: number, timeline: ChatTimeline): number {
  const at = timeline.turns.findIndex((turn) => turn.startedAt !== null && turn.startedAt * 1_000 > sentAtMs);
  return at < 0 ? timeline.turns.length : at;
}

/** The "Not sent" bubbles by their place (`notSentPlace`), oldest first; the rest wait at the bottom. */
export function placePending(
  pending: readonly PendingMessage[],
  timeline: ChatTimeline,
): { readonly placed: ReadonlyMap<number, readonly PendingMessage[]>; readonly waiting: readonly PendingMessage[] } {
  const placed = new Map<number, PendingMessage[]>();
  // One main is looking for (`looking`) shows nowhere until it answers.
  const shown = pending.filter((item) => item.looking !== true);
  for (const message of shown.filter((item) => placedStates.has(item.state)).sort((a, b) => a.sentAtMs - b.sentAtMs)) {
    const at = notSentPlace(message.sentAtMs, timeline);
    placed.set(at, [...(placed.get(at) ?? []), message]);
  }
  return { placed, waiting: shown.filter((item) => !placedStates.has(item.state)) };
}

/** The backstop's bubble. */
export const notSentLabel = "Not sent \u00B7 tap to put it back in the box";

/** A send Herdr took for a pane with no session named. */
export const terminalOnlyLabel = "Sent to the terminal. Chat cannot show the reply without a session.";

/** A picture message nothing proved by the bound (its actions: Show the terminal, Put back). */
export const notConfirmedLabel = "Adari could not confirm Claude Code got this.";

/** Still in Claude Code's box after the one corrective Return (its action: Show the terminal). */
export const inBoxLabel = "Still in Claude Code's box in the terminal, not sent.";
/** The same for a queued message Antigravity CLI put back in its box after a stop. */
export const agyInBoxLabel = "Still in Antigravity CLI's box in the terminal, not sent.";

/**
 * Bubbles that stand at their place in time (never below anything newer): Not sent, sent with no session, not
 * confirmed, and still in the terminal's box.
 */
const placedStates: ReadonlySet<PendingState> = new Set<PendingState>(["notSent", "terminalOnly", "unconfirmed", "inBox"]);

/** Your message's text for containment: the interrupt line off, as Chat shows it. */
function containedText(text: string): string {
  return matchText(interruptedThen(text) ?? text);
}

/** The timeline without your messages that came back to the box. */
export function withoutTakenBack(timeline: ChatTimeline, ids: ReadonlySet<string>): ChatTimeline {
  if (ids.size === 0) return timeline;
  const turns = timeline.turns
    .map((turn) => (turn.items.some((item) => item.type === "user" && ids.has(item.value.id)) ? { ...turn, items: turn.items.filter((item) => !(item.type === "user" && ids.has(item.value.id))) } : turn))
    .filter((turn) => turn.items.length > 0);
  return turns.length === timeline.turns.length && turns.every((turn, index) => turn === timeline.turns[index]) ? timeline : { ...timeline, turns };
}

/** How many identity-scoped returned message IDs to keep per pane for duplicate suppression. */
const returnedIdsKept = 64;

/** Whether `id` appears in `timeline` and whether any non-interrupt item follows it. */
function timelineAnswerState(timeline: ChatTimeline, id: string): "absent" | "unanswered" | "answered" {
  let seen = false;
  for (const turn of timeline.turns) {
    for (const item of turn.items) {
      if (!seen) {
        if (item.type === "user" && item.value.id === id) seen = true;
        continue;
      }
      if (item.type !== "notice" || item.value.kind !== "interrupted") return "answered";
    }
  }
  return seen ? "unanswered" : "absent";
}

/**
 * Per pane, its latest live timeline and scope (survives `unfollow` so an in-flight `afterStop` can still hide
 * the cancelled unanswered bubble after switching from Chat to the Terminal tab; dropped on non-live updates and
 * terminal/session scope changes in `reconcile`).
 */
export interface UnansweredTimelineSend {
  readonly id: string;
  readonly text: string;
}

/** The quiet line for bubbles dropped because the pane's agent session (or terminal) changed. */
export function droppedText(count: number): string {
  return count === 1
    ? "A message sent to the agent's previous session is no longer shown here."
    : `${count} messages sent to the agent's previous session are no longer shown here.`;
}

function scopeChanged(sent: PaneScope, now: PaneScope): boolean {
  if (sent.terminalID !== "" && now.terminalID !== "" && sent.terminalID !== now.terminalID) return true;
  return sent.session !== null && now.session !== null && sent.session !== now.session;
}

/**
 * A message sent into session `opens` while Chat showed it cleared: `now` names another session in the same terminal,
 * the pane's agent the same kind (`kind`, `nowKind`; both known): the conversation it started. Another terminal or
 * kind, or either not known, is not told apart from another program: as for any message.
 */
function opensSession(sent: PaneScope, opens: string, now: PaneScope, kind: string | undefined, nowKind: string | undefined): boolean {
  if (sent.session !== opens || now.session === null || now.session === opens) return false;
  if (kind === undefined || nowKind === undefined || kind !== nowKind) return false;
  return sent.terminalID !== "" && sent.terminalID === now.terminalID;
}

/** No rows: the cleared conversation as Chat showed it, a send's baseline then. */
const noRows: ChatTimeline = { turns: [], title: null, earlier: "none", newerWaiting: false };

/** The followed timeline is not this pane's any more: a scope change, or a known session no longer named. */
function followedScopeChanged(shown: PaneScope, now: PaneScope): boolean {
  return scopeChanged(shown, now) || (shown.session !== null && now.session === null);
}

type ScopeHost = { readonly id: string; readonly topology: SessionTopology | null };

/**
 * The panes Restart asked to /exit and
 * resume the same session. While one runs, and after it typed the resume
 * until an agent shows in the pane again (at most `restartHoldMs`), the
 * pane's shell in the same terminal counts as the bound agent for its
 * bubbles (pendingScopes), so they are not cleared by the exit. A pane gone,
 * another terminal, or any agent back ends the hold; the bubbles then go
 * by the usual rules (another session drops them with the quiet line).
 */
export const restartHoldMs = 60_000;

/** A scope no bubble was sent to: the pane's agent is another kind than the one held. */
const anotherAgent = "\u0000another-agent";

export class RestartHolds {
  private readonly holds = new Map<string, { readonly scope: PaneScope; readonly kind: string | null; untilMs: number | null }>();

  /** Restart started for the pane `key` (host/pane) bound to `scope` and the agent `kind` (the kind, the terminal and the session). */
  hold(key: string, scope: PaneScope, _nowMs: number, kind: string | null = null): void {
    this.holds.set(key, { scope, kind, untilMs: null });
  }

  /** Restart ended: `resumed` (the resume command went) keeps the hold until the agent is back; otherwise it ends now. */
  ended(key: string, resumed: boolean, nowMs: number): void {
    const hold = this.holds.get(key);
    if (hold === undefined) return;
    if (resumed) hold.untilMs = nowMs + restartHoldMs;
    else this.holds.delete(key);
  }

  /** The holds still in force by these snapshots (each pane's shell in its bound terminal); the others end here. */
  held(hosts: readonly ScopeHost[], nowMs: number): ReadonlyMap<string, PaneScope> {
    const out = new Map<string, PaneScope>();
    for (const [key, hold] of this.holds) {
      const slash = key.indexOf("/");
      const host = hosts.find((candidate) => candidate.id === key.slice(0, slash));
      if (host === undefined || host.topology === null) continue;
      const paneID = key.slice(slash + 1);
      const pane = host.topology.panes.find((candidate) => candidate.paneID === paneID) ?? null;
      const agent = host.topology.agents.find((candidate) => candidate.paneID === paneID) ?? null;
      const resumed = hold.untilMs !== null;
      const over = resumed && nowMs >= hold.untilMs!;
      const agentRuns = pane !== null && runsAgent(pane, agent);
      if (pane === null || (hold.scope.terminalID !== "" && pane.terminalID !== hold.scope.terminalID) || over) {
        this.holds.delete(key);
        continue;
      }
      if (agentRuns) {
        // Another kind in the pane, its session told or not: the held bubbles go.
        const kind = agentKind(agent, pane);
        if (hold.kind !== null && kind !== null && kind !== hold.kind) {
          this.holds.delete(key);
          out.set(key, { terminalID: pane.terminalID, session: anotherAgent });
          continue;
        }
        // The same kind back after the resume: the usual rules (another session drops them).
        // Before the resume went it is the one asked to exit: the hold stays.
        if (resumed) this.holds.delete(key);
        continue;
      }
      out.set(key, hold.scope);
    }
    return out;
  }
}

export const restartHolds = new RestartHolds();

/** Every agent pane's scope by the machines' snapshots, and which bubbles those snapshots speak for; `held`: Restart's panes (their shell counts as the bound agent). */
export function pendingScopes(hosts: readonly ScopeHost[], held: ReadonlyMap<string, PaneScope> = new Map()): {
  scopes: Map<string, PaneScope>;
  covers: (key: string) => boolean;
  /** Each agent pane's agent kind, lowercased (absent: not known). */
  kinds: Map<string, string>;
} {
  const scopes = new Map<string, PaneScope>();
  const kinds = new Map<string, string>();
  const known = new Set<string>();
  for (const host of hosts) {
    if (host.topology === null) continue;
    known.add(host.id);
    for (const pane of host.topology.panes) {
      const key = `${host.id}/${pane.paneID}`;
      const agent = host.topology.agents.find((candidate) => candidate.paneID === pane.paneID) ?? null;
      const bound = held.get(key);
      if (bound !== undefined) {
        scopes.set(key, bound);
        continue;
      }
      if (!runsAgent(pane, agent)) continue;
      scopes.set(key, { terminalID: pane.terminalID, session: agentSession(agent) });
      const kind = agentKind(agent, pane);
      if (kind !== null) kinds.set(key, kind);
    }
  }
  return {
    scopes,
    kinds,
    covers: (key) => {
      const slash = key.indexOf("/");
      return slash > 0 && known.has(key.slice(0, slash));
    },
  };
}

const emptyIDs: ReadonlySet<string> = new Set();
/** The texts an Esc brought back kept per pane (as many as a take-back asks for). */
const takeBackKept = 8;
/** Settled bubbles remembered for a receipt still on its way (its ids are released at once). */
const settledIdsKept = 64;

export class PendingMessages {
  private items: PendingMessage[] = [];
  /** Per pane, the user messages already taken as a bubble's match, in the session `claimedIn` names. */
  private readonly claimed = new Map<string, Set<string>>();
  /** Per pane, the session its claims (and its settled log) were read in. */
  private readonly claimedIn = new Map<string, string>();
  /** Per pane, the session its own latest live update showed cleared (`observe`'s `cleared`). */
  private readonly clearedFor = new Map<string, string>();
  /** Per message, what containment has not used of its text yet. */
  /** Per pane, the newest bubbles settled (their message and text), and the messages that came back to the box. */
  private readonly settled = new Map<string, { readonly message: string; readonly match: string; readonly text: string }[]>();
  private readonly takenBack = new Map<string, ReadonlySet<string>>();
  /** Per pane, the texts (by match) whose latest send already came back to the box. */
  private readonly back = new Map<string, Set<string>>();
  /**
   * Per pane, the texts (by match) an Esc brought back to the box, newest last (a new send of the same words keeps
   * them): a start of one may stay in Claude Code's box and join the next prompt.
   */
  private readonly returned = new Map<string, string[]>();
  /** Per bubble, its baseline once known. */
  private readonly baselines = new Map<string, Baseline>();
  /** Per restored bubble, its live pop baseline once observed in its matching session. */
  private readonly restoredPopBaselines = new Map<string, PopBaseline>();
  /** Per pane, short-lived credits for bubbles retired directly by take-back before the feed polls their popAll. */
  private readonly dismissedPopCredits = new Map<string, DismissedPopCredit[]>();
  /** Per pane, popAll ids already consumed by a dismissed-pop credit (so replayed snapshots skip them). */
  private readonly consumedPops = new Map<string, string[]>();
  /**
   * Where the file the followed chat was read from ended at each Send (its `rowFile` then; absent: not known, or a
   * bubble brought back after a relaunch). A message of yours whose line starts before that end, in that same file
   * (path and inode) not cut since, was there before the press: it never settles that bubble, whatever its time
   * (HerdrKit ChatPendingMessage.fileAtSend). Not known: the baseline and the clock's slack decide, as before.
   */
  private readonly fileAtSend = new Map<string, { readonly path: string; readonly inode: number; readonly end: number; readonly resets: number }>();
  /**
   * Bubbles whose baseline came back from drafts.json (restore): only a timeline that holds its anchor can settle
   * them (none other tells their own message from history).
   */
  private readonly anchored = new Set<string>();
  /** Kept copies whose history main was told (onHistory), once each. */
  private readonly historyTold = new Set<string>();
  /** Told each kept copy's history once its bubble has a baseline. */
  private readonly histories = new Set<(kept: string, anchor: string | null) => void>();
  /** The newest bubbles the transcript settled (a receipt after that releases its ids at once), oldest first. */
  private readonly settledIds: string[] = [];
  /** The newest bubbles you took back yourself (Esc's take-back, Put back), oldest first; a send's timing reads it. */
  private readonly takenBackIds: { id: string; popped: boolean }[] = [];
  /** The pane Chat follows now, its last live timeline, and the pane's terminal and session as the snapshots had them then. */
  /**
   * The pane Chat follows and its newest live timeline. `current`: that timeline has the transcript's newest rows at
   * hand (read to its end, not the launch cache on show, nothing newer waiting outside the window).
   */
  private following: {
    readonly key: string;
    readonly timeline: ChatTimeline;
    readonly scope: PaneScope | null;
    readonly current: boolean;
    /** The session Chat showed cleared for the pane (its timeline the cleared one), or null. */
    readonly cleared: string | null;
  } | null = null;
  /** Each agent pane's terminal and session by the latest snapshots (reconcile). */
  private readonly scopes = new Map<string, PaneScope>();
  /** Per pane, bubbles dropped because its session changed (the quiet line). */
  private readonly dropped = new Map<string, number>();
  private readonly listeners = new Set<() => void>();
  /** Told the id of each send that failed (a stop armed for it goes). */
  private readonly failures = new Set<(id: string) => void>();
  /** Told each bubble with a kept copy or a check that settled, was put back, dismissed or taken back. */
  private readonly releases = new Set<(item: ReleasedSend) => void>();
  /** Kept copies released here: a later word of main's about one never brings its bubble back. */
  private readonly released = new Set<string>();
  /**
   * Bubbles brought back that main was asked to look for, and why: `later` (a turn began after it went: asked once per
   * run) or `own` (only a message of its text on show: asked again once a later turn shows).
   */
  private readonly looked = new Map<string, "own" | "later">();
  /**
   * Per pane, its latest live read with the transcript's newest rows at hand (`observe`'s `current`) and the scope it
   * was shown with; gone once a later read is not such a one, or Chat stops following the pane. A bubble brought back
   * after it is judged against it (`restore`).
   */
  private readonly lastCurrent = new Map<string, { readonly timeline: ChatTimeline; readonly scope: PaneScope | null }>();
  /**
   * Per pane, its latest live timeline and scope (survives `unfollow` so an in-flight `afterStop` can still hide
   * the cancelled unanswered bubble after switching from Chat to the Terminal tab; dropped on non-live updates and
   * terminal/session scope changes in `reconcile`).
   */
  private readonly recentLive = new Map<string, { readonly timeline: ChatTimeline; readonly scope: PaneScope | null; readonly current: boolean }>();
  /** Per pane, user message IDs already returned to the composer on the current scope (for identity-scoped dedup). */
  private readonly returnedIds = new Map<string, { readonly scope: PaneScope | null; readonly ids: string[] }>();
  /**
   * Per pane, hides created from an unfollowed (`recentLive`) or partial snapshot that must be revalidated
   * on the next complete live in-scope `observe()` so an answered prompt can never stay hidden.
   */
  private readonly provisionalTakenBack = new Map<string, { readonly id: string; readonly scope: PaneScope | null }[]>();
  /** Those main's look did not find: its word (`checked`) never turns them Sent again. */
  private readonly unfound = new Set<string>();
  /** Told the bubbles of a pane brought back to look for (their ids and their kept copies'), together (onLook). */
  private readonly looks = new Set<(items: readonly { readonly id: string; readonly kept: string }[]) => void>();
  private serial = 0;
  private readonly cache = new Map<string, readonly PendingMessage[]>();

  subscribe(listener: () => void): () => void {
    this.listeners.add(listener);
    return () => this.listeners.delete(listener);
  }

  /** `listener` is told the id of each send that fails from now on. */
  onFailed(listener: (id: string) => void): () => void {
    this.failures.add(listener);
    return () => this.failures.delete(listener);
  }

  /**
   * `listener` is told each bubble with a kept copy or a check that the transcript settled, or that was put back,
   * dismissed or taken back (main releases its kept copy and stops its check). A pane gone tells nothing: main moves
   * its kept copy to Kept drafts itself.
   */
  onReleased(listener: (item: ReleasedSend) => void): () => void {
    this.releases.add(listener);
    return () => this.releases.delete(listener);
  }

  /**
   * `listener` is told, once per kept copy, where its session's transcript stood when it went: its bubble's baseline's
   * last item (null: the transcript held nothing), once the bubble has a baseline and its copy an id.
   */
  onHistory(listener: (kept: string, anchor: string | null) => void): () => void {
    this.histories.add(listener);
    return () => this.histories.delete(listener);
  }

  /**
   * `listener` is told the bubbles of a pane brought back whose own message the followed timeline cannot tell
   * (`lookFor`), together: main looks for their records in their session's file and the page answers with
   * `lookAnswered`. With no listener nothing is asked and the bubbles stay as they are.
   */
  onLook(listener: (items: readonly { readonly id: string; readonly kept: string }[]) => void): () => void {
    this.looks.add(listener);
    return () => this.looks.delete(listener);
  }

  /**
   * Main's look answered (`counts`: for each bubble asked, how many deliveries of its text its session's file holds
   * after its baseline; only bubbles still looking take it). Each delivery is one bubble's, the oldest first, those the
   * followed timeline already settled into a message of that text in this run counting first. A bubble with one is
   * delivered: it goes, its copy released, nothing shown (its message is in its session's history). One with none,
   * asked because a turn began after it went, sending or sent, says Adari could not confirm it at its place in time
   * (Show the terminal, Put back, Dismiss), and main's word never turns it Sent again; any other state, or one asked
   * only for a message of its text with no later turn (it may still be waiting), stays as it was. Never sent again.
   */
  lookAnswered(counts: readonly { readonly id: string; readonly count: number }[]): void {
    const asked = counts.flatMap(({ id, count }) => {
      const item = this.items.find((candidate) => candidate.id === id && candidate.looking === true);
      return item === undefined ? [] : [{ item, count }];
    });
    if (asked.length === 0) return;
    const delivered = new Set<string>();
    const sorted = [...asked].sort((a, b) => a.item.sentAtMs - b.item.sentAtMs);
    for (const { item, count } of sorted) {
      // Deliveries already used: this pane's messages of its text the transcript settled a bubble into in this run (the
      // newest 16), and the older bubbles of its text this answer delivered.
      const settled = (this.settled.get(item.key) ?? []).filter((entry) => entry.match === item.match).length;
      const older = sorted.filter((other) => delivered.has(other.item.id) && other.item.match === item.match).length;
      if (count > settled + older) delivered.add(item.id);
    }
    const gone = asked.filter(({ item }) => delivered.has(item.id)).map(({ item }) => item);
    for (const { id } of gone) {
      this.baselines.delete(id);
      this.restoredPopBaselines.delete(id);
      this.fileAtSend.delete(id);
      this.anchored.delete(id);
      this.settledIds.push(id);
    }
    this.settledIds.splice(0, Math.max(0, this.settledIds.length - settledIdsKept));
    const after = new Map(asked.filter(({ item }) => !delivered.has(item.id)).map(({ item }) => [item.id, item] as const));
    this.items = this.items.flatMap((item) => {
      if (delivered.has(item.id)) return [];
      const was = after.get(item.id);
      if (was === undefined) return [item];
      const { looking: _looking, ...rest } = was;
      if (this.looked.get(item.id) !== "later") return [rest];
      this.unfound.add(item.id);
      return [rest.state === "sent" || rest.state === "sending" ? withoutChecking({ ...rest, state: "unconfirmed" as const }) : rest];
    });
    this.release(gone);
    this.changed();
  }

  /** Tells main where `item`'s transcript stood, once, when it has both a kept copy and a baseline (not a restored one). */
  private tellHistory(item: PendingMessage): void {
    if (item.kept === undefined || item.restored === true || this.historyTold.has(item.kept)) return;
    const baseline = this.baselines.get(item.id);
    if (baseline === undefined) return;
    this.historyTold.add(item.kept);
    for (const listener of this.histories) listener(item.kept, baseline.anchor);
  }

  private release(items: readonly ReleasedSend[]): void {
    for (const item of items) {
      if (item.kept === undefined && item.check === undefined) continue;
      if (item.kept !== undefined) this.released.add(item.kept);
      for (const listener of this.releases) listener({ id: item.id, kept: item.kept, check: item.check });
    }
  }

  /** The bubble `id` as it is now (undefined: gone). */
  item(id: string): PendingMessage | undefined {
    return this.items.find((item) => item.id === id);
  }

  /** Whether the transcript settled bubble `id` (one of the newest settled; a send's timing reads it as it goes). */
  wasSettled(id: string): boolean {
    return this.settledIds.includes(id);
  }

  /** Whether you took bubble `id` back yourself (one of the newest; not a bubble the app retired). */
  wasTakenBack(id: string): boolean {
    return this.takenBackIds.some((entry) => entry.id === id);
  }

  private tookBack(id: string, popped = false): void {
    this.takenBackIds.push({ id, popped });
    this.takenBackIds.splice(0, Math.max(0, this.takenBackIds.length - settledIdsKept));
  }

  /** The pane's bubbles, oldest first; the same array until they change. */
  forPane(key: string): readonly PendingMessage[] {
    let cached = this.cache.get(key);
    if (cached === undefined) {
      cached = this.items.filter((item) => item.key === key);
      this.cache.set(key, cached);
    }
    return cached;
  }

  /** Every pane that has a bubble. */
  keys(): string[] {
    return [...new Set(this.items.map((item) => item.key))];
  }

  /** How many of the pane's bubbles went with its previous session (0: no quiet line). */
  droppedFor(key: string): number {
    return this.dropped.get(key) ?? 0;
  }

  /**
   * A Send began: the bubble shows now. Returns its id. `noTranscript`: the pane's own Chat said its session's
   * transcript was not found as it went (ignored for a send Chat follows the pane's live transcript for, or with no
   * session named). `kind`: the pane's agent (a shell line only to Claude Code, `shellCommand`).
   */
  add(key: string, text: string, nowMs: number, scope: PaneScope | null = null, noTranscript = false, kind: string | null = null): string {
    this.serial += 1;
    const id = `pending-${this.serial}`;
    const followed =
      this.following?.key === key &&
      !(scope !== null && this.following.scope !== null && followedScopeChanged(this.following.scope, scope));
    const shell = shellCommand(text, kind);
    // Sent into the session this pane's own Chat shows cleared (its send's scope that session, its agent kind known):
    // it starts the conversation that replaces it, its baseline the cleared one (no rows).
    const cleared = this.clearedFor.get(key) ?? null;
    const opens = cleared !== null && scope !== null && scope.session === cleared && kind !== null ? cleared : null;
    if (opens !== null) {
      this.baselines.set(id, baselineOf(flatten(noRows, shell !== null), shell !== null));
    } else if (followed) {
      this.baselines.set(id, baselineOf(flatten(this.following!.timeline, shell !== null), shell !== null));
      // Claude Code's Sends only keep the mark; every other agent's settles as before.
      const file = this.following!.timeline.rowFile;
      if (file !== undefined && kind?.toLowerCase() === "claude") {
        this.fileAtSend.set(id, { path: file.path, inode: file.inode, end: file.end, resets: file.resets });
      }
    }
    this.dropped.delete(key);
    // A new send of these words has not come back yet.
    this.back.get(key)?.delete(matchText(text));
    // No session Herdr names and no live transcript Chat follows: nothing can confirm it.
    const noSession = scope !== null && scope.session === null && !followed;
    const unwritten = noTranscript && !followed && !noSession;
    const message: PendingMessage = {
      id,
      key,
      text,
      match: matchText(text),
      attachments: sentAttachments(text),
      sentAtMs: nowMs,
      state: "sending",
      scope,
      ...(noSession ? { noSession: true as const } : {}),
      ...(unwritten ? { noTranscript: true as const } : {}),
      ...(shell === null ? {} : { shell }),
      ...(opens === null ? {} : { opens, opensKind: kind!.toLowerCase() }),
      ...(kind?.toLowerCase() === "agy" ? { agy: true as const } : {}),
    };
    this.items = [...this.items, message];
    this.changed();
    return id;
  }

  /** Herdr took it: a send made with no usable session is "Sent to the terminal" now, any other waits. */
  delivered(id: string): void {
    const index = this.items.findIndex((item) => item.id === id);
    if (index < 0 || this.items[index]!.state !== "sending") return;
    this.items = this.items.map((item) => (item.id === id ? withoutChecking({ ...item, state: item.noSession === true ? "terminalOnly" : "sent" }) : item));
    this.changed();
  }

  /**
   * Herdr took a picture message and main's check runs on (`check`), its copy kept in drafts.json (`kept`): the
   * bubble, still sending, is past its Return (a candidate for Esc's take-back while Claude works).
   */
  typed(id: string, follow: { readonly check?: string | null; readonly kept?: string | null }): void {
    const check = follow.check ?? undefined;
    const kept = follow.kept ?? undefined;
    if (!this.items.some((item) => item.id === id && item.state === "sending")) {
      // A delivery or queue pull can precede its receipt. Retire the copy and check so it stays gone on reload.
      const popped = this.takenBackIds.some((entry) => entry.id === id && entry.popped);
      if ((this.wasSettled(id) || popped) && !this.items.some((item) => item.id === id)) {
        this.release([{ id, ...(kept === undefined ? {} : { kept }), ...(check === undefined ? {} : { check }) }]);
      }
      return;
    }
    this.items = this.items.map((item) =>
      item.id === id
        ? {
            ...item,
            checking: true as const,
            ...(follow.check === undefined || follow.check === null ? {} : { check: follow.check }),
            ...(follow.kept === undefined || follow.kept === null ? {} : { kept: follow.kept }),
          }
        : item,
    );
    const typed = this.items.find((item) => item.id === id);
    if (typed !== undefined) this.tellHistory(typed);
    this.changed();
  }

  /**
   * Main's check after a picture message's Return answered, at once or late (only while its bubble is still here):
   * `taken` (Claude Code's record proved it; for a pane with no session, its screen) is delivered and keeps that
   * proof (`proved`: the screen backstop never turns it Not sent), from sending, could not confirm or still in the box;
   * `stillInBox` turns a bubble sending or could-not-confirm `inBox`; `unknown` changes nothing (the bound turns it).
   */
  checked(id: string, outcome: "taken" | "unknown" | "stillInBox"): void {
    const item = this.items.find((candidate) => candidate.id === id);
    if (item === undefined) return;
    if (outcome === "taken") {
      if (item.state !== "sending" && item.state !== "unconfirmed" && item.state !== "inBox") return;
      // Main's look did not find it: an old proof never puts it back at the bottom as Sent.
      if (this.unfound.has(id)) return;
      this.items = this.items.map((candidate) =>
        candidate.id === id
          ? withoutChecking({ ...candidate, state: candidate.noSession === true ? "terminalOnly" : "sent", ...(candidate.noSession === true ? {} : { proved: true as const }) })
          : candidate,
      );
      this.changed();
      return;
    }
    if (outcome === "stillInBox" && (item.state === "sending" || item.state === "unconfirmed")) {
      this.items = this.items.map((candidate) => (candidate.id === id ? withoutChecking({ ...candidate, state: "inBox" }) : candidate));
      this.changed();
    }
  }

  /**
   * The read after a Stop in Chat saw `texts` of the pane's sends in Antigravity CLI's box: each one's oldest bubble
   * is still there, not sent.
   */
  heldInBox(key: string, texts: readonly string[]): void {
    const left = [...texts];
    const held = this.items.filter((item) => {
      if (item.key !== key || item.agy !== true || (item.state !== "sent" && item.state !== "notSent")) return false;
      const at = left.indexOf(item.text);
      if (at >= 0) left.splice(at, 1);
      return at >= 0;
    });
    if (held.length === 0) return;
    this.items = this.items.map((item) => (held.includes(item) ? { ...item, state: "inBox" as const } : item));
    this.changed();
  }

  /** The bound passed with nothing showing it: a bubble still sending says Adari could not confirm it. */
  unconfirmed(id: string): void {
    this.turn(id, "unconfirmed");
  }

  /** A bubble still sending turns `state`. */
  private turn(id: string, state: PendingState): void {
    if (!this.items.some((item) => item.id === id && item.state === "sending")) return;
    this.items = this.items.map((item) => (item.id === id ? withoutChecking({ ...item, state }) : item));
    this.changed();
  }

  /**
   * Dismiss on a bubble Adari could not confirm, or one still in the terminal's box: it goes, nothing put back and
   * nothing sent (its kept copy released). False when there is no such bubble.
   */
  dismiss(id: string): boolean {
    const bubble = this.items.find((item) => item.id === id && (item.state === "unconfirmed" || item.state === "inBox"));
    if (bubble === undefined) return false;
    this.baselines.delete(id);
    this.restoredPopBaselines.delete(id);
    this.fileAtSend.delete(id);
    this.anchored.delete(id);
    this.items = this.items.filter((item) => item.id !== id);
    this.release([bubble]);
    this.changed();
    return true;
  }

  /**
   * The messages main kept from their Return (drafts.json `unproved`), after a page reload or an app start: each not
   * shown yet and not released comes back as its bubble, never into the composer: `sent` (proved) when Claude Code's
   * record showed it, `inBox` when main's check saw it still in Claude's box, `sending` while its check may still
   * answer and the bound (sendProofBoundMs from its Return) has not passed, else `unconfirmed`. Its session and
   * where its transcript stood (`history`) are its baseline: only its own session's message after that item settles
   * it (one kept with none settles by nothing the transcript shows, unless proved). One sent with no session named
   * keeps that rule (noSession: only a message provably after it). A bubble already shown takes main's newer word
   * only (checked); with `add` false no bubble is added. The ids of the restored bubbles still sending and when their
   * bound passes.
   */
  restore(entries: readonly UnprovedSend[], nowMs: number, add = true): { readonly id: string; readonly boundAt: number }[] {
    const pending: { id: string; boundAt: number }[] = [];
    let added = false;
    for (const entry of entries) {
      if (this.released.has(entry.id)) continue;
      const shown = this.items.find((item) => item.kept === entry.id);
      if (shown !== undefined) {
        if (entry.outcome !== "checking") this.checked(shown.id, entry.outcome);
        continue;
      }
      if (!add) continue;
      const boundAt = entry.sentAt + sendProofBoundMs;
      const noSession = entry.session === null;
      const state: PendingState =
        entry.outcome === "taken"
          ? noSession
            ? "terminalOnly"
            : "sent"
          : entry.outcome === "stillInBox"
            ? "inBox"
            : entry.outcome === "checking" && nowMs < boundAt
              ? "sending"
              : "unconfirmed";
      this.serial += 1;
      const id = `pending-${this.serial}`;
      const key = `${entry.hostId}/${entry.paneId}`;
      if (entry.history !== undefined) {
        this.baselines.set(id, { before: emptyIDs, anchor: entry.history.anchor, seenPops: new Set() });
        this.anchored.add(id);
      }
      this.items = [
        ...this.items,
        {
          id,
          key,
          text: entry.text,
          match: matchText(entry.text),
          attachments: sentAttachments(entry.text),
          sentAtMs: entry.sentAt,
          state,
          scope: { terminalID: entry.terminalID, session: entry.session },
          kept: entry.id,
          restored: true,
          ...(noSession ? { noSession: true as const } : {}),
          ...(state === "sent" ? { proved: true as const } : {}),
          ...(state === "sending" ? { checking: true as const } : {}),
        },
      ];
      added = true;
      if (state === "sending") pending.push({ id, boundAt });
    }
    if (added) {
      this.changed();
      // Brought back after its pane's live read was already observed: judged now against that read (the newest rows
      // at hand, the same session shown), as that read would have judged it; with no later read on a quiet session
      // nothing else would.
      for (const key of new Set(entries.map((entry) => `${entry.hostId}/${entry.paneId}`))) this.reobserve(key);
    }
    return pending;
  }

  /** It was not sent: no bubble (the box keeps the text and says why). */
  failed(id: string): void {
    // The send failed whether or not the transcript already took its bubble; told first, before the list changes.
    for (const listener of this.failures) listener(id);
    const next = this.items.filter((item) => item.id !== id);
    if (next.length === this.items.length) return;
    this.baselines.delete(id);
    this.restoredPopBaselines.delete(id);
    this.fileAtSend.delete(id);
    this.anchored.delete(id);
    this.items = next;
    this.changed();
  }

  /** Chat stopped following the pane: what it held is no baseline for later sends. */
  unfollow(key: string): void {
    if (this.following?.key === key) this.following = null;
    this.clearedFor.delete(key);
    this.lastCurrent.delete(key);
  }

  /** `observe`'s settling and look again for `key`, on its latest current read, while the pane still shows that session. */
  private reobserve(key: string): void {
    const last = this.lastCurrent.get(key);
    if (last === undefined) return;
    const shownScope = this.scopes.get(key) ?? null;
    if (last.scope === null || shownScope === null || last.scope.session !== shownScope.session || scopeChanged(last.scope, shownScope)) return;
    this.settleOn(key, last.timeline, shownScope);
    this.lookFor(key, last.timeline, shownScope);
  }

  /**
   * A new timeline for the pane. Only a live one counts: it becomes the
   * baseline of the sends that had none (never their match), and the others'
   * messages that it now has after their baseline make their bubbles go. One
   * that is not live lets the pane's followed timeline go. `current`: it has the transcript's newest rows at hand
   * (the page's `newestAtHand`); only such a timeline tells that nothing answered a send (`unansweredSend`), and only
   * such a timeline asks main to look (`lookFor`), now or for a bubble brought back after it (`restore`). `cleared`:
   * the session Chat shows cleared for the pane (the update's `cleared`): `timeline` is then the conversation's rows
   * under the cleared line (the update's `feed`), which still prove the bubbles sent before the clear, and Chat shows no
   * rows, the baseline of a send now.
   */
  observe(key: string, timeline: ChatTimeline, live = true, current = false, cleared: string | null = null): void {
    if (!live) {
      // Loading or unavailable: what it showed is no baseline for a send now.
      if (this.following?.key === key) this.following = null;
      this.lastCurrent.delete(key);
      this.recentLive.delete(key);
      this.clearedFor.delete(key);
      return;
    }
    if (cleared === null) this.clearedFor.delete(key);
    else this.clearedFor.set(key, cleared);
    const shownScope = this.scopes.get(key) ?? null;
    const shownTimeline = cleared === null ? timeline : noRows;
    this.following = { key, timeline: shownTimeline, scope: shownScope, current, cleared };
    this.recentLive.set(key, { timeline: shownTimeline, scope: shownScope, current });
    this.revalidateProvisionalHides(key, timeline, shownScope, current && !timeline.newerWaiting);
    this.settleOn(key, timeline, shownScope);
    // A saved, partial or superseded read never asks: only one with the transcript's newest rows at hand.
    if (!current) {
      this.lastCurrent.delete(key);
      return;
    }
    this.lastCurrent.set(key, { timeline, scope: shownScope });
    // What it could not settle and may no longer be waiting: main looks.
    this.lookFor(key, timeline, shownScope);
  }

  /** `observe`'s settling: the bubbles of `key` this live timeline holds go (shown with `shownScope`). */
  private settleOn(key: string, timeline: ChatTimeline, shownScope: PaneScope | null): void {
    // Claims are the session's they were read in: another session named in the pane starts with none.
    const session = shownScope?.session ?? null;
    if (session !== null) {
      const was = this.claimedIn.get(key);
      if (was !== undefined && was !== session) {
        this.claimed.delete(key);
        this.settled.delete(key);
        this.dismissedPopCredits.delete(key);
        this.consumedPops.delete(key);
        this.returnedIds.delete(key);
        this.provisionalTakenBack.delete(key);
      }
      this.claimedIn.set(key, session);
    }
    this.consumeDismissedPops(key, timeline.queuePopped ?? []);
    // A kept message waits only on its own session: a timeline of another (or, for one brought back, of a session not
    // known yet) is no baseline and no match for it. One brought back with its history is matched only by a timeline
    // that still holds its anchor.
    const waiting = this.items.filter((item) => item.key === key && !this.blindTo(item, shownScope, timeline));
    const newerWaiting = timeline.newerWaiting === true;
    const restoredForPop = newerWaiting
      ? []
      : this.items.filter(
          (item) =>
            item.key === key &&
            item.restored === true &&
            item.noSession !== true &&
            item.shell === undefined &&
            shownScope !== null &&
            item.scope !== null &&
            item.scope.session !== null &&
            shownScope.session === item.scope.session &&
            !scopeChanged(item.scope, shownScope) &&
            !waiting.includes(item),
        );
    if (waiting.length === 0 && restoredForPop.length === 0) return;
    let claimed = this.claimed.get(key);
    const matched = new Set<string>();
    /** Each matched bubble's message. */
    const landed = new Map<string, string>();
    /** Bubbles whose baseline is this timeline (never their match). */
    const fresh = new Set<string>();
    const shells = waiting.filter((item) => item.shell !== undefined);
    // One flattening for the whole call; your command rows only when a shell line waits.
    const flat = flatten(timeline, shells.length > 0);
    const taken = (id: string): boolean => claimed?.has(id) ?? false;
    const claim = (item: PendingMessage, id: string): void => {
      if (claimed === undefined) {
        claimed = new Set();
        this.claimed.set(key, claimed);
      }
      claimed.add(id);
      matched.add(item.id);
      landed.set(item.id, id);
    };
    /**
     * `item`'s match among `placed` after its baseline, or null: not there at the send, not taken, timed no more than
     * the clock slack before the send (or with no time), and the same by `same`.
     */
    const after = (item: PendingMessage, baseline: Baseline, placed: readonly Placed[], same: (message: ChatUserMessage) => boolean): string | null =>
      messagesAfter(flat, placed, baseline).find(
        (message) =>
          !baseline.before.has(message.id) &&
          !taken(message.id) &&
          !this.olderThanSend(item, message.id, timeline) &&
          (message.time === null || message.time >= item.sentAtMs / 1_000 - clockSlackSeconds) &&
          same(message),
      )?.id ?? null;
    /** `item` with no baseline yet: the message it settles into at once (`adoptedMatch`), else this timeline is its baseline. */
    const first = (item: PendingMessage): void => {
      // A send with no baseline yet (not followed at send, no session, or transcript not written yet) whose first
      // live transcript already holds its strictly newer message settles into it at once instead of locking it into
      // the baseline. One brought back with no history takes no baseline either: nothing tells its message from history.
      const adopted = this.adoptedMatch(item, flat, taken, timeline, shownScope);
      if (adopted !== null) {
        claim(item, adopted);
        return;
      }
      if (item.restored === true && item.noSession !== true) return;
      this.baselines.set(item.id, baselineOf(flat, item.shell !== undefined));
      fresh.add(item.id);
      this.tellHistory(item);
    };
    // Antigravity CLI's with a baseline have a rule of their own (`settleAgy`).
    const agy = waiting.filter((item) => item.agy === true && item.noSession !== true && item.restored !== true && this.baselines.has(item.id));
    // Ordinary bubbles first, oldest first: your messages are theirs before a shell line's.
    for (const item of waiting) {
      if (item.shell !== undefined || agy.includes(item)) continue;
      const baseline = this.baselines.get(item.id);
      if (baseline === undefined) {
        first(item);
        continue;
      }
      const found = after(item, baseline, flat.users, (message) => sameSend(item, message));
      if (found !== null) claim(item, found);
    }
    // The rest settle on a later message of yours made
    // of their texts, the interrupt line taken off first: Claude's joined
    // queue after an Esc, glued text from older builds. Only a message they
    // cover whole (with the texts that settled before; nothing else in it but
    // space) settles them, and it takes two parts, or one after an interrupt
    // line: "yes" never settles on "yes please". A shell line is never one of them.
    const open = waiting.filter(
      (item) =>
        item.agy !== true &&
        !matched.has(item.id) &&
        !fresh.has(item.id) &&
        item.match !== "" &&
        item.shell === undefined &&
        item.noSession !== true &&
        item.restored !== true &&
        this.baselines.has(item.id),
    );
    if (open.length > 0) {
      const earlier = (this.settled.get(key) ?? []).map((entry) => entry.match).filter((match) => match !== "");
      const later = new Map(open.map((item) => [item.id, new Set(messagesAfter(flat, flat.users, this.baselines.get(item.id)!).map((message) => message.id))]));
      for (const { message } of flat.users) {
        if (claimed?.has(message.id) ?? false) continue;
        const stripped = interruptedThen(message.text) !== null;
        let text = containedText(message.text);
        if (text === "") continue;
        const parts: PendingMessage[] = [];
        for (const item of open) {
          if (matched.has(item.id) || !(later.get(item.id)?.has(message.id) ?? false)) continue;
          if (this.baselines.get(item.id)!.before.has(message.id)) continue;
          if (this.olderThanSend(item, message.id, timeline)) continue;
          if (message.time !== null && message.time < item.sentAtMs / 1_000 - clockSlackSeconds) continue;
          const at = text.indexOf(item.match);
          if (at < 0) continue;
          text = `${text.slice(0, at)}\u0000${text.slice(at + item.match.length)}`;
          parts.push(item);
        }
        if (parts.length === 0) continue;
        let count = parts.length;
        for (const match of earlier) {
          const at = text.indexOf(match);
          if (at < 0) continue;
          text = `${text.slice(0, at)}\u0000${text.slice(at + match.length)}`;
          count += 1;
        }
        // What is left is a start of a message an Esc brought back (whole rows of it its clear did not reach,
        // joined to the next prompt in Claude's box): it counts as a part.
        const rest = text.split("\u0000").join(" ").replace(/\s+/g, " ").trim();
        if (rest !== "" && (this.returned.get(key) ?? []).some((back) => back === rest || back.startsWith(`${rest} `))) {
          text = "";
          count += 1;
        }
        if (text.split("\u0000").join("").replace(/\s/g, "") !== "" || count < (stripped ? 1 : 2)) continue;
        for (const item of parts) claim(item, message.id);
      }
    }
    if (agy.length > 0) this.settleAgy(agy, flat, timeline, taken, matched, claim, landed);
    // Then the shell lines, oldest first: a command row of their command; only when none, a message of yours no
    // ordinary bubble took, by the literal rule (the whole `!` line, its text and attachments).
    for (const item of shells) {
      const baseline = this.baselines.get(item.id);
      if (baseline === undefined) {
        first(item);
        continue;
      }
      const found = after(item, baseline, flat.rows, (row) => sameCommand(item, row)) ?? after(item, baseline, flat.users, (message) => sameSend(item, message));
      if (found !== null) claim(item, found);
    }
    const popWaiting = restoredForPop.length === 0 ? waiting : [...waiting, ...restoredForPop];
    const popped = this.queuePulls(key, popWaiting, flat, matched, fresh, newerWaiting);
    if (matched.size === 0 && popped.size === 0) return;
    const log = [...(this.settled.get(key) ?? [])];
    for (const item of waiting) {
      const message = landed.get(item.id);
      // A shell line's row is no message of yours: no part of a joined one, nothing an Esc puts back.
      if (message !== undefined && item.shell === undefined) log.push({ message, match: item.match, text: item.text });
    }
    this.settled.set(key, log.slice(-16));
    this.settleStopped(waiting.filter((item) => !popped.has(item.id) && item.agy !== true), matched, landed, flat.items);
    for (const id of matched) this.settledIds.push(id);
    this.settledIds.splice(0, Math.max(0, this.settledIds.length - settledIdsKept));
    for (const id of popped) this.tookBack(id, true);
    this.removeBubbles(new Set([...matched, ...popped]));
  }

  /**
   * Antigravity CLI's `bubbles` (oldest first, each with its baseline): one walk over the rows after their baselines, in
   * the record's order, so that reading the record in one piece or row by row ends the same.
   *
   * A stop puts back in the CLI's box the bubbles sent before it: those whose baseline is before it and that went, by
   * the clock with no slack, before your first message after it (one with no time: those already `stopped`). At a
   * message of yours, each of its lines taken once at most (one an earlier read gave to a bubble is taken whole):
   * the bubbles put back, oldest first; one bubble typed behind their text; the others that may have gone with it,
   * oldest first; and the ones put back that nothing matched go too: their words were in the box.
   */
  private settleAgy(
    bubbles: readonly PendingMessage[],
    flat: Flat,
    timeline: ChatTimeline,
    taken: (id: string) => boolean,
    matched: Set<string>,
    claim: (item: PendingMessage, id: string) => void,
    landed: Map<string, string>,
  ): void {
    const from = new Map(bubbles.map((item) => [item.id, baselineEnd(flat, this.baselines.get(item.id)!)]));
    let stop = -1;
    for (let index = Math.min(...from.values()) + 1; index < flat.items.length; index += 1) {
      const row = flat.items[index]!;
      if (row.type === "notice" && row.value.kind === "interrupted") stop = index;
      if (row.type !== "user") continue;
      const message = row.value;
      const time = message.time;
      const after = bubbles.filter((item) => !matched.has(item.id) && from.get(item.id)! < index && !this.olderThanSend(item, message.id, timeline));
      const back = after.filter((item) => from.get(item.id)! < stop && (time === null ? item.stopped === true : item.sentAtMs / 1_000 < time));
      const others = after.filter((item) => !back.includes(item) && (time === null || time >= item.sentAtMs / 1_000 - clockSlackSeconds));
      stop = -1;
      let untouched = !taken(message.id);
      const lines: Lines = untouched ? visibleLines(message.text) : [];
      const settle = (item: PendingMessage, whole: boolean): void => {
        untouched = false;
        claim(item, message.id);
        // The message is more than this bubble: a take-back never hides it for this one's text.
        if (!whole) landed.delete(item.id);
      };
      const take = (item: PendingMessage): void => {
        const whole = untouched && sameSend(item, message);
        if (whole) lines.fill(null);
        if (whole || takeLines(lines, item.match)) settle(item, whole);
      };
      back.forEach(take);
      const texts = back.map((item) => item.text);
      const behind = others.find((item) => takeBehind(lines, item.match, texts));
      if (behind !== undefined) settle(behind, false);
      for (const item of others) if (item !== behind) take(item);
      for (const item of back) matched.add(item.id);
    }
    // A stop with no message of yours after it: what it put back is in the box.
    const stopped = new Set(bubbles.filter((item) => !matched.has(item.id) && from.get(item.id)! < stop).map((item) => item.id));
    if (bubbles.every((item) => matched.has(item.id) || stopped.has(item.id) === (item.stopped === true))) return;
    this.items = this.items.map((item) => {
      if (stopped.has(item.id)) return { ...item, stopped: true as const, state: item.state === "notSent" ? ("sent" as const) : item.state };
      if (item.stopped !== true || !bubbles.some((one) => one.id === item.id)) return item;
      const { stopped: _stopped, ...rest } = item;
      return rest;
    });
    this.changed();
  }

  /** Consumes short-lived credits recorded when take-back retired bubble(s) directly before the feed polled their popAll. */
  private consumeDismissedPops(key: string, pops: readonly ChatQueuePop[]): void {
    const credits = this.dismissedPopCredits.get(key);
    if (credits === undefined || credits.length === 0) return;
    const nowMs = Date.now();
    const active = credits.filter((credit) => nowMs - credit.dismissedAtMs < dismissedPopCreditMs);
    if (active.length === 0) {
      this.dismissedPopCredits.delete(key);
      return;
    }
    const consumed = [...(this.consumedPops.get(key) ?? [])];
    const consumedSet = new Set(consumed);
    let remaining = active;
    let consumedChanged = false;
    for (const pop of pops) {
      if (remaining.length === 0) break;
      if (consumedSet.has(pop.id)) continue;
      const eligible = remaining.filter(
        (credit) => !credit.knownPops.has(pop.id) && (pop.time === null || pop.time >= credit.sentAtMs / 1_000 - popClockJitterSeconds),
      );
      if (eligible.length === 0) continue;
      const used = pop.content === null ? eligible : poppedRun(pop.content, eligible);
      if (used.length === 0) continue;
      const usedSet = new Set(used);
      remaining = remaining.filter((credit) => !usedSet.has(credit));
      consumed.push(pop.id);
      consumedSet.add(pop.id);
      consumedChanged = true;
    }
    if (remaining.length === 0) this.dismissedPopCredits.delete(key);
    else this.dismissedPopCredits.set(key, remaining);
    if (consumedChanged) this.consumedPops.set(key, consumed.slice(-consumedPopIdsKept));
  }

  /** A pop never claims a transcript message. Replaying the same snapshot cannot take a second copy. */
  private queuePulls(
    key: string,
    waiting: readonly PendingMessage[],
    flat: Flat,
    matched: ReadonlySet<string>,
    fresh: ReadonlySet<string>,
    newerWaiting: boolean,
  ): Set<string> {
    const popped = new Set<string>();
    const freshRestored = new Set<string>();
    if (!newerWaiting) {
      const tailAnchor = flat.items.at(-1)?.value.id ?? null;
      for (const item of waiting) {
        if (item.restored !== true || item.noSession === true || item.shell !== undefined) continue;
        if (this.restoredPopBaselines.has(item.id)) continue;
        this.restoredPopBaselines.set(item.id, { seenPops: new Set(flat.pops.map((pop) => pop.id)), anchor: tailAnchor });
        freshRestored.add(item.id);
      }
    }
    const consumed = new Set(this.consumedPops.get(key) ?? []);
    const timelyPop = (pop: ChatQueuePop, sentAt: number, strictlyAfterAnchor: boolean): boolean => {
      if (strictlyAfterAnchor) return pop.time === null || pop.time >= sentAt - clockSlackSeconds;
      if (pop.content === null) return pop.time !== null && pop.time >= sentAt;
      return pop.time === null || pop.time >= sentAt - popClockJitterSeconds;
    };
    const withinBaseline = (pop: ChatQueuePop, anchorId: string | null, sentAt: number, afterIndex: () => number): boolean => {
      if (anchorId === null) {
        if (pop.afterItemId === null) return timelyPop(pop, sentAt, false);
        const at = afterIndex();
        return at < 0 ? pop.time !== null && pop.time > sentAt : timelyPop(pop, sentAt, true);
      }
      const anchor = flat.items.findIndex((entry) => entry.value.id === anchorId);
      // When the anchor has scrolled away, only a strictly newer timestamp proves order.
      if (anchor < 0) return pop.time !== null && pop.time > sentAt;
      const at = afterIndex();
      if (at < anchor) return false;
      return timelyPop(pop, sentAt, at > anchor);
    };
    for (const pop of flat.pops) {
      if (consumed.has(pop.id)) {
        for (const item of waiting) {
          this.baselines.get(item.id)?.seenPops.add(pop.id);
          this.restoredPopBaselines.get(item.id)?.seenPops.add(pop.id);
        }
        continue;
      }
      let after: number | undefined;
      const afterIndex = (): number => {
        after ??= pop.afterItemId === null ? -1 : flat.items.findIndex((entry) => entry.value.id === pop.afterItemId);
        return after;
      };
      const candidates = waiting.filter((item) => {
        if (matched.has(item.id) || popped.has(item.id) || item.shell !== undefined || item.noSession === true) return false;
        const sentAt = item.sentAtMs / 1_000;
        if (item.restored === true) {
          if (newerWaiting || freshRestored.has(item.id)) return false;
          const popBaseline = this.restoredPopBaselines.get(item.id);
          if (popBaseline === undefined || popBaseline.seenPops.has(pop.id)) return false;
          popBaseline.seenPops.add(pop.id);
          if (item.state !== "sent" || item.looking === true) return false;
          return withinBaseline(pop, popBaseline.anchor, sentAt, afterIndex);
        }
        if (item.state !== "sending" && item.state !== "sent") return false;
        const baseline = this.baselines.get(item.id);
        // Without a live read at Send, a first snapshot must prove the pull strictly newer, like adoptedMatch.
        if (fresh.has(item.id)) {
          if (pop.content === null && !mayBeQueued(item)) return false;
          return pop.time !== null && pop.time > sentAt;
        }
        if (baseline === undefined || baseline.seenPops.has(pop.id)) return false;
        baseline.seenPops.add(pop.id);
        // A bare (content-less) popAll may only retire bubbles already confirmed written (sent, or past Return).
        if (pop.content === null && !mayBeQueued(item)) return false;
        return withinBaseline(pop, baseline.anchor, sentAt, afterIndex);
      });
      const pulled = pop.content === null ? candidates : poppedRun(pop.content, candidates);
      for (const item of pulled) popped.add(item.id);
    }
    return popped;
  }

  private removeBubbles(ids: ReadonlySet<string>): void {
    for (const id of ids) {
      this.baselines.delete(id);
      this.restoredPopBaselines.delete(id);
      this.fileAtSend.delete(id);
      this.anchored.delete(id);
    }
    const removed = this.items.filter((item) => ids.has(item.id));
    this.items = this.items.filter((item) => !ids.has(item.id));
    this.release(removed);
    this.changed();
  }

  /**
   * The message `id` of `timeline` was read from a line that starts before the end of the file at `item`'s Send
   * (`fileAtSend`): the same path and inode, the file not shorter now and not reset since (the follow's reset
   * count unchanged), so that line was there before the press.
   * Not known (no mark, no `rowFile`, another file, the file cut or reset, no line start for the message): false.
   */
  private olderThanSend(item: PendingMessage, id: string, timeline: ChatTimeline): boolean {
    const sent = this.fileAtSend.get(item.id);
    const rows = timeline.rowFile;
    if (sent === undefined || rows === undefined || rows.path !== sent.path || rows.inode !== sent.inode || rows.resets !== sent.resets || rows.end < sent.end) return false;
    const start = rows.starts[id];
    return start !== undefined && start < sent.end;
  }

  /**
   * `item` is not this timeline's to settle: a kept message whose session is not the one shown (its destination is
   * kept through a session change), one brought back while the shown session is not known yet, or one brought back
   * with its history whose anchor this timeline does not hold.
   */
  private blindTo(item: PendingMessage, shown: PaneScope | null, timeline: ChatTimeline): boolean {
    // Sent while cleared and not yet the new conversation's: the old conversation's rows never settle it.
    if (item.opens !== undefined) return true;
    // Another terminal or session than the one this send went to: never baseline, settle, or stop-drop it here.
    if (item.scope !== null && shown !== null && scopeChanged(item.scope, shown)) return true;
    if (item.restored !== true) return false;
    if (shown === null || (item.scope !== null && item.scope.session !== null && shown.session !== item.scope.session)) return true;
    if (!this.anchored.has(item.id)) return false;
    const anchor = this.baselines.get(item.id)?.anchor ?? null;
    return anchor !== null && !timeline.turns.some((turn) => turn.items.some((one) => one.value.id === anchor));
  }

  /**
   * Main is asked to look (onLook) for the bubbles of `key` with kept copies, their own session the one `timeline`
   * shows, that this timeline cannot settle by their own rule (one brought back with no item kept for it; its item not
   * on show; or an empty transcript at its send while this timeline starts after the file's start) and that may no
   * longer be waiting: a message of yours here began a turn after it went (`later`, asked once per run), or, for one
   * brought back, a message of its text and attachments here is timed no more than the clock's slack before it (`own`,
   * asked again once a later turn shows). One sent in this run counts only once it has a baseline (Chat followed its
   * pane while the session grew past what Chat reads); its own message after its item, read now, settles it as before.
   * Until main answers they are not shown (`looking`). Nothing asked with no listener.
   */
  private lookFor(key: string, timeline: ChatTimeline, shown: PaneScope | null): void {
    if (this.looks.size === 0 || shown === null || shown.session === null) return;
    const asked = new Map<string, "own" | "later">();
    for (const item of this.items) {
      if (item.key !== key || item.kept === undefined || item.noSession === true || item.looking === true) continue;
      if (this.looked.get(item.id) === "later" || item.scope === null || item.scope.session !== shown.session || scopeChanged(item.scope, shown)) continue;
      const restored = item.restored === true;
      // Its baseline's item: one brought back has it only with its history; one sent here once it has a baseline.
      const baseline = this.baselines.get(item.id);
      if (!restored && baseline === undefined) continue;
      const anchor = restored && !this.anchored.has(item.id) ? undefined : (baseline?.anchor ?? null);
      const tells =
        anchor === undefined ? false : anchor === null ? timeline.earlier === "none" : timeline.turns.some((turn) => turn.items.some((one) => one.value.id === anchor));
      if (tells) continue;
      const sentAt = item.sentAtMs / 1_000;
      // A turn a message of yours began after it went (not one the window starts inside: its first item is no message).
      if (timeline.turns.some((turn) => turn.items[0]?.type === "user" && turn.startedAt !== null && turn.startedAt > sentAt)) {
        asked.set(item.id, "later");
        continue;
      }
      const own =
        restored &&
        timeline.turns.some((turn) =>
          turn.items.some((one) => one.type === "user" && (one.value.time === null || one.value.time >= sentAt - clockSlackSeconds) && sameSend(item, one.value)),
        );
      if (own && !this.looked.has(item.id)) asked.set(item.id, "own");
    }
    if (asked.size === 0) return;
    for (const [id, why] of asked) this.looked.set(id, why);
    this.items = this.items.map((item) => (asked.has(item.id) ? { ...item, looking: true as const } : item));
    this.changed();
    const items = this.items.flatMap((item) => (asked.has(item.id) && item.kept !== undefined ? [{ id: item.id, kept: item.kept }] : []));
    for (const listener of this.looks) listener(items);
  }

  /**
   * The message a send with no baseline yet (not followed at send, noSession/terminalOnly, or noTranscript) settles
   * into in the first live timeline after it, or null (the timeline becomes its baseline as usual).
   *
   * For a normal or no-session send, only a message that is provably this send counts: timed strictly after the send
   * (no negative slack; a message on the same second or with no time never), not older than the send's file mark, its
   * text and attachments, not taken by another bubble, and the pane's terminal and session matching the send's. The
   * first such message in the transcript's order: `observe` asks for the sends in the order they went, so with two
   * identical sends the first takes the first new message and the second the second (take-back then hides the right
   * one). An identical message timed at or before the send cannot be told from history and stays excluded.
   *
   * A send made into a transcript not written yet (noTranscript) settles the same way, in its terminal and session,
   * into a message timed no more than the clock slack before it or with no time: the file did not exist at the send,
   * so this first live transcript holds no history from before it. One older than the slack is never taken.
   */
  private adoptedMatch(
    item: PendingMessage,
    flat: Flat,
    taken: (id: string) => boolean,
    timeline: ChatTimeline,
    shownScope: PaneScope | null,
  ): string | null {
    if (item.opens !== undefined) return null;
    // Brought back with no history but proved by Claude Code's record (a line of its session after its Return): it
    // settles into its session's newest message of its text not taken by another bubble (the session is checked by
    // blindTo). Not proved: nothing tells it from history, so nothing settles it.
    if (item.restored === true && item.noSession !== true) {
      if (item.proved !== true) return null;
      const newest = (placed: readonly Placed[], same: (message: ChatUserMessage) => boolean): string | null =>
        placed.findLast(({ message }) => !taken(message.id) && same(message))?.message.id ?? null;
      const row = item.shell === undefined ? null : newest(flat.rows, (message) => sameCommand(item, message));
      return row ?? newest(flat.users, (message) => sameSend(item, message));
    }
    const unwritten = item.noTranscript === true;
    const now = shownScope;
    if (item.scope !== null && now !== null && scopeChanged(item.scope, now)) return null;
    const sentAt = item.sentAtMs / 1_000;
    // Sent into a transcript not written yet: its first live transcript has no history from before the send, so
    // the clock slack applies (the other machine's clock may be behind), and a message with no time counts.
    const timely = (time: number | null): boolean => (unwritten ? time === null || time >= sentAt - clockSlackSeconds : time !== null && time > sentAt);
    const firstOf = (placed: readonly Placed[], same: (message: ChatUserMessage) => boolean): string | null =>
      placed.find(({ message }) => !taken(message.id) && !this.olderThanSend(item, message.id, timeline) && timely(message.time) && same(message))?.message.id ?? null;
    // A shell line: the first command row of its command the same way; only when none, a message of its own `!` line.
    const row = item.shell === undefined ? null : firstOf(flat.rows, (message) => sameCommand(item, message));
    return row ?? firstOf(flat.users, (message) => sameSend(item, message));
  }

  /**
   * A bubble the backstop leaves alone at `nowMs`: sent into a transcript not written yet, no live transcript of the
   * pane seen since (no baseline), and not yet `notSentWhileWorkingMs` old.
   */
  private awaitingTranscript(item: PendingMessage, nowMs: number): boolean {
    return item.noTranscript === true && !this.baselines.has(item.id) && nowMs - item.sentAtMs < notSentWhileWorkingMs;
  }

  /**
   * Whether the pane has a bubble Herdr took that the short backstop leaves alone for now (awaitingTranscript); a
   * shell line is never the short backstop's, so it never keeps that timer going.
   */
  awaitsTranscript(key: string, nowMs: number = Date.now()): boolean {
    return this.items.some((item) => item.key === key && item.state === "sent" && item.shell === undefined && this.awaitingTranscript(item, nowMs));
  }

  /** A queue reply can retire only the bubble that was asked about, never a settled row or a later copy. */
  dismissQueued(key: string, id: string, returned: boolean): void {
    const item = this.item(id);
    if (item === undefined || item.key !== key || !mayBeQueued(item)) return;
    this.recordDismissedPop(key, item);
    if (returned) this.recordReturned(key, item.match);
    this.tookBack(id);
    this.removeBubbles(new Set([id]));
  }

  private recordDismissedPop(key: string, item: PendingMessage): void {
    const nowMs = Date.now();
    const knownPops = new Set<string>();
    const baseline = this.baselines.get(item.id);
    if (baseline !== undefined) for (const popId of baseline.seenPops) knownPops.add(popId);
    const restored = this.restoredPopBaselines.get(item.id);
    if (restored !== undefined) for (const popId of restored.seenPops) knownPops.add(popId);
    if (this.following?.key === key) {
      for (const pop of this.following.timeline.queuePopped ?? []) knownPops.add(pop.id);
    }
    const existing = (this.dismissedPopCredits.get(key) ?? []).filter((credit) => nowMs - credit.dismissedAtMs < dismissedPopCreditMs);
    existing.push({ text: item.text, sentAtMs: item.sentAtMs, knownPops, dismissedAtMs: nowMs });
    existing.sort((a, b) => a.sentAtMs - b.sentAtMs);
    this.dismissedPopCredits.set(key, existing.slice(-takeBackKept));
  }

  private recordReturned(key: string, match: string): void {
    this.markBack(key, match);
    if (match !== "") this.returned.set(key, [...(this.returned.get(key) ?? []).filter((back) => back !== match), match].slice(-takeBackKept));
  }

  private recordReturnedId(key: string, id: string, scope: PaneScope | null): void {
    if (id === "") return;
    const existing = this.returnedIds.get(key);
    if (existing !== undefined && existing.scope !== null && scope !== null && followedScopeChanged(existing.scope, scope)) {
      this.returnedIds.set(key, { scope, ids: [id] });
      return;
    }
    const mergedScope =
      existing === undefined || existing.scope === null
        ? scope
        : scope === null
          ? existing.scope
          : { terminalID: scope.terminalID || existing.scope.terminalID, session: scope.session ?? existing.scope.session };
    const nextIds = [...(existing?.ids ?? []).filter((one) => one !== id), id].slice(-returnedIdsKept);
    this.returnedIds.set(key, { scope: mergedScope, ids: nextIds });
  }

  private revalidateProvisionalHides(key: string, timeline: ChatTimeline, shownScope: PaneScope | null, complete: boolean): void {
    const entries = this.provisionalTakenBack.get(key);
    if (entries === undefined || entries.length === 0) return;
    const remaining: { readonly id: string; readonly scope: PaneScope | null }[] = [];
    let unhid = false;
    let hidden = this.takenBack.get(key);
    for (const entry of entries) {
      if (entry.scope !== null && shownScope !== null && followedScopeChanged(entry.scope, shownScope)) {
        continue;
      }
      const state = timelineAnswerState(timeline, entry.id);
      if (state === "answered") {
        if (hidden !== undefined && hidden.has(entry.id)) {
          const next = new Set(hidden);
          next.delete(entry.id);
          if (next.size === 0) {
            this.takenBack.delete(key);
            hidden = undefined;
          } else {
            this.takenBack.set(key, next);
            hidden = next;
          }
          unhid = true;
        }
        continue;
      }
      if (!complete) remaining.push(entry);
    }
    if (remaining.length === 0) this.provisionalTakenBack.delete(key);
    else this.provisionalTakenBack.set(key, remaining);
    if (unhid) this.changed();
  }

  /**
   * The pane's live timeline if actively followed, or its most recent live timeline on the same scope
   * (e.g. after switching from Chat to the Terminal tab while `afterStop` is in flight), along with whether
   * the snapshot is provisional (unfollowed or partial) and needs revalidation on the next complete live update.
   */
  private timelineSnapshotFor(
    key: string,
    requireCurrent = false,
  ): { readonly timeline: ChatTimeline; readonly scope: PaneScope | null; readonly provisional: boolean } | null {
    if (this.following !== null && this.following.key === key) {
      if (requireCurrent && !this.following.current) return null;
      return {
        timeline: this.following.timeline,
        scope: this.following.scope ?? this.scopes.get(key) ?? null,
        provisional: !this.following.current || this.following.timeline.newerWaiting === true,
      };
    }
    const recent = this.recentLive.get(key);
    if (recent === undefined) return null;
    if (requireCurrent && !recent.current) return null;
    const now = this.scopes.get(key) ?? null;
    if (recent.scope !== null && now !== null && followedScopeChanged(recent.scope, now)) return null;
    return {
      timeline: recent.timeline,
      scope: recent.scope ?? now,
      provisional: true,
    };
  }

  /**
   * The newest visible user message in `timeline` when strictly nothing answered it (zero assistant replies,
   * tool calls, progress updates, or later user turns after it, and `!timeline.newerWaiting`).
   */
  private newestUnansweredUser(timeline: ChatTimeline, key: string): ChatUserMessage | null {
    const visible = withoutTakenBack(timeline, this.takenBackFor(key));
    const newest = userMessages(visible).at(-1);
    if (newest === undefined) return null;
    return unansweredMessage(visible, newest.id) ? newest : null;
  }

  /**
   * Claude Code put `text` (your last send) back in its box:
   * the newest bubble with that text goes, or, already settled and still unanswered, the message it
   * settled into is no longer shown. Also handles cross-device / post-reload unanswered user messages
   * in the live timeline and in-flight tab switches (`unfollow` on the same scope). When `messageId` is
   * provided, hides only that exact row ID and never targets another row of the same text. Hides made from
   * unfollowed or partial snapshots are marked provisional and revalidated on the next complete live update.
   * False when none is found.
   */
  takeBack(key: string, text: string, messageId?: string | null): boolean {
    const match = matchText(text);
    const targetId = messageId !== undefined && messageId !== null && messageId !== "" ? messageId : null;
    const shownScope = this.scopes.get(key) ?? null;
    this.recordReturned(key, match);
    if (targetId !== null) this.recordReturnedId(key, targetId, shownScope);
    // Never a shell line: Claude Code ran it, it puts nothing back.
    const bubble = this.items.findLast((item) => item.key === key && item.match === match && item.shell === undefined);
    if (bubble !== undefined) {
      this.tookBack(bubble.id);
      this.removeBubbles(new Set([bubble.id]));
      return true;
    }
    // Never hide a user row that already has an assistant reply, other non-interrupt items, or a later turn.
    const snapshot = this.timelineSnapshotFor(key, false);
    if (snapshot === null) return false;
    const visible = withoutTakenBack(snapshot.timeline, this.takenBackFor(key));
    const hideRow = (id: string): true => {
      this.recordReturnedId(key, id, snapshot.scope);
      this.takenBack.set(key, new Set([...(this.takenBack.get(key) ?? []), id]));
      if (snapshot.provisional) {
        const existing = (this.provisionalTakenBack.get(key) ?? []).filter((entry) => entry.id !== id);
        existing.push({ id, scope: snapshot.scope });
        this.provisionalTakenBack.set(key, existing.slice(-returnedIdsKept));
      }
      this.changed();
      return true;
    };
    const log = this.settled.get(key) ?? [];
    if (targetId !== null) {
      const settledMatch = log.findLast((entry) => entry.message === targetId);
      if (settledMatch !== undefined && unansweredMessage(visible, targetId)) {
        this.settled.set(key, log.filter((entry) => entry !== settledMatch));
        return hideRow(targetId);
      }
      const exactUser = userMessages(visible).find((message) => message.id === targetId);
      if (exactUser === undefined || matchText(exactUser.text) !== match || !unansweredMessage(visible, targetId)) return false;
      return hideRow(targetId);
    }
    const found = log.findLast((entry) => entry.match === match);
    if (found !== undefined && unansweredMessage(visible, found.message)) {
      this.settled.set(key, log.filter((entry) => entry !== found));
      return hideRow(found.message);
    }
    const newest = this.newestUnansweredUser(snapshot.timeline, key);
    if (newest === null || matchText(newest.text) !== match) return false;
    return hideRow(newest.id);
  }

  /**
   * Cross-device / post-reload fallback for post-Esc box matching: returns the newest user message's id and text
   * from the pane's current live timeline (or recent live timeline on the same scope after a tab switch)
   * ONLY when strictly nothing answered it (`unansweredMessage` holds and `!timeline.newerWaiting`).
   */
  unansweredTimelineSend(key: string): UnansweredTimelineSend | null {
    const snapshot = this.timelineSnapshotFor(key, true);
    if (snapshot === null) return null;
    const newest = this.newestUnansweredUser(snapshot.timeline, key);
    if (newest === null || newest.text.trim() === "") return null;
    return { id: newest.id, text: newest.text };
  }

  /**
   * The pane's newest settled send, as it was sent, when nothing answered the message it settled into in the timeline
   * Chat follows for the pane now (claude-screen.ts `unansweredMessage`); null otherwise (no live timeline of this pane,
   * one without the transcript's newest rows at hand, the message not in it, an answer or a newer message after it).
   * An Esc before any answer puts it back in Claude Code's box, perhaps as its placeholder for pasted text.
   */
  unansweredSend(key: string): string | null {
    const newest = this.settled.get(key)?.at(-1);
    const following = this.following;
    if (newest === undefined || following === null || following.key !== key || !following.current) return null;
    return unansweredMessage(following.timeline, newest.message) ? newest.text : null;
  }

  /**
   * What the read after an Esc may find in Claude Code's box as its placeholder for pasted text: the texts of the
   * pane's bubbles still waiting, and its newest settled send nothing answered (`unansweredSend`); the newest
   * maxUnsettledTexts, as main takes them.
   */
  afterEscTexts(key: string): string[] {
    const unanswered = this.unansweredSend(key);
    // A shell line ran at once: it is never in Claude Code's box after an Esc.
    const waiting = this.forPane(key).filter((item) => item.shell === undefined);
    return unsettledTexts([...waiting, ...(unanswered === null ? [] : [{ text: unanswered }])]);
  }

  /**
   * Whether a send already came back to the box so a duplicate answer is ignored.
   * When `messageId` is provided, deduplicates by `(pane scope, messageId)` so two distinct user rows with
   * identical text can both be cancelled and restored while repeated answers for the same row are suppressed.
   * Without `messageId`, falls back to the pane's latest-send text guard.
   */
  cameBack(key: string, text: string, messageId?: string | null): boolean {
    if (messageId !== undefined && messageId !== null && messageId !== "") {
      if (this.takenBack.get(key)?.has(messageId) === true) return true;
      const entry = this.returnedIds.get(key);
      if (entry === undefined) return false;
      const now = this.scopes.get(key) ?? null;
      if (entry.scope !== null && now !== null && followedScopeChanged(entry.scope, now)) return false;
      return entry.ids.includes(messageId);
    }
    return this.back.get(key)?.has(matchText(text)) ?? false;
  }

  private markBack(key: string, match: string): void {
    const texts = this.back.get(key) ?? new Set<string>();
    texts.add(match);
    this.back.set(key, texts);
  }

  /** The pane's messages that came back to the box (not shown). */
  takenBackFor(key: string): ReadonlySet<string> {
    return this.takenBack.get(key) ?? emptyIDs;
  }

  /**
   * The backstop: the pane's bubbles Herdr took and the transcript never showed turn "Not sent"; one still awaiting
   * the pane's first live transcript (awaitingTranscript at `nowMs`) waits. Each deadline marks only its own kind:
   * `ordinary` (the short backstop, the working one) never a shell line; `shell` (a shell line's own long bound)
   * only the shell lines that went `notSentWhileWorkingMs` ago or more, never an ordinary message. A shell line is
   * never queued and its row may be written only when its command ends, so Claude's queue says nothing of it.
   */
  markNotSent(key: string, sentByMs: number | null = null, nowMs: number = Date.now(), kind: "ordinary" | "shell" = "ordinary"): boolean {
    let changed = false;
    this.items = this.items.map((item) => {
      if (item.key !== key || item.state !== "sent") return item;
      // Claude Code's record proved it went: the screen never says otherwise.
      // Antigravity CLI put it back in its box: its words are there, not here to put back.
      if (item.proved === true || item.stopped === true) return item;
      if ((item.shell !== undefined) !== (kind === "shell")) return item;
      if (sentByMs !== null && item.sentAtMs > sentByMs) return item;
      if (kind === "shell" && nowMs - item.sentAtMs < notSentWhileWorkingMs) return item;
      if (this.awaitingTranscript(item, nowMs)) return item;
      changed = true;
      return { ...item, state: "notSent" };
    });
    if (changed) this.changed();
    return changed;
  }

  /**
   * The pane has no session named: its bubbles Herdr took read "Sent to the
   * terminal" (nothing can confirm them, so the backstop never turns them Not sent).
   */
  markTerminalOnly(key: string): boolean {
    let changed = false;
    this.items = this.items.map((item) => {
      if (item.key !== key || item.state !== "sent") return item;
      changed = true;
      return { ...item, state: "terminalOnly" };
    });
    if (changed) this.changed();
    return changed;
  }

  /**
   * A tap on a "Not sent" bubble, or Put back on one Adari could not confirm: it goes, its text returned for the
   * box (null: no such bubble).
   */
  takeNotSent(id: string): string | null {
    const bubble = this.items.find((item) => item.id === id && (item.state === "notSent" || item.state === "unconfirmed"));
    if (bubble === undefined) return null;
    this.markBack(bubble.key, bubble.match);
    this.baselines.delete(id);
    this.restoredPopBaselines.delete(id);
    this.fileAtSend.delete(id);
    this.anchored.delete(id);
    this.tookBack(id);
    this.items = this.items.filter((item) => item.id !== id);
    this.release([bubble]);
    this.changed();
    return bubble.text;
  }

  /**
   * Your stop (the interrupt line) after an older bubble's
   * baseline, then a later send of yours the transcript has: the older bubble
   * still waiting settles (into `matched`). Claude Code can take a queued
   * message back on Esc (enqueued, never written as your line), so nothing
   * would ever match it: it would stay at the bottom as "Queued" until the app
   * was reopened. Without a stop between, a later send may land first and each
   * clears its own. A shell line is never queued: it neither settles the older ones nor is settled so.
   */
  private settleStopped(waiting: readonly PendingMessage[], matched: Set<string>, landed: ReadonlyMap<string, string>, items: readonly ChatItem[]): void {
    const last = waiting.reduce((at, item, index) => (matched.has(item.id) && item.shell === undefined ? index : at), -1);
    if (last <= 0) return;
    const message = landed.get(waiting[last]!.id);
    const end = items.findIndex((item) => item.value.id === message);
    if (end < 0) return;
    for (const item of waiting.slice(0, last)) {
      if (matched.has(item.id) || item.shell !== undefined || item.noSession === true || item.restored === true) continue;
      const baseline = this.baselines.get(item.id);
      if (baseline === undefined) continue;
      const start = baseline.anchor === null ? -1 : items.findIndex((candidate) => candidate.value.id === baseline.anchor);
      const between = items.slice(start + 1, end);
      const sentAt = item.sentAtMs / 1_000;
      const afterSend = (time: number | null): boolean =>
        start < 0 ? time !== null && time > sentAt : time === null || time >= sentAt - clockSlackSeconds;
      if (between.some((candidate) => candidate.type === "notice" && candidate.value.kind === "interrupted" && afterSend(candidate.value.time))) {
        matched.add(item.id);
      }
    }
  }

  /**
   * The machines' latest snapshots (`scopes`: every agent pane's terminal and
   * session; `covers`: the panes those snapshots speak for). A pane gone or no
   * longer an agent's forgets its bubbles; a new terminal or session drops them
   * with the quiet line; a session first learned is kept with the bubble. The
   * followed timeline goes with a new terminal or session too, or a known
   * session no longer named, bubbles or not.
   */
  reconcile(scopes: ReadonlyMap<string, PaneScope>, covers: (key: string) => boolean, kinds: ReadonlyMap<string, string> = new Map()): void {
    let changed = false;
    const next: PendingMessage[] = [];
    for (const item of this.items) {
      if (!covers(item.key)) {
        next.push(item);
        continue;
      }
      const now = scopes.get(item.key);
      if (now === undefined) {
        changed = true;
        this.baselines.delete(item.id);
        this.restoredPopBaselines.delete(item.id);
        this.fileAtSend.delete(item.id);
        this.anchored.delete(item.id);
        continue;
      }
      // Sent while its session was shown cleared: the next session named in its terminal, for its kind, is the one it
      // started.
      if (item.opens !== undefined && item.scope !== null && opensSession(item.scope, item.opens, now, item.opensKind, kinds.get(item.key))) {
        changed = true;
        const { opens: _opens, opensKind: _kind, ...rest } = item;
        next.push({ ...rest, scope: { terminalID: item.scope.terminalID, session: now.session } });
        continue;
      }
      if (item.scope !== null && scopeChanged(item.scope, now)) {
        // A picture message nothing proved yet, still in the box included: the old session's record can no longer
        // prove it, and the box it was seen in was the old session's, so it says Adari could not confirm it at once
        // (Show the terminal, Put back, Dismiss). Its destination stays the session it went to: the new one never
        // settles it (blindTo) nor releases its copy; its baseline stays for a return of that session.
        if (item.kept !== undefined && item.proved !== true && item.state !== "notSent") {
          if (item.state === "unconfirmed" && item.checking !== true) {
            next.push(item);
            continue;
          }
          changed = true;
          next.push(withoutChecking({ ...item, state: "unconfirmed" }));
          continue;
        }
        changed = true;
        this.baselines.delete(item.id);
        this.restoredPopBaselines.delete(item.id);
        this.fileAtSend.delete(item.id);
        this.anchored.delete(item.id);
        // One the record proved went to the old session: its kept copy goes with the bubble.
        if (item.kept !== undefined) this.release([item]);
        this.dropped.set(item.key, (this.dropped.get(item.key) ?? 0) + 1);
        continue;
      }
      if (item.scope !== null && ((item.scope.session === null && now.session !== null) || (item.scope.terminalID === "" && now.terminalID !== ""))) {
        changed = true;
        next.push({
          ...item,
          scope: {
            terminalID: item.scope.terminalID || now.terminalID,
            session: item.scope.session ?? now.session,
          },
        });
        continue;
      }
      next.push(item);
    }
    for (const key of [...this.claimed.keys(), ...this.dropped.keys(), ...this.dismissedPopCredits.keys(), ...this.consumedPops.keys()]) {
      if (covers(key) && !scopes.has(key)) {
        this.claimed.delete(key);
        this.claimedIn.delete(key);
        this.dismissedPopCredits.delete(key);
        this.consumedPops.delete(key);
        if (this.dropped.delete(key)) changed = true;
      }
    }
    for (const key of this.scopes.keys()) if (covers(key) && !scopes.has(key)) this.scopes.delete(key);
    for (const [key, scope] of scopes) this.scopes.set(key, scope);
    for (const [key, recent] of this.recentLive) {
      if (!covers(key)) continue;
      const now = scopes.get(key);
      if (now === undefined || (recent.scope !== null && followedScopeChanged(recent.scope, now))) {
        this.recentLive.delete(key);
      } else {
        const merged =
          recent.scope === null
            ? now
            : { terminalID: now.terminalID || recent.scope.terminalID, session: now.session ?? recent.scope.session };
        this.recentLive.set(key, { ...recent, scope: merged });
      }
    }
    for (const [key, returned] of this.returnedIds) {
      if (!covers(key)) continue;
      const now = scopes.get(key);
      if (now === undefined || (returned.scope !== null && followedScopeChanged(returned.scope, now))) {
        this.returnedIds.delete(key);
      } else {
        const merged =
          returned.scope === null
            ? now
            : { terminalID: now.terminalID || returned.scope.terminalID, session: now.session ?? returned.scope.session };
        this.returnedIds.set(key, { ...returned, scope: merged });
      }
    }
    for (const [key, entries] of this.provisionalTakenBack) {
      if (!covers(key)) continue;
      const now = scopes.get(key);
      if (now === undefined) {
        this.provisionalTakenBack.delete(key);
        continue;
      }
      const kept = entries.flatMap((entry) => {
        if (entry.scope !== null && followedScopeChanged(entry.scope, now)) return [];
        const merged =
          entry.scope === null
            ? now
            : { terminalID: now.terminalID || entry.scope.terminalID, session: now.session ?? entry.scope.session };
        return [{ id: entry.id, scope: merged }];
      });
      if (kept.length === 0) this.provisionalTakenBack.delete(key);
      else this.provisionalTakenBack.set(key, kept);
    }
    if (this.following !== null && covers(this.following.key)) {
      // Another terminal or session in the followed pane: its timeline is no baseline, with or without bubbles.
      const now = scopes.get(this.following.key);
      if (now === undefined || (this.following.scope !== null && followedScopeChanged(this.following.scope, now))) this.following = null;
      else {
        const merged =
          this.following.scope === null
            ? now
            : { terminalID: now.terminalID || this.following.scope.terminalID, session: now.session ?? this.following.scope.session };
        this.following = { ...this.following, scope: merged };
      }
    }
    if (!changed) return;
    this.items = next;
    this.changed();
  }

  /** Drops everything (tests start from here). */
  clear(): void {
    this.items = [];
    this.released.clear();
    this.looked.clear();
    this.lastCurrent.clear();
    this.recentLive.clear();
    this.returnedIds.clear();
    this.provisionalTakenBack.clear();
    this.unfound.clear();
    this.anchored.clear();
    this.historyTold.clear();
    this.settledIds.length = 0;
    this.takenBackIds.length = 0;
    this.claimed.clear();
    this.claimedIn.clear();
    this.clearedFor.clear();
    this.settled.clear();
    this.takenBack.clear();
    this.back.clear();
    this.returned.clear();
    this.baselines.clear();
    this.restoredPopBaselines.clear();
    this.dismissedPopCredits.clear();
    this.consumedPops.clear();
    this.fileAtSend.clear();
    this.dropped.clear();
    this.scopes.clear();
    this.following = null;
    this.changed();
  }

  private changed(): void {
    this.cache.clear();
    for (const listener of this.listeners) listener();
  }
}

/**
 * The backstop: no bubble says "Queued" until restart.
 * While a pane's agent is idle or done and a bubble Herdr took still waits, a
 * timer of 5 s runs; then one read of Claude's screen (`queued`; null when not
 * read or not Claude) showing no queued messages turns the pane's waiting
 * bubbles "Not sent". Queued on screen: it waits 5 s more. Working again, or
 * nothing waiting, ends the timer.
 * A shell line (`shellCommand`) is never the short backstop's: idle or working, only the long bound
 * (`notSentWhileWorkingMs` after it went) turns it Not sent, on a timer of its own.
 */
export class PendingBackstop {
  private readonly timers = new Map<string, unknown>();
  /** Per pane: the long bound's timer for its waiting shell lines, and when it is due. */
  private readonly shellTimers = new Map<string, { readonly timer: unknown; readonly due: number }>();
  /** Per pane: whether its timer runs for an idle agent (5 s) or a working one (10 minutes). */
  private readonly idle = new Map<string, boolean>();

  constructor(
    private readonly store: PendingMessages,
    private readonly schedule: (run: () => void, ms: number) => unknown = (run, ms) => setTimeout(run, ms),
    private readonly cancel: (timer: unknown) => void = (timer) => clearTimeout(timer as ReturnType<typeof setTimeout>),
    private readonly now: () => number = () => Date.now(),
  ) {}

  /**
   * The pane's agent `status` now (Herdr's); `queued` reads Claude's queue off
   * its screen. While the agent works, the oldest waiting bubble
   * turns "Not sent" 10 minutes after it went.
   */
  watch(key: string, status: string, queued: () => Promise<boolean | null>, noSession = false): void {
    const settled = status === "idle" || status === "done";
    // A bubble Claude Code's record proved is never the backstop's: no timer, no screen read for it.
    const all = this.store.forPane(key).filter((item) => item.state === "sent" && item.proved !== true && item.stopped !== true);
    if (all.length === 0) {
      this.stop(key);
      return;
    }
    // No session named, so no transcript to confirm against: Herdr took
    // it, and that is what the bubble says (no timer, never Not sent). With a session the backstop runs.
    if (noSession) {
      this.stop(key);
      this.store.markTerminalOnly(key);
      return;
    }
    this.watchShells(key, all.filter((item) => item.shell !== undefined));
    const waiting = all.filter((item) => item.shell === undefined);
    if (waiting.length === 0) {
      this.stopShort(key);
      return;
    }
    if (this.timers.has(key) && this.idle.get(key) === settled) return;
    this.stopShort(key);
    this.idle.set(key, settled);
    if (settled) {
      this.arm(key, queued);
      return;
    }
    const due = Math.min(...waiting.map((item) => item.sentAtMs)) + notSentWhileWorkingMs;
    const timer = this.schedule(() => {
      if (this.timers.get(key) !== timer) return;
      this.timers.delete(key);
      this.idle.delete(key);
      this.store.markNotSent(key, this.now() - notSentWhileWorkingMs, this.now());
    }, Math.max(0, due - this.now()));
    this.timers.set(key, timer);
  }

  stop(key: string): void {
    this.stopShort(key);
    const shells = this.shellTimers.get(key);
    if (shells === undefined) return;
    this.cancel(shells.timer);
    this.shellTimers.delete(key);
  }

  /** Ends the timer of the pane's ordinary bubbles (the short backstop's, or the working one's). */
  private stopShort(key: string): void {
    this.idle.delete(key);
    const timer = this.timers.get(key);
    if (timer === undefined) return;
    this.cancel(timer);
    this.timers.delete(key);
  }

  /** The long bound for the pane's waiting shell lines (`shells`): due from the oldest, whatever the agent does. */
  private watchShells(key: string, shells: readonly PendingMessage[]): void {
    const running = this.shellTimers.get(key);
    if (shells.length === 0) {
      if (running !== undefined) this.cancel(running.timer);
      this.shellTimers.delete(key);
      return;
    }
    const due = Math.min(...shells.map((item) => item.sentAtMs)) + notSentWhileWorkingMs;
    if (running !== undefined && running.due === due) return;
    if (running !== undefined) this.cancel(running.timer);
    const timer = this.schedule(() => {
      if (this.shellTimers.get(key)?.timer !== timer) return;
      this.shellTimers.delete(key);
      this.store.markNotSent(key, this.now() - notSentWhileWorkingMs, this.now(), "shell");
    }, Math.max(0, due - this.now()));
    this.shellTimers.set(key, { timer, due });
  }

  private arm(key: string, queued: () => Promise<boolean | null>): void {
    const timer = this.schedule(() => {
      void queued().then(
        (onScreen) => this.fire(key, timer, onScreen, queued),
        () => this.fire(key, timer, null, queued),
      );
    }, backstopMs);
    this.timers.set(key, timer);
  }

  private fire(key: string, timer: unknown, onScreen: boolean | null, queued: () => Promise<boolean | null>): void {
    if (this.timers.get(key) !== timer) return;
    this.timers.delete(key);
    if (onScreen === true) {
      this.arm(key, queued);
      return;
    }
    this.store.markNotSent(key, null, this.now());
    // A bubble sent into a transcript not written yet waits for it: looked at again after the same wait.
    if (this.store.awaitsTranscript(key, this.now())) this.arm(key, queued);
  }
}
