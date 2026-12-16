// Reads nobody waits on (TranscriptReadOptions.background: a first load's read back, the chips' look-back, every
// read of a chat not on show) go in the machine's lane (main/chat/ssh-reader.ts): relay frames of 512 KB, one in
// flight at a time, the chat on show's before a warming chat's; a read the person waits on, and a pane's screen,
// wait behind one such frame at most; a read in frames whose file was replaced or cut between them is refused (a
// failed read), never two versions of the file joined. Over the far link test/support/cold-link.ts models.

import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

import { BackgroundLane, backgroundFrameBytes, RangeChangedError } from "../src/main/chat/ssh-reader";
import { isBase64Run } from "../src/shared/chat/blobs";
import { ChatFeed, standardColdLoad, type TranscriptFileReader, type TranscriptIdentityRead, type TranscriptReadOptions } from "../src/shared/chat/feed";
import type { TranscriptSessionRef } from "../src/shared/chat/locator";
import { ChatWarmGate, WarmingReader } from "../src/shared/chat/shelf";
import { claudeSession } from "./support/chat-lines";
import { coldPath, coldSession, ColdLink, rereadBytes, runClock, type LinkRead } from "./support/cold-link";
import { longRunGrowth, longRunSession, shownMark } from "./support/long-run";

const frame = 512 * 1_024;
const mebibyte = 1_024 * 1_024;
const longRun = longRunSession(8_000_000).text;

beforeEach(() => {
  vi.useFakeTimers({ toFake: ["setTimeout", "clearTimeout", "setInterval", "clearInterval", "Date"] });
});

afterEach(() => {
  vi.useRealTimers();
});

const coveredBy = (reads: readonly LinkRead[]): number => reads.reduce((total, read) => total + read.covered, 0);

/** A read with identity over `link`'s reader, run to its answer on the fake clock. */
async function readOver(link: ColdLink, offset: number, maxBytes: number, options: TranscriptReadOptions): Promise<TranscriptIdentityRead | null> {
  const reader = link.reader("relay");
  let got: TranscriptIdentityRead | null | undefined;
  void reader.readWithIdentity(coldPath, offset, maxBytes, options).then((read) => (got = read));
  await runClock(() => got !== undefined, 120_000);
  return got!;
}

describe("the machine's lane for reads nobody waits on", () => {
  it("frames of 512 KB", () => {
    expect(backgroundFrameBytes).toBe(frame);
  });

  it("sends one as frames of 512 KB, one in flight at a time, joined into the file's bytes", async () => {
    const link = new ColdLink(coldPath, longRun);
    const from = link.file.length - 4 * mebibyte;
    const got = await readOver(link, from, 4 * mebibyte, { omit: true, background: "shown" });
    const frames = link.readsOf();
    expect(frames).toHaveLength(8);
    for (const read of frames) expect(read.covered).toBe(frame);
    for (let index = 1; index < frames.length; index += 1) expect(frames[index]!.sentAt, `frame ${index} after the one before`).toBeGreaterThanOrEqual(frames[index - 1]!.doneAt);
    expect(got!.size).toBe(link.file.length);
    expect(got!.ino).toBe(link.ino);
    expect(Buffer.from(got!.data).equals(Buffer.from(link.file.subarray(from, from + 4 * mebibyte)))).toBe(true);
  });

  it("stops at the file's end: a short frame is its last", async () => {
    const link = new ColdLink(coldPath, longRun);
    const from = link.file.length - 700 * 1_024;
    const got = await readOver(link, from, 4 * mebibyte, { omit: true, background: "warming" });
    expect(link.readsOf().map((read) => read.covered)).toEqual([frame, 700 * 1_024 - frame]);
    expect(Buffer.from(got!.data).equals(Buffer.from(link.file.subarray(from)))).toBe(true);
  });

  it("keeps the runs the relay left out in file offsets across its frames, every other byte the file's", async () => {
    const link = new ColdLink(coldPath, coldSession());
    const from = Math.max(0, link.file.length - 4 * mebibyte);
    const got = await readOver(link, from, 4 * mebibyte, { omit: true, background: "shown" });
    expect(link.readsOf().length).toBeGreaterThan(1);
    const runs = got!.omitted ?? [];
    expect(runs.length).toBeGreaterThan(0);
    let at = from;
    for (const [offset, length] of runs) {
      expect(offset).toBeGreaterThanOrEqual(at);
      expect(Buffer.from(got!.data.subarray(at - from, offset - from)).equals(Buffer.from(link.file.subarray(at, offset)))).toBe(true);
      expect(isBase64Run(link.file.subarray(offset, offset + length))).toBe(true);
      at = offset + length;
    }
    expect(Buffer.from(got!.data.subarray(at - from)).equals(Buffer.from(link.file.subarray(at, from + got!.data.length)))).toBe(true);
  });

  it("lets a read the person waits on, and a pane's screen, go behind one frame of it at most", async () => {
    const link = new ColdLink(coldPath, longRun);
    const reader = link.reader("relay");
    let warmed = false;
    void reader.readWithIdentity(coldPath, 0, 4 * mebibyte, { omit: true, background: "warming" }).then(() => (warmed = true));
    // The first frame on its way.
    await vi.advanceTimersByTimeAsync(50);
    const sent = Date.now();
    let tail: TranscriptIdentityRead | null | undefined;
    void reader.readWithIdentity(coldPath, 0, frame, { omit: true, tail: frame }).then((read) => (tail = read));
    let screenAt: number | null = null;
    void link.client!.request(JSON.stringify({ id: "pane-read-1", method: "pane.read", params: { pane_id: "w1:p1", lines: 80 } }), 60_000).then(() => (screenAt = Date.now()));
    await runClock(() => tail !== undefined && screenAt !== null, 60_000);
    const tailRead = link.readsOf().find((read) => read.sentAt >= sent && read.offset === link.file.length - frame)!;
    expect(tailRead).toBeDefined();
    const others = link.readsOf().filter((read) => read !== tailRead);
    expect(coveredBy(others.filter((read) => read.doneAt > sent && read.doneAt <= tailRead.doneAt)), "ahead of the read on show").toBeLessThanOrEqual(frame);
    expect(coveredBy(others.filter((read) => read.doneAt > sent && read.doneAt <= screenAt!)), "ahead of the pane's screen").toBeLessThanOrEqual(frame);
    await runClock(() => warmed, 60_000);
    expect(coveredBy(link.readsOf().filter((read) => read !== tailRead))).toBe(4 * mebibyte);
  });

  it("sends the chat on show's frames before a warming chat's, between the warming one's frames", async () => {
    const link = new ColdLink(coldPath, longRun);
    const reader = link.reader("relay");
    let done = 0;
    void reader.readWithIdentity(coldPath, 0, 2 * mebibyte, { omit: true, background: "warming" }).then(() => (done += 1));
    void reader.readWithIdentity(coldPath, 4 * mebibyte, 2 * mebibyte, { omit: true, background: "shown" }).then(() => (done += 1));
    await runClock(() => done === 2, 60_000);
    const order = link.readsOf().map((read) => (read.offset < 4 * mebibyte ? "warming" : "shown"));
    expect(order).toEqual(["warming", "shown", "shown", "shown", "shown", "warming", "warming", "warming"]);
  });

  it("sends a plain read nobody waits on in the lane too, one frame after another", async () => {
    const link = new ColdLink(coldPath, longRun);
    const reader = link.reader("relay");
    let got: Uint8Array | undefined;
    void reader.read(coldPath, 0, 2 * mebibyte, { background: "warming" }).then((bytes) => (got = bytes));
    await runClock(() => got !== undefined, 60_000);
    const frames = link.readsOf();
    expect(frames).toHaveLength(4);
    for (let index = 1; index < frames.length; index += 1) expect(frames[index]!.sentAt).toBeGreaterThanOrEqual(frames[index - 1]!.doneAt);
    expect(Buffer.from(got!).equals(Buffer.from(link.file.subarray(0, 2 * mebibyte)))).toBe(true);
  });
});

describe("the lane's order", () => {
  it("runs one read at a time, the chat on show's waiting ones first, each kind in the order asked", async () => {
    const lane = new BackgroundLane();
    const order: string[] = [];
    let release: () => void = () => undefined;
    const gate = new Promise<void>((resolve) => (release = resolve));
    const first = lane.run("warming", async () => {
      await gate;
      order.push("warming 1");
    });
    const later = [
      lane.run("warming", async () => void order.push("warming 2")),
      lane.run("shown", async () => void order.push("shown 1")),
      lane.run("shown", async () => void order.push("shown 2")),
    ];
    release();
    await Promise.all([first, ...later]);
    expect(order).toEqual(["warming 1", "shown 1", "shown 2", "warming 2"]);
  });
});

describe("a warming chat's reads", () => {
  /** A base reader that records the options each read came with. */
  class Recording implements TranscriptFileReader<TranscriptSessionRef> {
    readonly asked: (TranscriptReadOptions | undefined)[] = [];
    readonly maxBytes: number[] = [];
    async locate(): Promise<string | null> {
      return coldPath;
    }
    async size(): Promise<number> {
      return 0;
    }
    async read(_path: string, _offset: number, maxBytes: number, options?: TranscriptReadOptions): Promise<Uint8Array> {
      this.asked.push(options);
      this.maxBytes.push(maxBytes);
      return new Uint8Array(0);
    }
    async readWithIdentity(_path: string, _offset: number, maxBytes: number, options?: TranscriptReadOptions): Promise<TranscriptIdentityRead | null> {
      this.asked.push(options);
      this.maxBytes.push(maxBytes);
      return { size: 0, ino: 1, data: new Uint8Array(0) };
    }
  }

  it("go as reads nobody waits on while it warms, and as the feed asks them once on show", async () => {
    const base = new Recording();
    const reader = new WarmingReader<TranscriptSessionRef>(base, "far", new ChatWarmGate(), true);
    await reader.readWithIdentity!(coldPath, 0, 10, { omit: true, tail: 10 });
    await reader.read(coldPath, 0, 10);
    reader.warming = false;
    await reader.readWithIdentity!(coldPath, 0, 10, { omit: true });
    await reader.readWithIdentity!(coldPath, 0, 10, { omit: true, background: "shown" });
    await reader.read(coldPath, 0, 10);
    expect(base.asked).toEqual([{ omit: true, tail: 10, background: "warming" }, { background: "warming" }, { omit: true }, { omit: true, background: "shown" }, undefined]);
  });

  it("caps the initial omit tail to 512 KB while warming and leaves the 1.5 MiB tail unchanged once on show", async () => {
    const base = new Recording();
    const reader = new WarmingReader<TranscriptSessionRef>(base, "far", new ChatWarmGate(), true);
    const largeTail = standardColdLoad.omitWindow!;
    await reader.readWithIdentity!(coldPath, 0, largeTail, { omit: true, tail: largeTail, plainTail: frame });
    reader.warming = false;
    await reader.readWithIdentity!(coldPath, 0, largeTail, { omit: true, tail: largeTail, plainTail: frame });
    expect(base.maxBytes).toEqual([frame, largeTail]);
    expect(base.asked).toEqual([
      { omit: true, tail: frame, plainTail: frame, background: "warming" },
      { omit: true, tail: largeTail, plainTail: frame },
    ]);
  });

  it("consumes the capped 512 KB warming tail directly without re-reading", async () => {
    const link = new ColdLink(coldPath, longRun);
    const reader = new WarmingReader<TranscriptSessionRef>(link.reader("relay"), "far", new ChatWarmGate(), true);
    const feed = new ChatFeed<TranscriptSessionRef>(reader, { cold: standardColdLoad });
    feed.start(claudeSession);
    let loaded: boolean | null = null;
    void feed.loaded().then((ok) => (loaded = ok));
    await runClock(() => loaded !== null, 120_000);
    expect(loaded).toBe(true);
    expect(feed.state.status).toBe("live");
    feed.stop();
    const reads = link.readsOf().filter((read) => read.covered > 0);
    expect(reads.length).toBeGreaterThan(0);
    for (const read of reads) expect(read.covered).toBeLessThanOrEqual(frame);
    expect(rereadBytes(reads)).toBe(0);
  });
});

describe("the chat on show's reads", () => {
  it("asks its screenful's read back and its chips' look-back as reads nobody waits on, its first read and its follow as reads it waits on", async () => {
    const link = new ColdLink(coldPath, longRun);
    const base = link.reader("relay");
    const asked: { readonly how: string; readonly offset: number; readonly options: TranscriptReadOptions | undefined }[] = [];
    const reader: TranscriptFileReader<TranscriptSessionRef> & { readWithIdentity: typeof base.readWithIdentity } = {
      locate: (session) => base.locate(session),
      size: (path) => base.size(path),
      read: (path, offset, maxBytes, options) => {
        asked.push({ how: "read", offset, options });
        return base.read(path, offset, maxBytes, options);
      },
      readWithIdentity: (path, offset, maxBytes, options) => {
        asked.push({ how: "identity", offset, options });
        return base.readWithIdentity(path, offset, maxBytes, options);
      },
    };
    const opened = link.file.length;
    const window = standardColdLoad.window;
    // Use a 512 KiB omitWindow here so longRun requires a screenful read-back and exercises background: "shown".
    const feed = new ChatFeed<TranscriptSessionRef>(reader, {
      cold: { ...standardColdLoad, omitWindow: window },
      lookBack: { wants: () => true, line: () => undefined },
    });
    let loaded = false;
    void feed.loaded().then(() => (loaded = true));
    feed.start(claudeSession);
    await runClock(() => loaded, 60_000);
    link.append(longRunGrowth(0));
    await runClock(() => shownMark(feed.timeline) === 0 && asked.some((read) => read.how === "read"), 60_000);
    feed.stop();
    // The first read: the tail, waited on.
    expect(asked[0]).toEqual({ how: "identity", offset: 0, options: { omit: true, tail: window, plainTail: window } });
    const before = asked.slice(1).filter((read) => read.offset < opened - window);
    const readBack = before.filter((read) => read.how === "identity");
    const lookBack = before.filter((read) => read.how === "read");
    expect(readBack.length).toBeGreaterThan(0);
    for (const read of readBack) expect(read.options).toEqual({ omit: true, earlier: true, background: "shown" });
    expect(lookBack.length).toBeGreaterThan(0);
    for (const read of lookBack) expect(read.options).toEqual({ background: "shown" });
    // What is new is read as asked, waited on.
    for (const read of asked.filter((one) => one.offset >= opened)) expect(read.options?.background).toBeUndefined();
  });
});

describe("a read in frames of a file that changes between them", () => {
  type Answer = { readonly data: Uint8Array; readonly size: number | null } | { readonly error: unknown };

  /** A 2-frame read nobody waits on from 0 over either path, the file changed by `change` while its first frame is out. */
  async function readAcross(path: "identity" | "plain", link: ColdLink, change: () => void): Promise<Answer> {
    const reader = link.reader("relay");
    let answer: Answer | undefined;
    const asked =
      path === "identity"
        ? reader.readWithIdentity(coldPath, 0, 2 * frame, { background: "shown" }).then((read) => ({ data: read!.data, size: read!.size }))
        : reader.read(coldPath, 0, 2 * frame, { background: "warming" }).then((data) => ({ data, size: null }));
    void asked.then(
      (value) => (answer = value),
      (error: unknown) => (answer = { error }),
    );
    // The first frame is read on the far machine as it is asked; the second after its reply.
    await vi.advanceTimersByTimeAsync(10);
    change();
    await runClock(() => answer !== undefined, 60_000);
    return answer!;
  }

  for (const path of ["identity", "plain"] as const) {
    it(`refuses one whose file was cut short into a frame already read (${path})`, async () => {
      const link = new ColdLink(coldPath, new Uint8Array(2 * frame).fill(0x61));
      const answer = await readAcross(path, link, () => {
        link.file = link.file.subarray(0, 25);
      });
      expect("error" in answer && answer.error instanceof RangeChangedError).toBe(true);
    });

    it(`refuses one whose file was replaced (another inode) (${path})`, async () => {
      const link = new ColdLink(coldPath, new Uint8Array(2 * frame).fill(0x61));
      const answer = await readAcross(path, link, () => {
        link.file = new Uint8Array(2 * frame).fill(0x62);
        link.ino += 1;
      });
      expect("error" in answer && answer.error instanceof RangeChangedError).toBe(true);
    });

    it(`joins one across an append, with exactly the bytes read (${path})`, async () => {
      const link = new ColdLink(coldPath, new Uint8Array(frame + frame / 2).fill(0x61));
      const more = new Uint8Array(frame / 4).fill(0x62);
      const answer = await readAcross(path, link, () => link.append(more));
      expect("data" in answer).toBe(true);
      if (!("data" in answer)) return;
      expect(Buffer.from(answer.data).equals(Buffer.from(link.file))).toBe(true);
      if (path === "identity") expect(answer.size).toBe(link.file.length);
    });

    it(`joins one whose last frame is short at the file's end (${path})`, async () => {
      const link = new ColdLink(coldPath, new Uint8Array(frame + 100).fill(0x61));
      const answer = await readAcross(path, link, () => undefined);
      expect("data" in answer && answer.data.length).toBe(frame + 100);
    });
  }
});
