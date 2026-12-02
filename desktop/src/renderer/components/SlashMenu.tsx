// The menu above the message box (shared/slash-menu.ts holds its rules): it
// opens when one of the agent's characters is typed first into the empty
// box (commands and skills), or typed at the start of a word in the middle of
// a message (skills only: Claude Code's "/", Codex's "$"); it filters as you
// type on, takes Up, Down, Return, Tab and Esc while it shows rows, and a pick
// (a key or a click) puts the character, the name and one space in the box
// (in a message, in place of that word only). A pick sends nothing. In a
// message the list shows once a letter follows the character, and it is only
// an offer: no row is marked, and Return and Up stay the box's own until Down
// marks a row (Tab picks, a click picks, Esc closes).

import { useEffect, useRef, useState, useSyncExternalStore, type ReactElement } from "react";

import {
  filterEntries,
  slashEntries,
  slashMenuAllowed,
  slashMenuKey,
  slashMenuOnCaret,
  slashMenuOnEdit,
  slashMenuText,
  slashOpenerOf,
  slashOpenersFor,
  slashPickInWord,
  slashPickText,
  slashWordMenuAllowed,
  slashWordCloses,
  slashWordKey,
  slashWordOpenersFor,
  slashWordShows,
  type SlashEntry,
  type SlashMenuKeyPress,
  type SlashMenuOpen,
} from "../../shared/slash-menu";
import { slashMenuEntries } from "../chat/slash-menu-entries";

export interface SlashMenuArgs {
  readonly hostId: string;
  readonly paneId: string;
  /** What the pane's read rows belong to (slash-menu-entries.ts scopeKey): another empties them and closes the menu. */
  readonly scope: string;
  readonly kind: string | null | undefined;
  readonly isAgent: boolean;
  /** Pictures or files being attached: no menu. */
  readonly attachments: number;
  /** The box answers a card now (or is otherwise not a message box): no menu. */
  readonly blocked: boolean;
  readonly text: string;
  /** Puts a pick's text in the box (the draft's edit), the caret at `caret` (absent: the end); nothing is sent. */
  readonly put: (text: string, caret?: number) => void;
}

export interface SlashMenuControl {
  /**
   * The box's text changed, from `before` to `after`, the caret at `caret` after it (absent: the end); `typed`
   * false for a paste, a drop or an input method's text (absent: typed).
   */
  edited(before: string, after: string, caret?: number, typed?: boolean): void;
  /** The caret moved (or a selection was made) without an edit. */
  moved(start: number, end: number): void;
  /** A key in the box: true when the menu took it (also a held repeat of the key that made a pick). */
  keyDown(press: SlashMenuKeyPress & { readonly repeat?: boolean }): boolean;
  /** A key let go in the box: the key that made a pick is free again. */
  keyUp(key: string): void;
  /** The box lost focus: no key is held any more. */
  blur(): void;
  /** The list, or null while it shows no rows. */
  readonly view: ReactElement | null;
}

export function useSlashMenu(args: SlashMenuArgs): SlashMenuControl {
  const { hostId, paneId, scope, kind, text } = args;
  const [open, setOpen] = useState<SlashMenuOpen | null>(null);
  const [caret, setCaret] = useState(text.length);
  // The marked row, where and which; null: none (in a message, until Down marks one; at the start of the box, the
  // first).
  const [marked, setMarked] = useState<{ readonly index: number; readonly name: string } | null>(null);
  // The row shown marked, by name: newer rows that land while the menu is open keep it marked while it is still
  // listed (Return picks the row the person saw marked); typing marks the first again.
  const shownMark = useRef<string | null>(null);
  const listRef = useRef<HTMLDivElement | null>(null);
  // The Return or Tab that made a pick, until its keyup (or the box's blur): its repeats do nothing, so a held
  // Return never goes on to send the picked text.
  const held = useRef<string | null>(null);
  useSyncExternalStore(slashMenuEntries.subscribe, slashMenuEntries.version, slashMenuEntries.version);
  const allowed = !args.blocked && slashMenuAllowed({ isAgent: args.isAgent, kind, attachments: args.attachments });
  const characters = allowed ? slashOpenersFor(kind).map((opener) => opener.character) : [];
  // In a message: skills only, also with something attached (the Send stays an ordinary message).
  const wordCharacters = !args.blocked && slashWordMenuAllowed({ isAgent: args.isAgent, kind }) ? slashWordOpenersFor(kind).map((opener) => opener.character) : [];
  // Open only while it may show and the box still holds what it opened on (in a message: the caret in its word).
  const query = open === null || !(open.at === null ? characters : wordCharacters).includes(open.character) ? null : slashMenuText(open, text, caret);
  const shown = query === null ? null : open;
  const word = shown?.at !== null && shown?.at !== undefined;
  const opener = shown === null ? null : slashOpenerOf(kind, shown.character, word);
  const matching: SlashEntry[] =
    shown === null || opener === null || query === null
      ? []
      : filterEntries(slashEntries(opener.source, slashMenuEntries.extra(hostId, paneId, scope, shown.character, word)), query);
  // In a message, a lone character (or one that is not followed by a letter) shows no list.
  const rows = word && !slashWordShows(query ?? "") ? [] : matching;
  const waiting = shown !== null && slashMenuEntries.waiting(hostId, paneId, scope, shown.character, word);
  const markedName = marked?.name ?? (word ? null : shownMark.current);
  const still = markedName === null ? -1 : rows.findIndex((row) => row.name === markedName);
  const at = rows.length === 0 ? (word ? null : 0) : word && marked === null ? null : still >= 0 ? still : Math.min(marked?.index ?? 0, rows.length - 1);
  useEffect(() => {
    shownMark.current = shown === null || at === null ? null : (rows[at]?.name ?? null);
  });
  // In a message, no row matching (once main has answered), or a first character that is not a letter, closes it:
  // typing on never brings it back in that word.
  const closes = word && slashWordCloses(query ?? "", matching.length, waiting);
  useEffect(() => {
    if (closes) setOpen(null);
  }, [closes]);
  // Another pane, or another agent, session, run, folder or connection in it: the menu closes and the rows read
  // for the old one go.
  useEffect(() => {
    setOpen(null);
    setMarked(null);
    shownMark.current = null;
    slashMenuEntries.scope(hostId, paneId, scope);
  }, [hostId, paneId, scope]);
  // The marked row stays in view as Up and Down move.
  useEffect(() => {
    const row = listRef.current?.querySelector?.(".sm-row.on") as { scrollIntoView?: (options: object) => void } | null | undefined;
    row?.scrollIntoView?.({ block: "nearest" });
  }, [at, shown]);
  const pick = (entry: SlashEntry): void => {
    if (shown === null) return;
    setOpen(null);
    setMarked(null);
    shownMark.current = null;
    if (shown.at === null) {
      args.put(slashPickText(shown.character, entry.name));
      return;
    }
    // In a message: only the word, from its character to the caret; the rest stays, the caret after the pick.
    const picked = slashPickInWord(text, shown.at, caret, shown.character, entry.name);
    setCaret(picked.caret);
    args.put(picked.text, picked.caret);
  };
  return {
    edited: (before, after, at = after.length, typed = true) => {
      const next = slashMenuOnEdit(shown, { before, after, caret: at, typed }, characters, wordCharacters);
      setCaret(at);
      setMarked(null);
      shownMark.current = null;
      setOpen(next);
      // Opened now: main is asked for the rows it adds (read only when it keeps none fresh).
      if (next !== null && shown === null) slashMenuEntries.ask(window.herdrDesktop, hostId, paneId, scope, next.character, next.at !== null);
    },
    moved: (start, end) => {
      setCaret(start);
      if (shown === null || shown.at === null) return;
      // A selection, or the caret out of the word, closes it.
      if (start !== end || slashMenuOnCaret(shown, text, start) === null) setOpen(null);
    },
    keyDown: (press) => {
      if (held.current !== null) {
        // A repeat of the press that picked is taken and does nothing; a new press (its keyup was missed) is free.
        if (press.key === held.current && press.repeat !== false) return true;
        held.current = null;
      }
      if (shown === null) return false;
      // In a message the list is only an offer until Down marks a row; at the start of the box, as ever.
      const action = word ? slashWordKey(press, at, rows.length) : slashMenuKey(press, at ?? 0, rows.length);
      if (action === null) return false;
      if (action.type === "move") setMarked({ index: action.index, name: rows[action.index]?.name ?? "" });
      else if (action.type === "pick") {
        held.current = press.key;
        pick(rows[action.index]!);
      } else setOpen(null);
      return true;
    },
    keyUp: (key) => {
      if (key === held.current) held.current = null;
    },
    blur: () => {
      held.current = null;
    },
    view:
      shown === null || rows.length === 0 ? null : (
        <div className="slash-menu" role="listbox" aria-label={shown.character === "$" || word ? "Skills" : "Commands"} ref={listRef}>
          {rows.map((entry, index) => (
            <div
              key={entry.name}
              role="option"
              aria-selected={index === at}
              className={index === at ? "sm-row on" : "sm-row"}
              // The box keeps the keys: a press never takes its focus.
              onMouseDown={(event) => {
                event.preventDefault();
                pick(entry);
              }}
              // In a message only Down marks a row: a pointer passing over the list never makes Return pick.
              onMouseEnter={word ? undefined : () => setMarked({ index, name: entry.name })}
            >
              <span className="sm-n">{`${shown.character}${entry.name}`}</span>
              {entry.description === "" ? null : <span className="sm-d">{entry.description}</span>}
            </div>
          ))}
        </div>
      ),
  };
}
