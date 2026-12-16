// Pure Markdown and reply QoL helpers:
// - Shell fenced code block detection for "Copy command"
// - Markdown table -> GFM Markdown and RFC 4180 CSV export
// - Compact quoted references for "Cite selection" and "Reply"
// - Terminal selection -> fenced code snippet for "Add to chat"

import type { MdAlign, MdInline } from "./markdown";

const shellLanguages = new Set([
  "sh",
  "bash",
  "zsh",
  "shell",
  "fish",
  "console",
  "terminal",
  "cmd",
  "powershell",
  "ps1",
]);

/** Whether a fenced code block's language tag denotes shell commands. */
export function isShellLanguage(language: string | null | undefined): boolean {
  if (language === null || language === undefined) return false;
  const normalized = language.trim().toLowerCase();
  return shellLanguages.has(normalized);
}

/** Run is deliberately narrower than Copy. Only literal, single-line terminal input is eligible. */
export function canReviewInShell(language: string | null): boolean {
  return /^(?:sh|bash|zsh|shell)$/i.test(language?.trim() ?? "");
}

export function safePasteLine(text: string): boolean {
  return text.length <= 4096 && text.trim() !== "" && !/[\p{Cc}\p{Cf}\p{Zl}\p{Zp}]/u.test(text);
}

/** Flattens parsed Markdown inline nodes to plain text for CSV / Markdown table export. */
export function inlineToPlainText(inlines: readonly MdInline[]): string {
  let out = "";
  for (const node of inlines) {
    switch (node.type) {
      case "text":
        out += node.text;
        break;
      case "code":
        out += node.text;
        break;
      case "strong":
      case "em":
      case "strike":
      case "link":
        out += inlineToPlainText(node.children);
        break;
      case "break":
        out += "\n";
        break;
    }
  }
  return out;
}

/** Serializes parsed Markdown inline nodes back to concise Markdown cell syntax. */
export function inlineToMarkdownCell(inlines: readonly MdInline[]): string {
  let out = "";
  for (const node of inlines) {
    switch (node.type) {
      case "text":
        out += node.text;
        break;
      case "code":
        out += `\`${node.text}\``;
        break;
      case "strong":
        out += `**${inlineToMarkdownCell(node.children)}**`;
        break;
      case "em":
        out += `*${inlineToMarkdownCell(node.children)}*`;
        break;
      case "strike":
        out += `~~${inlineToMarkdownCell(node.children)}~~`;
        break;
      case "link":
        out += `[${inlineToMarkdownCell(node.children)}](${node.href})`;
        break;
      case "break":
        out += "<br>";
        break;
    }
  }
  return out.replace(/\|/g, "\\|").replace(/\r?\n/g, " ").trim();
}

function alignSeparator(align: MdAlign | undefined): string {
  switch (align) {
    case "left":
      return ":---";
    case "center":
      return ":---:";
    case "right":
      return "---:";
    default:
      return "---";
  }
}

/** Formats a parsed Markdown table as clean GFM Markdown. */
export function tableToMarkdown(
  head: readonly (readonly MdInline[])[],
  align: readonly MdAlign[],
  rows: readonly (readonly (readonly MdInline[])[])[],
): string {
  const columns = Math.max(head.length, align.length, ...rows.map((row) => row.length));
  if (columns === 0) return "";
  const formatRow = (cells: readonly (readonly MdInline[])[]): string =>
    `| ${Array.from({ length: columns }, (_, col) => inlineToMarkdownCell(cells[col] ?? [])).join(" | ")} |`;
  const sep = `| ${Array.from({ length: columns }, (_, col) => alignSeparator(align[col])).join(" | ")} |`;
  return [formatRow(head), sep, ...rows.map(formatRow)].join("\n");
}

function escapeCsvCell(text: string): string {
  if (/[",\n\r]/.test(text)) {
    return `"${text.replace(/"/g, '""')}"`;
  }
  return text;
}

/** Formats a parsed Markdown table as RFC 4180 CSV. */
export function tableToCsv(
  head: readonly (readonly MdInline[])[],
  rows: readonly (readonly (readonly MdInline[])[])[],
): string {
  const columns = Math.max(head.length, ...rows.map((row) => row.length));
  if (columns === 0) return "";
  const formatRow = (cells: readonly (readonly MdInline[])[]): string =>
    Array.from({ length: columns }, (_, col) => escapeCsvCell(inlineToPlainText(cells[col] ?? []))).join(",");
  return [formatRow(head), ...rows.map(formatRow)].join("\r\n");
}

/** Formats highlighted assistant text as a compact quoted reference for the composer. */
export function formatCitedSelection(selection: string, maxChars = 400): string {
  const trimmed = selection.trim();
  if (trimmed === "") return "";
  const clipped = trimmed.length > maxChars ? `${trimmed.slice(0, maxChars - 1).trimEnd()}…` : trimmed;
  const quoted = clipped
    .split(/\r\n?|\n/)
    .map((line) => `> ${line}`)
    .join("\n");
  return `${quoted}\n\n`;
}

/** Extracts a concise single-line reply quote from an assistant message for the Reply quick button. */
export function formatReplyQuote(markdown: string, maxChars = 160): string {
  const lines = markdown
    .split(/\r?\n/)
    .map((line) => line.replace(/^#+\s*/, "").replace(/^>\s*/, "").trim())
    .filter((line) => line !== "" && !line.startsWith("```"));
  const first = lines[0] ?? markdown.trim();
  if (first === "") return "";
  const clipped = first.length > maxChars ? `${first.slice(0, maxChars - 1).trimEnd()}…` : first;
  return `> ${clipped}\n\n`;
}

/** Wraps selected terminal output as a fenced code block for dropping into the chat composer. */
export function formatTerminalSnippet(selectedText: string): string {
  const cleaned = selectedText.replace(/\r\n/g, "\n").trimEnd();
  if (cleaned.trim() === "") return "";
  const fence = cleaned.includes("```") ? "~~~~" : "```";
  return `${fence}\n${cleaned}\n${fence}\n\n`;
}

/** Appends a snippet or quote cleanly into an existing composer draft without clobbering existing text. */
export function appendToComposerDraft(existing: string, snippet: string): string {
  if (snippet === "") return existing;
  if (existing.trim() === "") return snippet;
  const separator = existing.endsWith("\n\n") ? "" : existing.endsWith("\n") ? "\n" : "\n\n";
  return `${existing}${separator}${snippet}`;
}
