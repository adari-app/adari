// A long message of yours folds on the Mac as it does on the phone
// (App/CompanionChatView.swift, CompanionChatUserMessage): past 8 rows at the
// bubble's width it shows its first 8 and "Show all"; opened, all of it and
// "Show less", which folds it again. The control shows only when the fold
// hides something. Copy takes the whole text; a search hit opens the fold;
// opening or folding never lets go of the newest row while following, and
// leaves the rows above in place while scrolled up; Show less keeps the
// folded message in view. The bubbles measure in one batch (bubble-fold.ts
// FoldMeasure): once when they show, the line height once per Chat, again
// only when a width, a text's own height or the fonts change.
//
// The real bubble and Chat run on the small hooks host. The bubble's text
// element is a model: its full height (scrollHeight) is its rows times 22 px,
// its size what the observer delivers (at most 8 rows where the fold's
// max-height holds that element itself), each read counted; the browser's
// scroller is the chat-gesture.test.ts model (a scrollTop past the end is
// clamped; a frame delivers the scroll event, then the resize observers).

import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

import { bubbleFolds, foldCloseShift, foldHides, foldKind, foldMeasure, foldRows, showAllText, showLessText } from "../src/renderer/chat/bubble-fold";
import { decodeSessionTopology } from "../src/main/herdr/wire";
import { timelineItemCount, turnUserMessage, userMessage, type ChatItem, type ChatTimeline } from "../src/shared/chat/model";
import type { ChatUpdateEvent, HostView } from "../src/shared/ipc-contract";
import type { SidebarRow } from "../src/shared/sidebar-model";
import { timelineOf, user } from "./support/chat-lines";
import { HookHost, elements } from "./support/fake-hooks";

vi.mock("react", async (importOriginal) => {
  const actual = await importOriginal<typeof import("react")>();
  const { fakeReact } = await import("./support/fake-hooks");
  const hooks = { ...fakeReact, useLayoutEffect: fakeReact.useEffect };
  return { ...actual, ...hooks, default: { ...actual, ...hooks } };
});

const { ChatView, CopyMessage, ItemRow, UserBubble } = await import("../src/renderer/chat/ChatView");
const { pendingMessages } = await import("../src/renderer/chat/chat-state");
const { revealRequests, useReveal } = await import("../src/renderer/search/reveal");

/** One row of the bubble's text, in px (the model's line height). */
const row = 22;

/** Every layout read of the bubbles' text elements, by kind. */
const reads = { scrollHeight: 0, clientWidth: 0, style: 0 };

/**
 * The bubble's text element as the fold measures it: `rows` rows at `width` px. Drawn, it is all its rows, or at
 * most 8 while the element itself carries the fold's max-height (`clamped`, from the bubble as drawn now).
 */
class TextBox {
  clamped: () => boolean = () => false;
  constructor(
    public rows: number,
    public width = 600,
  ) {}
  get scrollHeight(): number {
    reads.scrollHeight += 1;
    return this.rows * row;
  }
  get clientWidth(): number {
    reads.clientWidth += 1;
    return this.width;
  }
  /** What the observer delivers (no read): its width, and its height as drawn. */
  size(): { width: number; height: number } {
    return { width: this.width, height: (this.clamped() ? Math.min(this.rows, foldRows) : this.rows) * row };
  }
}

/** Each resize observer's callback and what it observes. */
let observers: { callback: (entries: unknown[]) => void; targets: unknown[] }[] = [];
/** A frame's resize observers: each gets the size of each target it observes; then the Chat's batch. */
function deliver(): void {
  for (const observer of observers.slice()) {
    observer.callback(observer.targets.map((target) => ({ target, contentRect: target instanceof TextBox ? target.size() : { width: 0, height: 0 } })));
  }
  foldMeasure.flush();
}
/** The page's fonts: their status, and a font that finished loading. */
let fontListeners: (() => void)[] = [];
let fontStatus = "loaded";

beforeEach(() => {
  observers = [];
  fontListeners = [];
  fontStatus = "loaded";
  reads.scrollHeight = 0;
  reads.clientWidth = 0;
  reads.style = 0;
  bubbleFolds.clear();
  foldMeasure.reset();
  vi.stubGlobal("getComputedStyle", () => {
    reads.style += 1;
    return { lineHeight: `${row}px` };
  });
  vi.stubGlobal("requestAnimationFrame", (callback: (time: number) => void) => {
    callback(0);
    return 0;
  });
  vi.stubGlobal(
    "ResizeObserver",
    class {
      private readonly own: { callback: (entries: unknown[]) => void; targets: unknown[] };
      constructor(callback: (entries: unknown[]) => void) {
        this.own = { callback, targets: [] };
        observers.push(this.own);
      }
      observe(target: unknown): void {
        this.own.targets.push(target);
      }
      unobserve(target: unknown): void {
        this.own.targets = this.own.targets.filter((each) => each !== target);
      }
      disconnect(): void {
        observers = observers.filter((each) => each !== this.own);
      }
    },
  );
  vi.stubGlobal("document", {
    fonts: {
      get status() {
        return fontStatus;
      },
      ready: Promise.resolve(),
      addEventListener: (type: string, listener: () => void) => {
        if (type === "loadingdone") fontListeners.push(listener);
      },
    },
  });
});

afterEach(() => {
  vi.restoreAllMocks();
  vi.unstubAllGlobals();
});

const longText = Array.from({ length: 12 }, (_, n) => `Step ${n + 1}: check the invented widget's setting`).join("\n");
/** A message of 3 long lines: how many rows it draws depends on the bubble's width (measured). */
const wrappedText = Array.from({ length: 3 }, (_, n) => `Paragraph ${n + 1}: ` + "an invented sentence about the widget's settings, ".repeat(8)).join("\n");

/**
 * A bubble on the host, measured as the Chat's batch does (unless `measured` is false). Its text element (the one
 * the fold measures, React's ref call) is the model's `box`; `clip` is the box the fold clips to 8 rows.
 */
function bubble(box: TextBox, props: { id?: string; text?: string; chat?: string } = {}, measured = true) {
  const ui = new HookHost(UserBubble as (p: object) => unknown, { id: props.id ?? "u1", text: props.text ?? wrappedText, chat: props.chat ?? "mac/w1:p1" });
  ui.render();
  const textElement = () => elements(ui.tree).find((e) => typeof e.props["ref"] === "function")!;
  const clip = () => elements(ui.tree).find((e) => typeof e.props["className"] === "string" && (e.props["className"] as string).startsWith("bubble-t"))!;
  box.clamped = () => (textElement().props["style"] as { maxHeight?: string } | undefined)?.maxHeight !== undefined;
  (textElement().props["ref"] as (element: unknown) => void)(box);
  if (measured) foldMeasure.flush();
  const button = () => elements(ui.tree).find((e) => e.type === "button" && e.props["className"] === "bubble-more");
  return {
    ui,
    /** The control's own element as React's ref gets it. */
    setControl: (element: unknown): void => {
      (button()!.props["ref"] as { current: unknown }).current = element;
    },
    textElement,
    clip,
    button,
    label: () => button()?.props["children"] as string | undefined,
    /** A click on the control; whether it went on to the bubble's own click. */
    press: (): boolean => {
      let propagated = true;
      (button()!.props["onClick"] as (event: unknown) => void)({ stopPropagation: () => (propagated = false) });
      return propagated;
    },
    /** Clipped to 8 rows, the last fading (the fold's class). */
    folded: () => clip().props["className"] === "bubble-t folded",
  };
}

describe("the fold's rule (the phone's: 8 rows, 2 px of slack)", () => {
  it("hides rows only past 8 drawn rows", () => {
    expect(foldRows).toBe(8);
    expect(foldHides(8 * row, row)).toBe(false);
    expect(foldHides(8 * row + 2, row)).toBe(false);
    expect(foldHides(9 * row, row)).toBe(true);
    // A line height the page cannot read folds nothing.
    expect(foldHides(40 * row, Number.NaN)).toBe(false);
  });
});

describe("your message's bubble on the Mac", () => {
  it("shows a message of 8 rows whole, with no button", () => {
    const b = bubble(new TextBox(8));
    expect(b.folded()).toBe(false);
    expect(b.button()).toBeUndefined();
    expect(b.clip().props["style"]).toBeUndefined();
  });

  it("folds a message of 9 rows to its first 8 with Show all under them", () => {
    const b = bubble(new TextBox(9));
    expect(b.folded()).toBe(true);
    expect(b.clip().props["style"]).toEqual({ maxHeight: "8lh" });
    expect(b.label()).toBe(showAllText);
    expect(b.button()!.props["aria-expanded"]).toBe(false);
  });

  it("opens with Show all and folds again with Show less", () => {
    const b = bubble(new TextBox(12));
    b.press();
    expect(b.folded()).toBe(false);
    expect(b.label()).toBe(showLessText);
    expect(b.button()!.props["aria-expanded"]).toBe(true);
    expect(bubbleFolds.isOpen("mac/w1:p1", "u1")).toBe(true);
    b.press();
    expect(b.folded()).toBe(true);
    expect(b.label()).toBe(showAllText);
    expect(bubbleFolds.isOpen("mac/w1:p1", "u1")).toBe(false);
  });

  it("names the control as a button the keyboard reaches, with the phone's words", () => {
    const b = bubble(new TextBox(10));
    const button = b.button()!;
    // A real <button>: in the tab order, Return and Space press it, VoiceOver reads its words.
    expect(button.type).toBe("button");
    expect(button.props["type"]).toBe("button");
    expect(button.props["tabIndex"]).toBeUndefined();
    expect(button.props["aria-hidden"]).toBeUndefined();
    expect(b.label()).toBe("Show all");
  });

  it("folds a message that wraps past 8 rows once the bubble gets narrower, and shows it whole again when wider", () => {
    const box = new TextBox(7, 600);
    const b = bubble(box);
    // The observer's first delivery: its size as it showed (measured already).
    deliver();
    expect(b.button()).toBeUndefined();
    // The window narrower: the same text now draws 11 rows.
    box.width = 320;
    box.rows = 11;
    deliver();
    expect(b.folded()).toBe(true);
    expect(b.label()).toBe(showAllText);
    box.width = 600;
    box.rows = 7;
    deliver();
    expect(b.folded()).toBe(false);
    expect(b.button()).toBeUndefined();
  });

  it("keeps the whole text in a folded bubble, so a selection through it copies all of it", () => {
    const b = bubble(new TextBox(12), { text: longText });
    expect(b.folded()).toBe(true);
    expect(b.textElement().props["children"]).toBe(longText);
  });

  it("copies the whole text with the message's Copy while folded", () => {
    const copied: string[] = [];
    const item: ChatItem = { type: "user", value: userMessage("u1", longText, 0) };
    const rowHost = new HookHost(ItemRow as (p: object) => unknown, { item, onCopy: (t: string) => copied.push(t), onMenu: () => undefined, fold: "mac/w1:p1" });
    rowHost.render();
    const copy = elements(rowHost.tree).find((e) => e.type === CopyMessage)!;
    expect(copy.props["text"]).toBe(longText);
    const shown = elements(rowHost.tree).find((e) => e.type === UserBubble)!;
    expect(shown.props).toMatchObject({ id: "u1", text: longText, chat: "mac/w1:p1" });
    // The row's menu (Copy, Copy message) takes the whole text too.
    const menus: string[] = [];
    const withMenu = new HookHost(ItemRow as (p: object) => unknown, { item, onCopy: () => undefined, onMenu: (_e: unknown, t: string) => menus.push(t) });
    withMenu.render();
    (elements(withMenu.tree).find((e) => e.props["className"] === "msg-u")!.props["onContextMenu"] as (e: unknown) => void)({ preventDefault: () => undefined });
    expect(menus).toEqual([longText]);
  });

  it("keeps a message opened in one Chat apart from the same id in another, and folds all again once the Chat goes", () => {
    const here = bubble(new TextBox(12), { chat: "mac/w1:p1" });
    const there = bubble(new TextBox(12), { chat: "mac/w1:p2" });
    here.press();
    expect(here.folded()).toBe(false);
    expect(there.folded()).toBe(true);
    bubbleFolds.forget("mac/w1:p1");
    expect(here.folded()).toBe(true);
  });
});

describe("a search hit in a folded message", () => {
  it("opens the message as the Chat goes to it", () => {
    const timeline = timelineOf([user(longText, "u-long", 0)]).timeline;
    const id = turnUserMessage(timeline.turns[0]!)!.id;
    vi.stubGlobal("requestAnimationFrame", () => 0);
    const scroller = { current: null };
    const Reveal = (props: Parameters<typeof useReveal>[0]): null => {
      useReveal(props);
      return null;
    };
    const host = new HookHost(Reveal as (p: object) => unknown, {
      hostId: "mac",
      paneId: "w1:p1",
      timeline,
      chatLoading: false,
      unavailable: false,
      scroller,
      loadEarlier: () => undefined,
      stopFollowing: () => undefined,
    });
    host.render();
    expect(bubbleFolds.isOpen(bubbleFolds.chatKey("mac", "w1:p1"), id)).toBe(false);
    revealRequests.ask("mac", "w1:p1", id);
    expect(bubbleFolds.isOpen(bubbleFolds.chatKey("mac", "w1:p1"), id)).toBe(true);
    revealRequests.clear();
  });
});

// The Chat around it: the browser's scroller (chat-gesture.test.ts's model).
class Scroller {
  rows = 0;
  readonly clientHeight = 754;
  private top = 0;
  moved = false;
  readonly row = { tagName: "DIV" };
  readonly clientLeft = 0;
  readonly clientWidth = 1_000;
  readonly ownerDocument = { addEventListener: () => undefined, removeEventListener: () => undefined, body: {}, documentElement: {}, defaultView: null };
  getBoundingClientRect() {
    return { left: 0, right: 1_015, top: 0, bottom: this.clientHeight };
  }
  get scrollHeight(): number {
    return this.rows;
  }
  get scrollTop(): number {
    return this.top;
  }
  set scrollTop(value: number) {
    const next = Math.max(0, Math.min(value, this.scrollHeight - this.clientHeight));
    if (next === this.top) return;
    this.top = next;
    this.moved = true;
  }
  layout(): void {
    this.scrollTop = this.top;
  }
  contains(node: unknown): boolean {
    return node === this || node === this.row;
  }
}

describe("opening and folding in the Chat", () => {
  let deliver: ((event: ChatUpdateEvent) => void) | null = null;
  let told: boolean[] = [];

  beforeEach(() => {
    told = [];
    vi.stubGlobal("window", {
      herdrDesktop: {
        openChat: () => undefined,
        closeChat: () => undefined,
        loadEarlierChat: () => Promise.resolve(),
        setChatFollowing: (value: boolean) => told.push(value),
        copyText: () => undefined,
        onChatUpdate: (listener: (event: ChatUpdateEvent) => void) => {
          deliver = listener;
          return () => undefined;
        },
      },
      innerWidth: 1280,
      innerHeight: 800,
      addEventListener: () => undefined,
      removeEventListener: () => undefined,
      getSelection: () => null,
    });
    vi.stubGlobal("document", { body: { classList: { add: () => undefined, remove: () => undefined, contains: () => false } }, activeElement: null, fonts: { ready: Promise.resolve() } });
    vi.stubGlobal("CSS", { escape: (value: string) => value });
    pendingMessages.clear();
    revealRequests.clear();
  });

  const topology = decodeSessionTopology({
    version: "0.9.5",
    protocol: 22,
    workspaces: [],
    tabs: [],
    panes: [{ pane_id: "w1:p1", terminal_id: "t-0", workspace_id: "w1", tab_id: "w1:t1", focused: false, agent: "claude", agent_status: "idle", revision: 1 }],
    layouts: [],
    agents: [{ pane_id: "w1:p1", agent: "claude", agent_status: "idle", terminal_id: "t-0", state_change_seq: 3, agent_session: { source: "herdr:claude", agent: "claude", kind: "id", value: "s-0" } }],
  });
  const host = { id: "mac", name: "Mac mini", state: "connected", topology, connection: 1, incarnation: 1, epoch: 1 } as unknown as HostView;
  const pane = { paneID: "w1:p1", name: "claude 1", workspaceLabel: "ops", isAgent: true, kind: "claude", status: "idle", glyph: "idle" } as unknown as SidebarRow;

  /** 30 messages of 60 px each; the 25th is long (its fold opens 120 px taller). */
  function chat() {
    const scroll = new Scroller();
    const column = {};
    const withRefs = (p: object): unknown => {
      const tree = (ChatView as (p: object) => unknown)(p);
      for (const element of elements(tree)) {
        const ref = element.props["ref"] as { current: unknown } | undefined;
        if (ref === undefined || ref === null || typeof ref !== "object") continue;
        if (element.props["className"] === "chat-scroll") ref.current = scroll;
        if (element.props["className"] === "chat-col") ref.current = column;
      }
      return tree;
    };
    const view = new HookHost<Record<string, unknown>>(withRefs, { host, row: pane, onShowTerminal: () => undefined, bottomInset: 0 });
    view.render();
    const timeline: ChatTimeline = timelineOf(Array.from({ length: 30 }, (_, n) => user(n === 24 ? longText : `message ${n}`, `u-${n}`, n))).timeline;
    scroll.rows = timelineItemCount(timeline) * 60;
    deliver!({ hostId: "mac", paneId: "w1:p1", state: { status: "live" }, timeline });
    scroll.layout();
    const handler = (name: string) => (event: unknown): void => (elements(view.tree).find((e) => e.props["className"] === "chat-scroll")!.props[name] as (e: unknown) => void)(event);
    const frame = (): void => {
      if (scroll.moved) {
        scroll.moved = false;
        handler("onScroll")({});
      }
      for (const observer of observers.slice()) observer.callback([]);
      scroll.moved = false;
    };
    frame();
    const id = turnUserMessage(timeline.turns[24]!)!.id;
    return { view, scroll, handler, frame, id };
  }

  /** The person's click on the long message's control: a press on a row (never the scrollbar), then the fold's change. */
  function click(c: ReturnType<typeof chat>, b: ReturnType<typeof bubble>, grows: number): void {
    c.handler("onPointerDown")({ target: c.scroll.row, currentTarget: c.scroll, clientX: 500, clientY: 300, button: 0 });
    b.press();
    c.scroll.rows += grows;
    c.scroll.layout();
    c.frame();
  }

  it("keeps following the newest row when a fold opens or folds again while following", () => {
    const c = chat();
    const end = (): number => c.scroll.scrollHeight - c.scroll.clientHeight;
    expect(c.scroll.scrollTop).toBe(end());
    const b = bubble(new TextBox(12), { id: c.id, text: longText, chat: "mac/w1:p1" });
    click(c, b, 120);
    expect(b.label()).toBe(showLessText);
    expect(c.scroll.scrollTop).toBe(end());
    click(c, b, -120);
    expect(b.label()).toBe(showAllText);
    expect(c.scroll.scrollTop).toBe(end());
    expect(told).not.toContain(false);
    c.view.unmount();
  });

  it("leaves the rows above in place when a fold opens or folds again while scrolled up", () => {
    const c = chat();
    // The person's wheel up: following lets go.
    c.handler("onWheel")({ deltaY: -400, ctrlKey: false });
    c.scroll.scrollTop = 800;
    c.frame();
    expect(told.at(-1)).toBe(false);
    const b = bubble(new TextBox(12), { id: c.id, text: longText, chat: "mac/w1:p1" });
    click(c, b, 120);
    expect(c.scroll.scrollTop).toBe(800);
    click(c, b, -120);
    expect(c.scroll.scrollTop).toBe(800);
    expect(told.at(-1)).toBe(false);
    expect(elements(c.view.tree).some((e) => e.props["className"] === "chat-new")).toBe(false);
    c.view.unmount();
  });

  it("folds every message again once the Chat goes", () => {
    const c = chat();
    bubbleFolds.setOpen("mac/w1:p1", c.id, true);
    c.view.unmount();
    expect(bubbleFolds.isOpen("mac/w1:p1", c.id)).toBe(false);
  });
});

// The queued and waiting bubbles fold as the phone's do (its CompanionChatPendingBubble draws its
// text with CompanionChatUserMessage, the sent message's view, fold and all).
describe("a pending bubble (Sending…, Queued, Not sent)", () => {
  const message = (state: string) => ({ id: "p1", key: "mac/w1:p1", text: longText, match: "", attachments: { paths: [], count: 0 }, sentAtMs: Date.now(), state, scope: null });

  it("folds by the same rule as a sent message, kept for its own Chat", async () => {
    const { PendingBubble } = await import("../src/renderer/chat/ChatView");
    vi.stubGlobal("window", { herdrDesktop: {}, addEventListener: () => undefined, removeEventListener: () => undefined });
    for (const state of ["sending", "sent", "notSent"]) {
      const ui = new HookHost(PendingBubble as (p: object) => unknown, { message: message(state), working: true, now: Date.now(), onMenu: () => undefined });
      ui.render();
      const shown = elements(ui.tree).find((e) => e.type === UserBubble)!;
      expect(shown.props).toMatchObject({ id: "p1", text: longText, chat: "mac/w1:p1" });
    }
  });

  it("opens with Show all and never puts a Not sent message back in the box with that click", () => {
    const b = bubble(new TextBox(12), { id: "p1", chat: "mac/w1:p1" });
    expect(b.press()).toBe(false);
    expect(b.label()).toBe(showLessText);
  });
});

describe("Show less keeps the folded message in view", () => {
  /**
   * A Chat 600 px tall around a bubble opened 2,548 px taller than folded, the reader well below its top (the
   * measured case: the control 288.5 px down the viewport at scrollTop 3,426). The control sits where the
   * bubble's text ends, so folding moves it up by the rows that went.
   */
  function tallChat(scrollTop: number, lost = 2_548) {
    const scroller = {
      top: scrollTop,
      scrollHeight: 20_000,
      clientHeight: 600,
      get scrollTop(): number {
        return this.top;
      },
      set scrollTop(value: number) {
        this.top = Math.max(0, Math.min(value, this.scrollHeight - this.clientHeight));
      },
      getBoundingClientRect: () => ({ top: 0 }),
    };
    const b = bubble(new TextBox(140));
    b.press();
    expect(b.label()).toBe(showLessText);
    // The control's place in the Chat: 3,714.5 px down while open, the rows that went less when folded.
    const controlAt = (): number => 3_714.5 - (b.folded() ? lost : 0);
    b.setControl({
      closest: (selector: string) => (selector === ".chat-scroll" ? scroller : null),
      getBoundingClientRect: () => ({ top: controlAt() - scroller.top, height: 20 }),
    });
    return { b, scroller, inView: (): number => controlAt() - scroller.top };
  }

  it("scrolls back to the control's old place when the fold closes far above the viewport", () => {
    const c = tallChat(3_426);
    expect(c.inView()).toBe(288.5);
    c.b.press();
    expect(c.b.folded()).toBe(true);
    // Without the keep, the control would be 2,259.5 px above the viewport.
    expect(c.scroller.scrollTop).toBe(878);
    expect(c.inView()).toBe(288.5);
    expect(foldCloseShift(288.5, -2_259.5, 600, 20)).toBe(-2_548);
  });

  it("leaves the rows above where they were for a short fold that stays in view", () => {
    const c = tallChat(3_426, 120);
    c.b.press();
    expect(c.scroller.scrollTop).toBe(3_426);
    expect(c.inView()).toBe(168.5);
    expect(foldCloseShift(288.5, 168.5, 600, 20)).toBe(0);
  });

  it("leaves the end to the Chat's pin while following the newest row", () => {
    const c = tallChat(20_000 - 600);
    c.b.press();
    expect(c.b.folded()).toBe(true);
    expect(c.scroller.scrollTop).toBe(20_000 - 600);
  });
});

describe("what the fold costs at first layout", () => {
  it("reads each bubble its text cannot decide once at mount, the line height once for the Chat, no other ever", () => {
    // 30 messages of a few long lines: their rows depend on the width.
    const wrapped = Array.from({ length: 30 }, (_, n) => bubble(new TextBox(20), { id: `w${n}`, chat: "mac/w1:p1" }, false));
    // 10 messages of 12 lines: 9 lines or more always fold, at any width or type; never read.
    const lined = Array.from({ length: 10 }, (_, n) => bubble(new TextBox(12), { id: `l${n}`, text: longText, chat: "mac/w1:p1" }, false));
    // A short one never folds; never read.
    const ok = bubble(new TextBox(1), { id: "u-ok", text: "go on", chat: "mac/w1:p1" }, false);
    // The Chat's batch, before it paints.
    foldMeasure.flush();
    expect(reads).toEqual({ scrollHeight: 30, clientWidth: 0, style: 1 });
    expect(wrapped.every((b) => b.folded() && b.label() === showAllText)).toBe(true);
    expect(lined.every((b) => b.folded() && b.label() === showAllText)).toBe(true);
    expect(ok.button()).toBeUndefined();
    // The observer's first delivery is the size they showed at: nothing read again.
    deliver();
    expect(reads).toEqual({ scrollHeight: 30, clientWidth: 0, style: 1 });
  });

  it("tells from the text alone when it can: 9 lines or more always fold, 8 rows of characters or fewer never", () => {
    expect(foldKind(longText)).toBe("always");
    expect(foldKind(Array.from({ length: 9 }, () => "x").join("\n"))).toBe("always");
    // The last line break draws no row; the ones before it draw blank rows.
    expect(foldKind(Array.from({ length: 8 }, () => "x").join("\n") + "\n")).toBe("never");
    expect(foldKind(Array.from({ length: 8 }, () => "x").join("\n") + "\n\n\n")).toBe("always");
    expect(foldKind("go on")).toBe("never");
    expect(foldKind("a".repeat(9))).toBe("measure");
    expect(foldKind(wrappedText)).toBe("measure");
    expect(foldKind(Array.from({ length: 8 }, () => "").join("\n"))).toBe("never");
  });

  it("reads nothing on an update that changes no message of yours (a reply streaming in other rows)", () => {
    const boxes = Array.from({ length: 10 }, () => new TextBox(20));
    const shown = boxes.map((box, n) => bubble(box, { id: `u${n}`, chat: "mac/w1:p1" }, false));
    foldMeasure.flush();
    deliver();
    const before = { ...reads };
    for (const [n, b] of shown.entries()) b.ui.render({ id: `u${n}`, text: wrappedText, chat: "mac/w1:p1" } as never);
    foldMeasure.flush();
    deliver();
    expect(reads).toEqual(before);
  });

  it("reads a bubble again when its own text changes", () => {
    const box = new TextBox(20);
    const b = bubble(box);
    deliver();
    const before = reads.scrollHeight;
    box.rows = 4;
    b.ui.render({ id: "u1", text: "Step 1: invented\nStep 2: shorter now", chat: "mac/w1:p1" } as never);
    foldMeasure.flush();
    expect(reads.scrollHeight).toBe(before + 1);
    expect(b.button()).toBeUndefined();
  });
});

describe("blank rows at the end of a message", () => {
  /** 8 lines of one character: 8 rows at any width, decided from the text alone. */
  const eight = Array.from({ length: 8 }, (_, n) => String(n)).join("\n");
  const crlf = (text: string): string => text.replaceAll("\n", "\r\n");

  it("shows 8 lines and one final line break whole: that last break draws no row", () => {
    for (const text of [eight + "\n", "x" + "\n".repeat(8), crlf(eight + "\n")]) {
      expect(foldKind(text)).not.toBe("always");
      const b = bubble(new TextBox(8), { text });
      expect(b.button()).toBeUndefined();
      expect(b.folded()).toBe(false);
    }
  });

  it("folds 8 lines and two or more final line breaks: every break before the last draws a blank row", () => {
    for (const ends of ["\n\n", "\n\n\n\n"]) {
      for (const text of [eight + ends, crlf(eight + ends)]) {
        expect(foldKind(text)).toBe("always");
        const b = bubble(new TextBox(8 + ends.length - 1), { text });
        expect(b.folded()).toBe(true);
        expect(b.label()).toBe(showAllText);
      }
    }
    // Nothing but line breaks: 9 of them draw 9 blank rows.
    expect(foldKind("\n".repeat(9))).toBe("always");
    expect(foldKind("\n".repeat(8))).toBe("never");
  });

  it("folds 9 lines with or without a final line break, with LF or CRLF", () => {
    const nine = eight + "\n8";
    for (const text of [nine, nine + "\n", crlf(nine), crlf(nine + "\n")]) {
      expect(foldKind(text)).toBe("always");
      const b = bubble(new TextBox(9), { text });
      expect(b.folded()).toBe(true);
      expect(b.label()).toBe(showAllText);
    }
  });
});

describe("a type change at the same width", () => {
  it("drops Show all from a message the new type draws in 7 rows, once the font finished loading", () => {
    const box = new TextBox(13, 216);
    const b = bubble(box);
    deliver();
    expect(b.label()).toBe(showAllText);
    // The smaller type: 7 rows at the same width; the folded box was 8 rows and is 7 now, no width change.
    box.rows = 7;
    for (const listener of fontListeners) listener();
    foldMeasure.flush();
    expect(b.button()).toBeUndefined();
    expect(b.folded()).toBe(false);
  });

  it("folds a 7-row message the larger type draws in 13 rows: its own height changed at the same width", () => {
    const box = new TextBox(7, 216);
    const b = bubble(box);
    deliver();
    expect(b.button()).toBeUndefined();
    box.rows = 13;
    deliver();
    expect(b.folded()).toBe(true);
    expect(b.label()).toBe(showAllText);
    expect(box.width).toBe(216);
  });

  it("drops Show all and the fade when the type goes back to exactly 8 rows at the same width, then reads nothing more", () => {
    const box = new TextBox(8, 216);
    const b = bubble(box);
    deliver();
    expect(b.button()).toBeUndefined();
    // The larger type: 14 rows at the same width.
    box.rows = 14;
    deliver();
    expect(b.folded()).toBe(true);
    expect(b.label()).toBe(showAllText);
    // The frame that draws it folded: 8 rows show.
    deliver();
    // The first type again: exactly 8 rows, as many as the folded box draws.
    box.rows = 8;
    deliver();
    expect(b.button()).toBeUndefined();
    expect(b.folded()).toBe(false);
    expect(b.clip().props["style"]).toBeUndefined();
    // Settled: the frames after it read nothing.
    const settled = { ...reads };
    deliver();
    deliver();
    expect(reads).toEqual(settled);
    expect(box.width).toBe(216);
  });

  it("folds at 13 rows and shows the message whole again at 7, the type changing at the same width", () => {
    const box = new TextBox(7, 216);
    const b = bubble(box);
    deliver();
    box.rows = 13;
    deliver();
    expect(b.label()).toBe(showAllText);
    deliver();
    box.rows = 7;
    deliver();
    expect(b.button()).toBeUndefined();
    expect(b.folded()).toBe(false);
    const settled = { ...reads };
    deliver();
    expect(reads).toEqual(settled);
  });

  it("measures every bubble again once the page's fonts are ready, if they were still loading", async () => {
    fontStatus = "loading";
    let ready: () => void = () => undefined;
    vi.stubGlobal("document", {
      fonts: { status: "loading", ready: new Promise<void>((resolve) => (ready = resolve)), addEventListener: () => undefined },
    });
    const box = new TextBox(7, 216);
    const b = bubble(box);
    expect(b.button()).toBeUndefined();
    box.rows = 13;
    ready();
    await Promise.resolve();
    await Promise.resolve();
    foldMeasure.flush();
    expect(b.label()).toBe(showAllText);
  });
});
