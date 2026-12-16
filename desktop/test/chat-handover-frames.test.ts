// The saved chat's hand-over in larger frames. While the chat on show still shows its saved chat (the launch cache)
// and has not handed it over, its own read back toward the saved rows goes in frames of 2 MB (the first 8 MB of it),
// not 512 KB: nothing live of that chat shows before the hand-over anyway, and the hand-over is what the person waits
// for. One frame is in flight on the machine all the same, so a pane's screen asked meanwhile waits behind one frame
// at most. Every other read keeps 512 KB frames, and the window ends at once: from the next frame on after the
// hand-over, a pause (the chat hidden, another pane shown) or the read back's end. Counted in frames and bytes on the
// far link test/support/cold-link.ts models (vitest's fake clock), never in wall-clock time.

import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

import { cachedChat } from "../src/main/launch-cache";
import { ChatService, type ChatHosts } from "../src/main/chat/service";
import { RangeChangedError } from "../src/main/chat/ssh-reader";
import { cachedRows } from "../src/shared/chat/cache-cover";
import { ChatFeed, standardColdLoad, standardHandOverFrames, type ChatFeedOptions, type LargerFrames, type TranscriptIdentityRead } from "../src/shared/chat/feed";
import type { TranscriptSessionRef } from "../src/shared/chat/locator";
import type { ChatTimeline } from "../src/shared/chat/model";
import { ChatWarmGate, WarmingReader } from "../src/shared/chat/shelf";
import type { ChatUpdateEvent } from "../src/shared/ipc-contract";
import { claudeSession, whole } from "./support/chat-lines";
import { coldHost, coldHosts, coldLines, coldPane, coldPath, coldSessionID, ColdLink, runClock, words, type LinkRead } from "./support/cold-link";
import { longRunSession } from "./support/long-run";

const kib = 1_024;
const mib = 1_024 * kib;
const ordinary = 512 * kib;
const longRun = longRunSession(8_000_000).text;

beforeEach(() => {
  vi.useFakeTimers({ toFake: ["setTimeout", "clearTimeout", "setInterval", "clearInterval", "Date"] });
});

afterEach(() => {
  vi.useRealTimers();
});

/** The launch cache as it was saved when the transcript ended at `end` (a line's end): its newest rows, as the app saves them. */
function savedAt(text: string, end: number): ChatTimeline {
  return cachedChat(whole(text.slice(text.indexOf("\n", Math.max(0, end - 8_000_000)) + 1, end)))!;
}

/** The launch cache saved three lines before the end of `text`. */
function savedNearEnd(text: string): ChatTimeline {
  let end = text.length - 1;
  for (let line = 0; line < 3; line += 1) end = text.lastIndexOf("\n", end - 1);
  return savedAt(text, end + 1);
}

/** The launch cache of only the last `rows` steps of a `bigSteps` transcript (its rows a few MB back). */
function savedLastSteps(text: string, rows: number): ChatTimeline {
  const from = text.lastIndexOf(`"uuid":"hb${countSteps(text) - rows}"`);
  return cachedChat(whole(text.slice(text.lastIndexOf("\n", from) + 1)))!;
}

const countSteps = (text: string): number => text.split('"type":"tool_use"').length - 1;

/** One message, then `steps` Bash calls whose output lines are about `2 * bytes` each: a screenful lies far back. */
function bigSteps(steps: number, bytes: number): string {
  const lines = [coldLines.user("hb-u0", "please build every part and say how each went", 0)];
  for (let step = 0; step < steps; step += 1) {
    lines.push(coldLines.toolUse(`hb${step}`, `toolu_hb${step}`, "Bash", `{"command":"make part${step}","description":"Build part ${step}"}`, 10 + step * 5));
    lines.push(coldLines.bashResult(`hbr${step}`, `toolu_hb${step}`, words(bytes, step), 11 + step * 5));
  }
  return lines.join("\n") + "\n";
}

/** The rows a timeline shows, by id, in order. */
const idsOf = (timeline: ChatTimeline): string[] => timeline.turns.flatMap((turn) => turn.items.map((item) => item.value.id));

interface Shown {
  readonly at: number;
  readonly status: string;
  readonly catchingUp: boolean;
  readonly ids: readonly string[];
}

/**
 * A window opening the pane's Chat over the far link as after a launch, through the real ChatService: `cache` on show
 * (catching up), then the machine answers and the feed starts. Pane w1:p2 names another session on the same machine.
 */
function open(text: string, cache: ChatTimeline | null, feedOptions?: ChatFeedOptions) {
  const link = new ColdLink(coldPath, text);
  const otherId = "6c2e8d3f-9a4b-4f7c-8d1e-2b3c4d5e6f70";
  link.others.set(coldPath.replace(coldSessionID, otherId), new TextEncoder().encode(longRunSession(1_000_000).text.split(coldSessionID).join(otherId)));
  const reader = link.reader("relay");
  let answered = cache === null;
  const hosts: ChatHosts = coldHosts(reader, () => answered);
  const agent = hosts.agent.bind(hosts);
  hosts.agent = (host, pane) => {
    const info = agent(host, pane);
    return info === null || pane !== "w1:p2" ? info : ({ ...info, agentSession: { ...info.agentSession!, value: otherId } } as typeof info);
  };
  // Keep a 512 KiB initial tail window here so the 8 MB fixture exercises multi-frame handover read-backs.
  const service = new ChatService(hosts, "chat", { cold: { ...standardColdLoad, omitWindow: ordinary }, ...feedOptions });
  if (cache !== null) service.useLaunchCache({ chat: () => cache, catchingUp: () => !answered, noteChat: () => undefined });
  const shown: Shown[] = [];
  const page = {
    id: 1,
    send: (_channel: string, payload: ChatUpdateEvent) =>
      shown.push({ at: Date.now(), status: payload.state.status, catchingUp: payload.catchingUp === true, ids: idsOf(payload.timeline) }),
    isDestroyed: () => false,
  };
  const opened = link.file.length;
  const started = Date.now();
  service.open(page, coldHost, coldPane);
  if (!answered) {
    answered = true;
    service.refresh();
  }
  /** The first update that shows the live chat (the hand-over when a cache was on show). */
  const handOver = (): Shown | undefined => shown.find((update) => update.status === "live" && !update.catchingUp);
  /** The read back's frames: the chat's reads before where its first read began. */
  const readBack = (): LinkRead[] => link.readsOf().filter((read) => read.covered > 0 && read.offset < opened - standardColdLoad.window);
  /** The feed of the window's chat now. */
  const feed = (): ChatFeed<TranscriptSessionRef> | null =>
    [...(service as unknown as { windows: Map<string, { feed: ChatFeed<TranscriptSessionRef> | null }> }).windows.values()][0]?.feed ?? null;
  return { link, service, page, shown, started, handOver, readBack, feed };
}

/** The file bytes `reads` covered. */
const coveredBy = (reads: readonly LinkRead[]): number => reads.reduce((total, read) => total + read.covered, 0);

/** Each frame asked only once the one before it had answered: one in flight. */
function oneInFlight(reads: readonly LinkRead[]): void {
  for (let index = 1; index < reads.length; index += 1) expect(reads[index]!.sentAt, `frame ${index} after the one before`).toBeGreaterThanOrEqual(reads[index - 1]!.doneAt);
}

/** An allowance as the feed gives one: `sizes` for the frames it is asked about, in order, then ordinary. */
function allowance(sizes: readonly number[]): LargerFrames & { readonly asked: number[] } {
  const asked: number[] = [];
  return {
    asked,
    frame: (want) => {
      asked.push(want);
      return Math.min(want, sizes[asked.length - 1] ?? 0);
    },
  };
}

describe("the saved chat's read back while it is on show", () => {
  it("is 2 MB frames for the first 8 MB of the read back", () => {
    expect(standardHandOverFrames).toEqual({ frameBytes: 2 * mib, budgetBytes: 8 * mib });
  });

  it("goes in 2 MB frames up to its budget, then 512 KB ones, and brings the same bytes and the same rows as 512 KB frames do", async () => {
    const shapes = [
      // Saved three lines before the end: the read back reaches its oldest row 4 MB back, in one read.
      { cache: savedNearEnd(longRun), larger: [2 * mib, 2 * mib], budget: [2 * mib, ordinary, ordinary, ordinary, ordinary] },
      // Saved at 4 MB: the live read holds none of its rows, so the count decides; the read back goes to the file's start.
      {
        cache: savedAt(longRun, longRun.lastIndexOf("\n", 4_000_000) + 1),
        larger: [2 * mib, 2 * mib, 2 * mib, 1_334_080],
        budget: [2 * mib, ...Array<number>(10).fill(ordinary), 285_504],
      },
    ];
    for (const shape of shapes) {
      const runs = [];
      // Today's 512 KB frames, the app's 2 MB for 8 MB, and 2 MB frames for a 2 MB budget.
      for (const feedOptions of [{ handOverFrames: { frameBytes: ordinary, budgetBytes: 8 * mib } }, undefined, { handOverFrames: { frameBytes: 2 * mib, budgetBytes: 2 * mib } }]) {
        const run = open(longRun, shape.cache, feedOptions);
        await runClock(() => run.handOver() !== undefined, 120_000);
        const handOver = run.handOver()!;
        const frames = run.readBack().filter((read) => read.sentAt <= handOver.at);
        // Until the hand-over only the cache shows, exactly its rows.
        for (const update of run.shown.filter((one) => one.at < handOver.at || one.catchingUp)) {
          if (update.ids.length > 0) expect(update.ids).toEqual(idsOf(shape.cache));
        }
        oneInFlight(frames);
        runs.push({ sizes: frames.map((read) => read.covered), covered: coveredBy(frames), rows: handOver.ids, at: handOver.at - run.started });
        run.service.closeAll();
      }
      const [today, larger, budget] = runs as [(typeof runs)[0], (typeof runs)[0], (typeof runs)[0]];
      for (const size of today.sizes) expect(size).toBeLessThanOrEqual(ordinary);
      expect(larger.sizes).toEqual(shape.larger);
      expect(budget.sizes).toEqual(shape.budget);
      for (const run of [larger, budget]) {
        expect(run.covered).toBe(today.covered);
        expect(run.rows).toEqual(today.rows);
      }
      expect(larger.at).toBeLessThan(budget.at);
      expect(budget.at).toBeLessThan(today.at);
    }
  });

  it("is 512 KB frames when no saved chat is on show", async () => {
    const run = open(longRun, null);
    let loaded = false;
    void run.feed()?.loaded().then(() => (loaded = true));
    await runClock(() => loaded, 120_000);
    const frames = run.readBack();
    expect(frames.length).toBeGreaterThan(1);
    for (const read of frames) expect(read.covered).toBeLessThanOrEqual(ordinary);
    run.service.closeAll();
  });
});

describe("a warming chat that has a saved chat", () => {
  it("reads back in 512 KB frames; the same chat on show, in 2 MB ones", async () => {
    const cache = savedNearEnd(longRun);
    const sizes: number[][] = [];
    for (const warming of [true, false]) {
      const link = new ColdLink(coldPath, longRun);
      const reader = new WarmingReader<TranscriptSessionRef>(link.reader("relay"), coldHost, new ChatWarmGate(), warming);
      const feed = new ChatFeed<TranscriptSessionRef>(reader, { cold: { ...standardColdLoad, omitWindow: ordinary } });
      const opened = link.file.length;
      feed.start(claudeSession, [], cachedRows(cache));
      let loaded = false;
      void feed.loaded().then(() => (loaded = true));
      await runClock(() => loaded, 120_000);
      expect(feed.state.status).toBe("live");
      feed.stop();
      sizes.push(link.readsOf().filter((read) => read.covered > 0 && read.offset < opened - standardColdLoad.window).map((read) => read.covered));
    }
    const [warming, onShow] = sizes as [number[], number[]];
    expect(warming).toEqual(Array<number>(8).fill(ordinary));
    expect(onShow).toEqual([2 * mib, 2 * mib]);
  });
});

describe("the larger frames end at once", () => {
  for (const leave of ["the window hidden", "another pane shown"] as const) {
    it(`when the chat leaves the screen (${leave}): 512 KB frames from the next one`, async () => {
      const run = open(longRun, savedNearEnd(longRun));
      // The read back's first 2 MB frame on its way.
      await runClock(() => run.readBack().some((read) => read.covered === 2 * mib), 120_000);
      const left = Date.now();
      if (leave === "the window hidden") run.service.setPaused(run.page, true);
      else run.service.open(run.page, coldHost, "w1:p2");
      // The read it was in reads on to its end; the read back then waits for the chat to show again.
      await vi.advanceTimersByTimeAsync(30_000);
      const before = run.readBack().filter((read) => read.sentAt <= left);
      const after = run.readBack().filter((read) => read.sentAt > left);
      expect(before.map((read) => read.covered)).toEqual([2 * mib]);
      expect(after.map((read) => read.covered)).toEqual(Array<number>(4).fill(ordinary));
      oneInFlight([...before, ...after]);
      run.service.closeAll();
    });
  }

  it("while Settings covers the panes (the feed reads on): 512 KB frames from the next one, and larger again once it closes", async () => {
    const run = open(longRun, savedNearEnd(longRun), { handOverFrames: { frameBytes: 2 * mib, budgetBytes: 3 * mib } });
    await runClock(() => run.readBack().some((read) => read.covered === 2 * mib), 120_000);
    const covered = Date.now();
    run.service.setCovered(run.page, true);
    await runClock(() => run.readBack().some((read) => read.sentAt > covered), 120_000);
    const uncovered = Date.now();
    run.service.setCovered(run.page, false);
    await runClock(() => run.handOver() !== undefined, 120_000);
    expect(run.readBack().filter((read) => read.sentAt <= covered).map((read) => read.covered)).toEqual([2 * mib]);
    expect(run.readBack().filter((read) => read.sentAt > covered && read.sentAt <= uncovered).map((read) => read.covered)).toEqual([ordinary]);
    // What is left of the 3 MB budget, then ordinary frames.
    expect(run.readBack().filter((read) => read.sentAt > uncovered).map((read) => read.covered)).toEqual([mib, ordinary]);
    oneInFlight(run.readBack());
    run.service.closeAll();
  });

  it("with Settings over the panes from the open: 512 KB frames from the first, and the saved chat handed over", async () => {
    const run = open(longRun, savedNearEnd(longRun));
    run.service.setCovered(run.page, true);
    await runClock(() => run.handOver() !== undefined, 120_000);
    expect(run.readBack().map((read) => read.covered)).toEqual(Array<number>(8).fill(ordinary));
    oneInFlight(run.readBack());
    run.service.closeAll();
  });

  it("when the read back is retired (the file replaced, the relay's reset): 512 KB frames from the next one, the new file's read back too", async () => {
    const cache = savedNearEnd(longRun);
    const run = open(longRun, cache);
    await runClock(() => run.readBack().some((read) => read.covered === 2 * mib), 120_000);
    // The file written again whole (another inode), and the relay's watch says so while the 2 MB frame is out.
    const watches = (run.link as unknown as { watches: Map<string, { readonly id: string; readonly path: string }> }).watches;
    const watch = [...watches.values()].find((one) => one.path === coldPath);
    expect(watch).toBeDefined();
    run.link.file = new TextEncoder().encode(longRun);
    run.link.ino += 1;
    const retired = Date.now();
    run.link.client!.data(Buffer.from(`${JSON.stringify({ relay: "reset", id: watch!.id, size: run.link.file.length, ino: run.link.ino })}\n`));
    // The file read again from its start, and its own read back toward the saved rows.
    let loaded = false;
    await runClock(() => run.feed() !== null, 120_000);
    void run.feed()!.loaded().then(() => (loaded = true));
    await runClock(() => loaded, 120_000);
    const before = run.readBack().filter((read) => read.sentAt <= retired);
    const after = run.readBack().filter((read) => read.sentAt > retired);
    expect(before.map((read) => read.covered)).toEqual([2 * mib]);
    // The retired read's next frame (refused: another inode), then the new file's read back, 4 MB back: 512 KB frames.
    expect(after[0]!.covered).toBe(ordinary);
    expect(coveredBy(after)).toBeGreaterThan(4_000_000);
    for (const read of after) expect(read.covered).toBeLessThanOrEqual(ordinary);
    oneInFlight([...before, ...after]);
    // The saved rows alone while they showed.
    for (const update of run.shown.filter((one) => one.catchingUp && one.ids.length > 0)) expect(update.ids).toEqual(idsOf(cache));
    expect(run.handOver()).toBeDefined();
    run.service.closeAll();
  });

  it("after the hand-over: 512 KB frames from the next one, the screenful read on", async () => {
    // 30 calls of about 300 KB: the saved chat's last 6 rows lie about 2 MB back, a screenful of 20 rows about 6 MB.
    const text = bigSteps(30, 150_000);
    const cache = savedLastSteps(text, 6);
    expect(idsOf(cache)).toHaveLength(6);
    const run = open(text, cache);
    let loaded = false;
    await runClock(() => run.feed() !== null, 120_000);
    void run.feed()!.loaded().then(() => (loaded = true));
    await runClock(() => loaded, 120_000);
    const handOver = run.handOver()!;
    expect(handOver).toBeDefined();
    const before = run.readBack().filter((read) => read.sentAt < handOver.at);
    const after = run.readBack().filter((read) => read.sentAt >= handOver.at);
    expect(before.map((read) => read.covered)).toEqual([2 * mib, 2 * mib]);
    expect(after.length).toBeGreaterThan(0);
    for (const read of after) expect(read.covered).toBeLessThanOrEqual(ordinary);
    oneInFlight([...before, ...after]);
    // The saved rows were on show alone until the hand-over, which holds every one of them.
    for (const update of run.shown.filter((one) => one.catchingUp && one.ids.length > 0)) expect(update.ids).toEqual(idsOf(cache));
    expect(handOver.ids.slice(-6)).toEqual(idsOf(cache));
    run.service.closeAll();
  });
});

describe("a read in larger frames of a file that changes between them", () => {
  type Answer = TranscriptIdentityRead | null | { readonly error: unknown };

  /** A 4 MB read on show in two 2 MB frames, the file changed by `change` while its first frame is out. */
  async function readAcross(link: ColdLink, change: () => void): Promise<{ answer: Answer; sizes: number[] }> {
    const reader = link.reader("relay");
    let answer: Answer | undefined;
    void reader.readWithIdentity(coldPath, 0, 4 * mib, { background: "shown", larger: allowance([2 * mib, 2 * mib]) }).then(
      (read) => (answer = read),
      (error: unknown) => (answer = { error }),
    );
    // The first frame is read on the far machine as it is asked; the second after its reply.
    await vi.advanceTimersByTimeAsync(10);
    change();
    await runClock(() => answer !== undefined, 60_000);
    return { answer: answer!, sizes: link.readsOf().map((read) => read.covered) };
  }

  it("refuses one whose file was cut short into the frame already read", async () => {
    const link = new ColdLink(coldPath, new Uint8Array(4 * mib).fill(0x61));
    const { answer, sizes } = await readAcross(link, () => {
      link.file = link.file.subarray(0, 25);
    });
    expect(sizes[0]).toBe(2 * mib);
    expect(answer !== null && "error" in answer && answer.error instanceof RangeChangedError).toBe(true);
  });

  it("refuses one whose file was replaced (another inode)", async () => {
    const link = new ColdLink(coldPath, new Uint8Array(4 * mib).fill(0x61));
    const { answer, sizes } = await readAcross(link, () => {
      link.file = new Uint8Array(4 * mib).fill(0x62);
      link.ino += 1;
    });
    expect(sizes).toEqual([2 * mib, 2 * mib]);
    expect(answer !== null && "error" in answer && answer.error instanceof RangeChangedError).toBe(true);
  });

  it("joins one across an append, with exactly the bytes read", async () => {
    const link = new ColdLink(coldPath, new Uint8Array(3 * mib).fill(0x61));
    const more = new Uint8Array(mib / 4).fill(0x62);
    const { answer, sizes } = await readAcross(link, () => link.append(more));
    expect(sizes).toEqual([2 * mib, mib + mib / 4]);
    expect(answer !== null && "data" in answer && Buffer.from(answer.data).equals(Buffer.from(link.file))).toBe(true);
  });
});

describe("what is asked while a 2 MB frame is out", () => {
  it("a pane's screen waits behind that one frame, never two; another machine's read goes at once", async () => {
    const link = new ColdLink(coldPath, longRun);
    const reader = link.reader("relay");
    const other = new ColdLink(coldPath, longRun);
    const otherReader = other.reader("relay");
    let done = false;
    const from = link.file.length - 4 * mib;
    const larger = allowance([2 * mib, 2 * mib]);
    void reader.readWithIdentity(coldPath, from, 4 * mib, { omit: true, background: "shown", larger }).then(() => (done = true));
    // The first 2 MB frame on its way.
    await vi.advanceTimersByTimeAsync(50);
    const asked = Date.now();
    let screenAt: number | null = null;
    void link.client!.request(JSON.stringify({ id: "pane-read-1", method: "pane.read", params: { pane_id: "w1:p1", lines: 80 } }), 60_000).then(() => (screenAt = Date.now()));
    let otherAt: number | null = null;
    void otherReader.readWithIdentity(coldPath, 0, 2 * mib, { omit: true, background: "shown" }).then(() => (otherAt = Date.now()));
    await runClock(() => done && screenAt !== null && otherAt !== null, 60_000);
    const frames = link.readsOf();
    expect(frames.map((read) => read.covered)).toEqual([2 * mib, 2 * mib]);
    expect(larger.asked).toEqual([4 * mib, 2 * mib]);
    oneInFlight(frames);
    // Ahead of the screen: the first frame only; the second is asked after the first answered and arrives after it.
    expect(coveredBy(frames.filter((read) => read.doneAt > asked && read.doneAt <= screenAt!))).toBe(2 * mib);
    expect(frames[1]!.doneAt).toBeGreaterThan(screenAt!);
    // The other machine has its own lane: its first frame went the moment it was asked.
    expect(other.readsOf()[0]!.sentAt).toBe(asked);
  });

  it("with two panes warming on the machine: each pane read asked before the hand-over waits behind one frame at most", async () => {
    const { handOverOf, openLongRun } = await import("./support/long-run");
    const session = longRunSession(40_000_000);
    const run = await openLongRun({ link: "far", text: session.text, label: "busy, cache", launchCache: savedNearEnd(session.text), contention: true });
    const handOver = handOverOf(run);
    expect(handOver.at).not.toBeNull();
    const spans = run.paneReadSpans.filter((span) => span.sentAt - run.startedAt <= handOver.at!);
    expect(spans.length).toBeGreaterThanOrEqual(3);
    let largest = 0;
    for (const span of spans) {
      const ahead = coveredBy(run.allReads.filter((read) => read.covered > 0 && read.doneAt > span.sentAt && read.doneAt <= span.doneAt));
      expect(ahead, `pane read asked at ${span.sentAt - run.startedAt} ms`).toBeLessThanOrEqual(2 * mib);
      largest = Math.max(largest, ahead);
    }
    // One of them did wait behind a 2 MB frame.
    expect(largest).toBe(2 * mib);
  });
});

describe("what a 2 MB frame of the read back leaves out is asked for later as 512 KB frames left it out", () => {
  /** `length` base64 letters from `seed`: a run the relay leaves out of a read. */
  const base64Run = (length: number, seed: string): string => seed.repeat(Math.ceil(length / seed.length)).slice(0, length);
  const longRunText = base64Run(1_250_000, "Lm0pK9");
  const shortRunText = base64Run(100_000, "Xy7q");
  const shot = base64Run(1_100_000, "Pq3sW8");

  /** An older reply holding a long run and a short one in its text, far before the end; the saved chat its newest rows. */
  const withTextRuns = [
    " ".repeat(600_000),
    coldLines.user("tr-u1", "print the two keys", 0),
    coldLines.agent("tr-a1", `${longRunText} ${shortRunText}`, 1),
    " ".repeat(1_900_000),
    coldLines.user("tr-u2", "thanks, and now?", 2),
    coldLines.agent("tr-a2", "both keys are printed above", 3),
    "",
  ].join("\n");

  /** An older message with a pasted image of 1.1 MB, far before the end. */
  const withImage = [
    " ".repeat(600_000),
    coldLines.userWithShot("im-u1", "what does this screen show?", shot, 0),
    " ".repeat(2_000_000),
    coldLines.user("im-u2", "and the next one?", 2),
    coldLines.agent("im-a2", "it shows the settings", 3),
    "",
  ].join("\n");

  /** A feed on the far link with a saved chat on show, its read back in `frameBytes` frames while it shows, to the end. */
  async function load(text: string, frameBytes: number) {
    const link = new ColdLink(coldPath, text);
    const reader = link.reader("relay");
    const feed = new ChatFeed(reader, { cold: { ...standardColdLoad, readBytes: [4 * mib, 4 * mib] }, handOverFrames: { frameBytes, budgetBytes: 8 * mib } });
    feed.start(claudeSession, [], cachedRows(60));
    let loaded = false;
    void feed.loaded().then((ready) => (loaded = ready));
    return { link, reader, feed, loaded: () => loaded };
  }

  const rowOf = (feed: ChatFeed, id: string) => feed.timeline.turns.flatMap((turn) => turn.items).find((item) => item.value.id === id);
  /** Plain reads (no runs left out): a run put back, an image fetched. */
  const plainReads = (link: ColdLink): LinkRead[] => link.readsOf().filter((read) => !read.omit && read.covered > 0);

  it("puts the text runs back in 512 KB frames at most, one in flight, the row the same as with 512 KB frames", async () => {
    const ordinaryRun = await load(withTextRuns, ordinary);
    await runClock(ordinaryRun.loaded, 60_000);
    const largerRun = await load(withTextRuns, 2 * mib);
    await runClock(largerRun.loaded, 60_000);
    // The read back went in 2 MB frames, both runs left out of the first.
    expect(largerRun.link.readsOf().filter((read) => read.omit).some((read) => read.covered === 2 * mib)).toBe(true);
    const restores = plainReads(largerRun.link);
    expect(coveredBy(restores)).toBe(longRunText.length + shortRunText.length);
    for (const read of restores) expect(read.covered).toBeLessThanOrEqual(ordinary);
    oneInFlight(restores);
    expect(restores.map((read) => read.covered)).toEqual(plainReads(ordinaryRun.link).map((read) => read.covered));
    const row = rowOf(largerRun.feed, "tr-a1");
    expect(row?.type === "agentText" ? row.value.markdown : null).toBe(`${longRunText} ${shortRunText}`);
    expect(row).toEqual(rowOf(ordinaryRun.feed, "tr-a1"));
    for (const run of [ordinaryRun, largerRun]) run.feed.stop();
  });

  it("fetches an image it left out, once the chat is live, in the pieces 512 KB frames give", async () => {
    const fetches: number[][] = [];
    for (const frameBytes of [ordinary, 2 * mib]) {
      const run = await load(withImage, frameBytes);
      await runClock(run.loaded, 60_000);
      const row = rowOf(run.feed, "im-u1");
      const blob = row?.type === "user" ? row.value.attachments[0]?.blob : undefined;
      expect(blob).toBeDefined();
      const before = run.link.readsOf().length;
      let image: string | null | undefined;
      void run.feed.fetchImage(blob!).then((bytes) => (image = bytes));
      await runClock(() => image !== undefined, 60_000);
      expect(image).toBe(shot);
      fetches.push(run.link.readsOf().slice(before).filter((read) => !read.omit && read.covered > 0).map((read) => read.covered));
      if (frameBytes > ordinary) expect(run.link.readsOf().slice(0, before).some((read) => read.covered === 2 * mib)).toBe(true);
      run.feed.stop();
    }
    const [asOrdinary, asLarger] = fetches;
    for (const size of asLarger!) expect(size).toBeLessThanOrEqual(ordinary);
    expect(asLarger).toEqual(asOrdinary);
  });

  it("a pane's screen asked while the runs are put back waits behind one 512 KB frame at most", async () => {
    const run = await load(withTextRuns, 2 * mib);
    await runClock(() => plainReads(run.link).length > 0, 60_000);
    const asked = Date.now();
    let screenAt: number | null = null;
    void run.link.client!.request(JSON.stringify({ id: "pane-read-1", method: "pane.read", params: { pane_id: "w1:p1", lines: 80 } }), 60_000).then(() => (screenAt = Date.now()));
    await runClock(() => run.loaded() && screenAt !== null, 60_000);
    const ahead = run.link.readsOf().filter((read) => read.covered > 0 && read.doneAt > asked && read.doneAt <= screenAt!);
    expect(ahead.length).toBeGreaterThan(0);
    expect(coveredBy(ahead)).toBeLessThanOrEqual(ordinary);
    run.feed.stop();
  });
});
