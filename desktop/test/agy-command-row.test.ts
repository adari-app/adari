// Rendering checks for Antigravity CLI slash command answers in Chat (real React, no hook mock):
// reuses Claude Code's command output row (fixed width, folded at 8 lines with Show all, never clipped).

import { createElement } from "react";
import { renderToStaticMarkup } from "react-dom/server";
import { describe, expect, it } from "vitest";

import { agyViewStillOpenText, readAgyView } from "../src/shared/agy-input";
import { commandAnswerCall, showsUnavailableCommands, type CommandRow } from "../src/renderer/chat/command-rows";
import { CommandOutput, commandRowLabel, ToolRow } from "../src/renderer/chat/ToolRows";

const rightRow = (left: string, right: string, width: number): string =>
  left + " ".repeat(Math.max(2, width - left.length - Array.from(right).length)) + right;

const view119Body = [
  "◉ ◉ ◉ ◉ ◉ ◉ ◉ ◉ ◉ □ □ □ □ □ □ □ □ □ □ □ □ □ □      Gemini 4 Hydrogen (Medium) · 51.2k/1.0M tokens (5.1%)",
  "□ □ □ □ □ □ □ □ □ □ □ □ □ □ □ □ □ □ □ □ □ □ □      Token usage by category",
  "□ □ □ □ □ □ □ □ □ □ □ □ □ □ □ □ □ □ □ □ □ □ □      ◉ User messages: 420 tokens (0.0%)",
  "□ □ □ □ □ □ □ □ □ □ □ □ □ □ □ □ □ □ □ □ □ □ □      ◉ Agent responses: 1.2k tokens (0.1%)",
  "□ □ □ □ □ □ □ □ □ □ □ □ □ □ □ □ □ □ □ □ □ □ □      ◉ Tool calls: 800 tokens (0.1%)",
  "□ □ □ □ □ □ □ □ □ □ □ □ □ □ □ □ □ □ □ □ □ □ □      ⛁ System prompt: 6.4k tokens (0.6%)",
  "□ □ □ □ □ □ □ □ □ □ □ □ □ □ □ □ □ □ □ □ □ □ □      ⛁ System tools: 9.2k tokens (0.9%)",
  "□ □ □ □ □ □ □ □ □ □ □ □ □ □ □ □ □ □ □ □ □ □ □      ⛁ Skills: 14.5k tokens (1.5%)",
  "□ □ □ □ □ □ □ □ □ □ □ □ □ □ □ □ □ □ □ □ □ □ □      ⛁ Subagents: 910 tokens (0.1%)",
  "□ □ □ □ □ □ □ □ □ □ □ □ □ □ □ □ □ □ □ □ □ □ □      □ Free space: 948.8k (94.9%)",
  "",
  "",
  "Related: /artifact · /skill · /rewind",
];

const view119 = [
  "─".repeat(119),
  ">",
  "─".repeat(119),
  "└ Context Usage",
  ...view119Body,
  "  ↑/↓ Scroll · pgup/pgdown Page · ctrl+end Bottom · ctrl+home Top · esc Close",
  rightRow("", "auto · Gemini 4 Hydrogen · medium", 119),
].join("\n");

describe("Antigravity CLI command answer rendering via Claude Code's ToolRow", () => {
  it("renders a 119-column view answer collapsed by default and opens to fixed-width output folded at 8 rows with Show all", () => {
    const parsed = readAgyView(view119)!;
    const row: CommandRow = { id: "cmd-1", text: "/context", state: "sent", at: 1_000, answer: { kind: "view", text: parsed.text, stillOpen: false } };
    const call = commandAnswerCall(row)!;
    const rowHtml = renderToStaticMarkup(createElement(ToolRow, { call }));
    expect(rowHtml).toContain(`<span class="v">${commandRowLabel}</span><span class="tg2">/context</span>`);
    expect(rowHtml).toContain('aria-expanded="false"');
    const html = renderToStaticMarkup(createElement(CommandOutput, { call, text: parsed.text, chat: "" }));
    expect(html).toContain('class="tblock cmd-out"');
    expect(html).toContain('class="cmd-out-t folded" style="max-height:8lh"');
    expect(html).toContain(">Show all</button>");
    const inner = /<div class="cmd-out-t[^"]*"[^>]*>([\s\S]*?)<\/div>/.exec(html)![1]!;
    expect(inner.split("\n")).toHaveLength(view119Body.length);
  });

  it("renders an inline model-set answer collapsed by default and without folding when expanded under 8 rows", () => {
    const row: CommandRow = {
      id: "cmd-2",
      text: "/model gemini-4-hydrogen-medium",
      state: "sent",
      at: 1_000,
      answer: { kind: "inline", text: "Model set to Gemini 4 Hydrogen (Medium)" },
    };
    const call = commandAnswerCall(row)!;
    const rowHtml = renderToStaticMarkup(createElement(ToolRow, { call }));
    expect(rowHtml).toContain(`<span class="v">${commandRowLabel}</span><span class="tg2">/model gemini-4-hydrogen-medium</span>`);
    expect(rowHtml).toContain('aria-expanded="false"');
    const html = renderToStaticMarkup(createElement(CommandOutput, { call, text: "Model set to Gemini 4 Hydrogen (Medium)", chat: "" }));
    expect(html).toContain("Model set to Gemini 4 Hydrogen (Medium)");
    expect(html).not.toContain("Show all");
  });

  it("returns no answer row for outcome (c) and keeps still-open wording in plain text", () => {
    const row: CommandRow = { id: "cmd-3", text: "/help", state: "sent", at: 1_000, answer: { kind: "none" } };
    expect(commandAnswerCall(row)).toBeNull();
    expect(agyViewStillOpenText).toBe("View is still open in the terminal");
  });

  it("shows command chips on an unavailable session for Antigravity CLI and Codex", () => {
    expect(showsUnavailableCommands("agy", 1)).toBe(true);
    expect(showsUnavailableCommands("AGY", 1)).toBe(true);
    expect(showsUnavailableCommands("agy", 0)).toBe(false);
    expect(showsUnavailableCommands("claude", 1)).toBe(false);
    expect(showsUnavailableCommands("codex", 1)).toBe(true);
    expect(showsUnavailableCommands("grok", 1)).toBe(false);
    expect(showsUnavailableCommands(null, 1)).toBe(false);
  });
});
