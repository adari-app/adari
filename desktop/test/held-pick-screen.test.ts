// A held pick never goes into a question. A Model, Effort or Compact pick made while the agent works is held and
// typed when the pane is next at its prompt; Herdr may say Claude Code or Codex is at its prompt while a question
// shows (Claude Code's "Switch model?" among them), whose Return the pick's would be. Right before a held pick's
// text main reads the screen once: a question any reader knows, or no empty input box, keeps it held (nothing typed)
// until the pane's status changes; then it goes, once. A pick made at an idle box goes as before (no read). The
// renderer's picks go through main's real bound send to a fake pane. Invented screens (the repo's fixtures).

import { describe, expect, it } from "vitest";

import { pickScreenClear, sendBound, type SendSite } from "../src/main/herdr/send";
import type { AgentInfo, TopologyPaneInfo } from "../src/main/herdr/wire";
import { AgentPicks, type PickContext } from "../src/renderer/components/agent-picks";
import type { ModelPick } from "../src/shared/model-choices";
import { matchPrompt } from "../src/shared/prompt/matcher";
import type { PanePrompt } from "../src/shared/prompt/view";
import { isSendBinding, screenNotReadyText, type SendBinding } from "../src/shared/send-binding";
import { CQ, F, S } from "./support/prompt-fixtures";

const flush = async (): Promise<void> => {
  for (let i = 0; i < 80; i += 1) await Promise.resolve();
};

type Status = "idle" | "done" | "working" | "blocked";
const key = "mac-a/p1";
const bindingOf = (kind: string): SendBinding => ({ terminalID: "t1", isAgent: true, kind, session: "session-1", run: { connection: 2, arrival: 1 } });
const ctx = (agent: "claude" | "codex", status: Status): PickContext => ({ hostId: "mac-a", paneId: "p1", agent, status, binding: bindingOf(agent) });

/** A fake pane: Herdr's status, the screen a read shows, every read, what was typed and each Return. */
function pane(kind: "claude" | "codex") {
  const state = {
    status: "working" as Status,
    screen: kind === "claude" ? F.claudeInput : F.codexInput,
    readFails: false,
    buffer: "",
    session: "session-1",
    /** While set, a read waits for it (a read still out). */
    readGate: null as Promise<void> | null,
  };
  const log: string[][] = [];
  const reads: string[] = [];
  const bindings: SendBinding[] = [];
  const site = {
    fresh: async () => true,
    pane: () => ({ paneID: "p1", terminalID: "t1", agent: kind, agentStatus: state.status }) as unknown as TopologyPaneInfo,
    agent: () => ({ paneID: "p1", agent: kind, agentStatus: state.status, inputPending: false, agentSession: { value: state.session } }) as unknown as AgentInfo,
    run: () => ({ connection: 2, arrival: 1 }),
    pickScreen: async (asked: string) => {
      reads.push(asked);
      if (state.readGate !== null) await state.readGate;
      return state.readFails ? null : state.screen;
    },
    writer: {
      sendText: async (_p: string, text: string) => {
        log.push(["text", text]);
        state.buffer += text;
      },
      agentKeys: async () => {
        log.push(["return", state.buffer]);
        state.buffer = "";
      },
    },
  } as unknown as SendSite;
  const picks = new AgentPicks({
    send: async (_h, p, text, binding) => {
      bindings.push(binding);
      await sendBound(site, p, text, binding);
    },
    // A model pick: main's line for it, through the same bound send.
    modelPick: async (_h, p, chosen, binding) => {
      bindings.push(binding);
      await sendBound(site, p, `/model ${chosen.model}`, binding);
    },
    copy: () => undefined,
    now: () => 1_000,
  });
  return { state, log, reads, bindings, site, picks };
}

describe("a held pick and a question on the screen", () => {
  it("Claude: a held Effort pick with Switch model? showing and the status at the prompt is not typed; it goes once after the question is answered", async () => {
    const p = pane("claude");
    p.picks.pick(ctx("claude", "working"), { kind: "effort", value: "high", label: "High" });
    expect(p.picks.chip(key, "effort", bindingOf("claude"))).toEqual({ label: "High", next: true });
    // The turn ended on a model change; Claude Code asks "Switch model?" and Herdr says idle.
    p.state.status = "idle";
    p.state.screen = S.drawn;
    p.picks.sync(key, ctx("claude", "idle"));
    await flush();
    expect(p.reads).toEqual(["claude"]);
    expect(p.log).toEqual([]);
    expect(p.bindings.at(-1)?.readsScreen).toBe(true);
    // Still held, with no note; another look at the same status reads nothing and types nothing.
    expect(p.picks.chip(key, "effort", bindingOf("claude"))).toEqual({ label: "High", next: true });
    expect(p.picks.note(key)).toBeNull();
    p.picks.sync(key, ctx("claude", "idle"));
    await flush();
    expect(p.reads).toEqual(["claude"]);
    expect(p.log).toEqual([]);
    // The person answers it in the Terminal; the pane's status changes, and its box is empty again.
    p.state.screen = F.claudeInput;
    p.state.status = "done";
    p.picks.sync(key, ctx("claude", "done"));
    await flush();
    expect(p.log).toEqual([
      ["text", "/effort high"],
      ["return", "/effort high"],
    ]);
    // Typed once, never twice.
    p.picks.sync(key, ctx("claude", "done"));
    p.picks.sync(key, ctx("claude", "idle"));
    await flush();
    expect(p.log.filter((entry) => entry[0] === "text")).toHaveLength(1);
  });

  it("Codex: a held Compact with Codex's own question showing stays held; once the status changes and its box is empty it goes once", async () => {
    expect(matchPrompt(CQ.q1of2, "p1", "codex").type).toBe("matched");
    const p = pane("codex");
    p.picks.pick(ctx("codex", "working"), { kind: "compact", value: "compact", label: "Compact" });
    p.state.status = "idle";
    p.state.screen = CQ.q1of2;
    p.picks.sync(key, ctx("codex", "idle"));
    await flush();
    expect(p.log).toEqual([]);
    expect(p.picks.compacting(key, bindingOf("codex"))).toBe("held");
    p.state.status = "working";
    p.picks.sync(key, ctx("codex", "working"));
    p.state.status = "idle";
    p.state.screen = F.codexInput;
    p.picks.sync(key, ctx("codex", "idle"));
    await flush();
    expect(p.log).toEqual([
      ["text", "/compact"],
      ["return", "/compact"],
    ]);
    expect(p.reads).toEqual(["codex", "codex"]);
  });

  it("a held pick whose screen shows no empty box (text typed in it, or still working) or cannot be read is not typed", async () => {
    for (const [why, screen, fails] of [
      ["text in the box", F.claudeInputTyped, false],
      ["still working", F.claudeInput.replace("  ⎿  Interrupted · What should Claude do instead?", "✻ Thinking… (4s · esc to interrupt)"), false],
      ["the read failed", F.claudeInput, true],
    ] as const) {
      const p = pane("claude");
      p.picks.pick(ctx("claude", "working"), { kind: "effort", value: "low", label: "Low" });
      p.state.status = "idle";
      p.state.screen = screen;
      p.state.readFails = fails;
      p.picks.sync(key, ctx("claude", "idle"));
      await flush();
      expect(p.log, why).toEqual([]);
      expect(p.picks.chip(key, "effort", bindingOf("claude")), why).toEqual({ label: "Low", next: true });
    }
  });

  it("a new pick while a held one waits on its screen's question waits with it, and both go once the status changes", async () => {
    const p = pane("claude");
    p.picks.pick(ctx("claude", "working"), { kind: "effort", value: "high", label: "High" });
    p.state.status = "idle";
    p.state.screen = S.drawn;
    p.picks.sync(key, ctx("claude", "idle"));
    await flush();
    expect(p.log).toEqual([]);
    // Herdr still says idle; a Compact now would be the question's Return.
    p.picks.pick(ctx("claude", "idle"), { kind: "compact", value: "compact", label: "Compact" });
    await flush();
    expect(p.log).toEqual([]);
    expect(p.reads).toEqual(["claude"]);
    expect(p.picks.compacting(key, bindingOf("claude"))).toBe("held");
    p.state.screen = F.claudeInput;
    p.state.status = "done";
    p.picks.sync(key, ctx("claude", "done"));
    await flush();
    expect(p.log.filter((entry) => entry[0] === "return").map((entry) => entry[1])).toEqual(["/effort high", "/compact"]);
  });

  it("a pick at an idle box goes as before: no read, typed once", async () => {
    const p = pane("claude");
    p.state.status = "idle";
    p.state.screen = S.drawn;
    p.picks.pick(ctx("claude", "idle"), { kind: "effort", value: "max", label: "Max" });
    await flush();
    expect(p.reads).toEqual([]);
    expect(p.bindings.at(-1)?.readsScreen).toBeUndefined();
    expect(p.log).toEqual([
      ["text", "/effort max"],
      ["return", "/effort max"],
    ]);
  });
});

const returns = (log: readonly string[][]): string[] => log.filter((entry) => entry[0] === "return").map((entry) => entry[1]!);
const sonnet = (): { kind: "model"; value: string; label: string; command: string; modelPick: ModelPick; expect: { ids: string[]; labels: string[] } } => ({
  kind: "model",
  value: "sonnet",
  label: "Sonnet",
  command: "/model sonnet",
  modelPick: { agent: "claude", model: "sonnet", effort: null },
  expect: { ids: [], labels: ["Sonnet"] },
});
/** Main's question watch showing a question on the pane (only its pane and that it reads one count here). */
const asking = (): PanePrompt => ({ hostId: "mac-a", paneId: "p1", reading: { type: "unmatched", lines: ["Switch model?"] } }) as unknown as PanePrompt;

/** A held pick stopped by its read, with Claude Code's "Switch model?" on the screen and Herdr saying idle. */
async function stopped(): Promise<ReturnType<typeof pane>> {
  const p = pane("claude");
  p.picks.pick(ctx("claude", "working"), { kind: "effort", value: "high", label: "High" });
  p.state.status = "idle";
  p.state.screen = S.drawn;
  p.picks.sync(key, ctx("claude", "idle"));
  await flush();
  expect(p.reads).toEqual(["claude"]);
  expect(p.log).toEqual([]);
  return p;
}

describe("the screen guard holds for every pick of the pane's run", () => {
  it("a pick that takes a held one's place, and one after it, type nothing while the question shows; then they go in order, each once", async () => {
    const p = await stopped();
    // Another Effort while Switch model? shows takes the held one's place; a Model pick follows it.
    p.picks.pick(ctx("claude", "idle"), { kind: "effort", value: "max", label: "Max" });
    p.picks.pick(ctx("claude", "idle"), sonnet());
    await flush();
    expect(p.log).toEqual([]);
    expect(p.reads).toEqual(["claude"]);
    // The question goes and the box is empty: the pane's status changes.
    p.state.screen = F.claudeInput;
    p.state.status = "done";
    p.picks.sync(key, ctx("claude", "done"));
    await flush();
    expect(returns(p.log)).toEqual(["/effort max", "/model sonnet"]);
    p.picks.sync(key, ctx("claude", "idle"));
    await flush();
    expect(returns(p.log)).toEqual(["/effort max", "/model sonnet"]);
  });

  it("a pick made while the held one's read is still out goes through a read too, and is not typed before a clean one", async () => {
    const p = pane("claude");
    p.picks.pick(ctx("claude", "working"), { kind: "effort", value: "high", label: "High" });
    let letGo: () => void = () => undefined;
    p.state.readGate = new Promise<void>((resolve) => (letGo = resolve));
    p.state.status = "idle";
    p.state.screen = S.drawn;
    p.picks.sync(key, ctx("claude", "idle"));
    await flush();
    // Its read is out; a Compact now, at the same idle status.
    p.picks.pick(ctx("claude", "idle"), { kind: "compact", value: "compact", label: "Compact" });
    await flush();
    expect(p.bindings.map((binding) => binding.readsScreen)).toEqual([true, true]);
    p.state.readGate = null;
    letGo();
    await flush();
    expect(p.log).toEqual([]);
    expect(p.picks.compacting(key, bindingOf("claude"))).toBe("held");
    p.state.screen = F.claudeInput;
    p.state.status = "done";
    p.picks.sync(key, ctx("claude", "done"));
    await flush();
    expect(returns(p.log)).toEqual(["/effort high", "/compact"]);
  });

  it("the guard belongs to its run: in a new run a pick at an idle box goes at once with no read", async () => {
    const p = await stopped();
    const next: PickContext = { ...ctx("claude", "idle"), binding: { ...bindingOf("claude"), session: "session-2" } };
    p.state.session = "session-2";
    p.picks.sync(key, next);
    p.state.screen = F.claudeInput;
    p.picks.pick(next, { kind: "effort", value: "low", label: "Low" });
    await flush();
    expect(p.reads).toEqual(["claude"]);
    expect(p.bindings.at(-1)?.readsScreen).toBeUndefined();
    expect(returns(p.log)).toEqual(["/effort low"]);
  });
});

describe("the question watch wakes a held pick its read stopped", () => {
  it("the status stays idle, the watch's question goes: one retry, its read is clean, the line goes once", async () => {
    const p = await stopped();
    p.picks.receivePrompts([asking()]);
    // Answered in the Terminal: the box is empty again and Herdr still says idle.
    p.state.screen = F.claudeInput;
    p.picks.receivePrompts([]);
    await flush();
    expect(p.reads).toEqual(["claude", "claude"]);
    expect(returns(p.log)).toEqual(["/effort high"]);
    p.picks.receivePrompts([]);
    p.picks.sync(key, ctx("claude", "idle"));
    await flush();
    expect(returns(p.log)).toEqual(["/effort high"]);
  });

  it("the watch's question goes while the box holds a draft: still held, nothing typed, and no second retry", async () => {
    const p = await stopped();
    p.picks.receivePrompts([asking()]);
    p.state.screen = F.claudeInputTyped;
    p.picks.receivePrompts([]);
    await flush();
    expect(p.reads).toEqual(["claude", "claude"]);
    expect(p.log).toEqual([]);
    expect(p.picks.chip(key, "effort", bindingOf("claude"))).toEqual({ label: "High", next: true });
    p.picks.receivePrompts([]);
    p.picks.sync(key, ctx("claude", "idle"));
    await flush();
    expect(p.reads).toEqual(["claude", "claude"]);
  });

  it("a held Compact woken this way goes before a pick made after the wake", async () => {
    const p = pane("claude");
    p.picks.pick(ctx("claude", "working"), { kind: "compact", value: "compact", label: "Compact" });
    p.state.status = "idle";
    p.state.screen = S.drawn;
    p.picks.sync(key, ctx("claude", "idle"));
    await flush();
    expect(p.log).toEqual([]);
    p.picks.receivePrompts([asking()]);
    p.state.screen = F.claudeInput;
    p.picks.receivePrompts([]);
    p.picks.pick(ctx("claude", "idle"), { kind: "effort", value: "low", label: "Low" });
    await flush();
    expect(returns(p.log)).toEqual(["/compact", "/effort low"]);
  });
});

describe("main's read before a held pick's text", () => {
  const held: SendBinding = { ...bindingOf("claude"), atPromptOnly: true, readsScreen: true };

  it("lets the text go only with no question and the agent's empty box", () => {
    expect(pickScreenClear(F.claudeInput, "p1", "claude")).toBe(true);
    expect(pickScreenClear(F.codexInput, "p1", "codex")).toBe(true);
    expect(pickScreenClear(S.drawn, "p1", "claude")).toBe(false);
    expect(pickScreenClear(CQ.q1of2, "p1", "codex")).toBe(false);
    expect(pickScreenClear(F.claudeInputTyped, "p1", "claude")).toBe(false);
  });

  it("a site with no read types nothing; another agent's pick reads nothing", async () => {
    const p = pane("claude");
    p.state.status = "idle";
    const bare = { ...p.site, pickScreen: undefined } as unknown as SendSite;
    await expect(sendBound(bare, "p1", "/effort high", held)).rejects.toThrow(screenNotReadyText);
    expect(p.log).toEqual([]);
    // The flag counts only for Claude Code and Codex.
    const grok = pane("claude");
    grok.state.status = "idle";
    const grokSite = { ...grok.site, pane: () => ({ paneID: "p1", terminalID: "t1", agent: "grok", agentStatus: "idle" }), agent: () => ({ paneID: "p1", agent: "grok", agentStatus: "idle", inputPending: false, agentSession: { value: "session-1" } }) } as unknown as SendSite;
    await sendBound(grokSite, "p1", "/compact", { ...held, kind: "grok" }).catch(() => undefined);
    expect(grok.reads).toEqual([]);
  });

  it("the binding's flag is a boolean or absent", () => {
    expect(isSendBinding(held)).toBe(true);
    expect(isSendBinding({ ...held, readsScreen: "yes" })).toBe(false);
  });
});
