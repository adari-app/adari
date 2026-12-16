import { execFileSync } from "node:child_process";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { createElement } from "react";
import { renderToStaticMarkup } from "react-dom/server";
import { describe, expect, it } from "vitest";

import { spawnAgyProfileProber } from "../src/main/usage-service";
import { AccountCard, formatCardResetLine, formatUsagePercent } from "../src/renderer/components/UsageModal";
import {
  assembleHostProvidersFromProbe,
  buildUsageProbeScript,
  clampPercent,
  computeWindowElapsedFraction,
  computeWindowRunway,
  deduplicateUsageProviders,
  defaultUsageDeckPrefs,
  enrichWindowPace,
  parseAgyUsageJson,
  parseAgyUsageOutput,
  parseAgyUsageText,
  parseClaudeHeadlessUsage,
  parsePeerHostSnapshot,
  parseUsageProbeOutput,
  primaryWindowOfKind,
  tightestUsageSummary,
  usageProbeMarkers,
  windowDisplayName,
  type UsageProviderSnapshot,
} from "../src/shared/usage-quota";

const checkedAt = "2026-12-13T08:18:38.000Z";
const nowMs = Date.parse(checkedAt);

const REAL_AGY_USAGE_JSON = JSON.stringify(
  {
    conversation_id: "",
    status: "SUCCESS",
    response:
      "Gemini Models\tWeekly Limit Remaining\t40%\t2026-12-14T04:40:17Z\n" +
      "Gemini Models\tFive Hour Limit Remaining\t97%\t2026-12-13T12:29:38Z\n" +
      "Claude and GPT models\tWeekly Limit Remaining\t100%\t\n" +
      "Claude and GPT models\tFive Hour Limit Remaining\t100%\t\n",
    command: {
      name: "usage",
      data: {
        groups: [
          {
            name: "Gemini Models",
            buckets: [
              {
                id: "gemini-weekly",
                name: "Weekly Limit Remaining",
                window: "weekly",
                remaining_fraction: 0.40463364124298096,
                reset_time: "2026-12-14T04:40:17Z",
              },
              {
                id: "gemini-5h",
                name: "Five Hour Limit Remaining",
                window: "5h",
                remaining_fraction: 0.9697871208190918,
                reset_time: "2026-12-13T12:29:38Z",
              },
            ],
          },
          {
            name: "Claude and GPT models",
            buckets: [
              {
                id: "3p-weekly",
                name: "Weekly Limit Remaining",
                window: "weekly",
                remaining_fraction: 1,
              },
              {
                id: "3p-5h",
                name: "Five Hour Limit Remaining",
                window: "5h",
                remaining_fraction: 1,
              },
            ],
          },
        ],
      },
    },
  },
  null,
  2,
);

const REAL_AGY_TAB_TEXT = [
  "Gemini Models\tWeekly Limit Remaining\t40%\t2026-12-14T04:40:17Z",
  "Gemini Models\tFive Hour Limit Remaining\t97%\t2026-12-13T12:29:38Z",
  "Claude and GPT models\tWeekly Limit Remaining\t100%\t",
  "Claude and GPT models\tFive Hour Limit Remaining\t100%\t",
].join("\n");

describe("Antigravity (agy) usage % left, reset time, ordering, dedup, and deck display", () => {
  it("parses exact 4-bucket agy usage --json with accurate % left, reset_time, windowMinutes, and canonical order", () => {
    const snap = parseAgyUsageJson(REAL_AGY_USAGE_JSON, {
      hostId: "mini",
      hostLabel: "Mac mini",
      checkedAt,
      cliVersion: "agy 1.5.22",
    });

    expect(snap).not.toBeNull();
    expect(snap!.status).toBe("ok");
    expect(snap!.windows.map((w) => w.id)).toEqual(["gemini-5h", "gemini-weekly", "3p-5h", "3p-weekly"]);
    expect(snap!.windows.map((w) => windowDisplayName(w))).toEqual([
      "Gemini (5h)",
      "Gemini Weekly",
      "Claude & GPT (5h)",
      "Claude & GPT Weekly",
    ]);

    const [gem5h, gemWeekly, tp5h, tpWeekly] = snap!.windows;
    // Gemini 5h: 0.969787... -> full clamped precision, displays 97% left / 3% used
    expect(gem5h!.windowKind).toBe("5h");
    expect(gem5h!.windowMinutes).toBe(300);
    expect(gem5h!.remainingPercent).toBeCloseTo(96.97871208190918, 6);
    expect(gem5h!.usedPercent).toBeCloseTo(3.02128791809082, 6);
    expect(formatUsagePercent(gem5h!.remainingPercent)).toBe("97%");
    expect(formatUsagePercent(gem5h!.usedPercent)).toBe("3%");
    expect(gem5h!.resetsAt).toBe("2026-12-13T12:29:38.000Z");

    // Gemini Weekly: 0.404633... -> full clamped precision, displays 40% left / 60% used (never double-rounded to 41%)
    expect(gemWeekly!.windowKind).toBe("weekly");
    expect(gemWeekly!.windowMinutes).toBe(10_080);
    expect(gemWeekly!.remainingPercent).toBeCloseTo(40.4633641242981, 6);
    expect(gemWeekly!.usedPercent).toBeCloseTo(59.5366358757019, 6);
    expect(formatUsagePercent(gemWeekly!.remainingPercent)).toBe("40%");
    expect(formatUsagePercent(gemWeekly!.usedPercent)).toBe("60%");
    expect(gemWeekly!.resetsAt).toBe("2026-12-14T04:40:17.000Z");

    // Untouched 3p buckets: remaining_fraction: 1 -> 100% left / 0% used, no resetsAt
    expect(tp5h!.windowKind).toBe("5h");
    expect(tp5h!.windowMinutes).toBe(300);
    expect(tp5h!.remainingPercent).toBe(100);
    expect(tp5h!.usedPercent).toBe(0);
    expect(tp5h!.resetsAt).toBeUndefined();

    expect(tpWeekly!.windowKind).toBe("weekly");
    expect(tpWeekly!.windowMinutes).toBe(10_080);
    expect(tpWeekly!.remainingPercent).toBe(100);
    expect(tpWeekly!.usedPercent).toBe(0);
    expect(tpWeekly!.resetsAt).toBeUndefined();
  });

  it("handles remaining_fraction 0 and 1 edge cases accurately", () => {
    const raw = JSON.stringify({
      status: "SUCCESS",
      command: {
        name: "usage",
        data: {
          groups: [
            {
              name: "Gemini Models",
              buckets: [
                {
                  id: "gemini-5h",
                  name: "Five Hour Limit Remaining",
                  window: "5h",
                  remaining_fraction: 0,
                  reset_time: "2026-12-13T12:29:38Z",
                },
                {
                  id: "gemini-weekly",
                  name: "Weekly Limit Remaining",
                  window: "weekly",
                  remaining_fraction: 1,
                },
              ],
            },
          ],
        },
      },
    });

    const snap = parseAgyUsageJson(raw, { hostId: "mini", hostLabel: "Mini", checkedAt });
    expect(snap).not.toBeNull();
    expect(snap!.windows[0]!.remainingPercent).toBe(0);
    expect(snap!.windows[0]!.usedPercent).toBe(100);
    expect(formatUsagePercent(snap!.windows[0]!.remainingPercent)).toBe("0%");
    expect(snap!.windows[1]!.remainingPercent).toBe(100);
    expect(snap!.windows[1]!.usedPercent).toBe(0);
    expect(formatUsagePercent(snap!.windows[1]!.remainingPercent)).toBe("100%");
  });

  it("parses tab-separated agy usage plain-text fallback preserving ISO reset_time, % left, windowMinutes, and canonical IDs", () => {
    const snap = parseAgyUsageText(REAL_AGY_TAB_TEXT, {
      hostId: "mini",
      hostLabel: "Mac mini",
      checkedAt,
    });

    expect(snap.status).toBe("ok");
    expect(snap.windows.map((w) => w.id)).toEqual(["gemini-5h", "gemini-weekly", "3p-5h", "3p-weekly"]);
    expect(snap.windows[0]).toMatchObject({
      id: "gemini-5h",
      group: "Gemini Models",
      windowKind: "5h",
      remainingPercent: 97,
      usedPercent: 3,
      resetsAt: "2026-12-13T12:29:38.000Z",
      windowMinutes: 300,
    });
    expect(snap.windows[1]).toMatchObject({
      id: "gemini-weekly",
      group: "Gemini Models",
      windowKind: "weekly",
      remainingPercent: 40,
      usedPercent: 60,
      resetsAt: "2026-12-14T04:40:17.000Z",
      windowMinutes: 10_080,
    });
    expect(snap.windows[2]).toMatchObject({
      id: "3p-5h",
      group: "Claude and GPT models",
      windowKind: "5h",
      remainingPercent: 100,
      usedPercent: 0,
      windowMinutes: 300,
    });
    expect(snap.windows[2]!.resetsAt).toBeUndefined();
    expect(snap.windows[3]).toMatchObject({
      id: "3p-weekly",
      group: "Claude and GPT models",
      windowKind: "weekly",
      remainingPercent: 100,
      usedPercent: 0,
      windowMinutes: 10_080,
    });
    expect(snap.windows[3]!.resetsAt).toBeUndefined();
  });

  it("parses agy usage --json even when stderr warning lines appear before or after the JSON payload", () => {
    const noisy = `warning: telemetry disabled\n${REAL_AGY_USAGE_JSON}\nwarning: update available`;
    const snap = parseAgyUsageOutput(noisy, { hostId: "mini", hostLabel: "Mini", checkedAt });
    expect(snap.status).toBe("ok");
    expect(snap.windows.map((w) => w.id)).toEqual(["gemini-5h", "gemini-weekly", "3p-5h", "3p-weekly"]);
    expect(snap.windows[1]!.resetsAt).toBe("2026-12-14T04:40:17.000Z");
  });

  it("preserves all 4 buckets and reset_time through remote probe framing and peer snapshot round-trip", () => {
    const token = "AgyResetProbe1234";
    const script = buildUsageProbeScript(token, {
      enabledProviders: { agy: true, codex: false, claude: false, grok: false, cursor: false, custom: false },
      includeRemoteSpend: false,
      includePeerSnapshot: false,
    });
    expect(script).toContain("agy usage --json");
    expect(script).toContain("agy usage </dev/null");

    const m = usageProbeMarkers(token);
    const framed = [
      m.begin,
      `${m.agyMode} json`,
      `${m.agyExit} 0`,
      REAL_AGY_USAGE_JSON,
      m.versions,
      "agy=1.5.22",
      m.end,
    ].join("\n");

    const parsedProbe = parseUsageProbeOutput(framed, token);
    expect(parsedProbe).not.toBeNull();
    const assembled = assembleHostProvidersFromProbe(
      parsedProbe!,
      { hostId: "studio", hostLabel: "Mac Studio", checkedAt, nowMs },
      defaultUsageDeckPrefs(),
    );
    expect(assembled).toHaveLength(1);
    const agyCard = assembled[0]!;
    expect(agyCard.windows.map((w) => w.id)).toEqual(["gemini-5h", "gemini-weekly", "3p-5h", "3p-weekly"]);
    expect(agyCard.windows[0]!.resetsAt).toBe("2026-12-13T12:29:38.000Z");
    expect(agyCard.windows[1]!.resetsAt).toBe("2026-12-14T04:40:17.000Z");

    // Round-trip through peer host snapshot JSON.
    const peerJson = JSON.stringify({
      schemaVersion: 1,
      writtenAt: checkedAt,
      hostLabel: "Mac Studio",
      providers: [agyCard],
    });
    const peerParsed = parsePeerHostSnapshot(peerJson, "studio", "Mac Studio", nowMs);
    expect(peerParsed).not.toBeNull();
    expect(peerParsed!.providers[0]!.windows.map((w) => w.id)).toEqual([
      "gemini-5h",
      "gemini-weekly",
      "3p-5h",
      "3p-weekly",
    ]);
    expect(peerParsed!.providers[0]!.windows[0]!.resetsAt).toBe("2026-12-13T12:29:38.000Z");
    expect(peerParsed!.providers[0]!.windows[1]!.resetsAt).toBe("2026-12-14T04:40:17.000Z");
    expect(peerParsed!.providers[0]!.windows[0]!.windowMinutes).toBe(300);
    expect(peerParsed!.providers[0]!.windows[1]!.windowMinutes).toBe(10_080);
  });

  it("never collapses gemini-5h and 3p-5h during cross-host dedup and preserves distinct reset times and histories", () => {
    const miniSnap = parseAgyUsageJson(REAL_AGY_USAGE_JSON, {
      hostId: "mini",
      hostLabel: "Mini",
      checkedAt,
    })!;
    const macTextSnap = parseAgyUsageText(REAL_AGY_TAB_TEXT, {
      hostId: "this-mac",
      hostLabel: "This Mac",
      checkedAt: "2026-12-13T08:10:00.000Z",
    });

    const miniAccount: UsageProviderSnapshot = {
      ...miniSnap,
      account: "dev@example.com",
      accountEmail: "dev@example.com",
      windows: miniSnap.windows.map((w) =>
        w.id === "gemini-5h"
          ? { ...w, history: [{ capturedAt: "2026-12-13T08:15:00.000Z", usedPercent: 3.02 }] }
          : w,
      ),
    };
    const macAccount: UsageProviderSnapshot = {
      ...macTextSnap,
      account: "dev@example.com",
      accountEmail: "dev@example.com",
      windows: macTextSnap.windows.map((w) =>
        w.id === "gemini-5h"
          ? { ...w, history: [{ capturedAt: "2026-12-13T07:55:00.000Z", usedPercent: 1.5 }] }
          : w,
      ),
    };

    const deduped = deduplicateUsageProviders([macAccount, miniAccount]);
    expect(deduped).toHaveLength(1);
    const merged = deduped[0]!;
    expect(merged.seenOnHosts).toEqual(["This Mac", "Mini"]);
    expect(merged.windows.map((w) => w.id)).toEqual(["gemini-5h", "gemini-weekly", "3p-5h", "3p-weekly"]);

    const gem5h = merged.windows.find((w) => w.id === "gemini-5h")!;
    const tp5h = merged.windows.find((w) => w.id === "3p-5h")!;
    expect(gem5h.remainingPercent).toBeCloseTo(96.97871208190918, 6);
    expect(gem5h.resetsAt).toBe("2026-12-13T12:29:38.000Z");
    expect(gem5h.history).toHaveLength(2);
    expect(tp5h.remainingPercent).toBe(100);
    expect(tp5h.resetsAt).toBeUndefined();
    expect(tp5h.history).toBeUndefined();
  });

  it("computes accurate pace hairlines, reset countdowns, primary window, and tightest summary for Antigravity", () => {
    const snap = parseAgyUsageJson(REAL_AGY_USAGE_JSON, {
      hostId: "mini",
      hostLabel: "Mini",
      checkedAt,
    })!;
    const enriched: UsageProviderSnapshot = {
      ...snap,
      windows: snap.windows.map((w) => enrichWindowPace(w, [], nowMs)),
    };

    const [gem5h, gemWeekly, tp5h, tpWeekly] = enriched.windows;
    // Active Gemini buckets have elapsedFraction and crisp reset countdowns.
    expect(computeWindowElapsedFraction(gem5h!, nowMs)).toBeCloseTo(0.163, 2);
    expect(computeWindowElapsedFraction(gemWeekly!, nowMs)).toBeCloseTo(0.879, 2);
    expect(gem5h!.elapsedFraction).toBeCloseTo(0.163, 2);
    expect(gemWeekly!.elapsedFraction).toBeCloseTo(0.879, 2);

    const gem5hRunway = computeWindowRunway(gem5h!, nowMs);
    const gemWeeklyRunway = computeWindowRunway(gemWeekly!, nowMs);
    const tp5hRunway = computeWindowRunway(tp5h!, nowMs);
    const tpWeeklyRunway = computeWindowRunway(tpWeekly!, nowMs);

    expect(formatCardResetLine(gem5hRunway)).toBe("Resets in 4h 11m");
    expect(formatCardResetLine(gemWeeklyRunway)).toBe("Resets in 20h 21m");
    expect(formatCardResetLine(tp5hRunway)).toBe("Not started");
    expect(formatCardResetLine(tpWeeklyRunway)).toBe("Not started");
    expect(tp5h!.elapsedFraction).toBeUndefined();
    expect(tpWeekly!.elapsedFraction).toBeUndefined();

    // Tightest summary selects active 40% Gemini Weekly, never untouched 100% 3p.
    const tightest = tightestUsageSummary({ checkedAt, providers: [enriched] }, defaultUsageDeckPrefs());
    expect(tightest?.label).toBe("40% wk");
    expect(tightest?.band).toBe("healthy");
    expect(tightest?.remainingPercent).toBeCloseTo(40.4633641242981, 6);

    // primaryWindowOfKind selects active Gemini over untouched 3p even if order is reversed.
    expect(primaryWindowOfKind([...enriched.windows].reverse(), "5h")?.id).toBe("gemini-5h");
    expect(primaryWindowOfKind([...enriched.windows].reverse(), "weekly")?.id).toBe("gemini-weekly");

    // AccountCard renders all 4 distinct windows with accurate % left, reset lines, and pace hairlines only on active windows.
    const html = renderToStaticMarkup(
      createElement(AccountCard, {
        provider: enriched,
        indexInProvider: 0,
        prefs: defaultUsageDeckPrefs(),
        nowMs,
        showHostBadge: true,
        onRename: () => undefined,
      }),
    );
    expect(html).toContain(">Antigravity<");
    expect(html).not.toContain("Antigravity (agy)");
    expect(html).toContain(">Gemini 5h<");
    expect(html).toContain(">Gemini Weekly<");
    expect(html).toContain(">Claude/GPT 5h<");
    expect(html).toContain(">Claude/GPT Weekly<");
    expect(html).toContain(">97% left<");
    expect(html).toContain(">40% left<");
    expect(html).toContain(">100% left<");
    expect(html).toContain("Resets in 4h 11m");
    expect(html).toContain("Resets in 20h 21m");
    expect(html).toContain("Starts on first use");
    // Exactly 2 pace hairlines (active Gemini 5h & Gemini Weekly; none on untouched 3p buckets).
    expect((html.match(/usage-rem-pace/g) ?? []).length).toBe(2);
    // Gemini 5h renders before Gemini Weekly, which renders before Claude/GPT 5h.
    expect(html.indexOf("Gemini 5h")).toBeLessThan(html.indexOf("Gemini Weekly"));
    expect(html.indexOf("Gemini Weekly")).toBeLessThan(html.indexOf("Claude/GPT 5h"));
    expect(html.indexOf("Claude/GPT 5h")).toBeLessThan(html.indexOf("Claude/GPT Weekly"));
  });

  it("retains full precision with single display rounding on both sides of the .5 threshold (0.40499 and 0.40501)", () => {
    const raw = JSON.stringify({
      status: "SUCCESS",
      command: {
        name: "usage",
        data: {
          groups: [
            {
              name: "Gemini Models",
              buckets: [
                {
                  id: "gemini-5h",
                  name: "Five Hour Limit Remaining",
                  window: "5h",
                  remaining_fraction: 0.40499,
                  reset_time: "2026-12-13T12:29:38Z",
                },
                {
                  id: "gemini-weekly",
                  name: "Weekly Limit Remaining",
                  window: "weekly",
                  remaining_fraction: 0.40501,
                  reset_time: "2026-12-14T04:40:17Z",
                },
              ],
            },
          ],
        },
      },
    });

    const snap = parseAgyUsageJson(raw, { hostId: "mini", hostLabel: "Mini", checkedAt })!;
    const [belowHalf, aboveHalf] = snap.windows;

    // 0.40499 -> 40.499% left / 59.501% used -> displays 40% left and 60% used
    expect(belowHalf!.remainingPercent).toBeCloseTo(40.499, 6);
    expect(belowHalf!.usedPercent).toBeCloseTo(59.501, 6);
    expect(formatUsagePercent(belowHalf!.remainingPercent)).toBe("40%");
    expect(formatUsagePercent(belowHalf!.usedPercent)).toBe("60%");
    const belowRunway = computeWindowRunway(belowHalf!, nowMs);
    expect(formatUsagePercent(clampPercent(100 - belowRunway.usedPercent))).toBe("40%");

    // 0.40501 -> 40.501% left / 59.499% used -> displays 41% left and 59% used
    expect(aboveHalf!.remainingPercent).toBeCloseTo(40.501, 6);
    expect(aboveHalf!.usedPercent).toBeCloseTo(59.499, 6);
    expect(formatUsagePercent(aboveHalf!.remainingPercent)).toBe("41%");
    expect(formatUsagePercent(aboveHalf!.usedPercent)).toBe("59%");
    const aboveRunway = computeWindowRunway(aboveHalf!, nowMs);
    expect(formatUsagePercent(clampPercent(100 - aboveRunway.usedPercent))).toBe("41%");

    // AccountCard reconstruction from runway.usedPercent renders 40% left and 41% left cleanly.
    const html = renderToStaticMarkup(
      createElement(AccountCard, {
        provider: snap,
        indexInProvider: 0,
        prefs: defaultUsageDeckPrefs(),
        nowMs,
        showHostBadge: false,
        onRename: () => undefined,
      }),
    );
    expect(html).toContain(">40% left<");
    expect(html).toContain(">41% left<");
  });

  it("does not append older Claude seven_day_sonnet alongside newer model_scoped Sonnet during cross-host dedup", () => {
    const newerClaude = parseClaudeHeadlessUsage(
      JSON.stringify({
        type: "control_response",
        response: {
          subtype: "success",
          response: {
            email: "dev@example.com",
            rate_limits: {
              model_scoped: [
                {
                  display_name: "Sonnet",
                  used_percent: 10,
                  resets_at: "2026-12-20T00:00:00Z",
                },
              ],
            },
          },
        },
      }),
      { hostId: "mini", hostLabel: "Mini", checkedAt: "2026-12-13T08:18:38.000Z" },
    );
    const olderClaude = parseClaudeHeadlessUsage(
      JSON.stringify({
        type: "control_response",
        response: {
          subtype: "success",
          response: {
            email: "dev@example.com",
            rate_limits: {
              seven_day_sonnet: {
                used_percent: 100,
                resets_at: "2026-12-20T00:00:00Z",
              },
            },
          },
        },
      }),
      { hostId: "this-mac", hostLabel: "This Mac", checkedAt: "2026-12-13T08:10:38.000Z" },
    );

    expect(newerClaude).not.toBeNull();
    expect(olderClaude).not.toBeNull();
    const deduped = deduplicateUsageProviders([olderClaude!, newerClaude!]);
    expect(deduped).toHaveLength(1);
    expect(deduped[0]!.windows).toHaveLength(1);
    expect(deduped[0]!.windows[0]!.remainingPercent).toBe(90);
    expect(deduped[0]!.windows[0]!.usedPercent).toBe(10);

    const tightest = tightestUsageSummary(
      { checkedAt: "2026-12-13T08:18:38.000Z", providers: deduped },
      defaultUsageDeckPrefs(),
    );
    expect(tightest?.label).toBe("90% wk");
    expect(tightest?.remainingPercent).toBe(90);
  });

  it("extracts balanced JSON candidates wrapped in bracketed or braced warnings and rejects broken/empty JSON", () => {
    const bracketWrapped = `[WARN] before\n${REAL_AGY_USAGE_JSON}\n[WARN]`;
    const bracketSnap = parseAgyUsageOutput(bracketWrapped, { hostId: "mini", hostLabel: "Mini", checkedAt });
    expect(bracketSnap.status).toBe("ok");
    expect(bracketSnap.windows.map((w) => w.id)).toEqual(["gemini-5h", "gemini-weekly", "3p-5h", "3p-weekly"]);

    const bracedWarning = `warning {x}\n${REAL_AGY_USAGE_JSON}`;
    const bracedSnap = parseAgyUsageOutput(bracedWarning, { hostId: "mini", hostLabel: "Mini", checkedAt });
    expect(bracedSnap.status).toBe("ok");
    expect(bracedSnap.windows.map((w) => w.id)).toEqual(["gemini-5h", "gemini-weekly", "3p-5h", "3p-weekly"]);

    const unclosedBraceWarning = `warning {unclosed\n{"debug":true}\n${REAL_AGY_USAGE_JSON}\n[WARN] after`;
    const unclosedSnap = parseAgyUsageOutput(unclosedBraceWarning, { hostId: "mini", hostLabel: "Mini", checkedAt });
    expect(unclosedSnap.status).toBe("ok");
    expect(unclosedSnap.windows.map((w) => w.id)).toEqual(["gemini-5h", "gemini-weekly", "3p-5h", "3p-weekly"]);

    expect(parseAgyUsageJson("{broken", { hostId: "mini", hostLabel: "Mini", checkedAt })).toBeNull();
    expect(parseAgyUsageJson("{}", { hostId: "mini", hostLabel: "Mini", checkedAt })).toBeNull();
  });

  it("falls back from failing or unusable JSON to working plain text in both local prober and remote probe script", async () => {
    const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), "adari-agy-stub-"));
    try {
      const binDir = path.join(tmpDir, ".local", "bin");
      fs.mkdirSync(binDir, { recursive: true });
      for (const otherBin of ["herdr", "claude", "codex"]) {
        fs.writeFileSync(path.join(binDir, otherBin), "#!/bin/sh\nexit 0\n", { mode: 0o755 });
      }
      const stubPath = path.join(binDir, "agy");
      const extraDir = path.join(tmpDir, "extra-profile");
      fs.mkdirSync(extraDir, { recursive: true });
      fs.writeFileSync(
        stubPath,
        [
          "#!/bin/sh",
          'if [ "$1" = "--version" ]; then echo "agy 1.5.22"; exit 0; fi',
          'if [ "$1" = "usage" ] && [ "$2" = "--json" ]; then',
          '  case "${STUB_JSON_CASE:-fail}" in',
          '    fail) printf "%s\\n" "[WARN] unsupported" >&2; exit 1 ;;',
          '    broken) printf "%s\\n" "{broken"; exit 0 ;;',
          '    empty) printf "%s\\n" "{}"; exit 0 ;;',
          '    bothfail) printf "%s\\n" "[WARN] json diag" >&2; exit 1 ;;',
          "  esac",
          "fi",
          'if [ "$1" = "usage" ]; then',
          '  if [ "${STUB_JSON_CASE:-fail}" = "bothfail" ]; then',
          "    exit 1",
          "  fi",
          '  printf "Gemini Models\\tWeekly Limit Remaining\\t40%%\\t2026-12-14T04:40:17Z\\n"',
          '  printf "Gemini Models\\tFive Hour Limit Remaining\\t97%%\\t2026-12-13T12:29:38Z\\n"',
          '  printf "Claude and GPT models\\tWeekly Limit Remaining\\t100%%\\t\\n"',
          '  printf "Claude and GPT models\\tFive Hour Limit Remaining\\t100%%\\t\\n"',
          "  exit 0",
          "fi",
          "exit 0",
        ].join("\n"),
        { mode: 0o755 },
      );

      // 1) Local prober mode selection across fail / broken / empty / bothfail.
      for (const modeCase of ["fail", "broken", "empty"] as const) {
        const prober = spawnAgyProfileProber({
          command: stubPath,
          envProvider: async () => ({ ...process.env, HOME: tmpDir, STUB_JSON_CASE: modeCase }),
        });
        const res = await prober.probe({ timeoutMs: 4_000 });
        expect(res.mode).toBe("text");
        const parsed = parseAgyUsageOutput(res.output, { hostId: "this-mac", hostLabel: "This Mac", checkedAt });
        expect(parsed.status).toBe("ok");
        expect(parsed.windows.map((w) => w.id)).toEqual(["gemini-5h", "gemini-weekly", "3p-5h", "3p-weekly"]);
      }

      const bothFailProber = spawnAgyProfileProber({
        command: stubPath,
        envProvider: async () => ({ ...process.env, HOME: tmpDir, STUB_JSON_CASE: "bothfail" }),
      });
      const bothFailRes = await bothFailProber.probe({ timeoutMs: 4_000 });
      expect(bothFailRes.output).toContain("[WARN] json diag");

      // 2) Remote probe script mode selection via /bin/sh with isolated HOME so $HOME/.local/bin/agy runs our stub.
      const token = "AgyFallbackProbe99";
      const script = buildUsageProbeScript(token, {
        enabledProviders: { agy: true, codex: false, claude: false, grok: false, cursor: false, custom: false },
        extraProfiles: [{ id: "work", provider: "agy", label: "Work Agy", configDir: extraDir }],
        includeRemoteSpend: false,
        includePeerSnapshot: false,
      });

      for (const modeCase of ["fail", "broken", "empty"] as const) {
        const out = execFileSync("/bin/sh", ["-c", script], {
          env: {
            ...process.env,
            HOME: tmpDir,
            PATH: `${binDir}:/usr/bin:/bin`,
            STUB_JSON_CASE: modeCase,
          },
          encoding: "utf8",
          timeout: 8_000,
        });
        const parsedProbe = parseUsageProbeOutput(out, token);
        expect(parsedProbe).not.toBeNull();
        expect(parsedProbe!.agyMode).toBe("text");
        expect(parsedProbe!.agyExitCode).toBe(0);
        expect(parsedProbe!.agyExtras).toHaveLength(1);
        expect(parsedProbe!.agyExtras[0]!.mode).toBe("text");
        expect(parsedProbe!.agyExtras[0]!.exitCode).toBe(0);

        const assembled = assembleHostProvidersFromProbe(
          parsedProbe!,
          { hostId: "mini", hostLabel: "Mini", checkedAt, nowMs },
          defaultUsageDeckPrefs(),
        );
        expect(assembled).toHaveLength(2);
        expect(assembled[0]!.windows.map((w) => w.id)).toEqual(["gemini-5h", "gemini-weekly", "3p-5h", "3p-weekly"]);
        expect(assembled[1]!.windows.map((w) => w.id)).toEqual(["gemini-5h", "gemini-weekly", "3p-5h", "3p-weekly"]);
      }

      const bothFailRemoteOut = execFileSync("/bin/sh", ["-c", script], {
        env: {
          ...process.env,
          HOME: tmpDir,
          PATH: `${binDir}:/usr/bin:/bin`,
          STUB_JSON_CASE: "bothfail",
        },
        encoding: "utf8",
        timeout: 8_000,
      });
      const bothFailProbe = parseUsageProbeOutput(bothFailRemoteOut, token);
      expect(bothFailProbe?.agyExitCode).toBe(1);
      expect(bothFailProbe?.agyOutput).toContain("[WARN] json diag");
    } finally {
      fs.rmSync(tmpDir, { recursive: true, force: true });
    }
  });
});
