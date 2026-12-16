// An agent's Changes:
// the folder and Refresh above; then what its own calls changed this turn and
// this session, its folder's git now, and the commits since its session began.
// A file or a commit opens its diff (DiffView) with Back to the list. Read when
// it opens, on Refresh or Try again, and once when the agent leaves Working;
// never on a timer. The main process reads (src/main/changes/service.ts); the
// rows are shared/changes/content.ts's. It follows its
// context (the machine and its connection, the pane, the agent there, its
// session and its folder): a change drops the list and any open diff and reads
// again, or, the machine offline, says so without reading; an answer asked for
// an older context never shows.

import { useEffect, useLayoutEffect, useMemo, useRef, useState, useSyncExternalStore } from "react";

import {
  changesItems,
  changesText,
  commitMeta,
  detailState,
  editsText,
  fileLabel,
  fileSubtitle,
  fileTitle,
  loadingInput,
  offlineInput,
  readInput,
  statusLetter,
  type ChangesDetailState,
  type ChangesItem,
  type ChangesScope,
} from "../../shared/changes/content";
import { documentFromEdits, type DiffDocument } from "../../shared/changes/diff";
import { changeKind, isFolder, isStaged, type AgentCommit, type GitChangeKind, type GitFileChange } from "../../shared/changes/git";
import { displayPath, type AgentChangedFile, type AgentEdit } from "../../shared/changes/tools";
import type { ChangesAgentResult, ChangesDiffRequest, HerdrDesktopBridge } from "../../shared/ipc-contract";
import { agentName as nameForKind } from "../components/agent-kind";
import { ChatIcon, CheckIcon, CloseIcon, ChevronLeftIcon, ChevronRightIcon, FolderIcon, RefreshIcon } from "../icons";
import { CommentEditor, DiffView, type Review } from "./DiffView";
import { countText, filename, lineLabel, reviewPlan, reviewStore, type DiffCommentsStore, type SendReview } from "./diff-comments-store";

export interface ReviewRunTarget {
  readonly terminalID: string;
  readonly connection: number | null;
  readonly arrival: number | null;
}

const runTargetKey = (target: ReviewRunTarget | null | undefined): string | null =>
  target == null ? null : JSON.stringify([target.terminalID, target.connection, target.arrival]);

// Unnamed sessions bind pending comments to the terminal and run visible at creation time.
const boundReviewRuns = new WeakMap<DiffCommentsStore, ReviewRunTarget>();

export type ChangesBridge = Pick<HerdrDesktopBridge, "changesAgent" | "changesDiff" | "closeChanges" | "copyText" | "onChangesUpdated">;

/** A file's or a commit's diff, opened from the list. */
export interface ChangesDetail {
  readonly id: string;
  readonly title: string;
  readonly subtitle: string;
  readonly state: ChangesDetailState;
  /** What reads it again (none for an agent's own edits, shown from the read). */
  readonly request: ChangesDiffRequest | null;
  readonly toolPath?: string;
  readonly toolScope?: ChangesScope;
  readonly toolEdits?: readonly AgentEdit[];
  readonly toolEditKeys?: readonly (string | null)[];
}

const toolEditKey = (edit: Pick<AgentEdit, "turnId" | "callId">): string => JSON.stringify([edit.turnId, edit.callId]);

function editKeysForDocument(document: DiffDocument, edits: readonly AgentEdit[]): readonly (string | null)[] {
  let editIndex = -1;
  return document.rows.map((row) => {
    if (row.kind === "hunk") {
      editIndex += 1;
      return null;
    }
    const edit = edits[editIndex];
    return edit ? toolEditKey(edit) : null;
  });
}

function sameToolEdits(a: readonly AgentEdit[] | undefined, b: readonly AgentEdit[]): boolean {
  if (a === undefined || a.length !== b.length) return false;
  return a.every((left, i) => {
    const right = b[i]!;
    return left.callId === right.callId
      && left.turnId === right.turnId
      && left.turnNumber === right.turnNumber
      && left.tool === right.tool
      && left.path === right.path
      && left.turnMessage === right.turnMessage
      && left.time === right.time
      && left.added === right.added
      && left.removed === right.removed
      && left.moreLines === right.moreLines
      && left.lines.length === right.lines.length
      && left.lines.every((line, j) => line.kind === right.lines[j]!.kind && line.text === right.lines[j]!.text);
  });
}

function toolDetail(file: AgentChangedFile, scope: ChangesScope, folder: string | null): ChangesDetail {
  const document = documentFromEdits(file.edits);
  return {
    id: (scope === "This turn" ? "turn|" : "session|") + file.path,
    title: displayPath(file.path, folder),
    subtitle: `${scope} · ${editsText(file.edits.length)} by its own calls`,
    state: { kind: "shown", document },
    request: null,
    toolPath: file.path,
    toolScope: scope,
    toolEdits: file.edits,
    toolEditKeys: editKeysForDocument(document, file.edits),
  };
}

export interface ChangesViewProps {
  readonly agentName?: string;
  readonly paneKey?: string;
  readonly onSendReviewPrompt?: (prompt: string, expectedRun?: ReviewRunTarget | null) => Promise<boolean> | boolean;
  readonly onOpenChat?: () => void;
  readonly bridge: ChangesBridge;
  readonly hostId: string;
  readonly paneId: string;
  /** The agent's kind and folder as the sidebar has them (shown until the first read answers). */
  readonly kind: string;
  readonly folder: string | null;
  /** The pane's agent is working: leaving Working reads again, once. */
  readonly working: boolean;
  /** The machine's connection (absent: connected). Offline shows the offline rows without reading; back online reads again. */
  readonly online?: boolean;
  /** The agent's session as Herdr names it (agentSessionKey): a new one reads again. */
  readonly session?: string | null;
  /** The active run identity for unnamed sessions (`session === null`). */
  readonly runTarget?: ReviewRunTarget | null;
}

/** "+12 −3" in the diff's colours, "binary", or nothing. */
function Counts({ added, removed, binary = false }: { added: number | null; removed: number | null; binary?: boolean }) {
  if (binary) return <span className="ch-counts dc-note">binary</span>;
  if (added === null || removed === null) return null;
  return (
    <span className="ch-counts">
      <span className="dc-add">{`+${added}`}</span>
      <span className="dc-del">{`−${removed}`}</span>
    </span>
  );
}

const letterTone = (kind: GitChangeKind): string =>
  kind === "added" || kind === "untracked" ? " add" : kind === "deleted" || kind === "conflicted" ? " del" : "";

export function ChangesView({ bridge, hostId, paneId, kind, folder, working, online = true, session = null,
  runTarget = null, paneKey, agentName, onSendReviewPrompt, onOpenChat }: ChangesViewProps) {
  const [result, setResult] = useState<ChangesAgentResult | null>(null);
  const [refreshing, setRefreshing] = useState(online);
  const [detail, setDetail] = useState<ChangesDetail | null>(null);
  const [reads, setReads] = useState(0);
  const known = folder !== null && folder.trim().length > 0 ? folder : null;
  // What the list is of; a read's answer shows only while it still is.
  const context = JSON.stringify([hostId, paneId, paneKey, kind, known, online, session]);
  const [jump, setJump] = useState<{ id: string }>();
  const shownContext = useRef(context);
  const live = useRef(true);
  // The diff asked for last: an older answer is dropped.
  const asked = useRef(0);
  // The list read asked for last: an older answer cannot overwrite a newer read or clear push revalidation.
  const readAsk = useRef(0);
  const detailRef = useRef<ChangesDetail | null>(null);
  detailRef.current = detail;
  const revalidatePending = useRef(false);
  const [revalidating, setRevalidating] = useState(false);

  useEffect(() => {
    live.current = true;
    return () => {
      live.current = false;
      bridge.closeChanges();
    };
  }, [bridge, hostId, online]);

  // Another context (another pane, agent, session, folder or the machine's
  // connection) drops what was shown, the open diff and any diff still asked for.
  if (shownContext.current !== context) {
    shownContext.current = context;
    asked.current += 1;
    readAsk.current += 1;
    revalidatePending.current = false;
    setRevalidating(false);
    setJump(undefined);
    setResult(null);
    setDetail(null);
    setRefreshing(online);
  }

  useEffect(() => {
    // Offline: the offline rows, nothing read; reconnecting is a new context and reads.
    if (!online) {
      readAsk.current += 1;
      revalidatePending.current = false;
      setRevalidating(false);
      setRefreshing(false);
      return;
    }
    setRefreshing(true);
    const asking = context;
    readAsk.current += 1;
    const currentRead = readAsk.current;
    void bridge.changesAgent(hostId, paneId).then(
      (read) => {
        if (!live.current || shownContext.current !== asking || readAsk.current !== currentRead || read === null) return;
        setResult(read);
        setRefreshing(false);
        const currentDetail = detailRef.current;
        if (currentDetail?.toolScope !== undefined && currentDetail.toolPath !== undefined) {
          if (read.tools.kind === "read") {
            const list = currentDetail.toolScope === "This turn" ? read.tools.changes.thisTurn : read.tools.changes.session;
            const updated = list.find((file) => file.path === currentDetail.toolPath);
            if (updated !== undefined) {
              if (!sameToolEdits(currentDetail.toolEdits, updated.edits)) {
                setDetail(toolDetail(updated, currentDetail.toolScope, read.folder ?? folder));
              }
            } else {
              asked.current += 1;
              setDetail(null);
            }
          } else if (read.tools.kind === "none") {
            asked.current += 1;
            setDetail(null);
          }
        }
        if (revalidatePending.current) {
          revalidatePending.current = false;
          const currentRequest = currentDetail?.request;
          if (currentDetail !== null && currentRequest?.kind === "file" && read.git.kind === "read") {
            if (read.git.read.kind === "repository") {
              const updated = read.git.read.status.files.find((change) => change.path === currentRequest.path);
              if (updated !== undefined) {
                openFile(updated);
              } else if (!read.git.read.status.cut) {
                asked.current += 1;
                setDetail(null);
              }
            } else if (read.git.read.kind === "notARepository" || read.git.read.kind === "noFolder") {
              asked.current += 1;
              setDetail(null);
            }
          }
        }
        setRevalidating(false);
      },
      () => {
        if (live.current && shownContext.current === asking && readAsk.current === currentRead) {
          revalidatePending.current = false;
          setRevalidating(false);
          setRefreshing(false);
        }
      },
    );
  }, [bridge, context, hostId, paneId, online, reads]);

  // fix: the agent finished a turn (left Working): read again, once, and revalidate open working-tree detail.
  const wasWorking = useRef(working);
  useEffect(() => {
    if (wasWorking.current && !working && online) {
      revalidatePending.current = true;
      setRevalidating(true);
      setReads((n) => n + 1);
    }
    wasWorking.current = working;
  }, [working, online]);

  // Push-based refresh when git metadata or working files change in this repo.
  useEffect(() => {
    if (!online || bridge.onChangesUpdated === undefined) return;
    return bridge.onChangesUpdated((event) => {
      if (event.hostId === hostId && event.paneId === paneId) {
        revalidatePending.current = true;
        setRevalidating(true);
        setReads((n) => n + 1);
      }
    });
  }, [bridge, hostId, paneId, online]);

  const refresh = (): void => {
    if (!online) return;
    revalidatePending.current = true;
    setRevalidating(true);
    setReads((n) => n + 1);
  };
  const shownFolder = result?.folder ?? folder;
  const gitRead = result?.git.kind === "read" ? result.git.read : null;
  const status = gitRead?.kind === "repository" ? gitRead.status : null;
  const toolsRead = result?.tools.kind === "read" ? result.tools.changes : null;
  const repo = status?.top ?? shownFolder;
  const pane = JSON.stringify([hostId, paneKey ?? paneId, kind, session]);
  const store = reviewStore(pane, repo ?? "");
  const { batch, sources, editor } = useSyncExternalStore(store.subscribe, store.snapshot);
  const activeRun = session === null ? runTarget : null;
  const activeRunRef = useRef<ReviewRunTarget | null>(activeRun);
  activeRunRef.current = activeRun;
  const sendPromptRef = useRef(onSendReviewPrompt);
  sendPromptRef.current = onSendReviewPrompt;
  const [, setRunRevision] = useState(0);
  const syncBoundRun = (current: ReviewRunTarget | null, snap: ReturnType<DiffCommentsStore["snapshot"]>): void => {
    const hasReview = snap.batch.comments.some(c => c.delivery !== "sent") || snap.editor !== null;
    if (session !== null || !hasReview) {
      boundReviewRuns.delete(store);
      return;
    }
    if (current !== null && !boundReviewRuns.has(store)) {
      boundReviewRuns.set(store, current);
    }
  };
  syncBoundRun(activeRun, store.snapshot());
  useEffect(() => {
    syncBoundRun(activeRunRef.current, store.snapshot());
    const unsubscribe = store.subscribe(() => syncBoundRun(activeRunRef.current, store.snapshot()));
    return () => {
      unsubscribe();
    };
  }, [store, session]);
  const boundRun = session === null ? (boundReviewRuns.get(store) ?? null) : null;
  const runChanged = boundRun !== null && activeRun !== null && runTargetKey(boundRun) !== runTargetKey(activeRun);
  const confirmActiveRun = (): void => {
    if (activeRunRef.current === null) return;
    boundReviewRuns.set(store, activeRunRef.current);
    setRunRevision(n => n + 1);
    refresh();
  };
  const guardedSend: SendReview | undefined = onSendReviewPrompt === undefined ? undefined : async (prompt) => {
    const boundNow = session === null ? (boundReviewRuns.get(store) ?? null) : null;
    const currentNow = activeRunRef.current;
    if (boundNow !== null && currentNow !== null && runTargetKey(boundNow) !== runTargetKey(currentNow)) {
      return false;
    }
    const sendNow = sendPromptRef.current;
    if (sendNow === undefined) return false;
    return (await (boundNow === null ? sendNow(prompt) : sendNow(prompt, boundNow))) === true;
  };
  const loading = detail?.state.kind === "loading" || (online && result === null) || revalidating;
  const review: Review = {
    store, agent: agentName ?? nameForKind(kind), kind, send: guardedSend,
    openChat: onOpenChat, copy: text => bridge.copyText(text), busy: loading,
  };
  const source = detail?.id;
  const document = detail?.state.kind === "shown" ? detail.state.document : null;
  const fallback = detail?.toolPath ? displayPath(detail.toolPath, repo)
    : detail?.request?.kind === "file" ? detail.request.path : "";
  const index = document && store.index(document, fallback);
  const toolEditKeys = detail?.toolEditKeys;
  useLayoutEffect(() => {
    if (source && index) store.refresh(source, index, toolEditKeys);
  }, [store, source, index, toolEditKeys]);

  // Only a complete status can tell us a file disappeared. Opening another
  // detail must never invalidate the rest of a multi-file review.
  useLayoutEffect(() => {
    if (!gitRead) return;
    if (gitRead.kind === "repository") {
      if (gitRead.status.cut) return;
      const current = store.snapshot();
      const paths = new Set(gitRead.status.files.map(file => "git|" + file.path));
      const reviewed = new Set(current.sources.values());
      if (current.editor) reviewed.add(current.editor.source);
      for (const id of reviewed) if (id.startsWith("git|") && !paths.has(id)) store.refresh(id, []);
    } else if (gitRead.kind === "notARepository" || gitRead.kind === "noFolder") {
      const current = store.snapshot();
      const reviewed = new Set(current.sources.values());
      if (current.editor) reviewed.add(current.editor.source);
      for (const id of reviewed) if (id.startsWith("git|")) store.refresh(id, []);
    }
  }, [store, gitRead]);

  // Reconcile reviewed tool sources against their original turn/call identities
  // even when another file or the list is open.
  useLayoutEffect(() => {
    if (!toolsRead) return;
    const current = store.snapshot();
    const reviewed = new Set<string>();
    for (const id of current.sources.values()) if (id.startsWith("turn|") || id.startsWith("session|")) reviewed.add(id);
    if (current.editor && (current.editor.source.startsWith("turn|") || current.editor.source.startsWith("session|"))) {
      reviewed.add(current.editor.source);
    }
    for (const id of reviewed) {
      if (id === source && toolEditKeys) continue;
      const isTurn = id.startsWith("turn|");
      const path = id.slice(isTurn ? "turn|".length : "session|".length);
      const file = (isTurn ? toolsRead.thisTurn : toolsRead.session).find(item => item.path === path);
      if (!file) {
        store.refresh(id, []);
        continue;
      }
      const doc = documentFromEdits(file.edits);
      const idx = store.index(doc, displayPath(file.path, repo));
      store.refresh(id, idx, editKeysForDocument(doc, file.edits));
    }
  }, [store, toolsRead, repo, source, toolEditKeys]);

  const openDiff = (id: string, title: string, subtitle: string, request: ChangesDiffRequest): void => {
    asked.current += 1;
    setJump(undefined);
    const ask = asked.current;
    setDetail({ id, title, subtitle, state: { kind: "loading" }, request });
    const bound = request.kind === "file" ? 256 * 1_024 : 512 * 1_024;
    void bridge.changesDiff(hostId, paneId, request).then(
      (answer) => {
        if (!live.current || asked.current !== ask || answer === null) return;
        setDetail((current) => (current === null || current.id !== id ? current : { ...current, state: detailState(answer, bound) }));
      },
      () => {
        if (!live.current || asked.current !== ask) return;
        setDetail((current) => (current === null || current.id !== id ? current : { ...current, state: detailState({ kind: "failed" }, bound) }));
      },
    );
  };

  const openEdits = (file: AgentChangedFile, scope: ChangesScope): void => {
    asked.current += 1;
    setJump(undefined);
    setDetail(toolDetail(file, scope, shownFolder));
  };
  const openFile = (change: GitFileChange): void => openDiff("git|" + change.path, fileTitle(change), fileSubtitle(change), { kind: "file", path: change.path });
  const openCommit = (commit: AgentCommit): void => openDiff("commit|" + commit.hash, commit.subject, commitMeta(commit), { kind: "commit", hash: commit.hash });

  const items = useMemo(() => changesItems(!online ? offlineInput(kind, folder)
    : result === null ? loadingInput(kind, folder) : readInput(result)), [online, kind, folder, result]);
  const marks = useMemo(() => {
    const counts = new Map<string, Marks>();
    for (const comment of batch.comments) {
      const path = comment.anchor.filePath;
      const mark = counts.get(path) ?? { pending: 0, sent: 0 };
      if (comment.delivery === "sent") mark.sent++;
      else mark.pending++;
      counts.set(path, mark);
    }
    return counts;
  }, [batch]);
  const list = useMemo(() => (
    <div className="ch-scroll">
      <div className="ch-col">{items.map(item => drawItem(item, { openEdits, openFile, openCommit, refresh, marks, repo, source }))}</div>
    </div>
  ), [items, marks, repo, source, bridge, hostId, paneId, shownFolder]);
  const jumpTo = (id: string) => {
    const target = sources.get(id);
    const row = items.find(item => item.id === target)?.kind;
    if (target !== source) {
      if (row?.type === "gitFile") openFile(row.change);
      else if (row?.type === "toolFile") openEdits(row.file, row.scope);
      else if (row?.type === "commit") openCommit(row.commit);
      else if (target && online && result) store.refresh(target, []);
    }
    setJump({ id });
  };
  const dock = <>
    {editor && (editor.source !== source || editor.draft.status === "outdated" || !document) &&
      <div className="review-detached"><CommentEditor editor={editor} review={review} /></div>}
    <ReviewTray key={JSON.stringify([pane, repo])} review={review} jumpTo={jumpTo} loading={loading}
      runChanged={runChanged} onConfirmRun={runChanged ? confirmActiveRun : undefined} />
  </>;

  if (detail !== null) {
    const state = detail.state;
    return (
      <div className="changes ch-split" data-testid="changes-detail">
        <aside className="ch-files" aria-label="Changed files">{list}</aside>
        <div className="ch-detail">
          <div className="ch-dhead">
            <button
              type="button"
              className="ch-back"
              aria-label="Back to Changes"
              onClick={() => {
                asked.current += 1;
                setDetail(null);
              }}
            >
              <ChevronLeftIcon size={15} />
              Changes
            </button>
            <div className="ch-dtitle" role="heading" aria-level={2}>
              <span className="t mono">{detail.title}</span>
              <span className="s">{detail.subtitle}</span>
            </div>
          </div>
          {state.kind === "loading" ? (
            <div className="ch-message" aria-live="polite">
              <span className="ch-spin" aria-hidden="true" />
              {changesText.readingDiff}
            </div>
          ) : state.kind === "shown" ? (
            <DiffView key={detail.id} document={state.document} copy={review.copy} review={review}
              source={detail.id} index={index ?? undefined} editKeys={toolEditKeys} jump={jump} />
          ) : (
            <div className="ch-message">
              <span>{state.text}</span>
              {state.retry && detail.request !== null ? (
                <button type="button" className="ch-try" onClick={() => openDiff(detail.id, detail.title, detail.subtitle, detail.request!)}>
                  Try again
                </button>
              ) : null}
            </div>
          )}
          {dock}
        </div>
      </div>
    );
  }
  return (
    <div className="changes" data-testid="changes-list">
      <div className="ch-top">
        <FolderIcon size={13} />
        <span className="ch-folder mono" aria-label={"Folder " + (shownFolder ?? "not known")}>
          {shownFolder ?? "No folder"}
        </span>
        <span className="sp" />
        <button type="button" className={refreshing ? "ib on" : "ib"} aria-label={refreshing ? "Reading" : "Refresh"} disabled={refreshing || !online} onClick={refresh}>
          <RefreshIcon size={14} />
        </button>
      </div>
      {list}
      {dock}
    </div>
  );
}

interface Marks { pending: number; sent: number }

function fileMarks(mark?: Marks) {
  if (!mark) return null;
  return <>
    {mark.pending > 0 && <span className="ch-mark pending"><ChatIcon size={11} />{mark.pending}</span>}
    {mark.sent > 0 && <span className="ch-mark"><CheckIcon size={11} />{mark.sent}</span>}
  </>;
}

function marksLabel(mark?: Marks) {
  return mark ? (mark.pending ? ", " + countText(mark.pending) + " in review" : "")
    + (mark.sent ? ", " + countText(mark.sent) + " sent" : "") : "";
}

function filePath(path: string) {
  const name = filename(path);
  const folder = path.includes("/") ? path.slice(0, path.lastIndexOf("/")) : "";
  return <span className="ch-path mono" title={path}>
    <span>{name || path}</span>{name && folder && <span className="ch-dir">{folder}</span>}
  </span>;
}

interface Actions {
  marks: Map<string, Marks>;
  repo: string | null;
  source?: string;
  openEdits(file: AgentChangedFile, scope: ChangesScope): void;
  openFile(change: GitFileChange): void;
  openCommit(commit: AgentCommit): void;
  refresh(): void;
}

/** One row (plain elements: the list is short, at most 300 of the folder's files). */
function drawItem(item: ChangesItem, actions: Actions) {
  const kind = item.kind;
  switch (kind.type) {
    case "header":
      return (
        <div key={item.id} data-item={item.id} className="ch-head" role="heading" aria-level={3}>
          <span className="t">{kind.title}</span>
          {kind.detail === null ? null : <span className="d">{kind.detail}</span>}
        </div>
      );
    case "note":
      return (
        <div key={item.id} data-item={item.id} className={kind.tone === "problem" ? "ch-note problem" : "ch-note"}>
          {kind.text}
        </div>
      );
    case "retry":
      return (
        <div key={item.id} data-item={item.id} className="ch-note">
          <span>{kind.text}</span>
          <button type="button" className="ch-try" onClick={actions.refresh}>
            Try again
          </button>
        </div>
      );
    case "loading":
      return (
        <div key={item.id} data-item={item.id} className="ch-loading" aria-live="polite">
          <span className="ch-spin" aria-hidden="true" />
          {kind.text}
        </div>
      );
    case "toolFile": {
      const file = kind.file;
      const edits = file.edits.length;
      const mark = actions.marks.get(displayPath(file.path, actions.repo));
      return (
        <button
          key={item.id}
          type="button"
          data-item={item.id}
          className="ch-row"
          aria-current={item.id === actions.source || undefined}
          aria-label={`${kind.shown}, ${file.added} added, ${file.removed} removed, ${editsText(edits)}` + marksLabel(mark)}
          onClick={() => actions.openEdits(file, kind.scope)}
        >
          {filePath(kind.shown)}
          <span className="sp" />
          {fileMarks(mark)}
          <Counts added={file.added} removed={file.removed} />
          <span className="ch-times mono">{`${edits}×`}</span>
          <ChevronRightIcon size={12} />
        </button>
      );
    }
    case "gitFile": {
      const change = kind.change;
      const letterKind = changeKind(change);
      const mark = actions.marks.get(change.path);
      return (
        <button
          key={item.id}
          type="button"
          data-item={item.id}
          className="ch-row"
          aria-current={item.id === actions.source || undefined}
          aria-label={fileLabel(change) + (isStaged(change) ? ", staged" : "") + marksLabel(mark)}
          onClick={() => actions.openFile(change)}
        >
          <span className={"ch-letter mono" + letterTone(letterKind)}>{statusLetter(letterKind)}</span>
          {filePath(change.path)}
          {isStaged(change) ? <span className="ch-staged">staged</span> : null}
          <span className="sp" />
          {fileMarks(mark)}
          {isFolder(change) ? null : <Counts added={change.added} removed={change.removed} binary={change.binary} />}
          <ChevronRightIcon size={12} />
        </button>
      );
    }
    case "commit": {
      const commit = kind.commit;
      return (
        <button
          key={item.id}
          type="button"
          data-item={item.id}
          className="ch-row commit"
          aria-label={`Commit ${commit.subject}, ${commitMeta(commit)}`}
          onClick={() => actions.openCommit(commit)}
        >
          <span className="ch-commit">
            <span className="s">{commit.subject}</span>
            <span className="m mono">{commitMeta(commit)}</span>
          </span>
          <span className="sp" />
          <Counts added={commit.added} removed={commit.removed} />
          <ChevronRightIcon size={12} />
        </button>
      );
    }
    case "loadEarlier":
      return null;
  }
}

export function ReviewTray({ review, jumpTo, loading, runChanged = false, onConfirmRun }: {
  review: Review; jumpTo: (id: string) => void; loading: boolean;
  runChanged?: boolean; onConfirmRun?: () => void;
}) {
  const { store, agent, send, openChat, copy } = review;
  const { batch, editor, toast, error } = store.snapshot();
  const { pending, count, sending, prompt } = useMemo(() => reviewPlan(batch), [batch]);
  const [preview, setPreview] = useState(false);
  const [expanded, setExpanded] = useState<string>();
  const [dismissedError, setDismissedError] = useState<string | null>(null);
  const shownError = error !== null && error !== dismissedError ? error : null;
  const files = new Set(pending.map(c => c.anchor.filePath)).size;
  const outdated = pending.find(c => c.id === expanded && c.status === "outdated");
  useEffect(() => {
    if (!toast) return;
    const timer = setTimeout(() => store.dismiss(), Math.max(0, toast.time + 6000 - Date.now()));
    return () => clearTimeout(timer);
  }, [store, toast]);
  useEffect(() => {
    if (!prompt) setPreview(false);
  }, [prompt]);
  useEffect(() => {
    if (error === null) setDismissedError(null);
  }, [error]);
  const blocked = loading || sending || editor?.editing || !prompt;
  return (
    <div className="review-dock">
      {toast && <div className="review-toast" role="status">
        <CheckIcon size={14} /> <span>{toast.text}</span>
        {toast.sent && openChat && <button type="button" className="review-link" onClick={openChat}>Open chat <kbd>⌘1</kbd></button>}
        <button type="button" aria-label="Dismiss" onClick={() => store.dismiss()}><CloseIcon size={13} /></button>
      </div>}
      {pending.length > 0 && <div className="review-tray">
        {runChanged ? (
          <div className="review-error review-run-changed" role="alert">
            <span>This agent run changed after these comments were written. Review them, then confirm the active run before sending.</span>
            {onConfirmRun && (
              <button
                type="button"
                className="review-btn"
                onClick={() => {
                  setDismissedError(error);
                  onConfirmRun();
                }}
              >
                Use active run
              </button>
            )}
          </div>
        ) : shownError && <div className="review-error" role="alert">{shownError}</div>}
        {outdated && <div className="review-missing">
          <div className="diff-card-head">
            <span>Outdated · {outdated.anchor.filePath} · {lineLabel(outdated.anchor)}</span>
            <button type="button" onClick={() => { setExpanded(undefined); store.edit(outdated.id); }}>Edit</button>
            <button type="button" onClick={() => copy(outdated.text)}>Copy</button>
            <button type="button" onClick={() => store.remove(outdated.id)}>Delete</button>
          </div>
          <div className="diff-comment-text">{outdated.text}</div>
        </div>}
        {preview && prompt && <div className="review-preview">
          <div><strong>{send ? "What " + agent + " receives" : "Review prompt"}</strong>
            {count < pending.length && <p>Only {countText(count)} included. The rest stay in review.</p>}
          </div>
          <pre tabIndex={0}>{prompt}</pre>
        </div>}
        <div className="review-bar">
          <div className="review-summary"><ChatIcon size={15} /> Review <span>· {countText(pending.length)} in {countText(files, "file")}</span></div>
          <div className="review-chips">
            {pending.map(c => (
              <button key={c.id} type="button" className="review-chip" title={c.anchor.filePath + " · " + c.text}
                onClick={() => {
                  setPreview(false);
                  if (c.status === "outdated") setExpanded(expanded === c.id ? undefined : c.id);
                  else { setExpanded(undefined); jumpTo(c.id); }
                }}>
                <span>{filename(c.anchor.filePath)}:{lineLabel(c.anchor, true)}</span>
                {c.status === "outdated" && <span className="review-outdated">Outdated</span>}
              </button>
            ))}
          </div>
          <div className="review-actions">
            <button type="button" className="review-btn ghost" disabled={sending} onClick={() => store.discard()}>Discard</button>
            <button type="button" className="review-btn" disabled={!prompt} aria-expanded={preview}
              onClick={() => { setExpanded(undefined); setPreview(!preview); }}>{preview ? "Hide preview" : "Preview"}</button>
            <button type="button" className="review-btn primary" disabled={blocked}
              title={editor?.editing ? "Save or close the edit first" : !prompt && !sending ? "Check outdated comments or shorten the review" : undefined}
              onClick={() => { if (!blocked) void store.deliver(agent, send, copy); }}>
              {sending ? "Sending…" : !send ? "Copy review prompt" : count ? "Send " + countText(count) + " to " + agent : "Send review"}
            </button>
          </div>
        </div>
      </div>}
    </div>
  );
}
