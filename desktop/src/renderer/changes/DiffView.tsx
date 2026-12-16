// Virtual code rows keep their document indices. Inline cards add measured
// space after a row, never synthetic rows in the anchor index.
import { useEffect, useLayoutEffect, useMemo, useRef, useState, type KeyboardEvent, type ReactNode } from "react";
import type { DiffCommentDraft, DiffCommentIndex } from "../../shared/changes/diff-comments";
import { AgentGlyph } from "../components/agent-kind";
import { escapeOwners, useKeyOwner } from "../components/escape-owners";
import { ChatIcon, CheckIcon, CloseIcon, PlusIcon } from "../icons";
import { filename, lineLabel, type DiffCommentsStore, type Editor, type SendReview } from "./diff-comments-store";
import { diffLayout, rowAccessibilityText, rowHeight, rowSign, visibleRows, type DiffDocument, type DiffRow } from "../../shared/changes/diff";

/** How long "Copied" shows after a Copy (the code block's). */
const copiedMs = 1_500;
/** Rows drawn above and below the ones in sight. */
const overscan = 12;
/** The rows' side inset, in pixels. */
const inset = 14;

/** Copy, then "Copied" for a moment. */
function useCopied(): [boolean, () => void] {
  const [copied, setCopied] = useState(false);
  const timer = useRef<ReturnType<typeof setTimeout> | null>(null);
  useEffect(
    () => () => {
      if (timer.current !== null) clearTimeout(timer.current);
    },
    [],
  );
  const mark = (): void => {
    setCopied(true);
    if (timer.current !== null) clearTimeout(timer.current);
    timer.current = setTimeout(() => setCopied(false), copiedMs);
  };
  return [copied, mark];
}

function note(document: DiffDocument): string {
  const parts: string[] = [];
  if (document.files.length > 1) parts.push(`${document.files.length} files`);
  if (document.binary) parts.push("binary");
  if (document.cut) parts.push("cut");
  return parts.join(" · ");
}

export interface Review {
  store: DiffCommentsStore;
  agent: string;
  kind: string;
  send?: SendReview;
  openChat?: () => void;
  copy: (text: string) => void;
  busy?: boolean;
}

interface DiffProps {
  document: DiffDocument;
  copy: (text: string) => void;
  review?: Review;
  source?: string;
  index?: DiffCommentIndex;
  editKeys?: readonly (string | null)[];
  jump?: { id: string };
}

export function DiffView(props: DiffProps) {
  const { document, copy } = props;
  const [copied, markCopied] = useCopied();
  const extra = note(document);
  const summary = `${document.added} added, ${document.removed} removed` + (extra.length > 0 ? ", " + extra : "");
  return (
    <div className="diff" data-testid="changes-diff">
      <div className="diff-bar">
        <span className="diff-counts mono" aria-label={summary}>
          <span className="dc-add">{`+${document.added}`}</span>
          <span className="dc-del">{`−${document.removed}`}</span>
          {extra.length > 0 ? <span className="dc-note">{extra}</span> : null}
        </span>
        <span className="sp" />
        {props.review && props.index?.some(line => line?.filePath) && (
          <span className="diff-hint"><kbd>+</kbd> comment <kbd>⇧</kbd> click to extend</span>
        )}
        <button
          type="button"
          className={copied ? "diff-copy on" : "diff-copy"}
          aria-label={copied ? "Copied" : "Copy the diff"}
          onClick={() => {
            copy(document.copyText);
            markCopied();
          }}
        >
          {copied ? "Copied" : "Copy"}
        </button>
      </div>
      {document.rows.length === 0 ? <div className="diff-empty">Nothing to show for this file.</div> : <DiffLines {...props} />}
    </div>
  );
}

interface Slot {
  threads: DiffCommentDraft[];
  editing?: boolean;
}

export function DiffLines({ document, copy, review, source = "", index, editKeys, jump }: DiffProps) {
  const base = useMemo(() => diffLayout(document), [document]);
  const state = review?.store.snapshot();
  const editor = state?.editor?.source === source && state.editor.draft.status !== "outdated" ? state.editor : null;
  const editorRow = editor?.draft.anchor.endRowIndex;
  const slots = useMemo(() => {
    const map = new Map<number, Slot>();
    function slot(row: number) {
      if (!map.has(row)) map.set(row, { threads: [] });
      return map.get(row)!;
    }
    for (const c of state?.batch.comments ?? []) {
      if (c.status !== "outdated" && state?.sources.get(c.id) === source) slot(c.anchor.endRowIndex).threads.push(c);
    }
    if (editorRow !== undefined) slot(editorRow).editing = true;
    return map;
  }, [state?.batch, state?.sources, editorRow, source]);
  const [sizes, setSizes] = useState(new Map<number, number>());
  const layout = useMemo(() => {
    if (!slots.size) return base;
    let extra = 0;
    const offsets = base.offsets.map((top, row) => {
      const offset = top + extra;
      if (slots.has(row)) extra += sizes.get(row) ?? 0;
      return offset;
    });
    return { ...base, offsets, total: base.total + extra };
  }, [base, slots, sizes]);
  const scroller = useRef<HTMLDivElement | null>(null);
  const [view, setView] = useState({ top: 0, height: 800 });
  useEffect(() => {
    const element = scroller.current;
    if (element === null || typeof ResizeObserver === "undefined") return;
    const observer = new ResizeObserver(() => setView({ top: element.scrollTop, height: element.clientHeight }));
    observer.observe(element);
    return () => observer.disconnect();
  }, []);
  // New files mount their own scroller. A same-file replacement may reuse
  // this one, so drop just the transient selection on a new document.
  const [selection, select] = useState<{ origin: number; end: number } | null>(null);
  useLayoutEffect(() => {
    select(null);
    if (!scroller.current || jump || editor) return;
    scroller.current.scrollTop = 0;
    scroller.current.scrollLeft = 0;
  }, [document]);
  const range = visibleRows(layout, view.top, view.height, overscan);
  const gutter = useMemo(() => {
    let largest = document.largestNumber;
    for (const line of index ?? []) largest = Math.max(largest, line?.oldLine ?? 0, line?.newLine ?? 0);
    return largest ? Math.max(40, String(largest).length * 7 + 9) : 0;
  }, [document, index]);
  const width = `calc(${gutter * 2 + 22 + inset}px + 2ch + ${document.columns + 1}ch)`;
  const focus = useRef<number | null>(null);
  const origin = editor?.origin ?? selection?.origin;
  const active = editor?.draft.anchor;
  const start = active?.startRowIndex ?? (selection ? Math.min(selection.origin, selection.end) : -1);
  const end = active?.endRowIndex ?? (selection ? Math.max(selection.origin, selection.end) : -1);

  function move(row: number, extend: boolean, open: boolean, focused = row) {
    if (!review || !index?.[row]?.filePath) return;
    const from = extend ? origin ?? focused : row;
    if (index[from]?.runStart !== index[row].runStart) return;
    if (open || (extend && editor)) {
      review.store.compose(source, index, from, row, extend, editKeys);
      select(null);
    } else {
      focus.current = row;
      select({ origin: from, end: row });
    }
  }

  function openSelection(row: number, extend: boolean) {
    if (!review || !index?.[row]?.filePath) return;
    if (extend) {
      move(row, true, true);
      return;
    }
    const hasRange = selection?.end === row && selection.origin !== row;
    const from = hasRange ? selection.origin : row;
    if (index[from]?.runStart !== index[row].runStart) return;
    review.store.compose(source, index, from, row, false, editKeys);
    select(null);
  }

  function key(event: KeyboardEvent, row: number) {
    if (event.altKey || event.ctrlKey || event.metaKey || event.nativeEvent.isComposing || !index) return;
    if (event.key === "+") {
      event.preventDefault();
      event.stopPropagation();
      if (!event.repeat) openSelection(row, false);
    } else if (event.key === "ArrowUp" || event.key === "ArrowDown") {
      event.preventDefault();
      event.stopPropagation();
      const step = event.key === "ArrowUp" ? -1 : 1;
      let next = row + step;
      while (next >= 0 && next < index.length && !index[next]?.filePath) next += step;
      move(next, event.shiftKey, false, row);
    }
  }

  useLayoutEffect(() => {
    const el = scroller.current;
    const row = focus.current;
    if (!el || row === null) return;
    focus.current = null;
    const top = layout.offsets[row]!;
    if (top < el.scrollTop || top + layout.heights.line > el.scrollTop + el.clientHeight) {
      el.scrollTop = top < el.scrollTop ? top : top + layout.heights.line - el.clientHeight;
    }
    el.querySelector<HTMLElement>(`[data-line="${row}"]`)?.focus({ preventScroll: true });
  }, [selection, layout]);
  useLayoutEffect(() => {
    if (!jump) return;
    // A destination file reconciles and measures its cards on mount.
    const frame = requestAnimationFrame(() => {
      const target = scroller.current?.querySelector<HTMLElement>(`[data-comment="${jump.id}"]`);
      target?.scrollIntoView({ block: "center", inline: "nearest" });
      (target?.querySelector<HTMLElement>("textarea") ?? target)?.focus({ preventScroll: true });
    });
    return () => cancelAnimationFrame(frame);
  }, [jump, index]);

  // Only visible code rows, plus at most one batch of measured inline stacks.
  const drawn = new Set(slots.keys());
  for (let i = range.start; i < range.end; i++) drawn.add(i);
  if (selection) drawn.add(selection.end);
  const rows: ReactNode[] = [];
  let tabStop = selection?.end;
  for (const i of [...drawn].sort((a, b) => a - b)) {
    const row = document.rows[i];
    if (!row) continue;
    const top = layout.offsets[i]!;
    const height = rowHeight(row.kind, layout.heights);
    const slot = slots.get(i);
    const line = index?.[i];
    const enabled = review && line?.filePath;
    if (enabled && tabStop === undefined && i >= range.start) tabStop = i;
    const pending = slot?.threads.some(c => c.delivery !== "sent");
    const badge = slot?.threads.length ? (pending ? "comment in review" : "comment sent") : null;
    const control = enabled ? (
      <span className="diff-gutter">
        {badge && <span className={pending ? "diff-mark pending" : "diff-mark"} role="img" aria-label={badge}>
          {pending ? <ChatIcon size={11} /> : <CheckIcon size={11} />}
        </span>}
        <button type="button" className="diff-plus" tabIndex={-1} aria-label={"Comment on " + rowAccessibilityText(row)}
          onClick={event => {
            event.stopPropagation();
            openSelection(i, event.shiftKey);
          }}><PlusIcon size={12} /></button>
      </span>
    ) : <span className="diff-gutter" />;
    rows.push(drawRow(row, top, height, gutter, document, copy, line, control, enabled ? {
      "data-line": i, tabIndex: i === tabStop ? 0 : -1,
      onKeyDown: (event: KeyboardEvent) => key(event, i),
      onMouseDown: (event: React.MouseEvent) => { if (event.shiftKey) event.preventDefault(); },
      onClick: (event: React.MouseEvent) => move(i, event.shiftKey, event.shiftKey),
      "data-selected": i >= start && i <= end && (active || start !== end) ? true : undefined,
    } : {}));
    if (slot && review) {
      rows.push(
        <InlineStack key={"stack-" + i} top={top + height} row={i} setSizes={setSizes}>
          {slot.editing && editor && <CommentEditor review={review} editor={editor} />}
          {slot.threads.map(c => c.id === editor?.draft.id ? null : <Thread key={c.id} review={review} comment={c} />)}
        </InlineStack>,
      );
    }
  }
  return (
    <div className="diff-scroll" ref={scroller} onScroll={event => {
      const el = event.currentTarget;
      setView({ top: el.scrollTop, height: el.clientHeight });
    }}>
      <div className="diff-content" style={{ height: layout.total, width, minWidth: "100%" }}>{rows}</div>
    </div>
  );
}

/** One row (a plain element, so the rows in sight are the only ones made). */
function drawRow(row: DiffRow, top: number, height: number, gutter: number, document: DiffDocument, copy: (text: string) => void,
  line: DiffCommentIndex[number] | undefined, control: ReactNode, events: React.HTMLAttributes<HTMLDivElement> & { "data-line"?: number; "data-selected"?: boolean }) {
  const style = { top, height };
  switch (row.kind) {
    case "section":
      return (
        <div key={row.id} data-row={row.id} className="drow k-section" style={style} role="heading" aria-level={3} aria-label={row.text}>
          <span className="pin">{row.text}</span>
        </div>
      );
    case "notice":
      return (
        <div key={row.id} data-row={row.id} className="drow k-notice" style={style} aria-label={row.text}>
          <span className="pin">{row.text}</span>
        </div>
      );
    case "file": {
      const file = row.file === null ? undefined : document.files[row.file];
      const own = document.files.length > 1 && file !== undefined ? file.copyText : null;
      return (
        <div key={row.id} data-row={row.id} className="drow k-file" style={style} aria-label={rowAccessibilityText(row)}>
          <span className="dfile mono">{row.text}</span>
          {own === null ? null : (
            <button type="button" className="diff-copy file" aria-label="Copy this file's diff" onClick={() => copy(own)}>
              Copy file
            </button>
          )}
        </div>
      );
    }
    default:
      return (
        <div key={row.id} data-row={row.id} className={`drow k-${row.kind} mono`} style={style} aria-label={rowAccessibilityText(row)} {...events}>
          <span className="dn" style={{ width: gutter }}>{line?.oldLine}</span>
          <span className="dn" style={{ width: gutter }}>{line?.newLine ?? row.number}</span>
          {control}
          <span className="ds">{rowSign(row)}</span>
          <span className="dt">{row.text}</span>
        </div>
      );
  }
}

function InlineStack({ top, row, setSizes, children }: {
  top: number; row: number; children: ReactNode;
  setSizes: React.Dispatch<React.SetStateAction<Map<number, number>>>;
}) {
  const ref = useRef<HTMLDivElement>(null);
  useLayoutEffect(() => {
    const el = ref.current;
    if (!el) return;
    const measure = () => {
      const height = el.offsetHeight;
      setSizes(old => old.get(row) === height ? old : new Map(old).set(row, height));
    };
    measure();
    const observer = new ResizeObserver(measure);
    observer.observe(el);
    return () => observer.disconnect();
  }, [row, setSizes]);
  return <div className="diff-stack" style={{ top }} ref={ref}><div className="diff-cards">{children}</div></div>;
}

export function CommentEditor({ review, editor }: { review: Review; editor: Editor }) {
  const { store, agent, send, copy } = review;
  const busy = Boolean(review.busy);
  const { draft, editing, error } = editor;
  const { text, anchor } = draft;
  const outdated = draft.status === "outdated";
  const comments = store.snapshot().batch.comments;
  const queued = comments.some(c => c.delivery !== "sent");
  const sending = comments.some(c => c.delivery === "sending");
  const [focused, setFocused] = useState(false);
  // App captures Shift-Command-Return for triage before React sees it.
  useKeyOwner(focused);
  const input = useRef<HTMLTextAreaElement>(null);
  useLayoutEffect(() => {
    const el = input.current;
    if (!el || escapeOwners.any()) return;
    if (!store.consumeFocus(editor.focusSeq)) return;
    el.focus({ preventScroll: true });
    el.parentElement?.scrollIntoView({ block: "nearest", inline: "nearest" });
  }, [store, editor.focusSeq]);
  const save = (now: boolean) => {
    if (now && (busy || sending || outdated)) return;
    const id = store.save();
    if (now && id) void store.deliver(agent, send, copy, id);
  };
  const label = "Comment on " + filename(anchor.filePath) + " · " + lineLabel(anchor);
  return (
    <div className="diff-editor" data-comment={editing ? draft.id : undefined} onFocus={() => setFocused(true)}
      onBlur={event => { if (!event.currentTarget.contains(event.relatedTarget)) setFocused(false); }}
      onKeyDown={event => {
        if (event.nativeEvent.isComposing || event.altKey || event.ctrlKey) return;
        if (event.key === "Escape" && !event.metaKey && !event.shiftKey) {
          if (event.defaultPrevented || event.nativeEvent.defaultPrevented || escapeOwners.any()) return;
          event.preventDefault();
          event.stopPropagation();
          const scroll = input.current?.closest(".diff-scroll");
          scroll?.querySelector<HTMLElement>(`[data-line="${anchor.endRowIndex}"]`)?.focus({ preventScroll: true });
          store.close();
        } else if (event.key === "Enter" && event.metaKey) {
          event.preventDefault();
          event.stopPropagation();
          if (!event.repeat) save(event.shiftKey);
        }
      }}>
      <div className="diff-card-head">
        <ChatIcon size={13} />
        <span title={anchor.filePath}>{label}</span>
        {outdated && <span className="review-outdated">Outdated</span>}
        <button type="button" aria-label="Close comment" title="Close (Esc)" onClick={() => store.close()}><CloseIcon size={13} /></button>
      </div>
      <textarea ref={input} aria-label={label} placeholder="Write a comment…" rows={2} maxLength={4000}
        value={text} onChange={event => store.type(event.currentTarget.value)} />
      {error && <div role="alert" className="review-error">{error}</div>}
      <div className="diff-card-foot">
        <span className="diff-target">to <AgentGlyph kind={review.kind} /> <span>{agent}</span></span>
        {text.length >= 3600 && <span className="mono">{text.length}/4000</span>}
        {!outdated && <button type="button" className={"review-btn" + (queued ? "" : " primary")}
          disabled={!text.trim() || sending || busy}
          title={busy ? "Refreshing diff…" : undefined}
          onClick={() => save(true)}>
          {send ? "Send now" : "Copy review prompt"} <kbd>⇧⌘↵</kbd>
        </button>}
        <button type="button" className={"review-btn" + (queued || outdated ? " primary" : "")}
          disabled={!text.trim()} onClick={() => save(false)}>{editing ? "Save changes" : "Add to review"} <kbd>⌘↵</kbd></button>
      </div>
    </div>
  );
}

function Thread({ review, comment }: { review: Review; comment: DiffCommentDraft }) {
  const { store, agent, openChat } = review;
  const { batch, sentAt } = store.snapshot();
  const sent = comment.delivery === "sent";
  const sending = comment.delivery === "sending";
  const pending = batch.comments.filter(c => c.delivery !== "sent");
  const [now, tick] = useState(Date.now);
  useEffect(() => {
    if (!sent) return;
    const timer = setInterval(() => tick(Date.now()), 60_000);
    return () => clearInterval(timer);
  }, [sent]);
  const age = Math.floor((now - (sentAt.get(comment.id) ?? now)) / 60_000);
  return (
    <div className={"diff-thread" + (sent ? "" : " pending")} data-comment={comment.id} tabIndex={-1}>
      <div className="diff-card-head">
        {sent ? <>
          <span>Sent to {agent} · {age > 0 ? age + "m ago" : "just now"}</span>
          {openChat && <button type="button" className="review-link" onClick={openChat}>Open in chat</button>}
        </> : <>
          <span>{sending ? "Sending…" : "In review · " + (pending.indexOf(comment) + 1) + " of " + pending.length}</span>
          <button type="button" disabled={sending} onClick={() => store.edit(comment.id)}>Edit</button>
          <button type="button" disabled={sending} onClick={() => store.remove(comment.id)}>Delete</button>
        </>}
      </div>
      <div className="diff-comment-text">{comment.text}</div>
    </div>
  );
}
