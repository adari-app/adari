// A message the user sent while Claude
// worked, as Claude Code 2.1.31x writes it now: a `queue-operation` enqueue
// (with the text) and dequeue (without), then, after the turn ends, a `user`
// line with `promptSource: "queued"`, `origin.kind: "human"` and `turnOrigin:
// "human"` (no `queued_command` attachment). It is their message: shown at its
// place once, and the pending bubble for it clears. Lines another session or
// the harness queued stay the harness's. Hand-built in Claude Code's
// shapes, invented ids and times.

import { describe, expect, it } from "vitest";

import { ChatTimelineBuilder } from "../src/shared/chat/builder";
import { lineAuthor } from "../src/shared/chat/claude-parser";
import { turnFooter, turnRows, workedForText, type ChatTimeline } from "../src/shared/chat/model";
import { TranscriptParser } from "../src/shared/chat/parser";
import { PendingMessages, userMessages } from "../src/shared/chat/pending";
import { buildTailPatch } from "../src/shared/chat/shelf";
import { ChatUpdates, pendingMessages } from "../src/renderer/chat/chat-state";
import { takeBackAfterStop } from "../src/renderer/chat/esc-back";
import { queuedSends } from "../src/renderer/chat/take-back";
import { at, claudePath, eventually, FakeTranscriptReader, json, liveFeed, queued, reply, result, session, shown, stamp, timelineOf, tool, user } from "./support/chat-lines";

type JSONValue = string | number | boolean | null | JSONValue[] | { [key: string]: JSONValue };

const typedFields: Record<string, JSONValue> = { promptSource: "typed", turnOrigin: "human", origin: { kind: "human" }, permissionMode: "auto" };
const queuedFields: Record<string, JSONValue> = {
  promptSource: "queued",
  turnOrigin: "human",
  origin: { kind: "human" },
  permissionMode: "auto",
  turnPosition: { index: 1 },
};

const enqueue = (text: string, second: number): string =>
  json({ type: "queue-operation", operation: "enqueue", timestamp: stamp(second), sessionId: session, content: text });
const dequeue = (second: number): string => json({ type: "queue-operation", operation: "dequeue", timestamp: stamp(second), sessionId: session });
const system = (subtype: string, uuid: string, second: number): string =>
  json({ type: "system", subtype, uuid, timestamp: stamp(second), sessionId: session, isSidechain: false, isMeta: false });

const sent = "it works esc and sending me down";

describe("Claude pulls the queue into Terminal", () => {
  const key = "host/pane";
  const before = [user("start", "u1", 0), reply("Working.", "a1", 1)];
  const pop = (content: string | null, time: number | null = 10) =>
    json({ type: "queue-operation", operation: "popAll", content, timestamp: time === null ? null : stamp(time), sessionId: session });
  const timeline = (...lines: string[]) => timelineOf([...before, ...lines]).timeline;

  it("publishes a pop-only patch, clears eso immediately, then shows the edited aso message once", async () => {
    const original = "just figure out how eso should be done properly";
    const edited = original.replace("eso", "aso");
    const reader = new FakeTranscriptReader();
    const feed = await liveFeed([...before, enqueue(original, 9), ""].join("\n"), { reader });
    const updates = new ChatUpdates();
    const follow = updates.follow("host", "pane");
    const event = { hostId: "host", paneId: "pane", state: { status: "live" } as const, follow, caughtUp: true };
    try {
      const baseline = feed.timeline;
      updates.receive({ ...event, timeline: baseline, tailEpoch: "one" });
      pendingMessages.delivered(pendingMessages.add(key, original, at(9) * 1000));
      expect(queuedSends(pendingMessages.forPane(key), "")).toHaveLength(1);
      reader.append(claudePath, pop(original) + "\n");
      expect(await eventually(() => feed.timeline.queuePopped?.length === 1)).toBe(true);
      const patch = buildTailPatch(baseline.turns, feed.timeline, "one", 1)!;
      expect(patch.tailTurns).toEqual([]);
      expect(patch.queuePopped).toMatchObject([{ content: original, time: at(10), afterItemId: baseline.turns.at(-1)!.items.at(-1)!.value.id }]);
      updates.receive({ ...event, timeline: { ...baseline, turns: [] }, tailPatch: patch });
      expect(updates.forPane("host", "pane")!.timeline.turns).toBe(baseline.turns);
      expect(pendingMessages.forPane(key)).toEqual([]);
      reader.append(claudePath, user(edited, "u2", 11, typedFields) + "\n");
      expect(await eventually(() => feed.timeline.turns.length === 2)).toBe(true);
      updates.receive({ ...event, timeline: feed.timeline });
      expect(shown(updates.forPane("host", "pane")!.timeline)).toEqual(["user:start", "agent:Working.", "user:" + edited]);
      expect(pendingMessages.takenBackFor(key).size).toBe(0);
      expect(queuedSends(pendingMessages.forPane(key), "")).toEqual([]);
    } finally {
      feed.stop();
      updates.unfollow("host", "pane", follow);
      pendingMessages.clear();
    }
  });

  it("excludes baseline pops, older placements and stale timestamps, including on identical resends", () => {
    const store = new PendingMessages();
    const history = pop("hello", null);
    store.observe(key, timeline(history));
    store.delivered(store.add(key, "hello", at(200) * 1000));
    store.observe(key, timeline(history, pop("hello", 79)));
    expect(store.forPane(key)).toHaveLength(1);
    store.observe(key, timelineOf([pop(null, 201), ...before, history]).timeline);
    expect(store.forPane(key)).toHaveLength(1);
    store.observe(key, timeline(history, pop("hello", 79), pop("hello", null)));
    expect(store.forPane(key)).toHaveLength(0);
  });

  it("matches joined sends, leaves other text, and consumes each pop only once across snapshots", () => {
    const store = new PendingMessages();
    store.observe(key, timeline());
    for (const text of ["repeat", "repeat", "first", "second", "third"]) store.delivered(store.add(key, text, at(9) * 1000));
    const next = timeline(pop("repeat"), pop(" first\r\nsecond "), pop("not third"));
    store.observe(key, next);
    store.observe(key, next);
    expect(store.forPane(key).map((item) => item.text)).toEqual(["repeat", "third"]);
  });

  it("without a live baseline only a strictly newer pop counts, including when the receipt comes late", () => {
    const store = new PendingMessages();
    const released: string[] = [];
    store.onReleased((item) => released.push(item.id));
    store.add(key, "old", at(9) * 1000);
    const id = store.add(key, "new", at(9) * 1000);
    store.observe(key, timeline(pop("old", 9), pop("old", null), pop("new", 10)));
    store.typed(id, { check: "check", kept: "copy" });
    expect(released).toEqual([id]);
    expect(store.forPane(key).map((item) => item.text)).toEqual(["old"]);
  });

  it("does not reuse a historical pop with the same text and timestamp at the same anchor", () => {
    const store = new PendingMessages();
    const history = pop("hello");
    store.observe(key, timeline(history));
    store.delivered(store.add(key, "hello", at(10) * 1000));
    store.observe(key, timeline(history));
    expect(store.forPane(key)).toHaveLength(1);
    store.observe(key, timeline(history, history));
    expect(store.forPane(key)).toHaveLength(0);
  });

  it("a bare pop retires sent and checking bubbles only in this pane, leaving in-flight sending, shell, and failed sends alone", () => {
    const store = new PendingMessages();
    store.observe(key, timeline());
    store.delivered(store.add(key, "failed", at(5) * 1000));
    store.markNotSent(key);
    store.delivered(store.add(key, "!pwd", at(6) * 1000, null, false, "claude"));
    const inFlight = store.add(key, "sending", at(7) * 1000);
    const checking = store.add(key, "checking", at(7) * 1000);
    store.typed(checking, { check: "c-1", kept: "k-1" });
    store.delivered(store.add(key, "queued", at(8) * 1000));
    store.add("host/other", "unrelated", at(9) * 1000);
    const withBarePop = timeline(pop(null, 10));
    store.observe(key, withBarePop);
    expect(store.forPane(key).map((item) => item.text)).toEqual(["failed", "!pwd", "sending"]);
    expect(store.forPane("host/other")).toHaveLength(1);
    // Once the in-flight send is later delivered, the already-seen bare pop still does not retroactively retire it.
    store.delivered(inFlight);
    store.observe(key, withBarePop);
    expect(store.forPane(key).map((item) => item.text)).toEqual(["failed", "!pwd", "sending"]);
  });

  it("does not let a delayed popAll after take-back retire a quick identical resend or a newer send on null popAll", () => {
    const store = new PendingMessages();
    store.observe(key, timeline());
    const first = store.add(key, "again", at(100) * 1000);
    store.delivered(first);
    // Take-back retired the first bubble directly before the 1s feed poll delivered its popAll.
    store.dismissQueued(key, first, true);
    const resend = store.add(key, "again", at(101) * 1000);
    store.delivered(resend);
    store.observe(key, timeline(pop("again", 100)));
    expect(store.forPane(key).map((item) => item.id)).toEqual([resend]);
    // A subsequent genuine manual pull of the resend still retires it.
    store.observe(key, timeline(pop("again", 100), pop("again", 102)));
    expect(store.forPane(key)).toEqual([]);

    // Delayed null popAll written before a newer send at an unchanged anchor must not retire the newer send.
    const bare = new PendingMessages();
    bare.observe(key, timeline());
    const newer = bare.add(key, "fresh", at(200) * 1000);
    bare.delivered(newer);
    bare.observe(key, timeline(pop(null, 199)));
    expect(bare.forPane(key).map((item) => item.id)).toEqual([newer]);
    // Delayed named popAll written 10s before a send at an unchanged anchor also stays ignored (no 120s negative slack).
    bare.observe(key, timeline(pop(null, 199), pop("fresh", 190)));
    expect(bare.forPane(key).map((item) => item.id)).toEqual([newer]);
    // A delayed null popAll after take-back + quick resend consumes the take-back credit instead of retiring the resend.
    const taken = bare.add(key, "temp", at(201) * 1000);
    bare.delivered(taken);
    bare.dismissQueued(key, taken, true);
    const quick = bare.add(key, "after takeback", at(202) * 1000);
    bare.delivered(quick);
    bare.observe(key, timeline(pop(null, 199), pop("fresh", 190), pop(null, 202)));
    expect(bare.forPane(key).map((item) => item.id)).toEqual([newer, quick]);
  });

  it("never hides an already-answered user row on afterStop when a newer queued copy was retired by popAll", () => {
    const store = new PendingMessages();
    const initial = timeline();
    store.observe(key, initial);
    const first = store.add(key, "continue", at(5) * 1000);
    store.delivered(first);
    const answered = timeline(user("continue", "u2", 6, typedFields), reply("Done.", "a2", 7));
    store.observe(key, answered);
    expect(store.forPane(key)).toEqual([]);

    // Queue a second "continue", retire its bubble via popAll while the text remains in Claude's input box.
    const second = store.add(key, "continue", at(9) * 1000);
    store.delivered(second);
    store.observe(key, timeline(user("continue", "u2", 6, typedFields), reply("Done.", "a2", 7), pop("continue", 10)));
    expect(store.forPane(key)).toEqual([]);

    // Subsequent Stop finds "continue" in Claude's box: composer recovers it, and the answered "u2" row stays visible.
    let draft = "";
    const took = takeBackAfterStop(
      {
        drafts: { get: () => ({ text: draft }), edit: (_k, next) => void (draft = next) },
        pending: store,
        landing: () => undefined,
        note: () => undefined,
      },
      key,
      { cancelled: "continue", cleared: true },
    );
    expect(took).toBe(true);
    expect(draft).toBe("continue");
    expect(store.takenBackFor(key).has("u2")).toBe(false);
  });

  it("retires a restored sent/proved queued image bubble on a fresh post-reload popAll while ignoring pre-reload pops", () => {
    const store = new PendingMessages();
    const scope = { terminalID: "t-1", session };
    const released: { id: string; kept?: string }[] = [];
    store.onReleased((item) => released.push({ id: item.id, ...(item.kept === undefined ? {} : { kept: item.kept }) }));
    store.reconcile(new Map([[key, scope]]), () => true);
    const imgText = "check this /fake/uploads/a.png";
    store.restore(
      [
        {
          id: "kept-img-1",
          hostId: "host",
          paneId: "pane",
          text: imgText,
          terminalID: "t-1",
          session,
          sentAt: at(9) * 1000,
          outcome: "taken",
          history: { anchor: "a1" },
        },
      ],
      at(15) * 1000,
    );
    expect(store.forPane(key)).toHaveLength(1);
    expect(store.forPane(key)[0]).toMatchObject({ state: "sent", proved: true, restored: true });

    // First live snapshot carries a pre-reload pop at the saved anchor: establishes baseline and stays ignored.
    const preReloadPop = pop("check this [Image #1]", 10);
    store.observe(key, timeline(preReloadPop));
    expect(store.forPane(key)).toHaveLength(1);
    expect(released).toEqual([]);

    // Replaying the same snapshot still ignores the pre-reload pop.
    store.observe(key, timeline(preReloadPop));
    expect(store.forPane(key)).toHaveLength(1);
    expect(released).toEqual([]);

    // A fresh post-reload popAll (after manual Up + edit) retires the restored bubble and releases its kept copy.
    const postReloadPop = pop("check this [Image #2]", 20);
    store.observe(key, timeline(preReloadPop, postReloadPop));
    expect(store.forPane(key)).toEqual([]);
    expect(released).toHaveLength(1);
    expect(released[0]?.kept).toBe("kept-img-1");
  });

  it("ignores timer envelopes and keeps only 32 pulls, with independent builder snapshots", () => {
    const parser = new TranscriptParser("claude");
    const builder = new ChatTimelineBuilder();
    builder.apply(parser.parseText(pop("<task-notification>Fallback timer</task-notification>")));
    expect(builder.timeline.queuePopped).toBeUndefined();
    for (let i = 0; i < 33; i += 1) builder.apply(parser.parse(pop(String(i)), i * 1000).events);
    const snapshot = builder.timeline;
    expect(snapshot.turns).toEqual([]);
    expect(snapshot.queuePopped).toHaveLength(32);
    expect(snapshot.queuePopped?.[0]?.content).toBe("1");
    const copy = builder.clone();
    copy.apply(parser.parse(pop("x".repeat(80_000)), 34_000).events);
    expect(copy.timeline.queuePopped?.at(-1)?.content).toHaveLength(80_000);
    expect(snapshot.queuePopped?.at(-1)?.content).toBe("32");
  });
});

/** The user sends "h"; nine seconds on, while that turn runs, they send `sent`; the turn ends; Claude Code writes the queued line. */
const lines = [
  user("h", "u1", 0, typedFields),
  reply("Working on h.", "a1", 2),
  enqueue(sent, 9),
  reply("Done with h.", "a2", 9, true),
  dequeue(10),
  system("stop_hook_summary", "s1", 10),
  system("turn_duration", "s2", 10),
  user(sent, "u2", 10, queuedFields),
  reply("Glad it works.", "a3", 12, true),
];

describe("a queued message is the user's", () => {
  it("reads promptSource queued with a human origin or turnOrigin as typed", () => {
    expect(lineAuthor(queuedFields as never)).toBe("typed");
    expect(lineAuthor({ promptSource: "queued", origin: { kind: "human" } })).toBe("typed");
    expect(lineAuthor({ promptSource: "queued", turnOrigin: "human" })).toBe("typed");
  });

  it("keeps the harness's queued lines the harness's", () => {
    expect(lineAuthor({ promptSource: "queued", origin: { kind: "peer" }, turnOrigin: "peer" })).toBe("harness");
    expect(lineAuthor({ promptSource: "queued", turnOrigin: "system" })).toBe("harness");
    expect(lineAuthor({ promptSource: "queued", origin: { kind: "human" }, turnOrigin: "peer" })).toBe("harness");
    expect(lineAuthor({ promptSource: "queued" })).toBe("harness");
    expect(lineAuthor({ ...queuedFields, isMeta: true } as never)).toBe("harness");
    expect(lineAuthor({ ...queuedFields, commandMode: "task-notification" } as never)).toBe("harness");
  });

  it("shows it at its place once, the transcript read cold (reload)", () => {
    const { timeline, stats } = timelineOf(lines);
    expect(shown(timeline)).toEqual(["user:h", "agent:Working on h.", "agent:Done with h.", `user:${sent}`, "agent:Glad it works."]);
    expect(timeline.turns.length).toBe(2);
    expect(stats.skippedTypes.get("queue-operation")).toBe(2);
  });

  it("does not show a queued line from another session, nor the harness's", () => {
    const peer = user("A note from another session", "m1", 10, {
      promptSource: "queued",
      turnOrigin: "peer",
      origin: { kind: "peer", from: "uds:/tmp/cc-socks/41.sock" },
    });
    const meta = user("Context for the agent", "m2", 11, { ...queuedFields, isMeta: true });
    const notified = user("Background task finished", "m3", 12, { ...queuedFields, commandMode: "task-notification" });
    expect(userMessages(timelineOf([user("h", "u1", 0, typedFields), peer, meta, notified]).timeline).map((message) => message.text)).toEqual(["h"]);
  });

  it("shows it once when it is written both as a queued_command attachment and as the queued user line", () => {
    const { timeline, stats } = timelineOf([
      user("h", "u1", 0, typedFields),
      reply("Working on h.", "a1", 2),
      queued(sent, "q1", "u2", 9),
      reply("Done with h.", "a2", 9, true),
      user(sent, "u2", 10, queuedFields),
    ]);
    expect(userMessages(timeline).map((message) => message.text)).toEqual(["h", sent]);
    expect(stats.skippedTypes.get("user/queued-twice")).toBe(1);
  });

  it("clears its pending bubble when the lines arrive (live)", () => {
    const key = "host/w1:p1";
    const store = new PendingMessages();
    const before = lines.slice(0, 2);
    store.observe(key, timelineOf(before).timeline);
    store.add(key, sent, at(9) * 1_000);
    expect(store.forPane(key).length).toBe(1);
    // The enqueue and the turn's end: nothing of the user's yet, the bubble stays.
    store.observe(key, timelineOf(lines.slice(0, 7)).timeline);
    expect(store.forPane(key).length).toBe(1);
    store.observe(key, timelineOf(lines).timeline);
    expect(store.forPane(key)).toEqual([]);
  });
});

// A second pane, the same cause: message 1, a command and a reply;
// message 2 sent while that turn ran; then a command and a reply to message 2.
// The chat is the two turns the user would see had they typed both: each bubble
// at its place, each turn's command row, one "Worked for" per turn, the replies;
// no pending bubble left, no doubled or adjacent "Worked for".
describe("a message sent while a turn runs: the whole timeline", () => {
  const second = "and the footer too";
  const measured = (sec: number, ms: number): string =>
    json({ type: "system", subtype: "turn_duration", durationMs: ms, uuid: `sys-${sec}`, timestamp: stamp(sec), sessionId: session, isSidechain: false, isMeta: false });
  const firstTurn = [user("check the header", "u1", 0, typedFields), tool("toolu_1", "swift test", "a1", 2)];
  const queuedLines = [
    ...firstTurn,
    enqueue(second, 20),
    result("toolu_1", "Executed 12 tests", "r1", 25),
    reply("The header is fine.", "a2", 30, true),
    dequeue(30),
    system("stop_hook_summary", "s1", 30),
    measured(30, 30_000),
    user(second, "u2", 30, queuedFields),
    tool("toolu_2", "swift build", "a3", 32),
    result("toolu_2", "Build complete", "r2", 40),
    reply("The footer is fine too.", "a4", 46, true),
    system("stop_hook_summary", "s2", 46),
    measured(46, 16_000),
  ];
  const typedLines = [
    ...firstTurn,
    result("toolu_1", "Executed 12 tests", "r1", 25),
    reply("The header is fine.", "a2", 30, true),
    system("stop_hook_summary", "s1", 30),
    measured(30, 30_000),
    user(second, "u2", 30, typedFields),
    tool("toolu_2", "swift build", "a3", 32),
    result("toolu_2", "Build complete", "r2", 40),
    reply("The footer is fine too.", "a4", 46, true),
    system("stop_hook_summary", "s2", 46),
    measured(46, 16_000),
  ];

  /** Every row Chat draws, turn by turn, each finished turn's "Worked for" last. */
  const rows = (timeline: ChatTimeline): string[] =>
    timeline.turns.flatMap((turn) => {
      const drawn = turnRows(turn).map((row) => {
        if (row.type === "folded") return "folded:" + row.folded.summary;
        const item = row.item;
        if (item.type === "user") return "user:" + item.value.text;
        if (item.type === "agentText") return "agent:" + item.value.markdown;
        return item.type;
      });
      const footer = turnFooter(turn);
      return footer === null ? drawn : [...drawn, workedForText(footer)];
    });

  const expected = [
    "user:check the header",
    "folded:Ran 1 command",
    "agent:The header is fine.",
    "Worked for 30s",
    "user:and the footer too",
    "folded:Ran 1 command",
    "agent:The footer is fine too.",
    "Worked for 16s",
  ];

  const noAdjacentWorkedFor = (drawn: readonly string[]): void => {
    for (let index = 1; index < drawn.length; index += 1) {
      expect(drawn[index - 1]!.startsWith("Worked for") && drawn[index]!.startsWith("Worked for")).toBe(false);
    }
  };

  it("reads the same two turns as when both are typed, cold", () => {
    const typedRows = rows(timelineOf(typedLines).timeline);
    expect(typedRows).toEqual(expected);
    const queuedRows = rows(timelineOf(queuedLines).timeline);
    expect(queuedRows).toEqual(typedRows);
    noAdjacentWorkedFor(queuedRows);
  });

  it("reads the same live, line by line, and leaves no pending bubble", () => {
    const key = "host/w1:p2";
    const store = new PendingMessages();
    const parser = new TranscriptParser("claude");
    const builder = new ChatTimelineBuilder();
    queuedLines.forEach((line, index) => {
      builder.apply(parser.parseText(line));
      store.observe(key, builder.timeline);
      // The user sends message 2 while the first command runs (before the enqueue line).
      if (index === firstTurn.length - 1) store.add(key, second, at(19) * 1_000);
      noAdjacentWorkedFor(rows(builder.timeline));
    });
    expect(rows(builder.timeline)).toEqual(expected);
    expect(store.forPane(key)).toEqual([]);
  });
});
