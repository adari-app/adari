// Safe local git worktree engine for Adari's opt-in Multi-Agent Fan-Out.
//
// Security and safety invariants:
// 1. Every git command runs via execFile("git", args, { cwd, env }) with
//    explicit argument arrays, stripped inherited Git env overrides, and an
//    allowlist-only subcommand and global-flag guard (no aliases, no git push).
// 2. Realpath-verifies Git's actual top-level checkout, git metadata dirs,
//    existing ancestor chains, and newly created parent directories so symlinks
//    or subdirectory inputs can never escape the allowed parent or overlap the
//    repository checkout or .git metadata.
// 3. Rejects git < 2.17, non-git folders, subdirectory repoPath inputs,
//    in-progress Git operations (merge/rebase/cherry-pick/revert/bisect),
//    detached HEAD, and dirty working trees before mutating anything.
// 4. Resolves exact refs/heads/<branch>^{commit} SHAs (never tag-shadowed short
//    refs) and pins baseSha + ordered lane tips across preview, apply, and cleanup.
// 5. Reconciles failed git worktree add operations (including failing hooks)
//    and unwinds only owned additions in reverse order without repo-wide pruning.
// 6. Prepares and validates the exact merge chain inside a verified detached
//    scratch worktree (checking local ignored-file collisions), then applies to
//    the still-clean base checkout via one guarded fast-forward without blind
//    reset --hard.
// 7. Binds post-merge cleanup to exact lossless worktree paths, branches, and
//    merged SHAs, rechecking ancestry and untracked/ignored files and using
//    non-forced removal so dirty or uncertain lanes are preserved and reported.

import { execFile } from "node:child_process";
import { randomUUID } from "node:crypto";
import { existsSync, lstatSync, realpathSync, statSync } from "node:fs";
import { mkdir, mkdtemp, readdir, readFile, rm } from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import { promisify } from "node:util";

import {
  buildFanoutSlug,
  buildLaneBranchName,
  doesMergeCheckMatchSelection,
  isStrictDescendant,
  isValidGitCommitSha,
  isValidLocalBranchName,
  parseGitVersion,
  resolveLaneWorktreePath,
  resolveWorktreeRoot,
  sanitizeLaneBranchSuffix,
  validateFanoutBrief,
  type FanoutBrief,
  type FanoutLaneRun,
  type FanoutMergeConflictCheck,
  type FanoutMergeLaneTarget,
  type FanoutMergeResult,
  type FanoutPinnedMergeBranch,
  type FanoutRepoPreflight,
  type FanoutRun,
} from "../shared/fanout";

const execFileAsync = promisify(execFile);

const GIT_MAX_BUFFER = 16 * 1024 * 1024;

export interface GitExecResult {
  readonly stdout: string;
  readonly stderr: string;
}

export type GitCommandRunner = (args: readonly string[], cwd: string) => Promise<GitExecResult>;

const STRIPPED_GIT_ENV_KEYS: ReadonlySet<string> = new Set([
  "GIT_DIR",
  "GIT_WORK_TREE",
  "GIT_INDEX_FILE",
  "GIT_COMMON_DIR",
  "GIT_OBJECT_DIRECTORY",
  "GIT_ALTERNATE_OBJECT_DIRECTORIES",
  "GIT_SUPER_PREFIX",
  "GIT_PREFIX",
  "GIT_CONFIG_PARAMETERS",
  "GIT_CONFIG_COUNT",
  "GIT_CONFIG_GLOBAL",
  "GIT_CONFIG_SYSTEM",
  "GIT_CONFIG_NOSYSTEM",
  "GIT_NAMESPACE",
  "GIT_SHALLOW_FILE",
]);

/** Returns a child-process environment stripped of inherited Git repo/worktree/config overrides. */
export function buildSafeGitEnv(baseEnv: NodeJS.ProcessEnv = process.env): NodeJS.ProcessEnv {
  const clean: NodeJS.ProcessEnv = {};
  for (const [key, value] of Object.entries(baseEnv)) {
    if (value === undefined) continue;
    if (STRIPPED_GIT_ENV_KEYS.has(key)) continue;
    if (/^GIT_CONFIG_(?:KEY|VALUE)_\d+$/.test(key)) continue;
    clean[key] = value;
  }
  clean["GIT_TERMINAL_PROMPT"] = "0";
  return clean;
}

const ALLOWED_GIT_SUBCOMMANDS: ReadonlySet<string> = new Set([
  "rev-parse",
  "show-ref",
  "symbolic-ref",
  "status",
  "worktree",
  "branch",
  "merge",
  "merge-base",
  "diff",
  "log",
  "ls-files",
  "ls-tree",
  "check-ignore",
]);

function isAllowedSafeConfigPair(pair: string): boolean {
  const eq = pair.indexOf("=");
  if (eq <= 0) return false;
  const key = pair.slice(0, eq).toLowerCase();
  const value = pair.slice(eq + 1);
  if (key === "core.hookspath") return value === "/dev/null";
  if (key === "core.quotepath") return value === "false";
  if (key === "user.name" || key === "user.email") return value.length > 0 && !/[\r\n\0]/.test(value);
  return false;
}

/**
 * Enforces an allowlist of Git subcommands and fixed safe global options.
 * Blocks git push, arbitrary -c alias/hook overrides, -C/--git-dir redirects,
 * and unknown subcommands.
 */
export function assertAllowedGitArgs(args: readonly string[]): void {
  if (args.length === 0) {
    throw new Error("Git command arguments cannot be empty.");
  }
  if (args.length === 1 && args[0] === "--version") {
    return;
  }

  let idx = 0;
  while (idx < args.length) {
    const token = args[idx] ?? "";
    if (token === "-c") {
      const pair = args[idx + 1];
      if (pair === undefined || !isAllowedSafeConfigPair(pair)) {
        throw new Error(`Disallowed git config override: ${pair ?? "(missing)"}`);
      }
      idx += 2;
      continue;
    }
    if (token.startsWith("-")) {
      throw new Error(`Disallowed git global option: ${token}`);
    }
    break;
  }

  const subcommand = (args[idx] ?? "").toLowerCase();
  if (subcommand === "push") {
    throw new Error("Worktree fan-out never runs git push. Pushing stays manual.");
  }
  if (!ALLOWED_GIT_SUBCOMMANDS.has(subcommand)) {
    throw new Error(`Disallowed git subcommand in fan-out service: ${subcommand || "(none)"}`);
  }
  if (subcommand === "worktree") {
    const action = (args[idx + 1] ?? "").toLowerCase();
    if (action !== "list" && action !== "add" && action !== "remove") {
      throw new Error(`Disallowed git worktree action: ${action || "(none)"}`);
    }
  }
}

/** Default git runner using execFile with isolated env and strict allowlist enforcement. */
export async function execGit(args: readonly string[], cwd: string): Promise<GitExecResult> {
  assertAllowedGitArgs(args);
  const { stdout, stderr } = await execFileAsync("git", [...args], {
    cwd,
    env: buildSafeGitEnv(),
    encoding: "utf8",
    maxBuffer: GIT_MAX_BUFFER,
  });
  return { stdout: String(stdout), stderr: String(stderr) };
}

function wrapRunner(runGit: GitCommandRunner): GitCommandRunner {
  return async (args, cwd) => {
    assertAllowedGitArgs(args);
    return runGit(args, cwd);
  };
}

function getGitExitCode(error: unknown): number | null {
  if (typeof error !== "object" || error === null) return null;
  const record = error as { readonly code?: unknown; readonly status?: unknown };
  if (typeof record.code === "number" && Number.isInteger(record.code)) return record.code;
  if (typeof record.status === "number" && Number.isInteger(record.status)) return record.status;
  return null;
}

function errorMessageOf(error: unknown): string {
  if (error instanceof Error) {
    const withStderr = error as Error & { stderr?: unknown };
    if (typeof withStderr.stderr === "string" && withStderr.stderr.trim().length > 0) {
      return withStderr.stderr.trim();
    }
    return error.message;
  }
  return String(error);
}

function stripTrailingNewline(value: string): string {
  return value.replace(/\r?\n$/, "");
}

function pathExistsEvenIfBrokenSymlink(targetPath: string): boolean {
  try {
    lstatSync(targetPath);
    return true;
  } catch {
    return false;
  }
}

function nativeRealpath(targetPath: string): string {
  const fn = typeof realpathSync.native === "function" ? realpathSync.native : realpathSync;
  return fn(targetPath);
}

function canonicalizeExistingPath(targetPath: string): string {
  const resolved = path.resolve(targetPath);
  try {
    return nativeRealpath(resolved);
  } catch {
    return resolved;
  }
}

function toggleAsciiCase(value: string): string | null {
  let changed = false;
  let out = "";
  for (let i = 0; i < value.length; i += 1) {
    const ch = value[i]!;
    const lower = ch.toLowerCase();
    const upper = ch.toUpperCase();
    if (lower !== upper) {
      out += ch === lower ? upper : lower;
      changed = true;
    } else {
      out += ch;
    }
  }
  return changed ? out : null;
}

/**
 * Probes the volume hosting `existingPath` by comparing `(dev, ino)` of an
 * existing alphabetic ancestor against its ASCII case-toggled sibling.
 */
function isVolumeCaseInsensitive(existingPath: string): boolean {
  let cursor = canonicalizeExistingPath(existingPath);
  while (true) {
    if (existsSync(cursor)) {
      const base = path.basename(cursor);
      const parent = path.dirname(cursor);
      const toggled = toggleAsciiCase(base);
      if (toggled !== null && parent !== cursor) {
        try {
          const stOrig = statSync(cursor);
          const stAlt = statSync(path.join(parent, toggled));
          return stOrig.dev === stAlt.dev && stOrig.ino === stAlt.ino;
        } catch {
          return false;
        }
      }
    }
    const parent = path.dirname(cursor);
    if (parent === cursor) break;
    cursor = parent;
  }
  return process.platform === "darwin" || process.platform === "win32";
}

function normalizePathForCompare(targetPath: string, caseInsensitive: boolean): string {
  const resolved = path.resolve(targetPath);
  return caseInsensitive ? resolved.toLowerCase() : resolved;
}

function pathsEqual(a: string, b: string, caseInsensitive: boolean): boolean {
  if (normalizePathForCompare(a, caseInsensitive) === normalizePathForCompare(b, caseInsensitive)) {
    return true;
  }
  try {
    const stA = statSync(a);
    const stB = statSync(b);
    return stA.dev === stB.dev && stA.ino === stB.ino;
  } catch {
    return false;
  }
}

function isStrictDescendantPath(parentPath: string, candidatePath: string, caseInsensitive: boolean): boolean {
  return isStrictDescendant(
    normalizePathForCompare(parentPath, caseInsensitive),
    normalizePathForCompare(candidatePath, caseInsensitive),
  );
}

function hasGitMetadataSegment(targetPath: string): boolean {
  return targetPath.split(/[\\/]/).some((segment) => segment.toLowerCase() === ".git");
}

function readStatIdentity(targetPath: string): { readonly dev: number; readonly ino: number } | null {
  try {
    const st = statSync(targetPath);
    return { dev: st.dev, ino: st.ino };
  } catch {
    return null;
  }
}

function resolveRealPathPreservingMissingLeaf(targetPath: string): string {
  const absolute = path.resolve(targetPath);
  const missingSegments: string[] = [];
  let cursor = absolute;

  while (true) {
    if (existsSync(cursor)) {
      const realBase = nativeRealpath(cursor);
      return missingSegments.length === 0 ? realBase : path.resolve(realBase, ...missingSegments.reverse());
    }
    // Check if cursor is a dangling symlink itself.
    if (pathExistsEvenIfBrokenSymlink(cursor)) {
      throw new Error(`Path "${cursor}" is a broken symlink.`);
    }
    const parent = path.dirname(cursor);
    if (parent === cursor) {
      return absolute;
    }
    missingSegments.push(path.basename(cursor));
    cursor = parent;
  }
}

interface RegisteredWorktree {
  readonly path: string;
  readonly headSha: string | null;
  readonly branchRef: string | null;
  readonly detached: boolean;
  readonly ambiguous: boolean;
}

function parseWorktreeListPorcelainNul(stdout: string): RegisteredWorktree[] {
  const entries: RegisteredWorktree[] = [];
  let currentPath: string | null = null;
  let currentHead: string | null = null;
  let currentBranchRef: string | null = null;
  let detached = false;

  const flush = () => {
    if (currentPath !== null) {
      entries.push({
        path: currentPath,
        headSha: currentHead,
        branchRef: currentBranchRef,
        detached,
        ambiguous: false,
      });
    }
    currentPath = null;
    currentHead = null;
    currentBranchRef = null;
    detached = false;
  };

  for (const token of stdout.split("\0")) {
    if (token.length === 0) {
      flush();
      continue;
    }
    if (token.startsWith("worktree ")) {
      flush();
      currentPath = token.slice("worktree ".length);
    } else if (token.startsWith("HEAD ")) {
      currentHead = token.slice("HEAD ".length);
    } else if (token.startsWith("branch ")) {
      currentBranchRef = token.slice("branch ".length);
    } else if (token === "detached") {
      detached = true;
    }
  }
  flush();
  return entries;
}

function parseWorktreeListPorcelainLinesLossless(stdout: string): RegisteredWorktree[] {
  const entries: RegisteredWorktree[] = [];
  let currentPath: string | null = null;
  let currentHead: string | null = null;
  let currentBranchRef: string | null = null;
  let detached = false;
  let ambiguous = false;

  const flush = () => {
    if (currentPath !== null) {
      entries.push({
        path: currentPath,
        headSha: currentHead,
        branchRef: currentBranchRef,
        detached,
        ambiguous,
      });
    }
    currentPath = null;
    currentHead = null;
    currentBranchRef = null;
    detached = false;
    ambiguous = false;
  };

  for (const rawLine of stdout.split("\n")) {
    const line = rawLine.endsWith("\r") ? rawLine.slice(0, -1) : rawLine;
    if (line.length === 0) {
      flush();
      continue;
    }
    if (line.startsWith("worktree ")) {
      flush();
      const rawPath = line.slice("worktree ".length);
      currentPath = rawPath;
      if (rawPath.startsWith('"') && rawPath.endsWith('"')) {
        ambiguous = true;
      }
    } else if (line.startsWith("HEAD ")) {
      currentHead = line.slice("HEAD ".length);
    } else if (line.startsWith("branch ")) {
      currentBranchRef = line.slice("branch ".length);
    } else if (line === "detached") {
      detached = true;
    }
  }
  flush();
  return entries;
}

async function listRegisteredWorktrees(repoPath: string, git: GitCommandRunner): Promise<RegisteredWorktree[]> {
  try {
    const nulRes = await git(["-c", "core.quotePath=false", "worktree", "list", "--porcelain", "-z"], repoPath);
    return parseWorktreeListPorcelainNul(nulRes.stdout);
  } catch {
    const lineRes = await git(["-c", "core.quotePath=false", "worktree", "list", "--porcelain"], repoPath);
    return parseWorktreeListPorcelainLinesLossless(lineRes.stdout);
  }
}

interface StatusPorcelainEntry {
  readonly xy: string;
  readonly path: string;
}

/** Losslessly parses `git status --porcelain=v1 -z` (with optional --untracked-files=all / --ignored=matching). */
function parseStatusPorcelainNul(stdout: string): StatusPorcelainEntry[] {
  const entries: StatusPorcelainEntry[] = [];
  const tokens = stdout.split("\0");
  let i = 0;
  while (i < tokens.length) {
    const token = tokens[i] ?? "";
    if (token.length === 0) {
      i += 1;
      continue;
    }
    if (token.length < 3) {
      i += 1;
      continue;
    }
    const xy = token.slice(0, 2);
    const filePath = token.slice(3);
    entries.push({ xy, path: filePath });
    // Renames/copies in porcelain v1 -z emit an extra NUL-terminated original path token.
    if (xy[0] === "R" || xy[0] === "C" || xy[1] === "R" || xy[1] === "C") {
      i += 2;
    } else {
      i += 1;
    }
  }
  return entries;
}

interface DiffStatSummary {
  readonly addedLines: number;
  readonly deletedLines: number;
  readonly files: ReadonlySet<string>;
  readonly hasBinaryChanges: boolean;
}

/** Losslessly parses `git diff --numstat -z` output, preserving filenames with whitespace, tabs, or newlines. */
function parseNumstatNul(stdout: string): DiffStatSummary {
  let addedLines = 0;
  let deletedLines = 0;
  let hasBinaryChanges = false;
  const files = new Set<string>();

  const tokens = stdout.split("\0");
  let i = 0;
  while (i < tokens.length) {
    const token = tokens[i] ?? "";
    if (token.length === 0) {
      i += 1;
      continue;
    }
    const firstTab = token.indexOf("\t");
    const secondTab = firstTab >= 0 ? token.indexOf("\t", firstTab + 1) : -1;
    if (firstTab < 0 || secondTab < 0) {
      i += 1;
      continue;
    }
    const addRaw = token.slice(0, firstTab);
    const delRaw = token.slice(firstTab + 1, secondTab);
    const pathPart = token.slice(secondTab + 1);

    let filePath = pathPart;
    if (pathPart.length === 0) {
      // Rename/copy under -z emits empty pathPart followed by oldPath\0newPath\0.
      const newPath = tokens[i + 2] ?? "";
      filePath = newPath || (tokens[i + 1] ?? "");
      i += 3;
    } else {
      i += 1;
    }

    if (filePath.length > 0) files.add(filePath);
    if (addRaw === "-" || delRaw === "-") {
      hasBinaryChanges = true;
      continue;
    }
    const added = Number.parseInt(addRaw, 10);
    const deleted = Number.parseInt(delRaw, 10);
    if (Number.isFinite(added) && added > 0) addedLines += added;
    if (Number.isFinite(deleted) && deleted > 0) deletedLines += deleted;
  }

  return { addedLines, deletedLines, files, hasBinaryChanges };
}

function parseNulPathList(stdout: string): string[] {
  return stdout.split("\0").filter((entry) => entry.length > 0);
}

const IN_PROGRESS_MARKERS: readonly { readonly file: string; readonly label: string }[] = [
  { file: "MERGE_HEAD", label: "merge" },
  { file: "REBASE_HEAD", label: "rebase" },
  { file: "rebase-merge", label: "rebase" },
  { file: "rebase-apply", label: "rebase" },
  { file: "CHERRY_PICK_HEAD", label: "cherry-pick" },
  { file: "REVERT_HEAD", label: "revert" },
  { file: "BISECT_LOG", label: "bisect" },
];

function detectInProgressGitOperation(gitDir: string): string | null {
  for (const marker of IN_PROGRESS_MARKERS) {
    if (existsSync(path.join(gitDir, marker.file))) {
      return marker.label;
    }
  }
  return null;
}

async function resolveGitDirs(
  cwd: string,
  git: GitCommandRunner,
): Promise<{ readonly gitDir: string; readonly gitCommonDir: string }> {
  const dirRes = await git(["rev-parse", "--git-dir"], cwd);
  const rawGitDir = stripTrailingNewline(dirRes.stdout);
  const gitDir = canonicalizeExistingPath(path.resolve(cwd, rawGitDir));

  let gitCommonDir = gitDir;
  try {
    const commonRes = await git(["rev-parse", "--git-common-dir"], cwd);
    const rawCommon = stripTrailingNewline(commonRes.stdout);
    if (rawCommon.length > 0) {
      gitCommonDir = canonicalizeExistingPath(path.resolve(cwd, rawCommon));
    }
  } catch {
    gitCommonDir = gitDir;
  }
  return { gitDir, gitCommonDir };
}

type HeadBranchResolution =
  | { readonly kind: "branch"; readonly branch: string; readonly fullRef: string }
  | { readonly kind: "detached" };

/**
 * Reads HEAD via `git symbolic-ref --quiet HEAD` without `--short` (H5, H7).
 * Accepts detached HEAD ONLY when exit code === 1; propagates all other errors
 * (such as exit 128) fail-closed.
 */
async function readFullHeadBranch(cwd: string, git: GitCommandRunner): Promise<HeadBranchResolution> {
  try {
    const res = await git(["symbolic-ref", "--quiet", "HEAD"], cwd);
    const fullRef = stripTrailingNewline(res.stdout);
    const prefix = "refs/heads/";
    if (!fullRef.startsWith(prefix)) {
      throw new Error(`HEAD symbolic ref "${fullRef}" is not a local branch under refs/heads/.`);
    }
    const branch = fullRef.slice(prefix.length);
    if (!isValidLocalBranchName(branch)) {
      throw new Error(`HEAD symbolic ref "${fullRef}" is not a valid local branch name.`);
    }
    return { kind: "branch", branch, fullRef };
  } catch (error) {
    if (getGitExitCode(error) === 1) {
      return { kind: "detached" };
    }
    throw error;
  }
}

/**
 * Checks whether an exact ref exists via `git show-ref --verify --quiet`.
 * Returns `false` ONLY on exit code 1; propagates all other errors fail-closed (H1).
 */
async function refExistsExact(repoPath: string, fullRef: string, git: GitCommandRunner): Promise<boolean> {
  try {
    await git(["show-ref", "--verify", "--quiet", fullRef], repoPath);
    return true;
  } catch (error) {
    if (getGitExitCode(error) === 1) {
      return false;
    }
    throw new Error(`Could not verify ref "${fullRef}": ${errorMessageOf(error)}`);
  }
}

/**
 * Detects tracked index entries carrying `--assume-unchanged` (lowercase tag)
 * or `--skip-worktree` (`S`) or non-cached flags that can hide local edits from
 * `git status` and non-forced `git worktree remove` (H2).
 */
async function findHiddenIndexFlagFiles(worktreePath: string, git: GitCommandRunner): Promise<string[]> {
  const res = await git(["-c", "core.quotePath=false", "ls-files", "-v", "-z"], worktreePath);
  const flagged: string[] = [];
  for (const token of res.stdout.split("\0")) {
    if (token.length === 0) continue;
    const tag = token[0];
    // Uppercase 'H' is a normal cached tracked entry. Lowercase ('h', etc.) denotes
    // --assume-unchanged; 'S' denotes --skip-worktree; other non-'H' tags denote non-normal state.
    if (tag !== "H") {
      const filePath = token.length >= 2 && token[1] === " " ? token.slice(2) : token;
      flagged.push(filePath);
    }
  }
  return flagged;
}

async function resolveExactLocalBranchSha(
  repoPath: string,
  branchName: string,
  git: GitCommandRunner,
): Promise<string> {
  if (!isValidLocalBranchName(branchName)) {
    throw new Error(`Invalid local branch name: "${branchName}"`);
  }
  const ref = `refs/heads/${branchName}^{commit}`;
  let out: string;
  try {
    const res = await git(["rev-parse", "--verify", "--quiet", ref], repoPath);
    out = stripTrailingNewline(res.stdout);
  } catch {
    throw new Error(`Local branch "refs/heads/${branchName}" does not exist.`);
  }
  if (!isValidGitCommitSha(out)) {
    throw new Error(`Could not resolve commit SHA for "refs/heads/${branchName}".`);
  }
  return out;
}

function verifyRealWorktreeBoundary(
  repoTopLevelReal: string,
  gitMetaDirsReal: readonly string[],
  targetPath: string,
): string {
  const caseInsensitive = isVolumeCaseInsensitive(repoTopLevelReal);
  const allowedParentReal = canonicalizeExistingPath(path.dirname(repoTopLevelReal));
  const resolvedTargetReal = resolveRealPathPreservingMissingLeaf(targetPath);

  if (!isStrictDescendantPath(allowedParentReal, resolvedTargetReal, caseInsensitive)) {
    throw new Error(
      `Worktree path "${targetPath}" resolves outside the repository parent directory "${allowedParentReal}".`,
    );
  }
  if (
    pathsEqual(resolvedTargetReal, repoTopLevelReal, caseInsensitive) ||
    isStrictDescendantPath(repoTopLevelReal, resolvedTargetReal, caseInsensitive) ||
    isStrictDescendantPath(resolvedTargetReal, repoTopLevelReal, caseInsensitive)
  ) {
    throw new Error(`Worktree path "${targetPath}" overlaps the repository checkout "${repoTopLevelReal}".`);
  }
  if (hasGitMetadataSegment(resolvedTargetReal)) {
    throw new Error(`Worktree path "${targetPath}" cannot enter a .git metadata directory.`);
  }
  for (const metaDir of gitMetaDirsReal) {
    if (
      pathsEqual(resolvedTargetReal, metaDir, caseInsensitive) ||
      isStrictDescendantPath(metaDir, resolvedTargetReal, caseInsensitive) ||
      isStrictDescendantPath(resolvedTargetReal, metaDir, caseInsensitive)
    ) {
      throw new Error(`Worktree path "${targetPath}" overlaps Git metadata directory "${metaDir}".`);
    }
  }

  // Also compare physical (dev, ino) identity of every existing ancestor against repo & git metadata dirs (H3).
  const forbiddenStats: Array<{ readonly label: string; readonly id: { readonly dev: number; readonly ino: number } }> = [];
  const repoStat = readStatIdentity(repoTopLevelReal);
  if (repoStat !== null) forbiddenStats.push({ label: repoTopLevelReal, id: repoStat });
  for (const metaDir of gitMetaDirsReal) {
    const metaStat = readStatIdentity(metaDir);
    if (metaStat !== null) forbiddenStats.push({ label: metaDir, id: metaStat });
  }
  if (forbiddenStats.length > 0) {
    let cursor = resolvedTargetReal;
    while (true) {
      const curStat = readStatIdentity(cursor);
      if (curStat !== null) {
        for (const forbidden of forbiddenStats) {
          if (curStat.dev === forbidden.id.dev && curStat.ino === forbidden.id.ino) {
            throw new Error(
              `Worktree path "${targetPath}" physically overlaps protected directory "${forbidden.label}".`,
            );
          }
        }
      }
      if (pathsEqual(cursor, allowedParentReal, caseInsensitive)) break;
      const parent = path.dirname(cursor);
      if (parent === cursor) break;
      cursor = parent;
    }
  }

  return resolvedTargetReal;
}

/**
 * Removes ONLY the single `.git/worktrees/<entry>` metadata folder pointing to
 * `expectedWorktreePaths` without running repository-wide `git worktree prune`.
 * Resolves relative `gitdir` targets strictly against `<entry>` (Medium 2).
 */
async function removeSingleWorktreeMetadataEntry(
  gitCommonDir: string,
  expectedWorktreePaths: ReadonlySet<string>,
  caseInsensitive: boolean,
): Promise<boolean> {
  const worktreesMetaDir = path.join(gitCommonDir, "worktrees");
  if (!existsSync(worktreesMetaDir)) return false;

  const normalizedExpected = new Set<string>();
  for (const candidate of expectedWorktreePaths) {
    normalizedExpected.add(normalizePathForCompare(candidate, caseInsensitive));
  }

  let removedAny = false;
  let entries: string[] = [];
  try {
    entries = await readdir(worktreesMetaDir);
  } catch {
    return false;
  }

  for (const name of entries) {
    const entryDir = path.join(worktreesMetaDir, name);
    const gitdirFile = path.join(entryDir, "gitdir");
    let rawTarget: string;
    try {
      rawTarget = stripTrailingNewline(await readFile(gitdirFile, "utf8"));
    } catch {
      continue;
    }
    if (rawTarget.length === 0) continue;
    // Resolve relative gitdir paths strictly against the metadata entry directory (Medium 2).
    const resolvedGitFile = path.resolve(entryDir, rawTarget);
    const recordedWorktreeDir = path.dirname(resolvedGitFile);
    const recordedCanonical = canonicalizeExistingPath(recordedWorktreeDir);
    if (
      normalizedExpected.has(normalizePathForCompare(recordedWorktreeDir, caseInsensitive)) ||
      normalizedExpected.has(normalizePathForCompare(recordedCanonical, caseInsensitive))
    ) {
      await rm(entryDir, { recursive: true, force: true });
      removedAny = true;
    }
  }
  return removedAny;
}

/**
 * Safely removes a verified private scratch worktree (never user/lane worktrees).
 * Never runs repository-wide `git worktree prune`. Removes the private scratch
 * directory BEFORE cleaning ONLY its single metadata entry if `worktree remove` fails.
 */
async function removeScratchWorktreeWithoutPrune(
  repoTopLevelReal: string,
  gitCommonDir: string,
  scratchWorktreePath: string,
  git: GitCommandRunner,
): Promise<string | null> {
  const caseInsensitive = isVolumeCaseInsensitive(repoTopLevelReal);
  const pathVariants = new Set<string>([
    scratchWorktreePath,
    path.resolve(scratchWorktreePath),
    canonicalizeExistingPath(scratchWorktreePath),
  ]);
  const normalizedVariants = new Set<string>(
    Array.from(pathVariants, (p) => normalizePathForCompare(p, caseInsensitive)),
  );

  let removeSucceeded = false;
  try {
    await git(
      ["-c", "core.hooksPath=/dev/null", "worktree", "remove", "--force", "--", scratchWorktreePath],
      repoTopLevelReal,
    );
    removeSucceeded = true;
  } catch {
    removeSucceeded = false;
  }

  if (!removeSucceeded) {
    try {
      await rm(scratchWorktreePath, { recursive: true, force: true });
    } catch (rmErr) {
      return `Could not delete scratch directory "${scratchWorktreePath}": ${errorMessageOf(rmErr)}`;
    }
    try {
      await removeSingleWorktreeMetadataEntry(gitCommonDir, pathVariants, caseInsensitive);
    } catch (metaErr) {
      return `Could not clean scratch worktree metadata for "${scratchWorktreePath}": ${errorMessageOf(metaErr)}`;
    }
  }

  if (pathExistsEvenIfBrokenSymlink(scratchWorktreePath)) {
    return `Scratch worktree directory "${scratchWorktreePath}" still exists after cleanup.`;
  }
  try {
    const remaining = await listRegisteredWorktrees(repoTopLevelReal, git);
    const stillRegistered = remaining.some(
      (entry) =>
        normalizedVariants.has(normalizePathForCompare(entry.path, caseInsensitive)) ||
        normalizedVariants.has(normalizePathForCompare(canonicalizeExistingPath(entry.path), caseInsensitive)),
    );
    if (stillRegistered) {
      return `Scratch worktree registration for "${scratchWorktreePath}" still exists after cleanup.`;
    }
  } catch (listErr) {
    return `Could not verify scratch worktree cleanup for "${scratchWorktreePath}": ${errorMessageOf(listErr)}`;
  }

  return null;
}

/**
 * Non-forced removal ONLY for verified lane worktrees (H1, H2).
 * Never uses `--force`, recursive `rm`, or metadata deletion.
 */
async function removeLaneWorktreeNonForced(
  repoTopLevelReal: string,
  worktreePath: string,
  git: GitCommandRunner,
): Promise<string | null> {
  const caseInsensitive = isVolumeCaseInsensitive(repoTopLevelReal);
  const normalizedVariants = new Set<string>([
    normalizePathForCompare(worktreePath, caseInsensitive),
    normalizePathForCompare(canonicalizeExistingPath(worktreePath), caseInsensitive),
  ]);

  try {
    await git(["-c", "core.hooksPath=/dev/null", "worktree", "remove", "--", worktreePath], repoTopLevelReal);
  } catch (err) {
    return `Kept worktree "${worktreePath}": ${errorMessageOf(err)}`;
  }

  if (pathExistsEvenIfBrokenSymlink(worktreePath)) {
    return `Worktree directory "${worktreePath}" still exists after non-forced removal.`;
  }
  try {
    const remaining = await listRegisteredWorktrees(repoTopLevelReal, git);
    const stillRegistered = remaining.some(
      (entry) =>
        normalizedVariants.has(normalizePathForCompare(entry.path, caseInsensitive)) ||
        normalizedVariants.has(normalizePathForCompare(canonicalizeExistingPath(entry.path), caseInsensitive)),
    );
    if (stillRegistered) {
      return `Worktree registration for "${worktreePath}" still exists after removal.`;
    }
  } catch (listErr) {
    return `Could not verify worktree removal for "${worktreePath}": ${errorMessageOf(listErr)}`;
  }

  return null;
}

/**
 * Rigorously verifies a lane worktree before ANY non-forced removal (H1 & H2):
 * checks exact physical top-level, distinct lane git-dir with zero in-progress
 * operation markers (MERGE_HEAD/rebase/etc.), exact full refs/heads/<branch>,
 * exact HEAD commit SHA, zero hidden index flags (--assume-unchanged /
 * --skip-worktree), and zero modified/untracked/ignored files.
 */
async function verifyLaneWorktreeSafeToRemove(params: {
  readonly repoTopLevelReal: string;
  readonly mainGitDirReal: string;
  readonly worktreePath: string;
  readonly expectedBranch: string;
  readonly expectedHeadSha: string;
  readonly requiredAncestorOf?: string;
  readonly git: GitCommandRunner;
}): Promise<string | null> {
  const {
    repoTopLevelReal,
    mainGitDirReal,
    worktreePath,
    expectedBranch,
    expectedHeadSha,
    requiredAncestorOf,
    git,
  } = params;
  const caseInsensitive = isVolumeCaseInsensitive(repoTopLevelReal);
  const entryRealPath = canonicalizeExistingPath(worktreePath);

  if (pathsEqual(entryRealPath, repoTopLevelReal, caseInsensitive)) {
    return `Refused to remove main repository checkout for "${expectedBranch}".`;
  }

  try {
    const wtTop = canonicalizeExistingPath(
      stripTrailingNewline((await git(["rev-parse", "--show-toplevel"], worktreePath)).stdout),
    );
    if (!pathsEqual(wtTop, entryRealPath, caseInsensitive)) {
      return `Kept worktree "${worktreePath}": top-level path changed.`;
    }
  } catch (topErr) {
    return `Kept worktree "${worktreePath}": could not verify identity (${errorMessageOf(topErr)}).`;
  }

  try {
    const { gitDir: laneGitDir } = await resolveGitDirs(worktreePath, git);
    if (pathsEqual(laneGitDir, mainGitDirReal, caseInsensitive)) {
      return `Kept worktree "${worktreePath}": git-dir resolved to main repository checkout.`;
    }
    const laneOp = detectInProgressGitOperation(laneGitDir);
    if (laneOp !== null) {
      return `Kept worktree "${worktreePath}": has an in-progress ${laneOp} operation.`;
    }
  } catch (dirErr) {
    return `Kept worktree "${worktreePath}": could not inspect git metadata (${errorMessageOf(dirErr)}).`;
  }

  try {
    const headState = await readFullHeadBranch(worktreePath, git);
    const expectedFullRef = `refs/heads/${expectedBranch}`;
    if (headState.kind !== "branch" || headState.fullRef !== expectedFullRef) {
      return `Kept worktree "${worktreePath}": live HEAD "${headState.kind === "branch" ? headState.fullRef : "detached"}" does not match "${expectedFullRef}".`;
    }
  } catch (refErr) {
    return `Kept worktree "${worktreePath}": could not verify checked-out branch (${errorMessageOf(refErr)}).`;
  }

  try {
    const wtHead = stripTrailingNewline((await git(["rev-parse", "--verify", "HEAD"], worktreePath)).stdout);
    if (wtHead !== expectedHeadSha) {
      return `Kept worktree "${worktreePath}": HEAD moved (expected ${expectedHeadSha.slice(0, 8)}, found ${wtHead.slice(0, 8)}).`;
    }
  } catch (headErr) {
    return `Kept worktree "${worktreePath}": could not verify HEAD (${errorMessageOf(headErr)}).`;
  }

  if (requiredAncestorOf !== undefined) {
    try {
      await git(["merge-base", "--is-ancestor", expectedHeadSha, requiredAncestorOf], repoTopLevelReal);
    } catch {
      return `Kept worktree "${worktreePath}": commit ${expectedHeadSha.slice(0, 8)} is not an ancestor of merged base.`;
    }
  }

  try {
    const hiddenFlagged = await findHiddenIndexFlagFiles(worktreePath, git);
    if (hiddenFlagged.length > 0) {
      return `Kept worktree "${worktreePath}": index has assume-unchanged or skip-worktree flags (${hiddenFlagged.slice(0, 3).join(", ")}).`;
    }
  } catch (lsErr) {
    return `Kept worktree "${worktreePath}": could not inspect index flags (${errorMessageOf(lsErr)}).`;
  }

  try {
    const wtStatus = parseStatusPorcelainNul(
      (
        await git(
          [
            "-c",
            "core.quotePath=false",
            "status",
            "--porcelain=v1",
            "-z",
            "--untracked-files=all",
            "--ignored=matching",
          ],
          worktreePath,
        )
      ).stdout,
    );
    if (wtStatus.length > 0) {
      return `Kept worktree "${worktreePath}": contains uncommitted, untracked, or ignored files.`;
    }
  } catch (statusErr) {
    return `Kept worktree "${worktreePath}": could not verify clean state (${errorMessageOf(statusErr)}).`;
  }

  return null;
}

export interface PreflightFanoutRepoOptions {
  readonly hostId?: string;
}

/**
 * Verifies git >= 2.17, repository root checkout (rejecting subdirectories),
 * readable Git metadata with no in-progress Git operation, non-detached local
 * HEAD branch via full `symbolic-ref --quiet HEAD` (no `--short`) with pinned
 * SHA, and clean working tree before allowing a worktree fan-out.
 */
export async function preflightFanoutRepo(
  repoPath: string,
  runGit: GitCommandRunner = execGit,
  options: PreflightFanoutRepoOptions = {},
): Promise<FanoutRepoPreflight> {
  const git = wrapRunner(runGit);
  const scopeFields = {
    requestedRepoPath: repoPath,
    ...(options.hostId === undefined ? {} : { hostId: options.hostId }),
  };

  let versionOut: string;
  try {
    const res = await git(["--version"], repoPath);
    versionOut = res.stdout;
  } catch (error) {
    return {
      ok: false,
      gitVersion: null,
      gitSupported: false,
      isGitRepo: false,
      ...scopeFields,
      repoTopLevel: null,
      baseBranch: null,
      baseSha: null,
      isClean: false,
      dirtyFiles: [],
      inProgressOperation: null,
      error: `Could not run git in ${repoPath}: ${errorMessageOf(error)}`,
    };
  }

  const gitVersion = parseGitVersion(versionOut);
  if (gitVersion === null || !gitVersion.supported) {
    return {
      ok: false,
      gitVersion,
      gitSupported: false,
      isGitRepo: false,
      ...scopeFields,
      repoTopLevel: null,
      baseBranch: null,
      baseSha: null,
      isClean: false,
      dirtyFiles: [],
      inProgressOperation: null,
      error:
        gitVersion === null
          ? "Could not read git version. Git 2.17 or newer is required for worktree fan-out."
          : `Git ${gitVersion.raw} is too old. Upgrade to Git 2.17 or newer to use worktree fan-out.`,
    };
  }

  let repoTopLevelReal: string;
  try {
    const inside = await git(["rev-parse", "--is-inside-work-tree"], repoPath);
    if (stripTrailingNewline(inside.stdout) !== "true") {
      return {
        ok: false,
        gitVersion,
        gitSupported: true,
        isGitRepo: false,
        ...scopeFields,
        repoTopLevel: null,
        baseBranch: null,
        baseSha: null,
        isClean: false,
        dirtyFiles: [],
        inProgressOperation: null,
        error: "Selected folder is not a git working tree.",
      };
    }
    const topRes = await git(["rev-parse", "--show-toplevel"], repoPath);
    const rawTop = stripTrailingNewline(topRes.stdout);
    repoTopLevelReal = canonicalizeExistingPath(rawTop);
  } catch {
    return {
      ok: false,
      gitVersion,
      gitSupported: true,
      isGitRepo: false,
      ...scopeFields,
      repoTopLevel: null,
      baseBranch: null,
      baseSha: null,
      isClean: false,
      dirtyFiles: [],
      inProgressOperation: null,
      error: "Selected folder is not a git repository.",
    };
  }

  // Reject subdirectory inputs so worktree folder resolution always anchors at the true checkout root.
  const caseInsensitive = isVolumeCaseInsensitive(repoTopLevelReal);
  const repoPathReal = canonicalizeExistingPath(repoPath);
  if (!pathsEqual(repoPathReal, repoTopLevelReal, caseInsensitive)) {
    return {
      ok: false,
      gitVersion,
      gitSupported: true,
      isGitRepo: true,
      ...scopeFields,
      repoTopLevel: repoTopLevelReal,
      baseBranch: null,
      baseSha: null,
      isClean: false,
      dirtyFiles: [],
      inProgressOperation: null,
      error: `Select the repository root folder ("${repoTopLevelReal}") instead of a subdirectory.`,
    };
  }

  // Fail closed if the Git directory or in-progress operation markers cannot be inspected (H7).
  let inProgressOperation: string | null = null;
  try {
    const { gitDir } = await resolveGitDirs(repoTopLevelReal, git);
    if (existsSync(repoTopLevelReal) && !existsSync(gitDir)) {
      throw new Error(`Resolved Git directory "${gitDir}" does not exist.`);
    }
    inProgressOperation = detectInProgressGitOperation(gitDir);
  } catch (dirErr) {
    return {
      ok: false,
      gitVersion,
      gitSupported: true,
      isGitRepo: true,
      ...scopeFields,
      repoTopLevel: repoTopLevelReal,
      baseBranch: null,
      baseSha: null,
      isClean: false,
      dirtyFiles: [],
      inProgressOperation: null,
      error: `Could not inspect Git directory or operation state: ${errorMessageOf(dirErr)}`,
    };
  }

  // Read exact full refs/heads/<branch> via `symbolic-ref --quiet HEAD` (no `--short`, H5 & H7).
  let baseBranch: string | null = null;
  let baseSha: string | null = null;
  let headReadError: string | null = null;
  try {
    const headState = await readFullHeadBranch(repoTopLevelReal, git);
    if (headState.kind === "branch") {
      baseBranch = headState.branch;
      baseSha = await resolveExactLocalBranchSha(repoTopLevelReal, headState.branch, git);
    }
  } catch (headErr) {
    headReadError = `Could not inspect HEAD branch: ${errorMessageOf(headErr)}`;
  }

  let dirtyFiles: string[] = [];
  try {
    const statusRes = await git(
      ["-c", "core.quotePath=false", "status", "--porcelain=v1", "-z", "--untracked-files=all"],
      repoTopLevelReal,
    );
    dirtyFiles = parseStatusPorcelainNul(statusRes.stdout).map((entry) => entry.path);
  } catch (error) {
    return {
      ok: false,
      gitVersion,
      gitSupported: true,
      isGitRepo: true,
      ...scopeFields,
      repoTopLevel: repoTopLevelReal,
      baseBranch,
      baseSha,
      isClean: false,
      dirtyFiles: [],
      inProgressOperation,
      error: `Could not inspect git status: ${errorMessageOf(error)}`,
    };
  }

  const isClean = dirtyFiles.length === 0;

  if (inProgressOperation !== null) {
    return {
      ok: false,
      gitVersion,
      gitSupported: true,
      isGitRepo: true,
      ...scopeFields,
      repoTopLevel: repoTopLevelReal,
      baseBranch,
      baseSha,
      isClean,
      dirtyFiles,
      inProgressOperation,
      error: `Repository has an in-progress ${inProgressOperation}. Finish or abort it before starting a fan-out.`,
    };
  }

  if (headReadError !== null) {
    return {
      ok: false,
      gitVersion,
      gitSupported: true,
      isGitRepo: true,
      ...scopeFields,
      repoTopLevel: repoTopLevelReal,
      baseBranch: null,
      baseSha: null,
      isClean,
      dirtyFiles,
      inProgressOperation: null,
      error: headReadError,
    };
  }

  if (baseBranch === null || baseSha === null) {
    return {
      ok: false,
      gitVersion,
      gitSupported: true,
      isGitRepo: true,
      ...scopeFields,
      repoTopLevel: repoTopLevelReal,
      baseBranch: null,
      baseSha: null,
      isClean,
      dirtyFiles,
      inProgressOperation: null,
      error: "Repository is in a detached HEAD state. Check out a local branch before starting a fan-out.",
    };
  }

  if (!isClean) {
    return {
      ok: false,
      gitVersion,
      gitSupported: true,
      isGitRepo: true,
      ...scopeFields,
      repoTopLevel: repoTopLevelReal,
      baseBranch,
      baseSha,
      isClean: false,
      dirtyFiles,
      inProgressOperation: null,
      error: "Working tree has uncommitted changes. Commit or stash them before starting a fan-out.",
    };
  }

  return {
    ok: true,
    gitVersion,
    gitSupported: true,
    isGitRepo: true,
    ...scopeFields,
    repoTopLevel: repoTopLevelReal,
    baseBranch,
    baseSha,
    isClean: true,
    dirtyFiles: [],
    inProgressOperation: null,
    error: null,
  };
}

export interface CreateFanoutWorktreesOptions {
  readonly runGit?: GitCommandRunner;
  readonly now?: () => number;
  readonly id?: string;
  readonly cleanupAfterMerge?: boolean;
}

/**
 * Validates preflight, realpath boundaries, and zero branch/path collisions, then
 * creates each non-report-only worktree at the exact pinned refs/heads/<baseBranch>
 * commit SHA. Reconciles any failed add (including failing post-checkout hooks)
 * and unwinds only owned additions in reverse order without repo-wide pruning.
 */
export async function createFanoutWorktrees(
  brief: FanoutBrief,
  options: CreateFanoutWorktreesOptions = {},
): Promise<FanoutRun> {
  const git = wrapRunner(options.runGit ?? execGit);
  const preflight = await preflightFanoutRepo(brief.repoPath, git, { hostId: brief.hostId });
  if (!preflight.ok || !preflight.repoTopLevel) {
    throw new Error(preflight.error ?? "Repository preflight failed.");
  }

  const repoTopLevelReal = preflight.repoTopLevel;
  const caseInsensitive = isVolumeCaseInsensitive(repoTopLevelReal);
  const validationErrors = validateFanoutBrief(brief, preflight, { requirePreflight: true });
  if (validationErrors.length > 0) {
    throw new Error(validationErrors[0] ?? "Invalid fan-out brief.");
  }

  const baseBranch = brief.baseBranch.trim();
  const baseSha = await resolveExactLocalBranchSha(repoTopLevelReal, baseBranch, git);
  const { gitDir, gitCommonDir } = await resolveGitDirs(repoTopLevelReal, git);
  const gitMetaDirs = [gitDir, gitCommonDir];

  const slug = buildFanoutSlug(brief.title || brief.prompt);
  const rootRes = resolveWorktreeRoot(repoTopLevelReal, brief.repoName, brief.worktreeFolderPattern, {
    caseInsensitive,
  });
  if (!rootRes.ok) {
    throw new Error(rootRes.error);
  }
  verifyRealWorktreeBoundary(repoTopLevelReal, gitMetaDirs, rootRes.rootPath);

  const registeredWorktrees = await listRegisteredWorktrees(repoTopLevelReal, git);
  const registeredPaths = new Set<string>();
  const registeredBranchRefs = new Set<string>();
  for (const entry of registeredWorktrees) {
    registeredPaths.add(normalizePathForCompare(entry.path, caseInsensitive));
    registeredPaths.add(normalizePathForCompare(canonicalizeExistingPath(entry.path), caseInsensitive));
    if (entry.branchRef !== null) registeredBranchRefs.add(entry.branchRef);
  }

  interface PlannedLane {
    readonly draft: FanoutBrief["lanes"][number];
    readonly suffix: string;
    readonly branch: string;
    readonly branchRef: string;
    readonly worktreePath: string;
  }

  const planned: PlannedLane[] = [];
  const checkRealFs = existsSync(repoTopLevelReal);

  for (const draft of brief.lanes) {
    const suffix = sanitizeLaneBranchSuffix(draft.branchSuffix || draft.roleName, draft.index + 1);
    if (draft.reportOnly) {
      planned.push({
        draft,
        suffix,
        branch: "",
        branchRef: "",
        worktreePath: repoTopLevelReal,
      });
      continue;
    }

    const branchRes = buildLaneBranchName(brief.branchPrefix, slug, suffix);
    if (!branchRes.ok) throw new Error(branchRes.error);
    const branchRef = `refs/heads/${branchRes.branch}`;

    const pathRes = resolveLaneWorktreePath(
      repoTopLevelReal,
      brief.repoName,
      brief.worktreeFolderPattern,
      slug,
      suffix,
      { caseInsensitive },
    );
    if (!pathRes.ok) throw new Error(pathRes.error);

    // Realpath + case-aware boundary verification on existing ancestor chain before creating anything (H3).
    const verifiedLaneRealPath = verifyRealWorktreeBoundary(
      repoTopLevelReal,
      gitMetaDirs,
      pathRes.worktreePath,
    );

    if (registeredBranchRefs.has(branchRef)) {
      throw new Error(`Branch "${branchRes.branch}" is already checked out in another worktree.`);
    }

    // Fail closed on any show-ref probe error (only exit code 1 proves absence, H1).
    if (await refExistsExact(repoTopLevelReal, branchRef, git)) {
      throw new Error(`Local branch "${branchRes.branch}" already exists.`);
    }

    if (
      registeredPaths.has(normalizePathForCompare(pathRes.worktreePath, caseInsensitive)) ||
      registeredPaths.has(normalizePathForCompare(verifiedLaneRealPath, caseInsensitive)) ||
      (checkRealFs && pathExistsEvenIfBrokenSymlink(verifiedLaneRealPath))
    ) {
      throw new Error(`Worktree path "${verifiedLaneRealPath}" already exists.`);
    }

    planned.push({
      draft,
      suffix,
      branch: branchRes.branch,
      branchRef,
      worktreePath: verifiedLaneRealPath,
    });
  }

  interface OwnedLaneAttempt {
    readonly branch: string;
    readonly branchRef: string;
    readonly worktreePath: string;
    readonly parentDir: string;
    readonly parentReal: string;
    readonly parentStat: { readonly dev: number; readonly ino: number } | null;
    readonly addSucceeded: boolean;
  }

  const createdLanes: OwnedLaneAttempt[] = [];
  let failedAttempt: OwnedLaneAttempt | null = null;

  try {
    for (const item of planned) {
      if (item.draft.reportOnly) continue;

      const parentDir = path.dirname(item.worktreePath);
      if (checkRealFs) {
        // Verify existing ancestor boundary BEFORE creating any descendant directory (H3).
        verifyRealWorktreeBoundary(repoTopLevelReal, gitMetaDirs, parentDir);
        verifyRealWorktreeBoundary(repoTopLevelReal, gitMetaDirs, item.worktreePath);
        await mkdir(parentDir, { recursive: true });
        // Re-verify physical realpath of the parent directory after mkdir and before add (H3).
        verifyRealWorktreeBoundary(repoTopLevelReal, gitMetaDirs, parentDir);
        verifyRealWorktreeBoundary(repoTopLevelReal, gitMetaDirs, item.worktreePath);
      }

      const parentReal = canonicalizeExistingPath(parentDir);
      const parentStat = checkRealFs ? readStatIdentity(parentDir) : null;

      // Snapshot pre-existing ref, worktree registration, and disk path immediately before EACH add (H1).
      if (await refExistsExact(repoTopLevelReal, item.branchRef, git)) {
        throw new Error(`Local branch "${item.branch}" appeared before worktree creation.`);
      }
      const liveRegistered = await listRegisteredWorktrees(repoTopLevelReal, git);
      const itemNormPath = normalizePathForCompare(item.worktreePath, caseInsensitive);
      for (const reg of liveRegistered) {
        if (
          reg.branchRef === item.branchRef ||
          normalizePathForCompare(reg.path, caseInsensitive) === itemNormPath ||
          normalizePathForCompare(canonicalizeExistingPath(reg.path), caseInsensitive) === itemNormPath
        ) {
          throw new Error(
            `Worktree path "${item.worktreePath}" or branch "${item.branch}" is already registered.`,
          );
        }
      }
      if (checkRealFs && pathExistsEvenIfBrokenSymlink(item.worktreePath)) {
        throw new Error(`Worktree path "${item.worktreePath}" appeared on disk before worktree creation.`);
      }

      try {
        await git(
          ["worktree", "add", "-b", item.branch, "--", item.worktreePath, baseSha],
          repoTopLevelReal,
        );
      } catch (addErr) {
        failedAttempt = {
          branch: item.branch,
          branchRef: item.branchRef,
          worktreePath: item.worktreePath,
          parentDir,
          parentReal,
          parentStat,
          addSucceeded: false,
        };
        throw addErr;
      }

      createdLanes.push({
        branch: item.branch,
        branchRef: item.branchRef,
        worktreePath: item.worktreePath,
        parentDir,
        parentReal,
        parentStat,
        addSucceeded: true,
      });
    }
  } catch (error) {
    const rollbackErrors: string[] = [];
    let unwoundCount = 0;

    const toInspect: OwnedLaneAttempt[] = [
      ...createdLanes,
      ...(failedAttempt === null ? [] : [failedAttempt]),
    ];

    for (let i = toInspect.length - 1; i >= 0; i -= 1) {
      const entry = toInspect[i]!;

      // Re-verify parent physical identity & boundary before touching anything on rollback (H1 & H3).
      try {
        verifyRealWorktreeBoundary(repoTopLevelReal, gitMetaDirs, entry.parentDir);
        verifyRealWorktreeBoundary(repoTopLevelReal, gitMetaDirs, entry.worktreePath);
      } catch (boundErr) {
        rollbackErrors.push(
          `Preserved "${entry.worktreePath}": boundary check failed during rollback (${errorMessageOf(boundErr)}).`,
        );
        continue;
      }

      if (checkRealFs) {
        const currentParentReal = canonicalizeExistingPath(entry.parentDir);
        const currentParentStat = readStatIdentity(entry.parentDir);
        const parentIdentityChanged =
          !pathsEqual(currentParentReal, entry.parentReal, caseInsensitive) ||
          (entry.parentStat !== null &&
            (currentParentStat === null ||
              currentParentStat.dev !== entry.parentStat.dev ||
              currentParentStat.ino !== entry.parentStat.ino));
        if (parentIdentityChanged) {
          rollbackErrors.push(
            `Preserved "${entry.worktreePath}": parent directory "${entry.parentDir}" changed identity before rollback.`,
          );
          continue;
        }
      }

      let liveRegistered: RegisteredWorktree[];
      try {
        liveRegistered = await listRegisteredWorktrees(repoTopLevelReal, git);
      } catch (listErr) {
        rollbackErrors.push(
          `Preserved "${entry.worktreePath}": could not list registered worktrees (${errorMessageOf(listErr)}).`,
        );
        continue;
      }

      const entryNorm = normalizePathForCompare(entry.worktreePath, caseInsensitive);
      const matches = liveRegistered.filter(
        (reg) =>
          !reg.ambiguous &&
          (normalizePathForCompare(reg.path, caseInsensitive) === entryNorm ||
            normalizePathForCompare(canonicalizeExistingPath(reg.path), caseInsensitive) === entryNorm),
      );

      // For a rejected add, treat as unowned unless proven to be registered for THIS exact branchRef & baseSha (H1).
      if (!entry.addSucceeded) {
        const provenOwned =
          matches.length === 1 &&
          matches[0]!.branchRef === entry.branchRef &&
          matches[0]!.headSha === baseSha;
        if (!provenOwned) {
          continue;
        }
      } else {
        if (matches.length !== 1 || matches[0]!.branchRef !== entry.branchRef) {
          rollbackErrors.push(
            `Preserved "${entry.worktreePath}": registration no longer matches "${entry.branchRef}".`,
          );
          continue;
        }
      }

      // Re-verify full lane cleanliness (including ignored/untracked files, index flags, ops, HEAD === baseSha).
      // NEVER run --force, recursive rm, or branch -D on lane paths/refs (H1).
      const unsafeReason = await verifyLaneWorktreeSafeToRemove({
        repoTopLevelReal,
        mainGitDirReal: gitDir,
        worktreePath: entry.worktreePath,
        expectedBranch: entry.branch,
        expectedHeadSha: baseSha,
        git,
      });
      if (unsafeReason !== null) {
        rollbackErrors.push(unsafeReason);
        continue;
      }

      const removeResidue = await removeLaneWorktreeNonForced(repoTopLevelReal, entry.worktreePath, git);
      if (removeResidue !== null) {
        rollbackErrors.push(removeResidue);
        continue;
      }

      // Only delete branch with non-forced `-d` after verifying it still points to baseSha.
      try {
        if (await refExistsExact(repoTopLevelReal, entry.branchRef, git)) {
          const currentBranchSha = await resolveExactLocalBranchSha(repoTopLevelReal, entry.branch, git);
          if (currentBranchSha !== baseSha) {
            rollbackErrors.push(
              `Kept branch "${entry.branch}": ref moved from ${baseSha.slice(0, 8)} to ${currentBranchSha.slice(0, 8)}.`,
            );
          } else {
            await git(["branch", "-d", "--", entry.branch], repoTopLevelReal);
          }
        }
      } catch (branchErr) {
        rollbackErrors.push(
          `Could not delete rolled-back branch "${entry.branch}": ${errorMessageOf(branchErr)}`,
        );
      }
      unwoundCount += 1;
    }

    const residueNote =
      rollbackErrors.length > 0 ? ` Cleanup residue: ${rollbackErrors.join("; ")}` : "";
    throw new Error(
      `Failed to create fan-out worktrees (rolled back ${unwoundCount} attempted): ${errorMessageOf(error)}${residueNote}`,
    );
  }

  const nowIso = new Date((options.now ?? Date.now)()).toISOString();
  const lanes: FanoutLaneRun[] = planned.map((item) => ({
    id: item.draft.id,
    index: item.draft.index,
    roleName: item.draft.roleName,
    branchSuffix: item.suffix,
    instruction: item.draft.instruction,
    agentKind: item.draft.agentKind,
    ...(item.draft.modelLabel === undefined ? {} : { modelLabel: item.draft.modelLabel }),
    reportOnly: item.draft.reportOnly,
    status: "starting",
    branch: item.branch,
    worktreePath: item.worktreePath,
    ...(item.draft.reportOnly ? {} : { headSha: baseSha }),
    addedLines: 0,
    deletedLines: 0,
    changedFiles: 0,
    hasBinaryChanges: false,
    testStatus: "none",
    startedAt: nowIso,
    dirty: false,
  }));

  return {
    id: options.id ?? `fanout-${randomUUID()}`,
    slug,
    step: 2,
    brief: { ...brief, repoPath: repoTopLevelReal, baseBranch },
    baseSha,
    lanes,
    mergedBranches: [],
    cleanupAfterMerge: options.cleanupAfterMerge ?? true,
    createdAt: nowIso,
  };
}

/**
 * Resolves the verified merge-base commit SHA between `baseSha` and `headSha`.
 */
export async function resolveVerifiedMergeBase(
  repoPath: string,
  baseSha: string,
  headSha: string,
  runGit: GitCommandRunner = execGit,
): Promise<string> {
  const git = wrapRunner(runGit);
  if (!isValidGitCommitSha(baseSha)) {
    throw new Error(`Invalid base commit SHA: "${baseSha}"`);
  }
  if (!isValidGitCommitSha(headSha)) {
    throw new Error(`Invalid lane head commit SHA: "${headSha}"`);
  }
  const res = await git(["merge-base", baseSha, headSha], repoPath);
  const mergeBaseSha = stripTrailingNewline(res.stdout);
  if (!isValidGitCommitSha(mergeBaseSha)) {
    throw new Error(`Could not resolve merge base between ${baseSha.slice(0, 8)} and ${headSha.slice(0, 8)}.`);
  }
  return mergeBaseSha;
}

/**
 * Computes a lane's binary-safe unified patch from its verified merge-base with
 * `baseSha` to its pinned `headSha` (`mergeBaseSha..headSha`), never reversing
 * commits that landed on the base branch since the lane branched.
 */
export async function readFanoutLanePatch(
  repoPath: string,
  baseSha: string,
  headSha: string,
  runGit: GitCommandRunner = execGit,
): Promise<string> {
  const git = wrapRunner(runGit);
  const mergeBaseSha = await resolveVerifiedMergeBase(repoPath, baseSha, headSha, git);
  const { stdout } = await git(
    ["diff", "--no-ext-diff", "--no-textconv", "--binary", mergeBaseSha, headSha, "--"],
    repoPath,
  );
  return stdout;
}

/**
 * Verifies every selected merge target's worktree live right before checking or
 * applying a merge: distinct lane worktree, exact branch and HEAD SHA, no
 * in-progress git operation, no hidden index flags, and clean working tree.
 */
async function verifySelectedLaneWorktreesClean(params: {
  readonly repoTopLevelReal: string;
  readonly mainGitDirReal: string;
  readonly gitCommonDirReal: string;
  readonly pinnedBranches: readonly FanoutPinnedMergeBranch[];
  readonly git: GitCommandRunner;
}): Promise<string | null> {
  const { repoTopLevelReal, mainGitDirReal, gitCommonDirReal, pinnedBranches, git } = params;
  const caseInsensitive = isVolumeCaseInsensitive(repoTopLevelReal);
  for (const pinned of pinnedBranches) {
    const wt = pinned.worktreePath;
    if (wt === undefined || wt.trim() === "") {
      return `Missing worktree path for branch "${pinned.branch}". Reopen Merge back to refresh the lanes.`;
    }
    if (!existsSync(wt)) {
      return `Worktree "${wt}" for branch "${pinned.branch}" is no longer available.`;
    }
    const wtReal = canonicalizeExistingPath(wt);
    if (pathsEqual(wtReal, repoTopLevelReal, caseInsensitive)) {
      return `Lane "${pinned.branch}" points to the main repository checkout.`;
    }
    try {
      const wtTop = canonicalizeExistingPath(
        stripTrailingNewline((await git(["rev-parse", "--show-toplevel"], wtReal)).stdout),
      );
      if (!pathsEqual(wtTop, wtReal, caseInsensitive)) {
        return `Worktree "${wt}" for branch "${pinned.branch}" no longer matches its top-level checkout.`;
      }
      const { gitDir: laneGitDir, gitCommonDir: laneCommonDir } = await resolveGitDirs(wtReal, git);
      if (pathsEqual(laneGitDir, mainGitDirReal, caseInsensitive) || !pathsEqual(laneCommonDir, gitCommonDirReal, caseInsensitive)) {
        return `Worktree "${wt}" for branch "${pinned.branch}" does not belong to this repository.`;
      }
      const laneOp = detectInProgressGitOperation(laneGitDir);
      if (laneOp !== null) {
        return `Worktree for branch "${pinned.branch}" has an in-progress ${laneOp} operation. Finish or abort it, then re-check.`;
      }
      const headState = await readFullHeadBranch(wtReal, git);
      const expectedFullRef = `refs/heads/${pinned.branch}`;
      if (headState.kind !== "branch" || headState.fullRef !== expectedFullRef) {
        return `Worktree for branch "${pinned.branch}" is checked out on "${headState.kind === "branch" ? headState.fullRef : "detached HEAD"}" instead of "${expectedFullRef}".`;
      }
      const wtHead = stripTrailingNewline((await git(["rev-parse", "--verify", "HEAD"], wtReal)).stdout);
      if (wtHead !== pinned.headSha) {
        return `Branch "${pinned.branch}" moved in its worktree (expected ${pinned.headSha.slice(0, 8)}, found ${wtHead.slice(0, 8)}). Reopen Merge back to refresh.`;
      }
      const hiddenFlagged = await findHiddenIndexFlagFiles(wtReal, git);
      if (hiddenFlagged.length > 0) {
        return `Worktree for branch "${pinned.branch}" has hidden index flags (${hiddenFlagged.slice(0, 3).join(", ")}). Clear them before merging.`;
      }
      const statusEntries = parseStatusPorcelainNul(
        (
          await git(
            ["-c", "core.quotePath=false", "status", "--porcelain=v1", "-z", "--untracked-files=all"],
            wtReal,
          )
        ).stdout,
      );
      if (statusEntries.length > 0) {
        return `Uncommitted changes in branch "${pinned.branch}" (${statusEntries.slice(0, 3).map((e) => e.path).join(", ")}). Commit or discard them, then re-check and retry.`;
      }
    } catch (err) {
      return `Could not verify clean state for branch "${pinned.branch}": ${errorMessageOf(err)}`;
    }
  }
  return null;
}

/**
 * Inspects every lane in a FanoutRun using exact refs/heads SHAs, verified
 * merge-base numstat diffs, and lossless NUL-delimited status queries.
 */
export async function inspectFanoutLanes(
  run: FanoutRun,
  runGit: GitCommandRunner = execGit,
): Promise<FanoutRun> {
  const git = wrapRunner(runGit);
  const baseBranch = run.brief.baseBranch;
  if (!isValidLocalBranchName(baseBranch)) {
    throw new Error(`Invalid base branch: "${baseBranch}"`);
  }

  const baseSha = await resolveExactLocalBranchSha(run.brief.repoPath, baseBranch, git);
  const updatedLanes: FanoutLaneRun[] = [];

  for (const lane of run.lanes) {
    if (lane.reportOnly) {
      updatedLanes.push({
        ...lane,
        addedLines: 0,
        deletedLines: 0,
        changedFiles: 0,
        hasBinaryChanges: false,
        dirty: false,
      });
      continue;
    }

    const headSha = await resolveExactLocalBranchSha(lane.worktreePath, lane.branch, git);
    const mergeBaseSha = await resolveVerifiedMergeBase(lane.worktreePath, baseSha, headSha, git);

    const statusRes = await git(
      ["-c", "core.quotePath=false", "status", "--porcelain=v1", "-z", "--untracked-files=all"],
      lane.worktreePath,
    );
    const statusEntries = parseStatusPorcelainNul(statusRes.stdout);
    const hiddenFlagged = await findHiddenIndexFlagFiles(lane.worktreePath, git);
    let dirty = statusEntries.length > 0 || hiddenFlagged.length > 0;
    if (!dirty) {
      const headState = await readFullHeadBranch(lane.worktreePath, git);
      const wtHeadSha = stripTrailingNewline(
        (await git(["rev-parse", "--verify", "HEAD"], lane.worktreePath)).stdout,
      );
      const { gitDir: laneGitDir } = await resolveGitDirs(lane.worktreePath, git);
      const laneOp = detectInProgressGitOperation(laneGitDir);
      if (
        headState.kind !== "branch" ||
        headState.fullRef !== `refs/heads/${lane.branch}` ||
        wtHeadSha !== headSha ||
        laneOp !== null
      ) {
        dirty = true;
      }
    }

    const diffRes = await git(
      ["-c", "core.quotePath=false", "diff", "--numstat", "-z", mergeBaseSha, headSha, "--"],
      lane.worktreePath,
    );
    const stats = parseNumstatNul(diffRes.stdout);

    const allFiles = new Set<string>(stats.files);
    for (const entry of statusEntries) {
      if (entry.path.length > 0) {
        allFiles.add(entry.path);
      }
    }

    updatedLanes.push({
      ...lane,
      headSha,
      addedLines: stats.addedLines,
      deletedLines: stats.deletedLines,
      changedFiles: allFiles.size,
      hasBinaryChanges: stats.hasBinaryChanges,
      dirty,
    });
  }

  return {
    ...run,
    baseSha,
    lanes: updatedLanes,
  };
}

function normalizeMergeTargets(
  branchesOrTargets: readonly (string | FanoutMergeLaneTarget)[],
): FanoutMergeLaneTarget[] {
  return branchesOrTargets.map((item) => (typeof item === "string" ? { branch: item } : item));
}

async function resolvePinnedMergeTargets(
  repoTopLevelReal: string,
  baseBranch: string,
  targets: readonly FanoutMergeLaneTarget[],
  git: GitCommandRunner,
): Promise<FanoutPinnedMergeBranch[]> {
  if (!isValidLocalBranchName(baseBranch)) {
    throw new Error(`Invalid base branch: "${baseBranch}"`);
  }
  const seen = new Set<string>();
  const pinned: FanoutPinnedMergeBranch[] = [];

  for (const target of targets) {
    if (!isValidLocalBranchName(target.branch)) {
      throw new Error(`Invalid branch name for merge: "${target.branch}"`);
    }
    if (target.branch === baseBranch) {
      throw new Error(`Cannot merge base branch "${baseBranch}" into itself.`);
    }
    if (seen.has(target.branch)) {
      throw new Error(`Duplicate branch "${target.branch}" in merge plan.`);
    }
    seen.add(target.branch);

    const headSha = await resolveExactLocalBranchSha(repoTopLevelReal, target.branch, git);
    if (target.headSha !== undefined && target.headSha.length > 0 && target.headSha !== headSha) {
      throw new Error(
        `Branch "${target.branch}" moved since last check (expected ${target.headSha.slice(0, 8)}, found ${headSha.slice(0, 8)}).`,
      );
    }

    pinned.push({
      ...(target.laneId === undefined ? {} : { laneId: target.laneId }),
      branch: target.branch,
      headSha,
      ...(target.worktreePath === undefined ? {} : { worktreePath: target.worktreePath }),
    });
  }

  return pinned;
}

async function listUnmergedConflictFiles(cwd: string, git: GitCommandRunner): Promise<string[]> {
  try {
    const res = await git(
      ["-c", "core.quotePath=false", "diff", "--name-only", "--diff-filter=U", "-z"],
      cwd,
    );
    return parseNulPathList(res.stdout);
  } catch {
    return [];
  }
}

/**
 * Checks whether merging `preparedMergeSha` into `repoTopLevelReal` would overwrite
 * any local ignored or untracked file currently present in `repoTopLevelReal`
 * (case-insensitively on case-insensitive volumes, H4).
 */
async function findProtectedLocalFileCollisions(
  repoTopLevelReal: string,
  baseSha: string,
  preparedMergeSha: string,
  git: GitCommandRunner,
): Promise<string[]> {
  const ignoredRes = await git(
    ["-c", "core.quotePath=false", "ls-files", "--others", "--ignored", "--exclude-standard", "-z"],
    repoTopLevelReal,
  );
  const untrackedRes = await git(
    ["-c", "core.quotePath=false", "ls-files", "--others", "--exclude-standard", "-z"],
    repoTopLevelReal,
  );
  const localProtected = new Set<string>([
    ...parseNulPathList(ignoredRes.stdout),
    ...parseNulPathList(untrackedRes.stdout),
  ]);
  if (localProtected.size === 0) return [];

  const changedTrackedRes = await git(
    ["-c", "core.quotePath=false", "diff", "--name-only", "-z", baseSha, preparedMergeSha, "--"],
    repoTopLevelReal,
  );
  const incomingPaths = parseNulPathList(changedTrackedRes.stdout);
  if (incomingPaths.length === 0) return [];

  const caseInsensitive = isVolumeCaseInsensitive(repoTopLevelReal);
  const collisions = new Set<string>();
  for (const localPath of localProtected) {
    const cmpLocal = caseInsensitive ? localPath.toLowerCase() : localPath;
    for (const incomingPath of incomingPaths) {
      const cmpIncoming = caseInsensitive ? incomingPath.toLowerCase() : incomingPath;
      if (
        cmpLocal === cmpIncoming ||
        cmpLocal.startsWith(`${cmpIncoming}/`) ||
        cmpIncoming.startsWith(`${cmpLocal}/`)
      ) {
        collisions.add(localPath);
      }
    }
  }
  return Array.from(collisions).sort();
}

interface ScratchMergeRunResult {
  readonly ok: boolean;
  readonly kind: "clean" | "conflict" | "error";
  readonly preparedMergeSha: string | null;
  readonly conflictingBranch: string | null;
  readonly conflictingFiles: readonly string[];
  readonly error: string | null;
  readonly cleanupFailures: readonly string[];
}

/**
 * Creates a verified detached scratch worktree, runs `operation` inside it, and
 * removes ONLY that scratch worktree (directory first on fallback, single-entry
 * metadata cleanup, never repo-wide prune).
 */
async function withVerifiedScratchWorktree<T>(
  repoTopLevelReal: string,
  mainGitDirReal: string,
  gitCommonDirReal: string,
  baseSha: string,
  git: GitCommandRunner,
  operation: (scratchWorktreeReal: string) => Promise<T>,
): Promise<{ readonly value?: T; readonly error?: unknown; readonly cleanupFailures: readonly string[] }> {
  const scratchParent = await mkdtemp(path.join(os.tmpdir(), "adari-fanout-scratch-"));
  const scratchWorktree = path.join(scratchParent, "wt");
  const cleanupFailures: string[] = [];
  let addAttempted = false;

  try {
    addAttempted = true;
    await git(
      ["-c", "core.hooksPath=/dev/null", "worktree", "add", "--detach", "--", scratchWorktree, baseSha],
      repoTopLevelReal,
    );

    const caseInsensitive = isVolumeCaseInsensitive(repoTopLevelReal);
    const scratchWorktreeReal = canonicalizeExistingPath(scratchWorktree);

    // Fail-closed identity verification before any merge or abort runs in scratch (H7).
    const topRes = await git(["rev-parse", "--show-toplevel"], scratchWorktreeReal);
    const scratchTopReal = canonicalizeExistingPath(stripTrailingNewline(topRes.stdout));
    if (!pathsEqual(scratchTopReal, scratchWorktreeReal, caseInsensitive)) {
      throw new Error(
        `Scratch worktree identity mismatch: expected "${scratchWorktreeReal}", got "${scratchTopReal}".`,
      );
    }

    const { gitDir: scratchGitDirReal, gitCommonDir: scratchCommonReal } = await resolveGitDirs(
      scratchWorktreeReal,
      git,
    );
    if (pathsEqual(scratchGitDirReal, mainGitDirReal, caseInsensitive)) {
      throw new Error("Scratch worktree resolved to the main repository git-dir; aborting fail-closed.");
    }
    if (!pathsEqual(scratchCommonReal, gitCommonDirReal, caseInsensitive)) {
      throw new Error("Scratch worktree git-common-dir mismatch; aborting fail-closed.");
    }
    const expectedWorktreesMeta = path.join(gitCommonDirReal, "worktrees");
    if (!isStrictDescendantPath(expectedWorktreesMeta, scratchGitDirReal, caseInsensitive)) {
      throw new Error(
        `Scratch worktree git-dir "${scratchGitDirReal}" is not under "${expectedWorktreesMeta}"; aborting fail-closed.`,
      );
    }
    const scratchGitdirFile = path.join(scratchGitDirReal, "gitdir");
    const rawRecordedGitFile = stripTrailingNewline(await readFile(scratchGitdirFile, "utf8"));
    const recordedGitFile = path.resolve(scratchGitDirReal, rawRecordedGitFile);
    const recordedWorktreeDir = canonicalizeExistingPath(path.dirname(recordedGitFile));
    if (!pathsEqual(recordedWorktreeDir, scratchWorktreeReal, caseInsensitive)) {
      throw new Error(
        `Scratch worktree metadata "${scratchGitdirFile}" points to "${recordedWorktreeDir}", expected "${scratchWorktreeReal}".`,
      );
    }

    // Detached HEAD is accepted ONLY when `symbolic-ref --quiet HEAD` exits with code 1 (H7).
    const scratchHeadState = await readFullHeadBranch(scratchWorktreeReal, git);
    if (scratchHeadState.kind !== "detached") {
      throw new Error(
        `Scratch worktree is attached to "${scratchHeadState.fullRef}" instead of detached HEAD; aborting fail-closed.`,
      );
    }

    const scratchHead = stripTrailingNewline(
      (await git(["rev-parse", "--verify", "HEAD"], scratchWorktreeReal)).stdout,
    );
    if (scratchHead !== baseSha) {
      throw new Error(`Scratch worktree HEAD mismatch: expected ${baseSha}, got ${scratchHead}.`);
    }

    const value = await operation(scratchWorktreeReal);
    return { value, cleanupFailures };
  } catch (error) {
    return { error, cleanupFailures };
  } finally {
    if (addAttempted) {
      const residue = await removeScratchWorktreeWithoutPrune(
        repoTopLevelReal,
        gitCommonDirReal,
        scratchWorktree,
        git,
      );
      if (residue !== null) cleanupFailures.push(residue);
    }
    try {
      await rm(scratchParent, { recursive: true, force: true });
    } catch (rmErr) {
      cleanupFailures.push(`Could not remove scratch parent "${scratchParent}": ${errorMessageOf(rmErr)}`);
    }
  }
}

async function prepareMergedCommitInScratch(
  scratchWorktreeReal: string,
  repoTopLevelReal: string,
  baseBranch: string,
  baseSha: string,
  pinnedBranches: readonly FanoutPinnedMergeBranch[],
  useSyntheticAuthor: boolean,
  git: GitCommandRunner,
): Promise<Omit<ScratchMergeRunResult, "cleanupFailures">> {
  for (const pinned of pinnedBranches) {
    const mergeArgs = useSyntheticAuthor
      ? [
          "-c",
          "core.hooksPath=/dev/null",
          "-c",
          "user.name=Adari Merge Check",
          "-c",
          "user.email=merge-check@local",
          "merge",
          "--no-squash",
          "--no-ff",
          "-m",
          `Merge branch '${pinned.branch}' into ${baseBranch}`,
          "--",
          pinned.headSha,
        ]
      : [
          "-c",
          "core.hooksPath=/dev/null",
          "merge",
          "--no-squash",
          "--no-ff",
          "-m",
          `Merge branch '${pinned.branch}' into ${baseBranch}`,
          "--",
          pinned.headSha,
        ];

    try {
      await git(mergeArgs, scratchWorktreeReal);
    } catch (mergeError) {
      const conflictingFiles = await listUnmergedConflictFiles(scratchWorktreeReal, git);
      try {
        await git(["-c", "core.hooksPath=/dev/null", "merge", "--abort"], scratchWorktreeReal);
      } catch {
        // Ignore abort if merge failed before opening MERGE_HEAD.
      }

      if (conflictingFiles.length > 0) {
        return {
          ok: false,
          kind: "conflict",
          preparedMergeSha: null,
          conflictingBranch: pinned.branch,
          conflictingFiles,
          error: `Merge conflict on ${pinned.branch} in ${conflictingFiles.join(", ")}.`,
        };
      }
      return {
        ok: false,
        kind: "error",
        preparedMergeSha: null,
        conflictingBranch: null,
        conflictingFiles: [],
        error: `Merge failed on ${pinned.branch}: ${errorMessageOf(mergeError)}`,
      };
    }
  }

  const preparedMergeSha = stripTrailingNewline(
    (await git(["rev-parse", "--verify", "HEAD"], scratchWorktreeReal)).stdout,
  );
  if (!isValidGitCommitSha(preparedMergeSha)) {
    return {
      ok: false,
      kind: "error",
      preparedMergeSha: null,
      conflictingBranch: null,
      conflictingFiles: [],
      error: "Could not resolve prepared merge commit SHA in scratch worktree.",
    };
  }

  const protectedCollisions = await findProtectedLocalFileCollisions(
    repoTopLevelReal,
    baseSha,
    preparedMergeSha,
    git,
  );
  if (protectedCollisions.length > 0) {
    return {
      ok: false,
      kind: "conflict",
      preparedMergeSha: null,
      conflictingBranch: pinnedBranches[pinnedBranches.length - 1]?.branch ?? null,
      conflictingFiles: protectedCollisions,
      error: `Merge would overwrite local ignored or untracked files: ${protectedCollisions.join(", ")}.`,
    };
  }

  return {
    ok: true,
    kind: "clean",
    preparedMergeSha,
    conflictingBranch: null,
    conflictingFiles: [],
    error: null,
  };
}

export interface CheckLocalMergePlanOptions {
  readonly runGit?: GitCommandRunner;
  readonly runId?: string;
  readonly selectionGeneration?: number;
  readonly requireCleanLaneWorktrees?: boolean;
}

/**
 * Tests the exact selected branch merge sequence inside a verified detached
 * scratch worktree (always cleaned up in finally) against exact pinned
 * `refs/heads/` SHAs and local ignored-file protections.
 */
export async function checkLocalMergePlan(
  repoPath: string,
  baseBranch: string,
  branchesOrTargets: readonly (string | FanoutMergeLaneTarget)[],
  runGitOrOptions: GitCommandRunner | CheckLocalMergePlanOptions = execGit,
): Promise<FanoutMergeConflictCheck> {
  const opts: CheckLocalMergePlanOptions =
    typeof runGitOrOptions === "function" ? { runGit: runGitOrOptions } : runGitOrOptions;
  const git = wrapRunner(opts.runGit ?? execGit);
  const bindingFields = {
    ...(opts.runId === undefined ? {} : { runId: opts.runId }),
    ...(opts.selectionGeneration === undefined ? {} : { selectionGeneration: opts.selectionGeneration }),
  };
  const checkedAt = new Date().toISOString();
  const targets = normalizeMergeTargets(branchesOrTargets);

  const preflight = await preflightFanoutRepo(repoPath, git);
  if (!preflight.ok || !preflight.repoTopLevel || !preflight.baseSha) {
    return {
      ok: false,
      kind: "error",
      checkedAt,
      ...bindingFields,
      repoPath: preflight.repoTopLevel ?? repoPath,
      baseBranch,
      baseSha: preflight.baseSha ?? "",
      branches: targets.map((t) => t.branch),
      pinnedBranches: [],
      conflictingBranch: null,
      conflictingFiles: [],
      summary: preflight.error ?? "Repository preflight failed.",
      error: preflight.error ?? "Repository preflight failed.",
    };
  }

  const repoTopLevelReal = preflight.repoTopLevel;
  let baseSha: string;
  let pinnedBranches: FanoutPinnedMergeBranch[];
  try {
    baseSha = await resolveExactLocalBranchSha(repoTopLevelReal, baseBranch, git);
    pinnedBranches = await resolvePinnedMergeTargets(repoTopLevelReal, baseBranch, targets, git);
  } catch (error) {
    const msg = errorMessageOf(error);
    return {
      ok: false,
      kind: "error",
      checkedAt,
      ...bindingFields,
      repoPath: repoTopLevelReal,
      baseBranch,
      baseSha: "",
      branches: targets.map((t) => t.branch),
      pinnedBranches: [],
      conflictingBranch: null,
      conflictingFiles: [],
      summary: msg,
      error: msg,
    };
  }

  if (pinnedBranches.length === 0) {
    return {
      ok: true,
      kind: "clean",
      checkedAt,
      ...bindingFields,
      repoPath: repoTopLevelReal,
      baseBranch,
      baseSha,
      branches: [],
      pinnedBranches: [],
      conflictingBranch: null,
      conflictingFiles: [],
      summary: "No branches selected.",
      error: null,
    };
  }

  const { gitDir: mainGitDirReal, gitCommonDir: gitCommonDirReal } = await resolveGitDirs(
    repoTopLevelReal,
    git,
  );

  if (opts.requireCleanLaneWorktrees === true) {
    const laneProblem = await verifySelectedLaneWorktreesClean({
      repoTopLevelReal,
      mainGitDirReal,
      gitCommonDirReal,
      pinnedBranches,
      git,
    });
    if (laneProblem !== null) {
      return {
        ok: false,
        kind: "error",
        checkedAt,
        ...bindingFields,
        repoPath: repoTopLevelReal,
        baseBranch,
        baseSha,
        branches: pinnedBranches.map((p) => p.branch),
        pinnedBranches,
        conflictingBranch: null,
        conflictingFiles: [],
        summary: laneProblem,
        error: laneProblem,
      };
    }
  }

  const scratchRun = await withVerifiedScratchWorktree(
    repoTopLevelReal,
    mainGitDirReal,
    gitCommonDirReal,
    baseSha,
    git,
    async (scratchWorktreeReal) =>
      prepareMergedCommitInScratch(
        scratchWorktreeReal,
        repoTopLevelReal,
        baseBranch,
        baseSha,
        pinnedBranches,
        true,
        git,
      ),
  );

  if (scratchRun.error !== undefined || scratchRun.value === undefined) {
    const msg = errorMessageOf(scratchRun.error ?? new Error("Scratch conflict check failed."));
    return {
      ok: false,
      kind: "error",
      checkedAt,
      ...bindingFields,
      repoPath: repoTopLevelReal,
      baseBranch,
      baseSha,
      branches: pinnedBranches.map((p) => p.branch),
      pinnedBranches,
      conflictingBranch: null,
      conflictingFiles: [],
      summary: msg,
      error: msg,
      ...(scratchRun.cleanupFailures.length === 0 ? {} : { cleanupFailures: scratchRun.cleanupFailures }),
    };
  }

  const outcome = scratchRun.value;
  if (!outcome.ok) {
    return {
      ok: false,
      kind: outcome.kind,
      checkedAt,
      ...bindingFields,
      repoPath: repoTopLevelReal,
      baseBranch,
      baseSha,
      branches: pinnedBranches.map((p) => p.branch),
      pinnedBranches,
      conflictingBranch: outcome.conflictingBranch,
      conflictingFiles: outcome.conflictingFiles,
      summary: outcome.error ?? "Merge check failed.",
      error: outcome.error,
      ...(scratchRun.cleanupFailures.length === 0 ? {} : { cleanupFailures: scratchRun.cleanupFailures }),
    };
  }

  const branchCountLabel =
    pinnedBranches.length === 1 ? "1 branch" : `the ${pinnedBranches.length} branches`;
  return {
    ok: true,
    kind: "clean",
    checkedAt,
    ...bindingFields,
    repoPath: repoTopLevelReal,
    baseBranch,
    baseSha,
    branches: pinnedBranches.map((p) => p.branch),
    pinnedBranches,
    conflictingBranch: null,
    conflictingFiles: [],
    summary: `No conflicts between ${branchCountLabel}`,
    error: null,
    ...(scratchRun.cleanupFailures.length === 0 ? {} : { cleanupFailures: scratchRun.cleanupFailures }),
  };
}

export interface ExecuteLocalMergeOptions {
  readonly runGit?: GitCommandRunner;
  readonly verifiedCheck?: FanoutMergeConflictCheck | null;
  readonly runId?: string;
  readonly selectionGeneration?: number;
  readonly attemptId?: string;
  readonly requireCleanLaneWorktrees?: boolean;
}

interface PostApplyVerification {
  readonly completeAndClean: boolean;
  readonly headBranch: HeadBranchResolution | null;
  readonly headSha: string | null;
  readonly targetBranchSha: string | null;
  readonly stagedResidue: readonly string[];
  readonly dirtyFiles: readonly string[];
  readonly pendingOperation: string | null;
  readonly unknownState: boolean;
  readonly failureReason: string | null;
}

/**
 * Independently verifies the real checkout's full symbolic ref, HEAD commit,
 * target branch ref commit, working tree/index cleanliness, and pending operation
 * markers after apply (on BOTH success and failure, H5 & H6).
 */
async function inspectPostApplyState(
  repoTopLevelReal: string,
  mainGitDirReal: string,
  baseBranch: string,
  preparedMergeSha: string,
  git: GitCommandRunner,
): Promise<PostApplyVerification> {
  const expectedFullRef = `refs/heads/${baseBranch}`;
  let unknownState = false;
  let pendingOperation: string | null = null;
  let headBranch: HeadBranchResolution | null = null;
  let headSha: string | null = null;
  let targetBranchSha: string | null = null;
  let statusEntries: StatusPorcelainEntry[] | null = null;

  try {
    pendingOperation = detectInProgressGitOperation(mainGitDirReal);
  } catch {
    unknownState = true;
  }

  try {
    headBranch = await readFullHeadBranch(repoTopLevelReal, git);
  } catch {
    unknownState = true;
  }

  try {
    const out = stripTrailingNewline((await git(["rev-parse", "--verify", "HEAD"], repoTopLevelReal)).stdout);
    if (isValidGitCommitSha(out)) headSha = out;
    else unknownState = true;
  } catch {
    unknownState = true;
  }

  try {
    targetBranchSha = await resolveExactLocalBranchSha(repoTopLevelReal, baseBranch, git);
  } catch {
    unknownState = true;
  }

  try {
    statusEntries = parseStatusPorcelainNul(
      (
        await git(
          ["-c", "core.quotePath=false", "status", "--porcelain=v1", "-z", "--untracked-files=all"],
          repoTopLevelReal,
        )
      ).stdout,
    );
  } catch {
    unknownState = true;
  }

  const stagedResidue: string[] = [];
  const dirtyFiles: string[] = [];
  if (statusEntries !== null) {
    for (const entry of statusEntries) {
      dirtyFiles.push(entry.path);
      if (entry.xy[0] !== " " && entry.xy[0] !== "?") {
        stagedResidue.push(entry.path);
      }
    }
  }

  const reasons: string[] = [];
  if (pendingOperation !== null) {
    reasons.push(`in-progress ${pendingOperation} operation detected`);
  }
  if (headBranch === null) {
    reasons.push("could not verify HEAD branch ref");
  } else if (headBranch.kind !== "branch" || headBranch.fullRef !== expectedFullRef) {
    reasons.push(
      `HEAD is on "${headBranch.kind === "branch" ? headBranch.fullRef : "detached HEAD"}" instead of "${expectedFullRef}"`,
    );
  }
  if (headSha === null) {
    reasons.push("could not verify HEAD commit SHA");
  } else if (headSha !== preparedMergeSha) {
    reasons.push(`HEAD is ${headSha.slice(0, 8)}, expected ${preparedMergeSha.slice(0, 8)}`);
  }
  if (targetBranchSha === null) {
    reasons.push(`could not verify "${expectedFullRef}" commit SHA`);
  } else if (targetBranchSha !== preparedMergeSha) {
    reasons.push(`"${expectedFullRef}" is ${targetBranchSha.slice(0, 8)}, expected ${preparedMergeSha.slice(0, 8)}`);
  }
  if (statusEntries === null) {
    reasons.push("could not verify post-merge working tree cleanliness");
  } else if (stagedResidue.length > 0) {
    reasons.push(`staged changes remain in index (${stagedResidue.slice(0, 5).join(", ")})`);
  } else if (dirtyFiles.length > 0) {
    reasons.push(`working tree is not clean (${dirtyFiles.slice(0, 5).join(", ")})`);
  }

  const completeAndClean = !unknownState && reasons.length === 0;
  return {
    completeAndClean,
    headBranch,
    headSha,
    targetBranchSha,
    stagedResidue,
    dirtyFiles,
    pendingOperation,
    unknownState,
    failureReason: reasons.length > 0 ? reasons.join("; ") : null,
  };
}

/**
 * Prepares the exact ordered `--no-ff` merge sequence inside a verified detached
 * scratch worktree, verifies local ignored-file protection and unchanged base
 * checkout, applies with `--no-squash --no-overwrite-ignore --ff-only` without
 * blind `reset --hard`, independently verifies full post-apply ref/HEAD/index
 * state, and performs strict recorded-path non-forced post-merge cleanup when requested.
 *
 * NEVER calls git push.
 */
export async function executeLocalMergeBack(
  repoPath: string,
  baseBranch: string,
  branchesOrTargets: readonly (string | FanoutMergeLaneTarget)[],
  cleanupAfterMerge: boolean,
  options: ExecuteLocalMergeOptions = {},
): Promise<FanoutMergeResult> {
  const git = wrapRunner(options.runGit ?? execGit);
  const targets = normalizeMergeTargets(branchesOrTargets);
  const attemptId = options.attemptId ?? `merge-${randomUUID()}`;
  const runFields = (resolvedRepoPath: string) => ({
    ...(options.runId === undefined ? {} : { runId: options.runId }),
    repoPath: resolvedRepoPath,
    attemptId,
  });

  const preflight = await preflightFanoutRepo(repoPath, git);
  if (!preflight.ok || !preflight.repoTopLevel || !preflight.baseSha) {
    return {
      ok: false,
      kind: "error",
      ...runFields(preflight.repoTopLevel ?? repoPath),
      baseBranch,
      originalHead: preflight.baseSha ?? null,
      mergedBranches: [],
      removedWorktrees: [],
      removedBranches: [],
      cleanupFailures: [],
      conflictingBranch: null,
      conflictingFiles: [],
      pendingOperation: preflight.inProgressOperation ?? null,
      error: preflight.error ?? "Repository preflight failed before merge.",
    };
  }

  const repoTopLevelReal = preflight.repoTopLevel;
  const caseInsensitive = isVolumeCaseInsensitive(repoTopLevelReal);
  if (preflight.baseBranch !== baseBranch) {
    return {
      ok: false,
      kind: "error",
      ...runFields(repoTopLevelReal),
      baseBranch,
      originalHead: preflight.baseSha,
      mergedBranches: [],
      removedWorktrees: [],
      removedBranches: [],
      cleanupFailures: [],
      conflictingBranch: null,
      conflictingFiles: [],
      pendingOperation: null,
      error: `Checkout is on "${preflight.baseBranch ?? "detached HEAD"}", expected "${baseBranch}".`,
    };
  }

  const baseSha = preflight.baseSha;
  let pinnedBranches: FanoutPinnedMergeBranch[];
  try {
    pinnedBranches = await resolvePinnedMergeTargets(repoTopLevelReal, baseBranch, targets, git);
  } catch (error) {
    return {
      ok: false,
      kind: "error",
      ...runFields(repoTopLevelReal),
      baseBranch,
      originalHead: baseSha,
      mergedBranches: [],
      removedWorktrees: [],
      removedBranches: [],
      cleanupFailures: [],
      conflictingBranch: null,
      conflictingFiles: [],
      pendingOperation: null,
      error: errorMessageOf(error),
    };
  }

  if (pinnedBranches.length === 0) {
    return {
      ok: true,
      kind: "merged",
      ...runFields(repoTopLevelReal),
      baseBranch,
      originalHead: baseSha,
      mergedBranches: [],
      removedWorktrees: [],
      removedBranches: [],
      cleanupFailures: [],
      conflictingBranch: null,
      conflictingFiles: [],
      pendingOperation: null,
      error: null,
    };
  }

  // Enforce strict match against verifiedCheck (including exact worktreePath agreement, H2 & H8).
  if (options.verifiedCheck !== undefined && options.verifiedCheck !== null) {
    const matches = doesMergeCheckMatchSelection(options.verifiedCheck, {
      ...(options.runId === undefined ? {} : { runId: options.runId }),
      ...(options.selectionGeneration === undefined
        ? {}
        : { selectionGeneration: options.selectionGeneration }),
      repoPath: repoTopLevelReal,
      baseBranch,
      baseSha,
      requireWorktreePath: cleanupAfterMerge,
      lanes: pinnedBranches,
    });
    if (!matches) {
      return {
        ok: false,
        kind: "error",
        ...runFields(repoTopLevelReal),
        baseBranch,
        originalHead: baseSha,
        mergedBranches: [],
        removedWorktrees: [],
        removedBranches: [],
        cleanupFailures: [],
        conflictingBranch: null,
        conflictingFiles: [],
        pendingOperation: null,
        error: "Merge conflict check is stale for the current repository, base commit, worktree paths, or branch order. Re-check conflicts first.",
      };
    }
  }

  const { gitDir: mainGitDirReal, gitCommonDir: gitCommonDirReal } = await resolveGitDirs(
    repoTopLevelReal,
    git,
  );

  if (options.requireCleanLaneWorktrees === true) {
    const laneProblem = await verifySelectedLaneWorktreesClean({
      repoTopLevelReal,
      mainGitDirReal,
      gitCommonDirReal,
      pinnedBranches,
      git,
    });
    if (laneProblem !== null) {
      return {
        ok: false,
        kind: "error",
        ...runFields(repoTopLevelReal),
        baseBranch,
        originalHead: baseSha,
        mergedBranches: [],
        removedWorktrees: [],
        removedBranches: [],
        cleanupFailures: [],
        conflictingBranch: null,
        conflictingFiles: [],
        pendingOperation: null,
        error: laneProblem,
      };
    }
  }

  let appliedHeadSha: string | null = null;
  let applyFailure: FanoutMergeResult | null = null;

  const scratchRun = await withVerifiedScratchWorktree(
    repoTopLevelReal,
    mainGitDirReal,
    gitCommonDirReal,
    baseSha,
    git,
    async (scratchWorktreeReal) => {
      const prepared = await prepareMergedCommitInScratch(
        scratchWorktreeReal,
        repoTopLevelReal,
        baseBranch,
        baseSha,
        pinnedBranches,
        false,
        git,
      );

      if (!prepared.ok || prepared.preparedMergeSha === null) {
        applyFailure = {
          ok: false,
          kind: prepared.kind === "conflict" ? "conflict" : "error",
          ...runFields(repoTopLevelReal),
          baseBranch,
          originalHead: baseSha,
          mergedBranches: [],
          removedWorktrees: [],
          removedBranches: [],
          cleanupFailures: [],
          conflictingBranch: prepared.conflictingBranch,
          conflictingFiles: prepared.conflictingFiles,
          pendingOperation: null,
          error: prepared.error ?? "Could not prepare isolated merge sequence.",
        };
        return;
      }

      // Re-verify real checkout is still clean, idle, on exact full refs/heads/<baseBranch>,
      // and at exact baseSha right before applying (H5 & H6).
      const preApplyOp = detectInProgressGitOperation(mainGitDirReal);
      if (preApplyOp !== null) {
        applyFailure = {
          ok: false,
          kind: "error",
          ...runFields(repoTopLevelReal),
          baseBranch,
          originalHead: baseSha,
          mergedBranches: [],
          removedWorktrees: [],
          removedBranches: [],
          cleanupFailures: [],
          conflictingBranch: null,
          conflictingFiles: [],
          pendingOperation: preApplyOp,
          error: `Repository started an in-progress ${preApplyOp} before merge could apply.`,
        };
        return;
      }

      const expectedFullRef = `refs/heads/${baseBranch}`;
      const liveHeadState = await readFullHeadBranch(repoTopLevelReal, git);
      const liveHeadSha = stripTrailingNewline(
        (await git(["rev-parse", "--verify", "HEAD"], repoTopLevelReal)).stdout,
      );
      const liveBranchSha = await resolveExactLocalBranchSha(repoTopLevelReal, baseBranch, git);
      const liveStatus = parseStatusPorcelainNul(
        (
          await git(
            ["-c", "core.quotePath=false", "status", "--porcelain=v1", "-z", "--untracked-files=all"],
            repoTopLevelReal,
          )
        ).stdout,
      );

      if (
        liveHeadState.kind !== "branch" ||
        liveHeadState.fullRef !== expectedFullRef ||
        liveHeadSha !== baseSha ||
        liveBranchSha !== baseSha ||
        liveStatus.length > 0
      ) {
        applyFailure = {
          ok: false,
          kind: "error",
          ...runFields(repoTopLevelReal),
          baseBranch,
          originalHead: baseSha,
          mergedBranches: [],
          removedWorktrees: [],
          removedBranches: [],
          cleanupFailures: [],
          conflictingBranch: null,
          conflictingFiles: [],
          pendingOperation: null,
          error: "Repository state changed while preparing merge. No commits were applied.",
        };
        return;
      }

      if (options.requireCleanLaneWorktrees === true) {
        const laneProblem = await verifySelectedLaneWorktreesClean({
          repoTopLevelReal,
          mainGitDirReal,
          gitCommonDirReal,
          pinnedBranches,
          git,
        });
        if (laneProblem !== null) {
          applyFailure = {
            ok: false,
            kind: "error",
            ...runFields(repoTopLevelReal),
            baseBranch,
            originalHead: baseSha,
            mergedBranches: [],
            removedWorktrees: [],
            removedBranches: [],
            cleanupFailures: [],
            conflictingBranch: null,
            conflictingFiles: [],
            pendingOperation: null,
            error: laneProblem,
          };
          return;
        }
      }

      // Apply the verified merge commit chain in ONE guarded fast-forward step:
      // --no-squash neutralizes branch.<name>.mergeOptions=--squash (H6)
      // --no-overwrite-ignore blocks overwriting ignored local files (H4)
      // Never runs blind git reset --hard so concurrent user edits can never be destroyed.
      let applyError: unknown = null;
      try {
        await git(
          [
            "-c",
            "core.hooksPath=/dev/null",
            "merge",
            "--no-squash",
            "--no-overwrite-ignore",
            "--ff-only",
            "--",
            prepared.preparedMergeSha,
          ],
          repoTopLevelReal,
        );
      } catch (err) {
        applyError = err;
      }

      // Independently verify complete post-apply state on BOTH success and failure (H5 & H6).
      const postState = await inspectPostApplyState(
        repoTopLevelReal,
        mainGitDirReal,
        baseBranch,
        prepared.preparedMergeSha,
        git,
      );

      if (applyError === null && postState.completeAndClean && postState.headSha === prepared.preparedMergeSha) {
        appliedHeadSha = postState.headSha;
        return;
      }

      const actuallyLandedOnBase =
        postState.targetBranchSha === prepared.preparedMergeSha &&
        postState.headBranch?.kind === "branch" &&
        postState.headBranch.fullRef === expectedFullRef &&
        postState.headSha === prepared.preparedMergeSha;

      const detailParts: string[] = [];
      if (applyError !== null) {
        detailParts.push(`Could not apply prepared merge to ${baseBranch}: ${errorMessageOf(applyError)}`);
      } else {
        detailParts.push(`Post-apply verification failed for ${baseBranch}`);
      }
      if (postState.failureReason !== null) {
        detailParts.push(postState.failureReason);
      }
      if (postState.unknownState) {
        detailParts.push("Repository state could not be fully verified; inspect git status and git log before retrying.");
      }

      applyFailure = {
        ok: false,
        kind: "error",
        ...runFields(repoTopLevelReal),
        baseBranch,
        originalHead: baseSha,
        mergedBranches: actuallyLandedOnBase ? pinnedBranches.map((p) => p.branch) : [],
        removedWorktrees: [],
        removedBranches: [],
        cleanupFailures: [],
        conflictingBranch: null,
        conflictingFiles: [],
        pendingOperation: postState.pendingOperation,
        ...(postState.stagedResidue.length === 0 ? {} : { stagedResidue: postState.stagedResidue }),
        ...(postState.unknownState ? { unknownState: true } : {}),
        error: detailParts.join(". "),
      };
    },
  );

  const cleanupFailures: string[] = [...scratchRun.cleanupFailures];

  if (scratchRun.error !== undefined) {
    return {
      ok: false,
      kind: "error",
      ...runFields(repoTopLevelReal),
      baseBranch,
      originalHead: baseSha,
      mergedBranches: [],
      removedWorktrees: [],
      removedBranches: [],
      cleanupFailures,
      conflictingBranch: null,
      conflictingFiles: [],
      pendingOperation: detectInProgressGitOperation(mainGitDirReal),
      error: errorMessageOf(scratchRun.error),
    };
  }

  if (applyFailure !== null) {
    const failure: FanoutMergeResult = applyFailure;
    return {
      ...failure,
      cleanupFailures: [...failure.cleanupFailures, ...cleanupFailures],
    };
  }

  if (appliedHeadSha === null) {
    return {
      ok: false,
      kind: "error",
      ...runFields(repoTopLevelReal),
      baseBranch,
      originalHead: baseSha,
      mergedBranches: [],
      removedWorktrees: [],
      removedBranches: [],
      cleanupFailures,
      conflictingBranch: null,
      conflictingFiles: [],
      pendingOperation: detectInProgressGitOperation(mainGitDirReal),
      unknownState: true,
      error: "Prepared merge did not complete verified HEAD update.",
    };
  }

  const mergedBranches = pinnedBranches.map((p) => p.branch);
  const removedWorktrees: string[] = [];
  const removedBranches: string[] = [];

  if (cleanupAfterMerge) {
    let registered: RegisteredWorktree[] | null = null;
    try {
      registered = await listRegisteredWorktrees(repoTopLevelReal, git);
    } catch (listErr) {
      cleanupFailures.push(`Could not list worktrees for cleanup: ${errorMessageOf(listErr)}`);
    }

    if (registered !== null) {
      for (const pinned of pinnedBranches) {
        // Strict H2 requirement: cleanup requires the exact recorded worktreePath, branch, and headSha together.
        // Never guess a checkout by branch name and never fall through to branch deletion when path is missing/moved.
        if (pinned.worktreePath === undefined || pinned.worktreePath.length === 0) {
          cleanupFailures.push(
            `Skipped cleanup for "${pinned.branch}": no recorded worktree path was provided.`,
          );
          continue;
        }

        const expectedRef = `refs/heads/${pinned.branch}`;
        const expectedNorm = normalizePathForCompare(canonicalizeExistingPath(pinned.worktreePath), caseInsensitive);
        const exactMatches = registered.filter(
          (entry) =>
            !entry.ambiguous &&
            (normalizePathForCompare(entry.path, caseInsensitive) === expectedNorm ||
              normalizePathForCompare(canonicalizeExistingPath(entry.path), caseInsensitive) === expectedNorm),
        );

        if (exactMatches.length === 0) {
          cleanupFailures.push(
            `Skipped cleanup for "${pinned.branch}": recorded worktree "${pinned.worktreePath}" is no longer registered at that path.`,
          );
          continue;
        }
        if (exactMatches.length > 1) {
          cleanupFailures.push(
            `Skipped cleanup for "${pinned.branch}": multiple worktree entries matched "${pinned.worktreePath}".`,
          );
          continue;
        }

        const targetEntry = exactMatches[0]!;
        if (targetEntry.branchRef !== expectedRef) {
          cleanupFailures.push(
            `Kept worktree "${targetEntry.path}": checked-out ref "${targetEntry.branchRef ?? "detached"}" does not match "${expectedRef}".`,
          );
          continue;
        }

        // Full lane safety verification: top-level, distinct lane git-dir with zero in-progress ops (MERGE_HEAD/etc.),
        // live full refs/heads/<branch>, exact pinned HEAD SHA, ancestry into appliedHeadSha, zero hidden index flags
        // (--assume-unchanged / --skip-worktree), and zero modified/untracked/ignored files (H2).
        const unsafeReason = await verifyLaneWorktreeSafeToRemove({
          repoTopLevelReal,
          mainGitDirReal,
          worktreePath: targetEntry.path,
          expectedBranch: pinned.branch,
          expectedHeadSha: pinned.headSha,
          requiredAncestorOf: appliedHeadSha,
          git,
        });
        if (unsafeReason !== null) {
          cleanupFailures.push(unsafeReason);
          continue;
        }

        // Non-forced worktree removal ONLY (H2).
        const removeResidue = await removeLaneWorktreeNonForced(repoTopLevelReal, targetEntry.path, git);
        if (removeResidue !== null) {
          cleanupFailures.push(removeResidue);
          continue;
        }
        removedWorktrees.push(targetEntry.path);

        try {
          const currentBranchSha = await resolveExactLocalBranchSha(repoTopLevelReal, pinned.branch, git);
          if (currentBranchSha !== pinned.headSha) {
            cleanupFailures.push(`Kept branch "${pinned.branch}": ref moved since merge.`);
            continue;
          }
          await git(["merge-base", "--is-ancestor", pinned.headSha, appliedHeadSha], repoTopLevelReal);
          // Safe non-forced branch delete (-d).
          await git(["branch", "-d", "--", pinned.branch], repoTopLevelReal);
          removedBranches.push(pinned.branch);
        } catch (branchErr) {
          cleanupFailures.push(`Kept branch "${pinned.branch}": ${errorMessageOf(branchErr)}`);
        }
      }
    }
  }

  return {
    ok: true,
    kind: "merged",
    ...runFields(repoTopLevelReal),
    baseBranch,
    originalHead: baseSha,
    mergedBranches,
    removedWorktrees,
    removedBranches,
    cleanupFailures,
    conflictingBranch: null,
    conflictingFiles: [],
    pendingOperation: null,
    error: null,
  };
}
