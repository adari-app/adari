// F6 and ⇧F6 in the window: the keyboard moves between the sidebar, the
// focused tile's view, its message box and the terminal drawer
// (src/shared/region-cycle.ts), back to the spot it last had in each (the
// element focused there last, while it is still on screen), else to the
// region's own default: the selected row, the terminal or the conversation,
// the box's field, the drawer's shell. A covered tile (another fills the area)
// is inert, so nothing in it counts.

import { nextRegion, regionOf, type Region } from "../shared/region-cycle";

/** Where each region is in the page. The tile regions are the focused tile's (or the only tile's). */
const regionSelectors: Readonly<Record<Region, string>> = {
  sidebar: "aside.sb",
  tile: ".main.area .tile.focused [data-region='tile'], .main.area .tile.lone [data-region='tile']",
  composer: ".main.area .tile.focused .cmp-wrap, .main.area .tile.lone .cmp-wrap",
  drawer: ".main.area .tdr",
};

/** What a region focuses first when it has nothing remembered. */
const defaults: Readonly<Record<Region, string>> = {
  sidebar: ".row.sel, .row",
  tile: ".term-host textarea, .term-host [contenteditable='true'], .term-host [tabindex], .chat-scroll, .chat",
  composer: "textarea",
  drawer: ".term-host textarea, .term-host [contenteditable='true'], .term-host [tabindex]",
};

const focusable = "button:not([disabled]), [href], input:not([disabled]), textarea:not([disabled]), select:not([disabled]), [contenteditable='true'], [tabindex]:not([tabindex='-1'])";

interface Place {
  readonly isConnected?: boolean;
  closest?(selector: string): unknown;
  getClientRects?(): { readonly length: number };
  focus?(options?: { preventScroll?: boolean }): void;
}

/** On screen and reachable: in the page, laid out, not under an inert (covered) tile. */
function usable(element: Place | null | undefined): element is Place {
  if (element === null || element === undefined || element.isConnected === false) return false;
  if (element.closest?.("[inert]") != null) return false;
  return element.getClientRects === undefined || element.getClientRects().length > 0;
}

export class RegionFocus {
  private readonly remembered = new Map<Region, Place>();

  constructor(private readonly page: Pick<Document, "querySelector"> & { readonly activeElement: Element | null }) {}

  /** The region's element on screen, or null. */
  private root(region: Region): (Place & { querySelector?(selector: string): Element | null; querySelectorAll?(selector: string): ArrayLike<Element> }) | null {
    const found = this.page.querySelector(regionSelectors[region]) as (Place & { querySelector?(selector: string): Element | null }) | null;
    return usable(found) ? found : null;
  }

  /** The region holding `element`, or null. */
  regionAt(element: Place | null): Region | null {
    if (element === null) return null;
    return regionOf((region) => {
      const root = this.root(region);
      return root !== null && element.closest?.(regionSelectors[region]) === root;
    });
  }

  /** A focus that landed somewhere: remembered for its region. */
  noted(target: unknown): void {
    const element = target as Place | null;
    const region = this.regionAt(element);
    if (region !== null && element !== null) this.remembered.set(region, element);
  }

  /** The regions on screen now. */
  shown(): Region[] {
    return (["sidebar", "tile", "composer", "drawer"] as const).filter((region) => this.root(region) !== null);
  }

  /** F6 (1) or ⇧F6 (-1): focuses the next region; false when there is none to go to. */
  move(direction: 1 | -1): boolean {
    const current = this.regionAt(this.page.activeElement as Place | null);
    const next = nextRegion(this.shown(), current, direction);
    if (next === null || next === current) return next !== null;
    return this.enter(next);
  }

  /** Focuses the region: its remembered spot, else its default, else its first control, else itself. */
  enter(region: Region): boolean {
    const root = this.root(region);
    if (root === null) return false;
    const kept = this.remembered.get(region);
    const inside = (element: Place | null | undefined): element is Place =>
      usable(element) && this.regionAt(element) === region;
    const candidates: (Place | null | undefined)[] = [
      kept,
      root.querySelector?.(defaults[region]) as Place | null,
      root.querySelector?.(focusable) as Place | null,
    ];
    const target = candidates.find(inside) ?? root;
    // A spot that takes no focus of its own (the conversation's scroller, the region itself) gets a
    // tabindex of -1: focusable, never a Tab stop (arrow keys then scroll it).
    const own = target as { tagName?: string; hasAttribute?(name: string): boolean; setAttribute?(name: string, value: string): void };
    const natively = /^(BUTTON|INPUT|TEXTAREA|SELECT|A)$/.test(own.tagName ?? "") || own.hasAttribute?.("contenteditable") === true;
    if (!natively && own.hasAttribute?.("tabindex") === false) own.setAttribute?.("tabindex", "-1");
    target.focus?.({ preventScroll: true });
    return true;
  }
}
