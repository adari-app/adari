// The menu above the Mac's message box, on the real Composer (the small hooks
// host, a fake bridge): "/" typed first into the empty box opens the agent's
// list (Codex's "$" its skills), typing on filters it, Up and Down move,
// Return or Tab or a click picks, Esc closes it and leaves the text; a pick
// puts the character, the name and one space in the box and sends nothing.
// No menu for a shell pane, an agent with no row, or while something is
// attached; main is asked for the folder rows only once the character is
// typed.

import { beforeEach, describe, expect, it, vi } from "vitest";

import { decodeSessionTopology } from "../src/main/herdr/wire";
import type { HostView } from "../src/shared/ipc-contract";
import type { SidebarRow } from "../src/shared/sidebar-model";
import { elements, find, HookHost } from "./support/fake-hooks";

vi.mock("react", async (importOriginal) => {
  const actual = await importOriginal<typeof import("react")>();
  const { fakeReact } = await import("./support/fake-hooks");
  return { ...actual, ...fakeReact, default: { ...actual, ...fakeReact } };
});

const { ChatView } = await import("../src/renderer/chat/ChatView");
const { Composer } = await import("../src/renderer/components/MainPane");
const { composerDrafts, draftKey } = await import("../src/renderer/components/composer-drafts");
const { pendingMessages } = await import("../src/renderer/chat/chat-state");
const { commandRows } = await import("../src/renderer/chat/command-rows");
const { slashMenuEntries } = await import("../src/renderer/chat/slash-menu-entries");

let sent: string[] = [];
let asked: [string, string, string][] = [];
let answer: { name: string; description: string }[] | null = null;

beforeEach(() => {
  sent = [];
  asked = [];
  answer = null;
  composerDrafts.clear();
  commandRows.clear();
  pendingMessages.clear();
  slashMenuEntries.clear();
  vi.stubGlobal("window", {
    herdrDesktop: {
      sendToPane: (_h: string, _p: string, text: string) => {
        sent.push(text);
        return Promise.resolve();
      },
      slashEntries: (hostId: string, paneId: string, character: string) => {
        asked.push([hostId, paneId, character]);
        return Promise.resolve(answer);
      },
      copyText: () => undefined,
    },
  });
});

const flush = async (): Promise<void> => {
  for (let i = 0; i < 6; i += 1) await new Promise((resolve) => setTimeout(resolve, 0));
};

function hostOf(agent: string | null): HostView {
  const topology = decodeSessionTopology({
    version: "0.9.5",
    protocol: 22,
    workspaces: [],
    tabs: [],
    panes: [{ pane_id: "w1:p1", terminal_id: "t1", workspace_id: "w1", tab_id: "w1:t1", focused: false, agent_status: "idle", ...(agent === null ? {} : { agent }), revision: 1 }],
    layouts: [],
    agents: agent === null ? [] : [{ pane_id: "w1:p1", agent, agent_status: "idle", agent_session: { source: `herdr:${agent}`, agent, kind: "id", value: "s-1" } }],
  });
  return { id: "mac-mini", name: "Mac mini", state: "connected", topology, run: { connection: 1, arrivals: { "w1:p1": 1 } } } as unknown as HostView;
}

const rowOf = (kind: string | null) => ({ paneID: "w1:p1", name: "Notes", workspaceLabel: "notes", kind: kind ?? undefined, isAgent: kind !== null, status: "idle" }) as unknown as SidebarRow;
const key = draftKey("mac-mini", "w1:p1");

function box(agent: string | null) {
  const ui = new HookHost(Composer as (props: object) => unknown, { host: hostOf(agent), row: rowOf(agent) });
  ui.render();
  const textarea = () => find(ui.tree, "textarea")!;
  const value = () => textarea().props["value"] as string;
  const type = (next: string) => (textarea().props["onChange"] as (e: unknown) => void)({ target: { value: next } });
  /** Types each character in turn, as a person does. */
  const typeOn = (characters: string) => {
    for (const character of characters) type(value() + character);
  };
  const press = (name: string, extra: object = {}) => {
    const event = {
      key: name,
      shiftKey: false,
      metaKey: false,
      ctrlKey: false,
      altKey: false,
      repeat: false,
      defaultPrevented: false,
      nativeEvent: { isComposing: false },
      preventDefault() {
        this.defaultPrevented = true;
      },
      stopPropagation: () => undefined,
      ...extra,
    };
    (textarea().props["onKeyDown"] as (e: unknown) => void)(event);
    return event;
  };
  const release = (name: string) => (textarea().props["onKeyUp"] as (e: unknown) => void)({ key: name });
  const blur = () => (textarea().props["onBlur"] as () => void)();
  const menu = () => find(ui.tree, "div", "slash-menu");
  const rows = () => elements(ui.tree).filter((e) => e.type === "div" && typeof e.props["className"] === "string" && (e.props["className"] as string).startsWith("sm-row"));
  const rowNames = () => rows().map((row) => (elements(row).find((e) => e.props["className"] === "sm-n")?.props["children"] as string) ?? "");
  const marked = () => rowNames()[rows().findIndex((row) => row.props["className"] === "sm-row on")];
  return { ui, value, type, typeOn, press, release, blur, menu, rows, rowNames, marked };
}

describe("file mentions alongside slash commands", () => {
  it("filters, navigates, picks, and consumes held Return without sending", async () => {
    const files = vi.fn(async () => ["a.ts", "src/b.ts", "c.md"]);
    window.herdrDesktop.fileIndex = files;
    const b = box("claude");
    b.typeOn("a@b ");
    expect(files).not.toHaveBeenCalled();
    b.typeOn("@");
    await flush();
    expect(b.rowNames()).toEqual(["a.ts", "b.ts", "c.md"]);
    b.press("ArrowUp");
    expect(b.marked()).toBe("c.md");
    b.press("ArrowDown");
    b.press("ArrowDown");
    expect(b.press("Enter", { nativeEvent: { isComposing: true } }).defaultPrevented).toBe(false);
    expect(b.press("Enter").defaultPrevented).toBe(true);
    expect(b.value()).toBe("a@b @src/b.ts ");
    expect(b.press("Enter", { repeat: true }).defaultPrevented).toBe(true);
    b.release("Enter");
    b.typeOn("@a");
    await flush();
    expect(b.press("Tab").defaultPrevented).toBe(true);
    expect(b.value()).toBe("a@b @src/b.ts @a.ts ");
    b.typeOn("@");
    await flush();
    (b.rows()[2]!.props.onClick as () => void)();
    expect(b.value()).toContain("@c.md ");
    b.typeOn("@");
    expect(b.press("Escape").defaultPrevented).toBe(true);
    expect(b.rows()).toEqual([]);
    expect(asked).toEqual([]);
    expect(sent).toEqual([]);
    b.ui.unmount();
  });

  it("ignores paste and composition and drops late results on blur", async () => {
    const files = vi.fn(async () => ["file"]);
    window.herdrDesktop.fileIndex = files;
    const b = box("claude");
    const change = find(b.ui.tree, "textarea")!.props.onChange as (event: object) => void;
    for (const nativeEvent of [{ isComposing: true }, { inputType: "insertFromPaste" }]) {
      change({ target: { value: "@" }, nativeEvent });
      b.type("");
    }
    expect(files).not.toHaveBeenCalled();
    b.typeOn("@");
    b.blur();
    await flush();
    expect(b.rows()).toEqual([]);
    b.type("");
    b.typeOn("/comp");
    expect(b.marked()).toBe("/compact");
    b.ui.unmount();
  });

  it("opens the File Mention menu on type-to-focus @ for empty and whitespace-terminated drafts, but not on restored or pasted drafts", async () => {
    const files = vi.fn(async () => ["src/foo.ts", "src/bar.ts"]);
    const keyListeners: ((event: unknown) => void)[] = [];
    const doc = {
      activeElement: null as unknown,
      addEventListener: () => undefined,
      removeEventListener: () => undefined,
    };
    const neutral = { tagName: "DIV", isContentEditable: false, closest: () => null };
    const caretCalls: [number, number][] = [];
    const fakeTextarea = {
      tagName: "TEXTAREA",
      disabled: false,
      readOnly: false,
      style: {} as Record<string, string>,
      scrollHeight: 24,
      focus: () => {
        doc.activeElement = fakeTextarea;
      },
      setSelectionRange: (start: number, end: number) => {
        caretCalls.push([start, end]);
      },
      closest: () => null,
    };
    const fakeArea = {
      querySelector: (selector: string) => (selector === ".cmp textarea" ? fakeTextarea : null),
    };
    const fakeChatRoot = {
      isConnected: true,
      closest: (selector: string) => (selector === ".chat-area" ? fakeArea : null),
    };

    vi.stubGlobal("document", doc);
    vi.stubGlobal("requestAnimationFrame", (fn: () => void) => fn());
    vi.stubGlobal("window", {
      innerHeight: 900,
      addEventListener: (type: string, fn: (event: unknown) => void) => {
        if (type === "keydown") keyListeners.push(fn);
      },
      removeEventListener: (type: string, fn: (event: unknown) => void) => {
        const at = keyListeners.indexOf(fn);
        if (type === "keydown" && at >= 0) keyListeners.splice(at, 1);
      },
      getSelection: () => ({ isCollapsed: true, toString: () => "" }),
      herdrDesktop: {
        sendToPane: (_h: string, _p: string, text: string) => {
          sent.push(text);
          return Promise.resolve();
        },
        slashEntries: () => Promise.resolve(null),
        fileIndex: files,
        copyText: () => undefined,
        openChat: () => undefined,
        closeChat: () => undefined,
        setChatFollowing: () => undefined,
        onChatUpdate: () => () => undefined,
      },
    });

    const host = hostOf("claude");
    const row = rowOf("claude");
    const composerHost = new HookHost(Composer as (props: object) => unknown, { host, row });
    composerHost.render();
    (find(composerHost.tree, "textarea")!.props.ref as { current: unknown }).current = fakeTextarea;
    composerHost.render();

    const chatComponent = (typeof ChatView === "function" ? ChatView : (ChatView as unknown as { type: (props: object) => unknown }).type) as (props: object) => unknown;
    const chatHost = new HookHost(chatComponent, { host, row, keysActive: true, covered: false, mac: true });
    try {
      chatHost.render();
      const chatRootEl = elements(chatHost.tree).find((el) => el.type === "div" && typeof el.props.ref === "object" && el.props.ref !== null);
      (chatRootEl!.props.ref as { current: unknown }).current = fakeChatRoot;

      const rowsOf = () =>
        elements(composerHost.tree)
          .filter((e) => e.type === "div" && typeof e.props["className"] === "string" && (e.props["className"] as string).startsWith("sm-row"))
          .map((r) => (elements(r).find((e) => e.props["className"] === "sm-n")?.props["children"] as string) ?? "");
      const textareaEl = () => find(composerHost.tree, "textarea")!;
      const dispatchKey = (keyChar: string) => {
        const event = {
          key: keyChar,
          metaKey: false,
          ctrlKey: false,
          altKey: false,
          shiftKey: false,
          isComposing: false,
          preventDefault: vi.fn(),
        };
        for (const listener of keyListeners.slice()) listener(event);
        return event;
      };

      // 1. Empty draft: click non-editable area, type @ via type-to-focus, then f directly in textarea.
      doc.activeElement = neutral;
      const atEvent = dispatchKey("@");
      expect(atEvent.preventDefault).toHaveBeenCalledOnce();
      expect(doc.activeElement).toBe(fakeTextarea);
      expect(textareaEl().props["value"]).toBe("@");
      expect(caretCalls.at(-1)).toEqual([1, 1]);
      await flush();
      expect(files).toHaveBeenCalledTimes(1);
      expect(rowsOf()).toEqual(["foo.ts", "bar.ts"]);

      (textareaEl().props["onChange"] as (e: unknown) => void)({ target: { value: "@f", selectionStart: 2 }, nativeEvent: { inputType: "insertText", isComposing: false } });
      await flush();
      expect(textareaEl().props["value"]).toBe("@f");
      expect(rowsOf()).toEqual(["foo.ts"]);

      // 2. Whitespace-terminated draft: blur back to neutral area and type @ via type-to-focus.
      (textareaEl().props["onBlur"] as () => void)();
      await flush();
      files.mockClear();
      composerDrafts.edit(key, "review ");
      doc.activeElement = neutral;
      const wsEvent = dispatchKey("@");
      expect(wsEvent.preventDefault).toHaveBeenCalledOnce();
      expect(textareaEl().props["value"]).toBe("review @");
      expect(caretCalls.at(-1)).toEqual([8, 8]);
      await flush();
      expect(files).toHaveBeenCalledTimes(1);
      expect(rowsOf()).toEqual(["foo.ts", "bar.ts"]);

      // 3. Restored draft and pasted text must NOT open the @ mention menu.
      (textareaEl().props["onBlur"] as () => void)();
      files.mockClear();
      composerDrafts.edit(key, "@restored");
      await flush();
      expect(files).not.toHaveBeenCalled();
      expect(rowsOf()).toEqual([]);

      composerDrafts.edit(key, "");
      (textareaEl().props["onChange"] as (e: unknown) => void)({ target: { value: "@", selectionStart: 1 }, nativeEvent: { inputType: "insertFromPaste", isComposing: false } });
      await flush();
      expect(files).not.toHaveBeenCalled();
      expect(rowsOf()).toEqual([]);
    } finally {
      chatHost.unmount();
      composerHost.unmount();
      vi.unstubAllGlobals();
    }
  });
});

describe("the menu opens and closes", () => {
  it('opens on "/" typed first into the empty box with the built-in rows at once, and asks main only then', async () => {
    const b = box("claude");
    expect(b.menu()).toBeUndefined();
    expect(asked).toEqual([]);
    b.typeOn("/");
    expect(b.menu()).toBeDefined();
    expect(b.rowNames().slice(0, 3)).toEqual(["/add-dir", "/advisor", "/auto-mode-setup"]);
    expect(b.rowNames()).not.toContain("/exit");
    expect(asked).toEqual([["mac-mini", "w1:p1", "/"]]);
    await flush();
    // The folder rows join when main answers.
    answer = [{ name: "ship-it", description: "Ship the branch" }];
    b.press("Escape");
    b.type("");
    b.typeOn("/");
    await flush();
    b.ui.render();
    expect(b.rowNames().at(-1)).toBe("/ship-it");
  });

  it("filters as you type on: names that start with it first, then names that hold it", () => {
    const b = box("claude");
    b.typeOn("/mod");
    expect(b.rowNames()).toEqual(["/model", "/auto-mode-setup"]);
    b.type("/comp");
    expect(b.rowNames()).toEqual(["/compact", "/autocompact"]);
    b.type("/zzzz");
    expect(b.menu()).toBeUndefined();
  });

  it("closes once the box holds a space, a second line, or no longer starts with the character", () => {
    const b = box("codex");
    b.typeOn("/mo");
    expect(b.menu()).toBeDefined();
    b.typeOn(" ");
    expect(b.menu()).toBeUndefined();
    b.type("/mo");
    expect(b.menu()).toBeUndefined();
    b.type("");
    b.typeOn("/");
    b.type("/\nx");
    expect(b.menu()).toBeUndefined();
    b.type("");
    b.typeOn("/");
    b.type("");
    expect(b.menu()).toBeUndefined();
  });

  it("never lists a command in the middle of a message", () => {
    const b = box("claude");
    b.typeOn("look at /");
    // Only skills there (main is asked for them, test/slash-word-menu.test.ts): no built-in command row.
    expect(b.menu()).toBeUndefined();
    b.type("/look");
    expect(b.menu()).toBeUndefined();
    expect(asked).toEqual([["mac-mini", "w1:p1", "/"]]);
  });

  it("none for a shell pane, an agent with no row, or while a picture is attached", () => {
    for (const agent of [null, "cursor", "opencode"]) {
      const b = box(agent);
      b.typeOn("/");
      expect(b.menu()).toBeUndefined();
    }
    composerDrafts.restore(key, "", [{ path: "/home/sam/.adari/uploads/a.png", name: "a.png", image: true }], []);
    const b = box("claude");
    b.typeOn("/");
    expect(b.menu()).toBeUndefined();
    expect(asked).toEqual([]);
  });
});

describe("the keys and a pick", () => {
  it("Down and Up move, Return picks: the character, the name and one space, nothing sent", () => {
    const b = box("claude");
    b.typeOn("/comp");
    expect(b.marked()).toBe("/compact");
    expect(b.press("ArrowDown").defaultPrevented).toBe(true);
    expect(b.marked()).toBe("/autocompact");
    b.press("ArrowUp");
    expect(b.marked()).toBe("/compact");
    b.press("ArrowDown");
    const enter = b.press("Enter");
    expect(enter.defaultPrevented).toBe(true);
    expect(b.value()).toBe("/autocompact ");
    expect(b.menu()).toBeUndefined();
    expect(sent).toEqual([]);
    expect(commandRows.forPane(key)).toEqual([]);
    expect(pendingMessages.forPane(key)).toEqual([]);
    // Then Send sends it as any message.
    b.typeOn("80");
    b.press("Enter");
    expect(sent).toEqual(["/autocompact 80"]);
  });

  it("a Return held on a pick: its repeats before the keyup do nothing; after the keyup a Return sends", () => {
    const b = box("claude");
    b.typeOn("/comp");
    b.press("Enter");
    expect(b.value()).toBe("/compact ");
    for (let i = 0; i < 2; i += 1) expect(b.press("Enter", { repeat: true }).defaultPrevented).toBe(true);
    expect(sent).toEqual([]);
    expect(commandRows.forPane(key)).toEqual([]);
    expect(b.value()).toBe("/compact ");
    b.release("Enter");
    b.press("Enter");
    expect(sent).toHaveLength(1);
    expect(sent[0]?.trim()).toBe("/compact");
  });

  it("a Tab held on a pick does nothing more; the box's blur frees the key", () => {
    const b = box("claude");
    b.typeOn("/comp");
    b.press("Tab");
    expect(b.value()).toBe("/compact ");
    expect(b.press("Tab", { repeat: true }).defaultPrevented).toBe(true);
    b.type("");
    b.typeOn("/comp");
    b.press("Enter");
    b.blur();
    // Focus left and came back: the next Return is a new press and sends.
    b.press("Enter", { repeat: true });
    expect(sent).toHaveLength(1);
  });

  it("Tab picks; a click picks", () => {
    const b = box("claude");
    b.typeOn("/mode");
    b.press("Tab");
    expect(b.value()).toBe("/model ");
    b.type("");
    b.typeOn("/rel");
    const row = b.rows()[0]!;
    const down = { defaultPrevented: false, preventDefault() { this.defaultPrevented = true; } };
    (row.props["onMouseDown"] as (e: unknown) => void)(down);
    expect(down.defaultPrevented).toBe(true);
    expect(b.value()).toBe("/release-notes ");
    expect(sent).toEqual([]);
  });

  it("Esc closes it and leaves the text; Return then sends as before", () => {
    const b = box("claude");
    b.typeOn("/clear");
    expect(b.press("Escape").defaultPrevented).toBe(true);
    expect(b.menu()).toBeUndefined();
    expect(b.value()).toBe("/clear");
    b.press("Enter");
    expect(sent).toEqual(["/clear"]);
  });

  it("Codex: $ lists only its skills from main, and a pick puts $name and a space", async () => {
    answer = [{ name: "release-notes-kit", description: "Writes release notes" }];
    const b = box("codex");
    b.typeOn("$");
    expect(asked).toEqual([["mac-mini", "w1:p1", "$"]]);
    await flush();
    b.ui.render();
    expect(b.rowNames()).toEqual(["$release-notes-kit"]);
    b.press("Enter");
    expect(b.value()).toBe("$release-notes-kit ");
    expect(sent).toEqual([]);
    // Its "/" lists its commands and no skill.
    b.type("");
    b.typeOn("/");
    expect(b.rowNames()).toContain("/model");
    expect(b.rowNames()).not.toContain("/release-notes-kit");
  });

  it("Grok: the list main has from its newest update line", async () => {
    answer = [
      { name: "compact", description: "Shrink the history" },
      { name: "always-approve", description: "Skip the questions" },
    ];
    const b = box("grok");
    b.typeOn("/");
    await flush();
    b.ui.render();
    expect(b.rowNames()).toEqual(["/compact", "/always-approve"]);
  });

  it("Antigravity CLI: / opens built-in commands and skills from main; $ and middle-of-message open nothing", async () => {
    answer = [
      { name: "home-skill", description: "From home" },
      { name: "project-skill", description: "From project" },
    ];
    const b = box("agy");
    b.typeOn("$");
    expect(b.menu()).toBeUndefined();
    expect(asked).toEqual([]);
    b.type("");
    b.typeOn("look at /");
    expect(b.menu()).toBeUndefined();
    expect(asked).toEqual([]);
    b.type("");
    b.typeOn("/");
    expect(asked).toEqual([["mac-mini", "w1:p1", "/"]]);
    expect(b.menu()).toBeDefined();
    expect(b.rowNames().slice(0, 3)).toEqual(["/add-dir", "/agents", "/artifact"]);
    expect(b.rowNames()).not.toContain("/exit");
    expect(b.rowNames()).not.toContain("/logout");
    await flush();
    b.ui.render();
    expect(b.rowNames().slice(-2)).toEqual(["/home-skill", "/project-skill"]);
    b.typeOn("project-");
    expect(b.rowNames()).toEqual(["/project-skill"]);
    b.press("Enter");
    expect(b.value()).toBe("/project-skill ");
    expect(sent).toEqual([]);
  });
});

describe("the rows read are the pane's as it is now", () => {
  /** design's Claude Code in w1:p1, with its session, folder and connection as given. */
  function hostAs(session: string, cwd: string, connection = 1, agent = "claude"): HostView {
    const topology = decodeSessionTopology({
      version: "0.9.5",
      protocol: 22,
      workspaces: [],
      tabs: [],
      panes: [{ pane_id: "w1:p1", terminal_id: "t1", workspace_id: "w1", tab_id: "w1:t1", focused: false, agent_status: "idle", agent, cwd, revision: 1 }],
      layouts: [],
      agents: [{ pane_id: "w1:p1", agent, agent_status: "idle", cwd, agent_session: { source: `herdr:${agent}`, agent, kind: "id", value: session } }],
    });
    return { id: "mac-mini", name: "Mac mini", state: "connected", topology, run: { connection, arrivals: { "w1:p1": 1 } } } as unknown as HostView;
  }
  const mine = { name: "tidy-notes", description: "Tidy the notes folder" };
  /** The bridge answers each question when told to (`replies`, oldest first). */
  function heldBridge() {
    const replies: ((entries: { name: string; description: string }[] | null) => void)[] = [];
    vi.stubGlobal("window", {
      herdrDesktop: {
        sendToPane: () => Promise.resolve(),
        slashEntries: () => new Promise((resolve) => replies.push(resolve)),
        copyText: () => undefined,
      },
    });
    return replies;
  }
  function open<P>(ui: HookHost<P>) {
    const textarea = () => find(ui.tree, "textarea")!;
    (textarea().props["onChange"] as (e: unknown) => void)({ target: { value: "/" } });
    ui.render();
    return elements(ui.tree)
      .filter((e) => e.type === "div" && typeof e.props["className"] === "string" && (e.props["className"] as string).startsWith("sm-row"))
      .map((row) => (elements(row).find((e) => e.props["className"] === "sm-n")?.props["children"] as string) ?? "");
  }
  function close<P>(ui: HookHost<P>) {
    (find(ui.tree, "textarea")!.props["onChange"] as (e: unknown) => void)({ target: { value: "" } });
    ui.render();
  }

  for (const [what, next] of [
    ["the agent's session", hostAs("s-2", "/home/sam/notes")],
    ["the pane's folder", hostAs("s-1", "/home/sam/other")],
    ["the connection", hostAs("s-1", "/home/sam/notes", 2)],
    ["the agent", hostAs("s-1", "/home/sam/notes", 1, "codex")],
  ] as const) {
    it(`rows read before are not shown after ${what} changed`, async () => {
      const replies = heldBridge();
      const row = rowOf("claude");
      const ui = new HookHost(Composer as (props: object) => unknown, { host: hostAs("s-1", "/home/sam/notes"), row });
      ui.render();
      open(ui);
      replies.shift()!([mine]);
      await flush();
      ui.render();
      expect(open(ui)).toContain("/tidy-notes");
      close(ui);
      ui.render({ host: next, row: { ...row, kind: next.topology!.agents[0]!.agent } as SidebarRow });
      expect(open(ui)).not.toContain("/tidy-notes");
    });
  }

  it("a late reply asked for the old session is dropped", async () => {
    const replies = heldBridge();
    const row = rowOf("claude");
    const ui = new HookHost(Composer as (props: object) => unknown, { host: hostAs("s-1", "/home/sam/notes"), row });
    ui.render();
    open(ui);
    close(ui);
    ui.render({ host: hostAs("s-2", "/home/sam/notes"), row });
    open(ui);
    // The old question's answer comes now: not the pane's any more.
    replies.shift()!([mine]);
    await flush();
    ui.render();
    expect(open(ui)).not.toContain("/tidy-notes");
    // The new one's answer counts.
    replies.shift()!([{ name: "release-notes", description: "Write release notes" }]);
    await flush();
    ui.render();
    expect(open(ui)).toContain("/release-notes");
  });

  it("a reply of nothing leaves only the built-in rows", async () => {
    const replies = heldBridge();
    const row = rowOf("claude");
    const ui = new HookHost(Composer as (props: object) => unknown, { host: hostAs("s-1", "/home/sam/notes"), row });
    ui.render();
    open(ui);
    replies.shift()!([mine]);
    await flush();
    ui.render();
    expect(open(ui)).toContain("/tidy-notes");
    close(ui);
    open(ui);
    replies.shift()!(null);
    await flush();
    ui.render();
    const rows = open(ui);
    expect(rows).not.toContain("/tidy-notes");
    expect(rows).toContain("/compact");
  });
});

describe("Claude Code's plugins' rows join the open menu", () => {
  it("rows that arrive while the menu is open come after the person's own, the menu staying open and the marked row where it was", async () => {
    const calls: unknown[][] = [];
    let plugins: ((entries: { name: string; description: string; plugin?: string }[] | null) => void) | null = null;
    const mine = { name: "about-reports", description: "Where the reports are kept" };
    vi.stubGlobal("window", {
      herdrDesktop: {
        sendToPane: () => Promise.resolve(),
        // The first answer has the person's own rows and says more is coming; asked again, it answers once the
        // plugins' read ends.
        slashEntries: (...args: unknown[]) => {
          calls.push(args);
          if (args[4] !== true) return Promise.resolve({ entries: [mine], more: true });
          return new Promise((resolve) => (plugins = resolve));
        },
        copyText: () => undefined,
      },
    });
    const b = box("claude");
    b.typeOn("/rep");
    await flush();
    b.ui.render();
    const before = b.rowNames();
    expect(before).toEqual(["/about-reports"]);
    expect(calls).toEqual([
      ["mac-mini", "w1:p1", "/"],
      ["mac-mini", "w1:p1", "/", false, true],
    ]);
    // The last row is marked: a row arriving after it is the one place it could move to.
    b.press("ArrowDown");
    const marked = b.marked();
    expect(marked).toBe("/about-reports");
    plugins!([mine, { name: "acme:report", description: "Writes the weekly report", plugin: "acme" }]);
    await flush();
    b.ui.render();
    expect(b.menu()).toBeDefined();
    expect(b.rowNames()).toEqual([...before, "/acme:report"]);
    expect(b.marked()).toBe(marked);
    // Asked twice in all: the arrival asks nothing more.
    expect(calls).toHaveLength(2);
  });

  it("a menu closed before the plugins' rows arrive stays closed", async () => {
    let plugins: ((entries: { name: string; description: string; plugin?: string }[] | null) => void) | null = null;
    vi.stubGlobal("window", {
      herdrDesktop: {
        sendToPane: () => Promise.resolve(),
        slashEntries: (...args: unknown[]) =>
          args[4] !== true ? Promise.resolve({ entries: [], more: true }) : new Promise((resolve) => (plugins = resolve)),
        copyText: () => undefined,
      },
    });
    const b = box("claude");
    b.typeOn("/");
    await flush();
    b.press("Escape");
    expect(b.menu()).toBeUndefined();
    plugins!([{ name: "acme:report", description: "Writes the weekly report", plugin: "acme" }]);
    await flush();
    b.ui.render();
    expect(b.menu()).toBeUndefined();
    expect(b.value()).toBe("/");
  });
});
