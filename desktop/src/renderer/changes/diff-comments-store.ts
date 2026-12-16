import type { DiffDocument } from "../../shared/changes/diff";
import {
  addComment, clearAll, clearSent, diffCommentBatch, diffLineAnchor, formatDiffCommentsPrompt,
  indexDiffComments, markSendFailed, markSending, markSent, reconcileDiffComments, removeComment, updateComment,
  type DiffCommentBatch, type DiffCommentDraft, type DiffCommentIndex, type DiffLineAnchor,
} from "../../shared/changes/diff-comments";

export type SendReview = (prompt: string) => Promise<boolean> | boolean;

export interface Editor {
  source: string;
  editKey?: string;
  draft: DiffCommentDraft;
  editing: boolean;
  origin: number;
  focusSeq: number;
  error?: string;
}

interface ReviewState {
  batch: DiffCommentBatch;
  // A path can be present in the working tree, a commit, and multiple tool scopes.
  sources: ReadonlyMap<string, string>;
  // Tool edits also carry their originating turn and call identity so a moving
  // "This turn" view never relocates a comment onto a later turn's edit.
  editKeys: ReadonlyMap<string, string>;
  sentAt: ReadonlyMap<string, number>;
  editor: Editor | null;
  error: string | null;
  toast: { text: string; time: number; sent: boolean } | null;
}

function maskIndex(index: DiffCommentIndex, editKeys: readonly (string | null)[] | undefined, key: string): DiffCommentIndex {
  if (!editKeys || !index.length) return [];
  let matched = false;
  const masked = index.map((line, i) => {
    if (line !== null && editKeys[i] === key) {
      matched = true;
      return line;
    }
    return null;
  });
  return matched ? masked : [];
}

export const countText = (n: number, noun = "comment") => n + " " + noun + (n === 1 ? "" : "s");
export const filename = (path: string) => path.slice(path.lastIndexOf("/") + 1);

export function lineLabel(a: DiffLineAnchor, short = false): string {
  if (a.startLine === null) return "edit #" + a.editOrdinal;
  if (a.endLine === null || a.startLine === a.endLine) return (short ? "" : "line ") + a.startLine;
  return short ? a.startLine + "-" + a.endLine : "lines " + a.startLine + " to " + a.endLine;
}

export function reviewPlan(batch: DiffCommentBatch) {
  const pending = batch.comments.filter(c => c.delivery !== "sent");
  const sending = pending.some(c => c.delivery === "sending");
  // Ask the engine which complete entries fit. Only a real send publishes a transition.
  const plan = sending ? null : markSending(batch, "preview");
  const count = plan?.ok ? plan.value.batch.comments.filter(c => c.delivery === "sending").length : 0;
  return { pending, sending, count, prompt: plan?.ok ? plan.value.prompt : "" };
}

export class DiffCommentsStore {
  private state: ReviewState;
  private sequence = 0;
  private focusedSeq = 0;
  private indexes = new WeakMap<DiffDocument, { path: string; index: DiffCommentIndex }>();
  private listeners = new Set<() => void>();

  constructor(paneID: string, repo: string) {
    this.state = {
      batch: diffCommentBatch(paneID, repo), sources: new Map(), editKeys: new Map(), sentAt: new Map(),
      editor: null, error: null, toast: null,
    };
  }

  snapshot = () => this.state;
  subscribe = (listener: () => void) => {
    this.listeners.add(listener);
    return () => this.listeners.delete(listener);
  };

  consumeFocus(seq: number): boolean {
    if (seq <= this.focusedSeq) return false;
    this.focusedSeq = seq;
    return true;
  }

  private publish(change: Partial<ReviewState>) {
    this.state = { ...this.state, ...change };
    for (const listener of this.listeners) listener();
  }

  index(document: DiffDocument, fallbackPath = "") {
    const cached = this.indexes.get(document);
    if (cached?.path === fallbackPath) return cached.index;
    const index = indexDiffComments(document, fallbackPath);
    this.indexes.set(document, { path: fallbackPath, index });
    return index;
  }

  refresh(source: string, index: DiffCommentIndex, editKeys?: readonly (string | null)[]) {
    const { batch, sources, editKeys: commentKeys, editor } = this.state;
    const local = batch.comments.filter(c => sources.get(c.id) === source);
    const active = editor?.source === source;
    if (!local.length && !active) return;
    const masked = new Map<string, DiffCommentIndex>();
    const indexFor = (key: string | undefined) => {
      if (key === undefined) return index;
      let filtered = masked.get(key);
      if (!filtered) {
        filtered = maskIndex(index, editKeys, key);
        masked.set(key, filtered);
      }
      return filtered;
    };
    const reconcileOne = (draft: DiffCommentDraft, key: string | undefined) =>
      reconcileDiffComments({ ...batch, comments: [draft] }, indexFor(key)).comments[0]!;
    // The engine freezes sent records. Reconcile a projection for display so a
    // stale sent check can never land on unrelated code at the same offset.
    const comments = batch.comments.map(c => {
      if (sources.get(c.id) !== source) return c;
      const projection = c.delivery === "sent" ? { ...c, delivery: "pending" as const } : c;
      const { anchor, status } = reconcileOne(projection, commentKeys.get(c.id));
      return { ...c, anchor, status };
    });
    let next = editor;
    if (active) {
      const draft = reconcileOne(editor.draft, editor.editKey);
      const reversed = editor.origin === editor.draft.anchor.endRowIndex;
      next = { ...editor, draft, origin: reversed ? draft.anchor.endRowIndex : draft.anchor.startRowIndex };
    }
    this.publish({ batch: { ...batch, comments }, editor: next });
  }

  private canReplaceEditor() {
    const { editor } = this.state;
    if (!editor || (!editor.editing && !editor.draft.text)) return true;
    this.publish({ editor: { ...editor, error: "Save or close this comment first.", focusSeq: ++this.sequence } });
    return false;
  }

  compose(source: string, index: DiffCommentIndex, origin: number, end: number, extend = false, editKeys?: readonly (string | null)[]) {
    const { editor } = this.state;
    const editKey = editKeys?.[origin] ?? undefined;
    const anchor = diffLineAnchor(editKey !== undefined ? maskIndex(index, editKeys, editKey) : index, origin, end);
    if (!anchor.ok) return;
    if (extend && editor?.source === source && editor.draft.status !== "outdated" && editor.editKey === editKey) {
      this.publish({ editor: { ...editor, origin, draft: { ...editor.draft, anchor: anchor.value }, focusSeq: ++this.sequence } });
      return;
    }
    if (!this.canReplaceEditor()) return;
    const draft: DiffCommentDraft = {
      id: String(++this.sequence), text: "", anchor: anchor.value, status: "anchored", delivery: "pending", attempt: null,
    };
    this.publish({ editor: { source, editKey, draft, origin, editing: false, focusSeq: ++this.sequence } });
  }

  edit(id: string) {
    const { batch, sources, editKeys } = this.state;
    const draft = batch.comments.find(c => c.id === id);
    if (draft?.delivery !== "pending") return;
    if (!this.canReplaceEditor()) return;
    this.publish({
      editor: {
        source: sources.get(id)!, editKey: editKeys.get(id), draft, editing: true,
        origin: draft.anchor.startRowIndex, focusSeq: ++this.sequence,
      },
    });
  }

  type(text: string) {
    const { editor } = this.state;
    if (editor) this.publish({ editor: { ...editor, draft: { ...editor.draft, text }, error: undefined } });
  }

  close() { this.publish({ editor: null }); }

  save(): string | undefined {
    const { editor, batch, sources, editKeys } = this.state;
    if (!editor) return;
    const { draft, editing, source } = editor;
    const { id, text, anchor } = draft;
    const result = editing ? updateComment(batch, id, text, draft.status === "outdated" ? undefined : anchor)
      : addComment(batch, id, anchor, text);
    if (!result.ok && result.error === "full" && batch.comments.some(c => c.delivery === "sent")) {
      this.clearSent();
      return this.save();
    }
    if (!result.ok) {
      const error = result.error === "full" ? "Send or remove a comment before adding more."
        : result.error === "duplicate" ? "This comment is already in review."
        : result.error === "tooLong" ? "Use at most 4,000 characters." : "Enter a comment.";
      this.publish({ editor: { ...editor, error, focusSeq: ++this.sequence } });
      return;
    }
    // A draft can lose its line before the user queues it. Keep the text
    // accessible, but never let addComment's initial status make it sendable.
    const saved = draft.status === "outdated"
      ? { ...result.value, comments: result.value.comments.map(c => c.id === id ? draft : c) }
      : result.value;
    const nextEditKeys = new Map(editKeys);
    if (editor.editKey !== undefined) nextEditKeys.set(id, editor.editKey);
    else nextEditKeys.delete(id);
    this.publish({ batch: saved, sources: new Map(sources).set(id, source), editKeys: nextEditKeys, editor: null, error: null });
    return id;
  }

  private retain(batch: DiffCommentBatch, editor = this.state.editor) {
    const ids = new Set(batch.comments.map(c => c.id));
    this.publish({
      batch, editor, error: null,
      sources: new Map([...this.state.sources].filter(([id]) => ids.has(id))),
      editKeys: new Map([...this.state.editKeys].filter(([id]) => ids.has(id))),
      sentAt: new Map([...this.state.sentAt].filter(([id]) => ids.has(id))),
    });
  }

  remove(id: string) {
    const { batch, editor } = this.state;
    this.retain(removeComment(batch, id), editor?.draft.id === id ? null : editor);
  }

  clearSent() { this.retain(clearSent(this.state.batch)); }
  clearAll() { this.retain(clearAll(this.state.batch), null); }
  discard() {
    const { batch, editor } = this.state;
    this.retain({ ...batch, comments: batch.comments.filter(c => c.delivery !== "pending") }, editor?.editing ? null : editor);
  }

  dismiss() { this.publish({ toast: null }); }

  async deliver(agent: string, send: SendReview | undefined, copy: (text: string) => void, onlyID?: string) {
    const { batch, editor } = this.state;
    if (editor?.editing || batch.comments.some(c => c.delivery === "sending")) return;
    const noPrompt = "No comment fits. Shorten the comment or check its location.";
    if (!send) {
      const prompt = formatDiffCommentsPrompt(batch, onlyID);
      if (!prompt) {
        this.publish({ error: noPrompt });
        return;
      }
      try {
        copy(prompt);
        this.publish({ toast: { text: "Review prompt copied", time: Date.now(), sent: false }, error: null });
      } catch {
        this.publish({ error: "Could not copy the review. Try again." });
      }
      return;
    }
    const attempt = String(++this.sequence);
    const start = markSending(batch, attempt, onlyID);
    if (!start.ok) {
      this.publish({ error: noPrompt });
      return;
    }
    this.publish({ batch: start.value.batch, error: null, toast: null });
    let ok = false;
    try {
      ok = await send(start.value.prompt) === true;
    } catch {
      // Never surface transport errors containing host or prompt data.
    }
    const current = this.state.batch;
    const sent = current.comments.filter(c => c.attempt === attempt && c.delivery === "sending");
    if (!sent.length) return;
    if (!ok) {
      this.publish({ batch: markSendFailed(current, attempt), error: "Could not send the review. Your comments are ready to edit or retry." });
      return;
    }
    const time = Date.now();
    const sentAt = new Map(this.state.sentAt);
    for (const comment of sent) sentAt.set(comment.id, time);
    this.publish({
      batch: markSent(current, attempt), sentAt, error: null,
      toast: { text: "Sent " + countText(sent.length) + " to " + agent, time, sent: true },
    });
  }
}

// Keep drafts through tab unmounts and repeated reads without writing diff
// snippets, arbitrary user text or transient delivery tokens to disk.
const reviews = new Map<string, DiffCommentsStore>();
export function reviewStore(paneID: string, repo: string) {
  const key = JSON.stringify([paneID, repo]);
  let store = reviews.get(key);
  if (!store) {
    store = new DiffCommentsStore(paneID, repo);
    reviews.set(key, store);
  }
  return store;
}
