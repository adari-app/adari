// Antigravity CLI's file question for a file outside the workspace (shared/prompt/matcher.ts agyAsk and agyFileRows,
// card.ts, answerer.ts, view.ts showsAgyQuestion): three choices with "Yes, and always allow non-workspace access" in
// the middle, a "Reason: outside workspace" row over the question, and a file cut short with its own "… N more lines
// (f for full diff)" row. Content invented (test/support/agy-frames.ts); the create question's words as seen on a
// screen, the edit question's assumed alike. On main each of these frames is unmatched: no card answers it.

import { readFileSync } from "node:fs";
import path from "node:path";

import { describe, expect, it } from "vitest";

import { HostRegistry } from "../src/main/hosts";
import { PromptService } from "../src/main/prompt/prompts";
import { stopBindingOf } from "../src/shared/agent-stop";
import { buildDesktopSidebar } from "../src/shared/desktop-sidebar";
import { answerPrompt } from "../src/shared/prompt/answerer";
import { agyFileLine, cardContent, keptLines } from "../src/shared/prompt/card";
import { agyAskKind, agyTrace, matchPrompt, readingMatch, sameFingerprint, type PromptMatch } from "../src/shared/prompt/matcher";
import { applyAgyQuestions, paneBlocked, type AnswerRequest } from "../src/shared/prompt/view";
import { acceptChange, agyAbove, allowCreation, denyCreation, editHint, fileAsk, nonWorkspace, outsideReason, rejectChange } from "./support/agy-frames";
import { backend, clock, FakeHerdr, snapshot, type Json } from "./support/prompt-herdr";

function agy(text: string, pane = "w1:p1"): PromptMatch {
  const match = readingMatch(matchPrompt(text, pane, "agy"));
  if (match === null) throw new Error(`expected agy's question:\n${text}`);
  return match;
}
const optionsOf = (match: PromptMatch) => match.options.map((option) => [option.key, option.label, option.keys, option.isSessionWide]);
const createAsk = readFileSync(path.join(__dirname, "fixtures/antigravity/create-file-ask.txt"), "utf8");

/** answerPrompt for `shown`'s choice `index` while the pane now shows `now`: what went. */
async function answerWhile(shown: string, now: string, index = 0): Promise<[string, string[][]]> {
  const match = agy(shown);
  const sent: string[][] = [];
  const outcome = await answerPrompt({ read: async () => now, sendKeys: async (keys) => void sent.push([...keys]) }, match.options[index]!, match);
  return [outcome.type, sent];
}

describe("the create question outside the workspace", () => {
  it("whole in the read: three choices by their own digits, the middle one the wider grant, the reason read apart from the file", () => {
    const match = agy(fileAsk());
    expect([match.kind, match.question, match.context]).toEqual(["agyAsk", "Allow creation of this file?", { type: "file", name: "/tmp/elsewhere/report.py" }]);
    expect(optionsOf(match)).toEqual([
      ["1", allowCreation, ["1"], false],
      ["2", nonWorkspace, ["2"], true],
      ["3", denyCreation, ["3"], false],
    ]);
    const card = cardContent(match, "agy");
    expect([card.kind, card.header, card.target, card.explanation, card.ownAnswer]).toEqual(["create", "Antigravity CLI wants to create", "/tmp/elsewhere/report.py", outsideReason, agyFileLine]);
    expect(card.lines).toEqual([
      { number: "1", kind: "added", text: "first line of the file" },
      { number: "2", kind: "added", text: "line 2 of the file" },
    ]);
    // The label is agy's words, nothing of ours added.
    expect(card.options[1]).toMatchObject({ label: nonWorkspace });
    expect(card.options[1]!.detail).toBeUndefined();
    // Every row is in the fingerprint as read, the reason row among them.
    expect(match.fingerprint.body).toContain(outsideReason);
  });

  it("a short file cut short: the 'more lines' row is not a row of the file, and its count is the card's", () => {
    const card = cardContent(agy(fileAsk({ fileRows: 3, more: 4 })), "agy");
    expect(card.lines.map((line) => line.text)).toEqual(["first line of the file", "line 2 of the file", "line 3 of the file"]);
    expect(card.moreLines).toBe(4);
    expect(card.explanation).toBe(outsideReason);
    expect(JSON.stringify(card.lines)).not.toMatch(/more line|Reason/u);
    expect(cardContent(agy(fileAsk({ fileRows: 1, more: 1 })), "agy").moreLines).toBe(1);
  });

  it("48 rows shown and '… 195 more lines': the card's count of rows not shown is its own plus 195", () => {
    const card = cardContent(agy(fileAsk({ fileRows: 48, more: 195 })), "agy");
    expect(card.lines).toHaveLength(keptLines);
    expect(card.moreLines).toBe(48 - keptLines + 195);
  });

  it("the marker on 1, 2 or 3: Return and the filled choice are Yes, allow creation on 1 and 2, and No on 3", () => {
    for (const [marked, first] of [
      [1, allowCreation],
      [2, allowCreation],
      [3, denyCreation],
    ] as const) {
      const match = agy(fileAsk({ marked }));
      const card = cardContent(match, "agy");
      expect(card.options[card.returnIndex]!.label, `marker on ${marked}`).toBe(first);
      // The terminal's marker is still where agy draws it.
      expect(match.options.map((option) => option.isReturnDefault)).toEqual([1, 2, 3].map((at) => at === marked));
    }
  });

  it("each digit typed is the one on its own row: 3 answers No, 2 the wider grant", async () => {
    expect(await answerWhile(fileAsk(), fileAsk(), 2)).toEqual(["sent", [["3"]]]);
    expect(await answerWhile(fileAsk(), fileAsk(), 1)).toEqual(["sent", [["2"]]]);
    expect(await answerWhile(fileAsk(), fileAsk(), 0)).toEqual(["sent", [["1"]]]);
  });

  it("the two-choice question with a reason row as its body's last: still two choices, the reason the card's line", () => {
    const two = fileAsk({ labels: [allowCreation, denyCreation], marked: 1 });
    expect(optionsOf(agy(two))).toEqual([
      ["1", allowCreation, ["1"], false],
      ["2", denyCreation, ["2"], false],
    ]);
    expect(cardContent(agy(two), "agy").explanation).toBe(outsideReason);
    // Without it, as before: no line under the question.
    expect(cardContent(agy(createAsk), "agy").explanation).toBeNull();
  });

  it("a reason row anywhere but last, or two of them in the two-choice question: ordinary rows of the file, no reason", () => {
    const early = fileAsk({ labels: [allowCreation, denyCreation], marked: 1, reasons: [] }).replace("  1  +  first line of the file\n", `  1  +  first line of the file\n${outsideReason}\n`);
    const card = cardContent(agy(early), "agy");
    expect(card.explanation).toBeNull();
    expect(card.lines.map((line) => line.text)).toContain(outsideReason);
    const twice = cardContent(agy(fileAsk({ labels: [allowCreation, denyCreation], marked: 1, reasons: [outsideReason, "Reason: another"] })), "agy");
    expect(twice.explanation).toBeNull();
    expect(twice.lines.map((line) => line.text)).toEqual(["first line of the file", "line 2 of the file", outsideReason, "Reason: another"]);
  });

  it("not known create or command cards: another order, a fourth choice, other words in the middle, two reason rows, the three under the command question", () => {
    for (const generic of [
      fileAsk({ labels: [nonWorkspace, allowCreation, denyCreation] }),
      fileAsk({ labels: [allowCreation, denyCreation, nonWorkspace] }),
      fileAsk({ labels: [allowCreation, nonWorkspace, denyCreation, "No, and stop"] }),
      fileAsk({ labels: [allowCreation, "Yes, and always allow access", denyCreation] }),
      fileAsk({ labels: [allowCreation, `${nonWorkspace} here`, denyCreation] }),
      fileAsk({ reasons: [outsideReason, outsideReason] }),
    ]) {
      expect(agyAskKind(agy(generic))).toBeNull();
    }
    const twoReasons = agy(fileAsk({ reasons: [outsideReason, outsideReason], marked: 2 }));
    expect(twoReasons.options.map((o) => o.isSessionWide)).toEqual([false, true, false]);
    const twoReasonsCard = cardContent(twoReasons, "agy");
    expect([twoReasonsCard.kind, twoReasonsCard.title, twoReasonsCard.target, twoReasonsCard.lines, twoReasonsCard.showTerminal, twoReasonsCard.returnIndex]).toEqual([
      "asks",
      "Create file",
      null,
      [],
      true,
      -1,
    ]);
    const command = [
      ...agyAbove,
      "Command",
      "─".repeat(120),
      "",
      "Requesting permission for:",
      "   date",
      "",
      outsideReason,
      "",
      "Run this command?",
      `> 1. ${allowCreation}`,
      `  2. ${nonWorkspace}`,
      `  3. ${denyCreation}`,
      "",
      "  ↑/↓ Navigate · tab Amend · ctrl+g edit/expand command",
      "esc to cancel",
    ].join("\n");
    expect(agyAskKind(agy(command))).toBeNull();
    expect(agyAskKind(agy(command.replace(`> 1. ${allowCreation}`, "> 1. Yes, run command").replace(`  3. ${denyCreation}`, "  3. No, cancel")))).toBeNull();
  });
});

describe("the edit question outside the workspace (assumed from the create question's)", () => {
  it("matched with the hint left out, the reason right before or right after the hint", () => {
    for (const hintFirst of [true, false]) {
      const match = agy(fileAsk({ kind: "edit", hintFirst, fileRows: 2, more: 9 }));
      expect([match.question, match.context]).toEqual(["Accept this file edit?", { type: "diff", added: 11, removed: 1 }]);
      expect(optionsOf(match)).toEqual([
        ["1", acceptChange, ["1"], false],
        ["2", nonWorkspace, ["2"], true],
        ["3", rejectChange, ["3"], false],
      ]);
      const card = cardContent(match, "agy");
      expect(card.explanation).toBe(outsideReason);
      expect(card.lines.map((line) => [line.kind, line.text])).toEqual([
        ["removed", "first line before"],
        ["added", "first line of the file"],
        ["added", "line 2 of the file"],
      ]);
      expect(card.moreLines).toBe(9);
      expect(JSON.stringify(card)).not.toContain(editHint.trim());
      expect(card.options[card.returnIndex]!.label).toBe(acceptChange);
    }
  });

  it("the hint anywhere else falls back to the generic shape card, never the known edit card", () => {
    const moved = fileAsk({ kind: "edit" }).replace(`${editHint}\n`, "").replace("  1  -  first line before\n", `  1  -  first line before\n${editHint}\n`);
    const match = agy(moved);
    expect(agyAskKind(match)).toBeNull();
    expect(match.options.map((o) => o.isSessionWide)).toEqual([false, true, false]);
    const card = cardContent(match, "agy");
    expect([card.kind, card.title, card.target, card.lines, card.showTerminal, card.returnIndex]).toEqual([
      "asks",
      "Pending edit",
      null,
      [],
      true,
      -1,
    ]);
  });
});

describe("a card made from one frame never answers another", () => {
  it("two choices and three choices of the same path and file are different questions: no key is sent either way", async () => {
    const two = fileAsk({ labels: [allowCreation, denyCreation], marked: 1 });
    const three = fileAsk({ marked: 1 });
    expect(sameFingerprint(agy(two).fingerprint, agy(three).fingerprint)).toBe(false);
    expect(await answerWhile(two, three)).toEqual(["changed", []]);
    expect(await answerWhile(three, two)).toEqual(["changed", []]);
    // The same three-choice frame with the marker moved is the same question.
    expect(await answerWhile(three, fileAsk({ marked: 3 }))).toEqual(["sent", [["1"]]]);
  });

  it("the same frame with another count of rows not shown, or without its reason, is another question", async () => {
    expect(await answerWhile(fileAsk({ more: 5 }), fileAsk({ more: 6 }))).toEqual(["changed", []]);
    expect(await answerWhile(fileAsk({ labels: [allowCreation, denyCreation], marked: 1 }), fileAsk({ labels: [allowCreation, denyCreation], marked: 1, reasons: [] }))).toEqual(["changed", []]);
  });
});

/** An agy pane (or one of `kind`) Herdr says is done (as it does while a file question shows), on the fake Herdr. */
async function donePane(screen: string, kind = "agy") {
  const json = snapshot();
  json["panes"] = [{ pane_id: "w1:p1", terminal_id: "term-1", workspace_id: "w1", tab_id: "w1:t1", focused: true, agent: kind, agent_status: "done", revision: 1 }];
  json["agents"] = [{ pane_id: "w1:p1", agent: kind, agent_status: "done", status_since_unix_ms: 1_000 }] as Json[];
  // The fake reads the last `lines` rows of the text split at its line breaks: no line break after the last row.
  const herdr = new FakeHerdr(json, { "w1:p1": [screen.replace(/\n$/u, "")] });
  const registry = new HostRegistry(() => undefined);
  registry.add({ id: "mac", name: "Mac mini", kind: "demo", address: "demo", platform: "macOS" }, backend(herdr, { value: 1 }));
  await registry.refreshAll();
  const time = clock();
  const service = new PromptService(registry, () => undefined, time);
  await service.tick();
  const page = () => {
    const hosts = applyAgyQuestions(registry.list(), service.list());
    const topology = hosts[0]!.topology!;
    const pane = topology.panes.find((each) => each.paneID === "w1:p1")!;
    const agent = topology.agents.find((each) => each.paneID === "w1:p1") ?? null;
    return { blocked: paneBlocked(pane, agent), status: agent?.agentStatus, needsYou: buildDesktopSidebar(hosts, { nowUnixMs: time.t }).needsYou.length };
  };
  const request = (key: string): AnswerRequest => {
    const prompt = service.list()[0]!;
    return { hostId: "mac", paneId: "w1:p1", binding: stopBindingOf(registry.list()[0]!, "w1:p1", "Antigravity CLI"), fingerprint: readingMatch(prompt.reading)!.fingerprint, episode: prompt.episode, key };
  };
  return { herdr, service, time, page, request };
}

describe("on a done agy pane", () => {
  it("the outside-the-workspace question is listed, needs you, and its middle digit goes only when picked", async () => {
    const { herdr, service, page, request } = await donePane(fileAsk());
    expect(readingMatch(service.list()[0]!.reading)?.options).toHaveLength(3);
    expect(page()).toEqual({ blocked: true, status: "done", needsYou: 1 });
    expect(await service.answer(request("3"))).toEqual({ type: "sent", label: denyCreation });
    expect(herdr.sent("pane.send_keys")).toEqual([{ pane_id: "w1:p1", keys: ["3"] }]);
  });

  it("a question it cannot read (one of agy's footers at the end, nothing matched): the unmatched card, needing you, read on while it shows", async () => {
    const unreadable = fileAsk({ marked: 0 });
    expect(agyTrace(unreadable)).toBe(true);
    const { service, time, page } = await donePane(unreadable);
    const reading = service.list()[0]?.reading;
    expect(reading?.type).toBe("unmatched");
    expect(reading?.type === "unmatched" ? reading.lines.at(-1) : null).toMatch(/^esc to cancel/u);
    expect(page()).toEqual({ blocked: true, status: "done", needsYou: 1 });
    // Past agy's first 10 s it is still read, so the card follows the screen.
    for (let at = 0; at < 6; at += 1) {
      time.t += 2_500;
      await service.tick();
    }
    expect(service.list()).toHaveLength(1);
  });

  it("the same screen on a done Codex pane (agy's words as its output) is never listed", async () => {
    const { service, page } = await donePane(fileAsk({ marked: 0 }), "codex");
    expect(service.list()).toEqual([]);
    expect(page()).toMatchObject({ blocked: false, needsYou: 0 });
  });

  it("its idle screen is still nothing", async () => {
    const idle = ["─".repeat(120), "> ", "─".repeat(120), `? for shortcuts${" ".repeat(75)}auto · Gemini 4 Neon · high`].join("\n");
    const { service, page } = await donePane(idle);
    expect(service.list()).toEqual([]);
    expect(page()).toMatchObject({ blocked: false, needsYou: 0 });
  });
});
