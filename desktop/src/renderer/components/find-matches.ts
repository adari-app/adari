// Pure text-find, match navigation, non-mutating CSS Custom Highlight API helpers,
// and type-to-focus / paste-to-focus guards for ChatView and FindBar.

export interface TextMatchRange {
  readonly start: number;
  readonly end: number;
}

function escapeRegExp(value: string): string {
  return value.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");
}

function buildCaseInsensitiveRegex(needle: string): RegExp {
  const escaped = escapeRegExp(needle);
  try {
    return new RegExp(escaped, "gui");
  } catch {
    return new RegExp(escaped, "gi");
  }
}

/**
 * Case-insensitive non-overlapping substring matches of `query` inside `text`.
 * Computes offsets directly on the original UTF-16 string so length-changing
 * Unicode case folds (e.g. "İstanbul" -> "i\u0307stanbul") never produce
 * out-of-bounds DOM Range indices.
 */
export function findTextRanges(text: string, query: string): TextMatchRange[] {
  const needle = query.trim();
  if (needle === "" || text === "") return [];
  const regex = buildCaseInsensitiveRegex(needle);
  const out: TextMatchRange[] = [];
  let match = regex.exec(text);
  while (match !== null) {
    const start = match.index;
    const matched = match[0] ?? "";
    const end = start + matched.length;
    if (matched.length === 0) {
      regex.lastIndex = start + 1;
    } else if (start >= 0 && end <= text.length && start < end) {
      out.push({ start, end });
    }
    match = regex.exec(text);
  }
  return out;
}

export interface IndexedTextMatch {
  readonly itemId: string;
  readonly start: number;
  readonly end: number;
}

/** Searches an ordered list of items (e.g., visible turns/messages) for case-insensitive matches. */
export function searchIndexedTexts(
  items: readonly { readonly id: string; readonly text: string }[],
  query: string,
): IndexedTextMatch[] {
  const needle = query.trim();
  if (needle === "") return [];
  const out: IndexedTextMatch[] = [];
  for (const item of items) {
    for (const range of findTextRanges(item.text, needle)) {
      out.push({ itemId: item.id, start: range.start, end: range.end });
    }
  }
  return out;
}

/** Steps a 0-based match index forward or backward with clean wrap-around; returns -1 when total === 0. */
export function stepMatchIndex(current: number, total: number, delta: 1 | -1): number {
  if (total <= 0) return -1;
  if (current < 0 || current >= total) return delta > 0 ? 0 : total - 1;
  return (current + delta + total) % total;
}

/** Formats "3 / 12" (1-based) or "0 / 0" when query is non-empty and there are no matches. */
export function formatMatchCounter(currentIndex: number, total: number, query: string): string {
  if (query.trim() === "") return "";
  if (total <= 0) return "0 / 0";
  const shown = currentIndex >= 0 && currentIndex < total ? currentIndex + 1 : 1;
  return `${shown} / ${total}`;
}

export interface KeyLikeForTypeFocus {
  readonly key: string;
  readonly metaKey: boolean;
  readonly ctrlKey: boolean;
  readonly altKey: boolean;
  readonly isComposing?: boolean;
  readonly defaultPrevented?: boolean;
}

export interface ActiveElementLike {
  readonly tagName?: string;
  readonly isContentEditable?: boolean;
  closest?(selector: string): unknown;
}

/** True when focus is already inside an input, textarea, contentEditable, overlay, dialog, find bar, menu, or terminal. */
export function isBlockedFocusTarget(target: ActiveElementLike | null | undefined): boolean {
  if (target === null || target === undefined) return false;
  const tag = (target.tagName ?? "").toUpperCase();
  if (tag === "INPUT" || tag === "TEXTAREA" || tag === "SELECT") return true;
  if (target.isContentEditable === true) return true;
  if (typeof target.closest === "function") {
    if (
      target.closest(
        '[role="dialog"], [role="alertdialog"], [role="menu"], [aria-modal="true"], .qol-find-bar, .term-host, .tdr, .dlg, .cp-dlg, .set-page, .settings-page, .usage-modal, .pic-view',
      ) !== null
    ) {
      return true;
    }
  }
  return false;
}

/** True when a mounted chat root is connected, visible, and not covered by Settings or an inert/hidden ancestor. */
export function isChatSurfaceInteractive(
  root: { readonly isConnected?: boolean; closest?(selector: string): unknown } | null | undefined,
): boolean {
  if (root === null || root === undefined) return false;
  if (root.isConnected === false) return false;
  if (typeof root.closest === "function") {
    if (root.closest('[inert], [aria-hidden="true"], .app.settings-open') !== null) {
      return false;
    }
  }
  return true;
}

/**
 * Decides whether a keydown should type-to-focus the active Chat composer.
 * Never swallows Cmd/Ctrl/Alt chords, composing IME events, Space, or keys when focus
 * is in an input/overlay/dialog/find-bar/terminal.
 */
export function shouldTypeToFocus(
  event: KeyLikeForTypeFocus,
  active: ActiveElementLike | null | undefined,
  hasNonEmptySelection: boolean,
): boolean {
  if (event.defaultPrevented === true || event.isComposing === true) return false;
  if (event.metaKey || event.ctrlKey || event.altKey) return false;
  if (event.key.length !== 1) return false;
  if (isBlockedFocusTarget(active)) return false;
  if (event.key === " ") {
    if (hasNonEmptySelection) return false;
    const tag = (active?.tagName ?? "").toUpperCase();
    if (tag === "BUTTON" || tag === "A") return false;
    return false;
  }
  return true;
}

/**
 * Decides whether Cmd+V / Ctrl+V should focus the active Chat composer
 * and allow the browser's paste event to land cleanly.
 */
export function shouldPasteToFocus(
  event: Pick<KeyLikeForTypeFocus, "key" | "metaKey" | "ctrlKey" | "altKey" | "isComposing" | "defaultPrevented">,
  mac: boolean,
  active: ActiveElementLike | null | undefined,
): boolean {
  if (event.defaultPrevented === true || event.isComposing === true || event.altKey) return false;
  const mod = mac ? event.metaKey && !event.ctrlKey : event.ctrlKey && !event.metaKey;
  if (!mod) return false;
  if (event.key.toLowerCase() !== "v") return false;
  return !isBlockedFocusTarget(active);
}

// --- Non-mutating CSS Custom Highlight API helpers for ChatView in-thread FindBar ---

export const findHighlightName = "qol-find";
export const findCurrentHighlightName = "qol-find-cur";

const skipClosestSelector = ".qol-find-bar, .msg-tools, .md-code-h, .md-table-acts, button";

interface CssHighlightsRegistry {
  set(name: string, highlight: unknown): void;
  delete(name: string): boolean;
}

function cssHighlightsRegistry(): CssHighlightsRegistry | null {
  if (typeof globalThis === "undefined") return null;
  const cssObj = (globalThis as unknown as { CSS?: { highlights?: CssHighlightsRegistry } }).CSS;
  return cssObj?.highlights ?? null;
}

function createHighlight(ranges: readonly Range[]): unknown | null {
  const HighlightCtor = (globalThis as unknown as { Highlight?: new (...items: Range[]) => unknown }).Highlight;
  if (typeof HighlightCtor !== "function") return null;
  return new HighlightCtor(...ranges);
}

/**
 * Collects live DOM `Range` objects for every case-insensitive match under `root`
 * without mutating, splitting, or normalizing any React-managed DOM nodes.
 */
export function collectDomMatchRanges(root: HTMLElement | null, query: string): Range[] {
  const needle = query.trim();
  if (root === null || needle === "") return [];
  const doc = root.ownerDocument;
  if (doc === null || typeof doc.createTreeWalker !== "function" || typeof doc.createRange !== "function") {
    return [];
  }

  const ranges: Range[] = [];
  const walker = doc.createTreeWalker(root, 4 /* NodeFilter.SHOW_TEXT */);
  let node = walker.nextNode();
  while (node !== null) {
    const parentEl = node.parentElement;
    const value = node.nodeValue ?? "";
    if (parentEl !== null && value !== "" && parentEl.closest(skipClosestSelector) === null) {
      for (const hit of findTextRanges(value, needle)) {
        if (hit.start < 0 || hit.end > value.length || hit.start >= hit.end) continue;
        try {
          const range = doc.createRange();
          range.setStart(node, hit.start);
          range.setEnd(node, hit.end);
          ranges.push(range);
        } catch {
          continue;
        }
      }
    }
    node = walker.nextNode();
  }
  return ranges;
}

/** Clears non-mutating CSS Custom Highlights without touching React DOM nodes. */
export function clearCssHighlights(): void {
  const registry = cssHighlightsRegistry();
  if (registry === null) return;
  registry.delete(findHighlightName);
  registry.delete(findCurrentHighlightName);
}

/** Paints matches via the CSS Custom Highlight API; gracefully no-ops when unsupported. */
export function paintCssHighlights(ranges: readonly Range[], activeIndex: number): void {
  const registry = cssHighlightsRegistry();
  if (registry === null) return;
  if (ranges.length === 0) {
    registry.delete(findHighlightName);
    registry.delete(findCurrentHighlightName);
    return;
  }
  const all = createHighlight(ranges);
  if (all !== null) registry.set(findHighlightName, all);
  const active = activeIndex >= 0 && activeIndex < ranges.length ? ranges[activeIndex] : undefined;
  if (active !== undefined) {
    const cur = createHighlight([active]);
    if (cur !== null) registry.set(findCurrentHighlightName, cur);
  } else {
    registry.delete(findCurrentHighlightName);
  }
}

/** The match in `ranges` that starts where `range` does, or -1 (the rows around it changed, its own text did not). */
export function matchIndexOf(ranges: readonly Range[], range: Range | null): number {
  if (range === null) return -1;
  return ranges.findIndex((each) => each.startContainer === range.startContainer && each.startOffset === range.startOffset);
}

export interface RangeScroll {
  /** How much of the scroller's bottom something else covers (the message box), in px. */
  readonly covered?: number;
  readonly behavior?: "smooth" | "instant";
}

/** Scrolls the active match Range to the middle of what shows, without mutating the DOM. */
export function scrollRangeIntoView(range: Range | undefined, scroller: HTMLElement | null, options: RangeScroll = {}): void {
  if (range === undefined) return;
  const behavior = options.behavior ?? "smooth";
  if (scroller !== null && typeof range.getBoundingClientRect === "function" && typeof scroller.getBoundingClientRect === "function") {
    const rect = range.getBoundingClientRect();
    const box = scroller.getBoundingClientRect();
    if (rect.width > 0 || rect.height > 0) {
      const shown = Math.max(0, box.height - (options.covered ?? 0));
      const targetTop = Math.max(0, scroller.scrollTop + (rect.top - box.top) - shown / 2 + rect.height / 2);
      if (typeof scroller.scrollTo === "function") {
        scroller.scrollTo({ top: targetTop, behavior });
      } else {
        scroller.scrollTop = targetTop;
      }
      return;
    }
  }
  const parent = range.startContainer.parentElement;
  if (parent !== null && typeof parent.scrollIntoView === "function") {
    parent.scrollIntoView({ block: "center", behavior });
  }
}

/** Whether a match is on screen in its scroller, above what covers its bottom. */
export function rangeInView(range: Range, scroller: HTMLElement, covered = 0): boolean {
  const rect = range.getBoundingClientRect();
  if (rect.width === 0 && rect.height === 0) return false;
  const box = scroller.getBoundingClientRect();
  const shown = Math.max(0, box.height - covered);
  return rect.top >= box.top && rect.top + Math.min(rect.height, shown) <= box.top + shown;
}

/** The scroll has stopped once it stood still for this many frames in a row (a smooth one starts a frame or two late). */
export const findSteadyFrames = 4;
/** A jump is made again at most this many times. */
export const findCorrections = 4;
/** And is over after this many frames, wherever it is. */
export const findFrames = 240;

/**
 * Find's way to a match. The turns between are skipped until they come on screen (content-visibility), so
 * their heights are guesses and one scroll can end far from the match. Once the scroll has stopped, the match's own
 * place on screen is looked at, and the jump is made again, at once, while it is not in view.
 */
export class FindJump {
  private going: { range: Range; readonly scroller: HTMLElement } | null = null;

  /** On its way: the Chat's own pins to the end wait for it. */
  get pending(): boolean {
    return this.going !== null;
  }

  /** Goes to a match (in place of a jump still going on). `covered` as in RangeScroll, read anew at each look. */
  go(range: Range, scroller: HTMLElement, covered: () => number): void {
    const jump = { range, scroller };
    this.going = jump;
    scrollRangeIntoView(range, scroller, { covered: covered() });
    let top = scroller.scrollTop;
    let steady = 0;
    let frames = findFrames;
    let corrections = findCorrections;
    const look = (): void => {
      if (this.going !== jump) return;
      frames -= 1;
      steady = scroller.scrollTop === top ? steady + 1 : 0;
      top = scroller.scrollTop;
      if (steady >= findSteadyFrames) {
        if (corrections === 0 || rangeInView(jump.range, scroller, covered())) return this.over();
        corrections -= 1;
        steady = 0;
        scrollRangeIntoView(jump.range, scroller, { covered: covered(), behavior: "instant" });
        top = scroller.scrollTop;
      }
      if (frames <= 0) return this.over();
      requestAnimationFrame(look);
    };
    requestAnimationFrame(look);
  }

  /** The same match, its range made anew (the rows were drawn again). */
  retarget(range: Range): void {
    if (this.going !== null) this.going.range = range;
  }

  /**
   * Ended before it got there: a gesture of yours, another query, a send, the Chat going away. The browser's own
   * smooth scroll would go on to the guessed place under your gesture: it stops where it is.
   */
  cancel(): void {
    const jump = this.going;
    if (jump === null) return;
    this.over();
    if (typeof jump.scroller.scrollTo === "function") jump.scroller.scrollTo({ top: jump.scroller.scrollTop, behavior: "instant" });
  }

  private over(): void {
    this.going = null;
  }
}

/** Lightweight signal bus for Cmd+F opening the active ChatView's FindBar without prop-drilling through SplitView. */
class ChatFindBus {
  private readonly listeners = new Map<string, Set<() => void>>();

  subscribe(paneKey: string, listener: () => void): () => void {
    let set = this.listeners.get(paneKey);
    if (set === undefined) {
      set = new Set();
      this.listeners.set(paneKey, set);
    }
    set.add(listener);
    return () => {
      set?.delete(listener);
      if (set?.size === 0) this.listeners.delete(paneKey);
    };
  }

  open(paneKey: string): boolean {
    const set = this.listeners.get(paneKey);
    if (set === undefined || set.size === 0) return false;
    for (const listener of set) listener();
    return true;
  }
}

export const chatFindBus = new ChatFindBus();
