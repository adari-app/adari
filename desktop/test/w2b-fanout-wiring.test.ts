import { execFile } from "node:child_process";
import { existsSync, realpathSync } from "node:fs";
import { mkdtemp, rm, writeFile } from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import { promisify } from "node:util";
import { afterEach, beforeEach, expect, it, vi } from "vitest";
import type { FanoutBrief, FanoutRun, FanoutMergeConflictCheck, FanoutMergeResult } from "../src/shared/fanout";
import { createDefaultFanoutLanes } from "../src/shared/fanout";
import { IPC, type FanoutMergeRequest, type HerdrDesktopBridge, type StopRunGuard } from "../src/shared/ipc-contract";
import { stopBindingOf } from "../src/shared/agent-stop";
import { matchPrompt } from "../src/shared/prompt/matcher";
import { promptEpisode, type PanePrompt } from "../src/shared/prompt/view";
import type { NewAgentProgress } from "../src/shared/new-agent";
import { defaultSettingsPreferences, saveSettingsPreferences, settingsPreferencesStorageKey } from "../src/shared/settings";
import { HookHost, elements, find } from "./support/fake-hooks";
import { machine, mainPane, MemoryStorage, one, page, settle, text, unmountPanes } from "./support/manage-page";
import { F } from "./support/prompt-fixtures";

const ipc = vi.hoisted(() => ({
  handlers: new Map<string, (...args: unknown[]) => unknown>(),
  expose: vi.fn(), invoke: vi.fn(),
}));
vi.mock("electron", () => ({
  ipcMain: { handle: (channel: string, fn: (...args: unknown[]) => unknown) => ipc.handlers.set(channel, fn), on: vi.fn() },
  contextBridge: { exposeInMainWorld: ipc.expose }, ipcRenderer: { invoke: ipc.invoke, on: vi.fn() },
}));
vi.mock("react", async original => {
  const actual = await original<typeof import("react")>();
  const { fakeReact } = await import("./support/fake-hooks");
  return { ...actual, ...fakeReact, default: { ...actual, ...fakeReact } };
});
vi.mock("../src/main/fanout-service", () => ({
  preflightFanoutRepo: vi.fn(), createFanoutWorktrees: vi.fn(), inspectFanoutLanes: vi.fn(),
  checkLocalMergePlan: vi.fn(), executeLocalMergeBack: vi.fn(), readFanoutLanePatch: vi.fn(), execGit: vi.fn(),
}));

const git = await import("../src/main/fanout-service");
const { APP_ORIGIN } = await import("../src/main/protocol");
const { registerIpc } = await import("../src/main/ipc");
const { escapeOwners, keyOwners } = await import("../src/renderer/components/escape-owners");
await import("../src/preload/preload");
const preload = ipc.expose.mock.calls[0]![1] as HerdrDesktopBridge;
const channels = ["fanoutPreflight", "fanoutCreate", "fanoutInspect", "fanoutCheckMerge", "fanoutMergeBack"] as const;
const bridge = Object.fromEntries(channels.map(key => [key, preload[key]]));
const repoPath = "/Users/r/code/app";
const hostId = "host";
const runId = "test-run";
const baseSha = "a".repeat(40);
const prefs = { ...defaultSettingsPreferences, worktreeFanoutEnabled: true, worktreeCleanupAfterMerge: false };
const local = machine(undefined, { kind: "local", name: "This Mac" });
const remote = machine(undefined, { id: "ssh" });
const brief: FanoutBrief = {
  title: "Retry", prompt: "Retry", repoPath, repoName: "app", hostId, baseBranch: "main",
  branchPrefix: prefs.worktreeBranchPrefix, worktreeFolderPattern: prefs.worktreeFolderPattern,
  lanes: createDefaultFanoutLanes(3),
};
const runFor = (draft: FanoutBrief): FanoutRun => ({
  id: runId, step: 2, brief: draft, slug: "retry", baseSha, createdAt: "2026-01-01", mergedBranches: [], cleanupAfterMerge: false,
  lanes: draft.lanes.map(lane => ({
    ...lane, status: "starting", startedAt: "2026-01-01", testStatus: "none", changedFiles: 0, addedLines: 0, deletedLines: 0,
    headSha: lane.reportOnly ? undefined : baseSha, branch: lane.reportOnly ? "" : "fanout/retry/" + lane.branchSuffix,
    worktreePath: lane.reportOnly ? repoPath : "/Users/r/code/app-worktrees/retry/" + lane.branchSuffix,
  })),
});
const selection = (run: FanoutRun): FanoutMergeRequest => ({
  hostId, runId, selectionGeneration: 2, baseSha,
  targets: run.lanes.filter(l => !l.reportOnly).map(l => ({
    laneId: l.id, branch: l.branch, worktreePath: l.worktreePath, headSha: l.headSha!,
  })),
});
let storage: MemoryStorage;
const sender = { executeJavaScriptInIsolatedWorld: vi.fn(async () => storage.getItem(settingsPreferencesStorageKey)) };
const event = { senderFrame: { url: APP_ORIGIN }, sender };
const cleanups: (() => void)[] = [];
beforeEach(() => {
  storage = new MemoryStorage();
  saveSettingsPreferences(storage, prefs);
  registerIpc({ hosts: { list: () => [local, remote] } } as never);
  ipc.invoke.mockImplementation((key: string, ...args: unknown[]) => ipc.handlers.get(key)!(event, ...args));
  vi.mocked(git.preflightFanoutRepo).mockImplementation(async requestedRepoPath => ({
    ok: true, requestedRepoPath, hostId, baseSha, baseBranch: "main", isClean: true,
    isGitRepo: true, gitSupported: true, gitVersion: null, dirtyFiles: [], error: null,
  }));
  vi.mocked(git.createFanoutWorktrees).mockImplementation(async draft => runFor(draft));
  vi.mocked(git.inspectFanoutLanes).mockImplementation(async run => ({
    ...run, lanes: run.lanes.map(l => l.reportOnly ? l : { ...l, addedLines: 8, headSha: String(l.index + 1).repeat(40) }),
  }));
  vi.mocked(git.checkLocalMergePlan).mockImplementation(async (path, baseBranch, targets, binding) => ({
    ...binding, ok: true, kind: "clean", repoPath: path, baseBranch, baseSha, checkedAt: "now",
    branches: targets.map(t => typeof t === "string" ? t : t.branch), pinnedBranches: targets,
    summary: "Clean", conflictingBranch: null, conflictingFiles: [], error: null,
  } as FanoutMergeConflictCheck));
  vi.mocked(git.executeLocalMergeBack).mockImplementation(async (path, baseBranch, targets): Promise<FanoutMergeResult> => ({
    runId, repoPath: path, baseBranch, ok: true, mergedBranches: targets.map(t => typeof t === "string" ? t : t.branch),
    removedWorktrees: [], removedBranches: [], cleanupFailures: [], conflictingBranch: null, conflictingFiles: [], error: null,
  }));
});
afterEach(() => {
  unmountPanes();
  for (const clean of cleanups.splice(0).reverse()) clean();
  escapeOwners.reset();
  keyOwners.reset();
  vi.unstubAllGlobals();
  vi.clearAllMocks();
});

it("exposes only the five typed operations and rejects disabled, remote, unknown and malformed requests before git", async () => {
  expect(Object.keys(preload).filter(k => k.startsWith("fanout"))).toEqual(channels);
  expect([...ipc.handlers.keys()].filter(k => k.includes("fanout"))).toEqual(channels.map(k => IPC[k]));
  // pushWatcher is the phone's notices (push-watcher.ts), no git push.
  expect(Object.keys(preload).filter(k => /push|execGit/i.test(k))).toEqual(["pushWatcher"]);
  const req = selection(runFor(brief));
  const requests = [{ hostId, repoPath }, brief, { hostId, runId }, req, { ...req, cleanupAfterMerge: true }];
  for (const [index, key] of channels.entries()) {
    const invoke = ipc.handlers.get(IPC[key])!;
    const body = requests[index]!;
    saveSettingsPreferences(storage, defaultSettingsPreferences);
    await expect(invoke(event, body)).rejects.toThrow(/disabled/);
    saveSettingsPreferences(storage, prefs);
    for (const bad of [null, [], { ...body, hostId: "ssh" }, { ...body, hostId: "other" }, { ...body, hostId: "" }, { ...body, push: true }]) {
      await expect(invoke(event, bad)).rejects.toThrow();
    }
    await expect(invoke(event, body, "push")).rejects.toThrow();
  }
  for (const path of ["", "/a/../b", "ssh://host/project", "/a\nb", 12]) {
    await expect(ipc.invoke(IPC.fanoutPreflight, { hostId, repoPath: path })).rejects.toThrow();
  }
  for (const change of [
    { title: "" }, { prompt: 3 }, { baseBranch: "-bad" }, { baseBranch: "main..evil" }, { branchPrefix: "bad/" },
    { branchPrefix: "-bad/" }, { worktreeFolderPattern: "../../{repo}" }, { lanes: [] }, { lanes: [null, null] },
    ...[{ branchSuffix: "a/b" }, { instruction: " " }, { agentKind: "shell" }, { reportOnly: 1 }, { id: "lane-2" }]
      .map(fields => ({ lanes: [{ ...brief.lanes[0], ...fields }, ...brief.lanes.slice(1)] })),
  ]) await expect(ipc.invoke(IPC.fanoutCreate, { ...brief, ...change })).rejects.toThrow();
  for (const fn of Object.values(git)) expect(fn).not.toHaveBeenCalled();
});

it("binds inspection and single-use scratch checks to a window, run, generation, ordered paths and exact commit IDs", async () => {
  await preload.fanoutCreate(brief);
  const inspect = { hostId, runId };
  const other = { ...event, sender: { ...sender } };
  await expect(ipc.handlers.get(IPC.fanoutInspect)!(other, inspect)).rejects.toThrow(/Unknown/);
  const run = await preload.fanoutInspect(inspect);
  const req = selection(run);
  const merge = { ...req, cleanupAfterMerge: true };
  await expect(preload.fanoutMergeBack(merge)).rejects.toThrow(/Check/);
  for (const changed of [
    { runId: "other" }, { selectionGeneration: -1 }, { selectionGeneration: "0" }, { baseSha: "f".repeat(40) },
    { targets: [] }, { targets: [req.targets[0], req.targets[0]] },
    ...[{ branch: "elsewhere" }, { headSha: "" }, { headSha: baseSha }, { worktreePath: "/other" }, { laneId: "lane-3" }]
      .map(fields => ({ targets: [{ ...req.targets[0], ...fields }] })),
  ]) await expect(ipc.invoke(IPC.fanoutCheckMerge, { ...req, ...changed })).rejects.toThrow();
  expect(git.checkLocalMergePlan).not.toHaveBeenCalled();
  for (const change of [{ selectionGeneration: 3 }, { targets: [...merge.targets].reverse() }, { cleanupAfterMerge: 1 }]) {
    await preload.fanoutCheckMerge(req);
    await expect(ipc.invoke(IPC.fanoutMergeBack, { ...merge, ...change })).rejects.toThrow();
  }
  expect(git.executeLocalMergeBack).not.toHaveBeenCalled();
  const check = await preload.fanoutCheckMerge(req);
  await preload.fanoutMergeBack(merge);
  expect(git.executeLocalMergeBack).toHaveBeenCalledWith(repoPath, "main", req.targets, true, {
    runId, selectionGeneration: 2, verifiedCheck: check, requireCleanLaneWorktrees: true,
  });
  await expect(preload.fanoutMergeBack(merge)).rejects.toThrow();
  expect(git.executeLocalMergeBack).toHaveBeenCalledOnce();
});

type WindowFixture = Awaited<ReturnType<typeof page>>;
async function openWindow(extra: Record<string, unknown> = {}) {
  const win = await page({ hosts: [local, remote], storage, bridge: { ...bridge, ...extra } });
  cleanups.push(win.unmount);
  win.select("w1:p3");
  return win;
}
function mount(win: WindowFixture, name: string) {
  const node = () => one(win.app.tree, name)!;
  const view = new HookHost(node().type as (props: object) => unknown, node().props);
  view.render();
  cleanups.push(() => view.unmount());
  return () => view.render(node().props);
}
type Element = ReturnType<typeof elements>[number];
function click(el: Element) {
  expect(el.props.disabled).not.toBe(true);
  (el.props.onClick as (event: object) => void)({ stopPropagation: vi.fn() });
}
function change(el: Element, value: string) {
  (el.props.onChange as (event: object) => void)({ target: { value } });
}
const button = (tree: unknown, label: string) => elements(tree).find(el => el.type === "button" && (text(el).trim().startsWith(label) || el.props["aria-label"] === label))!;
function command(win: WindowFixture) {
  (win.sidebar().onOpenPalette as () => void)();
  const palette = mount(win, "CommandPalette");
  change(find(palette(), "input")!, "> Fan-Out Brief");
  return elements(palette()).find(el => el.props["data-cp-action"] === "fanout-brief");
}
function launcher(win: WindowFixture, host = hostId) {
  (win.sidebar().onNewAgent as (wanted: object) => void)({ hostId: host, workspaceId: "w1" });
  return mount(win, "NewAgentDialog");
}
it("keeps the default launcher, sidebar, pane and command list free of fan-out actions", async () => {
  storage = new MemoryStorage();
  const win = await openWindow();
  const pane = await mainPane(win.main()!);
  const sidebar = mount(win, "Sidebar");
  const dialog = launcher(win);
  for (const tree of [pane.tree, sidebar(), dialog(), win.app.tree]) {
    expect(text(tree)).not.toMatch(/fan[ -]?out/i);
    expect(one(tree, "FanoutRunStrip")).toBeUndefined();
    expect(one(tree, "FanoutFlow")).toBeUndefined();
    expect(button(tree, "Fan out")).toBeUndefined();
  }
  expect(command(win)).toBeUndefined();
  expect(ipc.invoke).not.toHaveBeenCalled();
});

it("seeds the chosen local folder and agent, disables the SSH action and contains Escape", async () => {
  const win = await openWindow();
  const dialog = launcher(win, "ssh");
  expect(button(dialog(), "Fan out").props).toMatchObject({ disabled: true, title: expect.stringContaining("This Mac") });
  const shortcut = () => (find(dialog(), "div", "dlg na na-v3")!.props.onKeyDown as (event: object) => void)({
    key: "Enter", metaKey: true, shiftKey: true, nativeEvent: {}, preventDefault: vi.fn(),
  });
  shortcut();
  expect(one(win.app.tree, "FanoutFlow")).toBeUndefined();
  change(find(dialog(), "select")!, "host|w1");
  expect(button(dialog(), "Fan out").props.disabled).toBe(false);
  shortcut();
  await settle();
  const flow = one(win.app.tree, "FanoutFlow")!;
  expect(flow.props.step).toBe(1);
  expect((flow.props.brief as FanoutBrief).lanes[0]?.agentKind).toBe("claude");
  expect(git.preflightFanoutRepo).toHaveBeenCalledWith(repoPath, undefined, { hostId });
  const sidebar = mount(win, "Sidebar");
  expect(find(sidebar(), "aside")!.props.inert).toBe(true);
  expect(win.key({ key: "Escape" })).toBe(true);
  expect(one(win.app.tree, "FanoutFlow")).toBeUndefined();
  expect(find(sidebar(), "aside")!.props.inert).toBe(false);
  expect(git.createFanoutWorktrees).not.toHaveBeenCalled();
});

function snapshot(statuses: string[], folders: string[]) {
  const panes = statuses.map((status, i) => ({
    id: "w1:p" + (10 + i), tab: "w1:t" + (10 + i), agent: brief.lanes[i]!.agentKind, status,
  }));
  const host = machine(panes, { kind: "local", name: "This Mac" });
  return { ...host, topology: { ...host.topology!, panes: host.topology!.panes.map((p, i) => ({ ...p, cwd: folders[i]! })) } };
}

async function launch(wrongFolder = false) {
  const folders = runFor(brief).lanes.map(l => l.worktreePath);
  if (wrongFolder) folders[0] = repoPath;
  const sendToPane = vi.fn().mockResolvedValue({ check: null });
  const stopAgent = vi.fn().mockResolvedValue(null);
  const terminalInput = vi.fn();
  const copyText = vi.fn();
  const newAgent = vi.fn(async (_host: string, req: { kind: string }) => {
    const index = brief.lanes.findIndex(l => l.agentKind === req.kind);
    return {
      paneId: "w1:p" + (10 + index), tabId: "w1:t" + (10 + index), kind: req.kind, start: { type: "herdr" }, summary: null,
    };
  });
  const win = await openWindow({ newAgent, sendToPane, stopAgent, terminalInput, copyText });
  const action = command(win)!;
  expect(text(action)).toContain("Fan-Out Brief...");
  click(action);
  await settle();
  const flow = mount(win, "FanoutFlow");
  expect(button(flow(), "Start 3 agents").props.disabled).toBe(true);
  change(find(flow(), "textarea")!, "Retry\nMake retries bounded.");
  const update = (...statuses: string[]) => win.hosts([snapshot(statuses, folders)]);
  click(button(flow(), "Start 3 agents"));
  update("idle", "idle", "idle");
  await settle();
  expect(one(win.app.tree, "FanoutFlow")).toBeUndefined();
  const strip = mount(win, "FanoutRunStrip");
  return { win, strip, update, folders, newAgent, sendToPane, stopAgent, terminalInput, copyText };
}

it("launches and binds the three real pane requests, follows status, switches lanes, stops only working agents and merges locally", async () => {
  const { win, strip, update, folders, newAgent, sendToPane, stopAgent, terminalInput, copyText } = await launch();
  expect(git.createFanoutWorktrees).toHaveBeenCalledWith(expect.objectContaining({ title: "Retry", repoPath, hostId, baseBranch: "main" }), { cleanupAfterMerge: false });
  expect(newAgent).toHaveBeenCalledTimes(3);
  expect(sendToPane).toHaveBeenCalledTimes(3);
  for (const [i, lane] of brief.lanes.entries()) {
    expect(newAgent).toHaveBeenCalledWith(hostId, { kind: lane.agentKind, folder: folders[i], workspaceId: "w1" }, expect.any(String));
    const sent = sendToPane.mock.calls.find(c => c[1] === "w1:p" + (10 + i))!;
    expect(sent[2]).toContain("Retry\nMake retries bounded.");
    expect(sent[2]).toContain(lane.instruction);
    expect(sent[3]).toMatchObject({ terminalID: "term" + i, isAgent: true, kind: lane.agentKind, atPromptOnly: true });
    if (lane.reportOnly) {
      expect(folders[i]).toBe(repoPath);
      expect(sent[2]).toContain("Do not edit files");
    }
  }
  expect(win.selectedKey()).toBe("host/w1:p10");
  update("working", "blocked", "done");
  await settle();
  const cards = () => elements(strip()).filter(e => e.props.role === "tab");
  expect(cards().map(e => e.props["data-status"])).toEqual(["working", "needs_you", "ready"]);
  expect(text(cards()[0])).toContain("+8");
  expect(git.inspectFanoutLanes).toHaveBeenCalledOnce();
  click(button(strip(), "Stop all"));
  expect(stopAgent).toHaveBeenCalledExactlyOnceWith(
    hostId,
    "w1:p10",
    expect.objectContaining({ terminalID: "term0", episode: expect.objectContaining({ status: "working" }) }),
    expect.objectContaining({
      connection: 3,
      terminalID: "term0",
      kind: "codex",
      session: null,
      episode: { status: "working", seq: null, since: null },
    }),
  );
  click(button(cards()[1], "Review"));
  expect(win.selectedKey()).toBe("host/w1:p11");
  expect(win.main()!.tab).toBe("changes");
  click(button(cards()[1], "Chat"));
  expect(win.main()!.tab).toBe("chat");
  click(button(cards()[2], "Report"));
  expect(win.selectedKey()).toBe("host/w1:p12");
  expect(win.main()!.tab).toBe("chat");
  expect(win.key({ key: "™", code: "Digit2", altKey: true, target: null })).toBe(true);
  expect(win.selectedKey()).toBe("host/w1:p11");
  const sidebar = mount(win, "Sidebar");
  click(elements(sidebar()).find(e => e.props["data-fanout-group"] === runId)!);
  expect(win.selectedKey()).toBe("host/w1:p10");
  update("done", "idle", "done");
  await settle();
  click(button(strip(), "Merge back"));
  await settle();
  expect(git.inspectFanoutLanes).toHaveBeenCalledTimes(3);
  const merge = mount(win, "FanoutFlow");
  expect(find(sidebar(), "aside")!.props.inert).toBe(true);
  expect(button(merge(), "Push...").props.disabled).toBe(true);
  expect(button(merge(), "Merge 2 branches").props.disabled).toBe(true);
  expect(button(merge(), "Review is report only and cannot be merged").props.disabled).toBe(true);
  click(button(merge(), "Move Tests up"));
  click(button(merge(), "Check conflicts"));
  await settle();
  const ordered = selection(runFor(brief)).targets.map((t, i) => ({ ...t, headSha: String(i + 1).repeat(40) })).reverse();
  const binding = { runId, selectionGeneration: 1, requireCleanLaneWorktrees: true };
  expect(git.checkLocalMergePlan).toHaveBeenCalledWith(repoPath, "main", ordered, binding);
  click(button(merge(), "Include Tests in merge"));
  click(button(merge(), "Include Tests in merge"));
  expect(button(merge(), "Merge 2 branches").props.disabled).toBe(true);
  click(button(merge(), "Check conflicts"));
  await settle();
  click(button(merge(), "Remove worktrees and branches after merge"));
  click(button(merge(), "Merge 2 branches"));
  await settle();
  expect(git.executeLocalMergeBack).toHaveBeenCalledExactlyOnceWith(repoPath, "main", ordered, true, {
    runId, selectionGeneration: 3, verifiedCheck: expect.objectContaining({ baseSha, pinnedBranches: ordered, runId, selectionGeneration: 3 }),
    requireCleanLaneWorktrees: true,
  });
  expect(text(merge())).toContain("Nothing was pushed");
  click(button(merge(), "Push..."));
  expect(win.toast()).toContain("run git push yourself in " + repoPath);
  expect(find(sidebar(), "aside")!.props.inert).toBe(false);
  expect(one(win.app.tree, "FanoutRunStrip")).toBeUndefined();
  expect(terminalInput).not.toHaveBeenCalled();
  expect(sendToPane).toHaveBeenCalledTimes(3);
  expect(git.execGit).not.toHaveBeenCalled();
  expect(copyText).not.toHaveBeenCalled();
});

it("retains a failed lane without sending into the wrong folder and hides an active run immediately on opt-out", async () => {
  const { win, strip, update, sendToPane } = await launch(true);
  expect(sendToPane).toHaveBeenCalledTimes(2);
  expect(sendToPane.mock.calls.every(call => call[1] !== "w1:p10")).toBe(true);
  expect(text(strip())).toContain("1 error");
  saveSettingsPreferences(storage, defaultSettingsPreferences);
  update("working", "working", "working");
  expect(one(win.app.tree, "FanoutRunStrip")).toBeUndefined();
  expect(win.sidebar().fanoutGroups).toEqual([]);
  expect(command(win)).toBeUndefined();
});

it("restricts patch copying to inspected lane commits and keeps unmerged worktrees available after partial cleanup", async () => {
  await preload.fanoutCreate(brief);
  const inspect = { hostId, runId };
  const run = await preload.fanoutInspect(inspect);
  for (const patchLaneId of ["lane-3", "", 1, "other"]) {
    await expect(ipc.invoke(IPC.fanoutInspect, { ...inspect, patchLaneId })).rejects.toThrow();
  }
  expect(git.readFanoutLanePatch).not.toHaveBeenCalled();
  vi.mocked(git.readFanoutLanePatch).mockResolvedValueOnce("fixture patch");
  expect((await preload.fanoutInspect({ ...inspect, patchLaneId: "lane-1" })).patch).toBe("fixture patch");
  expect(git.readFanoutLanePatch).toHaveBeenCalledExactlyOnceWith(repoPath, baseSha, "1".repeat(40));
  const req = selection(run);
  const firstOnly = { ...req, targets: req.targets.slice(0, 1) };
  await preload.fanoutCheckMerge(firstOnly);
  await preload.fanoutMergeBack({ ...firstOnly, cleanupAfterMerge: true });
  const remaining = await preload.fanoutInspect(inspect);
  expect(remaining.lanes.map(l => l.id)).toEqual(["lane-2", "lane-3"]);
  await expect(preload.fanoutCheckMerge(firstOnly)).rejects.toThrow();
  await expect(preload.fanoutCheckMerge(selection(remaining))).resolves.toMatchObject({ ok: true });
});

it("refuses a replaced pane and keeps a failed inspection from unlocking stale merge controls", async () => {
  const { win, strip, folders, stopAgent } = await launch();
  const host = snapshot(["working", "working", "done"], folders);
  win.hosts([{ ...host, topology: { ...host.topology!, panes: host.topology!.panes.map((p, i) => i === 1 ? { ...p, terminalID: "replacement" } : p) } }]);
  await settle();
  expect(text(strip())).toContain("1 stopped");
  click(button(strip(), "Stop all"));
  expect(stopAgent).toHaveBeenCalledOnce();
  expect(stopAgent.mock.calls[0]![1]).toBe("w1:p10");
  vi.mocked(git.inspectFanoutLanes).mockRejectedValueOnce(new Error("Worktree unavailable"));
  click(button(strip(), "Merge back"));
  await settle();
  const merge = mount(win, "FanoutFlow");
  expect(text(win.app.tree)).toContain("Worktree unavailable");
  expect(button(merge(), "Check conflicts")).toBeUndefined();
  expect(button(merge(), "Push...").props.disabled).toBe(true);
  expect(win.key({ key: "Escape" })).toBe(true);
  expect(one(win.app.tree, "FanoutFlow")).toBeUndefined();
  expect(stopAgent).toHaveBeenCalledOnce();
});

it("H1: never lets Cmd+Shift+Enter approve a covered prompt while NewAgentDialog is open on local or SSH", async () => {
  const blockedLocal = machine(
    [
      { id: "w1:p1", tab: "w1:t1", agent: "claude", status: "working" },
      { id: "w1:p3", tab: "w1:t2", agent: "claude", status: "blocked" },
    ],
    { kind: "local", name: "This Mac" },
  );
  const pane = blockedLocal.topology!.panes.find(p => p.paneID === "w1:p3")!;
  const agent = blockedLocal.topology!.agents.find(a => a.paneID === "w1:p3")!;
  const prompt: PanePrompt = {
    hostId,
    paneId: "w1:p3",
    episode: promptEpisode(pane, agent),
    incarnation: blockedLocal.incarnation!,
    connection: blockedLocal.connection!,
    epoch: blockedLocal.epoch!,
    reading: matchPrompt(F.claudeBash, "w1:p3", "claude"),
    quiet: false,
    cleared: false,
  };
  const answerPrompt = vi.fn().mockResolvedValue({ type: "sent", label: "Yes" });
  const sendToPane = vi.fn().mockResolvedValue({ check: null });
  const win = await page({
    hosts: [blockedLocal, remote],
    storage,
    bridge: {
      ...bridge,
      listPrompts: async () => [prompt],
      onPromptsChanged: () => () => undefined,
      answerPrompt,
      sendToPane,
    },
  });
  cleanups.push(win.unmount);
  win.select("w1:p3");
  await settle();

  // Open NewAgentDialog on remote SSH (Fan out disabled) and dispatch Cmd+Shift+Enter on window capture.
  const sshDialog = launcher(win, "ssh");
  expect(button(sshDialog(), "Fan out").props.disabled).toBe(true);
  expect(win.key({ key: "Enter", metaKey: true, shiftKey: true })).toBe(false);
  expect(answerPrompt).not.toHaveBeenCalled();
  expect(sendToPane).not.toHaveBeenCalled();
  expect(one(win.app.tree, "FanoutFlow")).toBeUndefined();

  // Switch to local This Mac (Fan out enabled) and dispatch Cmd+Shift+Enter: still zero approvals/sends.
  change(find(sshDialog(), "select")!, "host|w1");
  expect(button(sshDialog(), "Fan out").props.disabled).toBe(false);
  expect(win.key({ key: "Enter", metaKey: true, shiftKey: true })).toBe(false);
  expect(answerPrompt).not.toHaveBeenCalled();
  expect(sendToPane).not.toHaveBeenCalled();
});

it("H2: withholds the brief and hides the strip on replacement terminal, empty terminalId, or wrong tab", async () => {
  const folders = runFor(brief).lanes.map(l => l.worktreePath);
  const progressListeners = new Set<(event: NewAgentProgress) => void>();
  const sendToPane = vi.fn().mockResolvedValue({ check: null });
  const stopAgent = vi.fn().mockResolvedValue(null);
  const onNewAgentProgress = (listener: (event: NewAgentProgress) => void) => {
    progressListeners.add(listener);
    return () => {
      progressListeners.delete(listener);
    };
  };

  // Case 1: Progress announces terminal created0 for lane 0, then snapshot supplies replacement before newAgent resolves.
  // Case 2: Lane 1 has empty terminalID "".
  // Case 3: Lane 2 has mismatched tabId (w1:t99 vs live w1:t12).
  let winRef: WindowFixture | null = null;
  const newAgent = vi.fn(async (_host: string, req: { kind: string; folder: string | null }, startId?: string) => {
    const index = brief.lanes.findIndex(l => l.agentKind === req.kind);
    const paneId = "w1:p" + (10 + index);
    const tabId = index === 2 ? "w1:t99" : "w1:t" + (10 + index);
    if (index === 0 && startId) {
      for (const listener of progressListeners) {
        listener({
          startId,
          type: "pane",
          paneId,
          tabId: "w1:t10",
          tab: { tabID: "w1:t10", workspaceID: "w1", number: 10, label: "claude", focused: true, paneCount: 1, agentStatus: "idle" },
          pane: { paneID: paneId, terminalID: "created0", workspaceID: "w1", tabID: "w1:t10", focused: true, cwd: folders[0]!, agentStatus: "idle", revision: 1 },
        });
      }
      const replacedHost = snapshot(["idle", "idle", "idle"], folders);
      winRef!.hosts([{
        ...replacedHost,
        topology: {
          ...replacedHost.topology!,
          panes: replacedHost.topology!.panes.map((p, i) =>
            i === 0 ? { ...p, terminalID: "replacement" } : i === 1 ? { ...p, terminalID: "" } : p,
          ),
        },
      }]);
    }
    return { paneId, tabId, name: req.kind, kind: req.kind, start: { type: "herdr" as const }, summary: null };
  });

  const win = await openWindow({ newAgent, onNewAgentProgress, sendToPane, stopAgent });
  winRef = win;
  click(command(win)!);
  await settle();
  const flow = mount(win, "FanoutFlow");
  change(find(flow(), "textarea")!, "Retry\nCheck start identity.");
  click(button(flow(), "Start 3 agents"));
  await settle();

  // All 3 briefs MUST be withheld.
  expect(sendToPane).not.toHaveBeenCalled();
  // Even when selecting each of the 3 panes, FanoutRunStrip MUST NOT show over any of them.
  for (const pid of ["w1:p10", "w1:p11", "w1:p12"]) {
    win.select(pid);
    expect(one(win.app.tree, "FanoutRunStrip")).toBeUndefined();
  }
  // Clicking the sidebar group opens the Merge back sheet (with errors), NEVER adopting bare paneIds for navigation.
  win.select("w1:p3");
  const sidebar = mount(win, "Sidebar");
  click(elements(sidebar()).find(e => e.props["data-fanout-group"] === runId)!);
  await settle();
  expect(win.selectedKey()).toBe("host/w1:p3");
  expect(one(win.app.tree, "FanoutFlow")?.props.step).toBe(3);
  expect(stopAgent).not.toHaveBeenCalled();
});

it("H3: enforces run-bound guard in main for bulk Stop all while preserving ordinary manual Stop semantics", async () => {
  const agentKeys = vi.fn().mockResolvedValue(undefined);
  let liveState: {
    connection: number | null;
    incarnation: number;
    epoch: number | null;
    arrival: number;
    terminalID: string;
    kind: string;
    session: string | null;
    status: string;
    inputPending: boolean;
    seq?: number;
    since?: number;
  } = {
    connection: 3,
    incarnation: 2,
    epoch: 5,
    arrival: 7,
    terminalID: "term0",
    kind: "codex",
    session: "sess-codex-1",
    status: "working",
    inputPending: false,
    seq: 4,
    since: 1000,
  };
  const liveHosts = {
    list: () => [local, remote],
    backend: (id: string) => (id === hostId ? { agentKeys } : null),
    name: () => "This Mac",
    connection: () => liveState.connection,
    connectionIdentity: () => ({ incarnation: liveState.incarnation, epoch: liveState.epoch }),
    run: () => (liveState.connection === null ? null : { connection: liveState.connection, arrival: liveState.arrival }),
    pane: (_h: string, p: string) =>
      p === "w1:p10"
        ? { paneID: "w1:p10", terminalID: liveState.terminalID, workspaceID: "w1", tabID: "w1:t10", focused: true, agent: liveState.kind, agentStatus: liveState.status, revision: 1 }
        : null,
    agent: (_h: string, p: string) =>
      p === "w1:p10"
        ? {
            paneID: "w1:p10",
            agent: liveState.kind,
            agentStatus: liveState.status,
            inputPending: liveState.inputPending,
            stateChangeSeq: liveState.seq,
            statusSinceUnixMs: liveState.since,
            ...(liveState.session === null ? {} : { agentSession: { source: "herdr", agent: liveState.kind, kind: "id", value: liveState.session } }),
          }
        : null,
    refresh: vi.fn().mockResolvedValue(undefined),
  };
  registerIpc({ hosts: liveHosts } as never);

  const codexHost = machine([{ id: "w1:p10", tab: "w1:t10", agent: "codex", status: "working" }], { kind: "local", name: "This Mac" });
  const codexBinding = {
    ...stopBindingOf(codexHost, "w1:p10", "Codex"),
    session: "sess-codex-1",
    episode: { status: "working", seq: "4", since: "1000" },
  };
  const guard: StopRunGuard = {
    connection: 3,
    run: { connection: 3, arrival: 7 },
    terminalID: "term0",
    kind: "codex",
    session: "sess-codex-1",
    episode: { status: "working", seq: "4", since: "1000" },
  };

  // Exact bound working Codex run sends one Escape.
  expect(await preload.stopAgent(hostId, "w1:p10", codexBinding, guard)).toBeNull();
  expect(agentKeys).toHaveBeenCalledExactlyOnceWith("w1:p10", ["Escape"]);
  agentKeys.mockClear();

  // Live pane replaced on same terminal by blocked Claude: bulk Stop all MUST send zero keys.
  liveState = { ...liveState, kind: "claude", session: "sess-claude-2", status: "blocked", inputPending: true };
  expect(await preload.stopAgent(hostId, "w1:p10", codexBinding, guard)).toBeNull();
  expect(agentKeys).not.toHaveBeenCalled();

  // Ordinary manual single-pane Stop (3 args, no guard) preserves plain-Esc semantics on the same terminal.
  expect(await preload.stopAgent(hostId, "w1:p10", codexBinding)).toBeNull();
  expect(agentKeys).toHaveBeenCalledExactlyOnceWith("w1:p10", ["Escape"]);
  agentKeys.mockClear();

  // Same agent kind and terminal, but arrival incremented (restarted run), session changed, or idle: MUST skip.
  liveState = { ...liveState, kind: "codex", session: "sess-codex-1", status: "working", inputPending: false, arrival: 8 };
  expect(await preload.stopAgent(hostId, "w1:p10", codexBinding, guard)).toBeNull();
  expect(agentKeys).not.toHaveBeenCalled();

  liveState = { ...liveState, arrival: 7, status: "idle" };
  expect(await preload.stopAgent(hostId, "w1:p10", codexBinding, guard)).toBeNull();
  expect(agentKeys).not.toHaveBeenCalled();

  liveState = { ...liveState, status: "working", session: "sess-codex-other" };
  expect(await preload.stopAgent(hostId, "w1:p10", codexBinding, guard)).toBeNull();
  expect(agentKeys).not.toHaveBeenCalled();

  liveState = { ...liveState, session: "sess-codex-1", connection: 4 };
  expect(await preload.stopAgent(hostId, "w1:p10", codexBinding, guard)).toBeNull();
  expect(agentKeys).not.toHaveBeenCalled();
});

it("H4 & H5 end-to-end with real temp Git repo through IPC: safe merge-base patch after partial merge and dirty-lane rejection preserving the run", async () => {
  const actualGit = await vi.importActual<typeof import("../src/main/fanout-service")>("../src/main/fanout-service");
  vi.mocked(git.preflightFanoutRepo).mockImplementation(actualGit.preflightFanoutRepo);
  vi.mocked(git.createFanoutWorktrees).mockImplementation(actualGit.createFanoutWorktrees);
  vi.mocked(git.inspectFanoutLanes).mockImplementation(actualGit.inspectFanoutLanes);
  vi.mocked(git.checkLocalMergePlan).mockImplementation(actualGit.checkLocalMergePlan);
  vi.mocked(git.executeLocalMergeBack).mockImplementation(actualGit.executeLocalMergeBack);
  vi.mocked(git.readFanoutLanePatch).mockImplementation(actualGit.readFanoutLanePatch);

  const execFileAsync = promisify(execFile);
  const rawGit = (args: readonly string[], cwd: string) =>
    execFileAsync("git", [...args], { cwd, env: actualGit.buildSafeGitEnv(), encoding: "utf8" });

  const parentDir = realpathSync(await mkdtemp(path.join(os.tmpdir(), "adari-w2b-ipc-")));
  cleanups.push(() => { void rm(parentDir, { recursive: true, force: true }); });
  const tempRepo = path.join(parentDir, "demo");
  await rawGit(["init", "-b", "main", "--", tempRepo], parentDir);
  await rawGit(["config", "user.name", "Adari Test"], tempRepo);
  await rawGit(["config", "user.email", "test@adari.local"], tempRepo);
  await writeFile(path.join(tempRepo, "base.txt"), "base\n", "utf8");
  await rawGit(["add", "base.txt"], tempRepo);
  await rawGit(["commit", "-m", "Initial"], tempRepo);

  const realBrief: FanoutBrief = {
    title: "Two lanes",
    prompt: "Add independent files",
    repoPath: tempRepo,
    repoName: "demo",
    hostId,
    baseBranch: "main",
    branchPrefix: prefs.worktreeBranchPrefix,
    worktreeFolderPattern: prefs.worktreeFolderPattern,
    lanes: createDefaultFanoutLanes(2, ["claude", "codex"]),
  };
  const created = await preload.fanoutCreate(realBrief);
  const laneA = created.lanes[0]!;
  const laneB = created.lanes[1]!;

  await writeFile(path.join(laneA.worktreePath, "lane0.txt"), "lane A content\n", "utf8");
  await rawGit(["add", "lane0.txt"], laneA.worktreePath);
  await rawGit(["commit", "-m", "Add lane0"], laneA.worktreePath);

  await writeFile(path.join(laneB.worktreePath, "lane1.txt"), "lane B content\n", "utf8");
  await rawGit(["add", "lane1.txt"], laneB.worktreePath);
  await rawGit(["commit", "-m", "Add lane1"], laneB.worktreePath);

  const inspected1 = await preload.fanoutInspect({ hostId, runId: created.id });
  const targetA = {
    laneId: laneA.id,
    branch: laneA.branch,
    worktreePath: laneA.worktreePath,
    headSha: inspected1.lanes[0]!.headSha!,
  };
  const reqA: FanoutMergeRequest = {
    hostId,
    runId: created.id,
    selectionGeneration: 0,
    baseSha: inspected1.baseSha!,
    targets: [targetA],
  };
  expect((await preload.fanoutCheckMerge(reqA)).ok).toBe(true);
  expect((await preload.fanoutMergeBack({ ...reqA, cleanupAfterMerge: true })).ok).toBe(true);
  expect(existsSync(path.join(tempRepo, "lane0.txt"))).toBe(true);

  // H4: Inspect remaining Lane B and copy patch via IPC -> MUST NOT delete lane0.txt.
  const inspected2 = await preload.fanoutInspect({ hostId, runId: created.id });
  const { patch } = await preload.fanoutInspect({ hostId, runId: created.id, patchLaneId: laneB.id });
  expect(patch).toContain("lane1.txt");
  expect(patch).not.toContain("lane0.txt");
  expect(patch).not.toContain("deleted file mode");

  // H5: Obtain clean check for Lane B, then modify a tracked file in Lane B without committing.
  const targetB = {
    laneId: laneB.id,
    branch: laneB.branch,
    worktreePath: laneB.worktreePath,
    headSha: inspected2.lanes[0]!.headSha!,
  };
  const reqB: FanoutMergeRequest = {
    hostId,
    runId: created.id,
    selectionGeneration: 1,
    baseSha: inspected2.baseSha!,
    targets: [targetB],
  };
  expect((await preload.fanoutCheckMerge(reqB)).ok).toBe(true);

  await writeFile(path.join(laneB.worktreePath, "lane1.txt"), "lane B uncommitted edit\n", "utf8");
  await expect(preload.fanoutMergeBack({ ...reqB, cleanupAfterMerge: true })).rejects.toThrow(/Uncommitted changes/i);

  // Stale check MUST be invalidated and run MUST stay active in main so user can commit and retry.
  await rawGit(["add", "lane1.txt"], laneB.worktreePath);
  await rawGit(["commit", "-m", "Commit late edit"], laneB.worktreePath);
  await expect(preload.fanoutMergeBack({ ...reqB, cleanupAfterMerge: true })).rejects.toThrow(/stale|Check/i);

  const inspected3 = await preload.fanoutInspect({ hostId, runId: created.id });
  const reqBRetry: FanoutMergeRequest = {
    hostId,
    runId: created.id,
    selectionGeneration: 2,
    baseSha: inspected3.baseSha!,
    targets: [{ ...targetB, headSha: inspected3.lanes[0]!.headSha! }],
  };
  expect((await preload.fanoutCheckMerge(reqBRetry)).ok).toBe(true);
  expect((await preload.fanoutMergeBack({ ...reqBRetry, cleanupAfterMerge: true })).ok).toBe(true);
  expect(existsSync(path.join(tempRepo, "lane0.txt"))).toBe(true);
  expect(existsSync(path.join(tempRepo, "lane1.txt"))).toBe(true);
});

it("M1: offers explicit Dismiss run for all-failed and all-report-only runs without deleting worktrees, branches, or panes", async () => {
  // 1. All 3 starts rejected: sidebar group opens Merge back with Dismiss run button; dismissing forgets tracking in UI and main.
  const failingNewAgent = vi.fn().mockRejectedValue(new Error("agent_not_installed"));
  const win1 = await openWindow({ newAgent: failingNewAgent });
  click(command(win1)!);
  await settle();
  const flow1 = mount(win1, "FanoutFlow");
  change(find(flow1(), "textarea")!, "Retry\nAll starts fail.");
  click(button(flow1(), "Start 3 agents"));
  await settle();

  const sidebar1 = mount(win1, "Sidebar");
  expect(elements(sidebar1()).find(e => e.props["data-fanout-dismiss"] === runId)).toBeDefined();
  click(elements(sidebar1()).find(e => e.props["data-fanout-group"] === runId)!);
  await settle();
  const merge1 = mount(win1, "FanoutFlow");
  expect(button(merge1(), "Dismiss run")).toBeDefined();
  click(button(merge1(), "Dismiss run"));
  await settle();

  expect(one(win1.app.tree, "FanoutFlow")).toBeUndefined();
  expect(win1.sidebar().fanoutGroups).toEqual([]);
  expect(git.executeLocalMergeBack).not.toHaveBeenCalled();
  expect(git.checkLocalMergePlan).not.toHaveBeenCalled();
  await expect(preload.fanoutInspect({ hostId, runId })).rejects.toThrow(/Unknown fan-out run/);

  // 2. All 3 report-only finished lanes: Dismiss run clears UI and main tracking without git mutations.
  const reportOnlyBrief: FanoutBrief = {
    ...brief,
    lanes: brief.lanes.map(l => ({ ...l, reportOnly: true })),
  };
  const folders = reportOnlyBrief.lanes.map(() => repoPath);
  const sendToPane = vi.fn().mockResolvedValue({ check: null });
  const newAgentOk = vi.fn(async (_host: string, req: { kind: string }) => {
    const index = reportOnlyBrief.lanes.findIndex(l => l.agentKind === req.kind);
    return { paneId: "w1:p" + (10 + index), tabId: "w1:t" + (10 + index), kind: req.kind, start: { type: "herdr" as const }, summary: null };
  });
  const win2 = await openWindow({ newAgent: newAgentOk, sendToPane });
  click(command(win2)!);
  await settle();
  const flow2 = mount(win2, "FanoutFlow");
  change(find(flow2(), "textarea")!, "Audit\nReport only lanes.");
  for (let i = 1; i <= 2; i += 1) {
    click(button(flow2(), `Report only for lane ${i}`));
  }
  click(button(flow2(), "Start 3 agents"));
  win2.hosts([snapshot(["idle", "idle", "idle"], folders)]);
  await settle();
  win2.hosts([snapshot(["done", "done", "done"], folders)]);
  await settle();

  const sidebar2 = mount(win2, "Sidebar");
  const dismissBtn = elements(sidebar2()).find(e => e.props["data-fanout-dismiss"] === runId);
  expect(dismissBtn).toBeDefined();
  click(dismissBtn!);
  await settle();
  expect(win2.sidebar().fanoutGroups).toEqual([]);
  expect(one(win2.app.tree, "FanoutRunStrip")).toBeUndefined();
  expect(git.executeLocalMergeBack).not.toHaveBeenCalled();
  await expect(preload.fanoutInspect({ hostId, runId })).rejects.toThrow(/Unknown fan-out run/);
});
