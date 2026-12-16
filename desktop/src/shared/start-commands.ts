// The Mac's start command per agent kind (Sources/HerdrKit/AgentStartCommands.swift):
// `~/.adari/agents.json`, e.g. `{"claude": "cl"}`; while it is absent, the file
// from before the app's rename, `~/.herdr-companion/agents.json`. The
// main process reads the file; both sides use these rules.
//
// Settings › Chat › Start commands edits it too, one kind at a
// time (`editableStartKinds`): the main process writes `~/.adari/agents.json`
// over the machine's SFTP connection (src/main/start-commands-write.ts), with
// the reader's own checks (`startCommandSaveRefusal`), the other keys kept.
//
// The same file holds each covered CLI's update command (Settings ›
// Updates › Agent CLIs), under the key `<kind>.update`, e.g.
// `{"claude": "cl", "codex.update": "codex-update"}`: no new file and no new
// format, one more key per kind. Read here into `updates` (never into
// `commands`: no start types it); a file without one reads as none. Its rule is
// its own (updateCommandRefusal): one line, no control or invisible character,
// at most 200 characters, and anything a shell takes (quotes, `;`, an alias):
// it is typed exactly as written into a visible shell only after a click and a
// confirmation. A reader from before this round reads such a key as one more
// kind no agent has, and uses it nowhere.

import { quoteWord } from "./model-choices";
import { withNoDaemon } from "./codex-start";

/** The file, relative to the SSH account's home (SFTP resolves it against the login folder). */
export const startCommandsRelativePath = ".adari/agents.json";
export const startCommandsDisplayPath = `~/${startCommandsRelativePath}`;
/** The file before the app's rename, read only while the new one is absent; never written. */
export const legacyStartCommandsRelativePath = ".herdr-companion/agents.json";

/**
 * The first start-commands file there is, the new one first: null when
 * neither is there. A read that fails is not an absence and is not passed over.
 */
export async function readFirstStartCommandsFile(read: (relativePath: string) => Promise<Uint8Array | null>): Promise<Uint8Array | null> {
  for (const path of [startCommandsRelativePath, legacyStartCommandsRelativePath]) {
    const data = await read(path);
    if (data !== null) return data;
  }
  return null;
}
/** A command's limit, in characters (Unicode scalars). */
export const maximumCommandLength = 64;
/** A bigger file is not read. */
export const maximumStartCommandsBytes = 16 * 1_024;

export type StartCommandsStatus =
  /** There is no file: every kind starts as Herdr starts it. */
  | { readonly type: "absent" }
  /** Read. A kind whose command was refused is in `refused`. */
  | { readonly type: "read" }
  /** The file was not read (why). */
  | { readonly type: "malformed"; readonly reason: string }
  /** The machine did not give the file (why); the next use asks again. */
  | { readonly type: "unreadable"; readonly reason: string };

const directoryKeys = new Set(["CLAUDE_CONFIG_DIR", "CODEX_HOME", "OPENCODE_DATA_HOME", "XDG_CONFIG_HOME", "XDG_DATA_HOME"]);

const secretKeyPattern =
  /(?:^|_)(?:API_?KEY|ACCESS_?KEY(?:_ID)?|PRIVATE_?KEY|SECRET_?KEY|AUTH_?KEY|SIGNING_?KEY|SECRET|PASSWORD|PASSWD|PASS|PAT|CREDENTIAL|CREDENTIALS)(?:$|_)|(?:^|_)(?:TOKEN|AUTH_?TOKEN|ACCESS_?TOKEN|REFRESH_?TOKEN|SESSION_?TOKEN|BEARER_?TOKEN|API_?TOKEN|BOT_?TOKEN)$|(?:APIKEY|ACCESSKEY|PRIVATEKEY|SECRETKEY|PASSWORD|PASSWD|AUTHTOKEN|CREDENTIAL)$|_(?:KEY|KEY_ID|TOKEN|SECRET|PASSWORD|PASSWD|PASS|PAT|CREDENTIAL|CREDENTIALS)$/i;

/** True when a JSON property or env variable name looks like a credential or secret key. */
export function isSecretKey(key: string): boolean {
  const normalized = key.trim().replace(/([a-z0-9])([A-Z])/g, "$1_$2").replace(/-/g, "_");
  return normalized !== "" && secretKeyPattern.test(normalized);
}

/** Refusal when command text contains an inline secret-bearing assignment (never echoing the value). */
export function secretAssignmentRefusal(command: string): string | null {
  for (const segment of command.split(/[\s;&|()]+/)) {
    if (!segment.includes("=")) continue;
    const parts = segment.split("=");
    for (let i = 0; i < parts.length - 1; i += 1) {
      const candidate = parts[i]!.replace(/^['"]+|['"]+$/g, "").replace(/^-+/, "");
      if (/^[A-Za-z_][A-Za-z0-9_-]*$/.test(candidate) && isSecretKey(candidate)) {
        return "its command cannot contain credential assignments";
      }
    }
  }
  return null;
}

/** True when a parsed JSON value contains any secret-bearing property name anywhere inside it. */
export function hasSecretProperty(value: unknown): boolean {
  if (Array.isArray(value)) return value.some(hasSecretProperty);
  if (value === null || typeof value !== "object") return false;
  for (const [k, v] of Object.entries(value as Record<string, unknown>)) {
    if (isSecretKey(k) || hasSecretProperty(v)) return true;
  }
  return false;
}

export interface AgentSeat {
  readonly seatTag?: string;
  readonly env?: Readonly<Record<string, string>>;
}

export function hasSeatMetadata(seat: AgentSeat | null | undefined): boolean {
  return seat !== null && seat !== undefined && (seat.seatTag !== undefined || (seat.env !== undefined && Object.keys(seat.env).length > 0));
}

export function parseSeat(value: unknown): AgentSeat | null {
  if (!value || typeof value !== "object" || Array.isArray(value)) return null;
  const v = value as Record<string, unknown>;
  if (Object.keys(v).some((key) => !["command", "seatTag", "env"].includes(key))) return null;
  if (v.seatTag !== undefined && (typeof v.seatTag !== "string" || lineRefusal(v.seatTag))) return null;
  const seatTag = v.seatTag?.trim();
  if (seatTag !== undefined && (!seatTag || [...seatTag].length > 24)) return null;
  const env: Record<string, string> = {};
  if (v.env !== undefined) {
    if (!v.env || typeof v.env !== "object" || Array.isArray(v.env)) return null;
    for (const [key, path] of Object.entries(v.env)) {
      if (!directoryKeys.has(key) || typeof path !== "string" || !path.trim() || lineRefusal(path)) return null;
      env[key] = path;
    }
  }
  return { seatTag, env };
}

/** Expand only the remote home prefix. Everything else stays one literal shell word. */
export function quoteSeatDirectory(path: string): string {
  return path === "~" || path.startsWith("~/") ? '"$HOME"' + quoteWord(path.slice(1)) : quoteWord(path);
}

/** Validate the plain executable separately. Only the generated assignments contain shell quoting. */
export function seatCommand(commands: AgentStartCommands | null, kind: string, command: string): string {
  const seat = commands?.seats && Object.hasOwn(commands.seats, kind) ? commands.seats[kind] : undefined;
  if (!seat) return command;
  const env = parseSeat(seat)?.env;
  if (!env) throw new Error("Invalid seat environment.");
  const prefix = Object.keys(env).sort().map((key) => `${key}=${quoteSeatDirectory(env[key]!)}`);
  return [...prefix, command].join(" ");
}

export interface AgentStartCommands {
  readonly seats?: Readonly<Record<string, AgentSeat>>;
  readonly status: StartCommandsStatus;
  /** Kind → the command to type, only those that passed. */
  readonly commands: Readonly<Record<string, string>>;
  /** Kind → why its command is not used (an update command's refusal under its key, `codex.update`). */
  readonly refused: Readonly<Record<string, string>>;
  /** Kind → its update command (the file's `<kind>.update`), only those that passed; absent: none. */
  readonly updates?: Readonly<Record<string, string>>;
}

/** The key a kind's update command has in the file ("codex.update"). */
export function updateCommandKey(kind: string): string {
  return `${kind}.update`;
}

/** The kind an update command's key names ("codex.update": "codex"), or null for any other key. */
export function updateKindOfKey(key: string): string | null {
  if (!key.endsWith(".update")) return null;
  const kind = key.slice(0, -".update".length);
  return kind === "" || kind.includes(".") ? null : kind;
}

/** An update command's limit, in characters (Unicode scalars). */
export const maximumUpdateCommandLength = 200;

/** Why `command` is not used as an update command, or null when it may be: one line, no control or invisible character, at most 200 characters. */
export function updateCommandRefusal(command: string): string | null {
  if (command.trim() === "") return "its command is empty";
  if ([...command].length > maximumUpdateCommandLength) return `its command is longer than ${maximumUpdateCommandLength} characters`;
  return lineRefusal(command) ?? secretAssignmentRefusal(command);
}

/** The character checks both commands share: one line, no control or invisible character (no length). */
function lineRefusal(command: string): string | null {
  for (const scalar of command) {
    if (/[\p{Zl}\p{Zp}]/u.test(scalar)) return "its command has a line break";
    if (/\p{Cc}/u.test(scalar)) return scalar === "\n" || scalar === "\r" || scalar === "\u0085" ? "its command has a line break" : "its command has a control character";
    if (/\p{Cf}/u.test(scalar)) return "its command has an invisible formatting character";
  }
  return null;
}

/** Why `command` may not be saved as an update command (empty: none, the key goes); null when it may. */
export function updateCommandSaveRefusal(command: string): string | null {
  if (command === "") return null;
  const read = updateCommandRefusal(command);
  return read === null ? null : `The command ${read.replace(/^its command /, "")}.`;
}

/** The machine's update command for `kind`, or null (none set). */
export function updateCommandFor(commands: AgentStartCommands, kind: string): string | null {
  const updates = commands.updates;
  return updates !== undefined && Object.hasOwn(updates, kind) ? updates[kind]! : null;
}

export const absentStartCommands: AgentStartCommands = { status: { type: "absent" }, commands: {}, refused: {} };

export function startCommandsWith(status: StartCommandsStatus, commands: Record<string, string> = {}, refused: Record<string, string> = {}): AgentStartCommands {
  return { status, commands, refused };
}

/** The command for `kind`, or null for Herdr's default. */
export function commandFor(commands: AgentStartCommands, kind: string): string | null {
  return Object.hasOwn(commands.commands, kind) ? commands.commands[kind]! : null;
}

/** Why `command` is not typed into a shell, or null when it may be: one line, no control or invisible character, at most 64 characters. */
export function startCommandRefusal(command: string): string | null {
  if (command.trim() === "") return "its command is empty";
  if ([...command].length > maximumCommandLength) return `its command is longer than ${maximumCommandLength} characters`;
  return lineRefusal(command) ?? secretAssignmentRefusal(command);
}

/** The characters a start command's words are made of. */
const commandCharacters = /^[A-Za-z0-9._/+\-=:,@]*$/;

/**
 * Why `command` is not a plain command the chip may fill; null when it is:
 * words separated by single spaces, each only of letters, digits and
 * `. _ / + - = : , @`, where a word may begin with `~/` but not with `=`.
 */
export function plainCommandRefusal(command: string): string | null {
  if (command === "") return "is empty";
  const words = command.split(" ");
  if (words.some((word) => word === "")) return "is not words separated by single spaces";
  for (const word of words) {
    if (word.startsWith("=")) return "has a word that starts with \u201c=\u201d";
    const rest = word.startsWith("~/") ? word.slice(2) : word;
    if (!commandCharacters.test(rest)) {
      const bad = [...rest].find((c) => !commandCharacters.test(c))!;
      const shown = /\p{Cc}/u.test(bad) ? `U+${bad.codePointAt(0)!.toString(16).toUpperCase().padStart(4, "0")}` : `\u201c${bad}\u201d`;
      return `has ${shown}, not allowed in a plain command`;
    }
  }
  const secret = secretAssignmentRefusal(command);
  return secret === null ? null : secret.replace(/^its command /, "");
}

/**
 * What New agent does for `kind`: type the Mac's
 * command when it is a plain command (the Resume chip's rule: the executable
 * and plain words, nothing a shell would read as syntax), else Herdr's own
 * `agent.start`, with why the configured command was not typed.
 */
export type TypedStart = { readonly type: "typed"; readonly command: string } | { readonly type: "herdr"; readonly notTyped: string | null };

export function typedStart(commands: AgentStartCommands, kind: string): TypedStart {
  const command = commandFor(commands, kind);
  if (command === null) {
    // A command the file named but the read refused (a line break, a control character, too long).
    const refused = Object.hasOwn(commands.refused, kind) ? commands.refused[kind]! : null;
    return { type: "herdr", notTyped: refused === null ? null : `the ${kind} command in ${startCommandsDisplayPath} ${refused.replace(/^its command /, "")}` };
  }
  const refusal = plainCommandRefusal(command);
  // A Codex command whose program is `codex` gets `--no-daemon` once (codex-start.ts withNoDaemon).
  if (refusal === null) return { type: "typed", command: seatCommand(commands, kind, kind === "codex" ? withNoDaemon(command) : command) };
  return { type: "herdr", notTyped: `the ${kind} command in ${startCommandsDisplayPath} ${refusal}` };
}

/** How Cursor's agent starts when no command is set (and its Resume: `cursor agent --resume <id>`). */
export const cursorAgentCommand = "cursor agent";

/** One kind Settings › Chat edits: its name and the command Herdr types when none is set (the field's placeholder). */
export interface EditableStartKind {
  readonly kind: string;
  readonly name: string;
  readonly stock: string;
  /** The grey line under the row's name, or absent. */
  readonly note?: string;
}

/** Codex's row in Settings › Chat (its stock line stays `codex`). */
export const codexStartNote = "Adari adds --no-daemon so Chat can find the session.";

/**
 * The kinds whose start command the file sets and the app uses (New agent's typedStart, the Resume
 * chip's resumeStartCommand; restart's restartKinds for Claude Code, Codex and Grok Build, not Cursor Agent), Claude
 * Code first. Cursor's agent starts as `cursor agent` (Cursor's own CLI shim says "Use
 * 'cursor agent' or 'agent'"; with only the Cursor app, `cursor` is its launcher and takes `agent`; `cursor-agent` is an
 * older alias such a Mac does not have). Never a bare `agent`: Grok Build installs one too.
 */
export const editableStartKinds: readonly EditableStartKind[] = [
  { kind: "claude", name: "Claude Code", stock: "claude" },
  { kind: "codex", name: "Codex", stock: "codex", note: codexStartNote },
  { kind: "grok", name: "Grok Build", stock: "grok" },
  { kind: "cursor", name: "Cursor Agent", stock: cursorAgentCommand },
];

export function isEditableStartKind(value: unknown): value is string {
  return typeof value === "string" && editableStartKinds.some((entry) => entry.kind === value);
}

/** The stock default executable for `kind` when clearing a customized command while retaining seat metadata. */
export function stockCommandFor(kind: string): string {
  return editableStartKinds.find((entry) => entry.kind === kind)?.stock ?? kind;
}

/** The longest text the save request carries (a longer one is refused before any check: 64 characters is the limit). */
export const maximumSaveRequestLength = 1_024;

/**
 * Why `command` may not be saved as a start command, in a sentence; null when it may. Empty (after
 * the field's trim) saves no command: the kind starts with its stock command again. Otherwise the reader's checks,
 * both of them: at most 64 characters, one line, no control or invisible character (startCommandRefusal), and a
 * plain command New agent and Resume will type (plainCommandRefusal). A command the file would carry but the app
 * would not type is never written.
 */
export function startCommandSaveRefusal(command: string): string | null {
  if (command === "") return null;
  const read = startCommandRefusal(command);
  if (read !== null) return `The command ${read.replace(/^its command /, "")}.`;
  const plain = plainCommandRefusal(command);
  return plain === null ? null : `The command ${plain}.`;
}

/** The file's bytes (null: there is no file) as start commands. */
export function parseStartCommands(data: Uint8Array | null): AgentStartCommands {
  if (data === null) return absentStartCommands;
  if (data.length > maximumStartCommandsBytes) {
    return startCommandsWith({ type: "malformed", reason: `it is larger than ${maximumStartCommandsBytes / 1_024} KB` });
  }
  let text: string;
  try {
    text = new TextDecoder("utf-8", { fatal: true }).decode(data);
  } catch {
    return startCommandsWith({ type: "malformed", reason: "it is not UTF-8 text" });
  }
  let object: unknown;
  try {
    object = JSON.parse(text);
  } catch {
    object = null;
  }
  if (typeof object !== "object" || object === null || Array.isArray(object)) {
    return startCommandsWith({ type: "malformed", reason: 'it is not a JSON object such as {"claude": "cl"}' });
  }
  const commands: Record<string, string> = {};
  const refused: Record<string, string> = {};
  const updates: Record<string, string> = {};
  const seats: Record<string, AgentSeat> = {};
  for (const [kind, raw] of Object.entries(object as Record<string, unknown>)) {
    if (kind === "__proto__" || isSecretKey(kind)) continue;
    const seat = typeof raw === "string" || updateKindOfKey(kind) !== null ? null : parseSeat(raw);
    const value = seat ? (raw as Record<string, unknown>).command : raw;
    if (typeof value !== "string") {
      refused[kind] = "its command is not text";
      continue;
    }
    // An update command (`codex.update`): its own rule, kept apart (no start types it).
    const updateKind = updateKindOfKey(kind);
    if (updateKind !== null) {
      const why = updateCommandRefusal(value);
      if (why === null) updates[updateKind] = value;
      else refused[kind] = why;
      continue;
    }
    const reason = startCommandRefusal(value);
    if (reason === null) {
      commands[kind] = value;
      if (seat) seats[kind] = seat;
    }
    else refused[kind] = reason;
  }
  const read = startCommandsWith({ type: "read" }, commands, refused);
  return { ...read, ...(Object.keys(updates).length ? { updates } : {}), ...(Object.keys(seats).length ? { seats } : {}) };
}

/** A value from the main process (or anywhere untrusted) as start commands, or null when it is not one. */
export function isAgentStartCommands(value: unknown): value is AgentStartCommands {
  if (typeof value !== "object" || value === null) return false;
  const v = value as Record<string, unknown>;
  const status = v["status"] as Record<string, unknown> | null;
  const map = (raw: unknown) =>
    typeof raw === "object" && raw !== null && !Array.isArray(raw) && Object.values(raw).every((item) => typeof item === "string");
  return (
    typeof status === "object" &&
    status !== null &&
    ["absent", "read", "malformed", "unreadable"].includes(status["type"] as string) &&
    map(v["commands"]) &&
    map(v["refused"]) &&
    (v.seats === undefined || (v.seats !== null && typeof v.seats === "object" && !Array.isArray(v.seats) &&
      Object.values(v.seats).every((seat) => parseSeat(seat) !== null))) &&
    (v["updates"] === undefined || map(v["updates"]))
  );
}
