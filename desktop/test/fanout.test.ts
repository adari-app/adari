// Comprehensive tests for Opt-In Native Worktree Multi-Agent Fan-Out:
// 1. Pure domain model & state machine (desktop/src/shared/fanout.ts)
// 2. Real temporary local git repository operations & all safety regressions (desktop/src/main/fanout-service.ts)
// 3. Halo v2 3-step UI components & CSS regressions (FanoutFlow, FanoutRunStrip, fanout.css)

import { execFile } from "node:child_process";
import { existsSync, realpathSync } from "node:fs";
import { chmod, mkdir, mkdtemp, readFile, rename, rm, symlink, writeFile } from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import { promisify } from "node:util";

import { afterEach, describe, expect, it, vi } from "vitest";

vi.mock("react", async (importOriginal) => {
  const actual = await importOriginal<typeof import("react")>();
  const { fakeReact } = await import("./support/fake-hooks");
  const hooks = { ...fakeReact, useLayoutEffect: fakeReact.useEffect };
  return { ...actual, ...hooks, default: { ...actual, ...hooks } };
});

import {
  assertAllowedGitArgs,
  buildSafeGitEnv,
  checkLocalMergePlan,
  createFanoutWorktrees,
  execGit,
  executeLocalMergeBack,
  inspectFanoutLanes,
  preflightFanoutRepo,
  readFanoutLanePatch,
  type GitCommandRunner,
} from "../src/main/fanout-service";
import type { FanoutFlowProps } from "../src/renderer/components/fanout/FanoutFlow";
import type { FanoutRunStripProps } from "../src/renderer/components/fanout/FanoutRunStrip";
import {
  buildFanoutSlug,
  buildLaneBranchName,
  countWorktreeLanes,
  createDefaultFanoutLanes,
  doesMergeCheckBelongToAttempt,
  doesMergeCheckMatchSelection,
  doesMergeResultMatchRun,
  doesPreflightMatchBrief,
  evaluateLaneQuotaNudge,
  isLaneMergeSelectable,
  parseGitVersion,
  pickFanoutQuotaNudge,
  reorderFanoutLanes,
  resizeFanoutLanes,
  resolveLaneWorktreePath,
  resolveWorktreeRoot,
  sanitizeLaneBranchSuffix,
  selectLanesForLocalMerge,
  summarizeRunLanes,
  validateFanoutBrief,
  type FanoutAgentQuota,
  type FanoutBrief,
  type FanoutLaneRun,
  type FanoutMergeCheckBinding,
  type FanoutMergeConflictCheck,
  type FanoutMergeResult,
  type FanoutRepoPreflight,
  type FanoutRun,
} from "../src/shared/fanout";
import { HookHost, elements } from "./support/fake-hooks";

const { FanoutFlow, isFanoutSubmitShortcut } = await import("../src/renderer/components/fanout/FanoutFlow");
const { FanoutRunStrip, fanoutLaneIndexFromKeyEvent, isEditableEventTarget } = await import(
  "../src/renderer/components/fanout/FanoutRunStrip"
);

const execFileAsync = promisify(execFile);

/** Test-only raw git runner for fixture setup (init, config, add, commit, tag, checkout). */
async function rawGit(args: readonly string[], cwd: string): Promise<{ stdout: string; stderr: string }> {
  const { stdout, stderr } = await execFileAsync("git", [...args], {
    cwd,
    env: buildSafeGitEnv(),
    encoding: "utf8",
    maxBuffer: 16 * 1024 * 1024,
  });
  return { stdout: String(stdout), stderr: String(stderr) };
}

const tempDirs: string[] = [];

async function makeTempDir(prefix: string): Promise<string> {
  const dir = await mkdtemp(path.join(os.tmpdir(), prefix));
  tempDirs.push(dir);
  return dir;
}

async function initTempGitRepo(repoName = "acme-api"): Promise<{
  readonly parentDir: string;
  readonly repoPath: string;
}> {
  const parentDir = realpathSync(await makeTempDir("adari-fanout-test-"));
  const repoPath = path.join(parentDir, repoName);
  await rawGit(["init", "-b", "main", "--", repoPath], parentDir);
  await rawGit(["config", "user.name", "Adari Test"], repoPath);
  await rawGit(["config", "user.email", "test@example.com"], repoPath);
  await writeFile(path.join(repoPath, "README.md"), "# acme-api\n", "utf8");
  await writeFile(path.join(repoPath, "dispatch.ts"), "export function dispatch() {\n  return 1;\n}\n", "utf8");
  await rawGit(["add", "README.md", "dispatch.ts"], repoPath);
  await rawGit(["commit", "-m", "Initial commit"], repoPath);
  return { parentDir, repoPath };
}

function sampleBrief(repoPath: string, overrides: Partial<FanoutBrief> = {}): FanoutBrief {
  return {
    title: "Retry jitter",
    prompt: "Make webhook retries safe with exponential backoff and full jitter.",
    repoPath,
    repoName: path.basename(repoPath),
    hostId: "studio",
    hostLabel: "Mac Studio",
    baseBranch: "main",
    lanes: createDefaultFanoutLanes(3, ["codex", "agy", "claude"]),
    worktreeFolderPattern: "../{repo}-worktrees",
    branchPrefix: "fanout/",
    ...overrides,
  };
}

function sampleQuotas(): readonly FanoutAgentQuota[] {
  return [
    { agentKind: "codex", label: "Codex", modelLabel: "GPT-5.5", remainingPercent: 94, status: "ok" },
    { agentKind: "agy", label: "Antigravity", modelLabel: "Gemini", remainingPercent: 86, status: "ok" },
    {
      agentKind: "claude",
      label: "Claude",
      modelLabel: "Opus 5.5",
      remainingPercent: 8,
      capInMinutes: 22,
      status: "ok",
    },
  ];
}

const SHA_BASE = "1111111111111111111111111111111111111111";
const SHA_IMPL = "2222222222222222222222222222222222222222";
const SHA_TEST = "3333333333333333333333333333333333333333";

function sampleRun(repoPath = "/workspace/acme-api", overrides: Partial<FanoutRun> = {}): FanoutRun {
  const brief = sampleBrief(repoPath);
  const lanes: FanoutLaneRun[] = [
    {
      id: "lane-1",
      index: 0,
      roleName: "Implement",
      branchSuffix: "implement",
      instruction: "Write the change. Small commits.",
      agentKind: "codex",
      modelLabel: "GPT-5.5",
      reportOnly: false,
      status: "working",
      branch: "fanout/retry-jitter/implement",
      worktreePath: "/workspace/acme-api-worktrees/retry-jitter/implement",
      headSha: SHA_IMPL,
      addedLines: 142,
      deletedLines: 28,
      changedFiles: 6,
      testStatus: "passed",
      testSummary: "9 of 9 pass",
      startedAt: "2026-12-13T10:00:00.000Z",
      elapsedLabel: "6:20",
    },
    {
      id: "lane-2",
      index: 1,
      roleName: "Tests",
      branchSuffix: "tests",
      instruction: "Write failing tests from the brief first.",
      agentKind: "agy",
      modelLabel: "Gemini",
      reportOnly: false,
      status: "needs_you",
      branch: "fanout/retry-jitter/tests",
      worktreePath: "/workspace/acme-api-worktrees/retry-jitter/tests",
      headSha: SHA_TEST,
      addedLines: 71,
      deletedLines: 0,
      changedFiles: 2,
      testStatus: "passed",
      testSummary: "9 tests",
      startedAt: "2026-12-13T10:00:00.000Z",
    },
    {
      id: "lane-3",
      index: 2,
      roleName: "Review",
      branchSuffix: "review",
      instruction: "Read the other two branches and report. Change nothing.",
      agentKind: "claude",
      modelLabel: "Opus 5.5",
      reportOnly: true,
      status: "ready",
      branch: "",
      worktreePath: repoPath,
      addedLines: 0,
      deletedLines: 0,
      changedFiles: 0,
      testStatus: "none",
      reportPath: "report.md",
      reportNotesCount: 3,
      startedAt: "2026-12-13T10:00:00.000Z",
    },
  ];
  return {
    id: "run-1",
    slug: "retry-jitter",
    step: 2,
    brief,
    baseSha: SHA_BASE,
    lanes,
    mergedBranches: [],
    cleanupAfterMerge: true,
    createdAt: "2026-12-13T10:00:00.000Z",
    ...overrides,
  };
}

function cleanCheckForRun(
  run: FanoutRun,
  lanes: readonly FanoutLaneRun[],
  overrides: Partial<FanoutMergeConflictCheck> = {},
): FanoutMergeConflictCheck {
  return {
    ok: true,
    kind: "clean",
    checkedAt: "2026-12-13T10:20:00.000Z",
    runId: run.id,
    repoPath: run.brief.repoPath,
    baseBranch: run.brief.baseBranch,
    baseSha: run.baseSha ?? SHA_BASE,
    branches: lanes.map((l) => l.branch),
    pinnedBranches: lanes.map((l) => ({
      laneId: l.id,
      branch: l.branch,
      headSha: l.headSha ?? SHA_IMPL,
      worktreePath: l.worktreePath,
    })),
    conflictingBranch: null,
    conflictingFiles: [],
    summary: `No conflicts between the ${lanes.length} branches`,
    error: null,
    ...overrides,
  };
}

function collectText(node: unknown): string {
  const walk = (n: unknown): string => {
    if (n === null || n === undefined || typeof n === "boolean") return "";
    if (typeof n === "string" || typeof n === "number") return String(n);
    if (Array.isArray(n)) return n.map(walk).join(" ");
    if (typeof n === "object" && "props" in n) {
      const props = (n as { props?: { children?: unknown } }).props;
      return walk(props?.children);
    }
    return "";
  };
  return walk(node).replace(/\s+/g, " ").trim();
}

afterEach(async () => {
  while (tempDirs.length > 0) {
    const dir = tempDirs.pop();
    if (dir !== undefined) {
      await rm(dir, { recursive: true, force: true });
    }
  }
});

describe("Shared fan-out domain model (fanout.ts)", () => {
  it("parses git --version and requires git >= 2.17", () => {
    expect(parseGitVersion("git version 2.17.0")).toEqual({
      raw: "2.17.0",
      major: 2,
      minor: 17,
      patch: 0,
      supported: true,
    });
    expect(parseGitVersion("git version 2.39.5 (Apple Git-154)")?.supported).toBe(true);
    expect(parseGitVersion("git version 2.47.1.windows.1")?.supported).toBe(true);
    expect(parseGitVersion("git version 3.0.0")?.supported).toBe(true);
    expect(parseGitVersion("git version 2.16.9")?.supported).toBe(false);
    expect(parseGitVersion("git version 1.9.5")?.supported).toBe(false);
    expect(parseGitVersion("not git output")).toBeNull();
  });

  it("builds deterministic git-safe slugs and branch names", () => {
    expect(buildFanoutSlug("Retry Jitter for Webhooks!")).toBe("retry-jitter-for-webhooks");
    expect(buildFanoutSlug("  ...   ")).toBe("brief");
    expect(buildFanoutSlug("HEAD")).toBe("brief");
    expect(sanitizeLaneBranchSuffix("Edge Cases & Retry", 4)).toBe("edge-cases-retry");
    expect(sanitizeLaneBranchSuffix("!!!", 2)).toBe("lane-2");

    const ok = buildLaneBranchName("fanout/", "Retry Jitter", "Implement");
    expect(ok).toEqual({ ok: true, branch: "fanout/retry-jitter/implement" });

    const invalidPrefix = buildLaneBranchName("../bad/", "Retry Jitter", "Implement");
    expect(invalidPrefix.ok).toBe(false);
  });

  it("resolves {repo} worktree paths safely and rejects traversal, nested repo overlap, and .git metadata", () => {
    const root = resolveWorktreeRoot("/workspace/acme-api", "acme-api", "../{repo}-worktrees");
    expect(root).toEqual({
      ok: true,
      rootPath: "/workspace/acme-api-worktrees",
      displayFolder: "../acme-api-worktrees",
    });

    const lanePath = resolveLaneWorktreePath(
      "/workspace/acme-api",
      "acme-api",
      "../{repo}-worktrees",
      "Retry Jitter",
      "Implement",
    );
    expect(lanePath).toEqual({
      ok: true,
      rootPath: "/workspace/acme-api-worktrees",
      displayFolder: "../acme-api-worktrees",
      worktreePath: "/workspace/acme-api-worktrees/retry-jitter/implement",
    });

    // Traversal, overlap in BOTH directions, and .git metadata patterns must be rejected.
    expect(resolveWorktreeRoot("/workspace/acme-api", "acme-api", "../../outside").ok).toBe(false);
    expect(
      resolveWorktreeRoot("/workspace/acme-api", "acme-api", "../{repo}-worktrees/../../escape").ok,
    ).toBe(false);
    expect(resolveWorktreeRoot("/workspace/acme-api", "acme-api", "../{repo}/nested").ok).toBe(false);
    expect(resolveWorktreeRoot("/workspace/acme-api", "acme-api", ".git/work").ok).toBe(false);
    expect(resolveWorktreeRoot("/workspace/acme-api", "acme-api", "../.git/work").ok).toBe(false);
    expect(resolveWorktreeRoot("/workspace/acme-api", "acme-api", "/etc/evil").ok).toBe(false);
    expect(resolveWorktreeRoot("/workspace/acme-api", "acme-api", "~/worktrees").ok).toBe(false);
    expect(resolveWorktreeRoot("/workspace/acme-api", "acme-api", "..").ok).toBe(false);
    expect(resolveWorktreeRoot("/workspace/acme-api", "acme-api", "../acme-api").ok).toBe(false);
    expect(resolveWorktreeRoot("/workspace/acme-api", "acme-api", "../{repo};rm").ok).toBe(false);
    expect(resolveWorktreeRoot("/workspace/acme-api", "../evil", "../{repo}-worktrees").ok).toBe(false);
  });

  it("flags per-lane quota nudges only for healthy fresh providers (< 15% current, >= 50% alt)", () => {
    const quotas = sampleQuotas();
    const nudge = evaluateLaneQuotaNudge({ id: "lane-3", agentKind: "claude" }, quotas);
    expect(nudge).not.toBeNull();
    expect(nudge?.suggestedAgentKind).toBe("codex");
    expect(nudge?.fullText).toBe("May cap in 22m. Use Codex");

    // Stale, error, and unavailable alternatives must be excluded.
    expect(
      pickFanoutQuotaNudge({ id: "l1", agentKind: "claude" }, [
        { agentKind: "claude", label: "Claude", remainingPercent: 8, status: "ok" },
        { agentKind: "codex", label: "Codex", remainingPercent: 94, stale: true },
        { agentKind: "agy", label: "Antigravity", remainingPercent: 90, status: "error" },
        { agentKind: "grok", label: "Grok", remainingPercent: 88, status: "unavailable" },
      ]),
    ).toBeNull();

    // Stale current reading does not falsely trigger a nudge either.
    expect(
      pickFanoutQuotaNudge({ id: "l1", agentKind: "claude" }, [
        { agentKind: "claude", label: "Claude", remainingPercent: 8, stale: true },
        { agentKind: "codex", label: "Codex", remainingPercent: 94, status: "ok" },
      ]),
    ).toBeNull();

    // Boundary checks.
    expect(
      evaluateLaneQuotaNudge({ id: "l1", agentKind: "claude" }, [
        { agentKind: "claude", label: "Claude", remainingPercent: 15 },
        { agentKind: "codex", label: "Codex", remainingPercent: 80 },
      ]),
    ).toBeNull();
    expect(
      evaluateLaneQuotaNudge({ id: "l1", agentKind: "claude" }, [
        { agentKind: "claude", label: "Claude", remainingPercent: 14.9 },
        { agentKind: "codex", label: "Codex", remainingPercent: 50 },
      ])?.actionLabel,
    ).toBe("Use Codex");
    expect(
      evaluateLaneQuotaNudge({ id: "l1", agentKind: "claude" }, [
        { agentKind: "claude", label: "Claude", remainingPercent: 8 },
        { agentKind: "codex", label: "Codex", remainingPercent: 49.9 },
      ]),
    ).toBeNull();
  });

  it("enforces report-only exclusion, distinct 3->4 templates, draft preservation, and merge-check matching", () => {
    const run = sampleRun();
    const readyLanes: FanoutLaneRun[] = run.lanes.map((lane) => ({ ...lane, status: "ready" }));

    expect(isLaneMergeSelectable(readyLanes[0]!)).toBe(true);
    expect(isLaneMergeSelectable(readyLanes[1]!)).toBe(true);
    expect(isLaneMergeSelectable(readyLanes[2]!)).toBe(false);

    const reordered = reorderFanoutLanes(readyLanes, 1, 0);
    const selected = selectLanesForLocalMerge(reordered, ["lane-1", "lane-2", "lane-3"]);
    expect(selected.map((l) => l.id)).toEqual(["lane-2", "lane-1"]);

    // Growing 3 -> 4 produces 4 distinct roles (never duplicate Review, Review).
    const lanes3 = createDefaultFanoutLanes(3);
    const lanes4 = resizeFanoutLanes(lanes3, 4);
    expect(lanes4.map((l) => l.roleName)).toEqual(["Implement", "Tests", "Review", "Edge cases"]);

    // Shrinking 4 -> 2 and restoring 2 -> 4 with preservedById restores custom edits.
    const edited4 = lanes4.map((l) =>
      l.id === "lane-4" ? { ...l, instruction: "Custom edge case instruction" } : l,
    );
    const preserved = Object.fromEntries(edited4.map((l) => [l.id, l]));
    const shrunk2 = resizeFanoutLanes(edited4, 2, ["codex", "agy", "claude"], preserved);
    expect(shrunk2).toHaveLength(2);
    const restored4 = resizeFanoutLanes(shrunk2, 4, ["codex", "agy", "claude"], preserved);
    expect(restored4[3]!.instruction).toBe("Custom edge case instruction");

    // Exact merge-check matcher rejects order, SHA drift, runId drift, or missing SHAs.
    const check = cleanCheckForRun(run, [readyLanes[0]!, readyLanes[1]!]);
    expect(
      doesMergeCheckMatchSelection(check, {
        runId: run.id,
        repoPath: run.brief.repoPath,
        baseBranch: "main",
        baseSha: SHA_BASE,
        lanes: [readyLanes[0]!, readyLanes[1]!],
      }),
    ).toBe(true);
    expect(
      doesMergeCheckMatchSelection(check, {
        runId: "run-other",
        repoPath: run.brief.repoPath,
        baseBranch: "main",
        baseSha: SHA_BASE,
        lanes: [readyLanes[0]!, readyLanes[1]!],
      }),
    ).toBe(false);
    expect(
      doesMergeCheckMatchSelection(check, {
        runId: run.id,
        repoPath: run.brief.repoPath,
        baseBranch: "main",
        lanes: [readyLanes[0]!, readyLanes[1]!],
      }),
    ).toBe(false);
    expect(
      doesMergeCheckMatchSelection(check, {
        runId: run.id,
        repoPath: run.brief.repoPath,
        baseBranch: "main",
        baseSha: SHA_BASE,
        lanes: [readyLanes[1]!, readyLanes[0]!],
      }),
    ).toBe(false);
    expect(
      doesMergeCheckMatchSelection(check, {
        runId: run.id,
        repoPath: run.brief.repoPath,
        baseBranch: "main",
        baseSha: SHA_BASE,
        lanes: [{ ...readyLanes[0]!, headSha: "9999999999999999999999999999999999999999" }, readyLanes[1]!],
      }),
    ).toBe(false);

    expect(countWorktreeLanes(run.brief.lanes)).toBe(2);
    expect(summarizeRunLanes(run.lanes).summaryText).toBe("1 working · 1 needs you · 1 ready");
  });

  it("requires affirmative preflight when requested and validates duplicate suffixes", () => {
    const brief = sampleBrief("/workspace/acme-api");
    expect(validateFanoutBrief(brief, null, { requirePreflight: true }).length).toBeGreaterThan(0);

    const dupBrief: FanoutBrief = {
      ...brief,
      lanes: [
        { ...brief.lanes[0]!, branchSuffix: "same", reportOnly: false },
        { ...brief.lanes[1]!, branchSuffix: "same", reportOnly: false },
      ],
    };
    expect(validateFanoutBrief(dupBrief).some((e) => e.includes("Duplicate lane branch"))).toBe(true);
  });
});

describe("Safe git worktree service (fanout-service.ts) with real local git repos & security regressions", () => {
  it("enforces allowlist-only git arguments (blocks push, aliases, global overrides, worktree prune)", async () => {
    expect(() => assertAllowedGitArgs(["push", "origin", "main"])).toThrow(/never runs git push/);
    expect(() => assertAllowedGitArgs(["-c", "alias.fo=push", "fo"])).toThrow(/Disallowed git config override/);
    expect(() => assertAllowedGitArgs(["-c", "core.hooksPath=/tmp/evil", "status"])).toThrow(
      /Disallowed git config override/,
    );
    expect(() => assertAllowedGitArgs(["-C", "/tmp", "status"])).toThrow(/Disallowed git global option/);
    expect(() => assertAllowedGitArgs(["worktree", "prune"])).toThrow(/Disallowed git worktree action/);
    expect(() => assertAllowedGitArgs(["reset", "--hard", "HEAD"])).toThrow(/Disallowed git subcommand/);

    // Allowed safe forms pass.
    expect(() => assertAllowedGitArgs(["--version"])).not.toThrow();
    expect(() =>
      assertAllowedGitArgs(["-c", "core.hooksPath=/dev/null", "-c", "core.quotePath=false", "status", "--porcelain=v1", "-z"]),
    ).not.toThrow();
  });

  it("preflights clean vs dirty, subdirectory, detached HEAD, in-progress MERGE_HEAD, and old git", async () => {
    const { parentDir, repoPath } = await initTempGitRepo();

    const clean = await preflightFanoutRepo(repoPath);
    expect(clean.ok).toBe(true);
    expect(clean.baseBranch).toBe("main");
    expect(clean.baseSha).toMatch(/^[0-9a-f]{40}$/);
    expect(clean.repoTopLevel).toBe(repoPath);

    // The path must point to the repository root.
    const subDir = path.join(repoPath, "packages");
    await mkdir(subDir, { recursive: true });
    const subPreflight = await preflightFanoutRepo(subDir);
    expect(subPreflight.ok).toBe(false);
    expect(subPreflight.error).toContain("repository root");

    // Dirty tree fails preflight.
    await writeFile(path.join(repoPath, "dispatch.ts"), "export const dirty = true;\n", "utf8");
    const dirty = await preflightFanoutRepo(repoPath);
    expect(dirty.ok).toBe(false);
    expect(dirty.isClean).toBe(false);
    expect(dirty.dirtyFiles).toContain("dispatch.ts");
    await rawGit(["checkout", "--", "dispatch.ts"], repoPath);

    // Leave an in-progress merge alone even when git status looks clean.
    await rawGit(["checkout", "-b", "empty-side"], repoPath);
    await rawGit(["commit", "--allow-empty", "-m", "Empty side commit"], repoPath);
    await rawGit(["checkout", "main"], repoPath);
    await rawGit(["merge", "--no-commit", "--no-ff", "empty-side"], repoPath);
    expect(existsSync(path.join(repoPath, ".git", "MERGE_HEAD"))).toBe(true);

    const inProgress = await preflightFanoutRepo(repoPath);
    expect(inProgress.ok).toBe(false);
    expect(inProgress.inProgressOperation).toBe("merge");

    const blockedMerge = await executeLocalMergeBack(repoPath, "main", ["empty-side"], false);
    expect(blockedMerge.ok).toBe(false);
    expect(blockedMerge.pendingOperation).toBe("merge");
    // Pre-existing MERGE_HEAD must remain untouched (never aborted by fan-out!).
    expect(existsSync(path.join(repoPath, ".git", "MERGE_HEAD"))).toBe(true);
    await rawGit(["merge", "--abort"], repoPath);
    await rawGit(["branch", "-D", "empty-side"], repoPath);

    // Non-git folder & old git.
    expect((await preflightFanoutRepo(parentDir)).isGitRepo).toBe(false);
    const oldGit = await preflightFanoutRepo(repoPath, async (args) => {
      if (args[0] === "--version") return { stdout: "git version 2.16.6\n", stderr: "" };
      throw new Error("unexpected");
    });
    expect(oldGit.ok).toBe(false);
    expect(oldGit.gitSupported).toBe(false);
  });

  it("rejects a worktree root linked outside the repository parent", async () => {
    const { parentDir, repoPath } = await initTempGitRepo();
    const outsideDir = realpathSync(await makeTempDir("adari-outside-"));
    const symlinkRoot = path.join(parentDir, "acme-api-worktrees");
    await symlink(outsideDir, symlinkRoot);

    const brief = sampleBrief(repoPath);
    await expect(createFanoutWorktrees(brief)).rejects.toThrow(/outside the repository parent/);
    expect(existsSync(path.join(outsideDir, "retry-jitter"))).toBe(false);
  });

  it("removes both new worktrees if the second checkout hook fails and leaves other worktrees alone", async () => {
    const { parentDir, repoPath } = await initTempGitRepo();

    // Register an unrelated user worktree whose directory is temporarily missing (e.g. unmounted drive).
    // Verify rollback NEVER runs repo-wide `git worktree prune` that would drop it.
    const unrelatedPath = path.join(parentDir, "user-external-wt");
    await rawGit(["worktree", "add", "-b", "user/keep-me", "--", unrelatedPath, "main"], repoPath);
    await rm(unrelatedPath, { recursive: true, force: true });

    // Install a post-checkout hook that fails ONLY in lane 2 (tests).
    const hookPath = path.join(repoPath, ".git", "hooks", "post-checkout");
    await writeFile(
      hookPath,
      '#!/bin/sh\ncase "$PWD" in\n  */tests) exit 1 ;;\nesac\nexit 0\n',
      "utf8",
    );
    await chmod(hookPath, 0o755);

    const brief = sampleBrief(repoPath);
    await expect(createFanoutWorktrees(brief)).rejects.toThrow(/rolled back 2 attempted/);

    // BOTH lane 1 (implement) AND lane 2 (tests) worktrees & branches must be completely gone!
    const branches = (await rawGit(["branch", "--list"], repoPath)).stdout;
    expect(branches).not.toContain("fanout/retry-jitter/implement");
    expect(branches).not.toContain("fanout/retry-jitter/tests");
    const wtList = (await rawGit(["worktree", "list", "--porcelain"], repoPath)).stdout;
    expect(wtList).not.toContain("retry-jitter/implement");
    expect(wtList).not.toContain("retry-jitter/tests");

    // Unrelated user worktree registration MUST still be preserved (no repo-wide prune!).
    expect(wtList).toContain("user-external-wt");
  });

  it("ignores inherited GIT_DIR and GIT_WORK_TREE during preview", async () => {
    const { repoPath } = await initTempGitRepo();
    const brief = sampleBrief(repoPath, { lanes: createDefaultFanoutLanes(2, ["codex", "agy"]) });
    const run = await createFanoutWorktrees(brief);
    const laneA = run.lanes[0]!;
    const laneB = run.lanes[1]!;

    await writeFile(path.join(laneA.worktreePath, "alpha.ts"), "export const a = 1;\n", "utf8");
    await rawGit(["add", "alpha.ts"], laneA.worktreePath);
    await rawGit(["commit", "-m", "Add alpha"], laneA.worktreePath);

    await writeFile(path.join(laneB.worktreePath, "beta.ts"), "export const b = 2;\n", "utf8");
    await rawGit(["add", "beta.ts"], laneB.worktreePath);
    await rawGit(["commit", "-m", "Add beta"], laneB.worktreePath);

    const headBefore = (await rawGit(["rev-parse", "HEAD"], repoPath)).stdout.trim();
    const prevGitDir = process.env["GIT_DIR"];
    const prevWorkTree = process.env["GIT_WORK_TREE"];
    process.env["GIT_DIR"] = path.join(repoPath, ".git");
    process.env["GIT_WORK_TREE"] = repoPath;

    try {
      const check = await checkLocalMergePlan(repoPath, "main", [laneA.branch, laneB.branch]);
      expect(check.ok).toBe(true);
      expect(check.kind).toBe("clean");
    } finally {
      if (prevGitDir === undefined) delete process.env["GIT_DIR"];
      else process.env["GIT_DIR"] = prevGitDir;
      if (prevWorkTree === undefined) delete process.env["GIT_WORK_TREE"];
      else process.env["GIT_WORK_TREE"] = prevWorkTree;
    }

    // Real checkout HEAD and files must be 100% untouched!
    expect((await rawGit(["rev-parse", "HEAD"], repoPath)).stdout.trim()).toBe(headBefore);
    expect(existsSync(path.join(repoPath, "alpha.ts"))).toBe(false);
    expect(existsSync(path.join(repoPath, "beta.ts"))).toBe(false);
  });

  it("uses the branch when a tag shares its name, counts nested and binary files and rejects a base starting with a dash", async () => {
    const { repoPath } = await initTempGitRepo();
    const brief = sampleBrief(repoPath, { lanes: createDefaultFanoutLanes(2, ["codex", "agy"]) });
    const run = await createFanoutWorktrees(brief);
    const laneA = run.lanes[0]!;
    const laneB = run.lanes[1]!;

    // Tag the starting commit with laneA's exact short branch name!
    await rawGit(["tag", laneA.branch, "HEAD"], repoPath);

    // Commit a new file on laneA after the tag.
    await writeFile(path.join(laneA.worktreePath, "shadowed.ts"), "export const realCommit = true;\n", "utf8");
    await rawGit(["add", "shadowed.ts"], laneA.worktreePath);
    await rawGit(["commit", "-m", "Commit past tag"], laneA.worktreePath);

    // In laneB: add 2 files inside a new untracked directory + 1 committed binary file.
    await writeFile(path.join(laneB.worktreePath, "icon.bin"), Buffer.from([0x00, 0x01, 0x02, 0xff]));
    await rawGit(["add", "icon.bin"], laneB.worktreePath);
    await rawGit(["commit", "-m", "Add binary file"], laneB.worktreePath);
    const untrackedDir = path.join(laneB.worktreePath, "nested-new");
    await mkdir(untrackedDir, { recursive: true });
    await writeFile(path.join(untrackedDir, "one.txt"), "1\n", "utf8");
    await writeFile(path.join(untrackedDir, "two.txt"), "2\n", "utf8");

    const inspected = await inspectFanoutLanes(run);
    expect(inspected.lanes[0]!.headSha).toMatch(/^[0-9a-f]{40}$/);
    expect(inspected.lanes[1]!.changedFiles).toBe(3); // 1 binary + 2 untracked in nested-new
    expect(inspected.lanes[1]!.hasBinaryChanges).toBe(true);
    expect(inspected.lanes[1]!.dirty).toBe(true);

    // Leading-dash baseBranch in inspectFanoutLanes is rejected before calling git.
    await expect(
      inspectFanoutLanes({ ...run, brief: { ...run.brief, baseBranch: "--output=/tmp/x" } }),
    ).rejects.toThrow(/Invalid base branch/);

    // Missing branch in checkLocalMergePlan returns kind: "error", NOT "conflict".
    const missingCheck = await checkLocalMergePlan(repoPath, "main", ["fanout/does/not-exist"]);
    expect(missingCheck.ok).toBe(false);
    expect(missingCheck.kind).toBe("error");
    expect(missingCheck.conflictingBranch).toBeNull();

    // Preview & merge laneA MUST resolve refs/heads/<branch> (NOT the tag!) so shadowed.ts lands on main.
    const check = await checkLocalMergePlan(repoPath, "main", [
      { branch: laneA.branch, worktreePath: laneA.worktreePath },
    ]);
    expect(check.ok).toBe(true);
    const merged = await executeLocalMergeBack(
      repoPath,
      "main",
      [{ branch: laneA.branch, worktreePath: laneA.worktreePath, headSha: inspected.lanes[0]!.headSha }],
      true,
      { verifiedCheck: check },
    );
    expect(merged.ok).toBe(true);
    expect(existsSync(path.join(repoPath, "shadowed.ts"))).toBe(true);
  });

  it("preserves lanes with local changes and distinguishes sibling paths ending in spaces", async () => {
    const { parentDir, repoPath } = await initTempGitRepo();
    await writeFile(path.join(repoPath, ".gitignore"), "*.local\n", "utf8");
    await rawGit(["add", ".gitignore"], repoPath);
    await rawGit(["commit", "-m", "Add gitignore"], repoPath);

    const brief = sampleBrief(repoPath, { lanes: createDefaultFanoutLanes(2, ["codex", "agy"]) });
    const run = await createFanoutWorktrees(brief);
    const laneA = run.lanes[0]!;

    // Edit tracked file + add untracked file + add ignored file in laneA WITHOUT committing.
    await writeFile(path.join(laneA.worktreePath, "dispatch.ts"), "export const keepMe = 1;\n", "utf8");
    await writeFile(path.join(laneA.worktreePath, "notes.txt"), "untracked work\n", "utf8");
    await writeFile(path.join(laneA.worktreePath, "scratch.local"), "ignored work\n", "utf8");

    const dirtyMerge = await executeLocalMergeBack(
      repoPath,
      "main",
      [{ branch: laneA.branch, worktreePath: laneA.worktreePath }],
      true,
    );
    expect(dirtyMerge.ok).toBe(true);
    // Dirty worktree MUST NOT be force-deleted; all local edits survive and cleanupFailures explains why.
    expect(existsSync(laneA.worktreePath)).toBe(true);
    expect(await readFile(path.join(laneA.worktreePath, "notes.txt"), "utf8")).toBe("untracked work\n");
    expect(await readFile(path.join(laneA.worktreePath, "scratch.local"), "utf8")).toBe("ignored work\n");
    expect(dirtyMerge.removedWorktrees).toEqual([]);
    expect(dirtyMerge.cleanupFailures.length).toBeGreaterThan(0);

    // Trailing-space sibling worktree paths: "other" vs "other " (lossless -z parsing).
    const plainPath = path.join(parentDir, "other");
    const spacePath = path.join(parentDir, "other ");
    await rawGit(["worktree", "add", "-b", "fanout/sib/plain", "--", plainPath, "main"], repoPath);
    await rawGit(["worktree", "add", "-b", "fanout/sib/space", "--", spacePath, "main"], repoPath);

    // Put an uncommitted edit in "other" (no trailing space), commit clean change in "other " (trailing space).
    await writeFile(path.join(plainPath, "keep-plain.txt"), "do not delete\n", "utf8");
    await writeFile(path.join(spacePath, "from-space.ts"), "export const spaced = true;\n", "utf8");
    await rawGit(["add", "from-space.ts"], spacePath);
    await rawGit(["commit", "-m", "Spaced lane commit"], spacePath);

    const sibMerge = await executeLocalMergeBack(
      repoPath,
      "main",
      [{ branch: "fanout/sib/space", worktreePath: spacePath }],
      true,
    );
    expect(sibMerge.ok).toBe(true);
    expect(existsSync(spacePath)).toBe(false);
    expect(existsSync(plainPath)).toBe(true);
    expect(await readFile(path.join(plainPath, "keep-plain.txt"), "utf8")).toBe("do not delete\n");
  });

  it("protects ignored files and concurrent edits and rejects a stale merge check", async () => {
    const { repoPath } = await initTempGitRepo();
    await writeFile(path.join(repoPath, ".gitignore"), "local.env\n", "utf8");
    await rawGit(["add", ".gitignore"], repoPath);
    await rawGit(["commit", "-m", "Ignore local.env"], repoPath);
    await writeFile(path.join(repoPath, "local.env"), "USER_LOCAL_VALUE=keep\n", "utf8");

    const brief = sampleBrief(repoPath, { lanes: createDefaultFanoutLanes(2, ["codex", "agy"]) });
    const run = await createFanoutWorktrees(brief);
    const laneA = run.lanes[0]!;
    const laneB = run.lanes[1]!;

    // Force-add local.env on laneA.
    await writeFile(path.join(laneA.worktreePath, "local.env"), "OVERWRITTEN=bad\n", "utf8");
    await rawGit(["add", "-f", "local.env"], laneA.worktreePath);
    await rawGit(["commit", "-m", "Force-add ignored file"], laneA.worktreePath);

    const ignoredCheck = await checkLocalMergePlan(repoPath, "main", [laneA.branch]);
    expect(ignoredCheck.ok).toBe(false);
    expect(ignoredCheck.conflictingFiles).toContain("local.env");

    const ignoredMerge = await executeLocalMergeBack(repoPath, "main", [laneA.branch], false);
    expect(ignoredMerge.ok).toBe(false);
    expect(ignoredMerge.conflictingFiles).toContain("local.env");
    expect(await readFile(path.join(repoPath, "local.env"), "utf8")).toBe("USER_LOCAL_VALUE=keep\n");

    // Clean commit on laneB + stale verifiedCheck rejection + concurrent edit preservation.
    await writeFile(path.join(laneB.worktreePath, "clean.ts"), "export const ok = 1;\n", "utf8");
    await rawGit(["add", "clean.ts"], laneB.worktreePath);
    await rawGit(["commit", "-m", "Clean lane B"], laneB.worktreePath);

    const freshCheck = await checkLocalMergePlan(repoPath, "main", [laneB.branch]);
    expect(freshCheck.ok).toBe(true);

    // Advance laneB (touching dispatch.ts too) after check -> verifiedCheck is now stale and MUST be rejected.
    await writeFile(path.join(laneB.worktreePath, "dispatch.ts"), "export function dispatch() {\n  return 42;\n}\n", "utf8");
    await rawGit(["add", "dispatch.ts"], laneB.worktreePath);
    await rawGit(["commit", "-m", "Update dispatch after check"], laneB.worktreePath);

    const staleMerge = await executeLocalMergeBack(repoPath, "main", [laneB.branch], false, {
      verifiedCheck: freshCheck,
    });
    expect(staleMerge.ok).toBe(false);
    expect(staleMerge.error).toContain("stale");

    // Simulate concurrent user edit to dispatch.ts arriving right as final --ff-only applies:
    // Git refuses to overwrite it and fan-out MUST NOT run reset --hard to erase it!
    const headBeforeRace = (await rawGit(["rev-parse", "HEAD"], repoPath)).stdout.trim();
    let injectedEdit = false;
    const raceRunner: GitCommandRunner = async (args, cwd) => {
      if (!injectedEdit && args.includes("merge") && args.includes("--ff-only")) {
        injectedEdit = true;
        await writeFile(path.join(repoPath, "dispatch.ts"), "export const userConcurrentEdit = true;\n", "utf8");
      }
      return execGit(args, cwd);
    };
    const raceMerge = await executeLocalMergeBack(repoPath, "main", [laneB.branch], false, {
      runGit: raceRunner,
    });
    expect(raceMerge.ok).toBe(false);
    expect(raceMerge.originalHead).toBe(headBeforeRace);
    expect((await rawGit(["rev-parse", "HEAD"], repoPath)).stdout.trim()).toBe(headBeforeRace);
    expect(await readFile(path.join(repoPath, "dispatch.ts"), "utf8")).toBe(
      "export const userConcurrentEdit = true;\n",
    );
  });

  it("executes clean local --no-ff merge with cleanup, zero push calls, and scratch fallback cleanup without residue", async () => {
    const { repoPath } = await initTempGitRepo();
    const recordedCommands: string[][] = [];
    let failScratchRemoveOnce = true;
    const spyGit: GitCommandRunner = async (args, cwd) => {
      recordedCommands.push([...args]);
      if (failScratchRemoveOnce && args.includes("worktree") && args.includes("remove") && args.includes("--force")) {
        failScratchRemoveOnce = false;
        throw new Error("simulated scratch worktree remove failure");
      }
      return execGit(args, cwd);
    };

    const brief = sampleBrief(repoPath);
    const run = await createFanoutWorktrees(brief, { runGit: spyGit });
    const implLane = run.lanes[0]!;
    const testLane = run.lanes[1]!;

    await writeFile(
      path.join(implLane.worktreePath, "dispatch.ts"),
      "export function dispatch(attempt = 0) {\n  return Math.min(5, attempt + 1);\n}\n",
      "utf8",
    );
    await rawGit(["add", "dispatch.ts"], implLane.worktreePath);
    await rawGit(["commit", "-m", "Add bounded retry"], implLane.worktreePath);

    await writeFile(path.join(testLane.worktreePath, "backoff.test.ts"), "export const testCases = [1, 2, 3];\n", "utf8");
    await rawGit(["add", "backoff.test.ts"], testLane.worktreePath);
    await rawGit(["commit", "-m", "Add backoff tests"], testLane.worktreePath);

    const inspected = await inspectFanoutLanes(run, spyGit);
    const targets = [
      { branch: testLane.branch, worktreePath: testLane.worktreePath, headSha: inspected.lanes[1]!.headSha },
      { branch: implLane.branch, worktreePath: implLane.worktreePath, headSha: inspected.lanes[0]!.headSha },
    ];

    // Check succeeds AND fallback scratch cleanup leaves zero residue in git worktree list!
    const check = await checkLocalMergePlan(repoPath, "main", targets, spyGit);
    expect(check.ok).toBe(true);
    expect(check.cleanupFailures).toBeUndefined();
    expect((await rawGit(["worktree", "list", "--porcelain"], repoPath)).stdout).not.toContain(
      "adari-fanout-scratch-",
    );

    const mergeRes = await executeLocalMergeBack(repoPath, "main", targets, true, {
      runGit: spyGit,
      verifiedCheck: check,
    });
    expect(mergeRes.ok).toBe(true);
    expect(mergeRes.cleanupFailures).toEqual([]);
    expect(mergeRes.mergedBranches).toEqual([testLane.branch, implLane.branch]);
    expect(mergeRes.removedWorktrees).toHaveLength(2);
    expect(mergeRes.removedBranches).toEqual([testLane.branch, implLane.branch]);

    // Verify 2-parent --no-ff merge commit on main.
    const parents = (await rawGit(["rev-list", "--parents", "-n", "1", "HEAD"], repoPath)).stdout
      .trim()
      .split(/\s+/);
    expect(parents.length).toBe(3);

    // Zero push calls across the entire flow.
    expect(recordedCommands.filter((args) => args.includes("push"))).toEqual([]);
  });

  it("H1: fails closed on show-ref error and preserves unrelated checkouts, hook-written ignored files, and symlink-swapped parent targets", async () => {
    // 1. Injected show-ref read failure (exit 128) with pre-existing branch MUST fail closed without deleting the branch.
    {
      const { repoPath } = await initTempGitRepo();
      await rawGit(["branch", "fanout/retry-jitter/implement", "main"], repoPath);
      const brief = sampleBrief(repoPath, { lanes: createDefaultFanoutLanes(2, ["codex", "agy"]) });
      const flakyRunner: GitCommandRunner = async (args, cwd) => {
        if (args[0] === "show-ref" && args.includes("refs/heads/fanout/retry-jitter/implement")) {
          const err = Object.assign(new Error("fatal: failed to read packed-refs"), { code: 128 });
          throw err;
        }
        return execGit(args, cwd);
      };
      await expect(createFanoutWorktrees(brief, { runGit: flakyRunner })).rejects.toThrow(/Could not verify ref/);
      const branches = (await rawGit(["branch", "--list"], repoPath)).stdout;
      expect(branches).toContain("fanout/retry-jitter/implement");
    }

    // 2. Concurrent unrelated branch + untracked file registered at lane 2 path after lane 1 succeeds is preserved.
    {
      const { parentDir, repoPath } = await initTempGitRepo();
      const brief = sampleBrief(repoPath, { lanes: createDefaultFanoutLanes(2, ["codex", "agy"]) });
      const lane2Path = path.join(parentDir, "acme-api-worktrees", "retry-jitter", "tests");
      let addCount = 0;
      const concurrentRunner: GitCommandRunner = async (args, cwd) => {
        const res = await execGit(args, cwd);
        if (args[0] === "worktree" && args[1] === "add") {
          addCount += 1;
          if (addCount === 1) {
            await rawGit(["worktree", "add", "-b", "user/unrelated", "--", lane2Path, "main"], repoPath);
            await writeFile(path.join(lane2Path, "keep.txt"), "user work\n", "utf8");
          }
        }
        return res;
      };
      await expect(createFanoutWorktrees(brief, { runGit: concurrentRunner })).rejects.toThrow(/already registered|already exists/);
      // Unrelated checkout, untracked file, and branch MUST survive; lane 1 MUST unwind cleanly.
      expect(existsSync(path.join(lane2Path, "keep.txt"))).toBe(true);
      expect(await readFile(path.join(lane2Path, "keep.txt"), "utf8")).toBe("user work\n");
      const branches = (await rawGit(["branch", "--list"], repoPath)).stdout;
      expect(branches).toContain("user/unrelated");
      expect(branches).not.toContain("fanout/retry-jitter/implement");
    }

    // 3. Failing post-checkout hook that writes ignored local.env in lane 2 preserves local.env and reports residue.
    {
      const { parentDir, repoPath } = await initTempGitRepo();
      await writeFile(path.join(repoPath, ".gitignore"), "local.env\n", "utf8");
      await rawGit(["add", ".gitignore"], repoPath);
      await rawGit(["commit", "-m", "Ignore local.env"], repoPath);

      const hookPath = path.join(repoPath, ".git", "hooks", "post-checkout");
      await writeFile(
        hookPath,
        '#!/bin/sh\ncase "$PWD" in\n  */tests) printf "SECRET=1\\n" > local.env; exit 1 ;;\nesac\nexit 0\n',
        "utf8",
      );
      await chmod(hookPath, 0o755);

      const brief = sampleBrief(repoPath, { lanes: createDefaultFanoutLanes(2, ["codex", "agy"]) });
      const lane2Path = path.join(parentDir, "acme-api-worktrees", "retry-jitter", "tests");
      await expect(createFanoutWorktrees(brief)).rejects.toThrow(/Cleanup residue/);

      // Dirty ignored file in lane 2 MUST survive; clean lane 1 MUST be unwound.
      expect(await readFile(path.join(lane2Path, "local.env"), "utf8")).toBe("SECRET=1\n");
      const branches = (await rawGit(["branch", "--list"], repoPath)).stdout;
      expect(branches).not.toContain("fanout/retry-jitter/implement");
      expect(branches).toContain("fanout/retry-jitter/tests");
    }

    // 4. Parent dir renamed & replaced with symlink to outside fixture after add 1 MUST NOT delete outside sentinel.
    {
      const { parentDir, repoPath } = await initTempGitRepo();
      const outsideDir = realpathSync(await makeTempDir("adari-outside-swap-"));
      await mkdir(path.join(outsideDir, "implement"), { recursive: true });
      await writeFile(path.join(outsideDir, "implement", "keep"), "sentinel\n", "utf8");

      const brief = sampleBrief(repoPath, { lanes: createDefaultFanoutLanes(2, ["codex", "agy"]) });
      const slugParent = path.join(parentDir, "acme-api-worktrees", "retry-jitter");
      const movedParent = path.join(parentDir, "acme-api-worktrees", "retry-jitter-moved");
      let addCount = 0;
      const swapRunner: GitCommandRunner = async (args, cwd) => {
        const res = await execGit(args, cwd);
        if (args[0] === "worktree" && args[1] === "add") {
          addCount += 1;
          if (addCount === 1) {
            await rename(slugParent, movedParent);
            await symlink(outsideDir, slugParent);
          }
        }
        return res;
      };
      await expect(createFanoutWorktrees(brief, { runGit: swapRunner })).rejects.toThrow(/Cleanup residue/);
      expect(await readFile(path.join(outsideDir, "implement", "keep"), "utf8")).toBe("sentinel\n");
    }
  });

  it("H2: requires exact recorded worktreePath agreement and rejects cleanup on moved worktree, MERGE_HEAD, or --assume-unchanged edits", async () => {
    const { parentDir, repoPath } = await initTempGitRepo();
    const brief = sampleBrief(repoPath, { lanes: createDefaultFanoutLanes(2, ["codex", "agy"]) });
    const run = await createFanoutWorktrees(brief);
    const laneA = run.lanes[0]!;
    const laneB = run.lanes[1]!;

    await writeFile(path.join(laneA.worktreePath, "a.ts"), "export const a = 1;\n", "utf8");
    await rawGit(["add", "a.ts"], laneA.worktreePath);
    await rawGit(["commit", "-m", "Add a"], laneA.worktreePath);

    await writeFile(path.join(laneB.worktreePath, "b.ts"), "export const b = 2;\n", "utf8");
    await rawGit(["add", "b.ts"], laneB.worktreePath);
    await rawGit(["commit", "-m", "Add b"], laneB.worktreePath);

    // 1. Check with recorded worktreePath, then move worktree with `git worktree move` to personal.
    const checkA = await checkLocalMergePlan(repoPath, "main", [
      { branch: laneA.branch, worktreePath: laneA.worktreePath },
    ]);
    expect(checkA.ok).toBe(true);

    const movedPath = path.join(parentDir, "personal-checkout");
    await rawGit(["worktree", "move", laneA.worktreePath, movedPath], repoPath);

    // Passing string branch list with original verifiedCheck MUST be rejected (missing worktreePath agreement).
    const stringWithCheck = await executeLocalMergeBack(repoPath, "main", [laneA.branch], true, {
      verifiedCheck: checkA,
    });
    expect(stringWithCheck.ok).toBe(false);
    expect(stringWithCheck.error).toContain("stale");
    expect(existsSync(movedPath)).toBe(true);

    // Executing with original recorded worktreePath merges cleanly but MUST preserve moved checkout & branch with cleanupFailures.
    const movedMerge = await executeLocalMergeBack(
      repoPath,
      "main",
      [{ branch: laneA.branch, worktreePath: laneA.worktreePath }],
      true,
      { verifiedCheck: checkA },
    );
    expect(movedMerge.ok).toBe(true);
    expect(existsSync(movedPath)).toBe(true);
    expect((await rawGit(["branch", "--list"], repoPath)).stdout).toContain(laneA.branch);
    expect(movedMerge.cleanupFailures.length).toBeGreaterThan(0);

    // 2. Lane with --assume-unchanged hidden edit MUST be preserved on cleanup with cleanupFailures.
    await rawGit(["update-index", "--assume-unchanged", "b.ts"], laneB.worktreePath);
    await writeFile(path.join(laneB.worktreePath, "b.ts"), "export const b = 999; // hidden edit\n", "utf8");
    const assumeMerge = await executeLocalMergeBack(
      repoPath,
      "main",
      [{ branch: laneB.branch, worktreePath: laneB.worktreePath }],
      true,
    );
    expect(assumeMerge.ok).toBe(true);
    expect(existsSync(laneB.worktreePath)).toBe(true);
    expect(await readFile(path.join(laneB.worktreePath, "b.ts"), "utf8")).toContain("hidden edit");
    expect(assumeMerge.cleanupFailures.some((f) => f.includes("assume-unchanged"))).toBe(true);

    // 3. Lane with clean-porcelain uncommitted --no-ff merge (MERGE_HEAD present) MUST be preserved.
    const laneCPath = path.join(parentDir, "lane-c-wt");
    await rawGit(["worktree", "add", "-b", "fanout/test/c", "--", laneCPath, "main"], repoPath);
    await writeFile(path.join(laneCPath, "c.ts"), "export const c = 3;\n", "utf8");
    await rawGit(["add", "c.ts"], laneCPath);
    await rawGit(["commit", "-m", "Add c"], laneCPath);
    await rawGit(["branch", "empty-side-c", "fanout/test/c"], repoPath);
    await rawGit(["checkout", "empty-side-c"], laneCPath);
    await rawGit(["commit", "--allow-empty", "-m", "Empty side"], laneCPath);
    await rawGit(["checkout", "fanout/test/c"], laneCPath);
    await rawGit(["merge", "--no-commit", "--no-ff", "empty-side-c"], laneCPath);

    const mergeHeadCleanup = await executeLocalMergeBack(
      repoPath,
      "main",
      [{ branch: "fanout/test/c", worktreePath: laneCPath }],
      true,
    );
    expect(mergeHeadCleanup.ok).toBe(true);
    expect(existsSync(laneCPath)).toBe(true);
    expect(mergeHeadCleanup.cleanupFailures.some((f) => f.includes("in-progress merge"))).toBe(true);
  });

  it("H3: rejects case-aliased checkout and .git boundaries (../REPO/nested and ../REPO/.GIT/work)", async () => {
    const { repoPath } = await initTempGitRepo("repo");

    // Pure domain check with caseInsensitive: true rejects both.
    expect(resolveWorktreeRoot("/workspace/repo", "repo", "../REPO/nested", { caseInsensitive: true }).ok).toBe(false);
    expect(resolveWorktreeRoot("/workspace/repo", "repo", "../REPO/.GIT/work", { caseInsensitive: true }).ok).toBe(false);

    // Service-level boundary check on real repo rejects both before creating any nested directory.
    const briefNested = sampleBrief(repoPath, { worktreeFolderPattern: "../REPO/nested" });
    await expect(createFanoutWorktrees(briefNested)).rejects.toThrow(/overlap|inside|protected|cannot/i);
    expect(existsSync(path.join(repoPath, "nested"))).toBe(false);

    const briefGit = sampleBrief(repoPath, { worktreeFolderPattern: "../REPO/.GIT/work" });
    await expect(createFanoutWorktrees(briefGit)).rejects.toThrow(/\.git|overlap|inside|protected|cannot/i);
    expect(existsSync(path.join(repoPath, ".git", "work"))).toBe(false);
  });

  it("H4: blocks overwriting ignored LOCAL.ENV in preview and via --no-overwrite-ignore during apply", async () => {
    const { repoPath } = await initTempGitRepo();
    await writeFile(path.join(repoPath, ".gitignore"), "local.env\n", "utf8");
    await rawGit(["add", ".gitignore"], repoPath);
    await rawGit(["commit", "-m", "Ignore local.env"], repoPath);

    const brief = sampleBrief(repoPath, { lanes: createDefaultFanoutLanes(2, ["codex", "agy"]) });
    const run = await createFanoutWorktrees(brief);
    const laneA = run.lanes[0]!;

    await writeFile(path.join(laneA.worktreePath, "local.env"), "LANE_OVERWRITE=bad\n", "utf8");
    await rawGit(["add", "-f", "local.env"], laneA.worktreePath);
    await rawGit(["commit", "-m", "Force-add local.env"], laneA.worktreePath);

    // 1. Write uppercase LOCAL.ENV on base checkout: preview catches case-folded collision on case-insensitive volumes.
    await writeFile(path.join(repoPath, "LOCAL.ENV"), "KEEP_LOCAL_UPPER=1\n", "utf8");
    const upperCheck = await checkLocalMergePlan(repoPath, "main", [laneA.branch]);
    expect(upperCheck.ok).toBe(false);
    expect(upperCheck.conflictingFiles.map((f) => f.toLowerCase())).toContain("local.env");

    // 2. Remove LOCAL.ENV before preview, then inject exact local.env right before --ff-only apply:
    // `--no-overwrite-ignore` MUST prevent Git from overwriting it!
    await rm(path.join(repoPath, "LOCAL.ENV"));
    const headBefore = (await rawGit(["rev-parse", "HEAD"], repoPath)).stdout.trim();
    let wroteIgnored = false;
    const raceIgnoredRunner: GitCommandRunner = async (args, cwd) => {
      if (!wroteIgnored && args.includes("merge") && args.includes("--ff-only")) {
        expect(args).toContain("--no-overwrite-ignore");
        wroteIgnored = true;
        await writeFile(path.join(repoPath, "local.env"), "KEEP_RACED_IGNORED=1\n", "utf8");
      }
      return execGit(args, cwd);
    };
    const racedRes = await executeLocalMergeBack(repoPath, "main", [laneA.branch], false, {
      runGit: raceIgnoredRunner,
    });
    expect(racedRes.ok).toBe(false);
    expect((await rawGit(["rev-parse", "HEAD"], repoPath)).stdout.trim()).toBe(headBefore);
    expect(await readFile(path.join(repoPath, "local.env"), "utf8")).toBe("KEEP_RACED_IGNORED=1\n");
  });

  it("H5: resolves full symbolic-ref refs/heads/main even when tag 'main' and branch 'heads/main' exist", async () => {
    const { repoPath } = await initTempGitRepo();
    await rawGit(["tag", "main", "HEAD"], repoPath);
    await rawGit(["branch", "heads/main", "HEAD"], repoPath);

    const pf = await preflightFanoutRepo(repoPath);
    expect(pf.ok).toBe(true);
    expect(pf.baseBranch).toBe("main");

    const headsMainBefore = (await rawGit(["rev-parse", "refs/heads/heads/main"], repoPath)).stdout.trim();
    const brief = sampleBrief(repoPath, { lanes: createDefaultFanoutLanes(2, ["codex", "agy"]) });
    const run = await createFanoutWorktrees(brief);
    const laneA = run.lanes[0]!;
    await writeFile(path.join(laneA.worktreePath, "tag-safe.ts"), "export const safe = true;\n", "utf8");
    await rawGit(["add", "tag-safe.ts"], laneA.worktreePath);
    await rawGit(["commit", "-m", "Tag-safe commit"], laneA.worktreePath);

    const mergeRes = await executeLocalMergeBack(repoPath, "main", [laneA.branch], false);
    expect(mergeRes.ok).toBe(true);
    expect(existsSync(path.join(repoPath, "tag-safe.ts"))).toBe(true);
    expect((await rawGit(["rev-parse", "refs/heads/heads/main"], repoPath)).stdout.trim()).toBe(headsMainBefore);
  });

  it("H6: neutralizes branch.<name>.mergeOptions=--squash and verifies full post-apply ref, staged residue, and unknown state", async () => {
    const { repoPath } = await initTempGitRepo();
    await rawGit(["config", "branch.main.mergeOptions", "--squash"], repoPath);

    const brief = sampleBrief(repoPath, { lanes: createDefaultFanoutLanes(2, ["codex", "agy"]) });
    const run = await createFanoutWorktrees(brief);
    const laneA = run.lanes[0]!;
    const laneB = run.lanes[1]!;

    await writeFile(path.join(laneA.worktreePath, "sq1.ts"), "export const s1 = 1;\n", "utf8");
    await rawGit(["add", "sq1.ts"], laneA.worktreePath);
    await rawGit(["commit", "-m", "Add sq1"], laneA.worktreePath);

    await writeFile(path.join(laneB.worktreePath, "sq2.ts"), "export const s2 = 2;\n", "utf8");
    await rawGit(["add", "sq2.ts"], laneB.worktreePath);
    await rawGit(["commit", "-m", "Add sq2"], laneB.worktreePath);

    // 1. --no-squash overrides branch.main.mergeOptions=--squash so HEAD advances cleanly with zero staged residue.
    const headBeforeSq = (await rawGit(["rev-parse", "HEAD"], repoPath)).stdout.trim();
    const sqRes = await executeLocalMergeBack(
      repoPath,
      "main",
      [{ branch: laneA.branch, worktreePath: laneA.worktreePath }],
      false,
    );
    expect(sqRes.ok).toBe(true);
    expect((await rawGit(["rev-parse", "HEAD"], repoPath)).stdout.trim()).not.toBe(headBeforeSq);
    expect((await rawGit(["status", "--porcelain=v1"], repoPath)).stdout.trim()).toBe("");

    // 2. Branch switched right before --ff-only apply is caught by post-apply verification; laneB MUST NOT be deleted.
    const mainShaBeforeSwitch = (await rawGit(["rev-parse", "refs/heads/main"], repoPath)).stdout.trim();
    await rawGit(["branch", "other-branch", "main"], repoPath);
    let switched = false;
    const switchRunner: GitCommandRunner = async (args, cwd) => {
      if (!switched && args.includes("merge") && args.includes("--ff-only")) {
        switched = true;
        await rawGit(["checkout", "other-branch"], repoPath);
      }
      return execGit(args, cwd);
    };
    const switchRes = await executeLocalMergeBack(
      repoPath,
      "main",
      [{ branch: laneB.branch, worktreePath: laneB.worktreePath }],
      true,
      { runGit: switchRunner },
    );
    expect(switchRes.ok).toBe(false);
    expect(switchRes.mergedBranches).toEqual([]);
    expect(existsSync(laneB.worktreePath)).toBe(true);
    expect((await rawGit(["rev-parse", "refs/heads/main"], repoPath)).stdout.trim()).toBe(mainShaBeforeSwitch);
    await rawGit(["checkout", "main"], repoPath);

    // 3. Holding .git/refs/heads/main.lock during apply reports stagedResidue honestly without running reset --hard.
    const lockPath = path.join(repoPath, ".git", "refs", "heads", "main.lock");
    let locked = false;
    const lockRunner: GitCommandRunner = async (args, cwd) => {
      if (!locked && args.includes("merge") && args.includes("--ff-only")) {
        locked = true;
        await writeFile(lockPath, "locked\n", "utf8");
      }
      return execGit(args, cwd);
    };
    let lockRes: FanoutMergeResult;
    try {
      lockRes = await executeLocalMergeBack(
        repoPath,
        "main",
        [{ branch: laneB.branch, worktreePath: laneB.worktreePath }],
        false,
        { runGit: lockRunner },
      );
    } finally {
      if (existsSync(lockPath)) await rm(lockPath);
    }
    expect(lockRes.ok).toBe(false);
    expect(lockRes.stagedResidue).toContain("sq2.ts");
    expect(lockRes.error).toContain("staged changes remain");
    // Clean staged residue manually before next sub-test.
    await rawGit(["reset", "--hard", "HEAD"], repoPath);

    // 4. Failing post-apply HEAD reads after fast-forward reports unknownState: true honestly.
    let applyDone = false;
    const unreadablePostRunner: GitCommandRunner = async (args, cwd) => {
      if (applyDone && cwd === repoPath && args[0] === "rev-parse" && args.includes("HEAD")) {
        throw new Error("simulated post-apply HEAD read failure");
      }
      const res = await execGit(args, cwd);
      if (args.includes("merge") && args.includes("--ff-only")) {
        applyDone = true;
      }
      return res;
    };
    const unknownRes = await executeLocalMergeBack(
      repoPath,
      "main",
      [{ branch: laneB.branch, worktreePath: laneB.worktreePath }],
      false,
      { runGit: unreadablePostRunner },
    );
    expect(unknownRes.ok).toBe(false);
    expect(unknownRes.unknownState).toBe(true);
    expect(unknownRes.error).toContain("could not be fully verified");
  });

  it("H7 & Medium 2: fails closed on scratch symbolic-ref exit 128 and preflight git-dir failure, and cleans relative-path scratch metadata", async () => {
    const { repoPath } = await initTempGitRepo();
    const brief = sampleBrief(repoPath, { lanes: createDefaultFanoutLanes(2, ["codex", "agy"]) });
    const run = await createFanoutWorktrees(brief);
    const laneA = run.lanes[0]!;
    await writeFile(path.join(laneA.worktreePath, "h7.ts"), "export const ok = 1;\n", "utf8");
    await rawGit(["add", "h7.ts"], laneA.worktreePath);
    await rawGit(["commit", "-m", "Add h7"], laneA.worktreePath);

    // 1. H7: Scratch `symbolic-ref --quiet HEAD` exiting 128 MUST fail closed (never treated as detached).
    const exit128Runner: GitCommandRunner = async (args, cwd) => {
      if (cwd !== repoPath && args[0] === "symbolic-ref" && args.includes("HEAD")) {
        const err = Object.assign(new Error("fatal: not a git repository"), { code: 128 });
        throw err;
      }
      return execGit(args, cwd);
    };
    const check128 = await checkLocalMergePlan(repoPath, "main", [laneA.branch], exit128Runner);
    expect(check128.ok).toBe(false);
    expect(check128.kind).toBe("error");

    // 2. H7: Failing `rev-parse --git-dir` during preflight MUST fail closed (never return ok: true).
    const badGitDirPreflight = await preflightFanoutRepo(repoPath, async (args, cwd) => {
      if (args[0] === "rev-parse" && args[1] === "--git-dir") {
        throw new Error("simulated git-dir failure");
      }
      return execGit(args, cwd);
    });
    expect(badGitDirPreflight.ok).toBe(false);
    expect(badGitDirPreflight.error).toContain("Could not inspect Git directory");

    // 3. Medium 2: `worktree.useRelativePaths=true` + failed `worktree remove` cleans relative gitdir registration cleanly.
    await rawGit(["config", "worktree.useRelativePaths", "true"], repoPath);
    let failRemove = true;
    const relRunner: GitCommandRunner = async (args, cwd) => {
      if (failRemove && args.includes("worktree") && args.includes("remove") && args.includes("--force")) {
        failRemove = false;
        throw new Error("simulated remove failure");
      }
      return execGit(args, cwd);
    };
    const relCheck = await checkLocalMergePlan(repoPath, "main", [laneA.branch], relRunner);
    expect(relCheck.ok).toBe(true);
    expect(relCheck.cleanupFailures).toBeUndefined();
    expect((await rawGit(["worktree", "list", "--porcelain"], repoPath)).stdout).not.toContain(
      "adari-fanout-scratch-",
    );
  });

  it("H4: diffs remaining lane patch and stats from verified merge-base after partial merge without deleting prior lane files", async () => {
    const { repoPath } = await initTempGitRepo();
    const brief = sampleBrief(repoPath, { lanes: createDefaultFanoutLanes(2, ["codex", "agy"]) });
    const run = await createFanoutWorktrees(brief);
    const laneA = run.lanes[0]!;
    const laneB = run.lanes[1]!;

    await writeFile(path.join(laneA.worktreePath, "lane0.txt"), "from lane A\n", "utf8");
    await rawGit(["add", "lane0.txt"], laneA.worktreePath);
    await rawGit(["commit", "-m", "Add lane0"], laneA.worktreePath);

    await writeFile(path.join(laneB.worktreePath, "lane1.txt"), "from lane B\n", "utf8");
    await rawGit(["add", "lane1.txt"], laneB.worktreePath);
    await rawGit(["commit", "-m", "Add lane1"], laneB.worktreePath);

    const beforePartial = await inspectFanoutLanes(run);
    const targetA = {
      laneId: laneA.id,
      branch: laneA.branch,
      worktreePath: laneA.worktreePath,
      headSha: beforePartial.lanes[0]!.headSha!,
    };
    const checkA = await checkLocalMergePlan(repoPath, "main", [targetA], {
      runId: run.id,
      selectionGeneration: 0,
      requireCleanLaneWorktrees: true,
    });
    expect(checkA.ok).toBe(true);

    const mergeA = await executeLocalMergeBack(repoPath, "main", [targetA], true, {
      runId: run.id,
      selectionGeneration: 0,
      verifiedCheck: checkA,
      requireCleanLaneWorktrees: true,
    });
    expect(mergeA.ok).toBe(true);
    expect(existsSync(path.join(repoPath, "lane0.txt"))).toBe(true);

    // Inspect remaining Lane B after main advanced past Lane A.
    const remaining = await inspectFanoutLanes({
      ...beforePartial,
      mergedBranches: mergeA.mergedBranches,
      lanes: beforePartial.lanes.filter((l) => !mergeA.mergedBranches.includes(l.branch)),
    });
    const liveMainSha = (await rawGit(["rev-parse", "refs/heads/main"], repoPath)).stdout.trim();
    expect(remaining.baseSha).toBe(liveMainSha);

    const inspectedB = remaining.lanes[0]!;
    expect(inspectedB.changedFiles).toBe(1);
    expect(inspectedB.addedLines).toBe(1);
    expect(inspectedB.deletedLines).toBe(0);
    expect(inspectedB.dirty).toBe(false);

    // Lane B's patch MUST contain only lane1.txt and NEVER inverse-delete lane0.txt.
    const patchB = await readFanoutLanePatch(repoPath, remaining.baseSha!, inspectedB.headSha!);
    expect(patchB).toContain("lane1.txt");
    expect(patchB).toContain("+from lane B");
    expect(patchB).not.toContain("lane0.txt");
    expect(patchB).not.toContain("deleted file mode");

    // Merging Lane B using live baseSha still succeeds cleanly and preserves both files.
    const targetB = {
      laneId: inspectedB.id,
      branch: inspectedB.branch,
      worktreePath: inspectedB.worktreePath,
      headSha: inspectedB.headSha!,
    };
    const checkB = await checkLocalMergePlan(repoPath, "main", [targetB], {
      runId: run.id,
      selectionGeneration: 1,
      requireCleanLaneWorktrees: true,
    });
    expect(checkB.ok).toBe(true);
    expect(checkB.baseSha).toBe(liveMainSha);
    const mergeB = await executeLocalMergeBack(repoPath, "main", [targetB], true, {
      runId: run.id,
      selectionGeneration: 1,
      verifiedCheck: checkB,
      requireCleanLaneWorktrees: true,
    });
    expect(mergeB.ok).toBe(true);
    expect(existsSync(path.join(repoPath, "lane0.txt"))).toBe(true);
    expect(existsSync(path.join(repoPath, "lane1.txt"))).toBe(true);
  });

  it("H5: rejects a lane dirtied after obtaining a clean check before applying merge", async () => {
    const { repoPath } = await initTempGitRepo();
    const brief = sampleBrief(repoPath, { lanes: createDefaultFanoutLanes(2, ["codex", "agy"]) });
    const run = await createFanoutWorktrees(brief);
    const laneA = run.lanes[0]!;

    await writeFile(path.join(laneA.worktreePath, "dispatch.ts"), "export const v = 1;\n", "utf8");
    await rawGit(["add", "dispatch.ts"], laneA.worktreePath);
    await rawGit(["commit", "-m", "Commit v1"], laneA.worktreePath);

    const inspected = await inspectFanoutLanes(run);
    const targetA = {
      laneId: laneA.id,
      branch: laneA.branch,
      worktreePath: laneA.worktreePath,
      headSha: inspected.lanes[0]!.headSha!,
    };
    const check = await checkLocalMergePlan(repoPath, "main", [targetA], {
      runId: run.id,
      selectionGeneration: 0,
      requireCleanLaneWorktrees: true,
    });
    expect(check.ok).toBe(true);

    // Dirty the tracked file AFTER check succeeded without committing.
    await writeFile(path.join(laneA.worktreePath, "dispatch.ts"), "export const v = 2;\n", "utf8");
    const mainHeadBefore = (await rawGit(["rev-parse", "refs/heads/main"], repoPath)).stdout.trim();

    const dirtyCheck = await checkLocalMergePlan(repoPath, "main", [targetA], {
      runId: run.id,
      selectionGeneration: 0,
      requireCleanLaneWorktrees: true,
    });
    expect(dirtyCheck.ok).toBe(false);
    expect(dirtyCheck.error).toMatch(/Uncommitted changes/i);

    const dirtyMerge = await executeLocalMergeBack(repoPath, "main", [targetA], true, {
      runId: run.id,
      selectionGeneration: 0,
      verifiedCheck: check,
      requireCleanLaneWorktrees: true,
    });
    expect(dirtyMerge.ok).toBe(false);
    expect(dirtyMerge.error).toMatch(/Uncommitted changes/i);
    expect((await rawGit(["rev-parse", "refs/heads/main"], repoPath)).stdout.trim()).toBe(mainHeadBefore);
    expect(await readFile(path.join(laneA.worktreePath, "dispatch.ts"), "utf8")).toBe("export const v = 2;\n");
  });
});

describe("Halo v2 Fan-Out UI components & CSS regressions", () => {
  it("Step 1: requires affirmative preflight, shows validation errors, preserves drafts across 4->2->4, and clears stale modelLabel", () => {
    let currentBrief = sampleBrief("/workspace/acme-api", {
      lanes: createDefaultFanoutLanes(4, ["codex", "agy", "claude"]),
    });
    currentBrief = {
      ...currentBrief,
      lanes: currentBrief.lanes.map((l) =>
        l.id === "lane-3"
          ? { ...l, modelLabel: "Opus 5.5" }
          : l.id === "lane-4"
            ? { ...l, instruction: "Keep my custom lane 4 prompt" }
            : l,
      ),
    };

    const quotasNoModel: readonly FanoutAgentQuota[] = [
      { agentKind: "codex", label: "Codex", remainingPercent: 94, status: "ok" }, // no modelLabel
      { agentKind: "agy", label: "Antigravity", modelLabel: "Gemini", remainingPercent: 86, status: "ok" },
      { agentKind: "claude", label: "Claude", modelLabel: "Opus 5.5", remainingPercent: 8, capInMinutes: 22, status: "ok" },
    ];

    // 1. Null preflight keeps Start disabled.
    const host = new HookHost<FanoutFlowProps>(FanoutFlow, {
      step: 1,
      brief: currentBrief,
      preflight: null,
      quotas: quotasNoModel,
      onChangeBrief: (next) => {
        currentBrief = next;
      },
    });
    const treeNullPreflight = host.render();
    const startNull = elements(treeNullPreflight)
      .filter((el) => el.type === "button")
      .find((b) => collectText(b).includes("Start 4 agents"));
    expect(startNull?.props["disabled"]).toBe(true);

    // 2. Click quota nudge "Use Codex" -> clears stale "Opus 5.5" modelLabel.
    const useCodexBtn = elements(treeNullPreflight)
      .filter((el) => el.type === "button")
      .find((b) => collectText(b) === "Use Codex");
    expect(useCodexBtn).toBeDefined();
    (useCodexBtn!.props["onClick"] as () => void)();
    expect(currentBrief.lanes[2]!.agentKind).toBe("codex");
    expect(currentBrief.lanes[2]!.modelLabel).toBeUndefined();

    // 3. Resize 4 -> 2 -> 4 preserves custom lane-4 instruction.
    const tree2 = host.render({
      step: 1,
      brief: currentBrief,
      preflight: {
        ok: true,
        gitVersion: { raw: "2.45.0", major: 2, minor: 45, patch: 0, supported: true },
        gitSupported: true,
        isGitRepo: true,
        baseBranch: "main",
        isClean: true,
        dirtyFiles: [],
        error: null,
      },
      quotas: quotasNoModel,
      onChangeBrief: (next) => {
        currentBrief = next;
      },
    });
    const twoBtn = elements(tree2)
      .filter((el) => el.type === "button")
      .find((b) => collectText(b) === "2");
    (twoBtn!.props["onClick"] as () => void)();
    expect(currentBrief.lanes).toHaveLength(2);

    const treeAfterShrink = host.render({
      step: 1,
      brief: currentBrief,
      preflight: {
        ok: true,
        gitVersion: { raw: "2.45.0", major: 2, minor: 45, patch: 0, supported: true },
        gitSupported: true,
        isGitRepo: true,
        baseBranch: "main",
        isClean: true,
        dirtyFiles: [],
        error: null,
      },
      quotas: quotasNoModel,
      onChangeBrief: (next) => {
        currentBrief = next;
      },
    });
    const fourBtn = elements(treeAfterShrink)
      .filter((el) => el.type === "button")
      .find((b) => collectText(b) === "4");
    (fourBtn!.props["onClick"] as () => void)();
    expect(currentBrief.lanes).toHaveLength(4);
    expect(currentBrief.lanes[3]!.instruction).toBe("Keep my custom lane 4 prompt");

    // 4. Duplicate suffixes show visible validation error inline beside disabled Start.
    const dupTree = host.render({
      step: 1,
      brief: {
        ...currentBrief,
        lanes: [
          { ...currentBrief.lanes[0]!, branchSuffix: "dup", reportOnly: false },
          { ...currentBrief.lanes[1]!, branchSuffix: "dup", reportOnly: false },
        ],
      },
      preflight: {
        ok: true,
        gitVersion: { raw: "2.45.0", major: 2, minor: 45, patch: 0, supported: true },
        gitSupported: true,
        isGitRepo: true,
        baseBranch: "main",
        isClean: true,
        dirtyFiles: [],
        error: null,
      },
      quotas: quotasNoModel,
    });
    expect(collectText(dupTree)).toContain("Duplicate lane branch");
    host.unmount();
  });

  it("scopes shortcuts to the run strip outside text fields and shows binary and report-only changes", () => {
    const baseRun = sampleRun();
    const runWithBinary: FanoutRun = {
      ...baseRun,
      lanes: [
        { ...baseRun.lanes[0]!, addedLines: 0, deletedLines: 0, changedFiles: 1, hasBinaryChanges: true },
        baseRun.lanes[1]!,
        baseRun.lanes[2]!, // reportOnly: true
      ],
    };

    // Editable targets and composing/defaultPrevented events MUST be ignored.
    expect(isEditableEventTarget({ tagName: "TEXTAREA" })).toBe(true);
    expect(isEditableEventTarget({ tagName: "INPUT" })).toBe(true);
    expect(isEditableEventTarget({ isContentEditable: true })).toBe(true);
    expect(isEditableEventTarget({ getAttribute: (n: string) => (n === "role" ? "textbox" : null) })).toBe(true);

    expect(
      fanoutLaneIndexFromKeyEvent(
        {
          altKey: true,
          metaKey: false,
          ctrlKey: false,
          shiftKey: false,
          code: "Digit1",
          key: "¡",
          target: { tagName: "TEXTAREA" },
        },
        3,
      ),
    ).toBeNull();
    expect(
      fanoutLaneIndexFromKeyEvent(
        { altKey: true, metaKey: false, ctrlKey: false, shiftKey: false, code: "Digit1", key: "¡", isComposing: true },
        3,
      ),
    ).toBeNull();
    expect(
      fanoutLaneIndexFromKeyEvent(
        {
          altKey: true,
          metaKey: false,
          ctrlKey: false,
          shiftKey: false,
          code: "Digit1",
          key: "¡",
          defaultPrevented: true,
        },
        3,
      ),
    ).toBeNull();

    const selectedHistory: string[] = [];
    const host = new HookHost<FanoutRunStripProps>(FanoutRunStrip, {
      run: runWithBinary,
      selectedLaneId: "lane-2",
      startedAgoLabel: "14m ago",
      onSelectLane: (id) => selectedHistory.push(id),
      active: false,
    });
    const tree = host.render();
    const text = collectText(tree);

    // Binary-only lane shows "1 file" (not "no changes"); report-only shows "report only" (never ".../review").
    expect(text).toContain("1 file");
    expect(text).toContain("report only");
    expect(text).not.toContain(".../review");

    // Outer tab onKeyDown MUST NOT swallow Enter/Space when target is a nested button (target !== currentTarget).
    const cells = elements(tree).filter((el) => el.props["data-lane-id"] !== undefined);
    let nestedPrevented = false;
    (cells[0]!.props["onKeyDown"] as (ev: unknown) => void)({
      key: "Enter",
      target: { tagName: "BUTTON" },
      currentTarget: { tagName: "DIV" },
      preventDefault: () => {
        nestedPrevented = true;
      },
    });
    expect(nestedPrevented).toBe(false);
    expect(selectedHistory).toEqual([]);

    // When tab itself owns the event (target === currentTarget), Enter activates it.
    const selfNode = { tagName: "DIV" };
    (cells[0]!.props["onKeyDown"] as (ev: unknown) => void)({
      key: "Enter",
      target: selfNode,
      currentTarget: selfNode,
      preventDefault: () => {
        nestedPrevented = true;
      },
    });
    expect(nestedPrevented).toBe(true);
    expect(selectedHistory).toEqual(["lane-1"]);
    host.unmount();
  });

  it("checks the exact branch tips again when the run, lanes or merge order change", () => {
    const baseRun = sampleRun();
    const run1: FanoutRun = {
      ...baseRun,
      id: "run-1",
      step: 3,
      cleanupAfterMerge: false, // Must NOT default to true when advancing from Step 1 without remount!
      lanes: baseRun.lanes.map((l) => ({ ...l, status: "ready" })),
    };

    const mergeCalls: Array<{ branches: readonly string[]; cleanup: boolean }> = [];
    const recheckCalls: Array<readonly string[]> = [];

    // 1. Mount Step 1 with run = null, then advance to run1 (cleanupAfterMerge = false) without remounting!
    const host = new HookHost<FanoutFlowProps>(FanoutFlow, {
      step: 1,
      brief: run1.brief,
      run: null,
    });
    host.render();

    // Without a merge check, Merge stays disabled and cleanup defaults to off.
    const uncheckedTree = host.render({
      step: 3,
      brief: run1.brief,
      run: run1,
      mergeConflictCheck: null,
      onRecheckMerge: (branches) => recheckCalls.push(branches),
      onExecuteLocalMerge: (branches, cleanup) => mergeCalls.push({ branches, cleanup }),
    });
    const switchBtn = elements(uncheckedTree).find((el) => el.props["role"] === "switch");
    expect(switchBtn?.props["aria-checked"]).toBe(false);
    const mergeBtnUnchecked = elements(uncheckedTree)
      .filter((el) => el.type === "button")
      .find((b) => collectText(b).includes("Merge 2 branches into main"));
    expect(mergeBtnUnchecked?.props["disabled"]).toBe(true);

    // 2. Supply fresh matching check for [implement, tests] -> Merge enables!
    const checkImplTests = cleanCheckForRun(run1, [run1.lanes[0]!, run1.lanes[1]!]);
    const checkedTree = host.render({
      step: 3,
      brief: run1.brief,
      run: run1,
      mergeConflictCheck: checkImplTests,
      onRecheckMerge: (branches) => recheckCalls.push(branches),
      onExecuteLocalMerge: (branches, cleanup) => mergeCalls.push({ branches, cleanup }),
    });
    const mergeBtnChecked = elements(checkedTree)
      .filter((el) => el.type === "button")
      .find((b) => collectText(b).includes("Merge 2 branches into main"));
    expect(mergeBtnChecked?.props["disabled"]).toBe(false);

    // 3. Reorder Tests above Implement -> previous check becomes STALE, Merge disables immediately!
    const moveTestsUp = elements(checkedTree)
      .filter((el) => el.type === "button")
      .find((b) => b.props["aria-label"] === "Move Tests up");
    (moveTestsUp!.props["onClick"] as () => void)();

    const staleTree = host.tree;
    expect(collectText(staleTree)).toContain("Selection or branch tips changed");
    const mergeBtnStale = elements(staleTree)
      .filter((el) => el.type === "button")
      .find((b) => collectText(b).includes("Merge 2 branches into main"));
    expect(mergeBtnStale?.props["disabled"]).toBe(true);

    // Re-check receives the active reordered branch list [tests, implement].
    const recheckBtn = elements(staleTree)
      .filter((el) => el.type === "button")
      .find((b) => collectText(b) === "Re-check");
    (recheckBtn!.props["onClick"] as () => void)();
    expect(recheckCalls).toEqual([["fanout/retry-jitter/tests", "fanout/retry-jitter/implement"]]);

    // 4. Refresh all lanes in run1 back to "working" -> Merge drops ineligible lanes (0 branches)!
    const workingRun1: FanoutRun = {
      ...run1,
      lanes: run1.lanes.map((l) => ({ ...l, status: "working" })),
    };
    const workingTree = host.render({
      step: 3,
      brief: workingRun1.brief,
      run: workingRun1,
      mergeConflictCheck: checkImplTests,
      onExecuteLocalMerge: (branches, cleanup) => mergeCalls.push({ branches, cleanup }),
    });
    const mergeBtnWorking = elements(workingTree)
      .filter((el) => el.type === "button")
      .find((b) => collectText(b).includes("Merge 0 branches"));
    expect(mergeBtnWorking?.props["disabled"]).toBe(true);

    // 5. Swap to a completely different run2 -> local state scopes to run-2 without leaking run-1 branches or cleanup!
    const run2 = sampleRun("/workspace/other-repo", {
      id: "run-2",
      step: 3,
      cleanupAfterMerge: true,
      lanes: [
        {
          ...run1.lanes[0]!,
          id: "r2-a",
          branch: "fanout/other/a",
          worktreePath: "/workspace/other-repo-worktrees/other/a",
          status: "ready",
        },
      ],
    });
    const checkRun2 = cleanCheckForRun(run2, [run2.lanes[0]!]);
    const run2Tree = host.render({
      step: 3,
      brief: run2.brief,
      run: run2,
      mergeConflictCheck: checkRun2,
      onExecuteLocalMerge: (branches, cleanup) => mergeCalls.push({ branches, cleanup }),
    });
    const run2MergeBtn = elements(run2Tree)
      .filter((el) => el.type === "button")
      .find((b) => collectText(b).includes("Merge 1 branch into main"));
    expect(run2MergeBtn?.props["disabled"]).toBe(false);
    (run2MergeBtn!.props["onClick"] as () => void)();
    expect(mergeCalls).toEqual([{ branches: ["fanout/other/a"], cleanup: true }]);

    expect(
      isFanoutSubmitShortcut({ key: "Enter", metaKey: true, ctrlKey: false, altKey: false, shiftKey: false }),
    ).toBe(true);
    host.unmount();
  });

  it("H8, H9, H10, Medium 1 & Medium 2: enforces preflight scope, SHA/runId/generation checks, cross-run Push isolation, cleanup warnings, and multi-row RunStrip containment", async () => {
    // 1. Medium 1: Switching repo in Step 1 while old passing preflight remains disables Start & hides clean indicator.
    const apiBrief = sampleBrief("/workspace/api");
    const otherBrief = sampleBrief("/workspace/other");
    const apiPreflight: FanoutRepoPreflight = {
      ok: true,
      gitVersion: { raw: "2.45.0", major: 2, minor: 45, patch: 0, supported: true },
      gitSupported: true,
      isGitRepo: true,
      hostId: "studio",
      requestedRepoPath: "/workspace/api",
      repoTopLevel: "/workspace/api",
      baseBranch: "main",
      baseSha: SHA_BASE,
      isClean: true,
      dirtyFiles: [],
      error: null,
    };
    expect(doesPreflightMatchBrief(apiPreflight, apiBrief)).toBe(true);
    expect(doesPreflightMatchBrief(apiPreflight, otherBrief)).toBe(false);

    const startCalls: string[] = [];
    const step1Host = new HookHost<FanoutFlowProps>(FanoutFlow, {
      step: 1,
      brief: apiBrief,
      preflight: apiPreflight,
      onStart: (b) => startCalls.push(b.repoPath),
    });
    const apiTree = step1Host.render();
    expect(collectText(apiTree)).toContain("Working tree is clean");

    // Switch brief to /workspace/other while stale apiPreflight prop remains!
    const switchedTree = step1Host.render({
      step: 1,
      brief: otherBrief,
      preflight: apiPreflight,
      onStart: (b) => startCalls.push(b.repoPath),
    });
    expect(collectText(switchedTree)).not.toContain("Working tree is clean");
    expect(collectText(switchedTree)).toContain("Verify repository status before starting");
    const startBtnSwitched = elements(switchedTree)
      .filter((el) => el.type === "button")
      .find((b) => collectText(b).includes("Start 3 agents"));
    expect(startBtnSwitched?.props["disabled"]).toBe(true);
    const step1Root = elements(switchedTree).find((el) => el.props["data-fanout-step"] === "1");
    (step1Root!.props["onKeyDown"] as (ev: unknown) => void)({
      key: "Enter",
      metaKey: true,
      ctrlKey: false,
      altKey: false,
      shiftKey: false,
      preventDefault: () => {},
    });
    expect(startCalls).toEqual([]);
    step1Host.unmount();

    // 2. H8 & H9 & Medium 2: Missing SHAs, run.id change, reorder-and-restore, ready->working->ready,
    //    late older-generation responses, cross-run Push isolation, and cleanupFailures display.
    const baseRun = sampleRun("/workspace/api");
    const run1: FanoutRun = {
      ...baseRun,
      id: "run-1",
      step: 3,
      lanes: baseRun.lanes.map((l) => ({ ...l, status: "ready" })),
    };
    const check1 = cleanCheckForRun(run1, [run1.lanes[0]!, run1.lanes[1]!], {
      cleanupFailures: ["Scratch cleanup warning from check"],
    });
    const mergeCalls: Array<{ branches: readonly string[]; binding?: FanoutMergeCheckBinding }> = [];
    const recheckBindings: Array<FanoutMergeCheckBinding | undefined> = [];
    const pushCalls: number[] = [];

    const step3Host = new HookHost<FanoutFlowProps>(FanoutFlow, {
      step: 3,
      brief: run1.brief,
      run: run1,
      mergeConflictCheck: check1,
      onRecheckMerge: (_b, _t, binding) => recheckBindings.push(binding),
      onExecuteLocalMerge: (branches, _c, _t, binding) => mergeCalls.push({ branches, binding }),
      onOpenPush: () => pushCalls.push(1),
    });
    const t0 = step3Host.render();
    // Medium 2: cleanupFailures from check renders visibly!
    expect(collectText(t0)).toContain("Scratch cleanup warning from check");
    expect(
      elements(t0)
        .filter((el) => el.type === "button")
        .find((b) => collectText(b).includes("Merge 2 branches"))?.props["disabled"],
    ).toBe(false);

    // H8: Missing baseSha disables Merge immediately!
    const tMissingSha = step3Host.render({
      step: 3,
      brief: run1.brief,
      run: { ...run1, baseSha: undefined },
      mergeConflictCheck: check1,
      onExecuteLocalMerge: (branches, _c, _t, binding) => mergeCalls.push({ branches, binding }),
    });
    expect(
      elements(tMissingSha)
        .filter((el) => el.type === "button")
        .find((b) => collectText(b).includes("Merge 2 branches"))?.props["disabled"],
    ).toBe(true);

    // H8: Restore baseSha -> generation bumped past check1's observed gen (0), so old check1 is NOT revived!
    const tRestoredSha = step3Host.render({
      step: 3,
      brief: run1.brief,
      run: run1,
      mergeConflictCheck: check1,
      onRecheckMerge: (_b, _t, binding) => recheckBindings.push(binding),
      onExecuteLocalMerge: (branches, _c, _t, binding) => mergeCalls.push({ branches, binding }),
    });
    expect(
      elements(tRestoredSha)
        .filter((el) => el.type === "button")
        .find((b) => collectText(b).includes("Merge 2 branches"))?.props["disabled"],
    ).toBe(true);

    // Click Re-check to observe current selectionGeneration, then test late response vs matching response!
    const recheckBtn = elements(tRestoredSha)
      .filter((el) => el.type === "button")
      .find((b) => collectText(b) === "Re-check");
    (recheckBtn!.props["onClick"] as () => void)();
    const currentBinding = recheckBindings[recheckBindings.length - 1];
    expect(currentBinding?.runId).toBe("run-1");
    expect(currentBinding?.selectionGeneration).toBeGreaterThan(0);

    // Late response from generation 0 is discarded!
    const tLate = step3Host.render({
      step: 3,
      brief: run1.brief,
      run: run1,
      mergeConflictCheck: cleanCheckForRun(run1, [run1.lanes[0]!, run1.lanes[1]!], {
        checkedAt: "2026-12-13T10:25:00.000Z",
        selectionGeneration: 0,
      }),
    });
    expect(
      elements(tLate)
        .filter((el) => el.type === "button")
        .find((b) => collectText(b).includes("Merge 2 branches"))?.props["disabled"],
    ).toBe(true);

    // Fresh check matching current selectionGeneration enables Merge!
    const freshGenCheck = cleanCheckForRun(run1, [run1.lanes[0]!, run1.lanes[1]!], {
      checkedAt: "2026-12-13T10:26:00.000Z",
      selectionGeneration: currentBinding!.selectionGeneration,
    });
    const tFresh = step3Host.render({
      step: 3,
      brief: run1.brief,
      run: run1,
      mergeConflictCheck: freshGenCheck,
    });
    expect(
      elements(tFresh)
        .filter((el) => el.type === "button")
        .find((b) => collectText(b).includes("Merge 2 branches"))?.props["disabled"],
    ).toBe(false);

    // Reorder Tests up then back down -> restoring original order MUST NOT revive freshGenCheck!
    const moveTestsUp = elements(tFresh)
      .filter((el) => el.type === "button")
      .find((b) => b.props["aria-label"] === "Move Tests up");
    (moveTestsUp!.props["onClick"] as () => void)();
    const moveImplUp = elements(step3Host.tree)
      .filter((el) => el.type === "button")
      .find((b) => b.props["aria-label"] === "Move Implement up");
    (moveImplUp!.props["onClick"] as () => void)();
    expect(
      elements(step3Host.tree)
        .filter((el) => el.type === "button")
        .find((b) => collectText(b).includes("Merge 2 branches"))?.props["disabled"],
    ).toBe(true);

    // H9: Merge result for run-1 unlocks Push on run-1, but switching to run-2 (same branch names!) OR
    //     switching lanes back to working hides result and locks Push!
    const resultRun1: FanoutMergeResult = {
      ok: true,
      kind: "merged",
      runId: "run-1",
      repoPath: run1.brief.repoPath,
      attemptId: "attempt-1",
      baseBranch: "main",
      originalHead: SHA_BASE,
      mergedBranches: [run1.lanes[0]!.branch, run1.lanes[1]!.branch],
      removedWorktrees: [],
      removedBranches: [],
      cleanupFailures: ["Kept dirty lane-1"],
      conflictingBranch: null,
      conflictingFiles: [],
      error: null,
    };
    const tMergedRun1 = step3Host.render({
      step: 3,
      brief: run1.brief,
      run: run1,
      mergeResult: resultRun1,
      onOpenPush: () => pushCalls.push(1),
    });
    const pushBtnRun1 = elements(tMergedRun1)
      .filter((el) => el.type === "button")
      .find((b) => collectText(b).includes("Push..."));
    expect(pushBtnRun1?.props["disabled"]).toBe(false);
    expect(collectText(tMergedRun1)).toContain("Kept dirty lane-1");

    // Switching lanes back to working hides prior success & disables Push!
    const tWorking = step3Host.render({
      step: 3,
      brief: run1.brief,
      run: { ...run1, lanes: run1.lanes.map((l) => ({ ...l, status: "working" })) },
      mergeResult: resultRun1,
      onOpenPush: () => pushCalls.push(1),
    });
    expect(
      elements(tWorking)
        .filter((el) => el.type === "button")
        .find((b) => collectText(b).includes("Push..."))?.props["disabled"],
    ).toBe(true);

    // Switching to run-2 with identical branch names & repo hides run-1 result & failed check and disables Push!
    const run2SameBranches: FanoutRun = { ...run1, id: "run-2" };
    const failedCheckRun1: FanoutMergeConflictCheck = {
      ...check1,
      ok: false,
      kind: "conflict",
      summary: "Run 1 conflict should not show on run 2",
    };
    const tRun2 = step3Host.render({
      step: 3,
      brief: run2SameBranches.brief,
      run: run2SameBranches,
      mergeConflictCheck: failedCheckRun1,
      mergeResult: resultRun1,
      onOpenPush: () => pushCalls.push(1),
    });
    expect(collectText(tRun2)).not.toContain("Run 1 conflict should not show on run 2");
    expect(collectText(tRun2)).not.toContain("Merged 2 branches");
    expect(
      elements(tRun2)
        .filter((el) => el.type === "button")
        .find((b) => collectText(b).includes("Push..."))?.props["disabled"],
    ).toBe(true);
    expect(
      doesMergeCheckBelongToAttempt(failedCheckRun1, {
        runId: "run-2",
        repoPath: run2SameBranches.brief.repoPath,
        baseBranch: "main",
      }),
    ).toBe(false);
    expect(
      doesMergeResultMatchRun(resultRun1, {
        runId: "run-2",
        repoPath: run2SameBranches.brief.repoPath,
        baseBranch: "main",
        knownBranches: new Set([run1.lanes[0]!.branch, run1.lanes[1]!.branch]),
        anyLaneWorking: false,
      }),
    ).toBe(false);
    step3Host.unmount();

    // 3. H10: FanoutRunStrip separates Chat/Review/Report into dedicated `.a3` action row inside `overflow: hidden`
    //    cards with non-shrinking `.fo-ag` agent glyph wrapper.
    const stripHost = new HookHost<FanoutRunStripProps>(FanoutRunStrip, {
      run: {
        ...baseRun,
        lanes: [
          ...baseRun.lanes,
          {
            ...baseRun.lanes[0]!,
            id: "lane-4",
            index: 3,
            roleName: "Edge cases",
            branchSuffix: "edge-cases",
          },
        ],
      },
      selectedLaneId: "lane-1",
      onSelectLane: () => {},
      active: false,
    });
    const stripTree = stripHost.render();
    const actionRows = elements(stripTree).filter((el) => el.props["data-lane-actions"] !== undefined);
    expect(actionRows).toHaveLength(4);
    expect(collectText(actionRows[0])).toContain("Chat");
    expect(collectText(actionRows[0])).toContain("Review");
    expect(collectText(actionRows[2])).toContain("Report");
    const glyphWrappers = elements(stripTree).filter((el) => el.props["className"] === "fo-ag");
    expect(glyphWrappers).toHaveLength(4);
    stripHost.unmount();

    const css = await readFile(
      path.resolve(import.meta.dirname, "../src/renderer/styles/fanout.css"),
      "utf8",
    );
    expect(css).toContain("minmax(216px, 1fr)");
    expect(css).toContain("overflow-x: auto");
    expect(css).toContain("overflow: hidden;");
    expect(css).toContain(".fo-ln-c .fo-ag");
    expect(css).toContain(".fo-ln-c .a3");
    expect(css).toContain(".fo-cleanup-warn");
    expect(css).toContain("flex-wrap: wrap");
    expect(css).toContain(".fo-pchip:focus-within");
    expect(css).toContain(".fo-btn.pri:focus-visible");
    expect(css).toContain(".fo-btn.ghost:focus-visible");
    expect(css).not.toContain("rgba(255, 255, 255, 0.72)");
  });
});
