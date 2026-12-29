// Antigravity CLI's question dialog and its call (src/shared/prompt/agy-ask.ts, agy-ask-call.ts), on every sample of
// CLI 1.6.2 and drawn at every width: a port of Tests/HerdrKitTests/AntigravityAskQuestionTests.swift and of the
// reading and form cases of the mobile app tests' CompanionAgyAskCardTests.swift.

import { describe, expect, it } from "vitest";

import { cachedChat } from "../src/main/launch-cache";
import {
  agyAskAgrees,
  agyAskDialog,
  agyAskForm,
  agyAskHasReview,
  agyAskIsMulti,
  agyAskIsWhole,
  agyAskMarker,
  agyAskMatch,
  agyAskMovesOn,
  agyAskOption,
  agyAskOptionCount,
  agyAskPicked,
  agyAskPlan,
  agyAskQuestionText,
  agyAskSameText,
  type AgyAskDialog,
} from "../src/shared/prompt/agy-ask";
import { pendingAgyAskCall, readAgyAskCall, type AgyAskCall } from "../src/shared/prompt/agy-ask-call";
import { cardContent, firstCardSelection } from "../src/shared/prompt/card";
import { agyAskCut, agyKind, agyQuestion, agyTrace, matchPrompt, needsTallRead, readingAgyAsk, readingMatch, sameFingerprint } from "../src/shared/prompt/matcher";
import { promptLike } from "../src/shared/prompt/quiet";
import { pendingToolCalls } from "../src/shared/prompt/subject";
import { showsAgyQuestion, showsDoneNeedsYou } from "../src/shared/prompt/view";
import { needsPillKind } from "../src/shared/needs-pill";
import { safePrimaryApproval } from "../src/shared/sidebar-prefs";
import { A, agyCall, asked, cutLines, FakeAgyAsk, fullLines } from "./support/agy-ask-fixtures";
import { whole } from "./support/chat-lines";

function dialog(text: string): AgyAskDialog {
  const read = agyAskDialog(text);
  if (read === null) throw new Error("no dialog");
  return read;
}
const pending = (lines: readonly string[]): AgyAskCall | null => pendingAgyAskCall(pendingToolCalls(whole(`${lines.join("\n")}\n`, "antigravity")));

describe("the dialog on the screen", () => {
  it.each([
    ["first", 1, 1, false, [], 0],
    ["tall", 1, 1, false, [], 0],
    ["short", 1, 1, false, [], 4],
    ["markerOn3", 1, 3, false, [], 0],
    ["answered", 1, 3, false, [3], 0],
    ["multi", 2, 1, true, [], 0],
    ["ticked", 2, 2, true, [1, 2], 0],
    ["last", 3, 1, false, [], 0],
  ] as const)("reads the sample %s", (name, number, marker, isMulti, picked, below) => {
    const read = dialog(A[name]);
    expect([read.number, read.total, agyAskMarker(read), agyAskIsMulti(read)]).toEqual([number, 3, marker, isMulti]);
    expect(read.options.filter(agyAskPicked).map((option) => option.number)).toEqual(picked);
    expect([read.above, read.below, agyAskOptionCount(read)]).toEqual([0, below, 6]);
    expect(agyAskIsWhole(read)).toBe(below === 0);
    expect(read.options.at(-1)!.isWriteIn).toBe(below === 0);
    expect(agyAskAgrees(read, agyCall)).toBe(true);
  });

  it("reads the words, the cut hint and each tick", () => {
    expect(agyAskQuestionText(dialog(A.multi))).toBe("Which core features do you want to include in the initial version?");
    expect(dialog(A.multi).hint).toBe("↑/↓ navigate · ← back · → next · space toggle · enter");
    expect(dialog(A.ticked).options.map((option) => option.tick)).toEqual(["on", "on", "off", "off", "off", "none"]);
    expect(agyAskOption(dialog(A.answered), 3)?.tick).toBe("picked");
    expect(agyAskDialog(A.after)).toBeNull();
  });

  it("the fake draws what the samples hold, row for row", () => {
    const drawn = (text: string): string[] => {
      const rows = text.replace(/\n+$/, "").split("\n");
      return rows.slice(rows.indexOf("Question"));
    };
    const pane = new FakeAgyAsk();
    expect(pane.rows()).toEqual(drawn(A.first));
    pane.size.optionRows = 12;
    expect(pane.rows()).toEqual(drawn(A.short));
    pane.size.optionRows = null;
    pane.send("3");
    expect(pane.rows()).toEqual(drawn(A.multi));
    for (const key of ["Space", "Down", "Space"]) pane.send(key);
    expect(pane.rows()).toEqual(drawn(A.ticked));
    pane.send("Left");
    expect(pane.rows()).toEqual(drawn(A.answered));
    pane.send("Right");
    pane.send("Right");
    expect(pane.rows()).toEqual(drawn(A.last));
  });

  it("reads every question at every width from 40 to 160, all on show or scrolled, and agrees with the call", () => {
    let read = 0;
    for (let width = 40; width <= 160; width += 1) {
      for (const optionRows of [null, 20, 14]) {
        const pane = new FakeAgyAsk(agyCall, { width, optionRows });
        pane.picks = [new Set([3]), new Set([1, 4]), new Set()];
        for (let question = 0; question < 3; question += 1) {
          pane.question = question;
          for (const marker of [1, 4, 6]) {
            pane.markers[question] = marker;
            const shown = agyAskDialog(pane.text());
            expect(shown, `${width} columns, ${optionRows} rows, question ${question + 1}, marker ${marker}`).not.toBeNull();
            expect([shown!.number, agyAskMarker(shown!), agyAskOptionCount(shown!)]).toEqual([question + 1, marker, 6]);
            expect(agyAskAgrees(shown!, agyCall)).toBe(true);
            for (const option of shown!.options) expect(agyAskPicked(option)).toBe(pane.picks[question]!.has(option.number));
            read += 1;
          }
        }
      }
    }
    expect(read).toBe(121 * 3 * 3 * 3);
  });

  it("counts the options hidden above", () => {
    const pane = new FakeAgyAsk(agyCall, { width: 55, optionRows: 12 });
    for (let at = 0; at < 5; at += 1) pane.send("Down");
    const read = dialog(pane.text());
    expect(read.above).toBeGreaterThan(0);
    expect([read.below, agyAskOptionCount(read), agyAskMarker(read), agyAskIsWhole(read)]).toEqual([0, 6, 6, false]);
    expect(agyAskAgrees(read, agyCall)).toBe(true);
  });

  it("takes the mode line or the needs-you count at the last row's end, nothing else", () => {
    const tail = "⚑ 1 needs you · alt+[ agents";
    expect(A.last).toContain(tail);
    for (const other of ["auto · Gemini 4 Hydrogen · low", tail, "⚑ 12 need you", "⚑ 1 needs you · alt+[", "⚑ 1 needs you · al…"]) {
      expect(agyAskDialog(A.last.replace(tail, other)), other).not.toBeNull();
    }
    for (const other of ["⚑ needs you", "⚑ 1 needs you to pay", "⚑ 1 agents"]) expect(agyAskDialog(A.last.replace(tail, other)), other).toBeNull();
  });

  it.each([
    ["another title", A.first, "\nQuestion\n", "\nSwitch Model\n"],
    ["no place", A.first, "Question 1/3: ", ""],
    ["4 of 3", A.first, "Question 1/3: ", "Question 4/3: "],
    ["no hint", A.first, "  ↑/↓ Navigate · → Next · enter Select · esc Skip\n", ""],
    ["no marker", A.first, "> 1. ", "  1. "],
    ["two markers", A.first, "  2. ", "> 2. "],
    ["a number missing", A.first, "  4. ", "  5. "],
    ["a box missing", A.multi, "3. [ ] ", "3. "],
    ["a next question after the last", A.last, "← Back ·", "← Back · → Next ·"],
  ])("is no dialog with %s", (_name, text, from, to) => {
    expect(text).toContain(from);
    expect(agyAskDialog(text.replace(from, to))).toBeNull();
  });

  it("is no dialog with more below it", () => {
    expect(agyAskDialog(`${A.first}\n> \n`)).toBeNull();
  });

  it("leaves the CLI's other pickers refused", () => {
    const rows = ["Switch Model", "─".repeat(55), "", "> 1. Gemini 4 Hydrogen", "  2. Gemini 4 Neon", "", "  ↑/↓ Navigate · enter Select · esc Close"];
    const picker = [...rows, "esc to cancel              ⚑ 1 needs you · alt+[ agents"].join("\n");
    for (const text of [picker, picker.replace("esc Close", "tab Complete")]) {
      expect(agyAskDialog(text)).toBeNull();
      expect(agyQuestion(text, "p")).toBeNull();
      expect(agyTrace(text)).toBe(false);
      expect(agyAskCut(text)).toBe(false);
    }
  });
});

describe("the pane's reading", () => {
  it("offers nothing to answer with one key, on an agy pane only", () => {
    for (const name of ["first", "tall", "markerOn3", "answered", "multi", "ticked", "last"] as const) {
      const reading = matchPrompt(A[name], "p", agyKind);
      const match = readingMatch(reading)!;
      expect([match.kind, match.options], name).toEqual(["agyQuestions", []]);
      expect(readingAgyAsk(reading), name).toEqual(dialog(A[name]));
      expect(firstCardSelection(match)).toBe(-1);
      expect([cardContent(match, agyKind).kind, cardContent(match, agyKind).header]).toEqual(["asks", "Antigravity CLI asks"]);
      expect(needsPillKind(match)).toBe("input");
      expect(safePrimaryApproval(match)).toBeNull();
      expect([showsAgyQuestion(reading), showsDoneNeedsYou(reading), promptLike(A[name], agyKind)], name).toEqual([true, true, true]);
      expect(agyQuestion(A[name], "p"), "no digit answers it").toBeNull();
      for (const other of ["claude", "codex", "grok", null]) expect(readingMatch(matchPrompt(A[name], "p", other))?.kind).not.toBe("agyQuestions");
    }
  });

  it("is unmatched with options hidden, and still says which dialog it is", () => {
    const reading = matchPrompt(A.short, "p", agyKind);
    expect(reading.type).toBe("unmatched");
    expect(readingAgyAsk(reading)).toEqual(dialog(A.short));
    expect([showsAgyQuestion(reading), promptLike(A.short, agyKind)]).toEqual([true, true]);
    expect(readingAgyAsk(matchPrompt(A.after, "p", agyKind))).toBeNull();
    expect(readingAgyAsk(matchPrompt(A.short, "p", "claude"))).toBeNull();
  });

  it("is the same question with the marker or a tick moved, not the next one", () => {
    const print = (text: string) => agyAskMatch(dialog(text), "p").fingerprint;
    expect(sameFingerprint(print(A.first), print(A.markerOn3))).toBe(true);
    expect(sameFingerprint(print(A.first), print(A.answered))).toBe(true);
    expect(sameFingerprint(print(A.multi), print(A.ticked))).toBe(true);
    expect(sameFingerprint(print(A.first), print(A.multi))).toBe(false);
    expect(sameFingerprint(print(A.multi), print(A.last))).toBe(false);
  });

  it("reads a dialog taller than the first read again, taller", () => {
    // The last 40 rows of a dialog of more: its title and rule above them.
    const pane = new FakeAgyAsk(agyCall, { width: 40, optionRows: null });
    const forty = pane.rows().slice(-40).join("\n");
    expect(pane.rows().length).toBeGreaterThan(44);
    expect([agyAskDialog(forty), agyAskCut(forty), needsTallRead(forty, agyKind), needsTallRead(forty, "claude")]).toEqual([null, true, true, false]);
    expect(agyAskCut(pane.text())).toBe(false);
    expect(agyAskCut(A.tall)).toBe(false);
  });
});

describe("the call on file", () => {
  it("is whole in the full transcript, and waits until its result is read", () => {
    expect(pending(fullLines.slice(0, 2))).toEqual(agyCall);
    expect(agyCall.questions.map((question) => [question.isMulti, question.options.length])).toEqual([
      [false, 5],
      [true, 5],
      [false, 5],
    ]);
    expect(pending(fullLines.slice(0, 3))).toBeNull();
    expect(pending(fullLines)).toBeNull();
  });

  it("is never used when it is cut or not of its kind", () => {
    expect(pending(cutLines.slice(0, 2))).toBeNull();
    const short = '[{"question":"Which one?","options":["A","B"],"is_multi_select":false}]';
    expect(readAgyAskCall({ questions: short }, undefined)).toEqual({ questions: [asked("Which one?", ["A", "B"])] });
    expect(readAgyAskCall({ questions: short }, ["tool_calls"]), "the step says cut").toBeNull();
    expect(readAgyAskCall({ questions: short.slice(0, -4) }, undefined)).toBeNull();
    for (const bad of [{ question: "Which?" }, { question: "", options: ["A"] }, { question: "W", options: [] }, { question: "W", options: ["A", 2] }]) {
      expect(readAgyAskCall({ questions: [bad] }, undefined), JSON.stringify(bad)).toBeNull();
    }
    expect(readAgyAskCall({ questions: [] }, undefined)).toBeNull();
    expect(readAgyAskCall(null, undefined)).toBeNull();
  });

  it("never reaches the launch cache on disk", () => {
    const timeline = whole(`${fullLines.slice(0, 2).join("\n")}\n`, "antigravity");
    expect(JSON.stringify(timeline)).toContain("Cross-platform mobile app");
    const kept = JSON.stringify(cachedChat(timeline));
    expect(kept).toContain("ask_question");
    for (const words of ["Cross-platform mobile app", "Which core features", "askQuestions"]) expect(kept).not.toContain(words);
  });

  it("does not agree with a screen that differs in any part", () => {
    const read = dialog(A.first);
    const [first, ...rest] = agyCall.questions;
    const call = (changed: Partial<AgyAskCall["questions"][number]>): AgyAskCall => ({ questions: [{ ...first!, ...changed }, ...rest] });
    expect(agyAskAgrees(read, call({}))).toBe(true);
    expect(agyAskAgrees(read, { questions: agyCall.questions.slice(0, 2) }), "another count").toBe(false);
    expect(agyAskAgrees(read, call({ question: `${first!.question} Now?` }))).toBe(false);
    expect(agyAskAgrees(read, call({ isMulti: true })), "another kind").toBe(false);
    expect(agyAskAgrees(read, call({ options: first!.options.toReversed() }))).toBe(false);
    expect(agyAskAgrees(read, call({ options: [...first!.options, "F"] }))).toBe(false);
    // Hidden options are not compared, but counted.
    const short = dialog(A.short);
    expect(agyAskAgrees(short, agyCall)).toBe(true);
    expect(agyAskAgrees(short, call({ options: first!.options.slice(0, -1) }))).toBe(false);
  });

  it("a row's end is a space or a cut word", () => {
    expect(agyAskSameText("one  two\nthree", ["one two", "three"])).toBe(true);
    expect(agyAskSameText("averylongword end", ["averylo", "ngword end"])).toBe(true);
    expect(agyAskSameText("one two", ["one"])).toBe(false);
    expect(agyAskSameText("one two", ["onetwo"])).toBe(false);
    expect(agyAskSameText("one", ["one", "two"])).toBe(false);
    expect(agyAskSameText("one", [])).toBe(false);
  });
});

describe("what the card asks", () => {
  it("every question of the call the screen agrees with, every option whole", () => {
    for (const text of [A.first, A.short, A.multi, A.last]) {
      const form = agyAskForm(dialog(text), agyCall)!;
      expect(form.source).toEqual({ type: "call", call: agyCall });
      expect(form.pages.map((page) => [page.question, page.isMulti])).toEqual(agyCall.questions.map((question) => [question.question, question.isMulti]));
      expect([agyAskHasReview(form), agyAskMovesOn(form)]).toEqual([true, false]);
      form.pages.forEach((page, at) => {
        expect(page.options.map((option) => [option.title, option.detail].filter((part) => part !== null).join(" \u2014 "))).toEqual(agyCall.questions[at]!.options);
      });
    }
    const option = agyAskForm(dialog(A.first), agyCall)!.pages[0]!.options[0]!;
    expect(option.title).toBe("(Recommended) Web app (React or Next.js)");
    expect(option.detail?.startsWith("This option builds")).toBe(true);
  });

  it("without a call that agrees, the screen's own question when it is whole, else none", () => {
    const other: AgyAskCall = { questions: [1, 2, 3].map((at) => asked(`Other ${at}?`, ["A", "B"])) };
    for (const call of [null, other]) {
      const form = agyAskForm(dialog(A.multi), call)!;
      expect(form.source).toEqual({ type: "screen", dialog: dialog(A.multi) });
      expect(form.pages.map((page) => [page.number, page.options.length])).toEqual([[2, 5]]);
      expect([form.total, agyAskMovesOn(form), agyAskHasReview(form)]).toEqual([3, true, false]);
      expect(agyAskForm(dialog(A.short), call), "options hidden").toBeNull();
    }
    expect(agyAskMovesOn(agyAskForm(dialog(A.last), null)!)).toBe(false);
  });

  it("an answer needs a pick for every question, of a kind it can take", () => {
    const plan = (...picks: [number, number[]][]) => agyAskPlan({ type: "call", call: agyCall }, picks.map(([question, options]) => ({ question, options })));
    expect(plan([1, [3]], [3, [2]])).toBeNull();
    expect(plan([1, [3]], [2, []], [3, [2]])).toBeNull();
    expect(plan([1, [3, 4]], [2, [1]], [3, [2]]), "two answers to a single choice").toBeNull();
    expect(plan([1, [6]], [2, [1]], [3, [2]]), "the write-in row").toBeNull();
    expect(plan([1, [1.5]], [2, [1]], [3, [2]])).toBeNull();
    expect(plan([1, [3]], [1, [3]], [3, [2]]), "one question twice").toBeNull();
    expect(plan([1, [3]], [2, [1, 5]], [3, [2]])).not.toBeNull();
    expect(agyAskPlan({ type: "screen", dialog: dialog(A.short) }, [{ question: 1, options: [1] }]), "options hidden").toBeNull();
  });
});
