// Claude Code's "Background work is running" question (told to exit while work it started still runs) as the Needs
// card: read on a Claude pane only, never on another agent's or one whose agent is not known, only whole at the
// bottom of the screen; answered with the keys its footer names (Return for the marked choice, Esc for "Stay" when the
// mark is not on it), every other choice in the Terminal. The card opens with no choice selected: Return does nothing
// until a button is pressed or selected. Its footer stays out of the general footers: the folder trust question and
// the model switch confirmation stay as they were. The screens are recorded as text from a Claude Code 2.1.333 pane
// (`W.recorded…`) or drawn from a picture (Tests/HerdrCompanionTests/Fixtures/ClaudeBackgroundWork, `W`); the same
// cases and expected results as Tests/HerdrCompanionTests/CompanionClaudeBackgroundWorkTests.swift.

import { createElement } from "react";
import { renderToStaticMarkup } from "react-dom/server";
import { afterEach, beforeEach, describe, expect, it } from "vitest";

import { HostRegistry } from "../src/main/hosts";
import { PromptService } from "../src/main/prompt/prompts";
import { NeedsCard } from "../src/renderer/chat/NeedsCard";
import { needsCards } from "../src/renderer/chat/needs-card-store";
import { stopBindingOf } from "../src/shared/agent-stop";
import type { HerdrDesktopBridge, HostView } from "../src/shared/ipc-contract";
import { needsPillKind } from "../src/shared/needs-pill";
import { answerPrompt, grokSettleReads, type PaneIO } from "../src/shared/prompt/answerer";
import { boxAnswer } from "../src/shared/prompt/box";
import { cardContent, cardKeyAction, firstCardSelection, keyHint, waitingPlaceholder } from "../src/shared/prompt/card";
import {
  answeredInTerminalDetail,
  claudeAsk,
  claudeBackgroundWork,
  claudeBackgroundWorkTrace,
  claudeSwitchModel,
  claudeSwitchModelFooter,
  matchPrompt,
  promptFooters,
  readingMatch,
  sameFingerprint,
  type PromptMatch,
  type PromptOption,
} from "../src/shared/prompt/matcher";
import { afterRead, marked as quietMarked, promptLike } from "../src/shared/prompt/quiet";
import { answerTexts, type AnswerRequest, type PanePrompt } from "../src/shared/prompt/view";
import type { SidebarRow } from "../src/shared/sidebar-model";
import { A, F, L, S, W, hasClaudeBackgroundWork } from "./support/prompt-fixtures";
import { backend, clock, FakeHerdr, show, snapshot } from "./support/prompt-herdr";

// Every case reads the "Background work is running" screens: skipped where their folder is not in the tree.
const skip = !hasClaudeBackgroundWork;

const pane = "w1:p1";
const title = "Background work is running";
const sentence = "The following will stop when you exit:";
const task = "shell · Run the nightly import on the build machine, …";
const watch = "shell · Watch the test server log for errors";
const review = "agent · Review the open pull request notes";
const cut80 = "shell · Run the nightly import on the build machine and check the totals again…";
const cut50 = "shell · Run the nightly import on the build mach…";
const whole = "shell · Run the nightly import on the build machine and check the totals against yesterday's run";

const plain = { isSessionWide: false, opensComposer: false };
const returnKey = (key: string, label: string): PromptOption => ({ ...plain, key, label, isReturnDefault: true, keys: ["Enter"] });
const escKey = (key: string, label: string): PromptOption => ({ ...plain, key, label, isReturnDefault: false, keys: ["Escape"] });
const terminal = (key: string, label: string): PromptOption => ({ ...plain, key, label, isReturnDefault: false, keys: [], inTerminal: true, detail: answeredInTerminalDetail });
/** The three choices with the mark on choice 1, as the picture shows them. */
const markOn1 = [returnKey("1", "Exit and stop tasks"), terminal("2", "Move to background and exit"), escKey("3", "Stay")];

function work(text: string, kind: string | null = "claude"): PromptMatch {
  const reading = matchPrompt(text, pane, kind);
  const match = readingMatch(reading);
  if (match === null || match.kind !== "claudeBackgroundWork") throw new Error(`not matched: ${JSON.stringify(reading)}`);
  return match;
}

const optionOf = (match: PromptMatch, key: string): PromptOption => match.options.find((option) => option.key === key)!;

/** `W.wide` with its one task row as `rows`, the read still 40 rows (blank rows off its top). */
function withTasks(rows: readonly string[]): string {
  const text = W.wide.replace(`${task}\n`, rows.map((row) => `${row}\n`).join(""));
  return text.slice(rows.length - 1);
}

describe.skipIf(skip)("Claude Code's Background work is running question, read whole", () => {
  it("as drawn on a wide pane: the title, the row under it, the task row, three choices, the keys only the footer's", () => {
    const match = work(W.wide);
    expect(match.kind).toBe("claudeBackgroundWork");
    expect(match.question).toBe(title);
    expect(match.explanation).toBe(sentence);
    expect(match.tasks).toEqual([task]);
    expect(match.context).toBeNull();
    expect(match.options).toEqual(markOn1);
    expect(match.fingerprint).toEqual({
      rules: 2,
      paneID: pane,
      question: title,
      body: [sentence, task],
      options: ["❯ 1. Exit and stop tasks", "  2. Move to background and exit", "  3. Stay"],
    });
  });

  it("at three widths, one task row and three: the same title, row and choices, the task rows as drawn", () => {
    for (const [name, text, tasks] of [
      ["wide", W.wide, [task]],
      ["wide, three", W.wideThree, [task, watch, review]],
      ["80 cells, cut", W.eighty, [cut80]],
      ["80 cells, three", W.eightyThree, [cut80, watch, review]],
      ["narrow, named", W.narrowNamed, [cut50]],
      ["narrow, named, three", W.narrowNamedThree, [cut50, watch, review]],
    ] as const) {
      const match = work(text);
      expect(match.question, name).toBe(title);
      expect(match.explanation, name).toBe(sentence);
      expect(match.tasks, name).toEqual(tasks);
      expect(match.options, name).toEqual(markOn1);
      expect(match.fingerprint.body, name).toEqual([sentence, ...tasks]);
    }
  });

  it("a named session's rule under the footer: read as if it were not there", () => {
    const named = work(W.narrowNamed);
    expect(named.fingerprint.options).toEqual(work(W.eighty).fingerprint.options);
    expect(claudeBackgroundWork(W.narrowNamed.replace(/─+ tidy-review-notes ─\n/u, ""), pane)).toEqual(named);
  });

  it("drawn otherwise: a padding of one cell, a blank row over the title, no blank rows, tasks in groups", () => {
    const pad = work(W.pad1);
    expect(pad.options).toEqual(markOn1);
    expect(pad.tasks).toEqual([task]);
    expect(pad.fingerprint.body).toEqual([` ${sentence}`, ` ${task}`]);
    expect(work(W.noRule)).toEqual(work(W.wide));
    expect(work(W.tight)).toEqual(work(W.wide));
    const groups = work(W.groups);
    expect(groups.tasks).toEqual([task, watch, review]);
    expect(groups.options).toEqual(markOn1);
  });

  it("two choices, their words as drawn: Return for the marked one, Esc for Stay", () => {
    expect(work(W.twoChoices).options).toEqual([returnKey("1", "Exit and stop tasks"), escKey("2", "Stay")]);
  });
});

describe.skipIf(skip)("where the mark sits picks the keys", () => {
  it("the mark on 1: Return answers Exit and stop tasks, Esc answers Stay, Move to background has no key", () => {
    expect(work(W.wide).options).toEqual(markOn1);
  });

  it("the mark on 2: Return answers Move to background and exit, Esc Stay, Exit has no key", () => {
    expect(work(W.marked2).options).toEqual([terminal("1", "Exit and stop tasks"), returnKey("2", "Move to background and exit"), escKey("3", "Stay")]);
  });

  it("the mark on Stay: Return answers Stay, Esc is offered for no choice, the other two have no key", () => {
    const match = work(W.marked3);
    expect(match.options).toEqual([terminal("1", "Exit and stop tasks"), terminal("2", "Move to background and exit"), returnKey("3", "Stay")]);
    expect(match.options.flatMap((option) => option.keys)).toEqual(["Enter"]);
  });

  it("Move to background and exit never gets a key unless it is the marked one", () => {
    for (const text of [W.wide, W.wideThree, W.eighty, W.narrowNamed, W.marked3, W.pad1, W.groups]) {
      const move = work(text).options.find((option) => option.label === "Move to background and exit")!;
      expect(move.keys).toEqual([]);
      expect(move.inTerminal).toBe(true);
    }
    expect(optionOf(work(W.marked2), "2").keys).toEqual(["Enter"]);
  });

  it("the mark moved is another question", () => {
    const wide = work(W.wide).fingerprint;
    expect(sameFingerprint(work(W.marked2).fingerprint, wide)).toBe(false);
    expect(sameFingerprint(work(W.marked3).fingerprint, wide)).toBe(false);
  });
});

describe.skipIf(skip)("not this question: no card with buttons for it", () => {
  // Unmatched on a Claude pane and on one whose agent is not known: the card shows its lines and Answer in Terminal.
  const notThis = (name: string, text: string): void => {
    for (const kind of ["claude", null]) expect(matchPrompt(text, pane, kind).type, `${name} (${kind})`).toBe("unmatched");
    expect(claudeBackgroundWork(text, pane), name).toBeNull();
  };

  it("the folder trust question, under the same footer, still matches nothing", () => {
    for (const text of [L.claude2_1_303Trust, S.trustNumbered]) {
      notThis("trust", text);
      expect(matchPrompt(text, pane, "claude").type).toBe("unmatched");
    }
    expect(promptFooters.has(claudeSwitchModelFooter)).toBe(false);
  });

  it("the model switch question stays the model switch question", () => {
    for (const text of [S.drawn, S.marked2]) {
      expect(readingMatch(matchPrompt(text, pane, "claude"))?.kind).toBe("claudeSwitchModel");
      expect(claudeBackgroundWork(text, pane)).toBeNull();
    }
    expect(claudeSwitchModel(W.wide, pane)).toBeNull();
    expect(claudeAsk(W.wide, pane)).toBeNull();
  });

  it("the same rows under another title", () => notThis("other title", W.otherTitle));
  it("a fourth row between the title and the row under it", () => notThis("fourth row", W.fourthRow));
  it("choices not starting at 1", () => notThis("from 2", W.from2));
  it("choices with a gap in their numbers", () => notThis("gap", W.gap));
  it("two choices marked", () => notThis("two marks", W.twoMarks));
  it("no choice marked", () => notThis("no mark", W.noMark));
  it("five choices", () => notThis("five", W.fiveChoices));
  it("two choices with the same words", () => notThis("stay twice", W.stayTwice));
  it("two blank rows between the task rows", () => notThis("two blanks", W.twoBlanks));
  it("the footer in other words", () => notThis("other footer", W.otherFooter));
  it("no footer", () => notThis("no footer", W.noFooter));
  it("the frame higher up with Claude's input box under it", () => notThis("quoted", W.quoted));
  it("a reply that quotes the rows in its text, not at the screen's end", () => notThis("in reply", W.inReply));

  it("more task rows than the bound", () => {
    expect(work(withTasks(Array.from({ length: 24 }, (_, index) => `shell · Task ${index + 1}`))).tasks).toHaveLength(24);
    notThis("25 task rows", withTasks(Array.from({ length: 25 }, (_, index) => `shell · Task ${index + 1}`)));
  });

  it("an Antigravity CLI, Codex or Grok pane, or one whose agent is not known, drawing the same rows", () => {
    for (const kind of ["agy", "codex", "grok", "cursor", null]) {
      for (const text of [W.wide, W.marked2, W.marked3, W.narrowNamedThree]) expect(matchPrompt(text, pane, kind).type, String(kind)).toBe("unmatched");
    }
  });

  it("the other Claude readers never read this kind, and this reader reads none of theirs", () => {
    for (const text of [A.full, A.marked2, F.claudeEdit, F.claudeBash, F.claudeInput, S.drawn, S.marked2]) {
      expect(claudeBackgroundWork(text, pane)).toBeNull();
    }
  });
});

describe.skipIf(skip)("a trace of the question", () => {
  it("its title or the row under it is a trace; the screens after it are not, nor the footer alone", () => {
    for (const text of [W.wide, W.marked3, W.noFooter, W.quoted, W.otherFooter]) expect(claudeBackgroundWorkTrace(text)).toBe(true);
    for (const text of [W.afterStay, W.afterExit, L.claude2_1_303Trust, S.drawn]) expect(claudeBackgroundWorkTrace(text)).toBe(false);
  });

  it("the question is prompt-like: the quiet rule keeps the mark", () => {
    for (const text of [W.wide, W.eighty, W.narrowNamed]) {
      expect(promptLike(text, "claude")).toBe(true);
      const once = afterRead(quietMarked, { startedAt: 2_000, text }, 1_000, "claude");
      expect(afterRead(once, { startedAt: 4_500, text }, 1_000, "claude")).toEqual(quietMarked);
    }
  });
});

describe.skipIf(skip)("the card", () => {
  it("Claude Code asks: the title, the row under it, the task rows under that, a button per choice, none selected", () => {
    const match = work(W.wideThree);
    const content = cardContent(match, "claude");
    expect(content.kind).toBe("asks");
    expect(content.header).toBe("Claude Code asks");
    expect(content.question).toBe(title);
    expect(content.explanation).toBe(sentence);
    expect(content.bodyRows).toEqual([task, watch, review]);
    expect(content.allBodyRows).toEqual([task, watch, review]);
    expect(content.bodyMore).toBe(0);
    expect(content.bodyUnderQuestion).toBe(true);
    expect(content.title).toBeNull();
    expect(content.options.map((option) => [option.key, option.label])).toEqual([
      ["1", "Exit and stop tasks"],
      ["2", "Move to background and exit"],
      ["3", "Stay"],
    ]);
    expect(content.returnIndex).toBe(-1);
    expect(firstCardSelection(match)).toBe(-1);
    expect(firstCardSelection(work(W.marked2))).toBe(-1);
    expect(firstCardSelection(work(W.marked3))).toBe(-1);
    expect(content.tellOption).toBeNull();
    expect(content.ownAnswer).toBeNull();
    expect(content.showTerminal).toBe(false);
    expect(needsPillKind(match)).toBe("input");
  });

  it("many task rows fold as other cards fold theirs: six, then Show all", () => {
    const rows = Array.from({ length: 8 }, (_, index) => `shell · Task ${index + 1}`);
    const content = cardContent(work(withTasks(rows)), "claude");
    expect(content.bodyRows).toEqual(rows.slice(0, 6));
    expect(content.allBodyRows).toEqual(rows);
    expect(content.bodyMore).toBe(2);
  });

  it("every other card keeps its body where it was", () => {
    expect(cardContent(work(W.wide), "claude").bodyUnderQuestion).toBe(true);
    for (const text of [A.full, F.claudeEdit, S.drawn]) expect(cardContent(readingMatch(matchPrompt(text, pane, "claude"))!, "claude").bodyUnderQuestion).toBe(false);
  });

  it("the card's keys: Return does nothing until a choice is selected; an arrow selects; then Return picks it", () => {
    const options = work(W.wide).options;
    // The card hands its keys `allowUnselected` (every kind but the feedback survey), with no selection to start.
    expect(cardKeyAction({ key: "Enter", textFocused: false }, options, -1, true)).toEqual({ type: "none" });
    expect(cardKeyAction({ key: "ArrowDown", textFocused: false }, options, -1, true)).toEqual({ type: "select", index: 0 });
    expect(cardKeyAction({ key: "ArrowUp", textFocused: false }, options, -1, true)).toEqual({ type: "select", index: 2 });
    expect(cardKeyAction({ key: "Enter", textFocused: false }, options, 2, true)).toEqual({ type: "pick", index: 2 });
    expect(cardKeyAction({ key: "Enter", textFocused: true }, options, 0, true)).toEqual({ type: "none" });
  });

  it("Chat's box while it shows: nothing is typed into the question, the draft is kept with a note", () => {
    const box = boxAnswer({ asking: true, reading: matchPrompt(W.wide, pane, "claude"), kind: "claude", busy: false })!;
    expect(box.tell).toBeNull();
    expect(box.placeholder).toBe(waitingPlaceholder("claude"));
    expect(box.refusal("keep going", 0)).toBe(answerTexts.waiting("Claude Code"));
  });
});

describe.skipIf(skip)("the card rendered", () => {
  const host = { id: "box", name: "build-box", state: "connected" } as unknown as HostView;
  const claudeRow = { paneID: pane, isAgent: true, status: "blocked", kind: "claude", name: "tidepool" } as unknown as SidebarRow;
  const previous = (globalThis as { window?: unknown }).window;
  const answered: string[] = [];
  const bridge: Pick<HerdrDesktopBridge, "listPrompts" | "onPromptsChanged" | "answerPrompt"> = {
    listPrompts: () => Promise.resolve([]),
    onPromptsChanged: () => () => undefined,
    answerPrompt: (request) => {
      answered.push(request.key);
      return Promise.resolve({ type: "sent", label: "Stay" });
    },
  };
  beforeEach(() => {
    (globalThis as { window?: unknown }).window = { herdrDesktop: bridge };
    answered.length = 0;
  });
  afterEach(() => {
    (globalThis as { window?: unknown }).window = previous;
    needsCards.receive([]);
  });
  const prompt = (text: string): PanePrompt => ({ hostId: "box", paneId: pane, episode: "e1", incarnation: 1, connection: 1, epoch: 1, reading: matchPrompt(text, pane, "claude"), quiet: !promptLike(text, "claude"), cleared: false });
  const render = (): string => renderToStaticMarkup(createElement(NeedsCard, { host, row: claudeRow, onShowTerminal: () => undefined }));

  it("the question, the row under it, the task rows under that, three buttons, none filled, no hint naming Return", () => {
    needsCards.receive([prompt(W.wideThree)]);
    const html = render();
    expect(html).toContain('data-needs-card="asks"');
    expect(html).toContain('<span class="nc-t">Claude Code asks</span>');
    expect(html).toContain(
      `<div class="nc-q">${title}</div><div class="nc-explain">${sentence}</div><div class="nc-body"><pre class="nc-lines">${task}\n${watch}\n${review}</pre></div>`,
    );
    expect(html).toContain('<button class="nc-opt" data-key="1"><span class="k">1</span><span class="l">Exit and stop tasks</span></button>');
    expect(html).toContain(
      '<button class="nc-opt" data-key="2"><span class="k">2</span><span class="l">Move to background and exit</span><span class="d">Answered in the Terminal</span></button>',
    );
    expect(html).toContain('<button class="nc-opt" data-key="3"><span class="k">3</span><span class="l">Stay</span></button>');
    expect(html).not.toContain("nc-opt on");
    expect(html).not.toContain("Return picks");
    expect(html).not.toContain("The app cannot read this question");
  });

  it("a choice selected: it is filled and the hint names Return; the same rows at another width are another question, unselected", () => {
    const shown = prompt(W.eightyWide);
    needsCards.receive([shown]);
    const match = readingMatch(shown.reading)!;
    needsCards.select("box", pane, match, 2);
    const html = render();
    expect(html).toContain('<button class="nc-opt on" data-key="3">');
    expect(html).toContain(`<div class="nc-hint">${keyHint(cardContent(match, "claude"))}</div>`);
    // Resized: the task row cut at 80 cells. The selection made on the wide reading is not this question's.
    const resized = prompt(W.eighty);
    needsCards.receive([resized]);
    expect(needsCards.selection("box", pane, readingMatch(resized.reading)!, -1)).toBe(-1);
    expect(render()).not.toContain("nc-opt on");
  });

  it("the folder trust question keeps today's unmatched card", () => {
    needsCards.receive([prompt(L.claude2_1_303Trust)]);
    const html = render();
    expect(html).toContain('data-needs-card="unmatched"');
    expect(html).toContain("The app cannot read this question’s options; its own keys answer it there.");
  });
});

/** A pane whose screens the test scripts (each read takes the next; the last stays), every key kept, no waiting. */
class ClaudePane {
  readonly sent: string[][] = [];
  reads = 0;
  constructor(private readonly screens: (string | Error)[]) {}
  readonly io: PaneIO = {
    read: async () => {
      this.reads += 1;
      const next = this.screens.length > 1 ? this.screens.shift()! : this.screens[0]!;
      if (next instanceof Error) throw next;
      return next;
    },
    sendKeys: async (keys) => {
      this.sent.push([...keys]);
    },
    sleep: async () => undefined,
  };
}

describe.skipIf(skip)("the keys sent: only the ones the footer names, once", () => {
  // Read while the cases are collected, so not where they are skipped (no screens there to read).
  const wide = skip ? ({} as PromptMatch) : work(W.wide);
  const marked2 = skip ? ({} as PromptMatch) : work(W.marked2);
  const marked3 = skip ? ({} as PromptMatch) : work(W.marked3);

  it("the mark on 1: Exit sends Return alone, Stay sends Esc alone; then the question gone: sent", async () => {
    for (const [key, keys, after] of [
      ["1", ["Enter"], W.afterExit],
      ["3", ["Escape"], W.afterStay],
    ] as const) {
      const io = new ClaudePane([W.wide, after]);
      expect(await answerPrompt(io.io, optionOf(wide, key), wide)).toEqual({ type: "sent" });
      expect(io.sent).toEqual([keys]);
      expect(io.reads).toBe(2);
    }
  });

  it("the mark on 2: Move to background sends Return, Stay Esc; the mark on Stay: Stay sends Return", async () => {
    for (const [match, key, keys] of [
      [marked2, "2", ["Enter"]],
      [marked2, "3", ["Escape"]],
      [marked3, "3", ["Enter"]],
    ] as const) {
      const io = new ClaudePane([match === marked2 ? W.marked2 : W.marked3, W.afterStay]);
      expect(await answerPrompt(io.io, optionOf(match, key), match)).toEqual({ type: "sent" });
      expect(io.sent).toEqual([keys]);
    }
  });

  it("a choice with no key: nothing is sent", async () => {
    for (const [text, match, key] of [
      [W.wide, wide, "2"],
      [W.marked2, marked2, "1"],
      [W.marked3, marked3, "1"],
      [W.marked3, marked3, "2"],
    ] as const) {
      const io = new ClaudePane([text, W.afterStay]);
      expect(await answerPrompt(io.io, optionOf(match, key), match)).toEqual({ type: "withdrawn" });
      expect(io.sent).toEqual([]);
      expect(io.reads).toBe(1);
    }
  });

  it("the screen changed between the read and the key: zero keys", async () => {
    for (const [text, match] of [
      [W.marked2, wide],
      [W.wide, marked2],
      [W.wideThree, wide],
      [W.otherTitle, wide],
      [W.afterStay, wide],
      [L.claude2_1_303Trust, wide],
      [S.trustNumbered, wide],
    ] as const) {
      for (const key of ["1", "2", "3"]) {
        const io = new ClaudePane([text]);
        const outcome = await answerPrompt(io.io, optionOf(match, key), match);
        expect(outcome.type).toBe("changed");
        expect(io.sent).toEqual([]);
      }
    }
  });

  it("a resize that cuts the task row elsewhere: the read before the key sees another question and sends nothing", async () => {
    const wholeRow = work(W.eightyWide);
    expect(wholeRow.tasks).toEqual([whole]);
    const cutRow = work(W.eighty);
    expect(sameFingerprint(wholeRow.fingerprint, cutRow.fingerprint)).toBe(false);
    for (const [text, match] of [
      [W.eighty, wholeRow],
      [W.eightyWide, cutRow],
      [W.narrowNamed, cutRow],
    ] as const) {
      for (const key of ["1", "3"]) {
        const io = new ClaudePane([text, W.afterStay]);
        const outcome = await answerPrompt(io.io, optionOf(match, key), match);
        expect(outcome.type).toBe("changed");
        if (outcome.type === "changed") expect(readingMatch(outcome.now)?.kind).toBe("claudeBackgroundWork");
        expect(io.sent).toEqual([]);
      }
    }
  });

  it("the question still there after the key: unsettled after the bound, nothing more sent", async () => {
    const io = new ClaudePane([W.wide, W.wide]);
    const outcome = await answerPrompt(io.io, optionOf(wide, "1"), wide);
    expect(outcome.type).toBe("unsettled");
    if (outcome.type === "unsettled") expect(readingMatch(outcome.now!)!.fingerprint).toEqual(wide.fingerprint);
    expect(io.sent).toEqual([["Enter"]]);
    expect(io.reads).toBe(1 + grokSettleReads);
  });

  it("a part of the question left, then gone: sent; another question after the key: unsettled at once", async () => {
    const io = new ClaudePane([W.wide, W.noFooter, W.afterStay]);
    expect(await answerPrompt(io.io, optionOf(wide, "3"), wide)).toEqual({ type: "sent" });
    expect(io.sent).toEqual([["Escape"]]);
    const another = new ClaudePane([W.wide, W.marked2]);
    expect((await answerPrompt(another.io, optionOf(wide, "1"), wide)).type).toBe("unsettled");
    expect(another.sent).toEqual([["Enter"]]);
    expect(another.reads).toBe(2);
  });

  it("never a digit or an arrow, in every sequence", async () => {
    const runs = [
      [W.wide, W.afterExit],
      [W.wide, W.wide],
      [W.marked2, W.afterStay],
      [W.marked3, W.marked3],
      [W.wide, W.noFooter],
    ];
    for (const screens of runs) {
      for (const match of [wide, marked2, marked3]) {
        for (const key of ["1", "2", "3"]) {
          const io = new ClaudePane([...screens]);
          await answerPrompt(io.io, optionOf(match, key), match);
          for (const keys of io.sent) expect(keys.every((sent) => sent === "Enter" || sent === "Escape")).toBe(true);
          expect(io.sent.length).toBeLessThanOrEqual(1);
        }
      }
    }
  });
});

async function claudeSetup(screens: string[]) {
  const herdr = new FakeHerdr(snapshot(), { "w1:p1": screens, "w1:p2": [F.working] });
  const registry = new HostRegistry(() => undefined);
  registry.add({ id: "mac", name: "Mac mini", kind: "demo", address: "demo", platform: "macOS" }, backend(herdr, { value: 1 }));
  await registry.refreshAll();
  const time = clock();
  const service = new PromptService(registry, () => undefined, time);
  await service.tick();
  const prompt = (): PanePrompt => service.list().find((each) => each.paneId === "w1:p1")!;
  const request = (key: string): AnswerRequest => ({
    hostId: "mac",
    paneId: "w1:p1",
    binding: stopBindingOf(registry.list()[0]!, "w1:p1", "Claude"),
    fingerprint: readingMatch(prompt().reading!)!.fingerprint,
    episode: prompt().episode,
    key,
  });
  const keys = (): string[][] => herdr.sent("pane.send_keys").map((params) => params["keys"] as string[]);
  return { herdr, registry, service, time, prompt, request, keys };
}

describe.skipIf(skip)("the service on a Claude pane", () => {
  it("reads the question and never clears it as quiet", async () => {
    const context = await claudeSetup([W.wide]);
    expect(readingMatch(context.prompt().reading!)?.kind).toBe("claudeBackgroundWork");
    context.time.t += 2_500;
    await context.service.tick();
    context.time.t += 2_500;
    await context.service.tick();
    expect(context.prompt().cleared).toBe(false);
  });

  it("Stay closes it: sent, Esc only, once", async () => {
    const context = await claudeSetup([W.wide, W.afterStay]);
    expect(await context.service.answer(context.request("3"))).toEqual({ type: "sent", label: "Stay" });
    expect(context.keys()).toEqual([["Escape"]]);
  });

  it("the question still shown after the reads: Answer in Terminal, Return once, this question answered once", async () => {
    const context = await claudeSetup([W.wide, W.wide]);
    const request = context.request("1");
    expect(await context.service.answer(request)).toEqual({
      type: "unsettled",
      label: "Exit and stop tasks",
      note: "Answer in Terminal: Claude’s screen did not show the answer take",
    });
    expect(context.keys()).toEqual([["Enter"]]);
    expect(await context.service.answer(request)).toMatchObject({ type: "refused" });
    expect(context.keys()).toEqual([["Enter"]]);
  });

  it("Move to background while the mark is on Exit: refused toward the Terminal, zero keys", async () => {
    const context = await claudeSetup([W.wide]);
    expect(await context.service.answer(context.request("2"))).toMatchObject({ type: "refused", terminal: true });
    expect(context.keys()).toEqual([]);
  });

  it("resized before the key (the task row cut elsewhere): Not sent, zero keys", async () => {
    const context = await claudeSetup([W.eightyWide]);
    const request = context.request("3");
    show(context.herdr, "w1:p1", W.eighty);
    expect(await context.service.answer(request)).toMatchObject({ type: "changed" });
    expect(context.keys()).toEqual([]);
  });
});

describe.skipIf(skip)("the title, the task rows and the choices are one frame", () => {
  /**
   * No card with buttons and no key, through the service on a blocked Claude pane: the reading is not this question,
   * and a press on the card the exit question had before (its fingerprint as drawn on a wide pane) sends nothing.
   */
  const noCardNoKeys = async (text: string): Promise<void> => {
    expect(claudeBackgroundWork(text, pane)).toBeNull();
    for (const kind of ["claude", null]) expect(matchPrompt(text, pane, kind).type, String(kind)).toBe("unmatched");
    const context = await claudeSetup([text]);
    expect(readingMatch(context.prompt().reading!)).toBeNull();
    for (const key of ["1", "2", "3"]) {
      const answer = await context.service.answer({
        hostId: "mac",
        paneId: "w1:p1",
        binding: stopBindingOf(context.registry.list()[0]!, "w1:p1", "Claude"),
        fingerprint: work(W.wide).fingerprint,
        episode: context.prompt().episode,
        key,
      });
      expect(answer.type, key).not.toBe("sent");
    }
    expect(context.keys()).toEqual([]);
  };

  it("an earlier exit frame, a rule, then the folder trust question under it", () => noCardNoKeys(W.frameOverTrust));
  it("the title and the row under it higher up, another list's heading and choices under them", () => noCardNoKeys(W.listUnderTitle));
  it("an earlier footer between the row under the title and the choices", () => noCardNoKeys(W.footerInside));
  it("a rule between the task rows", () => noCardNoKeys(W.ruleInTasks));
  it("a row drawn as a numbered choice among the task rows", () => noCardNoKeys(W.choiceInTasks));
  it("a reply row among the task rows", () => noCardNoKeys(W.replyInTasks));
  it("a task row without the kind, the dot and the words", () => noCardNoKeys(W.unshapedTask));

  it("over the title only a rule, a blank row or the read's top: a choice row or a footer right over it is no match", () => {
    for (const text of [W.choiceOverTitle, W.footerOverTitle]) {
      expect(claudeBackgroundWork(text, pane)).toBeNull();
      expect(matchPrompt(text, pane, "claude").type).toBe("unmatched");
    }
  });

  it("each row that is not a task row, put among the task rows of the question as drawn, is no match", () => {
    for (const row of [
      "─".repeat(40),
      "Enter to confirm · Esc to cancel",
      "Press ENTER TO CONFIRM when ready",
      "esc to cancel · tab to amend",
      "❯ 2. Stay",
      "4) Copy the list",
      "⏺ Read 2 files",
      "⎿ Read 184 lines",
      "> run it again",
      title,
      sentence,
      "Shell · ",
      "two words · Run the import",
      " shell · Run the import",
    ]) {
      expect(claudeBackgroundWork(withTasks([task, row, watch]), pane), row).toBeNull();
    }
    expect(work(withTasks([task, "agent · Review the notes", "local-agent_2 · Watch the log"])).tasks).toHaveLength(3);
  });

  it("every screen of the question as drawn still reads with the same choices and keys", () => {
    for (const text of [W.wide, W.wideThree, W.eighty, W.eightyThree, W.eightyWide, W.narrowNamed, W.narrowNamedThree, W.pad1, W.noRule, W.tight, W.groups]) {
      expect(work(text).options).toEqual(markOn1);
    }
    expect(work(W.twoChoices).options).toEqual([returnKey("1", "Exit and stop tasks"), escKey("2", "Stay")]);
  });

  it("the frame drawn as the last rows of a reply reads as the question by its rows; once Herdr says the pane is done it is not read and no key goes", async () => {
    // A known limit of the rows: only Herdr's state tells them apart. A Claude pane is read only while it is blocked.
    const context = await claudeSetup([W.replyTail, W.replyTail, W.replyTail]);
    expect(readingMatch(context.prompt().reading!)?.options).toEqual(markOn1);
    const request = context.request("1");
    context.herdr.paneEntry("w1:p1")["agent_status"] = "done";
    context.herdr.agentEntry("w1:p1")["agent_status"] = "done";
    await context.registry.refreshAll();
    context.time.t += 2_500;
    await context.service.tick();
    expect(context.service.list().find((each) => each.paneId === "w1:p1")).toBeUndefined();
    expect((await context.service.answer(request)).type).not.toBe("sent");
    expect(context.keys()).toEqual([]);
  });
});

describe.skipIf(skip)("as recorded on a Claude Code 2.1.333 pane: the rule over the title is drawn with ▔", () => {
  const recordedTask = "shell · Run the nightly import on the build machine";
  const recordedOptions = ["  ❯ 1. Exit and stop tasks", "    2. Move to background and exit", "    3. Stay"];
  const exitAndStay = [returnKey("1", "Exit and stop tasks"), escKey("2", "Stay")];

  it("three choices: the title, the row under it, the task row, the choices and their keys", () => {
    const match = work(W.recorded);
    expect(match.question).toBe(title);
    expect(match.explanation).toBe(sentence);
    expect(match.tasks).toEqual([recordedTask]);
    expect(match.context).toBeNull();
    expect(match.options).toEqual(markOn1);
    expect(match.fingerprint).toEqual({
      rules: 2,
      paneID: pane,
      question: title,
      body: [`  ${sentence}`, `  ${recordedTask}`],
      options: recordedOptions,
    });
  });

  it("asked a second time, your /exit over it: the same question", () => {
    expect(work(W.recordedAgain)).toEqual(work(W.recorded));
  });

  it("right after a cleared conversation: two choices, Return for Exit and stop tasks, Esc for Stay", () => {
    const match = work(W.recordedCleared);
    expect(match.tasks).toEqual([recordedTask]);
    expect(match.options).toEqual(exitAndStay);
    expect(match.fingerprint.options).toEqual(["  ❯ 1. Exit and stop tasks", "    2. Stay"]);
  });

  it("read on a Claude pane only", () => {
    for (const text of [W.recorded, W.recordedAgain, W.recordedCleared]) {
      for (const kind of ["agy", "codex", "grok", "cursor", null]) expect(matchPrompt(text, pane, kind).type, String(kind)).toBe("unmatched");
    }
  });

  it("the card: Claude Code asks, the title, the row under it, the task row, a button per choice", () => {
    for (const [text, labels] of [
      [W.recorded, ["Exit and stop tasks", "Move to background and exit", "Stay"]],
      [W.recordedAgain, ["Exit and stop tasks", "Move to background and exit", "Stay"]],
      [W.recordedCleared, ["Exit and stop tasks", "Stay"]],
    ] as const) {
      const match = work(text);
      const content = cardContent(match, "claude");
      expect(content.kind).toBe("asks");
      expect(content.header).toBe("Claude Code asks");
      expect(content.question).toBe(title);
      expect(content.explanation).toBe(sentence);
      expect(content.bodyRows).toEqual([recordedTask]);
      expect(content.options.map((option) => option.label)).toEqual(labels);
      expect(content.showTerminal).toBe(false);
      expect(firstCardSelection(match)).toBe(-1);
    }
  });

  it("the keys each button sends: Return for the marked choice, Esc for Stay, the middle choice none", async () => {
    const three = work(W.recorded);
    const two = work(W.recordedCleared);
    for (const [text, match, key, keys] of [
      [W.recorded, three, "1", ["Enter"]],
      [W.recorded, three, "3", ["Escape"]],
      [W.recordedCleared, two, "1", ["Enter"]],
      [W.recordedCleared, two, "2", ["Escape"]],
    ] as const) {
      const io = new ClaudePane([text, key === "1" ? W.afterExit : W.afterStay]);
      expect(await answerPrompt(io.io, optionOf(match, key), match), key).toEqual({ type: "sent" });
      expect(io.sent).toEqual([keys]);
    }
    const io = new ClaudePane([W.recorded, W.afterStay]);
    expect(await answerPrompt(io.io, optionOf(three, "2"), three)).toEqual({ type: "withdrawn" });
    expect(io.sent).toEqual([]);
  });

  it("through the service: the card has buttons, Stay sends Esc once, the middle choice is answered in the Terminal", async () => {
    const context = await claudeSetup([W.recorded, W.afterStay]);
    expect(readingMatch(context.prompt().reading!)?.options).toEqual(markOn1);
    expect(await context.service.answer(context.request("3"))).toEqual({ type: "sent", label: "Stay" });
    expect(context.keys()).toEqual([["Escape"]]);
    const middle = await claudeSetup([W.recorded]);
    expect(await middle.service.answer(middle.request("2"))).toMatchObject({ type: "refused", terminal: true });
    expect(middle.keys()).toEqual([]);
  });

  it("rendered: three buttons, none of them the unmatched card's Answer in Terminal", () => {
    const host = { id: "box", name: "build-box", state: "connected" } as unknown as HostView;
    const claudeRow = { paneID: pane, isAgent: true, status: "blocked", kind: "claude", name: "tidepool" } as unknown as SidebarRow;
    const previous = (globalThis as { window?: unknown }).window;
    const bridge: Pick<HerdrDesktopBridge, "listPrompts" | "onPromptsChanged" | "answerPrompt"> = {
      listPrompts: () => Promise.resolve([]),
      onPromptsChanged: () => () => undefined,
      answerPrompt: () => Promise.resolve({ type: "sent", label: "Stay" }),
    };
    (globalThis as { window?: unknown }).window = { herdrDesktop: bridge };
    try {
      needsCards.receive([
        { hostId: "box", paneId: pane, episode: "e1", incarnation: 1, connection: 1, epoch: 1, reading: matchPrompt(W.recorded, pane, "claude"), quiet: !promptLike(W.recorded, "claude"), cleared: false },
      ]);
      const html = renderToStaticMarkup(createElement(NeedsCard, { host, row: claudeRow, onShowTerminal: () => undefined }));
      expect(html).toContain('data-needs-card="asks"');
      expect(html).toContain(`<div class="nc-q">${title}</div><div class="nc-explain">${sentence}</div>`);
      expect(html).toContain('<button class="nc-opt" data-key="1"><span class="k">1</span><span class="l">Exit and stop tasks</span></button>');
      expect(html).toContain('<button class="nc-opt" data-key="3"><span class="k">3</span><span class="l">Stay</span></button>');
      expect(html).not.toContain("The app cannot read this question");
    } finally {
      (globalThis as { window?: unknown }).window = previous;
      needsCards.receive([]);
    }
  });
});

describe.skipIf(skip)("the rule of ▔ reads only this question's frame", () => {
  const notThis = (name: string, text: string): void => {
    for (const kind of ["claude", null]) expect(matchPrompt(text, pane, kind).type, `${name} (${kind})`).toBe("unmatched");
    expect(claudeBackgroundWork(text, pane), name).toBeNull();
  };

  it("the recorded frame higher up, Claude's input box under it", () => notThis("input box", W.recordedInputBox));
  it("another title under the rule", () => notThis("other title", W.recordedOtherTitle));
  it("a second rule of ▔ between the task row and the choices", () => notThis("second rule", W.recordedSecondRule));
  it("a rule mixing ▔ and ─ over the title", () => notThis("mixed rule", W.recordedMixedRule));
  it("the folder trust question under the rule", () => notThis("trust", W.recordedRuleOverTrust));

  it("a rule of ▔, or one mixing ▔ and ─, among the task rows", () => {
    for (const row of ["▔".repeat(40), `${"▔".repeat(20)}${"─".repeat(20)}`, `  ${"▔".repeat(40)}`]) {
      expect(claudeBackgroundWork(withTasks([task, row, watch]), pane), row).toBeNull();
    }
  });

  it("the model switch confirmation under the rule: not this question, and read as before (no card with buttons)", () => {
    expect(claudeBackgroundWork(W.recordedRuleOverSwitchModel, pane)).toBeNull();
    // As on the reader before the rule of ▔ was read: its own reader says no, so it is unmatched on every pane.
    expect(claudeSwitchModel(W.recordedRuleOverSwitchModel, pane)).toBeNull();
    for (const kind of ["claude", null]) expect(matchPrompt(W.recordedRuleOverSwitchModel, pane, kind).type, String(kind)).toBe("unmatched");
    // The same rows under a rule of ─ are the model switch confirmation: only the rule's character says no.
    const ruled = W.recordedRuleOverSwitchModel.replace("▔".repeat(57), "─".repeat(57));
    expect(readingMatch(matchPrompt(ruled, pane, "claude"))?.kind).toBe("claudeSwitchModel");
  });
});
