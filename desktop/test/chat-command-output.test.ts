// What a slash command printed in Claude Code (`/context`, `/model`) shows in Chat:
// Claude Code 2.1.33x writes the command's line and its output as `system`
// lines of subtype `local_command`, then the same answer as Markdown on a meta
// user line; older versions wrote the same tags as plain user lines. Either
// way the output is one row of yours at its place, titled with its command,
// its text whole at fixed width with the colours out, folded past 8 lines;
// the Markdown copy, the command line alone, an empty output and every other
// harness line show nothing. The shared fixture
// (desktop/fixtures/chat/claude-local-command.jsonl) is HerdrKit's too
// (ClaudeCommandOutputTests.swift).

import { readFileSync } from "node:fs";

import { createElement } from "react";
import { renderToStaticMarkup } from "react-dom/server";
import { describe, expect, it } from "vitest";

import { AgentSettingsReader } from "../src/shared/agent-settings";
import { ClaudeTranscriptParser, commandNamed, localCommandOutput } from "../src/shared/chat/claude-parser";
import { commandRowToolName, isCommandRow, turnFooter, turnRows, turnToolCalls, type ChatTimeline, type ChatToolCall } from "../src/shared/chat/model";
import { PendingMessages } from "../src/shared/chat/pending";
import { preFoldHides } from "../src/renderer/chat/bubble-fold";
import { CommandRows, unansweredCommands, type CommandRow } from "../src/renderer/chat/command-rows";
import { CommandOutput, commandRowLabel, ToolRow } from "../src/renderer/chat/ToolRows";
import { at, json, reply, session, stamp, timelineOf, tool, user } from "./support/chat-lines";
import { readRepoFile } from "./support/swift-fixtures";

const fixture = readRepoFile("desktop/fixtures/chat/claude-local-command.jsonl").split("\n").filter((line) => line !== "");
const escape = "\u001b";

/** A `system` line of Claude Code 2.1.33x. */
function system(subtype: string, content: string, uuid: string, second: number, extra: Record<string, unknown> = {}): string {
  return JSON.stringify({ type: "system", subtype, level: "info", isMeta: false, isSidechain: false, content, sessionId: session, timestamp: stamp(second), uuid, ...extra });
}

const commandLine = (name: string, args = ""): string =>
  `<command-name>/${name}</command-name>\n            <command-message>${name}</command-message>\n            <command-args>${args}</command-args>`;
const stdout = (text: string): string => `<local-command-stdout>${text}</local-command-stdout>`;
const stderr = (text: string): string => `<local-command-stderr>${text}</local-command-stderr>`;

/** The two system lines of a command and its output. */
const ran = (name: string, args: string, output: string, uuid: string, second: number): string[] => [
  system("local_command", commandLine(name, args), uuid, second),
  system("local_command", output, uuid + "-out", second, { isDisplayOnly: true, commandRun: { command: name, args } }),
];
/** The older shape: the same tags as plain user lines. */
const ranAsUser = (name: string, args: string, output: string, uuid: string, second: number): string[] => [
  user(commandLine(name, args), uuid, second),
  user(output, uuid + "-out", second),
];

const calls = (timeline: ChatTimeline): ChatToolCall[] => timeline.turns.flatMap(turnToolCalls);
const outputText = (call: ChatToolCall): string => (call.detail.type === "text" ? call.detail.text : "");

describe("what /context printed, in the shape Claude Code 2.1.332 writes", () => {
  it("the three lines give exactly one row titled /context: 25 rows of text, no escape, nothing else", () => {
    const { timeline } = timelineOf(fixture);
    expect(timeline.turns.length).toBe(1);
    const items = timeline.turns[0]!.items;
    expect(items.length).toBe(1);
    const call = calls(timeline)[0]!;
    expect(isCommandRow(call)).toBe(true);
    expect(call).toMatchObject({ target: "/context", toolName: commandRowToolName, kind: "bash", isUserShell: true, state: "ok", resultSummary: null });
    const text = outputText(call);
    expect(text.split("\n").length).toBe(25);
    expect(text).not.toContain(escape);
    expect(Math.max(...text.split("\n").map((line) => Array.from(line).length))).toBe(107);
    // Nothing else changed: the first row's leading space, the glyphs and the spacing are as printed.
    expect(text.startsWith(" Context usage\n\u26c1 \u26c1 \u26c0 \u26f6")).toBe(true);
    // It is at its place in time (the output line's), and it is no work of the agent's: no "Worked for", never folded.
    expect(call.time).toBe(Date.parse("2026-11-28T09:14:02.424Z") / 1000);
    expect(turnFooter(timeline.turns[0]!)).toBeNull();
    expect(turnRows(timeline.turns[0]!).map((row) => row.type)).toEqual(["item"]);
  });

  it("line by line: the command line gives nothing, the output its row, the meta Markdown copy nothing", () => {
    const parser = new ClaudeTranscriptParser();
    const [command, output, markdown] = fixture.map((line) => parser.parse(line));
    expect(command).toEqual({ events: [], outcome: { kind: "skipped", type: "system/local_command" } });
    expect(output!.events.map((event) => event.type)).toEqual(["userShell"]);
    expect(markdown).toEqual({ events: [], outcome: { kind: "skipped", type: "user/meta" } });
    // The Markdown copy alone gives nothing either.
    expect(new ClaudeTranscriptParser().parse(fixture[2]!).events).toEqual([]);
  });

  it("titles the output from the command line before it when the output line has no commandRun", () => {
    const lines = [system("local_command", commandLine("cost"), "c1", 1), system("local_command", stdout("Total cost: $0.00"), "c2", 1)];
    expect(calls(timelineOf(lines).timeline).map((call) => call.target)).toEqual(["/cost"]);
    // A conversation line between them parts them: the output has no title then (the row shows its verb alone).
    const parted = [system("local_command", commandLine("cost"), "c1", 1), user("Hello", "u1", 2), system("local_command", stdout("Total cost: $0.00"), "c2", 3)];
    expect(calls(timelineOf(parted).timeline).map((call) => call.target)).toEqual([""]);
  });
});

describe("what shows no row", () => {
  it("the command line alone (a /clear, a command that only opens a view): nothing new", () => {
    for (const lines of [[system("local_command", commandLine("clear"), "c1", 1)], [user(commandLine("clear"), "c1", 1)]]) {
      const { timeline } = timelineOf(lines);
      expect(timeline.turns).toEqual([]);
    }
  });

  it("an empty output, or one blank once the escapes are out", () => {
    for (const output of [stdout(""), stdout("   \n  "), stdout(`${escape}[2m  ${escape}[22m\n${escape}[39m`), stderr("")]) {
      expect(timelineOf(ran("config", "", output, "c1", 1)).timeline.turns, output).toEqual([]);
      expect(timelineOf(ranAsUser("config", "", output, "c1", 1)).timeline.turns, output).toEqual([]);
    }
  });

  it("another system subtype, a caveat, a reminder, a task notification, a hook's line, a skill's or command file's text: nothing, as before", () => {
    const lines = [
      system("informational", stdout("Fixture notice"), "s1", 1),
      system("stop_hook_summary", stdout("Hook ran"), "s2", 2, { hookCount: 1 }),
      system("local_command", stdout("A subagent's command"), "s3", 3, { isSidechain: true }),
      user("<local-command-caveat>Caveat: the messages below were generated by the user while running local commands.</local-command-caveat>", "u1", 4, { isMeta: true }),
      user("<system-reminder>Fixture reminder.</system-reminder>", "u2", 5),
      user("<task-notification>\n<status>completed</status>\n</task-notification>", "u3", 6),
      user("<user-prompt-submit-hook>Fixture hook output</user-prompt-submit-hook>", "u4", 7, { isMeta: true }),
      json({ type: "attachment", attachment: { type: "hook_success", content: stdout("Hook output") }, sessionId: session, timestamp: stamp(8), uuid: "h1" }),
      // A skill's text and a command file's text arrive as meta user lines.
      user("Base directory for this skill: /Users/fixture/.claude/skills/fixture\n\n# Fixture skill", "u5", 9, { isMeta: true }),
      user(stdout("A command file's text as a meta line"), "u6", 10, { isMeta: true }),
    ];
    expect(timelineOf(lines).timeline.turns).toEqual([]);
  });

  it("your own typing of the tags is not a command's output", () => {
    const typed = { promptSource: "typed", origin: { kind: "human" }, turnOrigin: "human" };
    expect(calls(timelineOf([user(stdout("Set model to Haiku"), "u1", 1, typed)]).timeline)).toEqual([]);
  });

  it("reads only a text that is the output block and nothing more", () => {
    expect(localCommandOutput("before " + stdout("x"))).toBeNull();
    expect(localCommandOutput(stdout("x") + " after")).toBeNull();
    expect(localCommandOutput(stdout("x") + stdout("y"))).toBeNull();
    expect(localCommandOutput("<local-command-stdout>never closed")).toBeNull();
    expect(localCommandOutput("  " + stdout("x") + "\n")).toEqual({ text: "x", isError: false });
    expect(commandNamed(commandLine("model", " opus "))).toBe("/model opus");
    expect(commandNamed("<command-message>review</command-message>")).toBeNull();
  });
});

describe("an error output", () => {
  it("is marked as a failed `!` command's row is, in both shapes", () => {
    for (const lines of [ran("model", "nope", stderr("Model 'nope' not found"), "c1", 1), ranAsUser("model", "nope", stderr("Model 'nope' not found"), "c1", 1)]) {
      const call = calls(timelineOf(lines).timeline)[0]!;
      expect(call).toMatchObject({ target: "/model nope", state: "failed", resultSummary: "failed" });
      expect(outputText(call)).toBe("Model 'nope' not found");
    }
  });
});

describe("the older shape: the same tags as plain user lines", () => {
  it("gives the same row", () => {
    const output = fixture[1]!;
    const content = (JSON.parse(output) as { content: string }).content;
    const older = timelineOf(ranAsUser("context", "", content, "c1", 1)).timeline;
    const newer = timelineOf(fixture).timeline;
    const [a, b] = [calls(older)[0]!, calls(newer)[0]!];
    expect({ target: a.target, text: outputText(a), state: a.state, toolName: a.toolName, isUserShell: a.isUserShell }).toEqual({
      target: b.target,
      text: outputText(b),
      state: b.state,
      toolName: b.toolName,
      isUserShell: b.isUserShell,
    });
  });
});

describe("a /model change's output", () => {
  const settingsOf = (lines: readonly string[]) => {
    const reader = new AgentSettingsReader("claude");
    let offset = 0;
    for (const line of lines) {
      reader.line(line, offset);
      offset += line.length + 1;
    }
    return reader.settings;
  };

  it("is a row, and the chips still read the model from it, in both shapes", () => {
    const printed = stdout(`Set model to ${escape}[1mHaiku 5.5${escape}[22m`);
    for (const lines of [ran("model", "haiku", printed, "c1", 1), ranAsUser("model", "haiku", printed, "c1", 1)]) {
      const call = calls(timelineOf(lines).timeline)[0]!;
      expect(call.target).toBe("/model haiku");
      expect(outputText(call)).toBe("Set model to Haiku 5.5");
      expect(settingsOf(lines).modelLabel).toBe("Haiku 5.5");
    }
  });
});

describe("sent from Chat", () => {
  const sentAt = at(10) * 1_000;
  const sent = (rows: CommandRows, text: string, now: number): string => {
    const id = rows.add("k", text, now);
    rows.sent("k", id);
    return id;
  };

  it("the chip goes once the row of what it printed shows; a command that prints nothing keeps its chip", () => {
    const rows = new CommandRows();
    const quiet = new CommandRows();
    sent(rows, "/context", sentAt);
    sent(quiet, "/clear", sentAt);
    const both = (): CommandRow[] => [...rows.forPane("k", sentAt), ...quiet.forPane("k", sentAt)];
    const before = timelineOf([user("Hello", "u1", 0), reply("Hi.", "a1", 1, true)]).timeline;
    expect(unansweredCommands(both(), before).map((row) => row.text)).toEqual(["/context", "/clear"]);
    const after = timelineOf([user("Hello", "u1", 0), reply("Hi.", "a1", 1, true), ...ran("context", "", stdout("Context usage"), "c1", 11)]).timeline;
    expect(unansweredCommands(both(), after).map((row) => row.text)).toEqual(["/clear"]);
  });

  it("a row from well before the send, a row of another command, or a chip still sending: the chip stays", () => {
    const rows = new CommandRows();
    const sending = rows.add("k", "/cost", sentAt);
    sent(rows, "/context", sentAt);
    const near = timelineOf([...ran("context", "", stdout("Context usage"), "c0", 9), ...ran("cost", "", stdout("$0"), "c1", 12)]).timeline;
    // The /context row is 1 s before the send (within the clocks' slack): it answers; /cost's chip is still sending.
    expect(unansweredCommands(rows.forPane("k", sentAt), near).map((row) => row.id)).toEqual([sending]);
    // A /context row 100 s before its chip's send is an earlier run's, not its answer.
    const later = new CommandRows();
    sent(later, "/context", at(100) * 1_000);
    const earlier = timelineOf(ran("context", "", stdout("Context usage"), "c0", 0)).timeline;
    expect(unansweredCommands(later.forPane("k", at(100) * 1_000), earlier).map((row) => row.text)).toEqual(["/context"]);
    // Nor is a row of another command.
    expect(unansweredCommands(later.forPane("k", at(100) * 1_000), timelineOf(ran("cost", "", stdout("$0"), "c1", 101)).timeline).length).toBe(1);
  });

  it("one row answers one chip: a second /context waits for its own row", () => {
    // Two chips of two panes' stores side by side (one pane's next command retires its earlier chip).
    const rows = new CommandRows();
    const other = new CommandRows();
    sent(rows, "/context", sentAt);
    sent(other, "/context", sentAt + 1_000);
    const both = (): CommandRow[] => [...rows.forPane("k", sentAt), ...other.forPane("k", sentAt)];
    const one = timelineOf(ran("context", "", stdout("Context usage"), "c1", 11)).timeline;
    expect(unansweredCommands(both(), one).length).toBe(1);
    const two = timelineOf([...ran("context", "", stdout("Context usage"), "c1", 11), ...ran("context", "", stdout("Context usage"), "c2", 12)]).timeline;
    expect(unansweredCommands(both(), two)).toEqual([]);
  });

  it("one store, one pane: a second /context sent 8 s after the first, whose row is already there, keeps its chip until its own row", () => {
    const rows = new CommandRows();
    sent(rows, "/context", sentAt);
    // The first command's row shows (well inside the clock allowance of the second's send) before the second goes.
    const one = timelineOf(ran("context", "", stdout("Context usage"), "c1", 11)).timeline;
    rows.observeTimeline("k", one);
    expect(unansweredCommands(rows.forPane("k", sentAt + 2_000), one)).toEqual([]);
    sent(rows, "/context", sentAt + 8_000);
    // Before this change the first row, taken by no chip now, hid the second chip at once.
    expect(unansweredCommands(rows.forPane("k", sentAt + 8_000), one).map((row) => row.text)).toEqual(["/context"]);
    const two = timelineOf([...ran("context", "", stdout("Context usage"), "c1", 11), ...ran("context", "", stdout("Context usage"), "c2", 19)]).timeline;
    rows.observeTimeline("k", two);
    expect(unansweredCommands(rows.forPane("k", sentAt + 9_000), two)).toEqual([]);
  });

  it("never becomes a bubble of yours, and a `!` send is never settled by it", () => {
    const { timeline } = timelineOf(fixture);
    expect(timeline.turns.flatMap((turn) => turn.items).filter((item) => item.type === "user")).toEqual([]);
    const key = "host/w1:p1";
    const scope = { terminalID: "t1", session: "s-1" };
    const store = new PendingMessages();
    store.reconcile(new Map([[key, scope]]), () => true);
    store.observe(key, timelineOf([user("Hello", "u1", 0), reply("Hi.", "a1", 1, true)]).timeline);
    store.delivered(store.add(key, "!/context", at(10) * 1_000, scope, false, "claude"));
    store.observe(key, timelineOf([user("Hello", "u1", 0), reply("Hi.", "a1", 1, true), ...ran("context", "", stdout("Context usage"), "c1", 11)]).timeline);
    expect(store.forPane(key).map((item) => item.text)).toEqual(["!/context"]);
  });

  it("an ordinary message sent right after still settles as before", () => {
    const key = "host/w1:p1";
    const scope = { terminalID: "t1", session: "s-1" };
    const lines = [user("Hello", "u1", 0), reply("Hi.", "a1", 1, true), ...ran("context", "", stdout("Context usage"), "c1", 11)];
    const store = new PendingMessages();
    store.reconcile(new Map([[key, scope]]), () => true);
    store.observe(key, timelineOf(lines).timeline);
    store.delivered(store.add(key, "Now trim the log", at(12) * 1_000, scope, false, "claude"));
    expect(store.forPane(key).length).toBe(1);
    store.observe(key, timelineOf([...lines, user("Now trim the log", "u2", 13), tool("toolu_1", "ls", "a2", 14)]).timeline);
    expect(store.forPane(key)).toEqual([]);
  });
});

describe("the row on the page", () => {
  const css = readFileSync(new URL("../src/renderer/styles/chat.css", import.meta.url), "utf8").replace(/\/\*[\s\S]*?\*\//g, "");
  const tokens = readFileSync(new URL("../src/renderer/styles/tokens.css", import.meta.url), "utf8");
  const rule = (selector: string): string =>
    [...css.matchAll(/([^{}]+)\{([^}]*)\}/g)].filter((match) => match[1]!.split(",").some((part) => part.trim() === selector)).map((match) => match[2]!).join(";");
  const call = calls(timelineOf(fixture).timeline)[0]!;
  const text = outputText(call);

  it("starts collapsed in ToolRow and opens to fixed-width CommandOutput folded past 8 lines with Show all", () => {
    const rowHtml = renderToStaticMarkup(createElement(ToolRow, { call }));
    expect(rowHtml).toContain(`<span class="v">${commandRowLabel}</span><span class="tg2">/context</span>`);
    expect(rowHtml).toContain('aria-expanded="false"');
    expect(rowHtml).not.toContain('class="tblock cmd-out"');

    const html = renderToStaticMarkup(createElement(CommandOutput, { call, text, chat: "" }));
    expect(html).toContain('class="tblock cmd-out"');
    expect(html).toContain("--cols:107");
    expect(html).toContain('class="cmd-out-t folded" style="max-height:8lh"');
    expect(html).toContain(">Show all</button>");
    // Every row is in the page (the fold only clips): a copy or a selection takes all of it.
    const inner = /<div class="cmd-out-t[^"]*"[^>]*>([\s\S]*?)<\/div>/.exec(html)![1]!;
    expect(inner.split("\n").length).toBe(25);
    expect(preFoldHides(text)).toBe(true);
    expect(preFoldHides(text.split("\n").slice(0, 8).join("\n"))).toBe(false);
  });

  it("an output of 200,000 short lines renders through the real row, its width the longest line's", () => {
    const lines = Array.from({ length: 200_000 }, (_, index) => (index === 123_456 ? "w".repeat(37) : `r${index % 10}`));
    const started = Date.now();
    // The older user-line shape: a `system` line this long is skipped by the reader's scan before any parse.
    const dense = calls(timelineOf(ranAsUser("debug", "", stdout(lines.join("\n")), "c1", 1)).timeline)[0]!;
    const denseText = outputText(dense);
    expect(denseText.split("\n").length).toBe(200_000);
    const html = renderToStaticMarkup(createElement(CommandOutput, { call: dense, text: denseText, chat: "" }));
    expect(html).toContain("--cols:37");
    expect(html).toContain(">Show all</button>");
    expect(Date.now() - started).toBeLessThan(2_000);
    // The fixture's width is as before.
    expect(renderToStaticMarkup(createElement(CommandOutput, { call, text, chat: "" }))).toContain("--cols:107");
  });

  it("an error output starts collapsed with red badge and draws red CommandOutput when expanded", () => {
    const failed = calls(timelineOf(ran("model", "nope", stderr("Model 'nope' not found"), "c1", 1)).timeline)[0]!;
    const rowHtml = renderToStaticMarkup(createElement(ToolRow, { call: failed }));
    expect(rowHtml).toContain('class="trw bad"');
    expect(rowHtml).toContain('aria-expanded="false"');
    expect(rowHtml).toContain('<span class="m bad">failed</span>');
    const html = renderToStaticMarkup(createElement(CommandOutput, { call: failed, text: outputText(failed), chat: "" }));
    expect(html).toContain('class="tblock cmd-out err"');
    expect(html).not.toContain("Show all");
  });

  it("keeps the block's fixed width and fits 107 columns whole in the 720 px column", () => {
    // The `!` command's block: the fixed-width face, one row per line, never wrapped; wider than the type allows, it scrolls sideways.
    expect(rule(".tblock")).toMatch(/font-family:\s*var\(--mono\)/);
    expect(rule(".tblock")).toMatch(/white-space:\s*pre\b/);
    expect(rule(".tblock")).toMatch(/overflow-x:\s*auto/);
    expect(rule(".cmd-out-w")).toMatch(/container-type:\s*inline-size/);
    const size = /font-size:\s*clamp\(9px, calc\(\(100cqw - 56px\) \/ \(var\(--cols\) \* 0\.6\)\), 12px\)/;
    expect(rule(".tblock.cmd-out")).toMatch(size);
    // The block's left margin and padding are the 56 px the size leaves out.
    expect(rule(".tblock")).toMatch(/margin:\s*2px 0 8px 28px/);
    expect(rule(".tblock")).toMatch(/padding:\s*10px 14px/);
    const column = Number(/--col:\s*(\d+)px/.exec(tokens)![1]);
    const fitted = Math.min(12, (column - 56) / (107 * 0.6));
    expect(fitted).toBeGreaterThanOrEqual(9);
    // At that size every column fits: 107 columns at 0.6 em each in the block's inside.
    expect(107 * 0.6 * fitted).toBeLessThanOrEqual(column - 56);
  });
});
