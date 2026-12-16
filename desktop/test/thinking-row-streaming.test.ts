// An expanded ThinkingRow tells Markdown when text is still arriving.
// Only the finished text goes into the parse and syntax highlighting caches.

import { afterEach, describe, expect, it, vi } from "vitest";

import { clearHighlightCache, highlightCacheStats } from "../src/renderer/chat/highlight";
import { clearMarkdownParseCache, markdownParseCacheStats } from "../src/renderer/chat/markdown-cache";
import { HookHost, elements } from "./support/fake-hooks";

vi.mock("react", async (importOriginal) => {
  const actual = await importOriginal<typeof import("react")>();
  const { fakeReact } = await import("./support/fake-hooks");
  const hooks = { ...fakeReact, useLayoutEffect: fakeReact.useEffect };
  return { ...actual, ...hooks, default: { ...actual, ...hooks } };
});

const { ThinkingRow } = await import("../src/renderer/chat/ThinkingRow");
const { Markdown } = await import("../src/renderer/chat/Markdown");

type ThinkingProps = Parameters<typeof ThinkingRow>[0];
type MarkdownProps = Parameters<typeof Markdown>[0];
type RenderFn<P> = (props: P) => unknown;

function unwrap<P>(component: unknown): RenderFn<P> {
  if (typeof component === "function") return component as RenderFn<P>;
  return (component as { type: RenderFn<P> }).type;
}

/** Recursively mounts function/memo components under `tree` with `HookHost` so `Markdown -> CodeBlock -> Highlighted` all execute. */
function renderSubtree(node: unknown): void {
  for (const el of elements(node)) {
    const fn = typeof el.type === "function"
      ? (el.type as RenderFn<Record<string, unknown>>)
      : typeof el.type === "object" && el.type !== null && "type" in el.type && typeof (el.type as { type: unknown }).type === "function"
        ? ((el.type as { type: RenderFn<Record<string, unknown>> }).type)
        : null;
    if (fn !== null) {
      const sub = new HookHost<Record<string, unknown>>(fn, el.props);
      sub.render();
      renderSubtree(sub.tree);
      sub.unmount();
    }
  }
}

afterEach(() => {
  clearMarkdownParseCache();
  clearHighlightCache();
});

describe("ThinkingRow streaming cache isolation", () => {
  it("streams 30 expanded reasoning prefixes with 0 cache insertions, then caches and reuses once settled", () => {
    const noop = () => undefined;
    const thinkingFn = unwrap<ThinkingProps>(ThinkingRow);
    const markdownFn = unwrap<MarkdownProps>(Markdown);

    const renderMarkdownWithCode = (props: MarkdownProps): void => {
      const mdHost = new HookHost<MarkdownProps>(markdownFn, props);
      mdHost.render();
      renderSubtree(mdHost.tree);
      mdHost.unmount();
    };

    const host = new HookHost<ThinkingProps>(thinkingFn, {
      thinking: { id: "th-1", text: "```ts\nconst thought_0 = 0;", time: 1, streaming: true },
      onCopy: noop,
    });
    host.render();

    // Expand the ThinkingRow disclosure button.
    const head = elements(host.tree).find((el) => el.type === "button" && el.props["className"] === "think-head");
    expect(head).toBeDefined();
    (head!.props["onClick"] as () => void)();

    let text = "";
    for (let i = 1; i <= 30; i += 1) {
      text = `\`\`\`ts\nconst thought_${i} = ${i};`;
      host.render({
        thinking: { id: "th-1", text, time: 1, streaming: true },
        onCopy: noop,
      });
      const mdEl = elements(host.tree).find((el) => el.type === Markdown);
      expect(mdEl).toBeDefined();
      expect(mdEl!.props["streaming"]).toBe(true);
      renderMarkdownWithCode(mdEl!.props as unknown as MarkdownProps);
    }

    expect(markdownParseCacheStats().entries).toBe(0);
    expect(highlightCacheStats().entries).toBe(0);

    // Settle thinking -> streaming flips to false, caches populate and hit on re-render.
    const settledText = `${text}\n\`\`\``;
    host.render({
      thinking: { id: "th-1", text: settledText, time: 1, finishedAt: 4, streaming: false },
      onCopy: noop,
    });
    const settledMdEl = elements(host.tree).find((el) => el.type === Markdown);
    expect(settledMdEl).toBeDefined();
    expect(settledMdEl!.props["streaming"]).toBe(false);
    const settledProps = settledMdEl!.props as unknown as MarkdownProps;
    renderMarkdownWithCode(settledProps);

    const parseAfterSettle = markdownParseCacheStats();
    const highlightAfterSettle = highlightCacheStats();
    expect(parseAfterSettle.entries).toBe(1);
    expect(highlightAfterSettle.entries).toBe(1);

    // Re-rendering the settled thinking text hits both caches without growing them.
    renderMarkdownWithCode(settledProps);
    expect(markdownParseCacheStats().entries).toBe(1);
    expect(markdownParseCacheStats().hits).toBeGreaterThan(parseAfterSettle.hits);
    expect(highlightCacheStats().entries).toBe(1);
    expect(highlightCacheStats().hits).toBeGreaterThan(highlightAfterSettle.hits);

    host.unmount();
  });
});
