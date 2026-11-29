// The chips read the chat's reads. A read of lines before what the follow holds (the read back of a first load,
// Load earlier, a line's start looked for) can come back after the follow has read further: its size is the
// file's older size and its inode the one it had then. The chips take such lines by offset only: an older
// size never reads as a cut file, and a reply sent before the file was replaced never touches the live model.

import { describe, expect, it } from "vitest";
import { AgentSettingsReader, tapReader } from "../src/shared/agent-settings";
import { ChatFeed, standardColdLoad, type TranscriptIdentityRead, type TranscriptReadOptions } from "../src/shared/chat/feed";
import type { TranscriptSessionRef } from "../src/shared/chat/locator";
import { claudePath, claudeSession, codexPath, eventually, FakeTranscriptReader, loadAll, otherSession } from "./support/chat-lines";
import { codexLongRun, longRunSession } from "./support/long-run";

const frame = 512 * 1_024;
const encode = (text: string): Uint8Array => new TextEncoder().encode(text);
const line = (text: string): string => text + "\n";
/** What the feed sends with a read back's read. */
const earlier: TranscriptReadOptions = { omit: true, earlier: true, background: "shown" };

const codexModel = (model: string): string => line(JSON.stringify({ type: "turn_context", payload: { model, effort: "high" } }));
const claudeModel = (model: string): string =>
  line(
    JSON.stringify({
      isSidechain: false,
      message: { content: [{ text: "Done.", type: "text" }], id: `msg_${model}`, model, role: "assistant", stop_reason: "end_turn", type: "message" },
      sessionId: "5b1d7c2e-8f3a-4e6b-9c0d-1a2b3c4d5e6f",
      timestamp: "2026-11-01T03:00:01.000Z",
      type: "assistant",
      uuid: `a-${model}`,
    }),
  );

const agents = [
  { kind: "codex" as const, path: codexPath, live: "gpt-5.4", other: "gpt-5.2", modelLine: codexModel },
  { kind: "claude" as const, path: claudePath, live: "claude-opus-5-5", other: "claude-sonnet-5-5", modelLine: claudeModel },
];

/**
 * The tap over a reader whose reads with identity answer `answer`, except a read of earlier lines, which waits
 * until the test finishes it.
 */
function tapped(kind: "codex" | "claude", answer: (offset: number) => TranscriptIdentityRead) {
  const settings = new AgentSettingsReader(kind);
  let finish: ((value: TranscriptIdentityRead) => void) | undefined;
  const base = Object.assign(new FakeTranscriptReader(), {
    async readWithIdentity(_path: string, offset: number, _max: number, options?: TranscriptReadOptions): Promise<TranscriptIdentityRead> {
      if (options?.earlier === true) return new Promise((resolve) => (finish = resolve));
      return answer(offset);
    },
  });
  const reader = tapReader(base, settings, () => undefined);
  if (!("readWithIdentity" in reader) || !("startingOver" in reader)) throw new Error("the tap has no read with identity");
  const identity = reader.readWithIdentity as typeof base.readWithIdentity;
  const startingOver = reader.startingOver as (path: string, replaced: boolean) => void;
  return { settings, identity, startingOver, finish: (read: TranscriptIdentityRead) => finish!(read) };
}

describe("the chips and a read of earlier lines that comes back late", () => {
  for (const agent of agents) {
    it(`keeps the live model when a read of earlier lines comes back with the file's older size (${agent.kind})`, async () => {
      const bytes = encode(agent.modelLine(agent.live));
      const next = encode(agent.modelLine(agent.other));
      const { settings, identity, finish } = tapped(agent.kind, (offset) => {
        const data = offset < 2 * bytes.length ? bytes : next;
        return { data, ino: 1, size: offset + data.length };
      });
      await identity(agent.path, 0, frame);
      expect(settings.settings.model).toBe(agent.live);
      const old = identity(agent.path, 0, frame, earlier);
      await identity(agent.path, bytes.length, frame);
      finish({ data: bytes, ino: 1, size: bytes.length });
      await old;
      expect(settings.settings.model).toBe(agent.live);
      // The live cursor stayed where the follow left it: the next new line still counts.
      await identity(agent.path, 2 * bytes.length, frame);
      expect(settings.settings.model).toBe(agent.other);
    });

    it(`keeps the reread's model when a read of earlier lines sent before the file was replaced comes back (${agent.kind})`, async () => {
      const first = encode(agent.modelLine(agent.other));
      const second = encode(agent.modelLine(agent.live));
      let ino = 1;
      const { settings, identity, startingOver, finish } = tapped(agent.kind, (offset) => {
        const data = ino === 1 ? first : second;
        return { data, ino, size: offset + data.length };
      });
      await identity(agent.path, 0, frame);
      expect(settings.settings.model).toBe(agent.other);
      const old = identity(agent.path, 0, frame, earlier);
      // The file is replaced: the feed reads the new one from its start.
      ino = 2;
      startingOver(agent.path, true);
      await identity(agent.path, 0, frame);
      expect(settings.settings.model).toBe(agent.live);
      // The old file's line comes back at an offset past the reread's line.
      finish({ data: first, ino: 1, size: 4 * first.length, offset: 2 * second.length });
      await old;
      expect(settings.settings.model).toBe(agent.live);
    });
  }
});

/** The fake reader with the options of every read kept, by its offset. */
class OptionsReader extends FakeTranscriptReader {
  reads: { readonly offset: number; readonly options: TranscriptReadOptions | undefined }[] = [];

  override async read(path: string, offset: number, maxBytes: number, options?: TranscriptReadOptions): Promise<Uint8Array> {
    this.reads.push({ offset, options });
    return super.read(path, offset, maxBytes);
  }
}

describe("the feed's reads of earlier lines", () => {
  it("marks the read back and Load earlier as earlier, and none of the follow's own reads", async () => {
    const reader = new OptionsReader();
    const content = longRunSession(3_000_000).text;
    reader.put(claudePath, content, claudePath);
    const feed = new ChatFeed<TranscriptSessionRef>(reader, { cold: standardColdLoad, pollIntervalMs: 5, historyCap: 100_000 });
    feed.start(claudeSession);
    expect(await feed.loaded()).toBe(true);
    await loadAll(feed, 2);
    feed.stop();
    const tail = content.length - standardColdLoad.window;
    const before = reader.reads.filter((read) => read.offset < tail);
    const after = reader.reads.filter((read) => read.offset >= tail);
    expect(before.length, "reads before the first tail read").toBeGreaterThan(0);
    expect(before.every((read) => read.options?.earlier === true)).toBe(true);
    expect(after.length, "the follow's reads").toBeGreaterThan(0);
    expect(after.some((read) => read.options?.earlier === true)).toBe(false);
  });
});

describe("the chips and a read of earlier lines after a plain size read found the file cut", () => {
  it("does not bring back the cut file's model when a read of its earlier lines lands while the reload's header is checked", async () => {
    const oldContext = line(JSON.stringify({ type: "turn_context", payload: { model: "gpt-5.4", effort: "high" } }));
    const seed = codexLongRun(1).text;
    const header = seed.slice(0, seed.indexOf("\n") + 1);
    const quiet = line(JSON.stringify({ type: "world_state", payload: { example: "x-".repeat(3_000) } }));
    const old =
      header +
      quiet +
      oldContext.repeat(30) +
      line(JSON.stringify({ type: "response_item", payload: { role: "assistant", type: "message", content: [{ type: "output_text", text: "original answer" }], id: "old" } }));
    const replacement =
      header + line(JSON.stringify({ type: "response_item", payload: { role: "user", type: "message", content: [{ type: "input_text", text: "new session contents" }], id: "replacement" } }));
    const raw = new FakeTranscriptReader();
    raw.put(codexPath, old, codexPath);
    const read = raw.read.bind(raw);
    let earlierStarted = false;
    let releaseEarlier: (() => void) | undefined;
    let releaseHeader: (() => void) | undefined;
    let cut = false;
    // Plain reads only (no identity): the first read of earlier lines and, once the file is cut, the reload's
    // header read wait until the test lets them go.
    const plain = Object.assign(raw, {
      async read(path: string, offset: number, bytes: number, options?: TranscriptReadOptions): Promise<Uint8Array> {
        const result = await read(path, offset, bytes);
        if (options?.earlier === true && !earlierStarted) {
          earlierStarted = true;
          await new Promise<void>((resolve) => (releaseEarlier = resolve));
        }
        if (cut && offset === 0 && options?.earlier !== true && releaseHeader === undefined) await new Promise<void>((resolve) => (releaseHeader = resolve));
        return result;
      },
    });
    const settings = new AgentSettingsReader("codex");
    const feed = new ChatFeed(tapReader(plain, settings, () => undefined), { cold: { window: 1_024, chunkBytes: 512, items: 20, turns: 4, readsOnce: true }, pollIntervalMs: 2 });
    try {
      feed.start(otherSession);
      expect(await eventually(() => releaseEarlier !== undefined, 1_000)).toBe(true);
      expect(settings.settings.model).toBe("gpt-5.4");
      cut = true;
      raw.put(codexPath, replacement, codexPath);
      expect(await eventually(() => releaseHeader !== undefined, 1_000)).toBe(true);
      expect(settings.settings.model).toBeNull();
      releaseEarlier!();
      await eventually(() => settings.settings.model !== null, 100);
      releaseHeader!();
      expect(await feed.loaded()).toBe(true);
      expect(feed.timeline.turns.flatMap((turn) => turn.items.map((item) => item.value.id))).toEqual(["replacement"]);
      expect(settings.settings.model).toBeNull();
    } finally {
      feed.stop();
      releaseEarlier?.();
      releaseHeader?.();
    }
  });
});
