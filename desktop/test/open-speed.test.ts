// A Chat's open timed on the Mac (speed-watches.ts OpenTimes): from its
// follow to its live transcript complete on screen, each step taken in the
// commit that drew it (ChatView's layout effect, which runs anyway): the kept
// rows, the live transcript's first rows, the timeline complete, the first
// layout's own time (the fold's batch, when it read anything); its counts once
// complete. Its outcomes: live, kept only, no transcript, left. And what it
// costs: ChatView renders and reads the same with timing on and off.

import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

import { decodeSessionTopology } from "../src/main/herdr/wire";
import { emptyTimeline, makeTurn, userMessage, type ChatItem, type ChatTimeline } from "../src/shared/chat/model";
import type { ChatUpdateEvent, HostView } from "../src/shared/ipc-contract";
import type { SidebarRow } from "../src/shared/sidebar-model";
import { speedLine, type SpeedRecord } from "../src/shared/speed-record";
import { HookHost } from "./support/fake-hooks";

vi.mock("react", async (importOriginal) => {
  const actual = await importOriginal<typeof import("react")>();
  const { fakeReact } = await import("./support/fake-hooks");
  const hooks = { ...fakeReact, useLayoutEffect: fakeReact.useEffect };
  return { ...actual, ...hooks, default: { ...actual, ...hooks } };
});

const { ChatView } = await import("../src/renderer/chat/ChatView");
const { pendingMessages } = await import("../src/renderer/chat/chat-state");
const { foldMeasure } = await import("../src/renderer/chat/bubble-fold");
const { OpenTimes, openCounts, openTimes, speedTiming } = await import("../src/renderer/speed-watches");

/** A clock a test moves. */
let now = 0;
let kept: SpeedRecord[] = [];
const place = { now: () => now, keep: (record: SpeedRecord) => kept.push(record) };

/** A message of yours whose rows the fold has to measure (a few long lines), and one it never does. */
const wrapped = Array.from({ length: 3 }, (_, n) => `Paragraph ${n + 1}: ` + "an invented sentence about the widget's settings, ".repeat(8)).join("\n");

/**
 * A timeline of `rows` rows: `messages` turns, each a message of yours and replies, `long` of the messages
 * soft-wrapped past 8 rows (the fold measures them), the rest short enough that their text decides (never measured).
 */
function timeline(messages: number, long: number, rows = messages * 2): ChatTimeline {
  const turns = Array.from({ length: messages }, (_, n) => {
    const replies = Math.floor(rows / messages) - 1 + (n < rows % messages ? 1 : 0);
    const items: ChatItem[] = [{ type: "user", value: userMessage(`u-${n}`, n < long ? wrapped : `q ${n}`, n) }];
    for (let r = 0; r < replies; r += 1) items.push({ type: "agentText", value: { id: `a-${n}-${r}`, markdown: `An invented answer ${n}.`, time: n } });
    return makeTurn(`t-${n}`, { items, startedAt: n, isFinished: true });
  });
  return { ...emptyTimeline, turns };
}

function event(timelineNow: ChatTimeline, more: Partial<ChatUpdateEvent> = {}): ChatUpdateEvent {
  return { hostId: "mac", paneId: "w1:p1", state: { status: "live" }, timeline: timelineNow, ...more } as ChatUpdateEvent;
}

beforeEach(() => {
  vi.useFakeTimers();
  now = 5_000;
  kept = [];
  speedTiming.on = true;
});

afterEach(() => {
  speedTiming.on = true;
  vi.useRealTimers();
  vi.unstubAllGlobals();
});

describe("a Chat's open on the Mac", () => {
  it("takes the kept rows, the live rows, the timeline complete as drawn and the fold batches' time; live, with its counts", () => {
    const times = new OpenTimes(place);
    const small = timeline(4, 1);
    times.begin("mac/w1:p1", 1, "claude");
    now += 15;
    times.drawn("mac/w1:p1", event(small, { catchingUp: true }), 0, 0);
    now += 300;
    times.drawn("mac/w1:p1", event(small), 1, 4.2);
    now += 40;
    times.drawn("mac/w1:p1", event(small, { caughtUp: true }), 0, 0);
    expect(times.waiting("mac/w1:p1")).toBe(false);
    vi.runAllTimers();
    expect(kept).toHaveLength(1);
    expect(speedLine(kept[0]!)).toMatch(/ open claude: kept 15, live 315, timeline 355, fold 4, total 355; live; items 8, foldable 1$/);
  });

  it("says no transcript when the drawn update has none, and keeps no live step", () => {
    const times = new OpenTimes(place);
    times.begin("mac/w1:p1", 1, "codex");
    now += 20;
    times.drawn("mac/w1:p1", event(timeline(0, 0), { state: { status: "unavailable", reason: "notFound" } } as never), 0, 0);
    vi.runAllTimers();
    expect(kept.map((record) => [record.outcome, record.steps.length, record.totalMs])).toEqual([["noTranscript", 0, 20]]);
  });

  it("says kept only when the Chat leaves with only its kept rows drawn, and left with nothing drawn", () => {
    const times = new OpenTimes(place);
    times.begin("mac/w1:p1", 1, "claude");
    times.drawn("mac/w1:p1", event(timeline(2, 0), { catchingUp: true }), 0, 0);
    times.left("mac/w1:p1", 1);
    times.begin("mac/w1:p2", 2, "claude");
    // A loading update draws nothing of the transcript.
    times.drawn("mac/w1:p2", event(timeline(0, 0), { state: { status: "loading" } } as never), 0, 0);
    times.left("mac/w1:p2", 2);
    vi.runAllTimers();
    // The kept-only record waits one turn for its counts, so it reaches this plain list after the left one.
    expect(kept.map((record) => record.outcome)).toEqual(["left", "keptOnly"]);
    expect(kept[1]!.counts).toEqual([
      { name: "items", n: 4 },
      { name: "foldable", n: 0 },
    ]);
  });

  it("says left, not kept only, when one live update came after the kept rows and the Chat left before it completed", () => {
    const times = new OpenTimes(place);
    times.begin("mac/w1:p1", 1, "claude");
    now += 10;
    times.drawn("mac/w1:p1", event(timeline(2, 0), { catchingUp: true }), 0, 0);
    now += 100;
    times.drawn("mac/w1:p1", event(timeline(3, 0)), 0, 0);
    times.left("mac/w1:p1", 1);
    vi.runAllTimers();
    expect(kept.map((record) => [record.outcome, record.steps.map((step) => step.name).join(",")])).toEqual([["left", "kept,live"]]);
    expect(kept[0]!.counts).toBeUndefined();
  });

  it("takes the kept commit's fold batch into its fold step, and writes no fold step when nothing was measured", () => {
    const times = new OpenTimes(place);
    times.begin("mac/w1:p1", 1, "claude");
    times.drawn("mac/w1:p1", event(timeline(4, 2), { catchingUp: true }), 2, 6.2);
    times.drawn("mac/w1:p1", event(timeline(4, 2)), 0, 0);
    times.drawn("mac/w1:p1", event(timeline(4, 2), { caughtUp: true }), 1, 1.4);
    times.begin("mac/w1:p2", 2, "claude");
    times.drawn("mac/w1:p2", event(timeline(4, 0), { catchingUp: true }), 0, 0);
    times.drawn("mac/w1:p2", event(timeline(4, 0), { caughtUp: true }), 0, 0);
    vi.runAllTimers();
    expect(kept.map((record) => record.steps.find((step) => step.name === "fold")?.ms ?? null)).toEqual([8, null]);
    expect(speedLine(kept[0]!)).toMatch(/: kept 0, live 0, timeline 0, fold 8, total 0; live; items 8, foldable 2$/);
  });

  it("ends an earlier open of the same pane as left when it opens again, and ignores the earlier follow's leaving", () => {
    const times = new OpenTimes(place);
    times.begin("mac/w1:p1", 1, "claude");
    times.begin("mac/w1:p1", 2, "claude");
    times.left("mac/w1:p1", 1);
    expect(times.waiting("mac/w1:p1")).toBe(true);
    vi.runAllTimers();
    expect(kept.map((record) => record.outcome)).toEqual(["left"]);
  });

  it("looks at each update once, and takes every commit's fold batch while the open is timed", () => {
    const times = new OpenTimes(place);
    const shown = event(timeline(2, 0));
    times.begin("mac/w1:p1", 1, "claude");
    now += 10;
    times.drawn("mac/w1:p1", shown, 2, 3);
    now += 10;
    times.drawn("mac/w1:p1", shown, 2, 9);
    now += 10;
    times.drawn("mac/w1:p1", event(shown.timeline, { caughtUp: true }), 0, 0);
    vi.runAllTimers();
    expect(kept[0]!.steps).toEqual([
      { name: "live", ms: 10 },
      { name: "timeline", ms: 30 },
      { name: "fold", ms: 12 },
    ]);
  });

  it("counts every row, and only your messages the fold looks at", () => {
    expect(openCounts(timeline(300, 150, 2000))).toEqual({ items: 2000, foldable: 150 });
  });

  it("makes nothing with timing off", () => {
    speedTiming.on = false;
    const times = new OpenTimes(place);
    times.begin("mac/w1:p1", 1, "claude");
    expect(times.waiting("mac/w1:p1")).toBe(false);
    times.left("mac/w1:p1", 1);
    vi.runAllTimers();
    expect(kept).toEqual([]);
  });
});

describe("what timing an open costs ChatView", () => {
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

  /** The page's one listener for main's updates (chat-state attaches once for the page's life). */
  let deliver: ((update: ChatUpdateEvent) => void) | null = null;

  /** One open of a Chat of 2,000 rows (300 of your messages, 150 soft-wrapped): its renders, its reads, the bridge's calls. */
  function open(): { renders: number; reads: number; calls: string[]; records: number } {
    const calls: string[] = [];
    let reads = 0;
    vi.stubGlobal("window", {
      herdrDesktop: {
        openChat: () => void calls.push("openChat"),
        closeChat: () => void calls.push("closeChat"),
        loadEarlierChat: () => Promise.resolve(),
        setChatFollowing: () => void calls.push("following"),
        copyText: () => undefined,
        speedRecord: () => void calls.push("speedRecord"),
        onChatUpdate: (listener: (update: ChatUpdateEvent) => void) => {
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
    vi.stubGlobal("getComputedStyle", () => {
      reads += 1;
      return { lineHeight: "22px" };
    });
    pendingMessages.clear();
    foldMeasure.reset();
    let renders = 0;
    const counted = (props: object): unknown => {
      renders += 1;
      return (ChatView as (p: object) => unknown)(props);
    };
    const view = new HookHost<Record<string, unknown>>(counted, { host, row: pane, onShowTerminal: () => undefined, bottomInset: 0 });
    view.render();
    const big = timeline(300, 150, 2000);
    // The bubbles' own batch as the Chat's first commit measures it: 150 text elements its text cannot decide.
    const box = (rows: number) => ({
      get scrollHeight() {
        reads += 1;
        return rows * 22;
      },
    });
    deliver!(event(big, { catchingUp: true }));
    for (let n = 0; n < 150; n += 1) {
      const element = box(20);
      foldMeasure.watch(element, "mac/w1:p1", () => undefined);
      foldMeasure.request(element, "measure");
    }
    deliver!(event(big));
    deliver!(event(big, { caughtUp: true }));
    vi.runAllTimers();
    view.unmount?.();
    return { renders, reads, calls: calls.filter((call) => call !== "speedRecord"), records: calls.filter((call) => call === "speedRecord").length };
  }

  it("renders and reads the same with timing on and off, and only on keeps a record", () => {
    speedTiming.on = false;
    const off = open();
    speedTiming.on = true;
    const on = open();
    expect({ ...on, records: 0 }).toEqual({ ...off, records: 0 });
    expect([off.records, on.records]).toEqual([0, 1]);
    // The fold's batch read each of the 150 once and the line height once, as on main.
    expect(on.reads).toBe(151);
  });

  it("times the open the page sends to main, with the fold batch's own time and its counts", () => {
    const records: SpeedRecord[] = [];
    vi.stubGlobal("window", { herdrDesktop: { speedRecord: (record: SpeedRecord) => records.push(record) } });
    openTimes.begin("mac/w1:p9", 1, "claude");
    openTimes.drawn("mac/w1:p9", event(timeline(300, 150, 2000)), 150, 7.6);
    openTimes.drawn("mac/w1:p9", event(timeline(300, 150, 2000), { caughtUp: true }), 0, 0);
    vi.runAllTimers();
    expect(records).toHaveLength(1);
    expect(records[0]!.steps.map((step) => step.name)).toEqual(["live", "timeline", "fold"]);
    expect(records[0]!.steps[2]!.ms).toBe(8);
    expect(records[0]!.counts).toEqual([
      { name: "items", n: 2000 },
      { name: "foldable", n: 150 },
    ]);
  });
});
