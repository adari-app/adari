// The window's regions F6 and ⇧F6 move between (T3 Code's workspace areas,
// apps/web/src/lib/workspaceFocus.ts): the sidebar, the focused tile's view
// (its Chat or terminal), its message box, and the terminal drawer under the
// tiles. Only the regions on screen count; the order wraps around. Pure.

export type Region = "sidebar" | "tile" | "composer" | "drawer";

/** The regions in F6's order. */
export const regionOrder: readonly Region[] = ["sidebar", "tile", "composer", "drawer"];

/**
 * The region F6 (`direction` 1) or ⇧F6 (-1) moves to from `current`, among
 * those `shown`: the next one in order, wrapping; from none (or one not shown),
 * the first (F6) or the last (⇧F6). Null when none is shown.
 */
export function nextRegion(shown: readonly Region[], current: Region | null, direction: 1 | -1): Region | null {
  const order = regionOrder.filter((region) => shown.includes(region));
  if (order.length === 0) return null;
  const at = current === null ? -1 : order.indexOf(current);
  if (at < 0) return direction === 1 ? order[0]! : order[order.length - 1]!;
  return order[(at + direction + order.length) % order.length]!;
}

/** The region an element is in, given which regions hold it (the most inner first: a box sits inside its tile's view). */
export function regionOf(holds: (region: Region) => boolean): Region | null {
  for (const region of ["composer", "drawer", "tile", "sidebar"] as const) if (holds(region)) return region;
  return null;
}
