// Main window bounds persistence with display-bounds offscreen guard.
// Saves position, size, and maximized state across restarts; never restores
// off-screen after unplugging an external monitor.

import { mkdirSync, readFileSync, renameSync, writeFileSync } from "node:fs";
import path from "node:path";

export interface DisplayRect {
  readonly x: number;
  readonly y: number;
  readonly width: number;
  readonly height: number;
}

export interface WindowState {
  readonly x: number;
  readonly y: number;
  readonly width: number;
  readonly height: number;
  readonly maximized: boolean;
}

export interface WindowBoundsDefaults {
  readonly width: number;
  readonly height: number;
  readonly minWidth: number;
  readonly minHeight: number;
}

export interface RestoredWindowBounds {
  readonly x?: number;
  readonly y?: number;
  readonly width: number;
  readonly height: number;
  readonly maximized: boolean;
}

const minVisibleWidth = 100;
const minVisibleHeight = 60;

function isFiniteNumber(value: unknown): value is number {
  return typeof value === "number" && Number.isFinite(value);
}

/** Decodes raw JSON into a WindowState, or null if malformed. */
export function decodeWindowState(raw: unknown): WindowState | null {
  if (typeof raw !== "object" || raw === null || Array.isArray(raw)) return null;
  const obj = raw as Record<string, unknown>;
  const x = obj["x"];
  const y = obj["y"];
  const width = obj["width"];
  const height = obj["height"];
  if (!isFiniteNumber(x) || !isFiniteNumber(y) || !isFiniteNumber(width) || !isFiniteNumber(height)) {
    return null;
  }
  if (width <= 0 || height <= 0) return null;
  return {
    x: Math.round(x),
    y: Math.round(y),
    width: Math.round(width),
    height: Math.round(height),
    maximized: obj["maximized"] === true,
  };
}

/** Checks whether the window intersects a display workArea with enough visible titlebar area to grab. */
export function isVisibleOnDisplay(rect: DisplayRect, display: DisplayRect): boolean {
  const overlapLeft = Math.max(rect.x, display.x);
  const overlapRight = Math.min(rect.x + rect.width, display.x + display.width);
  const overlapTop = Math.max(rect.y, display.y);
  const overlapBottom = Math.min(rect.y + rect.height, display.y + display.height);
  const visibleW = overlapRight - overlapLeft;
  const visibleH = overlapBottom - overlapTop;
  // Titlebar top edge must stay inside or at the top of the display workArea so the user can drag it.
  const topReachable = rect.y >= display.y && rect.y < display.y + display.height - 32;
  return visibleW >= minVisibleWidth && visibleH >= minVisibleHeight && topReachable;
}

/** Decides whether window bounds persistence is active for this launch (normal launches without size override). */
export function shouldPersistWindowBounds(options: {
  readonly instrumentRun: boolean;
  readonly showcaseCapture: string | null;
  readonly windowSize: { readonly width: number; readonly height: number } | null | undefined;
}): boolean {
  return !options.instrumentRun && options.showcaseCapture === null && options.windowSize == null;
}

/**
 * Clamps saved window bounds against available display workAreas.
 * If saved bounds are missing or off-screen (including after shrinking to fit a smaller display),
 * clamps size to the target display workArea and centers safely inside it.
 * When no display workArea is available, omits saved x/y coordinates so OS placement applies safely.
 */
export function clampWindowBounds(
  saved: WindowState | null,
  displays: readonly DisplayRect[],
  defaults: WindowBoundsDefaults,
): RestoredWindowBounds {
  const primary = displays[0];
  if (saved === null) {
    if (primary === undefined) {
      return { width: defaults.width, height: defaults.height, maximized: false };
    }
    const width = Math.min(Math.max(defaults.width, defaults.minWidth), Math.max(defaults.minWidth, primary.width));
    const height = Math.min(Math.max(defaults.height, defaults.minHeight), Math.max(defaults.minHeight, primary.height));
    return { width: Math.round(width), height: Math.round(height), maximized: false };
  }

  const width = Math.max(defaults.minWidth, saved.width);
  const height = Math.max(defaults.minHeight, saved.height);

  if (displays.length === 0) {
    return { width: Math.round(width), height: Math.round(height), maximized: saved.maximized };
  }

  const recenterOn = (target: DisplayRect): RestoredWindowBounds => {
    const safeWidth = Math.round(Math.max(Math.min(defaults.minWidth, target.width), Math.min(width, target.width)));
    const safeHeight = Math.round(Math.max(Math.min(defaults.minHeight, target.height), Math.min(height, target.height)));
    const safeX = target.x + Math.max(0, Math.round((target.width - safeWidth) / 2));
    const safeY = target.y + Math.max(0, Math.round((target.height - safeHeight) / 2));
    return {
      x: safeX,
      y: safeY,
      width: safeWidth,
      height: safeHeight,
      maximized: saved.maximized,
    };
  };

  const candidate: DisplayRect = { x: saved.x, y: saved.y, width, height };
  const visibleOn = displays.find((display) => isVisibleOnDisplay(candidate, display));
  if (visibleOn !== undefined) {
    const clampedWidth = Math.round(Math.min(width, Math.max(defaults.minWidth, visibleOn.width)));
    const clampedHeight = Math.round(Math.min(height, Math.max(defaults.minHeight, visibleOn.height)));
    const shrunk: DisplayRect = { x: saved.x, y: saved.y, width: clampedWidth, height: clampedHeight };
    // Re-check visibility after shrinking so a wide negative-x rect cannot shrink off-screen.
    if (isVisibleOnDisplay(shrunk, visibleOn)) {
      return {
        x: saved.x,
        y: saved.y,
        width: clampedWidth,
        height: clampedHeight,
        maximized: saved.maximized,
      };
    }
    return recenterOn(visibleOn);
  }

  // Off-screen: recenter safely onto the primary display.
  return recenterOn(primary!);
}

export interface WindowStateStore {
  load(): WindowState | null;
  save(state: WindowState): void;
}

/** Atomic JSON file store for window bounds in `userData/window-state.json`. */
export function fileWindowStateStore(filePath: string): WindowStateStore {
  return {
    load(): WindowState | null {
      try {
        const text = readFileSync(filePath, "utf8");
        return decodeWindowState(JSON.parse(text));
      } catch {
        return null;
      }
    },
    save(state: WindowState): void {
      try {
        mkdirSync(path.dirname(filePath), { recursive: true });
        const tmp = `${filePath}.tmp-${process.pid}`;
        writeFileSync(tmp, `${JSON.stringify(state, null, 2)}\n`, { mode: 0o600 });
        renameSync(tmp, filePath);
      } catch {
        // Ignore non-fatal write errors (disk full or read-only userData).
      }
    },
  };
}

export interface TrackedWindowLike {
  isDestroyed(): boolean;
  isMaximized(): boolean;
  isMinimized(): boolean;
  isFullScreen(): boolean;
  getNormalBounds(): DisplayRect;
  on(event: "resize" | "move" | "maximize" | "unmaximize" | "close", listener: () => void): unknown;
}

/**
 * Attaches debounced bounds saving to a BrowserWindow, flushing immediately on close.
 * Returns a flush/dispose handle for `before-quit`.
 */
export function trackWindowState(
  window: TrackedWindowLike,
  store: WindowStateStore,
  debounceMs = 400,
): { flush(): void; dispose(): void } {
  let timer: ReturnType<typeof setTimeout> | null = null;
  let lastValidBounds: DisplayRect | null = null;

  const capture = (): WindowState | null => {
    if (window.isDestroyed()) return null;
    const maximized = window.isMaximized();
    if (!window.isMinimized() && !window.isFullScreen()) {
      const normal = window.getNormalBounds();
      if (normal.width > 0 && normal.height > 0) {
        lastValidBounds = normal;
      }
    }
    const rect = lastValidBounds;
    if (rect === null) return null;
    return {
      x: Math.round(rect.x),
      y: Math.round(rect.y),
      width: Math.round(rect.width),
      height: Math.round(rect.height),
      maximized,
    };
  };

  const flush = (): void => {
    if (timer !== null) {
      clearTimeout(timer);
      timer = null;
    }
    const state = capture();
    if (state !== null) store.save(state);
  };

  const schedule = (): void => {
    capture();
    if (timer !== null) clearTimeout(timer);
    timer = setTimeout(flush, debounceMs);
  };

  window.on("resize", schedule);
  window.on("move", schedule);
  window.on("maximize", schedule);
  window.on("unmaximize", schedule);
  window.on("close", flush);

  return {
    flush,
    dispose: () => {
      if (timer !== null) {
        clearTimeout(timer);
        timer = null;
      }
    },
  };
}
