// Focus tile: this window's own "fill the area with one tile", kept per
// machine and tab across restarts, apart from Herdr's zoom (which changes the
// tab for every Herdr client). Nothing here is sent to Herdr. What is kept for
// a tab (pane-layout.ts maximizedTile reads it):
// - nothing: the split, or Herdr's zoom shown as a filled tile while Herdr has one;
// - a pane id: Focus tile asked for there (the selection moves it within the tab);
// - null: the split asked for while Herdr has the tab zoomed (Restore Split over Herdr's zoom).
// Pure: the storage is passed in.

import type { PaneLayout } from "./pane-layout";

export interface FocusStorage {
  getItem(key: string): string | null;
  setItem(key: string, value: string): void;
}

export const tileFocusKey = "adari.tiles.focus";

const entry = (hostId: string, tabId: string): string => `${hostId}|${tabId}`;

export class TileFocus {
  private kept: Record<string, string | null>;
  private readonly listeners = new Set<() => void>();
  private count = 0;

  constructor(private readonly storage: FocusStorage | null) {
    this.kept = this.load();
  }

  private load(): Record<string, string | null> {
    try {
      const saved: unknown = JSON.parse(this.storage?.getItem(tileFocusKey) ?? "{}");
      if (typeof saved !== "object" || saved === null || Array.isArray(saved)) return {};
      const out: Record<string, string | null> = {};
      for (const [key, value] of Object.entries(saved)) if (value === null || (typeof value === "string" && value !== "")) out[key] = value;
      return out;
    } catch {
      return {};
    }
  }

  private save(): void {
    this.count += 1;
    try {
      this.storage?.setItem(tileFocusKey, JSON.stringify(this.kept));
    } catch {
      // Not kept: the tab shows its split next time.
    }
    for (const listener of this.listeners) listener();
  }

  subscribe = (listener: () => void): (() => void) => {
    this.listeners.add(listener);
    return () => this.listeners.delete(listener);
  };

  /** A new number on every change (for useSyncExternalStore). */
  version = (): number => this.count;

  /** What is kept for the tab: undefined (nothing), null (the split over Herdr's zoom) or the pane Focus tile is on. */
  get(hostId: string, tabId: string): string | null | undefined {
    const key = entry(hostId, tabId);
    return key in this.kept ? this.kept[key] : undefined;
  }

  /** Keeps `value` for the tab (undefined forgets it). */
  set(hostId: string, tabId: string, value: string | null | undefined): void {
    const key = entry(hostId, tabId);
    if (value === undefined) {
      if (!(key in this.kept)) return;
      const { [key]: _gone, ...rest } = this.kept;
      this.kept = rest;
    } else {
      if (this.kept[key] === value) return;
      this.kept = { ...this.kept, [key]: value };
    }
    this.save();
  }

  /**
   * Focus tile toggled on the tab shown with `paneId` selected, `filled`
   * whether a tile fills the area now: on, it fills with that pane; off, the
   * split (kept as null only while Herdr has the tab zoomed, which would fill it again).
   */
  toggle(hostId: string, layout: PaneLayout, paneId: string, filled: boolean): void {
    if (filled) this.restore(hostId, layout);
    else this.set(hostId, layout.tabId, paneId);
  }

  /** Restore Split on the tab. */
  restore(hostId: string, layout: PaneLayout): void {
    this.set(hostId, layout.tabId, layout.zoomed ? null : undefined);
  }

  /**
   * The tab's layout as it is now, with `paneId` selected in it: a kept pane
   * the tab no longer lists is forgotten (the split comes back); a kept split
   * ends with Herdr's zoom; a kept Focus tile follows the selection.
   */
  reconcile(hostId: string, layout: PaneLayout, paneId: string | null): void {
    const kept = this.get(hostId, layout.tabId);
    if (kept === undefined) return;
    const listed = (id: string): boolean => layout.panes.some((pane) => pane.paneId === id);
    if (kept === null) {
      if (!layout.zoomed) this.set(hostId, layout.tabId, undefined);
      return;
    }
    if (!listed(kept) || layout.panes.length < 2) this.set(hostId, layout.tabId, undefined);
    else if (paneId !== null && paneId !== kept && listed(paneId)) this.set(hostId, layout.tabId, paneId);
  }
}
