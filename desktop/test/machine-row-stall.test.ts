// The machine's row on a link that stalls: a connected machine whose sidebar events are live (an idle machine:
// no event comes) asked for snapshots that come late or not at all, on the app's own timer (every 5 s; a connected
// machine with live events only once its last good snapshot is 30 s old, an Offline one on every tick). A
// snapshot's deadline is the command connection's 10 s (a relay request's: it fails that request alone). One late
// answer is asked again at once and says nothing; two in a row, or a closed session, say Offline.

import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

import { AuthenticationFailedError, ClosedBeforeResponseError, ConnectTimedOutError, HerdrNotRunningHereError, RequestTimedOutError } from "../src/main/herdr/errors";
import { HostRegistry } from "../src/main/hosts";
import type { SessionTopology } from "../src/main/herdr/wire";
import type { HostView } from "../src/shared/ipc-contract";

beforeEach(() => {
  vi.useFakeTimers({ toFake: ["setTimeout", "clearTimeout", "setInterval", "clearInterval", "Date"] });
});

afterEach(() => {
  vi.useRealTimers();
});

/**
 * What one snapshot does: answers after `ms` (10 s or more misses the deadline), never answers, fails as the
 * connection closes, cannot connect (15 s), or is refused (the sign-in, or no Herdr running there).
 */
type Fate = { readonly ms: number } | "lost" | "closed" | "unreachable" | "refused" | "notRunning";

const topology: SessionTopology = { version: "fake", protocolVersion: 22, workspaces: [], tabs: [], panes: [], agents: [] };
/** The command connection's deadline for one request (commands.ts defaultRoundTripTimeoutMs). */
const deadlineMs = 10_000;

interface Sink {
  started(): void;
  event(kind: string, pane?: string): void;
  ended(reason: string): void;
}

/** A machine on the relay: its snapshots as `plan` says (by ask, from 1), its sidebar events started at once. */
function machine(plan: (ask: number) => Fate) {
  const asks: number[] = [];
  const rows: { at: number; state: HostView["state"]; error: string | null }[] = [];
  let sink: Sink | null = null;
  const start = Date.now();
  // The command connection: its epoch while one is held (null after it closed; the next snapshot opens another).
  let epoch: number | null = 1;
  let opened = 1;
  const backend = {
    kind: "herdr-tui",
    snapshot: (): Promise<SessionTopology> => {
      asks.push(Date.now() - start);
      if (epoch === null) epoch = opened += 1;
      const fate = plan(asks.length);
      return new Promise((resolve, reject) => {
        if (fate === "closed" || fate === "refused" || fate === "notRunning") {
          const error =
            fate === "closed"
              ? new ClosedBeforeResponseError()
              : fate === "refused"
                ? new AuthenticationFailedError("far.invalid", "password")
                : new HerdrNotRunningHereError("Herdr is not running on this Mac.", "Start it, then try again.");
          setTimeout(() => reject(error), 0);
          return;
        }
        if (fate === "unreachable") {
          setTimeout(() => reject(new ConnectTimedOutError("far.invalid")), 15_000);
          return;
        }
        // The request's deadline fails it alone (the relay's contract rule 2); a late answer is dropped.
        const timer = setTimeout(() => reject(new RequestTimedOutError(deadlineMs / 1_000, true)), deadlineMs);
        if (fate !== "lost" && fate.ms < deadlineMs) {
          setTimeout(() => {
            clearTimeout(timer);
            resolve(topology);
          }, fate.ms);
        }
      });
    },
    connectionEpoch: () => epoch,
    subscribeSidebar: (_kinds: unknown, _panes: unknown, given: Sink) => {
      sink = given;
      setTimeout(() => given.started(), 0);
      return { close: () => undefined };
    },
    transcripts: () => null,
    close: () => undefined,
  };
  const registry = new HostRegistry((hosts) => {
    const host = hosts[0];
    if (host !== undefined && rows.at(-1)?.state !== host.state) rows.push({ at: Date.now() - start, state: host.state, error: host.error });
  });
  registry.add({ id: "h", name: "far", kind: "ssh", address: "far.invalid", platform: null }, backend as never);
  registry.start(5_000);
  return {
    registry,
    asks,
    rows,
    now: () => Date.now() - start,
    /** A sidebar event (a pane's status changed): one snapshot 50 ms later. */
    event: () => sink?.event("pane.agent_status_changed", "p"),
    /** The session closes under the events (the relay went silent for 15 s, or a wake ping had no answer). */
    sessionCloses: () => {
      epoch = null;
      sink?.ended("the connection closed");
    },
    /** Herdr ends the stream while the session holds. */
    streamEnds: () => sink?.ended("Herdr ended the stream"),
    /** How long the row said Offline, start to end (the end null while it still does). */
    offline: (): { from: number; to: number | null }[] => {
      const spans: { from: number; to: number | null }[] = [];
      for (const [index, row] of rows.entries()) if (row.state === "offline") spans.push({ from: row.at, to: rows[index + 1]?.at ?? null });
      return spans;
    },
  };
}

const fast: Fate = { ms: 100 };

describe("one snapshot of a connected machine times out, then it answers normally", () => {
  it("asked on an event right after a good snapshot: asked once more at once, never Offline", async () => {
    const m = machine((ask) => (ask === 2 ? "lost" : fast));
    await vi.advanceTimersByTimeAsync(1_000);
    expect(m.registry.eventsLive("h")).toBe(true);
    m.event();
    await vi.advanceTimersByTimeAsync(60_000);
    // Ask 2 on the event at 1.05 s misses at 11.05 s; ask 3 goes at once and answers.
    expect(m.asks.slice(0, 3)).toEqual([0, 1_050, 11_050]);
    expect(m.offline()).toEqual([]);
    m.registry.close();
  });

  it("asked by the timer's 30 s backstop: asked once more at once, never Offline", async () => {
    const m = machine((ask) => (ask === 2 ? "lost" : fast));
    await vi.advanceTimersByTimeAsync(80_000);
    expect(m.asks.slice(0, 3)).toEqual([0, 35_000, 45_000]);
    expect(m.offline()).toEqual([]);
    m.registry.close();
  });
});

describe("answers late by 1 s, 5 s and 11 s (each ask on an event right after a good snapshot)", () => {
  for (const ms of [1_000, 5_000, 11_000]) {
    it(`${ms / 1_000} s: never Offline`, async () => {
      const m = machine((ask) => (ask === 2 ? { ms } : fast));
      await vi.advanceTimersByTimeAsync(1_000);
      m.event();
      await vi.advanceTimersByTimeAsync(60_000);
      expect(m.offline()).toEqual([]);
      m.registry.close();
    });
  }
});

describe("two timed-out snapshots in a row", () => {
  it("Offline at the second miss, asked again on the next 5 s tick", async () => {
    const m = machine((ask) => (ask === 2 || ask === 3 ? "lost" : fast));
    await vi.advanceTimersByTimeAsync(1_000);
    m.event();
    await vi.advanceTimersByTimeAsync(80_000);
    // Misses at 11.05 s and 21.05 s; Offline, the 25 s tick asks whatever the last good snapshot's age.
    expect(m.asks.slice(0, 4)).toEqual([0, 1_050, 11_050, 25_000]);
    expect(m.offline()).toEqual([{ from: 21_050, to: 25_100 }]);
    expect(m.rows.find((row) => row.state === "offline")!.error).toBe("the host did not answer within 10 seconds");
    m.registry.close();
  });
});

describe("a closed session", () => {
  it("a snapshot failing as its connection closes: Offline at once, asked again on the next tick", async () => {
    const m = machine((ask) => (ask === 2 ? "closed" : fast));
    await vi.advanceTimersByTimeAsync(1_000);
    m.event();
    await vi.advanceTimersByTimeAsync(60_000);
    expect(m.offline()).toEqual([{ from: 1_051, to: 5_100 }]);
    m.registry.close();
  });

  it("the session closing under the events: Offline at once while the snapshot reconnects", async () => {
    const m = machine((ask) => (ask === 1 ? fast : "unreachable"));
    await vi.advanceTimersByTimeAsync(1_000);
    m.sessionCloses();
    await vi.advanceTimersByTimeAsync(0);
    // Before the reconnect's 15 s connect deadline.
    expect(m.offline()).toEqual([{ from: 1_000, to: null }]);
    m.registry.close();
  });

  it("Herdr ending the stream on a session that holds: nothing said, a snapshot asked", async () => {
    const m = machine(() => fast);
    await vi.advanceTimersByTimeAsync(1_000);
    m.streamEnds();
    await vi.advanceTimersByTimeAsync(200);
    expect(m.asks).toEqual([0, 1_000]);
    expect(m.offline()).toEqual([]);
    m.registry.close();
  });
});

describe("a machine really gone", () => {
  it("its session closed by the relay's 15 s of silence (a window on screen): Offline 15 s after the last frame", async () => {
    const m = machine((ask) => (ask === 1 ? fast : "unreachable"));
    // The last frame at 0.1 s; the relay's silence check ends the session at 15.1 s.
    await vi.advanceTimersByTimeAsync(15_100);
    m.sessionCloses();
    await vi.advanceTimersByTimeAsync(0);
    expect(m.offline()[0]!.from).toBe(15_100);
    m.registry.close();
  });

  it("no relay to end it (no window on screen): the timer's ask misses, the one asked at once misses, Offline", async () => {
    const m = machine((ask) => (ask === 1 ? fast : "lost"));
    await vi.advanceTimersByTimeAsync(120_000);
    // The backstop's ask at 35 s misses at 45 s, the next at 55 s; Offline, then asked as each ask ends.
    expect(m.asks.slice(1, 4)).toEqual([35_000, 45_000, 55_000]);
    expect(m.offline()[0]!.from).toBe(55_000);
    m.registry.close();
  });

  it("back while Offline: asked on the next tick and connected", async () => {
    let back = false;
    const m = machine((ask) => (ask === 1 || back ? fast : "lost"));
    await vi.advanceTimersByTimeAsync(56_000);
    expect(m.registry.list()[0]!.state).toBe("offline");
    // Each ask while gone takes its 10 s deadline (55 s to 65 s); the machine is back at 56 s.
    back = true;
    await vi.advanceTimersByTimeAsync(20_000);
    expect(m.offline()).toEqual([{ from: 55_000, to: 65_100 }]);
    m.registry.close();
  });
});

describe("what is said at once, as before (never asked into again)", () => {
  it("a refused sign-in: Offline at once, not asked again by the timer", async () => {
    const m = machine((ask) => (ask === 1 ? fast : "refused"));
    await vi.advanceTimersByTimeAsync(1_000);
    m.event();
    await vi.advanceTimersByTimeAsync(60_000);
    expect(m.offline()).toEqual([{ from: 1_051, to: null }]);
    expect(m.registry.list()[0]!.authRefused).toBe(true);
    expect(m.asks).toEqual([0, 1_050]);
    m.registry.close();
  });

  it("no Herdr running there: said at once, not asked once more", async () => {
    const m = machine((ask) => (ask === 1 ? fast : "notRunning"));
    await vi.advanceTimersByTimeAsync(1_000);
    m.event();
    await vi.advanceTimersByTimeAsync(1_000);
    expect(m.registry.list()[0]!.notRunning).toBeDefined();
    expect(m.asks).toEqual([0, 1_050]);
    m.registry.close();
  });
});

describe("a send's check retries once on a live session", () => {
  it("a send's fresh snapshot that times out twice fails after the retry deadline", async () => {
    const m = machine((ask) => (ask === 1 ? fast : "lost"));
    await vi.advanceTimersByTimeAsync(1_000);
    const check = m.registry.fresh("h");
    await vi.advanceTimersByTimeAsync(10_000);
    expect(m.asks).toEqual([0, 1_000, 11_000]);
    expect(m.registry.list()[0]!.state).toBe("connected");
    await vi.advanceTimersByTimeAsync(10_000);
    expect(await check).toBe(false);
    expect(m.registry.list()[0]!.state).toBe("offline");
    m.registry.close();
  });
});
