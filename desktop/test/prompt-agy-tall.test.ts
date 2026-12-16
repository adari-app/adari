// An Antigravity CLI file question taller than the card's 40-line read (matcher.ts needsTallRead, agyAskCut,
// readPromptScreen): the 40 rows end in the question's whole bottom but not its title, so the pane is read once
// more at 200 rows, by the watch and by an answer alike; a frame still not whole stays unmatched. Content invented
// (test/support/agy-frames.ts). On main an agy pane is never read taller: these frames are unmatched.

import { readFileSync } from "node:fs";
import path from "node:path";

import { describe, expect, it } from "vitest";

import { HostRegistry } from "../src/main/hosts";
import { PromptService } from "../src/main/prompt/prompts";
import { stopBindingOf } from "../src/shared/agent-stop";
import { answerPrompt } from "../src/shared/prompt/answerer";
import { cardContent, keptLines } from "../src/shared/prompt/card";
import { matchPrompt, needsTallRead, promptReadLines, promptTallReadLines, readingMatch, readPromptScreen } from "../src/shared/prompt/matcher";
import type { AnswerRequest } from "../src/shared/prompt/view";
import { denyCreation, fileAsk, lastRows, outsideReason, reader } from "./support/agy-frames";
import { backend, clock, FakeHerdr, show, snapshot, type Json } from "./support/prompt-herdr";

const fixture = (name: string): string => readFileSync(path.join(__dirname, "fixtures/antigravity", name), "utf8");
/** The frame on the screen: 48 rows of the file and "… 195 more lines", 62 rows from its title down. */
const tall = fileAsk({ fileRows: 48, more: 195 });
/** A file question whose title is above even the taller read. */
const taller = fileAsk({ fileRows: 230 });
const idle = ["─".repeat(120), "> ", "─".repeat(120), `? for shortcuts${" ".repeat(75)}auto · Gemini 4 Neon · high`].join("\n");
/** A screen that is not a question, 60 rows tall. */
const reply = `${Array.from({ length: 56 }, (_, at) => `  line ${at} of a reply`).join("\n")}\n${idle}\n`;

describe("the taller read on an agy pane", () => {
  it("the last 40 rows alone do not match and ask for the taller read; the 200-row read matches whole", () => {
    const first = lastRows(tall, promptReadLines);
    expect(matchPrompt(first, "w1:p1", "agy").type).toBe("unmatched");
    expect(needsTallRead(first, "agy")).toBe(true);
    expect(needsTallRead(first, "Agy")).toBe(true);
    const whole = readingMatch(matchPrompt(lastRows(tall, promptTallReadLines), "w1:p1", "agy"));
    expect(whole?.question).toBe("Allow creation of this file?");
    const card = cardContent(whole!, "agy");
    expect([card.explanation, card.lines.length, card.moreLines]).toEqual([outsideReason, keptLines, 48 - keptLines + 195]);
  });

  it("no taller read for a screen with no question, a question that fits, a read that holds the whole pane, or another kind", () => {
    expect(needsTallRead(lastRows(reply, promptReadLines), "agy")).toBe(false);
    expect(needsTallRead(fixture("create-file-ask.txt"), "agy")).toBe(false);
    expect(needsTallRead(fixture("command-ask.txt"), "agy")).toBe(false);
    expect(needsTallRead(lastRows(fileAsk(), promptReadLines), "agy")).toBe(false);
    // Fewer rows than asked for: the pane's whole screen, nothing above it to read.
    expect(needsTallRead(lastRows(tall, promptReadLines - 1), "agy")).toBe(false);
    for (const kind of ["claude", "codex", "grok", "cursor", null, undefined]) expect(needsTallRead(lastRows(tall, promptReadLines), kind), `${kind}`).toBe(false);
    // The bottom not whole: no footer, or no marker.
    expect(needsTallRead(lastRows(tall.replace("  ↑/↓ Navigate · f full diff\n", "\n"), promptReadLines), "agy")).toBe(false);
    expect(needsTallRead(lastRows(tall.replace("> 2.", "  2."), promptReadLines), "agy")).toBe(false);
  });

  it("readPromptScreen: 40 rows, then 200 once; a title above 200 rows stays unmatched; one read for anything else", async () => {
    const pane = reader(tall);
    expect(await readPromptScreen(pane.read, "agy")).toBe(lastRows(tall, 200));
    expect(pane.sizes).toEqual([40, 200]);
    const far = reader(taller);
    const text = await readPromptScreen(far.read, "agy");
    expect(far.sizes).toEqual([40, 200]);
    expect(matchPrompt(text, "w1:p1", "agy").type).toBe("unmatched");
    for (const screen of [reply, fileAsk(), fixture("edit-file-ask.txt")]) {
      const once = reader(screen);
      await readPromptScreen(once.read, "agy");
      expect(once.sizes).toEqual([40]);
    }
  });
});

/** An agy pane Herdr says is done showing `screen`, on the fake Herdr: main's watch and its answers. */
async function donePane(screen: string) {
  const json = snapshot();
  json["panes"] = [{ pane_id: "w1:p1", terminal_id: "term-1", workspace_id: "w1", tab_id: "w1:t1", focused: true, agent: "agy", agent_status: "done", revision: 1 }];
  json["agents"] = [{ pane_id: "w1:p1", agent: "agy", agent_status: "done", status_since_unix_ms: 1_000 }] as Json[];
  // The fake reads the last `lines` rows of the text split at its line breaks: no line break after the last row.
  const herdr = new FakeHerdr(json, { "w1:p1": [screen.replace(/\n$/u, "")] });
  const registry = new HostRegistry(() => undefined);
  registry.add({ id: "mac", name: "Mac mini", kind: "demo", address: "demo", platform: "macOS" }, backend(herdr, { value: 1 }));
  await registry.refreshAll();
  const service = new PromptService(registry, () => undefined, clock());
  await service.tick();
  const request = (key: string): AnswerRequest => {
    const prompt = service.list()[0]!;
    return { hostId: "mac", paneId: "w1:p1", binding: stopBindingOf(registry.list()[0]!, "w1:p1", "Antigravity CLI"), fingerprint: readingMatch(prompt.reading)!.fingerprint, episode: prompt.episode, key };
  };
  const sizes = () => herdr.sent("pane.read").map((read) => read["lines"]);
  return { herdr, service, request, sizes };
}

describe("main reads an agy pane taller once and answers only the frame it showed", () => {
  it("the frame on the screen: 40 rows, then 200; matched whole; No sends 3 after the same two reads", async () => {
    const { herdr, service, request, sizes } = await donePane(tall);
    expect(sizes()).toEqual([40, 200]);
    expect(readingMatch(service.list()[0]!.reading)?.question).toBe("Allow creation of this file?");
    expect(await service.answer(request("3"))).toEqual({ type: "sent", label: denyCreation });
    expect(herdr.sent("pane.send_keys")).toEqual([{ pane_id: "w1:p1", keys: ["3"] }]);
    expect(sizes()).toEqual([40, 200, 40, 200]);
  });

  it("a frame that moved between the card and the answer sends nothing", async () => {
    const { herdr, service, request } = await donePane(tall);
    const asked = request("1");
    show(herdr, "w1:p1", fileAsk({ fileRows: 48, more: 196 }).replace(/\n$/u, ""));
    expect((await service.answer(asked)).type).toBe("changed");
    expect(herdr.sent("pane.send_keys")).toEqual([]);
  });

  it("the title above even the taller read: unmatched, never answered", async () => {
    const { service, sizes } = await donePane(taller);
    expect(sizes()).toEqual([40, 200]);
    expect(service.list()[0]?.reading?.type).toBe("unmatched");
  });
});

describe("tall and clipped 4-option agy command approval with (Persist to settings.json)", () => {
  const width = 100;
  const model = "auto · Gemini 4 Neon · high";
  const cancelRow = `esc to cancel${" ".repeat(width - "esc to cancel".length - model.length)}${model}`;
  const commandFooter = "  ↑/↓ Navigate · tab Amend · ctrl+g edit/expand command";

  /** A 4-option agy run_command prompt with a long multi-line command and wrapped (Persist to settings.json) sub-label. */
  function tallCommandAsk(options: {
    readonly cmdRows?: number;
    readonly persistIndent?: number;
    readonly extraChoice3Wraps?: readonly string[];
    readonly marked?: 1 | 2 | 3 | 4;
  } = {}): string {
    const cmdRows = options.cmdRows ?? 44;
    const indent = " ".repeat(options.persistIndent ?? 5);
    const marked = options.marked ?? 1;
    const wraps = options.extraChoice3Wraps ?? [];
    const prefix = (digit: 1 | 2 | 3 | 4) => (digit === marked ? `> ${digit}. ` : `  ${digit}. `);
    const choice3Rows =
      wraps.length === 0
        ? [`${prefix(3)}Yes, and always allow for commands that start with 'echo'`, `${indent}(Persist to settings.json)`]
        : [
            `${prefix(3)}Yes, and always allow for commands that start with 'echo`,
            ...wraps.slice(0, -1).map((line) => `${indent}${line}`),
            `${indent}${wraps[wraps.length - 1]}'`,
            `${indent}(Persist to settings.json)`,
          ];
    return [
      "Command",
      "─".repeat(width),
      "",
      "Requesting permission for:",
      ...Array.from({ length: cmdRows }, (_, i) => `   echo "step ${i + 1}" && \\`),
      "   echo done",
      "",
      "Run this command?",
      `${prefix(1)}Yes, run command`,
      `${prefix(2)}Yes, and always allow in this conversation for commands that start with 'echo'`,
      ...choice3Rows,
      `${prefix(4)}No, cancel`,
      "",
      commandFooter,
      cancelRow,
      "",
    ].join("\n");
  }

  it("the exact same long-choice 4-option screen escalates from its clipped 40-row tail and parses whole on its 200-row read", async () => {
    // 35 wrapped continuation lines under choice 3 + (Persist to settings.json) push choices 1..3 above row 0 of the 40-row read.
    const longChoiceScreen = tallCommandAsk({
      cmdRows: 20,
      persistIndent: 2,
      extraChoice3Wraps: Array.from({ length: 35 }, (_, i) => `--arg-${i + 1}`),
    });
    const first40 = lastRows(longChoiceScreen, promptReadLines);
    expect(first40).not.toContain("1. Yes, run command");
    expect(first40).not.toContain("3. Yes, and always allow");
    expect(first40).toContain("(Persist to settings.json)");
    expect(first40).toContain("4. No, cancel");
    expect(matchPrompt(first40, "w1:p1", "agy").type).toBe("unmatched");
    expect(needsTallRead(first40, "agy")).toBe(true);

    // The exact same long-choice screen parses cleanly on the 200-row read and answers via PromptService.
    const whole200 = readingMatch(matchPrompt(lastRows(longChoiceScreen, promptTallReadLines), "w1:p1", "agy"));
    expect(whole200?.kind).toBe("agyAsk");
    expect(whole200?.question).toBe("Run this command?");
    expect(whole200?.options.map((o) => [o.key, o.isSessionWide])).toEqual([
      ["1", false],
      ["2", true],
      ["3", true],
      ["4", false],
    ]);
    expect(whole200?.options[2]?.label).toContain("(Persist to settings.json)");

    const { herdr, service, request, sizes } = await donePane(longChoiceScreen);
    expect(sizes()).toEqual([40, 200]);
    expect(readingMatch(service.list()[0]!.reading)?.question).toBe("Run this command?");
    expect(await service.answer(request("4"))).toEqual({ type: "sent", label: "No, cancel" });
    expect(herdr.sent("pane.send_keys")).toEqual([{ pane_id: "w1:p1", keys: ["4"] }]);
    expect(sizes()).toEqual([40, 200, 40, 200]);

    // Also verify a tall multi-line command body with a normal 2-line choice 3 escalates and parses whole.
    const tallCmd = tallCommandAsk({ cmdRows: 48, persistIndent: 2 });
    expect(matchPrompt(lastRows(tallCmd, promptReadLines), "w1:p1", "agy").type).toBe("unmatched");
    expect(needsTallRead(lastRows(tallCmd, promptReadLines), "agy")).toBe(true);
    const tallWhole = readingMatch(matchPrompt(lastRows(tallCmd, promptTallReadLines), "w1:p1", "agy"));
    expect(tallWhole?.kind).toBe("agyAsk");
    expect(tallWhole?.options[2]?.label).toBe("Yes, and always allow for commands that start with 'echo' (Persist to settings.json)");
  });

  it("rejects contradictory overlapping redraws with a duplicate or marked choice connected above choice 1, while keeping ordinary indented questions", async () => {
    const clean = tallCommandAsk({ cmdRows: 3, persistIndent: 2 });
    const cleanMatch = readingMatch(matchPrompt(clean, "w1:p1", "agy"))!;
    expect(cleanMatch.kind).toBe("agyAsk");

    const overlappingRedraw = [
      "Command",
      "─".repeat(width),
      "",
      "Requesting permission for:",
      "   echo done",
      "",
      "Run this command?",
      "> 1. Yes, run",
      "     continued from earlier draw",
      "  1. Yes, run command",
      "> 2. Yes, and always allow in this conversation for commands that start with 'echo'",
      "  3. Yes, and always allow for commands that start with 'echo'",
      "  (Persist to settings.json)",
      "  4. No, cancel",
      "",
      commandFooter,
      cancelRow,
      "",
    ].join("\n");
    expect(matchPrompt(overlappingRedraw, "w1:p1", "agy").type).toBe("unmatched");
    expect(needsTallRead(overlappingRedraw, "agy")).toBe(false);

    // Zero keys can be sent on reread if the pane turns into the overlapping redraw.
    const sent: string[][] = [];
    const outcome = await answerPrompt(
      { read: async () => overlappingRedraw, sendKeys: async (keys) => void sent.push([...keys]) },
      cleanMatch.options[0]!,
      cleanMatch,
    );
    expect(outcome.type).toBe("changed");
    expect(sent).toEqual([]);

    // Ordinary indented question text (with blank row above, no duplicate choice) still matches cleanly.
    const indentedQuestion = [
      "Workspace action",
      "─".repeat(width),
      "",
      "Target: /tmp/demo",
      "",
      "  Choose how to continue:",
      "> 1. Run once",
      "  2. Cancel",
      "",
      "  ↑/↓ Navigate · enter Confirm",
      cancelRow,
      "",
    ].join("\n");
    const indentedMatch = readingMatch(matchPrompt(indentedQuestion, "w1:p1", "agy"));
    expect(indentedMatch?.kind).toBe("agyAsk");
    expect(indentedMatch?.question).toBe("Choose how to continue:");
    expect(indentedMatch?.options.map((o) => o.label)).toEqual(["Run once", "Cancel"]);
  });

  it("supports varied indentation on wrapped (Persist to settings.json) and never makes a wider grant the Return default", () => {
    for (const persistIndent of [0, 1, 2, 5, 6, 8]) {
      const screen = tallCommandAsk({ cmdRows: 3, persistIndent, marked: 3 });
      const match = readingMatch(matchPrompt(screen, "w1:p1", "agy"));
      expect(match?.kind, `indent=${persistIndent}`).toBe("agyAsk");
      expect(match?.options.map((o) => o.isSessionWide), `indent=${persistIndent}`).toEqual([false, true, true, false]);
      const card = cardContent(match!, "agy");
      expect(card.returnIndex, `indent=${persistIndent}`).toBe(0);
      expect(card.options[card.returnIndex]!.isSessionWide).toBe(false);
    }
  });

  it("preserves safety invariants: incomplete 200-row read stays unmatched and slash/model pickers never escalate or match", async () => {
    const tooTall = tallCommandAsk({ cmdRows: 220, persistIndent: 2 });
    const pane = reader(tooTall);
    const screen = await readPromptScreen(pane.read, "agy");
    expect(pane.sizes).toEqual([40, 200]);
    expect(matchPrompt(screen, "w1:p1", "agy").type).toBe("unmatched");

    // Slash / model picker footers (esc Close, enter Select) never escalate or match.
    const pickerRows = [
      ...Array.from({ length: 35 }, (_, i) => `  model-${i + 1}`),
      "  4. Gemini 4 Neon",
      "",
      "  ↑/↓ Navigate · enter Select · esc Close",
      cancelRow,
      "",
    ].join("\n");
    expect(needsTallRead(pickerRows, "agy")).toBe(false);
    expect(matchPrompt(pickerRows, "w1:p1", "agy").type).toBe("unmatched");

    // Clipped question row (row 0 is choice 1, question row above row 0) escalates only when marker is present.
    const clippedQuestion = [
      "> 1. Yes, run command",
      ...Array.from({ length: 33 }, (_, i) => `     cont-${i + 1}`),
      "  2. Yes, and always allow in this conversation for commands that start with 'echo'",
      "  3. Yes, and always allow for commands that start with 'echo'",
      "  (Persist to settings.json)",
      "  4. No, cancel",
      commandFooter,
      cancelRow,
      "",
    ].join("\n");
    expect(needsTallRead(clippedQuestion, "agy")).toBe(true);
    expect(needsTallRead(clippedQuestion.replace("> 1.", "  1."), "agy")).toBe(false);
  });
});
