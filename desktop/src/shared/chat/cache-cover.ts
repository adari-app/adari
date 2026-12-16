// The launch cache on show while a cold first load reads its history back. The window shows the cache and nothing
// else until it hands over to the live read, whole; never a timeline of cached and live rows together. It hands
// over once the live read holds the cache's oldest row (proved by its words and time, not by its id alone); or,
// when the live read holds none of the cache's rows (a long run since the cache, or another file), once the load's
// first read and its read back hold as many rows as the cache (rows the follow brought after that first read never
// count, nor a subagent's, which the cache never keeps); or once the read back stops (its byte bound, the file's
// start, a failure).

import type { ChatItem, ChatTimeline, ChatToolDetail } from "./model";

/** The most UTF-8 bytes the launch cache keeps of one text: a longer one is saved cut back to its first bytes. */
export const savedTextBytes = 64 * 1_024;
/** The most UTF-8 bytes the launch cache keeps of a one-line tool result summary. */
export const cachedResultSummaryBytes = 120;

const utf8Encoder = new TextEncoder();
const utf8Decoder = new TextDecoder();

function stripControlChars(text: string): string {
  let out = "";
  let spacePending = false;
  for (let i = 0; i < text.length; i += 1) {
    const code = text.charCodeAt(i);
    if (code < 0x20 || code === 0x7f) {
      if (out.length > 0) spacePending = true;
    } else {
      if (spacePending) {
        out += " ";
        spacePending = false;
      }
      out += text[i]!;
    }
  }
  return out.trim();
}

/**
 * Projects a tool row's right-hand summary into a safe, redacted, single-line string bounded to
 * `cachedResultSummaryBytes` UTF-8 bytes (cut at a whole character boundary), or null when empty.
 */
export function safeCachedResultSummary(summary: string | null, redact: (text: string) => string = (text) => text): string | null {
  if (summary === null) return null;
  const firstLine = summary.split(/[\r\n]/, 1)[0] ?? "";
  const cleaned = stripControlChars(firstLine);
  if (cleaned.length === 0) return null;
  const redacted = stripControlChars(redact(cleaned));
  if (redacted.length === 0) return null;
  const encoded = utf8Encoder.encode(redacted);
  if (encoded.length <= cachedResultSummaryBytes) return redacted;
  let end = cachedResultSummaryBytes;
  while (end > 0 && (encoded[end]! & 0xc0) === 0x80) end -= 1;
  const cut = utf8Decoder.decode(encoded.subarray(0, end)).trimEnd();
  return cut.length > 0 ? cut : null;
}

/**
 * Projects a tool detail for the launch cache: preserves only numeric diff added/removed line counts
 * (no files, hunks, args, commands, or outputs). All other detail kinds become `{ type: "none" }`.
 */
export function safeCachedToolDetail(detail: ChatToolDetail): ChatToolDetail {
  if (detail.type !== "diff") return { type: "none" };
  const added = Number.isFinite(detail.diff.added) && detail.diff.added >= 0 ? Math.trunc(detail.diff.added) : 0;
  const removed = Number.isFinite(detail.diff.removed) && detail.diff.removed >= 0 ? Math.trunc(detail.diff.removed) : 0;
  return {
    type: "diff",
    diff: {
      files: [],
      added,
      removed,
      lines: [],
      moreLines: 0,
    },
  };
}

/** The launch cache on show: its row count, and its rows oldest first (none: a count alone, nothing to prove by). */
export interface CachedRows {
  readonly items: number;
  readonly rows: readonly ChatItem[];
}

/** The rows of a launch cache's `timeline`, or a count alone. */
export function cachedRows(timeline: ChatTimeline | number): CachedRows {
  if (typeof timeline === "number") return { items: Math.max(0, timeline), rows: [] };
  const rows = timeline.turns.flatMap((turn) => turn.items);
  return { items: rows.length, rows };
}

/** What a row shows in words (the launch cache keeps these; a tool row its name only). */
function shownWords(item: ChatItem): string | null {
  switch (item.type) {
    case "user":
      return item.value.text;
    case "agentText":
    case "progress":
      return item.value.markdown;
    case "notice":
      return item.value.kind;
    case "toolCall":
      return item.value.toolName;
    case "agents":
    case "agentMessage":
    case "thinking":
      return null;
  }
}

const utf8Bytes = (text: string): number => new TextEncoder().encode(text).length;

/**
 * `live` is the row the cache saved as `saved`: the same id and kind, the same words (the saved ones may be the
 * live ones cut at savedTextBytes), and the same time where both carry one. A file that reuses an id with other
 * words, or at another time, is not the same row.
 */
export function sameRow(saved: ChatItem, live: ChatItem): boolean {
  if (saved.value.id !== live.value.id || saved.type !== live.type) return false;
  const savedTime = saved.value.time;
  const liveTime = live.value.time;
  if (savedTime !== null && liveTime !== null && savedTime !== liveTime) return false;
  const savedWords = shownWords(saved);
  const liveWords = shownWords(live);
  if (savedWords === null || liveWords === null) return false;
  if (savedWords === liveWords) return true;
  // Cut at the cap: the saved words are the live ones' first bytes, a character's bytes short at most.
  return liveWords.startsWith(savedWords) && utf8Bytes(savedWords) > savedTextBytes - 4;
}

/**
 * Whether the launch cache keeps a row like `item` (launch-cache.ts, displayItem): never a subagent's (the row of
 * the subagents a turn started, an Agent call, a subagent's report or another session's message).
 */
export function cacheKeeps(item: ChatItem): boolean {
  if (item.type === "toolCall" && item.value.subagent !== undefined) return false;
  return shownWords(item) !== null;
}

/**
 * How many rows the cache still stands for over `live` (0: it hands over, as far as the rows tell):
 * - none once `live` holds the cache's oldest row (sameRow);
 * - while `live` holds others of the cache's rows: the cache's rows before the oldest one it holds (rows the cache
 *   never saved, as a subagent's, neither count nor block);
 * - while it holds none of them (a long run since the cache, another file, or a count alone): as many as the cache
 *   has more than `live`'s rows that count. `loadRows`, the feed's (ChatFeedUpdate.loadRows): the rows the cache
 *   keeps from lines before where the load's first read ended, that read's own and those its read back brought,
 *   never those the follow brought after it, so new rows alone never stand for the cache's history. Null (a
 *   timeline no feed's load made): every row of `live` the cache keeps (cacheKeeps) counts.
 */
export function cachedRowsMissing(cache: CachedRows, live: ChatTimeline, loadRows: number | null = null): number {
  if (cache.items <= 0) return 0;
  const liveRows = live.turns.flatMap((turn) => turn.items);
  const byId = new Map<string, ChatItem>();
  for (const row of liveRows) byId.set(row.value.id, row);
  const held = (saved: ChatItem): boolean => {
    const row = byId.get(saved.value.id);
    return row !== undefined && sameRow(saved, row);
  };
  const first = cache.rows.findIndex(held);
  if (first >= 0) return first;
  const counted = loadRows ?? liveRows.filter(cacheKeeps).length;
  return Math.max(0, cache.items - counted);
}

/**
 * The launch cache stays on show, alone, over `live` while the cache still stands for rows
 * `live` lacks (cachedRowsMissing: until it holds the cache's oldest row; when it holds none of the cache's rows,
 * until the load's first read and its read back hold as many, `loadRows` the feed's update gives, the rule its own
 * read back follows) and its earlier history is still read back; a read back that stopped (its byte bound, the
 * file's start, a failure, the cap) hands over to the live read, whole. New rows the follow brings never make up for
 * cached ones. A count alone counts every row. The service's hold and the feed's larger frames (feed.ts,
 * `LargerFrames`) both read it.
 */
export function holdsCache(cached: number | CachedRows, live: ChatTimeline, loadRows: number | null = null): boolean {
  return cachedRowsMissing(typeof cached === "number" ? cachedRows(cached) : cached, live, loadRows) > 0 && live.earlier === "loading";
}
