// Universal shape matching for Antigravity CLI questions (shared/prompt/matcher.ts,
// card.ts, answerer.ts, renderer/chat/NeedsCard.tsx):
// - Known run-command question with a single "Reason: ..." row directly above
//   "Requesting permission for:" matches as the known command card with its reason.
// - Any other Antigravity CLI question matching the bottom shape (esc to cancel,
//   "↑/↓ Navigate" hint row, 2..9 numbered choices from 1 with one `>`, wrapped rows,
//   question above choice 1, body up to a rule with a title row over it) gets a card
//   with its own title, fixed-width body rows (folded at keptLines with Show all),
//   question, choice buttons, wide-grant flag, digit answering and Answer in Terminal.
// - Known questions win and the feedback survey keeps its own rules.
// - Non-question screens (open views, command lists, model picker, running turn,
//   idle box, numbered rows in a message, trailing rows under esc to cancel,
//   invalid marker counts, skipped/non-1 numbers, 10+ choices) never produce a card.

import { createElement } from "react";
import { renderToStaticMarkup } from "react-dom/server";
import { afterEach, beforeEach, describe, expect, it } from "vitest";

import { NeedsCard } from "../src/renderer/chat/NeedsCard";
import { needsCards } from "../src/renderer/chat/needs-card-store";
import type { HostView } from "../src/shared/ipc-contract";
import { answerPrompt, type PaneIO } from "../src/shared/prompt/answerer";
import { agyCommandLine, cardContent, cardKeyAction, firstCardSelection, keptLines } from "../src/shared/prompt/card";
import {
  agyAsk,
  agyAskKind,
  agyKind,
  agySurveyQuestion,
  fingerprintDifference,
  matchPrompt,
  needsTallRead,
  promptReadLines,
  promptTallReadLines,
  readingMatch,
  readPromptScreen,
  sameFingerprint,
  type PromptMatch,
} from "../src/shared/prompt/matcher";
import type { PanePrompt } from "../src/shared/prompt/view";
import type { SidebarRow } from "../src/shared/sidebar-model";
import { lastRows, reader } from "./support/agy-frames";

const pane = "w1:p1";
const modeRight = "auto · Gemini 4 Hydrogen · low";

function rightAligned(left: string, right: string, width: number): string {
  return left + " ".repeat(Math.max(2, width - left.length - [...right].length)) + right;
}

/** Wraps a numbered choice row to `width` cells, indenting continuation rows by five cells. */
function wrapChoice(first: string, width: number): string[] {
  const indent = 5;
  const rows: string[] = [];
  let row = first.slice(0, indent);
  let fresh = true;
  for (const word of first.slice(indent).split(" ")) {
    if (!fresh && row.length + 1 + word.length > width) {
      rows.push(row);
      row = " ".repeat(indent) + word;
    } else {
      row = fresh ? row + word : `${row} ${word}`;
    }
    fresh = false;
  }
  rows.push(row);
  return rows;
}

/** Invented run-command question matching the reason sample's shape, spacing and width. */
function commandWithReason(options?: {
  readonly width?: number;
  readonly reason?: string | null;
  readonly command?: string;
  readonly prefix?: string;
  readonly marked?: number;
}): string {
  const width = options?.width ?? 201;
  const reason = options?.reason === undefined ? "Reason: Restarting a local helper changes how this workspace syncs (background tasks)." : options.reason;
  const command = options?.command ?? "taskctl restart demo-notes-worker";
  const prefix = options?.prefix ?? "taskctl restart";
  const marked = options?.marked ?? 1;
  const labels = [
    "Yes, run command",
    `Yes, and always allow in this conversation for commands that start with '${prefix}'`,
    `Yes, and always allow for commands that start with '${prefix}' (Persist to settings.json)`,
    "No, cancel",
  ];
  const choiceRows = labels.flatMap((label, at) => wrapChoice(`${at + 1 === marked ? ">" : " "} ${at + 1}. ${label}`, width));
  return [
    "",
    "● Ran (date) (ctrl+o to expand)",
    "",
    "Command",
    "─".repeat(width),
    "",
    ...(reason === null ? [] : [reason]),
    "Requesting permission for:",
    `   ${command}`,
    "",
    "Run this command?",
    ...choiceRows,
    "",
    "  ↑/↓ Navigate · tab Amend · ctrl+g edit/expand command",
    rightAligned("esc to cancel", modeRight, width),
  ].join("\n");
}

/** Invented Antigravity CLI question whose words are not in the known table. */
function genericAsk(options?: {
  readonly width?: number;
  readonly title?: string;
  readonly body?: readonly string[];
  readonly question?: string;
  readonly choices?: readonly string[];
  readonly marked?: number;
  readonly footer?: string;
  readonly cancel?: string;
  readonly above?: readonly string[];
}): string {
  const width = options?.width ?? 201;
  const title = options?.title ?? "Network access";
  const body = options?.body ?? ["Endpoint: https://api.example.test/v1/status", "Method: GET (read-only health probe)"];
  const question = options?.question ?? "Allow this network request?";
  const choices = options?.choices ?? [
    "Yes, allow once",
    "Yes, always allow requests to api.example.test in this workspace",
    "No, deny request",
  ];
  const marked = options?.marked ?? 1;
  const footer = options?.footer ?? "  ↑/↓ Navigate · enter Confirm";
  const cancel = options?.cancel ?? rightAligned("esc to cancel", modeRight, width);
  const above = options?.above ?? ["● Checked local config (ctrl+o to expand)", ""];
  const choiceRows = choices.flatMap((label, at) => wrapChoice(`${at + 1 === marked ? ">" : " "} ${at + 1}. ${label}`, width));
  return [
    ...above,
    title,
    "─".repeat(width),
    "",
    ...body,
    "",
    question,
    ...choiceRows,
    "",
    footer,
    cancel,
  ].join("\n");
}

function mustMatch(text: string): PromptMatch {
  const match = readingMatch(matchPrompt(text, pane, agyKind));
  if (match === null) throw new Error(`expected a matched Antigravity question:\n${text}`);
  return match;
}

async function answerWhile(shown: string, now: string, index: number): Promise<[string, string[][]]> {
  const match = mustMatch(shown);
  const sent: string[][] = [];
  const io: PaneIO = {
    read: async () => now,
    sendKeys: async (keys) => void sent.push([...keys]),
    sleep: async () => undefined,
  };
  const outcome = await answerPrompt(io, match.options[index]!, match);
  return [outcome.type, sent];
}

describe("known command question with a Reason row", () => {
  it("matches as the known command card with its reason shown, and its fingerprint differs from the same question without the reason", async () => {
    const withReason = commandWithReason();
    const withoutReason = commandWithReason({ reason: null });
    const match = mustMatch(withReason);
    const plain = mustMatch(withoutReason);

    expect(match.kind).toBe("agyAsk");
    expect(agyAskKind(match)).toBe("command");
    expect(match.context).toEqual({ type: "command", text: "taskctl restart demo-notes-worker" });
    expect(match.options.map((o) => [o.key, o.keys, o.isSessionWide])).toEqual([
      ["1", ["1"], false],
      ["2", ["2"], true],
      ["3", ["3"], true],
      ["4", ["4"], false],
    ]);
    expect(match.fingerprint.body).toContain("Reason: Restarting a local helper changes how this workspace syncs (background tasks).");
    expect(sameFingerprint(match.fingerprint, plain.fingerprint)).toBe(false);

    const card = cardContent(match, agyKind);
    expect(card.kind).toBe("run");
    expect(card.header).toBe("Antigravity CLI wants to run");
    expect(card.target).toBe("taskctl restart demo-notes-worker");
    expect(card.explanation).toBe("Reason: Restarting a local helper changes how this workspace syncs (background tasks).");
    expect(card.ownAnswer).toBe(agyCommandLine);
    expect(card.options).toHaveLength(4);

    // Every one of its four digits answers after a matching re-read.
    for (const [index, key] of [
      [0, "1"],
      [1, "2"],
      [2, "3"],
      [3, "4"],
    ] as const) {
      expect(await answerWhile(withReason, withReason, index)).toEqual(["sent", [[key]]]);
    }
    // Refuses to answer when the reason row disappears or changes between reads.
    expect(await answerWhile(withReason, withoutReason, 0)).toEqual(["changed", []]);
    expect(await answerWhile(withReason, commandWithReason({ reason: "Reason: Different explanation." }), 0)).toEqual(["changed", []]);
  });

  it("matches at 119 and 201 columns and wraps choices cleanly", () => {
    const narrow = commandWithReason({ width: 119 });
    const wide = commandWithReason({ width: 201 });
    expect(agyAskKind(mustMatch(narrow))).toBe("command");
    expect(agyAskKind(mustMatch(wide))).toBe("command");
    expect(sameFingerprint(mustMatch(narrow).fingerprint, mustMatch(wide).fingerprint)).toBe(true);
  });
});

describe("known question whose body does not read falls back to the shape card", () => {
  it("command question with an unknown row between Reason and Requesting permission for: gets a shape card, flags choices 2 and 3 wider, and guards answers by fingerprint", async () => {
    const extra = "Scope: local helper queue (demo-notes)";
    const frame = commandWithReason().replace("Requesting permission for:\n", `${extra}\nRequesting permission for:\n`);
    const match = mustMatch(frame);
    expect(match.kind).toBe("agyAsk");
    expect(agyAskKind(match)).toBeNull();
    expect(match.context).toBeNull();
    expect(match.options.map((o) => [o.key, o.keys, o.isSessionWide])).toEqual([
      ["1", ["1"], false],
      ["2", ["2"], true],
      ["3", ["3"], true],
      ["4", ["4"], false],
    ]);

    const card = cardContent(match, agyKind);
    expect(card.kind).toBe("asks");
    expect(card.header).toBe("Antigravity CLI asks");
    expect(card.title).toBe("Command");
    expect(card.target).toBeNull();
    expect(card.commandRows).toEqual([]);
    expect(card.lines).toEqual([]);
    expect(card.bodyRows).toEqual([
      "Reason: Restarting a local helper changes how this workspace syncs (background tasks).",
      extra,
      "Requesting permission for:",
      "   taskctl restart demo-notes-worker",
    ]);
    expect(card.question).toBe("Run this command?");
    expect(card.options).toHaveLength(4);
    expect(card.showTerminal).toBe(true);
    expect(card.returnIndex).toBe(0);

    // Even when the CLI puts its marker on choice 2 or choice 3, nothing is selected and Return sends no key.
    for (const marked of [2, 3]) {
      const markedFrame = commandWithReason({ marked }).replace("Requesting permission for:\n", `${extra}\nRequesting permission for:\n`);
      const markedMatch = mustMatch(markedFrame);
      expect(agyAskKind(markedMatch)).toBeNull();
      expect(markedMatch.options.map((o) => o.isSessionWide)).toEqual([false, true, true, false]);
      const markedCard = cardContent(markedMatch, agyKind);
      expect(markedCard.returnIndex).toBe(-1);
      expect(firstCardSelection(markedMatch)).toBe(-1);
      expect(cardKeyAction({ key: "Enter", textFocused: false }, markedCard.options, markedCard.returnIndex, true)).toEqual({ type: "none" });
    }

    // Digit answers after a matching re-read, and refuses with no keys when that unknown row changes.
    expect(await answerWhile(frame, frame, 0)).toEqual(["sent", [["1"]]]);
    expect(await answerWhile(frame, frame, 3)).toEqual(["sent", [["4"]]]);
    const changed = commandWithReason().replace("Requesting permission for:\n", "Scope: remote helper queue (demo-notes)\nRequesting permission for:\n");
    expect(await answerWhile(frame, changed, 0)).toEqual(["changed", []]);
  });

  it("falls back to the shape card for two reason rows or missing command rows, marking all known wider choices and never preselecting them", () => {
    const twoReasonCommand = commandWithReason({ marked: 2 }).replace("Requesting permission for:\n", "Reason: Extra context.\nRequesting permission for:\n");
    const emptyCommand = commandWithReason({ reason: null, marked: 3 }).replace("   taskctl restart demo-notes-worker\n", "");
    for (const screen of [twoReasonCommand, emptyCommand]) {
      const match = mustMatch(screen);
      expect(agyAskKind(match)).toBeNull();
      expect(match.context).toBeNull();
      expect(match.options.map((o) => o.isSessionWide)).toEqual([false, true, true, false]);
      const card = cardContent(match, agyKind);
      expect(card.kind).toBe("asks");
      expect(card.title).toBe("Command");
      expect(card.target).toBeNull();
      expect(card.commandRows).toEqual([]);
      expect(card.showTerminal).toBe(true);
      expect(card.returnIndex).toBe(-1);
    }

    // Known file question with "Yes, and always allow non-workspace access" marked, whose body fails the known file parser.
    const fileWithTwoReasons = [
      "Create file",
      "─".repeat(119),
      "",
      "/tmp/elsewhere/report.py  +2",
      "  1  +  first line",
      "  2  +  second line",
      "Reason: outside workspace",
      "Reason: extra policy note",
      "",
      "Allow creation of this file?",
      "  1. Yes, allow creation",
      "> 2. Yes, and always allow non-workspace access",
      "  3. No, deny creation",
      "",
      "  ↑/↓ Navigate · f full diff",
      rightAligned("esc to cancel", modeRight, 119),
    ].join("\n");
    const fileMatch = mustMatch(fileWithTwoReasons);
    expect(agyAskKind(fileMatch)).toBeNull();
    expect(fileMatch.context).toBeNull();
    expect(fileMatch.options.map((o) => o.isSessionWide)).toEqual([false, true, false]);
    const fileCard = cardContent(fileMatch, agyKind);
    expect(fileCard.kind).toBe("asks");
    expect(fileCard.title).toBe("Create file");
    expect(fileCard.target).toBeNull();
    expect(fileCard.lines).toEqual([]);
    expect(fileCard.showTerminal).toBe(true);
    expect(fileCard.returnIndex).toBe(-1);
  });
});

describe("any other Antigravity CLI question read by shape", () => {
  it("builds a card with its CLI title, plain fixed-width body rows, question, three buttons and wide-grant flag", async () => {
    const frame = genericAsk();
    const match = mustMatch(frame);
    expect(match.kind).toBe("agyAsk");
    expect(agyAskKind(match)).toBeNull();
    expect(match.context).toBeNull();
    expect(match.question).toBe("Allow this network request?");
    expect(match.options.map((o) => [o.key, o.label, o.keys, o.isReturnDefault, o.isSessionWide])).toEqual([
      ["1", "Yes, allow once", ["1"], true, false],
      ["2", "Yes, always allow requests to api.example.test in this workspace", ["2"], false, true],
      ["3", "No, deny request", ["3"], false, false],
    ]);

    const card = cardContent(match, agyKind);
    expect(card.kind).toBe("asks");
    expect(card.header).toBe("Antigravity CLI asks");
    expect(card.title).toBe("Network access");
    expect(card.bodyRows).toEqual(["Endpoint: https://api.example.test/v1/status", "Method: GET (read-only health probe)"]);
    expect(card.bodyMore).toBe(0);
    expect(card.question).toBe("Allow this network request?");
    expect(card.options.map((o) => o.label)).toEqual([
      "Yes, allow once",
      "Yes, always allow requests to api.example.test in this workspace",
      "No, deny request",
    ]);
    expect(card.returnIndex).toBe(0);
    expect(card.showTerminal).toBe(true);

    // "Yes, and always..." also marks isSessionWide, and when marked nothing is selected on a shape card.
    const markedWide = genericAsk({
      choices: ["Yes, once", "Yes, and always trust this endpoint", "No, cancel"],
      marked: 2,
    });
    const wideMatch = mustMatch(markedWide);
    expect(wideMatch.options.map((o) => o.isSessionWide)).toEqual([false, true, false]);
    expect(cardContent(wideMatch, agyKind).returnIndex).toBe(-1);

    // Its digit answers after a matching re-read, and refuses when body, choice words, or choice count change.
    expect(await answerWhile(frame, frame, 0)).toEqual(["sent", [["1"]]]);
    expect(await answerWhile(frame, frame, 1)).toEqual(["sent", [["2"]]]);
    expect(await answerWhile(frame, frame, 2)).toEqual(["sent", [["3"]]]);
    expect(await answerWhile(frame, genericAsk({ body: ["Endpoint: https://other.example.test/v1/status", "Method: GET (read-only health probe)"] }), 0)).toEqual(["changed", []]);
    expect(await answerWhile(frame, genericAsk({ choices: ["Yes, allow once", "Yes, always allow requests to other.example.test", "No, deny request"] }), 0)).toEqual(["changed", []]);
    expect(await answerWhile(frame, genericAsk({ choices: ["Yes, allow once", "No, deny request"] }), 0)).toEqual(["changed", []]);
  });

  it("matches at 119 and 201 columns, joins wrapped choices, refuses different wrapping as drawn, and uses the taller read for tall bodies", async () => {
    const longChoice =
      "Yes, always allow requests to https://api.example.test/v1/projects/alpha/deployments/production for the rest of this session";
    const narrow = genericAsk({ width: 119, choices: ["Yes, allow once", longChoice, "No, deny request"] });
    const wide = genericAsk({ width: 201, choices: ["Yes, allow once", longChoice, "No, deny request"] });
    // Verify the choice actually wrapped onto a second row at 119 columns.
    expect(narrow.split("\n").some((row) => row.startsWith("     "))).toBe(true);
    const narrowMatch = mustMatch(narrow);
    const wideMatch = mustMatch(wide);
    expect(narrowMatch.options[1]!.label).toBe(longChoice);
    expect(narrowMatch.options[1]!.isSessionWide).toBe(true);
    // Choices are compared row-for-row as drawn: a choice wrapped at 119 cols differs from unwrapped at 201 cols.
    expect(sameFingerprint(narrowMatch.fingerprint, wideMatch.fingerprint)).toBe(false);
    expect(fingerprintDifference(narrowMatch.fingerprint, wideMatch.fingerprint)).toBe("options");
    expect(await answerWhile(narrow, wide, 0)).toEqual(["changed", []]);

    // Tall body: 48 body rows cut above the 40-line read, then matched on the 200-line read.
    const tallBody = Array.from({ length: 48 }, (_, i) => `Row ${i + 1}: detail value ${i + 1}`);
    const tall = `${genericAsk({ width: 119, body: tallBody })}\n`;
    const first = lastRows(tall, promptReadLines);
    expect(matchPrompt(first, pane, agyKind).type).toBe("unmatched");
    expect(needsTallRead(first, agyKind)).toBe(true);
    const paneReader = reader(tall);
    const fullText = await readPromptScreen(paneReader.read, agyKind);
    expect(paneReader.sizes).toEqual([promptReadLines, promptTallReadLines]);
    const tallMatch = mustMatch(fullText);
    const tallCard = cardContent(tallMatch, agyKind);
    expect(tallCard.bodyRows).toHaveLength(keptLines);
    expect(tallCard.allBodyRows).toHaveLength(48);
    expect(tallCard.bodyMore).toBe(48 - keptLines);
  });

  it("does not match when no rule and title appear within the rows read", () => {
    const noRule = [
      "Endpoint: https://api.example.test/v1/status",
      "",
      "Allow this network request?",
      "> 1. Yes, allow once",
      "  2. No, deny request",
      "",
      "  ↑/↓ Navigate · enter Confirm",
      rightAligned("esc to cancel", modeRight, 119),
    ].join("\n");
    expect(matchPrompt(noRule, pane, agyKind).type).toBe("unmatched");

    const titleNotUnderBlank = [
      "Previous line right above title",
      "Network access",
      "─".repeat(119),
      "",
      "Endpoint: https://api.example.test/v1/status",
      "",
      "Allow this network request?",
      "> 1. Yes, allow once",
      "  2. No, deny request",
      "",
      "  ↑/↓ Navigate · enter Confirm",
      rightAligned("esc to cancel", modeRight, 119),
    ].join("\n");
    expect(matchPrompt(titleNotUnderBlank, pane, agyKind).type).toBe("unmatched");
  });

  it("cannot match the feedback survey screen, and the survey keeps its own rules", () => {
    const survey = [
      "Finished updating the helper.",
      "",
      agySurveyQuestion,
      "[1] Good  [2] Fine  [3] Bad  [0] Skip",
      "",
      rightAligned("? for shortcuts", modeRight, 119),
    ].join("\n");
    expect(agyAsk(survey, pane)).toBeNull();
    const match = mustMatch(survey);
    expect(match.kind).toBe("agySurvey");
    expect(cardContent(match, agyKind).returnIndex).toBe(-1);
  });

  it("changes nothing on Claude Code, Codex, Grok, Cursor or Gemini panes", () => {
    const frame = genericAsk({ width: 119 });
    for (const kind of ["claude", "codex", "grok", "cursor", "gemini"]) {
      expect(readingMatch(matchPrompt(frame, pane, kind))?.kind, kind).not.toBe("agyAsk");
    }
  });
});

describe("frame rule versus narrower body rules", () => {
  it("keeps a short rule under a subheading in the body and refuses when a row above the subheading changes", async () => {
    const shortRule = "─".repeat(40);
    const body = [
      "Target: https://api.example.test/v1/deploy",
      "Header: X-Env: staging",
      "",
      "Payload summary",
      shortRule,
      "Image: app:2026-11-30",
    ];
    const frame = genericAsk({ width: 119, title: "Network access", body });
    const match = mustMatch(frame);
    expect(agyAskKind(match)).toBeNull();
    const card = cardContent(match, agyKind);
    expect(card.title).toBe("Network access");
    expect(card.bodyRows).toEqual([
      "Target: https://api.example.test/v1/deploy",
      "Header: X-Env: staging",
      "Payload summary",
      shortRule,
      "Image: app:2026-11-30",
    ]);
    expect(await answerWhile(frame, frame, 0)).toEqual(["sent", [["1"]]]);

    const changedAbove = genericAsk({
      width: 119,
      title: "Network access",
      body: [
        "Target: https://api.example.test/v1/destroy",
        "Header: X-Env: staging",
        "",
        "Payload summary",
        shortRule,
        "Image: app:2026-11-30",
      ],
    });
    expect(await answerWhile(frame, changedAbove, 0)).toEqual(["changed", []]);
  });

  it("matches with the frame title when a subheading and short rule sit directly under a body row", () => {
    const shortRule = "─".repeat(40);
    const body = [
      "Target: https://api.example.test/v1/deploy",
      "Payload summary",
      shortRule,
      "Image: app:2026-11-30",
    ];
    const frame = genericAsk({ width: 119, title: "Network access", body });
    const match = mustMatch(frame);
    const card = cardContent(match, agyKind);
    expect(card.kind).toBe("asks");
    expect(card.title).toBe("Network access");
    expect(card.bodyRows).toEqual(body);
  });

  it("asks for a taller read when the frame title scrolled out of 40 rows even with a short rule still inside", async () => {
    const shortRule = "─".repeat(40);
    const topRows = Array.from({ length: 34 }, (_, i) => `Top line ${i + 1}`);
    const body = [...topRows, "", "Section B", shortRule, "Bottom detail 1", "Bottom detail 2"];
    const tall = `${genericAsk({ width: 119, title: "Network access", body })}\n`;
    const first = lastRows(tall, promptReadLines);
    expect(first).toContain(shortRule);
    expect(first).not.toContain("Network access");
    expect(matchPrompt(first, pane, agyKind).type).toBe("unmatched");
    expect(needsTallRead(first, agyKind)).toBe(true);

    const paneReader = reader(tall);
    const fullText = await readPromptScreen(paneReader.read, agyKind);
    expect(paneReader.sizes).toEqual([promptReadLines, promptTallReadLines]);
    const fullMatch = mustMatch(fullText);
    const fullCard = cardContent(fullMatch, agyKind);
    expect(fullCard.title).toBe("Network access");
    expect(fullCard.allBodyRows).toContain("Top line 1");
    expect(fullCard.allBodyRows).toContain(shortRule);
  });

  it("returns no card when two full-width rules with title rows lie above the question", () => {
    const fullRule = "─".repeat(119);
    const screen = genericAsk({
      width: 119,
      title: "Network access",
      body: [
        "Target: https://api.example.test/v1/deploy",
        "",
        "Nested section",
        fullRule,
        "Detail row",
      ],
    });
    expect(matchPrompt(screen, pane, agyKind).type).toBe("unmatched");
    expect(needsTallRead(screen, agyKind)).toBe(false);
  });

  it("supports a bare esc to cancel row without mode words, keeping short rules as body and rejecting two full-width rules", () => {
    const shortRule = "─".repeat(30);
    const fullRule = "─".repeat(90);
    const screen = genericAsk({
      width: 90,
      title: "Network access",
      body: [
        "Endpoint: https://api.example.test/v1/status",
        "",
        "Details",
        shortRule,
        "Method: GET",
      ],
      cancel: "esc to cancel",
    });
    const match = mustMatch(screen);
    const card = cardContent(match, agyKind);
    expect(card.title).toBe("Network access");
    expect(card.bodyRows).toEqual([
      "Endpoint: https://api.example.test/v1/status",
      "Details",
      shortRule,
      "Method: GET",
    ]);

    const ambiguous = genericAsk({
      width: 90,
      title: "Network access",
      body: [
        "Endpoint: https://api.example.test/v1/status",
        "",
        "Second heading",
        fullRule,
        "Method: GET",
      ],
      cancel: "esc to cancel",
    });
    expect(matchPrompt(ambiguous, pane, agyKind).type).toBe("unmatched");
    expect(needsTallRead(ambiguous, agyKind)).toBe(false);
  });
});

describe("safe Return selection and wider-grant phrases on shape cards", () => {
  function readCardSelectionAndReturn(match: PromptMatch): {
    displayed: number;
    first: number;
    enterAction: ReturnType<typeof cardKeyAction>;
  } {
    const card = cardContent(match, agyKind);
    const first = firstCardSelection(match);
    const enterAction = cardKeyAction({ key: "Enter", textFocused: false }, card.options, first, match.kind !== "agySurvey");
    return { displayed: card.returnIndex, first, enterAction };
  }

  it("keeps display and Return from one source across plain, mixed, wide-first, all-wide, and session-grant cases", async () => {
    // 1. Marked choice plain: selected, Return picks it.
    const plain = mustMatch(genericAsk({ choices: ["Yes, allow once", "Yes, always allow", "No, deny"], marked: 1 }));
    expect(readCardSelectionAndReturn(plain)).toEqual({
      displayed: 0,
      first: 0,
      enterAction: { type: "pick", index: 0 },
    });

    // 2. Marked choice wider with a plain one after it: nothing selected, Return sends no key.
    const wideMiddle = mustMatch(genericAsk({ choices: ["Yes, allow once", "Yes, always allow", "No, deny"], marked: 2 }));
    expect(readCardSelectionAndReturn(wideMiddle)).toEqual({
      displayed: -1,
      first: -1,
      enterAction: { type: "none" },
    });

    // 3. Wider choice first and marked, plain choice second: nothing selected, Return sends no key; ArrowDown selects 0.
    const wideFirstFrame = genericAsk({ choices: ["Always allow this host", "Allow once", "Deny"], marked: 1 });
    const wideFirst = mustMatch(wideFirstFrame);
    expect(wideFirst.options.map((o) => o.isSessionWide)).toEqual([true, false, false]);
    expect(readCardSelectionAndReturn(wideFirst)).toEqual({
      displayed: -1,
      first: -1,
      enterAction: { type: "none" },
    });
    expect(cardKeyAction({ key: "ArrowDown", textFocused: false }, wideFirst.options, -1, true)).toEqual({ type: "select", index: 0 });
    expect(cardKeyAction({ key: "Enter", textFocused: false }, wideFirst.options, 0, true)).toEqual({ type: "pick", index: 0 });

    // 4. Every choice wider: nothing selected, Return sends no key.
    const allWide = mustMatch(
      genericAsk({
        choices: ["Allow for the rest of this session", "Remember this choice", "Persist rule for all future runs"],
        marked: 1,
      }),
    );
    expect(allWide.options.every((o) => o.isSessionWide)).toBe(true);
    expect(readCardSelectionAndReturn(allWide)).toEqual({
      displayed: -1,
      first: -1,
      enterAction: { type: "none" },
    });

    // 5. "Allow for the rest of this session" and all wider-grant phrases marked: nothing selected, Return sends no key.
    const widerLabels = [
      "Allow for the rest of this session",
      "Allow for this session",
      "Trust in this conversation",
      "Approve for all future requests",
      "Yes, don't ask again",
      "Yes, don’t ask again",
      "Yes, do not ask again",
      "Remember my answer",
      "Persist permission",
      "Always approve",
    ];
    for (const label of widerLabels) {
      const m = mustMatch(genericAsk({ choices: [label, "No, cancel"], marked: 1 }));
      expect(m.options[0]!.isSessionWide, label).toBe(true);
      expect(readCardSelectionAndReturn(m), label).toEqual({
        displayed: -1,
        first: -1,
        enterAction: { type: "none" },
      });
    }

    // 6. A digit key or click on a wider choice still answers after a matching re-read.
    expect(cardKeyAction({ key: "1", textFocused: false }, wideFirst.options, -1, true)).toEqual({ type: "pick", index: 0 });
    expect(await answerWhile(wideFirstFrame, wideFirstFrame, 0)).toEqual(["sent", [["1"]]]);
  });
});

describe("shape card body and options compared row for row as drawn", () => {
  it("refuses when indentation changes or a blank row is inserted, and answers when unchanged or redrawn with identical rows", async () => {
    const base = genericAsk({
      width: 119,
      body: ["  target: staging", "  mode: safe"],
      choices: ["Yes, allow once", "No, deny"],
    });

    // Same screen read twice -> answered.
    expect(await answerWhile(base, base, 0)).toEqual(["sent", [["1"]]]);

    // Leading indentation changed on a body row -> refused with no keys.
    const reindented = genericAsk({
      width: 119,
      body: ["    target: staging", "  mode: safe"],
      choices: ["Yes, allow once", "No, deny"],
    });
    expect(fingerprintDifference(mustMatch(base).fingerprint, mustMatch(reindented).fingerprint)).toBe("body");
    expect(await answerWhile(base, reindented, 0)).toEqual(["changed", []]);

    // Blank row added between two body rows -> refused with no keys.
    const withBlank = genericAsk({
      width: 119,
      body: ["  target: staging", "", "  mode: safe"],
      choices: ["Yes, allow once", "No, deny"],
    });
    expect(fingerprintDifference(mustMatch(base).fingerprint, mustMatch(withBlank).fingerprint)).toBe("body");
    expect(await answerWhile(base, withBlank, 0)).toEqual(["changed", []]);

    // Same question redrawn at 201 from 119 cells with no row wrapped differently -> answered
    // (only the full-width rule and cancel-row spacing change; title, body, question, and choice rows are identical).
    const widerSameRows = genericAsk({
      width: 201,
      body: ["  target: staging", "  mode: safe"],
      choices: ["Yes, allow once", "No, deny"],
    });
    expect(sameFingerprint(mustMatch(base).fingerprint, mustMatch(widerSameRows).fingerprint)).toBe(true);
    expect(await answerWhile(base, widerSameRows, 0)).toEqual(["sent", [["1"]]]);
  });
});

describe("screens that are never a question", () => {
  const nonQuestions: readonly [string, string][] = [
    [
      "a view left open by a command (esc Close)",
      [
        "─".repeat(119),
        ">",
        "─".repeat(119),
        "└ Context Usage",
        "Gemini 4 Hydrogen (Low) · 20.0k/1.0M tokens (2.0%)",
        "  ↑/↓ Scroll · pgup/pgdown Page · ctrl+end Bottom · ctrl+home Top · esc Close",
        rightAligned("", modeRight, 119),
      ].join("\n"),
    ],
    [
      "a view with esc Close even if last row says esc to cancel and choices look numbered",
      genericAsk({ width: 119, footer: "  ↑/↓ Navigate · esc Close" }),
    ],
    [
      "the list under a typed command (enter Select)",
      [
        "─".repeat(201),
        "> /compact",
        "─".repeat(201),
        "> /compact  Compact the conversation now.",
        "",
        "  ↑/↓ Navigate · enter Select · tab Complete",
        rightAligned("esc to cancel", modeRight, 201),
      ].join("\n"),
    ],
    [
      "a list with enter Select even with numbered choices",
      genericAsk({ width: 119, footer: "  ↑/↓ Navigate · enter Select · tab Complete" }),
    ],
    [
      "the model picker",
      [
        "─".repeat(201),
        "> /model gemini-4-hydrogen-low",
        "─".repeat(201),
        "> Gemini 4 Hydrogen (Low)    gemini-4-hydrogen-low",
        "  Gemini 4 Neon (High)       gemini-4-neon-high",
        "",
        "  ↑/↓ Navigate · enter Select · tab Complete",
        rightAligned("esc to cancel", modeRight, 201),
      ].join("\n"),
    ],
    [
      "a running turn",
      [
        "● Running checks...",
        "Generating...",
        "─".repeat(119),
        "> ",
        "─".repeat(119),
        rightAligned("esc to cancel", modeRight, 119),
      ].join("\n"),
    ],
    [
      "the idle box",
      [
        "● Done.",
        "─".repeat(119),
        "> ",
        "─".repeat(119),
        rightAligned("? for shortcuts", modeRight, 119),
      ].join("\n"),
    ],
    [
      "a message whose text holds numbered rows",
      [
        "Here are the next steps:",
        "> 1. First step",
        "  2. Second step",
        "  3. Third step",
        "─".repeat(119),
        "> ",
        "─".repeat(119),
        rightAligned("? for shortcuts", modeRight, 119),
      ].join("\n"),
    ],
    [
      "a frame with rows under esc to cancel",
      `${genericAsk({ width: 119 })}\nextra line under cancel`,
    ],
    [
      "two marked choices",
      genericAsk({ width: 119 }).replace("  2. ", "> 2. "),
    ],
    [
      "no marked choice",
      genericAsk({ width: 119 }).replace("> 1. ", "  1. "),
    ],
    [
      "numbers that skip (1, 3)",
      genericAsk({ width: 119, choices: ["Yes, allow once", "No, deny request"] }).replace("  2. ", "  3. "),
    ],
    [
      "numbers that do not start at 1 (2, 3)",
      genericAsk({ width: 119, choices: ["Yes, allow once", "No, deny request"] }).replace("> 1. ", "> 2. ").replace("  2. ", "  3. "),
    ],
    [
      "ten choices (first marked)",
      genericAsk({
        width: 119,
        choices: Array.from({ length: 10 }, (_, i) => `Option ${i + 1}`),
        marked: 1,
      }),
    ],
    [
      "ten choices (tenth marked)",
      genericAsk({
        width: 119,
        choices: Array.from({ length: 10 }, (_, i) => `Option ${i + 1}`),
        marked: 10,
      }),
    ],
    [
      "only one choice",
      genericAsk({ width: 119, choices: ["Only option"], marked: 1 }),
    ],
  ];

  for (const [label, screen] of nonQuestions) {
    it(`never matches: ${label}`, async () => {
      const reading = matchPrompt(screen, pane, agyKind);
      expect(reading.type, label).toBe("unmatched");
      // Also prove that an answer for a real question never presses a key on this screen.
      const real = mustMatch(genericAsk({ width: 119 }));
      const sent: string[][] = [];
      const outcome = await answerPrompt(
        { read: async () => screen, sendKeys: async (keys) => void sent.push([...keys]) },
        real.options[0]!,
        real,
      );
      expect([outcome.type, sent], label).toEqual(["changed", []]);
    });
  }
});

describe("NeedsCard rendering for generic questions and unchanged fallback", () => {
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
  const blockedRow: SidebarRow = {
    paneID: pane,
    tabID: "w1:t1",
    workspaceID: "w1",
    workspaceLabel: "demo",
    name: "Antigravity CLI",
    nameSource: "agentKind",
    kind: "agy",
    isAgent: true,
    status: "blocked",
    glyph: "needsYou",
    isDimmed: false,
  };
  let previous: unknown;

  beforeEach(() => {
    previous = (globalThis as { window?: unknown }).window;
    const bridge = { listPrompts: async () => [], onPromptsChanged: () => () => undefined, answerPrompt: async () => ({ type: "sent" as const, label: "Yes" }) };
    (globalThis as { window?: unknown }).window = { herdrDesktop: bridge };
  });

  afterEach(() => {
    (globalThis as { window?: unknown }).window = previous;
    needsCards.receive([]);
  });

  it("renders title, fixed-width body rows (with Show all past keptLines), question, buttons and Answer in Terminal", () => {
    const body = Array.from({ length: 8 }, (_, i) => `Detail line ${i + 1}`);
    const match = mustMatch(genericAsk({ width: 119, body }));
    const prompt: PanePrompt = {
      hostId: "box",
      paneId: pane,
      episode: "e1",
      incarnation: 1,
      connection: 1,
      epoch: 1,
      reading: { type: "matched", match },
      quiet: false,
      cleared: false,
    };
    needsCards.receive([prompt]);
    const html = renderToStaticMarkup(createElement(NeedsCard, { host, row: blockedRow, onShowTerminal: () => undefined }));
    expect(html).toContain('data-needs-card="asks"');
    expect(html).toContain('<div class="nc-title">Network access</div>');
    expect(html).toContain("Detail line 1");
    expect(html).toContain(`Detail line ${keptLines}`);
    expect(html).not.toContain(`Detail line ${keptLines + 1}`);
    expect(html).toContain("Show all");
    expect(html).toContain('<div class="nc-q">Allow this network request?</div>');
    expect(html).toContain("Yes, allow once");
    expect(html).toContain("Yes, always allow requests to api.example.test in this workspace");
    expect(html).toContain("No, deny request");
    expect(html).toContain("Return picks");
    expect(html).toContain("Answer in Terminal");
  });

  it("omits the Return hint and active button highlight when a wider grant is marked on a shape card", () => {
    const match = mustMatch(
      genericAsk({
        width: 119,
        choices: ["Allow for the rest of this session", "Allow once", "Deny"],
        marked: 1,
      }),
    );
    const prompt: PanePrompt = {
      hostId: "box",
      paneId: pane,
      episode: "e-wide",
      incarnation: 1,
      connection: 1,
      epoch: 1,
      reading: { type: "matched", match },
      quiet: false,
      cleared: false,
    };
    needsCards.receive([prompt]);
    const html = renderToStaticMarkup(createElement(NeedsCard, { host, row: blockedRow, onShowTerminal: () => undefined }));
    expect(html).toContain('data-needs-card="asks"');
    expect(html).not.toContain('class="nc-opt on"');
    expect(html).not.toContain("Return picks");
    expect(html).toContain("Answer in Terminal");
  });

  it("keeps the fallback text unchanged for an unreadable screen", () => {
    const prompt: PanePrompt = {
      hostId: "box",
      paneId: pane,
      episode: "e2",
      incarnation: 1,
      connection: 1,
      epoch: 1,
      reading: { type: "unmatched", lines: ["Some unknown screen", "esc to cancel"] },
      quiet: false,
      cleared: false,
    };
    needsCards.receive([prompt]);
    const html = renderToStaticMarkup(createElement(NeedsCard, { host, row: blockedRow, onShowTerminal: () => undefined }));
    expect(html).toContain('data-needs-card="unmatched"');
    expect(html).toContain("Answer in Terminal");
    expect(html).toContain("The app cannot read this question’s options; its own keys answer it there.");
  });
});
