// The answer to Antigravity CLI's question dialog, key by key (src/shared/prompt/agy-ask-drive.ts), against a pane that
// behaves as CLI 1.6.2 was seen to: a port of Tests/HerdrKitTests/AntigravityAskDriveTests.swift, with outside keys in
// between, and the two rules the phone does not have yet (an earlier question seen again holds the same picks; no part
// of the dialog left after the last key).

import { describe, expect, it } from "vitest";

import { agyAskDialog, agyAskPlan, type AgyAskPlan } from "../src/shared/prompt/agy-ask";
import type { AgyAskCall } from "../src/shared/prompt/agy-ask-call";
import { agyAskOutcome, agyAskSettleReads, agyAskStopText, driveAgyAsk, type AgyAskEnd, type AgyAskRun, type AgyAskStop } from "../src/shared/prompt/agy-ask-drive";
import { A, agyCall, asked, FakeAgyAsk } from "./support/agy-ask-fixtures";
import { L } from "./support/prompt-fixtures";

type Picks = Record<number, number[]>;
const picksOf = (picks: Picks) => Object.entries(picks).map(([question, options]) => ({ question: Number(question), options }));

function plan(picks: Picks, call: AgyAskCall = agyCall): AgyAskPlan {
  const made = agyAskPlan({ type: "call", call }, picksOf(picks));
  if (made === null) throw new Error("no plan");
  return made;
}

/** The plan of a card that shows the screen's own one question. */
function screenPlan(pane: FakeAgyAsk, picks: number[]): AgyAskPlan {
  const dialog = agyAskDialog(pane.text());
  const made = dialog === null ? null : agyAskPlan({ type: "screen", dialog }, picksOf({ [dialog.number]: picks }));
  if (made === null) throw new Error("no plan");
  return made;
}

interface Hooks {
  maySend?: () => boolean;
  read?: () => string;
  send?: (key: string) => void;
}

async function run(answer: AgyAskPlan, pane: FakeAgyAsk, hooks: Hooks = {}): Promise<AgyAskRun> {
  const sent = pane.keys.length;
  const result = await driveAgyAsk(answer, {
    read: async () => (hooks.read ?? (() => pane.read()))(),
    send: async (key) => (hooks.send ?? ((name) => pane.send(name)))(key),
    settle: async () => undefined,
    maySend: hooks.maySend ?? (() => true),
  });
  expect(pane.unseen, "no key whose effect was not seen live").toEqual([]);
  if (hooks.send === undefined) expect(result.keys).toEqual(pane.keys.slice(sent));
  return result;
}

const stopped = (stop: AgyAskStop): AgyAskEnd => ({ type: "stopped", stop });
const changed = stopped({ why: "changed" });
const three: Picks = { 1: [3], 2: [1, 2], 3: [2] };
const one = (isMulti: boolean, options: string[] = ["Red", "Green", "Blue"]): AgyAskCall => ({ questions: [asked("Which colour?", options, isMulti)] });

describe("every question of the call", () => {
  it("answers three questions as they were answered live", async () => {
    const pane = new FakeAgyAsk();
    const result = await run(plan(three), pane);
    expect(result.end).toEqual({ type: "submitted" });
    expect(pane.submitted).toEqual([[3], [1, 2], [2]]);
    expect(result.keys).toEqual(["3", "Left", "Right", "Space", "Down", "Space", "Right", "2"]);
    expect(agyAskOutcome(result)).toEqual({ type: "sent" });
  });

  it("starts from the first question and repairs what was picked in the Terminal", async () => {
    const pane = new FakeAgyAsk();
    pane.picks = [new Set([1]), new Set([3, 5]), new Set()];
    pane.question = 2;
    pane.markers = [6, 6, 6];
    const result = await run(plan({ 1: [4], 2: [1, 5], 3: [5] }), pane);
    expect(result.end).toEqual({ type: "submitted" });
    expect(pane.submitted).toEqual([[4], [1, 5], [5]]);
    expect(result.keys.slice(0, 3), "off the write-in row before a digit").toEqual(["Left", "Left", "Up"]);
  });

  it("answers at every width from 40 to 160, scrolled or not", async () => {
    for (let width = 40; width <= 160; width += 8) {
      for (const optionRows of [null, 20, 14]) {
        const pane = new FakeAgyAsk(agyCall, { width, optionRows });
        pane.picks[1] = new Set([2]);
        const result = await run(plan({ 1: [5], 2: [4, 5], 3: [4] }), pane);
        expect(result.end, `${width} columns, ${optionRows} rows`).toEqual({ type: "submitted" });
        expect(pane.submitted, `${width} columns, ${optionRows} rows`).toEqual([[5], [4, 5], [4]]);
      }
    }
  });

  it("waits for a slow screen, and stops at a key with no effect", async () => {
    const slow = new FakeAgyAsk();
    slow.staleReads = 4;
    expect((await run(plan({ 1: [2], 2: [3], 3: [1] }), slow)).end).toEqual({ type: "submitted" });
    expect(slow.submitted).toEqual([[2], [3], [1]]);
    const stuck = new FakeAgyAsk();
    stuck.staleReads = 100;
    const result = await run(plan({ 1: [2], 2: [3], 3: [1] }), stuck);
    expect(result.end).toEqual(stopped({ why: "noEffect" }));
    expect(result.keys).toEqual(["2"]);
  });

  it("asks the gate before every key", async () => {
    for (let allowed = 0; allowed <= 7; allowed += 1) {
      const pane = new FakeAgyAsk();
      const result = await run(plan(three), pane, { maySend: () => pane.keys.length < allowed });
      expect(result.end).toEqual(stopped({ why: "withdrawn" }));
      expect(pane.keys).toHaveLength(allowed);
      expect(pane.submitted).toBeNull();
    }
  });

  it("sends nothing to a screen that is not the question", async () => {
    const other = new FakeAgyAsk(one(false));
    expect((await run(plan(three), other)).end).toEqual(changed);
    const gone = new FakeAgyAsk();
    gone.closed = true;
    expect((await run(plan(three), gone)).end).toEqual(changed);
    expect([...other.keys, ...gone.keys]).toEqual([]);
  });

  it("goes by Enter on a last tick-box question only where the hint names it", async () => {
    const named = new FakeAgyAsk(one(true));
    named.lastMultiHint = "↑/↓ Navigate · space Toggle · enter Submit All · esc";
    const result = await run(plan({ 1: [1, 3] }, one(true)), named);
    expect(result.end).toEqual({ type: "submitted" });
    expect(named.submitted).toEqual([[1, 3]]);
    expect(result.keys).toEqual(["Space", "Down", "Down", "Space", "Enter"]);
    const cut = new FakeAgyAsk(one(true));
    cut.lastMultiHint = "↑/↓ Navigate · space Toggle · enter";
    expect((await run(plan({ 1: [1, 3] }, one(true)), cut)).end).toEqual(stopped({ why: "submitKeyUnknown" }));
    expect(cut.submitted).toBeNull();
    expect(cut.picked(), "the boxes are set").toEqual([[1, 3]]);
  });

  it("moves the marker past nine options instead of a digit, and never says an unpicked answer is set", async () => {
    const call = one(false, Array.from({ length: 11 }, (_, at) => `Choice ${at + 1}`));
    const pane = new FakeAgyAsk(call);
    const result = await run(plan({ 1: [11] }, call), pane);
    expect(result.end).toEqual({ type: "submitted" });
    expect(pane.submitted).toEqual([[11]]);
    expect(result.keys).toEqual([...Array.from({ length: 10 }, () => "Down"), "Enter"]);
    const cut = new FakeAgyAsk(call);
    const unnamed = await run(plan({ 1: [11] }, call), cut, { read: () => cut.read().replace("enter Submit All · esc Skip", "enter") });
    expect(unnamed.end).toEqual(stopped({ why: "pickKeyUnknown" }));
    expect(agyAskStopText({ why: "pickKeyUnknown" })).not.toContain("are set");
  });
});

describe("someone else at the dialog while the answer goes", () => {
  it("stops when the dialog closes, after any key", async () => {
    for (let at = 1; at <= 7; at += 1) {
      const pane = new FakeAgyAsk();
      pane.afterKey = (count) => {
        if (count === at) pane.closed = true;
      };
      const result = await run(plan(three), pane);
      expect(result.end, `closed after key ${at}`).toEqual(changed);
      expect(result.keys).toHaveLength(at);
      expect(pane.submitted).toBeNull();
    }
  });

  it("stops when another question shows, after any key", async () => {
    const other = new FakeAgyAsk({ questions: [1, 2, 3].map((at) => asked(`Another ${at}?`, ["A", "B", "C", "D", "E"], at === 2)) });
    for (let at = 0; at <= 7; at += 1) {
      const pane = new FakeAgyAsk();
      const result = await run(plan(three), pane, { read: () => (pane.keys.length >= at ? other.read() : pane.read()) });
      expect(result.end, `after key ${at}`).toEqual(changed);
      expect(pane.keys).toHaveLength(at);
    }
  });

  it("stops when a box or an answer is not what was picked", async () => {
    const boxes = new FakeAgyAsk();
    boxes.afterKey = (count) => {
      if (count === 5) boxes.toggle(1, 5);
    };
    expect((await run(plan(three), boxes)).end).toEqual(changed);
    const answer = new FakeAgyAsk();
    answer.afterKey = (count) => {
      if (count === 1) answer.picks[0] = new Set([1]);
    };
    expect((await run(plan(three), answer)).end).toEqual(stopped({ why: "notAsPicked" }));
    expect([boxes.submitted, answer.submitted]).toEqual([null, null]);
  });

  // Learned on the phone: a Space counts only on the question it was sent on.
  it("stops when a Space ends on another page whose marker and tick look the same", async () => {
    const call: AgyAskCall = { questions: [asked("Which first?", ["Red", "Green", "Blue"], true), asked("Which second?", ["Red", "Green", "Blue"], true), asked("Which third?", ["Red", "Green", "Blue"])] };
    const pane = new FakeAgyAsk(call);
    pane.picks[1] = new Set([1]);
    pane.afterKey = (count) => {
      if (count === 1) pane.question = 1;
    };
    const result = await run(plan({ 1: [1, 2], 2: [3], 3: [2] }, call), pane);
    expect(result.end).toEqual(changed);
    expect(result.keys).toEqual(["Space"]);
    expect(pane.picked(), "nothing more was picked").toEqual([[1], [1], []]);
    expect(pane.submitted).toBeNull();
  });

  // Learned on the phone: an earlier page seen again must hold the picks it had.
  it("stops when an earlier page seen again has other picks, and says which question to check", async () => {
    const pane = new FakeAgyAsk();
    pane.picks = [new Set([1]), new Set([1, 2]), new Set()];
    pane.question = 2;
    // Left, Left, then question 1's own keys; question 2 changes before it is seen again.
    pane.afterKey = (count) => {
      if (count === 2) pane.toggle(1, 2);
    };
    const result = await run(plan({ 1: [1], 2: [1, 2], 3: [2] }), pane);
    expect(result.end).toEqual(stopped({ why: "earlierChanged", question: 2 }));
    expect(pane.submitted).toBeNull();
    const outcome = agyAskOutcome(result);
    expect(outcome.type === "refused" && outcome.note).toBe(
      "Not submitted: the answer to question 2 changed while yours were being sent. Check question 2 in the Terminal, then submit there.",
    );
  });

  it("an outside key after any of the keys never ends in another answer sent as yours", async () => {
    const wanted = [[3], [1, 2], [2]];
    let ran = 0;
    for (const outside of ["Left", "Right", "Up", "Down", "Space"]) {
      for (let at = 1; at <= 7; at += 1) {
        const pane = new FakeAgyAsk();
        pane.afterKey = (count) => {
          if (count !== at) return;
          pane.afterKey = null;
          // As typed in the Terminal: it acts on whatever is on show, not counted as the drive's.
          pane.send(outside);
          pane.keys.pop();
        };
        const result = await driveAgyAsk(plan(three), { read: async () => pane.read(), send: async (key) => pane.send(key), settle: async () => undefined, maySend: () => true });
        ran += 1;
        if (result.end.type === "submitted") expect(pane.submitted, `${outside} after key ${at}`).toEqual(wanted);
        else expect(pane.submitted, `${outside} after key ${at}: ${JSON.stringify(result.end)}`).toBeNull();
      }
    }
    expect(ran).toBe(35);
  });
});

describe("after the last key", () => {
  // Learned on the phone: part of the dialog left on the screen is not a success.
  it.each([
    ["its last two rows gone", (rows: string[]) => rows.slice(0, -2)],
    ["only its title", () => ["Question"]],
    ["only its page row", (rows: string[]) => rows.filter((row) => row.startsWith("Question 3/3"))],
    ["only its choices", (rows: string[]) => rows.filter((row) => /^[> ] \d\. /.test(row))],
  ])("is not a success with %s", async (_name, left) => {
    const pane = new FakeAgyAsk();
    const partly = (): string => (pane.closed ? `${left(new FakeAgyAskLast().rows()).join("\n")}\n` : pane.read());
    const result = await run(plan(three), pane, { read: partly });
    expect(result.end).toEqual({ type: "unsettled" });
    expect(agyAskOutcome(result)).toEqual({ type: "unsettled", note: "The last key was sent, but the screen does not show that it took. Check in the Terminal." });
  });

  it("waits out a partly drawn screen, then says sent", async () => {
    const pane = new FakeAgyAsk();
    let reads = 0;
    const result = await run(plan(three), pane, {
      read: () => {
        if (!pane.closed) return pane.read();
        reads += 1;
        return reads < 4 ? `${new FakeAgyAskLast().rows().slice(0, -2).join("\n")}\n` : pane.read();
      },
    });
    expect([result.end.type, reads]).toEqual(["submitted", 4]);
  });

  it("does not count the agent's own words above the dialog", async () => {
    const pane = new FakeAgyAsk();
    // The agent listed the same choices before it asked, and they are still on the screen after.
    pane.above = ["Question", "  1. (Recommended) Local storage (Browser localStorage", "  2. Cloud database with auth (Supabase or Firebase)", ""];
    pane.after = `${pane.above.join("\n")}\n${A.after}`;
    expect((await run(plan(three), pane)).end).toEqual({ type: "submitted" });
  });

  it("takes the CLI's next question as proof, not a blank screen or the same dialog", async () => {
    const next = new FakeAgyAsk();
    next.after = new FakeAgyAsk(one(false)).text();
    expect((await run(plan(three), next)).end, "another dialog of questions: not sure").toEqual({ type: "unsettled" });
    const blank = new FakeAgyAsk();
    blank.after = "\n\n";
    expect((await run(plan(three), blank)).end).toEqual({ type: "unsettled" });
    const still = new FakeAgyAsk();
    const result = await run(plan(three), still, {
      send: (key) => {
        if (still.question < 2) still.send(key);
      },
    });
    expect(result.end).toEqual({ type: "unsettled" });
    expect(L.claude2_1_303Bash).toBeTruthy();
  });

  it("reads at most ten times", async () => {
    const pane = new FakeAgyAsk();
    pane.after = "";
    let reads = 0;
    await run(plan(three), pane, {
      read: () => {
        if (pane.closed) reads += 1;
        return pane.read();
      },
    });
    expect(reads).toBe(agyAskSettleReads);
  });
});

describe("the screen's own one question", () => {
  it("is answered alone, and the next one shows", async () => {
    const pane = new FakeAgyAsk();
    const first = await run(screenPlan(pane, [2]), pane);
    expect(first.end).toEqual({ type: "moved" });
    expect(first.keys).toEqual(["2", "Left", "Right"]);
    expect(pane.question).toBe(1);
    expect((await run(screenPlan(pane, [2]), pane)).end).toEqual({ type: "moved" });
    expect((await run(screenPlan(pane, [1]), pane)).end).toEqual({ type: "submitted" });
    expect(pane.submitted).toEqual([[2], [2], [1]]);
  });

  it("the last one waits for the earlier ones", async () => {
    const pane = new FakeAgyAsk();
    pane.picks = [new Set([1]), new Set(), new Set()];
    pane.question = 2;
    expect((await run(screenPlan(pane, [1]), pane)).end).toEqual(stopped({ why: "earlierUnanswered", question: 2 }));
    expect(pane.submitted).toBeNull();
  });

  // The review's case: the second box goes off on the Mac as page 2 comes back.
  it("the last one stops when an earlier answer changed since it was seen", async () => {
    const pane = new FakeAgyAsk();
    pane.picks = [new Set([3]), new Set([1, 2]), new Set()];
    pane.question = 2;
    pane.afterKey = (count) => {
      if (count === 3) pane.toggle(1, 2);
    };
    const result = await run(screenPlan(pane, [2]), pane);
    expect(result.keys).toEqual(["Left", "Left", "Right"]);
    expect(result.end).toEqual(stopped({ why: "earlierChanged", question: 2 }));
    expect(pane.submitted).toBeNull();
  });
});

describe("how it ended, in words", () => {
  it("says what happened and what is left, and never says sent", () => {
    const stops: AgyAskStop[] = [
      { why: "changed" },
      { why: "noEffect" },
      { why: "notAsPicked" },
      { why: "earlierUnanswered", question: 1 },
      { why: "earlierChanged", question: 1 },
      { why: "submitKeyUnknown" },
      { why: "pickKeyUnknown" },
      { why: "withdrawn" },
      { why: "unread" },
    ];
    for (const stop of stops) {
      const outcome = agyAskOutcome({ end: stopped(stop), keys: ["1"], screen: null, isSubmitting: false });
      expect(outcome.type, stop.why).toBe("refused");
      const note = outcome.type === "refused" ? outcome.note : "";
      expect(note, stop.why).toMatch(/Terminal/);
      expect(note, stop.why).not.toMatch(/^Sent|\u2014/);
    }
    expect(agyAskStopText({ why: "withdrawn" }, "there was typing in its Terminal")).toBe(
      "Stopped part way: there was typing in its Terminal. Nothing more was sent. Finish it in the Terminal.",
    );
  });

  it("a lost reply: free to answer again before the last key, not sure after it", async () => {
    for (const [at, type] of [
      [1, "refused"],
      [8, "unsettled"],
    ] as const) {
      const pane = new FakeAgyAsk();
      let count = 0;
      const result = await run(plan(three), pane, {
        send: (key) => {
          count += 1;
          if (count === at) throw new Error("no reply");
          pane.send(key);
        },
      });
      expect(result.end.type).toBe("failed");
      expect(agyAskOutcome(result).type, `key ${at}`).toBe(type);
    }
  });

  it("nothing sent is said as nothing sent", () => {
    for (const why of ["changed", "unread", "withdrawn"] as const) {
      expect(agyAskOutcome({ end: stopped({ why }), keys: [], screen: null, isSubmitting: false })).toEqual({ type: why });
    }
  });
});

/** The dialog's last page, whole. */
class FakeAgyAskLast extends FakeAgyAsk {
  constructor() {
    super();
    this.question = 2;
  }
}
