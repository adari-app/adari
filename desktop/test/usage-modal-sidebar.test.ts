import { readFileSync } from "node:fs";
import path from "node:path";

import { createElement } from "react";
import { renderToStaticMarkup } from "react-dom/server";
import { describe, expect, it } from "vitest";

import { Sidebar, type SidebarProps } from "../src/renderer/components/Sidebar";
import { AccountCard, formatShortAge, PoolBand, UsageModal } from "../src/renderer/components/UsageModal";
import { buildDesktopSidebar } from "../src/shared/desktop-sidebar";
import {
  buildProviderPools,
  defaultUsageDeckPrefs,
  isPositiveDetailRow,
  resolveDetailRows,
  type UsageProviderSnapshot,
} from "../src/shared/usage-quota";

describe("Sidebar Usage button alignment and pill removal", () => {
  it("renders Usage button with .sb-usage class, 15px icon, and zero % pill", () => {
    const none = (): void => undefined;
    const props: SidebarProps = {
      sidebar: buildDesktopSidebar([], { nowUnixMs: Date.parse("2026-12-07T12:00:00Z") }),
      selectedKey: null,
      search: null,
      demo: false,
      foldedHosts: new Set(),
      onSelect: none,
      onRowMenu: none,
      onToggleHost: none,
      onHostMenu: none,
      onRetryHost: none,
      onMode: none,
      onToggleWorkspace: none,
      onToggleExpanded: none,
      onToggleSection: none,
      onSearch: none,
      onAddHost: none,
      onNewAgent: none,
      onWorkspaceMenu: none,
      onOpenUsage: none,
      usageOpen: false,
      onOpenSettings: none,
      settingsOpen: false,
    };

    const html = renderToStaticMarkup(createElement(Sidebar, props));
    expect(html).toContain('class="sb-usage"');
    expect(html).toContain('data-usage-button=""');
    expect(html).toContain('title="Usage &amp; Quotas"');
    expect(html).toContain('width="15" height="15"');
    expect(html).not.toContain("sb-usage-pill");
    expect(html).not.toMatch(/data-usage-button=""[^>]*>[^<]*\d+%/);

    const settingsCss = readFileSync(path.resolve(__dirname, "../src/renderer/styles/settings.css"), "utf8");
    expect(settingsCss).toContain(".sb-usage");
    expect(settingsCss).toContain(".sb-usage svg");
    const usageCss = readFileSync(path.resolve(__dirname, "../src/renderer/styles/usage.css"), "utf8");
    expect(usageCss).not.toContain(".sb-usage-pill");
    expect(usageCss).toContain(".usage-account-foot-spend");
    expect(usageCss).toContain(".usage-account-foot-age");
  });
});

describe("UsageModal account ledger footer and compact age formatting", () => {
  it("formats compact age without 'Read ' prefix", () => {
    const now = Date.parse("2026-12-07T12:00:00Z");
    expect(formatShortAge("2026-12-07T11:59:45Z", now)).toBe("just now");
    expect(formatShortAge("2026-12-07T11:45:00Z", now)).toBe("15m ago");
    expect(formatShortAge("2026-12-07T09:00:00Z", now)).toBe("3h ago");
    expect(formatShortAge("2026-12-04T12:00:00Z", now)).toBe("3d ago");
  });

  it("renders the read age and account footer with compact >= $1,000 spend, no tok suffix, and no 'Read ' prefix", () => {
    const now = Date.parse("2026-12-07T12:00:00Z");
    const provider: UsageProviderSnapshot = {
      id: "mini:claude:seat-a",
      provider: "claude",
      label: "seat-a",
      hostId: "mini",
      hostLabel: "Mac mini",
      profileKey: "seat-a",
      checkedAt: "2026-12-07T12:00:00Z",
      dataUpdatedAt: "2026-12-07T10:00:00Z",
      status: "ok",
      planLabel: "Max 20x",
      todayUsd: 162.89,
      thirtyDaysUsd: 14_700,
      tokens30d: 890_000_000,
      windows: [
        {
          id: "w1",
          label: "Session",
          windowKind: "5h",
          remainingPercent: 84,
          usedPercent: 16,
        },
      ],
    };

    const html = renderToStaticMarkup(
      createElement(AccountCard, {
        provider,
        indexInProvider: 0,
        prefs: defaultUsageDeckPrefs(),
        nowMs: now,
        showHostBadge: true,
        onRename: () => undefined,
      }),
    );

    expect(html).toContain('class="usage-account-foot"');
    expect(html).toContain('class="usage-account-foot-spend"');
    expect(html).toContain("Today $163 · 30d $14.7K");
    expect(html).toContain('<span class="usage-account-foot-age">· read 2h ago</span>');
    // The remaining-left bar shows remaining capacity (84% left), never the used share.
    expect(html).toContain(">84% left<");
    expect(html).not.toContain(" tok");
    expect(html).not.toContain("Read ");
  });

  it("renders UsageModal shell cleanly via bridge", () => {
    const html = renderToStaticMarkup(
      createElement(UsageModal, {
        bridge: {
          usageSnapshot: async () => ({
            checkedAt: "2026-12-07T12:00:00Z",
            providers: [],
            apiValue: { todayUsd: 0, yesterdayUsd: 0, total30dUsd: 0, totalTokens30d: 0, activeAccountCount: 0, byProvider: [], dailyTrend: [] },
            pools: [],
          }),
          usageFeedUrl: async () => null,
          setUsageFeedUrl: async () => null,
          usagePrefs: async () => defaultUsageDeckPrefs(),
          setUsagePrefs: async () => defaultUsageDeckPrefs(),
          onUsageUpdated: () => () => undefined,
        },
        hosts: [{ id: "mini", name: "Mac mini" }],
        onClose: () => undefined,
      }),
    );
    expect(html).toContain('data-usage-modal=""');
    expect(html).toContain("Usage");
    expect(html).toContain('data-usage-loading=""');
    expect(html).not.toContain("API estimate");
  });

  it("renders Credits and Reset credits detail rows cleanly even when windows is empty, with zero duplicate rows and positive tint", () => {
    const now = Date.parse("2026-12-07T12:00:00Z");
    const provider: UsageProviderSnapshot = {
      id: "mini:codex",
      provider: "codex",
      label: "Codex",
      hostId: "mini",
      hostLabel: "Mac mini",
      profileKey: "default",
      checkedAt: "2026-12-07T12:00:00Z",
      status: "ok",
      planLabel: "Pro Lite",
      windows: [],
      extraUsageLabel: "Credits: 60,465 (~$2,419)",
      resetCreditsCount: 2,
      detailRows: [
        { label: "Credits", value: "60,465 (~$2,419)" },
        { label: "Reset credits", value: "2 available · exp Dec 11" },
      ],
    };

    const resolved = resolveDetailRows(provider);
    expect(resolved).toEqual([
      { label: "Credits", value: "60,465 (~$2,419)" },
      { label: "Reset credits", value: "2 available · exp Dec 11" },
    ]);
    expect(isPositiveDetailRow({ label: "Credits", value: "60,465 (~$2,419)" })).toBe(true);
    expect(isPositiveDetailRow({ label: "Reset credits", value: "2 available · exp Dec 11" })).toBe(true);
    expect(isPositiveDetailRow({ label: "Reset credits", value: "0 available" })).toBe(false);
    expect(isPositiveDetailRow({ label: "Extra Usage", value: "$12.50 / $50.00" })).toBe(false);

    const html = renderToStaticMarkup(
      createElement(AccountCard, {
        provider,
        indexInProvider: 0,
        prefs: defaultUsageDeckPrefs(),
        nowMs: now,
        showHostBadge: false,
        onRename: () => undefined,
      }),
    );

    expect(html).toContain('data-usage-detail-rows="mini:codex"');
    expect(html).toContain('class="usage-detail-value positive"');
    expect(html).toContain("60,465 (~$2,419)");
    expect(html).toContain("2 available · exp Dec 11");
    // Exactly one Credits row and one Reset credits row (zero duplicates).
    expect(html.match(/>Credits<\/span>/g)?.length).toBe(1);
    expect(html.match(/>Reset credits<\/span>/g)?.length).toBe(1);

    const usageCss = readFileSync(path.resolve(__dirname, "../src/renderer/styles/usage.css"), "utf8");
    expect(usageCss).toContain(".usage-detail-rows");
    expect(usageCss).toContain("rgba(255, 255, 255, 0.06)");
    expect(usageCss).toContain(".usage-detail-value.positive");
  });

  it("PoolBand disambiguates colliding pool labels with host names while keeping unique labels unchanged", () => {
    const checkedAt = "2026-12-08T12:00:00Z";
    const collidingCodex: UsageProviderSnapshot[] = [
      {
        id: "host-a:codex",
        provider: "codex",
        label: "Codex",
        hostId: "host-a",
        hostLabel: "Host A",
        profileKey: "default",
        checkedAt,
        status: "ok",
        windows: [{ id: "w1", label: "5h", windowKind: "5h", remainingPercent: 80, usedPercent: 20 }],
      },
      {
        id: "this-mac:codex",
        provider: "codex",
        label: "Codex",
        hostId: "this-mac",
        hostLabel: "This Mac",
        profileKey: "default",
        checkedAt,
        status: "ok",
        windows: [{ id: "w2", label: "5h", windowKind: "5h", remainingPercent: 40, usedPercent: 60 }],
      },
    ];
    const distinctClaude: UsageProviderSnapshot[] = [
      {
        id: "host-a:claude:alpha",
        provider: "claude",
        label: "alpha",
        hostId: "host-a",
        hostLabel: "Host A",
        profileKey: "alpha",
        checkedAt,
        status: "ok",
        windows: [{ id: "w3", label: "Session", windowKind: "5h", remainingPercent: 90, usedPercent: 10 }],
      },
      {
        id: "host-a:claude:beta",
        provider: "claude",
        label: "beta",
        hostId: "host-a",
        hostLabel: "Host A",
        profileKey: "beta",
        checkedAt,
        status: "ok",
        windows: [{ id: "w4", label: "Session", windowKind: "5h", remainingPercent: 70, usedPercent: 30 }],
      },
    ];

    const pools = buildProviderPools([...collidingCodex, ...distinctClaude], defaultUsageDeckPrefs());
    const codexPool = pools.find((p) => p.provider === "codex")!;
    const claudePool = pools.find((p) => p.provider === "claude")!;

    expect(codexPool.segments.map((s) => s.label)).toEqual(["Codex (Host A)", "Codex (This Mac)"]);
    expect(claudePool.segments.map((s) => s.label)).toEqual(["alpha", "beta"]);

    const codexHtml = renderToStaticMarkup(createElement(PoolBand, { pool: codexPool }));
    expect(codexHtml).toContain("Codex (Host A)");
    expect(codexHtml).toContain("Codex (This Mac)");

    const claudeHtml = renderToStaticMarkup(createElement(PoolBand, { pool: claudePool }));
    expect(claudeHtml).toContain(">alpha<");
    expect(claudeHtml).toContain(">beta<");
    expect(claudeHtml).not.toContain("alpha (Host A)");
  });
});
