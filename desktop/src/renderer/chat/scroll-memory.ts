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
