// Antigravity CLI's periodic feedback survey as a card in Chat: matching only
// the exact title, four bracketed choices in order and "? for shortcuts" last
// row; card with four buttons and no default; answering with one digit and
// read-back (no automatic Return); never raising Needs you, notifications,
// badge or sound; message box closed for sending while the survey shows.

import { createElement } from "react";
import { renderToStaticMarkup } from "react-dom/server";
import { afterEach, beforeEach, describe, expect, it } from "vitest";

import { HostRegistry } from "../src/main/hosts";
import { NeedsNotifier, RecordedNotifyPort } from "../src/main/needs-notifier";
import { PromptService } from "../src/main/prompt/prompts";
import { NeedsCard, needsCardShown } from "../src/renderer/chat/NeedsCard";
import { needsCards } from "../src/renderer/chat/needs-card-store";
import { agyInputClear } from "../src/shared/agy-input";
import { stopBindingOf } from "../src/shared/agent-stop";
import { buildDesktopSidebar, type DesktopRow } from "../src/shared/desktop-sidebar";
import type { HostView } from "../src/shared/ipc-contract";
import { needsYouReport } from "../src/shared/needs-notify";
import { needsPillKinds } from "../src/shared/needs-pill";
import { answerPrompt, grokSettleReads, type PaneIO } from "../src/shared/prompt/answerer";
import { boxAnswer } from "../src/shared/prompt/box";
import { cardContent, cardKeyAction, waitingPlaceholder } from "../src/shared/prompt/card";
import { agyKind, agySurvey, agySurveyQuestion, matchPrompt, primaryOption, readingMatch, type PromptMatch } from "../src/shared/prompt/matcher";
import { promptLike } from "../src/shared/prompt/quiet";
import { answerTexts, applyAgyQuestions, paneBlocked, showsAgyQuestion, showsDoneNeedsYou, showsDoneQuestion, type AnswerRequest, type PanePrompt } from "../src/shared/prompt/view";
import type { SidebarRow } from "../src/shared/sidebar-model";
import { backend, clock, FakeHerdr, show, snapshot, type Json } from "./support/prompt-herdr";

const pane = "w1:p1";
const title = agySurveyQuestion;
const shortcuts = `? for shortcuts${" ".repeat(48)}auto · Gemini 4 Neon · high`;
const idle = ["All tests passed.", "", "─".repeat(96), "> ", "─".repeat(96), shortcuts].join("\n");

function surveyFrame(options?: {
  readonly reply?: string;
  readonly question?: string;
  readonly choices?: string;
  readonly gapAfterTitle?: readonly string[];
  readonly gapAfterChoices?: readonly string[];
  readonly lastRow?: string;
}): string {
  const reply = options?.reply ?? "Finished updating the formatter.";
  const question = options?.question ?? title;
  const choices = options?.choices ?? "[1] Good  [2] Fine  [3] Bad  [0] Skip";
  const gapAfterTitle = options?.gapAfterTitle ?? [];
  const gapAfterChoices = options?.gapAfterChoices ?? [""];
  const lastRow = options?.lastRow ?? shortcuts;
  return [reply, "", question, ...gapAfterTitle, choices, ...gapAfterChoices, lastRow].join("\n");
}

function mustSurvey(text: string): PromptMatch {
  const reading = matchPrompt(text, pane, agyKind);
  expect(reading.type).toBe("matched");
  return readingMatch(reading)!;
}

class ScriptedPane {
  readonly sent: string[][] = [];
  reads = 0;
  sleeps: number[] = [];
  constructor(private readonly screens: (string | Error)[]) {}

  readonly io: PaneIO = {
    read: async () => {
      const next = this.screens[Math.min(this.reads, this.screens.length - 1)]!;
      this.reads += 1;
      if (next instanceof Error) throw next;
      return next;
    },
    sendKeys: async (keys) => {
      this.sent.push([...keys]);
    },
    sleep: async (ms) => {
      this.sleeps.push(ms);
    },
  };
}

describe("Antigravity CLI feedback survey matcher", () => {
  it("matches two-space, one-space and three-space gaps between choices, and an indented title with exact trimmed text", () => {
    const frames = [
      surveyFrame({ choices: "[1] Good  [2] Fine  [3] Bad  [0] Skip" }),
      surveyFrame({ choices: "[1] Good [2] Fine [3] Bad [0] Skip" }),
      surveyFrame({ choices: "[1] Good   [2] Fine   [3] Bad   [0] Skip" }),
      surveyFrame({ question: `   ${title}   ` }),
      surveyFrame({ gapAfterTitle: [""], gapAfterChoices: ["", ""] }),
      surveyFrame({ gapAfterChoices: [] }),
      surveyFrame({ lastRow: "? for shortcuts" }),
      surveyFrame({ lastRow: `? for shortcuts${" ".repeat(40)}Gemini 4 Neon · high` }),
    ];
    for (const frame of frames) {
      const match = mustSurvey(frame);
      expect(match.kind).toBe("agySurvey");
      expect(match.question).toBe(title);
      expect(match.context).toBeNull();
      expect(match.options.map((option) => [option.key, option.label, option.keys, option.isReturnDefault, option.isSessionWide, option.opensComposer])).toEqual([
        ["1", "Good", ["1"], false, false, false],
        ["2", "Fine", ["2"], false, false, false],
        ["3", "Bad", ["3"], false, false, false],
        ["0", "Skip", ["0"], false, false, false],
      ]);
      expect(primaryOption(match)).toBeNull();
    }
  });

  it("rejects wrapped titles, altered wording, wrong choice count or order, extra text, title alone and quoted surveys", () => {
    const wrappedTitle = ["Finished task.", "", "How's the CLI experience so far?", "Help us improve:", "[1] Good  [2] Fine  [3] Bad  [0] Skip", "", shortcuts].join("\n");
    const quotedAboveBox = [
      "The prompt was:",
      title,
      "[1] Good  [2] Fine  [3] Bad  [0] Skip",
      "",
      "─".repeat(96),
      "> ",
      "─".repeat(96),
      shortcuts,
    ].join("\n");
    const cases: readonly [string, string][] = [
      ["wrapped title", wrappedTitle],
      ["prefix on title row", surveyFrame({ question: `Feedback: ${title}` })],
      ["suffix on title row", surveyFrame({ question: `${title} (optional)` })],
      ["altered title wording", surveyFrame({ question: "How's the CLI experience? Help us improve:" })],
      ["five choices", surveyFrame({ choices: "[1] Good  [2] Fine  [3] Bad  [4] Great  [0] Skip" })],
      ["missing choice", surveyFrame({ choices: "[1] Good  [2] Fine  [0] Skip" })],
      ["another order", surveyFrame({ choices: "[0] Skip  [1] Good  [2] Fine  [3] Bad" })],
      ["swapped Fine and Bad", surveyFrame({ choices: "[1] Good  [3] Bad  [2] Fine  [0] Skip" })],
      ["text after choices on same row", surveyFrame({ choices: "[1] Good  [2] Fine  [3] Bad  [0] Skip  press a key" })],
      ["text row between choices and shortcuts", surveyFrame({ gapAfterChoices: ["Press a number to rate", ""] })],
      ["title alone", ["Finished task.", "", title, "", shortcuts].join("\n")],
      ["quoted above idle input box", quotedAboveBox],
      ["wrong last row", surveyFrame({ lastRow: `esc to cancel${" ".repeat(40)}auto · Gemini 4 Neon · high` })],
      ["no gap between choices", surveyFrame({ choices: "[1] Good[2] Fine  [3] Bad  [0] Skip" })],
    ];
    for (const [label, frame] of cases) {
      expect(agySurvey(frame, pane), label).toBeNull();
      const reading = matchPrompt(frame, pane, agyKind);
      expect(reading.type, label).toBe("unmatched");
      expect(showsAgyQuestion(reading), label).toBe(false);
    }
  });

  it("matches only on an agy pane, never on another agent's pane", () => {
    const frame = surveyFrame();
    for (const kind of ["claude", "codex", "grok", "cursor", null]) {
      const reading = matchPrompt(frame, pane, kind);
      expect(readingMatch(reading)?.kind, String(kind)).not.toBe("agySurvey");
    }
  });
});

describe("Antigravity CLI feedback survey card and keys", () => {
  const host: HostView = {
    id: "box",
    name: "Workstation",
    kind: "demo",
    address: "demo",
    platform: "macOS",
    state: "connected",
    error: null,
    fetchedAtMs: null,
    incarnation: 1,
    connection: 1,
    epoch: 1,
    topology: null,
  };
  const doneRow: SidebarRow = {
    paneID: pane,
    tabID: "w1:t1",
    workspaceID: "w1",
    workspaceLabel: "demo",
    name: "Antigravity CLI",
    nameSource: "agentKind",
    kind: "agy",
    isAgent: true,
    status: "done",
    glyph: "doneUnseen",
    isDimmed: false,
  };
  let previous: unknown;

  beforeEach(() => {
    previous = (globalThis as { window?: unknown }).window;
    const bridge = { listPrompts: async () => [], onPromptsChanged: () => () => undefined, answerPrompt: async () => ({ type: "sent" as const, label: "Good" }) };
    (globalThis as { window?: unknown }).window = { herdrDesktop: bridge };
  });

  afterEach(() => {
    (globalThis as { window?: unknown }).window = previous;
    needsCards.receive([]);
  });

  it("renders title, question and four buttons with no default filled, and Return answers nothing", () => {
    const frame = surveyFrame();
    const match = mustSurvey(frame);
    const content = cardContent(match, agyKind);
    expect(content.kind).toBe("asks");
    expect(content.header).toBe("Antigravity CLI asks for feedback");
    expect(content.question).toBe(title);
    expect(content.target).toBeNull();
    expect(content.returnIndex).toBe(-1);
    expect(content.tellOption).toBeNull();
    expect(content.options.map((option) => [option.key, option.label])).toEqual([
      ["1", "Good"],
      ["2", "Fine"],
      ["3", "Bad"],
      ["0", "Skip"],
    ]);

    for (const key of ["Enter", "ArrowUp", "ArrowDown", "1", "2", "3", "0"]) {
      expect(cardKeyAction({ key, textFocused: false }, content.options, content.returnIndex), key).toEqual({ type: "none" });
    }

    const prompt: PanePrompt = {
      hostId: "box",
      paneId: pane,
      episode: "e1",
      incarnation: 1,
      connection: 1,
      epoch: 1,
      reading: { type: "matched", match },
      quiet: true,
      cleared: false,
      whileNotBlocked: true,
    };
    expect(needsCardShown(doneRow, prompt)).toBe(true);
    expect(needsCardShown({ isAgent: true, status: "idle", kind: "agy" }, prompt)).toBe(true);
    expect(needsCardShown({ isAgent: true, status: "working", kind: "agy" }, prompt)).toBe(false);

    needsCards.receive([prompt]);
    const html = renderToStaticMarkup(createElement(NeedsCard, { host, row: doneRow, onShowTerminal: () => undefined }));
    expect(html).toContain('data-needs-card="asks"');
    expect(html).toContain('<span class="nc-t">Antigravity CLI asks for feedback</span>');
    expect(html).toContain(`<div class="nc-q">How&#x27;s the CLI experience so far? Help us improve:</div>`);
    expect(html).toContain('<button class="nc-opt" data-key="1"><span class="k">1</span><span class="l">Good</span></button>');
    expect(html).toContain('<button class="nc-opt" data-key="2"><span class="k">2</span><span class="l">Fine</span></button>');
    expect(html).toContain('<button class="nc-opt" data-key="3"><span class="k">3</span><span class="l">Bad</span></button>');
    expect(html).toContain('<button class="nc-opt" data-key="0"><span class="k">0</span><span class="l">Skip</span></button>');
    expect(html).not.toContain("nc-opt on");
    expect(html).not.toContain("nc-hint");
  });
});

describe("Antigravity CLI feedback survey answering", () => {
  it("each button types its own digit once when the survey goes away on read-back", async () => {
    const frame = surveyFrame();
    const match = mustSurvey(frame);
    for (const option of match.options) {
      const scripted = new ScriptedPane([frame, idle]);
      const outcome = await answerPrompt(scripted.io, option, match);
      expect(outcome, option.label).toEqual({ type: "sent" });
      expect(scripted.sent, option.label).toEqual([[option.key]]);
      expect(scripted.reads, option.label).toBe(2);
    }
  });

  it("types nothing when the screen changed between the card and the press", async () => {
    const frame = surveyFrame();
    const match = mustSurvey(frame);
    for (const next of [idle, surveyFrame({ choices: "[1] Good   [2] Fine   [3] Bad   [0] Skip" }), surveyFrame({ lastRow: "? for shortcuts" })]) {
      const scripted = new ScriptedPane([next]);
      const outcome = await answerPrompt(scripted.io, match.options[0]!, match);
      expect(outcome.type).toBe("changed");
      expect(scripted.sent).toEqual([]);
    }
  });

  it("never sends Return when the survey stays on screen through every read-back, returning unsettled with only the one digit sent", async () => {
    const frame = surveyFrame();
    const match = mustSurvey(frame);

    // Still showing through every read-back: unsettled, no Return, only the one digit sent.
    const stuck = new ScriptedPane([frame]);
    const outcome = await answerPrompt(stuck.io, match.options[1]!, match);
    expect(outcome.type).toBe("unsettled");
    if (outcome.type === "unsettled") expect(readingMatch(outcome.now)?.kind).toBe("agySurvey");
    expect(stuck.sent).toEqual([["2"]]);
    expect(stuck.reads).toBe(1 + grokSettleReads);

    // Disappearing on a later read-back settles as sent with only the one digit sent.
    const delayed = new ScriptedPane([frame, frame, frame, idle]);
    const settled = await answerPrompt(delayed.io, match.options[3]!, match);
    expect(settled).toEqual({ type: "sent" });
    expect(delayed.sent).toEqual([["0"]]);
    expect(delayed.reads).toBe(4);
  });
});

const createFileFrame = [
  "Create file",
  "─".repeat(96),
  "",
  "/tmp/demo/notes.txt  +2",
  "  1  +  first line",
  "  2  +  second line",
  "",
  "Allow creation of this file?",
  "> 1. Yes, allow creation",
  "  2. No, deny creation",
  "",
  "  ↑/↓ Navigate · f full diff",
  `esc to cancel${" ".repeat(50)}auto · Gemini 4 Neon · high`,
].join("\n");

function agySnapshot(status: "done" | "idle"): Json {
  const json = snapshot();
  json["panes"] = [{ pane_id: pane, terminal_id: "term-1", workspace_id: "w1", tab_id: "w1:t1", focused: true, agent: "agy", agent_status: status, revision: 1 }];
  json["agents"] = [{ pane_id: pane, agent: "agy", agent_status: status, status_since_unix_ms: 1_000, completion_seq: 10 }];
  return json;
}

describe("Needs you, notifications, message box and in-flight guard", () => {
  it("keeps the pane's done or idle state, raises no Needs you, banner, badge or sound, and closes the message box until answered", async () => {
    for (const status of ["done", "idle"] as const) {
      const frame = surveyFrame();
      const herdr = new FakeHerdr(agySnapshot(status), { [pane]: [frame] });
      const registry = new HostRegistry(() => undefined);
      registry.add({ id: "mac", name: "Workstation", kind: "demo", address: "demo", platform: "macOS" }, backend(herdr, { value: 1 }));
      await registry.refreshAll();
      const time = clock();
      const service = new PromptService(registry, () => undefined, time);
      await service.tick();

      const prompts = service.list();
      expect(prompts).toHaveLength(1);
      expect(readingMatch(prompts[0]!.reading)?.kind).toBe("agySurvey");
      expect(showsDoneQuestion(prompts[0]!.reading)).toBe(true);
      expect(showsDoneNeedsYou(prompts[0]!.reading)).toBe(false);
      expect(promptLike(frame, agyKind)).toBe(false);

      // Pane keeps its done or idle state: no Needs you, no Priority entry, no notification, badge or sound.
      const hosts = applyAgyQuestions(registry.list(), prompts);
      const topology = hosts[0]!.topology!;
      const paneEntry = topology.panes.find((each) => each.paneID === pane)!;
      const agentEntry = topology.agents.find((each) => each.paneID === pane) ?? null;
      expect(paneBlocked(paneEntry, agentEntry)).toBe(false);
      expect(agentEntry?.agentStatus).toBe(status);
      expect(agentEntry?.inputPending).not.toBe(true);

      const sidebar = buildDesktopSidebar(hosts, { nowUnixMs: time.t });
      const ours = (rows: readonly DesktopRow[]) => rows.filter((each) => each.row.paneID === pane).length;
      expect(ours(sidebar.needsYou)).toBe(0);
      expect(sidebar.priority.filter((section) => section.kind === "needsYou").reduce((sum, section) => sum + ours(section.rows), 0)).toBe(0);
      const report = needsYouReport(sidebar.needsYou, hosts, needsPillKinds(prompts));
      expect(report.total).toBe(0);
      expect(report.rows).toEqual([]);
      const port = new RecordedNotifyPort();
      const notifier = new NeedsNotifier(port);
      notifier.start();
      notifier.update(report);
      expect(port.notifications).toEqual([]);
      expect(port.badges.at(-1)).toBe(0);

      // Message box stays closed for sending while the survey shows, with the existing one-line note pointing at the card.
      const row = sidebar.priority.flatMap((section) => section.rows).find((each) => each.row.paneID === pane)!.row;
      expect(needsCardShown(row, prompts[0]!)).toBe(true);
      const box = boxAnswer({ asking: true, reading: prompts[0]!.reading, kind: agyKind, busy: false });
      expect(box).not.toBeNull();
      expect(box!.placeholder).toBe(waitingPlaceholder(agyKind));
      expect(box!.tell).toBeNull();
      expect(box!.refusal("hello", 0)).toBe("Antigravity CLI asks for feedback. Answer or skip the card above, then send.");
      expect(agyInputClear(frame)).toBe(false);

      // Answering removes the survey and reopens the message box right away.
      show(herdr, pane, frame, idle);
      const req: AnswerRequest = {
        hostId: "mac",
        paneId: pane,
        binding: stopBindingOf(registry.list()[0]!, pane, "Antigravity CLI"),
        fingerprint: readingMatch(prompts[0]!.reading)!.fingerprint,
        episode: prompts[0]!.episode,
        key: "1",
      };
      expect(await service.answer(req)).toEqual({ type: "sent", label: "Good" });
      expect(herdr.sent("pane.send_keys")).toEqual([{ pane_id: pane, keys: ["1"] }]);
      expect(service.list()).toEqual([]);
      expect(needsCardShown(row, null)).toBe(false);
      expect(boxAnswer({ asking: false, reading: null, kind: agyKind, busy: false })).toBeNull();
    }
  });

  it("ignores a second press while one is in flight, and reports Answer in Terminal without further typing when unsettled", async () => {
    const frame = surveyFrame();
    const herdr = new FakeHerdr(agySnapshot("done"), { [pane]: [frame] });
    const registry = new HostRegistry(() => undefined);
    registry.add({ id: "mac", name: "Workstation", kind: "demo", address: "demo", platform: "macOS" }, backend(herdr, { value: 1 }));
    await registry.refreshAll();
    let releaseSleep: (() => void) | null = null;
    const base = clock();
    const slowClock = {
      ...base,
      sleep: () =>
        new Promise<void>((resolve) => {
          if (releaseSleep === null) {
            releaseSleep = resolve;
          } else {
            resolve();
          }
        }),
    };
    const service = new PromptService(registry, () => undefined, slowClock);
    await service.tick();
    const prompt = service.list()[0]!;
    const req = (key: string): AnswerRequest => ({
      hostId: "mac",
      paneId: pane,
      binding: stopBindingOf(registry.list()[0]!, pane, "Antigravity CLI"),
      fingerprint: readingMatch(prompt.reading)!.fingerprint,
      episode: prompt.episode,
      key,
    });

    const first = service.answer(req("1"));
    // Let the first call reach the read-back sleep so it is in flight.
    while (releaseSleep === null) await Promise.resolve();
    const second = await service.answer(req("0"));
    expect(second).toEqual({ type: "refused", note: answerTexts.busy });
    (releaseSleep as () => void)();
    const settled = await first;
    expect(settled).toEqual({ type: "unsettled", label: "Good", note: answerTexts.unsettled("Antigravity CLI") });
    expect(herdr.sent("pane.send_keys")).toEqual([{ pane_id: pane, keys: ["1"] }]);
    // After unsettled, a later press types nothing more.
    expect(await service.answer(req("0"))).toEqual({ type: "refused", note: answerTexts.answered });
    expect(herdr.sent("pane.send_keys")).toHaveLength(1);
  });

  it("keeps a Create file permission claim across a blank redraw in the same episode and refuses a second press", async () => {
    const herdr = new FakeHerdr(agySnapshot("done"), { [pane]: [createFileFrame] });
    const registry = new HostRegistry(() => undefined);
    registry.add({ id: "mac", name: "Workstation", kind: "demo", address: "demo", platform: "macOS" }, backend(herdr, { value: 1 }));
    await registry.refreshAll();
    const time = clock();
    const service = new PromptService(registry, () => undefined, time);
    await service.tick();

    const firstPrompt = service.list()[0]!;
    const firstMatch = readingMatch(firstPrompt.reading)!;
    expect(firstMatch.kind).toBe("agyAsk");
    const req = (): AnswerRequest => ({
      hostId: "mac",
      paneId: pane,
      binding: stopBindingOf(registry.list()[0]!, pane, "Antigravity CLI"),
      fingerprint: firstMatch.fingerprint,
      episode: firstPrompt.episode,
      key: "1",
    });

    expect(await service.answer(req())).toEqual({ type: "sent", label: "Yes, allow creation" });
    expect(herdr.sent("pane.send_keys")).toEqual([{ pane_id: pane, keys: ["1"] }]);

    // Blank redraw on the same pane and episode, then the same Create file question frame again.
    show(herdr, pane, "");
    time.t += 1_000;
    await service.tick();

    show(herdr, pane, createFileFrame);
    time.t += 1_000;
    await service.tick();

    expect(await service.answer(req())).toEqual({ type: "refused", note: answerTexts.answered });
    expect(herdr.sent("pane.send_keys")).toEqual([{ pane_id: pane, keys: ["1"] }]);
  });

  it("releases a survey claim once the idle input box is seen so a later survey can be answered, but not on a blank redraw", async () => {
    const frame = surveyFrame();
    const herdr = new FakeHerdr(agySnapshot("done"), { [pane]: [frame] });
    const registry = new HostRegistry(() => undefined);
    registry.add({ id: "mac", name: "Workstation", kind: "demo", address: "demo", platform: "macOS" }, backend(herdr, { value: 1 }));
    await registry.refreshAll();
    const time = clock();
    const service = new PromptService(registry, () => undefined, time);
    await service.tick();

    const firstPrompt = service.list()[0]!;
    const req = (key: string): AnswerRequest => ({
      hostId: "mac",
      paneId: pane,
      binding: stopBindingOf(registry.list()[0]!, pane, "Antigravity CLI"),
      fingerprint: readingMatch(firstPrompt.reading)!.fingerprint,
      episode: firstPrompt.episode,
      key,
    });

    // Survey stays on screen: unsettled sets a survey claim.
    expect(await service.answer(req("1"))).toEqual({
      type: "unsettled",
      label: "Good",
      note: answerTexts.unsettled("Antigravity CLI"),
    });
    expect(herdr.sent("pane.send_keys")).toEqual([{ pane_id: pane, keys: ["1"] }]);

    // Blank redraw does not release the survey claim.
    show(herdr, pane, "");
    time.t += 1_000;
    await service.tick();
    show(herdr, pane, frame);
    time.t += 1_000;
    await service.tick();
    expect(await service.answer(req("0"))).toEqual({ type: "refused", note: answerTexts.answered });
    expect(herdr.sent("pane.send_keys")).toHaveLength(1);

    // Idle input box positively shows the survey is gone and releases the survey claim.
    show(herdr, pane, idle);
    time.t += 1_000;
    await service.tick();
    show(herdr, pane, frame);
    time.t += 1_000;
    await service.tick();

    // A later survey in the same episode can now be answered and settles when idle returns.
    show(herdr, pane, frame, idle);
    expect(await service.answer(req("0"))).toEqual({ type: "sent", label: "Skip" });
    expect(herdr.sent("pane.send_keys")).toEqual([
      { pane_id: pane, keys: ["1"] },
      { pane_id: pane, keys: ["0"] },
    ]);
  });

  it("uses the survey refusal note for the survey card and keeps other kinds' refusal notes unchanged", () => {
    const surveyReading = matchPrompt(surveyFrame(), pane, agyKind);
    const createReading = matchPrompt(createFileFrame, pane, agyKind);
    expect(readingMatch(surveyReading)?.kind).toBe("agySurvey");
    expect(readingMatch(createReading)?.kind).toBe("agyAsk");

    const surveyBox = boxAnswer({ asking: true, reading: surveyReading, kind: agyKind, busy: false });
    const createBox = boxAnswer({ asking: true, reading: createReading, kind: agyKind, busy: false });
    expect(surveyBox!.refusal("hello", 0)).toBe("Antigravity CLI asks for feedback. Answer or skip the card above, then send.");
    expect(createBox!.refusal("hello", 0)).toBe(answerTexts.waiting("Antigravity CLI"));
  });
});
