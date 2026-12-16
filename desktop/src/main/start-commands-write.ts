// Settings › Chat › Start commands saves one kind's start command into the
// machine's `~/.adari/agents.json`, over the machine's own SFTP connection
// (the transcript reader's, as the reads and uploads use).
//
// One save, in order, stopping at the first refusal with its reason:
//
// 1. the command passes the reader's checks (startCommandSaveRefusal: at most
//    64 characters, one line, no control or invisible character, a plain
//    command New agent and Resume will type); empty removes the kind's key, so
//    it starts with its stock command again;
// 2. the file as it is: absent (then the old `~/.herdr-companion/agents.json`,
//    when there, gives the keys to keep, as the reader read it while the new
//    file was absent; when it is there it must read as one JSON object,
//    or nothing is written); a regular file read whole (at most the reader's 16 KB),
//    UTF-8, one JSON object, or the save is refused and nothing is written; a
//    symlink is followed and the file it names is the one replaced (a dotfiles
//    link stays a link); anything else is refused;
// 3. every key it does not edit kept as it is, in its place (JSON values,
//    written again as JSON with two-space indents); the result at most 16 KB;
//    a file with a number JSON.parse cannot give back
//    exactly (9007199254740993, 1e400) is refused, nothing made or written;
// 4. `~/.adari` made (0700) when it is missing;
// 5. a temporary file beside the real one, created exclusively with the file's
//    mode (0600 for a new file), written and closed, then renamed over the file
//    in one step (OpenSSH's posix-rename): a reader sees the old file or the
//    new one, never part of one. A failure takes the temporary file away again.
//
// What it returns is the new file as the reader reads it; the main process
// keeps it as the machine's start commands (src/main/start-commands.ts), so
// New agent and Resume use it from then on, and restart for the kinds it
// restarts (Claude Code, Codex, Grok Build).
//
// Settings › Updates › Agent CLIs saves a CLI's update command the
// same way, as the key `<kind>.update` (start-commands.ts updateCommandKey),
// with its own check in step 1 (updateCommandSaveRefusal: one line, no control
// or invisible character, at most 200 characters; quotes and `;` allowed) and
// every other step as above.

import {
  hasSeatMetadata,
  hasSecretProperty,
  isSecretKey,
  legacyStartCommandsRelativePath,
  maximumStartCommandsBytes,
  parseStartCommands,
  parseSeat,
  secretAssignmentRefusal,
  startCommandSaveRefusal,
  startCommandsDisplayPath,
  startCommandsRelativePath,
  stockCommandFor,
  updateCommandSaveRefusal,
  updateKindOfKey,
  type AgentStartCommands,
} from "../shared/start-commands";
import { inexactNumberIn, jsonObjectOf } from "../shared/json-exact";

/** What one path is: lstat's kind for `lstat`, the followed file's for `stat`. */
export interface StartFileInfo {
  readonly kind: "file" | "directory" | "symlink" | "other";
  /** The permission bits (no type bits). */
  readonly mode: number;
  readonly size: number;
  /** When it was last changed (Unix ms; whole seconds over SFTP), where the answer says. */
  readonly modifiedMs?: number;
  /** Its inode, where the answer says (This Mac's local calls do; SFTP does not). */
  readonly ino?: number;
}

/** The SFTP requests a save makes; `lstat` answers null for a path that is not there. */
export interface StartCommandsFileAccess {
  /** The login folder (SFTP's REALPATH of "."). */
  home(): Promise<string>;
  lstat(path: string): Promise<StartFileInfo | null>;
  stat(path: string): Promise<StartFileInfo>;
  realpath(path: string): Promise<string>;
  /** At most `limit` bytes from the file's start. */
  read(path: string, limit: number): Promise<Uint8Array>;
  mkdir(path: string, mode: number): Promise<void>;
  /** Creates `path` exclusively with `mode` (set again on the handle: the umask does not narrow it), writes `data`, closes it. */
  writeNew(path: string, data: Uint8Array, mode: number): Promise<void>;
  /** Renames `from` over `to` in one step, `to` replaced when it is there (POSIX rename). */
  replace(from: string, to: string): Promise<void>;
  remove(path: string): Promise<void>;
}

/** A refusal in words (the page shows "Not saved: " and this). */
export class StartCommandSaveError extends Error {}

/** A new file's mode, and the folder's. */
export const newStartCommandsMode = 0o600;
export const newStartCommandsFolderMode = 0o700;

export { inexactNumberIn };

/** The bytes as one JSON object, or the reason they are not one (the reader's words). */
function objectOf(data: Uint8Array, shown: string): Record<string, unknown> {
  if (data.length > maximumStartCommandsBytes) {
    throw new StartCommandSaveError(`${shown} is larger than ${maximumStartCommandsBytes / 1_024} KB, so Adari does not rewrite it. Change it on the machine.`);
  }
  const read = jsonObjectOf(data);
  if (read === null) {
    throw new StartCommandSaveError(`${shown} is not a JSON object such as {"claude": "cl"}, so Adari does not rewrite it. Fix it on the machine first.`);
  }
  const inexact = inexactNumberIn(read.text);
  if (inexact !== null) {
    throw new StartCommandSaveError(`${shown} holds the number ${inexact}, which Adari cannot write back exactly, so it does not rewrite the file. Change it on the machine.`);
  }
  return read.object;
}

export const parentOf = (path: string): string => {
  const slash = path.lastIndexOf("/");
  return slash <= 0 ? "/" : path.slice(0, slash);
};

/** `relative` in the login folder `home`. */
export const join = (home: string, relative: string): string => `${home === "/" ? "" : home}/${relative}`;

const reasonOf = (error: unknown): string => (error instanceof Error ? error.message : String(error));

/** Random hex for the temporary file's name. */
function randomHex(): string {
  const bytes = new Uint8Array(8);
  globalThis.crypto.getRandomValues(bytes);
  return [...bytes].map((byte) => byte.toString(16).padStart(2, "0")).join("");
}

export interface SaveOptions {
  /** The temporary file's random part (tests give their own). */
  readonly random?: () => string;
}

/** A file in `~/.adari` as it is now, before a rewrite: the path to replace, its mode and its bytes. */
export interface AdariFileNow {
  /** The path renamed over: the file itself, or the file its symlink names. */
  readonly target: string;
  /** Its permission bits (a new file's 0600). */
  readonly mode: number;
  /** At most the asked number of bytes from its start; null when nothing is there. */
  readonly data: Uint8Array | null;
}

/**
 * Step 2 for any file in `~/.adari`: `path` as it is now. Absent (lstat's "no such file"): nothing to keep.
 * A regular file, or a symlink to one (followed, so the file it names is the one replaced): its mode and its
 * first `limit` bytes. Anything else is refused in `shown`'s words.
 */
export async function adariFileNow(files: StartCommandsFileAccess, path: string, shown: string, limit: number): Promise<AdariFileNow> {
  const entry = await files.lstat(path);
  if (entry === null) return { target: path, mode: newStartCommandsMode, data: null };
  const target = entry.kind === "symlink" ? await files.realpath(path) : path;
  const real = entry.kind === "symlink" ? await files.stat(target) : entry;
  if (real.kind !== "file") throw new StartCommandSaveError(`${shown} is not a file, so Adari does not replace it.`);
  return { target, mode: real.mode & 0o7777, data: await files.read(target, limit) };
}

/**
 * Steps 4 and 5 for any file in `~/.adari` (`now` as adariFileNow read it): for a new file, the folder
 * made (0700) when it is missing (only `~/.adari` itself, never a folder a link points into); then a temporary
 * file beside the real one, made exclusively with the file's mode, written and closed, and one rename over it.
 * A failure takes the temporary file away again and throws StartCommandSaveError with the reason.
 */
export async function replaceAdariFile(files: StartCommandsFileAccess, now: AdariFileNow, data: Uint8Array, options: SaveOptions = {}): Promise<void> {
  const target = now.target;
  const directory = parentOf(target);
  if (now.data === null) {
    const folder = directory;
    const there = await files.lstat(folder);
    if (there === null) {
      try {
        await files.mkdir(folder, newStartCommandsFolderMode);
      } catch (error) {
        if ((await files.lstat(folder).catch(() => null))?.kind !== "directory") throw new StartCommandSaveError(`Could not make ~/.adari on the machine: ${reasonOf(error)}`);
      }
    } else if (there.kind !== "directory" && (there.kind !== "symlink" || (await files.stat(folder)).kind !== "directory")) {
      throw new StartCommandSaveError("~/.adari on the machine is not a folder, so the file is not saved.");
    }
  }

  // A temporary file beside the real one, then one rename over it.
  const name = target.slice(directory.length + 1);
  const temporary = `${directory === "/" ? "" : directory}/.${name}.${(options.random ?? randomHex)()}.adari-tmp`;
  try {
    await files.writeNew(temporary, data, now.mode);
  } catch (error) {
    await files.remove(temporary).catch(() => undefined);
    throw new StartCommandSaveError(`The machine did not take the new file: ${reasonOf(error)}`);
  }
  try {
    await files.replace(temporary, target);
  } catch (error) {
    await files.remove(temporary).catch(() => undefined);
    throw new StartCommandSaveError(`The machine did not put the new file in place: ${reasonOf(error)}`);
  }
}

/**
 * Saves `command` as `kind`'s start command (empty: removes it) in the machine's `~/.adari/agents.json`; the file as
 * the reader reads it after. `kind` may be an update command's key (`codex.update`): then its own check applies.
 * Throws StartCommandSaveError with the reason when it does not save.
 */
export async function saveStartCommand(files: StartCommandsFileAccess, kind: string, command: string, options: SaveOptions = {}): Promise<AgentStartCommands> {
  const refusal = updateKindOfKey(kind) === null ? startCommandSaveRefusal(command) : updateCommandSaveRefusal(command);
  if (refusal !== null) throw new StartCommandSaveError(refusal);

  const home = await files.home();
  const path = join(home, startCommandsRelativePath);

  // The file as it is now: the one to replace, the keys to keep, and its mode.
  const now = await adariFileNow(files, path, startCommandsDisplayPath, maximumStartCommandsBytes + 1);
  let keys: Record<string, unknown> = {};
  if (now.data !== null) {
    keys = objectOf(now.data, startCommandsDisplayPath);
  } else {
    // The reader reads the old file while the new one is absent; its keys stay in effect in the new one.
    // Only "no such file" is an absence. An old file that is there must read whole as one
    // JSON object, or nothing is written: a new file in front of it would drop its commands.
    const legacy = join(home, legacyStartCommandsRelativePath);
    const refused = (why: string) =>
      new StartCommandSaveError(
        `~/${legacyStartCommandsRelativePath}, the old file in use while ${startCommandsDisplayPath} is absent, ${why}, so a new file would drop its commands. Nothing was saved: fix the old file on the machine first.`,
      );
    const old = await files.lstat(legacy).catch((error: unknown) => {
      throw refused(`could not be read (${reasonOf(error)})`);
    });
    if (old !== null) {
      const real = old.kind === "symlink" ? await files.stat(legacy).catch((error: unknown) => {
        throw refused(`could not be read (${reasonOf(error)})`);
      }) : old;
      if (real.kind !== "file") throw refused("is not a file");
      const data = await files.read(legacy, maximumStartCommandsBytes + 1).catch((error: unknown) => {
        throw refused(`could not be read (${reasonOf(error)})`);
      });
      if (data.length > maximumStartCommandsBytes) throw refused(`is larger than ${maximumStartCommandsBytes / 1_024} KB`);
      const read = jsonObjectOf(data);
      if (read === null) throw refused("is not a JSON object");
      const inexact = inexactNumberIn(read.text);
      if (inexact !== null) throw refused(`holds the number ${inexact}, which Adari cannot write back exactly`);
      keys = read.object;
    }
  }

  // The edit: every other key as it was, in its place; this kind's set, or taken out.
  const next: Record<string, unknown> = {};
  let placed = false;
  for (const [key, value] of Object.entries(keys)) {
    const structured = value !== null && typeof value === "object" && !Array.isArray(value);
    const seat = structured ? parseSeat(value) : null;
    const inlineSecret =
      key !== kind &&
      ((typeof value === "string" && secretAssignmentRefusal(value) !== null) ||
        (structured &&
          typeof (value as Record<string, unknown>).command === "string" &&
          secretAssignmentRefusal((value as Record<string, unknown>).command as string) !== null));
    if (
      isSecretKey(key) ||
      hasSecretProperty(value) ||
      inlineSecret ||
      (structured && ("env" in value || "seatTag" in value) && seat === null)
    ) {
      throw new StartCommandSaveError("Remove unsupported seat settings from agents.json before saving.");
    }
    if (key === kind) {
      if (command !== "") {
        next[key] = seat !== null ? { ...(value as Record<string, unknown>), command } : command;
      } else if (seat !== null && hasSeatMetadata(seat)) {
        next[key] = { ...(value as Record<string, unknown>), command: stockCommandFor(kind) };
      }
      placed = true;
    } else {
      Object.defineProperty(next, key, { value, enumerable: true, writable: true, configurable: true });
    }
  }
  if (!placed && command !== "") next[kind] = command;
  const data = new TextEncoder().encode(`${JSON.stringify(next, null, 2)}\n`);
  if (data.length > maximumStartCommandsBytes) {
    throw new StartCommandSaveError(`${startCommandsDisplayPath} would be larger than ${maximumStartCommandsBytes / 1_024} KB, so it is not saved.`);
  }

  await replaceAdariFile(files, now, data, options);
  return parseStartCommands(data);
}
