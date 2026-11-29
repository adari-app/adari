// The Stop square under Chat's box acts as the Esc key does: while the user's send from Chat still waits in Claude
// Code's queue (its bubble says Queued), the square's first click takes it back (text in the box, bubble gone, the
// same note) and sends no Escape before that; a read that shows nothing queued stops in the same click, and the
// next click stops. With nothing of the user's queued, or at another agent, the click sends exactly one Escape, as
// before. The rest of the gesture that started a take-back (a double click's second click, or any click before the
// take-back answered and for a short time after) does nothing, on whichever button is drawn there. A square
// already armed, with nothing queued, stops a turn the status has not caught up with when Claude's screen shows
// its working line, and that uses up the arm. The real Composer runs on the small hooks host.

import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

import { decodeSessionTopology, type SessionTopology } from "../src/main/herdr/wire";
import type { HostView } from "../src/shared/ipc-contract";
import type { SidebarRow } from "../src/shared/sidebar-model";
import { takeBackTexts, type QueuedTakeBack } from "../src/shared/claude-screen";
import { HookHost, elements } from "./support/fake-hooks";

vi.mock("react", async (importOriginal) => {
  const actual = await importOriginal<typeof import("react")>();
  const { fakeReact } = await import("./support/fake-hooks");
  const hooks = { ...fakeReact, useLayoutEffect: fakeReact.useEffect };
  return { ...actual, ...hooks, default: { ...actual, ...hooks } };
});

const { Composer } = await import("../src/renderer/components/MainPane");
const { composerDrafts, draftKey } = await import("../src/renderer/components/composer-drafts");
const { agentStops, armedStops, squareHolds, squareHoldMs } = await import("../src/renderer/components/agent-stop");
const { escapeOwners } = await import("../src/renderer/components/escape-owners");
const { pendingMessages } = await import("../src/renderer/chat/chat-state");
const { takeBacks } = await import("../src/renderer/chat/take-back");

const key = draftKey("mac-mini", "w1:p1");
let calls: unknown[][] = [];
let answers: QueuedTakeBack[] = [];
let listeners: { type: string; fn: (event: unknown) => void }[] = [];
const body = { classList: { add: () => undefined } };

beforeEach(() => {
  calls = [];
  answers = [];
  listeners = [];
  composerDrafts.clear();
  agentStops.clear();
  pendingMessages.clear();
  takeBacks.clear();
  armedStops.clear();
  squareHolds.clear();
  escapeOwners.reset();
  vi.useFakeTimers({ toFake: ["Date"] });
  vi.setSystemTime(new Date("2026-03-02T10:00:00Z"));
  vi.stubGlobal("window", {
    herdrDesktop: {
      sendToPane: (_hostId: string, _paneId: string, text: string) => {
        calls.push(["sendToPane", text]);
        return Promise.resolve();
      },
      stopAgent: () => {
        calls.push(["stopAgent"]);
        return Promise.resolve(null);
      },
      stopIfWorking: () => {
        calls.push(["stopIfWorking"]);
        return Promise.resolve({ sent: true, note: null });
      },
      takeBackQueued: (hostId: string, paneId: string, _binding: unknown, texts: readonly string[]) => {
        calls.push(["takeBackQueued", hostId, paneId, [...texts]]);
        return Promise.resolve(answers.shift() ?? { type: "none" });
      },
      openChat: () => undefined,
      closeChat: () => undefined,
      copyText: () => undefined,
      onChatUpdate: () => () => undefined,
    },
    innerWidth: 1200,
    innerHeight: 800,
    addEventListener: (type: string, fn: (event: unknown) => void) => listeners.push({ type, fn }),
    removeEventListener: (type: string, fn: (event: unknown) => void) => {
      listeners = listeners.filter((l) => l.type !== type || l.fn !== fn);
    },
    getSelection: () => null,
  });
  vi.stubGlobal("document", { body, activeElement: body, fonts: { ready: Promise.resolve() } });
  vi.stubGlobal("ResizeObserver", class { observe(): void {} disconnect(): void {} });
});

afterEach(() => {
  vi.useRealTimers();
  vi.unstubAllGlobals();
});

/** The page's clock moves on by `ms`. */
const later = (ms: number): void => {
  vi.setSystemTime(Date.now() + ms);
};

const flush = async (): Promise<void> => {
  for (let i = 0; i < 6; i += 1) await new Promise((resolve) => setTimeout(resolve, 0));
};

function topologyOf(status: string, agent = "claude", seq = 12): SessionTopology {
  return decodeSessionTopology({
    version: "0.9.5",
    protocol: 22,
    workspaces: [],
    tabs: [],
    panes: [{ pane_id: "w1:p1", terminal_id: "t-0", workspace_id: "w1", tab_id: "w1:t1", focused: false, agent, agent_status: status, revision: 1 }],
    layouts: [],
    agents: [{ pane_id: "w1:p1", agent, agent_status: status, terminal_id: "t-0", state_change_seq: seq, agent_session: { source: `herdr:${agent}`, agent, kind: "id", value: "s-0" } }],
  });
}

const hostOf = (status: string, agent = "claude", seq = 12): HostView => ({ id: "mac-mini", name: "Mac mini", state: "connected", topology: topologyOf(status, agent, seq), connection: 3, incarnation: 1, epoch: 7 }) as HostView;
const rowOf = (status: string, kind = "claude") => ({ paneID: "w1:p1", name: "claude 1", workspaceLabel: "ops", isAgent: true, kind, status, glyph: status === "working" ? "working" : "idle" }) as SidebarRow;

/** The user's send from Chat that Herdr took: its bubble waits (Queued while Claude works). */
function queued(text: string, nowMs = Date.now()): string {
  const id = pendingMessages.add(key, text, nowMs, { terminalID: "t-0", session: "s-0" });
  pendingMessages.delivered(id);
  return id;
}

function composer(status = "working", kind = "claude") {
  const ui = new HookHost(Composer as (p: object) => unknown, { host: hostOf(status, kind), row: rowOf(status, kind), floating: true, stops: true });
  ui.render();
  const textarea = () => elements(ui.tree).find((e) => e.type === "textarea")!;
  const press = (name: string) => {
    const event = { key: name, metaKey: false, altKey: false, ctrlKey: false, shiftKey: false, isComposing: false, repeat: false, defaultPrevented: false, nativeEvent: { isComposing: false }, preventDefault() { this.defaultPrevented = true; }, stopPropagation: () => undefined };
    (textarea().props["onKeyDown"] as (e: unknown) => void)(event);
    return event;
  };
  // The Stop square, clicked the way the page clicks it (a mouse event as its argument).
  const square = () => elements(ui.tree).find((e) => e.type === "button" && e.props["aria-label"] === "Stop");
  const click = (detail = 1) => {
    const button = square();
    if (button === undefined) throw new Error("no Stop square shown");
    (button.props["onClick"] as (e: unknown) => void)({ type: "click", button: 0, detail, preventDefault: () => undefined, stopPropagation: () => undefined });
  };
  // A click on the square's place, whichever button is drawn there now (Stop, or Send once text is back).
  const clickThere = (detail = 1) => {
    const button = elements(ui.tree).find((e) => e.type === "button" && (e.props["aria-label"] === "Stop" || e.props["aria-label"] === "Send"));
    if (button === undefined) throw new Error("no button in the square's place");
    (button.props["onClick"] as (e: unknown) => void)({ type: "click", button: 0, detail, preventDefault: () => undefined, stopPropagation: () => undefined });
  };
  return { ui, textarea, press, square, click, clickThere };
}

describe("the Stop square with a queued message", () => {
  it("takes it back first: no Escape goes, the text is in the box, the bubble gone, the note says so", async () => {
    queued("abc");
    answers.push({ type: "taken", texts: ["abc"], note: takeBackTexts.taken });
    const { ui, click } = composer();
    click();
    await flush();
    expect(calls).toEqual([["takeBackQueued", "mac-mini", "w1:p1", ["abc"]]]);
    expect(composerDrafts.get(key).text).toBe("abc");
    expect(pendingMessages.forPane(key)).toEqual([]);
    expect(agentStops.note(key)).toBe("Taken back. Claude keeps working.");
    ui.unmount();
  });

  it("the text back in the box shows Send; emptied, the square's next click stops Claude, as the second Esc does", async () => {
    queued("abc");
    answers.push({ type: "taken", texts: ["abc"], note: takeBackTexts.taken });
    const { ui, click, square } = composer();
    click();
    await flush();
    ui.render();
    expect(square()).toBeUndefined();
    composerDrafts.edit(key, "");
    later(squareHoldMs + 1500);
    ui.render();
    click();
    await flush();
    expect(calls.map((call) => call[0])).toEqual(["takeBackQueued", "stopAgent"]);
    ui.unmount();
  });

  it("a read that shows nothing queued: the same click stops, after the read, and nothing comes back", async () => {
    queued("abc");
    answers.push({ type: "none" });
    const { ui, click } = composer();
    click();
    await flush();
    expect(calls.map((call) => call[0])).toEqual(["takeBackQueued", "stopAgent"]);
    expect(composerDrafts.get(key).text).toBe("");
    expect(pendingMessages.forPane(key)).toHaveLength(1);
    ui.unmount();
  });

  it("other text in Claude's box: the note says why and nothing stops, as Esc", async () => {
    queued("abc");
    answers.push({ type: "left", note: takeBackTexts.boxHasText, pressed: false });
    const { ui, click } = composer();
    click();
    await flush();
    expect(calls.map((call) => call[0])).toEqual(["takeBackQueued"]);
    expect(agentStops.note(key)).toBe(takeBackTexts.boxHasText);
    ui.unmount();
  });

  it("the square and the Esc key make the same calls for the same queue", async () => {
    queued("abc");
    answers.push({ type: "taken", texts: ["abc"], note: takeBackTexts.taken });
    const byKey = composer();
    byKey.press("Escape");
    await flush();
    const keyCalls = calls;
    byKey.ui.unmount();
    calls = [];
    composerDrafts.clear();
    agentStops.clear();
    pendingMessages.clear();
    takeBacks.clear();
    queued("abc");
    answers.push({ type: "taken", texts: ["abc"], note: takeBackTexts.taken });
    const bySquare = composer();
    bySquare.click();
    await flush();
    expect(calls).toEqual(keyCalls);
    bySquare.ui.unmount();
  });
});

describe("a double click on the Stop square", () => {
  it("two clicks 80 ms apart, the take-back answered between them: one take-back, the text stays, no Send, no Escape", async () => {
    queued("abc");
    answers.push({ type: "taken", texts: ["abc"], note: takeBackTexts.taken });
    const { ui, click, clickThere, square } = composer();
    click(1);
    await flush();
    ui.render();
    expect(square()).toBeUndefined();
    later(80);
    clickThere(2);
    await flush();
    expect(calls.map((call) => call[0])).toEqual(["takeBackQueued"]);
    expect(composerDrafts.get(key).text).toBe("abc");
    ui.unmount();
  });

  it("the second click while the take-back still runs, and it answers left: nothing more, neither Send nor a stop", async () => {
    queued("abc");
    let answer: (value: QueuedTakeBack) => void = () => undefined;
    const { ui, click } = composer();
    (window as unknown as { herdrDesktop: { takeBackQueued: unknown } }).herdrDesktop.takeBackQueued = (hostId: string, paneId: string, _binding: unknown, texts: readonly string[]) => {
      calls.push(["takeBackQueued", hostId, paneId, [...texts]]);
      return new Promise<QueuedTakeBack>((resolve) => {
        answer = resolve;
      });
    };
    click(1);
    await flush();
    later(80);
    ui.render();
    click(2);
    await flush();
    answer({ type: "left", note: takeBackTexts.boxHasText, pressed: false });
    await flush();
    ui.render();
    expect(calls.map((call) => call[0])).toEqual(["takeBackQueued"]);
    expect(agentStops.note(key)).toBe(takeBackTexts.boxHasText);
    ui.unmount();
  });

  it("a deliberate click 2 s after the take-back, the text in the box: Send", async () => {
    queued("abc");
    answers.push({ type: "taken", texts: ["abc"], note: takeBackTexts.taken });
    const { ui, click, clickThere } = composer();
    click(1);
    await flush();
    later(2000);
    ui.render();
    clickThere(1);
    await flush();
    expect(calls.map((call) => call[0])).toEqual(["takeBackQueued", "sendToPane"]);
    expect(calls[1]![1]).toBe("abc");
    ui.unmount();
  });

  it("nothing queued, one click: exactly one Escape, at once, and no hold after it", async () => {
    const { ui, click } = composer();
    click(1);
    expect(calls.map((call) => call[0])).toEqual(["stopAgent"]);
    await flush();
    expect(calls.map((call) => call[0])).toEqual(["stopAgent"]);
    expect(squareHolds.blocks(key)).toBe(false);
    ui.unmount();
  });
});

describe("an armed Stop square while the status still reads idle", () => {
  it("nothing queued, Claude's screen working: the click stops once, and the next working episode gets no second Escape", async () => {
    pendingMessages.add(key, "abc", Date.now(), { terminalID: "t-0", session: "s-0" });
    const { ui, press, click, square } = composer("idle");
    press("Escape");
    await flush();
    ui.render();
    expect(calls).toEqual([]);
    expect(armedStops.isArmed(key)).toBe(true);
    expect(square()).toBeDefined();
    click(1);
    await flush();
    expect(calls.map((call) => call[0])).toEqual(["stopIfWorking"]);
    expect(armedStops.isArmed(key)).toBe(false);
    ui.render({ host: hostOf("working", "claude", 13), row: rowOf("working"), floating: true, stops: true });
    await flush();
    expect(calls.map((call) => call[0])).toEqual(["stopIfWorking"]);
    ui.unmount();
  });
});

describe("the Stop square with nothing queued", () => {
  it("a working Claude with no send of the user's waiting: exactly one Escape, as before", async () => {
    const { ui, click, square } = composer();
    expect(square()?.props["title"]).toBe("Stop (Esc)");
    click();
    await flush();
    expect(calls.map((call) => call[0])).toEqual(["stopAgent"]);
    ui.unmount();
  });

  it("a Codex pane with a send waiting: exactly one Escape, never a take-back", async () => {
    queued("abc");
    const { ui, click } = composer("working", "codex");
    click();
    await flush();
    expect(calls.map((call) => call[0])).toEqual(["stopAgent"]);
    ui.unmount();
  });
});
