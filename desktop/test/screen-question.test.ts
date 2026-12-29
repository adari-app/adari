// The reader of a question no other reader knows (shared/prompt/screen-question.ts): the phone's cases
// (Tests/HerdrKitTests/ScreenQuestionTests.swift) on the same recorded screens, read from their place in the repo,
// and the phone's own answer on every recorded screen (support/screen-question-phone.ts).
//
// `claude-built-*` are built by hand from the recorded one-question dialog: nobody has seen them live.

import { createHash } from "node:crypto";
import { describe, expect, it } from "vitest";

import { hintKeys, marksWide, optionHasKey, optionWords, reachLine, readScreenQuestion, screenful, shownMark, shownRows, showsMessageBox, type ScreenQuestion } from "../src/shared/prompt/screen-question";
import { app, own, quietScreens, repo } from "./support/screen-fixtures";
import { phoneReadings } from "./support/screen-question-phone";

const agy = (name: string): ScreenQuestion => readScreenQuestion(own(`agy-${name}`), "agy");
const keys = (question: ScreenQuestion): string[] => question.keys.map(({ key, word }) => (word === null ? key : `${key} ${word}`));
const numbers = (question: ScreenQuestion): number[] => question.options.map((option) => option.number);
const labels = (question: ScreenQuestion): string[] => question.options.map((option) => option.label);
const marked = (question: ScreenQuestion): number[] => question.options.filter((option) => option.marked).map((option) => option.number);
const rule = "\u2500".repeat(60);
const hint = "\n\n  \u2191/\u2193 Navigate \u00B7 enter Select";
const asksNothing = (question: ScreenQuestion, name: string): void => {
  expect(question.asks, name).toBe(false);
  expect(question.keys, name).toEqual([]);
  expect(question.options, name).toEqual([]);
};

describe("the phone's answer on every recorded screen", () => {
  const digest = (question: ScreenQuestion): string =>
    createHash("sha256")
      .update(
        JSON.stringify([
          question.rows,
          question.above,
          question.asks,
          question.options.map((o) => [o.number, o.label, o.detail, o.marked, o.isWide]),
          question.keys.map((k) => [k.key, k.word]),
          question.hiddenAbove,
          question.hiddenBelow,
          question.markedRow,
          question.markedWords,
        ]),
      )
      .digest("hex")
      .slice(0, 12);
  const said = (question: ScreenQuestion): string => {
    if (!question.asks) return "none";
    const options = question.options.map((o) => `${o.number}${o.marked ? "*" : ""}${o.isWide ? "!" : ""}`).join(" ");
    const hidden = [...(question.hiddenAbove > 0 ? [`^${question.hiddenAbove}`] : []), ...(question.hiddenBelow > 0 ? [`v${question.hiddenBelow}`] : [])].join(" ");
    return ["asks", options, keys(question).join(", "), hidden].join(" | ");
  };

  it.each(phoneReadings.map((reading) => [reading.file, reading] as const))("%s", (file, reading) => {
    const text = repo(file);
    const question = readScreenQuestion(text, reading.kind === "" ? null : reading.kind);
    expect({ said: said(question), rows: question.rows.length, above: question.above.length }).toEqual({ said: reading.said, rows: reading.rows, above: reading.above });
    expect(digest(question), "every row, word and mark").toBe(reading.whole);
    expect(digest(readScreenQuestion(text)), "without the agent's name").toBe(reading.noKind);
  });

  it("covers every agent's questions and screens that ask nothing", () => {
    expect(phoneReadings.length).toBeGreaterThan(290);
    for (const kind of ["agy", "claude", "codex", "grok"]) {
      const of = phoneReadings.filter((reading) => reading.kind === kind);
      expect(of.some((reading) => reading.said !== "none"), kind).toBe(true);
      expect(of.some((reading) => reading.said === "none"), kind).toBe(true);
    }
  });
});

describe("Antigravity CLI's several questions", () => {
  it("the first of three reads whole, with its options and the hint's keys", () => {
    for (const name of ["ask-question-1of3-55x40-1.6.2", "ask-question-1of3-55x100-1.6.2"]) {
      const question = agy(name);
      expect(question.asks, name).toBe(true);
      expect(question.rows[0], "from the title over the frame's rule").toBe("Question");
      expect(question.rows[3]).toBe("Question 1/3: What platform or tech stack would you");
      expect(question.rows.at(-1)).toBe("esc to cancel              \u2691 1 needs you \u00B7 alt+[ agents");
      expect(question.above, "the frame's top was found").toEqual([]);
      expect(numbers(question)).toEqual([1, 2, 3, 4, 5, 6]);
      expect(marked(question)).toEqual([1]);
      expect(question.options[1]!.label).toMatch(/^iOS native app \(SwiftUI\) \u2014 This option creates a native iPhone and iPad experience/u);
      expect(question.options[1]!.label).toMatch(/integration with Apple Maps and Calendar\.$/u);
      expect(question.options[5]!.label).toBe("Write-in...");
      expect(keys(question)).toEqual(["up navigate", "down navigate", "right next", "enter select", "escape skip"]);
      expect([question.hiddenAbove, question.hiddenBelow]).toEqual([0, 0]);
    }
  });

  it("wrapped rows stay as drawn", () => {
    const { rows } = agy("ask-question-1of3-55x40-1.6.2");
    const at = rows.indexOf("  2. iOS native app (SwiftUI) \u2014 This option creates a");
    expect(at).toBeGreaterThan(0);
    expect(rows[at + 1]).toBe("native iPhone and iPad experience using Apple's");
  });

  it("hidden rows are counted, and the arrows are there", () => {
    const question = agy("ask-question-1of3-55x24-more-below-1.6.2");
    expect(question.hiddenBelow).toBe(4);
    expect(numbers(question)).toEqual([1, 2]);
    expect(question.keys.slice(0, 2).map((named) => named.key)).toEqual(["up", "down"]);
    expect(question.options[1]!.label, "the count is not the option's words").not.toContain("more");
    expect(reachLine(question)).toBe("4 more below. The arrow keys reach them.");
  });

  it("the marker and an answer move the marked row", () => {
    const moved = agy("ask-question-1of3-marker-on-3-1.6.2");
    expect(marked(moved)).toEqual([3]);
    expect(moved.rows[moved.markedRow!]).toBe("> 3. Cross-platform mobile app (React Native or Expo) \u2014");
    const answered = agy("ask-question-1of3-answered-1.6.2");
    expect(answered.options[2]!.label).toMatch(/^\u2713 Cross-platform mobile app/u);
    expect(moved.rows).not.toEqual(answered.rows);
    expect(moved.rows).not.toEqual(agy("ask-question-1of3-55x40-1.6.2").rows);
  });

  it("tick boxes read with Space, and a hint cut at the pane's edge", () => {
    const question = agy("ask-question-2of3-multi-1.6.2");
    expect(question.options).toHaveLength(6);
    expect(question.options[0]!.label).toMatch(/^\[ \] Day-by-day itinerary builder/u);
    expect(keys(question)).toEqual(["left back", "up navigate", "down navigate", "right next", "space toggle", "enter", "escape cancel"]);
    const ticked = agy("ask-question-2of3-multi-two-ticked-1.6.2");
    expect(ticked.options[0]!.label).toMatch(/^\[x\] /u);
    expect(marked(ticked)).toEqual([2]);
    expect(keys(agy("ask-question-3of3-submit-1.6.2"))).toEqual(["left back", "up navigate", "down navigate", "enter submit all", "escape skip"]);
  });

  it("the questions agy's own reader knows read here too", () => {
    const command = agy("command-ask");
    expect(command.options.map((option) => option.isWide)).toEqual([false, true, true, false]);
    expect(numbers(command)).toEqual([1, 2, 3, 4]);
    expect(command.rows[0]).toBe("Command");
    expect(keys(command).at(-1)).toBe("escape cancel");
    expect(agy("command-ask-reason-rebuilt-2026-11-30").options).toHaveLength(4);
    expect(labels(agy("create-file-ask"))).toEqual(["Yes, allow creation", "No, deny creation"]);
    expect(agy("edit-file-ask").options).toHaveLength(2);
    const trust = agy("trust-119");
    expect(trust.asks).toBe(true);
    expect(trust.options).toEqual([]);
    expect(trust.markedWords).toBe("Yes, I trust this folder");
    expect(keys(trust)).toEqual(["up navigate", "down navigate", "enter confirm"]);
  });
});

describe("screens that are no question", () => {
  it.each(quietScreens)("%s has no key", (name, kind, text) => {
    for (const as of [kind, null]) asksNothing(readScreenQuestion(text, as), `${name} as ${as ?? "none"}`);
    expect(readScreenQuestion(text, kind).rows.length).toBeGreaterThan(0);
  });

  it("a blank screen, a finished reply that ends in a list, a hint's words above the box", () => {
    for (const blank of ["", "\n \n", "\u001b[2J\u001b[H"]) asksNothing(readScreenQuestion(blank), JSON.stringify(blank));
    const list = "Here is what I did:\n\n  1. Read the plan.\n  2. Fixed the test.\n  3. Ran it again.";
    asksNothing(readScreenQuestion(list), "a list");
    const box = `${rule}\n\u276F\n${rule}\n  Opus | 7% ctx\n`;
    for (const reply of [list, "Press enter to continue or esc to cancel", "Which one?\n\n  1. This\n  2. That"]) {
      asksNothing(readScreenQuestion(`${reply}\n\n${box}`, "claude"), reply);
    }
  });
});

describe("Claude Code", () => {
  it("the recorded dialog reads from its top rule", () => {
    const question = readScreenQuestion(app("ClaudeAsk/claude-2.1.325-ask-sample"), "claude");
    expect(numbers(question), "the choice under the inner rule too").toEqual([1, 2, 3, 4, 5]);
    expect(question.options[0]!.label).toBe("CLI and API tests (Recommended)");
    expect(question.options[0]!.detail).toBe("Run the full CLI suite and snapshot checks in headless mode right now. Local, under 90 seconds.");
    expect(question.rows[1]).toBe(" \u2610 Q01");
    expect(keys(question)).toEqual(["up navigate", "down navigate", "enter select", "escape cancel"]);
    const full = readScreenQuestion(app("ClaudeAsk/claude-2.1.325-ask-checkbox"), "claude");
    expect(full.rows[1]).toBe(" \u2610 Q01");
    expect(full.options).toHaveLength(5);
    expect(full.options[0]!.label).toMatch(/^\[ \] /u);
  });

  it("several questions and tick boxes, as built by hand (never seen live)", () => {
    const several = readScreenQuestion(own("claude-built-ask-several"), "claude");
    expect(several.rows[1]).toBe("\u2190  \u2610 Q01  \u2610 Q02  \u2610 Q03  \u2714 Submit  \u2192");
    expect(several.options).toHaveLength(5);
    expect(several.keys.map((named) => named.key)).toEqual(["left", "up", "down", "right", "tab", "enter", "escape"]);
    const ticks = readScreenQuestion(own("claude-built-ask-tick-boxes"), "claude");
    expect(labels(ticks)).toEqual(["[x] macOS", "[ ] Linux", "[ ] Windows", "[ ] Type something", "Chat about this"]);
    expect(marked(ticks)).toEqual([2]);
  });

  it("the approvals read on every recorded width, the lasting choice told", () => {
    for (const name of ["bash-dialog", "narrow39-bash-dialog", "narrow54-bash-dialog", "named-bash-dialog"]) {
      const question = readScreenQuestion(app(`Live/claude-2.1.303-${name}`), "claude");
      expect(numbers(question), name).toEqual([1, 2, 3, 4]);
      expect(question.options.map((option) => option.isWide).slice(0, 2), name).toEqual([false, true]);
      expect(keys(question), name).toEqual(["tab amend", "escape cancel"]);
      expect(question.rows.some((row) => row.includes("Bash command")), `${name}: from the frame's top`).toBe(true);
    }
    const trust = readScreenQuestion(app("Live/claude-2.1.303-trust-dialog"), "claude");
    expect(trust.rows[1]).toBe(" Accessing workspace:");
    expect(trust.markedWords).toBe("No, exit");
    expect(keys(trust), "a marked list: the arrows reach its rows").toEqual(["up", "down", "enter confirm", "escape cancel"]);
  });
});

describe("Codex and Grok", () => {
  it("Codex's forms", () => {
    const form = readScreenQuestion(app("Codex/codex-0.166.0-form-boolean"), "codex");
    expect(labels(form)).toEqual(["True", "False"]);
    expect(keys(form)).toEqual(["enter submit", "escape cancel"]);
    expect(form.rows, "no frame top: the last screenful, here the whole read").toHaveLength(39);
    const three = readScreenQuestion(app("Codex/codex-0.166.0-form-message-only"), "codex");
    expect(three.options[1]).toMatchObject({ label: "Deny", detail: "Decline this request and continue" });
    const grant = readScreenQuestion(app("Codex/codex-0.166.0-overlay-permissions"), "codex");
    expect(grant.options).toHaveLength(4);
    expect(grant.options[2]!.isWide, "for this session").toBe(true);
    expect(keys(grant)).toEqual(["enter confirm", "escape cancel"]);
    const typed = readScreenQuestion(app("Codex/codex-0.166.0-form-text"), "codex");
    expect(keys(typed), "Ctrl+X Enter is no plain Enter").toEqual(["escape cancel"]);
    expect(typed.options).toEqual([]);
  });

  it("Codex's questions; with the cursor in its notes field no number", () => {
    const one = readScreenQuestion(app("CodexQuestion/codex-0.171.0-question-1of2"), "codex");
    expect(numbers(one)).toEqual([1, 2, 3, 4]);
    expect(keys(one)).toEqual(["left navigate questions", "right navigate questions", "tab add notes", "enter submit answer", "escape interrupt"]);
    const notes = readScreenQuestion(app("CodexQuestion/codex-0.171.0-question-2of2-notes"), "codex");
    expect(notes.asks).toBe(true);
    expect(notes.options).toEqual([]);
    expect(keys(notes)).toEqual(["tab clear notes", "enter submit all", "escape clear notes"]);
    expect(labels(readScreenQuestion(app("CodexQuestion/codex-0.171.0-question-built-confirm"), "codex"))).toEqual(["Proceed", "Go back"]);
  });

  it("Grok's approval reads from its bar, and never offers Esc", () => {
    const question = readScreenQuestion(app("Grok/grok-1.0.70-approval"), "grok");
    expect(question.rows[0]).toMatch(/^\u2503 \u203A {2}Probe/u);
    expect(numbers(question)).toEqual([1, 2, 3, 4, 5]);
    expect(question.options.map((option) => option.isWide)).toEqual([true, true, false, false, false]);
    expect(question.options.filter((option) => option.marked).map((option) => option.label)).toEqual(["Yes, proceed"]);
    expect(keys(question)).toEqual(["left scope", "right scope", "tab next option"]);
  });
});

describe("no hint, y/N, long lists, two readings", () => {
  it("with no hint the plain set", () => {
    const list = "Apply the change to config/deploy.yaml?\n> Allow once\n  Allow always for this folder\n  Deny";
    const question = readScreenQuestion(list);
    expect(question.keys.map((named) => named.key)).toEqual(["left", "up", "down", "right", "space", "enter", "escape"]);
    expect(question.markedWords).toBe("Allow once");
    expect(marksWide(question)).toBe(false);
    expect(readScreenQuestion(list, "grok").keys.some((named) => named.key === "escape")).toBe(false);
    const moved = readScreenQuestion(list.replace("> Allow once\n  Allow always", "  Allow once\n> Allow always"));
    expect(marksWide(moved), "Enter would pick the lasting choice").toBe(true);
    expect(moved.rows).not.toEqual(question.rows);
    expect(readScreenQuestion("Remove the old branch? [y/N]").keys.map((named) => named.key)).toEqual(["left", "up", "down", "right", "space", "enter", "yes", "no", "escape"]);
    expect(readScreenQuestion("A custom approval? Type CONFIRM or CANCEL").asks).toBe(true);
  });

  it("numbers past 9 have no key; a scrolled list starts where it is", () => {
    const rows = Array.from({ length: 12 }, (_, at) => `${at === 0 ? "> " : "  "}${at + 1}. Choice ${at + 1}`).join("\n");
    const long = readScreenQuestion(`Which?\n\n${rows}${hint}`);
    expect(long.options).toHaveLength(12);
    expect(long.options.filter(optionHasKey)).toHaveLength(9);
    expect(reachLine(long)).toBe("The arrow keys reach the choices past 9.");
    const scrolled = readScreenQuestion(`Which?\n  \u2191 2 more\n  3. Three\n> 4. Four\n  \u2193 1 more${hint}`);
    expect(numbers(scrolled)).toEqual([3, 4]);
    expect([scrolled.hiddenAbove, scrolled.hiddenBelow]).toEqual([2, 1]);
    expect(reachLine(scrolled)).toBe("2 more above, 1 more below. The arrow keys reach them.");
  });

  it("a list out of order gives no numbers; a numbered row in an option's wrapped words is no option", () => {
    const question = readScreenQuestion(`Which?\n\n> 1. One\n  3. Three\n  2. Two${hint}`);
    expect(question.asks).toBe(true);
    expect(question.options).toEqual([]);
    expect(question.keys.map((named) => named.key)).toEqual(["up", "down", "enter"]);
    const wrapped = readScreenQuestion(`Which?\n\n> 1. One, as in the note\n2. of the plan\n  2. Two${hint}`);
    expect(labels(wrapped)).toEqual(["One, as in the note 2. of the plan", "Two"]);
  });

  it.each([
    ["nested", "Apply changes?\n> 1. Apply all\n  2. Review steps\n     1. Inspect diff\n     2. Preview tests", "1. Apply all"],
    ["nested, marked inside", "Apply?\n  1. Apply all\n  2. Review\n   > 1. Inspect diff\n     2. Preview", undefined],
    ["nested, no marker", "Apply?\n  1. Apply all\n  2. Review\n     1. Inspect diff\n     2. Preview", null],
    ["one column", "Proceed?\n> 1. Run\n  2. Cancel\n  1. Stop\n  2. Keep", "1. Run"],
    ["one column, two markers", "Proceed?\n> 1. Run\n  2. Cancel\n> 1. Stop\n  2. Keep", undefined],
    ["steps under the choices", "Proceed?\n> 1. Run the steps below\n  2. Cancel\n\n     1. Build\n     2. Deploy", "1. Run the steps below"],
    ["choices without numbers", "Proceed?\n> Run the steps below\n  Cancel\n\n     1. Build\n     2. Deploy", "Run the steps below"],
  ])("a list that reads two ways gives no numbers, only the keys: %s", (_name, rows, mark) => {
    const question = readScreenQuestion(rows + hint);
    expect(question.asks).toBe(true);
    expect(question.options).toEqual([]);
    expect(question.keys.map((named) => named.key)).toEqual(["up", "down", "enter"]);
    const plain = readScreenQuestion(rows);
    expect(plain.options, "without a hint too").toEqual([]);
    expect(plain.keys.map((named) => named.key)).toEqual(["left", "up", "down", "right", "space", "enter", "escape"]);
    if (mark === undefined) return;
    expect(question.markedWords).toBe(mark);
    expect(question.markedRow === null ? null : question.rows[question.markedRow]).toBe(mark === null ? null : `> ${mark}`);
  });

  it.each([
    ["text between", "The plan:\n  1. Build\n  2. Deploy\n\nProceed?\n> 1. Yes\n  2. No"],
    ["text between, no blank", "The plan:\n  1. Build\n  2. Deploy\nProceed?\n> 1. Yes\n  2. No"],
    ["text between, no marker", "The plan:\n  1. Build\n  2. Deploy\n\nProceed?\n  1. Yes\n  2. No"],
    ["a blank between", "Do this?\n  1. Build\n  2. Deploy\n\n> 1. Yes\n  2. No"],
    ["flush left", "Do this?\n1. Build\n2. Deploy\n> 1. Yes\n  2. No"],
    ["a numbered message over the frame", `\u276F 1. Fix it\n  2. Send it\n\n${rule}\nProceed?\n  1. Yes\n  2. No`],
  ])("numbered steps in the question's text leave its choices their numbers: %s", (_name, rows) => {
    expect(labels(readScreenQuestion(rows + hint))).toEqual(["Yes", "No"]);
  });

  it("one numbered row under an option is its words", () => {
    const one = readScreenQuestion(`Apply?\n> 1. Apply all\n  2. Review steps\n     1. Inspect diff${hint}`);
    expect(one.options.map(optionWords)).toEqual(["Apply all", "Review steps 1. Inspect diff"]);
  });
});

describe("two questions on one screen: the last one's words and keys alone", () => {
  const footer = "\n\n  \u2191/\u2193 Navigate \u00B7 enter Select \u00B7 esc Cancel";
  const older = "Save a copy?\n> 1. Save locally\n  2. Skip";
  const last = "Delete original?\n> 1. Delete permanently\n  2. Keep";
  const named = ["up navigate", "down navigate", "enter select", "escape cancel"];
  const plain = ["left", "up", "down", "right", "space", "enter", "escape"];

  it.each([
    ["each with its footer", `${older}${footer}\n\n${last}${footer}`, named],
    ["no footer under the last", `${older}${footer}\n\n${last}`, plain],
    ["no footer at all", `${older}\n\n${last}`, plain],
    ["Space in the older footer", `${(older + footer).replace("enter", "space Toggle \u00B7 enter")}\n\n${last}${footer}`, named],
    ["three of them", `${older}${footer}\n\nPush it?\n> 1. Push\n  2. Not now${footer}\n\n${last}${footer}`, named],
    ["an older [y/N]", `Save a copy? [y/N]\n\n${last}${footer}`, named],
  ])("%s", (_name, text, expected) => {
    for (const kind of ["claude", null]) {
      const question = readScreenQuestion(text, kind);
      expect(labels(question)).toEqual(["Delete permanently", "Keep"]);
      expect(question.markedWords).toBe("Delete permanently");
      expect(question.rows[question.markedRow!]).toBe("> 1. Delete permanently");
      expect(keys(question)).toEqual(expected);
    }
  });

  it("no marker on the last one's choices: none is named", () => {
    const question = readScreenQuestion(`${older}${footer}\n\n${last.replace("> 1", "  1")}${footer}`);
    expect(labels(question)).toEqual(["Delete permanently", "Keep"]);
    expect([question.markedRow, question.markedWords]).toEqual([null, null]);
  });

  it.each([
    ["the last has no choices in view", `${older}${footer}\n\nDelete original?${footer}`, named],
    ["and no footer over it", `${older}\n\nDelete original?${footer}`, named],
    ["one choice in view", `${older}${footer}\n\nDelete original?\n> 1. Delete permanently`, plain],
    ["unmarked choices right under marked ones", `${older}\n\n${last.replace("> 1", "  1")}${footer}`, named],
    ["a [y/N] under choices", `${older}\n\nDelete original? [y/N]`, ["left", "up", "down", "right", "space", "enter", "yes", "no", "escape"]],
    ["a [y/N] under a footer", `${older}${footer}\n\nDelete original? [y/N]`, ["left", "up", "down", "right", "space", "enter", "yes", "no", "escape"]],
    ["a hint row alone", `${older}${footer}\n\nPress y to delete the original or n to keep it`, ["yes delete the original", "no keep it"]],
  ])("unclear choices give no numbers and no marked one, only the keys: %s", (_name, text, expected) => {
    for (const kind of ["claude", null]) {
      const question = readScreenQuestion(text, kind);
      expect(question.asks).toBe(true);
      expect(question.options).toEqual([]);
      expect([question.markedRow, question.markedWords]).toEqual([null, null]);
      expect(keys(question)).toEqual(expected);
    }
  });

  it("a footer in two rows is one footer", () => {
    const question = readScreenQuestion(`${last}\n\n  tab to add notes | enter to submit answer\n  \u2190/\u2192 to navigate questions | esc to interrupt`);
    expect(labels(question)).toEqual(["Delete permanently", "Keep"]);
    expect(keys(question)).toEqual(["left navigate questions", "right navigate questions", "tab add notes", "enter submit answer", "escape interrupt"]);
  });
});

describe("numbered text typed in a message box is a message box", () => {
  const drafts = ["1. Inspect the patch\n  2. Ship it", "1. Inspect the patch", "1. Is it in?\n\n  2. Ship it", "2) Ship it", "1. A\n  2. B\n  3. C\n\n  Which one? enter to confirm or esc to cancel"];
  const none = (text: string, kind: string, name: string): void => {
    for (const as of [kind, null]) asksNothing(readScreenQuestion(text, as), `${name} as ${as ?? "none"}`);
  };

  it.each(drafts)("Claude Code's: %j", (draft) => {
    const typed = app("Live/claude-2.1.303-typed");
    expect(typed).toContain("typed text here");
    const screen = typed.replace("typed text here", draft);
    none(screen, "claude", "as recorded");
    none(screen.replace("manual mode on", "manual mode on \u00B7 esc to interrupt"), "claude", "under a turn");
  });

  it.each(drafts)("Codex's: %j", (draft) => {
    const typed = app("Live/codex-0.163.0-typed");
    expect(typed).toContain("\u203A typed text here");
    const screen = typed.replace("typed text here", draft);
    none(screen, "codex", "as recorded");
    // Its older footers, by their words (no recorded screen of a draft over them).
    const upToStatus = screen.slice(0, screen.lastIndexOf("\n\n", screen.lastIndexOf(" \u00B7 ")));
    for (const footer of ["  ? for shortcuts", "  100% context left"]) none(`${upToStatus}\n\n${footer}`, "codex", footer);
    // A status row of one short part, alone or over its warnings.
    for (const footer of ["  gpt-6.1-sol", "  gpt-6.1-sol low", "  ~/work", "  gpt-6.1-sol\n                    \u26A0 2 warnings \u00B7 f2 to view"]) none(`${upToStatus}\n\n${footer}`, "codex", footer);
  });

  it.each([...drafts, "Do these:\n\n  1. A\n  2. B"])("Antigravity CLI's: %j", (draft) => {
    for (const name of ["ask-question-after-submit-1.6.2", "working"]) {
      const recorded = own(`agy-${name}`);
      expect(recorded, name).toContain("\n>\n");
      const running = recorded.replace("\n>\n", `\n> ${draft}\n`);
      none(running, "agy", `${name}, its turn running`);
      none(running.replace("esc to cancel", "             "), "agy", `${name}, idle`);
    }
  });

  it.each(drafts)("Grok's: %j", (draft) => {
    const typed = app("Live/grok-1.0.60-typed");
    const row = typed.split("\n").find((each) => each.includes("typed text here"))!;
    const width = row.length;
    const boxed = draft
      .split("\n")
      .map((line, at) => {
        const start = at === 0 ? row.slice(0, row.indexOf("typed")) : `${row.slice(0, row.indexOf("\u276F"))}  `;
        const words = at === 0 ? line : line.replace(/^ {2}/u, "");
        return `${(start + words).padEnd(width - 1)}\u2502`;
      })
      .join("\n");
    none(typed.replace(row, boxed), "grok", "as recorded");
  });

  it("choices under a rule or in a box, with their hint under it, stay a question", () => {
    const ruled = readScreenQuestion(`Which?\n${rule}\n\u276F 1. Fix it\n  2. Send it\n${rule}\nEnter to select \u00B7 Esc to cancel`, "claude");
    expect(labels(ruled)).toEqual(["Fix it", "Send it"]);
    const boxed = readScreenQuestion("Which?\n\u256D\u2500\u2500\u2500\u2500\u2500\u2500\u2500\u2500\u2500\u2500\u2500\u2500\u2500\u2500\u256E\n\u2502 \u276F 1. Fix it  \u2502\n\u2502   2. Send it \u2502\n\u2570\u2500\u2500\u2500\u2500\u2500\u2500\u2500\u2500\u2500\u2500\u2500\u2500\u2500\u2500\u256F\n  Enter to select \u00B7 Esc to cancel");
    expect(labels(boxed)).toEqual(["Fix it", "Send it"]);
    const codex = readScreenQuestion("  Which?\n\n\u203A 1. Fix it\n  2. Send it\n\n  Press enter to confirm or esc to cancel", "codex");
    expect(labels(codex)).toEqual(["Fix it", "Send it"]);
    // What asks under a message of Codex's or Antigravity CLI's is no draft.
    for (const under of ["\n\n  Proceed? [y/N]", "\n\n\u2022 Ran the tests\n\nProceed? [y/N]", "\n\n  Which?\n\n  > Circle\n    Square"]) {
      expect(readScreenQuestion(`\u203A do it${under}`, "codex").asks, under).toBe(true);
    }
    const under = readScreenQuestion(`${rule}\n> 1. Fix it\n  2. Send it\n\n  On it.\n${rule}\nDelete the file? [y/N]`, "agy");
    expect(under.asks).toBe(true);
    expect(under.options).toEqual([]);
  });

  it("tells every recorded question from a message box", () => {
    for (const { file, kind, said } of phoneReadings) {
      if (said === "none") continue;
      expect(showsMessageBox(readScreenQuestion(repo(file), kind).rows), file).toBe(false);
    }
  });
});

describe("the agent's output under the hint ends the question", () => {
  const sample = app("ClaudeAsk/claude-2.1.325-ask-sample");
  it.each([
    ["recorded", app("ClaudeAsk/claude-2.1.325-ask-next-output")],
    ["without its mark", app("ClaudeSwitchModel/drawn-switch-model-footer-after")],
    ["no blank row", `${sample}\n\u25CF On it.`],
    ["no blank row and no mark", app("ClaudeSwitchModel/drawn-switch-model-footer-after").replace("cancel\n\n Switched", "cancel\n Switched")],
    ["a word right under it", `${sample}\n  done`],
    ["the shell right under it", `${sample}\nme@mac ~ %`],
    ["a question of its own words", `${sample}\n\n\u25CF Running them. Press esc to stop, or shall I go on?`],
    ["a list in it", `${sample}\n\n\u25CF The plan:\n  1. Build\n  2. Test`],
  ])("%s", (name, text) => {
    expect(readScreenQuestion(sample, "claude").asks).toBe(true);
    for (const kind of ["claude", null]) asksNothing(readScreenQuestion(text, kind), name);
  });

  it.each([
    ["a turn", "\n\u273B Working\u2026 (2s \u00B7 esc to interrupt)"],
    ["a turn and its tip", "\n\u273B Working\u2026\n  \u23BF Tip: try /memory"],
    ["output", "\n\u25CF On it."],
  ])("a [y/N] with it under is answered: %s", (_name, under) => {
    expect(readScreenQuestion("Would you like to proceed? [y/N]").asks).toBe(true);
    for (const kind of ["claude", null]) asksNothing(readScreenQuestion(`Would you like to proceed? [y/N]${under}`, kind), under);
  });

  it("a question the agent wrote is none of the CLI's", () => {
    for (const mark of ["\u25CF", "\u23FA", "\u2022"]) {
      for (const said of ["Should I run those checks now?", "I read the plan.\n\n  Should I run those checks now?", "Which one?\n\n  1. Build\n  2. Test"]) {
        for (const kind of ["claude", null]) asksNothing(readScreenQuestion(`${mark} ${said}`, kind), said);
      }
    }
    expect(readScreenQuestion("Should I run those checks now?").asks, "the CLI's own").toBe(true);
  });

  it("a footer's own rows under its hint keep the question", () => {
    const wide = "\u2500".repeat(48);
    for (const text of [
      `Apply?\n> 1. Yes\n  2. No${hint}\n  ctrl+t transcript`,
      `Apply?\n> 1. Yes\n  2. No${hint}\n                 auto \u00B7 Gemini 4 Hydrogen \u00B7 low`,
      `Apply?\n${wide}\n\u276F 1. Yes\n  2. No\n\nEnter to select \u00B7 \u2191/\u2193 to navigate \u00B7 Esc to\ncancel`,
    ]) {
      expect(labels(readScreenQuestion(text)), text).toEqual(["Yes", "No"]);
    }
  });

  it("what is the question's own under a hint row keeps it", () => {
    for (const under of ["\n  \u21E7\u2192 main prompt", "\n\nGo on? [y/N]", "\n\n\u276F 1. Circle\n  2. Triangle", "\n\n> Circle\n  Triangle"]) {
      expect(readScreenQuestion(`Which?\n\nEnter to confirm \u00B7 Esc to cancel${under}`).asks, under).toBe(true);
    }
  });
});

describe("the rows", () => {
  it("a tall question with no frame top keeps the rest above; a framed one is whole", () => {
    const rows = [...Array.from({ length: 90 }, (_, at) => `Row ${at + 1} of the plan.`), "Go on? [y/N]"];
    const question = readScreenQuestion(rows.join("\n"));
    expect(question.rows).toHaveLength(screenful);
    expect(question.above).toHaveLength(51);
    expect(shownRows(question, true)).toEqual(rows);
    expect(shownRows(question, false)).toEqual(question.rows);
    const framed = readScreenQuestion(["old output", "", rule, ...rows].join("\n"));
    expect(framed.rows).toHaveLength(92);
    expect(framed.above).toEqual([]);
  });

  it("the marked row is counted from the rows on show", () => {
    const question = readScreenQuestion([...Array.from({ length: 60 }, (_, at) => `Row ${at + 1}`), "Proceed?", "> 1. Yes", "  2. No"].join("\n"));
    for (const above of [false, true]) expect(shownRows(question, above)[shownMark(question, above)!]).toBe("> 1. Yes");
  });

  it("the hint rows", () => {
    const words = (row: string): string[] | null => hintKeys(row)?.keys.map(({ key, word }) => (word === null ? key : `${key} ${word}`)) ?? null;
    expect(words("Press enter to confirm or esc to cancel or o to open thread")).toEqual(["enter confirm", "escape cancel"]);
    expect(words("  tab or esc to clear notes | enter to submit all")).toEqual(["tab clear notes", "escape clear notes", "enter submit all"]);
    expect(words("1/5:select \u2502 Tab:next option \u2502 \u2190/\u2192:scope \u2502 Ctrl+c:cancel \u2502 Esc:scrollback")).toEqual(["tab next option", "left scope", "right scope", "escape scrollback"]);
    expect(words("  shift+tab Cycle \u00B7 ctrl+g Edit")).toEqual([]);
    for (const row of ["Enter a name", "Return the value", "Left alone", "1. Yes", "  gpt-6.1-sol medium \u00B7 ~/work", "up-to-date \u00B7 nothing to do", "auto \u00B7 Gemini 4 Neon \u00B7 high", ""]) {
      expect(words(row), row).toBeNull();
    }
  });
});
