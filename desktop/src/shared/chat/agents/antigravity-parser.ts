// Reads an Antigravity CLI (`agy`) conversation's transcript,
// `~/.gemini/antigravity-cli/brain/<conversation id>/.system_generated/logs/transcript_full.jsonl` (else, when the
// CLI wrote none, `transcript.jsonl` beside it: the same lines, with each string over about 4 KB cut around a
// `<truncated N bytes>` line and a `truncated_fields` key added; that key is not read, and a cut text is shown as
// the file holds it, never repaired).
//
// Antigravity is closed source. Its readers: SpecStory (specstoryai/getspecstory 7b72bbcf,
// specstory-cli/pkg/providers/antigravitycli: ANTIGRAVITY-FORMAT.md, a spec written from captures, and
// transcript_parser.go / agent_session.go, its parser), codeburn (getagentseal/codeburn bb952552,
// tests/fixtures/antigravity-cli-current/.../transcript.jsonl:1-2) and T3 Code (pingdotgg/t3code cd87cce9
// apps/server/src/provider/acp/AntigravityChildWork.ts:301-360, which lists a subagent's steps and pairs none).
//
// A step per line (ANTIGRAVITY-FORMAT.md:104-121): `{step_index, source, type, status, created_at, content?,
// thinking?, tool_calls?: [{name, args}]}`; in this file each argument's value is JSON text (:225-238;
// T3 Code AntigravityChildWork.ts:313-323). Read:
// - `USER_INPUT` from `USER_EXPLICIT` (:136, :240-259; agent_session.go:157-166): the user's message, the text inside
//   `<USER_REQUEST>`, else the content without its metadata blocks (agent_session.go:36-37, :460-468); one from
//   another source is replayed input, skipped (agent_session.go:189-193). It starts a turn (FORMAT.md:465-476).
// - `PLANNER_RESPONSE` (:140): its `content` as the agent's text (`thinking` is not shown), its `tool_calls` as
//   rows (:171-187); a reply with no call ends the turn. T3 Code's `error` (AntigravityChildWork.ts:306) stands
//   for the text when there is no content.
// - `CONVERSATION_HISTORY`, `SYSTEM_MESSAGE` and `CHECKPOINT` are scaffolding, skipped (:137-139, :261-269;
//   agent_session.go:184-187). T3 Code's `SYSTEM_MESSAGE` holding a `<USER_REQUEST>` is a subagent's launch
//   envelope (AntigravityChildWork.testkit.ts:53-60, sender = the parent's id), not this pane's root
//   conversation, and T3 Code drops it too (AntigravityChildWork.ts:337-341).
// - A tool's result, one of the eleven result types (:141-151): its call's output.
// Status (:158-169): `DONE`; `ERROR` (a failed tool step: the output is a failure); `RUNNING` (a command gone
// async: its call returned, the rest is in a task log Chat does not read, transcript_parser.go:59-64). `CANCELED`
// (agy 1.6.3, recorded 2026-12-23): your Esc ended the turn while the step ran; the step stays unrecognised (its cut
// text is not shown), and the first one after your message is the turn's stop (an interrupted notice). Any other
// status, any other type, a line that is not a step: unknown (the unrecognised note), never attached.
//
// Results carry no call id (:182-187). The result of a planner step's call is the step right after it
// (:182-184; the one gap, after the first result, is between a result and the next planner, :296-318);
// SpecStory pairs by the result's tool type, then the oldest call (agent_session.go:289-338). Here a planner's
// window is its next steps, one per call. A result finishes a call
// only when, across every planner window that admits it, exactly one waiting call takes its type (:189-199:
// `run_command` → RUN_COMMAND, …; a tool with no evidenced result type takes any of the eleven), and no later planner
// step lies between that call's planner and the result (a later planner ends an earlier one's window). Every step
// between the first admitting planner and the result must have been read, so a planner not read yet cannot hide
// there; until then the result waits. Otherwise it stands alone as its own row. File order can put a result before
// its planner (transcript_parser.go:253-259): such a result stands alone, and is kept, so that once the steps around
// it are read the same rule may finish the call it fits.
//
// What agy 1.5.13 writes (read live, 2026-11-20): the tools are `read_file {Path}`, `write_file {Path, Content,
// Append | Overwrite}`, `edit_file {Path, Target, Replacement}` and `run_command {CommandLine, WaitMsBeforeAsync,
// toolSummary}`, and every result is `GENERIC`. A planner's results follow it in call order, one step number per
// call: a planner with three calls at step 5 had its results at 6, 7 and 8. A declined or interrupted call has no
// result step at all, and its number is skipped (13 the planner, 14 never written, 15 the next user message).
// So a `GENERIC` result is placed by its slot: step `planner + 1 + n` is the result of the planner's call n, and only
// when the planner is the newest read before it, no other planner step lies between, every step between them was
// read and is a result (a missing step could be a planner not read yet, or a skipped call: the result then waits,
// and stands as its own row), and call n still waits. A typed result keeps the rule above.
// A call whose own slot was never written settles, as not finished, once the conversation moves on: the next user
// message, or a planner step past the call's window. A command's `GENERIC` result reads "Command exited with code N."
// then "Command output:" and the output.

import { agyAskToolName, readAgyAskCall } from "../../prompt/agy-ask-call";
import { firstLine, LineResult, messageFrom, otherToolName, type TranscriptLineResult } from "../claude-parser";
import { CodexRolloutParser } from "../codex-parser";
import { searchDetail, toolCall, toolOutput, type ChatToolCall, type ChatToolKind, type ChatToolOutput, type TranscriptEvent } from "../model";
import { asString, ChatDiffMaker, ChatJSON, isObject, objects, parseChatDate, type JSONObject } from "../tools";

/** Steps held to skip one read twice. */
const keptSteps = 2_048;
/** Planner steps whose calls wait for their results. */
const keptPlanners = 64;
/** Results read before their planner, kept for it. */
const keptEarly = 64;
/** Maximum open calls (and window step markers) carried from the last planner step across a join. */
export const keptAntigravitySeamCalls = 64;
/** Maximum leading standalone results (and step markers) kept in a piece's opening before it closes. */
export const keptAntigravitySeamOpening = 64;

/** The result step types (ANTIGRAVITY-FORMAT.md:141-151). */
const resultTypes = new Set([
  "RUN_COMMAND",
  "VIEW_FILE",
  "CODE_ACTION",
  "GREP_SEARCH",
  "LIST_DIRECTORY",
  "SEARCH_WEB",
  "READ_URL_CONTENT",
  "GENERATE_IMAGE",
  "INVOKE_SUBAGENT",
  "ASK_QUESTION",
  "GENERIC",
]);

/** Each tool's result type where a reader shows it (ANTIGRAVITY-FORMAT.md:141-151, :189-199). */
const resultTypeOfTool: Readonly<Record<string, string>> = {
  run_command: "RUN_COMMAND",
  view_file: "VIEW_FILE",
  write_to_file: "CODE_ACTION",
  replace_file_content: "CODE_ACTION",
  grep_search: "GREP_SEARCH",
  list_dir: "LIST_DIRECTORY",
  search_web: "SEARCH_WEB",
  read_url_content: "READ_URL_CONTENT",
  generate_image: "GENERATE_IMAGE",
  invoke_subagent: "INVOKE_SUBAGENT",
  ask_question: "ASK_QUESTION",
  list_permissions: "GENERIC",
};

const statuses = new Set(["DONE", "RUNNING", "ERROR"]);
const request = /<USER_REQUEST\b[^>]*>([\s\S]*?)<\/USER_REQUEST>/;
const metadataBlocks = /<ADDITIONAL_METADATA>[\s\S]*?<\/ADDITIONAL_METADATA>|<USER_SETTINGS_CHANGE>[\s\S]*?<\/USER_SETTINGS_CHANGE>|<SYSTEM_MESSAGE>[\s\S]*?<\/SYSTEM_MESSAGE>/g;
/** Filler agy appends to a result for the model (agent_session.go:366-377). */
const boilerplate = [
  "If relevant, proactively run terminal commands to execute this code for the USER. Don't ask for permission.",
  "Please note that the above snippet only shows the MODIFIED lines from the last change. It shows up to 3 lines of unchanged lines before and after the modified lines. The actual file contents may have many more lines not shown.",
  "Do not output the path of this image to show to the user since the user can already see it. However, you can embed this image in artifacts for the USER's review.",
  "The subagents will send you a message when they have completed their task or require guidance. There is no need to poll for their responses.",
  "You can use the view_file tool to read specific sections if needed.",
];

type WaitingCall = { readonly id: string; readonly name: string; readonly index: number };
type Planner = { readonly step: number; readonly calls: WaitingCall[]; readonly count: number };
type Result = {
  readonly step: number;
  readonly type: string;
  readonly output: ChatToolOutput;
  /** The cleaned text and whether the step failed, to shape a `GENERIC` result by the call it finishes. */
  readonly text: string;
  readonly failedStep: boolean;
  readonly time: number | null;
};
type Placement = { readonly planner: Planner; readonly call: WaitingCall };

export type AntigravityStepKind = "planner" | "result" | "other";

export interface AntigravitySeamStep {
  readonly step: number;
  readonly kind: AntigravityStepKind;
}

export interface AntigravitySeamClosing {
  readonly kind: "user" | "planner";
  readonly step: number;
  readonly time: number | null;
}

/**
 * Leading standalone results and step markers a parser read before its first `USER_INPUT` or
 * `PLANNER_RESPONSE` (plus that closing step, if any), to join against an earlier piece's open planner.
 */
export interface AntigravitySeamOpening {
  results: Result[];
  steps: AntigravitySeamStep[];
  closing: AntigravitySeamClosing | null;
  closed: boolean;
}

/** Bounded state the live parser adopts after a join so a later live result can finish an open call. */
export interface AntigravitySeamCarry {
  readonly planner: Planner | null;
  readonly windowSteps: readonly AntigravitySeamStep[];
  readonly matchedSteps: readonly number[];
}

export interface AntigravitySeamJoin {
  readonly finished: TranscriptEvent[];
  readonly duplicateItemIDs: string[];
  readonly opening: AntigravitySeamOpening;
  readonly carry: AntigravitySeamCarry | null;
}

export function emptyAntigravitySeamOpening(): AntigravitySeamOpening {
  return { results: [], steps: [], closing: null, closed: false };
}

export function copyAntigravitySeamOpening(opening: AntigravitySeamOpening): AntigravitySeamOpening {
  return {
    results: [...opening.results],
    steps: opening.steps.map((entry) => ({ ...entry })),
    closing: opening.closing === null ? null : { ...opening.closing },
    closed: opening.closed,
  };
}

export function forgetAntigravitySeamOpening(opening: AntigravitySeamOpening): void {
  opening.results = [];
  opening.steps = [];
  opening.closing = null;
  opening.closed = true;
}

/** The type every result of agy 1.5.13 carries, whatever its tool. */
const generic = "GENERIC";
/** What a call settled with no result says (its own slot never written: declined, or stopped). */
const noResultText = "No result: declined or interrupted before it finished.";

/** A tool's arguments, each value read from the JSON text the runtime writes (T3 Code's toolArguments). */
function decodedArguments(args: unknown): JSONObject {
  if (!isObject(args)) return {};
  const decoded: JSONObject = {};
  for (const [key, value] of Object.entries(args)) {
    if (typeof value !== "string") {
      decoded[key] = value;
      continue;
    }
    const parsed = ChatJSON.value(value);
    decoded[key] = parsed === undefined ? value : parsed;
  }
  return decoded;
}

/** A call takes a result of its own tool's type; a tool with no evidenced type takes any result type. */
function takes(name: string, type: string): boolean {
  const expected = resultTypeOfTool[name];
  return expected === undefined || expected === type;
}

/** The user's prompt: the `<USER_REQUEST>` text, else the content without its metadata blocks (agent_session.go:460-468). */
function promptText(content: string): string {
  const match = request.exec(content);
  if (match !== null) return (match[1] ?? "").trim();
  return content.replace(metadataBlocks, "").trim();
}

/** The common leading tabs of the non-blank lines, removed (agent_session.go:412-440). */
function withoutSharedTabs(lines: readonly string[]): string[] {
  let shared = -1;
  for (const line of lines) {
    if (line.trim().length === 0) continue;
    const tabs = line.length - line.replace(/^\t+/, "").length;
    if (shared === -1 || tabs < shared) shared = tabs;
  }
  if (shared <= 0) return [...lines];
  return lines.map((line) => (line.trim().length === 0 ? "" : line.slice(shared)));
}

/**
 * A result's text without its `Created At:` / `Completed At:` lines and agy's filler; a command's block loses
 * its shared indent (ANTIGRAVITY-FORMAT.md:271-294; agent_session.go:379-410).
 */
function cleanedResult(type: string, content: string): string {
  let text = content;
  for (const phrase of boilerplate) text = text.split(phrase).join("");
  let lines = text.split("\n").filter((line) => {
    const bare = line.replace(/^\t+/, "");
    return !bare.startsWith("Created At:") && !bare.startsWith("Completed At:");
  });
  if (type === "RUN_COMMAND") lines = withoutSharedTabs(lines);
  return lines.join("\n").replace(/\n{3,}/g, "\n\n").trim();
}

/** A command's exit from its result's text (ANTIGRAVITY-FORMAT.md:165-169, :271-294): failed with N, or 0. */
function exitCodeOf(text: string): number | null {
  const failed = /The command failed with exit code: (-?\d+)/.exec(text);
  if (failed !== null) return Number(failed[1]);
  return /The command completed successfully\./.test(text) ? 0 : null;
}

/** agy 1.5.13's command result: "Command exited with code N.", a blank line, "Command output:" and the output. */
const exitedLine = /^Command exited with code (-?\d+)\.?[ \t]*$/m;
const outputHeader = /^Command output:[ \t]*$/m;
/** agy 1.5.13's read result line before the file's numbered lines. */
const showingLines = /^Showing lines \d+-\d+ of \d+[ \t]*$/m;

/** A command's output: its exit code, and the text after agy's "Command output:" header (carriage returns off). */
function commandOutput(text: string, failedStep: boolean): ChatToolOutput {
  const exited = exitedLine.exec(text);
  const exitCode = exited !== null ? Number(exited[1]) : exitCodeOf(text);
  const header = outputHeader.exec(text);
  let shown = text;
  if (header !== null) shown = text.slice(header.index + header[0].length).replace(/^\n/, "");
  else if (exited !== null) shown = text.replace(exitedLine, "").trim();
  shown = shown.replace(/\r(?=\n|$)/g, "").replace(/\s+$/, "");
  return toolOutput(shown, { isError: failedStep || (exitCode !== null && exitCode !== 0), exitCode });
}

function resultOutput(type: string, text: string, failedStep: boolean): ChatToolOutput {
  if (type !== "RUN_COMMAND") return toolOutput(text, { isError: failedStep });
  const exitCode = exitCodeOf(text);
  return toolOutput(text, { isError: failedStep || (exitCode !== null && exitCode !== 0), exitCode });
}

/** A result for the call it finishes: a `GENERIC` one is shaped by that call's tool (a command's exit and output). */
function outputFor(name: string, result: Result): ChatToolOutput {
  if (result.type !== generic) return result.output;
  if (name === "run_command") return commandOutput(result.text, result.failedStep);
  // A read's "Showing lines 1-3 of 3" heads the numbered lines: not one of them.
  if (name === "read_file") return toolOutput(result.text.replace(showingLines, "").replace(/^\n+/, ""), { isError: result.failedStep });
  return result.output;
}

/**
 * A call's row by its tool (ANTIGRAVITY-FORMAT.md:189-223, the arguments seen; SpecStory markdown_tools.go:370-700,
 * the keys its renderers read): `view_file` and `list_dir` read their path, the three edit tools show their edit,
 * `run_command` its command line (the shell classifier's row), `grep_search` its query; the web tools their query or
 * address; `invoke_subagent` its first subagent's role; any other tool by its own name and its `toolSummary`.
 */
export function antigravityToolCall(id: string, name: string, args: JSONObject, time: number | null = null): ChatToolCall {
  const string = (...keys: string[]): string | null => {
    for (const key of keys) {
      const value = asString(args[key]);
      if (value !== null && value.length > 0) return value;
    }
    return null;
  };
  const summary = firstLine(string("toolSummary") ?? "");
  const make = (kind: ChatToolKind, target: string, detail: ChatToolCall["detail"] = { type: "none" }): ChatToolCall =>
    toolCall(id, kind, name, target, { detail, time });
  switch (name) {
    case "view_file":
      return make("read", string("AbsolutePath") ?? summary);
    // agy 1.5.13 (read live): `read_file {Path}`.
    case "read_file":
      return make("read", string("Path") ?? summary);
    // `write_file {Path, Content, Append | Overwrite}`: the content written (or appended), every line added.
    case "write_file": {
      const path = string("Path") ?? "";
      const content = asString(args.Content);
      return content === null ? make("edit", path || summary) : make("edit", path, { type: "diff", diff: ChatDiffMaker.written(content, path) });
    }
    // `edit_file {Path, Target, Replacement}`: the text replaced.
    case "edit_file": {
      const path = string("Path") ?? "";
      const old = asString(args.Target);
      const replacement = asString(args.Replacement);
      if (old === null || replacement === null) return make("edit", path || summary);
      const diff = old.length === 0 ? ChatDiffMaker.written(replacement, path) : ChatDiffMaker.replacement(old, replacement, path);
      return make("edit", path, { type: "diff", diff });
    }
    case "list_dir":
      return make("read", string("DirectoryPath") ?? summary);
    case "write_to_file": {
      const path = string("TargetFile") ?? "";
      const content = asString(args.CodeContent);
      return content === null ? make("edit", path || summary) : make("edit", path, { type: "diff", diff: ChatDiffMaker.written(content, path) });
    }
    case "replace_file_content": {
      const path = string("TargetFile") ?? "";
      const old = asString(args.TargetContent);
      const replacement = asString(args.ReplacementContent);
      if (old === null || replacement === null) return make("edit", path || summary);
      const diff = old.length === 0 ? ChatDiffMaker.written(replacement, path) : ChatDiffMaker.replacement(old, replacement, path);
      return make("edit", path, { type: "diff", diff });
    }
    case "multi_replace_file_content": {
      // SpecStory markdown_tools.go:485-520: `ReplacementChunks`, each `{TargetContent, ReplacementContent}`.
      const path = string("TargetFile") ?? "";
      const edits = (objects(args.ReplacementChunks) ?? []).flatMap((chunk) => {
        const old = asString(chunk.TargetContent);
        const replacement = asString(chunk.ReplacementContent);
        return old === null || replacement === null ? [] : [{ old, new: replacement }];
      });
      return edits.length === 0 ? make("edit", path || summary) : make("edit", path, { type: "diff", diff: ChatDiffMaker.replacements(edits, path) });
    }
    case "run_command": {
      const command = string("CommandLine");
      return command === null ? make("bash", summary) : CodexRolloutParser.commandCall(id, name, command, time);
    }
    case "grep_search": {
      const query = string("Query") ?? "";
      return make("search", query, { type: "search", search: searchDetail(query) });
    }
    // SpecStory markdown_tools.go:422-440: search_web's `query` (lowercase), read_url_content's `Url`.
    case "search_web":
      return make("web", string("query") ?? summary);
    case "read_url_content":
      return make("web", firstLine(string("Url") ?? summary));
    // markdown_tools.go:530-534: generate_image's `ImageName`, `Prompt`.
    case "generate_image":
      return make({ other: name }, string("ImageName") ?? firstLine(string("Prompt") ?? summary));
    // markdown_tools.go:584-602: invoke_subagent's `Subagents`, each with its `Role`.
    case "invoke_subagent": {
      const role = (objects(args.Subagents) ?? []).map((subagent) => asString(subagent.Role)).find((value) => value !== null && value.length > 0);
      return make("agent", firstLine(role ?? summary));
    }
    default:
      return make({ other: otherToolName(name) }, summary);
  }
}

export class AntigravityTranscriptParser {
  /** The transcript names no folder: Herdr's report for the pane binds it. */
  cwd: string | null = null;
  lineOffset: number | null = null;
  private steps = new Set<number>();
  /** The planner steps read (with or without calls): each ends the windows of the planners before it. */
  private plannerSteps = new Set<number>();
  /** The result steps read: a `GENERIC` result is placed only over its planner's other results. */
  private resultSteps = new Set<number>();
  private planners: Planner[] = [];
  private early: Result[] = [];
  /** Planner steps seen with `status: "RUNNING"` that may be updated by a later `RUNNING` or `DONE` line. */
  private runningPlanners = new Set<number>();
  /** The highest step index of any valid `PLANNER_RESPONSE` read (with or without calls). */
  private lastPlannerStep: number | null = null;
  private opening: AntigravitySeamOpening = emptyAntigravitySeamOpening();
  /** The highest step of your messages read (-1: none), and the one whose turn's stop was already told. */
  private lastUserStep = -1;
  private stoppedAfter: number | null = null;

  clone(): AntigravityTranscriptParser {
    const copy = new AntigravityTranscriptParser();
    copy.cwd = this.cwd;
    copy.lineOffset = this.lineOffset;
    copy.steps = new Set(this.steps);
    copy.plannerSteps = new Set(this.plannerSteps);
    copy.resultSteps = new Set(this.resultSteps);
    copy.planners = this.planners.map((planner) => ({ ...planner, calls: [...planner.calls] }));
    copy.early = [...this.early];
    copy.runningPlanners = new Set(this.runningPlanners);
    copy.lastPlannerStep = this.lastPlannerStep;
    copy.opening = copyAntigravitySeamOpening(this.opening);
    copy.lastUserStep = this.lastUserStep;
    copy.stoppedAfter = this.stoppedAfter;
    return copy;
  }

  /** Leading standalone results and step markers read before the first user or planner step (a copy). */
  get seamOpening(): AntigravitySeamOpening {
    return copyAntigravitySeamOpening(this.opening);
  }

  /** What is held starts later (a trim): its opening is no longer at the seam. */
  forgetOpening(): void {
    forgetAntigravitySeamOpening(this.opening);
  }

  /**
   * Joins `older` (the parser that read the lines just before a part) to that part's opening (`newer`).
   * Only the open calls of `older`'s last planner step are carried across the join (bounded by
   * `keptAntigravitySeamCalls`), and a standalone result from `newer` is merged into a carried call only
   * when it matches by the same slot/type rules `decide()` uses inside one piece.
   */
  static seam(older: AntigravityTranscriptParser, newer: AntigravitySeamOpening): AntigravitySeamJoin {
    const finished: TranscriptEvent[] = [];
    const duplicateItemIDs: string[] = [];
    const matchedSteps: number[] = [];
    const carried = older.carriedOpenPlanner();
    let carryPlanner: Planner | null = null;
    const carryWindowSteps: AntigravitySeamStep[] = [];

    if (carried !== null) {
      const planner = carried.planner;
      const stepKinds = new Map<number, AntigravityStepKind>();
      for (const entry of carried.windowSteps) stepKinds.set(entry.step, entry.kind);
      for (const entry of newer.steps) {
        if (!stepKinds.has(entry.step)) stepKinds.set(entry.step, entry.kind);
      }
      if (newer.closing?.kind === "planner" && !stepKinds.has(newer.closing.step)) {
        stepKinds.set(newer.closing.step, "planner");
      }

      const sortedResults = [...newer.results].sort((a, b) => a.step - b.step);
      for (const result of sortedResults) {
        if (older.steps.has(result.step)) continue;
        const matched = AntigravityTranscriptParser.matchCarried(older, planner, result, stepKinds);
        if (matched === null) continue;
        planner.calls.splice(planner.calls.indexOf(matched), 1);
        finished.push({ type: "toolFinished", id: matched.id, output: outputFor(matched.name, result), time: result.time });
        duplicateItemIDs.push(`agy-${result.step}`);
        matchedSteps.push(result.step);
      }

      if (planner.calls.length > 0 && newer.closing !== null) {
        const closes =
          newer.closing.kind === "user" ||
          (newer.closing.step > planner.step && newer.closing.step - planner.step > planner.count);
        if (closes) {
          const settled = planner.calls.filter((call) => !stepKinds.has(planner.step + 1 + call.index));
          for (const call of settled) {
            planner.calls.splice(planner.calls.indexOf(call), 1);
            finished.push({ type: "toolFinished", id: call.id, output: toolOutput(noResultText, { isError: true }), time: newer.closing.time });
          }
        }
      }

      if (planner.calls.length > 0 && !newer.closed) {
        carryPlanner = planner;
        carryWindowSteps.push({ step: planner.step, kind: "planner" });
        const maxOffset = Math.min(planner.count, keptAntigravitySeamCalls);
        for (let offset = 1; offset <= maxOffset; offset += 1) {
          const step = planner.step + offset;
          if (!Number.isSafeInteger(step)) break;
          const kind = stepKinds.get(step);
          if (kind !== undefined) carryWindowSteps.push({ step, kind });
        }
      }
    }

    const opening = copyAntigravitySeamOpening(older.opening);
    if (!opening.closed) {
      const seenSteps = new Set(opening.steps.map((entry) => entry.step));
      const seenResults = new Set(opening.results.map((entry) => entry.step));
      for (const entry of newer.steps) {
        if (opening.steps.length >= keptAntigravitySeamOpening) break;
        if (seenSteps.has(entry.step)) continue;
        seenSteps.add(entry.step);
        opening.steps.push({ ...entry });
      }
      for (const result of newer.results) {
        if (opening.results.length >= keptAntigravitySeamOpening) break;
        if (seenResults.has(result.step) || older.steps.has(result.step)) continue;
        seenResults.add(result.step);
        opening.results.push(result);
      }
      opening.closing = newer.closing === null ? null : { ...newer.closing };
      opening.closed = newer.closed;
    }

    const carry: AntigravitySeamCarry | null =
      carryPlanner !== null || matchedSteps.length > 0
        ? { planner: carryPlanner, windowSteps: carryWindowSteps, matchedSteps }
        : null;
    return { finished, duplicateItemIDs, opening, carry };
  }

  /** The parser reading on from the newest line adopts a seam joined before what it read. */
  adopt(carry: AntigravitySeamCarry | null, opening: AntigravitySeamOpening): void {
    const laterClosed = this.opening.closed;
    this.opening = copyAntigravitySeamOpening(opening);
    if (carry === null) return;
    if (carry.matchedSteps.length > 0) {
      const matched = new Set(carry.matchedSteps);
      this.early = this.early.filter((held) => !matched.has(held.step));
    }
    if (!laterClosed && carry.planner !== null) {
      for (const entry of carry.windowSteps) {
        if (!this.steps.has(entry.step)) {
          this.remember(entry.step, entry.kind === "other" ? null : entry.kind);
        }
      }
      if (!this.planners.some((held) => held.step === carry.planner!.step)) {
        const copied: Planner = {
          step: carry.planner.step,
          calls: carry.planner.calls.map((call) => ({ ...call })),
          count: carry.planner.count,
        };
        this.planners = [...this.planners.slice(-(keptPlanners - 1)), copied];
      }
      this.lastPlannerStep = this.lastPlannerStep === null ? carry.planner.step : Math.max(this.lastPlannerStep, carry.planner.step);
    }
  }

  parse(line: string): TranscriptLineResult {
    const step = ChatJSON.object(line);
    if (step === null) return LineResult.malformed();
    const index = ChatJSON.int(step.step_index);
    const type = asString(step.type);
    // A step number past the safe integers is not a step (its neighbours could not be told apart).
    if (index === null || !Number.isSafeInteger(index) || index < 0 || type === null || type.length === 0) return LineResult.unknown("(no step)");
    const status = step.status === undefined ? null : asString(step.status);
    if (status === "CANCELED") return { events: this.stopped(index), outcome: { kind: "unknown", type: `${type}:${status}` } };
    if (step.status !== undefined && (status === null || !statuses.has(status))) return LineResult.unknown(`${type}:${String(status ?? "?")}`);
    if (this.steps.has(index) && !(type === "PLANNER_RESPONSE" && this.runningPlanners.has(index))) return LineResult.skipped(type);
    const time = parseChatDate(asString(step.created_at));
    const content = asString(step.content);
    const thinking = asString(step.thinking);
    const error = asString(step.error);
    switch (type) {
      case "USER_INPUT": {
        this.remember(index);
        const source = asString(step.source);
        // A step read fills its place, so a result kept for the steps around it may now be decided.
        if (source !== null && source !== "USER_EXPLICIT") {
          this.noteOpeningStep(index, "other");
          return LineResult.of(this.settle(), `${type}:${source}`);
        }
        // The words the user typed first, then the uploads' paths the app appended to them come out, as in every reader.
        const message = messageFrom([promptText(content ?? "")], [], `agy-${index}`, time);
        if (message === null) {
          this.noteOpeningStep(index, "other");
          return LineResult.of(this.settle(), type);
        }
        this.closeOpening("user", index, time);
        this.lastUserStep = Math.max(this.lastUserStep, index);
        // The conversation moved on: a call whose own result step was never written settles before the message.
        const abandoned = this.planners.flatMap((planner) => this.unanswered(planner, time));
        this.planners = [];
        this.runningPlanners.clear();
        return LineResult.events([...abandoned, { type: "userMessage", message }]);
      }
      case "PLANNER_RESPONSE": {
        if (status !== null && status !== "DONE" && status !== "RUNNING") return LineResult.unknown(`${type}:${status}`);
        const isRunning = status === "RUNNING";
        const wasRunning = this.runningPlanners.has(index);
        if (isRunning) {
          this.runningPlanners.add(index);
          if (this.runningPlanners.size > keptPlanners) {
            const oldest = this.runningPlanners.values().next().value;
            if (oldest !== undefined) this.runningPlanners.delete(oldest);
          }
        } else {
          this.runningPlanners.delete(index);
          this.remember(index, "planner");
        }
        this.lastPlannerStep = this.lastPlannerStep === null ? index : Math.max(this.lastPlannerStep, index);
        this.closeOpening("planner", index, time);
        // A planner step past an earlier planner's window: that planner's calls whose result step was never written settle.
        const abandoned = this.planners.filter((planner) => index > planner.step + planner.count).flatMap((planner) => this.unanswered(planner, time));
        return LineResult.of(
          [...abandoned, ...this.planner(index, step, (thinking ?? "").trim(), (content ?? "").trim(), (error ?? "").trim(), time, isRunning, wasRunning), ...this.settle()],
          type,
        );
      }
      case "CONVERSATION_HISTORY":
      case "SYSTEM_MESSAGE":
        this.remember(index);
        this.noteOpeningStep(index, "other");
        return LineResult.of(this.settle(), type);
      case "CHECKPOINT": {
        this.remember(index);
        this.noteOpeningStep(index, "other");
        if (status !== null && status !== "DONE") return LineResult.of(this.settle(), type);
        return LineResult.events([{ type: "notice", notice: { id: `agy-${index}`, kind: "compacted", time }, endsTurn: false }, ...this.settle()]);
      }
      default: {
        if (!resultTypes.has(type)) return LineResult.unknown(type);
        this.remember(index, "result");
        this.noteOpeningStep(index, "result");
        const text = content !== null ? cleanedResult(type, content) : (error ?? "").trim();
        const failedStep = status === "ERROR" || (content === null && error !== null);
        const result: Result = { step: index, type, output: resultOutput(type, text, failedStep), text, failedStep, time };
        return LineResult.events([...this.result(result), ...this.settle(result)]);
      }
    }
  }

  /**
   * The turn's stop, once per turn however many of its steps were canceled. Its time is not known: a step's
   * `created_at` is when it began.
   */
  private stopped(index: number): TranscriptEvent[] {
    if (index < this.lastUserStep || this.stoppedAfter === this.lastUserStep) return [];
    this.stoppedAfter = this.lastUserStep;
    return [{ type: "notice", notice: { id: `agy-${index}/stop`, kind: "interrupted", time: null }, endsTurn: true }];
  }

  private planner(
    index: number,
    step: JSONObject,
    thinking: string,
    text: string,
    error: string,
    time: number | null,
    isRunning: boolean,
    wasRunning: boolean,
  ): TranscriptEvent[] {
    const events: TranscriptEvent[] = [];
    if (thinking.length > 0) {
      if (isRunning) {
        events.push({ type: "agentThinkingChunk", thinking: { id: `agy-${index}/thinking`, text: thinking, time, streaming: true }, replace: true });
      } else {
        events.push({ type: "agentThinking", thinking: { id: `agy-${index}/thinking`, text: thinking, time, finishedAt: time, streaming: false } });
      }
    }
    const shown = text.length > 0 ? text : error;
    if (shown.length > 0) {
      if (isRunning || wasRunning) {
        events.push({ type: "agentTextChunk", text: { id: `agy-${index}`, markdown: shown, time }, progress: false, replace: true });
      } else {
        events.push({ type: "agentText", text: { id: `agy-${index}`, markdown: shown, time } });
      }
    }
    const calls: WaitingCall[] = [];
    (objects(step.tool_calls) ?? []).forEach((call, number) => {
      const name = asString(call.name);
      if (name === null || name.length === 0) return;
      const id = `agy-${index}-${number}`;
      // Its questions whole, for the needs card; a step that says its fields were cut gives none.
      const asked = name === agyAskToolName ? readAgyAskCall(call.args, step.truncated_fields) : null;
      const started = antigravityToolCall(id, name, decodedArguments(call.args), time);
      events.push({ type: "toolStarted", call: asked === null ? started : { ...started, askQuestions: asked } });
      calls.push({ id, name, index: number });
    });
    if (calls.length === 0) {
      if (!isRunning && shown.length > 0) events.push({ type: "agentStopped", time });
      return events;
    }
    if (!isRunning) {
      // A result read before this step (transcript_parser.go:253-259) is decided by settle(), with the rest.
      const kept = this.planners.filter((planner) => planner.step !== index);
      this.planners = [...kept.slice(-(keptPlanners - 1)), { step: index, calls, count: calls.length }];
    }
    return events;
  }

  private result(result: Result): TranscriptEvent[] {
    const decision = this.decide(result);
    if (typeof decision === "object") return [this.finish(decision, result)];
    // No call fits it alone yet: its own row, finished; one the steps not read yet may still decide is kept for it.
    if (decision === "wait") {
      this.early = [...this.early.slice(-(keptEarly - 1)), result];
      if (!this.opening.closed && this.opening.results.length < keptAntigravitySeamOpening) {
        this.opening.results.push(result);
      }
    }
    const id = `agy-${result.step}`;
    // A `GENERIC` result names no tool: a plain "Tool result" row, its first line as the target.
    const call =
      result.type === generic
        ? toolCall(id, { other: "tool result" }, "Tool result", firstLine(result.text), { time: result.time })
        : toolCall(id, { other: otherToolName(result.type.toLowerCase()) }, result.type, "", { time: result.time });
    return [
      { type: "toolStarted", call },
      { type: "toolFinished", id, output: result.output, time: result.time },
    ];
  }

  /**
   * The planner's waiting calls whose own result step (`planner + 1 + n`) was never read, settled as not finished
   * (the conversation moved on past them), and taken from those waiting. A call whose step holds a result that did
   * not fit it stays as it is: that result may be its own.
   */
  private unanswered(planner: Planner, time: number | null): TranscriptEvent[] {
    const settled = planner.calls.filter((call) => !this.steps.has(planner.step + 1 + call.index));
    if (settled.length === 0) return [];
    for (const call of settled) planner.calls.splice(planner.calls.indexOf(call), 1);
    if (planner.calls.length === 0) this.planners = this.planners.filter((held) => held !== planner);
    return settled.map((call): TranscriptEvent => ({ type: "toolFinished", id: call.id, output: toolOutput(noResultText, { isError: true }), time }));
  }

  /**
   * The results kept for steps not read yet, decided again in step order now that another step is read
   * (`just`, the result this line read, was decided already): each finishes the call it alone fits, is dropped
   * when none or more than one can, or waits on.
   */
  private settle(just?: Result): TranscriptEvent[] {
    const events: TranscriptEvent[] = [];
    for (const result of [...this.early].sort((a, b) => a.step - b.step)) {
      if (result === just) continue;
      const decision = this.decide(result);
      if (decision === "wait") continue;
      this.early = this.early.filter((held) => held !== result);
      if (typeof decision === "object") events.push(this.finish(decision, result));
    }
    return events;
  }

  /**
   * The one waiting call this result finishes; "never" when no call or more
   * than one can, or a later planner step lies between the call's planner and it; "wait" when no planner read yet
   * admits it, or a step between the first planner that does and it is not read yet (it could be a planner).
   */
  private decide(result: Result): Placement | "never" | "wait" {
    if (result.type === generic) return this.decideBySlot(result);
    const admitting = this.planners.filter((planner) => result.step > planner.step && result.step <= planner.step + planner.count);
    if (admitting.length === 0) return "wait";
    const fits = admitting.flatMap((planner) => planner.calls.filter((call) => takes(call.name, result.type)).map((call) => ({ planner, call })));
    if (fits.length > 1) return "never";
    const first = Math.min(...admitting.map((planner) => planner.step));
    for (let index = first + 1; index < result.step; index += 1) if (!this.steps.has(index)) return "wait";
    if (fits.length === 0) return "never";
    const only = fits[0]!;
    for (let index = only.planner.step + 1; index < result.step; index += 1) if (this.plannerSteps.has(index)) return "never";
    return only;
  }

  /**
   * A `GENERIC` result by its slot: the newest planner read before it, with no planner step between, every step
   * between read and each a result, and the call at its place in that planner's list still waiting. "wait" while a
   * step between is not read (a planner could be there); "never" otherwise. Never a walk over the step numbers
   * between the two (a far step number would make it endless): the slot is checked against the planner's window
   * first, and the steps between are counted on the kept sets (at most keptSteps entries).
   */
  private decideBySlot(result: Result): Placement | "never" | "wait" {
    let planner: Planner | null = null;
    for (const held of this.planners) if (held.step < result.step && (planner === null || held.step > planner.step)) planner = held;
    if (planner === null) return "wait";
    const from = planner.step;
    const between = (index: number): boolean => index > from && index < result.step;
    for (const index of this.plannerSteps) if (between(index)) return "never";
    let read = 0;
    for (const index of this.steps) if (between(index)) read += 1;
    if (read < result.step - from - 1) return "wait";
    const slot = result.step - from - 1;
    if (slot >= planner.count) return "never";
    for (const index of this.steps) if (between(index) && !this.resultSteps.has(index)) return "never";
    const call = planner.calls.find((waiting) => waiting.index === slot);
    return call === undefined ? "never" : { planner, call };
  }

  /** Takes the call from those waiting and finishes it with the result. */
  private finish({ planner, call }: Placement, result: Result): TranscriptEvent {
    planner.calls.splice(planner.calls.indexOf(call), 1);
    if (planner.calls.length === 0) this.planners = this.planners.filter((held) => held !== planner);
    if (this.opening.results.length > 0) this.opening.results = this.opening.results.filter((held) => held.step !== result.step);
    return { type: "toolFinished", id: call.id, output: outputFor(call.name, result), time: result.time };
  }

  private noteOpeningStep(step: number, kind: "result" | "other"): void {
    if (this.opening.closed || this.opening.steps.length >= keptAntigravitySeamOpening) return;
    if (this.opening.steps.some((entry) => entry.step === step)) return;
    this.opening.steps.push({ step, kind });
  }

  private closeOpening(kind: "user" | "planner", step: number, time: number | null): void {
    if (this.opening.closed) return;
    this.opening.closing = { kind, step, time };
    this.opening.closed = true;
  }

  /** The open calls of the last planner step read (when no later planner or user step closed it), bounded. */
  private carriedOpenPlanner(): { planner: Planner; windowSteps: AntigravitySeamStep[] } | null {
    if (this.lastPlannerStep === null) return null;
    const latest = this.planners.find((held) => held.step === this.lastPlannerStep);
    if (latest === undefined || latest.calls.length === 0) return null;
    const calls = latest.calls.slice(0, keptAntigravitySeamCalls).map((call) => ({ ...call }));
    const planner: Planner = { step: latest.step, calls, count: latest.count };
    const windowSteps: AntigravitySeamStep[] = [{ step: latest.step, kind: "planner" }];
    const maxOffset = Math.min(latest.count, keptAntigravitySeamCalls);
    for (let offset = 1; offset <= maxOffset; offset += 1) {
      const step = latest.step + offset;
      if (!Number.isSafeInteger(step)) break;
      if (!this.steps.has(step)) continue;
      const kind: AntigravityStepKind = this.plannerSteps.has(step) ? "planner" : this.resultSteps.has(step) ? "result" : "other";
      windowSteps.push({ step, kind });
    }
    return { planner, windowSteps };
  }

  /** Matches one leading result from a later piece against `older`'s carried last planner using the single-piece rules. */
  private static matchCarried(
    older: AntigravityTranscriptParser,
    planner: Planner,
    result: Result,
    stepKinds: ReadonlyMap<number, AntigravityStepKind>,
  ): WaitingCall | null {
    if (result.step <= planner.step) return null;
    const delta = result.step - planner.step;
    if (delta > planner.count || delta > keptAntigravitySeamCalls) return null;
    if (result.type === generic) {
      const slot = delta - 1;
      for (let offset = 1; offset < delta; offset += 1) {
        if (stepKinds.get(planner.step + offset) !== "result") return null;
      }
      return planner.calls.find((waiting) => waiting.index === slot) ?? null;
    }
    const fits = planner.calls.filter((call) => takes(call.name, result.type));
    if (fits.length !== 1) return null;
    for (const other of older.planners) {
      if (other.step === planner.step) continue;
      if (result.step > other.step && result.step - other.step <= other.count) {
        if (other.calls.some((call) => takes(call.name, result.type))) return null;
        if (other.step < planner.step && planner.step - other.step <= keptSteps) {
          for (let step = other.step + 1; step < planner.step; step += 1) {
            if (!older.steps.has(step)) return null;
          }
        }
      }
    }
    for (let offset = 1; offset < delta; offset += 1) {
      const kind = stepKinds.get(planner.step + offset);
      if (kind === undefined || kind === "planner") return null;
    }
    return fits[0]!;
  }

  private remember(index: number, kind: "planner" | "result" | null = null): void {
    if (this.steps.size >= keptSteps) {
      const oldest = this.steps.values().next().value;
      if (oldest !== undefined) {
        this.steps.delete(oldest);
        this.plannerSteps.delete(oldest);
        this.resultSteps.delete(oldest);
      }
    }
    this.steps.add(index);
    if (kind === "planner") this.plannerSteps.add(index);
    if (kind === "result") this.resultSteps.add(index);
  }
}
