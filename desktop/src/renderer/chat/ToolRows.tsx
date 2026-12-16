// Tool rows, quiet as T3 Code's (muted ink, normal weight, a chevron that
// turns 90° as the row opens), drawn by chat.css's
// `.tr`, `.tg`, `.tblock` and `.dcard`: one line per call (what, on what, its result), opening to the
// diff, the command and its last lines, the files found, or the plan. A
// finished turn's calls fold into one "Ran 3 commands" line that opens. Every
// tool call row (including failed calls and slash command rows) starts
// collapsed by default and opens on click. What a slash command printed
// (`/context`) opens to its fixed-width output folded past 8 rows
// (bubble-fold.ts: its first 8 and Show all).

import { useState, useSyncExternalStore, type ReactNode } from "react";

import { diffCountsText, isCommandRow, type ChatFoldedCalls, type ChatToolCall, type ChatToolDetail } from "../../shared/chat/model";
import { bubbleFolds, foldRows, preFoldHides, showAllText, showLessText } from "./bubble-fold";
import {
  AgentIcon,
  ChevronRightIcon,
  EyeIcon,
  GlobeIcon,
  ListIcon,
  PencilIcon,
  PromptIcon,
  SearchIcon,
  ToolIcon,
} from "../icons";

/** Max lines shown in an expanded mono tool detail block before offering a full toggle. */
export const toolDetailMaxLines = 12;
/** Max steps shown in an expanded plan block before offering a full toggle. */
export const toolPlanMaxSteps = 10;

const maxTargetSummaryChars = 200;

/**
 * Single-line summary of a tool call target: strips multiline heredoc bodies
 * and extra lines, collapses whitespace runs, and caps length for display and hover titles.
 */
export function summarizeToolTarget(target: string): string {
  const normalized = target.replace(/\r\n?/g, "\n");
  let first = "";
  for (const part of normalized.split("\n")) {
    const trimmed = part.trim();
    if (trimmed !== "") {
      first = trimmed;
      break;
    }
  }
  if (first === "") return "";
  const collapsed = first.replace(/\s+/g, " ");
  const chars = Array.from(collapsed);
  return chars.length > maxTargetSummaryChars ? chars.slice(0, maxTargetSummaryChars).join("") + "…" : collapsed;
}

const baseName = (path: string): string => {
  const trimmed = path.replace(/\/+$/, "");
  const slash = trimmed.lastIndexOf("/");
  return slash < 0 ? trimmed : trimmed.slice(slash + 1);
};

function verb(call: ChatToolCall, targetSummary: string): { icon: ReactNode; label: string; target: string } {
  const kind = call.kind;
  if (isCommandRow(call)) return { icon: <PromptIcon size={14} />, label: commandRowLabel, target: targetSummary };
  if (call.isUserShell) return { icon: <PromptIcon size={14} />, label: "Shell", target: targetSummary };
  switch (kind) {
    case "read":
      return { icon: <EyeIcon size={14} />, label: "Read", target: baseName(targetSummary) };
    case "edit":
      return { icon: <PencilIcon size={14} />, label: "Edit", target: baseName(targetSummary) };
    case "bash":
      return { icon: <PromptIcon size={14} />, label: call.toolName === "Bash" || call.toolName === "" ? "Bash" : call.toolName, target: targetSummary };
    case "search":
      return { icon: <SearchIcon size={14} />, label: "Search", target: targetSummary };
    case "web":
      return { icon: <GlobeIcon size={14} />, label: "Web", target: targetSummary };
    case "agent":
      return { icon: <AgentIcon size={14} />, label: "Agent", target: targetSummary };
    case "plan":
      return { icon: <ListIcon size={14} />, label: "Plan", target: targetSummary };
    default:
      return { icon: <ToolIcon size={14} />, label: call.toolName === "" ? kind.other : call.toolName, target: targetSummary };
  }
}

/** The verb of a slash command's output row, before its command (`/context`). */
export const commandRowLabel = "Command";

/**
 * What a slash command printed, as a `!` command's output shows (`.tblock`: fixed width, one row per line, never
 * wrapped), whole: past `foldRows` lines its first ones and Show all, opened all of it and Show less (your long
 * message's rule; which are open is kept per Chat as your messages' are, bubbleFolds). Its type shrinks to fit the
 * widest line in the column, down to 9 px; wider than that, it scrolls sideways. A stderr output is red as a failed
 * `!` command's lines are.
 */
export function CommandOutput({ call, text, chat }: { call: ChatToolCall; text: string; chat: string }) {
  const open = useSyncExternalStore(
    bubbleFolds.subscribe,
    () => bubbleFolds.isOpen(chat, call.id),
    () => false,
  );
  const lines = text.split("\n");
  const hides = preFoldHides(text);
  const folded = hides && !open;
  // A loop, not one call with every line as an argument: an output of many lines would overflow the stack.
  let columns = 1;
  for (const line of lines) columns = Math.max(columns, Array.from(line).length);
  return (
    <div className="cmd-out-w">
      <div className={call.state === "failed" ? "tblock cmd-out err" : "tblock cmd-out"} style={{ "--cols": columns } as React.CSSProperties}>
        <div className={folded ? "cmd-out-t folded" : "cmd-out-t"} style={folded ? { maxHeight: `${foldRows}lh` } : undefined}>
          {text}
        </div>
      </div>
      {hides ? (
        <button type="button" className="bubble-more cmd-more" aria-expanded={open} onClick={() => bubbleFolds.setOpen(chat, call.id, !open)}>
          {open ? showLessText : showAllText}
        </button>
      ) : null}
    </div>
  );
}

function hasDetail(detail: ChatToolDetail): boolean {
  switch (detail.type) {
    case "none":
      return false;
    case "diff":
      return detail.diff.lines.length > 0;
    case "bash":
      return detail.bash.command !== "" || detail.bash.outputTail.length > 0;
    case "search":
      return detail.search.files.length > 0;
    case "plan":
      return detail.steps.length > 0;
    case "text":
      return detail.text.trim() !== "";
  }
}

function countTextLines(text: string): number {
  if (text === "") return 0;
  return (text.endsWith("\n") ? text.slice(0, -1) : text).split("\n").length;
}

function detailFoldInfo(detail: ChatToolDetail): { capped: boolean; moreLabel: string } {
  switch (detail.type) {
    case "none":
      return { capped: false, moreLabel: "Show full output" };
    case "diff": {
      const total = detail.diff.lines.length + (detail.diff.moreLines > 0 ? 1 : 0);
      return { capped: total > toolDetailMaxLines, moreLabel: "Show full output" };
    }
    case "bash": {
      const cmdLines = countTextLines(detail.bash.command);
      const outLines = detail.bash.outputTail.length + (detail.bash.exitCode !== null && detail.bash.exitCode !== 0 ? 1 : 0);
      return {
        capped: cmdLines + outLines > toolDetailMaxLines,
        moreLabel: cmdLines > outLines ? "Show full command" : "Show full output",
      };
    }
    case "search": {
      const extra = detail.search.fileCount !== null && detail.search.fileCount > detail.search.files.length ? 1 : 0;
      return { capped: detail.search.files.length + extra > toolDetailMaxLines, moreLabel: "Show full output" };
    }
    case "plan":
      return { capped: detail.steps.length > toolPlanMaxSteps, moreLabel: "Show full output" };
    case "text":
      return { capped: countTextLines(detail.text) > toolDetailMaxLines, moreLabel: "Show full output" };
  }
}

function Detail({ call, chat }: { call: ChatToolCall; chat: string }) {
  const [full, setFull] = useState(false);
  const detail = call.detail;
  if (isCommandRow(call) && detail.type === "text") return <CommandOutput call={call} text={detail.text} chat={chat} />;
  const { capped, moreLabel } = detailFoldInfo(detail);
  const toggle = capped ? (
    <button type="button" className="bubble-more detail-more" aria-expanded={full} onClick={() => setFull((value) => !value)}>
      {full ? showLessText : moreLabel}
    </button>
  ) : null;
  switch (detail.type) {
    case "none":
      return null;
    case "diff":
      return (
        <>
          <div className="dcard">
            <div className="dh">
              <span className="p">{detail.diff.files.join(", ")}</span>
              <span className="r">
                <span className="add">+{detail.diff.added}</span> <span className="del">−{detail.diff.removed}</span>
              </span>
            </div>
            <div className={full ? "db expanded" : "db"}>
              {detail.diff.lines.map((line, index) => (
                <div key={index} className={line.kind === "added" ? "dl a" : line.kind === "removed" ? "dl d" : line.kind === "file" ? "dl f" : "dl"}>
                  <span className="sg">{line.kind === "added" ? "+" : line.kind === "removed" ? "-" : ""}</span>
                  <span className="tx">{line.text}</span>
                </div>
              ))}
              {detail.diff.moreLines > 0 ? <div className="dl gap">⋯ {detail.diff.moreLines} more lines</div> : null}
            </div>
          </div>
          {toggle}
        </>
      );
    case "bash":
      return (
        <>
          <div className={full ? "tblock expanded" : "tblock"}>
            {detail.bash.command === "" ? null : (
              <div className="cmd">
                <span className="pr">$ </span>
                {detail.bash.command}
              </div>
            )}
            {detail.bash.outputTail.map((line, index) => (
              <div key={index} className={call.state === "failed" ? "out err" : "out"}>
                {line}
              </div>
            ))}
            {detail.bash.exitCode !== null && detail.bash.exitCode !== 0 ? <div className="out err">exit {detail.bash.exitCode}</div> : null}
          </div>
          {toggle}
        </>
      );
    case "search":
      return (
        <>
          <div className={full ? "tblock expanded" : "tblock"}>
            {detail.search.files.map((file) => (
              <div key={file} className="out">
                {file}
              </div>
            ))}
            {detail.search.fileCount !== null && detail.search.fileCount > detail.search.files.length ? (
              <div className="out dim">⋯ {detail.search.fileCount - detail.search.files.length} more</div>
            ) : null}
          </div>
          {toggle}
        </>
      );
    case "plan":
      return (
        <>
          <div className={full ? "plan expanded" : "plan"}>
            {detail.steps.map((step, index) => (
              <div key={index} className={`step ${step.status}`}>
                <span className="box">{step.status === "completed" ? "✓" : step.status === "inProgress" ? "◐" : ""}</span>
                {step.text}
              </div>
            ))}
          </div>
          {toggle}
        </>
      );
    case "text":
      return (
        <>
          <div className={full ? "tblock expanded" : "tblock"}>{detail.text}</div>
          {toggle}
        </>
      );
  }
}

/**
 * One call: a line that opens to its detail. Every call (including failed calls and slash commands) starts
 * collapsed by default. `chat`: the Chat it shows in (bubbleFolds.chatKey), where an output's fold is kept.
 */
export function ToolRow({ call, chat = "" }: { call: ChatToolCall; chat?: string }) {
  const openable = hasDetail(call.detail);
  const [open, setOpen] = useState(false);
  const targetSummary = summarizeToolTarget(call.target);
  const { icon, label, target } = verb(call, targetSummary);
  const diff = call.detail.type === "diff" ? call.detail.diff : null;
  const summaryText = call.resultSummary === null ? null : summarizeToolTarget(call.resultSummary);
  const meta =
    call.state === "running" ? (
      <span className="m run">
        <span className="spin" />
      </span>
    ) : call.task?.state === "running" ? (
      // Its call returned, the task runs on: said so until it ends, then its outcome.
      <span className="m run bg">
        <span className="spin" />
        {summaryText}
      </span>
    ) : summaryText !== null ? (
      <span className={call.state === "failed" ? "m bad" : "m"}>{summaryText}</span>
    ) : call.state === "failed" ? (
      <span className="m bad">failed</span>
    ) : null;
  return (
    <div className={call.state === "failed" ? "trw bad" : "trw"}>
      <button
        className={openable ? "tr open-able" : "tr"}
        onClick={() => openable && setOpen((value) => !value)}
        title={targetSummary}
        aria-expanded={openable ? open : undefined}
      >
        <span className="i">{icon}</span>
        <span className="v">{label}</span>
        <span className="tg2">{target}</span>
        {diff === null ? null : (
          <span className="cnt" title={diffCountsText(diff)}>
            <span className="add">+{diff.added}</span> <span className="del">−{diff.removed}</span>
          </span>
        )}
        {call.moreCalls > 0 ? <span className="more">+{call.moreCalls}</span> : null}
        {meta}
        {openable ? (
          <span className="chev">
            <ChevronRightIcon size={12} />
          </span>
        ) : null}
      </button>
      {open && openable ? <Detail call={call} chat={chat} /> : null}
    </div>
  );
}

/** A finished turn's calls folded into one line ("Read 2 files, ran 1 command"). */
export function FoldedRow({ folded }: { folded: ChatFoldedCalls }) {
  const [open, setOpen] = useState(false);
  return (
    <div className="fold">
      <button className="tg" onClick={() => setOpen((value) => !value)} aria-expanded={open}>
        <span className="chev">
          <ChevronRightIcon size={12} />
        </span>
        {folded.summary}
      </button>
      {open ? (
        <div className="fold-b">
          {folded.calls.map((call) => (
            <ToolRow key={call.id} call={call} />
          ))}
        </div>
      ) : null}
    </div>
  );
}
