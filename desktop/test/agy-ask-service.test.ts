// The answer to Antigravity CLI's questions from Chat's card to the pane's keys: the card's own store
// (src/renderer/chat/agy-ask-cards.ts), the request's check (view.ts isAnswerRequest), and main's drive
// (src/main/prompt/prompts.ts), through the real HostRegistry and HerdrClient on a pane that draws and answers the
// dialog as CLI 1.6.2 was seen to. A port of the store cases of CompanionAgyAskCardTests.swift.

import { readFileSync } from "node:fs";
import path from "node:path";

import { describe, expect, it } from "vitest";

import { HostRegistry } from "../src/main/hosts";
import { PaneInputs } from "../src/main/pane-inputs";
import { PromptService } from "../src/main/prompt/prompts";
import { AgyAskCards } from "../src/renderer/chat/agy-ask-cards";
import { NeedsCardStore } from "../src/renderer/chat/needs-card-store";
import { PaneReadGate } from "../src/shared/chat/live-reader";
import type { AgyAskCall } from "../src/shared/prompt/agy-ask-call";
import { agyAskStopText } from "../src/shared/prompt/agy-ask-drive";
import { readingAgyAsk, readingMatch } from "../src/shared/prompt/matcher";
import { agyAskKey, answerTexts, isAnswerRequest, type AnswerRequest, type AnswerResult } from "../src/shared/prompt/view";
import { A, agyCall, asked, FakeAgyAsk } from "./support/agy-ask-fixtures";
import { backend, clock, FakeHerdr, snapshot, type Json } from "./support/prompt-herdr";

const pane = "w1:p1";
const commandAsk = readFileSync(path.join(__dirname, "fixtures/antigravity/command-ask.txt"), "utf8");
/** The agent at work, its box empty: nothing asks. */
const atWork = ["● Working on it", "", "─".repeat(80), "> ", "─".repeat(80), "esc to stop"].join("\n");
type Picks = Record<number, number[]>;
const three: Picks = { 1: [3], 2: [1, 2], 3: [2] };

/** A fake Herdr whose w1:p1 is the dialog's pane, until `still` holds another screen. */
class AskHerdr extends FakeHerdr {
  still: string | null = null;
  /** Runs once a key was taken, before its reply. */
  afterKeys: (() => Promise<void> | void) | null = null;

  constructor(
    json: Json,
    readonly fake: FakeAgyAsk,
  ) {
    super(json, { [pane]: [""] });
  }

  override async roundTrip(line: string): Promise<string> {
    const { id, method, params } = JSON.parse(line) as { id: unknown; method: string; params?: { pane_id?: string; keys?: string[] } };
    if (params?.pane_id !== pane || (method !== "pane.read" && method !== "pane.send_keys") || (method === "pane.read" && this.readFails)) return super.roundTrip(line);
    this.requests.push(line);
    if (method === "pane.read") {
      const text = this.still ?? this.fake.read();
      return JSON.stringify({ id, result: { type: "pane_read", read: { pane_id: pane, workspace_id: "w1", tab_id: "w1:t1", source: "recent", format: "text", text, revision: 1, truncated: false } } });
    }
    if (this.still === null) for (const key of params.keys ?? []) this.fake.send(key);
    await this.afterKeys?.();
    return JSON.stringify({ id, result: { type: "ok" } });
  }

  status(value: string): void {
    this.paneEntry(pane)["agent_status"] = value;
    const agent = this.agentEntry(pane);
    agent["agent_status"] = value;
    agent["status_since_unix_ms"] = (agent["status_since_unix_ms"] as number) + 1_000;
  }
}

async function connected(fake: FakeAgyAsk, status = "blocked", still: string | null = null) {
  const json = snapshot();
  json["panes"] = [{ pane_id: pane, terminal_id: "term-1", workspace_id: "w1", tab_id: "w1:t1", focused: true, agent: "agy", agent_status: status, revision: 1 }];
  json["agents"] = [{ pane_id: pane, agent: "agy", agent_status: status, status_since_unix_ms: 1_000, agent_session: { source: "herdr:antigravity_cli", agent: "agy", kind: "id", value: "s-1" } }];
  const herdr = new AskHerdr(json, fake);
  herdr.still = still;
  const epoch = { value: 1 };
  const registry = new HostRegistry(() => undefined);
  registry.add({ id: "mac", name: "Mac mini", kind: "demo", address: "demo", platform: "macOS" }, backend(herdr, epoch));
  await registry.refreshAll();
  const inputs = new PaneInputs();
  const time = clock();
  const prompts = new NeedsCardStore();
  const cards = new AgyAskCards(prompts);
  const service = new PromptService(registry, (pushed) => prompts.receive(pushed), time, new PaneReadGate(), inputs);
  await service.tick();
  const requests: AnswerRequest[] = [];
  const bridge = {
    answerPrompt: (request: AnswerRequest): Promise<AnswerResult> => {
      // As the page's message arrives: copied, and checked.
      const received = structuredClone(request);
      requests.push(received);
      expect(isAnswerRequest(received)).toBe(true);
      return service.answer(received);
    },
  };
  const view = (call: AgyAskCall | null = agyCall) => cards.view("mac", pane, prompts.forPane("mac", pane), call);
  /** Picks on the card and presses Submit. */
  const submit = async (picks: Picks, call: AgyAskCall | null = agyCall): Promise<AnswerResult | null> => {
    const form = view(call).card!.form;
    for (const [question, options] of Object.entries(picks)) {
      const page = form.pages.find((each) => each.number === Number(question))!;
      for (const option of options) if (view(call).card!.picks.get(page.number)?.includes(option) !== true) cards.toggle("mac", pane, form, page, option);
    }
    return cards.submit(bridge, registry.list()[0]!, pane, form);
  };
  /** The next look at the machine: its snapshot, then the pane, a while later. */
  const next = async (): Promise<void> => {
    time.t += 2_500;
    await registry.refreshAll();
    await service.tick();
  };
  return { herdr, registry, epoch, inputs, service, prompts, cards, bridge, requests, view, submit, next };
}

const shown = (setup: Awaited<ReturnType<typeof connected>>) => readingAgyAsk(setup.prompts.forPane("mac", pane)?.reading ?? null);

describe("Submit", () => {
  it.each(["blocked", "done"])("answers every question, some options hidden, on a pane Herdr calls %s", async (status) => {
    const fake = new FakeAgyAsk(agyCall, { width: 55, optionRows: 12 });
    const setup = await connected(fake, status);
    expect(setup.view().card?.form.pages.map((page) => page.options.length)).toEqual([5, 5, 5]);
    setup.cards.turn("mac", pane, setup.view().card!.form, 2);
    expect(fake.keys, "nothing before Submit").toEqual([]);
    expect(await setup.submit(three)).toEqual({ type: "sent", label: "your answers" });
    expect([fake.submitted, fake.unseen]).toEqual([[[3], [1, 2], [2]], []]);
    expect(shown(setup), "the dialog is gone").toBeNull();
    expect(setup.view().card?.state ?? "gone").toBe(status === "blocked" ? "sent" : "gone");
    expect(setup.herdr.sent("pane.send_keys").every((params) => (params["keys"] as string[]).length === 1), "one key at a time").toBe(true);
  });

  it("one question with one choice: the click on the option is all it takes", async () => {
    const fake = new FakeAgyAsk({ questions: [asked("Keep the old settings file?", ["Yes, keep it", "No, start fresh"])] });
    const setup = await connected(fake);
    const { form } = setup.view(null).card!;
    expect(await setup.cards.pick(setup.bridge, setup.registry.list()[0]!, pane, form, form.pages[0]!, 2)).toEqual({ type: "sent", label: "your answers" });
    expect([fake.submitted, fake.keys, fake.unseen]).toEqual([[[2]], ["2"], []]);
    expect(setup.requests).toHaveLength(1);
  });

  it("goes on while Herdr calls the pane done and blocked in turn", async () => {
    const fake = new FakeAgyAsk();
    const setup = await connected(fake);
    setup.herdr.afterKeys = async () => {
      setup.herdr.status(fake.keys.length % 2 === 0 ? "blocked" : "done");
      await setup.registry.refreshAll();
      await setup.service.tick();
      expect(fake.closed ? "sending" : setup.view().card?.state).toBe("sending");
    };
    expect(await setup.submit(three)).toMatchObject({ type: "sent" });
    expect(fake.submitted).toEqual([[3], [1, 2], [2]]);
  });

  it("answers the screen's own question, and the next one is free to answer", async () => {
    const fake = new FakeAgyAsk();
    const setup = await connected(fake);
    expect(await setup.submit({ 1: [2] }, null)).toMatchObject({ type: "sent", moved: true });
    expect(shown(setup)?.number).toBe(2);
    expect(setup.view(null)).toMatchObject({ card: { state: "asking", page: 0 }, note: null });
    expect(setup.view(null).card!.picks.size).toBe(0);
    expect(await setup.submit({ 2: [4] }, null)).toMatchObject({ type: "sent", moved: true });
    expect(await setup.submit({ 3: [1] }, null)).toEqual({ type: "sent", label: "your answers" });
    expect(fake.submitted).toEqual([[2], [4], [1]]);
  });

  it("does nothing without a pick for every question, and once at a time", async () => {
    const setup = await connected(new FakeAgyAsk());
    expect(await setup.submit({ 1: [3], 3: [2] })).toBeNull();
    expect(setup.requests).toEqual([]);
    const both = [setup.submit(three), setup.submit({})];
    expect((await Promise.all(both)).map((result) => result?.type ?? null)).toEqual(["sent", null]);
    expect(setup.requests).toHaveLength(1);
  });
});

describe("an answer that stops", () => {
  it("says so when the dialog closes part way, and the note stays until it is closed", async () => {
    for (const status of ["blocked", "done"]) {
      const fake = new FakeAgyAsk();
      const setup = await connected(fake, status);
      fake.afterKey = (count) => {
        if (count === 4) fake.closed = true;
      };
      expect(await setup.submit(three)).toEqual({ type: "refused", note: agyAskStopText({ why: "changed" }), terminal: true });
      expect([fake.keys.length, fake.submitted]).toEqual([4, null]);
      expect(setup.view(), status).toEqual({ card: null, note: agyAskStopText({ why: "changed" }) });
      await setup.next();
      expect(setup.view().note).toBe(agyAskStopText({ why: "changed" }));
      setup.cards.dismiss("mac", pane);
      expect(setup.view()).toEqual({ card: null, note: null });
    }
  });

  it("stops for typing in its Terminal, before the first key and after it", async () => {
    const fake = new FakeAgyAsk();
    const setup = await connected(fake);
    fake.afterKey = (count) => {
      if (count === 2) setup.inputs.bump("mac", pane);
    };
    const result = await setup.submit(three);
    expect(result).toEqual({ type: "refused", note: "Stopped part way: there was typing in its Terminal. Nothing more was sent. Finish it in the Terminal.", terminal: true });
    expect([fake.keys.length, fake.submitted]).toEqual([2, null]);
    // The picks are kept, and the answer can go again.
    expect(setup.view().card).toMatchObject({ state: "asking" });
    fake.afterKey = null;
    expect(await setup.submit({})).toMatchObject({ type: "sent" });
    expect(fake.submitted).toEqual([[3], [1, 2], [2]]);
  });

  it("gives another question on the screen no key", async () => {
    const fake = new FakeAgyAsk();
    const setup = await connected(fake);
    setup.herdr.still = commandAsk;
    expect(await setup.submit(three)).toMatchObject({ type: "changed", note: answerTexts.changed });
    expect(setup.herdr.sent("pane.send_keys")).toEqual([]);
    expect(readingMatch(setup.prompts.forPane("mac", pane)!.reading)?.kind).toBe("agyAsk");
    expect(setup.view(), "said over the question that shows now").toEqual({ card: null, note: answerTexts.changed });
  });

  it("stops when the agent, the session or the connection changes under it", async () => {
    const changes: [string, (setup: Awaited<ReturnType<typeof connected>>) => void][] = [
      ["session", (setup) => void (setup.herdr.agentEntry(pane)["agent_session"] = { source: "herdr:antigravity_cli", agent: "agy", kind: "id", value: "s-2" })],
      ["terminal", (setup) => void (setup.herdr.paneEntry(pane)["terminal_id"] = "term-9")],
      ["connection", (setup) => void (setup.epoch.value += 1)],
    ];
    for (const [name, change] of changes) {
      const fake = new FakeAgyAsk();
      const setup = await connected(fake);
      setup.herdr.afterKeys = async () => {
        if (fake.keys.length !== 3) return;
        change(setup);
        await setup.registry.refreshAll();
      };
      const result = await setup.submit(three);
      expect(result, name).toMatchObject({ type: "refused", terminal: true });
      expect(result?.type === "refused" && result.note, name).toMatch(/^Stopped part way: .* Finish it in the Terminal\.$/);
      expect([fake.keys.length, fake.submitted], name).toEqual([3, null]);
    }
  });

  it("is not sure when the dialog stays after the last key: no Sent, no second answer", async () => {
    const fake = new FakeAgyAsk();
    const setup = await connected(fake);
    setup.herdr.afterKeys = () => {
      // The last key was taken, and the screen still shows its question.
      if (fake.closed) {
        const last = new FakeAgyAsk();
        last.question = 2;
        setup.herdr.still = last.text();
      }
    };
    const result = await setup.submit(three);
    expect(result?.type).toBe("unsettled");
    expect(setup.view()).toMatchObject({ card: { state: "unsure" }, note: "The last key was sent, but the screen does not show that it took. Check in the Terminal." });
    const sent = setup.herdr.sent("pane.send_keys").length;
    await setup.next();
    expect(setup.view().card?.state).toBe("unsure");
    expect(await setup.submit({}), "main refuses it too").toMatchObject({ type: "refused", note: answerTexts.answered });
    expect(setup.herdr.sent("pane.send_keys")).toHaveLength(sent);
    // The person moved the dialog in the Terminal: it waits, so it can be answered.
    setup.herdr.still = new FakeAgyAsk().text();
    await setup.next();
    expect(setup.view().card?.state).toBe("asking");
  });

  it("an earlier question without an answer: the card is that question, and says why", async () => {
    const fake = new FakeAgyAsk();
    fake.picks[0] = new Set([1]);
    fake.question = 2;
    const setup = await connected(fake);
    const result = await setup.submit({ 3: [1] }, null);
    expect(result).toMatchObject({ type: "refused", note: agyAskStopText({ why: "earlierUnanswered", question: 2 }) });
    expect(setup.view(null)).toMatchObject({ card: { state: "asking", form: { pages: [{ number: 2 }] } }, note: agyAskStopText({ why: "earlierUnanswered", question: 2 }) });
    await setup.next();
    expect(setup.view(null).note).not.toBeNull();
  });
});

// Learned on the phone: the sent card belongs to its own questions.
describe("“Sent your answers”", () => {
  it("never comes back with a later permission's answer on the pane", async () => {
    const fake = new FakeAgyAsk();
    fake.after = atWork;
    const setup = await connected(fake);
    await setup.submit(three);
    expect(setup.view().card?.state).toBe("sent");
    await setup.next();
    expect(setup.view().card?.state, "a quiet screen in the same block").toBe("sent");

    // Still the same block for Herdr: the CLI asks for a permission, the person answers it, and nothing asks again.
    setup.herdr.still = commandAsk;
    await setup.next();
    expect(setup.view()).toEqual({ card: null, note: null });
    const match = readingMatch(setup.prompts.forPane("mac", pane)!.reading)!;
    await setup.prompts.answer({ ...setup.bridge, listPrompts: undefined!, onPromptsChanged: undefined! }, setup.registry.list()[0]!, pane, "agy", match, match.options[0]!);
    expect(setup.prompts.card("mac", pane).sent?.label).toBe(match.options[0]!.label);
    expect(setup.view()).toEqual({ card: null, note: null });
    setup.herdr.still = atWork;
    await setup.next();
    await setup.next();
    expect(setup.view()).toEqual({ card: null, note: null });
  });

  it("ends with its block, and for the same questions asked again", async () => {
    const setup = await connected(new FakeAgyAsk());
    await setup.submit(three);
    expect(setup.view().card?.state).toBe("sent");
    setup.herdr.still = new FakeAgyAsk().text();
    await setup.next();
    expect(setup.view().card).toMatchObject({ state: "asking", page: 0 });
    expect(setup.view().card!.picks.size, "nothing picked for them yet").toBe(0);

    const block = await connected(new FakeAgyAsk());
    await block.submit(three);
    block.herdr.status("working");
    await block.next();
    expect(block.view()).toEqual({ card: null, note: null });
  });

  it("gives way to a screen that asks something no reader knows", async () => {
    const setup = await connected(new FakeAgyAsk());
    await setup.submit(three);
    setup.herdr.still = "Some new tool\n\nDo it now? [y/N]\n(press the key)\nesc to cancel";
    await setup.next();
    expect(setup.view().card).toBeNull();
  });
});

describe("the page's request", () => {
  it("is checked: whole questions, option numbers, and its own key", async () => {
    const setup = await connected(new FakeAgyAsk());
    await setup.submit(three);
    const request = setup.requests[0]!;
    expect(request).toMatchObject({ key: agyAskKey, ask: { picks: [{ question: 1, options: [3] }, { question: 2, options: [1, 2] }, { question: 3, options: [2] }] } });
    expect(isAnswerRequest({ ...request, ask: { ...request.ask, call: null } })).toBe(true);
    for (const bad of [
      { ...request, key: "1" },
      { ...request, ask: undefined },
      { ...request, ask: null },
      { ...request, ask: { call: null, picks: [] } },
      { ...request, ask: { call: null, picks: [{ question: 0, options: [1] }] } },
      { ...request, ask: { call: null, picks: [{ question: 1, options: ["1"] }] } },
      { ...request, ask: { call: { questions: [{ question: "Q", options: "A", isMulti: false }] }, picks: request.ask!.picks } },
    ]) {
      expect(isAnswerRequest(bad), JSON.stringify(bad).slice(0, 80)).toBe(false);
    }
  });

  it("answers nothing for questions the pane never showed, or the dialog's key alone", async () => {
    const setup = await connected(new FakeAgyAsk());
    await setup.submit(three);
    const request = setup.requests[0]!;
    const other = await connected(new FakeAgyAsk());
    const call: AgyAskCall = { questions: agyCall.questions.map((question) => ({ ...question, question: `${question.question} Or not?` })) };
    expect(await other.service.answer({ ...request, ask: { call, picks: request.ask!.picks } })).toMatchObject({ type: "changed" });
    expect(await other.service.answer({ ...request, episode: "another block" })).toMatchObject({ type: "changed" });
    // A digit for the dialog is no option of it.
    const { ask: _ask, ...plain } = request;
    expect(await other.service.answer({ ...plain, key: "3" })).not.toMatchObject({ type: "sent" });
    expect(other.herdr.sent("pane.send_keys")).toEqual([]);
  });
});

it("the 24-row sample: the call's card, or none without a call (the screen's lines are another card's)", async () => {
  for (const status of ["blocked", "done"]) {
    const setup = await connected(new FakeAgyAsk(), status, A.short);
    expect(setup.view(agyCall).card?.form.pages[0]?.options, status).toHaveLength(5);
    expect(setup.view(null), status).toEqual({ card: null, note: null });
    expect(setup.prompts.forPane("mac", pane)?.reading?.type).toBe("unmatched");
  }
});
