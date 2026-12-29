// The window: the sidebar on the left (machines, workspaces, panes; what needs
// you first), the selected pane's terminal on the right, or the empty state.

import { useCallback, useEffect, useMemo, useRef, useState, useSyncExternalStore } from "react";
import { createDefaultFanoutLanes, normalizePosixPath, type FanoutBrief, type FanoutLaneRun, type FanoutMergeCheckBinding, type FanoutMergeConflictCheck, type FanoutMergeLaneTarget, type FanoutMergeResult, type FanoutRepoPreflight, type FanoutRun } from "../shared/fanout";
import { runBindingOf, type SendBinding } from "../shared/send-binding";
import { isStopKey, stopBindingOf } from "../shared/agent-stop";
import { launcherQuotas } from "../shared/usage-quota";
import { FanoutFlow } from "./components/fanout/FanoutFlow";
import { FanoutRunStrip } from "./components/fanout/FanoutRunStrip";
import { agentName } from "./components/agent-kind";

import { buildDesktopSidebar, findRow, nextNeedsYou, rowKey } from "../shared/desktop-sidebar";
import { dropWorkspace, stepWorkspace, workspaceMoveReasons } from "../shared/desktop-sidebar";
import { needsCards } from "./chat/needs-card-store";
import { needsPillKinds } from "../shared/needs-pill";
import { useNeedsYouReport } from "./needs-report";
import { applyCleared } from "../shared/prompt/quiet";
import { applyAgyQuestions } from "../shared/prompt/view";
import { applyStartScreens, startScreenOf } from "../shared/prompt/start-screen";
import { firstCardSelection } from "../shared/prompt/card";
import { readingMatch } from "../shared/prompt/matcher";
import { attachSources } from "./components/attachments";
import { draftKey, isSendable } from "./components/composer-drafts";
import {
  RENDERER_READY,
  type AppCommand,
  type AppInfo,
  type GhosttyAvailability,
  type HostSettings,
  type HostView,
  type FanoutMergeRequest,
  type MainTab,
  type PaneAction,
  type PaneActionResult,
  type QrPairingPendingState,
  type StopRunGuard,
} from "../shared/ipc-contract";
import { markSeenDone, reconcileSeenDone, type SeenDone } from "../shared/seen-done";
import { adoptArrangement, type SharedArrangement, type SharedWriteIntent } from "../shared/sidebar-shared";
import { SharedSidebarSync, sharedMarksKey } from "./sidebar-shared-sync";
import { emptyFoldState, fold, type SidebarFoldState, type SidebarMode, type SidebarPrioritySectionKind, type SidebarRow } from "../shared/sidebar-model";
import { pendingScopes, restartHolds } from "../shared/chat/pending";
import { agentRestarts } from "./components/restart";
import { HandoffRecents, handoffList, listRows, type HandoffAction, type HandoffTarget } from "../shared/handoff";
import { appShortcut, isFocusTileShortcut, isToggleSidebarShortcut, regionShortcut, sidebarJumpDigit, tileShortcut } from "../shared/app-keys";
import { madePaneKeptMs, newAgentPlaces, newStartId, startableKinds, withMadePanes, type MadePane, type NewAgentPlace, type NewAgentProgress, type NewAgentSplitTarget, type NewAgentWhereChoice } from "../shared/new-agent";
import { defaultWorkspaceName, newWorkspaceMachines, type NewWorkspaceResult } from "../shared/new-workspace";
import { decideTiles, neighbourTile, ratioRequest, sameArrangement, splitRefusal, type PaneLayout, type TileDecision } from "../shared/pane-layout";
import { TileFocus } from "../shared/tile-focus";
import { bindingTexts, paneBindingOf, rowBindingOf, rowRefusal, workspaceBindingOf, workspaceRefusal, type PaneBinding, type WorkspaceBinding } from "../shared/pane-binding";
import {
  nearestAfterClose,
  notAnswering,
  paneRenameKey,
  renameLabel,
  revealRow,
  revealWorkspace,
  workspacePaneOrder,
  workspaceRenameKey,
  renameTargetOf,
  type PaneMenuContext,
  type RenameTarget,
  type SidebarView,
  type WorkspaceMenuContext,
} from "../shared/pane-manage";
import { PaneViews, lastPaneRestore, loadLastPane, saveLastPane, type PaneRef } from "../shared/pane-view";
import { DrawerToggleGate, TerminalDrawers, drawerShellBelongs, drawerShellLabel, drawerShellsCapacity, withShellsBeingMade, type DrawerShellMaking } from "../shared/terminal-drawer";
import { changesToggled, coveredAfter } from "../shared/changes/tabs";
import { loadFontSize, nextFontSize, saveFontSize, type ViewCommand } from "../shared/view-commands";
import { attachSendKeeping, pendingMessages, restoreUnproved } from "./chat/chat-state";
import { ChangesOverview } from "./changes/ChangesOverview";
import { AwayScreen, useAwayState } from "./away/Away";
import { revealRequests } from "./search/reveal";
import { SearchScreen, searchAllText, useSearchState } from "./search/Search";
import { isTooShort, selectedRequest, type SearchOpenRequest } from "../shared/search/view";
import { AddHostDialog } from "./components/AddHostDialog";
import { PairPhoneModal, iosAppUrl, type PairingModalMachine } from "./components/PairPhoneModal";
import { coalescePairingEntries, instantPairingIneligibleReason, isThisMacPairingHost, savedPairingMachine } from "../shared/qr-pairing";
import { UsageModal } from "./components/UsageModal";
import { HostKeyDialog } from "./components/HostKeyDialog";
import { ContextMenu, type MenuItem } from "./components/ContextMenu";
import { EmptyState } from "./components/EmptyState";
import { NewAgentDialog, useLauncherUsage } from "./components/NewAgentDialog";
import type { FolderCalls } from "./components/folder-browse";
import { NewWorkspaceDialog, NewWorkspaceReady } from "./components/NewWorkspaceDialog";
import { Sidebar, listenForJumpHints, visibleSidebarJumpTargets } from "./components/Sidebar";
import { composerDrafts } from "./components/composer-drafts";
import { agentPicks } from "./components/agent-picks";
import { draftPersistence } from "./components/draft-persistence";
import { deliverHandoff, handoffStore } from "./handoff/handoff-state";
import { layoutStore } from "./split/layout-store";
import { ConfirmClose, commandRunningBody } from "./split/ConfirmClose";
import type { DrawerView } from "./terminal/TerminalDrawer";
import { SplitView, type DividerDrag, type TileEntry } from "./split/SplitView";
import { RegionFocus } from "./region-focus";
import { HandoffPickerView, HandoffToastView } from "./handoff/HandoffPicker";
import { PortForwardToast } from "./ports/PortForwardToast";
import { selectInTerminal } from "./terminal/terminal-capture";
import { escapeOwners, keyOwners, useEscapeOwner, useKeyOwner } from "./components/escape-owners";
import { focusReturn, type FocusOwner } from "./components/focus-return";
import { composerSettings } from "./components/composer-settings";
import { SettingsPage, type UpdateReadyPane } from "./settings/SettingsPage";
import { UpdatePill } from "./components/UpdatePill";
import { updateStore } from "./updates/update-store";
import { updateDownloadedToast, updatePill } from "../shared/updates";
import { isSettingsShortcut, loadSettingsPreferences, settingsKey, type SettingsSection } from "../shared/settings";
import { pasteStyle } from "./components/paste-style";
import { CommandPalette, type CommandPaletteAction } from "./components/CommandPalette";
import { needsCardShown } from "./chat/NeedsCard";
import {
  buildQuickJumpCandidates,
  isPanePinned,
  loadSidebarPrefs,
  safePrimaryApproval,
  saveSidebarPrefs,
  setSidebarGrouping,
  togglePinnedPane,
  type SidebarGrouping,
  type SidebarPrefs,
} from "../shared/sidebar-prefs";
import {
  activityMarkerOf,
  agentCompletionSeq,
  applyTriageUndo,
  clearMarkedUnread,
  expireTimedSnoozes,
  isPaneMarkedUnread,
  isPaneSettled,
  isPaneSnoozed,
  loadInboxTriage,
  markUnreadPane,
  nextSnoozeExpiryMs,
  reconcileInboxTriage,
  recordTriageUndo,
  saveInboxTriage,
  settlePane,
  snoozePane,
  triageKey,
  triageUndoLabel,
  unsettlePane,
  wakePane,
  type InboxTriageState,
  type ReconcilePaneSnapshot,
  type SnoozePreset,
  type TriageUndoGroup,
} from "../shared/inbox-triage";
import { applyUiPrefsToRoot, loadUiPrefs, saveUiPrefs, type UiPrefs } from "../shared/ui-prefs";
import { loadRecentPanes, recordRecentPane, saveRecentPanes } from "../shared/recent-panes";
import { chatFindBus, isBlockedFocusTarget } from "./components/find-matches";

const foldKey = "adari.sidebar.fold";
const hostFoldKey = "adari.sidebar.folded-hosts";

function loadFoldedHosts(): Set<string> {
  try {
    const saved: unknown = JSON.parse(localStorage.getItem(hostFoldKey) ?? "[]");
    return new Set(Array.isArray(saved) ? saved.filter((id): id is string => typeof id === "string") : []);
  } catch {
    return new Set();
  }
}

function loadFold(): SidebarFoldState {
  try {
    const saved = localStorage.getItem(foldKey);
    return saved === null ? emptyFoldState : fold.decode(JSON.parse(saved));
  } catch {
    return emptyFoldState;
  }
}

/** This window's own storage (sessionStorage is per window), or null where it is not allowed. */
function windowStorage(): Storage | null {
  try {
    return window.sessionStorage;
  } catch {
    return null;
  }
}

/** Extracts live pane status and decoded `completionSeq` across connected hosts for inbox triage reconciliation. */
function triageSnapshotOfHosts(
  hosts: readonly HostView[],
  nowUnixMs: number,
): { readonly triagePanes: ReconcilePaneSnapshot[]; readonly snapshotHostIds: ReadonlySet<string> } {
  const snapshotHostIds = new Set<string>();
  const triagePanes: ReconcilePaneSnapshot[] = [];
  for (const host of hosts) {
    if (host.topology === null) continue;
    snapshotHostIds.add(host.id);
    const agentsByPane = new Map(host.topology.agents.map((agent) => [agent.paneID, agent]));
    for (const pane of host.topology.panes) {
      const row = findRow(hosts, host.id, pane.paneID, { nowUnixMs, seenDone: {} });
      if (row !== null) {
        const seq = agentCompletionSeq(agentsByPane.get(pane.paneID));
        triagePanes.push({
          hostId: host.id,
          paneId: pane.paneID,
          status: row.status,
          statusSinceUnixMs: row.statusSinceUnixMs,
          ...(seq === undefined ? {} : { completionSeq: seq }),
        });
      }
    }
  }
  return { triagePanes, snapshotHostIds };
}

/** A divider drag the tiles show: the machine, tab and split it began on, and where its line is. */
interface ShownDrag {
  readonly hostId: string;
  readonly tabId: string;
  readonly splitId: string;
  readonly at: number;
}

const sameDrag = (shown: ShownDrag, drag: DividerDrag): boolean =>
  shown.hostId === drag.hostId && shown.tabId === drag.layout.tabId && shown.splitId === drag.divider.splitId;

interface Selection {
  readonly hostId: string;
  readonly paneId: string;
}

/**
 * The inline rename open now. A pane's field is drawn on its
 * row and bound to the pane as the sidebar showed it when the field opened
 * (rowBindingOf); a workspace's on its header, bound to the machine's
 * connection then (workspaceBindingOf). Its slot and the name it opened with
 * go to the sidebar.
 */
type Renaming =
  | {
      readonly kind: "pane";
      readonly hostId: string;
      readonly paneId: string;
      readonly key: string;
      readonly initial: string;
      readonly binding: PaneBinding;
      /** The pane, or its tab (the name shown was the tab's label), as the menu opened. */
      readonly target: RenameTarget;
    }
  | {
      readonly kind: "workspace";
      readonly hostId: string;
      readonly workspaceId: string;
      readonly key: string;
      readonly initial: string;
      readonly binding: WorkspaceBinding;
    };

/** A main-process refusal as the toast puts it (Electron's "Error invoking remote method …" taken off). */
function failureText(failure: unknown): string {
  return String(failure instanceof Error ? failure.message : failure).replace(/^Error invoking remote method '[^']+': (Error: )?/, "");
}

const hidden: GhosttyAvailability = { shown: false };

function sameAvailability(a: GhosttyAvailability, b: GhosttyAvailability): boolean {
  return JSON.stringify(a) === JSON.stringify(b);
}

/** How long a note (Ghostty did not open) stays. */
const noticeMs = 8_000;
/** How long a hand-off toast stays. */
const handoffToastMs = 6_000;

/** This window's localStorage, or null where it is not allowed. */
function localStore(): Storage | null {
  try {
    return window.localStorage ?? null;
  } catch {
    return null;
  }
}

const wait = (ms: number): Promise<void> => new Promise((resolve) => setTimeout(resolve, ms));

/** For captures: the first element matching `selector`, waited for up to `timeoutMs` (a read answers a moment later). */
async function waitForElement(selector: string, timeoutMs: number): Promise<HTMLElement | null> {
  const until = Date.now() + timeoutMs;
  for (;;) {
    const found = document.querySelector(selector);
    if (found !== null || Date.now() >= until) return found as HTMLElement | null;
    await new Promise((resolve) => setTimeout(resolve, 50));
  }
}

/** Two frames, so a command's effect is painted before it is acknowledged. */
function afterPaint(): Promise<void> {
  return new Promise((resolve) => requestAnimationFrame(() => requestAnimationFrame(() => resolve())));
}

/** The tab a split shows, as its header names it: its label (or number) and workspace. */
/** The selected pane's tab layout as the window has it now (null: not read yet). */
function selectedLayoutOf(hosts: readonly HostView[], selected: Selection): PaneLayout | null {
  const tabId = hosts.find((host) => host.id === selected.hostId)?.topology?.panes.find((pane) => pane.paneID === selected.paneId)?.tabID ?? null;
  return layoutStore.layoutFor(selected.hostId, tabId);
}

function tabTitle(host: HostView, row: SidebarRow): string {
  const tab = host.topology?.tabs.find((candidate) => candidate.tabID === row.tabID);
  const label = tab === undefined ? "" : tab.label !== "" ? tab.label : `Tab ${String(tab.number)}`;
  return label === "" ? row.workspaceLabel : `${label} · ${row.workspaceLabel}`;
}

/** The focus is inside a terminal drawer (its shell, its header). */
function focusInDrawer(): boolean {
  if (typeof document === "undefined") return false;
  const active = document.activeElement as { closest?: (selector: string) => unknown } | null;
  return active?.closest?.(".tdr") != null;
}

/** The focus is inside a live terminal canvas host (Cmd+K stays the terminal's own there). */
function focusInTerminal(): boolean {
  if (typeof document === "undefined") return false;
  const active = document.activeElement as { closest?: (selector: string) => unknown } | null;
  return active?.closest?.(".term-host") != null;
}

/** The focus is inside Chat's composer box. */
function focusInComposer(): boolean {
  if (typeof document === "undefined") return false;
  const active = document.activeElement as { closest?: (selector: string) => unknown } | null;
  return active?.closest?.(".cmp") != null;
}

/** Where the keyboard goes back to when a drawer closes: the text field focused as it opens (or the last one), never one in a drawer. */
function focusBeforeDrawer(): FocusOwner | null {
  if (typeof document === "undefined") return null;
  const owner = focusReturn.owner(document.activeElement);
  return owner === null || owner.closest?.(".tdr") != null ? null : owner;
}

/** The folder a drawer's shells open in: the agent pane's, else its workspace's (its first pane's), else null (not known). */
function drawerFolderOf(host: HostView, row: SidebarRow): string | null {
  if (row.cwd !== undefined && row.cwd !== "") return row.cwd;
  return newAgentPlaces([host]).find((place) => place.workspaceId === row.workspaceID)?.folder ?? null;
}

/** Each agent whose update is ready (its machine said so), with its name and where it runs, and its CLI. */
function updateReadyPanes(hosts: readonly HostView[]): UpdateReadyPane[] {
  const panes: UpdateReadyPane[] = [];
  for (const host of hosts) {
    for (const paneId of host.updateReady ?? []) {
      const row = findRow(hosts, host.id, paneId, { nowUnixMs: Date.now(), seenDone: {} });
      if (row !== null) panes.push({ hostId: host.id, paneId, name: row.name, place: `${row.workspaceLabel} · ${host.name}`, kind: row.kind, workspaceId: row.workspaceID });
    }
  }
  return panes;
}

/**
 * At most one tile shows Changes (a window has one Changes read):
 * the focused tile when its view is Changes, else the first in Herdr's order;
 * any other tile picked on Changes shows Chat until it is the one.
 */
export function oneChangesTile(entries: readonly TileEntry[], focusedPaneId: string): TileEntry[] {
  const changes = (entry: TileEntry): boolean => entry.view === "changes" && entry.row !== null && entry.row.isAgent;
  const shown = entries.find((entry) => entry.paneId === focusedPaneId && changes(entry)) ?? entries.find(changes);
  return entries.map((entry) => (entry.view === "changes" && entry !== shown ? { ...entry, view: "chat" } : entry));
}

interface LaneStartIdentity {
  readonly paneId: string;
  readonly tabId: string;
  readonly workspaceId: string;
  readonly terminalID: string;
  readonly connection?: number;
}
type BoundLane = FanoutLaneRun & { readonly binding?: SendBinding; readonly startIdentity?: LaneStartIdentity };
type ActiveRun = Omit<FanoutRun, "lanes"> & { readonly lanes: readonly BoundLane[] };
type FanoutSheet =
  | { step: 1; place: NewAgentPlace; brief: FanoutBrief; preflight?: FanoutRepoPreflight }
  | { step: 3; runId: string; check?: FanoutMergeConflictCheck; result?: FanoutMergeResult; inspectionError?: string; message?: string };

function laneHost(hosts: readonly HostView[], hostId: string, lane: BoundLane) {
  const host = hosts.find(h => h.id === hostId && h.kind === "local" && h.state === "connected");
  const { binding, paneId, startIdentity } = lane;
  if (!host || !paneId || !binding || !startIdentity || startIdentity.terminalID === "" || binding.terminalID === "") return null;
  if (startIdentity.paneId !== paneId || binding.terminalID !== startIdentity.terminalID) return null;
  if (startIdentity.connection !== undefined && host.connection !== startIdentity.connection) return null;
  const pane = host.topology?.panes.find(p => p.paneID === paneId);
  if (!pane || pane.workspaceID !== startIdentity.workspaceId || pane.tabID !== startIdentity.tabId || pane.terminalID !== startIdentity.terminalID) return null;
  const live = runBindingOf(host, paneId, true);
  if (live.kind !== binding.kind || live.terminalID !== binding.terminalID ||
      (binding.session && binding.session !== live.session) ||
      (binding.run && (live.run?.connection !== binding.run.connection || live.run.arrival !== binding.run.arrival))) return null;
  return host;
}

function hasVerifiedLanePane(hosts: readonly HostView[], run: ActiveRun, lane: BoundLane): boolean {
  if (lane.status === "error" || !lane.paneId || !lane.startIdentity || lane.startIdentity.terminalID === "") return false;
  if (lane.binding) return laneHost(hosts, run.brief.hostId, lane) !== null;
  if (lane.status !== "starting") return false;
  const id = lane.startIdentity;
  return hosts.some(h =>
    h.id === run.brief.hostId && h.kind === "local" && h.state === "connected" &&
    (id.connection === undefined || h.connection === id.connection) &&
    h.topology?.panes.some(p =>
      p.paneID === id.paneId && p.workspaceID === id.workspaceId &&
      p.tabID === id.tabId && p.terminalID === id.terminalID
    )
  );
}

function syncFanout(run: ActiveRun, hosts: readonly HostView[]): ActiveRun {
  let changed = false;
  const lanes = run.lanes.map((lane: BoundLane): BoundLane => {
    if (!lane.paneId || !lane.binding || lane.status === "error") return lane;
    const host = laneHost(hosts, run.brief.hostId, lane);
    const row = host && findRow([host], host.id, lane.paneId, { nowUnixMs: Date.now() });
    const status = !row?.isAgent ? "stopped" : row.glyph === "needsYou" ? "needs_you"
      : row.status === "working" ? "working" : row.status === "done" || row.status === "idle" ? "ready" : "stopped";
    if (status === lane.status) return lane;
    changed = true;
    return { ...lane, status };
  });
  return changed ? { ...run, lanes } : run;
}

function canDismissRun(run: ActiveRun, mergedNow: readonly string[] = []): boolean {
  if (run.lanes.some(l => l.status === "starting" || l.status === "working")) return false;
  const merged = new Set([...run.mergedBranches, ...mergedNow]);
  return !run.lanes.some(l => !l.reportOnly && !merged.has(l.branch) && l.status !== "error");
}

function mergeRequest(run: FanoutRun, targets?: readonly FanoutMergeLaneTarget[], binding?: FanoutMergeCheckBinding): FanoutMergeRequest {
  if (binding?.runId !== run.id || binding.selectionGeneration === undefined || !run.baseSha || !targets?.length) {
    throw new Error("Refresh the lane checks before merging.");
  }
  return {
    hostId: run.brief.hostId, runId: run.id, selectionGeneration: binding.selectionGeneration, baseSha: run.baseSha,
    targets: targets.map(({ laneId, branch, headSha, worktreePath }) => {
      const lane = run.lanes.find(l => l.id === laneId);
      if (!laneId || !headSha || !worktreePath || lane?.status !== "ready" || lane.reportOnly) throw new Error("Lane is not ready to merge.");
      if (lane.dirty) throw new Error(`Commit changes in ${lane.roleName} before merging, then reopen Merge back.`);
      return { laneId, branch, headSha, worktreePath };
    }),
  };
}

export function App() {
  const bridge = window.herdrDesktop;
  const [info, setInfo] = useState<AppInfo | null>(null);
  const [hosts, setHosts] = useState<HostView[] | null>(null);
  const fanoutPrefs = loadSettingsPreferences(localStore());
  const fanoutEnabled = fanoutPrefs.worktreeFanoutEnabled;
  const [runs, setRuns] = useState<ActiveRun[]>([]);
  const [sheet, setSheet] = useState<FanoutSheet | null>(null);
  const [fanoutError, setFanoutError] = useState<string | null>(null);
  const [fanoutBusy, setFanoutBusy] = useState<"starting" | "checking" | "merging" | null>(null);
  const fanoutDialog = useRef<HTMLDialogElement>(null);
  const fanoutOpen = fanoutEnabled && sheet !== null;
  useKeyOwner(fanoutOpen);
  useEscapeOwner(fanoutOpen);
  const { usage: fanoutUsage, nowMs: quotaTime } = useLauncherUsage(fanoutOpen && sheet.step === 1);
  const [foldState, setFoldState] = useState<SidebarFoldState>(loadFold);
  // Each machine's order and folded workspaces, shared with the iPhone and iPad app through the machine's
  // `~/.adari/sidebar.json` (sidebar-shared-sync.ts): main's reads taken in, the window's changes written.
  const sharedSync = useRef<SharedSidebarSync | null>(null);
  sharedSync.current ??= new SharedSidebarSync(foldState, {
    adopt: (hostId, arrangement) => setFoldState((state) => adoptArrangement(state, hostId, arrangement)),
    ...(bridge.writeSharedSidebar === undefined
      ? {}
      : {
          write: (hostId: string, place: string, arrangement: SharedArrangement, intent: SharedWriteIntent) =>
            bridge.writeSharedSidebar!(hostId, place, arrangement, intent),
        }),
    loadMarks: () => JSON.parse(localStorage.getItem(sharedMarksKey) ?? "null") as unknown,
    saveMarks: (marks) => localStorage.setItem(sharedMarksKey, JSON.stringify(marks)),
  });
  const [foldedHosts, setFoldedHosts] = useState<Set<string>>(loadFoldedHosts);
  const [search, setSearch] = useState<string | null>(null);
  const [selection, setSelection] = useState<Selection | null>(null);
  // The machine dialog: Add (null settings) or Edit (a saved machine's settings).
  const [hostDialog, setHostDialog] = useState<{ editing: HostSettings | null } | null>(null);
  // On-demand Multi-Host Subscription Usage & Quota Deck modal.
  const [usageOpen, setUsageOpen] = useState(false);
  const [pairing, setPairing] = useState<readonly PairingModalMachine[] | null>(null);
  const pairingOpenGenRef = useRef(0);
  const [pairingPending, setPairingPending] = useState<QrPairingPendingState | null>(null);
  const [pairingWarning, setPairingWarning] = useState<string | null>(null);
  useEffect(() => {
    const qr = bridge.qrPairing;
    if (!qr) return;
    let active = true;
    void qr.pendingState?.().then(state => {
      if (active) setPairingPending(state.pendingCount > 0 ? state : null);
    }).catch(() => undefined);
    const unsub = qr.onEvent?.(event => {
      if (event.kind === "dismiss") {
        pairingOpenGenRef.current += 1;
        setPairing(null);
      } else if (event.kind === "pending") {
        setPairingPending(event.state.pendingCount > 0 ? event.state : null);
        if (event.state.pendingCount === 0) setPairingWarning(null);
      }
    });
    return () => {
      active = false;
      unsub?.();
    };
  }, [bridge.qrPairing]);
  // Persisted sidebar grouping ("host" | "status" | "project") and pinned pane keys ("hostId::paneId").
  const [sidebarPrefs, setSidebarPrefs] = useState<SidebarPrefs>(() => loadSidebarPrefs(localStore()));
  const sidebarPrefsRef = useRef<SidebarPrefs>(sidebarPrefs);
  sidebarPrefsRef.current = sidebarPrefs;
  // Interface scale (90-120%) and subtle surface contrast preset.
  const [uiPrefs, setUiPrefs] = useState<UiPrefs>(() => loadUiPrefs(localStore()));
  // Up to 12 most recently visited panes for Command Palette empty-query ranking.
  const [recentPaneKeys, setRecentPaneKeys] = useState<string[]>(() => loadRecentPanes(localStore()));
  // Mac Inbox Triage state (Snooze, Settle, Mark Unread) and 5-second grouped Cmd+Z undo toast.
  const [triage, setTriage] = useState<InboxTriageState>(() => loadInboxTriage(localStore()));
  const triageRef = useRef<InboxTriageState>(triage);
  triageRef.current = triage;
  const [triageUndo, setTriageUndo] = useState<TriageUndoGroup | null>(null);
  const triageUndoRef = useRef<TriageUndoGroup | null>(triageUndo);
  triageUndoRef.current = triageUndo;
  // Collapsible sidebar (Cmd+B / Command Palette), controlled group folds, and Cmd-hold 1..9 jump hints.
  const [sidebarCollapsed, setSidebarCollapsed] = useState(false);
  const [pinnedFolded, setPinnedFolded] = useState(false);
  const [foldedProjects, setFoldedProjects] = useState<Set<string>>(() => new Set());
  const toggleProjectGroup = useCallback((key: string) => {
    setFoldedProjects((current) => {
      const next = new Set(current);
      if (next.has(key)) next.delete(key);
      else next.add(key);
      return next;
    });
  }, []);
  const [cmdHoldActive, setCmdHoldActive] = useState(false);
  const cmdHoldActiveRef = useRef(false);
  cmdHoldActiveRef.current = cmdHoldActive;
  // Hold Cmd+Q quit guard overlay and crash/unresponsive auto-recovery banner.
  const [quitGuard, setQuitGuard] = useState<{ readonly visible: boolean; readonly workingCount: number }>({
    visible: false,
    workingCount: 0,
  });
  const [recoveryNotice, setRecoveryNotice] = useState<string | null>(null);
  // Global Cmd+K quick-jump and command palette.
  const [paletteOpen, setPaletteOpen] = useState(false);
  const paletteBack = useRef<FocusOwner | null>(null);
  const [paletteQuery, setPaletteQuery] = useState("");
  const openPalette = useCallback((query = "") => {
    setPaletteQuery(query);
    paletteBack.current = focusReturn.owner(typeof document === "undefined" ? null : document.activeElement);
    setPaletteOpen(true);
  }, []);
  const closePalette = useCallback((restoreFocus = true) => {
    setPaletteOpen(false);
    const back = paletteBack.current;
    paletteBack.current = null;
    if (restoreFocus) focusReturn.restore(back);
  }, []);
  const handleSetGrouping = useCallback((grouping: SidebarGrouping) => {
    setSidebarPrefs((prefs) => setSidebarGrouping(prefs, grouping));
  }, []);
  const handleTogglePin = useCallback((hostId: string, paneId: string) => {
    setSidebarPrefs((prefs) => togglePinnedPane(prefs, hostId, paneId));
  }, []);
  // The first machine whose new host key waits for Trust or Cancel.
  const askingHost = hosts?.find((host) => host.hostKey !== undefined);
  // The view Changes was opened over on the open pane (⌃⌘C goes back to it), and the across-agents screen.
  const [changesCovered, setChangesCovered] = useState<MainTab | null>(null);
  const [overviewShown, setOverviewShown] = useState(false);
  const [now, setNow] = useState(() => Date.now());
  const [seenDone, setSeenDone] = useState<SeenDone>({});
  // The terminal's text size (⌘+ / ⌘- / ⌘0), kept per window; the message box over the terminal (⇧⌘T).
  const [fontSize, setFontSize] = useState(() => loadFontSize(windowStorage()));
  const [boxShown, setBoxShown] = useState(false);
  // Open in Ghostty for the selected pane (the header action), a row's menu, and the note when it did not open.
  const [ghostty, setGhostty] = useState<GhosttyAvailability>(hidden);
  const [rowMenu, setRowMenu] = useState<{ x: number; y: number; items: MenuItem[] } | null>(null);
  const [notice, setNotice] = useState<string | null>(null);
  /** New agent's dialog, for the workspace it opened for (null: the first), and Where it opens set to. */
  const [newAgent, setNewAgent] = useState<{
    wanted: { hostId: string; workspaceId: string } | null;
    where?: NewAgentWhereChoice;
    target?: NewAgentSplitTarget | null;
    /** The folder it opens with (a new workspace's Start an agent in it), else the workspace's own. */
    folder?: string;
    /** For exactly that workspace (Start an agent in it): no fallback to another. */
    exact?: boolean;
  } | null>(null);
  /** New workspace's dialog: the machine it opens on (null: the first) and a folder it opens with (set only by a capture). */
  const [newWorkspace, setNewWorkspace] = useState<{ wanted: string | null; folder?: string } | null>(null);
  /** A workspace just made: the main area offers Start an agent in it until another pane or screen is opened. */
  const [made, setMade] = useState<{ hostId: string; hostName: string; workspaceId: string; label: string; folder: string; elsewhere: string | null } | null>(null);
  /** Closing a working agent's pane: asked once. */
  // A working agent's close waits for your yes, bound to the pane as it was when you pressed Close.
  // A row's close (or the header's before its tab's layout came) is bound as the sidebar shows the pane (`from: "row"`).
  // A terminal drawer's shell with a command running asks here too (`body`), and its
  // yes closes it out of its drawer (`drawerOwner`, the agent pane whose drawer holds it).
  const [closing, setClosing] = useState<{ hostId: string; paneId: string; name: string; binding: PaneBinding; from?: "row"; body?: string; drawerOwner?: string } | null>(null);
  const [renaming, setRenaming] = useState<Renaming | null>(null);
  const renamingRef = useRef<Renaming | null>(null);
  renamingRef.current = renaming;
  /** A divider being dragged, or let go until Herdr answers: its machine, tab and split, and where its line is. */
  const [drag, setDrag] = useState<ShownDrag | null>(null);
  // Focus tile per machine and tab, this window's own and kept across restarts (shared/tile-focus.ts).
  const tileFocus = useMemo(() => new TileFocus(localStore()), []);
  useSyncExternalStore(tileFocus.subscribe, tileFocus.version, tileFocus.version);
  // ⌥⌘↩ and View › Focus Tile may both come for one press on the Mac: one toggle.
  const focusTileGate = useMemo(() => new DrawerToggleGate(), []);
  // Past 4 panes: each tab's 4 shown and its focused pane, so a pane brought in takes the focused one's place.
  const overflowShown = useRef(new Map<string, { readonly slots: readonly string[]; readonly focused: string }>());
  // F6 and ⇧F6 between the window's regions, back to where the focus last was in each.
  const regions = useMemo(() => (typeof document === "undefined" ? null : new RegionFocus(document)), []);
  // The latest snapshot and selection, for seeing a Done at the moment a pane is opened or left.
  const hostsRef = useRef<readonly HostView[]>([]);
  const selectionRef = useRef<Selection | null>(null);
  // The view each pane shows: Chat for an agent, Terminal for a shell, your last pick on a pane kept.
  const views = useMemo(() => new PaneViews(localStore()), []);
  const [, setViewsVersion] = useState(0);
  // The pane open when the app last ran, until it is back (or gone, or you open another).
  const restoring = useRef<PaneRef | null>(loadLastPane(localStore()));
  // Each agent pane's terminal drawer (its shells, height, open), kept per machine and
  // pane across restarts; the drawers a shell is being made for, their one-line notes, whether the shown drawer's
  // shell takes the keys (and a signal that gives them again), and where the keyboard goes back to when it closes.
  const drawers = useMemo(() => new TerminalDrawers(localStore()), []);
  const drawersVersion = useSyncExternalStore(drawers.subscribe, drawers.version, drawers.version);
  const drawerMaking = useRef(new Set<string>());
  // Each drawer's shell being made (its workspace, the panes listed as it was asked for), so the snapshot that
  // lists the new pane before main's answer names it draws no sidebar row for it meanwhile.
  const drawerMakingShells = useRef(new Map<string, DrawerShellMaking>());
  const [drawerOpening, setDrawerOpening] = useState<ReadonlySet<string>>(() => new Set());
  const [shellReview, setShellReview] = useState<{ key: string; shellId: string; text: string } | null>(null);
  const drawerRequestGen = useRef(0);
  const [drawerNotes, setDrawerNotes] = useState<Readonly<Record<string, string>>>({});
  const [drawerKeys, setDrawerKeys] = useState<{ wants: boolean; signal: number }>({ wants: false, signal: 0 });
  const drawerReturn = useRef<FocusOwner | null>(null);
  const drawerGate = useMemo(() => new DrawerToggleGate(), []);
  // "While you were away": the main process's digest, and whether its screen fills the main area.
  const away = useAwayState(bridge);
  const [awayOpen, setAwayOpen] = useState(false);
  const awayShown = useCallback(() => bridge.awayShown(), [bridge]);
  // "Search conversations" (⇧⌘F): its screen in the main area, the query, the main process's results.
  const [searchOpen, setSearchOpen] = useState(false);
  const [conversationQuery, setConversationQuery] = useState("");
  const searchState = useSearchState(bridge);
  // Settings over the main area (its section; null: closed). The pane under it stays as it was, so
  // Esc, its close button and ⌘, again go back to it with the focus where it was (focus-return.ts).
  const [settings, setSettings] = useState<SettingsSection | null>(null);
  const settingsRef = useRef<SettingsSection | null>(null);
  settingsRef.current = settings;
  const settingsSection = useRef<SettingsSection>("machines");
  const settingsBack = useRef<FocusOwner | null>(null);
  const settingsRestore = useRef(false);
  /** The last ⌘, (the page's key, or the menu's): on the Mac both may come for one press, and count as one. */
  const settingsToggled = useRef<{ source: "key" | "menu"; at: number } | null>(null);

  // Every snapshot also reconciles the seen Done sets: a pane that left done is
  // forgotten, so its next Done shows as new (both updates land in one render).
  // And the pending bubbles: a pane gone or no longer an agent's forgets its
  // own; a new terminal or agent session drops them with a quiet line.
  // The machines as Herdr sent them; the page shows them with the cleared panes working.
  const herdrHosts = useRef<HostView[] | null>(null);
  // New agent's panes made and not listed yet, shown from Herdr's own answer
  // until a snapshot lists them, main lets them go (its lists' madePanes), their machine's connection changes, their
  // start failed and closed them, or madePaneKeptMs passed (shared/new-agent.ts withMadePanes). `lists`: how many
  // machine lists main sent this page so far.
  const madePanes = useRef<MadePane[]>([]);
  const lists = useRef(0);
  const applyHosts = useCallback((incoming: HostView[], fromMain: boolean) => {
    if (fromMain) lists.current += 1;
    // A new read of a machine's shared sidebar file, taken by the rules (never waited for: the window's own shows first).
    if (fromMain) sharedSync.current?.receive(incoming);
    herdrHosts.current = incoming;
    const made = withMadePanes(incoming, madePanes.current, Date.now(), lists.current);
    madePanes.current = made.kept;
    // And a pane showing Codex's hook review as needing you, and a done or idle agy pane showing one of agy's questions.
    const next = applyStartScreens(applyAgyQuestions(applyCleared(made.hosts, needsCards.all()), needsCards.all()));
    hostsRef.current = next;
    handoffStore.setHosts(next);
    views.prune(next);
    // A gone pane's drawer, and a gone shell out of its drawer.
    drawers.prune(next);
    setHosts(next);
    setRuns(current => current.length ? current.map(run => syncFanout(run, next)) : current);
    setSeenDone((seen) => reconcileSeenDone(seen, next));
    const reconcileAt = Date.now();
    const { triagePanes, snapshotHostIds } = triageSnapshotOfHosts(next, reconcileAt);
    setTriage((current) => reconcileInboxTriage(current, triagePanes, snapshotHostIds, reconcileAt));
    const { scopes, covers, kinds } = pendingScopes(next, restartHolds.held(next, Date.now()));
    pendingMessages.reconcile(scopes, covers, kinds);
    // A Model or Effort pick held for its pane's next turn goes, or is dropped, by this snapshot.
    agentPicks.syncHosts(next);
  }, [views, drawers]);
  const receiveHosts = useCallback((incoming: HostView[]) => applyHosts(incoming, true), [applyHosts]);
  // The page's own change (a cleared pane, a made pane heard or let go): the lists as main last sent them, again.
  const reapplyHosts = useCallback(() => {
    if (herdrHosts.current !== null) applyHosts(herdrHosts.current, false);
  }, [applyHosts]);

  useEffect(() => {
    void bridge.appInfo().then((value) => {
      setInfo(value);
      document.body.classList.add(`platform-${value.platform}`);
      // ⌘Return (Ctrl+Return elsewhere) sends when Send presses Return is off.
      composerSettings.setMac(value.platform === "darwin");
      if (value.capture) document.body.classList.add("capturing");
    });
    void bridge.listHosts().then(receiveHosts);
    const off = bridge.onHostsChanged(receiveHosts);
    // The blocked panes' questions, as main reads them; a pane cleared or marked again shows at once.
    needsCards.attach(bridge);
    // A restart's note while it still runs (Codex's lock wait).
    agentRestarts.attach(bridge);
    const offCleared = needsCards.onCleared(reapplyHosts);
    // The shown Cursor panes' footers, as main reads them (their chips and ring).
    const offFooters = agentPicks.attach(bridge);
    // A held pick a screen read stopped is tried once more when the card's reading of its pane shows its question gone.
    const offWake = needsCards.subscribe(() => agentPicks.receivePrompts(needsCards.all()));
    // Adari's own update state (the footer's pill, Settings › Updates, the toast).
    const offUpdates = updateStore.attach(bridge);
    const offQuitGuard = bridge.onQuitGuardState?.(setQuitGuard) ?? (() => undefined);
    const offRecovery =
      bridge.onRecoveryNotice?.(() => setRecoveryNotice("Window recovered and reattached.")) ?? (() => undefined);
    // Every draft change is kept by the main process; the kept ones come back into their boxes.
    // (A bridge without them, as the older tests' fakes, keeps drafts in memory only.)
    const keepsDrafts = typeof bridge.saveDraft === "function" && typeof bridge.loadDrafts === "function";
    // A picture message past its Return that nothing proved yet is kept with the drafts: its bubble comes back after a
    // reload or a start, and its copy goes once the transcript settles it, Put back or Dismiss.
    const offKeeping = attachSendKeeping(bridge);
    if (keepsDrafts) {
      draftPersistence.attach(bridge);
      void bridge.loadDrafts().then((state) => {
        draftPersistence.restore(state);
        restoreUnproved(state.unproved ?? []);
      });
    }
    const offDrafts = keepsDrafts
      ? bridge.onDraftsChanged((event) => {
          draftPersistence.changed(event);
          // Main's newer word for the bubbles shown (a reloaded page learns its check's outcome); none is added here.
          restoreUnproved(event.state.unproved ?? [], false);
        })
      : () => undefined;
    // The window closing lets every Send still waiting for its uploads go, unsent (its draft is kept).
    const leave = (): void => composerDrafts.leaveAll();
    const listens = typeof window.addEventListener === "function";
    if (listens) window.addEventListener("pagehide", leave);
    const clock = setInterval(() => setNow(Date.now()), 30_000);
    return () => {
      off();
      offCleared();
      offFooters();
      offWake();
      offUpdates();
      offQuitGuard();
      offRecovery();
      offDrafts();
      offKeeping();
      agentRestarts.attach(null);
      if (listens) window.removeEventListener("pagehide", leave);
      if (keepsDrafts) draftPersistence.detach();
      clearInterval(clock);
    };
  }, [bridge, receiveHosts, reapplyHosts]);

  useEffect(() => {
    localStorage.setItem(foldKey, JSON.stringify(foldState));
    // A move, a fold, an unfold a reveal made: written to the machine's shared file when the rules say so.
    sharedSync.current?.changed(foldState);
  }, [foldState]);
  useEffect(() => () => sharedSync.current?.close(), []);

  useEffect(() => saveFontSize(windowStorage(), fontSize), [fontSize]);

  // The View menu's commands; ⌃⌘C reads the open pane and tab as they are now.
  const viewHandler = useRef<(command: ViewCommand) => void>(() => undefined);
  useEffect(() => bridge.onViewCommand((command) => viewHandler.current(command)), [bridge]);
  // Edit › Paste and Match Style on the Mac: the focused box's next paste stays text (components/paste-style.ts).
  useEffect(() => bridge.onPasteMatchStyle?.(() => pasteStyle.markFocused()), [bridge]);

  useEffect(() => {
    localStorage.setItem(hostFoldKey, JSON.stringify([...foldedHosts]));
  }, [foldedHosts]);

  useEffect(() => {
    saveSidebarPrefs(localStore(), sidebarPrefs);
  }, [sidebarPrefs]);

  useEffect(() => {
    saveUiPrefs(localStore(), uiPrefs);
    applyUiPrefsToRoot(typeof document === "undefined" ? null : document.documentElement, uiPrefs);
  }, [uiPrefs]);

  useEffect(() => {
    saveRecentPanes(localStore(), recentPaneKeys);
  }, [recentPaneKeys]);

  useEffect(() => {
    saveInboxTriage(localStore(), triage);
  }, [triage]);

  useEffect(() => {
    const nextExpiry = nextSnoozeExpiryMs(triage);
    if (nextExpiry === null) return;
    const delay = Math.max(50, nextExpiry - Date.now() + 25);
    const timer = setTimeout(() => setTriage((current) => expireTimedSnoozes(current, Date.now())), delay);
    return () => clearTimeout(timer);
  }, [triage]);

  useEffect(() => {
    if (triageUndo === null) return;
    const delay = Math.max(50, triageUndo.expiresAtMs - Date.now() + 25);
    const timer = setTimeout(() => {
      setTriageUndo((current) => (current !== null && current.id === triageUndo.id ? null : current));
    }, delay);
    return () => clearTimeout(timer);
  }, [triageUndo]);

  useEffect(() => {
    if (typeof window === "undefined" || typeof window.addEventListener !== "function") return;
    return listenForJumpHints(window, info?.platform === "darwin", active => {
      setCmdHoldActive(active && !keyOwners.any() && !escapeOwners.any() && settingsRef.current === null);
    });
  }, [info?.platform]);

  const setHostFolded = useCallback((hostId: string, folded: boolean) => {
    setFoldedHosts((current) => {
      if (current.has(hostId) === folded) return current;
      const next = new Set(current);
      if (folded) next.add(hostId);
      else next.delete(hostId);
      return next;
    });
  }, []);

  // The drawers' shells (every owner, every machine) live in the drawer
  // only: no sidebar row, nor in Priority, Needs you, the counts, search or ⇧⌘J. A shell no drawer holds shows as any pane does.
  const drawerShells = useMemo(
    () => withShellsBeingMade(drawers.heldShells(hosts ?? []), hosts ?? [], drawerMakingShells.current.values()),
    [drawers, drawersVersion, hosts, drawerOpening],
  );
  const sidebar = useMemo(
    () => buildDesktopSidebar(hosts ?? [], { fold: foldState, search: search ?? "", nowUnixMs: now, seenDone, drawerShells }),
    [hosts, foldState, search, now, seenDone, drawerShells],
  );
  // Each blocked pane's reading for its row action (Approve or Answer), as main
  // reads them; the row shows it only while Herdr says the pane needs you.
  const needsVersion = useSyncExternalStore(needsCards.subscribe, needsCards.version, needsCards.version);
  const needsPills = useMemo(() => needsPillKinds(needsCards.all()), [needsVersion]);
  // The Needs you rows for the notifications, the Dock badge and the menu bar item (needs-report.ts): the
  // sidebar's own list, without the search (a search in the window hides nothing from them).
  const needsYouAll = useMemo(
    () => ((search ?? "").trim() === "" ? sidebar.needsYou : buildDesktopSidebar(hosts ?? [], { fold: foldState, nowUnixMs: now, seenDone, drawerShells }).needsYou),
    [sidebar, search, hosts, foldState, now, seenDone, drawerShells],
  );
  // Single search-independent list of eligible waiting panes on connected hosts for the banner, palette, Next and shortcuts.
  const connectedWaiting = useMemo(() => {
    const connectedIds = new Set(
      (hosts ?? [])
        .filter((host) => host.state === "connected" && host.catchingUp !== true)
        .map((host) => host.id),
    );
    return needsYouAll.filter((entry) => connectedIds.has(entry.hostId));
  }, [needsYouAll, hosts]);
  useNeedsYouReport(bridge, hosts, needsYouAll, needsPills);

  const selectedHost = selection === null ? null : (hosts?.find((host) => host.id === selection.hostId) ?? null);
  const selectedRow =
    selection === null || hosts === null ? null : findRow(hosts, selection.hostId, selection.paneId, { nowUnixMs: now, seenDone });
  // New agent's pane on screen (its row found and selected): main hears it once, for the record's shown.
  useEffect(() => {
    const made = shownMade.current;
    if (made === null || selection === null || selectedRow === null) return;
    if (selection.hostId !== made.hostId || selection.paneId !== made.paneId || selectedRow.paneID !== made.paneId) return;
    shownMade.current = null;
    void bridge.newAgentShown?.(made.startId, made.paneId).catch(() => undefined);
  }, [bridge, selection, selectedRow]);
  const selectedKey = selection === null ? null : rowKey(selection.hostId, selection.paneId);
  // The open pane's view: your pick on it, else Chat for an agent and Terminal for a shell (on start, a reconnect, every open).
  const tab: MainTab = selection === null || selectedRow === null ? "terminal" : views.view(selection.hostId, selectedRow);
  const chooseTab = useCallback(
    (next: MainTab): void => {
      const current = selectionRef.current;
      const row = current === null ? null : findRow(hostsRef.current, current.hostId, current.paneId, { nowUnixMs: Date.now(), seenDone: {} });
      if (current === null || row === null) return;
      views.pick(current.hostId, row, next);
      setViewsVersion((n) => n + 1);
    },
    [views],
  );


  // A pane's Done is seen only while the pane is done: when it is opened done,
  // or left done (a Done reached while it was open keeps its dot on screen
  // until you leave it). Opening a working pane sees
  // nothing, so the Done it reaches later stays new.
  const show = useCallback((next: Selection | null) => {
    const left = selectionRef.current;
    selectionRef.current = next;
    restoring.current = null;
    // What Changes covers is the open pane's: opening another pane clears it.
    if (left?.hostId !== next?.hostId || left?.paneId !== next?.paneId) {
      drawerRequestGen.current += 1;
      setShellReview(null);
      setChangesCovered(null);
      // Another pane's drawer does not take the keys as it shows (only as it opens).
      drawerReturn.current = null;
      setDrawerKeys((keys) => (keys.wants ? { ...keys, wants: false } : keys));
    }
    setMade(null);
    saveLastPane(localStore(), next);
    if (next !== null) {
      setRecentPaneKeys((prev) => recordRecentPane(prev, next.hostId, next.paneId));
      setTriage((current) => clearMarkedUnread(current, triageKey(next.hostId, next.paneId)));
    }
    setSelection(next);
    setAwayOpen(false);
    setSearchOpen(false);
    setSeenDone((seen) => {
      let marked = seen;
      for (const pane of [left, next]) {
        if (pane !== null) marked = markSeenDone(marked, hostsRef.current, pane.hostId, pane.paneId);
      }
      return marked;
    });
  }, []);
  const select = useCallback(
    (hostId: string, paneId: string) => {
      setOverviewShown(false);
      // A pane opened (a row, ⇧⌘J, a card, a result) shows in place of Settings.
      setSettings(null);
      show({ hostId, paneId });
    },
    [show],
  );
  // New agent's pane, made: its row from Herdr's answer at once, the window on it,
  // and main told once it is on screen (the record's shown). Kept past its start's answer, until
  // withMadePanes lets it go; looked at again once madePaneKeptMs passed; let go at once when its failed start closed it.
  const shownMade = useRef<{ readonly startId: string; readonly hostId: string; readonly paneId: string } | null>(null);
  const showMade = useCallback(
    (hostId: string, made: Extract<NewAgentProgress, { readonly type: "pane" }>) => {
      const connection = hostsRef.current.find((host) => host.id === hostId)?.connection ?? 0;
      madePanes.current = [
        ...madePanes.current.filter((entry) => entry.pane.paneID !== made.paneId),
        { hostId, connection, tab: made.tab, pane: made.pane, at: Date.now(), heard: lists.current },
      ];
      reapplyHosts();
      setTimeout(reapplyHosts, madePaneKeptMs + 50);
      shownMade.current = { startId: made.startId, hostId, paneId: made.paneId };
      select(hostId, made.paneId);
    },
    [reapplyHosts, select],
  );
  const closedMade = useCallback(
    (hostId: string, paneId: string) => {
      if (shownMade.current?.hostId === hostId && shownMade.current.paneId === paneId) shownMade.current = null;
      const before = madePanes.current.length;
      madePanes.current = madePanes.current.filter((entry) => !(entry.hostId === hostId && entry.pane.paneID === paneId));
      if (madePanes.current.length !== before) reapplyHosts();
    },
    [reapplyHosts],
  );
  // Settings opens over the main area at its last section (or `section`); the away, search and
  // Changes screens close (Settings goes back to the pane). The focus to go back to is noted as it opens.
  const openSettings = useCallback((section?: SettingsSection) => {
    if (section !== undefined) settingsSection.current = section;
    if (settingsRef.current === null) {
      settingsBack.current = focusReturn.owner(typeof document === "undefined" ? null : document.activeElement);
      settingsRestore.current = false;
    }
    setAwayOpen(false);
    setSearchOpen(false);
    setOverviewShown(false);
    setSettings(settingsSection.current);
  }, []);
  /** Back to the pane: with `restore`, the focus goes back where it was (Esc, close, ⌘,); not when another screen opened. */
  const closeSettings = useCallback((restore: boolean) => {
    if (settingsRef.current === null) return;
    settingsRestore.current = restore;
    if (!restore) settingsBack.current = null;
    setSettings(null);
  }, []);
  const toggleSettings = useCallback(
    (source: "key" | "menu" | "button") => {
      if (source !== "button") {
        const now = Date.now();
        const last = settingsToggled.current;
        if (last !== null && last.source !== source && now - last.at < 600) {
          settingsToggled.current = null;
          return;
        }
        settingsToggled.current = { source, at: now };
      }
      if (settingsRef.current === null) openSettings();
      else closeSettings(true);
    },
    [openSettings, closeSettings],
  );
  useEffect(() => {
    if (settings !== null || !settingsRestore.current) return;
    settingsRestore.current = false;
    const back = settingsBack.current;
    settingsBack.current = null;
    focusReturn.restore(back);
  }, [settings]);
  // Another screen opened (View › While You Were Away, ⇧⌘F, What Each Agent Changed): it shows, Settings closes.
  useEffect(() => {
    if (awayOpen || searchOpen || overviewShown) closeSettings(false);
  }, [awayOpen, searchOpen, overviewShown, closeSettings]);
  // Settings covers the panes, their Chats still open beneath it: main is told, so a saved chat's read back takes no
  // larger frames meanwhile (the other screens close the Chats they replace).
  const settingsShown = settings !== null;
  useEffect(() => {
    bridge.setChatCovered?.(settingsShown || fanoutOpen);
  }, [bridge, settingsShown, fanoutOpen]);

  // Every pick of a tab (the segments, ⌃⌘C, an app command) keeps what Changes covers.
  // The pick is the pane's (each pane keeps its own view, Changes included).
  // A window has one Changes read, so one tile of a tab shows
  // Changes at a time: Changes picked on a tile moves the tab's other tiles showing it back to Chat.
  const leaveChangesElsewhere = useCallback(
    (hostId: string, paneId: string) => {
      for (const tile of tilesRef.current?.tiles ?? []) {
        if (tile.paneId === paneId) continue;
        const row = findRow(hostsRef.current, hostId, tile.paneId, { nowUnixMs: Date.now(), seenDone: {} });
        if (row !== null && views.view(hostId, row) === "changes") views.pick(hostId, row, "chat");
      }
    },
    [views],
  );
  const pickTab = useCallback(
    (next: MainTab) => {
      if (next !== tab) {
        drawerRequestGen.current += 1;
        setShellReview(null);
      }
      const current = selectionRef.current;
      if (next === "changes" && current !== null) leaveChangesElsewhere(current.hostId, current.paneId);
      setChangesCovered((covered) => coveredAfter(next, tab, covered));
      chooseTab(next);
    },
    [tab, chooseTab, leaveChangesElsewhere],
  );
  // An agent opened from the across-agents screen opens in its Changes; what it covers is not known.
  const openAgentChanges = useCallback(
    (hostId: string, paneId: string) => {
      select(hostId, paneId);
      setChangesCovered(null);
      chooseTab("changes");
    },
    [select, chooseTab],
  );

  // After a restart the pane you had open comes back selected, once its Mac shows it.
  useEffect(() => {
    const last = restoring.current;
    if (last === null || hosts === null || info === null) return;
    if (info.capture) {
      restoring.current = null;
      return;
    }
    const verdict = lastPaneRestore(last, hosts);
    if (verdict === "restore") show(last);
    else if (verdict === "drop") {
      restoring.current = null;
      saveLastPane(localStore(), null);
    }
  }, [hosts, info, show]);

  // One screen fills the main area at a time (the across-agents Changes screen too).
  const openConversations = useCallback((query: string | null) => {
    if (query !== null) setConversationQuery(query);
    setOverviewShown(false);
    setAwayOpen(false);
    setSearchOpen(true);
  }, []);
  // An away card or a search result opens its pane in Chat (the pane's own pick, as a pick of Chat would).
  const openInChat = useCallback(
    (hostId: string, paneId: string) => {
      select(hostId, paneId);
      setChangesCovered(null);
      chooseTab("chat");
    },
    [select, chooseTab],
  );
  // A result opens its pane in Chat at the message.
  const openResult = useCallback(
    (request: SearchOpenRequest) => {
      openInChat(request.macID, request.paneID);
      revealRequests.ask(request.macID, request.paneID, request.messageID);
    },
    [openInChat],
  );
  // The shown pane's tab: its layout comes from the main process and follows Herdr live.
  useEffect(() => layoutStore.attach(bridge), [bridge]);
  useEffect(() => layoutStore.watch(bridge, selection?.hostId ?? null, selection?.paneId ?? null), [bridge, selection]);
  const layoutEvent = useSyncExternalStore(layoutStore.subscribe, () => layoutStore.get());
  const selectedTab = selection === null ? null : (selectedHost?.topology?.panes.find((pane) => pane.paneID === selection.paneId)?.tabID ?? null);
  const shownLayout = layoutEvent === null || selection === null ? null : layoutStore.layoutFor(selection.hostId, selectedTab);
  // The tab's panes as tiles (the selected one focused), or the pane alone (one pane, no layout yet).
  // A drag's override moves the tiles of the machine and tab it began on only. Herdr's zoom never moves
  // the selection: the selected pane fills the area, with the Zoomed in Herdr chip; Focus tile is this window's own.
  const dragHere = drag !== null && selection !== null && drag.hostId === selection.hostId && drag.tabId === shownLayout?.tabId;
  const keptFocus = selection === null || shownLayout === null ? undefined : tileFocus.get(selection.hostId, shownLayout.tabId);
  const decision = useMemo<TileDecision | null>(() => {
    if (selection === null) return null;
    const before = shownLayout === null ? undefined : overflowShown.current.get(`${selection.hostId}|${shownLayout.tabId}`);
    return decideTiles(shownLayout, selection.paneId, {
      ...(dragHere ? { overrides: new Map([[drag.splitId, drag.at]]) } : {}),
      maximized: keptFocus,
      ...(before === undefined ? {} : { slots: before.slots, replacing: before.focused }),
    });
  }, [shownLayout, selection, drag, dragHere, keptFocus]);
  const tiles = decision?.kind === "tiles" ? decision : null;
  // Past 4 panes: the 4 shown and the focused one, for the next pick (a pane brought in from the strip takes its place).
  useEffect(() => {
    if (tiles === null || selection === null || shownLayout === null || tiles.overflow.length === 0) return;
    overflowShown.current.set(`${selection.hostId}|${shownLayout.tabId}`, { slots: tiles.tiles.map((tile) => tile.paneId), focused: tiles.focusedPaneId });
  }, [tiles, selection, shownLayout]);
  // The tab's Focus tile follows the tab: a kept pane gone (closed here or in Herdr) brings the split back,
  // the selection moving within the tab moves it, and a split kept over Herdr's zoom ends with that zoom.
  useEffect(() => {
    if (selection !== null && shownLayout !== null) tileFocus.reconcile(selection.hostId, shownLayout, selection.paneId);
  }, [tileFocus, selection, shownLayout]);
  const tilesRef = useRef<typeof tiles>(null);
  tilesRef.current = tiles;
  // Every pane on screen: a covered tile (another fills the area) is not.
  const shownKeys = useMemo<ReadonlySet<string>>(() => {
    if (selection === null) return new Set();
    if (tiles === null) return new Set([rowKey(selection.hostId, selection.paneId)]);
    return new Set(tiles.tiles.filter((tile) => !tile.covered).map((tile) => rowKey(selection.hostId, tile.paneId)));
  }, [selection, tiles]);
  // A change gives the focused tile the keys (⌘1–⌘4, ⌃⌘ arrows, a click on a tile off its fields).
  const [tileKeys, setTileKeys] = useState(0);
  // Focusing a tile is here only: Herdr's pane.focus is not sent (main/herdr/pane-methods.ts; Herdr's focus following the tile is a card).
  const focusTile = useCallback(
    (paneId: string, keys: boolean) => {
      const current = selectionRef.current;
      if (current === null) return;
      if (current.paneId !== paneId) show({ hostId: current.hostId, paneId });
      if (keys) setTileKeys((n) => n + 1);
    },
    [show],
  );
  // Focus tile (⌥⌘↩, a tile's button or a double-click on its header, View › Focus Tile) and back: this window's own,
  // nothing sent to Herdr, every tile kept mounted. On a tile not focused, it is focused first and fills the area.
  const toggleFocusTile = useCallback(
    (paneId?: string) => {
      const current = selectionRef.current;
      const shown = tilesRef.current;
      const layout = current === null ? null : selectedLayoutOf(hostsRef.current, current);
      if (current === null || shown === null || layout === null) return;
      const target = paneId ?? current.paneId;
      if (shown.maximizedPaneId !== null && target === shown.maximizedPaneId) {
        tileFocus.restore(current.hostId, layout);
        return;
      }
      if (!shown.tiles.some((tile) => tile.paneId === target)) return;
      tileFocus.set(current.hostId, layout.tabId, target);
      if (target !== current.paneId) show({ hostId: current.hostId, paneId: target });
      setTileKeys((n) => n + 1);
    },
    [show, tileFocus],
  );
  // Esc and View › Restore Split: back to the split (also over Herdr's zoom, here only).
  const restoreSplit = useCallback((): boolean => {
    const current = selectionRef.current;
    const shown = tilesRef.current;
    const layout = current === null ? null : selectedLayoutOf(hostsRef.current, current);
    if (current === null || shown === null || layout === null || shown.maximizedPaneId === null) return false;
    tileFocus.restore(current.hostId, layout);
    return true;
  }, [tileFocus]);
  // Split, resize, zoom, close: sent to Herdr; the layout comes back read again (main/pane-actions.ts).
  const paneAction = useCallback(
    (hostId: string, action: PaneAction): Promise<PaneActionResult | null> => {
      if (typeof bridge.paneAction !== "function") return Promise.resolve(null);
      return bridge.paneAction(hostId, action).catch((failure: unknown) => {
        const what = {
          split: "Not split",
          resize: "Not resized",
          zoom: action.type === "zoom" && !action.zoomed ? "Not unzoomed" : "Not zoomed",
          close: "Not closed",
          rename: "Not renamed",
        }[action.type];
        setNotice(`${what}: ${String(failure instanceof Error ? failure.message : failure).replace(/^Error invoking remote method '[^']+': (Error: )?/, "")}`);
        return null;
      });
    },
    [bridge],
  );
  const seenDoneRef = useRef(seenDone);
  seenDoneRef.current = seenDone;
  // Each action is bound to the pane as this window shows it now: the machine's snapshot and the tab's layout
  // (null when it does not show it, and nothing is asked).
  const bindingFor = useCallback((hostId: string, paneId: string): PaneBinding | null => {
    const host = hostsRef.current.find((candidate) => candidate.id === hostId);
    const tabId = host?.topology?.panes.find((pane) => pane.paneID === paneId)?.tabID ?? null;
    return host === undefined ? null : paneBindingOf(host, layoutStore.layoutFor(hostId, tabId), paneId);
  }, []);
  const closePane = useCallback(
    (hostId: string, paneId: string, binding: PaneBinding, from?: "row") => {
      // The other tiles as they were: the focus moves to one of them once the pane is gone.
      const others = (tilesRef.current?.tiles ?? []).filter((tile) => tile.paneId !== paneId);
      // The pane's workspace's rows as they were, for the nearest one when it was shown alone.
      const topology = hostsRef.current.find((candidate) => candidate.id === hostId)?.topology ?? null;
      const order = topology === null ? [] : workspacePaneOrder(topology, hostId, paneId);
      void paneAction(hostId, { type: "close", paneId, binding, ...(from === undefined ? {} : { from }) }).then((result) => {
        // Its tab's Focus tile on it: the split comes back (the next tile is not made to fill the area).
        if (result !== null && tileFocus.get(hostId, binding.tabId) === paneId) tileFocus.set(hostId, binding.tabId, undefined);
        const current = selectionRef.current;
        if (result === null || current === null || current.hostId !== hostId || current.paneId !== paneId) return;
        const next = others[0];
        if (next !== undefined) {
          show({ hostId, paneId: next.paneId });
          return;
        }
        // The last pane shown: the nearest row in its workspace that the machine still lists, else nothing selected.
        const listed = (id: string): boolean =>
          hostsRef.current.find((candidate) => candidate.id === hostId)?.topology?.panes.some((pane) => pane.paneID === id) === true;
        const nearest = nearestAfterClose(order, paneId, listed);
        show(nearest === null ? null : { hostId, paneId: nearest });
      });
    },
    [paneAction, show, tileFocus],
  );
  const askClose = useCallback(
    (paneId: string) => {
      const current = selectionRef.current;
      if (current === null) return;
      const row = findRow(hostsRef.current, current.hostId, paneId, { nowUnixMs: Date.now(), seenDone: {} });
      const binding = bindingFor(current.hostId, paneId);
      if (binding === null) {
        setNotice(`Not closed: ${bindingTexts.notShown}`);
        return;
      }
      if (row !== null && row.isAgent && row.status === "working") setClosing({ hostId: current.hostId, paneId, name: row.name, binding });
      else closePane(current.hostId, paneId, binding);
    },
    [bindingFor, closePane],
  );
  // A pane's menu (the header's More, a row's) keeps what it is about from the moment it
  // opens: the pane bound as the window shows it in its tab, else (a row the main area does not show, or a tab whose
  // layout has not come yet) as the sidebar shows it (`from: "row"`), and the name shown. Null: not listed now.
  const paneContextOf = useCallback(
    (hostId: string, paneId: string): PaneMenuContext | null => {
      const host = hostsRef.current.find((candidate) => candidate.id === hostId);
      const row = findRow(hostsRef.current, hostId, paneId, { nowUnixMs: Date.now(), seenDone: seenDoneRef.current });
      if (host === undefined || row === null) return null;
      const shown = bindingFor(hostId, paneId);
      const binding = shown ?? rowBindingOf(host, paneId);
      if (binding === null) return null;
      return { hostId, paneId, binding, ...(shown === null ? { from: "row" as const } : {}), name: row.name, target: renameTargetOf(row) };
    },
    [bindingFor],
  );
  const workspaceContextOf = useCallback((hostId: string, workspaceId: string): WorkspaceMenuContext | null => {
    const host = hostsRef.current.find((candidate) => candidate.id === hostId);
    const workspace = host?.topology?.workspaces.find((candidate) => candidate.workspaceID === workspaceId);
    const binding = host === undefined ? null : workspaceBindingOf(host, workspaceId);
    return workspace === undefined || binding === null ? null : { hostId, workspaceId, binding, name: workspace.label };
  }, []);
  /**
   * Why a menu's pick does nothing (null: it goes on): the machine gone or not answering, or the pane (or the
   * connection) no longer what the menu opened on. `what` begins the note ("Not closed", "Not renamed").
   */
  const pickRefusal = useCallback((what: string, hostId: string, kept: PaneMenuContext | WorkspaceMenuContext | null, gone: string): string | null => {
    const host = hostsRef.current.find((candidate) => candidate.id === hostId);
    if (host === undefined) return `${what}: ${bindingTexts.machineGone}`;
    if (host.state !== "connected") return `${what}: ${notAnswering(host.name)}.`;
    if (kept === null) return `${what}: ${gone}`;
    const refusal = "paneId" in kept ? rowRefusal(kept.binding, host) : workspaceRefusal(kept.binding, host);
    return refusal === null ? null : `${what}: ${refusal}`;
  }, []);
  // Close pane from the pane header's More and a sidebar row's menu, on any pane of any machine,
  // bound as the menu opened; a working agent asks first, as a tile's close does, and your yes
  // sends that same binding.
  const askClosePane = useCallback(
    (hostId: string, kept: PaneMenuContext | null) => {
      const refusal = pickRefusal("Not closed", hostId, kept, bindingTexts.gone);
      if (refusal !== null || kept === null) {
        setNotice(refusal);
        return;
      }
      const row = findRow(hostsRef.current, hostId, kept.paneId, { nowUnixMs: Date.now(), seenDone: {} });
      const from = kept.from === undefined ? {} : { from: kept.from };
      if (row !== null && row.isAgent && row.status === "working") setClosing({ hostId, paneId: kept.paneId, name: kept.name, binding: kept.binding, ...from });
      else closePane(hostId, kept.paneId, kept.binding, kept.from);
    },
    [pickRefusal, closePane],
  );
  // The terminal drawer. Its keyboard goes back where it was before it opened.
  const restoreDrawerFocus = useCallback((): void => {
    const owner = drawerReturn.current;
    drawerReturn.current = null;
    setDrawerKeys((keys) => (keys.wants ? { ...keys, wants: false } : keys));
    if (owner !== null && owner.isConnected !== false) {
      focusReturn.restore(owner);
      return;
    }
    // Nothing to go back to: the keyboard leaves the drawer.
    if (typeof document === "undefined") return;
    const active = document.activeElement as { closest?: (selector: string) => unknown; blur?: () => void } | null;
    if (active?.closest?.(".tdr") != null) active.blur?.();
  }, []);
  const setDrawerNote = useCallback((key: string, text: string | null): void => {
    setDrawerNotes((notes) => {
      if (text === null && !(key in notes)) return notes;
      const next = { ...notes };
      if (text === null) delete next[key];
      else next[key] = text;
      return next;
    });
  }, []);
  // A shell for an agent pane's drawer: a real Herdr shell pane in its workspace at its folder (New agent's shell
  // path, main/herdr/drawer-shell.ts); one at a time per drawer; once made it is the drawer's shown shell.
  const newDrawerShell = useCallback(
    (hostId: string, ownerPaneId: string, review?: string): void => {
      const key = `${hostId}|${ownerPaneId}`;
      const host = hostsRef.current.find((candidate) => candidate.id === hostId);
      const row = findRow(hostsRef.current, hostId, ownerPaneId, { nowUnixMs: Date.now(), seenDone: {} });
      if (host === undefined || row === null || !row.isAgent) return;
      if (drawerMaking.current.has(key) || drawers.state(hostId, ownerPaneId).shells.length >= drawerShellsCapacity) {
        if (review) setDrawerNote(key, "Run needs a new shell. Wait for one to open or close a tab and try again.");
        return;
      }
      const open = bridge.openDrawerShell;
      if (typeof open !== "function") {
        setDrawerNote(key, "Not opened: this window cannot open a shell.");
        return;
      }
      if (host.state !== "connected") {
        setDrawerNote(key, `Not opened: ${notAnswering(host.name)}.`);
        return;
      }
      const requestGen = ++drawerRequestGen.current;
      const requestConnection = host.connection;
      const requestIncarnation = host.incarnation;
      drawerMaking.current.add(key);
      drawerMakingShells.current.set(key, { hostId, workspaceId: row.workspaceID, known: new Set(host.topology?.panes.map((pane) => pane.paneID) ?? []) });
      setDrawerOpening(new Set(drawerMaking.current));
      setDrawerNote(key, null);
      void open(hostId, { workspaceId: row.workspaceID, folder: drawerFolderOf(host, row) })
        .then(
          (made) => {
            const currentHost = hostsRef.current.find((candidate) => candidate.id === hostId);
            const shown = selectionRef.current;
            const isCurrent =
              drawerRequestGen.current === requestGen &&
              mainShowsPane.current &&
              shown?.hostId === hostId &&
              shown.paneId === ownerPaneId &&
              drawers.state(hostId, ownerPaneId).open &&
              currentHost?.state === "connected" &&
              currentHost.connection === requestConnection &&
              currentHost.incarnation === requestIncarnation;
            drawers.addShell(hostId, ownerPaneId, made.paneId, Date.now(), isCurrent);
            if (made.place !== "folder") {
              const where = made.place === "home" ? `in ${host.name}'s home folder` : `where ${host.name}'s Herdr opens a new tab`;
              setDrawerNote(key, `No folder is known for ${row.workspaceLabel}: this shell opened ${where}.`);
            }
            if (isCurrent) {
              if (review) setShellReview({ key, shellId: made.paneId, text: review });
              setDrawerKeys((keys) => ({ wants: true, signal: keys.signal + 1 }));
            }
          },
          (failure: unknown) => setDrawerNote(key, `Not opened: ${failureText(failure)}`),
        )
        .finally(() => {
          drawerMaking.current.delete(key);
          drawerMakingShells.current.delete(key);
          setDrawerOpening(new Set(drawerMaking.current));
        });
    },
    [bridge, drawers, setDrawerNote],
  );
  // ⌘J, View › Terminal, the header's (or an agent tile's) terminal button: the open agent pane's drawer opens, its
  // shell taking the keys (its first shell made on the first open), or closes, the keys going back where they were.
  const mainShowsPane = useRef(true);
  const toggleDrawer = useCallback(
    (paneId?: string): void => {
      const current = selectionRef.current;
      if (current === null || !mainShowsPane.current) return;
      const target = paneId ?? current.paneId;
      const row = findRow(hostsRef.current, current.hostId, target, { nowUnixMs: Date.now(), seenDone: {} });
      if (row === null || !row.isAgent) return;
      // A tile's own button focuses its tile first: the drawer is the focused tile's.
      if (target !== current.paneId) show({ hostId: current.hostId, paneId: target });
      const state = drawers.state(current.hostId, target);
      if (state.open) {
        drawerRequestGen.current += 1;
        setShellReview(null);
        const inside = focusInDrawer();
        drawers.setOpen(current.hostId, target, false);
        if (inside) restoreDrawerFocus();
        else {
          drawerReturn.current = null;
          setDrawerKeys((keys) => (keys.wants ? { ...keys, wants: false } : keys));
        }
        return;
      }
      drawerReturn.current = focusBeforeDrawer();
      drawers.setOpen(current.hostId, target, true);
      setDrawerKeys((keys) => ({ wants: true, signal: keys.signal + 1 }));
      if (state.shells.length === 0) newDrawerShell(current.hostId, target);
    },
    [drawers, show, newDrawerShell, restoreDrawerFocus],
  );
  // Never target an existing terminal. It may be running an editor or another agent.
  const reviewCommand = useCallback((hostId: string, paneId: string, text: string) => {
    if (!mainShowsPane.current || selectionRef.current?.hostId !== hostId) return;
    if (selectionRef.current.paneId !== paneId) show({ hostId, paneId });
    drawerReturn.current = focusBeforeDrawer();
    drawers.setOpen(hostId, paneId, true);
    newDrawerShell(hostId, paneId, text);
  }, [drawers, newDrawerShell, show]);

  const selectedHostId = selectedHost?.id ?? null;
  const selectedHostState = selectedHost?.state ?? null;
  const selectedHostConnection = selectedHost?.connection ?? null;
  const selectedHostIncarnation = selectedHost?.incarnation ?? null;
  const paneCovered = overviewShown || awayOpen || searchOpen || made !== null || settings !== null;
  useEffect(() => {
    drawerRequestGen.current += 1;
    setShellReview(null);
  }, [selectedHostId, selectedHostState, selectedHostConnection, selectedHostIncarnation, paneCovered]);

  useEffect(() => {
    if (!shellReview) return;
    const current = selectionRef.current;
    const state = current && drawers.state(current.hostId, current.paneId);
    if (!current || shellReview.key !== `${current.hostId}|${current.paneId}` || !state?.open || state.active !== shellReview.shellId ||
        selectedHost?.state !== "connected") setShellReview(null);
  }, [shellReview, selection, selectedHost, drawers, drawersVersion]);

  const selectDrawerShell = useCallback(
    (hostId: string, ownerPaneId: string, shellPaneId: string): void => {
      drawerRequestGen.current += 1;
      setShellReview(null);
      drawers.select(hostId, ownerPaneId, shellPaneId);
      setDrawerKeys((keys) => ({ wants: true, signal: keys.signal + 1 }));
    },
    [drawers],
  );
  // A drawer shell's close: its Herdr pane closed (bound as the sidebar shows it), then out of its drawer; the shell
  // beside it takes the keys, or (the last one: the drawer closes) the keys go back where they were.
  const closeShellNow = useCallback(
    (hostId: string, ownerPaneId: string, shellPaneId: string, binding: PaneBinding, from: "row" | undefined, refocus: boolean): void => {
      void paneAction(hostId, { type: "close", paneId: shellPaneId, binding, ...(from === undefined ? {} : { from }) }).then((result) => {
        if (result === null) return;
        const last = drawers.removeShell(hostId, ownerPaneId, shellPaneId);
        if (!refocus) return;
        if (last) restoreDrawerFocus();
        else setDrawerKeys((keys) => ({ wants: true, signal: keys.signal + 1 }));
      });
    },
    [paneAction, drawers, restoreDrawerFocus],
  );
  // ×: closes a shell of the drawer, always after the close confirmation: Herdr gives no authoritative idle state for a
  // shell, and its screen is no proof (a Node REPL's "> ", output ending in "$" or "#").
  // Only a shell this drawer holds, never its owner's own pane or another workspace's pane.
  const closeDrawerShell = useCallback(
    (hostId: string, ownerPaneId: string, shellPaneId: string): void => {
      drawerRequestGen.current += 1;
      setShellReview(null);
      const refocus = focusInDrawer();
      const host = hostsRef.current.find((candidate) => candidate.id === hostId);
      const state = drawers.state(hostId, ownerPaneId);
      if (!state.shells.some((shell) => shell.paneId === shellPaneId)) return;
      if (!drawerShellBelongs(ownerPaneId, shellPaneId, host?.topology)) {
        // Not this drawer's to close: out of it, nothing sent.
        if (drawers.removeShell(hostId, ownerPaneId, shellPaneId) && refocus) restoreDrawerFocus();
        return;
      }
      const kept = paneContextOf(hostId, shellPaneId);
      if (kept === null && host?.state === "connected" && host.topology?.panes.some((pane) => pane.paneID === shellPaneId) !== true) {
        // Gone from Herdr already: out of the drawer.
        if (drawers.removeShell(hostId, ownerPaneId, shellPaneId) && refocus) restoreDrawerFocus();
        return;
      }
      const refusal = pickRefusal("Not closed", hostId, kept, bindingTexts.gone);
      if (refusal !== null || kept === null) {
        setNotice(refusal);
        return;
      }
      // Named as its drawer tab is ("Terminal", "Terminal 2", … by the drawer's order).
      const index = state.shells.filter((shell) => drawerShellBelongs(ownerPaneId, shell.paneId, host?.topology)).findIndex((shell) => shell.paneId === shellPaneId);
      setClosing({
        hostId,
        paneId: shellPaneId,
        name: drawerShellLabel(index),
        binding: kept.binding,
        ...(kept.from === undefined ? {} : { from: kept.from }),
        body: commandRunningBody,
        drawerOwner: ownerPaneId,
      });
    },
    [drawers, paneContextOf, pickRefusal, restoreDrawerFocus],
  );
  // Rename… from a row's menu and the pane header's More: the field opens on the pane's row, the
  // sidebar first made to show it (revealRow), bound to the pane as the menu opened, with the
  // name shown then. The sidebar's fold, its machines folded and its search are read as the window shows them now.
  const sidebarViewRef = useRef<SidebarView>({ fold: foldState, foldedHosts, search });
  sidebarViewRef.current = { fold: foldState, foldedHosts, search };
  const beginPaneRename = useCallback(
    (hostId: string, kept: PaneMenuContext | null) => {
      const refusal = pickRefusal("Not renamed", hostId, kept, bindingTexts.gone);
      if (refusal !== null || kept === null) {
        setNotice(refusal);
        return;
      }
      const { paneId } = kept;
      setRowMenu(null);
      const view = sidebarViewRef.current;
      const shown = revealRow(hostsRef.current, view, { nowUnixMs: Date.now(), seenDone: seenDoneRef.current }, hostId, paneId);
      if (shown.fold !== view.fold) setFoldState(shown.fold);
      if (shown.foldedHosts !== view.foldedHosts) setFoldedHosts(new Set(shown.foldedHosts));
      if (shown.search !== view.search) setSearch(shown.search);
      // Two rows of one named tab rename the same tab, each in its own row's field (its own slot).
      setRenaming({ kind: "pane", hostId, paneId, key: paneRenameKey(hostId, paneId), initial: kept.name, binding: kept.binding, target: kept.target });
    },
    [pickRefusal],
  );
  // Rename workspace… from a workspace header's menu: the field on the header (the sidebar shows it),
  // bound to the machine's connection as the menu opened.
  const beginWorkspaceRename = useCallback(
    (hostId: string, kept: WorkspaceMenuContext | null) => {
      const refusal = pickRefusal("Not renamed", hostId, kept, bindingTexts.workspaceGone);
      if (refusal !== null || kept === null) {
        setNotice(refusal);
        return;
      }
      const { workspaceId } = kept;
      setRowMenu(null);
      const view = sidebarViewRef.current;
      const shown = revealWorkspace(hostsRef.current, view, { nowUnixMs: Date.now(), seenDone: seenDoneRef.current }, hostId, workspaceId);
      if (shown.fold !== view.fold) setFoldState(shown.fold);
      if (shown.foldedHosts !== view.foldedHosts) setFoldedHosts(new Set(shown.foldedHosts));
      if (shown.search !== view.search) setSearch(shown.search);
      setRenaming({ kind: "workspace", hostId, workspaceId, key: workspaceRenameKey(hostId, workspaceId), initial: kept.name, binding: kept.binding });
    },
    [pickRefusal],
  );
  // Return in the field: one pane.rename bound as the field opened, unless the name is the same or the pane, or the
  // machine's connection, is no longer what it was (refused with the reason, nothing sent).
  const saveRename = useCallback(
    (text: string, key?: string) => {
      const current = renamingRef.current;
      if (current === null || (key !== undefined && key !== current.key)) return;
      setRenaming(null);
      const label = renameLabel(text);
      if (label === current.initial) return;
      // Herdr's workspace.rename and tab.rename take a name, never none (their label is a string).
      if (current.kind === "workspace" && label === null) {
        setNotice("Not renamed: a workspace needs a name.");
        return;
      }
      if (current.kind === "pane" && current.target === "tab" && label === null) {
        setNotice("Not renamed: a tab needs a name.");
        return;
      }
      const host = hostsRef.current.find((candidate) => candidate.id === current.hostId);
      if (host === undefined) {
        setNotice(`Not renamed: ${bindingTexts.machineGone}`);
        return;
      }
      if (host.state !== "connected") {
        setNotice(`Not renamed: ${notAnswering(host.name)}.`);
        return;
      }
      const refusal = current.kind === "pane" ? rowRefusal(current.binding, host) : workspaceRefusal(current.binding, host);
      if (refusal !== null) {
        setNotice(`Not renamed: ${refusal}`);
        return;
      }
      if (current.kind === "pane") {
        const tab = current.target === "tab" ? { target: "tab" as const, tabId: current.binding.tabId } : {};
        void paneAction(current.hostId, { type: "rename", paneId: current.paneId, label, binding: current.binding, ...tab });
        return;
      }
      if (typeof bridge.renameWorkspace !== "function" || label === null) return;
      void bridge
        .renameWorkspace(current.hostId, { workspaceId: current.workspaceId, label, binding: current.binding })
        .catch((failure: unknown) => setNotice(`Not renamed: ${failureText(failure)}`));
    },
    [paneAction, bridge],
  );
  // A field's Esc or blur ends its own rename only (one replaced by another's, its blur coming late, does nothing).
  const cancelRename = useCallback((key?: string) => setRenaming((current) => (current === null || (key !== undefined && key !== current.key) ? current : null)), []);
  // A pane or workspace gone while its field is open: the field goes with its row or header.
  useEffect(() => {
    const current = renamingRef.current;
    if (current === null) return;
    const gone =
      current.kind === "pane"
        ? findRow(hosts ?? [], current.hostId, current.paneId, { nowUnixMs: Date.now(), seenDone: {} }) === null
        : hosts?.find((candidate) => candidate.id === current.hostId)?.topology?.workspaces.some((workspace) => workspace.workspaceID === current.workspaceId) !== true;
    if (gone) setRenaming(null);
  }, [hosts]);
  const zoomPane = useCallback(
    (paneId: string, zoomed: boolean) => {
      const current = selectionRef.current;
      if (current === null) return;
      const binding = bindingFor(current.hostId, paneId);
      if (binding === null) setNotice(`${zoomed ? "Not zoomed" : "Not unzoomed"}: ${bindingTexts.notShown}`);
      else void paneAction(current.hostId, { type: "zoom", paneId, zoomed, binding });
    },
    [bindingFor, paneAction],
  );
  const resizing = useCallback(
    (moving: DividerDrag, at: number) => setDrag({ hostId: moving.hostId, tabId: moving.layout.tabId, splitId: moving.divider.splitId, at }),
    [],
  );
  const resizeCancelled = useCallback((moving: DividerDrag) => setDrag((shown) => (shown !== null && sameDrag(shown, moving) ? null : shown)), []);
  // A release is about the machine and tab the drag began on, never the selection's: sent to that
  // machine while that tab still shows as it was; refused, with nothing sent, once it changed.
  const resized = useCallback(
    (released: DividerDrag, at: number) => {
      const request = ratioRequest(released.divider, at);
      const current = selectionRef.current;
      const now = layoutStore.layoutFor(released.hostId, released.layout.tabId);
      if (request === null) {
        resizeCancelled(released);
        return;
      }
      if (current === null || current.hostId !== released.hostId || now === null || !sameArrangement(now, released.layout)) {
        resizeCancelled(released);
        setNotice("Not resized: the tab changed while the divider was dragged.");
        return;
      }
      // Bound to the pane and the whole split (its shape) as the drag began; a divider Herdr's
      // tree does not place is not sent.
      if (released.binding === null || released.path === null || released.shape === null) {
        resizeCancelled(released);
        setNotice(`Not resized: ${released.binding === null ? bindingTexts.notShown : bindingTexts.divider}`);
        return;
      }
      // Held where you let go until Herdr's layout comes back.
      const held: ShownDrag = { hostId: released.hostId, tabId: released.layout.tabId, splitId: released.divider.splitId, at };
      setDrag(held);
      const resize = { type: "resize" as const, ...request, path: released.path, shape: released.shape, binding: released.binding };
      void paneAction(released.hostId, resize).finally(() =>
        setDrag((shown) => (shown === held ? null : shown)),
      );
    },
    [paneAction, resizeCancelled],
  );
  /** The pane New agent's Where (and the split menu) splits: the one shown, with its tab's pane count, bound as shown now. */
  const splitTargetOf = useCallback(
    (hostId: string, paneId: string): NewAgentSplitTarget | null => {
      const host = hostsRef.current.find((candidate) => candidate.id === hostId);
      const pane = host?.topology?.panes.find((candidate) => candidate.paneID === paneId);
      const row = findRow(hostsRef.current, hostId, paneId, { nowUnixMs: Date.now(), seenDone: {} });
      const binding = bindingFor(hostId, paneId);
      if (host === undefined || pane === undefined || binding === null) return null;
      const tabPanes = host.topology!.panes.filter((candidate) => candidate.tabID === pane.tabID).length;
      return { hostId, workspaceId: pane.workspaceID, paneId, name: row?.name ?? paneId, tabPanes, binding };
    },
    [bindingFor],
  );
  const chooseTileView = useCallback(
    (paneId: string, next: MainTab) => {
      const current = selectionRef.current;
      // The focused tile's pick keeps what Changes covers (⌃⌘C goes back to it), as the one pane view's does.
      if (current !== null && current.paneId === paneId) {
        pickTab(next);
        return;
      }
      const row = current === null ? null : findRow(hostsRef.current, current.hostId, paneId, { nowUnixMs: Date.now(), seenDone: {} });
      if (current === null || row === null) return;
      if (next === "changes") leaveChangesElsewhere(current.hostId, paneId);
      views.pick(current.hostId, row, next);
      setViewsVersion((n) => n + 1);
    },
    [views, pickTab, leaveChangesElsewhere],
  );

  const setMode = useCallback((mode: SidebarMode) => setFoldState((state) => ({ ...state, mode })), []);

  // Send to… (handoff): the open picker, its toast, and carrying out a pick.
  useEffect(() => handoffStore.setSeenDone(seenDone), [seenDone]);
  const picker = useSyncExternalStore(handoffStore.subscribe, () => handoffStore.picker());
  const handoffToast = useSyncExternalStore(handoffStore.subscribe, () => handoffStore.toast());
  const recents = useMemo(() => new HandoffRecents(localStore()), []);
  // The target pane shows in its view (Chat for an agent unless you picked Terminal there), with the message box up on a terminal.
  const openTarget = useCallback(
    (target: HandoffTarget) => {
      select(target.hostId, target.paneId);
      const view = views.view(target.hostId, { paneID: target.paneId, isAgent: target.isAgent, kind: target.kind });
      if (view === "terminal") setBoxShown(true);
      // Changes has no message box; the hand-off lands in Chat, where its draft shows.
      if (view === "changes") chooseTab("chat");
    },
    [select, views, chooseTab],
  );
  const closePicker = useCallback(() => handoffStore.closePicker(), []);
  const pick = useCallback(
    (target: HandoffTarget, action: HandoffAction) => {
      const request = handoffStore.picker();
      handoffStore.closePicker();
      if (request === null) return;
      void deliverHandoff(
        {
          store: handoffStore,
          drafts: composerDrafts,
          recents,
          copy: (text) => bridge.copyText(text),
          open: openTarget,
          // The main process's bound Send, with no pending bubble (a hand-off is not your message in that chat).
          send: (hostId, paneId, text, binding) => bridge.sendToPane(hostId, paneId, text, binding).then(() => undefined),
        },
        request.payload,
        target,
        action,
      );
    },
    [bridge, recents, openTarget],
  );
  useEffect(() => {
    if (handoffToast === null) return;
    const timer = setTimeout(() => handoffStore.dismissToast(handoffToast.id), handoffToastMs);
    return () => clearTimeout(timer);
  }, [handoffToast]);

  // Asked again with each snapshot: the pane's terminal may come or go.
  useEffect(() => {
    if (selection === null) {
      setGhostty(hidden);
      return;
    }
    let live = true;
    const keep = (value: GhosttyAvailability): void => {
      if (live) setGhostty((current) => (sameAvailability(current, value) ? current : value));
    };
    void bridge.ghosttyInfo(selection.hostId, selection.paneId).then(keep, () => keep(hidden));
    return () => {
      live = false;
    };
  }, [bridge, selection, hosts]);

  useEffect(() => {
    if (notice === null) return;
    const timer = setTimeout(() => setNotice(null), noticeMs);
    return () => clearTimeout(timer);
  }, [notice]);

  // The update state; a download that finishes while the window is open says so once
  // (T3's desktopUpdate.toast.tsx), in the app's toast.
  const updateView = useSyncExternalStore(updateStore.subscribe, updateStore.view, updateStore.view);
  const shownPill = updateView === null ? null : updatePill(updateView);
  useEffect(() => {
    if (updateStore.takeToast()) setNotice(updateDownloadedToast);
  }, [updateView]);
  /** The pill's click (and Settings' Download and Restart…): nothing downloads or installs without one. */
  const updateAction = useCallback(
    (action: "download" | "install"): void => {
      if (action === "download") {
        void bridge.downloadUpdate?.().then(
          (done) => {
            const error = updateStore.view()?.error;
            if (!done && error?.during === "download") setNotice(`The update did not download: ${error.message}`);
          },
          (failure: unknown) => setNotice(`The update did not download: ${failureText(failure)}`),
        );
      } else {
        // Restart asks first (the main process's dialog); Cancel keeps the download for later.
        void bridge.installUpdate?.().catch((failure: unknown) => setNotice(`The update did not install: ${failureText(failure)}`));
      }
    },
    [bridge],
  );

  const openInGhostty = useCallback(
    (hostId: string, paneId: string) => {
      void bridge.openInGhostty(hostId, paneId).then(
        (reason) => setNotice(reason === null ? null : `Not opened in Ghostty: ${reason}`),
        () => setNotice("Not opened in Ghostty."),
      );
    },
    [bridge],
  );

  const handleSnoozePane = useCallback((hostId: string, paneId: string, preset: SnoozePreset) => {
    const nowMs = Date.now();
    const host = hostsRef.current.find((candidate) => candidate.id === hostId);
    const agent = host?.topology?.agents.find((candidate) => candidate.paneID === paneId);
    const completionSeq = agentCompletionSeq(agent);
    const row = findRow(hostsRef.current, hostId, paneId, { nowUnixMs: nowMs, seenDone: {} });
    const marker = row === null ? "" : activityMarkerOf(row.status, row.statusSinceUnixMs);
    const key = triageKey(hostId, paneId);
    const previous = triageRef.current;
    const nextState = snoozePane(previous, key, preset, nowMs, marker, completionSeq);
    setTriage(nextState);
    setTriageUndo((current) => recordTriageUndo(current, "snooze", key, row?.name ?? paneId, previous, nowMs, undefined, nextState));
  }, []);
  const handleWakePane = useCallback((hostId: string, paneId: string) => {
    setTriage((current) => wakePane(current, triageKey(hostId, paneId)));
  }, []);
  const handleSettlePane = useCallback((hostId: string, paneId: string) => {
    const nowMs = Date.now();
    const row = findRow(hostsRef.current, hostId, paneId, { nowUnixMs: nowMs, seenDone: {} });
    const marker = row === null ? "" : activityMarkerOf(row.status, row.statusSinceUnixMs);
    const key = triageKey(hostId, paneId);
    const previous = triageRef.current;
    const nextState = settlePane(previous, key, nowMs, marker);
    setTriage(nextState);
    setTriageUndo((current) => recordTriageUndo(current, "settle", key, row?.name ?? paneId, previous, nowMs, undefined, nextState));
  }, []);
  const handleUnsettlePane = useCallback((hostId: string, paneId: string) => {
    setTriage((current) => unsettlePane(current, triageKey(hostId, paneId)));
  }, []);
  const handleMarkUnreadPane = useCallback((hostId: string, paneId: string) => {
    setTriage((current) => markUnreadPane(current, triageKey(hostId, paneId)));
  }, []);
  const handleClearUnreadPane = useCallback((hostId: string, paneId: string) => {
    setTriage((current) => clearMarkedUnread(current, triageKey(hostId, paneId)));
  }, []);
  const handleUndoTriage = useCallback(() => {
    const group = triageUndoRef.current;
    if (group === null) return;
    const nowMs = Date.now();
    const { triagePanes, snapshotHostIds } = triageSnapshotOfHosts(hostsRef.current, nowMs);
    setTriage((current) => applyTriageUndo(current, group, nowMs, triagePanes, snapshotHostIds) ?? current);
    setTriageUndo(null);
  }, []);

  // A row's menu: Open in Ghostty, shown only where Ghostty is installed (never on Windows); Close pane
  // on every row (greyed, with the reason, while its machine does not answer).
  const openRowMenu = useCallback(
    async (hostId: string, paneId: string, x: number, y: number): Promise<void> => {
      // What it is about, taken before Ghostty's availability is read.
      const kept = paneContextOf(hostId, paneId);
      if (kept === null) return;
      let availability: GhosttyAvailability;
      try {
        availability = await bridge.ghosttyInfo(hostId, paneId);
      } catch {
        availability = hidden;
      }
      const nowMs = Date.now();
      const host = hostsRef.current.find((candidate) => candidate.id === hostId);
      const row = host === undefined ? null : findRow(hostsRef.current, hostId, paneId, { nowUnixMs: nowMs, seenDone: {} });
      if (host === undefined || row === null) return;
      const offline = host.state === "connected" ? null : notAnswering(host.name);
      const items: MenuItem[] = [];
      const pinned = isPanePinned(sidebarPrefsRef.current, hostId, paneId);
      items.push({
        label: pinned ? "Unpin pane" : "Pin pane",
        onSelect: () => handleTogglePin(hostId, paneId),
      });
      const key = triageKey(hostId, paneId);
      const marker = activityMarkerOf(row.status, row.statusSinceUnixMs);
      const agent = host.topology?.agents.find((candidate) => candidate.paneID === paneId);
      const completionSeq = agentCompletionSeq(agent);
      const snoozed = isPaneSnoozed(triageRef.current, key, row.status, nowMs, marker, completionSeq);
      const settled = isPaneSettled(triageRef.current, key, row.status, marker);
      const unread = isPaneMarkedUnread(triageRef.current, key);
      if (snoozed) {
        items.push({ label: "Wake from snooze", onSelect: () => handleWakePane(hostId, paneId) });
      } else if (row.status !== "blocked") {
        items.push({ label: "Snooze 15m", onSelect: () => handleSnoozePane(hostId, paneId, "15m") });
        items.push({ label: "Snooze 1h", onSelect: () => handleSnoozePane(hostId, paneId, "1h") });
        items.push({ label: "Snooze until reply", onSelect: () => handleSnoozePane(hostId, paneId, "untilReply") });
      }
      if (settled) {
        items.push({ label: "Restore to inbox", onSelect: () => handleUnsettlePane(hostId, paneId) });
      } else if (row.status !== "working" && row.status !== "blocked") {
        items.push({ label: "Settle", onSelect: () => handleSettlePane(hostId, paneId) });
      }
      if (unread) {
        items.push({ label: "Mark as read", onSelect: () => handleClearUnreadPane(hostId, paneId) });
      } else {
        items.push({ label: "Mark unread", onSelect: () => handleMarkUnreadPane(hostId, paneId) });
      }
      if (availability.shown) {
        items.push({
          label: "Open in Ghostty",
          disabledReason: availability.enabled ? null : availability.reason,
          onSelect: () => openInGhostty(hostId, paneId),
        });
      }
      items.push({ label: "Rename…", disabledReason: offline, onSelect: () => beginPaneRename(hostId, kept) });
      items.push({ label: "Close pane", disabledReason: offline, onSelect: () => askClosePane(hostId, kept) });
      setRowMenu({ x, y, items });
    },
    [
      bridge,
      openInGhostty,
      askClosePane,
      beginPaneRename,
      paneContextOf,
      handleTogglePin,
      handleSnoozePane,
      handleWakePane,
      handleSettlePane,
      handleUnsettlePane,
      handleMarkUnreadPane,
      handleClearUnreadPane,
    ],
  );
  const closeRowMenu = useCallback(() => setRowMenu(null), []);

  const openPairing = useCallback(async () => {
    const openGen = ++pairingOpenGenRef.current;
    const remote = hostsRef.current.filter(host => host.kind === "ssh" && host.id !== "local");
    const thisMacAddresses = info?.thisMacAddresses ?? [];
    try {
      const local = bridge.qrPairing ? await bridge.qrPairing.thisMacInfo().catch(() => null) : null;
      if (openGen !== pairingOpenGenRef.current) return;
      type RankedPairingChoice = PairingModalMachine & { readonly rank?: number };
      const choices: RankedPairingChoice[] = [];
      if (local) choices.push({ id: "this-mac", ...local, isThisMac: true, rank: 3 });
      const saved = await Promise.all(remote.map(async host => {
        const machine = savedPairingMachine(await bridge.hostSettings(host.id));
        if (!machine) return null;
        const self = isThisMacPairingHost(machine.host, machine.proxyJump, thisMacAddresses, machine.port);
        const eligible = instantPairingIneligibleReason(machine) === null;
        const connected = host.state === "connected";
        const rank = (connected ? 2 : 0) + (eligible ? 1 : 0);
        return {
          id: host.id, machine, rank,
          ...(self && !local ? { isThisMac: true } : {}),
          ...(host.doctor?.mosh || host.doctor?.moshVersion ? { moshInstalled: true } : {}),
        } as RankedPairingChoice;
      }));
      if (openGen !== pairingOpenGenRef.current) return;
      const allLocalAddresses = [
        ...thisMacAddresses,
        ...(local ? [local.machine.host, ...(local.machine.routes ?? [])] : []),
      ];
      const coalesced = coalescePairingEntries(
        [...choices, ...saved.filter((choice): choice is RankedPairingChoice => choice !== null)],
        allLocalAddresses,
        (candidate, existing) => (candidate.rank ?? 0) > (existing.rank ?? 0),
      ).map(({ rank: _rank, ...entry }): PairingModalMachine => entry);
      setPairing(coalesced);
    } catch {
      if (openGen === pairingOpenGenRef.current) {
        setNotice("Could not load saved machines for pairing. Try again.");
      }
    }
  }, [bridge, info?.thisMacAddresses]);

  // A machine header's menu: Edit machine… for a saved SSH machine (a demo machine has none).
  const openHostMenu = useCallback(
    (hostId: string, x: number, y: number) => {
      if (hostsRef.current.find((host) => host.id === hostId)?.kind !== "ssh") return;
      setRowMenu({
        x,
        y,
        items: [
          {
            label: "Edit machine…",
            onSelect: () =>
              void bridge.hostSettings(hostId).then(
                (settings) => {
                  if (settings !== null) setHostDialog({ editing: settings });
                },
                (error: unknown) =>
                  setNotice(
                    `That machine could not be opened for editing: ${(error instanceof Error ? error.message : String(error)).replace(/^Error invoking remote method '[^']+': (Error: )?/, "")}`,
                  ),
              ),
          },
        ],
      });
    },
    [bridge],
  );

  // New agent: ⌘N and the sidebar's row open it for the selected pane's workspace, a header's + and its menu for that one.
  const newAgentPlacesNow = useMemo(() => newAgentPlaces(hosts ?? []), [hosts]);
  const openBrief = (place: NewAgentPlace, folder: string, kind?: string) => {
    if (!place.local || !fanoutEnabled) return;
    const repoPath = folder.replace(/\/+$/, "") || "/";
    const lanes = createDefaultFanoutLanes(fanoutPrefs.worktreeMaxLanes, startableKinds(place.workspaceId));
    if (kind) lanes[0] = { ...lanes[0]!, agentKind: kind };
    setNewAgent(null);
    setSettings(null);
    setAwayOpen(false);
    setSearchOpen(false);
    setFanoutError(null);
    setSheet({ step: 1, place, brief: {
      title: "", prompt: "", repoPath, repoName: repoPath.split("/").at(-1) ?? "",
      hostId: place.hostId, hostLabel: place.hostName, baseBranch: "", lanes,
      branchPrefix: fanoutPrefs.worktreeBranchPrefix, worktreeFolderPattern: fanoutPrefs.worktreeFolderPattern,
    } });
  };
  const paletteBrief = async () => {
    const local = newAgentPlacesNow.filter(p => p.local);
    const place = local.find(p => p.hostId === selectedHost?.id && p.workspaceId === selectedRow?.workspaceID) ?? local[0];
    if (!place) return setNotice("Open a workspace on This Mac to use worktree fan-out.");
    const folder = (selectedHost?.id === place.hostId && selectedRow ? selectedRow.cwd : null) ?? place.folder;
    try {
      const path = folder || await bridge.pickFolder?.(place.hostId, "");
      if (path) openBrief(place, path);
    } catch (error) {
      setNotice(failureText(error));
    }
  };
  const draft = sheet?.step === 1 ? sheet : null;
  const draftRepo = draft?.brief.repoPath;
  const draftHost = draft?.brief.hostId;
  useEffect(() => {
    if (!fanoutEnabled || !draftHost || !draftRepo) return;
    let current = true;
    void bridge.fanoutPreflight({ hostId: draftHost, repoPath: draftRepo }).then(preflight => {
      if (!current) return;
      setSheet(old => old?.step === 1 && old.brief.repoPath === draftRepo
        ? { ...old, preflight, brief: { ...old.brief, baseBranch: preflight.baseBranch ?? "" } } : old);
    }, error => { if (current) setFanoutError(failureText(error)); });
    return () => { current = false; };
  }, [bridge, draftHost, draftRepo, fanoutEnabled]);

  const updateRun = useCallback((id: string, update: (run: ActiveRun) => ActiveRun) => {
    setRuns(current => current.map(run => run.id === id ? update(run) : run));
  }, []);
  const startFanout = async (brief: FanoutBrief) => {
    if (!draft?.preflight?.ok || fanoutBusy || !fanoutEnabled) return;
    const { hostId, workspaceId } = draft.place;
    const source = hostsRef.current.find(h => h.id === hostId);
    const startConnection = source?.connection;
    const startRunConnection = source?.run?.connection;
    const priorPanes = new Map(
      (source?.topology?.panes ?? []).map(p => [p.paneID, { terminalID: p.terminalID, arrival: source?.run?.arrivals[p.paneID] }]),
    );
    const workspace = source && workspaceBindingOf(source, workspaceId);
    const available = () => {
      const host = hostsRef.current.find(h => h.id === hostId);
      return host?.kind === "local" && workspace && workspaceRefusal(workspace, host) === null &&
        loadSettingsPreferences(localStore()).worktreeFanoutEnabled;
    };
    if (!available()) return setFanoutError("Reopen the brief in a connected workspace on This Mac.");
    setFanoutBusy("starting");
    setFanoutError(null);
    let run: FanoutRun;
    try {
      run = await bridge.fanoutCreate(brief);
    } catch (error) {
      setFanoutError(failureText(error));
      return;
    } finally {
      setFanoutBusy(null);
    }
    setRuns(current => [...current, run]);
    setSheet(null);
    let lane0Done = false;
    let lane0Succeeded = false;
    let focusedAny = false;
    let firstReadyPaneId: string | null = null;
    const startLane = async (lane: FanoutLaneRun) => {
      const patch = (fields: Partial<BoundLane>) => updateRun(run.id, live => ({
        ...live, lanes: live.lanes.map(l => l.id === lane.id ? { ...l, ...fields } : l),
      }));
      const folder = lane.reportOnly ? run.brief.repoPath : lane.worktreePath;
      const startId = newStartId();
      const madeState: { identity: LaneStartIdentity | null; closed: boolean } = { identity: null, closed: false };
      let shown = false;
      const unsubscribe = bridge.onNewAgentProgress?.(event => {
        if (event.startId !== startId || event.type === "step") return;
        if (event.type === "closed") {
          madeState.closed = true;
          madeState.identity = null;
          patch({ paneId: undefined, startIdentity: undefined });
          if (lane.index === 0) closedMade(hostId, event.paneId);
          return;
        }
        madeState.closed = false;
        const createdTerminalID = typeof event.pane.terminalID === "string" ? event.pane.terminalID.trim() : "";
        const candidate: LaneStartIdentity = {
          paneId: event.paneId,
          tabId: event.tabId,
          workspaceId: event.pane.workspaceID,
          terminalID: createdTerminalID,
          ...(startConnection === undefined ? {} : { connection: startConnection }),
        };
        madeState.identity = candidate;
        if (candidate.paneId !== "" && candidate.tabId !== "" && candidate.workspaceId === workspaceId && candidate.terminalID !== "") {
          patch({ paneId: candidate.paneId, startIdentity: candidate });
          if (lane.index === 0) {
            shown = true;
            focusedAny = true;
            showMade(hostId, event);
          }
        }
      });
      try {
        if (!available()) throw new Error("The local workspace is no longer available.");
        const result = await bridge.newAgent(hostId, { workspaceId, folder, kind: lane.agentKind }, startId);
        const { paneId, tabId } = result;
        if (result.start.type === "shell" || result.start.type === "noAgent") throw new Error(result.summary ?? "Agent did not start.");
        const madeIdentity = madeState.identity;
        if (madeState.closed || !paneId || !tabId) throw new Error(result.summary ?? "Could not confirm the lane pane. Brief withheld.");
        if (
          madeIdentity !== null &&
          (madeIdentity.paneId !== paneId ||
            madeIdentity.tabId !== tabId ||
            madeIdentity.workspaceId !== workspaceId ||
            madeIdentity.terminalID === "")
        ) {
          throw new Error("Could not verify the newly created pane identity. Brief withheld.");
        }
        // New agent refreshes its host before answering. A delayed snapshot must
        // never turn the brief into shell input or send it into a different tab.
        const findHost = () => hostsRef.current.find(h => h.id === hostId);
        if (!findHost()?.topology?.panes.some(p => p.paneID === paneId && p.agent)) {
          const revision = lists.current;
          const listed = await bridge.listHosts();
          if (lists.current === revision) receiveHosts(listed);
        }
        const host = findHost();
        const pane = host?.topology?.panes.find(p => p.paneID === paneId);
        const agent = host?.topology?.agents.find(a => a.paneID === paneId) ?? null;
        const liveTerminalID = typeof pane?.terminalID === "string" ? pane.terminalID.trim() : "";
        const cwd = pane?.foregroundCWD || pane?.cwd;
        const prior = priorPanes.get(paneId);
        const liveArrival = host?.run?.arrivals[paneId];
        const reusedPriorPane =
          madeIdentity === null &&
          prior !== undefined &&
          prior.terminalID === liveTerminalID &&
          (liveArrival === undefined || liveArrival === prior.arrival);
        if (
          !host ||
          !available() ||
          (startConnection !== undefined && host.connection !== startConnection) ||
          (startRunConnection !== undefined && host.run?.connection !== startRunConnection) ||
          pane?.workspaceID !== workspaceId ||
          pane.tabID !== tabId ||
          liveTerminalID === "" ||
          (madeIdentity !== null && liveTerminalID !== madeIdentity.terminalID) ||
          (agent?.terminalID !== undefined && agent.terminalID !== "" && agent.terminalID !== liveTerminalID) ||
          (agent?.tabID !== undefined && agent.tabID !== "" && agent.tabID !== tabId) ||
          (agent?.workspaceID !== undefined && agent.workspaceID !== "" && agent.workspaceID !== workspaceId) ||
          reusedPriorPane ||
          !cwd ||
          normalizePosixPath(cwd) !== folder ||
          pane.agent?.toLowerCase() !== lane.agentKind
        ) {
          throw new Error(result.summary ?? "Could not confirm the lane agent, terminal, and folder. Brief withheld.");
        }
        const binding = runBindingOf(host, paneId, true);
        if (binding.kind !== lane.agentKind || binding.terminalID !== liveTerminalID || binding.terminalID === "") {
          throw new Error("The lane agent changed. Brief withheld.");
        }
        const finalIdentity: LaneStartIdentity = {
          paneId,
          tabId,
          workspaceId,
          terminalID: liveTerminalID,
          ...(host.connection === undefined ? {} : { connection: host.connection }),
        };
        const instruction = lane.reportOnly ? "Report only. Do not edit files." : "Commit your changes on this lane's branch.";
        const text = `Brief: ${brief.prompt}\n\nRole: ${lane.roleName}\n${lane.instruction}\n${instruction} Do not push.`;
        await bridge.sendToPane(hostId, paneId, text, { ...binding, atPromptOnly: true });
        const latest = hostsRef.current;
        updateRun(run.id, live => {
          const started = {
            ...live,
            lanes: live.lanes.map(l => l.id === lane.id ? { ...l, paneId, binding, startIdentity: finalIdentity, status: "working" as const } : l),
          };
          return latest.includes(host) ? started : syncFanout(started, latest);
        });
        if (firstReadyPaneId === null) firstReadyPaneId = paneId;
        if (lane.index === 0) {
          lane0Done = true;
          lane0Succeeded = true;
          if (!shown) {
            focusedAny = true;
            select(hostId, paneId);
          }
        } else if (lane0Done && !lane0Succeeded && !focusedAny) {
          focusedAny = true;
          select(hostId, paneId);
        }
      } catch (error) {
        const errorMessage = failureText(error);
        patch({ status: "error", errorMessage, paneId: undefined, binding: undefined, startIdentity: undefined });
        setNotice(`${lane.roleName}: ${errorMessage} Work kept at ${folder}.`);
        if (lane.index === 0) {
          lane0Done = true;
          lane0Succeeded = false;
          if (firstReadyPaneId !== null) {
            focusedAny = true;
            select(hostId, firstReadyPaneId);
          }
        }
      } finally {
        unsubscribe?.();
      }
    };
    // New agent allocates a name from the current agent list. Let each start
    // refresh that list before launching another lane of the same kind.
    const starts = new Map<string, Promise<void>>();
    for (const lane of run.lanes) {
      const previous = starts.get(lane.agentKind);
      starts.set(lane.agentKind, previous ? previous.then(() => startLane(lane)) : startLane(lane));
    }
  };

  const inspections = useRef(new Map<string, Promise<void>>());
  const [inspecting, setInspecting] = useState<string[]>([]);
  const inspectRun = useCallback((run: ActiveRun) => {
    const runId = run.id;
    const previous = inspections.current.get(runId);
    if (!previous) setInspecting(ids => [...ids, runId]);
    const next = (previous ?? Promise.resolve()).then(async () => {
      const snapshot = await bridge.fanoutInspect({ hostId: run.brief.hostId, runId });
      setSheet(old => old?.step === 3 && old.runId === runId ? { ...old, check: undefined, inspectionError: undefined } : old);
      // Keep the latest pane bindings and statuses, even when a lane finished
      // or a new snapshot arrived during the git read.
      updateRun(runId, live => ({
        ...live, baseSha: snapshot.baseSha, lanes: live.lanes.map(lane => {
          const stats = snapshot.lanes.find(l => l.id === lane.id);
          if (!stats) return lane;
          const { headSha, addedLines, deletedLines, changedFiles, hasBinaryChanges, dirty } = stats;
          return { ...lane, headSha, addedLines, deletedLines, changedFiles, hasBinaryChanges, dirty };
        }),
      }));
    }).catch(error => {
      setNotice(failureText(error));
      setSheet(old => old?.step === 3 && old.runId === runId ? { ...old, check: undefined, inspectionError: failureText(error) } : old);
    }).finally(() => {
      if (inspections.current.get(runId) === next) {
        inspections.current.delete(runId);
        setInspecting(ids => ids.filter(id => id !== runId));
      }
    });
    inspections.current.set(runId, next);
  }, [bridge, updateRun]);
  const mergeRun = sheet?.step === 3 ? runs.find(run => run.id === sheet.runId) : undefined;
  const lastRuns = useRef<ActiveRun[]>([]);
  useEffect(() => {
    if (!fanoutEnabled) return;
    for (const run of runs) {
      if (run === mergeRun && (fanoutBusy === "merging" || (sheet?.step === 3 && sheet.result?.ok))) continue;
      const old = lastRuns.current.find(r => r.id === run.id);
      if (old && run.lanes.some(l => (l.status === "ready" || l.status === "stopped") &&
          old.lanes.find(prev => prev.id === l.id)?.status !== l.status)) inspectRun(run);
    }
    lastRuns.current = runs;
  }, [runs, inspectRun, fanoutEnabled, mergeRun, fanoutBusy, sheet]);

  const activeRuns = fanoutEnabled ? runs : [];
  const liveHostsForStrip = hosts ?? hostsRef.current;
  const focusedRun = activeRuns.find(run =>
    run.brief.hostId === selection?.hostId &&
    run.lanes.some(l => l.paneId === selection.paneId && hasVerifiedLanePane(liveHostsForStrip, run, l))
  );
  const openMerge = (run: ActiveRun) => {
    setFanoutError(null);
    setSheet({ step: 3, runId: run.id });
    inspectRun(run);
  };
  const closeFanout = useCallback(() => {
    if (fanoutBusy === "starting" || fanoutBusy === "merging") return;
    if (mergeRun && sheet?.step === 3 && sheet.result?.ok) {
      const merged = sheet.result.mergedBranches;
      setRuns(current => current.flatMap(run => {
        if (run.id !== mergeRun.id) return [run];
        const lanes = run.lanes.filter(l => !merged.includes(l.branch));
        return lanes.some(l => !l.reportOnly) ? [{ ...run, lanes, mergedBranches: [...run.mergedBranches, ...merged] }] : [];
      }));
    }
    setSheet(null);
    setFanoutError(null);
  }, [fanoutBusy, mergeRun, sheet]);
  useEffect(() => {
    if (!fanoutEnabled && sheet) closeFanout();
  }, [fanoutEnabled, sheet, closeFanout]);
  useEffect(() => {
    if (!fanoutOpen) return;
    const dialog = fanoutDialog.current;
    dialog?.showModal();
    dialog?.querySelector("textarea")?.focus();
    return () => dialog?.close();
  }, [fanoutOpen]);
  useEffect(() => {
    if (!fanoutOpen) return;
    const dismiss = (event: KeyboardEvent) => {
      if (!isStopKey(event)) return;
      event.preventDefault();
      event.stopPropagation();
      closeFanout();
    };
    window.addEventListener("keydown", dismiss, true);
    return () => window.removeEventListener("keydown", dismiss, true);
  }, [fanoutOpen, closeFanout]);

  const hasLanePane = (run: ActiveRun, lane: BoundLane) => hasVerifiedLanePane(hostsRef.current, run, lane);
  const visitLane = (run: ActiveRun, id: string, tab?: MainTab) => {
    const lane = run.lanes.find(l => l.id === id);
    if (!lane?.paneId || !hasLanePane(run, lane)) {
      const message = lane?.errorMessage ?? "This lane has no open pane.";
      if (fanoutOpen) setFanoutError(message);
      else setNotice(message);
      return;
    }
    if (fanoutOpen) closeFanout();
    if (selectionRef.current?.hostId === run.brief.hostId && selectionRef.current.paneId === lane.paneId) {
      if (tab) pickTab(tab);
      return;
    }
    if (tab === "changes") openAgentChanges(run.brief.hostId, lane.paneId);
    else if (tab === "chat") openInChat(run.brief.hostId, lane.paneId);
    else select(run.brief.hostId, lane.paneId);
  };
  const stopLanes = (run: ActiveRun) => {
    for (const lane of run.lanes) {
      if (!lane.paneId || lane.status !== "working" || !lane.binding || !lane.startIdentity) continue;
      const host = laneHost(hostsRef.current, run.brief.hostId, lane);
      if (!host) continue;
      const agent = host.topology?.agents.find(a => a.paneID === lane.paneId) ?? null;
      if (agent?.inputPending === true) continue;
      const binding = stopBindingOf(host, lane.paneId, agentName(lane.agentKind));
      if (
        binding.terminalID === "" ||
        binding.terminalID !== lane.startIdentity.terminalID ||
        binding.kind !== lane.agentKind ||
        binding.episode.status !== "working"
      ) {
        continue;
      }
      const boundRun =
        lane.binding.run ??
        (host.run === undefined ? undefined : { connection: host.run.connection, arrival: host.run.arrivals[lane.paneId] ?? 0 });
      const guard: StopRunGuard = {
        connection: binding.connection,
        ...(boundRun === undefined ? {} : { run: boundRun }),
        terminalID: binding.terminalID,
        kind: binding.kind,
        session: binding.session,
        episode: { status: "working", seq: binding.episode.seq, since: binding.episode.since },
      };
      void bridge.stopAgent(host.id, lane.paneId, binding, guard).then(note => {
        if (note) setNotice(note);
      }, error => setNotice(failureText(error)));
    }
  };
  const dismissRun = useCallback(async (run: ActiveRun) => {
    if (fanoutBusy === "starting" || fanoutBusy === "merging") return;
    await bridge.fanoutInspect({ hostId: run.brief.hostId, runId: run.id, dismiss: true }).catch(() => undefined);
    setRuns(current => current.filter(candidate => candidate.id !== run.id));
    setSheet(old => old?.step === 3 && old.runId === run.id ? null : old);
    setFanoutError(null);
  }, [bridge, fanoutBusy]);
  const checkOrMerge = async (targets?: readonly FanoutMergeLaneTarget[], binding?: FanoutMergeCheckBinding, cleanup?: boolean) => {
    if (!mergeRun || sheet?.step !== 3 || fanoutBusy || inspections.current.has(mergeRun.id) || sheet.result?.ok || sheet.inspectionError) return;
    setFanoutError(null);
    const activeRunId = mergeRun.id;
    try {
      if (mergeRun.lanes.some(l => l.status === "starting" || l.status === "working")) {
        throw new Error("Wait for the working lanes to finish before checking or merging.");
      }
      const request = mergeRequest(mergeRun, targets, binding);
      if (cleanup === undefined) {
        setFanoutBusy("checking");
        const check = await bridge.fanoutCheckMerge(request);
        setSheet(old => old?.step === 3 && old.runId === activeRunId ? { ...old, check, result: undefined, message: undefined } : old);
      } else {
        if (!sheet.check?.ok) return;
        setFanoutBusy("merging");
        const result = await bridge.fanoutMergeBack({ ...request, cleanupAfterMerge: cleanup });
        setSheet(old => old?.step === 3 && old.runId === activeRunId ? { ...old, result, check: undefined, message: undefined } : old);
      }
    } catch (error) {
      setSheet(old => old?.step === 3 && old.runId === activeRunId ? { ...old, check: undefined, result: undefined, message: failureText(error) } : old);
    } finally {
      setFanoutBusy(null);
    }
  };
  const openNewAgent = useCallback(
    (wanted: { hostId: string; workspaceId: string } | null, folder?: string, exact = false) => {
      setRowMenu(null);
      // Where can split the pane shown (when the dialog's workspace is its own).
      const current = selectionRef.current;
      const target = current === null ? null : splitTargetOf(current.hostId, current.paneId);
      if (wanted !== null) {
        setNewAgent({ wanted, target, ...(folder === undefined ? {} : { folder }), ...(exact ? { exact } : {}) });
        return;
      }
      setNewAgent({ wanted: target === null ? null : { hostId: target.hostId, workspaceId: target.workspaceId }, target });
    },
    [splitTargetOf],
  );
  // New workspace: the sidebar's row, ⇧⌘N and the File menu open it on the selected pane's machine,
  // once (on the Mac the menu and the key may both come); made, its shell pane is selected.
  const newWorkspaceMachinesNow = useMemo(() => newWorkspaceMachines(hosts ?? []), [hosts]);
  // The folder field's list (any machine) and Choose… (This Mac), when the bridge has them.
  const folderCalls = useMemo((): FolderCalls | null => {
    const browseFolder = bridge.browseFolder;
    if (browseFolder === undefined) return null;
    const pickFolder = bridge.pickFolder;
    return {
      browse: (hostId, directory) => browseFolder.call(bridge, hostId, directory),
      ...(pickFolder === undefined ? {} : { pick: (hostId: string, typed: string) => pickFolder.call(bridge, hostId, typed) }),
    };
  }, [bridge]);
  const openNewWorkspace = useCallback((hostId: string | null = null, folder?: string) => {
    setRowMenu(null);
    setNewWorkspace((open) => open ?? { wanted: hostId ?? selectionRef.current?.hostId ?? null, ...(folder === undefined ? {} : { folder }) });
  }, []);
  const workspaceMade = useCallback(
    (hostId: string, result: NewWorkspaceResult) => {
      setNewWorkspace(null);
      select(hostId, result.paneId);
      const hostName = hostsRef.current.find((host) => host.id === hostId)?.name ?? hostId;
      setMade({ hostId, hostName, workspaceId: result.workspaceId, label: result.label, folder: result.folder, elsewhere: result.elsewhere ?? null });
    },
    [select],
  );
  // A tile's split menu (and the one pane's header): Split right / down (a shell), or New agent there; refused at 4.
  const openSplitMenu = useCallback(
    (paneId: string, x: number, y: number) => {
      const current = selectionRef.current;
      const target = current === null ? null : splitTargetOf(current.hostId, paneId);
      if (current === null || target === null) return;
      const refusal = splitRefusal(target.tabPanes);
      const hostId = current.hostId;
      const newAgentThere = (where: NewAgentWhereChoice) => {
        setRowMenu(null);
        setNewAgent({ wanted: { hostId, workspaceId: target.workspaceId }, where, target });
      };
      setRowMenu({
        x,
        y,
        items: [
          // Bound to the pane as it was when the menu opened.
          { label: "Split right", disabledReason: refusal, onSelect: () => void paneAction(hostId, { type: "split", paneId, direction: "right", binding: target.binding }) },
          { label: "Split down", disabledReason: refusal, onSelect: () => void paneAction(hostId, { type: "split", paneId, direction: "down", binding: target.binding }) },
          { label: "New agent to the right…", disabledReason: refusal, onSelect: () => newAgentThere("right") },
          { label: "New agent below…", disabledReason: refusal, onSelect: () => newAgentThere("down") },
          // Herdr's own zoom, for every Herdr client (its TUI, the phone): apart from this window's Focus tile.
          ...(target.tabPanes < 2
            ? []
            : [
                layoutStore.layoutFor(hostId, target.binding.tabId)?.zoomed === true
                  ? { label: "Unzoom in Herdr", onSelect: () => zoomPane(paneId, false) }
                  : { label: "Zoom in Herdr", onSelect: () => zoomPane(paneId, true) },
              ]),
        ],
      });
    },
    [splitTargetOf, paneAction, zoomPane],
  );
  const openWorkspaceMenu = useCallback(
    (hostId: string, workspaceId: string, x: number, y: number) => {
      const host = hostsRef.current?.find((candidate) => candidate.id === hostId);
      const kept = workspaceContextOf(hostId, workspaceId);
      // This Mac's own order (nothing sent to Herdr): greyed at either end and while searching.
      const view = sidebarViewRef.current;
      const moves = workspaceMoveReasons(host, view.fold, (view.search ?? "").trim() !== "", workspaceId);
      const step = (by: -1 | 1) => (): void =>
        setFoldState((state) => stepWorkspace(state, hostsRef.current.find((candidate) => candidate.id === hostId), workspaceId, by, Date.now()));
      setRowMenu({
        x,
        y,
        items: [
          {
            label: "New agent here",
            disabledReason: host?.state === "connected" ? null : `${host?.name ?? "The machine"} is not answering`,
            onSelect: () => openNewAgent({ hostId, workspaceId }),
          },
          // The header's inline rename.
          {
            label: "Rename workspace…",
            disabledReason: host?.state === "connected" ? null : notAnswering(host?.name ?? "The machine"),
            onSelect: () => beginWorkspaceRename(hostId, kept),
          },
          { label: "Move up", disabledReason: moves.up, onSelect: step(-1) },
          { label: "Move down", disabledReason: moves.down, onSelect: step(1) },
        ],
      });
    },
    [openNewAgent, beginWorkspaceRename, workspaceContextOf],
  );

  // Commands from the main process (the capture flag drives the window this way).
  const commandHandler = useRef<(command: AppCommand) => void>(() => undefined);
  commandHandler.current = (command: AppCommand) => {
    // A command drives the window as a click would: a row's open menu closes (opening one excepted).
    if (command.type !== "open-row-menu" && command.type !== "open-split-menu") setRowMenu(null);
    switch (command.type) {
      case "select-pane":
        select(command.hostId, command.paneId);
        break;
      case "clear-selection":
        show(null);
        break;
      case "set-mode":
        setMode(command.mode);
        break;
      case "set-tab":
        pickTab(command.tab);
        break;
      case "set-changes-overview":
        setOverviewShown(command.shown);
        if (command.shown) {
          setAwayOpen(false);
          setSearchOpen(false);
        }
        break;
      case "open-changes-row": {
        // As a click on the row would, once the read has drawn it.
        void waitForElement(`[data-item="${CSS.escape(command.rowId)}"]`, 5_000)
          .then((row) => row?.click())
          .then(afterPaint)
          .then(() => bridge.appCommandDone(command.id));
        return;
      }
      case "set-host-folded":
        setHostFolded(command.hostId, command.folded);
        break;
      case "set-box":
        setBoxShown(command.shown);
        break;
      case "show-away":
        setAwayOpen(command.shown);
        if (command.shown) {
          setOverviewShown(false);
          setSearchOpen(false);
        }
        break;
      case "search":
        if (command.query === null) setSearchOpen(false);
        else openConversations(command.query);
        break;
      case "search-open-first": {
        const request = selectedRequest(searchState.groups, null);
        if (request !== null) openResult(request);
        break;
      }
      case "open-row-menu": {
        // At the row, as a right-click there would open it.
        const row = document.querySelector(`[data-row="${CSS.escape(rowKey(command.hostId, command.paneId))}"]`);
        const box = row?.getBoundingClientRect();
        const opened = box === undefined ? Promise.resolve() : openRowMenu(command.hostId, command.paneId, box.left + box.width * 0.4, box.top + box.height * 0.7);
        void opened.then(afterPaint).then(() => bridge.appCommandDone(command.id));
        return;
      }
      case "attach-files": {
        if (selection === null) break;
        const sources = command.files.map((file) => {
          const data = Uint8Array.from(atob(file.base64), (c) => c.charCodeAt(0));
          return { name: file.name, type: file.type, size: data.byteLength, bytes: async () => data };
        });
        void attachSources(draftKey(selection.hostId, selection.paneId), sources)
          .then(afterPaint)
          .then(() => bridge.appCommandDone(command.id));
        return;
      }
      case "click": {
        const target = document.querySelector(command.selector);
        if (target instanceof HTMLElement) target.click();
        break;
      }
      case "terminal-select":
        selectInTerminal(command.selector, command.from, command.to ?? null, command.clicks ?? 1);
        break;
      case "open-handoff": {
        const host = hostsRef.current.find((candidate) => candidate.id === command.hostId);
        const row = findRow(hostsRef.current, command.hostId, command.paneId, { nowUnixMs: Date.now(), seenDone });
        if (host !== undefined && row !== null) {
          const source = { hostId: host.id, paneId: row.paneID, name: row.name, kind: row.kind, workspace: row.workspaceLabel, macName: host.name };
          handoffStore.openPicker({ text: command.text, kind: { type: "reply" }, source }, Math.round(window.innerWidth * 0.42), 150);
        }
        break;
      }
      case "pick-handoff": {
        const request = handoffStore.picker();
        const current = request === null ? null : { hostId: request.payload.source.hostId, paneId: request.payload.source.paneId };
        const target = listRows(handoffList(handoffStore.macs(), current, [], "")).find(
          (candidate) => candidate.hostId === command.hostId && candidate.paneId === command.paneId,
        );
        if (target !== undefined) pick(target, command.action);
        void wait(400).then(afterPaint).then(() => bridge.appCommandDone(command.id));
        return;
      }
      case "open-new-agent":
        if (command.where !== undefined && command.hostId !== null && command.workspaceId !== null) {
          // As the split menu's New agent to the right… / below… opens it beside that pane.
          setNewAgent({ wanted: { hostId: command.hostId, workspaceId: command.workspaceId }, where: command.where.direction, target: splitTargetOf(command.hostId, command.where.paneId) });
          break;
        }
        openNewAgent(command.hostId === null || command.workspaceId === null ? null : { hostId: command.hostId, workspaceId: command.workspaceId });
        break;
      case "open-new-workspace":
        openNewWorkspace(command.hostId, command.folder);
        break;
      case "create-workspace": {
        // As the dialog's Return would: on the connection the window shows now.
        setNewWorkspace(null);
        const machine = newWorkspaceMachines(hostsRef.current).find((candidate) => candidate.hostId === command.hostId);
        const made =
          machine === undefined
            ? Promise.reject(new Error("that machine is not answering"))
            : bridge
                .newWorkspace(command.hostId, { folder: command.folder, name: command.name ?? defaultWorkspaceName(command.folder), binding: machine.binding })
                .then((result) => workspaceMade(command.hostId, result));
        void made
          .catch((failure: unknown) => setNotice(`Not created: ${String(failure)}`))
          .then(() => wait(600))
          .then(afterPaint)
          .then(() => bridge.appCommandDone(command.id));
        return;
      }
      case "zoom-pane": {
        // As the tile's zoom button: its press focuses the tile, its click zooms; the layout comes back from Herdr.
        if (command.zoomed) show({ hostId: command.hostId, paneId: command.paneId });
        const binding = bindingFor(command.hostId, command.paneId);
        void (binding === null ? Promise.resolve(null) : paneAction(command.hostId, { type: "zoom", paneId: command.paneId, zoomed: command.zoomed, binding }))
          .then(() => wait(500))
          .then(afterPaint)
          .then(() => bridge.appCommandDone(command.id));
        return;
      }
      case "open-split-menu": {
        // Under the pane's split button (its tile's header, or the one pane's header), as a click there opens it.
        const tile = document.querySelector(`[data-tile="${CSS.escape(command.paneId)}"]`);
        const button = tile === null ? document.querySelector('.main button[aria-label="Split"]') : tile.querySelector('button[aria-label^="Split "]');
        const box = button?.getBoundingClientRect();
        if (box !== undefined) openSplitMenu(command.paneId, box.left, box.bottom + 4);
        break;
      }
      case "open-workspace-menu": {
        const header = document.querySelector(`[data-host="${CSS.escape(command.hostId)}"] [data-ws="${CSS.escape(command.workspaceId)}"]`);
        const box = header?.getBoundingClientRect();
        if (box !== undefined) openWorkspaceMenu(command.hostId, command.workspaceId, box.left + box.width * 0.35, box.top + box.height * 0.7);
        break;
      }
      case "rename-pane":
        beginPaneRename(command.hostId, paneContextOf(command.hostId, command.paneId));
        break;
      case "rename-workspace":
        beginWorkspaceRename(command.hostId, workspaceContextOf(command.hostId, command.workspaceId));
        break;
      // The menu's Settings… (a toggle, as ⌘,; it waits while a rename field is open, as the menu's
      // other commands do), and the captures' open at a section or close.
      case "settings":
        if (command.open === "toggle") {
          if (!keyOwners.any()) toggleSettings("menu");
        } else if (command.open) openSettings(command.section);
        else closeSettings(true);
        break;
      case "usage":
        setUsageOpen(command.open);
        break;
      case "start-new-agent": {
        setNewAgent(null);
        // Its pane opens once made (the start carries on), else with the answer.
        const startId = newStartId();
        let shown = false;
        let madeId: string | null = null;
        const stop = bridge.onNewAgentProgress?.((said) => {
          if (said.startId !== startId) return;
          // Its failed start closed the pane it showed: let it go before the answer says why.
          if (said.type === "closed") {
            if (said.paneId === madeId) closedMade(command.hostId, said.paneId);
            return;
          }
          if (said.type !== "pane" || shown) return;
          shown = true;
          madeId = said.paneId;
          showMade(command.hostId, said);
        });
        const started = bridge
          .newAgent(command.hostId, { workspaceId: command.workspaceId, folder: command.folder, kind: command.kind }, startId)
          .then((result) => {
            if (!shown) select(command.hostId, result.paneId);
          })
          .catch((failure: unknown) => setNotice(`Not started: ${String(failure)}`))
          .finally(() => stop?.());
        void started.then(() => wait(600)).then(afterPaint).then(() => bridge.appCommandDone(command.id));
        return;
      }
    }
    void afterPaint().then(() => bridge.appCommandDone(command.id));
  };
  useEffect(() => bridge.onAppCommand((command) => commandHandler.current(command)), [bridge]);

  const ready = useRef(false);
  useEffect(() => {
    if (ready.current || hosts === null || info === null) return;
    ready.current = true;
    void document.fonts.ready.then(afterPaint).then(() => bridge.appCommandDone(RENDERER_READY));
  }, [hosts, info, bridge]);

  // Dynamic window title reflecting the active pane, workspace, or overlay screen.
  useEffect(() => {
    let title = "Adari";
    if (settings !== null) {
      title = "Settings · Adari";
    } else if (overviewShown) {
      title = "Changes · Adari";
    } else if (awayOpen) {
      title = "While You Were Away · Adari";
    } else if (searchOpen) {
      title = "Search · Adari";
    } else if (selectedRow !== null) {
      title =
        selectedRow.workspaceLabel !== ""
          ? `${selectedRow.name} · ${selectedRow.workspaceLabel} · Adari`
          : `${selectedRow.name} · Adari`;
    }
    if (typeof document !== "undefined") document.title = title;
    bridge.setWindowTitle?.(title);
  }, [bridge, settings, overviewShown, awayOpen, searchOpen, selectedRow]);

  const jumpTargets = useMemo(
    () =>
      visibleSidebarJumpTargets(sidebar, {
        grouping: sidebarPrefs.grouping,
        pinnedPaneKeys: sidebarPrefs.pinnedPaneKeys,
        pinnedFolded,
        foldedHosts,
        foldedProjects,
        collapsed: sidebarCollapsed,
      }),
    [sidebar, sidebarPrefs.grouping, sidebarPrefs.pinnedPaneKeys, pinnedFolded, foldedHosts, foldedProjects, sidebarCollapsed],
  );
  const jumpHints = useMemo<ReadonlyMap<string, number> | undefined>(() => {
    if (!cmdHoldActive || sidebarCollapsed || paletteOpen || settings !== null) return undefined;
    const map = new Map<string, number>();
    const skipTileDigits = tiles !== null;
    for (let i = 0; i < jumpTargets.length; i += 1) {
      const num = i + 1;
      if (skipTileDigits && num <= 4) continue;
      map.set(jumpTargets[i]!.key, num);
    }
    return map.size > 0 ? map : undefined;
  }, [cmdHoldActive, sidebarCollapsed, paletteOpen, settings, tiles, jumpTargets]);

  // ⌘K (Ctrl+K): global quick-jump palette (outside terminal focus); ⇧⌘↩ (Ctrl+Shift+Enter): send or approve and jump to next waiting agent;
  // ⌘J (Ctrl+J): the open pane's terminal drawer; ⇧⌘J (Ctrl+Shift+J): the next pane needing you. ⌘F (Ctrl+F): search. ⇧⌘F (Ctrl+Shift+F): search conversations. ⌘N (Ctrl+N): New agent.
  const jumpToWaiting = useCallback(() => {
    const next = nextNeedsYou({ ...sidebar, needsYou: connectedWaiting }, selectedKey);
    if (next !== null) select(next.hostId, next.row.paneID);
  }, [sidebar, connectedWaiting, selectedKey, select]);

  const newAgentOpen = newAgent !== null;
  useEffect(() => {
    const onKey = (event: KeyboardEvent): void => {
      // An open rename field owns every key (none taken here, so it gets them all).
      if (keyOwners.any()) return;
      const mac = info?.platform === "darwin";
      // ⌘, (Ctrl+,): Settings, and again back to the pane (taken before the terminal sees it).
      if (isSettingsShortcut(event, mac)) {
        event.preventDefault();
        event.stopPropagation();
        toggleSettings("key");
        return;
      }
      // ⌘B (Ctrl+B off Mac outside terminal): collapse/expand the sidebar.
      if ((isToggleSidebarShortcut(event, mac) && (mac || !focusInTerminal())) ||
          (mac && event.metaKey && !event.altKey && !event.ctrlKey && !event.shiftKey && event.key === "\\")) {
        event.preventDefault();
        event.stopPropagation();
        setSidebarCollapsed((collapsed) => !collapsed);
        return;
      }
      // ⌘Z (Ctrl+Z): undo recent Snooze or Settle within the 5-second grouped window when focus is not in an editable target.
      const modOnly = mac
        ? event.metaKey && !event.ctrlKey && !event.altKey && !event.shiftKey
        : event.ctrlKey && !event.metaKey && !event.altKey && !event.shiftKey;
      if (
        modOnly &&
        event.key.toLowerCase() === "z" &&
        triageUndoRef.current !== null &&
        settingsRef.current === null &&
        !paletteOpen &&
        !escapeOwners.any() &&
        !isBlockedFocusTarget(typeof document === "undefined" ? null : document.activeElement)
      ) {
        event.preventDefault();
        event.stopPropagation();
        handleUndoTriage();
        return;
      }
      // F6 / ⇧F6: the next or previous region, taken before the terminal sees it (it leaves a terminal too).
      // Over Settings, a dialog or a menu it moves nothing, and is still the window's.
      const region = regionShortcut(event);
      if (region !== null) {
        event.preventDefault();
        event.stopPropagation();
        if (!event.isComposing && settingsRef.current === null && !paletteOpen && !escapeOwners.any()) regions?.move(region);
        return;
      }
      // ⌥⌘↩: Focus tile and back, while the main area shows a pane (held down, it toggles once; with
      // View › Focus Tile's same press, once). Taken before a message box, whose Return would send.
      if (isFocusTileShortcut(event, mac)) {
        if (settingsRef.current !== null || paletteOpen || !mainShowsPane.current) return;
        event.preventDefault();
        event.stopPropagation();
        if (!event.repeat && focusTileGate.take("key", Date.now())) toggleFocusTile();
        return;
      }
      // While tiles show: ⌘1-⌘4 a tile by its place, ⌃⌘ arrows the neighbouring one (taken before the terminal sees them;
      // not while Settings or CommandPalette covers them). While a tile fills the area, they move which one does.
      const shown = settingsRef.current === null && !paletteOpen ? tilesRef.current : null;
      const tileKey = shown === null ? null : tileShortcut(event, mac);
      if (shown !== null && tileKey !== null) {
        const target = tileKey.type === "tile" ? (shown.tiles[tileKey.index]?.paneId ?? null) : neighbourTile(shown.tiles, shown.focusedPaneId, tileKey.direction);
        if (tileKey.type === "tile" && target === null) return;
        event.preventDefault();
        event.stopPropagation();
        if (target !== null) focusTile(target, true);
        return;
      }
      // ⌘1..⌘9: jump directly to visible sidebar rows once the Cmd-hold hints are showing
      // (disabled when sidebar is collapsed, skipping 1..4 when split tiles own them, and leaving quick Cmd+digit chords untouched).
      const jumpDigit =
        cmdHoldActiveRef.current && !sidebarCollapsed && settingsRef.current === null && !paletteOpen && !escapeOwners.any()
          ? sidebarJumpDigit(event, mac)
          : null;
      if (jumpDigit !== null && (shown === null || jumpDigit >= 5)) {
        const target = jumpTargets[jumpDigit - 1];
        if (target !== undefined) {
          event.preventDefault();
          event.stopPropagation();
          select(target.hostId, target.paneId);
          setCmdHoldActive(false);
          return;
        }
      }
      if (mac && settingsRef.current === null && !paletteOpen && !usageOpen && !escapeOwners.any() && !event.isComposing) {
        if (event.metaKey && event.altKey && !event.ctrlKey && !event.shiftKey && event.key === "ArrowDown") {
          event.preventDefault();
          event.stopPropagation();
          jumpToWaiting();
          return;
        }
        // Split tiles and held-key sidebar hints keep their own number shortcuts.
        const digit = sidebarJumpDigit(event, mac);
        if (!shown && mainShowsPane.current && selectedRow?.isAgent && digit !== null && digit <= 3) {
          event.preventDefault();
          event.stopPropagation();
          pickTab(digit === 1 ? "chat" : digit === 2 ? "terminal" : "changes");
          return;
        }
      }
      const shortcut = appShortcut(event, mac);
      if (shortcut === null) return;

      if (shortcut === "search") {
        // Inside terminal focus: let TerminalView open its in-buffer FindBar.
        if (focusInTerminal()) return;
        // Never steal Cmd+F into a covered Chat or sidebar while Settings, Command Palette, Usage, PictureViewer, or a modal owns overlays.
        if (settingsRef.current !== null || paletteOpen || usageOpen) return;
        const inFindBar =
          typeof document !== "undefined" &&
          (document.activeElement as { closest?: (selector: string) => unknown } | null)?.closest?.(".qol-find-bar") != null;
        if (escapeOwners.any() && !inFindBar) return;
        event.preventDefault();
        event.stopPropagation();
        const inSidebar =
          typeof document !== "undefined" &&
          (document.activeElement as { closest?: (selector: string) => unknown } | null)?.closest?.(".sb") != null;
        if (
          !inSidebar &&
          mainShowsPane.current &&
          selectedHost !== null &&
          selectedRow !== null &&
          selectedRow.isAgent &&
          tab === "chat" &&
          chatFindBus.open(draftKey(selectedHost.id, selectedRow.paneID))
        ) {
          return;
        }
        if (!sidebarCollapsed) setSearch((current) => current ?? "");
        return;
      }

      if (shortcut === "commandPalette") {
        if (paletteOpen) {
          event.preventDefault();
          event.stopPropagation();
          closePalette(true);
          return;
        }
        // Outside terminal focus: open the global quick-jump command palette.
        if (focusInTerminal()) return;
        event.preventDefault();
        event.stopPropagation();
        openPalette();
        return;
      }

      if (shortcut === "triageNext") {
        if (
          newAgentOpen ||
          paletteOpen ||
          settingsRef.current !== null ||
          usageOpen ||
          escapeOwners.any() ||
          !mainShowsPane.current ||
          selectedHost === null ||
          selectedRow === null
        ) {
          return;
        }
        if (focusInTerminal() || focusInDrawer()) return;
        const paneDraftKey = draftKey(selectedHost.id, selectedRow.paneID);
        const draft = composerDrafts.get(paneDraftKey);
        const composerText = draft.recalled ?? draft.text;
        const hasContent = composerText.trim() !== "" || draft.chips.some(isSendable);
        const inComposer = focusInComposer();

        const jumpNextWaiting = (): void => {
          const next = nextNeedsYou({ ...sidebar, needsYou: connectedWaiting }, selectedKey);
          if (next !== null && next.key !== selectedKey) select(next.hostId, next.row.paneID);
        };

        if (inComposer && hasContent && !draft.sending) {
          event.preventDefault();
          event.stopPropagation();
          const active = typeof document === "undefined" ? null : (document.activeElement as { closest?: (selector: string) => Element | null } | null);
          const sendButton = (active?.closest?.(".cmp")?.querySelector?.('button.send.on[aria-label="Send"]') ??
            (typeof document === "undefined" ? null : document.querySelector('.chat-area .cmp button.send.on[aria-label="Send"]'))) as HTMLButtonElement | null;
          sendButton?.click();
          jumpNextWaiting();
          return;
        }

        if (!hasContent && selectedHost.state === "connected") {
          const prompt = needsCards.forPane(selectedHost.id, selectedRow.paneID);
          const shownCard = needsCardShown(selectedRow, prompt);
          const cardState = needsCards.card(selectedHost.id, selectedRow.paneID);
          const match = prompt === null || prompt.reading === null ? null : readingMatch(prompt.reading);
          const startScreen = startScreenOf(selectedHost, selectedRow.paneID);
          if (shownCard && startScreen === null && !cardState.busy && cardState.sent === null && match !== null) {
            const idx = needsCards.selection(selectedHost.id, selectedRow.paneID, match, firstCardSelection(match));
            const approval = safePrimaryApproval(match, idx);
            if (approval !== null) {
              event.preventDefault();
              event.stopPropagation();
              void needsCards.answer(bridge, selectedHost, selectedRow.paneID, selectedRow.kind, match, approval);
              jumpNextWaiting();
            }
          }
        }
        return;
      }

      // Taken here, before the terminal sees it (ghostty-web's encoder ignores defaultPrevented,
      // so ⇧⌘N typed n and Ctrl+Shift+N sent Ctrl+N), as the tile keys above are.
      event.preventDefault();
      event.stopPropagation();
      if (shortcut === "nextNeedsYou") {
        jumpToWaiting();
      } else if (shortcut === "toggleTerminal") {
        // The open pane's terminal drawer (once, with View › Terminal's same press).
        if (drawerGate.take("key", Date.now())) toggleDrawer();
      } else if (shortcut === "searchConversations") {
        openConversations(null);
      } else if (shortcut === "newWorkspace") {
        openNewWorkspace();
      } else if (shortcut === "openUsage") {
        setUsageOpen(true);
      } else {
        openNewAgent(null);
      }
    };
    window.addEventListener("keydown", onKey, true);
    return () => window.removeEventListener("keydown", onKey, true);
  }, [
    info,
    bridge,
    hosts,
    sidebar,
    connectedWaiting,
    selectedHost,
    selectedRow,
    selectedKey,
    newAgentOpen,
    paletteOpen,
    openPalette,
    closePalette,
    select,
    openNewAgent,
    openNewWorkspace,
    openConversations,
    focusTile,
    toggleSettings,
    toggleDrawer,
    drawerGate,
    regions,
    focusTileGate,
    toggleFocusTile,
    jumpTargets,
    jumpToWaiting,
    pickTab,
    sidebarCollapsed,
    usageOpen,
    tab,
    handleUndoTriage,
  ]);

  viewHandler.current = (command: ViewCommand) => {
    // The native menu's commands wait while a rename field is open.
    if (keyOwners.any()) return;
    if (command === "new-workspace") openNewWorkspace();
    else if (command === "toggle-box") setBoxShown((shown) => !shown);
    // View › Terminal (⌘J), the open pane's terminal drawer.
    else if (command === "toggle-terminal") {
      if (drawerGate.take("menu", Date.now())) toggleDrawer();
    }
    // View › Focus Tile (⌥⌘↩, once with the key's same press) and Restore Split, while the main area shows a pane.
    else if (command === "focus-tile") {
      if (mainShowsPane.current && focusTileGate.take("menu", Date.now())) toggleFocusTile();
    } else if (command === "restore-split") {
      if (mainShowsPane.current) restoreSplit();
    }
    // The View menu's While You Were Away and What Each Agent Changed.
    else if (command === "open-away") {
      setOverviewShown(false);
      setSearchOpen(false);
      setAwayOpen(true);
    } else if (command === "open-changes") {
      setAwayOpen(false);
      setSearchOpen(false);
      setOverviewShown(true);
    }
    else if (command === "open-usage") setUsageOpen(true);
    else if (command === "toggle-changes") {
      if (overviewShown || awayOpen || searchOpen || selectedRow === null) return;
      const next = changesToggled(tab, selectedRow.isAgent, changesCovered);
      if (next !== null) pickTab(next);
    } else setFontSize((size) => nextFontSize(size, command));
  };

  // Each text field taking the focus (the terminal, the Composer) is where a rename
  // field gives the keyboard back after Return or Esc.
  useEffect(() => {
    const noted = (event: FocusEvent): void => {
      focusReturn.noted(event.target);
      regions?.noted(event.target);
    };
    window.addEventListener("focusin", noted, true);
    return () => window.removeEventListener("focusin", noted, true);
  }, [regions]);

  // Escape leaves the away screen and the search screen (there it is not Stop).
  useEscapeOwner(awayOpen || searchOpen);
  useEffect(() => {
    if (!awayOpen && !searchOpen) return;
    const onKey = (event: KeyboardEvent): void => {
      if (event.key !== "Escape") return;
      setAwayOpen(false);
      setSearchOpen(false);
    };
    window.addEventListener("keydown", onKey);
    return () => window.removeEventListener("keydown", onKey);
  }, [awayOpen, searchOpen]);

  // Esc while a tile fills the area brings the split back, last of all: never while something on top owns
  // Esc (a menu, a dialog, the box over the terminal, a picture), never from a terminal (Esc is its
  // program's), and never when another handler took the key (Stop in a working agent's box or Chat, a
  // take-back): it looks once the key's own handlers have all run.
  const filled = tiles !== null && tiles.maximizedPaneId !== null;
  useEffect(() => {
    if (!filled || typeof window.addEventListener !== "function") return;
    const onKey = (event: KeyboardEvent): void => {
      if (event.key !== "Escape" || event.metaKey || event.ctrlKey || event.altKey || event.shiftKey || event.isComposing || event.repeat) return;
      if (event.defaultPrevented || escapeOwners.any() || keyOwners.any() || settingsRef.current !== null || !mainShowsPane.current) return;
      if (focusInTerminal() || focusInDrawer()) return;
      setTimeout(() => {
        if (!event.defaultPrevented) restoreSplit();
      }, 0);
    };
    window.addEventListener("keydown", onKey);
    return () => window.removeEventListener("keydown", onKey);
  }, [filled, restoreSplit]);

  // ⌘J acts only while the main area shows a pane (not a screen over it: Changes,
  // away, search, New agent, or Settings, whose page hides the pane and its drawer until it closes).
  mainShowsPane.current = !overviewShown && !awayOpen && !searchOpen && made === null && settings === null;

  const macPlatform = info?.platform === "darwin";
  const quickJumpCandidates = useMemo(
    () =>
      !paletteOpen
        ? []
        : buildQuickJumpCandidates(hosts ?? [], {
            nowUnixMs: now,
            seenDone,
            drawerShells,
            needsPills,
            pinnedPaneKeys: sidebarPrefs.pinnedPaneKeys,
          }),
    [paletteOpen, hosts, now, seenDone, drawerShells, needsPills, sidebarPrefs.pinnedPaneKeys],
  );
  const paletteActions = useMemo<CommandPaletteAction[]>(() => {
    const waitingCount = connectedWaiting.length;
    const actions: CommandPaletteAction[] = [
      {
        id: "jump-next-waiting",
        label: "Jump to next waiting agent",
        subtitle: waitingCount > 0 ? `${waitingCount} waiting across connected hosts` : "No waiting agents right now",
        shortcut: macPlatform ? "⇧⌘J" : "Ctrl+Shift+J",
        keywords: ["triage", "needs you", "approval", "waiting", "next"],
        onRun: jumpToWaiting,
      },
      {
        id: "toggle-sidebar",
        label: sidebarCollapsed ? "Show Sidebar" : "Hide Sidebar",
        subtitle: "Toggle the left sidebar for more reading width",
        shortcut: macPlatform ? "⌘B" : "Ctrl+B",
        keywords: ["sidebar", "collapse", "toggle", "panel", "hide", "show"],
        active: sidebarCollapsed,
        onRun: () => setSidebarCollapsed((collapsed) => !collapsed),
      },
      {
        id: "focus-tile",
        label: tiles?.maximizedPaneId != null ? "Restore Split Layout" : "Focus Tile",
        subtitle: "Expand the focused split pane to fill the main area",
        shortcut: macPlatform ? "⌥⌘↩" : "Ctrl+Alt+Enter",
        keywords: ["split", "zoom", "maximize", "focus", "tile"],
        active: tiles?.maximizedPaneId != null,
        onRun: () => toggleFocusTile(),
      },
      {
        id: "new-agent",
        label: "New Agent",
        subtitle: "Start a new coding agent in a workspace",
        shortcut: macPlatform ? "⌘N" : "Ctrl+N",
        keywords: ["start", "launch", "claude", "codex", "agent"],
        onRun: () => openNewAgent(null),
      },
      {
        id: "new-workspace",
        label: "New Workspace",
        subtitle: "Create a new Herdr workspace on a connected machine",
        shortcut: macPlatform ? "⇧⌘N" : "Ctrl+Shift+N",
        keywords: ["workspace", "folder", "project", "create"],
        onRun: () => openNewWorkspace(),
      },
      {
        id: "pair-phone",
        label: "Pair iPhone or iPad",
        subtitle: "Scan a QR code to add remote machines in Adari",
        keywords: ["ios", "qr", "pairing", "mobile", "ssh"],
        onRun: openPairing,
      },
      {
        id: "open-usage",
        label: "Open Usage & Quotas",
        subtitle: "Runway for every quota window on every machine",
        shortcut: macPlatform ? "⇧⌘U" : "Ctrl+Shift+U",
        keywords: ["usage", "quota", "limits", "deck"],
        onRun: () => setUsageOpen(true),
      },
      {
        id: "open-settings",
        label: "Open Settings",
        subtitle: "Machines, chat, uploads, appearance, notifications, and updates",
        shortcut: settingsKey(macPlatform),
        keywords: ["preferences", "config", "machines"],
        onRun: () => openSettings(),
      },
      {
        id: "toggle-terminal-drawer",
        label: "Toggle Terminal Drawer",
        subtitle: "Open or hide the shell drawer under the current agent",
        shortcut: macPlatform ? "⌘J" : "Ctrl+J",
        keywords: ["terminal", "shell", "drawer"],
        onRun: () => toggleDrawer(),
      },
      {
        id: "check-machines",
        label: "Check Machines",
        subtitle: "Reconnect or refresh offline machines",
        keywords: ["retry", "reconnect", "ssh", "host", "machine", "refresh"],
        onRun: () => {
          const targets = (hosts ?? []).filter((host) => host.state !== "connected" || host.id === selectedHost?.id);
          for (const host of targets) {
            void bridge.retryHost(host.id).then(receiveHosts, () => undefined);
          }
          setNotice(targets.length > 0 ? `Checking ${targets.length === 1 ? targets[0]!.name : `${targets.length} machines`}…` : "All machines connected.");
        },
      },
      {
        id: "reload-window",
        label: "Reload Window",
        subtitle: "Reload the Adari interface and reattach active panes",
        keywords: ["reload", "refresh", "restart", "window"],
        onRun: () => {
          if (bridge.reloadWindow !== undefined) bridge.reloadWindow();
          else if (typeof window !== "undefined") window.location.reload();
        },
      },
      {
        id: "group-by-host",
        label: "Group Sidebar by Host",
        subtitle: "Organize panes by machine and workspace",
        keywords: ["sidebar", "group", "host", "machine", "projects"],
        active: sidebarPrefs.grouping === "host",
        onRun: () => {
          handleSetGrouping("host");
          setMode("projects");
        },
      },
      {
        id: "group-by-status",
        label: "Group Sidebar by Status",
        subtitle: "Organize panes by Needs you, Working, Done, and Idle",
        keywords: ["sidebar", "group", "status", "priority"],
        active: sidebarPrefs.grouping === "status",
        onRun: () => {
          handleSetGrouping("status");
          setMode("priority");
        },
      },
      {
        id: "group-by-project",
        label: "Group Sidebar by Project",
        subtitle: "Organize panes across machines by folder name",
        keywords: ["sidebar", "group", "project", "folder"],
        active: sidebarPrefs.grouping === "project",
        onRun: () => handleSetGrouping("project"),
      },
    ];
    return actions;
  }, [
    macPlatform,
    connectedWaiting,
    jumpToWaiting,
    sidebarCollapsed,
    tiles,
    hosts,
    selectedHost,
    selectedKey,
    select,
    toggleFocusTile,
    openNewAgent,
    openNewWorkspace,
    openPairing,
    openSettings,
    toggleDrawer,
    bridge,
    receiveHosts,
    sidebarPrefs.grouping,
    handleSetGrouping,
    setMode,
  ]);

  if (hosts === null || info === null) return <div className="app" />;

  /** A shell of the agent pane's drawer needs you (an agent started in it is blocked); the sidebar leaves it out. */
  const drawerNeedsYou = (host: HostView, ownerPaneId: string): boolean =>
    drawers
      .state(host.id, ownerPaneId)
      .shells.some((shell) => drawerShellBelongs(ownerPaneId, shell.paneId, host.topology) && findRow(hosts, host.id, shell.paneId, { nowUnixMs: now, seenDone })?.glyph === "needsYou");
  /** An agent pane's terminal drawer as its pane (or the split) shows it; none for a shell. */
  const drawerViewFor = (host: HostView, row: SidebarRow): DrawerView | null => {
    if (!row.isAgent) return null;
    const key = `${host.id}|${row.paneID}`;
    const state = drawers.state(host.id, row.paneID);
    const shown = selection !== null && selection.hostId === host.id && selection.paneId === row.paneID;
    // A saved shell that is the agent's own pane or another workspace's is never shown
    // (pruned once its machine answers; hidden until then).
    const shells = state.shells.filter((shell) => drawerShellBelongs(row.paneID, shell.paneId, host.topology));
    // Named by the drawer's order; a shell that needs you (an agent started in it, blocked) is out of the
    // sidebar, so its tab and the drawer button show a dot.
    const shellViews = shells.map((shell, index) => {
      const shellRow = findRow(hosts, host.id, shell.paneId, { nowUnixMs: now, seenDone });
      return { paneId: shell.paneId, row: shellRow, label: drawerShellLabel(index), needsYou: shellRow?.glyph === "needsYou" };
    });
    return {
      state,
      shells: shellViews,
      needsYou: shellViews.some((shell) => shell.needsYou),
      review: shown && shellReview?.key === key
        ? { ...shellReview, dismiss: () => { drawerRequestGen.current += 1; setShellReview(null); } }
        : undefined,
      opening: drawerOpening.has(key),
      note: drawerNotes[key] ?? null,
      folder: drawerFolderOf(host, row),
      wantsKeys: shown && drawerKeys.wants,
      focusSignal: drawerKeys.signal,
      onToggle: () => toggleDrawer(row.paneID),
      onNewShell: () => newDrawerShell(host.id, row.paneID),
      onCloseShell: (paneId) => closeDrawerShell(host.id, row.paneID, paneId),
      onSelectShell: (paneId) => selectDrawerShell(host.id, row.paneID, paneId),
      onHeight: (height) => drawers.setHeight(host.id, row.paneID, height),
      onEscape: restoreDrawerFocus,
      onDismissNote: () => setDrawerNote(key, null),
    };
  };
  // The agents whose update is ready (UpdateMark), listed in Settings › Agents and the legacy Updates section.
  const updateReady: UpdateReadyPane[] = settings === "agents" || settings === "updates" ? updateReadyPanes(hosts) : [];

  const draftKinds = draft ? Array.from(new Set([...startableKinds(draft.place.workspaceId), ...draft.brief.lanes.map(l => l.agentKind)])) : [];
  const readings = draft && fanoutUsage
    ? launcherQuotas(fanoutUsage.snapshot, fanoutUsage.prefs, "this-mac", draftKinds, {}, quotaTime) : [];
  const withRunStrip = (pane: React.ReactNode) => {
    const lane = focusedRun?.lanes.find(l => l.paneId === selection?.paneId && hasVerifiedLanePane(liveHostsForStrip, focusedRun, l));
    if (!focusedRun || !lane) return pane;
    return (
      <div className="main">
        <FanoutRunStrip
          run={focusedRun}
          selectedLaneId={lane.id}
          active={!fanoutOpen && !settingsShown && !paletteOpen && !usageOpen && !newAgent && !newWorkspace && !closing && !rowMenu && !picker && !hostDialog && !pairing && !askingHost}
          onSelectLane={id => visitLane(focusedRun, id)}
          onOpenChat={id => visitLane(focusedRun, id, "chat")}
          onOpenReport={id => visitLane(focusedRun, id, "chat")}
          onOpenReview={id => visitLane(focusedRun, id, "changes")}
          onStopAll={() => stopLanes(focusedRun)}
          onOpenMergeBack={() => openMerge(focusedRun)}
        />
        {lane.errorMessage && <div className="fo-preflight-err" role="alert">{lane.errorMessage}</div>}
        {pane}
      </div>
    );
  };
  const groupFor = (run: ActiveRun) => ({
    id: run.id, title: run.brief.title, count: run.lanes.length,
    open: () => {
      const first = run.lanes.find(l => hasLanePane(run, l));
      if (first) visitLane(run, first.id);
      else openMerge(run);
    },
    ...(canDismissRun(run) ? { dismiss: () => void dismissRun(run) } : {}),
  });

  return (
    <div className={settings === null ? "app" : "app settings-open"}>
      <Sidebar
        fanoutOpen={fanoutOpen}
        fanoutGroups={activeRuns.map(groupFor)}
        sidebar={sidebar}
        onNextWaiting={jumpToWaiting}
        waitingCount={connectedWaiting.length}
        nextWaitingKey={info.platform === "darwin" ? "⌥⌘↓" : "Ctrl+Shift+J"}
        selectedKey={selectedKey}
        shownKeys={shownKeys}
        search={search}
        demo={info.demo}
        foldedHosts={foldedHosts}
        needsPills={needsPills}
        onSelect={select}
        onRowMenu={(hostId, paneId, x, y) => void openRowMenu(hostId, paneId, x, y)}
        onToggleHost={(hostId) => setHostFolded(hostId, !foldedHosts.has(hostId))}
        onHostMenu={openHostMenu}
        onRetryHost={(hostId) => void bridge.retryHost(hostId).then(receiveHosts, () => undefined)}
        onMode={setMode}
        onToggleWorkspace={(hostId, workspaceId) => setFoldState((state) => fold.toggleWorkspace(state, workspaceId, hostId))}
        onToggleExpanded={(hostId, workspaceId) => setFoldState((state) => fold.toggleExpanded(state, workspaceId, hostId))}
        onToggleSection={(kind: SidebarPrioritySectionKind) => setFoldState((state) => fold.toggleSection(state, kind))}
        onSearch={setSearch}
        onPairPhone={openPairing}
        onAddHost={() => setHostDialog({ editing: null })}
        onOpenSettings={() => toggleSettings("button")}
        settingsOpen={settings !== null}
        settingsKey={settingsKey(info.platform === "darwin")}
        onOpenUsage={() => setUsageOpen((open) => !open)}
        usageOpen={usageOpen}
        grouping={sidebarPrefs.grouping}
        onGrouping={handleSetGrouping}
        pinnedPaneKeys={sidebarPrefs.pinnedPaneKeys}
        onTogglePin={handleTogglePin}
        onOpenPalette={() => openPalette()}
        onOpenPorts={() => openPalette(">ports ")}
        paletteKey={info.platform === "darwin" ? "⌘K" : "Ctrl+K"}
        jumpHints={jumpHints}
        triage={triage}
        onSnoozePane={handleSnoozePane}
        onWakePane={handleWakePane}
        onSettlePane={handleSettlePane}
        onUnsettlePane={handleUnsettlePane}
        collapsed={sidebarCollapsed}
        pinnedFolded={pinnedFolded}
        onTogglePinnedFolded={() => setPinnedFolded((folded) => !folded)}
        foldedProjects={foldedProjects}
        onToggleProjectGroup={toggleProjectGroup}
        updatePill={shownPill === null ? null : <UpdatePill pill={shownPill} onAction={updateAction} />}
        onNewAgent={openNewAgent}
        onWorkspaceMenu={openWorkspaceMenu}
        onMoveWorkspace={(hostId, workspaceId, before) =>
          setFoldState((state) => dropWorkspace(state, hostsRef.current.find((candidate) => candidate.id === hostId), workspaceId, before, Date.now()))
        }
        newAgentKey={info.platform === "darwin" ? "⌘N" : "Ctrl+N"}
        onNewWorkspace={() => openNewWorkspace()}
        newWorkspaceKey={info.platform === "darwin" ? "⇧⌘N" : "Ctrl+Shift+N"}
        renaming={
          renaming === null
            ? null
            : { key: renaming.key, initial: renaming.initial, ...(renaming.kind === "pane" && renaming.target === "tab" ? { target: "tab" as const } : {}) }
        }
        onRenameSave={saveRename}
        onRenameCancel={cancelRename}
        top={
          search === null ? null : (
            <button className={searchOpen ? "search-all on" : "search-all"} onClick={() => openConversations(isTooShort(search) ? null : search.trim())}>
              {searchAllText(search)}
            </button>
          )
        }
      />
      {overviewShown ? (
        <ChangesOverview bridge={bridge} hosts={hosts} onOpenAgent={openAgentChanges} onClose={() => setOverviewShown(false)} />
      ) : awayOpen ? (
        <AwayScreen
          state={away}
          now={now / 1000}
          onClose={() => setAwayOpen(false)}
          onOpenCard={(card) => {
            openInChat(card.macID, card.paneID);
            revealRequests.ask(card.macID, card.paneID, card.firstNewItemID);
          }}
          onMarkSeen={() => bridge.awayMarkSeen()}
          onShown={awayShown}
        />
      ) : searchOpen ? (
        <SearchScreen
          bridge={bridge}
          state={searchState}
          query={conversationQuery}
          now={now / 1000}
          onQuery={setConversationQuery}
          onOpen={openResult}
          onClose={() => setSearchOpen(false)}
        />
      ) : made !== null ? (
        <NewWorkspaceReady
          hostName={made.hostName}
          label={made.label}
          folder={made.folder}
          elsewhere={made.elsewhere}
          present={newAgentPlacesNow.some((place) => place.hostId === made.hostId && place.workspaceId === made.workspaceId)}
          onStartAgent={() => {
            // That exact machine and workspace, as New agent can start there now.
            if (!newAgentPlaces(hostsRef.current).some((place) => place.hostId === made.hostId && place.workspaceId === made.workspaceId)) {
              setNotice(`Not started: ${made.label} is not available on ${made.hostName} now.`);
              return;
            }
            openNewAgent({ hostId: made.hostId, workspaceId: made.workspaceId }, made.folder, true);
          }}
          onOpenShell={() => setMade(null)}
        />
      ) : selectedHost !== null && selectedRow !== null ? withRunStrip(
        // One pane area for one tile or several (split/SplitView.tsx): the same keyed tiles whatever the tab does,
        // so no Chat or terminal is made again going between one pane and a split, or filling the area and back.
        <SplitView
          host={selectedHost}
          title={tabTitle(selectedHost, selectedRow)}
          tiles={
            tiles === null
              ? [{ paneId: selectedRow.paneID, index: 0, frame: { left: 0, top: 0, width: 1, height: 1 }, covered: settingsShown || fanoutOpen, row: selectedRow, view: tab }]
              : oneChangesTile(
                  tiles.tiles.map((tile): TileEntry => {
                    const row = findRow(hosts, selectedHost.id, tile.paneId, { nowUnixMs: now, seenDone });
                    return {
                      paneId: tile.paneId,
                      index: tile.index,
                      frame: tile.frame,
                      covered: tile.covered || settingsShown || fanoutOpen,
                      row,
                      view: row === null ? "terminal" : views.view(selectedHost.id, row),
                      drawerOpen: row !== null && row.isAgent && drawers.state(selectedHost.id, row.paneID).open,
                      drawerNeedsYou: row !== null && row.isAgent && drawerNeedsYou(selectedHost, row.paneID),
                    };
                  }),
                  tiles.focusedPaneId,
                )
          }
          layout={shownLayout}
          dividers={tiles?.dividers ?? []}
          focusedPaneId={tiles?.focusedPaneId ?? selectedRow.paneID}
          lone={
            tiles !== null
              ? null
              : {
                  tab,
                  onTab: pickTab,
                  ghostty,
                  onOpenInGhostty: () => openInGhostty(selectedHost.id, selectedRow.paneID),
                  onSplitMenu: (x, y) => openSplitMenu(selectedRow.paneID, x, y),
                  menuContext: () => paneContextOf(selectedHost.id, selectedRow.paneID),
                  onClose: (kept) => askClosePane(selectedHost.id, kept === undefined ? paneContextOf(selectedHost.id, selectedRow.paneID) : kept),
                  onRename: (kept) => beginPaneRename(selectedHost.id, kept === undefined ? paneContextOf(selectedHost.id, selectedRow.paneID) : kept),
                  onOpenPane: select,
                }
          }
          maximizedPaneId={tiles?.maximizedPaneId ?? null}
          herdrZoomed={tiles?.herdrZoomed === true}
          overflow={(tiles?.overflow ?? []).map((paneId) => ({ paneId, row: findRow(hosts, selectedHost.id, paneId, { nowUnixMs: now, seenDone }) }))}
          focusSignal={tileKeys}
          mac={info.platform === "darwin"}
          fontSize={fontSize}
          boxShown={boxShown}
          onBoxShown={setBoxShown}
          onFocus={focusTile}
          onView={chooseTileView}
          onToggleMaximize={toggleFocusTile}
          onUnzoomInHerdr={() => zoomPane(tiles?.herdrZoomedPaneId ?? selectedRow.paneID, false)}
          onOverflow={(paneId) => focusTile(paneId, true)}
          onClose={askClose}
          onSplitMenu={openSplitMenu}
          onResizing={resizing}
          onResize={resized}
          onResizeCancel={resizeCancelled}
          drawer={drawerViewFor(selectedHost, selectedRow)}
          onToggleDrawer={toggleDrawer}
          onReviewCommand={reviewCommand}
        />
      ) : (
        <EmptyState needsYou={sidebar.badge} hosts={hosts.length} />
      )}
      {settings === null ? null : (
        <SettingsPage
          bridge={bridge}
          info={info}
          hosts={hosts}
          section={settings}
          onSection={(section) => {
            settingsSection.current = section;
            setSettings(section);
          }}
          onClose={() => closeSettings(true)}
          onPairPhone={openPairing}
          covered={pairing !== null || hostDialog !== null || usageOpen || paletteOpen || rowMenu !== null || picker !== null || newAgent !== null || newWorkspace !== null || closing !== null}
          fontSize={fontSize}
          onFontCommand={(command) => setFontSize((size) => nextFontSize(size, command))}
          onAddMachine={() => setHostDialog({ editing: null })}
          onEditMachine={(hostId) =>
            void bridge.hostSettings(hostId).then(
              (editing) => {
                if (editing !== null) setHostDialog({ editing });
              },
              (error: unknown) => setNotice(`That machine could not be opened for editing: ${failureText(error)}`),
            )
          }
          onRemoveMachine={(hostId) =>
            bridge.removeHost(hostId).then(receiveHosts, (error: unknown) => setNotice(`Not removed: ${failureText(error)}`))
          }
          updateReady={updateReady}
          inView={selection === null || selectedRow === null ? null : { hostId: selection.hostId, workspaceId: selectedRow.workspaceID }}
          onOpenPane={select}
          update={updateView}
          onUpdateAction={updateAction}
          onOpenUsage={() => setUsageOpen(true)}
          uiPrefs={uiPrefs}
          onUiPrefs={setUiPrefs}
        />
      )}
      {rowMenu === null ? null : <ContextMenu x={rowMenu.x} y={rowMenu.y} items={rowMenu.items} onClose={closeRowMenu} />}
      {picker === null ? null : (
        <HandoffPickerView
          key={picker.id}
          request={picker}
          store={handoffStore}
          recents={recents.list()}
          mac={info.platform === "darwin"}
          onPick={pick}
          onCopy={(text) => bridge.copyText(text)}
          onClose={closePicker}
        />
      )}
      {handoffToast === null ? null : (
        <HandoffToastView
          text={handoffToast.text}
          onOpen={
            handoffToast.target === null || findRow(hosts, handoffToast.target.hostId, handoffToast.target.paneId, { nowUnixMs: now, seenDone }) === null
              ? null
              : () => {
                  const target = handoffToast.target!;
                  handoffStore.dismissToast();
                  openTarget(target);
                }
          }
          onClose={() => handoffStore.dismissToast()}
        />
      )}
      {/* A localhost link opened through a port forward, or why not (link-router.ts). */}
      <PortForwardToast bridge={bridge} />
      {notice === null ? null : (
        <div className="app-toast" role="status" onClick={() => setNotice(null)}>
          {notice}
        </div>
      )}
      {triageUndo === null ? null : (
        <div className="qol-undo-toast" role="status" aria-live="polite" data-triage-undo="">
          <span className="qol-undo-text">{triageUndoLabel(triageUndo)}</span>
          <button type="button" className="qol-undo-btn" onClick={handleUndoTriage}>
            Undo ({macPlatform ? "⌘Z" : "Ctrl+Z"})
          </button>
          <button type="button" className="qol-undo-x" aria-label="Dismiss undo" onClick={() => setTriageUndo(null)}>
            ×
          </button>
        </div>
      )}
      {quitGuard.visible ? (
        <div className="qol-quit-guard" role="alert" aria-live="assertive" data-quit-guard="">
          Hold {macPlatform ? "⌘Q" : "Ctrl+Q"} to quit ({quitGuard.workingCount}{" "}
          {quitGuard.workingCount === 1 ? "agent" : "agents"} working)
        </div>
      ) : null}
      {recoveryNotice === null ? null : (
        <div className="qol-recovery-banner" role="status" data-recovery-banner="">
          <span>{recoveryNotice}</span>
          <button type="button" className="qol-recovery-x" aria-label="Dismiss recovery notice" onClick={() => setRecoveryNotice(null)}>
            ×
          </button>
        </div>
      )}
      {pairingPending !== null || pairingWarning !== null ? (
        <div className="qol-recovery-banner" role="alert" data-pairing-revocation-warning="">
          <span>
            {pairingPending !== null
              ? `A previous one-time pairing key could not be revoked on ${pairingPending.labels.length ? pairingPending.labels.join(", ") : "a machine"}. Reconnect to remove it, or it will expire automatically in under 5 minutes.`
              : pairingWarning}
          </span>
          {pairingPending === null ? (
            <button type="button" className="qol-recovery-x" aria-label="Dismiss pairing warning" onClick={() => setPairingWarning(null)}>
              ×
            </button>
          ) : null}
        </div>
      ) : null}
      {fanoutOpen && (
        <dialog ref={fanoutDialog} aria-label={draft ? "Fan-out brief" : "Merge back"} aria-modal="true"
          style={{ margin: "auto", width: "min(940px, 96vw)", height: "min(820px, 92vh)", border: "1px solid var(--l2)", borderRadius: 14, background: "var(--s0)", color: "var(--ink-1)" }}
          onCancel={event => { event.preventDefault(); closeFanout(); }}>
          <div style={{ height: "100%", display: "flex", flexDirection: "column" }}>
            {mergeRun?.lanes.map(lane => lane.errorMessage && (
              <div key={lane.id} className="fo-preflight-err" role="alert">{lane.roleName}: {lane.errorMessage} Work kept at {lane.worktreePath}.</div>
            ))}
            {fanoutError && <div role="alert" className="fo-preflight-err">{fanoutError}</div>}
            {sheet.step === 3 && (sheet.inspectionError || sheet.message) && <div role="alert" className="fo-preflight-err">{sheet.inspectionError ?? sheet.message}</div>}
            {draft && (
              <FanoutFlow
                step={1} brief={draft.brief} preflight={draft.preflight}
                repos={Array.from(new Set([draft.brief.repoPath, ...draft.place.suggestions])).map(repoPath => ({
                  repoPath, repoName: repoPath.split("/").at(-1) ?? repoPath,
                  baseBranches: repoPath === draft.brief.repoPath ? [draft.brief.baseBranch] : [],
                }))}
                quotas={draftKinds.map(agentKind => ({
                  agentKind, label: agentName(agentKind),
                  remainingPercent: readings.find(q => q.kind === agentKind)?.window?.remainingPercent ?? null,
                }))}
                isStarting={fanoutBusy === "starting"}
                onChangeBrief={brief => {
                  if (fanoutBusy === "starting") return;
                  const changed = brief.repoPath !== draft.brief.repoPath;
                  setFanoutError(null);
                  setSheet({ ...draft, preflight: changed ? undefined : draft.preflight, brief: {
                    ...brief, title: brief.prompt.trim().split(/\r?\n/)[0]!.slice(0, 60),
                    baseBranch: changed ? "" : brief.baseBranch,
                  } });
                }}
                onStart={startFanout} onClose={closeFanout} onCancel={closeFanout}
              />
            )}
            {sheet.step === 3 && mergeRun && (
              <FanoutFlow
                step={3} brief={mergeRun.brief} run={mergeRun} mergeResult={sheet.result} mergeConflictCheck={sheet.check}
                isCheckingMerge={fanoutBusy === "checking" || inspecting.includes(mergeRun.id)}
                isMerging={fanoutBusy === "merging"}
                onRecheckMerge={sheet.result?.ok || sheet.inspectionError ? undefined : (_, targets, binding) => checkOrMerge(targets, binding)}
                onCopyPatch={async patchLaneId => {
                  try {
                    const { patch } = await bridge.fanoutInspect({ hostId: mergeRun.brief.hostId, runId: mergeRun.id, patchLaneId });
                    if (patch) bridge.copyText(patch);
                    else setFanoutError("No committed changes to copy.");
                  } catch (error) {
                    setFanoutError(failureText(error));
                  }
                }}
                onExecuteLocalMerge={(_, cleanup, targets, binding) => checkOrMerge(targets, binding, cleanup)}
                onOpenReview={id => visitLane(mergeRun, id, "changes")}
                onOpenReport={id => visitLane(mergeRun, id, "chat")}
                onOpenPush={() => {
                  if (!sheet.result?.ok) return;
                  closeFanout();
                  setNotice(`To publish ${mergeRun.brief.baseBranch}, review the remote and run git push yourself in ${mergeRun.brief.repoPath}.`);
                }}
                onDismissRun={
                  canDismissRun(mergeRun, sheet.result?.ok ? sheet.result.mergedBranches : [])
                    ? () => void dismissRun(mergeRun)
                    : undefined
                }
                onClose={closeFanout}
              />
            )}
          </div>
        </dialog>
      )}
      {newAgent === null ? null : (
        <NewAgentDialog
          onFanout={fanoutEnabled ? openBrief : undefined}
          places={newAgentPlacesNow}
          wanted={newAgent.wanted}
          storage={localStore()}
          splitTarget={newAgent.target ?? null}
          initialWhere={newAgent.where ?? "tab"}
          {...(newAgent.folder === undefined ? {} : { initialFolder: newAgent.folder })}
          {...(newAgent.exact === true ? { exact: true } : {})}
          folders={folderCalls}
          start={(place, folder, kind, where, models, startId) =>
            bridge.newAgent(
              place.hostId,
              {
                workspaceId: place.workspaceId,
                folder,
                kind,
                ...(where.type === "split" ? { where } : {}),
                // New agent's Model and Effort (none: the agent's defaults, no flag).
                ...(models === undefined || (models.model === null && models.effort === null) ? {} : { model: models.model, effort: models.effort }),
              },
              startId,
            )
          }
          {...(bridge.onNewAgentProgress === undefined ? {} : { progress: (listener: (progress: NewAgentProgress) => void) => bridge.onNewAgentProgress!(listener) })}
          onShown={(place, made) => {
            // The pane exists: the window goes to it (its terminal while the agent starts, its row from Herdr's answer)
            // and the start carries on.
            setNewAgent(null);
            showMade(place.hostId, made);
          }}
          onStarted={(place, result, shown) => {
            if (!shown) {
              setNewAgent(null);
              // Its view by its kind: Chat for an agent that answered, the terminal for a shell (or a command no agent came from).
              select(place.hostId, result.paneId);
            }
            if (result.summary !== null) setNotice(result.summary);
          }}
          onFailed={(_place, failed) => setNotice(`Not started: ${failed}`)}
          onClosed={(place, paneId) => closedMade(place.hostId, paneId)}
          onClose={() => setNewAgent(null)}
        />
      )}
      {newWorkspace === null ? null : (
        <NewWorkspaceDialog
          machines={newWorkspaceMachinesNow}
          hosts={hosts}
          wanted={newWorkspace.wanted}
          {...(newWorkspace.folder === undefined ? {} : { initialFolder: newWorkspace.folder })}
          folders={folderCalls}
          create={(machine, request) => bridge.newWorkspace(machine.hostId, request)}
          onCreated={(machine, result) => workspaceMade(machine.hostId, result)}
          onClose={() => setNewWorkspace(null)}
        />
      )}
      {closing === null ? null : (
        <ConfirmClose
          name={closing.name}
          {...(closing.body === undefined ? {} : { body: closing.body })}
          onConfirm={() => {
            setClosing(null);
            // The binding taken when Close was pressed: refused if the pane changed while you were asked.
            if (closing.drawerOwner !== undefined) closeShellNow(closing.hostId, closing.drawerOwner, closing.paneId, closing.binding, closing.from, true);
            else closePane(closing.hostId, closing.paneId, closing.binding, closing.from);
          }}
          onCancel={() => setClosing(null)}
        />
      )}
      {hostDialog === null ? null : (() => {
        const editingHost = hostDialog.editing === null ? null : hosts.find((h) => h.id === hostDialog.editing!.id) ?? null;
        return (
          <AddHostDialog
            editing={hostDialog.editing}
            activeBackend={editingHost?.activeBackend ?? null}
            initialDoctor={editingHost?.doctor ?? null}
            sshAgentAvailable={info.sshAgentAvailable}
            passwordStorage={info.passwordStorage}
            onClose={() => setHostDialog(null)}
            onSaved={(next) => {
              receiveHosts(next);
              setHostDialog(null);
            }}
          />
        );
      })()}
      {pairing !== null && (
        <PairPhoneModal
          machines={pairing}
          instantAvailable={info.platform === "darwin" && !info.demo && !info.capture}
          appStoreUrl={iosAppUrl}
          pendingRevocation={pairingPending}
          onRevocationWarning={setPairingWarning}
          onClose={() => {
            pairingOpenGenRef.current += 1;
            setPairing(null);
          }}
          onAddMachine={() => {
            pairingOpenGenRef.current += 1;
            setPairing(null);
            setHostDialog({ editing: null });
          }}
        />
      )}
      {usageOpen ? (
        <UsageModal
          bridge={bridge}
          hosts={hosts.map((h) => ({ id: h.id, name: h.name }))}
          onClose={() => setUsageOpen(false)}
        />
      ) : null}
      {paletteOpen ? (
        <CommandPalette
          hosts={hosts}
          initialQuery={paletteQuery}
          onFanout={fanoutEnabled ? paletteBrief : undefined}
          candidates={quickJumpCandidates}
          actions={paletteActions.map((action) => ({
            ...action,
            onRun: () => {
              paletteBack.current = null;
              action.onRun();
            },
          }))}
          selectedKey={selectedKey}
          mac={info.platform === "darwin"}
          recentPaneKeys={recentPaneKeys}
          onOpenSettingsSection={(section) => {
            paletteBack.current = null;
            openSettings(section);
          }}
          onJump={(hostId, paneId) => {
            paletteBack.current = null;
            select(hostId, paneId);
          }}
          onTogglePin={handleTogglePin}
          onClose={() => closePalette(true)}
        />
      ) : null}
      {/* A machine's new host key, asked about one machine at a time (never over Add or Edit); one dialog per question (keyed by its id). */}
      {hostDialog !== null || askingHost === undefined || askingHost.hostKey === undefined ? null : (
        <HostKeyDialog
          key={askingHost.hostKey.id}
          hostId={askingHost.id}
          name={askingHost.name}
          jump={!askingHost.address.endsWith(`@${askingHost.hostKey.host}:${askingHost.hostKey.port}`)}
          question={askingHost.hostKey}
          onAnswered={receiveHosts}
        />
      )}
    </div>
  );
}
