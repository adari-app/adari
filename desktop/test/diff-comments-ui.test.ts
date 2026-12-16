import { readFileSync } from "node:fs";
import { afterEach, describe, expect, it, vi } from "vitest";
import { documentFromText } from "../src/shared/changes/diff";
import { gitFileChange, type GitFolderStatus } from "../src/shared/changes/git";
import { emptyToolChanges, type AgentChangedFile } from "../src/shared/changes/tools";
import type { ChangesAgentResult, ChangesDiffResult } from "../src/shared/ipc-contract";
import { formatDiffCommentsPrompt, type DiffCommentIndex } from "../src/shared/changes/diff-comments";
import { DiffCommentsStore, lineLabel, reviewPlan, reviewStore } from "../src/renderer/changes/diff-comments-store";
import type { Review } from "../src/renderer/changes/DiffView";
import { HookHost, elements, find } from "./support/fake-hooks";

vi.mock("react", async (original) => {
  const actual = await original<typeof import("react")>();
  const { fakeReact } = await import("./support/fake-hooks");
  return { ...actual, ...fakeReact, default: { ...actual, ...fakeReact } };
});

const { CommentEditor, DiffLines, DiffView } = await import("../src/renderer/changes/DiffView");
const { ChangesView, ReviewTray } = await import("../src/renderer/changes/ChangesView");
const { escapeOwners, keyOwners } = await import("../src/renderer/components/escape-owners");

const diff = (path = "src/a.ts", n = 10, value = "fresh") => documentFromText(
  `diff --git a/${path} b/${path}\n--- a/${path}\n+++ b/${path}\n@@ -4,2 +${n},3 @@\n-before\n+${value}\n+more\n after\n\\ No newline at end of file\n@@ -40 +50 @@\n-last\n+end\n`,
);
function deferred<T>() {
  let resolve!: (value: T) => void;
  const promise = new Promise<T>(accept => { resolve = accept; });
  return { promise, resolve };
}
const deferredSend = () => deferred<boolean>();
const settle = async () => {
  for (let i = 0; i < 6; i += 1) await Promise.resolve();
};
const create = () => new DiffCommentsStore("host/pane", "/repo");
const reviewFor = (store: DiffCommentsStore): Review => ({
  store, agent: "Claude", kind: "claude", send: vi.fn(() => true), copy: vi.fn(), openChat: vi.fn(),
});
function add(store: DiffCommentsStore, text: string, path = "src/a.ts") {
  const index = store.index(diff(path), "");
  store.compose("git|" + path, index, 3, 3);
  store.type(text);
  return store.save()!;
}
function key(key: string, fields: Record<string, unknown> = {}) {
  const nativeEvent = { isComposing: false, defaultPrevented: false, ...(fields.nativeEvent as Record<string, unknown> | undefined) };
  const event = {
    key,
    defaultPrevented: false,
    ...fields,
    nativeEvent,
    preventDefault: vi.fn(() => {
      event.defaultPrevented = true;
      nativeEvent.defaultPrevented = true;
    }),
    stopPropagation: vi.fn(),
  };
  return event;
}
type Element = ReturnType<typeof elements>[number];
function invoke(el: Element | undefined, action = "onClick", event: unknown = {}) {
  expect(el).toBeDefined();
  (el!.props[action] as (e: unknown) => void)(event);
}
const button = (tree: unknown, text: string) => elements(tree).find(e =>
  e.type === "button" && [e.props.children].flat().includes(text));
afterEach(() => {
  vi.useRealTimers();
  keyOwners.reset();
  escapeOwners.reset();
});

describe("review scope and refresh", () => {
  it("indexes a tool edit relative to the repository and shows pending and sent marks in the file list", async () => {
    const path = "/repo/pkg/a.ts";
    const file: AgentChangedFile = {
      path, added: 1, removed: 0, edits: [{
        path, added: 1, removed: 0, callId: "1", turnId: "t", turnNumber: 1, turnMessage: "change",
        time: null, tool: "Edit", lines: [{ kind: "added", text: "new" }], moreLines: 0,
      }],
    };
    const result: ChangesAgentResult = {
      hostId: "h", paneId: "p", kind: "claude", folder: "/repo/pkg", online: true, sharing: [],
      commitsSince: null, sinceKnown: true, commits: { kind: "idle" },
      git: { kind: "read", read: { kind: "repository", status: { top: "/repo", head: { kind: "unknown" }, files: [], cut: false } } },
      tools: { kind: "read", changes: { ...emptyToolChanges, session: [file] } },
    };
    const props = {
      hostId: "h", paneId: "p", folder: result.folder, kind: result.kind, working: false, agentName: "Scout",
      bridge: { changesAgent: async () => result, changesDiff: async () => null, closeChanges: vi.fn(), copyText: vi.fn() },
      onSendReviewPrompt: vi.fn(() => true),
    };
    const host = new HookHost(ChangesView, props);
    host.render();
    await Promise.resolve();
    const item = () => elements(host.tree).find(e => e.props["data-item"] === "session|" + path);
    invoke(item());
    const propsOfDiff = () => elements(host.tree).find(e => e.type === DiffView)!.props;
    const review = propsOfDiff().review as Review;
    const index = propsOfDiff().index as DiffCommentIndex;
    const store = review.store;
    store.compose(String(propsOfDiff().source), index, 1, 1);
    expect(lineLabel(store.snapshot().editor!.draft.anchor)).toBe("edit #1");
    store.type("keep this");
    // HookHost keeps its first subscription when the initial folder gives way to the repo root.
    host.render();
    expect(propsOfDiff().index).toBe(index);
    store.save();
    host.render();
    expect(item()?.props["aria-label"]).toContain("1 comment in review");
    await store.deliver(review.agent, review.send, review.copy);
    host.render();
    expect(props.onSendReviewPrompt).toHaveBeenCalledWith(expect.stringContaining("pkg/a.ts"));
    expect(item()?.props["aria-label"]).toContain("1 comment sent");
    expect(store.snapshot().toast?.text).toBe("Sent 1 comment to Scout");
    store.clearAll();
    host.unmount();
  });

  it("keeps the tab's drafts through remounts and isolates both sides of the store key", () => {
    const store = reviewStore("h:p", "a|b");
    add(store, "retain");
    expect(reviewStore("h:p", "a|b").snapshot().batch.comments[0]?.text).toBe("retain");
    expect(reviewStore("h:p", "b").snapshot().batch.comments).toEqual([]);
    expect(reviewStore("h:q", "a|b").snapshot().batch.comments).toEqual([]);
    store.clearAll();
    expect(store.snapshot().sources.size).toBe(0);
  });

  it("relocates only the refreshed source, including unsaved text, and excludes outdated feedback", () => {
    const store = create();
    const first = add(store, "one");
    add(store, "two", "src/b.ts");
    store.edit(first);
    store.type("still typing");
    store.refresh("git|src/a.ts", store.index(diff("src/a.ts", 45), ""));
    expect(store.snapshot().editor?.draft).toMatchObject({ text: "still typing", status: "relocated", anchor: { startLine: 45 } });
    expect(store.snapshot().batch.comments[1]?.status).toBe("anchored");
    store.refresh("git|src/a.ts", store.index(diff("src/a.ts", 45, "different"), ""));
    expect(store.snapshot().editor?.draft.status).toBe("outdated");
    store.save();
    const state = store.snapshot();
    expect(state.batch.comments[0]).toMatchObject({ status: "outdated", text: "still typing" });
    expect(reviewPlan(state.batch).prompt).toContain("two");
    expect(reviewPlan(state.batch).prompt).not.toContain("still typing");
    const host = new HookHost(ReviewTray, { review: reviewFor(store), jumpTo: vi.fn(), loading: false });
    host.render();
    expect(elements(host.tree).some(e => e.props.children === "Outdated")).toBe(true);
    invoke(find(host.tree, "button", "review-chip"));
    expect(find(host.tree, "div", "diff-comment-text")?.props.children).toBe("still typing");
    invoke(button(host.tree, "Delete"));
    expect(store.snapshot().batch.comments).toHaveLength(1);
  });

  it("does not assign the same path across commit and working tree sources", () => {
    const store = create();
    add(store, "working");
    store.compose("commit|123", store.index(diff(), ""), 3, 3);
    store.type("commit");
    store.save();
    store.refresh("commit|123", []);
    expect(store.snapshot().batch.comments.map(c => c.status)).toEqual(["anchored", "outdated"]);
  });

  it("retains invalid or duplicate feedback in the editor instead of clearing it", () => {
    const store = create();
    add(store, "one");
    expect(add(store, "one")).toBeUndefined();
    expect(store.snapshot().editor?.error).toContain("already");
    store.type("different");
    expect(store.save()).toBeDefined();
    expect(store.snapshot().batch.comments).toHaveLength(2);
  });
});

describe("review delivery", () => {
  it("copies the exact preview without changing delivery when no send bridge is provided", async () => {
    const store = create();
    add(store, "first");
    add(store, "second", "a.ts");
    const review = { ...reviewFor(store), send: undefined };
    const tray = new HookHost(ReviewTray, { review, jumpTo: vi.fn(), loading: false });
    tray.render();
    invoke(button(tray.tree, "Preview"));
    const preview = find(tray.tree, "pre")?.props.children;
    expect(preview).toBe(formatDiffCommentsPrompt(store.snapshot().batch));
    invoke(button(tray.tree, "Copy review prompt"));
    expect(review.copy).toHaveBeenCalledWith(preview);
    expect(store.snapshot().batch.comments.every(c => c.delivery === "pending")).toBe(true);
    expect(store.snapshot().toast?.sent).toBe(false);
    tray.unmount();
  });

  it("keeps one attempt in flight and settles against the latest batch after a refresh", async () => {
    const store = create();
    const id = add(store, "one");
    const done = deferredSend();
    const send = vi.fn(() => done.promise);
    const expected = formatDiffCommentsPrompt(store.snapshot().batch);
    const attempt = store.deliver("Codex", send, vi.fn());
    expect(send).toHaveBeenCalledWith(expected);
    expect(store.snapshot().batch.comments[0]?.delivery).toBe("sending");
    store.remove(id);
    store.refresh("git|src/a.ts", store.index(diff("src/a.ts", 23), ""));
    add(store, "later", "other.ts");
    await store.deliver("Codex", send, vi.fn());
    expect(send).toHaveBeenCalledTimes(1);
    done.resolve(true);
    await attempt;
    expect(store.snapshot().batch.comments[0]).toMatchObject({ delivery: "sent", attempt: null, anchor: { startLine: 23 } });
    expect(store.snapshot().batch.comments[1]?.delivery).toBe("pending");
    store.refresh("git|src/a.ts", []);
    expect(store.snapshot().batch.comments[0]?.status).toBe("outdated");
    store.clearSent();
    expect(store.snapshot().batch.comments.map(c => c.text)).toEqual(["later"]);
    expect(store.snapshot().sentAt.size).toBe(0);
    expect(store.snapshot().sources.has(id)).toBe(false);
  });

  it("restores editable text after rejection or false and sends just the edited item on retry", async () => {
    const store = create();
    add(store, "leave this");
    const id = add(store, "fix this", "b.ts");
    for (const send of [() => false, () => Promise.reject(new Error("private transport info"))]) {
      await store.deliver("Claude", send, vi.fn(), id);
      expect(store.snapshot().error).toContain("retry");
      expect(store.snapshot().error).not.toContain("private");
      expect(store.snapshot().batch.comments[1]).toMatchObject({ delivery: "pending", attempt: null });
      store.edit(id);
      store.type("retry this");
      expect(store.save()).toBe(id);
    }
    const review = reviewFor(store);
    await store.deliver(review.agent, review.send, review.copy, id);
    expect(review.send).toHaveBeenCalledWith(expect.stringContaining("retry this"));
    expect(review.send).not.toHaveBeenCalledWith(expect.stringContaining("leave this"));
    expect(store.snapshot().batch.comments.map(c => c.delivery)).toEqual(["pending", "sent"]);
    expect(store.snapshot().error).toBeNull();
  });

  it("counts only entries that fit, leaves overflow in review, and dismisses the toast at six seconds", async () => {
    vi.useFakeTimers();
    const store = create();
    for (let i = 0; i < 5; i++) add(store, "x".repeat(3999) + i);
    const review = reviewFor(store);
    const plan = reviewPlan(store.snapshot().batch);
    expect(plan.count).toBeLessThan(5);
    await store.deliver(review.agent, review.send, review.copy);
    expect(review.send).toHaveBeenCalledWith(plan.prompt);
    expect(reviewPlan(store.snapshot().batch).pending).toHaveLength(5 - plan.count);
    const tray = new HookHost(ReviewTray, { review, jumpTo: vi.fn(), loading: false });
    tray.render();
    invoke(button(tray.tree, "Open chat "));
    expect(review.openChat).toHaveBeenCalledOnce();
    vi.advanceTimersByTime(5999);
    expect(store.snapshot().toast?.text).toBe(`Sent ${plan.count} comments to Claude`);
    vi.advanceTimersByTime(1);
    expect(store.snapshot().toast).toBeNull();
    tray.unmount();
  });
});

describe("virtual rows and shortcuts", () => {
  it("uses real row indices and both coordinates, skips metadata and never extends across hunks", () => {
    const store = create();
    const document = diff();
    const index = store.index(document, "");
    const review = reviewFor(store);
    const host = new HookHost(DiffLines, { document, copy: review.copy, index, review, source: "git|src/a.ts" });
    host.render();
    const row = (i: number) => elements(host.tree).find(e => e.props["data-line"] === i);
    expect(elements(host.tree).filter(e => e.props.className === "diff-plus")).toHaveLength(6);
    expect(row(0)).toBeUndefined();
    expect(row(1)).toBeUndefined();
    expect(row(6)).toBeUndefined();
    expect(elements(row(2)).filter(e => e.props.className === "dn").map(e => e.props.children)).toEqual([4, null]);
    invoke(row(2), "onKeyDown", key("ArrowDown"));
    invoke(row(3), "onKeyDown", key("ArrowDown", { shiftKey: true }));
    invoke(row(4), "onKeyDown", key("+", { metaKey: true }));
    expect(store.snapshot().editor).toBeNull();
    invoke(row(4), "onKeyDown", key("+", { shiftKey: true }));
    expect(store.snapshot().editor?.draft.anchor).toMatchObject({ startRowIndex: 3, endRowIndex: 4, startLine: 10, endLine: 11 });
    host.render();
    invoke(row(8), "onClick", { shiftKey: true });
    expect(lineLabel(store.snapshot().editor!.draft.anchor)).toBe("lines 10 to 11");
    invoke(row(2), "onClick", { shiftKey: true });
    expect(store.snapshot().editor?.draft.anchor).toMatchObject({ startRowIndex: 2, endRowIndex: 3, side: "mixed" });
  });

  it("extends upward from the first focused row and closes on plain Escape", () => {
    const store = create();
    const document = diff();
    const review = reviewFor(store);
    const index = store.index(document, "");
    const lines = new HookHost(DiffLines, { document, copy: review.copy, index, review, source: "git|src/a.ts" });
    lines.render();
    const row = (n: number) => elements(lines.tree).find(e => e.props["data-line"] === n);
    invoke(row(5), "onKeyDown", key("ArrowUp", { shiftKey: true }));
    invoke(row(4), "onKeyDown", key("+"));
    const editor = store.snapshot().editor!;
    expect(editor.draft.anchor).toMatchObject({ startRowIndex: 4, endRowIndex: 5 });
    const card = new HookHost(CommentEditor, { review, editor });
    card.render();
    const escape = key("Escape");
    invoke(find(card.tree, "div", "diff-editor"), "onKeyDown", escape);
    expect(escape.stopPropagation).toHaveBeenCalledOnce();
    expect(store.snapshot().editor).toBeNull();
  });

  it("guards the capture shortcut while focused and routes only the intended composer keys", () => {
    const store = create();
    const review = reviewFor(store);
    store.compose("tool", store.index(documentFromText("@@ -0,0 +1 @@\n+test\n"), "a.ts"), 1, 1);
    store.type("please change");
    const host = new HookHost(CommentEditor, { review, editor: store.snapshot().editor! });
    host.render();
    const card = () => find(host.tree, "div", "diff-editor");
    invoke(card(), "onFocus");
    expect(keyOwners.any()).toBe(true);
    expect(button(host.tree, "Send now")?.props.className).toContain("primary");
    for (const fields of [{}, { metaKey: true, altKey: true }, { metaKey: true, nativeEvent: { isComposing: true } }]) {
      invoke(card(), "onKeyDown", key("Enter", fields));
    }
    expect(store.snapshot().batch.comments).toHaveLength(0);
    invoke(card(), "onKeyDown", key("Enter", { metaKey: true }));
    expect(store.snapshot().batch.comments).toHaveLength(1);
    expect(review.send).not.toHaveBeenCalled();
    store.compose("other", store.index(diff(), ""), 4, 4);
    store.type("now");
    host.render({ review, editor: store.snapshot().editor! });
    expect(button(host.tree, "Add to review")?.props.className).toContain("primary");
    invoke(card(), "onKeyDown", key("Enter", { metaKey: true, shiftKey: true }));
    expect(review.send).toHaveBeenCalledWith(expect.stringContaining("Comment: now"));
    expect(store.snapshot().editor).toBeNull();
    host.unmount();
  });

  it("keeps an unsaved draft intact when Escape dismisses an overlay menu after a deferred refresh", async () => {
    vi.useFakeTimers();
    const store = create();
    const review = reviewFor(store);
    const source = "git|src/a.ts";
    store.compose(source, store.index(diff("src/a.ts", 10), ""), 3, 3);
    store.type("unsaved draft");

    const focus = vi.fn();
    const scrollIntoView = vi.fn();
    const fakeInput = { focus, parentElement: { scrollIntoView }, closest: () => null };
    const card = new HookHost(CommentEditor, { review, editor: store.snapshot().editor! });
    card.render();
    // Attach fake textarea element to the ref and verify focus runs once for the initial compose.
    const ref = find(card.tree, "textarea")!.props.ref as { current: unknown };
    ref.current = fakeInput;
    store.compose(source, store.index(diff("src/a.ts", 10), ""), 3, 4, true);
    card.render({ review, editor: store.snapshot().editor! });
    expect(focus).toHaveBeenCalledTimes(1);

    // Open a capture-phase Escape menu (ContextMenu pattern: holds escapeOwners + preventDefault on Escape).
    let menuOpen = true;
    const releaseMenu = escapeOwners.hold();
    const menuCaptureKeyDown = (event: ReturnType<typeof key>) => {
      if (event.key === "Escape" && menuOpen) {
        event.preventDefault();
        menuOpen = false;
        releaseMenu();
      }
    };

    // Deferred diff refresh reconciles the open editor's anchor and remounts the editor.
    store.refresh(source, store.index(diff("src/a.ts", 42), ""));
    expect(store.snapshot().editor?.draft.anchor.startLine).toBe(42);
    card.render({ review, editor: store.snapshot().editor! });
    // Even if the editor remounts (e.g. inline -> detached -> inline), it must not steal focus back.
    card.unmount();
    const remounted = new HookHost(CommentEditor, { review, editor: store.snapshot().editor! });
    remounted.render();
    (find(remounted.tree, "textarea")!.props.ref as { current: unknown }).current = fakeInput;
    remounted.render({ review, editor: store.snapshot().editor! });
    expect(focus).toHaveBeenCalledTimes(1);

    // First Escape closes only the menu (capture handler runs preventDefault + holds escapeOwners until next task).
    const firstEscape = key("Escape");
    menuCaptureKeyDown(firstEscape);
    invoke(find(remounted.tree, "div", "diff-editor"), "onKeyDown", firstEscape);
    expect(menuOpen).toBe(false);
    expect(store.snapshot().editor?.draft.text).toBe("unsaved draft");

    // Even an un-prevented Escape while escapeOwners is still held must leave the draft intact.
    invoke(find(remounted.tree, "div", "diff-editor"), "onKeyDown", key("Escape"));
    expect(store.snapshot().editor?.draft.text).toBe("unsaved draft");

    // After the menu's Escape hold releases on the next task, a plain Escape closes the editor.
    vi.advanceTimersByTime(0);
    invoke(find(remounted.tree, "div", "diff-editor"), "onKeyDown", key("Escape"));
    expect(store.snapshot().editor).toBeNull();
    remounted.unmount();
  });

  it("does not silently expand an open draft range on plain click plus + while preserving Shift+Arrow ranges", () => {
    const store = create();
    const document = diff();
    const index = store.index(document, "");
    const review = reviewFor(store);
    const lines = new HookHost(DiffLines, { document, copy: review.copy, index, review, source: "git|src/a.ts" });
    lines.render();
    const row = (n: number) => elements(lines.tree).find(e => e.props["data-line"] === n);
    const plusButton = (n: number) => elements(row(n)).find(e => e.props.className === "diff-plus");

    // Open comment on row 3 and type text.
    invoke(plusButton(3), "onClick", { shiftKey: false, stopPropagation: vi.fn() });
    store.type("keep line 3");
    lines.render();
    expect(store.snapshot().editor?.draft.anchor).toMatchObject({ startRowIndex: 3, endRowIndex: 3, startLine: 10, endLine: 10 });

    // Plain click row 5 (same hunk) and press + (both with and without shiftKey, as US keyboards set shiftKey on +).
    invoke(row(5), "onClick", { shiftKey: false });
    invoke(row(5), "onKeyDown", key("+", { shiftKey: true }));
    expect(store.snapshot().editor?.draft.anchor).toMatchObject({ startRowIndex: 3, endRowIndex: 3, startLine: 10, endLine: 10 });
    expect(store.snapshot().editor?.draft.text).toBe("keep line 3");
    expect(store.snapshot().editor?.error).toContain("Save or close");

    invoke(row(5), "onKeyDown", key("+", { shiftKey: false }));
    expect(store.snapshot().editor?.draft.anchor).toMatchObject({ startRowIndex: 3, endRowIndex: 3, startLine: 10, endLine: 10 });

    // Plain gutter + on row 5 takes the same path and refuses to expand.
    invoke(plusButton(5), "onClick", { shiftKey: false, stopPropagation: vi.fn() });
    expect(store.snapshot().editor?.draft.anchor).toMatchObject({ startRowIndex: 3, endRowIndex: 3, startLine: 10, endLine: 10 });

    // Close the editor and verify explicit Shift+Arrow then + still works in both directions.
    store.close();
    lines.render();
    invoke(row(3), "onClick", { shiftKey: false });
    invoke(row(3), "onKeyDown", key("ArrowDown", { shiftKey: true }));
    invoke(row(4), "onKeyDown", key("+", { shiftKey: true }));
    expect(store.snapshot().editor?.draft.anchor).toMatchObject({ startRowIndex: 3, endRowIndex: 4, startLine: 10, endLine: 11 });

    store.close();
    lines.render();
    invoke(row(5), "onClick", { shiftKey: false });
    invoke(row(5), "onKeyDown", key("ArrowUp", { shiftKey: true }));
    invoke(row(4), "onKeyDown", key("+"));
    expect(store.snapshot().editor?.draft.anchor).toMatchObject({ startRowIndex: 4, endRowIndex: 5, startLine: 11, endLine: 12 });
    lines.unmount();
  });

  it("gives an active edit composer the data-comment jump target", () => {
    const store = create();
    const id = add(store, "edit me");
    store.edit(id);
    const review = reviewFor(store);
    const card = new HookHost(CommentEditor, { review, editor: store.snapshot().editor! });
    card.render();
    expect(find(card.tree, "div", "diff-editor")?.props["data-comment"]).toBe(id);
    card.unmount();
  });
});

describe("tool turn isolation and working-tree revalidation", () => {
  const toolEdit = (callId: string, turnId: string, turnNumber: number, turnMessage: string, path: string) => ({
    callId, turnId, turnNumber, turnMessage, path, tool: "Edit", time: null, added: 1, removed: 0,
    lines: [{ kind: "added" as const, text: "return null" }], moreLines: 0,
  });

  const makeAgentResult = (fields: Partial<ChangesAgentResult> = {}): ChangesAgentResult => ({
    hostId: "h", paneId: "p-iso", kind: "claude", folder: "/repo", online: true, sharing: [],
    commitsSince: null, sinceKnown: true, commits: { kind: "idle" },
    git: { kind: "read", read: { kind: "repository", status: { top: "/repo", head: { kind: "branch", name: "main" }, files: [], cut: false } } },
    tools: { kind: "read", changes: { ...emptyToolChanges } },
    ...fields,
  });

  it("keeps Turn 1 tool comments outdated on turn rollover and reconciles session calls by edit identity", async () => {
    const path = "/repo/src/a.ts";
    const turn1Edit = toolEdit("c1", "t1", 1, "method A", path);
    const turn2Edit = toolEdit("c2", "t2", 2, "method B", path);
    const turn1File: AgentChangedFile = { path, added: 1, removed: 0, edits: [turn1Edit] };
    const turn2File: AgentChangedFile = { path, added: 1, removed: 0, edits: [turn2Edit] };
    const sessionBoth: AgentChangedFile = { path, added: 2, removed: 0, edits: [turn1Edit, turn2Edit] };

    const agentAnswers = [
      deferred<ChangesAgentResult | null>(),
      deferred<ChangesAgentResult | null>(),
      deferred<ChangesAgentResult | null>(),
    ];
    let agentCall = 0;
    const bridge = {
      changesAgent: () => agentAnswers[agentCall++]!.promise,
      changesDiff: async () => null,
      closeChanges: vi.fn(),
      copyText: vi.fn(),
    };
    const props = {
      bridge, hostId: "h", paneId: "p-tool-rollover", folder: "/repo", kind: "claude",
      working: true, agentName: "Claude", onSendReviewPrompt: vi.fn(() => true),
    };
    const host = new HookHost(ChangesView, props);
    host.render();
    agentAnswers[0]!.resolve(makeAgentResult({
      paneId: props.paneId,
      tools: { kind: "read", changes: { ...emptyToolChanges, thisTurn: [turn1File], session: [turn1File], turnCount: 1 } },
    }));
    await settle();

    // Open "This turn" for a.ts and comment on Turn 1's added line.
    invoke(elements(host.tree).find(e => e.props["data-item"] === "turn|" + path));
    const diffProps = () => elements(host.tree).find(e => e.type === DiffView)!.props;
    const review = diffProps().review as Review;
    const store = review.store;
    store.compose(
      String(diffProps().source),
      diffProps().index as DiffCommentIndex,
      1,
      1,
      false,
      diffProps().editKeys as readonly (string | null)[],
    );
    store.type("First method only");
    store.save();
    host.render();
    expect(store.snapshot().batch.comments[0]?.status).toBe("anchored");
    expect(reviewPlan(store.snapshot().batch).prompt).toContain("Turn 1");

    // Turn 2 finishes with a different Edit call adding the same "return null" line in method B.
    host.render({ ...props, working: false });
    agentAnswers[1]!.resolve(makeAgentResult({
      paneId: props.paneId,
      tools: { kind: "read", changes: { ...emptyToolChanges, thisTurn: [turn2File], session: [sessionBoth], turnCount: 2 } },
    }));
    await settle();

    // Open tool detail rebuilt immediately to Turn 2, and Turn 1 comment stayed outdated (never relocated to Turn 2).
    expect(JSON.stringify(diffProps().document)).toContain("Turn 2");
    expect(JSON.stringify(diffProps().document)).toContain("method B");
    expect(store.snapshot().batch.comments[0]).toMatchObject({ status: "outdated", text: "First method only" });
    expect(reviewPlan(store.snapshot().batch).prompt).toBe("");

    // Reopening "This turn" keeps the Turn 1 comment outdated.
    invoke(elements(host.tree).find(e => e.props["aria-label"] === "Back to Changes"));
    invoke(elements(host.tree).find(e => e.props["data-item"] === "turn|" + path));
    expect(store.snapshot().batch.comments[0]).toMatchObject({ status: "outdated", text: "First method only" });

    // Open "This session" containing both calls and comment on both method A (row 1) and method B (row 3).
    invoke(elements(host.tree).find(e => e.props["data-item"] === "session|" + path));
    const sessionDiff = diffProps();
    const sessionKeys = sessionDiff.editKeys as readonly (string | null)[];
    const sessionIndex = sessionDiff.index as DiffCommentIndex;
    store.compose(String(sessionDiff.source), sessionIndex, 1, 1, false, sessionKeys);
    store.type("Session method A");
    store.save();
    store.compose(String(sessionDiff.source), sessionIndex, 3, 3, false, sessionKeys);
    store.type("Session method B");
    store.save();
    host.render();
    expect(store.snapshot().batch.comments.slice(1).map(c => c.status)).toEqual(["anchored", "anchored"]);

    // When a later session read drops Turn 1's call and retains only Turn 2's call,
    // Session method A becomes outdated (never moves onto Turn 2) while Session method B stays sendable.
    host.render({ ...props, working: true });
    host.render({ ...props, working: false });
    agentAnswers[2]!.resolve(makeAgentResult({
      paneId: props.paneId,
      tools: { kind: "read", changes: { ...emptyToolChanges, thisTurn: [turn2File], session: [turn2File], turnCount: 2 } },
    }));
    await settle();
    expect(store.snapshot().batch.comments[1]).toMatchObject({ status: "outdated", text: "Session method A" });
    expect(store.snapshot().batch.comments[2]?.status).not.toBe("outdated");
    expect(reviewPlan(store.snapshot().batch).prompt).toContain("Session method B");
    expect(reviewPlan(store.snapshot().batch).prompt).not.toContain("Session method A");
    expect(reviewPlan(store.snapshot().batch).prompt).not.toContain("First method only");
    store.clearAll();
    host.unmount();
  });

  it("closes a reverted working-tree detail on turn completion and gates send/copy during delayed push refresh", async () => {
    const path = "src/a.ts";
    const statusWithFile: GitFolderStatus = {
      top: "/repo", head: { kind: "branch", name: "main" },
      files: [gitFileChange(path, " ", "M", { added: 2, removed: 1 })], cut: false,
    };
    const cleanStatus: GitFolderStatus = { ...statusWithFile, files: [] };
    const diffAnswer = (value: string): ChangesDiffResult => ({
      kind: "text",
      text: {
        parts: [{
          title: "Not staged",
          text: `diff --git a/${path} b/${path}\n--- a/${path}\n+++ b/${path}\n@@ -4,2 +10,3 @@\n-before\n+${value}\n+more\n after\n`,
        }],
        cut: false,
      },
      bound: 256 * 1_024,
    });

    const agentAnswers = [
      deferred<ChangesAgentResult | null>(),
      deferred<ChangesAgentResult | null>(),
      deferred<ChangesAgentResult | null>(),
      deferred<ChangesAgentResult | null>(),
    ];
    const diffAnswers = [
      deferred<ChangesDiffResult | null>(),
      deferred<ChangesDiffResult | null>(),
    ];
    let agentCall = 0;
    let diffCall = 0;
    const listeners = new Set<(event: { hostId: string; paneId: string; folder: string }) => void>();
    const bridge = {
      changesAgent: () => agentAnswers[agentCall++]!.promise,
      changesDiff: () => diffAnswers[diffCall++]!.promise,
      closeChanges: vi.fn(),
      copyText: vi.fn(),
      onChangesUpdated: (listener: (event: { hostId: string; paneId: string; folder: string }) => void) => {
        listeners.add(listener);
        return () => { listeners.delete(listener); };
      },
    };
    const send = vi.fn(() => true);
    const props = {
      bridge, hostId: "h", paneId: "p-stale-guard", folder: "/repo", kind: "claude",
      working: true, agentName: "Claude", onSendReviewPrompt: send as ((prompt: string) => boolean) | undefined,
    };
    const host = new HookHost(ChangesView, props);
    host.render();
    agentAnswers[0]!.resolve(makeAgentResult({
      paneId: props.paneId,
      git: { kind: "read", read: { kind: "repository", status: statusWithFile } },
    }));
    await settle();

    // Open working-tree file diff, queue one comment, and type a second unsaved comment.
    invoke(elements(host.tree).find(e => e.props["data-item"] === "git|" + path));
    diffAnswers[0]!.resolve(diffAnswer("fresh"));
    await settle();
    const diffProps = () => elements(host.tree).find(e => e.type === DiffView)!.props;
    const store = (diffProps().review as Review).store;
    const index = diffProps().index as DiffCommentIndex;
    store.compose("git|" + path, index, 5, 5);
    store.type("queued comment");
    store.save();
    store.compose("git|" + path, index, 4, 4);
    store.type("unsaved during push");
    host.render();

    // 1. Trigger push refresh and hold the replacement diff response.
    for (const listener of listeners) listener({ hostId: "h", paneId: props.paneId, folder: "/repo" });
    await settle();
    // Even while changesAgent is still pending, immediate send and tray send are gated.
    expect((elements(host.tree).find(e => e.type === ReviewTray)!.props.loading)).toBe(true);
    expect((diffProps().review as Review).busy).toBe(true);

    // Resolve changesAgent with the file still modified -> opens replacement diff (held in loading state).
    agentAnswers[1]!.resolve(makeAgentResult({
      paneId: props.paneId,
      git: { kind: "read", read: { kind: "repository", status: statusWithFile } },
    }));
    await settle();

    // Detached CommentEditor keeps typed text and gates BOTH button and Shift+Cmd+Enter.
    const detachedEditorEl = () => elements(host.tree).find(e => e.type === CommentEditor)!;
    const editorHost = new HookHost(CommentEditor, detachedEditorEl().props as { review: Review; editor: NonNullable<ReturnType<DiffCommentsStore["snapshot"]>["editor"]> });
    editorHost.render();
    expect(button(editorHost.tree, "Send now")?.props.disabled).toBe(true);
    invoke(button(editorHost.tree, "Send now"));
    invoke(find(editorHost.tree, "div", "diff-editor"), "onKeyDown", key("Enter", { metaKey: true, shiftKey: true }));
    expect(send).not.toHaveBeenCalled();
    expect(store.snapshot().editor?.draft.text).toBe("unsaved during push");
    editorHost.unmount();

    // Same gate applies on the copy-only fallback path (no send callback).
    host.render({ ...props, onSendReviewPrompt: undefined });
    const copyEditorHost = new HookHost(CommentEditor, detachedEditorEl().props as { review: Review; editor: NonNullable<ReturnType<DiffCommentsStore["snapshot"]>["editor"]> });
    copyEditorHost.render();
    expect(button(copyEditorHost.tree, "Copy review prompt")?.props.disabled).toBe(true);
    invoke(button(copyEditorHost.tree, "Copy review prompt"));
    invoke(find(copyEditorHost.tree, "div", "diff-editor"), "onKeyDown", key("Enter", { metaKey: true, shiftKey: true }));
    expect(bridge.copyText).not.toHaveBeenCalled();
    expect(store.snapshot().editor?.draft.text).toBe("unsaved during push");
    copyEditorHost.unmount();

    // Restore send callback and resolve replacement diff with changed line -> draft becomes outdated, never sent.
    host.render({ ...props, onSendReviewPrompt: send });
    diffAnswers[1]!.resolve(diffAnswer("replaced"));
    await settle();
    expect(store.snapshot().editor?.draft).toMatchObject({ text: "unsaved during push", status: "outdated" });
    expect(send).not.toHaveBeenCalled();

    // 2. Turn finishes (working: true -> false) without any Git push notification and file was reverted.
    host.render({ ...props, working: false });
    await settle();
    agentAnswers[2]!.resolve(makeAgentResult({
      paneId: props.paneId,
      git: { kind: "read", read: { kind: "repository", status: cleanStatus } },
    }));
    await settle();

    // Stale working-tree detail closes cleanly back to list; no stale DiffView rows remain.
    expect(elements(host.tree).some(e => e.props["data-testid"] === "changes-list")).toBe(true);
    expect(elements(host.tree).find(e => e.type === DiffView)).toBeUndefined();
    expect(store.snapshot().batch.comments[0]).toMatchObject({ text: "queued comment", status: "outdated" });
    expect(store.snapshot().editor?.draft).toMatchObject({ text: "unsaved during push", status: "outdated" });
    expect(reviewPlan(store.snapshot().batch).prompt).toBe("");
    store.clearAll();
    host.unmount();
  });

  it("bounds the review dock by pane height and preserves primary shortcut/hover contrast in changes.css", () => {
    const css = readFileSync(new URL("../src/renderer/styles/changes.css", import.meta.url), "utf8");
    expect(css).not.toContain("vh");
    expect(css).toMatch(/\.review-dock\s*\{[^}]*max-height:\s*\d+%/);
    expect(css).toMatch(/\.review-bar\s*\{[^}]*flex:\s*none/);
    expect(css).toMatch(/\.review-btn\.primary\s+kbd\s*\{\s*opacity:\s*1;\s*\}/);
    expect(css).not.toContain("#3A78F0");
  });
});
