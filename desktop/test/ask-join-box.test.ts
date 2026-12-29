// The message box under the needs-you cards, mounted as Chat mounts it (MainPane.tsx Composer): what it says, and the
// note a Send leaves, over Antigravity CLI's questions, their answer on its way and gone, a question no reader knows,
// and Codex at work with questions of its own. The words alone: ask-join.test.ts.

import { afterEach, expect, it, vi } from "vitest";

import { matchPrompt } from "../src/shared/prompt/matcher";
import { screenTexts } from "../src/shared/prompt/screen-keys";
import type { AnswerResult, PanePrompt } from "../src/shared/prompt/view";
import { A } from "./support/agy-ask-fixtures";
import { elements, find, HookHost } from "./support/fake-hooks";
import { machine, page, unmountPanes } from "./support/manage-page";

vi.mock("react", async (original) => {
  const actual = await original<typeof import("react")>();
  const { fakeReact } = await import("./support/fake-hooks");
  return { ...actual, ...fakeReact, default: { ...actual, ...fakeReact } };
});

const { agyAskCards } = await import("../src/renderer/chat/agy-ask-cards");
const { needsCards } = await import("../src/renderer/chat/needs-card-store");
const { composerDrafts } = await import("../src/renderer/components/composer-drafts");
const { Composer } = await import("../src/renderer/components/MainPane");

const paneId = "w1:p1";
const cleanups: (() => void)[] = [];
afterEach(() => {
  unmountPanes();
  for (const clean of cleanups.splice(0).reverse()) clean();
  needsCards.receive([]);
  composerDrafts.clear();
  vi.unstubAllGlobals();
});

async function box(kind: string, status: string) {
  const host = machine([{ id: paneId, tab: "w1:t1", agent: kind, status }]);
  const win = await page({ hosts: [host] });
  cleanups.push(win.unmount);
  win.select(paneId);
  const props = win.main()!;
  const mounted = new HookHost(Composer as unknown as (props: object) => unknown, { host: props.host, row: props.row });
  mounted.render();
  cleanups.push(() => mounted.unmount());
  const show = (text: string | null): void => {
    const prompt: PanePrompt = { hostId: "host", paneId, episode: "e1", incarnation: 2, connection: 3, epoch: 5, reading: text === null ? { type: "unmatched", lines: [] } : matchPrompt(text, paneId, kind), quiet: false, cleared: false };
    needsCards.receive([prompt]);
  };
  const placeholder = (): unknown => {
    mounted.render();
    return find(mounted.tree, "textarea")!.props["placeholder"];
  };
  /** Presses Send on a draft: the note it leaves, the draft kept. */
  const send = (): string | null => {
    composerDrafts.edit(`host/${paneId}`, "hello");
    mounted.render();
    const button = elements(mounted.tree).find((element) => element.type === "button" && element.props["aria-label"] === "Send")!;
    (button.props["onClick"] as () => void)();
    expect(composerDrafts.get(`host/${paneId}`).text).toBe("hello");
    return needsCards.card("host", paneId).boxNote;
  };
  return { host: props.host as Parameters<typeof agyAskCards.submit>[1], show, placeholder, send };
}

it("follows the answer to Antigravity's questions: waiting, sending, sent, then the next question", async () => {
  const s = await box("agy", "blocked");
  s.show(A.last);
  expect(s.placeholder()).toBe("Antigravity CLI is waiting on the question above");
  expect(s.send()).toBe("Not sent: Antigravity CLI is waiting on the question above. The text is kept.");

  const { form } = agyAskCards.view("host", paneId, needsCards.forPane("host", paneId), null).card!;
  agyAskCards.toggle("host", paneId, form, form.pages[0]!, 1);
  let reply: (result: AnswerResult) => void = () => undefined;
  const going = agyAskCards.submit({ answerPrompt: () => new Promise<AnswerResult>((resolve) => (reply = resolve)) }, s.host, paneId, form);
  expect(s.send()).toBe("Not sent: an answer to this question is already going. The text is kept.");
  s.show(null);
  reply({ type: "sent", label: "your answers" });
  await going;
  expect(s.placeholder()).toBe("Antigravity CLI has your answers");
  expect(s.send()).toBe("Not sent: Antigravity CLI has your answers and has not moved on yet. The text is kept.");

  s.show("Some new tool\n\nDo it now? [y/N]\n(press the key)\nesc to cancel");
  expect(s.placeholder()).toBe("Antigravity CLI is waiting on the question above");
  expect(s.send()).toBe(screenTexts.box("agy"));
});

it("points at the card in Chat for a question no reader knows, and is free while Codex works", async () => {
  const s = await box("codex", "blocked");
  s.show("Pick a shape\n\n> Circle\n  Triangle\n\n  \u2191/\u2193 Navigate \u00B7 enter Select \u00B7 esc Skip");
  expect(s.send()).toBe("Not sent: Codex is asking a question. Answer it in the card in Chat, then send. The text is kept.");
  unmountPanes();
  for (const clean of cleanups.splice(0).reverse()) clean();
  needsCards.receive([]);
  // The questions Codex asks while it works hold nothing up: no waiting words, no note.
  const working = await box("codex", "working");
  expect(working.placeholder()).not.toMatch(/waiting on|has your answers/u);
});
