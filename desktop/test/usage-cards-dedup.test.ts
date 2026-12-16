import fs from "node:fs";
import os from "node:os";
import path from "node:path";

import { createElement } from "react";
import { renderToStaticMarkup } from "react-dom/server";
import { describe, expect, it } from "vitest";

import type { HerdrHostBackend } from "../src/main/herdr/backend";
import {
  discoverLocalUsageProfiles,
  fileUsageSettings,
  memoryUsageSettings,
  UsageService,
  type UsageHostSource,
} from "../src/main/usage-service";
import { AccountCard, RemainingWindowBar } from "../src/renderer/components/UsageModal";
import { UsageRunwayChart } from "../src/renderer/components/UsageRunwayChart";
import type { HostView } from "../src/shared/ipc-contract";
import type { RemoteCommand, RemoteCommandOutput, RemoteCommandRunner } from "../src/shared/remote-command";
import {
  accountDedupKey,
  buildMenuBarUsageSummary,
  buildRunwayRows,
  buildUsageProbeScript,
  computeWindowRunway,
  deduplicateUsageProviders,
  defaultUsageDeckPrefs,
  filterUsageSnapshotByHost,
  formatRunwayPill,
  isUsageSnapshotRequest,
  normalizeUsageDeckPrefs,
  parseUsageProbeOutput,
  pickRunwayAlerts,
  remainingBarTone,
  usageDeckPrefsVersion,
  usageProbeMarkers,
  windowDisplayName,
  type UsageDeckSnapshot,
  type UsageProviderSnapshot,
  type UsageWindow,
} from "../src/shared/usage-quota";

const nowMs = Date.parse("2026-12-10T12:00:00.000Z");
const hour = 3_600_000;
const at = (hours: number): string => new Date(nowMs + hours * hour).toISOString();
const sample = (hours: number, usedPercent: number) => ({ capturedAt: at(hours), usedPercent });

function win(
  id: string,
  label: string,
  windowKind: UsageWindow["windowKind"],
  remainingPercent: number,
  extra: Partial<UsageWindow> = {},
): UsageWindow {
  return {
    id,
    label,
    windowKind,
    remainingPercent,
    usedPercent: 100 - remainingPercent,
    resetsAt: at(windowKind === "5h" ? 2 : 72),
    ...extra,
  };
}

describe("Cross-machine account deduplication", () => {
  it("merges the same email account across Mini and This Mac into 1 card with seenOnHosts, 1 account in pools, and zero duplicate runway/menu-bar/alert rows", () => {
    const miniClaude: UsageProviderSnapshot = {
      id: "mini:claude",
      provider: "claude",
      label: "Claude",
      hostId: "mini",
      hostLabel: "Mini",
      account: "alex@example.com",
      accountEmail: "alex@example.com",
      profileKey: "default",
      checkedAt: at(-0.5),
      dataUpdatedAt: at(-0.5),
      status: "ok",
      planLabel: "Max 20x",
      todayUsd: 12.5,
      thirtyDaysUsd: 120,
      tokens30d: 4_000_000,
      dailyTrend: [{ date: "2026-12-10", costUsd: 12.5, tokens: 400_000 }],
      windows: [
        win("c-5h", "Session", "5h", 40, { history: [sample(-1, 50)] }),
        win("c-7d", "Weekly", "weekly", 72),
      ],
    };

    const macClaude: UsageProviderSnapshot = {
      id: "this-mac:claude",
      provider: "claude",
      label: "Claude",
      hostId: "this-mac",
      hostLabel: "This Mac",
      account: "ALEX@EXAMPLE.COM",
      profileKey: "default",
      checkedAt: at(0),
      dataUpdatedAt: at(0),
      status: "ok",
      planLabel: "Max 20x",
      todayUsd: 7.5,
      thirtyDaysUsd: 80,
      tokens30d: 2_000_000,
      dailyTrend: [{ date: "2026-12-10", costUsd: 7.5, tokens: 200_000 }],
      windows: [
        win("c-5h", "Session", "5h", 30, { history: [sample(-1.5, 40), sample(-0.5, 60), sample(0, 70)] }),
        win("c-7d", "Weekly", "weekly", 68),
      ],
    };

    expect(accountDedupKey(miniClaude)).toBe("email:claude:alex@example.com");
    expect(accountDedupKey(macClaude)).toBe("email:claude:alex@example.com");

    const deck: UsageDeckSnapshot = {
      checkedAt: at(0),
      providers: [miniClaude, macClaude],
    };

    const allView = filterUsageSnapshotByHost(deck, null, defaultUsageDeckPrefs(), nowMs);
    expect(allView.providers).toHaveLength(1);

    const merged = allView.providers[0]!;
    expect(merged.seenOnHosts).toEqual(["Mini", "This Mac"]);
    expect(merged.seenOnHostIds).toEqual(["mini", "this-mac"]);
    expect(merged.mergedAccountIds).toEqual(["mini:claude", "this-mac:claude"]);
    // Fresher reading (This Mac at t=0) wins for quota windows.
    expect(merged.windows[0]!.remainingPercent).toBe(30);
    // Distinct machine spend is summed cleanly (12.5 + 7.5 = 20, 120 + 80 = 200).
    expect(merged.todayUsd).toBe(20);
    expect(merged.thirtyDaysUsd).toBe(200);
    expect(merged.tokens30d).toBe(6_000_000);
    expect(allView.apiValue?.todayUsd).toBe(20);
    expect(allView.apiValue?.total30dUsd).toBe(200);

    // Not counted as 2 accounts in Pools (1 unique account -> 0 pools).
    expect(allView.pools).toHaveLength(0);

    // Runway rows only contain 2 windows (5h + weekly), never 4.
    const runwayRows = buildRunwayRows(allView.providers, defaultUsageDeckPrefs(), nowMs);
    expect(runwayRows).toHaveLength(2);
    expect(runwayRows[0]!.seenOnHosts).toEqual(["Mini", "This Mac"]);

    // Menu bar and runway alerts reflect the deduplicated account once.
    const menu = buildMenuBarUsageSummary(deck, nowMs, defaultUsageDeckPrefs())!;
    expect(menu.headerLine).toBe("Claude (Max 20x) · Session: cap in 1h 30m");
    expect(menu.lines.filter((l) => l.includes("Session"))).toHaveLength(0);

    const alerts = pickRunwayAlerts(deck, { ...defaultUsageDeckPrefs(), runwayAlerts: true }, nowMs);
    expect(alerts).toHaveLength(1);
    expect(alerts[0]!.body).toContain("Mini, This Mac");

    // Per-host filtering preserves each machine's exact individual view.
    const miniOnly = filterUsageSnapshotByHost(deck, "mini", defaultUsageDeckPrefs(), nowMs);
    expect(miniOnly.providers).toHaveLength(1);
    expect(miniOnly.providers[0]!.id).toBe("mini:claude");
    expect(miniOnly.providers[0]!.windows[0]!.remainingPercent).toBe(40);
    expect(miniOnly.apiValue?.todayUsd).toBe(12.5);

    const macOnly = filterUsageSnapshotByHost(deck, "this-mac", defaultUsageDeckPrefs(), nowMs);
    expect(macOnly.providers).toHaveLength(1);
    expect(macOnly.providers[0]!.id).toBe("this-mac:claude");
    expect(macOnly.providers[0]!.windows[0]!.remainingPercent).toBe(30);
    expect(macOnly.apiValue?.todayUsd).toBe(7.5);

    // Rendered AccountCard names both machines on one dedup badge and obeys Hide emails + nicknames.
    const html = renderToStaticMarkup(
      createElement(AccountCard, {
        provider: merged,
        indexInProvider: 0,
        prefs: { ...defaultUsageDeckPrefs(), hideEmails: true, accountNicknames: { "mini:claude": "Main Claude" } },
        nowMs,
        showHostBadge: false,
        onRename: () => undefined,
      }),
    );
    expect(html).toMatch(/title="(Mini, This Mac|This Mac, Mini)"/);
    expect(html.match(/2 machines · deduped/g)).toHaveLength(1);
    expect(html).toContain("Main Claude");
    expect(html).not.toContain("alex@example.com");
  });

  it("prefers ok over error reading when merging, keeps distinct accounts separate, and never falsely merges unnamed profiles across machines", () => {
    const erroredMini: UsageProviderSnapshot = {
      id: "mini:codex",
      provider: "codex",
      label: "Codex",
      hostId: "mini",
      hostLabel: "Mini",
      accountId: "org_abc123",
      checkedAt: at(0),
      status: "error",
      message: "Temporary timeout",
      windows: [],
    };
    const healthyMac: UsageProviderSnapshot = {
      id: "this-mac:codex",
      provider: "codex",
      label: "Codex",
      hostId: "this-mac",
      hostLabel: "This Mac",
      accountId: "org_abc123",
      checkedAt: at(-0.2),
      status: "ok",
      planLabel: "Pro",
      windows: [win("x-5h", "Five Hour Limit", "5h", 82)],
    };
    const secondCodex: UsageProviderSnapshot = {
      id: "mini:codex:work",
      provider: "codex",
      label: "Codex Work",
      hostId: "mini",
      hostLabel: "Mini",
      accountId: "org_xyz999",
      checkedAt: at(0),
      status: "ok",
      planLabel: "Team",
      windows: [win("x-5h", "Five Hour Limit", "5h", 55)],
    };
    // Unnamed local Cursor accounts on different hosts (no email, no accountId, no profileFingerprint) stay separate.
    const cursorMini: UsageProviderSnapshot = {
      id: "mini:cursor",
      provider: "cursor",
      label: "Cursor",
      hostId: "mini",
      hostLabel: "Mini",
      account: "pro",
      checkedAt: at(0),
      status: "ok",
      windows: [win("u1", "Weekly", "weekly", 60)],
    };
    const cursorMac: UsageProviderSnapshot = {
      id: "this-mac:cursor",
      provider: "cursor",
      label: "Cursor",
      hostId: "this-mac",
      hostLabel: "This Mac",
      account: "pro",
      checkedAt: at(0),
      status: "ok",
      windows: [win("u2", "Weekly", "weekly", 90)],
    };

    const deduped = deduplicateUsageProviders([erroredMini, healthyMac, secondCodex, cursorMini, cursorMac]);
    expect(deduped).toHaveLength(4);

    const mergedCodex = deduped.find((p) => p.accountId === "org_abc123")!;
    expect(mergedCodex.status).toBe("ok");
    expect(mergedCodex.windows).toHaveLength(1);
    expect(mergedCodex.seenOnHosts).toEqual(["Mini", "This Mac"]);

    // Pools count exactly 2 distinct Codex accounts (not 3).
    const allView = filterUsageSnapshotByHost(
      { checkedAt: at(0), providers: [erroredMini, healthyMac, secondCodex] },
      null,
      defaultUsageDeckPrefs(),
      nowMs,
    );
    expect(allView.pools).toHaveLength(1);
    expect(allView.pools![0]!.accountCount).toBe(2);
  });
});

describe("Window label cleanup", () => {
  it("strips duplicated provider prefixes and Remaining/Used suffixes", () => {
    expect(windowDisplayName({ label: "Codex · Codex · Weekly Limit" })).toBe("Weekly");
    expect(windowDisplayName({ label: "Antigravity Antigravity (agy) Gemini Models · Weekly Limit Remaining" })).toBe(
      "Gemini Weekly",
    );
    expect(windowDisplayName({ label: "Weekly Limit Remaining", group: "Gemini Models" })).toBe("Gemini Weekly");
    expect(windowDisplayName({ label: "Five Hour Limit Remaining", group: "Gemini Models" })).toBe("Gemini (5h)");
    expect(windowDisplayName({ label: "Weekly Limit", group: "Claude and GPT models" })).toBe("Claude & GPT Weekly");
    expect(windowDisplayName({ label: "Five Hour Limit Remaining" })).toBe("Session (5h)");
    expect(windowDisplayName({ label: "Weekly Limit" })).toBe("Weekly");
    expect(windowDisplayName({ label: "Sonnet" })).toBe("Sonnet");
  });

  it("renders zero duplicated provider titles in AccountCard and UsageRunwayChart", () => {
    const agyCard: UsageProviderSnapshot = {
      id: "mini:agy",
      provider: "agy",
      label: "Antigravity (agy)",
      hostId: "mini",
      hostLabel: "Mini",
      checkedAt: at(0),
      status: "ok",
      windows: [
        win("g-7d", "Weekly Limit Remaining", "weekly", 62, { group: "Gemini Models" }),
        win("g-5h", "Five Hour Limit Remaining", "5h", 88, { group: "Gemini Models" }),
      ],
    };

    const cardHtml = renderToStaticMarkup(
      createElement(AccountCard, {
        provider: agyCard,
        indexInProvider: 0,
        prefs: defaultUsageDeckPrefs(),
        nowMs,
        showHostBadge: true,
        onRename: () => undefined,
      }),
    );
    expect(cardHtml).toContain("Antigravity");
    expect(cardHtml).not.toContain("Antigravity (agy)");
    expect(cardHtml).toContain(">Gemini Weekly<");
    expect(cardHtml).toContain(">Gemini 5h<");
    expect(cardHtml).toContain(">62% left<");
    expect(cardHtml).toContain(">88% left<");
    expect(cardHtml).not.toContain("Remaining");

    const rows = buildRunwayRows([agyCard], defaultUsageDeckPrefs(), nowMs);
    const chartHtml = renderToStaticMarkup(createElement(UsageRunwayChart, { row: rows[0]!, nowMs }));
    expect(chartHtml).toContain("Antigravity · Gemini Weekly");
    expect(chartHtml).not.toContain("Antigravity · Antigravity");
  });
});

describe("Remaining-left color bands, pace marker, and runway pill formatting", () => {
  it("classifies emerald (healthy), amber (warn), and rose (critical) tones accurately", () => {
    const safeRunway = computeWindowRunway(win("s1", "Session", "5h", 75), nowMs);
    const watchRunway = computeWindowRunway(
      win("s2", "Session", "5h", 50, { history: [sample(-2, 10), sample(-1, 30), sample(0, 50)] }),
      nowMs,
    );
    const capRunway = computeWindowRunway(
      win("s3", "Session", "5h", 30, { history: [sample(-1.5, 40), sample(-0.5, 60), sample(0, 70)] }),
      nowMs,
    );
    const cappedRunway = computeWindowRunway(win("s4", "Session", "5h", 0), nowMs);

    expect(remainingBarTone(100, safeRunway)).toBe("healthy");
    expect(remainingBarTone(50, safeRunway)).toBe("healthy");
    expect(remainingBarTone(49, safeRunway)).toBe("warn");
    expect(remainingBarTone(20, safeRunway)).toBe("warn");
    expect(remainingBarTone(65, watchRunway)).toBe("warn");
    expect(remainingBarTone(19.9, safeRunway)).toBe("critical");
    expect(remainingBarTone(0, safeRunway)).toBe("critical");
    expect(remainingBarTone(60, capRunway)).toBe("critical");
    expect(remainingBarTone(0, cappedRunway)).toBe("critical");

    expect(formatRunwayPill(safeRunway)).toMatch(/^~\d+% left at reset$/);
    expect(formatRunwayPill(capRunway)).toBe("Limit in 1h 30m");
    expect(formatRunwayPill(cappedRunway)).toBe("Capped");

    const barHtml = renderToStaticMarkup(
      createElement(RemainingWindowBar, {
        win: win("s3", "Session", "5h", 30, { history: [sample(-1.5, 40), sample(-0.5, 60), sample(0, 70)] }),
        runway: capRunway,
      }),
    );
    expect(barHtml).toContain('data-usage-rem-tone="critical"');
    expect(barHtml).toContain(">30% left<");
    expect(barHtml).toContain("width:30%");
    expect(barHtml).toContain("usage-rem-pace");
    expect(barHtml).toContain("left:40%");
    expect(barHtml).toContain("Resets in 2h");
    expect(barHtml).toContain(">Cap in 1h 30m<");
  });
});

describe("includeThisMac default and safe v2 preference migration", () => {
  it("defaults includeThisMac to true, migrates legacy v1 saved settings safely, and preserves explicit v2 opt-outs", () => {
    expect(defaultUsageDeckPrefs().includeThisMac).toBe(true);
    expect(defaultUsageDeckPrefs().prefsVersion).toBe(usageDeckPrefsVersion);

    // Legacy v1 file on disk (no prefsVersion) had includeThisMac: false as its old default -> migrates to true.
    const migrated = normalizeUsageDeckPrefs({
      hideEmails: true,
      autoRefreshMinutes: 15,
      includeThisMac: false,
    });
    expect(migrated.includeThisMac).toBe(true);
    expect(migrated.hideEmails).toBe(true);
    expect(migrated.prefsVersion).toBe(usageDeckPrefsVersion);

    // Explicit v2 opt-out stays false across loads.
    const explicitOff = normalizeUsageDeckPrefs({
      prefsVersion: usageDeckPrefsVersion,
      includeThisMac: false,
    });
    expect(explicitOff.includeThisMac).toBe(false);

    // End-to-end file persistence check in a temp directory.
    const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), "adari-usage-prefs-mig-"));
    try {
      const settingsFile = path.join(tmpDir, "usage-settings.json");
      fs.writeFileSync(
        settingsFile,
        JSON.stringify({ hideEmails: false, autoRefreshMinutes: 10, includeThisMac: false }),
        "utf8",
      );
      const store1 = fileUsageSettings(settingsFile);
      expect(store1.loadPrefs!().includeThisMac).toBe(true);
      expect(store1.loadPrefs!().autoRefreshMinutes).toBe(10);

      // User explicitly disables includeThisMac in v2 -> persisted and kept on next launch.
      store1.savePrefs!({ ...store1.loadPrefs!(), includeThisMac: false });
      const store2 = fileUsageSettings(settingsFile);
      expect(store2.loadPrefs!().includeThisMac).toBe(false);
    } finally {
      fs.rmSync(tmpDir, { recursive: true, force: true });
    }
  });
});

describe("Auto-Discover Accounts helper (local temp fixtures & remote probe)", () => {
  it("discovers standard multi-profile parent and sibling folders in a temp home dir without touching herdr or hidden entries", () => {
    const tmpHome = fs.mkdtempSync(path.join(os.tmpdir(), "adari-usage-discover-"));
    try {
      fs.mkdirSync(path.join(tmpHome, ".claude-seats", "team-a"), { recursive: true });
      fs.mkdirSync(path.join(tmpHome, ".claude-seats", "team-b"), { recursive: true });
      fs.mkdirSync(path.join(tmpHome, ".claude-seats", ".hidden"), { recursive: true });
      fs.writeFileSync(path.join(tmpHome, ".claude-seats", "README.txt"), "not a dir", "utf8");
      fs.mkdirSync(path.join(tmpHome, ".codex-work"), { recursive: true });
      fs.mkdirSync(path.join(tmpHome, ".agy-personal"), { recursive: true });
      fs.mkdirSync(path.join(tmpHome, ".config", "claude-alt"), { recursive: true });
      fs.mkdirSync(path.join(tmpHome, ".config", "herdr"), { recursive: true });
      fs.mkdirSync(path.join(tmpHome, ".ssh"), { recursive: true });

      const found = discoverLocalUsageProfiles(tmpHome, "this-mac", "This Mac");
      expect(found.map((p) => [p.provider, p.label, p.configDir, p.kind])).toEqual([
        ["agy", "personal", "~/.agy-personal", "folder"],
        ["claude", "alt", "~/.config/claude-alt", "folder"],
        ["claude", "team-a", "~/.claude-seats/team-a", "parent"],
        ["claude", "team-b", "~/.claude-seats/team-b", "parent"],
        ["codex", "work", "~/.codex-work", "folder"],
      ]);
      expect(found.every((p) => p.hostId === "this-mac" && p.hostLabel === "This Mac")).toBe(true);
      expect(found.some((p) => p.configDir.includes("herdr") || p.configDir.includes(".ssh") || p.configDir.includes(".hidden"))).toBe(false);
    } finally {
      fs.rmSync(tmpHome, { recursive: true, force: true });
    }
  });

  it("emits and parses remote discovery lines and returns merged local + remote discoveredProfiles from UsageService", async () => {
    expect(isUsageSnapshotRequest({ force: true, discoverProfiles: true })).toBe(true);
    expect(isUsageSnapshotRequest({ discoverProfiles: "yes" })).toBe(false);

    const token = "1234567890abcdef1234";
    const script = buildUsageProbeScript(token, { discoverProfiles: true });
    const m = usageProbeMarkers(token);
    expect(script).toContain(m.discover);
    expect(script).toContain("~/.claude-seats");

    const remoteStdout = [
      m.begin,
      `${m.agyMode} missing`,
      `${m.agyExit} 127`,
      m.discover,
      "claude\tparent\tmini-seat\t~/.claude-seats/mini-seat\t~/.claude-seats",
      "codex\tfolder\tstudio\t~/.codex-studio\t",
      m.versions,
      m.end,
    ].join("\n");

    const parsed = parseUsageProbeOutput(remoteStdout, token)!;
    expect(parsed.discoveredProfiles).toEqual([
      {
        provider: "claude",
        kind: "parent",
        label: "mini-seat",
        configDir: "~/.claude-seats/mini-seat",
        parentDir: "~/.claude-seats",
      },
      {
        provider: "codex",
        kind: "folder",
        label: "studio",
        configDir: "~/.codex-studio",
      },
    ]);

    const tmpHome = fs.mkdtempSync(path.join(os.tmpdir(), "adari-usage-svc-disc-"));
    try {
      fs.mkdirSync(path.join(tmpHome, ".claude-seats", "local-seat"), { recursive: true });
      const runner: RemoteCommandRunner = {
        async run(command: RemoteCommand): Promise<RemoteCommandOutput> {
          if (command.intent.kind !== "usage-probe") throw new Error("unexpected command");
          const mm = usageProbeMarkers(command.intent.token);
          const out = [
            mm.begin,
            `${mm.agyMode} missing`,
            `${mm.agyExit} 127`,
            mm.discover,
            "claude\tparent\tmini-seat\t~/.claude-seats/mini-seat\t~/.claude-seats",
            mm.versions,
            mm.end,
          ].join("\n");
          return { bytes: new TextEncoder().encode(out), truncated: false };
        },
      };
      const backend: HerdrHostBackend = {
        kind: "herdr-tui",
        snapshot: async () => ({ version: "0.9.5", protocolVersion: 22, workspaces: [], tabs: [], panes: [], agents: [] }),
        sendInput: async () => undefined,
        prompt: async () => undefined,
        sendText: async () => undefined,
        agentKeys: async () => undefined,
        transcripts: () => null,
        commands: () => runner,
        openTerminal: async () => {
          throw new Error("unused");
        },
        close: () => undefined,
      };
      const host: HostView = {
        id: "mini",
        name: "Mini",
        kind: "ssh",
        address: "user@mini:22",
        platform: "macOS",
        state: "connected",
        error: null,
        fetchedAtMs: nowMs,
        connection: 1,
        topology: { version: "0.9.5", protocolVersion: 22, workspaces: [], tabs: [], panes: [], agents: [] },
      };
      const hosts: UsageHostSource = {
        list: () => [host],
        backend: (id) => (id === "mini" ? backend : null),
      };
      const service = new UsageService({
        hosts,
        homeDir: tmpHome,
        settings: memoryUsageSettings(),
        now: () => nowMs,
        token: () => token,
      });

      const snap = await service.snapshot({ force: true, discoverProfiles: true });
      expect(snap.discoveredProfiles?.map((p) => [p.hostId, p.provider, p.label, p.configDir])).toEqual([
        ["mini", "claude", "mini-seat", "~/.claude-seats/mini-seat"],
        ["this-mac", "claude", "local-seat", "~/.claude-seats/local-seat"],
      ]);
    } finally {
      fs.rmSync(tmpHome, { recursive: true, force: true });
    }
  });
});
