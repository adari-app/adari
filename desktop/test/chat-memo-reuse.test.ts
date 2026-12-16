// Chat streaming stability: completed turns and unchanged items retain their object
// references across timeline updates, and Markdown / CodeBlock are wrapped in React.memo
// so React skips re-rendering unchanged subtrees.

import { describe, expect, it } from "vitest";

import { makeTurn, type ChatItem, type ChatTimeline, type ChatTurn } from "../src/shared/chat/model";
import type { ChatUpdateEvent, HerdrDesktopBridge } from "../src/shared/ipc-contract";
import { chatUpdates, reuseUnchangedTurns } from "../src/renderer/chat/chat-state";
import { CodeBlock, Markdown } from "../src/renderer/chat/Markdown";

const REACT_MEMO_TYPE = Symbol.for("react.memo");

function userItem(id: string, text: string): ChatItem {
  return { type: "user", value: { id, text, time: 1_700_000_000, attachments: [] } };
}

function assistantItem(id: string, markdown: string): ChatItem {
  return { type: "agentText", value: { id, markdown, time: 1_700_000_001 } };
}

function agentsItem(id: string, state: "running" | "done", step: string | null): ChatItem {
  return {
    type: "agents",
    value: {
      id,
      time: 1_700_000_002,
      agents: [
        {
          id: "sub-1",
          description: "Explore repo",
          type: "explorer",
          background: true,
          name: "explorer",
          agentID: "agent-1",
          prompt: "Inspect files",
          state,
          startedAt: 1_700_000_002,
          finishedAt: state === "done" ? 1_700_000_008 : null,
          report: state === "done" ? "Done" : null,
          step,
        },
      ],
    },
  };
}

function turn(id: string, items: ChatItem[], isFinished: boolean): ChatTurn {
  return makeTurn(id, {
    items,
    startedAt: 1_700_000_000,
    lastEventAt: 1_700_000_005,
    endedAt: isFinished ? 1_700_000_005 : null,
    isFinished,
  });
}

function timeline(turns: ChatTurn[]): ChatTimeline {
  return { turns, title: null, earlier: "none", newerWaiting: false };
}

describe("chat turn and item structural reuse", () => {
  it("preserves completed turn and unchanged earlier item references during streaming", () => {
    const first = turn("t1", [userItem("u1", "Hello"), assistantItem("a1", "Hi there")], true);
    const second = turn("t2", [userItem("u2", "Check tests"), assistantItem("a2", "All green")], true);
    const thirdInitial = turn("t3", [userItem("u3", "Stream next"), assistantItem("a3", "Part 1")], false);

    // Simulate a fresh IPC payload deserializing every object anew with an updated trailing turn.
    const nextPayload = timeline([
      turn("t1", [userItem("u1", "Hello"), assistantItem("a1", "Hi there")], true),
      turn("t2", [userItem("u2", "Check tests"), assistantItem("a2", "All green")], true),
      turn("t3", [userItem("u3", "Stream next"), assistantItem("a3", "Part 1 and Part 2")], false),
    ]);

    const reused = reuseUnchangedTurns(timeline([first, second, thirdInitial]), nextPayload);
    expect(reused.turns[0]).toBe(first);
    expect(reused.turns[1]).toBe(second);
    expect(reused.turns[2]).not.toBe(thirdInitial);
    // Unchanged earlier item inside the growing active turn keeps its reference.
    expect(reused.turns[2]!.items[0]).toBe(thirdInitial.items[0]);
    expect(reused.turns[2]!.items[1]).not.toBe(thirdInitial.items[1]);
    expect(reused.turns[2]!.items[1]).toEqual(nextPayload.turns[2]!.items[1]);
  });

  it("invalidates a completed turn when a nested background subagent changes", () => {
    const first = turn("t1", [userItem("u1", "Launch worker"), agentsItem("sub1", "running", "Read index.ts"), assistantItem("a1", "Started")], true);
    const second = turn("t2", [userItem("u2", "Next question"), assistantItem("a2", "Working")], false);

    const updatedPayload = timeline([
      turn("t1", [userItem("u1", "Launch worker"), agentsItem("sub1", "done", null), assistantItem("a1", "Started")], true),
      turn("t2", [userItem("u2", "Next question"), assistantItem("a2", "Working")], false),
    ]);

    const reused = reuseUnchangedTurns(timeline([first, second]), updatedPayload);
    expect(reused.turns[0]).not.toBe(first);
    expect(reused.turns[0]!.items[0]).toBe(first.items[0]);
    expect(reused.turns[0]!.items[1]).not.toBe(first.items[1]);
    expect(reused.turns[0]!.items[2]).toBe(first.items[2]);
    expect(reused.turns[1]).toBe(second);
  });

  it("chatUpdates.attach preserves completed turn references across successive IPC updates", () => {
    let listener: ((event: ChatUpdateEvent) => void) | null = null;
    const bridge = {
      onChatUpdate: (fn: (event: ChatUpdateEvent) => void) => {
        listener = fn;
        return () => {
          listener = null;
        };
      },
    } as unknown as HerdrDesktopBridge;
    chatUpdates.attach(bridge);
    const followId = chatUpdates.follow("h1", "p1");
    try {
      const initialTurns = [
        turn("t1", [userItem("u1", "Prompt 1"), assistantItem("a1", "Reply 1")], true),
        turn("t2", [userItem("u2", "Prompt 2"), assistantItem("a2", "Streaming...")], false),
      ];
      listener!({
        hostId: "h1",
        paneId: "p1",
        follow: followId,
        state: { status: "live" },
        timeline: timeline(initialTurns),
      });
      const firstUpdate = chatUpdates.forPane("h1", "p1");
      expect(firstUpdate?.state.status).toBe("live");
      const firstTurnRef = firstUpdate?.timeline.turns[0];
      const activeUserRef = firstUpdate?.timeline.turns[1]!.items[0];

      listener!({
        hostId: "h1",
        paneId: "p1",
        follow: followId,
        state: { status: "live" },
        timeline: timeline([
          turn("t1", [userItem("u1", "Prompt 1"), assistantItem("a1", "Reply 1")], true),
          turn("t2", [userItem("u2", "Prompt 2"), assistantItem("a2", "Streaming... more tokens")], false),
        ]),
      });
      const secondUpdate = chatUpdates.forPane("h1", "p1");
      expect(secondUpdate?.timeline.turns[0]).toBe(firstTurnRef);
      expect(secondUpdate?.timeline.turns[1]!.items[0]).toBe(activeUserRef);
    } finally {
      chatUpdates.unfollow("h1", "p1", followId);
    }
  });
});

describe("markdown render memoization", () => {
  it("wraps Markdown and CodeBlock in React.memo", () => {
    expect((Markdown as unknown as { $$typeof?: symbol }).$$typeof).toBe(REACT_MEMO_TYPE);
    expect((CodeBlock as unknown as { $$typeof?: symbol }).$$typeof).toBe(REACT_MEMO_TYPE);
  });
});
