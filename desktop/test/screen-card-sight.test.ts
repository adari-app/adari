// A card nobody can see (renderer/chat/ScreenCard.tsx, mounted): another tile over its own, Settings or the fan-out over
// Chat, or a window minimized or hidden drops its click and its read at once, and none of them
// comes back when the card shows again. The drop itself: screen-card-store.test.ts.

import { readFileSync } from "node:fs";
import { afterEach, beforeEach, expect, it, vi } from "vitest";

import type { PanePrompt } from "../src/shared/prompt/view";
import { pressScreenKey, type ScreenPressRequest } from "../src/shared/prompt/screen-keys";
import { elements, find, HookHost } from "./support/fake-hooks";
import { machine, one, page, pair } from "./support/manage-page";
import { own } from "./support/screen-fixtures";

vi.mock("react", async (original) => {
  const actual = await original<typeof import("react")>();
  const { fakeReact } = await import("./support/fake-hooks");
  return { ...actual, ...fakeReact, default: { ...actual, ...fakeReact } };
});

const { ScreenCard, ScreenCardView } = await import("../src/renderer/chat/ScreenCard");
const { NeedsCard } = await import("../src/renderer/chat/NeedsCard");
const { ChatView } = await import("../src/renderer/chat/ChatView");
const { needsCards } = await import("../src/renderer/chat/needs-card-store");

type View = Parameters<typeof ScreenCardView>[0];
type Component = (props: Record<string, unknown>) => unknown;

const screen = own("agy-ask-question-1of3-55x40-1.6.2");
const paneId = "w1:p1";
const cleanups: (() => void)[] = [];
beforeEach(() => void vi.useFakeTimers());
afterEach(() => {
  for (const clean of cleanups.splice(0).reverse()) clean();
  needsCards.receive([]);
  vi.useRealTimers();
  vi.unstubAllGlobals();
});

const prompt = (): PanePrompt => ({ hostId: "host", paneId, episode: "e1", incarnation: 2, connection: 3, epoch: 5, reading: { type: "unmatched", lines: [] }, quiet: false, cleared: false });
const host = machine([{ id: paneId, tab: "w1:t1", agent: "agy", status: "blocked" }]);
const row = { paneID: paneId, kind: "agy", isAgent: true, status: "blocked" };

/** The card over a pane whose screen stays as it is; its reads can be held. */
async function card() {
  const typed: string[] = [];
  const dropped: string[] = [];
  const presses: ScreenPressRequest[] = [];
  const held: (() => void)[] = [];
  const pane = { holds: false, reads: 0 };
  let sight: ((shown: boolean) => void) | null = null;
  const read = async (): Promise<string> => {
    pane.reads += 1;
    if (pane.holds) await new Promise<void>((resolve) => held.push(resolve));
    return screen;
  };
  vi.stubGlobal("window", {
    herdrDesktop: {
      readScreenCard: async () => ({ type: "read", text: await read(), keys: true }),
      pressScreenKey: (request: ScreenPressRequest) => {
        presses.push(request);
        const main = { read, dropped: () => dropped.includes(request.visit), allows: () => true, untouched: () => true, send: async (key: string) => void typed.push(key) };
        return pressScreenKey(main, request.press, request, "agy");
      },
      dropScreenCard: (visit: string) => dropped.push(visit),
      onWindowSight: (listener: (shown: boolean) => void) => {
        sight = listener;
        return () => (sight = null);
      },
    },
  });
  const props = { host, row, prompt: prompt(), lines: [], covered: false, onShowTerminal: () => undefined };
  const mounted = new HookHost(ScreenCard as unknown as Component, props);
  mounted.render();
  cleanups.push(() => mounted.unmount());
  const view = (): View => elements(mounted.tree).find((element) => element.type === ScreenCardView)!.props as unknown as View;
  const wait = (ms: number): Promise<unknown> => vi.advanceTimersByTimeAsync(ms);
  await wait(0);
  return {
    pane,
    typed,
    presses,
    view,
    wait,
    click: (key: string) => view().onClick({ type: "key", key, word: view().state.question!.keys.find((each) => each.key === key)!.word } as Parameters<View["onClick"]>[0]),
    release: () => {
      pane.holds = false;
      for (const go of held.splice(0)) go();
    },
    cover: (covered: boolean) => void mounted.render({ ...props, covered }),
    window: (shown: boolean) => sight?.(shown),
    follows: () => sight !== null,
  };
}

type Card = Awaited<ReturnType<typeof card>>;
const ways: readonly (readonly [string, (shown: Card, away: boolean) => void])[] = [
  ["its tile covered", (shown, away) => shown.cover(away)],
  ["its window out of sight", (shown, away) => shown.window(!away)],
];

it.each(ways)("%s between two clicks: the second never goes, not when it shows again either", async (_name, put) => {
  const shown = await card();
  shown.click("up");
  shown.click("escape");
  await shown.wait(200);
  expect(shown.typed, "the first went, and its waits run").toEqual(["Up"]);
  put(shown, true);
  expect(shown.view().state.sending).toBeNull();
  put(shown, false);
  await shown.wait(10_000);
  expect(shown.typed).toEqual(["Up"]);
  expect(shown.presses).toHaveLength(1);
  shown.click("escape");
  await shown.wait(0);
  expect(shown.typed, "a new click goes").toEqual(["Up", "Escape"]);
});

it.each(ways)("%s with a click's read out: no key goes, and nothing is read until it shows again", async (_name, put) => {
  const shown = await card();
  shown.pane.holds = true;
  // An answer, and another click behind it.
  shown.click("enter");
  shown.click("down");
  await shown.wait(0);
  put(shown, true);
  shown.release();
  const reads = shown.pane.reads;
  await shown.wait(10_000);
  expect(shown.typed).toEqual([]);
  expect(shown.pane.reads).toBe(reads);
  put(shown, false);
  await shown.wait(0);
  expect(shown.pane.reads).toBe(reads + 1);
  expect(shown.typed).toEqual([]);
  expect(shown.presses).toHaveLength(1);
});

it("covered and its window out of sight: it follows again only when both are over", async () => {
  const shown = await card();
  shown.cover(true);
  expect(shown.follows(), "a covered card follows nothing").toBe(false);
  shown.cover(false);
  shown.window(false);
  const reads = shown.pane.reads;
  await shown.wait(10_000);
  expect(shown.pane.reads).toBe(reads);
  shown.window(true);
  await shown.wait(0);
  expect(shown.pane.reads).toBe(reads + 1);
});

it("Chat hands the card whether its tile is covered", () => {
  vi.stubGlobal("window", { herdrDesktop: { onChatUpdate: () => () => undefined, openChat: () => undefined, closeChat: () => undefined, setChatFollowing: () => undefined, listPrompts: async () => [prompt()] }, addEventListener: () => undefined, removeEventListener: () => undefined });
  needsCards.receive([prompt()]);
  for (const covered of [true, false]) {
    const chat = new HookHost(ChatView as unknown as Component, { host, row, tile: true, covered, onShowTerminal: () => undefined });
    chat.render();
    cleanups.push(() => chat.unmount());
    const needs = one(chat.tree, "NeedsCard")!;
    expect(needs.props["covered"]).toBe(covered);
    const mounted = new HookHost(NeedsCard as unknown as Component, needs.props);
    mounted.render();
    cleanups.push(() => mounted.unmount());
    expect(find(mounted.tree, "div", "ncard")).toBeDefined();
    expect(one(mounted.tree, "ScreenCard")!.props["covered"]).toBe(covered);
  }
});

it("Settings covers every tile, one or two", async () => {
  vi.useRealTimers();
  const p = await page();
  cleanups.push(p.unmount);
  p.select(paneId);
  const tiles = (): boolean[] => (one(p.app.tree, "SplitView")!.props["tiles"] as { covered?: boolean }[]).map((tile) => tile.covered === true);
  const both = (): void => {
    expect(tiles()).not.toContain(true);
    (p.sidebar()["onOpenSettings"] as () => void)();
    expect(tiles()).not.toContain(false);
    (p.sidebar()["onOpenSettings"] as () => void)();
    expect(tiles()).not.toContain(true);
  };
  both();
  p.layout(pair(), paneId);
  expect(tiles()).toHaveLength(2);
  both();
});

it("main tells the page when its window goes out of sight and comes back", () => {
  const main = readFileSync(new URL("../src/main/main.ts", import.meta.url), "utf8");
  const told = main.slice(main.indexOf("followWindowSight(window, (paused) => {")).split("\n  });")[0];
  expect(told).toContain("screenCards.setPaused(paused);");
  expect(told).toContain("contents.send(IPC.windowSight, !paused);");
  expect(readFileSync(new URL("../src/preload/preload.ts", import.meta.url), "utf8")).toContain("onWindowSight: (listener) => subscribe<boolean>(IPC.windowSight, listener)");
});
