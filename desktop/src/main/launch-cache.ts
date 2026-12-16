// Instant open, as T3 Code does it: per saved machine, its last topology in
// `<hostHash>.json` and the newest 60 items of up to 12 cached chats in
// per-pane files `<hostHash>/pane-<paneHash>.json` under the app's data folder.
// On launch they are on screen at once, marked as catching up, until the first
// snapshot or feed read lands (0 trips). Nothing from the cache is ever sent to
// or acted on: the registry keeps it apart from the live snapshot every action
// is checked on (hosts.ts `cached`).
//
// Writes are off the streaming path: a snapshot or a chat update only keeps a
// reference here; a timer writes only dirty files at most every 10 s, and once
// more when the app quits.
//
// What the files hold, in plain JSON, mode 0600, written whole and renamed into
// place: the machine's last sidebar topology + pane LRU list in `<hostHash>.json`,
// and for each kept chat in `<hostHash>/pane-<paneHash>.json` its newest 60
// display items only: the text of the user's and the agent's messages and
// progress lines, notices, and each tool row's title (the tool's name and a
// custom kind's name; a read or edit's file name), safe redacted 1-line
// `resultSummary`, and numeric `diff` added/removed counts. No tool arguments
// or commands, outputs or output tails, subagent payloads, diff hunks or files,
// or attachment paths. The saved passwords and passphrases (read once per write)
// are taken out of every kept chat text field. The topology is kept as Herdr
// sent it, not redacted.
//
// Backward compatibility: legacy v1 single-file host caches (`{ v: 1, topology,
// chats }`) still load cleanly at launch and migrate lazily to v2 on the next
// host write.
//
// Byte budgets (the Swift launch cache's figures where it has them): each kept
// text at most 64 KiB, cut at a whole character; each tool resultSummary at most
// 120 bytes single-line; an item's, turn's or pane's id over 256 bytes is not
// kept (never cut); each pane chat file at most 1 MiB encoded (the newest items
// that fit, each counted before it is kept); the topology at most 2 MiB encoded;
// the host file at most 6 MiB (also bounds legacy v1 combined files).

import { createHash } from "node:crypto";
import { closeSync, constants, fstatSync, mkdirSync, openSync, promises as fsPromises, readSync, renameSync, rmSync, writeFileSync } from "node:fs";
import path from "node:path";

import { cacheKeeps, safeCachedResultSummary, safeCachedToolDetail, savedTextBytes } from "../shared/chat/cache-cover";
import type { ChatItem, ChatTimeline, ChatTurn } from "../shared/chat/model";
import type { SessionTopology } from "./herdr/wire";

/** At most one write per file this often. */
export const cacheWriteEveryMs = 10_000;
/** A cached chat keeps its newest this many items. */
export const cachedChatItems = 60;
/** The chats kept per machine (the most recently shown, stored in per-pane files). */
export const cachedChatsPerHost = 12;
/**
 * Each kept text (a message's, reply's or progress line's text, the title, a
 * tool's name, a custom kind's name, a read's or edit's file name) at most this many UTF-8 bytes, cut at a whole
 * character (Swift's `ChatFeedTail.maxTextBytes`).
 */
export const cachedTextBytes = savedTextBytes;
/**
 * An item's, a turn's or a pane's id over this many UTF-8 bytes is not kept: its item, turn or chat is
 * left out (never cut: a cut id could stand for another). Transcript ids are UUIDs or about 30 letters.
 */
export const cachedIdBytes = 256;
/** Maximum UTF-8 bytes for a persisted per-pane session key used to reject stale pane cache files. */
export const cachedSessionKeyBytes = 1024;
/** One cached chat file at most this, encoded (Swift's `ChatFeed.cacheTailBytes`): the newest items that fit. */
export const cachedChatBytes = 1_048_576;
/** The topology at most this, encoded; a larger one is not kept (the sidebar waits for the first snapshot). */
export const cachedTopologyBytes = 2 * 1_048_576;
/** One machine's host metadata file (or legacy v1 combined file) at most this, written or read (6 MiB). */
export const cachedHostBytes = 6 * 1_048_576;

/** One machine's cached data. */
export interface HostCache {
  readonly topology: SessionTopology | null;
  /** By pane id, the oldest first and newest last (lazy-loaded per pane for v2 files). */
  readonly chats: Readonly<Record<string, ChatTimeline>>;
}

interface CacheFileV1 {
  readonly v: 1;
  readonly topology: SessionTopology | null;
  readonly chats: Readonly<Record<string, ChatTimeline>>;
}

interface HostIndexFileV2 {
  readonly v: 2;
  readonly topology: SessionTopology | null;
  readonly panes: readonly string[];
}

interface PaneCacheFileV2 {
  readonly v: 2;
  readonly paneId: string;
  readonly sessionKey?: string;
  readonly timeline: ChatTimeline;
}

interface LoadedPaneEntry {
  readonly timeline: ChatTimeline;
  readonly sessionKey?: string;
}

/** The file system the cache uses (a seam for the tests). */
export interface CacheFiles {
  /** The file's text; null when there is none, it does not read, or it holds more than `maxBytes` bytes. */
  read(file: string, maxBytes: number): string | null;
  write(file: string, text: string): void;
  /** Non-blocking atomic write for periodic flushes; `canCommit` guards the rename against stale overwrites. */
  writeAsync?(file: string, text: string, canCommit?: () => boolean): Promise<void>;
  remove(file: string): void;
  /** Removes an empty per-host subdirectory when a machine is forgotten. */
  removeDir?(dir: string): void;
}

/**
 * A regular file's text when it holds at most `maxBytes` bytes, else null.
 * Its size is taken from the opened file before anything is read, and no more than that size is read (a file
 * that grows meanwhile gives a cut text, which does not parse). Opened without waiting (not a FIFO's writer).
 */
function readBounded(file: string, maxBytes: number): string | null {
  let fd: number;
  try {
    fd = openSync(file, constants.O_RDONLY | constants.O_NONBLOCK);
  } catch {
    return null;
  }
  try {
    const stats = fstatSync(fd);
    if (!stats.isFile() || stats.size > maxBytes) return null;
    const buffer = Buffer.alloc(stats.size);
    let filled = 0;
    while (filled < buffer.length) {
      const got = readSync(fd, buffer, filled, buffer.length - filled, filled);
      if (got <= 0) break;
      filled += got;
    }
    return buffer.toString("utf8", 0, filled);
  } catch {
    return null;
  } finally {
    try {
      closeSync(fd);
    } catch {
      // Already closed.
    }
  }
}

let tempWriteSeq = 0;

export function diskCacheFiles(folder: string): CacheFiles {
  return {
    read: (file, maxBytes) => readBounded(path.join(folder, file), maxBytes),
    write: (file, text) => {
      const target = path.join(folder, file);
      mkdirSync(path.dirname(target), { recursive: true, mode: 0o700 });
      const temp = `${target}.tmp`;
      writeFileSync(temp, text, { mode: 0o600 });
      renameSync(temp, target);
    },
    writeAsync: async (file, text, canCommit) => {
      if (canCommit !== undefined && !canCommit()) return;
      const target = path.join(folder, file);
      await fsPromises.mkdir(path.dirname(target), { recursive: true, mode: 0o700 });
      if (canCommit !== undefined && !canCommit()) return;
      tempWriteSeq += 1;
      const temp = `${target}.${process.pid}.${tempWriteSeq}.tmp`;
      try {
        await fsPromises.writeFile(temp, text, { mode: 0o600 });
        if (canCommit !== undefined && !canCommit()) {
          await fsPromises.unlink(temp).catch(() => undefined);
          return;
        }
        await fsPromises.rename(temp, target);
      } catch (error) {
        await fsPromises.unlink(temp).catch(() => undefined);
        throw error;
      }
    },
    remove: (file) => rmSync(path.join(folder, file), { force: true }),
    removeDir: (dir) => {
      if (dir.length === 0 || dir === "." || dir === ".." || dir.includes("/") || dir.includes("\\")) return;
      const base = path.resolve(folder);
      const target = path.resolve(folder, dir);
      if (path.dirname(target) !== base) return;
      try {
        rmSync(target, { recursive: true, force: true });
      } catch {
        // Missing or already removed directory.
      }
    },
  };
}

/** Herdr's wide integers (bigint) as JSON and back. */
const replacer = (_key: string, value: unknown): unknown => (typeof value === "bigint" ? { $big: value.toString() } : value);
const reviver = (_key: string, value: unknown): unknown => {
  if (typeof value === "object" && value !== null && !Array.isArray(value)) {
    const big = (value as Record<string, unknown>)["$big"];
    if (typeof big === "string" && Object.keys(value).length === 1 && /^-?\d+$/.test(big)) return BigInt(big);
  }
  return value;
};

/** The newest `items` items of `timeline`, as one bounded window (the first kept turn partial when cut). */
export function newestItems(timeline: ChatTimeline, items: number = cachedChatItems): ChatTimeline {
  const turns: ChatTurn[] = [];
  let left = items;
  for (let index = timeline.turns.length - 1; index >= 0 && left > 0; index -= 1) {
    const turn = timeline.turns[index]!;
    if (turn.items.length <= left) {
      turns.unshift(turn);
      left -= turn.items.length;
    } else {
      turns.unshift({ ...turn, items: turn.items.slice(turn.items.length - left), isPartial: true });
      left = 0;
    }
  }
  return { turns, title: timeline.title, earlier: "none", newerWaiting: false, running: [] };
}

/** The UTF-8 bytes of `value` as the file encodes it. */
const encodedBytes = (value: unknown): number => Buffer.byteLength(JSON.stringify(value, replacer), "utf8");

/** Exact UTF-8 byte length of `JSON.stringify(text)` without allocating an encoded string. */
export function jsonStringBytes(text: string): number {
  let bytes = 2;
  for (let i = 0; i < text.length; i += 1) {
    const code = text.charCodeAt(i);
    if (code < 0x80) {
      if (code === 0x22 || code === 0x5c || (code >= 0x08 && code <= 0x0d && code !== 0x0b)) {
        bytes += 2;
      } else if (code < 0x20) {
        bytes += 6;
      } else {
        bytes += 1;
      }
    } else if (code < 0x800) {
      bytes += 2;
    } else if (code >= 0xd800 && code <= 0xdbff) {
      const next = i + 1 < text.length ? text.charCodeAt(i + 1) : 0;
      if (next >= 0xdc00 && next <= 0xdfff) {
        bytes += 4;
        i += 1;
      } else {
        bytes += 6;
      }
    } else if (code >= 0xdc00 && code <= 0xdfff) {
      bytes += 6;
    } else {
      bytes += 3;
    }
  }
  return bytes;
}

const jsonNumberOrNullBytes = (value: number | null): number => (value === null ? 4 : String(value).length);
const jsonBoolBytes = (value: boolean): number => (value ? 4 : 5);

/** Fast exact UTF-8 JSON byte length for a projected display item (no per-item JSON.stringify). */
export function estimateDisplayItemBytes(item: ChatItem): number {
  switch (item.type) {
    case "user":
      return 64 + jsonStringBytes(item.value.id) + jsonStringBytes(item.value.text) + jsonNumberOrNullBytes(item.value.time);
    case "agentText":
      return 56 + jsonStringBytes(item.value.id) + jsonStringBytes(item.value.markdown) + jsonNumberOrNullBytes(item.value.time);
    case "progress":
      return 55 + jsonStringBytes(item.value.id) + jsonStringBytes(item.value.markdown) + jsonNumberOrNullBytes(item.value.time);
    case "notice":
      return 49 + jsonStringBytes(item.value.id) + jsonStringBytes(item.value.kind) + jsonNumberOrNullBytes(item.value.time);
    case "toolCall": {
      const call = item.value;
      const kindBytes = typeof call.kind === "object" ? 10 + jsonStringBytes(call.kind.other) : jsonStringBytes(call.kind);
      const summaryBytes = call.resultSummary === null ? 4 : jsonStringBytes(call.resultSummary);
      const detailBytes =
        call.detail.type === "diff"
          ? 80 + String(call.detail.diff.added).length + String(call.detail.diff.removed).length
          : 15;
      return (
        166 +
        jsonStringBytes(call.id) +
        kindBytes +
        jsonStringBytes(call.toolName) +
        jsonStringBytes(call.target) +
        summaryBytes +
        jsonStringBytes(call.state) +
        detailBytes +
        jsonNumberOrNullBytes(call.time) +
        jsonNumberOrNullBytes(call.finishedAt) +
        String(call.moreCalls).length +
        jsonBoolBytes(call.isUserShell)
      );
    }
    case "agents":
    case "agentMessage":
    case "thinking":
      return encodedBytes(item);
  }
}

/** Fast UTF-8 JSON byte length of an empty ChatTurn shell. */
function estimateTurnFrameBytes(turn: ChatTurn): number {
  return (
    104 +
    jsonStringBytes(turn.id) +
    jsonNumberOrNullBytes(turn.startedAt) +
    jsonNumberOrNullBytes(turn.lastEventAt) +
    jsonNumberOrNullBytes(turn.endedAt) +
    jsonBoolBytes(turn.isFinished) +
    jsonNumberOrNullBytes(turn.reportedDuration) +
    jsonBoolBytes(turn.isPartial)
  );
}

/** Fast UTF-8 JSON byte length of an empty ChatTimeline shell. */
function estimateTimelineFrameBytes(title: string | null): number {
  return 72 + (title === null ? 4 : jsonStringBytes(title));
}

/** `text` at most `maxBytes` UTF-8 bytes, cut back to a whole character. */
export function cappedText(text: string, maxBytes: number = cachedTextBytes): string {
  if (Buffer.byteLength(text, "utf8") <= maxBytes) return text;
  // Never more than maxBytes code units are encoded: each is at least one byte, so they reach the cap.
  const head = Buffer.from(text.length > maxBytes ? text.slice(0, maxBytes) : text, "utf8");
  let end = Math.min(maxBytes, head.length);
  while (end > 0 && (head[end]! & 0xc0) === 0x80) end -= 1;
  return head.toString("utf8", 0, end);
}

/** An id the cache keeps (cachedIdBytes at most). */
const keepsId = (id: string): boolean => id.length <= cachedIdBytes && Buffer.byteLength(id, "utf8") <= cachedIdBytes;

/**
 * What instant display needs of one item, nothing more (null: not kept). Messages keep
 * their text (`keep`: redacted, then capped); a tool row keeps its title only; subagents and other sessions'
 * messages are left out (cacheKeeps, the rule the cache's hand-over counts by). So is an item whose id is over
 * cachedIdBytes.
 */
function displayItem(item: ChatItem, keep: (text: string) => string, redact: (text: string) => string): ChatItem | null {
  if (!keepsId(item.value.id) || !cacheKeeps(item)) return null;
  switch (item.type) {
    case "user":
      return { type: "user", value: { id: item.value.id, text: keep(item.value.text), time: item.value.time, attachments: [] } };
    case "agentText":
    case "progress":
      return { type: item.type, value: { id: item.value.id, markdown: keep(item.value.markdown), time: item.value.time } };
    case "notice":
      return { type: "notice", value: { id: item.value.id, kind: item.value.kind, time: item.value.time } };
    case "toolCall": {
      const call = item.value;
      const named = !call.isUserShell && (call.kind === "read" || call.kind === "edit");
      return {
        type: "toolCall",
        value: {
          id: call.id,
          // The tool's own names come from the transcript: redacted like every kept text.
          kind: typeof call.kind === "object" ? { other: keep(call.kind.other) } : call.kind,
          toolName: keep(call.toolName),
          target: named ? keep(call.target.slice(call.target.lastIndexOf("/") + 1)) : "",
          resultSummary: safeCachedResultSummary(call.resultSummary, redact),
          state: call.state,
          detail: safeCachedToolDetail(call.detail),
          time: call.time,
          finishedAt: call.finishedAt,
          moreCalls: call.moreCalls,
          isUserShell: call.isUserShell,
          program: null,
        },
      };
    }
    case "agents":
    case "agentMessage":
    case "thinking":
      return null;
  }
}

/**
 * `timeline`'s display items only (displayItem), turns left empty by it dropped. Every kept text redacted, then
 * capped at cachedTextBytes; a turn whose id is over cachedIdBytes is left out.
 */
export function displayTimeline(timeline: ChatTimeline, redact: (text: string) => string = (text) => text): ChatTimeline {
  const keep = (text: string): string => cappedText(redact(text));
  const turns: ChatTurn[] = [];
  for (const turn of timeline.turns) {
    if (!keepsId(turn.id)) continue;
    const items = turn.items.flatMap((item) => displayItem(item, keep, redact) ?? []);
    if (items.length > 0) turns.push({ ...turn, items });
  }
  return { turns, title: timeline.title === null ? null : keep(timeline.title), earlier: "none", newerWaiting: false, running: [] };
}

/**
 * What one chat's cache keeps: its newest `cachedChatItems` display items that fit in `budget` bytes encoded.
 * Walks newest first so older turns beyond the window are never projected or redacted, and uses incremental UTF-8
 * JSON byte estimation instead of per-item JSON.stringify probes; the first kept turn is partial when cut. The
 * assembled timeline is checked whole once against `budget` (null when over).
 */
export function cachedChat(timeline: ChatTimeline, redact: (text: string) => string = (text) => text, budget: number = cachedChatBytes): ChatTimeline | null {
  const keep = (text: string): string => cappedText(redact(text));
  const title = timeline.title === null ? null : keep(timeline.title);
  let left = budget - estimateTimelineFrameBytes(title);
  let remainingItems = cachedChatItems;
  const turns: ChatTurn[] = [];
  for (let index = timeline.turns.length - 1; index >= 0 && left > 0 && remainingItems > 0; index -= 1) {
    const rawTurn = timeline.turns[index]!;
    if (!keepsId(rawTurn.id)) continue;
    const turnFrame = estimateTurnFrameBytes(rawTurn) + (turns.length > 0 ? 1 : 0);
    let spent = turnFrame;
    const items: ChatItem[] = [];
    let droppedInTurn = false;
    for (let at = rawTurn.items.length - 1; at >= 0; at -= 1) {
      const candidate = rawTurn.items[at]!;
      if (remainingItems === 0) {
        if (keepsId(candidate.value.id) && cacheKeeps(candidate)) {
          droppedInTurn = true;
          break;
        }
        continue;
      }
      const projected = displayItem(candidate, keep, redact);
      if (projected === null) continue;
      const cost = estimateDisplayItemBytes(projected) + (items.length > 0 ? 1 : 0);
      if (spent + cost > left) {
        droppedInTurn = true;
        break;
      }
      spent += cost;
      remainingItems -= 1;
      items.unshift(projected);
    }
    if (items.length === 0) {
      if (droppedInTurn) break;
      continue;
    }
    left -= spent;
    const keptTurn: ChatTurn = droppedInTurn ? { ...rawTurn, items, isPartial: true } : { ...rawTurn, items };
    turns.unshift(keptTurn);
    if (droppedInTurn) break;
  }
  const chat: ChatTimeline = { turns, title, earlier: "none", newerWaiting: false, running: [] };
  return encodedBytes(chat) <= budget ? chat : null;
}

/**
 * One machine's v2 host metadata file within cachedHostBytes: topology within
 * cachedTopologyBytes plus the ordered pane ID list (at most cachedChatsPerHost).
 */
function hostIndexFileText(topology: SessionTopology | null, panes: readonly string[]): string {
  const kept = topology !== null && encodedBytes(topology) <= cachedTopologyBytes ? topology : null;
  let keptPanes = panes.filter(keepsId).slice(-cachedChatsPerHost);
  for (;;) {
    const file: HostIndexFileV2 = { v: 2, topology: kept, panes: keptPanes };
    const text = JSON.stringify(file, replacer);
    if (Buffer.byteLength(text, "utf8") <= cachedHostBytes || keptPanes.length === 0) {
      if (Buffer.byteLength(text, "utf8") <= cachedHostBytes) return text;
      return JSON.stringify({ v: 2, topology: null, panes: [] } satisfies HostIndexFileV2, replacer);
    }
    keptPanes = keptPanes.slice(1);
  }
}

/** A session key the cache keeps (cachedSessionKeyBytes at most). */
const keepsSessionKey = (key: string): boolean => key.length > 0 && key.length <= cachedSessionKeyBytes && Buffer.byteLength(key, "utf8") <= cachedSessionKeyBytes;

/**
 * Derives a deterministic session/run key for `paneId` from `topology` so cached pane files are only reused
 * for the same agent run/session. Returns `null` when topology is unavailable, or `"none"` when the topology
 * reports no live agent on `paneId`.
 */
export function paneCacheSessionKey(topology: SessionTopology | null | undefined, paneId: string): string | null {
  if (topology === null || topology === undefined || !Array.isArray(topology.panes) || !Array.isArray(topology.agents)) return null;
  const pane = topology.panes.find((entry) => entry.paneID === paneId);
  const liveAgent = topology.agents.find((agent) => agent.paneID === paneId && agent.archived === undefined);
  if (liveAgent === undefined) return "none";
  const info = liveAgent.agentSession ?? liveAgent.coreFound;
  const session = info === undefined ? "" : `${info.source}|${info.agent}|${info.kind}|${info.value}`;
  const cwd = session === "" ? (liveAgent.cwd ?? pane?.cwd ?? "") : "";
  const terminalID = liveAgent.terminalID ?? pane?.terminalID ?? "";
  const raw = `v1|${terminalID}|${liveAgent.agent ?? ""}|${session}|${cwd}`;
  if (Buffer.byteLength(raw, "utf8") <= cachedSessionKeyBytes) return raw;
  return `v1|sha256|${createHash("sha256").update(raw).digest("hex")}`;
}

/** Encodes one per-pane v2 cache file guaranteed to fit within `cachedChatBytes` (1 MiB). */
function paneFileText(paneId: string, timeline: ChatTimeline, redact: (text: string) => string, sessionKey?: string | null): string | null {
  if (!keepsId(paneId)) return null;
  const keptKey = typeof sessionKey === "string" && keepsSessionKey(sessionKey) ? sessionKey : undefined;
  const envelope = keptKey === undefined ? { v: 2, paneId, timeline: null } : { v: 2, paneId, sessionKey: keptKey, timeline: null };
  const envelopeOverhead = Buffer.byteLength(JSON.stringify(envelope), "utf8") - 4;
  const chat = cachedChat(timeline, redact, Math.max(0, cachedChatBytes - envelopeOverhead));
  if (chat === null) return null;
  const record: PaneCacheFileV2 =
    keptKey === undefined ? { v: 2, paneId, timeline: chat } : { v: 2, paneId, sessionKey: keptKey, timeline: chat };
  const text = JSON.stringify(record, replacer);
  return Buffer.byteLength(text, "utf8") <= cachedChatBytes ? text : null;
}

const paneKey = (hostId: string, paneId: string): string => `${hostId}\n${paneId}`;

export class LaunchCache {
  private readonly loaded = new Map<string, HostCache>();
  private readonly loadedVersion = new Map<string, 1 | 2>();
  private readonly loadedPanes = new Map<string, Map<string, LoadedPaneEntry | null>>();
  private readonly topologies = new Map<string, SessionTopology>();
  private readonly chats = new Map<string, Map<string, ChatTimeline>>();
  private readonly paneSessionKeys = new Map<string, string>();
  /** Insertion-ordered pane IDs per host (oldest first, newest last), including unloaded v2 panes. */
  private readonly paneOrder = new Map<string, Set<string>>();
  /** Pane IDs currently listed in `<hostHash>.json` on disk. */
  private readonly persistedPanes = new Map<string, Set<string>>();
  /** Panes loaded from a legacy v1 file that have not yet been written as per-pane v2 files. */
  private readonly legacyV1Panes = new Map<string, Set<string>>();
  private readonly dirtyHosts = new Set<string>();
  private readonly dirtyPanes = new Map<string, Set<string>>();
  private readonly evictedPanes = new Map<string, Set<string>>();
  private readonly hostVersions = new Map<string, number>();
  private readonly paneVersions = new Map<string, number>();
  /** Monotonic per-host fence incremented on forget() so in-flight async writes cannot recreate deleted files. */
  private readonly hostFences = new Map<string, number>();
  private readonly hostWrittenAt = new Map<string, number>();
  private readonly paneWrittenAt = new Map<string, number>();
  private writing: Promise<void> = Promise.resolve();
  private syncEpoch = 0;
  private timer: NodeJS.Timeout | null = null;

  constructor(
    private readonly files: CacheFiles,
    private readonly now: () => number = Date.now,
    /** Takes the saved secrets out of each text kept (main: the error texts' redaction). */
    private readonly redact: (text: string) => string = (text) => text,
    /**
     * When given (to keep the cost of a write down), called once per flush that writes, and its redaction used for every
     * text of those writes instead of `redact` (main: the saved secrets read and decrypted once, not once per text).
     */
    private readonly redactor: (() => (text: string) => string) | null = null,
  ) {}

  static hostHash(hostId: string): string {
    return createHash("sha256").update(hostId).digest("hex").slice(0, 32);
  }

  static paneHash(paneId: string): string {
    return createHash("sha256").update(paneId).digest("hex").slice(0, 32);
  }

  private static fileOf(hostId: string): string {
    return `${LaunchCache.hostHash(hostId)}.json`;
  }

  static paneFileOf(hostId: string, paneId: string): string {
    return `${LaunchCache.hostHash(hostId)}/pane-${LaunchCache.paneHash(paneId)}.json`;
  }

  /**
   * The machine's cache from its file (read once, at launch); null when there is none or it does not read.
   * Supports both v2 per-pane caches (lazy-reading pane files on demand) and legacy v1 combined files.
   * A file over cachedHostBytes is neither read (the disk's read stats it first) nor parsed: no cache.
   */
  load(hostId: string): HostCache | null {
    const known = this.loaded.get(hostId);
    if (known !== undefined) return known;
    const text = this.files.read(LaunchCache.fileOf(hostId), cachedHostBytes);
    if (text === null || Buffer.byteLength(text, "utf8") > cachedHostBytes) return null;
    try {
      const parsed = JSON.parse(text, reviver) as Partial<CacheFileV1 | HostIndexFileV2>;
      if (parsed.v === 1) {
        const v1 = parsed as Partial<CacheFileV1>;
        const chats = v1.chats ?? {};
        const cache: HostCache = { topology: v1.topology ?? null, chats };
        this.loaded.set(hostId, cache);
        this.loadedVersion.set(hostId, 1);
        const order = this.paneOrderOf(hostId);
        const legacy = new Set<string>();
        for (const [paneId, timeline] of Object.entries(chats)) {
          if (!keepsId(paneId)) continue;
          this.chatsOf(hostId).set(paneId, timeline);
          order.add(paneId);
          legacy.add(paneId);
        }
        if (legacy.size > 0) this.legacyV1Panes.set(hostId, legacy);
        if (cache.topology !== null) this.topologies.set(hostId, cache.topology);
        return cache;
      }
      if (parsed.v === 2) {
        const v2 = parsed as Partial<HostIndexFileV2>;
        const paneIds = Array.isArray(v2.panes)
          ? v2.panes.filter((id): id is string => typeof id === "string" && keepsId(id)).slice(-cachedChatsPerHost)
          : [];
        const order = this.paneOrderOf(hostId);
        const persisted = new Set<string>();
        for (const paneId of paneIds) {
          order.add(paneId);
          persisted.add(paneId);
        }
        this.persistedPanes.set(hostId, persisted);
        this.loadedPanes.set(hostId, new Map());
        const chats: Record<string, ChatTimeline> = {};
        for (const paneId of paneIds) {
          Object.defineProperty(chats, paneId, {
            enumerable: true,
            configurable: true,
            get: () => this.chat(hostId, paneId) ?? undefined,
          });
        }
        const cache: HostCache = { topology: v2.topology ?? null, chats };
        this.loaded.set(hostId, cache);
        this.loadedVersion.set(hostId, 2);
        if (cache.topology !== null) this.topologies.set(hostId, cache.topology);
        return cache;
      }
      return null;
    } catch {
      return null;
    }
  }

  /** Lazily reads and caches one v2 pane file on demand (at most cachedChatBytes). */
  private readLoadedPaneEntry(hostId: string, paneId: string): LoadedPaneEntry | null {
    if (!keepsId(paneId)) return null;
    let map = this.loadedPanes.get(hostId);
    if (map === undefined) {
      map = new Map();
      this.loadedPanes.set(hostId, map);
    }
    if (map.has(paneId)) return map.get(paneId) ?? null;
    const text = this.files.read(LaunchCache.paneFileOf(hostId, paneId), cachedChatBytes);
    if (text === null || Buffer.byteLength(text, "utf8") > cachedChatBytes) {
      map.set(paneId, null);
      return null;
    }
    try {
      const parsed = JSON.parse(text, reviver) as Partial<PaneCacheFileV2>;
      if (parsed.v !== 2 || parsed.paneId !== paneId || parsed.timeline === undefined || parsed.timeline === null) {
        map.set(paneId, null);
        return null;
      }
      const sessionKey = typeof parsed.sessionKey === "string" && keepsSessionKey(parsed.sessionKey) ? parsed.sessionKey : undefined;
      const entry: LoadedPaneEntry = sessionKey === undefined ? { timeline: parsed.timeline } : { timeline: parsed.timeline, sessionKey };
      map.set(paneId, entry);
      return entry;
    } catch {
      map.set(paneId, null);
      return null;
    }
  }

  /** The cached chat of a pane (launch), or null. For v2 caches, reads only this pane's file on demand and checks session identity. */
  chat(hostId: string, paneId: string, sessionKey?: string | null): ChatTimeline | null {
    const version = this.loadedVersion.get(hostId);
    if (version === 2) {
      if (!this.persistedPanes.get(hostId)?.has(paneId)) return null;
      const entry = this.readLoadedPaneEntry(hostId, paneId);
      if (entry === null) return null;
      if (sessionKey !== undefined) {
        if (sessionKey === null) {
          if (entry.sessionKey !== undefined) return null;
        } else if (entry.sessionKey !== sessionKey) {
          return null;
        }
      } else {
        const expected = paneCacheSessionKey(this.topologies.get(hostId) ?? this.loaded.get(hostId)?.topology, paneId);
        if (expected !== null && entry.sessionKey !== undefined && entry.sessionKey !== expected) return null;
      }
      return entry.timeline;
    }
    return this.loaded.get(hostId)?.chats[paneId] ?? null;
  }

  private chatsOf(hostId: string): Map<string, ChatTimeline> {
    let panes = this.chats.get(hostId);
    if (panes === undefined) {
      panes = new Map();
      this.chats.set(hostId, panes);
    }
    return panes;
  }

  private paneOrderOf(hostId: string): Set<string> {
    let order = this.paneOrder.get(hostId);
    if (order === undefined) {
      order = new Set();
      this.paneOrder.set(hostId, order);
    }
    return order;
  }

  private dirtyPanesOf(hostId: string): Set<string> {
    let set = this.dirtyPanes.get(hostId);
    if (set === undefined) {
      set = new Set();
      this.dirtyPanes.set(hostId, set);
    }
    return set;
  }

  private evictedPanesOf(hostId: string): Set<string> {
    let set = this.evictedPanes.get(hostId);
    if (set === undefined) {
      set = new Set();
      this.evictedPanes.set(hostId, set);
    }
    return set;
  }

  private markHostDirty(hostId: string): void {
    this.hostVersions.set(hostId, (this.hostVersions.get(hostId) ?? 0) + 1);
    this.dirtyHosts.add(hostId);
  }

  private markPaneDirty(hostId: string, paneId: string): void {
    const key = paneKey(hostId, paneId);
    this.paneVersions.set(key, (this.paneVersions.get(key) ?? 0) + 1);
    this.dirtyPanesOf(hostId).add(paneId);
  }

  /** A snapshot landed: kept by reference (written later to `<hostHash>.json`). */
  noteTopology(hostId: string, topology: SessionTopology): void {
    this.topologies.set(hostId, topology);
    this.markHostDirty(hostId);
  }

  private hostFence(hostId: string): number {
    return this.hostFences.get(hostId) ?? 0;
  }

  /** A shown chat's timeline: kept by reference (written later to its own pane file). */
  noteChat(hostId: string, paneId: string, timeline: ChatTimeline, sessionKey?: string | null): void {
    if (timeline.turns.length === 0 || !keepsId(paneId)) return;
    const panes = this.chatsOf(hostId);
    panes.delete(paneId);
    panes.set(paneId, timeline);
    const key = paneKey(hostId, paneId);
    const resolvedKey =
      sessionKey !== undefined ? sessionKey : paneCacheSessionKey(this.topologies.get(hostId) ?? this.loaded.get(hostId)?.topology, paneId);
    if (resolvedKey !== null && keepsSessionKey(resolvedKey)) this.paneSessionKeys.set(key, resolvedKey);
    else if (sessionKey === null) this.paneSessionKeys.delete(key);
    const order = this.paneOrderOf(hostId);
    order.delete(paneId);
    order.add(paneId);
    this.evictedPanes.get(hostId)?.delete(paneId);
    this.legacyV1Panes.get(hostId)?.delete(paneId);

    let hostIndexChanged = !this.persistedPanes.get(hostId)?.has(paneId);
    while (order.size > cachedChatsPerHost) {
      const oldest = order.values().next().value!;
      order.delete(oldest);
      panes.delete(oldest);
      this.paneSessionKeys.delete(paneKey(hostId, oldest));
      this.dirtyPanes.get(hostId)?.delete(oldest);
      this.legacyV1Panes.get(hostId)?.delete(oldest);
      this.evictedPanesOf(hostId).add(oldest);
      hostIndexChanged = true;
    }
    this.markPaneDirty(hostId, paneId);
    if (hostIndexChanged) this.markHostDirty(hostId);
  }

  /** A machine removed: its host file and entire pane directory go too, fenced against in-flight async writes. */
  forget(hostId: string): void {
    const fence = this.hostFence(hostId) + 1;
    this.hostFences.set(hostId, fence);
    const knownPanes = new Set<string>([
      ...(this.paneOrder.get(hostId) ?? []),
      ...(this.persistedPanes.get(hostId) ?? []),
      ...(this.evictedPanes.get(hostId) ?? []),
    ]);
    this.topologies.delete(hostId);
    this.chats.delete(hostId);
    this.paneOrder.delete(hostId);
    this.persistedPanes.delete(hostId);
    this.legacyV1Panes.delete(hostId);
    this.loaded.delete(hostId);
    this.loadedVersion.delete(hostId);
    this.loadedPanes.delete(hostId);
    this.dirtyHosts.delete(hostId);
    this.dirtyPanes.delete(hostId);
    this.evictedPanes.delete(hostId);
    this.hostVersions.delete(hostId);
    this.hostWrittenAt.delete(hostId);
    const prefix = `${hostId}\n`;
    for (const key of Array.from(this.paneSessionKeys.keys())) {
      if (key.startsWith(prefix)) this.paneSessionKeys.delete(key);
    }
    for (const paneId of knownPanes) {
      const key = paneKey(hostId, paneId);
      this.paneVersions.delete(key);
      this.paneWrittenAt.delete(key);
      try {
        this.files.remove(LaunchCache.paneFileOf(hostId, paneId));
      } catch {
        // Nothing to take away.
      }
    }
    const hostFile = LaunchCache.fileOf(hostId);
    const hostDir = LaunchCache.hostHash(hostId);
    try {
      this.files.remove(hostFile);
    } catch {
      // Nothing to take away.
    }
    try {
      this.files.removeDir?.(hostDir);
    } catch {
      // Nothing to take away.
    }
    const cleanup = this.writing.then(
      () => {
        if (this.hostFence(hostId) !== fence) return;
        if (this.dirtyHosts.has(hostId) || this.dirtyPanes.has(hostId) || this.topologies.has(hostId) || this.chats.has(hostId)) return;
        try {
          this.files.remove(hostFile);
        } catch {
          // Nothing to take away.
        }
        try {
          this.files.removeDir?.(hostDir);
        } catch {
          // Nothing to take away.
        }
      },
      () => undefined,
    );
    this.writing = cleanup;
  }

  /** Removes evicted pane files for `hostId` from disk. */
  private removeEvicted(hostId: string): void {
    const evicted = this.evictedPanes.get(hostId);
    if (evicted === undefined || evicted.size === 0) return;
    for (const paneId of Array.from(evicted)) {
      evicted.delete(paneId);
      this.persistedPanes.get(hostId)?.delete(paneId);
      const key = paneKey(hostId, paneId);
      this.paneVersions.delete(key);
      this.paneWrittenAt.delete(key);
      try {
        this.files.remove(LaunchCache.paneFileOf(hostId, paneId));
      } catch {
        // Ignore removal errors.
      }
    }
    if (evicted.size === 0) this.evictedPanes.delete(hostId);
  }

  /** Collects every host with any pending dirty pane, eviction, or host index update. */
  private hostsToFlush(): string[] {
    const hosts = new Set<string>([...this.dirtyHosts, ...this.dirtyPanes.keys(), ...this.evictedPanes.keys()]);
    return Array.from(hosts);
  }

  /**
   * Synchronous flush for app shutdown (`before-quit`): writes every dirty pane and host file immediately
   * (including any whose async write was still in flight) and invalidates older in-flight async renames.
   */
  flushSync(): void {
    this.syncEpoch += 1;
    const now = this.now();
    let redact: ((text: string) => string) | null = null;
    for (const hostId of this.hostsToFlush()) {
      this.removeEvicted(hostId);

      // Migrate any legacy v1 panes to per-pane files before replacing `<hostHash>.json` with v2.
      if (this.dirtyHosts.has(hostId)) {
        const legacy = this.legacyV1Panes.get(hostId);
        if (legacy !== undefined) {
          for (const paneId of legacy) {
            if (this.chats.get(hostId)?.has(paneId)) this.markPaneDirty(hostId, paneId);
          }
          this.legacyV1Panes.delete(hostId);
        }
      }

      const panes = this.dirtyPanes.get(hostId);
      if (panes !== undefined) {
        for (const paneId of Array.from(panes)) {
          panes.delete(paneId);
          const key = paneKey(hostId, paneId);
          this.paneWrittenAt.set(key, now);
          const timeline = this.chats.get(hostId)?.get(paneId);
          if (timeline === undefined) continue;
          redact ??= this.redactor?.() ?? this.redact;
          const sessionKey = this.paneSessionKeys.get(key) ?? paneCacheSessionKey(this.topologies.get(hostId) ?? this.loaded.get(hostId)?.topology, paneId);
          const text = paneFileText(paneId, timeline, redact, sessionKey);
          if (text === null) continue;
          try {
            this.files.write(LaunchCache.paneFileOf(hostId, paneId), text);
          } catch {
            // A cache that cannot be written is only slower next launch.
          }
        }
        if (panes.size === 0) this.dirtyPanes.delete(hostId);
      }

      if (this.dirtyHosts.has(hostId)) {
        this.dirtyHosts.delete(hostId);
        this.hostWrittenAt.set(hostId, now);
        const order = Array.from(this.paneOrder.get(hostId) ?? []);
        try {
          this.files.write(LaunchCache.fileOf(hostId), hostIndexFileText(this.topologies.get(hostId) ?? null, order));
          this.persistedPanes.set(hostId, new Set(order));
        } catch {
          // A cache that cannot be written is only slower next launch.
        }
      }
    }
  }

  /**
   * Writes what changed, each dirty file at most every 10 s, asynchronously and serialized so concurrent flushes never
   * race. Pass `force = true` (or call `flushSync()`) for synchronous shutdown writes.
   */
  flush(force = false): Promise<void> {
    if (force) {
      this.flushSync();
      return Promise.resolve();
    }
    const next = this.writing.then(
      () => this.flushAsync(),
      () => this.flushAsync(),
    );
    this.writing = next;
    return next;
  }

  private async flushAsync(): Promise<void> {
    const epoch = this.syncEpoch;
    const now = this.now();
    let redact: ((text: string) => string) | null = null;
    for (const hostId of this.hostsToFlush()) {
      if (this.syncEpoch !== epoch) return;
      const fence = this.hostFence(hostId);
      this.removeEvicted(hostId);

      // Migrate untouched legacy v1 panes before writing a v2 host file.
      if (this.dirtyHosts.has(hostId)) {
        const lastHost = this.hostWrittenAt.get(hostId);
        if (lastHost === undefined || now - lastHost >= cacheWriteEveryMs) {
          const legacy = this.legacyV1Panes.get(hostId);
          if (legacy !== undefined) {
            for (const paneId of legacy) {
              if (this.chats.get(hostId)?.has(paneId)) this.markPaneDirty(hostId, paneId);
            }
            this.legacyV1Panes.delete(hostId);
          }
        }
      }

      const dirtyPaneSet = this.dirtyPanes.get(hostId);
      if (dirtyPaneSet !== undefined) {
        for (const paneId of Array.from(dirtyPaneSet)) {
          if (this.syncEpoch !== epoch) return;
          if (this.hostFence(hostId) !== fence) break;
          const key = paneKey(hostId, paneId);
          const last = this.paneWrittenAt.get(key);
          if (last !== undefined && now - last < cacheWriteEveryMs) continue;
          const version = this.paneVersions.get(key);
          const timeline = this.chats.get(hostId)?.get(paneId);
          if (version === undefined || timeline === undefined) {
            dirtyPaneSet.delete(paneId);
            continue;
          }
          redact ??= this.redactor?.() ?? this.redact;
          const sessionKey = this.paneSessionKeys.get(key) ?? paneCacheSessionKey(this.topologies.get(hostId) ?? this.loaded.get(hostId)?.topology, paneId);
          const text = paneFileText(paneId, timeline, redact, sessionKey);
          if (text === null) {
            dirtyPaneSet.delete(paneId);
            continue;
          }
          const file = LaunchCache.paneFileOf(hostId, paneId);
          const canCommit = (): boolean => this.syncEpoch === epoch && this.hostFence(hostId) === fence && this.paneVersions.get(key) === version;
          try {
            if (this.files.writeAsync !== undefined) {
              await this.files.writeAsync(file, text, canCommit);
            } else {
              await Promise.resolve();
              if (canCommit()) this.files.write(file, text);
            }
            if (this.syncEpoch !== epoch) return;
            if (this.hostFence(hostId) !== fence) break;
            this.paneWrittenAt.set(key, now);
            if (this.paneVersions.get(key) === version) dirtyPaneSet.delete(paneId);
          } catch {
            if (this.syncEpoch === epoch && this.hostFence(hostId) === fence) this.paneWrittenAt.set(key, now);
          }
        }
        if (this.hostFence(hostId) === fence && dirtyPaneSet.size === 0) this.dirtyPanes.delete(hostId);
      }

      if (this.hostFence(hostId) !== fence) continue;
      if (this.dirtyHosts.has(hostId)) {
        if (this.syncEpoch !== epoch) return;
        const last = this.hostWrittenAt.get(hostId);
        if (last !== undefined && now - last < cacheWriteEveryMs) continue;
        const version = this.hostVersions.get(hostId);
        if (version === undefined) {
          this.dirtyHosts.delete(hostId);
          continue;
        }
        const order = Array.from(this.paneOrder.get(hostId) ?? []);
        const file = LaunchCache.fileOf(hostId);
        const text = hostIndexFileText(this.topologies.get(hostId) ?? null, order);
        const canCommit = (): boolean => this.syncEpoch === epoch && this.hostFence(hostId) === fence && this.hostVersions.get(hostId) === version;
        try {
          if (this.files.writeAsync !== undefined) {
            await this.files.writeAsync(file, text, canCommit);
          } else {
            await Promise.resolve();
            if (canCommit()) this.files.write(file, text);
          }
          if (this.syncEpoch !== epoch) return;
          if (this.hostFence(hostId) !== fence) continue;
          this.hostWrittenAt.set(hostId, now);
          if (this.hostVersions.get(hostId) === version) {
            this.dirtyHosts.delete(hostId);
            this.persistedPanes.set(hostId, new Set(order));
          }
        } catch {
          if (this.syncEpoch === epoch && this.hostFence(hostId) === fence) this.hostWrittenAt.set(hostId, now);
        }
      }
    }
  }

  /** The 10 s writer. */
  start(): void {
    this.stop();
    this.timer = setInterval(() => void this.flush(), cacheWriteEveryMs);
  }

  stop(): void {
    if (this.timer !== null) clearInterval(this.timer);
    this.timer = null;
  }
}
