// The pane area: the selected pane's tab as tiles laid out as Herdr has them
// (src/shared/pane-layout.ts), one keyed tree for one tile or four, so a
// pane's Chat, terminal and box are the same views whatever the tab does (a
// split made or closed, a tile filling the area and back). Each tile is the
// pane's own view (components/MainPane.tsx): the tab's only tile shown has the
// full header; one of several a slim one (its number for ⌘1-⌘4, the agent's
// glyph and name, the Chat/Terminal/Changes switch, its drawer, Focus tile,
// the split menu, close). The focused tile has the ring and takes the keys;
// clicking a tile focuses it (here only: pane.focus is not sent).
//
// Focus tile (⌥⌘↩, the tile's button, a double-click on its header; Esc or
// Restore Split back) is this window's own: the tile fills the area while the
// others stay mounted where they were, hidden and inert, so nothing is made
// again and nothing is asked of Herdr. Herdr's own zoom (the split menu's
// Zoom in Herdr) shows the same way, with a Zoomed in Herdr chip that ends it.
//
// A divider dragged moves the tiles once a frame and asks Herdr, on release,
// to set that split's ratio (layout.set_split_ratio); Herdr's answer redraws
// it. A divider also takes the keyboard (arrow keys nudge it) and a
// double-click sets its split back to half and half. Past 4 panes, 4 show (in
// Herdr's arrangement, no dividers) and the overflow strip names the rest:
// picking one brings it into the focused tile's place.
//
// The terminal drawer belongs to the focused tile only: under the tiles, the
// focused agent pane's own drawer (each pane keeps its own shells, height and
// open state).

import { useEffect, useMemo, useRef, type CSSProperties, type KeyboardEvent as ReactKeyboardEvent, type PointerEvent as ReactPointerEvent } from "react";

import type { HostView, MainTab } from "../../shared/ipc-contract";
import { arrangementOf, type Divider, type Frame, type PaneLayout } from "../../shared/pane-layout";
import { paneBindingOf, splitPathOf, splitShapeOf, type PaneBinding, type SplitPath, type SplitShape } from "../../shared/pane-binding";
import type { SidebarRow } from "../../shared/sidebar-model";
import { MainPane, type MainPaneProps, type TileChrome } from "../components/MainPane";
import type { PaneMenuContext } from "../../shared/pane-manage";
import { TerminalDrawer, type DrawerView } from "../terminal/TerminalDrawer";
import { Glyph } from "../components/Sidebar";

/** One tile: its pane, where it sits, the pane's row (null while the sidebar has none yet) and its view. */
export interface TileEntry {
  readonly paneId: string;
  /** Herdr's order (0 for ⌘1). */
  readonly index: number;
  readonly frame: Frame;
  /** Another tile fills the area: this one stays mounted, hidden and inert. */
  readonly covered?: boolean;
  readonly row: SidebarRow | null;
  readonly view: MainTab;
  /** Its pane's terminal drawer is open (its header button shows it pressed). */
  readonly drawerOpen?: boolean;
  /** A shell of its drawer needs you (a dot on its drawer button; the sidebar leaves drawer shells out). */
  readonly drawerNeedsYou?: boolean;
}

/** A pane of the tab past the 4 shown, for the overflow strip. */
export interface OverflowEntry {
  readonly paneId: string;
  readonly row: SidebarRow | null;
}

/**
 * A divider drag and what it was started on: the
 * machine, the tab's layout as shown then, and the divider. Its moves and its
 * release are about that view, whatever is selected by then.
 */
export interface DividerDrag {
  readonly hostId: string;
  readonly layout: PaneLayout;
  readonly divider: Divider;
  /** The divider's first pane as shown when it began, and the split's place in Herdr's tree; null when not to be had. */
  readonly binding: PaneBinding | null;
  readonly path: SplitPath | null;
  /** The whole split as shown when it began: its direction and both sides' panes in order; null when not to be had. */
  readonly shape: SplitShape | null;
}

/** The tab's only tile shown: its full header's own parts (MainPane's). */
export type LonePane = Pick<MainPaneProps, "tab" | "onTab" | "ghostty" | "onOpenInGhostty" | "onSplitMenu" | "menuContext" | "onClose" | "onRename" | "onOpenPane">;

export interface SplitViewProps {
  readonly host: HostView;
  /** The tab's layout the tiles come from (a drag captures it); null before it is read (one tile). */
  readonly layout: PaneLayout | null;
  /** The tab, as the header names it ("workers 1 · app"). */
  readonly title: string;
  readonly tiles: readonly TileEntry[];
  readonly dividers: readonly Divider[];
  readonly focusedPaneId: string;
  /** The one tile shown is the tab's only one: its full header's parts; null for several. */
  readonly lone: LonePane | null;
  /** The tile filling the area, else null. */
  readonly maximizedPaneId?: string | null;
  /** Herdr has the tab zoomed: the Zoomed in Herdr chip, its click unzooms. */
  readonly herdrZoomed?: boolean;
  /** Past 4 panes: the others, for the overflow strip. */
  readonly overflow?: readonly OverflowEntry[];
  /** A change gives the focused tile the keys (⌘1–⌘4, ⌃⌘ arrows, a click off its field). */
  readonly focusSignal: number;
  readonly mac: boolean;
  readonly fontSize: number;
  /** The message box over the focused tile's terminal (⇧⌘T). */
  readonly boxShown: boolean;
  onBoxShown(shown: boolean): void;
  /** Focus the tile; `keys`: give it the keyboard too. */
  onFocus(paneId: string, keys: boolean): void;
  onView(paneId: string, view: MainTab): void;
  /** Focus tile on the pane, or back to the split. */
  onToggleMaximize?(paneId: string): void;
  /** Ends Herdr's zoom (the chip). */
  onUnzoomInHerdr?(): void;
  /** Brings a pane of the overflow strip into the focused tile's place. */
  onOverflow?(paneId: string): void;
  /** Close the pane (the App asks first for a working agent). */
  onClose(paneId: string): void;
  /** The tile's split menu, at the button. */
  onSplitMenu(paneId: string, x: number, y: number): void;
  /** A divider being dragged: where its line is now (a fraction of its split), once a frame. */
  onResizing(drag: DividerDrag, at: number): void;
  /** A divider let go (or nudged by a key, or double-clicked): the drag as it began, and where it was let go. */
  onResize(drag: DividerDrag, at: number): void;
  /** The drag ended without a release (unmounted, another tab or machine, pointercancel, the window hidden). */
  onResizeCancel(drag: DividerDrag): void;
  /** The focused tile's terminal drawer (null: a shell tile, or none). */
  readonly drawer?: DrawerView | null;
  /** An agent tile's drawer button: focus the tile, open or hide its drawer. */
  onToggleDrawer?(paneId: string): void;
  readonly onReviewCommand?: MainPaneProps["onReviewCommand"];
}

const percent = (value: number): string => `${(value * 100).toFixed(4)}%`;

function place(frame: Frame): CSSProperties {
  return { left: percent(frame.left), top: percent(frame.top), width: percent(frame.width), height: percent(frame.height) };
}

/** Where a divider's line sits in the tiles' area. */
function dividerPlace(divider: Divider): CSSProperties {
  const { frame, at } = divider;
  return divider.direction === "right"
    ? { left: percent(frame.left + frame.width * at), top: percent(frame.top), height: percent(frame.height) }
    : { top: percent(frame.top + frame.height * at), left: percent(frame.left), width: percent(frame.width) };
}

/** A side keeps at least this much of its split (and two cells). */
const minSide = 0.08;

/** The least share either side of a divider keeps. */
const leastOf = (divider: Divider): number => Math.max(minSide, 2 / Math.max(1, divider.extent));

/**
 * Where an arrow key moves a divider, or null for a key that does not: along
 * its direction only, a step of 2% (10% with Shift), never under one cell, kept
 * inside the sides' least share.
 */
export function nudgedAt(divider: Divider, key: string, shiftKey: boolean): number | null {
  const steps: Readonly<Record<string, number>> = divider.direction === "right" ? { ArrowLeft: -1, ArrowRight: 1 } : { ArrowUp: -1, ArrowDown: 1 };
  const sign = steps[key];
  if (sign === undefined) return null;
  const step = Math.max(shiftKey ? 0.1 : 0.02, 1 / Math.max(1, divider.extent));
  const least = leastOf(divider);
  return Math.min(1 - least, Math.max(least, divider.at + sign * step));
}

const hiddenGhostty = { shown: false } as const;

interface TileCallbacks {
  readonly onTab: (view: MainTab) => void;
  readonly onBoxShown: (shown: boolean) => void;
  readonly onOpenInGhostty: () => void;
  readonly onSplitMenu: (x: number, y: number) => void;
  readonly onClose: (kept?: PaneMenuContext | null) => void;
  readonly menuContext: () => PaneMenuContext | null;
  readonly onRename: (kept?: PaneMenuContext | null) => void;
  readonly onOpenPane: (hostId: string, paneId: string) => void;
  readonly onFocus: (keys: boolean) => void;
  readonly onToggleMaximize: () => void;
  readonly onToggleDrawer: () => void;
  readonly onDrawerToggle: () => void;
  readonly onDrawerNewShell: () => void;
  readonly onDrawerCloseShell: (shellPaneId: string) => void;
  readonly onDrawerSelectShell: (shellPaneId: string) => void;
  readonly onDrawerHeight: (height: number | null) => void;
  readonly onDrawerEscape: () => void;
  readonly onDrawerDismissNote: () => void;
}

export function SplitView(props: SplitViewProps) {
  const { host, layout, title, tiles, dividers, focusedPaneId, focusSignal, fontSize, boxShown, lone } = props;
  const maximizedPaneId = props.maximizedPaneId ?? null;
  const area = useRef<HTMLDivElement>(null);
  const latest = useRef(props);
  latest.current = props;
  const latestDrawer = useRef<DrawerView | null>(null);
  const tileCallbacks = useRef<Map<string, TileCallbacks>>(new Map());
  const callbacksFor = (paneId: string): TileCallbacks => {
    const existing = tileCallbacks.current.get(paneId);
    if (existing !== undefined) return existing;
    const created: TileCallbacks = {
      onTab: (view) => {
        const currentLone = latest.current.lone;
        if (currentLone !== null) currentLone.onTab(view);
        else latest.current.onView(paneId, view);
      },
      onBoxShown: (shown) => latest.current.onBoxShown(shown),
      onOpenInGhostty: () => {
        latest.current.lone?.onOpenInGhostty();
      },
      onSplitMenu: (x, y) => {
        const currentLone = latest.current.lone;
        if (currentLone?.onSplitMenu !== undefined) currentLone.onSplitMenu(x, y);
        else latest.current.onSplitMenu(paneId, x, y);
      },
      onClose: (kept) => {
        const currentLone = latest.current.lone;
        if (currentLone?.onClose !== undefined) currentLone.onClose(kept);
        else latest.current.onClose(paneId);
      },
      menuContext: () => latest.current.lone?.menuContext?.() ?? null,
      onRename: (kept) => latest.current.lone?.onRename?.(kept),
      onOpenPane: (hostId, openPaneId) => latest.current.lone?.onOpenPane?.(hostId, openPaneId),
      onFocus: (keys) => latest.current.onFocus(paneId, keys),
      onToggleMaximize: () => latest.current.onToggleMaximize?.(paneId),
      onToggleDrawer: () => latest.current.onToggleDrawer?.(paneId),
      onDrawerToggle: () => latestDrawer.current?.onToggle(),
      onDrawerNewShell: () => latestDrawer.current?.onNewShell(),
      onDrawerCloseShell: (shellPaneId) => latestDrawer.current?.onCloseShell(shellPaneId),
      onDrawerSelectShell: (shellPaneId) => latestDrawer.current?.onSelectShell(shellPaneId),
      onDrawerHeight: (height) => latestDrawer.current?.onHeight(height),
      onDrawerEscape: () => latestDrawer.current?.onEscape(),
      onDrawerDismissNote: () => latestDrawer.current?.onDismissNote(),
    };
    tileCallbacks.current.set(paneId, created);
    return created;
  };
  // The one drag in progress, and how to end it without a release.
  const dragging = useRef<{ readonly cancel: () => void } | null>(null);
  const dragOf = (shown: PaneLayout, divider: Divider): DividerDrag => ({
    hostId: host.id,
    layout: shown,
    divider,
    binding: paneBindingOf(host, shown, divider.firstPaneId),
    path: splitPathOf(shown, divider.splitId),
    shape: splitShapeOf(shown, divider.splitId),
  });
  // Dragging a divider: the tiles follow the pointer once a frame; the split's new ratio goes to Herdr once, on release.
  // The drag belongs to the machine and tab it began on: it ends, sending nothing, when this view
  // goes, shows another tab or machine, the pointer is cancelled, or the window is hidden or loses focus.
  // The area is measured again on every move (the window or the drawer under the tiles may change size meanwhile).
  const startDrag = (event: ReactPointerEvent, divider: Divider): void => {
    const first = area.current?.getBoundingClientRect();
    if (first === undefined || layout === null || event.button !== 0) return;
    event.preventDefault();
    dragging.current?.cancel();
    const drag = dragOf(layout, divider);
    const across = divider.direction === "right";
    const least = leastOf(divider);
    const at = (pointer: { clientX: number; clientY: number }): number => {
      const box = area.current?.getBoundingClientRect() ?? first;
      const origin = across ? box.left + divider.frame.left * box.width : box.top + divider.frame.top * box.height;
      const length = across ? divider.frame.width * box.width : divider.frame.height * box.height;
      return Math.min(1 - least, Math.max(least, ((across ? pointer.clientX : pointer.clientY) - origin) / Math.max(1, length)));
    };
    const finish = (): boolean => {
      if (dragging.current !== owner) return false;
      dragging.current = null;
      window.removeEventListener("pointermove", move);
      window.removeEventListener("pointerup", up);
      window.removeEventListener("pointercancel", cancel);
      window.removeEventListener("blur", cancel);
      window.removeEventListener("visibilitychange", hidden);
      document.body.classList.remove("resizing", `resizing-${divider.direction}`);
      return true;
    };
    // Pointer moves come faster than frames: the latest one is shown once a frame.
    let pending: number | null = null;
    const move = (pointer: PointerEvent): void => {
      if (dragging.current !== owner) return;
      const first = pending === null;
      pending = at(pointer);
      if (!first) return;
      requestAnimationFrame(() => {
        const shown = pending;
        pending = null;
        if (dragging.current === owner && shown !== null) latest.current.onResizing(drag, shown);
      });
    };
    const up = (pointer: PointerEvent): void => {
      if (finish()) latest.current.onResize(drag, at(pointer));
    };
    const cancel = (): void => {
      if (finish()) latest.current.onResizeCancel(drag);
    };
    // visibilitychange is fired at the document and bubbles to the window.
    const hidden = (): void => {
      if (document.visibilityState === "hidden") cancel();
    };
    const owner = { cancel };
    dragging.current = owner;
    window.addEventListener("pointermove", move);
    window.addEventListener("pointerup", up);
    window.addEventListener("pointercancel", cancel);
    window.addEventListener("blur", cancel);
    window.addEventListener("visibilitychange", hidden);
    document.body.classList.add("resizing", `resizing-${divider.direction}`);
  };
  // An arrow key on a focused divider moves it a step, as a release there would.
  const nudge = (event: ReactKeyboardEvent, divider: Divider): void => {
    const to = layout === null ? null : nudgedAt(divider, event.key, event.shiftKey);
    if (to === null || layout === null) return;
    event.preventDefault();
    event.stopPropagation();
    props.onResize(dragOf(layout, divider), to);
  };
  // Another machine or tab in this view, the tab arranged otherwise (a pane on another side of a
  // split, the panes' order kept or not; ratios aside), or the view gone: a drag in progress ends with nothing sent.
  const arrangement = useMemo(() => (layout === null ? null : arrangementOf(layout)), [layout]);
  useEffect(() => () => dragging.current?.cancel(), [host.id, layout?.tabId, arrangement]);
  // The focused tile's drawer, named by its tile ("1 · claude") when the tab shows several.
  const focusedEntry = tiles.find((entry) => entry.paneId === focusedPaneId);
  const drawer = focusedEntry?.row?.isAgent === true ? (props.drawer ?? null) : null;
  latestDrawer.current = drawer;
  const focusedOwner = lone !== null || focusedEntry?.row == null ? undefined : `${String(focusedEntry.index + 1)} · ${focusedEntry.row.name}`;
  const nameOf = (paneId: string): string => tiles.find((entry) => entry.paneId === paneId)?.row?.name ?? "pane";
  const overflow = props.overflow ?? [];
  const activeTileIds = new Set(tiles.map((entry) => entry.paneId));
  for (const cachedId of tileCallbacks.current.keys()) {
    if (!activeTileIds.has(cachedId)) tileCallbacks.current.delete(cachedId);
  }
  const tileOf = (entry: TileEntry) => {
    const focused = entry.paneId === focusedPaneId;
    const maximized = entry.paneId === maximizedPaneId;
    const covered = entry.covered === true;
    const callbacks = callbacksFor(entry.paneId);
    const tileChrome: TileChrome = {
      lone: lone !== null,
      index: entry.index,
      focused,
      focusSignal,
      maximized,
      covered,
      drawerOpen: entry.drawerOpen === true,
      drawerNeedsYou: entry.drawerNeedsYou === true,
      onFocus: callbacks.onFocus,
      onToggleMaximize: callbacks.onToggleMaximize,
      ...(props.onToggleDrawer === undefined ? {} : { onToggleDrawer: callbacks.onToggleDrawer }),
    };
    const stableDrawer: DrawerView | null =
      lone === null || drawer === null
        ? null
        : {
            ...drawer,
            onToggle: callbacks.onDrawerToggle,
            onNewShell: callbacks.onDrawerNewShell,
            onCloseShell: callbacks.onDrawerCloseShell,
            onSelectShell: callbacks.onDrawerSelectShell,
            onHeight: callbacks.onDrawerHeight,
            onEscape: callbacks.onDrawerEscape,
            onDismissNote: callbacks.onDrawerDismissNote,
          };
    const className = ["tile", lone !== null ? "lone" : focused ? "focused" : "", maximized ? "max" : "", covered ? "covered" : ""].filter(Boolean).join(" ");
    return (
      // Keyed by the pane: the same tile, and so the same Chat and terminal, whatever the tab shows around it.
      <section key={entry.paneId} className={className} style={place(entry.frame)} data-tile={entry.paneId} inert={covered} aria-hidden={covered || undefined}>
        {entry.row === null ? (
          // A pane Herdr's layout has that the sidebar does not list yet (a split just made).
          <div className="tile-in" onMouseDownCapture={() => callbacks.onFocus(false)}>
            <div className="tile-h">
              <span className="tn">{entry.index + 1}</span>
              <span className="nm">New pane</span>
            </div>
            <div className="tile-wait">Waiting for Herdr to list this pane…</div>
          </div>
        ) : (
          <MainPane
            host={host}
            row={entry.row}
            tab={lone?.tab ?? entry.view}
            onTab={callbacks.onTab}
            mac={props.mac}
            fontSize={fontSize}
            boxShown={boxShown}
            onBoxShown={callbacks.onBoxShown}
            ghostty={lone?.ghostty ?? hiddenGhostty}
            onOpenInGhostty={callbacks.onOpenInGhostty}
            onSplitMenu={callbacks.onSplitMenu}
            onClose={callbacks.onClose}
            {...(lone?.menuContext === undefined ? {} : { menuContext: callbacks.menuContext })}
            {...(lone?.onRename === undefined ? {} : { onRename: callbacks.onRename })}
            {...(lone?.onOpenPane === undefined ? {} : { onOpenPane: callbacks.onOpenPane })}
            drawer={stableDrawer}
            onReviewCommand={props.onReviewCommand}
            tile={tileChrome}
          />
        )}
      </section>
    );
  };
  const focusKey = props.mac ? "⌥⌘↩" : "Ctrl+Alt+Enter";
  return (
    <main className={lone !== null ? "main area" : "main area split"}>
      {lone !== null ? null : (
        <div className="mh split-h">
          <span className="who">
            <span className="nm">{title}</span>
            <span className="wsn">{props.overflow === undefined || overflow.length === 0 ? `${tiles.length} panes` : `${tiles.length + overflow.length} panes, ${tiles.length} shown`}</span>
          </span>
          {props.herdrZoomed === true ? (
            props.onUnzoomInHerdr === undefined ? (
              <span className="zoomed-chip">Zoomed in Herdr</span>
            ) : (
              <button className="zoomed-chip" title="Herdr has this tab zoomed (on every screen that shows it): unzoom it in Herdr" onClick={props.onUnzoomInHerdr}>
                Zoomed in Herdr · Unzoom
              </button>
            )
          ) : null}
          <span className="sp" />
          {maximizedPaneId === null || props.onToggleMaximize === undefined ? null : (
            <button className="btn sm restore-split" title={`Show every tile again (${focusKey} or Esc)`} onClick={() => props.onToggleMaximize?.(maximizedPaneId)}>
              Restore split
            </button>
          )}
        </div>
      )}
      {overflow.length === 0 ? null : (
        <nav className="tile-overflow" aria-label="More panes in this tab">
          <span className="tile-overflow-l">Not shown:</span>
          {overflow.map((entry) => (
            <button
              key={entry.paneId}
              className="tile-overflow-b"
              title={`Show ${entry.row?.name ?? "this pane"} in place of the focused tile`}
              onClick={() => props.onOverflow?.(entry.paneId)}
            >
              {entry.row === null ? null : <Glyph glyph={entry.row.glyph} />}
              <span className="nm">{entry.row?.name ?? "New pane"}</span>
            </button>
          ))}
        </nav>
      )}
      <div className={lone !== null ? "tiles lone" : "tiles"} ref={area}>
        {tiles.map(tileOf)}
        {dividers.map((divider) => (
          <div
            key={divider.splitId}
            className={`divider ${divider.direction}`}
            style={dividerPlace(divider)}
            role="separator"
            tabIndex={0}
            aria-orientation={divider.direction === "right" ? "vertical" : "horizontal"}
            aria-label={`Resize ${nameOf(divider.firstPaneId)} and its neighbour`}
            aria-valuemin={0}
            aria-valuemax={100}
            aria-valuenow={Math.round(divider.at * 100)}
            title="Drag, or arrow keys, to resize; double-click for half and half"
            onPointerDown={(event) => startDrag(event, divider)}
            onKeyDown={(event) => nudge(event, divider)}
            onDoubleClick={() => {
              if (layout !== null) props.onResize(dragOf(layout, divider), 0.5);
            }}
          />
        ))}
      </div>
      {drawer === null || !drawer.state.open ? null : (
        <TerminalDrawer host={host} drawer={drawer} fontSize={fontSize} mac={props.mac} {...(focusedOwner === undefined ? {} : { owner: focusedOwner })} />
      )}
    </main>
  );
}
