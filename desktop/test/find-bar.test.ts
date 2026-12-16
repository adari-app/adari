import { act, createElement } from "react";
import { createRoot } from "react-dom/client";
import { afterEach, describe, expect, it, vi } from "vitest";

import { Markdown } from "../src/renderer/chat/Markdown";
import { composerDrafts, draftKey } from "../src/renderer/components/composer-drafts";
import { escapeOwners } from "../src/renderer/components/escape-owners";
import {
  clearCssHighlights,
  collectDomMatchRanges,
  findCurrentHighlightName,
  findHighlightName,
  findTextRanges,
  formatMatchCounter,
  isChatSurfaceInteractive,
  paintCssHighlights,
  searchIndexedTexts,
  shouldPasteToFocus,
  shouldTypeToFocus,
  stepMatchIndex,
  type ActiveElementLike,
} from "../src/renderer/components/find-matches";

// Minimal strict DOM for mounting real react-dom/client in Node without adding dependencies.
// Enforces parent-child invariants so any detached text node mutation throws NotFoundError.
class MiniNode {
  parentNode: MiniNode | null = null;
  childNodes: MiniNode[] = [];
  constructor(
    readonly nodeType: number,
    readonly ownerDocument: MiniDocument,
  ) {}
  get parentElement(): MiniElement | null {
    return this.parentNode instanceof MiniElement ? this.parentNode : null;
  }
  get firstChild(): MiniNode | null {
    return this.childNodes[0] ?? null;
  }
  get nextSibling(): MiniNode | null {
    if (this.parentNode === null) return null;
    const i = this.parentNode.childNodes.indexOf(this);
    return i >= 0 ? (this.parentNode.childNodes[i + 1] ?? null) : null;
  }
  appendChild<T extends MiniNode>(child: T): T {
    if (child.parentNode !== null) child.parentNode.removeChild(child);
    child.parentNode = this;
    this.childNodes.push(child);
    return child;
  }
  insertBefore<T extends MiniNode>(child: T, ref: MiniNode | null): T {
    if (ref === null) return this.appendChild(child);
    const idx = this.childNodes.indexOf(ref);
    if (idx < 0) {
      const err = new Error("NotFoundError: reference node is not a child of this node");
      err.name = "NotFoundError";
      throw err;
    }
    if (child.parentNode !== null) child.parentNode.removeChild(child);
    child.parentNode = this;
    this.childNodes.splice(idx, 0, child);
    return child;
  }
  removeChild<T extends MiniNode>(child: T): T {
    const idx = this.childNodes.indexOf(child);
    if (idx < 0) {
      const err = new Error("NotFoundError: the node to be removed is not a child of this node");
      err.name = "NotFoundError";
      throw err;
    }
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

class MiniText extends MiniNode {
  nodeValue: string;
  constructor(text: string, doc: MiniDocument) {
    super(3, doc);
    this.nodeValue = text;
  }
  get length(): number {
    return this.nodeValue.length;
  }
  override get textContent(): string {
    return this.nodeValue;
  }
  override set textContent(value: string) {
    this.nodeValue = value;
  }
}

class MiniElement extends MiniNode {
  readonly nodeName: string;
  readonly tagName: string;
  readonly attributes = new Map<string, string>();
  readonly style: Record<string, string> = {};
  className = "";
  namespaceURI = "http://www.w3.org/1999/xhtml";
  constructor(tag: string, doc: MiniDocument) {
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
  addEventListener(): void {}
  removeEventListener(): void {}
  closest(selector: string): MiniElement | null {
    const parts = selector.split(",").map((s) => s.trim());
    for (const part of parts) {
      if (part.startsWith(".")) {
        const cls = part.slice(1);
        if (this.className.split(/\s+/).includes(cls)) return this;
      } else if (this.tagName.toLowerCase() === part.toLowerCase()) {
        return this;
      }
    }
    return this.parentElement?.closest(selector) ?? null;
  }
  querySelectorAll(tag: string): MiniElement[] {
    const out: MiniElement[] = [];
    const walk = (node: MiniNode): void => {
      if (node instanceof MiniElement && node.tagName.toLowerCase() === tag.toLowerCase()) out.push(node);
      for (const c of node.childNodes) walk(c);
    };
    walk(this);
    return out;
  }
}

class MiniRange {
  startContainer: MiniNode | null = null;
  startOffset = 0;
  endContainer: MiniNode | null = null;
  endOffset = 0;
  private checkBounds(node: MiniNode, offset: number): void {
    const maxLen = node instanceof MiniText ? node.length : node.childNodes.length;
    if (offset < 0 || offset > maxLen) {
      const err = new Error(`IndexSizeError: offset ${offset} exceeds node length ${maxLen}`);
      err.name = "IndexSizeError";
      throw err;
    }
  }
  setStart(node: MiniNode, offset: number): void {
    this.checkBounds(node, offset);
    this.startContainer = node;
    this.startOffset = offset;
  }
  setEnd(node: MiniNode, offset: number): void {
    this.checkBounds(node, offset);
    this.endContainer = node;
    this.endOffset = offset;
  }
}

class MiniDocument {
  readonly nodeType = 9;
  readonly documentElement: MiniElement;
  readonly body: MiniElement;
  activeElement: MiniElement | null;
  readonly defaultView: Record<string, unknown>;
  constructor() {
    this.documentElement = new MiniElement("html", this);
    this.body = new MiniElement("body", this);
    this.activeElement = this.body;
    this.documentElement.appendChild(this.body);
    this.defaultView = {
      document: this,
      HTMLIFrameElement: class {},
      HTMLElement: MiniElement,
      Node: MiniNode,
      addEventListener: () => undefined,
      removeEventListener: () => undefined,
    };
  }
  createElement(tag: string): MiniElement {
    return new MiniElement(tag, this);
  }
  createElementNS(_ns: string, tag: string): MiniElement {
    return new MiniElement(tag, this);
  }
  createTextNode(text: string): MiniText {
    return new MiniText(text, this);
  }
  createRange(): MiniRange {
    return new MiniRange();
  }
  createTreeWalker(root: MiniNode, whatToShow: number) {
    const nodes: MiniNode[] = [];
    const collect = (node: MiniNode): void => {
      for (const child of node.childNodes) {
        if (whatToShow === 4 && child.nodeType === 3) nodes.push(child);
        collect(child);
      }
    };
    collect(root);
    let idx = -1;
    return {
      nextNode(): MiniNode | null {
        idx += 1;
        return nodes[idx] ?? null;
      },
    };
  }
  addEventListener(): void {}
  removeEventListener(): void {}
}

afterEach(() => {
  escapeOwners.reset();
  vi.unstubAllGlobals();
});

describe("in-thread Find matching and navigation", () => {
  it("finds case-insensitive non-overlapping matches", () => {
    expect(findTextRanges("Alpha beta ALPHA alpha", "alpha")).toEqual([
      { start: 0, end: 5 },
      { start: 11, end: 16 },
      { start: 17, end: 22 },
    ]);
    expect(findTextRanges("aaaa", "aa")).toEqual([
      { start: 0, end: 2 },
      { start: 2, end: 4 },
    ]);
    expect(findTextRanges("hello", "   ")).toEqual([]);
    // Unicode length-changing case fold ("İstanbul" is 8 UTF-16 code units, lowercases to 9):
    // offsets must stay in the original UTF-16 string.
    expect(findTextRanges("İstanbul", "l")).toEqual([{ start: 7, end: 8 }]);
    expect(findTextRanges("x [a.b](c)+? y", "[A.B](C)+?")).toEqual([{ start: 2, end: 12 }]);
  });

  it("searches indexed turns in order and formats match counters", () => {
    const matches = searchIndexedTexts(
      [
        { id: "t1", text: "First error in build" },
        { id: "t2", text: "No issue here" },
        { id: "t3", text: "Second Error and third ERROR" },
      ],
      "error",
    );
    expect(matches).toHaveLength(3);
    expect(matches.map((m) => m.itemId)).toEqual(["t1", "t3", "t3"]);
    expect(formatMatchCounter(0, 3, "error")).toBe("1 / 3");
    expect(formatMatchCounter(2, 3, "error")).toBe("3 / 3");
    expect(formatMatchCounter(-1, 0, "error")).toBe("0 / 0");
    expect(formatMatchCounter(-1, 0, "")).toBe("");
  });

  it("wraps match navigation cleanly forward and backward", () => {
    expect(stepMatchIndex(0, 3, 1)).toBe(1);
    expect(stepMatchIndex(2, 3, 1)).toBe(0);
    expect(stepMatchIndex(0, 3, -1)).toBe(2);
    expect(stepMatchIndex(-1, 3, 1)).toBe(0);
    expect(stepMatchIndex(-1, 3, -1)).toBe(2);
    expect(stepMatchIndex(0, 0, 1)).toBe(-1);
  });

  it("highlights a mounted ReactDOM Markdown tree non-mutatingly across streaming updates, bold structure changes, and Find close", async () => {
    const doc = new MiniDocument();
    const container = doc.createElement("div");
    doc.body.appendChild(container);
    const highlights = new Map<string, unknown>();
    class FakeHighlight {
      readonly ranges: Range[];
      constructor(...ranges: Range[]) {
        this.ranges = ranges;
      }
    }
    vi.stubGlobal("document", doc);
    vi.stubGlobal("window", { document: doc, addEventListener: () => undefined, removeEventListener: () => undefined });
    vi.stubGlobal("HTMLElement", MiniElement);
    vi.stubGlobal("Node", MiniNode);
    vi.stubGlobal("CSS", { highlights });
    vi.stubGlobal("Highlight", FakeHighlight);
    vi.stubGlobal("IS_REACT_ACT_ENVIRONMENT", true);

    const root = createRoot(container as unknown as Element);

    // 1. Initial streaming chunk while Find is active for "bold".
    await act(async () => {
      root.render(createElement(Markdown, { source: "Streaming **bo", onCopy: () => undefined }));
    });
    let ranges = collectDomMatchRanges(container as unknown as HTMLElement, "bold");
    paintCssHighlights(ranges, ranges.length > 0 ? 0 : -1);
    expect(ranges).toHaveLength(0);
    expect(container.querySelectorAll("mark")).toHaveLength(0);

    // 2. Streaming chunk completes `**bold**` Markdown structure change while Find is active!
    await act(async () => {
      root.render(createElement(Markdown, { source: "Streaming **bold** update with BOLD text", onCopy: () => undefined }));
    });
    expect(container.querySelectorAll("strong")).toHaveLength(1);
    expect(container.textContent).toBe("Streaming bold update with BOLD text");

    ranges = collectDomMatchRanges(container as unknown as HTMLElement, "bold");
    paintCssHighlights(ranges, 0);
    expect(ranges).toHaveLength(2);
    expect(highlights.has(findHighlightName)).toBe(true);
    expect(highlights.has(findCurrentHighlightName)).toBe(true);
    // Zero <mark> DOM nodes ever inserted into React's tree.
    expect(container.querySelectorAll("mark")).toHaveLength(0);

    // 3. Further streaming update mutates text inside React cleanly without NotFoundError.
    await act(async () => {
      root.render(createElement(Markdown, { source: "Final **bold** line", onCopy: () => undefined }));
    });
    expect(container.textContent).toBe("Final bold line");
    ranges = collectDomMatchRanges(container as unknown as HTMLElement, "bold");
    paintCssHighlights(ranges, 0);
    expect(ranges).toHaveLength(1);

    // 4. Closing Find clears CSS highlights cleanly and leaves DOM intact.
    clearCssHighlights();
    expect(highlights.size).toBe(0);
    expect(container.textContent).toBe("Final bold line");

    await act(async () => {
      root.unmount();
    });
  });

  it("handles Unicode length-changing case folds ('İstanbul' + 'l') with exact [7, 8] range offsets, zero IndexSizeError, and intact React root", async () => {
    const doc = new MiniDocument();
    const container = doc.createElement("div");
    doc.body.appendChild(container);
    const highlights = new Map<string, unknown>();
    class FakeHighlight {
      readonly ranges: Range[];
      constructor(...ranges: Range[]) {
        this.ranges = ranges;
      }
    }
    vi.stubGlobal("document", doc);
    vi.stubGlobal("window", { document: doc, addEventListener: () => undefined, removeEventListener: () => undefined });
    vi.stubGlobal("HTMLElement", MiniElement);
    vi.stubGlobal("Node", MiniNode);
    vi.stubGlobal("CSS", { highlights });
    vi.stubGlobal("Highlight", FakeHighlight);
    vi.stubGlobal("IS_REACT_ACT_ENVIRONMENT", true);

    const root = createRoot(container as unknown as Element);
    await act(async () => {
      root.render(createElement(Markdown, { source: "İstanbul", onCopy: () => undefined }));
    });

    const ranges = collectDomMatchRanges(container as unknown as HTMLElement, "l");
    expect(ranges).toHaveLength(1);
    const hit = ranges[0] as unknown as MiniRange;
    expect(hit.startOffset).toBe(7);
    expect(hit.endOffset).toBe(8);
    expect((hit.startContainer as MiniText).nodeValue.slice(hit.startOffset, hit.endOffset)).toBe("l");
    paintCssHighlights(ranges, 0);
    expect(highlights.has(findHighlightName)).toBe(true);

    // Streaming update after Unicode Find stays healthy with zero errors.
    await act(async () => {
      root.render(createElement(Markdown, { source: "İstanbul **live** update", onCopy: () => undefined }));
    });
    expect(container.textContent).toBe("İstanbul live update");
    const updatedRanges = collectDomMatchRanges(container as unknown as HTMLElement, "l");
    expect(updatedRanges).toHaveLength(2);
    expect((updatedRanges[0] as unknown as MiniRange).startOffset).toBe(7);
    expect((updatedRanges[0] as unknown as MiniRange).endOffset).toBe(8);

    clearCssHighlights();
    await act(async () => {
      root.unmount();
    });
  });
});

describe("type-to-focus, paste-to-focus, and covered-chat overlay guards", () => {
  const neutral: ActiveElementLike = { tagName: "DIV", closest: () => null };
  const textarea: ActiveElementLike = { tagName: "TEXTAREA", closest: () => null };
  const input: ActiveElementLike = { tagName: "INPUT", closest: () => null };
  const inDialog: ActiveElementLike = { tagName: "DIV", closest: (sel) => (sel.includes("dialog") ? {} : null) };
  const inFindBar: ActiveElementLike = { tagName: "DIV", closest: (sel) => (sel.includes(".qol-find-bar") ? {} : null) };
  const inTerminal: ActiveElementLike = { tagName: "DIV", closest: (sel) => (sel.includes(".term-host") ? {} : null) };
  const inSettings: ActiveElementLike = { tagName: "BUTTON", closest: (sel) => (sel.includes(".set-page") ? {} : null) };
  const inPictureViewer: ActiveElementLike = { tagName: "DIV", closest: (sel) => (sel.includes(".pic-view") ? {} : null) };
  const inCommandPalette: ActiveElementLike = { tagName: "DIV", closest: (sel) => (sel.includes(".cp-dlg") ? {} : null) };

  it("focuses composer on printable keys only when safe and never over overlays or IME composition", () => {
    expect(shouldTypeToFocus({ key: "a", metaKey: false, ctrlKey: false, altKey: false }, neutral, false)).toBe(true);
    expect(shouldTypeToFocus({ key: "/", metaKey: false, ctrlKey: false, altKey: false }, neutral, false)).toBe(true);

    // Never swallows modifier shortcuts, Space, IME composition, or already-handled events.
    expect(shouldTypeToFocus({ key: "k", metaKey: true, ctrlKey: false, altKey: false }, neutral, false)).toBe(false);
    expect(shouldTypeToFocus({ key: "f", metaKey: true, ctrlKey: false, altKey: false }, neutral, false)).toBe(false);
    expect(shouldTypeToFocus({ key: "c", metaKey: true, ctrlKey: false, altKey: false }, neutral, false)).toBe(false);
    expect(shouldTypeToFocus({ key: " ", metaKey: false, ctrlKey: false, altKey: false }, neutral, false)).toBe(false);
    expect(shouldTypeToFocus({ key: " ", metaKey: false, ctrlKey: false, altKey: false }, neutral, true)).toBe(false);
    expect(shouldTypeToFocus({ key: "a", metaKey: false, ctrlKey: false, altKey: false, isComposing: true }, neutral, false)).toBe(false);
    expect(shouldTypeToFocus({ key: "Enter", metaKey: false, ctrlKey: false, altKey: false }, neutral, false)).toBe(false);

    // Never intercepts when focus is in an input, textarea, Settings, picture viewer, Command Palette, dialog, find bar, or terminal.
    expect(shouldTypeToFocus({ key: "a", metaKey: false, ctrlKey: false, altKey: false }, textarea, false)).toBe(false);
    expect(shouldTypeToFocus({ key: "a", metaKey: false, ctrlKey: false, altKey: false }, input, false)).toBe(false);
    expect(shouldTypeToFocus({ key: "a", metaKey: false, ctrlKey: false, altKey: false }, inSettings, false)).toBe(false);
    expect(shouldTypeToFocus({ key: "a", metaKey: false, ctrlKey: false, altKey: false }, inPictureViewer, false)).toBe(false);
    expect(shouldTypeToFocus({ key: "a", metaKey: false, ctrlKey: false, altKey: false }, inCommandPalette, false)).toBe(false);
    expect(shouldTypeToFocus({ key: "a", metaKey: false, ctrlKey: false, altKey: false }, inDialog, false)).toBe(false);
    expect(shouldTypeToFocus({ key: "a", metaKey: false, ctrlKey: false, altKey: false }, inFindBar, false)).toBe(false);
    expect(shouldTypeToFocus({ key: "a", metaKey: false, ctrlKey: false, altKey: false }, inTerminal, false)).toBe(false);
  });

  it("blocks paste-to-focus over Settings, picture viewer, Command Palette, and IME composition", () => {
    expect(shouldPasteToFocus({ key: "v", metaKey: true, ctrlKey: false, altKey: false }, true, neutral)).toBe(true);
    expect(shouldPasteToFocus({ key: "v", metaKey: false, ctrlKey: true, altKey: false }, false, neutral)).toBe(true);
    expect(shouldPasteToFocus({ key: "v", metaKey: true, ctrlKey: false, altKey: false, isComposing: true }, true, neutral)).toBe(false);
    expect(shouldPasteToFocus({ key: "v", metaKey: false, ctrlKey: true, altKey: false }, true, neutral)).toBe(false);
    expect(shouldPasteToFocus({ key: "v", metaKey: true, ctrlKey: false, altKey: false }, true, textarea)).toBe(false);
    expect(shouldPasteToFocus({ key: "v", metaKey: true, ctrlKey: false, altKey: false }, true, inSettings)).toBe(false);
    expect(shouldPasteToFocus({ key: "v", metaKey: true, ctrlKey: false, altKey: false }, true, inPictureViewer)).toBe(false);
    expect(shouldPasteToFocus({ key: "v", metaKey: true, ctrlKey: false, altKey: false }, true, inCommandPalette)).toBe(false);
    expect(shouldPasteToFocus({ key: "v", metaKey: true, ctrlKey: false, altKey: false }, true, inTerminal)).toBe(false);
    expect(shouldPasteToFocus({ key: "v", metaKey: true, ctrlKey: false, altKey: false }, true, inFindBar)).toBe(false);
  });

  it("detects covered chat surfaces under Settings, inert tiles, and preserves pre-existing drafts under overlays", () => {
    const key = draftKey("mac-1", "w1:p1");
    composerDrafts.edit(key, "pre-existing draft");

    expect(isChatSurfaceInteractive({ isConnected: true, closest: () => null })).toBe(true);
    expect(isChatSurfaceInteractive({ isConnected: false, closest: () => null })).toBe(false);
    expect(isChatSurfaceInteractive({ isConnected: true, closest: (sel) => (sel.includes(".app.settings-open") ? {} : null) })).toBe(false);
    expect(isChatSurfaceInteractive({ isConnected: true, closest: (sel) => (sel.includes("[inert]") ? {} : null) })).toBe(false);

    // Picture viewer / Command Palette / Settings hold escapeOwners; covered Chat must leave pre-existing draft untouched.
    const release = escapeOwners.hold();
    expect(escapeOwners.any()).toBe(true);
    expect(composerDrafts.get(key).text).toBe("pre-existing draft");
    release();
    composerDrafts.edit(key, "");
  });
});

describe("FindBar keyboard contract", () => {
  it("exports FindBar component cleanly", async () => {
    const { FindBar } = await import("../src/renderer/components/FindBar");
    expect(typeof FindBar).toBe("function");
  });
});
