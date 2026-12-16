// ChatView reuses earlier Turn elements across streaming updates when earlier
// ChatTurn references remain unchanged, avoiding redundant virtual tree churn.

import { afterEach, describe, expect, it, vi } from "vitest";

import { decodeSessionTopology } from "../src/main/herdr/wire";
import { makeTurn, type ChatTimeline, type ChatTurn } from "../src/shared/chat/model";
import type { HostView } from "../src/shared/ipc-contract";
import type { SidebarRow } from "../src/shared/sidebar-model";
import { HookHost, elements } from "./support/fake-hooks";

vi.mock("react", async (importOriginal) => {
  const actual = await importOriginal<typeof import("react")>();
  const { fakeReact } = await import("./support/fake-hooks");
  const hooks = { ...fakeReact, useLayoutEffect: fakeReact.useEffect };
  return { ...actual, ...hooks, default: { ...actual, ...hooks } };
});

const { ChatView, Turn } = await import("../src/renderer/chat/ChatView");

type Listener = (event: unknown) => void;
let chatListener: Listener | null = null;

function browser(): void {
  vi.stubGlobal("window", {
    herdrDesktop: {
      openChat: () => undefined,
      closeChat: () => undefined,
      setChatFollowing: () => undefined,
      copyText: () => undefined,
      onChatUpdate: (listener: Listener) => {
        chatListener = listener;
        return () => undefined;
      },
    },
    addEventListener: () => undefined,
    removeEventListener: () => undefined,
    getSelection: () => null,
    sessionStorage: { getItem: () => null, setItem: () => undefined },
  });
  vi.stubGlobal("document", { body: { classList: { add: () => undefined } }, fonts: { ready: Promise.resolve() } });
  vi.stubGlobal("localStorage", { getItem: () => null, setItem: () => undefined });
  vi.stubGlobal("requestAnimationFrame", (cb: (time: number) => void) => {
    cb(0);
    return 0;
  });
  vi.stubGlobal(
    "ResizeObserver",
    class {
      observe(): void {}
      disconnect(): void {}
    },
  );
}

function hostView(): HostView {
  const topology = decodeSessionTopology({
    version: "0.9.5",
    protocol: 22,
    workspaces: [{ workspace_id: "w1", number: 1, label: "app", focused: true, pane_count: 1, tab_count: 1, active_tab_id: "w1:t1", agent_status: "working" }],
    tabs: [{ tab_id: "w1:t1", workspace_id: "w1", number: 1, label: "main", focused: true, pane_count: 1, agent_status: "working" }],
    panes: [{ pane_id: "w1:p1", terminal_id: "term-1", workspace_id: "w1", tab_id: "w1:t1", focused: false, cwd: "/fixture", agent: "claude", agent_status: "working", revision: 1 }],
    layouts: [],
    agents: [{ pane_id: "w1:p1", agent: "claude", agent_status: "working", agent_session: { source: "herdr:claude", agent: "claude", kind: "id", value: "s-1" } }],
  });
  return {
    id: "h1",
    name: "Mac",
    kind: "local",
    address: "local",
    platform: "darwin",
    state: "connected",
    error: null,
    topology,
    fetchedAtMs: 1_000,
  };
}

const row = { paneID: "w1:p1", status: "working", name: "fixture", workspaceLabel: "app", isAgent: true } as unknown as SidebarRow;

function sampleTurn(id: string, prompt: string, reply: string, isFinished: boolean): ChatTurn {
  return makeTurn(id, {
    items: [
      { type: "user", value: { id: `${id}-u`, text: prompt, time: 1_700_000_000, attachments: [] } },
      { type: "agentText", value: { id: `${id}-a`, markdown: reply, time: 1_700_000_001 } },
    ],
    startedAt: 1_700_000_000,
    lastEventAt: 1_700_000_005,
    endedAt: isFinished ? 1_700_000_005 : null,
    isFinished,
  });
}

function timeline(turns: ChatTurn[]): ChatTimeline {
  return { turns, title: null, earlier: "none", newerWaiting: false };
}

let unmount: (() => void) | null = null;

afterEach(() => {
  unmount?.();
  unmount = null;
  vi.unstubAllGlobals();
});

describe("ChatView earlier turn element caching", () => {
  it("reuses exact Turn elements for unchanged completed turns across streaming deltas", () => {
    browser();
    const view = new HookHost(ChatView as (props: object) => unknown, {
      host: hostView(),
      row,
      onShowTerminal: () => undefined,
    });
    unmount = () => view.unmount();

    view.render();
    expect(chatListener).not.toBeNull();

    chatListener!({
      hostId: "h1",
      paneId: "w1:p1",
      state: { status: "live" },
      timeline: timeline([
        sampleTurn("t1", "First question", "First answer", true),
        sampleTurn("t2", "Second question", "Second answer", true),
        sampleTurn("t3", "Third question", "Streaming chunk 1", false),
      ]),
    });
    view.render();
    const turns1 = elements(view.tree).filter((el) => el.type === Turn);
    expect(turns1).toHaveLength(3);

    // Deliver two streaming updates to the trailing turn with fresh serialized payloads.
    for (const text of ["Streaming chunk 1 + 2", "Streaming chunk 1 + 2 + 3"]) {
      chatListener!({
        hostId: "h1",
        paneId: "w1:p1",
        state: { status: "live" },
        timeline: timeline([
          sampleTurn("t1", "First question", "First answer", true),
          sampleTurn("t2", "Second question", "Second answer", true),
          sampleTurn("t3", "Third question", text, false),
        ]),
      });
      view.render();
      const nextTurns = elements(view.tree).filter((el) => el.type === Turn);
      expect(nextTurns).toHaveLength(3);
      expect(nextTurns[0]).toBe(turns1[0]);
      expect(nextTurns[1]).toBe(turns1[1]);
      expect(nextTurns[2]).not.toBe(turns1[2]);
    }
  });
});
