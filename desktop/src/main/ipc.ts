// The main process's side of the IPC contract (src/shared/ipc-contract.ts):
// every channel checks that the sender is this app's own page and that its
// arguments have the right shape before anything runs.

import { ipcMain, type IpcMainEvent, type IpcMainInvokeEvent, type WebContents } from "electron";

import { isMachineBackendPreference, type MachineDoctorReport } from "../shared/backends/types";
import { isSafeExternalUrl } from "../shared/external-url";
import { isFeedbackKind, type FeedbackKind } from "../shared/feedback";
import { isSafeAbsolutePath, isUploadFileName, isUploadFolderName, maxUploadBytes, safeUploadExtension } from "../shared/attachments";
import {
  IPC,
  type AddHostRequest,
  type AfterStopFallback,
  type FanoutMergeRequest,
  type DiscoverySource,
  type DiscoveryResult,
  type AppInfo,
  type ChangesDiffRequest,
  type ClipboardFiles,
  type CommandAnswerEvent,
  type EditHostRequest,
  type EscScreenEvent,
  type RestartNoteEvent,
  type HostSettings,
  type HostView,
  type LinkContext,
  type LinkSource,
  type PortForwardView,
  type PushWatcherBridge,
  type StopRunGuard,
  type TerminalOpenRequest,
  type UploadedAttachment,
} from "../shared/ipc-contract";
import { FileIndex } from "./file-index";
import { listeningPorts } from "./remote-ports";
import { effectiveCWD } from "./herdr/wire";
import type { ChangesService } from "./changes/service";
import type { ChatService } from "./chat/service";
import type { ChatImageBlob } from "../shared/chat/model";
import type { GhosttyActions } from "./ghostty";
import { agentKind, agentSession, isSendBinding, notAtPromptText, runsAgent, type SendBinding } from "../shared/send-binding";
import { isPaneBinding } from "../shared/pane-binding";
import { agyPickDraftText, atPrompt, cleanupBinding, clearPaneSend, cursorKeys, cursorPickReadLines, dismissAgyViewIfOpen, grokTypedLine, inPaneTurn, mismatch, pickCursorBound, pickGrokBound, sameRun, SendChecks, sendBound, sendWithReceipt, takeBackTurn, type AgyEscBudget, type SendBox, type SendSite, type TypedCommand } from "./herdr/send";
import { openCodeSettleMs, pickOpenCodeBound } from "./herdr/opencode-pick";
import { pickModeBound } from "./herdr/mode-pick";
import { isModeAgent, isOfferedMode } from "../shared/approval-modes";
import { cursorModelLineOf, cursorTypedRead, grokModelLabel, grokTypedRead, grokWindows, isCursorPick, isGrokPick, parseCursorFooter, readCursorScreen, readGrokScreen, type GrokFiles, type TypedScreenRead } from "../shared/agent-settings";
import type { ModelPickOutcome, SendCheck, SendReceipt } from "../shared/ipc-contract";
import { unprovedLimit, unprovedNoRoomText, type UnprovedSend } from "../shared/drafts";
import type { PaneReadGate } from "../shared/chat/live-reader";
import { paneReadKey } from "./chat/live-reads";
import { restartAgent } from "./herdr/restart";
import { stopAgent } from "./herdr/stop";
import {
  afterAgyStopOnce,
  afterStopOnce,
  afterStopTurns,
  boundBoxSite,
  boxChecks,
  composerWrites,
  realWait,
  steadyNow,
  screenQueued,
  screenWorking,
  sentTexts,
  SentTexts,
  boxReadLines,
  pulledRows,
  takeBackQueuedOnce,
  type AfterStop,
  type ClaudeBoxSite,
  type LeftoverRun,
  type QueuedTakeBack,
  type TakeBackTurn,
} from "./herdr/claude-box";
import type { HerdrHostBackend } from "./herdr/backend";
import { isRestartBinding } from "../shared/agent-restart";
import { episodeOf, isStopBinding, stopTexts } from "../shared/agent-stop";
import { claudeBoxTexts, imagePaths, maxUnsettledTexts, takeBackTexts } from "../shared/claude-screen";
import { grokTypesLine, isSlashCommand } from "../shared/slash-command";
import { transcriptQueueRecord, type QueueRecord } from "../shared/claude-queue-record";
import { makeSessionRef, sessionRefFromAgentSession } from "../shared/chat/locator";
import { lookForKept, type KeptLookQuery } from "../shared/kept-look";
import { isCodexAsyncOpenRequest } from "../shared/prompt/codex-async";
import { isAnswerRequest } from "../shared/prompt/view";
import { promptReadLines } from "../shared/prompt/matcher";
import { isScreenCardPane, isScreenPressRequest, isScreenVisit } from "../shared/prompt/screen-keys";
import type { PromptService } from "./prompt/prompts";
import type { ScreenCardService } from "./prompt/screen-card";
import { freshStartCommandsOf, saveStartCommandOf, startCommandsOf, type StartCommandsSource } from "./start-commands";
import { runAgentUpdate } from "./herdr/agent-update";
import { isAgentUpdateRequest, isUpdateCommandKind } from "../shared/agent-update";
import { folderPickTexts } from "./folder-pick";
import { isBrowseDirectory, maxBrowsePathBytes, type FolderListing } from "../shared/folder-browse";
import { AgentStartFailed, agentPollMs, firstAgentTimeoutMs, liveClock, newAgent, type NewAgentClock, type NewAgentHerdr, type NewAgentRequest, type NewAgentResult } from "./herdr/new-agent";
import { isStartId, newAgentProgressTexts, type NewAgentProgress } from "../shared/new-agent";
import { keepLater, quietly, speedKind, speedRecordFrom, StepTimer, type CommandAnswerWord, type IntegrationWord, type SpeedRecord, type StartOutcome, type StartStepName } from "../shared/speed-record";
import { newWorkspace } from "./herdr/new-workspace";
import { openDrawerShell, type DrawerShellRequest } from "./herdr/drawer-shell";
import { machineLink } from "./herdr/machine-link";
import { isNewWorkspaceRequest } from "../shared/new-workspace";
import { absentStartCommands, isEditableStartKind, maximumSaveRequestLength, updateCommandKey } from "../shared/start-commands";
import type { HostRegistry } from "./hosts";
import type { AgyCompactOverrides } from "./agy-compact-override";
import type { LayoutService } from "./layouts";
import { isPaneAction, isWorkspaceRename, newAgentInSplit, runPaneAction, runWorkspaceRename } from "./pane-actions";
import { APP_ORIGIN } from "./protocol";
import type { TerminalSessions } from "./terminals";
import type { PaneInputs } from "./pane-inputs";
import { loadSettingsPreferences, settingsPreferencesStorageKey, type UploadsDeleteResult, type UploadsInventory } from "../shared/settings";
import {
  doesMergeCheckMatchSelection, isValidGitCommitSha, isValidLocalBranchName, MAX_FANOUT_LANES,
  MIN_FANOUT_LANES, normalizePosixPath, sanitizeLaneBranchSuffix, validateFanoutBrief,
  type FanoutBrief, type FanoutMergeConflictCheck, type FanoutRun,
} from "../shared/fanout";
import { checkLocalMergePlan, createFanoutWorktrees, executeLocalMergeBack, inspectFanoutLanes, preflightFanoutRepo, readFanoutLanePatch } from "./fanout-service";
import type { UpdateView } from "../shared/updates";
import type { IntegrationService } from "./integrations";
import { AttachTimes, PictureWatch } from "./picture-timing";
import type { StartScreenService } from "./start-screens";
import { startScreenRefusal, startScreenTexts } from "../shared/prompt/start-screen";
import { isIntegrationBinding, isShownTarget } from "../shared/integrations";
import { builtInCatalog, catalogAgentOf, catalogRefreshable, effortPattern, isCatalogAgent, isModelId, type CatalogModel } from "../shared/model-catalog";
import { agyRowSaid, cursorFamilyOf, grokRowOfScreenName, grokSwitchedNames, isModelPick, modelPickCommand, sameCursorFamily, startFlags, type StartFlag } from "../shared/model-choices";
import { agyBoxDraft, agyBoxEmpty, agyCompactTypedRead, agyTypedRead, agyViewOpenText, readAgyStatusRow, readAgyView, type AgyCommandAnswer, type AgyStatusRow } from "../shared/agy-input";
import type { CatalogService } from "./catalog-service";
import type { ModelCatalogs } from "./model-catalogs";
import { menuSendBegan } from "./chat/slash-sends";
import { isClearLine } from "../shared/chat/cleared";
import { isSharedArrangement, isSharedIntent, isSharedPlace, type SidebarSharedService } from "./sidebar-shared";
import { defaultUsageDeckPrefs, isUsageDeckPrefsPatch, isUsageSnapshotRequest, validateUsageFeedUrl } from "../shared/usage-quota";
import type { UsageService } from "./usage-service";
import type { QrPairingBridge, PairingSelection } from "../shared/ipc-contract";
import { pairingMachineLimit } from "../shared/qr-pairing";
import type { MoshInstallService } from "./mosh-install";

export interface IpcDependencies {
  readonly info: AppInfo;
  /** The needs-you card's questions and answers; absent in older tests. */
  readonly prompts?: Pick<PromptService, "list" | "answer"> & Partial<Pick<PromptService, "sendRead" | "pickRead" | "openCodexQuestions">>;
  /** The card for a question no reader knows: its reads and clicks; absent in older tests. */
  readonly screenCards?: Pick<ScreenCardService, "read" | "press" | "drop" | "setCovered">;
  /**
   * Where a picture message past its Return is kept until the transcript settles it (drafts.json, DraftStore
   * reserveUnproved, keepUnproved and unprovedOutcome); absent in older tests: not kept.
   */
  readonly unproved?: {
    /**
     * Room for its copy, taken before any key (absent: none taken). Null: no room, so the Send is refused before any
     * key with unprovedNoRoomText, the text kept in the composer.
     */
    reserve?(entry: Omit<UnprovedSend, "id" | "outcome" | "sentAt" | "history">): string | null;
    /** The Send ended without its Return: the room goes back. */
    release?(reservation: string): void;
    /** Its id; null when it could not be kept (no room). */
    keep(entry: Omit<UnprovedSend, "id" | "outcome" | "sentAt" | "history">, reservation?: string | null): string | null;
    outcome(id: string, outcome: SendCheck): void;
    /** Unproved message `id` as kept (null: not kept); absent in older tests: no look finds anything. */
    find?(id: string): UnprovedSend | null;
  };
  /** New agent's clock (a test's; absent: the live one). */
  readonly newAgentClock?: NewAgentClock;
  /**
   * Where each New agent's and picture message's timings go (main.ts: logged once and the last 20 kept for Report a
   * Problem; speed-record.ts); absent in older tests.
   */
  readonly speed?: { record(record: SpeedRecord): void };
  /** The picture message timer's clock (a test's; absent: the process's monotonic clock). */
  readonly speedNow?: () => number;
  /** Herdr's integrations per machine; absent in older tests. */
  readonly integrations?: Pick<IntegrationService, "install" | "refresh"> &
    Partial<Pick<IntegrationService, "startToken" | "agentStarted" | "beforeStart" | "retry" | "autoInstall" | "setAutoInstall" | "updateAll">>;
  /** The panes showing an agent's start screen (a send to one is refused); absent in older tests. */
  readonly startScreens?: Pick<StartScreenService, "shows"> & Partial<Pick<StartScreenService, "sendGuard" | "showing">>;
  /** `current` and `eventsLive` are optional (a hosts object without them checks a send on a fresh snapshot). */
  readonly hosts: Omit<HostRegistry, "current" | "eventsLive"> & Partial<Pick<HostRegistry, "current" | "eventsLive">>;
  readonly terminals: TerminalSessions;
  readonly chat: ChatService;
  readonly changes: ChangesService;
  readonly layouts: LayoutService;
  readonly ghostty: Pick<GhosttyActions, "availability" | "open">;
  copyText(text: string): void;
  /** One attachment to the machine (src/main/uploads/service.ts). */
  uploadAttachment(hostId: string, data: Uint8Array, extension: string, uploadId?: string): Promise<UploadedAttachment>;
  /** Stops the upload with that id (absent in older tests: nothing to stop). */
  cancelUpload?(uploadId: string): void;
  /** Takes one upload back from the machine (absent in older tests: refused). */
  discardAttachment?(hostId: string, path: string): Promise<void>;
  /** The files copied in the Finder (src/main/uploads/clipboard-files.ts). */
  clipboardFiles(): Promise<ClipboardFiles>;
  discoverMachines?(source: DiscoverySource): Promise<DiscoveryResult>;
  addHost(request: AddHostRequest): HostView[];
  updateHost(request: EditHostRequest): HostView[];
  removeHost(hostId: string): HostView[];
  hostSettings(hostId: string): HostSettings | null;
  retryHost(hostId: string): Promise<HostView[]>;
  /** Trust and connect, for the fingerprint the page showed. */
  trustHostKey(hostId: string, questionId: string, fingerprint: string): Promise<HostView[]>;
  /** Cancel: nothing stored. */
  cancelHostKey(hostId: string, questionId: string): Promise<HostView[]>;
  pickKeyFile(owner: WebContents): Promise<string | null>;
  /** Read-only Machine Doctor probe for a saved machine (absent in older tests). */
  checkHostDoctor?(hostId: string): Promise<MachineDoctorReport>;
  /** This Mac's folder window for `owner`'s window, starting at `typed` (absent in older tests: refused). */
  pickFolder?(owner: WebContents, typed: string): Promise<string | null>;
  commandDone(id: string): void;
  /** Takes the saved secrets out of an error text before it crosses to the page. */
  redact?(text: string): string;
  /** The machines' model lists (absent in older tests: the built-in view, and New agent takes no model). */
  readonly catalog?: Pick<CatalogService, "state" | "setAutoRefresh" | "refreshNow">;
  readonly modelCatalogs?: Pick<ModelCatalogs, "view" | "settled"> & Partial<Pick<ModelCatalogs, "afterReading" | "readAgain">>;
  /** Each machine's Antigravity CLI shell compaction override (absent in older tests: null). */
  readonly agyOverrides?: Pick<AgyCompactOverrides, "view">;
  /** The pause between a pick's reads after its keys (absent: 250 ms; the tests wait for nothing). */
  readonly pickSettleMs?: number;
  /** A Cursor pick's reads share the panes' read gate; its last screen's footer goes to the shown Chats. */
  readonly cursorReads?: {
    readonly gate: PaneReadGate;
    noteScreen(hostId: string, paneId: string, screen: string): void;
    /** A Permissions pick's end: its last screen, then the next read goes even unchanged. */
    notePick(hostId: string, paneId: string, screen: string | null): void;
    /** A Cursor `/model <id>` was typed: its footer is read again shortly (absent in older tests). */
    lookAgain?(hostId: string, paneId: string): void;
  };
  /** Each pane's Terminal input, counted (TerminalSessions bumps it). */
  readonly paneInputs?: PaneInputs;
  /** Settings' count of a machine's uploads (absent in older tests: refused). */
  uploadsCount?(hostId: string, fresh: boolean): Promise<UploadsInventory>;
  /** Settings' Delete now on a machine's uploads (absent in older tests: refused). */
  deleteUploadsNow?(hostId: string): Promise<UploadsDeleteResult>;
  /** Settings' Check for Updates… (absent in older tests: refused); the outcome in words. */
  checkForUpdates?(): Promise<string>;
  /** About's Open-source licenses: opens the shipped notices file (null), or why not (absent: refused). */
  openLicenses?(): Promise<string | null>;
  /**
   * An http or https address, checked here first, opened in the default browser (absent in older tests: ignored),
   * with the machine whose screen showed it (link-router.ts: another machine's localhost goes through a forward).
   */
  openLink?(url: string, context: LinkContext): void;
  /** The toast's Stop on a port forward: true when there was one (absent in older tests: false). */
  stopPortForward?(hostId: string, remotePort: number): boolean;
  /** The live port forwards (absent in older tests: none). */
  listPortForwards?(): PortForwardView[];
  /** About's Report a problem or Send feedback: main builds the new issue's address and opens it (absent: ignored). */
  openFeedback?(kind: FeedbackKind): void;
  /** Settings' Copy speed timings: every kept record's line to the clipboard; how many (absent in older tests: 0). */
  copySpeedTimings?(): number;
  /** The app's own updates (absent in older tests: refused). */
  readonly updates?: UpdateIpc;
  /** The shared sidebar file's writes (absent in a demo or capture run, and in older tests: "off"). */
  readonly sharedSidebar?: Pick<SidebarSharedService, "write">;
  /** Multi-Host Subscription Usage & Quota Deck (absent in older tests). */
  readonly usage?: Pick<UsageService, "snapshot" | "feedUrl" | "setFeedUrl"> & Partial<Pick<UsageService, "prefs" | "setPrefs">>;
  /** Sets the native Electron window title dynamically (absent in older tests). */
  setWindowTitle?(owner: WebContents, title: string): void;
  /** Reloads the sender's Electron window (absent in older tests). */
  reloadWindow?(owner: WebContents): void;
  /** Read-only Mosh status and explicit Homebrew installer for This Mac (absent in older tests). */
  readonly mosh?: Pick<MoshInstallService, "detectMoshStatus" | "installMoshViaHomebrew">;
  readonly qrPairing?: QrPairingBridge;
  /** True when the sender window is visible and allowed to start Instant QR pairing. */
  isQrPairingVisible?(owner: WebContents): boolean;
  readonly pushWatcher?: PushWatcherBridge;
}

/** What the page may ask of the updater (src/main/updates.ts UpdateController). */
export interface UpdateIpc {
  view(): UpdateView;
  download(): Promise<boolean>;
  /** Asks first (a dialog over the window); Restart quits into the update. */
  requestInstall(): Promise<"installing" | "cancelled" | "not-ready">;
  setAutomatic(on: boolean): UpdateView;
}

/** Bounds on what the page may send. */
const maxInputBytes = 1_048_576;
/** Raw terminal bytes (a legacy X10 mouse report is 6) come only this small. */
export const maxRawInputBytes = 64;

/** Terminal input: text up to 1 MB, or a Uint8Array of 1 to 64 raw bytes. */
function isTerminalInput(data: unknown): data is string | Uint8Array {
  if (typeof data === "string") return Buffer.byteLength(data) <= maxInputBytes;
  return data instanceof Uint8Array && data.byteLength >= 1 && data.byteLength <= maxRawInputBytes;
}
const maxTextBytes = 100_000;

/** Absent, or the page's unsettled bubble texts for the pane: strings, each within maxTextBytes, at most maxUnsettledTexts. */
function isUnsettled(value: unknown): value is readonly string[] | undefined {
  return (
    value === undefined ||
    (Array.isArray(value) && value.length <= maxUnsettledTexts && value.every((text) => typeof text === "string" && Buffer.byteLength(text) <= maxTextBytes))
  );
}

/** Absent, null, a text string within maxTextBytes, or `{ text, id }` with bounded text and non-empty id. */
function isAfterStopFallback(value: unknown): value is AfterStopFallback | null | undefined {
  if (value === undefined || value === null) return true;
  if (typeof value === "string") return Buffer.byteLength(value) <= maxTextBytes;
  if (typeof value !== "object" || Array.isArray(value)) return false;
  const candidate = value as { readonly text?: unknown; readonly id?: unknown };
  return (
    typeof candidate.text === "string" &&
    Buffer.byteLength(candidate.text) <= maxTextBytes &&
    typeof candidate.id === "string" &&
    candidate.id.trim() !== "" &&
    candidate.id.length <= maxIdLength
  );
}
const maxIdLength = 256;
const maxPathBytes = 4_096;
const maxCopyBytes = 4 * 1_048_576;
/** A password or passphrase: at most 4096 bytes of UTF-8. */
const maxSecretBytes = 4_096;

export function isTrustedUrl(url: string): boolean {
  return url === APP_ORIGIN || url.startsWith(`${APP_ORIGIN}/`);
}

function trusted(event: IpcMainInvokeEvent | IpcMainEvent): boolean {
  return isTrustedUrl(event.senderFrame?.url ?? "");
}

/** At most this many parts in an inline picture's reference (kept base64 and ranges). */
const maxBlobParts = 4_096;

/** An inline picture's reference as a message carries it (ChatImageBlob), within bounds. */
function isChatImageBlob(value: unknown): value is ChatImageBlob {
  if (typeof value !== "object" || value === null) return false;
  const blob = value as { path?: unknown; ino?: unknown; parts?: unknown };
  if (typeof blob.path !== "string" || blob.path === "" || blob.path.includes("\0") || Buffer.byteLength(blob.path) > maxPathBytes) return false;
  if (blob.ino !== null && !(typeof blob.ino === "number" && Number.isSafeInteger(blob.ino) && blob.ino >= 0)) return false;
  if (!Array.isArray(blob.parts) || blob.parts.length === 0 || blob.parts.length > maxBlobParts) return false;
  let ranges = 0;
  for (const part of blob.parts as unknown[]) {
    if (typeof part === "string") {
      if (part.length > maxUploadBytes * 2) return false;
      continue;
    }
    if (!Array.isArray(part) || part.length !== 2) return false;
    const [offset, length] = part as unknown[];
    if (typeof offset !== "number" || !Number.isSafeInteger(offset) || offset < 0) return false;
    if (typeof length !== "number" || !Number.isSafeInteger(length) || length <= 0) return false;
    ranges += 1;
  }
  return ranges > 0;
}

/** The same window: the same WebContents (Electron hands the same object for one window), or the same id. */
function sameWindow(a: unknown, b: unknown): boolean {
  if (a === b) return true;
  const one = (a as { id?: unknown } | null)?.id;
  const two = (b as { id?: unknown } | null)?.id;
  return typeof one === "number" && one === two;
}

function isId(value: unknown): value is string {
  return typeof value === "string" && value.length > 0 && value.length <= maxIdLength;
}

function isPushWatcherToken(value: unknown): value is string {
  return typeof value === "string" && value.length > 0 && value.length <= 128 && !value.includes("\0");
}

/** A TCP port, 1 to 65535. */
function isPort(value: unknown): value is number {
  return typeof value === "number" && Number.isInteger(value) && value >= 1 && value <= 65_535;
}

const linkSources: readonly LinkSource[] = ["chat", "terminal", "osc8"];

/** A link's context as the page sent it, kept only where each part is the right shape (else left out). */
export function linkContext(value: unknown): LinkContext {
  if (typeof value !== "object" || value === null) return {};
  const record = value as Record<string, unknown>;
  const hostId = record["hostId"];
  const source = record["source"];
  return {
    ...(isId(hostId) ? { hostId } : {}),
    ...(typeof source === "string" && (linkSources as readonly string[]).includes(source) ? { source: source as LinkSource } : {}),
  };
}

/** A SHA-256 host-key fingerprint as OpenSSH prints it ("SHA256:" and 43 base64 characters). */
function isOpenSSHFingerprint(value: unknown): value is string {
  return typeof value === "string" && /^SHA256:[A-Za-z0-9+/]{43}$/.test(value);
}

/** A host-key question's id as the main process makes it (crypto.randomUUID). */
function isQuestionId(value: unknown): value is string {
  return typeof value === "string" && /^[0-9a-f]{8}-[0-9a-f]{4}-4[0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/.test(value);
}

/** A chat slot: a tile's (its pane's key), short. */
function isSlot(value: unknown): value is string {
  return typeof value === "string" && value.length > 0 && value.length <= maxIdLength * 2 + 1;
}

function isDimension(value: unknown): value is number {
  return typeof value === "number" && Number.isInteger(value) && value >= 1 && value <= 2000;
}

export function isAddHostRequest(value: unknown): value is AddHostRequest {
  if (typeof value !== "object" || value === null) return false;
  const v = value as Record<string, unknown>;
  return (
    typeof v["name"] === "string" &&
    typeof v["host"] === "string" &&
    typeof v["port"] === "number" &&
    typeof v["username"] === "string" &&
    (v["auth"] === "password" || v["auth"] === "key") &&
    (v["proxyJump"] === undefined || (typeof v["proxyJump"] === "string" && v["proxyJump"].length <= 2048)) &&
    (v["useSshAgent"] === undefined || typeof v["useSshAgent"] === "boolean") &&
    typeof v["keyPath"] === "string" &&
    typeof v["herdrSession"] === "string" &&
    (v["backendPreference"] === undefined || isMachineBackendPreference(v["backendPreference"])) &&
    (v["secret"] === null || (typeof v["secret"] === "string" && Buffer.byteLength(v["secret"]) <= maxSecretBytes)) &&
    [v["name"], v["host"], v["username"], v["keyPath"], v["herdrSession"]].every((s) => (s as string).length <= 4096)
  );
}

export function isEditHostRequest(value: unknown): value is EditHostRequest {
  return isAddHostRequest(value) && isId((value as unknown as Record<string, unknown>)["id"]);
}

export function isTerminalOpenRequest(value: unknown): value is TerminalOpenRequest {
  if (typeof value !== "object" || value === null) return false;
  const v = value as Record<string, unknown>;
  return isId(v["hostId"]) && isId(v["paneId"]) && isDimension(v["cols"]) && isDimension(v["rows"]);
}

/** Takes the saved secrets out of every rejection a handler gives the page (set by registerIpc). */
let redactError: (text: string) => string = (text) => text;

function redacted(error: unknown): Error {
  const text = error instanceof Error ? error.message : String(error);
  return new Error(redactError(text));
}

/**
 * A folder New agent may start in: any path text on
 * one line with no control, line-separator or invisible formatting character
 * (a NUL, a newline, an escape, a direction override). It goes to Herdr as
 * structured cwd data, never through a shell.
 */
export function isNewAgentFolder(folder: unknown): folder is string | null {
  if (folder === null) return true;
  return typeof folder === "string" && Buffer.byteLength(folder) <= maxPathBytes && !/[\p{Cc}\p{Cf}\p{Zl}\p{Zp}]/u.test(folder);
}

export function isNewAgentRequest(value: unknown): value is NewAgentRequest {
  if (typeof value !== "object" || value === null) return false;
  const v = value as Record<string, unknown>;
  return (
    isId(v["workspaceId"]) &&
    isNewAgentFolder(v["folder"]) &&
    typeof v["kind"] === "string" &&
    /^[a-z][a-z0-9_-]{0,31}$/.test(v["kind"]) &&
    (v["where"] === undefined || isNewAgentWhere(v["where"])) &&
    // A model and an effort of plain characters only (the machine's list is checked after).
    (v["model"] === undefined || v["model"] === null || (typeof v["model"] === "string" && /^[A-Za-z0-9~][A-Za-z0-9~._:@+/[\]-]{0,255}$/.test(v["model"]))) &&
    (v["effort"] === undefined || v["effort"] === null || (typeof v["effort"] === "string" && effortPattern.test(v["effort"])))
  );
}

/** A model pick's binding: at the prompt only, never the Compact's while-working permission. */
export function pickBinding(binding: SendBinding): SendBinding {
  const { queuesWhileWorking: _ignored, ...rest } = binding;
  return { ...rest, atPromptOnly: true };
}

/** Reads of Grok's screen after a model pick's Return, at most (a pause between). */
export const grokConfirmReads = 8;

/**
 * Grok's screen after a model pick's Return, read until its footer (the box's border, "Grok 4.7
 * Fast (low)") or a "Switched to …" line new since the box was read empty names the model picked (at most
 * grokConfirmReads). The names on screen and the list's labels can differ ("Grok 4.7 Fast", "Grok 4.7 Build Fast"):
 * a name stands for the row grokRowOfScreenName finds. Confirmed: the border names the picked row; or a new
 * "Switched to" line does while the border names no row of the list (not yet redrawn, or a name no row matches);
 * or a new "Switched to" line names no row while the border names none either (the pick the app made stands). A
 * border naming another row of the list is never a confirmation.
 */
export async function grokAfterPick(
  models: readonly CatalogModel[],
  picked: string,
  switchedBefore: readonly { readonly name: string; readonly effort: string }[],
  read: () => Promise<string>,
  wait: () => Promise<void>,
): Promise<ModelPickOutcome> {
  let last: ModelPickOutcome = { type: "grok", confirmed: false, shown: null, said: null, effort: null };
  for (let attempt = 0; attempt < grokConfirmReads; attempt += 1) {
    if (attempt > 0) await wait();
    let screen: string;
    try {
      screen = await read();
    } catch {
      continue;
    }
    const grok = readGrokScreen(screen);
    const shown = grok?.borderModel ?? null;
    const border = shown === null ? null : grokRowOfScreenName(models, shown);
    const switched = grokSwitchedNames(screen);
    const fresh = switched.length > switchedBefore.length || (switched.length > 0 && switched.at(-1)!.name !== switchedBefore.at(-1)?.name) ? switched.at(-1)! : null;
    const said = fresh === null ? null : grokRowOfScreenName(models, fresh.name);
    const confirmed = border === picked || (border === null && fresh !== null && (said === picked || said === null));
    const effort = border === picked ? (grok?.borderEffort ?? fresh?.effort ?? null) : (fresh?.effort ?? grok?.borderEffort ?? null);
    last = { type: "grok", confirmed, shown, said: fresh?.name ?? null, effort };
    if (confirmed) return last;
  }
  return last;
}

/** Reads of Antigravity CLI's screen after a model pick's Return, at most (a pause between; Grok's bound). */
export const agyConfirmReads = grokConfirmReads;

/**
 * After `/clear` from Chat's box to a Claude Code pane while the sidebar's events are live: when the machine's snapshot
 * is asked again, in ms after the Send returned (Claude Code names its new conversation within about two seconds, with
 * no event). Each look waits for the one before it.
 */
export const claudeClearLookMs = [1_000, 2_000, 4_000] as const;

/**
 * Antigravity CLI's screen after a model pick's Return (`/model <id>`), read until its last row names the picked
 * row (agy 1.5.14 redraws it: "auto · Gemini 3.8 Flash · low"; model-choices.ts agyRowSaid), at most agyConfirmReads
 * reads.
 * Not named by then: not confirmed (nothing is typed again, nothing cleared); `row` is what the last row said last.
 */
export async function agyAfterPick(
  models: readonly CatalogModel[],
  picked: string,
  read: () => Promise<string>,
  pause: () => Promise<void>,
): Promise<ModelPickOutcome> {
  let row: AgyStatusRow | null = null;
  for (let attempt = 0; attempt < agyConfirmReads; attempt += 1) {
    if (attempt > 0) await pause();
    let screen: string;
    try {
      screen = await read();
    } catch {
      continue;
    }
    row = readAgyStatusRow(screen) ?? row;
    if (row !== null && agyRowSaid(models, row.model, row.level) === picked) return { type: "agy", confirmed: true, row };
  }
  return { type: "agy", confirmed: false, row };
}

/** A New agent progress without its id (main adds the page's). */
type NewAgentProgressBody = NewAgentProgress extends infer P ? (P extends NewAgentProgress ? Omit<P, "startId"> : never) : never;

/**
 * New agent's Model and Effort as the agent's start flags, each checked against the machine's list
 * for the agent (read first when none is held) and its strict pattern; a choice outside them refuses the start.
 */
export async function newAgentFlags(
  catalogs: Pick<ModelCatalogs, "settled"> | undefined,
  hostId: string,
  request: NewAgentRequest,
): Promise<readonly StartFlag[]> {
  const model = request.model ?? null;
  const effort = request.effort ?? null;
  if (model === null && effort === null) return [];
  const agent = catalogAgentOf(request.kind);
  if (agent === null || catalogs === undefined) throw new Error("This agent takes no model or effort from New agent.");
  const view = await catalogs.settled(hostId, agent);
  const checked = startFlags(agent, { model, effort }, view.models);
  if (!checked.ok) throw new Error(`${checked.reason} Nothing was made.`);
  // No read behind a picked start: Antigravity CLI's list is kept 7 days (an id the machine no longer lists is refused
  // by the CLI in the new pane, and its picker's Refresh reads the list again).
  return checked.flags;
}

/** A drawer shell's request: the workspace and a folder New agent would take (null: not known). */
export function isDrawerShellRequest(value: unknown): value is DrawerShellRequest {
  if (typeof value !== "object" || value === null) return false;
  const v = value as Record<string, unknown>;
  return Object.keys(v).every((key) => key === "workspaceId" || key === "folder") && isId(v["workspaceId"]) && isNewAgentFolder(v["folder"]);
}

/** New agent's Where: a new tab, or a split right or down of a pane, bound to that pane as the window showed it. */
function isNewAgentWhere(value: unknown): boolean {
  if (typeof value !== "object" || value === null) return false;
  const v = value as Record<string, unknown>;
  if (v["type"] === "tab") return true;
  return (
    v["type"] === "split" &&
    (v["direction"] === "right" || v["direction"] === "down") &&
    isId(v["targetPaneId"]) &&
    isPaneBinding(v["binding"]) &&
    v["binding"].paneId === v["targetPaneId"]
  );
}

/** A file's path (at most 4 KB, no NUL) or a full commit hash. */
export function isChangesDiffRequest(value: unknown): value is ChangesDiffRequest {
  if (typeof value !== "object" || value === null) return false;
  const v = value as Record<string, unknown>;
  if (v["kind"] === "file") {
    const path = v["path"];
    return typeof path === "string" && path.length > 0 && !path.includes("\0") && Buffer.byteLength(path) <= maxPathBytes;
  }
  if (v["kind"] === "commit") {
    const hash = v["hash"];
    return typeof hash === "string" && (hash.length === 40 || hash.length === 64) && /^[0-9a-f]+$/.test(hash);
  }
  return false;
}

/** A word to the page that asked, while its request still runs (a page gone hears nothing). */
function tellPage(event: IpcMainInvokeEvent, channel: string, value: unknown): void {
  try {
    const sender = event.sender as Partial<WebContents> | undefined;
    if (sender?.isDestroyed?.() === true) return;
    sender?.send?.(channel, value);
  } catch {
    // The page went: nothing to tell.
  }
}

export function handle(channel: string, listener: (event: IpcMainInvokeEvent, ...args: unknown[]) => unknown): void {
  ipcMain.handle(channel, (event, ...args) => {
    if (!trusted(event)) throw new Error("untrusted sender");
    let result: unknown;
    try {
      result = listener(event, ...args);
    } catch (error) {
      throw redacted(error);
    }
    return result instanceof Promise
      ? result.catch((error: unknown) => {
          throw redacted(error);
        })
      : result;
  });
}

/** `…/.adari-attachments-<32 hex>/attachment-<uuid>.<ext>`: the uploader's own name and its folder's. */
function isUploadPathShape(path: string): boolean {
  const parts = path.split("/");
  return parts.length >= 3 && isUploadFileName(parts.at(-1)!) && isUploadFolderName(parts.at(-2)!);
}

export function on(channel: string, listener: (event: IpcMainEvent, ...args: unknown[]) => void): void {
  ipcMain.on(channel, (event, ...args) => {
    if (!trusted(event)) return;
    listener(event, ...args);
  });
}

function fanoutFields(value: unknown, fields: string[]): value is Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value) &&
    Object.keys(value).every(key => fields.includes(key));
}

function fanoutText(value: unknown, limit = maxIdLength): value is string {
  return typeof value === "string" && value.trim() !== "" && Buffer.byteLength(value) <= limit && !value.includes("\0");
}

function fanoutPath(value: unknown): value is string {
  return fanoutText(value, maxPathBytes) && isNewAgentFolder(value) && isSafeAbsolutePath(value) &&
    value !== "/" && !value.includes("\\") && value === value.trim() && normalizePosixPath(value) === value;
}

function isFanoutBrief(value: unknown): value is FanoutBrief {
  if (!fanoutFields(value, ["title", "prompt", "hostId", "hostLabel", "repoPath", "repoName", "baseBranch", "worktreeFolderPattern", "branchPrefix", "lanes"]) ||
      !fanoutText(value.title) || !fanoutText(value.prompt, maxTextBytes) || !fanoutText(value.hostId) ||
      (value.hostLabel !== undefined && !fanoutText(value.hostLabel)) ||
      !fanoutPath(value.repoPath) || !fanoutText(value.repoName) || value.repoName !== value.repoPath.split("/").at(-1) ||
      !fanoutText(value.baseBranch) || !isValidLocalBranchName(value.baseBranch) ||
      !fanoutText(value.worktreeFolderPattern) || !fanoutText(value.branchPrefix) ||
      !Array.isArray(value.lanes) || value.lanes.length < MIN_FANOUT_LANES || value.lanes.length > MAX_FANOUT_LANES) return false;
  const ids = new Set<string>();
  for (const [i, lane] of value.lanes.entries()) {
    if (!fanoutFields(lane, ["id", "index", "roleName", "branchSuffix", "instruction", "agentKind", "modelLabel", "reportOnly"]) ||
        !fanoutText(lane.id) || ids.has(lane.id) || lane.index !== i || !fanoutText(lane.roleName) ||
        !fanoutText(lane.branchSuffix) || sanitizeLaneBranchSuffix(lane.branchSuffix, i + 1) !== lane.branchSuffix ||
        !fanoutText(lane.instruction, maxTextBytes) || Buffer.byteLength(value.prompt + lane.roleName + lane.instruction) > maxTextBytes - 256 ||
        !fanoutText(lane.agentKind) || !/^[a-z][a-z0-9_-]{0,31}$/.test(lane.agentKind) || lane.agentKind === "shell" ||
        (lane.modelLabel !== undefined && !fanoutText(lane.modelLabel)) || typeof lane.reportOnly !== "boolean") return false;
    ids.add(lane.id);
  }
  return true;
}

function isFanoutSelection(value: Record<string, unknown>, run: FanoutRun): value is Record<string, unknown> & FanoutMergeRequest {
  if (!Number.isSafeInteger(value.selectionGeneration) || Number(value.selectionGeneration) < 0 ||
      !fanoutText(value.baseSha) || !isValidGitCommitSha(value.baseSha) || value.baseSha !== run.baseSha ||
      !Array.isArray(value.targets) || !value.targets.length || value.targets.length > run.lanes.length) return false;
  const ids = new Set<string>();
  for (const target of value.targets) {
    if (!fanoutFields(target, ["laneId", "branch", "worktreePath", "headSha"]) ||
        !fanoutText(target.laneId) || ids.has(target.laneId) || !fanoutPath(target.worktreePath) ||
        !fanoutText(target.branch) || !isValidLocalBranchName(target.branch) ||
        !fanoutText(target.headSha) || !isValidGitCommitSha(target.headSha)) return false;
    const lane = run.lanes.find(l => l.id === target.laneId);
    if (!lane || lane.reportOnly || lane.dirty || run.mergedBranches.includes(lane.branch) ||
        lane.branch !== target.branch || lane.worktreePath !== target.worktreePath || lane.headSha !== target.headSha) return false;
    ids.add(target.laneId);
  }
  return true;
}

interface LocalFanout {
  run: FanoutRun;
  check?: FanoutMergeConflictCheck;
  busy?: boolean;
}

function registerFanout(deps: IpcDependencies): void {
  // Only this window's own created lanes and the last successful scratch check
  // can authorize a merge. No page-provided run, check or executor options.
  const windows = new WeakMap<WebContents, Map<string, LocalFanout>>();
  const gate = async (event: IpcMainInvokeEvent, hostId: unknown) => {
    if (!fanoutText(hostId)) throw new Error("Invalid fan-out host.");
    // Settings v2 lives in origin storage. Read the fixed key in an isolated
    // world, independent of any flag or script supplied by the page.
    const raw: unknown = await event.sender.executeJavaScriptInIsolatedWorld(1001, [
      { code: `localStorage.getItem(${JSON.stringify(settingsPreferencesStorageKey)})` },
    ]);
    const prefs = loadSettingsPreferences({ getItem: () => typeof raw === "string" ? raw : null });
    if (!prefs.worktreeFanoutEnabled) throw new Error("Worktree fan-out is disabled in Settings.");
    const host = deps.hosts.list().find(h => h.id === hostId);
    if (host?.kind !== "local" || host.state !== "connected") throw new Error("Worktree fan-out requires This Mac.");
    return prefs;
  };
  handle(IPC.fanoutPreflight, async (event, req, ...rest) => {
    if (rest.length || !fanoutFields(req, ["hostId", "repoPath"]) || !fanoutText(req.hostId) || !fanoutPath(req.repoPath)) throw new Error("Invalid fan-out repository.");
    await gate(event, req.hostId);
    return preflightFanoutRepo(req.repoPath, undefined, { hostId: req.hostId });
  });
  handle(IPC.fanoutCreate, async (event, brief, ...rest) => {
    if (rest.length || !isFanoutBrief(brief)) throw new Error("Invalid fan-out brief. Check the folder, branches and lane instructions.");
    const [problem] = validateFanoutBrief(brief);
    if (problem) throw new Error(problem);
    const prefs = await gate(event, brief.hostId);
    if (prefs.worktreeFolderPattern !== brief.worktreeFolderPattern || prefs.worktreeBranchPrefix !== brief.branchPrefix) {
      throw new Error("Worktree settings changed. Reopen the brief.");
    }
    const run = await createFanoutWorktrees(brief, { cleanupAfterMerge: prefs.worktreeCleanupAfterMerge });
    const runs = windows.get(event.sender) ?? new Map<string, LocalFanout>();
    runs.set(run.id, { run });
    windows.set(event.sender, runs);
    return run;
  });

  for (const channel of [IPC.fanoutInspect, IPC.fanoutCheckMerge, IPC.fanoutMergeBack]) {
    const fields = ["hostId", "runId"];
    if (channel === IPC.fanoutInspect) fields.push("patchLaneId", "dismiss");
    else fields.push("selectionGeneration", "baseSha", "targets");
    if (channel === IPC.fanoutMergeBack) fields.push("cleanupAfterMerge");
    handle(channel, async (event, req, ...rest) => {
      if (rest.length || !fanoutFields(req, fields) || !fanoutText(req.runId)) throw new Error("Invalid fan-out request.");
      if (channel === IPC.fanoutInspect && "patchLaneId" in req && "dismiss" in req) throw new Error("Invalid fan-out request.");
      if (channel === IPC.fanoutInspect && "dismiss" in req && req.dismiss !== true) throw new Error("Invalid fan-out request.");
      await gate(event, req.hostId);
      const runs = windows.get(event.sender);
      const entry = runs?.get(req.runId);
      if (!entry || entry.run.brief.hostId !== req.hostId) throw new Error("Unknown fan-out run.");
      if (entry.busy) throw new Error("A fan-out operation is still running.");
      const { run, check } = entry;
      const { repoPath, baseBranch } = run.brief;
      if (channel === IPC.fanoutInspect && req.dismiss === true) {
        runs?.delete(run.id);
        return run;
      }
      if (channel === IPC.fanoutInspect && "patchLaneId" in req) {
        const lane = run.lanes.find(l => l.id === req.patchLaneId);
        if (!lane || lane.reportOnly || !run.baseSha || !lane.headSha || run.mergedBranches.includes(lane.branch)) throw new Error("Invalid patch lane.");
        if (lane.dirty) throw new Error("Commit the lane changes before copying a patch.");
        const patch = await readFanoutLanePatch(repoPath, run.baseSha, lane.headSha);
        if (Buffer.byteLength(patch) > maxCopyBytes) throw new Error("This patch is too large for the clipboard.");
        return { ...run, patch };
      }
      entry.busy = true;
      entry.check = undefined;
      try {
        if (channel === IPC.fanoutInspect) {
          // A previous partial merge may have removed its worktrees.
          entry.run = await inspectFanoutLanes({ ...run, lanes: run.lanes.filter(l => !run.mergedBranches.includes(l.branch)) });
          return entry.run;
        }
        if (!isFanoutSelection(req, run)) throw new Error("Invalid or stale fan-out selection.");
        const binding = { runId: req.runId, selectionGeneration: req.selectionGeneration };
        const expected = { ...binding, repoPath, baseBranch, baseSha: req.baseSha, lanes: req.targets, requireWorktreePath: true };
        if (
          channel === IPC.fanoutMergeBack &&
          (typeof req.cleanupAfterMerge !== "boolean" || !check || !doesMergeCheckMatchSelection(check, expected))
        ) {
          throw new Error("Check this merge order again before merging.");
        }
        const selectedLanes = req.targets.map(t => run.lanes.find(l => l.id === t.laneId)!);
        const fresh = await inspectFanoutLanes({ ...run, lanes: selectedLanes });
        const freshById = new Map(fresh.lanes.map(l => [l.id, l]));
        entry.run = {
          ...run,
          baseSha: fresh.baseSha,
          lanes: run.lanes.map(l => freshById.get(l.id) ?? l),
        };
        if (fresh.baseSha !== req.baseSha) {
          throw new Error("Base branch moved since last inspection. Reopen Merge back to refresh the lanes.");
        }
        for (const target of req.targets) {
          const freshLane = freshById.get(target.laneId);
          if (!freshLane || freshLane.reportOnly || freshLane.branch !== target.branch || freshLane.worktreePath !== target.worktreePath) {
            throw new Error("Selected lane is no longer available. Reopen Merge back to refresh the lanes.");
          }
          if (freshLane.dirty) {
            throw new Error(`Uncommitted changes in ${freshLane.roleName}. Commit or discard them, then re-check and retry.`);
          }
          if (freshLane.headSha !== target.headSha) {
            throw new Error(`Branch tip changed for ${freshLane.roleName}. Reopen Merge back to refresh the lanes.`);
          }
        }
        if (channel === IPC.fanoutCheckMerge) {
          const result = await checkLocalMergePlan(repoPath, baseBranch, req.targets, {
            ...binding,
            requireCleanLaneWorktrees: true,
          });
          if (result.ok) {
            if (!doesMergeCheckMatchSelection(result, expected)) throw new Error("Branch tips changed. Reopen Merge back to refresh the lanes.");
            entry.check = result;
          }
          return result;
        }
        const result = await executeLocalMergeBack(repoPath, baseBranch, req.targets, req.cleanupAfterMerge as boolean, {
          ...binding,
          verifiedCheck: check,
          requireCleanLaneWorktrees: true,
        });
        if (result.ok) {
          const mergedBranches = [...entry.run.mergedBranches, ...result.mergedBranches];
          entry.run = { ...entry.run, mergedBranches };
          if (entry.run.lanes.every(l => l.reportOnly || mergedBranches.includes(l.branch))) runs?.delete(run.id);
        }
        return result;
      } finally {
        entry.busy = false;
      }
    });
  }
}

export function registerIpc(deps: IpcDependencies): void {
  const redact = deps.redact;
  redactError = redact === undefined ? (text) => text : (text) => redact(text);
  registerFanout(deps);
  handle(IPC.appInfo, () => deps.info);
  handle(IPC.hostsList, () => deps.hosts.list());
  handle(IPC.hostsDiscover, (_event, source) => {
    if (source !== "ssh" && source !== "tailscale") throw new Error("bad request");
    return deps.discoverMachines?.(source) ?? { available: false, reason: "Discovery unavailable." };
  });
  handle(IPC.hostsAdd, (_event, request) => {
    if (!isAddHostRequest(request)) throw new Error("bad request");
    return deps.addHost(request);
  });
  handle(IPC.hostsUpdate, (_event, request) => {
    if (!isEditHostRequest(request)) throw new Error("bad request");
    const backend = deps.hosts.backend(request.id);
    if (backend !== null) clearPaneSend(backend);
    return deps.updateHost(request);
  });
  handle(IPC.hostsRemove, (_event, hostId) => {
    if (!isId(hostId)) throw new Error("bad request");
    const backend = deps.hosts.backend(hostId);
    if (backend !== null) clearPaneSend(backend);
    return deps.removeHost(hostId);
  });
  handle(IPC.hostsSettings, (_event, hostId) => {
    if (!isId(hostId)) throw new Error("bad request");
    return deps.hostSettings(hostId);
  });
  handle(IPC.hostsRetry, (_event, hostId) => {
    if (!isId(hostId)) throw new Error("bad request");
    return deps.retryHost(hostId);
  });
  handle(IPC.hostsDoctor, async (_event, hostId) => {
    if (!isId(hostId)) throw new Error("bad request");
    if (deps.checkHostDoctor !== undefined) return deps.checkHostDoctor(hostId);
    const backend = typeof deps.hosts.backend === "function" ? deps.hosts.backend(hostId) : null;
    if (backend === null || backend.checkDoctor === undefined) {
      throw new Error("Machine Doctor is not available for this host.");
    }
    return backend.checkDoctor();
  });
  // The answer to a machine's new host key, naming the question it answers. Only a
  // fingerprint in OpenSSH's form crosses; the main process pins only the key it asked about, and only
  // while that question is the one open and this is its fingerprint.
  handle(IPC.hostsTrustKey, (_event, hostId, questionId, fingerprint) => {
    if (!isId(hostId) || !isQuestionId(questionId) || !isOpenSSHFingerprint(fingerprint)) throw new Error("bad request");
    return deps.trustHostKey(hostId, questionId, fingerprint);
  });
  handle(IPC.hostsCancelKey, (_event, hostId, questionId) => {
    if (!isId(hostId) || !isQuestionId(questionId)) throw new Error("bad request");
    return deps.cancelHostKey(hostId, questionId);
  });
  handle(IPC.hostsPickKey, (event) => deps.pickKeyFile(event.sender));
  handle(IPC.terminalOpen, (event, request) => {
    if (!isTerminalOpenRequest(request)) throw new Error("bad request");
    return deps.terminals.open(event.sender, request);
  });
  // The checks that follow a Send's Return (a picture message to Claude), until the page asks for each.
  const sendChecks = new SendChecks();
  let nextCommandAnswerId = 0;
  // The uploads' times until a picture message names them (picture-timing.ts).
  const attachTimes = new AttachTimes();
  // Each New agent under way with a start id: the window that asked for it and what marks its pane as put on screen
  // by that window (IPC newAgentShown, for that pane only).
  const newAgentShown = new Map<string, { readonly sender: unknown; readonly mark: (paneId: string) => void }>();
  // Bound to the pane as the user saw it, checked on a fresh snapshot right before writing (send.ts sendBound).
  const sendBox = (hostId: string, paneId: string, backend: HerdrHostBackend, watch?: PictureWatch, unsettled?: readonly string[]): { box?: SendBox } => {
    const plain = boxSite(hostId, paneId, backend);
    if (plain === null) return {};
    // A picture message's reads and Return timed (picture-timing.ts), nothing else about them changed.
    const site = watch === undefined ? plain : watch.site(plain);
    return {
      box: {
        site,
        // Only messages sent to the run in the pane now are ours, each kept with its run.
        own: (run) => sentTexts.recent(backend, paneId, run),
        sent: (sent, run, shell) => sentTexts.record(backend, paneId, sent, run, shell === true),
        // Each cleanup key goes only while this machine's entry holds this writer and no box mark came.
        machine: () => deps.hosts.backend(hostId) === backend,
        marks: () => boxChecks.marks(backend, paneId),
        // The box is read only after a Stop, an Esc or a failed send on the pane, and only while the relay is
        // up and the machine's sidebar events are live; otherwise before every Claude send.
        due: () => deps.hosts.eventsLive?.(hostId) !== true || boxChecks.isDue(backend, paneId),
        checked: () => boxChecks.checked(backend, paneId),
        failed: () => boxChecks.mark(backend, paneId),
        // What a take-back left in Claude's row; a read that shows it empty resolves it.
        pulled: () => pulledRows.get(backend, paneId),
        resolved: () => pulledRows.set(backend, paneId, null),
        // An Esc's leftover belongs to the run it came from (the pane's terminal, session and Terminal input).
        pulledRun: () => leftoverRunOf(hostId, paneId),
        // Claude Code's own record for the session the Send is bound to: the proof a picture message went.
        record: (session) => (watch === undefined ? queueRecordOf(hostId, paneId, backend, session) : watch.record(queueRecordOf(hostId, paneId, backend, session))),
        // Our message the check saw still in Claude's box after its corrective Return.
        stuck: (run) => sentTexts.stuck(backend, paneId, run),
        markStuck: (sent) => sentTexts.markStuck(backend, paneId, sent),
        unstuck: (sent) => sentTexts.unstuck(backend, paneId, sent),
        // The page's bubbles the transcript has not settled: only their texts may show as Claude Code's placeholder.
        ...(unsettled === undefined ? {} : { unsettled }),
      },
    };
  };
  // The pane's run as an Esc's leftover is bound to it: its terminal, its agent's session, its Terminal input count.
  const leftoverRunOf = (hostId: string, paneId: string): LeftoverRun | null => {
    const pane = deps.hosts.pane(hostId, paneId);
    if (pane === null) return null;
    return { terminalID: pane.terminalID, session: agentSession(deps.hosts.agent?.(hostId, paneId) ?? null), generation: deps.paneInputs?.generation(hostId, paneId) ?? null };
  };
  // Claude Code's box in a pane, read through the pane-read gate (one read of a pane at a time).
  const boxSite = (hostId: string, paneId: string, backend: HerdrHostBackend): ClaudeBoxSite | null => {
    const calls = backend.promptIO?.();
    if (calls === undefined) return null;
    const gate = deps.cursorReads?.gate;
    const key = paneReadKey(hostId, paneId);
    const read = (): Promise<string> => calls.paneRead(paneId, boxReadLines);
    const styled = calls.paneReadStyled?.bind(calls);
    const readStyled = styled === undefined ? undefined : (): Promise<string> => styled(paneId, boxReadLines);
    return {
      read: () => (gate === undefined ? read() : gate.reading(key, read)),
      ...(readStyled === undefined ? {} : { readStyled: () => (gate === undefined ? readStyled() : gate.reading(key, readStyled)) }),
      keys: (keys) => backend.agentKeys(paneId, keys),
      wait: realWait,
    };
  };
  // Closes an open Antigravity CLI view with one Esc before a typed pick or Compact, or returns its refusal note.
  const dismissAgyView = async (
    hostId: string,
    paneId: string,
    backend: HerdrHostBackend,
    binding: SendBinding,
    screen: string,
    read: () => Promise<string>,
    inputsBefore: number | undefined,
    budget: AgyEscBudget,
  ): Promise<{ readonly ok: true; readonly screen: string } | { readonly ok: false; readonly refusal: string }> => {
    if (readAgyView(screen) === null) return { ok: true, screen };
    const pause = deps.pickSettleMs === undefined ? undefined : (): Promise<void> => new Promise((resolve) => setTimeout(resolve, deps.pickSettleMs));
    const dismissed = await dismissAgyViewIfOpen(
      screen,
      () => read().catch(() => null),
      async () => {
        composerWrites.wrote(backend, paneId);
        await backend.agentKeys(paneId, [cursorKeys.escape]);
      },
      () => {
        const checkSite = {
          writer: backend,
          fresh: async () => true,
          pane: () => deps.hosts.pane(hostId, paneId),
          agent: () => deps.hosts.agent(hostId, paneId),
          run: () => deps.hosts.run(hostId, paneId),
        };
        if (!sameRun(binding, checkSite) || mismatch(binding, checkSite.pane(), checkSite.agent()) !== null) return agyViewOpenText;
        if (inputsBefore !== undefined && deps.paneInputs?.generation(hostId, paneId) !== inputsBefore) return agyViewOpenText;
        if (!atPrompt(checkSite.pane(), checkSite.agent())) return notAtPromptText;
        return null;
      },
      pause,
      budget,
    );
    return dismissed.closed ? { ok: true, screen: dismissed.screen! } : { ok: false, refusal: dismissed.refused ?? agyViewOpenText };
  };
  // `/clear` from the box accepted by a Claude Code pane while the sidebar's events are live: Claude Code names its new
  // conversation within about two seconds and Herdr sends no event for it (its status stays idle), so the next snapshot
  // would be the backstop's (hosts.ts sidebarBackstopMs) and Chat would keep the conversation from before until then.
  // The machine's snapshot is asked again by the existing refresh about 1, 2 and 4 s after the Send returned
  // (`claudeClearLookMs`), ending at the first snapshot in which the pane names another conversation than `session`, or
  // in which the pane or its Claude Code is gone, or once the events are down (their own refresh then runs). The Send's
  // answer never waits for it; a refresh that fails is let go, as the one after any Send is.
  const followClaudeClear = (hostId: string, paneId: string, session: string | null): void => {
    const done = (): boolean => {
      if (deps.hosts.eventsLive?.(hostId) !== true) return true;
      const agent = deps.hosts.agent(hostId, paneId);
      if (deps.hosts.pane(hostId, paneId) === null || agent === null || agent.agent?.toLowerCase() !== "claude") return true;
      const named = agentSession(agent);
      return named !== null && named !== session;
    };
    const look = (step: number): void => {
      const at = claudeClearLookMs[step];
      if (at === undefined) return;
      setTimeout(
        () => {
          if (done()) return;
          void deps.hosts
            .refresh(hostId)
            .catch(() => undefined)
            .then(() => {
              if (!done()) look(step + 1);
            });
        },
        at - (claudeClearLookMs[step - 1] ?? 0),
      );
    };
    look(0);
  };
  // A Send's write, bound to the pane as the user saw it (free text, and a model pick's command main made).
  // `checks`: told once the keys and the Return of a message whose check follows went, then its outcome
  // (send.ts SendSite.typed and checked).
  const sendPaneBound = async (
    hostId: string,
    paneId: string,
    text: string,
    binding: SendBinding,
    command?: TypedCommand,
    checks?: Pick<SendSite, "typed" | "checked" | "stopped">,
    watch?: PictureWatch,
    unsettled?: readonly string[],
    agyCommand?: Pick<SendSite, "commandAnswer" | "commandRead" | "agyPause" | "agyNoteScreen" | "agyEscBudget" | "agyCleared">,
  ): Promise<void> => {
    const backend = deps.hosts.backend(hostId);
    if (backend === null) throw new Error("That machine is no longer listed.");
    // Codex's hook review on the pane's screen: its Return would pick a choice; nothing goes.
    // Only an early refusal; the Send reads the screen again in its own turn.
    // The note names the screen the watch read (Codex's hook review's among them).
    if (deps.startScreens?.shows(hostId, paneId) === true) {
      const shown = deps.startScreens.showing?.(hostId, paneId) ?? null;
      throw new Error(shown === null ? startScreenTexts.notSent : startScreenRefusal(shown));
    }
    const startScreens = deps.startScreens;
    const prompts = deps.prompts;
    // The menu above the box asks nothing new on this machine while the Send is out (it never holds the Send).
    const sendEnded = menuSendBegan(hostId);
    try {
      await sendBound(
        {
          writer: backend,
          // The latest snapshot while the events keep it current and it is under 10 s old; a fresh one otherwise
          // (relay off, events not acknowledged), before the write and the Return.
          fresh: () => {
            const check = (): Promise<boolean> => (deps.hosts.current === undefined ? deps.hosts.fresh(hostId) : deps.hosts.current(hostId));
            return watch === undefined ? check() : watch.read(check);
          },
          pane: () => deps.hosts.pane(hostId, paneId),
          agent: () => deps.hosts.agent(hostId, paneId),
          run: () => deps.hosts.run(hostId, paneId),
          // Terminal input since a cleanup's binding calls off its keys.
          ...(deps.paneInputs === undefined ? {} : { inputGeneration: () => deps.paneInputs!.generation(hostId, paneId) }),
          ...(startScreens?.sendGuard === undefined ? {} : { startScreen: () => startScreens.sendGuard!(hostId, paneId) }),
          // An idle or done Antigravity pane's screen, read in this Send's turn through the shared gate (its question
          // read whole becomes the card).
          ...(prompts?.sendRead === undefined ? {} : { agyScreen: () => prompts.sendRead!(hostId, paneId) }),
          // A held pick's Claude Code or Codex pane, read right before its text (no question, its box empty).
          ...(prompts?.pickRead === undefined ? {} : { pickScreen: (kind: string) => prompts.pickRead!(hostId, paneId, kind) }),
          ...(deps.pickSettleMs === undefined ? {} : { agyPause: () => new Promise<void>((resolve) => setTimeout(resolve, deps.pickSettleMs)) }),
          ...agyCommand,
          ...checks,
          ...sendBox(hostId, paneId, backend, watch, unsettled),
        },
        paneId,
        text,
        binding,
        command,
      );
    } finally {
      sendEnded();
    }
    // A `/model …` line sent to Cursor (one the user typed in the box; no pick makes one)
    // may change its footer with no turn: its footer is read again shortly.
    if (/^\/model [A-Za-z0-9][A-Za-z0-9._-]{0,127}$/.test(text) && deps.hosts.agent(hostId, paneId)?.agent?.toLowerCase() === "cursor") {
      deps.cursorReads?.lookAgain?.(hostId, paneId);
    }
    // With the sidebar's events live, the pane's change brings its own snapshot.
    if (deps.hosts.eventsLive?.(hostId) !== true) void deps.hosts.refresh(hostId);
    // Save `/clear` from the box to Claude Code, which brings none (followClaudeClear).
    else if (command === undefined && binding.isAgent && binding.kind?.toLowerCase() === "claude" && binding.atPromptOnly !== true && isClearLine(text)) {
      followClaudeClear(hostId, paneId, binding.session);
    }
  };
  // A Send answers the page once its keys and Return went: at once for a send with no check after it, and for a
  // picture message to Claude right after Herdr took it, with the id of the check that still runs in the pane's turn
  // (so the composer empties at the Return). A failure before then rejects with its note, as before. A check never
  // fails the Send: an error in it reads as unknown.
  handle(IPC.paneSend, async (event, hostId, paneId, text, binding, unsettled): Promise<SendReceipt> => {
    if (
      !isId(hostId) ||
      !isId(paneId) ||
      typeof text !== "string" ||
      Buffer.byteLength(text) > maxTextBytes ||
      !isSendBinding(binding) ||
      !isUnsettled(unsettled)
    ) {
      throw new Error("bad request");
    }
    // A picture message past its Return is kept in drafts.json (written before this answer, so before the page retires
    // its draft) until the transcript settles it; main's check's outcome goes with it. Its room is taken before any
    // key: with none, the Send is refused here, nothing written, the text kept in the composer.
    const entry = { hostId, paneId, text, terminalID: binding.terminalID, session: binding.session };
    const kept: { id: string | null; reservation: string | null } = { id: null, reservation: null };
    // A picture message to Claude Code is timed step by step (picture-timing.ts).
    const pictures = binding.isAgent && binding.kind === "claude" ? imagePaths(text) : [];
    const speed = deps.speed;
    const watch = pictures.length === 0 || speed === undefined ? undefined : new PictureWatch(deps.speedNow ?? steadyNow, "claude", attachTimes.take(hostId, pictures), (record) => speed.record(record));
    if (binding.isAgent && binding.kind === "claude" && imagePaths(text).length > 0 && deps.unproved?.reserve !== undefined) {
      kept.reservation = deps.unproved.reserve(entry);
      if (kept.reservation === null) throw new Error(unprovedNoRoomText);
    }
    // Antigravity CLI's hidden Compact goes through the same bound, typed send as its Model pick: only when a fresh
    // read shows its box empty and idle, then `/compact` read back on its screen (closed box or the single `/compact`
    // row in its slash list), then one Return.
    let typedCommand: TypedCommand | undefined;
    let sendBinding = binding;
    const escBudget: AgyEscBudget = { used: false };
    if (binding.isAgent && binding.kind?.toLowerCase() === "agy" && binding.atPromptOnly === true && text === "/compact") {
      const backend = deps.hosts.backend(hostId);
      const calls = backend?.promptIO?.();
      if (backend === null || calls === undefined) throw new Error("Not sent: that machine is no longer listed.");
      const gate = deps.cursorReads?.gate;
      const key = paneReadKey(hostId, paneId);
      const read = (): Promise<string> => {
        const once = (): Promise<string> => calls.paneRead(paneId, cursorPickReadLines);
        return gate === undefined ? once() : gate.reading(key, once);
      };
      const pause = deps.pickSettleMs === undefined ? undefined : (): Promise<void> => new Promise((resolve) => setTimeout(resolve, deps.pickSettleMs));
      const ready = async (): Promise<string | null> => {
        const inputsBefore = deps.paneInputs?.generation(hostId, paneId);
        let screen: string;
        try {
          screen = await read();
        } catch {
          return "Not sent: the pane did not answer. Check its terminal.";
        }
        const cleared = await dismissAgyView(hostId, paneId, backend, binding, screen, read, inputsBefore, escBudget);
        if (!cleared.ok) return cleared.refusal;
        screen = cleared.screen;
        if (agyBoxEmpty(screen)) return null;
        const draft = agyBoxDraft(screen);
        if (draft === null) return "Not sent: Antigravity CLI's box is not on its screen now (a dialog or a list). Check its terminal.";
        return agyPickDraftText;
      };
      const shows = async (): Promise<TypedScreenRead> => {
        try {
          return agyCompactTypedRead(await read());
        } catch {
          return "differs";
        }
      };
      typedCommand = { ready, shows, ...(pause === undefined ? {} : { pause }) };
      sendBinding = pickBinding(binding);
    }
    // A "/" line typed in the box for Grok goes as its Model pick's command does: typed only into Grok's box read
    // empty with the pane and Grok at the prompt, read back exactly, then one Return. Anything else (working, asking,
    // a draft in its box, its box not on the screen, a picture in the text) types nothing and sends it as a message
    // (send.ts TypedCommand.otherwise). The flag is the page's; main checks the line again.
    if (binding.typedLine === true) {
      const { typedLine: _line, ...plain } = binding;
      sendBinding = plain;
      const calls = deps.hosts.backend(hostId)?.promptIO?.();
      if (typedCommand === undefined && binding.isAgent && binding.kind?.toLowerCase() === "grok" && grokTypesLine(text, imagePaths(text).length, true) && calls !== undefined) {
        const gate = deps.cursorReads?.gate;
        const key = paneReadKey(hostId, paneId);
        const read = (): Promise<string> => {
          const once = (): Promise<string> => calls.paneRead(paneId, cursorPickReadLines);
          return gate === undefined ? once() : gate.reading(key, once);
        };
        const pause = deps.pickSettleMs === undefined ? undefined : (): Promise<void> => new Promise((resolve) => setTimeout(resolve, deps.pickSettleMs));
        typedCommand = grokTypedLine(read, pause);
      }
    }
    let commandAnswerId: string | undefined;
    let agyCommand: Pick<SendSite, "commandAnswer" | "commandRead" | "agyPause" | "agyNoteScreen" | "agyEscBudget" | "agyCleared"> = {
      agyEscBudget: escBudget,
    };
    // A command line from the box to an Antigravity CLI or a Codex pane: what it printed on the screen is read
    // (send.ts) and told to the page with this id, under its command row, in memory only.
    const answerKind = binding.kind?.toLowerCase();
    if (typedCommand === undefined && binding.isAgent && (answerKind === "agy" || answerKind === "codex") && binding.atPromptOnly !== true && isSlashCommand(text)) {
      const backend = deps.hosts.backend(hostId);
      const calls = backend?.promptIO?.();
      const gate = deps.cursorReads?.gate;
      const key = paneReadKey(hostId, paneId);
      nextCommandAnswerId += 1;
      const answerId = `cmd-${nextCommandAnswerId}`;
      commandAnswerId = answerId;
      // A Codex command's answer that is none carries its word (why), for the send's timing line only.
      const commandAnswer = (answer: AgyCommandAnswer, word?: CommandAnswerWord): void => {
        const why = answer.kind === "none" && word !== undefined ? { word } : {};
        tellPage(event, IPC.paneCommandAnswer, { hostId, paneId, answerId, answer, ...why } satisfies CommandAnswerEvent);
      };
      const commandRead =
        calls === undefined
          ? {}
          : {
              commandRead: (canStart?: () => boolean, lines?: number): Promise<string> => {
                const once = (): Promise<string> =>
                  canStart?.() === false ? Promise.reject(new Error("command read expired")) : calls.paneRead(paneId, lines ?? promptReadLines);
                // Only Antigravity's command screen can lead to a key. Codex capture must not queue a send's guard.
                return gate === undefined || answerKind === "codex" ? once() : gate.reading(key, once);
              },
            };
      // `/clear` whose screen after the Return showed the CLI's cleared start screen (an Antigravity CLI or a Codex
      // pane): Chat shows the session the send was bound to as cleared while the snapshot still names it
      // (chat/service.ts cleared).
      const cleared = binding.session === null ? {} : { agyCleared: () => deps.chat.cleared(hostId, paneId, binding.session!) };
      agyCommand =
        answerKind === "codex"
          ? { agyEscBudget: escBudget, commandAnswer, ...commandRead, ...cleared }
          : {
              agyEscBudget: escBudget,
              commandAnswer,
              ...commandRead,
              ...(deps.pickSettleMs === undefined ? {} : { agyPause: () => new Promise<void>((resolve) => setTimeout(resolve, deps.pickSettleMs)) }),
              agyNoteScreen: (screen) => deps.cursorReads?.noteScreen(hostId, paneId, screen),
              ...cleared,
            };
    }
    try {
      const receipt = await sendWithReceipt(sendChecks, (follow) =>
        sendPaneBound(hostId, paneId, text, sendBinding, typedCommand, {
          ...follow,
          typed: () => {
            watch?.typed();
            const reservation = kept.reservation;
            kept.reservation = null;
            try {
              kept.id = deps.unproved?.keep(entry, reservation) ?? null;
            } catch {
              kept.id = null;
            }
            follow.typed?.();
          },
          checked: (outcome) => {
            watch?.checked(outcome);
            follow.checked?.(outcome);
            if (kept.id !== null) deps.unproved?.outcome(kept.id, outcome);
          },
        }, watch, unsettled, agyCommand),
      );
      // A Send that ended with no check after its write (none of its own) is recorded so.
      if (receipt.check === null) watch?.ended(false);
      const answered = commandAnswerId === undefined ? receipt : { ...receipt, commandAnswerId };
      return kept.id === null || answered.check === null ? answered : { ...answered, kept: kept.id };
    } catch (error) {
      watch?.ended(true);
      throw error;
    } finally {
      // No Return went (refused or failed before it, or a send with no copy): its room goes back.
      if (kept.reservation !== null) deps.unproved?.release?.(kept.reservation);
    }
  });
  // Unproved messages brought back whose own message the transcript Chat reads cannot tell, with a later turn of their
  // session (or a message of their text) on show: the look for their own records in their session's file
  // (kept-look.ts: backward from the end, one pass per machine and session, bounded in bytes and time, read only). Main
  // names the file from each kept copy itself (its machine, its Claude Code session); the page sends only the copies'
  // ids. Each answer: how many deliveries of its text (0 for one not kept, with no session or no reader).
  handle(IPC.unprovedLook, async (_event, ids) => {
    if (!Array.isArray(ids) || ids.length === 0 || ids.length > unprovedLimit || !ids.every(isId)) throw new Error("bad request");
    const counts = ids.map(() => 0);
    const groups = new Map<string, { readonly hostId: string; readonly session: string; readonly at: number[]; readonly queries: KeptLookQuery[] }>();
    ids.forEach((id, at) => {
      const entry = deps.unproved?.find?.(id) ?? null;
      if (entry === null || entry.session === null) return;
      const group = `${entry.hostId}\u0000${entry.session}`;
      const into = groups.get(group) ?? { hostId: entry.hostId, session: entry.session, at: [], queries: [] };
      into.at.push(at);
      into.queries.push({ text: entry.text, session: entry.session, sentAt: entry.sentAt, anchor: entry.history?.anchor ?? null });
      groups.set(group, into);
    });
    for (const group of groups.values()) {
      const reader = deps.hosts.backend(group.hostId)?.transcripts?.() ?? null;
      const ref = makeSessionRef("claude", { kind: "id", id: group.session });
      if (reader === null || ref === null) continue;
      const found = await lookForKept(reader, ref, group.queries);
      group.at.forEach((at, index) => (counts[at] = found[index] ?? 0));
    }
    return counts;
  });
  // The check's outcome, asked once by the page (the receipt's id); null once it is gone.
  handle(IPC.paneSendCheck, async (_event, checkId) => {
    if (typeof checkId !== "string" || !SendChecks.isId(checkId)) throw new Error("bad request");
    return sendChecks.take(checkId);
  });
  // The page is done with a check (its bubble settled, put back or dismissed, or its pane went): no more record reads.
  handle(IPC.paneSendCheckEnd, async (_event, checkId) => {
    if (typeof checkId !== "string" || !SendChecks.isId(checkId)) throw new Error("bad request");
    sendChecks.end(checkId);
  });
  // A live model pick, never a finished command. The pane must be the agent's (its
  // binding names the kind, which the bound send compares); the model and effort are checked against the machine's
  // list for that agent and its patterns, and main makes the command (model-choices.ts modelPickCommand); it goes as
  // a pick does: at the prompt only (notAtPromptText otherwise: the page holds it), never into a start screen or a
  // dialog, while the pane is as the user saw it. A pick held for the next turn comes through here again when it goes.
  // Claude Code and Codex take it so; a pick naming an agent modelPickAgents does not list is refused as a bad
  // request before the list is read or anything is written.
  // Grok Build (`/model <id>`, an id its list names) and Cursor Agent (`/model <family name>`, never a
  // family whose name is inside another's) too, typed as characters with their Return under the same guards, and only
  // once a read of the pane in the Send's own turn shows the agent's box empty. Grok's files are read again after;
  // Cursor's model line is read until it names the family asked for (a few reads), and what it says is the answer.
  handle(IPC.modelPick, async (_event, hostId, paneId, pick, binding, ...rest): Promise<ModelPickOutcome | void> => {
    if (!isId(hostId) || !isId(paneId) || !isModelPick(pick) || !isSendBinding(binding) || rest.length > 0) throw new Error("bad request");
    if (!binding.isAgent || binding.kind?.toLowerCase() !== pick.agent) throw new Error("bad request");
    if (deps.modelCatalogs === undefined) throw new Error("Not sent: this window cannot check a model against the machine's list.");
    let view = await deps.modelCatalogs.settled(hostId, pick.agent);
    let built = modelPickCommand(pick, view.models);
    // Grok's and Cursor's list still being read (the row came from the list held before): its read
    // is waited for and the pick checked again, so a row shown either picks or says why not.
    if (!built.ok && view.loading && (pick.agent === "grok" || pick.agent === "cursor" || pick.agent === "agy") && deps.modelCatalogs.afterReading !== undefined) {
      view = await deps.modelCatalogs.afterReading(hostId, pick.agent);
      built = modelPickCommand(pick, view.models);
    }
    if (!built.ok) throw new Error(`Not sent: ${built.reason}`);
    if (pick.agent !== "grok" && pick.agent !== "cursor" && pick.agent !== "agy") {
      await sendPaneBound(hostId, paneId, built.command, pickBinding(binding));
      return;
    }
    const backend = deps.hosts.backend(hostId);
    const calls = backend?.promptIO?.();
    if (backend === null || calls === undefined) throw new Error("Not sent: that machine is no longer listed.");
    const gate = deps.cursorReads?.gate;
    const key = paneReadKey(hostId, paneId);
    const read = (): Promise<string> => {
      const once = (): Promise<string> => calls.paneRead(paneId, cursorPickReadLines);
      return gate === undefined ? once() : gate.reading(key, once);
    };
    const name = pick.agent === "grok" ? "Grok" : pick.agent === "agy" ? "Antigravity CLI" : "Cursor";
    // The agent's box on its screen: its text ("" when empty) and whether the agent works; null: not on its screen.
    const boxOf = (screen: string): { readonly text: string; readonly working: boolean } | null => {
      if (pick.agent === "agy") {
        // Its input box seen whole and idle (agy-input.ts: never a question, a command list or a working turn);
        // its last row says "esc to cancel" while it works.
        // (Herdr's word that it works was checked before this read: a pick is then held for the next turn.)
        if (agyBoxEmpty(screen)) return { text: "", working: false };
        const draft = agyBoxDraft(screen);
        // A box seen whole but not empty is a draft, whatever it reads as.
        return draft === null ? null : { text: draft === "" ? " " : draft, working: false };
      }
      if (pick.agent === "grok") {
        const grok = readGrokScreen(screen);
        return grok === null ? null : { text: grok.draft, working: false };
      }
      const cursor = readCursorScreen(screen);
      return cursor.kind === "box" ? { text: cursor.empty ? "" : cursor.draft, working: cursor.working } : null;
    };
    // Grok's "Switched to …" lines on the screen read empty, so a new one after the Return is told apart.
    let switchedBefore: readonly { readonly name: string; readonly effort: string }[] = [];
    const escBudget: AgyEscBudget = { used: false };
    const ready = async (): Promise<string | null> => {
      const inputsBefore = deps.paneInputs?.generation(hostId, paneId);
      let screen: string;
      try {
        screen = await read();
      } catch {
        return "Not sent: the pane did not answer. Check its terminal.";
      }
      if (pick.agent === "agy") {
        const cleared = await dismissAgyView(hostId, paneId, backend, binding, screen, read, inputsBefore, escBudget);
        if (!cleared.ok) return cleared.refusal;
        screen = cleared.screen;
      }
      const box = boxOf(screen);
      // The box must be empty (the plain box: no list or menu under it) before anything goes.
      if (box === null) return `Not sent: ${name}'s box is not on its screen now (a dialog or a list). Check its terminal.`;
      if (box.working) return notAtPromptText;
      if (box.text !== "") return `Not sent: ${name}'s box has text in it. Send or clear it, then pick again.`;
      if (pick.agent === "grok") switchedBefore = grokSwitchedNames(screen);
      return null;
    };
    // Right before its Return the box must hold exactly the command.
    // Cursor 2026.11.11 draws its own list under a typed `/model <family>`:
    // the box holding exactly the command, directly under it "Models matching" the family typed, its marked first row
    // naming exactly that family (the second column, the remembered variant, is not compared), and nothing else.
    const family = pick.agent === "cursor" ? cursorFamilyOf(view.models, pick.model)! : null;
    // Each read says whether the screen is that one, still on its way, or another
    // (send.ts reads again while it is on its way, at most typedReadBackReads times, every check before each read).
    const shows = async (command: string): Promise<TypedScreenRead> => {
      try {
        const screen = await read();
        if (pick.agent === "agy") return agyTypedRead(screen, command);
        return family === null ? grokTypedRead(screen, command) : cursorTypedRead(screen, command, family.name);
      } catch {
        return "differs";
      }
    };
    const pause = deps.pickSettleMs === undefined ? undefined : (): Promise<void> => new Promise((resolve) => setTimeout(resolve, deps.pickSettleMs));
    await sendPaneBound(
      hostId,
      paneId,
      built.command,
      pickBinding(binding),
      { ready, shows, ...(pause === undefined ? {} : { pause }) },
      undefined,
      undefined,
      undefined,
      pick.agent === "agy" ? { agyEscBudget: escBudget } : undefined,
    );
    if (pick.agent === "agy") {
      const pause = (): Promise<void> => new Promise((resolve) => setTimeout(resolve, deps.pickSettleMs ?? openCodeSettleMs));
      let last: string | null = null;
      const outcome = await agyAfterPick(view.models, pick.model, async () => (last = await read()), pause);
      // The last screen read goes to the shown Chat's watch too (its three chips), before the answer.
      if (last !== null) deps.cursorReads?.noteScreen(hostId, paneId, last);
      return outcome;
    }
    if (pick.agent === "grok") {
      // As a Grok pick does: its files read again for the chips (Grok writes the model it switched to there).
      void deps.chat.grokFiles(hostId, paneId);
      return await grokAfterPick(view.models, pick.model, switchedBefore, read, () => new Promise((resolve) => setTimeout(resolve, deps.pickSettleMs ?? openCodeSettleMs)));
    }
    deps.cursorReads?.lookAgain?.(hostId, paneId);
    let screen: string | null = null;
    for (let attempt = 0; attempt < 8; attempt += 1) {
      if (attempt > 0) await new Promise((resolve) => setTimeout(resolve, deps.pickSettleMs ?? openCodeSettleMs));
      try {
        screen = await read();
      } catch {
        continue;
      }
      const line = cursorModelLineOf(screen);
      if (line !== null && sameCursorFamily(line, family!.name)) break;
    }
    return { type: "cursor", modelLine: screen === null ? null : cursorModelLineOf(screen), footer: screen === null ? null : parseCursorFooter(screen) };
  });
  // An OpenCode model pick by its id: the model must be in the machine's list, read with its display
  // name (`--verbose`), and that name one OpenCode's search can be typed with; every key is made in main
  // (opencode-pick.ts). The same guards as a model pick: no start screen, the pane's binding, its send turn; never while
  // OpenCode works or waits on a question (refused, not held); one at a time per pane.
  handle(IPC.openCodePick, async (_event, hostId, paneId, model, binding, ...rest) => {
    if (!isId(hostId) || !isId(paneId) || !isModelId("opencode", model) || !isSendBinding(binding) || rest.length > 0) throw new Error("bad request");
    if (!binding.isAgent || binding.kind?.toLowerCase() !== "opencode") throw new Error("bad request");
    if (deps.startScreens?.shows(hostId, paneId) === true) {
      const shown = deps.startScreens.showing?.(hostId, paneId) ?? null;
      return { type: "refused", note: shown === null ? startScreenTexts.notSent : startScreenRefusal(shown) };
    }
    if (deps.modelCatalogs === undefined) return { type: "refused", note: "Not set: this window cannot check a model against the machine's list." };
    // Its display name as read (`--verbose`), whole (not cut), of characters OpenCode's search takes as typed.
    const pickable = (one: CatalogModel): boolean =>
      one.variants !== undefined && one.group !== null && /^[^\p{Cc}\p{Cf}\u{2026}]{1,80}$/u.test(one.label) && one.label.trim() === one.label;
    let view = await deps.modelCatalogs.settled(hostId, "opencode");
    let entry = view.models.find((one) => one.id === model);
    // OpenCode's list still being read (the row came from the list held before, or one without its
    // display names): that read is waited for and the model looked up again, so a row shown either picks or says why not.
    if ((entry === undefined || !pickable(entry)) && view.loading && deps.modelCatalogs.afterReading !== undefined) {
      view = await deps.modelCatalogs.afterReading(hostId, "opencode");
      entry = view.models.find((one) => one.id === model);
    }
    if (entry === undefined) return { type: "refused", note: "Not set: that model is not in OpenCode's list on this machine." };
    if (!pickable(entry)) {
      return { type: "refused", note: "Not set: OpenCode's list on this machine gives no display name for it, so pick it in OpenCode's own list." };
    }
    const backend = deps.hosts.backend(hostId);
    const calls = backend?.promptIO?.();
    if (backend === null || calls === undefined) return { type: "refused", note: "Not set: that machine is no longer listed." };
    const gate = deps.cursorReads?.gate;
    const key = paneReadKey(hostId, paneId);
    const { result } = await pickOpenCodeBound(
      {
        writer: backend,
        calls,
        fresh: () => deps.hosts.fresh(hostId),
        pane: () => deps.hosts.pane(hostId, paneId),
        agent: () => deps.hosts.agent(hostId, paneId),
        run: () => deps.hosts.run(hostId, paneId),
        ...(deps.paneInputs === undefined ? {} : { inputGeneration: () => deps.paneInputs!.generation(hostId, paneId) }),
        ...(gate === undefined ? {} : { reading: <T>(read: () => Promise<T>) => gate.reading(key, read) }),
      },
      paneId,
      // pickable: its provider is named.
      { id: entry.id, name: entry.label, provider: entry.group! },
      pickBinding(binding),
      deps.pickSettleMs === undefined ? undefined : () => new Promise((resolve) => setTimeout(resolve, deps.pickSettleMs)),
      key,
    );
    void deps.hosts.refresh(hostId);
    return result.type === "refused" ? { ...result, note: redactError(result.note) } : result;
  });
  // A Cursor pick drives its own menu by keys, bound like a Send (send.ts pickCursorBound).
  handle(IPC.cursorPick, async (_event, hostId, paneId, pick, binding) => {
    if (!isId(hostId) || !isId(paneId) || !isCursorPick(pick) || !isSendBinding(binding)) throw new Error("bad request");
    const backend = deps.hosts.backend(hostId);
    const calls = backend?.promptIO?.();
    if (backend === null || calls === undefined) return { type: "refused", note: "Not set: that machine is no longer listed.", footer: null };
    const gate = deps.cursorReads?.gate;
    const key = paneReadKey(hostId, paneId);
    const { result, screen } = await pickCursorBound(
      {
        writer: backend,
        calls,
        fresh: () => deps.hosts.fresh(hostId),
        pane: () => deps.hosts.pane(hostId, paneId),
        agent: () => deps.hosts.agent(hostId, paneId),
        run: () => deps.hosts.run(hostId, paneId),
        ...(deps.paneInputs === undefined ? {} : { inputGeneration: () => deps.paneInputs!.generation(hostId, paneId) }),
        ...(gate === undefined ? {} : { reading: <T>(read: () => Promise<T>) => gate.reading(key, read) }),
      },
      paneId,
      pick,
      binding,
    );
    if (screen !== null) deps.cursorReads?.noteScreen(hostId, paneId, screen);
    void deps.hosts.refresh(hostId);
    return result.type === "refused" ? { ...result, note: redactError(result.note) } : result;
  });
  // A Grok pick types its one /model command, bound like a Send (send.ts pickGrokBound).
  handle(IPC.grokPick, async (_event, hostId, paneId, pick, files, binding) => {
    if (!isId(hostId) || !isId(paneId) || !isGrokPick(pick) || !isGrokFiles(files) || !isSendBinding(binding)) throw new Error("bad request");
    const backend = deps.hosts.backend(hostId);
    const calls = backend?.promptIO?.();
    if (backend === null || calls === undefined) return { type: "refused", note: "Not set: that machine is no longer listed." };
    const gate = deps.cursorReads?.gate;
    const key = paneReadKey(hostId, paneId);
    const { result } = await pickGrokBound(
      {
        writer: backend,
        calls,
        fresh: () => deps.hosts.fresh(hostId),
        pane: () => deps.hosts.pane(hostId, paneId),
        agent: () => deps.hosts.agent(hostId, paneId),
        run: () => deps.hosts.run(hostId, paneId),
        ...(deps.paneInputs === undefined ? {} : { inputGeneration: () => deps.paneInputs!.generation(hostId, paneId) }),
        ...(gate === undefined ? {} : { reading: <T>(read: () => Promise<T>) => gate.reading(key, read) }),
      },
      paneId,
      pick,
      files,
      binding,
      undefined,
      // A fresh read of summary.json and signals.json may settle it too.
      () => deps.chat.grokFiles(hostId, paneId),
    );
    // And one more after the pick, for the chips.
    void deps.chat.grokFiles(hostId, paneId);
    void deps.hosts.refresh(hostId);
    return result.type === "refused" ? { ...result, note: redactError(result.note) } : result;
  });
  // A Permissions pick, driven by the agent's own keys or command, bound like a Send (mode-pick.ts pickModeBound).
  handle(IPC.modePick, async (_event, hostId, paneId, agent, target, binding) => {
    if (!isId(hostId) || !isId(paneId) || typeof agent !== "string" || !isModeAgent(agent) || !isOfferedMode(agent, target) || !isSendBinding(binding)) throw new Error("bad request");
    const backend = deps.hosts.backend(hostId);
    const calls = backend?.promptIO?.();
    if (backend === null || calls === undefined) return { type: "refused", note: "Not set: that machine is no longer listed.", mode: null };
    const gate = deps.cursorReads?.gate;
    const key = paneReadKey(hostId, paneId);
    const { result, screen } = await pickModeBound(
      {
        writer: backend,
        calls,
        fresh: () => deps.hosts.fresh(hostId),
        pane: () => deps.hosts.pane(hostId, paneId),
        agent: () => deps.hosts.agent(hostId, paneId),
        run: () => deps.hosts.run(hostId, paneId),
        ...(deps.paneInputs === undefined ? {} : { inputGeneration: () => deps.paneInputs!.generation(hostId, paneId) }),
        ...(gate === undefined ? {} : { reading: <T>(read: () => Promise<T>) => gate.reading(key, read) }),
      },
      paneId,
      agent,
      target,
      binding,
    );
    // A pick may press Esc in the pane: the next Claude send reads its box first.
    boxChecks.mark(backend, paneId);
    // The last screen read goes to the shown Chat's watch too (Claude's and Grok's mode, Cursor's footer), before
    // the answer; the watch's next read goes too even unchanged (it retires the pick's warning).
    deps.cursorReads?.notePick(hostId, paneId, screen);
    void deps.hosts.refresh(hostId);
    return result.type === "refused" ? { ...result, note: redactError(result.note) } : result;
  });
  // Run-bound guard validator for bulk Stop all (ordinary manual Stop leaves guard undefined).
  const isStopRunGuard = (value: unknown): value is StopRunGuard => {
    if (!fanoutFields(value, ["connection", "run", "terminalID", "kind", "session", "episode"])) return false;
    const isCount = (n: unknown): n is number => typeof n === "number" && Number.isSafeInteger(n) && n >= 0;
    const isDigits = (s: unknown): s is string | null => s === null || (typeof s === "string" && s.length <= 40 && /^-?\d+$/.test(s));
    if (!isCount(value.connection)) return false;
    if (value.run !== undefined) {
      if (!fanoutFields(value.run, ["connection", "arrival"]) || !isCount(value.run.connection) || !isCount(value.run.arrival)) return false;
    }
    if (typeof value.terminalID !== "string" || value.terminalID.trim() === "" || value.terminalID.length > 512) return false;
    if (typeof value.kind !== "string" || value.kind.trim() === "" || value.kind !== value.kind.toLowerCase() || value.kind.length > 64) return false;
    if (value.session !== null && (typeof value.session !== "string" || value.session.length > 512)) return false;
    if (!fanoutFields(value.episode, ["status", "seq", "since"])) return false;
    return value.episode.status === "working" && isDigits(value.episode.seq) && isDigits(value.episode.since);
  };
  // Stop: one plain Esc to the pane the user sees, every press (stop.ts).
  // When a bulk Stop all guard is supplied, verify the live pane still matches that exact bound working run first.
  handle(IPC.paneStop, async (_event, hostId, paneId, binding, guard, ...rest) => {
    if (
      rest.length > 0 ||
      !isId(hostId) ||
      !isId(paneId) ||
      !isStopBinding(binding) ||
      (guard !== undefined && !isStopRunGuard(guard))
    ) {
      throw new Error("bad request");
    }
    const backend = deps.hosts.backend(hostId);
    if (backend === null) return stopTexts.notListed;
    if (guard !== undefined) {
      if (
        guard.terminalID !== binding.terminalID ||
        guard.kind !== binding.kind ||
        guard.connection !== binding.connection ||
        binding.episode.status !== "working"
      ) {
        return null;
      }
      const machine = deps.hosts.name(hostId) ?? "the machine";
      const identity = deps.hosts.connectionIdentity(hostId);
      const liveConnection = deps.hosts.connection(hostId);
      if (identity === null || liveConnection === null) return stopTexts.offline(machine);
      if (identity.incarnation !== binding.incarnation) return stopTexts.machineChanged(machine);
      if (liveConnection !== guard.connection) return null;
      if (binding.epoch !== null && identity.epoch !== null && identity.epoch !== binding.epoch) return null;
      const liveRun = deps.hosts.run?.(hostId, paneId) ?? null;
      if (guard.run !== undefined) {
        if (liveRun === null || liveRun.connection !== guard.run.connection || liveRun.arrival !== guard.run.arrival) return null;
      } else if (liveRun !== null) {
        return null;
      }
      const pane = deps.hosts.pane(hostId, paneId);
      const agent = deps.hosts.agent?.(hostId, paneId) ?? null;
      if (pane === null || pane.terminalID === "" || pane.terminalID !== guard.terminalID) return null;
      if (!runsAgent(pane, agent) || agentKind(agent, pane) !== guard.kind) return null;
      if (agentSession(agent) !== guard.session) return null;
      if (agent?.inputPending === true || deps.startScreens?.shows(hostId, paneId) === true) return null;
      const liveEpisode = episodeOf(pane, agent);
      if (
        liveEpisode.status !== "working" ||
        liveEpisode.seq !== guard.episode.seq ||
        liveEpisode.since !== guard.episode.since
      ) {
        return null;
      }
    }
    // An Esc on the pane: the next Claude send reads its box first.
    boxChecks.mark(backend, paneId);
    const note = await stopAgent(
      {
        writer: backend,
        machine: deps.hosts.name(hostId) ?? "the machine",
        pane: () => deps.hosts.pane(hostId, paneId),
        identity: () => {
          const identity = deps.hosts.connectionIdentity(hostId);
          return identity === null ? null : { incarnation: identity.incarnation, connection: deps.hosts.connection(hostId), epoch: identity.epoch };
        },
      },
      paneId,
      binding,
    );
    void deps.hosts.refresh(hostId);
    return note === null ? null : redactError(note);
  });
  // The pane still holds the terminal the page showed, and Claude Code runs there.
  const claudeShown = (hostId: string, paneId: string, binding: { terminalID: string; kind: string | null }): boolean => {
    if (binding.kind !== "claude") return false;
    const pane = deps.hosts.pane(hostId, paneId);
    return pane !== null && (binding.terminalID === "" || pane.terminalID === binding.terminalID);
  };
  // A press outside Herdr's working: Esc only while Claude's screen shows its working line.
  handle(IPC.paneStopIfWorking, async (_event, hostId, paneId, binding) => {
    if (!isId(hostId) || !isId(paneId) || !isStopBinding(binding)) throw new Error("bad request");
    const backend = deps.hosts.backend(hostId);
    if (backend === null || !claudeShown(hostId, paneId, binding)) return { sent: false, note: null };
    const site = boxSite(hostId, paneId, backend);
    if (site === null || !(await screenWorking(site))) return { sent: false, note: null };
    boxChecks.mark(backend, paneId);
    const note = await stopAgent(
      {
        writer: backend,
        machine: deps.hosts.name(hostId) ?? "the machine",
        pane: () => deps.hosts.pane(hostId, paneId),
        identity: () => {
          const identity = deps.hosts.connectionIdentity(hostId);
          return identity === null ? null : { incarnation: identity.incarnation, connection: deps.hosts.connection(hostId), epoch: identity.epoch };
        },
      },
      paneId,
      binding,
    );
    void deps.hosts.refresh(hostId);
    return { sent: note === null, note: note === null ? null : redactError(note) };
  });
  // The pane still holds the terminal the page showed, and Antigravity CLI runs there.
  const agyShown = (hostId: string, paneId: string, binding: { terminalID: string; kind: string | null }): boolean => {
    if (binding.kind?.toLowerCase() !== "agy") return false;
    const pane = deps.hosts.pane(hostId, paneId);
    return pane !== null && (binding.terminalID === "" || pane.terminalID === binding.terminalID);
  };
  // After an Esc, Chat's last send put back in Claude's or Antigravity CLI's box (or cancelled before any answer).
  // `unsettled`: the page's bubbles for the pane the transcript has not settled (their texts), and its last send settled
  // into a message nothing answered yet. `fallback`: optional newest unanswered user message from the live timeline for
  // cross-device or post-reload recovery when main has no recorded send.
  handle(IPC.paneAfterStop, async (event, hostId, paneId, binding, unsettled, fallback) => {
    if (!isId(hostId) || !isId(paneId) || !isStopBinding(binding) || !isUnsettled(unsettled) || !isAfterStopFallback(fallback)) throw new Error("bad request");
    const normalizedFallback: AfterStopFallback | null =
      fallback === undefined || fallback === null
        ? null
        : typeof fallback === "string"
          ? fallback
          : { text: fallback.text, id: fallback.id };
    const backend = deps.hosts.backend(hostId);
    const isClaude = claudeShown(hostId, paneId, binding);
    const isAgy = !isClaude && agyShown(hostId, paneId, binding);
    if (backend === null || (!isClaude && !isAgy)) return { cancelled: null, cleared: false, working: null };
    const site = boxSite(hostId, paneId, backend);
    if (site === null) return { cancelled: null, cleared: false, working: null };
    // The read that shows the agent's working line gone tells the page at once (before any clear).
    let working: boolean | null = null;
    const seen = (now: boolean): void => {
      if (working === false) return;
      working = now;
      if (!now) tellPage(event, IPC.paneEscScreen, { hostId, paneId, working: false } satisfies EscScreenEvent);
    };
    // Bound before the first read to the machine and the agent the Esc went to (the
    // page's binding: terminal, kind, session, the machine's entry) and its run now; each clearing key goes only
    // while that holds, with no Terminal input since (a Stop or Esc press is not text: it does not call it off).
    // Only a last send that went to this run is ours. A Send's write to the pane started
    // since (composerWrites, counted by sendBound) calls the keys off too: the box may hold its text with ours.
    const view: SendSite = {
      writer: backend,
      fresh: async () => true,
      pane: () => deps.hosts.pane(hostId, paneId),
      agent: () => deps.hosts.agent?.(hostId, paneId) ?? null,
      run: () => deps.hosts.run?.(hostId, paneId) ?? null,
      ...(deps.paneInputs === undefined ? {} : { inputGeneration: () => deps.paneInputs!.generation(hostId, paneId) }),
    };
    const bound = cleanupBinding(view, { terminalID: binding.terminalID, isAgent: true, kind: binding.kind, session: binding.session }, {
      site,
      own: () => [],
      sent: () => undefined,
      machine: () => deps.hosts.backend(hostId) === backend && deps.hosts.connectionIdentity?.(hostId)?.incarnation === binding.incarnation,
    }, paneId);
    // The run a leftover of this Esc belongs to: the page's terminal and session, the Terminal input as bound.
    const leftoverRun: LeftoverRun = { terminalID: binding.terminalID, session: binding.session, generation: deps.paneInputs?.generation(hostId, paneId) ?? null };
    // One at a time per pane; the send is claimed as the box matches it (not after the clear). The page has its
    // answer as soon as the box gave it (the message back and cleared, other text, or the reads ended): the reads
    // for the working line go on and tell the page by paneEscScreen. A message that came back and was not proved
    // cleared leaves its leftover row: the next Send reads it first, clears a start of it, and is refused while it
    // will not clear.
    let answer: (found: AfterStop) => void = () => undefined;
    const known = new Promise<AfterStop>((resolve) => {
      answer = resolve;
    });
    const onKnown = (found: AfterStop): void => {
      if (isClaude && found.cancelled !== null && !found.cleared) {
        pulledRows.set(backend, paneId, { spare: [found.cancelled], note: claudeBoxTexts.leftNotSent, loose: true, run: leftoverRun });
      }
      answer(found);
    };
    const boundSite = boundBoxSite(site, bound.holds);
    const all = isAgy
      ? afterAgyStopOnce(backend, paneId, boundSite, sentTexts, afterStopTurns, seen, bound.run, onKnown, unsettled ?? [])
      : afterStopOnce(backend, paneId, boundSite, sentTexts, afterStopTurns, seen, bound.run, onKnown, unsettled ?? [], normalizedFallback);
    const found = await Promise.race([known, all]);
    return { ...found, working };
  });
  // Claude Code's queue record for the pane's session, the transcript of
  // the session Herdr names for the Claude agent there, which must be the page's (binding.session). None (no
  // session, another session, no transcript reader): the take-back presses no key.
  const queueRecordOf = (hostId: string, paneId: string, backend: HerdrHostBackend, session: string | null): QueueRecord | undefined => {
    if (session === null || typeof backend.transcripts !== "function") return undefined;
    const named = deps.hosts.agent?.(hostId, paneId)?.agentSession;
    if (named === undefined || named.source !== "herdr:claude" || named.kind !== "id" || named.value !== session) return undefined;
    const ref = sessionRefFromAgentSession(named);
    const reader = backend.transcripts();
    if (ref === null || ref.format !== "claude" || reader === null) return undefined;
    const knownPath = deps.chat?.transcriptPath?.(hostId, paneId, session) ?? undefined;
    return transcriptQueueRecord(reader, ref, knownPath);
  };
  // The user's messages still waiting in Claude's queue, taken back: Up, then Ctrl+U (claude-box.ts
  // takeBackQueued). Bound before the first read as the reads after an Esc are (the page's binding, the machine's
  // entry, the run now), and to no Stop, Esc, pick or failed send since (box marks): each key goes only while that
  // holds. Only texts Chat sent to this run count, so a run or pane changed since the send presses nothing.
  // `none` only for a read that shows no queue; anything else is a refusal with its note, so the page never stops
  // on it. The command connection is the page's, no dialog shows by Herdr's snapshot, and the turn is the one the
  // page saw, checked before the first read and right before every key. The whole take-back runs in the pane's
  // Send order.
  handle(IPC.paneTakeBack, async (_event, hostId, paneId, binding, texts) => {
    if (
      !isId(hostId) ||
      !isId(paneId) ||
      !isStopBinding(binding) ||
      !Array.isArray(texts) ||
      texts.length === 0 ||
      !texts.every((text) => typeof text === "string" && Buffer.byteLength(text) <= maxTextBytes)
    ) {
      throw new Error("bad request");
    }
    const refused = (note: string): QueuedTakeBack => ({ type: "left", note, pressed: false });
    // More of the user's texts than a take-back asks for is said, never read as no queue (nor cut short).
    if (texts.length > SentTexts.kept) return refused(takeBackTexts.tooMany);
    const backend = deps.hosts.backend(hostId);
    if (backend === null) return refused(takeBackTexts.connection);
    if (!claudeShown(hostId, paneId, binding)) return refused(takeBackTexts.notOurs);
    const site = boxSite(hostId, paneId, backend);
    if (site === null) return refused(takeBackTexts.unread);
    // The page's machine entry, its connection and its command connection (a non-null epoch) are the
    // ones now: compared before the first read and right before every key.
    const connected = (): boolean => {
      const identity = deps.hosts.connectionIdentity?.(hostId) ?? null;
      return (
        deps.hosts.backend(hostId) === backend &&
        identity !== null &&
        identity.incarnation === binding.incarnation &&
        binding.epoch !== null &&
        identity.epoch === binding.epoch &&
        deps.hosts.connection?.(hostId) === binding.connection
      );
    };
    // In the pane's Send order (send.ts inPaneTurn), so a Send made meanwhile waits for the pulled row
    // to be cleared or left, then reads the box (it is marked due before the first read, so before any key).
    return inPaneTurn(backend, paneId, async (): Promise<QueuedTakeBack> => {
      boxChecks.mark(backend, paneId);
      if (!connected()) return refused(takeBackTexts.connection);
      const view: SendSite = {
        writer: backend,
        fresh: async () => true,
        pane: () => deps.hosts.pane(hostId, paneId),
        agent: () => deps.hosts.agent?.(hostId, paneId) ?? null,
        run: () => deps.hosts.run?.(hostId, paneId) ?? null,
        ...(deps.paneInputs === undefined ? {} : { inputGeneration: () => deps.paneInputs!.generation(hostId, paneId) }),
      };
      const bound = cleanupBinding(view, { terminalID: binding.terminalID, isAgent: true, kind: binding.kind, session: binding.session }, {
        site,
        own: () => [],
        sent: () => undefined,
        machine: () => deps.hosts.backend(hostId) === backend && deps.hosts.connectionIdentity?.(hostId)?.incarnation === binding.incarnation,
        marks: () => boxChecks.marks(backend, paneId),
      }, paneId);
      // The turn the page saw (its episode), by Herdr's snapshot; a dialog by it too.
      const turnNow = (): TakeBackTurn => takeBackTurn(binding, view.pane(), view.agent());
      // The last synchronous check before every key, nothing awaited between.
      const holds = (): boolean => bound.holds() && connected() && turnNow() !== "dialog";
      // The pull proved by Claude Code's own record; what it leaves in the row
      // holds every Send back until a read shows it resolved.
      const record = queueRecordOf(hostId, paneId, backend, binding.session);
      return takeBackQueuedOnce(backend, paneId, boundBoxSite(site, holds), {
        asked: texts as string[],
        own: sentTexts.recent(backend, paneId, bound.run),
        forget: (text) => void sentTexts.forget(backend, paneId, text),
        turn: turnNow,
        ...(record === undefined ? {} : { record }),
        row: (state) => pulledRows.set(backend, paneId, state),
      });
    });
  });
  // The backstop's read: messages waiting in Claude's queue.
  handle(IPC.paneQueued, async (_event, hostId, paneId) => {
    if (!isId(hostId) || !isId(paneId)) throw new Error("bad request");
    const backend = deps.hosts.backend(hostId);
    if (backend === null) return null;
    const site = boxSite(hostId, paneId, backend);
    return site === null ? null : await screenQueued(site);
  });
  // Restart: /exit, then the same session's resume command in the pane's shell (restart.ts).
  handle(IPC.paneRestart, async (event, hostId, paneId, binding) => {
    if (!isId(hostId) || !isId(paneId) || !isRestartBinding(binding)) throw new Error("bad request");
    const backend = deps.hosts.backend(hostId);
    if (backend === null) return "Not restarted: that machine is no longer listed";
    // The pane's screen (Codex's row after /exit), read through the pane-read gate.
    const screen = boxSite(hostId, paneId, backend);
    const note = await restartAgent(
      {
        writer: backend,
        machine: deps.hosts.name(hostId) ?? "the machine",
        fresh: () => deps.hosts.fresh(hostId),
        pane: () => deps.hosts.pane(hostId, paneId),
        agent: () => deps.hosts.agent(hostId, paneId),
        identity: () => {
          const identity = deps.hosts.connectionIdentity(hostId);
          return identity === null ? null : { incarnation: identity.incarnation, connection: deps.hosts.connection(hostId), epoch: identity.epoch };
        },
        snapshotEpoch: () => deps.hosts.snapshotEpoch(hostId),
        startCommands: () => startCommandsOf(backend),
        ...(screen === null ? {} : { read: screen.read }),
        entry: () => deps.hosts.backend(hostId) === backend,
        run: () => deps.hosts.run(hostId, paneId),
        // The user's Terminal input to the pane, a composer write to it, a box mark
        // (Stop, Esc, a pick, a failed send): any of them since the restart began calls off its next Return.
        inputs: () => [deps.paneInputs?.generation(hostId, paneId) ?? 0, composerWrites.count(backend, paneId), boxChecks.marks(backend, paneId)],
        // The lock wait's note, on the page while the restart still runs.
        note: (text) => tellPage(event, IPC.paneRestartNote, { hostId, paneId, note: redactError(text) } satisfies RestartNoteEvent),
      },
      paneId,
      binding,
    );
    void deps.hosts.refresh(hostId);
    return note === null ? null : redactError(note);
  });
  // The user's Install or Update (bound to the machine as the window showed it), Settings'
  // fresh read, Chat's Retry of a list not read, and Settings' install-before-start switch. Nothing is installed
  // without the click or New agent's start of that kind; a stale binding sends nothing (integrations.ts).
  if (deps.integrations !== undefined) {
    const integrations = deps.integrations;
    handle(IPC.integrationInstall, async (_event, hostId, target, binding) => {
      if (!isId(hostId) || !isShownTarget(target) || !isIntegrationBinding(binding)) throw new Error("bad request");
      const reply = await integrations.install(hostId, target, binding);
      return reply.sent ? reply : { sent: false, note: redactError(reply.note) };
    });
    // Settings' Update all: the machine's out-of-date integrations through the same install, one after the other.
    handle(IPC.integrationUpdateAll, async (_event, hostId, binding, ...rest) => {
      if (!isId(hostId) || !isIntegrationBinding(binding) || rest.length > 0) throw new Error("bad request");
      if (integrations.updateAll === undefined) throw new Error("This build cannot update Herdr's integrations from here.");
      const reply = await integrations.updateAll(hostId, binding);
      return {
        results: reply.results.map(({ target, reply: one }) => ({ target, reply: one.sent ? one : { sent: false, note: redactError(one.note) } })),
        note: reply.note === null ? null : redactError(reply.note),
      };
    });
    handle(IPC.integrationsRefresh, () => integrations.refresh());
    handle(IPC.integrationsRetry, async (_event, hostId, binding, ...rest) => {
      if (!isId(hostId) || !isIntegrationBinding(binding) || rest.length > 0) throw new Error("bad request");
      await integrations.retry?.(hostId, binding);
    });
    handle(IPC.integrationAutoInstall, (_event, ...rest) => {
      if (rest.length > 0) throw new Error("bad request");
      return integrations.autoInstall?.() ?? true;
    });
    handle(IPC.integrationAutoInstallSet, (_event, on, ...rest) => {
      if (typeof on !== "boolean" || rest.length > 0) throw new Error("bad request");
      return integrations.setAutoInstall?.(on) ?? true;
    });
  }
  // The needs-you card's questions and answers (src/main/prompt/prompts.ts).
  if (deps.prompts !== undefined) {
    const prompts = deps.prompts;
    handle(IPC.promptsList, () => prompts.list());
    handle(IPC.promptAnswer, async (_event, request) => {
      if (!isAnswerRequest(request)) throw new Error("bad request");
      const result = await prompts.answer(request);
      return result.type === "sent" || result.type === "changed" ? result : { ...result, note: redactError(result.note) };
    });
    handle(IPC.codexQuestionsOpen, (_event, request) => {
      if (!isCodexAsyncOpenRequest(request)) throw new Error("bad request");
      return prompts.openCodexQuestions?.(request) ?? "unread";
    });
  }
  // The card for a question no reader knows (src/main/prompt/screen-card.ts).
  if (deps.screenCards !== undefined) {
    const cards = deps.screenCards;
    handle(IPC.screenCardRead, (_event, pane) => {
      if (!isScreenCardPane(pane)) throw new Error("bad request");
      return cards.read(pane);
    });
    handle(IPC.screenCardPress, async (_event, request) => {
      if (!isScreenPressRequest(request)) throw new Error("bad request");
      const result = await cards.press(request);
      return result.type === "refused" ? { ...result, note: redactError(result.note) } : result;
    });
    on(IPC.screenCardDrop, (_event, visit) => {
      if (isScreenVisit(visit)) cards.drop(visit);
    });
  }
  handle(IPC.ghosttyInfo, (_event, hostId, paneId) => {
    if (!isId(hostId) || !isId(paneId)) throw new Error("bad request");
    return deps.ghostty.availability(hostId, paneId);
  });
  handle(IPC.ghosttyOpen, (_event, hostId, paneId) => {
    if (!isId(hostId) || !isId(paneId)) throw new Error("bad request");
    return deps.ghostty.open(hostId, paneId);
  });
  handle(IPC.attachmentUpload, (_event, hostId, data, extension, uploadId) => {
    if (
      !isId(hostId) ||
      !(data instanceof Uint8Array) ||
      data.byteLength === 0 ||
      data.byteLength > maxUploadBytes ||
      typeof extension !== "string" ||
      safeUploadExtension(extension) !== extension ||
      !(uploadId === undefined || isId(uploadId))
    ) {
      throw new Error("bad request");
    }
    // Its copy's time and size kept for the picture message that names it (picture-timing.ts), nothing else.
    const now = deps.speedNow ?? steadyNow;
    const from = now();
    const uploading = uploadId === undefined ? deps.uploadAttachment(hostId, data, extension) : deps.uploadAttachment(hostId, data, extension, uploadId);
    return uploading.then((uploaded) => {
      if (deps.speed !== undefined) attachTimes.set(hostId, uploaded.path, { ms: now() - from, bytes: uploaded.byteCount });
      return uploaded;
    });
  });
  on(IPC.attachmentCancel, (_event, uploadId) => {
    if (isId(uploadId)) deps.cancelUpload?.(uploadId);
  });
  handle(IPC.attachmentDiscard, (_event, hostId, path) => {
    // Only the shape of one of the uploader's own files here; the machine's home and the file are checked there.
    if (!isId(hostId) || typeof path !== "string" || path.length > 4_096 || !isSafeAbsolutePath(path) || !isUploadPathShape(path)) {
      throw new Error("bad request");
    }
    if (deps.discardAttachment === undefined) throw new Error("Removing uploads is not available here.");
    return deps.discardAttachment(hostId, path);
  });
  handle(IPC.clipboardFiles, () => deps.clipboardFiles());
  // Settings' uploads, named by the machine's id only: the renderer never gives a path. What is
  // counted and removed is decided in main (uploads/service.ts: the uploader's own files in its own folders).
  // And whether it is the page's fresh ask after an upload (a walk started
  // after it, never one already running), a boolean when given.
  handle(IPC.uploadsCount, (_event, hostId, ...rest) => {
    if (!isId(hostId) || rest.length > 1 || (rest.length === 1 && typeof rest[0] !== "boolean")) throw new Error("bad request");
    if (deps.uploadsCount === undefined) throw new Error("Counting uploads is not available here.");
    return deps.uploadsCount(hostId, rest[0] === true);
  });
  handle(IPC.uploadsDeleteNow, (_event, hostId, ...rest) => {
    if (!isId(hostId) || rest.length > 0) throw new Error("bad request");
    if (deps.deleteUploadsNow === undefined) throw new Error("Removing uploads is not available here.");
    return deps.deleteUploadsNow(hostId);
  });
  handle(IPC.checkForUpdates, (_event, ...rest) => {
    if (rest.length > 0) throw new Error("bad request");
    if (deps.checkForUpdates === undefined) throw new Error("Updates are not available here.");
    return deps.checkForUpdates();
  });
  // No arguments but the setting's one boolean. Download and Restart act only on what
  // the main process found and downloaded itself, and Restart asks there first.
  const updates = (rest: unknown[]): UpdateIpc => {
    if (rest.length > 0) throw new Error("bad request");
    if (deps.updates === undefined) throw new Error("Updates are not available here.");
    return deps.updates;
  };
  handle(IPC.catalogState, (_event, ...rest) => {
    if (rest.length) throw new Error("bad request");
    return deps.catalog?.state() ?? null;
  });
  handle(IPC.setCatalogAutoRefresh, (_event, on, ...rest) => {
    if (typeof on !== "boolean" || rest.length || !deps.catalog) throw new Error("bad request");
    return deps.catalog.setAutoRefresh(on);
  });
  handle(IPC.refreshCatalogNow, (_event, ...rest) => {
    if (rest.length || !deps.catalog) throw new Error("bad request");
    return deps.catalog.refreshNow();
  });
  handle(IPC.updateState, (_event, ...rest) => updates(rest).view());
  handle(IPC.updateDownload, (_event, ...rest) => updates(rest).download());
  handle(IPC.updateInstall, (_event, ...rest) => updates(rest).requestInstall());
  handle(IPC.updateAutomatic, (_event, on, ...rest) => {
    if (typeof on !== "boolean") throw new Error("bad request");
    return updates(rest).setAutomatic(on);
  });
  // An agent's model list on a machine, as held now (a read begun behind when there is none or it is
  // old); only the machine's id and one of the agents with a list.
  handle(IPC.modelCatalog, (_event, hostId, agent, ...rest) => {
    if (!isId(hostId) || !isCatalogAgent(agent) || rest.length > 0) throw new Error("bad request");
    if (deps.modelCatalogs === undefined) return builtInCatalog(agent);
    return deps.modelCatalogs.view(hostId, agent);
  });
  // The picker's Refresh: the list read now on the machine, whatever its age or a failure before; only the machine's id
  // and an agent whose list is not read again on its own (Antigravity CLI).
  handle(IPC.modelCatalogRefresh, (_event, hostId, agent, ...rest) => {
    if (!isId(hostId) || !isCatalogAgent(agent) || !catalogRefreshable(agent) || rest.length > 0) throw new Error("bad request");
    if (deps.modelCatalogs?.readAgain === undefined) return builtInCatalog(agent);
    return deps.modelCatalogs.readAgain(hostId, agent);
  });
  // Antigravity CLI's shell compaction override for a machine (once per connection, and on card open after 10 min).
  handle(IPC.agyCompactOverride, (_event, hostId, cardOpened, ...rest) => {
    if (!isId(hostId) || (cardOpened !== undefined && typeof cardOpened !== "boolean") || rest.length > 0) throw new Error("bad request");
    return deps.agyOverrides?.view(hostId, { cardOpened: cardOpened === true }) ?? null;
  });
  handle(IPC.startCommands, (_event, hostId) => {
    if (!isId(hostId)) throw new Error("bad request");
    const backend = deps.hosts.backend(hostId);
    return backend === null ? absentStartCommands : startCommandsOf(backend);
  });
  // Settings › Chat's save: a machine's id, one of the kinds Settings edits, and the command (the
  // checks themselves, the reader's, run in start-commands-write.ts). Only on a machine that answers now; what was
  // saved is the machine's start commands from then on (New agent, Resume and restart read it in main).
  // One key of the machine's start-commands file saved (a kind's start command, or `<kind>.update`): asked when
  // the request comes, and again when its turn in the machine's queue comes, right before the write: still listed,
  // still the backend it was queued on (an edit replaces it), connected.
  const saveStartKey = (hostId: string, key: string, command: string) => {
    const writable = () => {
      const backend = deps.hosts.backend(hostId);
      const host = deps.hosts.list().find((candidate) => candidate.id === hostId);
      if (backend === null || host === undefined) throw new Error("That machine is no longer listed.");
      if (host.state !== "connected") throw new Error(`${host.name} is not connected.`);
      return backend;
    };
    const backend = writable();
    return saveStartCommandOf(backend, key, command, () => {
      if (writable() !== backend) throw new Error("That machine was edited before the save started. Nothing was saved.");
    });
  };
  handle(IPC.startCommandSave, async (_event, hostId, kind, command, ...rest) => {
    if (!isId(hostId) || !isEditableStartKind(kind) || typeof command !== "string" || command.length > maximumSaveRequestLength || rest.length > 0) {
      throw new Error("bad request");
    }
    return saveStartKey(hostId, kind, command);
  });
  // Settings › Updates › Agent CLIs' update command, one CLI's, the same file and queue (`<kind>.update`;
  // its own check runs in start-commands-write.ts).
  handle(IPC.updateCommandSave, async (_event, hostId, kind, command, ...rest) => {
    if (!isId(hostId) || !isUpdateCommandKind(kind) || typeof command !== "string" || command.length > maximumSaveRequestLength || rest.length > 0) {
      throw new Error("bad request");
    }
    return saveStartKey(hostId, updateCommandKey(kind), command);
  });
  // The window's order and folded workspaces for a machine, into the machine's shared sidebar file (sidebar-shared.ts):
  // its id, the place its read named, the arrangement, and what the write is for (a change the person made, or the
  // first meeting). Never by itself in main: the window's step asks.
  handle(IPC.sidebarSharedWrite, async (_event, hostId, place, arrangement, intent, ...rest) => {
    if (!isId(hostId) || !isSharedPlace(place) || !isSharedArrangement(arrangement) || !isSharedIntent(intent) || rest.length > 0) {
      throw new Error("bad request");
    }
    if (deps.sharedSidebar === undefined) return { outcome: "off" };
    return deps.sharedSidebar.write(hostId, place, arrangement, intent);
  });
  // Update on an agent CLI, after its confirmation: a shell tab by the drawer's shell path, the machine's
  // update command typed into it as saved (agent-update.ts). Only on a click; never by itself.
  handle(IPC.agentUpdateRun, async (_event, hostId, request, ...rest) => {
    if (!isId(hostId) || !isAgentUpdateRequest(request) || rest.length > 0) throw new Error("bad request");
    // The machine's file read afresh on Run (one read per click), never the cached read.
    return runAgentUpdate(deps.hosts, hostId, request, (backend) => freshStartCommandsOf(backend as StartCommandsSource));
  });
  handle(IPC.openLicenses, async (_event, ...rest) => {
    if (rest.length > 0) throw new Error("bad request");
    if (deps.openLicenses === undefined) throw new Error("The licenses are not available here.");
    return deps.openLicenses();
  });
  // New agent: a tab in the workspace, or a split of a pane (the guarded split: fresh state, refused past 4, one
  // at a time per tab; pane-actions.ts), and the kind started there (new-agent.ts); the next snapshot lists it.
  //
  // The page that gave a start id hears, under it, a line naming the step in front
  // of the pane that runs now (the model list, the start commands, Herdr's integration step, the agent list, the tab or
  // split) and the pane once it is made, with Herdr's answer for it, so the window goes to it while the rest carries
  // on; the answer comes at the end as before. The Model and Effort check and the start commands are read together, and
  // a refused check is said as soon as it answers (the other read's late reply is dropped). What goes to Herdr for the
  // start, its order (the integration step first, for every kind, as before this round) and every binding check are as
  // before. Each New agent's steps are timed and kept (speed-record.ts): every timing and progress call only watches.
  handle(IPC.newAgent, async (event, hostId, request, startId, ...rest) => {
    if (!isId(hostId) || !isNewAgentRequest(request) || (startId !== undefined && !isStartId(startId)) || rest.length > 0) throw new Error("bad request");
    const clock = deps.newAgentClock ?? liveClock;
    const timer = new StepTimer<StartStepName>(() => clock.now());
    const at = Date.now();
    // Told only to the page that asked, only while it is there and only until the answer.
    let answered = false;
    const tell = (progress: NewAgentProgressBody): void =>
      quietly(() => {
        if (startId === undefined || answered) return;
        const sender = event.sender as { isDestroyed?: () => boolean; send?: (channel: string, payload: NewAgentProgress) => void };
        if (sender.isDestroyed?.() === true) return;
        sender.send?.(IPC.newAgentProgress, { ...progress, startId } as NewAgentProgress);
      });
    // The steps in front of the pane that run now, in the order they began; the line names the first (null: none).
    const running = new Map<string, string>();
    let said: string | null = null;
    const sayStep = (): void => {
      const words = running.values().next().value ?? null;
      if (words === said) return;
      said = words;
      tell({ type: "step", words });
    };
    const stepBegan = (step: string, words: string): void => {
      running.set(step, words);
      sayStep();
    };
    const stepEnded = (step: string): void => {
      if (running.delete(step)) sayStep();
    };
    let outcome: StartOutcome | null = null;
    let paneMade = false;
    let madeId: string | null = null;
    let shownMs: number | null = null;
    // The page says when it put the pane on screen (newAgentShown): that is the record's shown. Only the window that
    // asked for this start, and only for the pane it made and told; anything else is ignored.
    let told: string | null = null;
    const shownEntry = {
      sender: event.sender as unknown,
      mark: (paneId: string): void => {
        if (shownMs === null && told !== null && paneId === told) shownMs = timer.since();
      },
    };
    if (startId !== undefined && !newAgentShown.has(startId)) newAgentShown.set(startId, shownEntry);
    try {
      const backend = deps.hosts.backend(hostId);
      if (backend === null) throw new Error("That machine is no longer listed.");
      // The workspace is one the machine has as it answers now, before anything is read or made.
      const host = deps.hosts.list().find((candidate) => candidate.id === hostId);
      if (host === undefined) throw new Error("That machine is no longer listed.");
      if (host.state !== "connected" || host.topology === null) throw new Error(`${host.name} is not answering.`);
      if (!host.topology.workspaces.some((workspace) => workspace.workspaceID === request.workspaceId)) {
        throw new Error(`That workspace is not on ${host.name} now.`);
      }
      const actions = backend.workspaceActions?.();
      if (actions === undefined) throw new Error("This machine cannot start an agent from here.");
      // The machine and the connection New agent began on, taken before anything is
      // awaited; every request it sends is checked against it right before it goes (machine-link.ts).
      const link = machineLink(deps.hosts, hostId, host.name);
      // Beside the link and before the first wait: the machine's entry, connection and command connection
      // New agent began on. The install in front of the start is bound to these and they are never taken again
      // after a wait, so an edit or a reconnect while the flags or the start commands are read sends no install
      // anywhere (integrations.ts beforeStart).
      const identity = deps.hosts.connectionIdentity(hostId);
      const binding = identity === null ? null : { incarnation: identity.incarnation, connection: deps.hosts.connection(hostId) ?? 0, epoch: identity.epoch };
      // The Model and Effort checked against the machine's list for the agent before anything is made, and the start
      // commands, read together (neither waits on the other). A refused check refuses the start as soon as it answers,
      // before anything is made, as before this round; the commands' late reply is then dropped.
      const choosing = (request.model ?? null) !== null || (request.effort ?? null) !== null;
      if (choosing) stepBegan("flags", newAgentProgressTexts.models(host.name));
      stepBegan("commands", newAgentProgressTexts.commands(host.name));
      const flagsRead = timer.time("flags", () => newAgentFlags(deps.modelCatalogs, hostId, request));
      const commandsRead = timer.time("commands", () => startCommandsOf(backend));
      void flagsRead.then(
        () => stepEnded("flags"),
        () => stepEnded("flags"),
      );
      void commandsRead.then(
        () => stepEnded("commands"),
        () => stepEnded("commands"),
      );
      const flags = await flagsRead;
      const commands = await commandsRead;
      // The machine's name for New agent's lines, its home for a `~` folder (folder-cwd.ts), and known agents
      // from the current snapshot on the same connection so New agent skips a redundant agent.list round-trip.
      const home = backend.homeFolder?.bind(backend);
      const snapshotTopology = typeof deps.hosts.topology === "function" ? deps.hosts.topology(hostId) : host.topology;
      const knownAgents = link.check() === null && snapshotTopology !== null ? snapshotTopology.agents : undefined;
      const machine = {
        name: host.name,
        link,
        ...(home === undefined ? {} : { home }),
        ...(knownAgents === undefined ? {} : { knownAgents }),
      };
      const place = request.where?.type === "split" ? "pane" : "tab";
      let startedAt: number | null = null;
      const start = async (herdr: NewAgentHerdr): Promise<NewAgentResult> => {
        // Herdr's integration for the kind installed or updated first when Settings' switch is on and this
        // connection's list says it is missing or old; bounded, and the agent starts whatever came of it.
        let word: IntegrationWord = "none";
        const from = clock.now();
        const installed =
          request.kind === "shell" || binding === null
            ? null
            : ((await deps.integrations?.beforeStart?.(hostId, request.kind, binding, {
                began: (step) =>
                  quietly(() => {
                    word = step.joined ? "waited" : step.action;
                    stepBegan("integration", newAgentProgressTexts.integration(step.action, step.name, host.name));
                  }),
                ended: (stalled) =>
                  quietly(() => {
                    if (stalled) word = "stalled";
                  }),
              })) ?? null);
        stepEnded("integration");
        if (request.kind !== "shell") timer.add("integration", clock.now() - from, { word });
        // Whether the kind's integration is in place on this machine before the start goes; the
        // pane its agent started in is then marked as started after it (integrations.ts startToken).
        const token = request.kind === "shell" ? null : (deps.integrations?.startToken?.(hostId, request.kind) ?? null);
        const result = await newAgent(herdr, commands, request, clock, firstAgentTimeoutMs, agentPollMs, machine, flags, {
          pending: (step) => {
            running.delete("list");
            running.delete("pane");
            if (step === "list") running.set("list", newAgentProgressTexts.list(host.name));
            if (step === "pane") running.set("pane", newAgentProgressTexts.pane(place, host.name));
            sayStep();
          },
          paneMade: (pane) => {
            paneMade = true;
            madeId = pane.paneId;
            // Kept for this start only: its machine's entry, connection and command connection (`binding`, taken
            // before the first wait) must still hold now, and again as the page hears it; a reply that fails either
            // is dropped and the pane is not shown early (the answer still comes). Its terminal can then open before
            // a snapshot lists it (hosts.ts madePane, which checks them a third time).
            quietly(() => {
              if (binding === null || deps.hosts.noteMade?.(hostId, pane.pane, binding) !== true) return;
              if (deps.hosts.madePane?.(hostId, pane.paneId) === null) return;
              told = pane.paneId;
              tell({ type: "pane", paneId: pane.paneId, tabId: pane.tabId, tab: pane.tab, pane: pane.pane });
            });
          },
          timer,
          ended: (end) => {
            outcome = end;
          },
        });
        quietly(() => {
          startedAt = clock.now();
        });
        if (token !== null && result.start.type !== "noAgent" && result.start.type !== "shell") deps.integrations?.agentStarted?.(token, result.paneId, result.kind);
        // The install's line first, then what the start said.
        if (installed === null) return result;
        return { ...result, summary: result.summary === null ? installed : `${installed} ${result.summary}` };
      };
      if (request.where?.type === "split") {
        const result = await newAgentInSplit(deps.hosts, deps.layouts, event.sender, hostId, request, actions, start);
        // Its refresh ran in newAgentInSplit, after the start answered.
        quietly(() => {
          if (startedAt !== null) timer.add("refresh", clock.now() - startedAt);
        });
        return result;
      }
      const result = await start(actions);
      await timer.time("refresh", () => deps.hosts.refresh(hostId));
      return result;
    } catch (error) {
      quietly(() => {
        outcome = !paneMade ? "refused" : error instanceof AgentStartFailed && error.paneClosed ? "closed" : "failed";
        // A start that failed and closed its pane: main and the page let it go now (the page before the answer).
        const made = madeId;
        if (made !== null && error instanceof AgentStartFailed && error.paneClosed) {
          deps.hosts.forgetMade?.(hostId, made);
          if (told === made) tell({ type: "closed", paneId: made });
        }
      });
      throw error;
    } finally {
      answered = true;
      // The made pane stays kept after the answer, until a later snapshot lists it or the rest (hosts.ts madePane).
      if (startId !== undefined && newAgentShown.get(startId) === shownEntry) newAgentShown.delete(startId);
      const record: SpeedRecord = { what: "start", at, kind: speedKind(request.kind), steps: timer.list(), shownMs, totalMs: timer.since(), outcome: outcome ?? "failed" };
      const speed = deps.speed;
      if (speed !== undefined) keepLater((kept: SpeedRecord) => speed.record(kept), record);
    }
  });
  // The page put a New agent's pane on screen (its start id): the record's shown. Nothing is asked of any machine.
  // Only from the window that asked for that start, and only for the pane that start made; anything else is ignored.
  handle(IPC.newAgentShown, (event, startId, paneId, ...rest) => {
    if (!isStartId(startId) || !isId(paneId) || rest.length > 0) throw new Error("bad request");
    quietly(() => {
      const shown = newAgentShown.get(startId);
      if (shown === undefined || !sameWindow(shown.sender, event.sender)) return;
      shown.mark(paneId);
    });
  });
  // The terminal drawer's shell, made by New agent's shell path (tab.create alone) in
  // a workspace the machine has as it answers now. Its × is the pane close, which always asks in the page
  // (no idle answer comes from here). Extra arguments are refused, as uploads-count's are.
  handle(IPC.drawerShellOpen, (_event, hostId, request, ...rest) => {
    if (!isId(hostId) || !isDrawerShellRequest(request) || rest.length > 0) throw new Error("bad request");
    return openDrawerShell(deps.hosts, hostId, request);
  });
  const files = new FileIndex();
  const workspaceRunner = (hostId: string) => {
    const host = deps.hosts.list().find(item => item.id === hostId);
    if (host?.state !== "connected" || host.kind === "demo") return null;
    return deps.hosts.backend(hostId)?.changesRunner?.() ?? null;
  };
  handle(IPC.fileIndex, (_event, hostId, paneId, ...rest) => {
    if (!isId(hostId) || !isId(paneId) || rest.length) throw new Error("bad request");
    const runner = workspaceRunner(hostId);
    const pane = deps.hosts.pane(hostId, paneId);
    if (!runner || !pane) return [];
    const cwd = effectiveCWD(pane) ?? deps.hosts.agent(hostId, paneId)?.cwd;
    return cwd ? files.list(hostId, cwd, runner) : [];
  });
  handle(IPC.listeningPorts, (_event, hostId, ...rest) => {
    if (!isId(hostId) || rest.length) throw new Error("bad request");
    const runner = workspaceRunner(hostId);
    return runner ? listeningPorts(runner) : [];
  });
  // The folder field's list: one folder on a machine that answers now, over its own connection (read
  // only, never recursive: folder-browse.ts). A machine not listed or not answering says so instead of failing.
  handle(IPC.folderBrowse, (_event, hostId, directory, ...rest) => {
    if (!isId(hostId) || !isBrowseDirectory(directory) || rest.length > 0) throw new Error("bad request");
    const host = deps.hosts.list().find((candidate) => candidate.id === hostId);
    const backend = deps.hosts.backend(hostId);
    if (host === undefined || backend === null || host.state !== "connected") return { type: "offline" } satisfies FolderListing;
    if (backend.browseFolder === undefined) return { type: "unavailable" } satisfies FolderListing;
    return backend.browseFolder(directory);
  });
  // Choose…, This Mac's folder window (T3 Code's pickFolder); refused for any other machine, whose
  // folders are not on this disk.
  handle(IPC.folderPick, (event, hostId, typed, ...rest) => {
    if (!isId(hostId) || typeof typed !== "string" || typed.length > maxBrowsePathBytes || rest.length > 0) throw new Error("bad request");
    const host = deps.hosts.list().find((candidate) => candidate.id === hostId);
    if (host === undefined || host.kind !== "local") throw new Error(folderPickTexts.onlyThisMac);
    if (deps.pickFolder === undefined) throw new Error(folderPickTexts.notAvailable);
    return deps.pickFolder(event.sender, typed);
  });
  // New workspace: one workspace.create on the machine and connection the user asked on (new-workspace.ts); the sidebar read again.
  handle(IPC.newWorkspace, (_event, hostId, request) => {
    if (!isId(hostId) || !isNewWorkspaceRequest(request)) throw new Error("bad request");
    return newWorkspace(deps.hosts, hostId, request);
  });
  // A tile's split, a divider's resize, zoom, close (pane-actions.ts): bound to the pane as the sender's window
  // shows it, checked against that window and a fresh snapshot and layout; the layout read again before it resolves.
  // Rename workspace… (pane-actions.ts): bound to the machine's connection as the page saw it.
  handle(IPC.renameWorkspace, (_event, hostId, request) => {
    if (!isId(hostId) || !isWorkspaceRename(request)) throw new Error("bad request");
    return runWorkspaceRename(deps.hosts, hostId, request);
  });
  handle(IPC.paneAction, (event, hostId, action) => {
    if (!isId(hostId) || !isPaneAction(action)) throw new Error("bad request");
    return runPaneAction(deps.hosts, deps.layouts, event.sender, hostId, action);
  });
  handle(IPC.chatEarlier, (event, slot) => deps.chat.loadEarlier(event.sender, isSlot(slot) ? slot : ""));
  handle(IPC.changesAgent, (event, hostId, paneId) => {
    if (!isId(hostId) || !isId(paneId)) throw new Error("bad request");
    return deps.changes.agent(event.sender, hostId, paneId);
  });
  handle(IPC.changesDiff, (event, hostId, paneId, request) => {
    if (!isId(hostId) || !isId(paneId) || !isChangesDiffRequest(request)) throw new Error("bad request");
    return deps.changes.diff(event.sender, hostId, paneId, request);
  });
  handle(IPC.changesOverview, (event, hostId) => {
    if (!isId(hostId)) throw new Error("bad request");
    return deps.changes.overview(event.sender, hostId);
  });
  // The menu above the box: only "/" or "$", for this window's Chat of the pane; `word`: a word in a message (skills only);
  // `more`: the rows once the plugins' read the first answer said was running has ended.
  handle(IPC.slashEntries, (event, hostId, paneId, character, word, more) => {
    if (
      !isId(hostId) ||
      !isId(paneId) ||
      (character !== "/" && character !== "$") ||
      (word !== undefined && typeof word !== "boolean") ||
      (more !== undefined && typeof more !== "boolean")
    )
      throw new Error("bad request");
    return deps.chat.slashEntries(event.sender, hostId, paneId, character, word === true, more === true);
  });
  handle(IPC.chatImage, (event, path) => {
    if (typeof path !== "string" || path === "" || Buffer.byteLength(path) > maxPathBytes) throw new Error("bad request");
    return deps.chat.image(event.sender, path);
  });
  // An inline picture left out of a relay read; main fetches only one its window's chat shows:
  // that chat, by its machine and slot.
  handle(IPC.chatBlobImage, (event, blob, hostId, slot) => {
    if (!isChatImageBlob(blob) || !isId(hostId) || (slot !== undefined && slot !== "" && !isSlot(slot))) throw new Error("bad request");
    return deps.chat.blobImage(event.sender, blob, { hostId, slot: slot ?? "" });
  });

  on(IPC.terminalInput, (event, sessionId, data) => {
    if (!isId(sessionId) || !isTerminalInput(data)) return;
    deps.terminals.input(event.sender, sessionId, data);
  });
  on(IPC.terminalResize, (event, sessionId, cols, rows) => {
    if (!isId(sessionId) || !isDimension(cols) || !isDimension(rows)) return;
    deps.terminals.resize(event.sender, sessionId, cols, rows);
  });
  on(IPC.terminalClose, (event, sessionId) => {
    if (!isId(sessionId)) return;
    deps.terminals.close(event.sender, sessionId);
  });
  // What the page's terminal parsed (a credited stream's flow).
  on(IPC.terminalParsed, (event, sessionId, bytes) => {
    if (!isId(sessionId) || typeof bytes !== "number" || !Number.isSafeInteger(bytes) || bytes <= 0) return;
    deps.terminals.parsed(event.sender, sessionId, bytes);
  });
  // A tile's Chat names its slot; none or empty string is the one pane view's chat (or a legacy resync).
  on(IPC.chatOpen, (event, hostId, paneId, slot, follow) => {
    if (!isId(hostId) || !isId(paneId) || (slot !== undefined && slot !== "" && !isSlot(slot))) return;
    if (follow !== undefined && !(Number.isSafeInteger(follow) && (follow as number) >= 0)) return;
    deps.chat.open(event.sender, hostId, paneId, slot ?? "", follow as number | undefined);
  });
  on(IPC.chatClose, (event, slot) => {
    if (slot === undefined) deps.chat.close(event.sender);
    else if (slot === "" || isSlot(slot)) deps.chat.close(event.sender, slot);
  });
  on(IPC.changesClose, (event) => deps.changes.close(event.sender));
  // The pane the window shows (null: none); its tab's layout follows on IPC.layoutUpdate (layouts.ts).
  on(IPC.layoutWatch, (event, hostId, paneId) => {
    if (hostId === null && paneId === null) deps.layouts.watch(event.sender, null, null);
    else if (isId(hostId) && isId(paneId)) deps.layouts.watch(event.sender, hostId, paneId);
  });
  on(IPC.chatFollow, (event, following, slot) => {
    if (typeof following === "boolean") deps.chat.setFollowingNewest(event.sender, following, isSlot(slot) ? slot : "");
  });
  on(IPC.chatCovered, (event, covered) => {
    if (typeof covered !== "boolean") return;
    deps.chat.setCovered(event.sender, covered);
    deps.screenCards?.setCovered(covered);
  });
  on(IPC.clipboardWrite, (_event, text) => {
    if (typeof text === "string" && Buffer.byteLength(text) <= maxCopyBytes) deps.copyText(text);
  });
  // A link in Chat or the Terminal: http and https only (the window's own guard's rule), never the window. Its
  // context names the machine that showed it; a context that is not one is dropped (the link then has no machine).
  on(IPC.openLink, (_event, url, context) => {
    if (typeof url === "string" && isSafeExternalUrl(url)) deps.openLink?.(url, linkContext(context));
  });
  handle(IPC.portForwardStop, (_event, hostId, remotePort) => {
    if (!isId(hostId) || !isPort(remotePort)) throw new Error("invalid port forward");
    return deps.stopPortForward?.(hostId, remotePort) ?? false;
  });
  handle(IPC.portForwardList, () => deps.listPortForwards?.() ?? []);
  // About's Report a problem and Send feedback: only the kind is taken (an address, or anything else, is ignored);
  // main builds the new issue's address and opens only that (feedback.ts).
  on(IPC.openFeedback, (_event, kind, ...rest) => {
    if (rest.length === 0 && isFeedbackKind(kind)) deps.openFeedback?.(kind);
  });
  // A timing record the page measured (a Chat open, a send, a Terminal): kept only as speedRecordFrom rebuilds it from
  // its fixed words and numbers (anything else in it is dropped, a record that is not one is ignored).
  on(IPC.speedRecord, (_event, record, ...rest) => {
    const kept = rest.length === 0 ? speedRecordFrom(record) : null;
    const speed = deps.speed;
    if (kept !== null && speed !== undefined) quietly(() => speed.record(kept));
  });
  // Settings' Copy speed timings: no arguments; main writes the clipboard and answers how many records it copied.
  handle(IPC.copySpeedTimings, (_event, ...rest) => (rest.length === 0 ? (deps.copySpeedTimings?.() ?? 0) : 0));
  // On-demand Usage & Quota Deck snapshot and optional HTTP JSON v1 quota feed URL.
  handle(IPC.usageSnapshot, (_event, request, ...rest) => {
    if (rest.length > 0 || !isUsageSnapshotRequest(request)) throw new Error("bad request");
    if (deps.usage === undefined) return { checkedAt: new Date().toISOString(), providers: [] };
    return deps.usage.snapshot(request);
  });
  handle(IPC.usageFeedUrl, (_event, ...rest) => {
    if (rest.length > 0) throw new Error("bad request");
    return deps.usage?.feedUrl() ?? null;
  });
  handle(IPC.usageFeedUrlSet, (_event, url, ...rest) => {
    if (rest.length > 0 || (url !== null && typeof url !== "string")) throw new Error("bad request");
    const checked = validateUsageFeedUrl(url);
    if (!checked.ok) throw new Error(checked.reason);
    if (deps.usage === undefined) return checked.url;
    return deps.usage.setFeedUrl(checked.url);
  });
  handle(IPC.usagePrefs, (_event, ...rest) => {
    if (rest.length > 0) throw new Error("bad request");
    return deps.usage?.prefs?.() ?? defaultUsageDeckPrefs();
  });
  handle(IPC.usagePrefsSet, (_event, patch, ...rest) => {
    if (rest.length > 0 || !isUsageDeckPrefsPatch(patch)) throw new Error("bad request");
    if (patch.feedUrl !== undefined) {
      const checked = validateUsageFeedUrl(patch.feedUrl);
      if (!checked.ok) throw new Error(checked.reason);
    }
    if (deps.usage?.setPrefs === undefined) return defaultUsageDeckPrefs();
    return deps.usage.setPrefs(patch);
  });
  on(IPC.appCommandDone, (_event, id) => {
    if (isId(id)) deps.commandDone(id);
  });
  on(IPC.windowTitle, (event, title, ...rest) => {
    if (rest.length !== 0 || typeof title !== "string") return;
    // Strip control characters and clamp length to keep window titles clean.
    let cleaned = "";
    for (let i = 0; i < title.length && cleaned.length < 200; i += 1) {
      const code = title.charCodeAt(i);
      cleaned += code < 0x20 || code === 0x7f ? " " : title[i]!;
    }
    cleaned = cleaned.trim();
    if (cleaned !== "") deps.setWindowTitle?.(event.sender, cleaned);
  });
  on(IPC.windowReload, (event, ...rest) => {
    if (rest.length === 0) deps.reloadWindow?.(event.sender);
  });
  handle(IPC.pushWatcherStatus, (_event, ...args) => {
    if (args.length !== 0) throw new Error("bad request");
    return deps.info.demo ? [] : deps.pushWatcher?.status() ?? [];
  });
  for (const [channel, action] of [
    [IPC.pushWatcherStart, "start"], [IPC.pushWatcherStop, "stop"], [IPC.pushWatcherRemove, "remove"],
  ] as const) {
    handle(channel, (_event, id, expectedSavedHostId, expectedRevision, ...rest) => {
      if (!isPushWatcherToken(id) || !isPushWatcherToken(expectedSavedHostId) || !isPushWatcherToken(expectedRevision) ||
          rest.length !== 0 || deps.info.demo || !deps.pushWatcher) {
        throw new Error("bad request");
      }
      return deps.pushWatcher[action](id, expectedSavedHostId, expectedRevision);
    });
  }
  handle(IPC.qrPairingThisMacInfo, (_event, ...args) => {
    if (args.length) throw new Error("bad request");
    return deps.info.demo ? null : deps.qrPairing?.thisMacInfo() ?? null;
  });
  handle(IPC.qrPairingPendingState, (_event, ...args) => {
    if (args.length) throw new Error("bad request");
    if (deps.info.demo || !deps.qrPairing?.pendingState) {
      return { pendingCount: 0, labels: [], earliestExp: null };
    }
    return deps.qrPairing.pendingState();
  });
  handle(IPC.qrPairingStart, (event, selection, ...rest) => {
    if (rest.length || !Array.isArray(selection) || !selection.length || selection.length > pairingMachineLimit
      || deps.info.demo || !deps.qrPairing) throw new Error("bad request");
    if (deps.isQrPairingVisible && !deps.isQrPairingVisible(event.sender)) {
      throw new Error("Pairing window is not visible.");
    }
    const ids = new Set<string>();
    const checked: PairingSelection[] = [];
    for (const item of selection) {
      if (!item || typeof item !== "object" || Array.isArray(item) || Object.keys(item).length !== 2
        || typeof item.id !== "string" || !/^[a-zA-Z0-9_.:-]{1,128}$/.test(item.id) || ids.has(item.id)
        || typeof item.moshAuto !== "boolean") throw new Error("bad request");
      ids.add(item.id);
      checked.push({ id: item.id, moshAuto: item.moshAuto });
    }
    return deps.qrPairing.start(checked);
  });
  handle(IPC.qrPairingStatus, (_event, pid, ...rest) => {
    if (rest.length || typeof pid !== "string" || !/^[a-f0-9]{16,32}$/.test(pid)
      || deps.info.demo || !deps.qrPairing) throw new Error("bad request");
    return deps.qrPairing.status(pid);
  });
  handle(IPC.qrPairingCancel, (_event, ...args) => {
    if (args.length) throw new Error("bad request");
    if (!deps.info.demo) return deps.qrPairing?.cancel();
  });
  handle(IPC.moshStatus, (_event, ...rest) => {
    if (rest.length > 0) throw new Error("bad request");
    if (deps.mosh === undefined) return null;
    return deps.mosh.detectMoshStatus();
  });
  handle(IPC.moshInstall, (_event, ...rest) => {
    if (rest.length > 0) throw new Error("bad request");
    if (deps.mosh === undefined) {
      return {
        installed: false,
        path: null,
        version: null,
        brewAvailable: false,
        installInProgress: false,
        lastError: "Mosh install is unavailable in this mode.",
      };
    }
    return deps.mosh.installMoshViaHomebrew();
  });
}

/** What a Grok pick's command needs, checked (a model id of Grok's shape, known words). */
function isGrokFiles(value: unknown): value is GrokFiles {
  if (typeof value !== "object" || value === null) return false;
  const files = value as Record<string, unknown>;
  const model = files["model"], effort = files["effort"], window = files["window"];
  return (
    (model === null || (typeof model === "string" && grokModelLabel(model) !== null)) &&
    (effort === null || (typeof effort === "string" && ["low", "medium", "high", "xhigh"].includes(effort))) &&
    (window === null || (typeof window === "string" && (grokWindows as readonly string[]).includes(window)))
  );
}
