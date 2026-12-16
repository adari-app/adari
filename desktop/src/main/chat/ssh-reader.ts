// Reads an SSH machine's agent transcripts for Chat, read only: one `/bin/sh`
// exec (the locator's command, src/shared/chat/locator.ts) finds the file, then
// SFTP gives its size and bounded reads from a byte offset (the follower's
// requests, src/shared/chat/follower.ts). Its own connection, opened on first
// use, so a slow read never holds up the command connection or a terminal;
// a failure or a missed deadline drops it and the next call reconnects. Each
// call's deadline starts before connecting and the SFTP setup; the client is
// kept as soon as it exists, so a deadline, close or a dropped connection ends
// it, also when its setup finishes late. An SFTP setup that throws fails the
// call at once.

import type { Client, ClientChannel, SFTPWrapper } from "ssh2";

import { type CursorContext, type TranscriptStoreReading } from "../../shared/chat/cursor-store";
import { isStorePath, StoreViews } from "../../shared/chat/stores"; // every store format's view (the registry)
import {
  TranscriptNotFoundError,
  type TranscriptFileReader,
  type TranscriptIdentityRead,
  type TranscriptIdentityReading,
  type LargerFrames,
  type TranscriptReadOptions,
  type TranscriptWatch,
  type TranscriptWatchSink,
  type TranscriptWatching,
} from "../../shared/chat/feed";
import { omitBytes, rebuildOmitted, relayFrameBytes, relayGrowthBytes, type BlobRange } from "../../shared/chat/blobs";
import {
  CancelledError,
  OutputCollector,
  type RemoteCommand,
  type RemoteCommandOutput,
  type RemoteCommandRunner,
} from "../../shared/remote-command";
import {
  claudeProjectSlug,
  isGrokSessionID,
  isValidSessionID,
  locateCommand,
  parseLocateOutput,
  transcriptSeatDirectories,
  type TranscriptSessionRef,
} from "../../shared/chat/locator";
import { maxListedNames, type TranscriptFolderListing } from "../../shared/chat/subagent-steps";
import type { ReadOnlyCommandRunner } from "../../shared/changes/reader";
import type { PinningHostKeyPolicy } from "../herdr/host-key-pinning";
import { connectSsh, disposeSshClient, execWakeProbe, type SshHostConfig } from "../herdr/ssh";
import {
  RelayRefusedError,
  RelayReplyError,
  relayReadChunkBytes,
  type RelayClient,
  type RelayLocateMatch,
  type RelayRead,
} from "../herdr/relay";
import { RequestTimedOutError, TransportError } from "../herdr/errors";
import { startCommandsOf, type StartCommandsSource } from "../start-commands";
import { slashReplyHoldMs } from "./slash-sends";

/** The locate command prints one path: more than this is not a path. */
export const maxLocateOutputBytes = 64 * 1_024;
/** No single read asks for more than this (the follower's largest is 8 MB plus a line). */
export const maxReadBytes = 16 * 1_024 * 1_024;
export const defaultOperationTimeoutMs = 20_000;
/** SFTP's "no such file" status (SSH_FX_NO_SUCH_FILE). */
const noSuchFile = 2;

/** One connection being set up or in use; SFTP opens lazily only when an SFTP operation needs it. */
interface Attempt {
  readonly client: Promise<Client>;
  isAuthenticated(): boolean;
  sftp(): Promise<SFTPWrapper>;
  /** Fails the setup if it has not finished and ends the client, now or when it arrives. */
  abort(reason: Error): void;
}

type RelayLocateMode = "newest" | "onlyOne" | "antigravity";

interface RelayLocateSpec {
  readonly patterns: readonly (readonly string[])[];
  readonly limit: number;
  readonly mode: RelayLocateMode;
}

interface LocateCacheEntry {
  readonly epoch: number;
  readonly path: string;
  ino: number | null;
}

const maxLocateCacheEntries = 256;
/** Formats whose located path can change without the old file disappearing (short->full promotion or onlyOne uniqueness). */
const uncachedLocateFormats = new Set<TranscriptSessionRef["format"]>([
  "antigravity",
  "pi",
  "omp",
  "copilot",
  "droid",
  "kimi",
  "gemini",
  "qwen",
]);

function sessionRefKey(ref: TranscriptSessionRef): string | null {
  if (ref.lookup.kind !== "id" || uncachedLocateFormats.has(ref.format)) return null;
  return JSON.stringify([ref.format, "id", ref.lookup.id]);
}

function relayLocateSpec(ref: TranscriptSessionRef): RelayLocateSpec | null {
  if (ref.lookup.kind === "folder") {
    if (ref.format !== "claude") return null;
    const slug = claudeProjectSlug(ref.lookup.folder);
    return {
      patterns: [
        [".claude", "projects", slug, "*.jsonl"],
        [".claude-seats", "*", "projects", slug, "*.jsonl"],
      ],
      limit: 16,
      mode: "newest",
    };
  }
  if (ref.lookup.kind !== "id" || !isValidSessionID(ref.lookup.id)) return null;
  const id = ref.lookup.id;
  switch (ref.format) {
    case "claude": {
      const file = `${id}.jsonl`;
      return {
        patterns: [
          [".claude", "projects", "*", file],
          [".claude-seats", "*", "projects", "*", file],
        ],
        limit: 16,
        mode: "newest",
      };
    }
    case "codex":
      return {
        patterns: [[".codex", "sessions", "*", "*", "*", `rollout-*-${id}.jsonl`]],
        limit: 16,
        mode: "newest",
      };
    case "grok":
      return {
        patterns: [[".grok", "sessions", "*", id, "updates.jsonl"]],
        limit: 16,
        mode: "newest",
      };
    case "cursor":
      return {
        patterns: [[".cursor", "chats", "*", id, "store.db"]],
        limit: 16,
        mode: "newest",
      };
    case "pi":
    case "omp":
      return {
        patterns: [[ref.format === "omp" ? ".omp" : ".pi", "agent", "sessions", "*", `*_${id}.jsonl`]],
        limit: 16,
        mode: "onlyOne",
      };
    case "copilot":
      return {
        patterns: [[".copilot", "session-state", id, "events.jsonl"]],
        limit: 16,
        mode: "onlyOne",
      };
    case "droid": {
      const file = `${id}.jsonl`;
      return {
        patterns: [
          [".factory", "sessions", "*", file],
          [".factory", "sessions", file],
        ],
        limit: 16,
        mode: "onlyOne",
      };
    }
    case "antigravity": {
      if (!isGrokSessionID(id)) return null;
      const base = [".gemini", "antigravity-cli", "brain", id, ".system_generated", "logs"];
      return {
        patterns: [
          [...base, "transcript_full.jsonl"],
          [...base, "transcript.jsonl"],
        ],
        limit: 4,
        mode: "antigravity",
      };
    }
    default:
      return null;
  }
}

function selectLocatedMatch(matches: readonly RelayLocateMatch[], ref: TranscriptSessionRef, mode: RelayLocateMode): RelayLocateMatch | null {
  let chosen: RelayLocateMatch | undefined;
  switch (mode) {
    case "newest":
      chosen = matches[0];
      break;
    case "onlyOne": {
      const first = matches[0];
      if (first === undefined) return null;
      const allSame = matches.every((entry) => entry.dev === first.dev && entry.ino === first.ino);
      chosen = allSame ? first : undefined;
      break;
    }
    case "antigravity": {
      const full = matches.find((entry) => entry.path.endsWith("/transcript_full.jsonl"));
      const short = matches.find((entry) => entry.path.endsWith("/transcript.jsonl"));
      chosen = full !== undefined && full.size > 0 ? full : (short ?? full);
      break;
    }
  }
  if (chosen === undefined) return null;
  const validated = parseLocateOutput(chosen.path, ref);
  return validated === null ? null : { ...chosen, path: validated };
}

export interface SshTranscriptReaderOptions {
  readonly startCommandsSource?: StartCommandsSource;
  readonly timeoutMs?: number;
  /** Opens the SSH client (a seam for the tests; the app uses connectSsh). */
  readonly connect?: (config: SshHostConfig, policy: PinningHostKeyPolicy) => Promise<Client>;
  /**
   * The command connection's relay while it is up (never opening one): sizes and reads are
   * one relay `read` each (1 trip; SFTP's stat, open, read and close are about 4), and Chat's watch rides it.
   * Absent or null: SFTP.
   */
  readonly relay?: () => Promise<RelayClient | null>;
}

/** `wire`'s answer, or RequestTimedOutError once `ms` passed (the request itself goes on). */
function answerBy<T>(wire: Promise<T>, ms: number): Promise<T> {
  let timer: NodeJS.Timeout | undefined;
  const deadline = new Promise<never>((_, reject) => {
    timer = setTimeout(() => reject(new RequestTimedOutError(Math.max(1, Math.floor(ms / 1000)))), ms);
  });
  wire.catch(() => undefined);
  return Promise.race([wire, deadline]).finally(() => clearTimeout(timer));
}

class OperationTimedOut extends Error {
  constructor(what: string, ms: number) {
    super(`${what} did not finish within ${Math.round(ms / 1000)} seconds`);
  }
}

const isNotFound = (error: unknown): boolean =>
  typeof error === "object" && error !== null && (error as { code?: unknown }).code === noSuchFile;

/** The most one relay `read` frame returns (docs/relay.md). */
const relayReadMaxBytes = relayFrameBytes;

/** A read nobody waits on (TranscriptReadOptions.background) goes as relay frames of at most this. */
export const backgroundFrameBytes = relayReadChunkBytes;

/**
 * Reads nobody waits on, on one machine: one at a time, its relay frames one after another (so one frame is in
 * flight), the chat on show's before a warming chat's, each kind in the order asked; a warming chat's read gives
 * the lane to the chat on show's between its frames. What is written meanwhile (a read the person waits on, a
 * pane's screen, Herdr's requests) waits behind that one frame at most, not behind megabytes of them.
 */
export class BackgroundLane {
  private busy = false;
  private readonly shown: (() => void)[] = [];
  private readonly warming: (() => void)[] = [];

  /** Runs `read` with the lane; it calls `between()` before each frame after its first. */
  async run<T>(kind: "shown" | "warming", read: (between: () => Promise<void>) => Promise<T>): Promise<T> {
    await this.enter(kind, false);
    try {
      return await read(async () => {
        if (kind !== "warming" || this.shown.length === 0) return;
        // The chat on show's read goes first; this one is next of the warming ones.
        this.leave();
        await this.enter(kind, true);
      });
    } finally {
      this.leave();
    }
  }

  private enter(kind: "shown" | "warming", first: boolean): Promise<void> {
    if (!this.busy) {
      this.busy = true;
      return Promise.resolve();
    }
    // Its turn is handed over by the one before (the lane stays busy).
    return new Promise((resolve) => {
      const queue = kind === "shown" ? this.shown : this.warming;
      if (first) queue.unshift(resolve);
      else queue.push(resolve);
    });
  }

  private leave(): void {
    const next = this.shown.shift() ?? this.warming.shift();
    if (next === undefined) this.busy = false;
    else next();
  }
}

/**
 * A read in frames whose file changed between them: another inode, or a size below one a frame before it gave
 * (cut short). Its bytes would be two versions of the file, so it is refused, as a failed read.
 */
export class RangeChangedError extends Error {
  constructor() {
    super("The transcript changed between the frames of one read");
    this.name = "RangeChangedError";
  }
}

/**
 * The next frame of a read in the lane with `left` bytes still to read: 512 KB, or what the chat on show's read back
 * may take while its saved chat is on show (`larger`, asked now), at most a relay frame's 4 MB.
 */
function frameLength(left: number, larger: LargerFrames | undefined): number {
  const allowed = larger === undefined ? 0 : larger.frame(left);
  return Math.min(left, allowed > backgroundFrameBytes ? Math.min(allowed, relayReadMaxBytes) : backgroundFrameBytes);
}

/**
 * The runs a frame larger than 512 KB left out, cut where 512 KB frames of the same read (from `from`) would have
 * cut them: a run put back or an image fetched later asks for each piece as after 512 KB frames, never for more.
 */
function ordinaryRuns(omitted: readonly BlobRange[], from: number): BlobRange[] {
  const out: BlobRange[] = [];
  for (const [start, length] of omitted) {
    for (let at = start; at < start + length; ) {
      const edge = from + (Math.floor((at - from) / backgroundFrameBytes) + 1) * backgroundFrameBytes;
      const end = Math.min(start + length, edge);
      out.push([at, end - at]);
      at = end;
    }
  }
  return out;
}

/** Whether a frame read after `before` is of the same file, no shorter (an append between them is fine). */
const sameFileAfter = (before: { readonly ino: number; readonly size: number }, next: { readonly ino: number; readonly size: number }): boolean =>
  next.ino === before.ino && next.size >= before.size;

/** Reads of one file one after another as one: the first's inode, the last's size, the bytes and runs in order. */
function joinedReads(parts: readonly TranscriptIdentityRead[]): TranscriptIdentityRead | null {
  if (parts.length <= 1) return parts[0] ?? null;
  const omitted = parts.flatMap((part) => part.omitted ?? []);
  const data = new Uint8Array(Buffer.concat(parts.map((part) => part.data)));
  return { size: parts.at(-1)!.size, ino: parts[0]!.ino, data, ...(omitted.length === 0 ? {} : { omitted }) };
}

/** A relay refusal that SFTP may still answer (a path the relay will not read, a frame it would not take). */
const sftpMayAnswer = (error: unknown): boolean => error instanceof RelayRefusedError && error.code !== "io";

/** A relay locate error that may fall back to the SSH exec locator (never on refused_path or bad_frame). */
const locateFallbackAllowed = (error: unknown): boolean => {
  if (error instanceof RelayRefusedError) {
    return error.code === "unsupported" || error.code === "unknown_op" || error.code === "incomplete";
  }
  return error instanceof TransportError;
};

export class SshTranscriptReader
  implements
    TranscriptFileReader<TranscriptSessionRef>,
    TranscriptFolderListing,
    ReadOnlyCommandRunner,
    RemoteCommandRunner,
    TranscriptStoreReading,
    TranscriptWatching,
    TranscriptIdentityReading
{
  private attempt: Attempt | null = null;
  private wakeInFlight = false;
  private connectionEpoch = 0;
  private trackedRelay: RelayClient | null = null;
  private readonly locateCache = new Map<string, LocateCacheEntry>();
  /**
   * Sessions kept in a store (Cursor, OpenCode and the other store formats) read as JSONL views (shared/chat/stores.ts),
   * each made on first use: their queries are read-only sqlite3 execs, their stamps SFTP stats, a document's read this reader's own.
   */
  private readonly stores = new StoreViews((entry) => ({
    query: (command, maxOutputBytes) => this.withClient(entry.activity, (client) => execBounded(client, command, maxOutputBytes)),
    stamp: (path) => this.fileStamp(path),
    notFound: (path) => new TranscriptNotFoundError(path),
    readFile: (path, offset, maxBytes) => this.fileRead(path, Math.max(0, Math.floor(offset)), Math.max(0, Math.min(Math.floor(maxBytes), maxReadBytes))),
  }));
  private closed = false;
  private readonly timeoutMs: number;
  private readonly startCommandsSource?: StartCommandsSource;
  private readonly connect: (config: SshHostConfig, policy: PinningHostKeyPolicy) => Promise<Client>;
  /** The relay, when this machine's command connection starts one (null: SFTP only). */
  private readonly relay: (() => Promise<RelayClient | null>) | null;
  /**
   * Relay contract v1.2: reads and watches ask the relay to leave base64 runs out (`omit`) and a
   * cold open reads its tail (`tail`). False once a relay refused `omit` or answered without `omitted` (an older
   * relay, which ignores fields it does not know): from then on it reads without them.
   */
  private omits = true;
  /** This machine's reads nobody waits on. */
  private readonly lane = new BackgroundLane();

  constructor(
    private readonly config: SshHostConfig,
    private readonly policy: PinningHostKeyPolicy,
    options: SshTranscriptReaderOptions = {},
  ) {
    this.startCommandsSource = options.startCommandsSource;
    this.timeoutMs = options.timeoutMs ?? defaultOperationTimeoutMs;
    this.connect = options.connect ?? ((config, policy) => connectSsh(config, policy));
    const relay = options.relay;
    this.relay = relay === undefined ? null : () => relay().catch(() => null);
  }

  private bumpConnectionEpoch(): void {
    this.connectionEpoch += 1;
    this.locateCache.clear();
  }

  private trackRelay(relay: RelayClient | null): void {
    if (relay === this.trackedRelay) return;
    if (this.trackedRelay !== null) this.bumpConnectionEpoch();
    this.trackedRelay = relay;
    if (relay !== null) {
      relay.onEnd(() => {
        if (this.trackedRelay === relay) {
          this.trackedRelay = null;
          this.bumpConnectionEpoch();
        }
      });
    }
  }

  private cacheLocate(key: string, epoch: number, path: string, ino: number | null): void {
    if (epoch !== this.connectionEpoch) return;
    this.locateCache.delete(key);
    if (this.locateCache.size >= maxLocateCacheEntries) {
      const oldest = this.locateCache.keys().next().value;
      if (oldest !== undefined) this.locateCache.delete(oldest);
    }
    this.locateCache.set(key, { epoch, path, ino });
  }

  private cachedLocate(key: string): string | null {
    const entry = this.locateCache.get(key);
    if (entry === undefined) return null;
    if (entry.epoch !== this.connectionEpoch) {
      this.locateCache.delete(key);
      return null;
    }
    // Refresh recency for LRU bound.
    this.locateCache.delete(key);
    this.locateCache.set(key, entry);
    return entry.path;
  }

  private invalidatePath(path: string): void {
    for (const [key, entry] of this.locateCache) {
      if (entry.path === path) this.locateCache.delete(key);
    }
  }

  private noteInode(path: string, ino: number): void {
    for (const [key, entry] of this.locateCache) {
      if (entry.path !== path) continue;
      if (entry.ino === null) entry.ino = ino;
      else if (entry.ino !== ino) this.locateCache.delete(key);
    }
  }

  /** `work` on the relay while it is up; null when it is not (or refused what SFTP may still answer). */
  private async onRelay<T>(work: (relay: RelayClient) => Promise<T>): Promise<{ value: T } | null> {
    if (this.closed || this.relay === null) return null;
    const relay = await this.relay();
    this.trackRelay(relay);
    if (relay === null) return null;
    try {
      return { value: await work(relay) };
    } catch (error) {
      if (sftpMayAnswer(error)) return null;
      throw error;
    }
  }

  /** Up to `length` bytes from `offset` in relay reads written at once (one trip), in order up to a short one. */
  private async relayRange(relay: RelayClient, path: string, offset: number, length: number): Promise<Uint8Array> {
    const asks: { at: number; length: number }[] = [];
    for (let at = 0; at < length; at += relayReadChunkBytes) asks.push({ at, length: Math.min(relayReadChunkBytes, length - at) });
    const answers = await Promise.all(asks.map((ask) => relay.read(path, offset + ask.at, ask.length, this.timeoutMs)));
    const parts: Uint8Array[] = [];
    for (const [index, answer] of answers.entries()) {
      if (answer === null) {
        this.invalidatePath(path);
        throw new TranscriptNotFoundError(path);
      }
      this.noteInode(path, answer.ino);
      parts.push(answer.data);
      // The end of the file (or what was asked after it no longer lines up: the next read asks from there).
      if (answer.data.length < asks[index]!.length) break;
    }
    return parts.length === 1 ? parts[0]! : new Uint8Array(Buffer.concat(parts));
  }

  /**
   * The file's growth from `offset`, pushed by the relay (grew, reset, gone); null while
   * the relay is not up (the feed polls instead). Cursor's store views are never watched.
   */
  async watch(path: string, offset: number, sink: TranscriptWatchSink): Promise<TranscriptWatch | null> {
    if (this.closed || this.relay === null || isStorePath(path)) return null;
    const relay = await this.relay();
    this.trackRelay(relay);
    if (relay === null || !relay.up) return null;
    // Client rule 7 (docs/relay.md): each `grew` is judged on its own bytes; rebuilt as a read is. The relay
    // client took only a `grew` that fits its watch; the rebuild is held to a
    // frame's 256 KB again before it allocates, and one that does not fit ends the watch (the feed reads instead).
    const omit = this.omits;
    const handle = relay.watch(
      path,
      offset,
      {
        grew: (at, size, data, omitted, ino) => {
          if (omitted === undefined) {
            if (omit) this.omits = false;
            if (ino !== undefined) this.noteInode(path, ino);
            if (ino === undefined) sink.grew(at, size, data);
            else sink.grew(at, size, data, undefined, ino);
            return;
          }
          const bytes = rebuildOmitted(at, data, omitted, relayGrowthBytes);
          if (bytes === null) {
            handle.close();
            sink.ended();
            return;
          }
          if (ino !== undefined) this.noteInode(path, ino);
          if (ino === undefined) {
            if (omitted.length === 0) sink.grew(at, size, bytes);
            else sink.grew(at, size, bytes, omitted);
          } else {
            sink.grew(at, size, bytes, omitted.length === 0 ? undefined : omitted, ino);
          }
        },
        reset: (_size, ino) => {
          this.noteInode(path, ino);
          sink.reset();
        },
        gone: () => {
          this.invalidatePath(path);
          sink.gone();
        },
        ended: () => sink.ended(),
        refused: (code) => {
          if (omit && code === "bad_frame") this.omits = false;
        },
      },
      omit ? omitBytes : undefined,
    );
    return { close: () => handle.close() };
  }

  /**
   * One relay `read` frame: the file's size and inode and up to `maxBytes` from
   * `offset` (at most the relay's 4 MiB); null while the relay is not up (the feed asks the size and reads
   * over SFTP) or for a Cursor store's view. TranscriptNotFoundError when the file is gone. One nobody waits on
   * (`background`) goes in this machine's lane as frames of 512 KB, joined up to a short one; RangeChangedError when
   * the file was replaced or cut between them. The chat on show's read back while its saved chat is on show
   * (`larger`, with `background: "shown"` only) takes each frame's size from the feed, asked before that frame; the
   * runs a larger frame leaves out are listed as 512 KB frames would list them (`ordinaryRuns`).
   */
  async readWithIdentity(path: string, offset: number, maxBytes: number, options: TranscriptReadOptions = {}): Promise<TranscriptIdentityRead | null> {
    if (isStorePath(path) || this.relay === null) return null;
    const max = Math.max(0, Math.min(Math.floor(maxBytes), relayReadMaxBytes));
    const from = Math.max(0, Math.floor(offset));
    const tail = options.tail === undefined ? undefined : Math.max(0, Math.min(Math.floor(options.tail), relayReadMaxBytes));
    const plainTail = options.plainTail === undefined ? undefined : Math.max(0, Math.min(Math.floor(options.plainTail), relayReadMaxBytes));
    const omit = options.omit === true;
    const kind = options.background;
    if (kind === undefined) return this.identityFrame(path, from, max, tail, omit, plainTail);
    // A tail read is one frame, as asked.
    if (tail !== undefined || max <= backgroundFrameBytes) return this.lane.run(kind, () => this.identityFrame(path, from, max, tail, omit, plainTail));
    const larger = kind === "shown" ? options.larger : undefined;
    return this.lane.run(kind, async (between) => {
      const parts: TranscriptIdentityRead[] = [];
      for (let at = from; at < from + max; ) {
        if (parts.length > 0) await between();
        const length = frameLength(from + max - at, larger);
        const part = await this.identityFrame(path, at, length, undefined, omit);
        // No relay now: the feed reads another way (what came is not kept).
        if (part === null) return null;
        // Another file, or this one cut short, since the frame before: no range of two versions.
        if (parts.length > 0 && !sameFileAfter(parts.at(-1)!, part)) {
          this.invalidatePath(path);
          throw new RangeChangedError();
        }
        parts.push(part.data.length > backgroundFrameBytes && part.omitted !== undefined ? { ...part, omitted: ordinaryRuns(part.omitted, from) } : part);
        at += part.data.length;
        if (part.data.length < length) break;
      }
      return joinedReads(parts);
    });
  }

  /** One relay `read` frame (readWithIdentity's), sent at once. */
  private async identityFrame(
    path: string,
    from: number,
    max: number,
    tail: number | undefined,
    omit: boolean,
    plainTail?: number,
  ): Promise<TranscriptIdentityRead | null> {
    const relayed = await this.onRelay(async (relay) => {
      // Relay v1.2, client rules 1 and 2: base64 runs left out, the bytes rebuilt in file offsets.
      if (omit && this.omits) {
        const omitted = await this.omitRead(relay, path, from, max, tail, plainTail);
        if (omitted !== undefined) return omitted;
      }
      if (tail !== undefined) {
        // A plain tail read: the size, then the read from where the tail starts.
        const sized = await relay.read(path, 0, 0, this.timeoutMs);
        if (sized === null) {
          this.invalidatePath(path);
          throw new TranscriptNotFoundError(path);
        }
        this.noteInode(path, sized.ino);
        const plain = omit && !this.omits ? (plainTail ?? tail) : tail;
        return this.tailFrom(relay, path, sized.size, plain);
      }
      const answer = await relay.read(path, from, max, this.timeoutMs);
      if (answer === null) {
        this.invalidatePath(path);
        throw new TranscriptNotFoundError(path);
      }
      this.noteInode(path, answer.ino);
      return { size: answer.size, ino: answer.ino, data: answer.data };
    });
    return relayed === null ? null : relayed.value;
  }

  /**
   * One `read` with `omit` (and `tail`): its kept bytes rebuilt into the file's (blobs.ts), the
   * runs listed; undefined when the relay refused the fields (bad_frame), answered a `tail` read with no offset,
   * or answered as an older relay does (no `omitted`) and nothing of it can stand: it reads without them from now
   * on. Any other reply it cannot describe is a failed read.
   */
  private async omitRead(
    relay: RelayClient,
    path: string,
    from: number,
    max: number,
    tail: number | undefined,
    plainTail?: number,
  ): Promise<TranscriptIdentityRead | undefined> {
    let answer: RelayRead | null;
    try {
      answer = await relay.read(path, from, tail ?? max, this.timeoutMs, { omit: omitBytes, ...(tail === undefined ? {} : { tail }) });
    } catch (error) {
      // Only a refused frame or a `tail` reply with no offset; any other reply it cannot describe
      // (no size, `omitted` not ranges) is a failed read, omit kept on.
      const refused = error instanceof RelayRefusedError && error.code === "bad_frame";
      const undescribed = tail !== undefined && error instanceof RelayReplyError && error.noOffset;
      if (!refused && !undescribed) throw error;
      this.omits = false;
      return undefined;
    }
    if (answer === null) {
      this.invalidatePath(path);
      throw new TranscriptNotFoundError(path);
    }
    this.noteInode(path, answer.ino);
    if (answer.omitted === undefined) {
      // An older relay: it ignored `omit` (its bytes are a plain read's) and `tail` (it read from the file's start).
      this.omits = false;
      if (tail === undefined) return { size: answer.size, ino: answer.ino, data: answer.data };
      return this.tailFrom(relay, path, answer.size, plainTail ?? tail);
    }
    // Held to what was asked (the relay client checked it too) before it allocates.
    const data = rebuildOmitted(answer.offset, answer.data, answer.omitted, tail ?? max);
    if (data === null) throw new RelayReplyError("the relay sent a read it could not describe");
    return { size: answer.size, ino: answer.ino, data, offset: answer.offset, omitted: answer.omitted };
  }

  /** A plain read of the last `tail` bytes of a file of `size` (said with its start). */
  private async tailFrom(relay: RelayClient, path: string, size: number, tail: number): Promise<TranscriptIdentityRead> {
    const start = Math.max(0, size - tail);
    const answer = await relay.read(path, start, tail, this.timeoutMs);
    if (answer === null) {
      this.invalidatePath(path);
      throw new TranscriptNotFoundError(path);
    }
    this.noteInode(path, answer.ino);
    return { size: answer.size, ino: answer.ino, data: answer.data, offset: start };
  }

  /** The current connection, or a new one being set up; SFTP opens lazily only when needed. */
  private linked(): Attempt {
    if (this.attempt !== null) return this.attempt;
    const attemptAbort = new AbortController();
    let client: Client | null = null;
    let authenticated = false;
    let aborted = false;
    let ended = false;
    let failClient: (reason: Error) => void = () => undefined;
    let sftpPromise: Promise<SFTPWrapper> | null = null;
    let failSftp: ((reason: Error) => void) | null = null;

    const endClientOnce = (): void => {
      attemptAbort.abort();
      if (ended || client === null) return;
      ended = true;
      disposeSshClient(client);
    };

    const clientPromise = new Promise<Client>((resolve, reject) => {
      failClient = reject;
      const attemptConfig = this.config.proxyJump ? { ...this.config, signal: attemptAbort.signal } : this.config;
      this.connect(attemptConfig, this.policy).then((connected) => {
        if (aborted) {
          attemptAbort.abort();
          disposeSshClient(connected);
          return;
        }
        client = connected;
        authenticated = true;
        const drop = (): void => {
          attemptAbort.abort();
          if (this.attempt === attempt) {
            this.attempt = null;
            this.bumpConnectionEpoch();
          }
        };
        connected.once("close", drop);
        connected.once("end", drop);
        connected.once("error", drop);
        resolve(connected);
      }, reject);
    });

    const attempt: Attempt = {
      client: clientPromise,
      isAuthenticated: () => authenticated,
      sftp: () => {
        if (sftpPromise !== null) return sftpPromise;
        sftpPromise = clientPromise.then(
          (connected) =>
            new Promise<SFTPWrapper>((resolve, reject) => {
              if (aborted) {
                reject(new Error("the transcript connection closed"));
                return;
              }
              failSftp = reject;
              let settled = false;
              const done = (error: Error | null, wrapper?: SFTPWrapper): void => {
                if (settled) return;
                settled = true;
                if (failSftp === reject) failSftp = null;
                connected.removeListener("error", onError);
                connected.removeListener("close", onGone);
                connected.removeListener("end", onGone);
                if (error !== null) {
                  reject(error);
                  attempt.abort(error);
                } else {
                  resolve(wrapper!);
                }
              };
              const onError = (error: Error): void => done(error);
              const onGone = (): void => done(new Error("the transcript connection closed"));
              connected.once("error", onError);
              connected.once("close", onGone);
              connected.once("end", onGone);
              try {
                connected.sftp((error, wrapper) => {
                  if (aborted) return;
                  if (error) {
                    done(error instanceof Error ? error : new Error(String(error)));
                    return;
                  }
                  done(null, wrapper);
                });
              } catch (error) {
                // ssh2 throws "Not connected" when the socket is already gone: the
                // setup fails now, with that error, and the abort ends the client once.
                done(error instanceof Error ? error : new Error(String(error)));
              }
            }),
        );
        sftpPromise.catch(() => undefined);
        return sftpPromise;
      },
      abort: (reason) => {
        if (this.attempt === attempt) {
          this.attempt = null;
          this.bumpConnectionEpoch();
        }
        if (aborted) return;
        aborted = true;
        failClient(reason);
        failSftp?.(reason);
        failSftp = null;
        endClientOnce();
      },
    };
    clientPromise.catch(() => attempt.abort(new Error("the transcript connection failed")));
    this.attempt = attempt;
    return attempt;
  }

  /** Runs an exec-only `work` on the SSH client under the deadline (never opens SFTP). */
  private async withClient<T>(what: string, work: (client: Client) => Promise<T>, timeoutMs: number = this.timeoutMs): Promise<T> {
    if (this.closed) throw new Error("the transcript reader is closed");
    const attempt = this.linked();
    let timer: NodeJS.Timeout | undefined;
    const deadline = new Promise<never>((_, reject) => {
      timer = setTimeout(() => {
        const missed = new OperationTimedOut(what, timeoutMs);
        attempt.abort(missed);
        reject(missed);
      }, timeoutMs);
    });
    try {
      return await Promise.race([attempt.client.then(work), deadline]);
    } finally {
      clearTimeout(timer);
    }
  }

  /** Runs an SFTP `work` on the link under the deadline, opening SFTP lazily on first use. */
  private async withSftpLink<T>(what: string, work: (sftp: SFTPWrapper) => Promise<T>, timeoutMs: number = this.timeoutMs): Promise<T> {
    if (this.closed) throw new Error("the transcript reader is closed");
    const attempt = this.linked();
    let timer: NodeJS.Timeout | undefined;
    const deadline = new Promise<never>((_, reject) => {
      timer = setTimeout(() => {
        const missed = new OperationTimedOut(what, timeoutMs);
        attempt.abort(missed);
        reject(missed);
      }, timeoutMs);
    });
    try {
      return await Promise.race([attempt.sftp().then(work), deadline]);
    } finally {
      clearTimeout(timer);
    }
  }

  async locate(ref: TranscriptSessionRef): Promise<string | null> {
    if (this.closed) throw new Error("the transcript reader is closed");
    if (ref.lookup.kind === "path") {
      const path = ref.lookup.path;
      try {
        await this.size(path);
        return path;
      } catch (error) {
        if (error instanceof TranscriptNotFoundError) return null;
        throw error;
      }
    }
    const seat = this.startCommandsSource && ["claude", "codex", "opencode", "kilo"].includes(ref.format)
      ? (await startCommandsOf(this.startCommandsSource)).seats?.[ref.format] : undefined;
    // The relay only locates under stock roots. A cached stock result must not mask a configured seat.
    const custom = transcriptSeatDirectories(ref.format, seat).length > 0;
    const cacheKey = custom ? null : sessionRefKey(ref);
    // Sync relay tracking before checking the cache so a reconnected relay bumps the epoch first.
    let relay: RelayClient | null = null;
    if (this.relay !== null) {
      relay = await this.relay();
      this.trackRelay(relay);
    }
    if (cacheKey !== null) {
      const hit = this.cachedLocate(cacheKey);
      if (hit !== null) return hit;
    }
    const epoch = this.connectionEpoch;
    const spec = custom ? null : relayLocateSpec(ref);
    if (spec !== null && relay !== null && relay.up && relay.supportsLocate) {
      try {
        const result = await relay.locate(spec.patterns, this.timeoutMs, spec.limit);
        if (!(spec.mode === "onlyOne" && result.truncated)) {
          const picked = selectLocatedMatch(result.matches, ref, spec.mode);
          if (picked !== null && cacheKey !== null) this.cacheLocate(cacheKey, epoch, picked.path, picked.ino);
          return picked?.path ?? null;
        }
      } catch (error) {
        if (!locateFallbackAllowed(error)) throw error;
      }
    }
    const command = locateCommand(ref, seat);
    if (command === null) return null;
    const output = await this.withClient("Finding the transcript", (client) => execOutput(client, command));
    const found = parseLocateOutput(output, ref);
    if (found !== null && cacheKey !== null) this.cacheLocate(cacheKey, epoch, found, null);
    return found;
  }

  /** A regular file's size and modification time as one string, or null when it is not there. */
  private fileStamp(path: string): Promise<string | null> {
    return this.withSftpLink(
      "Reading the Cursor chat's size",
      (sftp) =>
        new Promise<string | null>((resolve, reject) => {
          sftp.stat(path, (error, stats) => {
            if (error) {
              if (isNotFound(error)) resolve(null);
              else reject(error);
            } else if (!stats.isFile()) resolve(null);
            else resolve(`${stats.size}:${stats.mtime}`);
          });
        }),
    );
  }

  storeRevision(path: string): Promise<number> {
    return this.stores.of(path)?.storeRevision(path) ?? Promise.resolve(0);
  }

  storeContext(path: string): Promise<CursorContext | null> {
    return this.stores.of(path)?.storeContext(path) ?? Promise.resolve(null);
  }

  private evictingOnMissing<T>(path: string, work: Promise<T>): Promise<T> {
    return work.catch((error: unknown) => {
      if (error instanceof TranscriptNotFoundError) this.invalidatePath(path);
      throw error;
    });
  }

  size(path: string): Promise<number> {
    const store = this.stores.of(path);
    if (store !== null) return this.evictingOnMissing(path, store.size(path));
    // One relay read (its size) while the relay is up; SFTP's stat otherwise (relay off: at once).
    if (this.relay !== null) {
      return this.onRelay(async (relay) => {
        const answer = await relay.read(path, 0, 0, this.timeoutMs);
        if (answer === null) {
          this.invalidatePath(path);
          throw new TranscriptNotFoundError(path);
        }
        this.noteInode(path, answer.ino);
        return answer.size;
      }).then((relayed) => (relayed !== null ? relayed.value : this.sftpSize(path)));
    }
    return this.sftpSize(path);
  }

  private sftpSize(path: string): Promise<number> {
    return this.withSftpLink(
      "Reading the transcript's size",
      (sftp) =>
        new Promise<number>((resolve, reject) => {
          sftp.stat(path, (error, stats) => {
            if (error) {
              if (isNotFound(error)) {
                this.invalidatePath(path);
                reject(new TranscriptNotFoundError(path));
              } else {
                reject(error);
              }
            } else {
              resolve(stats.size);
            }
          });
        }),
    );
  }

  /**
   * The names directly inside `folder` (a session's subagents folder), read only
   * (one SFTP readdir, at most `maxListedNames`); TranscriptNotFoundError when it is missing.
   */
  list(folder: string): Promise<readonly string[]> {
    return this.withSftpLink(
      "Listing the subagents' transcripts",
      (sftp) =>
        new Promise<readonly string[]>((resolve, reject) => {
          sftp.readdir(folder, (error, entries) => {
            if (error) reject(isNotFound(error) ? new TranscriptNotFoundError(folder) : error);
            else resolve(entries.slice(0, maxListedNames).map((entry) => entry.filename).filter((name) => name !== "." && name !== ".." && !name.includes("/")));
          });
        }),
    );
  }

  /** A regular file's size (one SFTP stat, links followed), or null for a folder or any other kind; rejects when missing. */
  fileSize(path: string): Promise<number | null> {
    return this.withSftpLink(
      "Reading a command's size",
      (sftp) =>
        new Promise<number | null>((resolve, reject) => {
          sftp.stat(path, (error, stats) => {
            if (error) reject(isNotFound(error) ? new TranscriptNotFoundError(path) : error);
            else resolve(stats.isFile() ? stats.size : null);
          });
        }),
    );
  }

  /**
   * A regular file's first `max` bytes (at most a relay frame's) in one relay `read` while the relay is up: the relay
   * takes only a regular file whose real path is inside home, opened without waiting (a FIFO never blocks it), and
   * reads at most `max` bytes (docs/relay.md), the checks of a stat before a read. Null when the file is not there;
   * undefined while the relay is not up or for a store's view: the caller asks its stat, then reads, as before. A path
   * the relay refuses (a folder, a device, a path outside home) is asked here over SFTP alone: its stat, then, for a
   * regular file, its read (never the relay twice).
   *
   * `held` hears the relay request itself: this answer gives up at the reader's deadline, but the request stays out
   * until its reply comes (or the channel ends, or slashReplyHoldMs passes), and a caller counting what is on the wire
   * counts it until then.
   */
  async fileStart(path: string, max: number, held?: (wire: Promise<unknown>) => void): Promise<Uint8Array | null | undefined> {
    if (isStorePath(path) || this.relay === null || this.closed) return undefined;
    const relay = await this.relay();
    this.trackRelay(relay);
    if (relay === null) return undefined;
    const length = Math.max(0, Math.min(Math.floor(max), relayReadChunkBytes));
    try {
      if (held === undefined) return (await relay.read(path, 0, length, this.timeoutMs))?.data ?? null;
      const wire = relay.read(path, 0, length, Math.max(this.timeoutMs, slashReplyHoldMs));
      held(wire);
      return (await answerBy(wire, this.timeoutMs))?.data ?? null;
    } catch (error) {
      if (!sftpMayAnswer(error)) throw error;
    }
    const size = await this.fileSize(path);
    if (size === null || size <= 0) return null;
    return this.withSftpLink("Reading a command", (sftp) => readRange(sftp, path, 0, Math.min(size, length)));
  }

  /** The login folder (SFTP's realpath of "."), or null when it does not answer. */
  home(): Promise<string | null> {
    return this.realpath(".");
  }

  /** Where `path` really is (symlinks followed), or null when it is missing or does not resolve. */
  realpath(path: string): Promise<string | null> {
    return this.withSftpLink(
      "Checking a settings file",
      (sftp) =>
        new Promise<string | null>((resolve) => {
          sftp.realpath(path, (error, real) => resolve(error || typeof real !== "string" ? null : real));
        }),
    ).catch(() => null);
  }

  /**
   * As realpath, null only when the server answers that the path does not resolve (an SFTP status other than "no
   * connection" and "connection lost"); rejects when the request fails otherwise (a timeout, a dropped link).
   */
  realpathChecked(path: string): Promise<string | null> {
    return this.withSftpLink(
      "Checking a settings file",
      (sftp) =>
        new Promise<string | null>((resolve, reject) => {
          sftp.realpath(path, (error, real) => {
            const code = error ? (error as { code?: unknown }).code : undefined;
            if (!error) resolve(typeof real === "string" ? real : null);
            else if (typeof code === "number" && code !== 6 && code !== 7) resolve(null);
            else reject(error);
          });
        }),
    );
  }

  read(path: string, offset: number, maxBytes: number, options: TranscriptReadOptions = {}): Promise<Uint8Array> {
    const length = Math.max(0, Math.min(Math.floor(maxBytes), maxReadBytes));
    if (length === 0) return Promise.resolve(new Uint8Array(0));
    const from = Math.max(0, Math.floor(offset));
    const store = this.stores.of(path);
    if (store !== null) return this.evictingOnMissing(path, store.read(path, from, length));
    return this.fileRead(path, from, length, options.background);
  }

  /**
   * A file's bytes from `from`, at most `length` (SFTP, or relay reads while the relay is up); a Cline document's
   * whole read too. `background`: the relay reads go in this machine's lane, one after another.
   */
  private fileRead(path: string, from: number, length: number, background?: "shown" | "warming"): Promise<Uint8Array> {
    if (length === 0) return Promise.resolve(new Uint8Array(0));
    const sftp = (): Promise<Uint8Array> =>
      this.withSftpLink("Reading the transcript", (wrapper) =>
        readRange(wrapper, path, from, length).catch((error) => {
          if (error instanceof TranscriptNotFoundError) this.invalidatePath(path);
          throw error;
        }),
      );
    // Relay reads (one trip) while the relay is up; SFTP otherwise.
    if (this.relay === null) return sftp();
    const relayed = (relay: RelayClient): Promise<Uint8Array> =>
      background === undefined ? this.relayRange(relay, path, from, length) : this.relayInLane(relay, path, from, length, background);
    return this.onRelay(relayed).then((answer) => (answer !== null ? answer.value : sftp()));
  }

  /**
   * Up to `length` bytes from `offset` in relay reads of 512 KB, one after another in this machine's lane, up to a
   * short one; RangeChangedError when the file was replaced or cut between them.
   */
  private relayInLane(relay: RelayClient, path: string, offset: number, length: number, kind: "shown" | "warming"): Promise<Uint8Array> {
    return this.lane.run(kind, async (between) => {
      const parts: Uint8Array[] = [];
      let before: RelayRead | null = null;
      for (let at = 0; at < length; ) {
        if (parts.length > 0) await between();
        const ask = Math.min(relayReadChunkBytes, length - at);
        const answer = await relay.read(path, offset + at, ask, this.timeoutMs);
        if (answer === null) {
          this.invalidatePath(path);
          throw new TranscriptNotFoundError(path);
        }
        this.noteInode(path, answer.ino);
        // Another file, or this one cut short, since the frame before: no range of two versions.
        if (before !== null && !sameFileAfter(before, answer)) {
          this.invalidatePath(path);
          throw new RangeChangedError();
        }
        before = answer;
        parts.push(answer.data);
        at += answer.data.length;
        if (answer.data.length < ask) break;
      }
      return parts.length === 1 ? parts[0]! : new Uint8Array(Buffer.concat(parts));
    });
  }

  /**
   * Runs `work` on this connection's SFTP session (an upload, the upload
   * sweep: src/main/uploads), under its own deadline, which covers connecting.
   */
  withSftp<T>(what: string, work: (sftp: SFTPWrapper) => Promise<T>, timeoutMs: number): Promise<T> {
    return this.withSftpLink(what, work, timeoutMs);
  }

  /**
   * A small file read only (the Mac's agents.json): at most `limit` bytes, null
   * when there is none. Nothing is written, made or removed.
   */
  readSmallFile(path: string, limit: number): Promise<Uint8Array | null> {
    return this.withSftpLink("Reading the start commands", async (sftp) => {
      try {
        return await readRange(sftp, path, 0, limit);
      } catch (error) {
        if (error instanceof TranscriptNotFoundError) return null;
        throw error;
      }
    });
  }

  /**
   * As the Swift transport's runReadOnlyCommand: one read-only
   * command (Changes' git, shared/changes/git.ts) on this connection, its
   * stdout up to `maxOutputBytes`, stderr ignored. The signal ends it: the
   * channel is closed and the call rejects. The operation deadline still
   * bounds it.
   *
   * The wait for the link (SSH connecting)
   * ends at once when the signal fires, and right before the exec the signal
   * and the deadline are checked again: a command cancelled or timed out
   * while the link was being made is never sent. Changes' gate releases its
   * permit after the signal has fired (shared/changes/reader.ts), so once it
   * does, this command can no longer start.
   */
  runReadOnlyCommand(command: string, maxOutputBytes: number, signal?: AbortSignal): Promise<string> {
    const cancelled = (): Error => new Error("the command was cancelled");
    if (signal?.aborted === true) return Promise.reject(cancelled());
    const what = "Running git";
    const deadline = Date.now() + this.timeoutMs;
    let ended = false;
    const running = this.withClient(what, (client) => {
      if (ended || signal?.aborted === true) return Promise.reject(cancelled());
      if (Date.now() >= deadline) return Promise.reject(new OperationTimedOut(what, this.timeoutMs));
      return execBounded(client, command, maxOutputBytes, signal);
    });
    if (signal === undefined) return running;
    return new Promise<string>((resolve, reject) => {
      const onAbort = (): void => {
        ended = true;
        reject(cancelled());
      };
      signal.addEventListener("abort", onAbort, { once: true });
      running.then(
        (text) => {
          signal.removeEventListener("abort", onAbort);
          resolve(text);
        },
        (error: unknown) => {
          signal.removeEventListener("abort", onAbort);
          reject(error instanceof Error ? error : new Error(String(error)));
        },
      );
    });
  }

  /**
   * One read-only command (away digest's git log, a search's grep) on this
   * connection, its output capped. A command cancelled (or past its deadline)
   * while the link is being made settles then and is never sent; the link,
   * which Chat shares, is left to finish.
   */
  run(command: RemoteCommand, maxOutputBytes: number, signal?: AbortSignal): Promise<RemoteCommandOutput> {
    if (signal?.aborted === true) return Promise.reject(new CancelledError());
    const work = this.withClient("Running a command", (client) => cappedExec(client, command.text, maxOutputBytes, signal));
    if (signal === undefined) return work;
    return new Promise<RemoteCommandOutput>((resolve, reject) => {
      const cancel = (): void => reject(new CancelledError());
      signal.addEventListener("abort", cancel, { once: true });
      work.then(resolve, reject).finally(() => signal.removeEventListener("abort", cancel));
    });
  }

  /**
   * Probes the held non-relay transcript SSH connection on wake/focus and
   * resets a stale half-open socket immediately instead of stalling on the
   * next read. When the connection answers within `timeoutMs`, it stays open.
   */
  async wake(timeoutMs = 1_500): Promise<boolean> {
    if (this.closed || this.wakeInFlight) return true;
    const attempt = this.attempt;
    if (attempt === null || !attempt.isAuthenticated()) return true;
    this.wakeInFlight = true;
    try {
      let client: Client;
      try {
        client = await attempt.client;
      } catch {
        return false;
      }
      if (this.attempt !== attempt || this.closed) return true;
      const alive =
        typeof client.exec === "function"
          ? await execWakeProbe(client, timeoutMs)
          : await new Promise<boolean>((resolve) => {
              let settled = false;
              const finish = (ok: boolean): void => {
                if (settled) return;
                settled = true;
                clearTimeout(timer);
                resolve(ok);
              };
              const timer = setTimeout(() => finish(false), timeoutMs);
              attempt.sftp().then(
                (sftp) => {
                  if (settled || this.attempt !== attempt || this.closed) {
                    finish(true);
                    return;
                  }
                  sftp.realpath(".", (error) => finish(!error));
                },
                () => finish(false),
              );
            });
      if (!alive && this.attempt === attempt && !this.closed) {
        this.attempt = null;
        attempt.abort(new Error("the transcript connection stopped answering after wake"));
        this.bumpConnectionEpoch();
      }
      return alive;
    } finally {
      this.wakeInFlight = false;
    }
  }

  close(): void {
    this.closed = true;
    this.attempt?.abort(new Error("the transcript reader is closed"));
    this.attempt = null;
    this.trackedRelay = null;
    this.bumpConnectionEpoch();
  }
}

/** One exec's stdout, bounded; the locate command always exits 0. */
export function execOutput(client: Client, command: string): Promise<string> {
  return new Promise((resolve, reject) => {
    client.exec(command, (error, channel) => {
      if (error) {
        reject(error);
        return;
      }
      const chunks: Buffer[] = [];
      let bytes = 0;
      let over = false;
      channel.on("data", (chunk: Buffer) => {
        if (over) return;
        bytes += chunk.length;
        if (bytes > maxLocateOutputBytes) {
          over = true;
          channel.close();
          return;
        }
        chunks.push(chunk);
      });
      channel.stderr.on("data", () => undefined);
      channel.on("close", () => {
        if (over) reject(new Error("the transcript search printed more than a path"));
        else resolve(Buffer.concat(chunks).toString("utf8"));
      });
    });
  });
}

/**
 * One exec's stdout, at most `maxBytes` (past it the channel is
 * closed and what came is the answer); a failure after some output keeps that
 * output (the Swift runner's rule). The signal closes the channel and rejects;
 * a signal that has already fired sends nothing.
 */
export function execBounded(client: Client, command: string, maxBytes: number, signal?: AbortSignal): Promise<string> {
  return new Promise((resolve, reject) => {
    if (signal?.aborted === true) {
      reject(new Error("the command was cancelled"));
      return;
    }
    let settled = false;
    let open: ClientChannel | null = null;
    const chunks: Buffer[] = [];
    let bytes = 0;
    const finish = (error: unknown): void => {
      if (settled) return;
      settled = true;
      signal?.removeEventListener("abort", cancel);
      if (error !== null && bytes === 0) reject(error instanceof Error ? error : new Error(String(error)));
      else resolve(Buffer.concat(chunks).toString("utf8"));
    };
    const cancel = (): void => {
      if (settled) return;
      settled = true;
      open?.close();
      reject(new Error("the command was cancelled"));
    };
    signal?.addEventListener("abort", cancel, { once: true });
    const limit = Math.max(0, Math.floor(maxBytes));
    client.exec(command, (error, channel) => {
      if (error) {
        finish(error);
        return;
      }
      if (settled) {
        channel.close();
        return;
      }
      open = channel;
      let full = false;
      channel.on("data", (chunk: Buffer) => {
        if (full || settled) return;
        const room = limit - bytes;
        if (chunk.length >= room) {
          chunks.push(chunk.subarray(0, room));
          bytes = limit;
          full = true;
          channel.close();
          return;
        }
        chunks.push(chunk);
        bytes += chunk.length;
      });
      channel.stderr.on("data", () => undefined);
      channel.on("error", (channelError: unknown) => finish(channelError));
      channel.on("close", () => finish(null));
    });
  });
}

/** One exec's stdout up to `limit` bytes (past it the channel closes); stderr ignored; an abort closes the channel. */
export function cappedExec(client: Client, command: string, limit: number, signal?: AbortSignal): Promise<RemoteCommandOutput> {
  // Cancelled before it is sent (the link took its time): nothing goes to the machine.
  if (signal?.aborted === true) return Promise.reject(new CancelledError());
  return new Promise((resolve, reject) => {
    client.exec(command, (error, channel) => {
      if (error) {
        reject(error);
        return;
      }
      const collector = new OutputCollector(limit);
      let cancelled = false;
      const abort = (): void => {
        cancelled = true;
        channel.close();
      };
      signal?.addEventListener("abort", abort, { once: true });
      if (signal?.aborted === true) abort();
      channel.on("data", (chunk: Buffer) => {
        if (!collector.append(new Uint8Array(chunk.buffer, chunk.byteOffset, chunk.length))) channel.close();
      });
      channel.stderr.on("data", () => undefined);
      channel.on("close", () => {
        signal?.removeEventListener("abort", abort);
        if (cancelled) reject(new CancelledError());
        else resolve(collector.output);
      });
    });
  });
}

/**
 * One SFTP read request asks at most this much (ssh2's
 * read limit on OpenSSH: a 256 KB packet less 2 KB of overhead; a longer ask
 * is split by ssh2 into requests one after another)…
 */
export const transcriptReadChunk = 254 * 1_024;
/** …and this many go out at once (about 2 MB), as HerdrKit's CitadelTransport.transcriptReadDepth. */
export const transcriptReadDepth = 8;

/**
 * Up to `length` bytes from `offset`, fewer at the end of the file. The chunk
 * requests go `transcriptReadDepth` at once (a 4 MB catch-up window is two
 * round trips of chunks, not sixteen); their answers are
 * kept in order up to an empty one (the end of the file) or a short one (what
 * was asked after it no longer lines up: the next batch asks from there).
 */
export function readRange(sftp: SFTPWrapper, path: string, offset: number, length: number): Promise<Uint8Array> {
  return new Promise((resolve, reject) => {
    sftp.open(path, "r", (openError, handle) => {
      if (openError) {
        reject(isNotFound(openError) ? new TranscriptNotFoundError(path) : openError);
        return;
      }
      const buffer = Buffer.alloc(length);
      let filled = 0;
      const finish = (error: unknown): void => {
        sftp.close(handle, () => {
          if (error) reject(error);
          else resolve(new Uint8Array(buffer.buffer, buffer.byteOffset, filled));
        });
      };
      const batch = (): void => {
        if (filled >= length) {
          finish(null);
          return;
        }
        const asks: { at: number; length: number }[] = [];
        for (let at = filled; asks.length < transcriptReadDepth && at < length; ) {
          const ask = Math.min(length - at, transcriptReadChunk);
          asks.push({ at, length: ask });
          at += ask;
        }
        const answers: number[] = Array.from({ length: asks.length }, () => 0);
        let waiting = asks.length;
        let failure: unknown = null;
        asks.forEach((ask, index) => {
          sftp.read(handle, buffer, ask.at, ask.length, offset + ask.at, (error, bytesRead) => {
            if (error) failure ??= error;
            else answers[index] = bytesRead;
            waiting -= 1;
            if (waiting > 0) return;
            if (failure !== null) {
              finish(failure);
              return;
            }
            for (const [at, answer] of answers.entries()) {
              // The end of the file.
              if (answer <= 0) {
                finish(null);
                return;
              }
              filled += answer;
              // A short answer: what was asked after it no longer lines up.
              if (answer < asks[at]!.length) break;
            }
            batch();
          });
        });
      };
      batch();
    });
  });
}
