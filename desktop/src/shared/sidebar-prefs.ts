// Shared sidebar preferences, pane pinning, folder grouping, fuzzy jump scoring,
// and keyboard triage helpers for the desktop renderer. Pure data in, pure data out.

import { listedHosts, nextNeedsYou, rowKey, type DesktopRow, type DesktopSidebar, type SidebarHost } from "./desktop-sidebar";
import { needsPillKind, type NeedsPillKind } from "./needs-pill";
import { firstCardSelection } from "./prompt/card";
import type { PromptMatch, PromptOption } from "./prompt/matcher";
import {
  buildSidebarModel,
  searchFold,
  sidebarInputFromTopology,
  type AgentStatus,
  type SidebarGlyph,
  type SidebarRow,
} from "./sidebar-model";
import { compareWide, type WideInt } from "./wide-int";

export type SidebarGrouping = "host" | "status" | "project";

export const sidebarGroupings: readonly SidebarGrouping[] = ["host", "status", "project"];

export interface SidebarPrefs {
  readonly grouping: SidebarGrouping;
  readonly pinnedPaneKeys: readonly string[];
}

export const defaultSidebarPrefs: SidebarPrefs = {
  grouping: "host",
  pinnedPaneKeys: [],
};

export const sidebarPrefsStorageKey = "adari.sidebar.prefs";

const pinSeparator = "::";

/** Canonical persisted pin key: `hostId::paneId`. */
export function pinKey(hostId: string, paneId: string): string {
  return `${hostId}${pinSeparator}${paneId}`;
}

/** Splits a persisted pin key back into hostId and paneId, or null if malformed. */
export function parsePinKey(key: string): { readonly hostId: string; readonly paneId: string } | null {
  const index = key.indexOf(pinSeparator);
  if (index <= 0 || index + pinSeparator.length >= key.length) return null;
  const hostId = key.slice(0, index);
  const paneId = key.slice(index + pinSeparator.length);
  if (hostId === "" || paneId === "") return null;
  return { hostId, paneId };
}

export function isSidebarGrouping(value: unknown): value is SidebarGrouping {
  return value === "host" || value === "status" || value === "project";
}

/** Lenient decoder for persisted sidebar preferences. */
export function decodeSidebarPrefs(raw: unknown): SidebarPrefs {
  if (typeof raw !== "object" || raw === null || Array.isArray(raw)) return defaultSidebarPrefs;
  const obj = raw as Record<string, unknown>;
  const grouping: SidebarGrouping = isSidebarGrouping(obj["grouping"]) ? obj["grouping"] : "host";
  const seen = new Set<string>();
  const pinnedPaneKeys: string[] = [];
  if (Array.isArray(obj["pinnedPaneKeys"])) {
    for (const item of obj["pinnedPaneKeys"] as unknown[]) {
      if (typeof item !== "string" || parsePinKey(item) === null || seen.has(item)) continue;
      seen.add(item);
      pinnedPaneKeys.push(item);
    }
  }
  return { grouping, pinnedPaneKeys };
}

export function loadSidebarPrefs(storage: Pick<Storage, "getItem"> | null): SidebarPrefs {
  try {
    const raw = storage?.getItem(sidebarPrefsStorageKey);
    if (raw === null || raw === undefined) return defaultSidebarPrefs;
    return decodeSidebarPrefs(JSON.parse(raw));
  } catch {
    return defaultSidebarPrefs;
  }
}

export function saveSidebarPrefs(storage: Pick<Storage, "setItem"> | null, prefs: SidebarPrefs): void {
  try {
    storage?.setItem(sidebarPrefsStorageKey, JSON.stringify(prefs));
  } catch {
    // Ignore storage quota or sandbox errors.
  }
}

export function setSidebarGrouping(prefs: SidebarPrefs, grouping: SidebarGrouping): SidebarPrefs {
  if (prefs.grouping === grouping) return prefs;
  return { ...prefs, grouping };
}

export function isPanePinned(prefs: SidebarPrefs, hostId: string, paneId: string): boolean {
  return prefs.pinnedPaneKeys.includes(pinKey(hostId, paneId));
}

export function togglePinnedPane(prefs: SidebarPrefs, hostId: string, paneId: string): SidebarPrefs {
  const key = pinKey(hostId, paneId);
  const exists = prefs.pinnedPaneKeys.includes(key);
  const pinnedPaneKeys = exists
    ? prefs.pinnedPaneKeys.filter((item) => item !== key)
    : [...prefs.pinnedPaneKeys, key];
  return { ...prefs, pinnedPaneKeys };
}

export function movePinnedPane(prefs: SidebarPrefs, key: string, direction: "up" | "down"): SidebarPrefs {
  const index = prefs.pinnedPaneKeys.indexOf(key);
  if (index < 0) return prefs;
  const target = direction === "up" ? index - 1 : index + 1;
  if (target < 0 || target >= prefs.pinnedPaneKeys.length) return prefs;
  const next = [...prefs.pinnedPaneKeys];
  const current = next[index]!;
  next[index] = next[target]!;
  next[target] = current;
  return { ...prefs, pinnedPaneKeys: next };
}

/** Last non-empty path component of a folder path, or empty string when absent. */
export function folderBasename(cwd: string | undefined): string {
  if (cwd === undefined) return "";
  const trimmed = cwd.trim().replace(/[\\/]+$/, "");
  if (trimmed === "") return "";
  const slash = Math.max(trimmed.lastIndexOf("/"), trimmed.lastIndexOf("\\"));
  return slash < 0 ? trimmed : trimmed.slice(slash + 1);
}

const boundaryChars = new Set([" ", "/", "\\", "-", "_", ".", ":"]);

function isBoundary(text: string, index: number): boolean {
  if (index === 0) return true;
  const prev = text[index - 1];
  return prev !== undefined && boundaryChars.has(prev);
}

/**
 * Deterministic single-token fuzzy matcher.
 * Returns null if `token` is not a subsequence of `text`, else a positive score.
 * Higher scores reward exact matches, prefixes, word boundaries, contiguous runs, and early starts.
 */
export function fuzzyMatchScore(query: string, text: string): number | null {
  const needle = searchFold(query).trim();
  if (needle === "") return 0;
  const haystack = searchFold(text);
  if (haystack === "") return null;

  if (haystack === needle) return 1000;
  if (haystack.startsWith(needle)) return 850 - Math.min(120, haystack.length - needle.length);

  const subIndex = haystack.indexOf(needle);
  if (subIndex >= 0) {
    const boundaryBonus = isBoundary(haystack, subIndex) ? 140 : 0;
    return 560 + boundaryBonus - Math.min(120, subIndex * 2) - Math.min(60, haystack.length - needle.length);
  }

  // Ordered subsequence scan with boundary and consecutive run rewards.
  let qi = 0;
  let score = 160;
  let prevMatch = -2;
  let firstMatch = -1;
  let lastMatch = -1;

  for (let hi = 0; hi < haystack.length && qi < needle.length; hi += 1) {
    if (haystack[hi] !== needle[qi]) continue;
    if (firstMatch < 0) firstMatch = hi;
    lastMatch = hi;
    if (hi === prevMatch + 1) {
      score += 36;
    } else if (isBoundary(haystack, hi)) {
      score += 28;
    } else {
      score += 8;
    }
    if (hi === 0) score += 20;
    prevMatch = hi;
    qi += 1;
  }

  if (qi < needle.length) return null;

  const span = lastMatch - firstMatch + 1;
  const compactnessPenalty = Math.min(100, Math.max(0, span - needle.length) * 3);
  const startPenalty = Math.min(40, Math.max(0, firstMatch));
  return Math.max(1, score - compactnessPenalty - startPenalty);
}

/** Multi-token fuzzy matcher against a list of weighted text fields. */
export function scoreFields(query: string, fields: readonly { readonly text: string; readonly weight: number }[]): number | null {
  const tokens = searchFold(query)
    .trim()
    .split(/\s+/)
    .filter((t) => t !== "");
  if (tokens.length === 0) return 0;

  let total = 0;
  for (const token of tokens) {
    let best: number | null = null;
    for (const field of fields) {
      if (field.text === "") continue;
      const raw = fuzzyMatchScore(token, field.text);
      if (raw === null) continue;
      const weighted = Math.round(raw * field.weight);
      if (best === null || weighted > best) best = weighted;
    }
    if (best === null) return null;
    total += best;
  }
  return total;
}

export interface QuickJumpCandidate {
  readonly hostId: string;
  readonly hostName: string;
  readonly hostState: SidebarHost["state"];
  readonly paneId: string;
  readonly rowKey: string;
  readonly pinKey: string;
  readonly title: string;
  readonly tabLabel: string;
  readonly workspaceId: string;
  readonly workspaceName: string;
  readonly cwd?: string;
  readonly folderBasename: string;
  readonly agentKind: string;
  readonly isAgent: boolean;
  readonly glyph: SidebarGlyph;
  readonly status: AgentStatus;
  readonly inputPending: boolean;
  readonly activity?: string;
  readonly time?: string;
  readonly statusSinceUnixMs?: WideInt;
  readonly pinned: boolean;
  readonly pinIndex: number;
  readonly needsPillKind?: NeedsPillKind;
}

export interface QuickJumpResult {
  readonly candidate: QuickJumpCandidate;
  readonly score: number;
}

export interface BuildQuickJumpOptions {
  readonly nowUnixMs: number;
  readonly seenDone?: Readonly<Record<string, ReadonlySet<string>>>;
  readonly drawerShells?: Readonly<Record<string, ReadonlySet<string>>>;
  readonly needsPills?: ReadonlyMap<string, NeedsPillKind>;
  readonly pinnedPaneKeys?: readonly string[];
}

export type QuickJumpRankBucket = 0 | 1 | 2 | 3 | 4;

/**
 * Default ranking bucket for empty queries (after pinned items):
 * 0 = Needs You (blocked / inputPending / glyph needsYou)
 * 1 = Working
 * 2 = Recently Active Done (doneUnseen or status done)
 * 3 = Idle / Unknown agents
 * 4 = Plain shells
 */
export function quickJumpBucket(candidate: Pick<QuickJumpCandidate, "glyph" | "status" | "inputPending" | "isAgent">): QuickJumpRankBucket {
  if (candidate.glyph === "needsYou" || candidate.status === "blocked" || candidate.inputPending) return 0;
  if (candidate.glyph === "working" || candidate.status === "working") return 1;
  if (candidate.glyph === "doneUnseen" || candidate.status === "done") return 2;
  if (candidate.isAgent) return 3;
  return 4;
}

/** Builds all quick-jump pane candidates across all listed hosts. */
export function buildQuickJumpCandidates(hosts: readonly SidebarHost[], options: BuildQuickJumpOptions): QuickJumpCandidate[] {
  const pinOrder = new Map<string, number>();
  (options.pinnedPaneKeys ?? []).forEach((key, index) => {
    if (!pinOrder.has(key)) pinOrder.set(key, index);
  });

  const out: QuickJumpCandidate[] = [];
  for (const host of listedHosts(hosts)) {
    if (host.topology === null) continue;
    const held = options.drawerShells?.[host.id];
    const baseInput = sidebarInputFromTopology(host.topology, {
      macID: host.id,
      nowUnixMs: options.nowUnixMs,
      seenDonePaneIDs: options.seenDone?.[host.id],
      updateReadyPaneIDs: host.updateReady === undefined ? undefined : new Set(host.updateReady),
    });
    const filteredInput =
      held === undefined || held.size === 0
        ? baseInput
        : { ...baseInput, panes: baseInput.panes.filter((pane) => !held.has(pane.paneID)) };
    const model = buildSidebarModel(filteredInput);

    const tabsById = new Map<string, string>();
    for (const tab of host.topology.tabs) {
      if (!tabsById.has(tab.tabID)) tabsById.set(tab.tabID, tab.label);
    }
    const inputPendingByPane = new Set<string>();
    for (const agent of host.topology.agents) {
      if (agent.inputPending === true) inputPendingByPane.add(agent.paneID);
    }

    const seenPanes = new Set<string>();
    const appendRow = (row: SidebarRow): void => {
      if (seenPanes.has(row.paneID)) return;
      seenPanes.add(row.paneID);
      const rk = rowKey(host.id, row.paneID);
      const pk = pinKey(host.id, row.paneID);
      const pinIdx = pinOrder.get(pk) ?? -1;
      out.push({
        hostId: host.id,
        hostName: host.name,
        hostState: host.state,
        paneId: row.paneID,
        rowKey: rk,
        pinKey: pk,
        title: row.name,
        tabLabel: tabsById.get(row.tabID) ?? "",
        workspaceId: row.workspaceID,
        workspaceName: row.workspaceLabel,
        cwd: row.cwd,
        folderBasename: folderBasename(row.cwd),
        agentKind: row.kind,
        isAgent: row.isAgent,
        glyph: row.glyph,
        status: row.status,
        inputPending: inputPendingByPane.has(row.paneID),
        activity: row.activity,
        time: row.time,
        statusSinceUnixMs: row.statusSinceUnixMs,
        pinned: pinIdx >= 0,
        pinIndex: pinIdx,
        needsPillKind: options.needsPills?.get(rk),
      });
    };

    for (const section of model.projects) {
      for (const row of section.rows) appendRow(row);
    }
    // Include rows hidden behind collapsed workspaces or "Show N more" so Cmd+K sees every pane.
    for (const pane of filteredInput.panes) {
      if (seenPanes.has(pane.paneID)) continue;
      const wsLabel = filteredInput.workspaces.find((w) => w.id === pane.workspaceID)?.label ?? pane.workspaceID;
      const tab = filteredInput.tabs.find((t) => t.id === pane.tabID);
      const fallbackModel = buildSidebarModel({
        ...filteredInput,
        workspaces: [{ id: pane.workspaceID, label: wsLabel, number: 0 }],
        tabs: tab === undefined ? [] : [tab],
        panes: [pane],
      });
      const fallbackRow = fallbackModel.projects[0]?.rows[0];
      if (fallbackRow !== undefined) appendRow(fallbackRow);
    }
  }
  return out;
}

function compareRecency(a: WideInt | undefined, b: WideInt | undefined): number {
  if (a !== undefined && b !== undefined && a !== b) return compareWide(b, a);
  if (a !== undefined && b === undefined) return -1;
  if (a === undefined && b !== undefined) return 1;
  return 0;
}

function compareEmptyRanking(a: QuickJumpCandidate, b: QuickJumpCandidate): number {
  if (a.pinned !== b.pinned) return a.pinned ? -1 : 1;
  if (a.pinned && b.pinned && a.pinIndex !== b.pinIndex) return a.pinIndex - b.pinIndex;

  const bucketDiff = quickJumpBucket(a) - quickJumpBucket(b);
  if (bucketDiff !== 0) return bucketDiff;

  const recency = compareRecency(a.statusSinceUnixMs, b.statusSinceUnixMs);
  if (recency !== 0) return recency;

  const hostCmp = a.hostName.localeCompare(b.hostName);
  if (hostCmp !== 0) return hostCmp;
  const titleCmp = a.title.localeCompare(b.title);
  if (titleCmp !== 0) return titleCmp;
  return a.paneId.localeCompare(b.paneId);
}

/** Scores one candidate against a non-empty query across title, tab, workspace, host, folder, kind, and activity. */
export function scoreQuickJumpCandidate(query: string, candidate: QuickJumpCandidate): number | null {
  const trimmed = query.trim();
  if (trimmed === "") return 0;

  const base = scoreFields(trimmed, [
    { text: candidate.title, weight: 1.35 },
    { text: candidate.workspaceName, weight: 1.15 },
    { text: candidate.tabLabel, weight: 1.1 },
    { text: candidate.folderBasename, weight: 1.05 },
    { text: candidate.hostName, weight: 1.0 },
    { text: candidate.agentKind, weight: 0.95 },
    { text: candidate.activity ?? "", weight: 0.7 },
  ]);
  if (base === null) return null;

  let bonus = 0;
  if (candidate.pinned) bonus += 40;
  const bucket = quickJumpBucket(candidate);
  if (bucket === 0) bonus += 30;
  else if (bucket === 1) bonus += 15;
  else if (bucket === 2) bonus += 5;
  return base + bonus;
}

/**
 * Ranks all candidates for `query`.
 * Empty query: Pinned -> Needs You -> Working -> Recently Active Done -> Rest.
 * Non-empty query: fuzzy score descending, with status/pin/recency tie-breakers.
 */
export function rankQuickJumpCandidates(candidates: readonly QuickJumpCandidate[], query: string): QuickJumpResult[] {
  const trimmed = query.trim();
  if (trimmed === "") {
    return [...candidates].sort(compareEmptyRanking).map((candidate) => ({ candidate, score: 0 }));
  }

  const scored: QuickJumpResult[] = [];
  for (const candidate of candidates) {
    const score = scoreQuickJumpCandidate(trimmed, candidate);
    if (score !== null) scored.push({ candidate, score });
  }
  scored.sort((a, b) => {
    if (a.score !== b.score) return b.score - a.score;
    return compareEmptyRanking(a.candidate, b.candidate);
  });
  return scored;
}

/** Resolves ordered pinned DesktopRows currently present across the sidebar's hosts. */
export function resolvePinnedDesktopRows(sidebar: DesktopSidebar, pinnedPaneKeys: readonly string[]): DesktopRow[] {
  if (pinnedPaneKeys.length === 0) return [];
  const byPinKey = new Map<string, DesktopRow>();
  for (const section of sidebar.hosts) {
    if (section.model === null) continue;
    for (const project of section.model.projects) {
      for (const row of project.rows) {
        const pk = pinKey(section.host.id, row.paneID);
        if (!byPinKey.has(pk)) {
          byPinKey.set(pk, {
            key: rowKey(section.host.id, row.paneID),
            hostId: section.host.id,
            hostName: section.host.name,
            row,
          });
        }
      }
    }
    // Also check priorityRows in case a pinned pane is inside a folded workspace.
    for (const row of section.model.priorityRows) {
      const pk = pinKey(section.host.id, row.paneID);
      if (!byPinKey.has(pk)) {
        byPinKey.set(pk, {
          key: rowKey(section.host.id, row.paneID),
          hostId: section.host.id,
          hostName: section.host.name,
          row,
        });
      }
    }
  }
  const out: DesktopRow[] = [];
  for (const key of pinnedPaneKeys) {
    const found = byPinKey.get(key);
    if (found !== undefined) out.push(found);
  }
  return out;
}

export interface SidebarProjectGroup {
  readonly key: string;
  readonly label: string;
  readonly needsYouCount: number;
  readonly rows: readonly DesktopRow[];
}

/**
 * Groups all visible sidebar rows across hosts by folder basename (falling back to workspace label).
 * Used when sidebar grouping is set to `"project"`.
 */
export function groupDesktopSidebarByProject(sidebar: DesktopSidebar): SidebarProjectGroup[] {
  const groups = new Map<string, { label: string; rows: DesktopRow[]; needsYouCount: number; seen: Set<string> }>();
  for (const section of sidebar.hosts) {
    if (section.model === null) continue;
    for (const project of section.model.projects) {
      for (const row of project.rows) {
        const entryKey = rowKey(section.host.id, row.paneID);
        const base = folderBasename(row.cwd);
        const label = base !== "" ? base : row.workspaceLabel;
        const groupKey = searchFold(label) || label;
        let bucket = groups.get(groupKey);
        if (bucket === undefined) {
          bucket = { label, rows: [], needsYouCount: 0, seen: new Set() };
          groups.set(groupKey, bucket);
        }
        if (bucket.seen.has(entryKey)) continue;
        bucket.seen.add(entryKey);
        bucket.rows.push({
          key: entryKey,
          hostId: section.host.id,
          hostName: section.host.name,
          row,
        });
        if (row.glyph === "needsYou") bucket.needsYouCount += 1;
      }
    }
  }
  return [...groups.entries()]
    .map(([key, value]): SidebarProjectGroup => ({
      key,
      label: value.label,
      needsYouCount: value.needsYouCount,
      rows: value.rows,
    }))
    .sort((a, b) => {
      if ((a.needsYouCount > 0) !== (b.needsYouCount > 0)) return a.needsYouCount > 0 ? -1 : 1;
      return a.label.localeCompare(b.label);
    });
}

// --- Keyboard-first multi-agent triage helpers (Cmd+Shift+Enter) ---

const unsafeTriageKinds: ReadonlySet<PromptMatch["kind"]> = new Set([
  "agySurvey",
  "agyTrust",
  "claudeBackgroundWork",
  "claudeAsk",
  "claudeSwitchModel",
  "codexQuestion",
  "codexUpdate",
]);

/**
 * Returns the safe 1-click primary approve option for a Needs-You prompt, or null when
 * the prompt is a question, survey, trust boundary, destructive exit, session-wide grant,
 * or terminal-only choice.
 */
export function safePrimaryApproval(match: PromptMatch | null, selectedIndex?: number | null): PromptOption | null {
  if (match === null) return null;
  if (unsafeTriageKinds.has(match.kind)) return null;
  if (needsPillKind(match) !== "approval") return null;

  const fallbackIndex = firstCardSelection(match);
  const index = selectedIndex !== undefined && selectedIndex !== null && selectedIndex >= 0 ? Math.min(selectedIndex, match.options.length - 1) : fallbackIndex;
  if (index < 0 || index >= match.options.length) return null;

  const option = match.options[index];
  if (option === undefined) return null;
  if (option.inTerminal === true || option.opensComposer === true || option.isSessionWide === true) return null;
  return option;
}

/**
 * Picks the next waiting (`needs_you`) agent across ALL connected hosts, reusing `nextNeedsYou`.
 */
export function nextConnectedNeedsYou(
  sidebar: DesktopSidebar,
  hosts: readonly SidebarHost[],
  currentKey: string | null,
): DesktopRow | null {
  const connectedIds = new Set(hosts.filter((host) => host.state === "connected").map((host) => host.id));
  const connectedNeeds = sidebar.needsYou.filter((entry) => connectedIds.has(entry.hostId));
  if (connectedNeeds.length === 0) return null;
  return nextNeedsYou({ ...sidebar, needsYou: connectedNeeds }, currentKey);
}
