// The card for a question no reader knows, as the page draws it (renderer/chat/ScreenCard.tsx): the screen whole, a
// button per option in view and key its hint names, none of them filled, and what each says before the click.
// The screens are recorded ones, read from their place in the repo.

import { createElement } from "react";
import { renderToStaticMarkup } from "react-dom/server";
import { afterEach, describe, expect, it, vi } from "vitest";

import { NeedsCard } from "../src/renderer/chat/NeedsCard";
import { needsCards } from "../src/renderer/chat/needs-card-store";
import { drawnRows, followSight, screenCardId, screenColumns, ScreenCardView, type ScreenCardViewProps } from "../src/renderer/chat/ScreenCard";
import { emptyScreenCard, type ScreenCardState } from "../src/renderer/chat/screen-card-store";
import type { HostView } from "../src/shared/ipc-contract";
import { pressLabel, pressLasts, pressName, pressOfKey, pressOfOption, screenTexts, type ScreenPress } from "../src/shared/prompt/screen-keys";
import { readScreenQuestion, type ScreenQuestion } from "../src/shared/prompt/screen-question";
import type { SidebarRow } from "../src/shared/sidebar-model";
import type { PanePrompt } from "../src/shared/prompt/view";
import { app, own, quietScreens, shownScreens } from "./support/screen-fixtures";

const none = (): void => undefined;
const state = (question: ScreenQuestion, more: Partial<ScreenCardState> = {}): ScreenCardState => ({ ...emptyScreenCard, question, offersKeys: question.asks, ...more });
const draw = (shown: ScreenCardState, more: Partial<ScreenCardViewProps> = {}): string =>
  renderToStaticMarkup(createElement(ScreenCardView, { state: shown, lines: [], live: true, connected: true, onClick: none, onToggleAbove: none, onShowTerminal: none, ...more }));

interface Button {
  readonly classes: string;
  readonly key: string | null;
  readonly text: string;
  readonly disabled: boolean;
}
const buttons = (html: string): Button[] =>
  [...html.matchAll(/<button([^>]*)>(.*?)<\/button>/gsu)].map(([, attributes = "", body = ""]) => ({
    classes: /class="([^"]*)"/u.exec(attributes)?.[1] ?? "",
    key: /data-screen-key="([^"]*)"/u.exec(attributes)?.[1] ?? null,
    text: body.replace(/<[^>]*>/gu, " ").replace(/\s+/gu, " ").trim(),
    disabled: /\sdisabled(?:=|\s|$)/u.test(attributes),
  }));
const keyButtons = (html: string): Button[] => buttons(html).filter((button) => button.key !== null);

const several = readScreenQuestion(own("agy-ask-question-2of3-multi-1.6.2"), "agy");
const bash = readScreenQuestion(app("Live/claude-2.1.303-bash-dialog"), "claude");

describe("the card", () => {
  it("shows the screen whole, a button per option in view, and one per key its hint names", () => {
    const html = draw(state(several));
    expect(shownScreens(html)).toHaveLength(1);
    expect(shownScreens(html)[0]).toHaveLength(several.rows.length);
    expect(shownScreens(html)[0]!.filter((row) => !row.startsWith("\u2500"))).toEqual(several.rows.filter((row) => !row.startsWith("\u2500")));
    expect(keyButtons(html).map((button) => button.key)).toEqual(["1", "2", "3", "4", "5", "6", "left", "up", "down", "right", "space", "enter", "escape"]);
    expect(keyButtons(html).slice(6).map((button) => button.text)).toEqual(["\u2190", "\u2191", "\u2193", "\u2192", "Space (toggle)", `Enter \u00B7 ${several.markedWords}`, "Esc (cancel)"]);
    expect(html).toContain('aria-label="Left"');
    expect(html.match(/class="sc-row on"/gu)).toHaveLength(1);
    expect(buttons(html).at(-1)).toMatchObject({ text: "Open Terminal", classes: "btn sm nc-term", key: null });
  });

  it("no button is filled, picked or first in line for the keys, a lasting grant's least of all", () => {
    for (const question of [several, bash, readScreenQuestion(app("Codex/codex-0.166.0-overlay-permissions"), "codex"), readScreenQuestion(app("Grok/grok-1.0.70-approval"), "grok")]) {
      const html = draw(state(question));
      for (const button of keyButtons(html)) expect(button.classes, button.text).toMatch(/^(?:nc-opt sc-opt|sc-key)$/u);
      expect(html).not.toMatch(/autofocus/iu);
      expect(html).not.toContain("accesskey");
    }
    expect(bash.options[1]!.isWide).toBe(true);
  });

  it("Claude's several questions and tick boxes (built by hand, never seen live) have their keys too", () => {
    expect(keyButtons(draw(state(readScreenQuestion(own("claude-built-ask-several"), "claude")))).map((button) => button.key)).toEqual(["1", "2", "3", "4", "5", "left", "up", "down", "right", "tab", "enter", "escape"]);
    expect(keyButtons(draw(state(readScreenQuestion(own("claude-built-ask-tick-boxes"), "claude")))).filter((button) => button.classes.startsWith("nc-opt"))).toHaveLength(5);
  });

  it("numbers past 9 have no button; the rows the CLI hides are counted", () => {
    const rows = Array.from({ length: 12 }, (_, at) => `${at === 0 ? "> " : "  "}${at + 1}. Choice ${at + 1}`).join("\n");
    const html = draw(state(readScreenQuestion(`Which?\n\n${rows}\n\n  \u2191/\u2193 Navigate \u00B7 enter Select`)));
    expect(keyButtons(html).map((button) => button.key)).toEqual(["1", "2", "3", "4", "5", "6", "7", "8", "9", "up", "down", "enter"]);
    expect(html).toContain("The arrow keys reach the choices past 9.");
    expect(draw(state(readScreenQuestion(own("agy-ask-question-1of3-55x24-more-below-1.6.2"), "agy")))).toContain("4 more below. The arrow keys reach them.");
  });

  it.each(quietScreens)("no button on a screen that asks nothing: %s", (_name, kind, text) => {
    const html = draw(state(readScreenQuestion(text, kind)));
    expect(keyButtons(html)).toEqual([]);
    expect(html).toContain(screenTexts.quiet);
    expect(buttons(html).at(-1)!.text).toBe("Open Terminal");
  });

  it("before its first read: the reading's lines; after a failed one: the Terminal", () => {
    const waiting = draw(emptyScreenCard, { lines: ["Which one?", "<b>"] });
    expect(shownScreens(waiting)).toEqual([["Which one?", "<b>"]]);
    expect(waiting).toContain("Reading the screen");
    expect(keyButtons(waiting)).toEqual([]);
    const failed = draw(state(several, { failed: true, offersKeys: false, note: screenTexts.failed }));
    expect(keyButtons(failed)).toEqual([]);
    expect(failed).toContain(screenTexts.terminal);
    expect(failed).toContain('<span class="nc-note" role="status">The pane could not be read, so nothing was sent.</span>');
  });

  it("a machine that does not answer: its buttons are off", () => {
    expect(keyButtons(draw(state(several), { connected: false })).every((button) => button.disabled)).toBe(true);
    expect(keyButtons(draw(state(several))).some((button) => button.disabled)).toBe(false);
  });

  it("Show more above", () => {
    const tall = readScreenQuestion([...Array.from({ length: 60 }, (_, at) => `Row ${at + 1}`), "Go on? [y/N]"].join("\n"));
    const closed = draw(state(tall));
    expect(buttons(closed)[0]!.text).toBe("Show more above");
    expect(shownScreens(closed)[0]).toHaveLength(40);
    const open = draw(state(tall, { showsAbove: true }));
    expect(buttons(open)[0]!.text).toBe("Show less");
    expect(shownScreens(open)[0]![0]).toBe("Row 1");
    expect(draw(state(several))).not.toContain("Show more above");
  });
});

describe("what a button says before the click", () => {
  const lasting = readScreenQuestion("Apply?\n  Allow once\n> Allow always for this folder\n  Deny");
  const texts = (question: ScreenQuestion): string[] => keyButtons(draw(state(question))).map((button) => button.text);
  const enterText = (question: ScreenQuestion): string => keyButtons(draw(state(question))).find((button) => button.key === "enter")!.text;

  it("a choice that lasts says so in a row of its own; the others have no row more", () => {
    const html = draw(state(bash));
    expect(bash.options.map((option) => option.isWide)).toEqual([false, true, false, false]);
    expect(texts(bash).slice(0, 4).map((text) => text.endsWith(screenTexts.wide))).toEqual([false, true, false, false]);
    expect(html.match(/sc-wide/gu)).toHaveLength(1);
    expect(draw(state(several))).not.toContain("sc-wide");
    expect(html).not.toMatch(/alertdialog|Asks before|title=/u);
  });

  it("Enter names the choice it takes, and says when that one lasts", () => {
    expect(enterText(lasting)).toBe(`Enter \u00B7 Allow always for this folder ${screenTexts.wide}`);
    expect(draw(state(lasting))).toContain(`aria-label="Enter \u00B7 Allow always for this folder. ${screenTexts.wide}"`);
    const once = readScreenQuestion("Apply?\n> Allow once\n  Allow always for this folder\n  Deny");
    expect(enterText(once)).toBe("Enter \u00B7 Allow once");
  });

  it("the words", () => {
    const enter = pressOfKey(several.keys.find((named) => named.key === "enter")!);
    expect(pressLabel(enter, several)).toBe(`Enter \u00B7 ${several.markedWords}`);
    expect(pressLasts(enter, several)).toBe(false);
    expect(pressLasts({ type: "key", key: "enter", word: null }, lasting), "Enter would pick the lasting choice").toBe(true);
    expect(pressLasts({ type: "key", key: "down", word: null }, lasting)).toBe(false);
    expect(bash.options.map((option) => pressLasts(pressOfOption(option), bash))).toEqual([false, true, false, false]);
    const yesNo = readScreenQuestion("Remove the old branch? [y/N]");
    expect(pressLabel({ type: "key", key: "yes", word: null }, yesNo)).toBe("y");
    expect(pressLabel({ type: "key", key: "enter", word: "submit all" }, yesNo), "no choice is marked").toBe("Enter (submit all)");
    const escape: ScreenPress = { type: "key", key: "escape", word: "cancel" };
    expect([pressLabel(escape, yesNo), pressName(escape)]).toEqual(["Esc (cancel)", "Esc"]);
    for (const text of Object.values(screenTexts)) expect(typeof text === "function" ? text("codex") : text).not.toMatch(/\u2014/u);
  });
});

describe("the rows as drawn", () => {
  it("only a rule's length is cut, a named one keeps its name", () => {
    const named = `${"\u2500".repeat(96)} pt-dec-seeds \u2500`;
    const rows = ["\u2500".repeat(110), "Which one?", "> 1. One", named];
    expect(screenColumns(rows)).toBe(10);
    const drawn = drawnRows(rows, 50);
    expect(drawn.map((row) => row.length)).toEqual([50, 10, 8, 50]);
    expect(drawn[3]!.endsWith(" pt-dec-seeds \u2500")).toBe(true);
    expect(drawnRows(["\u256D\u2500\u2500\u2500\u2500\u2500\u2500\u2500\u2500\u2500\u256E"], 4)).toEqual(["\u256D\u2500\u2500\u2500\u2500\u2500\u2500\u2500\u2500\u2500\u256E"]);
  });
});

describe("on the page", () => {
  const host = { id: "box", name: "build-box", state: "connected", topology: null, incarnation: 1, connection: 1, epoch: 1 } as unknown as HostView;
  const row = { paneID: "w1:p1", isAgent: true, status: "blocked", kind: "codex", name: "bookshop" } as unknown as SidebarRow;
  const prompt: PanePrompt = { hostId: "box", paneId: "w1:p1", episode: "e1", incarnation: 1, connection: 1, epoch: 1, reading: { type: "unmatched", lines: ["Which one?"] }, quiet: false, cleared: false };
  afterEach(() => {
    needsCards.receive([]);
    vi.unstubAllGlobals();
  });

  it("the unknown question's card is this one, under the agent's name", () => {
    vi.stubGlobal("window", { herdrDesktop: { listPrompts: () => Promise.resolve([]), onPromptsChanged: () => none, readScreenCard: none, pressScreenKey: none } });
    needsCards.receive([prompt]);
    const html = renderToStaticMarkup(createElement(NeedsCard, { host, row, onShowTerminal: none }));
    expect(html).toContain('data-needs-card="unmatched"');
    expect(html).toContain('<span class="nc-t">Codex needs you</span>');
    expect(shownScreens(html)).toEqual([["Which one?"]]);
    expect(html).not.toContain(screenTexts.terminal);
    expect(html).toContain("Open Terminal");
  });

  it("another question, agent or connection is another card", () => {
    const id = screenCardId(host, row, prompt);
    expect(screenCardId(host, row, { ...prompt, reading: null }), "the same block").toBe(id);
    for (const other of [{ episode: "e2" }, { connection: 2 }, { incarnation: 2 }, { epoch: 2 }]) expect(screenCardId(host, row, { ...prompt, ...other })).not.toBe(id);
    expect(screenCardId(host, { ...row, paneID: "w1:p2" }, prompt)).not.toBe(id);
  });

  it("on screen or off it, as the browser says; off it when the card goes away", () => {
    const seen: boolean[] = [];
    let tell: ((entries: { isIntersecting: boolean }[]) => void) | null = null;
    let stopped = false;
    vi.stubGlobal(
      "IntersectionObserver",
      class {
        constructor(callback: (entries: { isIntersecting: boolean }[]) => void) {
          tell = callback;
        }
        observe = none;
        disconnect = (): void => void (stopped = true);
      },
    );
    const stop = followSight({} as Element, (shown) => seen.push(shown));
    expect(seen, "nothing is read until the browser says it shows").toEqual([]);
    tell!([{ isIntersecting: true }]);
    tell!([{ isIntersecting: true }, { isIntersecting: false }]);
    stop();
    expect(seen).toEqual([true, false, false]);
    expect(stopped).toBe(true);
  });
});
