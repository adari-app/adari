// A pane switch shows its Chat at once. The chats
// of the panes you opened last are kept, their feeds paused (a `ChatShelf`,
// bounded by count and by bytes); panes the sidebar shows needing you, working,
// or recently finished are warmed in the background, at most four at once and
// never more than one warming read in flight per machine (`ChatWarmGate`,
// `WarmingReader`, `warmPlan`). A port of HerdrKit's ChatShelf.swift.

import { isTranscriptStoreReading, type CursorContext, type TranscriptStoreReading } from "./cursor-store";
import {
  isTranscriptIdentityReading,
  isTranscriptWatching,
  type FeedSession,
  type TranscriptFileReader,
  type TranscriptIdentityRead,
  type TranscriptReadOptions,
  type TranscriptWatch,
  type TranscriptWatchSink,
} from "./feed";
import { isFolderListing, type TranscriptFolderListing } from "./subagent-steps";
import type { ChatEarlierHistory, ChatItem, ChatRowFile, ChatRunningWork, ChatTimeline, ChatTurn, RunningSubagents } from "./model";

/** The one on show and the last seven before it: eight panes. */
export const defaultShelfCapacity = 7;
/**
 * 24 MB of timelines (`approximateBytes`): about a dozen long chats' worth (a 200-item timeline is a few
 * hundred KB, one full of diffs and outputs a few MB), small beside the app's memory.
 */
export const defaultShelfByteBudget = 24 * 1_024 * 1_024;

/** Entries by key, the least recently put first out: at most `capacity` of them and `byteBudget` bytes. */
export class ChatShelf<T> {
  readonly capacity: number;
  readonly byteBudget: number;
  private order: string[] = [];
  private readonly entries = new Map<string, { entry: T; bytes: number }>();

  constructor(capacity: number = defaultShelfCapacity, byteBudget: number = defaultShelfByteBudget) {
    this.capacity = Math.max(0, capacity);
    this.byteBudget = Math.max(0, byteBudget);
  }

  get count(): number {
    return this.order.length;
  }

  get bytes(): number {
    let total = 0;
    for (const held of this.entries.values()) total += held.bytes;
    return total;
  }

  /** The keys, the least recently put first. */
  get keys(): readonly string[] {
    return this.order;
  }

  has(key: string): boolean {
    return this.entries.has(key);
  }

  peek(key: string): T | undefined {
    return this.entries.get(key)?.entry;
  }

  /**
   * Keeps `entry` as the newest; returns what had to go for it, the least recently put first (a replaced
   * entry of the same key too, and the entry itself when it alone is over the budget).
   */
  put(key: string, entry: T, bytes: number): T[] {
    const gone: T[] = [];
    const old = this.take(key);
    if (old !== undefined) gone.push(old);
    this.order.push(key);
    this.entries.set(key, { entry, bytes: Math.max(0, bytes) });
    return [...gone, ...this.trim()];
  }

  /** Takes the entry out (undefined: not kept). */
  take(key: string): T | undefined {
    const held = this.entries.get(key);
    if (held === undefined) return undefined;
    this.entries.delete(key);
    this.order = this.order.filter((other) => other !== key);
    return held.entry;
  }

  /** A kept entry's size now; returns what had to go. */
  resize(key: string, bytes: number): T[] {
    const held = this.entries.get(key);
    if (held === undefined) return [];
    this.entries.set(key, { entry: held.entry, bytes: Math.max(0, bytes) });
    return this.trim();
  }

  /** Takes out every entry `matching` says; returns them. */
  removeAll(matching: (key: string, entry: T) => boolean): T[] {
    const keys = this.order.filter((key) => {
      const held = this.entries.get(key);
      return held !== undefined && matching(key, held.entry);
    });
    const gone: T[] = [];
    for (const key of keys) {
      const entry = this.take(key);
      if (entry !== undefined) gone.push(entry);
    }
    return gone;
  }

  private trim(): T[] {
    const gone: T[] = [];
    while (this.order.length > 0 && (this.order.length > this.capacity || this.bytes > this.byteBudget)) {
      const entry = this.take(this.order[0]!);
      if (entry !== undefined) gone.push(entry);
    }
    return gone;
  }
}

/** What the timeline holds, in characters of its text (messages, replies, tool rows, diffs, outputs). */
export function approximateBytes(timeline: ChatTimeline): number {
  let total = timeline.title?.length ?? 0;
  for (const pop of timeline.queuePopped ?? []) total += pop.content?.length ?? 0;
  for (const turn of timeline.turns) {
    total += 64;
    for (const item of turn.items) total += itemBytes(item);
  }
  return total;
}

function itemBytes(item: ChatItem): number {
  switch (item.type) {
    case "user":
      return 64 + item.value.text.length + item.value.attachments.reduce((sum, attachment) => sum + 64 + (attachment.path?.length ?? 0), 0);
    case "agentText":
    case "progress":
      return 64 + item.value.markdown.length;
    case "thinking":
      return 64 + item.value.text.length;
    case "notice":
      return 64;
    case "toolCall": {
      const call = item.value;
      let total = 128 + call.toolName.length + call.target.length + (call.resultSummary?.length ?? 0);
      const detail = call.detail;
      switch (detail.type) {
        case "none":
          break;
        case "diff":
          total += detail.diff.files.reduce((sum, file) => sum + file.length, 0);
          total += detail.diff.lines.reduce((sum, line) => sum + 16 + line.text.length, 0);
          break;
        case "bash":
          total += detail.bash.command.length + detail.bash.outputTail.reduce((sum, line) => sum + 16 + line.length, 0);
          break;
        case "search":
          total += detail.search.pattern.length + detail.search.files.reduce((sum, file) => sum + 16 + file.length, 0);
          break;
        case "plan":
          total += detail.steps.reduce((sum, step) => sum + 16 + step.text.length, 0);
          break;
        case "text":
          total += detail.text.length;
          break;
      }
      return total;
    }
    // A turn's subagents row and another session's message, charged by their text.
    case "agents":
      return (
        64 +
        item.value.agents.reduce(
          (sum, agent) =>
            sum + 128 + agent.description.length + (agent.type?.length ?? 0) + (agent.name?.length ?? 0) + (agent.prompt?.length ?? 0) + (agent.report?.length ?? 0),
          0,
        )
      );
    case "agentMessage":
      return 64 + (item.value.from?.length ?? 0) + item.value.text.length;
  }
}

/** One warming read in flight per machine: warming feeds' reads (and sizes and lookups) on one machine wait their turn, and yield while an active visible chat on that host is catching up. */
export class ChatWarmGate {
  private readonly busy = new Set<string>();
  private readonly priorityHosts = new Set<string>();
  private readonly waiting = new Map<string, { readonly owner: object | null; readonly enter: (gated: boolean) => void }[]>();

  /** Marks whether an active visible chat on `host` is catching up so background warming reads yield until it completes. */
  setPriorityHost(host: string, active: boolean): void {
    const had = this.priorityHosts.has(host);
    if (had === active) return;
    if (active) {
      this.priorityHosts.add(host);
      return;
    }
    this.priorityHosts.delete(host);
    if (!this.busy.has(host)) {
      this.dispatchNext(host);
    }
  }

  /** Runs `operation` when no other warming read is in flight on `host` and no active visible chat is catching up; `owner`'s wait ends early on `release(owner)`. */
  async run<T>(host: string, operation: () => Promise<T>, owner: object | null = null): Promise<T> {
    const gated = await this.enter(host, owner);
    try {
      return await operation();
    } finally {
      if (gated) this.leave(host);
    }
  }

  /** `owner` is on show now: its reads still waiting go at once, past the gate. */
  release(owner: object): void {
    // A map's entry may be deleted or set again while it is visited.
    for (const [host, queue] of this.waiting) {
      const mine = queue.filter((waiter) => waiter.owner === owner);
      if (mine.length === 0) continue;
      const rest = queue.filter((waiter) => waiter.owner !== owner);
      if (rest.length === 0) this.waiting.delete(host);
      else this.waiting.set(host, rest);
      for (const waiter of mine) waiter.enter(false);
    }
  }

  private enter(host: string, owner: object | null): Promise<boolean> {
    if (!this.busy.has(host) && !this.priorityHosts.has(host)) {
      this.busy.add(host);
      return Promise.resolve(true);
    }
    // Its turn is handed over once the host is neither busy nor prioritizing an active visible chat.
    return new Promise((resolve) => {
      const queue = this.waiting.get(host) ?? [];
      queue.push({ owner, enter: resolve });
      this.waiting.set(host, queue);
    });
  }

  private leave(host: string): void {
    this.busy.delete(host);
    if (this.priorityHosts.has(host)) return;
    this.dispatchNext(host);
  }

  private dispatchNext(host: string): void {
    if (this.busy.has(host) || this.priorityHosts.has(host)) return;
    const queue = this.waiting.get(host);
    const next = queue?.shift();
    if (next === undefined) return;
    if (queue!.length === 0) this.waiting.delete(host);
    this.busy.add(host);
    next.enter(true);
  }
}

/** Ordinary tail window budget for background warming reads (512 KiB). */
export const warmingTailBytes = 512 * 1_024;

/**
 * A transcript reader whose reads go through the machine's gate while it warms, each one nobody waits on
 * (`background: "warming"`); once on show (`warming = false`) straight through, as the feed asks them.
 */
export class WarmingReader<S extends FeedSession = FeedSession> implements TranscriptFileReader<S>, TranscriptStoreReading, TranscriptFolderListing {
  private warms: boolean;

  /**
   * The base reader's read with identity (size, inode and bytes in one relay
   * frame), through the gate as every read; present only when the base has one (an SFTP/exec reader stays
   * without it, so the feed asks the size, then reads).
   */
  declare readonly readWithIdentity?: (path: string, offset: number, maxBytes: number, options?: TranscriptReadOptions) => Promise<TranscriptIdentityRead | null>;

  constructor(
    readonly base: TranscriptFileReader<S>,
    readonly host: string,
    private readonly gate: ChatWarmGate,
    warming = true,
  ) {
    this.warms = warming;
    if (isTranscriptIdentityReading(base)) {
      this.readWithIdentity = (path, offset, maxBytes, options) =>
        this.through(() => {
          const lane = this.lane(options);
          const cappedMax = this.warms && lane?.tail !== undefined ? Math.min(maxBytes, lane.tail) : maxBytes;
          return base.readWithIdentity(path, offset, cappedMax, lane);
        });
    }
  }

  get warming(): boolean {
    return this.warms;
  }

  /** On show (false): its reads go straight through, those waiting at the gate too. */
  set warming(warming: boolean) {
    this.warms = warming;
    if (!warming) this.gate.release(this);
  }

  private through<T>(operation: () => Promise<T>): Promise<T> {
    return this.warms ? this.gate.run(this.host, operation, this) : operation();
  }

  /**
   * A read's options as it goes: while warming, one nobody waits on (asked when it leaves the gate), in ordinary frames
   * (a warming chat's read never takes the larger frames of a chat on show's read back, and its initial omit tail stays
   * within the ordinary 512 KiB budget).
   */
  private lane(options: TranscriptReadOptions | undefined): TranscriptReadOptions | undefined {
    if (!this.warms) return options;
    const { larger: _larger, ...rest } = options ?? {};
    const tail = rest.tail === undefined ? undefined : Math.min(rest.tail, warmingTailBytes);
    const plainTail = rest.plainTail === undefined ? undefined : Math.min(rest.plainTail, warmingTailBytes);
    return {
      ...rest,
      ...(tail === undefined ? {} : { tail }),
      ...(plainTail === undefined ? {} : { plainTail }),
      background: "warming",
    };
  }

  locate(session: S): Promise<string | null> {
    return this.through(() => this.base.locate(session));
  }

  size(path: string): Promise<number> {
    return this.through(() => this.base.size(path));
  }

  read(path: string, offset: number, maxBytes: number, options?: TranscriptReadOptions): Promise<Uint8Array> {
    return this.through(() => {
      const lane = this.lane(options);
      return lane === undefined ? this.base.read(path, offset, maxBytes) : this.base.read(path, offset, maxBytes, lane);
    });
  }

  /** A folder's names through the gate too (a base without a listing lists none). */
  list(folder: string): Promise<readonly string[]> {
    const base = this.base;
    if (!isFolderListing(base)) return Promise.reject(new Error("this machine's reader lists no folders"));
    return this.through(() => base.list(folder));
  }

  /** A Cursor store's revision and ring, from the base reader (no read of their own). */
  storeRevision(path: string): Promise<number> {
    return isTranscriptStoreReading(this.base) ? this.base.storeRevision(path) : Promise.resolve(0);
  }

  /** The base reader's watch once on show (a warming feed polls through the gate instead). */
  watch(path: string, offset: number, sink: TranscriptWatchSink): Promise<TranscriptWatch | null> {
    return this.warms || !isTranscriptWatching(this.base) ? Promise.resolve(null) : this.base.watch(path, offset, sink);
  }

  storeContext(path: string): Promise<CursorContext | null> {
    return isTranscriptStoreReading(this.base) ? this.base.storeContext(path) : Promise.resolve(null);
  }
}

/** At most this many warm at once. */
export const warmLimit = 4;

/** Warming candidate priority buckets: needs_you -> working -> most recently active done. */
export type WarmCandidateStatus = "needs_you" | "working" | "done";

export interface WarmCandidate {
  readonly key: string;
  readonly status: WarmCandidateStatus;
  /** Activity timestamp/sequence used to order `done` panes most-recent first. */
  readonly activityAt?: number;
}

const warmRank: Readonly<Record<WarmCandidateStatus, number>> = {
  needs_you: 0,
  working: 1,
  done: 2,
};

/** Orders warming candidates: needs_you -> working -> most recently active done (stable on ties). */
export function orderWarmCandidates(candidates: readonly WarmCandidate[]): string[] {
  return candidates
    .map((candidate, index) => ({ candidate, index }))
    .sort((a, b) => {
      const rankDiff = warmRank[a.candidate.status] - warmRank[b.candidate.status];
      if (rankDiff !== 0) return rankDiff;
      if (a.candidate.status === "done") {
        const actDiff = (b.candidate.activityAt ?? 0) - (a.candidate.activityAt ?? 0);
        if (actDiff !== 0) return actDiff;
      }
      return a.index - b.index;
    })
    .map(({ candidate }) => candidate.key);
}

/**
 * Which panes to warm: prioritized needs_you -> working -> most recently active done,
 * not on show, not kept already, not warming; at most `limit` warming at once.
 */
export function warmPlan(
  candidates: readonly string[],
  shown: ReadonlySet<string>,
  kept: ReadonlySet<string>,
  warming: ReadonlySet<string>,
  limit: number = warmLimit,
): string[] {
  const room = Math.max(0, limit - warming.size);
  const picked: string[] = [];
  if (room === 0) return picked;
  for (const key of candidates) {
    if (shown.has(key) || kept.has(key) || warming.has(key) || picked.includes(key)) continue;
    picked.push(key);
    if (picked.length === room) break;
  }
  return picked;
}

// MARK: - Incremental tail-turn IPC patches and turn identity helpers

/** Minimum unchanged prefix turn count before main emits a compact tailPatch instead of the full turn array. */
export const tailPatchMinPrefix = 8;

/**
 * Compact incremental update for a live streaming tick when an unchanged prefix of turns stays intact
 * and only the last turn changed or new turns appended at the tail.
 */
export interface ChatTailPatch {
  /** Non-empty full-snapshot epoch for this pane/session/follow. */
  readonly epoch: string;
  /** Number of unchanged prefix turns preserved from the renderer's current timeline. */
  readonly basePrefixCount: number;
  /** ID of turn at index `basePrefixCount - 1` (empty when `basePrefixCount === 0`). */
  readonly lastPrefixTurnId: string;
  /** Deterministic content revision fingerprint of turn at index `basePrefixCount - 1`. */
  readonly lastPrefixTurnRevision: string;
  /** Deterministic content hash covering every turn in `0..<basePrefixCount`. */
  readonly prefixHash: string;
  /** Replacement turns starting at index `basePrefixCount`. */
  readonly tailTurns: readonly ChatTurn[];
  /** Updated timeline metadata. */
  readonly queuePopped?: ChatTimeline["queuePopped"];
  readonly title: string | null;
  readonly earlier: ChatEarlierHistory;
  readonly newerWaiting: boolean;
  readonly hiddenRunning?: RunningSubagents;
  readonly running?: readonly ChatRunningWork[];
  readonly rowFile?: ChatRowFile;
}

/** Deep value equality for plain JSON-like item payloads (attachments, tool details, subagents). */
function sameValue(a: unknown, b: unknown): boolean {
  if (Object.is(a, b)) return true;
  if (a === null || b === null || typeof a !== "object" || typeof b !== "object") return false;
  if (Array.isArray(a) || Array.isArray(b)) {
    if (!Array.isArray(a) || !Array.isArray(b) || a.length !== b.length) return false;
    for (let i = 0; i < a.length; i += 1) {
      if (!sameValue(a[i], b[i])) return false;
    }
    return true;
  }
  const left = a as Record<string, unknown>;
  const right = b as Record<string, unknown>;
  const leftKeys = Object.keys(left);
  const rightKeys = Object.keys(right);
  if (leftKeys.length !== rightKeys.length) return false;
  for (const key of leftKeys) {
    if (!Object.prototype.hasOwnProperty.call(right, key) || !sameValue(left[key], right[key])) return false;
  }
  return true;
}

/** Whether two timeline items hold identical data so the earlier reference can be reused. */
export function sameChatItem(a: ChatItem, b: ChatItem): boolean {
  if (a === b) return true;
  if (a.type !== b.type || a.value.id !== b.value.id || a.value.time !== b.value.time) return false;
  switch (a.type) {
    case "user": {
      const other = (b as Extract<ChatItem, { type: "user" }>).value;
      return a.value.text === other.text && sameValue(a.value.attachments, other.attachments);
    }
    case "agentText":
    case "progress": {
      const other = (b as Extract<ChatItem, { type: "agentText" | "progress" }>).value;
      return a.value.markdown === other.markdown;
    }
    case "thinking": {
      const other = (b as Extract<ChatItem, { type: "thinking" }>).value;
      return a.value.text === other.text && a.value.finishedAt === other.finishedAt && a.value.streaming === other.streaming;
    }
    case "notice": {
      const other = (b as Extract<ChatItem, { type: "notice" }>).value;
      return a.value.kind === other.kind;
    }
    case "agentMessage": {
      const other = (b as Extract<ChatItem, { type: "agentMessage" }>).value;
      return a.value.kind === other.kind && a.value.from === other.from && a.value.text === other.text;
    }
    case "agents": {
      const other = (b as Extract<ChatItem, { type: "agents" }>).value;
      return sameValue(a.value.agents, other.agents);
    }
    case "toolCall": {
      const other = (b as Extract<ChatItem, { type: "toolCall" }>).value;
      return (
        a.value.state === other.state &&
        a.value.toolName === other.toolName &&
        a.value.target === other.target &&
        a.value.resultSummary === other.resultSummary &&
        a.value.finishedAt === other.finishedAt &&
        a.value.moreCalls === other.moreCalls &&
        a.value.isUserShell === other.isUserShell &&
        a.value.program === other.program &&
        sameValue(a.value.kind, other.kind) &&
        sameValue(a.value.detail, other.detail) &&
        sameValue(a.value.task, other.task)
      );
    }
  }
}

/** Whether two turns hold identical header fields and items (checked tail-first for fast streaming exits). */
export function sameChatTurn(a: ChatTurn, b: ChatTurn): boolean {
  if (a === b) return true;
  if (
    a.id !== b.id ||
    a.isFinished !== b.isFinished ||
    a.isPartial !== b.isPartial ||
    a.startedAt !== b.startedAt ||
    a.lastEventAt !== b.lastEventAt ||
    a.endedAt !== b.endedAt ||
    a.reportedDuration !== b.reportedDuration ||
    a.items.length !== b.items.length
  ) {
    return false;
  }
  for (let i = a.items.length - 1; i >= 0; i -= 1) {
    if (!sameChatItem(a.items[i]!, b.items[i]!)) return false;
  }
  return true;
}

/** Reuses unchanged item references inside a turn that grew or changed (so memoized rows skip work). */
export function reuseChatTurnItems(previous: ChatTurn, next: ChatTurn): ChatTurn {
  if (previous.items.length === 0 || next.items.length === 0) return next;
  const byId = new Map<string, ChatItem>();
  for (const item of previous.items) byId.set(item.value.id, item);
  let reusedAny = false;
  const items = next.items.map((item) => {
    const old = byId.get(item.value.id);
    if (old !== undefined && sameChatItem(old, item)) {
      reusedAny = true;
      return old;
    }
    return item;
  });
  return reusedAny ? { ...next, items } : next;
}

/** Dual 32-bit FNV-1a streaming hasher for deterministic content fingerprints without JSON allocation. */
class ContentHasher {
  private h1 = 0x811c9dc5;
  private h2 = 0x050c5d1f;

  feedByte(byte: number): void {
    this.h1 = Math.imul(this.h1 ^ (byte & 0xff), 0x01000193) >>> 0;
    this.h2 = Math.imul(this.h2 ^ ((byte ^ 0x5a) & 0xff), 0x85ebca6b) >>> 0;
  }

  feedString(value: string): void {
    this.feedByte(0x73);
    this.feedInt(value.length);
    for (let i = 0; i < value.length; i += 1) {
      const code = value.charCodeAt(i);
      this.h1 = Math.imul(this.h1 ^ (code & 0xff), 0x01000193) >>> 0;
      this.h1 = Math.imul(this.h1 ^ (code >>> 8), 0x01000193) >>> 0;
      this.h2 = Math.imul(this.h2 ^ (code & 0xff), 0x85ebca6b) >>> 0;
      this.h2 = Math.imul(this.h2 ^ ((code >>> 8) ^ 0x3c), 0x85ebca6b) >>> 0;
    }
  }

  feedInt(value: number): void {
    this.feedByte(0x69);
    const v = value | 0;
    this.feedByte(v & 0xff);
    this.feedByte((v >>> 8) & 0xff);
    this.feedByte((v >>> 16) & 0xff);
    this.feedByte((v >>> 24) & 0xff);
  }

  feedBool(value: boolean): void {
    this.feedByte(value ? 0x31 : 0x30);
  }

  feedNumberOrNull(value: number | null | undefined): void {
    if (value === null || value === undefined) {
      this.feedByte(0x6e);
      return;
    }
    this.feedString(String(value));
  }

  feedValue(value: unknown): void {
    if (value === null) {
      this.feedByte(0x6e);
      return;
    }
    if (value === undefined) {
      this.feedByte(0x75);
      return;
    }
    switch (typeof value) {
      case "boolean":
        this.feedBool(value);
        return;
      case "number":
      case "bigint":
        this.feedByte(0x64);
        this.feedString(String(value));
        return;
      case "string":
        this.feedString(value);
        return;
      case "object": {
        if (Array.isArray(value)) {
          this.feedByte(0x5b);
          this.feedInt(value.length);
          for (let i = 0; i < value.length; i += 1) this.feedValue(value[i]);
          this.feedByte(0x5d);
          return;
        }
        this.feedByte(0x7b);
        const record = value as Record<string, unknown>;
        const keys = Object.keys(record).sort();
        this.feedInt(keys.length);
        for (const key of keys) {
          this.feedString(key);
          this.feedValue(record[key]);
        }
        this.feedByte(0x7d);
        return;
      }
      default:
        this.feedByte(0x3f);
    }
  }

  digest(): string {
    return `${this.h1.toString(16).padStart(8, "0")}${this.h2.toString(16).padStart(8, "0")}`;
  }
}

/** Memoized content revision per immutable ChatTurn object so unchanged prefix turns are not re-hashed on every tick. */
const turnRevisionCache = new WeakMap<ChatTurn, string>();

/** Deterministic content hash covering every header field and every item inside `turn`. */
export function turnRevision(turn: ChatTurn): string {
  const cached = turnRevisionCache.get(turn);
  if (cached !== undefined) return cached;
  const hash = new ContentHasher();
  hash.feedString(turn.id);
  hash.feedBool(turn.isFinished);
  hash.feedBool(turn.isPartial);
  hash.feedNumberOrNull(turn.startedAt);
  hash.feedNumberOrNull(turn.lastEventAt);
  hash.feedNumberOrNull(turn.endedAt);
  hash.feedNumberOrNull(turn.reportedDuration);
  hash.feedInt(turn.items.length);
  for (const item of turn.items) {
    hash.feedString(item.type);
    hash.feedString(item.value.id);
    hash.feedNumberOrNull(item.value.time);
    switch (item.type) {
      case "user":
        hash.feedString(item.value.text);
        hash.feedValue(item.value.attachments);
        break;
      case "agentText":
      case "progress":
        hash.feedString(item.value.markdown);
        break;
      case "thinking":
        hash.feedString(item.value.text);
        hash.feedNumberOrNull(item.value.finishedAt);
        hash.feedBool(item.value.streaming === true);
        break;
      case "notice":
        hash.feedString(item.value.kind);
        break;
      case "agentMessage":
        hash.feedString(item.value.kind);
        hash.feedValue(item.value.from);
        hash.feedString(item.value.text);
        break;
      case "agents":
        hash.feedValue(item.value.agents);
        break;
      case "toolCall":
        hash.feedString(item.value.state);
        hash.feedString(item.value.toolName);
        hash.feedString(item.value.target);
        hash.feedValue(item.value.resultSummary);
        hash.feedNumberOrNull(item.value.finishedAt);
        hash.feedInt(item.value.moreCalls);
        hash.feedBool(item.value.isUserShell);
        hash.feedValue(item.value.program);
        hash.feedValue(item.value.kind);
        hash.feedValue(item.value.detail);
        hash.feedValue(item.value.task);
        break;
    }
  }
  const revision = `${turn.items.length}:${hash.digest()}`;
  turnRevisionCache.set(turn, revision);
  return revision;
}

/** Deterministic content hash across the prefix turns `0..<count`. */
export function prefixRevisionHash(turns: readonly ChatTurn[], count: number): string {
  const hash = new ContentHasher();
  hash.feedInt(count);
  for (let i = 0; i < count; i += 1) {
    const turn = turns[i]!;
    hash.feedString(turn.id);
    hash.feedString(turnRevision(turn));
  }
  return hash.digest();
}

/**
 * Computes a compact `ChatTailPatch` when `next` shares an unchanged prefix of at least `minPrefix`
 * turns with `previous` and only modifies the last turn or appends new turns. Returns null when a full
 * timeline snapshot should be emitted instead.
 */
export function buildTailPatch(
  previous: readonly ChatTurn[],
  next: ChatTimeline,
  epoch: string,
  minPrefix: number = tailPatchMinPrefix,
): ChatTailPatch | null {
  if (epoch.length === 0 || previous.length === 0 || next.turns.length === 0) return null;
  const limit = Math.min(previous.length, next.turns.length);
  let prefix = 0;
  while (prefix < limit && sameChatTurn(previous[prefix]!, next.turns[prefix]!)) {
    prefix += 1;
  }
  // Only patch when all turns before the previous tail stayed intact (last-turn edit or append).
  if (prefix < minPrefix || prefix < previous.length - 1) return null;
  // Hash from `previous` (identical to `next.turns` for 0..<prefix and preserved by reference across ticks).
  const anchor = previous[prefix - 1]!;
  return {
    epoch,
    basePrefixCount: prefix,
    lastPrefixTurnId: anchor.id,
    lastPrefixTurnRevision: turnRevision(anchor),
    prefixHash: prefixRevisionHash(previous, prefix),
    tailTurns: next.turns.slice(prefix),
    title: next.title,
    earlier: next.earlier,
    newerWaiting: next.newerWaiting,
    ...(next.queuePopped === undefined ? {} : { queuePopped: next.queuePopped }),
    ...(next.hiddenRunning === undefined ? {} : { hiddenRunning: next.hiddenRunning }),
    ...(next.running === undefined ? {} : { running: next.running }),
    ...(next.rowFile === undefined ? {} : { rowFile: next.rowFile }),
  };
}

/**
 * Verifies and applies `patch` onto `previous`. Returns null on any prefix, content-hash, or epoch mismatch so
 * the caller can trigger a full snapshot resync instead of stitching divergent turns.
 */
export function applyTailPatch(
  previous: ChatTimeline | null,
  previousEpoch: string | undefined,
  patch: ChatTailPatch,
): ChatTimeline | null {
  if (previous === null) return null;
  if (patch.epoch.length === 0 || previousEpoch === undefined || previousEpoch !== patch.epoch) return null;
  if (patch.basePrefixCount < 0 || previous.turns.length < patch.basePrefixCount) return null;
  if (patch.basePrefixCount > 0) {
    const anchor = previous.turns[patch.basePrefixCount - 1];
    if (anchor === undefined || anchor.id !== patch.lastPrefixTurnId || turnRevision(anchor) !== patch.lastPrefixTurnRevision) {
      return null;
    }
  }
  if (prefixRevisionHash(previous.turns, patch.basePrefixCount) !== patch.prefixHash) return null;
  const prevTailById = new Map<string, ChatTurn>();
  for (let i = patch.basePrefixCount; i < previous.turns.length; i += 1) {
    const turn = previous.turns[i]!;
    prevTailById.set(turn.id, turn);
  }
  const reconciledTail = patch.tailTurns.map((turn) => {
    const old = prevTailById.get(turn.id);
    if (old !== undefined && sameChatTurn(old, turn)) return old;
    return old !== undefined ? reuseChatTurnItems(old, turn) : turn;
  });
  const turns =
    reconciledTail.length === 0 && patch.basePrefixCount === previous.turns.length
      ? previous.turns
      : [...previous.turns.slice(0, patch.basePrefixCount), ...reconciledTail];
  return {
    turns,
    title: patch.title,
    earlier: patch.earlier,
    newerWaiting: patch.newerWaiting,
    ...(patch.queuePopped === undefined ? {} : { queuePopped: patch.queuePopped }),
    ...(patch.hiddenRunning === undefined ? {} : { hiddenRunning: patch.hiddenRunning }),
    ...(patch.running === undefined ? {} : { running: patch.running }),
    ...(patch.rowFile === undefined ? {} : { rowFile: patch.rowFile }),
  };
}
