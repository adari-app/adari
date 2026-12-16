// Shared read-only subscription usage and quota models, parsers, pace math,
// privacy masking, credential stripping, and standalone multi-machine remote
// collector framing for Adari (mirrored in Sources/HerdrKit/UsageQuota.swift).
//
// Sources (100% standalone, zero UsageDeck port 8777 auto-detect):
// 1. Antigravity CLI (`agy usage --json`, with plain-text `agy usage` fallback)
//    for default and any user-configured custom/scanned profiles.
// 2. Codex newest session JSONL tail (`token_count` / `rate_limits`) across
//    default and any user-configured custom/scanned profiles, with >24h stale detection.
// 3. Claude Code zero-token headless `get_usage` control request across default
//    and any user-configured custom/scanned `CLAUDE_CONFIG_DIR` profiles.
// 4. Read-only remote/local incremental spend scanner across all 5 providers
//    (Claude, Codex, Antigravity, Grok, Cursor) with per-day trend & cache savings.
// 5. Optional advanced user-configured read-only quota commands or HTTP/HTTPS JSON v1 feed
//    (credential keys stripped, OpenRouter excluded).
//
// On top of the readings sits the runway: each window's burn (from its own same-cycle readings, else its
// average since it opened), when it caps or how full it ends the cycle, the ranking by soonest cap, the
// stepped burn chart's geometry, the menu bar lines and the threshold alerts.
//
// No auth files, OAuth tokens, cookies, or credential stores are ever read here.

import { bundledPricing, prices, pricingEngine, catalogByteLimit, type ReportedSpend, type SpendData, type PricingCatalogV1 } from "./dynamic-catalog";
import type { MenuBarUsageSummary } from "./needs-notify";

export type UsageWindowKind = "5h" | "weekly" | "other";

export type UsageProviderKind = "agy" | "codex" | "claude" | "grok" | "cursor" | "custom";

export const usageProviderKinds: readonly UsageProviderKind[] = ["agy", "codex", "claude", "grok", "cursor", "custom"] as const;

export type UsageAccountProviderKind = "claude" | "codex" | "agy" | "grok" | "cursor";

export const usageAccountProviderKinds: readonly UsageAccountProviderKind[] = ["claude", "codex", "agy", "grok", "cursor"] as const;

export type UsageProviderStatus = "ok" | "unavailable" | "error";

export type UsageQuotaBand = "healthy" | "warn" | "critical";

export type UsageRemainingTone = "healthy" | "warn" | "critical";

export type UsageWindowPaceStatus = "cap_before_reset" | "reset_before_cap";

export type UsageProviderSourceKind =
  | "cli"
  | "transcript"
  | "claude-headless"
  | "remote-spend"
  | "custom-cmd"
  | "usagedeck"
  | "feed"
  | "local-spend"
  | "peer-host";

export interface UsageDetailRow {
  readonly label: string;
  readonly value: string;
}

export interface UsageProviderDailyPoint {
  readonly date: string;
  readonly costUsd: number;
  readonly tokens: number;
}

export interface UsageDailyCostPoint {
  readonly date: string;
  readonly totalUsd: number;
  readonly totalTokens: number;
  readonly byProvider: Readonly<Record<UsageProviderKind, number>>;
}

export interface UsageWindow {
  readonly id: string;
  readonly label: string;
  readonly group?: string;
  readonly windowKind: UsageWindowKind;
  /** Remaining quota percentage clamped to 0..100. */
  readonly remainingPercent: number;
  /** Used quota percentage clamped to 0..100. */
  readonly usedPercent: number;
  /** ISO 8601 UTC timestamp, omitted when the window has not started (epoch <= 0). */
  readonly resetsAt?: string;
  /** Window duration in minutes when known (e.g. 300 for 5h, 10080 for weekly). */
  readonly windowMinutes?: number;
  /** Fraction of window elapsed (0..1) when duration and resetsAt are known. */
  readonly elapsedFraction?: number;
  /** Pace projection status compared against reset time. */
  readonly paceStatus?: UsageWindowPaceStatus;
  /** Compact pace label such as "Cap in 1d 22h" or "~23% left at reset", recomputed on every assembly. */
  readonly paceLabel?: string;
  /** Same-cycle used-percent readings, oldest first (at most usageWindowHistoryMax), for runway and the burn chart. */
  readonly history?: readonly UsageWindowSample[];
}

/** One used-percent reading of a quota window, kept for its current reset cycle. */
export interface UsageWindowSample {
  readonly capturedAt: string;
  readonly usedPercent: number;
}

/** Runway risk, the one signal colour per window: safe, watch (tight at reset), cap (capped or capping before reset). */
export type UsageRunwayRisk = "safe" | "watch" | "cap";

export type UsageRunwayStatus =
  | "capped"
  | "cap_before_reset"
  | "safe_through_reset"
  | "early"
  | "no_reset"
  | "reset_passed";

/** Where a burn rate came from: same-cycle readings, the window's average since it opened, or nothing known. */
export type UsageBurnSource = "history" | "average" | "none";

export interface UsageWindowRunway {
  readonly status: UsageRunwayStatus;
  readonly risk: UsageRunwayRisk;
  /** Used percent now, 0..100. */
  readonly usedPercent: number;
  /** Share of the window elapsed now, 0..1, when its length and reset are known. */
  readonly elapsedFraction?: number;
  /** Burn in percent per hour, never negative; undefined when unknown. */
  readonly burnPctPerHour?: number;
  readonly burnSource: UsageBurnSource;
  /** Projected used percent at reset, 0..100. */
  readonly projectedUsedPercent?: number;
  /** The projection crosses 100% before the reset. */
  readonly overrun: boolean;
  /** Time until the projected cap (0 when capped). */
  readonly capInMs?: number;
  /** Time until the reset, when it is still ahead. */
  readonly resetInMs?: number;
  /** "Capped", "Cap in 1h 12m", "Safe through reset", "Early in window", "No reset time", "Reset since last read". */
  readonly headline: string;
}

/** One window on the runway, with the account it belongs to (display names already masked when Hide emails is on). */
export interface UsageRunwayRow {
  readonly key: string;
  readonly providerId: string;
  readonly provider: UsageProviderKind;
  readonly providerName: string;
  readonly accountTitle: string;
  readonly planLabel?: string;
  readonly hostId?: string;
  readonly hostLabel?: string;
  readonly seenOnHosts?: readonly string[];
  readonly window: UsageWindow;
  readonly windowName: string;
  readonly runway: UsageWindowRunway;
  /** The account's reading is older than a day: shown dimmed, ranked last. */
  readonly stale: boolean;
  /** Provider status at the time of the reading. */
  readonly status?: UsageProviderStatus;
}

/** A point of the burn chart: x is the share of the time domain (0..1), y the used percent (0..100). */
export interface UsageBurnChartPoint {
  readonly x: number;
  readonly y: number;
}

export interface UsageBurnChart {
  /** "ready" with 2 or more readings; "warming" with fewer (the chart still draws its rules and any projection). */
  readonly state: "ready" | "warming";
  readonly sampleCount: number;
  readonly startMs: number;
  readonly endMs: number;
  /** Observed readings as a stepped line: each reading holds until the next, the last until now. */
  readonly steps: readonly UsageBurnChartPoint[];
  readonly samples: readonly UsageBurnChartPoint[];
  /** Dashed projection from the last reading to the cap or the reset. */
  readonly projection?: { readonly from: UsageBurnChartPoint; readonly to: UsageBurnChartPoint };
  /** The stretch between the projected cap and the reset, shaded when the projection overruns. */
  readonly overrun?: { readonly x1: number; readonly x2: number };
  readonly nowX: number;
  readonly resetX?: number;
}

/** A threshold notification for one window in one reset cycle. */
export interface UsageRunwayAlert {
  /** Provider id, window id and reset: at most one alert per key. */
  readonly key: string;
  /** The window's reset: the key is forgotten after it. */
  readonly expiresAt: string;
  readonly title: string;
  readonly body: string;
}

export interface UsageProviderSnapshot {
  readonly localSpendKey?: string;
  readonly remoteSpendData?: RemoteSpendData;
  readonly id: string;
  readonly provider: UsageProviderKind;
  readonly label: string;
  readonly hostId?: string;
  readonly hostLabel?: string;
  /** Unique machine labels where this deduplicated account was seen (e.g. ["Mini", "This Mac"]). */
  readonly seenOnHosts?: readonly string[];
  /** Unique host IDs where this deduplicated account was seen (e.g. ["mini", "this-mac"]). */
  readonly seenOnHostIds?: readonly string[];
  /** Underlying per-host provider snapshot IDs merged into this canonical account entry. */
  readonly mergedAccountIds?: readonly string[];
  readonly account?: string;
  /** Canonical account email when reported by the provider. */
  readonly accountEmail?: string;
  /** Stable provider account or organization identifier when reported. */
  readonly accountId?: string;
  /** Stable non-host profile fingerprint when reported. */
  readonly profileFingerprint?: string;
  readonly profileKey?: string;
  /** ISO 8601 UTC timestamp when this provider snapshot was collected. */
  readonly checkedAt: string;
  /** ISO 8601 UTC timestamp of the underlying data reading (for "Read Xm ago" & >24h stale check). */
  readonly dataUpdatedAt?: string;
  /** True when data age exceeds 24 hours or the source explicitly reports stale. */
  readonly stale?: boolean;
  readonly status: UsageProviderStatus;
  readonly message?: string;
  readonly cliVersion?: string;
  readonly windows: readonly UsageWindow[];
  /** Spend at list price in USD, cache savings, and the 30-day token total when available. */
  readonly todayUsd?: number;
  readonly yesterdayUsd?: number;
  readonly thirtyDaysUsd?: number;
  readonly tokens30d?: number;
  readonly cacheSavingsUsd?: number;
  /** Per-day spend trend for this account (ascending YYYY-MM-DD, up to 30 days). */
  readonly dailyTrend?: readonly UsageProviderDailyPoint[];
  /** Relative today/yesterday spend from sources without dated history (preserved across host deduplication). */
  readonly undatedTodayUsd?: number;
  readonly undatedYesterdayUsd?: number;
  /** Non-identifying plan label (e.g. "Max 20x", "Pro", "Plus", "Team"). */
  readonly planLabel?: string;
  /** Extra usage or credit balance summary (e.g. "Extra Usage: Disabled"). */
  readonly extraUsageLabel?: string;
  /** Available rate-limit reset grant count when reported. */
  readonly resetCreditsCount?: number;
  /** Aligned key/value detail rows rendered beneath quota windows. */
  readonly detailRows?: readonly UsageDetailRow[];
  /** Where this snapshot came from. */
  readonly sourceKind?: UsageProviderSourceKind;
}

export interface UsageApiValueProvider {
  readonly provider: UsageProviderKind;
  readonly label: string;
  readonly color: string;
  readonly todayUsd: number;
  readonly yesterdayUsd: number;
  readonly thirtyDaysUsd: number;
  readonly tokens30d: number;
}

export interface UsageApiValueSummary {
  readonly total30dUsd: number;
  readonly todayUsd: number;
  readonly yesterdayUsd: number;
  readonly totalTokens30d: number;
  readonly cacheSavingsUsd?: number;
  readonly activeAccountCount: number;
  readonly byProvider: readonly UsageApiValueProvider[];
  readonly dailyTrend: readonly UsageDailyCostPoint[];
  /** Relative today/yesterday spend contributed only by sources lacking dated dailyTrend points. */
  readonly undatedTodayUsd?: number;
  readonly undatedYesterdayUsd?: number;
}

export interface UsagePoolSegment {
  readonly accountId: string;
  readonly label: string;
  readonly remainingPercent: number;
  readonly resetsAt?: string;
  readonly risk?: UsageRunwayRisk;
}

export interface UsageProviderPool {
  readonly provider: UsageProviderKind;
  readonly label: string;
  readonly windowKind: UsageWindowKind;
  readonly windowLabel: string;
  readonly accountCount: number;
  readonly totalRemainingPercent: number;
  readonly maxPercent: number;
  /** Mean remaining across the pooled accounts, 0..100. */
  readonly averageRemainingPercent: number;
  /** The account to switch to next: the most headroom among accounts that are not capping. */
  readonly nextAccountLabel?: string;
  readonly nextAccountRemainingPercent?: number;
  readonly segments: readonly UsagePoolSegment[];
}

export interface UsageScanProgress {
  readonly filesDone: number;
  readonly filesTotal: number;
}

export interface UsageSpendResult {
  readonly profiles: readonly ParsedRemoteSpendProfile[];
  readonly total30dUsd?: number;
  readonly todayUsd?: number;
  readonly yesterdayUsd?: number;
  readonly totalTokens30d?: number;
  readonly cacheSavingsUsd?: number;
  readonly dailyTrend?: readonly UsageDailyCostPoint[];
  readonly partial?: UsageScanProgress;
}

export interface UsagePeerHostSnapshotV1 {
  readonly schemaVersion: 1;
  readonly writtenAt: string;
  readonly hostLabel?: string;
  readonly providers: readonly UsageProviderSnapshot[];
  readonly hostSpend?: UsageSpendResult;
  readonly providerErrors?: Partial<Record<UsageProviderKind, string>>;
}

export interface ParsedPeerHostSnapshot {
  readonly schemaVersion: 1;
  readonly writtenAt: string;
  readonly hostLabel?: string;
  readonly ageMs: number;
  readonly isFresh: boolean;
  readonly isUsableFallback: boolean;
  readonly providers: readonly UsageProviderSnapshot[];
  readonly hostSpend?: UsageSpendResult;
  readonly providerErrors?: Partial<Record<UsageProviderKind, string>>;
}

export interface UsageDiscoveredProfile {
  readonly id: string;
  readonly provider: UsageAccountProviderKind;
  readonly label: string;
  readonly configDir: string;
  readonly hostId: string;
  readonly hostLabel: string;
  readonly kind: "folder" | "parent";
  readonly parentDir?: string;
}

export interface UsageDeckSnapshot {
  /** ISO 8601 UTC timestamp when the deck snapshot was assembled. */
  readonly checkedAt: string;
  /** ISO 8601 UTC timestamp of the next scheduled Mac background refresh, if enabled. */
  readonly nextRefreshAt?: string;
  readonly providers: readonly UsageProviderSnapshot[];
  /** Aggregated API value summary across enabled providers. */
  readonly apiValue?: UsageApiValueSummary;
  /** Dynamic multi-account pools built whenever >= 2 accounts exist for a provider. */
  readonly pools?: readonly UsageProviderPool[];
  /** Present when an initial remote spend scan hit its foreground time budget and is catching up in the background. */
  readonly scanProgress?: UsageScanProgress;
  /** Discovered local/remote profile directories for 1-click multi-account setup. */
  readonly discoveredProfiles?: readonly UsageDiscoveredProfile[];
}

export interface UsageExtraProfile {
  readonly id: string;
  readonly provider: UsageAccountProviderKind;
  readonly label: string;
  readonly hostId?: string;
  readonly configDir: string;
}

export interface UsageProfileScanDir {
  readonly id: string;
  readonly provider: UsageAccountProviderKind;
  readonly parentDir: string;
  readonly hostId?: string;
}

export interface UsageCustomQuotaCommand {
  readonly id: string;
  readonly label: string;
  readonly command: string;
  readonly hostId?: string;
  readonly provider?: UsageProviderKind;
}

export const usageDeckPrefsVersion = 2;

export interface UsageDeckPrefs {
  readonly prefsVersion?: number;
  readonly hideEmails: boolean;
  readonly enabledProviders: Readonly<Record<UsageProviderKind, boolean>>;
  readonly hiddenAccountIds: readonly string[];
  readonly accountNicknames: Readonly<Record<string, string>>;
  readonly extraProfiles: readonly UsageExtraProfile[];
  readonly profileScanDirs: readonly UsageProfileScanDir[];
  readonly customQuotaCommands: readonly UsageCustomQuotaCommand[];
  readonly feedUrl: string | null;
  readonly autoRefreshMinutes: number;
  /** Zero-token headless Claude CLI `get_usage` probe (default true when Claude is enabled). */
  readonly claudeHeadlessProbe: boolean;
  /** Include local Mac CLIs/spend alongside remote SSH hosts (default true; cross-machine dedup prevents double counts). */
  readonly includeThisMac: boolean;
  /** Opt-in: one notification per window and reset cycle when it projects to cap before its reset. */
  readonly runwayAlerts: boolean;
}

export interface UsageQuotaHistoryPoint {
  readonly capturedAt: string;
  readonly resetsAt: string;
  readonly usedPercent: number;
}

export interface UsageSnapshotRequest {
  readonly force?: boolean;
  readonly cachedOnly?: boolean;
  readonly discoverProfiles?: boolean;
}

export interface UsageTightestSummary {
  readonly label: string;
  readonly band: UsageQuotaBand;
  readonly remainingPercent: number;
}

/** Max allowed length for a configured HTTP JSON quota feed URL. */
export const maxUsageFeedUrlLength = 2_048;
/** Max allowed byte size for an HTTP JSON quota feed response (512 KiB). */
export const maxUsageFeedBytes = 512 * 1_024;
/** Timeout for an HTTP JSON quota feed fetch (5 seconds). */
export const usageFeedTimeoutMs = 5_000;
/** Timeout for a per-host bounded shell probe (10 seconds). */
export const usageProbeTimeoutMs = 20_000;
/** Max stdout byte cap for a per-host bounded shell probe (768 KiB). */
export const usageProbeMaxBytes = 768 * 1_024;
/** Minimum cache TTL floor (60 seconds). */
export const usageCacheTtlMs = 60_000;
/** Tail read size for Codex session JSONL rate-limit snapshots (256 KiB). */
export const codexTailMaxBytes = 256 * 1_024;
/** Default background auto-refresh interval (15 minutes; 0 = manual only). */
export const defaultAutoRefreshMinutes = 15;
/** Threshold after which a reading is marked stale (24 hours). */
export const usageStaleThresholdMs = 24 * 60 * 60 * 1_000;
/** Max allowed custom extra profiles. */
export const maxUsageExtraProfiles = 32;
/** Max allowed parent profile scan directories. */
export const maxUsageProfileScanDirs = 16;
/** Max allowed custom quota commands. */
export const maxUsageCustomCommands = 12;
/** Estimated USD value per Codex credit ($0.04 per credit = $1,000 / 25,000). */
export const CODEX_CREDIT_USD_RATE = 1000 / 25_000;
/** Relative path under $HOME for the sanitized Adari peer host usage snapshot (mode 0600). */
export const usagePeerSnapshotRelPath = ".cache/adari/usage-host-snapshot-v1.json";
/** Relative path under $HOME for the user-only Adari peer host Unix domain socket (mode 0600). */
export const usagePeerSocketRelPath = ".cache/adari/usage.sock";
/** Max age (20 minutes) for a peer host snapshot to be treated as live/fresh. */
export const usagePeerFreshMaxAgeMs = 20 * 60 * 1_000;

/**
 * Shared peer freshness threshold across shell collectors and Mac/iOS assemblers:
 * 20 minutes for the default 15-minute refresh interval (or `refreshMinutes` when larger).
 */
export function usagePeerFreshWindowMs(refreshMinutes?: number): number {
  const mins =
    refreshMinutes !== undefined && Number.isFinite(refreshMinutes) && refreshMinutes > 0
      ? Math.min(1440, Math.round(refreshMinutes))
      : defaultAutoRefreshMinutes;
  return Math.max(usagePeerFreshMaxAgeMs, mins * 60_000);
}

export const usageProbeBeginMarker = "#adari-usage-begin";
export const usageProbePeerSnapshotMarker = "#adari-usage-peer-snapshot";
export const usageProbeAgyModeMarker = "#adari-usage-agy-mode";
export const usageProbeAgyExitMarker = "#adari-usage-agy-exit";
export const usageProbeAgyExtraMarker = "#adari-usage-agy-extra";
export const usageProbeCodexLiveMarker = "#adari-usage-codex-live";
export const usageProbeCodexTailMarker = "#adari-usage-codex-tail";
export const usageProbeClaudeQuotaMarker = "#adari-usage-claude-quota";
export const usageProbeRemoteSpendMarker = "#adari-usage-remote-spend";
export const usageProbeCustomCmdMarker = "#adari-usage-custom-cmd";
export const usageProbeDiscoverMarker = "#adari-usage-discover";
export const usageProbeVersionsMarker = "#adari-usage-versions";
export const usageProbeEndMarker = "#adari-usage-end";

const tokenPattern = /^[A-Za-z0-9]{16,64}$/;

export interface UsageProbeMarkers {
  readonly begin: string;
  readonly peerSnapshot: string;
  readonly agyMode: string;
  readonly agyExit: string;
  readonly agyExtra: string;
  readonly codexLive: string;
  readonly codexTail: string;
  readonly claudeQuota: string;
  readonly remoteSpend: string;
  readonly customCmd: string;
  readonly discover: string;
  readonly versions: string;
  readonly end: string;
}

export function usageProbeMarkers(token: string): UsageProbeMarkers {
  if (!tokenPattern.test(token)) throw new Error("usage probe token must be 16-64 ASCII letters or digits");
  return {
    begin: `${usageProbeBeginMarker}-${token}`,
    peerSnapshot: `${usageProbePeerSnapshotMarker}-${token}`,
    agyMode: `${usageProbeAgyModeMarker}-${token}`,
    agyExit: `${usageProbeAgyExitMarker}-${token}`,
    agyExtra: `${usageProbeAgyExtraMarker}-${token}`,
    codexLive: `${usageProbeCodexLiveMarker}-${token}`,
    codexTail: `${usageProbeCodexTailMarker}-${token}`,
    claudeQuota: `${usageProbeClaudeQuotaMarker}-${token}`,
    remoteSpend: `${usageProbeRemoteSpendMarker}-${token}`,
    customCmd: `${usageProbeCustomCmdMarker}-${token}`,
    discover: `${usageProbeDiscoverMarker}-${token}`,
    versions: `${usageProbeVersionsMarker}-${token}`,
    end: `${usageProbeEndMarker}-${token}`,
  };
}

function shellQuote(value: string): string {
  return `'${value.split("'").join(`'"'"'`)}'`;
}

function sanitizeHeaderField(value: string): string {
  return value.replace(/[\t\r\n]/g, " ").trim();
}

export interface UsageProbeOptions {
  readonly hostId?: string;
  readonly enabledProviders?: Readonly<Record<UsageProviderKind, boolean>>;
  readonly claudeHeadlessProbe?: boolean;
  readonly codexLiveProbe?: boolean;
  readonly extraProfiles?: readonly UsageExtraProfile[];
  readonly profileScanDirs?: readonly UsageProfileScanDir[];
  readonly customQuotaCommands?: readonly UsageCustomQuotaCommand[];
  readonly includeRemoteSpend?: boolean;
  readonly forceRefresh?: boolean;
  readonly includePeerSnapshot?: boolean;
  readonly discoverProfiles?: boolean;
  readonly refreshMinutes?: number;
}

/**
 * Self-contained read-only Node.js script executed on a connected host inside
 * `REMOTE_SPEND`. Scans the last 30 days of local logs across all 5 providers
 * (default + custom profiles + immediate non-hidden subdirs of `profileScanDirs`),
 * persists per-file mtime/size/ino cache ONLY in `~/.cache/adari/usage-spend-cache-v1.json`
 * (mode 0600), and prints a single compact JSON summary line to stdout.
 */
export const REMOTE_SPEND_NODE_SCRIPT = `
const fs = require("node:fs");
const os = require("node:os");
const path = require("node:path");
const crypto = require("node:crypto");
const { spawn } = require("node:child_process");

const rawCfg = process.argv[1] && process.argv[1].trim().startsWith("{") ? process.argv[1] : (process.argv[2] || "{}");
const cfg = JSON.parse(rawCfg);
const isBg = cfg.bg === true;
const startMs = Date.now();
const BUDGET_MS = Number(cfg.budgetMs) || (isBg ? 90_000 : 4_500);
const MAX_FILES = 25_000;
const home = os.homedir();
const nowMs = Date.now();
const now = new Date(nowMs);
const dayKey = (d) => d.getFullYear() + "-" + String(d.getMonth() + 1).padStart(2, "0") + "-" + String(d.getDate()).padStart(2, "0");
const todayKey = dayKey(now);
const cutoffDate = new Date(now.getFullYear(), now.getMonth(), now.getDate() - 29);
const cutoffMs = cutoffDate.getTime();
const cutoffKey = dayKey(cutoffDate);
const expand = (p) => (p === "~" ? home : p.startsWith("~/") ? path.join(home, p.slice(2)) : p);

function parseTsMs(raw) {
  if (typeof raw === "number") return Number.isFinite(raw) && raw > 0 ? (raw < 1e11 ? raw * 1000 : raw) : NaN;
  if (typeof raw === "string") {
    const t = raw.trim();
    if (!t) return NaN;
    if (/^\\d+(?:\\.\\d+)?$/.test(t)) {
      const n = Number(t);
      return Number.isFinite(n) && n > 0 ? (n < 1e11 ? n * 1000 : n) : NaN;
    }
    return Date.parse(t);
  }
  return NaN;
}

const prices = (${pricingEngine.toString()})();
const { hasFastModelSuffix: hasFastSuffix, stripFastModelSuffix: stripFastSuffix } = prices;
const pricing = ${JSON.stringify(bundledPricing)};
try {
  const file = path.join(home, ".adari", "catalog-cache.json");
  const fd = fs.openSync(file, fs.constants.O_RDONLY | fs.constants.O_NOFOLLOW | fs.constants.O_NONBLOCK);
  try {
    const stat = fs.fstatSync(fd);
    if (!stat.isFile() || stat.size > ${catalogByteLimit}) throw new Error();
    const bytes = Buffer.alloc(stat.size);
    if (fs.readSync(fd, bytes, 0, bytes.length, 0) !== bytes.length) throw new Error();
    const mirror = JSON.parse(bytes.toString("utf8"));
    if (mirror.schemaVersion === 1 && prices.validPricing(mirror.pricing)) {
      Object.assign(pricing.models, mirror.pricing.models);
      pricing.prefixFallbacks = mirror.pricing.prefixFallbacks || pricing.prefixFallbacks;
    }
  } finally { fs.closeSync(fd); }
} catch {}
function fpos(v) { const n = Number(v); return Number.isSafeInteger(n) && n > 0 ? n : 0; }
function walk(root, matcher, maxFiles) {
  const out = [];
  if (!root || !fs.existsSync(root)) return out;
  const st = [root];
  while (st.length && out.length < maxFiles) {
    const dir = st.pop();
    let ents;
    try { ents = fs.readdirSync(dir, { withFileTypes: true }); } catch { continue; }
    for (const e of ents) {
      if (out.length >= maxFiles) break;
      const full = path.join(dir, e.name);
      if (e.isDirectory()) st.push(full);
      else if (e.isFile() && matcher(e.name)) {
        try {
          const s = fs.statSync(full);
          if (s.mtimeMs >= cutoffMs) out.push({ f: full, s: s.size, m: Math.trunc(s.mtimeMs), i: s.ino, dev: s.dev });
        } catch {}
      }
    }
  }
  return out;
}
function mergeClaudeRec(prev, next) {
  if (!prev) return next;
  if (next.tot > prev.tot || (next.tot === prev.tot && next.out > prev.out)) return next;
  if (next.tot === prev.tot && next.out === prev.out) {
    const pSplit = prev.cw5m + prev.cw1h > 0;
    const nSplit = next.cw5m + next.cw1h > 0;
    const takeNext = nSplit && !pSplit;
    const fast = prev.fast || next.fast;
    if (!takeNext && fast === prev.fast) return prev;
    return {
      ...prev,
      cw: takeNext ? Math.max(prev.cw, next.cw) : prev.cw,
      cw5m: takeNext ? next.cw5m : prev.cw5m,
      cw1h: takeNext ? next.cw1h : prev.cw1h,
      fast,
    };
  }
  return prev;
}
function parseClaude(file) {
  const spend = prices.collector(pricing);
  let txt; try { txt = fs.readFileSync(file, "utf8"); } catch { return spend.data(); }
  const emit = (e) => {
    spend.add(e.d, e.mod, { inputTokens: e.inp, outputTokens: e.out, cacheReadTokens: e.cr, cacheCreationTokens: e.cw,
      cacheCreation5mTokens: e.cw5m, cacheCreation1hTokens: e.cw1h, cacheReadIsInputSubset: false, fastMode: e.fast });
  };
  const groups = new Map();
  for (const line of txt.split(/\\r?\\n/)) {
    if (!line || !line.includes('"assistant"')) continue;
    let o; try { o = JSON.parse(line); } catch { continue; }
    if (o.type !== "assistant" || !o.message || !o.message.usage) continue;
    const ts = parseTsMs(o.timestamp);
    if (!Number.isFinite(ts) || ts < cutoffMs) continue;
    const u = o.message.usage;
    const inp = fpos(u.input_tokens);
    const out = fpos(u.output_tokens);
    const cr = fpos(u.cache_read_input_tokens);
    const cc = u.cache_creation && typeof u.cache_creation === "object" ? u.cache_creation : null;
    const cw5m = fpos(cc && cc.ephemeral_5m_input_tokens);
    const cw1h = fpos(cc && cc.ephemeral_1h_input_tokens);
    const cw = Math.max(fpos(u.cache_creation_input_tokens), cw5m + cw1h);
    const tot = inp + out + cr + cw;
    if (tot <= 0) continue;
    const mod = (typeof o.message.model === "string" && o.message.model.trim()) ? o.message.model : "claude-sonnet-4-5";
    const speed = typeof u.speed === "string" ? u.speed.trim().toLowerCase() : "";
    const fast = speed === "fast" || hasFastSuffix(mod);
    const d = dayKey(new Date(ts));
    const rec = { d, mod, inp, out, cr, cw, cw5m, cw1h, tot, fast };
    const mid = typeof o.message.id === "string" && o.message.id !== "" ? o.message.id : null;
    if (mid) {
      const rid = typeof o.requestId === "string" && o.requestId !== "" ? o.requestId : null;
      let g = groups.get(mid);
      if (!g) { g = { byReq: new Map(), unkeyed: null }; groups.set(mid, g); }
      if (rid) g.byReq.set(rid, mergeClaudeRec(g.byReq.get(rid), rec));
      else g.unkeyed = mergeClaudeRec(g.unkeyed, rec);
      continue;
    }
    emit(rec);
  }
  for (const g of groups.values()) {
    const explicit = [...g.byReq.values()];
    if (explicit.length === 0) {
      if (g.unkeyed) emit(g.unkeyed);
      continue;
    }
    if (explicit.length === 1) {
      emit(g.unkeyed ? mergeClaudeRec(explicit[0], g.unkeyed) : explicit[0]);
      continue;
    }
    if (g.unkeyed) {
      const uk = g.unkeyed;
      let idx = explicit.findIndex((e) => e.mod === uk.mod && e.d === uk.d && e.tot >= uk.tot);
      if (idx < 0) {
        let best = -1;
        for (let i = 0; i < explicit.length; i++) {
          if (explicit[i].mod === uk.mod && explicit[i].d === uk.d && explicit[i].tot > best) { best = explicit[i].tot; idx = i; }
        }
      }
      if (idx >= 0) explicit[idx] = mergeClaudeRec(explicit[idx], uk);
      else explicit.push(uk);
    }
    for (const e of explicit) emit(e);
  }
  return spend.data();
}
function codexModelFrom(o, p) {
  const cands = [
    p && p.model,
    p && p.model_name,
    p && p.collaboration_mode && p.collaboration_mode.settings && p.collaboration_mode.settings.model,
    p && p.settings && p.settings.model,
    p && p.thread_settings && p.thread_settings.model,
    p && p.info && p.info.model,
    p && p.info && p.info.model_name,
    o && o.model,
    o && o.model_name,
  ];
  for (const c of cands) { if (typeof c === "string" && c.trim()) return c.trim(); }
  return null;
}
function codexFastFrom(o, p) {
  const tiers = [
    p && p.service_tier,
    p && p.collaboration_mode && p.collaboration_mode.settings && p.collaboration_mode.settings.service_tier,
    p && p.settings && p.settings.service_tier,
    p && p.thread_settings && p.thread_settings.service_tier,
    p && p.info && p.info.service_tier,
    o && o.service_tier,
  ];
  for (const t of tiers) {
    if (typeof t === "string" && t.trim()) {
      const tl = t.trim().toLowerCase();
      return tl === "fast" || tl === "priority";
    }
  }
  const prios = [
    p && p.priority,
    p && p.collaboration_mode && p.collaboration_mode.settings && p.collaboration_mode.settings.priority,
    p && p.settings && p.settings.priority,
    p && p.thread_settings && p.thread_settings.priority,
    p && p.info && p.info.priority,
    o && o.priority,
  ];
  for (const pr of prios) {
    if (typeof pr === "boolean") return pr;
    if (typeof pr === "string" && pr.trim()) {
      const pl = pr.trim().toLowerCase();
      if (pl === "fast" || pl === "priority" || pl === "high") return true;
      if (pl === "standard" || pl === "default" || pl === "normal") return false;
    }
  }
  return undefined;
}
function parseCodex(file) {
  const spend = prices.collector(pricing);
  let txt; try { txt = fs.readFileSync(file, "utf8"); } catch { return spend.data(); }
  let mod = "gpt-5.4-codex", fast = false, hasPrev = false, pi = 0, po = 0, pc = 0;
  for (const line of txt.split(/\\r?\\n/)) {
    if (!line || (!line.includes("token_count") && !line.includes("turn_context") && !line.includes("session_meta") && !line.includes("task_started") && !line.includes("thread_settings_applied"))) continue;
    let o; try { o = JSON.parse(line); } catch { continue; }
    const p = (o.payload && typeof o.payload === "object") ? o.payload : o;
    const pt = p.type || o.type || "";
    if (pt === "turn_context" || pt === "session_meta" || pt === "task_started" || pt === "thread_settings_applied") {
      const nm = codexModelFrom(o, p); if (nm) mod = nm;
      const nf = codexFastFrom(o, p);
      if (nf !== undefined) {
        fast = nf;
        if (nf === false && !nm) mod = stripFastSuffix(mod);
      }
      continue;
    }
    if (pt !== "token_count" || !p.info) continue;
    const tu = p.info.total_token_usage;
    const lu = p.info.last_token_usage;
    let inp = 0, out = 0, cr = 0;
    if (tu && typeof tu === "object") {
      const ci = fpos(tu.input_tokens);
      const co = Math.max(fpos(tu.output_tokens), fpos(tu.reasoning_output_tokens));
      const cc = fpos(tu.cached_input_tokens ?? tu.cache_read_input_tokens);
      if (!hasPrev) {
        inp = ci; out = co; cr = cc;
      } else if (ci === pi && co === po && cc === pc) {
        inp = 0; out = 0; cr = 0;
      } else if (ci < pi || co < po) {
        inp = ci; out = co; cr = cc;
      } else {
        inp = ci - pi; out = co - po; cr = cc >= pc ? cc - pc : cc;
      }
      hasPrev = true; pi = ci; po = co; pc = cc;
    } else if (lu && typeof lu === "object") {
      inp = fpos(lu.input_tokens);
      out = Math.max(fpos(lu.output_tokens), fpos(lu.reasoning_output_tokens));
      cr = fpos(lu.cached_input_tokens ?? lu.cache_read_input_tokens);
    }
    const ts = parseTsMs(o.timestamp ?? p.timestamp);
    if (!Number.isFinite(ts) || ts < cutoffMs) continue;
    const tot = inp + out;
    if (tot <= 0) continue;
    const evModRaw = codexModelFrom(o, p);
    const evFastRaw = codexFastFrom(o, p);
    const rawMod = evModRaw || mod;
    const evMod = evFastRaw === false && !evModRaw ? stripFastSuffix(rawMod) : rawMod;
    const isFast = (evFastRaw !== undefined ? evFastRaw : fast) || hasFastSuffix(evMod);
    spend.add(dayKey(new Date(ts)), evMod, { inputTokens: inp, outputTokens: out, cacheReadTokens: cr, cacheReadIsInputSubset: true, fastMode: isFast });
  }
  return spend.data();
}
function parseGrokOrCursor(file) {
  const spend = prices.collector(pricing);
  let txt; try { txt = fs.readFileSync(file, "utf8"); } catch { return spend.data(); }
  if (file.endsWith("usage.json")) {
    try {
      const j = JSON.parse(txt);
      const arr = Array.isArray(j.turns) ? j.turns : Array.isArray(j.events) ? j.events : [];
      for (const t of arr) {
        if (!t || typeof t !== "object") continue;
        const ts = parseTsMs(t.timestamp ?? t.createdAt ?? t.date);
        if (!Number.isFinite(ts) || ts < cutoffMs) continue;
        const inp = fpos(t.inputTokens ?? t.input_tokens ?? t.promptTokens ?? t.prompt_tokens);
        const out = fpos(t.outputTokens ?? t.output_tokens ?? t.completionTokens ?? t.completion_tokens);
        const cr = fpos(t.cachedTokens ?? t.cached_tokens ?? t.cacheReadTokens ?? t.cache_read_tokens);
        const tot = fpos(t.totalTokens ?? t.total_tokens) || (inp + out + cr);
        const ticks = Number(t.costUsdTicks);
        spend.add(dayKey(new Date(ts)), typeof t.model === "string" ? t.model : "grok-4.7", { inputTokens: inp, outputTokens: out, cacheReadTokens: cr },
          Number.isFinite(ticks) && ticks > 0 ? ticks / 1e10 : 0, tot);
      }
    } catch {}
    return spend.data();
  }
  const isUpdates = file.endsWith("updates.jsonl");
  for (const line of txt.split(/\\r?\\n/)) {
    if (!line) continue;
    if (isUpdates && !line.includes("turn_completed") && !line.includes("usage") && !line.includes("costUsd") && !line.includes("costUSD")) continue;
    let o; try { o = JSON.parse(line); } catch { continue; }
    const p = (o.payload && typeof o.payload === "object") ? o.payload : (o.params && o.params.update && typeof o.params.update === "object") ? o.params.update : o;
    const evType = p.type || p.sessionUpdate || o.type || "";
    if (isUpdates && evType !== "turn_completed" && !p.usage && !o.usage && o.costUSD === undefined && o.costUsd === undefined && o.costUsdTicks === undefined) continue;
    const tsRaw = o.timestamp ?? p.timestamp ?? (o.params && o.params._meta && o.params._meta.agentTimestampMs) ?? o.createdAt ?? p.createdAt ?? o.date ?? p.date;
    const ts = parseTsMs(tsRaw);
    if (!Number.isFinite(ts) || ts < cutoffMs) continue;
    const u = (p.usage && typeof p.usage === "object") ? p.usage : (o.usage && typeof o.usage === "object") ? o.usage : p;
    const inp = fpos(u.inputTokens ?? u.input_tokens ?? u.promptTokens ?? u.prompt_tokens);
    const out = fpos(u.outputTokens ?? u.output_tokens ?? u.completionTokens ?? u.completion_tokens);
    const cr = fpos(u.cacheReadTokens ?? u.cache_read_tokens ?? u.cachedTokens ?? u.cached_tokens ?? u.cached_input_tokens ?? u.cache_read_input_tokens);
    const tot = fpos(u.totalTokens ?? u.total_tokens) || (inp + out + cr);
    const rep = Number(o.costUSD ?? o.costUsd ?? p.costUSD ?? p.costUsd ?? u.costUSD ?? u.costUsd);
    const ticks = Number(o.costUsdTicks ?? p.costUsdTicks ?? u.costUsdTicks);
    if (tot <= 0 && !(Number.isFinite(rep) && rep > 0) && !(Number.isFinite(ticks) && ticks > 0)) continue;
    const model = (typeof p.model === "string" && p.model.trim()) || (typeof o.model === "string" && o.model.trim()) || (typeof u.model === "string" && u.model.trim()) || "grok-4.7";
    spend.add(dayKey(new Date(ts)), model, { inputTokens: inp, outputTokens: out, cacheReadTokens: cr },
      Number.isFinite(rep) && rep > 0 ? rep : Number.isFinite(ticks) && ticks > 0 ? ticks / 1e10 : 0, tot);
  }
  return spend.data();
}
function readVarint(b, p) {
  let v = 0, sc = 1;
  for (let i = 0; i < 10; i++) { if (p >= b.length) return null; const x = b[p++]; v += (x & 127) * sc; if (x < 128) return [v, p]; sc *= 128; }
  return null;
}
function decProto(b) {
  const f = []; let p = 0;
  while (p < b.length) {
    const k = readVarint(b, p); if (!k) return null;
    const fn = Math.floor(k[0] / 8), w = k[0] % 8; if (fn < 1) return null;
    p = k[1];
    if (w === 0) { const v = readVarint(b, p); if (!v) return null; f.push({ f: fn, w, v: v[0] }); p = v[1]; continue; }
    let s = p, l = 0;
    if (w === 2) { const lr = readVarint(b, p); if (!lr) return null; l = lr[0]; s = lr[1]; }
    else if (w === 1) l = 8; else if (w === 5) l = 4; else return null;
    if (s + l > b.length) return null;
    f.push({ f: fn, w, b: b.subarray(s, s + l) }); p = s + l;
  }
  return f;
}
const pLast = (fs, n) => { for (let i = fs.length - 1; i >= 0; i--) if (fs[i].f === n) return fs[i]; return null; };
const pVar = (fs, n) => { const x = pLast(fs, n); return x && x.w === 0 ? x.v : null; };
const pMsg = (fs, n) => { const x = pLast(fs, n); return x && x.w === 2 ? decProto(x.b) : null; };
const pStr = (fs, n) => { const x = pLast(fs, n); return x && x.w === 2 ? Buffer.from(x.b).toString("utf8") : null; };
function pRepVar(fs, n) {
  const o = [];
  for (const x of fs) {
    if (x.f !== n) continue;
    if (x.w === 0) o.push(x.v);
    else if (x.w === 2) { let p = 0; while (p < x.b.length) { const r = readVarint(x.b, p); if (!r) break; o.push(r[0]); p = r[1]; } }
  }
  return o;
}
function parseAgyDb(file, DatabaseSync) {
  const spend = prices.collector(pricing);
  const td = fs.mkdtempSync(path.join(os.tmpdir(), "adari-agy-"));
  try {
    const cp = path.join(td, path.basename(file));
    for (const suf of ["", "-wal", "-shm"]) {
      try { fs.copyFileSync(file + suf, cp + suf); }
      catch (e) { if (e && e.code !== "ENOENT") throw e; if (suf === "") return spend.data(); }
    }
    const db = new DatabaseSync(cp, { readOnly: true });
    try {
      const stStmt = db.prepare("SELECT metadata FROM steps WHERE idx = ?");
      const rows = db.prepare("SELECT idx, data FROM gen_metadata ORDER BY idx").all();
      for (const r of rows) {
        if (!r.data) continue;
        const top = decProto(r.data); if (!top) continue;
        const req = pMsg(top, 1); const us = req ? pMsg(req, 4) : null; if (!us) continue;
        const pm = (pStr(req, 19) || "").trim();
        const m3 = pm ? null : pMsg(top, 3);
        const rm = (pm || (m3 ? pStr(m3, 28) : "") || "").trim().toLowerCase();
        const mod = /^[a-z0-9][a-z0-9._-]{0,79}$/.test(rm) && !rm.includes("..") ? rm : "unknown";
        let tsMs = null;
        for (const si of pRepVar(top, 2)) {
          const sr = stStmt.get(si); if (!sr || !sr.metadata) continue;
          const sf = decProto(sr.metadata); if (!sf) continue;
          const tm = pMsg(sf, 1); if (!tm) continue;
          const sec = pVar(tm, 1) || 0, nan = pVar(tm, 2) || 0;
          if (sec > 0) { tsMs = sec * 1000 + Math.floor(nan / 1e6); break; }
        }
        if (!tsMs || tsMs < cutoffMs) continue;
        const inp = pVar(us, 2) || 0, cr = pVar(us, 5) || 0, out = pVar(us, 3) || 0;
        const tot = inp + cr + out; if (tot <= 0) continue;
        spend.add(dayKey(new Date(tsMs)), mod, { inputTokens: inp, outputTokens: out, cacheReadTokens: cr, cacheReadIsInputSubset: false });
      }
    } finally { db.close(); }
  } catch {} finally { try { fs.rmSync(td, { recursive: true, force: true }); } catch {} }
  return spend.data();
}

const tz = (() => { try { return Intl.DateTimeFormat().resolvedOptions().timeZone || "local"; } catch { return "local"; } })();
const cacheDir = path.join(home, ".cache", "adari");
const cachePath = path.join(cacheDir, "usage-spend-cache-v1.json");
const lockPath = cfg.lockFile || path.join(cacheDir, "usage-spend.lock");
let cache = { v: 4, tz, files: {} };
try {
  const raw = JSON.parse(fs.readFileSync(cachePath, "utf8"));
  if (raw && raw.v === 4 && raw.tz === tz && raw.files && typeof raw.files === "object") cache = raw;
} catch {}
let dirty = false;
const active = new Set();
const aggs = new Map();
function flushCache() {
  if (!dirty) return;
  try {
    fs.mkdirSync(cacheDir, { recursive: true });
    const tmp = cachePath + ".tmp." + process.pid + "." + crypto.randomBytes(4).toString("hex");
    fs.writeFileSync(tmp, JSON.stringify(cache), { encoding: "utf8", mode: 0o600 });
    fs.renameSync(tmp, cachePath);
    dirty = false;
  } catch {}
}
function acc(provider, profileKey, profileLabel, data) {
  const k = provider + ":" + profileKey;
  let a = aggs.get(k);
  if (!a) {
    a = { provider, profileKey, profileLabel, spend: prices.collector(pricing) };
    aggs.set(k, a);
  }
  a.spend.include(data, cutoffKey, todayKey);
}

try {
  const enabled = cfg.enabled || {};
  const targets = { claude: [], codex: [], grok: [], cursor: [], agy: [] };
  targets.claude.push({ k: "default", l: "Claude", d: path.join(home, ".claude") }, { k: "default", l: "Claude", d: path.join(home, ".config", "claude") });
  targets.codex.push({ k: "default", l: "Codex", d: path.join(home, ".codex") }, { k: "default", l: "Codex", d: path.join(home, ".config", "codex") });
  targets.grok.push({ k: "default", l: "Grok", d: path.join(home, ".grok") }, { k: "default", l: "Grok", d: path.join(home, ".config", "grok") });
  targets.cursor.push({ k: "default", l: "Cursor", d: path.join(home, ".cursor") });
  targets.agy.push({ k: "default", l: "Antigravity", d: path.join(home, ".gemini", "antigravity-cli") }, { k: "default", l: "Antigravity", d: path.join(home, ".gemini", "antigravity") });

  for (const ep of cfg.extraProfiles || []) {
    if (targets[ep.provider]) targets[ep.provider].push({ k: ep.id, l: ep.label, d: expand(ep.configDir) });
  }
  for (const sd of cfg.profileScanDirs || []) {
    if (!targets[sd.provider]) continue;
    const base = expand(sd.parentDir);
    let ents; try { ents = fs.readdirSync(base, { withFileTypes: true }); } catch { continue; }
    for (const e of ents) {
      if (e.name.startsWith(".")) continue;
      const full = path.join(base, e.name);
      let isDir = e.isDirectory();
      if (!isDir) { try { isDir = fs.statSync(full).isDirectory(); } catch { isDir = false; } }
      if (!isDir) continue;
      targets[sd.provider].push({ k: "scan:" + sd.id + ":" + e.name, l: e.name, d: full });
    }
  }

  // Step A: Walk all configured dirs, deduplicating by physical file identity (dev:ino or realpath),
  // immediately accumulate cached unchanged files, and queue uncached files.
  let cachedDone = 0;
  const uncached = [];
  const seenPhys = new Set();
  function collectList(provider, profileKey, profileLabel, list, parseKind) {
    for (const item of list) {
      let physKey;
      try {
        physKey = item.dev !== undefined && item.i ? item.dev + ":" + item.i : fs.realpathSync(item.f);
      } catch {
        physKey = item.f;
      }
      if (seenPhys.has(physKey)) continue;
      seenPhys.add(physKey);
      active.add(item.f);
      const ex = cache.files[item.f];
      if (ex && ex.v === 4 && ex.p === provider && ex.k === profileKey && ex.s === item.s && ex.m === item.m && ex.i === item.i && prices.validData(ex.d) && prices.thresholdsMatch(ex.d, pricing)) {
        acc(provider, profileKey, profileLabel, ex.d);
        cachedDone += 1;
      } else {
        uncached.push({ provider, profileKey, profileLabel, f: item.f, s: item.s, m: item.m, i: item.i, parseKind });
      }
    }
  }

  if (enabled.claude !== false) {
    for (const t of targets.claude) collectList("claude", t.k, t.l, walk(path.join(t.d, "projects"), (n) => n.endsWith(".jsonl"), MAX_FILES), "claude");
  }
  if (enabled.codex !== false) {
    for (const t of targets.codex) {
      collectList("codex", t.k, t.l, walk(path.join(t.d, "sessions"), (n) => n.endsWith(".jsonl"), MAX_FILES), "codex");
      collectList("codex", t.k, t.l, walk(path.join(t.d, "archived_sessions"), (n) => n.endsWith(".jsonl"), MAX_FILES), "codex");
    }
  }
  if (enabled.grok !== false) {
    for (const t of targets.grok) {
      collectList("grok", t.k, t.l, walk(path.join(t.d, "sessions"), (n) => n === "usage.json" || n.endsWith(".jsonl"), MAX_FILES), "grok");
    }
  }
  if (enabled.cursor !== false) {
    for (const t of targets.cursor) {
      collectList("cursor", t.k, t.l, walk(path.join(t.d, "usage"), (n) => n.endsWith(".jsonl"), MAX_FILES), "grok");
    }
  }
  let DatabaseSync = null;
  if (enabled.agy !== false) {
    try { DatabaseSync = require("node:sqlite").DatabaseSync || null; } catch {}
    if (DatabaseSync) {
      const uuidPat = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}\\.db$/i;
      for (const t of targets.agy) {
        const convDir = path.join(t.d, "conversations");
        let names; try { names = fs.readdirSync(convDir); } catch { continue; }
        for (const name of names) {
          if (!uuidPat.test(name)) continue;
          const f = path.join(convDir, name);
          let st; try { st = fs.statSync(f); if (!st.isFile()) continue; } catch { continue; }
          let ws = 0, wm = 0;
          try { const wst = fs.statSync(f + "-wal"); ws = wst.size; wm = wst.mtimeMs; } catch {}
          const mm = Math.trunc(Math.max(st.mtimeMs, wm));
          if (mm < cutoffMs) continue;
          const sz = st.size + ws;
          active.add(f);
          const ex = cache.files[f];
          if (ex && ex.v === 4 && ex.p === "agy" && ex.k === t.k && ex.s === sz && ex.m === mm && ex.i === st.ino && prices.validData(ex.d) && prices.thresholdsMatch(ex.d, pricing)) {
            acc("agy", t.k, t.l, ex.d);
            cachedDone += 1;
          } else {
            uncached.push({ provider: "agy", profileKey: t.k, profileLabel: t.l, f, s: sz, m: mm, i: st.ino, parseKind: "agy" });
          }
        }
      }
    }
  }

  // Step B: Sort uncached files newest-mtime first and scan within time budget.
  uncached.sort((a, b) => b.m - a.m);
  const filesTotal = cachedDone + uncached.length;
  let parsedCount = 0;
  for (let idx = 0; idx < uncached.length; idx++) {
    if (Date.now() - startMs >= BUDGET_MS) break;
    const item = uncached[idx];
    let d;
    if (item.parseKind === "claude") d = parseClaude(item.f);
    else if (item.parseKind === "codex") d = parseCodex(item.f);
    else if (item.parseKind === "agy") d = DatabaseSync ? parseAgyDb(item.f, DatabaseSync) : { tokenBuckets: [] };
    else d = parseGrokOrCursor(item.f);
    const thresholdsUsed = prices.thresholdsFor(d, pricing);
    if (Object.keys(thresholdsUsed).length > 0) d.thresholdsUsed = thresholdsUsed;
    cache.files[item.f] = { p: item.provider, k: item.profileKey, s: item.s, m: item.m, i: item.i, v: 4, d };
    dirty = true;
    acc(item.provider, item.profileKey, item.profileLabel, d);
    parsedCount += 1;
    if (parsedCount % 200 === 0 && dirty) flushCache();
  }

  const filesDone = cachedDone + parsedCount;
  const remaining = uncached.length - parsedCount;

  // Step C: Only prune cache on complete scan; always flush dirty cache and emit JSON stdout.
  if (remaining === 0) {
    for (const k of Object.keys(cache.files)) {
      if (!active.has(k)) { delete cache.files[k]; dirty = true; }
    }
  }
  flushCache();

  // Never send a partial bucket list as a complete estimate. Keep legacy
  // totals, bounded reported charges, and host day if a profile or the
  // combined SSH response exceeds its bucket cap or byte budget.
  let budget = 512 * 1024;
  const profiles = [];
  for (const { provider, profileKey, profileLabel, spend } of aggs.values()) {
    const data = spend.data();
    const totals = prices.summarize(data, provider, pricing, todayKey);
    if (!totals.thirtyDaysUsd && !totals.tokens30d) continue;
    const profile = {
      provider, profileKey, profileLabel, ...totals, todayKey,
      ...(data.reported && data.reported.length && data.reported.length <= 30 ? { reported: data.reported } : {}),
    };
    if (data.tokenBuckets.length && data.tokenBuckets.length <= 2000) {
      const size = Buffer.byteLength(JSON.stringify(data.tokenBuckets));
      if (size <= budget) {
        profile.tokenBuckets = data.tokenBuckets;
        budget -= size;
      }
    }
    profiles.push(profile);
  }
  const partial = remaining > 0 ? { filesDone, filesTotal } : null;
  process.stdout.write(JSON.stringify({ schemaVersion: 1, partial, profiles }) + "\\n");

  // Step D: Spawn single lock-guarded detached background worker to finish remaining history.
  if (remaining > 0 && !isBg && cfg.spawnBg !== false) {
    if (typeof __filename === "string" && __filename && fs.existsSync(__filename)) {
      let locked = false;
      try {
        const ls = fs.statSync(lockPath);
        if (Date.now() - ls.mtimeMs < 90_000) locked = true;
        else { try { fs.unlinkSync(lockPath); } catch {} }
      } catch {}
      if (!locked) {
        let acquired = false;
        try {
          fs.mkdirSync(cacheDir, { recursive: true });
          fs.writeFileSync(lockPath, String(process.pid), { encoding: "utf8", mode: 0o600, flag: "wx" });
          acquired = true;
          const bgCfg = JSON.stringify({ ...cfg, bg: true, budgetMs: 90_000, lockFile: lockPath });
          const child = spawn(process.execPath, [__filename, bgCfg], { detached: true, stdio: "ignore" });
          child.unref();
        } catch {
          if (acquired) {
            try { fs.unlinkSync(lockPath); } catch {}
          }
        }
      }
    }
  }
} finally {
  if (isBg) {
    try { if (cfg.lockFile) fs.unlinkSync(cfg.lockFile); } catch {}
  }
}
`.trim();

const CLAUDE_PROBE_NODE_SCRIPT = [
  'const { spawn } = require("node:child_process");',
  'const env = { ...process.env };',
  'if (process.argv[1]) env.CLAUDE_CONFIG_DIR = process.argv[1];',
  'const c = spawn("claude", ["-p", "--no-session-persistence", "--setting-sources", "user", "--settings", \'{"disableAllHooks":true}\', "--input-format", "stream-json", "--output-format", "stream-json", "--verbose"], { env, stdio: ["pipe", "pipe", "pipe"] });',
  'const iReq = JSON.stringify({ type: "control_request", request_id: "i1", request: { subtype: "initialize" } }) + "\\n";',
  'const uReq = JSON.stringify({ type: "control_request", request_id: "u1", request: { subtype: "get_usage", skip_behaviors: true, skipBehaviors: true } }) + "\\n";',
  'const META_KEYS = ["email","accountEmail","accountUuid","account_uuid","accountId","account_id","organizationUuid","organization_uuid","organizationName","organization_name","orgName","subscriptionType","subscription_type","plan","plan_label","planLabel","tokenSource","token_source"];',
  'const USAGE_KEYS = ["limits","rate_limits","rateLimits","rate_limits_available","rateLimitsAvailable","five_hour","fiveHour","seven_day","sevenDay","model_scoped","modelScoped","extra_usage","extraUsage","spend","usage"];',
  'const hasUsageKeys = (x) => Boolean(x && typeof x === "object" && !Array.isArray(x) && Object.keys(x).some((k) => USAGE_KEYS.includes(k) || k.startsWith("seven_day_")));',
  'const pickMeta = (src) => {',
  '  if (!src || typeof src !== "object" || Array.isArray(src)) return undefined;',
  '  const out = {};',
  '  for (const k of META_KEYS) { if (typeof src[k] === "string" && src[k].trim()) out[k] = src[k]; }',
  '  if (typeof src.account === "string" && src.account.trim()) out.account = src.account;',
  '  else if (src.account && typeof src.account === "object" && !Array.isArray(src.account)) {',
  '    const acct = {};',
  '    for (const k of META_KEYS) { if (typeof src.account[k] === "string" && src.account[k].trim()) acct[k] = src.account[k]; }',
  '    if (Object.keys(acct).length) out.account = acct;',
  '  }',
  '  return Object.keys(out).length ? out : undefined;',
  '};',
  'const projectInit = (o) => {',
  '  const resp = o.response && typeof o.response === "object" && !Array.isArray(o.response) ? o.response : null;',
  '  const inner = resp && resp.response && typeof resp.response === "object" && !Array.isArray(resp.response) ? resp.response : null;',
  '  const out = {};',
  '  if (typeof o.type === "string") out.type = o.type;',
  '  if (typeof o.request_id === "string") out.request_id = o.request_id;',
  '  const topMeta = pickMeta(o); if (topMeta) Object.assign(out, topMeta);',
  '  if (resp) {',
  '    const r = {};',
  '    for (const k of ["request_id","subtype","error","message"]) { if (typeof resp[k] === "string") r[k] = resp[k]; }',
  '    const rMeta = pickMeta(resp); if (rMeta) Object.assign(r, rMeta);',
  '    const iMeta = pickMeta(inner); if (iMeta) r.response = iMeta;',
  '    out.response = r;',
  '  }',
  '  const line = JSON.stringify(out);',
  '  return Buffer.byteLength(line, "utf8") <= 4096 ? line : JSON.stringify({ type: out.type, request_id: out.request_id });',
  '};',
  'let buf = "", sentU = false, cr = 0, done = false;',
  'const end = (code) => { if (done) return; done = true; clearTimeout(t); clearTimeout(fb); try { c.stdin.end(); } catch {} try { c.kill("SIGTERM"); } catch {} process.exit(code); };',
  'const sendU = () => { if (sentU || done) return; sentU = true; clearTimeout(fb); try { c.stdin.write(uReq); } catch {} };',
  'const t = setTimeout(() => end(124), 6000);',
  'const fb = setTimeout(sendU, 3000);',
  'const handle = (raw) => {',
  '  const line = raw.trim();',
  '  if (!line.startsWith("{")) return;',
  '  try {',
  '    const o = JSON.parse(line);',
  '    if (!o || typeof o !== "object" || Array.isArray(o)) return;',
  '    const resp = o.response && typeof o.response === "object" && !Array.isArray(o.response) ? o.response : null;',
  '    const inner = resp && resp.response && typeof resp.response === "object" && !Array.isArray(resp.response) ? resp.response : resp;',
  '    const rid = o.request_id || (resp && resp.request_id);',
  '    const isUsage = rid === "u1" || hasUsageKeys(o) || hasUsageKeys(resp) || hasUsageKeys(inner);',
  '    const isInit = rid === "i1" || (o.type === "control_response" && !isUsage);',
  '    if (isInit) {',
  '      process.stdout.write(projectInit(o) + "\\n");',
  '    } else if (!o.type || o.type === "control_response" || isUsage) {',
  '      process.stdout.write(JSON.stringify(o) + "\\n");',
  '    }',
  '    if (o.type === "control_response") {',
  '      cr += 1;',
  '      if (rid === "u1" || (sentU && cr >= 2)) { end(0); return; }',
  '      if (rid === "i1" || !sentU) sendU();',
  '    }',
  '  } catch {}',
  '};',
  'const flushBuf = () => { if (buf.trim()) { const rem = buf; buf = ""; handle(rem); } };',
  'c.on("error", (e) => { process.stderr.write(String(e.message || e) + "\\n"); end(1); });',
  'c.stdin.on("error", () => {});',
  'c.stdout.setEncoding("utf8");',
  'c.stdout.on("data", (d) => {',
  '  buf += d.toString("utf8");',
  '  let nl;',
  '  while ((nl = buf.indexOf("\\n")) >= 0) {',
  '    const line = buf.slice(0, nl);',
  '    buf = buf.slice(nl + 1);',
  '    handle(line);',
  '    if (done) return;',
  '  }',
  '});',
  'c.stdout.on("end", () => { if (!done) flushBuf(); });',
  'let errBytes = 0;',
  'c.stderr.on("data", (d) => {',
  '  if (errBytes < 2048) { process.stderr.write(d.subarray(0,2048-errBytes)); process.stderr.write("\\n"); }',
  '  errBytes += d.length;',
  '});',
  'c.on("close", (code) => { if (!done) flushBuf(); end(code == null ? 0 : code); });',
  'try { c.stdin.write(iReq); } catch {}',
].join("\n");

const CLAUDE_PROBE_PYTHON_SCRIPT = [
  'import json, os, select, subprocess, sys, time',
  'env = dict(os.environ)',
  'if len(sys.argv) > 1 and sys.argv[1]: env["CLAUDE_CONFIG_DIR"] = sys.argv[1]',
  'p = subprocess.Popen(["claude", "-p", "--no-session-persistence", "--setting-sources", "user", "--settings", \'{"disableAllHooks":true}\', "--input-format", "stream-json", "--output-format", "stream-json", "--verbose"], stdin=subprocess.PIPE, stdout=subprocess.PIPE, stderr=subprocess.PIPE, env=env)',
  'i_req = b\'{"type":"control_request","request_id":"i1","request":{"subtype":"initialize"}}\\n\'',
  'u_req = b\'{"type":"control_request","request_id":"u1","request":{"subtype":"get_usage","skip_behaviors":true,"skipBehaviors":true}}\\n\'',
  'META_KEYS = ("email","accountEmail","accountUuid","account_uuid","accountId","account_id","organizationUuid","organization_uuid","organizationName","organization_name","orgName","subscriptionType","subscription_type","plan","plan_label","planLabel","tokenSource","token_source")',
  'USAGE_KEYS = ("limits","rate_limits","rateLimits","rate_limits_available","rateLimitsAvailable","five_hour","fiveHour","seven_day","sevenDay","model_scoped","modelScoped","extra_usage","extraUsage","spend","usage")',
  'def has_usage(x): return isinstance(x, dict) and any(k in USAGE_KEYS or str(k).startswith("seven_day_") for k in x)',
  'def pick_meta(src):',
  '    if not isinstance(src, dict): return None',
  '    out = {k: src[k] for k in META_KEYS if isinstance(src.get(k), str) and src[k].strip()}',
  '    acct = src.get("account")',
  '    if isinstance(acct, str) and acct.strip(): out["account"] = acct',
  '    elif isinstance(acct, dict):',
  '        am = {k: acct[k] for k in META_KEYS if isinstance(acct.get(k), str) and acct[k].strip()}',
  '        if am: out["account"] = am',
  '    return out or None',
  'def project_init(o):',
  '    out = {}',
  '    if isinstance(o.get("type"), str): out["type"] = o["type"]',
  '    if isinstance(o.get("request_id"), str): out["request_id"] = o["request_id"]',
  '    tm = pick_meta(o)',
  '    if tm: out.update(tm)',
  '    resp = o.get("response")',
  '    if isinstance(resp, dict):',
  '        r = {k: resp[k] for k in ("request_id","subtype","error","message") if isinstance(resp.get(k), str)}',
  '        rm = pick_meta(resp)',
  '        if rm: r.update(rm)',
  '        im = pick_meta(resp.get("response"))',
  '        if im: r["response"] = im',
  '        out["response"] = r',
  '    s = json.dumps(out, separators=(",", ":"))',
  '    if len(s.encode("utf-8")) > 4096: s = json.dumps({k: out[k] for k in ("type","request_id") if k in out}, separators=(",", ":"))',
  '    return s',
  'try: p.stdin.write(i_req); p.stdin.flush()',
  'except Exception: pass',
  'err = b""',
  'streams = [p.stdout, p.stderr]',
  'sent_u, cr, buf, t0 = False, 0, b"", time.monotonic()',
  'def handle(raw):',
  '    global sent_u, cr',
  '    s = raw.strip()',
  '    if not s.startswith(b"{"): return False',
  '    try: o = json.loads(s.decode("utf-8", "replace"))',
  '    except Exception: return False',
  '    if not isinstance(o, dict): return False',
  '    resp = o.get("response") if isinstance(o.get("response"), dict) else None',
  '    inner = resp.get("response") if (resp and isinstance(resp.get("response"), dict)) else resp',
  '    rid = o.get("request_id") or (resp.get("request_id") if resp else None)',
  '    is_u = rid == "u1" or has_usage(o) or has_usage(resp) or has_usage(inner)',
  '    is_i = rid == "i1" or (o.get("type") == "control_response" and not is_u)',
  '    if is_i:',
  '        print(project_init(o), flush=True)',
  '    elif not o.get("type") or o.get("type") == "control_response" or is_u:',
  '        print(json.dumps(o, separators=(",", ":")), flush=True)',
  '    if o.get("type") == "control_response":',
  '        cr += 1',
  '        if rid == "u1" or (sent_u and cr >= 2): return True',
  '        if rid == "i1" or not sent_u:',
  '            sent_u = True',
  '            try: p.stdin.write(u_req); p.stdin.flush()',
  '            except Exception: pass',
  '    return False',
  'exited_ok = False',
  'while time.monotonic() - t0 < 6.0:',
  '    if not sent_u and time.monotonic() - t0 >= 3.0:',
  '        sent_u = True',
  '        try: p.stdin.write(u_req); p.stdin.flush()',
  '        except Exception: pass',
  '    r, _, _ = select.select(streams, [], [], 0.2)',
  '    if p.stderr in r:',
  '        chunk = os.read(p.stderr.fileno(), 8192)',
  '        if not chunk: streams.remove(p.stderr)',
  '        err = (err + chunk)[:2048]',
  '    if p.stdout in r:',
  '        chunk = os.read(p.stdout.fileno(), 8192)',
  '        if not chunk:',
  '            if buf.strip() and handle(buf): exited_ok = True',
  '            buf = b""',
  '            break',
  '        buf += chunk',
  '        while b"\\n" in buf:',
  '            line, buf = buf.split(b"\\n", 1)',
  '            if handle(line): exited_ok = True; break',
  '        if exited_ok: break',
  '    if not r and p.poll() is not None: break',
  'if not exited_ok and buf.strip():',
  '    if handle(buf): exited_ok = True',
  'try: p.stdin.close()',
  'except Exception: pass',
  'try: p.terminate()',
  'except Exception: pass',
  'if exited_ok: sys.exit(0)',
  'if err: sys.stderr.buffer.write(err); sys.stderr.buffer.flush()',
  'sys.exit(p.returncode if p.returncode is not None else 124)',
].join("\n");

const CODEX_LIVE_NODE_SCRIPT = [
  'const { spawn } = require("node:child_process");',
  'const env = { ...process.env };',
  'if (process.argv[1]) env.CODEX_HOME = process.argv[1];',
  'const c = spawn("codex", ["app-server"], { env, stdio: ["pipe", "pipe", "pipe"] });',
  'const iReq = JSON.stringify({ jsonrpc: "2.0", id: 1, method: "initialize", params: { clientInfo: { name: "adari", version: "0.1.4" } } }) + "\\n";',
  'const rReq = JSON.stringify({ jsonrpc: "2.0", id: 2, method: "account/rateLimits/read", params: null }) + "\\n";',
  'let buf = "", sentR = false, done = false;',
  'const end = (code) => { if (done) return; done = true; clearTimeout(t); try { c.stdin.end(); } catch {} try { c.kill("SIGTERM"); } catch {} process.exit(code); };',
  'const t = setTimeout(() => end(124), 6000);',
  'const handle = (raw) => {',
  '  const line = raw.trim();',
  '  if (!line.startsWith("{")) return;',
  '  try {',
  '    const o = JSON.parse(line);',
  '    if (o && o.id === 1 && !sentR) { sentR = true; try { c.stdin.write(rReq); } catch {} }',
  '    else if (o && o.id === 2) {',
  '      if (o.result && typeof o.result === "object") { process.stdout.write(line + "\\n"); end(0); }',
  '      else end(1);',
  '    }',
  '  } catch {}',
  '};',
  'c.on("error", () => end(1));',
  'c.stdout.on("data", (d) => {',
  '  buf += d.toString("utf8");',
  '  let nl;',
  '  while ((nl = buf.indexOf("\\n")) >= 0) {',
  '    handle(buf.slice(0, nl));',
  '    buf = buf.slice(nl + 1);',
  '    if (done) return;',
  '  }',
  '});',
  'c.on("close", (code) => { if (!done && buf.trim()) handle(buf); end(code == null ? 1 : code); });',
  'try { c.stdin.write(iReq); } catch {}',
].join("\n");

const CODEX_TAIL_NODE_SCRIPT = [
  'const fs = require("node:fs"), p = require("node:path");',
  'const files = [];',
  'const roots = [p.join(process.argv[1], "sessions"), p.join(process.argv[1], "archived_sessions")];',
  'let n = 0;',
  'for (const r of roots) {',
  '  if (!fs.existsSync(r)) continue;',
  '  const st = [r];',
  '  while (st.length && n < 2500) {',
  '    const d = st.pop(); let es; try { es = fs.readdirSync(d, { withFileTypes: true }); } catch { continue; }',
  '    for (const e of es) {',
  '      n++; const f = p.join(d, e.name);',
  '      if (e.isDirectory()) st.push(f);',
  '      else if (e.isFile() && e.name.endsWith(".jsonl")) {',
  '        try { const s = fs.statSync(f); files.push({ f, m: s.mtimeMs, s: s.size }); } catch {}',
  '      }',
  '    }',
  '  }',
  '}',
  'files.sort((a, b) => b.m - a.m);',
  'for (const item of files.slice(0, 5)) {',
  '  let fd;',
  '  try {',
  '    const len = Math.min(item.s, 262144);',
  '    if (len <= 0) continue;',
  '    fd = fs.openSync(item.f, "r");',
  '    const buf = Buffer.alloc(len);',
  '    const rd = fs.readSync(fd, buf, 0, len, Math.max(0, item.s - len));',
  '    const ls = buf.subarray(0, rd).toString("utf8").split(/\\r?\\n/).filter((l) => l.includes("rate_limits"));',
  '    if (ls.length > 0) {',
  '      const main = ls.some((l) => {',
  '        try {',
  '          const o = JSON.parse(l);',
  '          const rl = (o.payload && o.payload.rate_limits) || o.rate_limits;',
  '          if (!rl || typeof rl !== "object") return false;',
  '          const lid = rl.limit_id || rl.limitId;',
  '          if (typeof lid === "string" && lid.trim() && lid.trim().toLowerCase() !== "codex") return false;',
  '          return Boolean(rl.primary || rl.secondary || rl.five_hour || rl.fiveHour || rl.weekly);',
  '        } catch { return false; }',
  '      });',
  '      if (main) { process.stdout.write(Math.floor(item.m / 1000) + "\\n" + ls.slice(-20).join("\\n") + "\\n"); process.exit(0); }',
  '    }',
  '  } catch {} finally { if (fd !== undefined) try { fs.closeSync(fd); } catch {} }',
  '}',
].join("\n");

const PEER_PING_NODE_SCRIPT = `
const net = require("node:net");
const p = process.argv[1];
if (!p) process.exit(0);
const s = net.createConnection(p);
let finished = false;
const done = () => {
  if (finished) return;
  finished = true;
  clearTimeout(timer);
  try { s.destroy(); } catch {}
  process.exit(0);
};
const timer = setTimeout(done, 5500);
s.on("connect", () => {
  try { s.write('{"op":"refresh"}\\n'); } catch { done(); }
});
let buf = "";
s.on("data", (chunk) => {
  buf += chunk.toString("utf8");
  if (buf.includes("\\n")) done();
});
s.on("error", done);
s.on("end", done);
`.trim();

const PEER_FRESH_NODE_SCRIPT = `
const fs = require("node:fs"), path = require("node:path");
try {
  const p = process.argv[1];
  const cfg = JSON.parse(process.argv[2]);
  const freshMs = Math.max(60000, Number(process.argv[3]) || 1200000);
  const claudeHeadless = process.argv[4] !== "0";
  const st = fs.lstatSync(p);
  if (!st.isFile() || st.size > 2097152) throw Error();
  const data = JSON.parse(fs.readFileSync(p, "utf8"));
  if (!data || data.schemaVersion !== 1 || !Array.isArray(data.providers)) {
    process.stdout.write("0 0\\n,\\n");
    process.exit(0);
  }
  const written = Date.parse(data.writtenAt);
  const now = Date.now();
  const age = now - written;
  const outerFresh = Number.isFinite(written) && age >= -60000 && age <= freshMs;
  const isFreshLiveCard = (card) => {
    if (!card || (card.status && card.status !== "ok") || card.stale === true) return false;
    if (!Array.isArray(card.windows) || card.windows.length === 0) return false;
    const cTs = Date.parse(card.checkedAt);
    const obs = Number.isFinite(cTs) ? Math.min(written, cTs) : written;
    const cAge = now - obs;
    return Number.isFinite(cAge) && cAge >= -60000 && cAge <= freshMs;
  };
  const coveredKeys = new Set();
  if (outerFresh) {
    for (const card of data.providers) {
      if (isFreshLiveCard(card)) {
        coveredKeys.add(String(card.provider) + ":" + String(card.profileKey || "default"));
      }
    }
  }
  const home = process.env.HOME || "";
  const expand = (d) => d === "~" ? home : (d.startsWith("~/") ? path.join(home, d.slice(2)) : d);
  const liveEnabled = (prov) => {
    if (!cfg || !cfg.enabled || cfg.enabled[prov] === false) return false;
    if (prov === "claude") return claudeHeadless;
    return prov === "codex" || prov === "agy";
  };
  const caps = { claude: 16, codex: 8, agy: 16 };
  const counts = { claude: 0, codex: 0, agy: 0 };
  const required = [];
  for (const x of (cfg.extraProfiles || [])) {
    if (!liveEnabled(x.provider)) continue;
    if (counts[x.provider] >= caps[x.provider]) continue;
    try {
      if (!fs.statSync(expand(x.configDir)).isDirectory()) continue;
    } catch { continue; }
    counts[x.provider] += 1;
    required.push(x.provider + ":" + x.id);
  }
  for (const d of (cfg.profileScanDirs || [])) {
    if (!liveEnabled(d.provider)) continue;
    const base = expand(d.parentDir);
    let entries;
    try { entries = fs.readdirSync(base).sort(); } catch { continue; }
    for (const bn of entries) {
      if (counts[d.provider] >= caps[d.provider]) break;
      if (!bn || bn.startsWith(".") || /[\\x00-\\x1f\\x7f]/.test(bn)) continue;
      try {
        if (!fs.statSync(path.join(base, bn)).isDirectory()) continue;
      } catch { continue; }
      counts[d.provider] += 1;
      required.push(d.provider + ":scan:" + d.id + ":" + bn);
    }
  }
  const allSeatsCovered = required.every((k) => coveredKeys.has(k));
  const allLiveCardsHealthy = data.providers.every((card) => {
    if (!card || !liveEnabled(card.provider)) return true;
    if (card.provider === "agy" && card.status === "unavailable" && /not installed/i.test(String(card.message || ""))) return true;
    const key = String(card.provider) + ":" + String(card.profileKey || "default");
    return coveredKeys.has(key);
  });
  const fresh = outerFresh && allSeatsCovered && allLiveCardsHealthy && coveredKeys.size > 0 ? 1 : 0;
  const hasSpend = data.hostSpend && typeof data.hostSpend === "object" && !data.hostSpend.partial ? 1 : 0;
  const coveredLine = outerFresh && coveredKeys.size > 0 ? ("," + Array.from(coveredKeys).join(",") + ",") : ",";
  process.stdout.write(fresh + " " + hasSpend + "\\n" + coveredLine + "\\n");
} catch {
  process.stdout.write("0 0\\n,\\n");
}
`.trim();

const PEER_FRESH_PYTHON_SCRIPT = `
import datetime, json, os, re, stat, sys, time
try:
    p = sys.argv[1]
    cfg = json.loads(sys.argv[2])
    fresh_ms = max(60000.0, float(sys.argv[3]) if len(sys.argv) > 3 else 1200000.0)
    claude_headless = (sys.argv[4] != "0") if len(sys.argv) > 4 else True
    st = os.lstat(p)
    if not stat.S_ISREG(st.st_mode) or st.st_size > 2097152:
        raise RuntimeError()
    with open(p, "r", encoding="utf-8") as fh:
        data = json.load(fh)
    if not isinstance(data, dict) or data.get("schemaVersion") != 1 or not isinstance(data.get("providers"), list):
        sys.stdout.write("0 0\\n,\\n")
        sys.exit(0)
    def parse_ts(s):
        if not isinstance(s, str) or not s:
            return None
        v = s.strip()
        if v.endswith("Z") or v.endswith("z"):
            v = v[:-1] + "+00:00"
        v = re.sub(r"\\.(\\d+)", lambda m: "." + (m.group(1) + "000000")[:6], v, count=1)
        try:
            dt = datetime.datetime.fromisoformat(v)
            if dt.tzinfo is None:
                dt = dt.replace(tzinfo=datetime.timezone.utc)
            return dt.timestamp() * 1000.0
        except Exception:
            return None
    written = parse_ts(data.get("writtenAt"))
    now = time.time() * 1000.0
    outer_fresh = written is not None and -60000.0 <= (now - written) <= fresh_ms
    def is_fresh_live(card):
        if not isinstance(card, dict):
            return False
        st_val = card.get("status")
        if (st_val and st_val != "ok") or card.get("stale") is True:
            return False
        wins = card.get("windows")
        if not isinstance(wins, list) or len(wins) == 0:
            return False
        cts = parse_ts(card.get("checkedAt"))
        obs = min(written, cts) if cts is not None else written
        c_age = now - obs
        return -60000.0 <= c_age <= fresh_ms
    covered = []
    covered_set = set()
    if outer_fresh:
        for card in data["providers"]:
            if is_fresh_live(card):
                k = str(card.get("provider")) + ":" + str(card.get("profileKey") or "default")
                if k not in covered_set:
                    covered_set.add(k)
                    covered.append(k)
    home = os.environ.get("HOME") or ""
    def expand(d):
        if d == "~":
            return home
        if isinstance(d, str) and d.startswith("~/"):
            return os.path.join(home, d[2:])
        return str(d or "")
    enabled = cfg.get("enabled") if isinstance(cfg, dict) and isinstance(cfg.get("enabled"), dict) else {}
    def live_enabled(prov):
        if enabled.get(prov) is False:
            return False
        if prov == "claude":
            return claude_headless
        return prov in ("codex", "agy")
    caps = {"claude": 16, "codex": 8, "agy": 16}
    counts = {"claude": 0, "codex": 0, "agy": 0}
    required = []
    for x in (cfg.get("extraProfiles") or []):
        if not isinstance(x, dict):
            continue
        prov = x.get("provider")
        if not live_enabled(prov) or counts.get(prov, 0) >= caps.get(prov, 0):
            continue
        if not os.path.isdir(expand(x.get("configDir"))):
            continue
        counts[prov] += 1
        required.append(str(prov) + ":" + str(x.get("id")))
    for d in (cfg.get("profileScanDirs") or []):
        if not isinstance(d, dict):
            continue
        prov = d.get("provider")
        if not live_enabled(prov):
            continue
        base = expand(d.get("parentDir"))
        try:
            entries = sorted(os.listdir(base))
        except Exception:
            continue
        for bn in entries:
            if counts.get(prov, 0) >= caps.get(prov, 0):
                break
            if not bn or bn.startswith(".") or any(ord(ch) < 32 or ord(ch) == 127 for ch in bn):
                continue
            if not os.path.isdir(os.path.join(base, bn)):
                continue
            counts[prov] += 1
            required.append(str(prov) + ":scan:" + str(d.get("id")) + ":" + bn)
    all_seats = all(k in covered_set for k in required)
    all_healthy = True
    for card in data["providers"]:
        if not isinstance(card, dict):
            continue
        prov = card.get("provider")
        if not live_enabled(prov):
            continue
        if prov == "agy" and card.get("status") == "unavailable" and "not installed" in str(card.get("message") or "").lower():
            continue
        k = str(prov) + ":" + str(card.get("profileKey") or "default")
        if k not in covered_set:
            all_healthy = False
            break
    fresh = 1 if (outer_fresh and all_seats and all_healthy and len(covered_set) > 0) else 0
    hs = data.get("hostSpend")
    has_spend = 1 if (isinstance(hs, dict) and not hs.get("partial")) else 0
    cov_line = ("," + ",".join(covered) + ",") if (outer_fresh and covered) else ","
    sys.stdout.write(f"{fresh} {has_spend}\\n{cov_line}\\n")
except Exception:
    sys.stdout.write("0 0\\n,\\n")
`.trim();

const AGY_JSON_CHECK_NODE_SCRIPT = `
const s = require("node:fs").readFileSync(0, "utf8");
let i = 0;
let attempts = 0;
while (attempts < 256 && (i = s.indexOf("{", i)) >= 0) {
  attempts += 1;
  let d = 0, q = false, e = false, end = -1;
  for (let j = i; j < s.length; j += 1) {
    const c = s[j];
    if (q) {
      if (e) e = false;
      else if (c === "\\\\") e = true;
      else if (c === "\\"") q = false;
    } else if (c === "\\"") {
      q = true;
    } else if (c === "{") {
      d += 1;
    } else if (c === "}") {
      d -= 1;
      if (d === 0) { end = j; break; }
    }
  }
  if (end > i) {
    try {
      const o = JSON.parse(s.slice(i, end + 1));
      if (o && typeof o === "object" && !Array.isArray(o)) {
        const r = (o.command && typeof o.command === "object" && o.command.data) || o.data || o;
        if (r && typeof r === "object" && Array.isArray(r.groups) && r.groups.length > 0) process.exit(0);
        if (typeof o.response === "string" && o.response.trim() !== "") process.exit(0);
      }
    } catch {}
  }
  i += 1;
}
process.exit(1);
`.trim();

/**
 * Bounded non-login POSIX `/bin/sh -c` probe that collects:
 * 0. `PEER_HOST_SNAPSHOT`: optional Adari-to-Adari local Unix socket refresh ping and sanitized snapshot fast-path,
 * 1. `AGY`: `agy usage --json` (fallback `agy usage`) for default + extra/scanned profiles,
 * 2. `CODEX_TAILS`: newest `*.jsonl` by mtime inside `<dir>/sessions` + epoch mtime,
 * 3. `CLAUDE_QUOTAS`: zero-token headless `get_usage` for default + extra/scanned `CLAUDE_CONFIG_DIR`,
 * 4. `REMOTE_SPEND`: incremental read-only 30d spend & daily trend across all 5 providers (when `node` exists),
 * 5. `CUSTOM_CMD`: optional user-configured read-only quota commands matching this host,
 * 6. `VERSIONS`: CLI `--version` first lines for `herdr`, `claude`, `codex`, and `agy`.
 *
 * Strictly read-only on agent folders; never reads auth/keychain/cookie files.
 */
export function buildUsageProbeScript(token: string, options: UsageProbeOptions = {}): string {
  const m = usageProbeMarkers(token);
  const enabled = { ...defaultEnabledProviders(), ...options.enabledProviders };
  const hostId = options.hostId;
  const matchesHost = (entryHostId?: string): boolean =>
    entryHostId === undefined || entryHostId === "" || entryHostId === "*" || hostId === undefined || entryHostId === hostId;

  const extraProfiles = (options.extraProfiles ?? []).filter(
    (p) => matchesHost(p.hostId) && isSafeProfileDir(p.configDir),
  );
  const profileScanDirs = (options.profileScanDirs ?? []).filter(
    (d) => matchesHost(d.hostId) && isSafeProfileDir(d.parentDir),
  );
  const customCommands = (options.customQuotaCommands ?? []).filter(
    (c) => matchesHost(c.hostId) && isSafeCustomCommand(c.command),
  );
  const runClaudeProbe = enabled.claude !== false && options.claudeHeadlessProbe !== false;
  const runCodexLive = enabled.codex !== false && options.codexLiveProbe !== false;
  const runRemoteSpend = options.includeRemoteSpend !== false;
  const includePeerSnapshot = options.includePeerSnapshot !== false;
  const peerFreshMs = usagePeerFreshWindowMs(options.refreshMinutes);
  const probeConfigJson = JSON.stringify({
    enabled,
    extraProfiles: extraProfiles.map((p) => ({ id: p.id, provider: p.provider, label: p.label, configDir: p.configDir })),
    profileScanDirs: profileScanDirs.map((d) => ({ id: d.id, provider: d.provider, parentDir: d.parentDir })),
  });

  const lines: string[] = [
    'PATH="$HOME/.local/bin:$HOME/.claude/local:$HOME/.nvm/current/bin:$HOME/.bun/bin:$HOME/.cargo/bin:$HOME/.volta/bin:$HOME/.npm-global/bin:/opt/homebrew/bin:/usr/local/bin:/usr/bin:/bin:/snap/bin:${PATH:-}"',
    'for _node_bin in "$HOME"/.nvm/versions/node/*/bin; do [ ! -d "$_node_bin" ] || PATH="$PATH:$_node_bin"; done',
    "export PATH",
    "expand_dir() {",
    '  case "$1" in',
    '    "~") printf "%s" "$HOME" ;;',
    '    "~/"*) printf "%s/%s" "$HOME" "${1#??}" ;;',
    '    *) printf "%s" "$1" ;;',
    "  esac",
    "}",
    "run_timed() {",
    '  _sec="$1"; shift',
    "  if command -v perl >/dev/null 2>&1; then",
    '    perl -e \'alarm shift; exec @ARGV\' "$_sec" "$@"',
    "  elif command -v timeout >/dev/null 2>&1; then",
    '    timeout "$_sec" "$@"',
    "  else",
    '    "$@"',
    "  fi",
    "}",
    `printf '\\n%s\\n' ${shellQuote(m.begin)}`,
    "_peer_fresh=0",
    "_peer_has_spend=0",
    "_pf_covered=,",
    'peer_has() { case "$_pf_covered" in *,"$1",*) return 0 ;; *) return 1 ;; esac; }',
  ];

  // --- Section 0: PEER_HOST_SNAPSHOT (Adari-to-Adari peer fast-path) ---
  if (includePeerSnapshot) {
    lines.push(
      `_peer_sock="$HOME/${usagePeerSocketRelPath}"`,
      `_peer_file="$HOME/${usagePeerSnapshotRelPath}"`,
    );
    if (options.forceRefresh === true) {
      lines.push(
        'if [ -S "$_peer_sock" ] && command -v node >/dev/null 2>&1; then',
        `  run_timed 6 node -e ${shellQuote(PEER_PING_NODE_SCRIPT)} "$_peer_sock" >/dev/null 2>&1 || true`,
        "fi",
      );
    }
    const chFlag = runClaudeProbe ? "1" : "0";
    lines.push(
      // A remote mirror from this manager is for phone readers, not a new local observation.
      'if [ ! -L "$HOME/.cache" ] && [ ! -L "$HOME/.cache/adari" ] && [ ! -L "$_peer_file" ] && [ -f "$_peer_file" ] && [ -r "$_peer_file" ]' +
        (hostId ? ` && ! grep -Fq ${shellQuote('"hostId":' + JSON.stringify(hostId))} "$_peer_file"` : "") + "; then",
      `  printf '%s\\n' ${shellQuote(m.peerSnapshot)}`,
      '  head -c 2097152 "$_peer_file" 2>/dev/null',
      '  printf "\\n"',
      "  _pf_out=",
      "  if command -v node >/dev/null 2>&1; then",
      `    _pf_out=$(node -e ${shellQuote(PEER_FRESH_NODE_SCRIPT)} "$_peer_file" ${shellQuote(probeConfigJson)} ${peerFreshMs} ${chFlag} 2>/dev/null || printf '0 0\\n,\\n')`,
      "  elif command -v python3 >/dev/null 2>&1; then",
      `    _pf_out=$(python3 -c ${shellQuote(PEER_FRESH_PYTHON_SCRIPT)} "$_peer_file" ${shellQuote(probeConfigJson)} ${peerFreshMs} ${chFlag} 2>/dev/null || printf '0 0\\n,\\n')`,
      "  fi",
      '  if [ -n "$_pf_out" ]; then',
      '    _pf_res=$(printf \'%s\\n\' "$_pf_out" | head -n 1)',
      '    _pf_covered=$(printf \'%s\\n\' "$_pf_out" | sed -n \'2p\')',
      '    [ -n "$_pf_covered" ] || _pf_covered=,',
      '    case "$_pf_res" in',
      '      "1 1") _peer_fresh=1; _peer_has_spend=1 ;;',
      '      "1 0") _peer_fresh=1; _peer_has_spend=0 ;;',
      '      "0 1") _peer_fresh=0; _peer_has_spend=1 ;;',
      "    esac",
      "  fi",
      "fi",
    );
  }

  lines.push('if [ "$_peer_fresh" != "1" ]; then');

  // --- Section 1: AGY ---
  if (enabled.agy !== false) {
    lines.push(
      "agy_json_ok() {",
      '  [ "$1" = "0" ] || return 1',
      '  case "$2" in',
      '    *"{"*"}"*) ;;',
      "    *) return 1 ;;",
      "  esac",
      '  printf "%s" "$2" | grep -q \'"groups"\' || printf "%s" "$2" | grep -q \'"response"\' || return 1',
      "  if command -v node >/dev/null 2>&1; then",
      `    printf "%s" "$2" | node -e ${shellQuote(AGY_JSON_CHECK_NODE_SCRIPT)} >/dev/null 2>&1`,
      "    return $?",
      "  fi",
      "  return 0",
      "}",
      'if ! peer_has "agy:default" && command -v agy >/dev/null 2>&1; then',
      "  _t0=$(date +%s 2>/dev/null || echo 0)",
      "  OUT=$(run_timed 5 agy usage --json </dev/null 2>&1); CODE=$?",
      '  if agy_json_ok "$CODE" "$OUT"; then',
      "    MODE=json",
      "  else",
      "    _t1=$(date +%s 2>/dev/null || echo 0)",
      "    _rem=$((5 - (_t1 - _t0)))",
      '    if [ "$_t0" -le 0 ] 2>/dev/null || [ "$_t1" -lt "$_t0" ] 2>/dev/null; then _rem=5; fi',
      '    if [ "$_rem" -gt 0 ] 2>/dev/null; then',
      '      _txt=$(run_timed "$_rem" agy usage </dev/null 2>&1); _tcode=$?',
      '      if [ "$_tcode" = "0" ] && [ -n "$_txt" ]; then',
      '        OUT="$_txt"; CODE="$_tcode"; MODE=text',
      '      elif [ -z "$OUT" ] && [ -n "$_txt" ]; then',
      '        OUT="$_txt"; CODE="$_tcode"; MODE=text',
      "      else",
      "        MODE=text",
      "      fi",
      "    else",
      "      MODE=text",
      "    fi",
      "  fi",
      `  printf '%s %s\\n' ${shellQuote(m.agyMode)} "$MODE"`,
      `  printf '%s %s\\n' ${shellQuote(m.agyExit)} "$CODE"`,
      '  printf \'%s\\n\' "$OUT"',
      "else",
      `  printf '%s missing\\n' ${shellQuote(m.agyMode)}`,
      `  printf '%s 127\\n' ${shellQuote(m.agyExit)}`,
      "fi",
    );

    const agyExtras = extraProfiles.filter((p) => p.provider === "agy");
    const agyScans = profileScanDirs.filter((d) => d.provider === "agy");
    if (agyExtras.length > 0 || agyScans.length > 0) {
      lines.push(
        "probe_agy_extra() {",
        '  _pk="$1"; _pl="$2"; _pd=$(expand_dir "$3")',
        '  peer_has "agy:$_pk" && return 0',
        '  [ -d "$_pd" ] || return 0',
        "  if command -v agy >/dev/null 2>&1; then",
        "    _et0=$(date +%s 2>/dev/null || echo 0)",
        '    _out=$(ANTIGRAVITY_HOME="$_pd" AGY_HOME="$_pd" ANTIGRAVITY_CONFIG_DIR="$_pd" AGY_CONFIG_DIR="$_pd" run_timed 5 agy usage --json </dev/null 2>&1); _code=$?',
        '    if agy_json_ok "$_code" "$_out"; then',
        "      _mode=json",
        "    else",
        "      _et1=$(date +%s 2>/dev/null || echo 0)",
        "      _erem=$((5 - (_et1 - _et0)))",
        '      if [ "$_et0" -le 0 ] 2>/dev/null || [ "$_et1" -lt "$_et0" ] 2>/dev/null; then _erem=5; fi',
        '      if [ "$_erem" -gt 0 ] 2>/dev/null; then',
        '        _etxt=$(ANTIGRAVITY_HOME="$_pd" AGY_HOME="$_pd" ANTIGRAVITY_CONFIG_DIR="$_pd" AGY_CONFIG_DIR="$_pd" run_timed "$_erem" agy usage </dev/null 2>&1); _etcode=$?',
        '        if [ "$_etcode" = "0" ] && [ -n "$_etxt" ]; then',
        '          _out="$_etxt"; _code="$_etcode"; _mode=text',
        '        elif [ -z "$_out" ] && [ -n "$_etxt" ]; then',
        '          _out="$_etxt"; _code="$_etcode"; _mode=text',
        "        else",
        "          _mode=text",
        "        fi",
        "      else",
        "        _mode=text",
        "      fi",
        "    fi",
        `    printf '%s %s\\t%s\\t%s\\t%s\\n' ${shellQuote(m.agyExtra)} "$_pk" "$_pl" "$_mode" "$_code"`,
        '    printf \'%s\\n\' "$_out" | head -c 32768',
        '    printf "\\n"',
        "  fi",
        "}",
      );
      for (const ep of agyExtras) {
        lines.push(`probe_agy_extra ${shellQuote(sanitizeHeaderField(ep.id))} ${shellQuote(sanitizeHeaderField(ep.label))} ${shellQuote(ep.configDir)}`);
      }
      for (const sd of agyScans) {
        lines.push(
          `_sd=$(expand_dir ${shellQuote(sd.parentDir)})`,
          'if [ -d "$_sd" ]; then',
          '  for _sub in "$_sd"/*; do',
          '    [ -d "$_sub" ] || continue',
          '    _bn=$(basename "$_sub")',
          '    case "$_bn" in .* ) continue ;; esac',
          `    probe_agy_extra ${shellQuote("scan:" + sanitizeHeaderField(sd.id) + ":")}"$_bn" "$_bn" "$_sub"`,
          "  done",
          "fi",
        );
      }
    }
  } else {
    lines.push(
      `printf '%s missing\\n' ${shellQuote(m.agyMode)}`,
      `printf '%s 127\\n' ${shellQuote(m.agyExit)}`,
    );
  }

  // --- Section 2: CODEX_LIVE (`codex app-server` `account/rateLimits/read`) + CODEX_TAILS fallback ---
  if (enabled.codex !== false) {
    if (runCodexLive) {
      lines.push(
        "if command -v codex >/dev/null 2>&1 && command -v node >/dev/null 2>&1; then",
        '  _cl_tmp=$(mktemp -d "${TMPDIR:-/tmp}/adari-cl-XXXXXX" 2>/dev/null || echo "")',
        "  _cl_idx=0",
        "  spawn_codex_live() {",
        '    _pk="$1"; _pl="$2"; _cd="$3"; _i="$4"',
        '    _of="$_cl_tmp/$_i.out"; _cf="$_cl_tmp/$_i.code"; _mf="$_cl_tmp/$_i.meta"',
        '    printf "%s\\t%s" "$_pk" "$_pl" > "$_mf"',
        "    (",
        '      _ed=""',
        '      if [ -n "$_cd" ]; then _ed=$(expand_dir "$_cd"); fi',
        `      node -e ${shellQuote(CODEX_LIVE_NODE_SCRIPT)} "$_ed" >"$_of" 2>/dev/null`,
        '      printf "%s" "$?" > "$_cf"',
        "    ) &",
        "  }",
        '  if [ -n "$_cl_tmp" ]; then',
        '    if ! peer_has "codex:default"; then _cl_idx=$((_cl_idx + 1)); spawn_codex_live "default" "Codex" "" "$_cl_idx"; fi',
      );
      for (const ep of extraProfiles.filter((p) => p.provider === "codex")) {
        const epId = sanitizeHeaderField(ep.id);
        lines.push(
          `    if ! peer_has ${shellQuote("codex:" + epId)} && [ "$_cl_idx" -lt 8 ]; then`,
          `      _ed_chk=$(expand_dir ${shellQuote(ep.configDir)})`,
          '      if [ -d "$_ed_chk" ]; then',
          `        _cl_idx=$((_cl_idx + 1)); spawn_codex_live ${shellQuote(epId)} ${shellQuote(sanitizeHeaderField(ep.label))} ${shellQuote(ep.configDir)} "$_cl_idx"`,
          "      fi",
          "    fi",
        );
      }
      for (const sd of profileScanDirs.filter((d) => d.provider === "codex")) {
        const sdId = sanitizeHeaderField(sd.id);
        lines.push(
          `    _sd=$(expand_dir ${shellQuote(sd.parentDir)})`,
          '    if [ -d "$_sd" ]; then',
          '      for _sub in "$_sd"/*; do',
          '        [ -d "$_sub" ] || continue',
          '        _bn=$(basename "$_sub")',
          '        case "$_bn" in .* ) continue ;; esac',
          `        peer_has ${shellQuote("codex:scan:" + sdId + ":")}"$_bn" && continue`,
          '        [ "$_cl_idx" -lt 8 ] || break',
          `        _cl_idx=$((_cl_idx + 1)); spawn_codex_live ${shellQuote("scan:" + sdId + ":")}"$_bn" "$_bn" "$_sub" "$_cl_idx"`,
          "      done",
          "    fi",
        );
      }
      lines.push(
        "    wait",
        "    _j=1",
        '    while [ "$_j" -le "$_cl_idx" ]; do',
        '      if [ -s "$_cl_tmp/$_j.out" ]; then',
        '        _meta=$(cat "$_cl_tmp/$_j.meta" 2>/dev/null || echo "default\tCodex")',
        '        _code=$(cat "$_cl_tmp/$_j.code" 2>/dev/null || echo "1")',
        `        printf '%s %s\\t%s\\n' ${shellQuote(m.codexLive)} "$_meta" "$_code"`,
        '        head -c 65536 "$_cl_tmp/$_j.out" 2>/dev/null',
        '        printf "\\n"',
        "      fi",
        "      _j=$((_j + 1))",
        "    done",
        '    rm -rf "$_cl_tmp" 2>/dev/null || true',
        "  fi",
        "fi",
      );
    }
    lines.push(
      "probe_codex_dir() {",
      '  _pk="$1"; _pl="$2"; _cd=$(expand_dir "$3")',
      '  peer_has "codex:$_pk" && return 0',
      '  [ -d "$_cd/sessions" ] || [ -d "$_cd/archived_sessions" ] || return 0',
      '  _mt=0; _lines=""',
      "  if command -v node >/dev/null 2>&1; then",
      `    _out=$(node -e ${shellQuote(CODEX_TAIL_NODE_SCRIPT)} "$_cd" 2>/dev/null)`,
      '    if [ -n "$_out" ]; then',
      '      _mt=$(printf \'%s\\n\' "$_out" | head -n 1)',
      '      _lines=$(printf \'%s\\n\' "$_out" | tail -n +2)',
      "    fi",
      "  else",
      '    _cands=$(',
      '      for _r in "$_cd/sessions" "$_cd/archived_sessions"; do',
      '        [ -d "$_r" ] || continue',
      '        find "$_r" -type f -name "*.jsonl" 2>/dev/null | head -n 400 | while IFS= read -r _f; do',
      '          _cm=$(stat -f "%m" "$_f" 2>/dev/null || stat -c "%Y" "$_f" 2>/dev/null || echo 0)',
      '          printf \'%s\\t%s\\n\' "${_cm:-0}" "$_f"',
      "        done",
      "      done | sort -rn | head -n 5",
      "    )",
      '    while IFS=\'	\' read -r _cm _cf; do',
      '      [ -n "$_cf" ] && [ -f "$_cf" ] || continue',
      '      _cand_lines=$(tail -c 262144 "$_cf" 2>/dev/null | (grep -a "rate_limits" 2>/dev/null || grep "rate_limits") | tail -n 20)',
      '      if [ -n "$_cand_lines" ]; then',
      '        _mt="${_cm:-0}"',
      '        _lines="$_cand_lines"',
      "        break",
      "      fi",
      "    done <<ADARI_CODEX_EOF",
      "$_cands",
      "ADARI_CODEX_EOF",
      "  fi",
      '  [ -n "$_lines" ] || return 0',
      `  printf '%s %s\\t%s\\t%s\\n' ${shellQuote(m.codexTail)} "$_pk" "$_pl" "${"${_mt:-0}"}"`,
      '  printf \'%s\\n\' "$_lines"',
      "}",
      'probe_codex_dir "default" "Codex" "$HOME/.codex"',
    );
    for (const ep of extraProfiles.filter((p) => p.provider === "codex")) {
      lines.push(`probe_codex_dir ${shellQuote(sanitizeHeaderField(ep.id))} ${shellQuote(sanitizeHeaderField(ep.label))} ${shellQuote(ep.configDir)}`);
    }
    for (const sd of profileScanDirs.filter((d) => d.provider === "codex")) {
      lines.push(
        `_sd=$(expand_dir ${shellQuote(sd.parentDir)})`,
        'if [ -d "$_sd" ]; then',
        '  for _sub in "$_sd"/*; do',
        '    [ -d "$_sub" ] || continue',
        '    _bn=$(basename "$_sub")',
        '    case "$_bn" in .* ) continue ;; esac',
        `    probe_codex_dir ${shellQuote("scan:" + sanitizeHeaderField(sd.id) + ":")}"$_bn" "$_bn" "$_sub"`,
        "  done",
        "fi",
      );
    }
  }

  // --- Section 3: CLAUDE_QUOTAS (zero-token headless 2-step initialize -> get_usage, open stdin, 6s timeout) ---
  if (runClaudeProbe) {
    const initReqJson = JSON.stringify({ type: "control_request", request_id: "i1", request: { subtype: "initialize" } });
    const usageReqJson = JSON.stringify({
      type: "control_request",
      request_id: "u1",
      request: { subtype: "get_usage", skip_behaviors: true, skipBehaviors: true },
    });
    const claudeSettingsJson = '{"disableAllHooks":true}';
    lines.push(
      "if command -v claude >/dev/null 2>&1; then",
      '  _cq_tmp=$(mktemp -d "${TMPDIR:-/tmp}/adari-cq-XXXXXX" 2>/dev/null || echo "")',
      '  _cq_idx=0',
      "  spawn_claude_probe() {",
      '    _pk="$1"; _pl="$2"; _cd="$3"; _i="$4"',
      '    _of="$_cq_tmp/$_i.out"; _cf="$_cq_tmp/$_i.code"; _mf="$_cq_tmp/$_i.meta"',
      '    printf "%s\\t%s" "$_pk" "$_pl" > "$_mf"',
      "    (",
      '      _ed=""',
      '      if [ -n "$_cd" ]; then _ed=$(expand_dir "$_cd"); fi',
      "      if command -v node >/dev/null 2>&1; then",
      `        node -e ${shellQuote(CLAUDE_PROBE_NODE_SCRIPT)} "$_ed" >"$_of" 2>&1`,
      "      elif command -v python3 >/dev/null 2>&1; then",
      `        python3 -c ${shellQuote(CLAUDE_PROBE_PYTHON_SCRIPT)} "$_ed" >"$_of" 2>&1`,
      "      else",
      '        if [ -n "$_ed" ]; then',
      `          (printf '%s\\n' ${shellQuote(initReqJson)}; sleep 1; printf '%s\\n' ${shellQuote(usageReqJson)}; sleep 4) | CLAUDE_CONFIG_DIR="$_ed" run_timed 6 claude -p --no-session-persistence --setting-sources user --settings ${shellQuote(claudeSettingsJson)} --input-format stream-json --output-format stream-json --verbose >"$_of" 2>&1`,
      "        else",
      `          (printf '%s\\n' ${shellQuote(initReqJson)}; sleep 1; printf '%s\\n' ${shellQuote(usageReqJson)}; sleep 4) | run_timed 6 claude -p --no-session-persistence --setting-sources user --settings ${shellQuote(claudeSettingsJson)} --input-format stream-json --output-format stream-json --verbose >"$_of" 2>&1`,
      "        fi",
      "      fi",
      '      printf "%s" "$?" > "$_cf"',
      "    ) &",
      "  }",
      '  if [ -n "$_cq_tmp" ]; then',
      '    if ! peer_has "claude:default"; then _cq_idx=$((_cq_idx + 1)); spawn_claude_probe "default" "Claude" "" "$_cq_idx"; fi',
    );
    for (const ep of extraProfiles.filter((p) => p.provider === "claude")) {
      const epId = sanitizeHeaderField(ep.id);
      lines.push(
        `    if ! peer_has ${shellQuote("claude:" + epId)} && [ "$_cq_idx" -lt 16 ]; then`,
        `      _cq_idx=$((_cq_idx + 1)); spawn_claude_probe ${shellQuote(epId)} ${shellQuote(sanitizeHeaderField(ep.label))} ${shellQuote(ep.configDir)} "$_cq_idx"`,
        "    fi",
      );
    }
    for (const sd of profileScanDirs.filter((d) => d.provider === "claude")) {
      const sdId = sanitizeHeaderField(sd.id);
      lines.push(
        `    _sd=$(expand_dir ${shellQuote(sd.parentDir)})`,
        '    if [ -d "$_sd" ]; then',
        '      for _sub in "$_sd"/*; do',
        '        [ -d "$_sub" ] || continue',
        '        _bn=$(basename "$_sub")',
        '        case "$_bn" in .* ) continue ;; esac',
        `        peer_has ${shellQuote("claude:scan:" + sdId + ":")}"$_bn" && continue`,
        '        [ "$_cq_idx" -lt 16 ] || break',
        `        _cq_idx=$((_cq_idx + 1)); spawn_claude_probe ${shellQuote("scan:" + sdId + ":")}"$_bn" "$_bn" "$_sub" "$_cq_idx"`,
        "      done",
        "    fi",
      );
    }
    lines.push(
      "    wait",
      '    _j=1',
      '    while [ "$_j" -le "$_cq_idx" ]; do',
      '      _meta=$(cat "$_cq_tmp/$_j.meta" 2>/dev/null || echo "default	Claude")',
      '      _code=$(cat "$_cq_tmp/$_j.code" 2>/dev/null || echo "1")',
      `      printf '%s %s\\t%s\\n' ${shellQuote(m.claudeQuota)} "$_meta" "$_code"`,
      '      head -c 32768 "$_cq_tmp/$_j.out" 2>/dev/null',
      '      printf "\\n"',
      '      _j=$((_j + 1))',
      "    done",
      '    rm -rf "$_cq_tmp" 2>/dev/null || true',
      "  fi",
      "fi",
    );
  }

  lines.push("fi");

  // --- Section 4: REMOTE_SPEND (self-contained read-only incremental node scanner persisted to ~/.cache/adari/usage-spend-v2.cjs) ---
  if (runRemoteSpend) {
    lines.push(
      'if [ "$_peer_fresh" != "1" ] || [ "$_peer_has_spend" != "1" ]; then',
      "if command -v node >/dev/null 2>&1; then",
      `  printf '%s\\n' ${shellQuote(m.remoteSpend)}`,
      '  _sp_dir="$HOME/.cache/adari"',
      '  _sp_js="$_sp_dir/usage-spend-v2.cjs"',
      `  if (set -C && umask 077 && [ ! -L "$HOME/.cache" ] && [ ! -L "$_sp_dir" ] && [ ! -L "$_sp_js" ] && [ ! -d "$_sp_js" ] && mkdir -p "$_sp_dir" && printf '%s\\n' ${shellQuote(REMOTE_SPEND_NODE_SCRIPT)} > "$_sp_js.tmp.$$" && mv -f "$_sp_js.tmp.$$" "$_sp_js") 2>/dev/null; then`,
      `    run_timed 15 node "$_sp_js" ${shellQuote(probeConfigJson)} 2>/dev/null || true`,
      "  fi",
      "fi",
      "fi",
    );
  }

  // --- Section 5: CUSTOM_CMD (optional user-configured read-only commands) ---
  for (const cmd of customCommands) {
    const provTag = cmd.provider ?? "";
    lines.push(
      `_cc_out=$(run_timed 6 /bin/sh -c ${shellQuote(cmd.command)} </dev/null 2>&1); _cc_code=$?`,
      `printf '%s %s\\t%s\\t%s\\t%s\\n' ${shellQuote(m.customCmd)} ${shellQuote(sanitizeHeaderField(cmd.id))} ${shellQuote(sanitizeHeaderField(cmd.label))} ${shellQuote(provTag)} "$_cc_code"`,
      'printf \'%s\\n\' "$_cc_out" | head -c 131072',
    );
  }

  // --- Section 5b: DISCOVER_PROFILES (optional read-only standard multi-profile folder scan) ---
  if (options.discoverProfiles === true) {
    lines.push(
      `printf '%s\\n' ${shellQuote(m.discover)}`,
      "_disc_n=0",
      "emit_disc_sub() {",
      '  _dp="$1"; _dpar="$2"; _dfull=$(expand_dir "$_dpar")',
      '  [ -d "$_dfull" ] || return 0',
      '  for _ds in "$_dfull"/*; do',
      '    [ -d "$_ds" ] || continue',
      '    [ "$_disc_n" -lt 32 ] || return 0',
      '    _db=$(basename "$_ds")',
      '    case "$_db" in .* ) continue ;; esac',
      '    _disc_n=$((_disc_n + 1))',
      '    printf "%s\\tparent\\t%s\\t%s/%s\\t%s\\n" "$_dp" "$_db" "$_dpar" "$_db" "$_dpar"',
      "  done",
      "}",
      "emit_disc_glob() {",
      '  _dp="$1"; _dbase="$2"; _dpref="$3"; _dtbase="$4"',
      '  [ -d "$_dbase" ] || return 0',
      '  for _ds in "$_dbase"/"$_dpref"*; do',
      '    [ -d "$_ds" ] || continue',
      '    [ "$_disc_n" -lt 32 ] || return 0',
      '    _db=$(basename "$_ds")',
      '    case "$_db" in',
      '      antigravity-cli|.antigravity-cli|*-seats|*-accounts|*-profiles|*_seats|*_accounts|*_profiles|*-cache|*-tmp|herdr|herdr-*) continue ;;',
      "    esac",
      '    _dl=${_db#"$_dpref"}',
      '    [ -n "$_dl" ] || continue',
      '    _disc_n=$((_disc_n + 1))',
      '    printf "%s\\tfolder\\t%s\\t%s/%s\\t\\n" "$_dp" "$_dl" "$_dtbase" "$_db"',
      "  done",
      "}",
      'emit_disc_sub claude "~/.claude-seats"',
      'emit_disc_sub claude "~/.claude-accounts"',
      'emit_disc_sub claude "~/.claude-profiles"',
      'emit_disc_sub claude "~/.config/claude-seats"',
      'emit_disc_sub claude "~/.config/claude-accounts"',
      'emit_disc_sub claude "~/.config/claude-profiles"',
      'emit_disc_sub claude "~/.config/claude/profiles"',
      'emit_disc_sub codex "~/.codex-seats"',
      'emit_disc_sub codex "~/.codex-accounts"',
      'emit_disc_sub codex "~/.codex-profiles"',
      'emit_disc_sub codex "~/.config/codex-seats"',
      'emit_disc_sub codex "~/.config/codex-accounts"',
      'emit_disc_sub codex "~/.config/codex-profiles"',
      'emit_disc_sub agy "~/.agy-profiles"',
      'emit_disc_sub agy "~/.agy-accounts"',
      'emit_disc_sub agy "~/.gemini/agy-profiles"',
      'emit_disc_sub agy "~/.gemini/antigravity-profiles"',
      'emit_disc_sub agy "~/.config/agy-profiles"',
      'emit_disc_sub agy "~/.config/antigravity-profiles"',
      'emit_disc_sub grok "~/.grok-profiles"',
      'emit_disc_sub grok "~/.grok-accounts"',
      'emit_disc_sub grok "~/.config/grok-profiles"',
      'emit_disc_sub cursor "~/.cursor-profiles"',
      'emit_disc_sub cursor "~/.cursor-accounts"',
      'emit_disc_sub cursor "~/.config/cursor-profiles"',
      'emit_disc_glob claude "$HOME" ".claude-" "~"',
      'emit_disc_glob codex "$HOME" ".codex-" "~"',
      'emit_disc_glob codex "$HOME" ".codex_" "~"',
      'emit_disc_glob agy "$HOME" ".agy-" "~"',
      'emit_disc_glob agy "$HOME" ".antigravity-" "~"',
      'emit_disc_glob grok "$HOME" ".grok-" "~"',
      'emit_disc_glob cursor "$HOME" ".cursor-" "~"',
      'emit_disc_glob claude "$HOME/.config" "claude-" "~/.config"',
      'emit_disc_glob codex "$HOME/.config" "codex-" "~/.config"',
      'emit_disc_glob agy "$HOME/.config" "agy-" "~/.config"',
      'emit_disc_glob agy "$HOME/.gemini" "antigravity-" "~/.gemini"',
      'emit_disc_glob grok "$HOME/.config" "grok-" "~/.config"',
      'emit_disc_glob cursor "$HOME/.config" "cursor-" "~/.config"',
    );
  }

  // --- Section 6: VERSIONS ---
  lines.push(
    `printf '%s\\n' ${shellQuote(m.versions)}`,
    "for bin in herdr claude codex agy; do",
    '  if command -v "$bin" >/dev/null 2>&1; then',
    '    VER=$("$bin" --version </dev/null 2>/dev/null | head -n 1 | tr -d "\\r")',
    '    if [ -n "$VER" ]; then printf \'%s=%s\\n\' "$bin" "$VER"; fi',
    "  fi",
    "done",
    `printf '%s\\n' ${shellQuote(m.end)}`,
  );

  return `/bin/sh -c ${shellQuote(lines.join("\n"))}`;
}

// --- Preferences & provider metadata ---

export function defaultEnabledProviders(): Record<UsageProviderKind, boolean> {
  return {
    agy: true,
    codex: true,
    claude: true,
    grok: true,
    cursor: true,
    custom: true,
  };
}

export interface StandardProfileParentSpec {
  readonly provider: UsageAccountProviderKind;
  readonly parentDir: string;
}

export interface StandardProfilePrefixSpec {
  readonly provider: UsageAccountProviderKind;
  readonly baseSubdir: "" | ".config" | ".gemini";
  readonly prefix: string;
}

/** Standard read-only multi-profile parent folders scanned by 1-click Auto-Discover Accounts. */
export const STANDARD_PROFILE_PARENT_DIRS: readonly StandardProfileParentSpec[] = [
  { provider: "claude", parentDir: "~/.claude-seats" },
  { provider: "claude", parentDir: "~/.claude-accounts" },
  { provider: "claude", parentDir: "~/.claude-profiles" },
  { provider: "claude", parentDir: "~/.config/claude-seats" },
  { provider: "claude", parentDir: "~/.config/claude-accounts" },
  { provider: "claude", parentDir: "~/.config/claude-profiles" },
  { provider: "claude", parentDir: "~/.config/claude/profiles" },
  { provider: "codex", parentDir: "~/.codex-seats" },
  { provider: "codex", parentDir: "~/.codex-accounts" },
  { provider: "codex", parentDir: "~/.codex-profiles" },
  { provider: "codex", parentDir: "~/.config/codex-seats" },
  { provider: "codex", parentDir: "~/.config/codex-accounts" },
  { provider: "codex", parentDir: "~/.config/codex-profiles" },
  { provider: "agy", parentDir: "~/.agy-profiles" },
  { provider: "agy", parentDir: "~/.agy-accounts" },
  { provider: "agy", parentDir: "~/.gemini/agy-profiles" },
  { provider: "agy", parentDir: "~/.gemini/antigravity-profiles" },
  { provider: "agy", parentDir: "~/.config/agy-profiles" },
  { provider: "agy", parentDir: "~/.config/antigravity-profiles" },
  { provider: "grok", parentDir: "~/.grok-profiles" },
  { provider: "grok", parentDir: "~/.grok-accounts" },
  { provider: "grok", parentDir: "~/.config/grok-profiles" },
  { provider: "cursor", parentDir: "~/.cursor-profiles" },
  { provider: "cursor", parentDir: "~/.cursor-accounts" },
  { provider: "cursor", parentDir: "~/.config/cursor-profiles" },
] as const;

/** Standard read-only sibling profile prefixes under $HOME, ~/.config and ~/.gemini scanned by Auto-Discover Accounts. */
export const STANDARD_PROFILE_PREFIXES: readonly StandardProfilePrefixSpec[] = [
  { provider: "claude", baseSubdir: "", prefix: ".claude-" },
  { provider: "codex", baseSubdir: "", prefix: ".codex-" },
  { provider: "codex", baseSubdir: "", prefix: ".codex_" },
  { provider: "agy", baseSubdir: "", prefix: ".agy-" },
  { provider: "agy", baseSubdir: "", prefix: ".antigravity-" },
  { provider: "grok", baseSubdir: "", prefix: ".grok-" },
  { provider: "cursor", baseSubdir: "", prefix: ".cursor-" },
  { provider: "claude", baseSubdir: ".config", prefix: "claude-" },
  { provider: "codex", baseSubdir: ".config", prefix: "codex-" },
  { provider: "agy", baseSubdir: ".config", prefix: "agy-" },
  { provider: "agy", baseSubdir: ".gemini", prefix: "antigravity-" },
  { provider: "grok", baseSubdir: ".config", prefix: "grok-" },
  { provider: "cursor", baseSubdir: ".config", prefix: "cursor-" },
] as const;

export function defaultUsageDeckPrefs(): UsageDeckPrefs {
  return {
    prefsVersion: usageDeckPrefsVersion,
    hideEmails: false,
    enabledProviders: defaultEnabledProviders(),
    hiddenAccountIds: [],
    accountNicknames: {},
    extraProfiles: [],
    profileScanDirs: [],
    customQuotaCommands: [],
    feedUrl: null,
    autoRefreshMinutes: defaultAutoRefreshMinutes,
    claudeHeadlessProbe: true,
    includeThisMac: true,
    runwayAlerts: false,
  };
}

/**
 * Cache TTL derived from `autoRefreshMinutes`:
 * - When `autoRefreshMinutes > 0`: `max(60_000, autoRefreshMinutes * 60_000)`
 * - When `autoRefreshMinutes === 0` (manual only): 15 minutes (`900_000 ms`)
 */
export function usageCacheTtlMsForPrefs(prefs: Pick<UsageDeckPrefs, "autoRefreshMinutes">): number {
  const mins = Number.isFinite(prefs.autoRefreshMinutes) ? Math.round(prefs.autoRefreshMinutes) : defaultAutoRefreshMinutes;
  if (mins <= 0) return defaultAutoRefreshMinutes * 60_000;
  return Math.max(usageCacheTtlMs, Math.min(1440, mins) * 60_000);
}

export function providerDisplayName(provider: UsageProviderKind): string {
  switch (provider) {
    case "agy":
      return "Antigravity";
    case "codex":
      return "Codex";
    case "claude":
      return "Claude";
    case "grok":
      return "Grok";
    case "cursor":
      return "Cursor";
    case "custom":
      return "Custom";
  }
}

export function providerAccentColor(provider: UsageProviderKind): string {
  switch (provider) {
    case "claude":
      return "#d98a5f";
    case "codex":
      return "#5ec98c";
    case "agy":
      return "#7c8cff";
    case "grok":
      return "#c29bff";
    case "cursor":
      return "#5cd2d6";
    case "custom":
      return "#9ea4b0";
  }
}

const SHELL_UNSAFE_PATH_CHARS = /[`$;|&<>\\"'(){}!*?[\]]/;

/** Strict shell-safe directory path validation for custom profiles and parent scan directories. */
export function isSafeProfileDir(dir: string): boolean {
  const trimmed = dir.trim();
  if (trimmed === "" || trimmed.length > 1_024 || hasControlChar(trimmed)) return false;
  if (!trimmed.startsWith("/") && !trimmed.startsWith("~/")) return false;
  if (SHELL_UNSAFE_PATH_CHARS.test(trimmed)) return false;
  const segments = trimmed.split("/");
  if (segments.some((seg) => seg === "..")) return false;
  return true;
}

/** Validates an optional user-configured read-only custom quota command string. */
export function isSafeCustomCommand(command: string): boolean {
  const trimmed = command.trim();
  if (trimmed === "" || trimmed.length > 512 || hasControlChar(trimmed)) return false;
  if (trimmed.includes("$(") || trimmed.includes("`")) return false;
  return true;
}

function isAccountProviderKind(raw: unknown): raw is UsageAccountProviderKind {
  return raw === "claude" || raw === "codex" || raw === "agy" || raw === "grok" || raw === "cursor";
}

export const usageHostConfigRelPath = ".adari/usage-config-v1.json";
export const usageHostConfigMaxBytes = 65_536;

export interface UsageHostConfigMirrorV1 {
  readonly schemaVersion: 1;
  readonly writtenAt: number;
  readonly enabledProviders: Partial<Record<UsageProviderKind, boolean>>;
  readonly claudeHeadlessProbe: boolean;
  readonly profileScanDirs: readonly UsageProfileScanDir[];
  readonly extraProfiles: readonly UsageExtraProfile[];
  readonly customQuotaCommands: readonly UsageCustomQuotaCommand[];
}

// Construct a fresh projection. Host IDs are machine-local and never cross the wire.
// Only simple CLI invocations with known, valueless switches can be advertised.
const mirrorSensitive = /@|token|secret|password|passwd|cookie|credential|bearer|authorization|api[-_ ]?key|private[-_ ]?key|(?:^|[^A-Za-z0-9])(?:sk|ghp|gho|github_pat|xox[baprs])[-_]|[A-Za-z0-9]{32,}/i;
const mirrorCommand = /^(?:~\/|\/)?[A-Za-z0-9._/-]+(?: (?:usage|quota|status|--json|--verbose|--format json|--output json))*$/;

export function usageHostConfigForHost(
  prefs: UsageDeckPrefs, hostId: string, writtenAt: number,
): UsageHostConfigMirrorV1 {
  if (!Number.isSafeInteger(writtenAt) || writtenAt < 0 || typeof prefs.claudeHeadlessProbe !== "boolean" ||
      !asRecord(prefs.enabledProviders) || !Array.isArray(prefs.profileScanDirs) ||
      !Array.isArray(prefs.extraProfiles) || !Array.isArray(prefs.customQuotaCommands)) {
    throw new Error("Invalid Usage mirror settings");
  }
  const enabledProviders: UsageHostConfigMirrorV1["enabledProviders"] = {};
  for (const kind of usageProviderKinds) {
    const value = prefs.enabledProviders[kind];
    if (value !== undefined && typeof value !== "boolean") throw new Error("Invalid Usage provider flag");
    if (typeof value === "boolean") enabledProviders[kind] = value;
  }
  const applies = (entry: { hostId?: string; id: string }) =>
    entry != null && typeof entry.id === "string" &&
    (entry.hostId === undefined || entry.hostId === "" || entry.hostId === "*" || entry.hostId === hostId) &&
    /^[a-z0-9_.:-]{1,128}$/i.test(entry.id) && !mirrorSensitive.test(entry.id);
  const safePath = (value: string) => typeof value === "string" && isSafeProfileDir(value) && !mirrorSensitive.test(value)
    && value.trim() === value && value.split("/").some((part) => part && part !== "." && part !== "~");
  const safeLabel = (value: string) => typeof value === "string" && value.trim() === value &&
    value.length > 0 && value.length <= 80 && !hasControlChar(value) && !mirrorSensitive.test(value);
  const result: UsageHostConfigMirrorV1 = {
    schemaVersion: 1, writtenAt, enabledProviders, claudeHeadlessProbe: prefs.claudeHeadlessProbe,
    profileScanDirs: prefs.profileScanDirs.filter(applies)
      .filter((d) => isAccountProviderKind(d.provider) && safePath(d.parentDir))
      .map(({ id, provider, parentDir }) => ({ id, provider, parentDir })),
    extraProfiles: prefs.extraProfiles.filter(applies)
      .filter((p) => isAccountProviderKind(p.provider) && safePath(p.configDir))
      .map(({ id, provider, configDir, label }) =>
        ({ id, provider, configDir, label: safeLabel(label) ? label : providerDisplayName(provider) })),
    customQuotaCommands: prefs.customQuotaCommands.filter(applies)
      .filter((c) => (!c.provider || usageProviderKinds.includes(c.provider)) && safeLabel(c.label)
        && typeof c.command === "string" && !hasControlChar(c.command) && isSafeCustomCommand(c.command) && mirrorCommand.test(c.command) && !mirrorSensitive.test(c.command))
      .map(({ id, label, provider, command }) => ({ id, label, command, ...(provider ? { provider } : {}) })),
  };
  if (result.profileScanDirs.length > maxUsageProfileScanDirs || result.extraProfiles.length > maxUsageExtraProfiles ||
      result.customQuotaCommands.length > maxUsageCustomCommands ||
      new TextEncoder().encode(JSON.stringify(result)).length > usageHostConfigMaxBytes) {
    throw new Error("Usage configuration exceeds mirror limits");
  }
  return result;
}

export function normalizeUsageDeckPrefs(raw: unknown): UsageDeckPrefs {
  const base = defaultUsageDeckPrefs();
  const obj = asRecord(raw);
  if (obj === null) return base;

  const hideEmails = typeof obj.hideEmails === "boolean" ? obj.hideEmails : base.hideEmails;
  const claudeHeadlessProbe = typeof obj.claudeHeadlessProbe === "boolean" ? obj.claudeHeadlessProbe : base.claudeHeadlessProbe;
  const rawPrefsVersion = asFiniteNumber(obj.prefsVersion);
  const isV2OrNewer = rawPrefsVersion !== null && rawPrefsVersion >= usageDeckPrefsVersion;
  // Safe migration for legacy v1 saved settings (no prefsVersion): v1 wrote `includeThisMac: false`
  // as its default, so migrate it to `true` once while preserving explicit opt-outs in v2+.
  const includeThisMac = isV2OrNewer
    ? typeof obj.includeThisMac === "boolean"
      ? obj.includeThisMac
      : base.includeThisMac
    : true;
  const runwayAlerts = typeof obj.runwayAlerts === "boolean" ? obj.runwayAlerts : base.runwayAlerts;

  const enabledProviders: Record<UsageProviderKind, boolean> = { ...base.enabledProviders };
  const rawEnabled = asRecord(obj.enabledProviders);
  if (rawEnabled !== null) {
    for (const kind of usageProviderKinds) {
      if (typeof rawEnabled[kind] === "boolean") enabledProviders[kind] = rawEnabled[kind] as boolean;
    }
  }

  const hiddenSet = new Set<string>();
  if (Array.isArray(obj.hiddenAccountIds)) {
    for (const item of obj.hiddenAccountIds) {
      if (typeof item === "string") {
        const trimmed = item.trim();
        if (trimmed !== "" && trimmed.length <= 256 && !hasControlChar(trimmed)) hiddenSet.add(trimmed);
      }
    }
  }

  const accountNicknames: Record<string, string> = {};
  const rawNicknames = asRecord(obj.accountNicknames);
  if (rawNicknames !== null) {
    for (const [key, val] of Object.entries(rawNicknames)) {
      const k = key.trim();
      if (k === "" || k.length > 256 || hasControlChar(k)) continue;
      if (typeof val === "string") {
        const cleaned = val.trim().slice(0, 80);
        if (cleaned !== "" && !hasControlChar(cleaned)) accountNicknames[k] = cleaned;
      }
    }
  }

  const extraProfiles: UsageExtraProfile[] = [];
  const seenProfileIds = new Set<string>();
  if (Array.isArray(obj.extraProfiles)) {
    for (const item of obj.extraProfiles) {
      if (extraProfiles.length >= maxUsageExtraProfiles) break;
      const rec = asRecord(item);
      if (rec === null) continue;
      const provider = isAccountProviderKind(rec.provider) ? rec.provider : null;
      const id = asNonEmptyString(rec.id)?.slice(0, 128);
      const label = asNonEmptyString(rec.label)?.slice(0, 80);
      const configDir = asNonEmptyString(rec.configDir);
      const hostId = asNonEmptyString(rec.hostId)?.slice(0, 128);
      if (provider === null || id === undefined || label === undefined || configDir === undefined) continue;
      if (hasControlChar(id) || hasControlChar(label) || !isSafeProfileDir(configDir)) continue;
      if (seenProfileIds.has(id)) continue;
      seenProfileIds.add(id);
      extraProfiles.push({
        id,
        provider,
        label,
        ...(hostId === undefined || hasControlChar(hostId) ? {} : { hostId }),
        configDir,
      });
    }
  }

  const profileScanDirs: UsageProfileScanDir[] = [];
  const seenScanIds = new Set<string>();
  if (Array.isArray(obj.profileScanDirs)) {
    for (const item of obj.profileScanDirs) {
      if (profileScanDirs.length >= maxUsageProfileScanDirs) break;
      const rec = asRecord(item);
      if (rec === null) continue;
      const provider = isAccountProviderKind(rec.provider) ? rec.provider : null;
      const id = asNonEmptyString(rec.id)?.slice(0, 128);
      const parentDir = asNonEmptyString(rec.parentDir);
      const hostId = asNonEmptyString(rec.hostId)?.slice(0, 128);
      if (provider === null || id === undefined || parentDir === undefined) continue;
      if (hasControlChar(id) || !isSafeProfileDir(parentDir)) continue;
      if (seenScanIds.has(id)) continue;
      seenScanIds.add(id);
      profileScanDirs.push({
        id,
        provider,
        parentDir,
        ...(hostId === undefined || hasControlChar(hostId) ? {} : { hostId }),
      });
    }
  }

  const customQuotaCommands: UsageCustomQuotaCommand[] = [];
  const seenCmdIds = new Set<string>();
  if (Array.isArray(obj.customQuotaCommands)) {
    for (const item of obj.customQuotaCommands) {
      if (customQuotaCommands.length >= maxUsageCustomCommands) break;
      const rec = asRecord(item);
      if (rec === null) continue;
      const id = asNonEmptyString(rec.id)?.slice(0, 128);
      const label = asNonEmptyString(rec.label)?.slice(0, 80);
      const command = asNonEmptyString(rec.command);
      const hostId = asNonEmptyString(rec.hostId)?.slice(0, 128);
      const rawProv = asNonEmptyString(rec.provider);
      const provider = rawProv !== undefined ? normalizeProviderKind(rawProv) : undefined;
      if (id === undefined || label === undefined || command === undefined) continue;
      if (hasControlChar(id) || hasControlChar(label) || !isSafeCustomCommand(command)) continue;
      if (seenCmdIds.has(id)) continue;
      seenCmdIds.add(id);
      customQuotaCommands.push({
        id,
        label,
        command,
        ...(hostId === undefined || hasControlChar(hostId) ? {} : { hostId }),
        ...(provider === undefined ? {} : { provider }),
      });
    }
  }

  // Backward compatibility: older usage-settings.json used `usageFeedUrl`.
  const rawFeed = obj.feedUrl !== undefined ? obj.feedUrl : obj.usageFeedUrl;
  const checkedFeed = validateUsageFeedUrl(rawFeed);
  const feedUrl = checkedFeed.ok ? checkedFeed.url : null;

  let autoRefreshMinutes = base.autoRefreshMinutes;
  const rawRefresh = asFiniteNumber(obj.autoRefreshMinutes);
  if (rawRefresh !== null) {
    const rounded = Math.round(rawRefresh);
    if (rounded === 0) autoRefreshMinutes = 0;
    else if (rounded >= 1 && rounded <= 1440) autoRefreshMinutes = rounded;
  }

  return {
    prefsVersion: usageDeckPrefsVersion,
    hideEmails,
    enabledProviders,
    hiddenAccountIds: [...hiddenSet],
    accountNicknames,
    extraProfiles,
    profileScanDirs,
    customQuotaCommands,
    feedUrl,
    autoRefreshMinutes,
    claudeHeadlessProbe,
    includeThisMac,
    runwayAlerts,
  };
}

export function isUsageDeckPrefsPatch(value: unknown): value is Partial<UsageDeckPrefs> {
  const obj = asRecord(value);
  if (obj === null) return false;
  const allowed = new Set([
    "hideEmails",
    "enabledProviders",
    "hiddenAccountIds",
    "accountNicknames",
    "extraProfiles",
    "profileScanDirs",
    "customQuotaCommands",
    "feedUrl",
    "autoRefreshMinutes",
    "claudeHeadlessProbe",
    "includeThisMac",
    "runwayAlerts",
  ]);
  for (const key of Object.keys(obj)) {
    if (!allowed.has(key)) return false;
  }
  if (obj.hideEmails !== undefined && typeof obj.hideEmails !== "boolean") return false;
  if (obj.claudeHeadlessProbe !== undefined && typeof obj.claudeHeadlessProbe !== "boolean") return false;
  if (obj.includeThisMac !== undefined && typeof obj.includeThisMac !== "boolean") return false;
  if (obj.runwayAlerts !== undefined && typeof obj.runwayAlerts !== "boolean") return false;
  if (obj.feedUrl !== undefined && obj.feedUrl !== null && typeof obj.feedUrl !== "string") return false;
  if (obj.autoRefreshMinutes !== undefined && (typeof obj.autoRefreshMinutes !== "number" || !Number.isFinite(obj.autoRefreshMinutes))) {
    return false;
  }
  if (obj.enabledProviders !== undefined && asRecord(obj.enabledProviders) === null) return false;
  if (obj.hiddenAccountIds !== undefined && !Array.isArray(obj.hiddenAccountIds)) return false;
  if (obj.accountNicknames !== undefined && asRecord(obj.accountNicknames) === null) return false;
  if (obj.extraProfiles !== undefined && !Array.isArray(obj.extraProfiles)) return false;
  if (obj.profileScanDirs !== undefined && !Array.isArray(obj.profileScanDirs)) return false;
  if (obj.customQuotaCommands !== undefined && !Array.isArray(obj.customQuotaCommands)) return false;
  return true;
}

// --- Credential key detection & stripping (defense in depth for feeds & custom commands) ---

const BARE_CREDENTIAL_KEYS = new Set([
  "token",
  "access",
  "refresh",
  "cookie",
  "cookies",
  "secret",
  "secrets",
  "credential",
  "credentials",
]);

const CREDENTIAL_KEYS = new Set([
  "accesstoken",
  "refreshtoken",
  "idtoken",
  "sessiontoken",
  "bearertoken",
  "sessionkey",
  "apikey",
  "authorization",
  "password",
  "setcookie",
  "clientsecret",
  "privatekey",
]);

function normalizeCredentialKey(key: string): string {
  return key.toLowerCase().replace(/[^a-z0-9]/g, "");
}

function isCredentialKey(key: string, value: unknown): boolean {
  const k = normalizeCredentialKey(key);
  if (BARE_CREDENTIAL_KEYS.has(k)) return true;
  const carriesValue = (typeof value === "string" && value.length > 0) || (value !== null && typeof value === "object");
  if (!carriesValue) return false;
  return (
    CREDENTIAL_KEYS.has(k) ||
    k.endsWith("token") ||
    k.endsWith("secret") ||
    k.includes("cookie") ||
    k.includes("credential")
  );
}

/** Paths of every credential-looking key at any depth ("$.cards[0].auth.accessToken"). */
export function findCredentialKeys(value: unknown, pathPrefix = "$"): string[] {
  const found: string[] = [];
  if (Array.isArray(value)) {
    value.forEach((item, index) => found.push(...findCredentialKeys(item, `${pathPrefix}[${index}]`)));
  } else if (value !== null && typeof value === "object") {
    for (const [key, child] of Object.entries(value as Record<string, unknown>)) {
      if (isCredentialKey(key, child)) found.push(`${pathPrefix}.${key}`);
      found.push(...findCredentialKeys(child, `${pathPrefix}.${key}`));
    }
  }
  return found;
}

/** Recursively strips any credential-looking keys from an untrusted JSON value. */
export function stripCredentialKeys<T>(value: T): T {
  if (Array.isArray(value)) {
    return value.map((item) => stripCredentialKeys(item)) as unknown as T;
  }
  if (value !== null && typeof value === "object") {
    const out: Record<string, unknown> = {};
    for (const [key, child] of Object.entries(value as Record<string, unknown>)) {
      if (isCredentialKey(key, child)) continue;
      out[key] = stripCredentialKeys(child);
    }
    return out as T;
  }
  return value;
}

// --- Privacy masking (Hide Emails) ---

const EMAIL_PATTERN = /[A-Z0-9._%+-]+@[A-Z0-9.-]+\.[A-Z]{2,}/gi;
const DOMAIN_PATTERN = /\b(?:[a-z0-9-]+\.)+(?:com|org|net|io|ai|dev|co|app|gg|xyz|sh|edu|gov|me|tv|uk|de|fr|jp|ca|au|in)\b/gi;
const HOME_PATH_PATTERN = /(?:^|[\s(])(?:~\/|\/Users\/|\/home\/)[^\s)]+/g;

export function containsSensitiveIdentifier(text: string): boolean {
  EMAIL_PATTERN.lastIndex = 0;
  DOMAIN_PATTERN.lastIndex = 0;
  HOME_PATH_PATTERN.lastIndex = 0;
  return EMAIL_PATTERN.test(text) || DOMAIN_PATTERN.test(text) || HOME_PATH_PATTERN.test(text);
}

export function maskSensitiveText(text: string): string {
  return text
    .replace(EMAIL_PATTERN, "hidden")
    .replace(DOMAIN_PATTERN, "hidden")
    .replace(HOME_PATH_PATTERN, " ~")
    .trim();
}

export interface ResolvedAccountDisplay {
  readonly title: string;
  readonly subtitle?: string;
  readonly planLabel?: string;
  readonly isMasked: boolean;
}

const KNOWN_PLAN_PATTERN = /\b(max|pro|plus|team|enterprise|free|ultra|heavy|premium|supergrok|business|starter|hobby)\b/i;

export function isRedundantProviderLabel(title: string, provider: UsageProviderKind): boolean {
  const norm = title.trim().toLowerCase().replace(/\s+/g, " ");
  if (norm === "") return true;
  const display = providerDisplayName(provider).toLowerCase();
  if (norm === display || norm === provider) return true;
  if (provider === "agy" && (norm === "antigravity (agy)" || norm === "antigravity-cli" || norm === "antigravity cli")) {
    return true;
  }
  return false;
}

export function resolveAccountNickname(
  provider: Pick<UsageProviderSnapshot, "id" | "mergedAccountIds">,
  accountNicknames: Readonly<Record<string, string>>,
): string | undefined {
  const direct = accountNicknames[provider.id]?.trim();
  if (direct !== undefined && direct !== "") return direct;
  if (provider.mergedAccountIds !== undefined) {
    for (const id of provider.mergedAccountIds) {
      const nick = accountNicknames[id]?.trim();
      if (nick !== undefined && nick !== "") return nick;
    }
  }
  return undefined;
}

export function resolveAccountDisplay(
  provider: UsageProviderSnapshot,
  indexInProvider: number,
  prefs: Pick<UsageDeckPrefs, "hideEmails" | "accountNicknames">,
): ResolvedAccountDisplay {
  const baseName = providerDisplayName(provider.provider);
  const nicknameRaw = resolveAccountNickname(provider, prefs.accountNicknames);
  const hasNickname = nicknameRaw !== undefined && nicknameRaw !== "";
  const planLabel =
    provider.planLabel ??
    (provider.account !== undefined && KNOWN_PLAN_PATTERN.test(provider.account) && !containsSensitiveIdentifier(provider.account)
      ? provider.account
      : undefined);

  if (!prefs.hideEmails) {
    const cleanDefaultLabel = isRedundantProviderLabel(provider.label, provider.provider) ? baseName : provider.label;
    const title = hasNickname ? nicknameRaw : cleanDefaultLabel;
    const accountHint = provider.accountEmail ?? provider.account;
    const subtitle =
      accountHint !== undefined &&
      accountHint !== planLabel &&
      accountHint !== title &&
      accountHint.trim().toLowerCase() !== (planLabel ?? "").trim().toLowerCase()
        ? accountHint
        : undefined;
    return {
      title,
      ...(subtitle === undefined ? {} : { subtitle }),
      ...(planLabel === undefined ? {} : { planLabel }),
      isMasked: false,
    };
  }

  // Hide emails mode ON: mask any email/org/domain/path identifiers cleanly.
  const safeNickname = hasNickname && !containsSensitiveIdentifier(nicknameRaw) ? nicknameRaw : undefined;
  const fallbackName = `${baseName} Account ${indexInProvider + 1}`;
  const title = safeNickname ?? fallbackName;
  return {
    title,
    ...(planLabel === undefined ? {} : { planLabel }),
    isMasked: true,
  };
}

// --- Pure helpers ---

export function clampPercent(value: number): number {
  if (!Number.isFinite(value)) return 0;
  return Math.min(100, Math.max(0, value));
}

export function usageBand(remainingPercent: number): UsageQuotaBand {
  if (remainingPercent > 40) return "healthy";
  if (remainingPercent >= 15) return "warn";
  return "critical";
}

/**
 * Semantic tone for Command Center remaining-left horizontal bars:
 * - healthy (emerald): >= 50% left and projected safe
 * - warn (amber): 20%..49% left or projected watch/tight
 * - critical (rose): < 20% left, capping before reset, or 0% left
 */
export function remainingBarTone(
  remainingPercent: number,
  runway?: Pick<UsageWindowRunway, "status" | "risk">,
): UsageRemainingTone {
  const rem = clampPercent(remainingPercent);
  if (runway?.status === "reset_passed") {
    return rem >= 50 ? "healthy" : rem >= 20 ? "warn" : "critical";
  }
  if (rem <= 0 || rem < 20) return "critical";
  if (runway !== undefined && (runway.status === "capped" || runway.status === "cap_before_reset" || runway.risk === "cap")) {
    return "critical";
  }
  if (rem < 50) return "warn";
  if (runway !== undefined && runway.risk === "watch") return "warn";
  return "healthy";
}

/** Concise runway projection pill shown under each remaining-left bar. */
export function formatRunwayPill(runway: UsageWindowRunway): string {
  switch (runway.status) {
    case "capped":
      return "Capped";
    case "cap_before_reset":
      return runway.capInMs !== undefined && runway.capInMs >= 60_000
        ? `Limit in ${formatCompactDuration(runway.capInMs)}`
        : "Limit < 1m";
    case "safe_through_reset": {
      const left = Math.round(clampPercent(100 - (runway.projectedUsedPercent ?? runway.usedPercent)));
      return `~${left}% left at reset`;
    }
    case "early":
      return "Early in window";
    case "reset_passed":
      return "Reset since read";
    case "no_reset":
      return runway.capInMs !== undefined ? `~Limit in ${formatCompactDuration(runway.capInMs)}` : "";
  }
}

export function normalizeProviderKind(raw: unknown): UsageProviderKind {
  if (typeof raw !== "string") return "custom";
  const value = raw.trim().toLowerCase();
  if (value === "agy" || value === "antigravity" || value === "antigravity-cli" || value === "gemini") return "agy";
  if (value === "codex" || value === "openai") return "codex";
  if (value === "claude" || value === "claude-code" || value === "anthropic") return "claude";
  if (value === "grok" || value === "xai") return "grok";
  if (value === "cursor" || value === "cursor-agent") return "cursor";
  return "custom";
}

export function normalizeWindowKind(raw: unknown, label?: string): UsageWindowKind {
  const combined = `${typeof raw === "string" ? raw : ""} ${label ?? ""}`.toLowerCase();
  if (
    combined.includes("5h") ||
    combined.includes("5-hour") ||
    combined.includes("5 hour") ||
    combined.includes("five_hour") ||
    combined.includes("five hour") ||
    combined.includes("five-hour") ||
    combined === "session" ||
    combined.startsWith("session ")
  ) {
    return "5h";
  }
  if (combined.includes("weekly") || combined.includes("7d") || combined.includes("7-day") || combined.includes("7 day") || combined.includes("week")) {
    return "weekly";
  }
  return "other";
}

/**
 * Parses an ISO string, human timestamp (`YYYY-MM-DD HH:MM +04`), or Unix epoch
 * (seconds or milliseconds) into an ISO 8601 UTC string.
 * Returns undefined when untouched / epoch <= 0 (e.g. `1970-01-01T00:00:00Z`).
 */
export function normalizeResetTime(raw: unknown): string | undefined {
  if (raw === null || raw === undefined) return undefined;
  if (typeof raw === "number") {
    if (!Number.isFinite(raw) || raw <= 0) return undefined;
    const ms = raw > 1e12 ? raw : raw * 1_000;
    const date = new Date(ms);
    return Number.isNaN(date.getTime()) || date.getTime() <= 0 ? undefined : date.toISOString();
  }
  if (typeof raw !== "string") return undefined;
  const trimmed = raw.trim();
  if (trimmed === "" || trimmed === "-" || trimmed.toLowerCase() === "n/a" || trimmed.toLowerCase() === "not started") {
    return undefined;
  }
  if (/^-?\d+(?:\.\d+)?$/.test(trimmed)) {
    return normalizeResetTime(Number(trimmed));
  }
  const human = trimmed.match(/^(\d{4}-\d{2}-\d{2})[ T](\d{2}:\d{2}(?::\d{2})?)\s*(Z|UTC|[+-]\d{2}(?::?\d{2})?)$/i);
  let candidate = trimmed;
  if (human !== null) {
    const [, datePart, timePart, rawTz] = human;
    let tz = rawTz!.toUpperCase();
    if (tz === "UTC") {
      tz = "Z";
    } else if (/^[+-]\d{2}$/.test(tz)) {
      tz = `${tz}:00`;
    } else if (/^[+-]\d{4}$/.test(tz)) {
      tz = `${tz.slice(0, 3)}:${tz.slice(3)}`;
    }
    const secondsPart = timePart!.length === 5 ? `${timePart!}:00` : timePart!;
    candidate = `${datePart!}T${secondsPart}${tz}`;
  }
  const parsed = Date.parse(candidate);
  if (Number.isNaN(parsed) || parsed <= 0) return undefined;
  return new Date(parsed).toISOString();
}

export function formatCompactDuration(ms: number): string {
  if (!Number.isFinite(ms) || ms <= 0) return "< 1m";
  const totalMinutes = Math.floor(ms / 60_000);
  if (totalMinutes < 1) return "< 1m";
  const days = Math.floor(totalMinutes / (24 * 60));
  const hours = Math.floor((totalMinutes % (24 * 60)) / 60);
  const minutes = totalMinutes % 60;
  if (days > 0) {
    return hours > 0 ? `${days}d ${hours}h` : `${days}d`;
  }
  if (hours > 0) {
    return minutes > 0 ? `${hours}h ${minutes}m` : `${hours}h`;
  }
  return `${minutes}m`;
}

export function formatResetCountdown(resetsAt: string | undefined, nowMs: number = Date.now()): string {
  if (resetsAt === undefined || resetsAt === "") return "Not started";
  const targetMs = Date.parse(resetsAt);
  if (Number.isNaN(targetMs) || targetMs <= 0) return "Not started";
  const diffSec = Math.floor((targetMs - nowMs) / 1_000);
  if (diffSec <= 0) return "Resetting now";
  if (diffSec < 60) return "resets in < 1m";
  const totalMinutes = Math.floor(diffSec / 60);
  const days = Math.floor(totalMinutes / (24 * 60));
  const hours = Math.floor((totalMinutes % (24 * 60)) / 60);
  const minutes = totalMinutes % 60;
  if (days > 0) {
    return hours > 0 ? `resets in ${days}d ${hours}h` : `resets in ${days}d`;
  }
  if (hours > 0) {
    return minutes > 0 ? `resets in ${hours}h ${minutes}m` : `resets in ${hours}h`;
  }
  return `resets in ${minutes}m`;
}

export function formatCheckedAgo(checkedAt: string, nowMs: number = Date.now()): string {
  const ts = Date.parse(checkedAt);
  if (Number.isNaN(ts)) return "";
  const diffSec = Math.max(0, Math.floor((nowMs - ts) / 1_000));
  if (diffSec < 10) return "Checked just now";
  if (diffSec < 60) return `Checked ${diffSec}s ago`;
  const mins = Math.floor(diffSec / 60);
  if (mins < 60) return `Checked ${mins}m ago`;
  const hours = Math.floor(mins / 60);
  return `Checked ${hours}h ago`;
}

export function formatUpdatedAndNext(checkedAt: string, nextRefreshAt: string | undefined, nowMs: number = Date.now()): string {
  const ts = Date.parse(checkedAt);
  let updated = "Updated just now";
  if (!Number.isNaN(ts)) {
    const diffSec = Math.max(0, Math.floor((nowMs - ts) / 1_000));
    if (diffSec < 10) updated = "Updated just now";
    else if (diffSec < 60) updated = `Updated ${diffSec}s ago`;
    else {
      const mins = Math.floor(diffSec / 60);
      if (mins < 60) updated = `Updated ${mins}m ago`;
      else updated = `Updated ${Math.floor(mins / 60)}h ago`;
    }
  }
  if (nextRefreshAt === undefined) return updated;
  const nextMs = Date.parse(nextRefreshAt);
  if (Number.isNaN(nextMs)) return updated;
  const remainingMs = nextMs - nowMs;
  if (remainingMs <= 0) return `${updated} · refreshing soon`;
  const nextMins = Math.max(1, Math.ceil(remainingMs / 60_000));
  return `${updated} · next in ${nextMins}m`;
}

export function formatUsd(value: number | undefined, compact = false): string {
  if (value === undefined || !Number.isFinite(value)) return "$0.00";
  const abs = Math.abs(value);
  if (compact && abs >= 1_000) {
    return `$${(value / 1_000).toFixed(1)}K`;
  }
  if (abs >= 100) {
    return `$${value.toLocaleString("en-US", { minimumFractionDigits: 0, maximumFractionDigits: 0 })}`;
  }
  return `$${value.toLocaleString("en-US", { minimumFractionDigits: 2, maximumFractionDigits: 2 })}`;
}

export function formatCompactTokens(tokens: number | undefined): string {
  if (tokens === undefined || !Number.isFinite(tokens) || tokens <= 0) return "0 tok";
  if (tokens >= 1_000_000_000) return `${(tokens / 1_000_000_000).toFixed(1)}B tok`;
  if (tokens >= 1_000_000) return `${(tokens / 1_000_000).toFixed(1)}M tok`;
  if (tokens >= 1_000) return `${(tokens / 1_000).toFixed(1)}K tok`;
  return `${Math.round(tokens)} tok`;
}

// --- Runway: burn rate, time to cap, projection at reset ---

/** At most this many same-cycle readings ride on a window (snapshot, peer snapshot, burn chart). */
export const usageWindowHistoryMax = 48;
export const LAUNCHER_NUDGE_LOW_PERCENT = 15;
export const TIGHT_AT_RESET_PERCENT = 10;
export const LAUNCHER_ALT_MIN_PERCENT = 50;

/** A percent as the deck prints it: whole numbers, one decimal under 10 when it has one. */
export function formatUsagePercent(value: number): string {
  if (!Number.isFinite(value)) return "0%";
  const clamped = Math.max(0, Math.min(100, value));
  const rounded1 = Math.round(clamped * 10) / 10;
  if (Number.isInteger(rounded1) || clamped >= 10) return `${Math.round(clamped)}%`;
  return `${rounded1.toFixed(1)}%`;
}

/** A window projected to end its cycle at or above this used percent is "watch". */
export const runwayWatchPercent = 80;
/** Readings must span at least this long before their slope is trusted over the window's average. */
const minHistorySpanMs = 15 * 60_000;
/** The window's average burn is trusted once this share of it has elapsed. */
const minAverageElapsedFraction = 0.05;
/** A reading this many points below the previous one is a drop (a reset credit or a refund): the slope restarts. */
const dropTolerancePercent = 0.5;
/** Readings whose reset differs by more than this belong to another cycle. */
const sameCycleToleranceMs = 60_000;

export function windowDurationMinutes(win: Pick<UsageWindow, "windowKind" | "windowMinutes">): number | null {
  if (typeof win.windowMinutes === "number" && Number.isFinite(win.windowMinutes) && win.windowMinutes > 0) {
    return win.windowMinutes;
  }
  if (win.windowKind === "5h") return 5 * 60;
  if (win.windowKind === "weekly") return 7 * 24 * 60;
  return null;
}

function windowResetMs(win: Pick<UsageWindow, "resetsAt">): number | null {
  if (win.resetsAt === undefined) return null;
  const ms = Date.parse(win.resetsAt);
  return Number.isFinite(ms) && ms > 0 ? ms : null;
}

export function computeWindowElapsedFraction(
  win: Pick<UsageWindow, "windowKind" | "windowMinutes" | "resetsAt">,
  nowMs: number = Date.now(),
): number | undefined {
  const resetMs = windowResetMs(win);
  const minutes = windowDurationMinutes(win);
  if (resetMs === null || minutes === null) return undefined;
  const windowMs = minutes * 60_000;
  const remainingMs = resetMs - nowMs;
  if (remainingMs <= 0) return 1;
  const fraction = Math.max(0, Math.min(1, (windowMs - remainingMs) / windowMs));
  return Math.round(fraction * 1000) / 1000;
}

/** The window's used percent, from usedPercent or, when that is not a number, from remainingPercent. */
export function windowUsedPercent(win: Pick<UsageWindow, "usedPercent" | "remainingPercent">): number {
  if (Number.isFinite(win.usedPercent)) return clampPercent(win.usedPercent);
  return clampPercent(100 - win.remainingPercent);
}

/** The window's own readings in its current cycle: oldest first, one per instant, none after now or the reset. */
export function windowCycleSamples(win: UsageWindow, nowMs: number = Date.now()): { readonly ms: number; readonly used: number }[] {
  const resetMs = windowResetMs(win);
  const minutes = windowDurationMinutes(win);
  const cycleStartMs = resetMs !== null && minutes !== null ? resetMs - minutes * 60_000 : Number.NEGATIVE_INFINITY;
  const upperMs = resetMs !== null ? Math.min(nowMs, resetMs) : nowMs;
  const points: { ms: number; used: number }[] = [];
  for (const sample of win.history ?? []) {
    const ms = Date.parse(sample.capturedAt);
    if (!Number.isFinite(ms) || typeof sample.usedPercent !== "number" || !Number.isFinite(sample.usedPercent)) continue;
    if (ms <= cycleStartMs || ms > upperMs) continue;
    points.push({ ms, used: clampPercent(sample.usedPercent) });
  }
  points.sort((a, b) => a.ms - b.ms);
  const unique: { ms: number; used: number }[] = [];
  for (const point of points) {
    const last = unique[unique.length - 1];
    if (last !== undefined && last.ms === point.ms) {
      unique[unique.length - 1] = point;
    } else {
      unique.push(point);
    }
  }
  return unique;
}

interface BurnEstimate {
  readonly ratePerMs: number;
  readonly source: Exclude<UsageBurnSource, "none">;
  readonly anchorMs: number;
  readonly anchorUsed: number;
}

/**
 * Burn from the window's own readings (recency-weighted slope of the run after the last drop, once it spans
 * 15 minutes), else the window's average since it opened (once 5% of it has elapsed), else unknown.
 */
function estimateBurn(win: UsageWindow, used: number, nowMs: number, resetMs: number | null, windowMs: number | null): BurnEstimate | null {
  const samples = windowCycleSamples(win, nowMs);
  let start = 0;
  for (let i = 1; i < samples.length; i += 1) {
    if (samples[i]!.used < samples[i - 1]!.used - dropTolerancePercent) start = i;
  }
  const run = samples.slice(start);
  const latest = run[run.length - 1];
  const droppedSince = latest !== undefined && used < latest.used - dropTolerancePercent;
  if (latest !== undefined && !droppedSince && run.length >= 2 && latest.ms - run[0]!.ms >= minHistorySpanMs) {
    let weightedUsed = 0;
    let weightedMs = 0;
    for (let i = 1; i < run.length; i += 1) {
      weightedUsed += i * Math.max(0, run[i]!.used - run[i - 1]!.used);
      weightedMs += i * (run[i]!.ms - run[i - 1]!.ms);
    }
    const rate = weightedMs > 0 ? weightedUsed / weightedMs : 0;
    if (Number.isFinite(rate) && rate >= 0) {
      const fresh = Math.abs(latest.used - used) <= dropTolerancePercent;
      return { ratePerMs: rate, source: "history", anchorMs: fresh ? latest.ms : nowMs, anchorUsed: fresh ? latest.used : used };
    }
  }
  if (resetMs !== null && windowMs !== null) {
    const elapsedMs = windowMs - (resetMs - nowMs);
    if (elapsedMs > 0 && elapsedMs >= windowMs * minAverageElapsedFraction) {
      const rate = used / elapsedMs;
      if (Number.isFinite(rate) && rate >= 0) return { ratePerMs: rate, source: "average", anchorMs: nowMs, anchorUsed: used };
    }
  }
  return null;
}

/**
 * Where a window is headed: capped, capping before its reset (and when), or safe through it (and how full it ends),
 * from its burn. Every figure is finite and in range: no NaN, Infinity or negative time ever leaves here.
 */
export function computeWindowRunway(win: UsageWindow, nowMs: number = Date.now()): UsageWindowRunway {
  const used = windowUsedPercent(win);
  const resetMs = windowResetMs(win);
  const minutes = windowDurationMinutes(win);
  const windowMs = minutes !== null ? minutes * 60_000 : null;

  if (resetMs !== null && resetMs <= nowMs) {
    return { status: "reset_passed", risk: "safe", usedPercent: used, burnSource: "none", overrun: false, headline: "Reset since last read" };
  }

  const resetInMs = resetMs !== null ? resetMs - nowMs : undefined;
  const elapsedFraction = computeWindowElapsedFraction(win, nowMs);
  const burn = estimateBurn(win, used, nowMs, resetMs, windowMs);
  const burnPctPerHour = burn !== null ? Math.round(burn.ratePerMs * 3_600_000 * 100) / 100 : undefined;
  const base = {
    usedPercent: used,
    ...(elapsedFraction === undefined ? {} : { elapsedFraction }),
    ...(resetInMs === undefined ? {} : { resetInMs }),
    ...(burnPctPerHour === undefined ? {} : { burnPctPerHour }),
    burnSource: burn !== null ? burn.source : ("none" as const),
  };

  if (used >= 100) {
    return { ...base, status: "capped", risk: "cap", projectedUsedPercent: 100, overrun: false, capInMs: 0, headline: "Capped" };
  }
  if (burn === null) {
    const risk: UsageRunwayRisk = used >= runwayWatchPercent ? "watch" : "safe";
    const headline = resetMs !== null ? "Early in window" : used <= 0 ? "Not started" : "No reset time";
    return { ...base, status: resetMs === null ? "no_reset" : "early", risk, overrun: false, headline };
  }

  const capAtMs = burn.ratePerMs > 0 ? burn.anchorMs + (100 - burn.anchorUsed) / burn.ratePerMs : null;
  const capInMs = capAtMs !== null && Number.isFinite(capAtMs) ? Math.max(0, Math.round(capAtMs - nowMs)) : undefined;

  if (resetMs === null) {
    const risk: UsageRunwayRisk = used >= runwayWatchPercent ? "watch" : "safe";
    return { ...base, status: "no_reset", risk, overrun: false, ...(capInMs === undefined ? {} : { capInMs }), headline: "No reset time" };
  }

  if (capAtMs !== null && capInMs !== undefined && capAtMs < resetMs) {
    return {
      ...base,
      status: "cap_before_reset",
      risk: "cap",
      projectedUsedPercent: 100,
      overrun: true,
      capInMs,
      headline: capInMs < 60_000 ? "Cap any minute" : `Cap in ${formatCompactDuration(capInMs)}`,
    };
  }

  const projectedUsedPercent = clampPercent(burn.anchorUsed + burn.ratePerMs * (resetMs - burn.anchorMs));
  const risk: UsageRunwayRisk = projectedUsedPercent >= runwayWatchPercent ? "watch" : "safe";
  return { ...base, status: "safe_through_reset", risk, projectedUsedPercent, overrun: false, headline: "Safe through reset" };
}

/** The compact pace words kept on the window for older readers of the snapshot ("Cap in 2h", "~38% left at reset"). */
export function runwayPace(runway: UsageWindowRunway): { readonly paceStatus: UsageWindowPaceStatus; readonly paceLabel: string } | null {
  switch (runway.status) {
    case "capped":
    case "cap_before_reset":
      return { paceStatus: "cap_before_reset", paceLabel: runway.headline };
    case "safe_through_reset": {
      const left = Math.round(Math.max(0, Math.min(100, 100 - (runway.projectedUsedPercent ?? runway.usedPercent))));
      return { paceStatus: "reset_before_cap", paceLabel: `~${left}% left at reset` };
    }
    default:
      return null;
  }
}

/** Burn in percent per hour as a short figure: "idle", "<0.1%/h", "4.2%/h", "18%/h". */
export function formatBurnRate(runway: Pick<UsageWindowRunway, "burnPctPerHour" | "burnSource">): string {
  const rate = runway.burnPctPerHour;
  if (rate === undefined || !Number.isFinite(rate) || runway.burnSource === "none") return "n/a";
  if (rate <= 0) return "idle";
  if (rate < 0.1) return "<0.1%/h";
  if (rate < 10) return `${rate.toFixed(1)}%/h`;
  return `${Math.round(rate)}%/h`;
}

/** Puts the stored readings of the window's current cycle on it (merged with any it carries, newest kept). */
export function attachWindowHistory(win: UsageWindow, points: readonly UsageQuotaHistoryPoint[]): UsageWindow {
  const resetMs = windowResetMs(win);
  const byMs = new Map<number, UsageWindowSample>();
  for (const sample of win.history ?? []) {
    const ms = Date.parse(sample.capturedAt);
    if (Number.isFinite(ms) && Number.isFinite(sample.usedPercent)) byMs.set(ms, { capturedAt: new Date(ms).toISOString(), usedPercent: clampPercent(sample.usedPercent) });
  }
  if (resetMs !== null) {
    for (const point of points) {
      const ms = Date.parse(point.capturedAt);
      const pointResetMs = Date.parse(point.resetsAt);
      if (!Number.isFinite(ms) || !Number.isFinite(pointResetMs) || !Number.isFinite(point.usedPercent)) continue;
      if (Math.abs(pointResetMs - resetMs) > sameCycleToleranceMs) continue;
      byMs.set(ms, { capturedAt: new Date(ms).toISOString(), usedPercent: clampPercent(point.usedPercent) });
    }
  }
  const { history: _previous, ...rest } = win;
  if (byMs.size === 0) return rest;
  const history = [...byMs.entries()]
    .sort(([a], [b]) => a - b)
    .slice(-usageWindowHistoryMax)
    .map(([, sample]) => sample);
  return { ...rest, history };
}

/**
 * The window with its current-cycle readings attached and its elapsed share and pace words recomputed for now.
 * Pace words a peer or a cache carried are dropped when the window has a reset (they were true when written).
 */
export function enrichWindowPace(
  win: UsageWindow,
  history: readonly UsageQuotaHistoryPoint[] = [],
  nowMs: number = Date.now(),
): UsageWindow {
  const withHistory = attachWindowHistory(win, history);
  const runway = computeWindowRunway(withHistory, nowMs);
  const pace = runwayPace(runway);
  const { paceStatus: givenStatus, paceLabel: givenLabel, elapsedFraction: givenElapsed, ...rest } = withHistory;
  const keepGiven = withHistory.resetsAt === undefined && pace === null;
  const elapsedFraction = runway.elapsedFraction ?? (withHistory.resetsAt === undefined ? givenElapsed : undefined);
  return {
    ...rest,
    ...(elapsedFraction === undefined ? {} : { elapsedFraction }),
    ...(pace !== null
      ? pace
      : keepGiven && givenStatus !== undefined && givenLabel !== undefined
        ? { paceStatus: givenStatus, paceLabel: givenLabel }
        : {}),
  };
}

const PROVIDER_PREFIX_PATTERNS: readonly RegExp[] = [
  /^antigravity\s*\(agy\)(?:\s*[·:/-]\s*|\s+)/i,
  /^antigravity(?:\s*[·:/-]\s*|\s+(?=(?:antigravity|gemini|claude|gpt|weekly|five|5|session)))/i,
  /^codex(?:\s*[·:/-]\s*|\s+(?=(?:codex|weekly|five|5|session|primary|secondary|monthly)))/i,
  /^claude(?:\s*[·:/-]\s*)/i,
  /^grok(?:\s*[·:/-]\s*)/i,
  /^cursor(?:\s*[·:/-]\s*)/i,
];

function stripRedundantProviderPrefixes(text: string): string {
  let out = text.trim();
  for (let i = 0; i < 6; i += 1) {
    let changed = false;
    for (const pattern of PROVIDER_PREFIX_PATTERNS) {
      const next = out.replace(pattern, "").trim();
      if (next !== "" && next !== out) {
        out = next;
        changed = true;
      }
    }
    if (!changed) break;
  }
  return out;
}

function cleanWindowGroupName(rawGroup: string): string {
  let g = stripRedundantProviderPrefixes(rawGroup).replace(/\s+/g, " ").trim();
  g = g.replace(/\s+and\s+/gi, " & ");
  g = g.replace(/\s+models?$/i, "").trim();
  return g;
}

function cleanWindowLabelCore(raw: string, hasGroup: boolean): string {
  let s = stripRedundantProviderPrefixes(raw).replace(/\s+/g, " ").trim();
  s = s.replace(/\s+\b(?:remaining|used)\b$/i, "").trim();
  if (/^(?:five[\s-]*hour|5[\s-]*hour|5h)(?:\s+(?:limit|window|quota))?$/i.test(s)) {
    return hasGroup ? "(5h)" : "Session (5h)";
  }
  if (/^(?:weekly|7[\s-]*day|7d)(?:\s+(?:limit|window|quota))?$/i.test(s)) {
    return "Weekly";
  }
  s = s.replace(/\b(weekly|five[\s-]*hour|5[\s-]*hour|5h|session)\s+limit$/i, "$1").trim();
  return s;
}

/**
 * Clean, concise window name with zero duplicated provider prefixes and zero
 * trailing "Remaining"/"Used" noise (e.g. "Weekly", "Session (5h)", "Gemini Weekly").
 */
export function windowDisplayName(win: Pick<UsageWindow, "label" | "group">, hideEmails = false): string {
  const mask = (value: string): string => (hideEmails ? maskSensitiveText(value) : value);
  const rawLabel = win.label.trim();
  const rawGroup = (win.group ?? "").trim();

  if (rawGroup !== "") {
    const group = mask(cleanWindowGroupName(rawGroup));
    const label = mask(cleanWindowLabelCore(rawLabel, group !== ""));
    if (group === "") return label || mask(rawLabel);
    if (label === "" || label.toLowerCase().includes(group.toLowerCase())) return label || group;
    return mask(`${group} ${label}`);
  }

  const stripped = stripRedundantProviderPrefixes(rawLabel);
  if (stripped.includes("·")) {
    const parts = stripped
      .split("·")
      .map((part) => part.trim())
      .filter((part) => part !== "");
    const dedupParts: string[] = [];
    for (const part of parts) {
      const lower = part.toLowerCase();
      if (dedupParts.length > 0 && dedupParts[dedupParts.length - 1]!.toLowerCase() === lower) continue;
      dedupParts.push(part);
    }
    if (dedupParts.length >= 2) {
      const group = mask(cleanWindowGroupName(dedupParts.slice(0, -1).join(" · ")));
      const leaf = mask(cleanWindowLabelCore(dedupParts[dedupParts.length - 1]!, group !== ""));
      if (group !== "" && leaf !== "" && !leaf.toLowerCase().includes(group.toLowerCase())) {
        return mask(`${group} ${leaf}`);
      }
      if (leaf !== "") return leaf;
    }
  }

  return mask(cleanWindowLabelCore(stripped, false) || rawLabel);
}

/** Compact a formatted window name for cards, callouts, and launcher nudges. */
export function compactWindowDisplayName(name: string, windowKind: UsageWindowKind): string {
  const compact = name.replace(/Claude\s*&\s*GPT/i, "Claude/GPT");
  return windowKind === "5h" ? compact.replace(/^(?:Session(?: \(5h\))?)$/i, "5h").replace(/\(5h\)$/, "5h") : compact;
}

/** Compact labels shared by the deck and launcher. Preserve model-specific limits and privacy masking. */
export function formatCardWindowLabel(win: Pick<UsageWindow, "label" | "group" | "windowKind">, hideEmails = false): string {
  return compactWindowDisplayName(windowDisplayName(win, hideEmails), win.windowKind);
}

/** Keep history-based burn estimates, but use the deck's tighter warning threshold. */
export function quotaVerdict(runway: UsageWindowRunway): { tone: UsageRemainingTone; text: string } {
  if (runway.status === "capped" || runway.status === "cap_before_reset") {
    return { tone: "critical", text: runway.headline };
  }
  if (runway.status === "safe_through_reset" && runway.projectedUsedPercent !== undefined) {
    const left = 100 - runway.projectedUsedPercent;
    if (left < TIGHT_AT_RESET_PERCENT) return { tone: "warn", text: `~${Math.round(left)}% left at reset` };
  }
  return { tone: "healthy", text: runway.status === "no_reset" || runway.status === "reset_passed" ? "" : runway.headline };
}

function activeWindow(win: UsageWindow, nowMs: number): boolean {
  const reset = windowResetMs(win);
  return reset === null ? windowUsedPercent(win) > 0 : reset > nowMs;
}

/** True when a provider reading is explicitly marked stale or older than usageStaleThresholdMs. */
export function isProviderReadingStale(
  provider: Pick<UsageProviderSnapshot, "stale" | "dataUpdatedAt" | "checkedAt">,
  nowMs: number,
): boolean {
  if (provider.stale === true) return true;
  return nowMs - providerReadingTimestampMs(provider) > usageStaleThresholdMs;
}

/** True when a provider reading is healthy and fresh enough for active quota guidance. */
export function isProviderReadingUsable(
  provider: Pick<UsageProviderSnapshot, "status" | "stale" | "dataUpdatedAt" | "checkedAt">,
  nowMs: number,
): boolean {
  return provider.status === "ok" && !isProviderReadingStale(provider, nowMs);
}

/** Capping soonest first, otherwise least remaining. Failed, stale, expired and idle readings never lead. */
export function isDeckCandidate(row: UsageRunwayRow): boolean {
  return (
    (row.status ?? "ok") === "ok" &&
    !row.stale &&
    row.runway.status !== "reset_passed" &&
    !(row.runway.status === "no_reset" && row.runway.usedPercent === 0)
  );
}

export function compareDeckWindows(a: UsageRunwayRow, b: UsageRunwayRow): number {
  const cap = (row: UsageRunwayRow) => row.runway.risk === "cap" ? row.runway.capInMs ?? 0 : Infinity;
  const active = Number(isDeckCandidate(b)) - Number(isDeckCandidate(a));
  if (active) return active;
  if (cap(a) !== cap(b)) return cap(a) - cap(b);
  return a.window.remainingPercent - b.window.remainingPercent;
}

const ISO_DAY_PATTERN = /^\d{4}-\d{2}-\d{2}$/;

function hasDatedDailyTrend(trend: readonly UsageProviderDailyPoint[] | undefined): boolean {
  return trend !== undefined && trend.some((pt) => ISO_DAY_PATTERN.test(pt.date));
}

function utcDayKey(utcDayMs: number): string {
  return new Date(utcDayMs).toISOString().slice(0, 10);
}

function addUtcCalendarDays(utcDayMs: number, days: number): string {
  return utcDayKey(utcDayMs + days * 86_400_000);
}

export function weekSpend(summary: UsageApiValueSummary, checkedAt: string): number[] {
  const end = new Date(checkedAt);
  if (!Number.isFinite(end.getTime())) return [0, 0, 0, 0, 0, 0, 0];

  const anchorMs = Date.UTC(end.getFullYear(), end.getMonth(), end.getDate());
  const anchorTodayKey = utcDayKey(anchorMs);
  const anchorYesterdayKey = addUtcCalendarDays(anchorMs, -1);
  const maxAheadKey = addUtcCalendarDays(anchorMs, 1);

  const buckets = new Map<string, number>();
  let latestDayKey = anchorTodayKey;
  for (const day of summary.dailyTrend) {
    if (!ISO_DAY_PATTERN.test(day.date)) continue;
    const cost = Number.isFinite(day.totalUsd) && day.totalUsd > 0 ? day.totalUsd : 0;
    buckets.set(day.date, roundUsd((buckets.get(day.date) ?? 0) + cost));
    if (day.date > latestDayKey && day.date <= maxAheadKey) {
      latestDayKey = day.date;
    }
  }

  const undatedToday =
    summary.undatedTodayUsd !== undefined
      ? summary.undatedTodayUsd
      : summary.dailyTrend.length === 0
        ? summary.todayUsd
        : 0;
  const undatedYesterday =
    summary.undatedYesterdayUsd !== undefined
      ? summary.undatedYesterdayUsd
      : summary.dailyTrend.length === 0
        ? summary.yesterdayUsd
        : 0;

  if (Number.isFinite(undatedToday) && undatedToday > 0) {
    buckets.set(anchorTodayKey, roundUsd((buckets.get(anchorTodayKey) ?? 0) + undatedToday));
  }
  if (Number.isFinite(undatedYesterday) && undatedYesterday > 0) {
    buckets.set(anchorYesterdayKey, roundUsd((buckets.get(anchorYesterdayKey) ?? 0) + undatedYesterday));
  }

  const endMs = Date.parse(`${latestDayKey}T00:00:00Z`);
  return Array.from({ length: 7 }, (_, i) => buckets.get(addUtcCalendarDays(endMs, i - 6)) ?? 0);
}

export function usageAgentKind(provider: UsageProviderSnapshot): string {
  return provider.provider === "custom" && /^open\s*code\b/i.test(provider.label) ? "opencode" : provider.provider;
}

export function quotaAccountState(provider: UsageProviderSnapshot): "sign in" | "pay as you go" | null {
  if (provider.windows.length > 0) return null;
  if (/\b(?:not (?:signed|logged) in|sign in|login required|unauthenticated|session expired|please authenticate)\b/i.test(provider.message ?? "")) return "sign in";
  if (provider.status === "ok" && (usageAgentKind(provider) === "opencode" || /pay.as.you.go/i.test(provider.planLabel ?? provider.message ?? ""))) {
    return "pay as you go";
  }
  return null;
}

export interface LauncherQuota {
  readonly kind: string;
  readonly name: string;
  readonly profiles: readonly UsageProviderSnapshot[];
  readonly profile: UsageProviderSnapshot;
  readonly auto: boolean;
  readonly window?: UsageWindow;
  readonly windowLabel?: string;
  readonly resetHint?: string;
  readonly state: ReturnType<typeof quotaAccountState>;
}

export function launcherWindow(profile: UsageProviderSnapshot, nowMs: number): UsageWindow | undefined {
  if (!isProviderReadingUsable(profile, nowMs)) return undefined;
  return profile.windows.filter(win => Number.isFinite(win.remainingPercent) && activeWindow(win, nowMs))
    .sort((a, b) => a.remainingPercent - b.remainingPercent || (windowResetMs(a) ?? Infinity) - (windowResetMs(b) ?? Infinity))[0];
}

/** Quotas are machine-local here. A second machine is never a second profile. */
export function launcherQuotas(
  snapshot: UsageDeckSnapshot,
  prefs: UsageDeckPrefs,
  hostId: string,
  availableKinds: readonly string[],
  picks: Readonly<Record<string, string>>,
  nowMs: number,
): LauncherQuota[] {
  const local = snapshot.providers.filter(p => p.hostId === hostId && (hostId !== "this-mac" || prefs.includeThisMac));
  const providers = filterVisibleProviders(deduplicateUsageProviders(local), prefs);
  return availableKinds.flatMap((kind): LauncherQuota[] => {
    if (kind === "custom") return [];
    const profiles = providers.filter(p => usageAgentKind(p) === kind).map(p => {
      const configured = prefs.extraProfiles.find(extra =>
        extra.provider === p.provider && extra.id === p.profileKey && (!extra.hostId || extra.hostId === "*" || extra.hostId === hostId));
      return configured ? { ...p, label: configured.label } : p;
    });
    if (!profiles.length) return [];
    const candidates = profiles.map(profile => ({ profile, win: launcherWindow(profile, nowMs) }));
    const manual = candidates.find(item => item.profile.id === picks[kind]);
    const auto = profiles.length > 1 && !manual;
    const { profile, win } = manual ?? candidates.reduce((best, next) =>
      (next.win?.remainingPercent ?? -1) > (best.win?.remainingPercent ?? -1) ? next : best);
    const reset = win && windowResetMs(win);
    const resetHint = win && reset && win.remainingPercent < LAUNCHER_ALT_MIN_PERCENT
      ? formatCompactDuration(reset - nowMs) : undefined;
    const name = kind === "opencode" ? "OpenCode" : providerDisplayName(profile.provider);
    const windowLabel = win ? formatCardWindowLabel(win, prefs.hideEmails) : undefined;
    return [{
      kind,
      name,
      profiles,
      auto,
      profile,
      window: win,
      ...(windowLabel === undefined ? {} : { windowLabel }),
      resetHint,
      state: quotaAccountState(profile),
    }];
  });
}

export function launcherAlternative(selected: LauncherQuota | undefined, choices: readonly LauncherQuota[]): LauncherQuota | undefined {
  if (!selected?.window || selected.auto || selected.window.remainingPercent >= LAUNCHER_NUDGE_LOW_PERCENT) return undefined;
  return choices.filter(option => option.kind !== selected.kind && (option.window?.remainingPercent ?? 0) >= LAUNCHER_ALT_MIN_PERCENT)
    .sort((a, b) => b.window!.remainingPercent - a.window!.remainingPercent)[0];
}

/** The short length tag shown after a window name ("5h", "7d"), or null when the name already says it. */
export function windowKindTag(win: Pick<UsageWindow, "windowKind">, name: string): string | null {
  if (win.windowKind === "other") return null;
  const tag = win.windowKind === "weekly" ? "7d" : "5h";
  const lower = name.toLowerCase();
  if (lower.includes(tag)) return null;
  if (win.windowKind === "5h" && ["5-hour", "five-hour", "5 hour"].some((words) => lower.includes(words))) return null;
  return tag;
}

function runwayTier(row: Pick<UsageRunwayRow, "runway" | "stale" | "status">): number {
  if ((row.status ?? "ok") !== "ok" || row.stale || row.runway.status === "reset_passed") return 3;
  if (row.runway.status === "capped") return 0;
  if (row.runway.status === "cap_before_reset") return 1;
  return 2;
}

/**
 * Runway order: capped windows (locked longest first), then windows capping before their reset (soonest cap first),
 * then the rest by how full they end the cycle, then stale readings and windows that reset since they were read.
 */
export function compareRunwayRows(a: UsageRunwayRow, b: UsageRunwayRow): number {
  const tierA = runwayTier(a);
  const tierB = runwayTier(b);
  if (tierA !== tierB) return tierA - tierB;
  if (tierA === 0) {
    const diff = (b.runway.resetInMs ?? 0) - (a.runway.resetInMs ?? 0);
    if (diff !== 0) return diff;
  } else if (tierA === 1) {
    const diff = (a.runway.capInMs ?? 0) - (b.runway.capInMs ?? 0);
    if (diff !== 0) return diff;
  } else if (tierA === 2) {
    const endA = a.runway.projectedUsedPercent ?? a.runway.usedPercent;
    const endB = b.runway.projectedUsedPercent ?? b.runway.usedPercent;
    if (endA !== endB) return endB - endA;
  }
  if (a.runway.usedPercent !== b.runway.usedPercent) return b.runway.usedPercent - a.runway.usedPercent;
  return a.key < b.key ? -1 : a.key > b.key ? 1 : 0;
}

/**
 * Every window of the given accounts as a runway row, ranked by `compareRunwayRows`. Account names follow Hide
 * emails and nicknames; `indexMap` keeps "Claude Account 2" stable when a host filter hides other accounts.
 */
export function buildRunwayRows(
  providers: readonly UsageProviderSnapshot[],
  prefs: Pick<UsageDeckPrefs, "hideEmails" | "accountNicknames">,
  nowMs: number = Date.now(),
  indexMap?: ReadonlyMap<string, number>,
): UsageRunwayRow[] {
  const counts = new Map<UsageProviderKind, number>();
  const seen = new Set<string>();
  const rows: UsageRunwayRow[] = [];
  for (const provider of providers) {
    const fallbackIndex = counts.get(provider.provider) ?? 0;
    counts.set(provider.provider, fallbackIndex + 1);
    if (provider.windows.length === 0) continue;
    const display = resolveAccountDisplay(provider, indexMap?.get(provider.id) ?? fallbackIndex, prefs);
    const rawHostLabel = provider.hostLabel ?? provider.hostId;
    const hostLabel = rawHostLabel !== undefined && prefs.hideEmails ? maskSensitiveText(rawHostLabel) : rawHostLabel;
    const seenOnHosts =
      provider.seenOnHosts === undefined
        ? undefined
        : prefs.hideEmails
          ? provider.seenOnHosts.map((host) => maskSensitiveText(host))
          : provider.seenOnHosts;
    const stale = isProviderReadingStale(provider, nowMs);
    provider.windows.forEach((win, index) => {
      let key = `${provider.id}::${win.id}`;
      if (seen.has(key)) key = `${key}::${index}`;
      seen.add(key);
      rows.push({
        key,
        providerId: provider.id,
        provider: provider.provider,
        providerName: providerDisplayName(provider.provider),
        accountTitle: display.title,
        ...(display.planLabel === undefined ? {} : { planLabel: display.planLabel }),
        ...(provider.hostId === undefined ? {} : { hostId: provider.hostId }),
        ...(hostLabel === undefined ? {} : { hostLabel }),
        ...(seenOnHosts === undefined || seenOnHosts.length === 0 ? {} : { seenOnHosts }),
        window: win,
        windowName: windowDisplayName(win, prefs.hideEmails),
        runway: computeWindowRunway(win, nowMs),
        stale,
        status: provider.status,
      });
    });
  }
  return rows.sort(compareRunwayRows);
}

/**
 * The burn chart for one window: its readings as a stepped line over the cycle (each holds until the next, the last
 * until now), the projection dashed from now to the cap or the reset, the overrun stretch, and the now and reset
 * rules. Fewer than 2 readings is "warming": the rules and any projection still draw, so the chart is never empty.
 */
export function buildBurnChart(win: UsageWindow, nowMs: number = Date.now()): UsageBurnChart {
  const runway = computeWindowRunway(win, nowMs);
  const used = runway.usedPercent;
  const resetMs = windowResetMs(win);
  const minutes = windowDurationMinutes(win);
  const samples = windowCycleSamples(win, nowMs);
  const last = samples[samples.length - 1];
  if (runway.status !== "reset_passed" && (last === undefined || Math.abs(last.used - used) > dropTolerancePercent)) {
    samples.push({ ms: last !== undefined && last.ms >= nowMs ? last.ms + 1 : nowMs, used });
  }

  let startMs: number;
  let endMs: number;
  if (resetMs !== null && minutes !== null) {
    startMs = resetMs - minutes * 60_000;
    endMs = resetMs;
  } else if (samples.length > 0) {
    const firstMs = samples[0]!.ms;
    const span = Math.max(60 * 60_000, nowMs - firstMs);
    startMs = firstMs;
    endMs = nowMs + span * 0.25;
  } else {
    startMs = nowMs - 5 * 60 * 60_000;
    endMs = nowMs + 60 * 60_000;
  }
  if (!(endMs > startMs)) endMs = startMs + 60_000;
  const xOf = (ms: number): number => {
    const x = (ms - startMs) / (endMs - startMs);
    return Number.isFinite(x) ? Math.round(Math.max(0, Math.min(1, x)) * 10_000) / 10_000 : 0;
  };
  const yOf = (value: number): number => clampPercent(value);

  const nowX = xOf(nowMs);
  const points = samples.map((sample) => ({ x: xOf(sample.ms), y: yOf(sample.used) }));
  const steps: UsageBurnChartPoint[] = [];
  points.forEach((point, index) => {
    if (index > 0) steps.push({ x: point.x, y: points[index - 1]!.y });
    steps.push(point);
  });
  const tail = points[points.length - 1];
  if (tail !== undefined && runway.status !== "reset_passed" && nowX > tail.x) steps.push({ x: nowX, y: tail.y });

  let projection: UsageBurnChart["projection"];
  let overrun: UsageBurnChart["overrun"];
  const from = { x: nowX, y: yOf(used) };
  if (runway.status === "cap_before_reset" && runway.capInMs !== undefined) {
    const capX = xOf(nowMs + runway.capInMs);
    projection = { from, to: { x: capX, y: 100 } };
    if (resetMs !== null) overrun = { x1: capX, x2: xOf(resetMs) };
  } else if (runway.status === "safe_through_reset" && resetMs !== null && runway.projectedUsedPercent !== undefined) {
    projection = { from, to: { x: xOf(resetMs), y: yOf(runway.projectedUsedPercent) } };
  } else if (runway.status === "no_reset" && runway.burnPctPerHour !== undefined) {
    const endUsed = used + (runway.burnPctPerHour / 3_600_000) * (endMs - nowMs);
    projection = { from, to: { x: 1, y: yOf(endUsed) } };
  }

  return {
    state: samples.length >= 2 ? "ready" : "warming",
    sampleCount: samples.length,
    startMs,
    endMs,
    steps,
    samples: points,
    ...(projection === undefined ? {} : { projection }),
    ...(overrun === undefined ? {} : { overrun }),
    nowX,
    ...(resetMs === null ? {} : { resetX: xOf(resetMs) }),
  };
}

// --- Cross-machine account deduplication ---

const EXACT_EMAIL_PATTERN = /^([A-Z0-9._%+-]+@[A-Z0-9.-]+\.[A-Z]{2,})$/i;
const INLINE_EMAIL_PATTERN = /\b([A-Z0-9._%+-]+@[A-Z0-9.-]+\.[A-Z]{2,})\b/i;

export function extractNormalizedEmail(text: string | undefined): string | undefined {
  if (text === undefined) return undefined;
  const trimmed = text.trim();
  if (trimmed === "") return undefined;
  const exact = trimmed.match(EXACT_EMAIL_PATTERN);
  if (exact !== null) return exact[1]!.toLowerCase();
  const inline = trimmed.match(INLINE_EMAIL_PATTERN);
  return inline !== null ? inline[1]!.toLowerCase() : undefined;
}

const GENERIC_NON_ID_VALUES = new Set([
  "default",
  "pro",
  "plus",
  "max",
  "team",
  "free",
  "go",
  "ultra",
  "enterprise",
  "premium",
  "business",
  "starter",
  "hobby",
  "heavy",
  "supergrok",
  "pro lite",
  "max 5x",
  "max 20x",
  "custom",
]);

function normalizeStableAccountId(raw: string | undefined): string | undefined {
  if (raw === undefined) return undefined;
  const trimmed = raw.trim().toLowerCase();
  if (trimmed === "" || GENERIC_NON_ID_VALUES.has(trimmed)) return undefined;
  return trimmed;
}

/**
 * Deterministic, conservative canonical identity key for cross-machine deduplication:
 * 1. Canonical normalized (provider, accountEmail) when an email is present.
 * 2. Canonical normalized (provider, accountId) or (provider, profileFingerprint) when available.
 * 3. Fallback to (provider, hostId, profileKey/label/id) so unnamed local profiles on
 *    different machines are never falsely merged.
 */
export function accountDedupKey(provider: UsageProviderSnapshot): string {
  const email =
    extractNormalizedEmail(provider.accountEmail) ??
    extractNormalizedEmail(provider.account) ??
    extractNormalizedEmail(provider.label);
  if (email !== undefined) {
    return `email:${provider.provider}:${email}`;
  }
  const stableId = normalizeStableAccountId(provider.accountId);
  if (stableId !== undefined) {
    return `acct:${provider.provider}:${stableId}`;
  }
  const fingerprint = normalizeStableAccountId(provider.profileFingerprint);
  if (fingerprint !== undefined) {
    return `fp:${provider.provider}:${fingerprint}`;
  }
  const hostPart = (provider.hostId ?? "local").trim().toLowerCase();
  const localPart = (provider.profileKey ?? provider.label ?? provider.id).trim().toLowerCase();
  return `host:${provider.provider}:${hostPart}:${localPart}`;
}

function providerReadingTimestampMs(provider: Pick<UsageProviderSnapshot, "dataUpdatedAt" | "checkedAt">): number {
  const primary = provider.dataUpdatedAt !== undefined ? Date.parse(provider.dataUpdatedAt) : Number.NaN;
  if (Number.isFinite(primary)) return primary;
  const fallback = Date.parse(provider.checkedAt);
  return Number.isFinite(fallback) ? fallback : 0;
}

function compareProviderHealth(a: UsageProviderSnapshot, b: UsageProviderSnapshot): number {
  const aOk = a.status === "ok" ? 1 : 0;
  const bOk = b.status === "ok" ? 1 : 0;
  if (aOk !== bOk) return bOk - aOk;

  const aHasWin = a.windows.length > 0 ? 1 : 0;
  const bHasWin = b.windows.length > 0 ? 1 : 0;
  if (aHasWin !== bHasWin) return bHasWin - aHasWin;

  const aFresh = a.stale === true ? 0 : 1;
  const bFresh = b.stale === true ? 0 : 1;
  if (aFresh !== bFresh) return bFresh - aFresh;

  const tsDiff = providerReadingTimestampMs(b) - providerReadingTimestampMs(a);
  if (tsDiff !== 0) return tsDiff;

  return 0;
}

function agyGroupPriority(win: Pick<UsageWindow, "id" | "group" | "label">): number {
  const group = (win.group ?? "").trim();
  if (group === "") {
    const idLower = win.id.trim().toLowerCase();
    if (idLower.startsWith("gemini") || idLower.startsWith("gem-")) return 1;
    if (idLower.startsWith("3p") || idLower.startsWith("cg-") || idLower.includes("claude") || idLower.includes("gpt")) return 2;
    return 0;
  }
  const norm = cleanWindowGroupName(group).toLowerCase();
  if (norm.includes("gemini")) return 1;
  if (norm.includes("claude") || norm.includes("gpt") || norm.includes("3p") || norm.includes("third")) return 2;
  return 3;
}

function windowKindOrderRank(kind: UsageWindowKind): number {
  if (kind === "5h") return 0;
  if (kind === "weekly") return 1;
  return 2;
}

/**
 * Orders quota windows consistently:
 * - Ungrouped windows first, then Gemini primary ahead of Claude & GPT (3p), then other groups.
 * - Within each group, 5h comes before Weekly before other.
 * - Preserves relative order for ties so non-Antigravity layouts stay stable.
 */
export function sortUsageWindows<T extends Pick<UsageWindow, "id" | "label" | "group" | "windowKind">>(
  windows: readonly T[],
): T[] {
  if (windows.length <= 1) return [...windows];
  return windows
    .map((win, index) => ({ win, index }))
    .sort((a, b) => {
      const groupRankDiff = agyGroupPriority(a.win) - agyGroupPriority(b.win);
      if (groupRankDiff !== 0) return groupRankDiff;
      const groupA = cleanWindowGroupName(a.win.group ?? "").toLowerCase();
      const groupB = cleanWindowGroupName(b.win.group ?? "").toLowerCase();
      if (groupA !== groupB) return groupA < groupB ? -1 : 1;
      const kindDiff = windowKindOrderRank(a.win.windowKind) - windowKindOrderRank(b.win.windowKind);
      if (kindDiff !== 0) return kindDiff;
      return a.index - b.index;
    })
    .map((entry) => entry.win);
}

function normalizedWindowGroupKey(win: Pick<UsageWindow, "id" | "group">): string {
  const raw = (win.group ?? "").trim();
  if (raw !== "") {
    const cleaned = cleanWindowGroupName(raw).toLowerCase();
    if (cleaned.includes("gemini")) return "gemini";
    if (cleaned.includes("claude") || cleaned.includes("gpt") || cleaned.includes("3p") || cleaned.includes("third")) {
      return "claude & gpt";
    }
    return cleaned;
  }
  const idLower = win.id.trim().toLowerCase();
  if (idLower.startsWith("gemini-") || idLower.startsWith("gemini_") || idLower.startsWith("gem-") || idLower.startsWith("gem_") || idLower === "gemini") {
    return "gemini";
  }
  if (
    idLower.startsWith("3p-") ||
    idLower.startsWith("3p_") ||
    idLower.startsWith("cg-") ||
    idLower.startsWith("cg_") ||
    idLower.startsWith("claude-and-gpt") ||
    idLower.startsWith("claude_and_gpt") ||
    idLower.startsWith("claude-gpt") ||
    idLower.startsWith("claude_gpt") ||
    idLower === "3p"
  ) {
    return "claude & gpt";
  }
  return "";
}

function sameUsageWindowBucket(a: UsageWindow, b: UsageWindow): boolean {
  const groupA = normalizedWindowGroupKey(a);
  const groupB = normalizedWindowGroupKey(b);
  if (groupA !== "" && groupB !== "" && groupA !== groupB) {
    return false;
  }
  if (groupA !== groupB && (groupA === "" || groupB === "")) {
    // Only allow id match if one side lacks group metadata and the IDs are literally identical.
    return a.id === b.id && a.windowKind === b.windowKind;
  }
  if (
    groupA !== "" &&
    groupA === groupB &&
    (groupA === "gemini" || groupA === "claude & gpt") &&
    a.windowKind === b.windowKind &&
    a.windowKind !== "other"
  ) {
    return true;
  }
  if (a.id === b.id && a.windowKind === b.windowKind) {
    return true;
  }
  return a.windowKind === b.windowKind && windowDisplayName(a).toLowerCase() === windowDisplayName(b).toLowerCase();
}

function windowCyclesAreCompatible(primary: UsageWindow, peer: UsageWindow): boolean {
  const resetA = windowResetMs(primary);
  const resetB = windowResetMs(peer);
  if (resetA !== null && resetB !== null) {
    return Math.abs(resetA - resetB) <= sameCycleToleranceMs;
  }
  return resetA === null && resetB === null;
}

function mergeWindowHistories(
  primary: UsageWindow,
  others: readonly UsageWindow[],
): UsageWindow {
  const byMs = new Map<number, UsageWindowSample>();
  const addSamples = (win: UsageWindow): void => {
    for (const s of win.history ?? []) {
      const ms = Date.parse(s.capturedAt);
      if (Number.isFinite(ms) && Number.isFinite(s.usedPercent)) {
        byMs.set(ms, { capturedAt: new Date(ms).toISOString(), usedPercent: clampPercent(s.usedPercent) });
      }
    }
  };
  for (const w of others) {
    if (windowCyclesAreCompatible(primary, w)) addSamples(w);
  }
  addSamples(primary);
  if (byMs.size === 0) return primary;
  const history = [...byMs.entries()]
    .sort(([a], [b]) => a - b)
    .slice(-usageWindowHistoryMax)
    .map(([, sample]) => sample);
  return { ...primary, history };
}

function mergeSpendAcrossEntries(entries: readonly UsageProviderSnapshot[]): {
  readonly todayUsd?: number;
  readonly yesterdayUsd?: number;
  readonly thirtyDaysUsd?: number;
  readonly tokens30d?: number;
  readonly cacheSavingsUsd?: number;
  readonly dailyTrend?: readonly UsageProviderDailyPoint[];
  readonly undatedTodayUsd?: number;
  readonly undatedYesterdayUsd?: number;
} {
  // Keep at most one spend reading per hostId (the healthiest/freshest) so duplicate reads
  // from the same machine are never double-counted.
  const perHost = new Map<string, UsageProviderSnapshot>();
  for (const entry of entries) {
    const hasSpend =
      entry.todayUsd !== undefined ||
      entry.yesterdayUsd !== undefined ||
      entry.thirtyDaysUsd !== undefined ||
      entry.tokens30d !== undefined ||
      (entry.dailyTrend !== undefined && entry.dailyTrend.length > 0);
    if (!hasSpend) continue;
    const hostKey = (entry.hostId ?? entry.id).trim().toLowerCase();
    const prev = perHost.get(hostKey);
    if (prev === undefined || providerReadingTimestampMs(entry) > providerReadingTimestampMs(prev)) {
      perHost.set(hostKey, entry);
    }
  }
  if (perHost.size === 0) return {};

  // Avoid double-counting mirrored HTTP feeds carrying identical non-zero spend across hosts.
  const uniqueSources: UsageProviderSnapshot[] = [];
  const seenFeedSigs = new Set<string>();
  for (const item of perHost.values()) {
    if (item.sourceKind === "feed") {
      const sig = `${item.todayUsd ?? 0}|${item.yesterdayUsd ?? 0}|${item.thirtyDaysUsd ?? 0}|${item.tokens30d ?? 0}`;
      if (seenFeedSigs.has(sig)) continue;
      seenFeedSigs.add(sig);
    }
    uniqueSources.push(item);
  }
  if (uniqueSources.length === 1) {
    const only = uniqueSources[0]!;
    return {
      ...(only.todayUsd === undefined ? {} : { todayUsd: only.todayUsd }),
      ...(only.yesterdayUsd === undefined ? {} : { yesterdayUsd: only.yesterdayUsd }),
      ...(only.thirtyDaysUsd === undefined ? {} : { thirtyDaysUsd: only.thirtyDaysUsd }),
      ...(only.tokens30d === undefined ? {} : { tokens30d: only.tokens30d }),
      ...(only.cacheSavingsUsd === undefined ? {} : { cacheSavingsUsd: only.cacheSavingsUsd }),
      ...(only.dailyTrend === undefined ? {} : { dailyTrend: only.dailyTrend }),
      ...(only.undatedTodayUsd === undefined ? {} : { undatedTodayUsd: only.undatedTodayUsd }),
      ...(only.undatedYesterdayUsd === undefined ? {} : { undatedYesterdayUsd: only.undatedYesterdayUsd }),
    };
  }

  let hasToday = false;
  let hasYesterday = false;
  let has30d = false;
  let hasTokens = false;
  let hasUndated = false;
  let todayUsd = 0;
  let yesterdayUsd = 0;
  let thirtyDaysUsd = 0;
  let tokens30d = 0;
  let cacheSavingsUsd = 0;
  let undatedTodayUsd = 0;
  let undatedYesterdayUsd = 0;
  const dailyMap = new Map<string, { costUsd: number; tokens: number }>();

  for (const item of uniqueSources) {
    if (item.todayUsd !== undefined) {
      hasToday = true;
      todayUsd += item.todayUsd;
    }
    if (item.yesterdayUsd !== undefined) {
      hasYesterday = true;
      yesterdayUsd += item.yesterdayUsd;
    }
    if (item.thirtyDaysUsd !== undefined) {
      has30d = true;
      thirtyDaysUsd += item.thirtyDaysUsd;
    }
    if (item.tokens30d !== undefined) {
      hasTokens = true;
      tokens30d += item.tokens30d;
    }
    if (item.cacheSavingsUsd !== undefined && item.cacheSavingsUsd > 0) {
      cacheSavingsUsd += item.cacheSavingsUsd;
    }
    if (item.undatedTodayUsd !== undefined || item.undatedYesterdayUsd !== undefined) {
      hasUndated = true;
      undatedTodayUsd += Math.max(0, item.undatedTodayUsd ?? 0);
      undatedYesterdayUsd += Math.max(0, item.undatedYesterdayUsd ?? 0);
    } else if (!hasDatedDailyTrend(item.dailyTrend)) {
      if (item.todayUsd !== undefined || item.yesterdayUsd !== undefined) {
        hasUndated = true;
        undatedTodayUsd += Math.max(0, item.todayUsd ?? 0);
        undatedYesterdayUsd += Math.max(0, item.yesterdayUsd ?? 0);
      }
    }
    for (const pt of item.dailyTrend ?? []) {
      if (!pt.date) continue;
      const prev = dailyMap.get(pt.date) ?? { costUsd: 0, tokens: 0 };
      prev.costUsd += Number.isFinite(pt.costUsd) ? pt.costUsd : 0;
      prev.tokens += Number.isFinite(pt.tokens) ? pt.tokens : 0;
      dailyMap.set(pt.date, prev);
    }
  }

  const dailyTrend: UsageProviderDailyPoint[] = [...dailyMap.entries()]
    .sort(([a], [b]) => (a < b ? -1 : a > b ? 1 : 0))
    .slice(-30)
    .map(([date, agg]) => ({
      date,
      costUsd: roundUsd(agg.costUsd),
      tokens: Math.round(agg.tokens),
    }));

  return {
    ...(hasToday ? { todayUsd: roundUsd(todayUsd) } : {}),
    ...(hasYesterday ? { yesterdayUsd: roundUsd(yesterdayUsd) } : {}),
    ...(has30d ? { thirtyDaysUsd: roundUsd(thirtyDaysUsd) } : {}),
    ...(hasTokens ? { tokens30d: Math.round(tokens30d) } : {}),
    ...(cacheSavingsUsd > 0 ? { cacheSavingsUsd: roundUsd(cacheSavingsUsd) } : {}),
    ...(dailyTrend.length > 0 ? { dailyTrend } : {}),
    ...(hasUndated ? { undatedTodayUsd: roundUsd(undatedTodayUsd), undatedYesterdayUsd: roundUsd(undatedYesterdayUsd) } : {}),
  };
}

function stableDedupHash(input: string): string {
  // Deterministic 64-bit FNV-1a pair (pure JS, browser-safe) so canonical merged IDs
  // are stable across refreshes without leaking raw email addresses into DOM attributes or prefs.
  let h1 = 0x811c9dc5;
  let h2 = 0x9e3779b1;
  for (let i = 0; i < input.length; i += 1) {
    const code = input.charCodeAt(i);
    h1 ^= code;
    h1 = Math.imul(h1, 0x01000193);
    h2 ^= code + i;
    h2 = Math.imul(h2, 0x85ebca6b);
  }
  return `${(h1 >>> 0).toString(16).padStart(8, "0")}${(h2 >>> 0).toString(16).padStart(8, "0")}`;
}

/**
 * Deduplicates accounts representing the same subscription across machines into one
 * canonical entry with `seenOnHosts`, picking the freshest/healthiest quota reading
 * and merging non-overlapping machine spend cleanly without double-counting.
 */
export function deduplicateUsageProviders(providers: readonly UsageProviderSnapshot[]): UsageProviderSnapshot[] {
  const groups = new Map<string, UsageProviderSnapshot[]>();
  const order: string[] = [];

  for (const item of providers) {
    const key = accountDedupKey(item);
    let bucket = groups.get(key);
    if (bucket === undefined) {
      bucket = [];
      groups.set(key, bucket);
      order.push(key);
    }
    bucket.push(item);
  }

  const out: UsageProviderSnapshot[] = [];
  for (const key of order) {
    const group = groups.get(key)!;
    if (group.length === 1) {
      out.push(group[0]!);
      continue;
    }

    const ranked = [...group].sort(compareProviderHealth);
    const primary = ranked[0]!;

    const seenOnHosts: string[] = [];
    const seenHostLabelsLower = new Set<string>();
    const seenOnHostIds: string[] = [];
    const seenHostIdSet = new Set<string>();
    const mergedAccountIds: string[] = [];
    const seenAccountIdSet = new Set<string>();

    for (const entry of group) {
      for (const id of entry.mergedAccountIds ?? [entry.id]) {
        if (!seenAccountIdSet.has(id)) {
          seenAccountIdSet.add(id);
          mergedAccountIds.push(id);
        }
      }
      const hostIds = entry.seenOnHostIds ?? (entry.hostId !== undefined ? [entry.hostId] : []);
      for (const hid of hostIds) {
        if (hid !== "" && !seenHostIdSet.has(hid)) {
          seenHostIdSet.add(hid);
          seenOnHostIds.push(hid);
        }
      }
      const hostLabels =
        entry.seenOnHosts ?? (entry.hostLabel !== undefined ? [entry.hostLabel] : entry.hostId !== undefined ? [entry.hostId] : []);
      for (const hl of hostLabels) {
        const trimmed = hl.trim();
        if (trimmed !== "" && !seenHostLabelsLower.has(trimmed.toLowerCase())) {
          seenHostLabelsLower.add(trimmed.toLowerCase());
          seenOnHosts.push(trimmed);
        }
      }
    }

    // Merge windows: primary windows win, supplemented by same-bucket history from peers.
    // Match strictly by bucket identity (group + id/kind/name) so distinct groups like
    // gemini-5h and 3p-5h never collapse or cross-pollinate history.
    const primaryWindows = primary.windows.length > 0 ? primary.windows : (ranked.find((e) => e.windows.length > 0)?.windows ?? []);
    const mergedRawWindows: UsageWindow[] = primaryWindows.map((win) => {
      const matchingPeerWindows: UsageWindow[] = [];
      for (const other of ranked.slice(1)) {
        const peerMatch = other.windows.find((w) => sameUsageWindowBucket(win, w));
        if (peerMatch !== undefined) matchingPeerWindows.push(peerMatch);
      }
      return matchingPeerWindows.length > 0 ? mergeWindowHistories(win, matchingPeerWindows) : win;
    });
    // Preserve non-overlapping buckets from fresh ok peers ONLY for agy (e.g. if primary had partial buckets),
    // retaining existing primary-window behavior for Claude, Codex, Grok, Cursor, and custom providers.
    if (primary.provider === "agy") {
      const primaryIsFresh = primary.status === "ok" && primary.stale !== true;
      for (let i = 1; i < ranked.length; i += 1) {
        const other = ranked[i]!;
        if (other.status !== "ok" || other.windows.length === 0) continue;
        if (primaryIsFresh && other.stale === true) continue;
        for (const peerWin of other.windows) {
          if (mergedRawWindows.some((existing) => sameUsageWindowBucket(existing, peerWin))) continue;
          const matchingLaterPeers: UsageWindow[] = [];
          for (let j = i + 1; j < ranked.length; j += 1) {
            const later = ranked[j]!;
            if (later.status !== "ok" || later.windows.length === 0) continue;
            if (primaryIsFresh && later.stale === true) continue;
            const laterMatch = later.windows.find((w) => sameUsageWindowBucket(peerWin, w));
            if (laterMatch !== undefined) matchingLaterPeers.push(laterMatch);
          }
          mergedRawWindows.push(
            matchingLaterPeers.length > 0 ? mergeWindowHistories(peerWin, matchingLaterPeers) : peerWin,
          );
        }
      }
    }
    const mergedWindows = primary.provider === "agy" ? sortUsageWindows(mergedRawWindows) : mergedRawWindows;

    const spend = mergeSpendAcrossEntries(ranked);
    const firstNonEmpty = <T,>(pick: (p: UsageProviderSnapshot) => T | undefined): T | undefined => {
      for (const entry of ranked) {
        const v = pick(entry);
        if (v !== undefined) return v;
      }
      return undefined;
    };

    const detailRows = firstNonEmpty((p) => (p.detailRows !== undefined && p.detailRows.length > 0 ? p.detailRows : undefined));
    const multiHost = seenOnHostIds.length >= 2 || seenOnHosts.length >= 2;
    const canonicalId = multiHost ? `dedup:${primary.provider}:${stableDedupHash(key)}` : primary.id;

    out.push({
      ...primary,
      id: canonicalId,
      windows: mergedWindows,
      ...(seenOnHosts.length > 0 ? { seenOnHosts } : {}),
      ...(seenOnHostIds.length > 0 ? { seenOnHostIds } : {}),
      ...(mergedAccountIds.length > 1 ? { mergedAccountIds } : {}),
      account: firstNonEmpty((p) => p.account),
      accountEmail: firstNonEmpty((p) => p.accountEmail ?? extractNormalizedEmail(p.account) ?? extractNormalizedEmail(p.label)),
      accountId: firstNonEmpty((p) => p.accountId),
      profileFingerprint: firstNonEmpty((p) => p.profileFingerprint),
      planLabel: firstNonEmpty((p) => p.planLabel),
      extraUsageLabel: firstNonEmpty((p) => p.extraUsageLabel),
      resetCreditsCount: firstNonEmpty((p) => p.resetCreditsCount),
      cliVersion: firstNonEmpty((p) => p.cliVersion),
      ...(detailRows === undefined ? {} : { detailRows }),
      todayUsd: spend.todayUsd,
      yesterdayUsd: spend.yesterdayUsd,
      thirtyDaysUsd: spend.thirtyDaysUsd,
      tokens30d: spend.tokens30d,
      cacheSavingsUsd: spend.cacheSavingsUsd,
      dailyTrend: spend.dailyTrend,
      ...(spend.undatedTodayUsd === undefined ? {} : { undatedTodayUsd: spend.undatedTodayUsd }),
      ...(spend.undatedYesterdayUsd === undefined ? {} : { undatedYesterdayUsd: spend.undatedYesterdayUsd }),
    });
  }

  return out;
}

// --- Filtering, Host Slicing, Sidebar Summary, Dynamic Multi-Account Pools & API Value Summary ---

export function filterVisibleProviders(
  providers: readonly UsageProviderSnapshot[],
  prefs: Pick<UsageDeckPrefs, "enabledProviders" | "hiddenAccountIds">,
): readonly UsageProviderSnapshot[] {
  const hidden = new Set(prefs.hiddenAccountIds);
  return providers.filter((item) => {
    if (prefs.enabledProviders[item.provider] === false) return false;
    if (hidden.has(item.id)) return false;
    if (item.mergedAccountIds !== undefined && item.mergedAccountIds.some((id) => hidden.has(id))) return false;
    return true;
  });
}

/** Each account's place among the snapshot's accounts of its provider ("Claude Account 2" stays 2 under any filter). */
export function providerIndexMap(providers: readonly UsageProviderSnapshot[]): ReadonlyMap<string, number> {
  const counts = new Map<UsageProviderKind, number>();
  const map = new Map<string, number>();
  for (const item of providers) {
    const index = counts.get(item.provider) ?? 0;
    if (!map.has(item.id)) map.set(item.id, index);
    if (item.mergedAccountIds !== undefined) {
      for (const id of item.mergedAccountIds) {
        if (!map.has(id)) map.set(id, index);
      }
    }
    counts.set(item.provider, index + 1);
  }
  return map;
}

export function filterUsageSnapshotByHost(
  snapshot: UsageDeckSnapshot,
  hostId: string | null,
  prefs: Pick<UsageDeckPrefs, "enabledProviders" | "hiddenAccountIds" | "hideEmails" | "accountNicknames">,
  nowMs: number = Date.now(),
): UsageDeckSnapshot {
  const isAllHosts = hostId === null || hostId === "" || hostId === "all";
  const baseForHost = isAllHosts
    ? deduplicateUsageProviders(snapshot.providers)
    : snapshot.providers.filter((item) => item.hostId === hostId);
  const filtered = filterVisibleProviders(baseForHost, prefs);
  const indexSource = isAllHosts ? baseForHost : snapshot.providers;
  const apiValue = buildApiValueSummary(filtered, prefs.enabledProviders);
  const pools = buildProviderPools(filtered, prefs, nowMs, providerIndexMap(indexSource));
  return {
    checkedAt: snapshot.checkedAt,
    ...(snapshot.nextRefreshAt === undefined ? {} : { nextRefreshAt: snapshot.nextRefreshAt }),
    providers: filtered,
    apiValue,
    pools,
    ...(snapshot.scanProgress === undefined ? {} : { scanProgress: snapshot.scanProgress }),
    ...(snapshot.discoveredProfiles === undefined ? {} : { discoveredProfiles: snapshot.discoveredProfiles }),
  };
}

export function tightestUsageSummary(
  snapshot: UsageDeckSnapshot | null,
  prefs: Pick<UsageDeckPrefs, "enabledProviders" | "hiddenAccountIds">,
): UsageTightestSummary | null {
  if (snapshot === null) return null;
  const visible = filterVisibleProviders(deduplicateUsageProviders(snapshot.providers), prefs);
  let best: { remainingPercent: number; windowKind: UsageWindowKind; hasReset: boolean; groupRank: number } | null = null;
  for (const provider of visible) {
    if (provider.status !== "ok" || provider.stale === true) continue;
    for (const win of provider.windows) {
      const rem = clampPercent(win.remainingPercent);
      const hasReset = win.resetsAt !== undefined;
      const groupRank = agyGroupPriority(win);
      if (
        best === null ||
        rem < best.remainingPercent ||
        (rem === best.remainingPercent && hasReset !== best.hasReset && hasReset) ||
        (rem === best.remainingPercent && hasReset === best.hasReset && groupRank < best.groupRank)
      ) {
        best = { remainingPercent: rem, windowKind: win.windowKind, hasReset, groupRank };
      }
    }
  }
  if (best === null) return null;
  const pct = Math.round(best.remainingPercent);
  const suffix = best.windowKind === "weekly" ? " wk" : best.windowKind === "5h" ? " 5h" : "";
  return {
    label: `${pct}%${suffix}`,
    band: usageBand(best.remainingPercent),
    remainingPercent: best.remainingPercent,
  };
}

/** The account-wide window of a kind: no bucket group first, then active/primary group, then shortest name ("Weekly" over "Weekly (Opus)"). */
export function primaryWindowOfKind(windows: readonly UsageWindow[], kind: UsageWindowKind): UsageWindow | undefined {
  let best: UsageWindow | undefined;
  for (const win of windows) {
    if (win.windowKind !== kind) continue;
    if (best === undefined) {
      best = win;
      continue;
    }
    const bestGrouped = (best.group ?? "").trim() !== "";
    const winGrouped = (win.group ?? "").trim() !== "";
    if (bestGrouped !== winGrouped) {
      if (!winGrouped) best = win;
      continue;
    }
    if (bestGrouped && winGrouped) {
      const bestHasReset = best.resetsAt !== undefined;
      const winHasReset = win.resetsAt !== undefined;
      if (bestHasReset !== winHasReset) {
        if (winHasReset) best = win;
        continue;
      }
      const bestRank = agyGroupPriority(best);
      const winRank = agyGroupPriority(win);
      if (bestRank !== winRank) {
        if (winRank < bestRank) best = win;
        continue;
      }
    }
    if (win.label.trim().length < best.label.trim().length) best = win;
  }
  return best;
}

/**
 * One pool per provider with 2 or more live accounts sharing a window kind (5h first, then weekly, then other):
 * only that kind is pooled (never a weekly read as a 5h), stale accounts and windows that reset since they
 * were read stay out, and the account to switch to next is the one with the most headroom that is not capping.
 */
export function buildProviderPools(
  providers: readonly UsageProviderSnapshot[],
  prefs: Pick<UsageDeckPrefs, "hideEmails" | "accountNicknames"> = { hideEmails: false, accountNicknames: {} },
  nowMs: number = Date.now(),
  indexMap?: ReadonlyMap<string, number>,
): readonly UsageProviderPool[] {
  const byKind = new Map<UsageProviderKind, { readonly item: UsageProviderSnapshot; readonly index: number }[]>();
  const order: UsageProviderKind[] = [];
  const counts = new Map<UsageProviderKind, number>();
  for (const item of providers) {
    const index = counts.get(item.provider) ?? 0;
    counts.set(item.provider, index + 1);
    let list = byKind.get(item.provider);
    if (list === undefined) {
      list = [];
      byKind.set(item.provider, list);
      order.push(item.provider);
    }
    list.push({ item, index });
  }

  const pools: UsageProviderPool[] = [];
  for (const kind of order) {
    const group = (byKind.get(kind) ?? []).filter(({ item }) => item.stale !== true && item.windows.length > 0);
    if (group.length < 2) continue;

    const countOf = (target: UsageWindowKind): number => group.filter(({ item }) => item.windows.some((w) => w.windowKind === target)).length;
    const targetKind: UsageWindowKind | null = countOf("5h") >= 2 ? "5h" : countOf("weekly") >= 2 ? "weekly" : countOf("other") >= 2 ? "other" : null;
    // Accounts that share no window kind make no pool: a five-hour reading never sits beside a weekly one.
    if (targetKind === null) continue;
    const windowLabel = targetKind === "5h" ? "five-hour" : targetKind === "weekly" ? "weekly" : "quota";

    const rawSegments: {
      readonly accountId: string;
      readonly label: string;
      readonly hostName: string;
      readonly remainingPercent: number;
      readonly resetsAt?: string;
      readonly risk: UsageRunwayRisk;
    }[] = [];
    for (const { item, index } of group) {
      const win = primaryWindowOfKind(item.windows, targetKind);
      if (win === undefined) continue;
      const runway = computeWindowRunway(win, nowMs);
      if (runway.status === "reset_passed") continue;
      const display = resolveAccountDisplay(item, indexMap?.get(item.id) ?? index, prefs);
      const shortLabel =
        display.subtitle !== undefined && !prefs.hideEmails && !prefs.accountNicknames[item.id]
          ? display.subtitle.includes("@")
            ? display.subtitle.split("@")[0]!
            : display.title
          : display.title;
      const rawHostName = (item.hostLabel ?? item.hostId ?? "").trim();
      const hostName = prefs.hideEmails && rawHostName !== "" ? maskSensitiveText(rawHostName) : rawHostName;
      rawSegments.push({
        accountId: item.id,
        label: shortLabel,
        hostName,
        remainingPercent: clampPercent(100 - runway.usedPercent),
        ...(win.resetsAt === undefined ? {} : { resetsAt: win.resetsAt }),
        risk: runway.risk,
      });
    }

    if (rawSegments.length < 2) continue;
    const labelCounts = new Map<string, number>();
    for (const seg of rawSegments) {
      labelCounts.set(seg.label, (labelCounts.get(seg.label) ?? 0) + 1);
    }
    const candidateLabels = rawSegments.map((seg) => {
      const collides = (labelCounts.get(seg.label) ?? 0) >= 2;
      const suffix = seg.hostName !== "" ? ` (${seg.hostName})` : "";
      return collides && suffix !== "" && !seg.label.endsWith(suffix) ? `${seg.label}${suffix}` : seg.label;
    });
    const candidateCounts = new Map<string, number>();
    for (const label of candidateLabels) {
      candidateCounts.set(label, (candidateCounts.get(label) ?? 0) + 1);
    }
    const seenOrdinal = new Map<string, number>();
    const segments: UsagePoolSegment[] = rawSegments.map((seg, idx) => {
      const base = candidateLabels[idx]!;
      let resolvedLabel = base;
      if ((candidateCounts.get(base) ?? 0) >= 2) {
        const ordinal = (seenOrdinal.get(base) ?? 0) + 1;
        seenOrdinal.set(base, ordinal);
        resolvedLabel = `${base} #${ordinal}`;
      }
      return {
        accountId: seg.accountId,
        label: resolvedLabel,
        remainingPercent: seg.remainingPercent,
        ...(seg.resetsAt === undefined ? {} : { resetsAt: seg.resetsAt }),
        risk: seg.risk,
      };
    });
    const total = segments.reduce((acc, s) => acc + s.remainingPercent, 0);
    let next: UsagePoolSegment | undefined;
    for (const seg of segments) {
      if (seg.risk === "cap" || seg.remainingPercent <= 0) continue;
      if (next === undefined || seg.remainingPercent > next.remainingPercent) next = seg;
    }
    pools.push({
      provider: kind,
      label: `${providerDisplayName(kind)} Pool`,
      windowKind: targetKind,
      windowLabel,
      accountCount: segments.length,
      totalRemainingPercent: Math.round(total),
      maxPercent: segments.length * 100,
      averageRemainingPercent: Math.round(total / segments.length),
      ...(next === undefined ? {} : { nextAccountLabel: next.label, nextAccountRemainingPercent: next.remainingPercent }),
      segments,
    });
  }

  return pools;
}

function emptyProviderCostMap(): Record<UsageProviderKind, number> {
  return { agy: 0, codex: 0, claude: 0, grok: 0, cursor: 0, custom: 0 };
}

export function buildApiValueSummary(
  providers: readonly UsageProviderSnapshot[],
  enabledProviders?: Readonly<Record<UsageProviderKind, boolean>>,
): UsageApiValueSummary {
  const totals = new Map<UsageProviderKind, { todayUsd: number; yesterdayUsd: number; thirtyDaysUsd: number; tokens30d: number }>();
  const dailyMap = new Map<string, { totalUsd: number; totalTokens: number; byProvider: Record<UsageProviderKind, number> }>();
  let totalCacheSavings = 0;
  let activeAccountCount = 0;
  let undatedToday = 0;
  let undatedYesterday = 0;

  for (const item of providers) {
    if (enabledProviders !== undefined && enabledProviders[item.provider] === false) continue;
    const hasSpend =
      item.todayUsd !== undefined ||
      item.yesterdayUsd !== undefined ||
      item.thirtyDaysUsd !== undefined ||
      item.tokens30d !== undefined;
    if (hasSpend || item.windows.length > 0) {
      activeAccountCount += 1;
    }
    if (item.cacheSavingsUsd !== undefined && Number.isFinite(item.cacheSavingsUsd) && item.cacheSavingsUsd > 0) {
      totalCacheSavings += item.cacheSavingsUsd;
    }
    if (item.dailyTrend !== undefined) {
      for (const pt of item.dailyTrend) {
        if (!pt.date) continue;
        let agg = dailyMap.get(pt.date);
        if (agg === undefined) {
          agg = { totalUsd: 0, totalTokens: 0, byProvider: emptyProviderCostMap() };
          dailyMap.set(pt.date, agg);
        }
        const cost = Number.isFinite(pt.costUsd) && pt.costUsd > 0 ? pt.costUsd : 0;
        const tok = Number.isFinite(pt.tokens) && pt.tokens > 0 ? pt.tokens : 0;
        agg.totalUsd += cost;
        agg.totalTokens += tok;
        agg.byProvider[item.provider] += cost;
      }
    }
    if (item.undatedTodayUsd !== undefined || item.undatedYesterdayUsd !== undefined) {
      undatedToday += Math.max(0, item.undatedTodayUsd ?? 0);
      undatedYesterday += Math.max(0, item.undatedYesterdayUsd ?? 0);
    } else if (!hasDatedDailyTrend(item.dailyTrend)) {
      undatedToday += Math.max(0, item.todayUsd ?? 0);
      undatedYesterday += Math.max(0, item.yesterdayUsd ?? 0);
    }
    if (!hasSpend) continue;
    const prev = totals.get(item.provider) ?? { todayUsd: 0, yesterdayUsd: 0, thirtyDaysUsd: 0, tokens30d: 0 };
    prev.todayUsd += item.todayUsd ?? 0;
    prev.yesterdayUsd += item.yesterdayUsd ?? 0;
    prev.thirtyDaysUsd += item.thirtyDaysUsd ?? 0;
    prev.tokens30d += item.tokens30d ?? 0;
    totals.set(item.provider, prev);
  }

  const byProvider: UsageApiValueProvider[] = [...totals.entries()]
    .map(([provider, sum]) => ({
      provider,
      label: providerDisplayName(provider),
      color: providerAccentColor(provider),
      todayUsd: roundUsd(sum.todayUsd),
      yesterdayUsd: roundUsd(sum.yesterdayUsd),
      thirtyDaysUsd: roundUsd(sum.thirtyDaysUsd),
      tokens30d: Math.round(sum.tokens30d),
    }))
    .sort((a, b) => b.thirtyDaysUsd - a.thirtyDaysUsd || b.todayUsd - a.todayUsd || a.label.localeCompare(b.label));

  const total30dUsd = roundUsd(byProvider.reduce((acc, row) => acc + row.thirtyDaysUsd, 0));
  const todayUsd = roundUsd(byProvider.reduce((acc, row) => acc + row.todayUsd, 0));
  const yesterdayUsd = roundUsd(byProvider.reduce((acc, row) => acc + row.yesterdayUsd, 0));
  const totalTokens30d = Math.round(byProvider.reduce((acc, row) => acc + row.tokens30d, 0));
  const cacheSavingsUsd = roundUsd(totalCacheSavings);

  const dailyTrend: UsageDailyCostPoint[] = [...dailyMap.entries()]
    .sort(([a], [b]) => (a < b ? -1 : a > b ? 1 : 0))
    .slice(-30)
    .map(([date, agg]) => ({
      date,
      totalUsd: roundUsd(agg.totalUsd),
      totalTokens: Math.round(agg.totalTokens),
      byProvider: {
        agy: roundUsd(agg.byProvider.agy),
        codex: roundUsd(agg.byProvider.codex),
        claude: roundUsd(agg.byProvider.claude),
        grok: roundUsd(agg.byProvider.grok),
        cursor: roundUsd(agg.byProvider.cursor),
        custom: roundUsd(agg.byProvider.custom),
      },
    }));

  return {
    total30dUsd,
    todayUsd,
    yesterdayUsd,
    totalTokens30d,
    ...(cacheSavingsUsd > 0 ? { cacheSavingsUsd } : {}),
    activeAccountCount,
    byProvider,
    dailyTrend,
    undatedTodayUsd: roundUsd(undatedToday),
    undatedYesterdayUsd: roundUsd(undatedYesterday),
  };
}

function roundUsd(value: number): number {
  return Math.round(value * 100) / 100;
}

// --- Internal parsing utilities ---

function asRecord(value: unknown): Record<string, unknown> | null {
  return typeof value === "object" && value !== null && !Array.isArray(value) ? (value as Record<string, unknown>) : null;
}

function asFiniteNumber(value: unknown): number | null {
  if (typeof value === "number" && Number.isFinite(value)) return value;
  if (typeof value === "string" && value.trim() !== "") {
    const parsed = Number(value.trim());
    if (Number.isFinite(parsed)) return parsed;
  }
  return null;
}

function asNonEmptyString(value: unknown): string | undefined {
  if (typeof value !== "string") return undefined;
  const trimmed = value.trim();
  return trimmed === "" ? undefined : trimmed;
}

function slugPart(text: string): string {
  return (
    text
      .toLowerCase()
      .replace(/[^a-z0-9]+/g, "-")
      .replace(/^-+|-+$/g, "") || "window"
  );
}

function hasControlChar(text: string): boolean {
  for (let i = 0; i < text.length; i += 1) {
    const code = text.charCodeAt(i);
    if (code < 0x20 || code === 0x7f) return true;
  }
  return false;
}

function stripAnsi(text: string): string {
  let out = "";
  let i = 0;
  while (i < text.length) {
    if (text.charCodeAt(i) === 0x1b && i + 1 < text.length && text.charCodeAt(i + 1) === 0x5b) {
      let j = i + 2;
      while (j < text.length) {
        const ch = text.charCodeAt(j);
        const isParam = (ch >= 0x30 && ch <= 0x39) || ch === 0x3b || ch === 0x3f;
        if (!isParam) break;
        j += 1;
      }
      if (j < text.length) {
        const end = text.charCodeAt(j);
        const isFinal = (end >= 0x41 && end <= 0x5a) || (end >= 0x61 && end <= 0x7a);
        if (isFinal) {
          i = j + 1;
          continue;
        }
      }
    }
    out += text[i]!;
    i += 1;
  }
  return out;
}

function normalizeFractionToPercent(fraction: number): number {
  if (fraction <= 0) return 0;
  if (fraction <= 1) return clampPercent(fraction * 100);
  if (fraction <= 1.01) return 100;
  return clampPercent(fraction);
}

function extractPercentages(
  record: Record<string, unknown>,
  utilizationIsPercent?: boolean,
): { remainingPercent: number; usedPercent: number } | null {
  const remFraction = asFiniteNumber(record.remaining_fraction ?? record.remainingFraction);
  if (remFraction !== null) {
    const remainingPercent = normalizeFractionToPercent(remFraction);
    return { remainingPercent, usedPercent: clampPercent(100 - remainingPercent) };
  }
  const usedFraction = asFiniteNumber(record.used_fraction ?? record.usedFraction);
  if (usedFraction !== null) {
    const usedPercent = normalizeFractionToPercent(usedFraction);
    return { remainingPercent: clampPercent(100 - usedPercent), usedPercent };
  }
  const remPct = asFiniteNumber(record.remainingPercent ?? record.remaining_percent ?? record.percentLeft ?? record.percent_left ?? record.remaining);
  const directUsedPct = asFiniteNumber(record.usedPercent ?? record.used_percent ?? record.percentUsed ?? record.percent_used ?? record.used ?? record.percent);
  const rawUtil = asFiniteNumber(record.utilization);
  const normalizedUtil =
    rawUtil === null
      ? null
      : utilizationIsPercent === true
        ? rawUtil
        : utilizationIsPercent === false
          ? rawUtil >= 0 && rawUtil <= 1
            ? rawUtil * 100
            : rawUtil
          : rawUtil > 0 && rawUtil <= 1
            ? rawUtil * 100
            : rawUtil;
  const usedPct = directUsedPct ?? normalizedUtil;
  if (remPct !== null && usedPct !== null) {
    return { remainingPercent: clampPercent(remPct), usedPercent: clampPercent(usedPct) };
  }
  if (remPct !== null) {
    const remainingPercent = clampPercent(remPct);
    return { remainingPercent, usedPercent: clampPercent(100 - remainingPercent) };
  }
  if (usedPct !== null) {
    const usedPercent = clampPercent(usedPct);
    return { remainingPercent: clampPercent(100 - usedPercent), usedPercent };
  }
  return null;
}

function buildWindow(params: {
  readonly id: string;
  readonly label: string;
  readonly group?: string;
  readonly windowKind: UsageWindowKind;
  readonly remainingPercent: number;
  readonly usedPercent: number;
  readonly resetsAt?: string;
  readonly windowMinutes?: number;
  readonly elapsedFraction?: number;
  readonly paceStatus?: UsageWindowPaceStatus;
  readonly paceLabel?: string;
}): UsageWindow {
  return {
    id: params.id,
    label: params.label,
    ...(params.group === undefined ? {} : { group: params.group }),
    windowKind: params.windowKind,
    remainingPercent: params.remainingPercent,
    usedPercent: params.usedPercent,
    ...(params.resetsAt === undefined ? {} : { resetsAt: params.resetsAt }),
    ...(params.windowMinutes === undefined ? {} : { windowMinutes: params.windowMinutes }),
    ...(params.elapsedFraction === undefined ? {} : { elapsedFraction: params.elapsedFraction }),
    ...(params.paceStatus === undefined ? {} : { paceStatus: params.paceStatus }),
    ...(params.paceLabel === undefined ? {} : { paceLabel: params.paceLabel }),
  };
}

export interface UsageProviderContext {
  readonly hostId?: string;
  readonly hostLabel?: string;
  readonly checkedAt: string;
  readonly cliVersion?: string;
}

function makeProviderSnapshot(params: {
  readonly localSpendKey?: string;
  readonly remoteSpendData?: RemoteSpendData;
  readonly id: string;
  readonly provider: UsageProviderKind;
  readonly label: string;
  readonly hostId?: string;
  readonly hostLabel?: string;
  /** Unique machine labels where this deduplicated account was seen (e.g. ["Mini", "This Mac"]). */
  readonly seenOnHosts?: readonly string[];
  /** Unique host IDs where this deduplicated account was seen (e.g. ["mini", "this-mac"]). */
  readonly seenOnHostIds?: readonly string[];
  /** Underlying per-host provider snapshot IDs merged into this canonical account entry. */
  readonly mergedAccountIds?: readonly string[];
  readonly account?: string;
  /** Canonical account email when reported by the provider. */
  readonly accountEmail?: string;
  /** Stable provider account or organization identifier when reported. */
  readonly accountId?: string;
  /** Stable non-host profile fingerprint when reported. */
  readonly profileFingerprint?: string;
  readonly profileKey?: string;
  readonly checkedAt: string;
  readonly dataUpdatedAt?: string;
  readonly stale?: boolean;
  readonly status: UsageProviderStatus;
  readonly message?: string;
  readonly cliVersion?: string;
  readonly windows: readonly UsageWindow[];
  readonly todayUsd?: number;
  readonly yesterdayUsd?: number;
  readonly thirtyDaysUsd?: number;
  readonly tokens30d?: number;
  readonly cacheSavingsUsd?: number;
  readonly dailyTrend?: readonly UsageProviderDailyPoint[];
  readonly planLabel?: string;
  readonly extraUsageLabel?: string;
  readonly resetCreditsCount?: number;
  readonly detailRows?: readonly UsageDetailRow[];
  readonly sourceKind?: UsageProviderSourceKind;
}): UsageProviderSnapshot {
  return {
    id: params.id,
    provider: params.provider,
    label: params.label,
    ...(params.hostId === undefined ? {} : { hostId: params.hostId }),
    ...(params.hostLabel === undefined ? {} : { hostLabel: params.hostLabel }),
    ...(params.seenOnHosts === undefined || params.seenOnHosts.length === 0 ? {} : { seenOnHosts: params.seenOnHosts }),
    ...(params.seenOnHostIds === undefined || params.seenOnHostIds.length === 0 ? {} : { seenOnHostIds: params.seenOnHostIds }),
    ...(params.mergedAccountIds === undefined || params.mergedAccountIds.length === 0 ? {} : { mergedAccountIds: params.mergedAccountIds }),
    ...(params.account === undefined ? {} : { account: params.account }),
    ...(params.accountEmail === undefined ? {} : { accountEmail: params.accountEmail }),
    ...(params.accountId === undefined ? {} : { accountId: params.accountId }),
    ...(params.profileFingerprint === undefined ? {} : { profileFingerprint: params.profileFingerprint }),
    ...(params.profileKey === undefined ? {} : { profileKey: params.profileKey }),
    checkedAt: params.checkedAt,
    ...(params.dataUpdatedAt === undefined ? {} : { dataUpdatedAt: params.dataUpdatedAt }),
    ...(params.stale === undefined ? {} : { stale: params.stale }),
    status: params.status,
    ...(params.message === undefined ? {} : { message: params.message }),
    ...(params.cliVersion === undefined ? {} : { cliVersion: params.cliVersion }),
    windows: params.windows,
    ...(params.todayUsd === undefined ? {} : { todayUsd: params.todayUsd }),
    ...(params.yesterdayUsd === undefined ? {} : { yesterdayUsd: params.yesterdayUsd }),
    ...(params.thirtyDaysUsd === undefined ? {} : { thirtyDaysUsd: params.thirtyDaysUsd }),
    ...(params.tokens30d === undefined ? {} : { tokens30d: params.tokens30d }),
    ...(params.cacheSavingsUsd === undefined ? {} : { cacheSavingsUsd: params.cacheSavingsUsd }),
    ...(params.localSpendKey === undefined ? {} : { localSpendKey: params.localSpendKey }),
    ...(params.remoteSpendData ? { remoteSpendData: params.remoteSpendData } : {}),
    ...(params.dailyTrend === undefined ? {} : { dailyTrend: params.dailyTrend }),
    ...(params.planLabel === undefined ? {} : { planLabel: params.planLabel }),
    ...(params.extraUsageLabel === undefined ? {} : { extraUsageLabel: params.extraUsageLabel }),
    ...(params.resetCreditsCount === undefined ? {} : { resetCreditsCount: params.resetCreditsCount }),
    ...(params.detailRows === undefined || params.detailRows.length === 0 ? {} : { detailRows: params.detailRows }),
    ...(params.sourceKind === undefined ? {} : { sourceKind: params.sourceKind }),
  };
}

// --- Parser 1: agy usage --json + plain-text fallback ---

function extractJsonObjectCandidates(raw: string): string[] {
  const cleaned = stripAnsi(raw).trim();
  if (cleaned === "") return [];
  const candidates: string[] = [];
  let i = 0;
  let attempts = 0;
  while (i < cleaned.length && attempts < 256) {
    const start = cleaned.indexOf("{", i);
    if (start < 0) break;
    attempts += 1;
    let depth = 0;
    let inString = false;
    let escaped = false;
    let end = -1;
    for (let j = start; j < cleaned.length; j += 1) {
      const ch = cleaned[j]!;
      if (inString) {
        if (escaped) {
          escaped = false;
        } else if (ch === "\\") {
          escaped = true;
        } else if (ch === '"') {
          inString = false;
        }
      } else if (ch === '"') {
        inString = true;
      } else if (ch === "{") {
        depth += 1;
      } else if (ch === "}") {
        depth -= 1;
        if (depth === 0) {
          end = j;
          break;
        }
      }
    }
    if (end > start) {
      const slice = cleaned.slice(start, end + 1);
      candidates.push(slice);
      let valid = false;
      try {
        JSON.parse(slice);
        valid = true;
      } catch {
        valid = false;
      }
      i = valid ? end + 1 : start + 1;
    } else {
      i = start + 1;
    }
  }
  return candidates;
}

function defaultWindowMinutesForKind(kind: UsageWindowKind): number | undefined {
  if (kind === "5h") return 300;
  if (kind === "weekly") return 10_080;
  return undefined;
}

function agyCanonicalBucketId(
  groupName: string | undefined,
  windowKind: UsageWindowKind,
  label: string,
  seenIds: Set<string>,
): string {
  const groupClean = groupName !== undefined ? cleanWindowGroupName(groupName).toLowerCase() : "";
  const kindSlug = windowKind === "5h" ? "5h" : windowKind === "weekly" ? "weekly" : slugPart(label);
  let base: string;
  if (groupClean.includes("gemini")) {
    base = `gemini-${kindSlug}`;
  } else if (groupClean.includes("claude") || groupClean.includes("gpt") || groupClean.includes("3p") || groupClean.includes("third")) {
    base = `3p-${kindSlug}`;
  } else if (groupName !== undefined && groupName.trim() !== "") {
    base = `${slugPart(groupName)}-${kindSlug}`;
  } else {
    base = `agy-${kindSlug}`;
  }
  if (!seenIds.has(base)) {
    seenIds.add(base);
    return base;
  }
  let suffix = 2;
  while (seenIds.has(`${base}-${suffix}`)) suffix += 1;
  const unique = `${base}-${suffix}`;
  seenIds.add(unique);
  return unique;
}

function parseAgyUsageJsonRecord(root: Record<string, unknown>, ctx: UsageProviderContext): UsageProviderSnapshot | null {
  const statusText = asNonEmptyString(root.status);
  const command = asRecord(root.command);
  const data = asRecord(command?.data) ?? asRecord(root.data) ?? root;
  const groupsRaw = data.groups;

  if (statusText !== undefined && statusText.toUpperCase() !== "SUCCESS" && !Array.isArray(groupsRaw)) {
    const errMsg = asNonEmptyString(root.message) ?? asNonEmptyString(root.error) ?? `agy returned status ${statusText}`;
    const isAuth = /sign in|login|authenticate|unauthenticated/i.test(errMsg);
    return makeProviderSnapshot({
      id: `${ctx.hostId ?? "local"}:agy`,
      provider: "agy",
      label: "Antigravity (agy)",
      hostId: ctx.hostId,
      hostLabel: ctx.hostLabel,
      checkedAt: ctx.checkedAt,
      status: isAuth ? "unavailable" : "error",
      message: errMsg,
      cliVersion: ctx.cliVersion,
      windows: [],
    });
  }

  if (!Array.isArray(groupsRaw)) {
    const responseText = asNonEmptyString(root.response);
    if (responseText !== undefined && (statusText === undefined || statusText.toUpperCase() === "SUCCESS")) {
      const fromResponse = parseAgyUsageText(responseText, ctx);
      if (fromResponse.windows.length > 0) return fromResponse;
    }
    return null;
  }

  const windows: UsageWindow[] = [];
  const seenIds = new Set<string>();
  for (const groupItem of groupsRaw) {
    const groupObj = asRecord(groupItem);
    if (groupObj === null) continue;
    const groupName = asNonEmptyString(groupObj.name) ?? asNonEmptyString(groupObj.label);
    const bucketsRaw = Array.isArray(groupObj.buckets)
      ? groupObj.buckets
      : Array.isArray(groupObj.windows)
        ? groupObj.windows
        : [];
    for (const bucketItem of bucketsRaw) {
      const bucket = asRecord(bucketItem);
      if (bucket === null) continue;
      const pct = extractPercentages(bucket);
      if (pct === null) continue;
      const rawLabel =
        (asNonEmptyString(bucket.name) ?? asNonEmptyString(bucket.label) ?? asNonEmptyString(bucket.window) ?? "Limit")
          .replace(/\s+(remaining|used)$/i, "")
          .trim() || "Limit";
      const windowKind = normalizeWindowKind(bucket.window ?? bucket.windowKind ?? bucket.window_kind, rawLabel);
      const explicitMinutes = asFiniteNumber(bucket.window_minutes ?? bucket.windowMinutes);
      const windowMinutes =
        explicitMinutes !== null && explicitMinutes > 0 ? explicitMinutes : defaultWindowMinutesForKind(windowKind);
      const explicitId = asNonEmptyString(bucket.id);
      let id: string;
      if (explicitId !== undefined && !seenIds.has(explicitId)) {
        seenIds.add(explicitId);
        id = explicitId;
      } else {
        id = agyCanonicalBucketId(groupName, windowKind, rawLabel, seenIds);
      }
      const resetsAt = normalizeResetTime(bucket.reset_time ?? bucket.resetTime ?? bucket.resets_at ?? bucket.resetsAt);
      windows.push(
        buildWindow({
          id,
          label: rawLabel,
          group: groupName,
          windowKind,
          remainingPercent: pct.remainingPercent,
          usedPercent: pct.usedPercent,
          resetsAt,
          windowMinutes,
        }),
      );
    }
  }

  if (windows.length === 0) {
    const responseText = asNonEmptyString(root.response);
    if (responseText !== undefined && (statusText === undefined || statusText.toUpperCase() === "SUCCESS")) {
      const fromResponse = parseAgyUsageText(responseText, ctx);
      if (fromResponse.windows.length > 0) return fromResponse;
    }
  }

  const orderedWindows = sortUsageWindows(windows);
  const accountEmail = extractNormalizedEmail(asNonEmptyString(data.email ?? data.account));
  const accountId = asNonEmptyString(data.account_id ?? data.accountId ?? data.user_id ?? data.userId);
  const account = asNonEmptyString(data.account) ?? accountEmail ?? asNonEmptyString(data.plan);
  return makeProviderSnapshot({
    id: `${ctx.hostId ?? "local"}:agy`,
    provider: "agy",
    label: "Antigravity (agy)",
    hostId: ctx.hostId,
    hostLabel: ctx.hostLabel,
    account,
    accountEmail,
    accountId,
    checkedAt: ctx.checkedAt,
    status: "ok",
    cliVersion: ctx.cliVersion,
    windows: orderedWindows,
  });
}

export function parseAgyUsageJson(raw: string, ctx: UsageProviderContext): UsageProviderSnapshot | null {
  const candidates = extractJsonObjectCandidates(raw);
  let fallbackEmptyOk: UsageProviderSnapshot | null = null;
  let fallbackError: UsageProviderSnapshot | null = null;
  for (const candidate of candidates) {
    let parsed: unknown;
    try {
      parsed = JSON.parse(candidate);
    } catch {
      continue;
    }
    const root = asRecord(parsed);
    if (root === null) continue;
    const snap = parseAgyUsageJsonRecord(root, ctx);
    if (snap === null) continue;
    if (snap.status === "ok" && snap.windows.length > 0) return snap;
    if (snap.status === "ok" && fallbackEmptyOk === null) fallbackEmptyOk = snap;
    else if (snap.status !== "ok" && fallbackError === null) fallbackError = snap;
  }
  return fallbackEmptyOk ?? fallbackError;
}

export function parseAgyUsageText(raw: string, ctx: UsageProviderContext): UsageProviderSnapshot {
  const cleaned = stripAnsi(raw);
  const lines = cleaned.split(/\r?\n/);
  const windows: UsageWindow[] = [];
  const seenIds = new Set<string>();

  const pushTextWindow = (groupName: string | undefined, rawBucket: string, pctNum: number, rawReset: string | undefined): void => {
    if (!Number.isFinite(pctNum)) return;
    const isUsed = /\bused\b/i.test(rawBucket) && !/\bremaining\b/i.test(rawBucket);
    const remainingPercent = isUsed ? clampPercent(100 - pctNum) : clampPercent(pctNum);
    const usedPercent = isUsed ? clampPercent(pctNum) : clampPercent(100 - remainingPercent);
    const label = rawBucket.replace(/\s+(remaining|used)$/i, "").trim() || rawBucket;
    const windowKind = normalizeWindowKind(undefined, label);
    const windowMinutes = defaultWindowMinutesForKind(windowKind);
    const resetsAt = normalizeResetTime(rawReset);
    const id = agyCanonicalBucketId(groupName, windowKind, label, seenIds);
    windows.push(
      buildWindow({
        id,
        label,
        ...(groupName === undefined ? {} : { group: groupName }),
        windowKind,
        remainingPercent,
        usedPercent,
        resetsAt,
        windowMinutes,
      }),
    );
  };

  for (const rawLine of lines) {
    if (rawLine.trim() === "") continue;

    if (rawLine.includes("\t")) {
      const cols = rawLine.split("\t").map((col) => col.trim());
      if (cols.length >= 3) {
        const pctMatch = cols[2]!.match(/^(\d+(?:\.\d+)?)%$/);
        if (cols[0]! !== "" && cols[1]! !== "" && pctMatch !== null) {
          pushTextWindow(cols[0]!, cols[1]!, Number(pctMatch[1]!), cols[3]);
          continue;
        }
      }
      if (cols.length >= 2) {
        const pctMatch = cols[1]!.match(/^(\d+(?:\.\d+)?)%$/);
        if (cols[0]! !== "" && !/^model\b/i.test(cols[0]!) && pctMatch !== null) {
          pushTextWindow(undefined, cols[0]!, Number(pctMatch[1]!), cols[2]);
          continue;
        }
      }
    }

    const line = rawLine.trim();
    const twoCol = line.match(/^(.+?)\s{2,}(.+?)\s+(\d+(?:\.\d+)?)%(?:\s+(.+))?$/);
    if (twoCol !== null) {
      pushTextWindow(twoCol[1]!.trim(), twoCol[2]!.trim(), Number(twoCol[3]!), twoCol[4]?.trim());
      continue;
    }
    const singleCol = line.match(/^([A-Za-z][A-Za-z0-9 ()/_-]+?)\s+(\d+(?:\.\d+)?)%(?:\s+(.+))?$/);
    if (singleCol !== null && !/^model\b/i.test(singleCol[1]!)) {
      pushTextWindow(undefined, singleCol[1]!.trim(), Number(singleCol[2]!), singleCol[3]?.trim());
    }
  }

  if (windows.length > 0) {
    return makeProviderSnapshot({
      id: `${ctx.hostId ?? "local"}:agy`,
      provider: "agy",
      label: "Antigravity (agy)",
      hostId: ctx.hostId,
      hostLabel: ctx.hostLabel,
      checkedAt: ctx.checkedAt,
      status: "ok",
      cliVersion: ctx.cliVersion,
      windows: sortUsageWindows(windows),
    });
  }

  const trimmed = cleaned.trim();
  const isMissing = /command not found|not installed|no such file/i.test(trimmed);
  const isAuth = /sign in|not signed in|please authenticate|login required|keychain/i.test(trimmed);
  const firstLine = trimmed.split(/\r?\n/).find((l) => l.trim() !== "")?.trim();
  const message = isMissing
    ? "agy is not installed on this host"
    : isAuth
      ? "Sign in to agy on this host to view quota"
      : firstLine !== undefined
        ? firstLine.slice(0, 180)
        : "No usage data returned by agy";

  return makeProviderSnapshot({
    id: `${ctx.hostId ?? "local"}:agy`,
    provider: "agy",
    label: "Antigravity (agy)",
    hostId: ctx.hostId,
    hostLabel: ctx.hostLabel,
    checkedAt: ctx.checkedAt,
    status: isMissing || isAuth ? "unavailable" : "error",
    message,
    cliVersion: ctx.cliVersion,
    windows: [],
  });
}

export function parseAgyUsageOutput(raw: string, ctx: UsageProviderContext): UsageProviderSnapshot {
  const fromJson = parseAgyUsageJson(raw, ctx);
  if (fromJson !== null) return fromJson;
  return parseAgyUsageText(raw, ctx);
}

// --- Parser 2: Codex local transcript rate_limits snapshot ---

function codexWindowKindFromMinutes(minutes: number | null, fallback: UsageWindowKind): UsageWindowKind {
  if (minutes === null) return fallback;
  if (minutes >= 240 && minutes <= 360) return "5h";
  if (minutes >= 9_000 && minutes <= 11_520) return "weekly";
  return fallback;
}

function codexDefaultLabel(kind: UsageWindowKind, key: string): string {
  if (kind === "5h") return "Five Hour Limit";
  if (kind === "weekly") return "Weekly Limit";
  return key === "primary" ? "Primary Limit" : key === "secondary" ? "Secondary Limit" : key;
}

function parseCodexBucket(
  bucketRaw: unknown,
  key: "primary" | "secondary",
  eventTimestampMs: number | null,
): UsageWindow | null {
  const bucket = asRecord(bucketRaw);
  if (bucket === null) return null;
  const pct = extractPercentages(bucket);
  if (pct === null) return null;
  const windowMinutes = asFiniteNumber(bucket.window_minutes ?? bucket.windowMinutes);
  const fallbackKind: UsageWindowKind = key === "primary" ? "5h" : "weekly";
  const windowKind = codexWindowKindFromMinutes(windowMinutes, fallbackKind);
  const label = asNonEmptyString(bucket.label) ?? asNonEmptyString(bucket.name) ?? codexDefaultLabel(windowKind, key);

  let resetsAt = normalizeResetTime(bucket.resets_at ?? bucket.resetsAt ?? bucket.reset_time ?? bucket.resetTime);
  if (resetsAt === undefined) {
    const resetsInSec = asFiniteNumber(bucket.resets_in_seconds ?? bucket.resetsInSeconds);
    if (resetsInSec !== null && resetsInSec > 0 && eventTimestampMs !== null) {
      resetsAt = new Date(eventTimestampMs + resetsInSec * 1_000).toISOString();
    }
  }

  return buildWindow({
    id: `codex-${key}`,
    label,
    windowKind,
    remainingPercent: pct.remainingPercent,
    usedPercent: pct.usedPercent,
    resetsAt,
  });
}

const CODEX_PLAN_LABELS: Readonly<Record<string, string>> = {
  prolite: "Pro Lite",
  pro_lite: "Pro Lite",
  "pro-lite": "Pro Lite",
  pro: "Pro",
  plus: "Plus",
  team: "Team",
  enterprise: "Enterprise",
  free: "Free",
  go: "Go",
};

function formatCodexPlanLabel(raw: string): string {
  const key = raw.trim().toLowerCase();
  if (key === "") return "";
  return CODEX_PLAN_LABELS[key] ?? formatPlanLabel(raw);
}

const SHORT_UTC_MONTHS = ["Jan", "Feb", "Mar", "Apr", "May", "Jun", "Jul", "Aug", "Sep", "Oct", "Nov", "Dec"] as const;

function formatShortUtcMonthDay(iso: string): string | undefined {
  const ms = Date.parse(iso);
  if (!Number.isFinite(ms) || ms <= 0) return undefined;
  const d = new Date(ms);
  const mon = SHORT_UTC_MONTHS[d.getUTCMonth()];
  if (mon === undefined) return undefined;
  return `${mon} ${d.getUTCDate()}`;
}

function formatCodexCreditsBalance(balance: number): string {
  const usd = balance * CODEX_CREDIT_USD_RATE;
  const balText =
    Math.abs(balance - Math.round(balance)) < 1e-6
      ? Math.round(balance).toLocaleString("en-US")
      : balance.toLocaleString("en-US", { maximumFractionDigits: 2 });
  return `${balText} (~${formatUsd(usd)})`;
}

function parseCodexLiveBucket(
  bucketRaw: unknown,
  key: "primary" | "secondary",
  isFreeOrGo: boolean,
): UsageWindow | null {
  const bucket = asRecord(bucketRaw);
  if (bucket === null) return null;
  const pct = extractPercentages(bucket, true);
  if (pct === null) return null;
  const windowMinutes = asFiniteNumber(
    bucket.windowDurationMins ?? bucket.window_duration_mins ?? bucket.windowMinutes ?? bucket.window_minutes,
  );
  let windowKind: UsageWindowKind;
  let defaultLabel: string;
  if (windowMinutes !== null) {
    if (windowMinutes >= 240 && windowMinutes <= 360) {
      windowKind = "5h";
      defaultLabel = "Five Hour Limit";
    } else if (windowMinutes >= 9_000 && windowMinutes <= 11_520) {
      windowKind = "weekly";
      defaultLabel = "Weekly Limit";
    } else if (windowMinutes >= 40_000) {
      windowKind = "other";
      defaultLabel = "Monthly Limit";
    } else if (key === "primary" && isFreeOrGo) {
      windowKind = "other";
      defaultLabel = "Monthly Limit";
    } else {
      windowKind = key === "primary" ? "5h" : "weekly";
      defaultLabel = codexDefaultLabel(windowKind, key);
    }
  } else if (key === "primary" && isFreeOrGo) {
    windowKind = "other";
    defaultLabel = "Monthly Limit";
  } else {
    windowKind = key === "primary" ? "5h" : "weekly";
    defaultLabel = codexDefaultLabel(windowKind, key);
  }
  const label = asNonEmptyString(bucket.label) ?? asNonEmptyString(bucket.name) ?? defaultLabel;
  const resetsAt = normalizeResetTime(bucket.resetsAt ?? bucket.resets_at ?? bucket.resetTime ?? bucket.reset_time);

  return buildWindow({
    id: `codex-${key}`,
    label,
    windowKind,
    remainingPercent: pct.remainingPercent,
    usedPercent: pct.usedPercent,
    resetsAt,
    ...(windowMinutes === null ? {} : { windowMinutes }),
  });
}

/**
 * Parses live `codex app-server` JSON-RPC `account/rateLimits/read` (`id: 2`) output.
 * Extracts primary/secondary windows, optional `individualLimit` ("Monthly credit limit"),
 * plan type, Credits balance with USD estimate, and `rateLimitResetCredits` with earliest expiry.
 * Returns null if the response is an error or contains no usable windows or detail rows.
 */
export function parseCodexAppServerRateLimits(
  raw: string,
  ctx: UsageProviderContext & { readonly id?: string; readonly label?: string; readonly account?: string; readonly profileKey?: string },
): UsageProviderSnapshot | null {
  const cleaned = stripAnsi(raw).trim();
  if (cleaned === "") return null;

  let resultObj: Record<string, unknown> | null = null;
  const lines = cleaned.split(/\r?\n/);
  for (let i = lines.length - 1; i >= 0; i -= 1) {
    const line = lines[i]!.trim();
    if (!line.startsWith("{")) continue;
    let parsed: unknown;
    try {
      parsed = JSON.parse(line);
    } catch {
      continue;
    }
    const obj = asRecord(stripCredentialKeys(parsed));
    if (obj === null) continue;
    if (obj.id === 2) {
      if (obj.error !== undefined && obj.result === undefined) return null;
      const res = asRecord(obj.result);
      if (res !== null) {
        resultObj = res;
        break;
      }
      return null;
    }
    if (resultObj === null) {
      const res = asRecord(obj.result);
      if (res !== null && (res.rateLimits !== undefined || res.rateLimitsByLimitId !== undefined || res.rateLimitResetCredits !== undefined)) {
        resultObj = res;
      } else if (obj.rateLimits !== undefined || obj.rateLimitsByLimitId !== undefined || obj.rateLimitResetCredits !== undefined) {
        resultObj = obj;
      }
    }
  }

  if (resultObj === null) return null;

  // Pick rateLimitsByLimitId.codex ?? rateLimits, ignoring non-codex model-specific snapshots.
  let rateLimits: Record<string, unknown> | null = null;
  const byLimitId = asRecord(resultObj.rateLimitsByLimitId ?? resultObj.rate_limits_by_limit_id);
  if (byLimitId !== null) {
    for (const [k, v] of Object.entries(byLimitId)) {
      if (k.trim().toLowerCase() === "codex") {
        const rec = asRecord(v);
        if (rec !== null) {
          rateLimits = rec;
          break;
        }
      }
    }
  }
  if (rateLimits === null) {
    const direct = asRecord(resultObj.rateLimits ?? resultObj.rate_limits);
    if (direct !== null) {
      const lid = asNonEmptyString(direct.limitId ?? direct.limit_id);
      if (lid === undefined || lid.toLowerCase() === "codex") {
        rateLimits = direct;
      }
    }
  }

  const rawPlanType = asNonEmptyString(
    rateLimits?.planType ?? rateLimits?.plan_type ?? resultObj.planType ?? resultObj.plan_type,
  );
  const planLabel = rawPlanType !== undefined ? formatCodexPlanLabel(rawPlanType) : undefined;
  const normalizedPlan = (rawPlanType ?? "").trim().toLowerCase();
  const isFreeOrGo = normalizedPlan === "free" || normalizedPlan === "go";

  const windows: UsageWindow[] = [];
  if (rateLimits !== null) {
    const primary = parseCodexLiveBucket(rateLimits.primary ?? rateLimits.five_hour ?? rateLimits.fiveHour, "primary", isFreeOrGo);
    if (primary !== null) windows.push(primary);
    const secondary = parseCodexLiveBucket(rateLimits.secondary ?? rateLimits.weekly, "secondary", isFreeOrGo);
    if (secondary !== null) windows.push(secondary);
  }

  const indiv = asRecord(
    rateLimits?.individualLimit ??
      rateLimits?.individual_limit ??
      resultObj.individualLimit ??
      resultObj.individual_limit,
  );
  if (indiv !== null) {
    const pct = extractPercentages(indiv, true);
    if (pct !== null) {
      const resetsAt = normalizeResetTime(indiv.resetsAt ?? indiv.resets_at ?? indiv.resetTime ?? indiv.reset_time);
      const windowMinutes =
        asFiniteNumber(indiv.windowDurationMins ?? indiv.window_duration_mins ?? indiv.windowMinutes ?? indiv.window_minutes) ??
        undefined;
      windows.push(
        buildWindow({
          id: "codex-individual-limit",
          label: asNonEmptyString(indiv.label) ?? "Monthly credit limit",
          windowKind: "other",
          remainingPercent: pct.remainingPercent,
          usedPercent: pct.usedPercent,
          resetsAt,
          windowMinutes,
        }),
      );
    }
  }

  const detailRows: UsageDetailRow[] = [];
  let extraUsageLabel: string | undefined;

  const credits = asRecord(rateLimits?.credits ?? resultObj.credits);
  if (credits !== null) {
    if (credits.unlimited === true) {
      detailRows.push({ label: "Credits", value: "Unlimited" });
      extraUsageLabel ??= "Credits: Unlimited";
    } else if (credits.hasCredits === true || credits.has_credits === true) {
      const bal = asFiniteNumber(credits.balance);
      if (bal !== null && bal >= 0) {
        const formatted = formatCodexCreditsBalance(bal);
        detailRows.push({ label: "Credits", value: formatted });
        extraUsageLabel ??= `Credits: ${formatted}`;
      }
    }
  }

  let resetCreditsCount: number | undefined;
  const resetCreditsObj = asRecord(
    resultObj.rateLimitResetCredits ??
      resultObj.rate_limit_reset_credits ??
      rateLimits?.rateLimitResetCredits ??
      rateLimits?.rate_limit_reset_credits,
  );
  if (resetCreditsObj !== null) {
    const rawEntries = Array.isArray(resetCreditsObj.credits) ? resetCreditsObj.credits : [];
    const availableEntries: Record<string, unknown>[] = [];
    for (const item of rawEntries) {
      const rec = asRecord(item);
      if (rec === null) continue;
      const st = (asNonEmptyString(rec.status) ?? "").toLowerCase();
      if (st === "available") availableEntries.push(rec);
    }
    const rawAvailCount = asFiniteNumber(resetCreditsObj.availableCount ?? resetCreditsObj.available_count);
    const count =
      rawAvailCount !== null && rawAvailCount > 0
        ? Math.round(rawAvailCount)
        : availableEntries.length > 0
          ? availableEntries.length
          : 0;
    if (count > 0) {
      resetCreditsCount = count;
      let earliestMs: number | null = null;
      let earliestIso: string | undefined;
      for (const entry of availableEntries) {
        const expIso = normalizeResetTime(entry.expiresAt ?? entry.expires_at);
        if (expIso === undefined) continue;
        const ms = Date.parse(expIso);
        if (Number.isFinite(ms) && (earliestMs === null || ms < earliestMs)) {
          earliestMs = ms;
          earliestIso = expIso;
        }
      }
      const expText = earliestIso !== undefined ? formatShortUtcMonthDay(earliestIso) : undefined;
      detailRows.push({
        label: "Reset credits",
        value: expText !== undefined ? `${count} available · exp ${expText}` : `${count} available`,
      });
    }
  }

  if (windows.length === 0 && detailRows.length === 0) return null;

  const codexAccountObj = asRecord(resultObj.account);
  const codexAccountEmail = extractNormalizedEmail(
    asNonEmptyString(codexAccountObj?.email ?? resultObj.email ?? rateLimits?.email ?? ctx.account),
  );
  const codexAccountId = asNonEmptyString(
    codexAccountObj?.accountId ??
      codexAccountObj?.account_id ??
      codexAccountObj?.id ??
      resultObj.accountId ??
      resultObj.account_id ??
      rateLimits?.accountId ??
      rateLimits?.account_id,
  );

  return makeProviderSnapshot({
    id: ctx.id ?? `${ctx.hostId ?? "local"}:codex`,
    provider: "codex",
    label: ctx.label ?? "Codex",
    hostId: ctx.hostId,
    hostLabel: ctx.hostLabel,
    account: ctx.account ?? codexAccountEmail,
    accountEmail: codexAccountEmail,
    accountId: codexAccountId,
    profileKey: ctx.profileKey,
    checkedAt: ctx.checkedAt,
    dataUpdatedAt: ctx.checkedAt,
    status: "ok",
    cliVersion: ctx.cliVersion,
    windows,
    planLabel,
    extraUsageLabel,
    resetCreditsCount,
    detailRows,
    sourceKind: "cli",
  });
}

export function parseCodexRateLimitsJsonl(jsonl: string, ctx: UsageProviderContext): UsageProviderSnapshot | null {
  const lines = jsonl.split(/\r?\n/);
  let bestPrimary: UsageWindow | null = null;
  let bestSecondary: UsageWindow | null = null;
  let bestEventMs: number | null = null;
  let bestAccount: string | undefined;

  for (let i = lines.length - 1; i >= 0; i -= 1) {
    const line = lines[i]!.trim();
    if (line === "" || !line.includes("rate_limits")) continue;
    let parsed: unknown;
    try {
      parsed = JSON.parse(line);
    } catch {
      continue;
    }
    const obj = asRecord(parsed);
    if (obj === null) continue;
    const payload = asRecord(obj.payload);
    const rateLimits = asRecord(payload?.rate_limits) ?? asRecord(obj.rate_limits);
    if (rateLimits === null) continue;

    // Ignore model-specific rate_limits entries so they never overwrite the main 5h/weekly allowance.
    const limitId = asNonEmptyString(rateLimits.limit_id ?? rateLimits.limitId);
    if (limitId !== undefined && limitId.toLowerCase() !== "codex") continue;

    const rawTimestamp = asNonEmptyString(obj.timestamp) ?? asNonEmptyString(payload?.timestamp);
    const eventMs = rawTimestamp !== undefined && !Number.isNaN(Date.parse(rawTimestamp)) ? Date.parse(rawTimestamp) : null;

    const primary = parseCodexBucket(rateLimits.primary ?? rateLimits.five_hour ?? rateLimits.fiveHour, "primary", eventMs);
    const secondary = parseCodexBucket(rateLimits.secondary ?? rateLimits.weekly, "secondary", eventMs);
    if (primary === null && secondary === null) continue;

    if (bestPrimary === null && primary !== null) bestPrimary = primary;
    if (bestSecondary === null && secondary !== null) bestSecondary = secondary;
    if (bestEventMs === null && eventMs !== null) bestEventMs = eventMs;
    if (bestAccount === undefined) {
      bestAccount = asNonEmptyString(rateLimits.plan_type ?? rateLimits.planType ?? rateLimits.limit_name ?? rateLimits.limitName);
    }

    if (bestPrimary !== null && bestSecondary !== null) break;
  }

  const windows: UsageWindow[] = [];
  if (bestPrimary !== null) windows.push(bestPrimary);
  if (bestSecondary !== null) windows.push(bestSecondary);
  if (windows.length === 0) return null;

  const eventIso = bestEventMs !== null ? new Date(bestEventMs).toISOString() : undefined;
  const checkedMs = Date.parse(ctx.checkedAt);
  const isStale = bestEventMs !== null && Number.isFinite(checkedMs) && checkedMs - bestEventMs > usageStaleThresholdMs;

  return makeProviderSnapshot({
    id: `${ctx.hostId ?? "local"}:codex`,
    provider: "codex",
    label: "Codex",
    hostId: ctx.hostId,
    hostLabel: ctx.hostLabel,
    account: bestAccount,
    checkedAt: eventIso ?? ctx.checkedAt,
    ...(eventIso === undefined ? {} : { dataUpdatedAt: eventIso }),
    ...(isStale ? { stale: true } : {}),
    status: "ok",
    cliVersion: ctx.cliVersion,
    windows,
  });
}

// --- Parser 3: Claude Code Headless Zero-Token `initialize` -> `get_usage` Control Response ---

export function formatPlanLabel(raw: string): string {
  const trimmed = raw.trim();
  if (trimmed === "") return trimmed;
  // Preserve already human-formatted labels containing spaces and uppercase letters (e.g. "Max 20x").
  if (trimmed.includes(" ") && /[A-Z]/.test(trimmed)) return trimmed;
  const spaced = trimmed
    .replace(/[_-]+/g, " ")
    .replace(/([a-zA-Z])(\d+x)\b/gi, "$1 $2")
    .replace(/([a-z])([A-Z])/g, "$1 $2");
  const words = spaced.split(/\s+/).filter(Boolean);
  return words
    .map((w) => {
      if (/^\d+x$/i.test(w)) return w.toLowerCase();
      return `${w[0]!.toUpperCase()}${w.slice(1).toLowerCase()}`;
    })
    .join(" ");
}

function parseMoneyAmountUsd(raw: unknown): number | null {
  const direct = asFiniteNumber(raw);
  if (direct !== null) return direct;
  const obj = asRecord(raw);
  if (obj === null) return null;
  const minor = asFiniteNumber(obj.amount_minor ?? obj.amountMinor);
  if (minor === null) return null;
  const exp = asFiniteNumber(obj.exponent);
  const scale = exp !== null && exp >= 0 && exp <= 6 ? Math.pow(10, Math.round(exp)) : 100;
  return minor / scale;
}

function claudeWeeklyLabelFromKey(key: string): string {
  if (key === "seven_day") return "Weekly";
  const suffix = key.replace(/^seven_day_/, "");
  if (suffix === "opus") return "Opus weekly";
  if (suffix === "sonnet") return "Sonnet weekly";
  if (suffix === "fable") return "Fable weekly";
  const words = suffix.replace(/_/g, " ").trim();
  return words === "" ? "Weekly" : `${words[0]!.toUpperCase()}${words.slice(1)} weekly`;
}

function summarizeClaudeCliError(raw: string): string {
  const cleaned = stripAnsi(raw).trim();
  if (/keychain|security unlock|secitem|errsec/i.test(cleaned)) return "macOS Keychain locked over SSH";
  if (/not logged in|sign in|login|unauthenticated|auth|oauth|credential|api key/i.test(cleaned)) return "Sign in to Claude on this host";
  if (/command not found|enoent/i.test(cleaned)) return "Claude CLI not installed on this host";
  return "Claude CLI quota unavailable";
}

function collectClaudeUtilizationScale(payload: Record<string, unknown>): boolean {
  const buckets: Record<string, unknown>[] = [];
  if (Array.isArray(payload.limits)) {
    for (const item of payload.limits) {
      const rec = asRecord(item);
      if (rec !== null) buckets.push(rec);
    }
  }
  const fiveHour = asRecord(payload.five_hour ?? payload.fiveHour);
  if (fiveHour !== null) buckets.push(fiveHour);
  const sevenDay = asRecord(payload.seven_day ?? payload.sevenDay);
  if (sevenDay !== null) buckets.push(sevenDay);
  const modelScoped = payload.model_scoped ?? payload.modelScoped;
  if (Array.isArray(modelScoped)) {
    for (const item of modelScoped) {
      const rec = asRecord(item);
      if (rec !== null) buckets.push(rec);
    }
  }
  for (const [key, raw] of Object.entries(payload)) {
    if (!key.startsWith("seven_day_")) continue;
    const rec = asRecord(raw);
    if (rec !== null) buckets.push(rec);
  }
  for (const b of buckets) {
    const u = asFiniteNumber(b.utilization);
    if (u !== null && u > 1) return true;
  }
  return false;
}

function hasClaudeWindowKeys(obj: Record<string, unknown>): boolean {
  if (Array.isArray(obj.limits) && obj.limits.length > 0) return true;
  if (
    asRecord(obj.five_hour) !== null ||
    asRecord(obj.fiveHour) !== null ||
    asRecord(obj.seven_day) !== null ||
    asRecord(obj.sevenDay) !== null ||
    (Array.isArray(obj.model_scoped) && obj.model_scoped.length > 0) ||
    (Array.isArray(obj.modelScoped) && obj.modelScoped.length > 0)
  ) {
    return true;
  }
  return Object.keys(obj).some((k) => k.startsWith("seven_day_") && asRecord(obj[k]) !== null);
}

function isUsageControlPayload(sanitized: Record<string, unknown>): boolean {
  return (
    hasClaudeWindowKeys(sanitized) ||
    Array.isArray(sanitized.limits) ||
    "rate_limits" in sanitized ||
    "rateLimits" in sanitized ||
    "rate_limits_available" in sanitized ||
    "rateLimitsAvailable" in sanitized ||
    sanitized.extra_usage !== undefined ||
    sanitized.extraUsage !== undefined ||
    sanitized.spend !== undefined ||
    asRecord(sanitized.usage) !== null
  );
}

function extractClaudeWindows(usagePayload: Record<string, unknown>): UsageWindow[] {
  const utilizationIsPercent = collectClaudeUtilizationScale(usagePayload);
  const windows: UsageWindow[] = [];

  if (Array.isArray(usagePayload.limits) && usagePayload.limits.length > 0) {
    for (let i = 0; i < usagePayload.limits.length; i += 1) {
      const lim = asRecord(usagePayload.limits[i]);
      if (lim === null) continue;
      const pct = extractPercentages(lim, utilizationIsPercent);
      if (pct === null) continue;
      const kindStr = asNonEmptyString(lim.kind) ?? asNonEmptyString(lim.group) ?? "";
      let windowKind: UsageWindowKind = "other";
      let windowMinutes: number | undefined = asFiniteNumber(lim.window_minutes ?? lim.windowMinutes) ?? undefined;
      let label = asNonEmptyString(lim.label) ?? asNonEmptyString(lim.name);
      if (kindStr === "session") {
        windowKind = "5h";
        windowMinutes ??= 300;
        label ??= "Session";
      } else if (kindStr === "weekly_all" || (kindStr === "weekly" && lim.scope === undefined)) {
        windowKind = "weekly";
        windowMinutes ??= 10_080;
        label ??= "Weekly";
      } else if (kindStr === "weekly_scoped" || kindStr === "weekly") {
        windowKind = "weekly";
        windowMinutes ??= 10_080;
        const scope = asRecord(lim.scope);
        const model = asRecord(scope?.model);
        const scopeName = asNonEmptyString(model?.display_name) ?? asNonEmptyString(model?.id) ?? asNonEmptyString(scope?.surface);
        label ??= scopeName !== undefined ? `${scopeName[0]!.toUpperCase()}${scopeName.slice(1)} weekly` : "Model weekly";
      } else {
        label ??= `Limit ${i + 1}`;
        windowKind = normalizeWindowKind(kindStr, label);
      }
      const resetsAt = normalizeResetTime(lim.resets_at ?? lim.resetsAt ?? lim.reset_at ?? lim.resetAt);
      windows.push(
        buildWindow({
          id: asNonEmptyString(lim.id) ?? `claude-${slugPart(label)}-${i}`,
          label,
          windowKind,
          remainingPercent: pct.remainingPercent,
          usedPercent: pct.usedPercent,
          resetsAt,
          windowMinutes,
        }),
      );
    }
  }

  if (windows.length === 0) {
    const fiveHour = asRecord(usagePayload.five_hour ?? usagePayload.fiveHour);
    if (fiveHour !== null) {
      const pct = extractPercentages(fiveHour, utilizationIsPercent);
      if (pct !== null) {
        windows.push(
          buildWindow({
            id: "claude-session",
            label: "Session",
            windowKind: "5h",
            remainingPercent: pct.remainingPercent,
            usedPercent: pct.usedPercent,
            resetsAt: normalizeResetTime(fiveHour.resets_at ?? fiveHour.resetsAt ?? fiveHour.reset_at ?? fiveHour.resetAt),
            windowMinutes: 300,
          }),
        );
      }
    }
    const sevenDay = asRecord(usagePayload.seven_day ?? usagePayload.sevenDay);
    if (sevenDay !== null) {
      const pct = extractPercentages(sevenDay, utilizationIsPercent);
      if (pct !== null) {
        windows.push(
          buildWindow({
            id: "claude-weekly",
            label: "Weekly",
            windowKind: "weekly",
            remainingPercent: pct.remainingPercent,
            usedPercent: pct.usedPercent,
            resetsAt: normalizeResetTime(sevenDay.resets_at ?? sevenDay.resetsAt ?? sevenDay.reset_at ?? sevenDay.resetAt),
            windowMinutes: 10_080,
          }),
        );
      }
    }
    const modelScopedRaw = usagePayload.model_scoped ?? usagePayload.modelScoped;
    if (Array.isArray(modelScopedRaw)) {
      for (let i = 0; i < modelScopedRaw.length; i += 1) {
        const ms = asRecord(modelScopedRaw[i]);
        if (ms === null) continue;
        const pct = extractPercentages(ms, utilizationIsPercent);
        if (pct === null) continue;
        const displayName = asNonEmptyString(ms.display_name ?? ms.displayName ?? ms.name ?? ms.model ?? ms.id);
        const label = asNonEmptyString(ms.label) ?? (displayName !== undefined ? `Weekly · ${displayName}` : "Weekly · Model");
        const windowMinutes = asFiniteNumber(ms.window_minutes ?? ms.windowMinutes) ?? 10_080;
        windows.push(
          buildWindow({
            id: asNonEmptyString(ms.id) ?? `claude-model-${slugPart(displayName ?? String(i))}`,
            label,
            windowKind: "weekly",
            remainingPercent: pct.remainingPercent,
            usedPercent: pct.usedPercent,
            resetsAt: normalizeResetTime(ms.resets_at ?? ms.resetsAt ?? ms.reset_at ?? ms.resetAt),
            windowMinutes,
          }),
        );
      }
    }
    for (const key of Object.keys(usagePayload).sort()) {
      if (!key.startsWith("seven_day_")) continue;
      const raw = usagePayload[key];
      const rec = asRecord(raw);
      if (rec === null) continue;
      const pct = extractPercentages(rec, utilizationIsPercent);
      if (pct === null) continue;
      const label = claudeWeeklyLabelFromKey(key);
      windows.push(
        buildWindow({
          id: `claude-${slugPart(key)}`,
          label,
          windowKind: "weekly",
          remainingPercent: pct.remainingPercent,
          usedPercent: pct.usedPercent,
          resetsAt: normalizeResetTime(rec.resets_at ?? rec.resetsAt ?? rec.reset_at ?? rec.resetAt),
          windowMinutes: 10_080,
        }),
      );
    }
  }

  return windows;
}

export function parseClaudeHeadlessUsage(
  rawStream: string,
  ctx: UsageProviderContext & { readonly id?: string; readonly label?: string; readonly account?: string; readonly profileKey?: string },
): UsageProviderSnapshot | null {
  const lines = stripAnsi(rawStream).split(/\r?\n/);
  let rootPayload: Record<string, unknown> | null = null;
  let usagePayload: Record<string, unknown> | null = null;
  let selectedWindows: UsageWindow[] = [];
  let hasSelectedWindows = false;
  let initEmail: string | undefined;
  let initAccountId: string | undefined;
  let initOrganization: string | undefined;
  let initPlanLabel: string | undefined;
  let initTokenSource: string | undefined;
  let rateLimitsAvailable: boolean | undefined;
  let rateLimitsNull = false;
  let errorMessage: string | undefined;

  const extractInitMeta = (sanitized: Record<string, unknown> | null): void => {
    if (sanitized === null) return;
    const acctObj = asRecord(sanitized.account);
    const email = asNonEmptyString(
      acctObj?.email ?? acctObj?.accountEmail ?? sanitized.email ?? sanitized.accountEmail ?? (typeof sanitized.account === "string" ? sanitized.account : undefined),
    );
    if (email !== undefined && initEmail === undefined) initEmail = email;
    const rawAccountId = asNonEmptyString(
      acctObj?.accountUuid ??
        acctObj?.account_uuid ??
        acctObj?.accountId ??
        acctObj?.account_id ??
        acctObj?.organizationUuid ??
        acctObj?.organization_uuid ??
        sanitized.accountUuid ??
        sanitized.account_uuid ??
        sanitized.accountId ??
        sanitized.account_id,
    );
    if (rawAccountId !== undefined && initAccountId === undefined) initAccountId = rawAccountId;
    const rawOrg = asNonEmptyString(
      acctObj?.organizationName ??
        acctObj?.organization_name ??
        acctObj?.orgName ??
        sanitized.organizationName ??
        sanitized.organization_name ??
        sanitized.orgName,
    );
    if (rawOrg !== undefined && initOrganization === undefined) initOrganization = rawOrg;
    const rawSub = asNonEmptyString(
      acctObj?.subscriptionType ??
        acctObj?.subscription_type ??
        acctObj?.plan ??
        sanitized.subscriptionType ??
        sanitized.subscription_type ??
        sanitized.plan_label ??
        sanitized.planLabel ??
        sanitized.plan,
    );
    if (rawSub !== undefined && initPlanLabel === undefined) initPlanLabel = formatPlanLabel(rawSub);
    const rawTokenSource = asNonEmptyString(
      acctObj?.tokenSource ?? acctObj?.token_source ?? sanitized.tokenSource ?? sanitized.token_source,
    );
    if (rawTokenSource !== undefined && initTokenSource === undefined) initTokenSource = rawTokenSource.toLowerCase();
  };

  for (const rawLine of lines) {
    const line = rawLine.trim();
    if (!line.startsWith("{")) continue;
    let parsed: unknown;
    try {
      parsed = JSON.parse(line);
    } catch {
      continue;
    }
    const rawObj = asRecord(parsed);
    if (rawObj === null) continue;
    const obj = stripCredentialKeys(rawObj);
    const resp = asRecord(obj.response) ?? obj;
    const reqId = asNonEmptyString(obj.request_id) ?? asNonEmptyString(resp.request_id);
    const inner = asRecord(resp.response) ?? resp;

    extractInitMeta(obj);
    extractInitMeta(resp);
    extractInitMeta(inner);

    if (resp.subtype === "error") {
      if (reqId !== "i1") {
        errorMessage = summarizeClaudeCliError(asNonEmptyString(resp.error) ?? asNonEmptyString(resp.message) ?? "");
      }
      continue;
    }

    const innerUsage = asRecord(inner.usage);
    const innerRateLimits = asRecord(inner.rate_limits) ?? asRecord(inner.rateLimits);
    const usageRateLimits = asRecord(innerUsage?.rate_limits) ?? asRecord(innerUsage?.rateLimits);
    const respRateLimits = asRecord(resp.rate_limits) ?? asRecord(resp.rateLimits);

    extractInitMeta(innerUsage);
    extractInitMeta(innerRateLimits);
    extractInitMeta(usageRateLimits);

    const candidates: Record<string, unknown>[] = [
      innerRateLimits,
      usageRateLimits,
      innerUsage,
      inner,
      respRateLimits,
      resp,
    ].filter((c): c is Record<string, unknown> => c !== null);

    let windowCarrier: Record<string, unknown> | null = null;
    let candidateWindows: UsageWindow[] = [];
    for (const candidate of candidates) {
      const extracted = extractClaudeWindows(candidate);
      if (extracted.length > 0) {
        windowCarrier = candidate;
        candidateWindows = extracted;
        break;
      }
    }
    const isUsageLine =
      reqId === "u1" ||
      windowCarrier !== null ||
      isUsageControlPayload(inner) ||
      (innerUsage !== null && isUsageControlPayload(innerUsage));

    const isInitResponse =
      reqId === "i1" ||
      (windowCarrier === null &&
        !isUsageLine &&
        (asRecord(inner.account) !== null || Array.isArray(inner.models)));
    if (isInitResponse && reqId !== "u1") {
      continue;
    }
    if (!isUsageLine) continue;

    // Never let a later status-only, spend-only, or empty-window record overwrite an already-parsed valid quota candidate.
    if (hasSelectedWindows && windowCarrier === null) {
      continue;
    }

    const mergedRoot: Record<string, unknown> = innerUsage !== null ? { ...inner, ...innerUsage } : inner;
    const chosenPayload = windowCarrier ?? innerRateLimits ?? usageRateLimits ?? innerUsage ?? inner;
    rootPayload = mergedRoot;
    usagePayload = chosenPayload;

    if (windowCarrier !== null) {
      selectedWindows = candidateWindows;
      hasSelectedWindows = true;
      rateLimitsAvailable = undefined;
      rateLimitsNull = false;
    } else {
      const rlAvail =
        typeof inner.rate_limits_available === "boolean"
          ? inner.rate_limits_available
          : typeof inner.rateLimitsAvailable === "boolean"
            ? inner.rateLimitsAvailable
            : typeof innerUsage?.rate_limits_available === "boolean"
              ? innerUsage.rate_limits_available
              : typeof innerUsage?.rateLimitsAvailable === "boolean"
                ? innerUsage.rateLimitsAvailable
                : undefined;
      if (rlAvail !== undefined) rateLimitsAvailable = rlAvail;
      if (
        ("rate_limits" in inner && inner.rate_limits === null) ||
        ("rateLimits" in inner && inner.rateLimits === null) ||
        (innerUsage !== null && (("rate_limits" in innerUsage && innerUsage.rate_limits === null) || ("rateLimits" in innerUsage && innerUsage.rateLimits === null)))
      ) {
        rateLimitsNull = true;
      }
    }
  }

  const snapId = ctx.id ?? `${ctx.hostId ?? "local"}:claude`;
  const snapLabel = ctx.label ?? "Claude";

  if (usagePayload === null || rootPayload === null) {
    if (initTokenSource === "none") {
      return makeProviderSnapshot({
        id: snapId,
        provider: "claude",
        label: snapLabel,
        hostId: ctx.hostId,
        hostLabel: ctx.hostLabel,
        account: ctx.account ?? initEmail ?? initAccountId,
        accountEmail: extractNormalizedEmail(ctx.account ?? initEmail),
        accountId: initAccountId,
        profileKey: ctx.profileKey,
        checkedAt: ctx.checkedAt,
        dataUpdatedAt: ctx.checkedAt,
        status: "unavailable",
        message: "Not signed in to Claude on this host.",
        cliVersion: ctx.cliVersion,
        windows: [],
        planLabel: initPlanLabel,
        sourceKind: "claude-headless",
      });
    }
    const fallbackErr = errorMessage ?? (stripAnsi(rawStream).trim() !== "" ? summarizeClaudeCliError(rawStream) : undefined);
    if (fallbackErr !== undefined) {
      const isAuth = /sign in|login|auth|unauthenticated|credential|keychain|oauth|api key/i.test(fallbackErr);
      return makeProviderSnapshot({
        id: snapId,
        provider: "claude",
        label: snapLabel,
        hostId: ctx.hostId,
        hostLabel: ctx.hostLabel,
        account: ctx.account ?? initEmail ?? initAccountId,
        accountEmail: extractNormalizedEmail(ctx.account ?? initEmail),
        accountId: initAccountId,
        profileKey: ctx.profileKey,
        checkedAt: ctx.checkedAt,
        status: isAuth ? "unavailable" : "error",
        message: fallbackErr,
        cliVersion: ctx.cliVersion,
        windows: [],
        planLabel: initPlanLabel,
        sourceKind: "claude-headless",
      });
    }
    return null;
  }

  extractInitMeta(usagePayload);
  const utilizationIsPercent = collectClaudeUtilizationScale(usagePayload);
  const windows: UsageWindow[] = selectedWindows.length > 0 ? selectedWindows : extractClaudeWindows(usagePayload);

  let extraUsageLabel: string | undefined;
  const detailRows: UsageDetailRow[] = [];
  if (initOrganization !== undefined) {
    detailRows.push({ label: "Organization", value: initOrganization });
  }
  const extraUsage = asRecord(
    usagePayload.extra_usage ?? usagePayload.extraUsage ?? rootPayload.extra_usage ?? rootPayload.extraUsage,
  );
  if (extraUsage !== null) {
    const usedCredits = asFiniteNumber(extraUsage.used_credits ?? extraUsage.usedCredits);
    const limitCredits = asFiniteNumber(extraUsage.monthly_limit ?? extraUsage.monthlyLimit);
    const rawExtraUtil = asFiniteNumber(extraUsage.utilization);
    const isEnabled =
      typeof extraUsage.is_enabled === "boolean"
        ? extraUsage.is_enabled
        : typeof extraUsage.enabled === "boolean"
          ? extraUsage.enabled
          : usedCredits !== null || limitCredits !== null || rawExtraUtil !== null
            ? true
            : undefined;
    if (isEnabled === false) {
      extraUsageLabel = "Extra Usage: Disabled";
      detailRows.push({ label: "Extra Usage", value: "Disabled" });
    } else if (isEnabled === true) {
      if (usedCredits !== null && limitCredits !== null) {
        const val = `${formatUsd(usedCredits / 100)} / ${formatUsd(limitCredits / 100)}`;
        extraUsageLabel = `Extra Usage: ${val}`;
        detailRows.push({ label: "Extra Usage", value: val });
      } else if (rawExtraUtil !== null) {
        const pct = clampPercent(rawExtraUtil > 0 && rawExtraUtil <= 1 && !utilizationIsPercent ? rawExtraUtil * 100 : rawExtraUtil);
        const val = `${Math.round(pct)}% used`;
        extraUsageLabel = `Extra Usage: ${val}`;
        detailRows.push({ label: "Extra Usage", value: val });
      } else {
        extraUsageLabel = "Extra Usage: Enabled";
        detailRows.push({ label: "Extra Usage", value: "Enabled" });
      }
    }
  }

  const spendObj = asRecord(usagePayload.spend ?? rootPayload.spend);
  if (spendObj !== null && extraUsageLabel === undefined) {
    const usedCents = asFiniteNumber(spendObj.used_cents ?? spendObj.usedCents);
    const limitCents = asFiniteNumber(spendObj.limit_cents ?? spendObj.limitCents);
    const usedUsd =
      usedCents !== null
        ? usedCents / 100
        : parseMoneyAmountUsd(spendObj.used) ?? asFiniteNumber(spendObj.used_usd ?? spendObj.usedUsd);
    const limitUsd =
      limitCents !== null
        ? limitCents / 100
        : parseMoneyAmountUsd(spendObj.limit) ?? asFiniteNumber(spendObj.limit_usd ?? spendObj.limitUsd);
    const spendEnabled =
      typeof spendObj.enabled === "boolean"
        ? spendObj.enabled
        : typeof spendObj.is_enabled === "boolean"
          ? spendObj.is_enabled
          : usedUsd !== null || limitUsd !== null
            ? true
            : undefined;
    if (spendEnabled === false) {
      extraUsageLabel = "Extra Usage: Disabled";
      detailRows.push({ label: "Extra Usage", value: "Disabled" });
    } else if (spendEnabled === true) {
      if (usedUsd !== null && limitUsd !== null) {
        const val = `${formatUsd(usedUsd)} / ${formatUsd(limitUsd)}`;
        extraUsageLabel = `Extra Usage: ${val}`;
        detailRows.push({ label: "Extra Usage", value: val });
      } else if (usedUsd !== null) {
        const val = formatUsd(usedUsd);
        extraUsageLabel = `Extra Usage: ${val}`;
        detailRows.push({ label: "Extra Usage", value: val });
      } else {
        extraUsageLabel = "Extra Usage: Enabled";
        detailRows.push({ label: "Extra Usage", value: "Enabled" });
      }
    }
  }

  let resetCreditsCount: number | undefined;
  const resetCredits =
    usagePayload.reset_credits ??
    usagePayload.resetCredits ??
    usagePayload.rate_limit_resets ??
    rootPayload.reset_credits ??
    rootPayload.resetCredits ??
    rootPayload.rate_limit_resets;
  if (typeof resetCredits === "number" && Number.isFinite(resetCredits)) {
    resetCreditsCount = Math.max(0, Math.round(resetCredits));
  } else if (Array.isArray(resetCredits)) {
    resetCreditsCount = resetCredits.length;
  } else {
    const rcObj = asRecord(resetCredits);
    const cnt = asFiniteNumber(rcObj?.available_count ?? rcObj?.availableCount ?? rcObj?.available ?? rcObj?.count);
    if (cnt !== null) resetCreditsCount = Math.max(0, Math.round(cnt));
  }
  if (resetCreditsCount !== undefined) {
    detailRows.push({
      label: "Rate limit resets",
      value: `${resetCreditsCount} available`,
    });
  }

  const rawPlanLabel = asNonEmptyString(
    usagePayload.plan_label ??
      usagePayload.planLabel ??
      usagePayload.plan ??
      rootPayload.plan_label ??
      rootPayload.planLabel ??
      rootPayload.plan,
  );
  const planLabel = rawPlanLabel !== undefined ? formatPlanLabel(rawPlanLabel) : initPlanLabel;
  const account =
    ctx.account ??
    asNonEmptyString(usagePayload.account ?? usagePayload.email ?? rootPayload.account ?? rootPayload.email) ??
    initEmail;
  const accountEmail = extractNormalizedEmail(account ?? initEmail);
  const accountId =
    asNonEmptyString(
      usagePayload.accountUuid ??
        usagePayload.account_uuid ??
        usagePayload.accountId ??
        usagePayload.account_id ??
        rootPayload.accountUuid ??
        rootPayload.account_uuid ??
        rootPayload.accountId ??
        rootPayload.account_id,
    ) ?? initAccountId;

  let emptyMessage: string;
  if (initTokenSource === "none") {
    emptyMessage = "Not signed in to Claude on this host.";
  } else if (rateLimitsAvailable === false || rateLimitsNull) {
    emptyMessage =
      ctx.hostId === "this-mac"
        ? "Live quota unavailable for this Claude login (API key or unsupported plan)."
        : "Live quota unavailable in this session (macOS Keychain locked over SSH or API-key login).";
  } else {
    emptyMessage = "No quota windows returned by Claude CLI.";
  }

  return makeProviderSnapshot({
    id: snapId,
    provider: "claude",
    label: snapLabel,
    hostId: ctx.hostId,
    hostLabel: ctx.hostLabel,
    account,
    accountEmail,
    accountId,
    profileKey: ctx.profileKey,
    checkedAt: ctx.checkedAt,
    dataUpdatedAt: ctx.checkedAt,
    status: windows.length > 0 ? "ok" : "unavailable",
    ...(windows.length > 0 ? {} : { message: emptyMessage }),
    cliVersion: ctx.cliVersion,
    windows,
    planLabel,
    extraUsageLabel,
    resetCreditsCount,
    detailRows,
    sourceKind: "claude-headless",
  });
}

// --- Parser 4: Pluggable HTTP JSON v1 / Custom Command / Top-Level Limits Feed ---

export type UsageFeedUrlValidation =
  | { readonly ok: true; readonly url: string | null }
  | { readonly ok: false; readonly reason: string };

export function validateUsageFeedUrl(raw: unknown): UsageFeedUrlValidation {
  if (raw === null || raw === undefined) return { ok: true, url: null };
  if (typeof raw !== "string") return { ok: false, reason: "Feed URL must be a string." };
  const trimmed = raw.trim();
  if (trimmed === "") return { ok: true, url: null };
  if (trimmed.length > maxUsageFeedUrlLength) {
    return { ok: false, reason: `Feed URL must be at most ${maxUsageFeedUrlLength} characters.` };
  }
  if (hasControlChar(trimmed)) {
    return { ok: false, reason: "Feed URL contains invalid control characters." };
  }
  let parsed: URL;
  try {
    parsed = new URL(trimmed);
  } catch {
    return { ok: false, reason: "Enter a valid http:// or https:// URL." };
  }
  if (parsed.protocol !== "http:" && parsed.protocol !== "https:") {
    return { ok: false, reason: "Only http:// and https:// URLs are allowed." };
  }
  if (parsed.username !== "" || parsed.password !== "") {
    return { ok: false, reason: "Feed URL must not contain embedded credentials." };
  }
  if (parsed.hostname === "") {
    return { ok: false, reason: "Feed URL must include a host." };
  }
  return { ok: true, url: parsed.toString() };
}

function parseFeedWindow(item: unknown, fallbackPrefix: string, index: number, nowMs?: number): UsageWindow | null {
  const record = asRecord(item);
  if (record === null) return null;
  const pct = extractPercentages(record);
  if (pct === null) return null;
  const label = asNonEmptyString(record.label) ?? asNonEmptyString(record.name) ?? asNonEmptyString(record.title) ?? `Window ${index + 1}`;
  const group = asNonEmptyString(record.group);
  const windowMinutes = asFiniteNumber(record.windowMinutes ?? record.window_minutes) ?? undefined;
  let windowKind = normalizeWindowKind(record.windowKind ?? record.window_kind ?? record.window ?? record.kind, label);
  if (windowKind === "other" && windowMinutes !== undefined) {
    if (windowMinutes >= 240 && windowMinutes <= 360) windowKind = "5h";
    else if (windowMinutes >= 9_000 && windowMinutes <= 11_520) windowKind = "weekly";
  }
  const id = asNonEmptyString(record.id) ?? `${fallbackPrefix}-${slugPart(label)}-${index}`;
  const resetsAt = normalizeResetTime(record.resetsAt ?? record.resets_at ?? record.resetTime ?? record.reset_time);

  let paceStatus: UsageWindowPaceStatus | undefined =
    record.paceStatus === "cap_before_reset" || record.paceStatus === "reset_before_cap" ? record.paceStatus : undefined;
  let paceLabel = asNonEmptyString(record.paceLabel ?? record.pace_label);

  if (paceStatus === undefined && nowMs !== undefined) {
    const runsOutAt = normalizeResetTime(record.runsOutAt ?? record.runs_out_at);
    const projectedLeft = asFiniteNumber(record.projectedLeftAtReset ?? record.projected_left_at_reset);
    if (runsOutAt !== undefined) {
      const runwayMs = Date.parse(runsOutAt) - nowMs;
      if (runwayMs > 0) {
        paceStatus = "cap_before_reset";
        paceLabel = `Limit in ${formatCompactDuration(runwayMs)}`;
      }
    } else if (projectedLeft !== null) {
      paceStatus = "reset_before_cap";
      paceLabel = `~${Math.round(clampPercent(projectedLeft))}% left at reset`;
    }
  }

  return buildWindow({
    id,
    label,
    group,
    windowKind,
    remainingPercent: pct.remainingPercent,
    usedPercent: pct.usedPercent,
    resetsAt,
    windowMinutes,
    paceStatus,
    paceLabel,
  });
}

function normalizeStatus(raw: unknown, windowsCount: number): UsageProviderStatus {
  if (raw === "ok" || raw === "unavailable" || raw === "error") return raw;
  if (typeof raw === "string") {
    const lower = raw.toLowerCase();
    if (lower === "live" || lower === "stale" || lower === "rate_limited" || lower === "local") return "ok";
    if (lower === "unconfigured" || lower === "expired" || lower === "relogin") return "unavailable";
  }
  return windowsCount > 0 ? "ok" : "unavailable";
}

function parseUsageDeckCards(cardsRaw: readonly unknown[], rootCheckedAt: string): readonly UsageProviderSnapshot[] {
  const nowMs = Date.parse(rootCheckedAt);
  const effectiveNow = Number.isNaN(nowMs) ? Date.now() : nowMs;
  const out: UsageProviderSnapshot[] = [];

  for (let i = 0; i < cardsRaw.length; i += 1) {
    const card = asRecord(cardsRaw[i]);
    if (card === null) continue;
    const rawProvider = (asNonEmptyString(card.provider) ?? "").toLowerCase();
    // Open-source / account safety boundary: never surface OpenRouter cards.
    if (rawProvider === "openrouter") continue;

    const provider = normalizeProviderKind(rawProvider || card.key);
    const key = asNonEmptyString(card.key) ?? `${provider}-${i}`;
    const id = `feed:${key}`;
    const label = asNonEmptyString(card.title) ?? providerDisplayName(provider);
    const account = asNonEmptyString(card.label);
    const planLabel = asNonEmptyString(card.plan);
    const cardCheckedAt = normalizeResetTime(card.readAt ?? card.fetchedAt) ?? rootCheckedAt;
    const rawState = (asNonEmptyString(card.state) ?? "").toLowerCase();
    const cardMs = Date.parse(cardCheckedAt);
    const stale = rawState === "stale" || (Number.isFinite(cardMs) && effectiveNow - cardMs > usageStaleThresholdMs);

    const rawWindows = Array.isArray(card.windows) ? card.windows : [];
    const windows: UsageWindow[] = [];
    for (let w = 0; w < rawWindows.length; w += 1) {
      const parsedWin = parseFeedWindow(rawWindows[w], id, w, effectiveNow);
      if (parsedWin !== null) windows.push(parsedWin);
    }

    const spend = asRecord(card.spend);
    const todaySpend = asRecord(spend?.today);
    const yesterdaySpend = asRecord(spend?.yesterday);
    const last30Spend = asRecord(spend?.last30);
    const todayUsd = asFiniteNumber(todaySpend?.costUSD) ?? undefined;
    const yesterdayUsd = asFiniteNumber(yesterdaySpend?.costUSD) ?? undefined;
    const thirtyDaysUsd = asFiniteNumber(last30Spend?.costUSD) ?? undefined;
    const tokens30d = asFiniteNumber(last30Spend?.tokens) ?? undefined;

    const credits = asRecord(card.credits);
    const extraUsage = asRecord(card.extraUsage);
    const balance = asRecord(card.balance);
    const detailRows: UsageDetailRow[] = [];
    let extraUsageLabel: string | undefined;
    if (credits !== null && asNonEmptyString(credits.text) !== undefined) {
      const l = asNonEmptyString(credits.label) ?? "Extra Usage";
      const v = asNonEmptyString(credits.text)!;
      extraUsageLabel = `${l}: ${v}`;
      detailRows.push({ label: l, value: v });
    } else if (balance !== null && asNonEmptyString(balance.text) !== undefined) {
      const l = asNonEmptyString(balance.label) ?? "Credits";
      const v = asNonEmptyString(balance.text)!;
      extraUsageLabel = `${l}: ${v}`;
      detailRows.push({ label: l, value: v });
    } else if (extraUsage !== null && asNonEmptyString(extraUsage.text) !== undefined) {
      const l = asNonEmptyString(extraUsage.label) ?? "Extra Usage";
      const v = asNonEmptyString(extraUsage.text)!;
      extraUsageLabel = `${l}: ${v}`;
      detailRows.push({ label: l, value: v });
    }

    const resets = asRecord(card.resets);
    const resetCount = asFiniteNumber(resets?.availableCount);
    const resetCreditsCount = resetCount !== null && resetCount >= 0 ? Math.round(resetCount) : undefined;
    if (resetCreditsCount !== undefined) {
      detailRows.push({ label: "Rate limit resets", value: `${resetCreditsCount} available` });
    }

    const status = normalizeStatus(card.state, windows.length);
    const message = asNonEmptyString(card.hint);

    out.push(
      makeProviderSnapshot({
        id,
        provider,
        label,
        hostId: "custom-feed",
        hostLabel: "Custom Feed",
        account,
        checkedAt: cardCheckedAt,
        dataUpdatedAt: cardCheckedAt,
        ...(stale ? { stale: true } : {}),
        status,
        message,
        windows,
        todayUsd,
        yesterdayUsd,
        thirtyDaysUsd,
        tokens30d,
        planLabel,
        extraUsageLabel,
        resetCreditsCount,
        detailRows,
        sourceKind: "feed",
      }),
    );
  }
  return out;
}

function parseAccountMapEntry(
  accountKey: string,
  entry: Record<string, unknown>,
  rootCheckedAt: string,
  effectiveNow: number,
  defaultProvider?: UsageProviderKind,
): UsageProviderSnapshot | null {
  const rawProv = (asNonEmptyString(entry.provider ?? entry.kind) ?? "").toLowerCase();
  if (rawProv === "openrouter") return null;

  const hasClaudeShape =
    entry.five_hour !== undefined ||
    entry.fiveHour !== undefined ||
    entry.seven_day !== undefined ||
    entry.sevenDay !== undefined;
  const provider: UsageProviderKind =
    rawProv !== ""
      ? normalizeProviderKind(rawProv)
      : defaultProvider !== undefined && defaultProvider !== "custom"
        ? defaultProvider
        : hasClaudeShape
          ? "claude"
          : "custom";

  const label = asNonEmptyString(entry.label) ?? asNonEmptyString(entry.name) ?? asNonEmptyString(entry.title) ?? accountKey;
  const account = asNonEmptyString(entry.email) ?? asNonEmptyString(entry.account);
  const rawPlan = asNonEmptyString(entry.planLabel ?? entry.plan_label ?? entry.plan ?? entry.subscriptionType ?? entry.subscription_type);
  const planLabel = rawPlan !== undefined ? formatPlanLabel(rawPlan) : undefined;
  const readAt =
    normalizeResetTime(entry.read_at ?? entry.readAt ?? entry.updated_at ?? entry.updatedAt ?? entry.checkedAt ?? entry.checked_at) ??
    rootCheckedAt;
  const expired = entry.expired === true;
  const dataMs = Date.parse(readAt);
  const stale =
    expired || entry.stale === true || (Number.isFinite(dataMs) && effectiveNow - dataMs > usageStaleThresholdMs);

  const id = asNonEmptyString(entry.id) ?? `feed:${provider}:${slugPart(accountKey)}`;
  const windows: UsageWindow[] = [];
  const rateLimitsObj = asRecord(entry.rate_limits ?? entry.rateLimits);
  const src = rateLimitsObj ?? entry;

  const pushBucket = (
    rawBucket: unknown,
    winId: string,
    winLabel: string,
    kind: UsageWindowKind,
    windowMinutes: number | undefined,
    fallbackResetRaw?: unknown,
  ): void => {
    const directNum = asFiniteNumber(rawBucket);
    if (directNum !== null) {
      const usedPercent = clampPercent(directNum);
      windows.push(
        buildWindow({
          id: winId,
          label: winLabel,
          windowKind: kind,
          remainingPercent: clampPercent(100 - usedPercent),
          usedPercent,
          resetsAt: normalizeResetTime(fallbackResetRaw),
          windowMinutes,
        }),
      );
      return;
    }
    const rec = asRecord(rawBucket);
    if (rec === null) return;
    const pct = extractPercentages(rec, true);
    if (pct === null) return;
    const resetsAt = normalizeResetTime(rec.resets_at ?? rec.resetsAt ?? rec.reset_at ?? rec.resetAt ?? fallbackResetRaw);
    const resolvedMinutes = asFiniteNumber(rec.window_minutes ?? rec.windowMinutes) ?? windowMinutes;
    windows.push(
      buildWindow({
        id: asNonEmptyString(rec.id) ?? winId,
        label: asNonEmptyString(rec.label) ?? winLabel,
        windowKind: kind,
        remainingPercent: pct.remainingPercent,
        usedPercent: pct.usedPercent,
        resetsAt,
        windowMinutes: resolvedMinutes,
      }),
    );
  };

  const fiveHourVal = src.five_hour ?? src.fiveHour ?? entry.five_hour ?? entry.fiveHour;
  if (fiveHourVal !== undefined) {
    pushBucket(
      fiveHourVal,
      `${slugPart(accountKey)}-5h`,
      "Session",
      "5h",
      300,
      src.five_hour_resets_at ??
        src.fiveHourResetsAt ??
        entry.five_hour_resets_at ??
        entry.fiveHourResetsAt ??
        src.resets_at ??
        src.resetsAt ??
        entry.resets_at ??
        entry.resetsAt,
    );
  }

  const weeklyRaw = src.seven_day ?? src.sevenDay ?? src.weekly ?? entry.seven_day ?? entry.sevenDay ?? entry.weekly;
  if (weeklyRaw !== undefined && weeklyRaw !== null) {
    const weeklyFallbackReset =
      src.seven_day_resets_at ??
      src.sevenDayResetsAt ??
      src.weekly_resets_at ??
      entry.seven_day_resets_at ??
      entry.sevenDayResetsAt ??
      entry.weekly_resets_at ??
      src.resets_at ??
      src.resetsAt ??
      entry.resets_at ??
      entry.resetsAt;
    const weeklyNum = asFiniteNumber(weeklyRaw);
    if (weeklyNum !== null) {
      pushBucket(weeklyNum, `${slugPart(accountKey)}-weekly`, "Weekly", "weekly", 10_080, weeklyFallbackReset);
    } else {
      const weeklyObj = asRecord(weeklyRaw);
      if (weeklyObj !== null) {
        if (extractPercentages(weeklyObj, true) !== null) {
          pushBucket(weeklyObj, `${slugPart(accountKey)}-weekly`, "Weekly", "weekly", 10_080, weeklyFallbackReset);
        } else {
          if (weeklyObj.all !== undefined) {
            pushBucket(weeklyObj.all, `${slugPart(accountKey)}-weekly-all`, "Weekly", "weekly", 10_080, weeklyFallbackReset);
          }
          for (const [scopeKey, scopeVal] of Object.entries(weeklyObj)) {
            if (scopeKey === "all") continue;
            const lowerScope = scopeKey.toLowerCase();
            if (
              lowerScope === "resets_at" ||
              lowerScope === "resetsat" ||
              lowerScope === "reset_at" ||
              lowerScope === "resetat" ||
              lowerScope === "updated_at" ||
              lowerScope === "updatedat" ||
              lowerScope === "read_at" ||
              lowerScope === "readat"
            ) {
              continue;
            }
            const scopeRec = asRecord(scopeVal);
            if (scopeRec !== null) {
              const displayName = asNonEmptyString(scopeRec.display_name ?? scopeRec.displayName ?? scopeRec.scope ?? scopeKey) ?? scopeKey;
              const pretty =
                /weekly|week/i.test(displayName)
                  ? displayName
                  : `${displayName[0]!.toUpperCase()}${displayName.slice(1)} weekly`;
              const kind = normalizeWindowKind(scopeRec.kind ?? scopeRec.windowKind, pretty);
              pushBucket(
                scopeRec,
                `${slugPart(accountKey)}-weekly-${slugPart(scopeKey)}`,
                pretty,
                kind === "other" ? "weekly" : kind,
                kind === "5h" ? 300 : 10_080,
                weeklyFallbackReset,
              );
            } else if (asFiniteNumber(scopeVal) !== null) {
              const pretty =
                /weekly|week/i.test(scopeKey)
                  ? scopeKey
                  : `${scopeKey[0]!.toUpperCase()}${scopeKey.slice(1)} weekly`;
              pushBucket(
                scopeVal,
                `${slugPart(accountKey)}-weekly-${slugPart(scopeKey)}`,
                pretty,
                "weekly",
                10_080,
                weeklyFallbackReset,
              );
            }
          }
        }
      }
    }
  }

  for (const key of Object.keys(src).sort()) {
    if (!key.startsWith("seven_day_")) continue;
    const raw = src[key];
    pushBucket(raw, `${slugPart(accountKey)}-${slugPart(key)}`, claudeWeeklyLabelFromKey(key), "weekly", 10_080);
  }

  const rawWindows = Array.isArray(src.windows)
    ? src.windows
    : Array.isArray(src.limits)
      ? src.limits
      : Array.isArray(entry.windows)
        ? entry.windows
        : Array.isArray(entry.limits)
          ? entry.limits
          : [];
  for (let w = 0; w < rawWindows.length; w += 1) {
    const parsedWin = parseFeedWindow(rawWindows[w], id, w, effectiveNow);
    if (parsedWin !== null) windows.push(parsedWin);
  }

  if (windows.length === 0) {
    const directPct = extractPercentages(entry, true);
    if (directPct !== null) {
      windows.push(
        buildWindow({
          id: `${slugPart(accountKey)}-quota`,
          label: "Quota",
          windowKind: "other",
          remainingPercent: directPct.remainingPercent,
          usedPercent: directPct.usedPercent,
          resetsAt: normalizeResetTime(entry.resets_at ?? entry.resetsAt),
        }),
      );
    }
  }

  // Deterministic ordering: Session (5h) first, Weekly (all) second, model-scoped weeklies alphabetically after Weekly.
  const windowOrderRank = (win: UsageWindow): number => {
    if (win.windowKind === "5h") return 0;
    if (win.windowKind === "weekly") {
      return win.label.trim().toLowerCase() === "weekly" ? 1 : 2;
    }
    return 3;
  };
  const orderedWindows = windows
    .map((win, index) => ({ win, index, rank: windowOrderRank(win), lowerLabel: win.label.trim().toLowerCase() }))
    .sort((a, b) => {
      if (a.rank !== b.rank) return a.rank - b.rank;
      if (a.rank === 2 && a.lowerLabel !== b.lowerLabel) {
        return a.lowerLabel < b.lowerLabel ? -1 : 1;
      }
      return a.index - b.index;
    })
    .map((entryItem) => entryItem.win);
  windows.length = 0;
  windows.push(...orderedWindows);

  const detailRows: UsageDetailRow[] = [];
  let extraUsageLabel = asNonEmptyString(entry.extraUsageLabel ?? entry.extra_usage_label);
  const extraUsageObj = asRecord(entry.extra_usage ?? entry.extraUsage ?? src.extra_usage ?? src.extraUsage);
  if (extraUsageObj !== null && extraUsageLabel === undefined) {
    const usedCredits = asFiniteNumber(extraUsageObj.used_credits ?? extraUsageObj.usedCredits);
    const limitCredits = asFiniteNumber(extraUsageObj.monthly_limit ?? extraUsageObj.monthlyLimit);
    const usedUsd =
      usedCredits !== null
        ? usedCredits / 100
        : parseMoneyAmountUsd(extraUsageObj.used ?? extraUsageObj.used_usd ?? extraUsageObj.usedUsd);
    const limitUsd =
      limitCredits !== null
        ? limitCredits / 100
        : parseMoneyAmountUsd(extraUsageObj.limit ?? extraUsageObj.limit_usd ?? extraUsageObj.limitUsd);
    const rawExtraUtil = asFiniteNumber(extraUsageObj.utilization);
    const textVal = asNonEmptyString(extraUsageObj.text);
    const isEnabled =
      typeof extraUsageObj.is_enabled === "boolean"
        ? extraUsageObj.is_enabled
        : typeof extraUsageObj.enabled === "boolean"
          ? extraUsageObj.enabled
          : usedUsd !== null || limitUsd !== null || rawExtraUtil !== null || textVal !== undefined
            ? true
            : undefined;
    if (isEnabled === false) {
      extraUsageLabel = "Extra Usage: Disabled";
      detailRows.push({ label: "Extra Usage", value: "Disabled" });
    } else if (isEnabled === true) {
      if (textVal !== undefined) {
        const lbl = asNonEmptyString(extraUsageObj.label) ?? "Extra Usage";
        extraUsageLabel = `${lbl}: ${textVal}`;
        detailRows.push({ label: lbl, value: textVal });
      } else if (usedUsd !== null && limitUsd !== null) {
        const val = `${formatUsd(usedUsd)} / ${formatUsd(limitUsd)}`;
        extraUsageLabel = `Extra Usage: ${val}`;
        detailRows.push({ label: "Extra Usage", value: val });
      } else if (usedUsd !== null) {
        const val = formatUsd(usedUsd);
        extraUsageLabel = `Extra Usage: ${val}`;
        detailRows.push({ label: "Extra Usage", value: val });
      } else if (rawExtraUtil !== null) {
        const pct = clampPercent(rawExtraUtil > 0 && rawExtraUtil <= 1 ? rawExtraUtil * 100 : rawExtraUtil);
        const val = `${Math.round(pct)}% used`;
        extraUsageLabel = `Extra Usage: ${val}`;
        detailRows.push({ label: "Extra Usage", value: val });
      } else {
        extraUsageLabel = "Extra Usage: Enabled";
        detailRows.push({ label: "Extra Usage", value: "Enabled" });
      }
    }
  }

  let todayUsd = asFiniteNumber(entry.todayUsd ?? entry.today_usd) ?? undefined;
  let yesterdayUsd = asFiniteNumber(entry.yesterdayUsd ?? entry.yesterday_usd) ?? undefined;
  let thirtyDaysUsd = asFiniteNumber(entry.thirtyDaysUsd ?? entry.thirty_days_usd) ?? undefined;
  let tokens30d = asFiniteNumber(entry.tokens30d ?? entry.tokens_30d) ?? undefined;

  const spendObj = asRecord(entry.spend ?? src.spend);
  if (spendObj !== null) {
    const todaySpend = asRecord(spendObj.today);
    const yesterdaySpend = asRecord(spendObj.yesterday);
    const last30Spend = asRecord(spendObj.last30);
    todayUsd ??= asFiniteNumber(todaySpend?.costUSD ?? todaySpend?.usd) ?? undefined;
    yesterdayUsd ??= asFiniteNumber(yesterdaySpend?.costUSD ?? yesterdaySpend?.usd) ?? undefined;
    thirtyDaysUsd ??= asFiniteNumber(last30Spend?.costUSD ?? last30Spend?.usd) ?? undefined;
    tokens30d ??= asFiniteNumber(last30Spend?.tokens) ?? undefined;

    if (extraUsageLabel === undefined) {
      const usedCents = asFiniteNumber(spendObj.used_cents ?? spendObj.usedCents);
      const limitCents = asFiniteNumber(spendObj.limit_cents ?? spendObj.limitCents);
      const usedUsd =
        usedCents !== null
          ? usedCents / 100
          : parseMoneyAmountUsd(spendObj.used) ?? asFiniteNumber(spendObj.used_usd ?? spendObj.usedUsd);
      const limitUsd =
        limitCents !== null
          ? limitCents / 100
          : parseMoneyAmountUsd(spendObj.limit) ?? asFiniteNumber(spendObj.limit_usd ?? spendObj.limitUsd);
      const spendEnabled =
        typeof spendObj.enabled === "boolean"
          ? spendObj.enabled
          : typeof spendObj.is_enabled === "boolean"
            ? spendObj.is_enabled
            : usedUsd !== null || limitUsd !== null
              ? true
              : undefined;
      if (spendEnabled === false) {
        extraUsageLabel = "Extra Usage: Disabled";
        detailRows.push({ label: "Extra Usage", value: "Disabled" });
      } else if (spendEnabled === true) {
        if (usedUsd !== null && limitUsd !== null) {
          const val = `${formatUsd(usedUsd)} / ${formatUsd(limitUsd)}`;
          extraUsageLabel = `Extra Usage: ${val}`;
          detailRows.push({ label: "Extra Usage", value: val });
        } else if (usedUsd !== null) {
          const val = formatUsd(usedUsd);
          extraUsageLabel = `Extra Usage: ${val}`;
          detailRows.push({ label: "Extra Usage", value: val });
        } else {
          extraUsageLabel = "Extra Usage: Enabled";
          detailRows.push({ label: "Extra Usage", value: "Enabled" });
        }
      }
    }
  }

  let resetCreditsCount: number | undefined;
  const rawResetCredits =
    entry.reset_credits ??
    entry.resetCredits ??
    entry.resetCreditsCount ??
    entry.reset_credits_count ??
    src.reset_credits ??
    src.resetCredits;
  if (typeof rawResetCredits === "number" && Number.isFinite(rawResetCredits) && rawResetCredits >= 0) {
    resetCreditsCount = Math.round(rawResetCredits);
  } else if (Array.isArray(rawResetCredits)) {
    resetCreditsCount = rawResetCredits.length;
  } else {
    const rcObj = asRecord(rawResetCredits);
    const cnt = asFiniteNumber(rcObj?.available_count ?? rcObj?.availableCount ?? rcObj?.available ?? rcObj?.count);
    if (cnt !== null && cnt >= 0) resetCreditsCount = Math.round(cnt);
  }
  if (resetCreditsCount !== undefined) {
    detailRows.push({ label: "Reset credits", value: `${resetCreditsCount} available` });
  }
  const lastError = asNonEmptyString(entry.last_error ?? entry.lastError ?? entry.error ?? entry.message ?? entry.hint);
  let message = lastError;
  if (expired) {
    message ??= "Session expired; sign in again to refresh live quota.";
    if (windows.length > 0) {
      detailRows.push({ label: "Session", value: "Expired (sign in to refresh)" });
    }
  }

  const status: UsageProviderStatus =
    windows.length > 0
      ? "ok"
      : expired
        ? "unavailable"
        : normalizeStatus(entry.status, windows.length);

  return makeProviderSnapshot({
    id,
    provider,
    label,
    hostId: asNonEmptyString(entry.hostId ?? entry.host_id) ?? "custom-feed",
    hostLabel: asNonEmptyString(entry.hostLabel ?? entry.host_label) ?? "Custom Feed",
    account,
    profileKey: accountKey,
    checkedAt: readAt,
    dataUpdatedAt: readAt,
    ...(stale ? { stale: true } : {}),
    status,
    message,
    cliVersion: asNonEmptyString(entry.cliVersion ?? entry.cli_version),
    windows,
    todayUsd,
    yesterdayUsd,
    thirtyDaysUsd,
    tokens30d,
    planLabel,
    extraUsageLabel,
    resetCreditsCount,
    detailRows,
    sourceKind: "feed",
  });
}

const TOP_LEVEL_MAP_METADATA_KEYS = new Set([
  "lanes",
  "meta",
  "summary",
  "version",
  "schemaversion",
  "updatedat",
  "checkedat",
  "generatedat",
]);

const ACCOUNT_MAP_INDICATOR_KEYS = [
  "five_hour",
  "fiveHour",
  "seven_day",
  "sevenDay",
  "weekly",
  "windows",
  "limits",
  "rate_limits",
  "rateLimits",
  "read_at",
  "readAt",
  "expired",
  "remainingPercent",
  "usedPercent",
  "remaining_percent",
  "used_percent",
] as const;

function isTopLevelAccountEntry(key: string, value: unknown): value is Record<string, unknown> {
  if (TOP_LEVEL_MAP_METADATA_KEYS.has(key.trim().toLowerCase())) return false;
  const rec = asRecord(value);
  if (rec === null) return false;
  return ACCOUNT_MAP_INDICATOR_KEYS.some((indicator) => indicator in rec);
}

export function parseUsageFeedJson(
  raw: string,
  checkedAt: string,
  defaultProvider?: UsageProviderKind,
): readonly UsageProviderSnapshot[] {
  let parsed: unknown;
  try {
    parsed = JSON.parse(raw);
  } catch {
    throw new Error("Quota feed did not return valid JSON.");
  }
  const sanitized = stripCredentialKeys(parsed);
  const root = asRecord(sanitized);
  if (root === null) {
    throw new Error("Quota feed root must be a JSON object.");
  }
  if (root.version !== undefined && root.version !== 1) {
    throw new Error(`Unsupported quota feed version: ${String(root.version)}.`);
  }

  const rootCheckedAt = normalizeResetTime(root.checkedAt ?? root.checked_at ?? root.generatedAt ?? root.read_at ?? root.readAt) ?? checkedAt;
  const parsedNow = Date.parse(checkedAt);
  const effectiveNow = Number.isNaN(parsedNow) ? Date.now() : parsedNow;
  const rootProvRaw = asNonEmptyString(root.provider ?? root.kind);
  const effectiveDefaultProvider =
    rootProvRaw !== undefined ? normalizeProviderKind(rootProvRaw) : defaultProvider;

  if (Array.isArray(root.cards)) {
    return parseUsageDeckCards(root.cards, rootCheckedAt);
  }

  if (Array.isArray(root.accounts)) {
    const out: UsageProviderSnapshot[] = [];
    for (let i = 0; i < root.accounts.length; i += 1) {
      const entry = asRecord(root.accounts[i]);
      if (entry === null) continue;
      const key =
        asNonEmptyString(entry.profileKey ?? entry.profile_key ?? entry.key ?? entry.id ?? entry.label ?? entry.name) ?? `account-${i}`;
      const snap = parseAccountMapEntry(key, entry, rootCheckedAt, effectiveNow, effectiveDefaultProvider);
      if (snap !== null) out.push(snap);
    }
    return out;
  }

  const accountsMap = asRecord(root.accounts);
  if (accountsMap !== null) {
    const out: UsageProviderSnapshot[] = [];
    for (const [accountKey, rawEntry] of Object.entries(accountsMap)) {
      const entry = asRecord(rawEntry);
      if (entry === null) continue;
      const snap = parseAccountMapEntry(accountKey, entry, rootCheckedAt, effectiveNow, effectiveDefaultProvider);
      if (snap !== null) out.push(snap);
    }
    return out;
  }

  if (Array.isArray(root.providers)) {
    const out: UsageProviderSnapshot[] = [];
    for (let i = 0; i < root.providers.length; i += 1) {
      const entry = asRecord(root.providers[i]);
      if (entry === null) continue;
      const rawProv = (asNonEmptyString(entry.provider ?? entry.kind) ?? "").toLowerCase();
      if (rawProv === "openrouter") continue;

      const rawWindows = Array.isArray(entry.windows)
        ? entry.windows
        : Array.isArray(entry.limits)
          ? entry.limits
          : [];
      const provider =
        rawProv !== ""
          ? normalizeProviderKind(rawProv)
          : effectiveDefaultProvider ?? normalizeProviderKind(entry.id);
      const label = asNonEmptyString(entry.label) ?? asNonEmptyString(entry.name) ?? (provider === "custom" ? `Feed ${i + 1}` : provider);
      const id = asNonEmptyString(entry.id) ?? `feed:${slugPart(label)}:${i}`;
      const profileKey = asNonEmptyString(entry.profileKey ?? entry.profile_key ?? entry.key);
      const windows: UsageWindow[] = [];
      for (let w = 0; w < rawWindows.length; w += 1) {
        const parsedWindow = parseFeedWindow(rawWindows[w], id, w, effectiveNow);
        if (parsedWindow !== null) windows.push(parsedWindow);
      }
      const hostId = asNonEmptyString(entry.hostId ?? entry.host_id) ?? "custom-feed";
      const hostLabel = asNonEmptyString(entry.hostLabel ?? entry.host_label) ?? "Custom Feed";
      const account = asNonEmptyString(entry.account ?? entry.email);
      const message = asNonEmptyString(entry.message);
      const cliVersion = asNonEmptyString(entry.cliVersion ?? entry.cli_version);
      const entryCheckedAt = normalizeResetTime(entry.checkedAt ?? entry.checked_at ?? entry.read_at ?? entry.readAt) ?? rootCheckedAt;
      const todayUsd = asFiniteNumber(entry.todayUsd ?? entry.today_usd) ?? undefined;
      const yesterdayUsd = asFiniteNumber(entry.yesterdayUsd ?? entry.yesterday_usd) ?? undefined;
      const thirtyDaysUsd = asFiniteNumber(entry.thirtyDaysUsd ?? entry.thirty_days_usd) ?? undefined;
      const tokens30d = asFiniteNumber(entry.tokens30d ?? entry.tokens_30d) ?? undefined;
      const rawPlan = asNonEmptyString(entry.planLabel ?? entry.plan_label ?? entry.plan);
      const planLabel = rawPlan !== undefined ? formatPlanLabel(rawPlan) : undefined;
      const extraUsageLabel = asNonEmptyString(entry.extraUsageLabel ?? entry.extra_usage_label);
      const rcNum = asFiniteNumber(entry.resetCreditsCount ?? entry.reset_credits_count);
      const resetCreditsCount = rcNum !== null && rcNum >= 0 ? Math.round(rcNum) : undefined;
      const stale = entry.stale === true || undefined;

      out.push(
        makeProviderSnapshot({
          id,
          provider,
          label,
          hostId,
          hostLabel,
          account,
          profileKey,
          checkedAt: entryCheckedAt,
          dataUpdatedAt: entryCheckedAt,
          stale,
          status: normalizeStatus(entry.status, windows.length),
          message,
          cliVersion,
          windows,
          todayUsd,
          yesterdayUsd,
          thirtyDaysUsd,
          tokens30d,
          planLabel,
          extraUsageLabel,
          resetCreditsCount,
          sourceKind: "feed",
        }),
      );
    }
    return out;
  }

  const topWindowsRaw = Array.isArray(root.windows)
    ? root.windows
    : Array.isArray(root.limits)
      ? root.limits
      : null;
  if (topWindowsRaw !== null) {
    const rawProv = (asNonEmptyString(root.provider ?? root.kind) ?? "").toLowerCase();
    if (rawProv === "openrouter") return [];
    const provider = rawProv !== "" ? normalizeProviderKind(rawProv) : effectiveDefaultProvider ?? "custom";
    const label = asNonEmptyString(root.label) ?? asNonEmptyString(root.name) ?? "Custom Quota Feed";
    const id = asNonEmptyString(root.id) ?? "feed:custom";
    const windows: UsageWindow[] = [];
    for (let w = 0; w < topWindowsRaw.length; w += 1) {
      const parsedWindow = parseFeedWindow(topWindowsRaw[w], id, w, effectiveNow);
      if (parsedWindow !== null) windows.push(parsedWindow);
    }
    return [
      makeProviderSnapshot({
        id,
        provider,
        label,
        hostId: asNonEmptyString(root.hostId ?? root.host_id) ?? "custom-feed",
        hostLabel: asNonEmptyString(root.hostLabel ?? root.host_label) ?? "Custom Feed",
        account: asNonEmptyString(root.account ?? root.email),
        profileKey: asNonEmptyString(root.profileKey ?? root.profile_key ?? root.key),
        checkedAt: rootCheckedAt,
        dataUpdatedAt: rootCheckedAt,
        status: normalizeStatus(root.status, windows.length),
        message: asNonEmptyString(root.message),
        cliVersion: asNonEmptyString(root.cliVersion ?? root.cli_version),
        windows,
        sourceKind: "feed",
      }),
    ];
  }

  // Top-level keyed multi-account map (e.g. { "seat-a": { five_hour, weekly, ... }, "seat-b": { ... }, "lanes": { ... } })
  const topLevelAccountEntries: [string, Record<string, unknown>][] = [];
  for (const [key, value] of Object.entries(root)) {
    if (isTopLevelAccountEntry(key, value)) {
      topLevelAccountEntries.push([key, value]);
    }
  }
  if (topLevelAccountEntries.length > 0) {
    const out: UsageProviderSnapshot[] = [];
    for (const [accountKey, entry] of topLevelAccountEntries) {
      const snap = parseAccountMapEntry(accountKey, entry, rootCheckedAt, effectiveNow, effectiveDefaultProvider);
      if (snap !== null) out.push(snap);
    }
    if (out.length > 0) return out;
  }

  throw new Error("Quota feed JSON must contain a cards, accounts, providers, windows, or limits payload.");
}

// --- Probe output parser & host snapshot assembler ---

export interface ParsedProbeAgyExtra {
  readonly profileKey: string;
  readonly label: string;
  readonly mode: "json" | "text" | "missing";
  readonly exitCode: number | null;
  readonly output: string;
}

export interface ParsedProbeCodexLive {
  readonly profileKey: string;
  readonly label: string;
  readonly exitCode: number | null;
  readonly output: string;
}

export interface ParsedProbeCodexTail {
  readonly profileKey: string;
  readonly label: string;
  readonly mtimeEpochSec: number | null;
  readonly jsonl: string;
}

export interface ParsedProbeClaudeQuota {
  readonly profileKey: string;
  readonly label: string;
  readonly exitCode: number | null;
  readonly output: string;
}

export interface RemoteSpendData extends SpendData {
  readonly todayKey: string;
}

export interface ParsedRemoteSpendProfile extends Partial<RemoteSpendData> {
  readonly provider: UsageProviderKind;
  readonly profileKey: string;
  readonly profileLabel: string;
  readonly todayUsd: number;
  readonly yesterdayUsd: number;
  readonly thirtyDaysUsd: number;
  readonly tokens30d: number;
  readonly cacheSavingsUsd?: number;
  readonly daily: readonly UsageProviderDailyPoint[];
}

export interface ParsedProbeCustomCommand {
  readonly id: string;
  readonly label: string;
  readonly provider?: UsageProviderKind;
  readonly exitCode: number | null;
  readonly output: string;
}

export interface ParsedProbeDiscoveredProfile {
  readonly provider: UsageAccountProviderKind;
  readonly kind: "folder" | "parent";
  readonly label: string;
  readonly configDir: string;
  readonly parentDir?: string;
}

export interface ParsedUsageProbe {
  readonly peerSnapshot?: string;
  readonly agyMode: "json" | "text" | "missing";
  readonly agyExitCode: number | null;
  readonly agyOutput: string;
  readonly agyExtras: readonly ParsedProbeAgyExtra[];
  readonly codexLive: readonly ParsedProbeCodexLive[];
  readonly codexTails: readonly ParsedProbeCodexTail[];
  readonly claudeQuotas: readonly ParsedProbeClaudeQuota[];
  readonly remoteSpend: readonly ParsedRemoteSpendProfile[];
  readonly remoteSpendPartial?: UsageScanProgress;
  readonly customCommands: readonly ParsedProbeCustomCommand[];
  readonly discoveredProfiles?: readonly ParsedProbeDiscoveredProfile[];
  readonly cliVersions: Readonly<Record<string, string>>;
}

export function formatCliVersionsSummary(versions: Readonly<Record<string, string>>): string | undefined {
  const order = ["agy", "claude", "codex", "herdr"];
  const parts: string[] = [];
  for (const key of order) {
    const raw = versions[key];
    if (raw === undefined || raw.trim() === "") continue;
    const cleaned = compactCliVersion(key, raw);
    if (cleaned !== "") parts.push(cleaned);
  }
  return parts.length === 0 ? undefined : parts.join(" · ");
}

export function compactCliVersion(binary: string, rawLine: string): string {
  const line = stripAnsi(rawLine).trim();
  if (line === "") return "";
  const match = line.match(/\b(\d+\.\d+\.\d+(?:-[0-9A-Za-z.-]+)?)\b/);
  if (match !== null) return `${binary} ${match[1]!}`;
  return line.toLowerCase().startsWith(binary.toLowerCase()) ? line.slice(0, 40) : `${binary} ${line.slice(0, 32)}`;
}

export interface ParsedRemoteSpendResult {
  readonly profiles: readonly ParsedRemoteSpendProfile[];
  readonly partial?: UsageScanProgress;
}

function remoteSpendData(rec: Record<string, unknown>): RemoteSpendData | undefined {
  if (!Array.isArray(rec.tokenBuckets) || !rec.tokenBuckets.length || rec.tokenBuckets.length > 2000 || !prices.validData(rec)) return undefined;
  const days = new Set(rec.tokenBuckets.map((b) => b.day));
  if (days.size > 30) return undefined;
  const now = new Date();
  const todayKey = prices.validDay(rec.todayKey) ? rec.todayKey : utcDayKey(Date.UTC(now.getFullYear(), now.getMonth(), now.getDate()));
  return { todayKey, tokenBuckets: rec.tokenBuckets, ...(rec.reported ? { reported: rec.reported } : {}) };
}

export function repriceRemoteProvider(p: UsageProviderSnapshot, pricing: PricingCatalogV1): UsageProviderSnapshot {
  const data = p.remoteSpendData;
  if (!data || !prices.validDay(data.todayKey) || !prices.validData(data) || data.tokenBuckets.length > 2000) return p;
  const { daily, ...totals } = prices.summarize(data, p.provider, pricing, data.todayKey);
  return { ...p, ...totals, dailyTrend: daily };
}

function parseSpendProfile(rec: Record<string, unknown>, pricing: PricingCatalogV1): ParsedRemoteSpendProfile | null {
  const rawProv = (asNonEmptyString(rec.provider) ?? "").toLowerCase();
  if (rawProv === "openrouter") return null;
  const provider = normalizeProviderKind(rawProv);
  const profileKey = asNonEmptyString(rec.profileKey) ?? "default";
  const profileLabel = asNonEmptyString(rec.profileLabel) ?? providerDisplayName(provider);
  const todayUsd = roundUsd(asFiniteNumber(rec.todayUsd) ?? 0);
  const yesterdayUsd = roundUsd(asFiniteNumber(rec.yesterdayUsd) ?? 0);
  const thirtyDaysUsd = roundUsd(asFiniteNumber(rec.thirtyDaysUsd) ?? 0);
  const tokens30d = Math.round(asFiniteNumber(rec.tokens30d) ?? 0);
  const cacheSavingsUsd = roundUsd(asFiniteNumber(rec.cacheSavingsUsd) ?? 0);
  const daily: UsageProviderDailyPoint[] = [];
  if (Array.isArray(rec.daily)) {
    for (const dItem of rec.daily) {
      const dRec = asRecord(dItem);
      if (dRec === null) continue;
      const date = asNonEmptyString(dRec.date);
      if (date === undefined || !/^\d{4}-\d{2}-\d{2}$/.test(date)) continue;
      daily.push({
        date,
        costUsd: roundUsd(asFiniteNumber(dRec.costUsd) ?? 0),
        tokens: Math.round(asFiniteNumber(dRec.tokens) ?? 0),
      });
    }
    daily.sort((a, b) => (a.date < b.date ? -1 : a.date > b.date ? 1 : 0));
  }
  const data = remoteSpendData(rec);
  if (data) {
    return { provider, profileKey, profileLabel, ...data, ...prices.summarize(data, provider, pricing, data.todayKey) };
  }
  const todayKey = prices.validDay(rec.todayKey) ? rec.todayKey : undefined;
  const reported =
    Array.isArray(rec.reported) && rec.reported.length > 0 && prices.validData({ tokenBuckets: [], reported: rec.reported })
      ? (rec.reported as ReportedSpend[])
      : undefined;
  return {
    provider,
    profileKey,
    profileLabel,
    todayUsd,
    yesterdayUsd,
    thirtyDaysUsd,
    tokens30d,
    ...(cacheSavingsUsd > 0 ? { cacheSavingsUsd } : {}),
    daily: daily.slice(-30),
    ...(todayKey === undefined ? {} : { todayKey }),
    ...(reported === undefined ? {} : { reported }),
  };
}

export function parseRemoteSpendJson(raw: string, pricing = bundledPricing): ParsedRemoteSpendResult {
  let root: Record<string, unknown> | null = null;
  for (const candidate of extractJsonObjectCandidates(raw)) {
    let parsed: unknown;
    try {
      parsed = JSON.parse(candidate);
    } catch {
      continue;
    }
    const rec = asRecord(stripCredentialKeys(parsed));
    if (rec !== null && Array.isArray(rec.profiles)) {
      root = rec;
      break;
    }
  }
  if (root === null || !Array.isArray(root.profiles)) return { profiles: [] };

  let partial: UsageScanProgress | undefined;
  const rawPartial = asRecord(root.partial);
  if (rawPartial !== null) {
    const filesDone = asFiniteNumber(rawPartial.filesDone);
    const filesTotal = asFiniteNumber(rawPartial.filesTotal);
    if (filesDone !== null && filesTotal !== null && filesTotal > 0 && filesDone < filesTotal) {
      partial = { filesDone: Math.max(0, Math.round(filesDone)), filesTotal: Math.max(1, Math.round(filesTotal)) };
    }
  }

  const out: ParsedRemoteSpendProfile[] = [];
  for (const item of root.profiles) {
    const rec = asRecord(item);
    if (rec === null) continue;
    const parsedProfile = parseSpendProfile(rec, pricing);
    if (parsedProfile !== null) out.push(parsedProfile);
  }
  return {
    profiles: out,
    ...(partial === undefined ? {} : { partial }),
  };
}

export function parseUsageProbeOutput(raw: string, token: string, pricing = bundledPricing): ParsedUsageProbe | null {
  let m: UsageProbeMarkers;
  try {
    m = usageProbeMarkers(token);
  } catch {
    return null;
  }
  const lines = raw.split(/\r?\n/);
  const beginIdx = lines.indexOf(m.begin);
  const endIdx = lines.lastIndexOf(m.end);
  if (beginIdx < 0 || endIdx <= beginIdx) return null;

  const body = lines.slice(beginIdx + 1, endIdx);
  const peerSnapshotLines: string[] = [];
  let agyMode: "json" | "text" | "missing" = "missing";
  let agyExitCode: number | null = null;
  const agyLines: string[] = [];
  const agyExtras: ParsedProbeAgyExtra[] = [];
  const codexLive: ParsedProbeCodexLive[] = [];
  const codexTails: ParsedProbeCodexTail[] = [];
  const claudeQuotas: ParsedProbeClaudeQuota[] = [];
  const remoteSpendLines: string[] = [];
  const customCommands: ParsedProbeCustomCommand[] = [];
  const discoveredProfiles: ParsedProbeDiscoveredProfile[] = [];
  const seenDiscovered = new Set<string>();
  const cliVersions: Record<string, string> = {};

  type ActiveSection =
    | { kind: "peerSnapshot" }
    | { kind: "agy" }
    | { kind: "agyExtra"; profileKey: string; label: string; mode: "json" | "text" | "missing"; exitCode: number | null; lines: string[] }
    | { kind: "codexLive"; profileKey: string; label: string; exitCode: number | null; lines: string[] }
    | { kind: "codexTail"; profileKey: string; label: string; mtimeEpochSec: number | null; lines: string[] }
    | { kind: "claudeQuota"; profileKey: string; label: string; exitCode: number | null; lines: string[] }
    | { kind: "remoteSpend" }
    | { kind: "customCmd"; id: string; label: string; provider?: UsageProviderKind; exitCode: number | null; lines: string[] }
    | { kind: "discover" }
    | { kind: "versions" };

  let current: ActiveSection = { kind: "agy" };

  const flushSection = (): void => {
    if (current.kind === "agyExtra") {
      agyExtras.push({
        profileKey: current.profileKey,
        label: current.label,
        mode: current.mode,
        exitCode: current.exitCode,
        output: current.lines.join("\n").trim(),
      });
    } else if (current.kind === "codexLive") {
      codexLive.push({
        profileKey: current.profileKey,
        label: current.label,
        exitCode: current.exitCode,
        output: current.lines.join("\n").trim(),
      });
    } else if (current.kind === "codexTail") {
      codexTails.push({
        profileKey: current.profileKey,
        label: current.label,
        mtimeEpochSec: current.mtimeEpochSec,
        jsonl: current.lines.join("\n").trim(),
      });
    } else if (current.kind === "claudeQuota") {
      claudeQuotas.push({
        profileKey: current.profileKey,
        label: current.label,
        exitCode: current.exitCode,
        output: current.lines.join("\n").trim(),
      });
    } else if (current.kind === "customCmd") {
      customCommands.push({
        id: current.id,
        label: current.label,
        ...(current.provider === undefined ? {} : { provider: current.provider }),
        exitCode: current.exitCode,
        output: current.lines.join("\n").trim(),
      });
    }
  };

  for (const line of body) {
    if (line === m.peerSnapshot) {
      flushSection();
      current = { kind: "peerSnapshot" };
      continue;
    }
    if (line.startsWith(`${m.agyMode} `)) {
      if (current.kind === "peerSnapshot") {
        current = { kind: "agy" };
      }
      const modeVal = line.slice(m.agyMode.length + 1).trim();
      if (modeVal === "json" || modeVal === "text" || modeVal === "missing") agyMode = modeVal;
      continue;
    }
    if (line.startsWith(`${m.agyExit} `)) {
      if (current.kind === "peerSnapshot") {
        current = { kind: "agy" };
      }
      const parsedCode = Number(line.slice(m.agyExit.length + 1).trim());
      if (Number.isInteger(parsedCode)) agyExitCode = parsedCode;
      continue;
    }
    if (line.startsWith(`${m.agyExtra} `)) {
      flushSection();
      const parts = line.slice(m.agyExtra.length + 1).split("\t");
      const modeVal = parts[2]?.trim();
      const exitNum = Number(parts[3]?.trim());
      current = {
        kind: "agyExtra",
        profileKey: parts[0]?.trim() || "extra",
        label: parts[1]?.trim() || "Antigravity",
        mode: modeVal === "json" || modeVal === "text" || modeVal === "missing" ? modeVal : "text",
        exitCode: Number.isInteger(exitNum) ? exitNum : null,
        lines: [],
      };
      continue;
    }
    if (line.startsWith(`${m.codexLive} `)) {
      flushSection();
      const parts = line.slice(m.codexLive.length + 1).split("\t");
      const exitNum = Number(parts[2]?.trim());
      current = {
        kind: "codexLive",
        profileKey: parts[0]?.trim() || "default",
        label: parts[1]?.trim() || "Codex",
        exitCode: Number.isInteger(exitNum) ? exitNum : null,
        lines: [],
      };
      continue;
    }
    if (line.startsWith(`${m.codexTail} `)) {
      flushSection();
      const parts = line.slice(m.codexTail.length + 1).split("\t");
      const mtimeNum = Number(parts[2]?.trim());
      current = {
        kind: "codexTail",
        profileKey: parts[0]?.trim() || "default",
        label: parts[1]?.trim() || "Codex",
        mtimeEpochSec: Number.isFinite(mtimeNum) && mtimeNum > 0 ? mtimeNum : null,
        lines: [],
      };
      continue;
    }
    if (line.startsWith(`${m.claudeQuota} `)) {
      flushSection();
      const parts = line.slice(m.claudeQuota.length + 1).split("\t");
      const exitNum = Number(parts[2]?.trim());
      current = {
        kind: "claudeQuota",
        profileKey: parts[0]?.trim() || "default",
        label: parts[1]?.trim() || "Claude",
        exitCode: Number.isInteger(exitNum) ? exitNum : null,
        lines: [],
      };
      continue;
    }
    if (line === m.remoteSpend) {
      flushSection();
      current = { kind: "remoteSpend" };
      continue;
    }
    if (line.startsWith(`${m.customCmd} `)) {
      flushSection();
      const parts = line.slice(m.customCmd.length + 1).split("\t");
      const provStr = parts[2]?.trim();
      const exitNum = Number(parts[3]?.trim());
      current = {
        kind: "customCmd",
        id: parts[0]?.trim() || `cmd-${customCommands.length}`,
        label: parts[1]?.trim() || "Custom Command",
        ...(provStr ? { provider: normalizeProviderKind(provStr) } : {}),
        exitCode: Number.isInteger(exitNum) ? exitNum : null,
        lines: [],
      };
      continue;
    }
    if (line === m.discover) {
      flushSection();
      current = { kind: "discover" };
      continue;
    }
    if (line === m.versions) {
      flushSection();
      current = { kind: "versions" };
      continue;
    }

    if (current.kind === "peerSnapshot") {
      peerSnapshotLines.push(line);
    } else if (current.kind === "agy") {
      agyLines.push(line);
    } else if (current.kind === "remoteSpend") {
      remoteSpendLines.push(line);
    } else if (current.kind === "discover") {
      const parts = line.split("\t");
      const rawProv = parts[0]?.trim() ?? "";
      const rawKind = parts[1]?.trim() ?? "";
      const rawLabel = parts[2]?.trim() ?? "";
      const rawDir = parts[3]?.trim() ?? "";
      const rawParent = parts[4]?.trim() ?? "";
      if (isAccountProviderKind(rawProv) && rawLabel !== "" && isSafeProfileDir(rawDir)) {
        const dedupKey = `${rawProv}::${rawDir}`;
        if (!seenDiscovered.has(dedupKey)) {
          seenDiscovered.add(dedupKey);
          discoveredProfiles.push({
            provider: rawProv,
            kind: rawKind === "parent" ? "parent" : "folder",
            label: rawLabel.slice(0, 80),
            configDir: rawDir,
            ...(rawParent !== "" && isSafeProfileDir(rawParent) ? { parentDir: rawParent } : {}),
          });
        }
      }
    } else if (current.kind === "versions") {
      const eq = line.indexOf("=");
      if (eq > 0) {
        const key = line.slice(0, eq).trim();
        const val = line.slice(eq + 1).trim();
        if (key !== "" && val !== "") cliVersions[key] = val;
      }
    } else {
      current.lines.push(line);
    }
  }
  flushSection();

  const spendParsed = remoteSpendLines.length > 0 ? parseRemoteSpendJson(remoteSpendLines.join("\n"), pricing) : { profiles: [] };
  const peerSnapshotText = peerSnapshotLines.join("\n").trim();

  return {
    ...(peerSnapshotText === "" ? {} : { peerSnapshot: peerSnapshotText }),
    agyMode,
    agyExitCode,
    agyOutput: agyLines.join("\n").trim(),
    agyExtras,
    codexLive,
    codexTails,
    claudeQuotas,
    remoteSpend: spendParsed.profiles,
    ...(spendParsed.partial === undefined ? {} : { remoteSpendPartial: spendParsed.partial }),
    customCommands,
    ...(discoveredProfiles.length > 0 ? { discoveredProfiles } : {}),
    cliVersions,
  };
}

const VALID_PROVIDER_STATUSES = new Set<UsageProviderStatus>(["ok", "unavailable", "error"]);
const VALID_SOURCE_KINDS = new Set<UsageProviderSourceKind>([
  "cli",
  "transcript",
  "claude-headless",
  "remote-spend",
  "custom-cmd",
  "usagedeck",
  "feed",
  "local-spend",
  "peer-host",
]);

function parsePeerSpendResult(raw: unknown, pricing: PricingCatalogV1 = bundledPricing): UsageSpendResult | undefined {
  const rec = asRecord(raw);
  if (rec === null) return undefined;
  const profiles: ParsedRemoteSpendProfile[] = [];
  if (Array.isArray(rec.profiles)) {
    for (const item of rec.profiles) {
      const pRec = asRecord(item);
      if (pRec === null) continue;
      const parsedProfile = parseSpendProfile(pRec, pricing);
      if (parsedProfile !== null) profiles.push(parsedProfile);
    }
  }

  let partial: UsageScanProgress | undefined;
  const rawPartial = asRecord(rec.partial);
  if (rawPartial !== null) {
    const filesDone = asFiniteNumber(rawPartial.filesDone);
    const filesTotal = asFiniteNumber(rawPartial.filesTotal);
    if (filesDone !== null && filesTotal !== null && filesTotal > 0 && filesDone < filesTotal) {
      partial = { filesDone: Math.max(0, Math.round(filesDone)), filesTotal: Math.max(1, Math.round(filesTotal)) };
    }
  }

  const dailyTrend: UsageDailyCostPoint[] = [];
  if (Array.isArray(rec.dailyTrend)) {
    for (const pt of rec.dailyTrend) {
      const ptRec = asRecord(pt);
      if (ptRec === null) continue;
      const date = asNonEmptyString(ptRec.date);
      if (date === undefined || !/^\d{4}-\d{2}-\d{2}$/.test(date)) continue;
      const byProvider = emptyProviderCostMap();
      const rawBy = asRecord(ptRec.byProvider);
      if (rawBy !== null) {
        for (const kind of usageProviderKinds) {
          const val = asFiniteNumber(rawBy[kind]);
          if (val !== null && val > 0) byProvider[kind] = roundUsd(val);
        }
      }
      dailyTrend.push({
        date,
        totalUsd: roundUsd(asFiniteNumber(ptRec.totalUsd) ?? 0),
        totalTokens: Math.max(0, Math.round(asFiniteNumber(ptRec.totalTokens) ?? 0)),
        byProvider,
      });
    }
    dailyTrend.sort((a, b) => (a.date < b.date ? -1 : a.date > b.date ? 1 : 0));
  }

  const total30dUsd = asFiniteNumber(rec.total30dUsd);
  const todayUsd = asFiniteNumber(rec.todayUsd);
  const yesterdayUsd = asFiniteNumber(rec.yesterdayUsd);
  const totalTokens30d = asFiniteNumber(rec.totalTokens30d);
  const cacheSavingsUsd = asFiniteNumber(rec.cacheSavingsUsd);

  return {
    profiles,
    ...(total30dUsd === null ? {} : { total30dUsd: roundUsd(total30dUsd) }),
    ...(todayUsd === null ? {} : { todayUsd: roundUsd(todayUsd) }),
    ...(yesterdayUsd === null ? {} : { yesterdayUsd: roundUsd(yesterdayUsd) }),
    ...(totalTokens30d === null ? {} : { totalTokens30d: Math.max(0, Math.round(totalTokens30d)) }),
    ...(cacheSavingsUsd === null || cacheSavingsUsd <= 0 ? {} : { cacheSavingsUsd: roundUsd(cacheSavingsUsd) }),
    ...(dailyTrend.length > 0 ? { dailyTrend: dailyTrend.slice(-30) } : {}),
    ...(partial === undefined ? {} : { partial }),
  };
}

function parsePeerWindow(raw: unknown, fallbackPrefix: string, index: number): UsageWindow | null {
  const rec = asRecord(raw);
  if (rec === null) return null;
  const remaining = asFiniteNumber(rec.remainingPercent);
  const used = asFiniteNumber(rec.usedPercent);
  if (remaining === null && used === null) return null;
  const resolvedRemaining = clampPercent(remaining ?? 100 - (used ?? 0));
  const resolvedUsed = clampPercent(used ?? 100 - resolvedRemaining);
  const label = asNonEmptyString(rec.label) ?? `Window ${index + 1}`;
  const kind = normalizeWindowKind(rec.windowKind, label);
  const paceRaw = asNonEmptyString(rec.paceStatus);
  const paceStatus: UsageWindowPaceStatus | undefined =
    paceRaw === "cap_before_reset" || paceRaw === "reset_before_cap" ? paceRaw : undefined;
  const elapsedRaw = asFiniteNumber(rec.elapsedFraction);
  const history = parsePeerWindowHistory(rec.history);
  const explicitMinutes = asFiniteNumber(rec.windowMinutes ?? rec.window_minutes);
  const windowMinutes =
    explicitMinutes !== null && explicitMinutes > 0 ? explicitMinutes : defaultWindowMinutesForKind(kind);
  const resetsAt = normalizeResetTime(rec.resetsAt ?? rec.resets_at ?? rec.resetTime ?? rec.reset_time);
  return {
    id: asNonEmptyString(rec.id) ?? `${fallbackPrefix}-w-${index}`,
    label,
    ...(asNonEmptyString(rec.group) === undefined ? {} : { group: asNonEmptyString(rec.group) }),
    windowKind: kind,
    remainingPercent: resolvedRemaining,
    usedPercent: resolvedUsed,
    ...(resetsAt === undefined ? {} : { resetsAt }),
    ...(windowMinutes === undefined ? {} : { windowMinutes }),
    ...(elapsedRaw === null ? {} : { elapsedFraction: Math.max(0, Math.min(1, elapsedRaw)) }),
    ...(paceStatus === undefined ? {} : { paceStatus }),
    ...(asNonEmptyString(rec.paceLabel) === undefined ? {} : { paceLabel: asNonEmptyString(rec.paceLabel) }),
    ...(history.length === 0 ? {} : { history }),
  };
}

/** A peer window's readings: valid timestamps and finite percents only, oldest first, at most usageWindowHistoryMax. */
function parsePeerWindowHistory(raw: unknown): UsageWindowSample[] {
  if (!Array.isArray(raw)) return [];
  const byMs = new Map<number, number>();
  for (const item of raw.slice(-usageWindowHistoryMax * 4)) {
    const rec = asRecord(item);
    if (rec === null || typeof rec.capturedAt !== "string") continue;
    const ms = Date.parse(rec.capturedAt);
    const used = asFiniteNumber(rec.usedPercent);
    if (!Number.isFinite(ms) || ms <= 0 || used === null) continue;
    byMs.set(ms, clampPercent(used));
  }
  return [...byMs.entries()]
    .sort(([a], [b]) => a - b)
    .slice(-usageWindowHistoryMax)
    .map(([ms, usedPercent]) => ({ capturedAt: new Date(ms).toISOString(), usedPercent }));
}

/**
 * Parses and sanitizes a peer host snapshot (`usage-host-snapshot-v1.json`) read over SSH:
 * rejects invalid JSON or non-v1 schemas, strips credential keys recursively, drops OpenRouter,
 * remaps hostId/hostName, normalizes ids deterministically while preserving profileKey, and
 * evaluates freshness against `usagePeerFreshMaxAgeMs` / `refreshMinutes`.
 */
export function parsePeerHostSnapshot(
  rawJson: string,
  targetHostId: string,
  targetHostName: string,
  nowMs: number,
  refreshMinutes?: number,
  pricing: PricingCatalogV1 = bundledPricing,
): ParsedPeerHostSnapshot | null {
  const trimmed = rawJson.trim();
  if (trimmed === "") return null;
  let parsed: unknown;
  try {
    parsed = JSON.parse(trimmed);
  } catch {
    return null;
  }
  const root = asRecord(stripCredentialKeys(parsed));
  if (root === null) return null;
  if (root.schemaVersion !== 1) return null;
  const writtenAt = asNonEmptyString(root.writtenAt);
  if (writtenAt === undefined) return null;
  const writtenMs = Date.parse(writtenAt);
  if (!Number.isFinite(writtenMs)) return null;
  if (!Array.isArray(root.providers)) return null;

  const ageMs = nowMs - writtenMs;
  const freshWindowMs = usagePeerFreshWindowMs(refreshMinutes);
  const isFresh = Number.isFinite(ageMs) && ageMs >= -60_000 && ageMs <= freshWindowMs;
  const isUsableFallback = Number.isFinite(ageMs) && ageMs >= -60_000 && ageMs <= usageStaleThresholdMs;

  const seenIds = new Set<string>();
  const providers: UsageProviderSnapshot[] = [];

  for (let i = 0; i < root.providers.length; i += 1) {
    const rec = asRecord(root.providers[i]);
    if (rec === null) continue;
    const rawProv = (asNonEmptyString(rec.provider) ?? "").toLowerCase();
    if (rawProv === "" || rawProv === "openrouter") continue;
    const provider = normalizeProviderKind(rawProv);
    const label = asNonEmptyString(rec.label) ?? providerDisplayName(provider);
    const profileKey = asNonEmptyString(rec.profileKey);
    const oldHostId = asNonEmptyString(rec.hostId);
    const rawId = asNonEmptyString(rec.id);

    const windows: UsageWindow[] = [];
    if (Array.isArray(rec.windows)) {
      for (let w = 0; w < rec.windows.length; w += 1) {
        const win = parsePeerWindow(rec.windows[w], `${provider}-${i}`, w);
        if (win !== null) windows.push(win);
      }
    }

    const rawStatus = asNonEmptyString(rec.status) as UsageProviderStatus | undefined;
    const status: UsageProviderStatus = rawStatus !== undefined && VALID_PROVIDER_STATUSES.has(rawStatus) ? rawStatus : "ok";
    const rawSourceKind = asNonEmptyString(rec.sourceKind) as UsageProviderSourceKind | undefined;
    const sourceKind: UsageProviderSourceKind =
      rawSourceKind !== undefined && VALID_SOURCE_KINDS.has(rawSourceKind) ? rawSourceKind : "peer-host";

    const todayUsd = asFiniteNumber(rec.todayUsd) ?? undefined;
    const yesterdayUsd = asFiniteNumber(rec.yesterdayUsd) ?? undefined;
    const thirtyDaysUsd = asFiniteNumber(rec.thirtyDaysUsd) ?? undefined;
    const tokens30d = asFiniteNumber(rec.tokens30d);
    const cacheSavingsUsd = asFiniteNumber(rec.cacheSavingsUsd);

    let baseId: string;
    if (profileKey !== undefined && profileKey !== "default") {
      baseId = `${targetHostId}:${provider}:${profileKey}`;
    } else if (profileKey === "default") {
      const isSpendOnly =
        windows.length === 0 &&
        (todayUsd !== undefined || thirtyDaysUsd !== undefined) &&
        (sourceKind === "local-spend" || sourceKind === "remote-spend");
      baseId = isSpendOnly ? `${targetHostId}:${provider}:spend` : `${targetHostId}:${provider}`;
    } else if (rawId !== undefined) {
      if (oldHostId !== undefined && rawId.startsWith(`${oldHostId}:`)) {
        baseId = `${targetHostId}:${rawId.slice(oldHostId.length + 1)}`;
      } else if (rawId.startsWith("this-mac:")) {
        baseId = `${targetHostId}:${rawId.slice("this-mac:".length)}`;
      } else {
        baseId = `${targetHostId}:${rawId}`;
      }
    } else {
      baseId = `${targetHostId}:${provider}:${i}`;
    }

    let finalId = baseId;
    let suffix = 1;
    while (seenIds.has(finalId)) {
      finalId = `${baseId}:${suffix}`;
      suffix += 1;
    }
    seenIds.add(finalId);

    const dailyTrend: UsageProviderDailyPoint[] = [];
    if (Array.isArray(rec.dailyTrend)) {
      for (const pt of rec.dailyTrend) {
        const ptRec = asRecord(pt);
        if (ptRec === null) continue;
        const date = asNonEmptyString(ptRec.date);
        if (date === undefined || !/^\d{4}-\d{2}-\d{2}$/.test(date)) continue;
        dailyTrend.push({
          date,
          costUsd: roundUsd(asFiniteNumber(ptRec.costUsd) ?? 0),
          tokens: Math.max(0, Math.round(asFiniteNumber(ptRec.tokens) ?? 0)),
        });
      }
      dailyTrend.sort((a, b) => (a.date < b.date ? -1 : a.date > b.date ? 1 : 0));
    }

    const detailRows: UsageDetailRow[] = [];
    if (Array.isArray(rec.detailRows)) {
      for (const row of rec.detailRows) {
        const rRec = asRecord(row);
        if (rRec === null) continue;
        const rLabel = asNonEmptyString(rRec.label);
        const rValue = asNonEmptyString(rRec.value);
        if (rLabel !== undefined && rValue !== undefined) {
          detailRows.push({ label: rLabel, value: rValue });
        }
      }
    }

    const checkedAt = asNonEmptyString(rec.checkedAt) ?? writtenAt;
    const dataUpdatedAt = asNonEmptyString(rec.dataUpdatedAt) ?? checkedAt;
    const dataMs = Date.parse(dataUpdatedAt);
    const isStale = rec.stale === true || (Number.isFinite(dataMs) && nowMs - dataMs > usageStaleThresholdMs);

    const rawRemoteData = asRecord(rec.remoteSpendData);
    const parsedRemoteData = rawRemoteData !== null ? remoteSpendData(rawRemoteData) : undefined;
    const card = makeProviderSnapshot({
      id: finalId,
      provider,
      label,
      hostId: targetHostId,
      hostLabel: targetHostName,
      account: asNonEmptyString(rec.account),
      accountEmail: extractNormalizedEmail(asNonEmptyString(rec.accountEmail ?? rec.account)),
      accountId: asNonEmptyString(rec.accountId),
      profileFingerprint: asNonEmptyString(rec.profileFingerprint),
      profileKey,
      checkedAt,
      dataUpdatedAt,
      stale: isStale ? true : undefined,
      status,
      message: asNonEmptyString(rec.message),
      cliVersion: asNonEmptyString(rec.cliVersion),
      windows: provider === "agy" ? sortUsageWindows(windows) : windows,
      todayUsd: todayUsd === undefined ? undefined : roundUsd(todayUsd),
      yesterdayUsd: yesterdayUsd === undefined ? undefined : roundUsd(yesterdayUsd),
      thirtyDaysUsd: thirtyDaysUsd === undefined ? undefined : roundUsd(thirtyDaysUsd),
      tokens30d: tokens30d === null ? undefined : Math.max(0, Math.round(tokens30d)),
      cacheSavingsUsd: cacheSavingsUsd === null || cacheSavingsUsd <= 0 ? undefined : roundUsd(cacheSavingsUsd),
      dailyTrend: dailyTrend.length > 0 ? dailyTrend.slice(-30) : undefined,
      remoteSpendData: parsedRemoteData,
      planLabel: asNonEmptyString(rec.planLabel),
      extraUsageLabel: asNonEmptyString(rec.extraUsageLabel),
      resetCreditsCount: asFiniteNumber(rec.resetCreditsCount) ?? undefined,
      detailRows: detailRows.length > 0 ? detailRows : undefined,
      sourceKind,
    });
    providers.push(parsedRemoteData !== undefined ? repriceRemoteProvider(card, pricing) : card);
  }

  const hostSpend = parsePeerSpendResult(root.hostSpend, pricing);
  let providerErrors: Partial<Record<UsageProviderKind, string>> | undefined;
  const rawErrors = asRecord(root.providerErrors);
  if (rawErrors !== null) {
    const cleanedErrors: Partial<Record<UsageProviderKind, string>> = {};
    for (const [k, v] of Object.entries(rawErrors)) {
      if (k.toLowerCase() === "openrouter") continue;
      const msg = asNonEmptyString(v);
      if (msg === undefined) continue;
      cleanedErrors[normalizeProviderKind(k)] = msg;
    }
    if (Object.keys(cleanedErrors).length > 0) providerErrors = cleanedErrors;
  }

  const hostLabel = asNonEmptyString(root.hostLabel);

  return {
    schemaVersion: 1,
    writtenAt,
    ...(hostLabel === undefined ? {} : { hostLabel }),
    ageMs,
    isFresh,
    isUsableFallback,
    providers,
    ...(hostSpend === undefined ? {} : { hostSpend }),
    ...(providerErrors === undefined ? {} : { providerErrors }),
  };
}

function mergeSpendProfilesIntoHostProviders(
  providers: UsageProviderSnapshot[],
  spendProfiles: readonly ParsedRemoteSpendProfile[],
  ctx: { readonly hostId: string; readonly hostLabel: string; readonly checkedAt: string },
  prefs: Pick<UsageDeckPrefs, "enabledProviders">,
  sourceKind: UsageProviderSourceKind,
  options?: { readonly replaceMatchingSpend?: boolean; readonly preferDirect?: boolean },
): boolean {
  let appliedAny = false;
  for (const spend of spendProfiles) {
    if (prefs.enabledProviders[spend.provider] === false) continue;
    if (spend.todayUsd <= 0 && spend.yesterdayUsd <= 0 && spend.thirtyDaysUsd <= 0 && spend.tokens30d <= 0) continue;

    const remoteSpendData =
      spend.tokenBuckets && spend.tokenBuckets.length > 0 && spend.todayKey
        ? { tokenBuckets: spend.tokenBuckets, todayKey: spend.todayKey, ...(spend.reported ? { reported: spend.reported } : {}) }
        : undefined;

    // If a card for (hostId, provider, profileKey) ALREADY has spend attached, never add
    // peer + direct dollars together. A complete direct spend record replaces peer spend
    // as a unit; peer buckets only upgrade dollar-only peer cards.
    const spendCardIdx = providers.findIndex(
      (p) =>
        p.hostId === ctx.hostId &&
        p.provider === spend.provider &&
        (p.profileKey ?? "default") === spend.profileKey &&
        (p.thirtyDaysUsd !== undefined || p.todayUsd !== undefined || p.yesterdayUsd !== undefined || p.tokens30d !== undefined),
    );
    if (spendCardIdx >= 0) {
      const existing = providers[spendCardIdx]!;
      const canReplace =
        options?.replaceMatchingSpend === true &&
        (options.preferDirect === true || (remoteSpendData !== undefined && existing.remoteSpendData === undefined));
      if (canReplace) {
        const {
          todayUsd: _oldToday,
          yesterdayUsd: _oldYesterday,
          thirtyDaysUsd: _oldThirty,
          tokens30d: _oldTokens,
          cacheSavingsUsd: _oldSavings,
          dailyTrend: _oldTrend,
          remoteSpendData: _oldRemote,
          ...restExisting
        } = existing;
        providers[spendCardIdx] = {
          ...restExisting,
          ...(remoteSpendData === undefined ? {} : { remoteSpendData }),
          todayUsd: spend.todayUsd,
          yesterdayUsd: spend.yesterdayUsd,
          thirtyDaysUsd: spend.thirtyDaysUsd,
          tokens30d: spend.tokens30d,
          ...(spend.cacheSavingsUsd !== undefined && spend.cacheSavingsUsd > 0 ? { cacheSavingsUsd: spend.cacheSavingsUsd } : {}),
          ...(spend.daily.length > 0 ? { dailyTrend: spend.daily } : {}),
        };
        appliedAny = true;
      }
      continue;
    }

    const matchIdx = providers.findIndex(
      (p) =>
        p.hostId === ctx.hostId &&
        p.provider === spend.provider &&
        (p.profileKey ?? "default") === spend.profileKey &&
        p.thirtyDaysUsd === undefined,
    );

    if (matchIdx >= 0) {
      const existing = providers[matchIdx]!;
      let nextStatus = existing.status === "unavailable" ? "ok" : existing.status;
      let nextMessage = existing.message;
      if (existing.provider === "claude" && existing.windows.length === 0 && existing.status !== "ok") {
        nextStatus = "ok";
        if (nextMessage !== undefined && /keychain|security unlock/i.test(nextMessage)) {
          nextMessage = "Live quota unavailable (macOS Keychain locked over SSH)";
        } else if (
          nextMessage !== undefined &&
          !nextMessage.toLowerCase().startsWith("live quota unavailable") &&
          !nextMessage.toLowerCase().startsWith("not signed in")
        ) {
          nextMessage = `Live quota unavailable (${nextMessage})`;
        } else if (nextMessage === undefined) {
          nextMessage = "Live quota unavailable";
        }
      }
      providers[matchIdx] = {
        ...existing,
        ...(remoteSpendData ? { remoteSpendData } : {}),
        status: nextStatus,
        ...(nextMessage === undefined ? {} : { message: nextMessage }),
        todayUsd: spend.todayUsd,
        yesterdayUsd: spend.yesterdayUsd,
        thirtyDaysUsd: spend.thirtyDaysUsd,
        tokens30d: spend.tokens30d,
        ...(spend.cacheSavingsUsd === undefined ? {} : { cacheSavingsUsd: spend.cacheSavingsUsd }),
        ...(spend.daily.length > 0 ? { dailyTrend: spend.daily } : {}),
      };
      appliedAny = true;
    } else {
      const id =
        spend.profileKey === "default"
          ? `${ctx.hostId}:${spend.provider}:spend`
          : `${ctx.hostId}:${spend.provider}:${spend.profileKey}`;
      providers.push(
        makeProviderSnapshot({
          id,
          provider: spend.provider,
          label: spend.profileLabel || providerDisplayName(spend.provider),
          hostId: ctx.hostId,
          hostLabel: ctx.hostLabel,
          profileKey: spend.profileKey,
          checkedAt: ctx.checkedAt,
          dataUpdatedAt: ctx.checkedAt,
          status: "ok",
          windows: [],
          todayUsd: spend.todayUsd,
          yesterdayUsd: spend.yesterdayUsd,
          thirtyDaysUsd: spend.thirtyDaysUsd,
          tokens30d: spend.tokens30d,
          cacheSavingsUsd: spend.cacheSavingsUsd,
          ...(spend.daily.length > 0 ? { dailyTrend: spend.daily } : {}),
          sourceKind,
          remoteSpendData,
        }),
      );
      appliedAny = true;
    }
  }
  return appliedAny;
}

function hasCardSpendValues(card: UsageProviderSnapshot): boolean {
  return (
    card.todayUsd !== undefined ||
    card.yesterdayUsd !== undefined ||
    card.thirtyDaysUsd !== undefined ||
    card.tokens30d !== undefined
  );
}

function selectSpendFields(
  direct: UsageProviderSnapshot,
  peer: UsageProviderSnapshot,
  directSpendIsPartial: boolean,
  peerSpendIsComplete: boolean,
): Pick<
  UsageProviderSnapshot,
  "todayUsd" | "yesterdayUsd" | "thirtyDaysUsd" | "tokens30d" | "cacheSavingsUsd" | "dailyTrend" | "remoteSpendData"
> {
  const directHasSpend = hasCardSpendValues(direct);
  const peerHasSpend = hasCardSpendValues(peer);
  const useDirect = directHasSpend && (!directSpendIsPartial || !peerHasSpend || !peerSpendIsComplete);
  const chosen = useDirect ? direct : peerHasSpend ? peer : direct;
  return {
    todayUsd: chosen.todayUsd,
    yesterdayUsd: chosen.yesterdayUsd,
    thirtyDaysUsd: chosen.thirtyDaysUsd,
    tokens30d: chosen.tokens30d,
    cacheSavingsUsd: chosen.cacheSavingsUsd,
    dailyTrend: chosen.dailyTrend,
    remoteSpendData: chosen.remoteSpendData,
  };
}

function isPeerCardQuotaFresh(
  card: UsageProviderSnapshot,
  peerWrittenMs: number,
  nowMs: number,
  freshWindowMs: number,
): boolean {
  if (card.status !== "ok" || card.windows.length === 0 || card.stale === true) return false;
  const checkedMs = Date.parse(card.checkedAt);
  const obsMs = Number.isFinite(checkedMs) ? Math.min(peerWrittenMs, checkedMs) : peerWrittenMs;
  const ageMs = nowMs - obsMs;
  return Number.isFinite(ageMs) && ageMs >= -60_000 && ageMs <= freshWindowMs;
}

function mergeDirectQuotaIntoPeerCard(
  existing: UsageProviderSnapshot,
  direct: UsageProviderSnapshot,
  spendOpts?: { readonly directSpendIsPartial: boolean; readonly peerSpendIsComplete: boolean },
): UsageProviderSnapshot {
  const nextId = existing.id.endsWith(":spend") ? direct.id : existing.id;
  const spend = selectSpendFields(
    direct,
    existing,
    spendOpts?.directSpendIsPartial ?? false,
    spendOpts?.peerSpendIsComplete ?? true,
  );
  return makeProviderSnapshot({
    id: nextId,
    provider: existing.provider,
    label: existing.label,
    hostId: existing.hostId,
    hostLabel: existing.hostLabel,
    account: existing.account ?? direct.account,
    accountEmail: existing.accountEmail ?? direct.accountEmail,
    accountId: existing.accountId ?? direct.accountId,
    profileFingerprint: existing.profileFingerprint ?? direct.profileFingerprint,
    profileKey: existing.profileKey ?? direct.profileKey,
    checkedAt: direct.checkedAt,
    dataUpdatedAt: direct.dataUpdatedAt ?? direct.checkedAt,
    stale: direct.stale,
    status: "ok",
    message: direct.message,
    cliVersion: direct.cliVersion ?? existing.cliVersion,
    windows: direct.windows,
    todayUsd: spend.todayUsd,
    yesterdayUsd: spend.yesterdayUsd,
    thirtyDaysUsd: spend.thirtyDaysUsd,
    tokens30d: spend.tokens30d,
    cacheSavingsUsd: spend.cacheSavingsUsd,
    dailyTrend: spend.dailyTrend,
    remoteSpendData: spend.remoteSpendData,
    planLabel: existing.planLabel ?? direct.planLabel,
    extraUsageLabel: direct.extraUsageLabel ?? existing.extraUsageLabel,
    resetCreditsCount: direct.resetCreditsCount ?? existing.resetCreditsCount,
    detailRows:
      direct.detailRows !== undefined && direct.detailRows.length > 0 ? direct.detailRows : existing.detailRows,
    sourceKind: direct.sourceKind,
  });
}

export interface HostProbeDirectObservations {
  readonly hasDirectNonStaleQuota: boolean;
  readonly hasDirectSpend: boolean;
  readonly peerQuotaObservationTimesMs: readonly number[];
}

export interface HostProbeAssemblyResult {
  readonly providers: UsageProviderSnapshot[];
  readonly observations: HostProbeDirectObservations;
}

function isDirectNonStaleQuotaCard(card: UsageProviderSnapshot): boolean {
  return card.status === "ok" && card.windows.length > 0 && card.stale !== true;
}

function peerCardObsTimeMs(card: UsageProviderSnapshot, peerWrittenMs: number): number {
  const checked = Date.parse(card.checkedAt);
  const updated = card.dataUpdatedAt !== undefined ? Date.parse(card.dataUpdatedAt) : NaN;
  const times = [checked, updated, peerWrittenMs].filter(Number.isFinite);
  return times.length > 0 ? Math.min(...times) : NaN;
}

/**
 * Assembles host provider snapshots plus explicit direct-observation facts from a parsed standalone host probe output.
 */
export function assembleHostProvidersFromProbeWithFacts(
  parsed: ParsedUsageProbe,
  ctx: { readonly hostId: string; readonly hostLabel: string; readonly checkedAt: string; readonly nowMs: number },
  prefs: Pick<UsageDeckPrefs, "enabledProviders"> & Partial<Pick<UsageDeckPrefs, "autoRefreshMinutes">>,
  pricing: PricingCatalogV1 = bundledPricing,
): HostProbeAssemblyResult {
  const peer =
    parsed.peerSnapshot !== undefined && parsed.peerSnapshot.trim() !== ""
      ? parsePeerHostSnapshot(parsed.peerSnapshot, ctx.hostId, ctx.hostLabel, ctx.nowMs, prefs.autoRefreshMinutes, pricing)
      : null;
  const peerWrittenMs = peer !== null ? Date.parse(peer.writtenAt) : NaN;

  const buildDirectQuotas = (): UsageProviderSnapshot[] => {
    const out: UsageProviderSnapshot[] = [];
    const versionLine = formatCliVersionsSummary(parsed.cliVersions);
    const codexVersion = parsed.cliVersions["codex"] !== undefined ? compactCliVersion("codex", parsed.cliVersions["codex"]) : undefined;
    const claudeVersion = parsed.cliVersions["claude"] !== undefined ? compactCliVersion("claude", parsed.cliVersions["claude"]) : undefined;

    // 1. Default Antigravity
    if (prefs.enabledProviders.agy !== false) {
      if (parsed.agyMode === "missing") {
        out.push(
          makeProviderSnapshot({
            id: `${ctx.hostId}:agy`,
            provider: "agy",
            label: "Antigravity (agy)",
            hostId: ctx.hostId,
            hostLabel: ctx.hostLabel,
            profileKey: "default",
            checkedAt: ctx.checkedAt,
            status: "unavailable",
            message: "agy is not installed on this host.",
            cliVersion: versionLine,
            windows: [],
            sourceKind: "cli",
          }),
        );
      } else {
        const agySnap = parseAgyUsageOutput(parsed.agyOutput, {
          hostId: ctx.hostId,
          hostLabel: ctx.hostLabel,
          checkedAt: ctx.checkedAt,
          cliVersion: versionLine,
        });
        out.push({
          ...agySnap,
          profileKey: "default",
          dataUpdatedAt: ctx.checkedAt,
          sourceKind: "cli",
        });
      }

      for (const extra of parsed.agyExtras) {
        if (extra.mode === "missing") continue;
        const snap = parseAgyUsageOutput(extra.output, {
          hostId: ctx.hostId,
          hostLabel: ctx.hostLabel,
          checkedAt: ctx.checkedAt,
          cliVersion: versionLine,
        });
        out.push({
          ...snap,
          id: `${ctx.hostId}:agy:${extra.profileKey}`,
          label: extra.label,
          profileKey: extra.profileKey,
          dataUpdatedAt: ctx.checkedAt,
          sourceKind: "cli",
        });
      }
    }

    // 2. Codex live (`codex app-server`) preferred over newest session JSONL tails for the same (hostId, profileKey)
    if (prefs.enabledProviders.codex !== false) {
      const liveCodexKeys = new Set<string>();
      for (const live of parsed.codexLive) {
        if (live.output.trim() === "") continue;
        const id = live.profileKey === "default" ? `${ctx.hostId}:codex` : `${ctx.hostId}:codex:${live.profileKey}`;
        const snap = parseCodexAppServerRateLimits(live.output, {
          id,
          label: live.label,
          hostId: ctx.hostId,
          hostLabel: ctx.hostLabel,
          profileKey: live.profileKey,
          checkedAt: ctx.checkedAt,
          cliVersion: codexVersion,
        });
        if (snap !== null) {
          liveCodexKeys.add(live.profileKey);
          out.push(snap);
        }
      }

      for (const tail of parsed.codexTails) {
        if (liveCodexKeys.has(tail.profileKey)) continue;
        if (tail.jsonl.trim() === "") continue;
        const snap = parseCodexRateLimitsJsonl(tail.jsonl, {
          hostId: ctx.hostId,
          hostLabel: ctx.hostLabel,
          checkedAt: ctx.checkedAt,
          cliVersion: codexVersion,
        });
        if (snap === null) continue;
        const mtimeIso = tail.mtimeEpochSec !== null ? new Date(tail.mtimeEpochSec * 1_000).toISOString() : undefined;
        const dataUpdatedAt = snap.dataUpdatedAt ?? mtimeIso ?? snap.checkedAt;
        const dataMs = Date.parse(dataUpdatedAt);
        const stale =
          snap.stale === true ||
          (Number.isFinite(dataMs) && ctx.nowMs - dataMs > usageStaleThresholdMs) ||
          (tail.mtimeEpochSec !== null && ctx.nowMs - tail.mtimeEpochSec * 1_000 > usageStaleThresholdMs);
        const id = tail.profileKey === "default" ? `${ctx.hostId}:codex` : `${ctx.hostId}:codex:${tail.profileKey}`;
        out.push({
          ...snap,
          id,
          label: tail.label,
          profileKey: tail.profileKey,
          dataUpdatedAt,
          ...(stale ? { stale: true } : {}),
          sourceKind: "transcript",
        });
      }
    }

    // 3. Claude headless quotas (default + custom/scanned)
    if (prefs.enabledProviders.claude !== false) {
      for (const entry of parsed.claudeQuotas) {
        const id = entry.profileKey === "default" ? `${ctx.hostId}:claude` : `${ctx.hostId}:claude:${entry.profileKey}`;
        const snap = parseClaudeHeadlessUsage(entry.output, {
          id,
          label: entry.label,
          hostId: ctx.hostId,
          hostLabel: ctx.hostLabel,
          profileKey: entry.profileKey,
          checkedAt: ctx.checkedAt,
          cliVersion: claudeVersion,
        });
        if (snap !== null) {
          out.push(snap);
        }
      }
    }

    return out;
  };

  type QuotaOrigin = "direct-fresh" | "peer" | "none";
  const providers: UsageProviderSnapshot[] = [];
  const quotaOrigins: QuotaOrigin[] = [];
  let hasDirectSpend = false;

  const syncOriginsLength = (): void => {
    while (quotaOrigins.length < providers.length) {
      quotaOrigins.push("none");
    }
  };

  if (peer !== null && peer.isFresh) {
    const freshWindowMs = usagePeerFreshWindowMs(prefs.autoRefreshMinutes);
    const peerSpendIsComplete = peer.hostSpend?.partial === undefined;
    for (const p of peer.providers) {
      if (prefs.enabledProviders[p.provider] === false) continue;
      providers.push(p);
      quotaOrigins.push(p.status === "ok" && p.windows.length > 0 ? "peer" : "none");
    }
    const hasDirectInputs =
      parsed.agyMode !== "missing" ||
      parsed.agyExtras.length > 0 ||
      parsed.codexLive.length > 0 ||
      parsed.codexTails.length > 0 ||
      parsed.claudeQuotas.length > 0;
    if (hasDirectInputs) {
      for (const direct of buildDirectQuotas()) {
        const directValid = direct.status === "ok" && direct.windows.length > 0;
        const directFresh = isDirectNonStaleQuotaCard(direct);
        const directProfile = direct.profileKey ?? "default";
        const matchIdx = providers.findIndex(
          (p) => p.provider === direct.provider && (p.profileKey ?? "default") === directProfile,
        );
        if (matchIdx < 0) {
          if (directValid || directProfile !== "default") {
            providers.push(direct);
            quotaOrigins.push(directFresh ? "direct-fresh" : "none");
          }
        } else if (directValid) {
          const existing = providers[matchIdx]!;
          if (
            existing.windows.length === 0 ||
            existing.status !== "ok" ||
            (!isPeerCardQuotaFresh(existing, peerWrittenMs, ctx.nowMs, freshWindowMs) && directFresh)
          ) {
            providers[matchIdx] = mergeDirectQuotaIntoPeerCard(existing, direct, {
              directSpendIsPartial: false,
              peerSpendIsComplete,
            });
            quotaOrigins[matchIdx] = directFresh ? "direct-fresh" : "none";
          }
        }
      }
    }
    if (peer.hostSpend !== undefined && peer.hostSpend.profiles.length > 0) {
      mergeSpendProfilesIntoHostProviders(providers, peer.hostSpend.profiles, ctx, prefs, "peer-host", {
        replaceMatchingSpend: peer.hostSpend.partial === undefined,
      });
      syncOriginsLength();
    }
    if (parsed.remoteSpend.length > 0) {
      if (
        mergeSpendProfilesIntoHostProviders(providers, parsed.remoteSpend, ctx, prefs, "remote-spend", {
          replaceMatchingSpend: parsed.remoteSpendPartial === undefined,
          preferDirect: true,
        })
      ) {
        hasDirectSpend = true;
      }
      syncOriginsLength();
    }
  } else {
    for (const direct of buildDirectQuotas()) {
      providers.push(direct);
      quotaOrigins.push(isDirectNonStaleQuotaCard(direct) ? "direct-fresh" : "none");
    }

    // 4. Merge REMOTE_SPEND onto matching (hostId, provider, profileKey) cards or add spend-only cards
    if (mergeSpendProfilesIntoHostProviders(providers, parsed.remoteSpend, ctx, prefs, "remote-spend")) {
      hasDirectSpend = true;
    }
    syncOriginsLength();

    // 4b. Stale peer snapshot fallback (< 24h): fill windows only for providers where direct SSH returned none,
    // and preserve peer identity/spend on cards where direct SSH succeeded with fresh windows.
    if (peer !== null && peer.isUsableFallback) {
      const directSpendIsPartial = parsed.remoteSpendPartial !== undefined;
      const peerSpendIsComplete = peer.hostSpend?.partial === undefined;
      for (const peerCard of peer.providers) {
        if (prefs.enabledProviders[peerCard.provider] === false) continue;
        const peerProfileKey = peerCard.profileKey ?? "default";
        const matchIdx = providers.findIndex(
          (p) => p.hostId === ctx.hostId && p.provider === peerCard.provider && (p.profileKey ?? "default") === peerProfileKey,
        );
        if (matchIdx < 0) {
          if (peerCard.windows.length > 0) {
            providers.push(peerCard);
            quotaOrigins.push("peer");
          }
        } else {
          const existing = providers[matchIdx]!;
          if (existing.windows.length === 0 && peerCard.windows.length > 0) {
            const spend = selectSpendFields(existing, peerCard, directSpendIsPartial, peerSpendIsComplete);
            providers[matchIdx] = makeProviderSnapshot({
              id: existing.id,
              provider: existing.provider,
              label: existing.label,
              hostId: existing.hostId,
              hostLabel: existing.hostLabel,
              account: existing.account ?? peerCard.account,
              accountEmail: existing.accountEmail ?? peerCard.accountEmail,
              accountId: existing.accountId ?? peerCard.accountId,
              profileFingerprint: existing.profileFingerprint ?? peerCard.profileFingerprint,
              profileKey: existing.profileKey ?? peerCard.profileKey,
              checkedAt: peerCard.checkedAt,
              dataUpdatedAt: peerCard.dataUpdatedAt ?? peerCard.checkedAt,
              stale: peerCard.stale,
              status: "ok",
              cliVersion: existing.cliVersion ?? peerCard.cliVersion,
              windows: peerCard.windows,
              todayUsd: spend.todayUsd,
              yesterdayUsd: spend.yesterdayUsd,
              thirtyDaysUsd: spend.thirtyDaysUsd,
              tokens30d: spend.tokens30d,
              cacheSavingsUsd: spend.cacheSavingsUsd,
              dailyTrend: spend.dailyTrend,
              remoteSpendData: spend.remoteSpendData,
              planLabel: existing.planLabel ?? peerCard.planLabel,
              extraUsageLabel: existing.extraUsageLabel ?? peerCard.extraUsageLabel,
              resetCreditsCount: existing.resetCreditsCount ?? peerCard.resetCreditsCount,
              detailRows:
                existing.detailRows !== undefined && existing.detailRows.length > 0 ? existing.detailRows : peerCard.detailRows,
              sourceKind: "peer-host",
            });
            quotaOrigins[matchIdx] = "peer";
          } else if (existing.windows.length > 0) {
            const merged = mergeDirectQuotaIntoPeerCard(peerCard, existing, {
              directSpendIsPartial,
              peerSpendIsComplete,
            });
            providers[matchIdx] = merged;
            quotaOrigins[matchIdx] = isDirectNonStaleQuotaCard(existing) ? "direct-fresh" : "none";
          }
        }
      }
    }
  }

  // 5. Optional user-configured custom quota commands (credential-stripped, OpenRouter excluded, smart card merging)
  for (const cmd of parsed.customCommands) {
    if (cmd.output.trim() === "") {
      if (cmd.exitCode !== 0) {
        providers.push(
          makeProviderSnapshot({
            id: `${ctx.hostId}:cmd:${cmd.id}`,
            provider: cmd.provider ?? "custom",
            label: cmd.label,
            hostId: ctx.hostId,
            hostLabel: ctx.hostLabel,
            checkedAt: ctx.checkedAt,
            status: "error",
            message: `Command exited with status ${cmd.exitCode ?? 1}.`,
            windows: [],
            sourceKind: "custom-cmd",
          }),
        );
        quotaOrigins.push("none");
      }
      continue;
    }
    try {
      const cmdProviders = parseUsageFeedJson(cmd.output, ctx.checkedAt, cmd.provider);
      for (let i = 0; i < cmdProviders.length; i += 1) {
        const item = cmdProviders[i]!;
        const resolvedProvider = item.provider === "custom" && cmd.provider !== undefined ? cmd.provider : item.provider;
        if (prefs.enabledProviders[resolvedProvider] === false) continue;
        const beforeLen = providers.length;
        const beforeSnapshot = [...providers];
        mergeCustomCommandCard(providers, item, resolvedProvider, ctx.hostId, ctx.hostLabel, cmd.id, i);
        const itemHasDirectQuota = isDirectNonStaleQuotaCard(item);
        const itemHasDirectSpend =
          (item.todayUsd ?? 0) > 0 ||
          (item.yesterdayUsd ?? 0) > 0 ||
          (item.thirtyDaysUsd ?? 0) > 0 ||
          (item.tokens30d ?? 0) > 0;
        if (itemHasDirectSpend) hasDirectSpend = true;
        if (providers.length > beforeLen) {
          while (quotaOrigins.length < providers.length) {
            quotaOrigins.push(itemHasDirectQuota ? "direct-fresh" : "none");
          }
        } else if (itemHasDirectQuota) {
          for (let j = 0; j < providers.length; j += 1) {
            if (providers[j] !== beforeSnapshot[j]) {
              quotaOrigins[j] = "direct-fresh";
            }
          }
        }
      }
    } catch (error: unknown) {
      providers.push(
        makeProviderSnapshot({
          id: `${ctx.hostId}:cmd:${cmd.id}`,
          provider: cmd.provider ?? "custom",
          label: cmd.label,
          hostId: ctx.hostId,
          hostLabel: ctx.hostLabel,
          checkedAt: ctx.checkedAt,
          status: "error",
          message: error instanceof Error ? error.message : "Could not parse command output.",
          windows: [],
          sourceKind: "custom-cmd",
        }),
      );
      quotaOrigins.push("none");
    }
  }

  const pruned = pruneEmptyDefaultProviders(providers);
  const surviving = new Set(pruned);
  let hasDirectNonStaleQuota = false;
  const peerQuotaObservationTimesMs: number[] = [];
  for (let i = 0; i < providers.length; i += 1) {
    const card = providers[i]!;
    if (!surviving.has(card)) continue;
    const origin = quotaOrigins[i] ?? "none";
    if (origin === "direct-fresh" && isDirectNonStaleQuotaCard(card)) {
      hasDirectNonStaleQuota = true;
    } else if (origin === "peer" && card.status === "ok" && card.windows.length > 0) {
      const obsMs = peerCardObsTimeMs(card, peerWrittenMs);
      if (Number.isFinite(obsMs)) peerQuotaObservationTimesMs.push(obsMs);
    }
  }

  return {
    providers: pruned,
    observations: {
      hasDirectNonStaleQuota,
      hasDirectSpend,
      peerQuotaObservationTimesMs,
    },
  };
}

/**
 * Assembles host provider snapshots from a parsed standalone host probe output:
 * uses fresh peer host snapshot when available, otherwise merges default + extra/scanned AGY,
 * Codex live/tails (with >24h stale detection), Claude headless quotas, optional stale peer fallback,
 * optional custom commands (credential-stripped, OpenRouter excluded), and REMOTE_SPEND.
 */
export function assembleHostProvidersFromProbe(
  parsed: ParsedUsageProbe,
  ctx: { readonly hostId: string; readonly hostLabel: string; readonly checkedAt: string; readonly nowMs: number },
  prefs: Pick<UsageDeckPrefs, "enabledProviders"> & Partial<Pick<UsageDeckPrefs, "autoRefreshMinutes">>,
  pricing: PricingCatalogV1 = bundledPricing,
): UsageProviderSnapshot[] {
  return assembleHostProvidersFromProbeWithFacts(parsed, ctx, prefs, pricing).providers;
}

function normalizedCardKey(value: string | undefined): string {
  return (value ?? "").trim().toLowerCase();
}

function profileKeyTail(profileKey: string | undefined): string {
  if (profileKey === undefined) return "";
  const idx = profileKey.lastIndexOf(":");
  return (idx >= 0 ? profileKey.slice(idx + 1) : profileKey).trim().toLowerCase();
}

/**
 * Merges a custom-command emitted card onto a matching discovered/spend card on the same host
 * without duplicating it (preserving spend), or appends it cleanly when unmatched.
 */
export function mergeCustomCommandCard(
  providers: UsageProviderSnapshot[],
  item: UsageProviderSnapshot,
  resolvedProvider: UsageProviderKind,
  hostId: string,
  hostLabel: string,
  cmdId: string,
  index: number,
): void {
  const itemKey = normalizedCardKey(item.profileKey);
  const itemLabel = normalizedCardKey(item.label);

  let matchIdx = -1;
  if (item.profileKey !== undefined && item.profileKey.trim() !== "") {
    matchIdx = providers.findIndex(
      (p) => p.hostId === hostId && p.provider === resolvedProvider && p.profileKey === item.profileKey,
    );
  }
  if (matchIdx < 0) {
    const candidates = new Set<string>();
    if (itemKey !== "") candidates.add(itemKey);
    if (itemLabel !== "") candidates.add(itemLabel);
    if (candidates.size > 0) {
      matchIdx = providers.findIndex((p) => {
        if (p.hostId !== hostId || p.provider !== resolvedProvider) return false;
        const pk = normalizedCardKey(p.profileKey);
        const tail = profileKeyTail(p.profileKey);
        const lbl = normalizedCardKey(p.label);
        return (pk !== "" && candidates.has(pk)) || (tail !== "" && candidates.has(tail)) || (lbl !== "" && candidates.has(lbl));
      });
    }
  }

  if (matchIdx >= 0) {
    const existing = providers[matchIdx]!;
    const mergedWindows = item.windows.length > 0 ? item.windows : existing.windows;
    const mergedDetailRows =
      item.detailRows !== undefined && item.detailRows.length > 0 ? item.detailRows : existing.detailRows;
    const nextStatus: UsageProviderStatus =
      item.windows.length > 0 ? "ok" : item.status === "ok" ? "ok" : existing.status;
    const nextMessage = item.message ?? (item.windows.length > 0 ? undefined : existing.message);

    providers[matchIdx] = makeProviderSnapshot({
      id: existing.id,
      provider: resolvedProvider,
      label: existing.label,
      hostId: existing.hostId ?? hostId,
      hostLabel: existing.hostLabel ?? hostLabel,
      account: item.account ?? existing.account,
      accountEmail: item.accountEmail ?? existing.accountEmail,
      accountId: item.accountId ?? existing.accountId,
      profileFingerprint: item.profileFingerprint ?? existing.profileFingerprint,
      profileKey: existing.profileKey ?? item.profileKey,
      checkedAt: item.checkedAt,
      dataUpdatedAt: item.dataUpdatedAt ?? existing.dataUpdatedAt,
      stale: item.stale,
      status: nextStatus,
      message: nextMessage,
      cliVersion: existing.cliVersion ?? item.cliVersion,
      windows: mergedWindows,
      todayUsd: existing.todayUsd ?? item.todayUsd,
      yesterdayUsd: existing.yesterdayUsd ?? item.yesterdayUsd,
      thirtyDaysUsd: existing.thirtyDaysUsd ?? item.thirtyDaysUsd,
      tokens30d: existing.tokens30d ?? item.tokens30d,
      cacheSavingsUsd: existing.cacheSavingsUsd ?? item.cacheSavingsUsd,
      dailyTrend: existing.dailyTrend ?? item.dailyTrend,
      remoteSpendData: existing.remoteSpendData,
      localSpendKey: existing.localSpendKey,
      planLabel: item.planLabel ?? existing.planLabel,
      extraUsageLabel: item.extraUsageLabel ?? existing.extraUsageLabel,
      resetCreditsCount: item.resetCreditsCount ?? existing.resetCreditsCount,
      detailRows: mergedDetailRows,
      sourceKind: existing.sourceKind ?? "custom-cmd",
    });
    return;
  }

  providers.push({
    ...item,
    id: `${hostId}:cmd:${cmdId}:${index}`,
    provider: resolvedProvider,
    hostId,
    hostLabel,
    sourceKind: "custom-cmd",
  });
}

/**
 * Omits empty unauthenticated `default` cards for any (hostId, provider) pair
 * when at least one non-default discovered profile for that same (hostId, provider)
 * already has live quota windows or spend, and also hides an empty, zero-spend,
 * signed-out default Claude card on `this-mac` when other providers are active.
 */
export function pruneEmptyDefaultProviders(providers: readonly UsageProviderSnapshot[]): UsageProviderSnapshot[] {
  const activeNonDefault = new Set<string>();
  let hasAnyActiveProvider = false;
  for (const p of providers) {
    const hasData =
      p.windows.length > 0 ||
      (p.todayUsd ?? 0) > 0 ||
      (p.thirtyDaysUsd ?? 0) > 0 ||
      (p.detailRows !== undefined && p.detailRows.length > 0);
    if (hasData) hasAnyActiveProvider = true;
    const pk = p.profileKey ?? "default";
    if (pk === "default") continue;
    if (hasData) {
      activeNonDefault.add(`${p.hostId ?? ""}::${p.provider}`);
    }
  }
  if (activeNonDefault.size === 0 && !hasAnyActiveProvider) return [...providers];
  return providers.filter((p) => {
    if (p.sourceKind === "custom-cmd") return true;
    const pk = p.profileKey ?? "default";
    if (pk !== "default") return true;
    const isEmpty =
      p.windows.length === 0 &&
      (p.todayUsd ?? 0) === 0 &&
      (p.thirtyDaysUsd ?? 0) === 0 &&
      (p.detailRows === undefined || p.detailRows.length === 0);
    if (!isEmpty || (p.provider === "claude" && (p.account || p.accountId || p.planLabel))) return true;
    if (activeNonDefault.has(`${p.hostId ?? ""}::${p.provider}`)) return false;
    if (
      hasAnyActiveProvider &&
      p.hostId === "this-mac" &&
      p.provider === "claude" &&
      p.status === "unavailable" &&
      p.message === "Not signed in to Claude on this host."
    ) {
      return false;
    }
    return true;
  });
}

/**
 * Resolves deduplicated detail rows for an account card so Credits, Extra Usage,
 * and Reset credits never appear twice.
 */
export function resolveDetailRows(
  provider: Pick<UsageProviderSnapshot, "detailRows" | "extraUsageLabel" | "resetCreditsCount">,
): readonly UsageDetailRow[] {
  const rows: UsageDetailRow[] = [...(provider.detailRows ?? [])];
  const hasCreditsOrExtra = rows.some((r) => {
    const l = r.label.toLowerCase();
    return l.includes("extra") || (l.includes("credit") && !l.includes("reset"));
  });
  if (provider.extraUsageLabel !== undefined && provider.extraUsageLabel.trim() !== "" && !hasCreditsOrExtra) {
    const raw = provider.extraUsageLabel.trim();
    if (/^credits:\s*/i.test(raw)) {
      rows.push({ label: "Credits", value: raw.replace(/^credits:\s*/i, "") });
    } else if (/^extra usage:\s*/i.test(raw)) {
      rows.push({ label: "Extra Usage", value: raw.replace(/^extra usage:\s*/i, "") });
    } else {
      rows.push({ label: "Extra Usage", value: raw });
    }
  }
  const hasResetRow = rows.some((r) => r.label.toLowerCase().includes("reset"));
  if (provider.resetCreditsCount !== undefined && !hasResetRow) {
    rows.push({
      label: "Reset credits",
      value: `${provider.resetCreditsCount} available`,
    });
  }
  return rows;
}

/** Returns true when a detail row represents positive available Credits or Reset credits. */
export function isPositiveDetailRow(row: UsageDetailRow): boolean {
  const label = row.label.toLowerCase();
  const value = row.value.trim().toLowerCase();
  if (value === "" || value === "disabled" || value.startsWith("0 ")) return false;
  if (label.includes("reset")) {
    const m = value.match(/^(\d+(?:,\d+)*(?:\.\d+)?)/);
    return m !== null && Number(m[1]!.replace(/,/g, "")) > 0;
  }
  if (label.includes("credit")) {
    if (value === "unlimited") return true;
    const m = value.match(/^(\d+(?:,\d+)*(?:\.\d+)?)/);
    return m !== null && Number(m[1]!.replace(/,/g, "")) > 0;
  }
  return false;
}

export function isUsageSnapshotRequest(value: unknown): value is UsageSnapshotRequest | undefined {
  if (value === undefined) return true;
  if (typeof value !== "object" || value === null || Array.isArray(value)) return false;
  const rec = value as Record<string, unknown>;
  const keys = Object.keys(rec);
  if (keys.some((k) => k !== "force" && k !== "cachedOnly" && k !== "discoverProfiles")) return false;
  if (rec.force !== undefined && typeof rec.force !== "boolean") return false;
  if (rec.cachedOnly !== undefined && typeof rec.cachedOnly !== "boolean") return false;
  if (rec.discoverProfiles !== undefined && typeof rec.discoverProfiles !== "boolean") return false;
  return true;
}

function sanitizeMenuBarText(text: string): string {
  return text
    .replace(/\u2014/g, "-")
    .replace(/\b[A-Za-z0-9._%+-]+@[A-Za-z0-9.-]+\.[A-Za-z]{2,}\b/g, "")
    .replace(/\S+@\S+/g, "")
    .replace(/\s+/g, " ")
    .trim();
}

/** An account's name for the menu bar and notifications: never an address, a domain or a home path. */
function safeMenuBarAccountName(provider: UsageProviderSnapshot, title: string, index: number): string {
  const rawTitle = title.trim();
  if (rawTitle !== "" && !rawTitle.includes("@") && !containsSensitiveIdentifier(rawTitle)) {
    const clean = sanitizeMenuBarText(rawTitle);
    if (clean !== "") return clean;
  }
  const rawProfile = provider.profileKey?.trim() ?? "";
  if (rawProfile !== "" && rawProfile !== "default" && !rawProfile.includes("@")) {
    const tail = rawProfile.includes(":") ? rawProfile.slice(rawProfile.lastIndexOf(":") + 1) : rawProfile;
    const clean = sanitizeMenuBarText(tail);
    if (clean !== "" && !containsSensitiveIdentifier(clean)) return clean;
  }
  return `Account ${index + 1}`;
}

function extractMenuBarCreditsSummary(provider: UsageProviderSnapshot): string | undefined {
  const rows = resolveDetailRows(provider);
  for (const row of rows) {
    if (!isPositiveDetailRow(row)) continue;
    const lowerLabel = row.label.toLowerCase();
    if (!lowerLabel.includes("credit") || lowerLabel.includes("reset")) continue;
    const usdMatch = row.value.match(/\$[\d,]+(?:\.\d{1,2})?/);
    if (usdMatch !== null) {
      return `${usdMatch[0]} credits`;
    }
    const cleanVal = sanitizeMenuBarText(row.value);
    if (cleanVal !== "") {
      return `${cleanVal} credits`;
    }
  }
  return undefined;
}

function formatCompactMenuAge(checkedAt: string, nowMs: number): string {
  const ts = Date.parse(checkedAt);
  if (!Number.isFinite(ts)) return "just now";
  const diffSec = Math.max(0, Math.floor((nowMs - ts) / 1_000));
  if (diffSec < 60) return "just now";
  const mins = Math.floor(diffSec / 60);
  if (mins < 60) return `${mins}m ago`;
  const hours = Math.floor(mins / 60);
  if (hours < 24) return `${hours}h ago`;
  return `${Math.floor(hours / 24)}d ago`;
}

/** A runway row's state in a few words: "capped, resets 1d 18h", "cap in 52m", "safe, 12% used", "40% used". */
export function runwayStateWords(runway: UsageWindowRunway): string {
  const used = `${Math.round(runway.usedPercent)}% used`;
  switch (runway.status) {
    case "capped":
      return runway.resetInMs !== undefined ? `capped, resets ${formatCompactDuration(runway.resetInMs)}` : "capped";
    case "cap_before_reset":
      return runway.headline.toLowerCase();
    case "safe_through_reset":
      return `safe, ${used}`;
    case "reset_passed":
      return "reset since read";
    default:
      return used;
  }
}

interface NamedRunwayRow {
  readonly row: UsageRunwayRow;
  readonly provider: UsageProviderSnapshot;
  /** "Claude seat-b" with 2 or more accounts of the provider, "Codex (Pro Lite)" with one. */
  readonly who: string;
}

/** The visible, live, deduplicated runway rows with privacy-safe names, tightest first. */
function namedRunwayRows(deck: UsageDeckSnapshot, prefs: UsageMenuBarPrefs, nowMs: number): NamedRunwayRow[] {
  const deduped = deduplicateUsageProviders(deck.providers);
  const visible = filterVisibleProviders(deduped, prefs);
  const indexMap = providerIndexMap(deduped);
  const byId = new Map(visible.map((p) => [p.id, p]));
  const perKind = new Map<UsageProviderKind, number>();
  for (const p of visible) {
    if (p.windows.length > 0) perKind.set(p.provider, (perKind.get(p.provider) ?? 0) + 1);
  }
  const named: NamedRunwayRow[] = [];
  for (const row of buildRunwayRows(visible, prefs, nowMs, indexMap)) {
    const provider = byId.get(row.providerId);
    if (provider === undefined || row.stale || row.runway.status === "reset_passed") continue;
    const index = indexMap.get(provider.id) ?? 0;
    const account = safeMenuBarAccountName(provider, row.accountTitle, index);
    let who: string;
    if (provider.provider === "custom") {
      who = account;
    } else if ((perKind.get(provider.provider) ?? 0) >= 2) {
      // "Claude Account 2" (Hide emails) already names its provider.
      who = account.toLowerCase().startsWith(row.providerName.toLowerCase()) ? account : `${row.providerName} ${account}`;
    } else {
      const plan = row.planLabel !== undefined ? sanitizeMenuBarText(row.planLabel) : "";
      who = plan !== "" && !containsSensitiveIdentifier(plan) ? `${row.providerName} (${plan})` : row.providerName;
    }
    named.push({ row, provider, who: sanitizeMenuBarText(who) });
  }
  return named;
}

export type UsageMenuBarPrefs = Pick<UsageDeckPrefs, "enabledProviders" | "hiddenAccountIds" | "hideEmails" | "accountNicknames">;

/**
 * The macOS menu bar's Usage lines, privacy-safe (no address, no domain, no em dash), at most 6 lines:
 * - the header is the tightest runway ("Claude seat-b · Fable weekly: cap in 52m");
 * - then the next tightest windows, one positive credits balance, and spend at list price last;
 * - `titleAlert` ("cap 52m") rides beside the mark only while some window projects to cap within the hour.
 * Hidden accounts and turned-off providers never show; cross-machine duplicates are merged once.
 */
export function buildMenuBarUsageSummary(
  deck: UsageDeckSnapshot,
  nowMs: number = Date.now(),
  prefs: UsageMenuBarPrefs = defaultUsageDeckPrefs(),
): MenuBarUsageSummary | null {
  const deduped = deduplicateUsageProviders(deck.providers);
  const visible = filterVisibleProviders(deduped, prefs);
  const apiValue = buildApiValueSummary(visible, prefs.enabledProviders);
  const hasSpend = apiValue.todayUsd > 0 || apiValue.total30dUsd > 0;
  const named = namedRunwayRows(deck, prefs, nowMs);
  const credits = visible.map((p) => ({ p, credits: extractMenuBarCreditsSummary(p) })).filter((c) => c.credits !== undefined);
  if (named.length === 0 && credits.length === 0 && !hasSpend) return null;

  const lineOf = (entry: NamedRunwayRow): string =>
    sanitizeMenuBarText(`${entry.who} · ${sanitizeMenuBarText(entry.row.windowName)}: ${runwayStateWords(entry.row.runway)}`);

  const top = named[0];
  const headerLine =
    top !== undefined
      ? lineOf(top)
      : hasSpend
        ? `Usage · Today ${formatUsd(apiValue.todayUsd, apiValue.todayUsd >= 1_000)} · 30d ${formatUsd(apiValue.total30dUsd, apiValue.total30dUsd >= 1_000)}`
        : `Usage · updated ${formatCompactMenuAge(deck.checkedAt, nowMs)}`;

  const lines: string[] = [];
  for (const entry of named.slice(1)) {
    if (lines.length >= 4) break;
    lines.push(lineOf(entry));
  }
  const firstCredits = credits[0];
  if (firstCredits !== undefined && lines.length < 5) {
    const name = firstCredits.p.provider === "custom" ? "Custom" : providerDisplayName(firstCredits.p.provider);
    lines.push(sanitizeMenuBarText(`${name} · ${firstCredits.credits!}`));
  }
  if (top !== undefined && hasSpend) {
    lines.push(
      `Spend at list price · Today ${formatUsd(apiValue.todayUsd, apiValue.todayUsd >= 1_000)} · 30d ${formatUsd(apiValue.total30dUsd, apiValue.total30dUsd >= 1_000)}`,
    );
  }

  // Capped windows rank first but are old news; the mark only flags the soonest cap still ahead.
  const soonest = named.find((entry) => entry.row.runway.status === "cap_before_reset");
  const soonestCapMs = soonest?.row.runway.capInMs;
  const titleAlert = soonestCapMs !== undefined && soonestCapMs <= 60 * 60_000 ? `cap ${formatCompactDuration(soonestCapMs)}` : undefined;

  return {
    headerLine: sanitizeMenuBarText(headerLine),
    lines: lines.slice(0, 6).map(sanitizeMenuBarText),
    ...(titleAlert === undefined ? {} : { titleAlert }),
  };
}

/** Elapsed share an average-burn projection needs before it may alert (early extrapolation is noise). */
const alertMinAverageElapsed = 0.2;

/**
 * The windows that warrant a threshold notification now (Usage › Notify when a window will cap, off by default):
 * live accounts whose window is capped or projects to cap before its reset (from readings, or from the window's
 * average once a fifth of it has passed). One key per window and reset cycle; the notifier sends each key once.
 */
export function pickRunwayAlerts(
  deck: UsageDeckSnapshot,
  prefs: UsageMenuBarPrefs & Pick<UsageDeckPrefs, "runwayAlerts">,
  nowMs: number = Date.now(),
): UsageRunwayAlert[] {
  if (prefs.runwayAlerts !== true) return [];
  const alerts: UsageRunwayAlert[] = [];
  for (const entry of namedRunwayRows(deck, prefs, nowMs)) {
    const { row, provider } = entry;
    const runway = row.runway;
    if (provider.status !== "ok" || row.window.resetsAt === undefined) continue;
    const projecting =
      runway.status === "cap_before_reset" &&
      (runway.burnSource === "history" || (runway.elapsedFraction ?? 0) >= alertMinAverageElapsed);
    if (runway.status !== "capped" && !projecting) continue;
    const name = sanitizeMenuBarText(`${entry.who} ${row.windowName}`);
    const title = runway.status === "capped" ? `${name} is capped` : `${name} will ${runway.headline.toLowerCase()}`;
    const rawHost =
      row.seenOnHosts !== undefined && row.seenOnHosts.length > 0 ? row.seenOnHosts.join(", ") : row.hostLabel;
    const host = rawHost !== undefined && !containsSensitiveIdentifier(rawHost) ? sanitizeMenuBarText(rawHost) : "";
    const resets = runway.resetInMs !== undefined ? `resets in ${formatCompactDuration(runway.resetInMs)}` : "";
    const burn = runway.status === "cap_before_reset" && runway.burnPctPerHour !== undefined ? `burning ${formatBurnRate(runway)}` : "";
    alerts.push({
      key: `${row.providerId}::${row.window.id}::${row.window.resetsAt}`,
      expiresAt: row.window.resetsAt,
      title: sanitizeMenuBarText(title),
      body: sanitizeMenuBarText([host, resets, burn].filter((part) => part !== "").join(" · ")),
    });
  }
  return alerts;
}

/** One notification for the alerts that are new this time: the alert itself, or one summary for several. */
export function runwayAlertNotification(alerts: readonly UsageRunwayAlert[]): { readonly title: string; readonly body: string } | null {
  const first = alerts[0];
  if (first === undefined) return null;
  if (alerts.length === 1) return { title: first.title, body: first.body };
  const shown = alerts.slice(0, 2).map((alert) => alert.title);
  const more = alerts.length - shown.length;
  return {
    title: `${alerts.length} usage windows are capping`,
    body: [...shown, ...(more > 0 ? [`and ${more} more`] : [])].join("\n"),
  };
}
