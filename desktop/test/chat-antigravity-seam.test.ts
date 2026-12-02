// An Antigravity CLI tool call and its result stay one finished row across any join
// (cold open window, cold read-back, Load earlier), matching a whole parse of the file.
// Invented content only.

import { describe, expect, it } from "vitest";

import {
  AntigravityTranscriptParser,
  keptAntigravitySeamCalls,
  keptAntigravitySeamOpening,
} from "../src/shared/chat/agents/antigravity-parser";
import { ChatTimelineBuilder } from "../src/shared/chat/builder";
import { ChatFeed, standardColdLoad, type ChatColdLoad } from "../src/shared/chat/feed";
import { makeSessionRef, type TranscriptSessionRef } from "../src/shared/chat/locator";
import { turnToolCalls, type ChatItem, type ChatTimeline, type ChatToolCall } from "../src/shared/chat/model";
import { TranscriptParser } from "../src/shared/chat/parser";
import { eventually, FakeTranscriptReader, loadAll } from "./support/chat-lines";
import { readRepoFile } from "./support/swift-fixtures";

const conversation = "7e1f0a2b-3c4d-4e5f-8a9b-0c1d2e3f4a5b";
const fullPath = `/Users/fixture/.gemini/antigravity-cli/brain/${conversation}/.system_generated/logs/transcript_full.jsonl`;
const shortPath = `/Users/fixture/.gemini/antigravity-cli/brain/${conversation}/.system_generated/logs/transcript.jsonl`;
const ref = makeSessionRef("antigravity", { kind: "id", id: conversation })!;
const proj = "/Users/fixture/proj";

const stamp = (second: number): string => {
  const mins = Math.floor(second / 60);
  const secs = second % 60;
  return `2026-11-28T10:${String(mins).padStart(2, "0")}:${String(secs).padStart(2, "0")}Z`;
};

function step(index: number, type: string, extra: Record<string, unknown> = {}): string {
  const source = type === "USER_INPUT" ? "USER_EXPLICIT" : ["CONVERSATION_HISTORY", "SYSTEM_MESSAGE", "CHECKPOINT"].includes(type) ? "SYSTEM" : "MODEL";
  return JSON.stringify({ step_index: index, source, type, status: "DONE", created_at: stamp(index), ...extra });
}

const prompt = (index: number, text: string): string =>
  step(index, "USER_INPUT", { content: `<USER_REQUEST>\n${text}\n</USER_REQUEST>` });

const plannerReply = (index: number, content: string): string =>
  step(index, "PLANNER_RESPONSE", { content });

const plannerCalls = (index: number, calls: readonly [string, Record<string, unknown>][], extra: Record<string, unknown> = {}): string =>
  step(index, "PLANNER_RESPONSE", {
    tool_calls: calls.map(([name, args]) => ({
      name,
      args: Object.fromEntries(Object.entries(args).map(([key, value]) => [key, JSON.stringify(value)])),
    })),
    ...extra,
  });

const genericResult = (index: number, content: string, status: "DONE" | "ERROR" = "DONE"): string =>
  step(index, "GENERIC", {
    status,
    content: `Created At: ${stamp(index)}\nCompleted At: ${stamp(index)}\n${content}`,
  });

const jsonl = (lines: readonly string[]): string => lines.join("\n") + "\n";
const byteLength = (text: string): number => Buffer.byteLength(text, "utf8");

function wholeTimeline(text: string): ChatTimeline {
  const parser = new TranscriptParser("antigravity");
  const builder = new ChatTimelineBuilder();
  let offset = 0;
  for (const line of text.split("\n")) {
    if (line.length === 0) continue;
    builder.apply(parser.parse(line, offset).events, offset);
    offset += byteLength(line) + 1;
  }
  return builder.timeline;
}

const allItems = (timeline: ChatTimeline): ChatItem[] => timeline.turns.flatMap((turn) => turn.items);
const itemIDs = (timeline: ChatTimeline): string[] => allItems(timeline).map((item) => item.value.id);
const allCalls = (timeline: ChatTimeline): ChatToolCall[] => timeline.turns.flatMap(turnToolCalls);
const callSummary = (timeline: ChatTimeline): unknown[] =>
  allCalls(timeline).map((call) => ({
    id: call.id,
    toolName: call.toolName,
    kind: call.kind,
    target: call.target,
    state: call.state,
    resultSummary: call.resultSummary,
    detail: call.detail,
  }));

/** Builds four short turns padded to `targetBytes` so a 512 KB tail satisfies cold load's 4-turn screenful without reading back. */
function fourTurnTail(startStep: number, targetBytes: number): string[] {
  const lines: string[] = [];
  let current = startStep;
  const perTurn = Math.max(1_000, Math.floor(targetBytes / 4));
  for (let turn = 0; turn < 4; turn += 1) {
    lines.push(prompt(current, `Follow-up question ${turn + 1}`));
    current += 1;
    const filler = `Reply ${turn + 1}: ` + "z".repeat(perTurn);
    lines.push(plannerReply(current, filler));
    current += 1;
  }
  return lines;
}

async function openFeed(
  content: string,
  options: { cold?: ChatColdLoad; filePath?: string; reader?: FakeTranscriptReader; earlierStepBytes?: number; earlierChunkBytes?: number } = {},
): Promise<{ feed: ChatFeed<TranscriptSessionRef>; reader: FakeTranscriptReader }> {
  const reader = options.reader ?? new FakeTranscriptReader();
  const file = options.filePath ?? fullPath;
  reader.put(file, content, file);
  const feed = new ChatFeed(reader, {
    pollIntervalMs: 5,
    cold: options.cold ?? standardColdLoad,
    earlierStepBytes: options.earlierStepBytes,
    earlierChunkBytes: options.earlierChunkBytes,
  });
  feed.start(ref, [proj]);
  expect(await eventually(() => feed.state.status === "live" && feed.caughtUp)).toBe(true);
  return { feed, reader };
}

describe("antigravity seam: standard 512 KB cold window", () => {
  it("starts exactly at a result step: provisional row on tail alone, one finished call matching whole parse after Load earlier", async () => {
    // Planner step 1 is ~30 KB and tail is ~512 KB so the 512 KiB (524,288 B) window lands strictly inside step 1 and begins at step 2.
    const before = [
      prompt(0, "Create build.sh and explain the steps."),
      plannerCalls(1, [["write_file", { Path: `${proj}/build.sh`, Content: "echo ok\n", Overwrite: true }]], {
        thinking: "p".repeat(30_000),
      }),
    ];
    const resultLine = genericResult(2, "Created file.");
    const tail = [resultLine, plannerReply(3, "Wrote build.sh."), ...fourTurnTail(4, 510_000)];
    const content = jsonl([...before, ...tail]);

    const afterResultBytes = byteLength(jsonl(tail));
    const withPlannerBytes = byteLength(jsonl([before[1]!, ...tail]));
    expect(afterResultBytes).toBeLessThan(standardColdLoad.window);
    expect(withPlannerBytes).toBeGreaterThan(standardColdLoad.window);

    const { feed } = await openFeed(content);
    try {
      // Before earlier piece is read: tail starts at step 2 and shows the provisional standalone row.
      expect(feed.timeline.earlier).toBe("available");
      expect(itemIDs(feed.timeline)[0]).toBe("agy-2");
      expect(allCalls(feed.timeline).map((call) => [call.id, call.toolName, call.state])).toEqual([
        ["agy-2", "Tool result", "ok"],
      ]);

      await loadAll(feed);
      const expected = wholeTimeline(content);
      expect(feed.timeline.earlier).toBe("none");
      expect(itemIDs(feed.timeline)).toEqual(itemIDs(expected));
      expect(callSummary(feed.timeline)).toEqual(callSummary(expected));
      expect(itemIDs(feed.timeline)).toContain("agy-1-0");
      expect(itemIDs(feed.timeline)).not.toContain("agy-2");
      expect(allCalls(feed.timeline).map((call) => [call.id, call.state])).toEqual([["agy-1-0", "ok"]]);
    } finally {
      feed.stop();
    }
  });

  it("cold read-back and Load earlier both join seams across one long conversation", async () => {
    // Seam 1 (crossed by cold read-back): between step 13 (run_command) and step 14 (GENERIC result), with 1 turn in the 512 KiB tail.
    // Seam 2 (crossed by Load earlier): between step 1 (read_file) and step 2 (GENERIC result), sitting past the 4-turn cold screenful.
    const earliest = [
      prompt(0, "Read notes.txt."),
      plannerCalls(1, [["read_file", { Path: `${proj}/notes.txt` }]], { thinking: "a".repeat(30_000) }),
    ];
    const middle = [
      genericResult(2, "Showing lines 1-2 of 2\n1: alpha\n2: beta"),
      plannerReply(3, "Read notes. " + "b".repeat(450_000)),
      prompt(4, "Second turn"),
      plannerReply(5, "Reply 2: " + "c".repeat(450_000)),
      prompt(6, "Third turn"),
      plannerReply(7, "Reply 3: " + "d".repeat(450_000)),
      prompt(8, "Fourth turn"),
      plannerReply(9, "Reply 4: " + "e".repeat(450_000)),
      prompt(10, "Fifth turn"),
      plannerReply(11, "Reply 5: " + "h".repeat(450_000)),
      prompt(12, "Run tests."),
      plannerCalls(13, [["run_command", { CommandLine: "npm test", WaitMsBeforeAsync: 5000, toolSummary: "Run tests" }]], {
        thinking: "f".repeat(30_000),
      }),
    ];
    const tail = [
      genericResult(14, "Command exited with code 0.\n\nCommand output:\nAll passed\r\n"),
      plannerReply(15, "Tests passed: " + "g".repeat(510_000)),
    ];
    const content = jsonl([...earliest, ...middle, ...tail]);

    expect(byteLength(jsonl(tail))).toBeLessThan(standardColdLoad.window);
    expect(byteLength(jsonl([middle.at(-1)!, ...tail]))).toBeGreaterThan(standardColdLoad.window);

    // Cold load reads the 512 KiB tail (1 turn), then reads back in 1 MB steps until 4 turns are held (crossing seam 1),
    // leaving seam 2 behind Load earlier.
    const cold: ChatColdLoad = {
      window: standardColdLoad.window,
      turns: 4,
      items: 20,
      chunkBytes: 1_024 * 1_024,
      readBytes: [1_024 * 1_024, 1_024 * 1_024],
      readsOnce: true,
    };
    const reader = new FakeTranscriptReader();
    reader.put(fullPath, content, fullPath);
    const feed = new ChatFeed(reader, { pollIntervalMs: 5, cold, earlierStepBytes: 600_000, earlierChunkBytes: 600_000 });
    const seenSnapshots: ChatTimeline[] = [];
    const unsubscribe = feed.subscribe((update) => {
      if (update.state.status === "live") seenSnapshots.push(update.timeline);
    });
    feed.start(ref, [proj]);
    try {
      // Wait for the automatic cold read-backs to settle (4+ turns held, seam 1 joined, earlier still available).
      expect(await eventually(() => itemIDs(feed.timeline).includes("agy-13-0") && feed.timeline.earlier === "available")).toBe(true);
      // First live snapshot (tail alone) showed provisional agy-14 before read-back joined step 13.
      expect(itemIDs(seenSnapshots[0]!)[0]).toBe("agy-14");
      expect(itemIDs(feed.timeline)).not.toContain("agy-14");
      const cmdAfterReadBack = allCalls(feed.timeline).find((call) => call.id === "agy-13-0");
      expect(cmdAfterReadBack?.state).toBe("ok");
      expect(cmdAfterReadBack?.resultSummary).toBe("exit 0");

      // Load earlier steps back through the rest of the file, crossing seam 2 (between step 1 and step 2).
      await loadAll(feed);
      const expected = wholeTimeline(content);
      expect(feed.timeline.earlier).toBe("none");
      expect(itemIDs(feed.timeline)).toEqual(itemIDs(expected));
      expect(callSummary(feed.timeline)).toEqual(callSummary(expected));
      expect(itemIDs(feed.timeline)).not.toContain("agy-2");
      expect(itemIDs(feed.timeline)).not.toContain("agy-14");
      expect(allCalls(feed.timeline).map((call) => [call.id, call.state, call.resultSummary])).toEqual([
        ["agy-1-0", "ok", "2 lines"],
        ["agy-13-0", "ok", "exit 0"],
      ]);
    } finally {
      unsubscribe();
      feed.stop();
    }
  });

  it("boundary one line earlier and one line later (no join needed): equal to whole parse", async () => {
    const paddingBefore = prompt(0, "Earlier prompt " + "x".repeat(25_000));
    const planner = plannerCalls(1, [["write_file", { Path: `${proj}/a.txt`, Content: "hello\n", Overwrite: true }]]);
    const resultLine = genericResult(2, "Created file.");
    const replyLine = plannerReply(3, "Done writing a.txt.");

    // Case 1: boundary one line earlier (tail starts at step 1, so step 1 and step 2 are both in the tail).
    const tailEarlier = [planner, resultLine, replyLine, ...fourTurnTail(4, 505_000)];
    const contentEarlier = jsonl([paddingBefore, ...tailEarlier]);
    expect(byteLength(jsonl(tailEarlier))).toBeLessThan(standardColdLoad.window);
    expect(byteLength(contentEarlier)).toBeGreaterThan(standardColdLoad.window);

    const openEarlier = await openFeed(contentEarlier);
    try {
      expect(itemIDs(openEarlier.feed.timeline)[0]).toBe("agy-1-0");
      expect(allCalls(openEarlier.feed.timeline).map((call) => [call.id, call.state])).toEqual([["agy-1-0", "ok"]]);
      await loadAll(openEarlier.feed);
      const expected = wholeTimeline(contentEarlier);
      expect(itemIDs(openEarlier.feed.timeline)).toEqual(itemIDs(expected));
      expect(callSummary(openEarlier.feed.timeline)).toEqual(callSummary(expected));
    } finally {
      openEarlier.feed.stop();
    }

    // Case 2: boundary one line later (tail starts at step 3, so step 1 and step 2 are both in the earlier piece).
    const longResult = genericResult(2, "Created file.\n" + "r".repeat(20_000));
    const tailLater = [replyLine, ...fourTurnTail(4, 505_000)];
    const contentLater = jsonl([prompt(0, "Write a.txt"), planner, longResult, ...tailLater]);
    expect(byteLength(jsonl(tailLater))).toBeLessThan(standardColdLoad.window);
    expect(byteLength(jsonl([longResult, ...tailLater]))).toBeGreaterThan(standardColdLoad.window);

    const openLater = await openFeed(contentLater);
    try {
      expect(itemIDs(openLater.feed.timeline)[0]).toBe("agy-3");
      await loadAll(openLater.feed);
      const expected = wholeTimeline(contentLater);
      expect(itemIDs(openLater.feed.timeline)).toEqual(itemIDs(expected));
      expect(callSummary(openLater.feed.timeline)).toEqual(callSummary(expected));
    } finally {
      openLater.feed.stop();
    }
  });
});

describe("antigravity seam: multi-call planner, non-matching results, fixture pair, bounds, live follow", () => {
  it("a planner step with two calls whose results fall on both sides of a boundary", async () => {
    const before = [
      prompt(0, "Read a.txt and run make."),
      plannerCalls(1, [
        ["read_file", { Path: `${proj}/a.txt` }],
        ["run_command", { CommandLine: "make build", WaitMsBeforeAsync: 5000, toolSummary: "Build" }],
      ]),
      genericResult(2, "Showing lines 1-3 of 3\n1: one\n2: two\n3: three\n" + "w".repeat(20_000)),
    ];
    const tail = [
      genericResult(3, "Command exited with code 2.\n\nCommand output:\nbuild failed\r\n"),
      plannerReply(4, "The build failed."),
      ...fourTurnTail(5, 505_000),
    ];
    const content = jsonl([...before, ...tail]);

    expect(byteLength(jsonl(tail))).toBeLessThan(standardColdLoad.window);
    expect(byteLength(jsonl([before[2]!, ...tail]))).toBeGreaterThan(standardColdLoad.window);

    const { feed } = await openFeed(content);
    try {
      expect(feed.timeline.earlier).toBe("available");
      expect(itemIDs(feed.timeline)[0]).toBe("agy-3");
      await loadAll(feed);
      const expected = wholeTimeline(content);
      expect(itemIDs(feed.timeline)).toEqual(itemIDs(expected));
      expect(callSummary(feed.timeline)).toEqual(callSummary(expected));
      expect(allCalls(feed.timeline).map((call) => [call.id, call.state, call.resultSummary])).toEqual([
        ["agy-1-0", "ok", "4 lines"],
        ["agy-1-1", "failed", "exit 2"],
      ]);
      expect(itemIDs(feed.timeline)).not.toContain("agy-3");
    } finally {
      feed.stop();
    }
  });

  it("a result whose call is not in the earlier piece stays standalone and nothing else is merged into it", async () => {
    // Subcase A: earlier piece ends with a plain text reply (no open call); later piece opens with an orphan result.
    const contentNoOpenCall = jsonl([
      prompt(0, "Hello."),
      plannerReply(1, "Hi there. " + "h".repeat(25_000)),
      genericResult(5, "Orphan output."),
      plannerReply(6, "Continuing."),
      ...fourTurnTail(7, 505_000),
    ]);
    const openA = await openFeed(contentNoOpenCall);
    try {
      expect(itemIDs(openA.feed.timeline)[0]).toBe("agy-5");
      await loadAll(openA.feed);
      const expected = wholeTimeline(contentNoOpenCall);
      expect(itemIDs(openA.feed.timeline)).toEqual(itemIDs(expected));
      expect(callSummary(openA.feed.timeline)).toEqual(callSummary(expected));
      expect(allCalls(openA.feed.timeline).map((call) => [call.id, call.toolName, call.state])).toEqual([
        ["agy-5", "Tool result", "ok"],
      ]);
    } finally {
      openA.feed.stop();
    }

    // Subcase B: earlier piece ends with an open call at step 1, but later piece starts at step 5 (missing steps 2..4);
    // step 5 stays standalone and is never merged into agy-1-0; agy-1-0 stays running when no closing step follows.
    const olderParser = new TranscriptParser("antigravity");
    const newerParser = new TranscriptParser("antigravity");
    const olderBuilder = new ChatTimelineBuilder();
    const newerBuilder = new ChatTimelineBuilder();
    const linesBefore = [prompt(0, "Run it."), plannerCalls(1, [["run_command", { CommandLine: "echo hi" }]])];
    const linesAfter = [genericResult(5, "Unrelated output.")];
    let offset = 0;
    for (const line of linesBefore) {
      olderBuilder.apply(olderParser.parse(line, offset).events, offset);
      offset += byteLength(line) + 1;
    }
    for (const line of linesAfter) {
      newerBuilder.apply(newerParser.parse(line, offset).events, offset);
      offset += byteLength(line) + 1;
    }
    const seam = TranscriptParser.seam(olderParser, newerParser.seamOpening);
    expect(seam.finished).toEqual([]);
    expect(seam.duplicateItemIDs).toEqual([]);
    olderBuilder.apply(seam.finished);
    newerBuilder.remove(new Set(seam.duplicateItemIDs));
    newerBuilder.prepend(olderBuilder);
    const expected = wholeTimeline(jsonl([...linesBefore, ...linesAfter]));
    expect(itemIDs(newerBuilder.timeline)).toEqual(itemIDs(expected));
    expect(callSummary(newerBuilder.timeline)).toEqual(callSummary(expected));
    expect(allCalls(newerBuilder.timeline).map((call) => [call.id, call.state])).toEqual([
      ["agy-1-0", "running"],
      ["agy-5", "ok"],
    ]);
  });

  it("the fixture pair read through a 4 KB window putting a boundary between its planner call and result equals the whole parse", async () => {
    const smallCold: ChatColdLoad = {
      window: 4 * 1_024,
      turns: 4,
      items: 20,
      chunkBytes: 4 * 1_024,
      readBytes: [4 * 1_024, 4 * 1_024],
      readsOnce: true,
    };
    for (const [name, file] of [
      ["transcript_full.jsonl", fullPath],
      ["transcript.jsonl", shortPath],
    ] as const) {
      const text = readRepoFile(`desktop/fixtures/chat/antigravity-cut-table/${name}`);
      const expected = wholeTimeline(text);
      const { feed } = await openFeed(text, {
        cold: smallCold,
        filePath: file,
        earlierStepBytes: 4 * 1_024,
        earlierChunkBytes: 4 * 1_024,
      });
      try {
        // Wait for cold read-back to settle, then load anything remaining.
        await eventually(() => feed.timeline.earlier === "none" || itemIDs(feed.timeline).includes("agy-0"));
        await loadAll(feed);
        expect(feed.timeline.earlier, name).toBe("none");
        expect(itemIDs(feed.timeline), name).toEqual(itemIDs(expected));
        expect(callSummary(feed.timeline), name).toEqual(callSummary(expected));
        expect(itemIDs(feed.timeline), name).toContain("agy-1-0");
        expect(itemIDs(feed.timeline), name).not.toContain("agy-2");
        expect(allCalls(feed.timeline).map((call) => [call.id, call.state]), name).toEqual([["agy-1-0", "ok"]]);
      } finally {
        feed.stop();
      }
    }
  });

  it("live follow after a join finishes a remaining open call from before the seam", async () => {
    const before = [
      prompt(0, "Run two checks."),
      plannerCalls(1, [
        ["read_file", { Path: `${proj}/a.txt` }],
        ["run_command", { CommandLine: "echo done", WaitMsBeforeAsync: 5000 }],
      ], { thinking: "k".repeat(5_000) }),
    ];
    const firstResult = genericResult(2, "Showing lines 1-1 of 1\n1: ok");
    const initial = jsonl([...before, firstResult]);

    // Window puts the boundary right between step 1 (planner) and step 2 (first result).
    const smallCold: ChatColdLoad = {
      window: byteLength(firstResult) + 100,
      turns: 1,
      items: 1,
      chunkBytes: 8 * 1_024,
    };
    const reader = new FakeTranscriptReader();
    const { feed } = await openFeed(initial, { cold: smallCold, reader, earlierStepBytes: 8 * 1_024, earlierChunkBytes: 8 * 1_024 });
    try {
      expect(itemIDs(feed.timeline)).toEqual(["agy-2"]);
      await loadAll(feed);
      expect(allCalls(feed.timeline).map((call) => [call.id, call.state])).toEqual([
        ["agy-1-0", "ok"],
        ["agy-1-1", "running"],
      ]);
      expect(itemIDs(feed.timeline)).not.toContain("agy-2");

      // Now the second call's result arrives in live follow.
      const secondResult = genericResult(3, "Command exited with code 0.\n\nCommand output:\ndone\n");
      const finalReply = plannerReply(4, "Both finished.");
      reader.append(fullPath, jsonl([secondResult, finalReply]));
      expect(await eventually(() => itemIDs(feed.timeline).includes("agy-4"))).toBe(true);

      const expected = wholeTimeline(initial + jsonl([secondResult, finalReply]));
      expect(itemIDs(feed.timeline)).toEqual(itemIDs(expected));
      expect(callSummary(feed.timeline)).toEqual(callSummary(expected));
      expect(allCalls(feed.timeline).map((call) => [call.id, call.state, call.resultSummary])).toEqual([
        ["agy-1-0", "ok", "1 line"],
        ["agy-1-1", "ok", "exit 0"],
      ]);
    } finally {
      feed.stop();
    }
  });

  it("carried seam state is strictly bounded (only the last open planner, capped at 64 calls and 64 opening results)", () => {
    const older = new AntigravityTranscriptParser();
    older.parse(prompt(0, "Start."));
    // First open planner (step 1) followed by a second open planner (step 10) with 80 calls.
    older.parse(plannerCalls(1, [["read_file", { Path: `${proj}/old.txt` }]]));
    const manyCalls = Array.from({ length: 80 }, (_, i) => ["read_file", { Path: `${proj}/f${i}.txt` }] as [string, Record<string, unknown>]);
    older.parse(plannerCalls(10, manyCalls));

    const newer = new AntigravityTranscriptParser();
    for (let i = 0; i < 80; i += 1) newer.parse(genericResult(11 + i, `Showing lines 1-1 of 1\n1: v${i}`));

    const opening = newer.seamOpening;
    expect(opening.results.length).toBe(keptAntigravitySeamOpening);
    expect(opening.steps.length).toBe(keptAntigravitySeamOpening);

    const joined = AntigravityTranscriptParser.seam(older, opening);
    expect(joined.finished.length).toBe(keptAntigravitySeamCalls);
    expect(joined.duplicateItemIDs.length).toBe(keptAntigravitySeamCalls);
    expect(joined.finished.every((event) => event.type === "toolFinished" && event.id.startsWith("agy-10-"))).toBe(true);
  });

  it("typed results, three-piece splits, and declined calls across a seam match the whole parse", () => {
    const runPieces = (pieces: readonly (readonly string[])[]): ChatTimeline => {
      const allLines = pieces.flat();
      let offset = 0;
      const lineOffsets = allLines.map((line) => {
        const at = offset;
        offset += byteLength(line) + 1;
        return at;
      });
      // Build each piece from newest to oldest, joining via TranscriptParser.seam just like ChatFeed.
      let lineCursor = allLines.length;
      let combinedBuilder: ChatTimelineBuilder | null = null;
      let earliestOpening = null as ReturnType<TranscriptParser["seamOpening"]["valueOf"]> | null;
      for (let p = pieces.length - 1; p >= 0; p -= 1) {
        const piece = pieces[p]!;
        const startIdx = lineCursor - piece.length;
        lineCursor = startIdx;
        const parser = new TranscriptParser("antigravity");
        const builder = new ChatTimelineBuilder();
        for (let i = 0; i < piece.length; i += 1) {
          const line = piece[i]!;
          const off = lineOffsets[startIdx + i]!;
          builder.apply(parser.parse(line, off).events, off);
        }
        if (combinedBuilder === null) {
          combinedBuilder = builder;
          earliestOpening = parser.seamOpening;
        } else {
          const joined = TranscriptParser.seam(parser, earliestOpening as ReturnType<TranscriptParser["seamOpening"]["valueOf"]> & Parameters<typeof TranscriptParser.seam>[1]);
          builder.apply(joined.finished);
          combinedBuilder.remove(new Set(joined.duplicateItemIDs));
          combinedBuilder.prepend(builder);
          earliestOpening = joined.opening;
        }
      }
      return combinedBuilder!.timeline;
    };

    // Three-piece split: 2-call planner in piece 1, result 0 in piece 2, result 1 + reply in piece 3.
    const threePieces = [
      [prompt(0, "Check both."), plannerCalls(1, [["read_file", { Path: `${proj}/a.txt` }], ["write_file", { Path: `${proj}/b.txt`, Content: "ok\n", Overwrite: true }]])],
      [genericResult(2, "Showing lines 1-1 of 1\n1: hi")],
      [genericResult(3, "Created file."), plannerReply(4, "All set.")],
    ];
    const expectedThree = wholeTimeline(jsonl(threePieces.flat()));
    const joinedThree = runPieces(threePieces);
    expect(itemIDs(joinedThree)).toEqual(itemIDs(expectedThree));
    expect(callSummary(joinedThree)).toEqual(callSummary(expectedThree));

    // Typed SpecStory result: matching type merges, mismatched type stays standalone.
    const typedMatch = [
      [prompt(0, "Run tests."), plannerCalls(1, [["run_command", { CommandLine: "npm test" }]])],
      [step(2, "RUN_COMMAND", { content: "\tThe command completed successfully.\n\tOutput:\n\tok" }), plannerReply(3, "Green.")],
    ];
    expect(itemIDs(runPieces(typedMatch))).toEqual(itemIDs(wholeTimeline(jsonl(typedMatch.flat()))));
    expect(callSummary(runPieces(typedMatch))).toEqual(callSummary(wholeTimeline(jsonl(typedMatch.flat()))));

    const typedMismatch = [
      [prompt(0, "Run tests."), plannerCalls(1, [["run_command", { CommandLine: "npm test" }]])],
      [step(2, "VIEW_FILE", { content: "1: wrong type" })],
    ];
    expect(itemIDs(runPieces(typedMismatch))).toEqual(itemIDs(wholeTimeline(jsonl(typedMismatch.flat()))));
    expect(callSummary(runPieces(typedMismatch))).toEqual(callSummary(wholeTimeline(jsonl(typedMismatch.flat()))));

    // Declined call across seam: next USER_INPUT settles the unanswered call as failed, matching whole parse.
    const declined = [
      [prompt(0, "Run date."), plannerCalls(1, [["run_command", { CommandLine: "date" }]])],
      [prompt(3, "Never mind."), plannerReply(4, "Cancelled.")],
    ];
    expect(itemIDs(runPieces(declined))).toEqual(itemIDs(wholeTimeline(jsonl(declined.flat()))));
    expect(callSummary(runPieces(declined))).toEqual(callSummary(wholeTimeline(jsonl(declined.flat()))));
  });
});
