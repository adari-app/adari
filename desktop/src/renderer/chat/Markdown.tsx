// The agent's markdown as React elements (src/shared/chat/markdown.ts reads
// it): paragraphs, headings, lists, quotes, tables, rules, and code blocks with
// a header (the language, Send to…, Wrap, Copy) over a body in syntax colours
// (highlight.ts) that scrolls sideways or wraps. Never HTML: every part is an
// element built here, so raw HTML in a reply shows as text. An
// http or https link is a real link: a click, or Return on it, opens it in the
// default browser through main (open-link.ts), never in the app's window; any
// other link stays text with its address as its title. Nothing navigates.

import { createContext, useContext, Fragment, memo, useEffect, useMemo, useRef, useState, type KeyboardEvent, type MouseEvent, type ReactNode } from "react";

import { type MdAlign, type MdBlock, type MdInline } from "../../shared/chat/markdown";
import { canReviewInShell, isShellLanguage, tableToCsv, tableToMarkdown } from "../../shared/chat/markdown-qol";
import { isSafeExternalUrl } from "../../shared/external-url";
import type { LinkContext } from "../../shared/ipc-contract";
import { openLink } from "../open-link";
import { CheckIcon, CopyIcon, WrapIcon } from "../icons";
import { highlightCached } from "./highlight";
import { parseMarkdownCached, splitStreamingMarkdown } from "./markdown-cache";

/** A code block's Send to… (handoff): its language, its code as written, and where the picker points. */
export type SendCode = (language: string | null, text: string, x: number, y: number) => void;

export const ReviewInDrawer = createContext<((text: string) => void) | undefined>(undefined);

export interface MarkdownProps {
  readonly source: string;
  onCopy(text: string): void;
  /** Send to… in each code block's header (none when absent). */
  readonly onSendCode?: SendCode;
  /** The machine whose agent wrote it: its localhost links open that machine's port (open-link.ts). */
  readonly linkHost?: string;
  /** True for actively streaming assistant rows: splits settled blocks (cached) from live tail (uncached). */
  readonly streaming?: boolean;
}

const SettledMarkdownBlock = memo(function SettledMarkdownBlock({
  source,
  onCopy,
  onSendCode,
  linkHost,
}: {
  source: string;
  onCopy(text: string): void;
  onSendCode?: SendCode;
  linkHost?: string;
}) {
  const blocks = useMemo(() => parseMarkdownCached(source, true), [source]);
  return <>{renderBlocks(blocks, { onCopy, onSend: onSendCode, linkHost, cacheable: true })}</>;
});

export const Markdown = memo(function Markdown({ source, onCopy, onSendCode, linkHost, streaming = false }: MarkdownProps) {
  const split = useMemo(() => (streaming ? splitStreamingMarkdown(source) : null), [source, streaming]);
  const fullBlocks = useMemo(() => (streaming ? null : parseMarkdownCached(source, true)), [source, streaming]);
  const liveTailBlocks = useMemo(
    () => (split !== null && split.liveTail !== "" ? parseMarkdownCached(split.liveTail, false) : null),
    [split],
  );
  if (split !== null) {
    return (
      <div className="md">
        {split.settledBlocks.map((blockSource, index) => (
          <SettledMarkdownBlock key={index} source={blockSource} onCopy={onCopy} onSendCode={onSendCode} linkHost={linkHost} />
        ))}
        {liveTailBlocks !== null ? renderBlocks(liveTailBlocks, { onCopy, onSend: onSendCode, linkHost, cacheable: false }) : null}
      </div>
    );
  }
  return <div className="md">{renderBlocks(fullBlocks ?? [], { onCopy, onSend: onSendCode, linkHost, cacheable: true })}</div>;
});

/** What every block of one reply is drawn with. */
interface RenderEnv {
  readonly onCopy: (text: string) => void;
  readonly onSend: SendCode | undefined;
  readonly linkHost: string | undefined;
  readonly cacheable: boolean;
}

/** How long "Copied" shows after a code block's Copy (T3 Code's 1.2 s). */
const copiedMs = 1_200;

/** Fenced code/log blocks taller than this fold to `codeBlockFoldPreviewLines` by default. */
export const codeBlockFoldThreshold = 12;
export const codeBlockFoldPreviewLines = 8;

/** Splits a code block's text into logical lines (ignoring a single trailing newline). */
export function codeBlockLines(text: string): string[] {
  return (text.endsWith("\n") ? text.slice(0, -1) : text).split("\n");
}

/** The code as spans with the highlighter's classes; plain runs stay text. */
function Highlighted({ text, language, cacheable = true }: { text: string; language: string | null; cacheable?: boolean }) {
  const tokens = useMemo(() => highlightCached(text, language, cacheable), [text, language, cacheable]);
  return (
    <code>
      {tokens.map((token, index) =>
        token.kind === "plain" ? (
          <Fragment key={index}>{token.text}</Fragment>
        ) : (
          <span key={index} className={`hl-${token.kind}`}>
            {token.text}
          </span>
        ),
      )}
    </code>
  );
}

/** A fenced block: a header (its language, Copy command for shell blocks, Send to…, Wrap, Copy) over a body that scrolls sideways or wraps, folded past 12 lines. */
export const CodeBlock = memo(function CodeBlock({
  language,
  text,
  onCopy,
  onSend,
  cacheable = true,
}: {
  language: string | null;
  text: string;
  onCopy(text: string): void;
  onSend?: SendCode;
  cacheable?: boolean;
}) {
  const [copied, setCopied] = useState(false);
  const [wrapped, setWrapped] = useState(false);
  const [expanded, setExpanded] = useState(false);
  const timer = useRef<ReturnType<typeof setTimeout> | null>(null);
  useEffect(
    () => () => {
      if (timer.current !== null) clearTimeout(timer.current);
    },
    [],
  );
  const lines = useMemo(() => codeBlockLines(text), [text]);
  const foldable = lines.length > codeBlockFoldThreshold;
  const folded = foldable && !expanded;
  const shownText = useMemo(() => (folded ? lines.slice(0, codeBlockFoldPreviewLines).join("\n") : text), [folded, lines, text]);
  const bodyClass = ["md-code-b", wrapped ? "wrap" : "", folded ? "folded" : ""].filter(Boolean).join(" ");
  const copy = (): void => {
    onCopy(text);
    setCopied(true);
    if (timer.current !== null) clearTimeout(timer.current);
    timer.current = setTimeout(() => setCopied(false), copiedMs);
  };
  const review = useContext(ReviewInDrawer);
  const isShell = isShellLanguage(language) && text.trim() !== "";
  return (
    <div className="md-code" data-lang={language ?? ""}>
      <div className="md-code-h">
        <span className="md-code-lang">{language ?? "text"}</span>
        <span className="md-code-acts">
          {isShell && review && canReviewInShell(language) ? (
            <button type="button" className="md-act qol-run-btn" data-run-code="" title="Review in a new drawer shell" aria-label="Run in terminal"
              onClick={() => review(text)}>Run</button>
          ) : isShell ? (
            <button
              type="button"
              className={copied ? "md-act qol-run-btn done" : "md-act qol-run-btn"}
              onClick={copy}
              title={copied ? "Copied" : "Copy shell command to clipboard"}
              aria-label={copied ? "Copied" : "Copy command"}
              data-copy-command=""
            >
              <span className="md-act-t">{copied ? "Copied" : "Copy command"}</span>
            </button>
          ) : null}
          {onSend === undefined ? null : (
            <button
              className="md-act md-send"
              onClick={(event) => {
                const box = event.currentTarget.getBoundingClientRect();
                onSend(language, text, box.left, box.bottom + 4);
              }}
              title="Send the code to another pane"
              aria-label="Send code to…"
            >
              <span className="md-act-t">Send to…</span>
            </button>
          )}
          <button
            className="md-act"
            aria-pressed={wrapped}
            aria-label="Wrap lines"
            title={wrapped ? "Do not wrap lines" : "Wrap lines"}
            onClick={() => setWrapped((value) => !value)}
          >
            <WrapIcon />
          </button>
          <button className={copied ? "md-act done" : "md-act"} aria-label={copied ? "Copied" : "Copy code"} title={copied ? "Copied" : "Copy code"} onClick={copy}>
            {copied ? <CheckIcon /> : <CopyIcon />}
            {copied ? <span className="md-act-t">Copied</span> : null}
          </button>
        </span>
      </div>
      <pre className={bodyClass}>
        <Highlighted text={shownText} language={language} cacheable={cacheable} />
      </pre>
      {foldable ? (
        <button type="button" className="md-code-toggle" aria-expanded={expanded} onClick={() => setExpanded((value) => !value)}>
          {expanded ? "Show less" : `Show all (${lines.length} lines)`}
        </button>
      ) : null}
    </div>
  );
});

/** Whether you are selecting text (a drag that ended on the link is a selection, not a click to open it). */
function selecting(): boolean {
  const selection = typeof window === "undefined" ? null : (window.getSelection?.() ?? null);
  return selection !== null && !selection.isCollapsed && selection.toString().length > 0;
}

/**
 * An http or https link as T3 Code's ChatMarkdown anchor (apps/web/src/components/ChatMarkdown.tsx
 * MarkdownAnchor): focusable, a click or Return opens it in the default browser, the page never follows it. Not
 * draggable, so a drag across it selects its text. Any other address: text in the reply's colour, its address as the title.
 */
export function linkElement(key: number, href: string, children: ReactNode, linkHost?: string): ReactNode {
  if (!isSafeExternalUrl(href)) {
    return (
      <span key={key} className="md-link-off" title={href}>
        {children}
      </span>
    );
  }
  return (
    <a
      key={key}
      className="md-link"
      href={href}
      title={href}
      rel="noopener noreferrer"
      draggable={false}
      onClick={(event: MouseEvent<HTMLAnchorElement>) => {
        event.preventDefault();
        if (selecting()) return;
        openLink(href, linkContext(linkHost));
      }}
      onKeyDown={(event: KeyboardEvent<HTMLAnchorElement>) => {
        if (event.key !== "Enter") return;
        // Before the browser's own click for Return on a link (one open, not two).
        event.preventDefault();
        openLink(href, linkContext(linkHost));
      }}
    >
      {children}
    </a>
  );
}

/** A chat link's context: the reply's machine, when known. */
function linkContext(linkHost: string | undefined): LinkContext {
  return linkHost === undefined ? { source: "chat" } : { hostId: linkHost, source: "chat" };
}

function renderInlines(inlines: readonly MdInline[], linkHost: string | undefined): ReactNode[] {
  return inlines.map((inline, index) => {
    switch (inline.type) {
      case "text":
        return <Fragment key={index}>{inline.text}</Fragment>;
      case "code":
        return (
          <code key={index} className="md-ic">
            {inline.text}
          </code>
        );
      case "strong":
        return <strong key={index}>{renderInlines(inline.children, linkHost)}</strong>;
      case "em":
        return <em key={index}>{renderInlines(inline.children, linkHost)}</em>;
      case "strike":
        return <del key={index}>{renderInlines(inline.children, linkHost)}</del>;
      case "link":
        return linkElement(index, inline.href, renderInlines(inline.children, linkHost), linkHost);
      case "break":
        return <br key={index} />;
    }
  });
}

/** A rendered Markdown table with compact hover actions to copy as Markdown or CSV. */
const TableBlock = memo(function TableBlock({
  head,
  align,
  rows,
  linkHost,
  onCopy,
}: {
  head: readonly (readonly MdInline[])[];
  align: readonly MdAlign[];
  rows: readonly (readonly (readonly MdInline[])[])[];
  linkHost: string | undefined;
  onCopy(text: string): void;
}) {
  const [copiedKind, setCopiedKind] = useState<"md" | "csv" | null>(null);
  const timer = useRef<ReturnType<typeof setTimeout> | null>(null);
  useEffect(
    () => () => {
      if (timer.current !== null) clearTimeout(timer.current);
    },
    [],
  );
  const columns = Math.max(head.length, align.length, ...rows.map((row) => row.length));
  const cell = (cells: readonly (readonly MdInline[])[], column: number): ReactNode => renderInlines(cells[column] ?? [], linkHost);
  const cellAlign = (column: number) => ({ textAlign: align[column] ?? undefined });
  const copyAs = (kind: "md" | "csv"): void => {
    onCopy(kind === "md" ? tableToMarkdown(head, align, rows) : tableToCsv(head, rows));
    setCopiedKind(kind);
    if (timer.current !== null) clearTimeout(timer.current);
    timer.current = setTimeout(() => setCopiedKind(null), copiedMs);
  };
  return (
    <div className="md-table-wrap qol-table-wrap">
      <div className="md-table-acts">
        <button
          type="button"
          className={copiedKind === "md" ? "md-act done" : "md-act"}
          title="Copy table as Markdown"
          aria-label="Copy table as Markdown"
          data-copy-table="md"
          onClick={() => copyAs("md")}
        >
          <span className="md-act-t">{copiedKind === "md" ? "Copied MD" : "Copy MD"}</span>
        </button>
        <button
          type="button"
          className={copiedKind === "csv" ? "md-act done" : "md-act"}
          title="Copy table as CSV"
          aria-label="Copy table as CSV"
          data-copy-table="csv"
          onClick={() => copyAs("csv")}
        >
          <span className="md-act-t">{copiedKind === "csv" ? "Copied CSV" : "Copy CSV"}</span>
        </button>
      </div>
      <table className="md-table">
        <thead>
          <tr>
            {Array.from({ length: columns }, (_, column) => (
              <th key={column} style={cellAlign(column)}>
                {cell(head, column)}
              </th>
            ))}
          </tr>
        </thead>
        <tbody>
          {rows.map((row, index) => (
            <tr key={index}>
              {Array.from({ length: columns }, (_, column) => (
                <td key={column} style={cellAlign(column)}>
                  {cell(row, column)}
                </td>
              ))}
            </tr>
          ))}
        </tbody>
      </table>
    </div>
  );
});

function renderBlock(block: MdBlock, key: number, env: RenderEnv): ReactNode {
  const { onCopy, onSend, linkHost } = env;
  switch (block.type) {
    case "paragraph":
      return (
        <p key={key} className="md-p">
          {renderInlines(block.inlines, linkHost)}
        </p>
      );
    case "heading": {
      const level = Math.min(Math.max(block.level, 1), 6);
      const Tag = `h${level}` as "h1" | "h2" | "h3" | "h4" | "h5" | "h6";
      return (
        <Tag key={key} className={`md-h md-h${level}`}>
          {renderInlines(block.inlines, linkHost)}
        </Tag>
      );
    }
    case "code":
      return <CodeBlock key={key} language={block.language} text={block.text} onCopy={onCopy} onSend={onSend} cacheable={env.cacheable} />;
    case "list": {
      const items = block.items.map((item, index) => <li key={index}>{renderBlocks(item, env)}</li>);
      return block.ordered ? (
        <ol key={key} className="md-list" start={block.start}>
          {items}
        </ol>
      ) : (
        <ul key={key} className="md-list">
          {items}
        </ul>
      );
    }
    case "quote":
      return (
        <blockquote key={key} className="md-quote">
          {renderBlocks(block.blocks, env)}
        </blockquote>
      );
    case "rule":
      return <hr key={key} className="md-rule" />;
    case "table":
      return <TableBlock key={key} head={block.head} align={block.align} rows={block.rows} linkHost={linkHost} onCopy={onCopy} />;
  }
}

function renderBlocks(blocks: readonly MdBlock[], env: RenderEnv): ReactNode[] {
  return blocks.map((block, index) => renderBlock(block, index, env));
}
