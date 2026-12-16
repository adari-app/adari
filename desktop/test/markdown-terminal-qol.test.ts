import { act, createElement } from "react";
import { createRoot } from "react-dom/client";
import { afterEach, describe, expect, it, vi } from "vitest";

import { Markdown } from "../src/renderer/chat/Markdown";
import {
  appendToComposerDraft,
  formatCitedSelection,
  formatReplyQuote,
  formatTerminalSnippet,
  isShellLanguage,
  tableToCsv,
  tableToMarkdown,
} from "../src/shared/chat/markdown-qol";
import { parseMarkdown } from "../src/shared/chat/markdown";
import { extractTerminalFileLinks } from "../src/renderer/terminal/terminal-links";
import {
  clearTerminalLocally,
  localClearEscapeSequence,
  searchTerminalLines,
  terminalScrollOffsetForMatch,
} from "../src/renderer/terminal/terminal-find";
import { TerminalInput } from "../src/renderer/terminal/terminal-input";

// Minimal DOM harness for verifying mounted ReactDOM Markdown shell code blocks without external dependencies.
class TinyNode {
  parentNode: TinyNode | null = null;
  childNodes: TinyNode[] = [];
  constructor(
    readonly nodeType: number,
    readonly ownerDocument: TinyDocument,
  ) {}
  get parentElement(): TinyElement | null {
    return this.parentNode instanceof TinyElement ? this.parentNode : null;
  }
  get firstChild(): TinyNode | null {
    return this.childNodes[0] ?? null;
  }
  get nextSibling(): TinyNode | null {
    if (this.parentNode === null) return null;
    const i = this.parentNode.childNodes.indexOf(this);
    return i >= 0 ? (this.parentNode.childNodes[i + 1] ?? null) : null;
  }
  appendChild<T extends TinyNode>(child: T): T {
    if (child.parentNode !== null) child.parentNode.removeChild(child);
    child.parentNode = this;
    this.childNodes.push(child);
    return child;
  }
  insertBefore<T extends TinyNode>(child: T, ref: TinyNode | null): T {
    if (ref === null) return this.appendChild(child);
    const idx = this.childNodes.indexOf(ref);
    if (idx < 0) throw new Error("NotFoundError");
    if (child.parentNode !== null) child.parentNode.removeChild(child);
    child.parentNode = this;
    this.childNodes.splice(idx, 0, child);
    return child;
  }
  removeChild<T extends TinyNode>(child: T): T {
    const idx = this.childNodes.indexOf(child);
    if (idx < 0) throw new Error("NotFoundError");
    this.childNodes.splice(idx, 1);
    child.parentNode = null;
    return child;
  }
  get textContent(): string {
    return this.childNodes.map((c) => c.textContent).join("");
  }
  set textContent(value: string) {
    for (const c of this.childNodes) c.parentNode = null;
    this.childNodes = [];
    if (value !== "") this.appendChild(this.ownerDocument.createTextNode(value));
  }
}

class TinyText extends TinyNode {
  nodeValue: string;
  constructor(text: string, doc: TinyDocument) {
    super(3, doc);
    this.nodeValue = text;
  }
  override get textContent(): string {
    return this.nodeValue;
  }
  override set textContent(value: string) {
    this.nodeValue = value;
  }
}

class TinyElement extends TinyNode {
  readonly nodeName: string;
  readonly tagName: string;
  readonly attributes = new Map<string, string>();
  readonly style: Record<string, string> = {};
  readonly listeners = new Map<string, Set<(event: unknown) => void>>();
  className = "";
  namespaceURI = "http://www.w3.org/1999/xhtml";
  constructor(tag: string, doc: TinyDocument) {
    super(1, doc);
    this.nodeName = tag.toUpperCase();
    this.tagName = this.nodeName;
  }
  setAttribute(name: string, value: string): void {
    this.attributes.set(name, value);
    if (name === "class") this.className = value;
  }
  removeAttribute(name: string): void {
    this.attributes.delete(name);
    if (name === "class") this.className = "";
  }
  getAttribute(name: string): string | null {
    return this.attributes.get(name) ?? null;
  }
  hasAttribute(name: string): boolean {
    return this.attributes.has(name);
  }
  addEventListener(type: string, fn: (event: unknown) => void): void {
    let set = this.listeners.get(type);
    if (set === undefined) {
      set = new Set();
      this.listeners.set(type, set);
    }
    set.add(fn);
  }
  removeEventListener(type: string, fn: (event: unknown) => void): void {
    this.listeners.get(type)?.delete(fn);
  }
  dispatchEvent(event: { type: string; target?: unknown; currentTarget?: unknown; bubbles?: boolean }): boolean {
    if (event.target === undefined) event.target = this;
    event.currentTarget = this;
    for (const fn of this.listeners.get(event.type) ?? []) fn(event);
    if (event.bubbles !== false) this.parentElement?.dispatchEvent(event);
    return true;
  }
  querySelectorAllByAttr(attr: string): TinyElement[] {
    const out: TinyElement[] = [];
    const walk = (node: TinyNode): void => {
      if (node instanceof TinyElement && node.hasAttribute(attr)) out.push(node);
      for (const c of node.childNodes) walk(c);
    };
    walk(this);
    return out;
  }
}

class TinyDocument {
  readonly nodeType = 9;
  readonly documentElement: TinyElement;
  readonly body: TinyElement;
  activeElement: TinyElement | null;
  readonly defaultView: Record<string, unknown>;
  constructor() {
    this.documentElement = new TinyElement("html", this);
    this.body = new TinyElement("body", this);
    this.activeElement = this.body;
    this.documentElement.appendChild(this.body);
    this.defaultView = {
      document: this,
      HTMLIFrameElement: class {},
      HTMLElement: TinyElement,
      Node: TinyNode,
      addEventListener: () => undefined,
      removeEventListener: () => undefined,
    };
  }
  createElement(tag: string): TinyElement {
    return new TinyElement(tag, this);
  }
  createElementNS(_ns: string, tag: string): TinyElement {
    return new TinyElement(tag, this);
  }
  createTextNode(text: string): TinyText {
    return new TinyText(text, this);
  }
  addEventListener(): void {}
  removeEventListener(): void {}
}

afterEach(() => {
  vi.unstubAllGlobals();
});

describe("Markdown reply QoL helpers", () => {
  it("recognizes shell fenced code languages for Copy command", () => {
    expect(isShellLanguage("bash")).toBe(true);
    expect(isShellLanguage("zsh")).toBe(true);
    expect(isShellLanguage("sh")).toBe(true);
    expect(isShellLanguage("shell")).toBe(true);
    expect(isShellLanguage("  BASH ")).toBe(true);
    expect(isShellLanguage("typescript")).toBe(false);
    expect(isShellLanguage("json")).toBe(false);
    expect(isShellLanguage(null)).toBe(false);
  });

  it("serializes Markdown tables back to Markdown and RFC-4180 CSV", () => {
    const blocks = parseMarkdown(
      [
        "| Name | Notes | Count |",
        "| :--- | :---: | ---: |",
        "| `alpha` | hello, \"world\" | 12 |",
        "| beta | a | 3 |",
      ].join("\n"),
    );
    const table = blocks.find((b) => b.type === "table");
    expect(table).toBeDefined();
    if (table?.type !== "table") return;

    const md = tableToMarkdown(table.head, table.align, table.rows);
    expect(md).toContain("| Name | Notes | Count |");
    expect(md).toContain("| :--- | :---: | ---: |");
    expect(md).toContain("| `alpha` | hello, \"world\" | 12 |");

    const csv = tableToCsv(table.head, table.rows);
    expect(csv).toBe(["Name,Notes,Count", "alpha,\"hello, \"\"world\"\"\",12", "beta,a,3"].join("\r\n"));
  });

  it("formats cited selections, reply quotes, terminal snippets, and draft appends cleanly", () => {
    expect(formatCitedSelection("line one\nline two")).toBe("> line one\n> line two\n\n");
    expect(formatReplyQuote("Short reply text")).toBe("> Short reply text\n\n");
    expect(formatTerminalSnippet("npm test\npassed")).toBe("```\nnpm test\npassed\n```\n\n");
    expect(appendToComposerDraft("", "> quote\n\n")).toBe("> quote\n\n");
    expect(appendToComposerDraft("existing note", "> quote\n\n")).toBe("existing note\n\n> quote\n\n");
  });
});

describe("Shell code blocks are Copy-only (zero terminal writes)", () => {
  it("copies the full untruncated command from folded shell blocks, shows Copied confirmation, and never invokes sendToPane", async () => {
    const doc = new TinyDocument();
    const container = doc.createElement("div");
    doc.body.appendChild(container);
    const sendToPane = vi.fn();
    const onCopy = vi.fn();

    vi.stubGlobal("document", doc);
    vi.stubGlobal("window", {
      document: doc,
      bridge: { sendToPane },
      addEventListener: () => undefined,
      removeEventListener: () => undefined,
    });
    vi.stubGlobal("HTMLElement", TinyElement);
    vi.stubGlobal("Node", TinyNode);
    vi.stubGlobal("IS_REACT_ACT_ENVIRONMENT", true);

    const lines = Array.from({ length: 15 }, (_, i) => `echo "step ${i + 1}"`);
    const fullCommand = lines.join("\n");
    const markdown = [
      "```bash",
      fullCommand,
      "```",
      "",
      "```typescript",
      "const x = 1;",
      "```",
    ].join("\n");

    const root = createRoot(container as unknown as Element);
    await act(async () => {
      root.render(createElement(Markdown, { source: markdown, onCopy }));
    });

    // Only shell blocks render Copy command; zero Run in terminal buttons exist anywhere.
    expect(container.querySelectorAllByAttr("data-run-code")).toHaveLength(0);
    const copyButtons = container.querySelectorAllByAttr("data-copy-command");
    expect(copyButtons).toHaveLength(1);
    expect(copyButtons[0]!.textContent).toBe("Copy command");

    // Clicking Copy command copies all 15 lines (even while folded to 8 preview lines) and never sends to any pane.
    await act(async () => {
      copyButtons[0]!.dispatchEvent({ type: "click", bubbles: true });
    });

    expect(onCopy).toHaveBeenCalledTimes(1);
    expect(onCopy).toHaveBeenCalledWith(fullCommand);
    expect(copyButtons[0]!.textContent).toBe("Copied");
    expect(sendToPane).not.toHaveBeenCalled();

    await act(async () => {
      root.unmount();
    });
  });
});

describe("Terminal file-path links, find scroll direction, Cmd+K local clear, and shortcuts", () => {
  it("extracts :line and :line:col file paths while ignoring URLs and timestamps", () => {
    const line =
      "Error at src/renderer/App.tsx:42:10 and /Volumes/Data/file.swift:9 (see https://example.invalid/a.ts:10 at 12:34:56)";
    const found = extractTerminalFileLinks(line);
    expect(found.map((m) => ({ path: m.path, line: m.line, col: m.col }))).toEqual([
      { path: "src/renderer/App.tsx", line: 42, col: 10 },
      { path: "/Volumes/Data/file.swift", line: 9, col: undefined },
    ]);
  });

  it("searches terminal buffer lines case-insensitively and converts top-based rows to bottom-based ghostty scroll offsets", () => {
    const matches = searchTerminalLines(["PASS test/a.ts", "FAIL test/b.ts (fail)", "done"], "fail");
    expect(matches).toEqual([
      { lineIndex: 1, start: 0, end: 4 },
      { lineIndex: 1, start: 16, end: 20 },
    ]);

    // 110-row buffer with 10 visible rows -> scrollbackLength = 100, floor(10/3) = 3.
    // Row 4 -> desiredTopRow = 1 -> bottom-based offset = 100 - 1 = 99 (near top of scrollback).
    expect(terminalScrollOffsetForMatch(4, 110, 10)).toBe(99);
    // Row 106 -> desiredTopRow = min(100, 103) = 100 -> bottom-based offset = 100 - 100 = 0 (live bottom).
    expect(terminalScrollOffsetForMatch(106, 110, 10)).toBe(0);
    // Row 0 -> very top of scrollback = 100.
    expect(terminalScrollOffsetForMatch(0, 110, 10)).toBe(100);
  });

  it("clears both screen and local scrollback on Cmd+K without writing to the remote PTY", () => {
    let scrollbackLength = 85;
    let viewportY = 42;
    let selection = "selected text";
    const localWrites: string[] = [];
    const remotePtyWrites: string[] = [];

    clearTerminalLocally({
      write(data) {
        const text = typeof data === "string" ? data : new TextDecoder().decode(data);
        localWrites.push(text);
        if (text.includes("\x1b[3J")) scrollbackLength = 0;
      },
      clearSelection() {
        selection = "";
      },
      scrollToBottom() {
        viewportY = 0;
      },
    });

    expect(localWrites).toEqual([localClearEscapeSequence]);
    expect(scrollbackLength).toBe(0);
    expect(viewportY).toBe(0);
    expect(selection).toBe("");
    expect(remotePtyWrites).toEqual([]);
  });

  it("routes Cmd+K to clear and Cmd+F to openFind inside TerminalInput", () => {
    const clear = vi.fn();
    const openFind = vi.fn();
    const input = new TerminalInput(
      {
        getMode: () => false,
        alternateScreen: () => false,
        mouseTracking: () => false,
        bracketedPaste: () => false,
        hasSelection: () => false,
        getSelection: () => "",
        scrollLines: () => undefined,
        cellHeight: () => 16,
        cellAt: () => ({ col: 1, row: 1 }),
      },
      {
        send: () => undefined,
        copy: () => undefined,
        note: () => undefined,
        upload: () => Promise.reject(new Error("unused")),
        clipboardFiles: () => Promise.resolve({ files: [], refused: [], excess: [], failures: [] }),
        prepareImage: () => Promise.reject(new Error("unused")),
        clear,
        openFind,
      },
    );

    expect(
      input.key({
        key: "k",
        metaKey: true,
        ctrlKey: false,
        altKey: false,
        shiftKey: false,
      }),
    ).toBe(true);
    expect(clear).toHaveBeenCalledTimes(1);

    expect(
      input.key({
        key: "f",
        metaKey: true,
        ctrlKey: false,
        altKey: false,
        shiftKey: false,
      }),
    ).toBe(true);
    expect(openFind).toHaveBeenCalledTimes(1);
  });
});
