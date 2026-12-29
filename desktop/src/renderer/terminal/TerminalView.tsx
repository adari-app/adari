// One pane's terminal: Ghostty's VT core (ghostty-web: the Ghostty parser and
// screen compiled to WebAssembly, drawn on a canvas) fed the bytes Herdr's
// attach sends, keys sent back. It fills its area edge to edge, as Ghostty's
// own window does (no column cap, no centring, Ghostty's 2-point padding);
// every size change, and every text size change (⌘+ / ⌘- / ⌘0), is passed on
// so the remote PTY follows. The wheel, ⌘C, a paste and a drop go through
// terminal-input.ts, by Ghostty's rules. A click goes to a program that asked
// for the mouse, Shift held keeping it the app's, as in Ghostty; a drag is
// always the app's own selection, unless Option held at the press hands it to
// the program (terminal-mouse.ts). What you
// select is copied as the selection ends (terminal-copy.ts), with a "Copied" note in the tile's corner;
// a program's own copy (an OSC 52 write) only right after your own key,
// press, or release of a press that went to the program, in the tile on show
// (osc52.ts). A web address is a link that
// ⌘-click opens in the default browser (terminal-links.ts).
// Each terminal runs on a Ghostty engine of its own, so a new one never shows
// a closed one's text (terminal-core.ts).

import { FitAddon, OSC8LinkProvider, Terminal, UrlRegexProvider } from "ghostty-web";
import { useCallback, useEffect, useRef, useState } from "react";

import type { ClipboardFiles, UploadedAttachment } from "../../shared/ipc-contract";
import { FindBar } from "../components/FindBar";
import { stepMatchIndex } from "../components/find-matches";
import { prepareImage } from "../components/image-prepare";
import { openLink } from "../open-link";
import { Osc52Clipboard } from "./osc52";
import { installSelectionCopy, type SelectionCopy } from "./terminal-copy";
import { newTerminalCore, openTerminal } from "./terminal-core";
import {
  clearTerminalLocally,
  readTerminalBufferLines,
  searchTerminalLines,
  terminalScrollOffsetForMatch,
  type TerminalFindMatch,
} from "./terminal-find";
import {
  ghosttyLinkBuffer,
  hasLinkAt,
  isTerminalLinkActivation,
  replaceUrlProvider,
  routeOsc8Links,
  terminalFileLinkProvider,
  terminalLinkProvider,
} from "./terminal-links";
import { safePasteLine } from "../../shared/chat/markdown-qol";
import { agyAskDialog } from "../../shared/prompt/agy-ask";
import type { DrawerView } from "./TerminalDrawer";
import { bracketed, TerminalInput, type TerminalSurface, type WheelEventLike } from "./terminal-input";
import { installTerminalMouse, MouseReports, pointIn, type MouseSurface, type PointerLike } from "./terminal-mouse";
import { darkPastel, terminalFontFamily, terminalFontSize } from "./theme";

/** Where a terminal's bytes come from and its keys go. */
export interface TerminalPort {
  subscribe(onData: (bytes: Uint8Array) => void): () => void;
  /** Text (UTF-8 on the way) or raw bytes (a legacy X10 mouse report). */
  input(data: string | Uint8Array): void;
  resize(cols: number, rows: number): void;
  /** An attachment to the pane's machine (a pasted or dropped image or file); absent where nothing uploads. */
  upload?(data: Uint8Array, extension: string): Promise<UploadedAttachment>;
  /**
   * The engine parsed `bytes` more of what `subscribe` delivered, in order (Ghostty's
   * write parses before it returns). Bytes kept while the engine loads are not parsed until written.
   */
  parsed?(bytes: number): void;
  /**
   * Runs `finish` first when the port is disposed, while it still takes input (a press the program holds gets its
   * release before the attach closes); returns the function that takes it back. Absent where a port has no end.
   */
  beforeDispose?(finish: () => void): () => void;
  /** The machine the pane runs on (its localhost links open that machine's port); absent where none is known. */
  readonly hostId?: string;
}

const noClipboardFiles: ClipboardFiles = { files: [], refused: [], excess: [], failures: [] };

/** How long "Copied" shows after a copy (the app's code-block Copy, T3 Code's 1.2 s). */
export const copiedMs = 1_200;

/** ghostty-web's Terminal as the input needs it; the selection reads as the copy reads it. `agy`: the pane runs Antigravity CLI. */
function surfaceOf(terminal: Terminal, host: HTMLElement, copy: SelectionCopy | null, agy: () => boolean): TerminalSurface {
  return {
    // Scrolled back, the dialog is not what is on show.
    questionShown: () => agy() && Math.floor(terminal.getViewportY()) <= 0 && agyAskDialog(visibleText(terminal)) !== null,
    getMode: (mode) => terminal.getMode(mode),
    alternateScreen: () => terminal.buffer.active.type === "alternate",
    mouseTracking: () => terminal.hasMouseTracking(),
    bracketedPaste: () => terminal.hasBracketedPaste(),
    hasSelection: () => terminal.hasSelection(),
    getSelection: () => (copy === null ? terminal.getSelection() : copy.text()),
    scrollLines: (lines) => terminal.scrollLines(lines),
    cellHeight: () => terminal.renderer?.charHeight ?? 17,
    cellAt: (event: WheelEventLike) => {
      const canvas = host.querySelector("canvas");
      const width = terminal.renderer?.charWidth ?? 8;
      const height = terminal.renderer?.charHeight ?? 17;
      if (canvas === null || event.clientX === undefined || event.clientY === undefined) return { col: 1, row: 1 };
      const rect = canvas.getBoundingClientRect();
      const x = event.clientX - rect.left;
      const y = event.clientY - rect.top;
      return {
        col: Math.min(terminal.cols, Math.max(1, Math.floor(x / width) + 1)),
        row: Math.min(terminal.rows, Math.max(1, Math.floor(y / height) + 1)),
        x,
        y,
      };
    },
  };
}

/** ghostty-web's Terminal as the mouse reports need it: the cell under the pointer held inside the grid. */
function mouseSurfaceOf(terminal: Terminal, canvas: HTMLCanvasElement): MouseSurface {
  return {
    getMode: (mode) => terminal.getMode(mode),
    pointAt: (event: PointerLike) =>
      pointIn(event, canvas.getBoundingClientRect(), terminal.renderer?.charWidth ?? 8, terminal.renderer?.charHeight ?? 17, terminal.cols, terminal.rows),
  };
}

export interface TerminalViewProps {
  readonly review?: DrawerView["review"];
  readonly port: TerminalPort;
  /** Takes the keyboard when shown. */
  readonly autoFocus?: boolean;
  readonly onSize?: (cols: number, rows: number) => void;
  /** The window's text size (points). */
  readonly fontSize?: number;
  /** Changing it gives the terminal the keyboard again (the message box closed). */
  readonly focusSignal?: number;
  /** A line to show over the terminal (an attachment refused or not uploaded). */
  readonly onNote?: (text: string) => void;
  /** The visible screen as text, about once a second after new output (the context ring reads it). */
  readonly onScreen?: (text: string) => void;
  /** The pane runs Antigravity CLI: over its question dialog the wheel is arrow keys. */
  readonly agy?: boolean;
  /** Drops selected terminal text as a fenced code snippet into this pane's chat composer. */
  readonly onAddToChat?: (selectedText: string) => void;
}

/** How long after output the screen is read for onScreen. */
const screenReadDelayMs = 1_000;

/** The live screen (not a scrolled-back view) as text, one line per row. */
function visibleText(terminal: Terminal): string {
  const buffer = terminal.buffer.active;
  const lines: string[] = [];
  for (let y = 0; y < terminal.rows; y += 1) lines.push(buffer.getLine(buffer.baseY + y)?.translateToString(true) ?? "");
  return lines.join("\n");
}

function ReviewCommand({ review, paste }: { review: NonNullable<DrawerView["review"]>; paste(line: string): void }) {
  const [line, setLine] = useState(review.text);
  const enterArmed = useRef(false);
  const safe = safePasteLine(line);
  return (
    <div className="tdr-review">
      <textarea rows={2} spellCheck={false} value={line} aria-label="Review command" onChange={e => setLine(e.target.value)}
        onKeyDown={event => {
          if (event.key === "Escape" && !event.nativeEvent.isComposing) {
            event.stopPropagation();
            review.dismiss();
          }
        }} />
      <span>{safe ? "Check the shell prompt. Press Return there to run." : "Edit down to one line without control characters."}</span>
      <button
        type="button"
        className="btn sm"
        disabled={!safe}
        onClick={() => paste(line)}
        onKeyDown={(event) => {
          if (event.key !== "Enter" || event.nativeEvent?.isComposing) return;
          event.preventDefault();
          if (!event.repeat && safe) enterArmed.current = true;
        }}
        onKeyUp={(event) => {
          if (event.key !== "Enter") return;
          const armed = enterArmed.current;
          enterArmed.current = false;
          if (!armed || !safe) return;
          event.preventDefault();
          paste(line);
        }}
        onBlur={() => {
          enterArmed.current = false;
        }}
      >
        Paste into shell
      </button>
      <button type="button" className="btn sm" onClick={review.dismiss}>Cancel</button>
    </div>
  );
}

export function TerminalView({ port, review, autoFocus = true, onSize, fontSize = terminalFontSize, focusSignal = 0, onNote, onScreen, agy = false, onAddToChat }: TerminalViewProps) {
  const noteListener = useRef(onNote);
  noteListener.current = onNote;
  const frame = useRef<HTMLDivElement>(null);
  const host = useRef<HTMLDivElement>(null);
  const sizeListener = useRef(onSize);
  sizeListener.current = onSize;
  const size = useRef(fontSize);
  size.current = fontSize;
  const live = useRef<{ terminal: Terminal; layout: () => void; readSelection: () => string; suppressHeldEnter: () => void } | null>(null);
  // Whether this view should have the keyboard: read when the terminal comes
  // up (a focus asked while the engine loads), never a reason to rebuild it.
  const wantsFocus = useRef(autoFocus);
  wantsFocus.current = autoFocus;
  // The screen listener (after the refs the tests place by their order).
  const screenListener = useRef(onScreen);
  screenListener.current = onScreen;
  const agyNow = useRef(agy);
  agyNow.current = agy;
  const addToChatListener = useRef(onAddToChat);
  addToChatListener.current = onAddToChat;
  // "Copied" for a moment after each copy; a new copy shows it afresh.
  const [copied, setCopied] = useState<number | null>(null);
  useEffect(() => {
    if (copied === null) return;
    const timer = setTimeout(() => setCopied(null), copiedMs);
    return () => clearTimeout(timer);
  }, [copied]);

  // Terminal Cmd+F find bar state (with live refresh on output, reconnect, or Cmd+K clear).
  const [findOpen, setFindOpen] = useState(false);
  const [findQuery, setFindQuery] = useState("");
  const [findMatches, setFindMatches] = useState<TerminalFindMatch[]>([]);
  const [findIndex, setFindIndex] = useState(-1);
  const [findRevision, setFindRevision] = useState(0);
  const findInputRef = useRef<HTMLInputElement | null>(null);
  const findOpenRef = useRef(false);
  findOpenRef.current = findOpen;
  const lastSearchKeyRef = useRef("");
  const openTermFind = useCallback((): void => {
    setFindOpen(true);
    setFindRevision((rev) => rev + 1);
    requestAnimationFrame(() => {
      findInputRef.current?.focus();
      findInputRef.current?.select();
    });
  }, []);
  const openTermFindRef = useRef(openTermFind);
  openTermFindRef.current = openTermFind;

  const scrollToTerminalMatch = useCallback((match: TerminalFindMatch | undefined): void => {
    const term = live.current?.terminal;
    if (term === undefined || match === undefined) return;
    const bufferLength = term.buffer?.active?.length ?? term.rows;
    const bottomOffset = terminalScrollOffsetForMatch(match.lineIndex, bufferLength, term.rows);
    const maybeScrollToLine = (term as unknown as { scrollToLine?: (line: number) => void }).scrollToLine;
    if (typeof maybeScrollToLine === "function") {
      maybeScrollToLine.call(term, bottomOffset);
      return;
    }
    const currentBottomOffset = Math.max(0, Math.floor(term.getViewportY()));
    // scrollLines: positive scrolls down (decreases bottom offset), negative scrolls up (increases bottom offset).
    term.scrollLines(currentBottomOffset - bottomOffset);
  }, []);

  useEffect(() => {
    if (!findOpen) {
      lastSearchKeyRef.current = "";
      setFindMatches([]);
      setFindIndex(-1);
      return;
    }
    const term = live.current?.terminal;
    if (term === undefined || findQuery.trim() === "") {
      lastSearchKeyRef.current = "";
      setFindMatches([]);
      setFindIndex(-1);
      return;
    }
    const lines = readTerminalBufferLines(term.buffer.active);
    const nextMatches = searchTerminalLines(lines, findQuery);
    setFindMatches(nextMatches);
    const searchKey = `${findQuery.trim().toLowerCase()}`;
    const queryChanged = searchKey !== lastSearchKeyRef.current;
    lastSearchKeyRef.current = searchKey;
    if (nextMatches.length === 0) {
      setFindIndex(-1);
    } else if (queryChanged) {
      const startIndex = nextMatches.length - 1;
      setFindIndex(startIndex);
      scrollToTerminalMatch(nextMatches[startIndex]);
    } else {
      setFindIndex((current) => {
        if (current >= 0 && current < nextMatches.length) return current;
        const clamped = nextMatches.length - 1;
        scrollToTerminalMatch(nextMatches[clamped]);
        return clamped;
      });
    }
  }, [findOpen, findQuery, findRevision, scrollToTerminalMatch]);

  const stepTermFind = useCallback(
    (delta: 1 | -1): void => {
      if (findMatches.length === 0) return;
      setFindIndex((current) => {
        const next = stepMatchIndex(current, findMatches.length, delta);
        scrollToTerminalMatch(findMatches[next]);
        return next;
      });
    },
    [findMatches, scrollToTerminalMatch],
  );
  const closeTermFind = useCallback((): void => {
    setFindOpen(false);
    live.current?.terminal.focus();
  }, []);

  // Selected terminal text for the floating "Add to chat" button.
  const [selectedSnippet, setSelectedSnippet] = useState("");
  const refreshSelection = useCallback((): void => {
    if (addToChatListener.current === undefined) {
      setSelectedSnippet("");
      return;
    }
    const text = live.current?.readSelection() ?? "";
    setSelectedSnippet(text.trim() === "" ? "" : text);
  }, []);
  const refreshSelectionRef = useRef(refreshSelection);
  refreshSelectionRef.current = refreshSelection;

  useEffect(() => {
    const frameElement = frame.current;
    const hostElement = host.current;
    if (frameElement === null || hostElement === null) return;
    let disposed = false;
    let terminal: Terminal | null = null;
    let fit: FitAddon | null = null;
    let observer: ResizeObserver | null = null;
    let unsubscribe: (() => void) | null = null;
    let detach: (() => void) | null = null;
    // What the terminal's open left listening, taken back after its dispose (terminal-core.ts).
    let closeTerminal: (() => void) | null = null;
    let selectionCopy: SelectionCopy | null = null;
    let closeMouse: (() => void) | null = null;
    const markCopied = (): void => setCopied((n) => (n ?? 0) + 1);
    // A program's OSC 52 write: honoured right after your own action here, while the tile is on show.
    const programCopy = new Osc52Clipboard({
      now: () => Date.now(),
      shown: () => document.visibilityState !== "hidden" && hostElement.isConnected && hostElement.getClientRects().length > 0,
      copy: (text) => window.herdrDesktop.copyText(text),
      copied: markCopied,
      note: (text) => noteListener.current?.(text),
    });
    const onAction = (): void => programCopy.action();
    for (const type of ["keydown", "mousedown"] as const) frameElement.addEventListener(type, onAction, { capture: true });
    const pending: Uint8Array[] = [];
    let screenTimer: ReturnType<typeof setTimeout> | null = null;
    let findRefreshTimer: ReturnType<typeof setTimeout> | null = null;
    const refreshFindSoon = (): void => {
      if (!findOpenRef.current || findRefreshTimer !== null) return;
      findRefreshTimer = setTimeout(() => {
        findRefreshTimer = null;
        if (!disposed && findOpenRef.current) setFindRevision((rev) => rev + 1);
      }, 120);
    };
    const screenSoon = (): void => {
      if (screenTimer !== null || screenListener.current === undefined) return;
      screenTimer = setTimeout(() => {
        screenTimer = null;
        if (terminal !== null && !disposed) screenListener.current?.(visibleText(terminal));
      }, screenReadDelayMs);
    };
    // Bytes that arrive before the engine is up are kept, in order.
    unsubscribe = port.subscribe((bytes) => {
      programCopy.bytes(bytes);
      if (terminal === null) pending.push(bytes);
      else {
        terminal.write(bytes);
        port.parsed?.(bytes.length);
        screenSoon();
        refreshFindSoon();
      }
    });

    const layout = (): void => {
      if (terminal === null || fit === null) return;
      const proposed = fit.proposeDimensions();
      if (proposed === undefined) return;
      const cols = Math.max(2, proposed.cols);
      const rows = Math.max(1, proposed.rows);
      if (cols !== terminal.cols || rows !== terminal.rows) terminal.resize(cols, rows);
      port.resize(cols, rows);
      sizeListener.current?.(cols, rows);
    };

    void (async () => {
      // Its own engine, never the window's shared one (terminal-core.ts).
      const [ghostty] = await Promise.all([newTerminalCore(), document.fonts.load(`${size.current}px "JetBrains Mono"`)]);
      if (disposed) return;
      terminal = new Terminal({
        ghostty,
        fontFamily: terminalFontFamily,
        fontSize: size.current,
        theme: darkPastel,
        cursorBlink: false,
        cursorStyle: "block",
        scrollback: 10_000,
        // The wheel moves the scrollback at once, by the trackpad's own pixels (terminal-input.ts).
        smoothScrollDuration: 0,
      });
      fit = new FitAddon();
      terminal.loadAddon(fit);
      closeTerminal = openTerminal(terminal, hostElement);
      terminal.onData((data) => port.input(data));
      const term = terminal;
      // Http and https URLs are links; ⌘-click opens one in the default browser (terminal-links.ts), with the pane's
      // machine, so another machine's localhost opens through a port forward. A program's OSC 8 links go the same way.
      const linkHost = port.hostId === undefined ? {} : { hostId: port.hostId };
      const bridge = window.herdrDesktop;
      const urls = terminalLinkProvider(() => ghosttyLinkBuffer(term), (url) => void openLink(url, { ...linkHost, source: "terminal" }));
      const fileLinks = terminalFileLinkProvider(
        () => ghosttyLinkBuffer(term),
        (match) => {
          bridge.copyText(match.text);
          markCopied();
          noteListener.current?.(`Copied file location: ${match.text}`);
        },
      );
      replaceUrlProvider(term, urls, (provider) => provider instanceof UrlRegexProvider);
      if (typeof term.registerLinkProvider === "function") term.registerLinkProvider(fileLinks as never);
      routeOsc8Links(term, (provider) => provider instanceof OSC8LinkProvider, (url) => void openLink(url, { ...linkHost, source: "osc8" }));
      const canvas = term.renderer?.getCanvas();
      // Copy on select, by Ghostty's rules, in place of ghostty-web's own copy (terminal-copy.ts).
      selectionCopy =
        term.wasmTerm === undefined || canvas === undefined
          ? null
          : installSelectionCopy({
              selection: (term as unknown as { selectionManager?: unknown }).selectionManager,
              grid: term.wasmTerm,
              canvas,
              copy: (text) => bridge.copyText(text),
              copied: markCopied,
              note: (text) => noteListener.current?.(text),
            });
      const readSelection = (): string => (selectionCopy === null ? term.getSelection() : selectionCopy.text());
      const input = new TerminalInput(surfaceOf(term, hostElement, selectionCopy, () => agyNow.current), {
        send: (data) => port.input(data),
        copy: (text) => {
          bridge.copyText(text);
          markCopied();
        },
        note: (text) => noteListener.current?.(text),
        upload: (data, extension) =>
          port.upload === undefined ? Promise.reject(new Error("Uploads are not available for this machine.")) : port.upload(data, extension),
        clipboardFiles: () => bridge.clipboardFiles?.() ?? Promise.resolve(noClipboardFiles),
        prepareImage,
        clear: () => {
          clearTerminalLocally(term);
          setSelectedSnippet("");
          setFindMatches([]);
          setFindIndex(-1);
          if (findOpenRef.current) setFindRevision((rev) => rev + 1);
        },
        openFind: () => openTermFindRef.current(),
      });
      // A click, and a drag handed over with Option, to a program that asked for the mouse; ghostty-web's selection
      // keeps the rest, a drag held back from it included.
      if (canvas !== undefined) {
        const mouseSurface = mouseSurfaceOf(term, canvas);
        const close = installTerminalMouse({
          reports: new MouseReports(mouseSurface, (data) => port.input(data)),
          frame: frameElement,
          canvas,
          document,
          // Close Window on the Mac hides the window and keeps this terminal attached: its blur, and the page
          // hidden (what SplitView's drag also ends on), finish a press the program holds; the listeners stay. (A
          // stand-in window with no events, as some tests give, has nothing to finish on.)
          window: typeof window.addEventListener === "function" ? window : undefined,
          isHidden: () => document.visibilityState === "hidden",
          hasKeyboard: () => {
            const active = document.activeElement ?? null;
            return (typeof document.hasFocus !== "function" || document.hasFocus()) && active !== null && hostElement.contains(active);
          },
          focus: () => term.focus(),
          onLink: (event) => {
            if (!isTerminalLinkActivation(event)) return false;
            const point = mouseSurface.pointAt(event);
            // The row ghostty-web's own click asks its link providers about (its handleClick), so what is a link
            // here is what that click opens.
            const y = (term.wasmTerm?.getScrollbackLength() ?? 0) - Math.max(0, Math.floor(term.getViewportY())) + point.row - 1;
            // A program's own hyperlink (OSC 8), which ghostty-web's provider opens, or a web address.
            if ((term.buffer.active.getLine(y)?.getCell(point.col - 1)?.getHyperlinkId() ?? 0) > 0) return true;
            return hasLinkAt(urls, point.col - 1, y) || hasLinkAt(fileLinks, point.col - 1, y);
          },
          // The release of a press the program took is your own action: its copy (OSC 52) as the drag ends is honoured.
          released: () => programCopy.action(),
          // A held-back drag that left its cell: the app's own selection, copied as it ends (terminal-copy.ts).
          selection: selectionCopy ?? undefined,
        });
        // The view going away (a tab switch, the drawer hidden, the tile or the port replaced) finishes a press the
        // program holds: when the port is disposed, before it closes, whichever of the two goes first.
        const unhook = port.beforeDispose?.(close);
        closeMouse = () => {
          unhook?.();
          close();
        };
      }
      term.attachCustomWheelEventHandler((event) => input.wheel(event));
      term.attachCustomKeyEventHandler((event) => input.key(event));
      // Before ghostty-web's own two paste handlers (its box and the hidden textarea, which would both
      // type it): text typed safely and once, files uploaded. The host may be the target itself, so no
      // other listener on it runs either.
      const onPaste = (event: ClipboardEvent): void => {
        if (input.paste(event)) event.stopImmediatePropagation();
      };
      const onDragOver = (event: DragEvent): void => {
        if (event.dataTransfer !== null && Array.from(event.dataTransfer.types).includes("Files")) {
          event.preventDefault();
          event.dataTransfer.dropEffect = "copy";
        }
      };
      const onDrop = (event: DragEvent): void => {
        if (input.drop(event)) term.focus();
      };
      const onPointerCheckSelection = (): void => {
        requestAnimationFrame(() => refreshSelectionRef.current());
      };
      const onKeyUp = (event: KeyboardEvent): void => {
        if (event.key === "Enter") input.releaseHeldEnter();
      };
      const onWindowBlur = (): void => {
        input.releaseHeldEnter();
      };
      hostElement.addEventListener("paste", onPaste, { capture: true });
      frameElement.addEventListener("dragover", onDragOver);
      frameElement.addEventListener("drop", onDrop);
      frameElement.addEventListener("mouseup", onPointerCheckSelection);
      frameElement.addEventListener("keyup", onKeyUp, { capture: true });
      const hasWindowEvents = typeof window.addEventListener === "function";
      if (hasWindowEvents) window.addEventListener("blur", onWindowBlur);
      detach = () => {
        hostElement.removeEventListener("paste", onPaste, { capture: true });
        frameElement.removeEventListener("dragover", onDragOver);
        frameElement.removeEventListener("drop", onDrop);
        frameElement.removeEventListener("mouseup", onPointerCheckSelection);
        frameElement.removeEventListener("keyup", onKeyUp, { capture: true });
        if (hasWindowEvents) window.removeEventListener("blur", onWindowBlur);
      };
      for (const bytes of pending.splice(0)) {
        terminal.write(bytes);
        port.parsed?.(bytes.length);
      }
      screenSoon();
      layout();
      live.current = { terminal, layout, readSelection, suppressHeldEnter: () => input.suppressHeldEnter() };
      if (findOpenRef.current) setFindRevision((rev) => rev + 1);
      observer = new ResizeObserver(() => requestAnimationFrame(layout));
      observer.observe(frameElement);
      observer.observe(hostElement);
      if (wantsFocus.current) terminal.focus();
    })();

    return () => {
      disposed = true;
      if (screenTimer !== null) clearTimeout(screenTimer);
      if (findRefreshTimer !== null) clearTimeout(findRefreshTimer);
      live.current = null;
      observer?.disconnect();
      detach?.();
      closeMouse?.();
      selectionCopy?.dispose();
      for (const type of ["keydown", "mousedown"] as const) frameElement.removeEventListener(type, onAction, { capture: true });
      unsubscribe?.();
      terminal?.dispose();
      closeTerminal?.();
      hostElement.replaceChildren();
    };
    // The terminal's lifetime follows its port alone: a change of focus keeps
    // the same screen and scrollback.
  }, [port]);

  // Focus is its own effect: a tile clicked takes the keyboard on the terminal
  // it already has. Before the terminal is up, `wantsFocus` carries the ask.
  useEffect(() => {
    if (autoFocus) live.current?.terminal.focus();
  }, [autoFocus]);

  // ⌘+ / ⌘- / ⌘0: the new size, then the grid that fits it, passed on to the PTY.
  useEffect(() => {
    const current = live.current;
    if (current === null || current.terminal.options.fontSize === fontSize) return;
    current.terminal.options.fontSize = fontSize;
    requestAnimationFrame(current.layout);
  }, [fontSize]);

  useEffect(() => {
    if (focusSignal > 0) live.current?.terminal.focus();
  }, [focusSignal]);

  // Refit the terminal grid whenever the review bar appears or dismisses inside a fixed drawer frame.
  const hasReview = review !== undefined;
  useEffect(() => {
    let cancelled = false;
    requestAnimationFrame(() => {
      if (!cancelled) live.current?.layout();
    });
    return () => {
      cancelled = true;
    };
  }, [hasReview]);

  return (
    <div className="term-frame" ref={frame}>
      <div className="term-host" ref={host} />
      {review && <ReviewCommand review={review} paste={line => {
        const current = live.current;
        const terminal = current?.terminal;
        if (current === null || !safePasteLine(line) || !terminal?.hasBracketedPaste() || terminal.buffer.active.type === "alternate" || terminal.hasMouseTracking()) {
          onNote?.("Wait for a shell prompt with bracketed paste enabled.");
          return;
        }
        current.suppressHeldEnter();
        port.input(bracketed(line));
        review.dismiss();
        terminal.focus();
      }} />}
      <FindBar
        open={findOpen}
        query={findQuery}
        matchCount={findMatches.length}
        currentIndex={findIndex}
        placeholder="Find in terminal..."
        ariaLabel="Find in terminal"
        inputRef={findInputRef}
        onQuery={setFindQuery}
        onNext={() => stepTermFind(1)}
        onPrev={() => stepTermFind(-1)}
        onClose={closeTermFind}
      />
      {onAddToChat !== undefined && selectedSnippet !== "" ? (
        <button
          type="button"
          className="qol-term-add-chat"
          data-term-add-chat=""
          title="Insert selected terminal text into chat composer"
          onClick={() => {
            const text = selectedSnippet;
            setSelectedSnippet("");
            live.current?.terminal.clearSelection?.();
            onAddToChat(text);
          }}
        >
          Add to chat
        </button>
      ) : null}
      {copied === null ? null : (
        <div className="term-copied" role="status">
          Copied
        </div>
      )}
    </div>
  );
}
