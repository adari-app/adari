// Mac inbox triage parity with iPhone (App/CompanionInboxState.swift):
// Snooze (15m, 1h, until next agent reply), Settle (dismisses done/idle unread
// highlight until new activity), Mark Unread, and a 5-second grouped Cmd+Z
// Undo window scoped strictly to affected pane entries. Pure data in, pure data out.

import type { AgentStatus } from "./sidebar-model";

export const inboxTriageStorageKey = "adari.inbox.triage";

export const triageUndoWindowMs = 5_000;

export type SnoozePreset = "15m" | "1h" | "untilReply";

export type SnoozeEntry =
  | { readonly kind: "until"; readonly untilMs: number }
  | {
      readonly kind: "untilReply";
      readonly baselineMarker: string;
      readonly baselineCompletionSeq?: number;
      readonly sawWorking?: boolean;
      readonly snoozedAtMs: number;
    };

export interface SettledEntry {
  readonly baselineMarker: string;
  readonly settledAtMs: number;
}

export interface ObservedPaneActivity {
  /** Monotonic counter incremented when `working` or `blocked` is observed. */
  readonly workSeq: number;
  /** Monotonic counter incremented on turn completion (`working -> idle/done`, higher `completionSeq`, or new `done` marker). */
  readonly completionObsSeq: number;
  /** Highest observed `completionSeq` on this pane, when present. */
  readonly maxCompletionSeq?: number;
  /** Latest observed agent status on this pane. */
  readonly lastStatus?: AgentStatus;
  /** Latest observed activity marker on this pane. */
  readonly lastMarker?: string;
  /** Timestamp (ms) of the latest work or completion transition. */
  readonly lastObservedAtMs?: number;
}

export interface InboxTriageState {
  readonly snoozed: Readonly<Record<string, SnoozeEntry>>;
  readonly settled: Readonly<Record<string, SettledEntry>>;
  readonly markedUnread: Readonly<Record<string, true>>;
  /** In-memory per-pane activity watermark updated by `reconcileInboxTriage` (never persisted). */
  readonly observedActivity?: Readonly<Record<string, ObservedPaneActivity>>;
}

export const emptyInboxTriageState: InboxTriageState = {
  snoozed: {},
  settled: {},
  markedUnread: {},
};

/** Canonical triage key matching desktop-sidebar rowKey (`hostId/paneId`). */
export function triageKey(hostId: string, paneId: string): string {
  return `${hostId}/${paneId}`;
}

export const snoozePresetDurationsMs: Readonly<Record<Exclude<SnoozePreset, "untilReply">, number>> = {
  "15m": 15 * 60_000,
  "1h": 60 * 60_000,
};

export function snoozePresetLabel(preset: SnoozePreset): string {
  switch (preset) {
    case "15m":
      return "Snooze 15m";
    case "1h":
      return "Snooze 1h";
    case "untilReply":
      return "Snooze until reply";
  }
}

export function activityMarkerOf(status: AgentStatus, statusSinceUnixMs?: number | bigint | null): string {
  const since = statusSinceUnixMs === undefined || statusSinceUnixMs === null ? "" : String(statusSinceUnixMs);
  return `${status}|${since}`;
}

/** Extracts a monotonic turn-completion counter from a decoded AgentInfo or pane record when available. */
export function agentCompletionSeq(
  agent:
    | {
        readonly completionSeq?: number | bigint;
        readonly lastCompletedTurn?: {
          readonly turn?: number | bigint;
          readonly completedUnixMs?: number | bigint;
        };
        readonly doneAt?: number | bigint;
      }
    | null
    | undefined,
): number | undefined {
  if (agent === null || agent === undefined) return undefined;
  if (agent.completionSeq !== undefined) {
    const n = Number(agent.completionSeq);
    if (Number.isFinite(n)) return n;
  }
  if (agent.lastCompletedTurn !== undefined) {
    const { turn, completedUnixMs } = agent.lastCompletedTurn;
    if (turn !== undefined) {
      const n = Number(turn);
      if (Number.isFinite(n)) return n;
    }
    if (completedUnixMs !== undefined) {
      const n = Number(completedUnixMs);
      if (Number.isFinite(n)) return n;
    }
  }
  if (agent.doneAt !== undefined) {
    const n = Number(agent.doneAt);
    if (Number.isFinite(n)) return n;
  }
  return undefined;
}

export function snoozeEntryFor(
  preset: SnoozePreset,
  nowMs: number,
  baselineMarker = "",
  baselineCompletionSeq?: number,
): SnoozeEntry {
  if (preset === "untilReply") {
    return {
      kind: "untilReply",
      baselineMarker,
      ...(baselineCompletionSeq === undefined ? {} : { baselineCompletionSeq }),
      ...(baselineMarker.startsWith("working|") ? { sawWorking: true } : {}),
      snoozedAtMs: nowMs,
    };
  }
  return { kind: "until", untilMs: nowMs + snoozePresetDurationsMs[preset] };
}

function withPreservedActivity(
  base: InboxTriageState,
  next: {
    readonly snoozed: Readonly<Record<string, SnoozeEntry>>;
    readonly settled: Readonly<Record<string, SettledEntry>>;
    readonly markedUnread: Readonly<Record<string, true>>;
  },
): InboxTriageState {
  return base.observedActivity === undefined ? next : { ...next, observedActivity: base.observedActivity };
}

export function snoozePane(
  state: InboxTriageState,
  key: string,
  preset: SnoozePreset,
  nowMs: number,
  baselineMarker = "",
  baselineCompletionSeq?: number,
): InboxTriageState {
  const entry = snoozeEntryFor(preset, nowMs, baselineMarker, baselineCompletionSeq);
  const nextSettled = { ...state.settled };
  delete nextSettled[key];
  const nextUnread = { ...state.markedUnread };
  delete nextUnread[key];
  return withPreservedActivity(state, {
    snoozed: { ...state.snoozed, [key]: entry },
    settled: nextSettled,
    markedUnread: nextUnread,
  });
}

export function wakePane(state: InboxTriageState, key: string): InboxTriageState {
  if (!(key in state.snoozed)) return state;
  const nextSnoozed = { ...state.snoozed };
  delete nextSnoozed[key];
  return { ...state, snoozed: nextSnoozed };
}

export function settlePane(
  state: InboxTriageState,
  key: string,
  nowMs: number,
  baselineMarker = "",
): InboxTriageState {
  const nextSnoozed = { ...state.snoozed };
  delete nextSnoozed[key];
  const nextUnread = { ...state.markedUnread };
  delete nextUnread[key];
  return withPreservedActivity(state, {
    snoozed: nextSnoozed,
    settled: { ...state.settled, [key]: { baselineMarker, settledAtMs: nowMs } },
    markedUnread: nextUnread,
  });
}

export function unsettlePane(state: InboxTriageState, key: string): InboxTriageState {
  if (!(key in state.settled)) return state;
  const nextSettled = { ...state.settled };
  delete nextSettled[key];
  return { ...state, settled: nextSettled };
}

export function markUnreadPane(state: InboxTriageState, key: string): InboxTriageState {
  const nextSnoozed = { ...state.snoozed };
  delete nextSnoozed[key];
  const nextSettled = { ...state.settled };
  delete nextSettled[key];
  return withPreservedActivity(state, {
    snoozed: nextSnoozed,
    settled: nextSettled,
    markedUnread: { ...state.markedUnread, [key]: true },
  });
}

export function clearMarkedUnread(state: InboxTriageState, key: string): InboxTriageState {
  if (!(key in state.markedUnread)) return state;
  const nextUnread = { ...state.markedUnread };
  delete nextUnread[key];
  return { ...state, markedUnread: nextUnread };
}

/**
 * Whether `key` is actively snoozed right now.
 * Matching iPhone rules: an agent that needs you (`blocked`) is never hidden.
 * A timed snooze ends once `nowMs >= untilMs`.
 * An `untilReply` snooze ends once a higher `completionSeq` lands, once the agent
 * transitions through `working` and finishes back to `done` or `idle`, or once a
 * new `done` activity marker arrives.
 */
export function isPaneSnoozed(
  state: InboxTriageState,
  key: string,
  status: AgentStatus,
  nowMs: number,
  activityMarker?: string,
  completionSeq?: number,
): boolean {
  const entry = state.snoozed[key];
  if (entry === undefined) return false;
  if (status === "blocked") return false;
  if (entry.kind === "until") {
    return nowMs < entry.untilMs;
  }
  if (
    completionSeq !== undefined &&
    entry.baselineCompletionSeq !== undefined &&
    completionSeq > entry.baselineCompletionSeq
  ) {
    return false;
  }
  if (status === "working") {
    return true;
  }
  if (entry.sawWorking === true && (status === "done" || status === "idle")) {
    return false;
  }
  if (activityMarker !== undefined && entry.baselineMarker !== "" && activityMarker !== entry.baselineMarker) {
    if (status === "done") return false;
    if (status === "idle" && entry.baselineMarker.startsWith("working|")) return false;
  }
  return true;
}

/**
 * Whether `key` is settled right now.
 * Working again, needing you, or new activity brings it back.
 */
export function isPaneSettled(
  state: InboxTriageState,
  key: string,
  status: AgentStatus,
  activityMarker?: string,
): boolean {
  const entry = state.settled[key];
  if (entry === undefined) return false;
  if (status === "blocked" || status === "working") return false;
  if (activityMarker !== undefined && entry.baselineMarker !== "" && activityMarker !== entry.baselineMarker) {
    return false;
  }
  return true;
}

export function isPaneMarkedUnread(state: InboxTriageState, key: string): boolean {
  return state.markedUnread[key] === true;
}

export interface ReconcilePaneSnapshot {
  readonly hostId: string;
  readonly paneId: string;
  readonly status: AgentStatus;
  readonly statusSinceUnixMs?: number | bigint | null;
  readonly completionSeq?: number;
}

/**
 * Drops expired timed snoozes, tracks working transitions and wakes `untilReply` snoozes
 * on completed turns, clears settled entries on new activity, and removes entries for panes
 * gone from hosts that provided a live snapshot (`snapshotHostIds`).
 */
export function reconcileInboxTriage(
  state: InboxTriageState,
  panes: readonly ReconcilePaneSnapshot[],
  snapshotHostIds: ReadonlySet<string>,
  nowMs: number,
): InboxTriageState {
  const byKey = new Map<string, ReconcilePaneSnapshot>();
  for (const pane of panes) {
    byKey.set(triageKey(pane.hostId, pane.paneId), pane);
  }

  let changed = false;
  const nextSnoozed: Record<string, SnoozeEntry> = {};
  for (const [key, entry] of Object.entries(state.snoozed)) {
    const hostId = hostIdOfKey(key);
    const pane = byKey.get(key);
    if (pane === undefined) {
      if (hostId !== null && snapshotHostIds.has(hostId)) {
        changed = true;
        continue;
      }
      if (entry.kind === "until" && nowMs >= entry.untilMs) {
        changed = true;
        continue;
      }
      nextSnoozed[key] = entry;
      continue;
    }
    const marker = activityMarkerOf(pane.status, pane.statusSinceUnixMs);
    if (!isPaneSnoozed(state, key, pane.status, nowMs, marker, pane.completionSeq)) {
      changed = true;
      continue;
    }
    // Record observed working transition on untilReply so returning to idle or done wakes reliably.
    if (entry.kind === "untilReply" && pane.status === "working" && entry.sawWorking !== true) {
      nextSnoozed[key] = { ...entry, sawWorking: true };
      changed = true;
      continue;
    }
    nextSnoozed[key] = entry;
  }

  const nextSettled: Record<string, SettledEntry> = {};
  for (const [key, entry] of Object.entries(state.settled)) {
    const hostId = hostIdOfKey(key);
    const pane = byKey.get(key);
    if (pane === undefined) {
      if (hostId !== null && snapshotHostIds.has(hostId)) {
        changed = true;
        continue;
      }
      nextSettled[key] = entry;
      continue;
    }
    const marker = activityMarkerOf(pane.status, pane.statusSinceUnixMs);
    if (!isPaneSettled(state, key, pane.status, marker)) {
      changed = true;
      continue;
    }
    nextSettled[key] = entry;
  }

  const nextUnread: Record<string, true> = {};
  for (const key of Object.keys(state.markedUnread)) {
    const hostId = hostIdOfKey(key);
    const pane = byKey.get(key);
    if (pane === undefined && hostId !== null && snapshotHostIds.has(hostId)) {
      changed = true;
      continue;
    }
    nextUnread[key] = true;
  }

  const prevActivity = state.observedActivity ?? {};
  const nextActivity: Record<string, ObservedPaneActivity> = {};
  for (const [key, obs] of Object.entries(prevActivity)) {
    const hostId = hostIdOfKey(key);
    if (!byKey.has(key) && hostId !== null && snapshotHostIds.has(hostId)) {
      changed = true;
      continue;
    }
    nextActivity[key] = obs;
  }
  for (const [key, pane] of byKey) {
    const marker = activityMarkerOf(pane.status, pane.statusSinceUnixMs);
    const prev = prevActivity[key];
    let workSeq = prev?.workSeq ?? 0;
    let completionObsSeq = prev?.completionObsSeq ?? 0;
    let maxCompletionSeq = prev?.maxCompletionSeq;
    let lastObservedAtMs = prev?.lastObservedAtMs;

    if (pane.status === "working" || pane.status === "blocked") {
      if (prev === undefined || prev.lastStatus !== pane.status || prev.lastMarker !== marker) {
        workSeq += 1;
        lastObservedAtMs = nowMs;
      }
    }
    if (prev?.lastStatus === "working" && (pane.status === "idle" || pane.status === "done")) {
      completionObsSeq += 1;
      lastObservedAtMs = nowMs;
    }
    if (pane.completionSeq !== undefined) {
      if (maxCompletionSeq !== undefined && pane.completionSeq > maxCompletionSeq) {
        completionObsSeq += 1;
        lastObservedAtMs = nowMs;
      }
      maxCompletionSeq = maxCompletionSeq === undefined ? pane.completionSeq : Math.max(maxCompletionSeq, pane.completionSeq);
    }
    if (pane.status === "done" && prev?.lastMarker !== undefined && prev.lastMarker !== marker) {
      completionObsSeq += 1;
      lastObservedAtMs = nowMs;
    }

    const updated: ObservedPaneActivity = {
      workSeq,
      completionObsSeq,
      ...(maxCompletionSeq === undefined ? {} : { maxCompletionSeq }),
      lastStatus: pane.status,
      lastMarker: marker,
      ...(lastObservedAtMs === undefined ? {} : { lastObservedAtMs }),
    };
    if (
      prev === undefined ||
      prev.workSeq !== updated.workSeq ||
      prev.completionObsSeq !== updated.completionObsSeq ||
      prev.maxCompletionSeq !== updated.maxCompletionSeq ||
      prev.lastStatus !== updated.lastStatus ||
      prev.lastMarker !== updated.lastMarker ||
      prev.lastObservedAtMs !== updated.lastObservedAtMs
    ) {
      changed = true;
    }
    nextActivity[key] = updated;
  }

  if (!changed) return state;
  return {
    snoozed: nextSnoozed,
    settled: nextSettled,
    markedUnread: nextUnread,
    ...(Object.keys(nextActivity).length === 0 ? {} : { observedActivity: nextActivity }),
  };
}

/** Drops timed snoozes whose deadline has passed at `nowMs`. */
export function expireTimedSnoozes(state: InboxTriageState, nowMs: number): InboxTriageState {
  let changed = false;
  const nextSnoozed: Record<string, SnoozeEntry> = {};
  for (const [key, entry] of Object.entries(state.snoozed)) {
    if (entry.kind === "until" && nowMs >= entry.untilMs) {
      changed = true;
      continue;
    }
    nextSnoozed[key] = entry;
  }
  return changed ? { ...state, snoozed: nextSnoozed } : state;
}

/** Earliest upcoming timed snooze deadline in Unix ms, or null if none. */
export function nextSnoozeExpiryMs(state: InboxTriageState): number | null {
  let min: number | null = null;
  for (const entry of Object.values(state.snoozed)) {
    if (entry.kind !== "until") continue;
    if (min === null || entry.untilMs < min) min = entry.untilMs;
  }
  return min;
}

/** Human-readable remaining snooze badge text, e.g. "14m", "1h", "Reply". */
export function formatSnoozeBadge(entry: SnoozeEntry, nowMs: number): string {
  if (entry.kind === "untilReply") return "Reply";
  const remainingMs = Math.max(0, entry.untilMs - nowMs);
  const minutes = Math.ceil(remainingMs / 60_000);
  if (minutes >= 60) {
    const hours = Math.ceil(minutes / 60);
    return `${hours}h`;
  }
  return `${Math.max(1, minutes)}m`;
}

// --- 5-second grouped Cmd+Z Undo (field-scoped, activity-aware) ---

export type TriageUndoAction = "snooze" | "unsnooze" | "settle" | "unsettle" | "unread" | "read";

export interface PaneTriageSnapshot {
  readonly snoozed?: SnoozeEntry;
  readonly settled?: SettledEntry;
  readonly markedUnread?: true;
}

export interface TriageMutatedFields {
  readonly snoozed: boolean;
  readonly settled: boolean;
  readonly markedUnread: boolean;
}

export interface PaneUndoEntry {
  readonly action: TriageUndoAction;
  readonly recordedAtMs: number;
  readonly before: PaneTriageSnapshot;
  readonly after?: PaneTriageSnapshot;
  readonly mutated: TriageMutatedFields;
  readonly baselineActivity?: ObservedPaneActivity;
}

export interface TriageUndoGroup {
  readonly id: number;
  readonly action: TriageUndoAction;
  readonly keys: readonly string[];
  readonly lastName: string;
  /** Prior per-key triage state captured ONLY for panes modified by this undo group. */
  readonly previousEntries: Readonly<Record<string, PaneTriageSnapshot>>;
  /** Field-scoped undo records including mutated fields and baseline activity watermarks. */
  readonly entries: Readonly<Record<string, PaneUndoEntry>>;
  readonly createdAtMs: number;
  readonly expiresAtMs: number;
}

let nextUndoId = 1;

function snapshotPaneEntry(state: InboxTriageState, key: string): PaneTriageSnapshot {
  const snoozed = state.snoozed[key];
  const settled = state.settled[key];
  const markedUnread = state.markedUnread[key];
  return {
    ...(snoozed === undefined ? {} : { snoozed }),
    ...(settled === undefined ? {} : { settled }),
    ...(markedUnread === undefined ? {} : { markedUnread }),
  };
}

function sameSnoozeEntry(a: SnoozeEntry | undefined, b: SnoozeEntry | undefined): boolean {
  if (a === b) return true;
  if (a === undefined || b === undefined || a.kind !== b.kind) return false;
  if (a.kind === "until" && b.kind === "until") return a.untilMs === b.untilMs;
  if (a.kind === "untilReply" && b.kind === "untilReply") {
    return (
      a.snoozedAtMs === b.snoozedAtMs &&
      a.baselineMarker === b.baselineMarker &&
      a.baselineCompletionSeq === b.baselineCompletionSeq
    );
  }
  return false;
}

function sameSettledEntry(a: SettledEntry | undefined, b: SettledEntry | undefined): boolean {
  if (a === b) return true;
  if (a === undefined || b === undefined) return false;
  return a.settledAtMs === b.settledAtMs && a.baselineMarker === b.baselineMarker;
}

function mutatedFieldsFor(
  action: TriageUndoAction,
  before: PaneTriageSnapshot,
  after?: PaneTriageSnapshot,
): TriageMutatedFields {
  if (after !== undefined) {
    return {
      snoozed: !sameSnoozeEntry(before.snoozed, after.snoozed),
      settled: !sameSettledEntry(before.settled, after.settled),
      markedUnread: before.markedUnread !== after.markedUnread,
    };
  }
  switch (action) {
    case "snooze":
      return {
        snoozed: true,
        settled: before.settled !== undefined,
        markedUnread: before.markedUnread === true,
      };
    case "unsnooze":
      return {
        snoozed: before.snoozed !== undefined,
        settled: false,
        markedUnread: false,
      };
    case "settle":
      return {
        snoozed: before.snoozed !== undefined,
        settled: true,
        markedUnread: before.markedUnread === true,
      };
    case "unsettle":
      return {
        snoozed: false,
        settled: before.settled !== undefined,
        markedUnread: false,
      };
    case "unread":
      return {
        snoozed: before.snoozed !== undefined,
        settled: before.settled !== undefined,
        markedUnread: true,
      };
    case "read":
      return {
        snoozed: false,
        settled: false,
        markedUnread: before.markedUnread === true,
      };
  }
}

function createPaneUndoEntry(
  action: TriageUndoAction,
  key: string,
  previousState: InboxTriageState,
  nowMs: number,
  afterState?: InboxTriageState,
): PaneUndoEntry {
  const before = snapshotPaneEntry(previousState, key);
  const after = afterState === undefined ? undefined : snapshotPaneEntry(afterState, key);
  const baselineActivity = previousState.observedActivity?.[key];
  return {
    action,
    recordedAtMs: nowMs,
    before,
    ...(after === undefined ? {} : { after }),
    mutated: mutatedFieldsFor(action, before, after),
    ...(baselineActivity === undefined ? {} : { baselineActivity }),
  };
}

/**
 * Records a triage action for 5-second grouped Cmd+Z undo.
 * Consecutive actions of the same kind within the 5 s window group together while
 * recording ONLY the affected pane keys' mutated fields and baseline activity watermarks,
 * so undoing never clobbers intervening edits or work/completion activity.
 */
export function recordTriageUndo(
  current: TriageUndoGroup | null,
  action: TriageUndoAction,
  key: string,
  paneName: string,
  previousState: InboxTriageState,
  nowMs: number,
  windowMs: number = triageUndoWindowMs,
  afterState?: InboxTriageState,
): TriageUndoGroup {
  if (current !== null && current.action === action && nowMs <= current.expiresAtMs) {
    const keys = current.keys.includes(key) ? current.keys : [...current.keys, key];
    const previousEntries =
      key in current.previousEntries
        ? current.previousEntries
        : { ...current.previousEntries, [key]: snapshotPaneEntry(previousState, key) };
    const entries =
      key in current.entries
        ? current.entries
        : { ...current.entries, [key]: createPaneUndoEntry(action, key, previousState, nowMs, afterState) };
    return {
      ...current,
      keys,
      lastName: paneName,
      previousEntries,
      entries,
      expiresAtMs: nowMs + windowMs,
    };
  }
  const id = nextUndoId;
  nextUndoId += 1;
  const before = snapshotPaneEntry(previousState, key);
  const entry = createPaneUndoEntry(action, key, previousState, nowMs, afterState);
  return {
    id,
    action,
    keys: [key],
    lastName: paneName,
    previousEntries: { [key]: before },
    entries: { [key]: entry },
    createdAtMs: nowMs,
    expiresAtMs: nowMs + windowMs,
  };
}

export function triageUndoLabel(group: TriageUndoGroup): string {
  const verb =
    group.action === "snooze"
      ? "Snoozed"
      : group.action === "unsnooze"
        ? "Woke"
        : group.action === "settle"
          ? "Settled"
          : group.action === "unsettle"
            ? "Restored"
            : group.action === "unread"
              ? "Marked unread"
              : "Marked read";
  if (group.keys.length === 1) return `${verb} ${group.lastName}`;
  return `${verb} ${group.keys.length} panes`;
}

function hasInterveningPaneActivity(
  entry: PaneUndoEntry,
  currentState: InboxTriageState,
  key: string,
  livePane?: ReconcilePaneSnapshot,
): boolean {
  const currentObs = currentState.observedActivity?.[key];
  const baseObs = entry.baselineActivity;
  const baseWorkSeq = baseObs?.workSeq ?? 0;
  const baseCompSeq = baseObs?.completionObsSeq ?? 0;
  const baseMaxSeq =
    entry.before.snoozed?.kind === "untilReply" && entry.before.snoozed.baselineCompletionSeq !== undefined
      ? entry.before.snoozed.baselineCompletionSeq
      : baseObs?.maxCompletionSeq;

  if (currentObs !== undefined) {
    if (currentObs.workSeq > baseWorkSeq) return true;
    if (currentObs.completionObsSeq > baseCompSeq) return true;
    if (
      currentObs.maxCompletionSeq !== undefined &&
      baseMaxSeq !== undefined &&
      currentObs.maxCompletionSeq > baseMaxSeq
    ) {
      return true;
    }
    if (
      currentObs.lastObservedAtMs !== undefined &&
      currentObs.lastObservedAtMs >= entry.recordedAtMs &&
      currentObs.lastObservedAtMs !== baseObs?.lastObservedAtMs
    ) {
      return true;
    }
  }
  if (livePane !== undefined) {
    if (livePane.status === "working" || livePane.status === "blocked") return true;
    if (
      livePane.completionSeq !== undefined &&
      baseMaxSeq !== undefined &&
      livePane.completionSeq > baseMaxSeq
    ) {
      return true;
    }
    const liveMarker = activityMarkerOf(livePane.status, livePane.statusSinceUnixMs);
    if (
      entry.before.snoozed?.kind === "untilReply" &&
      entry.before.snoozed.baselineMarker !== "" &&
      liveMarker !== entry.before.snoozed.baselineMarker &&
      livePane.status === "done"
    ) {
      return true;
    }
  }
  return false;
}

/**
 * Applies a field-scoped, activity-aware undo onto `currentState` if `group` is still within its 5 s window.
 * - Restores only the specific fields mutated by the recorded action.
 * - Never wipes a `markedUnread` mark added after the undoable action.
 * - Never reinstates a prior snooze/settle if intervening work, completion, wake, or manual edit occurred.
 * - Reconciles the resulting state against live pane snapshots when supplied.
 */
export function applyTriageUndo(
  currentState: InboxTriageState,
  group: TriageUndoGroup | null,
  nowMs: number,
  livePanes?: readonly ReconcilePaneSnapshot[],
  snapshotHostIds?: ReadonlySet<string>,
): InboxTriageState | null {
  if (group === null || nowMs > group.expiresAtMs) return null;
  const liveByKey = new Map<string, ReconcilePaneSnapshot>();
  if (livePanes !== undefined) {
    for (const pane of livePanes) liveByKey.set(triageKey(pane.hostId, pane.paneId), pane);
  }

  const nextSnoozed: Record<string, SnoozeEntry> = { ...currentState.snoozed };
  const nextSettled: Record<string, SettledEntry> = { ...currentState.settled };
  const nextUnread: Record<string, true> = { ...currentState.markedUnread };

  for (const [key, entry] of Object.entries(group.entries)) {
    const livePane = liveByKey.get(key);
    const interveningActivity = hasInterveningPaneActivity(entry, currentState, key, livePane);
    const hasNewerUnread =
      currentState.markedUnread[key] === true &&
      entry.action !== "unread" &&
      entry.after?.markedUnread !== true;

    const primaryStillMatches = (): boolean => {
      switch (entry.action) {
        case "settle":
          if (currentState.settled[key] === undefined) return false;
          return entry.after === undefined || sameSettledEntry(currentState.settled[key], entry.after.settled);
        case "snooze":
          if (currentState.snoozed[key] === undefined) return false;
          return entry.after === undefined || sameSnoozeEntry(currentState.snoozed[key], entry.after.snoozed);
        case "unsnooze":
          return currentState.snoozed[key] === undefined;
        case "unsettle":
          return currentState.settled[key] === undefined;
        case "unread":
          return currentState.markedUnread[key] === true;
        case "read":
          return currentState.markedUnread[key] === undefined;
      }
    };

    const stillIntact = primaryStillMatches();

    if (entry.mutated.settled) {
      if (entry.before.settled === undefined) {
        if (stillIntact) delete nextSettled[key];
      } else if (stillIntact && !hasNewerUnread && !interveningActivity && currentState.settled[key] === undefined) {
        nextSettled[key] = entry.before.settled;
      }
    }

    if (entry.mutated.snoozed) {
      if (entry.before.snoozed === undefined) {
        if (stillIntact) delete nextSnoozed[key];
      } else {
        const expiredTimed = entry.before.snoozed.kind === "until" && nowMs >= entry.before.snoozed.untilMs;
        if (
          stillIntact &&
          !hasNewerUnread &&
          !interveningActivity &&
          !expiredTimed &&
          currentState.snoozed[key] === undefined
        ) {
          nextSnoozed[key] = entry.before.snoozed;
        }
      }
    }

    if (entry.mutated.markedUnread) {
      if (entry.before.markedUnread === undefined) {
        if (entry.action === "unread" && stillIntact) delete nextUnread[key];
      } else if (stillIntact && !interveningActivity) {
        nextUnread[key] = true;
      }
    }
  }

  const nextState = withPreservedActivity(currentState, {
    snoozed: nextSnoozed,
    settled: nextSettled,
    markedUnread: nextUnread,
  });

  if (livePanes !== undefined) {
    return reconcileInboxTriage(nextState, livePanes, snapshotHostIds ?? new Set<string>(), nowMs);
  }
  return nextState;
}

// --- Persistence ---

function hostIdOfKey(key: string): string | null {
  const slash = key.indexOf("/");
  return slash > 0 ? key.slice(0, slash) : null;
}

export function decodeInboxTriage(raw: unknown): InboxTriageState {
  if (typeof raw !== "object" || raw === null || Array.isArray(raw)) return emptyInboxTriageState;
  const obj = raw as Record<string, unknown>;
  const snoozed: Record<string, SnoozeEntry> = {};
  if (typeof obj["snoozed"] === "object" && obj["snoozed"] !== null && !Array.isArray(obj["snoozed"])) {
    for (const [key, value] of Object.entries(obj["snoozed"] as Record<string, unknown>)) {
      if (hostIdOfKey(key) === null || typeof value !== "object" || value === null) continue;
      const entry = value as Record<string, unknown>;
      if (entry["kind"] === "until" && typeof entry["untilMs"] === "number" && Number.isFinite(entry["untilMs"])) {
        snoozed[key] = { kind: "until", untilMs: entry["untilMs"] };
      } else if (entry["kind"] === "untilReply" && typeof entry["snoozedAtMs"] === "number" && Number.isFinite(entry["snoozedAtMs"])) {
        const baselineMarker = typeof entry["baselineMarker"] === "string" ? entry["baselineMarker"] : "";
        const baselineCompletionSeq =
          typeof entry["baselineCompletionSeq"] === "number" && Number.isFinite(entry["baselineCompletionSeq"])
            ? entry["baselineCompletionSeq"]
            : undefined;
        const sawWorking = entry["sawWorking"] === true ? true : undefined;
        snoozed[key] = {
          kind: "untilReply",
          baselineMarker,
          ...(baselineCompletionSeq === undefined ? {} : { baselineCompletionSeq }),
          ...(sawWorking === undefined ? {} : { sawWorking }),
          snoozedAtMs: entry["snoozedAtMs"],
        };
      }
    }
  }
  const settled: Record<string, SettledEntry> = {};
  if (typeof obj["settled"] === "object" && obj["settled"] !== null && !Array.isArray(obj["settled"])) {
    for (const [key, value] of Object.entries(obj["settled"] as Record<string, unknown>)) {
      if (hostIdOfKey(key) === null || typeof value !== "object" || value === null) continue;
      const entry = value as Record<string, unknown>;
      if (typeof entry["settledAtMs"] === "number" && Number.isFinite(entry["settledAtMs"])) {
        const baselineMarker = typeof entry["baselineMarker"] === "string" ? entry["baselineMarker"] : "";
        settled[key] = { baselineMarker, settledAtMs: entry["settledAtMs"] };
      }
    }
  }
  const markedUnread: Record<string, true> = {};
  if (typeof obj["markedUnread"] === "object" && obj["markedUnread"] !== null && !Array.isArray(obj["markedUnread"])) {
    for (const [key, value] of Object.entries(obj["markedUnread"] as Record<string, unknown>)) {
      if (hostIdOfKey(key) === null || value !== true) continue;
      markedUnread[key] = true;
    }
  }
  return { snoozed, settled, markedUnread };
}

export function loadInboxTriage(storage: Pick<Storage, "getItem"> | null): InboxTriageState {
  try {
    const raw = storage?.getItem(inboxTriageStorageKey);
    if (raw === null || raw === undefined) return emptyInboxTriageState;
    return decodeInboxTriage(JSON.parse(raw));
  } catch {
    return emptyInboxTriageState;
  }
}

export function saveInboxTriage(storage: Pick<Storage, "setItem"> | null, state: InboxTriageState): void {
  try {
    storage?.setItem(
      inboxTriageStorageKey,
      JSON.stringify({
        snoozed: state.snoozed,
        settled: state.settled,
        markedUnread: state.markedUnread,
      }),
    );
  } catch {
    // Ignore storage quota or sandbox errors.
  }
}
