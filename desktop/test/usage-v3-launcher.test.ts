import { readFileSync } from "node:fs";
import { createElement } from "react";
import { renderToStaticMarkup } from "react-dom/server";
import { describe, expect, it } from "vitest";

import { LauncherProfile, QuotaChip } from "../src/renderer/components/AgentChips";
import { NewAgentDialog } from "../src/renderer/components/NewAgentDialog";
import {
  AccountCard,
  formatSafeUsageText,
  initAccountRenameEditor,
  PoolBand,
  resolveAccountRenameCommit,
  resolveFeedUrlInputState,
  shouldSkipFeedSave,
  UsageSummary,
} from "../src/renderer/components/UsageModal";
import { UsageRunwayChart } from "../src/renderer/components/UsageRunwayChart";
import {
  buildProviderPools,
  buildRunwayRows,
  compareDeckWindows,
  computeWindowRunway,
  defaultUsageDeckPrefs,
  filterUsageSnapshotByHost,
  formatCardWindowLabel,
  formatUsagePercent,
  isDeckCandidate,
  launcherAlternative,
  launcherQuotas,
  parseUsageFeedJson,
  quotaVerdict,
  weekSpend,
  windowDisplayName,
  type UsageProviderSnapshot,
  type UsageWindow,
} from "../src/shared/usage-quota";

const now = new Date(2026, 11, 13, 12).getTime();
const at = (minutes: number) => new Date(now + minutes * 60_000).toISOString();
const prefs = defaultUsageDeckPrefs();
function windowOf(left: number, minutes?: number): UsageWindow {
  return {
    id: "session", label: "Session", windowKind: "5h", remainingPercent: left, usedPercent: 100 - left,
    ...(minutes === undefined ? {} : { resetsAt: at(minutes) }),
  };
}

function provider(kind: UsageProviderSnapshot["provider"], left: number, extra?: Partial<UsageProviderSnapshot>): UsageProviderSnapshot {
  return {
    id: kind, label: kind, provider: kind, hostId: "h1", hostLabel: "Mac Studio", checkedAt: at(0),
    profileKey: "default", status: "ok", windows: [windowOf(left, 42)], ...extra,
  };
}

const quotas = (providers: UsageProviderSnapshot[], picks = {}, kinds = ["claude", "codex", "agy", "opencode", "cursor"]) =>
  launcherQuotas({ providers, checkedAt: at(0) }, prefs, "h1", kinds, picks, now);
const low = provider("claude", 8);
const high = provider("codex", 94);

describe("Launcher quota guidance", () => {
  it("uses the active minimum, retains precision and hints only at binding resets", () => {
    const choices = quotas([low, high, provider("agy", 100, {
      windows: [windowOf(100), windowOf(3, -1), windowOf(72, 90), { ...windowOf(40.499, 1200), windowKind: "weekly" }],
    })]);
    expect(choices.map(c => [c.window?.remainingPercent, c.resetHint])).toEqual([[8, "42m"], [94, undefined], [40.499, "20h"]]);
    const chip = renderToStaticMarkup(createElement(QuotaChip, { remaining: 40.499, hint: choices[2]!.resetHint }));
    expect(chip).toContain("width:40.499%");
    expect(chip).toContain("40% left");
    expect(chip).toContain("· 20h");
    expect(formatUsagePercent(40.501)).toBe("41%");
  });

  it.each([[15, 50, false], [14.999, 50, true], [0, 49.999, false], [8, 94, true]] as const)(
    "uses raw thresholds for %s left and %s alternative", (left, alt, show) => {
      const choices = quotas([provider("claude", left), provider("codex", alt)]);
      expect(launcherAlternative(choices[0], choices)?.kind).toBe(show ? "codex" : undefined);
    },
  );

  it("requires a fresh available alternative on the current machine", () => {
    for (const extra of [{ hostId: "h2" }, { status: "error" as const }, { stale: true }, { checkedAt: at(-1500) },
      { windows: [windowOf(100)] }, { windows: [windowOf(92, -3)] }]) {
      const choices = quotas([low, { ...high, ...extra }]);
      expect(launcherAlternative(choices[0], choices)).toBeUndefined();
    }
    expect(quotas([low, high], {}, ["claude"])).toHaveLength(1);
    expect(quotas([])).toEqual([]);
    const choices = quotas([low, high, provider("agy", 70)]);
    expect(launcherAlternative(choices[0], choices)?.kind).toBe("codex");
    expect(launcherAlternative(undefined, choices)).toBeUndefined();
  });

  it("respects hidden accounts, disabled providers, duplicate readings and configured profile labels", () => {
    const work = provider("claude", 82, { id: "p", profileKey: "work" });
    const choices = launcherQuotas(
      { providers: [low, { ...low, id: "duplicate" }, work, high, provider("agy", 60)], checkedAt: at(0) },
      { ...prefs, hiddenAccountIds: ["codex"], enabledProviders: { ...prefs.enabledProviders, agy: false },
        extraProfiles: [{ id: "work", provider: "claude", label: "Work", configDir: "~/agent-profiles/work" }] },
      "h1", ["claude", "codex", "agy"], {}, now,
    );
    expect(choices).toHaveLength(1);
    expect(choices[0]!.profiles).toHaveLength(2);
    expect(choices[0]!.profile.label).toBe("Work");
  });

  it("keeps the profile pill hidden for one profile and selects the greatest minimum in Auto", () => {
    const pill = (quota: ReturnType<typeof quotas>[number]) =>
      renderToStaticMarkup(createElement(LauncherProfile, { quota, disabled: false, nowMs: now, onPick: () => undefined }));
    expect(pill(quotas([low, { ...low, hostId: "h2" }])[0]!)).toBe("");
    const work = provider("claude", 88, { id: "work", profileKey: "work", label: "Work" });
    const personal = provider("claude", 98, { id: "personal", profileKey: "other", windows: [windowOf(98, 50), windowOf(5, 60)] });
    const choices = quotas([low, work, personal, high]);
    expect(choices[0]?.profile).toBe(work);
    expect(pill(choices[0]!)).toContain("Auto · Work, 88% left");
    expect(launcherAlternative(choices[0], choices)).toBeUndefined();
    const allLow = quotas([low, personal, high]);
    expect(launcherAlternative(allLow[0], allLow)).toBeUndefined();
    const manual = quotas([low, work, high], { claude: low.id });
    expect(launcherAlternative(manual[0], manual)?.kind).toBe("codex");
  });
});

it("keeps the existing literal sidebar and popup colors in sync with Halo", () => {
  const css = readFileSync(new URL("../src/renderer/styles/tokens.css", import.meta.url), "utf8");
  const values = new Map(Array.from(css.matchAll(/--([\w-]+): ([^;]+);/g), match => [match[1], match[2]]));
  for (const [legacy, halo] of Object.entries({
    "bg-main": "s0", "bg-side": "s0", "bg-raise-2": "s4", "bg-raise-3": "s5",
    "line-edge": "edge", "sel-card": "edge", "ink": "ink-1", "ink-head": "ink-reply",
  })) {
    expect(values.get(legacy)).toBeDefined();
    expect(values.get(legacy)).toBe(values.get(halo));
  }
  expect(values.get("input")).toBe("var(--ny)");
  expect(values.get("input-text")).toBe("var(--ny)");
});

describe("Usage V3", () => {
  const card = (item: UsageProviderSnapshot, hideEmails = true) => renderToStaticMarkup(createElement(AccountCard, {
    provider: item, indexInProvider: 0, prefs: { ...prefs, hideEmails }, nowMs: now, showHostBadge: true, onRename: () => undefined,
  }));

  it("warns below 10% projected, with no warning at exactly 10%, and distinguishes capping", () => {
    const verdict = (left: number) => quotaVerdict(computeWindowRunway(windowOf(left, 150), now));
    expect(verdict(55)).toEqual({ tone: "healthy", text: "Safe through reset" });
    expect(verdict(52.5)).toEqual({ tone: "warn", text: "~5% left at reset" });
    expect(verdict(50)).toEqual({ tone: "warn", text: "~0% left at reset" });
    expect(verdict(49).tone).toBe("critical");
    expect(card({ ...low, windows: [windowOf(100)] })).toContain("Starts on first use");
    expect(card({ ...low, windows: [windowOf(100)] })).not.toContain("usage-rem-pace");
  });

  it("ranks by cap ETA then remaining, excluding stale, expired and untouched readings", () => {
    const rank = (items: UsageProviderSnapshot[]) => buildRunwayRows(items, prefs, now).sort(compareDeckWindows).filter(isDeckCandidate);
    expect(rank([provider("agy", 22, { windows: [windowOf(22, 270)] }), low])[0]?.provider).toBe("agy");
    expect(rank([high, { ...low, stale: true }, provider("agy", 70), provider("cursor", 0, { windows: [windowOf(0, -1), windowOf(100)] })])
      .map(row => row.provider)).toEqual(["agy", "codex"]);
  });

  it("recomputes all strip cells per machine and fills sparse calendar days", () => {
    const one = { ...low, todayUsd: 3, thirtyDaysUsd: 21, dailyTrend: [
      { date: "2026-12-06", costUsd: 8, tokens: 0 },
      { date: "2026-12-07", costUsd: 4, tokens: 0 },
      { date: "2026-12-13", costUsd: 3, tokens: 0 },
    ] };
    const deck = { checkedAt: at(0), providers: [one, { ...high, hostId: "h2", todayUsd: 50, thirtyDaysUsd: 200 }] };
    const filtered = filterUsageSnapshotByHost(deck, "h1", prefs, now);
    expect(weekSpend(filtered.apiValue!, at(0))).toEqual([4, 0, 0, 0, 0, 0, 3]);
    const html = renderToStaticMarkup(createElement(UsageSummary, {
      summary: filtered.apiValue!, checkedAt: at(0), lead: buildRunwayRows(filtered.providers, prefs, now)[0]!, onSelect: () => undefined,
    }));
    for (const text of ["$3.00", "$7.00", "$21.00", "Claude 5h", "Cap in 22m", "8% left", "Resets in 42m"]) expect(html).toContain(text);
    expect(html).not.toContain("Codex");
    expect(html).not.toContain(filtered.apiValue!.byProvider[0]!.color);
  });

  it("renders one machine badge, a masked email, and a monochrome glyph", () => {
    const item = { ...low, seenOnHosts: ["Mac Studio", "This Mac"], accountEmail: "you@example.com" };
    expect(card(item)).toContain("y•••@example.com");
    expect(card(item)).not.toContain("you@example.com");
    expect(card(item, false)).toContain("you@example.com");
    expect(card(item).match(/2 Macs · deduped/g)).toHaveLength(1);
    expect(card(item)).toContain("ag-claude");
    expect(card(item)).not.toContain("usage-dot");
  });

  it("distinguishes explicit sign-in and metered providers from outages", () => {
    const cursor = provider("cursor", 0, { status: "unavailable", message: "Not signed in", windows: [] });
    const metered = provider("custom", 0, { label: "OpenCode", windows: [], todayUsd: 2.1 });
    expect(quotas([cursor, metered]).map(c => c.state)).toEqual(["pay as you go", "sign in"]);
    expect(card(cursor)).toContain("cursor-agent login");
    expect(card(cursor)).toContain("not read yet");
    expect(card({ ...cursor, message: "Timeout" })).not.toContain("login");
    expect(card(metered)).toContain("Pay as you go · no quota windows");
    expect(card(metered)).toContain("Today $2.10");
  });
});

describe("Account privacy, daily spend and quota ranking", () => {
  it("keeps masked nicknames out of drafts and skips saving unchanged names", () => {
    const maskedState = initAccountRenameEditor("Work user@example.org", "Claude", true);
    expect(maskedState).toEqual({
      initialDraft: "",
      placeholder: "Work hidden",
      masked: true,
      hasExistingNickname: true,
    });
    // Untouched blur or Enter must never overwrite the real nickname with "Work hidden".
    expect(resolveAccountRenameCommit(maskedState, maskedState.initialDraft, false)).toEqual({ commit: false });
    // Typing and clearing back to blank in masked replacement mode does not silently wipe.
    expect(resolveAccountRenameCommit(maskedState, "   ", true)).toEqual({ commit: false });
    // Deliberate replacement commits the new value.
    expect(resolveAccountRenameCommit(maskedState, "  Primary Seat  ", true)).toEqual({
      commit: true,
      nextName: "Primary Seat",
    });

    // Unmasked editing pre-fills the real value, skips untouched/unchanged commits, and supports explicit clear.
    const visibleState = initAccountRenameEditor("Work user@example.org", "Claude", false);
    expect(visibleState).toEqual({
      initialDraft: "Work user@example.org",
      placeholder: "Claude",
      masked: false,
      hasExistingNickname: true,
    });
    expect(resolveAccountRenameCommit(visibleState, visibleState.initialDraft, false)).toEqual({ commit: false });
    expect(resolveAccountRenameCommit(visibleState, "Work user@example.org", true)).toEqual({ commit: false });
    expect(resolveAccountRenameCommit(visibleState, "", true)).toEqual({ commit: true, nextName: "" });
    expect(resolveAccountRenameCommit(visibleState, "Ops Seat", true)).toEqual({ commit: true, nextName: "Ops Seat" });

    // Accounts without an existing nickname start blank and skip untouched blur.
    const emptyState = initAccountRenameEditor(undefined, "Claude", true);
    expect(emptyState.initialDraft).toBe("");
    expect(resolveAccountRenameCommit(emptyState, "", false)).toEqual({ commit: false });
    expect(resolveAccountRenameCommit(emptyState, "   ", true)).toEqual({ commit: false });
    expect(resolveAccountRenameCommit(emptyState, "Work", true)).toEqual({ commit: true, nextName: "Work" });
  });

  it("hides host suffixes and numbers accounts with matching masked names", () => {
    const claudeA = provider("claude", 80, {
      id: "h1:claude:a",
      hostId: "h1",
      hostLabel: "Mac user@example.org",
      profileKey: "a",
    });
    const claudeB = provider("claude", 40, {
      id: "h2:claude:b",
      hostId: "h2",
      hostLabel: "Studio",
      profileKey: "b",
    });
    const hidePrefs = {
      ...prefs,
      hideEmails: true,
      accountNicknames: { "h1:claude:a": "Work", "h2:claude:b": "Work" },
    };

    const pools = buildProviderPools([claudeA, claudeB], hidePrefs, now);
    expect(pools).toHaveLength(1);
    const pool = pools[0]!;
    expect(pool.segments.map((s) => s.label)).toEqual(["Work (Mac hidden)", "Work (Studio)"]);
    expect(pool.nextAccountLabel).toBe("Work (Mac hidden)");

    const html = renderToStaticMarkup(createElement(PoolBand, { pool }));
    expect(html).toContain("Work (Mac hidden)");
    expect(html).toContain('title="Work (Mac hidden): 80% left"');
    expect(html).toContain('title="Work (Mac hidden)"');
    expect(html).toContain("<em>Next</em> Work (Mac hidden)");
    expect(html).not.toContain("user@example.org");

    // When two distinct host emails mask to the same suffix, append neutral ordinals.
    const claudeC = provider("claude", 60, {
      id: "h3:claude:c",
      hostId: "h3",
      hostLabel: "Mac other@example.org",
      profileKey: "c",
    });
    const collidedPool = buildProviderPools(
      [claudeA, claudeC],
      { ...hidePrefs, accountNicknames: { "h1:claude:a": "Work", "h3:claude:c": "Work" } },
      now,
    )[0]!;
    expect(collidedPool.segments.map((s) => s.label)).toEqual(["Work (Mac hidden) #1", "Work (Mac hidden) #2"]);
    expect(collidedPool.nextAccountLabel).toBe("Work (Mac hidden) #1");
    const collidedHtml = renderToStaticMarkup(createElement(PoolBand, { pool: collidedPool }));
    expect(collidedHtml).not.toContain("user@example.org");
    expect(collidedHtml).not.toContain("other@example.org");
  });

  it("masks feed labels and groups in Usage and New agent without changing their IDs", () => {
    const feedJson = JSON.stringify({
      schemaVersion: 1,
      checkedAt: at(0),
      providers: [
        {
          id: "feed:claude:seat",
          provider: "claude",
          label: "Claude",
          hostId: "h1",
          hostLabel: "Mac Studio",
          status: "ok",
          windows: [
            {
              id: "win-5h-seat",
              label: "seat@example.org",
              windowKind: "5h",
              remainingPercent: 3,
              usedPercent: 97,
              resetsAt: at(42),
            },
            {
              id: "win-wk-group",
              label: "Weekly",
              group: "team@example.org",
              windowKind: "weekly",
              remainingPercent: 55,
              usedPercent: 45,
              resetsAt: at(1440),
            },
          ],
        },
      ],
    });
    const parsed = parseUsageFeedJson(feedJson, at(0));
    expect(parsed).toHaveLength(1);
    const feedClaude = parsed[0]!;
    // Underlying window IDs and raw fields remain intact for bucket matching.
    expect(feedClaude.windows[0]!.id).toBe("win-5h-seat");
    expect(feedClaude.windows[1]!.id).toBe("win-wk-group");
    expect(feedClaude.windows[1]!.group).toBe("team@example.org");

    expect(windowDisplayName(feedClaude.windows[0]!, true)).toBe("hidden");
    expect(formatCardWindowLabel(feedClaude.windows[0]!, true)).toBe("hidden");
    expect(windowDisplayName(feedClaude.windows[1]!, true)).toBe("hidden Weekly");
    expect(formatCardWindowLabel(feedClaude.windows[1]!, true)).toBe("hidden Weekly");
    expect(formatCardWindowLabel(feedClaude.windows[0]!, false)).toBe("seat@example.org");

    const hidePrefs = { ...prefs, hideEmails: true };
    const cardHtml = renderToStaticMarkup(createElement(AccountCard, {
      provider: feedClaude,
      indexInProvider: 0,
      prefs: hidePrefs,
      nowMs: now,
      showHostBadge: true,
      onRename: () => undefined,
    }));
    expect(cardHtml).not.toContain("seat@example.org");
    expect(cardHtml).not.toContain("team@example.org");
    expect(cardHtml).toContain("hidden");

    const rows = buildRunwayRows([feedClaude, high], hidePrefs, now).sort(compareDeckWindows);
    const lead = rows.find(isDeckCandidate)!;
    expect(lead.windowName).toBe("hidden");
    const summaryHtml = renderToStaticMarkup(createElement(UsageSummary, {
      summary: filterUsageSnapshotByHost({ checkedAt: at(0), providers: [feedClaude, high] }, "h1", hidePrefs, now).apiValue!,
      checkedAt: at(0),
      lead,
      hideEmails: true,
      onSelect: () => undefined,
    }));
    expect(summaryHtml).not.toContain("seat@example.org");
    expect(summaryHtml).toContain("Claude hidden");

    const chartHtml = renderToStaticMarkup(createElement(UsageRunwayChart, { row: lead, nowMs: now, hideEmails: true }));
    expect(chartHtml).not.toContain("seat@example.org");
    expect(chartHtml).toContain('aria-label="hidden:');

    const groupRow = rows.find((r) => r.window.id === "win-wk-group")!;
    const groupChartHtml = renderToStaticMarkup(createElement(UsageRunwayChart, { row: groupRow, nowMs: now, hideEmails: true }));
    expect(groupChartHtml).not.toContain("team@example.org");
    expect(groupChartHtml).toContain("hidden Weekly");

    const launcher = launcherQuotas({ checkedAt: at(0), providers: [feedClaude, high] }, hidePrefs, "h1", ["claude", "codex"], {}, now);
    expect(launcher[0]!.windowLabel).toBe("hidden");
    expect(launcher[0]!.windowLabel).not.toContain("seat@example.org");
  });

  it("hides saved feed URLs and masks feed errors when emails are hidden", () => {
    const savedUrl = "https://example.org/usage/user@example.org";
    const hiddenState = resolveFeedUrlInputState(savedUrl, "", true);
    expect(hiddenState.hiddenSaved).toBe(true);
    expect(hiddenState.canSave).toBe(false);
    expect(hiddenState.placeholder).not.toContain("user@example.org");
    expect(hiddenState.placeholder).not.toContain("example.org");

    // Pressing Enter on the blank replacement input while hidden preserves the saved URL.
    expect(shouldSkipFeedSave(savedUrl, "", true)).toBe(true);
    expect(shouldSkipFeedSave(savedUrl, "   ", true)).toBe(true);
    // Explicit clear (null) and deliberate replacement are allowed.
    expect(shouldSkipFeedSave(savedUrl, null, true)).toBe(false);
    expect(shouldSkipFeedSave(savedUrl, "https://other.local/feed.json", true)).toBe(false);

    const replaceState = resolveFeedUrlInputState(savedUrl, "https://other.local/feed.json", true);
    expect(replaceState.canSave).toBe(true);

    const visibleState = resolveFeedUrlInputState(savedUrl, savedUrl, false);
    expect(visibleState.hiddenSaved).toBe(false);
    expect(visibleState.canSave).toBe(false);
    expect(resolveFeedUrlInputState(savedUrl, "", false).canSave).toBe(true);

    expect(formatSafeUsageText("Cannot save user@example.org", true)).toBe("Cannot save hidden");
    expect(formatSafeUsageText("Cannot save user@example.org", false)).toBe("Cannot save user@example.org");
  });

  it("counts each remote day once across time zones, including days with zero spend", () => {
    // Exact review scenario: UTC host on Dec 12 with $10 dated Dec 12, todayUsd 10, yesterdayUsd 0, viewed at 2026-12-12T21:00:00Z.
    const dubaiCheckedAt = "2026-12-12T21:00:00Z";
    const utcHost = provider("claude", 70, {
      id: "utc:claude",
      hostId: "utc",
      hostLabel: "UTC Box",
      checkedAt: dubaiCheckedAt,
      todayUsd: 10,
      yesterdayUsd: 0,
      thirtyDaysUsd: 10,
      dailyTrend: [{ date: "2026-12-12", costUsd: 10, tokens: 0 }],
    });
    const utcFiltered = filterUsageSnapshotByHost({ checkedAt: dubaiCheckedAt, providers: [utcHost] }, "utc", prefs, Date.parse(dubaiCheckedAt));
    const utcWeek = weekSpend(utcFiltered.apiValue!, dubaiCheckedAt);
    expect(utcWeek.reduce((sum, day) => sum + day, 0)).toBe(10);
    if (new Date(dubaiCheckedAt).getDate() === 13) {
      expect(utcWeek).toEqual([0, 0, 0, 0, 0, 10, 0]);
    }

    // Direction 1 (host 1 calendar day behind viewer's local Dec 13): Dec 12 dated $10 with todayUsd 10, yesterdayUsd 0.
    const behindHost = provider("claude", 70, {
      id: "behind:claude",
      hostId: "behind",
      todayUsd: 10,
      yesterdayUsd: 0,
      thirtyDaysUsd: 10,
      dailyTrend: [{ date: "2026-12-12", costUsd: 10, tokens: 0 }],
    });
    const behindSummary = filterUsageSnapshotByHost({ checkedAt: at(0), providers: [behindHost] }, "behind", prefs, now).apiValue!;
    expect(weekSpend(behindSummary, at(0))).toEqual([0, 0, 0, 0, 0, 10, 0]);

    // Direction 2 (host 1 calendar day ahead of viewer's local Dec 13): Dec 14 dated $10, plus optional Dec 13 $7.
    const aheadHost = provider("claude", 70, {
      id: "ahead:claude",
      hostId: "ahead",
      todayUsd: 10,
      yesterdayUsd: 7,
      thirtyDaysUsd: 17,
      dailyTrend: [
        { date: "2026-12-13", costUsd: 7, tokens: 0 },
        { date: "2026-12-14", costUsd: 10, tokens: 0 },
      ],
    });
    const aheadSummary = filterUsageSnapshotByHost({ checkedAt: at(0), providers: [aheadHost] }, "ahead", prefs, now).apiValue!;
    expect(weekSpend(aheadSummary, at(0))).toEqual([0, 0, 0, 0, 0, 7, 10]);

    // Explicit zero: dated today=0 with yesterday=10, and undated today=0/yesterday=0.
    const explicitZeroDated = provider("codex", 80, {
      id: "z1:codex",
      hostId: "z1",
      todayUsd: 0,
      yesterdayUsd: 10,
      thirtyDaysUsd: 10,
      dailyTrend: [
        { date: "2026-12-12", costUsd: 10, tokens: 0 },
        { date: "2026-12-13", costUsd: 0, tokens: 0 },
      ],
    });
    const zDatedSummary = filterUsageSnapshotByHost({ checkedAt: at(0), providers: [explicitZeroDated] }, "z1", prefs, now).apiValue!;
    expect(weekSpend(zDatedSummary, at(0))).toEqual([0, 0, 0, 0, 0, 10, 0]);

    const explicitZeroUndated = provider("codex", 80, {
      id: "z2:codex",
      hostId: "z2",
      todayUsd: 0,
      yesterdayUsd: 0,
      thirtyDaysUsd: 25,
    });
    const zUndatedSummary = filterUsageSnapshotByHost({ checkedAt: at(0), providers: [explicitZeroUndated] }, "z2", prefs, now).apiValue!;
    expect(weekSpend(zUndatedSummary, at(0))).toEqual([0, 0, 0, 0, 0, 0, 0]);

    // Mixed hosts: one dated host (Dec 12 = $10) + one undated host (today = $4, yesterday = $2).
    const undatedHost = provider("codex", 90, {
      id: "undated:codex",
      hostId: "undated",
      todayUsd: 4,
      yesterdayUsd: 2,
      thirtyDaysUsd: 20,
    });
    const mixedSummary = filterUsageSnapshotByHost({ checkedAt: at(0), providers: [behindHost, undatedHost] }, null, prefs, now).apiValue!;
    expect(weekSpend(mixedSummary, at(0))).toEqual([0, 0, 0, 0, 0, 12, 4]);

    // Same account deduplicated across one dated host and one undated host keeps both once.
    const sharedDated = { ...behindHost, accountEmail: "shared@example.org" };
    const sharedUndated = {
      ...behindHost,
      id: "undated:claude",
      hostId: "undated",
      hostLabel: "Undated Box",
      accountEmail: "shared@example.org",
      todayUsd: 4,
      yesterdayUsd: 2,
      thirtyDaysUsd: 20,
      dailyTrend: undefined,
    };
    const dedupMixed = filterUsageSnapshotByHost({ checkedAt: at(0), providers: [sharedDated, sharedUndated] }, null, prefs, now).apiValue!;
    expect(weekSpend(dedupMixed, at(0))).toEqual([0, 0, 0, 0, 0, 12, 4]);
  });

  it("keeps failed and expired readings visible but excludes them from Runs out first", () => {
    const errorClaude = provider("claude", 3, {
      id: "h1:claude:err",
      status: "error",
      message: "Quota probe failed",
      windows: [windowOf(3, 42)],
    });
    const agedWeekly = provider("agy", 1, {
      id: "h1:agy:aged",
      checkedAt: at(-26 * 60),
      dataUpdatedAt: at(-26 * 60),
      windows: [{ ...windowOf(1, 72 * 60), id: "wk", label: "Weekly", windowKind: "weekly" }],
    });

    const filtered = filterUsageSnapshotByHost({ checkedAt: at(0), providers: [errorClaude, agedWeekly, high] }, "h1", prefs, now);
    // Error and aged cards stay visible in the grid for diagnosis.
    expect(filtered.providers.map((p) => p.id)).toEqual(["h1:claude:err", "h1:agy:aged", "codex"]);
    const errCardHtml = renderToStaticMarkup(createElement(AccountCard, {
      provider: errorClaude,
      indexInProvider: 0,
      prefs,
      nowMs: now,
      showHostBadge: true,
      onRename: () => undefined,
    }));
    expect(errCardHtml).toContain("Error");

    // Healthy fresh Codex wins Runs out first.
    const ranked = buildRunwayRows(filtered.providers, prefs, now).sort(compareDeckWindows);
    const lead = ranked.find(isDeckCandidate) ?? null;
    expect(lead?.provider).toBe("codex");

    // All-invalid set yields null lead and renders "No active windows".
    const invalidRows = buildRunwayRows([errorClaude, agedWeekly], prefs, now).sort(compareDeckWindows);
    const noLead = invalidRows.find(isDeckCandidate) ?? null;
    expect(noLead).toBeNull();
    const emptyLeadHtml = renderToStaticMarkup(createElement(UsageSummary, {
      summary: filterUsageSnapshotByHost({ checkedAt: at(0), providers: [errorClaude, agedWeekly] }, "h1", prefs, now).apiValue!,
      checkedAt: at(0),
      lead: noLead,
      onSelect: () => undefined,
    }));
    expect(emptyLeadHtml).toContain("No active windows");
  });

  it("scopes New agent v3 styles away from NewWorkspaceDialog", () => {
    const css = readFileSync(new URL("../src/renderer/styles/usage.css", import.meta.url), "utf8");
    expect(css).toContain(".dlg.na.na-v3");
    expect(css).not.toMatch(/^\.dlg\.na\s*\{/m);
    const html = renderToStaticMarkup(createElement(NewAgentDialog, {
      places: [{ hostId: "h1", hostName: "Mac Studio", local: true, workspaceId: "w1", workspace: "app", folder: "/tmp/app", suggestions: [] }],
      wanted: { hostId: "h1", workspaceId: "w1" },
      storage: null,
      start: async () => { throw new Error("unused"); },
      onStarted: () => undefined,
      onClose: () => undefined,
    }));
    expect(html).toContain('class="dlg na na-v3"');
  });
});
