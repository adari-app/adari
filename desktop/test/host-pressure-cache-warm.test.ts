import { expect, it, vi } from "vitest";
import { HookHost } from "./support/fake-hooks";

vi.mock("react", async (original) => {
  const react = await original<typeof import("react")>();
  const { fakeReact } = await import("./support/fake-hooks");
  return { ...react, ...fakeReact, default: { ...react, ...fakeReact } };
});
vi.mock("../src/renderer/components/live-tick", () => ({ useLiveSecond: vi.fn(() => Date.now()) }));
import { hostPressure, pressureTooltip } from "../src/shared/host-pressure";
import { cacheWarm, lastMessageMs } from "../src/shared/cache-warm";
import { emptyTimeline, makeTurn, userMessage } from "../src/shared/chat/model";

it("classifies optional load and memory independently at exact thresholds", () => {
  expect(hostPressure({})).toBe("calm");
  expect(pressureTooltip({ cpuCount: 4 })).toBe("");
  expect(hostPressure({ load1m: 3.39, cpuCount: 4 })).toBe("calm");
  expect(hostPressure({ load1m: 3.4, cpuCount: 4 })).toBe("busy");
  expect(hostPressure({ load1m: 6, cpuCount: 4 })).toBe("high");
  expect(hostPressure({ load1m: 1.5, cpuCount: 0 })).toBe("high");
  expect(hostPressure({ memUsedRatio: 0.78 })).toBe("busy");
  expect(hostPressure({ memUsedRatio: 0.9 })).toBe("high");
  expect(pressureTooltip({ load1m: 3.2, cpuCount: 4, memUsedRatio: 0.82 })).toBe("Load 3.2 / 4 cores · 82% RAM");
});

it("only uses message timestamps, in seconds, ignoring tool activity and missing times", () => {
  const turn = makeTurn("id", { lastEventAt: 900, items: [
    { type: "user", value: userMessage("u", "hello", 100) },
    { type: "agentText", value: { id: "a", time: 101.5, markdown: "reply" } },
    { type: "user", value: userMessage("u2", "later", null) },
  ] });
  expect(lastMessageMs({ ...emptyTimeline, turns: [turn] })).toBe(101500);
  expect(lastMessageMs(emptyTimeline)).toBeNull();
});

it("counts down only the five-minute Claude window and stops at expiry", () => {
  expect(cacheWarm("claude", 1000, 79000)).toEqual({ warm: true, remainingMs: 222000, label: "Cache 3:42" });
  expect(cacheWarm("claude", 1000, 1000)).toMatchObject({ label: "Cache 5:00" });
  expect(cacheWarm("claude", 1000, 300999)).toMatchObject({ label: "Cache 0:01" });
  expect(cacheWarm("claude", 1000, 301000)).toEqual({ warm: false });
  expect(cacheWarm("claude", 1000, 999)).toEqual({ warm: false });
  expect(cacheWarm("claude", null, 0)).toEqual({ warm: false });
  expect(cacheWarm("codex", 1000, 1000)).toEqual({ warm: false });
});

it("subscribes to the shared clock only while visible and warm", async () => {
  const { CacheIndicator } = await import("../src/renderer/components/MainPane");
  const { chatUpdates } = await import("../src/renderer/chat/chat-state");
  const { useLiveSecond } = await import("../src/renderer/components/live-tick");
  const doc = Object.assign(new EventTarget(), { hidden: false });
  vi.stubGlobal("document", doc);
  const now = vi.spyOn(Date, "now").mockReturnValue(79000);
  const timeline = { ...emptyTimeline, turns: [makeTurn("id", { items: [{ type: "user", value: userMessage("u", "", 1) }] })] };
  const read = vi.spyOn(chatUpdates, "forPane").mockReturnValue({ timeline, hostId: "box", paneId: "pane", state: { status: "live" } });
  const leaf = new HookHost(CacheIndicator, { hostId: "box", paneId: "pane" });
  try {
    expect(leaf.render()).toMatchObject({ props: { children: "Cache 3:42" } });
    expect(useLiveSecond).toHaveBeenLastCalledWith(true);
    doc.hidden = true;
    doc.dispatchEvent(new Event("visibilitychange"));
    expect(leaf.tree).toBeNull();
    expect(useLiveSecond).toHaveBeenLastCalledWith(false);
    doc.hidden = false;
    doc.dispatchEvent(new Event("visibilitychange"));
    expect(useLiveSecond).toHaveBeenLastCalledWith(true);
    now.mockReturnValue(301000);
    expect(leaf.render()).toBeNull();
    expect(useLiveSecond).toHaveBeenLastCalledWith(false);
  } finally {
    leaf.unmount();
    now.mockRestore();
    read.mockRestore();
    vi.unstubAllGlobals();
  }
});
