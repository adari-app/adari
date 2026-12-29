// Per-pane scroll-position memory (40-pane LRU) and auto-load-earlier threshold helpers.

import type { ChatEarlierHistory } from "../../shared/chat/model";

export interface RememberedScrollPosition {
  readonly atBottom: boolean;
  readonly scrollTop: number;
  readonly anchorRowId?: string | null;
  readonly offsetInRow?: number;
}

/** Number of panes whose scroll positions are retained across switches. */
export const defaultScrollMemoryCap = 40;

/** Debounce window for automatic scroll-up history prefetch (ms). */
export const autoLoadEarlierDebounceMs = 80;

/** Distance from the top of the scroller that triggers automatic earlier-history loading (px). */
export function autoLoadEarlierThreshold(clientHeight: number): number {
  return Math.max(600, Math.round(Math.max(0, clientHeight) * 1.25));
}

export interface AutoLoadEarlierInput {
  readonly following: boolean;
  readonly scrollTop: number;
  readonly clientHeight: number;
  readonly scrollHeight: number;
  readonly earlier: ChatEarlierHistory;
  readonly confirmed: boolean;
  readonly inFlight: boolean;
}

/** True when scrolling near the top should automatically trigger `loadEarlier`. */
export function shouldAutoLoadEarlier(input: AutoLoadEarlierInput): boolean {
  if (!input.confirmed || input.following || input.inFlight) return false;
  if (input.earlier !== "available") return false;
  if (input.scrollHeight <= input.clientHeight) return false;
  return input.scrollTop <= autoLoadEarlierThreshold(input.clientHeight);
}

/** Bounded LRU cache mapping pane keys to their last scroll offset and pinned-to-bottom state. */
export class ChatScrollMemory {
  private readonly entries = new Map<string, RememberedScrollPosition>();

  constructor(private readonly cap: number = defaultScrollMemoryCap) {}

  get(key: string): RememberedScrollPosition | null {
    const entry = this.entries.get(key);
    if (entry === undefined) return null;
    // Refresh recency order.
    this.entries.delete(key);
    this.entries.set(key, entry);
    return entry;
  }

  set(key: string, position: RememberedScrollPosition): void {
    if (this.cap <= 0) return;
    this.entries.delete(key);
    this.entries.set(key, position);
    while (this.entries.size > this.cap) {
      const oldest = this.entries.keys().next().value;
      if (oldest === undefined) break;
      this.entries.delete(oldest);
    }
  }

  delete(key: string): void {
    this.entries.delete(key);
  }

  clear(): void {
    this.entries.clear();
  }

  get size(): number {
    return this.entries.size;
  }
}

export const chatScrollMemory = new ChatScrollMemory();

// The row a scrolled-up place is kept by. Measured on screen (rects), never by offsetTop: each turn is contained
// (chat.css), so its rows' offsetTop counts from the turn, not from the Chat's top.

/** The row at the scroller's top edge (the last one that starts at or above it) and how far into it the edge is. */
export function rowAtTop(scroller: HTMLElement): Required<Pick<RememberedScrollPosition, "anchorRowId" | "offsetInRow">> {
  const edge = scroller.getBoundingClientRect().top;
  for (const turn of scroller.querySelectorAll<HTMLElement>(".turn")) {
    if (turn.getBoundingClientRect().bottom <= edge) continue;
    let id: string | null = null;
    let offset = 0;
    // Only this turn's rows are read: it is on screen, so nothing skipped is laid out for it.
    for (const row of turn.querySelectorAll<HTMLElement>("[data-chat-ids]")) {
      const past = edge - row.getBoundingClientRect().top;
      if (id !== null && past < 0) break;
      id = row.dataset["chatIds"]?.split(" ")[0] || null;
      offset = past;
    }
    if (id !== null) return { anchorRowId: id, offsetInRow: offset };
  }
  return { anchorRowId: null, offsetInRow: 0 };
}

/** Whether a remembered place names its row. */
function namesRow(saved: RememberedScrollPosition): saved is RememberedScrollPosition & { readonly anchorRowId: string } {
  return saved.anchorRowId != null && saved.anchorRowId !== "";
}

function rememberedRow(scroller: HTMLElement, anchorRowId: string): HTMLElement | null {
  return scroller.querySelector<HTMLElement>(`[data-chat-ids~="${CSS.escape(anchorRowId)}"]`);
}

/** Whether a scrolled-up place names a row that is not among the rows now. */
export function lacksRememberedRow(scroller: HTMLElement, saved: RememberedScrollPosition | null): boolean {
  return saved !== null && !saved.atBottom && namesRow(saved) && rememberedRow(scroller, saved.anchorRowId) === null;
}

export type PlaceStep =
  /** More rows are on their way and these do not reach the place: it is kept for the next ones. */
  | { readonly kind: "wait" }
  /** `exact`: at its row; else its old pixels, as far down as the rows go. */
  | { readonly kind: "place"; readonly top: number; readonly exact: boolean };

/** What to do with a scrolled-up place now. `coming`: the rows are still being read (the cached ones, or a first load's screenful). */
export function placeStep(scroller: HTMLElement, saved: RememberedScrollPosition, coming: boolean): PlaceStep {
  // Its row looked for first: that lays its turn out, and the rows are as tall as they are then.
  const top = rememberedTop(scroller, saved);
  const maxTop = Math.max(0, scroller.scrollHeight - scroller.clientHeight);
  if (coming && (top === null || (!namesRow(saved) && top > maxTop))) return { kind: "wait" };
  return { kind: "place", top: Math.max(0, Math.min(top ?? saved.scrollTop, maxTop)), exact: top !== null };
}

/** The scrollTop that puts a remembered place back, or null when its row is not among the rows now. */
export function rememberedTop(scroller: HTMLElement, saved: RememberedScrollPosition): number | null {
  if (!namesRow(saved)) return saved.scrollTop;
  const row = rememberedRow(scroller, saved.anchorRowId);
  if (row === null) return null;
  // Its turn laid out now, at its true height: a place deep in a long reply is in it, not past a 120px guess.
  const turn = row.closest<HTMLElement>(".turn");
  if (turn !== null) turn.style.contentVisibility = "visible";
  return scroller.scrollTop + row.getBoundingClientRect().top - scroller.getBoundingClientRect().top + (saved.offsetInRow ?? 0);
}
