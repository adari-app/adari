// The pane area in App's tree (renderer/split/SplitView.tsx): one SplitView for
// one tile or several, each tile the pane's own MainPane. App's tree holds the
// SplitView element only; these render it on its own hooks host (the test has
// mocked react with fake-hooks) to reach the tiles as SplitView gives them.

import { HookHost, elements } from "./fake-hooks";

type Element = ReturnType<typeof elements>[number];

const named = (tree: unknown, name: string): Element[] =>
  elements(tree).filter((candidate) => typeof candidate.type === "function" && (candidate.type as { name: string }).name === name);

/** The pane area's own tree (SplitView rendered once with App's props), or undefined when App shows no pane. */
export function areaTree(appTree: unknown): unknown {
  const area = named(appTree, "SplitView")[0];
  if (area === undefined) return undefined;
  const host = new HookHost(area.type as (props: object) => unknown, area.props);
  host.render();
  host.unmount();
  return host.tree;
}

/** Every tile's MainPane element, in the area's order. */
export function tilePanes(appTree: unknown): Element[] {
  const tree = areaTree(appTree);
  return tree === undefined ? [] : named(tree, "MainPane");
}

/** The focused (or only) tile's MainPane element, as the pane area gives it; undefined when App shows no pane. */
export function shownPane(appTree: unknown): Element | undefined {
  const panes = tilePanes(appTree);
  return panes.find((pane) => (pane.props["tile"] as { focused?: boolean } | undefined)?.focused === true) ?? panes[0];
}

/** A tile's MainPane props as SplitView gives them to one of several tiles (the slim header), focused. */
export function slimTileProps(options: {
  readonly host: unknown;
  readonly row: unknown;
  readonly view: string;
  readonly onView?: (view: string) => void;
  readonly focused?: boolean;
  readonly maximized?: boolean;
  readonly onToggleMaximize?: () => void;
}): Record<string, unknown> {
  const none = (): undefined => undefined;
  return {
    host: options.host,
    row: options.row,
    tab: options.view,
    onTab: options.onView ?? none,
    mac: true,
    fontSize: 13,
    boxShown: false,
    onBoxShown: none,
    ghostty: { shown: false },
    onOpenInGhostty: none,
    onSplitMenu: none,
    onClose: none,
    drawer: null,
    tile: {
      lone: false,
      index: 0,
      focused: options.focused ?? true,
      focusSignal: 0,
      maximized: options.maximized ?? false,
      onFocus: none,
      onToggleMaximize: options.onToggleMaximize ?? none,
    },
  };
}
