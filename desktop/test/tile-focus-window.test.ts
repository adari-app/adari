// Focus tile in the window. The real App, SplitView and MainPane run on the
// small hooks host: one pane area for one tile or four (a pane's Chat and
// terminal keep their place in the tree going between one tile and several,
// and when a tile fills the area and back), ⌥⌘↩, the tile's button, a
// double-click on its header, View › Focus Tile and Restore Split, Esc after
// everything else, kept per machine and tab, nothing ever sent to Herdr for it;
// Herdr's zoom never moving the selection; the divider's keys, double-click and
// once-a-frame drag; the overflow strip.

import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

import { decodeSessionTopology } from "../src/main/herdr/wire";
import type { HostView, LayoutUpdateEvent } from "../src/shared/ipc-contract";
import type { PaneLayout } from "../src/shared/pane-layout";
import { tileFocusKey } from "../src/shared/tile-focus";
import type { ViewCommand } from "../src/shared/view-commands";
import { HookHost, elements } from "./support/fake-hooks";
import { areaTree, shownPane, slimTileProps, tilePanes } from "./support/pane-area";

vi.mock("react", async (importOriginal) => {
  const actual = await importOriginal<typeof import("react")>();
  const { fakeReact } = await import("./support/fake-hooks");
  const hooks = { ...fakeReact, useLayoutEffect: fakeReact.useEffect };
  return { ...actual, ...hooks, default: { ...actual, ...hooks } };
});

const { App } = await import("../src/renderer/App");
const { layoutStore } = await import("../src/renderer/split/layout-store");
const { SplitView } = await import("../src/renderer/split/SplitView");
const { MainPane } = await import("../src/renderer/components/MainPane");
const { escapeOwners } = await import("../src/renderer/components/escape-owners");

class MemoryStorage {
  readonly values = new Map<string, string>();
  getItem(key: string): string | null {
    return this.values.get(key) ?? null;
  }
  setItem(key: string, value: string): void {
    this.values.set(key, value);
  }
  removeItem(key: string): void {
    this.values.delete(key);
  }
}

const panes = [
  { id: "w1:p1", tab: "w1:t1", agent: "claude" },
  { id: "w1:p2", tab: "w1:t1", agent: "codex" },
  { id: "w1:p3", tab: "w1:t1" },
  { id: "w1:p4", tab: "w1:t1" },
  { id: "w1:p5", tab: "w1:t2", agent: "claude" },
];

const host: HostView = {
  id: "host",
  name: "Mac mini",
  kind: "ssh",
  address: "fixture",
  platform: null,
  state: "connected",
  error: null,
  fetchedAtMs: 0,
  topology: decodeSessionTopology({
    version: "0.9.5",
    protocol: 22,
    workspaces: [{ workspace_id: "w1", number: 1, label: "app", focused: true, pane_count: 5, tab_count: 2, active_tab_id: "w1:t1", agent_status: "idle" }],
    tabs: [
      { tab_id: "w1:t1", workspace_id: "w1", number: 1, label: "workers", focused: true, pane_count: 4, agent_status: "idle" },
      { tab_id: "w1:t2", workspace_id: "w1", number: 2, label: "solo", focused: false, pane_count: 1, agent_status: "idle" },
    ],
    panes: panes.map((pane, index) => ({
      pane_id: pane.id,
      terminal_id: `term${index}`,
      workspace_id: "w1",
      tab_id: pane.tab,
      focused: false,
      cwd: "/fixture",
      ...(pane.agent === undefined ? {} : { agent: pane.agent }),
      agent_status: pane.agent === undefined ? "unknown" : "idle",
      revision: 1,
    })),
    layouts: [],
    agents: panes.filter((pane) => pane.agent !== undefined).map((pane) => ({ pane_id: pane.id, agent: pane.agent, agent_status: "idle" })),
  }),
};

const area = { x: 0, y: 0, width: 134, height: 45 };

function fourPanes(options: { zoomed?: boolean; focused?: string; without?: string } = {}): PaneLayout {
  const focused = options.focused ?? "w1:p1";
  const rects: Record<string, { x: number; y: number; width: number; height: number }> = {
    "w1:p1": { x: 0, y: 0, width: 67, height: 23 },
    "w1:p2": { x: 0, y: 23, width: 67, height: 22 },
    "w1:p3": { x: 67, y: 0, width: 67, height: 23 },
    "w1:p4": { x: 67, y: 23, width: 67, height: 22 },
  };
  if (options.without === "w1:p4") {
    rects["w1:p3"] = { x: 67, y: 0, width: 67, height: 45 };
    delete rects["w1:p4"];
  }
  return {
    tabId: "w1:t1",
    workspaceId: "w1",
    area,
    focusedPaneId: focused,
    panes: Object.entries(rects).map(([paneId, rect]) => ({ paneId, rect, focused: paneId === focused })),
    splits: [
      { id: "split_0_root", direction: "right", ratio: 0.5, rect: area },
      { id: "split_1_0", direction: "down", ratio: 0.5, rect: { x: 0, y: 0, width: 67, height: 45 } },
      ...(options.without === "w1:p4" ? [] : [{ id: "split_2_1", direction: "down", ratio: 0.5, rect: { x: 67, y: 0, width: 67, height: 45 } }]),
    ],
    zoomed: options.zoomed ?? false,
  };
}

interface Key {
  key: string;
  code?: string;
  metaKey?: boolean;
  ctrlKey?: boolean;
  altKey?: boolean;
  shiftKey?: boolean;
  repeat?: boolean;
  defaultPrevented?: boolean;
}

const named = (tree: unknown, name: string) =>
  elements(tree).filter((candidate) => typeof candidate.type === "function" && (candidate.type as { name: string }).name === name);
const one = (tree: unknown, name: string) => named(tree, name)[0];

const isElement = (node: unknown): node is { type: unknown; key?: string | null; props: Record<string, unknown> } =>
  typeof node === "object" && node !== null && "type" in node && "props" in node;
const typeName = (type: unknown): string => (typeof type === "string" ? type : ((type as { name?: string }).name ?? "?"));

/**
 * Where React keeps an element: every element type from the root down, each
 * fixed child by its place and each child of a list by its key (what decides
 * whether React keeps a component or makes it again). Null when not found.
 */
function identityPath(tree: unknown, match: (element: { type: unknown; props: Record<string, unknown> }) => boolean): string | null {
  const walk = (node: unknown, path: string[]): string | null => {
    if (!isElement(node)) return null;
    const here = [...path, typeName(node.type)];
    if (match(node)) return here.join(" > ");
    const children = node.props["children"];
    const list = Array.isArray(children) ? children : [children];
    for (const [index, child] of list.entries()) {
      if (Array.isArray(child)) {
        for (const item of child) {
          const found = walk(item, [...here, `[${String((item as { key?: unknown } | null)?.key)}]`]);
          if (found !== null) return found;
        }
      } else {
        const found = walk(child, [...here, `#${index}`]);
        if (found !== null) return found;
      }
    }
    return null;
  };
  return walk(tree, []);
}

let cleanup: (() => void) | null = null;

beforeEach(() => {
  layoutStore.reset();
  escapeOwners.reset();
});

afterEach(() => {
  cleanup?.();
  cleanup = null;
  vi.unstubAllGlobals();
});

async function window_() {
  const storage = new MemoryStorage();
  const sent: string[] = [];
  let layoutListener: ((event: LayoutUpdateEvent) => void) | null = null;
  let viewListener: ((command: ViewCommand) => void) | null = null;
  const keyListeners: ((event: unknown) => void)[] = [];
  const doc = { activeElement: null as unknown, body: { classList: { add: () => undefined, remove: () => undefined } }, fonts: { ready: new Promise(() => undefined) }, querySelector: () => null };
  const bridge = {
    appInfo: async () => ({ version: "0.0.0", platform: "darwin", demo: false, capture: false, updates: { enabled: false, feedUrl: "" } }),
    listHosts: async () => [host],
    onHostsChanged: () => () => undefined,
    onAppCommand: () => () => undefined,
    onViewCommand: (listener: (command: ViewCommand) => void) => {
      viewListener = listener;
      return () => undefined;
    },
    ghosttyInfo: async () => ({ shown: false }),
    appCommandDone: () => undefined,
    onChatUpdate: () => () => undefined,
    openChat: (...args: unknown[]) => sent.push(`openChat ${JSON.stringify(args.slice(0, 3))}`),
    closeChat: (...args: unknown[]) => sent.push(`closeChat ${JSON.stringify(args)}`),
    setChatFollowing: () => undefined,
    startCommands: () => Promise.resolve({ status: { type: "absent" }, commands: {}, refused: {} }),
    watchLayout: () => undefined,
    onLayoutUpdate: (listener: (event: LayoutUpdateEvent) => void) => {
      layoutListener = listener;
      return () => undefined;
    },
    paneAction: (...args: unknown[]) => {
      sent.push(`paneAction ${JSON.stringify(args)}`);
      return Promise.resolve({ paneId: null });
    },
  };
  vi.stubGlobal("window", {
    herdrDesktop: bridge,
    addEventListener: (type: string, listener: (event: unknown) => void) => {
      if (type === "keydown") keyListeners.push(listener);
    },
    removeEventListener: (type: string, listener: (event: unknown) => void) => {
      const at = keyListeners.indexOf(listener);
      if (type === "keydown" && at >= 0) keyListeners.splice(at, 1);
    },
    localStorage: storage,
    sessionStorage: new MemoryStorage(),
    getSelection: () => null,
  });
  vi.stubGlobal("localStorage", storage);
  vi.stubGlobal("document", doc);
  vi.stubGlobal("requestAnimationFrame", (run: () => void) => setTimeout(run, 0));
  vi.stubGlobal("CSS", { escape: (value: string) => value });
  const app = new HookHost(App as (props: object) => unknown, {});
  app.render();
  for (let i = 0; i < 10; i += 1) await Promise.resolve();
  cleanup = () => app.unmount();
  const split = () => one(app.tree, "SplitView")?.props as Record<string, unknown> & { tiles: { paneId: string; covered?: boolean; frame: object }[] };
  return {
    app,
    storage,
    sent,
    doc,
    paneActions: () => sent.filter((line) => line.startsWith("paneAction")),
    select: (paneId: string) => (one(app.tree, "Sidebar")!.props["onSelect"] as (h: string, p: string) => void)("host", paneId),
    layout: (layout: PaneLayout, paneId = "w1:p1") => layoutListener!({ hostId: "host", paneId, tabId: layout.tabId, layout, error: null }),
    split,
    view: (command: ViewCommand) => viewListener!(command),
    sidebar: () => one(app.tree, "Sidebar")!.props as { selectedKey: string | null; shownKeys?: ReadonlySet<string> },
    key: (key: Key) => {
      let prevented = key.defaultPrevented === true;
      const event = {
        metaKey: false,
        ctrlKey: false,
        altKey: false,
        shiftKey: false,
        repeat: false,
        isComposing: false,
        ...key,
        get defaultPrevented() {
          return prevented;
        },
        preventDefault: vi.fn(() => (prevented = true)),
        stopPropagation: vi.fn(),
      };
      for (const listener of keyListeners.slice()) listener(event);
      return event;
    },
  };
}

const nextTask = () => new Promise((resolve) => setTimeout(resolve, 0));

describe("one pane area for one tile or four", () => {
  it("a pane's tile keeps its place in the tree alone, in the split, filling the area and back: nothing is made again", async () => {
    const w = await window_();
    w.select("w1:p1");
    const isP1 = (element: { type: unknown; props: Record<string, unknown> }) =>
      typeName(element.type) === "MainPane" && (element.props["row"] as { paneID?: string } | undefined)?.paneID === "w1:p1";
    const isArea = (element: { type: unknown }) => typeName(element.type) === "SplitView";
    const snapshot = () => ({ area: identityPath(w.app.tree, isArea), tile: identityPath(areaTree(w.app.tree), isP1) });
    // Alone (no layout yet).
    const alone = snapshot();
    expect(alone.area).not.toBeNull();
    expect(alone.tile).toContain("[w1:p1]");
    // The tab's four tiles.
    w.layout(fourPanes());
    const split = snapshot();
    expect(split).toEqual(alone);
    // Focus tile, and back.
    w.key({ key: "Enter", code: "Enter", metaKey: true, altKey: true });
    expect(w.split()["maximizedPaneId"]).toBe("w1:p1");
    expect(snapshot()).toEqual(alone);
    w.key({ key: "Enter", code: "Enter", metaKey: true, altKey: true });
    expect(w.split()["maximizedPaneId"]).toBeNull();
    expect(snapshot()).toEqual(alone);
    // Every other tile kept its place too while one filled the area.
    const others = () => ["w1:p2", "w1:p3", "w1:p4"].map((paneId) => identityPath(areaTree(w.app.tree), (element) => (element as { key?: unknown }).key === paneId));
    const before = others();
    w.key({ key: "Enter", code: "Enter", metaKey: true, altKey: true });
    expect(others()).toEqual(before);
    // Nothing was asked of Herdr, and no Chat was closed or opened again for any of it.
    expect(w.paneActions()).toEqual([]);
  });

  it("inside the tile, its Chat, box and terminal keep their places whether it is alone, one of several, or filling the area", () => {
    vi.stubGlobal("window", { herdrDesktop: { startCommands: () => Promise.resolve({ status: { type: "absent" }, commands: {}, refused: {} }) }, innerHeight: 900, getSelection: () => null });
    const row = { paneID: "w1:p1", name: "claude", kind: "claude", isAgent: true, glyph: "idle", status: "idle", cwd: "/fixture", workspaceLabel: "app", workspaceID: "w1", tabID: "w1:t1" };
    const look = (tile: Record<string, unknown>, view: string) => {
      const props = slimTileProps({ host, row, view });
      const pane = new HookHost(MainPane as (props: object) => unknown, { ...props, tile: { ...(props["tile"] as object), ...tile } });
      pane.render();
      const where = (name: string) => identityPath(pane.tree, (element) => typeName(element.type) === name);
      const result = { chat: where("ChatView"), box: where("Composer"), terminal: where("TerminalTab"), root: (pane.tree as { type: unknown }).type };
      pane.unmount();
      return result;
    };
    const slim = look({}, "chat");
    expect(slim.chat).not.toBeNull();
    expect(look({ lone: true }, "chat")).toEqual(slim);
    expect(look({ maximized: true }, "chat")).toEqual(slim);
    expect(look({ focused: false }, "chat")).toEqual(slim);
    const terminal = look({}, "terminal");
    expect(terminal.terminal).not.toBeNull();
    expect(look({ lone: true }, "terminal").terminal).toBe(terminal.terminal);
    expect(look({ maximized: true }, "terminal").terminal).toBe(terminal.terminal);
  });

  it("a tile's Chat has its own feed alone or not, so going between one tile and several opens no other", async () => {
    vi.stubGlobal("window", { herdrDesktop: {}, innerHeight: 900, getSelection: () => null });
    const row = { paneID: "w1:p1", name: "claude", kind: "claude", isAgent: true, glyph: "idle", status: "idle", cwd: "/fixture", workspaceLabel: "app" };
    for (const lone of [true, false]) {
      const props = slimTileProps({ host, row, view: "chat" });
      const pane = new HookHost(MainPane as (props: object) => unknown, { ...props, tile: { ...(props["tile"] as object), lone } });
      pane.render();
      expect(one(pane.tree, "ChatView")!.props["tile"]).toBe(true);
      pane.unmount();
    }
  });
});

describe("Focus tile", () => {
  it("⌥⌘↩ fills the area with the focused tile and back; held down it toggles once; kept per machine and tab; nothing sent to Herdr", async () => {
    const w = await window_();
    w.select("w1:p3");
    w.layout(fourPanes(), "w1:p3");
    const on = w.key({ key: "Enter", metaKey: true, altKey: true });
    expect(on.preventDefault).toHaveBeenCalled();
    expect(w.split()["maximizedPaneId"]).toBe("w1:p3");
    expect(w.split().tiles.map((tile) => [tile.paneId, tile.covered === true])).toEqual([
      ["w1:p1", true],
      ["w1:p2", true],
      ["w1:p3", false],
      ["w1:p4", true],
    ]);
    expect(Array.from(w.sidebar().shownKeys ?? [])).toEqual(["host/w1:p3"]);
    expect(JSON.parse(w.storage.getItem(tileFocusKey)!)).toEqual({ "host|w1:t1": "w1:p3" });
    // Auto-repeat while held: nothing more.
    w.key({ key: "Enter", metaKey: true, altKey: true, repeat: true });
    expect(w.split()["maximizedPaneId"]).toBe("w1:p3");
    // Another tab and back: still filled (kept per tab).
    w.select("w1:p5");
    w.select("w1:p3");
    expect(w.split()["maximizedPaneId"]).toBe("w1:p3");
    // The view menu's press of the same chord comes too on the Mac: one toggle for both.
    w.key({ key: "Enter", metaKey: true, altKey: true });
    w.view("focus-tile");
    expect(w.split()["maximizedPaneId"]).toBeNull();
    expect(JSON.parse(w.storage.getItem(tileFocusKey)!)).toEqual({});
    expect(w.paneActions()).toEqual([]);
  });

  it("⌘1–⌘4 and a sidebar click on a sibling move which tile fills the area; nothing snaps back", async () => {
    const w = await window_();
    w.select("w1:p1");
    w.layout(fourPanes());
    w.key({ key: "Enter", metaKey: true, altKey: true });
    w.key({ key: "&", code: "Digit2", metaKey: true });
    expect(w.split()).toMatchObject({ maximizedPaneId: "w1:p2", focusedPaneId: "w1:p2" });
    w.select("w1:p4");
    expect(w.sidebar().selectedKey).toBe("host/w1:p4");
    expect(w.split()).toMatchObject({ maximizedPaneId: "w1:p4", focusedPaneId: "w1:p4" });
    expect(JSON.parse(w.storage.getItem(tileFocusKey)!)).toEqual({ "host|w1:t1": "w1:p4" });
  });

  it("the tile's button, a double-click on its header, the split header's Restore split and View › Restore Split", async () => {
    const w = await window_();
    w.select("w1:p1");
    w.layout(fourPanes());
    const tileOf = (paneId: string) => tilePanes(w.app.tree).find((pane) => (pane.props["row"] as { paneID: string }).paneID === paneId)!;
    // The button on w1:p3's header: it is focused and fills the area.
    (tileOf("w1:p3").props["tile"] as { onToggleMaximize(): void }).onToggleMaximize();
    expect(w.split()).toMatchObject({ maximizedPaneId: "w1:p3", focusedPaneId: "w1:p3" });
    expect(w.sidebar().selectedKey).toBe("host/w1:p3");
    // The split header's Restore split.
    const restore = elements(areaTree(w.app.tree)).find((element) => element.type === "button" && String(element.props["className"]).includes("restore-split"))!;
    (restore.props["onClick"] as () => void)();
    expect(w.split()["maximizedPaneId"]).toBeNull();
    // A double-click on the header's own surface (not one of its buttons).
    const pane = new HookHost(MainPane as (props: object) => unknown, tileOf("w1:p2").props);
    pane.render();
    const header = elements(pane.tree).find((element) => element.props["className"] === "tile-h")!;
    (header.props["onDoubleClick"] as (event: unknown) => void)({ target: { closest: () => null } });
    expect(w.split()["maximizedPaneId"]).toBe("w1:p2");
    // On one of its buttons: nothing.
    (header.props["onDoubleClick"] as (event: unknown) => void)({ target: { closest: () => ({}) } });
    expect(w.split()["maximizedPaneId"]).toBe("w1:p2");
    pane.unmount();
    w.view("restore-split");
    expect(w.split()["maximizedPaneId"]).toBeNull();
    expect(w.paneActions()).toEqual([]);
  });

  it("Esc restores the split last of all: not when Stop or another handler took it, something on top owns Esc, or the focus is in a terminal", async () => {
    const w = await window_();
    w.select("w1:p1");
    w.layout(fourPanes());
    w.key({ key: "Enter", metaKey: true, altKey: true });
    // A handler took the key (a working agent's Stop, a take-back): the split stays filled.
    w.key({ key: "Escape", defaultPrevented: true });
    await nextTask();
    expect(w.split()["maximizedPaneId"]).toBe("w1:p1");
    // Taken by a later handler of the same key: still filled.
    const taken = w.key({ key: "Escape" });
    taken.preventDefault();
    await nextTask();
    expect(w.split()["maximizedPaneId"]).toBe("w1:p1");
    // A menu or dialog on top owns Esc.
    const release = escapeOwners.hold();
    w.key({ key: "Escape" });
    await nextTask();
    expect(w.split()["maximizedPaneId"]).toBe("w1:p1");
    release();
    escapeOwners.reset();
    // In a terminal, Esc is its program's.
    w.doc.activeElement = { closest: (selector: string) => (selector === ".term-host" ? {} : null) };
    w.key({ key: "Escape" });
    await nextTask();
    expect(w.split()["maximizedPaneId"]).toBe("w1:p1");
    w.doc.activeElement = null;
    // With a modifier: not Esc.
    w.key({ key: "Escape", shiftKey: true });
    await nextTask();
    expect(w.split()["maximizedPaneId"]).toBe("w1:p1");
    // Nothing else took it: the split again.
    w.key({ key: "Escape" });
    await nextTask();
    expect(w.split()["maximizedPaneId"]).toBeNull();
  });

  it("the filled tile's pane closed (here or in Herdr) brings the split back", async () => {
    const w = await window_();
    w.select("w1:p4");
    w.layout(fourPanes(), "w1:p4");
    w.key({ key: "Enter", metaKey: true, altKey: true });
    expect(w.split()["maximizedPaneId"]).toBe("w1:p4");
    // Herdr's layout without it (closed in Herdr's TUI); the window selects another of the tab.
    w.layout(fourPanes({ without: "w1:p4" }), "w1:p4");
    w.select("w1:p3");
    expect(w.split()["maximizedPaneId"]).toBeNull();
    expect(w.storage.getItem(tileFocusKey)).toBe("{}");
  });

  it("does nothing for a one-pane tab: the chord is the window's, no box gets it to send", async () => {
    const w = await window_();
    w.select("w1:p5");
    const event = w.key({ key: "Enter", metaKey: true, altKey: true });
    expect(event.preventDefault).toHaveBeenCalled();
    expect(w.split()["lone"]).not.toBeNull();
    expect(w.storage.getItem(tileFocusKey)).toBeNull();
  });
});

describe("Herdr's zoom", () => {
  it("never moves the selection: a sibling picked in a zoomed tab stays picked, layout after layout", async () => {
    const w = await window_();
    w.select("w1:p1");
    w.layout(fourPanes({ zoomed: true, focused: "w1:p1" }));
    w.select("w1:p3");
    for (let i = 0; i < 3; i += 1) w.layout(fourPanes({ zoomed: true, focused: "w1:p1" }), "w1:p3");
    expect(w.sidebar().selectedKey).toBe("host/w1:p3");
    expect(w.split()).toMatchObject({ focusedPaneId: "w1:p3", maximizedPaneId: "w1:p3", herdrZoomed: true });
    // The chip in the split header, with its Unzoom.
    const chip = elements(areaTree(w.app.tree)).find((element) => element.props["className"] === "zoomed-chip")!;
    expect(chip.type).toBe("button");
    expect(elements(chip).length).toBeGreaterThan(0);
    // Restore split here over Herdr's zoom: the split shows, Herdr is not asked, the chip stays.
    w.key({ key: "Escape" });
    await nextTask();
    expect(w.split()).toMatchObject({ maximizedPaneId: null, herdrZoomed: true });
    expect(w.paneActions()).toEqual([]);
    // Herdr unzooms: what was kept for the split over its zoom ends with it.
    w.layout(fourPanes({ focused: "w1:p1" }), "w1:p3");
    expect(w.storage.getItem(tileFocusKey)).toBe("{}");
  });
});

describe("the pane area's own parts", () => {
  const base = () => ({
    host,
    layout: fourPanes(),
    title: "workers · app",
    focusedPaneId: "w1:p1",
    lone: null,
    focusSignal: 0,
    mac: true,
    fontSize: 13,
    boxShown: false,
    onBoxShown: () => undefined,
    onFocus: () => undefined,
    onView: () => undefined,
    onClose: () => undefined,
    onSplitMenu: () => undefined,
    onResizing: vi.fn(),
    onResize: vi.fn(),
    onResizeCancel: vi.fn(),
  });
  const rowOf = (paneID: string) => ({ paneID, name: paneID, kind: "shell", isAgent: false, glyph: "shell", status: "idle", workspaceLabel: "app" });
  const full = { left: 0, top: 0, width: 1, height: 1 };

  it("a covered tile is inert and hidden from assistive tech, at its own place; the filled one fills the area", () => {
    const view = new HookHost(SplitView as (props: object) => unknown, {
      ...base(),
      dividers: [],
      focusedPaneId: "w1:p2",
      maximizedPaneId: "w1:p2",
      tiles: [
        { paneId: "w1:p1", index: 0, frame: { left: 0, top: 0, width: 0.5, height: 0.5 }, covered: true, row: rowOf("w1:p1"), view: "terminal" },
        { paneId: "w1:p2", index: 1, frame: full, row: rowOf("w1:p2"), view: "terminal" },
      ],
    });
    view.render();
    const sections = elements(view.tree).filter((element) => element.type === "section");
    expect(sections.map((section) => [(section as { key?: unknown }).key, section.props["className"], section.props["inert"], section.props["aria-hidden"] ?? null])).toEqual([
      ["w1:p1", "tile covered", true, true],
      ["w1:p2", "tile focused max", false, null],
    ]);
    expect(sections[0]!.props["style"]).toMatchObject({ width: "50.0000%", height: "50.0000%" });
    expect(sections[1]!.props["style"]).toMatchObject({ left: "0.0000%", top: "0.0000%", width: "100.0000%", height: "100.0000%" });
    view.unmount();
  });

  it("a divider takes the keyboard: focusable, its value read out, arrow keys resize; a double-click sets half and half", () => {
    const props = { ...base(), dividers: [{ splitId: "split_0_root", direction: "right" as const, frame: full, at: 0.5, extent: 134, firstPaneId: "w1:p1" }], tiles: [] };
    const view = new HookHost(SplitView as (props: object) => unknown, props);
    view.render();
    const divider = elements(view.tree).find((element) => element.props["role"] === "separator")!;
    expect(divider.props).toMatchObject({ tabIndex: 0, "aria-valuenow": 50, "aria-valuemin": 0, "aria-valuemax": 100, "aria-orientation": "vertical" });
    expect(String(divider.props["aria-label"])).toMatch(/^Resize /);
    const press = (key: string, shiftKey = false) => {
      const event = { key, shiftKey, preventDefault: vi.fn(), stopPropagation: vi.fn() };
      (divider.props["onKeyDown"] as (event: unknown) => void)(event);
      return event;
    };
    expect(press("ArrowRight").preventDefault).toHaveBeenCalled();
    expect(props.onResize.mock.calls.at(-1)![1]).toBeCloseTo(0.52, 5);
    expect((props.onResize.mock.calls.at(-1)![0] as { divider: { splitId: string }; hostId: string }).divider.splitId).toBe("split_0_root");
    press("ArrowLeft", true);
    expect(props.onResize.mock.calls.at(-1)![1]).toBeCloseTo(0.4, 5);
    // Across its direction: not its key.
    expect(press("ArrowUp").preventDefault).not.toHaveBeenCalled();
    expect(props.onResize).toHaveBeenCalledTimes(2);
    (divider.props["onDoubleClick"] as () => void)();
    expect(props.onResize.mock.calls.at(-1)![1]).toBe(0.5);
    view.unmount();
  });

  it("a drag shows the pointer's latest place once a frame, measuring the area again each time", async () => {
    const listeners = new Map<string, ((event: unknown) => void)[]>();
    vi.stubGlobal("window", {
      addEventListener: (type: string, listener: (event: unknown) => void) => listeners.set(type, [...(listeners.get(type) ?? []), listener]),
      removeEventListener: () => undefined,
    });
    vi.stubGlobal("document", { body: { classList: { add: () => undefined, remove: () => undefined } }, visibilityState: "visible" });
    vi.stubGlobal("requestAnimationFrame", (run: () => void) => setTimeout(run, 0));
    const props = { ...base(), dividers: [{ splitId: "split_0_root", direction: "right" as const, frame: full, at: 0.5, extent: 134, firstPaneId: "w1:p1" }], tiles: [] };
    const view = new HookHost(SplitView as (props: object) => unknown, props);
    view.render();
    let width = 1000;
    const tiles = elements(view.tree).find((element) => element.props["className"] === "tiles")!;
    (tiles.props["ref"] as { current: unknown }).current = { getBoundingClientRect: () => ({ left: 0, top: 0, width, height: 800 }) };
    const divider = elements(view.tree).find((element) => element.props["role"] === "separator")!;
    (divider.props["onPointerDown"] as (event: unknown) => void)({ button: 0, preventDefault: () => undefined, clientX: 500, clientY: 100 });
    const move = (clientX: number) => listeners.get("pointermove")!.forEach((listener) => listener({ clientX, clientY: 100 }));
    move(550);
    move(600);
    move(650);
    expect(props.onResizing).not.toHaveBeenCalled();
    await nextTask();
    expect(props.onResizing).toHaveBeenCalledTimes(1);
    expect(props.onResizing.mock.calls[0]![1]).toBeCloseTo(0.65, 5);
    // The window narrower mid-drag: the pointer is read against the area as it is now.
    width = 800;
    move(600);
    await nextTask();
    expect(props.onResizing.mock.calls.at(-1)![1]).toBeCloseTo(0.75, 5);
    view.unmount();
  });

  it("past 4 panes: the overflow strip names the others, each a button that brings it in", () => {
    const onOverflow = vi.fn();
    const view = new HookHost(SplitView as (props: object) => unknown, {
      ...base(),
      dividers: [],
      tiles: [{ paneId: "w1:p1", index: 0, frame: full, row: rowOf("w1:p1"), view: "terminal" }],
      overflow: [
        { paneId: "w1:p8", row: rowOf("w1:p8") },
        { paneId: "w1:p9", row: null },
      ],
      onOverflow,
    });
    view.render();
    const strip = elements(view.tree).find((element) => element.type === "nav")!;
    expect(strip.props["aria-label"]).toBe("More panes in this tab");
    const buttons = elements(strip).filter((element) => element.type === "button");
    expect(buttons.map((button) => (button as { key?: unknown }).key)).toEqual(["w1:p8", "w1:p9"]);
    (buttons[1]!.props["onClick"] as () => void)();
    expect(onOverflow).toHaveBeenCalledWith("w1:p9");
    expect(elements(view.tree).some((element) => element.props["children"] === "3 panes, 1 shown")).toBe(true);
    view.unmount();
  });

  it("the tab's only tile has the full header and no tile frame; the area draws no split header", async () => {
    const w = await window_();
    w.select("w1:p5");
    const pane = shownPane(w.app.tree)!;
    expect(pane.props["tile"]).toMatchObject({ lone: true, focused: true });
    const tree = areaTree(w.app.tree);
    expect(elements(tree).find((element) => element.type === "main")!.props["className"]).toBe("main area");
    expect(elements(tree).find((element) => element.type === "section")!.props["className"]).toBe("tile lone");
    expect(elements(tree).some((element) => String(element.props["className"]).includes("split-h"))).toBe(false);
  });
});
