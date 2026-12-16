import { afterEach, describe, expect, it, vi } from "vitest";
import { elements, HookHost } from "./support/fake-hooks";
import { WorkingElapsed, listenForJumpHints } from "../src/renderer/components/Sidebar";

vi.mock("react", async importOriginal => ({
  ...await importOriginal<typeof import("react")>(),
  ...(await import("./support/fake-hooks")).fakeReact,
}));

afterEach(() => { vi.useRealTimers(); });

describe("sidebar live indicators", () => {
  it("shares one clock, including a working row without a timestamp", () => {
    vi.useFakeTimers();
    const row = new HookHost(WorkingElapsed, { sinceUnixMs: Date.now() - 134000 });
    const missing = new HookHost(WorkingElapsed, { sinceUnixMs: undefined });
    const value = (tree: unknown) => elements(tree)[0]?.props.children;
    expect(value(row.render())).toBe("2m 14s");
    expect(value(missing.render())).toBe("0s");
    expect(vi.getTimerCount()).toBe(1);
    vi.advanceTimersByTime(2000);
    expect(value(row.tree)).toBe("2m 16s");
    expect(value(missing.tree)).toBe("2s");
    row.unmount();
    missing.unmount();
    expect(vi.getTimerCount()).toBe(0);
  });

  it("cancels pending or visible Meta hints on blur, keyup, other chords and unmount", () => {
    vi.useFakeTimers();
    const target = new EventTarget();
    const show = vi.fn();
    const stop = listenForJumpHints(target as Window, true, show);
    const press = (type: string, key = "Meta") => target.dispatchEvent(Object.assign(new Event(type), { key, metaKey: type === "keydown" }));
    press("keydown");
    vi.advanceTimersByTime(249);
    expect(show).not.toHaveBeenCalled();
    press("blur");
    vi.advanceTimersByTime(1);
    expect(show).not.toHaveBeenCalledWith(true);
    for (const [type, key] of [["blur", "Meta"], ["keyup", "Meta"], ["keydown", "k"]] as const) {
      press("keydown");
      vi.advanceTimersByTime(250);
      expect(show).toHaveBeenLastCalledWith(true);
      press(type, key);
      expect(show).toHaveBeenLastCalledWith(false);
    }
    press("keydown");
    stop();
    show.mockClear();
    press("keydown");
    vi.advanceTimersByTime(500);
    expect(show).not.toHaveBeenCalled();
  });
});
