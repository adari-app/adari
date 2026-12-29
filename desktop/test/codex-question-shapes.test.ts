// Codex 0.179.0's own question on a narrow pane and in its other shapes (the hints and labels wrapped, the countdown,
// the header without a count, options out of view), and "Implement this plan?" on a narrow pane: a port of
// CodexQuestionShapesTests.swift and CodexPlanNarrowTests.swift. The published screens (Codex's own test pictures,
// never a live pane) are Fixtures/CodexQuestion/codex-0.179.0-published-*.txt, read from their place in the repo.

import { createElement } from "react";
import { renderToStaticMarkup } from "react-dom/server";
import { afterEach, beforeEach, describe, expect, it } from "vitest";

import { NeedsCard } from "../src/renderer/chat/NeedsCard";
import { needsCards } from "../src/renderer/chat/needs-card-store";
import type { HostView } from "../src/shared/ipc-contract";
import { answerPrompt, type AnswerOutcome } from "../src/shared/prompt/answerer";
import { cardContent, codexCountdownLine, codexInViewLine, codexPlanLine, codexProgressLine } from "../src/shared/prompt/card";
import { codexPlan, codexPlanTrace, codexQuestion, codexQuestionTrace, matchPrompt, readingMatch, sameFingerprint, type PromptMatch } from "../src/shared/prompt/matcher";
import type { SidebarRow } from "../src/shared/sidebar-model";
import {
  D,
  drawing,
  listFrame,
  listScreen,
  permissionsList,
  planList,
  published,
  publishedDrawings,
  questionFrame,
  questionScreen,
  wrap,
  type QuestionDrawing,
} from "./support/codex-drawing";
import { C, CQ } from "./support/prompt-fixtures";

const pane = "w1:p1";
const read = (text: string, columns: number | null): PromptMatch | null => readingMatch(matchPrompt(text, pane, "codex", columns));
function matched(text: string, columns: number | null, note = ""): PromptMatch {
  const match = read(text, columns);
  if (match === null) throw new Error(`${note}\n${text}`);
  return match;
}
const flow = (match: PromptMatch): string[] => cardContent(match, "codex").flow!.split("\n");
const keys = (match: PromptMatch): string[] => match.options.map((option) => option.key);
const same = (a: PromptMatch, b: PromptMatch): boolean => sameFingerprint(a.fingerprint, b.fingerprint);
const trimmed = (text: string): string[] => text.replace(/\n+$/u, "").split("\n");
const widths = Array.from({ length: 81 }, (_, at) => at + 40);

const recorded: readonly [name: string, screen: string, of: QuestionDrawing][] = [
  ["1of2", CQ.q1of2, D.q1of2],
  ["2of2", CQ.q2of2, D.q2of2],
  ["long-1of2", CQ.long1of2, D.long1of2],
  ["long-2of2", CQ.long2of2, D.long2of2],
  ["one", CQ.one, D.one],
];

describe("the drawing", () => {
  it("is Codex's own, row for row", () => {
    for (const [name, screen, of] of recorded) {
      const frame = questionFrame(of, 120);
      expect(trimmed(screen).slice(-frame.length), name).toEqual(frame);
    }
    for (const { name, width, of } of publishedDrawings) expect(trimmed(published(name)), name).toEqual(questionFrame(of, width));
    const list = (screen: string, frame: string[]): void => expect(trimmed(screen).slice(-frame.length)).toEqual(frame);
    list(CQ.afterAll, listFrame(planList(), 120));
    list(CQ.planNarrow, listFrame(planList(), 63));
    list(CQ.permissionsList, listFrame(permissionsList, 120));
    list(published("plan-list"), listFrame(planList(null), 80));
    list(published("plan-list-context-usage"), listFrame(planList("89% used"), 80));
  });

  it("wraps the hints and a label at a narrow pane's width", () => {
    expect(questionFrame(D.q1of2, 55).slice(-2)).toEqual(["  tab to add notes | enter to submit answer", "  ←/→ to navigate questions | esc to interrupt"]);
    expect(questionFrame(D.q1of2, 40).slice(-4)).toEqual(["  tab to add notes", "  enter to submit answer", "  ←/→ to navigate questions", "  esc to interrupt"]);
    expect(questionFrame(D.q2of2, 40).some((row) => row.startsWith("       (Recommended)"))).toBe(true);
  });
});

describe("Codex's question at any width", () => {
  it("reads the recorded questions whole at every width from 40 to 120 columns, the pane's width known or not", () => {
    let reads = 0;
    for (const [name, , of] of recorded) {
      for (const width of widths) {
        for (const columns of [width, null]) {
          const match = matched(questionScreen(of, width), columns, `${name} at ${width}, columns ${columns}`);
          expect(match.question).toBe(of.question);
          expect(match.options.map((option) => [option.key, option.keys, option.label, option.detail, option.isReturnDefault])).toEqual(
            of.options.map(([label, detail], at) => [String(at + 1), [String(at + 1)], label, detail, at === 0]),
          );
          expect(match.codexProgress).toEqual({ index: of.index, total: of.total, unanswered: of.unanswered });
          expect([match.codexInView, match.codexCountdown]).toEqual([undefined, undefined]);
          reads += 1;
        }
      }
    }
    expect(reads).toBe(5 * 81 * 2);
  });

  it("is the same question at two widths where every row's end is told, and with the mark moved", () => {
    const wide = matched(questionScreen(D.q2of2, 120), 120);
    for (const width of [55, 42]) expect(same(matched(questionScreen(D.q2of2, width), width), wide), String(width)).toBe(true);
    for (const [name, , of] of recorded) {
      for (const width of [55, 40]) {
        const moved = matched(questionScreen({ ...of, marked: 1 }, width), width);
        expect(same(matched(questionScreen(of, width), width), moved), `${name} at ${width}`).toBe(true);
      }
    }
    const narrow = matched(questionScreen(D.q2of2, 40), 40);
    expect(same(narrow, matched(questionScreen(D.q1of2, 40), 40))).toBe(false);
    for (const [from, to] of [["Recommended", "Recommendef"], ["light", "right"]] as const) {
      expect(same(matched(questionScreen(D.q2of2, 40).replace(from, to), 40), narrow), from).toBe(false);
    }
  });

  it("takes only Codex's own hints, each whole and in its order", () => {
    const frame = questionFrame(D.q1of2, 55);
    const withFooter = (footer: string[]): string => ["•", "", ...frame.slice(0, -2), ...footer.map((row) => `  ${row}`)].join("\n");
    expect(read(withFooter(["tab to add notes | enter to submit answer", "←/→ to navigate questions | esc to interrupt"]), 55)).not.toBeNull();
    expect(read(withFooter(["tab to add notes | enter to submit answer", "⌃p / ⌃n change question | esc to interrupt"]), 55)).not.toBeNull();
    for (const footer of [
      ["tab to add notes | enter to submit", "answer | ←/→ to navigate questions | esc to interrupt"],
      ["tab to add notes | enter to submit answer", "←/→ to navigate questions"],
      ["tab to add notes | enter to submit answer", "esc to interrupt"],
      ["tab to add notes | enter to submit all", "←/→ to navigate questions | esc to interrupt"],
      ["tab to add notes", "enter to submit answer | ←/→ to navigate questions | esc to interrupt"],
      ["tab to add notes | enter to submit answer |", "←/→ to navigate questions | esc to interrupt"],
      ["tab or esc to clear notes | enter to submit answer"],
    ]) {
      expect(read(withFooter(footer), 90), footer.join(" / ")).toBeNull();
    }
  });
});

describe("the countdown", () => {
  it("is the card's line, never part of the question", () => {
    for (const width of [120, 55, 40]) {
      for (const columns of [width, null]) {
        const plain = matched(questionScreen(D.long1of2, width), columns);
        for (const time of ["1m 00s", "59s", "10s", "9s"]) {
          const match = matched(questionScreen({ ...D.long1of2, countdown: time }, width), columns, `${time} at ${width}`);
          expect(match.fingerprint).toEqual(plain.fingerprint);
          expect(match.options).toEqual(plain.options);
          const whole = `Question 1/2 (2 unanswered) · auto-resolves in ${time}`.length <= width - 4;
          expect(codexCountdownLine(match.codexCountdown)).toBe(whole ? `Codex moves on by itself in ${time}.` : "Codex moves on by itself soon.");
          expect(flow(match)).toEqual(["Your answer moves Codex on to question 2.", codexCountdownLine(match.codexCountdown)]);
        }
      }
    }
  });

  it("is the only thing that may follow the count", () => {
    for (const tail of [
      " · page 1/2 (⌃f)",
      " · auto-resolves in",
      " · auto-resolves in 1m",
      " · auto-resolves in 60",
      " · p",
      " ·",
      " · auto-resolves in 1m 00s · page 1/2",
      " · auto-resolves in soon",
      " auto-resolves in 59s",
      " · Auto-resolves in 59s",
    ]) {
      expect(read(CQ.q1of2.replace("(2 unanswered)", `(2 unanswered)${tail}`), 120), tail).toBeNull();
    }
  });
});

it("the header without a count, every question answered: where the answer goes", () => {
  for (const width of [120, 55, 40]) {
    const first = matched(questionScreen({ ...D.q1of2, unanswered: 0 }, width), width);
    expect(first.codexProgress).toEqual({ index: 1, total: 2, unanswered: 0 });
    expect([flow(first), codexProgressLine(first.codexProgress)]).toEqual([["Your answer moves Codex on to question 2."], "Question 1 of 2"]);
    expect(flow(matched(questionScreen({ ...D.q2of2, unanswered: 0 }, width), width))).toEqual(["This answers question 2. Codex then sends all 2 answers."]);
    expect(same(first, matched(questionScreen(D.q1of2, width), width))).toBe(false);
  }
});

describe("options out of view", () => {
  const scrolled = (start: number, rows: number, marked: number, total = 1): QuestionDrawing => ({ ...D.long1of2, total, unanswered: total, marked, window: { start, rows } });

  it("offers only the ones drawn, and says so", () => {
    // Options 2 and 3 whole, 3 marked: Codex's own row 4 is out of view.
    const match = matched(questionScreen(scrolled(1, 6, 2), 120), 120);
    expect(match.options.map((option) => [option.key, option.keys, option.label])).toEqual([
      ["2", ["2"], "quick-note"],
      ["3", ["3"], "scratchpad"],
    ]);
    expect(match.codexInView).toEqual({ first: 2, last: 3, total: 4, lastMayGoOn: false });
    expect(flow(match).at(-1)).toBe("Options 2 to 3 of 4 shown. See the rest in the Terminal.");
    // Option 1 marked, 2 cut in its description: offered, and said to be cut.
    const cut = matched(questionScreen(scrolled(0, 4, 0), 120), 120);
    expect([keys(cut), codexInViewLine(cut.codexInView)]).toEqual([["1", "2"], "Options 1 to 2 of 4 shown. Option 2 may be cut short. See the rest in the Terminal."]);
    // Codex's own row in view at the end is never offered.
    const end = matched(questionScreen(scrolled(2, 4, 3), 120), 120);
    expect([keys(end), codexInViewLine(end.codexInView)]).toEqual([["3"], "Option 3 of 4 shown. See the rest in the Terminal."]);
    // All four in view though the footer names a place.
    const all = CQ.q1of2.replace("  tab to add notes", "  option 1/4 | tab to add notes");
    expect(keys(matched(all, 120))).toEqual(["1", "2", "3"]);
  });

  it("does not offer a last option whose label may go on under the edge", () => {
    const of = drawing({
      question: "Which files?",
      options: [
        ["Keep every one", "Nothing goes."],
        ["Delete the old files only in tmp", "Frees some room."],
        ["Ask me", "One by one."],
      ],
      window: { start: 0, rows: 3 },
    });
    const screen = questionScreen(of, 40);
    expect(screen).toContain("2. Delete the old");
    expect(screen).not.toContain("files only in tmp");
    for (const columns of [40, null]) {
      const match = matched(screen, columns);
      expect(match.options.map((option) => option.label)).toEqual(["Keep every one"]);
      expect(match.codexInView).toEqual({ first: 1, last: 1, total: 4, lastMayGoOn: false });
    }
  });

  it("reads the hints with the place before them at every width", () => {
    for (const total of [1, 2]) {
      for (const width of widths) {
        const of = scrolled(0, Math.max(2, Math.floor(wrap(D.long1of2.options[0]![1], 12).length / 2)), 0, total);
        const match = matched(questionScreen(of, width), width, `${total} at ${width}`);
        expect([match.options[0]?.key, match.codexInView === undefined]).toEqual(["1", false]);
      }
    }
  });

  it("is not read when the place does not agree with the rows", () => {
    const screen = questionScreen(scrolled(1, 6, 2), 120);
    expect(read(screen, 120)).not.toBeNull();
    for (const place of ["option 2/4", "option 3/2", "option 3/10", "option 0/4", "option 3", "Option 3/4"]) expect(read(screen.replace("option 3/4", place), 120), place).toBeNull();
    expect(read(screen.replace("option 3/4 | ", ""), 120)).toBeNull();
  });
});

describe("the published screens and the look-alikes", () => {
  it("only the ones that end in Codex's own row, or say it is out of view, are cards", () => {
    const cards: Record<string, string[]> = { options: ["1", "2", "3"], "hidden-options-footer": ["2", "3", "4"] };
    const others = [
      "freeform", "freeform-remapped-interrupt", "freeform-remapped-submit", "multi-question-last", "options-notes-visible", "unanswered-confirmation", "wrapped-url",
      "async-long-prompt-active-input", "async-question-capped-other", "async-question-clipped-choice-rejected", "async-question-clipped-prompt",
      "async-question-collapsed-countdown", "async-question-inline-history-search", "async-question-multiline", "async-question-named-other",
      "async-question-narrow-other", "async-question-options-width-boundary", "async-question-other-clipped-width-boundary", "async-question-remapped-choice-footer",
      "async-question-wrapped-named-option", "async-question-wrapped-other", "async-question-wrapped-selected-option", "async-question-wrapped-url", "async-selected-other-placeholder",
    ];
    for (const name of [...publishedDrawings.map((each) => each.name), ...others]) {
      const match = read(published(name), null);
      expect(match === null ? undefined : keys(match), name).toEqual(cards[name]);
    }
    // With the row the tool always adds, every one with options is a card, at its own width and at a narrow one.
    for (const { name, width, of } of publishedDrawings) {
      for (const at of of.window === null ? [width, 55, 40] : [width]) {
        const match = matched(questionScreen({ ...of, other: true }, at), at, `${name} at ${at}`);
        expect(match.question).toBe(of.question);
        if (of.window === null) expect(match.options.map((option) => [option.label, option.detail]), `${name} at ${at}`).toEqual(of.options);
      }
    }
  });

  it("the same words in a reply are no card, nor are the notes row and the confirmation", () => {
    const box = ["", "› Ask Codex to do anything", "", "  gpt-model-1 xhigh · ~/work", ""];
    for (const width of [120, 55, 40]) {
      for (const countdown of [null, "45s"]) {
        const text = ["• Codex asks like this:", ...questionFrame({ ...D.q1of2, countdown }, width), ...box].join("\n");
        expect([read(text, width), codexQuestion(text, pane, width)]).toEqual([null, null]);
      }
    }
    for (const text of [CQ.notes, CQ.confirm, published("options-notes-visible"), published("unanswered-confirmation")]) expect(read(text, 120)).toBeNull();
    const notes = [...questionFrame(D.q1of2, 55).slice(0, -2), "  › Add notes", "", "", "", "  tab or esc to clear notes", "  enter to submit answer"];
    expect(read(notes.join("\n"), 55)).toBeNull();
  });

  it("some part of a wrapped question is still a trace of it", () => {
    for (const width of [120, 55, 40]) {
      const of = { ...D.long1of2, countdown: "45s" };
      expect(codexQuestionTrace(questionScreen(of, width))).toBe(true);
      expect(codexQuestionTrace(questionFrame(of, width)[1]!)).toBe(true);
      expect(codexQuestionTrace(questionFrame(D.q1of2, width).slice(width === 40 ? -4 : width === 55 ? -2 : -1).join("\n"))).toBe(true);
    }
    expect(codexQuestionTrace("  option 4/5 | tab to add notes")).toBe(true);
    for (const text of [CQ.after, CQ.afterAll, C.four]) expect(codexQuestionTrace(text)).toBe(false);
  });
});

/** The digit for `key` on the card `card` shows, its pane showing `screens` in turn (the last one stays). */
async function answer(key: string, card: string, ...screens: string[]): Promise<{ readonly type: AnswerOutcome["type"]; readonly sent: string[][] }> {
  const match = matched(card, null);
  const sent: string[][] = [];
  const outcome = await answerPrompt(
    {
      read: async () => (screens.length > 1 ? screens.shift()! : screens[0]!),
      sendKeys: async (names) => void sent.push([...names]),
      sleep: async () => undefined,
      columns: async () => null,
    },
    match.options.find((option) => option.key === key)!,
    match,
  );
  return { type: outcome.type, sent };
}

describe("answering the new shapes: the digit once, after a read that is still the card's question", () => {
  it("the countdown changing between the card and the reads", async () => {
    for (const width of [120, 55, 40]) {
      const first = (countdown: string | null): string => questionScreen({ ...D.long1of2, countdown }, width);
      for (const card of [first("45s"), first(null), first("1m 00s")]) {
        expect(await answer("2", card, first("44s"), questionScreen(D.long2of2, width)), String(width)).toEqual({ type: "sent", sent: [["2"]] });
      }
      // The key stops the countdown: the same question without it is the same question, not proof.
      expect(await answer("2", first("45s"), first("44s"), first(null))).toEqual({ type: "unsettled", sent: [["2"]] });
    }
  });

  it("a narrow question: the frame gone proves it, another question gets nothing", async () => {
    for (const width of [55, 40]) {
      const card = questionScreen(D.long2of2, width);
      expect(await answer("1", card, card, CQ.after)).toEqual({ type: "sent", sent: [["1"]] });
      expect(await answer("1", card, questionScreen(D.q2of2, width))).toEqual({ type: "changed", sent: [] });
    }
  });

  it("every question answered before: the next one, with none unanswered, proves it", async () => {
    for (const width of [120, 55, 40]) {
      const first = questionScreen({ ...D.long1of2, unanswered: 0 }, width);
      const second = questionScreen({ ...D.long2of2, unanswered: 0 }, width);
      expect(await answer("3", first, first, second)).toEqual({ type: "sent", sent: [["3"]] });
      expect((await answer("3", first, first, questionScreen(D.long2of2, width))).type).toBe("unsettled");
      expect(await answer("2", second, second, CQ.after)).toEqual({ type: "sent", sent: [["2"]] });
    }
  });

  it("options out of view: the list scrolled meanwhile sends nothing", async () => {
    const card = questionScreen({ ...D.long1of2, window: { start: 1, rows: 6 }, marked: 2 }, 120);
    expect(await answer("3", card, card, questionScreen(D.long2of2, 120))).toEqual({ type: "sent", sent: [["3"]] });
    expect(await answer("3", card, questionScreen({ ...D.long1of2, window: { start: 0, rows: 6 } }, 120))).toEqual({ type: "changed", sent: [] });
  });
});

describe("“Implement this plan?” on a narrow pane", () => {
  const labels = ["Yes, implement this plan", "Yes, clear context and implement", "No, stay in Plan mode"];

  it("is a card at every width, with its descriptions where Codex draws them", () => {
    for (const context of [null, "4% used", "123K used"]) {
      for (const width of widths) {
        const of = planList(context);
        const match = matched(listScreen(of, width), width, String(width));
        expect([match.kind, match.question]).toEqual(["codexPlan", "Implement this plan?"]);
        expect(match.options.map((option) => [option.label, option.keys, option.detail])).toEqual(
          labels.map((label, at) => [label, [String(at + 1)], width < 63 ? undefined : of.options[at]![1]]),
        );
        expect(flow(match)).toEqual([codexPlanLine]);
      }
    }
    for (const width of [55, 40]) expect(keys(matched(listScreen(planList(), width), null))).toEqual(["1", "2", "3"]);
  });

  it("is the same list with the mark moved, not the one with descriptions", () => {
    for (const width of [55, 40]) {
      const first = matched(listScreen(planList(), width), width);
      const moved = matched(listScreen(planList("4% used", 2), width), width);
      expect(moved.options.filter((option) => option.isReturnDefault).map((option) => option.key)).toEqual(["3"]);
      expect(same(first, moved)).toBe(true);
      expect(same(first, matched(listScreen(planList(), 120), 120))).toBe(false);
    }
  });

  it("no other list without descriptions is a card, nor this one on a pane with room for them", () => {
    for (const width of [55, 40]) {
      const plan = listScreen(planList(), width);
      expect(read(listScreen(permissionsList, width), width)).toBeNull();
      expect(codexPlan(listScreen({ ...permissionsList, title: "Implement this plan?" }, width), pane, width)).toBeNull();
      for (const [from, to] of [
        ["  Implement this plan?", "  Update Model Permissions"],
        ["  Implement this plan?", "  Implement the plan?"],
        ["  2. Yes, clear context and implement", "  2. Yes, clear context and implemen…"],
        ["  2. Yes, clear context and implement", "  2. Yes, clear context"],
        ["  2. Yes, clear context and implement", "     Yes, clear context and implement"],
        ["  2. Yes, clear context and implement", "  2. Yes, clear context and implement  Fresh"],
        ["  2. Yes, clear context and implement", "› 2. Yes, clear context and implement"],
        ["› 1. Yes, implement this plan", "  1. Yes, implement this plan"],
        ["› 1. Yes, implement this plan", "› 1. No, stay in Plan mode"],
        ["  3. No, stay in Plan mode", "  4. No, stay in Plan mode"],
        ["  3. No, stay in Plan mode", "  3. No, stay in Plan mode\n  4. Something else"],
        ["  3. No, stay in Plan mode\n", ""],
        ["  enter select · esc back", "  enter select"],
        ["  enter select · esc back", "  enter select · esc back\n\n› Ask Codex to do anything"],
      ] as const) {
        const changed = plan.replace(from, to);
        expect(changed).not.toBe(plan);
        expect(codexPlan(changed, pane, width), `${width}: ${to}`).toBeNull();
      }
      for (const columns of [63, 120]) expect(codexPlan(plan, pane, columns), String(columns)).toBeNull();
    }
  });

  it("each answer is its digit, and the list gone proves it", async () => {
    for (const width of [55, 40]) {
      const plan = listScreen(planList(), width);
      expect(codexPlanTrace(plan)).toBe(true);
      for (const [key, after] of [["1", CQ.planAfterImplement], ["2", CQ.planAfterFresh], ["3", CQ.planAfterStay]] as const) {
        const narrow = after.split("\n").flatMap((row) => (row === "" ? [""] : wrap(row, width))).join("\n");
        expect(await answer(key, plan, plan, narrow)).toEqual({ type: "sent", sent: [[key]] });
      }
      expect(await answer("1", plan, plan, plan)).toEqual({ type: "unsettled", sent: [["1"]] });
      for (const now of [listScreen(permissionsList, width), CQ.planAfterStay, questionScreen(D.q1of2, width)]) expect(await answer("2", plan, now)).toEqual({ type: "changed", sent: [] });
    }
  });
});

describe("the card rendered", () => {
  const host = { id: "box", name: "ubuntu-box", state: "connected", topology: null } as unknown as HostView;
  const row = { id: `box:${pane}`, paneID: pane, isAgent: true, kind: "codex", status: "blocked", title: "t" } as unknown as SidebarRow;
  const previous = (globalThis as { window?: unknown }).window;
  beforeEach(() => {
    (globalThis as { window?: unknown }).window = { herdrDesktop: {} };
  });
  afterEach(() => {
    (globalThis as { window?: unknown }).window = previous;
    needsCards.receive([]);
  });
  const render = (text: string, columns: number): string => {
    needsCards.receive([{ hostId: "box", paneId: pane, episode: "e1", incarnation: 1, connection: 1, epoch: 1, reading: matchPrompt(text, pane, "codex", columns), quiet: false, cleared: false }]);
    return renderToStaticMarkup(createElement(NeedsCard, { host, row, onShowTerminal: () => undefined }));
  };

  it("says how long Codex waits, and which digits pick with options out of view", () => {
    const counting = render(questionScreen({ ...D.q1of2, countdown: "45s" }, 80), 80);
    expect(counting).toContain('<div class="nc-flow">Your answer moves Codex on to question 2.\nCodex moves on by itself in 45s.</div>');
    expect(counting).toContain("1 to 4 pick · Return confirms selection");
    const hidden = render(questionScreen({ ...D.long1of2, total: 1, unanswered: 1, marked: 2, window: { start: 1, rows: 6 } }, 120), 120);
    expect(hidden).toContain("2 to 3 pick · Return confirms selection");
    expect(hidden).toContain("Options 2 to 3 of 4 shown. See the rest in the Terminal.");
  });
});
