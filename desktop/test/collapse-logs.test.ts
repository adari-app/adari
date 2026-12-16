// Wave 3B: default-collapsed tool rows (including failed calls and slash
// commands), single-line heredoc target sanitization, bounded expanded tool
// detail blocks, >12-line Markdown code folding, capped NeedsCard command /
// parameter / unmatched blocks, and collapsed finished subagent groups.

import { readFileSync } from "node:fs";

import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

import {
  bashDetail,
  commandRowToolName,
  searchDetail,
  toolCall,
  type ChatSubagent,
  type ChatSubagents,
  type ChatToolCall,
} from "../src/shared/chat/model";
import type { HerdrDesktopBridge, HostView } from "../src/shared/ipc-contract";
import { matchPrompt } from "../src/shared/prompt/matcher";
import type { PanePrompt } from "../src/shared/prompt/view";
import type { SidebarRow } from "../src/shared/sidebar-model";
import { HookHost, elements } from "./support/fake-hooks";

vi.mock("react", async (importOriginal) => {
  const actual = await importOriginal<typeof import("react")>();
  const { fakeReact } = await import("./support/fake-hooks");
  // These blocks render outside a drawer, where ReviewInDrawer defaults to undefined.
  const hooks = { ...actual, ...fakeReact, useContext: () => undefined };
  return { ...hooks, default: hooks };
});

const { ToolRow, summarizeToolTarget, toolDetailMaxLines, toolPlanMaxSteps } = await import("../src/renderer/chat/ToolRows");
const { CodeBlock, codeBlockFoldPreviewLines, codeBlockFoldThreshold } = await import("../src/renderer/chat/Markdown");
const { NeedsCard, cardBlockMaxLines } = await import("../src/renderer/chat/NeedsCard");
const { needsCards } = await import("../src/renderer/chat/needs-card-store");
const { SubagentsRow } = await import("../src/renderer/chat/SubagentRows");

const css = (name: string): string => readFileSync(new URL(`../src/renderer/styles/${name}`, import.meta.url), "utf8").replace(/\/\*[\s\S]*?\*\//g, "");

function rule(text: string, selector: string): string {
  return [...text.matchAll(/([^{}]+)\{([^}]*)\}/g)]
    .filter((match) => match[1]!.split(",").some((part) => part.trim() === selector))
    .map((match) => match[2]!)
    .join(";");
}

const textOf = (node: unknown): string => {
  if (typeof node === "string" || typeof node === "number") return String(node);
  if (Array.isArray(node)) return node.map(textOf).join("");
  if (node !== null && typeof node === "object" && "props" in node) {
    const props = (node as { props?: { children?: unknown } }).props;
    return textOf(props?.children);
  }
  return "";
};

const linesOf = (count: number, prefix = "line"): string[] => Array.from({ length: count }, (_, index) => `${prefix} ${index + 1}`);

describe("ToolRows: collapsed by default, sanitized targets, bounded expanded output", () => {
  it("starts failed tool calls collapsed with red error badge and opens on click", () => {
    const call: ChatToolCall = toolCall("t-fail", "bash", "Bash", "npm test", {
      state: "failed",
      resultSummary: "exit 1",
      detail: { type: "bash", bash: bashDetail("npm test", ["FAIL test/a.test.ts", "Error: boom"], 1) },
    });
    const ui = new HookHost(ToolRow as (props: object) => unknown, { call });
    ui.render();
    const wrapper = elements(ui.tree).find((e) => e.props["className"] === "trw bad");
    expect(wrapper).toBeDefined();
    const button = elements(ui.tree).find((e) => e.type === "button" && e.props["className"] === "tr open-able")!;
    expect(button.props["aria-expanded"]).toBe(false);
    const badge = elements(button).find((e) => e.props["className"] === "m bad");
    expect(badge?.props["children"]).toBe("exit 1");
    // Detail is not mounted until clicked.
    expect(elements(ui.tree).some((e) => typeof e.type === "function" && (e.type as { name: string }).name === "Detail")).toBe(false);

    (button.props["onClick"] as () => void)();
    const expandedButton = elements(ui.tree).find((e) => e.type === "button" && e.props["className"] === "tr open-able")!;
    expect(expandedButton.props["aria-expanded"]).toBe(true);
    expect(elements(ui.tree).some((e) => typeof e.type === "function" && (e.type as { name: string }).name === "Detail")).toBe(true);
    ui.unmount();
  });

  it("shows a red failed badge on failed calls even when resultSummary is null", () => {
    const call: ChatToolCall = toolCall("t-fail-null", "bash", "Bash", "false", {
      state: "failed",
      resultSummary: null,
      detail: { type: "text", text: "traceback line 1\ntraceback line 2" },
    });
    const ui = new HookHost(ToolRow as (props: object) => unknown, { call });
    ui.render();
    const badge = elements(ui.tree).find((e) => e.props["className"] === "m bad");
    expect(badge?.props["children"]).toBe("failed");
    ui.unmount();
  });

  it("starts slash command rows collapsed by default and opens on click", () => {
    const call: ChatToolCall = toolCall("cmd-1", "bash", commandRowToolName, "/context", {
      isUserShell: true,
      state: "ok",
      detail: { type: "text", text: linesOf(20, "ctx").join("\n") },
    });
    const ui = new HookHost(ToolRow as (props: object) => unknown, { call });
    ui.render();
    const button = elements(ui.tree).find((e) => e.type === "button" && e.props["className"] === "tr open-able")!;
    expect(button.props["aria-expanded"]).toBe(false);
    expect(elements(ui.tree).some((e) => typeof e.type === "function" && (e.type as { name: string }).name === "Detail")).toBe(false);

    (button.props["onClick"] as () => void)();
    expect(elements(ui.tree).find((e) => e.type === "button" && e.props["className"] === "tr open-able")!.props["aria-expanded"]).toBe(true);
    expect(elements(ui.tree).some((e) => typeof e.type === "function" && (e.type as { name: string }).name === "Detail")).toBe(true);
    ui.unmount();
  });

  it("sanitizes multiline heredoc targets to a single line for display and hover title", () => {
    const heredoc = "cat <<'EOF' > /tmp/out.txt\nfirst body line\nsecond body line\nEOF";
    expect(summarizeToolTarget(heredoc)).toBe("cat <<'EOF' > /tmp/out.txt");
    expect(summarizeToolTarget("\n\n  python3   - <<'PY'\r\nprint(1)\r\nPY")).toBe("python3 - <<'PY'");
    expect(summarizeToolTarget("a".repeat(250))).toBe("a".repeat(200) + "…");

    const call: ChatToolCall = toolCall("t-heredoc", "bash", "Bash", heredoc, {
      state: "ok",
      detail: { type: "bash", bash: bashDetail(heredoc, ["done"], 0) },
    });
    const ui = new HookHost(ToolRow as (props: object) => unknown, { call });
    ui.render();
    const button = elements(ui.tree).find((e) => e.type === "button")!;
    expect(button.props["title"]).toBe("cat <<'EOF' > /tmp/out.txt");
    expect(String(button.props["title"])).not.toContain("\n");
    const target = elements(button).find((e) => e.props["className"] === "tg2")!;
    expect(target.props["children"]).toBe("cat <<'EOF' > /tmp/out.txt");
    ui.unmount();
  });

  it("offers Show full command / Show full output / Show less on tall expanded tool details", () => {
    const longCommand = linesOf(toolDetailMaxLines + 5, "echo step").join("\n");
    const bashCall = toolCall("t-long-cmd", "bash", "Bash", longCommand, {
      state: "ok",
      detail: { type: "bash", bash: bashDetail(longCommand, ["ok"], 0) },
    });
    const ui = new HookHost(ToolRow as (props: object) => unknown, { call: bashCall });
    ui.render();
    (elements(ui.tree).find((e) => e.type === "button")!.props["onClick"] as () => void)();
    const detailEl = elements(ui.tree).find((e) => typeof e.type === "function" && (e.type as { name: string }).name === "Detail")!;
    const detail = new HookHost(detailEl.type as (props: object) => unknown, detailEl.props);
    detail.render();
    expect(elements(detail.tree).find((e) => e.props["className"] === "tblock")).toBeDefined();
    const toggle = elements(detail.tree).find((e) => e.type === "button" && e.props["className"] === "bubble-more detail-more")!;
    expect(toggle.props["children"]).toBe("Show full command");
    expect(toggle.props["aria-expanded"]).toBe(false);

    (toggle.props["onClick"] as () => void)();
    expect(elements(detail.tree).find((e) => e.props["className"] === "tblock expanded")).toBeDefined();
    const less = elements(detail.tree).find((e) => e.type === "button" && e.props["className"] === "bubble-more detail-more")!;
    expect(less.props["children"]).toBe("Show less");
    expect(less.props["aria-expanded"]).toBe(true);
    detail.unmount();
    ui.unmount();

    // Long search output uses "Show full output".
    const searchCall = toolCall("t-search", "search", "Grep", "foo", {
      state: "ok",
      detail: { type: "search", search: searchDetail("foo", linesOf(toolDetailMaxLines + 3, "src/file")) },
    });
    const searchRow = new HookHost(ToolRow as (props: object) => unknown, { call: searchCall });
    searchRow.render();
    (elements(searchRow.tree).find((e) => e.type === "button")!.props["onClick"] as () => void)();
    const searchDetailEl = elements(searchRow.tree).find((e) => typeof e.type === "function" && (e.type as { name: string }).name === "Detail")!;
    const searchDetailUi = new HookHost(searchDetailEl.type as (props: object) => unknown, searchDetailEl.props);
    searchDetailUi.render();
    expect(elements(searchDetailUi.tree).find((e) => e.props["className"] === "bubble-more detail-more")?.props["children"]).toBe("Show full output");
    searchDetailUi.unmount();
    searchRow.unmount();

    // Long plan offers "Show full output" and toggles `.plan.expanded`.
    const planCall = toolCall("t-plan", "plan", "TodoWrite", "Plan", {
      state: "ok",
      detail: { type: "plan", steps: linesOf(toolPlanMaxSteps + 2, "step").map((text) => ({ text, status: "pending" as const })) },
    });
    const planRow = new HookHost(ToolRow as (props: object) => unknown, { call: planCall });
    planRow.render();
    (elements(planRow.tree).find((e) => e.type === "button")!.props["onClick"] as () => void)();
    const planDetailEl = elements(planRow.tree).find((e) => typeof e.type === "function" && (e.type as { name: string }).name === "Detail")!;
    const planDetailUi = new HookHost(planDetailEl.type as (props: object) => unknown, planDetailEl.props);
    planDetailUi.render();
    expect(elements(planDetailUi.tree).find((e) => e.props["className"] === "plan")).toBeDefined();
    const planToggle = elements(planDetailUi.tree).find((e) => e.props["className"] === "bubble-more detail-more")!;
    expect(planToggle.props["children"]).toBe("Show full output");
    (planToggle.props["onClick"] as () => void)();
    expect(elements(planDetailUi.tree).find((e) => e.props["className"] === "plan expanded")).toBeDefined();
    planDetailUi.unmount();
    planRow.unmount();
  });

  it("caps .tblock, .dcard .db, and .plan at 240px and enables content-visibility on .turn", () => {
    const chatCss = css("chat.css");
    expect(rule(chatCss, ".tblock")).toMatch(/max-height:\s*240px/);
    expect(rule(chatCss, ".tblock")).toMatch(/overflow-y:\s*auto/);
    expect(rule(chatCss, ".dcard .db")).toMatch(/max-height:\s*240px/);
    expect(rule(chatCss, ".dcard .db")).toMatch(/overflow-y:\s*auto/);
    expect(rule(chatCss, ".plan")).toMatch(/max-height:\s*240px/);
    expect(rule(chatCss, ".plan")).toMatch(/overflow-y:\s*auto/);
    expect(rule(chatCss, ".turn")).toMatch(/content-visibility:\s*auto/);
    expect(rule(chatCss, ".turn")).toMatch(/contain-intrinsic-size:\s*auto 120px/);
  });
});

describe("Markdown CodeBlock: folds blocks over 12 lines to 8 lines", () => {
  it("leaves blocks of 12 lines or fewer fully visible with no toggle button", () => {
    const text = linesOf(codeBlockFoldThreshold, "const v").join("\n");
    const ui = new HookHost(CodeBlock as (props: object) => unknown, { language: "ts", text, onCopy: () => undefined });
    ui.render();
    const pre = elements(ui.tree).find((e) => e.type === "pre")!;
    expect(pre.props["className"]).toBe("md-code-b");
    expect(elements(ui.tree).find((e) => e.props["className"] === "md-code-toggle")).toBeUndefined();
    const highlighted = elements(pre).find((e) => typeof e.type === "function")!;
    expect(highlighted.props["text"]).toBe(text);
    ui.unmount();
  });

  it("folds blocks over 12 lines to 8 lines, preserves full Copy, and expands on click", () => {
    const allLines = linesOf(20, "const row");
    const fullText = allLines.join("\n");
    const previewText = allLines.slice(0, codeBlockFoldPreviewLines).join("\n");
    const copied: string[] = [];
    const ui = new HookHost(CodeBlock as (props: object) => unknown, { language: "ts", text: fullText, onCopy: (t: string) => copied.push(t) });
    ui.render();

    const pre = elements(ui.tree).find((e) => e.type === "pre")!;
    expect(pre.props["className"]).toBe("md-code-b folded");
    const highlighted = elements(pre).find((e) => typeof e.type === "function")!;
    expect(highlighted.props["text"]).toBe(previewText);
    expect(highlighted.props["language"]).toBe("ts");

    const toggle = elements(ui.tree).find((e) => e.props["className"] === "md-code-toggle")!;
    expect(toggle.props["aria-expanded"]).toBe(false);
    expect(toggle.props["children"]).toBe("Show all (20 lines)");

    // Copy while folded still copies the entire block.
    const copyBtn = elements(ui.tree).find((e) => e.type === "button" && e.props["aria-label"] === "Copy code")!;
    (copyBtn.props["onClick"] as () => void)();
    expect(copied).toEqual([fullText]);

    // Click toggle expands to all 20 lines.
    (elements(ui.tree).find((e) => e.props["className"] === "md-code-toggle")!.props["onClick"] as () => void)();
    const openPre = elements(ui.tree).find((e) => e.type === "pre")!;
    expect(openPre.props["className"]).toBe("md-code-b");
    expect(elements(openPre).find((e) => typeof e.type === "function")!.props["text"]).toBe(fullText);
    const lessBtn = elements(ui.tree).find((e) => e.props["className"] === "md-code-toggle")!;
    expect(lessBtn.props["aria-expanded"]).toBe(true);
    expect(lessBtn.props["children"]).toBe("Show less");

    // Click again folds back to 8 lines.
    (lessBtn.props["onClick"] as () => void)();
    expect(elements(ui.tree).find((e) => e.type === "pre")!.props["className"]).toBe("md-code-b folded");
    ui.unmount();

    const mdCss = css("markdown.css");
    expect(rule(mdCss, ".md-code-b.folded")).toMatch(/mask-image:/);
  });
});

describe("NeedsCard: caps tall command, parameter, and unmatched blocks to 8 lines", () => {
  const host = { id: "box", name: "build-box", state: "connected" } as unknown as HostView;
  const bridge: Pick<HerdrDesktopBridge, "listPrompts" | "onPromptsChanged" | "answerPrompt"> = {
    listPrompts: () => Promise.resolve([]),
    onPromptsChanged: () => () => undefined,
    answerPrompt: () => Promise.resolve({ type: "sent", label: "Yes" }),
  };

  beforeEach(() => {
    vi.stubGlobal("window", { herdrDesktop: bridge, addEventListener: () => undefined, removeEventListener: () => undefined });
  });

  afterEach(() => {
    needsCards.receive([]);
    vi.unstubAllGlobals();
  });

  const panePrompt = (reading: PanePrompt["reading"]): PanePrompt => ({
    hostId: "box",
    paneId: "w1:p1",
    episode: "e1",
    incarnation: 1,
    connection: 1,
    epoch: 1,
    reading,
    quiet: false,
    cleared: false,
  });

  it("caps tall Grok command to 8 lines with Show all / Show less while keeping all option buttons reachable", () => {
    const cmdLines = linesOf(25, "echo grok-step");
    const grokScreen = [
      "┃ › Run long script",
      `┃ │ ${cmdLines[0]}`,
      ...cmdLines.slice(1).map((line) => `┃   ${line}`),
      "┃",
      "┃ 1 (○) Yes, and don't ask again for anything (always-approve mode)",
      "┃ 2 (●) Yes, proceed",
      "┃ 3 (○) No, reject (type to add feedback)",
      "",
      "1/3:select │ Tab:next option",
    ].join("\n");
    const reading = matchPrompt(grokScreen, "w1:p1", "grok");
    expect(reading.type).toBe("matched");
    needsCards.receive([panePrompt(reading)]);

    const row = { paneID: "w1:p1", isAgent: true, status: "blocked", kind: "grok", name: "grok" } as unknown as SidebarRow;
    const card = new HookHost(NeedsCard as (props: object) => unknown, { host, row, onShowTerminal: () => undefined });
    card.render();

    // All 3 option buttons stay immediately rendered.
    const opts = elements(card.tree).filter((e) => e.type === "button" && typeof e.props["className"] === "string" && (e.props["className"] as string).startsWith("nc-opt"));
    expect(opts.map((e) => e.props["data-key"])).toEqual(["1", "2", "3"]);

    // Command block is capped via CappedPre.
    const cappedEl = elements(card.tree).find((e) => typeof e.type === "function" && (e.type as { name: string }).name === "CappedPre")!;
    const capped = new HookHost(cappedEl.type as (props: object) => unknown, cappedEl.props);
    capped.render();
    const pre = elements(capped.tree).find((e) => e.type === "pre")!;
    expect(pre.props["className"]).toBe("nc-cmd capped");
    expect(textOf(pre).split("\n")).toHaveLength(cardBlockMaxLines);
    const btn = elements(capped.tree).find((e) => e.type === "button")!;
    expect(btn.props["children"]).toBe("Show all");
    expect(btn.props["aria-expanded"]).toBe(false);

    (btn.props["onClick"] as () => void)();
    const openPre = elements(capped.tree).find((e) => e.type === "pre")!;
    expect(openPre.props["className"]).toBe("nc-cmd expanded");
    expect(textOf(openPre).split("\n")).toHaveLength(25);
    expect(elements(capped.tree).find((e) => e.type === "button")!.props["children"]).toBe("Show less");

    capped.unmount();
    card.unmount();
  });

  it("caps tall Codex parameters to 8 lines with Show all / Show less", () => {
    const paramRows = linesOf(14, "Param");
    const codexScreen = [
      "  Field 1/1",
      "  Allow Calendar to create an event",
      "",
      ...paramRows.map((p) => `  ${p}: value`),
      "",
      "  › 1. Allow   Run the tool and continue",
      "    2. Cancel  Cancel this tool call",
      "  enter to submit | esc to cancel",
    ].join("\n");
    const reading = matchPrompt(codexScreen, "w1:p1", "codex");
    expect(reading.type).toBe("matched");
    needsCards.receive([panePrompt(reading)]);

    const row = { paneID: "w1:p1", isAgent: true, status: "blocked", kind: "codex", name: "codex" } as unknown as SidebarRow;
    const card = new HookHost(NeedsCard as (props: object) => unknown, { host, row, onShowTerminal: () => undefined });
    card.render();
    const cappedEl = elements(card.tree).find((e) => typeof e.type === "function" && (e.type as { name: string }).name === "CappedPre")!;
    const capped = new HookHost(cappedEl.type as (props: object) => unknown, cappedEl.props);
    capped.render();
    expect(elements(capped.tree).find((e) => e.type === "pre")!.props["className"]).toBe("nc-params capped");
    expect(textOf(elements(capped.tree).find((e) => e.type === "pre")!).split("\n")).toHaveLength(cardBlockMaxLines);
    expect(elements(capped.tree).find((e) => e.type === "button")!.props["children"]).toBe("Show all");
    capped.unmount();
    card.unmount();
  });

  it("caps tall unmatched lines to 8 lines with Show all / Show less and keeps Answer in Terminal visible", () => {
    const manyLines = linesOf(16, "unmatched row");
    needsCards.receive([panePrompt({ type: "unmatched", lines: manyLines })]);
    const row = { paneID: "w1:p1", isAgent: true, status: "blocked", kind: "claude", name: "claude" } as unknown as SidebarRow;
    const card = new HookHost(NeedsCard as (props: object) => unknown, { host, row, onShowTerminal: () => undefined });
    card.render();
    expect(elements(card.tree).some((e) => e.props["className"] === "btn sm nc-term")).toBe(true);
    const cappedEl = elements(card.tree).find((e) => typeof e.type === "function" && (e.type as { name: string }).name === "CappedPre")!;
    const capped = new HookHost(cappedEl.type as (props: object) => unknown, cappedEl.props);
    capped.render();
    expect(elements(capped.tree).find((e) => e.type === "pre")!.props["className"]).toBe("nc-lines capped");
    expect(textOf(elements(capped.tree).find((e) => e.type === "pre")!).split("\n")).toHaveLength(cardBlockMaxLines);
    expect(elements(capped.tree).find((e) => e.type === "button")!.props["children"]).toBe("Show all");
    capped.unmount();
    card.unmount();

    const ncCss = css("needs-card.css");
    expect(rule(ncCss, ".nc-cmd.capped")).toMatch(/max-height:\s*160px/);
    expect(rule(ncCss, ".nc-params.capped")).toMatch(/max-height:\s*160px/);
    expect(rule(ncCss, ".nc-lines.capped")).toMatch(/max-height:\s*160px/);
  });
});

describe("SubagentsRow: collapses finished groups by default, keeps running groups open", () => {
  const makeAgent = (id: string, state: ChatSubagent["state"]): ChatSubagent => ({
    id,
    description: `Task ${id}`,
    type: "Explore",
    background: false,
    name: null,
    agentID: null,
    prompt: "p",
    state,
    startedAt: 1,
    finishedAt: state === "running" ? null : 10,
    report: state === "running" ? null : `Report for ${id}`,
    step: state === "running" ? "Read foo.ts" : null,
  });

  it("starts collapsed when all subagents are finished and expands/collapses on header click", () => {
    const group: ChatSubagents = { id: "g-done", agents: [makeAgent("a1", "done"), makeAgent("a2", "failed")], time: 1 };
    const ui = new HookHost(SubagentsRow as (props: object) => unknown, { group, renderText: (t: string) => t });
    ui.render();

    const header = elements(ui.tree).find((e) => e.type === "button" && e.props["className"] === "tr open-able sub-head")!;
    expect(header.props["aria-expanded"]).toBe(false);
    expect(textOf(header)).toContain("1 agent done · 1 failed");
    expect(elements(ui.tree).find((e) => e.props["className"] === "sub-list")).toBeUndefined();

    // Expand on click.
    (header.props["onClick"] as () => void)();
    expect(elements(ui.tree).find((e) => e.props["className"] === "tr open-able sub-head")!.props["aria-expanded"]).toBe(true);
    expect(elements(ui.tree).find((e) => e.props["className"] === "sub-list")).toBeDefined();
    expect(elements(ui.tree).filter((e) => typeof e.type === "function" && (e.type as { name: string }).name === "SubagentLine")).toHaveLength(2);

    // Collapse again on click.
    (elements(ui.tree).find((e) => e.props["className"] === "tr open-able sub-head")!.props["onClick"] as () => void)();
    expect(elements(ui.tree).find((e) => e.props["className"] === "sub-list")).toBeUndefined();
    ui.unmount();
  });

  it("starts expanded while any subagent is running and allows manual collapse", () => {
    const group: ChatSubagents = { id: "g-run", agents: [makeAgent("a1", "running"), makeAgent("a2", "done")], time: 1 };
    const ui = new HookHost(SubagentsRow as (props: object) => unknown, { group, renderText: (t: string) => t });
    ui.render();

    const header = elements(ui.tree).find((e) => e.type === "button" && e.props["className"] === "tr open-able sub-head")!;
    expect(header.props["aria-expanded"]).toBe(true);
    expect(elements(ui.tree).find((e) => e.props["className"] === "sub-list")).toBeDefined();

    // Manual collapse while running works too.
    (header.props["onClick"] as () => void)();
    expect(elements(ui.tree).find((e) => e.props["className"] === "sub-list")).toBeUndefined();
    ui.unmount();
  });
});
