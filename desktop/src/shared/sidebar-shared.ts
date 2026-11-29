// How a machine's workspaces are arranged in the sidebar (their order and
// which are folded), shared by the Mac app and the iPhone and iPad app
// through one small file on that machine: `~/.adari/sidebar.json` in its
// login folder, never under Herdr's own folders. Each app reads and writes it
// over the connection it already has; nothing goes to Herdr and nothing
// leaves the machine. The same rules, case for case, are HerdrKit's
// SidebarShared.swift; both apps write the same bytes for the same
// arrangement.
//
// The file: two-space JSON and a final newline (JSON.stringify(file, null, 2)),
// one entry per Herdr session name, `folded` sorted:
//
//   {
//     "version": 1,
//     "sessions": {
//       "default": {
//         "order": [ { "id": "w2", "seen": 1763900000000 }, ... ],
//         "folded": [ "w5" ]
//       }
//     }
//   }
//
// `order` is the saved order the sidebar already keeps (sidebar-model.ts
// PlacedWorkspace, at most 500, read as the local one is), `folded` the
// workspace ids folded, at most 500. A rewrite keeps every key it does not
// know, at the top and inside the session's entry, and every other session's
// entry, with the same values in the same places, written in the form above
// (other spacing, or a number spelled 1.50e0, comes back in that form with the
// same value). A file Adari cannot use (larger than 256 KB, not a JSON
// object, a version other than 1, a number or an escape it cannot write back
// exactly, `sessions` or the session's entry not an object) is never
// rewritten: the app keeps its own arrangement.
//
// The steps per saved machine entry (the app's own arrangement for it, kept as
// before, and a mark across launches):
// - a read (after a connect, a change of the file, the phone's return to the
//   front): with a change the person made still waiting to be written (the
//   mark's `pending`), that change is written instead; with a mark for another
//   place (the entry edited to another login, host, port or session; a host
//   name in other letter case is the same place), the app's
//   arrangement was that place's: the file's is taken (none there: Herdr's
//   order, nothing folded), nothing written, a change waiting for the old
//   place dropped; the first time the entry meets the file (no mark at all,
//   an arrangement kept from before the file was shared), or the session
//   not in the file (no file, or no entry), field by field: the file's where
//   it holds something, the app's own where the file's is empty, written back
//   when that differs (nothing written, no file made, when the app's own is
//   empty); after that, the file's replaces the app's own. Taking the file's
//   never writes.
// - the first meeting's write (the mark's `meeting`, which names the fields
//   the app brought: the order, the folded, or both) stays a first meeting up
//   to the file as the write reads it fresh: only those fields can go in, and
//   only where the file still holds nothing for them; every other field is
//   the file's as it is then, also an empty one (a fold another device took
//   out meanwhile stays out). Nothing is written when nothing of the app's own
//   is left to add. Another device that wrote in between wins.
// - a change of the app's own arrangement (a move, a fold, an unfold a reveal
//   made): marked pending and written whole, unless it is what the file
//   holds (a first meeting's write still waiting becomes this change); before
//   the entry ever met the file, it stays the app's own until it does.
// - a write that went (or found the file already so) clears the mark; one
//   that failed keeps it, and is not tried again until the next read.

import { inexactNumberIn, jsonObjectOf, loneSurrogateIn } from "./json-exact";
import { decodePlaced, workspaceOrderCap, type PlacedWorkspace, type SidebarFoldState } from "./sidebar-model";

/** The file, in the machine's login folder. */
export const sharedSidebarRelativePath = ".adari/sidebar.json";
export const sharedSidebarDisplayPath = "~/.adari/sidebar.json";
/** A larger file is never read or rewritten. */
export const maximumSharedSidebarBytes = 256 * 1_024;
/** The only version this build reads and writes. */
export const sharedSidebarVersion = 1;
/** The most folded workspaces a session's entry keeps (the order keeps workspaceOrderCap). */
export const sharedFoldedCap = 500;

/** One session's arrangement: the saved order (gone workspaces included) and the folded workspaces, sorted. */
export interface SharedArrangement {
  readonly order: readonly PlacedWorkspace[];
  readonly folded: readonly string[];
}

export const emptyArrangement: SharedArrangement = { order: [], folded: [] };

/** The file as a read found it. */
export type SharedSidebarFile =
  | { readonly kind: "absent" }
  /** There, but never rewritten (the reason, for the diagnostics line). */
  | { readonly kind: "unusable"; readonly reason: string }
  /** The whole file, and the session's arrangement in it (null: no entry for the session). */
  | { readonly kind: "usable"; readonly object: Record<string, unknown>; readonly session: SharedArrangement | null };

const isObject = (value: unknown): value is Record<string, unknown> => typeof value === "object" && value !== null && !Array.isArray(value);

const own = (object: Record<string, unknown>, key: string): unknown => (Object.prototype.hasOwnProperty.call(object, key) ? object[key] : undefined);

/** Sets `key` as an own property, whatever its name (a session called `__proto__` included). */
function put(object: Record<string, unknown>, key: string, value: unknown): void {
  Object.defineProperty(object, key, { value, enumerable: true, writable: true, configurable: true });
}

/** Folded ids as the file keeps them: each once, sorted by UTF-16 units (JavaScript's sort), at most 500. */
export function sharedFolded(ids: Iterable<string>): string[] {
  return [...new Set(ids)].sort().slice(0, sharedFoldedCap);
}

/** A session entry's `folded` as read: a list of at most 500 strings, else none. */
function foldedOf(raw: unknown): string[] {
  if (!Array.isArray(raw) || raw.length > sharedFoldedCap || !raw.every((id) => typeof id === "string")) return [];
  return sharedFolded(raw as string[]);
}

/** A session entry's arrangement: each field read on its own, a malformed one as empty. */
function arrangementOfEntry(entry: Record<string, unknown>): SharedArrangement {
  return { order: decodePlaced(own(entry, "order")) ?? [], folded: foldedOf(own(entry, "folded")) };
}

/** The file's bytes (null: not there) read for `session`. */
export function readSharedSidebar(data: Uint8Array | null, session: string): SharedSidebarFile {
  if (data === null) return { kind: "absent" };
  if (data.length > maximumSharedSidebarBytes) return { kind: "unusable", reason: `larger than ${maximumSharedSidebarBytes / 1_024} KB` };
  const read = jsonObjectOf(data);
  if (read === null) return { kind: "unusable", reason: "not a JSON object" };
  const inexact = inexactNumberIn(read.text);
  if (inexact !== null) return { kind: "unusable", reason: `holds the number ${inexact}, which cannot be written back exactly` };
  const lone = loneSurrogateIn(read.text);
  if (lone !== null) return { kind: "unusable", reason: `holds the escape ${lone}, which cannot be written back exactly` };
  const version = own(read.object, "version");
  if (version !== sharedSidebarVersion) return { kind: "unusable", reason: `version ${JSON.stringify(version) ?? "missing"}, not ${sharedSidebarVersion}` };
  const sessions = own(read.object, "sessions");
  if (sessions === undefined) return { kind: "usable", object: read.object, session: null };
  if (!isObject(sessions)) return { kind: "unusable", reason: "its sessions are not an object" };
  const entry = own(sessions, session);
  if (entry === undefined) return { kind: "usable", object: read.object, session: null };
  if (!isObject(entry)) return { kind: "unusable", reason: `its entry for the session ${JSON.stringify(session)} is not an object` };
  return { kind: "usable", object: read.object, session: arrangementOfEntry(entry) };
}

/** A session entry with `arrangement` in it: its other keys with their values, in their places; `order`, then `folded`, for a new one. */
function entryWith(old: Record<string, unknown> | undefined, arrangement: SharedArrangement): Record<string, unknown> {
  const order = arrangement.order.map((placed) => ({ id: placed.id, seen: placed.seen }));
  const folded = sharedFolded(arrangement.folded);
  const next: Record<string, unknown> = {};
  let placedOrder = false;
  let placedFolded = false;
  for (const [key, value] of Object.entries(old ?? {})) {
    if (key === "order") {
      put(next, key, order);
      placedOrder = true;
    } else if (key === "folded") {
      put(next, key, folded);
      placedFolded = true;
    } else {
      put(next, key, value);
    }
  }
  if (!placedOrder) put(next, "order", order);
  if (!placedFolded) put(next, "folded", folded);
  return next;
}

/**
 * The file's bytes with `session`'s arrangement set (a file that was absent: a new one), or null when they would be
 * larger than 256 KB. Everything else in a usable file keeps its value and its place, written in the apps' form.
 */
export function sharedSidebarBytes(file: SharedSidebarFile, session: string, arrangement: SharedArrangement): Uint8Array | null {
  if (file.kind === "unusable") return null;
  const old = file.kind === "usable" ? file.object : { version: sharedSidebarVersion };
  const oldSessions = own(old, "sessions");
  const sessions: Record<string, unknown> = {};
  let placedEntry = false;
  for (const [key, value] of Object.entries(isObject(oldSessions) ? oldSessions : {})) {
    if (key === session) {
      put(sessions, key, entryWith(isObject(value) ? value : undefined, arrangement));
      placedEntry = true;
    } else {
      put(sessions, key, value);
    }
  }
  if (!placedEntry) put(sessions, session, entryWith(undefined, arrangement));
  const next: Record<string, unknown> = {};
  let placedSessions = false;
  for (const [key, value] of Object.entries(old)) {
    if (key === "sessions") {
      put(next, key, sessions);
      placedSessions = true;
    } else {
      put(next, key, value);
    }
  }
  if (!placedSessions) put(next, "sessions", sessions);
  const data = new TextEncoder().encode(`${JSON.stringify(next, null, 2)}\n`);
  return data.length > maximumSharedSidebarBytes ? null : data;
}

export function sameArrangement(a: SharedArrangement, b: SharedArrangement): boolean {
  return (
    a.order.length === b.order.length &&
    a.order.every((placed, index) => placed.id === b.order[index]!.id && placed.seen === b.order[index]!.seen) &&
    a.folded.length === b.folded.length &&
    a.folded.every((id, index) => id === b.folded[index])
  );
}

export function isEmptyArrangement(a: SharedArrangement): boolean {
  return a.order.length === 0 && a.folded.length === 0;
}

/** The app's own arrangement for the machine `mac` (its key in the fold state), as the file would keep it. */
export function arrangementOf(state: SidebarFoldState, mac: string): SharedArrangement {
  return { order: (state.workspaceOrder?.[mac] ?? []).slice(0, workspaceOrderCap), folded: sharedFolded(state.foldedWorkspaces[mac] ?? []) };
}

/** The fold state with `arrangement` as the machine's order and folded workspaces (everything else as it was). */
export function adoptArrangement(state: SidebarFoldState, mac: string, arrangement: SharedArrangement): SidebarFoldState {
  const folded: Record<string, readonly string[]> = { ...state.foldedWorkspaces };
  if (arrangement.folded.length === 0) delete folded[mac];
  else folded[mac] = [...arrangement.folded];
  const order: Record<string, readonly PlacedWorkspace[]> = { ...state.workspaceOrder };
  if (arrangement.order.length === 0) delete order[mac];
  else order[mac] = arrangement.order.map((placed) => ({ id: placed.id, seen: placed.seen }));
  const { workspaceOrder: _old, ...rest } = state;
  return { ...rest, foldedWorkspaces: folded, ...(Object.keys(order).length === 0 ? {} : { workspaceOrder: order }) };
}

/** The fields a first meeting brings into the file: the order, the folded workspaces, or both. */
export type SharedFields = "order" | "folded" | "both";

const bringsOrder = (fields: SharedFields): boolean => fields !== "folded";
const bringsFolded = (fields: SharedFields): boolean => fields !== "order";

/**
 * The first meeting, field by field, for the fields it brings (`fields`, both at first): the app's own where the file
 * holds nothing for one of them; the file's everywhere else, also where it is empty.
 */
export function firstMeeting(own: SharedArrangement, file: SharedArrangement, fields: SharedFields = "both"): SharedArrangement {
  return {
    order: bringsOrder(fields) && file.order.length === 0 ? own.order : file.order,
    folded: bringsFolded(fields) && file.folded.length === 0 ? own.folded : file.folded,
  };
}

/** The fields of the app's own the first meeting (bringing `fields`) puts into `file` (null: none, nothing to write). */
export function firstMeetingBrings(own: SharedArrangement, file: SharedArrangement, fields: SharedFields = "both"): SharedFields | null {
  const order = bringsOrder(fields) && file.order.length === 0 && own.order.length > 0;
  const folded = bringsFolded(fields) && file.folded.length === 0 && own.folded.length > 0;
  return order && folded ? "both" : order ? "order" : folded ? "folded" : null;
}

/**
 * Where a saved machine entry's file entry is: the machine's account (`user@host:port`, or "local") and its Herdr
 * session, the host name in lower case (one machine however its letters were typed; the login, the port and the
 * session as they are).
 */
export function sharedPlace(address: string, session: string): string {
  return `${hostInLowerCase(address)} ${session}`;
}

/**
 * Two places are one: the same login, host name with its letter case set aside, port and session (a mark kept with
 * the host name as it was typed, before places were made so, too). Another spelling of the machine (an IP address
 * for its name, a trailing dot, an alias) is another place: nothing here can tell it is the same machine.
 */
export function samePlace(a: string, b: string): boolean {
  return placeKey(a) === placeKey(b);
}

/** The host name (after the account's last `@`, with its port) in lower case. */
function hostInLowerCase(address: string): string {
  const at = address.lastIndexOf("@");
  return at < 0 ? address : address.slice(0, at + 1) + address.slice(at + 1).toLowerCase();
}

/** A place with its host name in lower case (the account is up to the first space, the session after it). */
function placeKey(place: string): string {
  const space = place.indexOf(" ");
  return space < 0 ? hostInLowerCase(place) : hostInLowerCase(place.slice(0, space)) + place.slice(space);
}

/**
 * What the app keeps per saved machine entry across launches: the place it last met the file (an entry edited to
 * another account or session takes the file's there), and whether a write of its own waits there: a change the
 * person made (written whole), or, with `meeting`, the first meeting's, naming the fields the app brought (only those
 * go in, where the file as its write finds it still holds nothing for them).
 */
export interface SharedMark {
  readonly place: string;
  readonly pending: boolean;
  readonly meeting?: SharedFields;
}

/** What a write is for: a change the person made (the app's own written whole), or the first meeting, with its fields. */
export type SharedWriteIntent = "change" | "meeting-order" | "meeting-folded" | "meeting-both";

/** The write a mark waits for. */
export function sharedIntentOf(mark: SharedMark): SharedWriteIntent {
  return mark.meeting === undefined ? "change" : `meeting-${mark.meeting}`;
}

/** The arrangement a write puts into the file, which holds `inFile` for the session now (null: nothing). */
export function sharedWriteTarget(intent: SharedWriteIntent, own: SharedArrangement, inFile: SharedArrangement | null): SharedArrangement {
  if (intent === "change") return own;
  const fields: SharedFields = intent === "meeting-order" ? "order" : intent === "meeting-folded" ? "folded" : "both";
  return firstMeeting(own, inFile ?? emptyArrangement, fields);
}

/** What a read leads to. */
export interface SharedReadStep {
  /** The arrangement the app takes for the entry (absent: it keeps its own). */
  readonly adopt?: SharedArrangement;
  /** The app's own arrangement (after `adopt`) goes into the file. */
  readonly write: boolean;
  readonly mark: SharedMark;
  /** The session's arrangement in the file, as this read found it (empty: none there). */
  readonly base: SharedArrangement;
}

/** A read of the file for the entry at `place` (`inFile` null: no file, or no entry for the session). */
export function sharedReadStep(mark: SharedMark | null, place: string, inFile: SharedArrangement | null, own: SharedArrangement): SharedReadStep {
  const base = inFile ?? emptyArrangement;
  if (mark !== null && !samePlace(mark.place, place)) {
    // The app's arrangement was another place's (the entry edited to another account or session), a change waiting
    // there with it: this place's is the file's (none: Herdr's order, nothing folded), and nothing is written.
    return { ...(sameArrangement(base, own) ? {} : { adopt: base }), write: false, mark: { place, pending: false }, base };
  }
  const met = mark;
  if (met?.pending === true && met.meeting === undefined) {
    // A change the person made, still waiting: written whole (nothing to write when the file holds it).
    const write = inFile === null ? !isEmptyArrangement(own) : !sameArrangement(own, inFile);
    return { write, mark: { place, pending: write }, base };
  }
  if (met === null || met.meeting !== undefined || inFile === null) {
    // The first meeting (or one whose write is still to go: only the fields it brought; or the session gone from the
    // file), field by field; its write merges again into the file as the write finds it (sharedWriteTarget).
    const fields = met?.meeting ?? "both";
    const merged = firstMeeting(own, base, fields);
    const brings = firstMeetingBrings(own, base, fields);
    return {
      ...(sameArrangement(merged, own) ? {} : { adopt: merged }),
      write: brings !== null,
      mark: brings === null ? { place, pending: false } : { place, pending: true, meeting: brings },
      base,
    };
  }
  return { ...(sameArrangement(inFile, own) ? {} : { adopt: inFile }), write: false, mark: { place, pending: false }, base };
}

/**
 * A change of the app's own arrangement for the entry (`base`: the file's as last known on this connection, null:
 * not known; `writing`: a write for it is out now). Null mark: the entry never met the file, the change stays its own.
 * A first meeting's write still waiting becomes the person's change (written whole).
 */
export function sharedLocalStep(mark: SharedMark | null, base: SharedArrangement | null, own: SharedArrangement, writing: boolean): { readonly mark: SharedMark | null; readonly write: boolean } {
  if (mark === null) return { mark: null, write: false };
  if (!writing && base !== null && sameArrangement(own, base)) return { mark: { place: mark.place, pending: false }, write: false };
  return { mark: { place: mark.place, pending: true }, write: true };
}

/** A write that went, or found the file already so (`written`: the session's arrangement in the file now). */
export function sharedWrittenStep(mark: SharedMark, own: SharedArrangement, written: SharedArrangement): { readonly mark: SharedMark; readonly write: boolean } {
  const write = !sameArrangement(own, written);
  return { mark: { place: mark.place, pending: write }, write };
}

/** The marks as kept (entry id to mark); anything else in what was kept is left out. */
export function decodeSharedMarks(value: unknown): Record<string, SharedMark> {
  const marks: Record<string, SharedMark> = {};
  if (!isObject(value)) return marks;
  for (const [entry, raw] of Object.entries(value)) {
    if (!isObject(raw)) continue;
    const place = own(raw, "place");
    if (typeof place !== "string" || place === "") continue;
    const pending = own(raw, "pending") === true;
    // A first meeting's fields; `true` (kept before the fields were): both.
    const kept = own(raw, "meeting");
    const meeting = kept === "order" || kept === "folded" || kept === "both" ? kept : kept === true ? "both" : undefined;
    put(marks, entry, pending && meeting !== undefined ? { place, pending, meeting } : { place, pending });
  }
  return marks;
}
