// The person's own commands and skills for the menu above the message box,
// read only over the transcripts' own reader (SFTP for an SSH machine), as
// the context ring's settings are read (context-settings.ts): the machine's
// home, then only the folders slashFolders names (Claude Code's commands and
// skills in its config folder and in the pane's folder, Codex's skills in its
// home, then in the shared `.agents/skills` of home and of the pane's folder,
// 300 rows in all). Links are followed (a skills folder shared between tools
// is often a link, and each skill in it another): a folder is listed only when its real
// path is inside its roots (home; for the pane's own folders, the pane's
// folder or home), and a file is read only when its real path is inside them
// too, a regular file of the expected name. A link that loops, dangles or
// leads anywhere else is passed over. The same real file reached twice is one
// row. At most slashFolderEntries entries of a folder, the first
// slashFileBytes of a file; anything that does not read is passed over
// without a word. A file is its realpath, then, while the relay is up, one
// relay read (which takes a regular file only, without waiting, and gives its
// size with its start: fileStart); otherwise its stat, then its read.
//
// A pane's folders are read side by side (readFolders), their rows as if read
// one after another: the same order, each real folder once, the shared rows of
// Codex's folders counted as before, and a folder or file asked for only once
// the reads one after another would surely ask for it. All the menu's reads
// on one connection have at most slashRequestsAtOnce requests out at once
// (SlashSlots), the person's own rows' requests ahead of the plugins', and a
// read in the background at most slashBackgroundAtOnce of them. While a send
// to the machine is out (slash-sends.ts), nothing new is asked on its
// connections. A relay read given up on stays counted until its reply comes.
//
// Claude Code's list then adds its plugins' rows (readPluginRows): the plugin
// list `<config>/plugins/installed_plugins.json` and the settings files that
// switch plugins on are read as the context ring reads its settings
// (context-settings.ts readSettingsFile: real path inside home, at most
// slashPluginListBytes of the list, settingsReadLimit of a settings file, only
// `enabledPlugins` kept); a switched-on plugin's `commands` and `skills` are
// read as above when its folder really is inside home, home their only root,
// the plugins side by side as the folders are.
// They fill only what the person's own rows leave of slashFolderEntries.
//
// The person's own rows never wait for the plugins: they are answered when
// their own read ends (answer), with the plugins' rows when a whole plugin
// read is kept; otherwise the answer says more is coming and the open menu
// asks again (more), answered when the plugin read ends or reaches its own
// bound, pluginReadMs.
//
// Kept in memory only, per machine and connection, source and folders (the
// plugins' rows also per pane folder and plugin list, and the own rows they
// were read after). Rows kept are answered at once, whatever their age; when
// they are older than slashRereadMs the open starts one read in the
// background and the answer says more is coming: asked again, it answers the
// new rows once that read ends (a row gone from the folder goes). A read that
// did not end whole (a request failed for the connection's reasons, a relay
// read timed out, a plugin read met its bound) never takes the place of rows
// kept: they stay, with their age, and the next open reads again. Nothing
// kept: the open reads, and answers when the read ends, whole or not. A
// reconnect is a new key, read from nothing. One own read at a time, one in
// the background apart from them, and one plugin read of each kind at a time.
// However they were read, the rows answered are 300 at most, a real file once.
// Nothing of it is logged, written anywhere or sent.

import {
  commandEntry,
  folderReads,
  insideRoots,
  onePerFile,
  pluginFolders,
  pluginListPath,
  pluginRow,
  pluginSettingsPaths,
  pluginSwitchedOn,
  skillEntry,
  slashEntryTarget,
  slashFolderEntries,
  slashFolderRoots,
  slashFileBytes,
  slashFolders,
  slashFoldersShareRows,
  slashPluginLimit,
  slashPluginListBytes,
  slashPluginRowsLeft,
  slashPlugins,
  slashRereadMs,
  type SlashEntry,
  type SlashFolder,
  type SlashFound,
  type SlashSource,
} from "../../shared/slash-menu";
import { keepEnabledPlugins } from "../../shared/context-meter";
import { TranscriptNotFoundError, type TranscriptFileReader } from "../../shared/chat/feed";
import { RequestTimedOutError } from "../herdr/errors";
import { readSettingsFile } from "./context-settings";
import { slashReplyHoldMs, slashSends, type SlashSendGate } from "./slash-sends";

const decoder = new TextDecoder("utf-8", { fatal: false });

/** The reader as the folders need it: the machine's home, a path's real location, a folder's names. */
export interface SlashFolderReader extends TranscriptFileReader {
  home?(): Promise<string | null>;
  realpath?(path: string): Promise<string | null>;
  list?(folder: string): Promise<readonly string[]>;
  /** A regular file's size, or null for anything else (a folder, a device); absent: `size` stands in. */
  fileSize?(path: string): Promise<number | null>;
  /**
   * As realpath, null only when the path is not there; rejects when the request fails otherwise (a timeout, a
   * dropped link). Absent: realpath stands in, and a plugin read cannot tell the two apart.
   */
  realpathChecked?(path: string): Promise<string | null>;
  /**
   * A regular file's first `max` bytes in one request, the reader's own checks making the stat's (the relay's read:
   * a regular file only, opened without waiting); null when the path is not there; undefined when it cannot (no
   * relay, or the relay refused the path): the stat, then the read, as before. Absent: as undefined.
   */
  fileStart?(path: string, max: number, held?: SlashHold): Promise<Uint8Array | null | undefined>;
}

type FullReader = SlashFolderReader & Required<Pick<SlashFolderReader, "home" | "realpath" | "list">>;

const canRead = (reader: SlashFolderReader): reader is FullReader =>
  typeof reader.home === "function" && typeof reader.realpath === "function" && typeof reader.list === "function";

/**
 * At most this many requests of the menu's reads are out at once on one connection, all its reads together (the
 * person's own rows, the plugins', a read in the background): each file costs two round trips with the relay up
 * (realpath, relay read) and about five without (realpath, stat, open, read, close), so 300 entries on a far link
 * fit the menu's deadline (test/slash-entries.test.ts, "a far link").
 */
export const slashRequestsAtOnce = 32;
/** The files of one read asked for at once: as many as the connection's requests allow. */
export const fileReadsAtOnce = slashRequestsAtOnce;
/**
 * Of those, at most this many for reads in the background (the newer rows read behind rows already shown): a send
 * written meanwhile has at most this many of the menu's replies (4 KB each at most) ahead of its own on the link.
 */
export const slashBackgroundAtOnce = 8;

/** Which reads a request is for: the rows the person waits for (their own, then the plugins'), or a read behind rows shown. */
export type SlashLane = "own" | "plugins" | "background";

/** The sends to the connection's machine, as the menu heeds them (slash-sends.ts). */
export interface SlashSendsOut {
  busy(): boolean;
  idle(): Promise<void>;
}

/** A request's own way to say it is still on the wire after its answer (a reply it gave up on, still to come). */
export type SlashHold = (wire: Promise<unknown>) => void;

/**
 * The menu's requests on one connection: at most `most` out at once, of them at most `background` for reads in the
 * background, the rest waiting in turn (the person's own rows' first, then the plugins', then the background's). While
 * a send to the machine is out (`sends`), nothing new is asked; requests out go on. A request out stays counted until
 * what it holds (SlashHold) ends too; one that gave up at the relay's deadline without saying what it holds stays
 * counted for slashReplyHoldMs more (its reply may still be on its way). A request waiting is asked only when its turn
 * comes (a plugin read whose bound passed meanwhile asks nothing). Whatever `sends` does, it never stops the menu for
 * good: a `sends` that throws counts as no send out.
 */
export class SlashSlots {
  private out = 0;
  private outBackground = 0;
  private readonly waiting: Record<SlashLane, (() => void)[]> = { own: [], plugins: [], background: [] };
  private waitingForSend = false;

  constructor(
    private readonly most: number = slashRequestsAtOnce,
    private readonly sends: SlashSendsOut | null = null,
    private readonly background: number = slashBackgroundAtOnce,
  ) {}

  /**
   * `work` asked now when its lane has room and no send is out (no wait of any kind), else when its turn comes.
   * `failed` hears its failure beside the caller (no turn added).
   */
  run<T>(lane: SlashLane, work: (hold: SlashHold) => Promise<T>, failed?: (error: unknown) => void): Promise<T> {
    if (!this.sending() && this.room(lane)) {
      this.take(lane);
      return this.asked(lane, work, failed);
    }
    return new Promise<void>((resolve) => {
      this.waiting[lane].push(resolve);
      this.pump();
    }).then(() => this.asked(lane, work, failed));
  }

  private sending(): boolean {
    try {
      return this.sends?.busy() === true;
    } catch {
      return false;
    }
  }

  private room(lane: SlashLane): boolean {
    return this.out < this.most && (lane !== "background" || this.outBackground < this.background);
  }

  private take(lane: SlashLane): void {
    this.out += 1;
    if (lane === "background") this.outBackground += 1;
  }

  /** The requests waiting, in turn, while there is room and no send is out. */
  private pump(): void {
    while (this.out < this.most) {
      if (this.sending()) {
        this.afterSend();
        return;
      }
      const lane: SlashLane | null =
        this.waiting.own.length > 0 ? "own" : this.waiting.plugins.length > 0 ? "plugins" : this.waiting.background.length > 0 && this.room("background") ? "background" : null;
      if (lane === null) return;
      this.take(lane);
      this.waiting[lane].shift()!();
    }
  }

  private afterSend(): void {
    if (this.waitingForSend) return;
    this.waitingForSend = true;
    let idle: Promise<void>;
    try {
      idle = this.sends!.idle();
    } catch {
      idle = Promise.resolve();
    }
    const go = (): void => {
      this.waitingForSend = false;
      this.pump();
    };
    idle.then(go, go);
  }

  private asked<T>(lane: SlashLane, work: (hold: SlashHold) => Promise<T>, failed?: (error: unknown) => void): Promise<T> {
    let holding = 0;
    let answered = false;
    let freed = false;
    const free = (): void => {
      if (freed) return;
      freed = true;
      this.out -= 1;
      if (lane === "background") this.outBackground -= 1;
      this.pump();
    };
    const hold: SlashHold = (wire) => {
      holding += 1;
      const done = (): void => {
        holding -= 1;
        if (answered && holding === 0) free();
      };
      wire.then(done, done);
    };
    let request: Promise<T>;
    try {
      request = work(hold);
    } catch (error) {
      request = Promise.reject(error instanceof Error ? error : new Error(String(error)));
    }
    // The slot is freed beside the answer, which goes back as it came (no turn added before the caller hears it).
    request.then(
      () => {
        answered = true;
        if (holding === 0) free();
      },
      (error: unknown) => {
        answered = true;
        failed?.(error);
        if (holding > 0) return;
        if (error instanceof RequestTimedOutError) {
          const timer = setTimeout(free, slashReplyHoldMs);
          (timer as { unref?: () => void }).unref?.();
        } else free();
      },
    );
    return request;
  }
}

/**
 * The reader with each request taking its turn in `slots`. With `state`, a request that fails for the connection's
 * reasons (refusedForTheFile false) makes the read not whole, and a path's real location is asked so that such a
 * failure shows (realpathChecked, where the reader has it).
 */
function limited(reader: FullReader, slots: SlashSlots, lane: SlashLane, state?: FolderRead): FullReader {
  const failed =
    state === undefined
      ? undefined
      : (error: unknown): void => {
          if (!refusedForTheFile(error)) state.broken = true;
        };
  const run = <T>(work: (hold: SlashHold) => Promise<T>): Promise<T> => slots.run(lane, work, failed);
  const checked = state === undefined ? undefined : reader.realpathChecked;
  const out: FullReader = {
    locate: (session) => reader.locate(session),
    home: () => run(() => reader.home()),
    realpath: checked === undefined ? (path) => run(() => reader.realpath(path)) : (path) => run(() => checked.call(reader, path)).catch(() => null),
    list: (folder) => run(() => reader.list(folder)),
    size: (path) => run(() => reader.size(path)),
    read: (path, offset, max, options) => run(() => reader.read(path, offset, max, options)),
  };
  const { fileSize, realpathChecked, fileStart } = reader;
  if (fileSize !== undefined) out.fileSize = (path) => run(() => fileSize.call(reader, path));
  if (realpathChecked !== undefined) out.realpathChecked = (path) => run(() => realpathChecked.call(reader, path));
  if (fileStart !== undefined) out.fileStart = (path, max) => run((hold) => fileStart.call(reader, path, max, hold));
  return out;
}

/**
 * The start of a regular file (at most slashFileBytes), or null when it is empty, not a regular file or does not
 * read: one request where the reader can (fileStart), else its size, then its read.
 */
async function readStart(reader: SlashFolderReader, path: string): Promise<string | null> {
  try {
    const start = reader.fileStart === undefined ? undefined : await reader.fileStart(path, slashFileBytes);
    if (start !== undefined) return start === null || start.length === 0 ? null : decoder.decode(start.subarray(0, slashFileBytes));
    const size = reader.fileSize !== undefined ? await reader.fileSize(path) : await reader.size(path);
    if (size === null || size <= 0) return null;
    const bytes = await reader.read(path, 0, Math.min(size, slashFileBytes));
    return decoder.decode(bytes.subarray(0, slashFileBytes));
  } catch {
    return null;
  }
}

/** A folder's real path, when it resolves inside `roots`; null otherwise. */
function realFolder(reader: FullReader, folder: SlashFolder, roots: readonly string[]): Promise<string | null> {
  return reader.realpath(folder.path).then(
    (real) => (real !== null && insideRoots(roots, real) ? real : null),
    () => null,
  );
}

/** One entry of a folder: its file's real path and row, or null when it is passed over. */
async function readEntry(reader: FullReader, folder: SlashFolder, roots: readonly string[], item: { readonly name: string; readonly path: string }): Promise<SlashFound | null> {
  const file = await reader.realpath(item.path).catch(() => null);
  // A link that leads outside the roots, loops, dangles or ends in another kind of file is passed over.
  if (file === null || !slashEntryTarget(folder, roots, file)) return null;
  const text = await readStart(reader, file);
  if (text === null) return null;
  const read = folder.kind === "commands" ? commandEntry(item.name, text) : skillEntry(item.name, text);
  const entry = read === null || folder.plugin === undefined ? read : pluginRow(folder.plugin, read);
  return entry === null ? null : { entry, file, kind: folder.kind };
}

/** Where a folder is, and the roots its entries must really be in. */
interface FolderPlace {
  readonly folder: SlashFolder;
  readonly roots: readonly string[];
}

/** One folder of a read, in the menu's order. */
interface FolderStep {
  /** The folder and its roots, asked for only once the folder is surely read (null: none, passed over). */
  readonly place: () => FolderPlace | null | Promise<FolderPlace | null>;
  /** Two folders of one key are one: the second is passed over. */
  readonly key: (real: string) => string;
}

interface Later<T> {
  readonly promise: Promise<T>;
  resolve(value: T): void;
}

function later<T>(): Later<T> {
  let resolve: (value: T) => void = () => undefined;
  const promise = new Promise<T>((done) => (resolve = done));
  return { promise, resolve };
}

/**
 * Folders read side by side, each one's rows as if they were read one after another (in listing order by name,
 * each real file of the folder once): a folder whose real path resolves outside its roots, or whose key one before
 * it has, is passed over; a folder reads its first slashFolderEntries entries, or with `total` what the folders
 * before it leave of it (their rows counted once per real file, none of `taken`), a folder left none not asked for at
 * all. A folder or an entry is asked for as soon as it is sure that the reads one after another would ask for it
 * (with `total`, while the folders before it could not fill it); the rest wait for the rows before them. With
 * `foldersAtOnce` every folder's real path and listing are asked at once (two requests a folder that may turn out
 * left none), its entries still read only as above. `ended` hears each folder's rows as it ends (null: not ended).
 */
async function readFolders(
  reader: FullReader,
  steps: readonly FolderStep[],
  total: number | null,
  taken: ReadonlySet<string> = new Set(),
  ended?: (rows: readonly (readonly SlashFound[] | null)[]) => void,
  foldersAtOnce = false,
): Promise<SlashFound[][]> {
  const keys = steps.map(() => later<string | null>());
  const most = steps.map(() => later<number>());
  const rows = steps.map(() => later<SlashFound[]>());
  const done: (SlashFound[] | null)[] = steps.map(() => null);
  /** The rows of `found`: each real file once, none of `taken`. */
  const count = (found: readonly (readonly SlashFound[])[]): number => {
    const files = new Set<string>();
    for (const list of found) for (const item of list) if (!taken.has(item.file)) files.add(item.file);
    return files.size;
  };
  const before = <T>(items: readonly Later<T>[], index: number): T[] | Promise<T[]> => (index === 0 ? [] : Promise.all(items.slice(0, index).map((item) => item.promise)));
  const read = async (index: number): Promise<SlashFound[]> => {
    // With `total`: the entries surely left for this folder, the ones before it counted at their most.
    const left = async (): Promise<number> => (total === null ? slashFolderEntries : total - (await before(most, index)).reduce((sum, each) => sum + each, 0));
    let sure = slashFolderEntries;
    if (!foldersAtOnce && total !== null) {
      sure = await left();
      if (sure <= 0 && total - count(await before(rows, index)) <= 0) return [];
    }
    const placing = steps[index]!.place();
    const place = placing instanceof Promise ? await placing : placing;
    const real = place === null ? null : await realFolder(reader, place.folder, place.roots);
    const key = real === null ? null : steps[index]!.key(real);
    keys[index]!.resolve(key);
    if (place === null || real === null || key === null) return [];
    const earlier = before(keys, index);
    if ((earlier instanceof Promise ? await earlier : earlier).includes(key)) return [];
    let names: readonly string[];
    try {
      names = await reader.list(real);
    } catch {
      names = [];
    }
    const reads = folderReads({ ...place.folder, path: real }, names);
    most[index]!.resolve(total === null ? reads.length : Math.min(reads.length, total));
    if (foldersAtOnce && total !== null) sure = await left();
    const found: (SlashFound | null)[] = reads.map(() => null);
    const start = (at: number): Promise<void> =>
      readEntry(reader, place.folder, place.roots, reads[at]!).then((item) => {
        found[at] = item;
      });
    const first = Math.min(reads.length, Math.max(0, sure));
    const going = reads.slice(0, first).map((_, at) => start(at));
    let room = reads.length;
    if (first < reads.length) {
      // The rest only once the rows before it are known: what they leave.
      room = Math.max(first, Math.min(reads.length, (total ?? slashFolderEntries) - count(await before(rows, index))));
      for (let at = first; at < room; at += 1) going.push(start(at));
    }
    await Promise.all(going);
    return found.slice(0, room).filter((item): item is SlashFound => item !== null);
  };
  return Promise.all(
    steps.map(async (_, index) => {
      let found: SlashFound[] = [];
      try {
        found = await read(index);
      } finally {
        // A folder passed over, or one whose read failed, holds nothing and leaves everything.
        keys[index]!.resolve(null);
        most[index]!.resolve(found.length);
        rows[index]!.resolve(found);
        done[index] = found;
        ended?.(done);
      }
      return found;
    }),
  );
}

/**
 * One folder's entries, in listing order by name, each real file once; none when the folder resolves outside
 * `roots` or does not list. `roots` (slashFolderRoots) left out: the folder itself, as before links were followed.
 */
export async function readSlashFolder(reader: FullReader, folder: SlashFolder, roots: readonly string[] = [folder.path]): Promise<SlashEntry[]> {
  const steps: FolderStep[] = [{ place: () => ({ folder, roots }), key: (real) => real }];
  const [found] = await readFolders(limited(reader, new SlashSlots(), "own"), steps, null);
  return onePerFile(found ?? []).map((item) => item.entry);
}

/**
 * A pane's folders, side by side: a real folder reached twice (two links to one) is listed once, each real file is
 * one row. With `shareRows` (slashFoldersShareRows) the folders read slashFolderEntries rows in all, each only what
 * the ones before it leave (a folder left none is not asked for).
 */
async function readSlashFolders(reader: FullReader, folders: readonly SlashFolder[], cwd: string | null, home: string, shareRows = false): Promise<SlashFound[]> {
  const steps = folders.map(
    (folder): FolderStep => ({
      place: () => ({ folder, roots: slashFolderRoots(folder, cwd, home) }),
      key: (real) => `${folder.kind}:${real}`,
    }),
  );
  return onePerFile((await readFolders(reader, steps, shareRows ? slashFolderEntries : null)).flat());
}

/**
 * A plugin read's whole bound, its own apart from the person's rows: 30 s. Six plugins with 100 skills, their
 * folders side by side, are about 25 round trips (the list and settings files one after another, then each folder's
 * realpath and listing, a file's realpath, stat and read, 32 requests at a time), about 6 s on a 226 ms link; past
 * the bound the rows read so far show for that open, and the read asks nothing more (requests already asked end by
 * the reader's own deadline).
 */
export const pluginReadMs = 30_000;

/**
 * What a read has come to: whole only when every request it made was answered, each with what it asked for or a
 * definite "not there" (a file's reasons), none failing for the connection's (a timeout, a dropped link or relay).
 */
export class FolderRead {
  /** A request failed for the connection's reasons, not the file's. */
  broken = false;
  /** Its bound passed: it asks nothing more. */
  stopped = false;

  /** Ended whole: its rows may take the place of rows kept, and are kept for slashRereadMs. */
  get whole(): boolean {
    return !this.broken && !this.stopped;
  }
}

/** What a plugin read has come to, and the rows of the plugin folders read so far. */
export class PluginRead extends FolderRead {
  rows: SlashFound[] = [];
}

/**
 * Whether a request failed for the file's reasons (missing, refused, not a file: passed over as built), not the
 * connection's: an SFTP status other than "no connection" (6) and "connection lost" (7).
 */
export function refusedForTheFile(error: unknown): boolean {
  if (error instanceof TranscriptNotFoundError) return true;
  const code = typeof error === "object" && error !== null ? (error as { code?: unknown }).code : undefined;
  return typeof code === "number" && code !== 6 && code !== 7;
}

class PluginReadStopped extends Error {}

/**
 * The reader as a read asks it: nothing once its bound passed, and a request that fails for the connection's
 * reasons noted (the read is then not whole).
 */
function watched(reader: FullReader, state: FolderRead): FullReader {
  const ask = <T>(work: () => Promise<T>): Promise<T> => {
    if (state.stopped) return Promise.reject(new PluginReadStopped());
    return work().catch((error: unknown) => {
      if (!refusedForTheFile(error)) state.broken = true;
      throw error;
    });
  };
  const checked = reader.realpathChecked;
  const out: FullReader = {
    locate: (session) => reader.locate(session),
    home: () => reader.home(),
    realpath: (path) => ask(() => (checked !== undefined ? checked.call(reader, path) : reader.realpath(path))).catch(() => null),
    list: (folder) => ask(() => reader.list(folder)),
    size: (path) => ask(() => reader.size(path)),
    read: (path, offset, max, options) => ask(() => reader.read(path, offset, max, options)),
  };
  const { fileSize, fileStart } = reader;
  if (fileSize !== undefined) out.fileSize = (path) => ask(() => fileSize.call(reader, path));
  if (fileStart !== undefined) out.fileStart = (path, max, held) => ask(() => fileStart.call(reader, path, max, held));
  return out;
}

/**
 * The rows of Claude Code's plugins that are switched on, after the person's own (`own`): at most
 * slashPluginRowsLeft of them, a real file already among `own` passed over, the plugins' folders side by side in the
 * plugins' order. Anything that does not read, does not parse or leads outside home is passed over without a word
 * (none at all when the list does not read). `state` holds the rows of the folders read so far and stops the read
 * once its bound passed.
 */
export async function readPluginRows(
  reader: FullReader,
  transcriptPath: string,
  cwd: string | null,
  home: string,
  source: SlashSource,
  own: readonly SlashFound[],
  state?: PluginRead,
): Promise<SlashFound[]> {
  const left = slashPluginRowsLeft(own.length);
  const listPath = pluginListPath(transcriptPath, home);
  if (left === 0 || listPath === null) return [];
  const list = await readSettingsFile(reader, home, listPath, slashPluginListBytes);
  const plugins = list === null ? null : slashPlugins(list, cwd, home);
  if (plugins === null || plugins.length === 0) return [];
  // Nearest first; a file is read only while a plugin's key is named in none read so far.
  const switches: ReadonlyMap<string, boolean>[] = [];
  for (const path of pluginSettingsPaths(transcriptPath, cwd, home)) {
    if (plugins.every((plugin) => switches.some((file) => file.has(plugin.key)))) break;
    const text = await readSettingsFile(reader, home, path);
    const kept = text === null ? null : keepEnabledPlugins(text);
    if (kept !== null) switches.push(kept);
  }
  const steps: FolderStep[] = [];
  for (const plugin of plugins.filter((each) => pluginSwitchedOn(each.key, switches)).slice(0, slashPluginLimit)) {
    // Its folder as listed is inside home (slashPlugins); where it really leads must be too. Asked once, for both
    // its folders.
    let real: Promise<string | null> | null = null;
    const realOf = (): Promise<string | null> =>
      (real ??= reader.realpath(plugin.installPath).then(
        (path) => (path !== null && insideRoots([home], path) ? path : null),
        () => null,
      ));
    for (const kind of source === "claude" ? (["commands", "skills"] as const) : (["skills"] as const)) {
      steps.push({
        place: async () => {
          const at = await realOf();
          const folder = at === null ? undefined : pluginFolders(plugin.name, at, source).find((each) => each.kind === kind);
          return folder === undefined ? null : { folder, roots: slashFolderRoots(folder, cwd, home) };
        },
        key: (folderReal) => `${plugin.name}:${kind}:${folderReal}`,
      });
    }
  }
  const taken = new Set(own.map((item) => item.file));
  /** Each folder's rows in order, a real file once (none of `own`), at most `left`. */
  const rowsOf = (folders: readonly (readonly SlashFound[] | null)[]): SlashFound[] => {
    const files = new Set(taken);
    const out: SlashFound[] = [];
    for (const found of folders) {
      for (const item of onePerFile(found ?? [])) {
        if (out.length >= left || files.has(item.file)) continue;
        files.add(item.file);
        out.push(item);
      }
    }
    return out;
  };
  const found = await readFolders(
    reader,
    steps,
    left,
    taken,
    (folders) => {
      if (state !== undefined && !state.stopped) state.rows = rowsOf(folders);
    },
    true,
  );
  return rowsOf(found);
}

/**
 * A pane's own rows kept: the newest read's that ended whole (null: none yet; the first read's, whole or not), and
 * the read running now (its rows once it ends: its own when it ended whole, else the rows kept).
 */
interface Kept {
  rows: readonly SlashFound[] | null;
  /** When the read that gave `rows` started. */
  at: number;
  reading: Promise<readonly SlashFound[]> | null;
}

/** A pane's plugin rows kept: the newest whole read's (null: none yet), and the newest read, running or ended. */
interface PluginsKept {
  whole: readonly SlashFound[] | null;
  /** When the read that gave `whole` started. */
  at: number;
  /** The person's own rows `whole` was read after (their real files, in order): other own rows, other plugin rows. */
  after: string | null;
  /** The newest read: its rows when it ends or meets its bound, and whether it ended whole (null while it runs). */
  last: { rows: Promise<readonly SlashFound[]>; whole: boolean | null } | null;
}

/** The person's own rows of a pane, and what its plugins' rows are kept under (null: none for this source). */
interface Own {
  readonly found: readonly SlashFound[];
  /** Newer rows are being read (in the background when `found` are the older ones). */
  readonly reading: boolean;
  readonly home: string;
  readonly pluginKey: string | null;
  /** The pane's own rows as the plugins are to be read after: the newest, once a read running ends. */
  readonly newest: Promise<readonly SlashFound[]>;
}

/** The first answer: the rows to show now, and whether newer rows or the plugins' rows are still being read (ask `more`). */
export interface SlashAnswer {
  readonly entries: readonly SlashEntry[];
  readonly more: boolean;
}

export class SlashFolderEntries {
  private readonly kept = new Map<string, Kept>();
  private readonly plugins = new Map<string, PluginsKept>();
  private readonly homes = new Map<string, Promise<string | null>>();
  private readonly slots = new Map<string, SlashSlots>();
  private tail: Promise<unknown> = Promise.resolve();
  private backgroundTail: Promise<unknown> = Promise.resolve();
  private readonly pluginTails: Record<"plugins" | "background", Promise<unknown>> = { plugins: Promise.resolve(), background: Promise.resolve() };

  constructor(
    private readonly now: () => number = Date.now,
    private readonly pluginBoundMs: number = pluginReadMs,
    private readonly sends: Pick<SlashSendGate, "busy" | "idle"> = slashSends,
  ) {}

  /**
   * The entries of a pane's folders for `source`, the plugins' rows too: the first answer, then, when it says
   * more is coming, the newest. `machine` names the machine and its connection: a reconnect is a new key, read
   * afresh. A reader that cannot name its home, resolve a path or list a folder reads nothing (the built-in rows
   * stand alone).
   */
  async load(reader: SlashFolderReader, machine: string, source: SlashSource, transcriptPath: string, cwd: string | null): Promise<readonly SlashEntry[]> {
    const first = await this.answer(reader, machine, source, transcriptPath, cwd);
    if (!first.more) return first.entries;
    return (await this.more(reader, machine, source, transcriptPath, cwd)) ?? first.entries;
  }

  /**
   * The first answer when the menu opens: the rows kept, whatever their age, the plugins' with them when a whole
   * plugin read is kept; nothing kept, the person's and the project's rows as soon as their own read ends. Rows
   * older than slashRereadMs start one read in the background, and a plugin read starts when none whole is kept
   * fresh (unless one runs); `more` says so.
   */
  async answer(reader: SlashFolderReader, machine: string, source: SlashSource, transcriptPath: string, cwd: string | null): Promise<SlashAnswer> {
    const own = await this.own(reader, machine, source, transcriptPath, cwd, false);
    if (own === null) return { entries: [], more: false };
    if (own.pluginKey === null || !canRead(reader)) return { entries: shown(source, own.found, []), more: own.reading };
    let plugins = this.plugins.get(own.pluginKey);
    if (plugins === undefined) {
      plugins = { whole: null, at: 0, after: null, last: null };
      this.plugins.set(own.pluginKey, plugins);
      while (this.plugins.size > 32) this.plugins.delete(this.plugins.keys().next().value!);
    }
    const fresh = plugins.whole !== null && this.now() - plugins.at < slashRereadMs && plugins.after === filesOf(own.found);
    // None whole kept, one that did not end whole, an old one, or own rows being read again (the plugins' fill what
    // they leave): read again, unless a read runs.
    if ((!fresh || own.reading) && plugins.last?.whole !== null) this.readPlugins(plugins, reader, machine, transcriptPath, cwd, own);
    return { entries: shown(source, own.found, plugins.whole ?? []), more: own.reading || plugins.last?.whole === null };
  }

  /**
   * The newest rows once the pane's reads running now have ended (its own read, then its plugin read, or that read's
   * rows at its bound): the person's own, then the plugins'. Null when the pane has no rows to read.
   */
  async more(reader: SlashFolderReader, machine: string, source: SlashSource, transcriptPath: string, cwd: string | null): Promise<readonly SlashEntry[] | null> {
    const own = await this.own(reader, machine, source, transcriptPath, cwd, true);
    if (own === null) return null;
    const plugins = own.pluginKey === null ? undefined : this.plugins.get(own.pluginKey);
    if (plugins === undefined) return shown(source, own.found, []);
    const last = plugins.last;
    const rows = last === null ? null : await last.rows;
    // A plugin read that did not end whole never takes the place of whole rows kept.
    return shown(source, own.found, rows === null || (last!.whole === false && plugins.whole !== null) ? (plugins.whole ?? []) : rows);
  }

  /**
   * The person's and the project's rows (kept per machine, source and folders, one read at a time): those kept,
   * whatever their age (`wait`: the newest, once a read running ends); nothing kept, once their read ends. Kept rows
   * older than slashRereadMs start one read.
   */
  private async own(reader: SlashFolderReader, machine: string, source: SlashSource, transcriptPath: string, cwd: string | null, wait: boolean): Promise<Own | null> {
    if (!canRead(reader)) return null;
    const home = await this.homeOf(reader, machine);
    if (home === null) return null;
    // Claude Code's skills alone (a word in a message) are the skills of its one list: the same read, kept once.
    const read: SlashSource = source === "claude-skills" ? "claude" : source;
    const folders = slashFolders(read, transcriptPath, cwd, home);
    if (folders.length === 0) return null;
    const paths = folders.map((folder) => folder.path);
    const key = JSON.stringify([machine, read, paths]);
    let kept = this.kept.get(key);
    if (kept === undefined) {
      kept = { rows: null, at: 0, reading: null };
      this.kept.set(key, kept);
      // A bounded memory: the oldest go first.
      while (this.kept.size > 32) this.kept.delete(this.kept.keys().next().value!);
    }
    if (kept.reading === null && (kept.rows === null || this.now() - kept.at >= slashRereadMs)) {
      const entry = kept;
      const at = this.now();
      // Behind rows shown: a read in the background, its own turn and fewer requests at once.
      const behind = entry.rows !== null;
      const state = new FolderRead();
      const ask = limited(reader, this.slotsOf(machine), behind ? "background" : "own", state);
      const run = (): Promise<SlashFound[]> => readSlashFolders(ask, folders, cwd, home, slashFoldersShareRows(read));
      const reading: Promise<readonly SlashFound[]> = (
        behind
          ? this.inBackground(run, () => {
              state.broken = true;
            })
          : this.inTurn(run)
      )
        .then(
          (rows) => {
            // Only a read that ended whole takes the place of rows kept (a first read's rows are kept as they are).
            if (entry.reading === reading && (state.whole || entry.rows === null)) {
              entry.rows = rows;
              entry.at = at;
            }
            return entry.rows ?? rows;
          },
          () => {
            state.broken = true;
            return entry.rows ?? [];
          },
        )
        .finally(() => {
          if (entry.reading === reading) entry.reading = null;
        });
      entry.reading = reading;
    }
    const running = kept.reading;
    const newest = running ?? Promise.resolve(kept.rows ?? []);
    // The rows kept answer at once while newer ones are read, unless the newest are asked for.
    const older = !wait && kept.rows !== null && running !== null;
    const found = older ? kept.rows! : await newest;
    // The plugins' rows depend on the pane's folder (its settings, a projectPath) and the plugin list too.
    const listPath = read === "claude" ? pluginListPath(transcriptPath, home) : null;
    const pluginKey = listPath === null ? null : JSON.stringify([machine, read, paths, cwd, listPath]);
    return { found, reading: older, home, pluginKey, newest };
  }

  /**
   * A plugin read for a pane, after the one before it has ended (requests and all) and the pane's own rows are the
   * newest, under its own bound: its rows when it ends, or the rows read so far at the bound. Kept as whole only when
   * it ended whole.
   */
  private readPlugins(kept: PluginsKept, reader: FullReader, machine: string, transcriptPath: string, cwd: string | null, own: Own): void {
    const state = new PluginRead();
    const at = this.now();
    // Behind whole rows shown: a read in the background, its own turn, fewer requests at once and a bound as much
    // longer.
    const lane = kept.whole !== null ? "background" : "plugins";
    const boundMs = lane === "background" ? this.pluginBoundMs * Math.max(1, Math.floor(slashRequestsAtOnce / slashBackgroundAtOnce)) : this.pluginBoundMs;
    const last: { rows: Promise<readonly SlashFound[]>; whole: boolean | null } = { rows: Promise.resolve([]), whole: null };
    let finished: Promise<unknown> = Promise.resolve();
    const run = async (): Promise<readonly SlashFound[]> => {
      const found = await own.newest;
      const after = filesOf(found);
      // The rows kept are fresh and were read after these very own rows: nothing to ask.
      if (kept.whole !== null && kept.after === after && this.now() - kept.at < slashRereadMs) {
        last.whole = true;
        return kept.whole;
      }
      const reading = readPluginRows(limited(watched(reader, state), this.slotsOf(machine), lane), transcriptPath, cwd, own.home, "claude", found, state).catch(() => {
        state.broken = true;
        return null;
      });
      finished = reading;
      let timer: ReturnType<typeof setTimeout> | undefined;
      const bound = new Promise<"bound">((resolve) => {
        timer = setTimeout(() => resolve("bound"), boundMs);
      });
      const ended = await Promise.race([reading, bound]);
      clearTimeout(timer);
      if (ended === "bound") state.stopped = true;
      last.whole = state.whole;
      const rows = ended === "bound" || ended === null ? [...state.rows] : ended;
      if (state.whole && kept.last === last) {
        kept.whole = rows;
        kept.at = at;
        kept.after = after;
      }
      return rows;
    };
    last.rows = this.pluginTails[lane].then(run, run);
    this.pluginTails[lane] = last.rows.then(
      () => finished,
      () => finished,
    );
    kept.last = last;
  }

  private homeOf(reader: FullReader, machine: string): Promise<string | null> {
    const known = this.homes.get(machine);
    if (known !== undefined) return known;
    // Asked before any other request of the connection's reads: outside its slots (after a send out now, though).
    const host = hostOf(machine);
    const home = (this.sends.busy(host) ? this.sends.idle(host).then(() => reader.home()) : reader.home()).catch(() => null);
    this.homes.set(machine, home);
    void home.then((value) => {
      if (value === null && this.homes.get(machine) === home) this.homes.delete(machine);
    });
    while (this.homes.size > 32) this.homes.delete(this.homes.keys().next().value!);
    return home;
  }

  /** The connection's requests at once, all its reads together. */
  private slotsOf(machine: string): SlashSlots {
    let slots = this.slots.get(machine);
    if (slots === undefined) {
      const host = hostOf(machine);
      const sends = this.sends;
      slots = new SlashSlots(slashRequestsAtOnce, { busy: () => sends.busy(host), idle: () => sends.idle(host) });
      this.slots.set(machine, slots);
      while (this.slots.size > 32) this.slots.delete(this.slots.keys().next().value!);
    }
    return slots;
  }

  /** One own read at a time: each waits for the one before it to end. */
  private inTurn(read: () => Promise<SlashFound[]>): Promise<readonly SlashFound[]> {
    const turn = this.tail.then(read, read);
    this.tail = turn.catch(() => undefined);
    return turn.catch(() => []);
  }

  /** One own read in the background at a time, apart from those the person waits for (a failed one: none whole). */
  private inBackground(read: () => Promise<SlashFound[]>, onFailure?: () => void): Promise<readonly SlashFound[]> {
    const turn = this.backgroundTail.then(read, read);
    this.backgroundTail = turn.catch(() => undefined);
    return turn.catch(() => {
      onFailure?.();
      return [];
    });
  }
}

/** The machine of a connection's key (`host#connection`). */
function hostOf(machine: string): string {
  const at = machine.lastIndexOf("#");
  return at < 0 ? machine : machine.slice(0, at);
}

/** The real files of a pane's own rows, in order: what its plugin rows were read after. */
function filesOf(own: readonly SlashFound[]): string {
  return JSON.stringify(own.map((item) => item.file));
}

/**
 * The rows shown: the person's own, then the plugins' (whenever each was read: a real file once, none among the
 * own, at most what the own leave of slashFolderEntries); skills alone for a word in a message.
 */
function shown(source: SlashSource, own: readonly SlashFound[], plugins: readonly SlashFound[]): SlashEntry[] {
  const files = new Set(own.map((item) => item.file));
  const added: SlashFound[] = [];
  const left = slashPluginRowsLeft(own.length);
  for (const item of plugins) {
    if (added.length >= left || files.has(item.file)) continue;
    files.add(item.file);
    added.push(item);
  }
  return [...own, ...added].filter((item) => source !== "claude-skills" || item.kind === "skills").map((item) => item.entry);
}
