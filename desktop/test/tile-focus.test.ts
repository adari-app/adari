// Focus tile and the split's keys, the pure parts: a tile filling the area
// (decideTiles' maximize, every other tile kept where it was, covered), what is
// kept per machine and tab (TileFocus), the 4 shown past 4 panes, the digit
// keys by their place (event.code), ⌥⌘↩, a divider's arrow keys, and F6's
// regions (with the focus each region had last).

import { describe, expect, it } from "vitest";

import { isFocusTileShortcut, regionShortcut, tileShortcut, type ShortcutKey } from "../src/shared/app-keys";
import { decideTiles, maximizedTile, neighbourTile, overflowSlots, pruneTree, tileTree, wholeArea, type Divider, type PaneLayout } from "../src/shared/pane-layout";
import { nextRegion, regionOf } from "../src/shared/region-cycle";
import { TileFocus, tileFocusKey } from "../src/shared/tile-focus";
import { isViewCommand, nextFontSize } from "../src/shared/view-commands";
import { viewMenuItems } from "../src/main/view-menu";
import { nudgedAt } from "../src/renderer/split/SplitView";
import { RegionFocus } from "../src/renderer/region-focus";

const area = { x: 0, y: 0, width: 134, height: 45 };

/** Two columns, each split down: p1 over p2 on the left, p3 over p4 on the right. */
function four(options: { zoomed?: boolean; focused?: string; tabId?: string } = {}): PaneLayout {
  const focused = options.focused ?? "p1";
  const rects: Record<string, { x: number; y: number; width: number; height: number }> = {
    p1: { x: 0, y: 0, width: 67, height: 23 },
    p2: { x: 0, y: 23, width: 67, height: 22 },
    p3: { x: 67, y: 0, width: 67, height: 23 },
    p4: { x: 67, y: 23, width: 67, height: 22 },
  };
  return {
    tabId: options.tabId ?? "t1",
    workspaceId: "w1",
    area,
    focusedPaneId: focused,
    panes: Object.entries(rects).map(([paneId, rect]) => ({ paneId, rect, focused: paneId === focused })),
    splits: [
      { id: "split_0_root", direction: "right", ratio: 0.5, rect: area },
      { id: "split_1_0", direction: "down", ratio: 0.5, rect: { x: 0, y: 0, width: 67, height: 45 } },
      { id: "split_2_1", direction: "down", ratio: 0.5, rect: { x: 67, y: 0, width: 67, height: 45 } },
    ],
    zoomed: options.zoomed ?? false,
  };
}

class MemoryStorage {
  readonly values = new Map<string, string>();
  getItem(key: string): string | null {
    return this.values.get(key) ?? null;
  }
  setItem(key: string, value: string): void {
    this.values.set(key, value);
  }
}

describe("Focus tile in the tile decision", () => {
  it("the kept tile fills the area; the others stay in the tree at their own places, covered; no dividers", () => {
    const decision = decideTiles(four(), "p3", { maximized: "p3" });
    if (decision.kind !== "tiles") throw new Error("expected tiles");
    expect(decision.maximizedPaneId).toBe("p3");
    expect(decision.herdrZoomed).toBe(false);
    expect(decision.dividers).toEqual([]);
    const byPane = new Map(decision.tiles.map((tile) => [tile.paneId, tile]));
    expect(byPane.get("p3")).toMatchObject({ frame: wholeArea, covered: false, place: { left: 0.5, top: 0, width: 0.5 } });
    for (const paneId of ["p1", "p2", "p4"]) {
      const tile = byPane.get(paneId)!;
      expect(tile.covered, paneId).toBe(true);
      // Its own size kept (a terminal hidden at zero size would be resized on the machine).
      expect(tile.frame, paneId).toEqual(tile.place);
      expect(tile.frame.width * tile.frame.height, paneId).toBeGreaterThan(0);
    }
    // Every pane of the tab is still a tile, in Herdr's order.
    expect(decision.tiles.map((tile) => tile.paneId)).toEqual(["p1", "p2", "p3", "p4"]);
  });

  it("follows the selection within the tab: the selected tile fills the area while one is kept", () => {
    expect(decideTiles(four(), "p2", { maximized: "p3" })).toMatchObject({ kind: "tiles", focusedPaneId: "p2", maximizedPaneId: "p2" });
  });

  it("a kept pane the tab no longer lists, or nothing kept: the split", () => {
    expect(decideTiles(four(), "p1", { maximized: "gone" })).toMatchObject({ kind: "tiles", maximizedPaneId: null });
    expect(decideTiles(four(), "p1")).toMatchObject({ kind: "tiles", maximizedPaneId: null });
    const split = decideTiles(four(), "p1");
    if (split.kind !== "tiles") throw new Error("expected tiles");
    expect(split.tiles.every((tile) => !tile.covered && tile.frame === tile.place)).toBe(true);
    expect(split.dividers).toHaveLength(3);
  });

  it("maximizedTile: a kept pane, Herdr's zoom, the split asked for over it, and a one-pane tab", () => {
    expect(maximizedTile(four(), "p1", undefined)).toBeNull();
    expect(maximizedTile(four(), "p1", "p4")).toBe("p1");
    expect(maximizedTile(four({ zoomed: true, focused: "p4" }), "p1", undefined)).toBe("p1");
    expect(maximizedTile(four({ zoomed: true }), "p1", null)).toBeNull();
    expect(maximizedTile(null, "p1", "p1")).toBeNull();
    const one: PaneLayout = { ...four(), panes: [four().panes[0]!], splits: [] };
    expect(maximizedTile(one, "p1", "p1")).toBeNull();
    // A pane the layout does not list (another tab's) fills nothing.
    expect(maximizedTile(four(), "elsewhere", "p1")).toBeNull();
  });

  it("moving between tiles reads their places in the split, so ⌃⌘ arrows work the same while one fills the area", () => {
    const decision = decideTiles(four(), "p1", { maximized: "p1" });
    if (decision.kind !== "tiles") throw new Error("expected tiles");
    expect(neighbourTile(decision.tiles, "p1", "right")).toBe("p3");
    expect(neighbourTile(decision.tiles, "p1", "down")).toBe("p2");
  });
});

describe("what a window keeps for each tab's Focus tile", () => {
  it("per machine and tab, across a restart (the same storage read again)", () => {
    const storage = new MemoryStorage();
    const focus = new TileFocus(storage);
    focus.set("mini", "t1", "p3");
    focus.set("studio", "t1", "p9");
    focus.set("mini", "t2", null);
    const again = new TileFocus(storage);
    expect(again.get("mini", "t1")).toBe("p3");
    expect(again.get("studio", "t1")).toBe("p9");
    expect(again.get("mini", "t2")).toBeNull();
    expect(again.get("mini", "t3")).toBeUndefined();
    expect(JSON.parse(storage.getItem(tileFocusKey)!)).toEqual({ "mini|t1": "p3", "studio|t1": "p9", "mini|t2": null });
    again.set("mini", "t1", undefined);
    expect(new TileFocus(storage).get("mini", "t1")).toBeUndefined();
  });

  it("reads past a broken or foreign value: nothing kept for it", () => {
    const storage = new MemoryStorage();
    storage.setItem(tileFocusKey, "{not json");
    expect(new TileFocus(storage).get("mini", "t1")).toBeUndefined();
    storage.setItem(tileFocusKey, JSON.stringify({ "mini|t1": 3, "mini|t2": "", "mini|t3": "p1" }));
    const focus = new TileFocus(storage);
    expect([focus.get("mini", "t1"), focus.get("mini", "t2"), focus.get("mini", "t3")]).toEqual([undefined, undefined, "p1"]);
    expect(new TileFocus(null).get("mini", "t1")).toBeUndefined();
  });

  it("toggles on the selected pane and back; back over Herdr's zoom keeps the split asked for until that zoom ends", () => {
    const focus = new TileFocus(new MemoryStorage());
    let changes = 0;
    focus.subscribe(() => (changes += 1));
    focus.toggle("mini", four(), "p2", false);
    expect(focus.get("mini", "t1")).toBe("p2");
    focus.toggle("mini", four(), "p2", true);
    expect(focus.get("mini", "t1")).toBeUndefined();
    // Over Herdr's zoom (which would fill the area again): the split is kept as asked.
    focus.toggle("mini", four({ zoomed: true }), "p2", true);
    expect(focus.get("mini", "t1")).toBeNull();
    focus.reconcile("mini", four({ zoomed: true }), "p2");
    expect(focus.get("mini", "t1")).toBeNull();
    focus.reconcile("mini", four(), "p2");
    expect(focus.get("mini", "t1")).toBeUndefined();
    expect(changes).toBe(4);
  });

  it("a kept pane gone from the tab is forgotten; the selection moving in the tab moves it", () => {
    const focus = new TileFocus(new MemoryStorage());
    focus.set("mini", "t1", "p3");
    focus.reconcile("mini", four(), "p4");
    expect(focus.get("mini", "t1")).toBe("p4");
    const without: PaneLayout = { ...four(), panes: four().panes.filter((pane) => pane.paneId !== "p4") };
    focus.reconcile("mini", without, "p4");
    expect(focus.get("mini", "t1")).toBeUndefined();
    // Another tab's layout leaves this one's alone.
    focus.set("mini", "t1", "p1");
    focus.reconcile("mini", four({ tabId: "t2" }), "p9");
    expect(focus.get("mini", "t1")).toBe("p1");
  });
});

describe("past 4 panes", () => {
  it("keeps the 4 shown in place and brings the selected pane into the focused one's place", () => {
    const order = ["a", "b", "c", "d", "e", "f"];
    expect(overflowSlots(order, [], "a")).toEqual(["a", "b", "c", "d"]);
    expect(overflowSlots(order, ["a", "b", "c", "d"], "e", "b")).toEqual(["a", "c", "d", "e"]);
    // No focused pane known: the last place.
    expect(overflowSlots(order, ["a", "b", "c", "d"], "f")).toEqual(["a", "b", "c", "f"]);
    // A pane shown before that is gone: filled in Herdr's order.
    expect(overflowSlots(["a", "c", "d", "e", "f"], ["a", "b", "c", "d"], "a")).toEqual(["a", "c", "d", "e"]);
    // Already shown: nothing moves.
    expect(overflowSlots(order, ["c", "d", "e", "f"], "e", "c")).toEqual(["c", "d", "e", "f"]);
  });

  it("prunes the tree to the panes shown, a split left with one side becoming that side", () => {
    const root = tileTree(four())!;
    expect(pruneTree(root, new Set(["p1", "p2", "p3", "p4"]))).toBe(root);
    const pruned = pruneTree(root, new Set(["p1", "p3", "p4"]))!;
    expect(pruned.type === "split" && pruned.first).toEqual({ type: "pane", paneId: "p1" });
    expect(pruneTree(root, new Set())).toBeNull();
  });
});

describe("keys", () => {
  const key = (k: Partial<ShortcutKey> & { key: string }): ShortcutKey => ({ metaKey: false, ctrlKey: false, altKey: false, shiftKey: false, ...k });

  it("⌘1–⌘4 by the key's place: AZERTY's & (Digit1) is ⌘1, and a digit typed elsewhere is not", () => {
    expect(tileShortcut(key({ key: "&", code: "Digit1", metaKey: true }), true)).toEqual({ type: "tile", index: 0 });
    expect(tileShortcut(key({ key: "é", code: "Digit2", metaKey: true }), true)).toEqual({ type: "tile", index: 1 });
    expect(tileShortcut(key({ key: "'", code: "Digit4", metaKey: true }), true)).toEqual({ type: "tile", index: 3 });
    // QWERTZ and US: the digit itself, at its place.
    expect(tileShortcut(key({ key: "3", code: "Digit3", ctrlKey: true }), false)).toEqual({ type: "tile", index: 2 });
    expect(tileShortcut(key({ key: "5", code: "Digit5", metaKey: true }), true)).toBeNull();
    // The number pad and a digit on another key's place are not tile keys.
    expect(tileShortcut(key({ key: "1", code: "Numpad1", metaKey: true }), true)).toBeNull();
    // A synthetic key without a place: its character.
    expect(tileShortcut(key({ key: "2", metaKey: true }), true)).toEqual({ type: "tile", index: 1 });
    expect(tileShortcut(key({ key: "2", code: "", metaKey: true }), true)).toEqual({ type: "tile", index: 1 });
    // With Option, Shift or the other modifier: not a tile key.
    expect(tileShortcut(key({ key: "1", code: "Digit1", metaKey: true, altKey: true }), true)).toBeNull();
    expect(tileShortcut(key({ key: "!", code: "Digit1", metaKey: true, shiftKey: true }), true)).toBeNull();
  });

  it("⌥⌘↩ (Ctrl+Alt+Enter elsewhere) is Focus tile; Return, ⌘↩, ⇧⌥⌘↩ and ⇧⌘↩ are not", () => {
    expect(isFocusTileShortcut(key({ key: "Enter", metaKey: true, altKey: true }), true)).toBe(true);
    expect(isFocusTileShortcut(key({ key: "Enter", ctrlKey: true, altKey: true }), false)).toBe(true);
    expect(isFocusTileShortcut(key({ key: "Enter" }), true)).toBe(false);
    expect(isFocusTileShortcut(key({ key: "Enter", metaKey: true }), true)).toBe(false);
    expect(isFocusTileShortcut(key({ key: "Enter", metaKey: true, altKey: true, shiftKey: true }), true)).toBe(false);
    expect(isFocusTileShortcut(key({ key: "Enter", metaKey: true, shiftKey: true }), true)).toBe(false);
    expect(isFocusTileShortcut(key({ key: "Enter", ctrlKey: true, altKey: true }), true)).toBe(false);
    expect(isFocusTileShortcut(key({ key: "Enter", metaKey: true, altKey: true }), false)).toBe(false);
  });

  it("F6 and ⇧F6 (with ⌘ or Ctrl too) move between regions", () => {
    expect(regionShortcut(key({ key: "F6" }))).toBe(1);
    expect(regionShortcut(key({ key: "F6", shiftKey: true }))).toBe(-1);
    expect(regionShortcut(key({ key: "F6", metaKey: true }))).toBe(1);
    expect(regionShortcut(key({ key: "F6", ctrlKey: true, shiftKey: true }))).toBe(-1);
    expect(regionShortcut(key({ key: "F6", altKey: true }))).toBeNull();
    expect(regionShortcut(key({ key: "F7" }))).toBeNull();
  });

  it("View › Focus Tile names ⌥⌘↩ (the page takes the key) and Restore Split; both reach the page", () => {
    const sent: string[] = [];
    const items = viewMenuItems((command) => sent.push(command), true);
    const focusTile = items.find((item) => item.label === "Focus Tile")!;
    expect(focusTile).toMatchObject({ accelerator: "Alt+Cmd+Enter", registerAccelerator: false });
    expect(viewMenuItems(() => undefined, false).find((item) => item.label === "Focus Tile")?.accelerator).toBe("Ctrl+Alt+Enter");
    (focusTile.click as () => void)();
    (items.find((item) => item.label === "Restore Split")!.click as () => void)();
    expect(sent).toEqual(["focus-tile", "restore-split"]);
    expect(isViewCommand("focus-tile") && isViewCommand("restore-split")).toBe(true);
    expect(nextFontSize(15, "focus-tile")).toBe(15);
  });
});

describe("a divider's arrow keys", () => {
  const divider = (direction: "right" | "down", at = 0.5, extent = 134): Divider => ({
    splitId: "split_0_root",
    direction,
    frame: wholeArea,
    at,
    extent,
    firstPaneId: "p1",
  });

  it("along its direction only, 2% a step (10% with Shift), never under a cell, within the least share", () => {
    expect(nudgedAt(divider("right"), "ArrowRight", false)).toBeCloseTo(0.52, 5);
    expect(nudgedAt(divider("right"), "ArrowLeft", true)).toBeCloseTo(0.4, 5);
    expect(nudgedAt(divider("right"), "ArrowUp", false)).toBeNull();
    expect(nudgedAt(divider("down", 0.5, 45), "ArrowDown", false)).toBeCloseTo(0.5 + 1 / 45, 5);
    expect(nudgedAt(divider("down"), "ArrowLeft", false)).toBeNull();
    expect(nudgedAt(divider("right", 0.91), "ArrowRight", true)).toBeCloseTo(0.92, 5);
    expect(nudgedAt(divider("right", 0.09), "ArrowLeft", false)).toBeCloseTo(0.08, 5);
  });
});

describe("F6's regions", () => {
  it("in order, only those on screen, wrapping both ways; from none, the first (or the last)", () => {
    expect(nextRegion(["sidebar", "tile", "composer"], "sidebar", 1)).toBe("tile");
    expect(nextRegion(["sidebar", "tile", "composer"], "composer", 1)).toBe("sidebar");
    expect(nextRegion(["sidebar", "tile", "composer"], "sidebar", -1)).toBe("composer");
    expect(nextRegion(["sidebar", "tile", "drawer"], "tile", 1)).toBe("drawer");
    expect(nextRegion(["tile", "sidebar"], null, 1)).toBe("sidebar");
    expect(nextRegion(["sidebar", "tile"], null, -1)).toBe("tile");
    expect(nextRegion(["sidebar", "tile"], "drawer", 1)).toBe("sidebar");
    expect(nextRegion([], null, 1)).toBeNull();
    // The box sits inside its tile's view: the inner one is where the focus is.
    expect(regionOf((region) => region === "tile" || region === "composer")).toBe("composer");
    expect(regionOf(() => false)).toBeNull();
  });

  /** A small page: elements with the selectors they answer, their region roots, focus and inert. */
  function page() {
    const focused: string[] = [];
    let active: Node | null = null;
    const focusOn = (node: Node) => {
      focused.push(node.name);
      active = node;
    };
    class Node {
      readonly attributes = new Map<string, string>();
      constructor(
        readonly name: string,
        readonly roots: Record<string, Node | undefined> = {},
        readonly inert = false,
        readonly tagName = "DIV",
        readonly children: Record<string, Node> = {},
      ) {}
      isConnected = true;
      closest(selector: string): Node | null {
        if (selector === "[inert]") return this.inert ? this : null;
        return Object.entries(this.roots).find(([key]) => selector.includes(key))?.[1] ?? null;
      }
      getClientRects() {
        return { length: 1 };
      }
      querySelector(selector: string): Node | null {
        return Object.entries(this.children).find(([key]) => selector.includes(key))?.[1] ?? null;
      }
      hasAttribute(name: string) {
        return this.attributes.has(name);
      }
      setAttribute(name: string, value: string) {
        this.attributes.set(name, value);
      }
      focus() {
        focusOn(this);
      }
    }
    const sidebar = new Node("sidebar");
    const tile = new Node("tile");
    const composer = new Node("composer");
    const row = new Node("row", { "aside.sb": sidebar }, false, "BUTTON");
    const field = new Node("field", { ".cmp-wrap": composer, "[data-region='tile']": tile }, false, "TEXTAREA");
    const scroller = new Node("scroller", { "[data-region='tile']": tile });
    const link = new Node("link", { "[data-region='tile']": tile }, false, "BUTTON");
    sidebar.children[".row.sel"] = row;
    composer.children["textarea"] = field;
    tile.children[".chat-scroll"] = scroller;
    for (const [root, roots] of [
      [sidebar, { "aside.sb": sidebar }],
      [tile, { "[data-region='tile']": tile }],
      [composer, { ".cmp-wrap": composer, "[data-region='tile']": tile }],
    ] as const)
      Object.assign(root.roots, roots);
    const doc = {
      get activeElement() {
        return active as unknown as Element | null;
      },
      querySelector: (selector: string) =>
        (selector.startsWith("aside.sb") ? sidebar : selector.includes(".cmp-wrap") ? composer : selector.includes("data-region") ? tile : null) as unknown as Element | null,
    };
    return { doc, focused, row, field, scroller, link, focus: (node: Node) => node.focus() };
  }

  it("goes sidebar, the tile's view, its box, around; back to the spot each had last", () => {
    const p = page();
    const regions = new RegionFocus(p.doc);
    p.focus(p.row);
    expect(regions.move(1)).toBe(true);
    // The conversation, made focusable without a Tab stop.
    expect(p.focused.at(-1)).toBe("scroller");
    expect(p.scroller.attributes.get("tabindex")).toBe("-1");
    expect(regions.move(1)).toBe(true);
    expect(p.focused.at(-1)).toBe("field");
    expect(regions.move(1)).toBe(true);
    expect(p.focused.at(-1)).toBe("row");
    // A link clicked in the conversation is remembered: F6 back into the tile lands on it.
    regions.noted(p.link);
    expect(regions.move(-1)).toBe(true);
    expect(p.focused.at(-1)).toBe("field");
    expect(regions.move(-1)).toBe(true);
    expect(p.focused.at(-1)).toBe("link");
    expect(p.link.attributes.has("tabindex")).toBe(false);
  });
});
