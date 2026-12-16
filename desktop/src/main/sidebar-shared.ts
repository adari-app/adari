// The shared sidebar file (`~/.adari/sidebar.json`, src/shared/sidebar-shared.ts) per machine, in the main
// process, which holds the connections. It reads the file after a machine connects and whenever the file
// changes, and writes the window's arrangement into it when the window asks; the window decides (its own
// order and folds stay in its `adari.sidebar.fold`, the rules in src/renderer/sidebar-shared-sync.ts).
//
// - Reading: once on each new connection (after its first snapshot, never in front of it), then at the snapshot
//   poll, watch or no watch: the file's identity (inode where the calls give one, size and time) is looked at and
//   the file read only when it moved, so every change shows by the next look. Where the connection has a relay,
//   its watch of the file (grown, replaced, gone) reads sooner; it is asked for after the connection's first read
//   and after a write of the app's own, and a watch that ended or was refused only by a later look (one at a
//   time; never by a read). Each read goes to the window as the machine's HostView.sharedSidebar, for the
//   entry's Herdr session.
// - Writing: the file read fresh, the session's `order` and `folded` replaced, everything else kept, and the
//   bytes written the way `~/.adari/agents.json` is (start-commands-write.ts: a temporary file beside it, made
//   exclusively with the file's mode, 0600 for a new one, then one rename). Nothing is written when the file
//   already holds the arrangement (or holds nothing and the arrangement is empty).
// - The reads and writes of one machine (its account, so two saved entries of one machine share it) go one at
//   a time, on the files connection start commands use (the transcripts' SFTP connection; This Mac's local one).
// - A file Adari cannot use (larger than 256 KB, not JSON, another version, a folder, unreadable) is never
//   rewritten and is not shown to the window, which keeps its own arrangement; a machine where the folder
//   cannot be made or the rename is refused, the same. Nothing appears on screen; one line for each reason goes to
//   the log.
// - A machine on the newer Herdr core only (no Herdr TUI server) is left out: nothing is read or written.
//   Nothing goes to Herdr.

import type { HostView, SharedSidebarWriteReply } from "../shared/ipc-contract";
import type { TranscriptWatch } from "../shared/chat/feed";
import {
  emptyArrangement,
  isEmptyArrangement,
  maximumSharedSidebarBytes,
  readSharedSidebar,
  sameArrangement,
  sharedPlace,
  sharedSidebarBytes,
  sharedSidebarDisplayPath,
  sharedSidebarRelativePath,
  sharedFolded,
  sharedFoldedCap,
  sharedWriteTarget,
  type SharedArrangement,
  type SharedSidebarFile,
  type SharedWriteIntent,
} from "../shared/sidebar-shared";
import { workspaceOrderCap } from "../shared/sidebar-model";
import type { HerdrHostBackend } from "./herdr/backend";
import type { BoundSharedSidebarRead } from "./hosts";
import { adariFileNow, join, replaceAdariFile, StartCommandSaveError, type AdariFileNow, type StartCommandsFileAccess } from "./start-commands-write";

/** One read or write of the file, connecting included. */
export const sharedSidebarTimeoutMs = 20_000;
/** The file is looked at no more often than this, watch or no watch (the snapshot poll comes every 5 s). */
export const sharedSidebarPollGapMs = 4_000;

/** What the service needs of the host registry. */
export interface SharedSidebarRegistry {
  list(): HostView[];
  backend(hostId: string): HerdrHostBackend | null;
  setSharedSidebar(hostId: string, read: BoundSharedSidebarRead | null): void;
}

/** Where a machine entry's file entry is: the machine's account (or "local") and the entry's Herdr session. */
export interface SharedSidebarAt {
  readonly address: string;
  readonly session: string;
}

export interface SidebarSharedOptions {
  /** The entry's account and session; null: the entry has none (a demo machine). */
  readonly placeOf: (hostId: string) => SharedSidebarAt | null;
  readonly log?: (line: string) => void;
  readonly now?: () => number;
  readonly pollGapMs?: number;
  readonly timeoutMs?: number;
  /** The temporary file's random part (tests give their own). */
  readonly random?: () => string;
}

/** One machine entry's file on one connection. */
interface Follow {
  readonly hostId: string;
  readonly name: string;
  readonly key: string;
  readonly backend: HerdrHostBackend;
  readonly address: string;
  readonly session: string;
  readonly place: string;
  readonly incarnation: number;
  readonly connection: number;
  readonly epoch: number | null;
  closed: boolean;
  /** The file's path (the login folder asked once). */
  path: string | null;
  /** The file's identity at the last read ("absent": not there; null: not read yet, or written since). */
  identity: string | null;
  /** The last read found a file Adari uses (only such a file is watched). */
  watchable: boolean;
  /** A read waits for its turn (a second signal adds none), and whether it asks for the watch after it; a look at
   * the file is out. */
  readQueued: boolean;
  readAsks: boolean;
  checking: boolean;
  checkedAt: number | null;
  /** The relay's watch of the file, and the watch asked for now (its signals count only while it is the one). */
  watch: TranscriptWatch | null;
  watchToken: object | null;
  /** What the window was last given (undefined: nothing yet). */
  shown: SharedArrangement | null | undefined;
  /** The lines already logged for it. */
  readonly said: Set<string>;
}

class FollowClosed extends Error {}

/** The longest place and workspace id a window's write may name. */
const maximumPlaceLength = 4_096;
const maximumWorkspaceIdLength = 1_024;

/** A window's arrangement as the write takes it: at most 500 placed workspaces and 500 folded ids, nothing else. */
export function isSharedArrangement(value: unknown): value is SharedArrangement {
  if (typeof value !== "object" || value === null || Array.isArray(value)) return false;
  const { order, folded, ...rest } = value as Record<string, unknown>;
  if (Object.keys(rest).length > 0 || !Array.isArray(order) || !Array.isArray(folded)) return false;
  if (order.length > workspaceOrderCap || folded.length > sharedFoldedCap) return false;
  const isId = (id: unknown): id is string => typeof id === "string" && id !== "" && id.length <= maximumWorkspaceIdLength;
  return (
    order.every((placed: unknown) => {
      if (typeof placed !== "object" || placed === null || Array.isArray(placed)) return false;
      const { id, seen, ...extra } = placed as Record<string, unknown>;
      return Object.keys(extra).length === 0 && isId(id) && typeof seen === "number" && Number.isFinite(seen);
    }) && folded.every(isId)
  );
}

/** What a window's write is for: a change the person made, or the first meeting with the fields it brought. */
export function isSharedIntent(value: unknown): value is SharedWriteIntent {
  return value === "change" || value === "meeting-order" || value === "meeting-folded" || value === "meeting-both";
}

/** A window's place for a write: the one its read named (sharedPlace). */
export function isSharedPlace(value: unknown): value is string {
  return typeof value === "string" && value !== "" && value.length <= maximumPlaceLength;
}

const reasonOf = (error: unknown): string => (error instanceof Error ? error.message : String(error));

/**
 * The file's identity ("absent", or its kind, inode, size and time as the calls give them) and its size. Without an
 * inode (SFTP, whole seconds) a file of the same size renamed over it within the same second looks the same.
 */
async function identityOf(files: StartCommandsFileAccess, path: string): Promise<{ readonly text: string; readonly size: number }> {
  const entry = await files.lstat(path);
  if (entry === null) return { text: "absent", size: 0 };
  const real = entry.kind === "symlink" ? await files.stat(path) : entry;
  return {
    text: [entry.kind, real.kind, real.ino ?? "", real.size, real.modifiedMs ?? "", entry.ino ?? "", entry.modifiedMs ?? ""].join(" "),
    size: real.size,
  };
}

export class SidebarSharedService {
  private readonly follows = new Map<string, Follow>();
  /** One machine's reads and writes, one at a time (keyed by its account). */
  private readonly queues = new Map<string, Promise<void>>();
  private reads = 0;
  private inside = false;
  private readonly now: () => number;
  private readonly pollGapMs: number;
  private readonly timeoutMs: number;

  constructor(
    private readonly registry: SharedSidebarRegistry,
    private readonly options: SidebarSharedOptions,
  ) {
    this.now = options.now ?? Date.now;
    this.pollGapMs = options.pollGapMs ?? sharedSidebarPollGapMs;
    this.timeoutMs = options.timeoutMs ?? sharedSidebarTimeoutMs;
  }

  /** The machines as the registry lists them now: a new connection is read; one gone, or on the core only, is left. */
  hostsChanged(hosts: readonly HostView[] = this.registry.list()): void {
    // The registry's own change from a read comes back here; the loop below has it in hand already.
    if (this.inside) return;
    this.inside = true;
    try {
      const listed = new Set<string>();
      for (const view of hosts) {
        listed.add(view.id);
        const follow = this.follows.get(view.id);
        const next = this.eligible(view);
        if (next === null) {
          if (follow !== undefined) this.drop(follow);
          continue;
        }
        if (follow !== undefined && follow.key === next.key && follow.backend === next.backend) continue;
        if (follow !== undefined) this.drop(follow);
        const created: Follow = {
          ...next,
          hostId: view.id,
          name: view.name,
          incarnation: view.incarnation ?? 0,
          connection: view.connection ?? 0,
          epoch: view.epoch ?? null,
          closed: false,
          path: null,
          identity: null,
          watchable: false,
          readQueued: false,
          readAsks: false,
          checking: false,
          checkedAt: null,
          watch: null,
          watchToken: null,
          shown: undefined,
          said: new Set(),
        };
        this.follows.set(view.id, created);
        this.queueRead(created, true);
      }
      for (const follow of this.follows.values()) if (!listed.has(follow.hostId)) this.drop(follow);
    } finally {
      this.inside = false;
    }
  }

  /**
   * A snapshot of the machine landed (the registry's poll): the file is looked at, also with a watch up (the watch
   * is only the sooner way; a change it did not see, as one made before the relay had it, shows here): read when
   * its identity moved since the last read (or it was never read on this connection). A usable file with no watch
   * has it asked for again here, once a look.
   */
  snapshot(hostId: string): void {
    const follow = this.follows.get(hostId);
    if (follow === undefined) {
      // A machine that returned from core-only to normal mode with an identical HostView
      // still re-evaluates eligibility here and restores its shared sidebar watch.
      const view = this.registry.list().find((candidate) => candidate.id === hostId);
      if (view !== undefined && this.eligible(view) !== null) {
        this.hostsChanged();
      }
      return;
    }
    if (follow.closed) return;
    if (follow.backend.coreOnly?.() === true) {
      this.drop(follow);
      return;
    }
    if (follow.checking || follow.readQueued) return;
    const now = this.now();
    if (follow.checkedAt !== null && now - follow.checkedAt < this.pollGapMs) return;
    follow.checkedAt = now;
    follow.checking = true;
    void this.enqueue(follow, "Looking at the sidebar file", async (files) => {
      const path = await this.pathOf(follow, files);
      const identity = await identityOf(files, path);
      const read = identity.text !== follow.identity || follow.identity === null ? await this.readNow(follow, files, identity) : identity;
      if (follow.watchable) this.startWatch(follow, path, read.size);
    })
      .catch((error: unknown) => this.failed(follow, "was not read", error))
      .finally(() => {
        follow.checking = false;
      });
  }

  /**
   * The window's arrangement for the entry at `place` into the file (the window's step: a change of its own, or
   * one waiting to be written). "off" when the entry has no read on this connection, or another place.
   */
  async write(hostId: string, place: string, arrangement: SharedArrangement, intent: SharedWriteIntent = "change"): Promise<SharedSidebarWriteReply> {
    const follow = this.follows.get(hostId);
    if (follow === undefined || follow.closed || follow.place !== place || follow.shown === undefined) return { outcome: "off" };
    // As the file keeps it: the folded ids each once, sorted.
    const kept: SharedArrangement = { order: arrangement.order.map(({ id, seen }) => ({ id, seen })), folded: sharedFolded(arrangement.folded) };
    try {
      return await this.enqueue(follow, "Saving the sidebar file", (files) => this.writeNow(follow, files, kept, intent));
    } catch (error) {
      if (error instanceof FollowClosed) return { outcome: "off" };
      this.failed(follow, "was not saved", error);
      return { outcome: "failed" };
    }
  }

  close(): void {
    for (const follow of this.follows.values()) this.drop(follow, false);
  }

  private eligible(view: HostView): { key: string; backend: HerdrHostBackend; address: string; session: string; place: string } | null {
    if (view.state !== "connected" || (view.connection ?? 0) === 0) return null;
    const backend = this.registry.backend(view.id);
    // A machine on the newer Herdr core only keeps the window's own arrangement (nothing read or written).
    if (backend === null || backend.withAdariFiles === undefined || backend.coreOnly?.() === true) return null;
    const at = this.options.placeOf(view.id);
    if (at === null) return null;
    const place = sharedPlace(at.address, at.session);
    return { key: [view.incarnation, view.connection, view.epoch, place].join("\n"), backend, address: at.address, session: at.session, place };
  }

  private drop(follow: Follow, clear = true): void {
    follow.closed = true;
    follow.watchToken = null;
    follow.watch?.close();
    follow.watch = null;
    if (this.follows.get(follow.hostId) === follow) this.follows.delete(follow.hostId);
    if (!clear) return;
    // After the registry's change in hand (a new follow of the machine gives its own read).
    queueMicrotask(() => {
      if (!this.follows.has(follow.hostId)) this.registry.setSharedSidebar(follow.hostId, null);
    });
  }

  /** `work` in the machine's turn, on its files connection, under one deadline. */
  private enqueue<T>(follow: Follow, what: string, work: (files: StartCommandsFileAccess) => Promise<T>): Promise<T> {
    const before = this.queues.get(follow.address) ?? Promise.resolve();
    const run = before.then(() => {
      if (follow.closed) throw new FollowClosed();
      return follow.backend.withAdariFiles!(what, work, this.timeoutMs);
    });
    const settled = run.then(
      () => undefined,
      () => undefined,
    );
    this.queues.set(follow.address, settled);
    void settled.then(() => {
      if (this.queues.get(follow.address) === settled) this.queues.delete(follow.address);
    });
    return run;
  }

  /** A read in the machine's turn; `asks`: the connection's first, which asks for the watch after it. */
  private queueRead(follow: Follow, asks = false): void {
    if (follow.closed) return;
    if (asks) follow.readAsks = true;
    if (follow.readQueued) return;
    follow.readQueued = true;
    void this.enqueue(follow, "Reading the sidebar file", async (files) => {
      const asking = follow.readAsks;
      follow.readQueued = false;
      follow.readAsks = false;
      const read = await this.readNow(follow, files);
      if (asking && follow.watchable) this.startWatch(follow, read.path, read.size);
    }).catch((error: unknown) => {
      follow.readQueued = false;
      follow.readAsks = false;
      this.failed(follow, "was not read", error);
    });
  }

  private async pathOf(follow: Follow, files: StartCommandsFileAccess): Promise<string> {
    follow.path ??= join(await files.home(), sharedSidebarRelativePath);
    return follow.path;
  }

  /**
   * The file read now and given to the window (a file Adari cannot use: nothing given); `looked`: its identity as a
   * look just found it. Never asks for the watch: the caller does where it may. Gives the path and the bytes read.
   */
  private async readNow(follow: Follow, files: StartCommandsFileAccess, looked?: { readonly text: string }): Promise<{ readonly path: string; readonly size: number }> {
    const path = await this.pathOf(follow, files);
    // Its identity first: a change during the read moves it again, and the next look reads again.
    const identity = looked ?? (await identityOf(files, path));
    let file: SharedSidebarFile;
    let size = 0;
    try {
      const now = await adariFileNow(files, path, sharedSidebarDisplayPath, maximumSharedSidebarBytes + 1);
      size = now.data?.length ?? 0;
      file = readSharedSidebar(now.data, follow.session);
    } catch (error) {
      file = { kind: "unusable", reason: reasonOf(error) };
    }
    if (follow.closed) throw new FollowClosed();
    follow.identity = identity.text;
    follow.watchable = file.kind === "usable";
    this.show(follow, file);
    return { path, size };
  }

  /**
   * The write, on the file as read now: a change the person made goes in whole; the first meeting's puts in only the
   * fields it brought, where the file holds nothing for them now (the file's kept for everything else). The reply
   * names what the file holds for the session after.
   */
  private async writeNow(follow: Follow, files: StartCommandsFileAccess, own: SharedArrangement, intent: SharedWriteIntent): Promise<SharedSidebarWriteReply> {
    const path = await this.pathOf(follow, files);
    let now: AdariFileNow;
    try {
      now = await adariFileNow(files, path, sharedSidebarDisplayPath, maximumSharedSidebarBytes + 1);
    } catch (error) {
      if (!(error instanceof StartCommandSaveError)) throw error;
      this.show(follow, { kind: "unusable", reason: error.message });
      return { outcome: "refused" };
    }
    const file = readSharedSidebar(now.data, follow.session);
    if (file.kind === "unusable") {
      this.show(follow, file);
      return { outcome: "refused" };
    }
    const inFile = file.kind === "usable" ? file.session : null;
    const arrangement = sharedWriteTarget(intent, own, inFile);
    if (inFile === null ? isEmptyArrangement(arrangement) : sameArrangement(inFile, arrangement)) {
      this.show(follow, file);
      return { outcome: "same", arrangement: inFile ?? emptyArrangement };
    }
    const data = sharedSidebarBytes(file, follow.session, arrangement);
    if (data === null) {
      this.say(follow, `${sharedSidebarDisplayPath} would be larger than ${maximumSharedSidebarBytes / 1_024} KB, so it is not rewritten.`);
      return { outcome: "refused" };
    }
    await replaceAdariFile(files, now, data, this.options.random === undefined ? {} : { random: this.options.random });
    // Read again at the next look (a write from elsewhere right after this one is not taken for this one).
    follow.identity = null;
    follow.watchable = true;
    this.show(follow, readSharedSidebar(data, follow.session));
    this.startWatch(follow, path, data.length);
    return { outcome: "written", arrangement };
  }

  /** The read to the window: the session's arrangement in the file (null: none there), or nothing for a file Adari does not use. */
  private show(follow: Follow, file: SharedSidebarFile): void {
    if (follow.closed) return;
    if (file.kind === "unusable") {
      this.say(follow, `${sharedSidebarDisplayPath} is left as it is: ${file.reason}`);
      // Nothing for the window: it keeps its own arrangement.
      if (follow.shown !== undefined) {
        follow.shown = undefined;
        this.registry.setSharedSidebar(follow.hostId, null);
      }
      return;
    }
    const arrangement = file.kind === "usable" ? file.session : null;
    const was = follow.shown;
    if (was !== undefined && (was === null ? arrangement === null : arrangement !== null && sameArrangement(was, arrangement))) return;
    follow.shown = arrangement;
    this.reads += 1;
    this.registry.setSharedSidebar(follow.hostId, {
      read: this.reads,
      place: follow.place,
      arrangement,
      incarnation: follow.incarnation,
      connection: follow.connection,
      epoch: follow.epoch,
    });
  }

  /**
   * The relay's watch of the file from `offset` (its size), when the connection has a relay and none is out;
   * without one (null), the snapshot poll looks.
   */
  private startWatch(follow: Follow, path: string, offset: number): void {
    const watchFile = follow.backend.watchFile;
    if (watchFile === undefined || follow.closed || follow.watch !== null || follow.watchToken !== null) return;
    const token = {};
    follow.watchToken = token;
    const mine = () => follow.watchToken === token && !follow.closed;
    const over = () => {
      if (follow.watchToken !== token) return;
      follow.watchToken = null;
      follow.watch?.close();
      follow.watch = null;
    };
    watchFile
      .call(follow.backend, path, offset, {
        grew: () => {
          if (mine()) this.queueRead(follow);
        },
        reset: () => {
          if (mine()) this.queueRead(follow);
        },
        // A file that went ends the watch; the read says it is gone, and the poll looks after.
        gone: () => {
          if (!mine()) return;
          over();
          this.queueRead(follow);
        },
        ended: () => over(),
      })
      .then(
        (watch) => {
          if (follow.watchToken !== token) {
            watch?.close();
            return;
          }
          if (watch === null) {
            follow.watchToken = null;
            return;
          }
          follow.watch = watch;
        },
        () => {
          if (follow.watchToken === token) follow.watchToken = null;
        },
      );
  }

  private failed(follow: Follow, what: string, error: unknown): void {
    if (error instanceof FollowClosed || follow.closed) return;
    this.say(follow, `${sharedSidebarDisplayPath} ${what}: ${reasonOf(error)}`);
  }

  /** One log line per machine entry, connection and reason (no dialog, nothing on screen). */
  private say(follow: Follow, line: string): void {
    if (follow.said.has(line)) return;
    follow.said.add(line);
    this.options.log?.(`${follow.name}: ${line}`);
  }
}
