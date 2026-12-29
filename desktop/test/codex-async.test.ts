// The questions Codex asks while it works, as one line in Chat: read off the live reads (shared/prompt/codex-async.ts,
// src/main/chat/live-reads.ts), drawn at the end of Chat (CodexAsyncLine.tsx) and opened in the Terminal with one key
// (src/main/prompt/prompts.ts). A port of CodexAsyncQuestionsTests.swift and CodexAsyncLineTests.

import { createElement } from "react";
import { renderToStaticMarkup } from "react-dom/server";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

import { LiveReads } from "../src/main/chat/live-reads";
import type { ShownChat } from "../src/main/chat/service";
import { HostRegistry } from "../src/main/hosts";
import { PaneInputs } from "../src/main/pane-inputs";
import { PromptService } from "../src/main/prompt/prompts";
import { openCodexAsync } from "../src/renderer/chat/CodexAsyncLine";
import { liveRows, LiveRows } from "../src/renderer/chat/live-rows";
import { NeedsCard } from "../src/renderer/chat/NeedsCard";
import { stopBindingOf } from "../src/shared/agent-stop";
import { PaneReadGate } from "../src/shared/chat/live-reader";
import { ChatLiveScreen } from "../src/shared/chat/live-screen";
import type { ChatLiveEvent, HostView } from "../src/shared/ipc-contract";
import { codexAsyncLine, codexAsyncQuestions, codexAsyncTime, isCodexAsyncOpenRequest, withoutCodexAsync, type CodexAsyncOpenRequest } from "../src/shared/prompt/codex-async";
import type { SidebarRow } from "../src/shared/sidebar-model";
import { published as publishedScreen } from "./support/codex-drawing";
import { backend, clock, FakeHerdr, show, snapshot } from "./support/prompt-herdr";

/** Codex 0.179.0's published two rows. */
const published = publishedScreen("async-question-collapsed-countdown").trimEnd().split("\n");
const rows = ["  ? 2 questions · 15s", "    ⇧← to answer"];
const box = ["", "› Ask Codex to do anything", "", "  gpt-model-1 xhigh · ~/work", "  ? for shortcuts", ""];
const screen = (above: readonly string[], under: readonly string[] = box): string => ["• The notes mention both.", "", ...above, ...under].join("\n");
const read = (above: readonly string[], under: readonly string[] = box) => codexAsyncQuestions(screen(above, under));
const asked = screen(rows);
const quiet = screen([]);

describe("Codex's two rows", () => {
  it("read above its message box, with or without the seconds", () => {
    expect(published).toEqual(rows);
    expect(read(published)).toEqual({ count: 2, seconds: 15 });
    expect(read(["  ? 2 questions", rows[1]!, "", ""])).toEqual({ count: 2, seconds: null });
    expect(read(["  ? 1 question · 9s", rows[1]!])).toEqual({ count: 1, seconds: 9 });
    expect(read(["  ? 12 questions  ", "    ⇧← to answer  "], ["› a draft of mine", "  on two rows"])).toEqual({ count: 12, seconds: null });
    expect(codexAsyncQuestions(asked.replaceAll("\n", "\r\n"))).toEqual({ count: 2, seconds: 15 });
  });

  it("said in plain words", () => {
    expect(codexAsyncLine({ count: 2, seconds: 15 })).toBe("Codex has 2 questions");
    expect(codexAsyncLine({ count: 1, seconds: null })).toBe("Codex has 1 question");
    expect(codexAsyncTime({ count: 2, seconds: 15 })).toBe("15s left");
    expect(codexAsyncTime({ count: 2, seconds: null })).toBeNull();
  });

  it.each([
    [[rows[0]!]],
    [[rows[1]!]],
    [[rows[1]!, rows[0]!]],
    [[rows[0]!, "", rows[1]!]],
    [[...rows, "  and more of the reply"]],
    [["  ? 1 questions · 15s", rows[1]!]],
    [["  ? 2 question", rows[1]!]],
    [["  ? 0 questions", rows[1]!]],
    [["  ? 2 questions · 15", rows[1]!]],
    [["  2 questions · 15s", rows[1]!]],
    [[rows[0]!, "    ⇧→ to answer"]],
    [["? 2 questions · 15s", "⇧← to answer"]],
    [["  ? 2 questions · 15s", "  ⇧← to answer"]],
    [[]],
  ])("anything else is not them: %j", (above) => {
    expect(read(above)).toBeNull();
    expect(withoutCodexAsync(screen(above))).toBe(screen(above));
  });

  it("nothing without Codex's box under them, or in your draft", () => {
    expect(codexAsyncQuestions(rows.join("\n"))).toBeNull();
    expect(read(rows, ["", "$ ls"])).toBeNull();
    expect(read(rows, ["", "› 1. Yes, proceed (y)", "  2. No"])).toBeNull();
    expect(codexAsyncQuestions(["", "› see this:", ...rows].join("\n"))).toBeNull();
    expect(codexAsyncQuestions("")).toBeNull();
  });

  it("taken out of the screen the live reply is read from", () => {
    expect(withoutCodexAsync(asked)).toBe(quiet);
    expect(ChatLiveScreen.block(withoutCodexAsync(asked), "codex")?.text).toBe("The notes mention both.");
    expect(withoutCodexAsync(quiet)).toBe(quiet);
  });
});

const pane = "w1:p2";
async function connected(...screens: string[]) {
  const herdr = new FakeHerdr(snapshot(), { [pane]: screens });
  herdr.agentEntry(pane)["agent_session"] = { source: "herdr:codex", agent: "codex", kind: "id", value: "s-2" };
  const epoch = { value: 1 };
  const registry = new HostRegistry(() => undefined);
  registry.add({ id: "mac", name: "Mac mini", kind: "demo", address: "demo", platform: "macOS" }, backend(herdr, epoch));
  await registry.refreshAll();
  const inputs = new PaneInputs();
  const gate = new PaneReadGate();
  const service = new PromptService(registry, () => undefined, clock(), gate, inputs);
  const request = (): CodexAsyncOpenRequest => ({ hostId: "mac", paneId: pane, binding: stopBindingOf(registry.list()[0]!, pane, "Codex") });
  return { herdr, epoch, registry, inputs, gate, service, request };
}

describe("off Chat's live reads", () => {
  beforeEach(() => {
    vi.useFakeTimers();
  });
  afterEach(() => {
    vi.useRealTimers();
  });

  it("with each read's reply, gone with the first read without them, a failed read or the reads' stop; no read of its own", async () => {
    const { herdr, registry, gate } = await connected(asked);
    const events: ChatLiveEvent[] = [];
    const page = new LiveRows({ forPane: () => null, accepts: () => true, followed: () => true } as unknown as ConstructorParameters<typeof LiveRows>[0]);
    const shown: ShownChat[] = [{ owner: { id: 1, send: () => undefined, isDestroyed: () => false }, slot: "", follow: 1, hostId: "mac", paneId: pane }];
    const live = new LiveReads(registry, () => shown, (_chat, event) => (events.push(event), page.receive(event)), { gate });
    const next = async (): Promise<unknown> => {
      await vi.advanceTimersByTimeAsync(400);
      return page.asks("mac", pane);
    };
    live.sync();
    await vi.advanceTimersByTimeAsync(0);
    expect(page.asks("mac", pane)).toEqual({ count: 2, seconds: 15 });
    expect(page.asks("mac", "w1:p1"), "never under another pane").toBeNull();
    const first = events[0]!;
    expect(first.type === "block" ? first.block?.text : null, "the live reply never reads on into them").toBe("The notes mention both.");

    show(herdr, pane, screen(["  ? 2 questions · 14s", rows[1]!]));
    const version = page.version();
    expect(await next()).toEqual({ count: 2, seconds: 14 });
    expect(page.version(), "the page draws the new seconds").toBeGreaterThan(version);
    show(herdr, pane, quiet);
    expect(await next()).toBeNull();
    show(herdr, pane, asked);
    expect(await next()).toEqual({ count: 2, seconds: 15 });
    herdr.readFails = true;
    expect(await next(), "a read that failed shows nothing").toBeNull();
    herdr.readFails = false;
    expect(await next()).toEqual({ count: 2, seconds: 15 });
    expect(herdr.sent("pane.read"), "one read a turn, as before").toHaveLength(6);

    herdr.paneEntry(pane)["agent_status"] = "idle";
    herdr.agentEntry(pane)["agent_status"] = "idle";
    await registry.refreshAll();
    live.sync();
    expect(events.at(-1)?.type).toBe("stop");
    expect(page.asks("mac", pane)).toBeNull();
    live.closeAll();
  });
});

describe("Answer in Terminal", () => {
  it("one key, after a fresh read that still shows them", async () => {
    const { herdr, service, request } = await connected(asked);
    expect(isCodexAsyncOpenRequest(structuredClone(request()))).toBe(true);
    expect(await service.openCodexQuestions(request())).toBe("opened");
    expect(herdr.sent("pane.read")).toHaveLength(1);
    expect(herdr.sent("pane.send_keys")).toEqual([{ pane_id: pane, keys: ["shift+left"] }]);
  });

  it("no key when they are gone, the pane cannot be read, or anything changed meanwhile", async () => {
    const cases: [string, string, (setup: Awaited<ReturnType<typeof connected>>) => void | Promise<void>][] = [
      ["gone", "answered or timed out", ({ herdr }) => show(herdr, pane, quiet)],
      ["unread", "a read that fails", ({ herdr }) => void (herdr.readFails = true)],
      ["withdrawn", "typing in its Terminal", ({ inputs }) => inputs.bump("mac", pane)],
      ["withdrawn", "another connection", ({ epoch }) => void (epoch.value = 2)],
      ["withdrawn", "another terminal in the pane", ({ herdr, registry }) => ((herdr.paneEntry(pane)["terminal_id"] = "term-9"), registry.refreshAll())],
      ["withdrawn", "another agent in the pane", ({ herdr, registry }) => ((herdr.paneEntry(pane)["agent"] = "claude"), (herdr.agentEntry(pane)["agent"] = "claude"), registry.refreshAll())],
      ["withdrawn", "the pane closed", ({ herdr, registry }) => ((herdr.json["panes"] = []), (herdr.json["agents"] = []), registry.refreshAll())],
    ];
    for (const [outcome, why, change] of cases) {
      const setup = await connected(asked);
      const request = setup.request();
      const real = setup.herdr.roundTrip.bind(setup.herdr);
      let changed = false;
      // While the press's read is out: a change to the pane or its machine comes with the old screen already taken.
      setup.herdr.roundTrip = async (line) => {
        if ((JSON.parse(line) as { method: string }).method !== "pane.read" || changed) return real(line);
        changed = true;
        const old = outcome === "withdrawn" ? await real(line) : null;
        await change(setup);
        return old ?? real(line);
      };
      expect(await setup.service.openCodexQuestions(request), why).toBe(outcome);
      expect(setup.herdr.sent("pane.send_keys"), why).toEqual([]);
    }
  });

  it("a key Herdr did not answer is not called opened; a second press while one goes sends nothing", async () => {
    const { herdr, service, request } = await connected(asked);
    const real = herdr.roundTrip.bind(herdr);
    herdr.roundTrip = (line) => ((JSON.parse(line) as { method: string }).method === "pane.send_keys" ? real(line).then(() => Promise.reject(new Error("no answer"))) : real(line));
    const both = await Promise.all([service.openCodexQuestions(request()), service.openCodexQuestions(request())]);
    expect(both).toEqual(["unconfirmed", "withdrawn"]);
    expect(herdr.sent("pane.send_keys")).toHaveLength(1);
  });

  it("a malformed press is refused", async () => {
    const good = (await connected(asked)).request();
    for (const bad of [null, "x", {}, { ...good, hostId: "" }, { ...good, paneId: 3 }, { ...good, binding: null }, { ...good, paneId: "p".repeat(257) }]) expect(isCodexAsyncOpenRequest(bad)).toBe(false);
  });

  it("the Terminal opens whatever came of the press, unless the pane's Chat left the screen", async () => {
    const host = (await connected(asked)).registry.list()[0]!;
    for (const open of [() => Promise.resolve("opened" as const), () => Promise.resolve("gone" as const), () => Promise.reject(new Error("no answer"))]) {
      const opened = vi.fn();
      await openCodexAsync({ openCodexQuestions: open }, host, pane, () => true, opened);
      expect(opened).toHaveBeenCalledOnce();
      const left = vi.fn();
      await openCodexAsync({ openCodexQuestions: open }, host, pane, () => false, left);
      expect(left).not.toHaveBeenCalled();
    }
  });
});

describe("the line in Chat", () => {
  const host = { id: "box", name: "ubuntu-box", state: "connected", topology: null } as unknown as HostView;
  const render = (kind = "codex", status = "working", on = host): string =>
    renderToStaticMarkup(createElement(NeedsCard, { host: on, row: { id: `box:${pane}`, paneID: pane, isAgent: true, kind, status, title: "t" } as unknown as SidebarRow, onShowTerminal: () => undefined, pending: [] }));

  beforeEach(() => {
    (globalThis as { window?: unknown }).window = { herdrDesktop: {} };
  });
  afterEach(() => {
    vi.restoreAllMocks();
    delete (globalThis as { window?: unknown }).window;
  });

  it("the count, the seconds left and the button, on a connected Codex pane only", () => {
    expect(render(), "nothing asked").toBe("");
    vi.spyOn(liveRows, "asks").mockImplementation((hostId, paneId) => (hostId === "box" && paneId === pane ? { count: 2, seconds: 15 } : null));
    const html = render();
    expect(html.replace(/<[^>]+>/g, "|").replace(/\|+/g, "|")).toBe("|Codex has 2 questions|15s left|Answer in Terminal|");
    expect(html).not.toContain("data-needs-card");
    expect(render("claude")).toBe("");
    expect(render("codex", "working", { ...host, state: "offline" } as unknown as HostView)).toBe("");
    vi.spyOn(liveRows, "asks").mockReturnValue({ count: 1, seconds: null });
    expect(render()).toContain("Codex has 1 question<");
    expect(render()).not.toContain("left");
  });
});
