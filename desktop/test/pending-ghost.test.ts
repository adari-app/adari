// Regression tests for ghost pending bubbles (non-followed / switching / reconnecting sends)
// and premature drops / state races in desktop/src/shared/chat/pending.ts.

import { describe, expect, it } from "vitest";

import { emptyTimeline, makeTurn, userMessage, type ChatItem, type ChatRowFile, type ChatTimeline } from "../src/shared/chat/model";
import { PendingMessages, type PaneScope } from "../src/shared/chat/pending";
import { at, reply, timelineOf, tool, upload, user } from "./support/chat-lines";

const key = "host/w1:p1";
const otherKey = "host/w2:p2";
const scope: PaneScope = { terminalID: "t1", session: "s-1" };
const ms = (second: number): number => at(second) * 1_000;

const base = [user("earlier task", "u0", 0), reply("Done.", "a0", 2, true)];
const shellRow = (command: string, uuid: string, second: number): string[] => [
  user(`<bash-input>${command}</bash-input>`, uuid, second),
  user("<bash-stdout>ok</bash-stdout><bash-stderr></bash-stderr>", `${uuid}-out`, second + 1),
];
const interrupted = (uuid: string, second: number): string => user([{ type: "text", text: "[Request interrupted by user]" }], uuid, second);

describe("ghost pending bubble on non-followed, switching, or reconnecting sends", () => {
  it("settles a normal send when the first live timeline already holds it with turns executing after it", () => {
    const store = new PendingMessages();
    store.reconcile(new Map([[key, scope]]), () => true);
    // Chat is not following this pane yet (e.g. pane switch, initial load, or reconnect).
    store.observe(key, emptyTimeline, false);
    const id = store.add(key, "check the logs", ms(100), scope, false, "claude");
    store.delivered(id);

    const firstLive = timelineOf([
      ...base,
      user("check the logs", "u1", 101),
      tool("toolu_1", "rg error", "a1", 102),
    ]).timeline;
    store.observe(key, firstLive);

    expect(store.forPane(key)).toEqual([]);
    expect(store.wasSettled(id)).toBe(true);
  });

  it("settles when another pane was followed in a split view before the send", () => {
    const store = new PendingMessages();
    store.reconcile(
      new Map([
        [key, scope],
        [otherKey, { terminalID: "t2", session: "s-other" }],
      ]),
      () => true,
    );
    store.observe(key, timelineOf(base).timeline);
    store.observe(otherKey, timelineOf([user("other pane", "o1", 50)]).timeline);

    const id = store.add(key, "continue on pane 1", ms(100), scope, false, "codex");
    store.delivered(id);
    store.observe(key, timelineOf([...base, user("continue on pane 1", "u1", 102), reply("On it.", "a1", 103)]).timeline);

    expect(store.forPane(key)).toEqual([]);
    expect(store.wasSettled(id)).toBe(true);
  });

  it("settles while still in sending state and ignores a late delivered() call", () => {
    const store = new PendingMessages();
    store.reconcile(new Map([[key, scope]]), () => true);
    const id = store.add(key, "fast reply", ms(100), scope, false, "claude");
    expect(store.forPane(key).map((item) => item.state)).toEqual(["sending"]);

    store.observe(key, timelineOf([...base, user("fast reply", "u1", 101)]).timeline);
    expect(store.forPane(key)).toEqual([]);
    expect(store.wasSettled(id)).toBe(true);

    store.delivered(id);
    expect(store.forPane(key)).toEqual([]);
  });

  it("does not adopt older, same-second, or undated history on the first live timeline, and falls back to baseline", () => {
    for (const [label, candidate] of [
      ["older within clock slack", user("yes", "old-1", 95)],
      ["same second as send", user("yes", "same-sec", 100)],
      ["undated message", user("yes", "no-time", 0, { timestamp: null })],
    ] as const) {
      const store = new PendingMessages();
      store.reconcile(new Map([[key, scope]]), () => true);
      const id = store.add(key, "yes", ms(100), scope);
      store.delivered(id);

      const first = timelineOf([...base, candidate]).timeline;
      store.observe(key, first);
      expect(store.forPane(key).map((item) => item.id), label).toEqual([id]);

      // Subsequent update carrying only that baselined history still keeps the bubble waiting.
      store.observe(key, first);
      expect(store.forPane(key).map((item) => item.id), `${label} repeated`).toEqual([id]);

      // The real message arriving after the baseline settles it.
      store.observe(key, timelineOf([...base, candidate, user("yes", "real-new", 105)]).timeline);
      expect(store.forPane(key), `${label} settled`).toEqual([]);
    }
  });

  it("respects scopeChanged guard and does not adopt from a different session or terminal", () => {
    const store = new PendingMessages();
    store.reconcile(new Map([[key, { terminalID: "t1", session: "s-2" }]]), () => true);
    const id = store.add(key, "hello", ms(100), { terminalID: "t1", session: "s-1" });
    store.delivered(id);

    store.observe(key, timelineOf([user("hello", "u1", 102)]).timeline);
    expect(store.forPane(key).map((item) => item.id)).toEqual([id]);
  });

  it("does not poison session B's baseline when session A's update arrives before session B reconciles", () => {
    const store = new PendingMessages();
    // Pane currently shows session A.
    store.reconcile(new Map([[key, { terminalID: "t1", session: "s-A" }]]), () => true);
    const id = store.add(key, "hello B", ms(100), { terminalID: "t1", session: "s-B" });
    store.delivered(id);

    // Session A delivers an update before session B reconciles (including a colliding row id "u-1").
    store.observe(key, timelineOf([user("hello B", "u-1", 102), reply("from A", "a-1", 103)]).timeline);
    expect(store.forPane(key).map((item) => item.id)).toEqual([id]);
    expect(store.wasSettled(id)).toBe(false);

    // Session B now reconciles and delivers its first live timeline with its own row "u-1".
    store.reconcile(new Map([[key, { terminalID: "t1", session: "s-B" }]]), () => true);
    store.observe(key, timelineOf([user("hello B", "u-1", 102), reply("from B", "b-1", 103)]).timeline);
    expect(store.forPane(key)).toEqual([]);
    expect(store.wasSettled(id)).toBe(true);
  });

  it("adopts two identical non-followed sends oldest-first, one message each", () => {
    const store = new PendingMessages();
    store.reconcile(new Map([[key, scope]]), () => true);
    const first = store.add(key, "yes", ms(100), scope);
    const second = store.add(key, "yes", ms(101), scope);
    store.delivered(first);
    store.delivered(second);

    // Only one strictly newer message in the first live timeline: settles the first, baselines the second.
    store.observe(key, timelineOf([...base, user("yes", "u1", 102)]).timeline);
    expect(store.forPane(key).map((item) => item.id)).toEqual([second]);
    expect(store.wasSettled(first)).toBe(true);

    // Second message arrives later and settles the second bubble.
    store.observe(key, timelineOf([...base, user("yes", "u1", 102), user("yes", "u2", 104)]).timeline);
    expect(store.forPane(key)).toEqual([]);
    expect(store.wasSettled(second)).toBe(true);

    // Both present in the first live timeline at once: each claims its own in order.
    const both = new PendingMessages();
    both.reconcile(new Map([[key, scope]]), () => true);
    both.delivered(both.add(key, "yes", ms(100), scope));
    both.delivered(both.add(key, "yes", ms(101), scope));
    both.observe(key, timelineOf([...base, user("yes", "u1", 102), user("yes", "u2", 103)]).timeline);
    expect(both.forPane(key)).toEqual([]);
    expect(both.takeBack(key, "yes")).toBe(true);
    expect([...both.takenBackFor(key)]).toEqual(["u2"]);
  });

  it("adopts multiline, whitespace-normalized, pasted, attachment, and shell sends on first live timeline", () => {
    const store = new PendingMessages();
    store.reconcile(new Map([[key, scope]]), () => true);
    store.delivered(store.add(key, `line one\r\n\r\n  line  two ${upload}`, ms(100), scope, false, "claude"));
    store.delivered(store.add(key, "!npm test", ms(101), scope, false, "claude"));

    const firstLive = timelineOf([
      ...base,
      user(`<pasted_content id="p1">line one\nline two</pasted_content> ${upload}`, "u1", 102),
      ...shellRow("npm test", "b1", 103),
    ]).timeline;
    store.observe(key, firstLive);
    expect(store.forPane(key)).toEqual([]);
  });

  it("still protects opens (cleared conversation) and restored unproved sends from false first-timeline adoption", () => {
    // opens: old conversation rows never settle it even if newer than sentAt.
    const cleared = new PendingMessages();
    cleared.reconcile(new Map([[key, scope]]), () => true);
    cleared.observe(key, timelineOf(base).timeline, true, true, "s-1");
    const openId = cleared.add(key, "fresh topic", ms(100), scope, false, "agy");
    cleared.delivered(openId);
    cleared.observe(key, timelineOf([...base, user("fresh topic", "u-old", 105)]).timeline, true, true, "s-1");
    expect(cleared.forPane(key).map((item) => item.id)).toEqual([openId]);

    // restored unproved without history: never settles on a matching message even if newer.
    const restored = new PendingMessages();
    restored.reconcile(new Map([[key, scope]]), () => true);
    restored.restore(
      [{ id: "kept-1", hostId: "host", paneId: "w1:p1", text: "with pic", terminalID: "t1", session: "s-1", sentAt: ms(100), outcome: "unknown" }],
      ms(140),
    );
    restored.observe(key, timelineOf([user("with pic", "u-later", 105)]).timeline);
    expect(restored.forPane(key).map((item) => item.state)).toEqual(["unconfirmed"]);
  });
});

describe("dropped and vanishing send defenses", () => {
  it("keeps active sending and sent bubbles across transient session: null and empty terminalID flickers", () => {
    const store = new PendingMessages();
    const covers = (candidate: string) => candidate.startsWith("host/");
    store.reconcile(new Map([[key, scope]]), covers);
    store.observe(key, timelineOf(base).timeline);

    const sendingId = store.add(key, "still sending", ms(100), scope, false, "claude");
    const sentId = store.add(key, "already delivered", ms(101), scope, false, "claude");
    store.delivered(sentId);

    // Transient Herdr flicker: session drops to null, then terminalID empties, then both return.
    store.reconcile(new Map([[key, { terminalID: "t1", session: null }]]), covers);
    expect(store.forPane(key).map((item) => [item.id, item.state, item.scope])).toEqual([
      [sendingId, "sending", scope],
      [sentId, "sent", scope],
    ]);
    expect(store.droppedFor(key)).toBe(0);

    store.reconcile(new Map([[key, { terminalID: "", session: "s-1" }]]), covers);
    expect(store.forPane(key).map((item) => item.id)).toEqual([sendingId, sentId]);
    expect(store.droppedFor(key)).toBe(0);

    store.reconcile(new Map([[key, scope]]), covers);
    store.observe(key, timelineOf([...base, user("still sending", "u1", 102), user("already delivered", "u2", 103)]).timeline);
    expect(store.forPane(key)).toEqual([]);
  });

  it("learns an initially empty terminalID without dropping the bubble", () => {
    const store = new PendingMessages();
    const id = store.add(key, "hello", ms(100), { terminalID: "", session: "s-1" });
    store.delivered(id);
    store.reconcile(new Map([[key, { terminalID: "t1", session: "s-1" }]]), () => true);
    expect(store.forPane(key)[0]?.scope).toEqual({ terminalID: "t1", session: "s-1" });
  });

  it("does not take a stale baseline from this.following when add() already carries a new session scope", () => {
    const store = new PendingMessages();
    store.reconcile(new Map([[key, { terminalID: "t1", session: "s-1" }]]), () => true);
    const oldTimeline = timelineOf([user("old msg", "u-old", 10)]).timeline;
    store.observe(key, oldTimeline);

    // Send fires with s-2 before reconcile() clears this.following.
    const id = store.add(key, "new session msg", ms(100), { terminalID: "t1", session: "s-2" });
    store.delivered(id);
    store.reconcile(new Map([[key, { terminalID: "t1", session: "s-2" }]]), () => true);

    // First live timeline of s-2 already holds the new message: adopts cleanly.
    store.observe(key, timelineOf([user("new session msg", "u-new", 102)]).timeline);
    expect(store.forPane(key)).toEqual([]);
  });

  it("never overwrites a transitioned state if delivered() arrives late", () => {
    const store = new PendingMessages();
    const id = store.add(key, "picture message", ms(100), scope);
    store.unconfirmed(id);
    expect(store.forPane(key)[0]?.state).toBe("unconfirmed");

    store.delivered(id);
    expect(store.forPane(key)[0]?.state).toBe("unconfirmed");
  });

  it("does not drop an active waiting bubble on an ancient interrupt notice when its baseline anchor scrolled out", () => {
    const store = new PendingMessages();
    store.reconcile(new Map([[key, scope]]), () => true);
    const anchorTimeline = timelineOf([user("anchor msg", "u-anchor", 100), reply("Working.", "a-anchor", 101)]).timeline;
    store.observe(key, anchorTimeline);

    const first = store.add(key, "first task", ms(200), scope);
    const second = store.add(key, "second task", ms(201), scope);
    store.delivered(first);
    store.delivered(second);

    // Anchor is no longer present in the window, and an old interrupt notice from long before the send appears.
    const slid = timelineOf([
      user("ancient task", "u-old", 0),
      interrupted("i-old", 5),
      user("second task", "u-2", 205),
    ]).timeline;
    store.observe(key, slid);

    expect(store.forPane(key).map((item) => item.id)).toEqual([first]);
    expect(store.wasSettled(second)).toBe(true);
  });

  it("does not drop an active waiting bubble on a recent pre-send or undated interrupt when the baseline has no anchor in view", () => {
    const undatedInterrupt = user([{ type: "text", text: "[Request interrupted by user]" }], "i-undated", 0, { timestamp: null });
    for (const [label, notice] of [
      ["20 s before send", interrupted("i-pre", 180)],
      ["undated interrupt", undatedInterrupt],
    ] as const) {
      const store = new PendingMessages();
      store.reconcile(new Map([[key, scope]]), () => true);
      // Empty window at send: baseline anchor is null (start < 0).
      store.observe(key, emptyTimeline);

      const first = store.add(key, "first task", ms(200), scope);
      const second = store.add(key, "second task", ms(201), scope);
      store.delivered(first);
      store.delivered(second);

      // Second send lands with a pre-send (20 s earlier) or undated interrupt above it.
      store.observe(key, timelineOf([notice, user("second task", "u-2", 205)]).timeline);
      expect(store.forPane(key).map((item) => item.id), label).toEqual([first]);
      expect(store.wasSettled(second), label).toBe(true);
    }
  });

  it("does not drop a noSession or restored bubble via stop or joined-text containment", () => {
    const store = new PendingMessages();
    const noSess = store.add(key, "first words", ms(100), { terminalID: "t1", session: null });
    store.delivered(noSess);
    store.reconcile(new Map([[key, scope]]), () => true);
    // First live timeline without it establishes its baseline.
    store.observe(key, timelineOf(base).timeline);

    const later = store.add(key, "second words", ms(110), scope);
    store.delivered(later);

    // A stop + later send settling must not drop the noSession bubble; nor may a joined message drop it.
    store.observe(
      key,
      timelineOf([
        ...base,
        interrupted("i-1", 111),
        user("second words", "u-2", 112),
        user("first words second words", "u-joined", 113),
      ]).timeline,
    );
    expect(store.forPane(key).map((item) => item.id)).toEqual([noSess]);
  });

  it("respects fileAtSend olderThanSend when a Claude send with a file mark checks rows", () => {
    const rowFile = (end: number, starts: Record<string, number>): ChatRowFile => ({
      path: "/fixture/s.jsonl",
      inode: 41,
      end,
      starts,
      resets: 1,
    });
    const makeTl = (rf: ChatRowFile, ...items: ChatItem[]): ChatTimeline => ({
      ...emptyTimeline,
      turns: items.map((item, idx) => makeTurn(`t${idx}`, { items: [item], isFinished: true, startedAt: item.value.time ?? null })),
      rowFile: rf,
    });
    const store = new PendingMessages();
    store.reconcile(new Map([[key, scope]]), () => true);
    store.observe(key, makeTl(rowFile(1_000, {})));
    const id = store.add(key, "yes", ms(100), scope, false, "Claude");
    store.delivered(id);

    // Earlier row starting before byte 1000 must not settle the Claude send (even with uppercase "Claude" kind).
    store.observe(key, makeTl(rowFile(1_000, { "u-old": 400 }), { type: "user", value: userMessage("u-old", "yes", at(95)) }));
    expect(store.forPane(key).map((item) => item.id)).toEqual([id]);
  });
});
