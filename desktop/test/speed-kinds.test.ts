// The four later kinds of timing record (connect, open, send, terminal), their
// shared rules (speed-record.ts): the line each writes (the phone's
// SpeedRecord.line writes the same: HerdrKit's SpeedKindsTests), the last 20
// of each, the watch that times one at points its code passes, the page's
// records rebuilt from fixed words only, Report a Problem with all six kinds
// full, and Copy speed timings' text.

import { afterEach, describe, expect, it, vi } from "vitest";

import { feedbackBody, feedbackIssueUrl, maxFeedbackUrlLength, type FeedbackDetails, type FeedbackSpeed } from "../src/shared/feedback";
import { copySpeedTimings, speedLogs } from "../src/main/feedback";
import { SpeedLog, SpeedWatch, speedCopyHeaderLine, speedCopyText, speedLimit, speedLine, speedLogLine, speedRecordFrom, speedSections, type SpeedRecord } from "../src/shared/speed-record";

const at = Date.UTC(2026, 10, 25, 9, 30, 15);

/** One record of `what` with its steps and outcome (counts for an open). */
function record(what: SpeedRecord["what"], steps: [string, number][], outcome: string, more: Partial<SpeedRecord> = {}): SpeedRecord {
  return { what, at, kind: "claude", steps: steps.map(([name, ms]) => ({ name, ms })), shownMs: null, totalMs: 900, outcome: outcome as SpeedRecord["outcome"], ...more };
}

/** A clock a test moves. */
function clock(start = 1_000) {
  let now = start;
  return { now: () => now, move: (ms: number) => (now += ms) };
}

afterEach(() => {
  vi.useRealTimers();
});

describe("the four later kinds' lines", () => {
  it("writes each as the phone does: steps, total, the outcome word, an open's counts after it", () => {
    expect(speedLine(record("connect", [["ssh", 420], ["list", 610], ["sidebar", 612]], "connected", { kind: "ssh", totalMs: 612 }))).toBe(
      "2026-11-25T09:30:15Z connect ssh: ssh 420, list 610, sidebar 612, total 612; connected",
    );
    expect(
      speedLine(record("open", [["kept", 18], ["live", 340], ["timeline", 341], ["fold", 9]], "live", { totalMs: 341, counts: [{ name: "items", n: 2000 }, { name: "foldable", n: 300 }] })),
    ).toBe("2026-11-25T09:30:15Z open claude: kept 18, live 340, timeline 341, fold 9, total 341; live; items 2000, foldable 300");
    expect(speedLine(record("send", [["bubble", 16], ["write", 120], ["settle", 900]], "queuedSettled"))).toBe(
      "2026-11-25T09:30:15Z send claude: bubble 16, write 120, settle 900, total 900; queuedSettled",
    );
    expect(speedLine(record("send", [["bubble", 16]], "queued", { totalMs: 40 }))).toBe("2026-11-25T09:30:15Z send claude: bubble 16, total 40; queued");
    expect(speedLine(record("send", [["bubble", 16], ["write", 120]], "left", { totalMs: 5000 }))).toBe("2026-11-25T09:30:15Z send claude: bubble 16, write 120, total 5000; left");
    expect(speedLine(record("open", [["kept", 18]], "keptOnly", { totalMs: 700, counts: [{ name: "items", n: 40 }, { name: "foldable", n: 2 }] }))).toBe(
      "2026-11-25T09:30:15Z open claude: kept 18, total 700; keptOnly; items 40, foldable 2",
    );
    expect(speedLine(record("terminal", [["engine", 30], ["attach", 210], ["frame", 260]], "drawn", { kind: "codex", totalMs: 260 }))).toBe(
      "2026-11-25T09:30:15Z terminal codex: engine 30, attach 210, frame 260, total 260; drawn",
    );
  });

  it("logs each under its own word, the existing two's unchanged", () => {
    const lines: string[] = [];
    const logs = speedLogs((line) => lines.push(line));
    logs.record(record("start", [["pane", 50]], "started", { shownMs: 50 }));
    logs.record(record("picture", [["write", 50]], "taken", { shownMs: 50 }));
    logs.record(record("connect", [["list", 5]], "connected", { kind: "ssh" }));
    logs.record(record("open", [["live", 5]], "live"));
    logs.record(record("send", [["write", 5]], "settled"));
    logs.record(record("terminal", [["frame", 5]], "drawn"));
    expect(lines.map((line) => line.split(": ")[0])).toEqual(["new-agent", "picture-send", "connect", "chat-open", "chat-send", "terminal-open"]);
    expect(lines[0]).toBe(`new-agent: ${speedLine(record("start", [["pane", 50]], "started", { shownMs: 50 }))}`);
    expect([logs.starts, logs.pictures, logs.connects, logs.opens, logs.sends, logs.terminals].map((log) => log.list().length)).toEqual([1, 1, 1, 1, 1, 1]);
    expect(speedLogLine(record("open", [], "left"))).toMatch(/^chat-open: /);
  });

  it("keeps the last 20 of each kind, the oldest out first, apart from the others", () => {
    const logs = speedLogs(() => undefined);
    for (let n = 0; n < 25; n += 1) logs.record(record("send", [["write", n]], "settled"));
    logs.record(record("open", [["live", 1]], "live"));
    expect(logs.sends.list()).toHaveLength(speedLimit);
    expect(logs.sends.list()[0]!.steps[0]!.ms).toBe(5);
    expect(logs.sends.list().at(-1)!.steps[0]!.ms).toBe(24);
    expect(logs.opens.list()).toHaveLength(1);
    const own = new SpeedLog();
    for (let n = 0; n < 21; n += 1) own.record(record("terminal", [["frame", n]], "drawn"));
    expect(own.list().map((kept) => kept.steps[0]!.ms)).toEqual(Array.from({ length: 20 }, (_, n) => n + 1));
  });
});

describe("each ring's order (the time each record began, not the order they were handed over)", () => {
  it("places a record handed over late by its start, drops the oldest by start when full, and keeps equal times as handed over", () => {
    const log = new SpeedLog(3);
    log.record(record("open", [["live", 1]], "live", { at: at + 2000 }));
    log.record(record("open", [["live", 2]], "noTranscript", { at: at + 1000 }));
    expect(log.list().map((kept) => kept.outcome)).toEqual(["noTranscript", "live"]);
    log.record(record("open", [["live", 3]], "left", { at: at + 1000 }));
    expect(log.list().map((kept) => kept.steps[0]!.ms)).toEqual([2, 3, 1]);
    // Full: the newest by start stays, the oldest by start goes, whatever came last.
    log.record(record("open", [["live", 4]], "keptOnly", { at: at + 500 }));
    expect(log.list().map((kept) => kept.steps[0]!.ms)).toEqual([2, 3, 1]);
    log.record(record("open", [["live", 5]], "live", { at: at + 3000 }));
    expect(log.list().map((kept) => kept.steps[0]!.ms)).toEqual([3, 1, 5]);
  });

  it("gives Report a Problem the newest by start, though it was handed over first", () => {
    const logs = speedLogs(() => undefined);
    logs.record(record("open", [["live", 9]], "live", { at: at + 5000, totalMs: 99999 }));
    for (let n = 0; n < 4; n += 1) logs.record(record("open", [["live", n]], "noTranscript", { at: at + n * 1000 }));
    const url = feedbackIssueUrl("problem", details, repo, [], logs.feedback());
    const body = decodeURIComponent(url.slice(url.indexOf("body=") + 5));
    const section = body.split(`### ${speedSections.open}\n\n`)[1]!.split("\n### ")[0]!;
    expect(section.trim().split("\n")[1]).toBe(`- ${speedLine(logs.opens.list().at(-1)!)}`);
    expect(logs.opens.list().at(-1)!.totalMs).toBe(99999);
  });
});

describe("a watch (one action timed at the points its code passes)", () => {
  it("notes each step once as the time since its start, one measured on its own as given, and the record once, later", () => {
    vi.useFakeTimers();
    const time = clock();
    const kept: SpeedRecord[] = [];
    const watch = new SpeedWatch("open", "claude", time.now, (made) => kept.push(made), at);
    time.move(18);
    watch.mark("kept");
    time.move(300);
    watch.mark("live");
    watch.mark("kept");
    time.move(2);
    watch.mark("timeline");
    watch.add("fold", 9.4);
    watch.count("items", 2000);
    watch.count("foldable", 300);
    watch.finish("live");
    watch.finish("left");
    watch.mark("live");
    expect(kept).toEqual([]);
    vi.runAllTimers();
    expect(kept).toHaveLength(1);
    expect(speedLine(kept[0]!)).toBe("2026-11-25T09:30:15Z open claude: kept 18, live 318, timeline 320, fold 9, total 320; live; items 2000, foldable 300");
  });

  it("never throws into the path it watches: a clock or a keep that throws is dropped", () => {
    vi.useFakeTimers();
    const watch = new SpeedWatch(
      "send",
      "claude",
      () => {
        throw new Error("clock");
      },
      () => {
        throw new Error("keep");
      },
    );
    expect(() => {
      watch.mark("bubble");
      watch.add("write", 3);
      watch.finish("settled");
      vi.runAllTimers();
    }).not.toThrow();
  });

  it("names a connect by how the machine is reached only, any other by the agent's kind word", () => {
    vi.useFakeTimers();
    const kept: SpeedRecord[] = [];
    new SpeedWatch("connect", "local", () => 0, (made) => kept.push(made)).finish("connected");
    new SpeedWatch("connect", "studio.example.lan", () => 0, (made) => kept.push(made)).finish("refused");
    new SpeedWatch("send", "Claude", () => 0, (made) => kept.push(made)).finish("settled");
    new SpeedWatch("terminal", "/Users/someone/bin/agent", () => 0, (made) => kept.push(made)).finish("drawn");
    new SpeedWatch("open", null, () => 0, (made) => kept.push(made)).finish("left");
    vi.runAllTimers();
    expect(kept.map((made) => made.kind)).toEqual(["local", "other", "claude", "other", "unknown"]);
  });
});

describe("a record the page sends", () => {
  const good = { what: "send", at, kind: "codex", steps: [{ name: "bubble", ms: 16 }, { name: "write", ms: 120.4 }], totalMs: 130, outcome: "settled" };

  it("is rebuilt from its fixed words and numbers", () => {
    expect(speedRecordFrom(good)).toEqual({ what: "send", at, kind: "codex", steps: [{ name: "bubble", ms: 16 }, { name: "write", ms: 120 }], shownMs: null, totalMs: 130, outcome: "settled" });
    const open = speedRecordFrom({ what: "open", at, kind: "pi", steps: [{ name: "live", ms: 3 }], counts: [{ name: "items", n: 12 }], totalMs: 3, outcome: "live" });
    expect(open?.counts).toEqual([{ name: "items", n: 12 }]);
  });

  it("is refused when any word is not its kind's, a number is not one, or it is a kind main measures itself", () => {
    for (const bad of [
      { ...good, what: "connect", steps: [{ name: "list", ms: 1 }], outcome: "connected" },
      { ...good, what: "start" },
      { ...good, outcome: "sent to /Users/someone" },
      { ...good, outcome: "drawn" },
      { ...good, steps: [{ name: "ssh", ms: 1 }] },
      { ...good, steps: [{ name: "write", ms: -1 }] },
      { ...good, steps: [{ name: "write", ms: Number.NaN }] },
      { ...good, steps: [{ name: "write", ms: 1 }, { name: "write", ms: 2 }] },
      { ...good, steps: Array.from({ length: 9 }, () => ({ name: "write", ms: 1 })) },
      { ...good, counts: [{ name: "items", n: 1 }] },
      { ...good, totalMs: "130" },
      null,
      "send claude: write 1",
    ]) {
      expect(speedRecordFrom(bad)).toBeNull();
    }
  });

  it("holds no free text: paths, names, messages and ids fed through every field never reach its line", () => {
    const secret = ["/Users/someone/projects/secret", "studio.example.lan", "fix the invented widget", "w9:p42", "session-abc", "someone"];
    for (const text of secret) {
      const made = speedRecordFrom({ what: "open", at, kind: text, steps: [{ name: "live", ms: 1, label: text }], counts: [{ name: "foldable", n: 1, label: text }], totalMs: 1, outcome: "live", path: text, pane: text });
      expect(made).not.toBeNull();
      const line = speedLine(made!);
      for (const each of secret) expect(line).not.toContain(each);
    }
    const watchKept: SpeedRecord[] = [];
    vi.useFakeTimers();
    for (const text of secret) new SpeedWatch("send", text, () => 0, (made) => watchKept.push(made)).finish("settled");
    vi.runAllTimers();
    for (const made of watchKept) for (const each of secret) expect(speedLine(made)).not.toContain(each);
  });
});

const details: FeedbackDetails = { version: "0.1.3", signedRelease: true, macOS: "26.1", chip: "Apple silicon" };
const repo = { owner: "example", repo: "adari" };

/** 20 records of each kind, each step five digits long (the longest lines), the newest with 99999 as its total. */
function full(): Required<FeedbackSpeed> {
  const many = (what: SpeedRecord["what"], steps: string[], outcome: string, more: Partial<SpeedRecord> = {}): SpeedRecord[] =>
    Array.from({ length: 20 }, (_, n) => record(what, steps.map((name) => [name, 12345]), outcome, { at: at + n * 1000, totalMs: n === 19 ? 99999 : 12345, ...more }));
  return {
    start: many("start", ["flags", "commands", "integration", "list", "pane", "start", "wait", "refresh"], "started", { shownMs: 12345 }),
    picture: many("picture", ["attach", "read", "write", "marker", "return", "proof"], "stillInBox", { shownMs: 12345 }),
    connect: many("connect", ["ssh", "list", "sidebar"], "connected", { kind: "ssh" }),
    open: many("open", ["kept", "live", "timeline", "fold"], "noTranscript", { counts: [{ name: "items", n: 2000 }, { name: "foldable", n: 300 }] }),
    send: many("send", ["bubble", "write", "settle"], "queuedSettled"),
    terminal: many("terminal", ["engine", "attach", "frame"], "drawn"),
  };
}

describe("Report a Problem with all six kinds full", () => {
  it("stays under the address limit, carries the newest of each first, and the first two sections as before", () => {
    const speed = full();
    const url = feedbackIssueUrl("problem", details, repo, [], speed);
    expect(url.length).toBeLessThan(maxFeedbackUrlLength);
    const body = decodeURIComponent(url.slice(url.indexOf("body=") + 5));
    const titles = [...body.matchAll(/^### (.+)$/gm)].map((match) => match[1]);
    expect(titles.slice(-6)).toEqual([speedSections.start, speedSections.picture, speedSections.connect, speedSections.open, speedSections.send, speedSections.terminal]);
    // Each section: its count line, then its newest record (the one whose total is 99999).
    for (const what of ["start", "picture", "connect", "open", "send", "terminal"] as const) {
      const section = body.split(`### ${speedSections[what]}\n\n`)[1]!.split("\n### ")[0]!;
      const lines = section.trim().split("\n");
      expect(lines[0]).toBe("- Kept: 20 (the last 20).");
      expect(lines[1]).toBe(`- ${speedLine(speed[what].at(-1)!)}`);
    }
  });

  it("writes the first two kinds alone exactly as before (no later section when they have none)", () => {
    const speed = full();
    const two = { start: speed.start.slice(-2), picture: speed.picture.slice(-1) };
    expect(feedbackBody("problem", details, 64, [], 0, two)).toBe(feedbackBody("problem", details, 64, [], 0, { ...two, connect: [], open: [], send: [], terminal: [] }));
    expect(feedbackBody("problem", details, 64, [], 0, two)).not.toContain("Connection timings");
    expect(feedbackIssueUrl("problem", details, repo, [], two)).toBe(feedbackIssueUrl("problem", details, repo, [], { ...two, send: [] }));
  });

  it("still opens with the answers not sent beside them, only the count lines left when nothing more fits", () => {
    const refusals = Array.from({ length: 20 }, () => ({ at, agent: "claude", place: "card", part: "options", shown: { lines: 9, options: 4 }, now: { lines: 9, options: 3 } }));
    const url = feedbackIssueUrl("problem", details, repo, refusals as never, full());
    expect(url.length).toBeLessThan(maxFeedbackUrlLength);
    expect(decodeURIComponent(url)).toContain(`### ${speedSections.terminal}\n\n- Kept: 20 (the last 20).`);
  });
});

describe("Copy speed timings", () => {
  const header = { version: "0.1.3", build: "development build", system: "macOS 26.1", device: "Mac (Apple silicon)" };

  it("is the header, then every record's line across the kinds, newest last", () => {
    const older = record("send", [["write", 5]], "settled", { at: at - 5_000 });
    const newer = record("connect", [["list", 7]], "connected", { kind: "ssh", at });
    const middle = record("open", [["live", 6]], "live", { at: at - 1_000 });
    expect(speedCopyText(header, [newer, older, middle])).toBe(
      ["Adari speed timings: version 0.1.3, development build, macOS 26.1, Mac (Apple silicon)", speedLine(older), speedLine(middle), speedLine(newer)].join("\n") + "\n",
    );
    expect(speedCopyHeaderLine({ ...header, version: "0.1.3\nextra words" })).toBe("Adari speed timings: version 0.1.3 extra words, development build, macOS 26.1, Mac (Apple silicon)");
  });

  it("copies nothing with no record", () => {
    expect(speedCopyText(header, [])).toBeNull();
    const copy = vi.fn();
    expect(copySpeedTimings(details, [], copy)).toBe(0);
    expect(copy).not.toHaveBeenCalled();
  });

  it("hands its text to the clipboard only, with this build's details in its header", () => {
    const copy = vi.fn();
    const logs = speedLogs(() => undefined);
    logs.record(record("terminal", [["frame", 5]], "drawn"));
    logs.record(record("start", [["pane", 5]], "started", { shownMs: 5, at: at - 1 }));
    expect(copySpeedTimings(details, logs.all(), copy)).toBe(2);
    expect(copy).toHaveBeenCalledTimes(1);
    const text = copy.mock.calls[0]![0] as string;
    expect(text.split("\n")[0]).toBe("Adari speed timings: version 0.1.3, signed release, macOS 26.1, Mac (Apple silicon)");
    expect(text.split("\n").slice(1, 3)).toEqual([speedLine(logs.starts.list()[0]!), speedLine(logs.terminals.list()[0]!)]);
  });
});
