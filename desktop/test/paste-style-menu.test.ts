// Edit › Paste and Match Style on the Mac is one route that always works.
// Every other Edit item stays Electron's role; the one item is ours, at the
// role's place, with its label and shortcut. Chosen by mouse or by its
// shortcut it first marks our focused page's box and pastes only once the
// page answered, the way the role pastes (the action to the first
// responder), and only while that page is still in front: focus that moved
// meanwhile drops the choice. With no page of ours focused it pastes at once, as the role
// did. Off the Mac the Edit menu is the role, untouched. No test writes the
// system clipboard or shows a window: the paste and the page are fakes.

import { afterEach, describe, expect, it, vi } from "vitest";

const built = vi.hoisted(() => ({ templates: [] as unknown[][] }));
const heard = vi.hoisted(() => ({ on: new Map<string, (...args: unknown[]) => unknown>(), actions: [] as string[], focused: null as unknown }));

/** Electron 44.9.3's own Mac Edit menu, as Menu.buildFromTemplate([{ role: "editMenu" }]) gives it (roles lower case). */
const electronEdit = [
  { role: "undo", type: "normal", label: "Undo" },
  { role: "redo", type: "normal", label: "Redo" },
  { role: null, type: "separator", label: "" },
  { role: "cut", type: "normal", label: "Cut" },
  { role: "copy", type: "normal", label: "Copy" },
  { role: "paste", type: "normal", label: "Paste" },
  { role: "pasteandmatchstyle", type: "normal", label: "Paste and Match Style" },
  { role: "delete", type: "normal", label: "Delete" },
  { role: "selectall", type: "normal", label: "Select All" },
  { role: null, type: "separator", label: "" },
  { role: null, type: "submenu", label: "Substitutions", submenu: { items: [] } },
  { role: null, type: "submenu", label: "Speech", submenu: { items: [] } },
];

vi.mock("electron", () => ({
  ipcMain: { handle: () => undefined, on: (channel: string, listener: (...args: unknown[]) => unknown) => heard.on.set(channel, listener) },
  app: { name: "Adari" },
  webContents: { getFocusedWebContents: () => heard.focused },
  Menu: {
    buildFromTemplate: (items: unknown[]) => {
      built.templates.push(items);
      const only = items.length === 1 ? (items[0] as { role?: string; submenu?: unknown }) : null;
      return only?.role === "editMenu" && only.submenu === undefined ? { items: [{ role: "editmenu", submenu: { items: electronEdit } }] } : {};
    },
    setApplicationMenu: () => undefined,
    sendActionToFirstResponder: (action: string) => heard.actions.push(action),
  },
}));

const { installApplicationMenu } = await import("../src/main/menu");
const { PasteStyleRoute, pasteStyleAccelerator, pasteStyleAction, pasteStyleLabel, pasteStyleMenuItem } = await import("../src/main/paste-style");
const { IPC } = await import("../src/shared/ipc-contract");
const { matchStyleLabel } = await import("../src/renderer/components/attachments");

type Item = { label?: string; role?: string; type?: string; accelerator?: string; submenu?: unknown; click?: () => void };

const platform = Object.getOwnPropertyDescriptor(process, "platform")!;
afterEach(() => {
  Object.defineProperty(process, "platform", platform);
  built.templates = [];
  heard.actions = [];
  heard.focused = null;
});

function installedEdit(os: string): Item {
  Object.defineProperty(process, "platform", { value: os });
  installApplicationMenu({ updatesEnabled: true, checkForUpdates: () => undefined, viewCommand: () => undefined });
  const template = built.templates.at(-1) as Item[];
  return template.find((item) => item.role === "editMenu")!;
}

describe("the Edit menu", () => {
  it("on the Mac keeps every role but Paste and Match Style, ours at its place with its label and shortcut", () => {
    const edit = installedEdit("darwin");
    const items = edit.submenu as Item[];
    expect(items.map((item) => item.role ?? item.type ?? item.label)).toEqual([
      "undo",
      "redo",
      "separator",
      "cut",
      "copy",
      "paste",
      "Paste and Match Style",
      "delete",
      "selectall",
      "separator",
      "Substitutions",
      "Speech",
    ]);
    const ours = items[6]!;
    expect(ours.role).toBeUndefined();
    expect(ours.label).toBe("Paste and Match Style");
    expect(ours.accelerator).toBe("Cmd+Option+Shift+V");
    expect(typeof ours.click).toBe("function");
    // The two submenus are Electron's own, passed on as they are.
    expect(items.slice(10).map((item) => [item.label, item.submenu])).toEqual([
      ["Substitutions", electronEdit[10]!.submenu],
      ["Speech", electronEdit[11]!.submenu],
    ]);
  });

  it("is the role, untouched, off the Mac (the editor's own Ctrl+Shift+V is Paste and Match Style there)", () => {
    expect(installedEdit("linux")).toEqual({ role: "editMenu" });
    expect(installedEdit("win32")).toEqual({ role: "editMenu" });
  });

  it("names in the note the shortcut the item has", () => {
    expect(pasteStyleLabel).toBe("Paste and Match Style");
    const symbols = pasteStyleAccelerator
      .split("+")
      .slice(0, -1)
      .map((part) => ({ Option: "⌥", Shift: "⇧", Cmd: "⌘" })[part as "Option" | "Shift" | "Cmd"]);
    expect(matchStyleLabel(true)).toBe(["⌥", "⇧", "⌘"].filter((symbol) => symbols.includes(symbol)).join("") + pasteStyleAccelerator.split("+").at(-1));
  });
});

/** A fake page of ours: what it was sent, and its answer as the preload gives it. */
function page(id = 7) {
  const sent: [string, number][] = [];
  let destroyed = false;
  return {
    id,
    sent,
    send: (channel: string, token: number) => sent.push([channel, token]),
    isDestroyed: () => destroyed,
    destroy: () => {
      destroyed = true;
    },
  };
}

describe("the item's action", () => {
  it("marks our focused page first and pastes only on its answer, once", () => {
    const steps: string[] = [];
    const focused = page();
    const route = new PasteStyleRoute({
      focusedPage: () => ({ ...focused, send: (channel: string, token: number) => (steps.push(`mark ${channel}`), focused.send(channel, token)) }),
      paste: () => steps.push("paste"),
    });
    route.choose();
    expect(steps).toEqual([`mark ${IPC.pasteMatchStyle}`]);
    const token = focused.sent[0]![1];
    // Another page, or another token, is no answer.
    route.marked(8, token);
    route.marked(7, token + 1);
    route.marked(7, String(token));
    expect(steps).toEqual([`mark ${IPC.pasteMatchStyle}`]);
    route.marked(7, token);
    expect(steps).toEqual([`mark ${IPC.pasteMatchStyle}`, "paste"]);
    route.marked(7, token);
    expect(steps).toEqual([`mark ${IPC.pasteMatchStyle}`, "paste"]);
  });

  it("pastes at once with no page of ours focused (a native field in front, or no window), as the role did", () => {
    const pastes: string[] = [];
    const route = new PasteStyleRoute({ focusedPage: () => null, paste: () => pastes.push("paste") });
    route.choose();
    expect(pastes).toEqual(["paste"]);
  });

  it("answers only the newest choice, and a page gone meanwhile gets no paste", () => {
    const pastes: string[] = [];
    const focused = page();
    const route = new PasteStyleRoute({ focusedPage: () => focused, paste: () => pastes.push("paste") });
    route.choose();
    route.choose();
    const [first, second] = focused.sent.map(([, token]) => token);
    route.marked(7, first);
    expect(pastes).toEqual([]);
    focused.destroy();
    route.marked(7, second);
    expect(pastes).toEqual([]);
  });

  it("from the menu: sends the mark to the focused page of ours, and pastes by the role's own action on the answer", () => {
    const item = pasteStyleMenuItem();
    // No page of ours focused (the fake's getFocusedWebContents gives none): the role's action at once.
    item.click!({} as never, undefined, {} as never);
    expect(heard.actions).toEqual([pasteStyleAction]);
    expect(pasteStyleAction).toBe("pasteAndMatchStyle:");
    // The page's answer is heard on its own channel.
    expect(heard.on.has(IPC.pasteMatchStyleMarked)).toBe(true);
  });

  it("pastes nowhere when another page of ours came in front before the answer, and never marks that page", () => {
    const pastes: string[] = [];
    const first = page(7);
    const second = page(8);
    let focused: ReturnType<typeof page> | null = first;
    const route = new PasteStyleRoute({ focusedPage: () => focused, paste: () => pastes.push("paste") });
    route.choose();
    focused = second;
    route.marked(7, first.sent[0]![1]);
    expect(pastes).toEqual([]);
    expect(second.sent).toEqual([]);
    // That choice is over: the first page in front again with the same answer pastes nothing either.
    focused = first;
    route.marked(7, first.sent[0]![1]);
    expect(pastes).toEqual([]);
    // A new choice there works as ever.
    route.choose();
    route.marked(7, first.sent[1]![1]);
    expect(pastes).toEqual(["paste"]);
  });

  it("pastes nowhere when no page of ours is in front at the answer (a native field, or no window)", () => {
    const pastes: string[] = [];
    const first = page(7);
    let focused: ReturnType<typeof page> | null = first;
    const route = new PasteStyleRoute({ focusedPage: () => focused, paste: () => pastes.push("paste") });
    route.choose();
    focused = null;
    route.marked(7, first.sent[0]![1]);
    expect(pastes).toEqual([]);
  });

  it("from the menu: the role's action only while the marked window is still in front", () => {
    const ours = (id: number) => ({ ...page(id), getURL: () => "adari://app/" });
    const first = ours(7);
    const second = ours(8);
    const answer = (sender: number, token: number) => heard.on.get(IPC.pasteMatchStyleMarked)!({ sender: { id: sender } }, token);
    const item = pasteStyleMenuItem();
    heard.focused = first;
    item.click!({} as never, undefined, {} as never);
    expect(first.sent.map(([channel]) => channel)).toEqual([IPC.pasteMatchStyle]);
    // Another window of ours in front by the time the answer is handled.
    heard.focused = second;
    answer(7, first.sent[0]![1]);
    expect(heard.actions).toEqual([]);
    expect(second.sent).toEqual([]);
    // The marked window still in front: pasted, once.
    heard.focused = first;
    item.click!({} as never, undefined, {} as never);
    answer(7, first.sent[1]![1]);
    answer(7, first.sent[1]![1]);
    expect(heard.actions).toEqual([pasteStyleAction]);
  });
});
