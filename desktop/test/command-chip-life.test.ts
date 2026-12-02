// How long a command's chip shows under Chat's conversation, and what takes it away, on a fake clock: a chip whose
// command printed nothing Chat can show (no answer) goes at a newer turn, a change of session, the next message or
// command accepted, Chat leaving the pane, or 30 s after "Command sent" (never while its answer is being read); a
// chip with its answer stays with it until one of those or its ten minutes, and never outlives it. Each event is driven the way
// ChatView and MainPane drive the store (observeTimeline on each timeline, clearAnswers once a message went, a second
// command through sendCommandRow, observeSession on the pane's session, closeChat and openChat as Chat leaves and
// comes back).

import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

import {
  CommandRows,
  commandQuietMs,
  commandReadMs,
  commandRowMs,
  commandShowsTerminal,
  commandTurnAnchor,
  readingCommandAnswer,
  sendCommandRow,
  unansweredCommands,
} from "../src/renderer/chat/command-rows";
import type { ChatTimeline } from "../src/shared/chat/model";
import type { AgyCommandAnswer } from "../src/shared/ipc-contract";

const key = "h/p1";
const start = 1_800_000_000_000;
const status: AgyCommandAnswer = { kind: "inline", text: "  Model:   sample-model\n  Session: 00000000-0000-4000-8000-000000000009" };

const turn = (id: string, startedAt: number) => ({ id, startedAt, items: [{ type: "user", value: { id, text: "hello", time: startedAt } }] });
const timeline = (...turns: ReturnType<typeof turn>[]): ChatTimeline => ({ turns }) as unknown as ChatTimeline;
const first = timeline(turn("u1", start / 1000 - 600));
const newer = timeline(turn("u1", start / 1000 - 600), turn("u2", start / 1000 + 5));
/** Another session's transcript on the same pane (a new session: no turn yet). */
const otherSession = timeline();

beforeEach(() => {
  vi.useFakeTimers();
  vi.setSystemTime(start);
});
afterEach(() => vi.useRealTimers());

/** A Codex chip sent from Chat's box on the open Chat of `key`: "Command sent", then its answer told (none or rows). */
async function chip(answer: AgyCommandAnswer) {
  const rows = new CommandRows();
  const epoch = rows.openChat(key);
  rows.observeTimeline(key, first);
  await sendCommandRow(async () => ({ check: null, commandAnswerId: "cmd-1" }), "h", "p1", "/status", rows);
  expect(rows.applyAnswer(key, "cmd-1", answer)).toBe(true);
  return { rows, epoch };
}

/** What Chat draws for the pane now: each chip's text, whether its answer shows, and whether it offers the terminal. */
function drawn(rows: CommandRows, shown: ChatTimeline = first, now = Date.now()) {
  return unansweredCommands(rows.forPane(key, now), shown, now).map((row) => ({
    text: row.text,
    answer: row.answer?.kind ?? null,
    terminal: commandShowsTerminal(row, "codex"),
  }));
}

const none: AgyCommandAnswer = { kind: "none" };

describe("a chip with no answer (the command printed nothing Chat can show)", () => {
  it("shows for 30 seconds after it turned Command sent, offering the terminal", async () => {
    const { rows } = await chip(none);
    expect(drawn(rows)).toEqual([{ text: "/status", answer: "none", terminal: true }]);
    expect(drawn(rows, first, start + commandQuietMs - 1)).toHaveLength(1);
    expect(drawn(rows, first, start + commandQuietMs)).toEqual([]);
    // The page is woken when it goes.
    expect(new CommandRows().nextEnd(key)).toBeNull();
  });

  it("goes when a newer turn starts on the pane", async () => {
    const { rows } = await chip(none);
    rows.observeTimeline(key, newer);
    expect(drawn(rows, newer)).toEqual([]);
  });

  it("goes when the pane's session changes", async () => {
    const { rows } = await chip(none);
    rows.observeSession(key, "s-1");
    rows.observeSession(key, "s-1");
    expect(drawn(rows)).toHaveLength(1);
    rows.observeSession(key, "s-2");
    expect(drawn(rows)).toEqual([]);
  });

  it("goes when the next message is accepted", async () => {
    const { rows } = await chip(none);
    rows.clearAnswers(key);
    expect(drawn(rows)).toEqual([]);
  });

  it("goes when the next command is accepted, not before: never two chips sent at once", async () => {
    const { rows } = await chip(none);
    let accept!: () => void;
    const second = sendCommandRow(() => new Promise((resolve) => (accept = () => resolve({ check: null, commandAnswerId: "cmd-2" }))), "h", "p1", "/status", rows);
    expect(rows.forPane(key).map((row) => row.state)).toEqual(["sent", "sending"]);
    accept();
    await second;
    expect(drawn(rows)).toEqual([{ text: "/status", answer: null, terminal: true }]);
    expect(rows.forPane(key)[0]?.answerId).toBe("cmd-2");
  });

  it("goes when Chat leaves the pane; coming back shows none", async () => {
    const { rows, epoch } = await chip(none);
    rows.closeChat(key, epoch);
    rows.openChat(key);
    expect(drawn(rows)).toEqual([]);
  });

  it("is never ended by its 30 seconds while its answer is still being read", async () => {
    const rows = new CommandRows();
    rows.openChat(key);
    await sendCommandRow(async () => ({ check: null, commandAnswerId: "cmd-1" }), "h", "p1", "/status", rows);
    expect(readingCommandAnswer(rows.forPane(key)[0]!, start + commandQuietMs + 5_000)).toBe(true);
    expect(drawn(rows, first, start + commandQuietMs + 5_000)).toEqual([{ text: "/status", answer: null, terminal: true }]);
    // Its none lands after the 30 seconds: the chip goes then.
    vi.setSystemTime(start + commandQuietMs + 5_000);
    expect(rows.applyAnswer(key, "cmd-1", none)).toBe(true);
    expect(drawn(rows)).toEqual([]);
    // A read main never ended counts as over at commandReadMs.
    const lost = new CommandRows();
    lost.openChat(key);
    await sendCommandRow(async () => ({ check: null, commandAnswerId: "cmd-9" }), "h", "p1", "/status", lost);
    expect(lost.nextEnd(key)).toBe(Date.now() + commandReadMs);
    expect(drawn(lost, first, Date.now() + commandReadMs)).toEqual([]);
  });

  it("Sending… is as before: shown its ten minutes while the send is on its way, and a refusal takes it away", async () => {
    const rows = new CommandRows();
    rows.openChat(key);
    rows.add(key, "/status");
    expect(rows.forPane(key, start + commandRowMs - 1).map((row) => row.state)).toEqual(["sending"]);
    rows.observeTimeline(key, newer);
    rows.clearAnswers(key);
    expect(rows.forPane(key).map((row) => row.state)).toEqual(["sending"]);
    await expect(sendCommandRow(async () => Promise.reject(new Error("Not sent")), "h", "p1", "/model", rows)).rejects.toThrow("Not sent");
    expect(rows.forPane(key).map((row) => row.text)).toEqual(["/status"]);
  });
});

describe("a chip with its answer", () => {
  it("shows with its answer, offering no terminal, for its ten minutes, then goes with it", async () => {
    const { rows } = await chip(status);
    expect(drawn(rows)).toEqual([{ text: "/status", answer: "inline", terminal: false }]);
    expect(drawn(rows, first, start + commandRowMs - 1)).toEqual([{ text: "/status", answer: "inline", terminal: false }]);
    expect(rows.nextEnd(key)).toBe(start + commandRowMs);
    expect(drawn(rows, first, start + commandRowMs)).toEqual([]);
  });

  it("goes with its answer when a newer turn starts", async () => {
    const { rows } = await chip(status);
    rows.observeTimeline(key, newer);
    expect(drawn(rows, newer)).toEqual([]);
  });

  it("goes with its answer when the pane's session changes", async () => {
    const { rows } = await chip(status);
    rows.observeSession(key, "s-1");
    rows.observeTimeline(key, otherSession);
    expect(commandTurnAnchor(otherSession.turns)).toBeNull();
    rows.observeSession(key, "s-2");
    expect(drawn(rows, otherSession)).toEqual([]);
  });

  it("goes with its answer when the next message is accepted", async () => {
    const { rows } = await chip(status);
    rows.clearAnswers(key);
    expect(drawn(rows)).toEqual([]);
  });

  it("goes with its answer when the next command is accepted", async () => {
    const { rows } = await chip(status);
    await sendCommandRow(async () => ({ check: null, commandAnswerId: "cmd-2" }), "h", "p1", "/status", rows);
    expect(drawn(rows)).toEqual([{ text: "/status", answer: null, terminal: true }]);
  });

  it("goes with its answer when Chat leaves the pane; coming back shows no chip and no answer", async () => {
    const { rows, epoch } = await chip(status);
    rows.closeChat(key, epoch);
    rows.openChat(key);
    expect(drawn(rows)).toEqual([]);
  });

  it("an answer that lands after its chip went is dropped", async () => {
    const rows = new CommandRows();
    rows.openChat(key);
    await sendCommandRow(async () => ({ check: null, commandAnswerId: "cmd-1" }), "h", "p1", "/status", rows);
    vi.setSystemTime(start + commandReadMs);
    // Its read counts as over and the chip is gone from Chat; a late answer finds no chip.
    expect(drawn(rows)).toEqual([]);
    expect(rows.applyAnswer(key, "cmd-1", status)).toBe(false);
    expect(drawn(rows)).toEqual([]);
    // And one that lands on a chip a newer turn took away.
    const turned = new CommandRows();
    turned.openChat(key);
    turned.observeTimeline(key, first);
    await sendCommandRow(async () => ({ check: null, commandAnswerId: "cmd-2" }), "h", "p1", "/status", turned);
    turned.observeTimeline(key, newer);
    expect(turned.applyAnswer(key, "cmd-2", status)).toBe(false);
    expect(drawn(turned, newer)).toEqual([]);
  });

  it("keeps nothing of a chip or an answer anywhere but the page's memory", async () => {
    const setItem = vi.fn();
    vi.stubGlobal("localStorage", { getItem: () => null, setItem });
    try {
      const { rows } = await chip(status);
      rows.clearAnswers(key);
      expect(setItem).not.toHaveBeenCalled();
    } finally {
      vi.unstubAllGlobals();
    }
  });
});

describe("the session, a late first load and a late answer", () => {
  /** A chip sent on the open Chat of `key` with its answer still being read (main's id cmd-1). */
  async function reading(rows: CommandRows) {
    rows.openChat(key);
    await sendCommandRow(async () => ({ check: null, commandAnswerId: "cmd-1" }), "h", "p1", "/status", rows);
  }

  it("the first session the pane names after the receipt keeps the chip, and its answer is taken", async () => {
    const rows = new CommandRows();
    rows.observeSession(key, null);
    await reading(rows);
    rows.observeSession(key, "s-1");
    // Before this change none to the first session took the chip away and refused its answer.
    expect(rows.applyAnswer(key, "cmd-1", status)).toBe(true);
    expect(drawn(rows)).toEqual([{ text: "/status", answer: "inline", terminal: false }]);
  });

  it("a snapshot naming no session between the same one twice keeps the chip and its answer", async () => {
    const { rows } = await chip(status);
    rows.observeSession(key, "s-1");
    rows.observeSession(key, null);
    rows.observeSession(key, "s-1");
    // Before this change known to none counted as a change.
    expect(drawn(rows)).toEqual([{ text: "/status", answer: "inline", terminal: false }]);
    // A real replacement after the gap still takes it.
    rows.observeSession(key, null);
    rows.observeSession(key, "s-2");
    expect(drawn(rows)).toEqual([]);
  });

  it("a session replaced while the command is still Sending… leaves no chip at its receipt", async () => {
    const rows = new CommandRows();
    rows.openChat(key);
    rows.observeSession(key, "s-1");
    let accept!: () => void;
    const sending = sendCommandRow(() => new Promise((resolve) => (accept = () => resolve({ check: null, commandAnswerId: "cmd-1" }))), "h", "p1", "/clear", rows);
    rows.observeSession(key, "s-2");
    expect(rows.forPane(key).map((row) => row.state)).toEqual(["sending"]);
    accept();
    await sending;
    // Before this change the receipt marked the old session's chip sent.
    expect(drawn(rows)).toEqual([]);
    expect(rows.applyAnswer(key, "cmd-1", none)).toBe(false);
  });

  it("a turn that ended before the send, first seen after it, is history: the chip stays and its answer is taken", async () => {
    const rows = new CommandRows();
    rows.openChat(key);
    rows.observeTimeline(key, timeline());
    await sendCommandRow(async () => ({ check: null, commandAnswerId: "cmd-1" }), "h", "p1", "/status", rows);
    const history = timeline({ ...turn("u0", start / 1000 - 20), endedAt: start / 1000 - 10 } as ReturnType<typeof turn>);
    rows.observeTimeline(key, history);
    // Before this change the 60-second allowance counted it newer: the chip went and its answer was refused.
    expect(rows.applyAnswer(key, "cmd-1", status)).toBe(true);
    expect(drawn(rows, history)).toEqual([{ text: "/status", answer: "inline", terminal: false }]);
    // A turn that starts after the send is newer, and takes the chip with its answer.
    const later = timeline({ ...turn("u0", start / 1000 - 20), endedAt: start / 1000 - 10 } as ReturnType<typeof turn>, turn("u1", start / 1000 + 2));
    rows.observeTimeline(key, later);
    expect(drawn(rows, later)).toEqual([]);
  });

  it("an answer that lands after its chip's time, before the page draws again, is dropped", async () => {
    const rows = new CommandRows();
    await reading(rows);
    vi.setSystemTime(start + commandReadMs);
    // Before this change it was taken and the chip showed again on the next draw.
    expect(rows.applyAnswer(key, "cmd-1", status)).toBe(false);
    expect(drawn(rows)).toEqual([]);
  });
});
