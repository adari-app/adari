// The window's own shortcuts (the menu's are in main/menu.ts): ⌘K (Ctrl+K) the
// global quick-jump command palette, ⇧⌘↩ (Ctrl+Shift+Enter) send or approve and
// jump to the next waiting agent, ⌘J (Ctrl+J) the open pane's terminal drawer
// (T3 Code's key; View › Terminal shows it), ⇧⌘J (Ctrl+Shift+J) the next pane
// needing you, ⌘F (Ctrl+F) search, ⌘N (Ctrl+N) New agent for the selected
// pane's workspace, ⇧⌘F (Ctrl+Shift+F) Search conversations, ⇧⌘N (Ctrl+Shift+N)
// New workspace (the Swift app's key; taken before the terminal sees it, as ⌘N
// is). While the main area shows a tab's split panes: ⌘1-⌘4 (Ctrl+1-4) focus a
// tile in Herdr's order, read by the key's place (event.code Digit1-Digit4) so
// layouts that shift the digits (AZERTY) work; ⌃⌘ arrows (Ctrl+Alt arrows) the
// neighbouring tile; ⌥⌘↩ (Ctrl+Alt+Enter) Focus tile and back to the split.
// F6 and ⇧F6 (also with ⌘ or Ctrl) move between the window's regions. ⇧⌘U
// (Ctrl+Shift+U) opens the Usage Deck (View › Usage & Quotas shows it; it only
// opens, so the menu and the key both arriving on the Mac open it once).

export type AppShortcut =
  | "nextNeedsYou"
  | "toggleTerminal"
  | "search"
  | "searchConversations"
  | "newAgent"
  | "newWorkspace"
  | "commandPalette"
  | "triageNext"
  | "openUsage";

export interface ShortcutKey {
  readonly key: string;
  /** The key's place on the keyboard ("Digit1"); absent in some synthetic events, then `key` is read. */
  readonly code?: string;
  readonly metaKey: boolean;
  readonly ctrlKey: boolean;
  readonly altKey: boolean;
  readonly shiftKey: boolean;
}

export function appShortcut(event: ShortcutKey, mac: boolean): AppShortcut | null {
  const mod = mac ? event.metaKey : event.ctrlKey;
  if (!mod || event.altKey) return null;
  const extraMod = mac ? event.ctrlKey : event.metaKey;
  switch (event.key) {
    case "k":
    case "K":
      return event.shiftKey || extraMod ? null : "commandPalette";
    case "Enter":
      return event.shiftKey && !extraMod ? "triageNext" : null;
    case "j":
    case "J":
      return event.shiftKey ? "nextNeedsYou" : "toggleTerminal";
    case "f":
    case "F":
      return event.shiftKey ? "searchConversations" : "search";
    case "n":
    case "N":
      // ⇧⌘N is New workspace, as in the Swift app.
      return event.shiftKey ? "newWorkspace" : "newAgent";
    case "u":
    case "U":
      return event.shiftKey && !extraMod ? "openUsage" : null;
    default:
      return null;
  }
}

export type MoveDirection = "left" | "right" | "up" | "down";

export type TileShortcut = { readonly type: "tile"; readonly index: number } | { readonly type: "move"; readonly direction: MoveDirection };

const arrows: Readonly<Record<string, MoveDirection>> = { ArrowLeft: "left", ArrowRight: "right", ArrowUp: "up", ArrowDown: "down" };

/** The digit key 1 to 4 by its place (event.code), else by its character when no place is given. */
function tileDigit(event: ShortcutKey): number | null {
  const placed = typeof event.code === "string" && event.code !== "" ? /^Digit([1-4])$/.exec(event.code)?.[1] : /^([1-4])$/.exec(event.key)?.[1];
  return placed === undefined ? null : Number(placed);
}

/** A tile key: ⌘1–⌘4 (Ctrl+1–4 elsewhere) a tile by its place; ⌃⌘ arrows (Ctrl+Alt arrows) the neighbouring one. */
export function tileShortcut(event: ShortcutKey, mac: boolean): TileShortcut | null {
  if (event.shiftKey) return null;
  const mod = mac ? event.metaKey && !event.ctrlKey : event.ctrlKey && !event.metaKey;
  const digit = mod && !event.altKey ? tileDigit(event) : null;
  if (digit !== null) return { type: "tile", index: digit - 1 };
  const move = mac ? event.metaKey && event.ctrlKey && !event.altKey : event.ctrlKey && event.altKey && !event.metaKey;
  const direction = arrows[event.key];
  if (move && direction !== undefined) return { type: "move", direction };
  return null;
}

/**
 * Focus tile and back: ⌥⌘↩ (Ctrl+Alt+Enter elsewhere). appShortcut leaves
 * every Option chord alone, so it takes nothing of theirs; the window takes
 * it before a message box sees it (a box's Return would send).
 */
export function isFocusTileShortcut(event: ShortcutKey, mac: boolean): boolean {
  if (event.key !== "Enter" || event.shiftKey || !event.altKey) return false;
  return mac ? event.metaKey && !event.ctrlKey : event.ctrlKey && !event.metaKey;
}

/** F6 the next region (sidebar, the focused tile, its message box, the terminal drawer), ⇧F6 the one before; also with ⌘ or Ctrl. Null for any other key. */
export function regionShortcut(event: ShortcutKey): 1 | -1 | null {
  if (event.key !== "F6" || event.altKey) return null;
  return event.shiftKey ? -1 : 1;
}

/** Sidebar quick jump digit 1..9: Cmd+1..9 on Mac (Ctrl+1..9 elsewhere) without Shift or Alt. */
export function sidebarJumpDigit(event: ShortcutKey, mac: boolean): number | null {
  if (event.shiftKey || event.altKey) return null;
  const mod = mac ? event.metaKey && !event.ctrlKey : event.ctrlKey && !event.metaKey;
  if (!mod) return null;
  const placed =
    typeof event.code === "string" && event.code !== ""
      ? /^Digit([1-9])$/.exec(event.code)?.[1]
      : /^([1-9])$/.exec(event.key)?.[1];
  return placed === undefined ? null : Number(placed);
}

/** Toggle Sidebar: Cmd+B on Mac (Ctrl+B elsewhere) without Shift or Alt. */
export function isToggleSidebarShortcut(event: ShortcutKey, mac: boolean): boolean {
  if (event.shiftKey || event.altKey) return false;
  const mod = mac ? event.metaKey && !event.ctrlKey : event.ctrlKey && !event.metaKey;
  return mod && (event.key === "b" || event.key === "B");
}
