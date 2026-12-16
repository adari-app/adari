import pricingJson from "../../../catalog/pricing.json" with { type: "json" };
import modelsJson from "../../../catalog/models.json" with { type: "json" };
import { isCatalogAgent, isCatalogModel, isModelId, type CatalogAgent, type CatalogModel } from "./model-catalog";

export interface ModelPriceRow {
  readonly inputPerMTokUSD: number;
  readonly outputPerMTokUSD: number;
  readonly cacheReadPerMTokUSD: number;
  readonly cacheCreationPerMTokUSD?: number;
  readonly cacheCreation1hPerMTokUSD?: number;
  readonly fastMultiplier?: number;
  readonly cacheReadTokensAreInputSubset?: boolean;
  readonly longContextThresholdTokens?: number;
  readonly inputAboveThresholdPerMTokUSD?: number;
  readonly outputAboveThresholdPerMTokUSD?: number;
  readonly cacheReadAboveThresholdPerMTokUSD?: number;
  readonly cacheCreationAboveThresholdPerMTokUSD?: number;
  readonly cacheCreation1hAboveThresholdPerMTokUSD?: number;
}

export interface TokenUsageSample {
  readonly inputTokens: number;
  readonly outputTokens: number;
  readonly cacheReadTokens?: number;
  readonly cacheCreationTokens?: number;
  readonly cacheCreation5mTokens?: number;
  readonly cacheCreation1hTokens?: number;
  readonly cacheReadIsInputSubset?: boolean;
  readonly fastMode?: boolean;
  readonly rateMultiplier?: number;
}

export interface PricingCatalogV1 {
  readonly schemaVersion: 1;
  readonly updatedAt: string;
  readonly models: Readonly<Record<string, ModelPriceRow>>;
  readonly prefixFallbacks?: readonly { prefix: string; contains?: string; target: string }[];
}

export interface ModelsCatalogV1 {
  readonly schemaVersion: 1;
  readonly updatedAt: string;
  readonly agents: Partial<Record<CatalogAgent, readonly CatalogModel[]>>;
  readonly contextWindows?: Readonly<Record<string, number>>;
}

export interface CatalogState {
  readonly source: "github" | "bundled";
  readonly autoRefresh: boolean;
  readonly fetchedAt: number | null;
  readonly lastError: string | null;
  readonly refreshing: boolean;
}

export interface TokenBucket {
  day: string;
  model: string;
  fast: boolean;
  longCtx: boolean;
  input: number;
  output: number;
  cacheRead: number;
  cacheCreation5m: number;
  cacheCreation1h: number;
}

export interface ReportedSpend {
  day: string;
  tokens: number;
  costUsd: number;
  cacheSavingsUsd: number;
}

export interface SpendData {
  tokenBuckets: TokenBucket[];
  reported?: ReportedSpend[];
  thresholdsUsed?: Record<string, number | null>;
}

export const catalogByteLimit = 512 * 1024;
export const bundledPricing = pricingJson as PricingCatalogV1;
export const bundledModels = modelsJson as ModelsCatalogV1;

// This pure function also ships inside the standalone SSH probe. Keep its
// implementation self-contained. Only bundled code is sent, never fetched data.
export function pricingEngine() {
  function record(value: unknown): value is Record<string, unknown> {
    return typeof value === "object" && value !== null && Object.getPrototypeOf(value) === Object.prototype;
  }
  function only(value: Record<string, unknown>, keys: string[]): boolean {
    return Object.keys(value).every((key) => keys.includes(key));
  }
  function identifier(value: unknown): value is string {
    return typeof value === "string" && value.length <= 256 && /^[a-z0-9][a-z0-9._+:/~-]*(?:\[1m\])?$/i.test(value)
      && !value.includes("..") && !value.includes("//") && !Object.hasOwn(Object.prototype, value)
      && !/(?:^|[/:])(?:sk-|ghp_|github_pat_|eyJ|AKIA|xox[baprs]-|(?:users|home|private|var|tmp)\/)/i.test(value)
      && !/^(?:javascript|data|file|vbscript):/i.test(value);
  }
  const positiveInt = (n: unknown) => typeof n === "number" && Number.isInteger(n) && n > 0 && n <= 100_000_000;
  const rate = (n: unknown) => typeof n === "number" && Number.isFinite(n) && n >= 0 && n <= 10_000;
  const rates = [
    "inputPerMTokUSD", "outputPerMTokUSD", "cacheReadPerMTokUSD", "cacheCreationPerMTokUSD",
    "cacheCreation1hPerMTokUSD", "inputAboveThresholdPerMTokUSD", "outputAboveThresholdPerMTokUSD",
    "cacheReadAboveThresholdPerMTokUSD", "cacheCreationAboveThresholdPerMTokUSD", "cacheCreation1hAboveThresholdPerMTokUSD",
  ];
  function validHeader(value: unknown): value is Record<string, unknown> {
    return record(value) && value.schemaVersion === 1 && typeof value.updatedAt === "string"
      && /^[0-9TZ:+. -]{1,256}$/.test(value.updatedAt);
  }
  function validPricing(value: unknown): value is PricingCatalogV1 {
    if (!validHeader(value) || !only(value, ["schemaVersion", "updatedAt", "models", "prefixFallbacks"])) return false;
    const { models, prefixFallbacks } = value;
    if (!record(models) || !Object.keys(models).length || Object.keys(models).length > 500) return false;
    for (const [key, row] of Object.entries(models)) {
      if (!identifier(key) || !record(row) || !rates.slice(0, 3).every((k) => rate(row[k]))) return false;
      for (const [name, n] of Object.entries(row)) {
        if (name === "fastMultiplier") {
          if (typeof n !== "number" || !Number.isFinite(n) || n < 1 || n > 10) return false;
        } else if (name === "longContextThresholdTokens") {
          if (!positiveInt(n)) return false;
        } else if (name === "cacheReadTokensAreInputSubset") {
          if (typeof n !== "boolean") return false;
        } else if (!rates.includes(name) || !rate(n)) return false;
      }
    }
    return prefixFallbacks === undefined || (Array.isArray(prefixFallbacks) && prefixFallbacks.length <= 100
      && prefixFallbacks.every((rule) => record(rule) && only(rule, ["prefix", "contains", "target"])
        && identifier(rule.prefix) && identifier(rule.target) && Object.hasOwn(models, rule.target)
        && (rule.contains === undefined || identifier(rule.contains))));
  }

  const counts = ["input", "output", "cacheRead", "cacheCreation5m", "cacheCreation1h"] as const;
  function validDay(day: unknown): day is string {
    return typeof day === "string" && /^\d{4}-\d\d-\d\d$/.test(day) && Number.isFinite(Date.parse(day))
      && new Date(day).toISOString().slice(0, 10) === day;
  }
  function validBucket(value: unknown): value is TokenBucket {
    return record(value) && Object.keys(value).length === 9 && validDay(value.day) && identifier(value.model)
      && typeof value.fast === "boolean" && typeof value.longCtx === "boolean"
      && counts.every((k) => Number.isSafeInteger(value[k]) && (value[k] as number) >= 0);
  }
  const effort = /-(?:tiered(?:-(?:minimal|low|medium|high|xhigh|max))?|minimal|low|medium|high|xhigh|max|thinking|build|fast)$/;
  function stripFastModelSuffix(model: string): string {
    return model.replace(/-fast(?=$|-(?:tiered(?:-(?:minimal|low|medium|high|xhigh|max))?|minimal|low|medium|high|xhigh|max|thinking|build)$)/i, "");
  }
  function clean(model: string): string {
    return model.trim().toLowerCase().replace(/^(?:openai|anthropic|xai|x-ai|google|cursor-)\//, "")
      .replace(/\[1m\]/g, "").replace(/-\d{8}$/, "");
  }
  function hasFastModelSuffix(model: string): boolean {
    let current = clean(model);
    for (let i = 0; i < 3; i++) {
      if (current.endsWith("-fast")) return true;
      current = current.replace(effort, "");
    }
    return false;
  }
  function resolve(model: string, catalog: PricingCatalogV1): ModelPriceRow | null {
    let current = clean(model);
    if (!current || current === "unknown") return null;
    const rows = catalog.models;
    const find = (key: string) => Object.prototype.hasOwnProperty.call(rows, key) ? rows[key] : undefined;
    for (let i = 0; i <= 3; i++) {
      const hit = find(current) ?? find(current.replace(/^claude-(opus|sonnet|haiku|fable)-(\d+)\.(\d+)$/, "claude-$1-$2-$3"));
      if (hit) return hit;
      const shorter = current.replace(effort, "");
      if (shorter === current || i === 3) break;
      current = shorter;
    }
    const rule = catalog.prefixFallbacks?.find((r) => current.startsWith(r.prefix) && (!r.contains || current.includes(r.contains)));
    return rule ? find(rule.target) ?? null : null;
  }
  function bucket(day: string, raw: string, usage: TokenUsageSample, pricing: PricingCatalogV1): TokenBucket {
    const model = identifier(raw.trim()) ? raw.trim() : "unknown";
    const row = resolve(model, pricing);
    const count = (n = 0) => Number.isSafeInteger(n) && n > 0 ? n : 0;
    const input = count(usage.inputTokens);
    const output = count(usage.outputTokens);
    const subset = usage.cacheReadIsInputSubset ?? row?.cacheReadTokensAreInputSubset === true;
    const cacheRead = Math.min(count(usage.cacheReadTokens), subset ? input : Infinity);
    const cacheCreation1h = count(usage.cacheCreation1hTokens);
    const cacheCreation5m = Math.max(count(usage.cacheCreation5mTokens), count(usage.cacheCreationTokens) - cacheCreation1h);
    const size = subset ? input : input + cacheRead + cacheCreation5m + cacheCreation1h;
    const longCtx = size > (row?.longContextThresholdTokens ?? Infinity);
    const fast = usage.fastMode === true || hasFastModelSuffix(model) || (Number.isFinite(usage.rateMultiplier) && usage.rateMultiplier! > 1);
    return { day, model, fast, longCtx, input, output, cacheRead, cacheCreation5m, cacheCreation1h };
  }
  function merge(map: Map<string, TokenBucket>, b: TokenBucket): void {
    const key = [b.day, b.model, b.fast, b.longCtx].join("|");
    const existing = map.get(key);
    if (!existing) map.set(key, { ...b });
    else if (counts.every((k) => Number.isSafeInteger(existing[k] + b[k]))) {
      for (const k of counts) existing[k] += b[k];
    }
  }
  function price(b: TokenBucket, pricing: PricingCatalogV1, subsetOverride?: boolean, multiplier = 1) {
    const row = resolve(b.model, pricing);
    const subset = subsetOverride ?? row?.cacheReadTokensAreInputSubset === true;
    const tokens = b.input + b.output + (subset ? 0 : b.cacheRead) + b.cacheCreation5m + b.cacheCreation1h;
    if (!row) return { tokens, costUsd: 0, cacheSavingsUsd: 0 };
    const read = subset ? Math.min(b.cacheRead, b.input) : b.cacheRead;
    const input = subset ? b.input - read : b.input;
    const tier = b.longCtx ? row : undefined;
    const i = tier?.inputAboveThresholdPerMTokUSD ?? row.inputPerMTokUSD;
    const o = tier?.outputAboveThresholdPerMTokUSD ?? row.outputPerMTokUSD;
    const r = tier?.cacheReadAboveThresholdPerMTokUSD ?? row.cacheReadPerMTokUSD;
    const w = tier?.cacheCreationAboveThresholdPerMTokUSD ?? row.cacheCreationPerMTokUSD ?? i;
    const h = tier?.cacheCreation1hAboveThresholdPerMTokUSD ?? row.cacheCreation1hPerMTokUSD ?? i * 2;
    const mult = b.fast ? row.fastMultiplier ?? 1 : multiplier;
    const writes = b.cacheCreation5m * w + b.cacheCreation1h * h;
    const costUsd = ((input * i + b.output * o + read * r + writes) / 1_000_000) * mult;
    const cacheSavingsUsd = ((read * Math.max(0, i - r)) / 1_000_000) * mult;
    return { tokens, costUsd, cacheSavingsUsd };
  }
  function validThresholds(value: unknown): value is Record<string, number | null> {
    if (!record(value)) return false;
    const entries = Object.entries(value);
    if (entries.length > 500) return false;
    return entries.every(([k, v]) => identifier(k) && (v === null || positiveInt(v)));
  }
  function thresholdFor(model: string, catalog: PricingCatalogV1): number | null {
    return resolve(model, catalog)?.longContextThresholdTokens ?? null;
  }
  function thresholdsFor(data: SpendData, catalog: PricingCatalogV1): Record<string, number | null> {
    const out: Record<string, number | null> = {};
    for (const b of data.tokenBuckets) {
      if (!Object.prototype.hasOwnProperty.call(out, b.model)) {
        out[b.model] = thresholdFor(b.model, catalog);
      }
    }
    return out;
  }
  function thresholdsMatch(data: SpendData, catalog: PricingCatalogV1): boolean {
    if (!data.tokenBuckets.length) return true;
    if (!validThresholds(data.thresholdsUsed)) return false;
    for (const b of data.tokenBuckets) {
      if (!Object.prototype.hasOwnProperty.call(data.thresholdsUsed, b.model)) return false;
      if (data.thresholdsUsed[b.model] !== thresholdFor(b.model, catalog)) return false;
    }
    return true;
  }
  function validData(value: unknown): value is SpendData {
    return record(value) && Array.isArray(value.tokenBuckets) && value.tokenBuckets.every(validBucket)
      && (value.reported === undefined || (Array.isArray(value.reported) && value.reported.length <= 30
        && value.reported.every((d) => record(d) && only(d, ["day", "tokens", "costUsd", "cacheSavingsUsd"])
          && validDay(d.day) && Number.isSafeInteger(d.tokens) && (d.tokens as number) >= 0
          && [d.costUsd, d.cacheSavingsUsd].every((n) => typeof n === "number" && n >= 0 && n <= 1e15))))
      && (value.thresholdsUsed === undefined || validThresholds(value.thresholdsUsed));
  }

  // Explicit charges (including turns without a breakdown) stay separate from estimates.
  function collector(pricing: PricingCatalogV1) {
    const buckets = new Map<string, TokenBucket>();
    const charges = new Map<string, ReportedSpend>();
    function report(d: ReportedSpend) {
      const prev = charges.get(d.day);
      if (!prev) charges.set(d.day, { ...d });
      else {
        prev.tokens += d.tokens;
        prev.costUsd += d.costUsd;
        prev.cacheSavingsUsd += d.cacheSavingsUsd;
      }
    }
    function add(day: string, model: string, usage: TokenUsageSample, costUsd = 0, tokens = 0) {
      const b = bucket(day, model, usage, pricing);
      if (!validBucket(b)) return;
      if (costUsd > 0 || (tokens > 0 && !(b.input + b.output + b.cacheRead))) {
        report({ day, tokens, costUsd, cacheSavingsUsd: price(b, pricing).cacheSavingsUsd });
      } else merge(buckets, b);
    }
    function include(data: SpendData, cutoff: string, today: string) {
      for (const b of data.tokenBuckets) if (b.day >= cutoff && b.day <= today) merge(buckets, b);
      for (const d of data.reported ?? []) if (d.day >= cutoff && d.day <= today) report(d);
    }
    function data(): SpendData {
      return { tokenBuckets: [...buckets.values()], ...(charges.size ? { reported: [...charges.values()] } : {}) };
    }
    return { add, include, data };
  }

  function summarize(data: SpendData, provider: string, pricing: PricingCatalogV1, today: string) {
    const yesterday = new Date(Date.parse(today) - 86_400_000).toISOString().slice(0, 10);
    const daily = new Map<string, { date: string; costUsd: number; tokens: number }>();
    let thirtyDaysUsd = 0, tokens30d = 0, cacheSavingsUsd = 0;
    function accumulate(day: string, row: Omit<ReportedSpend, "day">) {
      const d = daily.get(day) ?? { date: day, costUsd: 0, tokens: 0 };
      d.costUsd += row.costUsd;
      d.tokens += row.tokens;
      daily.set(day, d);
      thirtyDaysUsd += row.costUsd;
      tokens30d += row.tokens;
      cacheSavingsUsd += row.cacheSavingsUsd;
    }
    const subset = provider === "codex" ? true : provider === "claude" || provider === "agy" ? false : undefined;
    for (const b of data.tokenBuckets) accumulate(b.day, price(b, pricing, subset));
    for (const d of data.reported ?? []) accumulate(d.day, d);
    const round = (n: number) => Math.round(n * 100) / 100;
    return {
      todayUsd: round(daily.get(today)?.costUsd ?? 0),
      yesterdayUsd: round(daily.get(yesterday)?.costUsd ?? 0),
      thirtyDaysUsd: round(thirtyDaysUsd), tokens30d, cacheSavingsUsd: round(cacheSavingsUsd),
      daily: [...daily.values()].sort((a, b) => a.date < b.date ? -1 : 1).map((d) => ({ ...d, costUsd: round(d.costUsd) })),
    };
  }
  return { collector, summarize, validData, validThresholds, thresholdFor, thresholdsFor, thresholdsMatch, record, only, identifier, positiveInt, validHeader, validPricing, validBucket, validDay, stripFastModelSuffix, hasFastModelSuffix, resolve, bucket, merge, price };
}

export const prices = pricingEngine();
export const isPricingCatalog = prices.validPricing;

export function safeCatalogModel(agent: CatalogAgent, value: unknown): value is CatalogModel {
  const text = (s: string) => s.length <= 256 && s.trim().length > 0 && /^[\p{L}\p{N} .,:+_()'-]+$/u.test(s)
    && !/\b(?:bearer|token|password|keychain|organization|api key|curl|wget|sudo|eval|powershell)\b|(?:sk-|ghp_|github_pat_|AKIA|eyJ)/i.test(s)
    && !/^(?:javascript:|data:|(?:rm|bash|sh|zsh|node|python3?|exec|echo|osascript|chmod|open|cat)\s)|[a-z]\w*\([^)]*\)/i.test(s);
  const level = (s: string) => /^[a-z0-9][a-z0-9._-]{0,31}$/i.test(s) && prices.identifier(s);
  return prices.record(value) && prices.only(value, ["id", "label", "group", "efforts", "defaultEffort", "isDefault", "note", "resolves", "variants"])
    && isCatalogModel(value) && isModelId(agent, value.id) && prices.identifier(value.id) && text(value.label)
    && (value.group === null || text(value.group)) && (value.note === undefined || text(value.note))
    && (value.resolves === undefined || (isModelId(agent, value.resolves) && prices.identifier(value.resolves)))
    && value.efforts.length <= 32 && value.efforts.every(level)
    && (value.defaultEffort === null || (level(value.defaultEffort) && value.efforts.includes(value.defaultEffort)))
    && (value.variants === undefined || (value.variants.length <= 32 && value.variants.every(level)));
}

export function isModelsCatalog(value: unknown): value is ModelsCatalogV1 {
  if (!prices.validHeader(value) || !prices.only(value, ["schemaVersion", "updatedAt", "agents", "contextWindows"])) return false;
  const { agents, contextWindows } = value;
  return prices.record(agents) && Object.keys(agents).length > 0 && Object.entries(agents).every(([agent, list]) =>
    isCatalogAgent(agent) && Array.isArray(list) && list.length <= 200 && list.every((row) => safeCatalogModel(agent, row))
    && new Set(list.map((row) => row.id)).size === list.length)
    && (contextWindows === undefined || (prices.record(contextWindows) && Object.keys(contextWindows).length <= 500
      && Object.entries(contextWindows).every(([id, size]) => prices.identifier(id) && prices.positiveInt(size))));
}
