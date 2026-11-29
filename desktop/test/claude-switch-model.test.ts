// Claude Code's "Switch model?" confirmation (after a model change in a running
// conversation) as the Needs card: read on a Claude pane or one whose agent is
// not known, never on another agent's, only whole at the bottom of the screen;
// answered with the keys its footer names (Return for the marked choice, Esc
// for "No, go back"), "Yes" while the mark is on "No" in the Terminal. Its
// footer stays out of the general footers: the folder trust question and any
// other list under it stay unmatched. The screens are drawn from a screenshot
// (Tests/HerdrCompanionTests/Fixtures/ClaudeSwitchModel, `S`); the same cases
// and expected results as Tests/HerdrCompanionTests/CompanionClaudeSwitchModelTests.swift.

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
import { cardContent, cardKeyAction } from "../src/shared/prompt/card";
import {
  answeredInTerminalDetail,
  claudeAsk,
  claudeSwitchModel,
  claudeSwitchModelFooter,
  claudeSwitchModelTrace,
  cleanRow,
  isBorder,
  matchPrompt,
  promptFooters,
  readingMatch,
  readRows,
  sameFingerprint,
  unmatchedLineCount,
  type PromptMatch,
  type PromptReading,
} from "../src/shared/prompt/matcher";
import { afterRead, marked as quietMarked, promptLike } from "../src/shared/prompt/quiet";
import type { AnswerRequest, PanePrompt } from "../src/shared/prompt/view";
import type { SidebarRow } from "../src/shared/sidebar-model";
import { A, C, F, L, S, hasClaudeSwitchModel } from "./support/prompt-fixtures";
import { backend, clock, FakeHerdr, show, snapshot } from "./support/prompt-herdr";

// Every case reads the "Switch model?" screens: skipped where their folder is not in the tree (the public copy).
const skip = !hasClaudeSwitchModel;

const pane = "w1:p1";
const cost = "Your next response will be slower and use more tokens";
const sentence = (name: string): string => `This conversation is cached for the current model. Switching to ${name} means the full history gets re-read.`;
const explanation = `${cost}\n${sentence("Fable 5.2")}`;

function switchModel(text: string, kind: string | null = "claude"): PromptMatch {
  const reading = matchPrompt(text, pane, kind);
  const match = readingMatch(reading);
  if (match === null) throw new Error(`not matched: ${JSON.stringify(reading)}`);
  return match;
}

/** What the card showed before this kind: the general rules' unmatched reading, its last lines. */
function today(text: string): PromptReading {
  const lines = readRows(text)
    .map(cleanRow)
    .filter((row) => row !== "" && !isBorder(row))
    .slice(-unmatchedLineCount);
  return { type: "unmatched", lines };
}

const optionOf = (match: PromptMatch, key: string) => match.options.find((option) => option.key === key)!;

describe.skipIf(skip)("Claude Code's Switch model? confirmation, read whole", () => {
  it("the frame as drawn: the title, the rows under it as one text, two choices, Return's on 1", () => {
    for (const kind of ["claude", "Claude", null]) {
      const match = switchModel(S.drawn, kind);
      expect(match.kind).toBe("claudeSwitchModel");
      expect(match.question).toBe("Switch model?");
      expect(match.explanation).toBe(explanation);
      expect(match.context).toBeNull();
      expect(match.options).toEqual([
        { key: "1", label: "Yes, switch to Fable 5.2", isReturnDefault: true, isSessionWide: false, opensComposer: false, keys: ["Enter"] },
        { key: "2", label: "No, go back", isReturnDefault: false, isSessionWide: false, opensComposer: false, keys: ["Escape"] },
      ]);
      expect(match.fingerprint).toEqual({
        rules: 2,
        paneID: pane,
        question: "Switch model?",
        body: [` ${cost}`, ` ${sentence("Fable 5.2")}`],
        options: [" ❯ 1. Yes, switch to Fable 5.2", "   2. No, go back"],
        words: { question: "Switch model?", body: explanation, options: "❯ 1. Yes, switch to Fable 5.2\n  2. No, go back" },
      });
    }
  });

  it("with or without the rule over the title, with no blank rows, with no padding: the same question", () => {
    const drawn = switchModel(S.drawn);
    for (const [name, text] of Object.entries({ noRule: S.noRule, tight: S.tight, padZero: S.padZero })) {
      const match = switchModel(text);
      expect(match.kind, name).toBe("claudeSwitchModel");
      expect(match.options, name).toEqual(drawn.options);
      expect(match.explanation, name).toBe(explanation);
      expect(sameFingerprint(match.fingerprint, drawn.fingerprint), name).toBe(true);
    }
    expect(switchModel(S.noRule)).toEqual(drawn);
    expect(switchModel(S.tight)).toEqual(drawn);
  });

  it("the mark on 2: No is Return's, Yes is answered in the Terminal (no keys); another question than the mark on 1", () => {
    const match = switchModel(S.marked2);
    expect(match.options).toEqual([
      { key: "1", label: "Yes, switch to Fable 5.2", isReturnDefault: false, isSessionWide: false, opensComposer: false, keys: [], inTerminal: true, detail: answeredInTerminalDetail },
      { key: "2", label: "No, go back", isReturnDefault: true, isSessionWide: false, opensComposer: false, keys: ["Enter"] },
    ]);
    expect(answeredInTerminalDetail).toBe("Answered in the Terminal");
    expect(sameFingerprint(match.fingerprint, switchModel(S.drawn).fingerprint)).toBe(false);
  });

  it("another model's name, in the sentence and in choice 1", () => {
    const match = switchModel(S.otherModel);
    expect(match.options.map((option) => option.label)).toEqual(["Yes, switch to Sonnet 5.5", "No, go back"]);
    expect(match.explanation).toBe(`${cost}\n${sentence("Sonnet 5.5")}`);
    expect(sameFingerprint(match.fingerprint, switchModel(S.drawn).fingerprint)).toBe(false);
  });

  it("a named session's rule under the footer: read as if it were not there", () => {
    expect(switchModel(S.named)).toEqual(switchModel(S.drawn));
  });
});

describe.skipIf(skip)("narrow panes: the sentence wrapped", () => {
  it("over two rows and over three rows: matched, the sentence as one text", () => {
    for (const [name, text, rows] of [
      ["two", S.narrow2, 2],
      ["three", S.narrow3, 3],
    ] as const) {
      const match = switchModel(text);
      expect(match.kind, name).toBe("claudeSwitchModel");
      expect(match.explanation, name).toBe(explanation);
      expect(match.fingerprint.body, name).toHaveLength(1 + rows);
      expect(match.fingerprint.words?.body, name).toBe(explanation);
    }
    expect(switchModel(S.narrow3).fingerprint.body).toEqual([` ${cost}`, " This conversation is cached for the current model.", " Switching to Fable 5.2 means the full history gets", " re-read."]);
  });

  it("two readings of one question at two widths are the same question; the mark moved is not", () => {
    const wide = switchModel(S.drawn).fingerprint;
    expect(sameFingerprint(switchModel(S.narrow2).fingerprint, wide)).toBe(true);
    expect(sameFingerprint(switchModel(S.narrow3).fingerprint, wide)).toBe(true);
    expect(sameFingerprint(switchModel(S.narrow3).fingerprint, switchModel(S.narrow2).fingerprint)).toBe(true);
    expect(sameFingerprint(switchModel(S.narrow2.replace("❯ 1.", "  1.").replace("  2. No", "❯ 2. No")).fingerprint, wide)).toBe(false);
  });

  it("a row break where no wrap could have broken: unmatched", () => {
    const broken = S.narrow3.replace(" This conversation is cached for the current model.", " This conversation is cached for the\n current model.");
    expect(claudeSwitchModel(broken, pane)).toBeNull();
  });
});

describe.skipIf(skip)("not matched, shown exactly as today", () => {
  const unmatched = (name: string, text: string): void => {
    for (const kind of ["claude", null]) {
      expect(matchPrompt(text, pane, kind), `${name} (${kind})`).toEqual(today(text));
      expect(claudeSwitchModel(text, pane), name).toBeNull();
    }
  };

  it("the names in the sentence and in choice 1 differ", () => unmatched("names differ", S.namesDiffer));
  it("a third choice", () => unmatched("third choice", S.thirdChoice));
  it("other words in a choice", () => {
    unmatched("other words", S.otherWords);
    unmatched("choices swapped", S.swapped);
  });
  it("the footer missing", () => unmatched("no footer", S.noFooter));
  it("a row with words after the footer", () => unmatched("footer after", S.footerAfter));
  it("no mark, or both marked", () => {
    unmatched("no mark", S.noMark);
    unmatched("both marked", S.bothMarked);
  });
  it("the frame higher up with Claude's input box under it (a transcript or a code block quoting it)", () => unmatched("quoted", S.quoted));

  it("the same frame on a Codex, Grok, Cursor, Antigravity or Pi pane: today's rows", () => {
    for (const kind of ["codex", "grok", "cursor", "agy", "pi"]) {
      for (const text of [S.drawn, S.marked2, S.narrow3]) {
        const reading = matchPrompt(text, pane, kind);
        expect(reading.type, kind).toBe("unmatched");
        expect(reading, kind).toEqual(today(text));
      }
    }
  });

  it("the folder trust question under the same footer: unmatched, and the footer is no general one", () => {
    for (const text of [L.claude2_1_303Trust, S.trustNumbered]) unmatched("trust", text);
    const trust = matchPrompt(L.claude2_1_303Trust, pane, "claude");
    if (trust.type === "unmatched") expect(trust.lines.at(-1)).toBe("Enter to confirm · Esc to cancel");
    expect(promptFooters.has(claudeSwitchModelFooter)).toBe(false);
  });

  it("any other numbered list under the same footer", () => unmatched("other list", S.otherList));
});

describe.skipIf(skip)("the other Claude readers read as before", () => {
  it("the question dialog, the menus and yes or no are never this kind; this frame is never theirs", () => {
    for (const text of [A.full, A.narrow, A.marked2, F.claudeEdit, F.claudeBash, F.claudeInput, C.four]) {
      const reading = matchPrompt(text, pane, "claude");
      expect(reading.type === "matched" ? reading.match.kind : "unmatched").not.toBe("claudeSwitchModel");
      expect(claudeSwitchModel(text, pane)).toBeNull();
    }
    expect(claudeAsk(S.drawn, pane)).toBeNull();
  });

  it("a part of the frame on screen is a trace; the screen after the answer is not, nor the footer alone", () => {
    for (const text of [S.drawn, S.marked2, S.noFooter, S.quoted, S.thirdChoice]) expect(claudeSwitchModelTrace(text)).toBe(true);
    expect(claudeSwitchModelTrace(S.after)).toBe(false);
    expect(claudeSwitchModelTrace(L.claude2_1_303Trust)).toBe(false);
  });
});

describe.skipIf(skip)("the card", () => {
  it("Claude Code asks: Switch model?, the rows under it, the two choices in Claude's order, Return's filled", () => {
    const content = cardContent(switchModel(S.drawn), "claude");
    expect(content.kind).toBe("asks");
    expect(content.header).toBe("Claude Code asks");
    expect(content.question).toBe("Switch model?");
    expect(content.explanation).toBe(explanation);
    expect(content.options.map((option) => [option.key, option.label])).toEqual([
      ["1", "Yes, switch to Fable 5.2"],
      ["2", "No, go back"],
    ]);
    expect(content.returnIndex).toBe(0);
    expect(cardContent(switchModel(S.marked2), "claude").returnIndex).toBe(1);
    expect(content.tellOption).toBeNull();
    expect(content.ownAnswer).toBeNull();
    expect(content.target).toBeNull();
    expect(content.lines).toEqual([]);
    expect(needsPillKind(switchModel(S.drawn))).toBe("input");
  });

  it("every other card has no explanation", () => {
    for (const [text, kind] of [
      [A.full, "claude"],
      [F.claudeEdit, "claude"],
      [C.four, "codex"],
    ] as const) {
      expect(cardContent(readingMatch(matchPrompt(text, pane, kind))!, kind).explanation).toBeNull();
    }
  });

  it("the card's keys each pick a button: the digits, the arrows, Return", () => {
    const options = switchModel(S.drawn).options;
    expect(cardKeyAction({ key: "1", textFocused: false }, options, 0)).toEqual({ type: "pick", index: 0 });
    expect(cardKeyAction({ key: "2", textFocused: false }, options, 0)).toEqual({ type: "pick", index: 1 });
    expect(cardKeyAction({ key: "3", textFocused: false }, options, 0)).toEqual({ type: "none" });
    expect(cardKeyAction({ key: "ArrowDown", textFocused: false }, options, 0)).toEqual({ type: "select", index: 1 });
    expect(cardKeyAction({ key: "Enter", textFocused: false }, options, 1)).toEqual({ type: "pick", index: 1 });
  });
});

describe.skipIf(skip)("the card rendered", () => {
  const host = { id: "box", name: "build-box", state: "connected" } as unknown as HostView;
  const claudeRow = { paneID: pane, isAgent: true, status: "blocked", kind: "claude", name: "tidepool" } as unknown as SidebarRow;
  const previous = (globalThis as { window?: unknown }).window;
  const bridge: Pick<HerdrDesktopBridge, "listPrompts" | "onPromptsChanged" | "answerPrompt"> = {
    listPrompts: () => Promise.resolve([]),
    onPromptsChanged: () => () => undefined,
    answerPrompt: () => Promise.resolve({ type: "sent", label: "No, go back" }),
  };
  beforeEach(() => {
    (globalThis as { window?: unknown }).window = { herdrDesktop: bridge };
  });
  afterEach(() => {
    (globalThis as { window?: unknown }).window = previous;
    needsCards.receive([]);
  });
  const render = (text: string): string => {
    const prompt: PanePrompt = { hostId: "box", paneId: pane, episode: "e1", incarnation: 1, connection: 1, epoch: 1, reading: matchPrompt(text, pane, "claude"), quiet: !promptLike(text, "claude"), cleared: false };
    needsCards.receive([prompt]);
    return renderToStaticMarkup(createElement(NeedsCard, { host, row: claudeRow, onShowTerminal: () => undefined }));
  };

  it("the question, the rows under it, two buttons side by side, Return's filled", () => {
    const html = render(S.drawn);
    expect(html).toContain('data-needs-card="asks"');
    expect(html).toContain('<span class="nc-t">Claude Code asks</span>');
    expect(html).toContain('<div class="nc-q">Switch model?</div>');
    expect(html).toContain(`<div class="nc-explain">${cost}\n${sentence("Fable 5.2")}</div>`);
    expect(html).toContain('<div class="nc-opts row" role="group"');
    expect(html).toContain('<button class="nc-opt on" data-key="1"><span class="k">1</span><span class="l">Yes, switch to Fable 5.2</span></button>');
    expect(html).toContain('<button class="nc-opt" data-key="2"><span class="k">2</span><span class="l">No, go back</span></button>');
    expect(html).not.toContain("The app cannot read this question");
  });

  it("the mark on 2: No filled, Yes says it is answered in the Terminal", () => {
    const html = render(S.marked2);
    expect(html).toContain('<button class="nc-opt" data-key="1"><span class="k">1</span><span class="l">Yes, switch to Fable 5.2</span><span class="d">Answered in the Terminal</span></button>');
    expect(html).toContain('<button class="nc-opt on" data-key="2"><span class="k">2</span><span class="l">No, go back</span></button>');
  });

  it("the folder trust question keeps today's unmatched card", () => {
    const html = render(L.claude2_1_303Trust);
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

describe.skipIf(skip)("the keys sent: only the ones the footer names", () => {
  // Read while the cases are collected, so not where they are skipped (no screens there to read).
  const drawn = skip ? ({} as PromptMatch) : switchModel(S.drawn);
  const marked2 = skip ? ({} as PromptMatch) : switchModel(S.marked2);

  it("the mark on 1: Yes sends Return alone, No, go back sends Esc alone; then the frame gone: sent", async () => {
    for (const [key, keys] of [
      ["1", ["Enter"]],
      ["2", ["Escape"]],
    ] as const) {
      const io = new ClaudePane([S.drawn, S.after]);
      expect(await answerPrompt(io.io, optionOf(drawn, key), drawn)).toEqual({ type: "sent" });
      expect(io.sent).toEqual([keys]);
      expect(io.reads).toBe(2);
    }
  });

  it("the mark on 2: No, go back sends Return; Yes shows the Terminal and sends nothing", async () => {
    const no = new ClaudePane([S.marked2, S.after]);
    expect(await answerPrompt(no.io, optionOf(marked2, "2"), marked2)).toEqual({ type: "sent" });
    expect(no.sent).toEqual([["Enter"]]);
    const yes = new ClaudePane([S.marked2, S.after]);
    expect(await answerPrompt(yes.io, optionOf(marked2, "1"), marked2)).toEqual({ type: "withdrawn" });
    expect(yes.sent).toEqual([]);
    expect(yes.reads).toBe(1);
  });

  it("the screen changed between the read and the key (the mark moved, another model, the frame gone): zero keys", async () => {
    for (const [text, match] of [
      [S.marked2, drawn],
      [S.drawn, marked2],
      [S.otherModel, drawn],
      [S.after, drawn],
      [S.trustNumbered, drawn],
    ] as const) {
      for (const key of ["1", "2"]) {
        const io = new ClaudePane([text]);
        const outcome = await answerPrompt(io.io, optionOf(match, key), match);
        expect(outcome.type).toBe("changed");
        expect(io.sent).toEqual([]);
      }
    }
  });

  it("the same question at another width when the key goes: sent", async () => {
    const io = new ClaudePane([S.narrow3, S.after]);
    expect(await answerPrompt(io.io, optionOf(drawn, "2"), drawn)).toEqual({ type: "sent" });
    expect(io.sent).toEqual([["Escape"]]);
  });

  it("the frame still there after the key: unsettled, nothing more sent", async () => {
    const io = new ClaudePane([S.drawn, S.drawn]);
    const outcome = await answerPrompt(io.io, optionOf(drawn, "1"), drawn);
    expect(outcome.type).toBe("unsettled");
    if (outcome.type === "unsettled") expect(readingMatch(outcome.now!)!.fingerprint).toEqual(drawn.fingerprint);
    expect(io.sent).toEqual([["Enter"]]);
    expect(io.reads).toBe(1 + grokSettleReads);
  });

  it("a part of the frame left, then gone: sent; another frame after the key: unsettled at once", async () => {
    const io = new ClaudePane([S.drawn, S.noFooter, S.after]);
    expect(await answerPrompt(io.io, optionOf(drawn, "2"), drawn)).toEqual({ type: "sent" });
    expect(io.sent).toEqual([["Escape"]]);
    const another = new ClaudePane([S.drawn, S.otherModel]);
    expect((await answerPrompt(another.io, optionOf(drawn, "1"), drawn)).type).toBe("unsettled");
    expect(another.sent).toEqual([["Enter"]]);
    expect(another.reads).toBe(2);
  });

  it("never a digit or an arrow, in every sequence", async () => {
    const runs = [
      [S.drawn, S.after],
      [S.drawn, S.drawn],
      [S.marked2, S.after],
      [S.marked2, S.marked2],
      [S.narrow2, S.noFooter],
    ];
    for (const screens of runs) {
      for (const [match, key] of [
        [drawn, "1"],
        [drawn, "2"],
        [marked2, "1"],
        [marked2, "2"],
      ] as const) {
        const io = new ClaudePane([...screens]);
        await answerPrompt(io.io, optionOf(match, key), match);
        for (const keys of io.sent) expect(keys.every((sent) => sent === "Enter" || sent === "Escape")).toBe(true);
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
  it("reads the frame and never clears it as quiet", async () => {
    const context = await claudeSetup([S.drawn]);
    expect(readingMatch(context.prompt().reading!)?.kind).toBe("claudeSwitchModel");
    context.time.t += 2_500;
    await context.service.tick();
    context.time.t += 2_500;
    await context.service.tick();
    expect(context.prompt().cleared).toBe(false);
    for (const text of [S.drawn, S.narrow3, S.marked2]) {
      const once = afterRead(quietMarked, { startedAt: 2_000, text }, 1_000, "claude");
      expect(afterRead(once, { startedAt: 4_500, text }, 1_000, "claude")).toEqual(quietMarked);
    }
  });

  it("No, go back closes it: sent, Esc only", async () => {
    const context = await claudeSetup([S.drawn, S.after]);
    expect(await context.service.answer(context.request("2"))).toEqual({ type: "sent", label: "No, go back" });
    expect(context.keys()).toEqual([["Escape"]]);
  });

  it("the frame still shown after the reads: Answer in Terminal, Return once, this question answered once", async () => {
    const context = await claudeSetup([S.drawn, S.drawn]);
    const request = context.request("1");
    expect(await context.service.answer(request)).toEqual({
      type: "unsettled",
      label: "Yes, switch to Fable 5.2",
      note: "Answer in Terminal: Claude’s screen did not show the answer take",
    });
    expect(context.keys()).toEqual([["Enter"]]);
    expect(await context.service.answer(request)).toMatchObject({ type: "refused" });
    expect(context.keys()).toEqual([["Enter"]]);
  });

  it("Yes while the mark is on No: refused toward the Terminal, zero keys", async () => {
    const context = await claudeSetup([S.marked2]);
    expect(await context.service.answer(context.request("1"))).toMatchObject({ type: "refused", terminal: true });
    expect(context.keys()).toEqual([]);
  });

  it("the question changed before the key: Not sent, zero keys", async () => {
    const context = await claudeSetup([S.drawn]);
    const request = context.request("1");
    show(context.herdr, "w1:p1", S.otherModel);
    expect(await context.service.answer(request)).toMatchObject({ type: "changed" });
    expect(context.keys()).toEqual([]);
  });
});
