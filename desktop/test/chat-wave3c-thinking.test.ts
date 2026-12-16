import { describe, expect, it } from "vitest";

import { ChatTimelineBuilder } from "../src/shared/chat/builder";
import { ChatLiveMerge, ChatLiveScreen } from "../src/shared/chat/live-screen";
import { endingRunningTurn, turnRows, type ChatToolCall, type ChatTurn } from "../src/shared/chat/model";
import { TranscriptParser } from "../src/shared/chat/parser";
import { thinkingHeaderLabel, thinkingPreviewLine } from "../src/renderer/chat/ThinkingRow";

function call(id: string, kind: ChatToolCall["kind"], target: string, state: ChatToolCall["state"] = "running", time = 10): ChatToolCall {
  return {
    id,
    kind,
    toolName: kind === "read" ? "Read" : kind === "edit" ? "Edit" : "Bash",
    target,
    resultSummary: null,
    state,
    detail: { type: "none" },
    time,
    finishedAt: null,
    moreCalls: 0,
    isUserShell: false,
    program: null,
  };
}

describe("Wave 3C: thinking model, builder, and folding", () => {
  it("coalesces streaming thinking chunks, settles on next non-thinking item, and computes duration", () => {
    const builder = new ChatTimelineBuilder();
    builder.apply([
      { type: "userMessage", message: { id: "u1", text: "Check tests", time: 1_000, attachments: [] } },
      { type: "agentThinkingChunk", thinking: { id: "th1", text: "Checking ", time: 1_002, streaming: true } },
      { type: "agentThinkingChunk", thinking: { id: "th2", text: "the parser.", time: 1_005, streaming: true } },
    ]);

    const during = builder.timeline.turns[0]!;
    expect(during.items).toHaveLength(2);
    expect(during.items[1]).toMatchObject({
      type: "thinking",
      value: { id: "th1", text: "Checking the parser.", streaming: true, finishedAt: 1_005 },
    });

    builder.apply([{ type: "agentText", text: { id: "a1", markdown: "All green.", time: 1_007 } }]);
    const after = builder.timeline.turns[0]!;
    expect(after.items[1]).toMatchObject({
      type: "thinking",
      value: { id: "th1", text: "Checking the parser.", streaming: false, finishedAt: 1_005 },
    });
  });

  it("supports replace upserts for agentThinkingChunk and agentTextChunk without duplicating", () => {
    const builder = new ChatTimelineBuilder();
    builder.apply([
      { type: "userMessage", message: { id: "u1", text: "Hi", time: 100, attachments: [] } },
      { type: "agentThinkingChunk", thinking: { id: "agy-1-thinking", text: "Step one", time: 101, streaming: true }, replace: true },
      { type: "agentTextChunk", text: { id: "agy-1-text", markdown: "Half ", time: 101 }, progress: false, replace: true },
    ]);
    builder.apply([
      {
        type: "agentThinkingChunk",
        thinking: { id: "agy-1-thinking", text: "Step one and two", time: 101, finishedAt: 104, streaming: false },
        replace: true,
      },
      { type: "agentTextChunk", text: { id: "agy-1-text", markdown: "Half and full.", time: 104 }, progress: false, replace: true },
    ]);

    const turn = builder.timeline.turns[0]!;
    expect(turn.items).toHaveLength(3);
    expect(turn.items[1]).toMatchObject({ type: "thinking", value: { id: "agy-1-thinking", text: "Step one and two", streaming: false, finishedAt: 104 } });
    expect(turn.items[2]).toMatchObject({ type: "agentText", value: { id: "agy-1-text", markdown: "Half and full." } });
  });

  it("settles streaming thinking when endingRunningTurn runs", () => {
    const builder = new ChatTimelineBuilder();
    builder.apply([
      { type: "userMessage", message: { id: "u1", text: "Think", time: 10, attachments: [] } },
      { type: "agentThinkingChunk", thinking: { id: "th1", text: "Working...", time: 12, streaming: true } },
    ]);
    const settled = endingRunningTurn(builder.timeline);
    expect(settled.turns[0]!.isFinished).toBe(true);
    expect(settled.turns[0]!.items[1]).toMatchObject({ type: "thinking", value: { streaming: false } });
  });

  it("does not split folded tool call groups around a thinking item", () => {
    const builder = new ChatTimelineBuilder();
    builder.apply([
      { type: "userMessage", message: { id: "u1", text: "Inspect", time: 1, attachments: [] } },
      { type: "toolStarted", call: call("c1", "read", "a.ts", "running", 2) },
      { type: "toolFinished", id: "c1", output: { text: "10 lines", isError: false, exitCode: null, isRunning: false }, time: 3 },
      { type: "agentThinking", thinking: { id: "th1", text: "Now check b.ts", time: 4, streaming: false } },
      { type: "toolStarted", call: call("c2", "read", "b.ts", "running", 5) },
      { type: "toolFinished", id: "c2", output: { text: "20 lines", isError: false, exitCode: null, isRunning: false }, time: 6 },
      { type: "agentText", text: { id: "a1", markdown: "Done.", time: 7 } },
      { type: "turnCompleted", time: 7, duration: null },
    ]);

    const rows = turnRows(builder.timeline.turns[0]!);
    const folds = rows.filter((row) => row.type === "folded");
    expect(folds).toHaveLength(1);
    if (folds[0]?.type === "folded") {
      expect(folds[0].folded.calls.map((c) => c.id)).toEqual(["c1", "c2"]);
    }
  });

  it("folds three or more completed tool calls in a running turn while keeping the active call prominent", () => {
    const builder = new ChatTimelineBuilder();
    builder.apply([
      { type: "userMessage", message: { id: "u1", text: "Work", time: 1, attachments: [] } },
      { type: "toolStarted", call: call("c1", "read", "a.ts", "running", 2) },
      { type: "toolFinished", id: "c1", output: { text: "5 lines", isError: false, exitCode: null, isRunning: false }, time: 3 },
      { type: "toolStarted", call: call("c2", "read", "b.ts", "running", 4) },
      { type: "toolFinished", id: "c2", output: { text: "5 lines", isError: false, exitCode: null, isRunning: false }, time: 5 },
      { type: "toolStarted", call: call("c3", "edit", "c.ts", "running", 6) },
      { type: "toolFinished", id: "c3", output: { text: "+1", isError: false, exitCode: null, isRunning: false }, time: 7 },
      { type: "toolStarted", call: call("c4", "bash", "npm test", "running", 8) },
    ]);

    const turn = builder.timeline.turns[0]!;
    expect(turn.isFinished).toBe(false);
    const rows = turnRows(turn);
    expect(rows.map((row) => row.type)).toEqual(["item", "folded", "item"]);
    if (rows[1]?.type === "folded") {
      expect(rows[1].folded.calls.map((c) => c.id)).toEqual(["c1", "c2", "c3"]);
    }
    if (rows[2]?.type === "item") {
      expect(rows[2].item.type).toBe("toolCall");
      if (rows[2].item.type === "toolCall") {
        expect(rows[2].item.value.id).toBe("c4");
        expect(rows[2].item.value.state).toBe("running");
      }
    }
  });
});

describe("Wave 3C: multi-CLI thinking parsers", () => {
  it("Claude: skips empty/signature thinking, emits agentThinking for standard thinking, keeps updates as progress", () => {
    const parser = new TranscriptParser("claude");
    const empty = JSON.stringify({
      type: "assistant",
      uuid: "a0",
      timestamp: "2026-11-01T02:00:00Z",
      message: { role: "assistant", content: [{ type: "thinking", thinking: "", signature: "sig123" }] },
    });
    const standard = JSON.stringify({
      type: "assistant",
      uuid: "a1",
      timestamp: "2026-11-01T02:00:01Z",
      message: { role: "assistant", content: [{ type: "thinking", thinking: "Inspecting the build." }] },
    });
    const updates = JSON.stringify({
      type: "assistant",
      uuid: "a2",
      timestamp: "2026-11-01T02:00:02Z",
      thinkingDisplay: "updates",
      message: { role: "assistant", content: [{ type: "thinking", thinking: "Running tests now." }] },
    });

    expect(parser.parse(empty).events).toEqual([]);
    expect(parser.parse(standard).events).toMatchObject([{ type: "agentThinking", thinking: { text: "Inspecting the build.", streaming: false } }]);
    expect(parser.parse(updates).events).toMatchObject([{ type: "agentProgress", text: { markdown: "Running tests now." } }]);
  });

  it("Codex: parses reasoning summaries, dedupes identical consecutive event_msg reasoning, and maps commentary to progress", () => {
    const parser = new TranscriptParser("codex");
    const r1 = JSON.stringify({
      timestamp: "2026-11-01T02:00:01Z",
      type: "response_item",
      payload: { type: "reasoning", id: "r1", summary: [{ type: "summary_text", text: "Check the parser first." }] },
    });
    const dup = JSON.stringify({
      timestamp: "2026-11-01T02:00:02Z",
      type: "event_msg",
      payload: { type: "agent_reasoning", text: "Check the parser first." },
    });
    const r2 = JSON.stringify({
      timestamp: "2026-11-01T02:00:03Z",
      type: "event_msg",
      payload: { type: "agent_reasoning", text: "Now inspect tests." },
    });
    const commentary = JSON.stringify({
      timestamp: "2026-11-01T02:00:04Z",
      type: "response_item",
      payload: { type: "message", role: "assistant", id: "m1", phase: "commentary", content: [{ type: "output_text", text: "Opening test file." }] },
    });

    expect(parser.parse(r1).events).toMatchObject([{ type: "agentThinking", thinking: { text: "Check the parser first." } }]);
    expect(parser.parse(dup).events).toEqual([]);
    expect(parser.parse(r2).events).toMatchObject([{ type: "agentThinking", thinking: { text: "Now inspect tests." } }]);
    expect(parser.parse(commentary).events).toMatchObject([{ type: "agentProgress", text: { markdown: "Opening test file." } }]);
  });

  it("Antigravity: upserts RUNNING to DONE PLANNER_RESPONSE without duplicating thinking or reply", () => {
    const parser = new TranscriptParser("antigravity");
    const builder = new ChatTimelineBuilder();
    const lines = [
      JSON.stringify({ step_index: 0, source: "USER_EXPLICIT", type: "USER_INPUT", status: "DONE", created_at: "2026-11-20T02:47:15Z", content: "<USER_REQUEST>Say hi</USER_REQUEST>" }),
      JSON.stringify({ step_index: 1, source: "MODEL", type: "PLANNER_RESPONSE", status: "RUNNING", created_at: "2026-11-20T02:47:16Z", thinking: "Planning reply", content: "Hello" }),
      JSON.stringify({ step_index: 1, source: "MODEL", type: "PLANNER_RESPONSE", status: "DONE", created_at: "2026-11-20T02:47:16Z", completed_at: "2026-11-20T02:47:18Z", thinking: "Planning reply carefully", content: "Hello world!" }),
    ];
    for (const line of lines) builder.apply(parser.parse(line).events);
    const turn = builder.timeline.turns[0]!;
    expect(turn.isFinished).toBe(true);
    expect(turn.items).toHaveLength(3);
    expect(turn.items[1]).toMatchObject({ type: "thinking", value: { text: "Planning reply carefully", streaming: false } });
    expect(turn.items[2]).toMatchObject({ type: "agentText", value: { markdown: "Hello world!" } });
  });
});

describe("Wave 3C: agy live screen and thinkingRow dedup", () => {
  it("extracts thinking and streamed reply from agy working screen and retires live thinking when landed", () => {
    const rule = "─".repeat(40);
    const screen = [
      "> Say hi",
      "",
      "○ Thought for 3.2s (Initial plan is to execute)",
      "  Hello from agy",
      "  streaming live.",
      "",
      "⡿  Generating...",
      rule,
      "> ",
      rule,
      "  esc to cancel",
    ].join("\n");

    const block = ChatLiveScreen.block(screen, "agy");
    expect(block).toEqual({
      text: "",
      finished: false,
      drawing: "agy",
      thinking: "Initial plan is to execute",
    });

    const merge = new ChatLiveMerge();
    const emptyTurn: ChatTurn = {
      id: "t1",
      items: [{ type: "user", value: { id: "u1", text: "Say hi", time: null, attachments: [] } }],
      startedAt: null,
      lastEventAt: null,
      endedAt: null,
      reportedDuration: null,
      isFinished: false,
      isPartial: false,
    };
    const timelineBefore = { turns: [emptyTurn], title: null, earlier: "none" as const, newerWaiting: false };
    merge.update(block, timelineBefore, true);
    expect(merge.thinkingRow(timelineBefore)).toBe("Initial plan is to execute");
    expect(merge.row(timelineBefore)).toBeNull();

    const landedTurn: ChatTurn = {
      ...emptyTurn,
      items: [
        ...emptyTurn.items,
        { type: "thinking", value: { id: "th1", text: "Initial plan is to execute the command and reply.", time: null, streaming: false } },
      ],
    };
    const timelineLanded = { ...timelineBefore, turns: [landedTurn] };
    expect(merge.thinkingRow(timelineLanded)).toBeNull();
    expect(merge.row(timelineLanded)).toBeNull();
  });

  it("does not leak multiline user prompt continuation lines as agy assistant reply", () => {
    const rule = "─".repeat(60);
    const workingScreen = [
      "> should the setting look this carry? UI work send to",
      "  opus imo",
      "",
      "  or carry in general in the app does it make sense anywhere?",
      "",
      "⠋ Working...",
      rule,
      "> ",
      rule,
      "  esc to cancel",
    ].join("\n");

    expect(ChatLiveScreen.block(workingScreen, "agy")).toBeNull();

    const thinkingScreen = [
      "> should the setting look this carry? UI work send to",
      "  opus imo",
      "",
      "  or carry in general in the app does it make sense anywhere?",
      "",
      "⠋ Thinking...",
      rule,
      "> ",
      rule,
      "  esc to cancel",
    ].join("\n");

    expect(ChatLiveScreen.block(thinkingScreen, "agy")).toEqual({
      text: "",
      finished: false,
      drawing: "agy",
      thinking: "Thinking...",
    });

    const afterThoughtScreen = [
      "> should the setting look this carry? UI work send to",
      "  opus imo",
      "",
      "  or carry in general in the app does it make sense anywhere?",
      "",
      "○ Thought for 1.8s (Weighing options)",
      "  I would keep UI work on Opus.",
      "",
      "⡿  Generating...",
      rule,
      "> ",
      rule,
      "  esc to cancel",
    ].join("\n");

    expect(ChatLiveScreen.block(afterThoughtScreen, "agy")).toEqual({
      text: "",
      finished: false,
      drawing: "agy",
      thinking: "Weighing options",
    });

    const afterToolScreen = [
      "> should the setting look this carry? UI work send to",
      "  opus imo",
      "",
      "  or carry in general in the app does it make sense anywhere?",
      "",
      "● Ran (ls -la)",
      "  README.md",
      "",
      "  Checked the layout.",
      "",
      "⡿  Generating...",
      rule,
      "> ",
      rule,
      "  esc to cancel",
    ].join("\n");

    expect(ChatLiveScreen.block(afterToolScreen, "agy")).toBeNull();
  });

  it("formats ThinkingRow header labels and preview lines cleanly", () => {
    expect(thinkingHeaderLabel({ id: "t1", text: "Inspecting", time: 10, streaming: true })).toBe("Thinking...");
    expect(thinkingHeaderLabel({ id: "t2", text: "Inspecting", time: 10, finishedAt: 14, streaming: false })).toBe("Thought for 4s");
    expect(thinkingHeaderLabel({ id: "t3", text: "Inspecting", time: 10, finishedAt: 10.2, streaming: false })).toBe("Thought");
    expect(thinkingHeaderLabel({ id: "t4", text: "Inspecting", time: null, streaming: false })).toBe("Thought");
    expect(thinkingPreviewLine("\n**Plan**: check tests\nsecond line")).toBe("Plan: check tests");
    expect(thinkingPreviewLine("Thinking...")).toBeNull();
  });
});
