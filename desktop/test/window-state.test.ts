import { describe, expect, it, vi } from "vitest";

import { parseLaunchOptions } from "../src/main/launch-options";
import {
  clampWindowBounds,
  decodeWindowState,
  isVisibleOnDisplay,
  shouldPersistWindowBounds,
  trackWindowState,
  type DisplayRect,
  type TrackedWindowLike,
  type WindowState,
} from "../src/main/window-state";
import { QuitGuard, countWorkingPanes, type QuitGuardState } from "../src/main/quit-guard";
import { CrashRecoveryGuard } from "../src/main/crash-recovery";

const defaults = { width: 1200, height: 820, minWidth: 880, minHeight: 560 };
const laptop: DisplayRect = { x: 0, y: 25, width: 1440, height: 875 };
const external: DisplayRect = { x: 1440, y: 0, width: 2560, height: 1415 };

describe("window bounds persistence and off-screen guard", () => {
  it("enables window bounds persistence on normal launches where launch-options windowSize is null", () => {
    const normalOptions = parseLaunchOptions(["electron", "."]);
    expect(normalOptions.windowSize).toBeNull();
    expect(
      shouldPersistWindowBounds({
        instrumentRun: false,
        showcaseCapture: normalOptions.showcaseCaptureDir,
        windowSize: normalOptions.windowSize,
      }),
    ).toBe(true);

    // Explicit --window-size disables persisted bounds restore.
    const sizedOptions = parseLaunchOptions(["electron", ".", "--window-size=1280x800"]);
    expect(sizedOptions.windowSize).toEqual({ width: 1280, height: 800 });
    expect(
      shouldPersistWindowBounds({
        instrumentRun: false,
        showcaseCapture: sizedOptions.showcaseCaptureDir,
        windowSize: sizedOptions.windowSize,
      }),
    ).toBe(false);

    // Instrument runs and showcase captures also disable persisted bounds.
    expect(shouldPersistWindowBounds({ instrumentRun: true, showcaseCapture: null, windowSize: null })).toBe(false);
    expect(shouldPersistWindowBounds({ instrumentRun: false, showcaseCapture: "/tmp/out", windowSize: null })).toBe(false);
  });

  it("restores valid saved bounds and maximized state on a connected display", () => {
    const saved: WindowState = { x: 1600, y: 120, width: 1400, height: 900, maximized: true };
    const restored = clampWindowBounds(saved, [laptop, external], defaults);
    expect(restored).toEqual({ x: 1600, y: 120, width: 1400, height: 900, maximized: true });
  });

  it("recenters safely on the primary display when an external monitor is unplugged", () => {
    const savedOnExternal: WindowState = { x: 1800, y: 140, width: 1600, height: 1000, maximized: false };
    expect(isVisibleOnDisplay(savedOnExternal, laptop)).toBe(false);

    const restored = clampWindowBounds(savedOnExternal, [laptop], defaults);
    expect(restored.width).toBe(1440);
    expect(restored.height).toBe(875);
    expect(restored.x).toBe(0);
    expect(restored.y).toBe(25);
    expect(isVisibleOnDisplay({ x: restored.x!, y: restored.y!, width: restored.width, height: restored.height }, laptop)).toBe(true);
  });

  it("re-checks visibility AFTER shrinking width/height so x=-1800, width=2100 -> 1440 does not end off-screen", () => {
    const straddling: WindowState = { x: -1800, y: 80, width: 2100, height: 800, maximized: false };
    // Before shrinking, [-1800, +300] overlaps [0, 1440] by 300 px.
    expect(isVisibleOnDisplay(straddling, laptop)).toBe(true);

    const restored = clampWindowBounds(straddling, [laptop], defaults);
    // After shrinking width 2100 -> 1440, x=-1800 would end at -360 (off-screen), so it must recenter on laptop!
    expect(restored.width).toBe(1440);
    expect(restored.x).toBe(0);
    expect(restored.y).toBeGreaterThanOrEqual(laptop.y);
    expect(isVisibleOnDisplay({ x: restored.x!, y: restored.y!, width: restored.width, height: restored.height }, laptop)).toBe(true);
  });

  it("omits saved x/y coordinates when no display workArea is available", () => {
    const saved: WindowState = { x: 2400, y: 500, width: 1100, height: 700, maximized: false };
    const restored = clampWindowBounds(saved, [], defaults);
    expect(restored).toEqual({ width: 1100, height: 700, maximized: false });
    expect(restored.x).toBeUndefined();
    expect(restored.y).toBeUndefined();
  });

  it("clamps negative off-top titlebar coordinates back onto the primary display", () => {
    const savedOffTop: WindowState = { x: 100, y: -400, width: 1000, height: 700, maximized: true };
    const restored = clampWindowBounds(savedOffTop, [laptop], defaults);
    expect(restored.y).toBeGreaterThanOrEqual(laptop.y);
    expect(restored.maximized).toBe(true);
  });

  it("enforces minimum width and height and rejects malformed saved JSON", () => {
    expect(decodeWindowState(null)).toBeNull();
    expect(decodeWindowState({ x: 0, y: 0, width: -10, height: 500 })).toBeNull();
    expect(decodeWindowState({ x: "0", y: 0, width: 900, height: 600 })).toBeNull();

    const tiny: WindowState = { x: 40, y: 50, width: 200, height: 150, maximized: false };
    const restored = clampWindowBounds(tiny, [laptop], defaults);
    expect(restored.width).toBe(defaults.minWidth);
    expect(restored.height).toBe(defaults.minHeight);
  });

  it("debounces move/resize saves and flushes immediately on close", () => {
    vi.useFakeTimers();
    try {
      const listeners = new Map<string, () => void>();
      let bounds: DisplayRect = { x: 50, y: 60, width: 1100, height: 740 };
      const win: TrackedWindowLike = {
        isDestroyed: () => false,
        isMaximized: () => false,
        isMinimized: () => false,
        isFullScreen: () => false,
        getNormalBounds: () => bounds,
        on: (event, listener) => listeners.set(event, listener),
      };
      const saved: WindowState[] = [];
      const tracker = trackWindowState(win, { load: () => null, save: (s) => saved.push(s) }, 200);

      listeners.get("move")?.();
      bounds = { x: 120, y: 90, width: 1100, height: 740 };
      listeners.get("move")?.();
      expect(saved).toHaveLength(0);

      vi.advanceTimersByTime(200);
      expect(saved).toEqual([{ x: 120, y: 90, width: 1100, height: 740, maximized: false }]);

      bounds = { x: 200, y: 100, width: 1200, height: 800 };
      listeners.get("close")?.();
      expect(saved).toHaveLength(2);
      expect(saved[1]).toEqual({ x: 200, y: 100, width: 1200, height: 800, maximized: false });
      tracker.dispose();
    } finally {
      vi.useRealTimers();
    }
  });
});

describe("Hold Cmd+Q quit guard", () => {
  it("quits immediately when 0 agents are working", () => {
    const states: QuitGuardState[] = [];
    const guard = new QuitGuard((s) => states.push(s), () => 1_000);
    expect(guard.requestQuit(0)).toBe("quit");
    expect(states).toEqual([]);
  });

  it("arms on first Cmd+Q when agents are working and confirms on second press within 1.5s or sustained hold", () => {
    vi.useFakeTimers();
    try {
      let now = 10_000;
      const states: QuitGuardState[] = [];
      const guard = new QuitGuard((s) => states.push(s), () => now, 1_500, 550);

      expect(guard.requestQuit(2)).toBe("armed");
      expect(states.at(-1)).toEqual({ visible: true, workingCount: 2 });

      now += 200;
      expect(guard.handleHoldRepeat(2)).toBe("armed");

      now += 400;
      expect(guard.handleHoldRepeat(2)).toBe("quit");
      expect(states.at(-1)).toEqual({ visible: false, workingCount: 0 });

      now += 5_000;
      expect(guard.requestQuit(1)).toBe("armed");
      now += 800;
      expect(guard.requestQuit(1)).toBe("quit");

      now += 5_000;
      expect(guard.requestQuit(3)).toBe("armed");
      now += 1_600;
      vi.advanceTimersByTime(1_600);
      expect(guard.isArmed()).toBe(false);
    } finally {
      vi.useRealTimers();
    }
  });

  it("counts actively working agent panes across connected hosts only", () => {
    const count = countWorkingPanes([
      {
        state: "connected",
        topology: {
          panes: [
            { agent: "claude", agentStatus: "working" },
            { agent: "codex", agentStatus: "done" },
            { agent: "", agentStatus: "working" },
          ],
        },
      },
      {
        state: "offline",
        topology: {
          panes: [{ agent: "claude", agentStatus: "working" }],
        },
      },
    ]);
    expect(count).toBe(1);
  });
});

describe("CrashRecoveryGuard", () => {
  it("allows up to 3 reloads within 60 seconds and stops infinite reload loops", () => {
    let now = 100_000;
    const guard = new CrashRecoveryGuard(() => now, 3, 60_000);

    expect(guard.allowReload("clean-exit")).toBe(false);
    expect(guard.allowReload("crashed")).toBe(true);
    now += 5_000;
    expect(guard.allowReload("oom")).toBe(true);
    now += 5_000;
    expect(guard.allowReload("unresponsive")).toBe(true);
    now += 5_000;
    expect(guard.allowReload("crashed")).toBe(false);

    now += 50_000;
    expect(guard.allowReload("crashed")).toBe(true);
  });
});
