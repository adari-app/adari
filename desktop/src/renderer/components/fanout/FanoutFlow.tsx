// Halo v2 3-Step Worktree Multi-Agent Fan-Out UI:
// Step 1: Brief & lane configuration (affirmative preflight gate, draft
//         preservation across lane count changes, and healthy/fresh quota nudges)
// Step 2: Live Run Strip + active lane viewport
// Step 3: Local-only Merge Back (run-scoped live state, exact-tip scratch check
//         enforcement, report-only exclusion, cleanup toggle, and locked Push)

import type { ReactNode } from "react";
import { useMemo, useState } from "react";

import {
  buildFanoutSlug,
  countWorktreeLanes,
  doesMergeCheckBelongToAttempt,
  doesMergeCheckMatchSelection,
  doesMergeResultMatchRun,
  doesPreflightMatchBrief,
  evaluateLaneQuotaNudge,
  isLaneMergeSelectable,
  normalizePosixPath,
  reorderFanoutLanes,
  resizeFanoutLanes,
  resolveWorktreeRoot,
  sanitizeLaneBranchSuffix,
  selectLanesForLocalMerge,
  validateFanoutBrief,
  type FanoutAgentQuota,
  type FanoutBrief,
  type FanoutLaneDraft,
  type FanoutLaneRun,
  type FanoutMergeCheckBinding,
  type FanoutMergeConflictCheck,
  type FanoutMergeLaneTarget,
  type FanoutMergeResult,
  type FanoutRepoPreflight,
  type FanoutRun,
  type FanoutStep,
} from "../../../shared/fanout";
import type { WorktreeMaxLanes } from "../../../shared/settings";
import { LAUNCHER_NUDGE_LOW_PERCENT } from "../../../shared/usage-quota";
import { CheckIcon, CloseIcon, CopyIcon } from "../../icons";
import "../../styles/fanout.css";
import { AgentGlyph, agentName } from "../agent-kind";
import { FanoutRunStrip } from "./FanoutRunStrip";

export interface FanoutRepoOption {
  readonly repoPath: string;
  readonly repoName: string;
  readonly baseBranches: readonly string[];
}

export interface FanoutHostOption {
  readonly hostId: string;
  readonly label: string;
}

export interface FanoutFlowProps {
  readonly step: FanoutStep;
  readonly brief: FanoutBrief;
  readonly run?: FanoutRun | null;
  readonly preflight?: FanoutRepoPreflight | null;
  readonly quotas?: readonly FanoutAgentQuota[];
  readonly repos?: readonly FanoutRepoOption[];
  readonly hosts?: readonly FanoutHostOption[];
  readonly selectedLaneId?: string;
  readonly startedAgoLabel?: string;
  readonly mergeSelectedLaneIds?: readonly string[];
  readonly mergeConflictCheck?: FanoutMergeConflictCheck | null;
  readonly mergeResult?: FanoutMergeResult | null;
  readonly mergeTestsLabel?: string;
  readonly isStarting?: boolean;
  readonly isCheckingMerge?: boolean;
  readonly isMerging?: boolean;
  readonly onChangeBrief?: (next: FanoutBrief) => void;
  readonly onStepChange?: (next: FanoutStep) => void;
  readonly onStart?: (brief: FanoutBrief) => void;
  readonly onCancel?: () => void;
  readonly onClose?: () => void;
  readonly onSelectLane?: (laneId: string) => void;
  readonly onOpenChat?: (laneId: string) => void;
  readonly onOpenReview?: (laneId: string) => void;
  readonly onOpenReport?: (laneId: string) => void;
  readonly onCopyPatch?: (laneId: string) => void;
  readonly onStopAll?: () => void;
  readonly onReorderLanes?: (fromIndex: number, toIndex: number) => void;
  readonly onToggleMergeLane?: (laneId: string) => void;
  readonly onToggleCleanupAfterMerge?: (next: boolean) => void;
  readonly onRecheckMerge?: (
    orderedBranches: readonly string[],
    orderedTargets?: readonly FanoutMergeLaneTarget[],
    binding?: FanoutMergeCheckBinding,
  ) => void;
  readonly onExecuteLocalMerge?: (
    selectedBranches: readonly string[],
    cleanupAfterMerge: boolean,
    selectedTargets?: readonly FanoutMergeLaneTarget[],
    binding?: FanoutMergeCheckBinding,
  ) => void;
  readonly onOpenPush?: () => void;
  readonly onDismissRun?: () => void;
  readonly renderActiveLaneContent?: (lane: FanoutLaneRun) => ReactNode;
}

export function isFanoutSubmitShortcut(event: {
  readonly key: string;
  readonly metaKey: boolean;
  readonly ctrlKey: boolean;
  readonly altKey: boolean;
  readonly shiftKey: boolean;
}): boolean {
  return event.key === "Enter" && (event.metaKey || event.ctrlKey) && !event.altKey && !event.shiftKey;
}

function FanoutIcon({ size = 15 }: { readonly size?: number }) {
  return (
    <svg
      width={size}
      height={size}
      viewBox="0 0 24 24"
      fill="none"
      stroke="currentColor"
      strokeWidth={1.6}
      strokeLinecap="round"
      strokeLinejoin="round"
      aria-hidden="true"
    >
      <circle cx="5" cy="12" r="2" />
      <circle cx="19" cy="5" r="2" />
      <circle cx="19" cy="12" r="2" />
      <circle cx="19" cy="19" r="2" />
      <path d="M7 12h10M7 11c4.5 0 5-6 10-6M7 13c4.5 0 5 6 10 6" />
    </svg>
  );
}

function BranchIcon({ size = 14 }: { readonly size?: number }) {
  return (
    <svg
      width={size}
      height={size}
      viewBox="0 0 24 24"
      fill="none"
      stroke="currentColor"
      strokeWidth={1.6}
      strokeLinecap="round"
      strokeLinejoin="round"
      aria-hidden="true"
    >
      <circle cx="6.5" cy="5.5" r="2" />
      <circle cx="6.5" cy="18.5" r="2" />
      <circle cx="17.5" cy="7.5" r="2" />
      <path d="M6.5 7.5v9M17.5 9.5c0 4-5 4.2-10 7" />
    </svg>
  );
}

function LockIcon({ size = 14 }: { readonly size?: number }) {
  return (
    <svg
      width={size}
      height={size}
      viewBox="0 0 24 24"
      fill="none"
      stroke="currentColor"
      strokeWidth={1.6}
      strokeLinecap="round"
      strokeLinejoin="round"
      aria-hidden="true"
    >
      <rect x="5" y="10.5" width="14" height="10" rx="2" />
      <path d="M8.5 10.5V8a3.5 3.5 0 0 1 7 0v2.5" />
    </svg>
  );
}

function MergeIcon({ size = 14 }: { readonly size?: number }) {
  return (
    <svg
      width={size}
      height={size}
      viewBox="0 0 24 24"
      fill="none"
      stroke="currentColor"
      strokeWidth={1.6}
      strokeLinecap="round"
      strokeLinejoin="round"
      aria-hidden="true"
    >
      <circle cx="6.5" cy="5.5" r="2" />
      <circle cx="6.5" cy="18.5" r="2" />
      <circle cx="17.5" cy="15.5" r="2" />
      <path d="M6.5 7.5v9M6.5 8c0 4.5 4.5 7.5 9 7.5" />
    </svg>
  );
}

function PushIcon({ size = 14 }: { readonly size?: number }) {
  return (
    <svg
      width={size}
      height={size}
      viewBox="0 0 24 24"
      fill="none"
      stroke="currentColor"
      strokeWidth={1.6}
      strokeLinecap="round"
      strokeLinejoin="round"
      aria-hidden="true"
    >
      <path d="M12 15V4M7 9l5-5 5 5M5 19.5h14" />
    </svg>
  );
}

function GripIcon({ size = 14 }: { readonly size?: number }) {
  return (
    <svg
      width={size}
      height={size}
      viewBox="0 0 24 24"
      fill="none"
      stroke="currentColor"
      strokeWidth={2.2}
      strokeLinecap="round"
      aria-hidden="true"
    >
      <path d="M9 6h.01M15 6h.01M9 12h.01M15 12h.01M9 18h.01M15 18h.01" />
    </svg>
  );
}

function ChevronUpSmall({ size = 12 }: { readonly size?: number }) {
  return (
    <svg
      width={size}
      height={size}
      viewBox="0 0 24 24"
      fill="none"
      stroke="currentColor"
      strokeWidth={1.8}
      strokeLinecap="round"
      strokeLinejoin="round"
      aria-hidden="true"
    >
      <path d="m6 15 6-6 6 6" />
    </svg>
  );
}

function ChevronDownSmall({ size = 12 }: { readonly size?: number }) {
  return (
    <svg
      width={size}
      height={size}
      viewBox="0 0 24 24"
      fill="none"
      stroke="currentColor"
      strokeWidth={1.8}
      strokeLinecap="round"
      strokeLinejoin="round"
      aria-hidden="true"
    >
      <path d="m6 9 6 6 6-6" />
    </svg>
  );
}

function Stepper({ step }: { readonly step: FanoutStep }) {
  const stepClass = (target: FanoutStep) => (step === target ? "on" : step > target ? "dn" : "");
  return (
    <ol className="fo-steps" aria-label="Fan-out steps">
      <li className={stepClass(1)} aria-current={step === 1 ? "step" : undefined}>
        <span className="n">1</span>Brief
      </li>
      <li className="ln" aria-hidden="true" />
      <li className={stepClass(2)} aria-current={step === 2 ? "step" : undefined}>
        <span className="n">2</span>Run
      </li>
      <li className="ln" aria-hidden="true" />
      <li className={stepClass(3)} aria-current={step === 3 ? "step" : undefined}>
        <span className="n">3</span>Merge back
      </li>
    </ol>
  );
}

function preflightRemediationMessage(preflight: FanoutRepoPreflight): string {
  if (!preflight.gitSupported) {
    return (
      preflight.error ??
      "Git 2.17 or newer is required for worktree fan-out. Upgrade git on this machine to continue."
    );
  }
  if (!preflight.isGitRepo) {
    return preflight.error ?? "Selected folder is not a git repository. Pick a git checkout to continue.";
  }
  if (preflight.inProgressOperation !== undefined && preflight.inProgressOperation !== null) {
    return (
      preflight.error ??
      `Repository has an in-progress ${preflight.inProgressOperation}. Finish or abort it before starting a fan-out.`
    );
  }
  if (!preflight.isClean) {
    const count = preflight.dirtyFiles.length;
    const countText = count > 0 ? ` (${count} changed ${count === 1 ? "file" : "files"})` : "";
    return `Working tree has uncommitted changes${countText}. Commit or stash them before starting a fan-out.`;
  }
  return preflight.error ?? "Check out a local branch before starting a fan-out.";
}

function testStatusLine(lane: FanoutLaneRun): string | null {
  if (lane.testSummary && lane.testSummary.trim().length > 0) return lane.testSummary;
  switch (lane.testStatus) {
    case "passed":
      return "Tests passed";
    case "failed":
      return "Tests failed";
    case "running":
      return "Tests running";
    case "none":
      return null;
  }
}

function applyLaneAgentPick(
  lane: FanoutLaneDraft,
  agentKind: string,
  quota: FanoutAgentQuota | undefined,
): FanoutLaneDraft {
  const { modelLabel: _previousModel, ...rest } = lane;
  if (quota?.modelLabel !== undefined && quota.modelLabel.trim().length > 0) {
    return { ...rest, agentKind, modelLabel: quota.modelLabel };
  }
  return { ...rest, agentKind };
}

function mergeConflictCheckKey(check: FanoutMergeConflictCheck | null): string | null {
  if (check === null) return null;
  return [
    check.runId ?? "",
    check.selectionGeneration ?? "",
    check.checkedAt,
    check.kind,
    normalizePosixPath(check.repoPath),
    check.baseBranch,
    check.baseSha,
    check.pinnedBranches.map((p) => `${p.branch}@${p.headSha}@${p.worktreePath ?? ""}`).join(","),
  ].join("|");
}

function buildMergeSelectionFingerprint(params: {
  readonly runId: string | null;
  readonly repoPath: string;
  readonly baseBranch: string;
  readonly baseSha: string | undefined;
  readonly lanes: readonly FanoutLaneRun[];
  readonly selectedIds: readonly string[];
}): string {
  const laneSig = params.lanes
    .map(
      (lane) =>
        `${lane.id}:${lane.status}:${lane.reportOnly ? "1" : "0"}:${lane.branch}:${lane.worktreePath}:${lane.headSha ?? ""}`,
    )
    .join(";");
  return [
    params.runId ?? "",
    normalizePosixPath(params.repoPath),
    params.baseBranch,
    params.baseSha ?? "",
    laneSig,
    params.selectedIds.join(","),
  ].join("|");
}

function joinOrderedLiveLanes(
  liveLanes: readonly FanoutLaneRun[],
  orderedIds: readonly string[] | undefined,
): readonly FanoutLaneRun[] {
  if (orderedIds === undefined || orderedIds.length === 0) return liveLanes;
  const byId = new Map(liveLanes.map((lane) => [lane.id, lane]));
  const joined: FanoutLaneRun[] = [];
  const seen = new Set<string>();
  for (const id of orderedIds) {
    const live = byId.get(id);
    if (live !== undefined && !seen.has(id)) {
      joined.push(live);
      seen.add(id);
    }
  }
  for (const lane of liveLanes) {
    if (!seen.has(lane.id)) {
      joined.push(lane);
      seen.add(lane.id);
    }
  }
  return joined;
}

export function FanoutFlow({
  step,
  brief,
  run = null,
  preflight = null,
  quotas = [],
  repos = [],
  hosts = [],
  selectedLaneId,
  startedAgoLabel,
  mergeSelectedLaneIds,
  mergeConflictCheck = null,
  mergeResult = null,
  mergeTestsLabel,
  isStarting = false,
  isCheckingMerge = false,
  isMerging = false,
  onChangeBrief,
  onStepChange,
  onStart,
  onCancel,
  onClose,
  onSelectLane,
  onOpenChat,
  onOpenReview,
  onOpenReport,
  onCopyPatch,
  onStopAll,
  onReorderLanes,
  onToggleMergeLane,
  onToggleCleanupAfterMerge,
  onRecheckMerge,
  onExecuteLocalMerge,
  onOpenPush,
  onDismissRun,
  renderActiveLaneContent,
}: FanoutFlowProps) {
  // Preserve Step 1 draft edits by lane ID across 4 -> 2 -> 4 resizes.
  const [preservedDrafts, setPreservedDrafts] = useState<Readonly<Record<string, FanoutLaneDraft>>>({});

  // All Step 2 & Step 3 local state is keyed strictly by run.id and joined against live run.lanes.
  const [selectedLaneByRunId, setSelectedLaneByRunId] = useState<Readonly<Record<string, string>>>({});
  const [laneOrderByRunId, setLaneOrderByRunId] = useState<Readonly<Record<string, readonly string[]>>>({});
  const [mergeSelectionByRunId, setMergeSelectionByRunId] = useState<
    Readonly<Record<string, readonly string[]>>
  >({});
  const [cleanupOverrideByRunId, setCleanupOverrideByRunId] = useState<Readonly<Record<string, boolean>>>({});
  const [dragFromIndex, setDragFromIndex] = useState<number | null>(null);
  const [dragOverIndex, setDragOverIndex] = useState<number | null>(null);

  const runId = run?.id ?? null;
  const liveRunLanes = run?.lanes ?? [];
  const activeRepoPath = run?.brief.repoPath ?? brief.repoPath;
  const activeBaseBranch = run?.brief.baseBranch ?? brief.baseBranch;

  // Step 1 preflight scope tracking (Medium 1): key preflight by current (hostId, repoPath, baseBranch)
  // so switching repos while an old preflight prop remains never enables Start.
  const currentBriefScopeKey = `${brief.hostId}|${normalizePosixPath(brief.repoPath)}|${brief.baseBranch.trim()}`;
  const [preflightBinding, setPreflightBinding] = useState<{
    readonly preflight: FanoutRepoPreflight | null;
    readonly scopeKey: string;
  }>(() => ({ preflight, scopeKey: currentBriefScopeKey }));

  if (preflightBinding.preflight !== preflight) {
    setPreflightBinding({ preflight, scopeKey: currentBriefScopeKey });
  }

  const preflightHasExplicitRepo =
    preflight !== null &&
    ((preflight.requestedRepoPath !== undefined && preflight.requestedRepoPath.length > 0) ||
      (preflight.repoTopLevel !== undefined &&
        preflight.repoTopLevel !== null &&
        preflight.repoTopLevel.length > 0));

  const effectivePreflight =
    preflight !== null &&
    doesPreflightMatchBrief(preflight, brief) &&
    (preflightHasExplicitRepo || preflightBinding.scopeKey === currentBriefScopeKey)
      ? preflight
      : null;

  const activeLaneId =
    selectedLaneId ??
    (runId !== null ? selectedLaneByRunId[runId] : undefined) ??
    liveRunLanes[0]?.id ??
    "";

  const effectiveRunLanes = useMemo(() => {
    if (onReorderLanes !== undefined || runId === null) return liveRunLanes;
    return joinOrderedLiveLanes(liveRunLanes, laneOrderByRunId[runId]);
  }, [laneOrderByRunId, liveRunLanes, onReorderLanes, runId]);

  // Derive cleanup default from the current run until explicitly toggled for this run.id.
  const effectiveCleanup =
    onToggleCleanupAfterMerge !== undefined
      ? (run?.cleanupAfterMerge ?? true)
      : runId !== null && runId in cleanupOverrideByRunId
        ? cleanupOverrideByRunId[runId]!
        : (run?.cleanupAfterMerge ?? true);

  const defaultSelectedIds = useMemo(
    () => effectiveRunLanes.filter((lane) => isLaneMergeSelectable(lane)).map((lane) => lane.id),
    [effectiveRunLanes],
  );

  // Drop any lane IDs that no longer exist or are no longer selectable on live run.lanes.
  const effectiveSelectedIds = useMemo(() => {
    const rawSelected =
      mergeSelectedLaneIds ??
      (runId !== null ? mergeSelectionByRunId[runId] : undefined) ??
      defaultSelectedIds;
    const eligibleSet = new Set(defaultSelectedIds);
    return rawSelected.filter((id) => eligibleSet.has(id));
  }, [defaultSelectedIds, mergeSelectedLaneIds, mergeSelectionByRunId, runId]);

  // Track monotonically increasing selectionGeneration per runId across ANY reorder,
  // checkbox toggle, or live lane status/SHA transition (H8).
  const currentSelectionFingerprint = buildMergeSelectionFingerprint({
    runId,
    repoPath: activeRepoPath,
    baseBranch: activeBaseBranch,
    baseSha: run?.baseSha,
    lanes: effectiveRunLanes,
    selectedIds: effectiveSelectedIds,
  });

  const [generationTracker, setGenerationTracker] = useState<{
    readonly runId: string | null;
    readonly fingerprint: string;
    readonly generation: number;
  }>(() => ({
    runId,
    fingerprint: currentSelectionFingerprint,
    generation: 0,
  }));

  let currentGeneration = generationTracker.generation;
  if (generationTracker.runId !== runId) {
    currentGeneration = 0;
    setGenerationTracker({
      runId,
      fingerprint: currentSelectionFingerprint,
      generation: 0,
    });
  } else if (generationTracker.fingerprint !== currentSelectionFingerprint) {
    currentGeneration = generationTracker.generation + 1;
    setGenerationTracker({
      runId,
      fingerprint: currentSelectionFingerprint,
      generation: currentGeneration,
    });
  }

  // Record the generation at which each conflict check was first observed so an older
  // check can NEVER be revived by restoring a prior order/status (H8).
  const [seenCheckGens, setSeenCheckGens] = useState<Readonly<Record<string, number>>>({});
  const currentCheckKey = mergeConflictCheckKey(mergeConflictCheck);
  const scopedCheckKey = currentCheckKey !== null ? `${runId ?? ""}|${currentCheckKey}` : null;
  let observedCheckGeneration = currentGeneration;
  if (scopedCheckKey !== null) {
    if (scopedCheckKey in seenCheckGens) {
      observedCheckGeneration = seenCheckGens[scopedCheckKey]!;
    } else {
      observedCheckGeneration = currentGeneration;
      setSeenCheckGens((prev) =>
        scopedCheckKey in prev ? prev : { ...prev, [scopedCheckKey]: currentGeneration },
      );
    }
  }

  const availableAgentKinds = useMemo(() => {
    if (quotas.length > 0) return quotas.map((q) => q.agentKind);
    const fromLanes = brief.lanes.map((l) => l.agentKind);
    return Array.from(new Set([...fromLanes, "codex", "agy", "claude"]));
  }, [brief.lanes, quotas]);

  const slug = useMemo(() => buildFanoutSlug(brief.title || brief.prompt), [brief.prompt, brief.title]);
  const worktreeResolution = useMemo(
    () => resolveWorktreeRoot(brief.repoPath, brief.repoName, brief.worktreeFolderPattern),
    [brief.repoName, brief.repoPath, brief.worktreeFolderPattern],
  );

  // Affirmative, brief-matching preflight is required before Start can be enabled (Medium 1).
  const briefErrors = useMemo(
    () => validateFanoutBrief(brief, effectivePreflight, { requirePreflight: true }),
    [brief, effectivePreflight],
  );
  const preflightBlocking = effectivePreflight !== null && !effectivePreflight.ok;
  const nonPreflightErrors = useMemo(
    () => validateFanoutBrief(brief, null, { requirePreflight: false }),
    [brief],
  );
  const canStart = effectivePreflight?.ok === true && briefErrors.length === 0 && !isStarting;
  const worktreeCount = countWorktreeLanes(brief.lanes);
  const reportOnlyCount = brief.lanes.length - worktreeCount;

  const updateBrief = (patch: Partial<FanoutBrief>) => {
    onChangeBrief?.({ ...brief, ...patch });
  };

  const updateLane = (laneId: string, updater: (lane: FanoutLaneDraft) => FanoutLaneDraft) => {
    const nextLanes = brief.lanes.map((lane) => (lane.id === laneId ? updater(lane) : lane));
    const updatedTarget = nextLanes.find((lane) => lane.id === laneId);
    if (updatedTarget !== undefined) {
      setPreservedDrafts((prev) => ({ ...prev, [laneId]: updatedTarget }));
    }
    updateBrief({ lanes: nextLanes });
  };

  const handleLaneCountChange = (count: WorktreeMaxLanes) => {
    const snapshot: Record<string, FanoutLaneDraft> = { ...preservedDrafts };
    for (const lane of brief.lanes) {
      snapshot[lane.id] = lane;
    }
    setPreservedDrafts(snapshot);
    const resized = resizeFanoutLanes(brief.lanes, count, availableAgentKinds, snapshot);
    updateBrief({ lanes: resized });
  };

  const handleSelectLane = (laneId: string) => {
    if (runId !== null) {
      setSelectedLaneByRunId((prev) => ({ ...prev, [runId]: laneId }));
    }
    onSelectLane?.(laneId);
  };

  const handleReorder = (fromIndex: number, toIndex: number) => {
    if (fromIndex === toIndex || fromIndex < 0 || toIndex < 0) return;
    if (onReorderLanes !== undefined) {
      onReorderLanes(fromIndex, toIndex);
    } else if (runId !== null) {
      const reorderedIds = reorderFanoutLanes(effectiveRunLanes, fromIndex, toIndex).map((lane) => lane.id);
      setLaneOrderByRunId((prev) => ({ ...prev, [runId]: reorderedIds }));
    }
  };

  const handleToggleMergeLane = (lane: FanoutLaneRun) => {
    if (!isLaneMergeSelectable(lane)) return;
    if (onToggleMergeLane !== undefined) {
      onToggleMergeLane(lane.id);
      return;
    }
    if (runId === null) return;
    const current = new Set(effectiveSelectedIds);
    if (current.has(lane.id)) current.delete(lane.id);
    else current.add(lane.id);
    setMergeSelectionByRunId((prev) => ({ ...prev, [runId]: Array.from(current) }));
  };

  const handleToggleCleanup = () => {
    const next = !effectiveCleanup;
    if (runId !== null) {
      setCleanupOverrideByRunId((prev) => ({ ...prev, [runId]: next }));
    }
    onToggleCleanupAfterMerge?.(next);
  };

  // --- STEP 1: BRIEF ---
  if (step === 1) {
    const displayFolder = worktreeResolution.ok ? worktreeResolution.displayFolder : brief.worktreeFolderPattern;
    const branchGlob = `${brief.branchPrefix}${slug}/*`;
    const activeRepoOption = repos.find((r) => r.repoPath === brief.repoPath);
    const branchOptions = activeRepoOption?.baseBranches ?? [brief.baseBranch];
    const worktreeWord = worktreeCount === 1 ? "worktree" : "worktrees";
    const reportSuffix = reportOnlyCount > 0 ? ` (${reportOnlyCount} report-only)` : "";

    return (
      <div
        className="fo-root"
        data-fanout-step="1"
        onKeyDown={(event) => {
          if (isFanoutSubmitShortcut(event) && canStart) {
            event.preventDefault();
            onStart?.(brief);
          }
        }}
      >
        <header className="fo-mh">
          <span className="fo-mh-ic">
            <FanoutIcon size={15} />
          </span>
          <span className="fo-crumb">
            <span className="pj">{brief.repoName}</span>
            <span className="sl">/</span>
            <span className="nm">New fan-out</span>
          </span>
          <div className="fo-mh-acts">
            <button type="button" className="fo-ib" aria-label="Close fan-out" onClick={onClose ?? onCancel}>
              <CloseIcon size={15} />
            </button>
          </div>
        </header>

        <div className="fo-body">
          <div className="fo-col">
            <Stepper step={1} />
            <h2 className="fo-h">
              One brief, {worktreeCount} {worktreeWord}
            </h2>
            <p className="fo-s">Every lane gets the same brief plus its own role, on its own branch.</p>

            <textarea
              className="fo-brief"
              aria-label="Fan-out brief"
              placeholder="Describe the task once. Each lane gets this brief plus its own role."
              value={brief.prompt}
              onChange={(event) => updateBrief({ prompt: event.target.value })}
            />

            <div className="fo-wrow">
              <span>Repo</span>
              {repos.length > 0 ? (
                <select
                  className="fo-select"
                  aria-label="Repository"
                  value={brief.repoPath}
                  onChange={(event) => {
                    const picked = repos.find((r) => r.repoPath === event.target.value);
                    if (picked !== undefined) {
                      updateBrief({
                        repoPath: picked.repoPath,
                        repoName: picked.repoName,
                        baseBranch: picked.baseBranches[0] ?? brief.baseBranch,
                      });
                    }
                  }}
                >
                  {repos.map((repo) => (
                    <option key={repo.repoPath} value={repo.repoPath}>
                      {repo.repoName}
                    </option>
                  ))}
                </select>
              ) : (
                <span className="fo-select" aria-label="Repository">
                  {brief.repoName}
                </span>
              )}

              <span>on</span>
              {hosts.length > 0 ? (
                <select
                  className="fo-select"
                  aria-label="Machine"
                  value={brief.hostId}
                  onChange={(event) => {
                    const picked = hosts.find((h) => h.hostId === event.target.value);
                    if (picked !== undefined) {
                      updateBrief({ hostId: picked.hostId, hostLabel: picked.label });
                    }
                  }}
                >
                  {hosts.map((host) => (
                    <option key={host.hostId} value={host.hostId}>
                      {host.label}
                    </option>
                  ))}
                </select>
              ) : (
                <span className="fo-select" aria-label="Machine">
                  {brief.hostLabel ?? brief.hostId}
                </span>
              )}

              <span>from</span>
              <select
                className="fo-select mono"
                aria-label="Base branch"
                value={brief.baseBranch}
                onChange={(event) => updateBrief({ baseBranch: event.target.value })}
              >
                {branchOptions.map((branchName) => (
                  <option key={branchName} value={branchName}>
                    {branchName}
                  </option>
                ))}
              </select>

              {effectivePreflight === null ? (
                <span className="fo-preflight-ok fo-faint" data-preflight="pending">
                  <span>Verify repository status before starting</span>
                </span>
              ) : effectivePreflight.ok ? (
                <span className="fo-preflight-ok" data-preflight="clean">
                  <span>Working tree is clean</span>
                  <CheckIcon size={14} />
                </span>
              ) : null}
            </div>

            {preflightBlocking && effectivePreflight !== null && (
              <div className="fo-preflight-err" role="alert" data-preflight="blocked">
                <span>{preflightRemediationMessage(effectivePreflight)}</span>
              </div>
            )}

            <div className="fo-lanes-h">
              <b>Lanes</b>
              <span className="faint">2 to 4</span>
              <div className="r">
                <div className="fo-seg" role="group" aria-label="Lane count">
                  {([2, 3, 4] as const).map((count) => (
                    <button
                      key={count}
                      type="button"
                      className={brief.lanes.length === count ? "on" : undefined}
                      aria-pressed={brief.lanes.length === count}
                      onClick={() => handleLaneCountChange(count)}
                    >
                      {count}
                    </button>
                  ))}
                </div>
              </div>
            </div>

            <div className="fo-lanes" data-fanout-lanes="">
              {brief.lanes.map((lane, idx) => {
                const suffixPreview = sanitizeLaneBranchSuffix(lane.branchSuffix || lane.roleName, idx + 1);
                const quota = quotas.find((q) => q.agentKind === lane.agentKind);
                const nudge = evaluateLaneQuotaNudge(lane, quotas);
                const isQuotaUsable =
                  quota !== undefined &&
                  quota.stale !== true &&
                  (quota.status === undefined || quota.status === "ok") &&
                  quota.remainingPercent !== null;
                const remaining = isQuotaUsable ? quota.remainingPercent : null;
                const isLowQuota = remaining !== null && remaining < LAUNCHER_NUDGE_LOW_PERCENT;

                return (
                  <div className="fo-lane-r" key={lane.id} data-lane-draft-id={lane.id}>
                    <span className="fo-lane-no">{idx + 1}</span>

                    <div className="fo-lane-role">
                      <input
                        type="text"
                        className="fo-inline-input"
                        aria-label={`Lane ${idx + 1} role name`}
                        value={lane.roleName}
                        onChange={(event) => {
                          const nextRole = event.target.value;
                          updateLane(lane.id, (prev) => ({
                            ...prev,
                            roleName: nextRole,
                            branchSuffix: sanitizeLaneBranchSuffix(nextRole, idx + 1),
                          }));
                        }}
                      />
                      <span
                        className="fo-lane-suffix"
                        title={lane.reportOnly ? "Report only" : `${brief.branchPrefix}${slug}/${suffixPreview}`}
                      >
                        {lane.reportOnly ? "report only" : `.../${suffixPreview}`}
                      </span>
                    </div>

                    <input
                      type="text"
                      className="fo-inline-input ins"
                      aria-label={`Lane ${idx + 1} instruction`}
                      value={lane.instruction}
                      onChange={(event) =>
                        updateLane(lane.id, (prev) => ({ ...prev, instruction: event.target.value }))
                      }
                    />

                    <div className="fo-lane-pick">
                      <div className="fo-lane-pick-top">
                        <span className="fo-pchip">
                          <AgentGlyph kind={lane.agentKind} size={14} />
                          <select
                            className="fo-pchip-select"
                            aria-label={`Lane ${idx + 1} agent`}
                            value={lane.agentKind}
                            onChange={(event) => {
                              const pickedKind = event.target.value;
                              const pickedQuota = quotas.find((q) => q.agentKind === pickedKind);
                              updateLane(lane.id, (prev) => applyLaneAgentPick(prev, pickedKind, pickedQuota));
                            }}
                          >
                            {availableAgentKinds.map((kind) => {
                              const q = quotas.find((item) => item.agentKind === kind);
                              const label = q?.label ?? agentName(kind);
                              const text = q?.modelLabel ? `${label} · ${q.modelLabel}` : label;
                              return (
                                <option key={kind} value={kind}>
                                  {text}
                                </option>
                              );
                            })}
                          </select>
                          {remaining !== null && (
                            <>
                              <span
                                className={isLowQuota ? "fo-qbar cap" : "fo-qbar"}
                                aria-hidden="true"
                              >
                                <span
                                  className="f"
                                  style={{ width: `${Math.max(0, Math.min(100, remaining))}%` }}
                                />
                              </span>
                              <span className={isLowQuota ? "fo-pq low" : "fo-pq"}>
                                {Math.round(remaining)}%
                              </span>
                            </>
                          )}
                        </span>

                        <button
                          type="button"
                          className={lane.reportOnly ? "fo-ro-toggle on" : "fo-ro-toggle"}
                          aria-pressed={lane.reportOnly}
                          aria-label={`Report only for lane ${idx + 1}`}
                          onClick={() =>
                            updateLane(lane.id, (prev) => ({ ...prev, reportOnly: !prev.reportOnly }))
                          }
                        >
                          Report only
                        </button>
                      </div>

                      {nudge !== null && (
                        <div className="fo-warn" data-lane-nudge={lane.id}>
                          <span>{nudge.message}</span>
                          <button
                            type="button"
                            onClick={() => {
                              const altQuota = quotas.find((q) => q.agentKind === nudge.suggestedAgentKind);
                              updateLane(lane.id, (prev) =>
                                applyLaneAgentPick(prev, nudge.suggestedAgentKind, altQuota),
                              );
                            }}
                          >
                            {nudge.actionLabel}
                          </button>
                        </div>
                      )}
                    </div>
                  </div>
                );
              })}
            </div>

            {nonPreflightErrors.length > 0 && (
              <div className="fo-preflight-err" role="alert" data-brief-errors="">
                <span>{nonPreflightErrors[0]}</span>
              </div>
            )}
          </div>
        </div>

        <footer className="fo-foot">
          <span className="nt">
            <BranchIcon size={14} />
            <span>
              {worktreeCount} {worktreeWord} in <span className="mono">{displayFolder}</span> on{" "}
              <span className="mono">{branchGlob}</span>
              {reportSuffix}. Nothing is pushed.
            </span>
          </span>
          <span className="r">
            <button type="button" className="fo-btn ghost" onClick={onCancel ?? onClose}>
              Cancel
            </button>
            <button
              type="button"
              className="fo-btn pri lg"
              disabled={!canStart}
              title={!canStart ? briefErrors[0] : undefined}
              onClick={() => {
                if (canStart) onStart?.(brief);
              }}
            >
              <span>{isStarting ? "Starting..." : `Start ${brief.lanes.length} agents`}</span>
              <span className="k">⌘↵</span>
            </button>
          </span>
        </footer>
      </div>
    );
  }

  // --- STEP 2: RUN ---
  if (step === 2 && run !== null) {
    const activeLane = run.lanes.find((l) => l.id === activeLaneId) ?? run.lanes[0];
    const runTitle = run.brief.title || run.slug;

    return (
      <div className="fo-root" data-fanout-step="2">
        <header className="fo-mh">
          <span className="fo-mh-ic">
            <FanoutIcon size={15} />
          </span>
          <span className="fo-crumb">
            <span className="pj">{run.brief.repoName}</span>
            <span className="sl">/</span>
            <span className="nm">
              {runTitle}
              {activeLane !== undefined ? ` · ${activeLane.roleName}` : ""}
            </span>
          </span>
          <div className="fo-mh-acts">
            <button type="button" className="fo-ib" aria-label="Close fan-out" onClick={onClose}>
              <CloseIcon size={15} />
            </button>
          </div>
        </header>

        <FanoutRunStrip
          run={run}
          selectedLaneId={activeLane?.id ?? ""}
          startedAgoLabel={startedAgoLabel}
          onSelectLane={handleSelectLane}
          onOpenChat={onOpenChat}
          onOpenReview={onOpenReview}
          onOpenReport={onOpenReport}
          onStopAll={onStopAll}
          onOpenMergeBack={() => onStepChange?.(3)}
        />

        <div className="fo-run-body">
          {activeLane !== undefined && renderActiveLaneContent !== undefined ? (
            renderActiveLaneContent(activeLane)
          ) : activeLane !== undefined ? (
            <div className="fo-run-fallback">
              <b>{activeLane.roleName}</b>
              <span className="fo-faint">{activeLane.instruction}</span>
              <span className="mono">{activeLane.reportOnly ? "Report only (no branch)" : activeLane.branch}</span>
              <span className="mono">{activeLane.worktreePath}</span>
            </div>
          ) : null}
        </div>
      </div>
    );
  }

  // --- STEP 3: MERGE BACK ---
  const activeRun = run;
  const baseBranch = activeBaseBranch;
  const hostLabel = activeRun?.brief.hostLabel ?? brief.hostLabel ?? brief.hostId;
  const repoName = activeRun?.brief.repoName ?? brief.repoName;
  const runTitle = activeRun?.brief.title || activeRun?.slug || brief.title || slug;

  const selectedMergeLanes = selectLanesForLocalMerge(effectiveRunLanes, effectiveSelectedIds);
  const selectedBranchNames = selectedMergeLanes.map((lane) => lane.branch);
  const selectedTargets: readonly FanoutMergeLaneTarget[] = selectedMergeLanes.map((lane) => ({
    laneId: lane.id,
    branch: lane.branch,
    worktreePath: lane.worktreePath,
    ...(lane.headSha === undefined ? {} : { headSha: lane.headSha }),
  }));
  const currentCheckBinding: FanoutMergeCheckBinding = {
    ...(runId === null ? {} : { runId }),
    selectionGeneration: currentGeneration,
  };

  // Scope mergeResult strictly to the active run.id, repoPath, baseBranch, known branches,
  // and live lane state so another run's result can never unlock Push (H9).
  const knownBranchSet = new Set(effectiveRunLanes.filter((l) => !l.reportOnly).map((l) => l.branch));
  const anyLaneWorking = effectiveRunLanes.some(
    (lane) => lane.status === "starting" || lane.status === "working",
  );
  const activeMergeResult = doesMergeResultMatchRun(mergeResult, {
    runId,
    repoPath: activeRepoPath,
    baseBranch,
    knownBranches: knownBranchSet,
    anyLaneWorking,
  })
    ? mergeResult
    : null;

  const mergeCompleted = activeMergeResult?.ok === true;

  // Bind conflict check strictly to (runId, selectionGeneration, repoPath, baseBranch, valid baseSha,
  // ordered pinned branches with valid headSha & worktreePath) and discard older-generation checks (H8, H9).
  const effectiveCheckGeneration =
    mergeConflictCheck?.selectionGeneration ?? observedCheckGeneration;
  const checkMatchesCurrentGeneration =
    mergeConflictCheck !== null && effectiveCheckGeneration === currentGeneration;

  const checkBelongsToRunAndRepo =
    mergeConflictCheck !== null &&
    doesMergeCheckBelongToAttempt(mergeConflictCheck, {
      ...(runId === null ? {} : { runId }),
      repoPath: activeRepoPath,
      baseBranch,
    });

  const isCheckMatching =
    checkMatchesCurrentGeneration &&
    doesMergeCheckMatchSelection(mergeConflictCheck, {
      ...(runId === null ? {} : { runId }),
      ...(mergeConflictCheck?.selectionGeneration === undefined
        ? {}
        : { selectionGeneration: currentGeneration }),
      repoPath: activeRepoPath,
      baseBranch,
      ...(activeRun?.baseSha === undefined ? {} : { baseSha: activeRun.baseSha }),
      requireWorktreePath: true,
      lanes: selectedMergeLanes,
    });

  const isCheckFailedForCurrent =
    mergeConflictCheck !== null &&
    !mergeConflictCheck.ok &&
    checkMatchesCurrentGeneration &&
    doesMergeCheckBelongToAttempt(mergeConflictCheck, {
      ...(runId === null ? {} : { runId }),
      ...(mergeConflictCheck.selectionGeneration === undefined
        ? {}
        : { selectionGeneration: currentGeneration }),
      repoPath: activeRepoPath,
      baseBranch,
    });

  const isCheckStale =
    mergeConflictCheck !== null &&
    checkBelongsToRunAndRepo &&
    !isCheckMatching &&
    !isCheckFailedForCurrent &&
    selectedMergeLanes.length > 0;

  // Surface cleanup warnings from both the active scratch conflict check and the active merge result (Medium 2).
  const cleanupWarnings: readonly string[] = [
    ...(checkBelongsToRunAndRepo &&
    checkMatchesCurrentGeneration &&
    mergeConflictCheck?.cleanupFailures !== undefined
      ? mergeConflictCheck.cleanupFailures
      : []),
    ...(activeMergeResult?.cleanupFailures ?? []),
  ];

  const canExecuteLocalMerge =
    selectedBranchNames.length > 0 &&
    !isMerging &&
    !isCheckingMerge &&
    !mergeCompleted &&
    isCheckMatching;

  const mergeBranchWord = selectedBranchNames.length === 1 ? "branch" : "branches";

  const conflictBadgeState = isCheckingMerge
    ? "checking"
    : isCheckMatching
      ? "clean"
      : isCheckFailedForCurrent
        ? mergeConflictCheck.kind
        : isCheckStale
          ? "stale"
          : "unchecked";

  return (
    <div
      className="fo-root"
      data-fanout-step="3"
      data-run-id={runId ?? ""}
      data-selection-generation={currentGeneration}
      onKeyDown={(event) => {
        if (isFanoutSubmitShortcut(event) && canExecuteLocalMerge) {
          event.preventDefault();
          onExecuteLocalMerge?.(
            selectedBranchNames,
            effectiveCleanup,
            selectedTargets,
            currentCheckBinding,
          );
        }
      }}
    >
      <header className="fo-mh">
        <span className="fo-mh-ic">
          <FanoutIcon size={15} />
        </span>
        <span className="fo-crumb">
          <span className="pj">{repoName}</span>
          <span className="sl">/</span>
          <span className="nm">{runTitle} · merge back</span>
        </span>
        <div className="fo-mh-acts">
          <button type="button" className="fo-ib" aria-label="Close fan-out" onClick={onClose}>
            <CloseIcon size={15} />
          </button>
        </div>
      </header>

      <div className="fo-body">
        <div className="fo-col">
          <Stepper step={3} />
          <h2 className="fo-h">Merge back into {baseBranch}</h2>
          <p className="fo-s">
            A local merge on {hostLabel}, in the order below. Review each branch first. Adari does not push.
          </p>

          <div className="fo-mb" data-fanout-merge-list="">
            {effectiveRunLanes.map((lane, idx) => {
              const selectable = isLaneMergeSelectable(lane);
              const checked = selectable && effectiveSelectedIds.includes(lane.id);
              const agentDisplay = agentName(lane.agentKind);
              const metaLine = lane.reportOnly
                ? lane.reportNotesCount !== undefined
                  ? `report only, nothing to merge · ${lane.reportNotesCount} ${lane.reportNotesCount === 1 ? "note" : "notes"}`
                  : "report only, nothing to merge"
                : `${lane.branch} · ${lane.changedFiles} ${lane.changedFiles === 1 ? "file" : "files"}`;
              const testLine = testStatusLine(lane);
              const hasLineDiff = !lane.reportOnly && (lane.addedLines > 0 || lane.deletedLines > 0);
              const hasFileOnlyDiff = !lane.reportOnly && !hasLineDiff && lane.changedFiles > 0;

              return (
                <div
                  key={lane.id}
                  className={dragOverIndex === idx ? "fo-mb-r drag-over" : "fo-mb-r"}
                  data-merge-lane-id={lane.id}
                  data-report-only={lane.reportOnly ? "true" : "false"}
                  draggable={!lane.reportOnly}
                  onDragStart={() => {
                    if (!lane.reportOnly) setDragFromIndex(idx);
                  }}
                  onDragOver={(event) => {
                    if (dragFromIndex !== null && dragFromIndex !== idx) {
                      event.preventDefault();
                      setDragOverIndex(idx);
                    }
                  }}
                  onDragLeave={() => {
                    if (dragOverIndex === idx) setDragOverIndex(null);
                  }}
                  onDrop={(event) => {
                    event.preventDefault();
                    if (dragFromIndex !== null && dragFromIndex !== idx) {
                      handleReorder(dragFromIndex, idx);
                    }
                    setDragFromIndex(null);
                    setDragOverIndex(null);
                  }}
                  onDragEnd={() => {
                    setDragFromIndex(null);
                    setDragOverIndex(null);
                  }}
                >
                  <button
                    type="button"
                    role="checkbox"
                    aria-checked={checked}
                    aria-disabled={!selectable}
                    aria-label={
                      lane.reportOnly
                        ? `${lane.roleName} is report only and cannot be merged`
                        : `Include ${lane.roleName} in merge`
                    }
                    className={checked ? "fo-cbx on" : "fo-cbx"}
                    disabled={!selectable}
                    onClick={() => handleToggleMergeLane(lane)}
                  >
                    {checked && <CheckIcon size={11} />}
                  </button>

                  <span className="fo-order-ctl">
                    {!lane.reportOnly ? (
                      <>
                        <span className="fo-grip" aria-hidden="true" title="Drag to reorder">
                          <GripIcon size={14} />
                        </span>
                        <button
                          type="button"
                          className="fo-ib"
                          aria-label={`Move ${lane.roleName} up`}
                          disabled={idx === 0}
                          onClick={() => handleReorder(idx, idx - 1)}
                        >
                          <ChevronUpSmall size={12} />
                        </button>
                        <button
                          type="button"
                          className="fo-ib"
                          aria-label={`Move ${lane.roleName} down`}
                          disabled={idx === effectiveRunLanes.length - 1}
                          onClick={() => handleReorder(idx, idx + 1)}
                        >
                          <ChevronDownSmall size={12} />
                        </button>
                      </>
                    ) : null}
                  </span>

                  <span className="tx">
                    <b>
                      {lane.roleName}
                      <span className="faint">
                        {lane.modelLabel ? `${agentDisplay} · ${lane.modelLabel}` : agentDisplay}
                      </span>
                    </b>
                    <small>{metaLine}</small>
                  </span>

                  <span className="stat">
                    {lane.reportOnly ? (
                      <span className="fo-faint">no changes</span>
                    ) : (
                      <>
                        {hasLineDiff ? (
                          <span>
                            <span className="fo-add">+{lane.addedLines}</span>{" "}
                            <span className="fo-del">-{lane.deletedLines}</span>
                          </span>
                        ) : hasFileOnlyDiff ? (
                          <span>
                            {lane.changedFiles} {lane.changedFiles === 1 ? "file" : "files"}
                          </span>
                        ) : (
                          <span className="fo-faint">no changes</span>
                        )}
                        {testLine !== null && (
                          <>
                            <br />
                            <span>{testLine}</span>
                          </>
                        )}
                      </>
                    )}
                  </span>

                  <span className="acts">
                    {lane.reportOnly ? (
                      <button
                        type="button"
                        className="fo-btn sm"
                        onClick={() => onOpenReport?.(lane.id)}
                      >
                        Open report
                      </button>
                    ) : (
                      <>
                        <button
                          type="button"
                          className="fo-btn sm"
                          onClick={() => onOpenReview?.(lane.id)}
                        >
                          Review diff
                        </button>
                        <button
                          type="button"
                          className="fo-btn sm ghost"
                          aria-label={`Copy patch for ${lane.roleName}`}
                          title="Copy patch"
                          onClick={() => onCopyPatch?.(lane.id)}
                        >
                          <CopyIcon size={13} />
                        </button>
                      </>
                    )}
                  </span>
                </div>
              );
            })}
          </div>

          <div className="fo-chk">
            <div
              className={isCheckFailedForCurrent ? "fo-ci err" : "fo-ci"}
              data-conflict-check={conflictBadgeState}
            >
              <CheckIcon size={15} />
              <span>
                {isCheckingMerge
                  ? "Checking merge order in a scratch worktree..."
                  : isCheckMatching && mergeConflictCheck !== null
                    ? mergeConflictCheck.summary
                    : isCheckFailedForCurrent && mergeConflictCheck !== null
                      ? mergeConflictCheck.summary
                      : isCheckStale
                        ? "Selection or branch tips changed. Re-check conflicts before merging."
                        : "Run a scratch-worktree conflict check before merging"}
              </span>
              {onRecheckMerge !== undefined && (
                <span className="r">
                  <button
                    type="button"
                    className="fo-btn sm ghost"
                    disabled={isCheckingMerge || selectedBranchNames.length === 0}
                    onClick={() =>
                      onRecheckMerge(selectedBranchNames, selectedTargets, currentCheckBinding)
                    }
                  >
                    {!checkBelongsToRunAndRepo ? "Check conflicts" : "Re-check"}
                  </button>
                </span>
              )}
            </div>

            {mergeTestsLabel !== undefined && mergeTestsLabel.length > 0 && (
              <div className="fo-ci">
                <CheckIcon size={15} />
                <span>{mergeTestsLabel}</span>
              </div>
            )}

            <div className="fo-ci">
              <button
                type="button"
                role="switch"
                aria-checked={effectiveCleanup}
                aria-label="Remove worktrees and branches after merge"
                className="fo-sw"
                onClick={handleToggleCleanup}
              />
              <span>Remove worktrees and branches after merge</span>
              <span className="r fo-faint">default from Settings</span>
            </div>
          </div>

          {activeMergeResult !== null && (
            <div
              className={activeMergeResult.ok ? "fo-result-ok" : "fo-preflight-err"}
              role={activeMergeResult.ok ? "status" : "alert"}
              data-merge-result={activeMergeResult.ok ? "ok" : "error"}
            >
              {activeMergeResult.ok ? (
                <span>
                  Merged {activeMergeResult.mergedBranches.length}{" "}
                  {activeMergeResult.mergedBranches.length === 1 ? "branch" : "branches"} locally into{" "}
                  {activeMergeResult.baseBranch}. Nothing was pushed.
                </span>
              ) : (
                <span>
                  {activeMergeResult.error ?? "Local merge failed."}
                  {activeMergeResult.stagedResidue !== undefined &&
                  activeMergeResult.stagedResidue.length > 0
                    ? ` Staged residue: ${activeMergeResult.stagedResidue.join(", ")}.`
                    : ""}
                </span>
              )}
            </div>
          )}

          {cleanupWarnings.length > 0 && (
            <div className="fo-cleanup-warn" role="alert" data-cleanup-warnings="">
              <b>Cleanup warnings</b>
              {cleanupWarnings.map((warning, idx) => (
                <span key={`${idx}-${warning}`}>{warning}</span>
              ))}
            </div>
          )}
        </div>
      </div>

      <footer className="fo-foot">
        <span className="nt" data-push-lock-copy="">
          <LockIcon size={14} />
          <span>Pushing stays yours: use Push after the merge, or your own terminal.</span>
        </span>
        <span className="r">
          {onDismissRun !== undefined && (
            <button
              type="button"
              className="fo-btn ghost"
              disabled={isMerging}
              onClick={() => onDismissRun()}
            >
              Dismiss run
            </button>
          )}
          <button
            type="button"
            className="fo-btn"
            disabled={!mergeCompleted}
            onClick={() => {
              if (mergeCompleted) onOpenPush?.();
            }}
          >
            <PushIcon size={14} />
            <span>Push...</span>
          </button>
          <button
            type="button"
            className="fo-btn pri lg"
            disabled={!canExecuteLocalMerge}
            onClick={() => {
              if (canExecuteLocalMerge) {
                onExecuteLocalMerge?.(
                  selectedBranchNames,
                  effectiveCleanup,
                  selectedTargets,
                  currentCheckBinding,
                );
              }
            }}
          >
            <MergeIcon size={14} />
            <span>
              {isMerging
                ? "Merging..."
                : `Merge ${selectedBranchNames.length} ${mergeBranchWord} into ${baseBranch}`}
            </span>
            <span className="k">⌘↵</span>
          </button>
        </span>
      </footer>
    </div>
  );
}
