// The launch cache on show while a cold first load reads its history back. The window shows the cache and nothing
// else until it hands over to the live read, whole: once the live read holds the cache's oldest row (proved by its
// words and time, not its id alone); when it holds none of the cache's rows, once the load's first read and the rows
// its read back brought are as many (new rows the follow brings never count, nor a subagent's, which the cache never
// keeps); or once the read back stops (its byte bound, the file's start). No timeline the window takes holds cached
// and live rows together, and no row on show disappears, through a hide and show too.

import { afterEach, describe, expect, it, vi } from "vitest";
import { ChatService, holdsCache, type ChatShelfOptions } from "../src/main/chat/service";
import { cachedChat as savedChat } from "../src/main/launch-cache";
import { cacheKeeps, cachedRows, cachedRowsMissing, sameRow, savedTextBytes } from "../src/shared/chat/cache-cover";
import { ChatFeed, standardColdLoad, type ChatFeedUpdate } from "../src/shared/chat/feed";
import type { ChatItem, ChatTimeline } from "../src/shared/chat/model";
import type { ChatUpdateEvent } from "../src/shared/ipc-contract";
import { claudePath, claudeSession, codexPath, FakeTranscriptReader, loadAll, whole } from "./support/chat-lines";
import { cachedChat, coldHost, coldHosts, coldLines, coldPane, coldPath, ColdLink, runClock } from "./support/cold-link";
import { codexLongRun, codexLongRunID, sidechainRun } from "./support/long-run";

const frame = 512 * 1_024;
const mebibyte = 1_024 * 1_024;
const line = (text: string): string => text + "\n";
const cold = { window: frame, turns: 50, items: 120, chunkBytes: frame, readsOnce: true };
const reply = (id: string, text: string): string => line(coldLines.agent(id, text, 5));
const rows = (timeline: ChatTimeline): ChatItem[] => timeline.turns.flatMap((turn) => turn.items);
const ids = (timeline: ChatTimeline): string[] => rows(timeline).map((item) => item.value.id);
const words = (timeline: ChatTimeline): string[] => rows(timeline).flatMap((item) => (item.type === "agentText" ? [item.value.markdown] : []));
const bytesOf = (text: string): number => Buffer.byteLength(text);

/** Four long replies of history, then two short ones at the end (the cached chat holds all six). */
const history = Array.from({ length: 4 }, (_, index) => reply(`history-${index}`, `history ${index} ` + "w-".repeat(30_000))).join("");
const tail = reply("tail-a", "original tail first") + reply("tail-b", "original tail second");
const content = history + tail;
const grown = Array.from({ length: 10 }, (_, index) => reply(`grown-${index}`, `new reply ${index}`)).join("");
const grownIds = Array.from({ length: 10 }, (_, index) => `grown-${index}`);
/** A subagent started in the background: a row the launch cache never saves. */
const subagent = line(
  coldLines.toolUse("subagent", "toolu_fixture", "Agent", '{"description":"Summarize these notes","prompt":"Read the example","subagent_type":"Explore","run_in_background":true}', 3),
);

interface Open {
  readonly cache: ChatTimeline;
  readonly link: ColdLink;
  readonly service: ChatService;
  readonly owner: { readonly id: number; isDestroyed(): boolean; send(channel: string, update: ChatUpdateEvent): void };
  readonly updates: ChatUpdateEvent[];
  /** Every update a feed of the service's sent it (what the live read held, whether the window took it or not). */
  readonly feedUpdates: ChatFeedUpdate[];
  answer(): void;
  held(): boolean;
  release(): void;
  close(): void;
}

/**
 * A window on `coldPane` with `cache` on show (the launch cache), its live read of `file` over the relay with a
 * first read of `window` bytes (the newest replies only) and its first read back held until `release`.
 */
function cachedOpen(options: {
  readonly cache: ChatTimeline;
  readonly file: string;
  readonly window?: number;
  readonly items: number;
  readonly chunkBytes?: number;
  readonly codex?: boolean;
  readonly hold?: boolean;
  readonly cold?: object;
  readonly shelf?: ChatShelfOptions;
}): Open {
  const link = new ColdLink(options.codex === true ? codexPath : coldPath, options.file);
  let answered = false;
  const reader = link.reader("relay");
  const identity = reader.readWithIdentity.bind(reader);
  let release: (() => void) | undefined;
  reader.readWithIdentity = async (path, offset, size, readOptions) => {
    const read = await identity(path, offset, size, readOptions);
    if (options.hold !== false && readOptions?.background === "shown" && release === undefined) await new Promise<void>((resolve) => (release = resolve));
    return read;
  };
  const hosts = coldHosts(reader, () => answered);
  if (options.codex === true) {
    const agent = hosts.agent.bind(hosts);
    const pane = hosts.pane.bind(hosts);
    hosts.agent = (host, id) => {
      const info = agent(host, id);
      return info === null ? null : { ...info, agent: "codex", agentSession: { source: "herdr:codex", agent: "codex", kind: "id", value: codexLongRunID } };
    };
    hosts.pane = (host, id) => {
      const info = pane(host, id);
      return info === null ? null : { ...info, agent: "codex" };
    };
  }
  const coldLoad = options.cold ?? { ...cold, window: options.window ?? 1_024, items: options.items, chunkBytes: options.chunkBytes ?? cold.chunkBytes };
  const service = new ChatService(hosts, "chat", { cold: coldLoad as typeof standardColdLoad }, {}, options.shelf);
  service.useLaunchCache({ chat: () => options.cache, catchingUp: () => !answered, noteChat: () => undefined });
  // What each feed sends the service, seen on the way.
  const feedUpdates: ChatFeedUpdate[] = [];
  const subscribe = ChatFeed.prototype.subscribe;
  const spy = vi.spyOn(ChatFeed.prototype, "subscribe").mockImplementation(function (this: ChatFeed, listener: (update: ChatFeedUpdate) => void) {
    return subscribe.call(this, (update) => {
      feedUpdates.push(update);
      listener(update);
    });
  });
  const updates: ChatUpdateEvent[] = [];
  const owner = { id: 1, isDestroyed: () => false, send: (_channel: string, update: ChatUpdateEvent) => void updates.push(update) };
  service.open(owner, coldHost, coldPane);
  return {
    cache: options.cache,
    link,
    service,
    owner,
    updates,
    feedUpdates,
    answer: () => {
      answered = true;
      service.refresh();
    },
    held: () => release !== undefined,
    release: () => release?.(),
    close: () => {
      release?.();
      service.closeAll();
      link.client?.close();
      spy.mockRestore();
    },
  };
}

/** Each update the window took keeps every row the one before it showed (rows only ever join). */
function keepsEveryRow(updates: readonly ChatUpdateEvent[]): void {
  for (let index = 1; index < updates.length; index += 1) {
    const now = new Set(ids(updates[index]!.timeline));
    for (const id of ids(updates[index - 1]!.timeline)) expect(now.has(id), `${id} went at update ${index}`).toBe(true);
  }
}

/** While the cache shows, the window takes the cache's rows and nothing else. */
function cacheAloneWhileCatchingUp(open: Open): void {
  for (const update of open.updates.filter((one) => one.catchingUp === true)) expect(ids(update.timeline)).toEqual(ids(open.cache));
}

const handover = (open: Open): ChatUpdateEvent | undefined => open.updates.find((update) => update.catchingUp !== true);
const settled = (open: Open) => (): boolean => open.updates.at(-1)?.catchingUp !== true && open.updates.at(-1)?.timeline.earlier !== "loading";

describe("the launch cache while the read back brings its history", () => {
  afterEach(() => vi.useRealTimers());

  it("keeps every cached row on show when new rows arrive during a held read back, and hands over with them all", async () => {
    vi.useFakeTimers();
    const open = cachedOpen({ cache: cachedChat(content), file: content, items: 120 });
    const oldest = ids(open.cache)[0]!;
    try {
      expect(open.updates.at(-1)?.catchingUp).toBe(true);
      open.answer();
      await runClock(open.held, 10_000);
      expect(open.held()).toBe(true);
      open.link.append(grown);
      // The follow reads the new rows; the window still shows the cache alone.
      await runClock(() => false, 3_000);
      expect(handover(open)).toBeUndefined();
      cacheAloneWhileCatchingUp(open);
      open.release();
      await runClock(settled(open), 10_000);
      const first = handover(open)!;
      expect(ids(first.timeline)).toContain(oldest);
      expect(ids(first.timeline)).toEqual([...ids(open.cache), ...grownIds]);
      keepsEveryRow(open.updates);
    } finally {
      open.close();
    }
  });

  it("reads the cached history back when new rows bring the count to a screenful, and never drops it meanwhile", async () => {
    vi.useFakeTimers();
    // A screenful of 8 items: the two newest cached rows and ten new ones are 12. Reads back of 64 KB: about one
    // reply of history each.
    const open = cachedOpen({ cache: cachedChat(content), file: content, items: 8, chunkBytes: 64 * 1_024 });
    const oldest = ids(open.cache)[0]!;
    try {
      open.answer();
      await runClock(open.held, 10_000);
      open.link.append(grown);
      await runClock(() => false, 3_000);
      open.release();
      await runClock(settled(open), 10_000);
      const last = open.updates.at(-1)!;
      expect(last.timeline.earlier).not.toBe("loading");
      expect(ids(last.timeline)).toEqual([...ids(open.cache), ...grownIds]);
      // Every update the window took after the cache shows the cached history.
      const after = open.updates.filter((update) => update.catchingUp !== true);
      expect(after.length).toBeGreaterThan(0);
      for (const update of after) expect(ids(update.timeline)).toContain(oldest);
    } finally {
      open.close();
    }
  });

  it("loses no row on show through a hide and show while the read back is held and new lines have come", async () => {
    vi.useFakeTimers();
    const open = cachedOpen({ cache: savedChat(whole(content))!, file: content, items: 120, chunkBytes: 64 * 1_024 });
    try {
      open.answer();
      await runClock(open.held, 10_000);
      open.link.append(reply("new-live", "new live reply"));
      await runClock(() => false, 3_000);
      const before = ids(open.updates.at(-1)!.timeline);
      open.service.setPaused(open.owner, true);
      open.service.setPaused(open.owner, false);
      expect(ids(open.updates.at(-1)!.timeline)).toEqual(before);
      open.release();
      await runClock(settled(open), 10_000);
      expect(ids(open.updates.at(-1)!.timeline)).toEqual([...ids(open.cache), "new-live"]);
      cacheAloneWhileCatchingUp(open);
      keepsEveryRow(open.updates);
    } finally {
      open.close();
    }
  });

  it("hands over once the cache's oldest row is held when the live read starts with a subagent row the cache never saved", async () => {
    vi.useFakeTimers();
    const file = history + subagent + tail;
    const open = cachedOpen({ cache: savedChat(whole(file))!, file, window: bytesOf(subagent + tail) + 12, items: 120, chunkBytes: 64 * 1_024 });
    try {
      expect(rows(whole(file)).some((item) => item.type === "agents")).toBe(true);
      expect(rows(open.cache).some((item) => item.type === "agents")).toBe(false);
      open.answer();
      await runClock(open.held, 10_000);
      open.link.append(reply("new-live", "new live reply"));
      await runClock(() => false, 3_000);
      expect(handover(open)).toBeUndefined();
      open.release();
      await runClock(settled(open), 10_000);
      const first = handover(open)!;
      expect(ids(first.timeline)[0]).toBe("history-0");
      expect(ids(first.timeline)).toContain("new-live");
      expect(ids(open.updates.at(-1)!.timeline)).toEqual(ids(whole(file + reply("new-live", "new live reply"))));
      cacheAloneWhileCatchingUp(open);
      keepsEveryRow(open.updates);
    } finally {
      open.close();
    }
  });

  it("does not hand over early when a subagent row the cache never saved makes up the screenful count", async () => {
    vi.useFakeTimers();
    const oldest = reply("visible-before", "original history " + "ab-".repeat(23_000));
    const current = subagent + Array.from({ length: 19 }, (_, index) => reply(`kept-${index}`, `previous reply ${index}`)).join("");
    const open = cachedOpen({ cache: savedChat(whole(oldest + current))!, file: oldest + current, window: bytesOf(current) + 12, items: 20, chunkBytes: 64 * 1_024 });
    try {
      expect(rows(open.cache)).toHaveLength(20);
      open.answer();
      await runClock(() => open.held() || handover(open) !== undefined, 10_000);
      expect(ids(open.updates.at(-1)!.timeline)).toContain("visible-before");
      open.release();
      await runClock(settled(open), 10_000);
      expect(ids(handover(open)!.timeline)[0]).toBe("visible-before");
      keepsEveryRow(open.updates);
    } finally {
      open.close();
    }
  });

  it("never confirms a timeline of two files when a file with the same header reuses the cache's ids with other words", async () => {
    vi.useFakeTimers();
    const seed = codexLongRun(1).text;
    const header = seed.slice(0, seed.indexOf("\n") + 1);
    const record = (ordinal: number, text: string, timestamp: string): string =>
      line(JSON.stringify({ type: "response_item", ordinal, timestamp, payload: { type: "message", role: "assistant", content: [{ type: "output_text", text }] } }));
    const was = (ordinal: number, text: string): string => record(ordinal, text, "2026-11-01T00:00:00Z");
    const now = (ordinal: number, text: string): string => record(ordinal, text, "2026-11-02T00:00:00Z");
    const oldText = header + was(1, "only in the old file " + "o-".repeat(35_000)) + was(2, "old reply two") + was(3, "old reply three");
    const newTail = now(2, "replacement two") + now(3, "replacement three") + now(4, "replacement four");
    const newText = header + now(1, "only in the new file " + "n-".repeat(35_000)) + newTail;
    const cache = savedChat(whole(oldText, "codex"))!;
    const open = cachedOpen({ cache, file: newText, window: bytesOf(newTail) + 12, items: 120, chunkBytes: 64 * 1_024, codex: true });
    try {
      // The new file reuses the cache's ids.
      expect(ids(whole(newText, "codex")).slice(1, 3)).toEqual(ids(cache).slice(1, 3));
      open.answer();
      await runClock(open.held, 10_000);
      expect(open.held()).toBe(true);
      open.release();
      await runClock(settled(open), 10_000);
      for (const update of open.updates.filter((one) => one.catchingUp !== true)) {
        const shown = words(update.timeline).join("\n");
        expect(shown.includes("old reply") || shown.includes("only in the old file")).toBe(false);
      }
      expect(words(open.updates.at(-1)!.timeline).map((text) => text.slice(0, 20))).toEqual([
        "only in the new file",
        "replacement two",
        "replacement three",
        "replacement four",
      ]);
    } finally {
      open.close();
    }
  });

  it("hands over at the read back's byte bound when the cache's oldest row lies further back, Load earlier reaching it", async () => {
    vi.useFakeTimers();
    const old = reply("cached-oldest", "earlier visible row");
    const file = old + sidechainRun(18 * mebibyte) + tail;
    const open = cachedOpen({ cache: savedChat(whole(old + tail))!, file, items: 120, hold: false, cold: standardColdLoad });
    try {
      open.answer();
      await runClock(settled(open), 120_000);
      const last = open.updates.at(-1)!;
      expect(last.catchingUp).toBeUndefined();
      expect(last.timeline.earlier).toBe("available");
      expect(ids(last.timeline)).not.toContain("cached-oldest");
      expect(ids(last.timeline).slice(-2)).toEqual(["tail-a", "tail-b"]);
    } finally {
      open.close();
    }
  });
});

/** Two cached rows, the oldest lines of the file; the live read's first read holds none of them. */
const savedRows = reply("saved-a", "first saved row") + reply("saved-b", "second saved row");
const firstLive = reply("first-live", "first live row");
const liveIds = (update: ChatFeedUpdate | undefined): string[] => (update === undefined ? [] : ids(update.timeline));

describe("the launch cache when the live read's first read holds none of its rows", () => {
  afterEach(() => vi.useRealTimers());

  /**
   * The cache's rows, a subagent's own lines (nothing the chat shows), then `tail`: opened with a first read of the
   * tail alone and the first read back held; `appended` written once that read back waits, and read by the follow.
   */
  async function heldWithNewRows(options: { readonly gap: number; readonly tail: string; readonly items: number; readonly appended: string; readonly shelf?: ChatShelfOptions }): Promise<Open> {
    const file = savedRows + sidechainRun(options.gap) + options.tail;
    const open = cachedOpen({
      cache: savedChat(whole(savedRows))!,
      file,
      window: bytesOf(options.tail) + 12,
      items: options.items,
      chunkBytes: 64 * 1_024,
      ...(options.shelf === undefined ? {} : { shelf: options.shelf }),
    });
    expect(ids(open.cache)).toEqual(["saved-a", "saved-b"]);
    open.answer();
    await runClock(open.held, 10_000);
    expect(open.held()).toBe(true);
    open.link.append(options.appended);
    const newest = ids(whole(options.appended)).at(-1)!;
    await runClock(() => liveIds(open.feedUpdates.at(-1)).includes(newest), 5_000);
    // The follow read the new rows: the live read holds them, its earlier history still loading.
    expect(liveIds(open.feedUpdates.at(-1))).toContain(newest);
    expect(open.feedUpdates.at(-1)!.timeline.earlier).toBe("loading");
    await runClock(() => false, 1_000);
    return open;
  }

  it("keeps the cached rows on show while the follow brings new rows, and hands over with them all once the read back brings them", async () => {
    vi.useFakeTimers();
    const open = await heldWithNewRows({ gap: 15_000, tail: firstLive, items: 20, appended: reply("second-live", "second live row") });
    try {
      // The first read's one row and the follow's one are as many as the cache: the follow's never count.
      expect(ids(open.updates.at(-1)!.timeline)).toEqual(["saved-a", "saved-b"]);
      expect(handover(open)).toBeUndefined();
      cacheAloneWhileCatchingUp(open);
      open.release();
      await runClock(settled(open), 10_000);
      expect(ids(handover(open)!.timeline)).toEqual(["saved-a", "saved-b", "first-live", "second-live"]);
      expect(open.updates.at(-1)!.timeline.earlier).toBe("none");
      keepsEveryRow(open.updates);
    } finally {
      open.close();
    }
  });

  it("reads back on to the cached rows a second page away when the follow's new rows make up the screenful, and never drops them meanwhile", async () => {
    vi.useFakeTimers();
    // A screenful of three items: the first read's row and the two new ones make it up. About 150 KB of a
    // subagent's own lines between the cached rows and the tail: three reads back of 64 KB.
    const appended = reply("second-live", "second live row") + reply("third-live", "third live row");
    const open = await heldWithNewRows({ gap: 150_000, tail: firstLive, items: 3, appended });
    try {
      expect(ids(open.updates.at(-1)!.timeline)).toEqual(["saved-a", "saved-b"]);
      expect(handover(open)).toBeUndefined();
      cacheAloneWhileCatchingUp(open);
      open.release();
      await runClock(settled(open), 20_000);
      const expected = ["saved-a", "saved-b", "first-live", "second-live", "third-live"];
      expect(ids(handover(open)!.timeline)).toEqual(expected);
      const last = open.updates.at(-1)!;
      expect(ids(last.timeline)).toEqual(expected);
      expect(last.timeline.earlier, "the read back went on to the file's start").toBe("none");
      cacheAloneWhileCatchingUp(open);
      keepsEveryRow(open.updates);
    } finally {
      open.close();
    }
  });

  it("never counts a subagent's row, which the cache never keeps, as one of its rows", async () => {
    vi.useFakeTimers();
    // The first read holds the subagents row and a reply: two rows, as many as the cache, one of them a subagent's.
    const tail = subagent + firstLive;
    const open = await heldWithNewRows({ gap: 15_000, tail, items: 20, appended: reply("second-live", "second live row") });
    try {
      const first = open.feedUpdates.find((update) => update.state.status === "live")!;
      expect(rows(first.timeline).map((item) => item.type)).toEqual(["agents", "agentText"]);
      expect(ids(open.updates.at(-1)!.timeline)).toEqual(["saved-a", "saved-b"]);
      expect(handover(open)).toBeUndefined();
      cacheAloneWhileCatchingUp(open);
      open.release();
      await runClock(settled(open), 10_000);
      const all = ids(whole(savedRows + sidechainRun(15_000) + tail + reply("second-live", "second live row")));
      expect(all.slice(0, 2)).toEqual(["saved-a", "saved-b"]);
      expect(ids(handover(open)!.timeline)).toEqual(all);
      keepsEveryRow(open.updates);
    } finally {
      open.close();
    }
  });

  for (const [kept, shelf] of [
    ["kept on the shelf", undefined],
    ["let go by the shelf", { capacity: 0 }],
  ] as const) {
    it(`loses no row on show through a hide and show after the follow brought new rows (the feed ${kept})`, async () => {
      vi.useFakeTimers();
      const open = await heldWithNewRows({ gap: 15_000, tail: firstLive, items: 20, appended: reply("second-live", "second live row"), ...(shelf === undefined ? {} : { shelf }) });
      try {
        expect(ids(open.updates.at(-1)!.timeline)).toEqual(["saved-a", "saved-b"]);
        expect(handover(open)).toBeUndefined();
        open.service.setPaused(open.owner, true);
        open.service.setPaused(open.owner, false);
        expect(ids(open.updates.at(-1)!.timeline)).toEqual(["saved-a", "saved-b"]);
        expect(open.updates.at(-1)!.catchingUp).toBe(true);
        // Shown again, the new rows alone still do not stand for the cached history.
        await runClock(() => false, 3_000);
        cacheAloneWhileCatchingUp(open);
        open.release();
        await runClock(settled(open), 10_000);
        expect(ids(handover(open)!.timeline)).toEqual(["saved-a", "saved-b", "first-live", "second-live"]);
        cacheAloneWhileCatchingUp(open);
        keepsEveryRow(open.updates);
      } finally {
        open.close();
      }
    });
  }
});

describe("the read back for a cache whose oldest row lies past the byte bound", () => {
  it("stops at the bound, and Load earlier reaches the whole file", async () => {
    const old = reply("cached-oldest", "earlier visible row");
    const file = old + sidechainRun(18 * mebibyte) + tail;
    const reader = new FakeTranscriptReader();
    reader.put(claudePath, file, claudePath);
    const cache = savedChat(whole(old + tail))!;
    const feed = new ChatFeed(reader, { cold: standardColdLoad, pollIntervalMs: 1_000 });
    try {
      feed.start(claudeSession, [], cachedRows(cache));
      expect(await feed.loaded()).toBe(true);
      expect(feed.bytesRead).toBeLessThanOrEqual(standardColdLoad.window + standardColdLoad.readBackBytes! + 4 * mebibyte);
      expect(feed.timeline.earlier).toBe("available");
      expect(ids(feed.timeline)).not.toContain("cached-oldest");
      await loadAll(feed, 200);
      expect(feed.timeline.earlier).toBe("none");
      expect(ids(feed.timeline)).toEqual(ids(whole(file)));
    } finally {
      feed.stop();
    }
  });
});

describe("the read back for a saved chat while the live read holds no row to show", () => {
  it("stops at the saved chat's bound, not the larger one for an empty open, and Load earlier reaches the whole file", async () => {
    const old = reply("cached-oldest", "one earlier visible row");
    // About 19 MiB of a subagent's own lines: rows the live timeline does not show.
    const file = old + sidechainRun(19 * mebibyte);
    const reader = new FakeTranscriptReader();
    reader.put(claudePath, file, claudePath);
    const cache = savedChat(whole(old))!;
    const feed = new ChatFeed(reader, { cold: standardColdLoad, pollIntervalMs: 1_000 });
    try {
      feed.start(claudeSession, [], cachedRows(cache));
      expect(await feed.loaded()).toBe(true);
      expect(feed.bytesRead).toBeLessThanOrEqual(standardColdLoad.window + standardColdLoad.readBackBytes!);
      expect(feed.timeline.earlier).toBe("available");
      expect(ids(feed.timeline)).toEqual([]);
      await loadAll(feed, 80);
      expect(ids(feed.timeline)).toEqual(ids(cache));
    } finally {
      feed.stop();
    }
  });
});

describe("the cached rows and the live read's", () => {
  const cache = savedChat(whole(content))!;

  it("takes a row as the cache's only with its id, kind, words and time", () => {
    const saved = rows(cache)[4]!;
    expect(saved.value.id).toBe("tail-a");
    const live = rows(whole(content))[4]!;
    expect(sameRow(saved, live)).toBe(true);
    // The same id with other words, or at another time.
    expect(sameRow(saved, rows(whole(reply("tail-a", "other words")))[0]!)).toBe(false);
    expect(sameRow(saved, { ...live, value: { ...live.value, time: (live.value.time ?? 0) + 1 } } as ChatItem)).toBe(false);
    // Words the cache cut at its cap are the live words' start.
    const long = "z".repeat(savedTextBytes + 10);
    const savedLong = rows(savedChat(whole(reply("long", long)))!)[0]!;
    expect(sameRow(savedLong, rows(whole(reply("long", long)))[0]!)).toBe(true);
    expect(sameRow(savedLong, rows(whole(reply("long", "y" + long)))[0]!)).toBe(false);
  });

  it("stands for the rows before the oldest cached row the live read holds; a row the cache never saved neither counts nor blocks", () => {
    const withSubagent = savedChat(whole(history + subagent + tail))!;
    expect(ids(withSubagent)).toEqual(["history-0", "history-1", "history-2", "history-3", "tail-a", "tail-b"]);
    const live = whole(reply("history-1", "history 1 " + "w-".repeat(30_000)) + subagent + tail + grown);
    expect(rows(live).some((item) => item.type === "agents")).toBe(true);
    expect(cachedRowsMissing(cachedRows(withSubagent), live)).toBe(1);
    expect(cachedRowsMissing(cachedRows(withSubagent), whole(history + subagent + tail + grown))).toBe(0);
    // None of the cache's rows held: as many rows as the cache, as a count alone.
    expect(cachedRowsMissing(cachedRows(cache), whole(grown))).toBe(0);
    expect(cachedRowsMissing(cachedRows(cache), whole(reply("grown-0", "new reply 0")))).toBe(5);
    expect(holdsCache(cachedRows(cache), { ...whole(tail + grown), earlier: "loading" })).toBe(true);
    expect(holdsCache(cachedRows(cache), { ...whole(tail + grown), earlier: "available" })).toBe(false);
  });

  it("counts, when the live read holds none of the cache's rows, only the load's own rows, never the follow's or a subagent's", () => {
    // A subagent's row, which the cache never keeps, does not count.
    const withSubagent = whole(subagent + reply("only", "one reply"));
    expect(cachedRowsMissing(cachedRows(2), withSubagent)).toBe(1);
    expect(rows(withSubagent).map((item) => [item.type, cacheKeeps(item)])).toEqual([
      ["agents", false],
      ["agentText", true],
    ]);
    // Only the rows from lines before where the load's first read ended count (the feed's loadRows): ten new rows
    // the follow brought, two of them the first read's.
    const followed = whole(grown);
    expect(cachedRowsMissing(cachedRows(cache), followed, 2)).toBe(4);
    expect(cachedRowsMissing(cachedRows(6), followed, 2)).toBe(4);
    expect(cachedRowsMissing(cachedRows(cache), followed, 6)).toBe(0);
    expect(holdsCache(cachedRows(cache), { ...followed, earlier: "loading" }, 2)).toBe(true);
    expect(holdsCache(cachedRows(cache), { ...followed, earlier: "available" }, 2)).toBe(false);
    // The cache's oldest row held hands over whatever the count.
    expect(cachedRowsMissing(cachedRows(cache), whole(content + grown), 0)).toBe(0);
  });
});
