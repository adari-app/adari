// A very long paste becomes a file on the Mac. Plain text of 32,768 UTF-8
// bytes or more pasted into an agent's box does not go into the box: it is one
// attachment, "pasted-text.txt" (the next in the same message
// "pasted-text-2.txt"), shown, removed, sent and cleaned up as a picked text
// file is, by the same limits, refusals and notes. Paste and Match Style keeps
// it text, as does a paste under the threshold, a shell's box and a box
// answering the agent's card. On the Mac the Edit menu's item marks the
// focused box before its paste (no key is remembered); off the Mac the
// editor's own Ctrl+Shift+V marks its one keystroke. The note says once what happened and how to have
// the text in the box. The real Composer runs on the small hooks host with a
// fake bridge that uploads and sends.

import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

import type { HostView } from "../src/shared/ipc-contract";
import type { SidebarRow } from "../src/shared/sidebar-model";
import { attachmentText, isLongPaste, joinedMessage, longPasteBytes, longPasteText, maxUploadBytes, pastedTextName, residentText } from "../src/shared/attachments";
import { HookHost, elements } from "./support/fake-hooks";

vi.mock("react", async (importOriginal) => {
  const actual = await importOriginal<typeof import("react")>();
  const { fakeReact } = await import("./support/fake-hooks");
  const hooks = { ...fakeReact, useLayoutEffect: fakeReact.useEffect };
  return { ...actual, ...hooks, default: { ...actual, ...hooks } };
});

const { Composer } = await import("../src/renderer/components/MainPane");
const { composerDrafts, draftKey } = await import("../src/renderer/components/composer-drafts");
const { matchStyleKeys, matchStyleLabel, pasteBecomesFile } = await import("../src/renderer/components/attachments");
const { pasteStyle, pasteStyleBoundMs, PasteStyleMark } = await import("../src/renderer/components/paste-style");
const { composerSettings } = await import("../src/renderer/components/composer-settings");

const key = draftKey("mac-mini", "w1:p1");
const folder = "/Users/fixture/.adari-attachments-0123456789abcdef0123456789abcdef";
let uploads: { extension: string; data: Uint8Array; resolve: (path: string) => void }[] = [];
let discards: string[] = [];
let sent: string[] = [];

beforeEach(() => {
  uploads = [];
  discards = [];
  sent = [];
  composerDrafts.clear();
  composerSettings.setMac(true);
  vi.stubGlobal("window", {
    herdrDesktop: {
      sendToPane: (_h: string, _p: string, text: string) => {
        sent.push(text);
        return Promise.resolve();
      },
      uploadAttachment: (_hostId: string, data: Uint8Array, extension: string) =>
        new Promise((resolve) => uploads.push({ extension, data, resolve: (path) => resolve({ path, byteCount: data.byteLength }) })),
      discardAttachment: (_hostId: string, path: string) => {
        discards.push(path);
        return Promise.resolve();
      },
      copyText: () => undefined,
    },
    innerWidth: 1200,
    innerHeight: 800,
    addEventListener: () => undefined,
    removeEventListener: () => undefined,
    getSelection: () => null,
  });
  vi.stubGlobal("document", { body: { classList: { add: () => undefined } }, activeElement: null, fonts: { ready: Promise.resolve() } });
  vi.stubGlobal("ResizeObserver", class { observe(): void {} disconnect(): void {} });
});

afterEach(() => {
  pasteStyle.end();
  vi.useRealTimers();
  vi.unstubAllGlobals();
});

/** A focusable element as the mark sees it: its listeners, and a way to fire blur or paste at it. */
function element() {
  const listeners = new Map<string, Set<() => void>>();
  return {
    addEventListener: (type: string, listener: () => void) => {
      if (!listeners.has(type)) listeners.set(type, new Set());
      listeners.get(type)!.add(listener);
    },
    removeEventListener: (type: string, listener: () => void) => listeners.get(type)?.delete(listener),
    fire: (type: string) => {
      for (const listener of Array.from(listeners.get(type) ?? [])) listener();
    },
    listening: () => [...listeners.values()].reduce((count, set) => count + set.size, 0),
  };
}

const flush = async (): Promise<void> => {
  for (let i = 0; i < 20; i += 1) await Promise.resolve();
  await new Promise((resolve) => setTimeout(resolve, 0));
  for (let i = 0; i < 20; i += 1) await Promise.resolve();
};

const host = { id: "mac-mini", name: "Mac mini", state: "connected" } as HostView;
const agentRow = { paneID: "w1:p1", name: "claude 1", workspaceLabel: "ops", isAgent: true, kind: "claude", status: "idle", glyph: "idle" } as SidebarRow;
const shellRow = { paneID: "w1:p1", name: "zsh", workspaceLabel: "ops", isAgent: false, kind: "", status: "idle", glyph: "shell" } as unknown as SidebarRow;

/** Invented text of exactly `bytes` UTF-8 bytes (ASCII lines). */
const textOf = (bytes: number): string => {
  const line = "an invented log line for the widget build, nothing real\n";
  return line.repeat(Math.ceil(bytes / line.length)).slice(0, bytes);
};

function composer(row: SidebarRow = agentRow) {
  const ui = new HookHost(Composer as (p: object) => unknown, { host, row });
  ui.render();
  const textarea = () => elements(ui.tree).find((e) => e.type === "textarea")!;
  // The box's own element: what a paste and a key arrive at, and what has focus.
  const box = element();
  const paste = (text: string) => {
    const event = {
      currentTarget: box,
      defaultPrevented: false,
      clipboardData: { types: ["text/plain"], files: [], getData: (type: string) => (type === "text/plain" ? text : "") },
      preventDefault() {
        this.defaultPrevented = true;
      },
    };
    (textarea().props["onPaste"] as (e: unknown) => void)(event);
    return event;
  };
  const press = (name: string, extra: object = {}) => {
    const event = { currentTarget: box, key: name, code: "", metaKey: false, altKey: false, ctrlKey: false, shiftKey: false, repeat: false, defaultPrevented: false, nativeEvent: { isComposing: false }, preventDefault() { this.defaultPrevented = true; }, ...extra };
    (textarea().props["onKeyDown"] as (e: unknown) => void)(event);
    return event;
  };
  const type = (value: string): void => (textarea().props["onChange"] as (e: unknown) => void)({ target: { value } });
  const chips = () => composerDrafts.get(key).chips;
  const note = () => elements(ui.tree).find((e) => e.props["className"] === "cmp-note-t")?.props["children"] as string | undefined;
  /** Edit › Paste and Match Style as the page hears it on the Mac, with the box focused. */
  const menuMatchStyle = (): void => {
    vi.stubGlobal("document", { ...document, activeElement: box });
    pasteStyle.markFocused();
  };
  return { ui, box, paste, press, type, chips, note, menuMatchStyle, value: () => textarea().props["value"] as string };
}

describe("the threshold and the name (one place: shared/attachments.ts)", () => {
  it("is 32,768 UTF-8 bytes, counted in bytes, not characters", () => {
    expect(longPasteBytes).toBe(32_768);
    expect(isLongPaste(textOf(32_767))).toBe(false);
    expect(isLongPaste(textOf(32_768))).toBe(true);
    // Two bytes each: 16,384 of them are 32,768 bytes; one fewer is under.
    expect(isLongPaste("é".repeat(16_384))).toBe(true);
    expect(isLongPaste("é".repeat(16_383) + "a")).toBe(false);
  });

  it("names the first pasted-text.txt and the next in the same message pasted-text-2.txt", () => {
    expect(pastedTextName([])).toBe("pasted-text.txt");
    expect(pastedTextName(["shot.png", "pasted-text.txt"])).toBe("pasted-text-2.txt");
    expect(pastedTextName(["pasted-text.txt", "pasted-text-2.txt"])).toBe("pasted-text-3.txt");
  });

  it("reads Paste and Match Style's key only off the Mac, where it is the editor's own Ctrl+Shift+V", () => {
    const keys = { key: "V", code: "KeyV", metaKey: false, ctrlKey: true, shiftKey: true };
    expect(matchStyleKeys(keys)).toBe(true);
    expect(matchStyleKeys({ ...keys, key: "v" })).toBe(true);
    expect(matchStyleKeys({ ...keys, shiftKey: false })).toBe(false);
    // The Mac's keys are not read at all: ⇧⌘V and ⌥⇧⌘V are no key of this route.
    expect(matchStyleKeys({ ...keys, ctrlKey: false, metaKey: true })).toBe(false);
  });
});

describe("the note's shortcut for Paste and Match Style", () => {
  it("is the Edit menu's own, in the Mac's symbols", () => {
    // On the Mac the Edit menu's Paste and Match Style is ours (src/main/paste-style.ts), with the shortcut Electron's
    // role had, "Cmd+Option+Shift+V" (test/paste-style-menu.test.ts checks the item's own); elsewhere the editor's
    // Ctrl+Shift+V ("Shift+CommandOrControl+V").
    const editMenu = { mac: "Cmd+Option+Shift+V", other: "Shift+CommandOrControl+V" };
    const symbols = (accelerator: string): string =>
      ["Ctrl", "Option", "Shift", "Cmd"].filter((part) => accelerator.split("+").includes(part)).map((part) => ({ Ctrl: "⌃", Option: "⌥", Shift: "⇧", Cmd: "⌘" })[part]).join("") +
      accelerator.split("+").at(-1)!;
    expect(matchStyleLabel(true)).toBe(symbols(editMenu.mac));
    expect(matchStyleLabel(true)).toBe("⌥⇧⌘V");
    expect(editMenu.other.split("+")).toEqual(["Shift", "CommandOrControl", "V"]);
    expect(matchStyleLabel(false)).toBe("Ctrl+Shift+V");
  });
});

describe("a paste into the Mac's box", () => {
  it("keeps a paste one byte under the threshold as text, in the box", () => {
    const c = composer();
    const event = c.paste(textOf(longPasteBytes - 1));
    expect(event.defaultPrevented).toBe(false);
    expect(c.chips()).toEqual([]);
    c.ui.unmount();
  });

  it("makes a paste at the threshold one text file, and the note says once what happened and how to have it inline", async () => {
    const c = composer();
    c.type("look at this");
    const text = textOf(longPasteBytes);
    const event = c.paste(text);
    expect(event.defaultPrevented).toBe(true);
    await flush();
    expect(c.value()).toBe("look at this");
    expect(c.chips().map((chip) => [chip.name, chip.image, chip.extension])).toEqual([["pasted-text.txt", false, "txt"]]);
    expect(new TextDecoder().decode(c.chips()[0]!.data)).toBe(text);
    c.ui.render();
    expect(c.note()).toBe(longPasteText("pasted-text.txt", "⌥⇧⌘V"));
    expect(c.note()).toBe(
      "Pasted as pasted-text.txt: a paste of 32 KB or more goes as a file. To have the text in the box, remove it and paste with ⌥⇧⌘V (Paste and Match Style).",
    );
    // It uploads as a picked text file does.
    expect(uploads.map((upload) => [upload.extension, upload.data.byteLength])).toEqual([["txt", longPasteBytes]]);
    c.ui.unmount();
  });

  it("sends the file as a picked file is sent: its path after the text", async () => {
    const c = composer();
    c.type("look at this");
    c.paste(textOf(longPasteBytes + 10));
    await flush();
    const path = `${folder}/attachment-11111111-1111-4111-8111-111111111111.txt`;
    uploads[0]!.resolve(path);
    await flush();
    c.ui.render();
    c.press("Enter");
    await flush();
    expect(sent).toEqual([joinedMessage("look at this", [path])]);
    expect(c.chips()).toEqual([]);
    c.ui.unmount();
  });

  it("keeps the paste after Edit › Paste and Match Style as text, whatever its size, and the one after it is a file", async () => {
    const c = composer();
    c.menuMatchStyle();
    const event = c.paste(textOf(longPasteBytes * 2));
    expect(event.defaultPrevented).toBe(false);
    expect(c.chips()).toEqual([]);
    // The mark was for that one paste: the next is an ordinary paste, by key or by mouse alike.
    expect(c.paste(textOf(longPasteBytes)).defaultPrevented).toBe(true);
    await flush();
    expect(c.chips().map((chip) => chip.name)).toEqual(["pasted-text.txt"]);
    c.ui.unmount();
  });

  it("remembers no key on the Mac: after ⇧⌘V or ⌥⇧⌘V, a later mouse Paste of long text is a file", async () => {
    const c = composer();
    c.press("V", { code: "KeyV", metaKey: true, shiftKey: true });
    expect(c.paste(textOf(longPasteBytes)).defaultPrevented).toBe(true);
    c.press("V", { code: "KeyV", metaKey: true, shiftKey: true, altKey: true });
    expect(c.paste(textOf(longPasteBytes)).defaultPrevented).toBe(true);
    expect(pasteStyle.waiting()).toBe(false);
    await flush();
    expect(c.chips().map((chip) => chip.name)).toEqual(["pasted-text.txt", "pasted-text-2.txt"]);
    c.ui.unmount();
  });

  it("off the Mac keeps Ctrl+Shift+V's own paste as text, and nothing of it is left for a later Paste", async () => {
    composerSettings.setMac(false);
    const c = composer();
    // The editor fires the paste inside the keydown: the same task.
    c.press("V", { code: "KeyV", ctrlKey: true, shiftKey: true });
    expect(c.paste(textOf(longPasteBytes)).defaultPrevented).toBe(false);
    // A Ctrl+Shift+V that pasted nothing: its mark ends with its task, so a later mouse Paste is ordinary.
    c.press("V", { code: "KeyV", ctrlKey: true, shiftKey: true });
    await new Promise((resolve) => setTimeout(resolve, 0));
    expect(pasteStyle.waiting()).toBe(false);
    expect(c.paste(textOf(longPasteBytes)).defaultPrevented).toBe(true);
    await flush();
    expect(c.chips().map((chip) => chip.name)).toEqual(["pasted-text.txt"]);
    c.ui.unmount();
  });

  it("leaves the box as it was once the chip is removed (and removes the file from the machine as a picked one)", async () => {
    const c = composer();
    c.type("half a thought");
    c.paste(textOf(longPasteBytes));
    await flush();
    const path = `${folder}/attachment-22222222-1111-4111-8111-111111111111.txt`;
    uploads[0]!.resolve(path);
    await flush();
    composerDrafts.removeChip(key, c.chips()[0]!.id);
    await flush();
    expect(c.chips()).toEqual([]);
    expect(c.value()).toBe("half a thought");
    expect(discards).toEqual([path]);
    c.ui.unmount();
  });

  it("refuses a paste past a picked file's limits with the same note, pasting nothing", async () => {
    const c = composer();
    // Past 12 MB: a picked text file's own refusal.
    const event = c.paste(textOf(maxUploadBytes + 1));
    expect(event.defaultPrevented).toBe(true);
    await flush();
    expect(c.chips()).toEqual([]);
    expect(c.value()).toBe("");
    expect(composerDrafts.get(key).error).toBe(`pasted-text.txt: ${attachmentText.tooLarge}`);
    // Past what the box may keep waiting to upload (64 MB in all): the same note as a picked file's.
    composerDrafts.clear();
    vi.stubGlobal("window", { ...window, herdrDesktop: { ...window.herdrDesktop, uploadAttachment: () => new Promise(() => undefined) } });
    const big = { name: "big.log", extension: "log", image: false, data: new Uint8Array(maxUploadBytes) };
    composerDrafts.attach(key, [big, big, big, big, big]);
    c.ui.render();
    c.paste(textOf(4 * 1_024 * 1_024 + 1));
    await flush();
    expect(c.chips().map((chip) => chip.name)).toEqual(["big.log", "big.log", "big.log", "big.log", "big.log"]);
    expect(composerDrafts.get(key).error).toBe(residentText(["pasted-text.txt"]));
    c.ui.unmount();
  });

  it("makes two long pastes in one message pasted-text.txt and pasted-text-2.txt", async () => {
    const c = composer();
    c.paste(textOf(longPasteBytes));
    c.paste(textOf(longPasteBytes + 1));
    await flush();
    expect(c.chips().map((chip) => chip.name)).toEqual(["pasted-text.txt", "pasted-text-2.txt"]);
    c.ui.render();
    expect(c.note()).toBe(longPasteText("pasted-text-2.txt", "⌥⇧⌘V"));
    c.ui.unmount();
  });

  it("keeps a long paste as text in a box that takes no files from a paste: a shell's, and one answering the agent's card", () => {
    const c = composer(shellRow);
    expect(c.paste(textOf(longPasteBytes * 2)).defaultPrevented).toBe(false);
    expect(c.chips()).toEqual([]);
    c.ui.unmount();
    const text = textOf(longPasteBytes);
    expect(pasteBecomesFile(text, { agent: true, answersCard: true, matchStyle: false })).toBe(false);
    expect(pasteBecomesFile(text, { agent: false, answersCard: false, matchStyle: false })).toBe(false);
    expect(pasteBecomesFile(text, { agent: true, answersCard: false, matchStyle: true })).toBe(false);
    expect(pasteBecomesFile(text, { agent: true, answersCard: false, matchStyle: false })).toBe(true);
  });
});

describe("the mark Paste and Match Style leaves: one paste, then gone", () => {
  it("ends with the paste event, the box keeping its text", () => {
    const c = composer();
    c.menuMatchStyle();
    expect(pasteStyle.waiting()).toBe(true);
    c.paste("a few words");
    expect(pasteStyle.waiting()).toBe(false);
    expect(c.box.listening()).toBe(0);
    c.ui.unmount();
  });

  it("ends when the box loses focus, and the long paste after it is a file", () => {
    const c = composer();
    c.menuMatchStyle();
    c.box.fire("blur");
    expect(pasteStyle.waiting()).toBe(false);
    expect(c.paste(textOf(longPasteBytes)).defaultPrevented).toBe(true);
    c.ui.unmount();
  });

  it("ends after a short bound with no paste (an empty clipboard pastes nothing)", () => {
    vi.useFakeTimers();
    const c = composer();
    c.menuMatchStyle();
    vi.advanceTimersByTime(pasteStyleBoundMs - 1);
    expect(pasteStyle.waiting()).toBe(true);
    vi.advanceTimersByTime(1);
    expect(pasteStyle.waiting()).toBe(false);
    expect(c.paste(textOf(longPasteBytes)).defaultPrevented).toBe(true);
    c.ui.unmount();
  });

  it("is for the focused element only: another field's paste ends it and leaves the box's next paste ordinary", () => {
    vi.useFakeTimers();
    const mark = new PasteStyleMark();
    const search = element();
    const box = element();
    vi.stubGlobal("document", { activeElement: search });
    mark.markFocused();
    expect(mark.take(box)).toBe(false);
    mark.markFocused();
    // The search field's own paste (the box never saw it): the mark ends right after that event.
    search.fire("paste");
    vi.advanceTimersByTime(0);
    expect(mark.waiting()).toBe(false);
    expect(search.listening()).toBe(0);
    // Nothing focused that can take a paste: nothing is marked.
    vi.stubGlobal("document", { activeElement: null });
    mark.markFocused();
    expect(mark.waiting()).toBe(false);
  });
});
