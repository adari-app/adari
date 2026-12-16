// Up recalls your earlier prompts on the Mac (prompt-recall.ts). In an empty
// box with nothing queued to take back, no card, no attachment, Up puts the
// newest message you sent in this pane's Chat in the box (its text only, the
// caret at its end); while untouched, Up goes to the one before and Down to
// the one after, Down past the newest empties the box. Any edit ends it; Send
// sends it; another pane leaves no draft behind. A recalled prompt nobody
// touched is shown only: never saved, replaced (never joined) by text the app
// lands, cleared by a card; a chip makes it the person's draft, as shown. The queued take-back comes
// first; a recall never takes back, stops or answers a card, and none of those
// recalls. The real Composer runs on the small hooks host with a fake bridge
// and a Chat timeline delivered as the page's feed delivers it.

import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

import { decodeSessionTopology, type SessionTopology } from "../src/main/herdr/wire";
import type { ChatTimeline } from "../src/shared/chat/model";
import type { ChatUpdateEvent, HostView } from "../src/shared/ipc-contract";
import type { SidebarRow } from "../src/shared/sidebar-model";
import { takeBackTexts, type QueuedTakeBack } from "../src/shared/claude-screen";
import { recallCap, recallList, PromptRecall, recallArrow } from "../src/renderer/components/prompt-recall";
import { timelineOf, user } from "./support/chat-lines";
import { HookHost, elements } from "./support/fake-hooks";

vi.mock("react", async (importOriginal) => {
  const actual = await importOriginal<typeof import("react")>();
  const { fakeReact } = await import("./support/fake-hooks");
  const hooks = { ...fakeReact, useLayoutEffect: fakeReact.useEffect };
  return { ...actual, ...hooks, default: { ...actual, ...hooks } };
});

const { Composer } = await import("../src/renderer/components/MainPane");
const { composerDrafts, draftKey } = await import("../src/renderer/components/composer-drafts");
const { agentStops, armedStops } = await import("../src/renderer/components/agent-stop");
const { escapeOwners } = await import("../src/renderer/components/escape-owners");
const { chatUpdates, pendingMessages } = await import("../src/renderer/chat/chat-state");
const { takeBacks } = await import("../src/renderer/chat/take-back");
const { draftPersistence } = await import("../src/renderer/components/draft-persistence");
const { promptRecall } = await import("../src/renderer/components/prompt-recall");
const { handoffStore, landInBox } = await import("../src/renderer/handoff/handoff-state");
const { putBackInBox } = await import("../src/renderer/chat/esc-back");
const { putTakenBack } = await import("../src/renderer/chat/take-back");

const key = draftKey("mac-mini", "w1:p1");
const keyB = draftKey("mac-mini", "w1:p2");
let calls: unknown[][] = [];
let answers: QueuedTakeBack[] = [];
let sent: string[] = [];
let saved: { paneId: string; text: string | null }[] = [];
const body = { classList: { add: () => undefined } };

// The page's one chat feed (chat-state attaches once for the page's life).
let deliver: ((event: ChatUpdateEvent) => void) | null = null;
chatUpdates.attach({
  onChatUpdate: (listener: (event: ChatUpdateEvent) => void) => {
    deliver = listener;
    return () => undefined;
  },
} as never);
const follows: [string, number][] = [];

beforeEach(() => {
  calls = [];
  answers = [];
  sent = [];
  saved = [];
  composerDrafts.clear();
  agentStops.clear();
  pendingMessages.clear();
  takeBacks.clear();
  escapeOwners.reset();
  promptRecall.clear();
  chatUpdates.clearSnapshots();
  vi.stubGlobal("window", {
    herdrDesktop: {
      sendToPane: (_h: string, _p: string, text: string) => {
        sent.push(text);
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
      takeBackQueued: (_h: string, _p: string, _binding: unknown, texts: readonly string[]) => {
        calls.push(["takeBackQueued", [...texts]]);
        return Promise.resolve(answers.shift() ?? { type: "none" });
      },
      copyText: () => undefined,
    },
    innerWidth: 1200,
    innerHeight: 800,
    addEventListener: () => undefined,
    removeEventListener: () => undefined,
    getSelection: () => null,
  });
  vi.stubGlobal("document", { body, activeElement: body, fonts: { ready: Promise.resolve() } });
  vi.stubGlobal("ResizeObserver", class { observe(): void {} disconnect(): void {} });
  draftPersistence.attach({
    saveDraft: (_hostId: string, paneId: string, input: { text: string } | null) => saved.push({ paneId, text: input?.text ?? null }),
    keptDraft: () => Promise.resolve(),
    keepDraft: () => Promise.resolve(),
  } as never);
});

afterEach(() => {
  draftPersistence.detach();
  for (const [paneId, follow] of follows.splice(0)) chatUpdates.unfollow("mac-mini", paneId, follow);
  vi.unstubAllGlobals();
});

const flush = async (): Promise<void> => {
  for (let i = 0; i < 6; i += 1) await new Promise((resolve) => setTimeout(resolve, 0));
};

function topologyOf(status: string): SessionTopology {
  const panes = ["w1:p1", "w1:p2"];
  return decodeSessionTopology({
    version: "0.9.5",
    protocol: 22,
    workspaces: [],
    tabs: [],
    panes: panes.map((pane_id, i) => ({ pane_id, terminal_id: `t-${i}`, workspace_id: "w1", tab_id: "w1:t1", focused: false, agent: "claude", agent_status: status, revision: 1 })),
    layouts: [],
    agents: panes.map((pane_id, i) => ({ pane_id, agent: "claude", agent_status: status, terminal_id: `t-${i}`, state_change_seq: 12, agent_session: { source: "herdr:claude", agent: "claude", kind: "id", value: `s-${i}` } })),
  });
}

const hostOf = (status: string): HostView => ({ id: "mac-mini", name: "Mac mini", state: "connected", topology: topologyOf(status), connection: 3, incarnation: 1, epoch: 7 }) as HostView;
const rowOf = (status: string, paneID = "w1:p1") => ({ paneID, name: "claude 1", workspaceLabel: "ops", isAgent: true, kind: "claude", status, glyph: status === "working" ? "working" : "idle" }) as SidebarRow;

/** The pane's Chat on screen with these messages of yours (oldest first), each its own turn. */
function chatOf(texts: readonly string[], paneId = "w1:p1"): ChatTimeline {
  const timeline = timelineOf(texts.map((text, n) => user(text, `${paneId}-u${n}`, n))).timeline;
  follows.push([paneId, chatUpdates.follow("mac-mini", paneId)]);
  deliver!({ hostId: "mac-mini", paneId, state: { status: "live" }, timeline } as ChatUpdateEvent);
  return timeline;
}

/** The user's send from Chat that Herdr took: its bubble waits (Queued while Claude works). */
function queued(text: string): void {
  const id = pendingMessages.add(key, text, Date.now(), { terminalID: "t-0", session: "s-0" });
  pendingMessages.delivered(id);
}

function composer(status = "idle", paneId = "w1:p1") {
  const ui = new HookHost(Composer as (p: object) => unknown, { host: hostOf(status), row: rowOf(status, paneId), floating: true, stops: true });
  // The box's caret as the hand-off's landing puts it.
  const caret: number[] = [];
  const box = { focus: () => undefined, setSelectionRange: (start: number) => caret.push(start), style: {}, scrollHeight: 22 };
  const attach = (): void => {
    const ref = elements(ui.tree).find((e) => e.type === "textarea")?.props["ref"] as { current: unknown } | undefined;
    if (ref !== undefined) ref.current = box;
  };
  ui.render();
  attach();
  const textarea = () => elements(ui.tree).find((e) => e.type === "textarea")!;
  const press = (name: string, extra: object = {}) => {
    const event = {
      key: name,
      metaKey: false,
      altKey: false,
      ctrlKey: false,
      shiftKey: false,
      isComposing: false,
      repeat: false,
      defaultPrevented: false,
      nativeEvent: { isComposing: false },
      preventDefault() {
        this.defaultPrevented = true;
      },
      stopPropagation: () => undefined,
      ...extra,
    };
    (textarea().props["onKeyDown"] as (e: unknown) => void)(event);
    return event;
  };
  const type = (value: string): void => (textarea().props["onChange"] as (e: unknown) => void)({ target: { value } });
  const show = (s: string, p: string): void => {
    ui.render({ host: hostOf(s), row: rowOf(s, p), floating: true, stops: true } as never);
    attach();
  };
  return { ui, textarea, press, type, show, caret, value: () => textarea().props["value"] as string };
}

describe("the list Up goes through", () => {
  it("is your messages newest first, the same text twice in a row once, text only, at most 50", () => {
    const timeline = timelineOf([
      user("first", "u0", 0),
      user("run the tests", "u1", 1),
      user("run the tests", "u2", 2),
      user("look at the log", "u3", 3),
      user("run the tests", "u4", 4),
      user("   ", "u5", 5),
    ]).timeline;
    // The same text twice in a row shows once; apart, each time; blank (a picture's own) none.
    expect(recallList(timeline)).toEqual(["run the tests", "look at the log", "run the tests", "first"]);
    const many = timelineOf(Array.from({ length: 70 }, (_, n) => user(`message ${n}`, `m${n}`, n))).timeline;
    const list = recallList(many);
    expect(recallCap).toBe(50);
    expect(list.length).toBe(50);
    expect(list[0]).toBe("message 69");
    expect(list.at(-1)).toBe("message 20");
  });

  it("takes plain Up and Down only (no modifier, no input method composing)", () => {
    const plain = { key: "ArrowUp", metaKey: false, altKey: false, ctrlKey: false, shiftKey: false, isComposing: false };
    expect(recallArrow(plain)).toBe("up");
    expect(recallArrow({ ...plain, key: "ArrowDown" })).toBe("down");
    for (const extra of [{ metaKey: true }, { altKey: true }, { ctrlKey: true }, { shiftKey: true }, { isComposing: true }]) expect(recallArrow({ ...plain, ...extra })).toBeNull();
    expect(recallArrow({ ...plain, key: "ArrowLeft" })).toBeNull();
  });

  it("walks older and newer, and Down past the newest ends it with an empty box", () => {
    const recall = new PromptRecall();
    expect(recall.start("k", [])).toBeNull();
    expect(recall.start("k", ["c", "b", "a"])).toBe("c");
    expect(recall.older("k")).toBe("b");
    expect(recall.older("k")).toBe("a");
    expect(recall.older("k")).toBe("a");
    expect(recall.newer("k")).toBe("b");
    expect(recall.newer("k")).toBe("c");
    expect(recall.newer("k")).toBe("");
    expect(recall.walking("k")).toBe(false);
  });
});

describe("Up in the Mac's box", () => {
  it("recalls the newest message, then the ones before, Down the ones after, and Down past the newest empties the box", () => {
    chatOf(["first", "second", "third"]);
    const c = composer();
    expect(c.press("ArrowUp").defaultPrevented).toBe(true);
    expect(c.value()).toBe("third");
    // The caret at the end of the recalled text.
    expect(c.caret.at(-1)).toBe("third".length);
    c.press("ArrowUp");
    expect(c.value()).toBe("second");
    c.press("ArrowUp");
    expect(c.value()).toBe("first");
    // At the oldest, Up stays there.
    expect(c.press("ArrowUp").defaultPrevented).toBe(true);
    expect(c.value()).toBe("first");
    c.press("ArrowDown");
    expect(c.value()).toBe("second");
    c.press("ArrowDown");
    expect(c.value()).toBe("third");
    expect(c.press("ArrowDown").defaultPrevented).toBe(true);
    expect(c.value()).toBe("");
    // The arrows are the box's own again until the next Up in the empty box.
    expect(c.press("ArrowDown").defaultPrevented).toBe(false);
    c.ui.unmount();
  });

  it("does nothing with no message of yours in the Chat (Up is the box's own)", () => {
    const c = composer();
    expect(c.press("ArrowUp").defaultPrevented).toBe(false);
    expect(c.value()).toBe("");
    c.ui.unmount();
  });

  it("ends the recall at any edit: the arrows are the box's own and the text is a draft", () => {
    chatOf(["first", "second"]);
    const c = composer();
    c.press("ArrowUp");
    c.type("second, and the docs");
    expect(c.press("ArrowUp").defaultPrevented).toBe(false);
    expect(c.press("ArrowDown").defaultPrevented).toBe(false);
    expect(c.value()).toBe("second, and the docs");
    expect(saved.at(-1)).toEqual({ paneId: "w1:p1", text: "second, and the docs" });
    c.ui.unmount();
    // Edited, it stays in the box as any draft when the box goes.
    expect(composerDrafts.get(key).text).toBe("second, and the docs");
  });

  it("sends the recalled text as any message", async () => {
    chatOf(["first", "second"]);
    const c = composer();
    c.press("ArrowUp");
    c.press("ArrowUp");
    c.press("Enter");
    await flush();
    expect(sent).toEqual(["first"]);
    expect(composerDrafts.get(key).text).toBe("");
    expect(promptRecall.walking(key)).toBe(false);
    c.ui.unmount();
  });

  it("leaves no draft behind on another pane, and never saves recalled text nobody edited", () => {
    chatOf(["first", "second"]);
    const c = composer();
    c.press("ArrowUp");
    expect(c.value()).toBe("second");
    // Saved as an empty box while untouched.
    expect(saved.filter((entry) => entry.text !== null && entry.text.includes("second"))).toEqual([]);
    c.show("idle", "w1:p2");
    expect(composerDrafts.get(key).text).toBe("");
    expect(promptRecall.walking(key)).toBe(false);
    expect(saved.filter((entry) => entry.text !== null && entry.text.includes("second"))).toEqual([]);
    // Back on the first pane: an empty box.
    c.show("idle", "w1:p1");
    expect(c.value()).toBe("");
    c.ui.unmount();
    expect(composerDrafts.get(keyB).text).toBe("");
  });

  it("never recalls with text or an attachment in the box", () => {
    chatOf(["first"]);
    const c = composer();
    c.type("my own words");
    expect(c.press("ArrowUp").defaultPrevented).toBe(false);
    expect(c.value()).toBe("my own words");
    c.type("");
    composerDrafts.attach(key, [{ name: "notes.txt", extension: "txt", image: false, data: new Uint8Array([104, 105]) }]);
    c.ui.render();
    expect(c.press("ArrowUp").defaultPrevented).toBe(false);
    expect(c.value()).toBe("");
    c.ui.unmount();
  });

  it("ends when a chip goes in under recalled text: the arrows are the box's own", () => {
    chatOf(["first", "second"]);
    const c = composer();
    c.press("ArrowUp");
    composerDrafts.attach(key, [{ name: "notes.txt", extension: "txt", image: false, data: new Uint8Array([104, 105]) }]);
    c.ui.render();
    expect(c.press("ArrowUp").defaultPrevented).toBe(false);
    expect(c.value()).toBe("second");
    c.ui.unmount();
  });
});

describe("Up's recall beside the queued take-back, a card and Esc", () => {
  it("takes back a queued message first: no recall", async () => {
    chatOf(["first", "second"]);
    queued("queued words");
    answers.push({ type: "taken", texts: ["queued words"], note: takeBackTexts.taken });
    const c = composer("working");
    expect(c.press("ArrowUp").defaultPrevented).toBe(true);
    await flush();
    expect(calls.map((call) => call[0])).toEqual(["takeBackQueued"]);
    expect(composerDrafts.get(key).text).toBe("queued words");
    expect(promptRecall.walking(key)).toBe(false);
    c.ui.unmount();
  });

  it("recalls only once a take-back finished, never while one is under way", async () => {
    chatOf(["first", "second"]);
    queued("queued words");
    let finish: (value: QueuedTakeBack) => void = () => undefined;
    (window.herdrDesktop as unknown as Record<string, unknown>)["takeBackQueued"] = (_h: string, _p: string, _b: unknown, texts: readonly string[]) => {
      calls.push(["takeBackQueued", [...texts]]);
      return new Promise<QueuedTakeBack>((resolve) => (finish = resolve));
    };
    const c = composer("working");
    c.press("ArrowUp");
    // The take-back reads Claude's screen: a second Up recalls nothing meanwhile.
    expect(c.press("ArrowUp").defaultPrevented).toBe(false);
    expect(c.value()).toBe("");
    finish({ type: "none" });
    await flush();
    c.ui.unmount();
  });

  it("never takes back while recalled text is in the box, and Down past the newest gives Up back to the take-back", async () => {
    chatOf(["first", "second"]);
    const c = composer("working");
    // Nothing queued: Up recalls.
    c.press("ArrowUp");
    expect(c.value()).toBe("second");
    // A send queues meanwhile (another box of this pane): Up and Down still go through the recall.
    queued("queued words");
    c.ui.render();
    c.press("ArrowUp");
    expect(c.value()).toBe("first");
    c.press("ArrowDown");
    c.press("ArrowDown");
    expect(c.value()).toBe("");
    expect(calls).toEqual([]);
    // The box empty again: Up takes back first.
    answers.push({ type: "taken", texts: ["queued words"], note: takeBackTexts.taken });
    c.press("ArrowUp");
    await flush();
    expect(calls.map((call) => call[0])).toEqual(["takeBackQueued"]);
    expect(composerDrafts.get(key).text).toBe("queued words");
    c.ui.unmount();
  });

  it("never recalls while the agent's card shows (the box answers it), and a card coming up clears a recalled prompt", () => {
    chatOf(["first", "second"]);
    const c = composer("blocked");
    expect(c.press("ArrowUp").defaultPrevented).toBe(false);
    expect(c.value()).toBe("");
    expect(promptRecall.walking(key)).toBe(false);
    c.ui.unmount();
    // Recalled text in the box, then the card comes up: it takes the box, the recalled prompt goes, nothing answers it.
    const d = composer("idle");
    d.press("ArrowUp");
    expect(d.value()).toBe("second");
    d.show("blocked", "w1:p1");
    expect(d.value()).toBe("");
    expect(d.press("ArrowUp").defaultPrevented).toBe(false);
    expect(d.value()).toBe("");
    expect(saved.some((entry) => entry.text?.includes("second") === true)).toBe(false);
    expect(promptRecall.walking(key)).toBe(false);
    d.ui.unmount();
  });

  it("lets Esc stop the agent with recalled text in the box, and Esc never recalls", async () => {
    chatOf(["first", "second"]);
    const c = composer("working");
    expect(c.press("Escape").defaultPrevented).toBe(true);
    await flush();
    expect(calls.map((call) => call[0])).toEqual(["stopAgent"]);
    expect(c.value()).toBe("");
    calls = [];
    agentStops.clear();
    c.press("ArrowUp");
    expect(c.value()).toBe("second");
    // The arrows never stop or take back.
    c.press("ArrowUp");
    c.press("ArrowDown");
    expect(calls).toEqual([]);
    expect(armedStops.isArmed(key)).toBe(false);
    // Esc stops as with any text in the box; the recalled text stays.
    expect(c.press("Escape").defaultPrevented).toBe(true);
    await flush();
    expect(calls.map((call) => call[0])).toEqual(["stopAgent"]);
    expect(c.value()).toBe("second");
    c.ui.unmount();
  });
});

describe("a recalled prompt nobody touched: shown only, never saved, never joined", () => {
  const notes = { name: "notes.txt", extension: "txt", image: false, data: new Uint8Array([104, 105]) };
  const savedWith = (words: string) => saved.filter((entry) => entry.text?.includes(words) === true);

  it("is shown in the box but saved as an empty one", () => {
    chatOf(["first", "second"]);
    const c = composer();
    c.press("ArrowUp");
    expect(c.value()).toBe("second");
    expect(composerDrafts.get(key).text).toBe("");
    expect(composerDrafts.get(key).recalled).toBe("second");
    expect(savedWith("second")).toEqual([]);
    c.ui.unmount();
  });

  it("becomes the person's draft, as shown, when a chip goes in: Up then removing the chip keeps it once", () => {
    chatOf(["first", "second"]);
    const c = composer();
    c.press("ArrowUp");
    composerDrafts.attach(key, [notes]);
    c.ui.render();
    // Taken: saved as shown, the walk over.
    expect(composerDrafts.get(key).text).toBe("second");
    expect(saved.at(-1)?.text).toBe("second");
    expect(promptRecall.walking(key)).toBe(false);
    expect(c.press("ArrowUp").defaultPrevented).toBe(false);
    composerDrafts.removeChip(key, composerDrafts.get(key).chips[0]!.id);
    c.ui.render();
    expect(c.value()).toBe("second");
    expect(composerDrafts.get(key).chips).toEqual([]);
    expect(saved.at(-1)?.text).toBe("second");
    expect(saved.some((entry) => entry.text === "second\nsecond")).toBe(false);
    c.ui.unmount();
  });

  it("gives way to a queued message Esc takes back: the box holds the queued words alone", async () => {
    chatOf(["old prompt"]);
    const c = composer("working");
    c.press("ArrowUp");
    expect(c.value()).toBe("old prompt");
    queued("queued words");
    answers.push({ type: "taken", texts: ["queued words"], note: takeBackTexts.taken });
    c.ui.render();
    c.press("Escape");
    await flush();
    c.ui.render();
    expect(calls.map((call) => call[0])).toEqual(["takeBackQueued"]);
    expect(c.value()).toBe("queued words");
    expect(composerDrafts.get(key).chips).toEqual([]);
    expect(saved.at(-1)?.text).toBe("queued words");
    expect(savedWith("old prompt")).toEqual([]);
    c.ui.unmount();
  });

  it("gives way to Put back and to a taken-back send: the landed words alone", () => {
    chatOf(["old prompt"]);
    const c = composer();
    c.press("ArrowUp");
    putBackInBox(composerDrafts, (at, start) => handoffStore.expectLanding(at, start), key, "words put back");
    c.ui.render();
    expect(c.value()).toBe("words put back");
    expect(saved.at(-1)?.text).toBe("words put back");
    c.type("");
    c.press("ArrowUp");
    expect(c.value()).toBe("old prompt");
    putTakenBack(composerDrafts, (at, start) => handoffStore.expectLanding(at, start), key, ["words taken back"]);
    c.ui.render();
    expect(c.value()).toBe("words taken back");
    expect(savedWith("old prompt")).toEqual([]);
    c.ui.unmount();
  });

  it("gives way to a hand-off landing in the box: the landed words alone", () => {
    chatOf(["old prompt"]);
    const c = composer();
    c.press("ArrowUp");
    landInBox({ store: handoffStore, drafts: composerDrafts }, { hostId: "mac-mini", paneId: "w1:p1" } as never, "handed-off words");
    c.ui.render();
    expect(c.value()).toBe("handed-off words");
    expect(saved.at(-1)?.text).toBe("handed-off words");
    expect(savedWith("old prompt")).toEqual([]);
    c.ui.unmount();
  });

  it("leaves no caret request behind: none through the hand-off's landing, none after Up at the oldest", () => {
    chatOf(["single"]);
    const c = composer();
    c.press("ArrowUp");
    expect(c.caret.at(-1)).toBe("single".length);
    expect(handoffStore.takeLanding(key)).toBeNull();
    // Up at the oldest writes the same words: the caret goes to their end now, nothing is kept for a later edit.
    const before = c.caret.length;
    expect(c.press("ArrowUp").defaultPrevented).toBe(true);
    expect(c.caret.length).toBe(before + 1);
    expect(handoffStore.takeLanding(key)).toBeNull();
    c.type("single, edited");
    expect(c.caret.length).toBe(before + 1);
    c.ui.unmount();
  });
});
