// Value comparators for memoized pane views (MainPane, ChatView): keep a pane's
// subtree from re-rendering when an unrelated pane or machine updates in hostsChanged,
// while still reacting to every change of this pane's own state, topology entry,
// agent session, start screen, integrations, update marks, or host connection.

import type { GhosttyAvailability, HostView } from "../../shared/ipc-contract";
import type { SidebarRow } from "../../shared/sidebar-model";
import { startScreenOf } from "../../shared/prompt/start-screen";
import type { DrawerView } from "../terminal/TerminalDrawer";
import type { TileChrome } from "./MainPane";

function jsonSafe(value: unknown): string {
  return JSON.stringify(value, (_key, item) => (typeof item === "bigint" ? `${item}n` : item));
}

function sameOptionalJson(a: unknown, b: unknown): boolean {
  if (Object.is(a, b)) return true;
  if (a === undefined || b === undefined || a === null || b === null) return false;
  return jsonSafe(a) === jsonSafe(b);
}

/** Whether every field of `row` that MainPane or ChatView reads is equal. */
export function sameSidebarRow(a: SidebarRow, b: SidebarRow): boolean {
  if (a === b) return true;
  return (
    a.paneID === b.paneID &&
    a.tabID === b.tabID &&
    a.workspaceID === b.workspaceID &&
    a.workspaceLabel === b.workspaceLabel &&
    a.cwd === b.cwd &&
    a.name === b.name &&
    a.nameSource === b.nameSource &&
    a.kind === b.kind &&
    a.isAgent === b.isAgent &&
    a.status === b.status &&
    a.glyph === b.glyph &&
    a.statusSinceUnixMs === b.statusSinceUnixMs &&
    a.exitedAgent === b.exitedAgent &&
    a.updateReady === b.updateReady
  );
}

/**
 * Whether every field of `host` that affects `paneId` (host connection/identity,
 * this pane's topology pane/agent/tab/workspace entries, run arrival, start screen,
 * integrations, update marks, and madePanes membership) is equal.
 */
export function samePaneHost(a: HostView, b: HostView, paneId: string): boolean {
  if (a === b) return true;
  if (
    a.id !== b.id ||
    a.name !== b.name ||
    a.kind !== b.kind ||
    a.state !== b.state ||
    a.connection !== b.connection ||
    a.incarnation !== b.incarnation ||
    a.epoch !== b.epoch ||
    a.catchingUp !== b.catchingUp
  ) {
    return false;
  }
  if (a.run?.connection !== b.run?.connection || a.run?.arrivals[paneId] !== b.run?.arrivals[paneId]) {
    return false;
  }
  if (startScreenOf(a, paneId) !== startScreenOf(b, paneId)) return false;
  if ((a.updateReady?.includes(paneId) ?? false) !== (b.updateReady?.includes(paneId) ?? false)) return false;
  if (a.updateSuggestions?.[paneId] !== b.updateSuggestions?.[paneId]) return false;
  if ((a.madePanes?.includes(paneId) ?? false) !== (b.madePanes?.includes(paneId) ?? false)) return false;
  if (!sameOptionalJson(a.integrations, b.integrations)) return false;
  if (!sameOptionalJson(a.integrationsUnread, b.integrationsUnread)) return false;

  const topoA = a.topology;
  const topoB = b.topology;
  if (topoA === topoB) return true;
  if (topoA === null || topoB === null) return false;

  const paneA = topoA.panes.find((pane) => pane.paneID === paneId);
  const paneB = topoB.panes.find((pane) => pane.paneID === paneId);
  if (!sameOptionalJson(paneA, paneB)) return false;

  const agentsA = topoA.agents.filter((agent) => agent.paneID === paneId);
  const agentsB = topoB.agents.filter((agent) => agent.paneID === paneId);
  if (agentsA.length !== agentsB.length) return false;
  for (let i = 0; i < agentsA.length; i += 1) {
    if (!sameOptionalJson(agentsA[i], agentsB[i])) return false;
  }

  const tabId = paneA?.tabID;
  if (tabId !== undefined) {
    const tabA = topoA.tabs.find((tab) => tab.tabID === tabId);
    const tabB = topoB.tabs.find((tab) => tab.tabID === tabId);
    if (!sameOptionalJson(tabA, tabB)) return false;
  }

  const workspaceId = paneA?.workspaceID;
  if (workspaceId !== undefined) {
    const wsA = topoA.workspaces.find((ws) => ws.workspaceID === workspaceId);
    const wsB = topoB.workspaces.find((ws) => ws.workspaceID === workspaceId);
    if (!sameOptionalJson(wsA, wsB)) return false;
  }

  return true;
}

export function sameGhostty(a: GhosttyAvailability, b: GhosttyAvailability): boolean {
  if (a === b) return true;
  if (a.shown !== b.shown) return false;
  if (!a.shown || !b.shown) return true;
  if (a.enabled !== b.enabled) return false;
  if (a.enabled || b.enabled) return true;
  return a.reason === b.reason;
}

export function sameTileChrome(a: TileChrome | undefined, b: TileChrome | undefined): boolean {
  if (a === b) return true;
  if (a === undefined || b === undefined) return false;
  return (
    a.lone === b.lone &&
    a.index === b.index &&
    a.focused === b.focused &&
    a.focusSignal === b.focusSignal &&
    a.maximized === b.maximized &&
    (a.covered === true) === (b.covered === true) &&
    (a.drawerOpen === true) === (b.drawerOpen === true) &&
    (a.drawerNeedsYou === true) === (b.drawerNeedsYou === true) &&
    a.onFocus === b.onFocus &&
    a.onToggleMaximize === b.onToggleMaximize &&
    a.onToggleDrawer === b.onToggleDrawer
  );
}

export function sameDrawerView(a: DrawerView | null | undefined, b: DrawerView | null | undefined): boolean {
  if (a === b) return true;
  if (a == null || b == null) return false;
  if (
    a.review !== b.review ||
    a.state.open !== b.state.open ||
    a.state.active !== b.state.active ||
    a.state.height !== b.state.height ||
    a.needsYou !== b.needsYou ||
    a.opening !== b.opening ||
    a.note !== b.note ||
    a.folder !== b.folder ||
    a.wantsKeys !== b.wantsKeys ||
    a.focusSignal !== b.focusSignal ||
    a.shells.length !== b.shells.length
  ) {
    return false;
  }
  for (let i = 0; i < a.shells.length; i += 1) {
    const sa = a.shells[i]!;
    const sb = b.shells[i]!;
    if (sa.paneId !== sb.paneId || sa.label !== sb.label || sa.needsYou !== sb.needsYou) return false;
    if (sa.row === null || sb.row === null) {
      if (sa.row !== sb.row) return false;
    } else if (!sameSidebarRow(sa.row, sb.row)) {
      return false;
    }
  }
  return true;
}
