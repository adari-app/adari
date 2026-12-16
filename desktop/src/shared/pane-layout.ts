// A tab's split panes: Herdr's layout for the tab
// (`pane.layout`, what `herdr pane layout --pane <id>` prints: the area, each
// pane's rect in cells and whether it is focused, each split's direction, id,
// ratio and rect, the tab, the workspace, and whether a pane is zoomed) made
// into the tile tree the main area draws: nested splits with their direction
// and ratio, panes as leaves, in Herdr's own arrangement, every tile's place a
// fraction of the main area (cells to fractions, so 23 of 45 rows stays 23/45).
//
// What the main area shows for the selected pane: its tab's tiles with that
// pane focused, one tree for one pane or many, so a pane's Chat and terminal
// stay the same view whatever the tab does. A tile can fill the area (Focus
// tile, this window's own; or Herdr's zoom, shown the same way): the others
// stay where they were, covered. Past 4 panes, 4 show and the rest wait in
// the overflow strip. Pure: no Herdr calls here.

/** A rectangle in terminal cells, as Herdr reports it. */
export interface CellRect {
  readonly x: number;
  readonly y: number;
  readonly width: number;
  readonly height: number;
}

/** Herdr splits a pane to the right or down only. */
export type SplitDirection = "right" | "down";

export interface LayoutPane {
  readonly paneId: string;
  readonly rect: CellRect;
  readonly focused: boolean;
}

export interface LayoutSplit {
  readonly id: string;
  /** "right" or "down" as Herdr sends it (kept as sent; the tree reads only those two). */
  readonly direction: string;
  /** The first side's share as Herdr keeps it. */
  readonly ratio: number;
  readonly rect: CellRect;
}

/** One tab's layout (`pane.layout`'s `layout`). */
export interface PaneLayout {
  readonly tabId: string;
  readonly workspaceId: string;
  readonly area: CellRect;
  readonly focusedPaneId: string | null;
  /** In Herdr's order: the tree, first side first. */
  readonly panes: readonly LayoutPane[];
  readonly splits: readonly LayoutSplit[];
  readonly zoomed: boolean;
}

/** The tile tree: a split with two sides, or a pane. */
export type TileNode = TilePaneNode | TileSplitNode;

export interface TilePaneNode {
  readonly type: "pane";
  readonly paneId: string;
}

export interface TileSplitNode {
  readonly type: "split";
  /** Herdr's split id ("split_0_root"), or "cut:<…>" for one read off the rects alone. */
  readonly id: string;
  readonly direction: SplitDirection;
  /** Herdr's ratio for the split. */
  readonly ratio: number;
  /** The first side's share in cells (what is drawn): 23 of 45 rows is 23/45. */
  readonly fraction: number;
  /** The split's length along its direction, in cells (columns for right, rows for down). */
  readonly extent: number;
  readonly first: TileNode;
  readonly second: TileNode;
}

/** A place in the main area, each value a fraction of it (0 to 1). */
export interface Frame {
  readonly left: number;
  readonly top: number;
  readonly width: number;
  readonly height: number;
}

/** One pane's tile. */
export interface Tile {
  readonly paneId: string;
  /** Where it shows: its place in the split, or the whole area when it fills it. */
  readonly frame: Frame;
  /** Its place in the split, filling the area or not (moving between tiles reads these). */
  readonly place: Frame;
  /** Another tile fills the area: this one stays mounted where it was, hidden and inert. */
  readonly covered: boolean;
  /** Its place in Herdr's order (0 for ⌘1). */
  readonly index: number;
}

/** The line between a split's two sides, which a drag moves. */
export interface Divider {
  readonly splitId: string;
  readonly direction: SplitDirection;
  /** The split's whole region. */
  readonly frame: Frame;
  /** Where the line is, as a fraction of the region along the direction. */
  readonly at: number;
  /** The split's length in cells along its direction. */
  readonly extent: number;
  /** A pane on the first side whose edge is the line (the pane a resize names). */
  readonly firstPaneId: string;
}

/** The most panes the main area shows at once (Herdr's workers tabs hold four). */
export const maxTiles = 4;

/** The whole main area. */
export const wholeArea: Frame = { left: 0, top: 0, width: 1, height: 1 };

const isDirection = (value: string): value is SplitDirection => value === "right" || value === "down";

function contains(outer: CellRect, inner: CellRect): boolean {
  return inner.x >= outer.x && inner.y >= outer.y && inner.x + inner.width <= outer.x + outer.width && inner.y + inner.height <= outer.y + outer.height;
}

function union(rects: readonly CellRect[]): CellRect {
  const left = Math.min(...rects.map((rect) => rect.x));
  const top = Math.min(...rects.map((rect) => rect.y));
  const right = Math.max(...rects.map((rect) => rect.x + rect.width));
  const bottom = Math.max(...rects.map((rect) => rect.y + rect.height));
  return { x: left, y: top, width: right - left, height: bottom - top };
}

const start = (rect: CellRect, direction: SplitDirection): number => (direction === "right" ? rect.x : rect.y);
const length = (rect: CellRect, direction: SplitDirection): number => (direction === "right" ? rect.width : rect.height);

/**
 * Where a region's panes part along `direction`: the cell every pane ends at or
 * starts from, with panes on both sides; of several, the one nearest the ratio.
 */
function cutAt(region: CellRect, panes: readonly LayoutPane[], direction: SplitDirection, ratio: number): number | null {
  const from = start(region, direction);
  const to = from + length(region, direction);
  const wanted = from + ratio * (to - from);
  let best: number | null = null;
  const candidates = [...new Set(panes.map((pane) => start(pane.rect, direction)))].filter((cut) => cut > from && cut < to);
  for (const cut of candidates) {
    const before = panes.filter((pane) => start(pane.rect, direction) + length(pane.rect, direction) <= cut);
    const after = panes.filter((pane) => start(pane.rect, direction) >= cut);
    if (before.length === 0 || after.length === 0 || before.length + after.length !== panes.length) continue;
    if (best === null || Math.abs(cut - wanted) < Math.abs(best - wanted)) best = cut;
  }
  return best;
}

function sides(region: CellRect, direction: SplitDirection, cut: number): [CellRect, CellRect] {
  if (direction === "right") {
    return [
      { x: region.x, y: region.y, width: cut - region.x, height: region.height },
      { x: cut, y: region.y, width: region.x + region.width - cut, height: region.height },
    ];
  }
  return [
    { x: region.x, y: region.y, width: region.width, height: cut - region.y },
    { x: region.x, y: cut, width: region.width, height: region.y + region.height - cut },
  ];
}

function build(region: CellRect, panes: readonly LayoutPane[], splits: readonly LayoutSplit[], used: Set<string>): TileNode | null {
  if (panes.length === 0) return null;
  if (panes.length === 1) return { type: "pane", paneId: panes[0]!.paneId };
  // Herdr's split for this region: the largest one inside it not used yet (its rect is the region itself).
  const split = splits
    .filter((candidate) => !used.has(candidate.id) && isDirection(candidate.direction) && contains(region, candidate.rect))
    .sort((a, b) => b.rect.width * b.rect.height - a.rect.width * a.rect.height)[0];
  const order: SplitDirection[] = split === undefined || split.direction === "right" ? ["right", "down"] : ["down", "right"];
  for (const direction of order) {
    const herdrs = split !== undefined && split.direction === direction ? split : undefined;
    const cut = cutAt(region, panes, direction, herdrs?.ratio ?? 0.5);
    if (cut === null) continue;
    if (herdrs !== undefined) used.add(herdrs.id);
    const [firstRegion, secondRegion] = sides(region, direction, cut);
    const first = build(firstRegion, panes.filter((pane) => start(pane.rect, direction) < cut), splits, used);
    const second = build(secondRegion, panes.filter((pane) => start(pane.rect, direction) >= cut), splits, used);
    if (first === null || second === null) return null;
    const extent = length(region, direction);
    const fraction = (cut - start(region, direction)) / extent;
    return {
      type: "split",
      id: herdrs?.id ?? `cut:${direction}:${region.x},${region.y},${region.width},${region.height}`,
      direction,
      ratio: herdrs?.ratio ?? fraction,
      fraction,
      extent,
      first,
      second,
    };
  }
  return null;
}

/**
 * The tile tree for a layout: Herdr's splits where they name the region, the
 * pane rects deciding where each side ends (so the tree holds whatever the
 * answer leaves out). Null for no panes, or rects no split arrangement makes.
 */
export function tileTree(layout: PaneLayout): TileNode | null {
  if (layout.panes.length === 0) return null;
  return build(union(layout.panes.map((pane) => pane.rect)), layout.panes, layout.splits, new Set());
}

function edgeTile(tiles: readonly Tile[], direction: SplitDirection, edge: number): Tile | undefined {
  const near = (a: number, b: number): boolean => Math.abs(a - b) < 1e-6;
  return tiles.find((tile) => (direction === "right" ? near(tile.frame.left + tile.frame.width, edge) : near(tile.frame.top + tile.frame.height, edge)));
}

/**
 * Every tile's frame and every split's divider, the tree's own order (Herdr's).
 * `overrides` gives a split a new fraction (a divider being dragged).
 */
export function tileFrames(root: TileNode, overrides: ReadonlyMap<string, number> = new Map()): { tiles: Tile[]; dividers: Divider[] } {
  const tiles: Tile[] = [];
  const dividers: Divider[] = [];
  const walk = (node: TileNode, frame: Frame): void => {
    if (node.type === "pane") {
      tiles.push({ paneId: node.paneId, frame, place: frame, covered: false, index: tiles.length });
      return;
    }
    const at = overrides.get(node.id) ?? node.fraction;
    const right = node.direction === "right";
    const first: Frame = right ? { ...frame, width: frame.width * at } : { ...frame, height: frame.height * at };
    const second: Frame = right
      ? { ...frame, left: frame.left + frame.width * at, width: frame.width * (1 - at) }
      : { ...frame, top: frame.top + frame.height * at, height: frame.height * (1 - at) };
    const divider = dividers.length;
    dividers.push({ splitId: node.id, direction: node.direction, frame, at, extent: node.extent, firstPaneId: "" });
    const before = tiles.length;
    walk(node.first, first);
    const edge = right ? first.left + first.width : first.top + first.height;
    const touching = edgeTile(tiles.slice(before), node.direction, edge) ?? tiles[tiles.length - 1]!;
    dividers[divider] = { ...dividers[divider]!, firstPaneId: touching.paneId };
    walk(node.second, second);
  };
  walk(root, { left: 0, top: 0, width: 1, height: 1 });
  return { tiles, dividers };
}

/** Why the main area shows one pane alone (no layout yet, a pane the layout does not list, a one-pane tab). */
export type SingleReason = "noLayout" | "notInLayout" | "onePane";

export type TileDecision =
  | {
      readonly kind: "single";
      /** The pane shown: the selected one. */
      readonly paneId: string;
      readonly reason: SingleReason;
      /** The tab's panes as the layout lists them (0 without a layout). */
      readonly paneCount: number;
    }
  | {
      readonly kind: "tiles";
      readonly focusedPaneId: string;
      readonly root: TileNode;
      /** The tiles shown (at most 4), in Herdr's order; a covered one is mounted but hidden. */
      readonly tiles: readonly Tile[];
      /** None while a tile fills the area, or past 4 panes (the tree shown is not Herdr's then). */
      readonly dividers: readonly Divider[];
      readonly paneCount: number;
      /** The tile filling the area (Focus tile, or Herdr's zoom shown so), else null. */
      readonly maximizedPaneId: string | null;
      /** Herdr has the tab zoomed (on `herdrZoomedPaneId` when it names a pane it lists). */
      readonly herdrZoomed: boolean;
      readonly herdrZoomedPaneId: string | null;
      /** Past 4 panes: the tab's other panes, in Herdr's order (the overflow strip). */
      readonly overflow: readonly string[];
    };

/**
 * The tile that fills the area, from what this window keeps for the tab
 * (`kept`: undefined, nothing kept; null, the split asked for; a pane id,
 * Focus tile asked for on it): the selected pane while one is kept that the
 * tab still lists (moving the selection moves the Focus tile, never the
 * selection back), else the selected pane while Herdr has the tab zoomed (its
 * zoom shown the same way, and the selection still wins), else none.
 */
export function maximizedTile(layout: PaneLayout | null, paneId: string, kept: string | null | undefined): string | null {
  if (layout === null || layout.panes.length < 2 || !layout.panes.some((pane) => pane.paneId === paneId)) return null;
  if (kept === null) return null;
  if (kept !== undefined && layout.panes.some((pane) => pane.paneId === kept)) return paneId;
  return layout.zoomed ? paneId : null;
}

/** A tree with only the panes in `keep` (a split left with one side becomes that side), or null when none is left. */
export function pruneTree(node: TileNode, keep: ReadonlySet<string>): TileNode | null {
  if (node.type === "pane") return keep.has(node.paneId) ? node : null;
  const first = pruneTree(node.first, keep);
  const second = pruneTree(node.second, keep);
  if (first === null) return second;
  if (second === null) return first;
  return first === node.first && second === node.second ? node : { ...node, first, second };
}

/**
 * The 4 panes shown of a tab past 4: the ones shown before that the tab
 * still lists, each in its place, the rest filled in Herdr's order; the
 * selected pane always among them, taking the place of `replacing` (the pane
 * focused before) when it was not, else the last place. In Herdr's order.
 */
export function overflowSlots(order: readonly string[], before: readonly string[], selected: string, replacing: string | null = null): string[] {
  const listed = new Set(order);
  const slots = before.filter((paneId, index) => listed.has(paneId) && before.indexOf(paneId) === index).slice(0, maxTiles);
  for (const paneId of order) {
    if (slots.length >= maxTiles) break;
    if (!slots.includes(paneId)) slots.push(paneId);
  }
  if (listed.has(selected) && !slots.includes(selected)) {
    const at = replacing === null ? -1 : slots.indexOf(replacing);
    slots[at >= 0 ? at : slots.length - 1] = selected;
  }
  const shown = new Set(slots);
  return order.filter((paneId) => shown.has(paneId));
}

export interface TileOptions {
  /** A split's new fraction (a divider being dragged or held). */
  readonly overrides?: ReadonlyMap<string, number>;
  /** What this window keeps for the tab's Focus tile (maximizedTile's `kept`). */
  readonly maximized?: string | null;
  /** Past 4 panes: the 4 shown before (overflowSlots keeps them in place). */
  readonly slots?: readonly string[];
  /** Past 4 panes: the pane focused before, whose place a pane brought in from the strip takes. */
  readonly replacing?: string | null;
}

/**
 * What the main area shows for `paneId` given its tab's layout (null: not
 * read yet, or refused): the tab's tiles with the selected pane focused,
 * whether Herdr has the tab zoomed or not (the selection is never moved to
 * Herdr's zoomed pane); one pane alone when the tab has one, or before its
 * layout is known.
 */
export function decideTiles(layout: PaneLayout | null, paneId: string, options: TileOptions = {}): TileDecision {
  const single = (reason: SingleReason): TileDecision => ({ kind: "single", paneId, reason, paneCount: layout?.panes.length ?? 0 });
  if (layout === null) return single("noLayout");
  if (!layout.panes.some((pane) => pane.paneId === paneId)) return single("notInLayout");
  if (layout.panes.length === 1) return single("onePane");
  const full = tileTree(layout);
  if (full === null) return single("noLayout");
  const order = layout.panes.map((pane) => pane.paneId);
  const past = layout.panes.length > maxTiles;
  const shown = past ? new Set(overflowSlots(order, options.slots ?? [], paneId, options.replacing ?? null)) : null;
  const root = shown === null ? full : (pruneTree(full, shown) ?? full);
  const { tiles: placed, dividers } = tileFrames(root, past ? new Map() : options.overrides);
  const maximizedPaneId = maximizedTile(layout, paneId, options.maximized);
  const tiles = placed.map((tile): Tile =>
    maximizedPaneId === null ? tile : tile.paneId === maximizedPaneId ? { ...tile, frame: wholeArea } : { ...tile, covered: true },
  );
  const zoomedOn = layout.focusedPaneId !== null && order.includes(layout.focusedPaneId) ? layout.focusedPaneId : null;
  return {
    kind: "tiles",
    focusedPaneId: paneId,
    root,
    tiles,
    dividers: maximizedPaneId !== null || past ? [] : dividers,
    paneCount: layout.panes.length,
    maximizedPaneId,
    herdrZoomed: layout.zoomed,
    herdrZoomedPaneId: layout.zoomed ? zoomedOn : null,
    overflow: shown === null ? [] : order.filter((id) => !shown.has(id)),
  };
}

/** Why a split is refused (the tab already shows the most tiles), or null. */
export function splitRefusal(tabPanes: number): string | null {
  return tabPanes >= maxTiles ? `This tab already shows ${maxTiles} panes; Adari shows up to ${maxTiles}.` : null;
}

/** A tree as nested arrays, ratios aside: a pane by its id, a split as [id, direction, first, second]. */
function plainShape(node: TileNode): unknown {
  return node.type === "pane" ? node.paneId : [node.id, node.direction, plainShape(node.first), plainShape(node.second)];
}

/**
 * A tree's shape, ratios aside: every split by its id and
 * direction with both sides in order, every pane by its id, as one string
 * (JSON, so ids never run together). Two trees of the same shape put the same
 * panes on the same sides of the same splits.
 */
export function treeShape(node: TileNode): string {
  return JSON.stringify(plainShape(node));
}

/** The shape of the split `splitId` in the tree (its direction and both sides, nested splits included); null when it has none. */
export function splitShape(root: TileNode, splitId: string): string | null {
  const find = (node: TileNode): TileNode | null =>
    node.type === "pane" ? null : node.id === splitId ? node : (find(node.first) ?? find(node.second));
  const found = find(root);
  return found === null ? null : treeShape(found);
}

/**
 * How a tab arranges its panes, ratios aside: its tab, its
 * zoom and its tree's shape (the panes in Herdr's order when no tree can be
 * read). Two layouts with the same arrangement place every pane on the same
 * side of the same split, so a drag or an action on one still means the same.
 */
export function arrangementOf(layout: PaneLayout): string {
  const tree = tileTree(layout);
  return JSON.stringify([layout.tabId, layout.zoomed, tree === null ? layout.panes.map((pane) => pane.paneId) : plainShape(tree)]);
}

/** Whether two layouts of a tab arrange the same panes the same way (arrangementOf): what a drag on one was about still stands. */
export function sameArrangement(a: PaneLayout, b: PaneLayout): boolean {
  return arrangementOf(a) === arrangementOf(b);
}

/** A divider let go: its split and the first side's new share, for `layout.set_split_ratio`; a pane of the tab names it. */
export interface RatioRequest {
  readonly paneId: string;
  readonly splitId: string;
  readonly ratio: number;
}

/** What a divider released at `at` asks Herdr: the split's ratio set to where you let go (4 places); null under half a cell. */
export function ratioRequest(divider: Divider, at: number): RatioRequest | null {
  if (Math.abs(at - divider.at) * divider.extent < 0.5) return null;
  return { paneId: divider.firstPaneId, splitId: divider.splitId, ratio: Math.round(at * 10_000) / 10_000 };
}

/** Herdr's split ids name the side of its parent a split is on: split_<n>_root, split_<n>_0 (first), split_<n>_1 (second). */
const herdrSplitId = /^split_\d+_(root|0|1)$/;

/**
 * The path `layout.set_split_ratio` takes to the split `splitId`: the sides
 * from the root, false the first and true the second (the encoding is
 * inferred: herdr/pane-methods.ts). Null when the tree has no such split,
 * when it or a split on the way was read off the rects alone (its place in
 * Herdr's tree is not known), or when Herdr's id names another side than the
 * path's last step. An id in another shape is taken as opaque.
 */
export function splitPath(root: TileNode, splitId: string): boolean[] | null {
  const find = (node: TileNode, path: boolean[]): boolean[] | null => {
    if (node.type === "pane" || node.id.startsWith("cut:")) return null;
    if (node.id === splitId) return path;
    return find(node.first, [...path, false]) ?? find(node.second, [...path, true]);
  };
  const path = find(root, []);
  if (path === null) return null;
  const side = herdrSplitId.exec(splitId)?.[1];
  if (side === undefined) return path;
  const last = path.length === 0 ? "root" : path[path.length - 1] ? "1" : "0";
  return side === last ? path : null;
}

/** A tab's layout tree as `layout.set_split_ratio` answers it (Herdr's LayoutDescription root, the parts read). */
export type LayoutTreeNode =
  | { readonly type: "pane"; readonly paneId: string | null }
  | { readonly type: "split"; readonly direction: string; readonly ratio: number; readonly first: LayoutTreeNode; readonly second: LayoutTreeNode };

/** The ratio of the split at `path` in a layout tree, or null when a pane or nothing is there. */
export function ratioAtPath(node: LayoutTreeNode, path: readonly boolean[]): number | null {
  let at = node;
  for (const step of path) {
    if (at.type !== "split") return null;
    at = step ? at.second : at.first;
  }
  return at.type === "split" ? at.ratio : null;
}

/** Where focus moves from a tile (as Herdr's pane.focus_direction names them; the move is the app's own). */
export type FocusDirection = "left" | "right" | "up" | "down";

const near = 1e-6;

/**
 * The tile focus moves to from `paneId` in `direction`, or null: the nearest
 * tile beyond that edge that shares some of its span; of those, the one
 * sharing the most, then the first in Herdr's order. Read off each tile's
 * place in the split, so it works the same while one fills the area.
 */
export function neighbourTile(tiles: readonly Tile[], paneId: string, direction: FocusDirection): string | null {
  const from = tiles.find((tile) => tile.paneId === paneId);
  if (from === undefined) return null;
  const a = from.place;
  const across = direction === "left" || direction === "right";
  let best: { tile: Tile; gap: number; shared: number } | null = null;
  for (const tile of tiles) {
    if (tile === from) continue;
    const b = tile.place;
    let gap: number;
    if (direction === "right") gap = b.left - (a.left + a.width);
    else if (direction === "left") gap = a.left - (b.left + b.width);
    else if (direction === "down") gap = b.top - (a.top + a.height);
    else gap = a.top - (b.top + b.height);
    if (gap < -near) continue;
    const shared = across
      ? Math.min(a.top + a.height, b.top + b.height) - Math.max(a.top, b.top)
      : Math.min(a.left + a.width, b.left + b.width) - Math.max(a.left, b.left);
    if (shared <= near) continue;
    const better =
      best === null ||
      gap < best.gap - near ||
      (Math.abs(gap - best.gap) <= near && (shared > best.shared + near || (Math.abs(shared - best.shared) <= near && tile.index < best.tile.index)));
    if (better) best = { tile, gap, shared };
  }
  return best?.tile.paneId ?? null;
}
