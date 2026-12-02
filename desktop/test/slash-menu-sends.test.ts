// A send goes ahead of the menu above the box. While a send to a machine is
// out, the menu asks nothing new on that machine's connections (its requests
// already out finish), and goes on when the send ends; a read behind rows
// shown keeps at most slashBackgroundAtOnce requests out, so a send written
// meanwhile has at most that many of the menu's replies ahead of its own
// (test/support/slash-far.ts: the app's own reader and relay client on a far
// link). The Send itself (the real paneSend IPC handler, herdr-core's fake)
// only tells the menu when it began and ended: a gate that throws, or one that
// stays shut, never holds or fails it, and it goes with the same requests.

import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

import { SlashFolderEntries, slashBackgroundAtOnce, slashRequestsAtOnce } from "../src/main/chat/slash-entries";
import { SlashSendGate, slashSends } from "../src/main/chat/slash-sends";
import { HerdrMachineBackend } from "../src/main/herdr/core-host";
import type { CoreJSON } from "../src/main/herdr/core-json";
import { CoreBackoff } from "../src/main/herdr/core-session";
import { MemoryPinStore, PinningHostKeyPolicy } from "../src/main/herdr/host-key-pinning";
import { HostRegistry } from "../src/main/hosts";
import { IPC } from "../src/shared/ipc-contract";
import { claudeScreen } from "./support/claude-screens";
import { FakeSshHost } from "./support/core-host-ssh";
import { fastFollower, ownAgent } from "./support/core-hosts";
import { eventually } from "./support/core-test-link";
import { FakeCore } from "./support/fake-core";
import { farHome, FarMachine, type FarAsked, type FarLink, type FarNode } from "./support/slash-far";

const registered = vi.hoisted(() => ({ handles: new Map<string, (...args: unknown[]) => unknown>() }));
vi.mock("electron", () => ({
  ipcMain: {
    handle: (channel: string, listener: (...args: unknown[]) => unknown) => registered.handles.set(channel, listener),
    on: () => undefined,
  },
}));

const { registerIpc } = await import("../src/main/ipc");
const { APP_ORIGIN } = await import("../src/main/protocol");

const rollout = `${farHome}/.codex/sessions/2026/11/29/rollout-1.jsonl`;
const codexSkills = `${farHome}/.codex/skills`;

/** 200 skills of 4 KB each, over the Codex home's folder and the shared one. */
function longSkills(): Record<string, FarNode> {
  const nodes: Record<string, FarNode> = {};
  for (let n = 0; n < 100; n += 1) {
    for (const [folder, name] of [
      [codexSkills, `c${String(n).padStart(3, "0")}`],
      [`${farHome}/.agents/skills`, `a${String(n).padStart(3, "0")}`],
    ] as const) {
      const start = `---\nname: ${name}\ndescription: A long skill\n---\n`;
      nodes[`${folder}/${name}/SKILL.md`] = { file: start + "x".repeat(4096 - start.length) };
    }
  }
  return nodes;
}

/** Runs the fake clock to the next timer until `done()`, what each timer set going sent before the clock moves on. */
async function until(done: () => boolean): Promise<void> {
  for (let step = 0; step < 100_000; step += 1) {
    for (let turn = 0; turn < 50 && !done(); turn += 1) await Promise.resolve();
    if (done()) return;
    await vi.advanceTimersToNextTimerAsync();
  }
  throw new Error("the fake clock ran out");
}

async function settled<T>(promise: Promise<T>): Promise<T> {
  let value: { v: T } | null = null;
  void promise.then((v) => (value = { v }));
  await until(() => value !== null);
  return value!.v;
}

/** The most of `asks` out at any one moment. */
const mostAtOnce = (asks: readonly FarAsked[]): number => Math.max(0, ...asks.map(({ sentAt }) => asks.filter((ask) => ask.sentAt <= sentAt && ask.doneAt > sentAt).length));
const readsOut = (m: FarMachine): number => m.asked.filter((ask) => ask.call === "relay-read" && ask.doneAt > Date.now()).length;

/** A send to the far machine's Herdr through the relay, told to `gate` as the Send tells it: its ms. */
async function send(m: FarMachine, gate: SlashSendGate): Promise<number> {
  const start = Date.now();
  const ended = gate.began("far");
  await settled(m.relay().request(JSON.stringify({ id: "send-1", method: "agent.prompt", params: { pane_id: "w1:p1", text: "hello" } }), 60_000).finally(ended));
  return Date.now() - start;
}

describe("while a send to the machine is out", () => {
  beforeEach(() => {
    vi.useFakeTimers();
    vi.setSystemTime(1_000_000);
  });
  afterEach(() => vi.useRealTimers());

  it("the menu asks nothing new on its connections, its requests out finish, and it goes on when the send ends", async () => {
    const gate = new SlashSendGate();
    const m = new FarMachine(longSkills());
    const reader = m.reader("relay");
    const answer = new SlashFolderEntries(undefined, undefined, gate).answer(reader, "far#1", "codex-skills", rollout, null);
    await until(() => readsOut(m) >= 16);
    // A send to another machine holds nothing here.
    const elsewhere = gate.began("another");
    let before = m.asked.length;
    await vi.advanceTimersByTimeAsync(1_000);
    expect(m.asked.length).toBeGreaterThan(before);
    elsewhere();
    // A send to this one: nothing new, the requests out end.
    const ended = gate.began("far");
    before = m.asked.length;
    await vi.advanceTimersByTimeAsync(3_000);
    expect(m.asked).toHaveLength(before);
    expect(m.outNow).toBe(0);
    ended();
    const rows = await settled(answer);
    expect(rows.entries).toHaveLength(200);
    expect(m.asked.length).toBeGreaterThan(before);
  });

  it("the home asked first waits for it too", async () => {
    const gate = new SlashSendGate();
    const m = new FarMachine(longSkills());
    const ended = gate.began("far");
    const answer = new SlashFolderEntries(undefined, undefined, gate).answer(m.reader("relay"), "far#1", "codex-skills", rollout, null);
    await vi.advanceTimersByTimeAsync(2_000);
    expect(m.asked).toEqual([]);
    ended();
    expect((await settled(answer)).entries).toHaveLength(200);
  });
});

describe("what a send waits behind", () => {
  beforeEach(() => {
    vi.useFakeTimers();
    vi.setSystemTime(1_000_000);
  });
  afterEach(() => vi.useRealTimers());

  /** The send alone; during a first open at its most file reads out; during a read behind rows shown, at its most. */
  async function sends(link: FarLink): Promise<{ alone: number; firstOpen: { send: number; ahead: number }; behind: { send: number; ahead: number; most: number } }> {
    const alone = await send(new FarMachine(longSkills(), link), new SlashSendGate());

    const gate = new SlashSendGate();
    const m = new FarMachine(longSkills(), link);
    const entries = new SlashFolderEntries(undefined, undefined, gate);
    const open = () => entries.answer(m.reader("relay"), "far#1", "codex-skills", rollout, null);
    const first = open();
    await until(() => readsOut(m) >= slashRequestsAtOnce);
    const firstOpen = { ahead: readsOut(m), send: await send(m, gate) };
    expect((await settled(first)).entries).toHaveLength(200);

    vi.setSystemTime(Date.now() + 6 * 60_000);
    const from = m.asked.length;
    const kept = await settled(open());
    expect(kept).toMatchObject({ more: true });
    await until(() => readsOut(m) >= slashBackgroundAtOnce);
    const ahead = readsOut(m);
    const during = await send(m, gate);
    expect(await settled(entries.more(m.reader("relay"), "far#1", "codex-skills", rollout, null))).toHaveLength(200);
    return { alone, firstOpen, behind: { send: during, ahead, most: mostAtOnce(m.asked.slice(from).filter((ask) => ask.call !== "herdr")) } };
  }

  it(`a read behind rows shown keeps at most ${slashBackgroundAtOnce} requests out: at 450 and at 1500 bytes a ms`, async () => {
    expect({
      "450 bytes/ms": await sends({ roundTripMs: 226, bytesPerMs: 450 }),
      "1500 bytes/ms": await sends({ roundTripMs: 226, bytesPerMs: 1500 }),
    }).toEqual({
      // At its most: 32 of the menu's replies ahead of a send during a first open, 8 during a read behind rows shown.
      "450 bytes/ms": { alone: 227, firstOpen: { send: 394, ahead: 32 }, behind: { send: 287, ahead: 8, most: 8 } },
      "1500 bytes/ms": { alone: 227, firstOpen: { send: 245, ahead: 32 }, behind: { send: 245, ahead: 8, most: 8 } },
    });
  });
});

describe("the Send tells the menu, and nothing more", () => {
  const config = { host: "studio.invalid", port: 22, username: "me", privateKeyPath: "", herdrSession: "default" };
  const descriptor = { id: "studio", name: "studio", kind: "ssh" as const, address: "me@studio.invalid:22", platform: "macOS" };
  const bindClaude = { terminalID: "hc:t1", isAgent: true, kind: "claude", session: null };
  const event = { senderFrame: { url: APP_ORIGIN }, sender: { id: 1 } };
  const backends: HerdrMachineBackend[] = [];
  const registries: HostRegistry[] = [];
  afterEach(() => {
    vi.restoreAllMocks();
    for (const registry of registries.splice(0)) registry.close();
    for (const backend of backends.splice(0)) backend.close();
  });

  /** A Send of `text` to an idle Claude Code pane on a herdr-core machine: the core's terminal calls and the texts sent. */
  async function sent(text: string): Promise<{ calls: { method: string; params: CoreJSON }[]; texts: string[] }> {
    const core = ownAgent(FakeCore.status("idle"));
    core.overrides.set("terminal.read", () => ({ result: { text: claudeScreen(), complete: true, how: "screen" } }));
    const host = new FakeSshHost(null, core);
    const backend = new HerdrMachineBackend(config, new PinningHostKeyPolicy(new MemoryPinStore()), {
      route: { connect: host.connect },
      backoff: new CoreBackoff(0.01, 0.02),
      follower: fastFollower,
    });
    backends.push(backend);
    const hosts = new HostRegistry(() => undefined);
    registries.push(hosts);
    hosts.add(descriptor, backend);
    const listed = await eventually(async () => {
      await hosts.refreshAll();
      return hosts.pane("studio", "hc:t1") !== null && hosts.agent("studio", "hc:t1") !== null;
    }, 400);
    expect(listed).toBe(true);
    registered.handles.clear();
    registerIpc({ hosts } as never);
    core.calls.length = 0;
    await registered.handles.get(IPC.paneSend)!(event, "studio", "hc:t1", text, bindClaude);
    return { calls: core.calls.filter((call) => call.method.startsWith("terminal.")), texts: core.sent.map((entry) => entry.text) };
  }

  it("told as it begins and ends; a gate that throws or stays shut never holds or fails it, the same requests either way", async () => {
    const seen: string[] = [];
    const began = slashSends.began.bind(slashSends);
    const spy = vi.spyOn(slashSends, "began").mockImplementation((host) => {
      seen.push(`began ${host}`);
      const ended = began(host);
      return () => {
        seen.push(`ended ${host}`);
        ended();
      };
    });
    const told = await sent("run the tests");
    expect(seen).toEqual(["began studio", "ended studio"]);
    expect(slashSends.busy("studio")).toBe(false);
    expect(told.texts).toEqual(["run the tests"]);

    spy.mockImplementation(() => {
      throw new Error("a broken gate");
    });
    expect(await sent("run the tests")).toEqual(told);

    spy.mockImplementation(() => () => {
      throw new Error("a broken gate");
    });
    expect(await sent("run the tests")).toEqual(told);

    // A gate shut for good (a send it was never told ended): the Send goes all the same.
    spy.mockRestore();
    const shut = slashSends.began("studio");
    expect(await sent("run the tests")).toEqual(told);
    shut();
  });
});
