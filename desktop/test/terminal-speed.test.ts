// A Terminal shown, timed on the Mac (speed-watches.ts TerminalTimes, told by
// remote-port.ts what the port does anyway): from the port's making (the view
// on screen) to its first bytes taken by the engine. Its steps: until the
// attach was asked (the engine and the first layout up), the attach's own
// time, the first frame; its outcomes drawn, failed, left. And what it costs:
// the same bridge calls with timing on and off.

import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

import type { SpeedRecord } from "../src/shared/speed-record";
import { RemoteTerminalPort } from "../src/renderer/terminal/remote-port";
import { speedTiming, TerminalTimes } from "../src/renderer/speed-watches";

let now = 0;
let kept: SpeedRecord[] = [];
const place = { now: () => now, keep: (record: SpeedRecord) => kept.push(record) };

/** A bridge whose attach the test answers; every call it gets, in order. */
function bridge() {
  const calls: string[] = [];
  let data: ((event: { sessionId: string; data: Uint8Array }) => void) | null = null;
  let exit: ((event: { sessionId: string; reason: string | null }) => void) | null = null;
  let answer: { resolve: (value: { sessionId: string }) => void; reject: (error: unknown) => void } | null = null;
  return {
    calls,
    data: (bytes: number) => data?.({ sessionId: "s-1", data: new Uint8Array(bytes) }),
    exit: () => exit?.({ sessionId: "s-1", reason: null }),
    open: () => answer!.resolve({ sessionId: "s-1" }),
    refuse: () => answer!.reject(new Error("pane w9:p42 is gone on studio.example.lan")),
    bridge: {
      onTerminalData: (listener: typeof data) => {
        data = listener;
        return () => undefined;
      },
      onTerminalExit: (listener: typeof exit) => {
        exit = listener;
        return () => undefined;
      },
      openTerminal: (request: { cols: number; rows: number }) => {
        calls.push(`open ${request.cols}x${request.rows}`);
        return new Promise<{ sessionId: string }>((resolve, reject) => (answer = { resolve, reject }));
      },
      terminalInput: () => void calls.push("input"),
      terminalResize: (_id: string, cols: number, rows: number) => void calls.push(`resize ${cols}x${rows}`),
      terminalParsed: (_id: string, bytes: number) => void calls.push(`parsed ${bytes}`),
      closeTerminal: (id: string) => void calls.push(`close ${id}`),
      uploadAttachment: () => Promise.reject(new Error("no")),
    },
  };
}

async function settle(): Promise<void> {
  for (let n = 0; n < 5; n += 1) await Promise.resolve();
  vi.runAllTimers();
}

/** A view on the port: it writes the bytes it gets into its engine, then tells the port they were parsed. */
function view(port: RemoteTerminalPort): void {
  port.subscribe((bytes) => port.parsed(bytes.length));
}

beforeEach(() => {
  vi.useFakeTimers();
  now = 0;
  kept = [];
  speedTiming.on = true;
});

afterEach(() => {
  speedTiming.on = true;
  vi.useRealTimers();
});

describe("a Terminal's timing on the Mac", () => {
  it("takes the engine up, the attach's own time and the first frame; drawn", async () => {
    const fake = bridge();
    const port = new RemoteTerminalPort(fake.bridge as never, "mac", "w1:p1", () => undefined, () => undefined, new TerminalTimes("claude", place));
    view(port);
    now = 30;
    port.resize(120, 40);
    now = 240;
    fake.open();
    await settle();
    now = 260;
    fake.data(512);
    now = 300;
    fake.data(64);
    await settle();
    expect(kept).toHaveLength(1);
    expect(kept[0]!.steps).toEqual([
      { name: "engine", ms: 30 },
      { name: "attach", ms: 210 },
      { name: "frame", ms: 260 },
    ]);
    expect([kept[0]!.kind, kept[0]!.outcome, kept[0]!.totalMs]).toEqual(["claude", "drawn", 260]);
  });

  it("says failed when the attach is refused, and when the pane ends before its first frame", async () => {
    const refused = bridge();
    const one = new RemoteTerminalPort(refused.bridge as never, "mac", "w1:p1", () => undefined, () => undefined, new TerminalTimes("codex", place));
    one.resize(80, 24);
    refused.refuse();
    await settle();
    const ended = bridge();
    const two = new RemoteTerminalPort(ended.bridge as never, "mac", "w1:p1", () => undefined, () => undefined, new TerminalTimes("codex", place));
    two.resize(80, 24);
    ended.open();
    await settle();
    ended.exit();
    await settle();
    expect(kept.map((record) => record.outcome)).toEqual(["failed", "failed"]);
    expect(JSON.stringify(kept)).not.toContain("studio.example.lan");
  });

  it("says left when the view goes before its first frame, and nothing more after it was drawn", async () => {
    const fake = bridge();
    const port = new RemoteTerminalPort(fake.bridge as never, "mac", "w1:p1", () => undefined, () => undefined, new TerminalTimes("claude", place));
    port.resize(80, 24);
    port.dispose();
    await settle();
    const drawn = bridge();
    const shown = new RemoteTerminalPort(drawn.bridge as never, "mac", "w1:p1", () => undefined, () => undefined, new TerminalTimes("claude", place));
    view(shown);
    shown.resize(80, 24);
    drawn.open();
    await settle();
    drawn.data(10);
    shown.dispose();
    await settle();
    expect(kept.map((record) => record.outcome)).toEqual(["left", "drawn"]);
  });

  it("never takes bytes dropped with no view for a frame drawn", async () => {
    const fake = bridge();
    const port = new RemoteTerminalPort(fake.bridge as never, "mac", "w1:p1", () => undefined, () => undefined, new TerminalTimes("claude", place));
    port.resize(80, 24);
    fake.open();
    await settle();
    fake.data(10);
    await settle();
    expect(kept).toEqual([]);
    port.dispose();
    await settle();
    expect(kept.map((record) => record.outcome)).toEqual(["left"]);
  });
});

describe("what timing a Terminal costs", () => {
  async function run(timed: boolean): Promise<string[]> {
    speedTiming.on = timed;
    const fake = bridge();
    const port = new RemoteTerminalPort(fake.bridge as never, "mac", "w1:p1", () => undefined, () => undefined, new TerminalTimes("claude", place));
    view(port);
    port.input("early keys");
    port.resize(100, 30);
    port.resize(110, 30);
    fake.open();
    await settle();
    fake.data(200);
    await settle();
    port.input("more keys");
    port.dispose();
    await settle();
    return fake.calls;
  }

  it("makes the same bridge calls with timing on and off", async () => {
    const off = await run(false);
    expect(kept).toEqual([]);
    const on = await run(true);
    expect(on).toEqual(off);
    expect(kept.map((record) => record.outcome)).toEqual(["drawn"]);
  });
});
