// A left press in the terminal while a program has asked for the mouse
// (terminal-mouse.ts), over ghostty-web's real SelectionManager, the app's copy
// (terminal-copy.ts) and Ghostty's VT core, on support/fake-dom.ts nodes with
// the window as the document's parent:
// - a drag (the pointer leaves the press's cell) is the app's own selection,
//   copied once as it ends, and sends the program nothing, in modes 1000,
//   1002 and 1003; Shift held is the app's as before;
// - a click (up in the same cell) sends one press and one release, both at
//   the button's release, the press at its own cell;
// - Option held at the press hands the drag to the program, as before (with
//   the drag of the same mode, whose plain part is new);
// - a double and a triple click are the app's word and line; the program gets
//   the first click only;
// - a press held back sends nothing and owes nothing when the view goes away,
//   the window loses focus or the page is hidden;
// - the edges: another button pressed while it waits, a release in another
//   cell with no move seen, the program turning the mouse off before the
//   release, a press that only gave the keyboard, no selection to begin.

import { readFileSync } from "node:fs";

import { Ghostty, SelectionManager } from "ghostty-web";
import { afterEach, beforeAll, beforeEach, describe, expect, it, vi } from "vitest";

import { installSelectionCopy } from "../src/renderer/terminal/terminal-copy";
import { installTerminalMouse, MouseReports, pointIn } from "../src/renderer/terminal/terminal-mouse";
import { FakeNode, mouse, type MouseInit } from "./support/fake-dom";

let engine: WebAssembly.Module;
beforeAll(async () => {
  engine = await WebAssembly.compile(readFileSync(process.cwd() + "/node_modules/ghostty-web/ghostty-vt.wasm"));
});

/** Each terminal on an engine of its own, as the app runs them (terminal-core.ts): no closed one's text shows through. */
function newGhostty(): Ghostty {
  return new Ghostty(new WebAssembly.Instance(engine, { env: { log() {} } }));
}
beforeEach(() => {
  vi.useFakeTimers();
  vi.stubGlobal("navigator", {
    clipboard: {
      writeText() {
        throw Error("ghostty-web's own copy ran");
      },
    },
  });
});
afterEach(() => {
  vi.useRealTimers();
  vi.unstubAllGlobals();
});

const cellWidth = 8;
const cellHeight = 16;
const bits: Record<number, number> = { 0: 1, 1: 4, 2: 2 };

/** A terminal in its frame, `program` then `text` on its screen; `select: false` gives the routing no selection to begin. */
function setup(program: string, options: { text?: string; keyboard?: boolean; select?: boolean; scrollbackLimit?: number } = {}) {
  const view = { y: 0 };
  const win = new FakeNode("window");
  const doc = win.append(new FakeNode("document"));
  vi.stubGlobal("document", doc);
  const frame = doc.append(new FakeNode("frame"));
  const host = frame.append(new FakeNode("host"));
  const canvas = host.append(new FakeNode("canvas"));
  const outside = doc.append(new FakeNode("outside"));
  canvas.rect = { left: 10, top: 20, width: 80 * cellWidth, height: 24 * cellHeight };
  const ghostty = newGhostty();
  const term = options.scrollbackLimit === undefined ? ghostty.createTerminal(80, 24) : ghostty.createTerminal(80, 24, { scrollbackLimit: options.scrollbackLimit });
  term.write(new TextEncoder().encode(program + (options.text ?? "hello world\r\nsecond line")));
  term.update();
  const state = { keyboard: options.keyboard ?? true, focus: 0, releases: 0, hidden: false, copiedNotes: 0, canvasPresses: 0 };
  // ghostty-web's own press on its canvas (it keeps the keyboard).
  canvas.addEventListener("mousedown", (event) => {
    event.preventDefault();
    state.canvasPresses += 1;
  });
  const selection = new SelectionManager(
    // ghostty-web's Terminal as its selection's auto-scroll moves it: lines scrolled back, held inside the scrollback.
    { cols: 80, rows: 24, getViewportY: () => view.y, scrollLines: (lines: number) => (view.y = Math.max(0, Math.min(term.getScrollbackLength(), view.y - lines))) } as never,
    { getCanvas: () => canvas, getMetrics: () => ({ width: cellWidth, height: cellHeight }) } as never,
    term,
    { style: {}, value: "", focus() {}, select() {}, setSelectionRange() {}, addEventListener() {}, removeEventListener() {} } as never,
  );
  const copied: string[] = [];
  const copier = installSelectionCopy({ selection, grid: term, canvas, copy: (text) => copied.push(text), copied: () => (state.copiedNotes += 1), note() {} });
  const sent: (string | number[])[] = [];
  const reports = new MouseReports(
    { getMode: (mode) => term.getMode(mode, false), pointAt: (event) => pointIn(event, canvas.getBoundingClientRect(), cellWidth, cellHeight, 80, 24) },
    (data) => sent.push(typeof data === "string" ? data : [...data]),
  );
  const close = installTerminalMouse({
    reports,
    frame,
    canvas,
    document: doc,
    window: win,
    isHidden: () => state.hidden,
    hasKeyboard: () => state.keyboard,
    focus: () => {
      state.focus += 1;
      state.keyboard = true;
    },
    onLink: () => false,
    released: () => (state.releases += 1),
    selection: options.select === false ? undefined : (copier ?? undefined),
  });
  /** The middle of a cell (1-based), or `dx` pixels into it. */
  const xy = (col: number, row: number, dx = 4) => ({ clientX: 10 + (col - 1) * cellWidth + dx, clientY: 20 + (row - 1) * cellHeight + 8 });
  const press = (col: number, row: number, init: Partial<MouseInit> = {}): Event => {
    const event = mouse("mousedown", { ...xy(col, row), buttons: bits[init.button ?? 0], ...init }, canvas);
    canvas.dispatchEvent(event);
    return event;
  };
  const move = (col: number, row: number, init: Partial<MouseInit> = {}, dx = 4): void => {
    canvas.dispatchEvent(mouse("mousemove", { ...xy(col, row, dx), buttons: 1, ...init }, canvas));
  };
  const release = (col: number, row: number, init: Partial<MouseInit> = {}, dx = 4): void => {
    canvas.dispatchEvent(mouse("mouseup", { ...xy(col, row, dx), buttons: 0, ...init }, canvas));
    canvas.dispatchEvent(mouse("click", { ...xy(col, row, dx), buttons: 0, ...init }, canvas));
  };
  /** A move or the release off the terminal, over the rest of the window, at a pixel from the canvas's corner. */
  const off = (type: "mousemove" | "mouseup", x: number, y: number): void => {
    outside.dispatchEvent(mouse(type, { clientX: 10 + x, clientY: 20 + y, buttons: type === "mousemove" ? 1 : 0 }, canvas));
  };
  const write = (text: string): void => {
    term.write(new TextEncoder().encode(text));
    term.update();
  };
  return {
    canvas, selection, copied, sent, state, view, press, move, release, off, write, close,
    blur: () => win.dispatchEvent(new Event("blur")),
    hide: () => {
      state.hidden = true;
      doc.dispatchEvent(new Event("visibilitychange", { bubbles: true }));
    },
    dispose: () => {
      close();
      copier?.dispose();
      selection.dispose();
      term.free();
    },
  };
}

describe("with a mouse mode set and SGR on", () => {
  for (const mode of [1000, 1002, 1003]) {
    it(`mode ${mode}: a drag across three cells copies their text once and sends nothing; Shift is the app's too; Option hands it over`, () => {
      const t = setup(`\x1b[?${mode};1006h`);
      const pressed = t.press(1, 1);
      t.move(2, 1);
      t.move(3, 1);
      t.release(3, 1);
      expect(t.copied).toEqual(["hel"]);
      expect(t.state.copiedNotes).toBe(1);
      expect(t.sent).toEqual([]);
      expect(t.state.releases).toBe(0);
      // Kept from ghostty-web's own press, which would have cleared the selection; the keyboard given all the same.
      expect(pressed.defaultPrevented).toBe(true);
      expect(t.state.canvasPresses).toBe(0);
      expect(t.state.focus).toBe(1);
      t.press(7, 1, { shiftKey: true });
      t.move(9, 1, { shiftKey: true });
      t.move(11, 1, { shiftKey: true });
      t.release(11, 1, { shiftKey: true });
      expect(t.copied).toEqual(["hel", "world"]);
      expect(t.sent).toEqual([]);
      // Option held at the press: the press goes at once, its drag and release as before; nothing copied.
      t.press(1, 2, { altKey: true });
      expect(t.sent).toEqual(["\x1b[<8;1;2M"]);
      t.move(2, 2, { altKey: true });
      t.move(3, 2, { altKey: true });
      t.release(3, 2, { altKey: true });
      const motion = mode === 1000 ? [] : ["\x1b[<40;2;2M", "\x1b[<40;3;2M"];
      expect(t.sent).toEqual(["\x1b[<8;1;2M", ...motion, "\x1b[<8;3;2m"]);
      expect(t.copied).toEqual(["hel", "world"]);
      expect(t.state.releases).toBe(1);
      t.dispose();
    });

    it(`mode ${mode}: a click in one cell sends exactly one press and one release, at the button's release`, () => {
      const t = setup(`\x1b[?${mode};1006h`);
      t.press(3, 2);
      // A move inside the cell keeps it a click.
      t.move(3, 2, {}, 6);
      expect(t.sent).toEqual([]);
      t.release(3, 2, {}, 6);
      expect(t.sent).toEqual(["\x1b[<0;3;2M", "\x1b[<0;3;2m"]);
      expect(t.state.releases).toBe(1);
      expect(t.copied).toEqual([]);
      expect(t.selection.hasSelection()).toBe(false);
      t.dispose();
    });

  }

  it("in SGR pixels, a click's press is said at the press's own pixel, its release at the release's", () => {
    const t = setup("\x1b[?1002;1016h");
    t.press(3, 2);
    t.move(3, 2, {}, 5);
    t.release(3, 2, {}, 5);
    expect(t.sent).toEqual(["\x1b[<0;20;24M", "\x1b[<0;21;24m"]);
    t.dispose();
  });

  it("a double click copies the word and a triple click the line; the program gets the first click only", () => {
    const t = setup("\x1b[?1002;1006h");
    t.press(8, 1, { detail: 1 });
    t.release(8, 1, { detail: 1 });
    expect(t.sent).toEqual(["\x1b[<0;8;1M", "\x1b[<0;8;1m"]);
    t.press(8, 1, { detail: 2 });
    expect(t.copied).toEqual(["world"]);
    t.release(8, 1, { detail: 2 });
    t.canvas.dispatchEvent(mouse("dblclick", { clientX: 10 + 7 * cellWidth + 4, clientY: 28, detail: 2 }, t.canvas));
    t.press(8, 1, { detail: 3 });
    t.release(8, 1, { detail: 3 });
    expect(t.copied).toEqual(["world", "hello world"]);
    expect(t.state.copiedNotes).toBe(2);
    expect(t.sent).toEqual(["\x1b[<0;8;1M", "\x1b[<0;8;1m"]);
    expect(t.state.releases).toBe(1);
    t.dispose();
  });
});

describe("a press held back", () => {
  for (const end of ["the view going away", "the window losing focus", "the page hidden"] as const) {
    it(`sends nothing and owes nothing on ${end}`, () => {
      const t = setup("\x1b[?1000;1002;1006h");
      t.press(3, 2);
      if (end === "the view going away") t.close();
      else if (end === "the window losing focus") t.blur();
      else t.hide();
      expect(t.sent).toEqual([]);
      // Its button comes up afterwards: still nothing, and no clipboard window for the program.
      t.release(3, 2);
      expect(t.sent).toEqual([]);
      expect(t.state.releases).toBe(0);
      expect(t.copied).toEqual([]);
      t.dispose();
    });
  }

  it("becomes the program's press at once when another button goes down (a chord)", () => {
    const t = setup("\x1b[?1000;1006h");
    t.press(3, 2);
    expect(t.sent).toEqual([]);
    t.press(3, 2, { button: 2, buttons: 3 });
    expect(t.sent).toEqual(["\x1b[<0;3;2M", "\x1b[<2;3;2M"]);
    t.release(3, 2, { button: 2, buttons: 1 });
    t.release(3, 2);
    expect(t.sent).toEqual(["\x1b[<0;3;2M", "\x1b[<2;3;2M", "\x1b[<2;3;2m", "\x1b[<0;3;2m"]);
    t.dispose();
  });

  it("up in another cell with no move seen between is a drag all the same: copied, nothing sent", () => {
    const t = setup("\x1b[?1000;1006h");
    t.press(1, 1);
    t.release(5, 1);
    expect(t.copied).toEqual(["hello"]);
    expect(t.sent).toEqual([]);
    t.dispose();
  });

  it("sends nothing when the program turned the mouse off before the release", () => {
    const t = setup("\x1b[?1000;1006h");
    t.press(3, 2);
    t.write("\x1b[?1000l");
    t.release(3, 2);
    expect(t.sent).toEqual([]);
    expect(t.state.releases).toBe(0);
    t.dispose();
  });

  it("that only gave the terminal the keyboard: as a click it goes nowhere, as a drag it is the app's selection", () => {
    const click = setup("\x1b[?1000;1006h", { keyboard: false });
    click.press(1, 1);
    click.release(1, 1);
    expect(click.sent).toEqual([]);
    expect(click.state.focus).toBe(1);
    click.dispose();
    const drag = setup("\x1b[?1000;1006h", { keyboard: false });
    drag.press(1, 1);
    drag.move(5, 1);
    drag.release(5, 1);
    expect(drag.copied).toEqual(["hello"]);
    expect(drag.sent).toEqual([]);
    drag.dispose();
  });

  it("with no selection to begin, its drag is the program's once it leaves the cell, as with Option", () => {
    const t = setup("\x1b[?1002;1006h", { select: false });
    t.press(1, 1);
    expect(t.sent).toEqual([]);
    t.move(3, 1);
    t.release(3, 1);
    expect(t.sent).toEqual(["\x1b[<0;1;1M", "\x1b[<32;3;1M", "\x1b[<0;3;1m"]);
    expect(t.copied).toEqual([]);
    expect(t.state.releases).toBe(1);
    t.dispose();
  });
});

/** 24 numbered lines, the screen full, the cursor on the last. */
const fullScreen = Array.from({ length: 24 }, (_, i) => `line ${String(i + 1).padStart(2, "0")}`).join("\r\n");

describe("the start of a drag, with output scrolling the screen", () => {
  for (const mode of [1000, 1002, 1003]) {
    for (const rows of [1, 3]) {
      it(`mode ${mode}: ${rows} row(s) of output between the press and the first move: the line pressed is copied`, () => {
        const t = setup(`\x1b[?${mode};1006h`, { text: fullScreen });
        t.press(1, 5);
        t.write("\r\nmore output".repeat(rows));
        // The pointer follows the line pressed, now `rows` rows higher.
        t.move(7, 5 - rows);
        t.release(7, 5 - rows);
        expect(t.copied).toEqual(["line 05"]);
        expect(t.sent).toEqual([]);
        t.dispose();
      });
    }
  }

  it("the same gesture with no mouse mode (the control) copies the same line", () => {
    const t = setup("", { text: fullScreen });
    t.press(1, 5);
    t.write("\r\nmore output");
    t.move(7, 4);
    t.release(7, 4);
    expect(t.copied).toEqual(["line 05"]);
    t.dispose();
  });

  it("output after the selection began keeps its start too", () => {
    const t = setup("\x1b[?1002;1006h", { text: fullScreen });
    t.press(1, 5);
    t.move(3, 5);
    t.write("\r\nmore output");
    t.move(7, 4);
    t.release(7, 4);
    expect(t.copied).toEqual(["line 05"]);
    expect(t.sent).toEqual([]);
    t.dispose();
  });

  it("a press whose line has left the top of the scrollback copies nothing rather than other text, and sends nothing", () => {
    const lines = (from: number, count: number): string => Array.from({ length: count }, (_, i) => `\r\nline ${String(from + i).padStart(5, "0")}`).join("");
    const t = setup("\x1b[?1002;1006h", { text: "first" + lines(1, 1200), scrollbackLimit: 10_000 });
    t.press(1, 5);
    t.write(lines(1201, 3000));
    t.move(7, 5);
    t.release(7, 5);
    expect(t.copied).toEqual([]);
    expect(t.sent).toEqual([]);
    expect(t.selection.hasSelection()).toBe(false);
    t.dispose();
  });
});

describe("a drag straight off the terminal from an edge cell", () => {
  /** 40 numbered lines: the screen shows 17 to 40, the scrollback holds 1 to 16. */
  const tall = Array.from({ length: 40 }, (_, i) => `line ${String(i + 1).padStart(2, "0")}`).join("\r\n");
  /** The gesture with tracking on and, as the control, with no mode: what was copied, sent and scrolled. */
  const both = (gesture: (t: ReturnType<typeof setup>) => void) => {
    const run = (program: string) => {
      const t = setup(program, { text: tall });
      gesture(t);
      const seen = { copied: [...t.copied], sent: [...t.sent], scrolled: t.view.y };
      t.dispose();
      return seen;
    };
    return [run("\x1b[?1000;1002;1006h"), run("")] as const;
  };

  it("out over the top from the first visible row: the view scrolls back and the copy holds the rows above, as with no mode", () => {
    const [tracked, control] = both((t) => {
      t.press(3, 1);
      t.off("mousemove", 20, -30);
      vi.advanceTimersByTime(100);
      t.off("mouseup", 20, -30);
    });
    expect(tracked).toEqual(control);
    expect(tracked.scrolled).toBe(6);
    expect(tracked.copied).toEqual(["line 11\nline 12\nline 13\nline 14\nline 15\nline 16\nlin"]);
    expect(tracked.sent).toEqual([]);
  });

  it("out of the left edge from the first column: no click reaches the program; the one cell copies nothing, as with no mode", () => {
    const [tracked, control] = both((t) => {
      t.press(1, 3);
      t.off("mousemove", -20, 2 * cellHeight + 8);
      t.off("mouseup", -20, 2 * cellHeight + 8);
    });
    expect(tracked).toEqual(control);
    expect(tracked.sent).toEqual([]);
    expect(tracked.copied).toEqual([]);
  });

  it("out of the bottom from the last row, scrolled back: the view scrolls down and the copy runs to the bottom, as with no mode", () => {
    const [tracked, control] = both((t) => {
      // Scrolled back 6 lines: the screen shows lines 11 to 34.
      t.view.y = 6;
      t.press(1, 24);
      t.off("mousemove", 4, 24 * cellHeight + 30);
      vi.advanceTimersByTime(100);
      t.off("mouseup", 4, 24 * cellHeight + 30);
    });
    expect(tracked).toEqual(control);
    expect(tracked.scrolled).toBe(0);
    expect(tracked.copied).toEqual(["line 34\nline 35\nline 36\nline 37\nline 38\nline 39\nline 40"]);
    expect(tracked.sent).toEqual([]);
  });
});

describe("the click count after a click that only gave the keyboard", () => {
  const click = (t: ReturnType<typeof setup>, detail: number): void => {
    t.press(8, 1, { detail });
    t.release(8, 1, { detail });
  };

  it("the next click in the same cell, counted 2 by the browser, is a first click: one press and one release reach the program, nothing is copied", () => {
    const t = setup("\x1b[?1000;1006h", { keyboard: false });
    click(t, 1);
    expect(t.sent).toEqual([]);
    click(t, 2);
    expect(t.sent).toEqual(["\x1b[<0;8;1M", "\x1b[<0;8;1m"]);
    expect(t.copied).toEqual([]);
    expect(t.selection.hasSelection()).toBe(false);
    expect(t.state.releases).toBe(1);
    // A real double click after it (a new sequence): the word is copied, as built; the program gets its first click.
    click(t, 1);
    click(t, 2);
    expect(t.copied).toEqual(["world"]);
    expect(t.sent).toEqual(["\x1b[<0;8;1M", "\x1b[<0;8;1m", "\x1b[<0;8;1M", "\x1b[<0;8;1m"]);
    t.dispose();
  });

  it("in the same sequence, the press after that first click is its double click (the word), and the next its triple (the line)", () => {
    const t = setup("\x1b[?1000;1006h", { keyboard: false });
    click(t, 1);
    click(t, 2);
    click(t, 3);
    expect(t.copied).toEqual(["world"]);
    click(t, 4);
    expect(t.copied).toEqual(["world", "hello world"]);
    expect(t.sent).toEqual(["\x1b[<0;8;1M", "\x1b[<0;8;1m"]);
    t.dispose();
  });
});
