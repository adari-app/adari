// Claude Code's own record of its queue, read to prove a take-back. Claude Code 2.1.322 writes each change to its
// queue into the session transcript as one line, `{"type":"queue-operation","operation":...,"sessionId","timestamp",...}`
// (claude-parser.ts already reads this line type for task notices):
//
// - `enqueue` with `content`: a message queued while Claude works.
// - `popAll` with `content`: the queue pulled back into Claude's input row to edit (Up). Nothing delivered.
// - `remove` with `"reason":"absorbed_mid_turn"` and `content`: Claude took a queued message mid-turn (delivered).
// - `dequeue` (no content): the queue taken at the turn's end, as the next prompt (delivered).
//
// A take-back takes the record's end before any read or key, and after Up reads only the whole lines written past
// it (by position in the file, never by clock). Proof is per text. In Claude Code 2.1.322, two queued messages and
// one Up give two popAll lines, one per message, in queue order, with the same timestamp, each holding only its own
// text, about 0.14 s after the key; a single popAll line holding the texts joined is still read when it is exactly
// the texts. A popAll line proves its own text pulled; a delivery line holding exactly a text proves that
// text delivered; a bare `dequeue` proves nothing about any text; anything else proves nothing.

import { isTaskNotificationEnvelope } from "./chat/claude-parser";
import { isTranscriptIdentityReading, type TranscriptFileReader } from "./chat/feed";
import type { BlobRange } from "./chat/blobs";
import type { TranscriptSessionRef } from "./chat/locator";
import { imagePaths, showsExactly } from "./claude-screen";

/** One line of Claude Code's queue record that a take-back reads; anything else is null. */
export type QueueEvent =
  /** The queue pulled into the input row (`content` its text; null: none written). */
  | { readonly kind: "popAll"; readonly content: string | null }
  /** A queued message Claude took mid-turn (`content` its text; null: none written). */
  | { readonly kind: "absorbed"; readonly content: string | null }
  /** The queue taken at the turn's end (as the next prompt). */
  | { readonly kind: "dequeue" }
  /** A message Claude got as your prompt (its text parts, joined by newlines). */
  | { readonly kind: "user"; readonly text: string };

const isRecord = (value: unknown): value is Record<string, unknown> => typeof value === "object" && value !== null && !Array.isArray(value);

/** A user line's own text: a string, or its text parts joined by newlines; null for a tool result or a meta line. */
function userText(line: Record<string, unknown>): string | null {
  if (line.isMeta === true || line.toolUseResult !== undefined) return null;
  const message = line.message;
  if (!isRecord(message)) return null;
  const content = message.content;
  if (typeof content === "string") return content;
  if (!Array.isArray(content)) return null;
  const texts = content.filter(isRecord).filter((part) => part.type === "text" && typeof part.text === "string").map((part) => part.text as string);
  if (content.some((part) => isRecord(part) && part.type === "tool_result")) return null;
  return texts.length === 0 ? null : texts.join("\n");
}

/** One parsed JSON object as a take-back reads it (null: a line it does not read). */
function queueEventFromObject(parsed: Record<string, unknown>): QueueEvent | null {
  if (parsed.type === "user") {
    const text = userText(parsed);
    return text === null ? null : { kind: "user", text };
  }
  if (parsed.type !== "queue-operation") return null;
  const content = typeof parsed.content === "string" ? parsed.content : null;
  switch (parsed.operation) {
    case "popAll":
      if (parsed.isSidechain === true || (content !== null && isTaskNotificationEnvelope(content))) return null;
      // An unknown payload must not grant the screen-only proof reserved for a missing or null value.
      if (content === null && parsed.content != null) return { kind: "popAll", content: "" };
      return { kind: "popAll", content };
    case "remove":
      return parsed.reason === "absorbed_mid_turn" ? { kind: "absorbed", content } : null;
    case "dequeue":
      return { kind: "dequeue" };
    default:
      return null;
  }
}

/** One transcript line as a take-back reads it (null: a line it does not read, or not JSON). */
export function queueEventOf(line: string): QueueEvent | null {
  let parsed: unknown;
  try {
    parsed = JSON.parse(line);
  } catch {
    return null;
  }
  return isRecord(parsed) ? queueEventFromObject(parsed) : null;
}

/**
 * The queue's `content` is exactly `texts` (yours, oldest first) joined by newlines. A message with pictures may
 * show each image path as Claude Code's `[Image #N]` chip instead (word for word otherwise, `showsExactly` with no
 * wrap). Plain text may differ at its edges or in line endings.
 */
export function queuedAs(content: string, texts: readonly string[]): boolean {
  if (texts.length === 0) return false;
  const joined = texts.join("\n");
  if (content === joined) return true;
  if (texts.some((text) => imagePaths(text).length > 0)) return showsExactly(content, texts, null);
  return normalizeQueueText(content) === normalizeQueueText(joined);
}

const normalizeQueueText = (text: string): string => text.replace(/\r\n?/g, "\n").trim();

/**
 * What the record proves of each of your asked texts after Up, text
 * by text, never for the whole set. `pulled`: the indices into `asked` (a run, oldest first) whose popAll line is
 * written past the baseline, so they sit in Claude's input row, never delivered; `reachesNewest`: that run ends at
 * your newest asked text (a pull takes the whole queue, so only then can it be all of it). `delivered`: the indices
 * proved delivered, each by a line holding exactly its text (taken mid-turn, or your prompt). `other`: a popAll line
 * that is not your texts in order. A content-less pull needs separate proof from the screen.
 */
export interface QueueAccount {
  readonly pulled: readonly number[];
  readonly reachesNewest: boolean;
  readonly delivered: readonly number[];
  readonly other: boolean;
  readonly opaquePopAll: boolean;
}

/** Nothing proved yet. */
export const noAccount: QueueAccount = { pulled: [], reachesNewest: false, delivered: [], other: false, opaquePopAll: false };

const range = (from: number, count: number): number[] => Array.from({ length: count }, (_, index) => from + index);

/**
 * The asked indices the popAll lines `pulls` (their contents, in file order) prove pulled, or null when they are not
 * your texts in order. Claude Code 2.1.322 writes one popAll line per message, in queue order, each holding only its
 * own text: `pulls` is then a run of `asked`, one line per text, perhaps not all written yet. A single joined line
 * (the texts joined by newlines) is kept only when it is exactly them.
 * A run that reaches your newest text comes first (two copies of the same words: the newer are the queue's).
 */
function pulledBy(pulls: readonly string[], asked: readonly string[]): number[] | null {
  const count = pulls.length;
  const runAt = (at: number): boolean => at >= 0 && at + count <= asked.length && pulls.every((content, index) => queuedAs(content, [asked[at + index]!]));
  if (count > 0 && runAt(asked.length - count)) return range(asked.length - count, count);
  for (let at = 0; at + count <= asked.length; at += 1) if (count > 0 && runAt(at)) return range(at, count);
  if (count !== 1) return null;
  for (let at = 0; at < asked.length - 1; at += 1) if (queuedAs(pulls[0]!, asked.slice(at))) return range(at, asked.length - at);
  return null;
}

/**
 * What `lines` (whole lines written after the baseline, in file order) prove of `asked` (your queued texts, oldest
 * first), text by text. The popAll lines are matched first, as a run of your texts (`pulledBy`); then each delivery
 * line holding exactly one of your texts not yet proved (or several of them in order, joined, as one prompt) proves
 * those delivered, the oldest first. A popAll for a text wins over a delivery of the same words (a prompt line of the
 * same words written late, or another copy taken mid-turn, never stands for this queue). A bare `dequeue` has no
 * content and proves nothing about any text; another text Claude took (Terminal's queued line) says nothing either.
 *
 * One delivery may be written twice, as its `remove`
 * absorbed_mid_turn line and as your ordinary user line. The two kinds are counted apart (`deliveredBy`, each over
 * the texts not pulled), and each asked text is proved delivered as many times as the larger of the two counts for
 * its words, never their sum: with ["repeat", "repeat"], one remove and one user line of `repeat` prove one copy.
 */
export function queueAccount(lines: readonly string[], asked: readonly string[]): QueueAccount {
  const events = lines.map(queueEventOf).filter((event): event is QueueEvent => event !== null);
  const pulls = events.filter((event) => event.kind === "popAll");
  const contents = pulls.flatMap((event) => event.content === null ? [] : [event.content]);
  const opaquePopAll = contents.length < pulls.length;
  const pulled = contents.length === 0 ? [] : pulledBy(contents, asked);
  // A mixed queue (unknown text, or a content-less popAll alongside named lines) cannot be cleared,
  // but individual matching named lines still retire their bubbles.
  if (pulled === null || (opaquePopAll && contents.length > 0)) {
    return { ...noAccount, other: true, opaquePopAll, pulled: pulled ?? deliveredBy(contents, asked, []) };
  }
  const removed = deliveredBy(events.map((event) => (event.kind === "absorbed" ? event.content : null)), asked, pulled);
  const prompted = deliveredBy(events.map((event) => (event.kind === "user" ? event.text : null)), asked, pulled);
  const delivered: number[] = [];
  for (const text of new Set(asked)) {
    const count = (indices: readonly number[]): number => indices.filter((index) => asked[index] === text).length;
    const copies = Math.max(count(removed), count(prompted));
    const open = asked.flatMap((each, index) => (each === text && !pulled.includes(index) ? [index] : []));
    delivered.push(...open.slice(0, copies));
  }
  return { pulled, reachesNewest: pulled.length > 0 && pulled.at(-1) === asked.length - 1, delivered: delivered.sort((a, b) => a - b), other: false, opaquePopAll };
}

/**
 * The asked indices one kind of delivery line proves (`contents`, null for a line of another kind), each line taking
 * the oldest run of asked texts it is exactly and none of them pulled or proved yet by this kind.
 */
function deliveredBy(contents: readonly (string | null)[], asked: readonly string[], pulled: readonly number[]): number[] {
  const proved = new Set(pulled);
  const delivered: number[] = [];
  for (const content of contents) {
    if (content === null) continue;
    for (const index of deliveredRun(content, asked, proved)) {
      proved.add(index);
      delivered.push(index);
    }
  }
  return delivered;
}

/** The oldest run of asked texts, none proved yet, that `content` is exactly (one, or several joined); [] for none. */
function deliveredRun(content: string, asked: readonly string[], proved: ReadonlySet<number>): number[] {
  for (let from = 0; from < asked.length; from += 1) {
    for (let to = from + 1; to <= asked.length; to += 1) {
      if (proved.has(to - 1)) break;
      if (queuedAs(content, asked.slice(from, to))) return range(from, to - from);
    }
  }
  return [];
}

/**
 * What Claude Code's own record says of `sent`, a message Chat just sent to `session`, in `lines` (whole lines written
 * past the baseline taken right before the write): `queued` when an enqueue line holds exactly it (Claude worked and
 * queued it), `taken` when your prompt line or a mid-turn absorb line holds exactly it, null when no line does. Only a
 * line whose own session id is `session` counts (a line with another or none is not this send's). This is the proof
 * a send went (the screen only says what it shows); a bare dequeue proves nothing about any text.
 */
export function recordShows(lines: readonly string[], sent: string, session: string): "queued" | "taken" | null {
  if (sent.trim() === "" || session === "") return null;
  let queued = false;
  for (const line of lines) {
    let parsed: unknown;
    try {
      parsed = JSON.parse(line);
    } catch {
      continue;
    }
    if (!isRecord(parsed) || parsed.sessionId !== session) continue;
    if (parsed.type === "queue-operation" && parsed.operation === "enqueue") {
      if (typeof parsed.content === "string" && queuedAs(parsed.content, [sent])) queued = true;
      continue;
    }
    const event = queueEventFromObject(parsed);
    if (event === null) continue;
    if (event.kind === "user" && queuedAs(event.text, [sent])) return "taken";
    if (event.kind === "absorbed" && event.content !== null && queuedAs(event.content, [sent])) return "taken";
  }
  return queued ? "queued" : null;
}

/** The session transcript as a take-back reads it: where it ends, and the whole lines written past a point. */
export interface QueueRecord {
  /** The record's length now, in bytes (the baseline); null when it cannot be read. */
  end(): Promise<number | null>;
  /** The whole lines written from `from` on (a bounded read); null when it cannot be read or shrank below `from`. */
  since(from: number): Promise<readonly string[] | null>;
}

/** The most a take-back reads past its baseline in one non-relay read (a turn's lines in a few seconds are far fewer). */
export const queueRecordReadBytes = 1_024 * 1_024;
/** The most one relay `omit` read asks for (relay's 4 MiB frame cap: base64 image payloads are stripped on the wire). */
export const queueRecordRelayReadBytes = 4 * 1_024 * 1_024;
/** At most this many relay frames or non-relay chunks scanned per `since()` call to pass a multi-MB image line. */
const maxScanStepsPerCall = 4;
/** Total kept non-omitted bytes buffered in a single incomplete line before treating it as oversized. */
const maxKeptLineBytes = queueRecordReadBytes;

/** Strips relay-omitted filler ranges from a rebuilt buffer `data` starting at file offset `start`. */
function stripOmittedBytes(start: number, data: Uint8Array, omitted: readonly BlobRange[] | undefined): Uint8Array {
  if (omitted === undefined || omitted.length === 0) return data;
  const end = start + data.length;
  let keptLength = 0;
  let pos = start;
  for (const [runStart, runLen] of omitted) {
    const lo = Math.max(pos, runStart);
    const hi = Math.min(end, runStart + runLen);
    if (hi <= lo) continue;
    keptLength += lo - pos;
    pos = hi;
  }
  keptLength += Math.max(0, end - pos);
  if (keptLength === data.length) return data;
  const out = new Uint8Array(keptLength);
  let writeAt = 0;
  pos = start;
  for (const [runStart, runLen] of omitted) {
    const lo = Math.max(pos, runStart);
    const hi = Math.min(end, runStart + runLen);
    if (hi <= lo) continue;
    const sliceLen = lo - pos;
    if (sliceLen > 0) {
      out.set(data.subarray(pos - start, lo - start), writeAt);
      writeAt += sliceLen;
    }
    pos = hi;
  }
  if (end > pos) out.set(data.subarray(pos - start), writeAt);
  return out;
}

function concatBytes(a: Uint8Array, b: Uint8Array): Uint8Array {
  if (a.length === 0) return b;
  if (b.length === 0) return a;
  const out = new Uint8Array(a.length + b.length);
  out.set(a, 0);
  out.set(b, a.length);
  return out;
}

/**
 * The session `ref`'s transcript on `reader` as a QueueRecord: located once (or using `knownPath` when already known,
 * falling back to discovery once if `knownPath` fails before baseline), then its size and the bytes past the baseline;
 * a failed read is null, never an empty record. On relay readers, `since` uses `omit: true` so >1 MiB base64 image
 * payloads are omitted on the wire and stripped before newline scanning while advancing by `read.data.length` (matching
 * ssh-reader's rebuilt buffer); on non-relay readers, an oversized >=1 MiB line without `\n` advances cleanly past the
 * oversized line instead of re-reading the same offset forever. Truncation below the scan cursor or inode replacement
 * resets and returns null.
 */
export function transcriptQueueRecord(
  reader: TranscriptFileReader<TranscriptSessionRef>,
  ref: TranscriptSessionRef,
  knownPath?: string | null,
): QueueRecord {
  let usingKnownPath = knownPath !== undefined && knownPath !== null && knownPath !== "";
  let located: Promise<string | null> | null = usingKnownPath ? Promise.resolve(knownPath!) : null;
  const path = (): Promise<string | null> => {
    located ??= reader.locate(ref).catch(() => null);
    return located;
  };
  const fallbackLocate = (): Promise<string | null> => {
    usingKnownPath = false;
    located = reader.locate(ref).catch(() => null);
    return located;
  };
  let baselineSize: number | null = null;
  let baselineIno: number | null = null;
  let scan: {
    base: number;
    cursor: number;
    ino: number | null;
    partial: Uint8Array;
    skippingOversized: boolean;
    lines: string[];
  } | null = null;

  const decoder = new TextDecoder();

  const consumeChunk = (state: NonNullable<typeof scan>, chunk: Uint8Array): void => {
    if (chunk.length === 0) return;
    let slice = chunk;
    if (state.skippingOversized) {
      const nl = slice.indexOf(0x0a);
      if (nl < 0) return;
      state.skippingOversized = false;
      slice = slice.subarray(nl + 1);
      if (slice.length === 0) return;
    }
    const combined = concatBytes(state.partial, slice);
    const lastNl = combined.lastIndexOf(0x0a);
    if (lastNl < 0) {
      if (combined.length >= maxKeptLineBytes) {
        // Oversized line without a newline: drop its buffer and skip forward to the next newline cleanly.
        state.partial = new Uint8Array(0);
        state.skippingOversized = true;
      } else {
        state.partial = combined;
      }
      return;
    }
    const text = decoder.decode(combined.subarray(0, lastNl));
    for (const line of text.split("\n")) {
      if (line.trim() !== "") state.lines.push(line);
    }
    const rest = combined.subarray(lastNl + 1);
    if (rest.length >= maxKeptLineBytes) {
      state.partial = new Uint8Array(0);
      state.skippingOversized = true;
    } else {
      state.partial = rest.length === 0 ? new Uint8Array(0) : rest.slice();
    }
  };

  const readEndAt = async (at: string): Promise<number | null> => {
    try {
      if (isTranscriptIdentityReading(reader)) {
        const sized = await reader.readWithIdentity(at, 0, 0);
        if (sized !== null) {
          baselineSize = sized.size;
          baselineIno = sized.ino;
          return sized.size;
        }
      }
      const size = await reader.size(at);
      baselineSize = size;
      baselineIno = null;
      return size;
    } catch {
      return null;
    }
  };

  return {
    end: async () => {
      try {
        const at = await path();
        if (at !== null) {
          const got = await readEndAt(at);
          if (got !== null) return got;
        }
        if (usingKnownPath) {
          const discovered = await fallbackLocate();
          if (discovered !== null && discovered !== at) return await readEndAt(discovered);
        }
        return null;
      } catch {
        return null;
      }
    },
    since: async (from) => {
      try {
        const at = await path();
        if (at === null) return null;
        if (scan === null || scan.base !== from) {
          const boundIno = baselineSize === from ? baselineIno : null;
          scan = { base: from, cursor: from, ino: boundIno, partial: new Uint8Array(0), skippingOversized: false, lines: [] };
        }
        const state = scan;
        if (isTranscriptIdentityReading(reader)) {
          let usedRelay = false;
          for (let step = 0; step < maxScanStepsPerCall; step += 1) {
            const read = await reader.readWithIdentity(at, state.cursor, queueRecordRelayReadBytes, { omit: true });
            if (read === null) {
              if (usedRelay) return [...state.lines];
              break;
            }
            usedRelay = true;
            if (read.size < state.cursor || (state.ino !== null && state.ino !== read.ino)) {
              scan = null;
              return null;
            }
            if (state.ino === null) state.ino = read.ino;
            if (read.data.length === 0) break;
            const startOffset = read.offset ?? state.cursor;
            const kept = stripOmittedBytes(startOffset, read.data, read.omitted);
            state.cursor += read.data.length;
            consumeChunk(state, kept);
            if (state.cursor >= read.size) break;
          }
          if (usedRelay) return [...state.lines];
        }
        const size = await reader.size(at);
        if (size < state.cursor) {
          scan = null;
          return null;
        }
        if (size <= state.cursor) return [...state.lines];
        for (let step = 0; step < maxScanStepsPerCall && state.cursor < size; step += 1) {
          const want = Math.min(size - state.cursor, queueRecordReadBytes);
          const bytes = await reader.read(at, state.cursor, want);
          if (bytes.length === 0) break;
          state.cursor += bytes.length;
          consumeChunk(state, bytes);
          // Stop after a normal chunk once we are not in the middle of skipping an oversized line.
          if (!state.skippingOversized && state.partial.length === 0) break;
        }
        return [...state.lines];
      } catch {
        return null;
      }
    },
  };
}
