// The card for a question no reader knows, in the page (renderer/chat/screen-card-store.ts): what it shows as it
// follows the pane, and its clicks, one at a time. The phone's cases (CompanionScreenCardTests.swift), on a
// pane whose main half is the real press (screen-keys.ts).

import { describe, expect, it } from "vitest";

import { cardMark, cardRows, followMs, ScreenCardModel, settleMs, type ScreenCardState } from "../src/renderer/chat/screen-card-store";
import { pressOfKey, pressOfOption, pressScreenKey, screenTexts, type ScreenCardPane, type ScreenPress, type ScreenPressRequest, type ScreenPressResult, type ScreenReadResult } from "../src/shared/prompt/screen-keys";
import { readScreenQuestion, type ScreenKey } from "../src/shared/prompt/screen-question";
import { APIError } from "../src/main/herdr/wire";
import { own } from "./support/screen-fixtures";

const first = own("agy-ask-question-1of3-55x40-1.6.2");
const markerOn3 = own("agy-ask-question-1of3-marker-on-3-1.6.2");
const second = own("agy-ask-question-2of3-multi-1.6.2");

/** Lets every waiting step run. */
const steps = async (count = 60): Promise<void> => {
  for (let at = 0; at < count; at += 1) await Promise.resolve();
};

/** A pane under a card: its screen as each read finds it, what was typed, and reads the test can hold. */
class Pane {
  allowed = true;
  fails = false;
  inputs = 0;
  time = 1_000;
  reads = 0;
  readonly typed: string[] = [];
  readonly presses: ScreenPressRequest[] = [];
  readonly dropped: string[] = [];
  onKey: ((key: string) => void) | null = null;
  private held: (() => void)[] | null = null;
  private follower: (() => void) | null = null;
  readonly pane: ScreenCardPane;
  readonly card: ScreenCardModel;

  constructor(
    public screen: string,
    private readonly kind: string | null = "agy",
  ) {
    const episode = { status: "blocked", seq: null, since: null };
    this.pane = { hostId: "mac", paneId: "p1", episode: "e1", binding: { terminalID: "t1", kind, session: null, episode, incarnation: 1, connection: 1, epoch: 1, name: "Agent" } };
    this.card = new ScreenCardModel(
      {
        readScreenCard: () => this.read(),
        pressScreenKey: (request) => this.press(request),
        dropScreenCard: (visit) => this.dropped.push(visit),
      },
      this.pane,
      {
        now: () => this.time,
        // The card's own next read comes only when the test asks for it; the waits for a key's effect pass at once.
        sleep: (ms) => (ms === followMs ? new Promise((resolve) => (this.follower = resolve)) : Promise.resolve()),
      },
    );
  }

  private async text(): Promise<string | null> {
    this.reads += 1;
    if (this.held !== null) await new Promise<void>((resolve) => this.held!.push(resolve));
    return this.fails ? null : this.screen;
  }

  private async read(): Promise<ScreenReadResult> {
    const text = await this.text();
    return text === null ? { type: "unread" } : { type: "read", text, keys: this.allowed && readScreenQuestion(text, this.kind).asks };
  }

  private press(request: ScreenPressRequest): Promise<ScreenPressResult> {
    this.presses.push(request);
    const inputs = this.inputs;
    return pressScreenKey(
      {
        read: () => this.text(),
        dropped: () => this.dropped.includes(request.visit),
        allows: () => this.allowed,
        untouched: () => this.inputs === inputs,
        send: async (key) => {
          this.typed.push(key);
          this.onKey?.(key);
        },
      },
      request.press,
      request,
      this.kind,
    );
  }

  hold(): void {
    this.held = [];
  }
  letGo(): void {
    const held = this.held ?? [];
    this.held = null;
    for (const go of held) go();
  }

  /** The card's next read of its own, 2.5 s on. */
  async follow(): Promise<void> {
    const go = this.follower;
    this.follower = null;
    go?.();
    await steps();
  }

  async open(): Promise<this> {
    this.card.setOnScreen(true);
    await steps();
    return this;
  }

  get state(): ScreenCardState {
    return this.card.state();
  }

  key(key: ScreenKey): ScreenPress {
    return pressOfKey(this.state.question!.keys.find((named) => named.key === key)!);
  }
  option(number: number): ScreenPress {
    return pressOfOption(this.state.question!.options.find((option) => option.number === number)!);
  }

  async click(press: ScreenPress): Promise<void> {
    this.card.click(press);
    await this.card.settled();
  }
}

const open = (screen: string, kind: string | null = "agy"): Promise<Pane> => new Pane(screen, kind).open();

describe("a click", () => {
  it("goes once, with a read of its own", async () => {
    for (const [key, name] of [["left", "Left"], ["up", "Up"], ["down", "Down"], ["right", "Right"], ["space", "Space"], ["escape", "Escape"]] as const) {
      const pane = await open(second);
      const reads = pane.reads;
      pane.onKey = () => expect(pane.reads, key).toBe(reads + 1);
      await pane.click(pane.key(key));
      expect(pane.typed).toEqual([name]);
      expect(pane.state.note).toBeNull();
      expect(pane.state.sending).toBeNull();
    }
  });

  it("on a changed screen sends nothing, shows the new one, and the next click goes", async () => {
    for (const changed of [markerOn3, second, own("agy-ask-question-after-submit-1.6.2")]) {
      const pane = await open(first);
      const right = pane.key("right");
      pane.screen = changed;
      await pane.click(right);
      expect(pane.typed).toEqual([]);
      expect(pane.state.note).toBe("The screen changed. Check it and click again.");
      expect(cardRows(pane.state)).toEqual(readScreenQuestion(changed, "agy").rows);
      pane.screen = first;
      pane.time += 10_000;
      await pane.follow();
      pane.time += 10_000;
      await pane.click(pane.key("right"));
      expect(pane.typed).toEqual(["Right"]);
      expect(pane.state.note).toBeNull();
    }
  });

  it("Enter, y and a number go at the first click too", async () => {
    const cases: [string, (pane: Pane) => ScreenPress, string][] = [
      [first, (pane) => pane.key("enter"), "Enter"],
      [first, (pane) => pane.option(2), "2"],
      ["Remove the old branch? [y/N]", (pane) => pane.key("yes"), "y"],
    ];
    for (const [screen, press, name] of cases) {
      const pane = await open(screen);
      const reads = pane.reads;
      pane.onKey = () => expect(pane.reads, name).toBe(reads + 1);
      await pane.click(press(pane));
      expect(pane.typed).toEqual([name]);
      expect(pane.presses).toHaveLength(1);
    }
  });

  it("a second one during the first one's read does nothing, and one made after the first showed goes", async () => {
    const pane = await open(second);
    const reads = pane.reads;
    pane.hold();
    pane.card.click(pane.key("space"));
    pane.card.click(pane.key("down"));
    await steps();
    expect(pane.reads, "the second click reads nothing").toBe(reads + 1);
    expect(pane.typed).toEqual([]);
    pane.letGo();
    await pane.card.settled();
    expect(pane.typed, "though the screen stayed").toEqual(["Space"]);
    expect(pane.presses).toHaveLength(1);
    await pane.click(pane.key("down"));
    expect(pane.typed, "one made after it goes").toEqual(["Space", "Down"]);
  });

  it("a second one does nothing whatever becomes of the first: typing in the Terminal, a failed read, a refusal", async () => {
    const asks = "Allow this command?\n\n> 1. Yes\n  2. No";
    for (const [end, note] of [
      ["typed", screenTexts.changed],
      ["unread", screenTexts.failed],
      ["refused", "Not sent: It runs inside a shell"],
    ] as const) {
      const pane = await open(asks, null);
      const yes = pane.option(1);
      pane.hold();
      pane.card.click(yes);
      pane.card.click(yes);
      await steps();
      // The first prompt was answered in the Terminal: the next has the very same rows.
      if (end === "typed") pane.inputs += 1;
      if (end === "unread") pane.fails = true;
      if (end === "refused") pane.onKey = () => { throw new APIError("agent_unbound", "It runs inside a shell"); };
      pane.letGo();
      await pane.card.settled();
      expect(pane.presses, end).toHaveLength(1);
      expect(pane.state, end).toMatchObject({ note, sending: null, offersKeys: end !== "unread" });
      pane.fails = false;
      pane.onKey = null;
      const before = pane.typed.length;
      await pane.follow();
      expect(pane.typed, `${end}: nothing waited`).toHaveLength(before);
      await pane.click(yes);
      expect(pane.typed, `${end}: a new click on a new reading goes`).toHaveLength(before + 1);
    }
  });

  it("after a refusal the card needs a new reading first", async () => {
    const pane = await open(second);
    pane.onKey = () => {
      pane.onKey = null;
      pane.hold();
      throw new APIError("agent_unbound", "It runs inside a shell");
    };
    pane.card.click(pane.key("space"));
    await steps();
    pane.card.click(pane.key("down"));
    pane.letGo();
    await pane.card.settled();
    expect(pane.presses).toHaveLength(1);
    await pane.click(pane.key("down"));
    expect(pane.typed).toEqual(["Space", "Down"]);
  });

  it("a quick second one on the same number never answers the next question, not even one that looks the same", async () => {
    const asks = "Allow this command?\n\n> 1. Yes\n  2. No";
    const pane = await open(asks, null);
    const yes = pane.option(1);
    // The next question has the very same rows: no read can tell the two apart.
    pane.onKey = () => {
      pane.onKey = null;
      pane.card.click(yes);
    };
    pane.card.click(yes);
    pane.card.click(yes);
    await pane.card.settled();
    expect(pane.typed, "one behind the first, and one made right as its key went").toEqual(["1"]);
    await pane.click(yes);
    expect(pane.typed, "the card has shown the screen since").toEqual(["1", "1"]);
  });

  it("a second quick one never reaches the next question", async () => {
    const pane = await open(first);
    pane.onKey = () => (pane.screen = second);
    const right = pane.key("right");
    pane.card.click(right);
    pane.card.click(right);
    await pane.card.settled();
    expect(pane.typed).toEqual(["Right"]);
    expect(pane.presses).toHaveLength(1);
    expect(pane.state.note, "the first did what was asked: nothing to say").toBeNull();
    expect(cardRows(pane.state).some((row) => row.includes("Question 2/3"))).toBe(true);
  });

  it("none goes until a key's effect shows: a read right after it can still show the old question", async () => {
    const pane = await open(first);
    let late = 0;
    pane.onKey = () => (late = pane.reads + 2);
    const right = pane.key("right");
    pane.card.click(right);
    pane.card.click(right);
    for (let at = 0; at < 400 && (late === 0 || pane.reads < late); at += 1) await Promise.resolve();
    pane.card.click(right);
    pane.screen = second;
    await pane.card.settled();
    expect(pane.typed, "two reads still showed the old question").toEqual(["Right"]);
    expect(settleMs.reduce((sum, wait) => sum + wait, 0)).toBe(1_600);
  });

  it("right after the question changed is not sent; a marker's move holds none", async () => {
    const pane = await open(first);
    pane.screen = second;
    await pane.follow();
    const reads = pane.reads;
    await pane.click(pane.key("right"));
    expect([pane.typed, pane.reads]).toEqual([[], reads]);
    expect(pane.state.note).toBe(screenTexts.changed);
    pane.time += 1_000;
    await pane.click(pane.key("right"));
    expect(pane.typed).toEqual(["Right"]);
    const marker = await open(first);
    marker.screen = markerOn3;
    await marker.follow();
    expect(marker.state.question!.rows[cardMark(marker.state)!]).toContain("3. Cross-platform");
    await marker.click(marker.key("up"));
    expect(marker.typed).toEqual(["Up"]);
  });

  it("typing in the Terminal meanwhile, a failed read, or a pane that waits for nothing sends nothing", async () => {
    const pane = await open(first);
    const down = pane.key("down");
    pane.hold();
    pane.card.click(down);
    await steps();
    pane.inputs += 1;
    pane.letGo();
    await pane.card.settled();
    expect(pane.state.note).toBe(screenTexts.changed);
    pane.fails = true;
    await pane.click(down);
    expect(pane.state).toMatchObject({ note: "The pane could not be read, so nothing was sent.", failed: true, offersKeys: false });
    pane.fails = false;
    await pane.follow();
    expect(pane.state).toMatchObject({ note: null, failed: false, offersKeys: true });
    pane.allowed = false;
    await pane.click(down);
    expect(pane.state.offersKeys, "the same screen, but Herdr says the pane waits for nothing").toBe(false);
    await pane.click(down);
    expect(pane.typed).toEqual([]);
  });

  it("no key on a screen that asks nothing", async () => {
    for (const name of ["agy-idle-start", "agy-working", "agy-ask-question-after-submit-1.6.2", "agy-model-picker-1.5.14"]) {
      const pane = await open(own(name));
      expect(pane.state.offersKeys, name).toBe(false);
      expect(cardRows(pane.state).length, name).toBeGreaterThan(0);
      await pane.click({ type: "key", key: "down", word: null });
      expect([pane.typed, pane.presses], name).toEqual([[], []]);
    }
  });
});

describe("a card off screen", () => {
  it("reads no more, and drops its click, here and in main", async () => {
    const pane = await open(first);
    pane.hold();
    pane.card.click(pane.key("down"));
    pane.card.click(pane.key("down"));
    await steps();
    pane.card.setOnScreen(false);
    expect(pane.dropped).toEqual([pane.presses[0]!.visit]);
    pane.letGo();
    await steps();
    const reads = pane.reads;
    await pane.follow();
    expect(pane.reads, "no read while it is away").toBe(reads);
    expect(pane.typed).toEqual([]);
    expect(pane.presses).toHaveLength(1);
    expect(pane.state).toMatchObject({ sending: null, note: null });
    pane.card.click({ type: "key", key: "down", word: "navigate" });
    await steps();
    expect(pane.presses, "no click while it is away").toHaveLength(1);
    // Back: it reads at once, and a click on that reading goes, as another visit.
    pane.card.setOnScreen(true);
    pane.card.click({ type: "key", key: "down", word: "navigate" });
    expect(pane.presses, "none before it: the dropped one's key may have gone").toHaveLength(1);
    await steps();
    expect(pane.reads).toBe(reads + 1);
    await pane.click(pane.key("down"));
    expect(pane.typed).toEqual(["Down"]);
    expect(pane.presses[1]!.visit).not.toBe(pane.presses[0]!.visit);
  });

  it("a window out of sight (main drops the click): those made meanwhile go nowhere either", async () => {
    const pane = await open(first);
    pane.hold();
    for (let at = 0; at < 3; at += 1) pane.card.click(pane.key("down"));
    await steps();
    pane.dropped.push(pane.presses[0]!.visit);
    pane.letGo();
    await steps(300);
    expect(pane.typed).toEqual([]);
    expect(pane.presses).toHaveLength(1);
    expect(pane.state).toMatchObject({ sending: null, note: null });
    await pane.click(pane.key("down"));
    expect(pane.typed, "in sight again").toEqual(["Down"]);
  });
});

describe("an answer", () => {
  it("on a screen that changed since the card showed it sends nothing, and says so", async () => {
    const pane = await open(first);
    const two = pane.option(2);
    pane.screen = markerOn3;
    await pane.click(two);
    expect(pane.typed).toEqual([]);
    expect(pane.state.note).toBe(screenTexts.changed);
  });

  it("compares the rows above while they are on show", async () => {
    const output = Array.from({ length: 59 }, (_, at) => `Row ${at + 2}`);
    for (const [ask, press, name] of [
      ["Proceed? [y/N]", (pane: Pane) => pane.key("yes"), "y"],
      ["Proceed? [y/N]", (pane: Pane) => pane.key("enter"), "Enter"],
      ["Proceed?\n> 1. Yes\n  2. No", (pane: Pane) => pane.option(1), "1"],
    ] as const) {
      const staging = ["Deploy to staging", ...output, ask].join("\n");
      const pane = await open(staging, null);
      pane.card.toggleAbove();
      expect(cardRows(pane.state)[0]).toBe("Deploy to staging");
      pane.screen = staging.replace("staging", "production");
      await pane.click(press(pane));
      expect(pane.typed, "another target").toEqual([]);
      expect(pane.state.note).toBe(screenTexts.changed);
      await pane.click(press(pane));
      expect(pane.typed).toEqual([name]);
    }
  });
});

describe("Show more above", () => {
  it("shows the whole read, and closes when another question comes", async () => {
    const tall = [...Array.from({ length: 60 }, (_, at) => `Row ${at + 1}`), "Go on? [y/N]"].join("\n");
    const pane = await open(tall, null);
    expect(cardRows(pane.state)).toHaveLength(40);
    pane.card.toggleAbove();
    expect(cardRows(pane.state)).toHaveLength(61);
    pane.screen = tall.replace("Go on?", "Stop?");
    await pane.follow();
    expect(pane.state).toMatchObject({ showsAbove: false, shownQuestions: 1 });
  });
});
