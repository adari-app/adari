// The open of a long agent run that is still being written, held to budgets that count reads, bytes, frames and
// updates (never wall-clock time, so they cannot flake). The shapes and links are test/support/long-run.ts's;
// the printed measure is chat-mac-open-measure.test.ts.
//   - the last messages are on screen after the locate and one tail read, before anything is read back;
//   - a screenful of the one-message shape is read back in frames of 512 KB, every byte once, nowhere near the
//     whole file;
//   - a line written while the screenful still reads back shows before the loading line goes, behind one frame
//     of the read back at most;
//   - with two other panes warming, a pane's screen and the chat on show's first read wait behind one 512 KB
//     frame of reads nobody waits on at most;
//   - a line written after the open shows in the first update after it was written.

import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

import { standardColdLoad } from "../src/shared/chat/feed";
import { firstDraw, loadingGone, longRunSession, markDelay, openLongRun, readsBy, type OpenMeasure } from "./support/long-run";
import { rereadBytes, type LinkRead } from "./support/cold-link";

beforeEach(() => {
  vi.useFakeTimers({ toFake: ["setTimeout", "clearTimeout", "setInterval", "clearInterval", "Date"] });
});

afterEach(() => {
  vi.useRealTimers();
});

const megabyte = 1_000_000;
const frame = 512 * 1_024;
const readBackCold = { cold: { ...standardColdLoad, omitWindow: frame } };
const plain = longRunSession(8 * megabyte);

/** The frames nobody waits on (the other panes' reads, and the chat on show's read back) that arrived in (from, to]. */
function backgroundBetween(run: OpenMeasure, from: number, to: number): LinkRead[] {
  const path = run.reads[0]?.path;
  const firstOffset = run.reads[0]?.offset ?? run.fileBytes - frame;
  return run.allReads.filter((read) => read.covered > 0 && read.doneAt > from && read.doneAt <= to && (read.path !== path || read.offset < firstOffset));
}

describe("a long agent run opened while it is written", () => {
  it("shows its last messages after the locate and one tail read, before anything is read back", async () => {
    const run = await openLongRun({ link: "far", text: plain.text, label: "plain" });
    const first = firstDraw(run)!;
    expect(first).toBeDefined();
    expect(run.execs).toBe(1);
    const before = readsBy(run, first.at);
    expect(before).toHaveLength(1);
    expect(before[0]!.covered).toBeLessThanOrEqual(standardColdLoad.omitWindow!);
    expect(before[0]!.offset).toBe(run.fileBytes - before[0]!.covered);
    // Nothing live was sent before it.
    expect(run.updates.filter((update) => update.status === "live" && update.at < first.at)).toHaveLength(0);
  });

  it("reads back a screenful of the one-message shape in frames of 512 KB, every byte once, nowhere near the whole file", async () => {
    const session = longRunSession(40 * megabyte);
    const run = await openLongRun({ link: "far", text: session.text, label: "plain 40 MB", feedOptions: readBackCold });
    const gone = loadingGone(run)!;
    expect(gone).toBeDefined();
    expect(gone.items).toBeGreaterThanOrEqual(20);
    const reads = readsBy(run, gone.at);
    expect(reads.length).toBeLessThanOrEqual(6);
    for (const read of reads) expect(read.covered).toBeLessThanOrEqual(frame);
    const covered = reads.reduce((total, read) => total + read.covered, 0);
    expect(covered).toBeLessThan(3 * megabyte);
    expect(rereadBytes(reads)).toBe(0);
  });

  it("shows a line written while the screenful still reads back before the loading line goes, near", async () => {
    const session = longRunSession(40 * megabyte);
    const run = await openLongRun({ link: "near", text: session.text, label: "plain 40 MB", feedOptions: readBackCold });
    const first = firstDraw(run)!;
    const goneAt = run.updates.findIndex((update) => update.at >= first.at && update.earlier !== "loading");
    const shownAt = run.updates.findIndex((update) => update.mark >= 0);
    expect(goneAt).toBeGreaterThan(0);
    expect(shownAt, "the first mark on show").toBeGreaterThan(0);
    expect(shownAt, "before the loading line goes").toBeLessThan(goneAt);
    // No read back ended between the line's write and its showing: the follow did not wait for one.
    const written = run.marksWritten[0]!;
    const shownTime = run.updates[shownAt]!.at;
    expect(run.reads.filter((read) => read.doneAt - run.startedAt > written && read.doneAt - run.startedAt <= shownTime && read.offset < run.fileBytes - 512 * 1_024)).toHaveLength(0);
  });

  it("shows each line written while the screenful still reads back before the loading line goes, behind one frame of it at most, far", async () => {
    const session = longRunSession(40 * megabyte);
    const run = await openLongRun({ link: "far", text: session.text, label: "plain 40 MB", feedOptions: readBackCold });
    const first = firstDraw(run)!;
    const gone = loadingGone(run)!;
    const during = run.marksWritten.map((at, index) => ({ at, index })).filter((mark) => mark.at >= first.at && mark.at < gone.at);
    expect(during.length, "lines written while it reads back").toBeGreaterThanOrEqual(2);
    for (const mark of during) {
      const shown = run.updates.find((update) => update.mark >= mark.index)!;
      expect(shown, `mark ${mark.index}`).toBeDefined();
      expect(shown.at, `mark ${mark.index} before the loading line goes`).toBeLessThan(gone.at);
      const ahead = backgroundBetween(run, run.startedAt + mark.at, run.startedAt + shown.at);
      expect(ahead.length, `mark ${mark.index}: frames of the read back ahead of it`).toBeLessThanOrEqual(1);
      expect(ahead.reduce((total, read) => total + read.covered, 0)).toBeLessThanOrEqual(frame);
    }
  });

  it("keeps a pane's screen and the chat on show's first read behind one 512 KB frame of warming reads at most, far", async () => {
    const session = longRunSession(40 * megabyte);
    for (const warmFirstMs of [undefined, 1_500]) {
      const run = await openLongRun({ link: "far", text: session.text, label: "busy", contention: true, marksAfter: 10, ...(warmFirstMs === undefined ? {} : { warmFirstMs }) });
      expect(run.paneReadSpans.length).toBeGreaterThanOrEqual(5);
      expect(run.warmingReads).toBeGreaterThan(0);
      const tail = run.reads[0]!;
      expect(tail.covered).toBeGreaterThan(frame);
      expect(tail.covered).toBeLessThanOrEqual(standardColdLoad.omitWindow!);
      for (const span of run.paneReadSpans) {
        const ahead = backgroundBetween(run, span.sentAt, span.doneAt);
        expect(ahead.reduce((total, read) => total + read.covered, 0), `a pane read at ${span.sentAt - run.startedAt} ms`).toBeLessThanOrEqual(frame);
      }
      const ahead = backgroundBetween(run, tail.sentAt, tail.doneAt);
      expect(ahead.reduce((total, read) => total + read.covered, 0), "ahead of the first read").toBeLessThanOrEqual(frame);
      // Every warming frame stays within the 512 KB budget.
      const warmingFrames = run.allReads.filter((read) => read.covered > 0 && read.path !== tail.path);
      expect(warmingFrames.length).toBeGreaterThan(0);
      for (const read of warmingFrames) expect(read.covered).toBeLessThanOrEqual(frame);
    }
  });

  it("shows a line written after the open in the first update after it was written", async () => {
    const run = await openLongRun({ link: "near", text: plain.text, label: "plain", marksAfter: 3 });
    const gone = loadingGone(run)!;
    const goneIndex = run.updates.indexOf(gone);
    const after = run.marksWritten.map((at, index) => ({ at, index })).filter((mark) => mark.at >= gone.at);
    expect(after.length).toBeGreaterThanOrEqual(3);
    for (const mark of after.slice(0, 3)) {
      expect(markDelay(run, mark.index)).not.toBeNull();
      const next = run.updates.find((update, index) => index > goneIndex && update.at >= mark.at);
      expect(next?.mark, `mark ${mark.index}`).toBeGreaterThanOrEqual(mark.index);
    }
  });
});
