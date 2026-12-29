// The Chat tab: the open pane's transcript as T3-style rows.
// Your messages are bubbles on the right (pictures as thumbnails, a click opens
// one full size); the agent's
// replies are markdown (code blocks with their language, Wrap and Copy, in
// syntax colours); tool calls are quiet rows, a finished turn's folded into one
// line that opens; progress updates show between them; a finished turn ends
// with a quiet "Worked for 1m 8s  3:09 PM" row. The view follows the newest message while it
// is at the bottom; scrolled up, new messages show a "↓ New" button. Load
// earlier at the top reads back through the transcript. Copy is in the
// context menu. What you sent shows at once as a pending bubble until the
// transcript has it. Files dropped on it go to the pane's message box as
// chips.

import { Fragment, memo, useCallback, useEffect, useLayoutEffect, useMemo, useRef, useState, useSyncExternalStore } from "react";
import type { ReactElement } from "react";
import { agentSessionKey } from "../../shared/changes/content";

import type { ChatViewState, HostView } from "../../shared/ipc-contract";
import {
  attachmentFileName,
  attachmentIsImage,
  compactDuration,
  emptyTimeline,
  noticeRowText,
  noticeText,
  rowID,
  runningSubagents,
  turnFooter,
  turnRows,
  workedForText,
  workingAgentsText,
  workingSince,
  type ChatAttachment,
  type ChatImageBlob,
  type ChatItem,
  type ChatTimeline,
  type ChatTurn,
} from "../../shared/chat/model";
import { droppedText, pendingLabel, placePending, withoutTakenBack, type PendingMessage } from "../../shared/chat/pending";
import { clearedText } from "../../shared/chat/cleared";
import { putBackInBox } from "./esc-back";
import { ChatAttachmentText } from "../../shared/chat/tools";
import type { HandoffKind, HandoffSource } from "../../shared/handoff";
import type { SidebarRow } from "../../shared/sidebar-model";
import type { WideInt } from "../../shared/wide-int";
import { ContextMenu, type MenuItem } from "../components/ContextMenu";
import { dragOverFiles, dropFiles } from "../components/attachments";
import { composerDrafts, draftKey, localPictures } from "../components/composer-drafts";
import { forwardComposerTypedInput } from "../components/FileMentionMenu";
import { ArrowDownIcon, CheckIcon, CopyIcon, FileIcon, ImageIcon, SparkIcon } from "../icons";
import { handoffStore } from "../handoff/handoff-state";
import { selectionHandoffKind } from "../handoff/selection";
import { chatSends, chatUpdates, pendingBackstop, pendingMessages, subscribePending } from "./chat-state";
import { shownTimeline } from "./running-strip";
import { agentPicks, turnAnchor } from "../components/agent-picks";
import { commandAnswerCall, commandRows, commandShowsTerminal, showsUnavailableCommands, unansweredCommands } from "./command-rows";
import { agyViewStillOpenText } from "../../shared/agy-input";
import { Markdown, ReviewInDrawer, type SendCode } from "./Markdown";
import { revealRequests, useReveal } from "../search/reveal";
import { openTimes, sendTimes } from "../speed-watches";
import { bubbleFolds, foldCloseKeep, foldCloseStart, foldKind, foldMeasure, foldRows, showAllText, showLessText, type FoldClose } from "./bubble-fold";
import { FoldedRow, ToolRow } from "./ToolRows";
import { ThinkingRow } from "./ThinkingRow";
import { AgentMessageRow, SubagentsRow } from "./SubagentRows";
import { autoLoadEarlierDebounceMs, chatScrollMemory, lacksRememberedRow, placeStep, rowAtTop, shouldAutoLoadEarlier, type RememberedScrollPosition } from "./scroll-memory";
import { escapeOwners, keyOwners, useEscapeOwner } from "../components/escape-owners";
import { stopBindingOf, stopPossible } from "../../shared/agent-stop";
import { putTakenBack, queuedSends, sayNoQueue, takeBackDeps, takeBacks } from "./take-back";
import { agentName } from "../components/agent-kind";
import { escTurns, turnEpisodeOf } from "../components/agent-stop";
import { NeedsCard, needsCardShown } from "./NeedsCard";
import { needsCards } from "./needs-card-store";
import { liveRows } from "./live-rows";
import { ChatFollowGate, chatScrollOutcome, classicScrollbar, editableTarget, scrollbarHit, scrollsKey, type ChatNavigation } from "./follow-gate";
import { chatEarlyText } from "../../shared/chat/kinds";
import { chatUnreadLine } from "../../shared/chat/unread";
import { pendingToolCalls } from "../../shared/prompt/subject";
import { readerKind } from "../../shared/agent-names";
import { codexNoDaemonFlag, codexNoSessionText, codexOtherFolderText } from "../../shared/chat/codex-header";
import { integrationTargetOf } from "../../shared/integrations";
import { ChatIntegration, chatIntegrationLook, IntegrationUnread, useIntegrationNote } from "../components/integrations";
import { restartResumes } from "../components/restart-view";
import { startScreenOf, startScreenTexts } from "../../shared/prompt/start-screen";
import { samePaneHost, sameSidebarRow } from "../components/pane-memo";
import {
  appendToComposerDraft,
  formatCitedSelection,
  formatReplyQuote,
} from "../../shared/chat/markdown-qol";
import { FindBar } from "../components/FindBar";
import {
  chatFindBus,
  clearCssHighlights,
  collectDomMatchRanges,
  FindJump,
  isChatSurfaceInteractive,
  matchIndexOf,
  paintCssHighlights,
  shouldPasteToFocus,
  shouldTypeToFocus,
  stepMatchIndex,
} from "../components/find-matches";

/** Within this many pixels of the end counts as at the bottom. */
const bottomSlack = 48;
/** The frames after a jump to the end in which it is checked again, at most (settleAtEnd). */
const settleFrames = 10;
/** It is settled once this many frames in a row found it at the end at the same height. */
const settledFrames = 2;
/** While a pin to the end waits for your scroll up, how often it is looked at again (ms). */
const owedPinMs = 100;

const unavailableText: Record<Extract<ChatViewState, { status: "unavailable" }>["reason"], string> = {
  notAgent: "A shell has no chat. Its terminal shows what it does.",
  noSession: "Herdr names no session for this agent yet, so there is no transcript to show.",
  notFound: "No transcript was found for this agent's session.",
  unreadable: "The transcript could not be read over SSH.",
  unrecognisedFormat: "This transcript is not in a format Chat reads.",
  sessionMismatch: "The session Herdr gave this pane belongs to another folder, so it is not shown.",
  noAccess: "Chat cannot read transcripts on this machine yet.",
  ambiguousSession: "Two Grok sessions are open in this folder, so Chat can't tell which is this pane's.",
  ambiguousCursorSession: "Two Cursor sessions are open in this folder, so Chat can't tell which is this pane's.",
  ambiguousPiSession: "Two Pi sessions are open in this folder, so Chat can't tell which is this pane's.",
  ambiguousOmpSession: "Two omp sessions are open in this folder, so Chat can't tell which is this pane's.",
  ambiguousOpenCodeSession: "Two OpenCode sessions are open in this folder, so Chat can't tell which is this pane's.",
  ambiguousKiloSession: "Two Kilo sessions are open in this folder, so Chat can't tell which is this pane's.",
  ambiguousGeminiSession: "Two Gemini sessions are open in this folder, so Chat can't tell which is this pane's.",
  ambiguousQwenSession: "Two Qwen sessions are open in this folder, so Chat can't tell which is this pane's.",
  ambiguousCopilotSession: "Two Copilot sessions are open in this folder, so Chat can't tell which is this pane's.",
  ambiguousDroidSession: "Two Droid sessions are open in this folder, so Chat can't tell which is this pane's.",
  ambiguousKimiSession: "Two Kimi sessions are open in this folder, so Chat can't tell which is this pane's.",
  // Two Maki panes in one folder.
  ambiguousMakiSession: "Two Maki sessions are open in this folder, so Chat can't tell which is this pane's.",
  ambiguousClineSession: "Two Cline sessions are open in this folder, so Chat can't tell which is this pane's.",
  ambiguousKiroSession: "Two Kiro sessions are open in this folder, so Chat can't tell which is this pane's.",
  // As core-pane-session.ts words them (claudeAmbiguousNote, codexAmbiguousNote).
  ambiguousClaudeSession: "Two Claude sessions are open in this folder, so Chat can't tell which is this pane's.",
  ambiguousCodexSession: "Two Codex sessions are open in this folder, so Chat can't tell which is this pane's.",
  // Said with the folder (chatUnavailableLine); this is its line when the folder is not known.
  codexOtherFolder: "Herdr names a Codex session from another folder for this agent, so it is not shown. Restart Codex from Adari to give it its own.",
};

/**
 * The line Chat shows for an unavailable state of a pane running `kind`: a Codex session from
 * another folder names that folder; a Codex pane with no session adds why (Codex's shared background server).
 * Every other state and kind keeps its line.
 */
export function chatUnavailableLine(state: Extract<ChatViewState, { status: "unavailable" }>, kind: string | null | undefined): string {
  if (state.reason === "codexOtherFolder" && state.folder !== undefined) return codexOtherFolderText(state.folder);
  const line = unavailableText[state.reason];
  if (state.reason === "noSession" && kind !== null && kind !== undefined && readerKind(kind) === "codex") return `${line} ${codexNoSessionText}`;
  return line;
}

/**
 * An unavailable line as Chat shows it, with `--no-daemon` in a no-wrap span (chat.css
 * `.chat-nowrap`) so the flag never breaks across lines at its hyphens. The text stays plain ASCII, so a copied line
 * still holds a flag Codex takes.
 */
export function ChatUnavailableLine({ line }: { readonly line: string }): ReactElement {
  const parts = line.split(codexNoDaemonFlag);
  return (
    <div>
      {parts.map((part, index) => (
        <Fragment key={index}>
          {index > 0 ? <span className="chat-nowrap">{codexNoDaemonFlag}</span> : null}
          {part}
        </Fragment>
      ))}
    </div>
  );
}

/** "Working for 2m 18s"; with the pane's subagents running, "Working for 2m 18s · 2 agents". */
/**
 * When the Working line counts from (seconds): the
 * running turn's start, else when Herdr's status became working, else when the
 * view first saw it working.
 */
export function workingStart(turnStart: number | null, statusSinceUnixMs: WideInt | undefined, firstSeen: number): number {
  if (turnStart !== null) return turnStart;
  if (statusSinceUnixMs !== undefined) return Number(statusSinceUnixMs) / 1_000;
  return firstSeen;
}

/** The Working row from an Esc's press until the turn ends (no counter, no "Esc to stop"). */
export const stoppingText = "Stopping…";

export function workingLine(since: number, now: number, agents: number): string {
  const line = `Working for ${compactDuration(Math.max(0, now - since))}`;
  const running = workingAgentsText(agents);
  return running === null ? line : `${line} · ${running}`;
}

function clockTime(seconds: number): string {
  return new Date(seconds * 1_000).toLocaleTimeString([], { hour: "numeric", minute: "2-digit" });
}

function useNow(active: boolean, intervalMs = 1_000): number {
  const [now, setNow] = useState(() => Date.now());
  useEffect(() => {
    if (!active) return;
    setNow(Date.now());
    const timer = setInterval(() => setNow(Date.now()), intervalMs);
    return () => clearInterval(timer);
  }, [active, intervalMs]);
  return now;
}

const images = new Map<string, Promise<string | null>>();

/** The chat a message's inline picture is asked of: its machine and slot (none: the one pane view's). */
export interface PicturePlace {
  readonly hostId: string;
  readonly slot?: string;
}

/**
 * The inline pictures fetched in this window, kept for a show again by their characters (data URL
 * and key; one byte each), the least recently shown going first; one being fetched counts once it has come; a
 * chat's go when it closes (forgetBlobPictures). 64 MiB keeps several screens of a long image-heavy chat (a
 * Retina screenshot is 0.3 to 7 MB of base64, the largest allowed 16 MiB) for a scroll back without asking main;
 * main keeps its own 32 MiB while the chat's feed is kept, so one asked again here costs no read over the link.
 * The pictures by path (`images`) are not counted here.
 */
export const blobPictureBudget = 64 * 1_024 * 1_024;
const blobPictures = new Map<string, { readonly request: Promise<string | null>; bytes: number }>();
let blobPictureBytes = 0;

const blobPlaceKey = (hostId: string, slot: string | undefined): string => `blob:${JSON.stringify([hostId, slot ?? ""])}\n`;

/** An inline picture's key here: its chat (machine and slot) and its reference. */
const blobPictureKey = (place: PicturePlace, blob: ChatImageBlob): string => blobPlaceKey(place.hostId, place.slot) + JSON.stringify(blob);

/** The picture for `key`, asked once (kept within the budget; a failed ask is not kept). */
function blobPicture(key: string, ask: () => Promise<string | null>): Promise<string | null> {
  const kept = blobPictures.get(key);
  if (kept !== undefined) {
    // Shown again: the newest.
    blobPictures.delete(key);
    blobPictures.set(key, kept);
    return kept.request;
  }
  const made: { readonly request: Promise<string | null>; bytes: number } = { request: ask().catch(() => null), bytes: 0 };
  blobPictures.set(key, made);
  void made.request.then((url) => {
    // Let go meanwhile (its chat closed, or trimmed): nothing to count.
    if (blobPictures.get(key) !== made) return;
    if (url === null) {
      blobPictures.delete(key);
      return;
    }
    made.bytes = key.length + url.length;
    blobPictureBytes += made.bytes;
    for (const [other, entry] of blobPictures) {
      if (blobPictureBytes <= blobPictureBudget) break;
      if (other === key) continue;
      blobPictures.delete(other);
      blobPictureBytes -= entry.bytes;
    }
  });
  return made.request;
}

/** The inline pictures of a chat that closed (its machine and slot) go. */
export function forgetBlobPictures(hostId: string, slot: string | undefined): void {
  const prefix = blobPlaceKey(hostId, slot);
  for (const [key, entry] of Array.from(blobPictures)) {
    if (!key.startsWith(prefix)) continue;
    blobPictures.delete(key);
    blobPictureBytes -= entry.bytes;
  }
}

/** The picture shown full size over the window (a thumbnail clicked), as Quick Look shows it. */
export interface OpenPicture {
  readonly url: string;
  readonly name: string;
}

class PictureViewerStore {
  private current: OpenPicture | null = null;
  private readonly listeners = new Set<() => void>();
  get = (): OpenPicture | null => this.current;
  subscribe = (listener: () => void): (() => void) => {
    this.listeners.add(listener);
    return () => this.listeners.delete(listener);
  };
  private set(next: OpenPicture | null): void {
    this.current = next;
    for (const listener of this.listeners) listener();
  }
  open(picture: OpenPicture): void {
    this.set(picture);
  }
  close(): void {
    if (this.current !== null) this.set(null);
  }
}

export const pictureViewer = new PictureViewerStore();

/**
 * One picture of a message: one you sent from this Mac shows from its local
 * copy (composer-drafts localPictures); any other is read back from the
 * machine (only a path a message in the open chat carries). Click opens it full size.
 */
export function Thumb({ attachment, place = null }: { attachment: ChatAttachment; place?: PicturePlace | null }) {
  const path = attachment.path;
  const local = path === null ? undefined : localPictures.get(path);
  // A pasted picture a relay read left out is fetched on show by its
  // reference (its frame until it comes); the key is the reference's text, so the effect runs once per picture.
  // Asked of its chat (machine and slot), and kept by it: the same file coordinates on another
  // machine are another picture. No chat: its frame.
  const blob = attachment.blob;
  const blobKey = path === null && blob !== undefined && place !== null ? blobPictureKey(place, blob) : null;
  const key = path ?? blobKey;
  // The picture shown is its reference's: another reference (or none) shows its frame until its
  // own comes.
  const [fetched, setFetched] = useState<{ readonly key: string; readonly url: string } | null>(null);
  const url = local ?? (fetched !== null && fetched.key === key ? fetched.url : null);
  useEffect(() => {
    if (key === null) return;
    if (path !== null && localPictures.get(path) !== undefined) return;
    let live = true;
    let request: Promise<string | null>;
    if (path !== null) {
      const asked = images.get(path);
      request = asked ?? window.herdrDesktop.chatImage(path).catch(() => null);
      if (asked === undefined) images.set(path, request);
    } else request = blobPicture(key, () => window.herdrDesktop.chatBlobImage(blob!, place!.hostId, place!.slot));
    void request.then((value) => {
      // A late answer (the reference changed, the row went) changes nothing.
      if (live && value !== null) setFetched({ key, url: value });
      if (value === null && path !== null) images.delete(path);
    });
    return () => {
      live = false;
    };
    // The blob and its chat are the same while the key is.
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [key]);
  const name = attachmentFileName(attachment) ?? "Picture";
  return (
    <button
      className="thumb"
      title={path ?? "A picture pasted into the message"}
      aria-label={`Open ${name}`}
      onClick={() => {
        if (url !== null) pictureViewer.open({ url, name });
      }}
    >
      {url === null ? (
        <div className="ph">
          <ImageIcon size={18} />
        </div>
      ) : (
        <img src={url} alt={name} draggable={false} />
      )}
    </button>
  );
}

/** The open picture, full size over the window; a click or Escape closes it. */
export function PictureViewer() {
  const picture = useSyncExternalStore(pictureViewer.subscribe, pictureViewer.get);
  useEscapeOwner(picture !== null);
  useEffect(() => {
    if (picture === null) return;
    const onKey = (event: { key: string }): void => {
      if (event.key === "Escape") pictureViewer.close();
    };
    window.addEventListener("keydown", onKey);
    return () => window.removeEventListener("keydown", onKey);
  }, [picture]);
  if (picture === null) return null;
  return (
    <div className="viewer" role="dialog" aria-label={picture.name} onClick={() => pictureViewer.close()}>
      <img src={picture.url} alt={picture.name} draggable={false} />
      <div className="viewer-name">{picture.name}</div>
    </div>
  );
}

/** A message's pictures (thumbnails) and files (named chips). */
function attachmentsView(attachments: readonly ChatAttachment[], place: PicturePlace | null = null): React.ReactNode {
  if (attachments.length === 0) return null;
  const pictures = attachments.filter(attachmentIsImage);
  const files = attachments.filter((attachment) => !attachmentIsImage(attachment));
  return (
    <>
      {pictures.length > 0 ? (
        <div className="thumbs">
          {pictures.map((attachment, index) => (
            <Thumb key={`${attachment.path ?? "inline"}-${index}`} attachment={attachment} place={place} />
          ))}
        </div>
      ) : null}
      {files.map((attachment, index) => (
        <div key={`${attachment.path ?? "file"}-${index}`} className="file-chip" title={attachment.path ?? undefined}>
          <FileIcon size={14} />
          {attachmentFileName(attachment) ?? "File"}
        </div>
      ))}
    </>
  );
}

/** The text Copy takes for an item. */
function itemText(item: ChatItem): string {
  switch (item.type) {
    case "user":
      return item.value.text;
    case "agentText":
    case "progress":
      return item.value.markdown;
    case "thinking":
      return item.value.text;
    case "toolCall":
      return item.value.target;
    case "notice":
      return noticeText(item.value.kind);
    case "agents":
      return item.value.agents.map((agent) => agent.description).join("\n");
    case "agentMessage":
      return item.value.text;
  }
}

/** How long the check shows after a message's Copy. */
const copiedMs = 1_500;

/**
 * Copy under a message: faint until the pointer is over the message,
 * a check for a moment once copied.
 */
export function CopyMessage({ text, onCopy, onReply }: { text: string; onCopy(text: string): void; onReply?: (text: string) => void }) {
  const [copied, setCopied] = useState(false);
  const timer = useRef<ReturnType<typeof setTimeout> | null>(null);
  useEffect(
    () => () => {
      if (timer.current !== null) clearTimeout(timer.current);
    },
    [],
  );
  const copy = (): void => {
    onCopy(text);
    setCopied(true);
    if (timer.current !== null) clearTimeout(timer.current);
    timer.current = setTimeout(() => setCopied(false), copiedMs);
  };
  return (
    <div className="msg-tools">
      <button className={copied ? "msg-copy done" : "msg-copy"} onClick={copy} title="Copy message" aria-label={copied ? "Copied" : "Copy message"}>
        {copied ? <CheckIcon size={12} /> : <CopyIcon size={12} />}
      </button>
      {onReply === undefined ? null : (
        <button
          type="button"
          className="msg-copy qol-reply-btn"
          onClick={() => onReply(text)}
          title="Cite this reply in the composer"
          aria-label="Cite reply"
          data-reply-btn=""
        >
          Cite
        </button>
      )}
    </div>
  );
}

/**
 * Your message's bubble (bubble-fold.ts): past 8 rows at its width, its first 8
 * and Show all; opened, all of it and Show less. The whole text is always in
 * the bubble (a fold only clips it), so a selection through it copies all of it.
 * `chat`: the Chat it shows in (bubbleFolds.chatKey); "" keeps it apart from every Chat's.
 * Measured with the Chat's other bubbles in one batch (foldMeasure): when it shows, when its text changes, when
 * its width or its text's own height changes, and when a font finishes loading. What is measured and observed is
 * the text at its whole size (bubble-body), inside the box the fold clips (bubble-t): folding never changes it,
 * and a type change shows in it even while folded (back to exactly 8 rows from more, say).
 */
export function UserBubble({ id, text, chat = "" }: { id: string; text: string; chat?: string }) {
  const open = useSyncExternalStore(
    bubbleFolds.subscribe,
    () => bubbleFolds.isOpen(chat, id),
    () => false,
  );
  // Whether the fold hides rows: from the text alone when it can tell (9 lines or more always), else as the
  // text draws at the bubble's width now (measured).
  const kind = foldKind(text);
  const [measured, setHides] = useState(false);
  const hides = kind === "always" || (kind === "measure" && measured);
  const node = useRef<HTMLDivElement | null>(null);
  // The text last asked for: measured once when the bubble shows, and again only when its text changes.
  const textNow = useRef(text);
  textNow.current = text;
  const asked = useRef<string | null>(null);
  const attach = useCallback(
    (element: HTMLDivElement | null): (() => void) | undefined => {
      node.current = element;
      if (element === null) return undefined;
      const stop = foldMeasure.watch(element, chat, setHides);
      asked.current = textNow.current;
      // Only a message its text cannot decide is read.
      foldMeasure.request(element, foldKind(textNow.current));
      return stop;
    },
    [chat],
  );
  useLayoutEffect(() => {
    if (node.current === null || asked.current === text) return;
    asked.current = text;
    foldMeasure.request(node.current, foldKind(text));
  }, [text]);
  // Show less: the folded message stays in view, as near its old place as the smaller row allows.
  const control = useRef<HTMLButtonElement | null>(null);
  const closing = useRef<FoldClose | null>(null);
  useLayoutEffect(() => {
    const start = closing.current;
    closing.current = null;
    if (start !== null && !open) foldCloseKeep(start, control.current);
  }, [open]);
  const folded = hides && !open;
  return (
    <div className="bubble">
      <div className={folded ? "bubble-t folded" : "bubble-t"} style={folded ? { maxHeight: `${foldRows}lh` } : undefined}>
        <div ref={attach} className="bubble-body">
          {text}
        </div>
      </div>
      {hides ? (
        <button
          ref={control}
          type="button"
          className="bubble-more"
          aria-expanded={open}
          onClick={(event) => {
            // Never the bubble's own click as well (a Not sent bubble's Put back).
            event.stopPropagation();
            if (open) closing.current = foldCloseStart(control.current);
            bubbleFolds.setOpen(chat, id, !open);
          }}
        >
          {open ? showLessText : showAllText}
        </button>
      ) : null}
    </div>
  );
}

/** What Send to… sends an item as (handoff): a reply, a progress update, your own message; null: no Send to…. */
function itemHandoff(item: ChatItem): HandoffKind | null {
  switch (item.type) {
    case "user":
      return item.value.text.trim() === "" ? null : { type: "ownMessage" };
    case "agentText":
      return { type: "reply" };
    case "progress":
      return { type: "progress" };
    case "toolCall":
    case "thinking":
    case "notice":
    case "agents":
      return null;
    case "agentMessage":
      return { type: "reply" };
  }
}

/** A row's menu: the text Copy takes and, when it has one, what Send to… sends it as. */
type OpenMenu = (event: React.MouseEvent, text: string, send?: HandoffKind | null) => void;

/** A cached row's handlers: nothing happens (no Copy, no menu). */
const ignoreCopy = (): void => undefined;
const ignoreMenu: OpenMenu = (event) => event.preventDefault();

interface RowProps {
  readonly item: ChatItem;
  onCopy(text: string): void;
  onMenu: OpenMenu;
  readonly onSendCode?: SendCode;
  readonly onReply?: (markdown: string) => void;
  /** The row's turn (a stop's row says how long it ran). */
  readonly turn?: ChatTurn;
  /** The chat its inline pictures are asked of (none: their frames). */
  readonly place?: PicturePlace | null;
  /** The Chat whose opened messages it keeps (bubbleFolds.chatKey). */
  readonly fold?: string;
  /** True while this mutable text row belongs to an in-flight turn (bypasses markdown/highlight caches). */
  readonly streaming?: boolean;
}

export const ItemRow = memo(function ItemRow({ item, onCopy, onMenu, onSendCode, onReply, turn, place = null, fold = "", streaming = false }: RowProps) {
  const menu = (event: React.MouseEvent): void => onMenu(event, itemText(item), itemHandoff(item));
  // The chat's machine: a reply's localhost links open that machine's port.
  const linkHost = place?.hostId;
  switch (item.type) {
    case "user":
      return (
        <div className="msg-u" onContextMenu={menu}>
          {attachmentsView(item.value.attachments, place)}
          {item.value.text === "" ? null : <UserBubble id={item.value.id} text={item.value.text} chat={fold} />}
          {item.value.text === "" ? null : <CopyMessage text={item.value.text} onCopy={onCopy} />}
        </div>
      );
    case "agentText":
      return (
        <div className="msg-a" onContextMenu={menu}>
          <Markdown source={item.value.markdown} streaming={streaming} onCopy={onCopy} onSendCode={onSendCode} linkHost={linkHost} />
          <CopyMessage text={item.value.markdown} onCopy={onCopy} onReply={onReply} />
        </div>
      );
    case "progress":
      return (
        <div className="msg-p" onContextMenu={menu}>
          <span className="i">
            <SparkIcon size={13} />
          </span>
          <div className="t">
            <Markdown source={item.value.markdown} streaming={streaming} onCopy={onCopy} onSendCode={onSendCode} linkHost={linkHost} />
          </div>
        </div>
      );
    case "thinking":
      return (
        <div onContextMenu={menu}>
          <ThinkingRow thinking={item.value} onCopy={onCopy} onSendCode={onSendCode} linkHost={linkHost} />
        </div>
      );
    case "toolCall":
      return (
        <div onContextMenu={menu}>
          <ToolRow call={item.value} chat={fold} />
        </div>
      );
    case "notice":
      // In the chat's flow, at its place (never the app's toast). A stop says how long the turn ran.
      return <div className="chat-notice">{noticeRowText(item.value, turn ?? null)}</div>;
    case "agents":
      // The turn's subagents, one row; a report opens in the reply's style.
      return (
        <div onContextMenu={menu}>
          <SubagentsRow group={item.value} renderText={(text) => <ReplyText text={text} onCopy={onCopy} onMenu={onMenu} onSendCode={onSendCode} onReply={onReply} linkHost={linkHost} />} />
        </div>
      );
    case "agentMessage":
      return (
        <div onContextMenu={menu}>
          <AgentMessageRow message={item.value} renderText={(text) => <ReplyText text={text} onCopy={onCopy} onMenu={onMenu} onSendCode={onSendCode} onReply={onReply} linkHost={linkHost} />} />
        </div>
      );
  }
});

/**
 * A subagent's report or another session's message, drawn as a reply (markdown
 * and its Copy), with its own menu (its text, Send to…
 * as a reply), not the row's around it (a grouped report's row would copy the
 * agents' descriptions).
 */
function ReplyText({
  text,
  onCopy,
  onMenu,
  onSendCode,
  onReply,
  linkHost,
}: {
  text: string;
  onCopy(text: string): void;
  onMenu: OpenMenu;
  onSendCode?: SendCode;
  onReply?: (markdown: string) => void;
  linkHost?: string | undefined;
}) {
  const menu = (event: React.MouseEvent): void => {
    event.stopPropagation();
    onMenu(event, text, { type: "reply" });
  };
  return (
    <div className="msg-a" onContextMenu={menu}>
      <Markdown source={text} onCopy={onCopy} onSendCode={onSendCode} linkHost={linkHost} />
      <CopyMessage text={text} onCopy={onCopy} onReply={onReply} />
    </div>
  );
}

/** One turn: its rows, then, once it is finished, T3's quiet "Worked for" row (the time it ended, a hairline). */
/**
 * The reply as it is written, read off the pane's screen
 * (live-rows.ts): its Markdown as the reply rows render it, marked live by a
 * small breathing dot in the margin (no height of its own, so the
 * transcript's row takes its place without a jump).
 */
export function LiveRow({
  text,
  onCopy,
  onSendCode,
  linkHost,
}: {
  text: string;
  onCopy(text: string): void;
  onSendCode?: SendCode;
  /** The chat's machine (its localhost links open that machine's port). */
  linkHost?: string | undefined;
}) {
  return (
    <div className="msg-a live" aria-label={`Writing now: ${text}`} data-chat-live="">
      <span className="live-dot" aria-hidden="true" />
      <Markdown source={text} streaming onCopy={onCopy} onSendCode={onSendCode} linkHost={linkHost} />
    </div>
  );
}

/** One turn's rows; `live` / `liveThinking` (the last turn's): the live thinking and reply being written before the footer. */
export const Turn = memo(function Turn({
  turn,
  onCopy,
  onMenu,
  onSendCode,
  onReply,
  live = null,
  liveThinking = null,
  place = null,
  fold = "",
}: {
  turn: ChatTurn;
  onCopy(text: string): void;
  onMenu: OpenMenu;
  onSendCode?: SendCode;
  onReply?: (markdown: string) => void;
  live?: string | null;
  liveThinking?: string | null;
  place?: PicturePlace | null;
  /** The Chat whose opened messages its rows keep (bubbleFolds.chatKey). */
  fold?: string;
}) {
  const rows = useMemo(() => turnRows(turn), [turn]);
  const footer = useMemo(() => turnFooter(turn), [turn]);
  const turnStreaming = !turn.isFinished;
  const liveThinkingItem = useMemo(
    () => (liveThinking === null ? null : { id: "live-thinking", text: liveThinking, time: null, streaming: true }),
    [liveThinking],
  );
  return (
    <div className="turn">
      {rows.map((row) => (
        <Fragment key={rowID(row)}>
          {/* Where a search result or an away card opens: the ids the next row shows (search/reveal.ts). */}
          <i className="chat-anchor" data-chat-ids={row.type === "folded" ? [row.folded.id, ...row.folded.calls.map((call) => call.id)].join(" ") : rowID(row)} />
          {row.type === "folded" ? (
            <FoldedRow folded={row.folded} />
          ) : (
            <ItemRow
              item={row.item}
              onCopy={onCopy}
              onMenu={onMenu}
              onSendCode={onSendCode}
              onReply={onReply}
              turn={row.item.type === "notice" ? turn : undefined}
              place={place}
              fold={fold}
              streaming={turnStreaming && (row.item.type === "agentText" || row.item.type === "progress")}
            />
          )}
        </Fragment>
      ))}
      {liveThinkingItem === null ? null : <ThinkingRow thinking={liveThinkingItem} onCopy={onCopy} onSendCode={onSendCode} linkHost={place?.hostId} />}
      {live === null ? null : <LiveRow text={live} onCopy={onCopy} onSendCode={onSendCode} linkHost={place?.hostId} />}
      {footer === null ? null : (
        <div className="worked">
          <span className="worked-t">{workedForText(footer)}</span>
          <span className="worked-c">{clockTime(footer.end)}</span>
          <span className="worked-rule" />
        </div>
      )}
    </div>
  );
});

/** Your message as you sent it, until the transcript has it: your text without the upload paths, its pictures as thumbnails. */
export function PendingBubble({
  message,
  working,
  now,
  onMenu,
  onTakeBack,
  onShowTerminal,
}: {
  message: PendingMessage;
  working: boolean;
  now: number;
  onMenu: OpenMenu;
  /** Shown on a Claude bubble that says Queued (Herdr took it, the transcript does not have it): takes it back. */
  onTakeBack?: () => void;
  /** Shown on a bubble Adari could not confirm, or one still in the terminal's box: the pane's terminal. */
  onShowTerminal?: () => void;
}) {
  const label = pendingLabel(message, working, now);
  const shown = useMemo(() => ChatAttachmentText.extract(message.text), [message.text]);
  // A "Not sent" bubble: one tap puts its text back in the box.
  const notSent = message.state === "notSent";
  // Its keys went and nothing proved it (Put back is the person's own act), or it is still in the terminal's box.
  const unconfirmed = message.state === "unconfirmed";
  const inBox = message.state === "inBox";
  // A normal message at once; dimmed only while "Sending…", "Queued", not sent or not confirmed.
  const waiting = notSent || unconfirmed || inBox || label === "Sending…" || label === "Queued";
  const putBack = (): void => {
    const text = pendingMessages.takeNotSent(message.id);
    if (text !== null) putBackInBox(composerDrafts, (at, start) => handoffStore.expectLanding(at, start), message.key, text);
  };
  // Put back on a bubble Adari could not confirm: its text and its pictures (as chips while the box is empty).
  const putBackAsked = (): void => {
    const text = pendingMessages.takeNotSent(message.id);
    if (text !== null) putTakenBack(composerDrafts, (at, start) => handoffStore.expectLanding(at, start), message.key, [text]);
  };
  return (
    <div
      className={notSent ? "msg-u pending not-sent" : waiting ? "msg-u pending" : "msg-u"}
      data-pending={message.state}
      onContextMenu={(event) => onMenu(event, shown.text, shown.text.trim() === "" ? null : { type: "ownMessage" })}
      {...(notSent ? { role: "button", title: "Puts it back in the box", onClick: putBack } : {})}
    >
      {attachmentsView(shown.attachments)}
      {/* It folds as a sent message does (the phone's pending bubble is its sent message's view). */}
      {shown.text === "" ? null : <UserBubble id={message.id} text={shown.text} chat={message.key} />}
      {label === "" ? null : (
        <div className="pst">
          {label}
          {onTakeBack !== undefined && label === "Queued" && (message.state === "sent" || (message.state === "sending" && message.checking === true)) ? (
            <button className="pst-take" title="Takes it back into the box; Claude keeps working (Esc or Up does the same)" onClick={onTakeBack}>
              Take back
            </button>
          ) : null}
          {(unconfirmed || inBox) && onShowTerminal !== undefined ? (
            <button className="pst-take" title="Shows this pane's terminal" onClick={onShowTerminal}>
              Show the terminal
            </button>
          ) : null}
          {unconfirmed ? (
            <button className="pst-take" title="Puts its text and pictures back in the box; nothing is sent" onClick={putBackAsked}>
              Put back
            </button>
          ) : null}
          {unconfirmed || inBox ? (
            <button className="pst-take" title="Removes this note; nothing is sent or put back" onClick={() => pendingMessages.dismiss(message.id)}>
              Dismiss
            </button>
          ) : null}
        </div>
      )}
    </div>
  );
}

function Earlier({ timeline, onLoad }: { timeline: ChatTimeline; onLoad(): void }) {
  switch (timeline.earlier) {
    case "none":
      return null;
    case "available":
      return (
        <div className="earlier">
          <button className="btn sm" onClick={onLoad}>
            Load earlier messages
          </button>
        </div>
      );
    case "loading":
      return <div className="earlier note">Loading earlier messages…</div>;
    case "failed":
      return (
        <div className="earlier note">
          Earlier messages could not be read.
          <button className="btn sm" onClick={onLoad}>
            Try again
          </button>
        </div>
      );
    case "capped":
      return <div className="earlier note">Showing the newest 2,000 messages.</div>;
  }
}

export interface ChatViewProps {
  readonly host: HostView;
  readonly row: SidebarRow;
  onShowTerminal(): void;
  /** The floating box's height: the column ends with that much room, so its last row clears the box. */
  readonly bottomInset?: number;
  /** A tile's Chat: its own feed in the main process; none for the one pane view. */
  readonly tile?: boolean;
  /** The needs-you card takes the keys (the one pane view, or the focused tile). */
  readonly keysActive?: boolean;
  /** Another tile fills the area: pause visual timers, ResizeObserver, and layout reads while hidden. */
  readonly covered?: boolean;
  /** Platform flag for keyboard shortcuts (Cmd vs Ctrl). */
  readonly mac?: boolean;
  /** Incremented by the window when Cmd+F targets this active Chat pane. */
  readonly findSignal?: number;
  readonly onReviewCommand?: (text: string) => void;
  /** Focuses this pane's composer textarea cleanly (type/paste-to-focus, Cite, Reply). */
  readonly onFocusComposer?: () => void;
}

function sameChatViewProps(prev: ChatViewProps, next: ChatViewProps): boolean {
  return (
    prev.onShowTerminal === next.onShowTerminal &&
    (prev.bottomInset ?? 0) === (next.bottomInset ?? 0) &&
    (prev.tile ?? false) === (next.tile ?? false) &&
    (prev.keysActive ?? true) === (next.keysActive ?? true) &&
    (prev.covered ?? false) === (next.covered ?? false) &&
    (prev.mac ?? true) === (next.mac ?? true) &&
    (prev.findSignal ?? 0) === (next.findSignal ?? 0) &&
    prev.onReviewCommand === next.onReviewCommand &&
    prev.onFocusComposer === next.onFocusComposer &&
    sameSidebarRow(prev.row, next.row) &&
    samePaneHost(prev.host, next.host, next.row.paneID)
  );
}

export const ChatView = memo(function ChatView({
  host,
  row,
  onShowTerminal,
  bottomInset = 0,
  tile = false,
  keysActive = true,
  covered = false,
  mac = true,
  findSignal = 0,
  onFocusComposer,
  onReviewCommand,
}: ChatViewProps) {
  const bridge = window.herdrDesktop;
  const key = draftKey(host.id, row.paneID);
  // A tile's feed is its pane's (a window shows a pane once); the one pane view's is the window's.
  const slot = tile ? key : undefined;

  // Registered with the page before its feed opens, unregistered (what it
  // showed dropped, late updates refused) before its slot closes below: the
  // page keeps only the updates of Chats on screen.
  useEffect(() => {
    chatUpdates.attach(bridge);
    liveRows.attach(bridge);
    const follow = chatUpdates.follow(host.id, row.paneID, slot);
    // Its open timed from here (speed-watches.ts) until its live transcript is complete on screen.
    openTimes.begin(draftKey(host.id, row.paneID), follow, row.kind);
    bridge.openChat(host.id, row.paneID, slot, follow);
    return () => {
      openTimes.left(draftKey(host.id, row.paneID), follow);
      chatUpdates.unfollow(host.id, row.paneID, follow);
      liveRows.left(host.id, row.paneID);
    };
  }, [bridge, host.id, row.paneID, slot]);
  useEffect(() => () => bridge.closeChat(slot), [bridge, slot]);
  // Its inline pictures are asked of this chat (machine and slot) and kept until it closes.
  const picturePlace = useMemo((): PicturePlace => ({ hostId: host.id, ...(slot === undefined ? {} : { slot }) }), [host.id, slot]);
  useEffect(() => () => forgetBlobPictures(host.id, slot), [host.id, slot]);
  // What Chat held for this pane is no baseline for sends made once it stopped following it.
  useEffect(() => () => pendingMessages.unfollow(key), [key]);
  // Your messages opened here fold again once this Chat goes (kept while it shows, never saved).
  const foldChat = bubbleFolds.chatKey(host.id, row.paneID);
  useEffect(() => () => bubbleFolds.forget(foldChat), [foldChat]);

  const mine = useSyncExternalStore(chatUpdates.subscribe, () => chatUpdates.forPane(host.id, row.paneID));
  // An agent whose kind Chat doesn't read (kinds.ts) has no transcript here; its one plain line shows instead.
  const unread = chatUnreadLine(row.isAgent, row.kind);
  // An early kind's empty Chat says, in one plain line at its top, what its Early badge's title says.
  const early = row.isAgent ? chatEarlyText(row.kind) : null;
  const earlyLine = early === null ? null : <div className="chat-early-line">{early}</div>;
  const state: ChatViewState = unread !== null ? { status: "unavailable", reason: "noSession" } : (mine?.state ?? { status: "loading" });
  // No session named: nothing a send could be confirmed against (the backstop
  // never calls it Not sent), and, for a kind Chat reads, the cause when Herdr's integration for it is missing or old.
  const noSession = state.status === "unavailable" && state.reason === "noSession";
  const integrationNote = useIntegrationNote(host.id, integrationTargetOf(row.kind));
  // After an install, the agent's Restart only where it can work, else the steps.
  const integrationLook = noSession && unread === null ? chatIntegrationLook(host, row.kind, integrationNote, restartResumes(host, row.paneID), row.paneID) : null;
  // After an Esc went, "Stopping…" (no counter, no key hint) until a read shows Claude's working line
  // gone (the row goes, while Herdr still says working), Herdr says not working, or 5 s pass.
  useSyncExternalStore(escTurns.subscribe, escTurns.version);
  const herdrWorking = row.status === "working";
  const turnLook = escTurns.look(key, herdrWorking, turnEpisodeOf(host, row.paneID));
  const working = herdrWorking && turnLook !== "ended";
  const stoppingRow = working && turnLook === "stopping";
  const canStop = working && !stoppingRow && stopPossible({ isAgent: row.isAgent, status: row.status, online: host.state === "connected" });
  const raw = mine?.timeline ?? emptyTimeline;
  // A pane Herdr reports idle or done has no running turn, whatever the transcript's last line says.
  // A pane whose agent is gone ran its session out: nothing it started runs on (running-strip.ts's rule, the strip's too).
  const status = row.status;
  // Your messages Esc cancelled before any answer came back to the box: not shown.
  const takenBack = useSyncExternalStore(subscribePending, () => pendingMessages.takenBackFor(key));
  const timeline = useMemo(() => withoutTakenBack(shownTimeline(raw, status), takenBack), [raw, status, takenBack]);
  const pendingCalls = useMemo(() => pendingToolCalls(timeline), [timeline]);
  const pending = useSyncExternalStore(subscribePending, () => pendingMessages.forPane(key));
  // The backstop: idle or done 5 s, no queue on Claude's screen: a bubble still waiting turns "Not sent".
  // With no session named, a send Herdr took is "Sent to the terminal" instead.
  const isClaude = row.kind === "claude";
  useEffect(() => {
    pendingBackstop.watch(
      key,
      row.isAgent ? row.status : "",
      () => (isClaude && bridge.paneQueued !== undefined ? bridge.paneQueued(host.id, row.paneID) : Promise.resolve(null)),
      noSession,
    );
  }, [key, row.isAgent, row.status, pending, isClaude, bridge, host.id, row.paneID, noSession]);
  useEffect(() => () => pendingBackstop.stop(key), [key]);
  // A Queued bubble's Take back, in a Claude pane that works on a machine that answers: the
  // queued sends come back to the box (Up, then Ctrl+U in Claude's box), as Esc's first press or Up does.
  const takeBackShown = isClaude && row.isAgent && working && host.state === "connected" && bridge.takeBackQueued !== undefined;
  const takeBackBubble = (): void => {
    if (takeBacks.under(key) !== null) return;
    const terminalID = host.topology?.panes.find((pane) => pane.paneID === row.paneID)?.terminalID ?? "";
    void takeBacks
      .run(takeBackDeps, host.id, row.paneID, key, stopBindingOf(host, row.paneID, agentName(row.kind)), queuedSends(pendingMessages.forPane(key), terminalID))
      .then(sayNoQueue(takeBackDeps, key));
  };
  const dropped = useSyncExternalStore(subscribePending, () => pendingMessages.droppedFor(key));
  // With no running turn (only background agents left), from when Herdr says the pane began working, else from when this view first saw it working.
  const firstSeenWorking = useMemo(() => Date.now() / 1_000, [herdrWorking]);
  const since = workingStart(workingSince(timeline), row.statusSinceUnixMs, firstSeenWorking);
  // A Model or Effort pick the transcript confirmed, one quiet line in the turn it ends (tied to that turn's
  // anchor, not its serial id), shown by one Chat view once: a later view of the pane drops what this one showed.
  useSyncExternalStore(agentPicks.subscribe, agentPicks.version);
  const pickAnchor = turnAnchor(raw.turns);
  const confirmedPicks = agentPicks.confirmations(key, pickAnchor);
  const pickView = useRef<object | null>(null);
  if (pickView.current === null) pickView.current = {};
  useEffect(() => agentPicks.viewing(key, pickView.current!), [key]);
  const pickLines = confirmedPicks.join("\n");
  useEffect(() => {
    if (pickLines !== "") agentPicks.markShown(key, pickAnchor, pickView.current!);
  }, [key, pickAnchor, pickLines]);
  // The command lines you typed, as small rows; one goes once the transcript shows what it printed or recorded.
  const isAgy = row.kind?.toLowerCase() === "agy";
  const commandsVersion = useSyncExternalStore(commandRows.subscribe, commandRows.version);
  useEffect(() => commandRows.observeTimeline(key, raw), [key, raw]);
  useEffect(() => {
    const epoch = commandRows.openChat(key);
    const detach = bridge.onCommandAnswer?.((event) => {
      if (event.hostId === host.id && event.paneId === row.paneID) {
        commandRows.applyAnswer(key, event.answerId, event.answer);
      }
    });
    return () => {
      detach?.();
      commandRows.closeChat(key, epoch);
    };
  }, [bridge, host.id, key, row.paneID]);
  // The pane's session as the sidebar has it: a change retires the chips sent under the one before.
  const paneSession = agentSessionKey(host.topology, row.paneID);
  useEffect(() => commandRows.observeSession(key, paneSession), [key, paneSession]);
  // A Codex conversation shown cleared after `/clear` from the box: the line is that command's answer; its chip goes
  // (also when it turns "Command sent" after the line showed).
  const clearedShown = row.kind?.toLowerCase() === "codex" ? (mine?.cleared ?? null) : null;
  useEffect(() => commandRows.observeCleared(key, clearedShown), [key, clearedShown, commandsVersion]);
  const commands =unansweredCommands(commandRows.forPane(key), raw, Date.now(), isAgy);
  // Drawn again when the next chip's time ends (30 s for one with no answer, ten minutes for one with its answer).
  const [, commandTick] = useState(0);
  const commandEnd = commandRows.nextEnd(key);
  useEffect(() => {
    if (covered || commandEnd === null) return;
    const timer = setTimeout(() => commandTick((n) => n + 1), Math.max(0, commandEnd - Date.now()) + 1);
    return () => clearTimeout(timer);
  }, [commandEnd, covered]);
  // A half-second clock while a send is unconfirmed, so "Sending…" shows at 1.5 s. Paused while covered.
  const now = useNow(!covered && (working || pending.length > 0), pending.some((message) => message.state === "sending") ? 500 : 1_000);

  const copy = useCallback((text: string) => bridge.copyText(text), [bridge]);
  const [menu, setMenu] = useState<{ x: number; y: number; items: MenuItem[] } | null>(null);
  // Send to… (handoff): the text comes from this pane, as the sidebar names it.
  const source = useMemo<HandoffSource>(
    () => ({ hostId: host.id, paneId: row.paneID, name: row.name, kind: row.kind, workspace: row.workspaceLabel, macName: host.name }),
    [host.id, host.name, row.paneID, row.name, row.kind, row.workspaceLabel],
  );
  const sendTo = useCallback(
    (text: string, kind: HandoffKind, x: number, y: number) => handoffStore.openPicker({ text, kind, source }, x, y),
    [source],
  );
  const sendCode = useCallback<SendCode>((language, text, x, y) => sendTo(text, { type: "code", language }, x, y), [sendTo]);
  const chatRoot = useRef<HTMLDivElement>(null);
  const focusComposerNow = useCallback((): HTMLTextAreaElement | null => {
    onFocusComposer?.();
    const rootEl = chatRoot.current;
    const area = rootEl?.closest?.(".chat-area") ?? null;
    const textarea = (area?.querySelector?.(".cmp textarea") ?? null) as HTMLTextAreaElement | null;
    if (textarea !== null) textarea.focus();
    return textarea;
  }, [onFocusComposer]);

  const insertIntoComposer = useCallback(
    (snippet: string): void => {
      if (snippet === "") return;
      const existing = composerDrafts.get(key).text;
      const next = appendToComposerDraft(existing, snippet);
      handoffStore.expectLanding(key, next.length);
      composerDrafts.edit(key, next);
      const textarea = focusComposerNow();
      if (textarea !== null) {
        requestAnimationFrame(() => {
          textarea.focus();
          textarea.setSelectionRange?.(next.length, next.length);
        });
      }
    },
    [key, focusComposerNow],
  );

  // Quick Reply button on assistant turns: quotes a concise preview into the composer.
  const handleReply = useCallback(
    (markdown: string): void => {
      insertIntoComposer(formatReplyQuote(markdown));
    },
    [insertIntoComposer],
  );

  // Cite selection floating popover when highlighting assistant reply text (.msg-a).
  const [citeOverlay, setCiteOverlay] = useState<{ readonly text: string; readonly top: number; readonly left: number } | null>(null);
  useEffect(() => {
    if (covered || typeof document === "undefined" || typeof document.addEventListener !== "function") {
      setCiteOverlay(null);
      return;
    }
    const updateSelection = (): void => {
      const rootEl = chatRoot.current;
      if (rootEl === null) return;
      const sel = typeof window !== "undefined" ? window.getSelection?.() : null;
      if (sel === null || sel === undefined || sel.isCollapsed) {
        setCiteOverlay(null);
        return;
      }
      const selected = sel.toString().trim();
      if (selected === "") {
        setCiteOverlay(null);
        return;
      }
      const anchorEl = sel.anchorNode?.nodeType === 1 ? (sel.anchorNode as Element) : sel.anchorNode?.parentElement ?? null;
      const focusEl = sel.focusNode?.nodeType === 1 ? (sel.focusNode as Element) : sel.focusNode?.parentElement ?? null;
      const anchorReply = anchorEl?.closest?.(".msg-a") ?? null;
      const focusReply = focusEl?.closest?.(".msg-a") ?? null;
      if (anchorReply === null || focusReply !== anchorReply || !rootEl.contains(anchorReply)) {
        setCiteOverlay(null);
        return;
      }
      if (sel.rangeCount === 0) return;
      const rect = sel.getRangeAt(0).getBoundingClientRect();
      const rootRect = rootEl.getBoundingClientRect();
      if (rect.width === 0 && rect.height === 0) {
        setCiteOverlay(null);
        return;
      }
      const top = Math.max(8, rect.top - rootRect.top - 34);
      const left = Math.max(12, Math.min(rootRect.width - 130, rect.left - rootRect.left + rect.width / 2 - 54));
      setCiteOverlay({ text: selected, top, left });
    };
    document.addEventListener("selectionchange", updateSelection);
    return () => document.removeEventListener("selectionchange", updateSelection);
  }, [covered, key]);

  // In-thread Find (Cmd+F) across visible rendered turns/messages (non-mutating CSS Custom Highlight API).
  const [findOpen, setFindOpen] = useState(false);
  const [findQuery, setFindQuery] = useState("");
  const [findIndex, setFindIndex] = useState(-1);
  const [findCount, setFindCount] = useState(0);
  const findInputRef = useRef<HTMLInputElement | null>(null);
  const findRangesRef = useRef<Range[]>([]);
  /** The match Find is at, the query its matches were looked up for, and its way there. */
  const findAt = useRef<Range | null>(null);
  const findAsked = useRef("");
  const [findJump] = useState(() => new FindJump());
  const lastFindSignal = useRef(findSignal);
  useEffect(() => {
    if (findSignal !== lastFindSignal.current) {
      lastFindSignal.current = findSignal;
      if (
        findSignal > 0 &&
        keysActive &&
        !covered &&
        !escapeOwners.any() &&
        !keyOwners.any() &&
        isChatSurfaceInteractive(chatRoot.current)
      ) {
        setFindOpen(true);
        requestAnimationFrame(() => {
          findInputRef.current?.focus();
          findInputRef.current?.select();
        });
      }
    }
  }, [findSignal, keysActive, covered]);
  useEffect(() => {
    if (!keysActive || covered) return;
    return chatFindBus.subscribe(key, () => {
      if (!isChatSurfaceInteractive(chatRoot.current)) return;
      if (!findOpen && (escapeOwners.any() || keyOwners.any())) return;
      setFindOpen(true);
      requestAnimationFrame(() => {
        findInputRef.current?.focus();
        findInputRef.current?.select();
      });
    });
  }, [key, keysActive, covered, findOpen]);
  useEffect(() => {
    setFindOpen(false);
    setFindQuery("");
    setFindIndex(-1);
    setFindCount(0);
    findRangesRef.current = [];
    clearCssHighlights();
  }, [key]);
  const closeFind = useCallback((): void => {
    clearCssHighlights();
    findRangesRef.current = [];
    setFindOpen(false);
    setFindIndex(-1);
    setFindCount(0);
    focusComposerNow();
  }, [focusComposerNow]);
  const goToMatch = useRef<(range: Range | undefined) => void>(() => undefined);
  const stepFind = useCallback((delta: 1 | -1): void => {
    const ranges = findRangesRef.current;
    if (ranges.length === 0) return;
    setFindIndex((current) => {
      const next = stepMatchIndex(current, ranges.length, delta);
      paintCssHighlights(ranges, next);
      goToMatch.current(ranges[next]);
      return next;
    });
  }, []);

  // Type-to-focus & paste-to-focus when this Chat pane is active, visible, and uncovered by any overlay.
  useEffect(() => {
    if (!keysActive || covered || typeof window === "undefined" || typeof window.addEventListener !== "function") return;
    const onKeyDown = (event: KeyboardEvent): void => {
      if (findOpen) return;
      if (escapeOwners.any() || keyOwners.any()) return;
      if (!isChatSurfaceInteractive(chatRoot.current)) return;
      const active = typeof document === "undefined" ? null : document.activeElement;
      if (shouldPasteToFocus(event, mac, active)) {
        const textarea = focusComposerNow();
        if (textarea === null || textarea.disabled || textarea.readOnly) return;
        return;
      }
      const sel = window.getSelection?.();
      const hasSel = sel !== null && sel !== undefined && !sel.isCollapsed && sel.toString().length > 0;
      if (!shouldTypeToFocus(event, active, hasSel)) return;
      const textarea = focusComposerNow();
      if (textarea === null || textarea.disabled || textarea.readOnly) return;
      // Only consume the key and edit the draft if focus actually landed on the target textarea.
      if (typeof document === "undefined" || document.activeElement !== textarea) return;
      event.preventDefault();
      if (!forwardComposerTypedInput(textarea, event.key)) {
        const current = composerDrafts.get(key).text;
        const next = `${current}${event.key}`;
        composerDrafts.edit(key, next);
      }
      const caret = composerDrafts.get(key).text.length;
      requestAnimationFrame(() => {
        textarea.focus();
        textarea.setSelectionRange?.(caret, caret);
      });
    };
    window.addEventListener("keydown", onKeyDown);
    return () => window.removeEventListener("keydown", onKeyDown);
  }, [keysActive, covered, findOpen, mac, key, focusComposerNow]);
  const openMenu = useCallback<OpenMenu>(
    (event, text, send = null) => {
      event.preventDefault();
      const selection = window.getSelection();
      const selected = selection?.toString() ?? "";
      const x = event.clientX;
      const y = event.clientY;
      const items: MenuItem[] =
        selected.trim() === ""
          ? [{ label: "Copy", onSelect: () => copy(text) }]
          : [
              { label: "Copy", onSelect: () => copy(selected) },
              { label: "Copy message", onSelect: () => copy(text) },
            ];
      if (send !== null) {
        // A selection in a reply goes as what it is (prose quoted, code fenced); the whole message as written.
        const selectionKind = selected.trim() === "" || send.type === "ownMessage" ? null : selectionHandoffKind(selection);
        if (selectionKind !== null) items.push({ label: "Send selection to…", onSelect: () => sendTo(selected, { type: "selection", selection: selectionKind }, x, y) });
        items.push({ label: "Send to…", onSelect: () => sendTo(text, send, x, y) });
      }
      setMenu({ x, y, items });
    },
    [copy, sendTo],
  );
  const closeMenu = useCallback(() => setMenu(null), []);
  // The launch cache's rows on show (catching up)
  // cannot be acted on until the live read confirms them: no Copy, Send to… or code send on a row.
  const confirmed = mine?.catchingUp !== true;
  const rowCopy = confirmed ? copy : ignoreCopy;
  const rowMenu = confirmed ? openMenu : ignoreMenu;
  const rowSendCode = confirmed ? sendCode : undefined;
  const rowReply = confirmed ? handleReply : undefined;
  // The reply and thinking being written, over the transcript's own timeline (the merge's), until their text lands.
  const liveVersion = useSyncExternalStore(liveRows.subscribe, liveRows.version);
  const liveText = useMemo(() => liveRows.row(host.id, row.paneID, raw), [liveVersion, host.id, row.paneID, raw]);
  const liveThinking = useMemo(() => liveRows.thinkingRow(host.id, row.paneID, raw), [liveVersion, host.id, row.paneID, raw]);
  // The turns' elements, kept until the timeline changes: the working clock's
  // tick re-renders the chat once a second, and React skips the turns (no
  // markdown parsed again on the main thread while the chat scrolls).
  // Unchanged completed turns reuse their React elements across streaming chunks
  // too, while the last turn is kept apart as the live row changes it.
  const earlierTurnCache = useRef<{
    readonly rowCopy: (text: string) => void;
    readonly rowMenu: OpenMenu;
    readonly rowSendCode: SendCode | undefined;
    readonly rowReply: ((markdown: string) => void) | undefined;
    readonly place: PicturePlace;
    readonly fold: string;
    readonly elements: Map<ChatTurn, ReactElement>;
  } | null>(null);
  const earlierTurnRows = useMemo(() => {
    const prev = earlierTurnCache.current;
    const sameDeps =
      prev !== null &&
      prev.rowCopy === rowCopy &&
      prev.rowMenu === rowMenu &&
      prev.rowSendCode === rowSendCode &&
      prev.rowReply === rowReply &&
      prev.place === picturePlace &&
      prev.fold === foldChat;
    const nextMap = new Map<ChatTurn, ReactElement>();
    const rows = timeline.turns.slice(0, -1).map((turn) => {
      const reused = sameDeps ? prev.elements.get(turn) : undefined;
      const element =
        reused ?? (
          <Turn
            key={turn.id}
            turn={turn}
            onCopy={rowCopy}
            onMenu={rowMenu}
            onSendCode={rowSendCode}
            onReply={rowReply}
            place={picturePlace}
            fold={foldChat}
          />
        );
      nextMap.set(turn, element);
      return element;
    });
    earlierTurnCache.current = { rowCopy, rowMenu, rowSendCode, rowReply, place: picturePlace, fold: foldChat, elements: nextMap };
    return rows;
  }, [timeline.turns, rowCopy, rowMenu, rowSendCode, rowReply, picturePlace, foldChat]);
  const finalTurn = timeline.turns.at(-1);
  const finalTurnRow = useMemo(
    () =>
      finalTurn === undefined ? null : (
        <Turn
          key={finalTurn.id}
          turn={finalTurn}
          onCopy={rowCopy}
          onMenu={rowMenu}
          onSendCode={rowSendCode}
          onReply={rowReply}
          live={liveText}
          liveThinking={liveThinking}
          place={picturePlace}
          fold={foldChat}
        />
      ),
    [finalTurn, liveText, liveThinking, rowCopy, rowMenu, rowSendCode, rowReply, picturePlace, foldChat],
  );
  const plainTurnRows = useMemo(() => (finalTurnRow === null ? earlierTurnRows : [...earlierTurnRows, finalTurnRow]), [earlierTurnRows, finalTurnRow]);
  // A "Not sent" bubble stands at its place in time,
  // never below anything newer; those still waiting stay at the bottom.
  const pendingPlaces = useMemo(() => placePending(pending, timeline), [pending, timeline]);
  const turnRows = useMemo(() => {
    if (pendingPlaces.placed.size === 0) return plainTurnRows;
    const notSentAt = (at: number) =>
      (pendingPlaces.placed.get(at) ?? []).map((message) => (
        <PendingBubble key={message.id} message={message} working={false} now={0} onMenu={openMenu} onShowTerminal={onShowTerminal} />
      ));
    return [...plainTurnRows.flatMap((row, index) => [...notSentAt(index), row]), ...notSentAt(plainTurnRows.length)];
  }, [plainTurnRows, pendingPlaces, openMenu, onShowTerminal]);

  // Following the newest message.
  const unavailable = state.status === "unavailable";
  const scroller = useRef<HTMLDivElement>(null);
  const column = useRef<HTMLDivElement>(null);
  const following = useRef(true);
  const [atBottom, setAtBottom] = useState(true);
  const [hasNew, setHasNew] = useState(false);
  const earlierAnchor = useRef<{ height: number; top: number; first: string | null } | null>(null);
  const firstID = timeline.turns[0] === undefined ? null : timeline.turns[0].id;
  const lastTurn = timeline.turns.at(-1);
  // The live row or live thinking coming is a new row, as a landed reply is.
  const endID = `${lastTurn?.id ?? ""}/${lastTurn?.items.at(-1)?.value.id ?? ""}/${pending.length}${liveThinking === null ? "" : "/think"}${liveText === null ? "" : "/live"}`;
  const lastEnd = useRef(endID);

  // Per-pane scroll memory (40-pane LRU) and auto-load-earlier guard.
  // The pane and the scroller whose place was restored (a scroller made anew, after the unavailable note, starts at its top).
  const restored = useRef<{ readonly key: string; readonly element: HTMLDivElement } | null>(null);
  const hasRenderedTurns = useRef(false);
  hasRenderedTurns.current = timeline.turns.length > 0;
  /** The rows last on show: how many turns, of which session. */
  const shownRows = useRef<{ readonly count: number; readonly session: string | null }>({ count: 0, session: null });
  /** What the feed was last told of following (it starts out following). */
  const toldFollowing = useRef(true);
  const autoLoadInFlight = useRef(false);
  const autoLoadTimer = useRef<ReturnType<typeof setTimeout> | null>(null);
  const earlierMeta = useRef({ earlier: timeline.earlier, confirmed });
  earlierMeta.current = { earlier: timeline.earlier, confirmed };

  const tellFollowing = useCallback(
    (value: boolean) => {
      toldFollowing.current = value;
      bridge.setChatFollowing(value, slot);
    },
    [bridge, slot],
  );
  const isPlaced = useCallback((element: HTMLDivElement | null) => element !== null && restored.current?.key === key && restored.current.element === element, [key]);
  /** Where the Chat is now stands: put back, or you went somewhere else while the remembered place waited for its row. */
  const placeTaken = useCallback(() => {
    const element = scroller.current;
    if (element === null || isPlaced(element)) return;
    restored.current = { key, element };
    if (following.current && !toldFollowing.current) tellFollowing(true);
  }, [key, isPlaced, tellFollowing]);

  const captureScrollPosition = useCallback((element: HTMLDivElement, pinned: boolean): RememberedScrollPosition => {
    if (pinned) return { atBottom: true, scrollTop: element.scrollTop };
    const at = typeof element.querySelectorAll === "function" ? rowAtTop(element) : { anchorRowId: null, offsetInRow: 0 };
    return { atBottom: false, scrollTop: element.scrollTop, ...at };
  }, []);

  const saveScrollMemory = useCallback(
    (element: HTMLDivElement | null, pinned: boolean) => {
      // Not before this pane's own remembered place was put back (rows on show that do not reach it yet).
      if (element === null || !hasRenderedTurns.current || !isPlaced(element)) return;
      chatScrollMemory.set(key, captureScrollPosition(element, pinned));
    },
    [key, captureScrollPosition, isPlaced],
  );

  useEffect(() => {
    if (timeline.earlier !== "loading") autoLoadInFlight.current = false;
  }, [timeline.earlier, firstID]);

  useEffect(
    () => () => {
      if (autoLoadTimer.current !== null) {
        clearTimeout(autoLoadTimer.current);
        autoLoadTimer.current = null;
      }
      saveScrollMemory(scroller.current, following.current);
    },
    [saveScrollMemory],
  );

  // Where the chat was scrolled when last seen (a scroll event, a pin): a scroll event that did not go up is not you leaving the end.
  const lastTop = useRef(0);
  // And how tall it was then: a scroll event after the content got shorter is a clamp, not you.
  const lastHeight = useRef(0);
  // Only your own wheel or key up, touch or scrollbar drag lets go of the newest (the T3 Code way).
  const [gate] = useState(() => new ChatFollowGate());
  const pinToBottom = useCallback(() => {
    const element = scroller.current;
    if (element === null) return;
    element.scrollTop = element.scrollHeight;
    lastTop.current = element.scrollTop;
    lastHeight.current = element.scrollHeight;
    // Our own scroll: what is left of your last gesture's window is not yours any more
    // (T3 holds its programmatic scrolls); a scrollbar drag still held stays yours.
    gate.revoke({ keepsHeldDrag: true });
  }, [gate]);

  // Rows drawn after the jump (a turn no longer skipped, a bubble folding, a font) move the end: the jump is checked
  // for a few frames and made again until the height holds. The observer below keeps the end after that. Any gesture
  // of yours up the Chat ends it at once, as do letting go, Load earlier and a reveal; a newer jump takes its place.
  const settling = useRef(0);
  /** You are on your way up, or Find is on its way to a match: the Chat's own pins wait. */
  const pinWaits = useCallback(() => findJump.pending || gate.holdsPins(performance.now()), [findJump, gate]);
  const stopSettling = useCallback(() => {
    settling.current += 1;
  }, []);
  const settleAtEnd = useCallback(() => {
    pinToBottom();
    const pinned = scroller.current;
    if (pinned === null) return;
    settling.current += 1;
    const serial = settling.current;
    let height = pinned.scrollHeight;
    let left = settleFrames;
    let steady = 0;
    const check = (): void => {
      const element = scroller.current;
      if (serial !== settling.current || element !== pinned || !following.current) return;
      if (earlierAnchor.current !== null || revealRequests.peek(host.id, row.paneID) !== null || pinWaits()) return;
      const holds = element.scrollHeight === height && element.scrollHeight - element.scrollTop - element.clientHeight <= 1;
      height = element.scrollHeight;
      steady = holds ? steady + 1 : 0;
      if (!holds) pinToBottom();
      left -= 1;
      if (left > 0 && steady < settledFrames) requestAnimationFrame(check);
    };
    requestAnimationFrame(check);
  }, [pinToBottom, pinWaits, host.id, row.paneID]);
  // Every pin the Chat makes on its own (rows landing or growing, the box's inset, its own height) comes through here;
  // only your Send and New go to the end past it. One that has to wait is made up for if you still follow afterwards.
  const owedPin = useRef<ReturnType<typeof setTimeout> | null>(null);
  const owePin = useCallback(() => {
    if (owedPin.current !== null) return;
    owedPin.current = setTimeout(() => {
      owedPin.current = null;
      if (!following.current) return;
      if (pinWaits()) owePin();
      else if (earlierAnchor.current === null && revealRequests.peek(host.id, row.paneID) === null) settleAtEnd();
    }, owedPinMs);
  }, [pinWaits, settleAtEnd, host.id, row.paneID]);
  const keepAtEnd = useCallback(
    (pin: () => void) => {
      if (!following.current) return;
      if (pinWaits()) owePin();
      else pin();
    },
    [pinWaits, owePin],
  );
  // A layout effect: its cleanup comes before the jump the same commit makes (uncovered again), never after it.
  useLayoutEffect(
    () => () => {
      stopSettling();
      findJump.cancel();
      if (owedPin.current !== null) clearTimeout(owedPin.current);
      owedPin.current = null;
    },
    [stopSettling, findJump, covered, key],
  );

  /** A gesture of yours, told to the gate; one that may scroll the Chat up ends a settle still going on. */
  const heard = useCallback(
    (navigation: ChatNavigation) => {
      const now = performance.now();
      gate.heard(navigation, now);
      if (gate.holdsPins(now)) stopSettling();
    },
    [gate, stopSettling],
  );
  // Find's jump is your own scroll: it lets go of the end as a wheel up does. Any gesture of yours ends it.
  const insetNow = useRef(bottomInset);
  insetNow.current = bottomInset;
  goToMatch.current = (range) => {
    const element = scroller.current;
    if (range === undefined || element === null) return;
    findAt.current = range;
    placeTaken();
    heard({ source: "find" });
    findJump.go(range, element, () => insetNow.current);
  };
  const onWheel = useCallback(
    (event: { deltaY: number; ctrlKey: boolean }) => {
      if (!event.ctrlKey) findJump.cancel();
      heard({ source: "wheel", deltaY: event.deltaY, ctrlKey: event.ctrlKey });
    },
    [heard, findJump],
  );
  const onTouchMove = useCallback(() => {
    findJump.cancel();
    heard({ source: "touch" });
  }, [heard, findJump]);
  const onPointerDown = useCallback(
    (event: { target: unknown; currentTarget: unknown; clientX?: number }) => {
      findJump.cancel();
      // A press on the scroller itself (not a row) and in its scrollbar's own area, not the blank gutter.
      let onScrollbar = event.target === event.currentTarget;
      let candidate = false;
      const element = event.currentTarget as HTMLElement;
      // (A press with no position, a synthetic one, goes by its target alone.)
      if (onScrollbar && typeof event.clientX === "number" && typeof element.getBoundingClientRect === "function") {
        const rect = element.getBoundingClientRect();
        const box = {
          left: rect.left,
          width: rect.right - rect.left,
          clientLeft: element.clientLeft ?? 0,
          clientWidth: element.clientWidth,
          overflows: element.scrollHeight > element.clientHeight,
        };
        onScrollbar = scrollbarHit(event.clientX, box);
        // The overlay bar's strip may be the content under it: only a candidate,
        // its release gives the glide only once it moved the Chat up.
        candidate = !classicScrollbar(box);
      }
      heard({ source: "pointerDown", onScrollbar, candidate });
    },
    [heard, findJump],
  );
  // A key on the page (after a click on a message's text) is the focused tile's; the
  // one pane view's Chat always has the keys.
  const keysActiveNow = useRef(keysActive);
  useEffect(() => {
    keysActiveNow.current = keysActive;
  }, [keysActive]);
  // The scroller's document hears your keys and the end of a scrollbar drag. Checked
  // after every commit, so a scroller that went away (the unavailable note) or was replaced is let go of
  // with its gesture: nothing you did to the old one carries over.
  const attached = useRef<{ readonly element: HTMLDivElement | null; readonly detach: () => void } | null>(null);
  useEffect(() => {
    const element = scroller.current;
    if (attached.current !== null && attached.current.element === element) return;
    attached.current?.detach();
    attached.current = null;
    gate.revoke();
    findJump.cancel();
    const page = element?.ownerDocument ?? null;
    if (element === null || page === null) {
      attached.current = { element, detach: () => undefined };
      return;
    }
    // Keys scroll the Chat with the focus in it, or on the page after a click on its text (T3 hears them app-wide).
    const onKey = (event: KeyboardEvent): void => {
      if (!scrollsKey(event.key)) return;
      const target = event.target;
      const inChat = target !== null && element.contains(target as Node);
      const onPage = target === null || target === page.body || target === page.documentElement;
      if (!inChat && !(onPage && keysActiveNow.current)) return;
      if (!editableTarget(target) && !event.isComposing) findJump.cancel();
      heard({ source: "key", key: event.key, shiftKey: event.shiftKey, editable: editableTarget(target), composing: event.isComposing });
    };
    // Pointer-up gives a track click's animation its glide; a cancelled press or the window losing focus ends it all.
    const onPointerUp = (): void => {
      // The browser tells a scroll in a later frame, so a drag can move the Chat up and be
      // released before its event comes: the press navigated if the Chat already sits above where the last scroll
      // event or pin saw it, with no clamp after a shrink (onScroll's guard).
      if (element.scrollTop < lastTop.current && element.scrollHeight >= lastHeight.current) gate.movedUp();
      heard({ source: "pointerUp" });
    };
    const onCancel = (): void => gate.revoke();
    const view = page.defaultView;
    page.addEventListener("keydown", onKey, true);
    page.addEventListener("pointerup", onPointerUp, true);
    page.addEventListener("pointercancel", onCancel, true);
    view?.addEventListener("blur", onCancel);
    attached.current = {
      element,
      detach: () => {
        page.removeEventListener("keydown", onKey, true);
        page.removeEventListener("pointerup", onPointerUp, true);
        page.removeEventListener("pointercancel", onCancel, true);
        view?.removeEventListener("blur", onCancel);
      },
    };
  });
  useEffect(
    () => () => {
      attached.current?.detach();
      attached.current = null;
      gate.revoke();
    },
    [gate],
  );

  const loadEarlier = useCallback(() => {
    const element = scroller.current;
    placeTaken();
    earlierAnchor.current = element === null ? null : { height: element.scrollHeight, top: element.scrollTop, first: firstID };
    autoLoadInFlight.current = true;
    void bridge.loadEarlierChat(slot);
  }, [bridge, firstID, slot, placeTaken]);
  const loadEarlierRef = useRef(loadEarlier);
  loadEarlierRef.current = loadEarlier;

  const scheduleAutoLoadEarlier = useCallback((element: HTMLDivElement) => {
    const meta = earlierMeta.current;
    if (
      !shouldAutoLoadEarlier({
        following: following.current,
        scrollTop: element.scrollTop,
        clientHeight: element.clientHeight,
        scrollHeight: element.scrollHeight,
        earlier: meta.earlier,
        confirmed: meta.confirmed,
        inFlight: autoLoadInFlight.current,
      })
    ) {
      return;
    }
    if (autoLoadTimer.current !== null) return;
    autoLoadTimer.current = setTimeout(() => {
      autoLoadTimer.current = null;
      const current = scroller.current;
      if (current === null) return;
      const latest = earlierMeta.current;
      if (
        shouldAutoLoadEarlier({
          following: following.current,
          scrollTop: current.scrollTop,
          clientHeight: current.clientHeight,
          scrollHeight: current.scrollHeight,
          earlier: latest.earlier,
          confirmed: latest.confirmed,
          inFlight: autoLoadInFlight.current,
        })
      ) {
        loadEarlierRef.current();
      }
    }, autoLoadEarlierDebounceMs);
  }, []);

  const onScroll = useCallback(() => {
    setCiteOverlay(null);
    const element = scroller.current;
    if (element === null) return;
    const wentUp = element.scrollTop < lastTop.current;
    const wentDown = element.scrollTop > lastTop.current;
    const shrank = element.scrollHeight < lastHeight.current;
    lastTop.current = element.scrollTop;
    lastHeight.current = element.scrollHeight;
    // A press still held that moves the Chat up (no clamp) navigates:
    // its release gives the glide. A pin or a return to the end below revokes that again.
    if (wentUp && !shrank) gate.movedUp();
    const now = performance.now();
    const own = gate.ownScroll(now);
    const gap = element.scrollHeight - element.scrollTop - element.clientHeight;
    // On Find's way the rows it passes take their true heights, shorter ones too: that is no clamp.
    const outcome = chatScrollOutcome({ following: following.current, atEnd: gap < bottomSlack, wentUp, shrank: shrank && !findJump.pending, own: own || findJump.pending });
    if (wentUp && !shrank && own) placeTaken();
    if (outcome === "stay") {
      saveScrollMemory(element, following.current);
      if (!following.current) scheduleAutoLoadEarlier(element);
      return;
    }
    if (outcome === "pin" && (findJump.pending || gate.goingUp(now))) {
      owePin();
      return;
    }
    if (outcome === "pin") {
      // A row grew under the end you follow before the browser delivered the
      // pin's scroll event (the Working line, a picture, the box's inset): you did not scroll away; stay at the end.
      // So does any move up you did not make (scroll anchoring, a clamp after a shrink).
      pinToBottom();
      setHasNew(false);
      saveScrollMemory(element, true);
      return;
    }
    const bottom = outcome === "follow";
    // Back at the end: the gesture that brought you there, or took you up inside the end band, owns nothing more.
    if (bottom && (!following.current || (wentDown && gap <= 1)) && !findJump.pending) gate.revoke({ keepsHeldDrag: true });
    if (bottom !== following.current) {
      following.current = bottom;
      setAtBottom(bottom);
      tellFollowing(bottom);
    }
    if (bottom) {
      setHasNew(false);
      if (autoLoadTimer.current !== null) {
        clearTimeout(autoLoadTimer.current);
        autoLoadTimer.current = null;
      }
    } else {
      scheduleAutoLoadEarlier(element);
    }
    saveScrollMemory(element, bottom);
  }, [tellFollowing, pinToBottom, owePin, placeTaken, findJump, gate, saveScrollMemory, scheduleAutoLoadEarlier]);

  // The bubbles that showed or changed in this render measure their folds together, before the Chat paints. While
  // this Chat's open is timed, or a send of yours, the commit's rows and bubbles are noted as drawn (speed-watches.ts:
  // a clock read around the batch that runs anyway, nothing more read or rendered). Before the effects that go to the
  // end: a bubble that folds is drawn again once they ran, and the settle and the observer keep the end then.
  useLayoutEffect(() => {
    if (covered) return;
    const opening = openTimes.waiting(key);
    if (!opening && !sendTimes.busy) {
      if (foldMeasure.hasPending) foldMeasure.flush();
      return;
    }
    const from = opening ? performance.now() : 0;
    const reads = foldMeasure.hasPending ? foldMeasure.flush() : 0;
    if (opening) openTimes.drawn(key, mine, reads, performance.now() - from);
    if (sendTimes.busy) sendTimes.drawn(key, pending, working);
  }, [covered, key, mine, timeline, pending, working]);

  // You sent from this Chat's box (a message, pictures, a / command's row): to the
  // end and following again, wherever you were, the New pill gone. Load earlier's and a reveal's place give way.
  const sends = useSyncExternalStore(chatSends.subscribe, () => chatSends.count(key));
  const seenSends = useRef(sends);
  useLayoutEffect(() => {
    if (sends === seenSends.current) return;
    seenSends.current = sends;
    earlierAnchor.current = null;
    const reveal = revealRequests.peek(host.id, row.paneID);
    if (reveal !== null) revealRequests.take(reveal.serial);
    following.current = true;
    setAtBottom(true);
    setHasNew(false);
    // Following again on your send: no earlier gesture's window or Find's jump lets go.
    gate.revoke();
    findJump.cancel();
    placeTaken();
    tellFollowing(true);
    settleAtEnd();
    // Persist the pinned state even before the first transcript renders on a cold return,
    // so the one-time restore stays at the bottom when history lands.
    chatScrollMemory.set(key, { atBottom: true, scrollTop: scroller.current?.scrollTop ?? 0 });
  }, [sends, key, host.id, row.paneID, tellFollowing, placeTaken, settleAtEnd, gate, findJump]);

  const cleared = mine?.cleared !== undefined;
  useLayoutEffect(() => {
    const element = scroller.current;
    if (element === null) return;
    const count = timeline.turns.length;
    const before = shownRows.current;
    // The rows are still being read: the cached ones are on show, or a first load's screenful is not full yet.
    const coming = !confirmed || timeline.earlier === "loading";
    // The rows you were up in went, all of them or down to the newest few, to be read again (not a cleared
    // conversation): your place waits for its row again, with the end on show, as when this Chat first opened.
    if (isPlaced(element) && !following.current && !cleared && before.count > count) {
      if (count === 0 || (coming && lacksRememberedRow(element, chatScrollMemory.get(key)))) {
        restored.current = null;
        // What you did in the rows that went is over with them.
        gate.revoke();
        findJump.cancel();
        following.current = true;
        setAtBottom(true);
        setHasNew(false);
      }
    }
    shownRows.current = { count, session: count > 0 ? paneSession : before.session };
    if (covered) return;
    // Put the remembered place back once, when this pane's rows in this scroller reach it.
    if (count > 0 && !isPlaced(element)) {
      const remembered = revealRequests.peek(host.id, row.paneID) === null ? chatScrollMemory.get(key) : null;
      // Another session's rows came in the old ones' place: the place was not in them.
      const another = before.session !== null && paneSession !== null && before.session !== paneSession;
      if (another) chatScrollMemory.delete(key);
      const saved = remembered === null || remembered.atBottom || another ? null : remembered;
      const step = saved === null ? null : placeStep(element, saved, coming);
      if (step?.kind === "wait") {
        // The end shows until the row lands, reading ends without it, or you go somewhere yourself.
        following.current = true;
        setAtBottom(true);
      } else {
        restored.current = { key, element };
        if (step !== null) {
          element.scrollTop = step.top;
          lastTop.current = element.scrollTop;
          lastHeight.current = element.scrollHeight;
          // Its old pixels can be past the rows there are now: that is the end, followed as ever.
          if (step.exact || element.scrollHeight - element.scrollTop - element.clientHeight >= bottomSlack) {
            following.current = false;
            setAtBottom(false);
            tellFollowing(false);
            lastEnd.current = endID;
            return;
          }
          following.current = true;
          setAtBottom(true);
        }
        if (following.current && !toldFollowing.current) tellFollowing(true);
      }
    }
    const anchor = earlierAnchor.current;
    if (anchor !== null && anchor.first !== firstID) {
      // Earlier messages went in above: keep what was on screen where it was.
      element.scrollTop = element.scrollHeight - anchor.height + anchor.top;
      lastTop.current = element.scrollTop;
      lastHeight.current = element.scrollHeight;
      earlierAnchor.current = null;
    } else if (following.current) {
      keepAtEnd(settleAtEnd);
    } else if (lastEnd.current !== endID) {
      setHasNew(true);
    }
    lastEnd.current = endID;
    // The live row or live thinking grows as a reply is written: at the end while following.
    // `unavailable`: the scroller is made anew after the note, also when the rows are the ones it had.
  }, [timeline, endID, firstID, settleAtEnd, keepAtEnd, liveText, liveThinking, key, host.id, row.paneID, isPlaced, tellFollowing, gate, findJump, covered, confirmed, cleared, unavailable]);

  // The box grew or shrank: the end stays where it was on screen while following (no jump).
  useLayoutEffect(() => {
    if (!covered) keepAtEnd(settleAtEnd);
  }, [bottomInset, covered, settleAtEnd, keepAtEnd]);

  // Pictures and code blocks change height after they render, and the Chat itself does (the drawer, the window): stay at
  // the bottom while following. Watched anew when the unavailable note, which has neither element, gives way to the rows.
  useEffect(() => {
    const content = column.current;
    const view = scroller.current;
    if (covered || unavailable || content === null || view === null) return;
    const observer = new ResizeObserver(() => keepAtEnd(pinToBottom));
    observer.observe(content);
    observer.observe(view);
    return () => observer.disconnect();
  }, [covered, unavailable, key, pinToBottom, keepAtEnd]);

  // A search result or an away card opening this pane at a message (a UI command: it lets go on its own).
  // This chat's own feed is told (a tile's slot), as every other follow change.
  const stopFollowing = useCallback(() => {
    findJump.cancel();
    following.current = false;
    setAtBottom(false);
    tellFollowing(false);
    placeTaken();
  }, [tellFollowing, placeTaken, findJump]);
  const reveal = useReveal({
    hostId: host.id,
    paneId: row.paneID,
    timeline,
    chatLoading: state.status === "loading" || state.status === "idle",
    unavailable,
    scroller,
    loadEarlier,
    stopFollowing,
  });

  // Non-mutating CSS Custom Highlight refresh whenever Find is open or rendered chat content changes.
  useEffect(() => {
    const target = column.current;
    if (!findOpen || target === null || findQuery.trim() === "") {
      if (findRangesRef.current.length > 0) {
        clearCssHighlights();
        findRangesRef.current = [];
      }
      setFindCount(0);
      setFindIndex(-1);
      findAsked.current = "";
      findAt.current = null;
      // Closed on the way to a match: it still gets there. An emptied query has none.
      if (findOpen) findJump.cancel();
      return;
    }
    // Another query: the jump to the last one's match is over, and Find goes to its own. The same one with the rows
    // drawn again: Find stays at its match, also when earlier ones came in above it.
    const asked = findAsked.current !== findQuery;
    findAsked.current = findQuery;
    if (asked) findJump.cancel();
    const ranges = collectDomMatchRanges(target, findQuery);
    const kept = asked ? -1 : matchIndexOf(ranges, findAt.current);
    findRangesRef.current = ranges;
    setFindCount(ranges.length);
    if (ranges.length === 0) {
      clearCssHighlights();
      setFindIndex(-1);
      findAt.current = null;
      findJump.cancel();
    } else {
      setFindIndex((current) => {
        const inRange = current >= 0 && current < ranges.length;
        const next = kept >= 0 ? kept : inRange ? current : 0;
        const range = ranges[next]!;
        paintCssHighlights(ranges, next);
        if (asked || !inRange) goToMatch.current(range);
        else {
          findAt.current = range;
          findJump.retarget(range);
        }
        return next;
      });
    }
    return () => {
      clearCssHighlights();
      findRangesRef.current = [];
    };
  }, [findOpen, findQuery, timeline, liveText, liveThinking, endID, pending, findJump]);

  // Your sent messages and the quiet line, shown whether or not the transcript can be read.
  const sent = (
    <>
      {dropped > 0 ? <div className="chat-quiet">{droppedText(dropped)}</div> : null}
      {commands.map((command) => {
        const answerCall = commandAnswerCall(command);
        const stillOpen = command.answer?.kind === "view" && command.answer.stillOpen;
        const showTerminal = commandShowsTerminal(command, row.kind);
        return (
          <div key={command.id} className="cmd-entry">
            <div className="cmd-row" title={command.state === "sent" ? "Sent as a command" : "Sending…"}>
              <span className="cmd">{command.text}</span>
              <span className="st">{command.state === "sent" ? "Command sent" : "Sending…"}</span>
              {stillOpen ? <span className="cmd-note">{agyViewStillOpenText}</span> : null}
              {showTerminal ? (
                <button type="button" className="pst-take" title="Shows this pane's terminal" onClick={onShowTerminal}>
                  Show the terminal
                </button>
              ) : null}
            </div>
            {answerCall === null ? null : <ToolRow call={answerCall} chat={foldChat} />}
          </div>
        );
      })}
      {confirmedPicks.map((line) => (
        <div key={line} className="chat-quiet pick-line">
          {line}
        </div>
      ))}
      {(state.status === "unavailable" ? pending : pendingPlaces.waiting).map((message) => (
        <PendingBubble
          key={message.id}
          message={message}
          working={working}
          now={now}
          onMenu={openMenu}
          onShowTerminal={onShowTerminal}
          {...(takeBackShown ? { onTakeBack: takeBackBubble } : {})}
        />
      ))}
    </>
  );

  // The needs-you card at the end of Chat, whatever the transcript shows.
  // With the running tool calls Chat shows (words for a question whose header is off screen).
  // Codex's hook review on the pane's screen: with no transcript, Chat's
  // line says it (the card would say it again); with one, the card does.
  const startScreen = startScreenOf(host, row.paneID);
  const card =
    startScreen !== null && state.status === "unavailable" ? null : (
      <NeedsCard host={host} row={row} onShowTerminal={onShowTerminal} keysActive={keysActive} covered={covered} pending={state.status === "unavailable" ? [] : pendingCalls} />
    );

  if (state.status === "unavailable") {
    const reason =
      unread !== null ? (
        <div className="chat-unread">{unread}</div>
      ) : startScreen !== null ? (
        <>
          <div className="chat-start" data-start-screen={startScreen.kind}>
            {startScreenTexts[startScreen.kind]}
          </div>
          <button className="btn sm" onClick={onShowTerminal}>
            Show the terminal
          </button>
        </>
      ) : integrationLook !== null ? (
        <ChatIntegration host={host} row={row} look={integrationLook} onShowTerminal={onShowTerminal} />
      ) : (
        <>
          <ChatUnavailableLine line={chatUnavailableLine(state, row.kind)} />
          {noSession ? <IntegrationUnread host={host} kind={row.kind} /> : null}
          <button className="btn sm" onClick={onShowTerminal}>
            Show the terminal
          </button>
        </>
      );
    const explanation = (
      <>
        {earlyLine}
        {reason}
      </>
    );
    if (pending.length === 0 && !showsUnavailableCommands(row.kind, commands.length) && dropped === 0 && (card === null || !needsCardShown(row, needsCards.forPane(host.id, row.paneID)))) {
      return (
        <div className="chat" onDragOver={dragOverFiles} onDrop={(event) => dropFiles(key, event)}>
          <div className="chat-empty">{explanation}</div>
          <PictureViewer />
        </div>
      );
    }
    // The explanation on top, your sent messages under it.
    return (
      <div className="chat" onDragOver={dragOverFiles} onDrop={(event) => dropFiles(key, event)}>
        <div className="chat-scroll">
          <div className="chat-col">
            <div className="chat-empty in">{explanation}</div>
            {sent}
            {card}
            <div className="chat-inset" style={{ height: bottomInset }} />
          </div>
        </div>
        {menu === null ? null : <ContextMenu x={menu.x} y={menu.y} items={menu.items} onClose={closeMenu} />}
        <PictureViewer />
      </div>
    );
  }

  const loading = state.status === "loading" || state.status === "idle";
  return (
    <div className="chat" ref={chatRoot} onDragOver={dragOverFiles} onDrop={(event) => dropFiles(key, event)}>
      <FindBar
        open={findOpen}
        query={findQuery}
        matchCount={findCount}
        currentIndex={findIndex}
        inputRef={findInputRef}
        onQuery={setFindQuery}
        onNext={() => stepFind(1)}
        onPrev={() => stepFind(-1)}
        onClose={closeFind}
      />
      {citeOverlay === null ? null : (
        <button
          type="button"
          className="qol-cite-btn"
          style={{ top: citeOverlay.top, left: citeOverlay.left }}
          data-cite-selection=""
          onMouseDown={(event) => {
            // Keep selection intact until click completes.
            event.preventDefault();
          }}
          onClick={() => {
            const cited = formatCitedSelection(citeOverlay.text);
            setCiteOverlay(null);
            window.getSelection?.()?.removeAllRanges?.();
            insertIntoComposer(cited);
          }}
        >
          Cite selection
        </button>
      )}
      <div className="chat-scroll" data-following={atBottom ? "" : undefined} ref={scroller} onScroll={onScroll} onWheel={onWheel} onTouchMove={onTouchMove} onPointerDown={onPointerDown}>
        <div className={mine?.catchingUp === true ? "chat-col catching" : "chat-col"} ref={column}>
          {/* An early kind's empty Chat (reading, or no messages yet): its one plain line, first. */}
          {timeline.turns.length === 0 ? earlyLine : null}
          {/* No Load earlier on the cached rows (the live read's own screenful reads back). */}
          {confirmed ? <Earlier timeline={timeline} onLoad={loadEarlier} /> : null}
          {/* The chat as it was last time, until the first read lands. */}
          {mine?.catchingUp === true ? <div className="chat-quiet">Catching up…</div> : null}
          {loading && timeline.turns.length === 0 ? <div className="chat-note">Reading the transcript…</div> : null}
          {/* The conversation cleared from the box (`/clear`) while its session is still named: one quiet line in its place. */}
          {mine?.cleared !== undefined ? <div className="chat-note chat-cleared">{clearedText}</div> : null}
          {!loading && mine?.cleared === undefined && timeline.turns.length === 0 && pending.length === 0 && liveText === null && liveThinking === null ? <div className="chat-note">No messages yet.</div> : null}
          <ReviewInDrawer.Provider value={onReviewCommand}>{turnRows}</ReviewInDrawer.Provider>
          {timeline.turns.length === 0 && liveThinking !== null ? (
            <ThinkingRow thinking={{ id: "live-thinking", text: liveThinking, time: null, streaming: true }} onCopy={copy} onSendCode={sendCode} linkHost={host.id} />
          ) : null}
          {timeline.turns.length === 0 && liveText !== null ? <LiveRow text={liveText} onCopy={copy} onSendCode={sendCode} linkHost={host.id} /> : null}
          {sent}
          {working ? (
            <div className="working">
              <span className="spin" />
              <span className="working-t">{stoppingRow ? stoppingText : workingLine(since, now / 1_000, runningSubagents(timeline))}</span>
              {/* The key hint while Stop is possible (its box's Esc or the Stop square). */}
              {canStop ? <span className="working-k">Esc to stop</span> : null}
            </div>
          ) : null}
          {card}
          <div className="chat-inset" style={{ height: bottomInset }} />
        </div>
      </div>
      {/* New lines below, or newer ones the feed holds back at the 2,000-item cap while you read earlier ones. */}
      {(!atBottom && hasNew) || timeline.newerWaiting ? (
        <button
          className="chat-new"
          style={{ bottom: bottomInset + 12 }}
          onClick={() => {
            following.current = true;
            setAtBottom(true);
            setHasNew(false);
            // Following again on New: no earlier gesture's window or Find's jump lets go.
            gate.revoke();
            findJump.cancel();
            placeTaken();
            tellFollowing(true);
            settleAtEnd();
            saveScrollMemory(scroller.current, true);
          }}
        >
          <ArrowDownIcon />
          New
        </button>
      ) : null}
      {reveal.note === null ? null : <div className="chat-reveal-note">{reveal.note}</div>}
      {menu === null ? null : <ContextMenu x={menu.x} y={menu.y} items={menu.items} onClose={closeMenu} />}
      <PictureViewer />
    </div>
  );
}, sameChatViewProps);
