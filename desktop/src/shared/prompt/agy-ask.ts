// Antigravity CLI's own questions (its `ask_question` tool), read live on CLI 1.6.2 (Tests/Fixtures/agy-ask). One to
// several questions, each a single choice or tick boxes, always with a last "Write-in..." row:
//
//     Question
//     ───────────────────────────────────────────────────────
//
//     Question 2/3: Which core features do you want to
//     include in the initial version?
//
//     > 1. [x] Day-by-day itinerary builder ...
//     lets users organize activities ...
//       2. [ ] Interactive map and place pins ...
//       ↓ 4 more
//
//       ↑/↓ Navigate · ← Back · → Next · space Toggle · enter
//     esc to cancel              ⚑ 1 needs you · alt+[ agents
//
// The Swift twin is Sources/HerdrKit/AntigravityAskQuestion.swift, with the card's form from
// App/CompanionAgyAskCard.swift. Nothing here sends anything. The dialog is known by its own title over a rule and its
// "Question N/M:" row, never by its hint alone: other pickers (/model) say "enter Select" too and stay refused.
//
// matcher.ts and this file use each other's functions, never while they load.

import { agyAskMaxOptions, agyAskMaxQuestions, type AgyAskCall } from "./agy-ask-call";
import { agyAskFooterAnchor, agyNavigatePrefix, collapse, drawnRows, fingerprintRules, lastWords, trimWhitespace, type PromptMatch } from "./matcher";

/**
 * `none`: a single choice not picked, or the write-in row. `off`: `[ ]`. `on`: `[x]`. `picked`: `✓`, the answer of a
 * single choice gone back to.
 */
export type AgyAskTick = "none" | "off" | "on" | "picked";

export interface AgyAskOption {
  readonly number: number;
  /** Its words row by row, the marker, the number and the tick off. */
  readonly rows: readonly string[];
  readonly isMarked: boolean;
  readonly tick: AgyAskTick;
  /** The last row, "Write-in...". */
  readonly isWriteIn: boolean;
}

/** The dialog as one read of the screen shows it. */
export interface AgyAskDialog {
  /** "Question N/M". */
  readonly number: number;
  readonly total: number;
  readonly questionRows: readonly string[];
  /** The options drawn, in order, the write-in row among them when it shows. */
  readonly options: readonly AgyAskOption[];
  /** The options hidden above and below ("↑ N more", "↓ N more"). */
  readonly above: number;
  readonly below: number;
  /** The hint row, collapsed and lowercased (a narrow pane cuts its end off). */
  readonly hint: string;
}

const joined = (rows: readonly string[]): string => collapse(rows.join(" "));
export const agyAskQuestionText = (dialog: AgyAskDialog): string => joined(dialog.questionRows);
export const agyAskLabel = (option: AgyAskOption): string => joined(option.rows);
export const agyAskIsLast = (dialog: AgyAskDialog): boolean => dialog.number === dialog.total;
/** Every option of the question, the write-in row included. */
export const agyAskOptionCount = (dialog: AgyAskDialog): number => dialog.above + dialog.options.length + dialog.below;
/** The number the `>` marker is on. */
export const agyAskMarker = (dialog: AgyAskDialog): number => dialog.options.find((option) => option.isMarked)?.number ?? 0;
export const agyAskOption = (dialog: AgyAskDialog, number: number): AgyAskOption | null => dialog.options.find((option) => option.number === number) ?? null;
/** It is part of the answer now. */
export const agyAskPicked = (option: AgyAskOption): boolean => option.tick === "on" || option.tick === "picked";
/** Tick boxes (true), a single choice (false); null while only the write-in row is drawn. */
export function agyAskIsMulti(dialog: AgyAskDialog): boolean | null {
  const first = dialog.options.find((option) => !option.isWriteIn);
  return first === undefined ? null : first.tick === "on" || first.tick === "off";
}
/** Every option is drawn, the write-in row the last. */
export const agyAskIsWhole = (dialog: AgyAskDialog): boolean =>
  dialog.above === 0 && dialog.below === 0 && dialog.options.length >= 2 && dialog.options.at(-1)!.isWriteIn;

/** The dialog's title row, over its rule. */
const dialogTitle = "Question";
const writeIn: ReadonlySet<string> = new Set(["Write-in...", "Write-in\u2026"]);
const rulePattern = /^─{4,}$/u;
const placePattern = /^Question (\d{1,4})\/(\d{1,4}): (.*)$/u;
const optionPattern = /^([> ]) (\d{1,2})\. (\S.*)$/u;
const morePattern = /^([↑↓]) (\d{1,4}) more$/u;

const isRule = (row: string): boolean => rulePattern.test(trimWhitespace(row));
const isBlank = (row: string | undefined): boolean => row === undefined || trimWhitespace(row) === "";

/** The hint's parts after "↑/↓ navigate"; null for a row that does not start so. */
function hintParts(hint: string): string[] | null {
  const parts = hint.split(" \u00b7 ");
  return parts[0] === agyNavigatePrefix ? parts.slice(1) : null;
}

/**
 * A hint only this dialog draws: moving between questions, ticking, or submitting them all. Used for a pane's mark and
 * for a taller read, never to answer: that takes the title and the "Question N/M:" row.
 */
export function isAgyAskOwnHint(hint: string): boolean {
  return hintParts(hint)?.some((part) => part === "\u2190 back" || part === "\u2192 next" || part === "space toggle" || part === "enter submit all") ?? false;
}

/**
 * Whether the hint fits the question's place and kind. A narrow pane cuts its end, so what is missing says nothing;
 * what is there must not say otherwise.
 */
function hintFits(parts: readonly string[], number: number, total: number, isMulti: boolean | null): boolean {
  const last = number === total;
  if (last && parts.includes("\u2192 next")) return false;
  if (!last && parts.includes("enter submit all")) return false;
  if (last && total > 1 && parts.includes("enter select")) return false;
  if (number === 1 && parts.includes("\u2190 back")) return false;
  return !(isMulti === false && parts.includes("space toggle"));
}

/** The nearest rule at or above `end`, with the dialog's title right over it (the read's first row, or under a blank one); null otherwise. */
function titleRule(rows: readonly string[], end: number): number | null {
  for (let at = end; at >= 1; at -= 1) {
    if (isRule(rows[at]!)) return rows[at - 1] === dialogTitle && isBlank(rows[at - 2]) ? at : null;
  }
  return null;
}

/** "Question N/M: <words>". */
function place(row: string): { readonly number: number; readonly total: number; readonly text: string } | null {
  const found = placePattern.exec(row);
  if (found === null) return null;
  const number = Number(found[1]);
  const total = Number(found[2]);
  return total >= 1 && total <= agyAskMaxQuestions && number >= 1 && number <= total ? { number, total, text: found[3]! } : null;
}

/** "> 1. text" or "  1. text". */
function optionStart(row: string): { readonly marked: boolean; readonly number: number; readonly text: string } | null {
  const found = optionPattern.exec(row);
  return found === null || Number(found[2]) === 0 ? null : { marked: found[1] === ">", number: Number(found[2]), text: found[3]! };
}

/** "  ↓ 4 more": how many options are hidden that way; 0 for any other row. */
function moreCount(row: string | undefined, arrow: "↑" | "↓"): number {
  const found = row === undefined || !row.startsWith("  ") ? null : morePattern.exec(trimWhitespace(row));
  return found !== null && found[1] === arrow ? Number(found[2]) : 0;
}

const ticks: readonly (readonly [string, AgyAskTick])[] = [
  ["[ ] ", "off"],
  ["[x] ", "on"],
  ["\u2713 ", "picked"],
];

/**
 * The options block: maybe "↑ N more", then numbered options one after the other with exactly one marked, a wrapped
 * row at column 0, then maybe "↓ N more".
 */
function readOptions(block: readonly string[]): Pick<AgyAskDialog, "options" | "above" | "below"> | null {
  const above = moreCount(block[0], "↑");
  const below = moreCount(block.at(-1), "↓");
  const drawn: { readonly number: number; readonly marked: boolean; readonly rows: string[] }[] = [];
  for (const row of block.slice(above > 0 ? 1 : 0, below > 0 ? -1 : undefined)) {
    const start = optionStart(row);
    if (start !== null) {
      drawn.push({ number: start.number, marked: start.marked, rows: [start.text] });
      continue;
    }
    // A row of an option's words; one before the first option belongs to nothing drawn.
    if (drawn.length === 0) return null;
    drawn.at(-1)!.rows.push(row);
  }
  const count = above + drawn.length + below;
  if (drawn.length === 0 || count > agyAskMaxOptions || count < 2) return null;
  if (drawn.some((item, at) => item.number !== above + at + 1) || drawn.filter((item) => item.marked).length !== 1) return null;
  const options = drawn.map((item, at): AgyAskOption => {
    const isWriteIn = below === 0 && at === drawn.length - 1 && item.rows.length === 1 && writeIn.has(trimWhitespace(item.rows[0]!));
    const mark = isWriteIn ? undefined : ticks.find(([sign]) => item.rows[0]!.startsWith(sign));
    const rows = mark === undefined ? item.rows : [item.rows[0]!.slice(mark[0].length), ...item.rows.slice(1)];
    return { number: item.number, rows: rows.map(collapse), isMarked: item.marked, tick: mark?.[1] ?? "none", isWriteIn };
  });
  // Boxes on every option or on none; at most one answer of a single choice.
  const real = options.filter((option) => !option.isWriteIn);
  const boxes = real.filter((option) => option.tick === "on" || option.tick === "off").length;
  if ((boxes !== 0 && boxes !== real.length) || real.filter((option) => option.tick === "picked").length > 1) return null;
  return { options, above, below };
}

/** The dialog at the screen's end, or null: any part of it missing, out of order or not as sampled is no dialog. */
export function agyAskDialog(text: string): AgyAskDialog | null {
  const rows = drawnRows(text);
  const anchor = agyAskFooterAnchor(rows);
  const hint = anchor === null || !anchor.hasCancelPrefix ? null : hintParts(anchor.footer);
  if (anchor === null || hint === null) return null;
  const end = lastWords(rows, anchor.footerRow - 1);
  if (end < 0 || end >= anchor.footerRow - 1) return null;
  const rule = titleRule(rows, end);
  if (rule === null) return null;
  // The options: the last block of rows with words.
  let start = end;
  while (start - 1 > rule && !isBlank(rows[start - 1])) start -= 1;
  // The question: everything between the rule and that block, a blank row between the two.
  const asked = rows.slice(rule + 1, start);
  const first = asked.findIndex((row) => !isBlank(row));
  if (first < 0 || !isBlank(asked.at(-1))) return null;
  const head = place(asked[first]!);
  const list = readOptions(rows.slice(start, end + 1));
  if (head === null || list === null) return null;
  const questionRows = [head.text, ...asked.slice(first + 1)].map(collapse).filter((row) => row !== "");
  if (questionRows.length === 0) return null;
  const read: AgyAskDialog = { number: head.number, total: head.total, questionRows, ...list, hint: anchor.footer };
  return hintFits(hint, read.number, read.total, agyAskIsMulti(read)) ? read : null;
}

/** The end of this dialog with its title above the read (a pane taller than the first read): read again taller. */
export function agyAskDialogCut(rows: readonly string[]): boolean {
  const anchor = agyAskFooterAnchor(rows);
  return anchor !== null && anchor.hasCancelPrefix && isAgyAskOwnHint(anchor.footer) && !rows.slice(0, anchor.footerRow).some(isRule);
}

/**
 * Whether any part of the dialog `shown` is still on `text`: its title, a "Question N/M:" row, or one of its options by
 * number and first words. A screen partly drawn again may have lost the dialog's last rows and still show these.
 * `before` is the read right before the key: what stood above the dialog then (the agent's own words may list the same
 * choices) is not counted.
 */
export function agyAskPartLeft(text: string, shown: AgyAskDialog, before: string): boolean {
  const old = drawnRows(before);
  const rule = titleRule(old, lastWords(old, old.length - 1));
  const above = new Set(rule === null ? [] : old.slice(0, rule - 1));
  return drawnRows(text).some((row) => {
    if (above.has(row)) return false;
    if (row === dialogTitle || place(row) !== null) return true;
    const start = optionStart(row);
    const option = start === null ? null : agyAskOption(shown, start.number);
    if (start === null || option === null) return false;
    const mark = ticks.find(([sign]) => start.text.startsWith(sign));
    return agyAskLabel(option).startsWith(collapse(mark === undefined ? start.text : start.text.slice(mark[0].length)));
  });
}

// MARK: the same question

/**
 * Whether the drawn rows are `text`: white space collapsed, and a row's end either a space of the text or a cut inside
 * a word too long for the row.
 */
export function agyAskSameText(text: string, rows: readonly string[]): boolean {
  const want = collapse(text);
  let at = 0;
  for (const row of rows) {
    const piece = collapse(row);
    if (piece === "") continue;
    if (at > 0 && want[at] === " ") at += 1;
    if (!want.startsWith(piece, at)) return false;
    at += piece.length;
  }
  return at > 0 && at === want.length;
}

/**
 * Whether `dialog` shows one of `call`'s questions: as many questions, the same words, as many options, every drawn
 * option the call's own at that number, the same kind.
 */
export function agyAskAgrees(dialog: AgyAskDialog, call: AgyAskCall): boolean {
  const asked = call.questions[dialog.number - 1];
  if (asked === undefined || dialog.total !== call.questions.length) return false;
  if (!agyAskSameText(asked.question, dialog.questionRows) || agyAskOptionCount(dialog) !== asked.options.length + 1) return false;
  const isMulti = agyAskIsMulti(dialog);
  if (isMulti !== null && isMulti !== asked.isMulti) return false;
  return dialog.options.every((option) =>
    option.number === asked.options.length + 1 ? option.isWriteIn : !option.isWriteIn && agyAskSameText(asked.options[option.number - 1]!, option.rows),
  );
}

/** Whether `now` still shows the question `before` showed (its marker, ticks and scroll aside); `before` whole. */
export function agyAskSameQuestion(before: AgyAskDialog, now: AgyAskDialog): boolean {
  if (now.number !== before.number || now.total !== before.total || agyAskOptionCount(now) !== agyAskOptionCount(before)) return false;
  if (!agyAskSameText(agyAskQuestionText(before), now.questionRows)) return false;
  const was = agyAskIsMulti(before);
  const is = agyAskIsMulti(now);
  if (was !== null && is !== null && was !== is) return false;
  return now.options.every((option) => {
    const old = agyAskOption(before, option.number);
    return old !== null && old.isWriteIn === option.isWriteIn && (option.isWriteIn || agyAskSameText(agyAskLabel(old), option.rows));
  });
}

/**
 * The dialog as the card's match. It has no options: every general way to answer a card (a digit, Return, the sidebar's
 * approve) sends an option's own keys, and no single key answers this dialog. Only its own card does.
 */
export function agyAskMatch(dialog: AgyAskDialog, paneID: string): PromptMatch {
  const question = agyAskQuestionText(dialog);
  return {
    kind: "agyQuestions",
    question,
    options: [],
    context: null,
    fingerprint: { rules: fingerprintRules, paneID, question, body: [`Question ${dialog.number}/${dialog.total}`], options: dialog.options.map(agyAskLabel) },
  };
}

// MARK: what the card asks

/** Every question of the call on file, or the one question the screen showed whole (the others are not known). */
export type AgyAskSource = { readonly type: "call"; readonly call: AgyAskCall } | { readonly type: "screen"; readonly dialog: AgyAskDialog };

export interface AgyAskFormOption {
  readonly number: number;
  readonly title: string;
  /** What follows the first dash (U+2014, a space on each side) of the CLI's own text, drawn under the title; null without one. */
  readonly detail: string | null;
}

export interface AgyAskPage {
  readonly number: number;
  readonly question: string;
  readonly options: readonly AgyAskFormOption[];
  readonly isMulti: boolean;
}

export interface AgyAskForm {
  readonly source: AgyAskSource;
  readonly pages: readonly AgyAskPage[];
  /** The dialog's questions, the ones not on the card counted. */
  readonly total: number;
}

const dash = " \u2014 ";

function formOptions(texts: readonly string[]): AgyAskFormOption[] {
  return texts.map((text, at) => {
    const cut = text.indexOf(dash);
    if (cut <= 0 || cut + dash.length >= text.length) return { number: at + 1, title: text, detail: null };
    return { number: at + 1, title: text.slice(0, cut), detail: text.slice(cut + dash.length) };
  });
}

/**
 * The card for the dialog on the screen: the call's questions when the screen agrees with it, the screen's own question
 * when it is all on show; null otherwise. A call that differs from the screen is never used.
 */
export function agyAskForm(dialog: AgyAskDialog, call: AgyAskCall | null): AgyAskForm | null {
  if (call !== null && agyAskAgrees(dialog, call)) {
    const pages = call.questions.map(
      (asked, at): AgyAskPage => ({ number: at + 1, question: asked.question, options: formOptions(asked.options), isMulti: asked.isMulti }),
    );
    return { source: { type: "call", call }, pages, total: dialog.total };
  }
  const isMulti = agyAskIsMulti(dialog);
  if (!agyAskIsWhole(dialog) || isMulti === null) return null;
  const labels = dialog.options.filter((option) => !option.isWriteIn).map(agyAskLabel);
  const page: AgyAskPage = { number: dialog.number, question: agyAskQuestionText(dialog), options: formOptions(labels), isMulti };
  return { source: { type: "screen", dialog }, pages: [page], total: dialog.total };
}

/** The same questions (the marker, the ticks and which question the screen shows aside). */
export function agyAskSameForm(a: AgyAskForm, b: AgyAskForm): boolean {
  return a.total === b.total && JSON.stringify(a.pages) === JSON.stringify(b.pages);
}

/** Whether the last page is the picks with Submit (more than one question), not the one question itself. */
export const agyAskHasReview = (form: AgyAskForm): boolean => form.pages.length > 1;
/** One question with one choice: the pick itself is the answer, with no Submit. */
export const agyAskPickSends = (form: AgyAskForm): boolean => form.pages.length === 1 && !form.pages[0]!.isMulti;
/** The answer to a screen's question that is not the dialog's last answers that one; the CLI then shows the next. */
export const agyAskMovesOn = (form: AgyAskForm): boolean => form.source.type === "screen" && !agyAskIsLast(form.source.dialog);
/** What answering a screen's own question of several does, said before the click; null where it is the only one. */
export function agyAskFlowLine(form: AgyAskForm): string | null {
  if (agyAskMovesOn(form)) return "The next question shows after you answer this one.";
  return form.total > 1 && agyAskPickSends(form) ? `Your pick sends all ${form.total} answers.` : null;
}

// MARK: what was picked

/** What was picked for one question: option numbers. */
export interface AgyAskPick {
  readonly question: number;
  readonly options: readonly number[];
}

/** What the person picked, for the questions the card showed them. */
export interface AgyAskPlan {
  readonly source: AgyAskSource;
  readonly picks: ReadonlyMap<number, ReadonlySet<number>>;
}

/**
 * Null unless every question the source holds has an answer it can take: options of its own, exactly one for a single
 * choice, at least one for tick boxes.
 */
export function agyAskPlan(source: AgyAskSource, picks: readonly AgyAskPick[]): AgyAskPlan | null {
  const asked: { readonly number: number; readonly options: number; readonly isMulti: boolean }[] = [];
  if (source.type === "call") {
    source.call.questions.forEach((question, at) => asked.push({ number: at + 1, options: question.options.length, isMulti: question.isMulti }));
  } else {
    const isMulti = agyAskIsMulti(source.dialog);
    if (!agyAskIsWhole(source.dialog) || isMulti === null) return null;
    asked.push({ number: source.dialog.number, options: agyAskOptionCount(source.dialog) - 1, isMulti });
  }
  const chosen = new Map(picks.map((pick): [number, ReadonlySet<number>] => [pick.question, new Set(pick.options)]));
  if (picks.length !== asked.length || chosen.size !== asked.length) return null;
  const fits = asked.every(({ number, options, isMulti }) => {
    const picked = chosen.get(number);
    if (picked === undefined || picked.size === 0 || (!isMulti && picked.size !== 1)) return false;
    return [...picked].every((option) => Number.isInteger(option) && option >= 1 && option <= options);
  });
  return fits ? { source, picks: chosen } : null;
}

/**
 * Whether `dialog` is a screen `plan` expects. A question the plan does not know (the screen's plan, going back over
 * the earlier ones) is told by its place alone and never answered.
 */
export function agyAskExpects(plan: AgyAskPlan, dialog: AgyAskDialog): boolean {
  if (plan.source.type === "call") return agyAskAgrees(dialog, plan.source.call);
  const shown = plan.source.dialog;
  return dialog.number === shown.number ? agyAskSameQuestion(shown, dialog) : dialog.total === shown.total;
}
