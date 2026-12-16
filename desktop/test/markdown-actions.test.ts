import { createElement } from "react";
import { renderToStaticMarkup } from "react-dom/server";
import { describe, expect, it, vi } from "vitest";
import { Markdown, ReviewInDrawer } from "../src/renderer/chat/Markdown";
import { bracketed } from "../src/renderer/terminal/terminal-input";
import { appendToComposerDraft, canReviewInShell, formatCitedSelection, formatReplyQuote, safePasteLine, tableToCsv, tableToMarkdown } from "../src/shared/chat/markdown-qol";

describe("reply actions", () => {
  it("preserves whitespace, quotes, commas, hard breaks and missing cells in CSV", () => {
    const cell = (text: string) => [{ type: "text" as const, text }];
    expect(tableToCsv([cell("A"), cell("B")], [
      [cell('a,"b"'), cell("x\r\ny")],
      [cell(" padded ")],
      [[...cell("a"), { type: "break" }, ...cell("b")], cell("c")],
    ])).toBe('A,B\r\n"a,""b""","x\r\ny"\r\n padded ,\r\n"a\nb",c');
    expect(tableToMarkdown([cell("A")], ["right"], [[cell("a|b")]])).toBe("| A |\n| ---: |\n| a\\|b |");
  });

  it("offers Run for the four shell tags when a drawer is available", () => {
    for (const tag of ["sh", "bash", "zsh", "shell", " BASH "]) expect(canReviewInShell(tag)).toBe(true);
    for (const tag of ["console", "ts", "swift", "shellscript", null]) expect(canReviewInShell(tag)).toBe(false);
    const source = "~~~bash\necho a\necho b\n~~~\n\n~~~swift\nprint(1)\n~~~\n\n| A |\n|---|\n| B |";
    const review = vi.fn();
    const html = renderToStaticMarkup(createElement(ReviewInDrawer.Provider, { value: review }, createElement(Markdown, { source, onCopy: vi.fn() })));
    expect(html.match(/data-run-code/g)).toHaveLength(1);
    expect(html).toContain("Copy MD");
    expect(html).toContain("Copy CSV");
    expect(review).not.toHaveBeenCalled();
  });

  it("rejects control and multiline commands, with no submit key in a review paste", () => {
    for (const text of ["", "  ", "a\nb", "a\r", "\x1b[201~", "\u009b", "\t", "a\u2028b", "\u202e", "x".repeat(4097)]) {
      expect(safePasteLine(text)).toBe(false);
    }
    const line = "echo '$PWD' && pwd";
    expect(safePasteLine(line)).toBe(true);
    expect(bracketed(line)).toBe("\x1b[200~" + line + "\x1b[201~");
  });

  it("appends compact quotes to the existing draft", () => {
    expect(appendToComposerDraft("draft", formatCitedSelection("first\r\nsecond\rthird"))).toBe("draft\n\n> first\n> second\n> third\n\n");
    expect(formatReplyQuote("# Heading\nbody")).toBe("> Heading\n\n");
    expect(formatCitedSelection("abcdef", 4)).toBe("> abc…\n\n");
    expect(formatCitedSelection(" ")).toBe("");
  });
});
