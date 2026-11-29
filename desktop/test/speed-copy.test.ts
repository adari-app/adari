// Settings' Copy speed timings on the Mac (SettingsPage SpeedCopyButton,
// ipc.ts): the press asks main, which copies every kept record's line and
// answers how many; the button says Copied for a moment, or No timings yet
// with none (nothing copied). And the page's records cross to main only as
// speedRecordFrom rebuilds them.

import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

import { IPC } from "../src/shared/ipc-contract";
import { speedCopySaidMs, speedCopyTexts, type SpeedRecord } from "../src/shared/speed-record";
import { elements, find, HookHost } from "./support/fake-hooks";
import { loadSettings, mountSettings, settingsBridge } from "./support/settings-page";

const registered = vi.hoisted(() => ({ handles: new Map<string, (...args: unknown[]) => unknown>(), ons: new Map<string, (...args: unknown[]) => unknown>() }));
vi.mock("electron", () => ({
  ipcMain: {
    handle: (channel: string, listener: (...args: unknown[]) => unknown) => registered.handles.set(channel, listener),
    on: (channel: string, listener: (...args: unknown[]) => unknown) => registered.ons.set(channel, listener),
  },
}));
vi.mock("react", async (importOriginal) => {
  const actual = await importOriginal<typeof import("react")>();
  const { fakeReact } = await import("./support/fake-hooks");
  const hooks = { ...fakeReact, useLayoutEffect: fakeReact.useEffect };
  return { ...actual, ...hooks, default: { ...actual, ...hooks } };
});

const { registerIpc } = await import("../src/main/ipc");
const { APP_ORIGIN } = await import("../src/main/protocol");
const { SpeedCopyButton } = await import("../src/renderer/settings/SettingsPage");

const event = { senderFrame: { url: APP_ORIGIN }, sender: { id: 1 } };
await loadSettings();

beforeEach(() => {
  vi.useFakeTimers();
});

afterEach(() => {
  vi.useRealTimers();
});

async function settle(): Promise<void> {
  for (let n = 0; n < 5; n += 1) await Promise.resolve();
}

describe("Copy speed timings in Settings on the Mac", () => {
  it("says Copied for a moment after main copied the records, then its own words again", async () => {
    const copySpeedTimings = vi.fn(() => Promise.resolve(3));
    const ui = new HookHost(SpeedCopyButton as (p: object) => unknown, { bridge: { copySpeedTimings } });
    ui.render();
    const button = () => find(ui.tree, "button")!;
    expect(button().props["children"]).toBe(speedCopyTexts.button);
    (button().props["onClick"] as () => void)();
    await settle();
    ui.render();
    expect(copySpeedTimings).toHaveBeenCalledTimes(1);
    expect(button().props["children"]).toBe(speedCopyTexts.copied);
    vi.advanceTimersByTime(speedCopySaidMs);
    ui.render();
    expect(button().props["children"]).toBe(speedCopyTexts.button);
    // No timer is left running.
    expect(vi.getTimerCount()).toBe(0);
  });

  it("says No timings yet when main had none to copy", async () => {
    const ui = new HookHost(SpeedCopyButton as (p: object) => unknown, { bridge: { copySpeedTimings: () => Promise.resolve(0) } });
    ui.render();
    (find(ui.tree, "button")!.props["onClick"] as () => void)();
    await settle();
    ui.render();
    expect(find(ui.tree, "button")!.props["children"]).toBe(speedCopyTexts.none);
  });

  it("sits beside Report a problem's New issue, in that row, and in no other", () => {
    const run = mountSettings("about", { bridge: settingsBridge() });
    const rows = run.all((element) => typeof element.props["data-feedback"] === "string");
    const copies = rows.map((each) => elements(each).filter((element) => element.type === SpeedCopyButton).length);
    expect(rows.map((each) => each.props["data-feedback"])).toEqual(["problem", "feedback"]);
    expect(copies).toEqual([1, 0]);
  });

  it("is off with a bridge that has no copy", () => {
    const ui = new HookHost(SpeedCopyButton as (p: object) => unknown, { bridge: {} });
    ui.render();
    expect(find(ui.tree, "button")!.props["disabled"]).toBe(true);
  });
});

describe("the page's timings crossing to main", () => {
  const record = { what: "terminal", at: Date.UTC(2026, 10, 25), kind: "claude", steps: [{ name: "frame", ms: 40 }], totalMs: 40, outcome: "drawn" };

  it("keeps a record rebuilt from fixed words, ignores one that is not, and copies only on a press with no arguments", () => {
    const kept: SpeedRecord[] = [];
    const copySpeedTimings = vi.fn(() => 4);
    registerIpc({ speed: { record: (made: SpeedRecord) => kept.push(made) }, copySpeedTimings } as never);
    const on = registered.ons.get(IPC.speedRecord)!;
    on(event, record);
    on(event, { ...record, outcome: "drawn at /Users/someone" });
    on(event, record, "more");
    on(event, { ...record, what: "start" });
    expect(kept).toHaveLength(1);
    expect(kept[0]).toMatchObject({ what: "terminal", kind: "claude", outcome: "drawn", shownMs: null });
    const copy = registered.handles.get(IPC.copySpeedTimings)!;
    expect(copy(event)).toBe(4);
    expect(copy(event, "text to copy")).toBe(0);
    expect(copySpeedTimings).toHaveBeenCalledTimes(1);
  });
});
