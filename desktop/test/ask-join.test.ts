// Where the cards of the known questions meet the card for a question no reader knows: Antigravity CLI's question
// dialog and its drive, Codex's questions at any width and the ones it asks while it works, and the screen with its
// keys. One pane has one card, and one answer or key on its way at a time. Main's services run for real, on a fake
// Herdr; the dialog is the one support/agy-ask-fixtures.ts draws, Codex's question the one codex-drawing.ts does.

import { createElement } from "react";
import { renderToStaticMarkup } from "react-dom/server";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

import { HostRegistry } from "../src/main/hosts";
import { PaneInputs } from "../src/main/pane-inputs";
import { PromptService } from "../src/main/prompt/prompts";
import { ScreenCardService } from "../src/main/prompt/screen-card";
import { agyAskCards } from "../src/renderer/chat/agy-ask-cards";
import { liveRows } from "../src/renderer/chat/live-rows";
import { NeedsCard } from "../src/renderer/chat/NeedsCard";
import { needsCards } from "../src/renderer/chat/needs-card-store";
import { stopBindingOf } from "../src/shared/agent-stop";
import { agyAskToolName, type AgyAskCall } from "../src/shared/prompt/agy-ask-call";
import type { ChatToolCall } from "../src/shared/chat/model";
import { PaneReadGate } from "../src/shared/chat/live-reader";
import { boxAnswer } from "../src/shared/prompt/box";
import { pressesOf, pressOfKey, pressOfOption, screenTexts, type ScreenCardPane, type ScreenPressRequest } from "../src/shared/prompt/screen-keys";
import { readScreenQuestion, type ScreenKey } from "../src/shared/prompt/screen-question";
import { answerTexts, applyAgyQuestions, type AnswerRequest, type AnswerResult } from "../src/shared/prompt/view";
import type { HostView } from "../src/shared/ipc-contract";
import type { SidebarRow } from "../src/shared/sidebar-model";
import { A, agyCall, FakeAgyAsk } from "./support/agy-ask-fixtures";
import { D, questionScreen } from "./support/codex-drawing";
import { backend, clock, FakeHerdr, snapshot, type Json } from "./support/prompt-herdr";
import { app, own, shownScreens } from "./support/screen-fixtures";

const paneId = "w1:p1";
const unknown = "Pick a shape for the badge\n\n> Circle\n  Triangle\n\n  \u2191/\u2193 Navigate \u00B7 enter Select \u00B7 esc Skip";
const asyncRows = "  ? 2 questions \u00B7 15s\n    \u21E7\u2190 to answer\n";
const codexBox = `\u2022 Working on it.\n\n${asyncRows}\n\u203A Ask Codex to do anything\n\n  gpt-model-1 xhigh \u00B7 ~/work\n  ? for shortcuts\n`;
/** Options hidden: Antigravity's dialog on a short pane, as 1.6.2 draws it. */
const short = { width: 55, optionRows: 12 };
const three: Record<number, number[]> = { 1: [3], 2: [1, 2], 3: [2] };

/** w1:p1 is the dialog's pane, until `still` holds another screen. */
class JoinHerdr extends FakeHerdr {
  still: string | null = null;
  /** Runs once a key was taken, before its reply. */
  afterKeys: (() => Promise<void> | void) | null = null;
  /** Runs once, while the next read is out. */
  whileReading: (() => Promise<void> | void) | null = null;

  constructor(
    json: Json,
    readonly fake: FakeAgyAsk,
  ) {
    super(json, { [paneId]: [""] });
  }

  override async roundTrip(line: string): Promise<string> {
    const { id, method, params } = JSON.parse(line) as { id: unknown; method: string; params?: { keys?: string[]; lines?: number } };
    if (method !== "pane.read" && method !== "pane.send_keys") return super.roundTrip(line);
    this.requests.push(line);
    if (method === "pane.send_keys") {
      if (this.still === null) for (const key of params?.keys ?? []) this.fake.send(key);
      await this.afterKeys?.();
      return JSON.stringify({ id, result: { type: "ok" } });
    }
    const text = (this.still ?? this.fake.read()).split("\n").slice(-(params?.lines ?? 40)).join("\n");
    const meanwhile = this.whileReading;
    this.whileReading = null;
    await meanwhile?.();
    return JSON.stringify({ id, result: { type: "pane_read", read: { pane_id: paneId, workspace_id: "w1", tab_id: "w1:t1", source: "recent", format: "text", text, revision: 1, truncated: false } } });
  }
}

async function join(options: { readonly kind?: string; readonly status?: string; readonly fake?: FakeAgyAsk; readonly still?: string } = {}) {
  const { kind = "agy", status = "blocked", fake = new FakeAgyAsk(agyCall, short) } = options;
  const json = snapshot();
  json["panes"] = [{ pane_id: paneId, terminal_id: "term-1", workspace_id: "w1", tab_id: "w1:t1", focused: true, agent: kind, agent_status: status, revision: 1 }];
  json["agents"] = [{ pane_id: paneId, agent: kind, agent_status: status, status_since_unix_ms: 1_000, agent_session: { source: `herdr:${kind}`, agent: kind, kind: "id", value: "s-1" } }];
  const herdr = new JoinHerdr(json, fake);
  herdr.still = options.still ?? null;
  const registry = new HostRegistry(() => undefined);
  registry.add({ id: "mac", name: "Mac mini", kind: "demo", address: "demo", platform: "macOS" }, backend(herdr, { value: 1 }));
  await registry.refreshAll();
  const time = clock();
  const inputs = new PaneInputs();
  const gate = new PaneReadGate();
  const prompts = new PromptService(registry, (pushed) => needsCards.receive(pushed), time, gate, inputs);
  await prompts.tick();
  const screens = new ScreenCardService(registry, prompts, gate, inputs);
  const host = (): HostView => applyAgyQuestions(registry.list(), needsCards.all())[0]!;
  const binding = () => stopBindingOf(registry.list()[0]!, paneId, "the agent");
  const prompt = () => needsCards.forPane("mac", paneId);
  const pane = (): ScreenCardPane => ({ hostId: "mac", paneId, episode: prompt()?.episode ?? "none", binding: binding() });
  /** A click on a key of the unknown question's card, over what the pane shows now. */
  const press = (key: ScreenKey | number): ScreenPressRequest => {
    const question = readScreenQuestion(herdr.still ?? fake.text(), kind);
    const { options: numbers, keys } = pressesOf(question);
    const button = typeof key === "number" ? pressOfOption(numbers.find((option) => option.number === key)!) : pressOfKey(keys.find((named) => named.key === key)!);
    return { ...pane(), visit: "1.0", press: button, rows: question.rows, withAbove: false };
  };
  const bridge = { answerPrompt: (request: AnswerRequest): Promise<AnswerResult> => prompts.answer(request) };
  const view = (call: AgyAskCall | null = agyCall) => agyAskCards.view("mac", paneId, prompt(), call);
  const pick = (picks: Record<number, number[]>, call: AgyAskCall | null = agyCall) => {
    const { form } = view(call).card!;
    for (const [question, numbers] of Object.entries(picks)) {
      const page = form.pages.find((each) => each.number === Number(question))!;
      for (const number of numbers) if (view(call).card!.picks.get(page.number)?.includes(number) !== true) agyAskCards.toggle("mac", paneId, form, page, number);
    }
    return form;
  };
  /** Picks on Antigravity's card and presses Submit: main's drive answers the dialog. */
  const submit = (picks = three, call: AgyAskCall | null = agyCall) => agyAskCards.submit(bridge, registry.list()[0]!, paneId, pick(picks, call));
  /** Chat's needs-you slot, `call` the one its transcript holds open. */
  const chat = (call: AgyAskCall | null = null): string => {
    const agent = registry.list()[0]!.topology!.agents[0]!;
    const now = host().topology!.agents[0]!;
    // As the sidebar's row: an agent with input pending waits on you.
    const row = { id: `mac:${paneId}`, paneID: paneId, isAgent: true, kind, status: now.inputPending === true ? "blocked" : now.agentStatus, title: agent.agent } as unknown as SidebarRow;
    const pending = call === null ? [] : [{ toolName: agyAskToolName, askQuestions: call } as unknown as ChatToolCall];
    return renderToStaticMarkup(createElement(NeedsCard, { host: host(), row, onShowTerminal: () => undefined, pending }));
  };
  const next = async (): Promise<void> => {
    time.t += 2_500;
    await registry.refreshAll();
    await prompts.tick();
  };
  const typed = (): string[] => herdr.sent("pane.send_keys").flatMap((params) => params["keys"] as string[]);
  const box = () => boxAnswer({ asking: true, reading: prompt()?.reading ?? null, kind, busy: false, ask: agyAskCards.answerState("mac", paneId, prompt()) })!;
  return { herdr, fake, registry, prompts, screens, inputs, gate, host, prompt, pane, press, view, submit, chat, next, typed, binding, box };
}

/** Which cards the markup holds, by their names. */
const cardsIn = (html: string): string[] => [...html.matchAll(/data-needs-card="([^"]*)"/gu)].map((found) => found[1]!);

beforeEach(() => {
  vi.stubGlobal("window", { herdrDesktop: { listPrompts: () => Promise.resolve([]), onPromptsChanged: () => () => undefined, readScreenCard: () => undefined, pressScreenKey: () => undefined } });
});
afterEach(() => {
  // The page's stores are shared: the pane goes, and what they kept for it.
  needsCards.receive([]);
  agyAskCards.dismiss("mac", paneId);
  vi.restoreAllMocks();
  vi.unstubAllGlobals();
});

describe("a. Antigravity's question dialog", () => {
  it.each(["blocked", "done"])("shows its own card, whole or with options hidden while the call is on file: %s", async (status) => {
    for (const [name, size, call] of [["whole", undefined, null], ["whole, with its call", undefined, agyCall], ["options hidden", short, agyCall]] as const) {
      const s = await join({ status, fake: new FakeAgyAsk(agyCall, size) });
      expect(cardsIn(s.chat(call)), name).toEqual(["agyQuestions"]);
      expect(shownScreens(s.chat(call)), name).toEqual([]);
    }
  });

  it.each(["blocked", "done"])("shows the screen with its keys when it cannot be read: options hidden, no call on file: %s", async (status) => {
    const s = await join({ status });
    expect(s.view(null).card).toBeNull();
    expect(cardsIn(s.chat())).toEqual(["unmatched"]);
    expect(await s.screens.read(s.pane())).toMatchObject({ type: "read", keys: true });
    expect(await s.screens.press(s.press("down"))).toEqual({ type: "sent" });
    expect(s.typed()).toEqual(["Down"]);
  });

  it("a whole dialog gives the screen's card no read and no key", async () => {
    const s = await join({ fake: new FakeAgyAsk() });
    expect(await s.screens.read(s.pane())).toEqual({ type: "paused" });
    expect((await s.screens.press(s.press("down"))).type).toBe("changed");
    expect(s.typed()).toEqual([]);
  });

  it("a dialog that becomes readable under the screen's card gets its own at that card's next read, not at main's", async () => {
    for (const by of ["read", "press"] as const) {
      const s = await join();
      const down = s.press("down");
      s.fake.size = { width: 55, optionRows: null };
      if (by === "read") expect(await s.screens.read(s.pane())).toEqual({ type: "paused" });
      else expect((await s.screens.press(down)).type).toBe("changed");
      expect(cardsIn(s.chat()), by).toEqual(["agyQuestions"]);
      expect(s.typed()).toEqual([]);
    }
  });

  it("a screen the taller read knows and main's own does not keeps the screen's card, on a read made after main's", async () => {
    const s = await join({ kind: "codex", still: unknown });
    vi.spyOn(s.prompts, "knowsScreen").mockReturnValue(true);
    const reads = s.herdr.sent("pane.read").length;
    expect(await s.screens.read(s.pane())).toMatchObject({ type: "read", keys: true });
    expect(s.herdr.sent("pane.read").slice(reads).map((params) => params["lines"])).toEqual([200, 40, 200]);
  });
});

describe("b. once Antigravity's answers went", () => {
  // Its recorded screen after Submit, its working screen, and a finished reply: none asks, and Herdr still says blocked.
  it.each([["after Submit", A.after], ["at work", own("agy-working")], ["a finished reply", own("agy-idle-after-reply")]])("the pane says they were sent, never the screen with keys: %s", async (_name, after) => {
    const fake = new FakeAgyAsk(agyCall, short);
    fake.after = after;
    const s = await join({ fake });
    expect(await s.submit()).toMatchObject({ type: "sent" });
    expect(s.prompt()?.reading).toEqual({ type: "unmatched", lines: [] });
    for (let round = 0; round < 4; round += 1) {
      const html = s.chat(round % 2 === 0 ? agyCall : null);
      expect(cardsIn(html), `round ${round}`).toEqual(["agyQuestions"]);
      expect(html).toContain("Sent your answers");
      expect(html).not.toContain("data-screen-key");
      await s.next();
    }
  });

  it("a page that lost its own note of it (a reload) still gets no key over the finished dialog", async () => {
    for (const after of [A.after, own("agy-working"), own("agy-idle-after-reply")]) {
      const fake = new FakeAgyAsk(agyCall, short);
      fake.after = after;
      const s = await join({ fake });
      const old = s.press("down");
      await s.submit();
      for (let round = 0; round < 2; round += 1) {
        expect(await s.screens.read(s.pane())).toMatchObject({ type: "read", keys: false });
        const typed = s.typed().length;
        expect((await s.screens.press({ ...old, ...s.pane() })).type).toBe("changed");
        expect(s.typed()).toHaveLength(typed);
        await s.next();
      }
    }
  });

  it("a question no reader knows, asked next in the same block, gets the screen with its keys", async () => {
    const s = await join();
    await s.submit();
    s.herdr.still = unknown;
    await s.next();
    expect(cardsIn(s.chat())).toEqual(["unmatched"]);
    expect(await s.screens.read(s.pane())).toMatchObject({ type: "read", keys: true });
  });

  it("the last key in doubt: the screen's card sends nothing to that question either", async () => {
    const s = await join();
    s.herdr.afterKeys = () => {
      if (!s.fake.closed) return;
      const last = new FakeAgyAsk(agyCall, short);
      last.question = 2;
      s.herdr.still = last.text();
    };
    expect((await s.submit())?.type).toBe("unsettled");
    const typed = s.typed().length;
    // Without the call (its options hidden) the pane shows the screen, with the reason under it.
    const html = s.chat();
    expect(cardsIn(html)).toEqual(["unmatched"]);
    expect(html).toContain("The last key was sent, but the screen does not show that it took. Check in the Terminal.");
    expect(await s.screens.read(s.pane())).toMatchObject({ type: "read", keys: false });
    expect((await s.screens.press(s.press("down"))).type).toBe("changed");
    expect(s.typed()).toHaveLength(typed);
    // Moved in the Terminal, it waits again.
    s.herdr.still = new FakeAgyAsk(agyCall, short).text();
    await s.next();
    expect(await s.screens.read(s.pane())).toMatchObject({ type: "read", keys: true });
  });
});

describe("c. one answer per pane at a time", () => {
  it("while the drive sends, the screen's card has no keys and a click sends none", async () => {
    const s = await join();
    const clicks: string[] = [];
    s.herdr.afterKeys = async () => {
      if (s.fake.closed) return;
      clicks.push((await s.screens.press(s.press("down"))).type);
      expect(await s.screens.read(s.pane())).not.toMatchObject({ keys: true });
    };
    expect(await s.submit()).toMatchObject({ type: "sent" });
    expect(clicks.length).toBeGreaterThan(3);
    expect(new Set(clicks)).toEqual(new Set(["busy"]));
    expect([s.fake.submitted, s.fake.unseen]).toEqual([[[3], [1, 2], [2]], []]);
    expect(s.typed()).toEqual(s.fake.keys);
  });

  it("while a key of the screen's card goes, the drive does not start", async () => {
    for (const when of ["its read", "its key"] as const) {
      const s = await join();
      let answer: AnswerResult | null = null;
      const meanwhile = async (): Promise<void> => {
        s.herdr.afterKeys = null;
        answer = await s.submit();
      };
      if (when === "its read") s.herdr.whileReading = meanwhile;
      else s.herdr.afterKeys = meanwhile;
      expect(await s.screens.press(s.press("down")), when).toEqual({ type: "sent" });
      expect(answer, when).toEqual({ type: "refused", note: answerTexts.busy });
      expect(s.typed(), when).toEqual(["Down"]);
      // Free again: the same picks go.
      expect(await s.submit(), when).toMatchObject({ type: "sent" });
      agyAskCards.dismiss("mac", paneId);
      needsCards.receive([]);
    }
  });

  it("while Codex's line opens its questions, the screen's card sends no key, and the other way round", async () => {
    const s = await join({ kind: "codex", still: unknown });
    const down = s.press("down");
    s.herdr.still = codexBox;
    let click: string | null = null;
    s.herdr.whileReading = async () => {
      click = (await s.screens.press(down)).type;
    };
    expect(await s.prompts.openCodexQuestions({ hostId: "mac", paneId, binding: s.binding() })).toBe("opened");
    expect(click).toBe("busy");
    expect(s.typed()).toEqual(["shift+left"]);

    s.herdr.still = unknown;
    let opened: string | null = null;
    s.herdr.whileReading = async () => {
      opened = await s.prompts.openCodexQuestions({ hostId: "mac", paneId, binding: s.binding() });
    };
    expect(await s.screens.press(down)).toEqual({ type: "sent" });
    expect(opened).toBe("withdrawn");
    expect(s.typed()).toEqual(["shift+left", "Down"]);
  });
});

it("d. a key of the screen's card counts as typing: the drive stops on it, even past the guard", async () => {
  const s = await join();
  // The guard taken away: only the typing count is left between the two.
  const unguarded = { showsUnknownQuestion: () => true, knowsScreen: () => false, look: () => Promise.resolve(), takesScreenKeys: () => true, isAnswering: () => false, alone: <T>(_host: string, _pane: string, run: () => Promise<T>) => run() };
  const loose = new ScreenCardService(s.registry, unguarded, s.gate, s.inputs);
  s.herdr.afterKeys = async () => {
    if (s.fake.keys.length !== 2) return;
    s.herdr.afterKeys = null;
    // Esc, which this dialog's drawing does not act on: the screen stays as it was, so the count alone tells.
    expect(await loose.press(s.press("escape"))).toEqual({ type: "sent" });
  };
  expect(await s.submit()).toEqual({ type: "refused", note: "Stopped part way: there was typing in its Terminal. Nothing more was sent. Finish it in the Terminal.", terminal: true });
  expect(s.typed().slice(2)).toEqual(["Escape"]);
  expect(s.fake.submitted).toBeNull();
});

describe("e. Codex", () => {
  it("its question gets its own card at every width from 40 to 120 columns, never the screen's", async () => {
    for (const [name, of] of [["1 of 2", D.q1of2], ["2 of 2", D.q2of2], ["alone", D.one]] as const) {
      for (let width = 40; width <= 120; width += 1) {
        const s = await join({ kind: "codex", still: questionScreen(of, width) });
        s.herdr.columns = [width];
        const html = s.chat();
        expect(cardsIn(html), `${name} at ${width}`).toEqual(["asks"]);
        expect(html, `${name} at ${width}`).not.toContain("data-screen-key");
        expect(await s.screens.read(s.pane())).toEqual({ type: "paused" });
        expect((await s.screens.press(s.press("escape"))).type).toBe("changed");
        expect(s.typed()).toEqual([]);
      }
    }
  });

  it("the line for the questions it asks while it works, or one card: never both", async () => {
    vi.spyOn(liveRows, "asks").mockReturnValue({ count: 2, seconds: 15 });
    const line = /data-codex-async/gu;
    const seen: [string, string[], number][] = [];
    for (const [status, still] of [["working", codexBox], ["done", codexBox], ["blocked", codexBox], ["blocked", unknown], ["blocked", questionScreen(D.q1of2, 80)]] as const) {
      const s = await join({ kind: "codex", status, still });
      const html = s.chat();
      seen.push([status, cardsIn(html), html.match(line)?.length ?? 0]);
    }
    expect(seen).toEqual([
      ["working", [], 1],
      ["done", [], 1],
      ["blocked", ["unmatched"], 0],
      ["blocked", ["unmatched"], 0],
      ["blocked", ["asks"], 0],
    ]);
  });

  it("the line's two rows over Codex's message box are no question of the screen's card", async () => {
    const s = await join({ kind: "codex", still: codexBox });
    expect(await s.screens.read(s.pane())).toMatchObject({ type: "read", keys: false });
    for (const name of ["Live/codex-0.163.0-idle-field", "Live/codex-0.163.0-working", "Live/codex-0.163.0-typed"]) {
      const rows = app(name).split("\n");
      const box = rows.findLastIndex((row) => row.startsWith("\u203A"));
      expect(box, name).toBeGreaterThan(0);
      expect(readScreenQuestion([...rows.slice(0, box), ...asyncRows.split("\n"), ...rows.slice(box)].join("\n"), "codex"), name).toMatchObject({ asks: false, options: [], keys: [] });
    }
  });
});

describe("f. the message box's note", () => {
  const kept = "The text is kept.";

  it("Antigravity's questions: waiting, sending, sent, in doubt", async () => {
    const whole = await join({ fake: new FakeAgyAsk() });
    expect(whole.box().refusal("hello", 0)).toBe(`Not sent: Antigravity CLI is waiting on the question above. ${kept}`);
    const s = await join();
    expect(s.box().refusal("hello", 0), "its own card or the screen's: both are in Chat").toBe(screenTexts.box("agy"));
    const during: (string | null)[] = [];
    s.herdr.afterKeys = () => void during.push(s.box().refusal("hello", 0));
    await s.submit();
    expect(new Set(during)).toEqual(new Set([`${answerTexts.busy}. ${kept}`]));
    await s.next();
    expect(s.box().refusal("hello", 0)).toBe(`Not sent: Antigravity CLI has your answers and has not moved on yet. ${kept}`);
    expect(s.box().placeholder).toBe("Antigravity CLI has your answers");
    // Something else asks: the note is that question's again.
    s.herdr.still = unknown;
    await s.next();
    expect(s.box().refusal("hello", 0)).toBe(screenTexts.box("agy"));
    expect(s.box().placeholder).toBe("Antigravity CLI is waiting on the question above");

    const doubt = await join();
    doubt.herdr.afterKeys = () => {
      if (!doubt.fake.closed) return;
      const last = new FakeAgyAsk(agyCall, short);
      last.question = 2;
      doubt.herdr.still = last.text();
    };
    await doubt.submit();
    expect(doubt.box().refusal("hello", 0)).toBe(`Not sent: check in the Terminal that Antigravity CLI took your answers. ${kept}`);
  });

  it("Codex's own question, one no reader knows, and none", async () => {
    const own = await join({ kind: "codex", still: questionScreen(D.q1of2, 55) });
    expect(own.box().refusal("hello", 0)).toBe(`Not sent: Codex is waiting on the question above. ${kept}`);
    const other = await join({ kind: "codex", still: unknown });
    expect(other.box().refusal("hello", 0)).toBe(`Not sent: Codex is asking a question. Answer it in the card in Chat, then send. ${kept}`);
    // The questions it asks while it works hold nothing up: the box sends as ever.
    expect(boxAnswer({ asking: false, reading: null, kind: "codex", busy: false, ask: null })).toBeNull();
  });
});
