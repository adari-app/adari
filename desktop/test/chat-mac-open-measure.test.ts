// The open of a long agent run that is still being written, measured (printed; the budgets are in
// chat-mac-open.test.ts). One message from you at the start, then hundreds of tool calls with large results, at
// about 8, 40 and 150 MB (150 MB only with LONG_RUN_SIZES naming it), lines appended every second while it opens,
// over three links (test/support/long-run.ts): this Mac, a near machine and the far one. For each: the first
// messages on screen, the loading line gone, a line written meanwhile on screen, what was read, the updates sent
// to the window; then the window's side, the timeline's mount timed with the test renderer (relative only). And the
// open with the launch cache on show: how long the cache stays before the live read takes over.

import { deserialize, serialize } from "node:v8";

import { createElement, Fragment } from "react";
import { renderToStaticMarkup } from "react-dom/server";
import { afterEach, describe, expect, it, vi } from "vitest";

import { cachedChat as savedChat } from "../src/main/launch-cache";
import { Turn } from "../src/renderer/chat/ChatView";
import { standardHandOverFrames } from "../src/shared/chat/feed";
import type { ChatTimeline } from "../src/shared/chat/model";
import { whole } from "./support/chat-lines";
import { itemCount } from "./support/cold-link";
import {
  codexLongRun,
  firstDraw,
  handOverOf,
  loadingGone,
  longRunSession,
  markDelay,
  openLongRun,
  openRow,
  savedChats,
  updateBytes,
  type HandOver,
  type LongRun,
  type OpenLinkName,
} from "./support/long-run";

afterEach(() => {
  vi.useRealTimers();
});

const megabyte = 1_000_000;
const sizes = (process.env["LONG_RUN_SIZES"] ?? "8,40").split(",").map((size) => Number(size.trim()));
const links: OpenLinkName[] = ["this Mac", "near", "far"];
const sessions = new Map<number, LongRun>();
const sessionOf = (size: number): LongRun => {
  let run = sessions.get(size);
  if (run === undefined) {
    run = longRunSession(size * megabyte);
    sessions.set(size, run);
  }
  return run;
};

const noop = (): void => undefined;

/** The launch cache as it was saved when the transcript ended at `end` (a line's end): its newest rows, from the last 8 MB. */
function savedAt(text: string, end: number): ChatTimeline {
  const from = text.indexOf("\n", Math.max(0, end - 8 * megabyte)) + 1;
  return savedChat(whole(text.slice(from, end)))!;
}

/** The timeline's turns rendered to markup, timed (the test renderer: relative, not a frame time). */
function mountMs(timeline: ChatTimeline): { ms: number; html: number } {
  const started = performance.now();
  const html = renderToStaticMarkup(createElement(Fragment, null, ...timeline.turns.map((turn) => createElement(Turn, { key: turn.id, turn, onCopy: noop, onMenu: noop }))));
  return { ms: performance.now() - started, html: html.length };
}

describe("a long agent run opened while it is written", () => {
  for (const size of sizes) {
    for (const link of links) {
      it(`${size} MB, ${link}`, { timeout: 300_000 }, async () => {
        if (link !== "this Mac") vi.useFakeTimers({ toFake: ["setTimeout", "clearTimeout", "setInterval", "clearInterval", "Date"] });
        const session = sessionOf(size);
        const run = await openLongRun({ link, text: session.text, label: `claude ${session.toolCalls} calls, ${session.subagents} subagents`, loadEarlierPages: 8 });
        console.log(openRow(run));
        console.log(`  load earlier: ${run.pages.map((page) => `${Math.round(page.ms)} ms, ${page.reads} reads, ${(page.bytes / 1_000_000).toFixed(2)} MB, ${page.before} -> ${page.after} items, update ${(page.updateBytes / 1_000).toFixed(0)} KB`).join("; ")}`);
        const first = firstDraw(run);
        const gone = loadingGone(run);
        expect(first).toBeDefined();
        if (first !== undefined) {
          const drawn = mountMs(first.payload.timeline);
          const last = run.updates.at(-1)!.payload.timeline;
          mountMs(last);
          const full = mountMs(last);
          const largest = run.updates.reduce((big, update) => (updateBytes(update) > updateBytes(big) ? update : big), run.updates[0]!);
          const cloned = performance.now();
          deserialize(serialize(largest.payload));
          console.log(`  window: the largest update (${(updateBytes(largest) / 1_000).toFixed(0)} KB, ${largest.items} items) copies (v8 serialize and back, as IPC's structured clone) in ${(performance.now() - cloned).toFixed(1)} ms`);
          console.log(`  window: first draw mounts ${first.items} items in ${drawn.ms.toFixed(1)} ms (${(drawn.html / 1_000).toFixed(0)} KB of markup); the last update ${full.ms.toFixed(1)} ms for ${run.updates.at(-1)!.items} items`);
        }
        console.log(`  updates: ${run.updates.map((update) => `${Math.round(update.at)}ms ${update.status} ${update.items} ${update.earlier}${update.mark >= 0 ? ` m${update.mark}` : ""}`).join(", ")}`);
        console.log(`  marks written: ${run.marksWritten.map((at) => Math.round(at)).join(", ")}; loading gone at ${gone === undefined ? "never" : Math.round(gone.at)}`);
      });
    }
  }

  for (const link of ["near", "far"] as const) {
    it(`40 MB, ${link}, two other panes warming and the pane reads`, { timeout: 300_000 }, async () => {
      vi.useFakeTimers({ toFake: ["setTimeout", "clearTimeout", "setInterval", "clearInterval", "Date"] });
      const session = sessionOf(40);
      for (const warmFirstMs of [undefined, 1_500]) {
        const run = await openLongRun({ link, text: session.text, label: `claude ${session.toolCalls} calls, busy${warmFirstMs === undefined ? "" : `, warming ${warmFirstMs} ms before`}`, contention: true, ...(warmFirstMs === undefined ? {} : { warmFirstMs }) });
        console.log(openRow(run));
        console.log(`  updates: ${run.updates.map((update) => `${Math.round(update.at)}ms ${update.status} ${update.items} ${update.earlier}${update.mark >= 0 ? ` m${update.mark}` : ""}`).join(", ")}`);
        console.log(`  pane reads: ${run.paneReads.join(", ")}`);
        expect(firstDraw(run)).toBeDefined();
      }
    });
  }

  for (const link of ["near", "far"] as const) {
    it(`40 MB ending in a subagent still running (8 MB of its own lines), ${link}`, { timeout: 300_000 }, async () => {
      vi.useFakeTimers({ toFake: ["setTimeout", "clearTimeout", "setInterval", "clearInterval", "Date"] });
      const session = longRunSession(40 * megabyte, 7, { runningSubagentBytes: 8 * megabyte });
      const run = await openLongRun({ link, text: session.text, label: `claude ${session.toolCalls} calls, a subagent running` });
      console.log(openRow(run));
      console.log(`  updates: ${run.updates.map((update) => `${Math.round(update.at)}ms ${update.status} ${update.items} ${update.earlier}${update.mark >= 0 ? ` m${update.mark}` : ""}`).join(", ")}`);
      expect(firstDraw(run)).toBeDefined();
    });
  }

  for (const link of links) {
    it(`40 MB with the launch cache on show (written a few lines ago, and a long run ago), ${link}`, { timeout: 300_000 }, async () => {
      if (link !== "this Mac") vi.useFakeTimers({ toFake: ["setTimeout", "clearTimeout", "setInterval", "clearInterval", "Date"] });
      const session = sessionOf(40);
      const text = session.text;
      for (const shape of savedChats(text, (end) => savedAt(text, end))) {
        const run = await openLongRun({ link, text, label: `claude ${session.toolCalls} calls, ${shape.name}`, launchCache: shape.cache });
        const handover = firstDraw(run);
        console.log(openRow(run));
        console.log(
          `  cache: ${itemCount(shape.cache)} rows (the oldest ${shape.cache.turns[0]?.items[0]?.value.id}) on show from the open to the hand-over at ${handover === undefined ? "never" : Math.round(handover.at)} ms (${handover?.items ?? 0} items then); the line written at ${Math.round(run.marksWritten[0] ?? 0)} ms, while the cache showed, on screen ${Math.round(markDelay(run, 0) ?? NaN)} ms later`,
        );
        console.log(`  updates: ${run.updates.map((update) => `${Math.round(update.at)}ms ${update.payload.catchingUp === true ? "cache" : update.status} ${update.items} ${update.earlier}${update.mark >= 0 ? ` m${update.mark}` : ""}`).join(", ")}`);
        expect(handover).toBeDefined();
      }
    });
  }

  it("the saved chat's hand-over, 40 MB: when it comes, the frames until then, and the pane reads asked meanwhile with two panes warming", { timeout: 600_000 }, async () => {
    vi.useFakeTimers({ toFake: ["setTimeout", "clearTimeout", "setInterval", "clearInterval", "Date"] });
    const session = sessionOf(40);
    const text = session.text;
    const mb = (bytes: number): string => (bytes / megabyte).toFixed(2);
    const ms = (value: number | null): string => (value === null ? "never" : `${Math.round(value)}`);
    const row = (window: string, link: string, saved: string, quiet: HandOver, busy: HandOver): string =>
      `| ${window} | ${link} | ${saved} | ${ms(quiet.at)} | ${quiet.frames} (${Math.round(quiet.largest / 1_024)} KiB) | ${mb(quiet.covered)} | ${mb(quiet.wire)} | ${ms(busy.at)} | ${busy.warmingFrames} | ${busy.paneReads} | ${ms(busy.slowestPaneRead)} |`;
    const rows = [
      "| window frames | link | saved | hand-over ms | frames to it (largest) | MB covered | MB on the wire | busy: hand-over ms | busy: warming frames before it | busy: pane reads asked before it | busy: slowest of them ms |",
      "|---|---|---|---|---|---|---|---|---|---|---|",
    ];
    // The window's frame size: 512 KiB is today's (every frame ordinary), then the sizes tried; the budget the app's.
    const windows = [512 * 1_024, 1_024 * 1_024, 2 * 1_024 * 1_024, 4 * 1_024 * 1_024].map((frameBytes) => ({
      name: frameBytes === 512 * 1_024 ? "512 KiB (today)" : `${frameBytes / (1_024 * 1_024)} MiB`,
      feedOptions: { handOverFrames: { ...standardHandOverFrames, frameBytes } },
    }));
    for (const window of windows) {
      for (const link of ["near", "far"] as const) {
        for (const shape of savedChats(text, (end) => savedAt(text, end))) {
          const label = `claude ${session.toolCalls} calls, ${shape.name}`;
          const feedOptions = window.feedOptions;
          const quiet = handOverOf(await openLongRun({ link, text, label, launchCache: shape.cache, feedOptions }));
          const busy = handOverOf(await openLongRun({ link, text, label: `${label}, busy`, launchCache: shape.cache, contention: true, feedOptions }));
          rows.push(row(window.name, link, shape.name.replace("cache written ", ""), quiet, busy));
          expect(quiet.at).not.toBeNull();
          expect(busy.at).not.toBeNull();
        }
      }
    }
    console.log(rows.join("\n"));
  });

  it("40 MB Codex rollout, far", { timeout: 300_000 }, async () => {
    vi.useFakeTimers({ toFake: ["setTimeout", "clearTimeout", "setInterval", "clearInterval", "Date"] });
    const session = codexLongRun(40 * megabyte);
    const run = await openLongRun({ link: "far", text: session.text, format: "codex", label: `codex ${session.toolCalls} calls` });
    console.log(openRow(run));
    console.log(`  updates: ${run.updates.map((update) => `${Math.round(update.at)}ms ${update.status} ${update.items} ${update.earlier}${update.mark >= 0 ? ` m${update.mark}` : ""}`).join(", ")}`);
    expect(firstDraw(run)).toBeDefined();
  });
});
