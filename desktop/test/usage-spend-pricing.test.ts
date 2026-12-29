import { execFileSync } from "node:child_process";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";

import { afterEach, describe, expect, it } from "vitest";

import {
  decodeAgyGenMetadata,
  estimateTokenUsageCostUsd,
  estimateTokenUsageWithSavings,
  hasFastModelSuffix,
  resolveStaticModelPrice,
  STATIC_MODEL_PRICES,
  UsageSpendScanner,
} from "../src/main/usage-spend";
import { parseRemoteSpendJson, REMOTE_SPEND_NODE_SCRIPT } from "../src/shared/usage-quota";

const tempDirs: string[] = [];

function makeTempDir(prefix: string): string {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), prefix));
  tempDirs.push(dir);
  return dir;
}

afterEach(() => {
  while (tempDirs.length > 0) {
    const dir = tempDirs.pop()!;
    try {
      fs.rmSync(dir, { recursive: true, force: true });
    } catch {
      // Ignore temp cleanup errors.
    }
  }
});

function runRemoteSpend(homeDir: string, enabled: Record<string, boolean>): ReturnType<typeof parseRemoteSpendJson> {
  const out = execFileSync(
    process.execPath,
    [
      "-e",
      REMOTE_SPEND_NODE_SCRIPT,
      JSON.stringify({ enabled, extraProfiles: [], profileScanDirs: [], spawnBg: false }),
    ],
    { env: { ...process.env, HOME: homeDir }, encoding: "utf8" },
  );
  return parseRemoteSpendJson(out);
}

describe("Usage spend pricing table, model resolution, and long-context/cache-write math", () => {
  it("resolves gpt-6.3-astra, gpt-6.2-astra, gpt-6 family fallbacks, claude-fable-5-2, and Gemini 4 rates", () => {
    // OpenAI / Codex gpt-6 Astra, Luna, and Sol resolution
    expect(resolveStaticModelPrice("gpt-6.3-astra")).toEqual(STATIC_MODEL_PRICES["gpt-6.3-astra"]);
    expect(resolveStaticModelPrice("gpt-6.2-astra")).toEqual(STATIC_MODEL_PRICES["gpt-6.2-astra"]);
    expect(resolveStaticModelPrice("gpt-6.4-astra")).toEqual(STATIC_MODEL_PRICES["gpt-6.3-astra"]);
    expect(resolveStaticModelPrice("openai/gpt-6.3-astra-high")).toEqual(STATIC_MODEL_PRICES["gpt-6.3-astra"]);
    expect(resolveStaticModelPrice("gpt-6.2-luna")).toEqual(STATIC_MODEL_PRICES["gpt-6-luna"]);
    expect(resolveStaticModelPrice("gpt-6.2-sol")).toEqual(STATIC_MODEL_PRICES["gpt-6.1-sol"]);

    // Verify gpt-6.3-astra rates below and above 272k threshold
    // Below 272k: 100k input (50k cached) + 50k output = 0.05*8 + 0.05*0.4 + 0.05*40 = 0.4 + 0.02 + 2.0 = $2.42
    expect(
      estimateTokenUsageCostUsd("gpt-6.3-astra", {
        inputTokens: 100_000,
        cacheReadTokens: 50_000,
        outputTokens: 50_000,
      }),
    ).toBeCloseTo(2.42, 6);

    // Above 272k: 300k input (200k cached) + 100k output + 50k cache write
    // = 0.1*16 + 0.2*0.8 + 0.1*60 + 0.05*20 = 1.6 + 0.16 + 6.0 + 1.0 = $8.76
    expect(
      estimateTokenUsageCostUsd("gpt-6.3-astra", {
        inputTokens: 300_000,
        cacheReadTokens: 200_000,
        outputTokens: 100_000,
        cacheCreationTokens: 50_000,
      }),
    ).toBeCloseTo(8.76, 6);

    // gpt-6-luna above 272k: 300k input (0 cached) + 100k output + 100k cache write
    // = 0.3*0.2 + 0.1*0.75 + 0.1*0.25 = 0.06 + 0.075 + 0.025 = $0.16
    expect(
      estimateTokenUsageCostUsd("gpt-6-luna", {
        inputTokens: 300_000,
        outputTokens: 100_000,
        cacheCreationTokens: 100_000,
      }),
    ).toBeCloseTo(0.16, 6);

    // Claude Opus 5.6 and Sonnet 5.6 explicit, dot-normalized, fast mode, and family fallbacks
    expect(resolveStaticModelPrice("claude-opus-5-6")).toEqual(STATIC_MODEL_PRICES["claude-opus-5-6"]);
    expect(resolveStaticModelPrice("claude-opus-5.6")).toEqual(STATIC_MODEL_PRICES["claude-opus-5-6"]);
    expect(resolveStaticModelPrice("claude-opus-5-9")).toEqual(STATIC_MODEL_PRICES["claude-opus-5-6"]);
    expect(resolveStaticModelPrice("claude-sonnet-5-6")).toEqual(STATIC_MODEL_PRICES["claude-sonnet-5-6"]);
    expect(resolveStaticModelPrice("claude-sonnet-5.6")).toEqual(STATIC_MODEL_PRICES["claude-sonnet-5-6"]);
    expect(resolveStaticModelPrice("claude-sonnet-5-9")).toEqual(STATIC_MODEL_PRICES["claude-sonnet-5-6"]);
    expect(
      estimateTokenUsageCostUsd("claude-opus-5-6", {
        inputTokens: 1_000_000,
        outputTokens: 1_000_000,
        cacheReadTokens: 1_000_000,
        cacheCreation5mTokens: 1_000_000,
        cacheCreation1hTokens: 1_000_000,
        cacheReadIsInputSubset: false,
      }),
    ).toBeCloseTo(37.2, 6);
    expect(
      estimateTokenUsageCostUsd("claude-opus-5-6-fast", {
        inputTokens: 1_000_000,
        outputTokens: 1_000_000,
        cacheReadIsInputSubset: false,
      }),
    ).toBeCloseTo(48, 6);
    expect(
      estimateTokenUsageCostUsd("claude-sonnet-5-6", {
        inputTokens: 1_000_000,
        outputTokens: 1_000_000,
        cacheReadTokens: 1_000_000,
        cacheCreation5mTokens: 1_000_000,
        cacheCreation1hTokens: 1_000_000,
        cacheReadIsInputSubset: false,
      }),
    ).toBeCloseTo(18.6, 6);

    // Claude Fable 5.2 explicit, dot-normalized, and family fallback
    expect(resolveStaticModelPrice("claude-fable-5-2")).toEqual(STATIC_MODEL_PRICES["claude-fable-5-2"]);
    expect(resolveStaticModelPrice("claude-fable-5.2")).toEqual(STATIC_MODEL_PRICES["claude-fable-5-2"]);
    expect(resolveStaticModelPrice("claude-fable-5-9")).toEqual(STATIC_MODEL_PRICES["claude-fable-5-2"]);

    // Every Claude row exposes explicit 1h cache write rate = 2x base input
    for (const [key, row] of Object.entries(STATIC_MODEL_PRICES)) {
      if (key.startsWith("claude-")) {
        expect(row.cacheCreation1hPerMTokUSD).toBeCloseTo(row.inputPerMTokUSD * 2, 6);
      }
    }

    // Gemini 4 and 3.8 rates
    expect(estimateTokenUsageCostUsd("gemini-4-neon", { inputTokens: 1_000_000, outputTokens: 1_000_000, cacheReadTokens: 1_000_000 })).toBeCloseTo(18.15, 6);
    expect(estimateTokenUsageCostUsd("gemini-4-hydrogen", { inputTokens: 1_000_000, outputTokens: 1_000_000, cacheReadTokens: 1_000_000 })).toBeCloseTo(9.075, 6);
    expect(estimateTokenUsageCostUsd("gemini-4-argon-high", { inputTokens: 1_000_000, outputTokens: 1_000_000, cacheReadTokens: 1_000_000 })).toBeCloseTo(24.2, 6);
    expect(estimateTokenUsageCostUsd("gemini-3.8-flash", { inputTokens: 1_000_000, outputTokens: 1_000_000, cacheReadTokens: 1_000_000 })).toBeCloseTo(4.575, 6);
  });

  it("applies 5m vs 1h cache creation split, above-threshold cache writes, and single 2x fast multiplier without 4x double-counting", () => {
    // claude-fable-5-2: in=8, out=40, read=0.2, 5m=10, 1h=16
    // 100k in ($0.80) + 50k out ($2.00) + 200k 5m ($2.00) + 500k 1h ($8.00) + 100k remainder ($1.00) = $13.80
    const splitCost = estimateTokenUsageCostUsd("claude-fable-5-2", {
      inputTokens: 100_000,
      outputTokens: 50_000,
      cacheCreationTokens: 800_000,
      cacheCreation5mTokens: 200_000,
      cacheCreation1hTokens: 500_000,
      cacheReadIsInputSubset: false,
    });
    expect(splitCost).toBeCloseTo(13.8, 6);

    // claude-haiku-5-5 above 100k prompt: in=0.5, out=2.5, read=0.05, 5m=0.625, 1h=1.0
    // promptSize = 50k + 0 + 100k = 150k > 100k
    // 50k*0.5 + 20k*2.5 + 40k*0.625 + 60k*1.0 = 0.025 + 0.05 + 0.025 + 0.06 = $0.16
    const haikuLong = estimateTokenUsageCostUsd("claude-haiku-5-5", {
      inputTokens: 50_000,
      outputTokens: 20_000,
      cacheCreationTokens: 100_000,
      cacheCreation5mTokens: 40_000,
      cacheCreation1hTokens: 60_000,
      cacheReadIsInputSubset: false,
    });
    expect(haikuLong).toBeCloseTo(0.16, 6);

    // Fast suffix detection
    expect(hasFastModelSuffix("claude-opus-5-5-fast")).toBe(true);
    expect(hasFastModelSuffix("claude-opus-5-5-high-fast")).toBe(true);
    expect(hasFastModelSuffix("gpt-6.3-astra-fast")).toBe(true);
    expect(hasFastModelSuffix("claude-opus-5-5")).toBe(false);
    expect(hasFastModelSuffix("gemini-3.8-flash")).toBe(false);

    // Fast mode 2x applies once even when both -fast slug and rateMultiplier: 2 are provided
    const normalOpus = estimateTokenUsageWithSavings("claude-opus-5-5", {
      inputTokens: 100_000,
      outputTokens: 50_000,
      cacheReadTokens: 100_000,
    });
    const fastSlugOnly = estimateTokenUsageWithSavings("claude-opus-5-5-high-fast", {
      inputTokens: 100_000,
      outputTokens: 50_000,
      cacheReadTokens: 100_000,
    });
    const fastSlugAndMult = estimateTokenUsageWithSavings("claude-opus-5-5-fast", {
      inputTokens: 100_000,
      outputTokens: 50_000,
      cacheReadTokens: 100_000,
      rateMultiplier: 2,
    });
    expect(fastSlugOnly.costUsd).toBeCloseTo(normalOpus.costUsd * 2, 6);
    expect(fastSlugAndMult.costUsd).toBeCloseTo(normalOpus.costUsd * 2, 6);
    expect(fastSlugAndMult.cacheSavingsUsd).toBeCloseTo(normalOpus.cacheSavingsUsd * 2, 6);
  });
});

describe("Local UsageSpendScanner and REMOTE_SPEND_NODE_SCRIPT parser parity", () => {
  it("deduplicates Claude streaming chunks by keeping the final/largest entry, bills 1h cache writes and fast mode, and matches remote scanner", async () => {
    const tmp = makeTempDir("adari-claude-parity-");
    const now = new Date();
    const todayIso = now.toISOString();
    const claudeProj = path.join(tmp, ".claude", "projects", "p1");
    fs.mkdirSync(claudeProj, { recursive: true });

    const lines = [
      // Streaming message 1 (msg-1:req-1): early chunk has 5 output tokens, final chunk has 100,000 output tokens + 1h cache write
      JSON.stringify({
        type: "assistant",
        timestamp: todayIso,
        requestId: "req-1",
        message: {
          id: "msg-1",
          model: "claude-fable-5-2",
          usage: {
            input_tokens: 100_000,
            output_tokens: 5,
            cache_read_input_tokens: 0,
            cache_creation_input_tokens: 200_000,
            cache_creation: { ephemeral_5m_input_tokens: 0, ephemeral_1h_input_tokens: 200_000 },
          },
        },
      }),
      JSON.stringify({
        type: "assistant",
        timestamp: todayIso,
        requestId: "req-1",
        message: {
          id: "msg-1",
          model: "claude-fable-5-2",
          usage: {
            input_tokens: 100_000,
            output_tokens: 100_000,
            cache_read_input_tokens: 0,
            cache_creation_input_tokens: 200_000,
            cache_creation: { ephemeral_5m_input_tokens: 0, ephemeral_1h_input_tokens: 200_000 },
          },
        },
      }),
      // Same msg.id with a different requestId must be counted separately (tie-break test on outputTokens too)
      JSON.stringify({
        type: "assistant",
        timestamp: todayIso,
        requestId: "req-2",
        message: {
          id: "msg-1",
          model: "claude-opus-5-5",
          usage: {
            input_tokens: 100_000,
            output_tokens: 10_000,
            cache_read_input_tokens: 0,
            cache_creation_input_tokens: 0,
            speed: "fast",
          },
        },
      }),
      JSON.stringify({
        type: "assistant",
        timestamp: todayIso,
        requestId: "req-2",
        message: {
          id: "msg-1",
          model: "claude-opus-5-5",
          usage: {
            input_tokens: 60_000,
            output_tokens: 50_000,
            cache_read_input_tokens: 0,
            cache_creation_input_tokens: 0,
            speed: "fast",
          },
        },
      }),
      // Both -fast suffix AND usage.speed === "fast": must bill 2x, NOT 4x
      JSON.stringify({
        type: "assistant",
        timestamp: todayIso,
        message: {
          id: "msg-fast-both",
          model: "claude-opus-5-5-high-fast",
          usage: {
            input_tokens: 100_000,
            output_tokens: 50_000,
            cache_read_input_tokens: 0,
            cache_creation_input_tokens: 0,
            speed: "fast",
          },
        },
      }),
      // Entry without msg.id accumulates directly
      JSON.stringify({
        type: "assistant",
        timestamp: todayIso,
        message: {
          model: "claude-sonnet-5-5",
          usage: {
            input_tokens: 100_000,
            output_tokens: 50_000,
            cache_read_input_tokens: 0,
            cache_creation_input_tokens: 100_000,
            cache_creation: { ephemeral_5m_input_tokens: 50_000, ephemeral_1h_input_tokens: 50_000 },
          },
        },
      }),
    ];
    fs.writeFileSync(path.join(claudeProj, "stream.jsonl"), lines.join("\n") + "\n");

    // Expected USD:
    // 1. msg-1:req-1 (claude-fable-5-2): 0.1*8 + 0.1*40 + 0.2*16 = 0.8 + 4.0 + 3.2 = $8.00 (400k tok)
    // 2. msg-1:req-2 (claude-opus-5-5, speed=fast, tie-break 60k in + 50k out = 110k tok):
    //    (0.06*4 + 0.05*20) * 2 = (0.24 + 1.00) * 2 = $2.48 (110k tok)
    // 3. msg-fast-both (claude-opus-5-5-high-fast + speed=fast -> 2x):
    //    (0.1*4 + 0.05*20) * 2 = 1.40 * 2 = $2.80 (150k tok)
    // 4. no-id (claude-sonnet-5-5): 0.1*2 + 0.05*10 + 0.05*2.5 + 0.05*4 = 0.2 + 0.5 + 0.125 + 0.2 = $1.025 (250k tok)
    // Total = $8.00 + $2.48 + $2.80 + $1.025 = $14.305 -> rounded $14.31; tokens = 910,000
    const scanner = new UsageSpendScanner({
      cacheFile: path.join(tmp, "local-cache.json"),
      dirs: {
        claudeDirs: [{ profileKey: "default", dir: path.join(tmp, ".claude", "projects") }],
        codexDirs: [],
        grokDirs: [],
        cursorDirs: [],
        agyDirs: [],
      },
    });
    const localTotals = await scanner.scan({
      enabledProviders: { claude: true, codex: false, grok: false, cursor: false, agy: false, custom: false },
      nowMs: now.getTime(),
    });
    const localClaude = localTotals.find((t) => t.provider === "claude");
    expect(localClaude?.todayUsd).toBe(14.31);
    expect(localClaude?.tokens30d).toBe(910_000);

    const remoteParsed = runRemoteSpend(tmp, { claude: true, codex: false, grok: false, cursor: false, agy: false });
    const remoteClaude = remoteParsed.profiles.find((p) => p.provider === "claude");
    expect(remoteClaude?.todayUsd).toBe(14.31);
    expect(remoteClaude?.tokens30d).toBe(910_000);
  });

  it("extracts Codex thread_settings model/service_tier/priority, bills gpt-6.3-astra accurately, and avoids 4x on -fast + priority", async () => {
    const tmp = makeTempDir("adari-codex-astra-parity-");
    const now = new Date();
    const todayIso = now.toISOString();
    const codexSess = path.join(tmp, ".codex", "sessions", "2026");
    fs.mkdirSync(codexSess, { recursive: true });

    const lines = [
      // thread_settings_applied with payload.thread_settings.model + service_tier: "priority"
      JSON.stringify({
        timestamp: todayIso,
        type: "event_msg",
        payload: {
          type: "thread_settings_applied",
          thread_settings: { model: "gpt-6.3-astra", service_tier: "priority" },
        },
      }),
      // Turn 1: 100k input (50k cached) + 50k output on gpt-6.3-astra priority (2x)
      // Base = 0.05*8 + 0.05*0.4 + 0.05*40 = $2.42 -> 2x = $4.84
      JSON.stringify({
        timestamp: todayIso,
        type: "event_msg",
        payload: {
          type: "token_count",
          info: {
            total_token_usage: { input_tokens: 100_000, cached_input_tokens: 50_000, output_tokens: 50_000 },
          },
        },
      }),
      // Duplicate heartbeat -> 0 delta
      JSON.stringify({
        timestamp: todayIso,
        type: "event_msg",
        payload: {
          type: "token_count",
          info: {
            total_token_usage: { input_tokens: 100_000, cached_input_tokens: 50_000, output_tokens: 50_000 },
            last_token_usage: { input_tokens: 100_000, cached_input_tokens: 50_000, output_tokens: 50_000 },
          },
        },
      }),
      // Switch to gpt-6.3-astra-fast while service_tier: "priority" is STILL set -> must stay 2x (NOT 4x!)
      JSON.stringify({
        timestamp: todayIso,
        type: "event_msg",
        payload: {
          type: "thread_settings_applied",
          thread_settings: { model: "gpt-6.3-astra-fast", service_tier: "priority" },
        },
      }),
      // Turn 2 delta: +100k input (0 cached) + 10k output -> Base = 0.1*8 + 0.01*40 = $1.20 -> 2x = $2.40
      JSON.stringify({
        timestamp: todayIso,
        type: "event_msg",
        payload: {
          type: "token_count",
          info: {
            total_token_usage: { input_tokens: 200_000, cached_input_tokens: 50_000, output_tokens: 60_000 },
          },
        },
      }),
      // Switch via thread_settings.priority: "standard" and model: "gpt-6.2-astra" -> 1x
      JSON.stringify({
        timestamp: todayIso,
        type: "event_msg",
        payload: {
          type: "thread_settings_applied",
          thread_settings: { model: "gpt-6.2-astra", priority: "standard" },
        },
      }),
      // Turn 3 delta: +100k input (0 cached) + 10k output -> Base = $1.20 -> 1x = $1.20
      JSON.stringify({
        timestamp: todayIso,
        type: "event_msg",
        payload: {
          type: "token_count",
          info: {
            total_token_usage: { input_tokens: 300_000, cached_input_tokens: 50_000, output_tokens: 70_000 },
          },
        },
      }),
    ];
    fs.writeFileSync(path.join(codexSess, "rollout-astra.jsonl"), lines.join("\n") + "\n");

    // Total = $4.84 + $2.40 + $1.20 = $8.44; tokens = 300k + 70k = 370,000
    const scanner = new UsageSpendScanner({
      cacheFile: path.join(tmp, "local-cache.json"),
      dirs: {
        claudeDirs: [],
        codexDirs: [{ profileKey: "default", dir: path.join(tmp, ".codex", "sessions") }],
        grokDirs: [],
        cursorDirs: [],
        agyDirs: [],
      },
    });
    const localTotals = await scanner.scan({
      enabledProviders: { claude: false, codex: true, grok: false, cursor: false, agy: false, custom: false },
      nowMs: now.getTime(),
    });
    const localCodex = localTotals.find((t) => t.provider === "codex");
    expect(localCodex?.todayUsd).toBe(8.44);
    expect(localCodex?.tokens30d).toBe(370_000);

    const remoteParsed = runRemoteSpend(tmp, { claude: false, codex: true, grok: false, cursor: false, agy: false });
    const remoteCodex = remoteParsed.profiles.find((p) => p.provider === "codex");
    expect(remoteCodex?.todayUsd).toBe(8.44);
    expect(remoteCodex?.tokens30d).toBe(370_000);
  });

  it("invalidates stale schemaVersion 3 local cache while preserving quotaHistory, and invalidates v:3 remote cache", async () => {
    const tmp = makeTempDir("adari-cache-v4-");
    const now = new Date();
    const todayIso = now.toISOString();
    const todayKey = `${now.getFullYear()}-${String(now.getMonth() + 1).padStart(2, "0")}-${String(now.getDate()).padStart(2, "0")}`;

    const codexSess = path.join(tmp, ".codex", "sessions");
    fs.mkdirSync(codexSess, { recursive: true });
    const rolloutPath = path.join(codexSess, "rollout-stale.jsonl");
    fs.writeFileSync(
      rolloutPath,
      [
        JSON.stringify({ timestamp: todayIso, type: "session_meta", payload: { model: "gpt-6.3-astra" } }),
        JSON.stringify({
          timestamp: todayIso,
          type: "event_msg",
          payload: {
            type: "token_count",
            info: { last_token_usage: { input_tokens: 100_000, cached_input_tokens: 0, output_tokens: 10_000 } },
          },
        }),
      ].join("\n") + "\n",
    );
    const st = fs.statSync(rolloutPath);
    const tz = Intl.DateTimeFormat().resolvedOptions().timeZone || "local";

    // Seed stale schemaVersion: 3 local cache with matching stat (size/mtime/ino) but wrong pre-fix USD ($0.30 instead of $1.20)
    const localCachePath = path.join(tmp, "usage-history-cache.json");
    const savedHistory = [{ capturedAt: todayIso, resetsAt: todayIso, usedPercent: 42 }];
    fs.writeFileSync(
      localCachePath,
      JSON.stringify({
        schemaVersion: 3,
        timeZone: tz,
        files: {
          [rolloutPath]: {
            provider: "codex",
            profileKey: "default",
            size: st.size,
            mtimeMs: Math.trunc(st.mtimeMs),
            ino: st.ino,
            days: { [todayKey]: { costUsd: 0.3, tokens: 110_000 } },
          },
        },
        quotaHistory: { "this-mac:codex:5h": savedHistory },
      }),
    );

    const scanner = new UsageSpendScanner({
      cacheFile: localCachePath,
      dirs: {
        claudeDirs: [],
        codexDirs: [{ profileKey: "default", dir: codexSess }],
        grokDirs: [],
        cursorDirs: [],
        agyDirs: [],
      },
    });
    // Quota history must be preserved across schemaVersion 3 -> 4 migration
    expect(scanner.quotaHistoryFor("this-mac:codex", "5h")).toEqual(savedHistory);

    const localTotals = await scanner.scan({
      enabledProviders: { claude: false, codex: true, grok: false, cursor: false, agy: false, custom: false },
      nowMs: now.getTime(),
    });
    // Re-scanned with gpt-6.3-astra: 0.1*8 + 0.01*40 = $1.20 (NOT stale $0.30)
    expect(localTotals.find((t) => t.provider === "codex")?.todayUsd).toBe(1.2);
    const persistedLocal = JSON.parse(fs.readFileSync(localCachePath, "utf8")) as {
      schemaVersion: number;
      quotaHistory: Record<string, unknown[]>;
    };
    expect(persistedLocal.schemaVersion).toBe(4);
    expect(persistedLocal.quotaHistory["this-mac:codex:5h"]).toEqual(savedHistory);

    // Seed stale v:3 remote cache at ~/.cache/adari/usage-spend-cache-v1.json with matching stat but wrong USD ($0.30)
    const remoteCacheDir = path.join(tmp, ".cache", "adari");
    const remoteCachePath = path.join(remoteCacheDir, "usage-spend-cache-v1.json");
    fs.mkdirSync(remoteCacheDir, { recursive: true });
    fs.writeFileSync(
      remoteCachePath,
      JSON.stringify({
        v: 3,
        tz,
        files: {
          [rolloutPath]: {
            p: "codex",
            k: "default",
            s: st.size,
            m: Math.trunc(st.mtimeMs),
            i: st.ino,
            v: 3,
            d: { [todayKey]: { c: 0.3, t: 110_000, s: 0 } },
          },
        },
      }),
    );

    const remoteParsed = runRemoteSpend(tmp, { claude: false, codex: true, grok: false, cursor: false, agy: false });
    expect(remoteParsed.profiles.find((p) => p.provider === "codex")?.todayUsd).toBe(1.2);
    const persistedRemote = JSON.parse(fs.readFileSync(remoteCachePath, "utf8")) as {
      v: number;
      files: Record<string, { v: number }>;
    };
    expect(persistedRemote.v).toBe(4);
    expect(persistedRemote.files[rolloutPath]?.v).toBe(4);
    expect(fs.statSync(remoteCachePath).mode & 0o777).toBe(0o600);
  });

  it("prices Antigravity Gemini 4 and 3.8 models identically in local SQLite scanner and REMOTE_SPEND_NODE_SCRIPT", async () => {
    type SqliteDatabaseCtor = new (p: string) => {
      exec(sql: string): void;
      prepare(sql: string): { run(...args: unknown[]): void };
      close(): void;
    };
    let DatabaseSync: SqliteDatabaseCtor | null = null;
    try {
      const mod = (await import("node:sqlite")) as unknown as { DatabaseSync?: SqliteDatabaseCtor };
      DatabaseSync = mod.DatabaseSync ?? null;
    } catch {
      DatabaseSync = null;
    }
    if (DatabaseSync === null) return;

    const encodeVarint = (n: number): number[] => {
      const out: number[] = [];
      let v = n;
      while (v >= 0x80) {
        out.push((v & 0x7f) | 0x80);
        v = Math.floor(v / 128);
      }
      out.push(v);
      return out;
    };
    const fieldVarint = (field: number, val: number): number[] => [...encodeVarint(field * 8), ...encodeVarint(val)];
    const fieldBytes = (field: number, bytes: Uint8Array | number[]): number[] => [
      ...encodeVarint(field * 8 + 2),
      ...encodeVarint(bytes.length),
      ...bytes,
    ];
    const makeStepMeta = (epochSec: number): Buffer => {
      const ts = fieldVarint(1, epochSec);
      return Buffer.from(fieldBytes(1, ts));
    };
    const makeGenData = (stepIdx: number, model: string, inp: number, out: number, cacheRead: number): Buffer => {
      const usage = [...fieldVarint(2, inp), ...fieldVarint(3, out), ...fieldVarint(5, cacheRead)];
      const req = [...fieldBytes(4, usage), ...fieldBytes(19, Buffer.from(model, "utf8"))];
      return Buffer.from([...fieldBytes(1, req), ...fieldVarint(2, stepIdx)]);
    };

    const tmp = makeTempDir("adari-agy-gemini4-parity-");
    const convDir = path.join(tmp, ".gemini", "antigravity-cli", "conversations");
    fs.mkdirSync(convDir, { recursive: true });
    const dbPath = path.join(convDir, "11111111-2222-3333-4444-555555555555.db");
    const now = new Date();
    const epochSec = Math.floor(now.getTime() / 1000);

    const db = new DatabaseSync(dbPath);
    try {
      db.exec("CREATE TABLE steps (idx INTEGER PRIMARY KEY, metadata BLOB); CREATE TABLE gen_metadata (idx INTEGER PRIMARY KEY, data BLOB);");
      const insStep = db.prepare("INSERT INTO steps (idx, metadata) VALUES (?, ?)");
      const insGen = db.prepare("INSERT INTO gen_metadata (idx, data) VALUES (?, ?)");
      const cases: Array<[number, string, number, number, number]> = [
        [1, "gemini-4-neon", 100_000, 100_000, 100_000], // 0.3 + 1.5 + 0.015 = $1.815
        [2, "gemini-4-hydrogen", 100_000, 100_000, 100_000], // 0.15 + 0.75 + 0.0075 = $0.9075
        [3, "gemini-4-argon", 100_000, 100_000, 100_000], // 0.4 + 2.0 + 0.02 = $2.42
        [4, "gemini-3.8-flash", 100_000, 100_000, 100_000], // 0.075 + 0.375 + 0.0075 = $0.4575
      ];
      for (const [idx, model, inp, out, cr] of cases) {
        insStep.run(idx, makeStepMeta(epochSec));
        insGen.run(idx, makeGenData(idx, model, inp, out, cr));
      }
    } finally {
      db.close();
    }

    // Total = 1.815 + 0.9075 + 2.42 + 0.4575 = $5.60; tokens = 4 * 300,000 = 1,200,000
    const scanner = new UsageSpendScanner({
      cacheFile: path.join(tmp, "local-cache.json"),
      dirs: {
        claudeDirs: [],
        codexDirs: [],
        grokDirs: [],
        cursorDirs: [],
        agyDirs: [{ profileKey: "default", dir: convDir }],
      },
    });
    const localTotals = await scanner.scan({
      enabledProviders: { claude: false, codex: false, grok: false, cursor: false, agy: true, custom: false },
      nowMs: now.getTime(),
    });
    const localAgy = localTotals.find((t) => t.provider === "agy");
    expect(localAgy?.todayUsd).toBe(5.6);
    expect(localAgy?.tokens30d).toBe(1_200_000);

    const remoteParsed = runRemoteSpend(tmp, { claude: false, codex: false, grok: false, cursor: false, agy: true });
    const remoteAgy = remoteParsed.profiles.find((p) => p.provider === "agy");
    expect(remoteAgy?.todayUsd).toBe(5.6);
    expect(remoteAgy?.tokens30d).toBe(1_200_000);
  });

  it("H1 & L3: deduplicates mixed unkeyed/requestId Claude chunks in both arrival orders, preserves distinct requestIds, and retains split/fast metadata on exact ties", async () => {
    const tmp = makeTempDir("adari-claude-h1-l3-");
    const now = new Date();
    const todayIso = now.toISOString();
    const claudeProj = path.join(tmp, ".claude", "projects", "p1");
    fs.mkdirSync(claudeProj, { recursive: true });

    const lines = [
      // Arrival order A: unkeyed early chunk then explicit requestId final chunk -> must emit ONCE (final chunk)
      JSON.stringify({
        type: "assistant",
        timestamp: todayIso,
        message: {
          id: "msg-a",
          model: "claude-opus-5-5",
          usage: { input_tokens: 100_000, output_tokens: 10 },
        },
      }),
      JSON.stringify({
        type: "assistant",
        timestamp: todayIso,
        requestId: "req-a",
        message: {
          id: "msg-a",
          model: "claude-opus-5-5",
          usage: { input_tokens: 100_000, output_tokens: 50_000 },
        },
      }),
      // Arrival order B: explicit requestId early chunk then unkeyed final chunk -> must emit ONCE (final chunk)
      JSON.stringify({
        type: "assistant",
        timestamp: todayIso,
        requestId: "req-b",
        message: {
          id: "msg-b",
          model: "claude-opus-5-5",
          usage: { input_tokens: 100_000, output_tokens: 10 },
        },
      }),
      JSON.stringify({
        type: "assistant",
        timestamp: todayIso,
        message: {
          id: "msg-b",
          model: "claude-opus-5-5",
          usage: { input_tokens: 100_000, output_tokens: 50_000 },
        },
      }),
      // Two distinct explicit requestIds "r" and "s" for the same msgId -> stay separate
      JSON.stringify({
        type: "assistant",
        timestamp: todayIso,
        requestId: "r",
        message: {
          id: "msg-multi",
          model: "claude-opus-5-5",
          usage: { input_tokens: 100_000, output_tokens: 25_000 },
        },
      }),
      JSON.stringify({
        type: "assistant",
        timestamp: todayIso,
        requestId: "s",
        message: {
          id: "msg-multi",
          model: "claude-opus-5-5",
          usage: { input_tokens: 100_000, output_tokens: 25_000 },
        },
      }),
      // L3 exact token tie (order 1): earlier chunk has 1h split + fast; later tie omits both -> must retain 1h split + fast!
      JSON.stringify({
        type: "assistant",
        timestamp: todayIso,
        requestId: "req-tie-1",
        message: {
          id: "msg-tie-1",
          model: "claude-opus-5-5",
          usage: {
            input_tokens: 100_000,
            output_tokens: 50_000,
            cache_creation_input_tokens: 100_000,
            cache_creation: { ephemeral_5m_input_tokens: 0, ephemeral_1h_input_tokens: 100_000 },
            speed: "fast",
          },
        },
      }),
      JSON.stringify({
        type: "assistant",
        timestamp: todayIso,
        requestId: "req-tie-1",
        message: {
          id: "msg-tie-1",
          model: "claude-opus-5-5",
          usage: {
            input_tokens: 100_000,
            output_tokens: 50_000,
            cache_creation_input_tokens: 100_000,
          },
        },
      }),
      // L3 exact token tie (order 2): earlier chunk omits split + fast; later tie provides both -> must upgrade!
      JSON.stringify({
        type: "assistant",
        timestamp: todayIso,
        message: {
          id: "msg-tie-2",
          model: "claude-opus-5-5",
          usage: {
            input_tokens: 100_000,
            output_tokens: 50_000,
            cache_creation_input_tokens: 100_000,
          },
        },
      }),
      JSON.stringify({
        type: "assistant",
        timestamp: todayIso,
        requestId: "req-tie-2",
        message: {
          id: "msg-tie-2",
          model: "claude-opus-5-5",
          usage: {
            input_tokens: 100_000,
            output_tokens: 50_000,
            cache_creation_input_tokens: 100_000,
            cache_creation: { ephemeral_5m_input_tokens: 0, ephemeral_1h_input_tokens: 100_000 },
            speed: "fast",
          },
        },
      }),
    ];
    fs.writeFileSync(path.join(claudeProj, "mixed.jsonl"), lines.join("\n") + "\n");

    // Expected:
    // msg-a: 0.1*4 + 0.05*20 = $1.40 (150k)
    // msg-b: 0.1*4 + 0.05*20 = $1.40 (150k)
    // msg-multi ("r"): 0.1*4 + 0.025*20 = $0.90 (125k)
    // msg-multi ("s"): 0.1*4 + 0.025*20 = $0.90 (125k)
    // msg-tie-1: (0.1*4 + 0.05*20 + 0.1*8) * 2 = $2.20 * 2 = $4.40 (250k)
    // msg-tie-2: (0.1*4 + 0.05*20 + 0.1*8) * 2 = $2.20 * 2 = $4.40 (250k)
    // Total = 1.40 + 1.40 + 0.90 + 0.90 + 4.40 + 4.40 = $13.40; tokens = 1,050,000
    const scanner = new UsageSpendScanner({
      cacheFile: path.join(tmp, "local-cache.json"),
      dirs: {
        claudeDirs: [{ profileKey: "default", dir: path.join(tmp, ".claude", "projects") }],
        codexDirs: [],
        grokDirs: [],
        cursorDirs: [],
        agyDirs: [],
      },
    });
    const localTotals = await scanner.scan({
      enabledProviders: { claude: true, codex: false, grok: false, cursor: false, agy: false, custom: false },
      nowMs: now.getTime(),
    });
    const localClaude = localTotals.find((t) => t.provider === "claude");
    expect(localClaude?.todayUsd).toBe(13.4);
    expect(localClaude?.tokens30d).toBe(1_050_000);

    const remoteParsed = runRemoteSpend(tmp, { claude: true, codex: false, grok: false, cursor: false, agy: false });
    const remoteClaude = remoteParsed.profiles.find((p) => p.provider === "claude");
    expect(remoteClaude?.todayUsd).toBe(13.4);
    expect(remoteClaude?.tokens30d).toBe(1_050_000);
  });

  it("M1: gates 2x fast pricing strictly on eligible models so ineligible models stay at 1x even with speed: fast or -fast", async () => {
    // Eligible models double to 2x (and never 4x when combined)
    const opusBase = estimateTokenUsageCostUsd("claude-opus-5-5", { inputTokens: 100_000, outputTokens: 50_000 });
    expect(estimateTokenUsageCostUsd("claude-opus-5-5", { inputTokens: 100_000, outputTokens: 50_000, fastMode: true })).toBeCloseTo(opusBase * 2, 6);
    expect(estimateTokenUsageCostUsd("claude-opus-5-5-fast", { inputTokens: 100_000, outputTokens: 50_000, fastMode: true })).toBeCloseTo(opusBase * 2, 6);

    const astraBase = estimateTokenUsageCostUsd("gpt-6.3-astra", { inputTokens: 100_000, outputTokens: 50_000 });
    expect(estimateTokenUsageCostUsd("gpt-6.3-astra-fast", { inputTokens: 100_000, outputTokens: 50_000, fastMode: true })).toBeCloseTo(astraBase * 2, 6);

    // Ineligible models stay at 1x even with fastMode: true, -fast suffix, or rateMultiplier: 2
    for (const ineligible of ["claude-haiku-4-5", "claude-haiku-5-5", "claude-sonnet-5-5", "gpt-5.4", "gemini-4-neon", "o3", "o4-mini"]) {
      const base = estimateTokenUsageCostUsd(ineligible, { inputTokens: 100_000, outputTokens: 50_000 });
      expect(estimateTokenUsageCostUsd(ineligible, { inputTokens: 100_000, outputTokens: 50_000, fastMode: true })).toBeCloseTo(base, 6);
      expect(estimateTokenUsageCostUsd(`${ineligible}-fast`, { inputTokens: 100_000, outputTokens: 50_000, fastMode: true })).toBeCloseTo(base, 6);
      expect(estimateTokenUsageCostUsd(ineligible, { inputTokens: 100_000, outputTokens: 50_000, rateMultiplier: 2 })).toBeCloseTo(base, 6);
    }

    // End-to-end Claude JSONL parity for ineligible claude-haiku-4-5 with speed: "fast" and -fast suffix
    const tmp = makeTempDir("adari-m1-ineligible-");
    const now = new Date();
    const todayIso = now.toISOString();
    const claudeProj = path.join(tmp, ".claude", "projects", "p1");
    fs.mkdirSync(claudeProj, { recursive: true });
    // claude-haiku-4-5: 1M in ($1.00) + 1M out ($5.00) = $6.00 at 1x (must NOT become $12.00)
    fs.writeFileSync(
      path.join(claudeProj, "haiku.jsonl"),
      JSON.stringify({
        type: "assistant",
        timestamp: todayIso,
        message: {
          id: "m-haiku",
          model: "claude-haiku-4-5-fast",
          usage: { input_tokens: 1_000_000, output_tokens: 1_000_000, speed: "fast" },
        },
      }) + "\n",
    );

    const scanner = new UsageSpendScanner({
      cacheFile: path.join(tmp, "local-cache.json"),
      dirs: {
        claudeDirs: [{ profileKey: "default", dir: path.join(tmp, ".claude", "projects") }],
        codexDirs: [],
        grokDirs: [],
        cursorDirs: [],
        agyDirs: [],
      },
    });
    const localTotals = await scanner.scan({
      enabledProviders: { claude: true, codex: false, grok: false, cursor: false, agy: false, custom: false },
      nowMs: now.getTime(),
    });
    expect(localTotals.find((t) => t.provider === "claude")?.todayUsd).toBe(6);

    const remoteParsed = runRemoteSpend(tmp, { claude: true, codex: false, grok: false, cursor: false, agy: false });
    expect(remoteParsed.profiles.find((p) => p.provider === "claude")?.todayUsd).toBe(6);
  });

  it("M2, M3 & L4: clears inherited -fast on tier-only Codex reset, guards null usage blocks, and sanitizes Infinity tokens in both scanners", async () => {
    const tmp = makeTempDir("adari-codex-m2-m3-l4-");
    const now = new Date();
    const todayIso = now.toISOString();
    const codexSess = path.join(tmp, ".codex", "sessions", "2026");
    fs.mkdirSync(codexSess, { recursive: true });

    const lines = [
      // M2 step 1: set model with -fast suffix AND priority tier -> 2x
      JSON.stringify({
        timestamp: todayIso,
        type: "event_msg",
        payload: {
          type: "thread_settings_applied",
          thread_settings: { model: "gpt-6.3-astra-fast", service_tier: "priority" },
        },
      }),
      // Turn 1: 100k in + 10k out -> base $1.20 -> 2x = $2.40
      JSON.stringify({
        timestamp: todayIso,
        type: "event_msg",
        payload: {
          type: "token_count",
          info: { total_token_usage: { input_tokens: 100_000, cached_input_tokens: 0, output_tokens: 10_000 } },
        },
      }),
      // M2 step 2: tier-only reset to standard WITHOUT specifying a new model -> clears inherited -fast!
      JSON.stringify({
        timestamp: todayIso,
        type: "event_msg",
        payload: {
          type: "thread_settings_applied",
          thread_settings: { service_tier: "default" },
        },
      }),
      // Turn 2 delta: +100k in + 10k out -> base $1.20 -> 1x = $1.20 (must NOT stay 2x!)
      JSON.stringify({
        timestamp: todayIso,
        type: "event_msg",
        payload: {
          type: "token_count",
          info: { total_token_usage: { input_tokens: 200_000, cached_input_tokens: 0, output_tokens: 20_000 } },
        },
      }),
      // M3: explicit null total_token_usage falls back cleanly to last_token_usage without throwing TypeError
      // 100k in + 10k out at 1x = $1.20
      JSON.stringify({
        timestamp: todayIso,
        type: "event_msg",
        payload: {
          type: "token_count",
          info: {
            total_token_usage: null,
            last_token_usage: { input_tokens: 100_000, cached_input_tokens: 0, output_tokens: 10_000 },
          },
        },
      }),
      // L4: "Infinity" token string must be sanitized to 0 and never poison totals/cost
      JSON.stringify({
        timestamp: todayIso,
        type: "event_msg",
        payload: {
          type: "token_count",
          info: {
            total_token_usage: null,
            last_token_usage: { input_tokens: "Infinity", cached_input_tokens: "Infinity", output_tokens: "NaN" },
          },
        },
      }),
      // M2 step 3: explicit new event with -fast model slug still triggers 2x
      JSON.stringify({
        timestamp: todayIso,
        type: "event_msg",
        payload: {
          type: "thread_settings_applied",
          thread_settings: { model: "gpt-6.3-astra-fast" },
        },
      }),
      // Turn 4 via last_token_usage (null total_token_usage): 100k in + 10k out at 2x = $2.40
      JSON.stringify({
        timestamp: todayIso,
        type: "event_msg",
        payload: {
          type: "token_count",
          info: {
            total_token_usage: null,
            last_token_usage: { input_tokens: 100_000, cached_input_tokens: 0, output_tokens: 10_000 },
          },
        },
      }),
    ];
    fs.writeFileSync(path.join(codexSess, "m2-m3-l4.jsonl"), lines.join("\n") + "\n");

    // Total = $2.40 + $1.20 + $1.20 + $0 + $2.40 = $7.20; tokens = 440,000
    const scanner = new UsageSpendScanner({
      cacheFile: path.join(tmp, "local-cache.json"),
      dirs: {
        claudeDirs: [],
        codexDirs: [{ profileKey: "default", dir: path.join(tmp, ".codex", "sessions") }],
        grokDirs: [],
        cursorDirs: [],
        agyDirs: [],
      },
    });
    const localTotals = await scanner.scan({
      enabledProviders: { claude: false, codex: true, grok: false, cursor: false, agy: false, custom: false },
      nowMs: now.getTime(),
    });
    const localCodex = localTotals.find((t) => t.provider === "codex");
    expect(localCodex?.todayUsd).toBe(7.2);
    expect(localCodex?.tokens30d).toBe(440_000);

    const remoteParsed = runRemoteSpend(tmp, { claude: false, codex: true, grok: false, cursor: false, agy: false });
    const remoteCodex = remoteParsed.profiles.find((p) => p.provider === "codex");
    expect(remoteCodex?.todayUsd).toBe(7.2);
    expect(remoteCodex?.tokens30d).toBe(440_000);
  });

  it("M4 & L2: falls back on empty/whitespace primary Agy protobuf model field and re-parses corrupted cache v4 bucket entries", async () => {
    const encodeVarint = (n: number): number[] => {
      const out: number[] = [];
      let v = n;
      while (v >= 0x80) {
        out.push((v & 0x7f) | 0x80);
        v = Math.floor(v / 128);
      }
      out.push(v);
      return out;
    };
    const fieldVarint = (field: number, val: number): number[] => [...encodeVarint(field * 8), ...encodeVarint(val)];
    const fieldBytes = (field: number, bytes: Uint8Array | number[]): number[] => [
      ...encodeVarint(field * 8 + 2),
      ...encodeVarint(bytes.length),
      ...bytes,
    ];

    // M4: field 19 is whitespace "   ", field 3 -> field 28 carries "gemini-4-argon"
    const usageBytes = [...fieldVarint(2, 100_000), ...fieldVarint(3, 50_000), ...fieldVarint(5, 0)];
    const reqBytes = [...fieldBytes(4, usageBytes), ...fieldBytes(19, Buffer.from("   ", "utf8"))];
    const meta3Bytes = fieldBytes(28, Buffer.from("gemini-4-argon", "utf8"));
    const proto = Buffer.from([...fieldBytes(1, reqBytes), ...fieldVarint(2, 1), ...fieldBytes(3, meta3Bytes)]);
    const decoded = decodeAgyGenMetadata(proto);
    expect(decoded).not.toBeNull();
    expect(decoded?.model).toBe("gemini-4-argon");

    // L2: corrupted v3 cached entry (non-finite / null day total) triggers clean re-parse, while valid empty buckets stays cached
    const tmp = makeTempDir("adari-l2-cache-validation-");
    const now = new Date();
    const todayIso = now.toISOString();
    const todayKey = `${now.getFullYear()}-${String(now.getMonth() + 1).padStart(2, "0")}-${String(now.getDate()).padStart(2, "0")}`;
    const tz = Intl.DateTimeFormat().resolvedOptions().timeZone || "local";

    const claudeProj = path.join(tmp, ".claude", "projects", "p1");
    fs.mkdirSync(claudeProj, { recursive: true });
    const badCachedFile = path.join(claudeProj, "corrupt.jsonl");
    const emptyFile = path.join(claudeProj, "empty.jsonl");
    fs.writeFileSync(
      badCachedFile,
      JSON.stringify({
        type: "assistant",
        timestamp: todayIso,
        message: { id: "m-l2", model: "claude-opus-5-5", usage: { input_tokens: 250_000, output_tokens: 50_000 } },
      }) + "\n",
    );
    fs.writeFileSync(emptyFile, "\n");
    const stBad = fs.statSync(badCachedFile);
    const stEmpty = fs.statSync(emptyFile);

    // Local cache v4 with an invalid bucket on badCachedFile and valid empty buckets on emptyFile
    const localCachePath = path.join(tmp, "local-cache.json");
    fs.writeFileSync(
      localCachePath,
      JSON.stringify({
        schemaVersion: 4,
        timeZone: tz,
        files: {
          [badCachedFile]: {
            provider: "claude",
            profileKey: "default",
            size: stBad.size,
            mtimeMs: Math.trunc(stBad.mtimeMs),
            ino: stBad.ino,
            tokenBuckets: [{ day: todayKey, input: null }],
          },
          [emptyFile]: {
            provider: "claude",
            profileKey: "default",
            size: stEmpty.size,
            mtimeMs: Math.trunc(stEmpty.mtimeMs),
            ino: stEmpty.ino,
            tokenBuckets: [],
          },
        },
        quotaHistory: {},
      }),
    );

    const scanner = new UsageSpendScanner({
      cacheFile: localCachePath,
      dirs: {
        claudeDirs: [{ profileKey: "default", dir: path.join(tmp, ".claude", "projects") }],
        codexDirs: [],
        grokDirs: [],
        cursorDirs: [],
        agyDirs: [],
      },
    });
    const localTotals = await scanner.scan({
      enabledProviders: { claude: true, codex: false, grok: false, cursor: false, agy: false, custom: false },
      nowMs: now.getTime(),
    });
    // 0.25*4 + 0.05*20 = $2.00 recovered cleanly after cache miss on corrupted day entry
    expect(localTotals.find((t) => t.provider === "claude")?.todayUsd).toBe(2);

    // Remote cache v4 with an invalid bucket on badCachedFile and valid empty buckets on emptyFile
    const remoteCacheDir = path.join(tmp, ".cache", "adari");
    const remoteCachePath = path.join(remoteCacheDir, "usage-spend-cache-v1.json");
    fs.mkdirSync(remoteCacheDir, { recursive: true });
    fs.writeFileSync(
      remoteCachePath,
      JSON.stringify({
        v: 4,
        tz,
        files: {
          [badCachedFile]: {
            p: "claude",
            k: "default",
            s: stBad.size,
            m: Math.trunc(stBad.mtimeMs),
            i: stBad.ino,
            v: 4,
            d: { [todayKey]: { c: null, t: 300_000, s: 0 } },
          },
          [emptyFile]: {
            p: "claude",
            k: "default",
            s: stEmpty.size,
            m: Math.trunc(stEmpty.mtimeMs),
            i: stEmpty.ino,
            v: 4,
            d: { tokenBuckets: [] },
          },
        },
      }),
    );
    const remoteParsed = runRemoteSpend(tmp, { claude: true, codex: false, grok: false, cursor: false, agy: false });
    expect(remoteParsed.profiles.find((p) => p.provider === "claude")?.todayUsd).toBe(2);
  });
});

it("aggregates by event tier, reloads v4 without logs and re-prices the remote cache from a host overlay", async () => {
  const { bundledPricing } = await import("../src/shared/dynamic-catalog");
  const tmp = makeTempDir("catalog-v4-");
  const dir = path.join(tmp, ".codex", "sessions");
  fs.mkdirSync(dir, { recursive: true });
  const file = path.join(dir, "usage.jsonl");
  const model = "gpt-6.3-astra";
  const rows = [200_000, 200_000, 300_000].map((input_tokens) => JSON.stringify({
    timestamp: new Date().toISOString(), type: "token_count", model, service_tier: "fast",
    info: { last_token_usage: { input_tokens, output_tokens: 0, cached_input_tokens: 10_000 } },
  }));
  fs.writeFileSync(file, rows.join("\n"));
  const cacheFile = path.join(tmp, "history.json");
  const scanner = new UsageSpendScanner({ cacheFile, homeDir: tmp });
  const enabledProviders = { claude: false, codex: true, grok: false, cursor: false, agy: false, custom: false };
  const [original] = await scanner.scan({ enabledProviders });
  // 2 * ((.38 * 8 + .02 * .4) + (.29 * 16 + .01 * .8))
  expect(original?.todayUsd).toBe(15.39);
  const cached = JSON.parse(fs.readFileSync(cacheFile, "utf8")).files[file];
  expect(cached.days).toBeUndefined();
  expect(cached.tokenBuckets).toMatchObject([
    { model, input: 400000, cacheRead: 20000, fast: true, longCtx: false },
    { model, input: 300000, cacheRead: 10000, fast: true, longCtx: true },
  ]);
  const pricing = { ...bundledPricing, models: { ...bundledPricing.models,
    [model]: { ...bundledPricing.models[model]!, inputPerMTokUSD: 10 } } };
  const run = () => execFileSync(process.execPath, ["-e", REMOTE_SPEND_NODE_SCRIPT, JSON.stringify({ enabled: enabledProviders, spawnBg: false })],
    { env: { ...process.env, HOME: tmp }, encoding: "utf8" });
  const first = run();
  expect(JSON.parse(first).profiles[0].tokenBuckets).toEqual(cached.tokenBuckets);
  const expected = parseRemoteSpendJson(first, pricing).profiles[0]!;
  expect(expected.todayUsd).toBe(16.91);
  fs.mkdirSync(path.join(tmp, ".adari"));
  const mirror = path.join(tmp, ".adari", "catalog-cache.json");
  fs.writeFileSync(mirror, JSON.stringify({ schemaVersion: 1, pricing }));
  expect(JSON.parse(run()).profiles[0].todayUsd).toBe(expected.todayUsd);
  fs.writeFileSync(mirror, " ".repeat(512 * 1024) + JSON.stringify({ schemaVersion: 1, pricing }));
  expect(JSON.parse(run()).profiles[0].todayUsd).toBe(original?.todayUsd);
  fs.unlinkSync(file);
  for (const source of [scanner, new UsageSpendScanner({ cacheFile, homeDir: tmp })]) {
    expect(source.repriceCachedTotals(pricing)[0]).toMatchObject({ todayUsd: expected.todayUsd, tokens30d: 700000 });
  }
});

it("falls back to legacy totals when remote buckets are absent, malformed or over the limit", () => {
  const b = { day: "2026-12-10", model: "gpt-6.3-astra", fast: false, longCtx: false, input: 50000, output: 0,
    cacheRead: 0, cacheCreation5m: 0, cacheCreation1h: 0 };
  for (const tokenBuckets of [undefined, [], [b, { ...b, input: -1 }], [{ ...b, fast: 1 }], [{ ...b, model: "/Users/me" }], Array(2001).fill(b)]) {
    const profile = { provider: "codex", todayUsd: 7, thirtyDaysUsd: 21, tokenBuckets };
    const parsed = parseRemoteSpendJson(JSON.stringify({ profiles: [profile] })).profiles[0]!;
    expect(parsed.todayUsd).toBe(7);
    expect(parsed.tokenBuckets).toBeUndefined();
  }
});

it("H2: re-buckets cached files when longContextThresholdTokens is newly added or changed, without touching deleted logs on rate-only changes", async () => {
  const { bundledPricing } = await import("../src/shared/dynamic-catalog");
  const tmp = makeTempDir("catalog-h2-threshold-");
  const codexDir = path.join(tmp, ".codex", "sessions");
  fs.mkdirSync(codexDir, { recursive: true });
  const now = new Date();
  const todayIso = now.toISOString();
  const astraRow = bundledPricing.models["gpt-6.3-astra"]!;
  const enabledProviders = { claude: false, codex: true, grok: false, cursor: false, agy: false, custom: false };

  // Case 1: Newly priced tiered model (gpt-7-example: 150k + 300k input -> $1.20 + $4.80 = $6.00)
  const newModelFile = path.join(codexDir, "gpt7.jsonl");
  fs.writeFileSync(
    newModelFile,
    [150_000, 300_000]
      .map((input_tokens) =>
        JSON.stringify({
          timestamp: todayIso,
          type: "event_msg",
          payload: {
            type: "token_count",
            model: "gpt-7-example",
            info: { last_token_usage: { input_tokens, output_tokens: 0, cached_input_tokens: 0 } },
          },
        }),
      )
      .join("\n") + "\n",
  );

  const cacheFile = path.join(tmp, "history.json");
  const scanner = new UsageSpendScanner({ cacheFile, homeDir: tmp });
  const [beforeNewModel] = await scanner.scan({ enabledProviders, nowMs: now.getTime() });
  expect(beforeNewModel?.todayUsd).toBe(0);
  expect(JSON.parse(fs.readFileSync(cacheFile, "utf8")).files[newModelFile].thresholdsUsed).toEqual({ "gpt-7-example": null });

  const runRemote = () =>
    execFileSync(process.execPath, ["-e", REMOTE_SPEND_NODE_SCRIPT, JSON.stringify({ enabled: enabledProviders, spawnBg: false })], {
      env: { ...process.env, HOME: tmp },
      encoding: "utf8",
    });

  // Prime remote v4 cache before gpt-7-example is priced.
  expect(parseRemoteSpendJson(runRemote()).profiles[0]?.todayUsd).toBe(0);

  const pricingWithGpt7 = {
    ...bundledPricing,
    models: { ...bundledPricing.models, "gpt-7-example": { ...astraRow } },
  };
  // Local repriceCachedTotals re-buckets affected file cleanly -> $6.00 (not $3.60)
  expect(scanner.repriceCachedTotals(pricingWithGpt7, now.getTime())[0]?.todayUsd).toBe(6);
  // Subsequent scan stays at $6.00 and persists updated thresholdsUsed
  expect((await scanner.scan({ enabledProviders, nowMs: now.getTime() }))[0]?.todayUsd).toBe(6);
  expect(JSON.parse(fs.readFileSync(cacheFile, "utf8")).files[newModelFile].thresholdsUsed).toEqual({ "gpt-7-example": 272_000 });

  // Remote scanner picks up new threshold from host mirror and re-buckets cached file -> $6.00
  fs.mkdirSync(path.join(tmp, ".adari"), { recursive: true });
  const mirror = path.join(tmp, ".adari", "catalog-cache.json");
  fs.writeFileSync(mirror, JSON.stringify({ schemaVersion: 1, pricing: pricingWithGpt7 }));
  expect(parseRemoteSpendJson(runRemote(), pricingWithGpt7).profiles[0]?.todayUsd).toBe(6);

  // Case 2: Lowering existing threshold (272k -> 128k) on two 150k Astra events -> $2.40 becomes $4.80
  fs.unlinkSync(newModelFile);
  const astraFile = path.join(codexDir, "astra-tier.jsonl");
  fs.writeFileSync(
    astraFile,
    [150_000, 150_000]
      .map((input_tokens) =>
        JSON.stringify({
          timestamp: todayIso,
          type: "event_msg",
          payload: {
            type: "token_count",
            model: "gpt-6.3-astra",
            info: { last_token_usage: { input_tokens, output_tokens: 0, cached_input_tokens: 0 } },
          },
        }),
      )
      .join("\n") + "\n",
  );
  const scanner2 = new UsageSpendScanner({ cacheFile: path.join(tmp, "history2.json"), homeDir: tmp });
  expect((await scanner2.scan({ enabledProviders, nowMs: now.getTime() }))[0]?.todayUsd).toBe(2.4);
  fs.writeFileSync(mirror, JSON.stringify({ schemaVersion: 1, pricing: bundledPricing }));
  expect(parseRemoteSpendJson(runRemote(), bundledPricing).profiles[0]?.todayUsd).toBe(2.4);

  const loweredThresholdPricing = {
    ...bundledPricing,
    models: {
      ...bundledPricing.models,
      "gpt-6.3-astra": { ...astraRow, longContextThresholdTokens: 128_000 },
    },
  };
  expect(scanner2.repriceCachedTotals(loweredThresholdPricing, now.getTime())[0]?.todayUsd).toBe(4.8);
  fs.writeFileSync(mirror, JSON.stringify({ schemaVersion: 1, pricing: loweredThresholdPricing }));
  expect(parseRemoteSpendJson(runRemote(), loweredThresholdPricing).profiles[0]?.todayUsd).toBe(4.8);

  // Pure rate-only change still reprices with zero file opens even after the log file is removed.
  fs.unlinkSync(astraFile);
  const rateOnlyPricing = {
    ...loweredThresholdPricing,
    models: {
      ...loweredThresholdPricing.models,
      "gpt-6.3-astra": { ...loweredThresholdPricing.models["gpt-6.3-astra"]!, inputAboveThresholdPerMTokUSD: 20 },
    },
  };
  expect(scanner2.repriceCachedTotals(rateOnlyPricing, now.getTime())[0]?.todayUsd).toBe(6);

  // Threshold change after log file was removed falls back gracefully to existing buckets without throwing.
  const thresholdAfterDelete = {
    ...rateOnlyPricing,
    models: {
      ...rateOnlyPricing.models,
      "gpt-6.3-astra": { ...rateOnlyPricing.models["gpt-6.3-astra"]!, longContextThresholdTokens: 500_000 },
    },
  };
  expect(scanner2.repriceCachedTotals(thresholdAfterDelete, now.getTime())[0]?.todayUsd).toBe(6);
});

it("Card 5: keeps bounded reported charges and todayKey when a remote profile exceeds 2,000 buckets", () => {
  const tmp = makeTempDir("catalog-card5-2001-");
  const grokDir = path.join(tmp, ".grok", "sessions");
  fs.mkdirSync(grokDir, { recursive: true });
  const now = new Date();
  const todayIso = now.toISOString();
  const todayKey = `${now.getFullYear()}-${String(now.getMonth() + 1).padStart(2, "0")}-${String(now.getDate()).padStart(2, "0")}`;

  // 2,001 distinct model buckets (1M input each at $2/M via grok-4 prefix fallback = $2.00 each -> $4,002.00)
  // plus 1 explicit reported charge of $2.50 with 123 tokens -> $4,004.50 and 2,001,000,123 tokens.
  const lines: string[] = [];
  for (let i = 0; i < 2001; i += 1) {
    lines.push(
      JSON.stringify({
        timestamp: todayIso,
        model: `grok-4-m${i}`,
        usage: { inputTokens: 1_000_000, outputTokens: 0, cacheReadTokens: 0 },
      }),
    );
  }
  lines.push(
    JSON.stringify({
      timestamp: todayIso,
      model: "grok-4.7",
      costUsd: 2.5,
      usage: { totalTokens: 123 },
    }),
  );
  fs.writeFileSync(path.join(grokDir, "many.jsonl"), lines.join("\n") + "\n");

  const rawOut = execFileSync(
    process.execPath,
    [
      "-e",
      REMOTE_SPEND_NODE_SCRIPT,
      JSON.stringify({ enabled: { claude: false, codex: false, grok: true, cursor: false, agy: false }, spawnBg: false }),
    ],
    { env: { ...process.env, HOME: tmp }, encoding: "utf8" },
  );
  const rawProfile = JSON.parse(rawOut).profiles[0];
  expect(rawProfile.tokenBuckets).toBeUndefined();
  expect(rawProfile.todayKey).toBe(todayKey);
  expect(rawProfile.reported).toEqual([{ day: todayKey, tokens: 123, costUsd: 2.5, cacheSavingsUsd: 0 }]);

  const parsed = parseRemoteSpendJson(rawOut).profiles[0]!;
  expect(parsed.tokenBuckets).toBeUndefined();
  expect(parsed.todayKey).toBe(todayKey);
  expect(parsed.reported).toEqual([{ day: todayKey, tokens: 123, costUsd: 2.5, cacheSavingsUsd: 0 }]);
  expect(parsed.todayUsd).toBe(4004.5);
  expect(parsed.thirtyDaysUsd).toBe(4004.5);
  expect(parsed.tokens30d).toBe(2_001_000_123);
});
