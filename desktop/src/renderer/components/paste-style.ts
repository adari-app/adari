// Paste and Match Style for the message box: "the next paste stays text".
//
// On the Mac the Edit menu's item (chosen by mouse or by ⌥⇧⌘V) reaches the
// page before its paste does (main/paste-style.ts): the page marks the focused
// element, main is answered, and only then pastes. Off the Mac the page's own
// editor takes Ctrl+Shift+V and fires the paste inside that very keydown, so
// the box marks the keystroke itself and the mark ends with that key's task.
//
// A mark is for one paste. It ends with the paste event, when its element
// loses focus, and after a short bound if no paste comes (an empty clipboard
// pastes nothing). An ordinary Paste after it is an ordinary paste.

/** How long a mark waits for its paste. */
export const pasteStyleBoundMs = 1_000;

/** The element a mark is for, as far as the mark needs it. */
export interface PasteStyleTarget {
  addEventListener(type: "blur" | "paste", listener: () => void): void;
  removeEventListener(type: "blur" | "paste", listener: () => void): void;
}

interface Timers {
  readonly set: (run: () => void, ms: number) => unknown;
  readonly clear: (handle: unknown) => void;
}

const realTimers: Timers = {
  set: (run, ms) => setTimeout(run, ms),
  clear: (handle) => clearTimeout(handle as ReturnType<typeof setTimeout>),
};

const isTarget = (value: unknown): value is PasteStyleTarget =>
  typeof value === "object" && value !== null && typeof (value as Partial<PasteStyleTarget>).addEventListener === "function";

export class PasteStyleMark {
  private target: PasteStyleTarget | null = null;
  private timer: unknown = null;
  private readonly ended = (): void => this.end();
  // A paste into the marked element that the box did not take (another field): the mark ends after it.
  private readonly pasted = (): void => {
    this.timers.set(this.ended, 0);
  };

  constructor(private readonly timers: Timers = realTimers) {}

  /** Marks `target` for its next paste, for at most `ms` (the keystroke route: 0, that key's own task). */
  mark(target: unknown, ms: number = pasteStyleBoundMs): void {
    this.end();
    if (!isTarget(target)) return;
    this.target = target;
    target.addEventListener("blur", this.ended);
    target.addEventListener("paste", this.pasted);
    this.timer = this.timers.set(this.ended, ms);
  }

  /** Marks the focused element (the Edit menu's item on the Mac). */
  markFocused(): void {
    this.mark(typeof document === "undefined" ? null : document.activeElement);
  }

  /** A paste into `target`: whether it is the marked one. The mark ends either way. */
  take(target: unknown): boolean {
    const marked = this.target !== null && this.target === target;
    this.end();
    return marked;
  }

  /** Whether a mark is waiting. */
  waiting(): boolean {
    return this.target !== null;
  }

  end(): void {
    if (this.timer !== null) this.timers.clear(this.timer);
    this.timer = null;
    const target = this.target;
    this.target = null;
    if (target === null) return;
    target.removeEventListener("blur", this.ended);
    target.removeEventListener("paste", this.pasted);
  }
}

export const pasteStyle = new PasteStyleMark();
