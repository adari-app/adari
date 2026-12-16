// Usage opens over the main area. The sidebar and the underlying pane keep their sizes.
import { useCallback, useEffect, useMemo, useRef, useState, type KeyboardEvent as ReactKeyboardEvent } from "react";

import type { HerdrDesktopBridge } from "../../shared/ipc-contract";
import {
  buildRunwayRows,
  clampPercent,
  compactWindowDisplayName,
  computeWindowRunway,
  containsSensitiveIdentifier,
  deduplicateUsageProviders,
  defaultUsageDeckPrefs,
  filterUsageSnapshotByHost,
  formatBurnRate,
  formatCompactDuration,
  formatCompactTokens,
  formatCardWindowLabel,
  formatUsagePercent,
  compareDeckWindows,
  isDeckCandidate,
  maskSensitiveText,
  quotaAccountState,
  quotaVerdict,
  usageAgentKind,
  weekSpend,
  formatUpdatedAndNext,
  formatUsd,
  isPositiveDetailRow,
  isRedundantProviderLabel,
  isSafeCustomCommand,
  isSafeProfileDir,
  providerDisplayName,
  providerIndexMap,
  resolveAccountDisplay,
  resolveAccountNickname,
  resolveDetailRows,
  sortUsageWindows,
  usageAccountProviderKinds,
  usageProviderKinds,
  validateUsageFeedUrl,
  windowKindTag,
  type UsageAccountProviderKind,
  type UsageApiValueSummary,
  type UsageCustomQuotaCommand,
  type UsageDeckPrefs,
  type UsageDeckSnapshot,
  type UsageDiscoveredProfile,
  type UsageExtraProfile,
  type UsageProfileScanDir,
  type UsageProviderKind,
  type UsageProviderPool,
  type UsageProviderSnapshot,
  type UsageRunwayRow,
  type UsageWindow,
  type UsageWindowRunway,
} from "../../shared/usage-quota";
import { AgentGlyph } from "./agent-kind";
import { CopyIcon, UsageIcon, CheckIcon, ChevronDownIcon, ChevronRightIcon, CloseIcon, EyeIcon, PencilIcon, PlusIcon, RefreshIcon, SettingsIcon, SparkIcon } from "../icons";
import { useEscapeOwner } from "./escape-owners";
import { UsageRunwayChart } from "./UsageRunwayChart";

export { formatCardWindowLabel, formatUsagePercent };

export interface UsageModalHostOption {
  readonly id: string;
  readonly name: string;
}

export interface UsageModalProps {
  readonly bridge: Pick<
    HerdrDesktopBridge,
    "usageSnapshot" | "usageFeedUrl" | "setUsageFeedUrl" | "usagePrefs" | "setUsagePrefs" | "onUsageUpdated"
  >;
  readonly hosts?: readonly UsageModalHostOption[];
  onClose(): void;
}

const REFRESH_PRESETS: readonly number[] = [0, 5, 10, 15, 30, 60];
/** The runway lead plus this many ranked rows beside the chart. */
const HERO_ROWS = 5;

function cleanIpcError(error: unknown): string {
  return String(error instanceof Error ? error.message : error).replace(/^Error invoking remote method '[^']+': (Error: )?/, "");
}

export interface AccountRenameEditorState {
  readonly initialDraft: string;
  readonly placeholder: string;
  readonly masked: boolean;
  readonly hasExistingNickname: boolean;
}

export function initAccountRenameEditor(
  nickname: string | undefined,
  fallbackTitle: string,
  hideEmails: boolean,
): AccountRenameEditorState {
  const trimmed = nickname?.trim() ?? "";
  const hasExistingNickname = trimmed !== "";
  const masked = hideEmails && hasExistingNickname && containsSensitiveIdentifier(trimmed);
  if (masked) {
    return {
      initialDraft: "",
      placeholder: maskSensitiveText(trimmed) || fallbackTitle,
      masked: true,
      hasExistingNickname: true,
    };
  }
  if (hasExistingNickname) {
    return {
      initialDraft: trimmed,
      placeholder: fallbackTitle,
      masked: false,
      hasExistingNickname: true,
    };
  }
  return {
    initialDraft: "",
    placeholder: fallbackTitle,
    masked: false,
    hasExistingNickname: false,
  };
}

export function resolveAccountRenameCommit(
  state: AccountRenameEditorState,
  draft: string,
  dirty: boolean,
): { readonly commit: false } | { readonly commit: true; readonly nextName: string } {
  if (!dirty) return { commit: false };
  const trimmed = draft.trim();
  if (state.masked) {
    return trimmed === "" ? { commit: false } : { commit: true, nextName: trimmed };
  }
  if (trimmed === state.initialDraft.trim()) return { commit: false };
  if (!state.hasExistingNickname && trimmed === "") return { commit: false };
  return { commit: true, nextName: trimmed };
}

export function resolveFeedUrlInputState(
  feedUrl: string | null,
  draft: string,
  hideEmails: boolean,
): {
  readonly hiddenSaved: boolean;
  readonly placeholder: string;
  readonly canSave: boolean;
} {
  const hiddenSaved = hideEmails && feedUrl !== null;
  const placeholder = hiddenSaved
    ? "Saved feed URL hidden (enter a new URL to replace)"
    : "https://example.local/usage-v1.json";
  const trimmed = draft.trim();
  const canSave = hiddenSaved ? trimmed !== "" : trimmed !== (feedUrl ?? "");
  return { hiddenSaved, placeholder, canSave };
}

export function shouldSkipFeedSave(
  feedUrl: string | null,
  nextRaw: string | null,
  hideEmails: boolean,
): boolean {
  return nextRaw !== null && hideEmails && feedUrl !== null && nextRaw.trim() === "";
}

export function formatSafeUsageText(text: string, hideEmails: boolean): string {
  return hideEmails ? maskSensitiveText(text) : text;
}

export function formatShortAge(iso: string, nowMs: number): string {
  const ts = Date.parse(iso);
  if (Number.isNaN(ts)) return "";
  const diffSec = Math.max(0, Math.floor((nowMs - ts) / 1_000));
  if (diffSec < 60) return "just now";
  const mins = Math.floor(diffSec / 60);
  if (mins < 60) return `${mins}m ago`;
  const hours = Math.floor(mins / 60);
  if (hours < 48) return `${hours}h ago`;
  const days = Math.floor(hours / 24);
  return `${days}d ago`;
}

/** The Cap ETA cell: "now", "1h 12m", "after reset", "~3h" (no reset known), "n/a". */
export function formatCapEta(runway: UsageWindowRunway): string {
  switch (runway.status) {
    case "capped":
      return "now";
    case "cap_before_reset":
      return runway.capInMs !== undefined && runway.capInMs >= 60_000 ? formatCompactDuration(runway.capInMs) : "< 1m";
    case "safe_through_reset":
      return "after reset";
    case "no_reset":
      return runway.capInMs !== undefined ? `~${formatCompactDuration(runway.capInMs)}` : "n/a";
    default:
      return "n/a";
  }
}

/** The Resets in cell: "2h 40m", "passed", "not started", "n/a". */
export function formatResetsIn(runway: UsageWindowRunway): string {
  if (runway.status === "reset_passed") return "passed";
  if (runway.resetInMs !== undefined) return formatCompactDuration(runway.resetInMs);
  return runway.headline === "Not started" ? "not started" : "n/a";
}

/** The Projected cell: the used percent at reset ("100%+" when it overruns), "n/a" when nothing projects. */
export function formatProjected(runway: UsageWindowRunway): string {
  if (runway.overrun) return "100%+";
  if (runway.projectedUsedPercent === undefined) return "n/a";
  return formatUsagePercent(runway.projectedUsedPercent);
}

/** The Burn cell: observed burn as is, a window average marked "~" (an estimate, not a reading). */
export function formatBurnCell(runway: UsageWindowRunway): string {
  const text = formatBurnRate(runway);
  return runway.burnSource === "average" && text !== "n/a" && text !== "idle" ? `~${text}` : text;
}

/**
 * The flat used bar: square ends, USED from the left in the runway risk colour, a hairline at the share of the window
 * elapsed, a hollow caret at the projected end-of-window level, and a solid end-cap when the projection overruns.
 */
export function RunwayBar({ runway, label }: { readonly runway: UsageWindowRunway; readonly label: string }) {
  const used = Math.max(0, Math.min(100, runway.usedPercent));
  const tick = runway.elapsedFraction;
  const caret = runway.status === "safe_through_reset" ? runway.projectedUsedPercent : undefined;
  return (
    <div
      className={`usage-gauge risk-${runway.risk}`}
      role="meter"
      aria-valuenow={Math.round(used)}
      aria-valuemin={0}
      aria-valuemax={100}
      aria-label={`${label}: ${Math.round(used)}% used, ${runway.headline}`}
      data-usage-gauge={runway.risk}
    >
      <span className="usage-gauge-track">
        <span className="usage-gauge-fill" style={{ width: `${used}%` }} />
      </span>
      {tick !== undefined && tick > 0.01 && tick < 0.99 ? (
        <span className="usage-gauge-tick" style={{ left: `${tick * 100}%` }} title={`${Math.round(tick * 100)}% of the window elapsed`} />
      ) : null}
      {caret !== undefined && Math.abs(caret - used) >= 1 ? (
        <span className="usage-gauge-caret" style={{ left: `${Math.min(100, caret)}%` }} title={`Projected ${Math.round(caret)}% used at reset`} />
      ) : null}
      {runway.overrun ? <span className="usage-gauge-end" title="Projected to cap before the reset" /> : null}
    </div>
  );
}

function RowIdentity({ row, showHost }: { readonly row: UsageRunwayRow; readonly showHost: boolean }) {
  // An account named after its provider ("Codex", "Antigravity (agy)") shows its plan, or nothing, never the name twice.
  const namedAfterProvider = isRedundantProviderLabel(row.accountTitle, row.provider);
  const startsWithProvider = row.accountTitle.trim().toLowerCase().startsWith(`${row.providerName.toLowerCase()} `);
  const account = namedAfterProvider ? (row.planLabel ?? "") : startsWithProvider ? row.accountTitle.slice(row.providerName.length).trim() : row.accountTitle;
  const hostPills =
    row.seenOnHosts !== undefined && row.seenOnHosts.length >= 2
      ? row.seenOnHosts
      : showHost && row.hostLabel !== undefined
        ? [row.hostLabel]
        : [];
  return (
    <span className="usage-ident">
      <AgentGlyph kind={row.provider} size={15} />
      <span className="usage-ident-provider">{row.providerName}</span>
      {account !== "" ? (
        <span className="usage-ident-account" title={account}>
          {account}
        </span>
      ) : null}
      {hostPills.map((host) => (
        <span className="usage-host-badge" key={host} title={host}>
          {host}
        </span>
      ))}
      {row.stale ? <span className="usage-tag stale">Stale</span> : null}
    </span>
  );
}

/** The runway lead and the next tightest windows, each selectable for the burn chart. */
export function RunwayHero({
  rows,
  selectedKey,
  showHost,
  onSelect,
}: {
  readonly rows: readonly UsageRunwayRow[];
  readonly selectedKey: string | null;
  readonly showHost: boolean;
  onSelect(key: string): void;
}) {
  const lead = rows[0];
  if (lead === undefined) {
    return (
      <div className="usage-runway-list" data-usage-runway-hero="empty">
        <div className="usage-runway-empty">No quota windows reported yet. Connect a machine or add an account folder under Accounts.</div>
      </div>
    );
  }
  const rest = rows.slice(1, HERO_ROWS + 1);
  const capping = rows.filter((row) => !row.stale && (row.runway.status === "capped" || row.runway.status === "cap_before_reset")).length;
  return (
    <div className="usage-runway-list" data-usage-runway-hero="">
      <button
        className={`usage-runway-lead risk-${lead.runway.risk}${selectedKey === lead.key ? " on" : ""}`}
        onClick={() => onSelect(lead.key)}
        data-usage-runway-row={lead.key}
      >
        <span className="usage-runway-lead-top">
          <span className="usage-runway-headline">{lead.runway.headline}</span>
          {lead.runway.risk === "watch" ? <span className="usage-risk-tag risk-watch">Watch</span> : null}
          <span className="sp" />
          <span className="usage-runway-used">{formatUsagePercent(lead.runway.usedPercent)}</span>
        </span>
        <span className="usage-runway-lead-who">
          <RowIdentity row={lead} showHost={showHost} />
          <span className="usage-runway-window">{lead.windowName}</span>
        </span>
        <RunwayBar runway={lead.runway} label={`${lead.providerName} ${lead.windowName}`} />
        <span className="usage-runway-facts">
          <span>
            <em>Burn</em> {formatBurnCell(lead.runway)}
          </span>
          <span>
            <em>At reset</em> {formatProjected(lead.runway)}
          </span>
          <span>
            <em>Resets</em> {formatResetsIn(lead.runway)}
          </span>
          {capping > 1 ? (
            <span className="usage-runway-more">
              <em>Capping</em> {capping} windows
            </span>
          ) : null}
        </span>
      </button>
      {rest.length > 0 ? (
        <ol className="usage-runway-rank">
          {rest.map((row, index) => (
            <li key={row.key}>
              <button
                className={`usage-runway-row risk-${row.runway.risk}${selectedKey === row.key ? " on" : ""}${row.stale ? " stale" : ""}`}
                onClick={() => onSelect(row.key)}
                data-usage-runway-row={row.key}
              >
                <span className="usage-runway-rank-n">{index + 2}</span>
                <span className="usage-runway-row-who">
                  <RowIdentity row={row} showHost={showHost} />
                  <span className="usage-runway-window">{row.windowName}</span>
                </span>
                <RunwayBar runway={row.runway} label={`${row.providerName} ${row.windowName}`} />
                <span className={`usage-runway-row-headline risk-${row.runway.risk}`}>{row.runway.headline}</span>
              </button>
            </li>
          ))}
        </ol>
      ) : null}
    </div>
  );
}

/** Every window, ranked by runway, as a 7-column Plex Mono table (cards on narrow widths). */
export function WindowTable({
  rows,
  selectedKey,
  showHost,
  onSelect,
}: {
  readonly rows: readonly UsageRunwayRow[];
  readonly selectedKey: string | null;
  readonly showHost: boolean;
  onSelect(key: string): void;
}) {
  return (
    <div className="usage-table" role="table" aria-label="Quota windows by runway" data-usage-window-table="">
      <div className="usage-table-head" role="row">
        <span role="columnheader">Account / Host</span>
        <span role="columnheader">Window</span>
        <span role="columnheader" className="num">
          Used
        </span>
        <span role="columnheader" className="num">
          Burn
        </span>
        <span role="columnheader" className="num">
          Projected
        </span>
        <span role="columnheader" className="num">
          Cap ETA
        </span>
        <span role="columnheader" className="num">
          Resets in
        </span>
      </div>
      {rows.map((row) => {
        const kindTag = windowKindTag(row.window, row.windowName);
        return (
        <div
          key={row.key}
          role="row"
          tabIndex={-1}
          className={`usage-table-row risk-${row.runway.risk}${selectedKey === row.key ? " on" : ""}${row.stale ? " stale" : ""}`}
          aria-selected={selectedKey === row.key}
          onClick={() => onSelect(row.key)}
          data-usage-window={row.window.id}
          data-usage-window-row={row.key}
        >
          <span role="cell" className="c-who">
            <RowIdentity row={row} showHost={showHost} />
          </span>
          <span role="cell" className="c-win" title={row.windowName}>
            {row.windowName}
            {kindTag ? <span className="usage-kind">{kindTag}</span> : null}
          </span>
          <span role="cell" className="num c-used">
            <span className={`usage-used risk-${row.runway.risk}`}>{formatUsagePercent(row.runway.usedPercent)}</span>
            <RunwayBar runway={row.runway} label={`${row.providerName} ${row.windowName}`} />
          </span>
          <span role="cell" className="num c-burn" data-label="Burn" title={row.runway.burnSource === "average" ? "Average since the window opened" : "From this cycle's readings"}>
            {formatBurnCell(row.runway)}
          </span>
          <span role="cell" className="num c-proj" data-label="Projected">
            {formatProjected(row.runway)}
          </span>
          <span role="cell" className={`num c-eta risk-${row.runway.risk}`} data-label="Cap ETA">
            {formatCapEta(row.runway)}
          </span>
          <span role="cell" className="num c-reset" data-label="Resets in">
            {formatResetsIn(row.runway)}
          </span>
        </div>
        );
      })}
    </div>
  );
}

/** One pool: its accounts' used share side by side, the mean left, and the account to switch to next. */
export function PoolBand({ pool }: { readonly pool: UsageProviderPool }) {
  return (
    <div className="usage-pool" data-usage-pool={pool.provider}>
      <span className="usage-pool-who">
        <AgentGlyph kind={pool.provider} size={15} />
        <span className="usage-pool-name">{providerDisplayName(pool.provider)}</span>
        <span className="usage-pool-meta">
          {pool.accountCount} accounts · {pool.windowLabel}
        </span>
      </span>
      <span className="usage-pool-figure" title={`${pool.totalRemainingPercent}% of ${pool.maxPercent}% left across the pool`}>
        {pool.averageRemainingPercent}% <em>avg left</em>
      </span>
      <span className="usage-pool-bar" aria-label={`${pool.label}: ${pool.averageRemainingPercent}% left on average`}>
        {pool.segments.map((seg) => (
          <span className={`usage-pool-seg risk-${seg.risk ?? "safe"}`} key={seg.accountId} title={`${seg.label}: ${formatUsagePercent(seg.remainingPercent)} left`}>
            <span style={{ width: `${Math.max(0, Math.min(100, 100 - seg.remainingPercent))}%` }} />
          </span>
        ))}
      </span>
      <span className="usage-pool-legend">
        {pool.segments.map((seg) => (
          <span className="usage-pool-item" key={seg.accountId}>
            <span className="usage-pool-item-name" title={seg.label}>
              {seg.label}
            </span>
            <span className={`usage-pool-item-pct risk-${seg.risk ?? "safe"}`}>{formatUsagePercent(seg.remainingPercent)}</span>
          </span>
        ))}
      </span>
      <span className="usage-pool-next">
        {pool.nextAccountLabel !== undefined ? (
          <>
            <em>Next</em> {pool.nextAccountLabel} · {formatUsagePercent(pool.nextAccountRemainingPercent ?? 0)} left
          </>
        ) : (
          <em>Every account is capping</em>
        )}
      </span>
    </div>
  );
}

/** Formats the reset line under a remaining-left bar ("Resets in 2h 40m", "Reset passed", "Not started"). */
export function formatCardResetLine(runway: UsageWindowRunway): string {
  if (runway.status === "reset_passed") return "Reset passed";
  if (runway.resetInMs !== undefined) return `Resets in ${formatCompactDuration(runway.resetInMs)}`;
  return runway.headline === "Not started" ? "Not started" : "No reset time";
}

function QuotaTrack({ win, runway }: { win: UsageWindow; runway: UsageWindowRunway }) {
  const idle = runway.headline === "Not started";
  const elapsed = runway.elapsedFraction ?? win.elapsedFraction;
  const remaining = idle ? 100 : clampPercent(win.remainingPercent);
  return (
    <span className={idle ? "usage-rem-track idle" : "usage-rem-track"} aria-hidden="true">
      <span className="usage-rem-fill" style={{ width: `${remaining}%` }} />
      {!idle && runway.status !== "reset_passed" && elapsed != null && Number.isFinite(elapsed) ? (
        <span className="usage-rem-pace" style={{ left: `${clampPercent((1 - elapsed) * 100)}%` }} />
      ) : null}
    </span>
  );
}

export function RemainingWindowBar({
  win, runway, selected = false, onSelect, providerName = "", hideEmails = false,
}: {
  readonly win: UsageWindow;
  readonly runway: UsageWindowRunway;
  readonly providerName?: string;
  readonly hideEmails?: boolean;
  readonly selected?: boolean;
  onSelect?(): void;
}) {
  const { tone, text } = quotaVerdict(runway);
  const label = formatCardWindowLabel(win, hideEmails);
  const left = `${formatUsagePercent(win.remainingPercent)} left`;
  const resetText = runway.headline === "Not started" ? "Starts on first use" : formatCardResetLine(runway);
  return (
    <button
      type="button"
      className={`usage-rem-row tone-${tone}${selected ? " selected" : ""}`}
      onClick={onSelect}
      aria-label={[`${providerName} ${label}`.trim(), left, resetText, text].filter(Boolean).join(", ")}
      aria-expanded={selected}
      data-usage-rem-window={win.id}
      data-usage-rem-tone={tone}
    >
      <span className="usage-rem-head">
        <span className="usage-rem-label" title={label}>{label}</span>
        <span className="usage-rem-pct">{left}</span>
      </span>
      <QuotaTrack win={win} runway={runway} />
      <span className="usage-rem-sub">
        <span>{resetText}</span>
        {text && <span className="usage-verdict">{text}</span>}
      </span>
    </button>
  );
}

function MachineBadge({ hosts }: { hosts: readonly string[] }) {
  if (!hosts.length) return null;
  if (hosts.length === 1) return <span className="usage-machine" title={hosts[0]}>{hosts[0]}</span>;
  const macs = hosts.every(name => /\bmac(?:book|os)?\b|\bimac\b/i.test(name));
  return (
    <span className="usage-machine dedup" title={hosts.join(", ")}>
      <svg width="12" height="12" viewBox="0 0 16 16" fill="none" stroke="currentColor" strokeLinejoin="round" aria-hidden="true">
        <path d="M1 5l7-3 7 3-7 3zM1 8l7 3 7-3M1 11l7 3 7-3" />
      </svg>
      {hosts.length} {macs ? "Macs" : "machines"} · deduped
    </span>
  );
}

function SignIn({ kind, name }: { kind: string; name: string }) {
  const command = new Map([
    ["cursor", "cursor-agent login"], ["claude", "claude auth login"], ["codex", "codex login"],
    ["agy", "agy"], ["grok", "grok"], ["opencode", "opencode auth login"],
  ]).get(kind);
  const [copied, setCopied] = useState(false);
  useEffect(() => {
    if (!copied) return;
    const timer = setTimeout(() => setCopied(false), 1500);
    return () => clearTimeout(timer);
  }, [copied]);
  return (
    <div className="usage-sign-in">
      Sign in to {name} on this machine, then refresh to see your limits.
      {command && (
        <div className="usage-command">
          <code>{command}</code>
          <button className="ib" aria-label={copied ? "Copied" : "Copy login command"} onClick={() => {
            window.herdrDesktop.copyText(command);
            setCopied(true);
          }}>{copied ? <CheckIcon /> : <CopyIcon />}</button>
        </div>
      )}
      <div className="usage-unread">{kind === "cursor" ? "Monthly" : "Quota"}<span>not read yet</span></div>
    </div>
  );
}

export function AccountCard({
  provider,
  indexInProvider,
  prefs,
  nowMs,
  showHostBadge,
  selectedWindowKey,
  onSelectWindow,
  onRename,
  onHide,
  onRetry,
}: {
  readonly provider: UsageProviderSnapshot;
  readonly indexInProvider: number;
  readonly prefs: UsageDeckPrefs;
  readonly nowMs: number;
  readonly showHostBadge: boolean;
  readonly selectedWindowKey?: string | null;
  onSelectWindow?(windowKey: string): void;
  onRename(accountId: string, nextName: string): void;
  onHide?(provider: UsageProviderSnapshot): void;
  onRetry?(): void;
}) {
  // Size each card to its content. The grid puts the next ranked card in the first free column.
  const cardRef = useRef<HTMLElement>(null);
  useEffect(() => {
    const card = cardRef.current;
    if (!card) return;
    const observer = new ResizeObserver(([entry]) => {
      const height = entry?.borderBoxSize[0]?.blockSize;
      if (height) card.style.gridRowEnd = `span ${Math.ceil(height) + 16}`;
    });
    observer.observe(card, { box: "border-box" });
    return () => observer.disconnect();
  }, []);
  const display = useMemo(() => resolveAccountDisplay(provider, indexInProvider, prefs), [provider, indexInProvider, prefs]);
  const [editing, setEditing] = useState(false);
  const [renameState, setRenameState] = useState<AccountRenameEditorState | null>(null);
  const [draft, setDraft] = useState("");
  const [draftDirty, setDraftDirty] = useState(false);
  const renameHandledRef = useRef(false);
  const kind = usageAgentKind(provider);
  const providerName = kind === "opencode" ? "OpenCode" : providerDisplayName(provider.provider);
  const safe = (value: string) => formatSafeUsageText(value, prefs.hideEmails);
  const state = quotaAccountState(provider);
  const signedOut = state === "sign in";
  const email = provider.accountEmail?.trim();
  const account = email && /^[^@\s]+@[^@\s]+$/.test(email)
    ? prefs.hideEmails ? email.slice(0, 1) + "•••" + email.slice(email.indexOf("@")) : email
    : display.subtitle;
  const nickname = resolveAccountNickname(provider, prefs.accountNicknames);
  const showTitle = !signedOut && !account && !isRedundantProviderLabel(display.title, provider.provider) && display.title !== providerName;
  const accountName = nickname ? safe(nickname) : showTitle ? display.title : "";
  const identity = [...new Set([accountName, account].filter(Boolean))].join(" · ");

  const startRename = () => {
    const next = initAccountRenameEditor(nickname, providerName, prefs.hideEmails);
    renameHandledRef.current = false;
    setRenameState(next);
    setDraft(next.initialDraft);
    setDraftDirty(false);
    setEditing(true);
  };

  const cancelRename = () => {
    renameHandledRef.current = true;
    setEditing(false);
    setRenameState(null);
    setDraftDirty(false);
  };

  const commitRename = () => {
    if (renameHandledRef.current) return;
    renameHandledRef.current = true;
    const active = renameState ?? initAccountRenameEditor(nickname, providerName, prefs.hideEmails);
    const result = resolveAccountRenameCommit(active, draft, draftDirty);
    setEditing(false);
    setRenameState(null);
    setDraftDirty(false);
    if (result.commit) onRename(provider.id, result.nextName);
  };

  const clearRename = () => {
    if (renameHandledRef.current) return;
    renameHandledRef.current = true;
    const hadNickname = (renameState?.hasExistingNickname ?? false) || nickname !== undefined;
    setEditing(false);
    setRenameState(null);
    setDraftDirty(false);
    if (hadNickname) onRename(provider.id, "");
  };

  const detailRows = useMemo(() => resolveDetailRows(provider), [provider]);
  const orderedWindows = useMemo(
    () => (provider.provider === "agy" ? sortUsageWindows(provider.windows) : provider.windows),
    [provider.provider, provider.windows],
  );
  const windowsWithRunway = useMemo(() => {
    const seen = new Set<string>();
    return orderedWindows.map((win, idx) => {
      const base = `${provider.id}::${win.id}`;
      const key = seen.has(base) ? `${base}::${idx}` : base;
      seen.add(base);
      return { win, key, runway: computeWindowRunway(win, nowMs) };
    });
  }, [provider.id, orderedWindows, nowMs]);

  const machine = provider.hostLabel ?? provider.hostId;
  const hosts = provider.seenOnHosts?.length ? provider.seenOnHosts : showHostBadge && machine ? [machine] : [];

  const footerSpend = useMemo(() => {
    if (provider.todayUsd !== undefined || provider.thirtyDaysUsd !== undefined) {
      const parts: string[] = [];
      if (provider.todayUsd !== undefined) parts.push(`Today ${formatUsd(provider.todayUsd, provider.todayUsd >= 1_000)}`);
      if (provider.thirtyDaysUsd !== undefined) parts.push(`30d ${formatUsd(provider.thirtyDaysUsd, provider.thirtyDaysUsd >= 1_000)}`);
      return parts.join(" · ");
    }
    if (provider.tokens30d !== undefined && provider.tokens30d > 0) {
      return `30d ${formatCompactTokens(provider.tokens30d).replace(" tok", "")}`;
    }
    return "";
  }, [provider.todayUsd, provider.thirtyDaysUsd, provider.tokens30d]);

  const footerAge = formatShortAge(provider.dataUpdatedAt ?? provider.checkedAt, nowMs);
  const showMessage = !state && (provider.windows.length === 0 || provider.stale || provider.status !== "ok");

  return (
    <article
      ref={cardRef}
      className={`usage-account${signedOut ? " signed-out" : ""}${provider.stale === true ? " stale" : ""}${provider.status === "error" ? " has-error" : ""}`}
      data-usage-provider={provider.id}
    >
      <div className="usage-account-id">
        <AgentGlyph kind={kind} size={18} />
        <span className="usage-account-title">{providerName}</span>
        {display.planLabel && !signedOut && state === null && <span className="usage-tag usage-plan">{safe(display.planLabel)}</span>}
        {signedOut ? <span className="usage-machine">Not signed in</span> : <MachineBadge hosts={hosts.map(safe)} />}
      </div>
      <div className="usage-account-line">
        {editing ? (
          <span
            className="usage-rename-row"
            onBlur={(e) => {
              if (!e.currentTarget.contains(e.relatedTarget as Node | null)) {
                commitRename();
              }
            }}
          >
            <input
              className="usage-rename-input"
              value={draft}
              autoFocus
              maxLength={80}
              placeholder={renameState?.placeholder ?? providerName}
              aria-label={renameState?.masked ? "Replace hidden nickname" : "Account nickname"}
              onChange={(e) => {
                setDraft(e.target.value);
                setDraftDirty(true);
              }}
              onKeyDown={(e) => {
                if (e.key === "Enter") {
                  e.preventDefault();
                  commitRename();
                } else if (e.key === "Escape") {
                  e.preventDefault();
                  e.stopPropagation();
                  cancelRename();
                }
              }}
              data-usage-rename-input={provider.id}
            />
            <button
              type="button"
              className="usage-icon-btn"
              onMouseDown={(e) => e.preventDefault()}
              onClick={commitRename}
              title="Save nickname"
              data-usage-rename-save={provider.id}
            >
              <CheckIcon size={12} />
            </button>
            {renameState?.hasExistingNickname ? (
              <button
                type="button"
                className="usage-icon-btn"
                onMouseDown={(e) => e.preventDefault()}
                onClick={clearRename}
                title="Clear nickname"
                aria-label="Clear nickname"
                data-usage-rename-clear={provider.id}
              >
                <CloseIcon size={12} />
              </button>
            ) : null}
          </span>
        ) : (
          <>
            {state === "pay as you go" ? <span>Pay as you go · no quota windows</span> : (
              <>
                {identity && <span className="usage-account-sub" title={identity}>{identity}</span>}
                {signedOut && <MachineBadge hosts={hosts.map(safe)} />}
                {footerAge && <span className="usage-account-foot-age">{identity || (signedOut && hosts.length > 0) ? "· " : ""}read {footerAge}</span>}
              </>
            )}
            {provider.stale && <span className="usage-tag stale">Stale</span>}
            {!signedOut && provider.status !== "ok" && <span className="usage-tag">{provider.status === "error" ? "Error" : "Unavailable"}</span>}
          </>
        )}
        {!editing ? (
          <span className="usage-card-actions">
            <button className="usage-rename-trigger" onClick={startRename} title="Rename account" data-usage-rename={provider.id}>
              <PencilIcon size={11} />
            </button>
            {onHide !== undefined ? (
              <button
                className="usage-rename-trigger"
                onClick={() => onHide(provider)}
                title="Hide account"
                data-usage-hide={provider.id}
              >
                <EyeIcon size={11} />
              </button>
            ) : null}
          </span>
        ) : null}
      </div>
      {signedOut && <SignIn kind={kind} name={providerName} />}
      {showMessage && provider.message ? (
        <div className={provider.status === "error" ? "usage-message error" : "usage-message"}>
          <span>{safe(provider.message)}</span>
          {provider.status === "error" && onRetry !== undefined ? (
            <button type="button" className="usage-retry-btn" onClick={onRetry}>
              Retry
            </button>
          ) : null}
        </div>
      ) : null}

      {windowsWithRunway.length > 0 ? (
        <div className="usage-card-bars" data-usage-account-windows={provider.id}>
          {windowsWithRunway.map(({ win, key, runway }) => (
            <RemainingWindowBar
              key={key}
              win={win}
              providerName={providerName}
              hideEmails={prefs.hideEmails}
              runway={runway}
              selected={selectedWindowKey === key}
              onSelect={onSelectWindow !== undefined ? () => onSelectWindow(key) : undefined}
            />
          ))}
        </div>
      ) : null}

      {detailRows.length > 0 ? (
        <div className="usage-detail-rows" data-usage-detail-rows={provider.id}>
          {detailRows.map((row) => (
            <span className="usage-detail-row" key={`${row.label}:${row.value}`}>
              <span className="usage-detail-label">{safe(row.label)}</span>
              <span className={isPositiveDetailRow(row) ? "usage-detail-value positive" : "usage-detail-value"}>{safe(row.value)}</span>
            </span>
          ))}
        </div>
      ) : null}

      {footerSpend && (
        <div className="usage-account-foot" data-usage-card-foot={provider.id}>
          <span className="usage-account-foot-spend" title={footerSpend}>{footerSpend}</span>
        </div>
      )}
    </article>
  );
}

/** Spend at list price, secondary: per provider today, yesterday, 30 days and tokens, plus the daily columns. */
export function SpendLedger({ summary }: { readonly summary: UsageApiValueSummary }) {
  const days = summary.dailyTrend.slice(-30);
  const peak = days.reduce((max, day) => Math.max(max, Number.isFinite(day.totalUsd) ? day.totalUsd : 0), 0);
  const hasSpend = summary.total30dUsd > 0 || summary.todayUsd > 0;
  return (
    <section className="usage-section" data-usage-api-value="">
      <div className="usage-section-head">
        <span className="usage-kicker">Spend at list price</span>
        <span className="usage-section-meta">
          30 days {formatUsd(summary.total30dUsd, summary.total30dUsd >= 10_000)}
          {summary.cacheSavingsUsd !== undefined && summary.cacheSavingsUsd > 0 ? ` · cache saved ${formatUsd(summary.cacheSavingsUsd, summary.cacheSavingsUsd >= 10_000)}` : ""}
        </span>
      </div>
      {!hasSpend ? (
        <div className="usage-runway-empty">No token spend recorded yet. It appears as Claude, Codex, Antigravity, Grok or Cursor run.</div>
      ) : (
        <div className="usage-spend">
          <div className="usage-spend-table" role="table" aria-label="Spend by provider">
            <div className="usage-spend-row head" role="row">
              <span role="columnheader">Provider</span>
              <span role="columnheader" className="num">
                Today
              </span>
              <span role="columnheader" className="num">
                Yesterday
              </span>
              <span role="columnheader" className="num">
                30 days
              </span>
              <span role="columnheader" className="num">
                Tokens
              </span>
            </div>
            {summary.byProvider.map((row) => (
              <div className="usage-spend-row" role="row" key={row.provider}>
                <span role="cell" className="usage-spend-name">
                  <AgentGlyph kind={row.provider} size={15} />
                  {row.label}
                </span>
                <span role="cell" className="num">
                  {formatUsd(row.todayUsd, row.todayUsd >= 10_000)}
                </span>
                <span role="cell" className="num">
                  {formatUsd(row.yesterdayUsd, row.yesterdayUsd >= 10_000)}
                </span>
                <span role="cell" className="num">
                  {formatUsd(row.thirtyDaysUsd, row.thirtyDaysUsd >= 10_000)}
                </span>
                <span role="cell" className="num">
                  {row.tokens30d > 0 ? formatCompactTokens(row.tokens30d).replace(" tok", "") : "0"}
                </span>
              </div>
            ))}
            <div className="usage-spend-row total" role="row">
              <span role="cell">Total</span>
              <span role="cell" className="num">
                {formatUsd(summary.todayUsd, summary.todayUsd >= 10_000)}
              </span>
              <span role="cell" className="num">
                {formatUsd(summary.yesterdayUsd, summary.yesterdayUsd >= 10_000)}
              </span>
              <span role="cell" className="num">
                {formatUsd(summary.total30dUsd, summary.total30dUsd >= 10_000)}
              </span>
              <span role="cell" className="num">
                {summary.totalTokens30d > 0 ? formatCompactTokens(summary.totalTokens30d).replace(" tok", "") : "0"}
              </span>
            </div>
          </div>
          {days.length > 0 ? (
            <div className="usage-spend-days" aria-label={`Daily spend, last ${days.length} days, peak ${formatUsd(peak)}`}>
              <span className="usage-spend-days-peak">{formatUsd(peak, peak >= 10_000)}</span>
              <span className="usage-spend-cols">
                {days.map((day) => (
                  <span
                    key={day.date}
                    className="usage-spend-col"
                    style={{ height: `${peak > 0 ? Math.max(day.totalUsd > 0 ? 4 : 0, (day.totalUsd / peak) * 100) : 0}%` }}
                    title={`${day.date}: ${formatUsd(day.totalUsd)}`}
                  />
                ))}
              </span>
              <span className="usage-spend-days-axis">
                <span>{days[0]!.date.slice(5)}</span>
                <span>{days[days.length - 1]!.date.slice(5)}</span>
              </span>
            </div>
          ) : null}
        </div>
      )}
    </section>
  );
}

export function UsageSummary({ summary, checkedAt, lead, onSelect, hideEmails }: {
  summary: UsageApiValueSummary;
  checkedAt: string;
  lead: UsageRunwayRow | null;
  onSelect(key: string): void;
  hideEmails?: boolean;
}) {
  const days = weekSpend(summary, checkedAt);
  const peak = Math.max(...days);
  const shares = summary.byProvider.filter(p => p.thirtyDaysUsd > 0);
  const verdict = lead && quotaVerdict(lead.runway);
  const leadWindowLabel = lead
    ? hideEmails !== undefined
      ? formatCardWindowLabel(lead.window, hideEmails)
      : compactWindowDisplayName(lead.windowName, lead.window.windowKind)
    : "";
  const money = (usd: number) => formatUsd(usd, usd >= 10_000);
  return (
    <section className="usage-summary-strip" data-usage-summary-strip="" aria-label="Usage summary">
      <div className="usage-cell">
        Today<strong>{money(summary.todayUsd)}</strong>
        <small>API-equivalent</small>
      </div>
      <div className="usage-cell">
        7 days<strong>{money(days.reduce((sum, day) => sum + day, 0))}</strong>
        <span className="usage-spark" role="img" aria-label={`Daily spend through today, ${days.map(money).join(", ")}`}>
          {days.map((cost, day) => <i key={day} title={money(cost)} style={{ height: peak ? Math.max(1, cost / peak * 16) : 1 }} />)}
        </span>
      </div>
      <div className="usage-cell">
        30 days<strong>{money(summary.total30dUsd)}</strong>
        <span className="usage-share">
          {shares.map(p => <i key={p.provider} title={`${p.label} ${money(p.thirtyDaysUsd)}`} style={{ flex: p.thirtyDaysUsd }} />)}
        </span>
        <small className="usage-share-labels">
          {shares.slice(0, 3).map(p => <span key={p.provider}>{p.label} {Math.round(100 * p.thirtyDaysUsd / summary.total30dUsd)}%</span>)}
        </small>
      </div>
      {lead && verdict ? (
        <button className={`usage-cell usage-first tone-${verdict.tone}`} onClick={() => onSelect(lead.key)} data-usage-tightest-callout="">
          Runs out first
          <strong><span>{lead.providerName} {leadWindowLabel}</span>
            <span className="usage-verdict">{verdict.text || "Pace unknown"}</span>
          </strong>
          <QuotaTrack win={lead.window} runway={lead.runway} />
          <small>{formatUsagePercent(lead.window.remainingPercent)} left · {formatCardResetLine(lead.runway)}</small>
        </button>
      ) : (
        <div className="usage-cell">Runs out first<small>No active windows</small></div>
      )}
    </section>
  );
}

function isTypingTarget(target: EventTarget | null): boolean {
  const el = target as { tagName?: string; isContentEditable?: boolean } | null;
  if (el === null || typeof el !== "object") return false;
  const tag = (el.tagName ?? "").toUpperCase();
  return tag === "INPUT" || tag === "TEXTAREA" || tag === "SELECT" || el.isContentEditable === true;
}

export function UsageModal({ bridge, hosts = [], onClose }: UsageModalProps) {
  useEscapeOwner();

  const [snapshot, setSnapshot] = useState<UsageDeckSnapshot | null>(null);
  const [prefs, setPrefs] = useState<UsageDeckPrefs>(() => ({ ...defaultUsageDeckPrefs(), hideEmails: true }));
  const [refreshing, setRefreshing] = useState(false);
  const [discovering, setDiscovering] = useState(false);
  const [discoveryRan, setDiscoveryRan] = useState(false);
  const [initialLoaded, setInitialLoaded] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const [drawerOpen, setDrawerOpen] = useState(false);
  const [advancedOpen, setAdvancedOpen] = useState(false);
  const [burnOpen, setBurnOpen] = useState(false);
  const [spendOpen, setSpendOpen] = useState(false);

  const [selectedHostId, setSelectedHostId] = useState<string | null>(null);
  const [selectedProviderKind, setSelectedProviderKind] = useState<UsageProviderKind | null>(null);
  const [sortMode, setSortMode] = useState<"tightest" | "provider">("tightest");
  const [selectedKey, setSelectedKey] = useState<string | null>(null);

  const [customRefreshDraft, setCustomRefreshDraft] = useState("");

  const [scanProvider, setScanProvider] = useState<UsageAccountProviderKind>("claude");
  const [scanHostId, setScanHostId] = useState("");
  const [scanParentDir, setScanParentDir] = useState("");
  const [scanError, setScanError] = useState<string | null>(null);

  const [newProfileProvider, setNewProfileProvider] = useState<UsageAccountProviderKind>("claude");
  const [newProfileHostId, setNewProfileHostId] = useState("");
  const [newProfileLabel, setNewProfileLabel] = useState("");
  const [newProfileDir, setNewProfileDir] = useState("");
  const [profileError, setProfileError] = useState<string | null>(null);

  const [cmdProvider, setCmdProvider] = useState<"" | UsageAccountProviderKind>("");
  const [cmdHostId, setCmdHostId] = useState("");
  const [cmdLabel, setCmdLabel] = useState("");
  const [cmdDraft, setCmdDraft] = useState("");
  const [cmdError, setCmdError] = useState<string | null>(null);

  const [feedDraft, setFeedDraft] = useState("");
  const [feedError, setFeedError] = useState<string | null>(null);
  const [savingFeed, setSavingFeed] = useState(false);

  const [nowMs, setNowMs] = useState(() => Date.now());
  const dialogRef = useRef<HTMLDivElement | null>(null);
  const prefsRef = useRef(prefs);
  prefsRef.current = prefs;
  const loadSeq = useRef(0);

  const loadSnapshot = useCallback(
    (force: boolean, discoverProfiles = false) => {
      if (typeof bridge.usageSnapshot !== "function") {
        setInitialLoaded(true);
        setRefreshing(false);
        setDiscovering(false);
        setError("Usage snapshots are not available in this build.");
        return;
      }
      const seq = ++loadSeq.current;
      setRefreshing(true);
      if (discoverProfiles) setDiscovering(true);
      setError(null);
      void bridge.usageSnapshot({ force, ...(discoverProfiles ? { discoverProfiles: true } : {}) }).then(
        (next) => {
          // A newer request owns the screen: an older answer never paints over it.
          if (seq !== loadSeq.current) return;
          setSnapshot(next);
          setNowMs(Date.now());
          setRefreshing(false);
          if (discoverProfiles) {
            setDiscovering(false);
            setDiscoveryRan(true);
          }
          setInitialLoaded(true);
        },
        (failure: unknown) => {
          if (seq !== loadSeq.current) return;
          setError(cleanIpcError(failure));
          setRefreshing(false);
          if (discoverProfiles) setDiscovering(false);
          setInitialLoaded(true);
        },
      );
    },
    [bridge],
  );

  const persistPrefs = useCallback(
    async (patch: Partial<UsageDeckPrefs>, refreshAfter = false): Promise<void> => {
      const snapshotBefore = prefsRef.current;
      setPrefs((prev) => ({
        ...prev,
        ...patch,
        enabledProviders: patch.enabledProviders ? { ...prev.enabledProviders, ...patch.enabledProviders } : prev.enabledProviders,
      }));
      if (typeof bridge.setUsagePrefs === "function") {
        try {
          const saved = await bridge.setUsagePrefs(patch);
          setPrefs(saved);
          setFeedDraft(saved.hideEmails ? "" : (saved.feedUrl ?? ""));
        } catch (failure: unknown) {
          setPrefs(snapshotBefore);
          if (patch.hideEmails !== undefined) {
            setFeedDraft(snapshotBefore.hideEmails ? "" : (snapshotBefore.feedUrl ?? ""));
          }
          if (patch.feedUrl !== undefined) setFeedError(cleanIpcError(failure));
          else setError(`Could not save: ${cleanIpcError(failure)}`);
          return;
        }
      } else if (patch.feedUrl !== undefined && typeof bridge.setUsageFeedUrl === "function") {
        try {
          const stored = await bridge.setUsageFeedUrl(patch.feedUrl);
          setPrefs((prev) => ({ ...prev, feedUrl: stored }));
          setFeedDraft(snapshotBefore.hideEmails ? "" : (stored ?? ""));
        } catch (failure: unknown) {
          setPrefs(snapshotBefore);
          setFeedError(cleanIpcError(failure));
          return;
        }
      }
      if (refreshAfter) loadSnapshot(true);
    },
    [bridge, loadSnapshot],
  );

  useEffect(() => {
    let cancelled = false;
    if (typeof bridge.usagePrefs === "function") {
      void bridge.usagePrefs().then(
        (loaded) => {
          if (cancelled) return;
          setPrefs(loaded);
          setFeedDraft(loaded.hideEmails ? "" : (loaded.feedUrl ?? ""));
          if (!REFRESH_PRESETS.includes(loaded.autoRefreshMinutes)) {
            setCustomRefreshDraft(String(loaded.autoRefreshMinutes));
          }
        },
        () => undefined,
      );
    } else if (typeof bridge.usageFeedUrl === "function") {
      void bridge.usageFeedUrl().then(
        (url) => {
          if (cancelled) return;
          setPrefs((prev) => {
            setFeedDraft(prev.hideEmails ? "" : (url ?? ""));
            return { ...prev, feedUrl: url };
          });
        },
        () => undefined,
      );
    }

    // Cache-first open: paint the kept snapshot at once, then check its age and refresh quietly.
    if (typeof bridge.usageSnapshot === "function") {
      void bridge
        .usageSnapshot({ cachedOnly: true })
        .then(
          (cached) => {
            if (cancelled) return;
            if (cached.providers.length > 0) {
              setSnapshot(cached);
              setInitialLoaded(true);
              setNowMs(Date.now());
            }
          },
          () => undefined,
        )
        .finally(() => {
          if (!cancelled) loadSnapshot(false);
        });
    } else {
      loadSnapshot(false);
    }

    return () => {
      cancelled = true;
    };
  }, [bridge, loadSnapshot]);

  useEffect(() => {
    if (typeof bridge.onUsageUpdated !== "function") return;
    return bridge.onUsageUpdated((next) => {
      setSnapshot(next);
      setNowMs(Date.now());
    });
  }, [bridge]);

  useEffect(() => {
    const timer = setInterval(() => setNowMs(Date.now()), 30_000);
    return () => clearInterval(timer);
  }, []);

  useEffect(() => {
    dialogRef.current?.focus({ preventScroll: true });
  }, []);

  const hasScanProgress = snapshot?.scanProgress !== undefined;
  const partialAutoRefreshCountRef = useRef(0);
  useEffect(() => {
    if (!hasScanProgress) {
      partialAutoRefreshCountRef.current = 0;
      return;
    }
    if (refreshing || partialAutoRefreshCountRef.current >= 3) return;
    const timer = setTimeout(() => {
      partialAutoRefreshCountRef.current += 1;
      loadSnapshot(true);
    }, 6_000);
    return () => clearTimeout(timer);
  }, [hasScanProgress, refreshing, loadSnapshot]);

  const discoveredHosts = useMemo(() => {
    const map = new Map<string, string>();
    for (const h of hosts) {
      map.set(h.id, h.name);
    }
    for (const p of snapshot?.providers ?? []) {
      if (p.hostId !== undefined && p.hostId !== "" && !map.has(p.hostId)) {
        map.set(p.hostId, p.hostLabel ?? p.hostId);
      }
    }
    return Array.from(map.entries()).map(([id, name]) => ({ id, name }));
  }, [hosts, snapshot]);

  useEffect(() => {
    if (selectedHostId !== null && !discoveredHosts.some(h => h.id === selectedHostId)) setSelectedHostId(null);
  }, [selectedHostId, discoveredHosts]);

  const allSnapshotProviders = useMemo(() => snapshot?.providers ?? [], [snapshot]);
  const dedupedAllProviders = useMemo(() => deduplicateUsageProviders(allSnapshotProviders), [allSnapshotProviders]);
  const indexMap = useMemo(
    () => providerIndexMap(selectedHostId === null ? dedupedAllProviders : allSnapshotProviders),
    [selectedHostId, dedupedAllProviders, allSnapshotProviders],
  );
  const filteredSnapshot = useMemo(
    () => (snapshot !== null ? filterUsageSnapshotByHost(snapshot, selectedHostId, prefs, nowMs) : null),
    [snapshot, selectedHostId, prefs, nowMs],
  );
  const hostVisibleProviders = useMemo(() => filteredSnapshot?.providers ?? [], [filteredSnapshot]);

  const providerCounts = useMemo(() => {
    const counts = new Map<UsageProviderKind, number>();
    for (const p of hostVisibleProviders) {
      counts.set(p.provider, (counts.get(p.provider) ?? 0) + 1);
    }
    return counts;
  }, [hostVisibleProviders]);

  const availableProviderKinds = useMemo(
    () => usageProviderKinds.filter((kind) => (providerCounts.get(kind) ?? 0) > 0),
    [providerCounts],
  );

  useEffect(() => {
    if (selectedProviderKind !== null && !availableProviderKinds.includes(selectedProviderKind)) {
      setSelectedProviderKind(null);
    }
  }, [selectedProviderKind, availableProviderKinds]);

  const visibleProviders = useMemo(
    () =>
      selectedProviderKind === null
        ? hostVisibleProviders
        : hostVisibleProviders.filter((p) => p.provider === selectedProviderKind),
    [hostVisibleProviders, selectedProviderKind],
  );

  const apiValue = filteredSnapshot?.apiValue ?? null;
  const pools = useMemo(
    () =>
      selectedProviderKind === null
        ? (filteredSnapshot?.pools ?? [])
        : (filteredSnapshot?.pools ?? []).filter((pool) => pool.provider === selectedProviderKind),
    [filteredSnapshot, selectedProviderKind],
  );
  const hostRows = useMemo(
    () => buildRunwayRows(hostVisibleProviders, prefs, nowMs, indexMap).sort(compareDeckWindows),
    [hostVisibleProviders, prefs, nowMs, indexMap],
  );
  const runwayRows = useMemo(
    () => selectedProviderKind ? hostRows.filter(row => row.provider === selectedProviderKind) : hostRows,
    [hostRows, selectedProviderKind],
  );

  const sortedProviders = useMemo(() => {
    const list = [...visibleProviders];
    if (sortMode === "provider") {
      const order = new Map(usageProviderKinds.map((k, idx) => [k, idx]));
      return list.sort((a, b) => {
        const provDiff = (order.get(a.provider) ?? 99) - (order.get(b.provider) ?? 99);
        if (provDiff !== 0) return provDiff;
        return a.label.localeCompare(b.label);
      });
    }
    const rankByProvider = new Map<string, number>();
    runwayRows.forEach((row, idx) => {
      if (!rankByProvider.has(row.providerId)) rankByProvider.set(row.providerId, idx);
    });
    return list.sort((a, b) => {
      const rankA = rankByProvider.get(a.id) ?? Number.MAX_SAFE_INTEGER;
      const rankB = rankByProvider.get(b.id) ?? Number.MAX_SAFE_INTEGER;
      if (rankA !== rankB) return rankA - rankB;
      return a.label.localeCompare(b.label);
    });
  }, [visibleProviders, sortMode, runwayRows]);

  const activeKey = runwayRows.some((row) => row.key === selectedKey) ? selectedKey : (runwayRows[0]?.key ?? null);
  const activeRow = runwayRows.find((row) => row.key === activeKey) ?? null;
  const leadRow = hostRows.find(isDeckCandidate) ?? null;
  const discoveredProfiles = useMemo(() => snapshot?.discoveredProfiles ?? [], [snapshot]);

  const selectWindowForBurn = (windowKey: string) => {
    if (selectedProviderKind && leadRow?.key === windowKey && leadRow.provider !== selectedProviderKind) setSelectedProviderKind(null);
    if (burnOpen && activeKey === windowKey) {
      setBurnOpen(false);
    } else {
      setSelectedKey(windowKey);
      setBurnOpen(true);
    }
  };

  useEffect(() => {
    if (burnOpen) dialogRef.current?.querySelector(".usage-burn-drawer")?.scrollIntoView({ block: "nearest" });
  }, [burnOpen, activeKey]);

  const isDiscoveredProfileEnabled = (profile: UsageDiscoveredProfile): boolean =>
    prefs.extraProfiles.some(
      (ep) =>
        ep.provider === profile.provider &&
        ep.configDir === profile.configDir &&
        (ep.hostId === undefined || ep.hostId === "" || ep.hostId === profile.hostId),
    );

  const toggleDiscoveredProfile = (profile: UsageDiscoveredProfile) => {
    const enabled = isDiscoveredProfileEnabled(profile);
    if (enabled) {
      const next = prefs.extraProfiles.filter(
        (ep) =>
          !(
            ep.provider === profile.provider &&
            ep.configDir === profile.configDir &&
            (ep.hostId === undefined || ep.hostId === "" || ep.hostId === profile.hostId)
          ),
      );
      void persistPrefs({ extraProfiles: next }, true);
    } else {
      const nextProfile: UsageExtraProfile = {
        id: `${profile.provider}-${Date.now().toString(36)}-${Math.random().toString(36).slice(2, 6)}`,
        provider: profile.provider,
        label: profile.label,
        configDir: profile.configDir,
        hostId: profile.hostId,
      };
      void persistPrefs({ extraProfiles: [...prefs.extraProfiles, nextProfile] }, true);
    }
  };

  const saveFeed = async (nextRaw: string | null): Promise<void> => {
    if (shouldSkipFeedSave(prefs.feedUrl, nextRaw, prefs.hideEmails)) {
      return;
    }
    const check = validateUsageFeedUrl(nextRaw);
    if (!check.ok) {
      setFeedError(check.reason);
      return;
    }
    setSavingFeed(true);
    setFeedError(null);
    try {
      await persistPrefs({ feedUrl: check.url }, true);
    } finally {
      setSavingFeed(false);
    }
  };

  const toggleHideEmails = () => {
    const nextHidden = !prefs.hideEmails;
    setFeedDraft(nextHidden ? "" : (prefs.feedUrl ?? ""));
    void persistPrefs({ hideEmails: nextHidden }, false);
  };

  const toggleProvider = (kind: UsageProviderKind) => {
    const nextEnabled = { ...prefs.enabledProviders, [kind]: !prefs.enabledProviders[kind] };
    void persistPrefs({ enabledProviders: nextEnabled }, true);
  };

  const toggleAccountVisibility = (account: UsageProviderSnapshot) => {
    const allIds = [account.id, ...(account.mergedAccountIds ?? [])];
    const isHidden = allIds.some((id) => prefs.hiddenAccountIds.includes(id));
    const idSet = new Set(allIds);
    const nextHidden = isHidden
      ? prefs.hiddenAccountIds.filter((id) => !idSet.has(id))
      : [...new Set([...prefs.hiddenAccountIds, ...allIds])];
    void persistPrefs({ hiddenAccountIds: nextHidden }, false);
  };

  const renameAccount = (accountId: string, nextName: string) => {
    const nextNicknames = { ...prefs.accountNicknames };
    if (nextName === "") {
      delete nextNicknames[accountId];
      const matched = hostVisibleProviders.find((p) => p.id === accountId);
      for (const mergedId of matched?.mergedAccountIds ?? []) {
        delete nextNicknames[mergedId];
      }
    } else {
      nextNicknames[accountId] = nextName;
    }
    void persistPrefs({ accountNicknames: nextNicknames }, false);
  };

  const applyCustomRefresh = () => {
    const parsed = Math.round(Number(customRefreshDraft));
    if (!Number.isFinite(parsed) || parsed < 1 || parsed > 1440) return;
    void persistPrefs({ autoRefreshMinutes: parsed }, false);
  };

  const addScanDir = () => {
    const parentDir = scanParentDir.trim();
    if (!isSafeProfileDir(parentDir)) {
      setScanError("Folder must start with / or ~/ with no shell metacharacters or ..");
      return;
    }
    const next: UsageProfileScanDir = {
      id: `scan-${scanProvider}-${Date.now().toString(36)}`,
      provider: scanProvider,
      parentDir,
      ...(scanHostId !== "" ? { hostId: scanHostId } : {}),
    };
    setScanError(null);
    setScanParentDir("");
    void persistPrefs({ profileScanDirs: [...prefs.profileScanDirs, next] }, true);
  };

  const removeScanDir = (id: string) => {
    void persistPrefs({ profileScanDirs: prefs.profileScanDirs.filter((d) => d.id !== id) }, true);
  };

  const addExtraProfile = () => {
    const label = newProfileLabel.trim();
    const configDir = newProfileDir.trim();
    if (label === "") {
      setProfileError("Enter a profile label.");
      return;
    }
    if (!isSafeProfileDir(configDir)) {
      setProfileError("Config folder must start with / or ~/ with no shell metacharacters or ..");
      return;
    }
    const nextProfile: UsageExtraProfile = {
      id: `${newProfileProvider}-${Date.now().toString(36)}`,
      provider: newProfileProvider,
      label,
      configDir,
      ...(newProfileHostId !== "" ? { hostId: newProfileHostId } : {}),
    };
    setProfileError(null);
    setNewProfileLabel("");
    setNewProfileDir("");
    void persistPrefs({ extraProfiles: [...prefs.extraProfiles, nextProfile] }, true);
  };

  const removeExtraProfile = (id: string) => {
    void persistPrefs({ extraProfiles: prefs.extraProfiles.filter((p) => p.id !== id) }, true);
  };

  const addCustomCommand = () => {
    const trimmed = cmdDraft.trim();
    if (trimmed === "") {
      setCmdError("Enter a read-only command that outputs JSON.");
      return;
    }
    if (!isSafeCustomCommand(trimmed)) {
      setCmdError("Command must be a single line (max 512 chars) without null bytes or command substitution.");
      return;
    }
    const label = cmdLabel.trim() || (cmdProvider !== "" ? providerDisplayName(cmdProvider) : "Custom");
    const nextCmd: UsageCustomQuotaCommand = {
      id: `cmd-${cmdProvider || "auto"}-${Date.now().toString(36)}`,
      label,
      ...(cmdHostId !== "" ? { hostId: cmdHostId } : {}),
      ...(cmdProvider !== "" ? { provider: cmdProvider } : {}),
      command: trimmed,
    };
    setCmdError(null);
    setCmdLabel("");
    setCmdDraft("");
    void persistPrefs({ customQuotaCommands: [...prefs.customQuotaCommands, nextCmd] }, true);
  };

  const removeCustomCommand = (id: string) => {
    void persistPrefs({ customQuotaCommands: prefs.customQuotaCommands.filter((c) => c.id !== id) }, true);
  };

  const onDeckKey = (event: ReactKeyboardEvent<HTMLDivElement>) => {
    if (event.key === "Escape") {
      onClose();
      return;
    }
    if (event.metaKey || event.ctrlKey || event.altKey || isTypingTarget(event.target)) return;
    const key = event.key;
    if (key === "j" || key === "k" || key === "ArrowDown" || key === "ArrowUp") {
      if (runwayRows.length === 0) return;
      event.preventDefault();
      const at = Math.max(0, runwayRows.findIndex((row) => row.key === activeKey));
      const step = key === "j" || key === "ArrowDown" ? 1 : -1;
      const next = runwayRows[Math.max(0, Math.min(runwayRows.length - 1, at + step))]!;
      setSelectedKey(next.key);
      setBurnOpen(true);
    } else if (key === "r") {
      event.preventDefault();
      if (!refreshing) loadSnapshot(true);
    } else if (key === "e") {
      event.preventDefault();
      toggleHideEmails();
    }
  };

  const subtitle = refreshing
    ? snapshot === null
      ? "Checking connected machines..."
      : "Refreshing..."
    : snapshot !== null
      ? prefs.autoRefreshMinutes === 0
        ? `${formatUpdatedAndNext(snapshot.checkedAt, undefined, nowMs)} · manual`
        : formatUpdatedAndNext(snapshot.checkedAt, snapshot.nextRefreshAt, nowMs)
      : "";

  const scanProgressLine =
    snapshot?.scanProgress !== undefined
      ? `Indexing history ${snapshot.scanProgress.filesDone.toLocaleString("en-US")} of ${snapshot.scanProgress.filesTotal.toLocaleString("en-US")} files · refreshing on its own`
      : null;

  const safe = (text: string) => formatSafeUsageText(text, prefs.hideEmails);
  const feedInput = resolveFeedUrlInputState(prefs.feedUrl, feedDraft, prefs.hideEmails);
  const hostNameFor = (id?: string) => {
    if (id === undefined || id === "") return "All machines";
    return safe(discoveredHosts.find((h) => h.id === id)?.name ?? id);
  };

  // Let sidebar navigation reveal its destination, including when opened from Settings.
  useEffect(() => {
    const navigate = (event: MouseEvent) => {
      if (event.target instanceof Element && event.target.closest(".sb button, .sb .row") && !event.target.closest("[data-usage-button]")) onClose();
    };
    document.addEventListener("click", navigate, true);
    return () => document.removeEventListener("click", navigate, true);
  }, [onClose]);

  return (
      <div
        ref={dialogRef}
        className="usage-dlg"
        role="region"
        aria-label="Usage and Quotas"
        data-usage-modal=""
        tabIndex={-1}
        onKeyDown={onDeckKey}
      >
        <div className="usage-head">
          <div className="usage-title-wrap">
            <div className="usage-title"><UsageIcon />Usage &amp; Quotas</div>
            {subtitle !== "" ? <div className="usage-sub">{subtitle}</div> : null}
          </div>

          {discoveredHosts.length > 0 ? (
            <div className="usage-host-pills" role="group" aria-label="Filter by machine" data-usage-host-filter="">
              <button
                className={selectedHostId === null ? "usage-host-pill on" : "usage-host-pill"}
                aria-pressed={selectedHostId === null}
                onClick={() => setSelectedHostId(null)}
                data-usage-host-pill="all"
              >
                All machines
              </button>
              {discoveredHosts.map((host) => (
                <button
                  key={host.id}
                  className={selectedHostId === host.id ? "usage-host-pill on" : "usage-host-pill"}
                  aria-pressed={selectedHostId === host.id}
                  onClick={() => setSelectedHostId(host.id)}
                  data-usage-host-pill={host.id}
                >
                  {safe(host.name)}
                </button>
              ))}
            </div>
          ) : null}

          <span className="sp" />

          <button
            className={prefs.hideEmails ? "usage-btn active" : "usage-btn"}
            onClick={toggleHideEmails}
            aria-pressed={prefs.hideEmails}
            title={prefs.hideEmails ? "Show account emails (e)" : "Mask account emails (e)"}
            data-usage-hide-emails=""
          >
            <span className={prefs.hideEmails ? "usage-eye hidden-email" : "usage-eye"}><EyeIcon /></span>
            {prefs.hideEmails ? "Emails hidden" : "Emails shown"}
          </button>

          <button
            className={refreshing ? "usage-btn spinning" : "usage-btn"}
            disabled={refreshing}
            onClick={() => loadSnapshot(true)}
            title="Refresh quotas now (r)"
            data-usage-refresh=""
          >
            <RefreshIcon size={13} />
            Refresh
          </button>

          <button
            className={drawerOpen ? "usage-btn active" : "usage-btn"}
            onClick={() => setDrawerOpen((prev) => !prev)}
            aria-expanded={drawerOpen}
            title="Accounts and usage settings" aria-label="Accounts and usage settings"
            data-usage-accounts-toggle=""
          >
            <SettingsIcon size={15} />
          </button>

          <button className="ib" onClick={onClose} title="Close" aria-label="Close usage">
            <CloseIcon />
          </button>
        </div>

        {scanProgressLine !== null ? (
          <div className="usage-strip" data-usage-scan-progress="">
            {scanProgressLine}
          </div>
        ) : null}
        {error !== null ? <div className="usage-strip error">{safe(error)}</div> : null}

        {drawerOpen ? (
          <div className="usage-drawer" data-usage-accounts-drawer="">
            {hostVisibleProviders.length > 0 ? (
              <div className="usage-toolbar" data-usage-toolbar="">
                <div className="usage-provider-filter" role="tablist" aria-label="Filter by provider" data-usage-provider-filter="">
                  <button
                    type="button"
                    role="tab"
                    aria-selected={selectedProviderKind === null}
                    className={selectedProviderKind === null ? "usage-filter-pill on" : "usage-filter-pill"}
                    onClick={() => setSelectedProviderKind(null)}
                  >
                    All
                    <span className="usage-filter-count">{hostVisibleProviders.length}</span>
                  </button>
                  {availableProviderKinds.map((kind) => (
                    <button
                      key={kind}
                      type="button"
                      role="tab"
                      aria-selected={selectedProviderKind === kind}
                      className={selectedProviderKind === kind ? "usage-filter-pill on" : "usage-filter-pill"}
                      onClick={() => setSelectedProviderKind(kind)}
                      data-usage-provider-pill={kind}
                    >
                      <AgentGlyph kind={kind} size={15} />
                      {providerDisplayName(kind)}
                      <span className="usage-filter-count">{providerCounts.get(kind) ?? 0}</span>
                    </button>
                  ))}
                </div>
                <span className="sp" />
                <div className="usage-sort-pills" role="group" aria-label="Sort accounts">
                  <button
                    type="button"
                    className={sortMode === "tightest" ? "usage-sort-pill on" : "usage-sort-pill"}
                    onClick={() => setSortMode("tightest")}
                    data-usage-sort="tightest"
                  >
                    Tightest
                  </button>
                  <button
                    type="button"
                    className={sortMode === "provider" ? "usage-sort-pill on" : "usage-sort-pill"}
                    onClick={() => setSortMode("provider")}
                    data-usage-sort="provider"
                  >
                    Provider
                  </button>
                </div>
              </div>
            ) : null}

            <div className="usage-drawer-grid">
              <div className="usage-drawer-sec">
                <div className="usage-drawer-heading">Auto-Discover Accounts</div>
                <div className="usage-feed-note">
                  Scan standard profile folders on This Mac and connected machines.
                </div>
                <div className="usage-discover-bar">
                  <button
                    type="button"
                    className="usage-btn active"
                    disabled={discovering || refreshing}
                    onClick={() => loadSnapshot(true, true)}
                    data-usage-auto-discover=""
                  >
                    <SparkIcon size={13} />
                    {discovering ? "Scanning folders..." : "Auto-Discover Accounts"}
                  </button>
                  {discoveredProfiles.length > 0 ? (
                    <span className="usage-section-meta">
                      {discoveredProfiles.length} {discoveredProfiles.length === 1 ? "profile" : "profiles"} found
                    </span>
                  ) : discoveryRan ? (
                    <span className="usage-section-meta">No extra profile folders found</span>
                  ) : null}
                </div>
                {discoveredProfiles.length > 0 ? (
                  <div className="usage-account-checklist" data-usage-discovered-list="">
                    {discoveredProfiles.map((profile) => {
                      const enabled = isDiscoveredProfileEnabled(profile);
                      return (
                        <label className="usage-check-row" key={profile.id}>
                          <input
                            type="checkbox"
                            checked={enabled}
                            onChange={() => toggleDiscoveredProfile(profile)}
                            data-usage-discovered-profile={profile.id}
                          />
                          <AgentGlyph kind={profile.provider} size={15} />
                          <span className="usage-chip">{providerDisplayName(profile.provider)}</span>
                          <span className="usage-check-name">{safe(profile.label)}</span>
                          <span className="usage-chip subtle">{safe(profile.hostLabel)}</span>
                          <span className="usage-check-sub">{prefs.hideEmails ? "hidden path" : profile.configDir}</span>
                        </label>
                      );
                    })}
                  </div>
                ) : null}

                <div className="usage-drawer-heading" style={{ marginTop: 10 }}>
                  Visible Accounts
                </div>
                {dedupedAllProviders.length === 0 ? (
                  <div className="usage-drawer-muted">No accounts discovered yet.</div>
                ) : (
                  <div className="usage-account-checklist">
                    {dedupedAllProviders.map((item) => {
                      const idx = indexMap.get(item.id) ?? 0;
                      const disp = resolveAccountDisplay(item, idx, prefs);
                      const allIds = [item.id, ...(item.mergedAccountIds ?? [])];
                      const checked = !allIds.some((id) => prefs.hiddenAccountIds.includes(id));
                      return (
                        <label className="usage-check-row" key={item.id}>
                          <input
                            type="checkbox"
                            checked={checked}
                            onChange={() => toggleAccountVisibility(item)}
                            data-usage-account-check={item.id}
                          />
                          <AgentGlyph kind={item.provider} size={15} />
                          <span className="usage-check-name">{disp.title}</span>
                          {item.seenOnHosts !== undefined && item.seenOnHosts.length >= 2 ? (
                            <span className="usage-chip subtle">{item.seenOnHosts.map(safe).join(" + ")}</span>
                          ) : item.hostLabel !== undefined ? (
                            <span className="usage-chip subtle">{safe(item.hostLabel)}</span>
                          ) : null}
                          {disp.subtitle !== undefined ? <span className="usage-check-sub">{disp.subtitle}</span> : null}
                        </label>
                      );
                    })}
                  </div>
                )}
              </div>

              <div className="usage-drawer-sec">
                <div className="usage-drawer-heading">Refresh Interval</div>
                <div className="usage-refresh-pills">
                  {REFRESH_PRESETS.map((mins) => (
                    <button
                      key={mins}
                      className={prefs.autoRefreshMinutes === mins ? "usage-toggle-pill on" : "usage-toggle-pill"}
                      onClick={() => {
                        setCustomRefreshDraft("");
                        void persistPrefs({ autoRefreshMinutes: mins }, false);
                      }}
                      data-usage-refresh-preset={mins}
                    >
                      {mins === 0 ? "Manual" : `${mins}m`}
                    </button>
                  ))}
                  <div className="usage-custom-refresh">
                    <input
                      className="usage-mini-inp"
                      type="number"
                      min={1}
                      max={1440}
                      placeholder="min"
                      value={customRefreshDraft}
                      onChange={(e) => setCustomRefreshDraft(e.target.value)}
                      onKeyDown={(e) => {
                        if (e.key === "Enter") {
                          e.preventDefault();
                          applyCustomRefresh();
                        }
                      }}
                      aria-label="Custom refresh minutes"
                    />
                    <button className="usage-mini-btn" onClick={applyCustomRefresh} disabled={customRefreshDraft.trim() === ""}>
                      Set
                    </button>
                  </div>
                </div>
                <div className="usage-feed-note">
                  Default 15m avoids provider rate limits. Manual mode only refreshes when you tap Refresh.
                </div>

                <div className="usage-drawer-heading" style={{ marginTop: 10 }}>
                  Providers
                </div>
                <div className="usage-provider-toggles">
                  {usageProviderKinds.map((kind) => {
                    const enabled = prefs.enabledProviders[kind] !== false;
                    return (
                      <button
                        key={kind}
                        className={enabled ? "usage-toggle-pill on" : "usage-toggle-pill"}
                        onClick={() => toggleProvider(kind)}
                        aria-pressed={enabled}
                        data-usage-provider-toggle={kind}
                      >
                        <AgentGlyph kind={kind} size={15} />
                        {providerDisplayName(kind)}
                      </button>
                    );
                  })}
                </div>

                <label className="usage-check-row usage-optin-row">
                  <input
                    type="checkbox"
                    checked={prefs.includeThisMac === true}
                    onChange={(e) => void persistPrefs({ includeThisMac: e.target.checked }, true)}
                    data-usage-include-this-mac=""
                  />
                  <span>Include This Mac local accounts (deduplicated across machines)</span>
                </label>

                {prefs.enabledProviders.claude !== false ? (
                  <label className="usage-check-row usage-optin-row">
                    <input
                      type="checkbox"
                      checked={prefs.claudeHeadlessProbe !== false}
                      onChange={(e) => void persistPrefs({ claudeHeadlessProbe: e.target.checked }, true)}
                      data-usage-claude-probe=""
                    />
                    <span>Probe Claude CLI live quotas (zero-token headless)</span>
                  </label>
                ) : null}

                <label className="usage-check-row usage-optin-row">
                  <input
                    type="checkbox"
                    checked={prefs.runwayAlerts === true}
                    onChange={(e) => void persistPrefs({ runwayAlerts: e.target.checked }, false)}
                    data-usage-runway-alerts=""
                  />
                  <span>Notify when a window will cap before its reset (once per window and cycle)</span>
                </label>

                <button
                  className="usage-advanced-toggle"
                  onClick={() => setAdvancedOpen((prev) => !prev)}
                  aria-expanded={advancedOpen}
                  data-usage-advanced-toggle=""
                >
                  {advancedOpen ? <ChevronDownIcon size={12} /> : <ChevronRightIcon size={12} />}
                  <span>Advanced (Manual Folders, Custom Commands &amp; HTTP Feed)</span>
                </button>

                {advancedOpen ? (
                  <div className="usage-advanced-box">
                    <div className="usage-drawer-heading">Scan Parent Folder (Multi-Account)</div>
                    {prefs.profileScanDirs.length > 0 ? (
                      <div className="usage-profile-list">
                        {prefs.profileScanDirs.map((scan) => (
                          <div className="usage-profile-item" key={scan.id}>
                            <span className="usage-chip">{providerDisplayName(scan.provider)}</span>
                            <span className="usage-chip subtle">{hostNameFor(scan.hostId)}</span>
                            <span className="usage-profile-dir">{prefs.hideEmails ? "hidden path" : scan.parentDir}</span>
                            <button className="usage-icon-btn" onClick={() => removeScanDir(scan.id)} title="Remove scan folder">
                              <CloseIcon size={11} />
                            </button>
                          </div>
                        ))}
                      </div>
                    ) : null}
                    <div className="usage-profile-add">
                      <select
                        className="usage-select"
                        value={scanProvider}
                        onChange={(e) => setScanProvider(e.target.value as UsageAccountProviderKind)}
                        aria-label="Scan provider"
                      >
                        {usageAccountProviderKinds.map((k) => (
                          <option key={k} value={k}>
                            {providerDisplayName(k)}
                          </option>
                        ))}
                      </select>
                      <select
                        className="usage-select"
                        value={scanHostId}
                        onChange={(e) => setScanHostId(e.target.value)}
                        aria-label="Scan machine"
                      >
                        <option value="">All machines</option>
                        {discoveredHosts.map((h) => (
                          <option key={h.id} value={h.id}>
                            {safe(h.name)}
                          </option>
                        ))}
                      </select>
                      <input
                        className="inp"
                        placeholder="~/agent-profiles"
                        value={scanParentDir}
                        onChange={(e) => setScanParentDir(e.target.value)}
                        data-usage-scan-dir-input=""
                      />
                      <button className="btn sm" onClick={addScanDir} data-usage-scan-dir-add="">
                        <PlusIcon size={12} />
                        Add
                      </button>
                    </div>
                    {scanError !== null ? <div className="usage-feed-note err">{safe(scanError)}</div> : null}

                    <div className="usage-drawer-heading" style={{ marginTop: 8 }}>
                      Add Single Account Folder
                    </div>
                    {prefs.extraProfiles.length > 0 ? (
                      <div className="usage-profile-list">
                        {prefs.extraProfiles.map((prof) => (
                          <div className="usage-profile-item" key={prof.id}>
                            <span className="usage-chip">{providerDisplayName(prof.provider)}</span>
                            <span className="usage-profile-label">{safe(prof.label)}</span>
                            <span className="usage-chip subtle">{hostNameFor(prof.hostId)}</span>
                            <span className="usage-profile-dir">{prefs.hideEmails ? "hidden path" : prof.configDir}</span>
                            <button className="usage-icon-btn" onClick={() => removeExtraProfile(prof.id)} title="Remove profile">
                              <CloseIcon size={11} />
                            </button>
                          </div>
                        ))}
                      </div>
                    ) : null}
                    <div className="usage-profile-add">
                      <select
                        className="usage-select"
                        value={newProfileProvider}
                        onChange={(e) => setNewProfileProvider(e.target.value as UsageAccountProviderKind)}
                        aria-label="Profile provider"
                      >
                        {usageAccountProviderKinds.map((k) => (
                          <option key={k} value={k}>
                            {providerDisplayName(k)}
                          </option>
                        ))}
                      </select>
                      <select
                        className="usage-select"
                        value={newProfileHostId}
                        onChange={(e) => setNewProfileHostId(e.target.value)}
                        aria-label="Profile machine"
                      >
                        <option value="">All machines</option>
                        {discoveredHosts.map((h) => (
                          <option key={h.id} value={h.id}>
                            {safe(h.name)}
                          </option>
                        ))}
                      </select>
                      <input
                        className="inp"
                        placeholder="Label"
                        value={newProfileLabel}
                        onChange={(e) => setNewProfileLabel(e.target.value)}
                      />
                      <input
                        className="inp"
                        placeholder="~/agent-profiles/claude-work"
                        value={newProfileDir}
                        onChange={(e) => setNewProfileDir(e.target.value)}
                      />
                      <button className="btn sm" onClick={addExtraProfile} data-usage-profile-add="">
                        <PlusIcon size={12} />
                        Add
                      </button>
                    </div>
                    {profileError !== null ? <div className="usage-feed-note err">{safe(profileError)}</div> : null}

                    <div className="usage-drawer-heading" style={{ marginTop: 8 }}>
                      Custom Quota Commands
                    </div>
                    {prefs.customQuotaCommands.length > 0 ? (
                      <div className="usage-profile-list">
                        {prefs.customQuotaCommands.map((cmd) => (
                          <div className="usage-profile-item" key={cmd.id} data-usage-cmd-item={cmd.id}>
                            <span className="usage-chip">{cmd.provider ? providerDisplayName(cmd.provider) : "Auto"}</span>
                            <span className="usage-profile-label">{safe(cmd.label)}</span>
                            <span className="usage-chip subtle">{hostNameFor(cmd.hostId)}</span>
                            <span className="usage-profile-dir">{prefs.hideEmails ? "hidden command" : cmd.command}</span>
                            <button
                              className="usage-icon-btn"
                              onClick={() => removeCustomCommand(cmd.id)}
                              title="Remove custom command"
                              data-usage-cmd-remove={cmd.id}
                            >
                              <CloseIcon size={11} />
                            </button>
                          </div>
                        ))}
                      </div>
                    ) : null}
                    <div className="usage-profile-add">
                      <select
                        className="usage-select"
                        value={cmdProvider}
                        onChange={(e) => setCmdProvider(e.target.value as "" | UsageAccountProviderKind)}
                        aria-label="Custom command provider"
                        data-usage-cmd-provider=""
                      >
                        <option value="">Auto / Multi-provider</option>
                        {usageAccountProviderKinds.map((k) => (
                          <option key={k} value={k}>
                            {providerDisplayName(k)}
                          </option>
                        ))}
                      </select>
                      <select
                        className="usage-select"
                        value={cmdHostId}
                        onChange={(e) => setCmdHostId(e.target.value)}
                        aria-label="Custom command machine"
                        data-usage-cmd-host=""
                      >
                        <option value="">All machines</option>
                        <option value="this-mac">This Mac</option>
                        {discoveredHosts
                          .filter((h) => h.id !== "this-mac")
                          .map((h) => (
                            <option key={h.id} value={h.id}>
                              {safe(h.name)}
                            </option>
                          ))}
                      </select>
                      <input
                        className="inp"
                        placeholder="Label (optional)"
                        value={cmdLabel}
                        onChange={(e) => setCmdLabel(e.target.value)}
                        data-usage-cmd-label=""
                      />
                      <input
                        className="inp"
                        placeholder="pool-status --json"
                        value={cmdDraft}
                        onChange={(e) => {
                          setCmdDraft(e.target.value);
                          if (cmdError !== null) setCmdError(null);
                        }}
                        data-usage-cmd-input=""
                      />
                      <button className="btn sm" onClick={addCustomCommand} data-usage-cmd-add="">
                        <PlusIcon size={12} />
                        Add
                      </button>
                    </div>
                    {cmdError !== null ? (
                      <div className="usage-feed-note err">{safe(cmdError)}</div>
                    ) : (
                      <div className="usage-feed-note">
                        Optional read-only command emitting Adari JSON v1 or keyed accounts map on stdout. Credential keys are stripped.
                      </div>
                    )}

                    <div className="usage-drawer-heading" style={{ marginTop: 8 }}>
                      Optional HTTP JSON v1 Feed URL
                    </div>
                    <div className="usage-feed-row">
                      <input
                        id="usage-feed-url-input"
                        className="inp"
                        type="url"
                        placeholder={feedInput.placeholder}
                        value={feedDraft}
                        onChange={(event) => {
                          setFeedDraft(event.target.value);
                          if (feedError !== null) setFeedError(null);
                        }}
                        onKeyDown={(event) => {
                          if (event.key === "Enter") {
                            event.preventDefault();
                            void saveFeed(feedDraft);
                          }
                        }}
                      />
                      <button
                        className="btn sm"
                        disabled={savingFeed || !feedInput.canSave}
                        onClick={() => void saveFeed(feedDraft)}
                        data-usage-feed-save=""
                      >
                        Save
                      </button>
                      {prefs.feedUrl !== null ? (
                        <button className="btn sm" disabled={savingFeed} onClick={() => void saveFeed(null)} data-usage-feed-clear="">
                          Clear
                        </button>
                      ) : null}
                    </div>
                    {feedError !== null ? (
                      <div className="usage-feed-note err">{safe(feedError)}</div>
                    ) : (
                      <div className="usage-feed-note">Accepts http:// or https:// JSON v1 endpoints up to 512 KiB. Credential keys are stripped.</div>
                    )}
                  </div>
                ) : null}
              </div>
            </div>
          </div>
        ) : null}

        <div className="usage-body">
          {!initialLoaded && snapshot === null ? (
            <div className="usage-loading" data-usage-loading="">
              <span className="usage-loading-bar" />
              Reading quotas and session spend on your machines...
            </div>
          ) : null}

          {selectedProviderKind && !drawerOpen && (
            <button className="usage-btn" onClick={() => setSelectedProviderKind(null)}>
              {providerDisplayName(selectedProviderKind)} only · Show all
            </button>
          )}
          {apiValue && snapshot && (
            <UsageSummary
              summary={apiValue}
              checkedAt={snapshot.checkedAt}
              lead={leadRow}
              onSelect={selectWindowForBurn}
              hideEmails={prefs.hideEmails}
            />
          )}

          {initialLoaded && !refreshing && error === null && sortedProviders.length === 0 ? (
            <div className="usage-runway-empty">
              No visible quota accounts. Connect a machine, open usage settings to discover accounts, or turn a provider on.
            </div>
          ) : null}

          {sortedProviders.length > 0 ? (
            <section className="usage-section usage-cards-section" data-usage-accounts="">
              <div className="usage-cards-grid" data-usage-cards-grid="">
                {sortedProviders.map((provider) => (
                  <AccountCard
                    key={provider.id}
                    provider={provider}
                    indexInProvider={indexMap.get(provider.id) ?? 0}
                    prefs={prefs}
                    nowMs={nowMs}
                    showHostBadge
                    selectedWindowKey={burnOpen ? activeKey : null}
                    onSelectWindow={selectWindowForBurn}
                    onRename={renameAccount}
                    onHide={toggleAccountVisibility}
                    onRetry={() => loadSnapshot(true)}
                  />
                ))}
              </div>
            </section>
          ) : null}

          {sortedProviders.length > 0 && (
            <footer className="usage-legend">
              <span><i /> Bar shows % left · Tick shows even pace</span>
              <span className="tone-warn">Tight at reset</span>
              <span className="tone-critical">Caps before reset</span>
              <span>Read on your machines. Nothing leaves them.</span>
            </footer>
          )}

          {burnOpen && activeRow !== null ? (
            <section className="usage-burn-drawer" data-usage-burn-drawer="">
              <div className="usage-burn-drawer-bar">
                <span className="usage-kicker">Window Burn Detail</span>
                <span className="usage-section-hint">j / k to step windows · click any bar to inspect</span>
                <span className="sp" />
                <button type="button" className="usage-icon-btn" onClick={() => setBurnOpen(false)} title="Hide burn chart">
                  <CloseIcon size={12} />
                </button>
              </div>
              <UsageRunwayChart row={activeRow} nowMs={nowMs} hideEmails={prefs.hideEmails} />
            </section>
          ) : null}

          {(pools.length > 0 || (apiValue !== null && snapshot !== null)) ? (
            <section className="usage-collapsible" data-usage-details-section="">
              <button
                type="button"
                className="usage-collapsible-toggle"
                onClick={() => setSpendOpen((prev) => !prev)}
                aria-expanded={spendOpen}
                data-usage-details-toggle=""
              >
                {spendOpen ? <ChevronDownIcon size={13} /> : <ChevronRightIcon size={13} />}
                <span className="usage-kicker">Burn chart, Pools &amp; Spend Detail</span>
                {apiValue !== null && apiValue.total30dUsd > 0 ? (
                  <span className="usage-section-meta">
                    30d {formatUsd(apiValue.total30dUsd, apiValue.total30dUsd >= 10_000)}
                    {apiValue.todayUsd > 0 ? ` · Today ${formatUsd(apiValue.todayUsd, apiValue.todayUsd >= 1_000)}` : ""}
                  </span>
                ) : null}
                <span className="sp" />
                <span className="usage-section-hint">r refresh · e hide emails · Esc close</span>
              </button>

              {spendOpen ? (
                <div className="usage-collapsible-body">
                  {!burnOpen && activeRow !== null ? <UsageRunwayChart row={activeRow} nowMs={nowMs} hideEmails={prefs.hideEmails} /> : null}
                  {pools.length > 0 ? (
                    <div className="usage-pools" data-usage-pools="">
                      {pools.map((pool) => (
                        <PoolBand key={pool.provider} pool={pool} />
                      ))}
                    </div>
                  ) : null}
                  {apiValue !== null && snapshot !== null ? <SpendLedger summary={apiValue} /> : null}
                </div>
              ) : null}
            </section>
          ) : null}
        </div>
      </div>
  );
}
