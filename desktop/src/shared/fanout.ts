// Pure domain model, validation, git version checks, safe worktree path/branch
// builders, per-lane quota nudges, and local-only merge ordering for Adari's
// opt-in Worktree Multi-Agent Fan-Out.
//
// Browser-safe (zero Node.js imports) so both desktop/src/main and
// desktop/src/renderer share one contract.

import {
  defaultSettingsPreferences,
  validateWorktreeBranchPrefix,
  validateWorktreeFolderPattern,
  type WorktreeMaxLanes,
} from "./settings";
import { LAUNCHER_ALT_MIN_PERCENT, LAUNCHER_NUDGE_LOW_PERCENT } from "./usage-quota";

export const MIN_FANOUT_GIT_MAJOR = 2;
export const MIN_FANOUT_GIT_MINOR = 17;
export const MIN_FANOUT_LANES = 2;
export const MAX_FANOUT_LANES = 4;

export type FanoutStep = 1 | 2 | 3;

export type FanoutLaneStatus = "starting" | "working" | "needs_you" | "ready" | "error" | "stopped";

export type FanoutTestStatus = "none" | "running" | "passed" | "failed";

export interface FanoutLaneDraft {
  readonly id: string;
  readonly index: number;
  readonly roleName: string;
  readonly branchSuffix: string;
  readonly instruction: string;
  readonly agentKind: string;
  readonly modelLabel?: string;
  readonly reportOnly: boolean;
}

export interface FanoutBrief {
  readonly title: string;
  readonly prompt: string;
  readonly repoPath: string;
  readonly repoName: string;
  readonly hostId: string;
  readonly hostLabel?: string;
  readonly baseBranch: string;
  readonly lanes: readonly FanoutLaneDraft[];
  readonly worktreeFolderPattern: string;
  readonly branchPrefix: string;
}

export interface FanoutLaneRun {
  readonly id: string;
  readonly index: number;
  readonly roleName: string;
  readonly branchSuffix: string;
  readonly instruction: string;
  readonly agentKind: string;
  readonly modelLabel?: string;
  readonly reportOnly: boolean;
  readonly status: FanoutLaneStatus;
  readonly branch: string;
  readonly worktreePath: string;
  readonly headSha?: string;
  readonly paneId?: string;
  readonly addedLines: number;
  readonly deletedLines: number;
  readonly changedFiles: number;
  readonly hasBinaryChanges?: boolean;
  readonly testStatus: FanoutTestStatus;
  readonly testSummary?: string;
  readonly reportPath?: string;
  readonly reportNotesCount?: number;
  readonly startedAt: string;
  readonly elapsedLabel?: string;
  readonly dirty?: boolean;
  readonly errorMessage?: string;
}

export interface FanoutRun {
  readonly id: string;
  readonly slug: string;
  readonly step: FanoutStep;
  readonly brief: FanoutBrief;
  readonly baseSha?: string;
  readonly lanes: readonly FanoutLaneRun[];
  readonly mergedBranches: readonly string[];
  readonly cleanupAfterMerge: boolean;
  readonly createdAt: string;
}

export interface ParsedGitVersion {
  readonly raw: string;
  readonly major: number;
  readonly minor: number;
  readonly patch: number;
  readonly supported: boolean;
}

export interface FanoutRepoPreflight {
  readonly ok: boolean;
  readonly gitVersion: ParsedGitVersion | null;
  readonly gitSupported: boolean;
  readonly isGitRepo: boolean;
  readonly hostId?: string;
  readonly requestedRepoPath?: string;
  readonly repoTopLevel?: string | null;
  readonly baseBranch: string | null;
  readonly baseSha?: string | null;
  readonly isClean: boolean;
  readonly dirtyFiles: readonly string[];
  readonly inProgressOperation?: string | null;
  readonly error: string | null;
}

export interface FanoutMergeLaneTarget {
  readonly laneId?: string;
  readonly branch: string;
  readonly worktreePath?: string;
  readonly headSha?: string;
}

export interface FanoutPinnedMergeBranch {
  readonly laneId?: string;
  readonly branch: string;
  readonly headSha: string;
  readonly worktreePath?: string;
}

export interface FanoutMergeCheckBinding {
  readonly runId?: string;
  readonly selectionGeneration?: number;
}

export interface FanoutMergeConflictCheck {
  readonly ok: boolean;
  readonly kind: "clean" | "conflict" | "error";
  readonly checkedAt: string;
  readonly runId?: string;
  readonly selectionGeneration?: number;
  readonly repoPath: string;
  readonly baseBranch: string;
  readonly baseSha: string;
  readonly branches: readonly string[];
  readonly pinnedBranches: readonly FanoutPinnedMergeBranch[];
  readonly conflictingBranch: string | null;
  readonly conflictingFiles: readonly string[];
  readonly summary: string;
  readonly error: string | null;
  readonly cleanupFailures?: readonly string[];
}

/**
 * Local-only merge outcome. Remote push is intentionally excluded from the
 * merge contract and executor; pushing remains a separate manual user step.
 */
export interface FanoutMergeResult {
  readonly ok: boolean;
  readonly kind?: "merged" | "conflict" | "error";
  readonly runId?: string;
  readonly repoPath?: string;
  readonly attemptId?: string;
  readonly baseBranch: string;
  readonly originalHead?: string | null;
  readonly mergedBranches: readonly string[];
  readonly removedWorktrees: readonly string[];
  readonly removedBranches: readonly string[];
  readonly cleanupFailures: readonly string[];
  readonly conflictingBranch: string | null;
  readonly conflictingFiles: readonly string[];
  readonly pendingOperation?: string | null;
  readonly stagedResidue?: readonly string[];
  readonly unknownState?: boolean;
  readonly error: string | null;
}

export interface FanoutAgentQuota {
  readonly agentKind: string;
  readonly label: string;
  readonly modelLabel?: string;
  readonly remainingPercent: number | null;
  readonly capInMinutes?: number | null;
  readonly resetInLabel?: string;
  readonly payAsYouGo?: boolean;
  readonly signedIn?: boolean;
  readonly stale?: boolean;
  readonly status?: "ok" | "unavailable" | "error";
}

export interface FanoutLaneQuotaNudge {
  readonly laneId: string;
  readonly currentAgentKind: string;
  readonly currentRemainingPercent: number;
  readonly suggestedAgentKind: string;
  readonly suggestedLabel: string;
  readonly suggestedRemainingPercent: number;
  readonly capInLabel?: string;
  readonly message: string;
  readonly actionLabel: string;
  readonly fullText: string;
}

export interface WorktreePathResolution {
  readonly ok: true;
  readonly rootPath: string;
  readonly displayFolder: string;
}

export interface WorktreePathError {
  readonly ok: false;
  readonly error: string;
}

export type WorktreePathResult = WorktreePathResolution | WorktreePathError;

export interface FanoutRunSummary {
  readonly total: number;
  readonly working: number;
  readonly needsYou: number;
  readonly ready: number;
  readonly error: number;
  readonly stopped: number;
  readonly summaryText: string;
}

/** Parses `git --version` output and enforces git >= 2.17 for worktree support. */
export function parseGitVersion(stdout: string): ParsedGitVersion | null {
  const match = /\bgit\s+version\s+(\d+)\.(\d+)(?:\.(\d+))?/i.exec(stdout.trim());
  if (match === null) return null;
  const major = Number(match[1]);
  const minor = Number(match[2]);
  const patch = match[3] === undefined ? 0 : Number(match[3]);
  if (!Number.isInteger(major) || !Number.isInteger(minor) || !Number.isInteger(patch)) return null;
  const supported =
    major > MIN_FANOUT_GIT_MAJOR || (major === MIN_FANOUT_GIT_MAJOR && minor >= MIN_FANOUT_GIT_MINOR);
  return {
    raw: `${major}.${minor}.${patch}`,
    major,
    minor,
    patch,
    supported,
  };
}

function sanitizeGitSegment(raw: string, fallback: string, maxLength: number): string {
  const lowered = raw
    .trim()
    .toLowerCase()
    .replace(/[^a-z0-9]+/g, "-")
    .replace(/^-+|-+$/g, "")
    .slice(0, maxLength)
    .replace(/-+$/g, "");
  let candidate = lowered.length > 0 ? lowered : fallback;
  if (candidate.endsWith(".lock")) {
    candidate = candidate.slice(0, -5).replace(/-+$/g, "") || fallback;
  }
  if (candidate === "head" || candidate === "@") {
    candidate = fallback;
  }
  return candidate;
}

/** Deterministic git-safe slug derived from a fan-out title or brief prompt. */
export function buildFanoutSlug(titleOrBrief: string, maxLength = 36): string {
  const firstLine = titleOrBrief.split(/\r?\n/)[0] ?? "";
  return sanitizeGitSegment(firstLine, "brief", Math.max(8, Math.min(64, maxLength)));
}

/** Deterministic git-safe branch suffix for a single fan-out lane. */
export function sanitizeLaneBranchSuffix(value: string, fallbackIndex = 1): string {
  return sanitizeGitSegment(value, `lane-${Math.max(1, Math.trunc(fallbackIndex))}`, 32);
}

/** Validates a complete local git branch name against git check-ref-format rules. */
export function isValidLocalBranchName(branch: string): boolean {
  if (branch.length === 0 || branch.length > 200) return false;
  if (/\s/.test(branch) || /[~^:?*[\\]/.test(branch)) return false;
  for (let i = 0; i < branch.length; i += 1) {
    const code = branch.charCodeAt(i);
    if (code <= 0x1f || code === 0x7f) return false;
  }
  if (
    branch === "@" ||
    branch === "HEAD" ||
    branch.startsWith("/") ||
    branch.endsWith("/") ||
    branch.startsWith("-") ||
    branch.startsWith(".") ||
    branch.endsWith(".") ||
    branch.includes("..") ||
    branch.includes("//") ||
    branch.includes("@{")
  ) {
    return false;
  }
  const segments = branch.split("/");
  for (const segment of segments) {
    if (segment.length === 0 || segment.startsWith(".") || segment.endsWith(".") || segment.endsWith(".lock")) {
      return false;
    }
  }
  return true;
}

/** Validates a full hexadecimal Git commit SHA (40 or 64 lowercase hex chars). */
export function isValidGitCommitSha(sha: string): boolean {
  return /^[0-9a-f]{40}(?:[0-9a-f]{24})?$/.test(sha);
}

/** Builds `<branchPrefix><slug>/<laneSuffix>` after validating the configured branch prefix. */
export function buildLaneBranchName(
  branchPrefix: string,
  slug: string,
  laneSuffix: string,
): { readonly ok: true; readonly branch: string } | { readonly ok: false; readonly error: string } {
  const prefixError = validateWorktreeBranchPrefix(branchPrefix);
  if (prefixError !== null) return { ok: false, error: prefixError };
  const trimmedPrefix = branchPrefix.trim();
  const safeSlug = buildFanoutSlug(slug);
  const safeSuffix = sanitizeLaneBranchSuffix(laneSuffix);
  const branch = `${trimmedPrefix}${safeSlug}/${safeSuffix}`;
  if (!isValidLocalBranchName(branch)) {
    return { ok: false, error: "Resulting git branch name is invalid." };
  }
  return { ok: true, branch };
}

export function normalizePosixPath(input: string): string {
  const absolute = input.startsWith("/");
  const rawParts = input.split("/");
  const stack: string[] = [];
  for (const part of rawParts) {
    if (part === "" || part === ".") continue;
    if (part === "..") {
      if (stack.length > 0 && stack[stack.length - 1] !== "..") {
        stack.pop();
      } else if (!absolute) {
        stack.push("..");
      }
      continue;
    }
    stack.push(part);
  }
  if (absolute) return `/${stack.join("/")}`;
  return stack.length > 0 ? stack.join("/") : ".";
}

function splitParentAndBase(normalizedAbsolutePath: string): { readonly parent: string; readonly base: string } | null {
  if (!normalizedAbsolutePath.startsWith("/") || normalizedAbsolutePath === "/") return null;
  const idx = normalizedAbsolutePath.lastIndexOf("/");
  if (idx < 0) return null;
  const parent = idx === 0 ? "/" : normalizedAbsolutePath.slice(0, idx);
  const base = normalizedAbsolutePath.slice(idx + 1);
  if (base.length === 0) return null;
  return { parent, base };
}

export function isStrictDescendant(parentPath: string, candidatePath: string): boolean {
  if (candidatePath === parentPath) return false;
  const prefix = parentPath === "/" ? "/" : `${parentPath}/`;
  return candidatePath.startsWith(prefix);
}

function containsGitMetadataSegment(normalizedPath: string): boolean {
  return normalizedPath.split("/").some((segment) => segment.toLowerCase() === ".git");
}

export interface ResolveWorktreeRootOptions {
  readonly caseInsensitive?: boolean;
}

/**
 * Resolves `worktreeFolderPattern` (with `{repo}` expanded) relative to `repoPath`
 * while guaranteeing the resolved folder stays strictly within the repo's parent
 * directory, never escapes upward, never overlaps the repo checkout in either
 * direction (including case-insensitive aliases when enabled), and never enters
 * `.git` metadata (case-insensitively).
 */
export function resolveWorktreeRoot(
  repoPath: string,
  repoName: string,
  folderPattern: string,
  options: ResolveWorktreeRootOptions = {},
): WorktreePathResult {
  const trimmedRepoPath = repoPath.trim();
  if (
    trimmedRepoPath.length === 0 ||
    !trimmedRepoPath.startsWith("/") ||
    trimmedRepoPath.includes("\\") ||
    trimmedRepoPath.includes("\0")
  ) {
    return { ok: false, error: "Repository path must be an absolute path." };
  }
  const normalizedRepo = normalizePosixPath(trimmedRepoPath);
  const split = splitParentAndBase(normalizedRepo);
  if (split === null) {
    return { ok: false, error: "Repository path cannot be the filesystem root." };
  }

  const patternError = validateWorktreeFolderPattern(folderPattern);
  if (patternError !== null) {
    return { ok: false, error: patternError };
  }
  const trimmedPattern = folderPattern.trim();
  if (trimmedPattern.startsWith("/") || trimmedPattern.startsWith("~")) {
    return {
      ok: false,
      error: "Worktree folder pattern must be relative to the repository, such as ../{repo}-worktrees.",
    };
  }

  const rawRepoLabel = repoName.trim() || split.base;
  if (
    rawRepoLabel.includes("/") ||
    rawRepoLabel.includes("\\") ||
    rawRepoLabel.includes("..") ||
    rawRepoLabel === "." ||
    rawRepoLabel.length === 0
  ) {
    return { ok: false, error: "Repository name must be a single folder name." };
  }
  const safeRepoLabel = rawRepoLabel.replace(/[^A-Za-z0-9._-]/g, "-");
  const expandedPattern = trimmedPattern.replaceAll("{repo}", safeRepoLabel);

  // Guard against any segment trying to climb past the repository's parent directory.
  const combined = `${normalizedRepo}/${expandedPattern}`;
  const rawSegments = combined.split("/");
  const repoDepth = normalizedRepo.split("/").filter(Boolean).length;
  const minAllowedDepth = repoDepth - 1;
  let currentDepth = 0;
  for (let i = 0; i < rawSegments.length; i += 1) {
    const seg = rawSegments[i] ?? "";
    if (seg === "" || seg === ".") continue;
    if (seg === "..") {
      currentDepth -= 1;
      if (currentDepth < minAllowedDepth) {
        return {
          ok: false,
          error: "Worktree folder pattern cannot escape above the repository parent directory.",
        };
      }
    } else {
      currentDepth += 1;
    }
  }

  const resolvedRoot = normalizePosixPath(combined);
  const cmpParent = options.caseInsensitive === true ? split.parent.toLowerCase() : split.parent;
  const cmpRepo = options.caseInsensitive === true ? normalizedRepo.toLowerCase() : normalizedRepo;
  const cmpRoot = options.caseInsensitive === true ? resolvedRoot.toLowerCase() : resolvedRoot;

  if (!isStrictDescendant(cmpParent, cmpRoot)) {
    return { ok: false, error: "Worktree folder must stay inside the repository parent directory." };
  }
  if (
    cmpRoot === cmpRepo ||
    isStrictDescendant(cmpRepo, cmpRoot) ||
    isStrictDescendant(cmpRoot, cmpRepo)
  ) {
    return { ok: false, error: "Worktree folder cannot be inside or overlap the repository checkout." };
  }
  if (containsGitMetadataSegment(resolvedRoot)) {
    return { ok: false, error: "Worktree folder cannot target a .git metadata directory." };
  }

  return {
    ok: true,
    rootPath: resolvedRoot,
    displayFolder: expandedPattern,
  };
}

/** Resolves a single lane's worktree path strictly inside the validated worktree root. */
export function resolveLaneWorktreePath(
  repoPath: string,
  repoName: string,
  folderPattern: string,
  slug: string,
  laneSuffix: string,
  options: ResolveWorktreeRootOptions = {},
):
  | { readonly ok: true; readonly worktreePath: string; readonly rootPath: string; readonly displayFolder: string }
  | WorktreePathError {
  const root = resolveWorktreeRoot(repoPath, repoName, folderPattern, options);
  if (!root.ok) return root;
  const safeSlug = buildFanoutSlug(slug);
  const safeSuffix = sanitizeLaneBranchSuffix(laneSuffix);
  const candidate = normalizePosixPath(`${root.rootPath}/${safeSlug}/${safeSuffix}`);
  if (!isStrictDescendant(root.rootPath, candidate)) {
    return { ok: false, error: "Lane worktree path escaped the worktree folder." };
  }
  if (containsGitMetadataSegment(candidate)) {
    return { ok: false, error: "Lane worktree path cannot contain a .git segment." };
  }
  return {
    ok: true,
    worktreePath: candidate,
    rootPath: root.rootPath,
    displayFolder: root.displayFolder,
  };
}

/** Formats minutes until projected quota cap concisely (for example, "22m" or "1h 10m"). */
export function formatCapMinutes(minutes: number): string {
  const rounded = Math.max(1, Math.round(minutes));
  if (rounded < 60) return `${rounded}m`;
  const hours = Math.floor(rounded / 60);
  const rem = rounded % 60;
  return rem === 0 ? `${hours}h` : `${hours}h ${rem}m`;
}

function isQuotaHealthyAndFresh(quota: FanoutAgentQuota): boolean {
  if (quota.signedIn === false) return false;
  if (quota.payAsYouGo === true) return false;
  if (quota.stale === true) return false;
  if (quota.status !== undefined && quota.status !== "ok") return false;
  return quota.remainingPercent !== null && Number.isFinite(quota.remainingPercent);
}

/**
 * Per-lane quota nudge: flags any lane whose chosen agent has < 15% fresh quota
 * left when another healthy, fresh, signed-in provider has >= 50% quota left.
 */
export function evaluateLaneQuotaNudge(
  lane: Pick<FanoutLaneDraft, "id" | "agentKind">,
  quotas: readonly FanoutAgentQuota[],
): FanoutLaneQuotaNudge | null {
  const current = quotas.find((q) => q.agentKind === lane.agentKind);
  if (
    current === undefined ||
    !isQuotaHealthyAndFresh(current) ||
    current.remainingPercent === null ||
    current.remainingPercent >= LAUNCHER_NUDGE_LOW_PERCENT
  ) {
    return null;
  }

  const bestAlt = quotas
    .filter(
      (q) =>
        q.agentKind !== lane.agentKind &&
        isQuotaHealthyAndFresh(q) &&
        q.remainingPercent !== null &&
        q.remainingPercent >= LAUNCHER_ALT_MIN_PERCENT,
    )
    .sort((a, b) => (b.remainingPercent ?? 0) - (a.remainingPercent ?? 0))[0];

  if (bestAlt === undefined || bestAlt.remainingPercent === null) return null;

  const capInLabel =
    typeof current.capInMinutes === "number" && Number.isFinite(current.capInMinutes) && current.capInMinutes > 0
      ? formatCapMinutes(current.capInMinutes)
      : undefined;
  const message =
    capInLabel !== undefined ? `May cap in ${capInLabel}.` : `At ${Math.round(current.remainingPercent)}% left.`;
  const actionLabel = `Use ${bestAlt.label}`;

  return {
    laneId: lane.id,
    currentAgentKind: lane.agentKind,
    currentRemainingPercent: current.remainingPercent,
    suggestedAgentKind: bestAlt.agentKind,
    suggestedLabel: bestAlt.label,
    suggestedRemainingPercent: bestAlt.remainingPercent,
    ...(capInLabel === undefined ? {} : { capInLabel }),
    message,
    actionLabel,
    fullText: `${message} ${actionLabel}`,
  };
}

/** Alias for per-lane quota nudge selection. */
export const pickFanoutQuotaNudge = evaluateLaneQuotaNudge;

/** Report-only lanes can never be selected for branch merge back. */
export function isLaneMergeSelectable(lane: Pick<FanoutLaneRun, "reportOnly" | "status">): boolean {
  return !lane.reportOnly && lane.status === "ready";
}

/**
 * Returns the ordered subset of lanes eligible for local merge back.
 * Preserves lane order and strictly excludes report-only or non-ready lanes.
 */
export function selectLanesForLocalMerge(
  lanes: readonly FanoutLaneRun[],
  selectedLaneIds: readonly string[],
): readonly FanoutLaneRun[] {
  const selectedSet = new Set(selectedLaneIds);
  return lanes.filter((lane) => selectedSet.has(lane.id) && isLaneMergeSelectable(lane));
}

export interface MergeCheckSelectionExpectation {
  readonly runId?: string;
  readonly selectionGeneration?: number;
  readonly repoPath: string;
  readonly baseBranch: string;
  readonly baseSha?: string;
  readonly requireWorktreePath?: boolean;
  readonly lanes: readonly {
    readonly branch: string;
    readonly headSha?: string;
    readonly worktreePath?: string;
  }[];
}

/**
 * Strictly checks whether a completed scratch conflict check matches the exact
 * current run, selection generation, repository, base branch + valid SHA, and
 * ordered selected branch tips (including worktreePath agreement when present).
 * Never skips missing SHAs or missing worktreePath agreement.
 */
export function doesMergeCheckMatchSelection(
  check: FanoutMergeConflictCheck | null | undefined,
  expected: MergeCheckSelectionExpectation,
): boolean {
  if (check === null || check === undefined) return false;
  if (!check.ok || check.kind !== "clean") return false;
  if (normalizePosixPath(check.repoPath) !== normalizePosixPath(expected.repoPath)) return false;
  if (check.baseBranch !== expected.baseBranch) return false;

  // Require complete valid base SHA on both sides (H8).
  if (
    expected.baseSha === undefined ||
    !isValidGitCommitSha(expected.baseSha) ||
    !isValidGitCommitSha(check.baseSha) ||
    check.baseSha !== expected.baseSha
  ) {
    return false;
  }

  // Require exact runId binding whenever runId is expected or present on check (H8).
  if (expected.runId !== undefined || check.runId !== undefined) {
    if (!expected.runId || check.runId !== expected.runId) return false;
  }

  // Require exact selectionGeneration binding whenever expected or present on check (H8).
  if (expected.selectionGeneration !== undefined || check.selectionGeneration !== undefined) {
    if (
      expected.selectionGeneration === undefined ||
      check.selectionGeneration !== expected.selectionGeneration
    ) {
      return false;
    }
  }

  if (check.pinnedBranches.length !== expected.lanes.length || expected.lanes.length === 0) return false;
  for (let i = 0; i < expected.lanes.length; i += 1) {
    const lane = expected.lanes[i]!;
    const pinned = check.pinnedBranches[i]!;
    if (pinned.branch !== lane.branch) return false;
    // Require complete valid lane headSha on both sides (H8).
    if (
      lane.headSha === undefined ||
      !isValidGitCommitSha(lane.headSha) ||
      !isValidGitCommitSha(pinned.headSha) ||
      pinned.headSha !== lane.headSha
    ) {
      return false;
    }
    // Strict worktreePath agreement: never skip when only one side omits it (H2).
    const hasPinnedPath = pinned.worktreePath !== undefined && pinned.worktreePath.length > 0;
    const hasLanePath = lane.worktreePath !== undefined && lane.worktreePath.length > 0;
    if (expected.requireWorktreePath === true || hasPinnedPath || hasLanePath) {
      if (!hasPinnedPath || !hasLanePath || pinned.worktreePath !== lane.worktreePath) {
        return false;
      }
    }
  }
  return true;
}

/**
 * Checks whether a failed or clean conflict check belongs to the active run,
 * repository, base branch, and selection generation (H9).
 */
export function doesMergeCheckBelongToAttempt(
  check: FanoutMergeConflictCheck | null | undefined,
  expected: {
    readonly runId?: string;
    readonly selectionGeneration?: number;
    readonly repoPath: string;
    readonly baseBranch: string;
  },
): boolean {
  if (check === null || check === undefined) return false;
  if (normalizePosixPath(check.repoPath) !== normalizePosixPath(expected.repoPath)) return false;
  if (check.baseBranch !== expected.baseBranch) return false;
  if (expected.runId !== undefined || check.runId !== undefined) {
    if (!expected.runId || check.runId !== expected.runId) return false;
  }
  if (expected.selectionGeneration !== undefined || check.selectionGeneration !== undefined) {
    if (
      expected.selectionGeneration === undefined ||
      check.selectionGeneration !== expected.selectionGeneration
    ) {
      return false;
    }
  }
  return true;
}

/**
 * Checks whether a merge result belongs strictly to the active run, repository,
 * base branch, and live lane state so another run's result can never unlock Push (H9).
 */
export function doesMergeResultMatchRun(
  result: FanoutMergeResult | null | undefined,
  expected: {
    readonly runId: string | null;
    readonly repoPath: string;
    readonly baseBranch: string;
    readonly knownBranches: ReadonlySet<string>;
    readonly anyLaneWorking: boolean;
  },
): boolean {
  if (result === null || result === undefined) return false;
  if (expected.runId === null || expected.runId.length === 0) return false;
  if (result.runId !== expected.runId) return false;
  if (
    result.repoPath === undefined ||
    normalizePosixPath(result.repoPath) !== normalizePosixPath(expected.repoPath)
  ) {
    return false;
  }
  if (result.baseBranch !== expected.baseBranch) return false;
  if (result.ok) {
    if (expected.anyLaneWorking) return false;
    if (!result.mergedBranches.every((b) => expected.knownBranches.has(b))) return false;
  }
  return true;
}

/**
 * Checks whether a repository preflight matches the currently selected host,
 * repository path, and base branch before enabling Start (Medium 1).
 */
export function doesPreflightMatchBrief(
  preflight: FanoutRepoPreflight | null | undefined,
  brief: Pick<FanoutBrief, "hostId" | "repoPath" | "baseBranch">,
): boolean {
  if (preflight === null || preflight === undefined) return false;
  if (preflight.hostId !== undefined && preflight.hostId !== brief.hostId) return false;
  const briefRepo = normalizePosixPath(brief.repoPath);
  const candidates: string[] = [];
  if (preflight.requestedRepoPath !== undefined && preflight.requestedRepoPath.length > 0) {
    candidates.push(normalizePosixPath(preflight.requestedRepoPath));
  }
  if (
    preflight.repoTopLevel !== undefined &&
    preflight.repoTopLevel !== null &&
    preflight.repoTopLevel.length > 0
  ) {
    candidates.push(normalizePosixPath(preflight.repoTopLevel));
  }
  if (candidates.length > 0 && !candidates.includes(briefRepo)) {
    return false;
  }
  if (preflight.ok && preflight.baseBranch !== null && preflight.baseBranch !== brief.baseBranch.trim()) {
    return false;
  }
  return true;
}

/** Reorders lanes for Step 3 merge-order controls (up/down buttons or drag). */
export function reorderFanoutLanes<T>(lanes: readonly T[], fromIndex: number, toIndex: number): T[] {
  if (
    fromIndex < 0 ||
    fromIndex >= lanes.length ||
    toIndex < 0 ||
    toIndex >= lanes.length ||
    fromIndex === toIndex
  ) {
    return [...lanes];
  }
  const copy = [...lanes];
  const [moved] = copy.splice(fromIndex, 1);
  if (moved === undefined) return copy;
  copy.splice(toIndex, 0, moved);
  return copy;
}

const defaultLaneTemplates: readonly {
  readonly roleName: string;
  readonly branchSuffix: string;
  readonly instruction: string;
  readonly defaultAgent: string;
  readonly reportOnly: boolean;
}[] = [
  {
    roleName: "Implement",
    branchSuffix: "implement",
    instruction: "Write the change. Small commits.",
    defaultAgent: "codex",
    reportOnly: false,
  },
  {
    roleName: "Tests",
    branchSuffix: "tests",
    instruction: "Write failing tests from the brief first, then run them against Implement.",
    defaultAgent: "agy",
    reportOnly: false,
  },
  {
    roleName: "Review",
    branchSuffix: "review",
    instruction: "Read the other branches and report. Change nothing.",
    defaultAgent: "claude",
    reportOnly: true,
  },
  {
    roleName: "Edge cases",
    branchSuffix: "edge-cases",
    instruction: "Probe failure paths, bounds, and regressions on a separate branch.",
    defaultAgent: "codex",
    reportOnly: false,
  },
];

/** Builds default 2, 3, or 4 distinct fan-out lane drafts using available agents when supplied. */
export function createDefaultFanoutLanes(
  count: WorktreeMaxLanes = defaultSettingsPreferences.worktreeMaxLanes,
  availableAgentKinds: readonly string[] = ["codex", "agy", "claude"],
): FanoutLaneDraft[] {
  const templates = defaultLaneTemplates.slice(0, count);
  const fallbackAgents = availableAgentKinds.length > 0 ? availableAgentKinds : ["codex", "agy", "claude"];
  return templates.map((tpl, idx) => {
    const pickedAgent = fallbackAgents.includes(tpl.defaultAgent)
      ? tpl.defaultAgent
      : fallbackAgents[idx % fallbackAgents.length] ?? "codex";
    return {
      id: `lane-${idx + 1}`,
      index: idx,
      roleName: tpl.roleName,
      branchSuffix: tpl.branchSuffix,
      instruction: tpl.instruction,
      agentKind: pickedAgent,
      reportOnly: tpl.reportOnly,
    };
  });
}

/**
 * Resizes a lane draft array to 2, 3, or 4 lanes while preserving existing edits
 * by lane identity (including previously hidden drafts passed via `preservedById`)
 * and avoiding duplicate default role names when growing.
 */
export function resizeFanoutLanes(
  current: readonly FanoutLaneDraft[],
  count: WorktreeMaxLanes,
  availableAgentKinds: readonly string[] = ["codex", "agy", "claude"],
  preservedById?: Readonly<Record<string, FanoutLaneDraft>>,
): FanoutLaneDraft[] {
  const defaults = createDefaultFanoutLanes(count, availableAgentKinds);
  const usedRoles = new Set<string>();
  const usedSuffixes = new Set<string>();
  const result: FanoutLaneDraft[] = [];

  for (let idx = 0; idx < count; idx += 1) {
    const defaultLane = defaults[idx]!;
    const existing = current[idx] ?? preservedById?.[defaultLane.id];
    if (existing !== undefined) {
      usedRoles.add(existing.roleName.trim().toLowerCase());
      usedSuffixes.add(sanitizeLaneBranchSuffix(existing.branchSuffix || existing.roleName, idx + 1));
      result.push({ ...existing, index: idx });
      continue;
    }

    const unusedTemplate =
      defaultLaneTemplates.find(
        (tpl) =>
          !usedRoles.has(tpl.roleName.toLowerCase()) && !usedSuffixes.has(tpl.branchSuffix.toLowerCase()),
      ) ?? null;

    if (unusedTemplate !== null) {
      const fallbackAgents = availableAgentKinds.length > 0 ? availableAgentKinds : ["codex", "agy", "claude"];
      const pickedAgent = fallbackAgents.includes(unusedTemplate.defaultAgent)
        ? unusedTemplate.defaultAgent
        : fallbackAgents[idx % fallbackAgents.length] ?? "codex";
      usedRoles.add(unusedTemplate.roleName.toLowerCase());
      usedSuffixes.add(unusedTemplate.branchSuffix.toLowerCase());
      result.push({
        id: defaultLane.id,
        index: idx,
        roleName: unusedTemplate.roleName,
        branchSuffix: unusedTemplate.branchSuffix,
        instruction: unusedTemplate.instruction,
        agentKind: pickedAgent,
        reportOnly: unusedTemplate.reportOnly,
      });
    } else {
      const fallbackRole = `Lane ${idx + 1}`;
      const fallbackSuffix = `lane-${idx + 1}`;
      usedRoles.add(fallbackRole.toLowerCase());
      usedSuffixes.add(fallbackSuffix);
      result.push({
        ...defaultLane,
        index: idx,
        roleName: fallbackRole,
        branchSuffix: fallbackSuffix,
        reportOnly: false,
      });
    }
  }

  return result;
}

export interface ValidateFanoutBriefOptions {
  readonly requirePreflight?: boolean;
}

/** Validates a FanoutBrief and optional preflight result before starting agents. */
export function validateFanoutBrief(
  brief: FanoutBrief,
  preflight?: FanoutRepoPreflight | null,
  options: ValidateFanoutBriefOptions = {},
): readonly string[] {
  const errors: string[] = [];

  if (preflight === undefined || preflight === null || !doesPreflightMatchBrief(preflight, brief)) {
    if (options.requirePreflight === true) {
      errors.push("Verify repository status before starting a fan-out.");
    }
  } else if (!preflight.gitSupported) {
    errors.push(preflight.error ?? "Git 2.17 or newer is required for worktree fan-out.");
  } else if (!preflight.isGitRepo) {
    errors.push(preflight.error ?? "Selected folder is not a git repository.");
  } else if (preflight.inProgressOperation !== undefined && preflight.inProgressOperation !== null) {
    errors.push(
      preflight.error ??
        `Repository has an in-progress ${preflight.inProgressOperation}. Finish or abort it first.`,
    );
  } else if (!preflight.isClean) {
    errors.push(preflight.error ?? "Working tree has uncommitted changes. Commit or stash them first.");
  } else if (preflight.baseBranch === null) {
    errors.push(preflight.error ?? "Check out a local branch before starting a fan-out.");
  } else if (!preflight.ok) {
    errors.push(preflight.error ?? "Repository preflight failed.");
  }

  if (brief.prompt.trim().length === 0) {
    errors.push("Enter a brief describing what the lanes should build.");
  }
  if (!isValidLocalBranchName(brief.baseBranch.trim())) {
    errors.push("Select a valid base branch.");
  }
  if (brief.lanes.length < MIN_FANOUT_LANES || brief.lanes.length > MAX_FANOUT_LANES) {
    errors.push(`Choose between ${MIN_FANOUT_LANES} and ${MAX_FANOUT_LANES} lanes.`);
  }

  const rootRes = resolveWorktreeRoot(brief.repoPath, brief.repoName, brief.worktreeFolderPattern);
  if (!rootRes.ok) {
    errors.push(rootRes.error);
  }

  const prefixError = validateWorktreeBranchPrefix(brief.branchPrefix);
  if (prefixError !== null) {
    errors.push(prefixError);
  }

  const slug = buildFanoutSlug(brief.title || brief.prompt);
  const seenBranches = new Set<string>();
  const seenPaths = new Set<string>();

  for (const lane of brief.lanes) {
    if (lane.roleName.trim().length === 0) {
      errors.push(`Lane ${lane.index + 1} needs a role name.`);
    }
    if (lane.reportOnly) continue;

    const suffix = sanitizeLaneBranchSuffix(lane.branchSuffix || lane.roleName, lane.index + 1);
    const branchRes = buildLaneBranchName(brief.branchPrefix, slug, suffix);
    if (!branchRes.ok) {
      errors.push(`Lane ${lane.index + 1}: ${branchRes.error}`);
    } else if (seenBranches.has(branchRes.branch)) {
      errors.push(`Duplicate lane branch ${branchRes.branch}. Give each lane a distinct suffix.`);
    } else {
      seenBranches.add(branchRes.branch);
    }

    if (rootRes.ok) {
      const pathRes = resolveLaneWorktreePath(
        brief.repoPath,
        brief.repoName,
        brief.worktreeFolderPattern,
        slug,
        suffix,
      );
      if (!pathRes.ok) {
        errors.push(`Lane ${lane.index + 1}: ${pathRes.error}`);
      } else if (seenPaths.has(pathRes.worktreePath)) {
        errors.push(`Duplicate worktree path ${pathRes.worktreePath}.`);
      } else {
        seenPaths.add(pathRes.worktreePath);
      }
    }
  }

  return errors;
}

/** Summarizes lane statuses for the Step 2 run strip header. */
export function summarizeRunLanes(lanes: readonly FanoutLaneRun[]): FanoutRunSummary {
  let working = 0;
  let needsYou = 0;
  let ready = 0;
  let error = 0;
  let stopped = 0;

  for (const lane of lanes) {
    switch (lane.status) {
      case "starting":
      case "working":
        working += 1;
        break;
      case "needs_you":
        needsYou += 1;
        break;
      case "ready":
        ready += 1;
        break;
      case "error":
        error += 1;
        break;
      case "stopped":
        stopped += 1;
        break;
    }
  }

  const parts: string[] = [];
  if (working > 0) parts.push(`${working} working`);
  if (needsYou > 0) parts.push(`${needsYou} needs you`);
  if (ready > 0) parts.push(`${ready} ready`);
  if (error > 0) parts.push(`${error} error`);
  if (stopped > 0) parts.push(`${stopped} stopped`);

  return {
    total: lanes.length,
    working,
    needsYou,
    ready,
    error,
    stopped,
    summaryText: parts.join(" · "),
  };
}

/** Counts how many worktrees a brief will create (non-report-only lanes). */
export function countWorktreeLanes(lanes: readonly Pick<FanoutLaneDraft, "reportOnly">[]): number {
  let count = 0;
  for (const lane of lanes) {
    if (!lane.reportOnly) count += 1;
  }
  return count;
}
