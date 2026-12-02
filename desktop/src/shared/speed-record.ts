// How long the main actions took, step by step, kept so a slow one can be told
// apart from a stuck one. One record per New agent (start), per picture
// message to Claude Code from Chat (picture), per machine's connection
// (connect), per Chat opened (open), per text message sent from the message
// box (send) and per Terminal shown (terminal): its kind, each step's name and
// whole milliseconds (a picture's attach also its size in bytes), one word for
// the integration step and one for the outcome, and an open's counts. Numbers
// and words from fixed lists only: never a folder, a command, a message, a
// path, a machine, a session or a pane. The phone's twin is HerdrKit's
// SpeedRecord.swift; both write a record as the same line.
//
// New agent's and a picture's steps are each step's own time. The four later
// kinds' steps are the time from the action's start to that point (their
// `SpeedWatch`), except an open's `fold` and a terminal's `attach`, which are
// their own time; so two steps that run side by side never subtract.
//
// Kept in memory only, the last `speedLimit` of each, oldest first by the time
// each began (a record handed over late still takes its place by that time). Each record
// is logged once as its line (main: `new-agent: …`, `picture-send: …`,
// `connect: …`, `chat-open: …`, `chat-send: …`, `terminal-open: …`, beside the
// `updates:` lines) and Report a Problem carries the newest that fit, as
// counts and those lines (shared/feedback.ts). Settings' Copy speed timings
// copies them all (speedCopyText).

import { refusalAgent } from "./prompt/refusals";

/** How many records of each are kept (the oldest goes first). */
export const speedLimit = 20;

/** New agent's steps, in the order they can run. */
export type StartStepName = "flags" | "commands" | "integration" | "list" | "pane" | "start" | "wait" | "refresh";
export const startStepNames: readonly StartStepName[] = ["flags", "commands", "integration", "list", "pane", "start", "wait", "refresh"];

/**
 * What the integration step did: nothing (none), an install or an update sent, a wait on another New agent's install
 * or update (waited); `stalled` when the bound ran out first.
 */
export type IntegrationWord = "none" | "install" | "update" | "waited" | "stalled";

/**
 * How a New agent ended: the agent started (or Herdr took its start), started and waiting at its own screen or with no
 * answer to its start (unsure), no agent after a typed command (noAgent), a shell made, refused before any pane
 * (refused), a pane made and closed again after a failed start (closed), or a failure that left its pane (failed).
 */
export type StartOutcome = "started" | "unsure" | "noAgent" | "shell" | "refused" | "closed" | "failed";

/** A picture message's steps: each attach, each read before the write, the write, the wait for the chips, the Return, the proof. */
export type PictureStepName = "attach" | "read" | "write" | "marker" | "return" | "proof";
export const pictureStepNames: readonly PictureStepName[] = ["attach", "read", "write", "marker", "return", "proof"];

/** How a picture message's check ended (send.ts SendCheck), or `refused` / `failed` before its Return. */
export type PictureOutcome = "taken" | "stillInBox" | "unknown" | "refused" | "failed";

/** A machine's connection: the SSH session (when the transport says when it was up), the first list, the sidebar handed it. */
export type ConnectStepName = "ssh" | "list" | "sidebar";
export const connectStepNames: readonly ConnectStepName[] = ["ssh", "list", "sidebar"];
/** How a connection ended: its panes listed, refused (signed out, a host key to answer, an error), timed out, or let go first. */
export type ConnectOutcome = "connected" | "refused" | "timedOut" | "cancelled";
export const connectOutcomes: readonly ConnectOutcome[] = ["connected", "refused", "timedOut", "cancelled"];

/**
 * A Chat opened: the kept rows drawn, the live transcript's first rows drawn, the timeline complete; and the fold's
 * own measuring time over the open's commits (the Mac only; absent when nothing was measured).
 */
export type OpenStepName = "kept" | "live" | "timeline" | "fold";
export const openStepNames: readonly OpenStepName[] = ["kept", "live", "timeline", "fold"];
/**
 * How it ended: the live transcript complete, only kept rows shown and no live delivery at all, no transcript, or
 * left before done (a live handover that did not complete is left).
 */
export type OpenOutcome = "live" | "keptOnly" | "noTranscript" | "left";
export const openOutcomes: readonly OpenOutcome[] = ["live", "keptOnly", "noTranscript", "left"];
/** An open's counts: the timeline's items, and your own messages the fold has to consider (not rows drawn). */
export type OpenCountName = "items" | "foldable";
export const openCountNames: readonly OpenCountName[] = ["items", "foldable"];

/** A text message: its bubble drawn, Herdr took the write, the transcript's message settled the bubble. */
export type SendStepName = "bubble" | "write" | "settle";
export const sendStepNames: readonly SendStepName[] = ["bubble", "write", "settle"];
/**
 * How it ended: settled, settled after it showed Queued, taken back (Esc, Put back: only your own take-back), not seen
 * within the bound (could not confirm, Not sent), failed (a known failure), queued (the phone's inbox took it while
 * offline: no write yet), left (its bubble retired by the app: its pane closed, its agent or session replaced); a
 * slash command (its row, no bubble) and a `!` line to Claude Code settled into its command row have their own words.
 */
export type SendOutcome = "settled" | "queuedSettled" | "takenBack" | "notSeen" | "failed" | "command" | "shellLine" | "queued" | "left";
export const sendOutcomes: readonly SendOutcome[] = ["settled", "queuedSettled", "takenBack", "notSeen", "failed", "command", "shellLine", "queued", "left"];
/**
 * A Codex command's answer read, as its send's line keeps it after the outcome word (`; command notFound`): shown, or
 * why none showed: the read from before the line failed, or had not settled when the Return went; the run, the pane
 * or the Terminal's input changed since the Return; no read after the Return answered (unread), or none showed the
 * answer (notFound); untold, no word came from main within the bound (a newer send to the pane dropped its reads).
 */
export type CommandAnswerWord = "shown" | "beforeFailed" | "beforeLate" | "runChanged" | "paneChanged" | "terminalInput" | "unread" | "notFound" | "untold";
export const commandAnswerWords: readonly CommandAnswerWord[] = ["shown", "beforeFailed", "beforeLate", "runChanged", "paneChanged", "terminalInput", "unread", "notFound", "untold"];

/** A Terminal shown: until its attach was asked (the engine up), the attach's own time, its first bytes drawn. */
export type TerminalStepName = "engine" | "attach" | "frame";
export const terminalStepNames: readonly TerminalStepName[] = ["engine", "attach", "frame"];
/** How it ended: its first frame drawn, the attach failed (or the pane ended first), or left before either. */
export type TerminalOutcome = "drawn" | "failed" | "left";
export const terminalOutcomes: readonly TerminalOutcome[] = ["drawn", "failed", "left"];

/** Every kind of record. */
export type SpeedWhat = "start" | "picture" | "connect" | "open" | "send" | "terminal";
export const speedWhats: readonly SpeedWhat[] = ["start", "picture", "connect", "open", "send", "terminal"];

/** A record's own count (an open's items and foldable messages): written after its outcome. */
export interface SpeedCount {
  readonly name: OpenCountName;
  readonly n: number;
}

export interface SpeedStep<Name extends string = string> {
  readonly name: Name;
  readonly ms: number;
  /** A picture's attach: its size. */
  readonly bytes?: number;
  /** The integration step's word. */
  readonly word?: IntegrationWord;
}

/** One record. `what`: which action (SpeedWhat). */
export interface SpeedRecord {
  readonly what: SpeedWhat;
  /** When it began (ms since 1970). */
  readonly at: number;
  /** The kind as refusalAgent keeps it ("claude", "other", …), or "shell". */
  readonly kind: string;
  readonly steps: readonly SpeedStep[];
  /** From the request (the click, or the Send) to the answer the window waited for: New agent's pane shown, a picture message's Return. */
  readonly shownMs: number | null;
  /** From the request to the last step's end. */
  readonly totalMs: number;
  readonly outcome: StartOutcome | PictureOutcome | ConnectOutcome | OpenOutcome | SendOutcome | TerminalOutcome;
  /** An open's counts (absent: none; written after the outcome). */
  readonly counts?: readonly SpeedCount[];
  /** A Codex command's answer read (a send whose outcome is `command`; absent: none read), written after the outcome. */
  readonly word?: CommandAnswerWord;
}

/** Whole, non-negative milliseconds. */
export function wholeMs(ms: number): number {
  return Number.isFinite(ms) && ms > 0 ? Math.round(ms) : 0;
}

/** The kind word a record keeps: "shell", a known agent kind, "unknown" or "other" (never a kind's own spelling from agents.json). */
export function speedKind(kind: string | null | undefined): string {
  return kind === "shell" ? "shell" : refusalAgent(kind === null || kind === undefined ? kind : kind.toLowerCase());
}

/** A record's time as the report writes it: UTC to the second. */
function stamp(at: number): string {
  return `${new Date(at).toISOString().slice(0, 19)}Z`;
}

/** One step as the line writes it: `pane 50`, `integration update 8123`, `attach 1200 482113b`. */
function stepWords(step: SpeedStep): string {
  const parts: string[] = [step.name];
  if (step.word !== undefined) parts.push(step.word);
  parts.push(String(wholeMs(step.ms)));
  if (step.bytes !== undefined) parts.push(`${Math.max(0, Math.round(step.bytes))}b`);
  return parts.join(" ");
}

/** A record as one line (the log's and Report a Problem's); the phone writes it the same. */
export function speedLine(record: SpeedRecord): string {
  const steps = record.steps.map(stepWords).join(", ");
  const shown = record.shownMs === null ? "" : `, shown ${wholeMs(record.shownMs)}`;
  const counts = record.counts === undefined || record.counts.length === 0 ? "" : `; ${record.counts.map((count) => `${count.name} ${wholeCount(count.n)}`).join(", ")}`;
  const word = record.word === undefined ? "" : ` ${record.word}`;
  return `${stamp(record.at)} ${record.what} ${record.kind}: ${steps}${shown}, total ${wholeMs(record.totalMs)}; ${record.outcome}${word}${counts}`;
}

/** A whole, non-negative count. */
export function wholeCount(n: number): number {
  return Number.isFinite(n) && n > 0 ? Math.round(n) : 0;
}

/** The log's word in front of each kind's line (main's console, the phone's log). */
export const speedLogWords: Readonly<Record<SpeedWhat, string>> = {
  start: "new-agent",
  picture: "picture-send",
  connect: "connect",
  open: "chat-open",
  send: "chat-send",
  terminal: "terminal-open",
};

/** The log's line for `record`. */
export function speedLogLine(record: SpeedRecord): string {
  return `${speedLogWords[record.what]}: ${speedLine(record)}`;
}

/**
 * The last `limit` records, oldest first by the time each began, records that began at the same time in the order
 * they were handed over: one finished late takes its place by its start, the oldest by start goes first when full, and
 * Report a Problem's newest are the newest by start.
 */
export class SpeedLog {
  private readonly records: SpeedRecord[] = [];

  constructor(private readonly limit = speedLimit) {}

  /** Placed after every record that began at its time or before (so equal times keep the order handed over). */
  record(record: SpeedRecord): void {
    let at = this.records.length;
    while (at > 0 && this.records[at - 1]!.at > record.at) at -= 1;
    this.records.splice(at, 0, record);
    if (this.records.length > this.limit) this.records.splice(0, this.records.length - this.limit);
  }

  list(): readonly SpeedRecord[] {
    return [...this.records];
  }
}

/** Report a Problem's sections for them. */
export const speedSections = {
  start: "New agent timings (ms)",
  picture: "Picture message timings (ms)",
  connect: "Connection timings (ms)",
  open: "Chat open timings (ms)",
  send: "Message send timings (ms)",
  terminal: "Terminal timings (ms)",
} as const;

/** The line over a section's records: how many are kept. */
export function speedSummary(records: readonly SpeedRecord[]): string {
  return `- Kept: ${records.length} (the last ${speedLimit}).`;
}

/**
 * Runs a timing or publication call so it only watches: whatever it throws is dropped here, so a record, a log line or
 * a progress line can never change the start or the send it times.
 */
export function quietly(watch: () => void): void {
  try {
    watch();
  } catch {
    // Timing only watches: its failure is never the path's.
  }
}

/**
 * Hands `record` to `keep` after the path that made it has gone on (a later turn of the event loop), its throw dropped:
 * a slow or failing log is never in front of the start's answer or the send's proof.
 */
export function keepLater<R>(keep: (record: R) => void, record: R): void {
  setTimeout(() => quietly(() => keep(record)), 0);
}

/**
 * The steps of one New agent as they ran, timed on a clock (`now`, milliseconds). `time` watches a step's own promise
 * and hands it back unchanged; `add` adds one already measured. Neither can throw into the path it times. The record
 * keeps only the names, numbers and words given.
 */
export class StepTimer<Name extends string = string> {
  private readonly steps: SpeedStep<Name>[] = [];
  readonly started: number;

  constructor(private readonly now: () => number) {
    let started = 0;
    quietly(() => {
      started = now();
    });
    this.started = started;
  }

  /** Runs `work` as the step `name`, whether it answers or throws: its own promise comes back, timed on the side. */
  time<T>(name: Name, work: () => Promise<T>, word?: (value: T | undefined) => IntegrationWord | undefined): Promise<T> {
    let from = 0;
    quietly(() => {
      from = this.now();
    });
    let answer: Promise<T>;
    try {
      answer = work();
    } catch (error) {
      answer = Promise.reject(error);
    }
    const ended = (value: T | undefined): void =>
      quietly(() => {
        const chosen = word?.(value);
        this.add(name, this.now() - from, chosen === undefined ? {} : { word: chosen });
      });
    void answer.then(ended, () => ended(undefined));
    return answer;
  }

  add(name: Name, ms: number, more: { readonly bytes?: number; readonly word?: IntegrationWord } = {}): void {
    quietly(() => {
      this.steps.push({ name, ms: wholeMs(ms), ...more });
    });
  }

  /** Milliseconds since the timer began (0 when the clock cannot be read). */
  since(): number {
    let ms = 0;
    quietly(() => {
      ms = wholeMs(this.now() - this.started);
    });
    return ms;
  }

  list(): readonly SpeedStep<Name>[] {
    return [...this.steps];
  }
}

/** A connect record's kind: how the machine is reached (never its name or address). */
export const connectKinds: readonly string[] = ["ssh", "local", "demo"];

/** The kind word a watch's record keeps: a connect's from connectKinds ("other" else), any other's speedKind. */
export function watchKind(what: WatchWhat, kind: string | null | undefined): string {
  if (what !== "connect") return speedKind(kind);
  return typeof kind === "string" && connectKinds.includes(kind) ? kind : "other";
}

/** The four later kinds: their step names, outcome words and count names (the only words their records hold). */
export const watchWords = {
  connect: { steps: connectStepNames, outcomes: connectOutcomes, counts: [] as readonly OpenCountName[] },
  open: { steps: openStepNames, outcomes: openOutcomes, counts: openCountNames },
  send: { steps: sendStepNames, outcomes: sendOutcomes, counts: [] as readonly OpenCountName[] },
  terminal: { steps: terminalStepNames, outcomes: terminalOutcomes, counts: [] as readonly OpenCountName[] },
} as const;
export type WatchWhat = keyof typeof watchWords;
type StepOf<W extends WatchWhat> = (typeof watchWords)[W]["steps"][number];
type OutcomeOf<W extends WatchWhat> = (typeof watchWords)[W]["outcomes"][number];

/**
 * One connect, open, send or terminal, timed at points its code already passes (each call only reads a clock and
 * notes a number; nothing waits, renders or reads a layout). `mark` notes a step as the time since the start, once
 * (its first mark stands); `add` one measured on its own; `finish` makes the record once, kept on a later turn.
 * Nothing it does can throw into the path it watches.
 */
export class SpeedWatch<W extends WatchWhat> {
  private readonly steps: SpeedStep[] = [];
  private readonly counts: SpeedCount[] = [];
  readonly started: number;
  private ended = false;

  constructor(
    readonly what: W,
    private readonly kind: string | null | undefined,
    private readonly now: () => number,
    private readonly keep: (record: SpeedRecord) => void,
    private readonly at: number = Date.now(),
  ) {
    let started = 0;
    quietly(() => {
      started = now();
    });
    this.started = started;
  }

  /** Whether the record is made. */
  get done(): boolean {
    return this.ended;
  }

  /** Whether `name` was noted. */
  has(name: StepOf<W>): boolean {
    return this.steps.some((step) => step.name === name);
  }

  /** `name` reached now: its time since the start (once; nothing after the record). */
  mark(name: StepOf<W>): void {
    quietly(() => {
      if (this.ended || this.has(name)) return;
      this.steps.push({ name, ms: wholeMs(this.now() - this.started) });
    });
  }

  /** `name` measured on its own (once). */
  add(name: StepOf<W>, ms: number): void {
    quietly(() => {
      if (this.ended || this.has(name)) return;
      this.steps.push({ name, ms: wholeMs(ms) });
    });
  }

  /** A count of the record (an open's items and foldable messages; the last one given stands). */
  count(name: OpenCountName, n: number): void {
    quietly(() => {
      if (this.ended) return;
      const at = this.counts.findIndex((count) => count.name === name);
      if (at >= 0) this.counts.splice(at, 1);
      this.counts.push({ name, n: wholeCount(n) });
    });
  }

  /**
   * The record made once with `outcome` (its end now, or `endedAt` on the same clock), and a Codex command's answer
   * `word` when given; kept later, off the path.
   */
  finish(outcome: OutcomeOf<W>, endedAt?: number, word?: CommandAnswerWord): void {
    quietly(() => {
      if (this.ended) return;
      this.ended = true;
      const total = wholeMs((endedAt ?? this.now()) - this.started);
      const record: SpeedRecord = {
        what: this.what,
        at: this.at,
        kind: watchKind(this.what, this.kind),
        steps: [...this.steps],
        shownMs: null,
        totalMs: total,
        outcome,
        ...(this.counts.length === 0 ? {} : { counts: [...this.counts] }),
        ...(word === undefined ? {} : { word }),
      };
      keepLater(this.keep, record);
    });
  }
}

/** At most this many steps or counts in a record from the window. */
const maxWatchParts = 8;

/** The kinds the window measures (open, send, terminal); main measures connect itself. */
export const windowWhats: readonly WatchWhat[] = ["open", "send", "terminal"];

/**
 * A record the window sent, rebuilt from its own fixed words only, or null: its kind one the window measures, each
 * step and count name and the outcome from that kind's lists, numbers whole and in range, the kind word through
 * speedKind (never its own spelling), its time a number. Anything else in it is dropped; nothing of it is a free text.
 */
export function speedRecordFrom(value: unknown, nowMs: number = Date.now()): SpeedRecord | null {
  if (typeof value !== "object" || value === null) return null;
  const raw = value as Record<string, unknown>;
  const what = raw.what;
  if (typeof what !== "string" || !(windowWhats as readonly string[]).includes(what)) return null;
  const words = watchWords[what as WatchWhat];
  const outcome = raw.outcome;
  if (typeof outcome !== "string" || !(words.outcomes as readonly string[]).includes(outcome)) return null;
  const number = (n: unknown): number | null => (typeof n === "number" && Number.isFinite(n) && n >= 0 && n < 1e10 ? n : null);
  const steps: SpeedStep[] = [];
  if (!Array.isArray(raw.steps) || raw.steps.length > maxWatchParts) return null;
  for (const step of raw.steps as unknown[]) {
    const item = typeof step === "object" && step !== null ? (step as Record<string, unknown>) : null;
    const name = item?.name;
    const ms = number(item?.ms);
    if (typeof name !== "string" || !(words.steps as readonly string[]).includes(name) || ms === null) return null;
    if (steps.some((kept) => kept.name === name)) return null;
    steps.push({ name, ms: wholeMs(ms) });
  }
  const counts: SpeedCount[] = [];
  if (raw.counts !== undefined) {
    if (!Array.isArray(raw.counts) || raw.counts.length > maxWatchParts) return null;
    for (const count of raw.counts as unknown[]) {
      const item = typeof count === "object" && count !== null ? (count as Record<string, unknown>) : null;
      const name = item?.name;
      const n = number(item?.n);
      if (typeof name !== "string" || !(words.counts as readonly string[]).includes(name) || n === null) return null;
      counts.push({ name: name as OpenCountName, n: wholeCount(n) });
    }
  }
  // A word only on a command's send, and only from its list.
  const word = raw.word;
  if (word !== undefined && (what !== "send" || outcome !== "command" || typeof word !== "string" || !(commandAnswerWords as readonly string[]).includes(word))) return null;
  const total = number(raw.totalMs);
  const at = typeof raw.at === "number" && Number.isFinite(raw.at) && raw.at > 0 && raw.at < 1e14 ? Math.round(raw.at) : null;
  if (total === null) return null;
  return {
    what: what as SpeedWhat,
    at: at === null ? nowMs : at,
    kind: speedKind(typeof raw.kind === "string" ? raw.kind : null),
    steps,
    shownMs: null,
    totalMs: wholeMs(total),
    outcome: outcome as SpeedRecord["outcome"],
    ...(counts.length === 0 ? {} : { counts }),
    ...(word === undefined ? {} : { word: word as CommandAnswerWord }),
  };
}

/** What Copy speed timings' header says: this build and this computer, as Report a Problem's details have them. */
export interface SpeedCopyHeader {
  readonly version: string;
  /** "signed release" or "development build" (the phone: "TestFlight or App Store" or "development build"). */
  readonly build: string;
  /** "macOS 26.1", "iOS 26.1". */
  readonly system: string;
  /** "Mac (Apple silicon)", "iPhone", "iPad". */
  readonly device: string;
}

/** A header value on one line, at most 64 characters. */
function headerValue(value: string): string {
  return Array.from(
    String(value)
      .replace(/[\p{Cc}\p{Zl}\p{Zp}]/gu, " ")
      .replace(/\s+/g, " ")
      .trim(),
  )
    .slice(0, 64)
    .join("");
}

/** The header line of Copy speed timings (the phone writes it the same). */
export function speedCopyHeaderLine(header: SpeedCopyHeader): string {
  return `Adari speed timings: version ${headerValue(header.version)}, ${headerValue(header.build)}, ${headerValue(header.system)}, ${headerValue(header.device)}`;
}

/**
 * Copy speed timings' text: the header and every kept record as its line, oldest first (newest last), across the
 * kinds by time; null with no record (nothing is copied then).
 */
export function speedCopyText(header: SpeedCopyHeader, records: readonly SpeedRecord[]): string | null {
  if (records.length === 0) return null;
  const ordered = records.map((record, index) => ({ record, index })).sort((a, b) => a.record.at - b.record.at || a.index - b.index);
  return [speedCopyHeaderLine(header), ...ordered.map(({ record }) => speedLine(record))].join("\n") + "\n";
}

/** Settings' Copy speed timings (beside Report a problem): its button, and what it says for a moment after a press. */
export const speedCopyTexts = {
  button: "Copy speed timings",
  copied: "Copied",
  none: "No timings yet",
} as const;
/** How long the row says Copied (or No timings yet). */
export const speedCopySaidMs = 2_000;
