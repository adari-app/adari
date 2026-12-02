// The page's timings (speed-record.ts SpeedWatch): a Chat opened, a text
// message sent from the message box, a Terminal shown. Each is timed at points
// its code already passes (a commit's layout effect that runs anyway, an update
// or a promise that settles anyway, the port's own calls): a clock read and a
// number noted, never a render, a layout read, a wait or a timer of its own.
// Each record goes to main (the bridge's speedRecord), which keeps only the
// fixed words and numbers it rebuilds (speedRecordFrom), logs its line and
// keeps the last 20 of each kind for Report a Problem and Copy speed timings.
//
// `speedTiming.on` turns them all off (a test's switch: the same steps run
// with and without them).

import { foldKind } from "./chat/bubble-fold";
import type { ChatTimeline } from "../shared/chat/model";
import type { PendingMessage } from "../shared/chat/pending";
import type { ChatUpdateEvent, CommandAnswerEvent, SendReceipt } from "../shared/ipc-contract";
import { commandReadMs } from "./chat/command-rows";
import { SpeedWatch, type CommandAnswerWord, type SendOutcome, type SpeedRecord } from "../shared/speed-record";

/** Whether the page times anything (tests turn it off to show the same steps run without it). */
export const speedTiming = { on: true };

/** The page's clock and where a record goes (main, through the bridge), or a test's. */
export interface SpeedPlace {
  readonly now: () => number;
  readonly keep: (record: SpeedRecord) => void;
}

/** The page's own: performance.now(), and main through the bridge (nothing when the bridge has no speedRecord). */
export const pagePlace: SpeedPlace = {
  now: () => performance.now(),
  keep: (record) => {
    const bridge = (globalThis as { window?: { herdrDesktop?: { speedRecord?: (record: SpeedRecord) => void } } }).window?.herdrDesktop;
    bridge?.speedRecord?.(record);
  },
};

/**
 * A timeline's items (every turn's items, not the rows drawn: grouped tool calls draw one row for many) and your own
 * messages the fold has to consider (those its text alone does not call short; one considered may stay unfolded).
 */
export function openCounts(timeline: ChatTimeline): { readonly items: number; readonly foldable: number } {
  let items = 0;
  let foldable = 0;
  for (const turn of timeline.turns) {
    items += turn.items.length;
    for (const item of turn.items) if (item.type === "user" && foldKind(item.value.text) !== "never") foldable += 1;
  }
  return { items, foldable };
}

interface OpenEntry {
  readonly follow: number;
  readonly watch: SpeedWatch<"open">;
  /** The update last looked at (each commit's effect passes the one it drew). */
  seen: ChatUpdateEvent | null;
  /** The timeline last drawn with rows (its counts, for a kept-only open too). */
  shown: ChatTimeline | null;
  /** The fold batches' own time over the open's commits, and how many elements they read. */
  foldMs: number;
  foldReads: number;
}

/**
 * Each Chat's open, from its follow (ChatView's mount) to its live transcript complete on screen. Its steps are taken
 * in the commit that drew them (ChatView's layout effect, which runs anyway): `kept`, the launch cache's rows drawn;
 * `live`, the live transcript's first rows drawn; `timeline`, the first live timeline with the newest rows at hand
 * drawn; `fold`, the fold's measuring batches' own time over the open's commits, the kept one included (absent when
 * none read anything; it is not the Chat's first layout, which earlier effects may already have taken). Its counts,
 * for a live or kept-only open: the timeline's items and your messages the fold has to consider, counted on a later
 * turn.
 */
export class OpenTimes {
  private readonly open = new Map<string, OpenEntry>();

  constructor(private readonly place: SpeedPlace = pagePlace) {}

  /** A Chat of the pane came on screen (its follow); `kind` the pane's agent. */
  begin(key: string, follow: number, kind: string | null | undefined): void {
    if (!speedTiming.on) return;
    this.open.get(key)?.watch.finish("left");
    this.open.set(key, { follow, watch: new SpeedWatch("open", kind, this.place.now, this.place.keep), seen: null, shown: null, foldMs: 0, foldReads: 0 });
  }

  /** Whether the pane's open is still timed (its commits worth a look). */
  waiting(key: string): boolean {
    return this.open.has(key);
  }

  /**
   * A commit of the pane's Chat drew `event` (its update now), its fold measuring having read `reads` elements in
   * `foldMs`. Each step once; the open ends once the live timeline is complete, or the transcript is unavailable.
   */
  drawn(key: string, event: ChatUpdateEvent | null, reads: number, foldMs: number): void {
    const entry = this.open.get(key);
    if (entry === undefined) return;
    // Every commit of the open: its fold batch counts, whatever it drew.
    if (reads > 0) {
      entry.foldMs += foldMs;
      entry.foldReads += reads;
    }
    if (event === null || event === entry.seen) return;
    entry.seen = event;
    const { watch } = entry;
    const status = event.state.status;
    if (status === "unavailable") {
      this.end(key, entry, "noTranscript");
      return;
    }
    if (status !== "live") return;
    const hasRows = event.timeline.turns.length > 0;
    if (hasRows) entry.shown = event.timeline;
    if (event.catchingUp === true) {
      if (hasRows) watch.mark("kept");
      return;
    }
    watch.mark("live");
    if (event.caughtUp === true && !event.timeline.newerWaiting) {
      watch.mark("timeline");
      this.end(key, entry, "live", event.timeline);
    }
  }

  /**
   * The Chat left the screen (its unfollow): kept rows only when no live delivery came at all, else left (a live
   * handover that did not complete, or nothing drawn).
   */
  left(key: string, follow: number): void {
    const entry = this.open.get(key);
    if (entry === undefined || entry.follow !== follow) return;
    const keptOnly = entry.watch.has("kept") && !entry.watch.has("live");
    this.end(key, entry, keptOnly ? "keptOnly" : "left", keptOnly ? entry.shown : null);
  }

  /** The open ends now: its fold time noted when any batch read anything; `counted`'s counts after this commit. */
  private end(key: string, entry: OpenEntry, outcome: "live" | "noTranscript" | "keptOnly" | "left", counted: ChatTimeline | null = null): void {
    this.open.delete(key);
    const { watch } = entry;
    if (entry.foldReads > 0) watch.add("fold", entry.foldMs);
    if (counted === null) {
      watch.finish(outcome);
      return;
    }
    const end = this.place.now();
    // Counted after this commit, off its path; the record's end is this commit's.
    setTimeout(() => {
      const counts = openCounts(counted);
      watch.count("items", counts.items);
      watch.count("foldable", counts.foldable);
      watch.finish(outcome, end);
    }, 0);
  }
}

export const openTimes = new OpenTimes();

interface SendEntry {
  readonly watch: SpeedWatch<"send">;
  readonly key: string;
  readonly shell: boolean;
  /** It showed Queued (drawn as sent or sending while the agent worked). */
  queued: boolean;
}

/** At most this many sends timed at once (the oldest ends "notSeen"). */
const sendsTimed = 20;

/**
 * Each text message from the message box, from its Send to the transcript's message settling its bubble: `bubble`,
 * its bubble drawn (the Chat's commit that has it); `write`, Herdr took the write (the Send's own answer); `settle`,
 * the transcript settled it (pending.ts, as its bubble goes). A message carrying pictures or files is not timed here
 * (a picture message keeps its own record). A slash command, which makes its own row and no bubble, is timed to its
 * write (`command`).
 */
export class SendTimes {
  private readonly sends = new Map<string, SendEntry>();

  constructor(private readonly place: SpeedPlace = pagePlace) {}

  /** A timer for a Send that is about to begin (null when off): handed to `track` with the bubble's id. */
  start(kind: string | null | undefined): SpeedWatch<"send"> | null {
    return speedTiming.on ? new SpeedWatch("send", kind, this.place.now, this.place.keep) : null;
  }

  /** The bubble `id` of the pane `key` is the one `watch` times. */
  track(watch: SpeedWatch<"send"> | null, id: string, key: string, shell: boolean): void {
    if (watch === null) return;
    this.sends.set(id, { watch, key, shell, queued: false });
    for (const [oldest, entry] of this.sends) {
      if (this.sends.size <= sendsTimed) break;
      this.sends.delete(oldest);
      entry.watch.finish("notSeen");
    }
  }

  /** Whether any send is timed (a commit worth a look). */
  get busy(): boolean {
    return this.sends.size > 0;
  }

  /** Herdr took bubble `id`'s write. */
  wrote(id: string): void {
    this.sends.get(id)?.watch.mark("write");
  }

  /** Bubble `id`'s Send failed. */
  failed(id: string): void {
    const entry = this.sends.get(id);
    if (entry === undefined) return;
    this.sends.delete(id);
    entry.watch.finish("failed");
  }

  /** A commit of the pane's Chat drew `pending` while the agent was `working` or not. */
  drawn(key: string, pending: readonly PendingMessage[], working: boolean): void {
    for (const message of pending) {
      const entry = this.sends.get(message.id);
      if (entry === undefined || entry.key !== key) continue;
      entry.watch.mark("bubble");
      if (working && !entry.shell && (message.state === "sending" || message.state === "sent")) entry.queued = true;
    }
  }

  /**
   * The bubbles changed (pending.ts's listeners): each timed one gone settled (`settled(id)`), taken back by you
   * (`takenBack(id)`: Esc's take-back, Put back), or retired by the app (its pane closed, its agent or session
   * replaced: left); one that says it could not be confirmed, Not sent, still in the box or sent to the terminal with
   * no transcript is not seen within the bound. Showing another pane changes no bubble, so it ends nothing.
   */
  changed(items: (id: string) => PendingMessage | undefined, settled: (id: string) => boolean, takenBack: (id: string) => boolean = () => false): void {
    for (const [id, entry] of this.sends) {
      const item = items(id);
      if (item !== undefined) {
        if (item.state === "unconfirmed" || item.state === "notSent" || item.state === "inBox" || item.state === "terminalOnly") {
          this.sends.delete(id);
          entry.watch.finish("notSeen");
        }
        continue;
      }
      this.sends.delete(id);
      if (!settled(id)) {
        entry.watch.finish(takenBack(id) ? "takenBack" : "left");
        continue;
      }
      entry.watch.mark("settle");
      const outcome: SendOutcome = entry.shell ? "shellLine" : entry.queued ? "queuedSettled" : "settled";
      entry.watch.finish(outcome);
    }
  }

  /**
   * A slash command's Send, timed to its write (its own row, no bubble); `sent` its own promise, handed back. With
   * `word` (a Codex command's), the record waits for its answer read's word (shown, or why none showed) and keeps it
   * after the outcome; its steps and total still end at the write. Nothing waits on the record. A refused Send hands
   * `word` no receipt, so its listener lets go at once (timed or not).
   */
  command<T>(kind: string | null | undefined, sent: () => Promise<T>, word?: (receipt: T | undefined) => Promise<CommandAnswerWord | null>): Promise<T> {
    const watch = this.start(kind);
    const answer = sent();
    if (watch !== null) {
      answer.then(
        (receipt) => {
          watch.mark("write");
          if (word === undefined) {
            watch.finish("command");
            return;
          }
          const wrote = this.place.now();
          word(receipt).then(
            (found) => watch.finish("command", wrote, found ?? undefined),
            () => watch.finish("command", wrote),
          );
        },
        () => {
          watch.finish("failed");
          void word?.(undefined).catch(() => undefined);
        },
      );
    } else if (word !== undefined) {
      // Not timed: the listener a caller made for the word still ends.
      answer.then(
        (receipt) => void word(receipt).catch(() => undefined),
        () => void word(undefined).catch(() => undefined),
      );
    }
    return answer;
  }
}

export const sendTimes = new SendTimes();

/** How main tells the page a command's answer (the bridge's onCommandAnswer). */
type CommandAnswerListen = (listener: (event: CommandAnswerEvent) => void) => () => void;

/**
 * The word a Codex command's timing keeps (SendTimes.command), listened for from the moment its Send begins (main may
 * tell the answer before the receipt): "shown" for an answer with rows, main's word for one that is none, "untold"
 * when nothing came for the receipt's answer id within `bound` of the receipt, null for a receipt with no answer id.
 * It stops listening as it answers; nothing else waits on it.
 */
export function commandAnswerWord(listen: CommandAnswerListen | undefined, hostId: string, paneId: string, bound: number = commandReadMs): (receipt: SendReceipt | void) => Promise<CommandAnswerWord | null> {
  const told = new Map<string, CommandAnswerWord | null>();
  let waiting: { readonly id: string; readonly done: (word: CommandAnswerWord | null) => void } | null = null;
  const wordOf = (event: CommandAnswerEvent): CommandAnswerWord | null =>
    event.answer.kind !== "none" && event.answer.text !== "" ? "shown" : event.word ?? null;
  const detach =
    listen?.((event) => {
      if (event.hostId !== hostId || event.paneId !== paneId) return;
      if (waiting?.id === event.answerId) waiting.done(wordOf(event));
      else if (told.size < 4) told.set(event.answerId, wordOf(event));
    }) ?? (() => undefined);
  return (receipt) => {
    const id = receipt?.commandAnswerId;
    if (id === undefined || listen === undefined) {
      detach();
      return Promise.resolve(null);
    }
    if (told.has(id)) {
      detach();
      return Promise.resolve(told.get(id)!);
    }
    return new Promise((resolve) => {
      const timer = setTimeout(() => waiting?.done("untold"), bound);
      waiting = {
        id,
        done: (word) => {
          clearTimeout(timer);
          waiting = null;
          detach();
          resolve(word);
        },
      };
    });
  };
}

/**
 * A Terminal shown, from its port's making (the view came on screen) to its first bytes drawn: `engine`, until its
 * attach was asked (the engine and the first layout up, which give its size); `attach`, the attach's own time;
 * `frame`, until the engine took its first bytes (it draws them in its next frame). Outcome: drawn, failed (the
 * attach refused, or the pane ended first), left (the view went before either).
 */
export class TerminalTimes {
  private readonly watch: SpeedWatch<"terminal"> | null;
  private asked: number | null = null;

  constructor(kind: string | null | undefined, private readonly place: SpeedPlace = pagePlace) {
    this.watch = speedTiming.on ? new SpeedWatch("terminal", kind, place.now, place.keep) : null;
  }

  /** The attach was asked. */
  opening(): void {
    if (this.watch === null || this.asked !== null) return;
    this.watch.mark("engine");
    this.asked = this.place.now();
  }

  /** The attach answered. */
  opened(): void {
    if (this.watch === null || this.asked === null) return;
    this.watch.add("attach", this.place.now() - this.asked);
  }

  /** The engine took bytes: the first time, the record. */
  parsed(): void {
    if (this.watch === null || this.watch.done) return;
    this.watch.mark("frame");
    this.watch.finish("drawn");
  }

  failed(): void {
    this.watch?.finish("failed");
  }

  left(): void {
    this.watch?.finish("left");
  }
}
