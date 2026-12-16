import { readFileSync } from "node:fs";
import path from "node:path";
import { createElement } from "react";
import { renderToStaticMarkup } from "react-dom/server";
import { describe, expect, it } from "vitest";

import { Sidebar, type SidebarProps } from "../src/renderer/components/Sidebar";
import { UpdatePill } from "../src/renderer/components/UpdatePill";
import { buildDesktopSidebar } from "../src/shared/desktop-sidebar";
import { emptyFoldState } from "../src/shared/sidebar-model";
import { initialUpdateView, onAvailable, onDownloaded, onDownloadProgress, onDownloadStart, updatePill } from "../src/shared/updates";
import { nowUnixMs } from "./support/sidebar-fixture";

const none = (): void => undefined;

function footer(updatePillNode: SidebarProps["updatePill"], pair = true): string {
  const props: SidebarProps = {
    sidebar: buildDesktopSidebar([], { nowUnixMs, fold: { ...emptyFoldState, mode: "projects" } }),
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
    onPairPhone: pair ? none : undefined,
    updatePill: updatePillNode,
  };
  const html = renderToStaticMarkup(createElement(Sidebar, props));
  const at = html.indexOf(updatePillNode ? '<div class="sb-extras">' : '<div class="sb-foot">');
  return html.slice(at, html.indexOf('<div class="sb-rail"', at));
}

const available = onAvailable(initialUpdateView("0.1.0", null, true), "0.1.1", 0);

describe("the sidebar footer", () => {
  it("spaces Settings, optional pairing and Usage across the footer", () => {
    const html = footer(null);
    expect(html).toMatch(/sb-foot.*data-settings-button.*sb-pair.*data-usage-button/);
    expect(html).not.toContain("upd-pill");
    expect(footer(null, false)).toMatch(/data-settings-button.*data-usage-button/);
    expect(footer(null, false)).not.toContain("sb-pair");
    const css = readFileSync(path.resolve(__dirname, "../src/renderer/styles/sidebar.css"), "utf8");
    expect(css).toMatch(/\.sb-foot\s*\{[^}]*justify-content: space-between/);
    expect(css).toMatch(/\.sb-foot > \.sb-usage\s*\{[^}]*margin-left: 0/);
    expect(css).toMatch(/\.sb-extras \.upd-pill\s*\{[^}]*min-width: 0[^}]*justify-content: center/);
  });

  it("keeps the pill above the footer in download, progress and install states", () => {
    for (const view of [available, onDownloadProgress(onDownloadStart(available), 42), onDownloaded(onDownloadStart(available), "0.1.1")]) {
      const html = footer(createElement(UpdatePill, { pill: updatePill(view), onAction: none }));
      expect(html).not.toContain('class="ag"');
      expect(html).toMatch(/sb-extras.*upd-pill.*sb-foot.*data-settings-button/);
      expect(html).toMatch(/<button type="button" class="upd-pill [^"]+" data-update-pill="(download|downloading|install)"/u);
    }
    expect(footer(createElement(UpdatePill, { pill: updatePill(available), onAction: none }))).toContain('<span class="upd-l">Download</span>');
  });
});
