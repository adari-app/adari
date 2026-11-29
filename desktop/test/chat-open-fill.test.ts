// A first load's read back (the screenful before the first 512 KB) runs beside the follow and within a byte bound
// (shared/chat/feed.ts, standardColdLoad):
//   - a line written while the screenful still reads back shows at once, before that read back ends; once it
//     ends, and Load earlier has read the rest, the chat holds every item once, as the whole file does;
//   - lines before the tail that hold almost nothing to show are read back to the bound (16 MB over the link),
//     never to the file's start, and Load earlier goes on from there to the same items as the whole file;
//   - while nothing at all is on show it reads on past that, to 24 MB, and stops there;
//   - a message sent while the read back runs settles into its own new line, never into an older one of the same
//     words that the read back puts in front of what was shown;
//   - a file replaced or cut while the read back runs: the old file's read back lands nothing, and the first
//     load settles once, from the reload.

import { describe, expect, it } from "vitest";

import { ChatFeed, standardColdLoad, type TranscriptIdentityRead, type TranscriptReadOptions, type TranscriptWatch, type TranscriptWatchSink } from "../src/shared/chat/feed";
import { PendingMessages } from "../src/shared/chat/pending";
import type { TranscriptSessionRef } from "../src/shared/chat/locator";
import { claudePath, claudeSession, eventually, FakeTranscriptReader, loadAll, shape, shown, whole } from "./support/chat-lines";
import { coldLines, itemCount, words } from "./support/cold-link";
import { longRunGrowth, longRunSession, shownMark, sidechainLine, sidechainRun } from "./support/long-run";

const window = standardColdLoad.window;
const mebibyte = 1_024 * 1_024;
const readBack = standardColdLoad.readBackBytes!;
const emptyReadBack = standardColdLoad.emptyReadBackBytes!;

/**
 * The fake reader with every read that starts before `below` (the first load's read backs) held until `release`,
 * its bytes those of the file when it was asked (a reply on its way).
 */
class HeldBackReader extends FakeTranscriptReader {
  below = 0;
  heldBack = 0;
  private open = false;
  private held: (() => void)[] = [];

  override async read(path: string, offset: number, maxBytes: number): Promise<Uint8Array> {
    const bytes = await super.read(path, offset, maxBytes);
    if (!this.open && offset < this.below) {
      this.heldBack += 1;
      await new Promise<void>((resolve) => this.held.push(resolve));
    }
    return bytes;
  }

  release(): void {
    this.open = true;
    for (const resume of this.held.splice(0)) resume();
  }
}

/** The held-back reader with a watch (its sink kept, as the relay's) and its size replies held on request. */
class WatchedReader extends HeldBackReader {
  sink: TranscriptWatchSink | null = null;
  holdSizes = false;
  sizesHeld = 0;
  private sizeWaiters: (() => void)[] = [];

  async watch(_path: string, _offset: number, sink: TranscriptWatchSink): Promise<TranscriptWatch | null> {
    this.sink = sink;
    return { close: () => undefined };
  }

  override async size(path: string): Promise<number> {
    if (this.holdSizes) {
      this.sizesHeld += 1;
      await new Promise<void>((resolve) => this.sizeWaiters.push(resolve));
    }
    return super.size(path);
  }

  releaseSizes(): void {
    this.holdSizes = false;
    for (const resume of this.sizeWaiters.splice(0)) resume();
  }
}

const ids = (feed: ChatFeed<TranscriptSessionRef>): string[] => feed.timeline.turns.flatMap((turn) => turn.items.map((item) => item.value.id));

function coldFeed(reader: FakeTranscriptReader): ChatFeed<TranscriptSessionRef> {
  return new ChatFeed(reader, { cold: standardColdLoad, pollIntervalMs: 5, historyCap: 100_000 });
}

/** `content` held back below its first 512 KB, opened cold; resolves once its first timeline is on show. */
async function heldOpen(content: string): Promise<{ reader: HeldBackReader; feed: ChatFeed<TranscriptSessionRef> }> {
  const reader = new HeldBackReader();
  reader.put(claudePath, content, claudePath);
  reader.below = content.length - window;
  const feed = coldFeed(reader);
  feed.start(claudeSession);
  expect(await eventually(() => feed.state.status === "live" && itemCount(feed.timeline) > 0, 5_000)).toBe(true);
  expect(await eventually(() => reader.heldBack > 0, 5_000), "a read back waits").toBe(true);
  return { reader, feed };
}

/** A few lines of the main thread at the end: a reply, a tool call and its result (two items). */
function closing(t: number): string {
  return (
    [
      coldLines.agent("sp-a1", "The survey is done. " + words(400, 1), t),
      coldLines.toolUse("sp-t1", "toolu_sp1", "Bash", '{"command":"git status","description":"Status"}', t + 1),
      coldLines.bashResult("sp-b1", "toolu_sp1", words(2_000, 2), t + 2),
    ].join("\n") + "\n"
  );
}

const opening = [coldLines.user("sp-u0", "please survey every part", 0), coldLines.agent("sp-a0", "Surveying every part.", 1)].join("\n") + "\n";

describe("a cold first load's read back, beside the follow", () => {
  it("shows a line written while the screenful still reads back, before that read back ends", async () => {
    const session = longRunSession(8_000_000);
    const { reader, feed } = await heldOpen(session.text);
    const growth = longRunGrowth(0);
    reader.append(claudePath, growth);
    // The follow reads it and shows it while the read back still waits.
    expect(await eventually(() => shownMark(feed.timeline) === 0, 3_000), "the new line on show").toBe(true);
    expect(feed.timeline.earlier).toBe("loading");
    expect(reader.heldBack).toBe(1);
    reader.release();
    expect(await feed.loaded()).toBe(true);
    // The screenful in front of it, the new line last, each once.
    expect(itemCount(feed.timeline)).toBeGreaterThanOrEqual(standardColdLoad.items!);
    expect(shown(feed.timeline).filter((entry) => entry.includes("growth mark 0 written."))).toHaveLength(1);
    expect(shownMark(feed.timeline)).toBe(0);
    await loadAll(feed, 100);
    expect(feed.timeline.earlier).toBe("none");
    expect(shape(feed.timeline)).toEqual(shape(whole(session.text + growth)));
    feed.stop();
  });

  it("stops at its bound where the lines before the tail show almost nothing, and Load earlier goes on from there", async () => {
    const content = opening + sidechainRun(30 * mebibyte) + closing(5_000);
    const reader = new FakeTranscriptReader();
    reader.put(claudePath, content, claudePath);
    const feed = coldFeed(reader);
    feed.start(claudeSession);
    expect(await feed.loaded()).toBe(true);
    // The two items of the tail; 16 MB read back (never the 30 MB to the start), the rest left to Load earlier.
    expect(itemCount(feed.timeline)).toBe(2);
    expect(feed.bytesRead, `${feed.bytesRead} bytes of ${content.length}`).toBeLessThanOrEqual(window + readBack);
    expect(feed.timeline.earlier).toBe("available");
    await loadAll(feed, 100);
    expect(feed.timeline.earlier).toBe("none");
    expect(shape(feed.timeline)).toEqual(shape(whole(content)));
    feed.stop();
  });

  it("reads on past that bound while nothing at all is on show, and shows what it finds", async () => {
    const content = opening + sidechainRun(20 * mebibyte);
    const reader = new FakeTranscriptReader();
    reader.put(claudePath, content, claudePath);
    const feed = coldFeed(reader);
    feed.start(claudeSession);
    expect(await feed.loaded()).toBe(true);
    expect(feed.bytesRead).toBeGreaterThan(window + readBack);
    expect(shape(feed.timeline)).toEqual(shape(whole(content)));
    expect(feed.timeline.earlier).toBe("none");
    feed.stop();
  });

  it("stops at the larger bound while nothing at all is on show, and Load earlier goes on from there", async () => {
    const content = opening + sidechainRun(30 * mebibyte);
    const reader = new FakeTranscriptReader();
    reader.put(claudePath, content, claudePath);
    const feed = coldFeed(reader);
    feed.start(claudeSession);
    expect(await feed.loaded()).toBe(true);
    expect(itemCount(feed.timeline)).toBe(0);
    expect(feed.bytesRead, `${feed.bytesRead} bytes of ${content.length}`).toBeLessThanOrEqual(window + emptyReadBack);
    expect(feed.timeline.earlier).toBe("available");
    await loadAll(feed, 100);
    expect(shape(feed.timeline)).toEqual(shape(whole(content)));
    feed.stop();
  });
});

describe("a message sent while the read back runs", () => {
  const key = "far w1:p1";

  /** The long run with an older message of the same words about 1 MB before the end (inside the screenful). */
  function withOlder(said: string): string {
    const base = longRunSession(8_000_000).text;
    const at = base.indexOf("\n", base.length - 1_000_000) + 1;
    return base.slice(0, at) + coldLines.user("lr-older", said, 4_000) + "\n" + base.slice(at);
  }

  it("never settles into the older message of its words the read back puts in front", async () => {
    const content = withOlder("keep going");
    const { reader, feed } = await heldOpen(content);
    const pending = new PendingMessages();
    feed.subscribe((update) => pending.observe(key, update.timeline, update.state.status === "live"));
    pending.observe(key, feed.timeline);
    expect(shown(feed.timeline)).not.toContain("user:keep going");
    // Sent with the send's clock at 0: every message's time is within the slack, so only where it is placed counts.
    pending.add(key, "keep going", 0);
    reader.release();
    expect(await feed.loaded()).toBe(true);
    // The read back put the older one in front: it is no match.
    expect(shown(feed.timeline)).toContain("user:keep going");
    pending.observe(key, feed.timeline);
    expect(pending.forPane(key).map((bubble) => bubble.text)).toEqual(["keep going"]);
    // Its own line comes: it settles into that.
    reader.append(claudePath, coldLines.user("lr-sent", "keep going", 6_000) + "\n");
    expect(await eventually(() => shown(feed.timeline).filter((entry) => entry === "user:keep going").length === 2, 3_000)).toBe(true);
    expect(pending.forPane(key)).toEqual([]);
    feed.stop();
  });

  it("settles into its own line written while the read back still waits, and the older one put in front changes nothing", async () => {
    const content = withOlder("keep going");
    const { reader, feed } = await heldOpen(content);
    const pending = new PendingMessages();
    feed.subscribe((update) => pending.observe(key, update.timeline, update.state.status === "live"));
    pending.observe(key, feed.timeline);
    pending.add(key, "keep going", 0);
    reader.append(claudePath, coldLines.user("lr-sent", "keep going", 6_000) + "\n");
    expect(await eventually(() => pending.forPane(key).length === 0, 3_000), "settled while the read back waits").toBe(true);
    expect(feed.timeline.earlier).toBe("loading");
    reader.release();
    expect(await feed.loaded()).toBe(true);
    const users = feed.timeline.turns.flatMap((turn) => turn.items.flatMap((item) => (item.type === "user" ? [item.value] : [])));
    expect(users.filter((user) => user.text === "keep going").map((user) => user.id)).toHaveLength(2);
    expect(pending.forPane(key)).toEqual([]);
    feed.stop();
  });
});

describe("a file replaced or cut while the read back runs", () => {
  const session = longRunSession(2_000_000).text;
  const cut = session.indexOf("\n", session.indexOf("\n", session.indexOf("\n") + 1) + 1) + 1;
  const changes = {
    replaced: [coldLines.user("nf-u0", "a new file under the same name", 0), coldLines.agent("nf-a0", "The new file only.", 1)].join("\n") + "\n",
    "cut short": session.slice(0, cut),
  };

  for (const [change, next] of Object.entries(changes)) {
    it(`lands nothing of the old file's read back and settles the first load once, from the reload (${change})`, async () => {
      const reader = new WatchedReader();
      reader.put(claudePath, session, claudePath);
      reader.below = session.length - window;
      const feed = coldFeed(reader);
      feed.start(claudeSession);
      expect(await eventually(() => reader.heldBack > 0 && reader.sink !== null, 5_000), "a read back waits, the file watched").toBe(true);
      const before = ids(feed);
      expect(before.length).toBeGreaterThan(0);
      let answers = 0;
      let loaded: boolean | undefined;
      void feed.loaded().then((value) => {
        answers += 1;
        loaded = value;
      });
      // The file changes; the relay says so; the reload's size is still on its way when the old read back answers.
      reader.holdSizes = true;
      reader.put(claudePath, next, claudePath);
      reader.sink!.reset();
      expect(await eventually(() => reader.sizesHeld > 0, 5_000), "the reload asks the size").toBe(true);
      reader.release();
      await eventually(() => loaded !== undefined, 200);
      expect({ loaded, shown: ids(feed) }).toEqual({ loaded: undefined, shown: before });
      reader.releaseSizes();
      expect(await feed.loaded()).toBe(true);
      expect({ answers, loaded }).toEqual({ answers: 1, loaded: true });
      expect(shape(feed.timeline)).toEqual(shape(whole(next)));
      feed.stop();
    });
  }
});

describe("a follow read that finds the file cut below its cursor while the read back runs", () => {
  it("lands nothing of the old file's read back when both replies come in one batch", async () => {
    const reply = (id: string, text: string): string => coldLines.agent(id, text, 5) + "\n";
    const history = Array.from({ length: 4 }, (_, index) => reply(`history-${index}`, "historical text " + "xy-".repeat(20_000))).join("");
    const original = Buffer.from(history + reply("tail-a", "first tail row") + reply("tail-b", "last tail row"));
    const pushed = Buffer.from(reply("pushed", "g".repeat(256 * 1_024 - Buffer.byteLength(reply("pushed", "")))));
    const replacement = Buffer.from(reply("only-new", "after the cut"));
    let file = original;
    let watched: TranscriptWatchSink | undefined;
    let finishEarlier: (() => void) | undefined;
    let finishFollow: ((value: TranscriptIdentityRead) => void) | undefined;
    let catchingUp = false;
    // The read back's first read is held; once the watch has pushed bytes, so is the follow's read of the rest.
    const reader = Object.assign(new FakeTranscriptReader(), {
      size: async () => file.length,
      async watch(_path: string, _offset: number, sink: TranscriptWatchSink) {
        watched = sink;
        return { close() {} };
      },
      readWithIdentity(_path: string, offset: number, max: number, options?: TranscriptReadOptions): Promise<TranscriptIdentityRead> {
        const from = options?.tail === undefined ? offset : Math.max(0, file.length - options.tail);
        const snapshot = { ino: 41, size: file.length, offset: from, data: file.subarray(from, from + max) };
        if (options?.background === "shown" && finishEarlier === undefined) return new Promise((resolve) => (finishEarlier = () => resolve(snapshot)));
        if (catchingUp && offset === original.length + pushed.length) return new Promise((resolve) => (finishFollow = resolve));
        return Promise.resolve(snapshot);
      },
    });
    reader.setLocated(claudePath);
    const feed = new ChatFeed(reader, { cold: { window: 1_024, chunkBytes: 64 * 1_024, items: 20, turns: 4, readsOnce: true }, pollIntervalMs: 5 });
    const updates: string[][] = [];
    feed.subscribe((update) => void updates.push(update.timeline.turns.flatMap((turn) => turn.items.map((item) => item.value.id))));
    try {
      feed.start(claudeSession);
      expect(await eventually(() => watched !== undefined && finishEarlier !== undefined, 1_000)).toBe(true);
      catchingUp = true;
      file = Buffer.concat([original, pushed, Buffer.from(reply("pending", "queued bytes"))]);
      watched!.grew(original.length, file.length, pushed);
      expect(await eventually(() => finishFollow !== undefined, 1_000)).toBe(true);
      // Cut: the follow's reply has the same inode and a size below its cursor; the read back's reply comes with it.
      file = replacement;
      catchingUp = false;
      const checkpoint = updates.length;
      finishEarlier!();
      finishFollow!({ ino: 41, size: file.length, data: new Uint8Array(0) });
      expect(await feed.loaded()).toBe(true);
      expect(feed.timeline.turns.flatMap((turn) => turn.items.map((item) => item.value.id))).toEqual(["only-new"]);
      expect(updates.slice(checkpoint).some((ids) => ids.some((id) => id.startsWith("history-")))).toBe(false);
    } finally {
      feed.stop();
      catchingUp = false;
      finishEarlier?.();
      finishFollow?.({ ino: 41, size: 0, data: new Uint8Array(0) });
    }
  });
});

describe("a follow read that finds the file shorter than planned, its end still past the cursor", () => {
  for (const outcome of ["a short frame", "a cut above the followed cursor"] as const) {
    it(`keeps the first load's read back running and settles it with its screenful (${outcome})`, async () => {
      const reply = (id: string, text: string): string => coldLines.agent(id, text, 5) + "\n";
      const history = Array.from({ length: 4 }, (_, index) => reply(`history-${index}`, "historical text " + "xy-".repeat(20_000))).join("");
      const original = Buffer.from(history + reply("tail-a", "first tail row") + reply("tail-b", "last tail row"));
      const pushed = Buffer.from(reply("pushed", "g".repeat(256 * 1_024 - Buffer.byteLength(reply("pushed", "")))));
      const first = Buffer.from(reply("after-push", "a complete line in the suffix"));
      const extra = Buffer.from(reply("extra", "more written in the next batch"));
      const planned = original.length + pushed.length + first.length + extra.length;
      const cursor = original.length + pushed.length;
      let file = Buffer.concat([original]);
      let watched: TranscriptWatchSink | undefined;
      let finishEarlier: (() => void) | undefined;
      let finishFollow: ((value: TranscriptIdentityRead) => void) | undefined;
      let catchingUp = false;
      // The read back's first read is held; once the watch has pushed bytes, so is the follow's read from the cursor.
      const reader = Object.assign(new FakeTranscriptReader(), {
        size: async () => file.length,
        async watch(_path: string, _offset: number, sink: TranscriptWatchSink) {
          watched = sink;
          return { close() {} };
        },
        readWithIdentity(_path: string, offset: number, max: number, options?: TranscriptReadOptions): Promise<TranscriptIdentityRead> {
          const from = options?.tail === undefined ? offset : Math.max(0, file.length - options.tail);
          const snapshot = { ino: 41, size: file.length, offset: from, data: file.subarray(from, from + max) };
          if (options?.background === "shown" && finishEarlier === undefined) return new Promise((resolve) => (finishEarlier = () => resolve(snapshot)));
          if (catchingUp && offset === cursor) return new Promise((resolve) => (finishFollow = resolve));
          return Promise.resolve(snapshot);
        },
      });
      reader.setLocated(claudePath);
      const feed = new ChatFeed(reader, { cold: { window: 1_024, chunkBytes: 64 * 1_024, items: 20, turns: 4, readsOnce: true }, pollIntervalMs: 5 });
      const ids = (): string[] => feed.timeline.turns.flatMap((turn) => turn.items.map((item) => item.value.id));
      let loaded = 0;
      try {
        feed.start(claudeSession);
        expect(await eventually(() => watched !== undefined && finishEarlier !== undefined, 1_000)).toBe(true);
        void feed.loaded().then(() => (loaded += 1));
        catchingUp = true;
        file = Buffer.concat([original, pushed, first, extra]);
        watched!.grew(original.length, planned, pushed);
        expect(await eventually(() => finishFollow !== undefined, 1_000)).toBe(true);
        // The reply is shorter than the size the read was planned from, its end past the cursor.
        if (outcome === "a cut above the followed cursor") file = Buffer.concat([original, pushed, first]);
        catchingUp = false;
        finishFollow!({ ino: 41, size: file.length, data: first });
        expect(await eventually(() => ids().includes("after-push"), 1_000)).toBe(true);
        if (outcome === "a short frame") expect(await eventually(() => ids().includes("extra"), 1_000)).toBe(true);
        // Not settled while the read back is out.
        await eventually(() => loaded !== 0, 50);
        expect(loaded).toBe(0);
        finishEarlier!();
        expect(await feed.loaded()).toBe(true);
        expect(loaded).toBe(1);
        await loadAll(feed, 30);
        expect(ids()).toEqual(whole(file.toString()).turns.flatMap((turn) => turn.items.map((item) => item.value.id)));
      } finally {
        feed.stop();
        catchingUp = false;
        finishEarlier?.();
        finishFollow?.({ ino: 41, size: 0, data: new Uint8Array(0) });
      }
    });
  }
});

describe("the read back's bound reached a few bytes past a read, inside a line", () => {
  // Twenty short replies, a subagent's long line and a short one (nothing the chat shows), then the newest reply,
  // read in reads of 4 KiB from a first window of the newest reply and the short line's last 20 bytes: the first
  // read back crosses the short line and ends inside the long one.
  const read = 4_096;
  const reply = (id: string, text: string): string => coldLines.agent(id, text, 5) + "\n";
  const replies = Array.from({ length: 20 }, (_, index) => reply(`older-${index}`, `An older reply ${index} ` + "and so on ".repeat(20)));
  const history = replies.join("");
  const long = sidechainLine("older-long", words(5_600, 7), 2, true) + "\n";
  const short = sidechainLine("older-short", words(1_000, 8), 3, true) + "\n";
  const tail = reply("shown", "The newest reply");
  const window = Buffer.byteLength(tail) + 20;
  const allIds = (file: string): string[] => whole(file).turns.flatMap((turn) => turn.items.map((item) => item.value.id));

  /** A reader that keeps every read before the first window (the read backs'). */
  class CountingReader extends FakeTranscriptReader {
    readonly earlier: { readonly offset: number; readonly maxBytes: number }[] = [];

    constructor(private readonly below: number) {
      super();
    }

    override async read(path: string, offset: number, maxBytes: number): Promise<Uint8Array> {
      if (offset < this.below) this.earlier.push({ offset, maxBytes });
      return super.read(path, offset, maxBytes);
    }
  }

  /** `file` opened with the read back's bound `read + remainder`, until loaded (no look-back: only the read back reads). */
  async function opened(file: string, remainder: number): Promise<{ reader: CountingReader; feed: ChatFeed<TranscriptSessionRef> }> {
    const reader = new CountingReader(Buffer.byteLength(file) - window);
    reader.put(claudePath, file, claudePath);
    const cold = { window, turns: 10, items: 20, chunkBytes: read, readBytes: [read, read] as const, readsOnce: true, readBackBytes: read + remainder };
    const feed = new ChatFeed(reader, { cold, pollIntervalMs: 5, historyCap: 100_000 });
    feed.start(claudeSession);
    expect(await feed.loaded()).toBe(true);
    // Never less than an ordinary read, unless the file's start is nearer.
    for (const request of reader.earlier) expect(request.maxBytes >= read || request.offset === 0, `${request.maxBytes} bytes at ${request.offset}`).toBe(true);
    return { reader, feed };
  }

  /** The sizes of the open's reads back with the bound `read + remainder`; then each Load earlier, to the file's start. */
  async function open(remainder: number): Promise<number[]> {
    const file = history + long + short + tail;
    const { reader, feed } = await opened(file, remainder);
    try {
      const requests = reader.earlier.map((request) => request.maxBytes);
      expect(feed.timeline.earlier, "Load earlier reads on").toBe("available");
      await loadAll(feed, 20);
      expect(feed.timeline.earlier).toBe("none");
      expect(ids(feed), "every message, no gap, no repeat").toEqual(allIds(file));
      return requests;
    } finally {
      feed.stop();
    }
  }

  it("stops after one read when the bound is one byte past it", async () => {
    expect(await open(1)).toEqual([read]);
  });

  it("stops after one read when the bound is a hundred bytes past it", async () => {
    expect(await open(100)).toEqual([read]);
  });

  it("stops after two reads when the bound is one byte less than the long line past the first", async () => {
    // The second read crosses the long line and reaches the replies before it; less than a read is left then.
    expect(Buffer.byteLength(long) - 1).toBeGreaterThan(read);
    expect(await open(Buffer.byteLength(long) - 1)).toEqual([read, read]);
  });

  it("reads on to the file's start when it lies within what is left of the bound, though that is less than a read", async () => {
    // Six replies, then a long line sized so that the first read back's third read ends 1,000 bytes inside the
    // replies: what is left of the bound then is less than a read but reaches the file's start.
    const near = replies.slice(0, 6).join("");
    const nearBytes = Buffer.byteLength(near);
    const overhead = Buffer.byteLength(sidechainLine("older-long", "", 2, true) + "\n");
    const longBytes = 3 * read - 1_000 + 20;
    const longer = sidechainLine("older-long", words(longBytes - overhead, 7), 2, true) + "\n";
    expect(Buffer.byteLength(longer)).toBe(longBytes);
    const file = near + longer + tail;
    const cursor = nearBytes - 1_000;
    expect(cursor).toBeGreaterThan(0);
    // The first whole line after where the third read starts: what is held starts there.
    const heldFrom = near.indexOf("\n", cursor) + 1;
    const { reader, feed } = await opened(file, 2 * read + heldFrom + 50);
    try {
      expect(heldFrom + 50).toBeLessThan(read);
      expect(reader.earlier).toEqual([
        { offset: nearBytes + longBytes - 20 - read, maxBytes: read },
        { offset: nearBytes + longBytes - 20 - 2 * read, maxBytes: read },
        { offset: cursor, maxBytes: read },
        { offset: 0, maxBytes: cursor },
      ]);
      expect(feed.timeline.earlier).toBe("none");
      expect(ids(feed)).toEqual(allIds(file));
    } finally {
      feed.stop();
    }
  });
});
