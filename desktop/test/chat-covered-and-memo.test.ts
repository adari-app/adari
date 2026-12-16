// Regression tests for covered-tile work suppression (timers and ResizeObserver),
// SplitView callback stability, MainPane/ChatView memoization comparators, and
// GPU compositor isolation / covered-tile animation pausing CSS rules.

import { readFileSync } from "node:fs";
import { afterEach, describe, expect, it, vi } from "vitest";

vi.mock("react", async (importOriginal) => {
  const actual = await importOriginal<typeof import("react")>();
  const { fakeReact } = await import("./support/fake-hooks");
  const hooks = { ...fakeReact, useLayoutEffect: fakeReact.useEffect };
  return { ...actual, ...hooks, default: { ...actual, ...hooks } };
});

import { decodeSessionTopology } from "../src/main/herdr/wire";
import type { HostView, MainTab } from "../src/shared/ipc-contract";
import type { SidebarRow } from "../src/shared/sidebar-model";
import { HookHost, elements } from "./support/fake-hooks";

const { ChatView } = await import("../src/renderer/chat/ChatView");
const { MainPane } = await import("../src/renderer/components/MainPane");
const { SplitView } = await import("../src/renderer/split/SplitView");
const { samePaneHost, sameSidebarRow, sameTileChrome } = await import("../src/renderer/components/pane-memo");

function makeHost(paneStatuses: Record<string, string>, extra: Partial<HostView> = {}): HostView {
  const paneIds = Object.keys(paneStatuses);
  return {
    id: "host-1",
    name: "Mac mini",
    kind: "ssh",
    address: "fixture",
    platform: "macOS",
    state: "connected",
    error: null,
    fetchedAtMs: 1_000,
    connection: 1,
    incarnation: 1,
    epoch: 1,
    topology: decodeSessionTopology({
      version: "0.9.5",
      protocol: 22,
      workspaces: [{ workspace_id: "w1", number: 1, label: "app", focused: true, pane_count: paneIds.length, tab_count: 1, active_tab_id: "w1:t1", agent_status: "working" }],
      tabs: [{ tab_id: "w1:t1", workspace_id: "w1", number: 1, label: "main", focused: true, pane_count: paneIds.length, agent_status: "working" }],
      panes: paneIds.map((id, index) => ({
        pane_id: id,
        terminal_id: `term-${index}`,
        workspace_id: "w1",
        tab_id: "w1:t1",
        focused: index === 0,
        cwd: "/Users/fixture/app",
        agent: "claude",
        agent_status: paneStatuses[id]!,
        revision: 1,
      })),
      layouts: [],
      agents: paneIds.map((id) => ({
        pane_id: id,
        agent: "claude",
        agent_status: paneStatuses[id]!,
        status_since_unix_ms: 1_700_000_000_000,
      })),
    }),
    ...extra,
  };
}

function makeRow(paneID: string, overrides: Partial<SidebarRow> = {}): SidebarRow {
  return {
    paneID,
    tabID: "w1:t1",
    workspaceID: "w1",
    workspaceLabel: "app",
    cwd: "/Users/fixture/app",
    name: paneID,
    nameSource: "agentKind",
    kind: "claude",
    isAgent: true,
    status: "working",
    glyph: "working",
    activity: "Working",
    time: "1m",
    statusSinceUnixMs: 1_700_000_000_000,
    prioritySection: "working",
    isDimmed: false,
    ...overrides,
  };
}

function fakeBridge() {
  return {
    onChatUpdate: () => () => undefined,
    onHostsChanged: () => () => undefined,
    onLiveChatUpdate: () => () => undefined,
    onCommandResult: () => () => undefined,
    onChatCommand: () => () => undefined,
    openChat: () => undefined,
    closeChat: () => undefined,
    setChatFollowing: () => undefined,
    loadEarlierChat: () => undefined,
    copyText: () => undefined,
    paneQueued: async () => null,
    composerDrafts: async () => [],
  };
}

afterEach(() => {
  vi.useRealTimers();
  vi.unstubAllGlobals();
});

describe("covered-tile suppression in ChatView", () => {
  it("pauses useNow interval timer while covered and resumes immediately on uncover", () => {
    vi.useFakeTimers();
    vi.setSystemTime(1_700_000_060_000);
    const setIntervalSpy = vi.spyOn(globalThis, "setInterval");
    const clearIntervalSpy = vi.spyOn(globalThis, "clearInterval");

    const observed: unknown[] = [];
    const disconnected: number[] = [];
    class FakeResizeObserver {
      observe(target: unknown): void {
        observed.push(target);
      }
      disconnect(): void {
        disconnected.push(1);
      }
    }

    vi.stubGlobal("window", { herdrDesktop: fakeBridge(), addEventListener: () => undefined, removeEventListener: () => undefined });
    vi.stubGlobal("ResizeObserver", FakeResizeObserver);

    const host = makeHost({ "w1:p1": "working" });
    const row = makeRow("w1:p1", { status: "working" });
    const onShowTerminal = () => undefined;

    // Render covered: no 1s interval timer should be armed for useNow.
    const view = new HookHost(ChatView as unknown as (props: Record<string, unknown>) => unknown, {
      host,
      row,
      tile: true,
      covered: true,
      onShowTerminal,
    });
    view.render();
    const intervalsWhileCovered = setIntervalSpy.mock.calls.length;
    expect(intervalsWhileCovered).toBe(0);
    expect(observed).toHaveLength(0);

    // Uncover: useNow arms its interval immediately.
    view.render({ host, row, tile: true, covered: false, onShowTerminal });
    expect(setIntervalSpy.mock.calls.length).toBeGreaterThan(0);

    // Cover again: interval is cleared cleanly.
    const clearsBefore = clearIntervalSpy.mock.calls.length;
    view.render({ host, row, tile: true, covered: true, onShowTerminal });
    expect(clearIntervalSpy.mock.calls.length).toBeGreaterThan(clearsBefore);

    view.unmount();
  });
});

describe("SplitView callback stability and pane-memo comparators", () => {
  it("keeps per-pane MainPane callbacks referentially stable across re-renders and marks covered tiles", () => {
    const host1 = makeHost({ "w1:p1": "working", "w1:p2": "idle" });
    const host2 = makeHost({ "w1:p1": "working", "w1:p2": "working" }, { fetchedAtMs: 2_000 });
    const row1 = makeRow("w1:p1", { status: "working" });
    const row2 = makeRow("w1:p2", { status: "idle", glyph: "idle" });

    const baseProps = (host: HostView, coveredP2: boolean) => ({
      host,
      layout: null,
      title: "main",
      tiles: [
        { paneId: "w1:p1", index: 0, frame: { left: 0, top: 0, width: 1, height: 1 }, covered: false, row: row1, view: "chat" as MainTab },
        { paneId: "w1:p2", index: 1, frame: { left: 0.5, top: 0, width: 0.5, height: 1 }, covered: coveredP2, row: row2, view: "chat" as MainTab },
      ],
      dividers: [],
      focusedPaneId: "w1:p1",
      maximizedPaneId: coveredP2 ? "w1:p1" : null,
      focusSignal: 0,
      mac: true,
      fontSize: 13,
      boxShown: false,
      lone: null,
      onView: () => undefined,
      onBoxShown: () => undefined,
      onFocus: () => undefined,
      onResize: () => undefined,
      onSplitMenu: () => undefined,
      onClose: () => undefined,
      onToggleMaximize: () => undefined,
      onToggleDrawer: () => undefined,
    });

    const view = new HookHost(SplitView as unknown as (props: Record<string, unknown>) => unknown, baseProps(host1, true));
    view.render();
    const firstPanes = elements(view.tree).filter((el) => typeof el.type === "function" && (el.type as { name: string }).name === "MainPane");
    expect(firstPanes).toHaveLength(2);
    const firstP1 = firstPanes[0]!.props;
    const firstP2 = firstPanes[1]!.props;
    expect((firstP1["tile"] as { covered?: boolean }).covered).toBe(false);
    expect((firstP2["tile"] as { covered?: boolean }).covered).toBe(true);

    // Re-render SplitView with new parent callback instances and updated host object.
    view.render(baseProps(host2, true));
    const secondPanes = elements(view.tree).filter((el) => typeof el.type === "function" && (el.type as { name: string }).name === "MainPane");
    const secondP1 = secondPanes[0]!.props;

    expect(secondP1["onTab"]).toBe(firstP1["onTab"]);
    expect(secondP1["onBoxShown"]).toBe(firstP1["onBoxShown"]);
    expect(secondP1["onOpenInGhostty"]).toBe(firstP1["onOpenInGhostty"]);
    expect(secondP1["onSplitMenu"]).toBe(firstP1["onSplitMenu"]);
    expect(secondP1["onClose"]).toBe(firstP1["onClose"]);
    expect(sameTileChrome(firstP1["tile"] as never, secondP1["tile"] as never)).toBe(true);

    view.unmount();
  });

  it("MainPane passes a stable onShowTerminal callback to ChatView across re-renders", () => {
    vi.stubGlobal("window", { herdrDesktop: fakeBridge(), addEventListener: () => undefined, removeEventListener: () => undefined });
    const host = makeHost({ "w1:p1": "working" });
    const row = makeRow("w1:p1");
    const onTab = () => undefined;
    const noop = () => undefined;

    const props = (fontSize: number) => ({
      host,
      row,
      tab: "chat" as MainTab,
      onTab,
      mac: true,
      fontSize,
      boxShown: false,
      onBoxShown: noop,
      ghostty: { shown: false as const },
      onOpenInGhostty: noop,
      onSplitMenu: noop,
      onClose: noop,
      drawer: null,
      tile: {
        lone: false,
        index: 0,
        focused: true,
        focusSignal: 0,
        maximized: false,
        covered: false,
        onFocus: noop,
        onToggleMaximize: noop,
      },
    });

    const view = new HookHost(MainPane as unknown as (props: Record<string, unknown>) => unknown, props(13));
    view.render();
    const firstChat = elements(view.tree).find((el) => typeof el.type === "function" && (el.type as { name: string }).name === "ChatView");
    expect(firstChat).toBeDefined();

    view.render(props(14));
    const secondChat = elements(view.tree).find((el) => typeof el.type === "function" && (el.type as { name: string }).name === "ChatView");
    expect(secondChat?.props["onShowTerminal"]).toBe(firstChat?.props["onShowTerminal"]);

    view.unmount();
  });

  it("samePaneHost and sameSidebarRow ignore unrelated pane churn and clock text while catching own pane changes", () => {
    const hostA = makeHost({ "w1:p1": "working", "w1:p2": "idle" }, { fetchedAtMs: 1_000 });
    const hostB = makeHost({ "w1:p1": "working", "w1:p2": "needs_you" }, { fetchedAtMs: 2_000, updateSuggestions: { "w1:p2": "1.2.3" } });
    const hostC = makeHost({ "w1:p1": "idle", "w1:p2": "needs_you" }, { fetchedAtMs: 3_000 });

    // Unrelated pane w1:p2 changed, fetchedAtMs changed: w1:p1 is unchanged.
    expect(samePaneHost(hostA, hostB, "w1:p1")).toBe(true);
    // w1:p2 itself changed: comparator returns false.
    expect(samePaneHost(hostA, hostB, "w1:p2")).toBe(false);
    // w1:p1 status changed: comparator returns false.
    expect(samePaneHost(hostB, hostC, "w1:p1")).toBe(false);

    // SidebarRow: time and activity text do not trigger MainPane/ChatView re-renders.
    const rowA = makeRow("w1:p1", { time: "1m", activity: "old" });
    const rowB = makeRow("w1:p1", { time: "2m", activity: "new" });
    const rowC = makeRow("w1:p1", { status: "idle", glyph: "idle" });
    expect(sameSidebarRow(rowA, rowB)).toBe(true);
    expect(sameSidebarRow(rowA, rowC)).toBe(false);
  });
});

describe("Bug 3: CSS compositor isolation and covered-tile animation pausing", () => {
  const appCss = readFileSync(new URL("../src/renderer/styles/app.css", import.meta.url), "utf8");
  const chatCss = readFileSync(new URL("../src/renderer/styles/chat.css", import.meta.url), "utf8");
  const splitCss = readFileSync(new URL("../src/renderer/styles/split.css", import.meta.url), "utf8");

  it("isolates animated spinners on dedicated compositor layers and contains sidebar list painting", () => {
    expect(appCss).toMatch(/\.g\.work\s*\{[^}]*will-change:\s*transform;/);
    expect(appCss).toMatch(/\.send\s+\.stop-spin\s*\{[^}]*will-change:\s*transform;/);
    expect(appCss).toMatch(/\.sb-list\s*\{[^}]*contain:\s*layout style paint;/);
    expect(chatCss).toMatch(/\.spin\s*\{[^}]*will-change:\s*transform;/);
  });

  it("pauses animations inside covered tiles", () => {
    expect(splitCss).toMatch(/\.tile\.covered\s+\.g\.work[\s\S]*animation-play-state:\s*paused/);
  });
});
