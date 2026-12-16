// The sidebar's density and hierarchy. The
// project (a workspace) heads its agents, which sit a step in under it; the
// selected row is a card; the time stays on the right; the agent's kind is a
// small glyph (named in its tooltip) in place of the word; the counts stay.
// The real Sidebar rendered to static markup, and the style sheet's contract.

import { readFileSync } from "node:fs";

import { createElement } from "react";
import { renderToStaticMarkup } from "react-dom/server";
import { describe, expect, it } from "vitest";

import { decodeSessionTopology } from "../src/main/herdr/wire";
import { Sidebar, type SidebarProps } from "../src/renderer/components/Sidebar";
import { buildDesktopSidebar, type SidebarHost } from "../src/shared/desktop-sidebar";
import { ago, nowUnixMs } from "./support/sidebar-fixture";

function pane(id: string, status: string, agent: string | null): string {
  return JSON.stringify({
    pane_id: id,
    terminal_id: `term-${id}`,
    workspace_id: "w1",
    tab_id: "w1:t1",
    focused: false,
    cwd: "/srv/app",
    ...(agent === null ? {} : { agent }),
    agent_status: status,
    revision: 1,
  });
}

// One machine, one project: a Codex agent blocked a minute ago (needs you), a
// Claude agent working for 20 minutes, a shell.
const box: SidebarHost = {
  id: "linux-box",
  name: "build-box",
  platform: "Linux",
  state: "connected",
  error: null,
  topology: decodeSessionTopology(
    JSON.parse(
      '{"version":"0.9.5","protocol":22,' +
        '"workspaces":[{"workspace_id":"w1","number":1,"label":"api","focused":true,"pane_count":3,"tab_count":1,"active_tab_id":"w1:t1","agent_status":"blocked"}],' +
        '"tabs":[{"tab_id":"w1:t1","workspace_id":"w1","number":1,"label":"main","focused":true,"pane_count":3,"agent_status":"blocked"}],' +
        `"panes":[${pane("w1:p1", "blocked", "codex")},${pane("w1:p2", "working", "claude")},${pane("w1:p3", "unknown", null)}],` +
        `"layouts":[],"agents":[{"pane_id":"w1:p1","agent":"codex","agent_status":"blocked","status_since_unix_ms":${ago(1)}},` +
        `{"pane_id":"w1:p2","agent":"claude","agent_status":"working","status_since_unix_ms":${ago(20)}}]}`,
    ),
  ),
};

function markup(selectedKey: string | null = null): string {
  const none = (): void => undefined;
  const props: SidebarProps = {
    sidebar: buildDesktopSidebar([box], { nowUnixMs }),
    selectedKey,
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
  };
  return renderToStaticMarkup(createElement(Sidebar, props));
}

interface RenderedRow {
  readonly className: string;
  readonly key: string;
  readonly inner: string;
}

/** Every pane row (a button with data-row; rows hold no buttons of their own). */
function rows(html: string): RenderedRow[] {
  return [...html.matchAll(/<button class="(row[^"]*)" data-row="([^"]+)"[^>]*>([\s\S]*?)<\/button>/g)].map((m) => ({
    className: m[1]!,
    key: m[2]!,
    inner: m[3]!,
  }));
}

/** The rows of the machine's tree (the Needs you group repeats some first). */
function treeRows(html: string): RenderedRow[] {
  return rows(html.slice(html.indexOf('data-host="linux-box"')));
}

const sheet = ["tokens.css", "app.css"].map((name) => readFileSync(new URL(`../src/renderer/styles/${name}`, import.meta.url), "utf8")).join("\n");

/** The declarations of every rule whose selector list holds `selector` exactly. */
function body(selector: string): string {
  return [...sheet.replace(/\/\*[\s\S]*?\*\//g, "").matchAll(/([^{}]+)\{([^}]*)\}/g)]
    .filter((match) => match[1]!.split(",").some((part) => part.trim() === selector))
    .map((match) => match[2]!)
    .join(";");
}

describe("the agent's kind", () => {
  it("is a small glyph named in its tooltip, not the word", () => {
    const tree = treeRows(markup());
    const codex = tree.find((r) => r.key === "linux-box/w1:p1")!;
    const claude = tree.find((r) => r.key === "linux-box/w1:p2")!;
    expect(codex.inner).toMatch(/<span class="kd" title="Codex"><svg class="ag-g ag-codex"/);
    expect(claude.inner).toMatch(/<span class="kd" title="Claude Code"><svg class="ag-g ag-claude"/);
    expect(codex.inner).not.toMatch(/>codex</);
    expect(claude.inner).not.toMatch(/>claude</);
  });

  it("shows nothing for a shell (its status glyph already says shell)", () => {
    const shell = treeRows(markup()).find((r) => r.key === "linux-box/w1:p3")!;
    expect(shell.inner).not.toMatch(/class="kd"/);
  });

  it("shows in the Needs you group too", () => {
    const html = markup();
    const group = rows(html.slice(0, html.indexOf('data-host="linux-box"')));
    expect(group.map((r) => r.key)).toEqual(["linux-box/w1:p1"]);
    expect(group[0]!.inner).toMatch(/<svg class="ag-g ag-codex"/);
  });

  it("is a quiet 12 px glyph in the row's faint ink", () => {
    expect(body(".row .kd")).toMatch(/display:\s*flex/);
    expect(body(".row .kd")).toMatch(/color:\s*var\(--ink-4\)/);
    expect(body(".row .kd")).not.toMatch(/font-family/);
    expect(body(".row.sel .kd")).toMatch(/color:\s*var\(--ink-3\)/);
  });
});

describe("the time", () => {
  it("is the row's last item, pushed to the right edge, in tabular digits", () => {
    const timed = treeRows(markup()).filter((r) => r.inner.includes('class="tm"'));
    expect(timed.map(row => row.key)).toEqual(["linux-box/w1:p2"]);
    for (const row of timed) expect(row.inner).toMatch(/<span class="tm">[^<]+<\/span>$/);
    expect(body(".row .tm")).toMatch(/margin-left:\s*auto/);
    expect(body(".row .tm")).toMatch(/font-variant-numeric:\s*tabular-nums/);
  });
});

describe("the selected row", () => {
  it("uses a flat selected fill and an inset hairline", () => {
    const html = markup("linux-box/w1:p2");
    expect(treeRows(html).find((r) => r.key === "linux-box/w1:p2")!.className.split(" ")).toContain("sel");
    const card = body(".row.sel");
    expect(card).toMatch(/background-color:\s*var\(--s3\)/);
    expect(card).toMatch(/border-radius:\s*7px/);
    expect(card).toMatch(/box-shadow:[^;]*inset[^;]*/);
    expect(card).toContain("inset 0 0 0 1px var(--l1)");
  });
});

describe("project then agents", () => {
  it("keeps the project's pane count and the Needs you count", () => {
    const html = markup();
    expect(html).toMatch(/<span class="n">api<\/span><span class="sp"><\/span><i class="ny"><\/i><span class="c">3<\/span>/);
    expect(html).toMatch(/<span>Needs you<\/span><span class="c">1<\/span>/);
  });

  it("heads its agents: the project in medium weight at 90% ink, its rows a step in, 8 px between projects", () => {
    expect(body(".ws-h")).toMatch(/font-weight:\s*500/);
    expect(body(".ws-h")).toMatch(/color:\s*var\(--ink-head\)/);
    expect(body(":root")).toMatch(/--ink-head:\s*rgba\(244,\s*245,\s*247,\s*0\.9\)/);
    expect(body(".ws .row")).toMatch(/padding-left:\s*18px/);
    expect(body(".ws + .ws")).toMatch(/margin-top:\s*8px/);
    expect(body(".ws-h .c")).toMatch(/font-variant-numeric:\s*tabular-nums/);
  });

  it("names rows in medium weight at full ink; an idle row recedes by weight, not by a dimmer gray", () => {
    expect(body(".row .nm")).toMatch(/font-weight:\s*500/);
    expect(body(".row .nm")).toMatch(/color:\s*var\(--ink\)/);
    expect(body(".row.ny .nm")).toMatch(/font-weight:\s*500/);
    expect(body(".row.idle .nm")).toMatch(/font-weight:\s*400/);
    expect(body(".row.idle .nm")).toMatch(/color:\s*var\(--ink\)/);
    expect(body(".row.idle .act")).toMatch(/color:\s*var\(--ink-3\)/);
  });
});

// WCAG 2 relative luminance and contrast ratio of two #rrggbb colours.
function luminance(hex: string): number {
  const [r, g, b] = [1, 3, 5].map((i) => {
    const v = parseInt(hex.slice(i, i + 2), 16) / 255;
    return v <= 0.03928 ? v / 12.92 : ((v + 0.055) / 1.055) ** 2.4;
  });
  return 0.2126 * r! + 0.7152 * g! + 0.0722 * b!;
}
function contrast(a: string, b: string): number {
  const [x, y] = [luminance(a), luminance(b)];
  return (Math.max(x, y) + 0.05) / (Math.min(x, y) + 0.05);
}
function token(name: string): string {
  const match = new RegExp(`${name}:\\s*(#[0-9a-fA-F]{6})\\b`).exec(body(":root"));
  if (match === null) throw new Error(`no ${name}`);
  return match[1]!.toLowerCase();
}

describe("the true-black sidebar", () => {
  it("is black like the main area, parted from it by one 8% hairline", () => {
    expect(token("--bg-side")).toBe("#000000");
    expect(token("--bg-main")).toBe("#000000");
    expect(body(".sb")).toMatch(/background:\s*var\(--bg-side\)/);
    expect(body(".sb")).toMatch(/border-right:\s*1px solid var\(--line-edge\)/);
    expect(body(":root")).toMatch(/--line-edge:\s*rgba\(255,\s*255,\s*255,\s*0\.08\)/);
  });

  it("draws its four inks neutral and crisp on black (WCAG over 18, 13, 8.5 and 6.4)", () => {
    const floors: Array<[string, number]> = [["--ink", 18], ["--ink-2", 13], ["--ink-3", 8.5], ["--ink-4", 6.4]];
    for (const [name, floor] of floors) {
      const hex = token(name);
      expect(contrast(hex, "#000000")).toBeGreaterThan(floor);
      // Neutral: no warm cast (blue at least red).
      expect(parseInt(hex.slice(5, 7), 16)).toBeGreaterThanOrEqual(parseInt(hex.slice(1, 3), 16));
    }
  });
});

describe("Adari's row signature", () => {
  it("marks a row that needs you and one at work with a 2 px status rail", () => {
    const tree = treeRows(markup());
    expect(tree.find((r) => r.key === "linux-box/w1:p1")!.className.split(" ")).toContain("ny");
    expect(tree.find((r) => r.key === "linux-box/w1:p2")!.className.split(" ")).toContain("work");
    expect(tree.find((r) => r.key === "linux-box/w1:p3")!.className.split(" ")).not.toContain("work");
    const rail = body(".row.ny::before");
    expect(rail).toMatch(/width:\s*2px/);
    expect(rail).toMatch(/position:\s*absolute/);
    expect(body(".row.ny::before")).toMatch(/background:\s*var\(--approval\)/);
    expect(body(".row.work::before")).toMatch(/background:\s*var\(--working\)/);
  });

  it("gives a row that needs you the Halo glow", () => {
    expect(body(".row.ny")).toMatch(/linear-gradient\([^)]*var\(--ny-glow\)/);
    expect(body(":root")).toMatch(/--ny-glow:\s*rgba\(245,\s*203,\s*69,\s*0\.0\d\)/);
  });

  it("sets times and counts in Plex Mono with tabular digits", () => {
    for (const selector of [".row .tm", ".ws-h .c", ".grp-h .c"]) {
      expect(body(selector)).toMatch(/font-family:\s*var\(--mono\)/);
      expect(body(selector)).toMatch(/font-variant-numeric:\s*tabular-nums/);
    }
  });

  it("carries no borrowed design credits in its style sheets", () => {
    for (const file of ["tokens.css", "app.css"]) {
      expect(readFileSync(new URL(`../src/renderer/styles/${file}`, import.meta.url), "utf8")).not.toMatch(/T3/);
    }
  });
});
