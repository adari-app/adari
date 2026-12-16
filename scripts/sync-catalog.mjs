#!/usr/bin/env node
// Run with Node 22.18+ from a checkout. Both inputs can be local JSON fixtures.
import { readFile, rename, writeFile } from "node:fs/promises";
import { registerHooks } from "node:module";
import { parseArgs } from "node:util";
import { fileURLToPath } from "node:url";

// Resolve the desktop bundler's extensionless sibling import in native Node.
const resolver = registerHooks({
  resolve(specifier, context, next) {
    return next(specifier === "./model-catalog" ? "./model-catalog.ts" : specifier, context);
  },
});
const { bundledModels, bundledPricing, catalogByteLimit, isPricingCatalog, isModelsCatalog, prices } =
  await import("../desktop/src/shared/dynamic-catalog.ts");
resolver.deregister();

const { values } = parseArgs({ options: {
  "dry-run": { type: "boolean" },
  litellm: { type: "string", default: "https://raw.githubusercontent.com/BerriAI/litellm/main/model_prices_and_context_window.json" },
  "models-dev": { type: "string", default: "https://models.dev/api.json" },
} });

async function source(location) {
  if (!/^https?:\/\//i.test(location)) return JSON.parse(await readFile(location, "utf8"));
  const response = await fetch(location, { credentials: "omit", signal: AbortSignal.timeout(30_000) });
  if (!response.ok) throw new Error("Catalog upstream returned HTTP " + response.status);
  return response.json();
}

const [lite, dev] = await Promise.all([source(values.litellm), source(values["models-dev"])]);
if (!prices.record(lite) || !prices.record(dev)) throw new Error("Invalid upstream catalog");
const updatedAt = new Date().toISOString();
const pricing = structuredClone({ ...bundledPricing, updatedAt });
const models = structuredClone({ ...bundledModels, updatedAt });
const curated = /^(?:gpt-6|gpt-5\.6|claude-\w+-5(?:-|$)|gemini-4-|gemini-3\.8-|grok-4\.7)/;
const eligible = /^(?:gpt-|o[1-9]|claude-|gemini-|grok-)/;
const idFor = (name) => name.replace(/^(?:openai|anthropic|google|gemini|xai)\//, "").replace(/^claude-(\w+)-(\d+)\.(\d+)$/, "claude-$1-$2-$3");
const entries = new Map();
function entry(name) {
  const id = idFor(name);
  if (!eligible.test(id) || id.includes("/") || /(?:-\d{8}|-\d{4}-\d\d-\d\d|:latest)$/.test(id)) return;
  if (!prices.identifier(id)) throw new Error("Invalid model id");
  if (curated.test(id) && Object.hasOwn(bundledPricing.models, id)) return;
  if (!entries.has(id)) entries.set(id, {});
  return entries.get(id);
}
function usd(n, scale = 1) {
  if (typeof n !== "number" || !Number.isFinite(n) || n < 0 || n * scale > 10_000) throw new Error("Invalid upstream rate");
  return Number((n * scale).toPrecision(12));
}

for (const provider of ["openai", "anthropic", "google", "xai"]) {
  for (const [name, info] of Object.entries(dev[provider]?.models ?? {})) {
    const item = entry(name);
    if (!item) continue;
    item.label = info.name;
    item.window = info.limit?.context;
    item.input = info.cost?.input;
    item.output = info.cost?.output;
    item.read = info.cost?.cache_read;
    item.write = info.cost?.cache_write;
  }
}
for (const [name, info] of Object.entries(lite)) {
  if (info?.mode && !["chat", "responses", "text_completion"].includes(info.mode)) continue;
  const item = entry(name);
  if (!item) continue;
  item.window ??= info.max_input_tokens;
  for (const [key, field] of Object.entries({
    input: "input_cost_per_token", output: "output_cost_per_token", read: "cache_read_input_token_cost",
    write: "cache_creation_input_token_cost", hour: "cache_creation_input_token_cost_above_1hr",
  })) {
    if (info[field] != null) item[key] = usd(info[field], 1_000_000);
  }
}

for (const [id, item] of entries) {
  const previous = pricing.models[id];
  if (item.window != null) models.contextWindows[id] = item.window;
  if (item.input != null && item.output != null) {
    const row = {
      ...previous,
      inputPerMTokUSD: usd(item.input), outputPerMTokUSD: usd(item.output),
      cacheReadPerMTokUSD: usd(item.read ?? previous?.cacheReadPerMTokUSD ?? item.input),
    };
    if (item.write != null) row.cacheCreationPerMTokUSD = usd(item.write);
    if (item.hour != null && previous?.cacheCreation1hPerMTokUSD === undefined) row.cacheCreation1hPerMTokUSD = usd(item.hour);
    if (/^(gpt-|o\d)/.test(id)) row.cacheReadTokensAreInputSubset = true;
    pricing.models[id] = row;
  }
  if (!pricing.models[id] || !item.label) continue;
  const agent = id.startsWith("claude-") ? "claude" : id.startsWith("grok-") ? "grok" : id.startsWith("gemini-") ? "agy" : "codex";
  const list = models.agents[agent];
  if (!list.some((m) => m.id === id)) {
    list.push({ id, label: item.label, group: null, efforts: [], defaultEffort: null, isDefault: false });
  }
}
const output = { pricing, models };
const files = Object.entries(output).map(([name, data]) => ({
  file: fileURLToPath(new URL("../catalog/" + name + ".json", import.meta.url)),
  text: JSON.stringify(data, null, 2) + "\n",
}));
if (!isPricingCatalog(pricing) || !isModelsCatalog(models) || files.some(({ text }) => Buffer.byteLength(text) > catalogByteLimit) ||
    Buffer.byteLength(JSON.stringify({ schemaVersion: 1, fetchedAt: Date.now(), source: "github", ...output })) > catalogByteLimit) {
  throw new Error("Invalid v1 catalog or host mirror too large");
}
if (values["dry-run"]) {
  console.log(JSON.stringify(output, null, 2));
} else {
  for (const { file, text } of files) {
    const temp = file + "." + process.pid + ".tmp";
    await writeFile(temp, text, { flag: "wx" });
    await rename(temp, file);
  }
}
