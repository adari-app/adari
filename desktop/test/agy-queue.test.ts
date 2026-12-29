// Messages Antigravity CLI takes from its queue: joined by line breaks into one message of yours, with whatever else
// was queued or typed there; or put back in its box by a stop. No bubble of them stays "Queued" or turns "Not sent".
// The same cases as Tests/HerdrKitTests/AgyQueueTests.swift.

import { readFileSync } from "node:fs";
import path from "node:path";

import { describe, expect, it } from "vitest";

import { afterAgyStop, type ClaudeBoxSite } from "../src/main/herdr/claude-box";
import { queuedSends } from "../src/renderer/chat/take-back";
import { ChatTimelineBuilder } from "../src/shared/chat/builder";
import type { ChatTimeline } from "../src/shared/chat/model";
import { TranscriptParser } from "../src/shared/chat/parser";
import {
  agyInBoxLabel,
  linesHeld,
  notSentWhileWorkingMs,
  pendingLabel,
  PendingBackstop,
  PendingMessages,
} from "../src/shared/chat/pending";
import { claudeUser } from "./support/esc-queue-lines";
import { timelineOf } from "./support/chat-lines";

const key = "host/w1:p1";
const fixture = (name: string): string => readFileSync(path.join(__dirname, "../fixtures/agy", name), "utf8");
const recorded = fixture("queue-transcript-1.6.3.jsonl").trimEnd().split("\n");
const boxAfterEsc = fixture("queue-4-after-esc1-1.6.3.txt");

const t0 = Date.parse("2026-12-23T14:00:00.000Z");
const at = (seconds: number): string => new Date(t0 + seconds * 1_000).toISOString();
const line = (index: number, type: string, seconds: number, extra: Record<string, unknown>): string =>
  JSON.stringify({ step_index: index, source: type === "USER_INPUT" ? "USER_EXPLICIT" : "MODEL", type, status: "DONE", created_at: at(seconds), ...extra });
const you = (index: number, seconds: number, text: string): string => line(index, "USER_INPUT", seconds, { content: `<USER_REQUEST>\n${text}\n</USER_REQUEST>` });
const works = (index: number, seconds: number): string =>
  line(index, "PLANNER_RESPONSE", seconds, { tool_calls: [{ name: "run_command", args: { CommandLine: '"make"' } }] });
const canceled = (index: number, seconds: number, type = "GENERIC"): string => line(index, type, seconds, { status: "CANCELED" });

function agy(lines: readonly string[]): ChatTimeline {
  const parser = new TranscriptParser("antigravity");
  const builder = new ChatTimelineBuilder();
  lines.forEach((text, index) => builder.apply(parser.parse(text, index).events, index));
  return builder.timeline;
}

/** A pane whose agent works on the first message, with `texts` sent from Chat meanwhile, ten seconds apart. */
function queued(texts: readonly string[], kind = "agy", start: readonly string[] = [you(0, 0, "start"), works(1, 1)]) {
  const store = new PendingMessages();
  store.observe(key, agy(start));
  const ids = texts.map((text, index) => {
    const id = store.add(key, text, t0 + (10 + index * 10) * 1_000, null, false, kind);
    store.delivered(id);
    return id;
  });
  return { store, ids, start, left: () => store.forPane(key).map((item) => item.text), show: (...more: string[]) => store.observe(key, agy([...start, ...more])) };
}
const label = (store: PendingMessages): string[] => store.forPane(key).map((item) => pendingLabel(item, true, t0 + 60_000));

const one = "First thing to look at.\n\nIt has a second paragraph.\n\nAnd a third one.";
const two = "Then the second thing.";
const three = "A third message.";
const four = "The fourth message.\n\nWith more  words below.\n\nAnd its end";

describe("Antigravity CLI's joined queue", () => {
  it("settles each bubble into the message that holds its text among another program's", () => {
    const { left, show } = queued([one, two]);
    show(you(2, 60, `A line another program typed\n${one}\n${two}`));
    expect(left()).toEqual([]);
  });

  it("settles what a message after a stop holds whole, and drops the one edited in the box", () => {
    const { store, left, show } = queued([three, four]);
    const lines = [canceled(2, 2), canceled(3, 2), you(4, 60, `${three}\n${four} and more words typed after it`)];
    show(...lines);
    expect(left()).toEqual([]);
    store.markNotSent(key);
    expect(left()).toEqual([]);
  });

  it("follows the recorded conversation", () => {
    const store = new PendingMessages();
    const sent = (text: string, time: string): void => store.delivered(store.add(key, text, Date.parse(time), null, false, "agy"));
    store.observe(key, agy(recorded.slice(0, 1)));
    sent("queued alpha: name one color", "2026-12-23T14:26:25Z");
    sent("queued beta: name one animal\n\nsecond paragraph of beta", "2026-12-23T14:26:28Z");
    store.observe(key, agy(recorded.slice(0, 2)));
    expect(label(store)).toEqual(["", ""]);
    store.observe(key, agy(recorded.slice(0, 3)));
    expect(store.forPane(key)).toEqual([]);
    sent("queued gamma: name one city", "2026-12-23T14:26:40Z");
    sent("queued delta: name one river", "2026-12-23T14:26:42Z");
    store.observe(key, agy(recorded.slice(0, 6)));
    expect(label(store)).toEqual(["Queued", "Queued"]);
    store.observe(key, agy(recorded));
    expect(store.forPane(key)).toEqual([]);
  });

  it("needs a stretch for each send of the same words, the oldest first", () => {
    const { store, ids, show } = queued(["go on", "go on"]);
    show(you(2, 60, "typed there\ngo on"));
    expect(store.forPane(key).map((item) => item.id)).toEqual([ids[1]]);
    show(you(2, 60, "typed there\ngo on"), works(3, 61), you(4, 70, "go on\ntyped again"));
    expect(store.forPane(key)).toEqual([]);
    const both = queued(["go on", "go on"]);
    both.show(you(2, 60, "go on\ntyped there\ngo on"));
    expect(both.left()).toEqual([]);
  });

  it("never settles yes on yes please, only on a line that is yes", () => {
    const { left, show } = queued(["yes"]);
    show(you(2, 60, "yes please\nand no, yes"));
    expect(left()).toEqual(["yes"]);
    show(you(2, 60, "yes please\nand no, yes"), works(3, 61), you(4, 70, "yes please\nyes"));
    expect(left()).toEqual([]);
    expect(linesHeld("yes please\nyes", ["yes", "yes"])).toEqual([true, false]);
  });

  it("never settles into a message that was there before the send", () => {
    const { left, show } = queued(["go on"], "agy", [you(0, 0, "typed\ngo on"), works(1, 1)]);
    show();
    expect(left()).toEqual(["go on"]);
  });
});

describe("Antigravity CLI's queue after a stop", () => {
  it("is not queued, not counted and never Not sent while no message followed", () => {
    const { store, left, show } = queued([three, four]);
    expect(label(store)).toEqual(["Queued", "Queued"]);
    show(canceled(2, 2));
    expect(left()).toEqual([three, four]);
    expect(label(store)).toEqual(["", ""]);
    expect(store.forPane(key).map((item) => pendingLabel(item, false, t0 + 60_000))).toEqual(["", ""]);
    expect(queuedSends(store.forPane(key), "")).toEqual([]);
    const timers: number[] = [];
    const backstop = new PendingBackstop(store, (_run, ms) => timers.push(ms), () => undefined, () => t0 + notSentWhileWorkingMs * 2);
    backstop.watch(key, "working", () => Promise.resolve(null));
    backstop.watch(key, "idle", () => Promise.resolve(null));
    expect(timers).toEqual([]);
    expect(store.markNotSent(key)).toBe(false);
  });

  it("takes back a Not sent said before the record showed the stop", () => {
    const { store, show } = queued([three]);
    store.markNotSent(key);
    show(canceled(2, 2));
    expect(label(store)).toEqual([""]);
  });

  it("goes with a later message that holds none of it", () => {
    const { left, show } = queued([three, four]);
    show(canceled(2, 2), you(3, 60, "something else"));
    expect(left()).toEqual([]);
  });

  it("stays queued with a stop from before it went, and without a stop", () => {
    const { store, left, show } = queued([three], "agy", [you(0, 0, "start"), works(1, 1), canceled(2, 2), you(3, 5, "again"), works(4, 6)]);
    show(you(5, 60, "something else"));
    expect(left()).toEqual([three]);
    expect(label(store)).toEqual(["Queued"]);
    expect(store.markNotSent(key, t0 + 20_000)).toBe(true);
  });

  describe("a send from Chat typed behind what the stop put back in the box", () => {
    /** `three` and `four` stopped in the box, then `texts` sent from Chat; the record goes on with `more`. */
    const behind = (texts: readonly string[], old: readonly string[] = [three, four]) => {
      const pane = queued(old);
      pane.show(canceled(2, 2));
      texts.forEach((text, index) => pane.store.delivered(pane.store.add(key, text, t0 + (50 + index) * 1_000, null, false, "agy")));
      return { ...pane, show: (...more: string[]) => pane.show(canceled(2, 2), ...more) };
    };

    it("settles with the old ones, of one line or several", () => {
      for (const text of ["yes", "New words.\n\nAnd a second  paragraph"]) {
        const { store, left, show } = behind([text]);
        expect(label(store)).toEqual(["", "", "Queued"]);
        show(you(3, 60, `${three}\n${four}${text}`));
        expect(left()).toEqual([]);
      }
    });

    it("stays behind an unrelated text", () => {
      for (const before of ["say ", "say", `${three}\nsomething else `, `${three}\n${four} and more typed `, `${three}\nxx${two}`]) {
        const { left, show } = behind(["yes"], [three, two]);
        show(you(3, 60, `${before}yes`));
        expect(left()).toEqual(["yes"]);
      }
    });

    it("stays when its words are not the end, and in any message but the first after the stop", () => {
      const { left, show } = behind(["yes"]);
      show(you(3, 60, `${three}\n${four}yes please`));
      expect(left()).toEqual(["yes"]);
      show(you(3, 60, `${three}\n${four}yes please`), works(4, 61), you(5, 70, `${four}yes`));
      expect(left()).toEqual(["yes"]);
    });

    it("stays when no stop put the older one back", () => {
      const { left, show } = queued([three, "yes"]);
      show(you(2, 60, `${three}yes`));
      expect(left()).toEqual([three, "yes"]);
    });

    it("leaves a second one sent right after for its own message, the same words too", () => {
      for (const second of ["and this", "yes"]) {
        const { store, left, show } = behind(["yes", second]);
        const first = you(3, 60, `${three}\n${four}yes`);
        show(first, works(4, 61));
        expect(left()).toEqual([second]);
        expect(label(store)).toEqual(["Queued"]);
        show(first, works(4, 61), you(5, 70, second));
        expect(left()).toEqual([]);
      }
    });
  });

  it("says it is still in the box when the read after Stop saw it there", async () => {
    const texts = ["queued alpha: name one color", "queued beta: name one animal\n\nsecond paragraph of beta"];
    const { store, left, show } = queued([...texts, "not in the box"]);
    const pressed: unknown[] = [];
    const site: ClaudeBoxSite = { read: async () => boxAfterEsc, keys: async (keys) => void pressed.push(keys), wait: async () => undefined };
    const found = await afterAgyStop(site, texts[1]!, undefined, undefined, store.afterEscTexts(key));
    expect(found).toEqual({ cancelled: null, cleared: false, held: texts });
    expect(await afterAgyStop(site, null, undefined, undefined, texts)).toEqual(found);
    expect(pressed).toEqual([]);
    store.heldInBox(key, found.held!);
    expect(label(store)).toEqual([agyInBoxLabel, agyInBoxLabel, "Queued"]);
    expect(queuedSends(store.forPane(key), "").map((item) => item.text)).toEqual(["not in the box"]);
    show(canceled(2, 2), you(3, 60, "something else"));
    expect(left()).toEqual([]);
  });
});

type Send = readonly [text: string, seconds: number];
type Row = readonly ["stop"] | readonly ["works", number] | readonly ["you", number, string];
/** The sends; the rows read before the later sends; those; the rows after; what is left, with its label. The Swift twin has the same. */
const cases: [string, Send[], Row[], Send[], Row[], [string, string][]][] = [
  ["another program's line and two bubbles in one message", [["one line\n\nand its end", 4], ["two", 5]], [], [], [["you", 12, "typed there\none line\n\nand its end\ntwo"]], []],
  ["words typed after the last one in the box", [["three", 4], ["four", 5]], [], [], [["stop"], ["you", 12, "three\nfour and more"]], []],
  ["a stop and no message", [["three", 4]], [], [], [["stop"]], [["three", ""]]],
  ["a stop and a message that holds none of it", [["three", 4], ["four", 5]], [], [], [["stop"], ["you", 12, "something else"]], []],
  ["the same words twice and one line of them", [["go on", 4], ["go on", 5]], [], [], [["you", 12, "typed there\ngo on"]], [["go on", "Queued"]]],
  ["yes and yes please", [["yes", 4]], [], [], [["you", 12, "yes please\nand no, yes"]], [["yes", "Queued"]]],
  ["two sent after a restart, the stop not read yet", [["old A", 4], ["old B", 5], ["continue", 12], ["also test on iPad", 14]], [], [], [["stop"], ["you", 12, "old A\nold Bcontinue"]], [["also test on iPad", "Queued"]]],
  ["the same, and a second stop", [["old A", 4], ["old B", 5], ["continue", 12], ["also test on iPad", 14]], [], [], [["stop"], ["you", 12, "old A\nold Bcontinue"], ["works", 13], ["stop"]], [["also test on iPad", ""]]],
  ["the same with the first stop read before the restart", [["old A", 4], ["old B", 5]], [["stop"]], [["continue", 12], ["also test on iPad", 14]], [["you", 12, "old A\nold Bcontinue"], ["works", 13], ["stop"]], [["also test on iPad", ""]]],
  ["a line the one typed behind has is no other's", [["old", 4]], [["stop"]], [["please run\nnpm test", 12], ["npm test", 14]], [["you", 12, "oldplease run\nnpm test"]], [["npm test", "Queued"]]],
  ["and that other one goes with its own message", [["old", 4]], [["stop"]], [["please run\nnpm test", 12], ["npm test", 14]], [["you", 12, "oldplease run\nnpm test"], ["works", 13], ["you", 20, "npm test"]], []],
  ["the words of one in the box sent again later", [["yes", 4]], [["stop"]], [["go", 12], ["yes", 14]], [["you", 12, "yesgo"], ["you", 20, "yes"]], []],
  ["one in the box never looks past the first message", [["run tests", 4]], [["stop"]], [["run tests", 12]], [["you", 10, "new plan"], ["you", 18, "notes\nrun tests"]], []],
  ["one sent long after the message that followed the stop", [["much later", 200]], [], [], [["stop"], ["you", 12, "resumed long ago"]], [["much later", "Queued"]]],
  ["one in the box typed over and sent alone", [["old", 4]], [["stop"]], [["new", 12]], [["you", 12, "new"]], []],
  ["one sent as the message is dated is not from before it", [["old", 4], ["next", 12]], [], [], [["stop"], ["you", 12, "old"]], [["next", "Queued"]]],
];

describe("the record read in one piece or row by row ends the same", () => {
  for (const [name, sends, seen, later, after, expected] of cases) {
    for (const piece of [true, false]) {
      it(`${name}, ${piece ? "in one piece" : "row by row"}`, () => {
        const store = new PendingMessages();
        const lines = [you(0, 0, "start"), works(1, 1)];
        const read = (rows: readonly Row[]): void => {
          for (const row of rows) {
            const index = lines.length;
            lines.push(row[0] === "stop" ? canceled(index, 2) : row[0] === "works" ? works(index, row[1]) : you(index, row[1], row[2]));
            if (!piece) store.observe(key, agy(lines));
          }
          store.observe(key, agy(lines));
        };
        const send = (all: readonly Send[]): void => {
          for (const [text, seconds] of all) store.delivered(store.add(key, text, t0 + seconds * 1_000, null, false, "agy"));
        };
        read([]);
        send(sends);
        read(seen);
        send(later);
        read(after);
        read([]);
        expect(store.forPane(key).map((item, index) => [item.text, label(store)[index]])).toEqual(expected);
      });
    }
  }
});

describe("the stop in Antigravity CLI's record", () => {
  it("is one stop per turn, of an unknown time, its step still unrecognised", () => {
    const parser = new TranscriptParser("antigravity");
    const results = [you(0, 0, "start"), works(1, 1), canceled(2, 2), canceled(3, 2, "PLANNER_RESPONSE"), you(4, 9, "again"), canceled(2, 2), canceled(5, 10)].map((text) => parser.parse(text));
    const stops = results.map((result) => result.events.flatMap((event) => (event.type === "notice" ? [[event.notice.id, event.notice.time]] : [])));
    expect(stops).toEqual([[], [], [["agy-2/stop", null]], [], [], [], [["agy-5/stop", null]]]);
    expect(results[2]!.outcome).toEqual({ kind: "unknown", type: "GENERIC:CANCELED" });
  });
});

describe("every other agent", () => {
  for (const kind of ["claude", "codex"]) {
    it(`keeps a ${kind} bubble when the joined message holds other text too`, () => {
      const store = new PendingMessages();
      const start = [claudeUser("w1", "w0", "start", at(0), { promptSource: "typed" })];
      store.observe(key, timelineOf(start).timeline);
      for (const text of [three, two]) store.delivered(store.add(key, text, t0 + 10_000, null, false, kind));
      store.observe(key, timelineOf([...start, claudeUser("w2", "w1", `typed there\n${three}\n${two}`, at(60), { promptSource: "typed" })]).timeline);
      expect(store.forPane(key).map((item) => item.text)).toEqual([three, two]);
      expect(label(store)).toEqual(["Queued", "Queued"]);
    });
  }
});
