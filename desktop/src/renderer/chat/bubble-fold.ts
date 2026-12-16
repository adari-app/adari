// Your own long message, folded: a message of yours that draws more than 8
// rows at the bubble's width shows its first 8 and "Show all" under them;
// opened, it shows all of it and "Show less", which folds it again. The
// control shows only when the fold hides something. Which messages are open is
// kept per Chat while it is on screen and never saved. The phone's rule
// (App/CompanionChatView.swift, CompanionChatUserMessage): the same count of
// rows, the same words, the same 2 px of slack.

/** The rows a folded message shows. */
export const foldRows = 8;
/** The control under a folded message, and under an opened one. */
export const showAllText = "Show all";
export const showLessText = "Show less";
/** A text this much taller than its 8 rows still shows whole (rounding of the rows' heights). */
export const foldSlackPx = 2;

/** Whether a message whose text draws `fullHeight` px, in rows `lineHeight` px tall, hides rows when folded. */
export function foldHides(fullHeight: number, lineHeight: number): boolean {
  if (!Number.isFinite(lineHeight) || lineHeight <= 0 || !Number.isFinite(fullHeight)) return false;
  return fullHeight > lineHeight * foldRows + foldSlackPx;
}

/**
 * What a message's fold needs, from its text alone. The bubble keeps each line (white-space: pre-wrap), so every
 * line takes at least one row and at most one row per character (one for an empty line): 9 lines or more always
 * hide rows ("always"), whatever the bubble's width or type; 8 such rows or fewer never do ("never"); only the
 * rest is measured ("measure"). Only the very last line break draws no row of its own: every break before it ends
 * a row, so blank lines at the end are rows like any other. A carriage return is counted as a character of its
 * line, never as a break: one row at most, so the bound holds however the page draws it.
 */
export type FoldKind = "never" | "measure" | "always";

export function foldKind(text: string): FoldKind {
  const lines = (text.endsWith("\n") ? text.slice(0, -1) : text).split("\n");
  if (lines.length > foldRows) return "always";
  let rows = 0;
  for (const line of lines) {
    rows += Math.max(1, Array.from(line).length);
    if (rows > foldRows) return "measure";
  }
  return "never";
}

/**
 * Whether a preformatted text (a command's output, drawn at fixed width and never wrapped) hides rows when folded:
 * each of its lines is one row, so more than `foldRows` lines do, whatever the width. The phone's rule is the
 * same (App/CompanionChatView.swift, CompanionChatCommandOutput).
 */
export function preFoldHides(text: string): boolean {
  return (text.endsWith("\n") ? text.slice(0, -1) : text).split("\n").length > foldRows;
}

/** The bubble's text element as the measure reads it. */
export interface FoldElement {
  readonly scrollHeight: number;
}

interface FoldWatch {
  readonly chat: string;
  readonly onHides: (hides: boolean) => void;
  /** What its message's fold needs (foldKind): only "measure" is ever read. */
  kind: FoldKind;
  /** Its size as the observer last delivered it, in whole px (null: none delivered yet). */
  width: number | null;
  height: number | null;
}

interface ObservedSize {
  readonly target: unknown;
  readonly contentRect: { readonly width: number; readonly height: number };
}

/** A row's height in px as drawn ("normal" or unknown: NaN, so nothing folds). */
function lineHeightOf(element: unknown): number {
  return typeof getComputedStyle === "function" ? parseFloat(getComputedStyle(element as Element).lineHeight) : Number.NaN;
}

/**
 * Measures the bubbles' folds together. A bubble asks once when it shows and when its text changes; the one
 * observer of every bubble asks again when a bubble's width or its own height changes (the sizes the observer
 * delivers, never read again); a font that finishes loading asks for every bubble. The element measured and
 * observed is the text at its whole size, inside the box the fold clips (ChatView's UserBubble): folding never
 * changes its size, and a type change does, folded or not. The asks of one moment go in
 * one batch: every read first (the line height once per Chat, then each bubble's full height), then every result.
 * The Chat measures its batch before it paints (ChatView's layout effect); a bubble on its own, in a microtask.
 */
export class FoldMeasure {
  private readonly watches = new Map<unknown, FoldWatch>();
  private readonly pending = new Set<unknown>();
  private observer: ResizeObserver | null = null;
  private queued = false;
  private fontsHeard = false;

  /** Watches a bubble's text element; the returned function stops it. `onHides`: each measurement's result. */
  watch(element: FoldElement, chat: string, onHides: (hides: boolean) => void): () => void {
    this.watches.set(element, { chat, onHides, kind: "measure", width: null, height: null });
    this.observe(element);
    this.hearFonts();
    return () => {
      this.watches.delete(element);
      this.pending.delete(element);
      this.observer?.unobserve(element as Element);
    };
  }

  /** Asks for the bubble's measurement in the next batch; `kind` its message's (foldKind): only "measure" is read. */
  request(element: FoldElement, kind?: FoldKind): void {
    const watch = this.watches.get(element);
    if (watch === undefined) return;
    if (kind !== undefined) watch.kind = kind;
    this.pending.add(element);
    if (this.queued) return;
    this.queued = true;
    queueMicrotask(() => this.flush());
  }

  /** Every bubble again (a font finished loading). */
  requestAll(): void {
    for (const element of Array.from(this.watches.keys())) this.request(element as FoldElement);
  }

  /** Whether any bubble has queued a fold measurement not yet flushed. */
  get hasPending(): boolean {
    return this.pending.size > 0;
  }

  /** The batch: all reads, then all results. How many text elements it read (a Chat open's timing reads it). */
  flush(): number {
    this.queued = false;
    if (this.pending.size === 0) return 0;
    let read = 0;
    const asked = Array.from(this.pending);
    this.pending.clear();
    const lineHeights = new Map<string, number>();
    const results: [FoldWatch, boolean][] = [];
    for (const element of asked) {
      const watch = this.watches.get(element);
      if (watch === undefined) continue;
      if (watch.kind !== "measure") {
        results.push([watch, watch.kind === "always"]);
        continue;
      }
      let lineHeight = lineHeights.get(watch.chat);
      if (lineHeight === undefined) {
        lineHeight = lineHeightOf(element);
        lineHeights.set(watch.chat, lineHeight);
      }
      results.push([watch, foldHides((element as FoldElement).scrollHeight, lineHeight)]);
      read += 1;
    }
    for (const [watch, hides] of results) watch.onHides(hides);
    return read;
  }

  /** Forgets everything (tests). */
  reset(): void {
    this.observer?.disconnect();
    this.observer = null;
    this.watches.clear();
    this.pending.clear();
    this.queued = false;
    this.fontsHeard = false;
  }

  private observe(element: FoldElement): void {
    if (this.observer === null) {
      if (typeof ResizeObserver === "undefined") return;
      this.observer = new ResizeObserver((entries) => this.resized(entries as unknown as readonly ObservedSize[]));
    }
    this.observer.observe(element as unknown as Element);
  }

  /**
   * A bubble narrower or wider, or its text taller or shorter at the same width (another type): measured again in
   * the next batch. Its first delivery is its size as it showed, measured already.
   */
  private resized(entries: readonly ObservedSize[]): void {
    for (const entry of entries) {
      const watch = this.watches.get(entry.target);
      if (watch === undefined) continue;
      const width = Math.round(entry.contentRect.width);
      const height = Math.round(entry.contentRect.height);
      const changed = watch.width !== null && (width !== watch.width || height !== watch.height);
      watch.width = width;
      watch.height = height;
      if (changed) this.request(entry.target as FoldElement);
    }
  }

  /** A font that loads late draws the rows anew: every bubble again, once it has (and when the page's fonts are ready). */
  private hearFonts(): void {
    if (this.fontsHeard || typeof document === "undefined") return;
    const fonts = (document as { fonts?: Partial<FontFaceSet> }).fonts;
    if (fonts === undefined) return;
    this.fontsHeard = true;
    fonts.addEventListener?.("loadingdone", () => this.requestAll());
    if (fonts.status === "loading") void fonts.ready?.then(() => this.requestAll());
  }
}

export const foldMeasure = new FoldMeasure();

/** Where Show less found its control before the fold closed: the Chat's scroller and the control's top in it. */
export interface FoldClose {
  readonly scroller: FoldScroller;
  readonly top: number;
}

interface FoldScroller {
  scrollTop: number;
  readonly scrollHeight: number;
  readonly clientHeight: number;
  getBoundingClientRect(): { readonly top: number };
}

interface FoldControl {
  closest?(selector: string): unknown;
  getBoundingClientRect(): { readonly top: number; readonly height: number };
}

/** Within this many px of the Chat's end, the Chat's own pin keeps the end (ChatView's bottomSlack). */
export const foldEndSlackPx = 48;

/**
 * How far the Chat scrolls when a fold closes: none while the control is still in view (the rows above stay
 * where they were); else back to where the control was (`before`, px from the viewport's top), as near as the
 * smaller row allows.
 */
export function foldCloseShift(before: number, after: number, viewport: number, controlHeight: number): number {
  if (after >= 0 && after + controlHeight <= viewport) return 0;
  return after - before;
}

/** Show less pressed: where its control is now. Null at the Chat's end (its pin is in charge) or with no Chat. */
export function foldCloseStart(control: FoldControl | null): FoldClose | null {
  const scroller = control?.closest?.(".chat-scroll") as FoldScroller | null | undefined;
  if (control === null || scroller === null || scroller === undefined) return null;
  if (scroller.scrollHeight - scroller.scrollTop - scroller.clientHeight < foldEndSlackPx) return null;
  return { scroller, top: control.getBoundingClientRect().top - scroller.getBoundingClientRect().top };
}

/** The fold closed: its control back in view, as near its old place as it can be. */
export function foldCloseKeep(start: FoldClose, control: FoldControl | null): void {
  if (control === null) return;
  const now = control.getBoundingClientRect();
  const shift = foldCloseShift(start.top, now.top - start.scroller.getBoundingClientRect().top, start.scroller.clientHeight, now.height);
  if (shift !== 0) start.scroller.scrollTop += shift;
}

/** The opened messages of each Chat on screen (by machine and pane), until that Chat goes. */
class BubbleFolds {
  private readonly open = new Map<string, Set<string>>();
  private readonly listeners = new Set<() => void>();
  private revision = 0;

  readonly subscribe = (listener: () => void): (() => void) => {
    this.listeners.add(listener);
    return () => this.listeners.delete(listener);
  };

  readonly version = (): number => this.revision;

  /** The key of one pane's Chat. */
  chatKey(hostId: string, paneId: string): string {
    return `${hostId}/${paneId}`;
  }

  isOpen(chat: string, id: string): boolean {
    return this.open.get(chat)?.has(id) === true;
  }

  setOpen(chat: string, id: string, open: boolean): void {
    if (this.isOpen(chat, id) === open) return;
    const ids = this.open.get(chat) ?? new Set<string>();
    if (open) ids.add(id);
    else ids.delete(id);
    if (ids.size === 0) this.open.delete(chat);
    else this.open.set(chat, ids);
    this.changed();
  }

  /** The Chat went (another pane, its tab left, the window closed): its messages fold again next time. */
  forget(chat: string): void {
    if (!this.open.delete(chat)) return;
    this.changed();
  }

  clear(): void {
    this.open.clear();
    this.changed();
  }

  private changed(): void {
    this.revision += 1;
    for (const listener of Array.from(this.listeners)) listener();
  }
}

export const bubbleFolds = new BubbleFolds();
