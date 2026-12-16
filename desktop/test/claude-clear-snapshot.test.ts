// `/clear` sent from Chat's box to a Claude Code pane while the sidebar's events are live. Claude Code names its new
// conversation within about two seconds of the Return, and Herdr sends no event when it does (its status stays idle):
// recorded on a sample pane with the sidebar's own subscription. Without a snapshot asked after the Send, Chat keeps
// the conversation from before until the sidebar's backstop (hosts.ts sidebarBackstopMs, 30 s). Main asks the
// machine's snapshot again about 1, 2 and 4 s after the Send returned, ending at the first that names another
// conversation (ipc.ts followClaudeClear). Invented ids; fake machine, pane and clock.

import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

import { claudeClearLookMs } from "../src/main/ipc";
import { sidebarBackstopMs } from "../src/main/hosts";
import type { SendBinding } from "../src/shared/send-binding";

const registered = vi.hoisted(() => ({ handles: new Map<string, (...args: unknown[]) => unknown>() }));
vi.mock("electron", () => ({
  ipcMain: {
    handle: (channel: string, listener: (...args: unknown[]) => unknown) => registered.handles.set(channel, listener),
    on: () => undefined,
  },
}));

const agyIdle = ["─".repeat(80), ">", "─".repeat(80), " ".repeat(50) + "auto · Sample Model · medium"].join("\n");
const claudeOld = "5b1d7c2e-8f3a-4e6b-9c0d-1a2b3c4d5e6f";
const claudeNew = "7c2e8f3a-1d5b-4e6b-9c0d-6f5e4d3c2b1a";

interface Machine {
  /** What happened, in order: the backend's requests (with their bytes) and each snapshot asked, with its time. */
  readonly log: string[];
  /** Times (ms since the Send returned) at which the follow's snapshots were asked. */
  readonly refreshes: number[];
  /** The conversation the pane names now; the agent there; whether the pane is there; whether the events are live. */
  state: { session: string | null; agent: string | null; pane: boolean; live: boolean; failRefresh: boolean };
  /** Applied by the n-th snapshot asked (from 1). */
  onRefresh: (n: number, state: Machine["state"]) => void;
  returnedAt: number;
}

async function machine(kind: string, onRefresh: Machine["onRefresh"] = () => undefined, live = true): Promise<{ machine: Machine; send: (text: string, binding?: Partial<SendBinding>) => Promise<void> }> {
  registered.handles.clear();
  vi.resetModules();
  const { registerIpc } = await import("../src/main/ipc");
  const { APP_ORIGIN } = await import("../src/main/protocol");
  const { IPC } = await import("../src/shared/ipc-contract");
  const old = kind === "claude" ? claudeOld : "019c1a2b-3c4d-7e5f-8a9b-0c1d2e3f4a5b";
  const m: Machine = {
    log: [],
    refreshes: [],
    state: { session: old, agent: kind, pane: true, live, failRefresh: false },
    onRefresh,
    returnedAt: 0,
  };
  const note = (what: string) => async (...args: unknown[]) => void m.log.push(`${what} ${JSON.stringify(args)}`);
  const backend = {
    prompt: note("prompt"),
    sendInput: note("sendInput"),
    sendText: note("sendText"),
    agentKeys: note("agentKeys"),
    sendKeys: note("sendKeys"),
  };
  let asked = 0;
  registerIpc({
    info: { version: "0", platform: "darwin" },
    hosts: {
      list: () => [],
      refreshAll: async () => undefined,
      refresh: async () => {
        asked += 1;
        m.log.push("refresh");
        m.refreshes.push(Date.now() - m.returnedAt);
        if (m.state.failRefresh) throw new Error("the machine did not answer");
        m.onRefresh(asked, m.state);
      },
      fresh: async () => {
        m.log.push("fresh");
        return true;
      },
      eventsLive: () => m.state.live,
      backend: () => backend,
      pane: () => (m.state.pane ? { paneID: "p1", terminalID: "t1", agent: m.state.agent ?? "", agentStatus: "idle" } : null),
      agent: () =>
        !m.state.pane || m.state.agent === null
          ? null
          : {
              paneID: "p1",
              terminalID: "t1",
              agent: m.state.agent,
              agentStatus: "idle",
              ...(m.state.session === null ? {} : { agentSession: { source: `herdr:${m.state.agent}`, kind: "id", value: m.state.session } }),
            },
      run: () => ({ connection: 1, arrival: 1 }),
    },
    prompts: { sendRead: async () => kind === "agy" ? agyIdle : "" },
    pickSettleMs: 0,
    chat: { cleared: () => undefined },
    terminals: {},
  } as never);
  const event = { senderFrame: { url: `${APP_ORIGIN}/index.html` }, sender: { isDestroyed: () => false, send: () => undefined } };
  const send = async (text: string, binding: Partial<SendBinding> = {}): Promise<void> => {
    const bound: SendBinding = { terminalID: "t1", isAgent: true, kind, session: old, run: { connection: 1, arrival: 1 }, ...binding };
    m.returnedAt = Date.now();
    await registered.handles.get(IPC.paneSend)!(event, "h1", "p1", text, bound);
    m.returnedAt = Date.now();
    m.log.push("returned");
  };
  return { machine: m, send };
}

/** Lets every timer and promise for `ms` run. */
async function pass(ms: number): Promise<void> {
  await vi.advanceTimersByTimeAsync(ms);
}

describe("main after /clear from Chat's box to a Claude Code pane, the sidebar's events live and no event after it", () => {
  beforeEach(() => {
    vi.useFakeTimers({ toFake: ["setTimeout", "clearTimeout", "setInterval", "clearInterval", "Date"] });
  });
  afterEach(() => {
    vi.useRealTimers();
  });

  it("the snapshot is asked about 1 s after the Send returned; the one naming the new conversation ends it", async () => {
    // Before: nothing asked after the Send (the events would bring the pane's change; none comes), so the snapshot
    // naming the new id comes with the backstop at 30 s and Chat keeps the old turns until then.
    expect(sidebarBackstopMs).toBe(30_000);
    const { machine: m, send } = await machine("claude", (_n, state) => void (state.session = claudeNew));
    await send("/clear");
    await pass(60_000);
    expect(m.refreshes).toEqual([1_000]);
  });

  it("asked again at 2 and 4 s while the pane still names the conversation from before, at most three", async () => {
    const second = await machine("claude", (n, state) => void (n === 2 && (state.session = claudeNew)));
    await second.send("/clear");
    await pass(60_000);
    expect(second.machine.refreshes).toEqual([1_000, 2_000]);
    const never = await machine("claude");
    await never.send("  /clear ");
    await pass(60_000);
    expect(never.machine.refreshes).toEqual([...claudeClearLookMs]);
  });

  it("none before the write: the Send's requests and bytes are the same as before, its answer not held; the snapshots after it", async () => {
    const { machine: m, send } = await machine("claude", (_n, state) => void (state.session = claudeNew));
    await send("/clear");
    const atReturn = [...m.log];
    // The Send's own requests, as for any command line sent to Claude Code: a fresh snapshot, the text, a fresh
    // snapshot, the Return.
    expect(atReturn).toEqual(["fresh", 'sendText ["p1","/clear"]', "fresh", 'agentKeys ["p1",["Enter"]]', "returned"]);
    const status = await machine("claude");
    await status.send("/status");
    expect(status.machine.log.map((line) => line.replace("/status", "/clear"))).toEqual(atReturn);
    expect(atReturn).not.toContain("refresh");
    await pass(60_000);
    expect(m.log.slice(atReturn.length)).toEqual(["refresh"]);
  });

  it("ends when the pane or its Claude Code is gone, another program runs there, or the events are down", async () => {
    for (const [why, change] of [
      ["the pane gone", (state: Machine["state"]) => void (state.pane = false)],
      ["its agent gone", (state: Machine["state"]) => void (state.agent = null)],
      ["another program in the pane", (state: Machine["state"]) => void (state.agent = "codex")],
      ["the events down (their own refresh runs)", (state: Machine["state"]) => void (state.live = false)],
    ] as const) {
      const { machine: m, send } = await machine("claude", (n, state) => void (n === 1 && change(state)));
      await send("/clear");
      await pass(60_000);
      expect(m.refreshes, why).toEqual([1_000]);
    }
    // A snapshot naming no conversation is not another one: asked on.
    const none = await machine("claude", (_n, state) => void (state.session = null));
    await none.send("/clear");
    await pass(60_000);
    expect(none.machine.refreshes).toEqual([...claudeClearLookMs]);
  });

  it("a snapshot that fails is let go and the next is asked at its time", async () => {
    const { machine: m, send } = await machine("claude", (n, state) => void (n === 3 && (state.session = claudeNew)));
    m.state.failRefresh = true;
    await send("/clear");
    await pass(1_500);
    expect(m.refreshes).toEqual([1_000]);
    m.state.failRefresh = false;
    await pass(60_000);
    expect(m.refreshes).toEqual([...claudeClearLookMs]);
  });

  it("nothing for another line, a message, another agent kind or a pick's own command", async () => {
    for (const text of ["/status", "/compact", "/clear now", "Start the new one."]) {
      const { machine: m, send } = await machine("claude");
      await send(text);
      await pass(60_000);
      expect(m.refreshes, text).toEqual([]);
    }
    for (const kind of ["codex", "agy"]) {
      const { machine: m, send } = await machine(kind);
      await send("/clear");
      expect(m.log, kind).toContain('agentKeys ["p1",["Enter"]]');
      await pass(60_000);
      expect(m.refreshes, kind).toEqual([]);
    }
    const hidden = await machine("claude");
    await hidden.send("/clear", { atPromptOnly: true }).catch(() => undefined);
    await pass(60_000);
    expect(hidden.machine.refreshes).toEqual([]);
  });

  it("with the events down: the one refresh after any Send, as before, and no more", async () => {
    const { machine: m, send } = await machine("claude", () => undefined, false);
    await send("/clear");
    await pass(60_000);
    expect(m.refreshes).toEqual([0]);
  });
});
