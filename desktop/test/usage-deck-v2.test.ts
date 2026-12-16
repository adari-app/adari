import { execFileSync } from "node:child_process";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";

import { afterEach, describe, expect, it, vi } from "vitest";

import type { HostView } from "../src/shared/ipc-contract";
import type { RemoteCommand, RemoteCommandOutput, RemoteCommandRunner } from "../src/shared/remote-command";
import {
  assembleHostProvidersFromProbe,
  buildApiValueSummary,
  buildProviderPools,
  buildUsageProbeScript,
  computeWindowElapsedFraction,
  computeWindowRunway,
  defaultUsageDeckPrefs,
  enrichWindowPace,
  filterUsageSnapshotByHost,
  filterVisibleProviders,
  findCredentialKeys,
  formatUpdatedAndNext,
  isPositiveDetailRow,
  isSafeCustomCommand,
  isSafeProfileDir,
  normalizeUsageDeckPrefs,
  parseClaudeHeadlessUsage,
  parseCodexAppServerRateLimits,
  parseCodexRateLimitsJsonl,
  parseRemoteSpendJson,
  parseUsageFeedJson,
  parseUsageProbeOutput,
  pruneEmptyDefaultProviders,
  REMOTE_SPEND_NODE_SCRIPT,
  resolveAccountDisplay,
  resolveDetailRows,
  stripCredentialKeys,
  tightestUsageSummary,
  usageCacheTtlMsForPrefs,
  usageProbeMarkers,
  type UsageProviderSnapshot,
  type UsageWindow,
} from "../src/shared/usage-quota";
import type { HerdrHostBackend } from "../src/main/herdr/backend";
import {
  fileUsageSettings,
  fsCodexExtraProfileReader,
  memoryUsageSettings,
  spawnClaudeHeadlessProber,
  spawnCodexLiveProber,
  UsageService,
  type ClaudeHeadlessProber,
  type CodexLiveProber,
  type UsageHostSource,
  type UsageHttpFetcher,
} from "../src/main/usage-service";
import { decodeAgyGenMetadata, estimateTokenUsageCostUsd, UsageSpendScanner } from "../src/main/usage-spend";

const encoder = new TextEncoder();
const tempDirs: string[] = [];

function makeTempDir(prefix: string): string {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), prefix));
  tempDirs.push(dir);
  return dir;
}

afterEach(() => {
  vi.useRealTimers();
  while (tempDirs.length > 0) {
    const dir = tempDirs.pop()!;
    try {
      fs.rmSync(dir, { recursive: true, force: true });
    } catch {
      // Ignore temp cleanup failure.
    }
  }
});

function makeFramedProbeOutput(token: string, agyBody: string): Uint8Array {
  const m = usageProbeMarkers(token);
  return encoder.encode(
    ["", m.begin, `${m.agyMode} json`, `${m.agyExit} 0`, agyBody, m.versions, "agy=1.5.22", m.end, ""].join("\n"),
  );
}

function makeHostView(id: string, name: string, state: "connected" | "offline" = "connected"): HostView {
  return {
    id,
    name,
    kind: id === "this-mac" ? "local" : "ssh",
    address: id === "this-mac" ? "local" : `user@${id}:22`,
    platform: "macOS",
    state,
    error: null,
    fetchedAtMs: 1_000,
    connection: 1,
    topology: { version: "0.9.5", protocolVersion: 22, workspaces: [], tabs: [], panes: [], agents: [] },
  };
}

function makeBackend(runner: RemoteCommandRunner): HerdrHostBackend {
  return {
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
}

describe("Usage Deck v2 shared models, privacy, credentials, pace, and pools", () => {
  it("strips credential-looking keys recursively while keeping token counters and capability booleans", () => {
    const dirty = {
      cards: [
        {
          key: "claude:1",
          provider: "claude",
          title: "Claude",
          accessToken: "sk-ant-secret-value",
          auth: {
            refresh_token: "rt-123",
            cookie: "session=abc",
            apiKey: false,
            state: "ok",
          },
          spend: {
            last30: { costUSD: 42.5, totalTokens: 1_500_000, inputTokens: 800_000 },
          },
          windows: [{ id: "session", label: "Session", percentLeft: 80, windowMinutes: 300 }],
        },
      ],
      token: "should-strip",
      nested: { authorization: "Bearer xyz", password: "pw" },
    };

    const found = findCredentialKeys(dirty);
    expect(found).toContain("$.token");
    expect(found).toContain("$.cards[0].accessToken");
    expect(found).toContain("$.cards[0].auth.refresh_token");
    expect(found).toContain("$.cards[0].auth.cookie");
    expect(found).toContain("$.nested.authorization");
    expect(found).toContain("$.nested.password");
    // Boolean apiKey: false and numeric totalTokens / inputTokens must not be flagged.
    expect(found.some((p) => p.includes("totalTokens") || p.includes("inputTokens") || p.includes("apiKey"))).toBe(false);

    const cleaned = stripCredentialKeys(dirty) as Record<string, unknown>;
    expect(findCredentialKeys(cleaned)).toEqual([]);
    expect((cleaned.cards as Record<string, unknown>[])[0]!["spend"]).toEqual({
      last30: { costUSD: 42.5, totalTokens: 1_500_000, inputTokens: 800_000 },
    });
  });

  it("parses UsageDeck /api/snapshot payloads, strips OpenRouter cards, and preserves spend + extras", () => {
    const checkedAt = "2026-12-07T12:00:00.000Z";
    const payload = JSON.stringify({
      schemaVersion: 1,
      generatedAt: checkedAt,
      cards: [
        {
          key: "claude:seat-a",
          provider: "claude",
          title: "Claude",
          label: "alice@example.com",
          plan: "Max 20x",
          state: "live",
          accessToken: "leaked-should-never-survive",
          windows: [
            {
              id: "session",
              label: "Session",
              percentUsed: 20,
              percentLeft: 80,
              windowMinutes: 300,
              resetsAt: "2026-12-07T15:00:00.000Z",
              projectedLeftAtReset: 52,
            },
            {
              id: "weekly",
              label: "Weekly",
              percentUsed: 60,
              percentLeft: 40,
              windowMinutes: 10080,
              resetsAt: "2026-12-10T12:00:00.000Z",
              runsOutAt: "2026-12-09T10:00:00.000Z",
            },
          ],
          spend: {
            today: { costUSD: 14.25, tokens: 200_000 },
            yesterday: { costUSD: 28.5, tokens: 450_000 },
            last30: { costUSD: 612.4, tokens: 9_800_000 },
          },
          extraUsage: { label: "Extra Usage", text: "Disabled" },
          resets: { availableCount: 2 },
        },
        {
          key: "openrouter",
          provider: "openrouter",
          title: "OpenRouter",
          state: "live",
          windows: [],
        },
        {
          key: "antigravity",
          provider: "antigravity",
          title: "Antigravity",
          state: "local",
          windows: [],
          spend: {
            today: { costUSD: 5.0, tokens: 120_000 },
            yesterday: { costUSD: 8.0, tokens: 210_000 },
            last30: { costUSD: 140.0, tokens: 3_100_000 },
          },
        },
      ],
    });

    const parsed = parseUsageFeedJson(payload, checkedAt);
    expect(parsed).toHaveLength(2);
    expect(parsed.some((p) => p.label === "OpenRouter")).toBe(false);

    const claude = parsed[0]!;
    expect(claude.provider).toBe("claude");
    expect(claude.planLabel).toBe("Max 20x");
    expect(claude.todayUsd).toBe(14.25);
    expect(claude.yesterdayUsd).toBe(28.5);
    expect(claude.thirtyDaysUsd).toBe(612.4);
    expect(claude.tokens30d).toBe(9_800_000);
    expect(claude.extraUsageLabel).toBe("Extra Usage: Disabled");
    expect(claude.resetCreditsCount).toBe(2);
    expect(claude.windows[0]!.paceStatus).toBe("reset_before_cap");
    expect(claude.windows[0]!.paceLabel).toBe("~52% left at reset");
    expect(claude.windows[1]!.paceStatus).toBe("cap_before_reset");
    expect(claude.windows[1]!.paceLabel).toBe("Limit in 1d 22h");

    const agy = parsed[1]!;
    expect(agy.provider).toBe("agy");
    expect(agy.windows).toHaveLength(0);
    expect(agy.thirtyDaysUsd).toBe(140);
  });

  it("masks emails, domains, and home paths when hideEmails is enabled while preserving custom nicknames and plan badges", () => {
    const snap: UsageProviderSnapshot = {
      id: "feed:claude:seat-a",
      provider: "claude",
      label: "alice@company.example.com",
      account: "alice@company.example.com",
      planLabel: "Max 20x",
      checkedAt: "2026-12-07T12:00:00.000Z",
      status: "ok",
      windows: [],
    };

    const unmasked = resolveAccountDisplay(snap, 0, { hideEmails: false, accountNicknames: {} });
    expect(unmasked.title).toBe("alice@company.example.com");
    expect(unmasked.planLabel).toBe("Max 20x");

    const maskedDefault = resolveAccountDisplay(snap, 0, { hideEmails: true, accountNicknames: {} });
    expect(maskedDefault.title).toBe("Claude Account 1");
    expect(maskedDefault.subtitle).toBeUndefined();
    expect(maskedDefault.planLabel).toBe("Max 20x");

    const maskedWithNickname = resolveAccountDisplay(snap, 0, {
      hideEmails: true,
      accountNicknames: { "feed:claude:seat-a": "Primary Builder" },
    });
    expect(maskedWithNickname.title).toBe("Primary Builder");
    expect(maskedWithNickname.subtitle).toBeUndefined();

    // A nickname containing an email is also masked in hideEmails mode.
    const maskedEmailNickname = resolveAccountDisplay(snap, 1, {
      hideEmails: true,
      accountNicknames: { "feed:claude:seat-a": "bob@secret.io" },
    });
    expect(maskedEmailNickname.title).toBe("Claude Account 2");
  });

  it("computes the runway from recency-weighted readings, falls back to the window average, and keeps elapsedFraction", () => {
    const nowMs = Date.parse("2026-12-07T12:00:00.000Z");
    const resetIso = "2026-12-10T12:00:00.000Z"; // 3 days left of a 7-day window (4 days elapsed = 57.1%)

    const win: UsageWindow = {
      id: "wk",
      label: "Weekly",
      windowKind: "weekly",
      remainingPercent: 40,
      usedPercent: 60,
      resetsAt: resetIso,
      windowMinutes: 7 * 24 * 60,
    };

    const elapsed = computeWindowElapsedFraction(win, nowMs);
    expect(elapsed).toBeCloseTo(4 / 7, 2);

    // Accelerating recent burn: caps before the reset.
    const fastHistory = [
      { capturedAt: "2026-12-06T12:00:00.000Z", resetsAt: resetIso, usedPercent: 20 },
      { capturedAt: "2026-12-07T00:00:00.000Z", resetsAt: resetIso, usedPercent: 35 },
      { capturedAt: "2026-12-07T12:00:00.000Z", resetsAt: resetIso, usedPercent: 60 },
    ];
    const fast = enrichWindowPace(win, fastHistory, nowMs);
    const fastRunway = computeWindowRunway(fast, nowMs);
    expect(fastRunway.status).toBe("cap_before_reset");
    expect(fastRunway.burnSource).toBe("history");
    expect(fastRunway.headline).toMatch(/^Cap in /);
    expect(fast.paceStatus).toBe("cap_before_reset");
    expect(fast.paceLabel).toMatch(/^Cap in /);
    expect(fast.elapsedFraction).toBeCloseTo(4 / 7, 2);
    expect(fast.history).toHaveLength(3);

    // Slow burn: safe through the reset, with the share left at the reset.
    const slowWin: UsageWindow = { ...win, remainingPercent: 85, usedPercent: 15 };
    const slowHistory = [
      { capturedAt: "2026-12-05T12:00:00.000Z", resetsAt: resetIso, usedPercent: 5 },
      { capturedAt: "2026-12-06T12:00:00.000Z", resetsAt: resetIso, usedPercent: 10 },
      { capturedAt: "2026-12-07T12:00:00.000Z", resetsAt: resetIso, usedPercent: 15 },
    ];
    const slow = enrichWindowPace(slowWin, slowHistory, nowMs);
    expect(slow.paceStatus).toBe("reset_before_cap");
    expect(slow.paceLabel).toBe("~70% left at reset");
    expect(computeWindowRunway(slow, nowMs).headline).toBe("Safe through reset");

    // No readings: the window average since it opened.
    const average = computeWindowRunway(slowWin, nowMs);
    expect(average.burnSource).toBe("average");
    expect(enrichWindowPace(slowWin, [], nowMs).paceLabel).toBe("~74% left at reset");
  });

  it("builds dynamic multi-account pools and API value summary respecting visibility and hideEmails", () => {
    const providers: UsageProviderSnapshot[] = [
      {
        id: "claude:1",
        provider: "claude",
        label: "Claude",
        account: "seat1@example.com",
        checkedAt: "2026-12-07T12:00:00.000Z",
        status: "ok",
        todayUsd: 10,
        yesterdayUsd: 20,
        thirtyDaysUsd: 300,
        tokens30d: 4_000_000,
        windows: [{ id: "5h", label: "Session", windowKind: "5h", remainingPercent: 95, usedPercent: 5 }],
      },
      {
        id: "claude:2",
        provider: "claude",
        label: "Claude",
        account: "seat2@example.com",
        checkedAt: "2026-12-07T12:00:00.000Z",
        status: "ok",
        todayUsd: 5,
        yesterdayUsd: 15,
        thirtyDaysUsd: 200,
        tokens30d: 2_500_000,
        windows: [{ id: "5h", label: "Session", windowKind: "5h", remainingPercent: 80, usedPercent: 20 }],
      },
      {
        id: "codex:1",
        provider: "codex",
        label: "Codex",
        checkedAt: "2026-12-07T12:00:00.000Z",
        status: "ok",
        todayUsd: 4,
        yesterdayUsd: 6,
        thirtyDaysUsd: 90,
        tokens30d: 1_200_000,
        windows: [{ id: "5h", label: "Five Hour", windowKind: "5h", remainingPercent: 70, usedPercent: 30 }],
      },
    ];

    const pools = buildProviderPools(providers, { hideEmails: true, accountNicknames: {} });
    // Only Claude has >= 2 accounts; Codex does not produce a pool card.
    expect(pools).toHaveLength(1);
    expect(pools[0]!.provider).toBe("claude");
    expect(pools[0]!.accountCount).toBe(2);
    expect(pools[0]!.totalRemainingPercent).toBe(175);
    expect(pools[0]!.maxPercent).toBe(200);
    expect(pools[0]!.averageRemainingPercent).toBe(88);
    expect(pools[0]!.nextAccountLabel).toBe("Claude Account 1");
    expect(pools[0]!.segments.map((s) => s.label)).toEqual(["Claude Account 1", "Claude Account 2"]);

    const summary = buildApiValueSummary(providers);
    expect(summary.total30dUsd).toBe(590);
    expect(summary.todayUsd).toBe(19);
    expect(summary.yesterdayUsd).toBe(41);
    expect(summary.byProvider.map((p) => p.provider)).toEqual(["claude", "codex"]);

    const filtered = filterVisibleProviders(providers, {
      enabledProviders: { ...defaultUsageDeckPrefs().enabledProviders, codex: false },
      hiddenAccountIds: ["claude:2"],
    });
    expect(filtered.map((p) => p.id)).toEqual(["claude:1"]);
  });

  it("parses Claude headless zero-token get_usage control_response payloads", () => {
    const stream = [
      JSON.stringify({ type: "system", subtype: "init" }),
      JSON.stringify({
        type: "control_response",
        response: {
          subtype: "success",
          request_id: "u1",
          response: {
            five_hour: { utilization: 24, resets_at: "2026-12-07T16:00:00Z" },
            seven_day: { utilization: 48, resets_at: "2026-12-12T00:00:00Z" },
            seven_day_opus: { utilization: 12, resets_at: "2026-12-12T00:00:00Z" },
            extra_usage: { is_enabled: false },
            reset_credits: { available_count: 1 },
            plan_label: "Max 20x",
          },
        },
      }),
    ].join("\n");

    const snap = parseClaudeHeadlessUsage(stream, {
      id: "this-mac:claude",
      label: "Claude",
      hostId: "this-mac",
      hostLabel: "This Mac",
      checkedAt: "2026-12-07T12:00:00.000Z",
    });

    expect(snap).not.toBeNull();
    expect(snap!.status).toBe("ok");
    expect(snap!.planLabel).toBe("Max 20x");
    expect(snap!.extraUsageLabel).toBe("Extra Usage: Disabled");
    expect(snap!.resetCreditsCount).toBe(1);
    expect(snap!.windows).toHaveLength(3);
    expect(snap!.windows[0]!.remainingPercent).toBe(76);
    expect(snap!.windows[1]!.remainingPercent).toBe(52);
    expect(snap!.windows[2]!.label).toBe("Opus weekly");
    expect(snap!.windows[2]!.remainingPercent).toBe(88);
  });
});

describe("UsageService v2: Claude opt-in probe, agy-onto-feed merge, spend cache, and 15m auto-refresh", () => {
  it("merges live agy usage --json windows onto a feed's spend-only Antigravity card", async () => {
    const agyJson = JSON.stringify({
      status: "SUCCESS",
      command: {
        name: "usage",
        data: {
          groups: [
            {
              name: "Gemini Models",
              buckets: [
                { id: "g-5h", name: "Five Hour Limit", window: "5h", remaining_fraction: 0.72, reset_time: "2026-12-07T15:00:00Z" },
              ],
            },
          ],
        },
      },
    });

    const runner: RemoteCommandRunner = {
      async run(command: RemoteCommand): Promise<RemoteCommandOutput> {
        if (command.intent.kind !== "usage-probe") throw new Error("unexpected");
        return { bytes: makeFramedProbeOutput(command.intent.token, agyJson), truncated: false };
      },
    };
    const backend = makeBackend(runner);
    const hosts: UsageHostSource = {
      list: () => [makeHostView("this-mac", "This Mac", "connected")],
      backend: () => backend,
    };

    const http: UsageHttpFetcher = {
      async fetchText(): Promise<string> {
        return JSON.stringify({
          schemaVersion: 1,
          generatedAt: "2026-12-07T12:00:00Z",
          cards: [
            {
              key: "antigravity",
              provider: "antigravity",
              title: "Antigravity",
              state: "local",
              windows: [],
              spend: {
                today: { costUSD: 9.5, tokens: 250_000 },
                yesterday: { costUSD: 11.2, tokens: 300_000 },
                last30: { costUSD: 188.4, tokens: 4_500_000 },
              },
            },
          ],
        });
      },
    };

    const service = new UsageService({
      hosts,
      settings: memoryUsageSettings("http://127.0.0.1:8777/api/snapshot"),
      http,
      now: () => Date.parse("2026-12-07T12:00:00Z"),
      token: () => "1234567890abcdef1234",
    });

    const snap = await service.snapshot();
    // Single merged Antigravity card with BOTH live windows and spend!
    const agyCards = snap.providers.filter((p) => p.provider === "agy");
    expect(agyCards).toHaveLength(1);
    expect(agyCards[0]!.windows).toHaveLength(1);
    expect(agyCards[0]!.windows[0]!.remainingPercent).toBe(72);
    expect(agyCards[0]!.todayUsd).toBe(9.5);
    expect(agyCards[0]!.thirtyDaysUsd).toBe(188.4);
    expect(snap.apiValue?.total30dUsd).toBe(188.4);
  });

  it("invokes Claude headless probe strictly when opted in and supports extra CLAUDE_CONFIG_DIR profiles", async () => {
    const calls: (string | undefined)[] = [];
    const claudeProber: ClaudeHeadlessProber = {
      async probe({ configDir }) {
        calls.push(configDir);
        return JSON.stringify({
          type: "control_response",
          response: {
            subtype: "success",
            request_id: "u1",
            response: {
              five_hour: { utilization: configDir ? 10 : 30, resets_at: "2026-12-07T16:00:00Z" },
            },
          },
        });
      },
    };

    const hosts: UsageHostSource = { list: () => [], backend: () => null };
    const service = new UsageService({
      hosts,
      settings: memoryUsageSettings(null, { claudeHeadlessProbe: false }),
      claudeProber,
      now: () => Date.parse("2026-12-07T12:00:00Z"),
    });

    // Default off: zero Claude CLI invocations.
    const first = await service.snapshot();
    expect(calls).toEqual([]);
    expect(first.providers).toHaveLength(0);

    // Enable opt-in probe + add an extra profile -> probes default + extra dir and forms a 2-account Claude Pool!
    service.setPrefs({
      claudeHeadlessProbe: true,
      extraProfiles: [{ id: "seat-2", provider: "claude", label: "Claude Seat 2", configDir: "~/.claude-seat-2" }],
    });
    const second = await service.snapshot({ force: true });
    expect(calls).toEqual([undefined, "~/.claude-seat-2"]);
    expect(second.providers).toHaveLength(2);
    expect(second.pools).toHaveLength(1);
    expect(second.pools![0]!.totalRemainingPercent).toBe(160);
    expect(second.pools![0]!.maxPercent).toBe(200);
  });

  it("scans local JSONL spend incrementally with mtime/size cache, 0600 file mode, and rolling quota history", async () => {
    const tmp = makeTempDir("adari-usage-spend-");
    const claudeDir = path.join(tmp, "claude-projects");
    const codexDir = path.join(tmp, "codex-sessions");
    const grokDir = path.join(tmp, "grok-sessions");
    fs.mkdirSync(claudeDir, { recursive: true });
    fs.mkdirSync(codexDir, { recursive: true });
    fs.mkdirSync(grokDir, { recursive: true });

    const nowMs = Date.parse("2026-12-07T12:00:00.000Z");
    const todayIso = "2026-12-07T10:00:00.000Z";
    const yesterdayIso = "2026-12-06T15:00:00.000Z";

    fs.writeFileSync(
      path.join(claudeDir, "session-1.jsonl"),
      [
        JSON.stringify({
          type: "assistant",
          timestamp: todayIso,
          message: {
            id: "msg-1",
            model: "claude-opus-5-5",
            usage: { input_tokens: 500_000, output_tokens: 100_000, cache_read_input_tokens: 0, cache_creation_input_tokens: 0 },
          },
        }),
        // Duplicate message id must not double count
        JSON.stringify({
          type: "assistant",
          timestamp: todayIso,
          message: {
            id: "msg-1",
            model: "claude-opus-5-5",
            usage: { input_tokens: 500_000, output_tokens: 100_000, cache_read_input_tokens: 0, cache_creation_input_tokens: 0 },
          },
        }),
      ].join("\n") + "\n",
    );

    fs.writeFileSync(
      path.join(codexDir, "rollout-1.jsonl"),
      [
        JSON.stringify({ timestamp: yesterdayIso, type: "session_meta", payload: { type: "session_meta", model: "gpt-5.4-codex" } }),
        JSON.stringify({
          timestamp: yesterdayIso,
          type: "event_msg",
          payload: {
            type: "token_count",
            info: { last_token_usage: { input_tokens: 1_000_000, cached_input_tokens: 500_000, output_tokens: 100_000 } },
          },
        }),
      ].join("\n") + "\n",
    );

    fs.writeFileSync(
      path.join(grokDir, "usage.json"),
      JSON.stringify({
        turns: [{ timestamp: todayIso, costUsdTicks: 25_000_000_000, totalTokens: 50_000 }], // $2.50
      }),
    );

    const cacheFile = path.join(tmp, "usage-history-cache.json");
    const scanner = new UsageSpendScanner({
      cacheFile,
      dirs: {
        claudeDirs: [{ profileKey: "default", dir: claudeDir }],
        codexDirs: [{ profileKey: "default", dir: codexDir }],
        grokDir,
        cursorDir: null,
        agyConversationsDir: null,
      },
    });

    const totals = await scanner.scan({
      enabledProviders: defaultUsageDeckPrefs().enabledProviders,
      nowMs,
    });

    const claudeSpend = totals.find((t) => t.provider === "claude");
    const codexSpend = totals.find((t) => t.provider === "codex");
    const grokSpend = totals.find((t) => t.provider === "grok");

    // claude-opus-5-5: 0.5M * $4 + 0.1M * $20 = $4.00
    expect(claudeSpend?.todayUsd).toBe(4);
    expect(claudeSpend?.thirtyDaysUsd).toBe(4);
    expect(claudeSpend?.tokens30d).toBe(600_000);

    // gpt-5.4-codex: 0.5M uncached * $2.5 + 0.5M cached * $0.25 + 0.1M * $15 = $1.25 + $0.125 + $1.50 = $2.88
    expect(codexSpend?.yesterdayUsd).toBe(2.88);
    expect(codexSpend?.thirtyDaysUsd).toBe(2.88);

    // grok usage.json ticks: 25e9 / 1e10 = $2.50
    expect(grokSpend?.todayUsd).toBe(2.5);

    // Verify 0600 permissions on persisted cache file.
    const stat = fs.statSync(cacheFile);
    expect(stat.mode & 0o777).toBe(0o600);

    // Verify static pricing helper + protobuf decoder handle minimal valid inputs cleanly.
    expect(estimateTokenUsageCostUsd("claude-sonnet-5-5", { inputTokens: 1_000_000, outputTokens: 1_000_000 })).toBe(12);
    expect(decodeAgyGenMetadata(new Uint8Array([0xff, 0xff]))).toBeNull();

    // Verify rolling quota history persistence across reloads.
    const win: UsageWindow = {
      id: "5h",
      label: "Five Hour",
      windowKind: "5h",
      remainingPercent: 80,
      usedPercent: 20,
      resetsAt: "2026-12-07T16:00:00.000Z",
    };
    scanner.recordQuotaWindow("this-mac:agy", win, "2026-12-07T12:00:00.000Z", nowMs);
    scanner.flush();
    const reloaded = new UsageSpendScanner({ cacheFile });
    expect(reloaded.quotaHistoryFor("this-mac:agy", "5h")).toHaveLength(1);
  });

  it("runs 15-minute auto-refresh ONLY when at least one host is connected and persists prefs with 0600", async () => {
    vi.useFakeTimers();
    const tmp = makeTempDir("adari-usage-prefs-");
    const prefsFile = path.join(tmp, "usage-settings.json");

    // Legacy file backward compatibility.
    fs.writeFileSync(prefsFile, JSON.stringify({ usageFeedUrl: "https://tailnet.ts.net/usage.json" }));
    const store = fileUsageSettings(prefsFile);
    expect(store.loadFeedUrl()).toBe("https://tailnet.ts.net/usage.json");
    expect(store.loadPrefs!().autoRefreshMinutes).toBe(15);

    let connected = false;
    let probeCalls = 0;
    const runner: RemoteCommandRunner = {
      async run(command: RemoteCommand): Promise<RemoteCommandOutput> {
        probeCalls += 1;
        if (command.intent.kind !== "usage-probe") throw new Error("unexpected");
        return {
          bytes: makeFramedProbeOutput(command.intent.token, JSON.stringify({ status: "SUCCESS", command: { data: { groups: [] } } })),
          truncated: false,
        };
      },
    };
    const backend = makeBackend(runner);
    const hosts: UsageHostSource = {
      list: () => (connected ? [makeHostView("this-mac", "This Mac", "connected")] : [makeHostView("this-mac", "This Mac", "offline")]),
      backend: () => backend,
    };

    const service = new UsageService({
      hosts,
      settings: memoryUsageSettings(null, { autoRefreshMinutes: 15 }),
      now: () => Date.now(),
      token: () => "1234567890abcdef1234",
    });

    let pushCount = 0;
    service.startAutoRefresh(() => {
      pushCount += 1;
    });

    expect(service.nextRefreshAt()).toBeDefined();
    expect(formatUpdatedAndNext(new Date().toISOString(), service.nextRefreshAt(), Date.now())).toMatch(/next in 15m/);

    // 15 minutes pass while offline -> zero probes!
    await vi.advanceTimersByTimeAsync(15 * 60_000);
    expect(probeCalls).toBe(0);
    expect(pushCount).toBe(0);

    // Host connects, another 15 minutes pass -> refreshes once and notifies listener.
    connected = true;
    await vi.advanceTimersByTimeAsync(15 * 60_000);
    expect(probeCalls).toBe(1);
    expect(pushCount).toBe(1);

    service.stopAutoRefresh();
    expect(service.nextRefreshAt()).toBeUndefined();

    // Save prefs and check 0600 permissions + normalization.
    store.savePrefs!(normalizeUsageDeckPrefs({ hideEmails: true, accountNicknames: { "a": "Builder" }, autoRefreshMinutes: 30 }));
    expect(fs.statSync(prefsFile).mode & 0o777).toBe(0o600);
    const reloadedStore = fileUsageSettings(prefsFile);
    expect(reloadedStore.loadPrefs!().hideEmails).toBe(true);
    expect(reloadedStore.loadPrefs!().accountNicknames["a"]).toBe("Builder");
    expect(reloadedStore.loadPrefs!().autoRefreshMinutes).toBe(30);
  });
});

describe("Standalone Multi-Machine Usage Deck (zero-8777, 5-provider scan dirs, 0 ms cache, rate limits)", () => {
  it("validates universal 5-provider profile paths and custom commands strictly against shell injection", () => {
    expect(isSafeProfileDir("~/.claude-work")).toBe(true);
    expect(isSafeProfileDir("/Users/dev/.codex-team")).toBe(true);
    expect(isSafeProfileDir("~/.config/grok_alt-2")).toBe(true);
    expect(isSafeProfileDir("~/.claude;rm -rf /")).toBe(false);
    expect(isSafeProfileDir("~/.claude$(id)")).toBe(false);
    expect(isSafeProfileDir("~/.claude`whoami`")).toBe(false);
    expect(isSafeProfileDir("~/../../etc/passwd")).toBe(false);
    expect(isSafeProfileDir("relative/path")).toBe(false);

    expect(isSafeCustomCommand("my-quota-tool --json")).toBe(true);
    expect(isSafeCustomCommand("bad\nline")).toBe(false);
    expect(isSafeCustomCommand("echo $(cat ~/.ssh/id_ed25519)")).toBe(false);
    expect(isSafeCustomCommand("echo `id`")).toBe(false);

    const normalized = normalizeUsageDeckPrefs({
      extraProfiles: [
        { id: "p1", provider: "claude", label: "Work", configDir: "~/.claude-work" },
        { id: "p2", provider: "agy", label: "Agy 2", configDir: "~/.gemini/agy-2" },
        { id: "p3", provider: "grok", label: "Grok 2", configDir: "~/.grok-2" },
        { id: "p4", provider: "cursor", label: "Cursor 2", configDir: "~/.cursor-2" },
        { id: "bad", provider: "codex", label: "Evil", configDir: "~/.codex;whoami" },
      ],
      profileScanDirs: [
        { id: "s1", provider: "claude", parentDir: "~/.claude-profiles", hostId: "mini" },
        { id: "s2", provider: "codex", parentDir: "~/../bad" },
      ],
      customQuotaCommands: [
        { id: "c1", label: "Custom", hostId: "mini", command: "custom-quota --json" },
        { id: "c2", label: "Evil", hostId: "mini", command: "evil $(id)" },
      ],
      autoRefreshMinutes: 15,
    });

    expect(normalized.extraProfiles.map((p) => p.provider)).toEqual(["claude", "agy", "grok", "cursor"]);
    expect(normalized.profileScanDirs.map((s) => s.id)).toEqual(["s1"]);
    expect(normalized.customQuotaCommands).toEqual([{ id: "c1", label: "Custom", hostId: "mini", command: "custom-quota --json" }]);
    expect(defaultUsageDeckPrefs().autoRefreshMinutes).toBe(15);
    expect(usageCacheTtlMsForPrefs(defaultUsageDeckPrefs())).toBe(15 * 60_000);
    expect(usageCacheTtlMsForPrefs(normalizeUsageDeckPrefs({ autoRefreshMinutes: 0 }))).toBe(15 * 60_000);
    expect(usageCacheTtlMsForPrefs(normalizeUsageDeckPrefs({ autoRefreshMinutes: 30 }))).toBe(30 * 60_000);
  });

  it("discovers multi-account subfolders via 1-field profileScanDirs and computes dailyTrend + cacheSavingsUsd", async () => {
    const tmp = makeTempDir("adari-scan-dirs-");
    const claudeParent = path.join(tmp, "claude-profiles");
    const seatA = path.join(claudeParent, "seat-a", "projects", "p1");
    const seatB = path.join(claudeParent, "seat-b", "projects", "p2");
    fs.mkdirSync(seatA, { recursive: true });
    fs.mkdirSync(seatB, { recursive: true });

    const nowMs = Date.parse("2026-12-07T12:00:00.000Z");
    const todayIso = "2026-12-07T09:00:00.000Z";
    const yesterdayIso = "2026-12-06T16:00:00.000Z";

    fs.writeFileSync(
      path.join(seatA, "s1.jsonl"),
      JSON.stringify({
        type: "assistant",
        timestamp: todayIso,
        message: {
          id: "m-a1",
          model: "claude-opus-5-5",
          usage: { input_tokens: 100_000, output_tokens: 50_000, cache_read_input_tokens: 1_000_000, cache_creation_input_tokens: 0 },
        },
      }) + "\n",
    );
    fs.writeFileSync(
      path.join(seatB, "s2.jsonl"),
      JSON.stringify({
        type: "assistant",
        timestamp: yesterdayIso,
        message: {
          id: "m-b1",
          model: "claude-sonnet-5-5",
          usage: { input_tokens: 200_000, output_tokens: 100_000, cache_read_input_tokens: 0, cache_creation_input_tokens: 0 },
        },
      }) + "\n",
    );

    const scanner = new UsageSpendScanner({
      cacheFile: path.join(tmp, "spend-cache.json"),
      dirs: {
        claudeDirs: [],
        codexDirs: [],
        grokDirs: [],
        cursorDirs: [],
        agyDirs: [],
      },
    });

    const totals = await scanner.scan({
      enabledProviders: defaultUsageDeckPrefs().enabledProviders,
      profileScanDirs: [{ id: "scan-claude", provider: "claude", parentDir: claudeParent }],
      hostId: "this-mac",
      nowMs,
    });

    expect(totals).toHaveLength(2);
    const a = totals.find((t) => t.profileLabel === "seat-a");
    const b = totals.find((t) => t.profileLabel === "seat-b");
    expect(a?.todayUsd).toBeGreaterThan(0);
    expect(a?.cacheSavingsUsd).toBeGreaterThan(0);
    expect(a?.daily?.some((d) => d.date === "2026-12-07" && d.costUsd > 0)).toBe(true);
    expect(b?.yesterdayUsd).toBeGreaterThan(0);
    expect(b?.daily?.some((d) => d.date === "2026-12-06" && d.costUsd > 0)).toBe(true);
  });

  it("parses unified standalone remote probe (AGY, stale Codex, Claude headless, remote spend, custom cmd) with zero 8777", () => {
    const token = "1234567890abcdef1234";
    const nowIso = "2026-12-07T12:00:00.000Z";
    const staleCodexIso = "2026-12-05T10:00:00.000Z"; // > 24h old -> stale: true
    const m = usageProbeMarkers(token);

    const script = buildUsageProbeScript(token, {
      hostId: "mini",
      claudeHeadlessProbe: true,
      profileScanDirs: [{ id: "s1", provider: "claude", parentDir: "~/.claude-profiles", hostId: "mini" }],
      customQuotaCommands: [{ id: "c1", label: "Custom", hostId: "mini", command: "custom-quota --json" }],
    });
    expect(script).not.toContain("8777");
    expect(script).toContain("usage-spend-cache-v1.json");
    expect(script).toContain("custom-quota --json");

    const framed = [
      m.begin,
      `${m.agyMode} json`,
      `${m.agyExit} 0`,
      JSON.stringify({
        status: "SUCCESS",
        command: {
          data: {
            groups: [
              {
                name: "Gemini",
                buckets: [{ id: "g-5h", name: "Five Hour", window: "5h", remaining_fraction: 0.85, reset_time: "2026-12-07T16:00:00Z" }],
              },
            ],
          },
        },
      }),
      `${m.codexTail} default\tCodex\t1796464800`,
      JSON.stringify({
        timestamp: staleCodexIso,
        type: "event_msg",
        payload: {
          type: "token_count",
          rate_limits: {
            plan_type: "plus",
            primary: { used_percent: 40, window_minutes: 300, resets_at: 1796654400 },
          },
        },
      }),
      `${m.claudeQuota} seat-1\tSeat 1\t0`,
      JSON.stringify({
        type: "control_response",
        response: {
          subtype: "success",
          response: {
            five_hour: { utilization: 15, resets_at: "2026-12-07T16:00:00Z" },
            seven_day: { utilization: 35, resets_at: "2026-12-12T00:00:00Z" },
            plan_label: "Max",
          },
        },
      }),
      `${m.claudeQuota} seat-locked\tLocked Seat\t1`,
      "keychain locked",
      m.remoteSpend,
      JSON.stringify({
        profiles: [
          {
            provider: "claude",
            profileKey: "seat-1",
            profileLabel: "Seat 1",
            todayUsd: 18.5,
            yesterdayUsd: 22.0,
            thirtyDaysUsd: 410.0,
            tokens30d: 6_500_000,
            cacheSavingsUsd: 45.2,
            daily: [
              { date: "2026-12-06", costUsd: 22.0, tokens: 350_000 },
              { date: "2026-12-07", costUsd: 18.5, tokens: 300_000 },
            ],
          },
          {
            provider: "claude",
            profileKey: "seat-locked",
            profileLabel: "Locked Seat",
            todayUsd: 6.25,
            yesterdayUsd: 4.0,
            thirtyDaysUsd: 95.0,
            tokens30d: 1_200_000,
            cacheSavingsUsd: 12.0,
            daily: [{ date: "2026-12-07", costUsd: 6.25, tokens: 90_000 }],
          },
          {
            provider: "grok",
            profileKey: "default",
            profileLabel: "Grok",
            todayUsd: 3.1,
            yesterdayUsd: 0,
            thirtyDaysUsd: 31.0,
            tokens30d: 400_000,
            daily: [{ date: "2026-12-07", costUsd: 3.1, tokens: 40_000 }],
          },
        ],
      }),
      `${m.customCmd} c1\tCustom\tcursor\t0`,
      JSON.stringify({
        version: 1,
        token: "must-strip",
        providers: [
          {
            id: "custom-1",
            provider: "cursor",
            label: "Cursor Pro",
            accessToken: "secret-abc",
            windows: [{ id: "5h", label: "Usage", remainingPercent: 66 }],
          },
          {
            id: "openrouter",
            provider: "openrouter",
            label: "OpenRouter",
            windows: [],
          },
        ],
      }),
      m.versions,
      "agy=1.5.22",
      "claude=2.1.322",
      "codex=0.167.0",
      m.end,
    ].join("\n");

    const parsed = parseUsageProbeOutput(framed, token);
    expect(parsed).not.toBeNull();
    const providers = assembleHostProvidersFromProbe(
      parsed!,
      {
        hostId: "mini",
        hostLabel: "Mac mini",
        checkedAt: nowIso,
        nowMs: Date.parse(nowIso),
      },
      defaultUsageDeckPrefs(),
    );

    // OpenRouter must be stripped from custom command output.
    expect(providers.some((p) => p.label === "OpenRouter")).toBe(false);

    const codex = providers.find((p) => p.provider === "codex");
    expect(codex?.stale).toBe(true);
    expect(codex?.windows[0]?.remainingPercent).toBe(60);

    // Claude seat-1 has both live quota + merged remote spend + dailyTrend + cacheSavingsUsd.
    const seat1 = providers.find((p) => p.provider === "claude" && p.profileKey === "seat-1");
    expect(seat1?.windows).toHaveLength(2);
    expect(seat1?.todayUsd).toBe(18.5);
    expect(seat1?.thirtyDaysUsd).toBe(410);
    expect(seat1?.cacheSavingsUsd).toBe(45.2);
    expect(seat1?.dailyTrend).toHaveLength(2);

    // Claude locked seat degrades gracefully to a spend-only card (status: ok, message explains live quota unavailable).
    const locked = providers.find((p) => p.provider === "claude" && p.profileKey === "seat-locked");
    expect(locked?.status).toBe("ok");
    expect(locked?.thirtyDaysUsd).toBe(95);

    // Grok spend card + Cursor custom command card both present.
    expect(providers.some((p) => p.provider === "grok" && p.thirtyDaysUsd === 31)).toBe(true);
    expect(providers.some((p) => p.provider === "cursor" && p.windows[0]?.remainingPercent === 66)).toBe(true);

    // Summary aggregates dailyTrend, totalTokens30d, and cacheSavingsUsd across all providers.
    const summary = buildApiValueSummary(providers);
    expect(summary.total30dUsd).toBeCloseTo(536, 2);
    expect(summary.cacheSavingsUsd).toBeCloseTo(57.2, 2);
    expect(summary.dailyTrend).toHaveLength(2);
    expect(summary.dailyTrend.find((d) => d.date === "2026-12-07")?.byProvider.claude).toBeCloseTo(24.75, 2);
  });

  it("isolates remote SSH hosts from local MacBook spend, filters by host, caches on disk (0600) for 0 ms opens, and deduplicates in-flight probes with zero 8777 calls", async () => {
    const tmp = makeTempDir("adari-standalone-svc-");
    const snapshotCacheFile = path.join(tmp, "usage-last-snapshot.json");

    // Local MacBook spend folder with $999 spend that MUST NOT leak when only a remote SSH host is connected and includeThisMac is false.
    const localClaudeDir = path.join(tmp, "local-claude");
    fs.mkdirSync(localClaudeDir, { recursive: true });
    fs.writeFileSync(
      path.join(localClaudeDir, "local.jsonl"),
      JSON.stringify({
        type: "assistant",
        timestamp: "2026-12-07T10:00:00.000Z",
        message: {
          id: "local-msg",
          model: "claude-opus-5-5",
          usage: { input_tokens: 10_000_000, output_tokens: 5_000_000 },
        },
      }) + "\n",
    );
    const localScanner = new UsageSpendScanner({
      cacheFile: path.join(tmp, "local-spend-cache.json"),
      dirs: {
        claudeDirs: [{ profileKey: "default", dir: localClaudeDir }],
        codexDirs: [],
        grokDirs: [],
        cursorDirs: [],
        agyDirs: [],
      },
    });

    let probeCalls = 0;
    let httpCalls = 0;
    let nowMs = Date.parse("2026-12-07T12:00:00.000Z");

    const runner: RemoteCommandRunner = {
      async run(command: RemoteCommand): Promise<RemoteCommandOutput> {
        probeCalls += 1;
        await new Promise((r) => setTimeout(r, 15));
        if (command.intent.kind !== "usage-probe") throw new Error("unexpected");
        return {
          bytes: makeFramedProbeOutput(
            command.intent.token,
            JSON.stringify({
              status: "SUCCESS",
              command: {
                data: {
                  groups: [
                    { name: "Gemini", buckets: [{ id: "g-5h", name: "Five Hour", window: "5h", remaining_fraction: 0.35 }] },
                  ],
                },
              },
            }),
          ),
          truncated: false,
        };
      },
    };
    const backend = makeBackend(runner);
    const hosts: UsageHostSource = {
      list: () => [makeHostView("mini", "Mac mini", "connected"), makeHostView("studio", "Mac Studio", "connected")],
      backend: () => backend,
    };

    const http: UsageHttpFetcher = {
      async fetchText(): Promise<string> {
        httpCalls += 1;
        throw new Error("HTTP feed must NEVER be called automatically when feedUrl is unset");
      },
    };

    const service = new UsageService({
      hosts,
      settings: memoryUsageSettings(null, { includeThisMac: false, autoRefreshMinutes: 15 }),
      http,
      spendScanner: localScanner,
      snapshotCacheFile,
      now: () => nowMs,
      token: () => "1234567890abcdef1234",
    });

    // Concurrent calls deduplicate into a single probe per connected host (2 hosts = 2 calls total, not 4).
    const [s1, s2] = await Promise.all([service.snapshot(), service.snapshot()]);
    expect(probeCalls).toBe(2);
    expect(httpCalls).toBe(0);
    expect(s1.providers.every((p) => p.hostId !== "this-mac")).toBe(true);
    expect(s2.providers).toHaveLength(s1.providers.length);

    // Persisted disk cache has mode 0600 and serves 0 ms cachedOnly opens across restarts.
    expect(fs.statSync(snapshotCacheFile).mode & 0o777).toBe(0o600);
    const restarted = new UsageService({
      hosts,
      settings: memoryUsageSettings(null, { includeThisMac: false, autoRefreshMinutes: 15 }),
      http,
      spendScanner: localScanner,
      snapshotCacheFile,
      now: () => nowMs + 5 * 60_000, // 5m later, still within 15m TTL
      token: () => "1234567890abcdef1234",
    });
    const instant = await restarted.snapshot({ cachedOnly: true });
    expect(instant.providers).toHaveLength(2);
    expect(probeCalls).toBe(2);

    // Calling snapshot({ force: false }) within 15m hits TTL cache -> zero new probes!
    await restarted.snapshot({ force: false });
    expect(probeCalls).toBe(2);

    // Host filtering + tightest summary helper.
    const onlyMini = filterUsageSnapshotByHost(instant, "mini", defaultUsageDeckPrefs());
    expect(onlyMini.providers).toHaveLength(1);
    expect(onlyMini.providers[0]?.hostId).toBe("mini");

    const tightest = tightestUsageSummary(instant, defaultUsageDeckPrefs());
    expect(tightest?.remainingPercent).toBe(35);
    expect(tightest?.band).toBe("warn");
  });
});

describe("Usage Deck v2.1 fixes: expand_dir, Claude headless, time-budgeted REMOTE_SPEND, Codex/Grok parity", () => {
  it("expands ~/ paths correctly in POSIX /bin/sh (including symlinked profileScanDirs) and emits --verbose + run_timed 6/15", () => {
    const token = "1234567890abcdef1234";
    const script = buildUsageProbeScript(token, {
      hostId: "mini",
      claudeHeadlessProbe: true,
      profileScanDirs: [{ id: "s1", provider: "claude", parentDir: "~/sub-profiles", hostId: "mini" }],
      includeRemoteSpend: true,
    });

    // Verify shell tilde fix, --verbose on claude -p, persisted usage-spend-v2.cjs, and bumped timeouts.
    expect(script).toContain('"$HOME" "${1#??}"');
    expect(script).not.toContain("${1#~/}");
    expect(script).toContain('run_timed 6 claude -p --no-session-persistence --setting-sources user --settings');
    expect(script).toContain('disableAllHooks');
    expect(script).toContain('skipBehaviors');
    expect(script).not.toContain('--setting-sources ""');
    expect(script).toContain("usage-spend-v2.cjs");
    expect(script).toContain('run_timed 15 node "$_sp_js"');

    // Unwrap outer sh -lc '...' quoting so we execute the exact generated expand_dir() under real /bin/sh.
    const innerScript = script.replace(/^sh -lc '/, "").replace(/'$/, "").replaceAll("'\"'\"'", "'");
    const tmp = makeTempDir("adari-expand-dir-");
    const realTarget = path.join(tmp, "real-seat");
    const parent = path.join(tmp, "sub-profiles");
    fs.mkdirSync(realTarget, { recursive: true });
    fs.mkdirSync(parent, { recursive: true });
    fs.symlinkSync(realTarget, path.join(parent, "seat-link"));

    const match = innerScript.match(/expand_dir\(\) \{[\s\S]*?\n\}/);
    expect(match).not.toBeNull();
    const shSnippet = [
      match![0],
      'printf "A=%s\\n" "$(expand_dir \'~/sub-profiles\')"',
      'printf "B=%s\\n" "$(expand_dir \'~\')"',
      'printf "C=%s\\n" "$(expand_dir \'/abs/path\')"',
      '_p=$(expand_dir \'~/sub-profiles\')',
      'for _sub in "$_p"/*; do [ -d "$_sub" ] && printf "SUB=%s\\n" "$(basename "$_sub")"; done',
    ].join("\n");

    const stdout = execFileSync("/bin/sh", ["-c", shSnippet], {
      env: { ...process.env, HOME: tmp },
      encoding: "utf8",
    });
    expect(stdout).toContain(`A=${path.join(tmp, "sub-profiles")}\n`);
    expect(stdout).not.toContain(path.join(tmp, "~"));
    expect(stdout).toContain(`B=${tmp}\n`);
    expect(stdout).toContain("C=/abs/path\n");
    expect(stdout).toContain("SUB=seat-link\n");
  });

  it("passes --verbose in spawnClaudeHeadlessProber, parses rate_limits/model_scoped/extra_usage/spend (0..1 and 0..100), and degrades SSH keychain errors cleanly", async () => {
    const tmp = makeTempDir("adari-fake-claude-");
    const fakeClaude = path.join(tmp, "claude");
    const argsLog = path.join(tmp, "argv.txt");
    fs.writeFileSync(
      fakeClaude,
      [
        "#!/bin/sh",
        `printf '%s\\n' "$@" > "${argsLog}"`,
        "read _line",
        `printf '%s\\n' '{"type":"system","subtype":"init"}'`,
        `printf '%s\\n' '{"type":"control_response","response":{"subtype":"success","request_id":"u1","response":{"rate_limits":{"five_hour":{"utilization":0.24,"resets_at":1796659200},"seven_day":{"utilization":0.48,"resets_at":1797033600},"model_scoped":[{"display_name":"Fable","utilization":0.15,"resets_at":1797033600}]},"extra_usage":{"is_enabled":true,"used_credits":1250,"monthly_limit":5000},"spend":{"enabled":true,"used":4,"limit":20},"plan_label":"Max 20x"}}}'`,
      ].join("\n") + "\n",
      { mode: 0o755 },
    );

    const prober = spawnClaudeHeadlessProber(async () => ({
      ...process.env,
      PATH: `${tmp}:${process.env.PATH ?? ""}`,
    }));
    const raw = await prober.probe({ timeoutMs: 4_000 });
    expect(fs.readFileSync(argsLog, "utf8").split(/\r?\n/)).toContain("--verbose");

    const parsedFractional = parseClaudeHeadlessUsage(raw, {
      id: "this-mac:claude",
      label: "Claude",
      hostId: "this-mac",
      hostLabel: "This Mac",
      checkedAt: "2026-12-07T12:00:00.000Z",
    });
    expect(parsedFractional).not.toBeNull();
    expect(parsedFractional!.status).toBe("ok");
    expect(parsedFractional!.planLabel).toBe("Max 20x");
    expect(parsedFractional!.windows.map((w) => [w.label, w.remainingPercent])).toEqual([
      ["Session", 76],
      ["Weekly", 52],
      ["Weekly · Fable", 85],
    ]);
    expect(parsedFractional!.windows[0]!.resetsAt).toBe(new Date(1796659200 * 1000).toISOString());
    expect(parsedFractional!.extraUsageLabel).toBe("Extra Usage: $12.50 / $50.00");

    // Also verify 0..100 percent scale + spend fallback when extra_usage is absent.
    const percentStream = JSON.stringify({
      type: "control_response",
      response: {
        subtype: "success",
        request_id: "u1",
        response: {
          rate_limits: {
            five_hour: { utilization: 35, resets_at: "2026-12-07T16:00:00Z" },
            seven_day: { utilization: 62, resets_at: "2026-12-12T00:00:00Z" },
            model_scoped: [{ display_name: "Sonnet", utilization: 20, resets_at: "2026-12-12T00:00:00Z" }],
          },
          spend: { enabled: true, used: 7.5, limit: 25 },
        },
      },
    });
    const parsedPercent = parseClaudeHeadlessUsage(percentStream, {
      id: "mini:claude",
      label: "Claude",
      hostId: "mini",
      hostLabel: "Mac mini",
      checkedAt: "2026-12-07T12:00:00.000Z",
    });
    expect(parsedPercent!.windows.map((w) => [w.label, w.remainingPercent])).toEqual([
      ["Session", 65],
      ["Weekly", 38],
      ["Weekly · Sonnet", 80],
    ]);
    expect(parsedPercent!.extraUsageLabel).toBe("Extra Usage: $7.50 / $25.00");

    // SSH keychain/auth failure with REMOTE_SPEND present degrades to status: "ok" with concise message.
    const token = "1234567890abcdef1234";
    const m = usageProbeMarkers(token);
    const framed = [
      m.begin,
      `${m.claudeQuota} default\tClaude\t1`,
      "Error: macOS keychain is locked, cannot read credentials",
      m.remoteSpend,
      JSON.stringify({
        schemaVersion: 1,
        profiles: [
          {
            provider: "claude",
            profileKey: "default",
            profileLabel: "Claude",
            todayUsd: 12.5,
            yesterdayUsd: 9.0,
            thirtyDaysUsd: 210.0,
            tokens30d: 3_000_000,
            daily: [{ date: "2026-12-07", costUsd: 12.5, tokens: 150_000 }],
          },
        ],
      }),
      m.versions,
      "claude=2.1.322",
      m.end,
    ].join("\n");

    const probe = parseUsageProbeOutput(framed, token);
    expect(probe).not.toBeNull();
    const providers = assembleHostProvidersFromProbe(
      probe!,
      { hostId: "mini", hostLabel: "Mac mini", checkedAt: "2026-12-07T12:00:00.000Z", nowMs: Date.parse("2026-12-07T12:00:00.000Z") },
      defaultUsageDeckPrefs(),
    );
    const claude = providers.find((p) => p.provider === "claude");
    expect(claude?.status).toBe("ok");
    expect(claude?.message).toBe("Live quota unavailable (macOS Keychain locked over SSH)");
    expect(claude?.thirtyDaysUsd).toBe(210);
  });

  it("runs time-budgeted REMOTE_SPEND_NODE_SCRIPT cleanly with partial progress, cache preservation, v2->v4 migration, and TTL bypass on partial", async () => {
    const tmp = makeTempDir("adari-remote-spend-");
    const todayIso = new Date().toISOString();
    const projDir = path.join(tmp, ".claude", "projects", "proj-a");
    fs.mkdirSync(projDir, { recursive: true });

    const fileA = path.join(projDir, "a.jsonl");
    const fileB = path.join(projDir, "b.jsonl");
    const makeLine = (id: string) =>
      JSON.stringify({
        type: "assistant",
        timestamp: todayIso,
        message: {
          id,
          model: "claude-opus-5-5",
          usage: { input_tokens: 250_000, output_tokens: 50_000, cache_read_input_tokens: 0, cache_creation_input_tokens: 0 },
        },
      }) + "\n";

    fs.writeFileSync(fileA, makeLine("m-a"));

    // 1. Seed a stale v:2 cache and verify it is ignored and upgraded to v:3.
    const cacheDir = path.join(tmp, ".cache", "adari");
    const cachePath = path.join(cacheDir, "usage-spend-cache-v1.json");
    fs.mkdirSync(cacheDir, { recursive: true });
    fs.writeFileSync(cachePath, JSON.stringify({ v: 2, tz: "UTC", files: { [fileA]: { p: "claude", k: "default", s: 1, m: 1, i: 1, v: 2, d: {} } } }));

    // 2. First real run caches fileA (complete scan, no partial).
    const baseCfg = { enabled: { claude: true, codex: false, grok: false, cursor: false, agy: false }, extraProfiles: [], profileScanDirs: [], spawnBg: false };
    const out1 = execFileSync(process.execPath, ["-e", REMOTE_SPEND_NODE_SCRIPT, JSON.stringify(baseCfg)], {
      env: { ...process.env, HOME: tmp },
      encoding: "utf8",
    });
    const parsed1 = parseRemoteSpendJson(out1);
    expect(parsed1.partial).toBeUndefined();
    expect(parsed1.profiles).toHaveLength(1);
    // 0.25M * $4 + 0.05M * $20 = $2.00
    expect(parsed1.profiles[0]!.todayUsd).toBe(2);
    expect(fs.statSync(cachePath).mode & 0o777).toBe(0o600);
    expect(JSON.parse(fs.readFileSync(cachePath, "utf8")).v).toBe(4);

    // 3. Add uncached fileB and run with budgetMs: -1 (forces immediate partial exit after Step A cached pass).
    fs.writeFileSync(fileB, makeLine("m-b"));
    const out2 = execFileSync(process.execPath, ["-e", REMOTE_SPEND_NODE_SCRIPT, JSON.stringify({ ...baseCfg, budgetMs: -1 })], {
      env: { ...process.env, HOME: tmp },
      encoding: "utf8",
    });
    const parsed2 = parseRemoteSpendJson(out2);
    expect(parsed2.partial).toEqual({ filesDone: 1, filesTotal: 2 });
    // Cached fileA spend is still returned immediately!
    expect(parsed2.profiles).toHaveLength(1);
    expect(parsed2.profiles[0]!.todayUsd).toBe(2);

    // 4. Subsequent run with normal budget completes fileB without losing fileA.
    const out3 = execFileSync(process.execPath, ["-e", REMOTE_SPEND_NODE_SCRIPT, JSON.stringify(baseCfg)], {
      env: { ...process.env, HOME: tmp },
      encoding: "utf8",
    });
    const parsed3 = parseRemoteSpendJson(out3);
    expect(parsed3.partial).toBeUndefined();
    expect(parsed3.profiles[0]!.todayUsd).toBe(4);

    // 5. UsageService propagates scanProgress and does NOT serve a partial snapshot from TTL cache on next open.
    let probeCount = 0;
    const runner: RemoteCommandRunner = {
      async run(command: RemoteCommand): Promise<RemoteCommandOutput> {
        probeCount += 1;
        if (command.intent.kind !== "usage-probe") throw new Error("unexpected");
        const m = usageProbeMarkers(command.intent.token);
        const remotePayload =
          probeCount === 1
            ? { schemaVersion: 1, partial: { filesDone: 10, filesTotal: 40 }, profiles: [{ provider: "claude", profileKey: "default", profileLabel: "Claude", todayUsd: 2, yesterdayUsd: 0, thirtyDaysUsd: 2, tokens30d: 300_000, daily: [] }] }
            : { schemaVersion: 1, profiles: [{ provider: "claude", profileKey: "default", profileLabel: "Claude", todayUsd: 4, yesterdayUsd: 0, thirtyDaysUsd: 4, tokens30d: 600_000, daily: [] }] };
        return {
          bytes: encoder.encode([m.begin, m.remoteSpend, JSON.stringify(remotePayload), m.versions, m.end].join("\n")),
          truncated: false,
        };
      },
    };
    const backend = makeBackend(runner);
    const service = new UsageService({
      hosts: { list: () => [makeHostView("mini", "Mac mini", "connected")], backend: () => backend },
      settings: memoryUsageSettings(null, { includeThisMac: false, autoRefreshMinutes: 15 }),
      now: () => Date.parse("2026-12-07T12:00:00Z"),
      token: () => "1234567890abcdef1234",
    });

    const firstSnap = await service.snapshot({ force: false });
    expect(firstSnap.scanProgress).toEqual({ filesDone: 10, filesTotal: 40 });
    expect(probeCount).toBe(1);

    // Next non-forced snapshot bypasses TTL because firstSnap had scanProgress!
    const secondSnap = await service.snapshot({ force: false });
    expect(secondSnap.scanProgress).toBeUndefined();
    expect(probeCount).toBe(2);
    expect(secondSnap.providers.find((p) => p.provider === "claude")?.thirtyDaysUsd).toBe(4);
  });

  it("matches UsageDeck spend accuracy for Codex (total_token_usage deltas, duplicate heartbeats, resets, turn_context model, fast 2x) and Grok (updates.jsonl turn_completed) in both local scanner and REMOTE_SPEND", async () => {
    const tmp = makeTempDir("adari-codex-grok-parity-");
    const now = new Date();
    const todayIso = now.toISOString();
    const todayEpochSec = Math.floor(now.getTime() / 1000);
    const oldCutoffIso = new Date(now.getTime() - 40 * 86_400_000).toISOString();

    const codexSessDir = path.join(tmp, ".codex", "sessions", "2026");
    const grokSessDir = path.join(tmp, ".grok", "sessions", "s1");
    fs.mkdirSync(codexSessDir, { recursive: true });
    fs.mkdirSync(grokSessDir, { recursive: true });

    // Codex rollout exercising:
    // - pre-cutoff baseline total_token_usage (must NOT leak prior cumulative tokens into 30d window)
    // - turn_context with collaboration_mode.settings.model + service_tier: "fast" (2x multiplier)
    // - duplicate token_count heartbeat (identical total_token_usage, non-zero last_token_usage -> must contribute 0 delta!)
    // - reasoning_output_tokens included inside output_tokens (must NOT be double-counted)
    // - compaction reset where total_token_usage drops lower than previous totals
    const codexLines = [
      JSON.stringify({ timestamp: oldCutoffIso, type: "turn_context", payload: { collaboration_mode: { settings: { model: "gpt-5.6-sol" } } } }),
      JSON.stringify({
        timestamp: oldCutoffIso,
        type: "event_msg",
        payload: {
          type: "token_count",
          info: {
            total_token_usage: { input_tokens: 1_000_000, cached_input_tokens: 0, output_tokens: 100_000, reasoning_output_tokens: 20_000 },
            last_token_usage: { input_tokens: 1_000_000, cached_input_tokens: 0, output_tokens: 100_000 },
          },
        },
      }),
      // Today turn 1: +1,000,000 input (500k cached), +100,000 output (incl 30k reasoning).
      // Base gpt-5.6-sol: 0.5M*$4.00 + 0.5M*$0.40 + 0.1M*$20 = $4.20. With fast mode (2x): $8.40.
      JSON.stringify({ timestamp: todayIso, type: "turn_context", payload: { collaboration_mode: { settings: { model: "gpt-5.6-sol" } }, service_tier: "fast" } }),
      JSON.stringify({
        timestamp: todayIso,
        type: "event_msg",
        payload: {
          type: "token_count",
          info: {
            total_token_usage: { input_tokens: 2_000_000, cached_input_tokens: 500_000, output_tokens: 200_000, reasoning_output_tokens: 50_000 },
            last_token_usage: { input_tokens: 1_000_000, cached_input_tokens: 500_000, output_tokens: 100_000, reasoning_output_tokens: 30_000 },
          },
        },
      }),
      // Duplicate heartbeat: same total_token_usage, non-zero last_token_usage -> delta MUST be 0!
      JSON.stringify({
        timestamp: todayIso,
        type: "event_msg",
        payload: {
          type: "token_count",
          info: {
            total_token_usage: { input_tokens: 2_000_000, cached_input_tokens: 500_000, output_tokens: 200_000, reasoning_output_tokens: 50_000 },
            last_token_usage: { input_tokens: 1_000_000, cached_input_tokens: 500_000, output_tokens: 100_000, reasoning_output_tokens: 30_000 },
          },
        },
      }),
      // Compaction reset + standard mode (service_tier: "default", 1x):
      // totals drop to input=200,000 (0 cached), output=20,000 -> base cost = 0.2M*$4 + 0.02M*$20 = $0.80 + $0.40 = $1.20.
      JSON.stringify({ timestamp: todayIso, type: "thread_settings_applied", payload: { model: "gpt-5.6-sol", service_tier: "default" } }),
      JSON.stringify({
        timestamp: todayIso,
        type: "event_msg",
        payload: {
          type: "token_count",
          info: {
            total_token_usage: { input_tokens: 200_000, cached_input_tokens: 0, output_tokens: 20_000 },
            last_token_usage: { input_tokens: 200_000, cached_input_tokens: 0, output_tokens: 20_000 },
          },
        },
      }),
    ];
    fs.writeFileSync(path.join(codexSessDir, "rollout-parity.jsonl"), codexLines.join("\n") + "\n");

    // Grok: usage.json ($1.50 via ticks) + updates.jsonl with turn_completed events (top-level & payload, Unix-second timestamp).
    fs.writeFileSync(
      path.join(grokSessDir, "usage.json"),
      JSON.stringify({ turns: [{ timestamp: todayIso, costUsdTicks: 15_000_000_000, totalTokens: 40_000 }] }),
    );
    const grokUpdates = [
      JSON.stringify({ type: "assistant_delta", timestamp: todayEpochSec, text: "ignored" }),
      // Top-level turn_completed with Unix-second timestamp and explicit costUsd ($2.00)
      JSON.stringify({ type: "turn_completed", timestamp: todayEpochSec, usage: { inputTokens: 100_000, outputTokens: 20_000 }, costUsd: 2.0 }),
      // Payload-wrapped turn_completed estimated via grok-4.6 ($2/M in, $6/M out -> 0.5M*$2 + 0.1M*$6 = $1.60)
      JSON.stringify({
        timestamp: todayIso,
        payload: {
          type: "turn_completed",
          model: "grok-4.6",
          usage: { input_tokens: 500_000, output_tokens: 100_000, cached_input_tokens: 0 },
        },
      }),
    ];
    fs.writeFileSync(path.join(grokSessDir, "updates.jsonl"), grokUpdates.join("\n") + "\n");

    // Expected totals:
    // Codex = $8.40 + $1.20 = $9.60; tokens = (1,000,000 + 100,000) + (200,000 + 20,000) = 1,320,000
    // Grok = $1.50 + $2.00 + $1.60 = $5.10; tokens = 40,000 + 120,000 + 600,000 = 760,000
    const scanner = new UsageSpendScanner({
      cacheFile: path.join(tmp, "local-cache.json"),
      dirs: {
        claudeDirs: [],
        codexDirs: [{ profileKey: "default", dir: path.join(tmp, ".codex", "sessions") }],
        grokDirs: [{ profileKey: "default", dir: path.join(tmp, ".grok", "sessions") }],
        cursorDirs: [],
        agyDirs: [],
      },
    });
    const localTotals = await scanner.scan({
      enabledProviders: { claude: false, codex: true, grok: true, cursor: false, agy: false, custom: false },
      nowMs: now.getTime(),
    });
    const localCodex = localTotals.find((t) => t.provider === "codex");
    const localGrok = localTotals.find((t) => t.provider === "grok");
    expect(localCodex?.todayUsd).toBe(9.6);
    expect(localCodex?.tokens30d).toBe(1_320_000);
    expect(localGrok?.todayUsd).toBe(5.1);
    expect(localGrok?.tokens30d).toBe(760_000);

    // Run REMOTE_SPEND_NODE_SCRIPT on the exact same temp HOME and assert identical parity!
    const remoteOut = execFileSync(
      process.execPath,
      [
        "-e",
        REMOTE_SPEND_NODE_SCRIPT,
        JSON.stringify({ enabled: { claude: false, codex: true, grok: true, cursor: false, agy: false }, extraProfiles: [], profileScanDirs: [], spawnBg: false }),
      ],
      { env: { ...process.env, HOME: tmp }, encoding: "utf8" },
    );
    const remoteParsed = parseRemoteSpendJson(remoteOut);
    const remoteCodex = remoteParsed.profiles.find((p) => p.provider === "codex");
    const remoteGrok = remoteParsed.profiles.find((p) => p.provider === "grok");
    expect(remoteCodex?.todayUsd).toBe(9.6);
    expect(remoteCodex?.tokens30d).toBe(1_320_000);
    expect(remoteGrok?.todayUsd).toBe(5.1);
    expect(remoteGrok?.tokens30d).toBe(760_000);
  });
});

describe("Usage Deck polish: 2-step Claude handshake, Codex newest-5, universal custom commands, bg spend worker, pruning, and TS/Swift parity", () => {
  it("runs Claude 2-step initialize -> get_usage handshake with open stdin, parses both responses, and reports rate_limits_available: false cleanly", async () => {
    const tmp = makeTempDir("adari-claude-handshake-");
    const fakeScript = path.join(tmp, "fake-claude.cjs");
    const logFile = path.join(tmp, "requests.json");
    fs.writeFileSync(
      fakeScript,
      [
        'const fs = require("node:fs");',
        `const logFile = ${JSON.stringify(logFile)};`,
        "const received = [];",
        'let buf = "";',
        "let stdinClosedEarly = false;",
        'process.stdin.on("end", () => { if (received.length < 2) stdinClosedEarly = true; });',
        'process.stdin.on("data", (chunk) => {',
        '  buf += chunk.toString("utf8");',
        "  let nl;",
        '  while ((nl = buf.indexOf("\\n")) >= 0) {',
        "    const line = buf.slice(0, nl).trim();",
        "    buf = buf.slice(nl + 1);",
        "    if (!line) continue;",
        "    const msg = JSON.parse(line);",
        "    received.push(msg);",
        "    fs.writeFileSync(logFile, JSON.stringify({ received, stdinClosedEarly }));",
        '    if (msg.request && msg.request.subtype === "initialize") {',
        '      process.stdout.write(JSON.stringify({ type: "control_response", response: { subtype: "success", request_id: msg.request_id, response: { account: { email: "dev@example.com", subscriptionType: "max_20x" } } } }) + "\\n");',
        '    } else if (msg.request && msg.request.subtype === "get_usage") {',
        '      process.stdout.write(JSON.stringify({ type: "control_response", response: { subtype: "success", request_id: msg.request_id, response: { rate_limits_available: true, rate_limits: { five_hour: { utilization: 0.22, resets_at: 1796659200 }, seven_day: { utilization: 0.45, resets_at: 1797033600 }, model_scoped: [{ display_name: "Sonnet", utilization: 0.12, resets_at: 1797033600 }] }, spend: { enabled: true, used: { amount_minor: 1234, currency: "USD", exponent: 2 }, limit: { amount_minor: 5000, currency: "USD", exponent: 2 } } } } }) + "\\n");',
        "    }",
        "  }",
        "});",
      ].join("\n"),
    );

    const prober = spawnClaudeHeadlessProber({
      command: process.execPath,
      args: [fakeScript],
    });
    const raw = await prober.probe({ timeoutMs: 4_000 });

    const logged = JSON.parse(fs.readFileSync(logFile, "utf8")) as {
      received: { request_id: string; request: { subtype: string; skip_behaviors?: boolean } }[];
      stdinClosedEarly: boolean;
    };
    expect(logged.stdinClosedEarly).toBe(false);
    expect(logged.received).toHaveLength(2);
    expect(logged.received[0]!.request_id).toBe("i1");
    expect(logged.received[0]!.request.subtype).toBe("initialize");
    expect(logged.received[1]!.request_id).toBe("u1");
    expect(logged.received[1]!.request.subtype).toBe("get_usage");
    expect(logged.received[1]!.request.skip_behaviors).toBe(true);

    const parsed = parseClaudeHeadlessUsage(raw, {
      id: "this-mac:claude",
      label: "Claude",
      hostId: "this-mac",
      hostLabel: "This Mac",
      checkedAt: "2026-12-07T12:00:00.000Z",
    });
    expect(parsed).not.toBeNull();
    expect(parsed!.status).toBe("ok");
    expect(parsed!.account).toBe("dev@example.com");
    expect(parsed!.planLabel).toBe("Max 20x");
    expect(parsed!.windows.map((w) => [w.label, w.remainingPercent])).toEqual([
      ["Session", 78],
      ["Weekly", 55],
      ["Weekly · Sonnet", 88],
    ]);
    expect(parsed!.extraUsageLabel).toBe("Extra Usage: $12.34 / $50.00");

    // Verify rate_limits_available: false emits the clear Keychain/API-key explanation while keeping i1 email & plan.
    const unavailStream = [
      JSON.stringify({
        type: "control_response",
        response: { subtype: "success", request_id: "i1", response: { account: { email: "ops@example.com", subscriptionType: "claude_max_5x" } } },
      }),
      JSON.stringify({
        type: "control_response",
        response: { subtype: "success", request_id: "u1", response: { rate_limits_available: false, rate_limits: null } },
      }),
    ].join("\n");
    const parsedUnavail = parseClaudeHeadlessUsage(unavailStream, {
      id: "mini:claude",
      label: "Claude",
      hostId: "mini",
      hostLabel: "Mac mini",
      checkedAt: "2026-12-07T12:00:00.000Z",
    });
    expect(parsedUnavail).not.toBeNull();
    expect(parsedUnavail!.status).toBe("unavailable");
    expect(parsedUnavail!.account).toBe("ops@example.com");
    expect(parsedUnavail!.planLabel).toBe("Claude Max 5x");
    expect(parsedUnavail!.message).toBe("Live quota unavailable in this session (macOS Keychain locked over SSH or API-key login).");
  });

  it("scans newest 5 Codex JSONLs across sessions and archived_sessions, merges partial windows, and ignores non-codex limit_id", async () => {
    const tmp = makeTempDir("adari-codex-newest5-");
    const sessDir = path.join(tmp, "codex-home", "sessions");
    const archDir = path.join(tmp, "codex-home", "archived_sessions");
    fs.mkdirSync(sessDir, { recursive: true });
    fs.mkdirSync(archDir, { recursive: true });

    // File 1 (newest, in sessions/): has NO rate_limits at all (e.g. fresh empty session).
    const newestEmpty = path.join(sessDir, "newest-empty.jsonl");
    fs.writeFileSync(newestEmpty, JSON.stringify({ type: "session_meta", timestamp: "2026-12-07T12:00:00Z" }) + "\n");

    // File 2 (2nd newest, in archived_sessions/): has a model-specific limit_id (must be ignored) plus partial primary & secondary events.
    const archivedWithLimits = path.join(archDir, "prev-session.jsonl");
    const olderPrimaryAndSecondary = [
      JSON.stringify({
        timestamp: "2026-12-07T11:30:00Z",
        type: "event_msg",
        payload: {
          type: "token_count",
          rate_limits: {
            limit_id: "codex",
            plan_type: "pro",
            primary: { used_percent: 12, window_minutes: 300, resets_at: 1796652000 },
            secondary: { used_percent: 40, window_minutes: 10080, resets_at: 1797250000 },
          },
        },
      }),
      JSON.stringify({
        timestamp: "2026-12-07T11:50:00Z",
        type: "event_msg",
        payload: {
          type: "token_count",
          rate_limits: {
            limit_id: "codex",
            primary: { used_percent: 25, window_minutes: 300, resets_at: 1796654400 },
          },
        },
      }),
      JSON.stringify({
        timestamp: "2026-12-07T11:55:00Z",
        type: "event_msg",
        payload: {
          type: "token_count",
          rate_limits: {
            limit_id: "gpt-5.3-codex-spark",
            primary: { used_percent: 99, window_minutes: 300, resets_at: 1796654400 },
            secondary: { used_percent: 99, window_minutes: 10080, resets_at: 1797250000 },
          },
        },
      }),
    ].join("\n");
    fs.writeFileSync(archivedWithLimits, olderPrimaryAndSecondary + "\n");

    const tNow = Date.now() / 1_000;
    fs.utimesSync(archivedWithLimits, tNow - 60, tNow - 60);
    fs.utimesSync(newestEmpty, tNow, tNow);

    const reader = fsCodexExtraProfileReader(tmp);
    const tail = await reader.readLatestTail(path.join(tmp, "codex-home"));
    expect(tail).not.toBeNull();
    const jsonl = typeof tail === "string" ? tail : tail!.jsonl;

    const parsed = parseCodexRateLimitsJsonl(jsonl, {
      hostId: "this-mac",
      hostLabel: "This Mac",
      checkedAt: "2026-12-07T12:00:00.000Z",
    });
    expect(parsed).not.toBeNull();
    expect(parsed!.account).toBe("pro");
    expect(parsed!.windows).toEqual([
      {
        id: "codex-primary",
        label: "Five Hour Limit",
        windowKind: "5h",
        remainingPercent: 75,
        usedPercent: 25,
        resetsAt: new Date(1796654400 * 1_000).toISOString(),
      },
      {
        id: "codex-secondary",
        label: "Weekly Limit",
        windowKind: "weekly",
        remainingPercent: 60,
        usedPercent: 40,
        resetsAt: new Date(1797250000 * 1_000).toISOString(),
      },
    ]);
  });

  it("parses universal keyed accounts map across Claude, Codex, and Antigravity and smart-merges onto scanned cards preserving spend", () => {
    const token = "abcdef1234567890abcd";
    const m = usageProbeMarkers(token);
    const customCmdJson = JSON.stringify({
      accounts: {
        "seat-a": {
          provider: "claude",
          plan: "max_20x",
          email: "seat-a@example.com",
          five_hour: { percent: 18, resets_at: "2026-12-07T16:00:00Z" },
          seven_day: { all: { percent: 34, resets_at: "2026-12-12T00:00:00Z" }, sonnet: { percent: 10 } },
          read_at: "2026-12-07T11:58:00Z",
          accessToken: "secret-should-strip",
        },
        "seat-expired": {
          provider: "claude",
          expired: true,
          read_at: "2026-12-05T10:00:00Z",
        },
        "codex-work": {
          provider: "codex",
          plan: "pro",
          five_hour: { used_percent: 20, resets_at: "2026-12-07T15:00:00Z" },
          weekly: { used_percent: 45, resets_at: "2026-12-13T00:00:00Z" },
        },
        "agy-studio": {
          provider: "agy",
          windows: [{ label: "Gemini Pro", remainingPercent: 88, resetsAt: "2026-12-07T18:00:00Z" }],
        },
        "ignored-or": {
          provider: "openrouter",
          windows: [{ label: "Credits", remainingPercent: 50 }],
        },
      },
    });

    const parsedFeed = parseUsageFeedJson(customCmdJson, "2026-12-07T12:00:00.000Z");
    expect(parsedFeed.map((p) => [p.provider, p.profileKey])).toEqual([
      ["claude", "seat-a"],
      ["claude", "seat-expired"],
      ["codex", "codex-work"],
      ["agy", "agy-studio"],
    ]);
    const seatA = parsedFeed.find((p) => p.profileKey === "seat-a")!;
    expect(seatA.planLabel).toBe("Max 20x");
    expect(seatA.windows.map((w) => [w.label, w.remainingPercent])).toEqual([
      ["Session", 82],
      ["Weekly", 66],
      ["Sonnet weekly", 90],
    ]);
    expect(JSON.stringify(seatA)).not.toContain("secret-should-strip");
    const seatExpired = parsedFeed.find((p) => p.profileKey === "seat-expired")!;
    expect(seatExpired.stale).toBe(true);
    expect(seatExpired.message).toBe("Session expired; sign in again to refresh live quota.");

    // Now assemble a full remote host probe where scan:s1:seat-a has REMOTE_SPEND + empty Claude error,
    // and verify custom command smart-merges onto it WITHOUT creating a duplicate card while preserving spend!
    const framed = [
      m.begin,
      `${m.agyMode} missing`,
      `${m.agyExit} 127`,
      `${m.claudeQuota} default\tClaude\t1`,
      JSON.stringify({
        type: "control_response",
        response: { subtype: "success", request_id: "u1", response: { rate_limits_available: false, rate_limits: null } },
      }),
      `${m.claudeQuota} scan:s1:seat-a\tseat-a\t1`,
      "Error: macOS keychain is locked",
      m.remoteSpend,
      JSON.stringify({
        schemaVersion: 1,
        profiles: [
          {
            provider: "claude",
            profileKey: "scan:s1:seat-a",
            profileLabel: "seat-a",
            todayUsd: 42.5,
            yesterdayUsd: 38.0,
            thirtyDaysUsd: 1470.25,
            tokens30d: 18_000_000,
            daily: [{ date: "2026-12-07", costUsd: 42.5, tokens: 450_000 }],
          },
          {
            provider: "codex",
            profileKey: "scan:s2:codex-work",
            profileLabel: "codex-work",
            todayUsd: 9.2,
            yesterdayUsd: 4.1,
            thirtyDaysUsd: 120.5,
            tokens30d: 2_500_000,
            daily: [{ date: "2026-12-07", costUsd: 9.2, tokens: 200_000 }],
          },
        ],
      }),
      `${m.customCmd} cmd1\tPool Status\t\t0`,
      customCmdJson,
      m.versions,
      "claude=2.1.322",
      m.end,
    ].join("\n");

    const parsedProbe = parseUsageProbeOutput(framed, token);
    expect(parsedProbe).not.toBeNull();
    const assembled = assembleHostProvidersFromProbe(
      parsedProbe!,
      { hostId: "mini", hostLabel: "Mac mini", checkedAt: "2026-12-07T12:00:00.000Z", nowMs: Date.parse("2026-12-07T12:00:00.000Z") },
      defaultUsageDeckPrefs(),
    );

    // 1. No duplicate seat-a or codex-work cards!
    const seatACards = assembled.filter((p) => p.provider === "claude" && (p.label === "seat-a" || p.profileKey?.includes("seat-a")));
    expect(seatACards).toHaveLength(1);
    expect(seatACards[0]!.status).toBe("ok");
    expect(seatACards[0]!.todayUsd).toBe(42.5);
    expect(seatACards[0]!.thirtyDaysUsd).toBe(1470.25);
    expect(seatACards[0]!.planLabel).toBe("Max 20x");
    expect(seatACards[0]!.windows.map((w) => w.remainingPercent)).toEqual([82, 66, 90]);
    expect(seatACards[0]!.message).toBeUndefined();

    const codexWorkCards = assembled.filter((p) => p.provider === "codex" && p.label === "codex-work");
    expect(codexWorkCards).toHaveLength(1);
    expect(codexWorkCards[0]!.todayUsd).toBe(9.2);
    expect(codexWorkCards[0]!.thirtyDaysUsd).toBe(120.5);
    expect(codexWorkCards[0]!.windows.map((w) => w.remainingPercent)).toEqual([80, 55]);

    // 2. Empty unauthed default Claude card is pruned because discovered seats have live windows/spend!
    expect(assembled.some((p) => p.provider === "claude" && (p.profileKey ?? "default") === "default")).toBe(false);
    // 3. Antigravity studio card from custom command also came through cleanly!
    expect(assembled.some((p) => p.provider === "agy" && p.label === "agy-studio")).toBe(true);
  });

  it("spawns detached background spend catch-up worker via __filename, clears lock, and populates cache", async () => {
    const tmp = makeTempDir("adari-remote-spend-bg-");
    const cacheDir = path.join(tmp, ".cache", "adari");
    const scriptPath = path.join(cacheDir, "usage-spend-v2.cjs");
    const lockPath = path.join(cacheDir, "usage-spend.lock");
    const projDir = path.join(tmp, ".claude", "projects", "proj-bg");
    fs.mkdirSync(cacheDir, { recursive: true });
    fs.mkdirSync(projDir, { recursive: true });
    fs.writeFileSync(scriptPath, REMOTE_SPEND_NODE_SCRIPT + "\n", { mode: 0o600 });

    const todayIso = new Date().toISOString();
    for (const id of ["f1", "f2", "f3"]) {
      fs.writeFileSync(
        path.join(projDir, `${id}.jsonl`),
        JSON.stringify({
          type: "assistant",
          timestamp: todayIso,
          message: {
            id,
            model: "claude-opus-5-5",
            usage: { input_tokens: 250_000, output_tokens: 50_000, cache_read_input_tokens: 0, cache_creation_input_tokens: 0 },
          },
        }) + "\n",
      );
    }

    // Foreground run with budgetMs: -1 forces immediate partial return and spawns detached background worker via __filename.
    const fgCfg = {
      enabled: { claude: true, codex: false, grok: false, cursor: false, agy: false },
      extraProfiles: [],
      profileScanDirs: [],
      budgetMs: -1,
    };
    const fgOut = execFileSync(process.execPath, [scriptPath, JSON.stringify(fgCfg)], {
      env: { ...process.env, HOME: tmp },
      encoding: "utf8",
    });
    const fgParsed = parseRemoteSpendJson(fgOut);
    expect(fgParsed.partial).toEqual({ filesDone: 0, filesTotal: 3 });

    // Poll until detached background worker finishes, populates cache with all 3 files, and removes lockPath.
    const cachePath = path.join(cacheDir, "usage-spend-cache-v1.json");
    const deadline = Date.now() + 8_000;
    let cacheReady = false;
    while (Date.now() < deadline) {
      if (!fs.existsSync(lockPath) && fs.existsSync(cachePath)) {
        try {
          const raw = JSON.parse(fs.readFileSync(cachePath, "utf8")) as { files?: Record<string, unknown> };
          if (raw.files && Object.keys(raw.files).length === 3) {
            cacheReady = true;
            break;
          }
        } catch {
          // Writer mid-flush; retry.
        }
      }
      await new Promise((r) => setTimeout(r, 80));
    }
    expect(cacheReady).toBe(true);
    expect(fs.existsSync(lockPath)).toBe(false);
    expect(fs.existsSync(scriptPath)).toBe(true);

    // Re-running now reads all 3 files straight from cache with partial === undefined and full $6.00 total!
    const nextOut = execFileSync(
      process.execPath,
      [scriptPath, JSON.stringify({ ...fgCfg, budgetMs: 4_500 })],
      { env: { ...process.env, HOME: tmp }, encoding: "utf8" },
    );
    const nextParsed = parseRemoteSpendJson(nextOut);
    expect(nextParsed.partial).toBeUndefined();
    expect(nextParsed.profiles).toHaveLength(1);
    expect(nextParsed.profiles[0]!.todayUsd).toBe(6);
  });

  it("hides empty unauthed default cards for Claude and Codex when discovered seats exist, and keeps them otherwise", () => {
    const baseWindow: UsageWindow = {
      id: "w1",
      label: "Session",
      windowKind: "5h",
      remainingPercent: 80,
      usedPercent: 20,
    };
    const cards: UsageProviderSnapshot[] = [
      {
        id: "mini:claude",
        provider: "claude",
        label: "Claude",
        hostId: "mini",
        profileKey: "default",
        checkedAt: "2026-12-07T12:00:00Z",
        status: "unavailable",
        message: "Live quota unavailable",
        windows: [],
      },
      {
        id: "mini:claude:scan:s1:seat-a",
        provider: "claude",
        label: "seat-a",
        hostId: "mini",
        profileKey: "scan:s1:seat-a",
        checkedAt: "2026-12-07T12:00:00Z",
        status: "ok",
        windows: [baseWindow],
      },
      {
        id: "mini:codex",
        provider: "codex",
        label: "Codex",
        hostId: "mini",
        profileKey: "default",
        checkedAt: "2026-12-07T12:00:00Z",
        status: "unavailable",
        windows: [],
      },
      {
        id: "mini:codex:work",
        provider: "codex",
        label: "Work",
        hostId: "mini",
        profileKey: "work",
        checkedAt: "2026-12-07T12:00:00Z",
        status: "ok",
        windows: [],
        thirtyDaysUsd: 45,
      },
      // Separate host with NO discovered seats: empty default card MUST stay visible!
      {
        id: "box2:claude",
        provider: "claude",
        label: "Claude",
        hostId: "box2",
        profileKey: "default",
        checkedAt: "2026-12-07T12:00:00Z",
        status: "unavailable",
        message: "Sign in to Claude on this host",
        windows: [],
      },
    ];

    const pruned = pruneEmptyDefaultProviders(cards);
    expect(pruned.map((c) => c.id)).toEqual(["mini:claude:scan:s1:seat-a", "mini:codex:work", "box2:claude"]);
  });

  it("keeps TS REMOTE_SPEND_NODE_SCRIPT and Swift UsageRemoteProbe.remoteSpendNodeScript byte-for-byte identical", () => {
    const swiftPath = path.resolve(__dirname, "../../Sources/HerdrKit/UsageQuota.swift");
    const swiftSrc = fs.readFileSync(swiftPath, "utf8");
    const match = swiftSrc.match(/public static let remoteSpendNodeScript = #"""\n([\s\S]*?)\n"""#/);
    expect(match).not.toBeNull();
    expect(match![1]).toBe(REMOTE_SPEND_NODE_SCRIPT);
  });
});

describe("Usage Live r1: Codex app-server live probe, top-level keyed maps, Claude signed-out, detail rows", () => {
  it("parses codex app-server account/rateLimits/read with windows, prolite plan, credits USD, unlimited, reset credits, individualLimit, and limitId filtering", () => {
    const checkedAt = "2026-12-07T12:00:00Z";
    const dec11Epoch = Math.floor(Date.parse("2026-12-11T08:00:00Z") / 1000);
    const dec20Epoch = Math.floor(Date.parse("2026-12-20T08:00:00Z") / 1000);
    const dec09Epoch = Math.floor(Date.parse("2026-12-09T08:00:00Z") / 1000);

    const liveStream = [
      JSON.stringify({ jsonrpc: "2.0", id: 1, result: { userAgent: "codex-cli/0.118.0" } }),
      JSON.stringify({
        jsonrpc: "2.0",
        id: 2,
        result: {
          ordinaryUsageAllowed: true,
          rateLimits: {
            limitId: "gpt-5.3-codex-spark",
            primary: { usedPercent: 99, windowDurationMins: 300, resetsAt: 1796662800 },
          },
          rateLimitsByLimitId: {
            "gpt-5.3-codex-spark": {
              limitId: "gpt-5.3-codex-spark",
              primary: { usedPercent: 99, windowDurationMins: 300, resetsAt: 1796662800 },
            },
            codex: {
              limitId: "codex",
              planType: "prolite",
              primary: { usedPercent: 22, windowDurationMins: 300, resetsAt: 1796662800 },
              secondary: { usedPercent: 48, windowDurationMins: 10080, resetsAt: 1797033600 },
              individualLimit: { remainingPercent: 74, resetsAt: 1798761600 },
              credits: { hasCredits: true, unlimited: false, balance: "60465" },
            },
          },
          rateLimitResetCredits: {
            availableCount: 2,
            credits: [
              { status: "used", expiresAt: dec09Epoch },
              { status: "available", expiresAt: dec20Epoch },
              { status: "available", expiresAt: dec11Epoch },
            ],
          },
        },
      }),
    ].join("\n");

    const snap = parseCodexAppServerRateLimits(liveStream, {
      id: "mini:codex",
      label: "Codex",
      hostId: "mini",
      hostLabel: "Mac mini",
      profileKey: "default",
      checkedAt,
    });
    expect(snap).not.toBeNull();
    expect(snap!.status).toBe("ok");
    expect(snap!.planLabel).toBe("Pro Lite");
    expect(snap!.windows.map((w) => [w.label, w.windowKind, w.remainingPercent])).toEqual([
      ["Five Hour Limit", "5h", 78],
      ["Weekly Limit", "weekly", 52],
      ["Monthly credit limit", "other", 74],
    ]);
    expect(snap!.extraUsageLabel).toBe("Credits: 60,465 (~$2,419)");
    expect(snap!.resetCreditsCount).toBe(2);
    expect(snap!.detailRows).toEqual([
      { label: "Credits", value: "60,465 (~$2,419)" },
      { label: "Reset credits", value: "2 available · exp Dec 11" },
    ]);
    // No duplicate rows from resolveDetailRows.
    expect(resolveDetailRows(snap!)).toEqual(snap!.detailRows);
    expect(isPositiveDetailRow(snap!.detailRows![0]!)).toBe(true);
    expect(isPositiveDetailRow(snap!.detailRows![1]!)).toBe(true);

    // Small credit balance (< $100) uses two decimals.
    const smallBalanceStream = JSON.stringify({
      jsonrpc: "2.0",
      id: 2,
      result: {
        rateLimits: {
          limitId: "codex",
          planType: "free",
          primary: { usedPercent: 30, resetsAt: 1798761600 },
          credits: { hasCredits: true, unlimited: false, balance: 500 },
        },
      },
    });
    const smallSnap = parseCodexAppServerRateLimits(smallBalanceStream, { checkedAt });
    expect(smallSnap).not.toBeNull();
    expect(smallSnap!.planLabel).toBe("Free");
    expect(smallSnap!.windows[0]!.label).toBe("Monthly Limit");
    expect(smallSnap!.detailRows).toEqual([{ label: "Credits", value: "500 (~$20.00)" }]);

    // Unlimited credits without windows still yields a clean ok snapshot.
    const unlimitedStream = JSON.stringify({
      jsonrpc: "2.0",
      id: 2,
      result: {
        rateLimits: {
          planType: "enterprise",
          credits: { hasCredits: true, unlimited: true },
        },
      },
    });
    const unlimitedSnap = parseCodexAppServerRateLimits(unlimitedStream, { checkedAt });
    expect(unlimitedSnap).not.toBeNull();
    expect(unlimitedSnap!.planLabel).toBe("Enterprise");
    expect(unlimitedSnap!.detailRows).toEqual([{ label: "Credits", value: "Unlimited" }]);
    expect(isPositiveDetailRow(unlimitedSnap!.detailRows![0]!)).toBe(true);

    // Non-codex limitId only is ignored cleanly.
    const nonCodexOnly = JSON.stringify({
      jsonrpc: "2.0",
      id: 2,
      result: {
        rateLimits: {
          limitId: "gpt-5.3-codex-spark",
          primary: { usedPercent: 50, windowDurationMins: 300 },
        },
        rateLimitsByLimitId: {
          "gpt-5.3-codex-spark": {
            limitId: "gpt-5.3-codex-spark",
            primary: { usedPercent: 50, windowDurationMins: 300 },
          },
        },
      },
    });
    expect(parseCodexAppServerRateLimits(nonCodexOnly, { checkedAt })).toBeNull();
  });

  it("prefers live codex app-server probe over older JSONL tail while preserving REMOTE_SPEND", () => {
    const token = "11223344556677889900";
    const script = buildUsageProbeScript(token, { hostId: "mini", includeRemoteSpend: true });
    expect(script).toContain("app-server");
    expect(script).toContain("account/rateLimits/read");
    expect(script).toContain(`#adari-usage-codex-live-${token}`);

    const m = usageProbeMarkers(token);
    const liveResp = JSON.stringify({
      jsonrpc: "2.0",
      id: 2,
      result: {
        rateLimitsByLimitId: {
          codex: {
            limitId: "codex",
            planType: "pro",
            primary: { usedPercent: 10, windowDurationMins: 300, resetsAt: 1796662800 },
            secondary: { usedPercent: 25, windowDurationMins: 10080, resetsAt: 1797033600 },
            credits: { hasCredits: true, balance: "1000" },
          },
        },
      },
    });
    const staleTailLine = JSON.stringify({
      type: "event_msg",
      payload: {
        type: "token_count",
        rate_limits: {
          limit_id: "codex",
          primary: { used_percent: 88, window_minutes: 300, resets_at: 1796650000 },
          secondary: { used_percent: 91, window_minutes: 10080, resets_at: 1797000000 },
        },
      },
    });

    const framed = [
      m.begin,
      `${m.agyMode} missing`,
      `${m.agyExit} 127`,
      `${m.codexLive} default\tCodex\t0`,
      liveResp,
      `${m.codexTail} default\tCodex\t1796600000`,
      staleTailLine,
      m.remoteSpend,
      JSON.stringify({
        schemaVersion: 1,
        profiles: [
          {
            provider: "codex",
            profileKey: "default",
            profileLabel: "Codex",
            todayUsd: 18.5,
            yesterdayUsd: 12.0,
            thirtyDaysUsd: 410.25,
            tokens30d: 9_200_000,
            daily: [],
          },
        ],
      }),
      m.versions,
      "codex=0.118.0",
      m.end,
    ].join("\n");

    const parsed = parseUsageProbeOutput(framed, token);
    expect(parsed).not.toBeNull();
    expect(parsed!.codexLive).toHaveLength(1);

    const assembled = assembleHostProvidersFromProbe(
      parsed!,
      {
        hostId: "mini",
        hostLabel: "Mac mini",
        checkedAt: "2026-12-07T12:00:00Z",
        nowMs: Date.parse("2026-12-07T12:00:00Z"),
      },
      defaultUsageDeckPrefs(),
    );
    const codexCards = assembled.filter((p) => p.provider === "codex");
    expect(codexCards).toHaveLength(1);
    const codex = codexCards[0]!;
    // Live windows win over stale JSONL tail (90% remaining vs 12% stale).
    expect(codex.windows.map((w) => w.remainingPercent)).toEqual([90, 75]);
    expect(codex.planLabel).toBe("Pro");
    expect(codex.detailRows).toEqual([{ label: "Credits", value: "1,000 (~$40.00)" }]);
    // Spend from REMOTE_SPEND is preserved cleanly.
    expect(codex.todayUsd).toBe(18.5);
    expect(codex.thirtyDaysUsd).toBe(410.25);
  });

  it("runs spawnCodexLiveProber against a real Node subprocess and falls back to JSONL tail on failure in UsageService", async () => {
    const tmp = makeTempDir("adari-codex-live-");
    const fakeServerPath = path.join(tmp, "fake-codex-app-server.mjs");
    fs.writeFileSync(
      fakeServerPath,
      [
        'import readline from "node:readline";',
        'const rl = readline.createInterface({ input: process.stdin });',
        'rl.on("line", (line) => {',
        '  const req = JSON.parse(line);',
        '  if (req.id === 1 && req.method === "initialize") {',
        '    process.stdout.write(JSON.stringify({ jsonrpc: "2.0", id: 1, result: { ok: true } }) + "\\n");',
        '  } else if (req.id === 2 && req.method === "account/rateLimits/read") {',
        '    process.stdout.write(JSON.stringify({',
        '      jsonrpc: "2.0", id: 2, result: {',
        '        rateLimits: {',
        '          limitId: "codex",',
        '          planType: process.env.CODEX_HOME ? "team" : "prolite",',
        '          primary: { usedPercent: 15, windowDurationMins: 300, resetsAt: 1796662800 },',
        '          secondary: { usedPercent: 35, windowDurationMins: 10080, resetsAt: 1797033600 },',
        '          credits: { hasCredits: true, balance: "2500" }',
        '        }',
        '      }',
        '    }) + "\\n");',
        '  }',
        '});',
      ].join("\n"),
      "utf8",
    );

    const prober = spawnCodexLiveProber({ command: process.execPath, args: [fakeServerPath] });
    const rawDefault = await prober.probe({ timeoutMs: 5_000 });
    expect(rawDefault).not.toBeNull();
    const parsedDefault = parseCodexAppServerRateLimits(rawDefault, { checkedAt: "2026-12-07T12:00:00Z" });
    expect(parsedDefault?.planLabel).toBe("Pro Lite");
    expect(parsedDefault?.windows.map((w) => w.remainingPercent)).toEqual([85, 65]);
    expect(parsedDefault?.detailRows).toEqual([{ label: "Credits", value: "2,500 (~$100)" }]);

    const customHome = path.join(tmp, "work-codex");
    fs.mkdirSync(customHome, { recursive: true });
    const rawWork = await prober.probe({ configDir: customHome, timeoutMs: 5_000 });
    const parsedWork = parseCodexAppServerRateLimits(rawWork, { checkedAt: "2026-12-07T12:00:00Z" });
    expect(parsedWork?.planLabel).toBe("Team");

    // Verify UsageService: live prober replaces older JSONL tail while keeping spend, and failed prober falls back to JSONL tail.
    const codexSessDir = path.join(tmp, "sessions");
    fs.mkdirSync(codexSessDir, { recursive: true });
    fs.writeFileSync(
      path.join(codexSessDir, "rollout-old.jsonl"),
      JSON.stringify({
        type: "event_msg",
        payload: {
          type: "token_count",
          rate_limits: {
            limit_id: "codex",
            primary: { used_percent: 70, window_minutes: 300, resets_at: 1796650000 },
            secondary: { used_percent: 80, window_minutes: 10080, resets_at: 1797000000 },
          },
        },
      }) + "\n",
      "utf8",
    );

    const localMacRunner: RemoteCommandRunner = {
      async run(cmd: RemoteCommand): Promise<RemoteCommandOutput> {
        const match = cmd.text.match(/#adari-usage-begin-([0-9a-f]+)/);
        const token = match?.[1] ?? "00000000000000000000";
        const m = usageProbeMarkers(token);
        const stdout = [
          m.begin,
          `${m.agyMode} missing`,
          `${m.agyExit} 127`,
          `${m.codexTail} default\tCodex\t1796600000`,
          fs.readFileSync(path.join(codexSessDir, "rollout-old.jsonl"), "utf8").trim(),
          m.versions,
          "codex=0.118.0",
          m.end,
        ].join("\n");
        return { bytes: encoder.encode(stdout), truncated: false };
      },
    };
    const backend = makeBackend(localMacRunner);
    const hostSource: UsageHostSource = {
      list: () => [makeHostView("this-mac", "This Mac", "connected")],
      backend: () => backend,
    };

    const spendScanner = {
      scan: async () => [
        {
          provider: "codex" as const,
          profileKey: "default",
          profileLabel: "Codex",
          todayUsd: 9.75,
          yesterdayUsd: 4.5,
          thirtyDaysUsd: 185.0,
          tokens30d: 4_000_000,
          daily: [],
        },
      ],
      recordQuotaWindow: () => undefined,
      quotaHistoryFor: () => [],
      flush: () => undefined,
    } as unknown as UsageSpendScanner;

    const noopClaudeProber: ClaudeHeadlessProber = {
      async probe() {
        return "";
      },
    };

    const svcLive = new UsageService({
      hosts: hostSource,
      settings: memoryUsageSettings(),
      claudeProber: noopClaudeProber,
      codexLiveProber: prober,
      spendScanner,
      now: () => Date.parse("2026-12-07T12:00:00Z"),
    });
    const snapLive = await svcLive.snapshot({ force: true });
    const liveCard = snapLive.providers.find((p) => p.provider === "codex");
    expect(liveCard).toBeDefined();
    expect(liveCard!.windows.map((w) => w.remainingPercent)).toEqual([85, 65]);
    expect(liveCard!.planLabel).toBe("Pro Lite");
    expect(liveCard!.detailRows).toEqual([{ label: "Credits", value: "2,500 (~$100)" }]);
    expect(liveCard!.todayUsd).toBe(9.75);
    expect(liveCard!.thirtyDaysUsd).toBe(185.0);
    expect(liveCard!.cliVersion).toBe("codex 0.118.0");

    // Failing prober falls back seamlessly to JSONL tail (30% / 20% remaining).
    const failingProber: CodexLiveProber = {
      async probe() {
        throw new Error("codex app-server unavailable");
      },
    };
    const svcFallback = new UsageService({
      hosts: hostSource,
      settings: memoryUsageSettings(),
      claudeProber: noopClaudeProber,
      codexLiveProber: failingProber,
      spendScanner,
      now: () => Date.parse("2026-12-07T12:00:00Z"),
    });
    const snapFallback = await svcFallback.snapshot({ force: true });
    const fallbackCard = snapFallback.providers.find((p) => p.provider === "codex");
    expect(fallbackCard).toBeDefined();
    expect(fallbackCard!.windows.map((w) => w.remainingPercent)).toEqual([30, 20]);
    expect(fallbackCard!.todayUsd).toBe(9.75);
  });

  it("parses top-level keyed multi-account map JSON ignoring lanes/meta and smart-merges onto scanned profile cards preserving spend", () => {
    const checkedAt = "2026-12-07T12:00:00Z";
    const topLevelMapJson = JSON.stringify({
      "seat-a": {
        plan: "max_20x",
        email: "seat-a@example.com",
        five_hour: 18,
        resets_at: "2026-12-07T16:00:00Z",
        weekly: { all: 34, sonnet: 12 },
        read_at: "2026-12-07T11:58:00Z",
        extra_usage: { used: 12.5, limit: 50 },
        reset_credits: 2,
      },
      "seat-b": {
        five_hour: { used_percent: 42, resets_at: "2026-12-07T15:30:00Z" },
        weekly: { all: { used_percent: 61 } },
        expired: true,
      },
      lanes: {
        primary: "seat-a",
        backup: "seat-b",
      },
      meta: {
        version: 2,
      },
      updatedAt: "2026-12-07T11:59:00Z",
    });

    const cards = parseUsageFeedJson(topLevelMapJson, checkedAt, "claude");
    expect(cards.map((c) => c.profileKey)).toEqual(["seat-a", "seat-b"]);
    const seatA = cards[0]!;
    expect(seatA.provider).toBe("claude");
    expect(seatA.planLabel).toBe("Max 20x");
    expect(seatA.windows.map((w) => [w.label, w.remainingPercent])).toEqual([
      ["Session", 82],
      ["Weekly", 66],
      ["Sonnet weekly", 88],
    ]);
    expect(seatA.extraUsageLabel).toBe("Extra Usage: $12.50 / $50.00");
    expect(seatA.resetCreditsCount).toBe(2);
    expect(seatA.dataUpdatedAt).toBe("2026-12-07T11:58:00.000Z");

    const seatB = cards[1]!;
    expect(seatB.stale).toBe(true);
    expect(seatB.message).toBe("Session expired; sign in again to refresh live quota.");
    expect(seatB.windows.map((w) => w.remainingPercent)).toEqual([58, 39]);

    // Smart merge onto scanned profile card preserves REMOTE_SPEND with zero duplicate cards.
    const token = "aabbccddeeff00112233";
    const m = usageProbeMarkers(token);
    const framed = [
      m.begin,
      `${m.agyMode} missing`,
      `${m.agyExit} 127`,
      `${m.claudeQuota} scan:s1:seat-a\tseat-a\t1`,
      "Error: macOS keychain is locked",
      m.remoteSpend,
      JSON.stringify({
        schemaVersion: 1,
        profiles: [
          {
            provider: "claude",
            profileKey: "scan:s1:seat-a",
            profileLabel: "seat-a",
            todayUsd: 55.25,
            yesterdayUsd: 40.0,
            thirtyDaysUsd: 1290.5,
            tokens30d: 14_000_000,
            daily: [],
          },
        ],
      }),
      `${m.customCmd} cmd1\tPool Status\tclaude\t0`,
      topLevelMapJson,
      m.versions,
      "claude=2.1.322",
      m.end,
    ].join("\n");

    const parsed = parseUsageProbeOutput(framed, token);
    expect(parsed).not.toBeNull();
    const assembled = assembleHostProvidersFromProbe(
      parsed!,
      {
        hostId: "mini",
        hostLabel: "Mac mini",
        checkedAt,
        nowMs: Date.parse(checkedAt),
      },
      defaultUsageDeckPrefs(),
    );
    const seatACards = assembled.filter((c) => c.provider === "claude" && (c.label === "seat-a" || c.profileKey?.includes("seat-a")));
    expect(seatACards).toHaveLength(1);
    expect(seatACards[0]!.todayUsd).toBe(55.25);
    expect(seatACards[0]!.thirtyDaysUsd).toBe(1290.5);
    expect(seatACards[0]!.windows.map((w) => w.remainingPercent)).toEqual([82, 66, 88]);
    expect(seatACards[0]!.message).toBeUndefined();
  });

  it("distinguishes Claude tokenSource none (signed-out + pruned on this-mac) vs local API-key vs remote SSH, and sends skipBehaviors + --setting-sources user", async () => {
    const checkedAt = "2026-12-07T12:00:00Z";
    const signedOutStream = [
      JSON.stringify({
        type: "control_response",
        response: {
          subtype: "success",
          request_id: "i1",
          response: { account: { tokenSource: "none" } },
        },
      }),
      JSON.stringify({
        type: "control_response",
        response: {
          subtype: "success",
          request_id: "u1",
          response: { rate_limits_available: false, rate_limits: null },
        },
      }),
    ].join("\n");

    const signedOutLocal = parseClaudeHeadlessUsage(signedOutStream, {
      id: "this-mac:claude",
      label: "Claude",
      hostId: "this-mac",
      hostLabel: "This Mac",
      profileKey: "default",
      checkedAt,
    });
    expect(signedOutLocal).not.toBeNull();
    expect(signedOutLocal!.status).toBe("unavailable");
    expect(signedOutLocal!.message).toBe("Not signed in to Claude on this host.");

    // Pruned on this-mac when another provider is active.
    const activeCodex: UsageProviderSnapshot = {
      id: "this-mac:codex",
      provider: "codex",
      label: "Codex",
      hostId: "this-mac",
      profileKey: "default",
      checkedAt,
      status: "ok",
      windows: [{ id: "w1", label: "Five Hour Limit", windowKind: "5h", remainingPercent: 90, usedPercent: 10 }],
    };
    const pruned = pruneEmptyDefaultProviders([signedOutLocal!, activeCodex]);
    expect(pruned.map((c) => c.id)).toEqual(["this-mac:codex"]);
    // Kept when no other provider is active on this-mac.
    expect(pruneEmptyDefaultProviders([signedOutLocal!]).map((c) => c.id)).toEqual(["this-mac:claude"]);

    // Local API-key / unsupported plan login does NOT blame SSH Keychain.
    const apiKeyStream = [
      JSON.stringify({
        type: "control_response",
        response: {
          subtype: "success",
          request_id: "i1",
          response: { account: { tokenSource: "apiKey" } },
        },
      }),
      JSON.stringify({
        type: "control_response",
        response: {
          subtype: "success",
          request_id: "u1",
          response: { rate_limits_available: false, rate_limits: null },
        },
      }),
    ].join("\n");
    const localUnavailable = parseClaudeHeadlessUsage(apiKeyStream, {
      id: "this-mac:claude",
      label: "Claude",
      hostId: "this-mac",
      hostLabel: "This Mac",
      checkedAt,
    });
    expect(localUnavailable!.message).toBe("Live quota unavailable for this Claude login (API key or unsupported plan).");
    expect(localUnavailable!.message).not.toContain("SSH");

    // Remote host keeps the SSH Keychain hint.
    const remoteUnavailable = parseClaudeHeadlessUsage(apiKeyStream, {
      id: "mini:claude",
      label: "Claude",
      hostId: "mini",
      hostLabel: "Mac mini",
      checkedAt,
    });
    expect(remoteUnavailable!.message).toBe("Live quota unavailable in this session (macOS Keychain locked over SSH or API-key login).");

    // Subprocess check on spawnClaudeHeadlessProber args & u1 skipBehaviors payload.
    const tmp = makeTempDir("adari-claude-flags-");
    const fakeClaude = path.join(tmp, "fake-claude.mjs");
    const argsCapture = path.join(tmp, "captured.json");
    fs.writeFileSync(
      fakeClaude,
      [
        'import fs from "node:fs";',
        'import readline from "node:readline";',
        `const outFile = ${JSON.stringify(argsCapture)};`,
        'const requests = [];',
        'const rl = readline.createInterface({ input: process.stdin });',
        'rl.on("line", (line) => {',
        '  const req = JSON.parse(line);',
        '  requests.push(req);',
        '  if (req.request_id === "i1") {',
        '    process.stdout.write(JSON.stringify({ type: "control_response", response: { subtype: "success", request_id: "i1", response: { account: { tokenSource: "none" } } } }) + "\\n");',
        '  } else if (req.request_id === "u1") {',
        '    fs.writeFileSync(outFile, JSON.stringify({ argv: process.argv.slice(2), requests }), "utf8");',
        '    process.stdout.write(JSON.stringify({ type: "control_response", response: { subtype: "success", request_id: "u1", response: { rate_limits_available: false } } }) + "\\n");',
        '  }',
        '});',
      ].join("\n"),
      "utf8",
    );
    const claudeProber = spawnClaudeHeadlessProber({ command: process.execPath, args: [fakeClaude] });
    const streamOut = await claudeProber.probe({ timeoutMs: 5_000 });
    expect(streamOut).toContain("tokenSource");
    const captured = JSON.parse(fs.readFileSync(argsCapture, "utf8")) as {
      argv: string[];
      requests: Array<{ request_id?: string; request?: Record<string, unknown> }>;
    };
    const u1 = captured.requests.find((r) => r.request_id === "u1");
    expect(u1?.request?.skip_behaviors).toBe(true);
    expect(u1?.request?.skipBehaviors).toBe(true);
  });

  it("preserves weekly.all and model-scoped weekly windows even when is_active is false in deterministic order", () => {
    const checkedAt = "2026-12-08T12:00:00Z";
    const feedJson = JSON.stringify({
      accounts: {
        "seat-a": {
          provider: "claude",
          label: "seat-a",
          five_hour: { utilization: 12, resets_at: "2026-12-08T16:00:00Z", is_active: true },
          weekly: {
            all: { utilization: 32, resets_at: "2026-12-12T00:00:00Z", is_active: false },
            sonnet: { utilization: 18, resets_at: "2026-12-12T00:00:00Z", is_active: false },
            fable: { utilization: 99, resets_at: "2026-12-10T06:00:00Z", is_active: false },
            opus: { utilization: 45, resets_at: "2026-12-12T00:00:00Z", is_active: true },
          },
        },
        "seat-b": {
          provider: "claude",
          label: "seat-b",
          five_hour: { utilization: 5, resets_at: "2026-12-08T16:00:00Z", is_active: false },
          weekly: {
            all: { utilization: 60, resets_at: "2026-12-12T00:00:00Z", is_active: false },
            fable: { utilization: 80, resets_at: "2026-12-10T06:00:00Z", is_active: false },
          },
        },
      },
    });

    const cards = parseUsageFeedJson(feedJson, checkedAt);
    expect(cards).toHaveLength(2);

    const seatA = cards.find((c) => c.label === "seat-a")!;
    expect(seatA.windows.map((w) => w.label)).toEqual([
      "Session",
      "Weekly",
      "Fable weekly",
      "Opus weekly",
      "Sonnet weekly",
    ]);
    expect(seatA.windows.map((w) => w.remainingPercent)).toEqual([88, 68, 1, 55, 82]);

    const seatB = cards.find((c) => c.label === "seat-b")!;
    expect(seatB.windows.map((w) => w.label)).toEqual(["Session", "Weekly", "Fable weekly"]);
    expect(seatB.windows.map((w) => w.remainingPercent)).toEqual([95, 40, 20]);
  });
});
