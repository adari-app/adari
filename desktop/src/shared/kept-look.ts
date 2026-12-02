// The look for a kept picture message's own record (drafts.json `unproved`, pending.ts `restore`). After a page
// reload or an app start a kept message comes back as its bubble, and it settles only by its own message placed after
// its baseline item (where its session's transcript stood when it went). Chat reads only the transcript's tail: once
// the session grew past it (a long turn, a compaction and hours more), neither that item nor the message is in what
// Chat has read, and nothing could ever settle the bubble. Before such a bubble shows at the bottom (the transcript
// holds a turn begun after it went, or a message of its text), the page asks main to look in the session's file
// (HerdrKit ClaudeKeptLook is the twin, the same answers for the same lines).
//
// What is read, in which order and how far: the session's transcript file, backward from its end, whole lines only (a
// line still being written at the end is left out), newest first, in reads of at most `keptLookChunkBytes`, one pass
// for every kept message of the pane asked together. For each message the look counts the lines of Claude Code's, in
// its session (the line's own `sessionId`), that show it delivered: your prompt line holding exactly its text, a
// `queue-operation` `remove` line with `"reason":"absorbed_mid_turn"` holding exactly it, or an `attachment` line of
// type `queued_command` whose prompt is exactly it (claude-queue-record.ts `queuedAs`: each picture's path may be
// Claude Code's `[Image #N]` chip). Its counting stops at the first of:
// - its baseline item's own line (the line whose `uuid` is the item id's part before its first "/", or that holds a
//   content block of that id): everything after it was read;
// - a line timed more than the clock's slack (pending.ts `clockSlackSeconds`) before the message went: the file holds
//   only older lines before it.
// The pass ends when every count stopped, at `keptLookBytes` read in all, at `keptLookMs` since it began (each read
// raced against it), at the file's start, or on a read that fails (no file: nothing counted). The page gives each
// delivery counted to one message only, the oldest first (pending.ts `lookAnswered`): one with none left is not found.
// Nothing is written anywhere, no key goes, nothing is sent.

import type { TranscriptFileReader } from "./chat/feed";
import type { TranscriptSessionRef } from "./chat/locator";
import { clockSlackSeconds } from "./chat/pending";
import { queuedAs, recordShows } from "./claude-queue-record";

/** The most the look reads of the file, from its end (four times Chat's first window). */
export const keptLookBytes = 16 * 1_024 * 1_024;
/** The most the look takes, from its first read to its answer. */
export const keptLookMs = 15_000;
/** One read of the look, at most. */
export const keptLookChunkBytes = 1_024 * 1_024;

/** What the look is for: a kept message as main keeps it. */
export interface KeptLookQuery {
  /** The message as it went (its pictures by their paths). */
  readonly text: string;
  /** Claude Code's session id it went to (a line's own `sessionId`). */
  readonly session: string;
  /** When its Return went, on this Mac's clock (ms since 1970). */
  readonly sentAt: number;
  /** Its baseline item's id (drafts.json `history.anchor`); null: none known (only the time and the bounds stop it). */
  readonly anchor: string | null;
}

/** How a line shows a message delivered: your prompt line, a mid-turn absorb line, or its queued_command line. */
export type KeptDelivery = "prompt" | "absorbed" | "queued";

const isRecord = (value: unknown): value is Record<string, unknown> => typeof value === "object" && value !== null && !Array.isArray(value);

/** A queued_command attachment line's prompt: a string, or its text parts joined by newlines; null for anything else. */
function queuedPrompt(line: Record<string, unknown>): string | null {
  if (line.type !== "attachment" || !isRecord(line.attachment) || line.attachment.type !== "queued_command") return null;
  const prompt = line.attachment.prompt;
  if (typeof prompt === "string") return prompt;
  if (!Array.isArray(prompt)) return null;
  const texts = prompt.filter(isRecord).filter((part) => part.type === "text" && typeof part.text === "string").map((part) => part.text as string);
  return texts.length === 0 ? null : texts.join("\n");
}

/** `line` is the baseline item `anchor`'s own line: its uuid, or a content block of that id (a tool call's). */
function isAnchorLine(line: Record<string, unknown>, anchor: string): boolean {
  const lineID = anchor.split("/")[0] ?? anchor;
  if (line.uuid === lineID) return true;
  const content = isRecord(line.message) ? line.message.content : undefined;
  return Array.isArray(content) && content.some((part) => isRecord(part) && part.id === anchor);
}

/**
 * What one transcript line tells the look for `query` (read newest first): how it shows the message delivered
 * (`KeptDelivery`), `stop` (its baseline item's line, or a line timed more than the slack before the send), or null.
 */
export function keptLineVerdict(line: string, query: KeptLookQuery): KeptDelivery | "stop" | null {
  let parsed: unknown;
  try {
    parsed = JSON.parse(line);
  } catch {
    return null;
  }
  if (!isRecord(parsed)) return null;
  if (query.anchor !== null && isAnchorLine(parsed, query.anchor)) return "stop";
  const time = typeof parsed.timestamp === "string" ? Date.parse(parsed.timestamp) : Number.NaN;
  if (Number.isFinite(time) && time < query.sentAt - clockSlackSeconds * 1_000) return "stop";
  if (parsed.sessionId !== query.session) return null;
  if (recordShows([line], query.text, query.session) === "taken") return parsed.type === "user" ? "prompt" : "absorbed";
  const prompt = queuedPrompt(parsed);
  return prompt !== null && queuedAs(prompt, [query.text]) ? "queued" : null;
}

const late = Symbol("late");

/**
 * The look (see the header) for `queries` (kept messages of one session) in session `ref`'s transcript on `reader`,
 * one pass for all of them: for each, how many deliveries of its text the lines after its own stop hold. One delivery
 * may be written as an absorb line and its queued_command line (or as your prompt line), so a count is the most of any
 * one kind, never their sum (claude-queue-record.ts `queueAccount`'s rule). 0: none, or the file could not be read.
 * `now`: the clock its time bound goes by; `bytes`, `ms`, `chunk`: its bounds (tests: smaller ones).
 */
export async function lookForKept(
  reader: TranscriptFileReader<TranscriptSessionRef>,
  ref: TranscriptSessionRef,
  queries: readonly KeptLookQuery[],
  now: () => number = Date.now,
  bytes = keptLookBytes,
  ms = keptLookMs,
  chunk = keptLookChunkBytes,
): Promise<number[]> {
  const found = queries.map(() => ({ prompt: 0, absorbed: 0, queued: 0 }));
  const counts = (): number[] => found.map((kinds) => Math.max(kinds.prompt, kinds.absorbed, kinds.queued));
  const open = queries.map((query) => query.text.trim() !== "" && query.session !== "");
  if (!open.some(Boolean)) return counts();
  const deadline = now() + ms;
  let timer: ReturnType<typeof setTimeout> | undefined;
  const within = <T>(work: Promise<T>): Promise<T | typeof late> => {
    const left = deadline - now();
    if (left <= 0) return Promise.resolve(late);
    return Promise.race([work, new Promise<typeof late>((resolve) => (timer = setTimeout(() => resolve(late), left)))]).finally(() => clearTimeout(timer));
  };
  try {
    const path = await within(reader.locate(ref));
    if (path === late || path === null) return counts();
    const size = await within(reader.size(path));
    if (size === late) return counts();
    const decoder = new TextDecoder();
    let end = size;
    let read = 0;
    /** The start of a line cut by the last read's start (it ends at a line's end, its newline off). */
    let carry = new Uint8Array(0);
    /** The file's last newline not met yet: what comes after it is a line still being written, left out. */
    let unfinished = true;
    while (end > 0 && read < bytes && open.some(Boolean)) {
      const start = Math.max(0, end - Math.min(chunk, bytes - read));
      const got = await within(reader.read(path, start, end - start));
      if (got === late || got.length !== end - start) return counts();
      read += got.length;
      end = start;
      let joined = new Uint8Array(got.length + carry.length);
      joined.set(got, 0);
      joined.set(carry, got.length);
      carry = new Uint8Array(0);
      if (unfinished) {
        const last = joined.lastIndexOf(10);
        if (last < 0) continue;
        joined = joined.slice(0, last);
        unfinished = false;
      }
      // Before the first newline: a line cut by this read's start (unless the file starts here), read with the next.
      const cut = start > 0 ? joined.indexOf(10) : -1;
      if (start > 0 && cut < 0) {
        carry = joined;
        continue;
      }
      if (start > 0) carry = joined.slice(0, cut);
      const lines = decoder.decode(joined.slice(start > 0 ? cut + 1 : 0)).split("\n");
      for (let index = lines.length - 1; index >= 0 && open.some(Boolean); index -= 1) {
        const line = lines[index]!;
        if (line.trim() === "") continue;
        queries.forEach((query, at) => {
          if (!open[at]) return;
          const verdict = keptLineVerdict(line, query);
          if (verdict === "stop") open[at] = false;
          else if (verdict !== null) found[at]![verdict] += 1;
        });
      }
      if (now() >= deadline) return counts();
    }
    return counts();
  } catch {
    return counts();
  }
}
