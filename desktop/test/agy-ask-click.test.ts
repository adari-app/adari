// A click on Antigravity's question card (renderer/chat/AgyAskCard.tsx in NeedsCard.tsx, mounted): the pick is the
// answer. What it defends against: a quick second click that answers the question that came up under the pointer.

import { afterEach, beforeEach, expect, it, vi } from "vitest";

import { matchPrompt } from "../src/shared/prompt/matcher";
import type { AnswerRequest, AnswerResult } from "../src/shared/prompt/view";
import { A, agyCall, asked, FakeAgyAsk } from "./support/agy-ask-fixtures";
import { HookHost } from "./support/fake-hooks";
import { machine, one } from "./support/manage-page";

vi.mock("react", async (original) => {
  const actual = await original<typeof import("react")>();
  const { fakeReact } = await import("./support/fake-hooks");
  return { ...actual, ...fakeReact, default: { ...actual, ...fakeReact } };
});

const { AgyAskCard } = await import("../src/renderer/chat/AgyAskCard");
const { NeedsCard } = await import("../src/renderer/chat/NeedsCard");
const { needsCards } = await import("../src/renderer/chat/needs-card-store");
const { holdMs } = await import("../src/renderer/chat/screen-card-store");
const { agyAskToolName } = await import("../src/shared/prompt/agy-ask-call");

type Component = (props: Record<string, unknown>) => unknown;
type Card = Parameters<typeof AgyAskCard>[0];

const cleanups: (() => void)[] = [];
let pane = 0;
beforeEach(() => {
  vi.useFakeTimers();
  // A pane of its own for every test: the page's stores are shared.
  pane += 1;
});
afterEach(() => {
  for (const clean of cleanups.splice(0).reverse()) clean();
  needsCards.receive([]);
  vi.useRealTimers();
  vi.unstubAllGlobals();
});

/** The card over a pane that shows `text`; `call` as Chat's transcript holds it open. */
function card(text: string, call: typeof agyCall | null = null) {
  const paneId = `w1:p${pane}`;
  const requests: AnswerRequest[] = [];
  let reply: (result: AnswerResult) => void = () => undefined;
  vi.stubGlobal("window", {
    herdrDesktop: {
      answerPrompt: (request: AnswerRequest) => {
        requests.push(request);
        return new Promise<AnswerResult>((resolve) => (reply = resolve));
      },
    },
  });
  const show = (screen: string): void => {
    needsCards.receive([{ hostId: "host", paneId, episode: "e1", incarnation: 2, connection: 3, epoch: 5, reading: matchPrompt(screen, paneId, "agy"), quiet: false, cleared: false }]);
    draw();
  };
  const host = machine([{ id: paneId, tab: "w1:t1", agent: "agy", status: "blocked" }]);
  const pending = call === null ? [] : [{ toolName: agyAskToolName, askQuestions: call }];
  const needs = new HookHost(NeedsCard as unknown as Component, { host, row: { paneID: paneId, kind: "agy", isAgent: true, status: "blocked" }, pending, onShowTerminal: () => undefined });
  let mounted: HookHost<Record<string, unknown>> | null = null;
  function draw(): void {
    needs.render();
    const props = one(needs.tree, "AgyAskCard")!.props;
    if (mounted === null) mounted = new HookHost(AgyAskCard as unknown as Component, props);
    mounted.render(props);
  }
  show(text);
  cleanups.push(() => needs.unmount());
  const view = (): Card["view"] => (one(needs.tree, "AgyAskCard")!.props as unknown as Card).view;
  return {
    requests,
    show,
    view,
    /** The option at `number`'s place, on the question shown now. */
    click: (number: number): void => {
      (one(mounted!.tree, "Question")!.props["onPick"] as (option: number) => void)(number);
      draw();
    },
    press: (name: string): void => {
      const found = mounted!.tree;
      const button = JSON.stringify(found, (key, value: unknown) => (key === "_owner" || key === "_store" ? undefined : value)).includes(`"data-ask":"${name}"`);
      expect(button, name).toBe(true);
      const walk = (node: unknown): Record<string, unknown> | null => {
        if (Array.isArray(node)) return node.map(walk).find((each) => each !== null) ?? null;
        if (typeof node !== "object" || node === null || !("props" in node)) return null;
        const props = (node as { props: Record<string, unknown> }).props;
        return props["data-ask"] === name ? props : walk(props["children"]);
      };
      (walk(found)!["onClick"] as () => void)();
      draw();
    },
    answer: async (result: AnswerResult): Promise<void> => {
      reply(result);
      await vi.advanceTimersByTimeAsync(0);
      draw();
    },
    wait: (ms: number) => vi.advanceTimersByTimeAsync(ms),
  };
}

const oneQuestion = new FakeAgyAsk({ questions: [asked("Keep the old settings file?", ["Yes, keep it", "No, start fresh"])] }).text();

it("one question with one choice: the click sends it, and a second click sends nothing more", async () => {
  const shown = card(oneQuestion);
  await shown.wait(holdMs);
  shown.click(2);
  expect(shown.requests.map((request) => request.ask?.picks)).toEqual([[{ question: 1, options: [2] }]]);
  expect(shown.view().state).toBe("sending");
  shown.click(1);
  await shown.wait(holdMs);
  shown.click(1);
  expect(shown.requests).toHaveLength(1);
  expect(shown.view().picks.get(1), "the one that went").toEqual([2]);
});

it("stopped halfway, the options are the way on again, though not for a click made as it stopped", async () => {
  const shown = card(oneQuestion);
  await shown.wait(holdMs);
  shown.click(2);
  await shown.answer({ type: "refused", note: "Stopped.", terminal: true });
  expect(shown.view().state).toBe("asking");
  shown.click(2);
  expect(shown.requests).toHaveLength(1);
  await shown.wait(holdMs);
  shown.click(1);
  expect(shown.requests.map((request) => request.ask?.picks[0]?.options)).toEqual([[2], [1]]);
});

it("the next question on the screen is not answered by a quick second click", async () => {
  const shown = card(A.first);
  await shown.wait(holdMs);
  shown.click(3);
  expect(shown.requests).toHaveLength(1);
  // Answered, and the CLI shows its next question (one choice too) where the first one was.
  shown.show(A.last);
  await shown.answer({ type: "sent", label: "your answers", moved: true });
  expect(shown.view()).toMatchObject({ state: "asking", form: { pages: [{ number: 3 }] } });
  shown.click(3);
  expect(shown.requests).toHaveLength(1);
  await shown.wait(holdMs);
  shown.click(3);
  expect(shown.requests).toHaveLength(2);
});

it("several questions: one choice goes to the next by itself, tick boxes wait for Next, and one Submit sends them all", async () => {
  const shown = card(A.first, agyCall);
  await shown.wait(holdMs);
  shown.click(3);
  shown.click(3);
  expect([shown.view().page, [...shown.view().picks]], "the second click picks nothing on the next question").toEqual([1, [[1, [3]]]]);
  await shown.wait(holdMs);
  shown.click(1);
  shown.click(2);
  expect([shown.view().page, shown.view().picks.get(2)]).toEqual([1, [1, 2]]);
  shown.press("next");
  await shown.wait(holdMs);
  shown.click(2);
  expect(shown.view().page, "the picks").toBe(3);
  shown.press("submit");
  expect(shown.requests, "a second click on the last option is no Submit").toEqual([]);
  await shown.wait(holdMs);
  shown.press("submit");
  expect(shown.requests.map((request) => request.ask?.picks)).toEqual([[{ question: 1, options: [3] }, { question: 2, options: [1, 2] }, { question: 3, options: [2] }]]);
});
