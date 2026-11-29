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
