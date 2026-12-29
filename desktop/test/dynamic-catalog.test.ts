import { execFileSync } from "node:child_process";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { describe, expect, it } from "vitest";
import { bundledModels, bundledPricing, catalogByteLimit, isModelsCatalog, isPricingCatalog, prices } from "../src/shared/dynamic-catalog";
import { agyBuiltIn, claudeFallback } from "../src/shared/model-catalog";

const syncScript = path.resolve(__dirname, "../../scripts/sync-catalog.mjs");

/** A scratch folder with both feeds as local files, and the sync run on them. */
function syncBench() {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), "catalog-sync-"));
  const lite = path.join(root, "lite.json");
  const dev = path.join(root, "dev.json");
  const outDir = path.join(root, "out");
  const read = (name: string) => JSON.parse(fs.readFileSync(path.join(outDir, name), "utf8"));
  return {
    outDir,
    feeds(devData: unknown, liteData: unknown = {}) {
      fs.writeFileSync(dev, JSON.stringify(devData));
      fs.writeFileSync(lite, JSON.stringify(liteData));
    },
    run: (...extra: string[]) =>
      execFileSync(process.execPath, [syncScript, "--litellm", lite, "--models-dev", dev, "--out-dir", outDir, ...extra], { encoding: "utf8", stdio: "pipe" }),
    published: () => ({ pricing: read("pricing.json"), models: read("models.json") }),
    remove: () => fs.rmSync(root, { recursive: true, force: true }),
  };
}

/** What the Usage page would charge for one turn. */
function turnCost(pricing: typeof bundledPricing, model: string, inputTokens: number, fastMode = false): number {
  return prices.price(prices.bucket("2026-12-22", model, { inputTokens, outputTokens: 10_000, fastMode }, pricing), pricing).costUsd;
}

describe("declarative catalog v1", () => {
  it("bundles the canonical lists and resolves ordered family fallbacks", () => {
    expect(isPricingCatalog(bundledPricing)).toBe(true);
    expect(isModelsCatalog(bundledModels)).toBe(true);
    expect(Object.keys(bundledPricing.models).length).toBeGreaterThanOrEqual(50);
    expect(bundledModels.agents.claude?.slice(0, claudeFallback.length)).toEqual(claudeFallback);
    expect(bundledModels.agents.agy?.slice(0, agyBuiltIn.length)).toEqual(agyBuiltIn);
    expect(bundledPricing.models["claude-opus-5-6"]).toEqual({
      inputPerMTokUSD: 4,
      outputPerMTokUSD: 20,
      cacheReadPerMTokUSD: 0.2,
      cacheCreationPerMTokUSD: 5,
      cacheCreation1hPerMTokUSD: 8,
      fastMultiplier: 2,
    });
    expect(bundledPricing.models["claude-sonnet-5-6"]).toEqual({
      inputPerMTokUSD: 2,
      outputPerMTokUSD: 10,
      cacheReadPerMTokUSD: 0.1,
      cacheCreationPerMTokUSD: 2.5,
      cacheCreation1hPerMTokUSD: 4,
    });
    expect(prices.resolve("claude-opus-5-9", bundledPricing)).toEqual(bundledPricing.models["claude-opus-5-6"]);
    expect(prices.resolve("claude-sonnet-5-9", bundledPricing)).toEqual(bundledPricing.models["claude-sonnet-5-6"]);
    expect(bundledModels.contextWindows?.["claude-opus-5-6"]).toBe(1_000_000);
    expect(bundledModels.contextWindows?.["claude-sonnet-5-6"]).toBe(1_000_000);
    expect(bundledModels.contextWindows?.["gpt-6.3-astra"]).toBe(400_000);
    expect(bundledModels.agents.opencode?.map((m) => m.id)).toContain("anthropic/claude-opus-5-6");
    expect(bundledModels.agents.opencode?.map((m) => m.id)).toContain("anthropic/claude-sonnet-5-6");
    expect(prices.resolve("openai/gpt-6.8-astra-high", bundledPricing)).toEqual(bundledPricing.models["gpt-6.3-astra"]);
    expect(prices.resolve("constructor", bundledPricing)).toBeNull();
    expect(prices.resolve("gpt-6.8-luna", bundledPricing)?.inputPerMTokUSD).toBe(0.1);
    expect(prices.resolve("claude-fable-5.2", bundledPricing)?.cacheCreation1hPerMTokUSD).toBe(16);
    const changed = { ...bundledPricing, prefixFallbacks: [{ prefix: "family-", target: "gemini-4-neon" }] };
    expect(prices.resolve("family-new", changed)?.outputPerMTokUSD).toBe(15);
  });

  it("rejects malformed, negative, nonfinite, oversized or executable data", () => {
    const row = bundledPricing.models["gpt-6.3-astra"]!;
    for (const bad of [
      { inputPerMTokUSD: -1 }, { outputPerMTokUSD: Infinity }, { cacheReadPerMTokUSD: "2" },
      { cacheCreation1hPerMTokUSD: 10001 }, { fastMultiplier: 0 }, { fastMultiplier: 11 },
      { longContextThresholdTokens: 1.2 }, { longContextThresholdTokens: 100000001 },
      { cacheReadTokensAreInputSubset: 1 }, { command: "sh" },
    ]) expect(isPricingCatalog({ ...bundledPricing, prefixFallbacks: [], models: { m: { ...row, ...bad } } })).toBe(false);
    for (const bad of [
      { schemaVersion: 2 }, { updatedAt: 0 }, { models: [] }, { models: null },
      { models: Object.fromEntries(Array.from({ length: 501 }, (_, i) => ["model" + i, row])) },
      { prefixFallbacks: Array(101).fill(bundledPricing.prefixFallbacks![0]) },
      { prefixFallbacks: [{ prefix: "", target: "gpt-6.3-astra" }] },
    ]) expect(isPricingCatalog({ ...bundledPricing, ...bad })).toBe(false);
    const m = agyBuiltIn[0]!;
    for (const bad of [
      { id: "x; exit" }, { id: "-flag" }, { label: "a".repeat(257) }, { label: "name@example.org" },
      { variants: ["$(id)"] }, { note: "/Users/test/account" }, { args: ["foo"] }, { efforts: ["--flag"] },
    ]) expect(isModelsCatalog({ ...bundledModels, agents: { agy: [{ ...m, ...bad }] } })).toBe(false);
    for (const bad of [
      { agents: { unknown: [] } }, { agents: { agy: Array(201).fill(m) } }, { contextWindows: { m: 0 } },
      { contextWindows: { m: 100000001 } }, { contextWindows: { m: 1.5 } },
      { contextWindows: Object.fromEntries(Array.from({ length: 501 }, (_, i) => ["id" + i, 1])) },
    ]) expect(isModelsCatalog({ ...bundledModels, ...bad })).toBe(false);
  });

  it("syncs local upstream fixtures with curated overrides and validates before writing", () => {
    const root = fs.mkdtempSync(path.join(os.tmpdir(), "catalog-sync-"));
    try {
      const lite = path.join(root, "lite.json");
      const dev = path.join(root, "dev.json");
      const script = path.resolve(__dirname, "../../scripts/sync-catalog.mjs");
      const run = () => execFileSync(process.execPath, [script, "--dry-run", "--litellm", lite, "--models-dev", dev],
        { encoding: "utf8", stdio: "pipe" });
      const entry = { input_cost_per_token: 0.000003, output_cost_per_token: 0.000008, cache_read_input_token_cost: 0.0000003 };
      fs.writeFileSync(lite, JSON.stringify({ "gpt-6.3-astra": entry, "openai/gpt-new": entry, "claude-fable-5-2": entry }));
      fs.writeFileSync(dev, JSON.stringify({ openai: { models: { "gpt-new": { name: "GPT New", limit: { context: 65536 } } } },
        google: { models: { "gemini-4-neon": { cost: { input: 99, output: 100 } }, "gemini-new": { name: "Gemini New", cost: { input: 2, output: 8 } } } } }));
      const { pricing, models } = JSON.parse(run());
      expect(isPricingCatalog(pricing)).toBe(true);
      expect(isModelsCatalog(models)).toBe(true);
      for (const key of ["gpt-6.3-astra", "claude-fable-5-2", "gemini-4-neon"]) expect(pricing.models[key]).toEqual(bundledPricing.models[key]);
      expect(pricing.prefixFallbacks).toEqual(bundledPricing.prefixFallbacks);
      expect(pricing.models["gpt-new"]).toMatchObject({ inputPerMTokUSD: 3, outputPerMTokUSD: 8, cacheReadPerMTokUSD: 0.3 });
      expect(models.contextWindows["gpt-new"]).toBe(65536);
      // Antigravity's picker keeps its CLI's leveled ids: a Gemini API id is priced, never offered.
      expect(pricing.models["gemini-new"]).toMatchObject({ inputPerMTokUSD: 2, outputPerMTokUSD: 8 });
      expect(models.agents.agy).toEqual(agyBuiltIn);
      fs.writeFileSync(lite, JSON.stringify({ "gpt-new": { ...entry, input_cost_per_token: -1 } }));
      expect(run).toThrow(/Invalid upstream rate/);
      fs.writeFileSync(lite, "{}");
      fs.writeFileSync(dev, JSON.stringify({ openai: { models: { "gpt-new": { limit: { context: -1 } } } } }));
      expect(run).toThrow(/Invalid v1 catalog/);
    } finally {
      fs.rmSync(root, { recursive: true, force: true });
    }
  });

  it("sanitizes dirty upstream feeds, extracts efforts and defaultEffort, enforces v1 caps, and stays idempotent", () => {
    const root = fs.mkdtempSync(path.join(os.tmpdir(), "catalog-sync-hardened-"));
    try {
      const lite = path.join(root, "lite.json");
      const dev = path.join(root, "dev.json");
      const outDir = path.join(root, "out");
      const script = path.resolve(__dirname, "../../scripts/sync-catalog.mjs");
      const run = (...extra: string[]) =>
        execFileSync(
          process.execPath,
          [script, "--litellm", lite, "--models-dev", dev, "--out-dir", outDir, ...extra],
          { encoding: "utf8", stdio: "pipe" },
        );

      const openaiModels: Record<string, unknown> = {
        "gpt-image-2": {
          name: "gpt-image-2",
          type: "image",
          modalities: { output: ["image"] },
          limit: { context: 0 },
        },
        "gpt-dirty-label": {
          name: "GPT Dirty / Password @example.org",
          release_date: "2026-12-20",
          limit: { context: 128_000 },
          cost: { input: 2, output: 8, cache_read: 0.2 },
          reasoning_options: [{ type: "effort", values: ["low", "medium", "high"] }],
        },
        "gpt-invalid;id": {
          name: "Bad Id",
          limit: { context: 64_000 },
          cost: { input: 1, output: 2 },
        },
      };
      const liteData: Record<string, unknown> = {
        "claude-opus-5-6": {
          mode: "chat",
          max_input_tokens: 1_000_000,
          input_cost_per_token: 0.000004,
          output_cost_per_token: 0.00002,
          cache_read_input_token_cost: 0.0000002,
          cache_creation_input_token_cost: 0.000005,
          cache_creation_input_token_cost_above_1hr: 0.000008,
          default_reasoning_effort: "medium",
        },
        "claude-opus-5-7": {
          mode: "chat",
          max_input_tokens: 1_000_000,
          input_cost_per_token: 0.000004,
          output_cost_per_token: 0.00002,
          cache_read_input_token_cost: 0.0000002,
          cache_creation_input_token_cost: 0.000005,
          cache_creation_input_token_cost_above_1hr: 0.000008,
          default_reasoning_effort: "medium",
        },
        "gpt-dirty-label": {
          mode: "chat",
          default_reasoning_effort: "high",
        },
      };
      // Generate > 520 synthetic OpenAI models to verify deterministic v1 caps (<= 500 pricing/context, <= 200 per agent).
      for (let i = 0; i < 520; i += 1) {
        const id = `gpt-synth-${String(i).padStart(3, "0")}`;
        const year = 2024 + Math.floor(i / 260);
        const day = (i % 28) + 1;
        const month = (Math.floor(i / 28) % 12) + 1;
        openaiModels[id] = {
          name: `GPT Synth ${i}`,
          release_date: `${year}-${String(month).padStart(2, "0")}-${String(day).padStart(2, "0")}`,
          limit: { context: 128_000 },
          cost: { input: 1, output: 4, cache_read: 0.1 },
        };
      }

      fs.writeFileSync(lite, JSON.stringify(liteData));
      fs.writeFileSync(
        dev,
        JSON.stringify({
          openai: { models: openaiModels },
          xai: {
            models: {
              "grok-imagine-video": {
                name: "Grok Imagine Video",
                type: "video",
                modalities: { output: ["video"] },
                limit: { context: 0 },
              },
            },
          },
          anthropic: {
            models: {
              "claude-opus-5-6": {
                name: "Claude Opus 5.6",
                release_date: "2026-12-21",
                limit: { context: 1_000_000 },
                cost: { input: 4, output: 20, cache_read: 0.2, cache_write: 5 },
                reasoning_options: [{ type: "effort", values: ["low", "medium", "high", "xhigh", "max"] }],
              },
              "claude-opus-5-7": {
                name: "Claude Opus 5.7",
                release_date: "2026-12-22",
                limit: { context: 1_000_000 },
                cost: { input: 4, output: 20, cache_read: 0.2, cache_write: 5 },
                reasoning_options: [{ type: "effort", values: ["low", "medium", "high", "xhigh", "max"] }],
              },
              "claude-3-5-sonnet": {
                name: "Claude 3.5 Sonnet",
                release_date: "2024-10-22",
                limit: { context: 200_000 },
                cost: { input: 3, output: 15, cache_read: 0.3, cache_write: 3.75 },
              },
              "claude-opus-4-5": {
                name: "Claude Opus 4.5 (latest)",
                status: "deprecated",
                release_date: "2025-11-24",
                limit: { context: 200_000 },
                cost: { input: 5, output: 25, cache_read: 0.5, cache_write: 6.25 },
              },
            },
          },
        }),
      );

      // Pass 1: writes valid bounded v1 catalogs.
      run();
      run("--validate");
      const pricing1 = JSON.parse(fs.readFileSync(path.join(outDir, "pricing.json"), "utf8"));
      const models1 = JSON.parse(fs.readFileSync(path.join(outDir, "models.json"), "utf8"));
      expect(isPricingCatalog(pricing1)).toBe(true);
      expect(isModelsCatalog(models1)).toBe(true);
      expect(Object.keys(pricing1.models).length).toBeLessThanOrEqual(500);
      expect(Object.keys(models1.contextWindows).length).toBeLessThanOrEqual(500);
      expect(models1.agents.codex.length).toBeLessThanOrEqual(200);
      expect(models1.contextWindows["gpt-image-2"]).toBeUndefined();
      expect(models1.contextWindows["grok-imagine-video"]).toBeUndefined();

      // Claude picker stays clean: 4 aliases first, current 5.x models with efforts + defaultEffort, no legacy 3.x or deprecated 4.5.
      expect(models1.agents.claude.slice(0, claudeFallback.length)).toEqual(claudeFallback);
      expect(models1.agents.claude.find((m: { id: string }) => m.id === "claude-opus-5-6")).toMatchObject({
        label: "Claude Opus 5.6",
        efforts: ["low", "medium", "high", "xhigh", "max"],
        defaultEffort: "medium",
      });
      expect(models1.agents.claude.find((m: { id: string }) => m.id === "claude-opus-5-7")).toMatchObject({
        label: "Claude Opus 5.7",
        efforts: ["low", "medium", "high", "xhigh", "max"],
        defaultEffort: "medium",
      });
      expect(pricing1.models["claude-opus-5-7"]).toMatchObject({
        inputPerMTokUSD: 4,
        outputPerMTokUSD: 20,
        cacheReadPerMTokUSD: 0.2,
        cacheCreationPerMTokUSD: 5,
        cacheCreation1hPerMTokUSD: 8,
      });
      expect(models1.agents.claude.some((m: { id: string }) => m.id === "claude-3-5-sonnet")).toBe(false);
      expect(models1.agents.claude.some((m: { id: string }) => m.id === "claude-opus-4-5")).toBe(false);
      expect(models1.agents.codex.find((m: { id: string }) => m.id === "gpt-dirty-label")).toMatchObject({
        label: "gpt-dirty-label",
        efforts: ["low", "medium", "high"],
        defaultEffort: "high",
      });

      // Pass 2: running again with unchanged upstream is a strict no-op (same updatedAt, same inodes, --check exits 0).
      const pricingIno = fs.statSync(path.join(outDir, "pricing.json")).ino;
      const modelsIno = fs.statSync(path.join(outDir, "models.json")).ino;
      run("--check");
      run();
      expect(fs.statSync(path.join(outDir, "pricing.json")).ino).toBe(pricingIno);
      expect(fs.statSync(path.join(outDir, "models.json")).ino).toBe(modelsIno);
      expect(JSON.parse(fs.readFileSync(path.join(outDir, "pricing.json"), "utf8")).updatedAt).toBe(pricing1.updatedAt);
      expect(JSON.parse(fs.readFileSync(path.join(outDir, "models.json"), "utf8")).updatedAt).toBe(models1.updatedAt);
    } finally {
      fs.rmSync(root, { recursive: true, force: true });
    }
  });

  it("starts from verified rows that the shipped catalog still carries", () => {
    const baseline = JSON.parse(fs.readFileSync(path.resolve(__dirname, "../../scripts/catalog-baseline.json"), "utf8"));
    expect(bundledPricing.prefixFallbacks).toEqual(baseline.pricing.prefixFallbacks);
    for (const id of baseline.curatedIds) {
      expect(bundledPricing.models[id], id).toEqual(baseline.pricing.models[id]);
      expect(bundledModels.contextWindows?.[id], id).toBe(baseline.models.contextWindows[id]);
    }
    expect(Object.keys(bundledPricing.models)).toEqual(expect.arrayContaining(Object.keys(baseline.pricing.models)));
    for (const [agent, list] of Object.entries<unknown[]>(baseline.models.agents)) {
      expect(bundledModels.agents[agent as keyof typeof bundledModels.agents]?.slice(0, list.length), agent).toEqual(list);
    }
  });

  it("never lets a synced exact row price long context or fast mode below its family's verified row", () => {
    const bench = syncBench();
    const sol = { input: 2, output: 10, cache_read: 0.1, cache_write: 2.5 };
    const above = { input: 4, output: 15, cache_read: 0.2, cache_write: 5 };
    const liteSol = { mode: "chat", input_cost_per_token: 0.000002, output_cost_per_token: 0.00001, cache_read_input_token_cost: 0.0000001 };
    try {
      const verified = bundledPricing.models["gpt-6.1-sol"];
      const solRow = (devInfo: object | null, liteInfo?: object) => {
        bench.feeds(devInfo ? { openai: { models: { "gpt-6.2-sol": devInfo } } } : {}, liteInfo ? { "gpt-6.2-sol": liteInfo } : {});
        return JSON.parse(bench.run("--dry-run")).pricing;
      };
      for (const [name, pricing] of Object.entries({
        "models.dev tiers": solRow({ cost: { ...sol, tiers: [{ ...above, tier: { type: "context", size: 272_000 } }], context_over_200k: above }, experimental: { modes: { fast: { cost: { input: 4, output: 20 } } } } }),
        "litellm tiers": solRow(null, {
          ...liteSol,
          cache_creation_input_token_cost: 0.0000025,
          input_cost_per_token_above_272k_tokens: 0.000004,
          output_cost_per_token_above_272k_tokens: 0.000015,
          cache_read_input_token_cost_above_272k_tokens: 0.0000002,
          cache_creation_input_token_cost_above_272k_tokens: 0.000005,
          input_cost_per_token_priority: 0.000004,
          output_cost_per_token_priority: 0.00002,
        }),
        "flat in both feeds": solRow({ cost: sol }, liteSol),
      })) {
        expect(pricing.models["gpt-6.2-sol"], name).toEqual(verified);
        expect(turnCost(pricing, "gpt-6.2-sol", 300_000), name).toBeCloseTo(1.35, 6);
        expect(turnCost(pricing, "gpt-6.2-sol", 100_000, true), name).toBeCloseTo(0.6, 6);
      }

      // Other base rates are another price: the feed's own tier and fast mode, nothing from the fallback.
      bench.feeds(
        {
          openai: {
            models: {
              "gpt-6.5-terra": { cost: { input: 1, output: 5, cache_read: 0.05, context_over_200k: { input: 2, output: 7.5 } }, experimental: { modes: { fast: { cost: { input: 3, output: 15 } } } } },
              "gpt-6.5-cyber": { cost: { input: 40, output: 200 }, experimental: { modes: { fast: { cost: { input: 80, output: 300 } } } } },
              // No verified row bills fast mode for this one, so a feed cannot switch it on.
              "gpt-5.4": { cost: { input: 2.5, output: 15, cache_read: 0.25 }, experimental: { modes: { fast: { cost: { input: 5, output: 30 } } } } },
              // The feeds disagree on the base rates: the row uses litellm's, so models.dev's tier does not fit it.
              "gpt-7-split": { cost: { input: 9, output: 90, tiers: [{ input: 18, output: 180, tier: { type: "context", size: 272_000 } }] } },
            },
          },
        },
        { "gpt-7-split": { input_cost_per_token: 0.000001, output_cost_per_token: 0.000002 } },
      );
      const { models } = JSON.parse(bench.run("--dry-run")).pricing;
      expect(models["gpt-6.5-terra"]).toEqual({
        inputPerMTokUSD: 1,
        outputPerMTokUSD: 5,
        cacheReadPerMTokUSD: 0.05,
        fastMultiplier: 3,
        cacheReadTokensAreInputSubset: true,
        longContextThresholdTokens: 200_000,
        inputAboveThresholdPerMTokUSD: 2,
        outputAboveThresholdPerMTokUSD: 7.5,
      });
      expect(models["gpt-6.5-cyber"]).toEqual({ inputPerMTokUSD: 40, outputPerMTokUSD: 200, cacheReadPerMTokUSD: 40, cacheReadTokensAreInputSubset: true });
      expect(models["gpt-5.4"]).toMatchObject({ inputPerMTokUSD: 2.5, outputPerMTokUSD: 15 });
      expect(models["gpt-5.4"].fastMultiplier).toBeUndefined();
      expect(models["gpt-7-split"]).toEqual({ inputPerMTokUSD: 1, outputPerMTokUSD: 2, cacheReadPerMTokUSD: 1, cacheReadTokensAreInputSubset: true });
    } finally {
      bench.remove();
    }
  });

  it("rebuilds from the feeds every day: a no-op, then a corrected, a deprecated and a newer model at the caps", () => {
    const bench = syncBench();
    try {
      type Info = { name: string; release_date: string; status?: string; limit: { context: number }; cost: { input: number; output: number } };
      const model = (name: string, release_date: string): Info => ({ name, release_date, limit: { context: 128_000 }, cost: { input: 1, output: 4 } });
      const feed: Record<string, Info> = {
        "gpt-7-sol": model("GPT-7 Sol", "2026-12-20"),
        "gpt-7-luna": model("GPT-7 Luna", "2026-12-19"),
      };
      // Enough older models to pass every count cap; synth-000 is the newest of them.
      for (let i = 0; i < 520; i += 1) {
        feed[`gpt-synth-${String(i).padStart(3, "0")}`] = model(`GPT Synth ${i}`, new Date(Date.UTC(2025, 0, 1) - i * 86_400_000).toISOString().slice(0, 10));
      }
      const codex = (day: ReturnType<typeof bench.published>): string[] => day.models.agents.codex.map((row: { id: string }) => row.id);

      // Day 1: the caps are full, and the oldest models are the ones left out.
      bench.feeds({ openai: { models: feed } });
      bench.run();
      const day1 = bench.published();
      expect(Object.keys(day1.pricing.models)).toHaveLength(500);
      expect(Object.keys(day1.models.contextWindows)).toHaveLength(500);
      expect(codex(day1)).toHaveLength(200);
      expect(codex(day1)).toEqual(expect.arrayContaining(["gpt-7-sol", "gpt-7-luna"]));
      const lastPriced = Object.keys(day1.pricing.models).at(-1)!;
      const lastWindow = Object.keys(day1.models.contextWindows).at(-1)!;
      const lastPicked = codex(day1).at(-1)!;

      // Day 2: the same feeds change nothing, not even the timestamp.
      bench.run("--check");
      bench.run();
      expect(bench.published()).toEqual(day1);

      // Day 3: a corrected price and window, a deprecation, and a model newer than all the others.
      feed["gpt-7-sol"] = { ...feed["gpt-7-sol"]!, limit: { context: 123_456 }, cost: { input: 3, output: 12 } };
      feed["gpt-7-luna"] = { ...feed["gpt-7-luna"]!, status: "deprecated" };
      feed["gpt-8-sol"] = model("GPT-8 Sol", "2026-12-22");
      bench.feeds({ openai: { models: feed } });
      expect(() => bench.run("--check")).toThrow();
      bench.run();
      bench.run("--validate");
      const day3 = bench.published();
      expect(day3.pricing.updatedAt).not.toBe(day1.pricing.updatedAt);
      expect(day3.pricing.models["gpt-7-sol"]).toMatchObject({ inputPerMTokUSD: 3, outputPerMTokUSD: 12 });
      expect(day3.models.contextWindows["gpt-7-sol"]).toBe(123_456);
      // Deprecated: no longer offered, still priced for the turns already spent on it.
      expect(codex(day3)).not.toContain("gpt-7-luna");
      expect(day3.pricing.models["gpt-7-luna"]).toEqual(day1.pricing.models["gpt-7-luna"]);
      // The newer model takes the oldest one's place; the picker's place came from the deprecated one.
      expect(Object.keys(day3.pricing.models)).toHaveLength(500);
      expect(day3.pricing.models["gpt-8-sol"]).toBeDefined();
      expect(day3.pricing.models[lastPriced]).toBeUndefined();
      expect(day3.models.contextWindows["gpt-8-sol"]).toBe(128_000);
      expect(day3.models.contextWindows[lastWindow]).toBeUndefined();
      expect(codex(day3)).toHaveLength(200);
      expect(codex(day3)).toEqual(expect.arrayContaining(["gpt-8-sol", lastPicked]));
      // The verified rows never moved.
      expect(codex(day3).slice(0, 4)).toEqual(codex(day1).slice(0, 4));
      expect(day3.pricing.models["gpt-6.3-astra"]).toEqual(bundledPricing.models["gpt-6.3-astra"]);
    } finally {
      bench.remove();
    }
  });

  it("validates the files on disk: both present and their own bytes under the limit", () => {
    const bench = syncBench();
    try {
      expect(() => bench.run("--validate")).toThrow(/ENOENT/);
      bench.feeds({});
      bench.run();
      bench.run("--validate");
      const file = path.join(bench.outDir, "models.json");
      const text = fs.readFileSync(file, "utf8");
      fs.writeFileSync(file, text + " ".repeat(catalogByteLimit));
      expect(() => bench.run("--validate")).toThrow(/larger than/);
      fs.rmSync(file);
      expect(() => bench.run("--validate")).toThrow(/ENOENT/);
    } finally {
      bench.remove();
    }
  });
});
