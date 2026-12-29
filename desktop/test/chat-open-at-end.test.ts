// Opening an agent's Chat shows its end. The rows reach their true height only
// after the jump there (a turn no longer skipped, a bubble folding, a picture,
// the unavailable note giving way to the rows), so the jump is checked for a
// few frames and the column and the scroller are both watched. A gesture up
// the Chat ends the check at once; a place you scrolled up to comes back.
//
// The real ChatView runs on the small hooks host. The browser is modelled one
// frame at a time, in Chromium's order: the scroll event, the frame callbacks,
// then the resize observers, which speak only for a watched element whose size
// changed. The real layout was measured apart, in Chromium.

import { readFileSync } from "node:fs";

import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

import { decodeSessionTopology } from "../src/main/herdr/wire";
import type { ChatTimeline } from "../src/shared/chat/model";
import type { ChatUpdateEvent, ChatViewState, HostView } from "../src/shared/ipc-contract";
import type { SidebarRow } from "../src/shared/sidebar-model";
import { reply, timelineOf, user } from "./support/chat-lines";
import { HookHost, elements } from "./support/fake-hooks";

vi.mock("react", async (importOriginal) => {
  const actual = await importOriginal<typeof import("react")>();
  const { fakeReact } = await import("./support/fake-hooks");
  const hooks = { ...fakeReact, useLayoutEffect: fakeReact.useEffect };
  return { ...actual, ...hooks, default: { ...actual, ...hooks } };
});

const { ChatView, Turn } = await import("../src/renderer/chat/ChatView");
const { chatUpdates, pendingMessages } = await import("../src/renderer/chat/chat-state");
const { chatScrollMemory, rememberedTop, rowAtTop } = await import("../src/renderer/chat/scroll-memory");
const { chatSends } = await import("../src/renderer/chat/chat-state");
const { FindBar } = await import("../src/renderer/components/FindBar");
const { FindJump, findCorrections, findFrames, findSteadyFrames } = await import("../src/renderer/components/find-matches");
const { ChatFollowGate, gestureGlideMs } = await import("../src/renderer/chat/follow-gate");
const { foldMeasure } = await import("../src/renderer/chat/bubble-fold");
const { revealRequests } = await import("../src/renderer/search/reveal");

/** The browser's scroller and its rows, as far as the Chat reads them. */
class Scroller {
  rows = 0;
  inset = 100;
  clientHeight = 700;
  moved = false;
  /** Where rows the Chat may look for start, by id, from the column's top. */
  places = new Map<string, number>();
  private top = 0;
  get scrollHeight(): number {
    return this.rows + this.inset;
  }
  get scrollTop(): number {
    return this.top;
  }
  set scrollTop(value: number) {
    this.glide = null;
    this.moveTo(value);
  }
  private moveTo(value: number): void {
    const next = Math.max(0, Math.min(value, this.scrollHeight - this.clientHeight));
    if (next === this.top) return;
    this.top = next;
    this.moved = true;
  }
  /** Where a smooth scroll is going, and how far it gets in a frame. Any other scroll ends it, as in the browser. */
  glide: number | null = null;
  glideStep = 2_000;
  scrollTo(to: { top: number; behavior?: string }): void {
    if (to.behavior === "smooth") this.glide = to.top;
    else this.scrollTop = to.top;
  }
  glideOn(): void {
    if (this.glide === null) return;
    const left = this.glide - this.top;
    this.moveTo(this.top + Math.sign(left) * Math.min(Math.abs(left), this.glideStep));
    if (Math.abs(left) <= this.glideStep) this.glide = null;
  }
  /** Rows went: a scrollTop past the new end is clamped. */
  layout(): void {
    this.moveTo(this.top);
  }
  gap(): number {
    return this.scrollHeight - this.top - this.clientHeight;
  }
  getBoundingClientRect(): { top: number; bottom: number; height: number } {
    return { top: 50, bottom: 50 + this.clientHeight, height: this.clientHeight };
  }
  private row(id: string): unknown {
    const at = this.places.get(id);
    if (at === undefined) return null;
    const rect = () => ({ top: 50 + at - this.top, bottom: 50 + at - this.top + 1_000 });
    const row = { dataset: { chatIds: id }, getBoundingClientRect: rect, closest: () => ({ style: {} }) };
    return row;
  }
  querySelector(selector: string): unknown {
    return this.row(/~="([^"]+)"/.exec(selector)?.[1] ?? "");
  }
  /** Each place is a turn of one row, 1,000 px tall. */
  querySelectorAll(): unknown[] {
    return Array.from(this.places.keys(), (id) => {
      const row = this.row(id) as object;
      return { ...row, querySelectorAll: () => [row] };
    });
  }
}

class Observer {
  static all = new Set<Observer>();
  /** The observers say nothing (what they miss is the settle's to catch). */
  static silent = false;
  readonly sizes = new Map<{ size(): number }, number | null>();
  constructor(private readonly callback: (entries: unknown[]) => void) {
    Observer.all.add(this);
  }
  observe(target: { size(): number }): void {
    if (typeof target.size === "function") this.sizes.set(target, null);
  }
  unobserve(): void {}
  disconnect(): void {
    Observer.all.delete(this);
  }
  deliver(): boolean {
    let changed = false;
    for (const [target, size] of this.sizes) {
      if (target.size() === size) continue;
      this.sizes.set(target, target.size());
      changed = true;
    }
    if (changed && !Observer.silent) this.callback([]);
    return changed;
  }
}

let deliver: ((event: ChatUpdateEvent) => void) | null = null;
let following: boolean[] = [];
let callbacks: (() => void)[] = [];
let asked = 0;
const mounted: (() => void)[] = [];

beforeEach(() => {
  following = [];
  callbacks = [];
  asked = 0;
  Observer.all.clear();
  Observer.silent = false;
  vi.stubGlobal("window", {
    herdrDesktop: {
      openChat: () => undefined,
      closeChat: () => undefined,
      loadEarlierChat: () => Promise.resolve(),
      setChatFollowing: (value: boolean) => following.push(value),
      copyText: () => undefined,
      onChatUpdate: (listener: (event: ChatUpdateEvent) => void) => {
        deliver = listener;
        return () => undefined;
      },
    },
    addEventListener: () => undefined,
    removeEventListener: () => undefined,
    getSelection: () => null,
  });
  vi.stubGlobal("document", { body: { classList: { add: () => undefined, contains: () => false } }, activeElement: null });
  vi.stubGlobal("CSS", { escape: (value: string) => value });
  vi.stubGlobal("requestAnimationFrame", (callback: () => void) => {
    asked += 1;
    callbacks.push(callback);
    return asked;
  });
  vi.stubGlobal("ResizeObserver", Observer);
  pendingMessages.clear();
  revealRequests.clear();
  chatScrollMemory.clear();
  chatUpdates.clearSnapshots();
  foldMeasure.reset();
});

afterEach(() => {
  for (const unmount of mounted.splice(0)) unmount();
  chatScrollMemory.clear();
  foldMeasure.reset();
  vi.unstubAllGlobals();
});

const host = {
  id: "mac",
  name: "Mac mini",
  state: "connected",
  connection: 1,
  incarnation: 1,
  epoch: 1,
  topology: decodeSessionTopology({ version: "0.9.5", protocol: 22, workspaces: [], tabs: [], panes: [], layouts: [], agents: [] }),
} as unknown as HostView;

/** Turns `from` to `to` (a question and its answer each), with ids that stay as earlier ones go in above. */
function turns(from: number, to: number): ChatTimeline {
  const lines = Array.from({ length: to - from }, (_, n) => [user(`question ${from + n}`, `u${from + n}`, (from + n) * 20), reply(`answer ${from + n}`, `a${from + n}`, (from + n) * 20 + 5, true)]).flat();
  const read = timelineOf(lines).timeline;
  return { ...read, turns: read.turns.map((turn) => ({ ...turn, id: `turn-${turn.items[0]!.value.id}` })) };
}

/** One pane's Chat; `scroll` its first scroller, laid out already for a pane drawn at once from what the page kept. */
function chat(paneId = "w1:p1", more: Record<string, unknown> = {}, scroll = new Scroller()) {
  let props: Record<string, unknown> = {
    host,
    row: { paneID: paneId, name: "claude", workspaceLabel: "ops", isAgent: true, kind: "claude", status: "idle", glyph: "idle" } as unknown as SidebarRow,
    onShowTerminal: () => undefined,
    bottomInset: 100,
    ...more,
  };
  let attached = false;
  let refs: { current: unknown }[] = [];
  // The refs as React keeps them: on the elements drawn, null once those go, new elements when they come back.
  const withRefs = (now: object): unknown => {
    const tree = (ChatView as unknown as (p: object) => unknown)(now);
    const drawn = elements(tree);
    const view = drawn.find((e) => e.props["className"] === "chat-scroll")?.props["ref"] as { current: unknown } | undefined;
    const column = drawn.find((e) => String(e.props["className"]).startsWith("chat-col"))?.props["ref"] as { current: unknown } | undefined;
    if (view === undefined || column === undefined) {
      for (const ref of refs) ref.current = null;
      return tree;
    }
    refs = [view, column];
    if (view.current === null) {
      const made = attached ? new Scroller() : scroll;
      attached = true;
      scroll = made;
      view.current = Object.assign(made, { size: () => made.clientHeight });
      column.current = { size: () => made.scrollHeight };
    }
    return tree;
  };
  const view = new HookHost<Record<string, unknown>>(withRefs, props);
  view.render();
  const on = (name: string) => elements(view.tree).find((e) => e.props["className"] === "chat-scroll")!.props[name] as (event?: unknown) => void;
  const c = {
    view,
    get scroll() {
      return scroll;
    },
    on,
    render(next: Record<string, unknown>): void {
      props = { ...props, ...next };
      view.render(props);
    },
    /** An update from the feed, its rows `rows` px tall as first laid out. */
    show(timeline: ChatTimeline, rows: number, state: ChatViewState = { status: "live" }, catchingUp = false): void {
      if (state.status !== "unavailable" && refs.length > 0 && refs[0]!.current !== null) {
        scroll.rows = rows;
        scroll.layout();
      }
      deliver!({ hostId: "mac", paneId, state, timeline, ...(catchingUp ? { catchingUp: true } : {}) });
    },
    /** One frame; `grow` px come with its layout, after the frame callbacks. */
    frame(grow = 0): void {
      scroll.glideOn();
      if (scroll.moved) {
        scroll.moved = false;
        on("onScroll")();
      }
      for (const callback of callbacks.splice(0)) callback();
      scroll.rows += grow;
      for (let pass = 0; pass < 4; pass += 1) if (!Array.from(Observer.all, (observer) => observer.deliver()).includes(true)) break;
    },
    wheel(by: number): void {
      on("onWheel")({ deltaY: by, ctrlKey: false });
      scroll.scrollTop += by;
    },
    unmount(): void {
      const at = mounted.indexOf(c.unmount);
      if (at >= 0) mounted.splice(at, 1);
      view.unmount();
    },
  };
  mounted.push(c.unmount);
  return c;
}

describe("a long Chat opens at its end", () => {
  it("lays out the newest 12 turns whatever else the column holds, and leaves the older ones to be skipped", () => {
    const css = readFileSync(new URL("../src/renderer/styles/chat.css", import.meta.url), "utf8");
    expect(css).toMatch(/\n\.turn \{[^}]*contain: layout style paint;[^}]*content-visibility: auto;/);
    // Counted among the turns only: the Working line, the card and the inset after them do not use the count up.
    expect(css).toMatch(/\n\.turn:nth-last-child\(-n \+ 12 of \.turn\) \{ content-visibility: visible; \}/);
    expect(css).toMatch(/\n\.chat-scroll\[data-following\] \{ overflow-anchor: none; \}/);
    const c = chat();
    c.show(turns(0, 24), 4_000);
    expect(elements(c.view.tree).filter((e) => e.type === Turn)).toHaveLength(24);
  });

  it("stays at the end as the rows grow over the next frames, following all along", () => {
    const c = chat();
    c.show(turns(0, 24), 2_880);
    expect(c.scroll.gap()).toBe(0);
    for (const grow of [2_400, 900, 0, 350, 0, 0]) {
      c.frame(grow);
      expect(c.scroll.gap()).toBe(0);
    }
    expect(c.scroll.scrollTop).toBe(c.scroll.scrollHeight - c.scroll.clientHeight);
    expect(c.on("data-following")).toBe("");
    expect(following).not.toContain(false);
  });

  it("the settle alone reaches the end (no observer speaks), and stops once the height holds", () => {
    Observer.silent = true;
    const c = chat();
    c.show(turns(0, 24), 2_880);
    c.frame(2_400);
    c.frame(900);
    for (let n = 0; n < 4; n += 1) c.frame();
    expect(c.scroll.gap()).toBe(0);
    const before = asked;
    for (let n = 0; n < 5; n += 1) c.frame();
    expect(asked).toBe(before);
  });

  it("the settle is bounded: rows that never stop growing end it", () => {
    Observer.silent = true;
    const c = chat();
    c.show(turns(0, 24), 2_880);
    asked = 0;
    for (let n = 0; n < 60; n += 1) c.frame(40);
    expect(asked).toBeLessThanOrEqual(10);
  });

  it("a tile uncovered goes to the end and settles there", () => {
    Observer.silent = true;
    const c = chat("w1:p1", { covered: true });
    c.show(turns(0, 24), 2_880);
    c.render({ covered: false });
    expect(c.scroll.gap()).toBe(0);
    c.frame(1_500);
    c.frame();
    expect(c.scroll.gap()).toBe(0);
  });

  it("a bubble that folds or unfolds in the open's own measure leaves it at the end", () => {
    const c = chat();
    // A bubble of this Chat: its measure adds the Show all row, drawn once the effects ran.
    let measured = 0;
    const bubble = { scrollHeight: 900 };
    foldMeasure.watch(bubble, "mac/w1:p1", () => {
      measured += 1;
      c.scroll.rows += 260;
    });
    foldMeasure.request(bubble, "always");
    c.show(turns(0, 24), 2_880);
    expect(measured).toBe(1);
    expect(c.scroll.gap()).toBe(0);
    c.frame();
    expect(c.scroll.gap()).toBe(0);
  });
});

describe("the rows are watched whenever they are on screen", () => {
  it("the unavailable note giving way to the rows: at the end, and there still when they grow later", () => {
    const c = chat();
    c.show(turns(0, 0), 0, { status: "unavailable", reason: "notFound" });
    expect(Observer.all.size).toBe(0);
    c.show(turns(0, 24), 0);
    c.scroll.rows = 2_880;
    for (let n = 0; n < 12; n += 1) c.frame();
    expect(c.scroll.gap()).toBe(0);
    // Long after the settle: a picture.
    c.frame(600);
    expect(c.scroll.gap()).toBe(0);
  });

  it("the same rows back after the note: the new scroller goes to the end", () => {
    const rows = turns(0, 24);
    const c = chat();
    c.show(rows, 2_880);
    c.frame();
    const old = c.scroll;
    c.show(rows, 0, { status: "unavailable", reason: "unreadable" });
    c.show(rows, 0);
    expect(c.scroll).not.toBe(old);
    c.scroll.rows = 2_880;
    c.frame();
    expect(c.scroll.gap()).toBe(0);
  });

  it("the Chat itself getting shorter (the drawer opens) keeps the end in view", () => {
    const c = chat();
    c.show(turns(0, 24), 2_880);
    for (let n = 0; n < 12; n += 1) c.frame();
    c.scroll.clientHeight = 400;
    c.frame();
    expect(c.scroll.gap()).toBe(0);
  });
});

describe("your own scroll is never fought", () => {
  it("a wheel up ends the settle at once, also a small one still by the end", () => {
    Observer.silent = true;
    const c = chat();
    c.show(turns(0, 24), 2_880);
    c.frame(500);
    c.wheel(-30);
    const top = c.scroll.scrollTop;
    for (let n = 0; n < 12; n += 1) c.frame(100);
    expect(c.scroll.scrollTop).toBe(top);
  });

  it("scrolled away in the middle of the open: following lets go and nothing snaps back", () => {
    const c = chat();
    c.show(turns(0, 24), 2_880);
    c.frame();
    c.wheel(-900);
    const top = c.scroll.scrollTop;
    for (const grow of [700, 0, 300, 0]) c.frame(grow);
    expect(c.scroll.scrollTop).toBe(top);
    expect(following.at(-1)).toBe(false);
    expect(c.on("data-following")).toBeUndefined();
  });

  it("Find going to a match is your own scroll", () => {
    const gate = new ChatFollowGate();
    gate.heard({ source: "find" }, 1_000);
    expect(gate.ownScroll(1_000 + gestureGlideMs)).toBe(true);
    expect(gate.ownScroll(1_001 + gestureGlideMs)).toBe(false);
  });

  it("a place scrolled up to comes back by its row, though the rows above are another height now", () => {
    const first = chat();
    first.show(turns(0, 24), 24_000);
    first.scroll.places = new Map(Array.from({ length: 24 }, (_, n) => [`u${n}`, n * 1_000]));
    first.frame();
    first.wheel(-(first.scroll.scrollTop - 9_340));
    first.frame();
    expect(chatScrollMemory.get("mac/w1:p1")).toEqual({ atBottom: false, scrollTop: 9_340, anchorRowId: "u9", offsetInRow: 340 });
    first.unmount();
    const again = new Scroller();
    again.rows = 16_800;
    again.places = new Map(Array.from({ length: 24 }, (_, n) => [`u${n}`, n * 700]));
    const back = chat("w1:p1", {}, again);
    back.show(turns(0, 24), 16_800);
    for (let n = 0; n < 12; n += 1) back.frame();
    expect(back.scroll.scrollTop).toBe(9 * 700 + 340);
    expect(following.at(-1)).toBe(false);
  });
});

describe("the cached rows giving way to the live ones", () => {
  it("following: at the new end", () => {
    const c = chat();
    c.show(turns(20, 30), 5_000, { status: "live" }, true);
    c.frame();
    expect(c.scroll.gap()).toBe(0);
    c.show(turns(0, 34), 17_000);
    expect(c.scroll.gap()).toBe(0);
    c.frame(1_200);
    c.frame();
    expect(c.scroll.gap()).toBe(0);
    expect(following).not.toContain(false);
    expect(chatScrollMemory.get("mac/w1:p1")?.atBottom).toBe(true);
  });

  const saved = { atBottom: false, scrollTop: 3_250, anchorRowId: "u3", offsetInRow: 250 };

  it("a remembered place older than the cached rows waits for the live ones", () => {
    chatScrollMemory.set("mac/w1:p1", saved);
    const c = chat();
    c.show(turns(20, 30), 5_000, { status: "live" }, true);
    c.frame();
    c.frame();
    // The end meanwhile, not 3,250 px down rows that place was never in; and the place is not forgotten.
    expect(c.scroll.gap()).toBe(0);
    expect(chatScrollMemory.get("mac/w1:p1")).toEqual(saved);
    c.scroll.places = new Map([["u3", 3_100]]);
    c.show(turns(0, 30), 15_000);
    c.frame();
    expect(c.scroll.scrollTop).toBe(3_350);
    expect(following.at(-1)).toBe(false);
  });

  it("where you scroll while it waits stands", () => {
    chatScrollMemory.set("mac/w1:p1", saved);
    const c = chat();
    c.show(turns(20, 30), 5_000, { status: "live" }, true);
    c.frame();
    c.wheel(-1_000);
    c.frame();
    const top = c.scroll.scrollTop;
    c.scroll.places = new Map([["u3", 3_100]]);
    c.show(turns(0, 30), 15_000);
    c.frame();
    expect(c.scroll.scrollTop).toBe(top);
  });
});

describe("the row a place is kept by", () => {
  it("is the last one starting at or above the top edge; with none named, the scrollTop itself", () => {
    const scroll = new Scroller();
    scroll.rows = 10_000;
    scroll.places = new Map([["u0", 0], ["u1", 1_000], ["u2", 2_000]]);
    scroll.scrollTop = 1_999;
    expect(rowAtTop(scroll as unknown as HTMLElement)).toEqual({ anchorRowId: "u1", offsetInRow: 999 });
    expect(rememberedTop(scroll as unknown as HTMLElement, { atBottom: false, scrollTop: 5, anchorRowId: "u2", offsetInRow: 10 })).toBe(2_010);
    expect(rememberedTop(scroll as unknown as HTMLElement, { atBottom: false, scrollTop: 5, anchorRowId: null })).toBe(5);
    expect(rememberedTop(scroll as unknown as HTMLElement, { atBottom: false, scrollTop: 5, anchorRowId: "gone" })).toBeNull();
  });
});

/** Frames until nothing asks for one (at most `most`). */
function settled(c: ReturnType<typeof chat>, most = 300): void {
  for (let n = 0; n < most && (callbacks.length > 0 || c.scroll.moved || c.scroll.glide !== null); n += 1) c.frame();
}

/** The clock and the timers in the test's hands (the frames stay the model's). */
function clock(): void {
  vi.useFakeTimers({ toFake: ["setTimeout", "clearTimeout", "performance"] });
}

afterEach(() => {
  vi.useRealTimers();
});

describe("the Chat's own pins wait while you are on your way up", () => {
  const open = () => {
    clock();
    const c = chat();
    c.show(turns(0, 24), 24_000);
    for (let n = 0; n < 4; n += 1) c.frame();
    expect(c.scroll.gap()).toBe(0);
    return c;
  };

  it("small wheel ticks while rows grow add up and leave the end band", () => {
    const c = open();
    const start = c.scroll.scrollTop;
    for (let tick = 1; tick <= 6; tick += 1) {
      c.wheel(-16);
      c.frame(5);
      expect(c.scroll.scrollTop).toBe(start - 16 * tick);
      vi.advanceTimersByTime(100);
    }
    expect(following).toEqual([false]);
    vi.advanceTimersByTime(2_000);
    c.frame(300);
    expect(c.scroll.scrollTop).toBe(start - 96);
  });

  it("small wheel ticks while the timeline and the box's inset change add up too", () => {
    const c = open();
    const start = c.scroll.scrollTop;
    for (let tick = 1; tick <= 6; tick += 1) {
      c.wheel(-8);
      c.frame();
      c.show(turns(0, 24 + tick), 24_000 + 10 * tick);
      c.scroll.inset = 100 + tick;
      c.render({ bottomInset: 100 + tick });
      c.frame();
      expect(c.scroll.scrollTop).toBe(start - 8 * tick);
      vi.advanceTimersByTime(100);
    }
    expect(following).toEqual([false]);
  });

  it("a small tick that stays by the end: the pin it held off comes once its window is over", () => {
    const c = open();
    c.wheel(-16);
    c.frame(80);
    expect(c.scroll.gap()).toBe(96);
    vi.advanceTimersByTime(gestureGlideMs - 50);
    expect(c.scroll.gap()).toBe(96);
    vi.advanceTimersByTime(200);
    expect(c.scroll.gap()).toBe(0);
    expect(following).toEqual([]);
  });

  it("back down at the end inside the band: pinned again at once", () => {
    const c = open();
    c.wheel(-16);
    c.frame();
    c.wheel(16);
    c.frame(200);
    expect(c.scroll.gap()).toBe(0);
  });

  it("rows that shrink under an upward scroll already moving do not take it back", () => {
    const c = open();
    c.wheel(-30);
    c.frame();
    const top = c.scroll.scrollTop;
    c.scroll.rows += 40;
    c.wheel(-30);
    c.scroll.rows -= 5;
    c.frame();
    expect(c.scroll.scrollTop).toBe(top - 30);
  });

  it("a press held still on the scrollbar holds nothing; one that moved the Chat up does, until it is let go", () => {
    const c = open();
    const press = { target: c.scroll, currentTarget: c.scroll };
    c.on("onPointerDown")(press);
    c.frame(300);
    expect(c.scroll.gap()).toBe(0);
    c.show(turns(0, 25), 25_000);
    expect(c.scroll.gap()).toBe(0);
    c.frame();
    c.scroll.scrollTop -= 20;
    c.frame(10);
    vi.advanceTimersByTime(3_000);
    expect(c.scroll.gap()).toBe(30);
  });

  it("your send goes to the end at once, and so does New", () => {
    const c = open();
    c.wheel(-16);
    c.frame(20);
    chatSends.sent("mac/w1:p1");
    expect(c.scroll.gap()).toBe(0);
    c.frame(200);
    expect(c.scroll.gap()).toBe(0);
    c.wheel(-900);
    c.frame();
    c.show(turns(0, 25), 25_000);
    c.wheel(-16);
    (elements(c.view.tree).find((e) => e.props["className"] === "chat-new")!.props["onClick"] as () => void)();
    expect(c.scroll.gap()).toBe(0);
    c.frame(200);
    expect(c.scroll.gap()).toBe(0);
    expect(following.at(-1)).toBe(true);
  });

  it("the gate: a wheel tick, a key or Find holds the pins at once, a touch or a press once it moved the Chat up", () => {
    const gate = new ChatFollowGate();
    for (const navigation of [{ source: "wheel", deltaY: -4, ctrlKey: false }, { source: "find" }] as const) {
      gate.heard(navigation, 1_000);
      expect(gate.holdsPins(1_000 + gestureGlideMs)).toBe(true);
      expect(gate.holdsPins(1_001 + gestureGlideMs)).toBe(false);
      gate.revoke();
      expect(gate.holdsPins(1_000)).toBe(false);
    }
    for (const navigation of [{ source: "touch" }, { source: "pointerDown", onScrollbar: true }] as const) {
      gate.heard(navigation, 5_000);
      expect(gate.ownScroll(5_000)).toBe(true);
      expect(gate.holdsPins(5_000)).toBe(false);
      gate.movedUp();
      expect(gate.holdsPins(5_000)).toBe(true);
      gate.revoke();
    }
  });
});

describe("a remembered place while its row is still being read", () => {
  const saved = { atBottom: false, scrollTop: 12_238, anchorRowId: "u36", offsetInRow: 13 };
  const memory = () => chatScrollMemory.get("mac/w1:p1");
  const slice = (from: number, to: number, earlier: ChatTimeline["earlier"]): ChatTimeline => ({ ...turns(from, to), earlier });
  const place = (c: ReturnType<typeof chat>, at: number) => (c.scroll.places = new Map([["u36", at]]));

  it("a first load's partial rows: the end shows, the place is kept, and its row brings it back", () => {
    chatScrollMemory.set("mac/w1:p1", saved);
    const c = chat();
    c.show(slice(38, 40, "loading"), 2_000);
    c.frame();
    c.frame();
    expect(c.scroll.gap()).toBe(0);
    expect(memory()).toEqual(saved);
    place(c, 1_400);
    c.show(slice(34, 40, "loading"), 6_000);
    for (let n = 0; n < 4; n += 1) c.frame();
    expect(c.scroll.scrollTop).toBe(1_413);
    expect(following).toEqual([false]);
    expect(memory()).toMatchObject({ atBottom: false, anchorRowId: "u36", offsetInRow: 13 });
  });

  /** Up at u36 in rows 0 to 39. */
  const up = () => {
    const c = chat();
    c.show(turns(0, 40), 16_000);
    c.frame();
    place(c, 12_225);
    c.wheel(12_238 - c.scroll.scrollTop);
    c.frame();
    expect(memory()).toEqual(saved);
    return c;
  };
  const rowsGo = (c: ReturnType<typeof chat>, state: ChatViewState = { status: "loading" }): void => {
    c.scroll.places.clear();
    c.show(turns(0, 0), 0, state);
    c.frame();
    c.frame();
  };

  it("the rows go for a moment and come back: the place too", () => {
    const c = up();
    rowsGo(c);
    expect(memory()).toEqual(saved);
    c.show(slice(38, 40, "loading"), 2_000);
    c.frame();
    expect(c.scroll.gap()).toBe(0);
    expect(memory()).toEqual(saved);
    place(c, 1_400);
    c.show(slice(34, 40, "available"), 6_000);
    for (let n = 0; n < 4; n += 1) c.frame();
    expect(c.scroll.scrollTop).toBe(1_413);
    expect(following).not.toContain(true);
    expect(c.on("data-following")).toBeUndefined();
  });

  it("the rows cut down to the newest few, with no empty moment between: the same", () => {
    const c = up();
    c.scroll.places.clear();
    c.show(slice(38, 40, "loading"), 2_000);
    c.frame();
    expect(c.scroll.gap()).toBe(0);
    expect(memory()).toEqual(saved);
    place(c, 1_400);
    c.show(slice(34, 40, "none"), 6_000);
    c.frame();
    expect(c.scroll.scrollTop).toBe(1_413);
  });

  it("another session's rows in the old ones' place open at their end", () => {
    const at = (value: string) => ({ ...host, topology: { ...host.topology, agents: [{ paneID: "w1:p1", agentSession: { source: "herdr:claude", agent: "claude", kind: "id", value } }] } }) as unknown as HostView;
    const c = chat("w1:p1", { host: at("one") });
    c.show(turns(0, 40), 16_000);
    c.frame();
    place(c, 12_225);
    c.wheel(12_238 - c.scroll.scrollTop);
    c.frame();
    rowsGo(c);
    c.render({ host: at("two") });
    c.show(slice(50, 70, "none"), 14_000);
    c.frame();
    expect(c.scroll.gap()).toBe(0);
    expect(following).toEqual([false, true]);
  });

  it("reading ends without the row: its old pixels, or the end, followed, when the rows stop short of them", () => {
    chatScrollMemory.set("mac/w1:p1", { ...saved, scrollTop: 900 });
    const c = chat();
    c.show(slice(38, 40, "loading"), 2_000);
    c.frame();
    expect(c.scroll.gap()).toBe(0);
    c.show(slice(34, 40, "available"), 6_000);
    c.frame();
    expect(c.scroll.scrollTop).toBe(900);
    expect(following).toEqual([false]);
    c.unmount();

    following = [];
    chatScrollMemory.set("mac/w1:p2", saved);
    const short = chat("w1:p2");
    short.show(slice(38, 40, "loading"), 2_000);
    short.frame();
    short.show(slice(34, 40, "none"), 6_000);
    short.frame();
    expect(short.scroll.gap()).toBe(0);
    expect(following).toEqual([]);
    short.frame(400);
    expect(short.scroll.gap()).toBe(0);
  });

  it("your scroll, your send or a reveal in the meantime stands", () => {
    for (const way of ["scroll", "send", "reveal"] as const) {
      const pane = `w1:${way}`;
      chatScrollMemory.set(`mac/${pane}`, saved);
      const c = chat(pane);
      c.show(slice(38, 40, "loading"), 3_000);
      c.frame();
      if (way === "scroll") c.wheel(-500);
      else if (way === "send") chatSends.sent(`mac/${pane}`);
      else revealRequests.ask("mac", pane, "u39");
      c.frame();
      const top = c.scroll.scrollTop;
      place(c, 1_400);
      c.show(slice(34, 40, "none"), 3_000);
      c.frame();
      expect(c.scroll.scrollTop, way).toBe(top);
      expect(chatScrollMemory.get(`mac/${pane}`)?.atBottom, way).toBe(way === "send");
      c.unmount();
    }
  });
});

describe("Find goes to its match", () => {
  /** The text rows the column holds, and where each starts. */
  const texts = new Map<string, number>();
  const root = { isConnected: true, closest: () => null, contains: () => false };

  /** A Chat with Find open on it. */
  const finding = () => {
    clock();
    texts.clear();
    vi.stubGlobal("document", { ...document, addEventListener: () => undefined, removeEventListener: () => undefined });
    const c = chat();
    const nodes = new Map<string, unknown>();
    const nodeOf = (value: string): unknown => {
      if (!nodes.has(value)) nodes.set(value, { nodeValue: value, parentElement: { closest: () => null } });
      return nodes.get(value);
    };
    const ownerDocument = {
      createTreeWalker: () => {
        const all = Array.from(texts.keys(), nodeOf);
        return { nextNode: () => all.shift() ?? null };
      },
      createRange: () => ({
        startContainer: null as { nodeValue: string } | null,
        startOffset: 0,
        setStart(node: { nodeValue: string }, offset: number): void {
          this.startContainer = node;
          this.startOffset = offset;
        },
        setEnd: () => undefined,
        getBoundingClientRect(): object {
          const top = 50 + texts.get(this.startContainer!.nodeValue)! - c.scroll.scrollTop;
          return { top, bottom: top + 20, width: 60, height: 20 };
        },
      }),
    };
    const refs = (name: string) => elements(c.view.tree).find((e) => String(e.props["className"]).startsWith(name))!.props["ref"] as { current: object };
    c.show(turns(0, 40), 16_000);
    for (let n = 0; n < 4; n += 1) c.frame();
    Object.assign(refs("chat-col").current, { ownerDocument });
    (elements(c.view.tree).find((e) => e.props["className"] === "chat")!.props["ref"] as { current: object }).current = root;
    c.render({ keysActive: true, findSignal: 1 });
    const bar = () => elements(c.view.tree).find((e) => e.type === FindBar)!.props as unknown as { onQuery(query: string): void; onNext(): void; onClose(): void; currentIndex: number; matchCount: number };
    /** Where a text is on screen, from the scroller's top. */
    const y = (text: string): number => texts.get(text)! - c.scroll.scrollTop;
    return { c, bar, y };
  };

  it("a live turn landing before the jump left the end band does not stop it", () => {
    const { c, bar, y } = finding();
    texts.set("part of 34", 9_000);
    c.scroll.glideStep = 30;
    bar().onQuery("part of 34");
    c.frame();
    expect(c.scroll.gap()).toBe(30);
    c.show(turns(0, 41), 16_600);
    c.frame(200);
    c.scroll.glideStep = 2_000;
    settled(c);
    expect(y("part of 34")).toBeGreaterThan(0);
    expect(y("part of 34")).toBeLessThan(600);
    expect(following).toEqual([false]);
    c.show(turns(0, 42), 17_200);
    vi.advanceTimersByTime(2_000);
    settled(c);
    expect(y("part of 34")).toBeLessThan(600);
  });

  it("the turns on the way take their true heights: the first jump still ends at the match", () => {
    const { c, bar, y } = finding();
    texts.set("part of 11", 2_000);
    bar().onQuery("part of 11");
    c.frame();
    c.frame();
    texts.set("part of 11", 9_500);
    c.scroll.rows += 8_000;
    settled(c);
    expect(y("part of 11")).toBeGreaterThan(0);
    expect(y("part of 11")).toBeLessThan(600);
    expect(callbacks).toHaveLength(0);
  });

  it("turns shorter than their guess on the way are no clamp", () => {
    const { c, bar, y } = finding();
    texts.set("part of 11", 4_000);
    c.scroll.glideStep = 60;
    bar().onQuery("part of 11");
    c.scroll.rows -= 5;
    c.frame();
    c.scroll.glideStep = 2_000;
    settled(c);
    expect(following).toEqual([false]);
    expect(y("part of 11")).toBeLessThan(600);
  });

  it("each query goes to its own match, and one with none stops the last jump where it is", () => {
    const { c, bar, y } = finding();
    texts.set("alpha", 3_000);
    texts.set("alpine", 9_000);
    bar().onQuery("al");
    c.frame();
    bar().onQuery("alpi");
    settled(c);
    expect(y("alpine")).toBeGreaterThan(0);
    expect(y("alpine")).toBeLessThan(600);
    bar().onQuery("alpha");
    c.frame();
    bar().onQuery("nowhere");
    const top = c.scroll.scrollTop;
    settled(c);
    expect(c.scroll.scrollTop).toBe(top);
    expect(top).toBeGreaterThan(3_000);
  });

  it("closed on the way, it still gets to the match", () => {
    const { c, bar, y } = finding();
    texts.set("part of 11", 2_000);
    bar().onQuery("part of 11");
    c.frame();
    bar().onClose();
    settled(c);
    expect(y("part of 11")).toBeGreaterThan(0);
    expect(y("part of 11")).toBeLessThan(600);
  });

  it("stays at its match when earlier ones come in above it", () => {
    const { c, bar } = finding();
    texts.set("match two", 9_000);
    texts.set("match three", 12_000);
    bar().onQuery("match");
    settled(c);
    bar().onNext();
    settled(c);
    expect(bar().currentIndex).toBe(1);
    const later = Array.from(texts);
    texts.clear();
    for (const [text, at] of [["match one", 500] as const, ...later]) texts.set(text, at);
    c.show(turns(-3, 40), 17_000);
    expect(bar().matchCount).toBe(3);
    expect(bar().currentIndex).toBe(2);
  });

  for (const [name, act] of [
    ["a wheel", (c) => c.on("onWheel")({ deltaY: 5, ctrlKey: false })],
    ["a touch", (c) => c.on("onTouchMove")()],
    ["a press", (c) => c.on("onPointerDown")({ target: {}, currentTarget: c.scroll })],
    ["the Chat going away", (c) => c.unmount()],
  ] as [string, (c: ReturnType<typeof chat>) => void][]) {
    it(`${name} ends the jump where it is, with no look after it`, () => {
      const { c, bar } = finding();
      texts.set("part of 11", 2_000);
      bar().onQuery("part of 11");
      c.frame();
      const top = c.scroll.scrollTop;
      act(c);
      texts.set("part of 11", 9_500);
      for (let n = 0; n < 20; n += 1) for (const callback of (c.scroll.glideOn(), callbacks.splice(0))) callback();
      expect(c.scroll.scrollTop).toBe(top);
      expect(callbacks).toHaveLength(0);
    });
  }

  it("your send ends the jump at the end", () => {
    const { c, bar } = finding();
    texts.set("part of 11", 2_000);
    bar().onQuery("part of 11");
    c.frame();
    chatSends.sent("mac/w1:p1");
    settled(c);
    expect(c.scroll.gap()).toBe(0);
    expect(following.at(-1)).toBe(true);
  });

  it("the looks are bounded: a match that never comes into view ends them", () => {
    const scroll = new Scroller();
    scroll.rows = 50_000;
    const jump = new FindJump();
    const range = { getBoundingClientRect: () => ({ top: 5_000, bottom: 5_020, width: 60, height: 20 }) } as unknown as Range;
    const ends = (drift: number): number => {
      asked = 0;
      jump.go(range, scroll as unknown as HTMLElement, () => 0);
      for (let n = 0; n < 1_000 && jump.pending; n += 1) {
        scroll.glideOn();
        scroll.scrollTop += drift;
        for (const callback of callbacks.splice(0)) callback();
      }
      expect(jump.pending).toBe(false);
      return asked;
    };
    expect(ends(0)).toBeLessThanOrEqual((findCorrections + 1) * (findSteadyFrames + 2));
    scroll.scrollTop = 0;
    expect(ends(1)).toBe(findFrames);
  });
});
