// The card for a question no reader knows, in the main process (src/main/prompt/screen-card.ts and
// shared/prompt/screen-keys.ts): each click makes a fresh read, and its one key goes only while that read shows the
// rows the card showed. What it defends against: a key landing on another question than the one the person looked at.

import { describe, expect, it } from "vitest";

import { APIError } from "../src/main/herdr/wire";
import { HostRegistry } from "../src/main/hosts";
import { PaneInputs } from "../src/main/pane-inputs";
import { PromptService } from "../src/main/prompt/prompts";
import { ScreenCardService } from "../src/main/prompt/screen-card";
import { stopBindingOf } from "../src/shared/agent-stop";
import { PaneReadGate } from "../src/shared/chat/live-reader";
import { isScreenCardPane, isScreenPressRequest, pressesOf, pressOfKey, pressOfOption, screenTexts, type ScreenCardPane, type ScreenPress, type ScreenPressRequest } from "../src/shared/prompt/screen-keys";
import { readScreenQuestion, shownRows, type ScreenKey } from "../src/shared/prompt/screen-question";
import { app, own } from "./support/screen-fixtures";
import { backend, changeAgent, clock, duringRead, FakeHerdr, show, snapshot } from "./support/prompt-herdr";

const shapes = "Pick a shape for the badge\n\n> Circle\n  Triangle\n  Square\n\n  \u2190/\u2192 Page \u00B7 \u2191/\u2193 Navigate \u00B7 space Toggle \u00B7 tab Next \u00B7 enter Select \u00B7 esc Skip";
const moved = shapes.replace("> Circle\n  Triangle", "  Circle\n> Triangle");
const colours = shapes.replace("a shape", "a colour").replace("Circle", "Red");
const numbered = "Pick a shape for the badge\n\n  Shapes\n> 1. Circle\n  2. Always circle, don't ask again\n\n  \u2191/\u2193 Navigate \u00B7 enter Select";

async function setup(screen: string, options: { readonly kind?: string; readonly status?: string; readonly startScreen?: () => boolean } = {}) {
  const { kind = "claude", status = "blocked" } = options;
  const json = snapshot();
  const herdr = new FakeHerdr(json, { "w1:p1": [screen], "w1:p2": [""] });
  for (const entry of [herdr.agentEntry("w1:p1"), herdr.paneEntry("w1:p1")]) Object.assign(entry, { agent: kind, agent_status: status });
  const epoch = { value: 1 };
  const registry = new HostRegistry(() => undefined);
  registry.add({ id: "mac", name: "Mac mini", kind: "demo", address: "demo", platform: "macOS" }, backend(herdr, epoch));
  await registry.refreshAll();
  const gate = new PaneReadGate();
  const inputs = new PaneInputs();
  const prompts = new PromptService(registry, () => undefined, clock(), gate, inputs);
  await prompts.tick();
  const cards = new ScreenCardService(registry, prompts, gate, inputs, options.startScreen);
  const pane = (): ScreenCardPane => ({
    hostId: "mac",
    paneId: "w1:p1",
    episode: prompts.list().find((prompt) => prompt.paneId === "w1:p1")?.episode ?? "none",
    binding: stopBindingOf(registry.list()[0]!, "w1:p1", "Claude"),
  });
  const press = (key: ScreenKey | number, more: { readonly text?: string; readonly withAbove?: boolean; readonly visit?: string } = {}): ScreenPressRequest => {
    const { text = screen, withAbove = false, visit = "1.0" } = more;
    const question = readScreenQuestion(text, kind);
    const { options: numbers, keys } = pressesOf(question);
    const button: ScreenPress = typeof key === "number" ? pressOfOption(numbers.find((option) => option.number === key)!) : pressOfKey(keys.find((named) => named.key === key)!);
    return { ...pane(), visit, press: button, rows: shownRows(question, withAbove), withAbove };
  };
  const typed = (): unknown[] => herdr.sent("pane.send_keys").map((params) => params["keys"]);
  return { herdr, epoch, registry, prompts, cards, inputs, pane, press, typed };
}

const methods = (herdr: FakeHerdr): string[] => herdr.requests.map((line) => (JSON.parse(line) as { method: string }).method);

describe("one click", () => {
  it("the screens here are ones no reader knows", async () => {
    for (const screen of [shapes, numbered, "Remove the old branch?\nIt has 3 commits.\n(y/n/a)", own("claude-built-ask-several")]) {
      const { prompts } = await setup(screen);
      expect(prompts.list()[0]!.reading!.type).toBe("unmatched");
    }
  });

  it("asks Herdr, reads the pane, then sends its one key", async () => {
    const keys: [ScreenKey, string][] = [["left", "Left"], ["up", "Up"], ["down", "Down"], ["right", "Right"], ["space", "Space"], ["tab", "Tab"], ["escape", "Escape"]];
    for (const [key, name] of keys) {
      const s = await setup(shapes);
      const before = s.herdr.requests.length;
      expect(await s.cards.press(s.press(key))).toEqual({ type: "sent" });
      expect(s.typed()).toEqual([[name]]);
      const after = methods(s.herdr).slice(before);
      expect(after.slice(after.indexOf("session.snapshot"), after.indexOf("pane.send_keys") + 1)).toEqual(["session.snapshot", "pane.read", "pane.send_keys"]);
      expect(s.herdr.sent("pane.read").at(-1)!["lines"]).toBe(200);
      expect(s.inputs.generation("mac", "w1:p1"), "a chip pick under way stops at it").toBe(1);
    }
  });

  it.each([
    ["the marker moved", moved],
    ["another question", colours],
    ["a finished reply", "\u25CF Done. The badge is a circle."],
    ["a message box", app("Live/claude-2.1.303-idle-field")],
    ["output under the hint", `${shapes}\n\n\u25CF Circle it is.`],
    ["a running turn under it", `${shapes}\n\n\u273B Drawing\u2026 (2s \u00B7 esc to interrupt)`],
  ])("a changed screen sends nothing and comes back: %s", async (_name, screen) => {
    const s = await setup(shapes);
    show(s.herdr, "w1:p1", screen);
    for (const press of [s.press("down"), s.press("enter")]) {
      expect(await s.cards.press(press)).toMatchObject({ type: "changed", text: screen });
    }
    expect(s.typed()).toEqual([]);
  });

  it("the rows above count while they are on show", async () => {
    const tall = [...Array.from({ length: 60 }, (_, at) => `Row ${at + 1}`), "Go on? [y/N]"].join("\n");
    const s = await setup(tall);
    const closed = s.press("no");
    const open = s.press("no", { withAbove: true });
    expect([closed.rows.length, open.rows.length]).toEqual([40, 61]);
    show(s.herdr, "w1:p1", tall.replace("Row 1\n", "Row 0\n"));
    expect((await s.cards.press(open)).type).toBe("changed");
    expect(s.typed()).toEqual([]);
    expect((await s.cards.press(closed)).type).toBe("sent");
    expect(s.typed()).toEqual([["n"]]);
  });

  it("Enter, y and the numbers go at the one click too, a lasting choice's among them", async () => {
    const yesNo = "Remove the old branch?\nIt has 3 commits.\n(y/n/a)";
    for (const [screen, key, name] of [[shapes, "enter", "Enter"], [yesNo, "yes", "y"], [yesNo, "enter", "Enter"], [numbered, 1, "1"], [numbered, 2, "2"]] as const) {
      const s = await setup(screen);
      expect(await s.cards.press(s.press(key))).toEqual({ type: "sent" });
      expect(s.typed(), `${key}`).toEqual([[name]]);
    }
  });

  it("a button the screen does not have is not sent, whatever the page says", async () => {
    const s = await setup(shapes);
    for (const press of [
      { type: "number", number: 1, words: "Circle", isWide: false },
      { type: "key", key: "yes", word: null },
      { type: "key", key: "down", word: "something else" },
    ] as const) {
      expect((await s.cards.press({ ...s.press("down"), press })).type).toBe("changed");
    }
    const lasting = await setup(numbered);
    const asPlain = lasting.press(2);
    expect((await lasting.cards.press({ ...asPlain, press: { type: "number", number: 2, words: "Circle", isWide: false } })).type).toBe("changed");
    expect([...s.typed(), ...lasting.typed()]).toEqual([]);
  });

  it("typing in the pane's Terminal while the read is out sends nothing", async () => {
    const s = await setup(shapes);
    duringRead(s.herdr, () => s.inputs.bump("mac", "w1:p1"));
    expect((await s.cards.press(s.press("down"))).type).toBe("changed");
    expect(s.typed()).toEqual([]);
  });

  it("a failed read, or a connection that changed under it, sends nothing", async () => {
    const failed = await setup(shapes);
    failed.herdr.readFails = true;
    expect(await failed.cards.press(failed.press("down"))).toEqual({ type: "unread" });
    expect(await failed.cards.read(failed.pane())).toEqual({ type: "unread" });
    const crossed = await setup(shapes);
    duringRead(crossed.herdr, () => (crossed.epoch.value = 2));
    expect(await crossed.cards.press(crossed.press("down"))).toEqual({ type: "unread" });
    // A connection newer than the one the page saw.
    const later = await setup(shapes);
    const press = later.press("down");
    later.epoch.value = 2;
    await later.registry.refreshAll();
    expect((await later.cards.press(press)).type).toBe("changed");
    expect([...failed.typed(), ...crossed.typed(), ...later.typed()]).toEqual([]);
  });

  it.each(["terminal", "session", "kind", "unblocked", "closed"])("another agent or state in the pane sends nothing: %s", async (change) => {
    for (const when of ["before", "during"] as const) {
      const s = await setup(shapes);
      const press = s.press("down");
      if (when === "before") changeAgent(s.herdr, change);
      else
        duringRead(s.herdr, async () => {
          changeAgent(s.herdr, change);
          await s.registry.refreshAll();
        });
      // A pane that is gone cannot be read at all.
      expect((await s.cards.press(press)).type, when).toBe(change === "closed" && when === "before" ? "unread" : "changed");
      expect(s.typed(), when).toEqual([]);
    }
  });

  it("a refusal says why; a key that went out unanswered says so", async () => {
    const s = await setup(shapes);
    const real = s.herdr.roundTrip.bind(s.herdr);
    let failure: Error = new APIError("agent_unbound", "It runs inside a shell");
    s.herdr.roundTrip = (line) => ((JSON.parse(line) as { method: string }).method === "pane.send_keys" ? Promise.reject(failure) : real(line));
    expect(await s.cards.press(s.press("down"))).toEqual({ type: "refused", note: "Not sent: It runs inside a shell" });
    failure = new Error("the line dropped");
    expect(await s.cards.press(s.press("down"))).toEqual({ type: "unconfirmed", note: screenTexts.unconfirmed });
  });
});

describe("dropped clicks", () => {
  it("a card that goes away while its click's read is out sends nothing; another card's click goes on", async () => {
    const s = await setup(shapes);
    duringRead(s.herdr, () => s.cards.drop("1.0"));
    expect(await s.cards.press(s.press("down"))).toEqual({ type: "dropped" });
    expect(s.typed()).toEqual([]);
    const other = await setup(shapes);
    duringRead(other.herdr, () => other.cards.drop("9.0"));
    expect(await other.cards.press(other.press("down"))).toEqual({ type: "sent" });
  });

  it.each([
    ["minimized or hidden", (cards: ScreenCardService, out: boolean) => cards.setPaused(out)],
    ["Settings over Chat", (cards: ScreenCardService, out: boolean) => cards.setCovered(out)],
  ])("out of sight (%s): the pane is not read, and a click whose read is out is dropped", async (_name, sight) => {
    const s = await setup(shapes);
    duringRead(s.herdr, () => sight(s.cards, true));
    expect(await s.cards.press(s.press("down"))).toEqual({ type: "dropped" });
    const reads = s.herdr.sent("pane.read").length;
    expect(await s.cards.read(s.pane())).toEqual({ type: "paused" });
    expect(await s.cards.press(s.press("down"))).toEqual({ type: "dropped" });
    expect(s.herdr.sent("pane.read")).toHaveLength(reads);
    expect(s.typed()).toEqual([]);
    sight(s.cards, false);
    expect(await s.cards.read(s.pane())).toEqual({ type: "read", text: shapes, keys: true });
    expect(await s.cards.press(s.press("down"))).toEqual({ type: "sent" });
  });

  it("a page that reloads drops them too", async () => {
    const s = await setup(shapes);
    duringRead(s.herdr, () => s.cards.pageGone());
    expect(await s.cards.press(s.press("down"))).toEqual({ type: "dropped" });
    expect(s.typed()).toEqual([]);
  });

  it("one key or answer per pane at a time", async () => {
    const s = await setup(shapes);
    let second: unknown = null;
    let keys: unknown = null;
    duringRead(s.herdr, async () => {
      second = await s.cards.press(s.press("down", { visit: "2.0" }));
      keys = s.prompts.isAnswering("mac", "w1:p1");
    });
    expect(await s.cards.press(s.press("down"))).toEqual({ type: "sent" });
    expect(second).toEqual({ type: "busy" });
    expect(keys).toBe(true);
    expect(s.typed()).toEqual([["Down"]]);
    expect(s.prompts.isAnswering("mac", "w1:p1")).toBe(false);
  });
});

describe("the panes that take keys", () => {
  it("a blocked pane whose question no reader knows", async () => {
    const s = await setup(shapes);
    expect(await s.cards.read(s.pane())).toEqual({ type: "read", text: shapes, keys: true });
  });

  it("not one whose question has a card of its own", async () => {
    const screen = app("Live/claude-2.1.303-bash-dialog");
    const s = await setup(screen);
    expect(s.prompts.list()[0]!.reading!.type).toBe("matched");
    const reads = s.herdr.sent("pane.read").length;
    expect(await s.cards.read(s.pane()), "nor is it read for this card").toEqual({ type: "paused" });
    expect(s.herdr.sent("pane.read")).toHaveLength(reads);
    expect((await s.cards.press(s.press("escape"))).type).toBe("changed");
    expect(s.typed()).toEqual([]);
  });

  it("not a working, done or idle one", async () => {
    for (const status of ["working", "done", "idle"]) {
      for (const kind of ["claude", "codex", "agy"]) {
        const s = await setup(shapes, { status, kind });
        expect(await s.cards.read(s.pane()), `${kind} ${status}`).toEqual({ type: "paused" });
        expect((await s.cards.press(s.press("down"))).type, `${kind} ${status}`).toBe("changed");
        expect(s.typed()).toEqual([]);
      }
    }
  });

  it("a done or idle Antigravity pane only while its fresh screen ends in one of agy's own footers", async () => {
    // Antigravity CLI says done while its questions show: the end of one no reader knows raises this card too.
    const asks = `Pick a shape for the badge\n\n> Circle\n  Triangle\n\n  \u2191/\u2193 Navigate \u00B7 enter Confirm`;
    for (const status of ["done", "idle"]) {
      const s = await setup(asks, { kind: "agy", status });
      expect(s.prompts.list()[0]).toMatchObject({ whileNotBlocked: true, reading: { type: "unmatched", agyTrace: true } });
      expect(await s.cards.read(s.pane())).toMatchObject({ keys: true });
      const down = s.press("down");
      for (const over of [own("agy-idle-start"), own("agy-idle-after-reply"), own("agy-working"), shapes]) {
        show(s.herdr, "w1:p1", over);
        expect(await s.cards.read(s.pane())).toMatchObject({ keys: false });
        expect((await s.cards.press(down)).type).toBe("changed");
      }
      expect(s.typed()).toEqual([]);
      show(s.herdr, "w1:p1", asks);
      expect(await s.cards.press(down)).toEqual({ type: "sent" });
    }
  });

  it("not under an agent's start screen", async () => {
    const s = await setup(shapes, { startScreen: () => true });
    expect(await s.cards.read(s.pane())).toMatchObject({ keys: false });
    expect((await s.cards.press(s.press("down"))).type).toBe("changed");
    expect(s.typed()).toEqual([]);
  });
});

describe("what the page may ask for", () => {
  it("only a whole request", async () => {
    const s = await setup(shapes);
    const good = s.press("down");
    expect(isScreenCardPane(s.pane())).toBe(true);
    expect(isScreenPressRequest(good)).toBe(true);
    expect(isScreenPressRequest(JSON.parse(JSON.stringify(good)))).toBe(true);
    for (const bad of [
      null,
      { ...good, binding: null },
      { ...good, visit: "" },
      { ...good, rows: "Circle" },
      { ...good, rows: [1] },
      { ...good, withAbove: undefined },
      { ...good, press: { type: "key", key: "ctrl+c", word: null } },
      { ...good, press: { type: "number", number: 10, words: "Ten", isWide: false } },
      { ...good, press: { type: "text", text: "rm" } },
    ]) {
      expect(isScreenPressRequest(bad), JSON.stringify(bad)?.slice(0, 80)).toBe(false);
    }
  });
});
