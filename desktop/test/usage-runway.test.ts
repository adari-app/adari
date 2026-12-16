import fs from "node:fs";
import os from "node:os";
import path from "node:path";

import { createElement } from "react";
import { renderToStaticMarkup } from "react-dom/server";
import { describe, expect, it } from "vitest";

import { fileUsageAlertStore, memoryNotifySettings, memoryUsageAlertStore, NeedsNotifier, RecordedNotifyPort } from "../src/main/needs-notifier";
import {
  AccountCard,
  formatBurnCell,
  formatCapEta,
  formatProjected,
  formatResetsIn,
  formatUsagePercent,
  PoolBand,
  RunwayBar,
  RunwayHero,
  WindowTable,
} from "../src/renderer/components/UsageModal";
import { UsageRunwayChart } from "../src/renderer/components/UsageRunwayChart";
import { appShortcut } from "../src/shared/app-keys";
import { defaultNotifySettings, emptyNeedsYouReport, menuBarView } from "../src/shared/needs-notify";
import {
  attachWindowHistory,
  buildBurnChart,
  buildMenuBarUsageSummary,
  buildProviderPools,
  buildRunwayRows,
  computeWindowRunway,
  defaultUsageDeckPrefs,
  enrichWindowPace,
  filterUsageSnapshotByHost,
  formatBurnRate,
  isUsageDeckPrefsPatch,
  normalizeUsageDeckPrefs,
  parsePeerHostSnapshot,
  pickRunwayAlerts,
  primaryWindowOfKind,
  runwayAlertNotification,
  runwayPace,
  usageWindowHistoryMax,
  type UsageDeckSnapshot,
  type UsageProviderSnapshot,
  type UsageRunwayAlert,
  type UsageWindow,
  windowKindTag,
} from "../src/shared/usage-quota";

const nowMs = Date.parse("2026-12-08T12:00:00.000Z");
const hour = 3_600_000;
const at = (hours: number): string => new Date(nowMs + hours * hour).toISOString();
const sample = (hours: number, usedPercent: number) => ({ capturedAt: at(hours), usedPercent });

function fiveHour(used: number, history: readonly { capturedAt: string; usedPercent: number }[] = [], resetHours = 2, id = "s"): UsageWindow {
  return {
    id,
    label: "Session",
    windowKind: "5h",
    windowMinutes: 300,
    remainingPercent: 100 - used,
    usedPercent: used,
    resetsAt: at(resetHours),
    ...(history.length === 0 ? {} : { history }),
  };
}

function weekly(id: string, label: string, used: number, resetHours = 48, group?: string): UsageWindow {
  return {
    id,
    label,
    ...(group === undefined ? {} : { group }),
    windowKind: "weekly",
    remainingPercent: 100 - used,
    usedPercent: used,
    resetsAt: at(resetHours),
  };
}

function account(
  id: string,
  provider: UsageProviderSnapshot["provider"],
  label: string,
  windows: readonly UsageWindow[],
  extra: Partial<UsageProviderSnapshot> = {},
): UsageProviderSnapshot {
  return { id, provider, label, profileKey: label, hostId: "h1", hostLabel: "Studio", checkedAt: at(0), status: "ok", windows, ...extra };
}

// Readings that burn 20%/h: 40% at -1.5h, 60% at -0.5h, 70% now, so the cap (30 points away) comes in 1h 30m,
// half an hour before the reset in 2h.
const cappingHistory = [sample(-1.5, 40), sample(-0.5, 60), sample(0, 70)];

describe("runway math", () => {
  it("projects the cap from recency-weighted readings when it comes before the reset", () => {
    const runway = computeWindowRunway(fiveHour(70, cappingHistory), nowMs);
    expect(runway.status).toBe("cap_before_reset");
    expect(runway.risk).toBe("cap");
    expect(runway.burnSource).toBe("history");
    expect(runway.burnPctPerHour).toBe(20);
    expect(runway.capInMs).toBe(1.5 * hour);
    expect(runway.resetInMs).toBe(2 * hour);
    expect(runway.elapsedFraction).toBeCloseTo(0.6, 3);
    expect(runway.projectedUsedPercent).toBe(100);
    expect(runway.overrun).toBe(true);
    expect(runway.headline).toBe("Cap in 1h 30m");
    expect(formatBurnRate(runway)).toBe("20%/h");
    expect(formatCapEta(runway)).toBe("1h 30m");
    expect(formatProjected(runway)).toBe("100%+");
    expect(runwayPace(runway)).toEqual({ paceStatus: "cap_before_reset", paceLabel: "Cap in 1h 30m" });
  });

  it("is safe through the reset with the projected end level, and watch at 80% or more", () => {
    const runway = computeWindowRunway(fiveHour(50, [sample(-2, 10), sample(-1, 30), sample(0, 50)]), nowMs);
    expect(runway.status).toBe("safe_through_reset");
    expect(runway.burnPctPerHour).toBe(20);
    expect(runway.projectedUsedPercent).toBe(90);
    expect(runway.risk).toBe("watch");
    expect(runway.headline).toBe("Safe through reset");
    expect(formatCapEta(runway)).toBe("after reset");
    expect(formatProjected(runway)).toBe("90%");
    expect(runwayPace(runway)?.paceLabel).toBe("~10% left at reset");
  });

  it("reads a flat run as idle (0% burn): safe, projected at the current level, no cap time", () => {
    const runway = computeWindowRunway(fiveHour(30, [sample(-2, 30), sample(-1, 30), sample(0, 30)]), nowMs);
    expect(runway.status).toBe("safe_through_reset");
    expect(runway.burnPctPerHour).toBe(0);
    expect(runway.capInMs).toBeUndefined();
    expect(runway.projectedUsedPercent).toBe(30);
    expect(runway.risk).toBe("safe");
    expect(formatBurnRate(runway)).toBe("idle");
  });

  it("calls a full window capped until its reset, whatever the readings say", () => {
    const runway = computeWindowRunway({ ...fiveHour(100, [], 3), usedPercent: 100.4 }, nowMs);
    expect(runway.status).toBe("capped");
    expect(runway.usedPercent).toBe(100);
    expect(runway.capInMs).toBe(0);
    expect(runway.resetInMs).toBe(3 * hour);
    expect(runway.headline).toBe("Capped");
    expect(formatCapEta(runway)).toBe("now");
    expect(formatResetsIn(runway)).toBe("3h");
  });

  it("handles a missing reset: not started, no reset time, and an approximate cap from readings", () => {
    const base: UsageWindow = { id: "o", label: "Credits window", windowKind: "other", remainingPercent: 100, usedPercent: 0 };
    const idle = computeWindowRunway(base, nowMs);
    expect(idle.status).toBe("no_reset");
    expect(idle.headline).toBe("Not started");
    expect(formatResetsIn(idle)).toBe("not started");

    const noReads = computeWindowRunway({ ...base, usedPercent: 40, remainingPercent: 60 }, nowMs);
    expect(noReads.headline).toBe("No reset time");
    expect(noReads.burnSource).toBe("none");
    expect(formatCapEta(noReads)).toBe("n/a");
    expect(formatBurnCell(noReads)).toBe("n/a");

    const withReads = computeWindowRunway({ ...base, usedPercent: 40, remainingPercent: 60, history: [sample(-1, 20), sample(0, 40)] }, nowMs);
    expect(withReads.status).toBe("no_reset");
    expect(withReads.capInMs).toBe(3 * hour);
    expect(formatCapEta(withReads)).toBe("~3h");
  });

  it("restarts the slope after a drop (a reset credit) and falls back to the average when the reading dropped since", () => {
    const afterCredit = computeWindowRunway(
      fiveHour(20, [sample(-2, 50), sample(-1.5, 70), sample(-1, 10), sample(-0.5, 15), sample(0, 20)]),
      nowMs,
    );
    expect(afterCredit.burnSource).toBe("history");
    expect(afterCredit.burnPctPerHour).toBe(10);
    expect(afterCredit.projectedUsedPercent).toBe(40);
    expect(afterCredit.status).toBe("safe_through_reset");

    const droppedNow = computeWindowRunway(fiveHour(5, [sample(-1, 50), sample(-0.5, 60)]), nowMs);
    expect(droppedNow.burnSource).toBe("average");
    expect(formatBurnCell(droppedNow)).toBe("~1.7%/h");
    expect(droppedNow.projectedUsedPercent).toBeCloseTo(8.33, 1);
  });

  it("never lets NaN, Infinity or a negative time out of bad input", () => {
    const bad: UsageWindow = {
      id: "b",
      label: "Session",
      windowKind: "5h",
      windowMinutes: -5,
      remainingPercent: 25,
      usedPercent: Number.NaN,
      resetsAt: "not a date",
      history: [
        { capturedAt: "garbage", usedPercent: 10 },
        { capturedAt: at(-1), usedPercent: Number.POSITIVE_INFINITY },
        { capturedAt: at(-0.5), usedPercent: Number.NaN },
      ],
    };
    const runway = computeWindowRunway(bad, nowMs);
    expect(runway.usedPercent).toBe(75);
    expect(runway.status).toBe("no_reset");
    for (const value of [runway.usedPercent, runway.burnPctPerHour, runway.capInMs, runway.resetInMs, runway.projectedUsedPercent, runway.elapsedFraction]) {
      if (value !== undefined) {
        expect(Number.isFinite(value)).toBe(true);
        expect(value).toBeGreaterThanOrEqual(0);
      }
    }
    const chart = buildBurnChart(bad, nowMs);
    expect(JSON.stringify(chart)).not.toMatch(/NaN|null|Infinity/);
  });

  it("calls a window whose reset passed since its reading stale, never capped", () => {
    const runway = computeWindowRunway(fiveHour(100, [], -1), nowMs);
    expect(runway.status).toBe("reset_passed");
    expect(runway.risk).toBe("safe");
    expect(runway.headline).toBe("Reset since last read");
    expect(formatResetsIn(runway)).toBe("passed");
  });

  it("recomputes pace words a cache or a peer carried, keeps given words only without a reset, and attaches same-cycle readings", () => {
    const stale: UsageWindow = { ...fiveHour(10), paceStatus: "cap_before_reset", paceLabel: "Limit in 5m", elapsedFraction: 0.99 };
    const fresh = enrichWindowPace(stale, [], nowMs);
    expect(fresh.paceStatus).toBe("reset_before_cap");
    expect(fresh.paceLabel).toMatch(/left at reset$/);
    expect(fresh.elapsedFraction).toBeCloseTo(0.6, 3);

    const noReset: UsageWindow = { id: "o", label: "Quota", windowKind: "other", remainingPercent: 50, usedPercent: 50, paceStatus: "reset_before_cap", paceLabel: "Provider says fine" };
    expect(enrichWindowPace(noReset, [], nowMs).paceLabel).toBe("Provider says fine");

    const resetsAt = at(2);
    const withPoints = attachWindowHistory(fiveHour(70), [
      { capturedAt: at(-1), resetsAt, usedPercent: 55 },
      { capturedAt: at(-30), resetsAt: at(-28), usedPercent: 90 },
    ]);
    expect(withPoints.history).toEqual([{ capturedAt: at(-1), usedPercent: 55 }]);
  });

  it("keeps prefs' runway alerts off by default and accepts only a boolean", () => {
    expect(defaultUsageDeckPrefs().runwayAlerts).toBe(false);
    expect(normalizeUsageDeckPrefs({}).runwayAlerts).toBe(false);
    expect(normalizeUsageDeckPrefs({ runwayAlerts: true }).runwayAlerts).toBe(true);
    expect(isUsageDeckPrefsPatch({ runwayAlerts: true })).toBe(true);
    expect(isUsageDeckPrefsPatch({ runwayAlerts: "yes" })).toBe(false);
  });
});

describe("runway ranking", () => {
  const seatA = account("h1:claude:seat-a", "claude", "seat-a", [
    fiveHour(20, [], 2, "c1"),
    weekly("c2", "Weekly", 50),
    weekly("c3", "Opus weekly", 100, 24),
  ]);
  const seatB = account("h1:claude:seat-b", "claude", "seat-b", [fiveHour(50, [sample(-2, 10), sample(-1, 30), sample(0, 50)], 2, "c4")]);
  const codex = account("h1:codex", "codex", "Codex", [fiveHour(70, cappingHistory, 2, "x1")], { planLabel: "Pro Lite" });
  const staleAgy = account("h1:agy", "agy", "Antigravity", [fiveHour(99, [], 2, "a1")], { stale: true });
  const passedGrok = account("h1:grok", "grok", "Grok", [fiveHour(60, [], -1, "g1")]);

  it("ranks capped first, then soonest cap, then fullest end of cycle, with stale and reset rows last", () => {
    const rows = buildRunwayRows([staleAgy, seatA, passedGrok, codex, seatB], defaultUsageDeckPrefs(), nowMs);
    expect(rows.map((row) => row.key)).toEqual([
      "h1:claude:seat-a::c3",
      "h1:codex::x1",
      "h1:claude:seat-b::c4",
      "h1:claude:seat-a::c2",
      "h1:claude:seat-a::c1",
      "h1:agy::a1",
      "h1:grok::g1",
    ]);
    expect(rows[0]!.runway.headline).toBe("Capped");
    expect(rows[1]!.runway.headline).toBe("Cap in 1h 30m");
    expect(rows[1]!.planLabel).toBe("Pro Lite");
    expect(rows[1]!.hostLabel).toBe("Studio");
  });

  it("keeps every Claude window (Session, Weekly, model-scoped weekly) once, with unique keys even for repeated ids", () => {
    const rows = buildRunwayRows([seatA], defaultUsageDeckPrefs(), nowMs);
    expect(rows.map((row) => row.windowName).sort()).toEqual(["Opus weekly", "Session", "Weekly"]);
    const twin = account("dup", "agy", "Antigravity", [
      { ...weekly("w", "Weekly", 10), group: "Gemini Models" },
      { ...weekly("w", "Weekly", 20), group: "Claude Models" },
    ]);
    const twinRows = buildRunwayRows([twin], defaultUsageDeckPrefs(), nowMs);
    expect(new Set(twinRows.map((row) => row.key)).size).toBe(2);
    expect(twinRows.map((row) => row.windowName).sort()).toEqual(["Claude Weekly", "Gemini Weekly"]);
  });

  it("keeps a Codex account's Credits and Reset credits as detail rows, never as windows, with no duplicates", () => {
    const codexFull = account("h1:codex", "codex", "Codex", [fiveHour(30, [], 2, "x5"), weekly("x7", "Weekly", 45)], {
      planLabel: "Pro Lite",
      detailRows: [
        { label: "Credits", value: "60,465 (~$2,419)" },
        { label: "Reset credits", value: "2 available · exp Dec 11" },
      ],
    });
    expect(buildRunwayRows([codexFull], defaultUsageDeckPrefs(), nowMs)).toHaveLength(2);
    const html = renderToStaticMarkup(
      createElement(AccountCard, { provider: codexFull, indexInProvider: 0, prefs: defaultUsageDeckPrefs(), nowMs, showHostBadge: true, onRename: () => undefined }),
    );
    expect(html.match(/>Credits<\/span>/g)?.length).toBe(1);
    expect(html.match(/>Reset credits<\/span>/g)?.length).toBe(1);
    expect(html).toContain(">5h<");
    expect(html).toContain(">Weekly<");
    expect(html).toContain(">55% left<");
  });

  it("keeps account numbers stable when a machine filter hides other accounts", () => {
    const one = account("h1:claude:a", "claude", "alice@example.com", [fiveHour(10, [], 2, "s1")], { account: "alice@example.com" });
    const two = account("h2:claude:b", "claude", "bob@example.com", [fiveHour(20, [], 2, "s2")], { account: "bob@example.com", hostId: "h2", hostLabel: "Laptop" });
    const deck: UsageDeckSnapshot = { checkedAt: at(0), providers: [one, two] };
    const prefs = { ...defaultUsageDeckPrefs(), hideEmails: true };
    const filtered = filterUsageSnapshotByHost(deck, "h2", prefs, nowMs);
    const rows = buildRunwayRows(filtered.providers, prefs, nowMs, new Map([["h1:claude:a", 0], ["h2:claude:b", 1]]));
    expect(rows.map((row) => row.accountTitle)).toEqual(["Claude Account 2"]);
    expect(JSON.stringify(rows)).not.toContain("bob@");
  });
});

describe("multi-account pools", () => {
  it("pools only a shared window kind, prefers the account-wide window, leaves stale accounts out, and names the next account", () => {
    const a = account("h1:claude:a", "claude", "seat-a", [weekly("w1", "Weekly", 40), weekly("w2", "Weekly (Opus)", 95)]);
    const b = account("h1:claude:b", "claude", "seat-b", [weekly("w3", "Weekly", 70)]);
    const c = account("h1:claude:c", "claude", "seat-c", [weekly("w4", "Weekly", 10)], { stale: true });
    const codexX = account("h1:codex:x", "codex", "x", [fiveHour(10, [], 2, "x1")]);
    const codexY = account("h1:codex:y", "codex", "y", [weekly("y1", "Weekly", 10)]);
    const agyP = account("h1:agy:p", "agy", "p", [fiveHour(30, [], -1, "p1")]);
    const agyQ = account("h1:agy:q", "agy", "q", [fiveHour(50, [], 2, "q1")]);

    expect(primaryWindowOfKind(a.windows, "weekly")?.id).toBe("w1");
    const pools = buildProviderPools([a, b, c, codexX, codexY, agyP, agyQ], defaultUsageDeckPrefs(), nowMs);
    expect(pools.map((pool) => pool.provider)).toEqual(["claude"]);
    const pool = pools[0]!;
    expect(pool.windowKind).toBe("weekly");
    expect(pool.accountCount).toBe(2);
    expect(pool.segments.map((seg) => [seg.label, seg.remainingPercent, seg.risk])).toEqual([
      ["seat-a", 60, "safe"],
      ["seat-b", 30, "watch"],
    ]);
    expect(pool.totalRemainingPercent).toBe(90);
    expect(pool.maxPercent).toBe(200);
    expect(pool.averageRemainingPercent).toBe(45);
    expect(pool.nextAccountLabel).toBe("seat-a");
    expect(pool.nextAccountRemainingPercent).toBe(60);
  });

  it("names no next account when every account is capping, and renders that plainly", () => {
    const a = account("h1:claude:a", "claude", "seat-a", [fiveHour(100, [], 2, "s1")]);
    const b = account("h1:claude:b", "claude", "seat-b", [fiveHour(70, cappingHistory, 2, "s2")]);
    const pool = buildProviderPools([a, b], defaultUsageDeckPrefs(), nowMs)[0]!;
    expect(pool.nextAccountLabel).toBeUndefined();
    const html = renderToStaticMarkup(createElement(PoolBand, { pool }));
    expect(html).toContain("Every account is capping");
    expect(html).toContain("15% <em>avg left</em>");
  });
});

describe("burn chart", () => {
  it("draws the rules and no line for a window with no readings (reset passed)", () => {
    const chart = buildBurnChart(fiveHour(60, [], -1), nowMs);
    expect(chart.state).toBe("warming");
    expect(chart.sampleCount).toBe(0);
    expect(chart.steps).toEqual([]);
    expect(chart.projection).toBeUndefined();
    expect(chart.nowX).toBe(1);
    expect(chart.resetX).toBe(1);
  });

  it("warms with one reading: a held step to now and the average projection to the reset", () => {
    const chart = buildBurnChart(fiveHour(40, [sample(-1, 40)]), nowMs);
    expect(chart.state).toBe("warming");
    expect(chart.sampleCount).toBe(1);
    expect(chart.steps).toEqual([
      { x: 0.4, y: 40 },
      { x: 0.6, y: 40 },
    ]);
    expect(chart.projection?.from).toEqual({ x: 0.6, y: 40 });
    expect(chart.projection?.to.x).toBe(1);
    expect(chart.projection?.to.y).toBeCloseTo(66.67, 1);
    expect(chart.overrun).toBeUndefined();
  });

  it("steps through many readings and projects dashed to the cap with the overrun shaded to the reset", () => {
    const chart = buildBurnChart(fiveHour(70, cappingHistory), nowMs);
    expect(chart.state).toBe("ready");
    expect(chart.sampleCount).toBe(3);
    expect(chart.steps).toEqual([
      { x: 0.3, y: 40 },
      { x: 0.5, y: 40 },
      { x: 0.5, y: 60 },
      { x: 0.6, y: 60 },
      { x: 0.6, y: 70 },
    ]);
    for (let i = 1; i < chart.steps.length; i += 1) expect(chart.steps[i]!.x).toBeGreaterThanOrEqual(chart.steps[i - 1]!.x);
    expect(chart.projection).toEqual({ from: { x: 0.6, y: 70 }, to: { x: 0.9, y: 100 } });
    expect(chart.overrun).toEqual({ x1: 0.9, x2: 1 });
    expect(chart.nowX).toBe(0.6);
    expect(chart.resetX).toBe(1);
  });

  it("frames a window without a reset around its readings and projects a quarter span ahead", () => {
    const win: UsageWindow = { id: "o", label: "Quota", windowKind: "other", remainingPercent: 60, usedPercent: 40, history: [sample(-1, 20), sample(0, 40)] };
    const chart = buildBurnChart(win, nowMs);
    expect(chart.resetX).toBeUndefined();
    expect(chart.nowX).toBe(0.8);
    expect(chart.projection?.to).toEqual({ x: 1, y: 45 });
  });

  it("renders warming and ready states as markup with no NaN, and an empty state with no window", () => {
    const rows = buildRunwayRows([account("h1:codex", "codex", "Codex", [fiveHour(70, cappingHistory, 2, "x1"), weekly("x2", "Weekly", 10)])], defaultUsageDeckPrefs(), nowMs);
    const ready = renderToStaticMarkup(createElement(UsageRunwayChart, { row: rows[0]!, nowMs }));
    expect(ready).toContain('data-usage-burn-chart="ready"');
    expect(ready).toContain("usage-burn-projection");
    expect(ready).toContain("usage-burn-overrun");
    expect(ready).toContain("Cap in 1h 30m");
    expect(ready).not.toContain("NaN");

    const warming = renderToStaticMarkup(createElement(UsageRunwayChart, { row: rows[1]!, nowMs }));
    expect(warming).toContain('data-usage-burn-chart="warming"');
    expect(warming).toContain("Collecting readings · 1 of 2");
    expect(warming).not.toContain("NaN");

    const empty = renderToStaticMarkup(createElement(UsageRunwayChart, { row: null, nowMs }));
    expect(empty).toContain('data-usage-burn-chart="empty"');
  });
});

describe("runway instrument markup", () => {
  const rows = buildRunwayRows(
    [
      account("h1:codex", "codex", "Codex", [fiveHour(70, cappingHistory, 2, "x1")], { planLabel: "Pro Lite" }),
      account("h1:claude", "claude", "Claude", [fiveHour(50, [sample(-2, 10), sample(-1, 30), sample(0, 50)], 2, "c1"), weekly("c2", "Weekly", 20)]),
    ],
    defaultUsageDeckPrefs(),
    nowMs,
  );

  it("leads the hero with the tightest window and its runway, then the ranked rest", () => {
    const html = renderToStaticMarkup(createElement(RunwayHero, { rows, selectedKey: null, showHost: true, onSelect: () => undefined }));
    expect(html.indexOf("Cap in 1h 30m")).toBeLessThan(html.indexOf("Safe through reset"));
    expect(html).toContain("usage-runway-lead risk-cap");
    expect(html).toContain(">Studio<");
    expect(html).toContain("20%/h");
    expect(html).not.toContain("API estimate");
  });

  it("lays the window table out in seven columns with tabular figures", () => {
    const html = renderToStaticMarkup(createElement(WindowTable, { rows, selectedKey: rows[0]!.key, showHost: false, onSelect: () => undefined }));
    const headers = [...html.matchAll(/role="columnheader"[^>]*>([^<]+)</g)].map((m) => m[1]);
    expect(headers).toEqual(["Account / Host", "Window", "Used", "Burn", "Projected", "Cap ETA", "Resets in"]);
    expect(html.match(/role="row"/g)?.length).toBe(rows.length + 1);
    expect(html).toContain('aria-selected="true"');
    expect(html).toContain(">1h 30m<");
    expect(html).toContain(">after reset<");
  });

  it("draws the flat bar with used fill, an elapsed tick and a projected caret", () => {
    const safe = rows.find((row) => row.runway.status === "safe_through_reset")!;
    const html = renderToStaticMarkup(createElement(RunwayBar, { runway: safe.runway, label: "Claude Session" }));
    expect(html).toContain('data-usage-gauge="watch"');
    expect(html).toContain("width:50%");
    expect(html).toContain("usage-gauge-tick");
    expect(html).toContain("left:60%");
    expect(html).toContain("usage-gauge-caret");
    expect(html).toContain("left:90%");
    const capping = renderToStaticMarkup(createElement(RunwayBar, { runway: rows[0]!.runway, label: "Codex Session" }));
    expect(capping).toContain("usage-gauge-end");
    expect(capping).not.toContain("usage-gauge-caret");
  });

  it("prints percents in range and rounded", () => {
    expect(formatUsagePercent(Number.NaN)).toBe("0%");
    expect(formatUsagePercent(140)).toBe("100%");
    expect(formatUsagePercent(-3)).toBe("0%");
    expect(formatUsagePercent(4.25)).toBe("4.3%");
    expect(formatUsagePercent(44.6)).toBe("45%");
  });
});

describe("menu bar runway and threshold alerts", () => {
  const capping = account("h1:codex", "codex", "Codex", [fiveHour(80, [sample(-1, 50), sample(0, 80)], 2, "x1")]);
  const hidden = account("h1:claude:a", "claude", "alice@example.com", [fiveHour(100, [], 2, "c1")], { account: "alice@example.com" });
  const seatB = account("h1:claude:b", "claude", "bob@example.com", [weekly("c2", "Weekly", 30)], { account: "bob@example.com" });
  const seatC = account("h1:claude:c", "claude", "carol@example.com", [weekly("c3", "Weekly", 20)], { account: "carol@example.com" });
  const deck: UsageDeckSnapshot = { checkedAt: at(0), providers: [hidden, capping, seatB, seatC] };

  it("leads with the tightest visible runway, flags a cap within the hour beside the mark, and never shows an address", () => {
    const prefs = { ...defaultUsageDeckPrefs(), hideEmails: true, hiddenAccountIds: ["h1:claude:a"] };
    const summary = buildMenuBarUsageSummary(deck, nowMs, prefs)!;
    expect(summary.headerLine).toBe("Codex · Session: cap in 40m");
    expect(summary.titleAlert).toBe("cap 40m");
    // Account numbers count the hidden account too, so they match the deck's.
    expect(summary.lines).toEqual(["Claude Account 2 · Weekly: safe, 30% used", "Claude Account 3 · Weekly: safe, 20% used"]);
    expect([summary.headerLine, ...summary.lines].join("\n")).not.toMatch(/@|example\.com/);

    const view = menuBarView(emptyNeedsYouReport, summary);
    expect(view.title).toBe("cap 40m");
    expect(view.tooltip).toBe("Adari: Codex · Session: cap in 40m");

    const nicknamed = buildMenuBarUsageSummary(deck, nowMs, { ...prefs, hideEmails: false, accountNicknames: { "h1:claude:b": "Night shift" } })!;
    expect(nicknamed.lines[0]).toBe("Claude Night shift · Weekly: safe, 30% used");
    // An address as the label (and the profile) never shows: the account number stands in.
    expect(nicknamed.lines[1]).toBe("Claude Account 3 · Weekly: safe, 20% used");

    const codexOff = buildMenuBarUsageSummary(deck, nowMs, { ...prefs, enabledProviders: { ...prefs.enabledProviders, codex: false } })!;
    expect(codexOff.headerLine).not.toContain("Codex");
    expect(codexOff.titleAlert).toBeUndefined();
  });

  it("picks alerts only when turned on, only for live windows capped or capping on solid evidence, one key per cycle", () => {
    expect(pickRunwayAlerts(deck, defaultUsageDeckPrefs(), nowMs)).toEqual([]);
    const early = account("h1:agy", "agy", "Antigravity", [fiveHour(60, [], 4.5, "a1")]);
    const noReset = account("h1:grok", "grok", "Grok", [{ id: "g1", label: "Quota", windowKind: "other", remainingPercent: 0, usedPercent: 100 }]);
    const failing = account("h1:cursor", "cursor", "Cursor", [fiveHour(100, [], 2, "u1")], { status: "error" });
    const alerts = pickRunwayAlerts({ ...deck, providers: [...deck.providers, early, noReset, failing] }, { ...defaultUsageDeckPrefs(), runwayAlerts: true }, nowMs);
    expect(alerts.map((alert) => alert.key)).toEqual([`h1:claude:a::c1::${at(2)}`, `h1:codex::x1::${at(2)}`]);
    expect(alerts[1]).toEqual({
      key: `h1:codex::x1::${at(2)}`,
      expiresAt: at(2),
      title: "Codex Session will cap in 40m",
      body: "Studio · resets in 2h · burning 30%/h",
    });
    expect(alerts[0]!.title).toBe("Claude Account 1 Session is capped");
    expect(JSON.stringify(alerts)).not.toContain("@");
  });

  it("groups several new alerts into one notification", () => {
    const make = (n: number): UsageRunwayAlert => ({ key: `k${n}`, expiresAt: at(2), title: `Window ${n} will cap in 1h`, body: "" });
    expect(runwayAlertNotification([])).toBeNull();
    expect(runwayAlertNotification([make(1)])).toEqual({ title: "Window 1 will cap in 1h", body: "" });
    expect(runwayAlertNotification([make(1), make(2), make(3)])).toEqual({
      title: "3 usage windows are capping",
      body: "Window 1 will cap in 1h\nWindow 2 will cap in 1h\nand 1 more",
    });
  });

  it("sends each window's alert once per reset cycle, across restarts, and quietly marks them while notifications are off", () => {
    const alert = (key: string, hours = 2): UsageRunwayAlert => ({ key, expiresAt: at(hours), title: `${key} will cap in 40m`, body: "Studio" });
    const store = memoryUsageAlertStore();
    const port = new RecordedNotifyPort();
    let clock = nowMs;
    const notifier = new NeedsNotifier(port, memoryNotifySettings(), () => clock, store);
    notifier.usageAlerts([alert("a")]);
    notifier.usageAlerts([alert("a")]);
    expect(port.notifications.map((n) => n.content.title)).toEqual(["a will cap in 40m"]);
    notifier.usageAlerts([alert("a"), alert("b"), alert("c")]);
    expect(port.notifications).toHaveLength(2);
    expect(port.notifications[1]!.content.title).toBe("2 usage windows are capping");
    expect(port.notifications[0]!.closed).toBe(true);
    port.notifications[1]!.click();
    expect(port.usageOpened).toBe(1);

    // A restart keeps what was sent.
    const again = new NeedsNotifier(port, memoryNotifySettings(), () => clock, store);
    again.usageAlerts([alert("a"), alert("b")]);
    expect(port.notifications).toHaveLength(2);

    // Past the reset the keys go; the next cycle's key is new.
    clock = nowMs + 3 * hour;
    again.usageAlerts([alert("a::next", 7)]);
    expect(port.notifications).toHaveLength(3);
    expect(store.load().map((sent) => sent.key)).toEqual(["a::next"]);

    const quietPort = new RecordedNotifyPort();
    const quietStore = memoryUsageAlertStore();
    const quiet = new NeedsNotifier(quietPort, memoryNotifySettings({ ...defaultNotifySettings, notify: false }), () => nowMs, quietStore);
    quiet.usageAlerts([alert("q")]);
    expect(quietPort.notifications).toHaveLength(0);
    expect(quietStore.load().map((sent) => sent.key)).toEqual(["q"]);
  });

  it("keeps the sent alerts in a 0600 file", () => {
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), "adari-usage-alerts-"));
    const file = path.join(dir, "usage-alerts.json");
    fileUsageAlertStore(file).save([{ key: "k", expiresAt: at(2) }]);
    expect(fs.statSync(file).mode & 0o777).toBe(0o600);
    expect(fileUsageAlertStore(file).load()).toEqual([{ key: "k", expiresAt: at(2) }]);
    fs.writeFileSync(file, "not json");
    expect(fileUsageAlertStore(file).load()).toEqual([]);
    fs.rmSync(dir, { recursive: true, force: true });
  });
});

describe("Usage shortcut and peer readings", () => {
  it("opens Usage on ⇧⌘U (Ctrl+Shift+U elsewhere) and leaves ⌘U alone", () => {
    const key = (k: string, shiftKey: boolean, metaKey: boolean, ctrlKey: boolean) => ({ key: k, shiftKey, metaKey, ctrlKey, altKey: false });
    expect(appShortcut(key("U", true, true, false), true)).toBe("openUsage");
    expect(appShortcut(key("u", false, true, false), true)).toBeNull();
    expect(appShortcut(key("U", true, true, true), true)).toBeNull();
    expect(appShortcut(key("U", true, false, true), false)).toBe("openUsage");
  });

  it("reads a peer window's readings: valid only, deduped, oldest first, capped", () => {
    const history = [
      ...Array.from({ length: 60 }, (_, i) => ({ capturedAt: at(-(60 - i) / 20), usedPercent: i })),
      { capturedAt: at(-0.5), usedPercent: 99 },
      { capturedAt: "garbage", usedPercent: 3 },
      { capturedAt: at(-0.1), usedPercent: "high" },
      { capturedAt: at(-0.2), usedPercent: 140 },
    ];
    const raw = JSON.stringify({
      schemaVersion: 1,
      writtenAt: at(0),
      providers: [{ id: "p", provider: "claude", label: "seat", status: "ok", windows: [{ id: "w", label: "Session", windowKind: "5h", usedPercent: 60, resetsAt: at(2), history }] }],
    });
    const parsed = parsePeerHostSnapshot(raw, "h9", "Peer", nowMs)!;
    const got = parsed.providers[0]!.windows[0]!.history!;
    expect(got.length).toBe(usageWindowHistoryMax);
    const times = got.map((s) => Date.parse(s.capturedAt));
    expect([...times].sort((a, b) => a - b)).toEqual(times);
    expect(new Set(times).size).toBe(times.length);
    expect(got.every((s) => s.usedPercent >= 0 && s.usedPercent <= 100)).toBe(true);
  });
});

describe("window kind tag", () => {
  it("tags a window with its length unless the name already says it", () => {
    expect(windowKindTag({ windowKind: "5h" }, "Session")).toBe("5h");
    expect(windowKindTag({ windowKind: "5h" }, "5h")).toBeNull();
    expect(windowKindTag({ windowKind: "5h" }, "5-Hour Window")).toBeNull();
    expect(windowKindTag({ windowKind: "weekly" }, "Weekly")).toBe("7d");
    expect(windowKindTag({ windowKind: "weekly" }, "7d limit")).toBeNull();
    expect(windowKindTag({ windowKind: "other" }, "Gemini Pro")).toBeNull();
  });
});
