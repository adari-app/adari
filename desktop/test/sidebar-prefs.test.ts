import { describe, expect, it } from "vitest";

import { decodeSessionTopology } from "../src/main/herdr/wire";
import { demoAskScreen } from "../src/main/demo/demo-prompts";
import { appShortcut, type ShortcutKey } from "../src/shared/app-keys";
import { buildDesktopSidebar, type SidebarHost } from "../src/shared/desktop-sidebar";
import { matchPrompt, readingForAgent, readingMatch, type PromptMatch } from "../src/shared/prompt/matcher";
import {
  buildQuickJumpCandidates,
  decodeSidebarPrefs,
  defaultSidebarPrefs,
  folderBasename,
  fuzzyMatchScore,
  groupDesktopSidebarByProject,
  isPanePinned,
  loadSidebarPrefs,
  movePinnedPane,
  nextConnectedNeedsYou,
  parsePinKey,
  pinKey,
  rankQuickJumpCandidates,
  resolvePinnedDesktopRows,
  safePrimaryApproval,
  saveSidebarPrefs,
  setSidebarGrouping,
  sidebarPrefsStorageKey,
  togglePinnedPane,
} from "../src/shared/sidebar-prefs";
import { L, Launch } from "./support/prompt-fixtures";

function keyEvent(key: string, mods: Partial<ShortcutKey> = {}): ShortcutKey {
  return {
    key,
    metaKey: false,
    ctrlKey: false,
    altKey: false,
    shiftKey: false,
    ...mods,
  };
}

function makeMemoryStorage(): Pick<Storage, "getItem" | "setItem"> & { readonly map: Map<string, string> } {
  const map = new Map<string, string>();
  return {
    map,
    getItem: (k: string) => map.get(k) ?? null,
    setItem: (k: string, v: string) => {
      map.set(k, v);
    },
  };
}

function matchFor(text: string, kind: string | null = "claude"): PromptMatch {
  const found = readingMatch(readingForAgent(matchPrompt(text, "w1:p1"), kind));
  if (found === null) throw new Error("expected prompt match");
  return found;
}

const now = Date.parse("2026-12-07T18:00:00.000Z");

function sampleHosts(): SidebarHost[] {
  return [
    {
      id: "mac-mini",
      name: "Mac mini",
      kind: "ssh",
      platform: "macOS",
      state: "connected",
      error: null,
      topology: decodeSessionTopology({
        version: "0.9.5",
        protocol: 22,
        workspaces: [
          { workspace_id: "w1", number: 1, label: "Adari", focused: true, pane_count: 3, tab_count: 2, active_tab_id: "w1:t1", agent_status: "blocked" },
          { workspace_id: "w2", number: 2, label: "Billing", focused: false, pane_count: 2, tab_count: 1, active_tab_id: "w2:t1", agent_status: "done" },
        ],
        tabs: [
          { tab_id: "w1:t1", workspace_id: "w1", number: 1, label: "cmdk", focused: true, pane_count: 2, agent_status: "blocked" },
          { tab_id: "w1:t2", workspace_id: "w1", number: 2, label: "tests", focused: false, pane_count: 1, agent_status: "working" },
          { tab_id: "w2:t1", workspace_id: "w2", number: 1, label: "stripe", focused: false, pane_count: 2, agent_status: "done" },
        ],
        panes: [
          { pane_id: "w1:p1", terminal_id: "t1", workspace_id: "w1", tab_id: "w1:t1", focused: true, cwd: "/Volumes/Data/Code/adari", label: "palette-ui", agent: "claude", agent_status: "blocked", revision: 1 },
          { pane_id: "w1:p2", terminal_id: "t2", workspace_id: "w1", tab_id: "w1:t1", focused: false, cwd: "/Volumes/Data/Code/adari", label: "drawer-shell", agent_status: "unknown", revision: 1 },
          { pane_id: "w1:p3", terminal_id: "t3", workspace_id: "w1", tab_id: "w1:t2", focused: false, cwd: "/Volumes/Data/Code/adari", label: "unit-runner", agent: "codex", agent_status: "working", revision: 1 },
          { pane_id: "w2:p1", terminal_id: "t4", workspace_id: "w2", tab_id: "w2:t1", focused: false, cwd: "/Volumes/Data/Code/billing-api", label: "invoice-fix", agent: "claude", agent_status: "done", revision: 1 },
          { pane_id: "w2:p2", terminal_id: "t5", workspace_id: "w2", tab_id: "w2:t1", focused: false, cwd: "/Volumes/Data/Code/billing-api", label: "zsh", agent_status: "unknown", revision: 1 },
        ],
        layouts: [],
        agents: [
          { pane_id: "w1:p1", agent: "claude", agent_status: "blocked", status_since_unix_ms: now - 60_000 },
          { pane_id: "w1:p3", agent: "codex", agent_status: "working", status_since_unix_ms: now - 120_000 },
          { pane_id: "w2:p1", agent: "claude", agent_status: "done", status_since_unix_ms: now - 30_000 },
        ],
      }),
    },
    {
      id: "build-box",
      name: "Build Box",
      kind: "ssh",
      platform: "Linux",
      state: "connected",
      error: null,
      topology: decodeSessionTopology({
        version: "0.9.5",
        protocol: 22,
        workspaces: [
          { workspace_id: "w9", number: 1, label: "Backend", focused: true, pane_count: 2, tab_count: 1, active_tab_id: "w9:t1", agent_status: "working" },
        ],
        tabs: [
          { tab_id: "w9:t1", workspace_id: "w9", number: 1, label: "deploy", focused: true, pane_count: 2, agent_status: "working" },
        ],
        panes: [
          { pane_id: "w9:p1", terminal_id: "t9", workspace_id: "w9", tab_id: "w9:t1", focused: true, cwd: "/srv/adari", label: "release-bot", agent: "grok", agent_status: "idle", revision: 1 },
          { pane_id: "w9:p2", terminal_id: "t10", workspace_id: "w9", tab_id: "w9:t1", focused: false, cwd: "/srv/worker", label: "queue-agent", agent: "claude", agent_status: "done", revision: 1 },
        ],
        layouts: [],
        agents: [
          { pane_id: "w9:p1", agent: "grok", agent_status: "idle", input_pending: true, status_since_unix_ms: now - 10_000 },
          { pane_id: "w9:p2", agent: "claude", agent_status: "done", status_since_unix_ms: now - 300_000 },
        ],
      }),
    },
  ];
}

describe("sidebar preferences persistence and pinning", () => {
  it("defaults to host grouping and empty pins, and round-trips through storage", () => {
    const storage = makeMemoryStorage();
    expect(loadSidebarPrefs(storage)).toEqual(defaultSidebarPrefs);

    let prefs = setSidebarGrouping(defaultSidebarPrefs, "project");
    prefs = togglePinnedPane(prefs, "mac-mini", "w1:p1");
    prefs = togglePinnedPane(prefs, "build-box", "w9:p1");
    saveSidebarPrefs(storage, prefs);

    expect(storage.map.has(sidebarPrefsStorageKey)).toBe(true);
    expect(loadSidebarPrefs(storage)).toEqual({
      grouping: "project",
      pinnedPaneKeys: ["mac-mini::w1:p1", "build-box::w9:p1"],
    });
  });

  it("leniently decodes malformed values and deduplicates pin keys", () => {
    expect(decodeSidebarPrefs(null)).toEqual(defaultSidebarPrefs);
    expect(
      decodeSidebarPrefs({
        grouping: "unknown",
        pinnedPaneKeys: ["bad-key", "a::p1", "a::p1", "::empty", "empty::", 42, "b::p2"],
      }),
    ).toEqual({
      grouping: "host",
      pinnedPaneKeys: ["a::p1", "b::p2"],
    });
  });

  it("toggles pins and reorders pinned panes up and down cleanly", () => {
    const k1 = pinKey("h1", "p1");
    const k2 = pinKey("h1", "p2");
    const k3 = pinKey("h2", "p3");
    expect(parsePinKey(k1)).toEqual({ hostId: "h1", paneId: "p1" });
    expect(parsePinKey("missing-sep")).toBeNull();

    let prefs = togglePinnedPane(defaultSidebarPrefs, "h1", "p1");
    prefs = togglePinnedPane(prefs, "h1", "p2");
    prefs = togglePinnedPane(prefs, "h2", "p3");
    expect(isPanePinned(prefs, "h1", "p2")).toBe(true);

    // Move p3 up once, then verify boundaries stay no-ops.
    prefs = movePinnedPane(prefs, k3, "up");
    expect(prefs.pinnedPaneKeys).toEqual([k1, k3, k2]);
    expect(movePinnedPane(prefs, k1, "up").pinnedPaneKeys).toEqual([k1, k3, k2]);
    expect(movePinnedPane(prefs, k2, "down").pinnedPaneKeys).toEqual([k1, k3, k2]);

    // Move k1 down once and unpin k3.
    prefs = movePinnedPane(prefs, k1, "down");
    expect(prefs.pinnedPaneKeys).toEqual([k3, k1, k2]);
    prefs = togglePinnedPane(prefs, "h2", "p3");
    expect(prefs.pinnedPaneKeys).toEqual([k1, k2]);
    expect(isPanePinned(prefs, "h2", "p3")).toBe(false);
  });
});

describe("fuzzy matcher and default ranking", () => {
  it("extracts folder basenames cleanly", () => {
    expect(folderBasename("/Volumes/Data/Code/adari/")).toBe("adari");
    expect(folderBasename("C:\\repo\\web\\")).toBe("web");
    expect(folderBasename(undefined)).toBe("");
  });

  it("scores exact > prefix > word boundary > substring > subsequence > null", () => {
    const exact = fuzzyMatchScore("adari", "adari")!;
    const prefix = fuzzyMatchScore("adari", "adari-desktop")!;
    const boundary = fuzzyMatchScore("adari", "work/adari-app")!;
    const substring = fuzzyMatchScore("adari", "myadariapp")!;
    const subseq = fuzzyMatchScore("adr", "adari")!;
    expect(exact).toBeGreaterThan(prefix);
    expect(prefix).toBeGreaterThan(boundary);
    expect(boundary).toBeGreaterThan(substring);
    expect(substring).toBeGreaterThan(subseq);
    expect(subseq).toBeGreaterThan(0);
    expect(fuzzyMatchScore("xyz", "adari")).toBeNull();
    // Case and diacritic insensitive
    expect(fuzzyMatchScore("cafe", "Café-API")).not.toBeNull();
  });

  it("ranks empty queries as Pinned -> Needs You -> Working -> Recently Active Done -> Rest", () => {
    const hosts = sampleHosts();
    const candidates = buildQuickJumpCandidates(hosts, {
      nowUnixMs: now,
      drawerShells: { "mac-mini": new Set(["w1:p2"]) },
      pinnedPaneKeys: ["build-box::w9:p2"],
    });
    // Drawer shell w1:p2 must be excluded.
    expect(candidates.some((c) => c.paneId === "w1:p2")).toBe(false);

    const ranked = rankQuickJumpCandidates(candidates, "");
    expect(ranked.map((r) => r.candidate.pinKey)).toEqual([
      "build-box::w9:p2", // Pinned first even though status is done
      "build-box::w9:p1", // Needs you (inputPending, newest: -10s)
      "mac-mini::w1:p1",  // Needs you (blocked, -60s)
      "mac-mini::w1:p3",  // Working (-120s)
      "mac-mini::w2:p1",  // Done (-30s)
      "mac-mini::w2:p2",  // Plain shell last
    ]);
  });

  it("supports multi-token fuzzy search across host, workspace, folder, tab, and agent kind", () => {
    const candidates = buildQuickJumpCandidates(sampleHosts(), { nowUnixMs: now });

    const byHostAndKind = rankQuickJumpCandidates(candidates, "build grok");
    expect(byHostAndKind.map((r) => r.candidate.pinKey)).toEqual(["build-box::w9:p1"]);

    const byTabAndFolder = rankQuickJumpCandidates(candidates, "stripe billing");
    expect(byTabAndFolder[0]?.candidate.pinKey).toBe("mac-mini::w2:p1");

    const bySubseq = rankQuickJumpCandidates(candidates, "pltui");
    expect(bySubseq[0]?.candidate.pinKey).toBe("mac-mini::w1:p1");
  });
});

describe("sidebar project grouping and pinned rows resolution", () => {
  it("groups rows across hosts by folder basename and prioritizes groups needing you", () => {
    const hosts = sampleHosts();
    const sidebar = buildDesktopSidebar(hosts, {
      nowUnixMs: now,
      drawerShells: { "mac-mini": new Set(["w1:p2"]) },
    });
    const groups = groupDesktopSidebarByProject(sidebar);
    // "adari" contains panes from both mac-mini (/Volumes/Data/Code/adari) and build-box (/srv/adari)
    expect(groups[0]?.label).toBe("adari");
    expect(groups[0]?.needsYouCount).toBe(2);
    expect(groups[0]?.rows.map((r) => r.key)).toEqual(["mac-mini/w1:p1", "mac-mini/w1:p3", "build-box/w9:p1"]);
    expect(groups.map((g) => g.label)).toEqual(["adari", "billing-api", "worker"]);

    const pinned = resolvePinnedDesktopRows(sidebar, ["build-box::w9:p2", "mac-mini::w1:p1", "missing::p0"]);
    expect(pinned.map((entry) => entry.key)).toEqual(["build-box/w9:p2", "mac-mini/w1:p1"]);
  });
});

describe("keyboard shortcuts and triage safety", () => {
  it("recognizes Cmd+K / Ctrl+K and Cmd+Shift+Enter / Ctrl+Shift+Enter without breaking existing shortcuts", () => {
    expect(appShortcut(keyEvent("k", { metaKey: true }), true)).toBe("commandPalette");
    expect(appShortcut(keyEvent("K", { ctrlKey: true }), false)).toBe("commandPalette");
    expect(appShortcut(keyEvent("k", { ctrlKey: true }), true)).toBeNull();
    expect(appShortcut(keyEvent("k", { metaKey: true, shiftKey: true }), true)).toBeNull();

    expect(appShortcut(keyEvent("Enter", { metaKey: true, shiftKey: true }), true)).toBe("triageNext");
    expect(appShortcut(keyEvent("Enter", { ctrlKey: true, shiftKey: true }), false)).toBe("triageNext");
    // Normal Enter and Cmd+Enter remain untouched (not intercepted by appShortcut).
    expect(appShortcut(keyEvent("Enter", {}), true)).toBeNull();
    expect(appShortcut(keyEvent("Enter", { metaKey: true }), true)).toBeNull();
    expect(appShortcut(keyEvent("Enter", { ctrlKey: true }), false)).toBeNull();
    // Existing shortcuts intact.
    expect(appShortcut(keyEvent("J", { metaKey: true, shiftKey: true }), true)).toBe("nextNeedsYou");
    expect(appShortcut(keyEvent("j", { metaKey: true }), true)).toBe("toggleTerminal");
  });

  it("allows 1-click primary approval for edit/bash approvals and blocks questions or session-wide grants", () => {
    const bashMatch = matchFor(L.claude2_1_303Bash);
    const bashOpt = safePrimaryApproval(bashMatch);
    expect(bashOpt).not.toBeNull();
    expect(bashOpt?.key).toBe("1");

    const editMatch = matchFor(Launch.pairingPrompt);
    expect(safePrimaryApproval(editMatch)).not.toBeNull();

    // Multi-choice question is NOT a safe 1-click approval.
    const askMatch = matchFor(demoAskScreen);
    expect(safePrimaryApproval(askMatch)).toBeNull();

    // Session-wide grant option must never be auto-approved via triage shortcut.
    const sessionWideMatch: PromptMatch = {
      ...bashMatch,
      options: bashMatch.options.map((opt, idx) => (idx === 0 ? { ...opt, isSessionWide: true } : opt)),
    };
    expect(safePrimaryApproval(sessionWideMatch, 0)).toBeNull();
  });

  it("jumps to next waiting agent across connected hosts only", () => {
    const hosts = sampleHosts();
    const offlineHost: SidebarHost = { ...hosts[1]!, state: "offline" };
    const sidebar = buildDesktopSidebar([hosts[0]!, offlineHost], { nowUnixMs: now });
    const next = nextConnectedNeedsYou(sidebar, [hosts[0]!, offlineHost], "mac-mini/w1:p1");
    expect(next?.hostId).toBe("mac-mini");

    const allConnected = buildDesktopSidebar(hosts, { nowUnixMs: now });
    const cross = nextConnectedNeedsYou(allConnected, hosts, "build-box/w9:p1");
    expect(cross?.key).toBe("mac-mini/w1:p1");
  });
});
