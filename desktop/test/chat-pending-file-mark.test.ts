// A Send's bubble keeps where the file the followed chat was read from ended at the press (the timeline's rowFile),
// as the phone keeps `fileAtSend`. A message of yours whose line starts before that end, in that same file (path
// and inode) not cut since, was there before the press: it never settles the bubble, whatever its time. An empty
// tail at the send gives no anchor, so an identical earlier message of yours inside the clock's slack settled the
// new bubble though the new copy never came. A bubble brought back after a relaunch keeps no mark: today's rule
// decides for it (its saved anchor and the slack). The mark also carries the follow's reset count: a file cut,
// replaced or read again from its start since the press says nothing by its old end. Claude Code's Sends only:
// every other agent's settles by the baseline and the slack. Invented texts; no Herdr.

import { describe, expect, it } from "vitest";

import { ChatFeed, type TranscriptIdentityRead } from "../src/shared/chat/feed";
import { PendingMessages } from "../src/shared/chat/pending";
import { emptyTimeline, makeTurn, userMessage, type ChatItem, type ChatRowFile, type ChatTimeline } from "../src/shared/chat/model";
import { claudePath, claudeSession, codexPath, FakeTranscriptReader, reply as linesReply, user as linesUser } from "./support/chat-lines";
import { makeSessionRef } from "../src/shared/chat/locator";

const key = "fixture/pane";
/** Waits (real time, the feed polling every 5 ms) until `done`, at most 2 s. */
async function waitFor(done: () => boolean): Promise<void> {
  const end = Date.now() + 2_000;
  while (!done() && Date.now() < end) await new Promise((resolve) => setTimeout(resolve, 5));
}
const scope = { terminalID: "term", session: "session" };
const now = 1_800_000_000_000;
const user = (id: string, text: string, time: number | null): ChatItem => ({ type: "user", value: userMessage(id, text, time) });
const file = (end: number, starts: Record<string, number>, inode = 41, path = "/fixture/projects/s.jsonl", resets = 1): ChatRowFile => ({ path, inode, end, starts, resets });
const tl = (rowFile: ChatRowFile | null, ...items: ChatItem[]): ChatTimeline => ({
  ...emptyTimeline,
  turns: items.map((item, index) => makeTurn(`t${index}`, { items: [item], isFinished: true, startedAt: item.value.time ?? null })),
  ...(rowFile === null ? {} : { rowFile }),
});

/** A store following the pane's live chat (empty on show, the file read to 1000) when "yes" is sent. */
function sentYes() {
  const store = new PendingMessages();
  store.reconcile(new Map([[key, scope]]), () => true);
  store.observe(key, tl(file(1_000, {})));
  const id = store.add(key, "yes", now, scope, false, "claude");
  store.delivered(id);
  return { store, id };
}

/** Your earlier "yes", a minute before the send by the transcript's clock (inside the slack), its line at 400. */
const earlier = user("older-yes", "yes", now / 1_000 - 60);

describe("an older identical message never settles a new bubble", () => {
  it("the earlier copy shows later (history loaded), its line before the end at the send: the bubble waits", () => {
    const { store } = sentYes();
    store.observe(key, tl(file(1_000, { "older-yes": 400 }), earlier));
    expect(store.forPane(key)).toHaveLength(1);
  });

  it("the new copy, written after the send, settles it, the earlier one left as history", () => {
    const { store, id } = sentYes();
    store.observe(key, tl(file(1_000, { "older-yes": 400 }), earlier));
    expect(store.wasSettled(id)).toBe(false);
    store.observe(key, tl(file(1_300, { "older-yes": 400, "new-yes": 1_000 }), earlier, user("new-yes", "yes", now / 1_000 + 1)));
    expect(store.forPane(key)).toEqual([]);
    expect(store.wasSettled(id)).toBe(true);
  });

  it("a joined message (Claude's queue after an Esc) whose line is older is not taken either", () => {
    const store = new PendingMessages();
    store.reconcile(new Map([[key, scope]]), () => true);
    store.observe(key, tl(file(1_000, {})));
    for (const text of ["first part", "second part"]) store.delivered(store.add(key, text, now, scope, false, "claude"));
    store.observe(key, tl(file(1_000, { joined: 300 }), user("joined", "first part second part", now / 1_000 - 30)));
    expect(store.forPane(key)).toHaveLength(2);
  });
});

describe("when the mark is not known, today's rule decides", () => {
  it("another file (another inode) on show: the mark says nothing, the earlier copy inside the slack settles it as before", () => {
    const { store } = sentYes();
    store.observe(key, tl(file(1_000, { "older-yes": 400 }, 99), earlier));
    expect(store.forPane(key)).toEqual([]);
  });

  it("the file cut since (shorter than at the send): the mark says nothing", () => {
    const { store } = sentYes();
    store.observe(key, tl(file(600, { "older-yes": 400 }), earlier));
    expect(store.forPane(key)).toEqual([]);
  });

  it("the follow reset since the send (same path, inode and a longer end): the mark says nothing", () => {
    const { store } = sentYes();
    store.observe(key, tl(file(1_400, { "older-yes": 400 }, 41, "/fixture/projects/s.jsonl", 2), earlier));
    expect(store.forPane(key)).toEqual([]);
  });

  it("no reset since the send: the same rows still wait for the later copy", () => {
    const { store } = sentYes();
    store.observe(key, tl(file(1_400, { "older-yes": 400 }, 41, "/fixture/projects/s.jsonl", 1), earlier));
    expect(store.forPane(key)).toHaveLength(1);
  });

  it("no rowFile at the send (a store laid out in pages): as before", () => {
    const store = new PendingMessages();
    store.reconcile(new Map([[key, scope]]), () => true);
    store.observe(key, tl(null));
    store.delivered(store.add(key, "yes", now, scope, false, "claude"));
    store.observe(key, tl(file(1_000, { "older-yes": 400 }), earlier));
    expect(store.forPane(key)).toEqual([]);
  });

  it("a bubble brought back after a relaunch keeps no mark: its saved anchor and the slack decide, as before", () => {
    const store = new PendingMessages();
    store.reconcile(new Map([[key, scope]]), () => true);
    store.restore(
      [{ id: "kept-1", hostId: "fixture", paneId: "pane", text: "yes", terminalID: "term", session: "session", sentAt: now, outcome: "taken", history: { anchor: null } }],
      now + 1_000,
    );
    expect(store.forPane(key)).toHaveLength(1);
    store.observe(key, tl(file(1_000, { "older-yes": 400 }), earlier));
    expect(store.forPane(key)).toEqual([]);
  });
});

describe("the mark is for Claude Code's Sends only", () => {
  it("a Codex Send with an identical older row inside the slack: settled by the baseline and the slack, as before", () => {
    const store = new PendingMessages();
    store.reconcile(new Map([[key, scope]]), () => true);
    store.observe(key, tl(file(1_000, {})));
    const id = store.add(key, "yes", now, scope, false, "codex");
    store.delivered(id);
    store.observe(key, tl(file(1_000, { "older-yes": 400 }), earlier));
    expect(store.forPane(key)).toEqual([]);
  });

  it("the same rows after a Claude Code Send: the bubble waits for the later copy", () => {
    const { store } = sentYes();
    store.observe(key, tl(file(1_000, { "older-yes": 400 }), earlier));
    expect(store.forPane(key)).toHaveLength(1);
  });
});

describe("the feed's timeline says where your rows' lines start", () => {
  /** The fake machine with the read that also gives the file's inode (the relay's). */
  class IdentityReader extends FakeTranscriptReader {
    ino = 41;
    async readWithIdentity(path: string, offset: number, maxBytes: number): Promise<TranscriptIdentityRead | null> {
      return { size: await this.size(path), ino: this.ino, data: await this.read(path, offset, maxBytes) };
    }
  }

  it("its path, inode, the end read, and each message of yours by the byte its line starts at", async () => {
    const first = `${linesUser("an earlier message", "u-1", 1)}\n`;
    const answer = `${linesReply("Done.", "a-1", 2, true)}\n`;
    const second = `${linesUser("yes", "u-2", 3)}\n`;
    const reader = new IdentityReader();
    reader.put(claudePath, first + answer + second, claudePath);
    const feed = new ChatFeed(reader, { pollIntervalMs: 1_000 });
    try {
      feed.start(claudeSession);
      expect(await feed.loaded()).toBe(true);
      const bytes = (text: string): number => new TextEncoder().encode(text).length;
      expect(feed.timeline.rowFile).toEqual({ path: claudePath, inode: 41, end: bytes(first + answer + second), starts: { "u-1": 0, "u-2": bytes(first + answer) }, resets: expect.any(Number) });
    } finally {
      feed.stop();
    }
  });

  it("a reader that gives no inode: no rowFile (a path alone is no identity)", async () => {
    const reader = new FakeTranscriptReader();
    reader.put(claudePath, `${linesUser("yes", "u-1", 1)}\n`, claudePath);
    const feed = new ChatFeed(reader, { pollIntervalMs: 1_000 });
    try {
      feed.start(claudeSession);
      expect(await feed.loaded()).toBe(true);
      expect(feed.timeline.rowFile).toBeUndefined();
    } finally {
      feed.stop();
    }
  });

  it("another agent's transcript (Codex) read with its inode: no rowFile", async () => {
    const id = "019a3c2e-7d41-7b20-9f3e-2c1d0e9f8a7b";
    const lines = [
      { type: "session_meta", timestamp: "2026-11-02T05:00:00.000Z", payload: { id, cwd: "/Users/fixture/proj" } },
      { type: "response_item", timestamp: "2026-11-02T05:00:01.000Z", payload: { type: "message", role: "user", content: [{ type: "input_text", text: "yes" }] } },
    ];
    const reader = new IdentityReader();
    reader.put(codexPath, lines.map((line) => JSON.stringify(line)).join("\n") + "\n", codexPath);
    const feed = new ChatFeed(reader, { pollIntervalMs: 1_000 });
    try {
      feed.start(makeSessionRef("codex", { kind: "id", id })!);
      expect(await feed.loaded()).toBe(true);
      expect(feed.timeline.turns.length).toBeGreaterThan(0);
      expect(feed.timeline.rowFile).toBeUndefined();
    } finally {
      feed.stop();
    }
  });

  it("Send, the file cut, then grown past the old end with the real message near its start: the bubble settles", async () => {
    const base = Date.parse("2026-11-02T05:00:00.000Z");
    const older = `${linesUser("yes", "u-1", 1)}\n${linesReply("Done.", "a-1", 2, true)}\n`;
    const reader = new IdentityReader();
    reader.put(claudePath, older, claudePath);
    const feed = new ChatFeed(reader, { pollIntervalMs: 5 });
    try {
      feed.start(claudeSession);
      expect(await feed.loaded()).toBe(true);
      const store = new PendingMessages();
      store.reconcile(new Map([[key, scope]]), () => true);
      store.observe(key, feed.timeline);
      const id = store.add(key, "yes", base + 30_000, scope, false, "claude");
      store.delivered(id);
      const atSend = feed.timeline.rowFile!;
      // Cut to nothing: no row of it shows, and the reset count moves all the same.
      reader.put(claudePath, "", claudePath);
      await waitFor(() => (feed.timeline.rowFile?.resets ?? atSend.resets) !== atSend.resets || feed.timeline.turns.length === 0);
      const answer = `${linesReply("A long answer. ".repeat(40), "a-9", 32, true)}\n`;
      reader.put(claudePath, `${linesUser("yes", "u-9", 31)}\n${answer}`, claudePath);
      await waitFor(() => feed.timeline.rowFile?.starts["u-9"] !== undefined);
      const now = feed.timeline.rowFile!;
      expect(now.end).toBeGreaterThan(atSend.end);
      expect(now.starts["u-9"]).toBeLessThan(atSend.end);
      expect(now.resets).not.toBe(atSend.resets);
      store.observe(key, feed.timeline);
      expect(store.wasSettled(id)).toBe(true);
    } finally {
      feed.stop();
    }
  });
});
