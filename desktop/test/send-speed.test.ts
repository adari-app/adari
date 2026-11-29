// A text message from the message box timed on the Mac (speed-watches.ts
// SendTimes, chat-state.ts sendWithPending): from its Send to the
// transcript's message settling its bubble. Its steps: the bubble drawn (the
// Chat's commit that has it), Herdr took the write, the transcript settled it.
// Its outcomes: settled, queued then settled, taken back, not seen within the
// bound, failed; a slash command and a `!` line to Claude Code have their own
// words. A message with pictures keeps its own record and gets none here. And
// what it costs: the same calls and the same bubbles with timing on and off.

import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

import { emptyTimeline, makeTurn, userMessage, type ChatTimeline } from "../src/shared/chat/model";
import type { PendingMessage } from "../src/shared/chat/pending";
import type { SpeedRecord } from "../src/shared/speed-record";
import { pendingMessages, sendWithPending } from "../src/renderer/chat/chat-state";
import { SendTimes, sendTimes, speedTiming } from "../src/renderer/speed-watches";

const key = "mac/w1:p1";
let records: SpeedRecord[] = [];

/** The transcript as it is followed: your messages so far (each its own turn). */
function transcript(...texts: string[]): ChatTimeline {
  const base = Math.floor(Date.now() / 1000);
  return { ...emptyTimeline, turns: texts.map((text, n) => makeTurn(`t-${n}`, { items: [{ type: "user", value: userMessage(`m-${n}`, text, base + n) }], startedAt: base + n })) };
}

/** Sends `text` as the box does to an agent pane; `answer` is the bridge's write. */
async function send(text: string, answer: () => Promise<void> = () => Promise.resolve(), kind = "codex"): Promise<{ id: string; sent: Promise<void> }> {
  const sent = sendWithPending((_h, _p, _t) => answer(), "mac", "w1:p1", text, true, { terminalID: "t-0", session: "s-0" }, Date.now, false, {}, kind);
  const id = pendingMessages.forPane(key).at(-1)?.id ?? "";
  return { id, sent };
}

/** The records kept (on a later turn, as main's are). */
async function kept(): Promise<SpeedRecord[]> {
  for (let n = 0; n < 5; n += 1) await Promise.resolve();
  vi.runAllTimers();
  return records;
}

beforeEach(() => {
  vi.useFakeTimers();
  speedTiming.on = true;
  // What an earlier test left timed ends here, before this test's records.
  pendingMessages.clear();
  vi.runAllTimers();
  records = [];
  vi.stubGlobal("window", { herdrDesktop: { speedRecord: (record: SpeedRecord) => records.push(record) } });
  // The pane's live transcript is followed before the send: its baseline.
  pendingMessages.observe(key, transcript("an earlier question"), true, true);
});

afterEach(() => {
  speedTiming.on = true;
  vi.useRealTimers();
  vi.unstubAllGlobals();
});

describe("a text message's timing on the Mac", () => {
  it("takes its bubble drawn, the write and the settle; settled", async () => {
    let write: () => void = () => undefined;
    const { id, sent } = await send("check the invented widget", () => new Promise<void>((resolve) => (write = resolve)));
    sendTimes.drawn(key, pendingMessages.forPane(key), false);
    write();
    await sent;
    pendingMessages.observe(key, transcript("an earlier question", "check the invented widget"), true, true);
    expect(pendingMessages.item(id)).toBeUndefined();
    const [record] = await kept();
    expect(record!.what).toBe("send");
    expect(record!.kind).toBe("codex");
    expect(record!.steps.map((step) => step.name)).toEqual(["bubble", "write", "settle"]);
    expect(record!.outcome).toBe("settled");
    expect(JSON.stringify(record)).not.toContain("widget");
  });

  it("says queued then settled when its bubble was drawn while the agent worked", async () => {
    const { sent } = await send("then the next invented step");
    await sent;
    sendTimes.drawn(key, pendingMessages.forPane(key), true);
    pendingMessages.observe(key, transcript("an earlier question", "then the next invented step"), true, true);
    expect((await kept()).map((record) => record.outcome)).toEqual(["queuedSettled"]);
  });

  it("says taken back when its bubble went without the transcript settling it (Esc's take-back)", async () => {
    const { sent } = await send("an invented message taken back");
    await sent;
    pendingMessages.takeBack(key, "an invented message taken back");
    expect((await kept()).map((record) => record.outcome)).toEqual(["takenBack"]);
  });

  it("says left when the app retires a bubble (its pane closed, its agent replaced), and ends nothing on a pane change", async () => {
    const second = await send("an invented message retired");
    await second.sent;
    // Another pane shown: the bubble stays, its timing goes on.
    pendingMessages.unfollow(key);
    pendingMessages.observe("mac/w1:p2", transcript("an invented other pane"), true, true);
    expect(sendTimes.busy).toBe(true);
    // The pane closed (no longer in the machine's snapshot): the app retires the bubble.
    pendingMessages.reconcile(new Map(), (pane) => pane === key);
    const third = await send("an invented message the agent replaced", () => Promise.resolve(), "claude");
    await third.sent;
    pendingMessages.reconcile(new Map([[key, { terminalID: "t-9", session: "s-9" }]]), (pane) => pane === key);
    expect((await kept()).map((record) => record.outcome)).toEqual(["left", "left"]);
  });

  it("says taken back for Put back on a bubble that could not be confirmed", async () => {
    const { id } = await send("an invented message put back", () => new Promise(() => undefined));
    pendingMessages.unconfirmed(id);
    expect((await kept()).map((record) => record.outcome)).toEqual(["notSeen"]);
    records.length = 0;
    const timing = sendTimes.start("codex");
    sendTimes.track(timing, id, key, false);
    expect(pendingMessages.takeNotSent(id)).toBe("an invented message put back");
    expect((await kept()).map((record) => record.outcome)).toEqual(["takenBack"]);
  });

  it("says not seen when its bubble turns Not sent, or could not be confirmed", async () => {
    const first = await send("an invented message never seen");
    await first.sent;
    pendingMessages.markNotSent(key);
    const second = await send("another invented message", () => new Promise(() => undefined));
    pendingMessages.unconfirmed(second.id);
    expect((await kept()).map((record) => record.outcome)).toEqual(["notSeen", "notSeen"]);
  });

  it("says failed when the write failed, with no write step", async () => {
    const { sent } = await send("an invented message that fails", () => Promise.reject(new Error("refused by /Users/someone")));
    await expect(sent).rejects.toThrow();
    const [record] = await kept();
    expect(record!.outcome).toBe("failed");
    expect(record!.steps.map((step) => step.name)).not.toContain("write");
    expect(JSON.stringify(record)).not.toContain("someone");
  });

  it("times a slash command to its write (its own row, no bubble): command, or failed", async () => {
    await sendTimes.command("claude", () => Promise.resolve("ok"));
    await expect(sendTimes.command("claude", () => Promise.reject(new Error("no")))).rejects.toThrow();
    const made = await kept();
    expect(made.map((record) => [record.outcome, record.steps.map((step) => step.name).join(",")])).toEqual([
      ["command", "write"],
      ["failed", ""],
    ]);
  });

  it("says shell line for a `!` line to Claude Code the transcript settled into its command row", async () => {
    const own: SpeedRecord[] = [];
    const times = new SendTimes({ now: () => 0, keep: (record) => own.push(record) });
    const watch = times.start("claude");
    times.track(watch, "pending-x", key, true);
    // Drawn while Claude Code works: a shell line runs at once, never Queued.
    times.drawn(key, [{ id: "pending-x", state: "sent" } as PendingMessage], true);
    times.changed(
      () => undefined,
      () => true,
    );
    vi.runAllTimers();
    expect(own.map((record) => record.outcome)).toEqual(["shellLine"]);
    // The real store marks a `!` line to Claude Code as one when it is sent.
    const { id, sent } = await send("!ls -la", () => Promise.resolve(), "claude");
    await sent;
    expect(pendingMessages.item(id)?.shell).toBe("ls -la");
  });

  it("makes no second record for a message carrying a picture, and none for a pane that is not an agent's", async () => {
    const { sent } = await send("look at this [Image #1] /tmp/invented/shot.png");
    await sent;
    await sendWithPending(() => Promise.resolve(), "mac", "w1:p2", "plain words to a shell", false);
    pendingMessages.clear();
    expect(await kept()).toEqual([]);
  });

  it("keeps at most 20 sends timed at once, the oldest ending not seen", () => {
    const own: SpeedRecord[] = [];
    const times = new SendTimes({ now: () => 0, keep: (record) => own.push(record) });
    for (let n = 0; n < 21; n += 1) times.track(times.start("codex"), `pending-${n}`, key, false);
    vi.runAllTimers();
    expect(own.map((record) => record.outcome)).toEqual(["notSeen"]);
  });
});

describe("what timing a send costs", () => {
  /** One send that settles: the bridge's calls and every bubble state the pane showed, in order. */
  async function run(): Promise<{ calls: string[]; states: string[] }> {
    pendingMessages.clear();
    pendingMessages.observe(key, transcript("an earlier question"), true, true);
    const calls: string[] = [];
    const states: string[] = [];
    const off = pendingMessages.subscribe(() => states.push(pendingMessages.forPane(key).map((item) => item.state).join(",")));
    const sent = sendWithPending(
      (h, p, t, unsettled) => {
        calls.push(`send ${h} ${p} ${t} ${unsettled.length}`);
        return Promise.resolve();
      },
      "mac",
      "w1:p1",
      "check the invented widget",
      true,
      { terminalID: "t-0", session: "s-0" },
      () => 1_000,
      false,
      {},
      "codex",
    );
    sendTimes.drawn(key, pendingMessages.forPane(key), false);
    await sent;
    pendingMessages.observe(key, transcript("an earlier question", "check the invented widget"), true, true);
    off();
    return { calls, states };
  }

  it("makes the same calls and shows the same bubbles with timing on and off", async () => {
    speedTiming.on = false;
    const off = await run();
    const offRecords = (await kept()).length;
    speedTiming.on = true;
    const on = await run();
    expect(on).toEqual(off);
    expect(off.states).toEqual(["sending", "sent", ""]);
    expect([offRecords, (await kept()).length]).toEqual([0, 1]);
  });
});
