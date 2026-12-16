import { readFileSync } from "node:fs";
import { afterEach, expect, it, vi } from "vitest";
import { emptyToolChanges, type AgentChangedFile } from "../src/shared/changes/tools";
import { formatDiffCommentsPrompt, type DiffCommentIndex } from "../src/shared/changes/diff-comments";
import type { ChangesAgentResult } from "../src/shared/ipc-contract";
import { matchPrompt } from "../src/shared/prompt/matcher";
import { defaultUsageDeckPrefs, type UsageDeckSnapshot } from "../src/shared/usage-quota";
import { A } from "./support/prompt-fixtures";
import type { Review } from "../src/renderer/changes/DiffView";
import { HookHost, elements, find } from "./support/fake-hooks";
import { machine, mainPane, one, page, settle, text, unmountPanes } from "./support/manage-page";

vi.mock("react", async original => {
  const actual = await original<typeof import("react")>();
  const { fakeReact } = await import("./support/fake-hooks");
  return { ...actual, ...fakeReact, default: { ...actual, ...fakeReact } };
});

const { NeedsCard } = await import("../src/renderer/chat/NeedsCard");
const { needsCards } = await import("../src/renderer/chat/needs-card-store");
const { ChangesView, ReviewTray } = await import("../src/renderer/changes/ChangesView");
const { Composer } = await import("../src/renderer/components/MainPane");
const { Sidebar, isPrimaryAccountQuotaWindow, selectSidebarFooterUsage } = await import("../src/renderer/components/Sidebar");
const { pendingMessages } = await import("../src/renderer/chat/chat-state");
const { composerDrafts } = await import("../src/renderer/components/composer-drafts");

const cleanups: (() => void)[] = [];
afterEach(() => {
  unmountPanes();
  for (const clean of cleanups.splice(0).reverse()) clean();
  pendingMessages.clear();
  needsCards.receive([]);
  composerDrafts.clear();
  vi.unstubAllGlobals();
});

function mount(component: (props: never) => unknown, props: object) {
  const view = new HookHost(component as (props: object) => unknown, props);
  view.render();
  cleanups.push(() => view.unmount());
  return view;
}

const paneId = "w1:p3";
const paneKey = "host/" + paneId;
const path = "/repo/index.ts";
const file: AgentChangedFile = {
  path, added: 1, removed: 0, edits: [{
    path, added: 1, removed: 0, callId: "c1", turnId: "t1", turnNumber: 1, turnMessage: "edit",
    time: null, tool: "Edit", lines: [{ kind: "added", text: "const n = 2;" }], moreLines: 0,
  }],
};
const changes: ChangesAgentResult = {
  hostId: "host", paneId, kind: "claude", folder: "/repo", online: true, sharing: [],
  commitsSince: null, sinceKnown: true, commits: { kind: "idle" },
  git: { kind: "read", read: { kind: "repository", status: { top: "/repo", head: { kind: "unknown" }, files: [], cut: false } } },
  tools: { kind: "read", changes: { ...emptyToolChanges, session: [file] } },
};

it("sends the preview verbatim, retains an editable review on refusal and opens the same pane's Chat", async () => {
  const sendToPane = vi.fn().mockRejectedValueOnce(new Error("refused")).mockResolvedValue({ check: null });
  const copyText = vi.fn();
  const win = await page({ bridge: { sendToPane, changesAgent: async () => changes, copyText, closeChanges: vi.fn() } });
  cleanups.push(win.unmount);
  win.select(paneId);
  const props = { ...win.main()!, tab: "changes", onTab: vi.fn() };
  const pane = await mainPane(props);
  const wired = one(pane.tree, "ChangesView")!.props;
  expect(wired).toMatchObject({ paneKey, agentName: "Claude" });
  composerDrafts.edit(paneKey, "keep my draft");
  const view = mount(ChangesView, wired);
  await settle();
  const item = () => elements(view.tree).find(e => e.props["data-item"] === "session|" + path)!;
  (item().props.onClick as () => void)();
  const diff = one(view.tree, "DiffView")!.props;
  const review = diff.review as Review;
  const store = review.store;
  cleanups.push(() => store.clearAll());
  store.compose(String(diff.source), diff.index as DiffCommentIndex, 1, 1);
  store.type("Please fix this.\nKeep café intact.");
  const id = store.save()!;
  view.render();
  const tray = mount(ReviewTray, one(view.tree, "ReviewTray")!.props);
  const click = (label: string) => {
    const button = elements(tray.tree).find(e => e.type === "button" && text(e).startsWith(label))!;
    expect(button.props.disabled).not.toBe(true);
    (button.props.onClick as () => void)();
  };
  click("Send 1 comment to Claude");
  await settle();
  expect(store.snapshot().batch.comments[0]?.delivery).toBe("pending");
  expect(pendingMessages.forPane(paneKey)).toHaveLength(0);
  store.edit(id);
  expect(store.snapshot().editor?.draft.text).toContain("café");
  store.type("Keep café intact.\nTry 3 instead.");
  store.save();
  tray.render();
  click("Preview");
  const preview = formatDiffCommentsPrompt(store.snapshot().batch);
  expect(text(find(tray.tree, "pre"))).toBe(preview);
  click("Send 1 comment to Claude");
  await settle();
  expect(sendToPane).toHaveBeenLastCalledWith("host", paneId, preview, expect.objectContaining({
    terminalID: "term2", kind: "claude", isAgent: true,
  }));
  expect(copyText).not.toHaveBeenCalled();
  expect(composerDrafts.get(paneKey).text).toBe("keep my draft");
  expect(pendingMessages.forPane(paneKey)[0]?.text).toBe(preview);
  view.render();
  tray.render();
  expect(item().props["aria-label"]).toContain("1 comment sent");
  expect(store.snapshot().batch.comments[0]?.delivery).toBe("sent");
  click("Open chat");
  expect(props.onTab).toHaveBeenCalledWith("chat");
  pane.render({ ...props, tab: "chat" });
  expect(one(pane.tree, "Composer")).toBeDefined();
});

it("refuses a question or offline machine before writing and lets a working agent accept its own queue", async () => {
  const sendToPane = vi.fn(async () => ({ check: null }));
  const win = await page({ bridge: { sendToPane } });
  cleanups.push(win.unmount);
  win.select("w1:p1");
  const props = { ...win.main()!, tab: "changes" };
  const pane = await mainPane(props);
  const send = () => (one(pane.tree, "ChangesView")!.props.onSendReviewPrompt as (prompt: string) => Promise<boolean>)("review");
  const row = win.main()!.row as object;
  pane.render({ ...props, row: { ...row, status: "blocked" } });
  expect(await send()).toBe(false);
  pane.render({ ...props, host: { ...machine(), state: "offline" } });
  expect(await send()).toBe(false);
  expect(sendToPane).not.toHaveBeenCalled();
  pane.render(props);
  expect(await send()).toBe(true);
  expect(sendToPane).toHaveBeenCalledOnce();
});

it("keeps the covered sidebar inert and updates both Agents and the legacy Updates section", async () => {
  const win = await page({ hosts: [machine(undefined, { updateReady: [paneId] })] });
  cleanups.push(win.unmount);
  const sidebar = mount(Sidebar, win.sidebar());
  const inert = () => find(sidebar.tree, "aside")!.props.inert;
  expect(inert()).toBe(false);
  (win.sidebar().onOpenSettings as () => void)();
  const settings = () => one(win.app.tree, "SettingsPage")!.props;
  sidebar.render(win.sidebar());
  expect(inert()).toBe(true);
  for (const section of ["agents", "updates"]) {
    (settings().onSection as (value: string) => void)(section);
    expect(settings().updateReady).toMatchObject([{ hostId: "host", paneId, kind: "claude" }]);
  }
  win.hosts([machine()]);
  expect(settings().updateReady).toEqual([]);
  (settings().onClose as () => void)();
  sidebar.render(win.sidebar());
  expect(inert()).toBe(false);
});

it("uses a 272px default, yellow waiting actions and a static rail and spinner for reduced motion", async () => {
  const css = (file: string) => readFileSync(new URL("../src/renderer/styles/" + file, import.meta.url), "utf8");
  const sheet = css("sidebar.css");
  expect(css("app.css")).toContain('@import "./sidebar.css"');
  expect(sheet).toMatch(/\.sb\[data-default-width\] \{ width: 272px;/);
  expect(css("tokens.css")).toMatch(/--ny: #f5cb45;/i);
  expect(css("app.css")).toMatch(/\.row \.pill \{[^}]*color: var\(--ny\)/);
  expect(sheet + css("app.css") + css("chat.css")).not.toMatch(/#bba7ff|187,\s*167,\s*255/i);
  expect(sheet).toContain("animation: working-rail 1.8s");
  expect(sheet).toMatch(/prefers-reduced-motion: reduce[^}]*\.row\.work::before[^}]*\.g\.work[^}]*animation: none/);
  const win = await page({ hosts: [machine([{ id: paneId, tab: "w1:t1", agent: "codex", status: "blocked" }])] });
  cleanups.push(win.unmount);
  const sidebar = mount(Sidebar, win.sidebar());
  expect(find(sidebar.tree, "aside")!.props["data-default-width"]).toBe("");
  expect(elements(sidebar.tree).map(e => e.props["data-grouping"]).filter(Boolean)).toEqual(["host", "project", "status"]);
  expect(text(find(sidebar.tree, "button", "sb-waiting"))).toContain("Next⌥⌘↓");
  expect(win.key({ key: "ArrowDown", metaKey: true, altKey: true })).toBe(true);
  expect(win.sidebar().selectedKey).toBe(paneKey);
  for (const [key, tab] of [["3", "changes"], ["2", "terminal"], ["1", "chat"]] as const) {
    expect(win.key({ key, metaKey: true })).toBe(true);
    expect(win.main()!.tab).toBe(tab);
  }
});

it("prepares a custom answer without sending a choice or injecting text into the pane", async () => {
  const copyText = vi.fn();
  const answerPrompt = vi.fn();
  const sendToPane = vi.fn();
  const onShowTerminal = vi.fn();
  const win = await page({
    hosts: [machine([{ id: paneId, tab: "w1:t1", agent: "claude", status: "blocked" }])],
    bridge: { copyText, answerPrompt, sendToPane },
  });
  cleanups.push(win.unmount);
  win.select(paneId);
  const prompt = {
    hostId: "host", paneId, episode: "e1", incarnation: 2, connection: 3, epoch: 5,
    reading: matchPrompt(A.full, paneId, "claude"), quiet: false, cleared: false,
  };
  needsCards.receive([prompt]);
  const card = mount(NeedsCard, { ...win.main(), onShowTerminal });
  expect(text(find(card.tree, "span", "nc-recommended"))).toBe("Recommended");
  expect(win.key({ key: "4", target: null })).toBe(true);
  const input = find(card.tree, "input")!;
  (input.props.onChange as (event: object) => void)({ target: { value: "One more option" } });
  (find(card.tree, "form")!.props.onSubmit as (event: object) => void)({ preventDefault: vi.fn() });
  expect(copyText).toHaveBeenCalledWith("One more option");
  expect(onShowTerminal).toHaveBeenCalledOnce();
  expect(answerPrompt).not.toHaveBeenCalled();
  expect(sendToPane).not.toHaveBeenCalled();
  needsCards.receive([{ ...prompt, episode: "e2" }]);
  expect(find(card.tree, "input")).toBeUndefined();
});

it("uses only cached and pushed primary readings for the Usage footer button and opens the deck", async () => {
  const checkedAt = new Date().toISOString();
  const reading = (remainingPercent: number, stale = false) => ({
    id: "codex", provider: "codex" as const, label: "Codex", status: "ok" as const, checkedAt, stale,
    windows: [{ id: "session", label: "Session", windowKind: "5h" as const, remainingPercent, usedPercent: 100 - remainingPercent }],
  });
  const usageSnapshot = vi.fn(async () => ({ checkedAt, providers: [reading(37)] }));
  const onUsageUpdated = vi.fn((_listener: (data: UsageDeckSnapshot) => void) => vi.fn());
  const win = await page({ bridge: { usageSnapshot, onUsageUpdated, usagePrefs: async () => defaultUsageDeckPrefs() } });
  cleanups.push(win.unmount);
  const sidebar = mount(Sidebar, win.sidebar());
  const meter = one(sidebar.tree, "UsageMeter")!;
  const view = mount(meter.type as (props: never) => unknown, meter.props);
  await settle();
  expect(usageSnapshot).toHaveBeenCalledWith({ cachedOnly: true });
  expect(text(view.tree)).toBe("Usage");
  expect(find(view.tree, "span", "meter-track")).toBeUndefined();
  expect(find(view.tree, "i")).toBeUndefined();
  const meterSpan = () => find(view.tree, "span", "sb-meter")!;
  expect(meterSpan().props.title).toContain("Codex: 5h 37% left");
  expect(meterSpan().props["aria-label"]).toBe(meterSpan().props.title);
  const push = onUsageUpdated.mock.calls.at(-1)![0];
  push({ checkedAt, providers: [reading(2, true), { ...reading(18), id: "other", provider: "claude", label: "Claude" }] });
  await settle();
  expect(text(view.tree)).toBe("Usage");
  expect(find(view.tree, "span", "meter-track")).toBeUndefined();
  expect(find(view.tree, "i", "sb-usage-dot warn")).toBeDefined();
  expect(meterSpan().props.title).toContain("Claude: 5h 18% left");
  expect(meterSpan().props.title).not.toContain("2%");
  expect(usageSnapshot).toHaveBeenCalledOnce();
  (find(sidebar.tree, "button", "sb-usage")!.props.onClick as () => void)();
  expect(win.sidebar().usageOpen).toBe(true);
});

it("ignores model-specific sub-buckets in the footer meter and masks emails when hideEmails is enabled", async () => {
  const now = Date.now();
  const checkedAt = new Date(now).toISOString();
  // 1h remaining in a 5h window (4h elapsed): 15-28% used is comfortably safe through reset.
  const resetsSoon = new Date(now + 60 * 60 * 1_000).toISOString();
  // 4d remaining in a 7d window (3d elapsed): 38% used is safe, 92-95% used projects to cap.
  const resetsWeek = new Date(now + 4 * 24 * 60 * 60 * 1_000).toISOString();

  expect(isPrimaryAccountQuotaWindow({ id: "claude-session", label: "Session", windowKind: "5h" })).toBe(true);
  expect(isPrimaryAccountQuotaWindow({ id: "claude-weekly", label: "Weekly", windowKind: "weekly" })).toBe(true);
  expect(isPrimaryAccountQuotaWindow({ id: "codex-primary", label: "Five Hour Limit", windowKind: "5h" })).toBe(true);
  expect(isPrimaryAccountQuotaWindow({ id: "codex-secondary", label: "Weekly Limit", windowKind: "weekly" })).toBe(true);
  expect(isPrimaryAccountQuotaWindow({ id: "gemini-weekly", group: "Gemini Models", label: "Weekly Limit", windowKind: "weekly" })).toBe(true);
  expect(isPrimaryAccountQuotaWindow({ id: "claude-fable", label: "Fable weekly", windowKind: "weekly" })).toBe(false);
  expect(isPrimaryAccountQuotaWindow({ id: "claude-opus", label: "Opus weekly", windowKind: "weekly" })).toBe(false);
  expect(isPrimaryAccountQuotaWindow({ id: "claude-sonnet", label: "Sonnet weekly", windowKind: "weekly" })).toBe(false);
  expect(isPrimaryAccountQuotaWindow({ id: "claude-haiku", label: "Haiku weekly", windowKind: "weekly" })).toBe(false);
  expect(isPrimaryAccountQuotaWindow({ id: "codex-spark", label: "Spark 5h", windowKind: "5h" })).toBe(false);
  expect(isPrimaryAccountQuotaWindow({ id: "extra_usage", label: "Extra Usage", windowKind: "other" })).toBe(false);
  expect(isPrimaryAccountQuotaWindow({ id: "3p-weekly", group: "Claude & GPT", label: "Weekly", windowKind: "weekly" })).toBe(false);

  const healthyWithHotModelBucket: UsageDeckSnapshot = {
    checkedAt,
    providers: [
      {
        id: "mini:claude:seat-a",
        provider: "claude",
        label: "alex@example.com",
        accountEmail: "alex@example.com",
        status: "ok",
        checkedAt,
        windows: [
          { id: "claude-session", label: "Session", windowKind: "5h", remainingPercent: 85, usedPercent: 15, resetsAt: resetsSoon },
          { id: "claude-weekly", label: "Weekly", windowKind: "weekly", remainingPercent: 62, usedPercent: 38, resetsAt: resetsWeek },
          { id: "claude-fable", label: "Fable weekly", windowKind: "weekly", remainingPercent: 5, usedPercent: 95, resetsAt: resetsWeek },
        ],
      },
      {
        id: "mini:codex",
        provider: "codex",
        label: "Codex",
        status: "ok",
        checkedAt,
        windows: [
          { id: "codex-secondary", label: "Weekly Limit", windowKind: "weekly", remainingPercent: 84, usedPercent: 16, resetsAt: resetsWeek },
        ],
      },
    ],
  };

  const hideEmailsPrefs = { ...defaultUsageDeckPrefs(), hideEmails: true };
  const usageSnapshot = vi.fn(async () => healthyWithHotModelBucket);
  const onUsageUpdated = vi.fn((_listener: (data: UsageDeckSnapshot) => void) => vi.fn());
  const win = await page({ bridge: { usageSnapshot, onUsageUpdated, usagePrefs: async () => hideEmailsPrefs } });
  cleanups.push(win.unmount);
  const sidebar = mount(Sidebar, win.sidebar());
  const meter = one(sidebar.tree, "UsageMeter")!;
  const view = mount(meter.type as (props: never) => unknown, meter.props);
  await settle();

  expect(text(view.tree)).toBe("Usage");
  expect(find(view.tree, "span", "meter-track")).toBeUndefined();
  expect(find(view.tree, "i")).toBeUndefined();
  const healthyTip = String(find(view.tree, "span", "sb-meter")!.props.title);
  expect(healthyTip).toContain("Claude (Account 1): Weekly 62% left");
  expect(healthyTip).not.toContain("Fable");
  expect(healthyTip).not.toContain("5%");
  expect(healthyTip).not.toContain("alex@example.com");

  // Constrained primary weekly window (<= 10% / cap) raises the danger dot and keeps email masked.
  const push = onUsageUpdated.mock.calls.at(-1)![0];
  push({
    checkedAt,
    providers: [
      {
        ...healthyWithHotModelBucket.providers[0]!,
        windows: [
          { id: "claude-session", label: "Session", windowKind: "5h", remainingPercent: 72, usedPercent: 28, resetsAt: resetsSoon },
          { id: "claude-weekly", label: "Weekly", windowKind: "weekly", remainingPercent: 8, usedPercent: 92, resetsAt: resetsWeek },
        ],
      },
    ],
  });
  await settle();
  expect(find(view.tree, "i", "sb-usage-dot cap")).toBeDefined();
  const capTip = String(find(view.tree, "span", "sb-meter")!.props.title);
  expect(capTip).toContain("Claude (Account 1): Weekly 8% left");
  expect(capTip).not.toContain("alex@example.com");
  expect(find(sidebar.tree, "button", "sb-usage")!.props.title).toBe(capTip);

  // Direct helper check for warn threshold (<= 20% and > 10%, not capping) on a primary 5h window.
  const warnSummary = selectSidebarFooterUsage(
    {
      checkedAt,
      providers: [
        {
          id: "mini:claude:seat-a",
          provider: "claude",
          label: "alex@example.com",
          status: "ok",
          checkedAt,
          windows: [
            { id: "claude-session", label: "Session", windowKind: "5h", remainingPercent: 16, usedPercent: 84 },
            { id: "claude-weekly", label: "Weekly", windowKind: "weekly", remainingPercent: 70, usedPercent: 30 },
          ],
        },
      ],
    },
    hideEmailsPrefs,
    now,
  );
  expect(warnSummary.dot).toBe("warn");
  expect(warnSummary.tooltip).toContain("Claude (Account 1): 5h 16% left");
  expect(warnSummary.tooltip).not.toContain("alex@example.com");

  // Direct helper check for cap-pace risk even when remainingPercent > 20%.
  const paceCapSummary = selectSidebarFooterUsage(
    {
      checkedAt,
      providers: [
        {
          id: "mini:codex",
          provider: "codex",
          label: "Codex",
          status: "ok",
          checkedAt,
          windows: [
            {
              id: "codex-primary",
              label: "Five Hour Limit",
              windowKind: "5h",
              remainingPercent: 55,
              usedPercent: 45,
              resetsAt: new Date(now + 4 * 60 * 60 * 1_000).toISOString(),
            },
          ],
        },
      ],
    },
    defaultUsageDeckPrefs(),
    now,
  );
  expect(paceCapSummary.dot).toBe("cap");
  expect(paceCapSummary.tooltip).toBe("Usage & Quotas · Codex: 5h 55% left");
});

it("indents sidebar project agents cleanly to the right of project headers with folder icons and project separators", () => {
  const sheet = readFileSync(new URL("../src/renderer/styles/sidebar.css", import.meta.url), "utf8");
  const wsHeaderRule = sheet.match(/\.sb \.ws-h\s*\{([^}]*)\}/)?.[1] ?? "";
  const wsRowRule = sheet.match(/\.sb \.ws \.row\s*\{([^}]*)\}/)?.[1] ?? "";
  const wsHeaderPad = Number(wsHeaderRule.match(/padding-left:\s*(\d+)px/)?.[1]);
  const wsRowPad = Number(wsRowRule.match(/padding-left:\s*(\d+)px/)?.[1]);
  expect(Number.isFinite(wsHeaderPad)).toBe(true);
  expect(Number.isFinite(wsRowPad)).toBe(true);
  expect(wsHeaderPad).toBeLessThan(wsRowPad);
  expect(sheet).not.toMatch(/\.sb \.ws-h \.fi\s*\{[^}]*display:\s*none/);
  expect(sheet).toMatch(/\.sb \.ws-h \.fi\s*\{[^}]*width:\s*14px/);
  expect(sheet).toMatch(/\.sb \.ws \+ \.ws\s*\{[^}]*border-top:\s*1px solid var\(--l1\)/);
  expect(sheet).toMatch(/\.sb \.grp \+ \.grp\s*\{[^}]*border-top:\s*1px solid var\(--l1\)/);
  expect(sheet).not.toContain(".meter-track");
  expect(sheet).toMatch(/\.sb-usage-dot\.warn\s*\{[^}]*background:\s*var\(--ny\)/);
  expect(sheet).toMatch(/\.sb-usage-dot\.cap\s*\{[^}]*background:\s*var\(--danger\)/);
});

it("refuses sending an unnamed review after run arrival or terminal replacement and requires explicit confirmation", async () => {
  const sendToPane = vi.fn(async () => ({ check: null }));
  const hostAt = (arrival: number, terminalId = "term2") => {
    const base = machine(undefined, { run: { connection: 3, arrivals: { [paneId]: arrival } } });
    return {
      ...base,
      topology: base.topology === null ? null : {
        ...base.topology,
        panes: base.topology.panes.map(p => p.paneID === paneId ? { ...p, terminalID: terminalId } : p),
      },
    };
  };
  const win = await page({
    hosts: [hostAt(42)],
    bridge: { sendToPane, changesAgent: async () => changes, copyText: vi.fn(), closeChanges: vi.fn() },
  });
  cleanups.push(win.unmount);
  win.select(paneId);
  const baseProps = { ...win.main()!, tab: "changes", onTab: vi.fn() };
  const pane = await mainPane(baseProps);
  const view = mount(ChangesView, one(pane.tree, "ChangesView")!.props);
  await settle();
  const item = () => elements(view.tree).find(e => e.props["data-item"] === "session|" + path)!;
  (item().props.onClick as () => void)();
  const diff = one(view.tree, "DiffView")!.props;
  const store = (diff.review as Review).store;
  cleanups.push(() => store.clearAll());
  store.compose(String(diff.source), diff.index as DiffCommentIndex, 1, 1);
  store.type("Do not send to a replacement run.");
  const id = store.save()!;
  view.render();
  const tray = mount(ReviewTray, one(view.tree, "ReviewTray")!.props);
  const clickTray = (label: string) => {
    const button = elements(tray.tree).find(e => e.type === "button" && text(e).startsWith(label))!;
    expect(button).toBeDefined();
    expect(button.props.disabled).not.toBe(true);
    (button.props.onClick as () => void)();
  };

  // Replace only the run arrival (42 -> 43) before clicking Send.
  pane.render({ ...baseProps, host: hostAt(43) });
  view.render(one(pane.tree, "ChangesView")!.props);
  tray.render(one(view.tree, "ReviewTray")!.props);
  expect(text(find(tray.tree, "div", "review-error review-run-changed"))).toContain("agent run changed");
  clickTray("Send 1 comment to Claude");
  await settle();
  expect(sendToPane).not.toHaveBeenCalled();
  expect(pendingMessages.forPane(paneKey)).toHaveLength(0);
  expect(store.snapshot().batch.comments[0]?.delivery).toBe("pending");
  // Comments remain editable and recoverable.
  store.edit(id);
  expect(store.snapshot().editor?.draft.text).toBe("Do not send to a replacement run.");
  store.close();

  // Replace the terminal ID (term2 -> term99) while keeping arrival 42.
  pane.render({ ...baseProps, host: hostAt(42, "term99") });
  view.render(one(pane.tree, "ChangesView")!.props);
  tray.render(one(view.tree, "ReviewTray")!.props);
  expect(text(find(tray.tree, "div", "review-error review-run-changed"))).toContain("agent run changed");
  clickTray("Send 1 comment to Claude");
  await settle();
  expect(sendToPane).not.toHaveBeenCalled();
  expect(store.snapshot().batch.comments[0]?.delivery).toBe("pending");

  // Explicitly confirming the active run revalidates and allows sending to the new terminal.
  clickTray("Use active run");
  await settle();
  view.render(one(pane.tree, "ChangesView")!.props);
  tray.render(one(view.tree, "ReviewTray")!.props);
  expect(find(tray.tree, "div", "review-error review-run-changed")).toBeUndefined();
  clickTray("Send 1 comment to Claude");
  await settle();
  expect(sendToPane).toHaveBeenCalledOnce();
  expect(sendToPane).toHaveBeenLastCalledWith("host", paneId, expect.stringContaining("Do not send to a replacement run."), expect.objectContaining({
    terminalID: "term99", run: { connection: 3, arrival: 42 },
  }));
  expect(store.snapshot().batch.comments[0]?.delivery).toBe("sent");
});

it("keeps Stop and Send non-overflowing with a queued message in narrow split toolbars and prevents Update from overlapping Chat", async () => {
  const css = (name: string) => readFileSync(new URL("../src/renderer/styles/" + name, import.meta.url), "utf8");
  const appCss = css("app.css");
  const sidebarCss = css("sidebar.css");

  // High 2: narrow cmp-bar container compacts queue label & chips while reserving room for Stop/Send and context ring.
  const narrowBar = appCss.match(/@container cmp-bar \(max-width:\s*380px\)\s*\{([\s\S]*?)\n\}/)?.[1] ?? "";
  expect(narrowBar).toContain(".cmp-bar .sp { min-width: 0; }");
  expect(narrowBar).toContain(".cmp-bar .cmp-queue { flex: 0 1 auto; min-width: 0; }");
  expect(narrowBar).toContain(".cmp-bar .cmp-queue summary .q-l { display: none; }");
  expect(narrowBar).toContain(".cmp-bar .chip.pick.model, .cmp-bar .chip.pick.effort { min-width: 0;");
  expect(appCss).toMatch(/\.send \{[^}]*flex: none;/);
  expect(appCss).toMatch(/\.ctx-ring-w \{[^}]*flex: none;/);

  // Render both empty-draft (Stop) and non-empty-draft (Send) composer states with an eligible queued message.
  const win = await page({ hosts: [machine()] });
  cleanups.push(win.unmount);
  win.select("w1:p1");
  const props = win.main()!;
  const workingKey = "host/w1:p1";
  const queuedId = pendingMessages.add(workingKey, "queued follow-up", Date.now(), { terminalID: "term0", session: "s1" }, false, "claude");
  pendingMessages.delivered(queuedId);
  const comp = mount(Composer, { host: props.host, row: props.row, compact: true, stops: true });
  const bar = () => find(comp.tree, "div", "cmp-bar")!;
  const summary = find(bar(), "summary")!;
  expect(summary.props["aria-label"]).toBe("1 queued");
  expect(find(summary, "span", "q-l")?.props.children).toBe(" queued");
  expect(elements(bar()).find(e => e.type === "button" && e.props["aria-label"] === "Stop")).toBeDefined();
  expect(one(bar(), "ContextRing")).toBeDefined();

  composerDrafts.edit(workingKey, "next turn draft");
  comp.render();
  expect(elements(bar()).find(e => e.type === "button" && e.props["aria-label"] === "Send" && String(e.props.className).includes("send on"))).toBeDefined();
  expect(find(bar(), "summary")?.props["aria-label"]).toBe("1 queued");
  expect(one(bar(), "ContextRing")).toBeDefined();

  // Medium 3: header compacts verbose Update label before the centered switch can be overlapped.
  expect(appCss).toMatch(/@container pane-header \(max-width:\s*900px\)[\s\S]*?\.mh \.pane-title \.upd \.upd-t \{ display: none; \}/);
  expect(appCss).toMatch(/\.pane-title \.agent-upd\.compact \.btn \{[^}]*height: 22px;/);
  expect(appCss).toMatch(/@container pane-header \(max-width:\s*520px\)[\s\S]*?\.mh \.pane-title \.agent-upd \{ display: none; \}/);

  // Low 5: sidebar search wrapper shows a visible accent focus ring when focused.
  expect(sidebarCss).toMatch(/\.search:focus-within\s*\{[^}]*border-color:\s*var\(--accent\);[^}]*box-shadow:\s*0 0 0 3px var\(--accent-soft\);/);
});

it("uses one connected waiting list across banner, palette, Next and Shift+Cmd+J while keeping cached offline panes browsable", async () => {
  const connected = machine(
    [
      { id: "w1:p1", tab: "w1:t1", agent: "claude", status: "blocked" },
      { id: "w1:p2", tab: "w1:t2", agent: "codex", status: "blocked" },
    ],
    { id: "live", name: "Live Mac", state: "connected" },
  );
  const offline = machine(
    [{ id: "w1:p9", tab: "w1:t1", agent: "claude", status: "blocked" }],
    { id: "cached", name: "Offline Mac", state: "offline" },
  );
  const win = await page({ hosts: [connected, offline] });
  cleanups.push(win.unmount);

  // Sidebar keeps the cached offline pane browsable, while waitingCount counts only connected panes.
  const sidebarProps = () => win.sidebar();
  expect(sidebarProps().waitingCount).toBe(2);
  const sidebarView = mount(Sidebar, sidebarProps());
  expect(text(find(sidebarView.tree, "button", "sb-waiting"))).toContain("2 need you");
  expect((sidebarProps().sidebar as { hosts: { host: { id: string } }[] }).hosts.map(h => h.host.id)).toContain("cached");

  // Command palette reports the exact same connected count.
  (sidebarProps().onOpenPalette as () => void)();
  const palette = one(win.app.tree, "CommandPalette")!.props;
  const jumpAction = (palette.actions as { id: string; subtitle: string; onRun: () => void }[]).find(a => a.id === "jump-next-waiting")!;
  expect(jumpAction.subtitle).toBe("2 waiting across connected hosts");
  (palette.onClose as () => void)();

  // Filtering the sidebar search does not change waitingCount or redirect Shift+Cmd+J to the offline pane.
  (sidebarProps().onSearch as (q: string | null) => void)("Offline");
  expect(sidebarProps().waitingCount).toBe(2);

  // Next button, Option+Cmd+Down, and Shift+Cmd+J all cycle strictly through the two connected panes.
  (sidebarProps().onNextWaiting as () => void)();
  expect(sidebarProps().selectedKey).toBe("live/w1:p1");
  expect(win.key({ key: "J", metaKey: true, shiftKey: true })).toBe(true);
  expect(sidebarProps().selectedKey).toBe("live/w1:p2");
  expect(win.key({ key: "J", metaKey: true, shiftKey: true })).toBe(true);
  expect(sidebarProps().selectedKey).toBe("live/w1:p1");
  expect(win.key({ key: "ArrowDown", metaKey: true, altKey: true })).toBe(true);
  expect(sidebarProps().selectedKey).toBe("live/w1:p2");
});
