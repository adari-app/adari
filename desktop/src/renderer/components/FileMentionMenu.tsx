import { useEffect, useMemo, useRef, useState, type KeyboardEvent } from "react";
import { scoreFields } from "../../shared/sidebar-prefs";
import { useEscapeOwner } from "./escape-owners";

const composerTypedInserters = new WeakMap<HTMLTextAreaElement, (character: string) => void>();

/** Registers a Composer textarea's typed-edit handler so type-to-focus shares the same menu triggers. */
export function registerComposerTypedInput(textarea: HTMLTextAreaElement, insert: (character: string) => void): () => void {
  composerTypedInserters.set(textarea, insert);
  return () => {
    if (composerTypedInserters.get(textarea) === insert) composerTypedInserters.delete(textarea);
  };
}

/** Forwards a type-to-focus character through the textarea's own typed-edit handler; true when handled. */
export function forwardComposerTypedInput(textarea: HTMLTextAreaElement, character: string): boolean {
  const insert = composerTypedInserters.get(textarea);
  if (insert === undefined) return false;
  insert(character);
  return true;
}

export function mentionAt(text: string, caret: number) {
  const match = /(?:^|\s)@([^\s@]*)$/u.exec(text.slice(0, caret));
  if (!match) return null;
  const query = match[1]!;
  return { start: caret - query.length - 1, query };
}

export function rankFiles(paths: readonly string[], query: string): string[] {
  if (!query) return paths.slice(0, 30);
  const ranked: { path: string; score: number }[] = [];
  for (const path of paths) {
    const score = scoreFields(query, [
      { text: path.slice(path.lastIndexOf("/") + 1), weight: 1.15 },
      { text: path, weight: 1 },
    ]);
    if (score !== null) ranked.push({ path, score });
  }
  return ranked.sort((a, b) => b.score - a.score || a.path.length - b.path.length).slice(0, 30).map(item => item.path);
}

export function insertMention(text: string, start: number, end: number, path: string) {
  const prefix = text.slice(0, start) + "@" + path + " ";
  return { text: prefix + text.slice(end).replace(/^ /, ""), caret: prefix.length };
}

export function useFileMentionMenu(
  hostId: string, paneId: string, scope: string, text: string, enabled: boolean,
  put: (next: string, caret: number) => void,
) {
  const [edit, setEdit] = useState<{ text: string; start: number; caret: number; query: string } | null>(null);
  const [paths, setPaths] = useState<string[] | null>(null);
  const [index, setIndex] = useState(0);
  const held = useRef<string | null>(null);
  const list = useRef<HTMLDivElement>(null);
  const open = enabled && edit !== null && edit.text === text;
  useEscapeOwner(open);
  useEffect(() => {
    setEdit(null);
    held.current = null;
  }, [hostId, paneId, scope, enabled]);
  useEffect(() => {
    if (!open) return;
    let current = true;
    setPaths(null);
    void window.herdrDesktop.fileIndex?.(hostId, paneId).then(
      result => { if (current) setPaths(result); },
      () => { if (current) setPaths([]); },
    );
    return () => { current = false; };
  }, [open, hostId, paneId, scope]);
  const rows = useMemo(() => (open && paths ? rankFiles(paths, edit.query) : []), [open, paths, edit]);
  useEffect(() => {
    list.current?.querySelector?.(".on")?.scrollIntoView?.({ block: "nearest" });
  }, [index, rows]);

  const pick = (path: string) => {
    if (!open) return;
    const next = insertMention(text, edit.start, edit.caret, path);
    setEdit(null);
    put(next.text, next.caret);
  };
  return {
    edited(after: string, caret: number, typed: boolean, deleting: boolean) {
      const match = enabled && (typed || deleting) ? mentionAt(after, caret) : null;
      const starts = typed && match?.query === "" && after.slice(0, caret - 1) === text.slice(0, caret - 1);
      setEdit(match && (starts || (open && match.start === edit.start)) ? { ...match, caret, text: after } : null);
      setIndex(0);
    },
    moved(start: number, end: number) {
      setEdit(current => current && (start !== end || start !== current.caret) ? null : current);
    },
    blur() { held.current = null; setEdit(null); },
    keyUp(key: string) { if (held.current === key) held.current = null; },
    keyDown(event: KeyboardEvent<HTMLTextAreaElement>): boolean {
      if (event.nativeEvent.isComposing || event.nativeEvent.keyCode === 229) return false;
      if (event.repeat && held.current === event.key) return true;
      if (!open || event.metaKey || event.ctrlKey || event.altKey || event.shiftKey) return false;
      if (event.key === "Escape") setEdit(null);
      else if (event.key === "ArrowUp" || event.key === "ArrowDown") {
        const delta = event.key === "ArrowUp" ? -1 : 1;
        if (rows.length) setIndex((index + delta + rows.length) % rows.length);
      } else if (event.key === "Enter" || event.key === "Tab") {
        held.current = event.key;
        if (rows[index]) pick(rows[index]);
        else if (paths !== null) setEdit(null);
      } else return false;
      return true;
    },
    view: !open ? null : (
      <div className="slash-menu file-mentions" role="listbox" aria-label="Workspace files" ref={list}>
        {rows.length === 0 ? <div className="sm-row"><span className="sm-d">{paths ? "No matching files" : "Reading files…"}</span></div> : null}
        {rows.map((path, i) => {
          const slash = path.lastIndexOf("/");
          return (
            <div key={path} title={path} role="option" aria-selected={index === i} className={index === i ? "sm-row on" : "sm-row"}
              onMouseEnter={() => setIndex(i)} onMouseDown={event => event.preventDefault()} onClick={() => pick(path)}>
              <span className="sm-n">{path.slice(slash + 1)}</span>
              <span className="sm-d">{path.slice(0, slash + 1)}</span>
            </div>
          );
        })}
      </div>
    ),
  };
}
