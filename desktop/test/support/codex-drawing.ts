// Codex 0.179.0's own question and its "Implement this plan?" list drawn at any pane width, from Codex's source
// (request_user_input/render.rs, mod.rs, footer_hint.rs; list_selection_view.rs, selection_popup_common.rs): a port of
// the mobile app tests' CodexQuestionDrawing.swift and of CodexPlanNarrowTests.swift's CodexListDrawing. The tests
// draw the recorded and the published screens again with it, row for row, before they trust it at 55 and 40 columns.

import { readFileSync } from "node:fs";
import path from "node:path";

import { CQ } from "./prompt-fixtures";
import { mobileTests, repoRoot } from "./swift-fixtures";

/** One of Codex 0.179.0's published screens (its own test pictures, never a live pane). */
export const published = (name: string): string => readFileSync(path.join(repoRoot, mobileTests, `Fixtures/CodexQuestion/codex-0.179.0-published-${name}.txt`), "utf8");

export type Choice = readonly [label: string, detail: string];
const other: Choice = ["None of the above", "Optionally, add details in notes (tab)"];

export interface QuestionDrawing {
  index: number;
  total: number;
  unanswered: number;
  question: string;
  /** Label and description, Codex's own row not among them. */
  options: readonly Choice[];
  /** Codex's own last row (the tool always adds it; several published screens were drawn without). */
  other: boolean;
  marked: number;
  /** "1m 00s"; null without a countdown. */
  countdown: string | null;
  /** The first option in view and the rows the options get, when they do not all fit. */
  window: { readonly start: number; readonly rows: number } | null;
}

export const drawing = (parts: Partial<QuestionDrawing> & Pick<QuestionDrawing, "question" | "options">): QuestionDrawing => ({
  index: 1,
  total: 1,
  unanswered: 1,
  other: true,
  marked: 0,
  countdown: null,
  window: null,
  ...parts,
});

const trimEnd = (row: string): string => row.replace(/ +$/u, "");

/** The hints, as many as fit on each row. */
function hintRows(hints: readonly string[], width: number): string[] {
  const rows: string[] = [];
  for (const hint of hints) {
    const last = rows.at(-1);
    if (last !== undefined && last.length + 3 + hint.length <= width) rows[rows.length - 1] = `${last} | ${hint}`;
    else rows.push(hint);
  }
  return rows;
}

/**
 * textwrap's words: a break after a blank (dropped at a row's end), after a hyphen between letters and after a slash
 * before a letter; a longer word is cut.
 */
export function wrap(text: string, width: number, indent = 0): string[] {
  const words = text.split(/(?<= )(?=[^ ])|(?<=\p{L}-)(?=\p{L})|(?<=\/)(?=\p{L})/u);
  const rows: string[] = [];
  const start = " ".repeat(indent);
  let from = "";
  let row = "";
  for (let word of words) {
    if (row.length > from.length && row.length + trimEnd(word).length > width) {
      rows.push(row);
      from = start;
      row = start;
    }
    while (row.length + trimEnd(word).length > width) {
      const cut = width - row.length;
      rows.push(row + word.slice(0, cut));
      word = word.slice(cut);
      from = start;
      row = start;
    }
    row += word;
  }
  rows.push(row);
  return rows.map(trimEnd);
}

function listRows(items: readonly Choice[], marked: number, from: number, count: number, width: number): string[] {
  const names = items.map(([label], at) => `${at === marked ? "›" : " "} ${at + 1}. ${label}`);
  const seen = names.slice(from, from + Math.max(1, count));
  const column = Math.min(Math.max(0, ...seen.map((name) => name.length)) + 2, Math.floor((width * 7) / 10), width - 1);
  return names.slice(from).flatMap((name, at) => {
    const left = wrap(name, column - 2, 5);
    const right = wrap(items[from + at]![1], width - column);
    return Array.from({ length: Math.max(left.length, right.length) }, (_, row) => {
      const label = left[row] ?? "";
      return right[row] === undefined ? label : label.padEnd(column) + right[row];
    });
  });
}

/** The question's rows, a blank one over them. */
export function questionFrame(of: QuestionDrawing, width: number): string[] {
  const content = width - 4;
  const header = `Question ${of.index}/${of.total}${of.unanswered > 0 ? ` (${of.unanswered} unanswered)` : ""}${of.countdown === null ? "" : ` · auto-resolves in ${of.countdown}`}`;
  const items = of.other ? [...of.options, other] : of.options;
  let list = listRows(items, of.marked, of.window?.start ?? 0, of.window?.rows ?? items.length, content);
  if (of.window !== null) list = list.slice(0, of.window.rows);
  const hints = ["tab to add notes", of.total === 1 || of.index < of.total ? "enter to submit answer" : "enter to submit all"];
  if (of.total > 1) hints.push("←/→ to navigate questions");
  hints.push("esc to interrupt");
  let footer = hintRows(hints, content);
  // The footer keeps the height it has without "option 4/5".
  if (of.window !== null) footer = hintRows([`option ${of.marked + 1}/${items.length}`, ...hints], content).slice(0, footer.length);
  const body = [header.slice(0, content), ...wrap(of.question, content), "", ...list, "", ...footer];
  return ["", ...body.map((row) => (row === "" ? "" : trimEnd(`  ${row}`)))];
}

/** The question at the end of a screen, a reply over it. */
export const questionScreen = (of: QuestionDrawing, width: number): string => ["• Two things to settle first.", "", ...questionFrame(of, width), ""].join("\n");

/** The recorded questions (Codex 0.171.0), as the tool got them. */
const nameOptions: readonly Choice[] = [
  ["note (Recommended)", "Use the simple base name “note”."],
  ["quick-note", "Use the base name “quick-note”."],
  ["memo", "Use the base name “memo”."],
];
const nameQuestion = "Which name should the tiny note file have?";
export const D = {
  q1of2: drawing({ index: 1, total: 2, unanswered: 2, question: nameQuestion, options: nameOptions }),
  one: drawing({ question: nameQuestion, options: nameOptions }),
  q2of2: drawing({
    index: 2,
    total: 2,
    unanswered: 2,
    question: "Which format should the file use?",
    options: [
      ["Markdown (Recommended)", "Use a .md extension with light formatting."],
      ["Plain text", "Use a .txt extension with unformatted text."],
    ],
  }),
  long1of2: drawing({
    index: 1,
    total: 2,
    unanswered: 2,
    question: nameQuestion,
    options: [
      ["note (Recommended)", "Use the simple base name “note” to make the file easy to recognize as a small, general-purpose note. This name leaves the subject open and works well when the file contains just a few lines of text."],
      ["quick-note", "Use the base name “quick-note” to emphasize that the file is meant for a brief thought, reminder, or observation. It gives the file a clear purpose while keeping the name short and easy to scan in a folder."],
      ["scratchpad", "Use the base name “scratchpad” to suggest a casual place for temporary thoughts, rough wording, or small reminders. This name suits a tiny note that can evolve freely without implying a polished document."],
    ],
  }),
  long2of2: drawing({
    index: 2,
    total: 2,
    unanswered: 1,
    question: "Which format should the note file use?",
    options: [
      ["Plain text (Recommended)", "Use a .txt extension with simple text and no formatting syntax."],
      ["Markdown", "Use a .md extension with optional headings, bullets, and other lightweight formatting."],
    ],
  }),
} as const;

const threeChoices: readonly Choice[] = [
  ["Option 1", "First choice."],
  ["Option 2", "Second choice."],
  ["Option 3", "Third choice."],
];
const nextChoices: readonly Choice[] = [
  ["Discuss a code change (Recommended)", "Walk through a plan and edit code together."],
  ["Run tests", "Pick a crate and run its tests."],
  ["Review a diff", "Summarize or review current changes."],
  ["Refactor", "Tighten structure and remove dead code."],
  ["Ship it", "Finalize and open a PR."],
];
/** The published screens with options, each with the width it was drawn at. */
export const publishedDrawings: readonly { readonly name: string; readonly width: number; readonly of: QuestionDrawing }[] = [
  { name: "auto-resolution-countdown", width: 120, of: drawing({ index: 1, total: 3, unanswered: 3, question: "Choose an option.", options: threeChoices, other: false, countdown: "1m 00s" }) },
  { name: "footer-wrap", width: 52, of: drawing({ index: 1, total: 2, unanswered: 2, question: "Choose an option.", options: threeChoices, other: false, marked: 1 }) },
  { name: "hidden-options-footer", width: 80, of: drawing({ question: "What would you like to do next?", options: nextChoices, other: false, marked: 3, window: { start: 1, rows: 3 } }) },
  {
    name: "long-option-text",
    width: 120,
    of: drawing({
      question: "Choose one option.",
      options: [
        [
          "Job: running/completed/failed/expired; Run/Experiment: succeeded/failed/unknown (Recommended when triaging long-running background work and status transitions)",
          "Keep async job statuses for progress tracking and include enough context for debugging retries, stale workers, and unexpected expiration paths.",
        ],
        ["Add a short status model", "Simpler labels with less detail for quick rollouts."],
      ],
      other: false,
    }),
  },
  { name: "multi-question-first", width: 120, of: drawing({ index: 1, total: 2, unanswered: 2, question: "Choose an option.", options: threeChoices, other: false }) },
  { name: "options", width: 120, of: drawing({ question: "Choose an option.", options: threeChoices }) },
  { name: "scrolling-options", width: 120, of: drawing({ question: "What would you like to do next?", options: nextChoices, other: false, marked: 3 }) },
  { name: "tight-height", width: 120, of: drawing({ question: "Choose an option.", options: threeChoices, other: false }) },
  {
    name: "wrapped-options",
    width: 110,
    of: drawing({
      question: "Choose the next step for this task.",
      options: [
        ["Discuss a code change", "Walk through a plan, then implement it together with careful checks."],
        ["Run targeted tests", "Pick the most relevant crate and validate the current behavior first."],
        ["Review the diff", "Summarize the changes and highlight the most important risks and gaps."],
      ],
      other: false,
    }),
  },
];

/** A Codex picker: the title two cells in, two blank rows, the rows from the pane's edge, a blank row, the footer. */
export interface ListDrawing {
  readonly title: string;
  readonly options: readonly Choice[];
  readonly marked: number;
}

export const planList = (context: string | null = "4% used", marked = 0): ListDrawing => ({
  title: "Implement this plan?",
  options: [
    ["Yes, implement this plan", "Switch to Default and start coding"],
    ["Yes, clear context and implement", context === null ? "Fresh thread with this plan" : `Start a fresh thread (current context: ${context})`],
    ["No, stay in Plan mode", "Continue planning with the model"],
  ],
  marked,
});

export const permissionsList: ListDrawing = {
  title: "Update Model Permissions",
  options: [
    ["Ask for approval", "Read and edit workspace files and run commands, with approval required for internet access or edits outside the workspace"],
    ["Approve for me (current)", "Only ask for actions detected as potentially unsafe"],
    ["Full Access", "Use with caution: Codex can edit files outside this workspace and access the internet without approval"],
    ["Read Only", "Read workspace files, with approval required for edits or internet access"],
  ],
  marked: 1,
};

export function listFrame(of: ListDrawing, width: number): string[] {
  const names = of.options.map(([label], at) => `${at === of.marked ? "›" : " "} ${at + 1}. ${label}`);
  const column = Math.min(Math.max(...names.map((name) => name.length)) + 2, Math.floor((width * 7) / 10), width - 1);
  const list =
    width - column < 24
      ? names.flatMap((name) => wrap(name, width, 5))
      : names.flatMap((name, at) => wrap(of.options[at]![1], width - column).map((row, index) => (index === 0 ? name.padEnd(column) : " ".repeat(column)) + row));
  return [`  ${of.title}`, "", "", ...list, "", "  enter select · esc back"];
}

/** The recorded screen after the plan with its last list drawn again at `width`, the rows over it wrapped too. */
export function listScreen(of: ListDrawing, width: number): string {
  const recorded = CQ.afterAll.split("\n");
  const over = recorded.slice(0, recorded.indexOf("  Implement this plan?")).flatMap((row) => (row === "" ? [""] : wrap(row, width, 2)));
  return [...over, ...listFrame(of, width), ""].join("\n");
}
