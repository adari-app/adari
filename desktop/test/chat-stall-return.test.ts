// Leaving a pane and coming back, as the window's Chat does it (the main process's ChatService), while one of
// its screenful's reads back missed its deadline: the pane on show tries it again by itself; a pane left stops
// trying, and the return reads it back at once.

import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

import { ChatService, type ChatHosts } from "../src/main/chat/service";
import type { HerdrHostBackend } from "../src/main/herdr/backend";
import type { ChatUpdateEvent } from "../src/shared/ipc-contract";
import { coldFolder, coldPath, coldSession, coldSessionID, itemCount } from "./support/cold-link";
import { longSession, runFor, StallLink } from "./support/stall-link";

beforeEach(() => {
  vi.useFakeTimers({ toFake: ["setTimeout", "clearTimeout", "setInterval", "clearInterval", "Date"] });
});

afterEach(() => {
  vi.useRealTimers();
});

const otherID = "0a0b0c0d-1111-4222-8333-444455556666";
const otherPath = coldPath.replace(coldSessionID, otherID);
const panes: Record<string, string> = { "w1:p1": coldSessionID, "w1:p2": otherID };

/** A machine with two Claude panes whose sessions Herdr names, read over the stalling link. */
function hostsOn(stall: StallLink): ChatHosts {
  const backend = { transcripts: () => stall.reader } as unknown as HerdrHostBackend;
  return {
    backend: () => backend,
    pane: (_host: string, pane: string) => ({ paneID: pane, terminalID: `t-${pane}`, agent: "claude", cwd: coldFolder }),
    agent: (_host: string, pane: string) => ({
      paneID: pane,
      agent: "claude",
      cwd: coldFolder,
      agentSession: { source: "herdr:claude", agent: "claude", kind: "id", value: panes[pane] },
      agentStatus: "idle",
    }),
  } as unknown as ChatHosts;
}

interface Shown {
  readonly at: number;
  readonly pane: string;
  readonly status: string;
  readonly items: number;
  readonly earlier: string;
}

function setup(): { stall: StallLink; service: ChatService; shown: Shown[]; page: { id: number; send(channel: string, update: ChatUpdateEvent): void; isDestroyed(): boolean } } {
  const stall = new StallLink(longSession());
  stall.link.others.set(otherPath, new TextEncoder().encode(coldSession({ textTurns: 3, imageTurns: 0 })));
  // The first read back of the long chat is never answered (the reader's deadline fails it at 20 s).
  let dropped = false;
  stall.plan = (read) => {
    if (read.path !== coldPath || read.offset === null || read.offset >= stall.link.file.length - 512 * 1_024 || dropped) return "answer";
    dropped = true;
    return "drop";
  };
  const service = new ChatService(hostsOn(stall), "chat");
  const shown: Shown[] = [];
  const page = {
    id: 1,
    send: (_channel: string, update: ChatUpdateEvent) =>
      shown.push({ at: stall.now, pane: update.paneId, status: update.state.status, items: itemCount(update.timeline), earlier: update.timeline.earlier }),
    isDestroyed: () => false,
  };
  return { stall, service, shown, page };
}

const readsBackOfLong = (stall: StallLink, from: number) =>
  stall.reads.filter((read) => read.path === coldPath && read.at >= from && read.max > 0 && read.offset !== null && read.offset < stall.link.file.length - 512 * 1_024);

describe("leaving a Chat whose read back missed its deadline, and coming back", () => {
  it("left while the read was in flight and back after it failed: the return reads the screenful back and it loads", async () => {
    const { stall, service, shown, page } = setup();
    service.open(page, "mini", "w1:p1");
    await runFor(5_000);
    expect(shown.at(-1)).toMatchObject({ pane: "w1:p1", earlier: "loading" });
    service.open(page, "mini", "w1:p2");
    await runFor(20_000);
    // The read failed at 20 s while the pane was away: its feed, paused on the shelf, kept the screenful due.
    const back = stall.now;
    service.open(page, "mini", "w1:p1");
    await runFor(20_000);
    // The return wakes the paused feed: its follow reads, finds the screenful due and reads it back again.
    expect(readsBackOfLong(stall, back).length).toBeGreaterThan(0);
    const last = shown.filter((step) => step.pane === "w1:p1").at(-1)!;
    expect(last.earlier).toBe("available");
    expect(last.items).toBeGreaterThan(1);
    service.closeAll();
  });

  it("stayed: tried again 1 s after the miss and loaded by itself; leaving and coming back reads nothing back again", async () => {
    const { stall, service, shown, page } = setup();
    service.open(page, "mini", "w1:p1");
    await runFor(40_000);
    expect(shown.some((step) => step.earlier === "failed")).toBe(false);
    expect(shown.at(-1)).toMatchObject({ pane: "w1:p1", earlier: "available" });
    service.open(page, "mini", "w1:p2");
    await runFor(3_000);
    const back = stall.now;
    service.open(page, "mini", "w1:p1");
    await runFor(20_000);
    expect(shown.filter((step) => step.pane === "w1:p1").at(-1)!.earlier).toBe("available");
    expect(readsBackOfLong(stall, back)).toEqual([]);
    service.closeAll();
  });

  it("the tries end when Chat leaves the pane, and the return reads it back again at once", async () => {
    const { stall, service, page } = setup();
    // Every read back of the long chat missing.
    stall.plan = (read) => (read.path === coldPath && read.offset !== null && read.offset < stall.link.file.length - 512 * 1_024 ? "drop" : "answer");
    service.open(page, "mini", "w1:p1");
    // Missed at 20.7 s; its try at 21.7 s is in flight when the pane is left.
    await runFor(25_000);
    service.open(page, "mini", "w1:p2");
    const away = stall.now;
    await runFor(60_000);
    expect(readsBackOfLong(stall, away)).toEqual([]);
    const back = stall.now;
    service.open(page, "mini", "w1:p1");
    await runFor(2_000);
    expect(readsBackOfLong(stall, back).length).toBe(1);
    service.closeAll();
  });
});
