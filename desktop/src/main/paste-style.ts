// Paste and Match Style on the Mac. The Edit menu's item for it is ours
// (menu.ts puts it where Electron's role had it, with the role's label and
// shortcut, ⌥⇧⌘V). Chosen by mouse or by its shortcut, it first tells our
// focused page "the next paste stays text"; the page marks its focused message
// box (renderer/components/paste-style.ts) and answers; only on that answer is
// the paste done, the way the role does it: the action pasteAndMatchStyle: to
// the first responder. So the mark is in place before the paste arrives by
// construction, not by timing. The answer pastes only while the marked page
// is still the focused one: focus that moved meanwhile (another window, a
// native field, no window) drops the choice, so nothing else gets that paste.
// With no page of ours focused at the choice (a native field in front, or no
// window), the action goes straight to the first responder, as the role's
// did, so any other field pastes exactly as before.
//
// Off the Mac the app keeps Electron's Edit menu as it is: the page's own
// editor takes Ctrl+Shift+V there, so the composer marks that keystroke itself.

import { ipcMain, Menu, webContents, type MenuItemConstructorOptions } from "electron";

import { IPC } from "../shared/ipc-contract";
import { isAppUrl } from "./protocol";

/** The role's label and its Mac shortcut (Electron 44's "pasteAndMatchStyle" role). */
export const pasteStyleLabel = "Paste and Match Style";
export const pasteStyleAccelerator = "Cmd+Option+Shift+V";
/** The native action the role sends to the first responder on the Mac. */
export const pasteStyleAction = "pasteAndMatchStyle:";

/** Our page as the route needs it. */
export interface PasteStylePage {
  readonly id: number;
  send(channel: string, token: number): void;
  isDestroyed(): boolean;
}

export interface PasteStyleDeps {
  /** Our focused page, or null (no window of ours in front, or a page that is not ours). */
  readonly focusedPage: () => PasteStylePage | null;
  /** The paste, as the role does it. */
  readonly paste: () => void;
}

/** The item's action and the page's answer. */
export class PasteStyleRoute {
  private pending: { readonly page: PasteStylePage; readonly token: number } | null = null;
  private next = 1;

  constructor(private readonly deps: PasteStyleDeps) {}

  /** The item chosen: mark our focused page's box, then paste on its answer; no page of ours, paste now. */
  choose(): void {
    const page = this.deps.focusedPage();
    if (page === null) {
      this.pending = null;
      this.deps.paste();
      return;
    }
    const token = this.next;
    this.next += 1;
    this.pending = { page, token };
    page.send(IPC.pasteMatchStyle, token);
  }

  /**
   * The page's answer: its focused box is marked (or it had none); now the paste, once, into that page only. The
   * paste goes to whatever is in front now, so with the focus moved meanwhile the choice is dropped: no paste, and
   * the page's mark ends by its own rules.
   */
  marked(senderId: number, token: unknown): void {
    const pending = this.pending;
    if (pending === null || pending.page.id !== senderId || pending.token !== token) return;
    this.pending = null;
    if (pending.page.isDestroyed()) return;
    if (this.deps.focusedPage()?.id !== pending.page.id) return;
    this.deps.paste();
  }
}

let electronRoute: PasteStyleRoute | null = null;

/** The app's one route, its answer heard from the first choice on. */
function route(): PasteStyleRoute {
  if (electronRoute !== null) return electronRoute;
  const made = new PasteStyleRoute({
    focusedPage: () => {
      const page = webContents.getFocusedWebContents();
      return page !== null && !page.isDestroyed() && isAppUrl(page.getURL()) ? page : null;
    },
    paste: () => Menu.sendActionToFirstResponder(pasteStyleAction),
  });
  ipcMain.on(IPC.pasteMatchStyleMarked, (event, token: unknown) => made.marked(event.sender.id, token));
  electronRoute = made;
  return made;
}

/** The Edit menu's Paste and Match Style item on the Mac. */
export function pasteStyleMenuItem(choose: () => void = () => route().choose()): MenuItemConstructorOptions {
  return { label: pasteStyleLabel, accelerator: pasteStyleAccelerator, click: () => choose() };
}

/** The Edit menu's items as Electron's role makes them, each still a role, but Paste and Match Style ours. */
export function macEditMenu(
  defaults: readonly { readonly role?: string | null; readonly type?: string; readonly label?: string; readonly submenu?: unknown }[],
  item: MenuItemConstructorOptions,
): MenuItemConstructorOptions[] {
  return defaults.map((entry): MenuItemConstructorOptions => {
    if (typeof entry.role === "string" && entry.role.toLowerCase() === "pasteandmatchstyle") return item;
    if (typeof entry.role === "string" && entry.role !== "") return { role: entry.role as MenuItemConstructorOptions["role"] };
    if (entry.type === "separator") return { type: "separator" };
    return { label: entry.label, submenu: entry.submenu as MenuItemConstructorOptions["submenu"] };
  });
}
