// The look for a kept picture message's own record in its session's file (kept-look.ts): backward from the file's
// end, whole lines only, counting the lines that show it delivered (one delivery written as its absorb line and its
// queued_command line counts once), each count stopped at its baseline item's line or at a line timed more than the
// clock's slack before the send, the whole pass bounded in bytes and in time. HerdrKit's ClaudeKeptLookTests give the
// same answers for the same lines. Invented content only.

import { describe, expect, it, vi } from "vitest";

import { keptLineVerdict, lookForKept } from "../src/shared/kept-look";
import { claudePath, claudeSession, FakeTranscriptReader, session } from "./support/chat-lines";
import { absorbed, absorbedTurn, enqueue, head, laterTurns, queuedCommand, sent, sentAt, text, typedLine, words } from "./support/kept-picture-lines";

const query = { text: sent, session, sentAt, anchor: "toolu_1" };

describe("the look in the session's file", () => {
  it("counts one delivery for its remove line and its queued_command line together, and stops at its baseline item", async () => {
    const reader = new FakeTranscriptReader();
    // The identical lines before its baseline item are history: never counted.
    reader.put(claudePath, text([absorbed(sent, 1), queuedCommand(sent, 1_000), ...head, ...absorbedTurn(), ...laterTurns()]), claudePath);
    expect(await lookForKept(reader, claudeSession, [query])).toEqual([1]);
    // Read backward from the end: one read of the small file, from offset 0.
    expect(reader.calls.filter((call) => call.startsWith("read"))).toEqual([expect.stringMatching(/^read 0 /)]);
  });

  it("your prompt line of exactly its text counts too; another text never does", () => {
    expect(keptLineVerdict(typedLine("u-5", sent, 20), query)).toBe("prompt");
    expect(keptLineVerdict(typedLine("u-6", `${words} please ${sent}`, 20), query)).toBeNull();
    expect(keptLineVerdict(absorbed(sent, 20), query)).toBe("absorbed");
    expect(keptLineVerdict(queuedCommand(sent, 20_000), query)).toBe("queued");
    expect(keptLineVerdict(enqueue(sent, 20), query)).toBeNull();
  });

  it("several kept messages in one pass: each counts after its own baseline item", async () => {
    const reader = new FakeTranscriptReader();
    reader.put(claudePath, text([...head, ...absorbedTurn(), ...laterTurns()]), claudePath);
    // The second one went after the turn's last line: its baseline item is that line, nothing of its text after it.
    expect(await lookForKept(reader, claudeSession, [query, { ...query, anchor: "d-15", sentAt: sentAt + 4 * 3_600_000 }])).toEqual([1, 0]);
  });

  it("a line still being written at the end is left out; reads of a small size join lines cut between them", async () => {
    const reader = new FakeTranscriptReader();
    reader.put(claudePath, text([...head, ...absorbedTurn(), ...laterTurns()]) + '{"type":"user","sessionId', claudePath);
    expect(await lookForKept(reader, claudeSession, [query], Date.now, 16 * 1_024 * 1_024, 15_000, 97)).toEqual([1]);
  });

  it("bounded in bytes: a delivery further back than the bound is not found", async () => {
    const reader = new FakeTranscriptReader();
    const tail = text(laterTurns(3_180, 40));
    reader.put(claudePath, text([...head, ...absorbedTurn()]) + tail, claudePath);
    expect(await lookForKept(reader, claudeSession, [query], Date.now, tail.length - 10)).toEqual([0]);
    expect(await lookForKept(reader, claudeSession, [query], Date.now, tail.length + 4_096)).toEqual([1]);
  });

  it("bounded in time: a read that does not answer by the bound finds nothing", async () => {
    vi.useFakeTimers();
    try {
      const reader = new FakeTranscriptReader();
      reader.put(claudePath, text([...head, ...absorbedTurn()]), claudePath);
      reader.holdReads(true);
      const look = lookForKept(reader, claudeSession, [query], Date.now, 1_024 * 1_024, 15_000);
      await vi.advanceTimersByTimeAsync(15_001);
      expect(await look).toEqual([0]);
    } finally {
      vi.useRealTimers();
    }
  });

  it("another session's line, a line timed before the send by more than the slack, or no file: nothing", async () => {
    const reader = new FakeTranscriptReader();
    const other = absorbed(sent, 110).replace(session, "00000000-0000-4000-8000-000000000000");
    reader.put(claudePath, text([...head, enqueue(sent, 10), other]), claudePath);
    expect(await lookForKept(reader, claudeSession, [query])).toEqual([0]);
    reader.put(claudePath, text([...head, ...absorbedTurn()]), claudePath);
    // Sent ten minutes after those lines (by this Mac's clock): they are older than the slack, so history.
    expect(await lookForKept(reader, claudeSession, [{ ...query, anchor: null, sentAt: sentAt + 10 * 60_000 }])).toEqual([0]);
    expect(await lookForKept(reader, claudeSession, [{ ...query, anchor: null }])).toEqual([1]);
    reader.setLocated(null);
    expect(await lookForKept(reader, claudeSession, [query])).toEqual([0]);
  });
});
