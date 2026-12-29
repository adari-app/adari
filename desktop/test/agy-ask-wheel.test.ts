// The wheel over Antigravity CLI's question dialog in the Terminal: arrow keys, so the options it hides ("↓ 4 more")
// come into view, and on every other screen exactly what the wheel did before (src/renderer/terminal/terminal-input.ts,
// TerminalView.tsx). A port of the drag cases of CompanionAgyAskCardTests.swift, over Ghostty's own VT core.

import { readFileSync } from "node:fs";
import path from "node:path";

import { afterEach, beforeAll, beforeEach, describe, expect, it, vi } from "vitest";

vi.mock("react", async (importOriginal) => {
  const actual = await importOriginal<typeof import("react")>();
  const { fakeReact } = await import("./support/fake-hooks");
  return { ...actual, ...fakeReact, useLayoutEffect: fakeReact.useEffect };
});

const shared = vi.hoisted(() => ({ ghostty: null as unknown as import("ghostty-web").Ghostty, made: [] as unknown[] }));
const cols = 56;
const rows = 40;

vi.mock("../src/renderer/terminal/terminal-core", async (importOriginal) => ({
  ...(await importOriginal<typeof import("../src/renderer/terminal/terminal-core")>()),
  newTerminalCore: async () => shared.ghostty,
}));

vi.mock("ghostty-web", async (importOriginal) => ({
  ...(await importOriginal<typeof import("ghostty-web")>()),
  FitAddon: class {
    proposeDimensions() {
      return { cols, rows };
    }
  },
  Terminal: class {
    cols = cols;
    rows = rows;
    viewportY = 0;
    scrolled: number[] = [];
    reads = 0;
    wasmTerm = shared.ghostty.createTerminal(cols, rows);
    renderer = { charHeight: 16, charWidth: 8, getCanvas: () => undefined };
    wheel: ((event: unknown) => boolean) | null = null;
    buffer = {
      active: {
        type: "normal",
        baseY: 0,
        getLine: (y: number) => {
          if (y === 0) this.reads += 1;
          const cells = this.wasmTerm.getLine(y);
          return cells === null ? undefined : { translateToString: () => cells.map((cell) => (cell.codepoint === 0 ? " " : String.fromCodePoint(cell.codepoint))).join("").trimEnd() };
        },
      },
    };
    constructor() {
      shared.made.push(this);
    }
    loadAddon() {}
    open() {}
    onData() {}
    attachCustomKeyEventHandler() {}
    attachCustomWheelEventHandler(handler: (event: unknown) => boolean) {
      this.wheel = handler;
    }
    getMode(mode: number) {
      return this.wasmTerm.getMode(mode, false);
    }
    getViewportY() {
      return this.viewportY;
    }
    hasMouseTracking() {
      return this.wasmTerm.hasMouseTracking();
    }
    hasSelection() {
      return false;
    }
    resize() {}
    focus() {}
    scrollLines(lines: number) {
      this.scrolled.push(lines);
    }
    write(bytes: Uint8Array) {
      this.wasmTerm.write(bytes);
      this.wasmTerm.update();
    }
    dispose() {}
  },
}));

import { TerminalInput, type TerminalSurface, type WheelEventLike } from "../src/renderer/terminal/terminal-input";
import { agyAskDialog } from "../src/shared/prompt/agy-ask";
import { A, FakeAgyAsk } from "./support/agy-ask-fixtures";
import { HookHost } from "./support/fake-hooks";

const { Ghostty } = await import("ghostty-web");
const { TerminalView } = await import("../src/renderer/terminal/TerminalView");
type Props = Parameters<typeof TerminalView>[0];

interface MadeTerminal {
  viewportY: number;
  scrolled: number[];
  reads: number;
  wheel: ((event: unknown) => boolean) | null;
}

beforeAll(async () => {
  const wasm = readFileSync(path.join(process.cwd(), "node_modules/ghostty-web/ghostty-vt.wasm"));
  const { instance } = await WebAssembly.instantiate(wasm, { env: { log: () => undefined } });
  shared.ghostty = new Ghostty(instance);
});

const up = "\x1b[A";
const down = "\x1b[B";
const ALT = "\x1b[?1049h";
const MOUSE = "\x1b[?1000h\x1b[?1006h";
const drawn = (text: string): string => `\x1b[2J\x1b[H${text.trimEnd().split("\n").join("\r\n")}`;

/** The wheel over a surface whose cell is 17 points high; `asks` says whether the dialog shows (absent: no such rule). */
function harness(program: string, asks?: () => boolean) {
  const vt = shared.ghostty.createTerminal(80, 24);
  if (program !== "") vt.write(new TextEncoder().encode(program));
  vt.update();
  const did: string[] = [];
  let looks = 0;
  let clock = 0;
  const surface: TerminalSurface = {
    getMode: (mode) => vt.getMode(mode, false),
    alternateScreen: () => vt.isAlternateScreen(),
    mouseTracking: () => vt.hasMouseTracking(),
    bracketedPaste: () => vt.hasBracketedPaste(),
    hasSelection: () => false,
    getSelection: () => "",
    scrollLines: (lines) => did.push(`scroll ${lines}`),
    cellHeight: () => 17,
    cellAt: () => ({ col: 10, row: 5 }),
    ...(asks === undefined ? {} : { questionShown: () => ((looks += 1), asks()) }),
  };
  const nothing = () => Promise.reject(new Error("not here"));
  const input = new TerminalInput(surface, { send: (data) => did.push(typeof data === "string" ? data : [...data].join(" ")), copy: () => undefined, note: () => undefined, upload: nothing, clipboardFiles: nothing, prepareImage: nothing, now: () => clock });
  /** One event; what it did. */
  const wheel = (deltaY: number, extra: Partial<WheelEventLike> = {}, after = 16): string[] => {
    clock += after;
    const from = did.length;
    expect(input.wheel({ deltaY, deltaMode: 0, shiftKey: false, altKey: false, ctrlKey: false, metaKey: false, ...extra })).toBe(true);
    return did.slice(from);
  };
  return { wheel, looks: () => looks };
}

describe("the wheel over the question dialog", () => {
  it("one arrow per two rows, two at most for one event with the rest dropped, a turn starting over", () => {
    const t = harness("", () => true);
    expect(t.wheel(33)).toEqual([]);
    expect(t.wheel(1)).toEqual([down]);
    expect(t.wheel(-34)).toEqual([up]);
    expect(t.wheel(600)).toEqual([down, down]);
    expect(t.wheel(1), "what was past the cap is dropped").toEqual([]);
    t.wheel(30);
    expect(t.wheel(-34), "a turned wheel counts its new way at once").toEqual([up]);
    t.wheel(-30);
    expect(t.wheel(-30, {}, 500), "a pause starts over").toEqual([]);
  });

  it("the same on the alternate screen and for a program that takes mouse reports, in its own arrow form", () => {
    for (const program of [ALT, `${ALT}${MOUSE}`, MOUSE]) expect(harness(program, () => true).wheel(34)).toEqual([down]);
    expect(harness(`${ALT}\x1b[?1h`, () => true).wheel(-34)).toEqual(["\x1bOA"]);
  });

  it("a trackpad's momentum moves nothing", () => {
    const t = harness("", () => true);
    for (const delta of [40, 60, 50]) t.wheel(delta);
    expect([45, 40, 36, 30].flatMap((delta) => t.wheel(delta))).toEqual([]);
  });

  it("Shift held is the scrollback, as on any screen", () => {
    const t = harness("", () => true);
    expect(t.wheel(-34, { shiftKey: true })).toEqual(["scroll -2"]);
    expect(t.looks()).toBe(0);
  });

  it("goes back to what it was the moment the dialog is gone, with nothing left over", () => {
    let shown = true;
    const t = harness(`${ALT}${MOUSE}`, () => shown);
    expect(t.wheel(33)).toEqual([]);
    shown = false;
    expect(t.wheel(8)).toEqual([]);
    expect(t.wheel(10)).toEqual(["\x1b[<65;10;5M"]);
  });
});

describe("the wheel on every other screen", () => {
  it.each([
    ["a normal screen", ""],
    ["the alternate screen", ALT],
    ["the alternate screen in application keys", `${ALT}\x1b[?1h`],
    ["alternate scroll off", `${ALT}\x1b[?1007l`],
    ["SGR mouse reports", `${ALT}${MOUSE}`],
    ["X10 mouse reports", "\x1b[?1000h"],
  ])("does event for event what it did before: %s", (_what, program) => {
    const before = harness(program);
    const now = harness(program, () => false);
    // A fixed run of swipes, turns, momentums, pauses, notches and Shift.
    let seed = 7;
    const next = (below: number): number => (seed = (seed * 1_103_515_245 + 12_345) % 2_147_483_648) % below;
    let sent = 0;
    for (let n = 0; n < 2_000; n += 1) {
      const notch = next(9) === 0;
      const delta = (next(5) < 3 ? 1 : -1) * (notch ? 1 : 1 + next(90));
      const extra = { deltaMode: notch ? 1 : 0, shiftKey: next(12) === 0, altKey: next(20) === 0 };
      const after = next(15) === 0 ? 400 : 8;
      const was = before.wheel(delta, extra, after);
      expect(now.wheel(delta, extra, after), `event ${n}`).toEqual(was);
      sent += was.length;
    }
    expect(sent).toBeGreaterThan(100);
  });
});

describe("the Terminal of an Antigravity pane", () => {
  beforeEach(() => {
    shared.made.length = 0;
    vi.useFakeTimers();
    vi.stubGlobal("document", Object.assign(new EventTarget(), { fonts: { load: async () => undefined }, visibilityState: "visible" }));
    vi.stubGlobal("ResizeObserver", class { observe() {} disconnect() {} });
    vi.stubGlobal("requestAnimationFrame", (run: () => void) => run());
    vi.stubGlobal("window", { herdrDesktop: {} });
  });
  afterEach(() => {
    vi.useRealTimers();
    vi.unstubAllGlobals();
  });

  class Area extends EventTarget {
    isConnected = true;
    replaceChildren() {}
    getClientRects() {
      return [{}];
    }
    querySelector() {
      return null;
    }
  }

  async function tile(agy: boolean | undefined) {
    let write: (bytes: Uint8Array) => void = () => undefined;
    const inputs: string[] = [];
    let onInput: (data: string) => void = () => undefined;
    const port: Props["port"] = {
      subscribe: (onData) => ((write = onData), () => undefined),
      resize: () => undefined,
      input: (data) => {
        inputs.push(data as string);
        onInput(data as string);
      },
    };
    const props: Props = { port, autoFocus: true, ...(agy === undefined ? {} : { agy }) };
    const view = new HookHost(TerminalView as (props: Props) => unknown, props);
    const slots = (view as unknown as { slots: unknown[] }).slots;
    slots[1] = { current: new Area() };
    slots[2] = { current: new Area() };
    view.render();
    for (let i = 0; i < 20; i += 1) await Promise.resolve();
    const terminal = shared.made.at(-1) as MadeTerminal;
    const show = (text: string): void => write(new TextEncoder().encode(drawn(text)));
    /** One slow swipe of `rowsMoved` rows, a row an event; what it typed. */
    const swipe = (rowsMoved: number): string[] => {
      const from = inputs.length;
      vi.advanceTimersByTime(1_000);
      for (let n = 0; n < Math.abs(rowsMoved); n += 1) terminal.wheel!({ deltaY: Math.sign(rowsMoved) * 16, deltaMode: 0, shiftKey: false, altKey: false, ctrlKey: false, metaKey: false });
      return inputs.slice(from);
    };
    return { view, terminal, show, swipe, onInput: (run: (data: string) => void) => (onInput = run) };
  }

  it("arrows while its dialog shows, some options hidden or not, and the scrollback before and after", async () => {
    const t = await tile(true);
    for (const screen of [A.first, A.short, A.answered, A.markerOn3, A.multi, A.ticked, A.last]) {
      expect(agyAskDialog(screen)).not.toBeNull();
      t.show(screen);
      expect(t.swipe(4)).toEqual([down, down]);
      expect(t.swipe(-4)).toEqual([up, up]);
    }
    expect(t.terminal.scrolled).toEqual([]);
    t.show(A.after);
    expect(t.swipe(4)).toEqual([]);
    expect(t.terminal.scrolled).toEqual([1, 1, 1, 1]);
    t.view.unmount();
  });

  it("brings the options behind \"↓ more\" into view", async () => {
    const t = await tile(true);
    const cli = new FakeAgyAsk(undefined, { width: 55, optionRows: 11 });
    cli.above = [];
    t.onInput((data) => {
      cli.send(data === down ? "Down" : "Up");
      t.show(cli.text());
    });
    t.show(cli.text());
    const last = `${cli.call.questions[0]!.options.length + 1}. Write-in...`;
    expect(cli.text()).toMatch(/↓ \d+ more/);
    expect(cli.text()).not.toContain(last);
    t.swipe(2 * cli.call.questions[0]!.options.length);
    expect(cli.text()).toContain(last);
    expect(cli.unseen).toEqual([]);
    expect(cli.picked(), "nothing was picked").toEqual(cli.call.questions.map(() => []));
    t.view.unmount();
  });

  it("never on another agent's pane, or while you look at the scrollback; and it reads no screen there", async () => {
    for (const agy of [false, undefined]) {
      const other = await tile(agy);
      other.show(A.short);
      const reads = other.terminal.reads;
      expect(other.swipe(4)).toEqual([]);
      expect(other.terminal.scrolled).toEqual([1, 1, 1, 1]);
      expect(other.terminal.reads).toBe(reads);
      other.view.unmount();
    }
    const back = await tile(true);
    back.show(A.short);
    back.terminal.viewportY = 12;
    expect(back.swipe(4)).toEqual([]);
    expect(back.terminal.scrolled).toEqual([1, 1, 1, 1]);
    back.view.unmount();
  });
});
