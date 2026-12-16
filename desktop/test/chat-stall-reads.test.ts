// Chat on a link that stalls (the app's transcript reader at its real 20 s deadline, on a modelled relay link
// whose reads can be answered late or never): what the timeline says at the end, whether a read is in flight
// then, and what reads again without a click. A read the chat on show made by itself that missed is tried again
// after 1 s, 2 s, 4 s, then every 8 s; the third miss in a row is said ("could not be read", unreadable for the
// follow) while the tries go on behind it.
//   the screenful's reads back (a pane whose conversation needs several reads to fill the screen);
//   the first read of the first load;
//   the follow of new lines;
//   a dropped connection, and one dead read holding the machine's lane.

import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

import { reply, text, user } from "./support/chat-lines";
import { coldSession } from "./support/cold-link";
import { longSession, openChat, runFor, StallLink } from "./support/stall-link";

beforeEach(() => {
  vi.useFakeTimers({ toFake: ["setTimeout", "clearTimeout", "setInterval", "clearInterval", "Date"] });
});

afterEach(() => {
  vi.useRealTimers();
});

/** Where the first window starts (its tail read): every read before it is a read back of earlier bytes. */
const windowStart = (stall: StallLink): number => stall.link.file.length - 512 * 1_024;

describe("the screenful's reads back on a link that stalls", () => {
  it("one read back that misses its deadline (answered 25 s late): tried again 1 s after the miss, and it loads", async () => {
    const stall = new StallLink(longSession());
    let first: number | null = null;
    stall.plan = (read) => {
      if (read.offset === null || read.offset >= windowStart(stall) || first !== null) return "answer";
      first = read.index;
      return { lateMs: 25_000 };
    };
    const { feed, steps } = openChat(stall);
    await runFor(5_000);
    expect(feed.timeline.earlier).toBe("loading");
    await runFor(85_000);
    // The reader's deadline failed the read at 20.68 s; earlier bytes are asked again 1 s later (from where what is
    // held starts, as before the miss).
    const missed = stall.reads[first!]!;
    const again = stall.readsBack(windowStart(stall), missed.at + 1)[0]!;
    expect(again.at - missed.at).toBe(21_000);
    expect(steps.some((step) => step.earlier === "failed")).toBe(false);
    expect(feed.timeline.earlier).toBe("available");
    expect(stall.inFlight).toBe(0);
    feed.stop();
  });

  it("one read back that is never answered: the same (the reader's deadline ends it), tried again and loaded", async () => {
    const stall = new StallLink(longSession());
    let dropped = false;
    stall.plan = (read) => {
      if (read.offset === null || read.offset >= windowStart(stall) || dropped) return "answer";
      dropped = true;
      return "drop";
    };
    const { feed, steps } = openChat(stall);
    await runFor(19_000);
    expect(feed.timeline.earlier).toBe("loading");
    // Loading with the dropped read in flight.
    expect(stall.inFlight).toBeGreaterThanOrEqual(1);
    await runFor(71_000);
    expect(steps.some((step) => step.earlier === "failed")).toBe(false);
    expect(feed.timeline.earlier).toBe("available");
    expect(stall.inFlight).toBe(0);
    feed.stop();
  });

  it("every read back missing: tried 1, 2, 4, then every 8 s after each miss, one at a time; the sixth miss says so, the tries go on behind it", async () => {
    const stall = new StallLink(longSession());
    let failing = true;
    stall.plan = (read) => (failing && read.offset !== null && read.offset < windowStart(stall) ? "drop" : "answer");
    const { feed, steps } = openChat(stall);
    await runFor(160_000);
    const tries = stall.readsBack(windowStart(stall));
    // Each try is asked only after the one before missed (its 20 s deadline): never two of the same range at once.
    const gaps = tries.slice(1).map((read, index) => read.at - tries[index]!.at);
    expect(gaps.slice(0, 5)).toEqual([21_000, 22_000, 24_000, 28_000, 28_000]);
    // Loading through five misses; "could not be read" (Try again) from the sixth (liveFailureLimit = 6), and it stays so between tries.
    const firstFailed = steps.find((step) => step.earlier === "failed")!;
    expect(firstFailed.at).toBe(tries[5]!.at + 20_000);
    expect(steps.filter((step) => step.at > firstFailed.at).every((step) => step.earlier === "failed")).toBe(true);
    // The link is back: the next try loads it.
    failing = false;
    await runFor(40_000);
    expect(feed.timeline.earlier).toBe("available");
    feed.stop();
  });

  it("Try again on the screenful's \"could not be read\": its next try now, shown as loading; a miss says so again", async () => {
    const stall = new StallLink(longSession());
    stall.plan = (read) => (read.offset !== null && read.offset < windowStart(stall) ? "drop" : "answer");
    const { feed } = openChat(stall);
    await runFor(145_000);
    expect(feed.timeline.earlier).toBe("failed");
    // Waiting before its next try after the sixth miss.
    const before = stall.readsBack(windowStart(stall)).length;
    await feed.loadEarlier();
    await runFor(10);
    expect(feed.timeline.earlier).toBe("loading");
    expect(stall.readsBack(windowStart(stall)).length).toBe(before + 1);
    // A second click while that try is in flight asks nothing more.
    await feed.loadEarlier();
    await runFor(10);
    expect(stall.readsBack(windowStart(stall)).length).toBe(before + 1);
    await runFor(20_000);
    expect(feed.timeline.earlier).toBe("failed");
    feed.stop();
  });

  it("the tries end when the pane is gone (the feed stopped)", async () => {
    const stall = new StallLink(longSession());
    stall.plan = (read) => (read.offset !== null && read.offset < windowStart(stall) ? "drop" : "answer");
    const { feed } = openChat(stall);
    await runFor(25_000);
    feed.stop();
    const reads = stall.reads.length;
    await runFor(120_000);
    expect(stall.reads.length).toBe(reads);
  });

  it("every read 5 s late: it loads by itself, with no read beyond the ones it needs", async () => {
    const stall = new StallLink(longSession());
    stall.plan = () => ({ lateMs: 5_000 });
    const { feed, steps } = openChat(stall);
    await runFor(120_000);
    expect(feed.timeline.earlier).toBe("available");
    const done = steps.find((step) => step.status === "live" && step.earlier === "available");
    expect(done).toBeDefined();
    // The screenful's reads back: each range asked once.
    const back = stall.readsBack(windowStart(stall));
    expect(new Set(back.map((read) => read.offset)).size).toBe(back.length);
    expect(steps.some((step) => step.earlier === "failed")).toBe(false);
    feed.stop();
  });
});

describe("the first read of the first load on a link that stalls", () => {
  it("the first read misses its deadline: tried again 1 s later, and it loads", async () => {
    const stall = new StallLink(longSession());
    stall.plan = (read) => (read.index === 0 ? "drop" : "answer");
    const { feed, steps } = openChat(stall);
    await runFor(60_000);
    expect(steps.some((step) => step.status === "unavailable")).toBe(false);
    expect(feed.state.status).toBe("live");
    expect(stall.reads[1]!.at - stall.reads[0]!.at).toBe(21_000);
    feed.stop();
  });

  it("six first reads missing: unreadable is said, the tries go on behind it, and the chat loads when one answers", async () => {
    const stall = new StallLink(longSession());
    stall.plan = (read) => (read.index < 6 ? "drop" : "answer");
    const { feed, steps } = openChat(stall);
    // Six misses (liveFailureLimit = 6) with 1, 2, 4, 8, 8 s backoff between 20 s deadlines.
    await runFor(145_000);
    expect(feed.state).toEqual({ status: "unavailable", reason: "unreadable" });
    expect(steps.find((step) => step.status === "unavailable")!.at).toBe(143_454);
    // The seventh try, 8 s after the sixth miss, answers.
    await runFor(40_000);
    expect(feed.state.status).toBe("live");
    const unreadable = steps.findIndex((step) => step.status === "unavailable");
    expect(steps.slice(unreadable).some((step) => step.status === "live" && step.items > 0)).toBe(true);
    feed.stop();
  });
});

describe("the follow on a link that stalls", () => {
  const small = (): string => coldSession({ textTurns: 3, imageTurns: 0 });
  const more = (n: number): string => text([user(`more ${n}`, `mu${n}`, 900 + n), reply(`answer ${n}`, `ma${n}`, 901 + n, true)]);

  it("new lines come by the watch's push at once", async () => {
    const stall = new StallLink(small());
    const { feed } = openChat(stall);
    await runFor(3_000);
    expect(feed.state.status).toBe("live");
    const before = feed.timeline.turns.length;
    stall.link.append(more(1));
    await runFor(1_000);
    expect(feed.timeline.turns.length).toBe(before + 1);
    feed.stop();
  });

  it("no push: one poll read missing its deadline is tried again 1 s after the miss, and the new lines come", async () => {
    const stall = new StallLink(small());
    stall.watches = false;
    const { feed, steps } = openChat(stall);
    await runFor(3_000);
    const before = feed.timeline.turns.length;
    const loadedReads = stall.reads.length;
    // The next poll's read is never answered.
    stall.plan = (read) => (read.index === loadedReads ? "drop" : "answer");
    stall.link.append(more(1));
    const appendedAt = stall.now;
    await runFor(60_000);
    expect(feed.timeline.turns.length).toBe(before + 1);
    // The backstop poll (10 s while a watch is asked for) misses at its 20 s deadline; the try 1 s later reads them.
    const missed = stall.reads[loadedReads]!;
    const shownAt = steps.filter((step) => step.status === "live").at(-1)!.at;
    expect(shownAt - (missed.at + 20_000)).toBeGreaterThanOrEqual(1_000);
    expect(shownAt - (missed.at + 20_000)).toBeLessThan(1_500);
    expect(shownAt - appendedAt).toBeLessThan(32_000);
    feed.stop();
  });

  it("no push: six poll reads in a row missing preserve the live timeline, retry quietly, and recover with the new lines", async () => {
    const stall = new StallLink(small());
    stall.watches = false;
    const { feed, steps } = openChat(stall);
    await runFor(3_000);
    const loadedReads = stall.reads.length;
    stall.plan = (read) => (read.index >= loadedReads && read.index < loadedReads + 6 ? "drop" : "answer");
    const before = feed.timeline.turns.length;
    stall.link.append(more(1));
    // Six misses (10 s poll + 6x20 s deadlines + 1+2+4+8+8 s backoff = ~153 s): enters reconnecting before 7th try.
    await runFor(155_000);
    expect(feed.reconnecting).toBe(true);
    expect(feed.state.status).toBe("live");
    expect(feed.timeline.turns.length).toBe(before);
    expect(steps.some((step) => step.status === "unavailable")).toBe(false);
    await runFor(30_000);
    expect(feed.reconnecting).toBe(false);
    expect(feed.state.status).toBe("live");
    expect(feed.timeline.turns.length).toBe(before + 1);
    feed.stop();
  });
});

describe("one connection under Chat's reads", () => {
  it("the connection dropping under a read back fails it at once: tried again 1 s later (over SFTP while no relay is up), and it loads", async () => {
    const stall = new StallLink(longSession());
    let held = false;
    stall.plan = (read) => {
      if (read.offset === null || read.offset >= windowStart(stall) || held) return "answer";
      held = true;
      return "drop";
    };
    const { feed, steps } = openChat(stall);
    await runFor(2_000);
    expect(feed.timeline.earlier).toBe("loading");
    // The command connection goes (its keepalive, or another request's missed deadline on the exec path).
    stall.link.client!.finish("the connection closed");
    await runFor(500);
    expect(feed.timeline.earlier).toBe("loading");
    await runFor(60_000);
    expect(steps.some((step) => step.earlier === "failed")).toBe(false);
    expect(feed.timeline.earlier).toBe("available");
    feed.stop();
  });

  it("one dead read back holds another chat's read back on the same machine until its deadline (one frame in flight per machine)", async () => {
    const stall = new StallLink(longSession());
    const other = "/Users/fixture/.claude/projects/-Users-fixture-proj/other.jsonl";
    stall.link.others.set(other, new TextEncoder().encode(longSession()));
    let dropped = false;
    stall.plan = (read) => {
      if (read.path === other || read.offset === null || read.offset >= windowStart(stall) || dropped) return "answer";
      dropped = true;
      return "drop";
    };
    const first = openChat(stall);
    await runFor(2_000);
    expect(first.feed.timeline.earlier).toBe("loading");
    // A second chat on the same reader reads its own file's earlier bytes back in the same lane.
    const { WarmingReader, ChatWarmGate } = await import("../src/shared/chat/shelf");
    const { ChatFeed, standardColdLoad } = await import("../src/shared/chat/feed");
    const { makeSessionRef } = await import("../src/shared/chat/locator");
    const otherRef = makeSessionRef("claude", { kind: "path", path: other })!;
    const second = new ChatFeed(new WarmingReader(stall.reader, "mini", new ChatWarmGate(), false), { cold: standardColdLoad });
    second.start(otherRef);
    await runFor(10_000);
    const otherBack = (): number => stall.reads.filter((read) => read.path === other && read.offset !== null && read.max > 0 && read.offset < stall.link.others.get(other)!.length - 512 * 1_024).length;
    // Its first read came (a read it waits on, outside the lane); its read back waits behind the dead frame.
    expect(second.state.status).toBe("live");
    expect(otherBack()).toBe(0);
    await runFor(10_000);
    expect(otherBack()).toBeGreaterThan(0);
    first.feed.stop();
    second.stop();
  });
});
