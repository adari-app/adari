// Cross-mount bounded LRU caches and code-fence-aware streaming block splitting
// for Chat Markdown rendering. Finalized turns and settled streaming blocks
// share the LRU cache across mounts; actively streaming live tails bypass cache
// insertion so intermediate prefixes never evict settled content.

import { parseMarkdown, type MdBlock } from "../../shared/chat/markdown";

export interface LruCacheStats {
  readonly entries: number;
  readonly chars: number;
  readonly hits: number;
  readonly misses: number;
}

/**
 * O(1) bounded LRU cache keyed by string, enforcing both entry-count and total
 * character budgets. Single entries larger than `maxChars` are skipped without
 * evicting existing items.
 */
export class BoundedLruCache<V> {
  private readonly store = new Map<string, { value: V; chars: number }>();
  private totalChars = 0;
  private hitCount = 0;
  private missCount = 0;

  constructor(
    readonly maxEntries: number,
    readonly maxChars: number,
  ) {}

  get(key: string): V | undefined {
    const entry = this.store.get(key);
    if (entry === undefined) {
      this.missCount += 1;
      return undefined;
    }
    this.hitCount += 1;
    // Refresh recency in Map insertion order.
    this.store.delete(key);
    this.store.set(key, entry);
    return entry.value;
  }

  set(key: string, value: V, chars: number): void {
    const cost = Math.max(0, chars);
    if (cost > this.maxChars) return;
    const existing = this.store.get(key);
    if (existing !== undefined) {
      this.totalChars -= existing.chars;
      this.store.delete(key);
    }
    while (this.store.size >= this.maxEntries || (this.totalChars + cost > this.maxChars && this.store.size > 0)) {
      const oldestKey = this.store.keys().next().value;
      if (oldestKey === undefined) break;
      const oldest = this.store.get(oldestKey);
      this.store.delete(oldestKey);
      if (oldest !== undefined) this.totalChars -= oldest.chars;
    }
    this.store.set(key, { value, chars: cost });
    this.totalChars += cost;
  }

  clear(): void {
    this.store.clear();
    this.totalChars = 0;
    this.hitCount = 0;
    this.missCount = 0;
  }

  stats(): LruCacheStats {
    return {
      entries: this.store.size,
      chars: this.totalChars,
      hits: this.hitCount,
      misses: this.missCount,
    };
  }
}

export interface StreamingMarkdownSplit {
  readonly settledBlocks: readonly string[];
  readonly liveTail: string;
}

/** Matches shared/chat/markdown.ts: accepts any leading spaces or tabs before fences. */
function openingFence(line: string): { char: "`" | "~"; length: number } | null {
  let i = 0;
  while (i < line.length && (line[i] === " " || line[i] === "\t")) i += 1;
  const ch = line[i];
  if (ch !== "`" && ch !== "~") return null;
  let len = 0;
  while (i + len < line.length && line[i + len] === ch) len += 1;
  if (len < 3) return null;
  // CommonMark: backtick fence info strings cannot contain backticks.
  if (ch === "`" && line.indexOf("`", i + len) !== -1) return null;
  return { char: ch, length: len };
}

function isClosingFence(line: string, char: "`" | "~", minLength: number): boolean {
  let i = 0;
  while (i < line.length && (line[i] === " " || line[i] === "\t")) i += 1;
  let len = 0;
  while (i + len < line.length && line[i + len] === char) len += 1;
  if (len < minLength) return false;
  return line.slice(i + len).trim() === "";
}

/**
 * Deterministically splits a streaming Markdown message into settled top-level
 * blocks (terminated by a completed blank line outside any fenced code block)
 * and the mutable `liveTail`. Unclosed fenced code blocks and lines ending in a
 * single newline without a completed blank-line separator stay in `liveTail`.
 */
export function splitStreamingMarkdown(source: string): StreamingMarkdownSplit {
  if (source === "") return { settledBlocks: [], liveTail: "" };
  const lines = source.replace(/\r\n?/g, "\n").split("\n");
  const settledBlocks: string[] = [];
  let current: string[] = [];
  let openFenceChar: "`" | "~" | null = null;
  let openFenceLen = 0;
  const lastIndex = lines.length - 1;

  for (let index = 0; index < lines.length; index += 1) {
    const line = lines[index]!;
    if (openFenceChar !== null) {
      current.push(line);
      if (isClosingFence(line, openFenceChar, openFenceLen)) {
        openFenceChar = null;
        openFenceLen = 0;
      }
      continue;
    }

    if (line.trim() === "") {
      // Only settle when the blank line itself is followed by another newline (`index < lastIndex`).
      // A single trailing newline (`"partial\n"`) must remain in `liveTail`.
      if (index < lastIndex) {
        if (current.length > 0) {
          settledBlocks.push(current.join("\n"));
          current = [];
        }
      } else if (current.length > 0) {
        current.push(line);
      }
      continue;
    }

    const opener = openingFence(line);
    if (opener !== null) {
      openFenceChar = opener.char;
      openFenceLen = opener.length;
    }
    current.push(line);
  }

  return { settledBlocks, liveTail: current.join("\n") };
}

export const markdownParseCacheMaxEntries = 512;
export const markdownParseCacheMaxChars = 1_500_000;

const parseCache = new BoundedLruCache<readonly MdBlock[]>(markdownParseCacheMaxEntries, markdownParseCacheMaxChars);

/**
 * Parses Markdown using a bounded cross-mount LRU cache. Pass `cacheable = false`
 * for actively streaming tails so transient prefixes never bloat the cache.
 */
export function parseMarkdownCached(source: string, cacheable = true): readonly MdBlock[] {
  const hit = parseCache.get(source);
  if (hit !== undefined) return hit;
  const parsed = parseMarkdown(source);
  if (cacheable) parseCache.set(source, parsed, source.length);
  return parsed;
}

export function clearMarkdownParseCache(): void {
  parseCache.clear();
}

export function markdownParseCacheStats(): LruCacheStats {
  return parseCache.stats();
}
