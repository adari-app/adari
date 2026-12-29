// The preload: the only bridge into the page. It runs sandboxed, with context
// isolation, so it can reach only `electron`'s contextBridge and ipcRenderer,
// and it exposes a fixed list of calls, never ipcRenderer itself
// (the same shape as T3 Code's apps/desktop/src/preload.ts).

import type { CatalogState } from "../shared/dynamic-catalog";
import { contextBridge, ipcRenderer, type IpcRendererEvent } from "electron";

import {
  IPC,
  type AgyCompactOverrideChange,
  type AppCommand,
  type ChangesUpdatedEvent,
  type ChatLiveEvent,
  type ChatUpdateEvent,
  type CommandAnswerEvent,
  type CursorFooterEvent,
  type EscScreenEvent,
  type RestartNoteEvent,
  type PaneModeEvent,
  type HerdrDesktopBridge,
  type HostView,
  type LayoutUpdateEvent,
  type ModelCatalogChange,
  type PortForwardNotice,
  type QrPairingEvent,
  type TerminalDataEvent,
  type TerminalExitEvent,
} from "../shared/ipc-contract";
import type { ViewCommand } from "../shared/view-commands";
import type { AwayViewState } from "../shared/away/digest";
import type { SearchViewState } from "../shared/search/view";
import type { PanePrompt } from "../shared/prompt/view";
import type { DraftsChangedEvent } from "../shared/drafts";
import type { NewAgentProgress } from "../shared/new-agent";
import type { UpdateView } from "../shared/updates";
import type { NeedsYouReport, NotifySettings } from "../shared/needs-notify";
import type { UsageDeckPrefs, UsageDeckSnapshot, UsageSnapshotRequest } from "../shared/usage-quota";

function subscribe<T>(channel: string, listener: (value: T) => void): () => void {
  const handler = (_event: IpcRendererEvent, value: T) => listener(value);
  ipcRenderer.on(channel, handler);
  return () => {
    ipcRenderer.removeListener(channel, handler);
  };
}

// Edit › Paste and Match Style on the Mac (main/paste-style.ts): the page's listeners mark the focused box, then
// main is answered, so the paste it does then always finds the mark. Answered with no listener too: the paste goes.
const pasteStyleListeners = new Set<() => void>();
ipcRenderer.on(IPC.pasteMatchStyle, (_event: IpcRendererEvent, token: unknown) => {
  for (const listener of pasteStyleListeners) {
    try {
      listener();
    } catch {
      // A listener that failed marks nothing; the paste still goes, as an ordinary one.
    }
  }
  ipcRenderer.send(IPC.pasteMatchStyleMarked, token);
});

function pushWatcherArg(value: unknown): string {
  if (typeof value !== "string" || value.length === 0 || value.length > 128 || value.includes("\0")) {
    throw new Error("Invalid push watcher argument");
  }
  return value;
}

const bridge: HerdrDesktopBridge = {
  appInfo: () => ipcRenderer.invoke(IPC.appInfo),
  listHosts: () => ipcRenderer.invoke(IPC.hostsList),
  onHostsChanged: (listener) => subscribe<HostView[]>(IPC.hostsChanged, listener),
  discoverMachines: (source) => ipcRenderer.invoke(IPC.hostsDiscover, source),
  addHost: (request) => ipcRenderer.invoke(IPC.hostsAdd, request),
  updateHost: (request) => ipcRenderer.invoke(IPC.hostsUpdate, request),
  removeHost: (hostId) => ipcRenderer.invoke(IPC.hostsRemove, hostId),
  hostSettings: (hostId) => ipcRenderer.invoke(IPC.hostsSettings, hostId),
  retryHost: (hostId) => ipcRenderer.invoke(IPC.hostsRetry, hostId),
  trustHostKey: (hostId, questionId, fingerprint) => ipcRenderer.invoke(IPC.hostsTrustKey, hostId, questionId, fingerprint),
  cancelHostKey: (hostId, questionId) => ipcRenderer.invoke(IPC.hostsCancelKey, hostId, questionId),
  pickKeyFile: () => ipcRenderer.invoke(IPC.hostsPickKey),
  checkHostDoctor: (hostId) => ipcRenderer.invoke(IPC.hostsDoctor, hostId),
  openTerminal: (request) => ipcRenderer.invoke(IPC.terminalOpen, request),
  terminalInput: (sessionId, data) => ipcRenderer.send(IPC.terminalInput, sessionId, data),
  terminalResize: (sessionId, cols, rows) => ipcRenderer.send(IPC.terminalResize, sessionId, cols, rows),
  closeTerminal: (sessionId) => ipcRenderer.send(IPC.terminalClose, sessionId),
  terminalParsed: (sessionId, bytes) => ipcRenderer.send(IPC.terminalParsed, sessionId, bytes),
  onTerminalData: (listener) => subscribe<TerminalDataEvent>(IPC.terminalData, listener),
  onTerminalExit: (listener) => subscribe<TerminalExitEvent>(IPC.terminalExit, listener),
  sendToPane: (hostId, paneId, text, binding, unsettled) => ipcRenderer.invoke(IPC.paneSend, hostId, paneId, text, binding, unsettled),
  sendCheck: (checkId) => ipcRenderer.invoke(IPC.paneSendCheck, checkId),
  sendCheckEnd: (checkId) => ipcRenderer.invoke(IPC.paneSendCheckEnd, checkId),
  unprovedRelease: (id) => ipcRenderer.invoke(IPC.unprovedRelease, id),
  unprovedHistory: (id, anchor) => ipcRenderer.invoke(IPC.unprovedHistory, id, anchor),
  unprovedLook: (ids) => ipcRenderer.invoke(IPC.unprovedLook, ids),
  stopAgent: (hostId, paneId, binding, guard) =>
    guard === undefined
      ? ipcRenderer.invoke(IPC.paneStop, hostId, paneId, binding)
      : ipcRenderer.invoke(IPC.paneStop, hostId, paneId, binding, guard),
  stopIfWorking: (hostId, paneId, binding) => ipcRenderer.invoke(IPC.paneStopIfWorking, hostId, paneId, binding),
  afterStop: (hostId, paneId, binding, unsettled, fallback) =>
    fallback === undefined
      ? ipcRenderer.invoke(IPC.paneAfterStop, hostId, paneId, binding, unsettled)
      : ipcRenderer.invoke(IPC.paneAfterStop, hostId, paneId, binding, unsettled, fallback),
  onEscScreen: (listener) => subscribe<EscScreenEvent>(IPC.paneEscScreen, listener),
  paneQueued: (hostId, paneId) => ipcRenderer.invoke(IPC.paneQueued, hostId, paneId),
  takeBackQueued: (hostId, paneId, binding, texts) => ipcRenderer.invoke(IPC.paneTakeBack, hostId, paneId, binding, texts),
  restartAgent: (hostId, paneId, binding) => ipcRenderer.invoke(IPC.paneRestart, hostId, paneId, binding),
  onRestartNote: (listener) => subscribe<RestartNoteEvent>(IPC.paneRestartNote, listener),
  onCommandAnswer: (listener) => subscribe<CommandAnswerEvent>(IPC.paneCommandAnswer, listener),
  // Integrations: Install or Update, Settings' fresh read, Chat's Retry and the install-before-start switch.
  installIntegration: (hostId, target, binding) => ipcRenderer.invoke(IPC.integrationInstall, hostId, target, binding),
  updateAllIntegrations: (hostId, binding) => ipcRenderer.invoke(IPC.integrationUpdateAll, hostId, binding),
  refreshIntegrations: () => ipcRenderer.invoke(IPC.integrationsRefresh),
  retryIntegrations: (hostId, binding) => ipcRenderer.invoke(IPC.integrationsRetry, hostId, binding),
  integrationAutoInstall: () => ipcRenderer.invoke(IPC.integrationAutoInstall),
  setIntegrationAutoInstall: (on) => ipcRenderer.invoke(IPC.integrationAutoInstallSet, on === true),
  listPrompts: () => ipcRenderer.invoke(IPC.promptsList),
  onPromptsChanged: (listener) => subscribe<PanePrompt[]>(IPC.promptsChanged, listener),
  answerPrompt: (request) => ipcRenderer.invoke(IPC.promptAnswer, request),
  readScreenCard: (pane) => ipcRenderer.invoke(IPC.screenCardRead, pane),
  pressScreenKey: (request) => ipcRenderer.invoke(IPC.screenCardPress, request),
  dropScreenCard: (visit) => ipcRenderer.send(IPC.screenCardDrop, visit),
  onWindowSight: (listener) => subscribe<boolean>(IPC.windowSight, listener),
  openCodexQuestions: (request) => ipcRenderer.invoke(IPC.codexQuestionsOpen, request),
  openChat: (hostId, paneId, slot, follow) => ipcRenderer.send(IPC.chatOpen, hostId, paneId, slot, follow),
  closeChat: (slot) => ipcRenderer.send(IPC.chatClose, slot),
  loadEarlierChat: (slot) => ipcRenderer.invoke(IPC.chatEarlier, slot),
  setChatFollowing: (following, slot) => ipcRenderer.send(IPC.chatFollow, following, slot),
  setChatCovered: (covered) => ipcRenderer.send(IPC.chatCovered, covered),
  onChatUpdate: (listener) => subscribe<ChatUpdateEvent>(IPC.chatUpdate, listener),
  onChatLive: (listener) => subscribe<ChatLiveEvent>(IPC.chatLive, listener),
  onCursorFooter: (listener) => subscribe<CursorFooterEvent>(IPC.cursorFooter, listener),
  cursorPick: (hostId, paneId, pick, binding) => ipcRenderer.invoke(IPC.cursorPick, hostId, paneId, pick, binding),
  openCodePick: (hostId, paneId, model, binding) => ipcRenderer.invoke(IPC.openCodePick, hostId, paneId, model, binding),
  grokPick: (hostId, paneId, pick, files, binding) => ipcRenderer.invoke(IPC.grokPick, hostId, paneId, pick, files, binding),
  onPaneMode: (listener) => subscribe<PaneModeEvent>(IPC.paneMode, listener),
  modePick: (hostId, paneId, agent, target, binding) => ipcRenderer.invoke(IPC.modePick, hostId, paneId, agent, target, binding),
  chatImage: (path) => ipcRenderer.invoke(IPC.chatImage, path),
  slashEntries: (hostId, paneId, character, word, more) => ipcRenderer.invoke(IPC.slashEntries, hostId, paneId, character, word, more),
  chatBlobImage: (blob, hostId, slot) => ipcRenderer.invoke(IPC.chatBlobImage, blob, hostId, slot),
  ghosttyInfo: (hostId, paneId) => ipcRenderer.invoke(IPC.ghosttyInfo, hostId, paneId),
  openInGhostty: (hostId, paneId) => ipcRenderer.invoke(IPC.ghosttyOpen, hostId, paneId),
  copyText: (text) => ipcRenderer.send(IPC.clipboardWrite, text),
  uploadAttachment: (hostId, data, extension, uploadId) =>
    uploadId === undefined
      ? ipcRenderer.invoke(IPC.attachmentUpload, hostId, data, extension)
      : ipcRenderer.invoke(IPC.attachmentUpload, hostId, data, extension, uploadId),
  cancelUpload: (uploadId) => ipcRenderer.send(IPC.attachmentCancel, uploadId),
  discardAttachment: (hostId, path) => ipcRenderer.invoke(IPC.attachmentDiscard, hostId, path),
  clipboardFiles: () => ipcRenderer.invoke(IPC.clipboardFiles),
  startCommands: (hostId) => ipcRenderer.invoke(IPC.startCommands, hostId),
  saveStartCommand: (hostId, kind, command) => ipcRenderer.invoke(IPC.startCommandSave, hostId, kind, command),
  saveUpdateCommand: (hostId, kind, command) => ipcRenderer.invoke(IPC.updateCommandSave, hostId, kind, command),
  writeSharedSidebar: (hostId, place, arrangement, intent) => ipcRenderer.invoke(IPC.sidebarSharedWrite, hostId, place, arrangement, intent),
  runAgentUpdate: (hostId, request) => ipcRenderer.invoke(IPC.agentUpdateRun, hostId, request),
  fanoutPreflight: (request) => ipcRenderer.invoke(IPC.fanoutPreflight, request),
  fanoutCreate: (brief) => ipcRenderer.invoke(IPC.fanoutCreate, brief),
  fanoutInspect: (request) => ipcRenderer.invoke(IPC.fanoutInspect, request),
  fanoutCheckMerge: (request) => ipcRenderer.invoke(IPC.fanoutCheckMerge, request),
  fanoutMergeBack: (request) => ipcRenderer.invoke(IPC.fanoutMergeBack, request),
  newAgent: (hostId, request, startId) =>
    startId === undefined ? ipcRenderer.invoke(IPC.newAgent, hostId, request) : ipcRenderer.invoke(IPC.newAgent, hostId, request, startId),
  onNewAgentProgress: (listener) => subscribe<NewAgentProgress>(IPC.newAgentProgress, listener),
  newAgentShown: (startId, paneId) => ipcRenderer.invoke(IPC.newAgentShown, startId, paneId),
  // An agent's model list on a machine, and each change of one.
  modelCatalog: (hostId, agent) => ipcRenderer.invoke(IPC.modelCatalog, hostId, agent),
  refreshModelCatalog: (hostId, agent) => ipcRenderer.invoke(IPC.modelCatalogRefresh, hostId, agent),
  onModelCatalog: (listener) => subscribe<ModelCatalogChange>(IPC.modelCatalogChanged, listener),
  // Antigravity CLI's shell compaction override for a machine, and each change of it.
  agyCompactOverride: (hostId, cardOpened) => ipcRenderer.invoke(IPC.agyCompactOverride, hostId, cardOpened === true),
  onAgyCompactOverride: (listener) => subscribe<AgyCompactOverrideChange>(IPC.agyCompactOverrideChanged, listener),
  modelPick: (hostId, paneId, pick, binding) => ipcRenderer.invoke(IPC.modelPick, hostId, paneId, pick, binding),
  newWorkspace: (hostId, request) => ipcRenderer.invoke(IPC.newWorkspace, hostId, request),
  fileIndex: (hostId, paneId) => ipcRenderer.invoke(IPC.fileIndex, hostId, paneId),
  listeningPorts: (hostId) => ipcRenderer.invoke(IPC.listeningPorts, hostId),
  browseFolder: (hostId, directory) => ipcRenderer.invoke(IPC.folderBrowse, hostId, directory),
  pickFolder: (hostId, typed) => ipcRenderer.invoke(IPC.folderPick, hostId, typed),
  openDrawerShell: (hostId, request) => ipcRenderer.invoke(IPC.drawerShellOpen, hostId, request),
  changesAgent: (hostId, paneId) => ipcRenderer.invoke(IPC.changesAgent, hostId, paneId),
  changesDiff: (hostId, paneId, request) => ipcRenderer.invoke(IPC.changesDiff, hostId, paneId, request),
  changesOverview: (hostId) => ipcRenderer.invoke(IPC.changesOverview, hostId),
  closeChanges: () => ipcRenderer.send(IPC.changesClose),
  onChangesUpdated: (listener) => subscribe<ChangesUpdatedEvent>(IPC.changesUpdated, listener),
  watchLayout: (hostId, paneId) => ipcRenderer.send(IPC.layoutWatch, hostId, paneId),
  onLayoutUpdate: (listener) => subscribe<LayoutUpdateEvent>(IPC.layoutUpdate, listener),
  paneAction: (hostId, action) => ipcRenderer.invoke(IPC.paneAction, hostId, action),
  renameWorkspace: (hostId, request) => ipcRenderer.invoke(IPC.renameWorkspace, hostId, request),
  onAppCommand: (listener) => subscribe<AppCommand>(IPC.appCommand, listener),
  onViewCommand: (listener) => subscribe<ViewCommand>(IPC.viewCommand, listener),
  onPasteMatchStyle: (listener) => {
    pasteStyleListeners.add(listener);
    return () => {
      pasteStyleListeners.delete(listener);
    };
  },
  appCommandDone: (id) => ipcRenderer.send(IPC.appCommandDone, id),
  awayState: () => ipcRenderer.invoke(IPC.awayState),
  onAwayUpdate: (listener) => subscribe<AwayViewState>(IPC.awayUpdate, listener),
  awayShown: () => ipcRenderer.send(IPC.awayShown),
  awayMarkSeen: () => ipcRenderer.send(IPC.awayMarkSeen),
  searchConversations: (query) => ipcRenderer.send(IPC.searchRun, query),
  searchExpand: (macId, paneId) => ipcRenderer.send(IPC.searchExpand, macId, paneId),
  searchRetry: (macId) => ipcRenderer.send(IPC.searchRetry, macId),
  searchClose: () => ipcRenderer.send(IPC.searchClose),
  onSearchUpdate: (listener) => subscribe<SearchViewState>(IPC.searchUpdate, listener),
  loadDrafts: () => ipcRenderer.invoke(IPC.draftsLoad),
  saveDraft: (hostId, paneId, draft) => ipcRenderer.send(IPC.draftSave, hostId, paneId, draft),
  onDraftsChanged: (listener) => subscribe<DraftsChangedEvent>(IPC.draftsChanged, listener),
  keptDraft: (id, action) => ipcRenderer.invoke(IPC.draftKept, id, action),
  keepDraft: (hostId, paneId, text, outcome) => ipcRenderer.invoke(IPC.draftKeep, hostId, paneId, text, outcome),
  uploadsCount: (hostId, fresh) => (fresh === true ? ipcRenderer.invoke(IPC.uploadsCount, hostId, true) : ipcRenderer.invoke(IPC.uploadsCount, hostId)),
  deleteUploadsNow: (hostId) => ipcRenderer.invoke(IPC.uploadsDeleteNow, hostId),
  checkForUpdates: () => ipcRenderer.invoke(IPC.checkForUpdates),
  openLicenses: () => ipcRenderer.invoke(IPC.openLicenses),
  // A link in Chat or the Terminal, to the default browser (main checks it is http or https).
  // With the machine that showed it: another machine's localhost opens through a port forward (main decides).
  openLink: (url, context) => (context === undefined ? ipcRenderer.send(IPC.openLink, url) : ipcRenderer.send(IPC.openLink, url, context)),
  stopPortForward: (hostId, remotePort) => ipcRenderer.invoke(IPC.portForwardStop, hostId, remotePort),
  listPortForwards: () => ipcRenderer.invoke(IPC.portForwardList),
  onPortForwardNotice: (listener) => subscribe<PortForwardNotice>(IPC.portForwardNotice, listener),
  // About's Report a problem and Send feedback: which one only; main builds and checks the address.
  openFeedback: (kind) => ipcRenderer.send(IPC.openFeedback, kind),
  speedRecord: (record) => ipcRenderer.send(IPC.speedRecord, record),
  copySpeedTimings: () => ipcRenderer.invoke(IPC.copySpeedTimings),
  // The app's own updates.
  catalogState: () => ipcRenderer.invoke(IPC.catalogState),
  onCatalogState: (listener) => subscribe<CatalogState>(IPC.catalogChanged, listener),
  setCatalogAutoRefresh: (on) => ipcRenderer.invoke(IPC.setCatalogAutoRefresh, on),
  refreshCatalogNow: () => ipcRenderer.invoke(IPC.refreshCatalogNow),
  updateState: () => ipcRenderer.invoke(IPC.updateState),
  onUpdateState: (listener) => subscribe<UpdateView>(IPC.updateChanged, listener),
  downloadUpdate: () => ipcRenderer.invoke(IPC.updateDownload),
  installUpdate: () => ipcRenderer.invoke(IPC.updateInstall),
  setAutomaticUpdates: (on) => ipcRenderer.invoke(IPC.updateAutomatic, on === true),
  // The notifications, the Dock badge and the menu bar item (main checks the report).
  reportNeedsYou: (report: NeedsYouReport) => ipcRenderer.send(IPC.needsYouReport, report),
  notifySettings: () => ipcRenderer.invoke(IPC.notifySettings),
  setNotifySettings: (change: Partial<NotifySettings>) => ipcRenderer.invoke(IPC.notifySettingsSet, change),
  testNotification: () => ipcRenderer.invoke(IPC.notifyTest),
  notifyDelivery: () => ipcRenderer.invoke(IPC.notifyDelivery),
  // Which pane only: main holds the address.
  openNotificationSettings: () => ipcRenderer.send(IPC.notifyOpenSystemSettings),
  // Usage & quota deck, preferences, and background refresh updates.
  usageSnapshot: (request?: UsageSnapshotRequest) =>
    request === undefined ? ipcRenderer.invoke(IPC.usageSnapshot) : ipcRenderer.invoke(IPC.usageSnapshot, request),
  usageFeedUrl: () => ipcRenderer.invoke(IPC.usageFeedUrl),
  setUsageFeedUrl: (url: string | null) => ipcRenderer.invoke(IPC.usageFeedUrlSet, url),
  usagePrefs: () => ipcRenderer.invoke(IPC.usagePrefs),
  setUsagePrefs: (patch: Partial<UsageDeckPrefs>) => ipcRenderer.invoke(IPC.usagePrefsSet, patch),
  onUsageUpdated: (listener) => subscribe<UsageDeckSnapshot>(IPC.usageUpdated, listener),
  setWindowTitle: (title) => ipcRenderer.send(IPC.windowTitle, title),
  reloadWindow: () => ipcRenderer.send(IPC.windowReload),
  onQuitGuardState: (listener) => subscribe<{ readonly visible: boolean; readonly workingCount: number }>(IPC.quitGuardState, listener),
  onRecoveryNotice: (listener) => subscribe<{ readonly reason: string; readonly atMs: number }>(IPC.recoveryNotice, listener),
  qrPairing: {
    thisMacInfo: () => ipcRenderer.invoke(IPC.qrPairingThisMacInfo),
    start: selection => ipcRenderer.invoke(IPC.qrPairingStart, selection),
    status: pid => ipcRenderer.invoke(IPC.qrPairingStatus, pid),
    cancel: () => ipcRenderer.invoke(IPC.qrPairingCancel),
    pendingState: () => ipcRenderer.invoke(IPC.qrPairingPendingState),
    onEvent: (listener) => subscribe<QrPairingEvent>(IPC.qrPairingEvent, listener),
  },
  moshStatus: () => ipcRenderer.invoke(IPC.moshStatus),
  pushWatcher: {
    status: () => ipcRenderer.invoke(IPC.pushWatcherStatus),
    start: (id, expectedSavedHostId, expectedRevision) =>
      ipcRenderer.invoke(
        IPC.pushWatcherStart,
        pushWatcherArg(id),
        pushWatcherArg(expectedSavedHostId),
        pushWatcherArg(expectedRevision),
      ),
    stop: (id, expectedSavedHostId, expectedRevision) =>
      ipcRenderer.invoke(
        IPC.pushWatcherStop,
        pushWatcherArg(id),
        pushWatcherArg(expectedSavedHostId),
        pushWatcherArg(expectedRevision),
      ),
    remove: (id, expectedSavedHostId, expectedRevision) =>
      ipcRenderer.invoke(
        IPC.pushWatcherRemove,
        pushWatcherArg(id),
        pushWatcherArg(expectedSavedHostId),
        pushWatcherArg(expectedRevision),
      ),
  },
  installMosh: () => ipcRenderer.invoke(IPC.moshInstall),
};

contextBridge.exposeInMainWorld("herdrDesktop", bridge);
