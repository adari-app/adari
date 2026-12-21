#!/usr/bin/env node
// Run with Node 22.18+ from a checkout. Both inputs can be local JSON fixtures.
//
// The output is a pure function of scripts/catalog-baseline.json (the verified
// rows, edited by hand) and the two feeds. The catalog files already on disk are
// only compared with the result, so yesterday's synced rows are never an input.
// A verified row changed in catalog/ must change in the baseline too.
import { mkdir, readFile, rename, writeFile } from "node:fs/promises";
import { registerHooks } from "node:module";
import path from "node:path";
import { parseArgs } from "node:util";
import { fileURLToPath } from "node:url";

// Resolve the desktop bundler's extensionless sibling import in native Node.
const resolver = registerHooks({
  resolve(specifier, context, next) {
    return next(specifier === "./model-catalog" ? "./model-catalog.ts" : specifier, context);
  },
});
const { catalogByteLimit, isPricingCatalog, isModelsCatalog, prices, safeCatalogModel } =
  await import("../desktop/src/shared/dynamic-catalog.ts");
const { cleanLabel, isModelId } = await import("../desktop/src/shared/model-catalog.ts");
resolver.deregister();

const baselinePath = fileURLToPath(new URL("./catalog-baseline.json", import.meta.url));
const defaultOutDir = fileURLToPath(new URL("../catalog", import.meta.url));
const { values } = parseArgs({
  options: {
    "dry-run": { type: "boolean" },
    check: { type: "boolean" },
    validate: { type: "boolean" },
    "out-dir": { type: "string", default: defaultOutDir },
    litellm: {
      type: "string",
      default: "https://raw.githubusercontent.com/BerriAI/litellm/main/model_prices_and_context_window.json",
    },
    "models-dev": { type: "string", default: "https://models.dev/api.json" },
  },
});

const outDir = path.resolve(values["out-dir"]);
const pricingPath = path.join(outDir, "pricing.json");
const modelsPath = path.join(outDir, "models.json");

const MAX_PRICING_MODELS = 500;
const MAX_CONTEXT_WINDOWS = 500;
const MAX_MODELS_PER_AGENT = 200;
const MAX_LABEL_LENGTH = 80;
const LEVEL_RE = /^[a-z0-9][a-z0-9._-]{0,31}$/i;

function serializePretty(data) {
  return JSON.stringify(data, null, 2) + "\n";
}

function mirrorBytes(pricing, models) {
  return Buffer.byteLength(
    JSON.stringify({ schemaVersion: 1, fetchedAt: 9_999_999_999_999, source: "github", pricing, models }),
  );
}

function fitsAllLimits(pricing, models) {
  return (
    Buffer.byteLength(serializePretty(pricing)) <= catalogByteLimit &&
    Buffer.byteLength(serializePretty(models)) <= catalogByteLimit &&
    mirrorBytes(pricing, models) <= catalogByteLimit
  );
}

function validateCatalogPair(pricing, models) {
  if (!isPricingCatalog(pricing) || !isModelsCatalog(models) || !fitsAllLimits(pricing, models)) {
    throw new Error("Invalid v1 catalog or host mirror too large");
  }
}

if (values.validate) {
  // The files themselves: both must exist, and the clients' limit applies to their raw bytes.
  const [rawPricing, rawModels] = await Promise.all([readFile(pricingPath), readFile(modelsPath)]);
  if (rawPricing.length > catalogByteLimit || rawModels.length > catalogByteLimit) {
    throw new Error("Catalog file is larger than " + catalogByteLimit + " bytes");
  }
  validateCatalogPair(JSON.parse(rawPricing.toString("utf8")), JSON.parse(rawModels.toString("utf8")));
  process.exit(0);
}

/** The catalog file already in the output folder, or null when there is none or it is not a valid v1 catalog. */
async function readPublished(file, isValid) {
  let text;
  try {
    text = await readFile(file, "utf8");
  } catch (error) {
    if (error.code === "ENOENT") return null;
    throw error;
  }
  const data = JSON.parse(text);
  return isValid(data) ? data : null;
}

async function source(location) {
  if (!/^https?:\/\//i.test(location)) return JSON.parse(await readFile(location, "utf8"));
  const response = await fetch(location, { credentials: "omit", signal: AbortSignal.timeout(30_000) });
  if (!response.ok) throw new Error("Catalog upstream returned HTTP " + response.status);
  return response.json();
}

function sanitizeLabel(raw, fallbackId) {
  if (typeof raw !== "string") return "";
  let cleaned = cleanLabel(raw)
    .replace(/\s*\((?:latest|deprecated)\)\s*$/i, "")
    .replace(/[^\p{L}\p{N} .,:+_()'-]+/gu, " ")
    .replace(/\s+/g, " ")
    .trim();
  if (!cleaned && typeof fallbackId === "string") {
    cleaned = fallbackId
      .replace(/[^\p{L}\p{N} .,:+_()'-]+/gu, " ")
      .replace(/\s+/g, " ")
      .trim();
  }
  return [...cleaned].slice(0, MAX_LABEL_LENGTH).join("").trim();
}

function extractEfforts(info) {
  const opts = Array.isArray(info?.reasoning_options) ? info.reasoning_options : [];
  const effortOpt = opts.find((opt) => opt && opt.type === "effort" && Array.isArray(opt.values));
  if (!effortOpt) return [];
  const seen = new Set();
  const out = [];
  for (const raw of effortOpt.values) {
    if (typeof raw !== "string") continue;
    const level = raw.trim().toLowerCase();
    if (LEVEL_RE.test(level) && prices.identifier(level) && !seen.has(level)) {
      seen.add(level);
      out.push(level);
      if (out.length >= 32) break;
    }
  }
  return out;
}

function normalizeDate(value) {
  return typeof value === "string" && /^\d{4}-\d{2}-\d{2}/.test(value) ? value.slice(0, 10) : "";
}

function compareNewest(a, b) {
  if (a.releaseDate !== b.releaseDate) return a.releaseDate < b.releaseDate ? 1 : -1;
  return a.id < b.id ? -1 : a.id > b.id ? 1 : 0;
}

function equalWithoutUpdatedAt(a, b) {
  const { updatedAt: _a, ...restA } = a;
  const { updatedAt: _b, ...restB } = b;
  return JSON.stringify(restA) === JSON.stringify(restB);
}

const [baseline, publishedPricing, publishedModels, lite, dev] = await Promise.all([
  readFile(baselinePath, "utf8").then(JSON.parse),
  readPublished(pricingPath, isPricingCatalog),
  readPublished(modelsPath, isModelsCatalog),
  source(values.litellm),
  source(values["models-dev"]),
]);
if (!prices.record(lite) || !prices.record(dev)) throw new Error("Invalid upstream catalog");

const updatedAt = new Date().toISOString();
const curatedIds = new Set(baseline.curatedIds);
const pricing = { schemaVersion: 1, updatedAt, ...structuredClone(baseline.pricing) };
const models = { schemaVersion: 1, updatedAt, ...structuredClone(baseline.models) };

const eligible = /^(?:gpt-|o[1-9]|claude-|gemini-|grok-)/;
const nonChatId = /(?:^gpt-image|^grok-imagine|-tts(?:-|$)|-embedding|-realtime|-transcribe|-audio-preview|-image(?:-|$)|-video(?:-|$))/i;
const currentClaudePicker = /^claude-(?:opus|sonnet|haiku|fable)-(?:[5-9]|[1-9]\d+)(?:[-.]\d+)*$/;

const idFor = (name) =>
  name
    .replace(/^(?:openai|anthropic|google|gemini|xai)\//, "")
    .replace(/^claude-(opus|sonnet|haiku|fable)-(\d+)\.(\d+)$/, "claude-$1-$2-$3");

const entries = new Map();
function entry(name) {
  const id = idFor(name);
  if (
    !eligible.test(id) ||
    id.includes("/") ||
    /(?:-\d{8}|-\d{4}-\d\d-\d\d|:latest)$/.test(id) ||
    nonChatId.test(id)
  ) {
    return;
  }
  if (!prices.identifier(id)) return;
  if (!entries.has(id)) entries.set(id, { id, releaseDate: "", deprecated: false, efforts: [], rates: [] });
  return entries.get(id);
}

function usd(n, scale = 1) {
  if (typeof n !== "number" || !Number.isFinite(n) || n < 0 || n * scale > 10_000) {
    throw new Error("Invalid upstream rate");
  }
  return Number((n * scale).toPrecision(12));
}

function parseContextWindow(raw) {
  if (raw == null || raw === 0) return null;
  if (typeof raw === "number" && raw < 0) {
    throw new Error("Invalid v1 catalog context window");
  }
  return prices.positiveInt(raw) ? raw : null;
}

const TIER_FIELDS = {
  input: "inputAboveThresholdPerMTokUSD",
  output: "outputAboveThresholdPerMTokUSD",
  read: "cacheReadAboveThresholdPerMTokUSD",
  write: "cacheCreationAboveThresholdPerMTokUSD",
  hour: "cacheCreation1hAboveThresholdPerMTokUSD",
};

/** A long-context tier in catalog fields, or null when it lacks a size, an input rate or an output rate. */
function tierRow(threshold, tierRates, scale = 1) {
  if (!prices.positiveInt(threshold) || tierRates.input == null || tierRates.output == null) return null;
  const row = { longContextThresholdTokens: threshold };
  for (const [key, field] of Object.entries(TIER_FIELDS)) {
    if (tierRates[key] != null) row[field] = usd(tierRates[key], scale);
  }
  return row;
}

/** models.dev: `cost.tiers` names the exact size, `cost.context_over_200k` is the older form. v1 holds one tier: the first. */
function devTier(cost) {
  const tiers = (Array.isArray(cost.tiers) ? cost.tiers : [])
    .filter((tier) => tier?.tier?.type === "context" && prices.positiveInt(tier.tier.size))
    .sort((a, b) => a.tier.size - b.tier.size);
  const tier = tiers[0] ?? cost.context_over_200k;
  if (!prices.record(tier)) return null;
  return tierRow(tiers[0]?.tier.size ?? 200_000, {
    input: tier.input,
    output: tier.output,
    read: tier.cache_read,
    write: tier.cache_write,
  });
}

/** litellm: `*_above_<N>k_tokens` fields, the smallest N. */
function liteTier(info) {
  const sizes = Object.keys(info)
    .map((key) => /^input_cost_per_token_above_(\d+)k_tokens$/.exec(key)?.[1])
    .filter((size) => size !== undefined && info[`input_cost_per_token_above_${size}k_tokens`] != null)
    .sort((a, b) => a - b);
  if (sizes.length === 0) return null;
  const above = (field) => info[`${field}_above_${sizes[0]}k_tokens`];
  return tierRow(
    sizes[0] * 1000,
    {
      input: above("input_cost_per_token"),
      output: above("output_cost_per_token"),
      read: above("cache_read_input_token_cost"),
      write: above("cache_creation_input_token_cost"),
      hour: above("cache_creation_input_token_cost_above_1hr"),
    },
    1_000_000,
  );
}

/** Fast mode as v1's one multiplier: only when input and output rise by the same factor. */
function fastMultiplier(base, fast) {
  if (!(base.input > 0) || !(base.output > 0) || fast?.input == null || fast.output == null) return null;
  const factor = (key) => Number((usd(fast[key]) / usd(base[key])).toFixed(4));
  const value = factor("input");
  return value === factor("output") && value > 1 && value <= 10 ? value : null;
}

for (const provider of ["openai", "anthropic", "google", "xai"]) {
  for (const [name, info] of Object.entries(dev[provider]?.models ?? {})) {
    if (!prices.record(info)) continue;
    if (typeof info.type === "string" && !["chat", "text", "responses"].includes(info.type)) continue;
    if (Array.isArray(info.modalities?.output) && !info.modalities.output.includes("text")) continue;
    const item = entry(name);
    if (!item) continue;
    if (typeof info.name === "string" && info.name.trim()) item.label = info.name;
    const ctx = parseContextWindow(info.limit?.context);
    if (ctx !== null) item.window = ctx;
    if (info.status === "deprecated") item.deprecated = true;
    const release = normalizeDate(info.release_date) || normalizeDate(info.last_updated);
    if (release > item.releaseDate) item.releaseDate = release;
    const efforts = extractEfforts(info);
    if (efforts.length > 0) item.efforts = efforts;
    if (info.cost?.input != null && info.cost.output != null) {
      const base = { input: usd(info.cost.input), output: usd(info.cost.output) };
      const fast = fastMultiplier(base, info.experimental?.modes?.fast?.cost);
      item.rates.push({ ...base, tier: devTier(info.cost), fast });
    }
    if (info.cost?.input != null) item.input = usd(info.cost.input);
    if (info.cost?.output != null) item.output = usd(info.cost.output);
    if (info.cost?.cache_read != null) item.read = usd(info.cost.cache_read);
    if (info.cost?.cache_write != null) item.write = usd(info.cost.cache_write);
  }
}

for (const [name, info] of Object.entries(lite)) {
  if (!prices.record(info)) continue;
  if (info.mode && !["chat", "responses", "text_completion"].includes(info.mode)) continue;
  const item = entry(name);
  if (!item) continue;
  if (item.window == null) {
    const ctx = parseContextWindow(info.max_input_tokens);
    if (ctx !== null) item.window = ctx;
  }
  if (typeof info.default_reasoning_effort === "string") {
    const def = info.default_reasoning_effort.trim().toLowerCase();
    if (LEVEL_RE.test(def) && prices.identifier(def)) {
      item.defaultEffort = def;
    }
  }
  for (const [key, field] of Object.entries({
    input: "input_cost_per_token",
    output: "output_cost_per_token",
    read: "cache_read_input_token_cost",
    write: "cache_creation_input_token_cost",
    hour: "cache_creation_input_token_cost_above_1hr",
  })) {
    if (info[field] != null) item[key] = usd(info[field], 1_000_000);
  }
  if (info.input_cost_per_token != null && info.output_cost_per_token != null) {
    const perMTok = (field) => (info[field] == null ? null : usd(info[field], 1_000_000));
    const base = { input: perMTok("input_cost_per_token"), output: perMTok("output_cost_per_token") };
    // OpenAI's priority tier is what Codex's fast mode bills. Other providers' priority tier is not a fast mode.
    const priority = { input: perMTok("input_cost_per_token_priority"), output: perMTok("output_cost_per_token_priority") };
    const fast = /^(?:gpt-|o\d)/.test(item.id) ? fastMultiplier(base, priority) : null;
    item.rates.push({ ...base, tier: liteTier(info), fast });
  }
}

const baselinePricingKeys = new Set(Object.keys(baseline.pricing.models));
const baselineWindowKeys = new Set(Object.keys(baseline.models.contextWindows));
const baselineAgentCounts = Object.fromEntries(
  Object.entries(baseline.models.agents).map(([agent, list]) => [agent, list.length]),
);

/**
 * The exact row for one upstream model. An exact row hides the family fallback on the clients, so it must not
 * say less than that fallback does: the tier and fast mode come from the feed whose base rates the row uses,
 * else from the verified row the clients would price this model with, when that row's base rates are the same.
 * A fallback with other base rates is a different price, and nothing is taken from it.
 */
function pricingRow(item) {
  const verified = prices.resolve(item.id, pricing);
  const sameRates = verified?.inputPerMTokUSD === item.input && verified.outputPerMTokUSD === item.output;
  const inherited = sameRates ? { ...verified } : {};
  // A cache rate that differs from the verified row's makes that row's long-context cache rate wrong here too.
  for (const [key, field] of [
    ["read", "cacheReadPerMTokUSD"],
    ["write", "cacheCreationPerMTokUSD"],
    ["hour", "cacheCreation1hPerMTokUSD"],
  ]) {
    if (item[key] != null && item[key] !== inherited[field]) delete inherited[TIER_FIELDS[key]];
  }
  const sources = item.rates.filter((rate) => rate.input === item.input && rate.output === item.output);
  const tier = sources.findLast((rate) => rate.tier)?.tier;
  if (tier && tier.longContextThresholdTokens !== inherited.longContextThresholdTokens) {
    for (const field of Object.values(TIER_FIELDS)) delete inherited[field];
  }
  // Fast mode is granted by the verified rows alone: a feed can only restate the multiplier of a model that has one
  // there. A model's own verified multiplier outlives a change of its base rates.
  const fast =
    verified?.fastMultiplier == null
      ? null
      : (sources.findLast((rate) => rate.fast)?.fast ?? inherited.fastMultiplier ?? pricing.models[item.id]?.fastMultiplier);
  return {
    ...inherited,
    inputPerMTokUSD: item.input,
    outputPerMTokUSD: item.output,
    cacheReadPerMTokUSD: item.read ?? inherited.cacheReadPerMTokUSD ?? item.input,
    ...(item.write != null && { cacheCreationPerMTokUSD: item.write }),
    ...(item.hour != null && { cacheCreation1hPerMTokUSD: item.hour }),
    ...(fast != null && { fastMultiplier: fast }),
    ...(/^(?:gpt-|o\d)/.test(item.id) && { cacheReadTokensAreInputSubset: true }),
    ...tier,
  };
}

const newPricing = [];
const newWindows = [];
const newAgentRows = { claude: [], codex: [], grok: [] };

// Baseline rows first: a new model's fallback is the refreshed row, as it is on the clients.
const refreshable = [...entries.values()].filter((item) => !curatedIds.has(item.id));
refreshable.sort((a, b) => baselinePricingKeys.has(b.id) - baselinePricingKeys.has(a.id));
for (const item of refreshable) {
  const { id, releaseDate } = item;
  if (item.window != null) {
    if (baselineWindowKeys.has(id)) models.contextWindows[id] = item.window;
    else newWindows.push({ id, releaseDate, window: item.window });
  }
  if (item.input != null && item.output != null) {
    const row = pricingRow(item);
    if (!isPricingCatalog({ schemaVersion: 1, updatedAt, models: { [id]: row } })) continue;
    if (baselinePricingKeys.has(id)) pricing.models[id] = row;
    else newPricing.push({ id, releaseDate, row });
  }
}

newPricing.sort(compareNewest);
for (const { id, row } of newPricing) {
  if (Object.keys(pricing.models).length >= MAX_PRICING_MODELS) break;
  pricing.models[id] = row;
}

newWindows.sort(compareNewest);
for (const { id, window } of newWindows) {
  if (Object.keys(models.contextWindows).length >= MAX_CONTEXT_WINDOWS) break;
  models.contextWindows[id] = window;
}

for (const item of entries.values()) {
  const { id } = item;
  if (item.deprecated || !pricing.models[id] || !item.label) continue;
  // Antigravity takes only its CLI's own ids, one per level: its picker keeps the baseline rows.
  if (id.startsWith("gemini-")) continue;
  const agent = id.startsWith("claude-") ? "claude" : id.startsWith("grok-") ? "grok" : "codex";
  if (agent === "claude" && !currentClaudePicker.test(id)) continue;
  const existing = models.agents[agent] ?? [];
  if (existing.some((m) => m.id === id)) continue;
  if (!isModelId(agent, id)) continue;

  const efforts = item.efforts ?? [];
  const defaultEffort = item.defaultEffort && efforts.includes(item.defaultEffort) ? item.defaultEffort : null;
  const primaryLabel = sanitizeLabel(item.label, id);
  let candidate = { id, label: primaryLabel, group: null, efforts, defaultEffort, isDefault: false };
  if (!safeCatalogModel(agent, candidate)) {
    const fallbackLabel = sanitizeLabel(id, id);
    candidate = { id, label: fallbackLabel, group: null, efforts, defaultEffort, isDefault: false };
    if (!safeCatalogModel(agent, candidate)) continue;
  }
  newAgentRows[agent].push({ id, releaseDate: item.releaseDate, candidate });
}

for (const [agent, additions] of Object.entries(newAgentRows)) {
  additions.sort(compareNewest);
  const list = (models.agents[agent] ??= []);
  for (const { candidate } of additions) {
    if (list.length >= MAX_MODELS_PER_AGENT) break;
    list.push(candidate);
  }
}

// Trim oldest synced entries deterministically if payload size exceeds 512 KB.
while (!fitsAllLimits(pricing, models)) {
  let trimmed = false;
  const trimmableAgents = Object.entries(models.agents)
    .filter(([agent, list]) => list.length > (baselineAgentCounts[agent] ?? 0))
    .sort((a, b) => b[1].length - a[1].length);
  if (trimmableAgents.length > 0) {
    trimmableAgents[0][1].pop();
    trimmed = true;
  }
  if (!trimmed) {
    const extraWindowKeys = Object.keys(models.contextWindows).filter((k) => !baselineWindowKeys.has(k));
    if (extraWindowKeys.length > 0) {
      delete models.contextWindows[extraWindowKeys.at(-1)];
      trimmed = true;
    }
  }
  if (!trimmed) {
    const extraPricingKeys = Object.keys(pricing.models).filter((k) => !baselinePricingKeys.has(k));
    if (extraPricingKeys.length > 0) {
      delete pricing.models[extraPricingKeys.at(-1)];
      trimmed = true;
    }
  }
  if (!trimmed) break;
}

const pricingChanged = !publishedPricing || !equalWithoutUpdatedAt(pricing, publishedPricing);
const modelsChanged = !publishedModels || !equalWithoutUpdatedAt(models, publishedModels);
if (!pricingChanged) pricing.updatedAt = publishedPricing.updatedAt;
if (!modelsChanged) models.updatedAt = publishedModels.updatedAt;

validateCatalogPair(pricing, models);

const output = { pricing, models };
if (values["dry-run"]) {
  console.log(JSON.stringify(output, null, 2));
} else if (values.check) {
  if (pricingChanged || modelsChanged) {
    process.exit(1);
  }
} else {
  await mkdir(outDir, { recursive: true });
  const writes = [
    { changed: pricingChanged, file: pricingPath, text: serializePretty(pricing) },
    { changed: modelsChanged, file: modelsPath, text: serializePretty(models) },
  ];
  for (const { changed, file, text } of writes) {
    if (!changed) continue;
    const temp = file + "." + process.pid + ".tmp";
    await writeFile(temp, text, { flag: "wx" });
    await rename(temp, file);
  }
}
