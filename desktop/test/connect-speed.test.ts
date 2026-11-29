// A machine's connection timed on the Mac (hosts.ts, speed-record.ts): from
// the snapshot that opens its command connection (the app's start, a
// reconnect after sleep, Try again) to its panes handed to the sidebar. Its
// steps: the SSH session (when the transport says when it came up), the first
// list, the sidebar; its outcome connected, refused, timed out or cancelled.
// A machine already connected on a held connection makes none; a failure
// right after a failure makes none either.

import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

import { HostRegistry } from "../src/main/hosts";
import { AuthenticationFailedError, ConnectTimedOutError, RequestTimedOutError } from "../src/main/herdr/errors";
import { decodeSessionTopology, type SessionTopology } from "../src/main/herdr/wire";
import { speedLine, type SpeedRecord } from "../src/shared/speed-record";

const topology: SessionTopology = decodeSessionTopology({
  version: "0.9.5",
  protocol: 22,
  workspaces: [],
  tabs: [],
  panes: [{ pane_id: "w1:p1", terminal_id: "t-0", workspace_id: "w1", tab_id: "w1:t1", focused: false, agent: "claude", agent_status: "idle", revision: 1 }],
  layouts: [],
  agents: [],
});

/** A clock a test moves (the connect timing's). */
let now = 0;
/** A backend whose snapshot the test answers; its SSH session comes up when the test says. */
function backend() {
  const asks: { resolve: (value: SessionTopology) => void; reject: (error: unknown) => void }[] = [];
  const state = { epoch: null as number | null, upAt: null as number | null, closed: 0 };
  return {
    asks,
    state,
    /** The SSH session comes up `ms` from now (the epoch held from then). */
    up(ms: number): void {
      now += ms;
      state.upAt = now;
      state.epoch = 1;
    },
    backend: {
      kind: "herdr-tui",
      snapshot: () => new Promise<SessionTopology>((resolve, reject) => asks.push({ resolve, reject })),
      connectionEpoch: () => state.epoch,
      connectedAt: () => state.upAt,
      close: () => void (state.closed += 1),
    },
  };
}

const descriptor = { id: "mac-mini", name: "Studio", kind: "ssh" as const, address: "studio.example.lan", platform: null };

let kept: SpeedRecord[] = [];
let lines: string[] = [];
let sent: number[] = [];

/** The registry with its timings kept here; the window told of each change (`sent`, the clock then). */
function registry(): HostRegistry {
  return new HostRegistry(() => sent.push(now), Date.now, (text) => text, { speed: { record: (record) => kept.push(record) }, speedNow: () => now });
}

/** Every pending turn and timer: the records are kept on a later turn. */
async function settle(): Promise<void> {
  for (let n = 0; n < 5; n += 1) await Promise.resolve();
  vi.runAllTimers();
}

beforeEach(() => {
  vi.useFakeTimers();
  now = 1_000;
  kept = [];
  lines = [];
  sent = [];
});

afterEach(() => {
  vi.useRealTimers();
});

describe("a connection's timing on the Mac", () => {
  it("times the first snapshot: the SSH session, the list, the sidebar handed it; connected", async () => {
    const fake = backend();
    const hosts = registry();
    hosts.add(descriptor, fake.backend as never);
    fake.up(420);
    now += 190;
    fake.asks[0]!.resolve(topology);
    await settle();
    expect(kept).toHaveLength(1);
    const record = kept[0]!;
    expect(record.what).toBe("connect");
    expect(record.kind).toBe("ssh");
    expect(record.steps).toEqual([
      { name: "ssh", ms: 420 },
      { name: "list", ms: 610 },
      { name: "sidebar", ms: 610 },
    ]);
    expect(record.outcome).toBe("connected");
    // The sidebar step is the window told: after the list, never before it.
    expect(sent.at(-1)).toBe(1_610);
    lines = kept.map(speedLine);
    expect(lines[0]).toMatch(/ connect ssh: ssh 420, list 610, sidebar 610, total 610; connected$/);
    // Nothing of the machine is in it.
    expect(lines[0]).not.toContain("Studio");
    expect(lines[0]).not.toContain("studio.example.lan");
    expect(lines[0]).not.toContain("mac-mini");
  });

  it("makes none for a snapshot on the connection already held, and one for a reconnect that opens it again", async () => {
    const fake = backend();
    const hosts = registry();
    hosts.add(descriptor, fake.backend as never);
    fake.up(10);
    fake.asks[0]!.resolve(topology);
    await settle();
    expect(kept).toHaveLength(1);
    // The timer's snapshot on the held connection: no record.
    void hosts.refresh("mac-mini");
    fake.asks[1]!.resolve(topology);
    await settle();
    expect(kept).toHaveLength(1);
    // After sleep the connection was dropped (no epoch held): the next snapshot opens it again, timed.
    fake.state.epoch = null;
    fake.state.upAt = null;
    void hosts.refresh("mac-mini");
    fake.up(80);
    now += 20;
    fake.asks[2]!.resolve(topology);
    await settle();
    expect(kept).toHaveLength(2);
    expect(kept[1]!.steps.map((step) => [step.name, step.ms])).toEqual([
      ["ssh", 80],
      ["list", 100],
      ["sidebar", 100],
    ]);
  });

  it("leaves the SSH step out when the session came up before this snapshot asked (a list on a connection already open)", async () => {
    const fake = backend();
    fake.state.upAt = 500;
    const hosts = registry();
    hosts.add(descriptor, fake.backend as never);
    now += 30;
    fake.asks[0]!.resolve(topology);
    await settle();
    expect(kept[0]!.steps.map((step) => step.name)).toEqual(["list", "sidebar"]);
  });

  it("says refused for a sign-in refused, timed out for a connect or request past its deadline", async () => {
    for (const [error, outcome] of [
      [new AuthenticationFailedError("studio.example.lan", "password"), "refused"],
      [new ConnectTimedOutError("studio.example.lan"), "timedOut"],
      [new RequestTimedOutError(10), "timedOut"],
      [new Error("connect ECONNREFUSED studio.example.lan:22"), "refused"],
    ] as const) {
      kept = [];
      const fake = backend();
      const hosts = registry();
      hosts.add(descriptor, fake.backend as never);
      now += 50;
      fake.asks[0]!.reject(error);
      await settle();
      expect(kept.map((record) => record.outcome)).toEqual([outcome]);
      expect(kept[0]!.steps).toEqual([]);
      expect(speedLine(kept[0]!)).not.toContain("studio.example.lan");
    }
  });

  it("says nothing new for a failure right after a failure, and times the connect that follows", async () => {
    const fake = backend();
    const hosts = registry();
    hosts.add(descriptor, fake.backend as never);
    fake.asks[0]!.reject(new ConnectTimedOutError("studio.example.lan"));
    await settle();
    void hosts.refresh("mac-mini");
    fake.asks[1]!.reject(new ConnectTimedOutError("studio.example.lan"));
    await settle();
    void hosts.refresh("mac-mini");
    fake.asks[2]!.reject(new Error("unreachable"));
    await settle();
    expect(kept.map((record) => record.outcome)).toEqual(["timedOut"]);
    void hosts.refresh("mac-mini");
    fake.up(5);
    fake.asks[3]!.resolve(topology);
    await settle();
    expect(kept.map((record) => record.outcome)).toEqual(["timedOut", "connected"]);
  });

  it("times your Try again after a failure whatever came before it, while the app's own retries stay quiet", async () => {
    const fake = backend();
    const hosts = registry();
    hosts.add(descriptor, fake.backend as never);
    fake.asks[0]!.reject(new Error("connect ECONNREFUSED studio.example.lan:22"));
    await settle();
    void hosts.retry("mac-mini");
    fake.asks[1]!.reject(new Error("connect ECONNREFUSED studio.example.lan:22"));
    await settle();
    expect(kept.map((record) => record.outcome)).toEqual(["refused", "refused"]);
    // The app's own poll after that: quiet, as before.
    void hosts.refresh("mac-mini");
    fake.asks[2]!.reject(new ConnectTimedOutError("studio.example.lan"));
    await settle();
    expect(kept).toHaveLength(2);
  });

  it("says cancelled when the machine is removed while its connect is out", async () => {
    const fake = backend();
    const hosts = registry();
    hosts.add(descriptor, fake.backend as never);
    hosts.remove("mac-mini");
    fake.asks[0]!.resolve(topology);
    await settle();
    expect(kept.map((record) => record.outcome)).toEqual(["cancelled"]);
  });

  it("makes no record and asks the same with no place to keep one", async () => {
    const fake = backend();
    const hosts = new HostRegistry(() => undefined);
    hosts.add(descriptor, fake.backend as never);
    fake.up(1);
    fake.asks[0]!.resolve(topology);
    await settle();
    expect(kept).toEqual([]);
    expect(fake.asks).toHaveLength(1);
    expect(hosts.list()[0]!.state).toBe("connected");
  });
});
