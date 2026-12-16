import { describe, expect, it, vi } from "vitest";

import { decodeSessionTopology } from "../src/main/herdr/wire";
import { buildDesktopSidebar } from "../src/shared/desktop-sidebar";
import type { HostView } from "../src/shared/ipc-contract";
import { buildQuickJumpCandidates, groupDesktopSidebarByProject, pinKey } from "../src/shared/sidebar-prefs";
import { maxRecentPanes, recordRecentPane } from "../src/shared/recent-panes";
import type { SettingsSection } from "../src/shared/settings";
import { buildPaletteEntries, type CommandPaletteAction } from "../src/renderer/components/CommandPalette";
import { visibleSidebarJumpTargets } from "../src/renderer/components/Sidebar";

const now = Date.parse("2026-12-07T18:00:00.000Z");

function hostsWithManyPanes(count: number): HostView[] {
  const panes = Array.from({ length: count }, (_, idx) => ({
    pane_id: `w1:p${idx + 1}`,
    terminal_id: `t${idx + 1}`,
    workspace_id: "w1",
    tab_id: "w1:t1",
    focused: idx === 0,
    cwd: `/code/app-${idx + 1}`,
    label: `agent-${idx + 1}`,
    agent: "claude",
    agent_status: "idle" as const,
    revision: 1,
  }));
  const agents = panes.map((pane) => ({
    pane_id: pane.pane_id,
    agent: "claude",
    agent_status: "idle" as const,
    status_since_unix_ms: now - 60_000,
  }));
  return [
    {
      id: "host-a",
      name: "Mac Studio",
      kind: "local",
      address: "local",
      platform: "macOS",
      state: "connected",
      error: null,
      fetchedAtMs: now,
      topology: decodeSessionTopology({
        version: "0.9.5",
        protocol: 22,
        workspaces: [{ workspace_id: "w1", number: 1, label: "Main", focused: true, pane_count: count, tab_count: 1, active_tab_id: "w1:t1", agent_status: "idle" }],
        tabs: [{ tab_id: "w1:t1", workspace_id: "w1", number: 1, label: "main", focused: true, pane_count: count, agent_status: "idle" }],
        panes,
        layouts: [],
        agents,
      }),
    },
  ];
}

const sampleActions: CommandPaletteAction[] = [
  { id: "toggle-sidebar", label: "Hide Sidebar", keywords: ["collapse", "panel"], onRun: () => undefined },
  { id: "reload-window", label: "Reload Window", keywords: ["refresh"], onRun: () => undefined },
];

describe("Command Palette QoL upgrades", () => {
  it("caps recent panes at 12 and promotes revisited panes to the front", () => {
    let recents: string[] = [];
    for (let i = 1; i <= 15; i += 1) {
      recents = recordRecentPane(recents, "host-a", `w1:p${i}`);
    }
    expect(recents).toHaveLength(maxRecentPanes);
    expect(recents[0]).toBe(pinKey("host-a", "w1:p15"));
    expect(recents.at(-1)).toBe(pinKey("host-a", "w1:p4"));

    recents = recordRecentPane(recents, "host-a", "w1:p6");
    expect(recents).toHaveLength(maxRecentPanes);
    expect(recents[0]).toBe(pinKey("host-a", "w1:p6"));
    expect(recents.filter((k) => k === pinKey("host-a", "w1:p6"))).toHaveLength(1);
  });

  it("shows up to 12 most recent panes in a Recent section at the top of an empty query", () => {
    const hosts = hostsWithManyPanes(15);
    const candidates = buildQuickJumpCandidates(hosts, { nowUnixMs: now, seenDone: {} });
    const recentPaneKeys = Array.from({ length: 14 }, (_, i) => pinKey("host-a", `w1:p${15 - i}`));

    const entries = buildPaletteEntries(candidates, sampleActions, "", { recentPaneKeys });
    const recentEntries = entries.filter((entry) => entry.kind === "pane" && entry.section === "Recent");
    expect(recentEntries).toHaveLength(12);
    expect(recentEntries[0]!.kind === "pane" ? recentEntries[0]!.candidate.paneId : "").toBe("w1:p15");
    const allPanes = entries.filter((entry) => entry.kind === "pane");
    expect(allPanes).toHaveLength(15);
  });

  it("switches to actions-only mode when the query starts with '>'", () => {
    const hosts = hostsWithManyPanes(3);
    const candidates = buildQuickJumpCandidates(hosts, { nowUnixMs: now, seenDone: {} });
    const opened: SettingsSection[] = [];

    const allActions = buildPaletteEntries(candidates, sampleActions, ">", {
      onOpenSettingsSection: (section) => opened.push(section),
    });
    expect(allActions.every((entry) => entry.kind === "action")).toBe(true);
    expect(allActions.some((entry) => entry.kind === "action" && entry.action.id === "toggle-sidebar")).toBe(true);

    const filtered = buildPaletteEntries(candidates, sampleActions, "> reload", {
      onOpenSettingsSection: (section) => opened.push(section),
    });
    expect(filtered.map((entry) => (entry.kind === "action" ? entry.action.id : ""))).toContain("reload-window");
    expect(filtered.every((entry) => entry.kind === "action")).toBe(true);
  });

  it("surfaces Settings search items and opens directly to the matching section", () => {
    const hosts = hostsWithManyPanes(2);
    const candidates = buildQuickJumpCandidates(hosts, { nowUnixMs: now, seenDone: {} });
    const openSection = vi.fn<(section: SettingsSection) => void>();

    const results = buildPaletteEntries(candidates, sampleActions, "contrast", {
      onOpenSettingsSection: openSection,
    });
    const settingEntry = results.find((entry) => entry.kind === "action" && entry.section === "Settings");
    expect(settingEntry).toBeDefined();
    if (settingEntry?.kind === "action") {
      settingEntry.action.onRun();
    }
    expect(openSection).toHaveBeenCalledWith("appearance");
  });
});

describe("Held-Cmd 1..9 visible-only sidebar jump targets", () => {
  it("excludes folded project groups, folded pinned groups, filtered-out search rows, and returns empty when collapsed", () => {
    const hosts = hostsWithManyPanes(4);
    const sidebar = buildDesktopSidebar(hosts, { nowUnixMs: now, seenDone: {} });
    const groups = groupDesktopSidebarByProject(sidebar);
    expect(groups.length).toBe(4);

    // Fold the first two project groups in Folder/project view.
    const foldedProjects = new Set([groups[0]!.key, groups[1]!.key]);
    const visibleInProject = visibleSidebarJumpTargets(sidebar, {
      grouping: "project",
      foldedProjects,
    });
    expect(visibleInProject.map((t) => t.paneId)).toEqual([groups[2]!.rows[0]!.row.paneID, groups[3]!.rows[0]!.row.paneID]);

    // Folded Pinned group does not lift a pinned pane ahead of visible rows when its host/project is folded.
    const pinnedOnly = visibleSidebarJumpTargets(sidebar, {
      grouping: "project",
      pinnedPaneKeys: [pinKey("host-a", groups[0]!.rows[0]!.row.paneID)],
      pinnedFolded: true,
      foldedProjects,
    });
    expect(pinnedOnly.map((t) => t.paneId)).not.toContain(groups[0]!.rows[0]!.row.paneID);

    // Search filtering excludes non-matching rows.
    const filteredSidebar = buildDesktopSidebar(hosts, { nowUnixMs: now, seenDone: {}, search: "agent-3" });
    const filteredTargets = visibleSidebarJumpTargets(filteredSidebar, { grouping: "host" });
    expect(filteredTargets.map((t) => t.paneId)).toEqual(["w1:p3"]);

    // Collapsed sidebar disables all Cmd+1..9 jump targets.
    expect(visibleSidebarJumpTargets(sidebar, { grouping: "host", collapsed: true })).toEqual([]);
  });
});
