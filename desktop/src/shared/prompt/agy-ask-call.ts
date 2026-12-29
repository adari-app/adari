// A whole call of Antigravity CLI's `ask_question` tool, as the CLI wrote it in its transcript (the Swift twin is
// AntigravityAskCall in Sources/HerdrKit/AntigravityAskQuestion.swift). The card asks these questions when the dialog
// on screen agrees with them (agy-ask.ts `agyAskAgrees`). Its own file, so the transcript reader needs no screen
// reader. Kept in memory only: the launch cache never writes it to disk.

import type { ChatToolCall } from "../chat/model";
import { ChatJSON, isObject } from "../chat/tools";

export interface AgyAskCallQuestion {
  readonly question: string;
  readonly options: readonly string[];
  /** Tick boxes: any number of options may be picked. */
  readonly isMulti: boolean;
}

export interface AgyAskCall {
  readonly questions: readonly AgyAskCallQuestion[];
}

export const agyAskToolName = "ask_question";
/** More questions or options than these is not a dialog this reads. */
export const agyAskMaxQuestions = 20;
export const agyAskMaxOptions = 99;

const hasWords = (text: unknown): text is string => typeof text === "string" && text.trim() !== "";

/**
 * The call from a planner step's `args` for `ask_question`; null when any part is missing, not of its kind, or cut.
 * `transcript.jsonl` holds `questions` as a JSON string cut at about 2,000 characters and names the step in
 * `truncated_fields`: a cut one is never used, whole or repaired. A string that is whole JSON is read.
 */
export function readAgyAskCall(args: unknown, truncatedFields: unknown): AgyAskCall | null {
  if (Array.isArray(truncatedFields) && truncatedFields.length > 0) return null;
  if (!isObject(args)) return null;
  const raw: unknown = args["questions"];
  const items: unknown = typeof raw === "string" ? ChatJSON.value(raw) : raw;
  if (!Array.isArray(items) || items.length < 1 || items.length > agyAskMaxQuestions) return null;
  const questions: AgyAskCallQuestion[] = [];
  for (const item of items as unknown[]) {
    if (!isObject(item)) return null;
    const question: unknown = item["question"];
    const options: unknown = item["options"];
    if (!hasWords(question) || !Array.isArray(options) || options.length === 0 || !options.every(hasWords)) return null;
    questions.push({ question, options: [...options], isMulti: item["is_multi_select"] === true });
  }
  return { questions };
}

/** The call still waiting for its answer among Chat's running calls (subject.ts `pendingToolCalls`): the newest one. */
export function pendingAgyAskCall(pending: readonly ChatToolCall[] | null | undefined): AgyAskCall | null {
  return pending?.findLast((call) => call.toolName === agyAskToolName)?.askQuestions ?? null;
}
