// The sidebar: machines, their workspaces and panes, one line per row, with the
// agents that need you lifted into a group at the top, as the phone does.
// Projects shows each machine's tree; Priority merges every machine by status.

import { Fragment, useSyncExternalStore, useEffect, useRef, useState, type ReactNode } from "react";

import { foldedMachineRows, rowKey as desktopRowKey, type DesktopRow, type DesktopSidebar } from "../../shared/desktop-sidebar";
import { compactDuration } from "../../shared/chat/model";
import {
  activityMarkerOf,
  formatSnoozeBadge,
  isPaneMarkedUnread,
  isPaneSettled,
  isPaneSnoozed,
  type InboxTriageState,
  type SnoozePreset,
} from "../../shared/inbox-triage";
import { prioritySectionTitle, type SidebarGlyph, type SidebarMode, type SidebarPrioritySectionKind, type SidebarRow } from "../../shared/sidebar-model";
import {
  groupDesktopSidebarByProject,
  pinKey,
  resolvePinnedDesktopRows,
  type SidebarGrouping,
} from "../../shared/sidebar-prefs";
import type { WideInt } from "../../shared/wide-int";
import {
  CheckIcon,
  ChevronDownIcon,
  ChevronRightIcon,
  CloseIcon,
  FolderIcon,
  FolderOpenIcon,
  GlobeIcon,
  MonitorIcon,
  PlusIcon,
  SearchIcon,
  PhoneIcon,
  SettingsIcon,
  StarIcon,
  UsageIcon,
} from "../icons";
import { AgentGlyph, agentName } from "./agent-kind";
import { hostPressure, pressureTooltip } from "../../shared/host-pressure";
import { handoffStore } from "../handoff/handoff-state";
import { startCommandsStore } from "./resume";
import { useLiveSecond } from "./live-tick";
import { UpdateMark } from "./UpdateMark";
import { RenameField } from "./RenameField";
import { paneRenameKey, workspaceRenameKey } from "../../shared/pane-manage";
import { isCoreID } from "../../shared/core-ids";
import { needsPill, type NeedsPill as NeedsPillValue, type NeedsPillKind } from "../../shared/needs-pill";
import { readSidebarWidth, sidebarDefaultWidth, useSidebarWidth } from "./sidebar-width";
import {
  buildRunwayRows,
  compareDeckWindows,
  deduplicateUsageProviders,
  filterVisibleProviders,
  formatCardWindowLabel,
  formatUsagePercent,
  isDeckCandidate,
  maskSensitiveText,
  providerIndexMap,
  type UsageDeckPrefs,
  type UsageDeckSnapshot,
  type UsageRunwayRow,
  type UsageWindow,
} from "../../shared/usage-quota";
import { createWorkspaceDrag, liveWorkspaceDragPage, type WorkspaceDragShown } from "./workspace-drag";

const glyphClass: Record<SidebarGlyph, string> = {
  needsYou: "g ny",
  working: "g work",
  doneUnseen: "g done",
  idle: "g idle",
  unknown: "g unknown",
  shell: "g shell",
};

export function Glyph({ glyph }: { glyph: SidebarGlyph }) {
  return <i className={glyphClass[glyph]} />;
}

/** Leaf-level 1-second working elapsed timer so Sidebar and ChatView never re-render on tick. */
export function WorkingElapsed({ sinceUnixMs }: { readonly sinceUnixMs: WideInt | undefined }) {
  const [observed] = useState(Date.now);
  const nowMs = useLiveSecond(true);
  const elapsedSeconds = Math.max(0, Math.floor((nowMs - Number(sinceUnixMs ?? observed)) / 1_000));
  return <span className="tm">{compactDuration(elapsedSeconds)}</span>;
}

/** Quick chords keep their usual actions. Only a deliberate modifier hold arms the hints. */
export function listenForJumpHints(target: Window, mac: boolean, show: (active: boolean) => void) {
  const modifier = mac ? "Meta" : "Control";
  let timer: ReturnType<typeof setTimeout> | undefined;
  const cancel = () => {
    clearTimeout(timer);
    timer = undefined;
    show(false);
  };
  const down = (event: KeyboardEvent) => {
    if (event.key === modifier && !event.altKey && !event.shiftKey && !(mac ? event.ctrlKey : event.metaKey)) {
      if (!event.repeat && timer === undefined) timer = setTimeout(() => show(true), 250);
    } else if (!/^[1-9]$/.test(event.key) || !(mac ? event.metaKey : event.ctrlKey)) cancel();
  };
  const up = (event: KeyboardEvent) => {
    if (event.key === modifier || !(mac ? event.metaKey : event.ctrlKey)) cancel();
  };
  target.addEventListener("keydown", down, true);
  target.addEventListener("keyup", up, true);
  target.addEventListener("blur", cancel);
  return () => {
    cancel();
    target.removeEventListener("keydown", down, true);
    target.removeEventListener("keyup", up, true);
    target.removeEventListener("blur", cancel);
  };
}

export interface SidebarJumpTarget {
  readonly hostId: string;
  readonly paneId: string;
  readonly key: string;
}

/** Computes the first 9 unique visible sidebar rows in display order for Cmd+1..9 jump hints. */
export function visibleSidebarJumpTargets(
  sidebar: DesktopSidebar,
  options: {
    readonly grouping?: SidebarGrouping;
    readonly pinnedPaneKeys?: readonly string[];
    readonly pinnedFolded?: boolean;
    readonly foldedHosts?: ReadonlySet<string>;
    readonly foldedProjects?: ReadonlySet<string>;
    readonly collapsed?: boolean;
    readonly limit?: number;
  } = {},
): SidebarJumpTarget[] {
  if (options.collapsed === true) return [];
  const limit = options.limit ?? 9;
  const grouping = options.grouping ?? "host";
  const effectiveView: SidebarGrouping =
    grouping === "project" ? "project" : grouping === "status" || sidebar.mode === "priority" ? "status" : "host";
  const foldedHosts = options.foldedHosts ?? new Set<string>();
  const foldedProjects = options.foldedProjects ?? new Set<string>();
  const pinnedFolded = options.pinnedFolded === true;
  const seen = new Set<string>();
  const out: SidebarJumpTarget[] = [];
  const push = (hostId: string, paneId: string): void => {
    if (out.length >= limit) return;
    const key = desktopRowKey(hostId, paneId);
    if (seen.has(key)) return;
    seen.add(key);
    out.push({ hostId, paneId, key });
  };

  if (!(pinnedFolded && !sidebar.isSearching)) {
    for (const entry of resolvePinnedDesktopRows(sidebar, options.pinnedPaneKeys ?? [])) {
      push(entry.hostId, entry.row.paneID);
    }
  }
  if (effectiveView !== "status" && !sidebar.needsYouFolded) {
    for (const entry of sidebar.needsYou) push(entry.hostId, entry.row.paneID);
  }
  if (effectiveView === "host") {
    for (const { host, model } of sidebar.hosts) {
      if (model === null) continue;
      const folded = foldedHosts.has(host.id) && !sidebar.isSearching;
      if (folded) {
        for (const kept of foldedMachineRows(model)) push(host.id, kept.row.paneID);
        continue;
      }
      for (const section of model.projects) {
        for (const row of section.rows) push(host.id, row.paneID);
      }
    }
  } else if (effectiveView === "project") {
    for (const group of groupDesktopSidebarByProject(sidebar)) {
      if (foldedProjects.has(group.key) && !sidebar.isSearching) continue;
      for (const entry of group.rows) push(entry.hostId, entry.row.paneID);
    }
  } else {
    for (const section of sidebar.priority) {
      if (section.isFolded) continue;
      for (const entry of section.rows) push(entry.hostId, entry.row.paneID);
    }
  }
  return out;
}

function rowClass(
  row: SidebarRow,
  selected: boolean,
  placed: boolean,
  shown = false,
  flags?: { readonly snoozed?: boolean; readonly settled?: boolean; readonly unread?: boolean },
): string {
  return [
    "row",
    placed ? "placed" : "",
    row.glyph === "needsYou" ? "ny" : "",
    row.glyph === "working" ? "work" : "",
    row.isDimmed && flags?.unread !== true ? "idle" : "",
    flags?.snoozed === true ? "qol-snoozed" : "",
    flags?.settled === true ? "qol-settled" : "",
    flags?.unread === true ? "qol-unread" : "",
    selected ? "sel" : "",
    shown && !selected ? "shown" : "",
  ]
    .filter(Boolean)
    .join(" ");
}

export const waitingAction = { approval: "Approve", input: "Answer" } as const;
function NeedsPill({ pill }: { pill: NeedsPillValue }) {
  return (
    <span className={`pill ${pill.kind}`}>
      {waitingAction[pill.kind]}
    </span>
  );
}

function LoadSeats({ hostId, connection }: { hostId: string; connection: number }) {
  useEffect(() => {
    if (typeof window.herdrDesktop?.startCommands === "function") startCommandsStore.load(window.herdrDesktop, hostId, connection);
  }, [hostId, connection]);
  return null;
}

function SeatBadge({ hostId, kind }: { hostId: string; kind: string }) {
  const read = () => startCommandsStore.get(hostId, handoffStore.life.connection(hostId))?.seats?.[kind]?.seatTag;
  const label = useSyncExternalStore(startCommandsStore.subscribe, read, read);
  return label ? <span className="seat-tag" title={label}>{label}</span> : null;
}

function PressureDot({ host }: { host: DesktopSidebar["hosts"][number]["host"] }) {
  if (host.kind !== "ssh" || !host.metrics) return null;
  const title = pressureTooltip(host.metrics);
  return title ? <i className={`pressure ${hostPressure(host.metrics)}`} title={title} aria-label={title} /> : null;
}

interface RowProps {
  readonly hostId: string;
  readonly row: SidebarRow;
  readonly rowKey: string;
  readonly selected: boolean;
  /** On screen in the main area's tiles. */
  readonly shown?: boolean;
  /** Where the row lives, shown instead of its activity in cross-machine groups. */
  readonly place?: string;
  readonly onSelect: () => void;
  /** Right-click: the row's menu at the pointer. */
  readonly onMenu: (x: number, y: number) => void;
  /** The blocked pane's reading (absent: not known); drawn only while Herdr says it needs you. */
  readonly pillKind?: NeedsPillKind;
  readonly pinned?: boolean;
  readonly onTogglePin?: () => void;
  /** 1..9 badge when holding Cmd for >= 250 ms. */
  readonly jumpNumber?: number;
  /** Triage state for this row (snoozed, settled, markedUnread). */
  readonly triage?: InboxTriageState;
  readonly onSnooze?: (preset: SnoozePreset) => void;
  readonly onWake?: () => void;
  readonly onSettle?: () => void;
  readonly onUnsettle?: () => void;
}

/**
 * A row's whole text, for its tooltip (a row cut off shows it on hover): its name and its second
 * text (its activity, or where it lives), then its folder on a line of its own.
 */
function rowTitle(row: SidebarRow, second: string | undefined): string {
  const text = [row.name, second ?? ""].filter((part) => part !== "").join(" · ");
  return row.cwd === undefined || row.cwd === "" ? text : `${text}\n${row.cwd}`;
}

/** Beside a pill the title is in its own box, which goes when it would show only a letter (app.css). */
function titled(text: string, pill: NeedsPillValue | null): ReactNode {
  return pill === null ? text : <span className="fit">{text}</span>;
}

function Row({
  hostId,
  row,
  rowKey,
  selected,
  shown = false,
  place,
  onSelect,
  onMenu,
  pillKind,
  pinned = false,
  onTogglePin,
  jumpNumber,
  triage,
  onSnooze,
  onWake,
  onSettle,
  onUnsettle,
}: RowProps) {
  const pill = needsPill(row, pillKind);
  const marker = activityMarkerOf(row.status, row.statusSinceUnixMs);
  const nowMs = Date.now();
  const snoozed = triage !== undefined && isPaneSnoozed(triage, rowKey, row.status, nowMs, marker);
  const snoozeEntry = snoozed ? triage.snoozed[rowKey] : undefined;
  const settled = triage !== undefined && isPaneSettled(triage, rowKey, row.status, marker);
  const unread = triage !== undefined && isPaneMarkedUnread(triage, rowKey);
  // Visual glyph override: settled clears doneUnseen dot; markedUnread shows doneUnseen dot on idle/done.
  const shownGlyph: SidebarGlyph =
    settled && row.glyph === "doneUnseen"
      ? "idle"
      : unread && (row.glyph === "idle" || row.glyph === "doneUnseen")
        ? "doneUnseen"
        : row.glyph;
  const canSettle = row.status !== "working" && row.status !== "blocked";
  const button = (
    <button
      className={rowClass(row, selected, place !== undefined, shown, { snoozed, settled, unread })}
      data-row={rowKey}
      onClick={onSelect}
      onContextMenu={(event) => {
        event.preventDefault();
        onMenu(event.clientX, event.clientY);
      }}
      title={rowTitle(row, place ?? row.activity)}
      aria-label={[row.name, agentName(row.kind, row.isAgent), pill ? "Needs you, " + waitingAction[pill.kind] : row.status, place, row.activity, snoozeEntry ? "Snoozed" : null].filter(Boolean).join(", ")}
    >
      {jumpNumber !== undefined ? (
        <span className="qol-jump-badge" aria-hidden="true" data-jump-badge={String(jumpNumber)}>
          {jumpNumber}
        </span>
      ) : null}
      <span className="st">
        <Glyph glyph={shownGlyph} />
      </span>
      <span className="nm">{row.name}</span>
      {place === undefined ? <span className="act">{titled(row.activity ?? "", pill)}</span> : <span className="ws2">{titled(place, pill)}</span>}
      {row.isAgent && row.kind ? <SeatBadge hostId={hostId} kind={row.kind} /> : null}
      {row.updateReady === true ? <UpdateMark kind={row.kind} /> : null}
      {row.isAgent ? (
        <span className="kd" title={agentName(row.kind)}>
          <AgentGlyph kind={row.kind} />
        </span>
      ) : null}
      {snoozeEntry !== undefined ? (
        <span className="qol-snooze-tag" title="Snoozed" data-snooze-badge="">
          {formatSnoozeBadge(snoozeEntry, nowMs)}
        </span>
      ) : null}
      {pill !== null ? <NeedsPill pill={pill} /> : snoozeEntry !== undefined ? null : row.isAgent && row.status === "working" ? (
        <WorkingElapsed key={rowKey} sinceUnixMs={row.statusSinceUnixMs} />
      ) : row.time === undefined ? null : (
        <span className="tm">{row.time}</span>
      )}
    </button>
  );
  const hasQuickActions = onTogglePin !== undefined || onSnooze !== undefined || onSettle !== undefined;
  if (!hasQuickActions) return button;
  return (
    <div className={pinned ? "row-w pinned" : "row-w"}>
      {button}
      <div className="qol-row-acts">
        {onSnooze !== undefined && row.status !== "blocked" ? (
          <button
            type="button"
            className={snoozed ? "qol-row-act on" : "qol-row-act"}
            title={snoozed ? "Wake pane" : "Snooze 15m"}
            aria-label={snoozed ? `Wake ${row.name}` : `Snooze ${row.name} for 15 minutes`}
            data-row-snooze={rowKey}
            onClick={(event) => {
              event.stopPropagation();
              if (snoozed) onWake?.();
              else onSnooze("15m");
            }}
          >
            <span className="qol-act-glyph" aria-hidden="true">
              {snoozed ? "↺" : "◷"}
            </span>
          </button>
        ) : null}
        {onSettle !== undefined && canSettle ? (
          <button
            type="button"
            className={settled ? "qol-row-act on" : "qol-row-act"}
            title={settled ? "Restore from settled" : "Settle"}
            aria-label={settled ? `Restore ${row.name}` : `Settle ${row.name}`}
            data-row-settle={rowKey}
            onClick={(event) => {
              event.stopPropagation();
              if (settled) onUnsettle?.();
              else onSettle();
            }}
          >
            <CheckIcon size={11} />
          </button>
        ) : null}
        {onTogglePin === undefined ? null : (
          <button
            type="button"
            className={pinned ? "row-pin on" : "row-pin"}
            title={pinned ? "Unpin pane" : "Pin pane"}
            aria-label={pinned ? `Unpin ${row.name}` : `Pin ${row.name}`}
            aria-pressed={pinned}
            data-row-pin={rowKey}
            onClick={(event) => {
              event.stopPropagation();
              onTogglePin();
            }}
          >
            <StarIcon size={11} filled={pinned} />
          </button>
        )}
      </div>
    </div>
  );
}

interface DesktopRowViewProps {
  readonly entry: DesktopRow;
  readonly selectedKey: string | null;
  readonly shownKeys?: ReadonlySet<string>;
  readonly needsPills?: ReadonlyMap<string, NeedsPillKind>;
  readonly place?: string;
  readonly pinned?: boolean;
  readonly jumpNumber?: number;
  readonly triage?: InboxTriageState;
  onSelect(hostId: string, paneId: string): void;
  onRowMenu(hostId: string, paneId: string, x: number, y: number): void;
  onTogglePin?(hostId: string, paneId: string): void;
  onSnoozePane?(hostId: string, paneId: string, preset: SnoozePreset): void;
  onWakePane?(hostId: string, paneId: string): void;
  onSettlePane?(hostId: string, paneId: string): void;
  onUnsettlePane?(hostId: string, paneId: string): void;
}

function DesktopRowView({
  entry,
  selectedKey,
  shownKeys,
  needsPills,
  place,
  pinned = false,
  jumpNumber,
  triage,
  onSelect,
  onRowMenu,
  onTogglePin,
  onSnoozePane,
  onWakePane,
  onSettlePane,
  onUnsettlePane,
}: DesktopRowViewProps) {
  return (
    <Row
      hostId={entry.hostId}
      row={entry.row}
      rowKey={entry.key}
      selected={entry.key === selectedKey}
      shown={shownKeys?.has(entry.key) === true}
      place={place ?? `${entry.row.workspaceLabel} · ${entry.hostName}`}
      pillKind={needsPills?.get(entry.key)}
      pinned={pinned}
      jumpNumber={jumpNumber}
      triage={triage}
      onSelect={() => onSelect(entry.hostId, entry.row.paneID)}
      onMenu={(x, y) => onRowMenu(entry.hostId, entry.row.paneID, x, y)}
      {...(onTogglePin === undefined ? {} : { onTogglePin: () => onTogglePin(entry.hostId, entry.row.paneID) })}
      {...(onSnoozePane === undefined ? {} : { onSnooze: (preset: SnoozePreset) => onSnoozePane(entry.hostId, entry.row.paneID, preset) })}
      {...(onWakePane === undefined ? {} : { onWake: () => onWakePane(entry.hostId, entry.row.paneID) })}
      {...(onSettlePane === undefined ? {} : { onSettle: () => onSettlePane(entry.hostId, entry.row.paneID) })}
      {...(onUnsettlePane === undefined ? {} : { onUnsettle: () => onUnsettlePane(entry.hostId, entry.row.paneID) })}
    />
  );
}

function GroupHeader(props: {
  title: string;
  count: number;
  needsYou?: boolean;
  folded: boolean;
  onToggle: () => void;
}) {
  return (
    <button className={props.needsYou === true ? "grp-h ny" : "grp-h"} onClick={props.onToggle}>
      <span>{props.title}</span>
      <span className="c">{props.count}</span>
      <span className="sp" />
      <span className="chev">{props.folded ? <ChevronRightIcon /> : <ChevronDownIcon />}</span>
    </button>
  );
}

export type SidebarFooterUsageDot = "none" | "warn" | "cap";

export interface SidebarFooterUsageSummary {
  readonly dot: SidebarFooterUsageDot;
  readonly tooltip: string;
  readonly rows: readonly UsageRunwayRow[];
}

const MODEL_BUCKET_TOKEN =
  /(?:^|[^a-z0-9])(fable|opus|sonnet|haiku|spark|model|extra|credit|credits|pro|flash|neon|hydrogen|argon|mini|nano|ultra|gpt|3p|third|individual|monthly|o1|o3|o4)(?:[^a-z0-9]|$)/i;

const PROVIDER_SCOPED_PRIMARY_ID =
  /^(?:claude|codex)-(primary|secondary|session|5h|five[_-]?hour|weekly|7d|seven[_-]?day)(?:[_-]?(?:all|limit|\d+))?$/i;

const GENERIC_PRIMARY_LABEL =
  /^(?:session(?:\s*\(?5h\)?)?|5h|5[\s-]*hour|five[\s-]*hour|primary|weekly(?:\s*\(?(?:all|7d)\)?)?|all\s+models(?:\s+weekly)?|7d|7[\s-]*day|seven[\s-]*day|secondary)(?:\s+(?:limit|window|quota))?$/i;

const LEADING_PROVIDER_LABEL = /^(?:claude|codex|antigravity(?:\s*\(agy\))?|gemini|grok|cursor)(?:\s*[·:/-]\s*|\s+)/i;

const ALLOWED_PRIMARY_GROUP = /^(?:gemini(?:\s+models?)?|all|account|primary)$/i;

/** True only for primary account-wide 5-hour or Weekly quota windows (never model-specific sub-buckets). */
export function isPrimaryAccountQuotaWindow(
  win: Pick<UsageWindow, "id" | "label" | "group" | "windowKind">,
): boolean {
  if (win.windowKind !== "5h" && win.windowKind !== "weekly") return false;
  const id = win.id.trim();
  const label = win.label.trim();
  const group = (win.group ?? "").trim();

  if (MODEL_BUCKET_TOKEN.test(id) || MODEL_BUCKET_TOKEN.test(label) || (group !== "" && MODEL_BUCKET_TOKEN.test(group))) {
    return false;
  }
  if (group !== "" && !ALLOWED_PRIMARY_GROUP.test(group)) {
    return false;
  }

  // Provider-prefixed IDs (claude-*, codex-*) must be a primary window slug, never a model sub-bucket.
  if (/^(?:claude|codex)-/i.test(id) && !PROVIDER_SCOPED_PRIMARY_ID.test(id)) {
    return false;
  }

  // Reject seven_day_<model> or weekly-<model> sub-bucket IDs (except *_all / *_limit / numeric index).
  const sevenDaySuffix = id.match(/(?:^|[_-])seven[_-]?day[_-](.+)$/i)?.[1];
  if (sevenDaySuffix !== undefined && !/^(?:all|limit|\d+)$/i.test(sevenDaySuffix)) {
    return false;
  }
  const weeklySuffix = id.match(/(?:^|[_-])weekly[_-](.+)$/i)?.[1];
  if (weeklySuffix !== undefined && !/^(?:all|limit|\d+)$/i.test(weeklySuffix)) {
    return false;
  }

  const normalizedLabel = label
    .replace(LEADING_PROVIDER_LABEL, "")
    .replace(/\s+\b(?:remaining|used)\b$/i, "")
    .trim();
  return GENERIC_PRIMARY_LABEL.test(normalizedLabel);
}

function isWindowConstrained(row: UsageRunwayRow): boolean {
  return row.runway.risk === "cap" || row.window.remainingPercent <= 20;
}

function compareAccountPrimaryWindows(a: UsageRunwayRow, b: UsageRunwayRow): number {
  const aTight = isWindowConstrained(a);
  const bTight = isWindowConstrained(b);
  if (aTight !== bTight) return aTight ? -1 : 1;
  if (aTight && bTight) return compareDeckWindows(a, b);
  if (a.window.windowKind !== b.window.windowKind) {
    return a.window.windowKind === "weekly" ? -1 : 1;
  }
  return compareDeckWindows(a, b);
}

function formatFooterAccountName(row: UsageRunwayRow, hideEmails: boolean): string {
  const provider = row.providerName;
  const rawTitle = hideEmails ? maskSensitiveText(row.accountTitle) : row.accountTitle;
  const title = rawTitle.trim();
  if (row.provider === "custom" || title === "") return title || provider;
  if (title.toLowerCase() === provider.toLowerCase()) return provider;
  const prefix = `${provider.toLowerCase()} `;
  const suffix = title.toLowerCase().startsWith(prefix) ? title.slice(prefix.length).trim() : title;
  if (suffix === "" || suffix.toLowerCase() === provider.toLowerCase()) return provider;
  return `${provider} (${suffix})`;
}

/** Summarizes primary account-wide 5-hour/Weekly windows for the sidebar footer dot and hover tooltip. */
export function selectSidebarFooterUsage(
  snapshot: UsageDeckSnapshot | null,
  prefs: UsageDeckPrefs,
  now: number = Date.now(),
): SidebarFooterUsageSummary {
  if (snapshot === null) {
    return { dot: "none", tooltip: "Usage & Quotas", rows: [] };
  }
  const deduped = deduplicateUsageProviders(snapshot.providers);
  const visible = filterVisibleProviders(deduped, prefs);
  const indexMap = providerIndexMap(deduped);
  const primaryRows = buildRunwayRows(visible, prefs, now, indexMap)
    .filter((row) => isDeckCandidate(row) && isPrimaryAccountQuotaWindow(row.window));

  if (primaryRows.length === 0) {
    return { dot: "none", tooltip: "Usage & Quotas", rows: [] };
  }

  let dot: SidebarFooterUsageDot = "none";
  for (const row of primaryRows) {
    if (row.runway.risk === "cap" || row.window.remainingPercent <= 10) {
      dot = "cap";
      break;
    }
    if (row.window.remainingPercent <= 20) {
      dot = "warn";
    }
  }

  const byAccount = new Map<string, UsageRunwayRow>();
  for (const row of primaryRows) {
    const existing = byAccount.get(row.providerId);
    if (existing === undefined || compareAccountPrimaryWindows(row, existing) < 0) {
      byAccount.set(row.providerId, row);
    }
  }
  const summaryRows = [...byAccount.values()].sort(compareDeckWindows).slice(0, 4);
  const parts = summaryRows.map((row) => {
    const account = formatFooterAccountName(row, prefs.hideEmails);
    const label = formatCardWindowLabel(row.window, prefs.hideEmails);
    const pct = formatUsagePercent(row.window.remainingPercent);
    return `${account}: ${label} ${pct} left`;
  });
  return {
    dot,
    tooltip: `Usage & Quotas · ${parts.join(" · ")}`,
    rows: summaryRows,
  };
}

/** Mirror primary account-wide 5h/Weekly limits from cache and pushes only. Never start a scan for the footer. */
function UsageMeter({ open, onTooltip }: { open: boolean; onTooltip?: (tooltip: string) => void }) {
  const [usage, setUsage] = useState<{ snapshot: UsageDeckSnapshot; prefs: UsageDeckPrefs } | null>(null);
  const [now, setNow] = useState(Date.now);
  useEffect(() => {
    const bridge = window.herdrDesktop;
    if (!bridge?.usageSnapshot || !bridge.usagePrefs) return;
    let revision = 0;
    let active = true;
    const accept = async (snapshot: UsageDeckSnapshot) => {
      const request = ++revision;
      try {
        const prefs = await bridge.usagePrefs!();
        if (active && request === revision) {
          setUsage({ snapshot, prefs });
          setNow(Date.now());
        }
      } catch {
        if (active && request === revision) setUsage(null);
      }
    };
    const stop = bridge.onUsageUpdated?.(accept);
    void bridge.usageSnapshot({ cachedOnly: true }).then(snapshot => {
      if (active && !revision) void accept(snapshot);
    }, () => undefined);
    const timer = setInterval(() => setNow(Date.now()), 30_000);
    return () => {
      active = false;
      stop?.();
      clearInterval(timer);
    };
  }, [open]);
  const summary = usage
    ? selectSidebarFooterUsage(usage.snapshot, usage.prefs, now)
    : { dot: "none" as const, tooltip: "Usage & Quotas", rows: [] };
  useEffect(() => {
    onTooltip?.(summary.tooltip);
  }, [onTooltip, summary.tooltip]);
  return (
    <span className="sb-meter" title={summary.tooltip} aria-label={summary.tooltip}>
      <UsageIcon size={15} />
      <span>Usage</span>
      {summary.dot === "none" ? null : <i className={`sb-usage-dot ${summary.dot}`} aria-hidden="true" />}
    </span>
  );
}

export interface SidebarProps {
  readonly waitingCount?: number;
  readonly nextWaitingKey?: string;
  onNextWaiting?(): void;
  readonly sidebar: DesktopSidebar;
  readonly selectedKey: string | null;
  /** Every pane on screen in the main area (the selected one and the other tiles). */
  readonly shownKeys?: ReadonlySet<string>;
  readonly search: string | null;
  readonly demo: boolean;
  /** Machines folded to their header (ignored while searching). */
  readonly foldedHosts: ReadonlySet<string>;
  /**
   * Each blocked pane's reading, by row key (desktop-sidebar rowKey): Pending Approval or Awaiting
   * Input on its row (absent: not known, Awaiting Input). The pill shows only while Herdr says the pane needs you.
   */
  readonly needsPills?: ReadonlyMap<string, NeedsPillKind>;
  onSelect(hostId: string, paneId: string): void;
  /** A row's right-click (its menu: Open in Ghostty). */
  onRowMenu(hostId: string, paneId: string, x: number, y: number): void;
  onToggleHost(hostId: string): void;
  /** A machine header's right-click (its menu: Edit machine…). */
  onHostMenu(hostId: string, x: number, y: number): void;
  /** Try again, beside a refused sign-in. */
  onRetryHost(hostId: string): void;
  onMode(mode: SidebarMode): void;
  onToggleWorkspace(hostId: string, workspaceId: string): void;
  onToggleExpanded(hostId: string, workspaceId: string): void;
  onToggleSection(kind: SidebarPrioritySectionKind): void;
  onSearch(text: string | null): void;
  onAddHost(): void;
  /** New agent: the top row (null: the selected pane's workspace) or a workspace header's + (that workspace). */
  onNewAgent(place: { hostId: string; workspaceId: string } | null): void;
  /** A workspace header's right-click (its menu: New agent here). */
  onWorkspaceMenu(hostId: string, workspaceId: string, x: number, y: number): void;
  /**
   * A workspace header dragged and let go (workspace-drag.ts): it goes before `before` (a workspace of the same
   * machine), or last when null. Absent: headers do not drag. Never while searching.
   */
  onMoveWorkspace?(hostId: string, workspaceId: string, before: string | null): void;
  /** How ⌘N reads here ("⌘N", "Ctrl+N"). */
  readonly newAgentKey?: string;
  /** New workspace: its row under New agent, and how ⇧⌘N reads here. */
  onNewWorkspace?(): void;
  readonly newWorkspaceKey?: string;
  /**
   * Above the list: the search's Search all conversations row. (The View menu opens the Changes and "While you
   * were away" screens.)
   */
  readonly top?: ReactNode;
  /**
   * The inline rename open now: its slot (pane-manage paneRenameKey on a row, workspaceRenameKey on
   * a workspace header) and the name it opened with; null or absent: none. Its field is drawn in that row's or
   * header's place; Return gives its text to onRenameSave, Esc or a click away calls onRenameCancel.
   */
  readonly renaming?: { readonly key: string; readonly initial: string; readonly target?: "tab" } | null;
  /** `key`: the slot the field was drawn in (a field replaced by another's never ends the new one). */
  onRenameSave?(text: string, key?: string): void;
  onRenameCancel?(key?: string): void;
  /** The footer's Settings button (opens Settings, or goes back when it is open), and how ⌘, reads here. */
  onOpenSettings?(): void;
  readonly settingsOpen?: boolean;
  readonly fanoutOpen?: boolean;
  readonly fanoutGroups?: readonly { id: string; title: string; count: number; open(): void; dismiss?(): void }[];
  readonly settingsKey?: string;
  /** The footer's Usage button (opens the on-demand Usage & Quotas deck). */
  onPairPhone?(): void;
  onOpenUsage?(): void;
  readonly usageOpen?: boolean;
  /**
   * The update pill (components/UpdatePill.tsx) while a newer Adari is out, at the
   * footer's right end in the agent count's place (the count comes back when it goes); null or absent: the count.
   */
  readonly updatePill?: ReactNode;
  /** Sidebar grouping mode: "host" (default), "status", or "project" (Folder). */
  readonly grouping?: SidebarGrouping;
  onGrouping?(grouping: SidebarGrouping): void;
  /** Ordered pinned pane keys ("hostId::paneId") rendered in a Pinned group at the top. */
  readonly pinnedPaneKeys?: readonly string[];
  onTogglePin?(hostId: string, paneId: string): void;
  /** Opens the global Cmd+K quick-jump command palette. */
  onOpenPalette?(): void;
  onOpenPorts?(): void;
  readonly paletteKey?: string;
  /** Map of rowKey -> 1..9 jump hint badge while holding Cmd. */
  readonly jumpHints?: ReadonlyMap<string, number>;
  /** Mac Inbox Triage state and row hover quick actions. */
  readonly triage?: InboxTriageState;
  onSnoozePane?(hostId: string, paneId: string, preset: SnoozePreset): void;
  onWakePane?(hostId: string, paneId: string): void;
  onSettlePane?(hostId: string, paneId: string): void;
  onUnsettlePane?(hostId: string, paneId: string): void;
  /** Collapses the sidebar off-screen when toggled via Command Palette or Cmd+B. */
  readonly collapsed?: boolean;
  /** Controlled Pinned-group fold state so App and Sidebar share one visible-row list. */
  readonly pinnedFolded?: boolean;
  onTogglePinnedFolded?(): void;
  /** Controlled Project-group fold set so App and Sidebar share one visible-row list. */
  readonly foldedProjects?: ReadonlySet<string>;
  onToggleProjectGroup?(key: string): void;
}

/** The pane's or workspace's rename field, in the place of its row or header. */
function renameField(props: SidebarProps, key: string, what: "pane" | "workspace", name: string): ReactNode {
  const renaming = props.renaming ?? null;
  if (renaming === null || renaming.key !== key) return null;
  return (
    <RenameField
      key={key}
      kind={what === "pane" ? "row" : "header"}
      initial={renaming.initial}
      label={what === "workspace" ? `Rename workspace ${name}` : renaming.target === "tab" ? `Rename tab ${name}` : `Rename ${name}`}
      hint={`Return saves · Esc cancels · renames the ${what === "pane" && renaming.target === "tab" ? "tab" : what} in Herdr`}
      onSave={(text) => props.onRenameSave?.(text, key)}
      onCancel={() => props.onRenameCancel?.(key)}
    />
  );
}

/**
 * A workspace section's class while a header drags: the dragged one dimmed, the line above the section at the
 * drop's slot (or below the last one for the end).
 */
function workspaceClass(shown: WorkspaceDragShown | null, hostId: string, workspaceId: string, index: number, count: number): string {
  if (shown === null || shown.hostId !== hostId) return "ws";
  return [
    "ws",
    shown.workspaceId === workspaceId ? "dragging" : "",
    shown.slot === index ? "drop-before" : "",
    shown.slot === count && index === count - 1 ? "drop-after" : "",
  ]
    .filter(Boolean)
    .join(" ");
}

/** A machine header's whole text, for its tooltip: name, platform, status and (folded) its panes. */
function hostTitle(host: DesktopSidebar["hosts"][number]["host"], status: { text: string } | null, panes: string | null): string {
  return [host.name, host.platform, status?.text ?? null, panes].filter((part): part is string => part !== null && part !== "").join(" · ");
}

function hostStatus(host: DesktopSidebar["hosts"][number]["host"], hasModel: boolean): { text: string; off: boolean } | null {
  const state = host.state;
  // This Mac without its Herdr running is not a failure: a plain status, its note below.
  if (state === "offline" && host.notRunning !== undefined) return { text: "Not running", off: false };
  if (state === "offline") return { text: hasModel ? "Offline · last known" : "Offline", off: true };
  // The last sidebar from the launch cache, until the first snapshot lands.
  if (host.catchingUp === true) return { text: "Catching up…", off: false };
  if (state === "connecting") return { text: "Connecting…", off: false };
  return null;
}

export function Sidebar(props: SidebarProps) {
  const { sidebar, selectedKey } = props;
  const mode = sidebar.mode;
  const grouping: SidebarGrouping = props.grouping ?? "host";
  const effectiveView: SidebarGrouping =
    grouping === "project" ? "project" : grouping === "status" || mode === "priority" ? "status" : "host";
  const pinnedKeys = props.pinnedPaneKeys ?? [];
  const pinnedSet = new Set(pinnedKeys);
  const pinnedRows = resolvePinnedDesktopRows(sidebar, pinnedKeys);
  const [localPinnedFolded, setLocalPinnedFolded] = useState(false);
  const [localFoldedProjects, setLocalFoldedProjects] = useState<Set<string>>(() => new Set());
  const [usageTooltip, setUsageTooltip] = useState("Usage & Quotas");
  const pinnedFolded = props.pinnedFolded ?? localPinnedFolded;
  const togglePinnedFolded = props.onTogglePinnedFolded ?? (() => setLocalPinnedFolded((value) => !value));
  const foldedProjects = props.foldedProjects ?? localFoldedProjects;
  const list = useRef<HTMLDivElement>(null);
  // The width kept from the edge's last drag (or the default), as the sidebar's --sb-w.
  const width = useSidebarWidth();
  const waitingCount = props.waitingCount ?? sidebar.needsYou.length;
  // The resize hook owns custom widths, including a deliberate 288px selection.
  const [customWidth, setCustomWidth] = useState(() => {
    try {
      return typeof localStorage !== "undefined" && readSidebarWidth(localStorage) !== null;
    } catch {
      return false;
    }
  });
  useEffect(() => {
    list.current?.scrollTo({ top: 0 });
  }, [mode, effectiveView]);
  // A workspace header's drag (workspace-drag.ts): its line while it drags; it lives across renders.
  const [dragShown, setDragShown] = useState<WorkspaceDragShown | null>(null);
  const moveWorkspace = useRef(props.onMoveWorkspace);
  moveWorkspace.current = props.onMoveWorkspace;
  const [workspaceDrag] = useState(() =>
    createWorkspaceDrag(liveWorkspaceDragPage(), {
      show: setDragShown,
      drop: (hostId, workspaceId, before) => moveWorkspace.current?.(hostId, workspaceId, before),
    }),
  );
  useEffect(() => () => workspaceDrag.cancel(), [workspaceDrag]);
  // The list is filtered while searching: nothing drags then (a drag on when the search opens is abandoned).
  const canDrag = props.onMoveWorkspace !== undefined && !sidebar.isSearching && effectiveView === "host";
  useEffect(() => {
    if (!canDrag) workspaceDrag.cancel();
  }, [canDrag, workspaceDrag]);
  // A drag whose workspace is no longer shown (it went, its machine went, was folded or lost its snapshot) ends at once.
  const foldedHosts = props.foldedHosts;
  useEffect(() => {
    workspaceDrag.keepIf((hostId, workspaceId) => {
      const section = sidebar.hosts.find((candidate) => candidate.host.id === hostId);
      if (section === undefined || section.model === null) return false;
      if (foldedHosts.has(hostId) && !sidebar.isSearching) return false;
      return section.model.projects.some((project) => project.header.workspaceID === workspaceId);
    });
  }, [sidebar, foldedHosts, workspaceDrag]);
  // A new selection scrolls into view: its first row, so a pane that needs you shows in the group on top.
  useEffect(() => {
    if (selectedKey === null) return;
    const row = list.current?.querySelector(`[data-row="${CSS.escape(selectedKey)}"]`);
    row?.scrollIntoView({ block: "nearest" });
  }, [selectedKey]);

  const toggleProjectGroup = (key: string): void => {
    if (props.onToggleProjectGroup !== undefined) {
      props.onToggleProjectGroup(key);
      return;
    }
    setLocalFoldedProjects((current) => {
      const next = new Set(current);
      if (next.has(key)) next.delete(key);
      else next.add(key);
      return next;
    });
  };

  // Pinned, Needs you and the workspace can all show the same pane.
  const remainingHints = props.jumpHints && new Map(props.jumpHints);
  const takeHint = (key: string) => {
    const hint = remainingHints?.get(key);
    remainingHints?.delete(key);
    return hint;
  };
  const projectGroups = effectiveView === "project" ? groupDesktopSidebarByProject(sidebar) : [];
  const triageRowProps = {
    triage: props.triage,
    ...(props.onSnoozePane === undefined ? {} : { onSnoozePane: props.onSnoozePane }),
    ...(props.onWakePane === undefined ? {} : { onWakePane: props.onWakePane }),
    ...(props.onSettlePane === undefined ? {} : { onSettlePane: props.onSettlePane }),
    ...(props.onUnsettlePane === undefined ? {} : { onUnsettlePane: props.onUnsettlePane }),
  };

  return (
    <aside
      className={props.collapsed === true ? "sb qol-sb-collapsed" : "sb"}
      inert={props.settingsOpen || props.fanoutOpen === true}
      data-default-width={!customWidth && width.width === sidebarDefaultWidth ? "" : undefined}
      style={props.collapsed === true ? undefined : width.style}
    >
      {sidebar.hosts.map(({ host }) => host.state === "connected" && host.topology?.agents.length
        ? <LoadSeats key={host.id} hostId={host.id} connection={handoffStore.life.connection(host.id)} /> : null)}
      <div className="sb-drag">
        <span className="brand">Adari</span>
        {props.onOpenPalette === undefined ? null : (
          <button
            className="sb-jump"
            title={`Quick Jump (${props.paletteKey ?? "⌘K"})`}
            aria-label={`Quick Jump (${props.paletteKey ?? "⌘K"})`}
            data-quick-jump-trigger=""
            onClick={props.onOpenPalette}
          >
            <SearchIcon size={12} />
            <span>Jump</span>
            <span className="k">{props.paletteKey ?? "⌘K"}</span>
          </button>
        )}
        <button className={props.search === null ? "ib" : "ib on"} title="Search (⌘F)" onClick={() => props.onSearch(props.search === null ? "" : null)}>
          <SearchIcon />
        </button>
        <button className="ib" title="Add a machine" onClick={props.onAddHost}>
          <PlusIcon />
        </button>
      </div>
      <div className="sb-top">
        <button className="sb-new" title="New agent" onClick={() => props.onNewAgent(null)}>
          <span className="fi">
            <PlusIcon size={14} />
          </span>
          New agent
          <span className="k">{props.newAgentKey ?? "⌘N"}</span>
        </button>
        {props.onGrouping !== undefined ? (
          <div className="seg sb-grp" role="tablist" aria-label="Sidebar grouping">
            <button
              className={effectiveView === "host" ? "on" : ""}
              role="tab"
              aria-selected={effectiveView === "host"}
              data-grouping="host"
              onClick={() => {
                props.onGrouping?.("host");
                if (mode !== "projects") props.onMode("projects");
              }}
            >
              Host
            </button>
            <button
              className={effectiveView === "project" ? "on" : ""}
              role="tab"
              aria-selected={effectiveView === "project"}
              data-grouping="project"
              onClick={() => props.onGrouping?.("project")}
            >
              Project
            </button>
            <button
              className={effectiveView === "status" ? "on" : ""}
              role="tab"
              aria-selected={effectiveView === "status"}
              data-grouping="status"
              onClick={() => {
                props.onGrouping?.("status");
                if (mode !== "priority") props.onMode("priority");
              }}
            >
              Status
              {waitingCount > 0 ? <span className="nyc">{waitingCount}</span> : null}
            </button>
          </div>
        ) : (
          <div className="seg">
            <button className={mode === "projects" ? "on" : ""} onClick={() => props.onMode("projects")}>
              Projects
            </button>
            <button className={mode === "priority" ? "on" : ""} onClick={() => props.onMode("priority")}>
              Priority
              {sidebar.badge > 0 ? (
                <span className="nyc">
                  <i />
                  {sidebar.badge}
                </span>
              ) : null}
            </button>
          </div>
        )}
        {waitingCount > 0 && props.onNextWaiting ? (
          <button className="sb-waiting" onClick={props.onNextWaiting}>
            <Glyph glyph="needsYou" />
            <span aria-live="polite">{waitingCount} {waitingCount === 1 ? "needs" : "need"} you</span>
            <span>Next</span><kbd>{props.nextWaitingKey ?? "⌥⌘↓"}</kbd>
          </button>
        ) : null}
        {props.search === null ? null : (
          <div className="search">
            <SearchIcon size={14} />
            <input
              autoFocus
              placeholder="Search panes"
              value={props.search}
              onChange={(event) => props.onSearch(event.target.value)}
              onKeyDown={(event) => {
                // Its closing Esc is its own, never Stop.
                if (event.key === "Escape") {
                  event.preventDefault();
                  props.onSearch(null);
                }
              }}
            />
            <button className="ib" style={{ width: 20, height: 20 }} onClick={() => props.onSearch(null)} title="Close search">
              <CloseIcon size={12} />
            </button>
          </div>
        )}
      </div>

      {props.top}
      <div className="sb-list" ref={list}>
        {props.fanoutGroups?.map(group =>
          group.dismiss === undefined ? (
            <button className="sb-new" key={group.id} data-fanout-group={group.id} onClick={group.open} title={group.title}>
              <span style={{ overflow: "hidden", textOverflow: "ellipsis", whiteSpace: "nowrap" }}>{group.title}</span>
              <span className="k" style={{ flex: "none" }}>Fan-out · {group.count}</span>
            </button>
          ) : (
            <div key={group.id} style={{ display: "flex", alignItems: "center", gap: 4 }}>
              <button className="sb-new" style={{ flex: 1, minWidth: 0 }} data-fanout-group={group.id} onClick={group.open} title={group.title}>
                <span style={{ overflow: "hidden", textOverflow: "ellipsis", whiteSpace: "nowrap" }}>{group.title}</span>
                <span className="k" style={{ flex: "none" }}>Fan-out · {group.count}</span>
              </button>
              <button
                type="button"
                className="ib"
                style={{ width: 22, height: 22, flex: "none" }}
                data-fanout-dismiss={group.id}
                aria-label={`Dismiss run ${group.title}`}
                title="Dismiss run"
                onClick={group.dismiss}
              >
                <CloseIcon size={12} />
              </button>
            </div>
          ),
        )}
        {props.onNewWorkspace === undefined ? null : (
          <button className="sb-new" title="New workspace" onClick={props.onNewWorkspace}>
            <span className="fi">
              <FolderIcon size={14} />
            </span>
            New workspace
            <span className="k">{props.newWorkspaceKey ?? "⇧⌘N"}</span>
          </button>
        )}
        {pinnedRows.length > 0 ? (
          <div className="grp sb-pinned" data-pinned-group="">
            <GroupHeader
              title="Pinned"
              count={pinnedRows.length}
              folded={pinnedFolded && !sidebar.isSearching}
              onToggle={togglePinnedFolded}
            />
            {pinnedFolded && !sidebar.isSearching
              ? null
              : pinnedRows.map((entry) => (
                  <DesktopRowView
                    key={`pin:${entry.key}`}
                    entry={entry}
                    selectedKey={selectedKey}
                    shownKeys={props.shownKeys}
                    needsPills={props.needsPills}
                    jumpNumber={takeHint(entry.key)}
                    pinned
                    onSelect={props.onSelect}
                    onRowMenu={props.onRowMenu}
                    {...(props.onTogglePin === undefined ? {} : { onTogglePin: props.onTogglePin })}
                    {...triageRowProps}
                  />
                ))}
          </div>
        ) : null}
        {effectiveView !== "status" && sidebar.needsYou.length > 0 ? (
          <div className="grp">
            <GroupHeader
              title="Needs you"
              count={sidebar.needsYou.length}
              needsYou
              folded={sidebar.needsYouFolded}
              onToggle={() => props.onToggleSection("needsYou")}
            />
            {sidebar.needsYouFolded
              ? null
              : sidebar.needsYou.map((entry) => (
                  <DesktopRowView
                    key={entry.key}
                    entry={entry}
                    selectedKey={selectedKey}
                    shownKeys={props.shownKeys}
                    needsPills={props.needsPills}
                    jumpNumber={takeHint(entry.key)}
                    pinned={pinnedSet.has(pinKey(entry.hostId, entry.row.paneID))}
                    onSelect={props.onSelect}
                    onRowMenu={props.onRowMenu}
                    {...(props.onTogglePin === undefined ? {} : { onTogglePin: props.onTogglePin })}
                    {...triageRowProps}
                  />
                ))}
          </div>
        ) : null}
        {effectiveView === "host" ? (
          <>
            {sidebar.hosts.map(({ host, model }) => {
              const status = hostStatus(host, model !== null);
              const folded = props.foldedHosts.has(host.id) && !sidebar.isSearching;
              // Folded, the machine keeps its agents that need you.
              const kept = folded && model !== null ? foldedMachineRows(model) : [];
              const paneCount = model?.projects.reduce((n, section) => n + section.header.paneCount, 0) ?? 0;
              // Folded, a machine counts its panes; one whose Herdr is not running has none to count.
              const panes = folded && model !== null && host.notRunning === undefined ? `${paneCount} ${paneCount === 1 ? "pane" : "panes"}` : null;
              const needsYou = model !== null && model.priorityBadge > 0;
              return (
                <div className={host.catchingUp === true ? "host catching" : "host"} key={host.id} data-host={host.id}>
                  <button
                    className="host-h"
                    title={hostTitle(host, status, panes)}
                    onClick={() => props.onToggleHost(host.id)}
                    onContextMenu={(event) => {
                      event.preventDefault();
                      props.onHostMenu(host.id, event.clientX, event.clientY);
                    }}
                  >
                    <span className="mi">
                      <MonitorIcon />
                    </span>
                    {/* The name first, whole; its badges in a box after it that takes only what it
                        leaves and gives way first (the platform goes whole, then the status is cut: app.css). */}
                    <span className="hn">{host.name}</span>
                    <PressureDot host={host} />
                    <span className="hb">
                      {status === null && !needsYou && panes === null ? null : (
                        <span className="hg">
                          {status === null ? null : <span className={status.off ? "hs off" : "hs"}>{status.text}</span>}
                          {needsYou ? <i className="ny" /> : null}
                          {panes === null ? null : <span className="pc">{panes}</span>}
                        </span>
                      )}
                      {host.platform === null ? null : <span className="pf">{host.platform}</span>}
                    </span>
                    <span className="chev">{folded ? <ChevronRightIcon /> : <ChevronDownIcon />}</span>
                  </button>
                  {host.notRunning === undefined ? null : (
                    <div className="host-note">
                      <span className="nt">{host.notRunning.text}</span>
                      <span className="hint">{host.notRunning.hint}</span>
                    </div>
                  )}
                  {host.error === null ? null : (
                    <div className="host-err">
                      {host.error}
                      {host.authRefused === true ? (
                        <button className="host-retry" title="Sign in once more with the saved password or key" onClick={() => props.onRetryHost(host.id)}>
                          Try again
                        </button>
                      ) : host.hostKeyDeclined === true ? (
                        <button className="host-retry" title="Connect again and see the Mac's host key once more" onClick={() => props.onRetryHost(host.id)}>
                          Try again
                        </button>
                      ) : null}
                    </div>
                  )}
                  {kept.length === 0 ? null : (
                    <div className="host-ny">
                      {kept.map(({ row, place }) => {
                        const key = desktopRowKey(host.id, row.paneID);
                        return (
                          <Row
                            hostId={host.id}
                            key={key}
                            row={row}
                            rowKey={key}
                            selected={key === selectedKey}
                            shown={props.shownKeys?.has(key) === true}
                            place={place}
                            pillKind={props.needsPills?.get(key)}
                            jumpNumber={takeHint(key)}
                            triage={props.triage}
                            pinned={pinnedSet.has(pinKey(host.id, row.paneID))}
                            onSelect={() => props.onSelect(host.id, row.paneID)}
                            onMenu={(x, y) => props.onRowMenu(host.id, row.paneID, x, y)}
                            {...(props.onTogglePin === undefined ? {} : { onTogglePin: () => props.onTogglePin!(host.id, row.paneID) })}
                            {...(props.onSnoozePane === undefined ? {} : { onSnooze: (preset: SnoozePreset) => props.onSnoozePane!(host.id, row.paneID, preset) })}
                            {...(props.onWakePane === undefined ? {} : { onWake: () => props.onWakePane!(host.id, row.paneID) })}
                            {...(props.onSettlePane === undefined ? {} : { onSettle: () => props.onSettlePane!(host.id, row.paneID) })}
                            {...(props.onUnsettlePane === undefined ? {} : { onUnsettle: () => props.onUnsettlePane!(host.id, row.paneID) })}
                          />
                        );
                      })}
                    </div>
                  )}
                  {folded ? null : model?.projects.map((section, index, sections) => (
                    <div
                      className={workspaceClass(dragShown, host.id, section.header.workspaceID, index, sections.length)}
                      key={section.header.workspaceID}
                      data-ws-section={section.header.workspaceID}
                    >
                      <div
                        className="ws-hw"
                        data-ws={section.header.workspaceID}
                        onContextMenu={(event) => {
                          event.preventDefault();
                          props.onWorkspaceMenu(host.id, section.header.workspaceID, event.clientX, event.clientY);
                        }}
                      >
                        {renameField(props, workspaceRenameKey(host.id, section.header.workspaceID), "workspace", section.header.label) ?? (
                          <>
                            <button
                              className={section.header.isEmpty ? "ws-h dim" : "ws-h"}
                              title={section.header.label}
                              onPointerDown={(event) => workspaceDrag.press(event, host.id, section.header.workspaceID, canDrag)}
                              onClick={() => {
                                // The click a drag's release sends moves; it never folds.
                                if (workspaceDrag.takeClick()) return;
                                props.onToggleWorkspace(host.id, section.header.workspaceID);
                              }}
                            >
                              <span className="fi">{section.header.isFolded || section.header.isEmpty ? <FolderIcon /> : <FolderOpenIcon />}</span>
                              <span className="n">{section.header.label}</span>
                              {/* A herdr-core space says so, "Herdr App" to VoiceOver. */}
                              {isCoreID(section.header.workspaceID) ? (
                                <span className="app" title="Herdr App">
                                  <span aria-hidden="true">App</span>
                                  <span className="vh">Herdr App</span>
                                </span>
                              ) : null}
                              <span className="sp" />
                              {section.header.needsYou ? <i className="ny" /> : null}
                              {/* Folded, the header counts its agents that need you beside the amber dot. */}
                              {section.header.isFolded && section.header.needsYouCount > 0 ? (
                                <span className="nyn" title={`${section.header.needsYouCount} need${section.header.needsYouCount === 1 ? "s" : ""} you`}>
                                  {section.header.needsYouCount}
                                </span>
                              ) : null}
                              <span className="c">{section.header.paneCount}</span>
                            </button>
                            <button
                              className={host.state === "connected" ? "ws-add" : "ws-add off"}
                              title={host.state === "connected" ? `New agent in ${section.header.label}` : `${host.name} is not answering`}
                              aria-label={`New agent in ${section.header.label}`}
                              disabled={host.state !== "connected"}
                              onClick={() => props.onNewAgent({ hostId: host.id, workspaceId: section.header.workspaceID })}
                            >
                              <PlusIcon size={14} />
                            </button>
                          </>
                        )}
                      </div>
                      {section.rows.map((row) => {
                        const key = `${host.id}/${row.paneID}`;
                        return (
                          renameField(props, paneRenameKey(host.id, row.paneID), "pane", row.name) ?? (
                            <Row
                              hostId={host.id}
                              key={key}
                              row={row}
                              rowKey={key}
                              selected={key === selectedKey}
                              shown={props.shownKeys?.has(key) === true}
                              pillKind={props.needsPills?.get(key)}
                              jumpNumber={takeHint(key)}
                              triage={props.triage}
                              pinned={pinnedSet.has(pinKey(host.id, row.paneID))}
                              onSelect={() => props.onSelect(host.id, row.paneID)}
                              onMenu={(x, y) => props.onRowMenu(host.id, row.paneID, x, y)}
                              {...(props.onTogglePin === undefined ? {} : { onTogglePin: () => props.onTogglePin!(host.id, row.paneID) })}
                              {...(props.onSnoozePane === undefined ? {} : { onSnooze: (preset: SnoozePreset) => props.onSnoozePane!(host.id, row.paneID, preset) })}
                              {...(props.onWakePane === undefined ? {} : { onWake: () => props.onWakePane!(host.id, row.paneID) })}
                              {...(props.onSettlePane === undefined ? {} : { onSettle: () => props.onSettlePane!(host.id, row.paneID) })}
                              {...(props.onUnsettlePane === undefined ? {} : { onUnsettle: () => props.onUnsettlePane!(host.id, row.paneID) })}
                            />
                          )
                        );
                      })}
                      {section.hiddenCount > 0 ? (
                        <button className="row more" onClick={() => props.onToggleExpanded(host.id, section.header.workspaceID)}>
                          Show {section.hiddenCount} more
                        </button>
                      ) : null}
                      {section.canShowLess ? (
                        <button className="row more" onClick={() => props.onToggleExpanded(host.id, section.header.workspaceID)}>
                          Show less
                        </button>
                      ) : null}
                    </div>
                  ))}
                </div>
              );
            })}
          </>
        ) : effectiveView === "project" ? (
          <>
            {projectGroups.map((group) => {
              const isFolded = foldedProjects.has(group.key) && !sidebar.isSearching;
              return (
                <div className="grp" key={group.key} data-project-group={group.key}>
                  <GroupHeader
                    title={group.label}
                    count={group.rows.length}
                    needsYou={group.needsYouCount > 0}
                    folded={isFolded}
                    onToggle={() => toggleProjectGroup(group.key)}
                  />
                  {isFolded
                    ? null
                    : group.rows.map(
                        (entry) =>
                          renameField(props, paneRenameKey(entry.hostId, entry.row.paneID), "pane", entry.row.name) ?? (
                            <DesktopRowView
                              key={entry.key}
                              entry={entry}
                              selectedKey={selectedKey}
                              shownKeys={props.shownKeys}
                              needsPills={props.needsPills}
                              jumpNumber={takeHint(entry.key)}
                              place={entry.hostName}
                              pinned={pinnedSet.has(pinKey(entry.hostId, entry.row.paneID))}
                              onSelect={props.onSelect}
                              onRowMenu={props.onRowMenu}
                              {...(props.onTogglePin === undefined ? {} : { onTogglePin: props.onTogglePin })}
                              {...triageRowProps}
                            />
                          ),
                      )}
                </div>
              );
            })}
          </>
        ) : (
          <>
            {sidebar.hosts
              .filter(({ host }) => host.state !== "connected")
              .map(({ host, model }) => {
                const status = hostStatus(host, model !== null);
                return (
                  <Fragment key={host.id}>
                    <div className="host-h" title={hostTitle(host, status, null)}>
                      <span className="mi">
                        <MonitorIcon />
                      </span>
                      <span className="hn">{host.name}</span>
                      <PressureDot host={host} />
                      <span className="hb">
                        {status === null ? null : (
                          <span className="hg">
                            <span className={status.off ? "hs off" : "hs"}>{status.text}</span>
                          </span>
                        )}
                      </span>
                    </div>
                    {/* The not-running note and its hint, as in Projects. */}
                    {host.notRunning === undefined ? null : (
                      <div className="host-note">
                        <span className="nt">{host.notRunning.text}</span>
                        <span className="hint">{host.notRunning.hint}</span>
                      </div>
                    )}
                  </Fragment>
                );
              })}
            {sidebar.priority.map((section) => (
              <div className="grp" key={section.kind}>
                <GroupHeader
                  title={prioritySectionTitle(section.kind)}
                  count={section.count}
                  needsYou={section.kind === "needsYou"}
                  folded={section.isFolded}
                  onToggle={() => props.onToggleSection(section.kind)}
                />
                {section.rows.map(
                  (entry) =>
                    renameField(props, paneRenameKey(entry.hostId, entry.row.paneID), "pane", entry.row.name) ?? (
                      <DesktopRowView
                        key={entry.key}
                        entry={entry}
                        selectedKey={selectedKey}
                        shownKeys={props.shownKeys}
                        needsPills={props.needsPills}
                        jumpNumber={takeHint(entry.key)}
                        pinned={pinnedSet.has(pinKey(entry.hostId, entry.row.paneID))}
                        onSelect={props.onSelect}
                        onRowMenu={props.onRowMenu}
                        {...(props.onTogglePin === undefined ? {} : { onTogglePin: props.onTogglePin })}
                        {...triageRowProps}
                      />
                    ),
                )}
              </div>
            ))}
          </>
        )}
      </div>

      {props.demo || props.updatePill ? (
        <div className="sb-extras">
          {props.demo ? <span className="demo">Demo</span> : null}
          {props.updatePill}
        </div>
      ) : null}
      <div className="sb-foot">
        {/* A real button: Settings in the main window (⌘, too); again, back to the pane. */}
        <button
          className={props.settingsOpen === true ? "sb-set on" : "sb-set"}
          data-settings-button=""
          aria-pressed={props.settingsOpen === true}
          title={`Settings (${props.settingsKey ?? "⌘,"})`}
          onClick={() => props.onOpenSettings?.()}
        >
          <SettingsIcon />
          Settings
        </button>
        {props.onOpenPorts && (
          <button className="ib" title="Listening ports" aria-label="Listening ports" onClick={props.onOpenPorts}><GlobeIcon /></button>
        )}
        {props.onPairPhone && (
          <button className="ib sb-pair" title="Pair iPhone or iPad" onClick={props.onPairPhone} aria-haspopup="dialog">
            <PhoneIcon />
            <span>Pair iPhone or iPad</span>
          </button>
        )}
        {props.onOpenUsage === undefined ? null : (
          <button
            className={props.usageOpen === true ? "sb-usage on" : "sb-usage"}
            data-usage-button=""
            aria-pressed={props.usageOpen === true}
            title={usageTooltip}
            aria-label={usageTooltip}
            onClick={() => props.onOpenUsage?.()}
          >
            <UsageMeter open={props.usageOpen === true} onTooltip={setUsageTooltip} />
          </button>
        )}
      </div>
      {/* The resize rail on the right edge: drag to widen or narrow, double-click for the default. */}
      <div
        className="sb-rail"
        role="separator"
        aria-orientation="vertical"
        aria-label="Resize the sidebar"
        title="Drag to resize the sidebar · double-click for its default width"
        {...width.edge}
        onPointerDown={event => {
          if (event.button !== 0) return;
          // Start the drag at the displayed edge even when the shared hook has a wider default.
          const actual = event.currentTarget.parentElement?.offsetWidth ?? width.width;
          if (actual !== width.width) event.currentTarget.parentElement?.style.setProperty("--sb-w", `${actual}px`);
          setCustomWidth(true);
          width.edge.onPointerDown({
            button: event.button, pointerId: event.pointerId, clientX: event.clientX + width.width - actual,
            currentTarget: event.currentTarget, preventDefault: () => event.preventDefault(), stopPropagation: () => event.stopPropagation(),
          });
        }}
        onDoubleClick={() => {
          width.edge.onDoubleClick();
          setCustomWidth(false);
        }}
      />
    </aside>
  );
}
