import { execFileSync } from "node:child_process";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { describe, expect, it } from "vitest";
import { bundledModels, bundledPricing, isModelsCatalog, isPricingCatalog, prices } from "../src/shared/dynamic-catalog";
import { agyBuiltIn, claudeFallback } from "../src/shared/model-catalog";

describe("declarative catalog v1", () => {
  it("bundles the canonical lists and resolves ordered family fallbacks", () => {
    expect(isPricingCatalog(bundledPricing)).toBe(true);
    expect(isModelsCatalog(bundledModels)).toBe(true);
    expect(Object.keys(bundledPricing.models).length).toBeGreaterThanOrEqual(48);
    expect(bundledModels.agents.claude?.slice(0, claudeFallback.length)).toEqual(claudeFallback);
    expect(bundledModels.agents.agy?.slice(0, agyBuiltIn.length)).toEqual(agyBuiltIn);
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
      expect(models.agents.agy.at(-1).id).toBe("gemini-new");
      fs.writeFileSync(lite, JSON.stringify({ "gpt-new": { ...entry, input_cost_per_token: -1 } }));
      expect(run).toThrow(/Invalid upstream rate/);
      fs.writeFileSync(lite, "{}");
      fs.writeFileSync(dev, JSON.stringify({ openai: { models: { "gpt-new": { limit: { context: -1 } } } } }));
      expect(run).toThrow(/Invalid v1 catalog/);
    } finally {
      fs.rmSync(root, { recursive: true, force: true });
    }
  });
});
