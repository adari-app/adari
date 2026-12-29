// Claude Code's own box, read
// and emptied from the main process (shared/claude-screen.ts reads a screen).
//
// - After our Esc: the screen is read a few times; Claude's box
//   holding the text of the last message Chat sent to the pane means Claude
//   Code cancelled it before any answer and put it back there. The box is then
//   emptied (Ctrl+U, then Backspace, per row) and a fresh read must show it
//   empty, once more if not; the text goes back to Chat's composer.
// - Before every Chat send to a Claude pane: a fresh read. Our own
//   sent message in the box is cleared first (proved empty) and the send goes;
//   other text is left alone: drawn as typed (typing in the terminal), the send
//   is refused before any key and the message stays in Chat's box; Claude Code's
//   dim suggested prompt, or a box whose styles could not be read, sends as
//   before; an empty box sends.
// - A press while neither Herdr nor the last read showed working: one
//   fresh read; Esc goes only when the working line is on screen.
//
// One take-back per sent message. The reads after an Esc run
// one at a time per pane (afterStopOnce), and the send is claimed (forgotten)
// at the moment the box matches it, before the clear: a second Esc's reads,
// or any concurrent read, never match the same send again.
//
// The same reads say whether Claude's working line still shows;
// the read that shows it gone ends the turn on the page at once (Herdr's
// status says so a second or two later). They go on, within the 5, until it
// is gone, also when no message came back.
//
// Detection is by the screen (the cheapest that is correct: the transcript
// writes nothing for the cancel until the user's next message). The transcript's
// orphan rule (claude-parser.ts) keeps such a message out of the timeline
// later on, as the cancel left it.
//
// The clearing keys are bound.
// Each message Chat sent is kept with the agent run it went to (BoxRun), and
// only a message sent to the run in the pane now counts as ours. The keys go
// through a bound site (boundBoxSite) whose check runs right before each key
// write, nothing awaited between: the same machine and connection, terminal,
// agent kind, session and run, and no Terminal input (nor, for a send, Stop,
// Esc or failed send) since the binding was taken, before the first read.
// A send's own checks run before its first key (beforeSend's `allow`). A
// second attempt goes only while the box still holds exactly our message;
// any other text is left alone.

import {
  boxChips,
  boxClearKeys,
  claudeBoxRows,
  claudeBoxTexts,
  hasOpaqueBoxChip,
  held as heldIn,
  imagePaths,
  isOwn,
  claudeBoxWidth,
  pullClearKeys,
  pulledStart,
  remainingDrawnRows,
  takeBackMost,
  readClaudeScreenFacts,
  remnant,
  showsExactly,
  showsLiteral,
  showsOwnSend,
  settled as settledFor,
  takeBackTexts,
  typedInBox,
  type BoxBefore,
  type ClaudeScreenFacts,
  type Held,
  type QueuedTakeBack,
} from "../../shared/claude-screen";

import { claudeInputScreen } from "../../shared/claude-box";
import { noAccount, queueAccount, type QueueAccount, type QueueRecord } from "../../shared/claude-queue-record";
import { isAgyOwn, isAgyPulledStart, readAgyScreenFacts, type AgyScreenFacts } from "../../shared/agy-input";
import { linesHeld, matchText } from "../../shared/chat/pending";
import type { AfterStopFallback } from "../../shared/ipc-contract";

export type { BoxBefore, QueuedTakeBack } from "../../shared/claude-screen";

/** Lines read for the box (it and the working line stand at the bottom). */
export const boxReadLines = 60;
/** Reads after an Esc until the box shows text (Claude Code puts the message back after abort/redraw) and its working line is gone. */
export const afterStopReads = 15;
export const afterStopGapMs = 200;
/** Overall monotonic clock cap for post-Esc polling so slow SSH round-trips cannot stretch the loop indefinitely. */
export const afterStopWaitMs = 3_000;
/** Bounded post-idle settle reads once the working line disappears while still looking for a returned prompt. */
export const afterStopIdleReads = 5;
/** After keys, before the read that proves the box empty. */
export const clearSettleMs = 120;
/** Separate cap for post-clear verification (and any retry) once a clear attempt has started. */
export const clearVerifyWaitMs = 1_500;

/** The pane as these steps need it. */
export interface ClaudeBoxSite {
  /** The pane's screen now (`pane.read`, plain text). */
  read(): Promise<string>;
  /**
   * The same screen with its styles kept (`pane.read`, strip_ansi false): tells typed text in the box from Claude
   * Code's dim suggested prompt. Absent where the backend cannot read so.
   */
  readStyled?(): Promise<string>;
  /** Keys to the pane's agent (`agent.send_keys`). */
  keys(keys: readonly string[]): Promise<void>;
  /** Waits `ms`. */
  wait(ms: number): Promise<void>;
  /**
   * Milliseconds on a steady clock. The reads after a prompt
   * with pictures (`afterPrompt`) start no read past their bound on it, however long each read takes. Absent: the
   * process's monotonic clock (`steadyNow`).
   */
  now?(): number;
}

const sleep = (ms: number): Promise<void> => new Promise((resolve) => setTimeout(resolve, ms));
export const realWait = sleep;
/** The main process's monotonic clock, in milliseconds (never moves back with the wall clock). */
export const steadyNow = (): number => performance.now();

/** One read's facts and the rows Claude Code draws in its box, blank ones included (claudeBoxRows). */
type Shown = ClaudeScreenFacts & { readonly rows: number };
type ShownSized = Shown & { readonly width: number | null };

async function facts(site: ClaudeBoxSite): Promise<Shown | null> {
  try {
    const screen = await site.read();
    return { ...readClaudeScreenFacts(screen), rows: claudeBoxRows(screen) };
  } catch {
    return null;
  }
}

type TimedResult<T> =
  | { readonly status: "ok"; readonly value: T }
  | { readonly status: "error" }
  | { readonly status: "timeout" };

/**
 * Races an async backend operation against a clean timeout on `budgetMs`, clearing the timer on completion and
 * swallowing any late settlement so stalled transport reads cannot hold a pane queue or trigger unhandled rejections.
 */
function raceWithBudget<T>(promise: Promise<T>, budgetMs: number): Promise<TimedResult<T>> {
  if (budgetMs <= 0) {
    void promise.then(
      () => undefined,
      () => undefined,
    );
    return Promise.resolve({ status: "timeout" });
  }
  return new Promise<TimedResult<T>>((resolve) => {
    let settled = false;
    const timer = setTimeout(() => {
      if (settled) return;
      settled = true;
      resolve({ status: "timeout" });
    }, budgetMs);
    promise.then(
      (value) => {
        if (settled) return;
        settled = true;
        clearTimeout(timer);
        resolve({ status: "ok", value });
      },
      () => {
        if (settled) return;
        settled = true;
        clearTimeout(timer);
        resolve({ status: "error" });
      },
    );
  });
}

interface ReadBudget {
  reads: number;
  readonly maxReads: number;
}

type TimedFacts =
  | { readonly status: "ok"; readonly now: ShownSized }
  | { readonly status: "error" }
  | { readonly status: "timeout" };

/**
 * Prefers a styled read (`readStyled` + `claudeInputScreen`) so dim predictive suggestions in an empty box
 * read as empty rather than non-empty drafts; falls back to plain `read()` when `readStyled` is absent or throws,
 * strictly enforcing both the remaining monotonic deadline and the shared backend read count.
 */
async function styledFactsWithBudget(
  site: ClaudeBoxSite,
  deadline: number,
  clock: () => number,
  budget?: ReadBudget,
): Promise<TimedFacts> {
  const takeRead = (): boolean => {
    if (budget === undefined) return true;
    if (budget.reads >= budget.maxReads) return false;
    budget.reads += 1;
    return true;
  };
  let raw: string;
  if (site.readStyled !== undefined) {
    const remaining = deadline - clock();
    if (remaining <= 0) return { status: "timeout" };
    if (!takeRead()) return { status: "timeout" };
    const styled = await raceWithBudget(site.readStyled(), remaining);
    if (styled.status === "timeout" || clock() >= deadline) return { status: "timeout" };
    if (styled.status === "ok") {
      raw = styled.value;
    } else {
      const fallbackRemaining = deadline - clock();
      if (fallbackRemaining <= 0) return { status: "timeout" };
      if (!takeRead()) return { status: "error" };
      const plain = await raceWithBudget(site.read(), fallbackRemaining);
      if (plain.status === "timeout" || clock() >= deadline) return { status: "timeout" };
      if (plain.status === "error") return { status: "error" };
      raw = plain.value;
    }
  } else {
    const remaining = deadline - clock();
    if (remaining <= 0) return { status: "timeout" };
    if (!takeRead()) return { status: "timeout" };
    const plain = await raceWithBudget(site.read(), remaining);
    if (plain.status === "timeout" || clock() >= deadline) return { status: "timeout" };
    if (plain.status === "error") return { status: "error" };
    raw = plain.value;
  }
  const screen = claudeInputScreen(raw);
  return { status: "ok", now: { ...readClaudeScreenFacts(raw), rows: claudeBoxRows(screen), width: claudeBoxWidth(screen) } };
}

/** At most this many rounds of clearing keys, each proved by a read (the first one empties a box read right). */
export const clearAttempts = 2;

/**
 * Empties a box that holds `draft` (our message `mine`) over `rows` drawn rows (blank ones included,
 * claudeBoxRows; the draft's own rows when not given): per row Ctrl+U then Backspace, then a fresh read
 * must show it empty. True when proved empty. Another round goes (at most clearAttempts in all) only while the
 * box still holds exactly our message (`ours`), or what is left is strictly an exact prefix of remaining whole drawn
 * rows (`remainingDrawnRows`, never a partial prefix of a single-line box); other text is left alone and the box is
 * not proved empty (false). Post-clear verification and any retry are bounded by `verifyWaitMs`.
 */
export async function clearClaudeBox(
  site: ClaudeBoxSite,
  draft: string,
  mine: string = draft,
  ours: (draft: string, width?: number | null) => boolean = (shown) => isOwn(shown, mine),
  rows?: number,
  verifyWaitMs: number = clearVerifyWaitMs,
): Promise<boolean> {
  const clock = site.now ?? steadyNow;
  const verifyDeadline = clock() + verifyWaitMs;
  let left = draft;
  let drawn = rows;
  for (let attempt = 0; attempt < clearAttempts; attempt += 1) {
    if (attempt > 0 && clock() >= verifyDeadline) return false;
    try {
      await site.keys(boxClearKeys(left, drawn));
    } catch {
      return false;
    }
    const settleRemaining = verifyDeadline - clock();
    if (settleRemaining <= 0) return false;
    await site.wait(Math.min(clearSettleMs, settleRemaining));
    if (clock() >= verifyDeadline) return false;
    const read = await styledFactsWithBudget(site, verifyDeadline, clock);
    if (read.status !== "ok" || read.now.draft === null) return false;
    if (read.now.draft === "") return true;
    if (!ours(read.now.draft, read.now.width) && !remainingDrawnRows(read.now.draft, draft)) return false;
    left = read.now.draft;
    drawn = read.now.rows;
  }
  return false;
}

/** A cleanup key its binding refused (boundBoxSite): it was never written. */
export class BoxKeysCalledOff extends Error {
  constructor() {
    super("the pane, its run or its input changed: no key");
    this.name = "BoxKeysCalledOff";
  }
}

/**
 * `site` with every key write bound to `holds`, asked right
 * before the write with nothing awaited between; false: nothing is written
 * and the write fails with BoxKeysCalledOff. Reads and waits as `site`.
 */
export function boundBoxSite(site: ClaudeBoxSite, holds: () => boolean): ClaudeBoxSite {
  return {
    read: () => site.read(),
    ...(site.readStyled === undefined ? {} : { readStyled: () => site.readStyled!() }),
    keys: (keys) => (holds() ? site.keys(keys) : Promise.reject(new BoxKeysCalledOff())),
    wait: (ms) => site.wait(ms),
    ...(site.now === undefined ? {} : { now: () => site.now!() }),
  };
}

/**
 * The agent run a message went to, as the main process knows
 * it: the pane's terminal, the agent's Herdr session (null: not reported), the
 * pane's agent arrival (PaneLife: a new agent in the pane is a new arrival) and
 * Herdr's generation for it (`turn_epoch`, decimal; null: not reported).
 */
export interface BoxRun {
  readonly terminalID: string;
  readonly session: string | null;
  readonly arrival: number;
  readonly epoch: string | null;
}

/** The same run, every field as it was (the binding between a read and a key). */
export function sameBoxRun(a: BoxRun | null, b: BoxRun | null): boolean {
  return a !== null && b !== null && a.terminalID === b.terminalID && a.session === b.session && a.arrival === b.arrival && a.epoch === b.epoch;
}

/**
 * A message sent to `sent` belongs to the run `now`: the same
 * terminal and arrival, and the same session and generation where both name
 * one (a session or `turn_epoch` reported later says nothing either way).
 */
export function ownRun(sent: BoxRun, now: BoxRun): boolean {
  const both = <T>(x: T | null, y: T | null): boolean => x === null || y === null || x === y;
  return sent.terminalID !== "" && sent.terminalID === now.terminalID && sent.arrival === now.arrival && both(sent.session, now.session) && both(sent.epoch, now.epoch);
}

/** What the reads after an Esc found. */
export interface AfterStop {
  /** The text Claude Code put back in its box (our last send); null: none. */
  readonly cancelled: string | null;
  /** The box was proved empty afterwards (meaningful only with `cancelled`). */
  readonly cleared: boolean;
  /** User row identity when claimed with an identified timeline fallback (omitted when none was carried). */
  readonly cancelledId?: string;
  /** Antigravity CLI: the page's unsettled sends its box holds, not sent (its queue back in the box, left there). */
  readonly held?: readonly string[];
}

/**
 * The pane's sends as one Esc's reads claim them. `claim` takes
 * the send at the moment the box matches it (before the clear): false when it
 * is no longer one of the pane's sends (another read took it), so one send
 * comes back once.
 */
export interface SentClaim {
  /** The last message Chat sent to the pane (null: none). */
  last(): string | null;
  /** Takes `text` from the pane's sends; false when it was not there. */
  claim(text: string): boolean;
  /** Claims a cross-device / post-reload fallback key once for this `(writer, paneID, run)`; false if already claimed. */
  claimFallback?(key: string): boolean;
  /** Whether `key` was already claimed as a fallback for this `(writer, paneID, run)`. */
  hasClaimedFallback?(key: string): boolean;
  /**
   * A send a read claimed from Claude's box whose clear did not prove it empty (null: none): until a read sees the box
   * empty or holding text that is no part of it (`leftoverShows`), the box is that send's leftover, and no earlier
   * send is taken from it.
   */
  leftover?(): Leftover | null;
  /**
   * Marks that leftover, or ends it (null). Tied to the send this claim took: a send recorded since the claim ends
   * it, so a clear that finishes after that marks nothing.
   */
  markLeftover?(left: Leftover | null): void;
}

/** A claimed send whose clear did not prove the box empty, and what the box showed of it. */
export interface Leftover {
  readonly text: string;
  /** The box as the claim read it. */
  readonly drawn: string;
  /** What the clear's last read left, a part of `drawn` (the clear's own rule: the send, or a start of `drawn`). */
  readonly last: string;
}

/**
 * The box still shows a part of the claimed send `left`: the send itself (any way Claude Code may show it), or a
 * start of what the claim read or of what the clear last left (as clearClaudeBox knows its own leftover row).
 */
export function leftoverShows(draft: string, left: Leftover): boolean {
  return draft !== "" && (isOwn(draft, left.text, true) || pulledStart(draft, left.drawn) || pulledStart(draft, left.last));
}

const nothingFound: AfterStop = { cancelled: null, cleared: false };

/** Nothing came back to Chat; which of `unsettled` (oldest first) Antigravity CLI's box still holds as whole lines. */
function heldByAgy(box: string, unsettled: readonly string[]): AfterStop {
  const holds = linesHeld(box, unsettled.map(matchText));
  const held = unsettled.filter((_, at) => holds[at]);
  return held.length === 0 ? nothingFound : { ...nothingFound, held };
}

/**
 * Each read after an Esc that shows Claude's box says
 * whether its working line still shows (`working`), until a read shows it
 * gone; the page ends the turn at that read (Herdr says so a second or two later).
 */
export type ScreenSeen = (working: boolean) => void;

/**
 * The box after our Esc, for the last message Chat sent to the pane (`sent`: a claim on the pane's sends, or just that text, null: none).
 * Every read with a box reports its working line to `seen`; the reads go on, within the 5,
 * until the line is gone, also when no message came back (none sent, the box stays empty, or other text is there).
 * `known` is told the answer once it is known (the box showed text: ours claimed and cleared, or other text; or
 * the reads ended), so the page puts the message back while the reads for the working line go on.
 * The first read goes at once: the page asks only after its Esc's own round trip, by when Claude Code has
 * put the message back (a frame or two); the 200 ms wait stands between later reads.
 * `unsettled`: the texts of the page's bubbles for the pane the transcript has not settled, and its last send settled
 * into a message nothing answered yet (pending.ts `afterEscTexts`). Only when the last send is one of them may Claude
 * Code's placeholder for pasted text stand for it (`isOwn`'s `unsettled`); a message shown in words matches as before
 * either way.
 */
interface NormalizedFallback {
  readonly text: string;
  readonly id: string | null;
  readonly claimKey: string;
}

function normalizeFallback(fallback: AfterStopFallback | null): NormalizedFallback | null {
  if (fallback === null) return null;
  if (typeof fallback === "string") {
    return fallback.trim() === "" ? null : { text: fallback, id: null, claimKey: `text:${fallback}` };
  }
  if (fallback.text.trim() === "" || fallback.id.trim() === "") return null;
  return { text: fallback.text, id: fallback.id, claimKey: `id:${fallback.id}` };
}

function sameNormalizedText(a: string, b: string): boolean {
  return a.replace(/\r\n?/gu, "\n").trim() === b.replace(/\r\n?/gu, "\n").trim();
}

export async function afterStop(
  site: ClaudeBoxSite,
  sent: SentClaim | string | null,
  seen: ScreenSeen = () => undefined,
  known: (found: AfterStop) => void = () => undefined,
  unsettled: readonly string[] = [],
  fallback: AfterStopFallback | null = null,
): Promise<AfterStop> {
  const claims: SentClaim = typeof sent === "object" && sent !== null ? sent : { last: () => sent, claim: () => true };
  const lastSent = claims.last();
  const fallbackInfo = normalizeFallback(fallback);
  const fallbackEligible =
    lastSent === null && fallbackInfo !== null && !(claims.hasClaimedFallback?.(fallbackInfo.claimKey) ?? false);
  const candidate = lastSent !== null && lastSent.trim() !== "" ? lastSent : fallbackEligible ? fallbackInfo!.text : null;
  const usingFallback = lastSent === null && candidate !== null;
  const pasted = !usingFallback && candidate !== null && unsettled.includes(candidate);
  // Still looking for our candidate back in Claude's box across bounded reads.
  let looking = candidate !== null;
  const clock = site.now ?? steadyNow;
  const deadline = clock() + afterStopWaitMs;
  const readBudget: ReadBudget = { reads: 0, maxReads: afterStopReads };
  let poll = 0;
  let gone = false;
  let idleReads = 0;
  let found = nothingFound;
  let told = false;
  const tell = (): void => {
    if (told) return;
    told = true;
    known(found);
  };
  while (readBudget.reads < readBudget.maxReads) {
    if (poll > 0) {
      const remaining = deadline - clock();
      if (remaining <= 0) break;
      await site.wait(Math.min(afterStopGapMs, remaining));
      if (clock() >= deadline) break;
    }
    poll += 1;
    const result = await styledFactsWithBudget(site, deadline, clock, readBudget);
    if (result.status === "timeout" || clock() >= deadline) break;
    const wasGone = gone;
    const now = result.status === "ok" ? result.now : null;
    if (now !== null && now.draft !== null) {
      seen(now.working);
      if (!now.working) gone = true;
      // The box an earlier read claimed a send from, not proved empty since: while it still shows a part of that send
      // (`leftoverShows`), it is that send's leftover and no earlier send of ours is taken from it. A read that sees it
      // empty or holding other text ends it.
      const left = claims.leftover?.() ?? null;
      const leftover = left !== null && leftoverShows(now.draft, left);
      if (left !== null && !leftover) claims.markLeftover?.(null);
      if (looking && now.draft !== "" && !leftover) {
        // Do not permanently abort on non-matching non-empty frames (dim hints or partial mid-redraw frames):
        // keep polling within the bounded window and only claim/clear when the candidate matches on this read.
        // For timeline-only fallback (no local send proof), require strict literal matching with zero opaque chips.
        const matched = usingFallback
          ? !hasOpaqueBoxChip(now.draft) && showsLiteral(now.draft, [candidate!], now.width)
          : isOwn(now.draft, candidate!, pasted);
        if (matched) {
          looking = false;
          // Claimed as it matches, so no later or concurrent read matches the same send.
          const claimed = usingFallback
            ? (claims.claimFallback === undefined ? true : claims.claimFallback(fallbackInfo!.claimKey))
            : claims.claim(candidate!);
          if (claimed) {
            const tiedFallback = !usingFallback && fallbackInfo !== null && sameNormalizedText(fallbackInfo.text, candidate!);
            if (tiedFallback) claims.claimFallback?.(fallbackInfo!.claimKey);
            const cancelledId = usingFallback ? fallbackInfo!.id : tiedFallback ? fallbackInfo!.id : null;
            const drawn = now.draft;
            const width = now.width;
            // What the clear's reads left of it, by the clear's own rule (the send, or exact remaining whole rows).
            let last = drawn;
            const ours = (shown: string, shownWidth?: number | null): boolean => {
              const mine = usingFallback
                ? !hasOpaqueBoxChip(shown) && showsLiteral(shown, [candidate!], shownWidth ?? width)
                : isOwn(shown, candidate!, pasted);
              if (mine || remainingDrawnRows(shown, drawn)) last = shown;
              return mine;
            };
            const cleared = await clearClaudeBox(site, drawn, candidate!, ours, now.rows, clearVerifyWaitMs);
            found = cancelledId === null ? { cancelled: candidate, cleared } : { cancelled: candidate, cleared, cancelledId };
            if (!cleared) claims.markLeftover?.({ text: candidate!, drawn, last });
          }
          tell();
        }
      }
    }
    if (wasGone) idleReads += 1;
    else if (gone) idleReads = 1;
    if (gone && (!looking || idleReads >= afterStopIdleReads)) break;
    if (clock() >= deadline) break;
  }
  tell();
  return found;
}

/**
 * Work for one pane at a time, per machine (its writer object):
 * a call while one runs for the same pane waits for it, then runs.
 */
export class PaneTurns {
  private readonly tails = new WeakMap<object, Map<string, Promise<void>>>();

  run<T>(writer: object, paneID: string, body: () => Promise<T>): Promise<T> {
    let panes = this.tails.get(writer);
    if (panes === undefined) {
      panes = new Map();
      this.tails.set(writer, panes);
    }
    const before = panes.get(paneID) ?? Promise.resolve();
    const result = before.then(body);
    const tail = result.then(
      () => undefined,
      () => undefined,
    );
    panes.set(paneID, tail);
    const own = panes;
    void tail.then(() => {
      if (own.get(paneID) === tail) own.delete(paneID);
    });
    return result;
  }
}

/** The reads after an Esc, one at a time per pane. */
export const afterStopTurns = new PaneTurns();

/**
 * Empties an Antigravity CLI idle input box that holds `draft` (our message `mine`) over `rows` drawn rows.
 * Verifies the box reads empty afterwards; leaves any other text untouched.
 */
export async function clearAgyBox(
  site: ClaudeBoxSite,
  draft: string,
  mine: string = draft,
  rows?: number,
  verifyWaitMs: number = clearVerifyWaitMs,
): Promise<boolean> {
  const clock = site.now ?? steadyNow;
  const verifyDeadline = clock() + verifyWaitMs;
  let left = draft;
  let drawn = rows;
  for (let attempt = 0; attempt < clearAttempts; attempt += 1) {
    if (attempt > 0 && clock() >= verifyDeadline) return false;
    try {
      await site.keys(boxClearKeys(left, drawn));
    } catch {
      return false;
    }
    const settleRemaining = verifyDeadline - clock();
    if (settleRemaining <= 0) return false;
    await site.wait(Math.min(clearSettleMs, settleRemaining));
    if (clock() >= verifyDeadline) return false;
    const readRemaining = verifyDeadline - clock();
    const res = await raceWithBudget(site.read(), readRemaining);
    if (res.status !== "ok" || clock() >= verifyDeadline) return false;
    const now: AgyScreenFacts = readAgyScreenFacts(res.value);
    if (now.draft === null) return false;
    if (now.draft === "") return true;
    if (!isAgyOwn(now.draft, mine) && !isAgyPulledStart(now.draft, draft)) return false;
    left = now.draft;
    drawn = now.rows;
  }
  return false;
}

/**
 * Post-Escape restore for Antigravity CLI (`agy`):
 * - Polls up to `afterStopReads` times after Escape within `afterStopWaitMs`.
 * - Reports working/idle status to `seen` so "Stopping..." ends as soon as agy returns to its idle box.
 * - Requires current pending/unanswered eligibility (`eligible`) for the exact send before claiming or clearing
 *   on both non-empty and empty boxes, so already-answered turns and unrelated terminal drafts are never touched.
 * - Uses word-boundary-preserving `isAgyOwn` when matching box text (never stripping spaces to conflate words).
 * - A box that holds anything else (its queue of two or more put back as one text) is left as it is; the page's sends
 *   in it are told (`held`).
 */
export async function afterAgyStop(
  site: ClaudeBoxSite,
  sent: SentClaim | string | null,
  seen: ScreenSeen = () => undefined,
  known: (found: AfterStop) => void = () => undefined,
  unsettled: readonly string[] = [],
  eligible?: (text: string) => boolean,
): Promise<AfterStop> {
  const claims: SentClaim = typeof sent === "object" && sent !== null ? sent : { last: () => sent, claim: () => true };
  const lastSent = claims.last();
  let looking = lastSent !== null && lastSent.trim() !== "";
  const isEligible = (text: string): boolean => (eligible === undefined ? unsettled.includes(text) : eligible(text));
  const clock = site.now ?? steadyNow;
  const deadline = clock() + afterStopWaitMs;
  let backendReads = 0;
  let gone = false;
  let idleReads = 0;
  let sawEmptyIdle = false;
  let found = nothingFound;
  let told = false;
  const tell = (): void => {
    if (told) return;
    told = true;
    known(found);
  };
  while (backendReads < afterStopReads) {
    if (backendReads > 0) {
      const remaining = deadline - clock();
      if (remaining <= 0) break;
      await site.wait(Math.min(afterStopGapMs, remaining));
      if (clock() >= deadline) break;
    }
    const readBudget = deadline - clock();
    if (readBudget <= 0) break;
    backendReads += 1;
    const res = await raceWithBudget(site.read(), readBudget);
    if (res.status === "timeout" || clock() >= deadline) break;
    const wasGone = gone;
    const now: AgyScreenFacts | null = res.status === "ok" ? readAgyScreenFacts(res.value) : null;
    if (now !== null) {
      if (now.working) {
        seen(true);
      } else if (now.draft !== null) {
        seen(false);
        gone = true;
        const nextIdleReads = wasGone ? idleReads + 1 : 1;
        const left = claims.leftover?.() ?? null;
        const leftover = left !== null && leftoverShows(now.draft, left);
        if (left !== null && !leftover) claims.markLeftover?.(null);
        if (looking && now.draft !== "") {
          looking = false;
          if (!leftover && isEligible(lastSent!) && isAgyOwn(now.draft, lastSent!) && claims.claim(lastSent!)) {
            const cleared = await clearAgyBox(site, now.draft, lastSent!, now.rows, clearVerifyWaitMs);
            found = { cancelled: lastSent, cleared };
            if (!cleared) claims.markLeftover?.({ text: lastSent!, drawn: now.draft, last: now.draft });
          } else {
            found = heldByAgy(now.draft, unsettled);
          }
          tell();
        } else if (!told && now.draft !== "") {
          found = heldByAgy(now.draft, unsettled);
          tell();
        } else if (looking && now.draft === "") {
          // Wait one settle read after first empty idle frame in case agy populates its box slightly after dropping
          // "esc to cancel"; recover unanswered/pending text once confirmed empty idle (or on the final read).
          if ((sawEmptyIdle || backendReads >= afterStopReads || nextIdleReads >= afterStopIdleReads) && isEligible(lastSent!) && !leftover && claims.claim(lastSent!)) {
            looking = false;
            found = { cancelled: lastSent, cleared: true };
            tell();
          } else {
            sawEmptyIdle = true;
          }
        }
      }
    }
    if (wasGone) idleReads += 1;
    else if (gone) idleReads = 1;
    if (gone && (!looking || idleReads >= afterStopIdleReads)) break;
    if (clock() >= deadline) break;
  }
  tell();
  return found;
}

/** Post-Escape reads for an Antigravity CLI pane, serialized per pane via `afterStopTurns`. */
export function afterAgyStopOnce(
  writer: object,
  paneID: string,
  site: ClaudeBoxSite,
  sent: SentTexts = sentTexts,
  turns: PaneTurns = afterStopTurns,
  seen: ScreenSeen = () => undefined,
  run?: BoxRun | null,
  known?: (found: AfterStop) => void,
  unsettled: readonly string[] = [],
  eligible?: (text: string) => boolean,
): Promise<AfterStop> {
  return turns.run(writer, paneID, () => afterAgyStop(site, sent.claims(writer, paneID, run), seen, known, unsettled, eligible));
}

/**
 * The reads after an Esc to the pane `paneID`
 * of `writer`'s machine. A second Esc's reads wait for the first's, then
 * look for the pane's last send then; the send is claimed as it matches, so
 * one cancelled message comes back once.
 */
export function afterStopOnce(
  writer: object,
  paneID: string,
  site: ClaudeBoxSite,
  sent: SentTexts = sentTexts,
  turns: PaneTurns = afterStopTurns,
  seen: ScreenSeen = () => undefined,
  run?: BoxRun | null,
  known?: (found: AfterStop) => void,
  unsettled: readonly string[] = [],
  fallback: AfterStopFallback | null = null,
): Promise<AfterStop> {
  // With `run` (the main process always gives it), only a last send that went to that run is ours.
  return turns.run(writer, paneID, () => afterStop(site, sent.claims(writer, paneID, run), seen, known, unsettled, fallback));
}

/** What the box allows before a send. */
export type BeforeSend =
  /**
   * Empty, or emptied of our own message (`cleared`: the text that was there).
   * `unverified` when no box was read (the read failed, or a screen with no box): the send goes ahead,
   * but the box is not known to be clear, so its check stays due.
   */
  | { readonly type: "go"; readonly cleared: string | null; readonly unverified?: true }
  /** The note; nothing goes, the composer keeps the text. */
  | { readonly type: "refused"; readonly note: string };

/**
 * A take-back's row as a Send's cleanup sees it: what the take-back left
 * (PulledRows), and `resolved`, told once a read shows the row empty or the cleanup emptied it.
 */
export interface PulledRowCheck {
  readonly left: PulledRow | null;
  resolved(): void;
  /**
   * The pane's run now (its terminal, agent session and Terminal input count); null or absent: not known. An Esc's
   * leftover (`loose`) from another run, or with none, is stale: dropped, it never refuses the Send and never
   * authorizes a clear.
   */
  readonly runNow?: LeftoverRun | null;
}

/**
 * A fresh read before a send; `own` the messages Chat sent to the pane lately.
 * Only our own message in the box is cleared before the send. Any
 * other text there is never cleared. Drawn as typed (the user's typing in the terminal; one styled read,
 * `typedInBox`), the send is refused with `claudeBoxTexts.otherText` before any key, so the message never reaches
 * Claude joined with it; Claude Code's dim suggested prompt (a plain read sees it as text), or a box whose styles
 * could not be read, sends with no key and no note, as before.
 * Our own message found, `allow` (the send's own checks: a fresh
 * snapshot, the same run, the same pane, terminal, agent and session) runs before
 * any key; its note refuses the send with no key written. The keys then go through
 * the caller's bound site; a key it called off leaves the box as it is and the send
 * is refused with the still-has-text note, as for a box that would not empty.
 * Our own message is the box holding
 * exactly one of `own`: a message with pictures that went unconfirmed, shown chips first or in place,
 * is cleared and read empty before the next prompt goes, so that prompt never joins it; if it will not empty
 * the Send is refused and its draft kept. `within` (the user's typing with it) or any other text is never cleared.
 * A message with no picture matches exactly by `showsExactly` (word boundaries
 * kept: `a bc` is not `abc`), as the take-back's own match. One with
 * pictures matches the same way, by `showsOwnSend` (Claude Code's chip layout, a path still going in, the caption's word
 * boundaries kept), never `isOwn`'s whitespace-blind match. While a take-back's row
 * is unresolved (`pulled.left`), the send goes only once a read shows the row empty, or exactly the texts the take-back left as spare and the cleanup emptied it;
 * else it is refused (the draft kept), never into the row, and never clearing text the take-back called other.
 * `unsettled`: the texts of the page's bubbles for the pane the transcript has not settled (this Send's own not among
 * them). Claude Code's placeholder for pasted text stands for one of `own` (or a stuck text) only when it is one of
 * these; a spare text's placeholder is read always (the take-back or Esc that left it matched it as ours).
 */
export async function beforeSend(
  site: ClaudeBoxSite,
  own: readonly string[],
  allow?: () => Promise<string | null>,
  pulled?: PulledRowCheck,
  stuck?: StuckCheck,
  unsettled: readonly string[] = [],
): Promise<BeforeSend> {
  // A placeholder for pasted text stands for one of our texts only while its bubble is unsettled.
  const open = (text: string): boolean => unsettled.includes(text);
  const now = await boxRead(site);
  let unresolved = pulled?.left ?? null;
  // An Esc's leftover belongs to its run: from another terminal, session or Terminal input (or with none), it is
  // dropped, and the box is read as for any Send (no refusal, no clear on its word).
  if (unresolved !== null && unresolved.loose === true && !sameLeftoverRun(unresolved.run ?? null, pulled!.runNow ?? null)) {
    pulled!.resolved();
    unresolved = null;
  }
  if (unresolved !== null) {
    const note = unresolved.note ?? claudeBoxTexts.pulledNotSent;
    if (now === null || now.draft === null) return { type: "refused", note };
    if (now.draft === "") {
      pulled!.resolved();
      return { type: "go", cleared: null };
    }
    // Exactly the spare texts, or a start of one (a row an earlier clear did not reach).
    // A spare text is Chat's own words, kept by a take-back or an Esc that matched it: its placeholder is read too.
    const spare = unresolved.spare === null ? null : (showsSpare(now.draft, unresolved.spare, true) ?? spareStart(now.draft, unresolved.spare));
    if (spare !== null) {
      const refusal = allow === undefined ? null : await allow();
      if (refusal !== null) return { type: "refused", note: refusal };
      const ours = (shown: string): boolean => showsSpare(shown, unresolved.spare!, true) !== null || spareStart(shown, unresolved.spare!) !== null;
      if (!(await clearClaudeBox(site, now.draft, spare, ours, now.rows))) return { type: "refused", note };
      pulled!.resolved();
      return { type: "go", cleared: spare };
    }
    if (unresolved.loose !== true) return { type: "refused", note };
    // An Esc's leftover no longer shows: the row is resolved, and the box is read as for any Send.
    pulled!.resolved();
  }
  // No read, or no box that reads (a dialog: Herdr's agent.prompt refuses there itself): the send goes.
  if (now === null || now.draft === null) return { type: "go", cleared: null, unverified: true };
  // Our message's only copy (still in the box after its corrective Return, never taken back to Chat), whole or a start
  // of it (its caption without its chip or path): no other message is typed after it and the app never clears it.
  // The same words sent again replace it (one copy, as you sent it). A read of the box without it drops its mark.
  if (stuck !== undefined && stuck.texts.length > 0) {
    const draft = now.draft;
    const shown = draft === "" ? undefined : stuck.texts.find((text) => showsOwnSend(draft, text, now.width, open(text)) || stuckStart(draft, text));
    // With none shown, a placeholder that fits a stuck text whose bubble is not known to be unsettled (a Send
    // without the page's list: a command row, a model pick) is not known to be it, nor known not to be.
    const unsure = draft === "" || shown !== undefined ? undefined : stuck.texts.find((text) => !open(text) && showsOwnSend(draft, text, now.width, true));
    for (const text of stuck.texts) if (text !== shown && text !== unsure) stuck.gone?.(text);
    // Nothing is typed after it, no key clears it, and its mark stays.
    if (unsure !== undefined) return { type: "refused", note: claudeBoxTexts.stuckNotSent };
    if (shown !== undefined) {
      if (shown !== stuck.sending) return { type: "refused", note: claudeBoxTexts.stuckNotSent };
      const refusal = allow === undefined ? null : await allow();
      if (refusal !== null) return { type: "refused", note: refusal };
      const again = (box: string): boolean => showsOwnSend(box, shown, null, open(shown)) || stuckStart(box, shown);
      return (await clearClaudeBox(site, draft, shown, again, now.rows)) ? { type: "go", cleared: shown } : { type: "refused", note: claudeBoxTexts.notSentStillHasText };
    }
  }
  if (now.draft === "") return { type: "go", cleared: null };
  // Exactly ours, word boundaries kept for a message with pictures too
  // (`showsOwnSend`: Claude Code's chip layout, a path still going in included, never a caption with other spaces).
  const mine = own.find((text) => showsOwnSend(now.draft!, text, now.width, open(text)));
  // Text Chat did not put there: typed text refuses the Send before any key; the dim suggestion, or styles not known, go.
  if (mine === undefined) return (await typedNow(site)) === true ? { type: "refused", note: claudeBoxTexts.otherText } : { type: "go", cleared: null };
  const refusal = allow === undefined ? null : await allow();
  if (refusal !== null) return { type: "refused", note: refusal };
  const ours = (shown: string): boolean => showsOwnSend(shown, mine, null, open(mine));
  return (await clearClaudeBox(site, now.draft, mine, ours, now.rows)) ? { type: "go", cleared: mine } : { type: "refused", note: claudeBoxTexts.notSentStillHasText };
}

/**
 * A Send's own messages that are still in Claude's box with no other copy (SentTexts.stuck: the picture
 * check saw one there after its corrective Return), and this Send's text.
 */
export interface StuckCheck {
  readonly texts: readonly string[];
  readonly sending: string;
  /** A read showed the box without `text` (empty, or other text): its mark goes (SentTexts.unstuck). */
  gone?(text: string): void;
}

/**
 * The box shows a start of `text`, a message stuck there: of the whole text, or of its caption with its pictures'
 * paths (and the box's chips) left out. Only refuses another Send, or is cleared for the same words sent again.
 */
function stuckStart(draft: string, text: string): boolean {
  if (pulledStart(draft, text)) return true;
  const caption = imagePaths(text).reduce((rest, path) => rest.split(path).join(" "), text);
  const shown = draft.replace(/\[Image\s*#\s*[0-9]+\]/gu, " ");
  return pulledStart(shown, caption);
}

/** The spare text `draft` is a start of (a row the clearing keys did not reach), or null. */
function spareStart(draft: string, texts: readonly string[]): string | null {
  return texts.find((text) => pulledStart(draft, text)) ?? null;
}

/** One fresh read: the working line is on screen. */
export async function screenWorking(site: Pick<ClaudeBoxSite, "read">): Promise<boolean> {
  try {
    return readClaudeScreenFacts(await site.read()).working;
  } catch {
    return false;
  }
}

/** Backstop: messages wait in Claude's queue by a fresh read; null when it could not be read. */
export async function screenQueued(site: Pick<ClaudeBoxSite, "read">): Promise<boolean | null> {
  try {
    const read = readClaudeScreenFacts(await site.read());
    return read.queued;
  } catch {
    return null;
  }
}

// MARK: - A message still waiting in Claude's queue, taken back
//
// Claude Code 2.1.322 sends a queued message as the next prompt on Esc (with "abc" queued, an Esc to send
// "abcd" sends both). Its own way to take one back, proved live: Up
// moves the queue into its input row (the "ctrl+enter to send now" line goes), then ctrl+u empties the row; the
// turn runs on and the message is never sent. Here that is done for Chat, bound as the cleanup keys are
// (boundBoxSite), with a screen read before each key and after the last. Never Escape, never Return.

/** Reads after Up until the input row shows the pulled queue (Claude Code redraws within a frame or two). */
export const pullReads = 3;
/** Maximum frames to wait out a stale hint or partial redraw once the record accounts for the queue. */
const redrawReads = 4;
/** Reads of Claude Code's queue record after Up, until it says (about 3 s on the clock at most). */
export const recordReads = 16;
export const recordGapMs = 200;
export const recordWaitMs = 3_000;

const none: QueuedTakeBack = { type: "none" };
const left = (note: string, pressed: boolean, pulledTexts: readonly string[] = []): QueuedTakeBack =>
  ({ type: "left", note, pressed, ...(pulledTexts.length > 0 ? { pulledTexts } : {}) });

/**
 * The turn a take-back is for, by Herdr's latest snapshot: `on` (the
 * turn the send was queued in still runs), `ended` (Claude is not working: Claude Code sent its queue then),
 * `moved` (Claude works in another episode: a new turn, maybe with the queue as its prompt), or `dialog` (a
 * question or a menu is open).
 */
export type TakeBackTurn = "on" | "ended" | "moved" | "dialog";

/** The note for a take-back called off by the turn (`turn` not `on`) before any key. */
function turnNote(turn: Exclude<TakeBackTurn, "on">): string {
  if (turn === "dialog") return takeBackTexts.dialog;
  return turn === "ended" ? takeBackTexts.alreadyGot : takeBackTexts.notSure;
}

/**
 * What a take-back left in Claude's input row, per machine and pane,
 * until a fresh read shows the row empty (or a Send's cleanup clears what it may). `spare`: texts the row may hold
 * that are safe to clear because the user's words are elsewhere too (back in Chat's box, or already received by Claude);
 * a Send's cleanup clears the row only when it shows exactly them (or one of them). null: nothing in it may be
 * cleared by a Send (the user's only copy, or text typed in Terminal, or not known): every Send is refused until the row
 * reads empty.
 */
export interface PulledRow {
  readonly spare: readonly string[] | null;
  /** The line a refused Send shows (claudeBoxTexts.pulledNotSent when not given). */
  readonly note?: string;
  /**
   * An Esc's leftover (the message came back to Chat and its box was not proved empty): only the spare text, or a
   * start of it, holds the Send (cleared first, refused when it will not clear); a box that shows anything else
   * resolves the row and the Send reads the box as usual.
   */
  readonly loose?: true;
  /** The run a loose row came from; another run now (or none kept) makes it stale (PulledRowCheck.runNow). */
  readonly run?: LeftoverRun;
}

/** The run an Esc's leftover came from: the pane's terminal, its agent session, and the pane's Terminal input count. */
export interface LeftoverRun {
  readonly terminalID: string;
  readonly session: string | null;
  /** PaneInputs' count for the pane (null: not counted here). */
  readonly generation: number | null;
}

/** Both runs known and every field the same. */
export function sameLeftoverRun(a: LeftoverRun | null, b: LeftoverRun | null): boolean {
  return a !== null && b !== null && a.terminalID === b.terminalID && a.session === b.session && a.generation === b.generation;
}

export class PulledRows {
  private readonly rows = new WeakMap<object, Map<string, PulledRow>>();

  /** The pane's row as the last take-back left it; null: resolved (or never left). */
  get(writer: object, paneID: string): PulledRow | null {
    return this.rows.get(writer)?.get(paneID) ?? null;
  }

  /** What a take-back left (null: nothing, the row is known empty). */
  set(writer: object, paneID: string, row: PulledRow | null): void {
    let panes = this.rows.get(writer);
    if (panes === undefined) {
      panes = new Map();
      this.rows.set(writer, panes);
    }
    if (row === null) panes.delete(paneID);
    else panes.set(paneID, row);
  }
}

export const pulledRows = new PulledRows();

/**
 * The row shows exactly `texts` joined, or exactly one of them (no wrap read into a row break). `pasted`: the texts
 * are Chat's own (a take-back's or an Esc's), so Claude Code's placeholder for pasted text may stand for runs of them
 * (`showsExactly`'s `unsettled`).
 */
export function showsSpare(draft: string, texts: readonly string[], pasted = false): string | null {
  if (texts.length === 0 || draft.trim() === "") return null;
  if (showsExactly(draft, texts, null, pasted)) return texts.join("\n");
  return texts.find((text) => showsExactly(draft, [text], null, pasted)) ?? null;
}

/**
 * What a take-back is for: `asked` the texts the page shows waiting in Claude's queue (oldest first); `own` the
 * messages Chat sent to the run in the pane now (SentTexts.recent for the bound run: none when either run is not
 * known); `forget` takes one from the pane's sends once it is Chat's again. `turn` the turn by
 * Herdr's snapshot (absent: not known here), asked before the first read and right before Up.
 * `record` Claude Code's queue record for the pane's session (absent: no session or no transcript, so no key);
 * `row` told what the take-back left in Claude's input row (PulledRows).
 */
export interface TakeBackFor {
  readonly asked: readonly string[];
  readonly own: readonly string[];
  forget(text: string): void;
  turn?(): TakeBackTurn;
  readonly record?: QueueRecord;
  row?(left: PulledRow | null): void;
}

async function keysWent(site: ClaudeBoxSite, keys: readonly string[]): Promise<"went" | "calledOff" | "failed"> {
  try {
    await site.keys(keys);
    return "went";
  } catch (error) {
    return error instanceof BoxKeysCalledOff ? "calledOff" : "failed";
  }
}

/**
 * One styled read of the box (`typedInBox`): true, text drawn as typed shows there; false, only dim text or none;
 * null, not known (no styled read here, it failed, or it kept no styles).
 */
async function typedNow(site: ClaudeBoxSite): Promise<boolean | null> {
  if (site.readStyled === undefined) return null;
  try {
    return typedInBox(await site.readStyled());
  } catch {
    return null;
  }
}

/** After Up a styled read distinguishes dim suggestions and right-aligned hints from Terminal typing. */
async function boxRead(site: ClaudeBoxSite, styled = false): Promise<(Shown & { readonly width: number | null }) | null> {
  try {
    const screen = styled && site.readStyled !== undefined ? claudeInputScreen(await site.readStyled()) : await site.read();
    return { ...readClaudeScreenFacts(screen), width: claudeBoxWidth(screen), rows: claudeBoxRows(screen) };
  } catch {
    return null;
  }
}

/**
 * What the record and the row together prove after Up.
 * - `pulled`: the user's `texts` (the newest of the asked, each with its own popAll line) are what the row holds
 *   (`shown`, the row as read; null, no box or empty: the row could not be seen, and nothing is cleared).
 * - `recalled`: every asked text is proved delivered, none pulled: Up recalled history (`texts` delivered).
 * - `other`: the pull held text that is not the user's (a popAll of Terminal's text, or Terminal's typing in the row).
 * - `unproven`: within the bound some text in the row has no proof (no popAll for it, or a delivery proved for
 *   another text only), or the record could not be read: nothing is cleared.
 */
type AfterUp =
  | { readonly type: "pulled"; readonly texts: readonly string[]; readonly shown: Shown | null }
  | { readonly type: "recalled"; readonly texts: readonly string[]; readonly shown: Shown | null }
  | { readonly type: "other"; readonly texts: readonly string[] }
  | { readonly type: "unproven" };

/**
 * The record's lines past `from` and the row after Up, read until every text in the
 * row has its proof, bounded by count and clock. A pull is proved only when the popAll lines reach the user's newest asked
 * text and the row shows exactly those texts. A content-less popAll requires the entire request on screen;
 * a missing line is no proof, so reading goes on;
 * a recall only when every asked text is proved delivered and none pulled. One text proved delivered never stands
 * for another: with `one` taken mid-turn and `two`'s popAll late, reading goes on until `two`'s line comes.
 */
async function proofAfterUp(site: ClaudeBoxSite, record: QueueRecord, from: number, asked: readonly string[]): Promise<AfterUp> {
  const clock = site.now ?? steadyNow;
  const by = clock() + recordWaitMs;
  let paints = 0;
  let opaqueMatchedDraft: string | null = null;
  for (let read = 0; read < recordReads; read += 1) {
    await site.wait(recordGapMs);
    const lines = await record.since(from).catch(() => null);
    // A record that cannot be read now proves nothing: no key from here on clears anything.
    if (lines === null) return { type: "unproven" };
    const account: QueueAccount = lines.length === 0 ? noAccount : queueAccount(lines, asked);
    const proven = account.pulled.map((index) => asked[index]!);
    if (account.other || (account.opaquePopAll && proven.length > 0)) return { type: "other", texts: proven };
    const everyText = proven.length + account.delivered.length === asked.length;
    const opaque = account.opaquePopAll && proven.length === 0;
    const recalled = !opaque && proven.length === 0 && everyText;
    if (opaque || account.reachesNewest || recalled) {
      const row = await boxRead(site, true);
      paints += 1;
      const more = read + 1 < recordReads && clock() < by;
      // The old queue hint can still be on screen, or the wrapped input only partly drawn.
      if (row === null || row.draft === null || row.draft === "") {
        opaqueMatchedDraft = null;
        if (more && ((row === null && paints < pullReads) || (row?.draft === "" && paints < redrawReads))) continue;
        if (recalled) return { type: "recalled", texts: asked, shown: row };
        return opaque ? { type: "unproven" } : { type: "pulled", texts: proven, shown: row };
      }
      if (recalled) return { type: "recalled", texts: asked, shown: row };
      const texts = opaque ? asked : proven;
      if (opaque) {
        // Without recorded words, require literal visible text (no paste or image placeholder substitutions)
        // and two consecutive matching reads so a partial first paint cannot erase an unverified Terminal line.
        if (showsLiteral(row.draft, texts, row.width)) {
          if (opaqueMatchedDraft === row.draft) return { type: "pulled", texts, shown: row };
          opaqueMatchedDraft = row.draft;
          if (more) continue;
          return { type: "unproven" };
        }
        opaqueMatchedDraft = null;
      } else if (isOwn(row.draft, texts.join("\n"), true)) {
        return { type: "pulled", texts, shown: row };
      }
      // Re-read the record too: another popAll may arrive between frames.
      if ((opaque || everyText) && (paints >= redrawReads || !more)) return { type: "other", texts: proven };
    }
    if (clock() >= by) break;
  }
  return { type: "unproven" };
}

/**
 * Takes back the user's newest messages waiting in Claude's queue (`site` bound by the caller: each key
 * goes only while the machine, its connection, pane, terminal, agent, session and run are the send's, no dialog
 * shows by Herdr's snapshot, and no Terminal input or composer write came since).
 *
 * - Before: Claude Code's queue record's end (the baseline, before any read or key), then a fresh
 *   read must show Claude's box and the queue (else `none`: Esc only stops) and the box empty (the user's typing
 *   there: no key, said). Every asked text must be one Chat sent to this run, and the record must be readable
 *   (no session, no transcript: no key, said). A read that failed or a screen with no box is `left` with its note,
 *   never `none`; the turn moved on or a dialog by Herdr: no key.
 * - Up, then the record's lines written past the baseline,
 *   read until every text in the row has its own proof (proofAfterUp):
 *   - one popAll line per text, reaching the user's newest asked text, with the row showing exactly those texts, proves
 *     the pull: the row is cleared (Ctrl+U per row, then a read), and they are Chat's again (`taken`). Cleared keys
 *     that went with the empty row not seen still give the texts back (`taken`, said), the row left marked so no
 *     Send joins it.
 *   - every asked text proved delivered, each by a line holding exactly it (taken mid-turn, the user's prompt; a bare
 *     dequeue proves none): `left` with "already received"; Up recalled history, and the row is cleared only when
 *     it shows exactly the user's own delivered text.
 *   - a popAll of anything else, or Terminal's typing in the row once every text is proved: `left`, nothing cleared.
 *   - any text in the row unproven when the bound ends (a popAll line missing, only another text proved
 *     delivered), or the record unreadable: `left`, nothing cleared, said.
 *   Whatever is left in the row is told to `row` (PulledRows): no Send goes into it until it reads empty.
 */
export async function takeBackQueued(site: ClaudeBoxSite, take: TakeBackFor): Promise<QueuedTakeBack> {
  const turn = (): TakeBackTurn => take.turn?.() ?? "on";
  const row = (state: PulledRow | null): void => take.row?.(state);
  const early = turn();
  if (early !== "on") return left(turnNote(early), false);
  // The baseline before the first read (so a delivery between the read and Up shows past it).
  const base = take.record === undefined ? null : await take.record.end().catch(() => null);
  const before = await boxRead(site);
  // A read that failed says nothing about the queue: no key, and no stop on this press.
  if (before === null) return left(takeBackTexts.unread, false);
  // A dialog or a menu over the box (no box that reads): no key at all, and never a stop that falls through.
  if (before.draft === null) return left(before.queued ? takeBackTexts.dialog : takeBackTexts.noBox, false);
  // A fresh read shows the row empty: nothing a take-back left is there.
  if (before.draft === "") row(null);
  if (!before.queued) return none;
  const asked = take.asked.filter((text) => text.trim() !== "");
  if (asked.length === 0 || !asked.every((text) => take.own.includes(text))) return left(takeBackTexts.notOurs, false);
  if (before.draft !== "") return left(takeBackTexts.boxHasText, false);
  // No record to prove the pull by: no key.
  if (take.record === undefined || base === null) return left(takeBackTexts.unrecorded, false);
  // Right before Up, nothing awaited between: the same turn, no dialog by Herdr.
  const beforeUp = turn();
  if (beforeUp !== "on") return left(turnNote(beforeUp), false);
  const up = await keysWent(site, ["Up"]);
  if (up === "calledOff") return left(takeBackTexts.changed, false);
  // An Up that threw may have gone: the record says, text by text.
  const proof = await proofAfterUp(site, take.record, base, asked);
  if (proof.type === "unproven") {
    row({ spare: null });
    return left(takeBackTexts.notSureTaken, true);
  }
  if (proof.type === "other") {
    row({ spare: null });
    return left(takeBackTexts.alsoTerminal, true, proof.texts);
  }
  if (proof.type === "recalled") return recalled(site, proof.shown, proof.texts, row);
  const texts = proof.texts;
  const shown = proof.shown;
  if (shown === null || shown.draft === null || shown.draft === "") {
    row({ spare: null });
    return left(shown === null ? takeBackTexts.changed : shown.draft === null ? takeBackTexts.dialog : takeBackTexts.notSureTaken, true, texts);
  }
  const pulled = shown.draft;
  let rest = pulled;
  let rows = shown.rows;
  let wrote = false;
  for (let attempt = 0; attempt < 2; attempt += 1) {
    const cleared = await keysWent(site, pullClearKeys(rest, rows));
    if (cleared === "calledOff") break;
    wrote = true;
    if (cleared === "failed") break;
    await site.wait(clearSettleMs);
    const after = await facts(site);
    if (after === null || after.draft === null) break;
    if (after.draft === "") {
      for (const text of texts) take.forget(text);
      row(null);
      // The hint back in the box (or the send-now line) with the row empty: another message still waits.
      return { type: "taken", texts, note: after.queued ? takeBackTexts.takenStillQueued : takeBackTexts.taken };
    }
    // Only the start of the pulled row (a row Ctrl+U did not reach) gets one more round.
    if (!pulledStart(after.draft, pulled)) break;
    rest = after.draft;
    rows = after.rows;
  }
  if (!wrote) {
    // No clearing key went (a dialog, the pane changed): the user's texts are in Claude's row, its only copy.
    row({ spare: null });
    return left(turn() === "dialog" ? takeBackTexts.dialog : takeBackTexts.changed, true, texts);
  }
  // A clearing key went and the empty row was not seen: they may be gone from it, so they come back
  // to Chat all the same (never nowhere), and a Send may clear only exactly them from the row.
  for (const text of texts) take.forget(text);
  row({ spare: texts });
  return { type: "taken", texts, note: takeBackTexts.takenCheckBox };
}

/**
 * Claude already received the user's texts, so Up recalled history: the row is cleared only
 * when it shows exactly one of those texts (or them joined); anything else is left, and no Send joins it.
 * `asked` here holds only texts the record proves delivered, each by its own line.
 */
async function recalled(site: ClaudeBoxSite, shown: Shown | null, asked: readonly string[], row: (state: PulledRow | null) => void): Promise<QueuedTakeBack> {
  if (shown === null || shown.draft === null) {
    row({ spare: asked });
    return left(takeBackTexts.alreadyGotBoxText, true);
  }
  if (shown.draft === "") {
    row(null);
    return left(takeBackTexts.alreadyGot, true);
  }
  if (showsSpare(shown.draft, asked, true) === null) {
    row({ spare: null });
    return left(takeBackTexts.alreadyGotBoxText, true);
  }
  const cleared = await keysWent(site, pullClearKeys(shown.draft, shown.rows));
  if (cleared === "went") {
    await site.wait(clearSettleMs);
    const after = await facts(site);
    if (after !== null && after.draft === "") {
      row(null);
      return left(takeBackTexts.alreadyGot, true);
    }
  }
  row({ spare: asked });
  return left(takeBackTexts.alreadyGotBoxText, true);
}

/** The reads and keys of a take-back, one at a time per pane, in turn with the reads after an Esc. */
export function takeBackQueuedOnce(writer: object, paneID: string, site: ClaudeBoxSite, take: TakeBackFor, turns: PaneTurns = afterStopTurns): Promise<QueuedTakeBack> {
  return turns.run(writer, paneID, () => takeBackQueued(site, take));
}

// MARK: - After a prompt that carries pictures
//
// The Mac counterpart of Sources/HerdrKit/ClaudeScreenFacts.swift
// (ClaudeBoxSteps.boxBefore, afterPrompt and their bounds), for a Chat send to Claude Code that carries
// pictures. Herdr's `agent.prompt` answers once it wrote the text and its Return; Claude Code then takes in
// each picture and draws its `[Image #N]` chip, and a Return that lands meanwhile is lost: three pictures
// can sit in Claude's box (`[Image #18] [Image #19] [Image #20]compare these`) while Chat says Sent.

/** Reads after the prompt, before the one Return, per picture (12 at 0.25 s: 3 s of gaps per picture). */
export const afterPromptReads = 12;
/** Reads after the one Return (about 2 s of gaps). */
export const afterReturnReads = 8;
/** The wait before each of those reads. */
export const afterPromptGapMs = 250;
/** The wait before the Return is sized for up to this many pictures (three or four full-size ones); more share it. */
export const settlePicturesMost = 4;
/** On the clock, per picture: Claude Code reads each picture, scales it and draws its chip, one at a time. */
export const settleMsPerPicture = 3_000;
/** On the clock, for the reads' own round trips on top. */
export const settleReadMs = 3_000;
/** After the one Return, on the clock: no read starts past this (the 8 reads' 2 s of gaps and 3 s for their round trips). */
export const afterReturnMs = 5_000;
/** The corrective Return, as Herdr's `agent.send_keys` names it. */
export const promptReturnKey = "Enter";
/**
 * Claude Code's record is read at most this often beside the screen reads (and after them, send.ts watchRecord):
 * the Chat feed's own poll (chat/feed.ts defaultPollIntervalMs), so the check reads the transcript no more than
 * Chat does.
 */
export const recordProofGapMs = 1_000;

const settlePictures = (pictures: number): number => Math.min(Math.max(pictures, 1), settlePicturesMost);

/** As ClaudeBoxSteps.settleReads: the reads before the Return for `pictures` image paths: 12 per picture, 1 to 4. */
export function settleReads(pictures: number): number {
  return afterPromptReads * settlePictures(pictures);
}

/**
 * As ClaudeBoxSteps.settleSeconds: no read before the Return starts later than this after the prompt
 * went, on the site's clock: 3 s per picture (1 to 4) and 3 s for the reads (6 s for one picture, 12 s for three,
 * 15 s for four or more), whatever each read takes.
 */
export function settleMs(pictures: number): number {
  return settleMsPerPicture * settlePictures(pictures) + settleReadMs;
}

/**
 * What the reads after a prompt found (ClaudeBoxSteps.AfterPrompt). No `unchanged`
 * here: a box empty for the whole wait, the message never seen and nothing that took it, is no proof it went
 * (`agent.prompt`'s reply says only that Herdr wrote it), so it is `unknown`, unconfirmed.
 */
export type AfterPrompt =
  /** Claude took it, as read: the box emptied after the message was seen, this prompt's queued hint, or Claude going from idle to working. */
  | "taken"
  /**
   * The message seen in the box and still there, or a piece of it: after the one Return, with Claude working,
   * other text around it, a picture not in or a chip not new at the end of the wait (no key then), or seen
   * before a read failed or the binding changed. Unconfirmed; never sent again by itself.
   */
  | "stillInBox"
  /**
   * Nothing read says it went (a read failed or showed no box, the binding changed, the user's text alone, an earlier
   * turn's working line, or the box empty all along with the message never seen): unconfirmed.
   */
  | "unknown";

/**
 * As ClaudeBoxSteps.boxBefore: the box before a prompt's write, from a fresh read. Null when
 * the read fails or shows no box: then no chip can be shown to be the prompt's, and no Return goes.
 */
export async function boxBefore(site: ClaudeBoxSite): Promise<BoxBefore | null> {
  const now = await facts(site);
  if (now === null || now.draft === null) return null;
  return { chips: new Set(boxChips(now.draft)), queued: now.queued };
}

/** What the reads after a prompt are bound to. */
export interface AfterPromptBinding {
  /** Herdr said Claude was idle (or done) before the prompt: a working line after it is this prompt's. */
  readonly idleBefore: boolean;
  /** The box as read right before the write (`boxBefore`); null: not read, so no Return goes. */
  readonly before: BoxBefore | null;
  /**
   * Asked after every read (also after the Return): the machine, pane, terminal, agent, session, connection
   * and run are the prompt's, and no Terminal input, Stop, Esc, pick, failed send or other composer write came
   * since. False: the reads stop at once and no key goes.
   */
  readonly holds: () => boolean;
  /** Asked right before the Return: the run is known and the one the prompt went to (a fresh snapshot). False: no key. */
  readonly mayPress: () => Promise<boolean>;
  /**
   * Claude Code's own record (the session's transcript past a baseline taken right before the write) shows the
   * message: queued, taken as your prompt or absorbed mid-turn, on a line of this session (claude-queue-record.ts
   * recordShows). Read with every screen read; true is the proof it went, and the reads stop (no Return goes after
   * it). It answers true only while the pane's binding (terminal, agent, session, connection) still holds after its
   * read (send.ts recordWatch). Absent with a session named (`named`): no reader could be made, and nothing here
   * answers taken. It never makes the screen the proof.
   */
  readonly record?: () => Promise<boolean>;
  /**
   * The send's agent session is named. Then only Claude Code's record answers taken, whether or not a reader could
   * be made (`record`): what the screen shows only stops the reads (`unknown`) and gates the one Return as without
   * it. False or absent with no `record` (no session named): the screen alone is the proof, as it always was. A
   * `record` is only ever made for a named session, so one given counts as named.
   */
  readonly named?: boolean;
}

/**
 * The reads after a prompt that carries pictures, on a steady clock (as ClaudeBoxSteps
 * .afterPrompt). Up to `settleReads(pictures)` reads 0.25 s apart, none starting past `settleMs(pictures)` on the
 * clock, which is checked before and after every wait, the first included (no frame
 * read at all says nothing: `unknown`).
 *
 * - The one Return goes only when the box shows exactly `sent` with every picture in as a chip new since
 *   `before` (`settled`), Claude is not working, `mayPress` says the run is known and unchanged, and `holds`
 *   still holds; the site's own key check runs right before the write. Never a second Return.
 * - With a session named (`named`), `taken` only when Claude Code's record (`record`) shows the message, and never
 *   when no reader could be made: what the screen shows ends the reads as `unknown` (the record, when there is one,
 *   is read on to the bound, send.ts watchRecord). With no session named, sent (`taken`) only on the screen's
 *   positive evidence: the box empty once the message was seen in it,
 *   Claude's queued hint not there before the write with the box empty, or Claude going from idle to working with the
 *   box empty or holding other text alone. A box empty all along, the message never seen,
 *   is `unknown` (late intake past the window included), whatever Claude's status was before.
 * - A box that still holds a chip, one of our paths or our caption without being exactly ours (a picture
 *   missing, another caption, more text) never says it went, before or after the Return, whatever an earlier
 *   read saw: `stillInBox` when ours was seen, else `unknown`. The user's text alone with Claude idle: `unknown`.
 */
export async function afterPrompt(site: ClaudeBoxSite, sent: string, binding: AfterPromptBinding): Promise<AfterPrompt> {
  const { idleBefore, before, holds, mayPress } = binding;
  const clock = site.now === undefined ? steadyNow : () => site.now!();
  // The record and the screen read side by side: the record is the proof, the screen what only it can tell.
  // The record at most once a second (recordProofGapMs), the first time with the first screen read.
  let recordAt: number | null = null;
  const recorded = async (): Promise<boolean> => {
    if (binding.record === undefined || (recordAt !== null && clock() - recordAt < recordProofGapMs)) return false;
    recordAt = clock();
    return binding.record().catch(() => false);
  };
  const look = async (): Promise<{ readonly now: Shown | null; readonly proved: boolean }> => {
    const [now, proved] = await Promise.all([facts(site), recorded()]);
    return { now, proved };
  };
  // What the screen says went: the answer only for a pane with no session named. With a session named, only the
  // record says taken (with no reader, nothing does), so the screen's word ends the reads as unknown.
  const screenTook: AfterPrompt = binding.named === true || binding.record !== undefined ? "unknown" : "taken";
  let held: Held = "none";
  let working = false;
  // The message alone with every picture in, each chip new since `before`.
  let settled = false;
  // The last box read was empty (or held only the queued hint).
  let empty = true;
  // The message was seen in the box at a read (alone or with other text).
  let seen = false;
  // Frames read before the Return.
  let frames = 0;
  const unread = (): AfterPrompt => (seen ? "stillInBox" : "unknown");
  const pictures = imagePaths(sent).length;
  const settleBy = clock() + settleMs(pictures);
  for (let read = 0; read < settleReads(pictures); read += 1) {
    // Past the bound on the clock no read starts: checked before the wait and once it ended.
    if (clock() >= settleBy) break;
    await site.wait(afterPromptGapMs);
    if (clock() >= settleBy) break;
    const { now, proved } = await look();
    // Claude Code's record shows it: it went, whatever the screen shows.
    if (proved) return "taken";
    // A read that was out when the binding changed says nothing.
    if (!holds()) return unread();
    // No read, or no box (a dialog, a menu): nothing to say about the box.
    if (now === null || now.draft === null) return unread();
    frames += 1;
    const box = now.draft;
    empty = box === "";
    // The send this check follows is unsettled: a placeholder for pasted text may stand for runs of it.
    held = empty ? "none" : heldIn(box, sent, true);
    settled = held !== "none" && before !== null && settledFor(box, sent, before, true);
    working = now.working;
    if (held !== "none") {
      seen = true;
    } else if (empty) {
      // Its queued hint, not there before the write (this prompt's): Claude took it behind a turn still going.
      if (now.queued && before !== null && !before.queued) return screenTook;
      // Working: the message seen and gone, or Claude idle before.
      if (working && (seen || idleBefore)) return screenTook;
    } else if (!remnant(box, sent)) {
      // The user's text alone: only Claude going from idle to working says ours went.
      if (working && idleBefore) return screenTook;
    }
    // A piece of it (a picture missing, another caption, more text) is neither ours nor gone: read on.
    // Every picture in, Claude idle: the Return now.
    if (pictures > 0 && settled && !working) break;
  }
  // The clock ran out before any frame was read: nothing says it went, and no key.
  if (frames === 0) return "unknown";
  switch (held) {
    case "none":
      // A box not empty and not ours is no proof it went, whatever an earlier read saw.
      if (!empty) return unread();
      // An earlier turn's working line alone says nothing of this prompt.
      if (working) return "unknown";
      if (seen) return screenTook;
      // Never seen and nothing took it: the box empty all along says nothing (intake may come
      // later than the reads, or Herdr's reply may stand for a write that changed nothing). Unconfirmed.
      return "unknown";
    case "within":
      return "stillInBox";
    case "mine":
      // Claude working, or a picture still not in (or a chip not new since the write, or no read before it)
      // at the end of the wait: a Return then would be lost or not ours. No key.
      if (working || (pictures > 0 && !settled)) return "stillInBox";
  }
  const press = await mayPress().catch(() => false);
  if (!press || !holds()) return "stillInBox";
  try {
    await site.keys([promptReturnKey]);
  } catch (error) {
    // Refused by the site's own last check: it never went.
    if (error instanceof BoxKeysCalledOff) return "stillInBox";
    // A Return that threw otherwise may or may not have gone: the reads say.
  }
  const returnedBy = clock() + afterReturnMs;
  for (let read = 0; read < afterReturnReads; read += 1) {
    if (clock() >= returnedBy) break;
    await site.wait(afterPromptGapMs);
    if (clock() >= returnedBy) break;
    const { now, proved } = await look();
    if (proved) return "taken";
    if (!holds()) return "stillInBox";
    if (now === null || now.draft === null) continue;
    // The box emptied (or holds only the queued hint): it went (by the screen).
    if (now.draft === "") return screenTook;
    // The user's text alone with Claude working (idle when the Return went): it went. Ours still, a piece of it (a
    // picture missing, another caption) or the user's text with Claude idle: read on.
    if (now.working && heldIn(now.draft, sent, true) === "none" && !remnant(now.draft, sent)) return screenTook;
  }
  return "stillInBox";
}

/** One message Chat sent, and the run it went to (null: not known then; absent: recorded unbound). */
interface SentText {
  readonly text: string;
  readonly run?: BoxRun | null;
  /** The picture check saw it still in Claude's box after its corrective Return: its only copy is there. */
  readonly stuck?: true;
}

/** One claimed timeline-fallback key (message id or legacy text) and the run it belonged to. */
interface ClaimedFallback {
  readonly key: string;
  readonly run?: BoxRun | null;
}

/**
 * The messages Chat sent to each Claude pane by `agent.prompt` (newest last),
 * per machine (its writer object) and pane: what "our own" text in the box is.
 * The main process records each with the run it went to and asks
 * with the run in the pane now (`run`: a BoxRun, or null when not readable): only a
 * message sent to that run is ours, and none when either run is not known. Asked
 * with no `run` (the unbound form, kept for the older tests), every one counts.
 */
export class SentTexts {
  /** As many as a take-back asks for (takeBackMost). */
  static readonly kept = takeBackMost;
  /** Bounded per-pane retention for identity-scoped fallback claims on the active run. */
  static readonly keptFallbacks = 64;
  private readonly byWriter = new WeakMap<object, Map<string, SentText[]>>();
  /** Per pane, the send a read after an Esc claimed whose clear did not prove the box empty, and its run. */
  private readonly leftovers = new WeakMap<object, Map<string, { readonly entry: SentText; readonly left: Leftover }>>();
  /** Per pane, cross-device / post-reload fallback keys already claimed for a run (single-claim per run). */
  private readonly claimedFallbacks = new WeakMap<object, Map<string, ClaimedFallback[]>>();
  /** Per pane, how many sends were recorded: a leftover mark belongs to the send claimed at one count. */
  private readonly recorded = new WeakMap<object, Map<string, number>>();

  /** `shell`: a `!` line Claude Code runs at once (pending.ts `shellCommand`): counted as a send, never one of ours in its box. */
  record(writer: object, paneID: string, text: string, run?: BoxRun | null, shell = false): void {
    // A new send went: what Claude's box holds now is no earlier claimed send's leftover, and a clear still going
    // for one marks none.
    this.leftovers.get(writer)?.delete(paneID);
    let counts = this.recorded.get(writer);
    if (counts === undefined) {
      counts = new Map();
      this.recorded.set(writer, counts);
    }
    counts.set(paneID, (counts.get(paneID) ?? 0) + 1);
    if (shell) return;
    // Keep identity-scoped (`id:...`) fallback claims intact across unrelated sends; only clear a matching
    // legacy plain-text (`text:...`) fallback entry when the same words are explicitly sent again locally.
    const fallbackPanes = this.claimedFallbacks.get(writer);
    const existingFallbacks = fallbackPanes?.get(paneID);
    if (fallbackPanes !== undefined && existingFallbacks !== undefined) {
      const textKey = `text:${text}`;
      const kept = existingFallbacks.filter((entry) => entry.key !== textKey);
      if (kept.length === 0) fallbackPanes.delete(paneID);
      else if (kept.length !== existingFallbacks.length) fallbackPanes.set(paneID, kept);
    }
    let panes = this.byWriter.get(writer);
    if (panes === undefined) {
      panes = new Map();
      this.byWriter.set(writer, panes);
    }
    const entry: SentText = run === undefined ? { text } : { text, run };
    // The same words sent again replaced any copy left in Claude's box (beforeSend cleared it first).
    const earlier = (panes.get(paneID) ?? []).map((one) => (one.text === text && one.stuck === true ? (one.run === undefined ? { text: one.text } : { text: one.text, run: one.run }) : one));
    const list = [...earlier, entry].slice(-SentTexts.kept);
    panes.set(paneID, list);
  }

  recent(writer: object, paneID: string, run?: BoxRun | null): readonly string[] {
    return this.entries(writer, paneID)
      .filter((entry) => SentTexts.owns(entry, run))
      .map((entry) => entry.text);
  }

  /** The last message sent to the pane, when it is ours for `run` (an earlier one sent to that run is not its last). */
  last(writer: object, paneID: string, run?: BoxRun | null): string | null {
    const entry = this.entries(writer, paneID).at(-1);
    return entry !== undefined && SentTexts.owns(entry, run) ? entry.text : null;
  }

  /** The text went back to Chat's box: it is no longer in Claude's. False when it was not among the pane's sends. */
  forget(writer: object, paneID: string, text: string): boolean {
    const panes = this.byWriter.get(writer);
    const list = panes?.get(paneID);
    if (panes === undefined || list === undefined) return false;
    const at = list.map((entry) => entry.text).lastIndexOf(text);
    if (at < 0) return false;
    panes.set(paneID, [...list.slice(0, at), ...list.slice(at + 1)]);
    return true;
  }

  /**
   * The newest send of `text` to the pane is still in Claude's box after its corrective Return, its only copy (Chat
   * did not take it back): no other message is typed after it (beforeSend's StuckCheck) until it leaves the box.
   */
  markStuck(writer: object, paneID: string, text: string): void {
    const panes = this.byWriter.get(writer);
    const list = panes?.get(paneID);
    if (panes === undefined || list === undefined) return;
    const at = list.map((entry) => entry.text).lastIndexOf(text);
    if (at < 0) return;
    panes.set(paneID, list.map((entry, index) => (index === at ? { ...entry, stuck: true as const } : entry)));
  }

  /** A read showed Claude's box without `text`: no send of it is stuck there any more. */
  unstuck(writer: object, paneID: string, text: string): void {
    const panes = this.byWriter.get(writer);
    const list = panes?.get(paneID);
    if (panes === undefined || list === undefined) return;
    panes.set(paneID, list.map((entry) => (entry.text === text && entry.stuck === true ? (entry.run === undefined ? { text: entry.text } : { text: entry.text, run: entry.run }) : entry)));
  }

  /** The pane's sends to `run` still in Claude's box with no other copy (markStuck). */
  stuck(writer: object, paneID: string, run?: BoxRun | null): readonly string[] {
    return this.entries(writer, paneID)
      .filter((entry) => entry.stuck === true && SentTexts.owns(entry, run))
      .map((entry) => entry.text);
  }

  /**
   * Claims a cross-device / post-reload fallback key (row identity or legacy text) once per `(writer, paneID, run)`
   * so a second Esc never claims the same row twice. Returns false when already claimed for this run or when `run` is null.
   */
  claimFallback(writer: object, paneID: string, key: string, run?: BoxRun | null): boolean {
    if (run === null || key.trim() === "") return false;
    let panes = this.claimedFallbacks.get(writer);
    if (panes === undefined) {
      panes = new Map();
      this.claimedFallbacks.set(writer, panes);
    }
    const sameRun = (panes.get(paneID) ?? []).filter((entry) => SentTexts.owns(entry, run));
    if (sameRun.some((entry) => entry.key === key)) return false;
    const entry: ClaimedFallback = run === undefined ? { key } : { key, run };
    panes.set(paneID, [...sameRun, entry].slice(-SentTexts.keptFallbacks));
    return true;
  }

  /** Whether `key` was already claimed as a fallback for `(writer, paneID, run)`. */
  hasClaimedFallback(writer: object, paneID: string, key: string, run?: BoxRun | null): boolean {
    if (run === null) return true;
    return (this.claimedFallbacks.get(writer)?.get(paneID) ?? []).some((entry) => entry.key === key && SentTexts.owns(entry, run));
  }

  /**
   * The pane's sends as afterStop claims them (a claim forgets the send), for `run`; with the leftover of a claimed
   * send whose clear did not prove the box empty, kept per pane and run (another run's is none).
   */
  claims(writer: object, paneID: string, run?: BoxRun | null): SentClaim {
    const count = (): number => this.recorded.get(writer)?.get(paneID) ?? 0;
    // The pane's count of sends when this claim took one (null: it took none).
    let claimedAt: number | null = null;
    return {
      last: () => this.last(writer, paneID, run),
      claim: (text) => {
        const took = this.forget(writer, paneID, text);
        if (took) claimedAt = count();
        return took;
      },
      claimFallback: (key) => {
        const took = this.claimFallback(writer, paneID, key, run);
        if (took) claimedAt = count();
        return took;
      },
      hasClaimedFallback: (key) => this.hasClaimedFallback(writer, paneID, key, run),
      leftover: () => {
        const kept = this.leftovers.get(writer)?.get(paneID);
        return kept !== undefined && SentTexts.owns(kept.entry, run) ? kept.left : null;
      },
      markLeftover: (left) => {
        let panes = this.leftovers.get(writer);
        if (left === null) {
          panes?.delete(paneID);
          return;
        }
        // Only for the send this claim took, and only while no send was recorded since.
        if (claimedAt === null || claimedAt !== count()) return;
        if (panes === undefined) {
          panes = new Map();
          this.leftovers.set(writer, panes);
        }
        panes.set(paneID, { entry: run === undefined ? { text: left.text } : { text: left.text, run }, left });
      },
    };
  }

  private entries(writer: object, paneID: string): readonly SentText[] {
    return this.byWriter.get(writer)?.get(paneID) ?? [];
  }

  /** Whether `entry` is ours when asked for `run` (see the class). */
  private static owns(entry: { readonly run?: BoxRun | null }, run: BoxRun | null | undefined): boolean {
    if (run === undefined || entry.run === undefined) return true;
    return run !== null && entry.run !== null && ownRun(entry.run, run);
  }
}

export const sentTexts = new SentTexts();

/**
 * When a send to a Claude pane reads its box first. Only after this app pressed Stop or
 * Esc on that pane (or a pick that may press Esc), or a send to it failed, since the box was last read:
 * that is when our own message can be back in Claude's box. Otherwise no read (0 trips). Per machine
 * (its writer object) and pane.
 */
export class BoxChecks {
  private readonly due = new WeakMap<object, Set<string>>();
  private readonly counts = new WeakMap<object, Map<string, number>>();

  /** Stop, Esc or a failed send on the pane: the next send reads the box first. */
  mark(writer: object, paneID: string): void {
    let panes = this.due.get(writer);
    if (panes === undefined) {
      panes = new Set();
      this.due.set(writer, panes);
    }
    panes.add(paneID);
    let counts = this.counts.get(writer);
    if (counts === undefined) {
      counts = new Map();
      this.counts.set(writer, counts);
    }
    counts.set(paneID, (counts.get(paneID) ?? 0) + 1);
  }

  /**
   * How many times the pane was marked so far (Stop, Esc, a pick, a failed send, Terminal input);
   * one more since a send's box read means its box may have changed after it.
   */
  marks(writer: object, paneID: string): number {
    return this.counts.get(writer)?.get(paneID) ?? 0;
  }

  /** Whether the next send reads the box. */
  isDue(writer: object, paneID: string): boolean {
    return this.due.get(writer)?.has(paneID) ?? false;
  }

  /** The box was read. */
  checked(writer: object, paneID: string): void {
    this.due.get(writer)?.delete(paneID);
  }
}

export const boxChecks = new BoxChecks();

/**
 * Each pane's composer writes on this machine (per writer object and
 * pane), counted at the start of each write: a Send's prompt, input, paste or Return. A cleanup of Claude's box
 * bound before one (the reads after an Esc, or another Send's) writes no key after it starts, so its Ctrl+U and
 * Backspace never take newer text out of the box with the old. A cleanup's own keys are not counted.
 */
export class ComposerWrites {
  private readonly counts = new WeakMap<object, Map<string, number>>();

  /** A composer write to the pane starts now. */
  wrote(writer: object, paneID: string): void {
    let panes = this.counts.get(writer);
    if (panes === undefined) {
      panes = new Map();
      this.counts.set(writer, panes);
    }
    panes.set(paneID, (panes.get(paneID) ?? 0) + 1);
  }

  /** The pane's composer writes so far. */
  count(writer: object, paneID: string): number {
    return this.counts.get(writer)?.get(paneID) ?? 0;
  }
}

export const composerWrites = new ComposerWrites();
