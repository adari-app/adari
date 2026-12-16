import { afterEach, describe, expect, it, vi } from "vitest";

import { decodeSessionTopology } from "../src/main/herdr/wire";
import { demoAskScreen } from "../src/main/demo/demo-prompts";
import { buildDesktopSidebar } from "../src/shared/desktop-sidebar";
import type { AppCommand, HostView } from "../src/shared/ipc-contract";
import { matchPrompt, readingForAgent, readingMatch, type PromptReading } from "../src/shared/prompt/matcher";
import type { PanePrompt } from "../src/shared/prompt/view";
import { buildQuickJumpCandidates } from "../src/shared/sidebar-prefs";
import type { ViewCommand } from "../src/shared/view-commands";
import { composerDrafts, draftKey } from "../src/renderer/components/composer-drafts";
import { escapeOwners } from "../src/renderer/components/escape-owners";
import { needsCards } from "../src/renderer/chat/needs-card-store";
import { HookHost, elements } from "./support/fake-hooks";
import { shownPane } from "./support/pane-area";
import { L } from "./support/prompt-fixtures";

vi.mock("react", async (importOriginal) => {
  const actual = await importOriginal<typeof import("react")>();
  const { fakeReact } = await import("./support/fake-hooks");
  const hooks = { ...fakeReact, useLayoutEffect: fakeReact.useEffect };
  return { ...actual, ...hooks, default: { ...actual, ...hooks } };
});

const { App } = await import("../src/renderer/App");
const { CommandPalette, buildPaletteEntries } = await import("../src/renderer/components/CommandPalette");
const { Sidebar } = await import("../src/renderer/components/Sidebar");

const flush = async (): Promise<void> => {
  for (let i = 0; i < 10; i += 1) await Promise.resolve();
};

const now = Date.parse("2026-12-07T18:00:00.000Z");

function twoHosts(): HostView[] {
  return [
    {
      id: "host-a",
      name: "Mac mini",
      kind: "ssh",
      address: "mini.local",
      platform: "macOS",
      state: "connected",
      error: null,
      fetchedAtMs: now,
      topology: decodeSessionTopology({
        version: "0.9.5",
        protocol: 22,
        workspaces: [{ workspace_id: "w1", number: 1, label: "App", focused: true, pane_count: 2, tab_count: 1, active_tab_id: "w1:t1", agent_status: "blocked" }],
        tabs: [{ tab_id: "w1:t1", workspace_id: "w1", number: 1, label: "main", focused: true, pane_count: 2, agent_status: "blocked" }],
        panes: [
          { pane_id: "w1:p1", terminal_id: "t1", workspace_id: "w1", tab_id: "w1:t1", focused: true, cwd: "/code/adari", label: "api-fix", agent: "claude", agent_status: "blocked", revision: 1 },
          { pane_id: "w1:p2", terminal_id: "t2", workspace_id: "w1", tab_id: "w1:t1", focused: false, cwd: "/code/adari", label: "web-ui", agent: "codex", agent_status: "working", revision: 1 },
        ],
        layouts: [],
        agents: [
          { pane_id: "w1:p1", agent: "claude", agent_status: "blocked", status_since_unix_ms: now - 30_000 },
          { pane_id: "w1:p2", agent: "codex", agent_status: "working", status_since_unix_ms: now - 60_000 },
        ],
      }),
    },
    {
      id: "host-b",
      name: "Linux Box",
      kind: "ssh",
      address: "linux.local",
      platform: "Linux",
      state: "connected",
      error: null,
      fetchedAtMs: now,
      topology: decodeSessionTopology({
        version: "0.9.5",
        protocol: 22,
        workspaces: [{ workspace_id: "w2", number: 1, label: "Worker", focused: true, pane_count: 1, tab_count: 1, active_tab_id: "w2:t1", agent_status: "blocked" }],
        tabs: [{ tab_id: "w2:t1", workspace_id: "w2", number: 1, label: "jobs", focused: true, pane_count: 1, agent_status: "blocked" }],
        panes: [
          { pane_id: "w2:p1", terminal_id: "t3", workspace_id: "w2", tab_id: "w2:t1", focused: true, cwd: "/srv/worker", label: "deploy-agent", agent: "claude", agent_status: "blocked", revision: 1 },
        ],
        layouts: [],
        agents: [
          { pane_id: "w2:p1", agent: "claude", agent_status: "blocked", status_since_unix_ms: now - 90_000 },
        ],
      }),
    },
  ];
}

const byName = (tree: unknown, name: string) =>
  elements(tree).find((candidate) => typeof candidate.type === "function" && (candidate.type as { name: string }).name === name);

let cleanup: (() => void) | null = null;

afterEach(() => {
  cleanup?.();
  cleanup = null;
  escapeOwners.reset();
  needsCards.receive([]);
  composerDrafts.edit(draftKey("host-a", "w1:p1"), "");
  composerDrafts.edit(draftKey("host-a", "w1:p2"), "");
  vi.unstubAllGlobals();
});

describe("CommandPalette component and keyboard flow", () => {
  it("copies a listener URL without previewing it, then opens it for the correct host", async () => {
    vi.useFakeTimers();
    const openLink = vi.fn();
    const copyText = vi.fn();
    const listeningPorts = vi.fn(async () => [{ host: "0.0.0.0", port: 3000, process: "node", pid: 42 }]);
    vi.stubGlobal("window", { herdrDesktop: { openLink, copyText, listeningPorts } });
    const view = new HookHost(CommandPalette as (props: object) => unknown, {
      hosts: twoHosts().slice(0, 1), initialQuery: ">ports ", candidates: [], actions: [], onClose: vi.fn(),
    });
    try {
      view.render();
      await vi.advanceTimersByTimeAsync(205);
      const click = (name: string) => {
        const button = elements(view.tree).find(item => item.type === "button" && item.props.children === name)!;
        (button.props.onClick as (event: object) => void)({ stopPropagation: vi.fn() });
      };
      click("Copy URL");
      expect(copyText).toHaveBeenCalledWith("http://127.0.0.1:3000/");
      expect(openLink).not.toHaveBeenCalled();
      click("Preview in Adari");
      expect(openLink).toHaveBeenCalledWith("http://127.0.0.1:3000/", { hostId: "host-a" });
    } finally {
      view.unmount();
      vi.useRealTimers();
    }
  });

  it("lists ranked panes and quick actions, navigates with arrows, pins with Cmd+P, jumps on Enter, and holds Esc", () => {
    const candidates = buildQuickJumpCandidates(twoHosts(), { nowUnixMs: now });
    const jumped: [string, string][] = [];
    const pinned: [string, string][] = [];
    const ran: string[] = [];
    let closed = 0;

    const actions = [
      { id: "open-usage", label: "Open Usage & Quotas", keywords: ["quota"], onRun: () => ran.push("usage") },
      { id: "open-settings", label: "Open Settings", shortcut: "⌘,", onRun: () => ran.push("settings") },
    ];

    // Pure helper check: empty query shows panes first then quick actions; query filters both.
    const emptyEntries = buildPaletteEntries(candidates, actions, "");
    expect(emptyEntries.filter((e) => e.kind === "pane")).toHaveLength(3);
    expect(emptyEntries.filter((e) => e.kind === "action")).toHaveLength(2);
    const filtered = buildPaletteEntries(candidates, actions, "usage");
    expect(filtered.map((e) => e.id)).toEqual(["action:open-usage"]);

    const view = new HookHost(CommandPalette as (props: object) => unknown, {
      candidates,
      actions,
      selectedKey: "host-a/w1:p1",
      mac: true,
      onJump: (h: string, p: string) => jumped.push([h, p]),
      onTogglePin: (h: string, p: string) => pinned.push([h, p]),
      onClose: () => {
        closed += 1;
      },
    });
    view.render();
    cleanup = () => view.unmount();

    // Holds Esc while open.
    expect(escapeOwners.any()).toBe(true);

    const press = (
      key: string,
      mods: Partial<{ metaKey: boolean; ctrlKey: boolean; altKey: boolean; shiftKey: boolean }> = {},
    ) => {
      const dialog = elements(view.tree).find((el) => el.props["data-command-palette"] !== undefined)!;
      const onKeyDown = dialog.props["onKeyDown"] as (event: object) => void;
      onKeyDown({
        key,
        metaKey: false,
        ctrlKey: false,
        altKey: false,
        shiftKey: false,
        nativeEvent: { isComposing: false },
        preventDefault: () => undefined,
        stopPropagation: () => undefined,
        ...mods,
      });
    };

    // Cmd+P pins the first highlighted pane (host-a/w1:p1, newest needs-you) without closing.
    press("p", { metaKey: true });
    expect(pinned).toEqual([["host-a", "w1:p1"]]);
    expect(closed).toBe(0);

    // ArrowDown moves to second pane (host-b/w2:p1), Enter jumps and closes.
    press("ArrowDown");
    press("Enter");
    expect(jumped).toEqual([["host-b", "w2:p1"]]);
    expect(closed).toBe(1);

    // Escape closes.
    press("Escape");
    expect(closed).toBe(2);
  });
});

describe("Sidebar grouping switcher, Pinned group, and quick-jump trigger", () => {
  it("renders Pinned group at top, Folder grouping, and Cmd+K trigger when wired", () => {
    const hosts = twoHosts();
    const sidebar = buildDesktopSidebar(hosts, { nowUnixMs: now });
    const none = (): void => undefined;
    const groupings: string[] = [];
    const toggledPins: [string, string][] = [];
    let paletteClicked = 0;

    const view = new HookHost(Sidebar as (props: object) => unknown, {
      sidebar,
      selectedKey: "host-a/w1:p1",
      search: null,
      demo: false,
      foldedHosts: new Set<string>(),
      grouping: "project",
      onGrouping: (g: string) => groupings.push(g),
      pinnedPaneKeys: ["host-b::w2:p1"],
      onTogglePin: (h: string, p: string) => toggledPins.push([h, p]),
      onOpenPalette: () => {
        paletteClicked += 1;
      },
      paletteKey: "⌘K",
      onSelect: none,
      onRowMenu: none,
      onToggleHost: none,
      onHostMenu: none,
      onRetryHost: none,
      onMode: none,
      onToggleWorkspace: none,
      onToggleExpanded: none,
      onToggleSection: none,
      onSearch: none,
      onAddHost: none,
      onNewAgent: none,
      onWorkspaceMenu: none,
    });
    view.render();
    cleanup = () => view.unmount();

    const treeElements = elements(view.tree);
    expect(treeElements.some((el) => el.props["data-pinned-group"] !== undefined)).toBe(true);
    expect(treeElements.some((el) => el.props["data-project-group"] === "adari")).toBe(true);
    expect(treeElements.some((el) => el.props["data-project-group"] === "worker")).toBe(true);

    const trigger = treeElements.find((el) => el.props["data-quick-jump-trigger"] !== undefined)!;
    (trigger.props["onClick"] as () => void)();
    expect(paletteClicked).toBe(1);

    const statusTab = treeElements.find((el) => el.props["data-grouping"] === "status")!;
    (statusTab.props["onClick"] as () => void)();
    expect(groupings).toEqual(["status"]);
  });
});

describe("App integration: Cmd+K palette and Cmd+Shift+Enter triage", () => {
  async function mountApp(options: {
    activeClosest?: (selector: string) => unknown;
    sendButtonClick?: () => void;
    initialPrompts?: readonly PanePrompt[];
    onAnswerPrompt?: (req: unknown) => void;
  } = {}) {
    const keyListeners: ((event: object) => void)[] = [];
    const storageMap = new Map<string, string>();
    const sendButton = options.sendButtonClick === undefined ? null : { click: options.sendButtonClick };
    const activeElement =
      options.activeClosest === undefined
        ? null
        : {
            closest: (selector: string) => {
              const hit = options.activeClosest!(selector);
              if (hit && selector === ".cmp") {
                return { querySelector: () => sendButton };
              }
              return hit;
            },
          };

    vi.stubGlobal("window", {
      herdrDesktop: {
        appInfo: async () => ({ version: "0.1.4", platform: "darwin", demo: false, capture: false, updates: { enabled: false, feedUrl: "" } }),
        listHosts: async () => twoHosts(),
        onHostsChanged: () => () => undefined,
        onAppCommand: (_listener: (c: AppCommand) => void) => () => undefined,
        onViewCommand: (_listener: (c: ViewCommand) => void) => () => undefined,
        listPrompts: async () => options.initialPrompts ?? [],
        onPromptsChanged: () => () => undefined,
        answerPrompt: async (req: unknown) => {
          options.onAnswerPrompt?.(req);
          return { type: "sent", label: "Yes" };
        },
        ghosttyInfo: async () => ({ shown: false }),
        appCommandDone: () => undefined,
        awayState: async () => ({ building: false, digest: null, seenAt: null }),
        onAwayUpdate: () => () => undefined,
        searchConversations: () => undefined,
        onSearchUpdate: () => () => undefined,
      },
      addEventListener: (type: string, listener: (event: object) => void) => {
        if (type === "keydown") keyListeners.push(listener);
      },
      removeEventListener: (type: string, listener: (event: object) => void) => {
        const idx = keyListeners.indexOf(listener);
        if (type === "keydown" && idx >= 0) keyListeners.splice(idx, 1);
      },
      sessionStorage: { getItem: () => null, setItem: () => undefined },
      localStorage: {
        getItem: (k: string) => storageMap.get(k) ?? null,
        setItem: (k: string, v: string) => storageMap.set(k, v),
      },
    });
    vi.stubGlobal("document", {
      activeElement,
      body: { classList: { add: () => undefined } },
      fonts: { ready: Promise.resolve() },
      querySelector: (selector: string) => (selector.includes("button.send.on") ? sendButton : null),
    });
    vi.stubGlobal("localStorage", {
      getItem: (k: string) => storageMap.get(k) ?? null,
      setItem: (k: string, v: string) => storageMap.set(k, v),
    });
    vi.stubGlobal("requestAnimationFrame", (cb: (t: number) => void) => {
      cb(0);
      return 0;
    });

    const app = new HookHost(App as (props: object) => unknown, {});
    app.render();
    await flush();
    cleanup = () => app.unmount();

    const dispatchKey = (key: string, mods: Partial<{ metaKey: boolean; ctrlKey: boolean; altKey: boolean; shiftKey: boolean }> = {}) => {
      let prevented = false;
      const event = {
        key,
        metaKey: false,
        ctrlKey: false,
        altKey: false,
        shiftKey: false,
        preventDefault: () => {
          prevented = true;
        },
        stopPropagation: () => undefined,
        ...mods,
      };
      for (const listener of keyListeners.slice()) listener(event);
      app.render();
      return prevented;
    };

    const selectPane = (hostId: string, paneId: string) => {
      const sidebar = byName(app.tree, "Sidebar")!;
      (sidebar.props["onSelect"] as (h: string, p: string) => void)(hostId, paneId);
      app.render();
    };

    return { app, dispatchKey, selectPane };
  }

  it("opens Cmd+K outside terminal focus, toggles closed on second Cmd+K, and ignores Cmd+K inside terminal focus", async () => {
    const insideTerminal = await mountApp({
      activeClosest: (selector) => (selector === ".term-host" ? {} : null),
    });
    expect(insideTerminal.dispatchKey("k", { metaKey: true })).toBe(false);
    expect(byName(insideTerminal.app.tree, "CommandPalette")).toBeUndefined();
    insideTerminal.app.unmount();

    const outside = await mountApp();
    expect(outside.dispatchKey("k", { metaKey: true })).toBe(true);
    expect(byName(outside.app.tree, "CommandPalette")).toBeDefined();
    expect(outside.dispatchKey("k", { metaKey: true })).toBe(true);
    expect(byName(outside.app.tree, "CommandPalette")).toBeUndefined();
  });

  it("Cmd+Shift+Enter in focused composer with text sends and jumps to next waiting agent across hosts", async () => {
    let sendClicks = 0;
    const mounted = await mountApp({
      activeClosest: (selector) => (selector === ".cmp" ? {} : null),
      sendButtonClick: () => {
        sendClicks += 1;
      },
    });
    mounted.selectPane("host-a", "w1:p1");
    composerDrafts.edit(draftKey("host-a", "w1:p1"), "Ship it now");

    expect(mounted.dispatchKey("Enter", { metaKey: true, shiftKey: true })).toBe(true);
    expect(sendClicks).toBe(1);
    const main = shownPane(mounted.app.tree)!;
    expect((main.props["host"] as HostView).id).toBe("host-b");
    expect((main.props["row"] as { paneID: string }).paneID).toBe("w2:p1");
  });

  it("Cmd+Shift+Enter with empty composer approves a safe Needs-You card and jumps to next waiting agent, but skips unsafe questions", async () => {
    const answers: unknown[] = [];
    const bashReading: PromptReading = { type: "matched", match: readingMatch(readingForAgent(matchPrompt(L.claude2_1_303Bash, "w1:p1"), "claude"))! };
    const askReading: PromptReading = { type: "matched", match: readingMatch(readingForAgent(matchPrompt(demoAskScreen, "w2:p1"), "claude"))! };

    const mounted = await mountApp({
      initialPrompts: [
        { hostId: "host-a", paneId: "w1:p1", episode: "e1", incarnation: 1, connection: 1, epoch: null, reading: bashReading, quiet: false, cleared: false },
        { hostId: "host-b", paneId: "w2:p1", episode: "e2", incarnation: 1, connection: 1, epoch: null, reading: askReading, quiet: false, cleared: false },
      ],
      onAnswerPrompt: (req) => answers.push(req),
    });

    mounted.selectPane("host-a", "w1:p1");
    expect(mounted.dispatchKey("Enter", { metaKey: true, shiftKey: true })).toBe(true);
    expect(answers).toHaveLength(1);
    expect(answers[0]).toMatchObject({ hostId: "host-a", paneId: "w1:p1", key: "1" });
    // Immediately jumped to host-b/w2:p1!
    const mainAfterApprove = shownPane(mounted.app.tree)!;
    expect((mainAfterApprove.props["host"] as HostView).id).toBe("host-b");
    expect((mainAfterApprove.props["row"] as { paneID: string }).paneID).toBe("w2:p1");

    // On host-b/w2:p1 (question dialog, NOT a 1-click approval), Cmd+Shift+Enter must NOT auto-answer!
    expect(mounted.dispatchKey("Enter", { metaKey: true, shiftKey: true })).toBe(false);
    expect(answers).toHaveLength(1);
  });
});
