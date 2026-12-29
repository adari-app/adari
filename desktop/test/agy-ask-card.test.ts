// The card of Antigravity CLI's questions in Chat (src/renderer/chat/AgyAskCard.tsx, agy-ask-cards.ts, and its branch
// in NeedsCard.tsx): its pages, picks and words, rendered as the other needs-you cards' tests render theirs.

import { readFileSync } from "node:fs";
import path from "node:path";

import { createElement } from "react";
import { renderToStaticMarkup } from "react-dom/server";
import { afterEach, beforeEach, describe, expect, it } from "vitest";

import { agyAskCards } from "../src/renderer/chat/agy-ask-cards";
import { NeedsCard } from "../src/renderer/chat/NeedsCard";
import { needsCards } from "../src/renderer/chat/needs-card-store";
import type { HostView } from "../src/shared/ipc-contract";
import { matchPrompt } from "../src/shared/prompt/matcher";
import { pendingToolCalls } from "../src/shared/prompt/subject";
import type { AnswerRequest, AnswerResult, PanePrompt } from "../src/shared/prompt/view";
import type { SidebarRow } from "../src/shared/sidebar-model";
import { A, fullLines } from "./support/agy-ask-fixtures";
import { whole } from "./support/chat-lines";

const commandAsk = readFileSync(path.join(__dirname, "fixtures/antigravity/command-ask.txt"), "utf8");
const host = { id: "box", name: "ubuntu-box", state: "connected", topology: null } as unknown as HostView;
let pane = 0;
let paneID = "";
const row = (status = "blocked", kind = "agy"): SidebarRow => ({ id: `box:${paneID}`, paneID, isAgent: true, kind, status, title: "t" }) as unknown as SidebarRow;
const prompt = (text: string, kind = "agy", more: Partial<PanePrompt> = {}): PanePrompt => ({
  hostId: "box",
  paneId: paneID,
  episode: "e1",
  incarnation: 1,
  connection: 1,
  epoch: 1,
  reading: matchPrompt(text, paneID, kind),
  quiet: false,
  cleared: false,
  ...more,
});
/** Chat's open call, as the transcript gives it. */
const pending = pendingToolCalls(whole(`${fullLines.slice(0, 2).join("\n")}\n`, "antigravity"));

let requests: AnswerRequest[] = [];
let reply: (result: AnswerResult) => void = () => undefined;
const bridge = {
  answerPrompt: (request: AnswerRequest) => {
    requests.push(request);
    return new Promise<AnswerResult>((resolve) => {
      reply = resolve;
    });
  },
};
const render = (withCall = true, status = "blocked", kind = "agy", connection = host): string =>
  renderToStaticMarkup(createElement(NeedsCard, { host: connection, row: row(status, kind), onShowTerminal: () => undefined, pending: withCall ? pending : [] }));
const view = (withCall = true) => agyAskCards.view("box", paneID, needsCards.forPane("box", paneID), withCall ? pending[0]!.askQuestions! : null);
const pick = (question: number, ...options: number[]): void => {
  const { form } = view().card!;
  for (const option of options) agyAskCards.toggle("box", paneID, form, form.pages[question - 1]!, option);
};
const turn = (page: number): void => agyAskCards.turn("box", paneID, view().card!.form, page);
const texts = (html: string): string => html.replace(/<[^>]+>/g, "|").replace(/\|+/g, "|");

const previous = (globalThis as { window?: unknown }).window;
beforeEach(() => {
  (globalThis as { window?: unknown }).window = { herdrDesktop: bridge };
  // A pane of its own for every test: the page's stores are shared.
  pane += 1;
  paneID = `w1:p${pane}`;
  requests = [];
});
afterEach(() => {
  (globalThis as { window?: unknown }).window = previous;
  needsCards.receive([]);
});

describe("the card", () => {
  it("shows a question with every option in full, though the screen hides four", () => {
    needsCards.receive([prompt(A.short)]);
    const html = render();
    expect(html).toContain('data-needs-card="agyQuestions" data-ask-state="asking"');
    expect(html).toContain("Antigravity CLI asks");
    expect(html).toContain('<div class="nc-progress">1 of 3 · Pick one</div>');
    expect(html.match(/role="radio"/g)).toHaveLength(5);
    expect(html).toContain('<span class="l wrap">(Recommended) Web app (React or Next.js)</span><span class="d">This option builds');
    expect(html).not.toContain("Write-in...");
    expect(html).toContain("Write your own answer in the Terminal");
    expect(html, "one choice: the pick goes on by itself").not.toContain("data-ask=\"next\"");
    expect(html).not.toContain("data-ask=\"submit\"");
    expect(html).not.toContain("data-ask=\"back\"");
  });

  it("ticks several where several may be picked, and one where one may", () => {
    needsCards.receive([prompt(A.first)]);
    pick(1, 2);
    pick(1, 3);
    expect(render().match(/aria-checked="true"/g)).toHaveLength(1);
    expect(render()).toContain('<button type="button" class="btn sm pri" data-ask="next">Next</button>');
    turn(1);
    expect(render(), "tick boxes wait for Next").toContain('<button type="button" class="btn sm" data-ask="next">Next</button>');
    pick(2, 1, 4, 5);
    pick(2, 4);
    const html = render();
    expect(html).toContain("2 of 3 · Pick one or more");
    expect(html.match(/role="checkbox"/g)).toHaveLength(5);
    expect([...html.matchAll(/aria-checked="true" data-ask-option="(\d)"/g)].map((found) => found[1])).toEqual(["1", "5"]);
    expect(html).toContain('data-ask="back"');
  });

  it("checks the answers on the last page, and Submit waits for all of them", () => {
    needsCards.receive([prompt(A.first)]);
    pick(1, 3);
    pick(2, 1, 2);
    turn(3);
    let html = render();
    expect(html).toContain('<div class="nc-progress">Your answers</div>');
    expect(html.match(/data-ask-picked="/g)).toHaveLength(3);
    expect(html).toContain('<span class="aa-answer none">Not answered yet</span>');
    expect(html).toMatch(/data-ask="submit" disabled=""/);
    pick(3, 2);
    html = render();
    expect(html).not.toContain("Not answered yet");
    expect(html).toMatch(/data-ask="submit">Submit</);
    expect(texts(html)).toContain("1. ");
    expect(render(true, "blocked", "agy", { ...host, state: "offline" } as unknown as HostView), "not to a machine that does not answer").toMatch(/data-ask="submit" disabled=""/);
    expect(requests, "nothing goes before Submit").toEqual([]);
  });

  it("keeps the picks while the same questions show, on any of their pages, and starts again for others", () => {
    needsCards.receive([prompt(A.first)]);
    pick(1, 3);
    turn(2);
    needsCards.receive([prompt(A.multi)]);
    expect([view().card!.page, [...view().card!.picks]]).toEqual([2, [[1, [3]]]]);
    expect([view(false).card!.page, view(false).card!.picks.size], "the screen's own question").toEqual([0, 0]);
  });

  it("asks the screen's own question without a call, and says the next one follows", () => {
    needsCards.receive([prompt(A.multi)]);
    const html = render(false);
    expect(html).toContain("2 of 3 · Pick one or more");
    expect(html).toContain("The next question shows after you answer this one.");
    expect(html).toMatch(/data-ask="submit" disabled=""/);
    needsCards.receive([prompt(A.last)]);
    const last = render(false);
    expect(last).not.toContain("The next question shows after");
    expect(last, "the last one's pick sends them all").toContain('<div class="nc-flow">Your pick sends all 3 answers.</div>');
    expect(last, "said with the options too").toContain('aria-description="Your pick sends all 3 answers."');
    needsCards.receive([prompt(A.first)]);
    expect(render(false)).toContain('aria-description="The next question shows after you answer this one."');
    expect(render(), "all of them on the card, with Submit").not.toMatch(/nc-flow|aria-description/);
  });

  it("one question with one choice has no Submit; its options are off while the machine does not answer", () => {
    needsCards.receive([prompt(A.last)]);
    const html = render(false);
    expect(html.match(/role="radio"/g)).toHaveLength(5);
    expect(html).not.toMatch(/data-ask="|aa-foot|disabled=""/);
    expect(html).toContain("Write your own answer in the Terminal");
    const offline = { ...host, state: "offline" } as unknown as HostView;
    expect(render(false, "blocked", "agy", offline).match(/role="radio"[^>]*disabled=""/g)).toHaveLength(5);
  });

  it("is another agent's nowhere, and no card without a call when options are hidden", () => {
    needsCards.receive([prompt(A.first, "claude")]);
    expect(render(true, "blocked", "claude")).not.toContain("agyQuestions");
    needsCards.receive([prompt(A.short)]);
    expect(render(false)).toContain('data-needs-card="unmatched"');
    expect(render(true, "working")).toBe("");
  });
});

describe("while and after the answer goes", () => {
  const answered = (): Promise<AnswerResult | null> => {
    needsCards.receive([prompt(A.first)]);
    pick(1, 3);
    pick(2, 1, 2);
    pick(3, 2);
    turn(3);
    return agyAskCards.submit(bridge, host, paneID, view().card!.form);
  };

  it("shows the questions sent, whatever the pane shows meanwhile, with nothing to press", async () => {
    const going = answered();
    for (const status of ["blocked", "done", "working"]) {
      needsCards.receive(status === "working" ? [] : [prompt(A.multi)]);
      const html = render(true, status);
      expect(html, status).toContain('data-ask-state="sending"');
      expect(html).toContain("Submitting…");
      expect(html.match(/<button[^>]*data-ask[^>]*>/g)!.every((button) => button.includes('disabled=""')), status).toBe(true);
    }
    pick(1, 1);
    expect(view().card!.picks.get(1), "nothing changes under it").toEqual([3]);
    needsCards.receive([prompt(A.after, "agy", { quiet: true })]);
    reply({ type: "sent", label: "your answers" });
    await going;
    const html = render();
    expect(html).toContain('data-ask-state="sent"');
    expect(html).toContain("Sent your answers");
    expect(html).not.toContain("data-ask=\"submit\"");
    expect(html).not.toContain("nc-foot");
    needsCards.receive([]);
    expect(render(true, "working")).toBe("");
  });

  it("one question with one choice: the picked option shows that it goes, the others are off, and it stays answerable when it stops", async () => {
    needsCards.receive([prompt(A.last)]);
    const { form } = view(false).card!;
    const going = agyAskCards.pick(bridge, host, paneID, form, form.pages[0]!, 2);
    expect(requests.map((request) => request.ask?.picks)).toEqual([[{ question: 3, options: [2] }]]);
    const html = render(false);
    expect(html).toContain('data-ask-state="sending"');
    expect(html.match(/role="radio"[^>]*disabled=""/g)).toHaveLength(5);
    expect(html.match(/class="spin"/g)).toHaveLength(1);
    expect(html).toMatch(/aria-checked="true" data-ask-option="2"(?:(?!<\/button>).)*class="spin"/);
    reply({ type: "refused", note: "Stopped: a key had no effect on the screen.", terminal: true });
    await going;
    const stopped = render(false);
    expect(stopped).toContain("Stopped: a key had no effect on the screen.");
    expect(stopped).toContain("Answer in Terminal");
    expect(stopped).not.toMatch(/role="radio"[^>]*disabled=""/);
  });

  it("says why it stopped over the card, with the Terminal to finish in", async () => {
    const going = answered();
    reply({ type: "refused", note: "Stopped: a key had no effect on the screen.", terminal: true });
    await going;
    const html = render();
    expect(html).toContain('<div class="nc-note" role="status">Stopped: a key had no effect on the screen.</div>');
    expect(html).toContain("Answer in Terminal");
    expect(html).not.toContain("Sent");
    expect(html).toMatch(/data-ask="submit">Submit</);
  });

  it("offers no second Submit when the last key is in doubt", async () => {
    const going = answered();
    needsCards.receive([prompt(A.last)]);
    reply({ type: "unsettled", label: "your answers", note: "Not sure." });
    await going;
    const html = render();
    expect(html).toContain('data-ask-state="unsure"');
    expect(html).toContain("Not sure.");
    expect(html).not.toContain("data-ask=\"submit\"");
    expect(html).not.toContain("Sent");
    turn(1);
    expect(render().match(/role="checkbox"[^>]*disabled=""/g)).toHaveLength(5);
  });

  it("keeps the reason on show with the dialog gone, on its own or under the next card", async () => {
    const going = answered();
    needsCards.receive([]);
    reply({ type: "refused", note: "Stopped: the screen no longer shows the question you answered.", terminal: true });
    await going;
    const alone = render(true, "done");
    expect(alone).toContain('data-needs-card="agyQuestionsNote"');
    expect(alone).toContain("Stopped: the screen no longer shows");
    expect(alone).toContain('data-ask="close"');
    needsCards.receive([prompt("Something is running", "agy", { reading: { type: "unmatched", lines: ["Something is running"] } })]);
    expect(render()).toContain("Stopped: the screen no longer shows");
    expect(render(true, "blocked", "claude"), "not on another agent's pane").not.toContain("Stopped");
    agyAskCards.dismiss("box", paneID);
    expect(render(true, "done")).toBe("");
  });

  it("ends the reason when another question shows later", async () => {
    const going = answered();
    needsCards.receive([]);
    reply({ type: "refused", note: "Stopped.", terminal: true });
    await going;
    needsCards.receive([prompt(commandAsk)]);
    expect(view().note).toBeNull();
    needsCards.receive([]);
    expect(render(true, "done")).toBe("");
  });
});
