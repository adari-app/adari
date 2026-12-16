// Incremental mtime/size-cached local spend scanner, catalog API list prices,
// minimal read-only Antigravity gen_metadata protobuf/SQLite reader, and rolling
// quota history store for recency-weighted pace forecasting.
//
// Safety rules:
// - Strictly read-only on agent folders; never creates or modifies files in
//   ~/.claude, ~/.codex, ~/.grok, ~/.cursor, or ~/.gemini/antigravity-cli.
// - Never reads auth files, Keychain, OAuth tokens, cookies, or prompt/reply text.
// - Antigravity SQLite files are copied to a private temp dir under os.tmpdir(),
//   opened read-only via node:sqlite (with graceful fallback when unavailable),
//   and cleaned up immediately.
// - Persists compact scan cache + rolling quota history in userData/usage-history-cache.json
//   with mode 0600.

import { randomBytes } from "node:crypto";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";

import {
  isSafeProfileDir,
  providerDisplayName,
  type UsageExtraProfile,
  type UsageProfileScanDir,
  type UsageProviderDailyPoint,
  type UsageProviderKind,
  type UsageQuotaHistoryPoint,
  type UsageWindow,
} from "../shared/usage-quota";
import { bundledPricing, prices, type PricingCatalogV1, type TokenUsageSample, type SpendData } from "../shared/dynamic-catalog";

export type { ModelPriceRow, TokenUsageSample } from "../shared/dynamic-catalog";
export const STATIC_MODEL_PRICES = bundledPricing.models;
export const resolveStaticModelPrice = (model: string) => prices.resolve(model, bundledPricing);
export const { hasFastModelSuffix } = prices;
const { stripFastModelSuffix } = prices;

function finiteNonNeg(value: unknown): number {
  const n = Number(value);
  return Number.isSafeInteger(n) && n > 0 ? n : 0;
}

export function estimateTokenUsageWithSavings(model: string, usage: TokenUsageSample, pricing = bundledPricing) {
  const b = prices.bucket("", model, usage, pricing);
  const mult = usage.rateMultiplier;
  const { costUsd, cacheSavingsUsd } = prices.price(b, pricing, usage.cacheReadIsInputSubset,
    mult !== undefined && Number.isFinite(mult) && mult > 0 ? mult : 1);
  return { costUsd, cacheSavingsUsd };
}

export function estimateTokenUsageCostUsd(model: string, usage: TokenUsageSample): number {
  return estimateTokenUsageWithSavings(model, usage).costUsd;
}

// --- Minimal Protobuf wire decoder for Antigravity gen_metadata (read-only) ---

interface ProtoField {
  readonly field: number;
  readonly wire: number;
  readonly value?: number;
  readonly bytes?: Uint8Array;
}

function readVarint(buf: Uint8Array, pos: number): [number, number] | null {
  let value = 0;
  let scale = 1;
  for (let i = 0; i < 10; i += 1) {
    if (pos >= buf.length) return null;
    const byte = buf[pos]!;
    pos += 1;
    value += (byte & 0x7f) * scale;
    if (byte < 0x80) return [value, pos];
    scale *= 128;
  }
  return null;
}

function decodeProtoMessage(buf: Uint8Array): ProtoField[] | null {
  const fields: ProtoField[] = [];
  let pos = 0;
  while (pos < buf.length) {
    const keyRes = readVarint(buf, pos);
    if (keyRes === null) return null;
    const [key, afterKey] = keyRes;
    const field = Math.floor(key / 8);
    const wire = key % 8;
    if (field < 1) return null;
    pos = afterKey;
    if (wire === 0) {
      const valRes = readVarint(buf, pos);
      if (valRes === null) return null;
      fields.push({ field, wire, value: valRes[0] });
      pos = valRes[1];
      continue;
    }
    let start = pos;
    let length = 0;
    if (wire === 2) {
      const lenRes = readVarint(buf, pos);
      if (lenRes === null) return null;
      length = lenRes[0];
      start = lenRes[1];
    } else if (wire === 1) {
      length = 8;
    } else if (wire === 5) {
      length = 4;
    } else {
      return null;
    }
    const end = start + length;
    if (end > buf.length) return null;
    fields.push({ field, wire, bytes: buf.subarray(start, end) });
    pos = end;
  }
  return fields;
}

function lastProtoField(fields: readonly ProtoField[], num: number): ProtoField | null {
  for (let i = fields.length - 1; i >= 0; i -= 1) {
    if (fields[i]!.field === num) return fields[i]!;
  }
  return null;
}

function protoVarint(fields: readonly ProtoField[], num: number): number | null {
  const found = lastProtoField(fields, num);
  return found?.wire === 0 && found.value !== undefined ? found.value : null;
}

function protoMessage(fields: readonly ProtoField[], num: number): ProtoField[] | null {
  const found = lastProtoField(fields, num);
  return found?.wire === 2 && found.bytes !== undefined ? decodeProtoMessage(found.bytes) : null;
}

function protoString(fields: readonly ProtoField[], num: number): string | null {
  const found = lastProtoField(fields, num);
  if (found?.wire !== 2 || found.bytes === undefined) return null;
  return Buffer.from(found.bytes).toString("utf8");
}

function protoRepeatedVarints(fields: readonly ProtoField[], num: number): number[] {
  const out: number[] = [];
  for (const item of fields) {
    if (item.field !== num) continue;
    if (item.wire === 0 && item.value !== undefined) {
      out.push(item.value);
      continue;
    }
    if (item.wire !== 2 || item.bytes === undefined) continue;
    let pos = 0;
    while (pos < item.bytes.length) {
      const res = readVarint(item.bytes, pos);
      if (res === null) break;
      out.push(res[0]);
      pos = res[1];
    }
  }
  return out;
}

function protoTimestampMs(fields: readonly ProtoField[], num: number): number | null {
  const msg = protoMessage(fields, num);
  if (msg === null) return null;
  const seconds = protoVarint(msg, 1) ?? 0;
  const nanos = protoVarint(msg, 2) ?? 0;
  const ms = seconds * 1_000 + Math.floor(nanos / 1e6);
  return seconds > 0 && Number.isFinite(ms) ? ms : null;
}

export interface DecodedAgyGenRecord {
  readonly model: string;
  readonly steps: readonly number[];
  readonly input: number;
  readonly cacheRead: number;
  readonly output: number;
}

const AGY_MODEL_ID_PATTERN = /^[a-z0-9][a-z0-9._-]{0,79}$/;

/** Decodes only model id, step indices, and token counts from agy's gen_metadata.data protobuf. */
export function decodeAgyGenMetadata(data: Uint8Array): DecodedAgyGenRecord | null {
  const top = decodeProtoMessage(data);
  if (top === null) return null;
  const request = protoMessage(top, 1);
  const usage = request !== null ? protoMessage(request, 4) : null;
  if (usage === null) return null;

  const primaryModel = protoString(request!, 19)?.trim() ?? "";
  const fallbackMsg = primaryModel === "" ? protoMessage(top, 3) : null;
  const rawModel = primaryModel !== "" ? primaryModel : (fallbackMsg !== null ? protoString(fallbackMsg, 28) ?? "" : "");
  const slug = rawModel.trim().toLowerCase();
  const model = AGY_MODEL_ID_PATTERN.test(slug) && !slug.includes("..") ? slug : "unknown";
  return {
    model,
    steps: protoRepeatedVarints(top, 2),
    input: protoVarint(usage, 2) ?? 0,
    cacheRead: protoVarint(usage, 5) ?? 0,
    output: protoVarint(usage, 3) ?? 0,
  };
}

// --- Persistent Scan Cache + Rolling Quota History (userData/usage-history-cache.json, 0600) ---

interface CachedSpendFile extends SpendData {
  readonly profileLabel: string;
  readonly provider: UsageProviderKind;
  readonly profileKey: string;
  readonly size: number;
  readonly mtimeMs: number;
  readonly ino: number;
}

interface UsageHistoryCacheFile {
  schemaVersion: 4;
  timeZone: string;
  files: Record<string, CachedSpendFile>;
  quotaHistory: Record<string, UsageQuotaHistoryPoint[]>;
}

export interface ProviderSpendTotals {
  readonly provider: UsageProviderKind;
  readonly profileKey: string;
  readonly profileLabel: string;
  readonly todayUsd: number;
  readonly yesterdayUsd: number;
  readonly thirtyDaysUsd: number;
  readonly tokens30d: number;
  readonly cacheSavingsUsd: number;
  readonly daily: readonly UsageProviderDailyPoint[];
  readonly spendData?: SpendData;
  readonly todayKey?: string;
}

export interface ProfileSpendDirEntry {
  readonly profileKey: string;
  readonly profileLabel?: string;
  readonly dir: string;
}

export interface SpendScanDirectories {
  readonly claudeDirs?: readonly ProfileSpendDirEntry[];
  readonly codexDirs?: readonly ProfileSpendDirEntry[];
  readonly grokDirs?: readonly ProfileSpendDirEntry[];
  readonly cursorDirs?: readonly ProfileSpendDirEntry[];
  readonly agyDirs?: readonly ProfileSpendDirEntry[];
  readonly grokDir?: string | null;
  readonly cursorDir?: string | null;
  readonly agyConversationsDir?: string | null;
}

export function discoverScanSubdirs(parentDir: string, scanId: string, homeDir: string = os.homedir()): readonly ProfileSpendDirEntry[] {
  if (!isSafeProfileDir(parentDir)) return [];
  const base = expandTilde(parentDir.trim(), homeDir);
  let entries: fs.Dirent[];
  try {
    entries = fs.readdirSync(base, { withFileTypes: true });
  } catch {
    return [];
  }
  const out: ProfileSpendDirEntry[] = [];
  for (const entry of entries) {
    if (entry.name.startsWith(".")) continue;
    const full = path.join(base, entry.name);
    let isDir = entry.isDirectory();
    if (!isDir) {
      try {
        isDir = fs.statSync(full).isDirectory();
      } catch {
        isDir = false;
      }
    }
    if (!isDir) continue;
    out.push({
      profileKey: `scan:${scanId}:${entry.name}`,
      profileLabel: entry.name,
      dir: full,
    });
  }
  return out;
}

function localDayKey(date: Date): string {
  const y = date.getFullYear();
  const m = String(date.getMonth() + 1).padStart(2, "0");
  const d = String(date.getDate()).padStart(2, "0");
  return `${y}-${m}-${d}`;
}

function currentTimeZone(): string {
  try {
    return Intl.DateTimeFormat().resolvedOptions().timeZone || "local";
  } catch {
    return "local";
  }
}

function expandTilde(dir: string, homeDir: string): string {
  if (dir === "~") return homeDir;
  if (dir.startsWith("~/")) return path.join(homeDir, dir.slice(2));
  return dir;
}

function parseTimestampMs(raw: unknown): number {
  if (typeof raw === "number") {
    return Number.isFinite(raw) && raw > 0 ? (raw < 1e11 ? raw * 1_000 : raw) : NaN;
  }
  if (typeof raw === "string") {
    const trimmed = raw.trim();
    if (trimmed === "") return NaN;
    if (/^\d+(?:\.\d+)?$/.test(trimmed)) {
      const n = Number(trimmed);
      return Number.isFinite(n) && n > 0 ? (n < 1e11 ? n * 1_000 : n) : NaN;
    }
    return Date.parse(trimmed);
  }
  return NaN;
}

function walkFilesByExt(rootDir: string, ext: string, cutoffMs: number, maxFiles = 25_000): string[] {
  const out: string[] = [];
  if (!fs.existsSync(rootDir)) return out;
  const stack: string[] = [rootDir];
  while (stack.length > 0 && out.length < maxFiles) {
    const dir = stack.pop()!;
    let entries: fs.Dirent[];
    try {
      entries = fs.readdirSync(dir, { withFileTypes: true });
    } catch {
      continue;
    }
    for (const entry of entries) {
      if (out.length >= maxFiles) break;
      const full = path.join(dir, entry.name);
      if (entry.isDirectory()) {
        stack.push(full);
      } else if (entry.isFile() && entry.name.endsWith(ext)) {
        try {
          const st = fs.statSync(full);
          if (st.mtimeMs >= cutoffMs) out.push(full);
        } catch {
          // Ignore vanished files.
        }
      }
    }
  }
  return out;
}

function statPlainFile(file: string): { size: number; mtimeMs: number; ino: number } | null {
  try {
    const st = fs.statSync(file);
    if (!st.isFile()) return null;
    return { size: st.size, mtimeMs: Math.trunc(st.mtimeMs), ino: st.ino };
  } catch {
    return null;
  }
}

function statAgyDbFile(file: string): { size: number; mtimeMs: number; ino: number } | null {
  try {
    const db = fs.statSync(file);
    if (!db.isFile()) return null;
    let walSize = 0;
    let walMtime = 0;
    try {
      const wal = fs.statSync(`${file}-wal`);
      walSize = wal.size;
      walMtime = wal.mtimeMs;
    } catch {
      // No WAL sidecar.
    }
    return {
      size: db.size + walSize,
      mtimeMs: Math.trunc(Math.max(db.mtimeMs, walMtime)),
      ino: db.ino,
    };
  } catch {
    return null;
  }
}

interface ClaudeDedupEntry {
  readonly day: string;
  readonly model: string;
  readonly inputTokens: number;
  readonly outputTokens: number;
  readonly cacheReadTokens: number;
  readonly cacheCreationTokens: number;
  readonly cacheCreation5mTokens: number;
  readonly cacheCreation1hTokens: number;
  readonly totalTokens: number;
  readonly fast: boolean;
}

interface ClaudeMsgGroup {
  readonly byRequest: Map<string, ClaudeDedupEntry>;
  unkeyed: ClaudeDedupEntry | null;
}

function mergeClaudeRecord(prev: ClaudeDedupEntry | null | undefined, next: ClaudeDedupEntry): ClaudeDedupEntry {
  if (prev === null || prev === undefined) return next;
  if (next.totalTokens > prev.totalTokens || (next.totalTokens === prev.totalTokens && next.outputTokens > prev.outputTokens)) {
    return next;
  }
  if (next.totalTokens === prev.totalTokens && next.outputTokens === prev.outputTokens) {
    const prevHasSplit = prev.cacheCreation5mTokens + prev.cacheCreation1hTokens > 0;
    const nextHasSplit = next.cacheCreation5mTokens + next.cacheCreation1hTokens > 0;
    const takeNextSplit = nextHasSplit && !prevHasSplit;
    const fast = prev.fast || next.fast;
    if (!takeNextSplit && fast === prev.fast) return prev;
    return {
      ...prev,
      cacheCreationTokens: takeNextSplit ? Math.max(prev.cacheCreationTokens, next.cacheCreationTokens) : prev.cacheCreationTokens,
      cacheCreation5mTokens: takeNextSplit ? next.cacheCreation5mTokens : prev.cacheCreation5mTokens,
      cacheCreation1hTokens: takeNextSplit ? next.cacheCreation1hTokens : prev.cacheCreation1hTokens,
      fast,
    };
  }
  return prev;
}

function parseClaudeJsonlSpend(file: string, cutoffMs: number, pricing: PricingCatalogV1): SpendData {
  const spend = prices.collector(pricing);
  let text: string;
  try {
    text = fs.readFileSync(file, "utf8");
  } catch {
    return spend.data();
  }
  const emitEntry = (entry: ClaudeDedupEntry): void => {
    spend.add(entry.day, entry.model, { ...entry, cacheReadIsInputSubset: false, fastMode: entry.fast });
  };

  const groups = new Map<string, ClaudeMsgGroup>();
  const lines = text.split(/\r?\n/);
  for (const rawLine of lines) {
    if (rawLine === "" || !rawLine.includes('"assistant"')) continue;
    let obj: Record<string, unknown>;
    try {
      obj = JSON.parse(rawLine) as Record<string, unknown>;
    } catch {
      continue;
    }
    if (obj.type !== "assistant") continue;
    const msg = obj.message as Record<string, unknown> | undefined;
    const usage = msg?.usage as Record<string, unknown> | undefined;
    if (!msg || !usage) continue;
    const ts = parseTimestampMs(obj.timestamp);
    if (!Number.isFinite(ts) || ts < cutoffMs) continue;

    const inputTokens = finiteNonNeg(usage.input_tokens);
    const outputTokens = finiteNonNeg(usage.output_tokens);
    const cacheReadTokens = finiteNonNeg(usage.cache_read_input_tokens);
    const cacheCreationObj =
      usage.cache_creation && typeof usage.cache_creation === "object"
        ? (usage.cache_creation as Record<string, unknown>)
        : undefined;
    const cacheCreation5mTokens = finiteNonNeg(cacheCreationObj?.ephemeral_5m_input_tokens);
    const cacheCreation1hTokens = finiteNonNeg(cacheCreationObj?.ephemeral_1h_input_tokens);
    const rawCacheCreationTokens = finiteNonNeg(usage.cache_creation_input_tokens);
    const cacheCreationTokens = Math.max(rawCacheCreationTokens, cacheCreation5mTokens + cacheCreation1hTokens);
    const totalTokens = inputTokens + outputTokens + cacheReadTokens + cacheCreationTokens;
    if (totalTokens <= 0) continue;

    const model = typeof msg.model === "string" && msg.model.trim() !== "" ? msg.model : "claude-sonnet-4-5";
    const speed = typeof usage.speed === "string" ? usage.speed.trim().toLowerCase() : "";
    const fast = speed === "fast" || hasFastModelSuffix(model);
    const day = localDayKey(new Date(ts));
    const entry: ClaudeDedupEntry = {
      day,
      model,
      inputTokens,
      outputTokens,
      cacheReadTokens,
      cacheCreationTokens,
      cacheCreation5mTokens,
      cacheCreation1hTokens,
      totalTokens,
      fast,
    };

    const msgId = typeof msg.id === "string" && msg.id !== "" ? msg.id : null;
    if (msgId !== null) {
      const requestId = typeof obj.requestId === "string" && obj.requestId !== "" ? obj.requestId : null;
      let group = groups.get(msgId);
      if (group === undefined) {
        group = { byRequest: new Map(), unkeyed: null };
        groups.set(msgId, group);
      }
      if (requestId !== null) {
        group.byRequest.set(requestId, mergeClaudeRecord(group.byRequest.get(requestId), entry));
      } else {
        group.unkeyed = mergeClaudeRecord(group.unkeyed, entry);
      }
      continue;
    }

    emitEntry(entry);
  }

  for (const group of groups.values()) {
    const explicit = [...group.byRequest.values()];
    if (explicit.length === 0) {
      if (group.unkeyed !== null) emitEntry(group.unkeyed);
      continue;
    }
    if (explicit.length === 1) {
      const winner = group.unkeyed !== null ? mergeClaudeRecord(explicit[0]!, group.unkeyed) : explicit[0]!;
      emitEntry(winner);
      continue;
    }
    if (group.unkeyed !== null) {
      const unkeyed = group.unkeyed;
      let targetIdx = explicit.findIndex((e) => e.model === unkeyed.model && e.day === unkeyed.day && e.totalTokens >= unkeyed.totalTokens);
      if (targetIdx < 0) {
        let bestTok = -1;
        for (let i = 0; i < explicit.length; i += 1) {
          const e = explicit[i]!;
          if (e.model === unkeyed.model && e.day === unkeyed.day && e.totalTokens > bestTok) {
            bestTok = e.totalTokens;
            targetIdx = i;
          }
        }
      }
      if (targetIdx >= 0) {
        explicit[targetIdx] = mergeClaudeRecord(explicit[targetIdx]!, unkeyed);
      } else {
        explicit.push(unkeyed);
      }
    }
    for (const entry of explicit) emitEntry(entry);
  }
  return spend.data();
}

function extractCodexModel(obj: Record<string, unknown>, payload: Record<string, unknown>): string | null {
  const collab = payload.collaboration_mode as Record<string, unknown> | undefined;
  const collabSettings = collab?.settings as Record<string, unknown> | undefined;
  const settings = payload.settings as Record<string, unknown> | undefined;
  const threadSettings = payload.thread_settings as Record<string, unknown> | undefined;
  const info = payload.info as Record<string, unknown> | undefined;
  const candidates = [
    payload.model,
    payload.model_name,
    collabSettings?.model,
    settings?.model,
    threadSettings?.model,
    info?.model,
    info?.model_name,
    obj.model,
    obj.model_name,
  ];
  for (const cand of candidates) {
    if (typeof cand === "string" && cand.trim() !== "") return cand.trim();
  }
  return null;
}

function extractCodexFastMode(obj: Record<string, unknown>, payload: Record<string, unknown>): boolean | undefined {
  const collab = payload.collaboration_mode as Record<string, unknown> | undefined;
  const collabSettings = collab?.settings as Record<string, unknown> | undefined;
  const settings = payload.settings as Record<string, unknown> | undefined;
  const threadSettings = payload.thread_settings as Record<string, unknown> | undefined;
  const info = payload.info as Record<string, unknown> | undefined;
  const tiers = [
    payload.service_tier,
    collabSettings?.service_tier,
    settings?.service_tier,
    threadSettings?.service_tier,
    info?.service_tier,
    obj.service_tier,
  ];
  for (const tier of tiers) {
    if (typeof tier === "string" && tier.trim() !== "") {
      const lower = tier.trim().toLowerCase();
      return lower === "fast" || lower === "priority";
    }
  }
  const priorities = [
    payload.priority,
    collabSettings?.priority,
    settings?.priority,
    threadSettings?.priority,
    info?.priority,
    obj.priority,
  ];
  for (const prio of priorities) {
    if (typeof prio === "boolean") return prio;
    if (typeof prio === "string" && prio.trim() !== "") {
      const lower = prio.trim().toLowerCase();
      if (lower === "fast" || lower === "priority" || lower === "high") return true;
      if (lower === "standard" || lower === "default" || lower === "normal") return false;
    }
  }
  return undefined;
}

function parseCodexJsonlSpend(file: string, cutoffMs: number, pricing: PricingCatalogV1): SpendData {
  const spend = prices.collector(pricing);
  let text: string;
  try {
    text = fs.readFileSync(file, "utf8");
  } catch {
    return spend.data();
  }
  let activeModel = "gpt-5.4-codex";
  let fastMode = false;
  let hasPrevTotals = false;
  let prevTotalIn = 0;
  let prevTotalOut = 0;
  let prevTotalCached = 0;

  const lines = text.split(/\r?\n/);
  for (const rawLine of lines) {
    if (rawLine === "") continue;
    if (
      !rawLine.includes("token_count") &&
      !rawLine.includes("turn_context") &&
      !rawLine.includes("session_meta") &&
      !rawLine.includes("task_started") &&
      !rawLine.includes("thread_settings_applied")
    ) {
      continue;
    }
    let obj: Record<string, unknown>;
    try {
      obj = JSON.parse(rawLine) as Record<string, unknown>;
    } catch {
      continue;
    }
    const payload = (obj.payload && typeof obj.payload === "object" ? (obj.payload as Record<string, unknown>) : obj);
    const pType = typeof payload.type === "string" ? payload.type : typeof obj.type === "string" ? obj.type : "";
    if (pType === "turn_context" || pType === "session_meta" || pType === "task_started" || pType === "thread_settings_applied") {
      const nextModel = extractCodexModel(obj, payload);
      if (nextModel !== null) activeModel = nextModel;
      const nextFast = extractCodexFastMode(obj, payload);
      if (nextFast !== undefined) {
        fastMode = nextFast;
        if (nextFast === false && nextModel === null) {
          activeModel = stripFastModelSuffix(activeModel);
        }
      }
      continue;
    }
    if (pType !== "token_count") continue;
    const info = payload.info as Record<string, unknown> | undefined;
    if (!info) continue;

    const totalUsage = info.total_token_usage as Record<string, unknown> | null | undefined;
    const lastUsage = info.last_token_usage as Record<string, unknown> | null | undefined;
    let inTok = 0;
    let outTok = 0;
    let cachedTok = 0;
    if (totalUsage !== null && totalUsage !== undefined && typeof totalUsage === "object") {
      const curIn = finiteNonNeg(totalUsage.input_tokens);
      const curOut = Math.max(finiteNonNeg(totalUsage.output_tokens), finiteNonNeg(totalUsage.reasoning_output_tokens));
      const curCached = finiteNonNeg(totalUsage.cached_input_tokens ?? totalUsage.cache_read_input_tokens);
      if (!hasPrevTotals) {
        inTok = curIn;
        outTok = curOut;
        cachedTok = curCached;
      } else if (curIn === prevTotalIn && curOut === prevTotalOut && curCached === prevTotalCached) {
        // Duplicate heartbeat token_count snapshot: emit 0 delta.
        inTok = 0;
        outTok = 0;
        cachedTok = 0;
      } else if (curIn < prevTotalIn || curOut < prevTotalOut) {
        // Totals reset lower (new turn/compaction): take new total cleanly.
        inTok = curIn;
        outTok = curOut;
        cachedTok = curCached;
      } else {
        inTok = curIn - prevTotalIn;
        outTok = curOut - prevTotalOut;
        cachedTok = curCached >= prevTotalCached ? curCached - prevTotalCached : curCached;
      }
      hasPrevTotals = true;
      prevTotalIn = curIn;
      prevTotalOut = curOut;
      prevTotalCached = curCached;
    } else if (lastUsage !== null && lastUsage !== undefined && typeof lastUsage === "object") {
      inTok = finiteNonNeg(lastUsage.input_tokens);
      outTok = Math.max(finiteNonNeg(lastUsage.output_tokens), finiteNonNeg(lastUsage.reasoning_output_tokens));
      cachedTok = finiteNonNeg(lastUsage.cached_input_tokens ?? lastUsage.cache_read_input_tokens);
    }

    const ts = parseTimestampMs(obj.timestamp ?? payload.timestamp);
    if (!Number.isFinite(ts) || ts < cutoffMs) continue;
    const totalTokens = inTok + outTok;
    if (totalTokens <= 0) continue;

    const evModel = extractCodexModel(obj, payload);
    const rawModel = evModel ?? activeModel;
    const evFastRaw = extractCodexFastMode(obj, payload);
    const model = evFastRaw === false && evModel === null ? stripFastModelSuffix(rawModel) : rawModel;
    const evFast = (evFastRaw ?? fastMode) || hasFastModelSuffix(model);
    spend.add(localDayKey(new Date(ts)), model, {
      inputTokens: inTok,
      outputTokens: outTok,
      cacheReadTokens: cachedTok,
      cacheReadIsInputSubset: true,
      fastMode: evFast,
    });
  }
  return spend.data();
}

function parseGrokSpendFile(file: string, cutoffMs: number, pricing: PricingCatalogV1): SpendData {
  const spend = prices.collector(pricing);
  let text: string;
  try {
    text = fs.readFileSync(file, "utf8");
  } catch {
    return spend.data();
  }

  if (file.endsWith("usage.json")) {
    try {
      const parsed = JSON.parse(text) as Record<string, unknown>;
      const turns = Array.isArray(parsed.turns) ? parsed.turns : Array.isArray(parsed.events) ? parsed.events : [];
      for (const item of turns) {
        const turn = item as Record<string, unknown> | null;
        if (!turn || typeof turn !== "object") continue;
        const ts = parseTimestampMs(turn.timestamp ?? turn.createdAt ?? turn.date);
        if (!Number.isFinite(ts) || ts < cutoffMs) continue;
        const ticks = Number(turn.costUsdTicks);
        const inTok = finiteNonNeg(turn.inputTokens ?? turn.input_tokens ?? turn.promptTokens ?? turn.prompt_tokens);
        const outTok = finiteNonNeg(turn.outputTokens ?? turn.output_tokens ?? turn.completionTokens ?? turn.completion_tokens);
        const cachedTok = finiteNonNeg(turn.cachedTokens ?? turn.cached_tokens ?? turn.cacheReadTokens ?? turn.cache_read_tokens);
        const totalTokens = finiteNonNeg(turn.totalTokens ?? turn.total_tokens) || inTok + outTok + cachedTok;
        const model = typeof turn.model === "string" ? turn.model : "grok-4.7";
        spend.add(localDayKey(new Date(ts)), model, { inputTokens: inTok, outputTokens: outTok, cacheReadTokens: cachedTok },
          Number.isFinite(ticks) && ticks > 0 ? ticks / 1e10 : 0, totalTokens);
      }
    } catch {
      return spend.data();
    }
    return spend.data();
  }

  // Grok updates.jsonl (turn_completed / usage events) or Cursor JSONL
  const isUpdates = file.endsWith("updates.jsonl");
  for (const rawLine of text.split(/\r?\n/)) {
    if (rawLine === "") continue;
    if (isUpdates && !rawLine.includes("turn_completed") && !rawLine.includes("usage") && !rawLine.includes("costUsd") && !rawLine.includes("costUSD")) {
      continue;
    }
    let obj: Record<string, unknown>;
    try {
      obj = JSON.parse(rawLine) as Record<string, unknown>;
    } catch {
      continue;
    }
    const params = obj.params as Record<string, unknown> | undefined;
    const paramsUpdate = params?.update as Record<string, unknown> | undefined;
    const paramsMeta = params?._meta as Record<string, unknown> | undefined;
    const payload =
      obj.payload && typeof obj.payload === "object"
        ? (obj.payload as Record<string, unknown>)
        : paramsUpdate && typeof paramsUpdate === "object"
          ? paramsUpdate
          : obj;
    const evType =
      typeof payload.type === "string"
        ? payload.type
        : typeof payload.sessionUpdate === "string"
          ? payload.sessionUpdate
          : typeof obj.type === "string"
            ? obj.type
            : "";
    if (
      isUpdates &&
      evType !== "turn_completed" &&
      payload.usage === undefined &&
      obj.usage === undefined &&
      obj.costUSD === undefined &&
      obj.costUsd === undefined &&
      obj.costUsdTicks === undefined
    ) {
      continue;
    }

    const ts = parseTimestampMs(
      obj.timestamp ?? payload.timestamp ?? paramsMeta?.agentTimestampMs ?? obj.createdAt ?? payload.createdAt ?? obj.date ?? payload.date,
    );
    if (!Number.isFinite(ts) || ts < cutoffMs) continue;
    const usage =
      payload.usage && typeof payload.usage === "object"
        ? (payload.usage as Record<string, unknown>)
        : obj.usage && typeof obj.usage === "object"
          ? (obj.usage as Record<string, unknown>)
          : payload;
    const inTok = finiteNonNeg(usage.inputTokens ?? usage.input_tokens ?? usage.promptTokens ?? usage.prompt_tokens);
    const outTok = finiteNonNeg(usage.outputTokens ?? usage.output_tokens ?? usage.completionTokens ?? usage.completion_tokens);
    const cachedTok = finiteNonNeg(
      usage.cacheReadTokens ??
        usage.cache_read_tokens ??
        usage.cachedTokens ??
        usage.cached_tokens ??
        usage.cached_input_tokens ??
        usage.cache_read_input_tokens,
    );
    const totalTokens = finiteNonNeg(usage.totalTokens ?? usage.total_tokens) || inTok + outTok + cachedTok;
    const reportedUsd = Number(obj.costUSD ?? obj.costUsd ?? payload.costUSD ?? payload.costUsd ?? usage.costUSD ?? usage.costUsd);
    const ticks = Number(obj.costUsdTicks ?? payload.costUsdTicks ?? usage.costUsdTicks);
    if (totalTokens <= 0 && !(Number.isFinite(reportedUsd) && reportedUsd > 0) && !(Number.isFinite(ticks) && ticks > 0)) continue;
    const model =
      (typeof payload.model === "string" && payload.model.trim() !== "" ? payload.model.trim() : null) ??
      (typeof obj.model === "string" && obj.model.trim() !== "" ? obj.model.trim() : null) ??
      (typeof usage.model === "string" && usage.model.trim() !== "" ? usage.model.trim() : null) ??
      "grok-4.7";
    spend.add(localDayKey(new Date(ts)), model, { inputTokens: inTok, outputTokens: outTok, cacheReadTokens: cachedTok },
      Number.isFinite(reportedUsd) && reportedUsd > 0 ? reportedUsd : Number.isFinite(ticks) && ticks > 0 ? ticks / 1e10 : 0, totalTokens);
  }
  return spend.data();
}

type DatabaseSyncCtor = new (path: string, options?: { readOnly?: boolean }) => {
  prepare(sql: string): {
    all(...args: unknown[]): Record<string, unknown>[];
    get(...args: unknown[]): Record<string, unknown> | undefined;
  };
  close(): void;
};

let cachedDatabaseSync: DatabaseSyncCtor | null | undefined;

async function loadDatabaseSync(): Promise<DatabaseSyncCtor | null> {
  if (cachedDatabaseSync !== undefined) return cachedDatabaseSync;
  try {
    const mod = (await import("node:sqlite")) as { DatabaseSync?: DatabaseSyncCtor };
    cachedDatabaseSync = mod.DatabaseSync ?? null;
  } catch {
    cachedDatabaseSync = null;
  }
  return cachedDatabaseSync;
}

function tryLoadDatabaseSyncSync(): DatabaseSyncCtor | null {
  if (cachedDatabaseSync !== undefined) return cachedDatabaseSync;
  try {
    const getBuiltin = (process as unknown as { getBuiltinModule?: (id: string) => unknown }).getBuiltinModule;
    if (typeof getBuiltin === "function") {
      const mod = getBuiltin("node:sqlite") as { DatabaseSync?: DatabaseSyncCtor } | undefined;
      cachedDatabaseSync = mod?.DatabaseSync ?? null;
      return cachedDatabaseSync;
    }
  } catch {
    // Fall back gracefully when node:sqlite is unavailable.
  }
  return null;
}

const UUID_DB_PATTERN = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}\.db$/i;

function parseAgySqliteSpend(file: string, cutoffMs: number, DatabaseSync: DatabaseSyncCtor, pricing: PricingCatalogV1): SpendData {
  const spend = prices.collector(pricing);
  const tempDir = fs.mkdtempSync(path.join(os.tmpdir(), "adari-agy-spend-"));
  try {
    const copyPath = path.join(tempDir, path.basename(file));
    for (const suffix of ["", "-wal", "-shm"]) {
      try {
        fs.copyFileSync(file + suffix, copyPath + suffix);
      } catch (error: unknown) {
        if ((error as NodeJS.ErrnoException | null)?.code !== "ENOENT") throw error;
        if (suffix === "") return spend.data();
      }
    }
    const db = new DatabaseSync(copyPath, { readOnly: true });
    try {
      const stepStmt = db.prepare("SELECT metadata FROM steps WHERE idx = ?");
      const rows = db.prepare("SELECT idx, data FROM gen_metadata ORDER BY idx").all();
      for (const row of rows) {
        const rawData = row.data;
        if (rawData === null || rawData === undefined) continue;
        const buf = Buffer.isBuffer(rawData)
          ? rawData
          : rawData instanceof Uint8Array
            ? rawData
            : null;
        if (buf === null) continue;
        const gen = decodeAgyGenMetadata(buf);
        if (gen === null) continue;

        let tsMs: number | null = null;
        for (const stepIdx of gen.steps) {
          const stepRow = stepStmt.get(stepIdx);
          const metaRaw = stepRow?.metadata;
          if (metaRaw === null || metaRaw === undefined) continue;
          const metaBuf = Buffer.isBuffer(metaRaw) ? metaRaw : metaRaw instanceof Uint8Array ? metaRaw : null;
          if (metaBuf === null) continue;
          const fields = decodeProtoMessage(metaBuf);
          if (fields === null) continue;
          const candidate = protoTimestampMs(fields, 1);
          if (candidate !== null) {
            tsMs = candidate;
            break;
          }
        }
        if (tsMs === null || tsMs < cutoffMs) continue;
        const totalTokens = gen.input + gen.cacheRead + gen.output;
        if (totalTokens <= 0) continue;
        spend.add(localDayKey(new Date(tsMs)), gen.model, {
          inputTokens: gen.input,
          outputTokens: gen.output,
          cacheReadTokens: gen.cacheRead,
          cacheReadIsInputSubset: false,
        });
      }
    } finally {
      db.close();
    }
  } catch {
    // Unreadable or busy SQLite database; skip cleanly.
  } finally {
    try {
      fs.rmSync(tempDir, { recursive: true, force: true });
    } catch {
      // Best-effort cleanup of temp copy under os.tmpdir().
    }
  }
  return spend.data();
}

export interface UsageSpendScannerOptions {
  readonly pricing?: PricingCatalogV1;
  readonly cacheFile?: string | null;
  readonly homeDir?: string;
  readonly dirs?: SpendScanDirectories;
  readonly log?: (line: string) => void;
}

const MAX_HISTORY_POINTS_PER_WINDOW = 64;
const HISTORY_RETENTION_MS = 14 * 24 * 60 * 60 * 1_000;

export class UsageSpendScanner {
  private readonly cacheFile: string | null;
  private readonly homeDir: string;
  private readonly explicitDirs: SpendScanDirectories | undefined;
  private readonly log: (line: string) => void;
  private cache: UsageHistoryCacheFile;
  private dirty = false;
  private pricing: PricingCatalogV1;
  private scanTime?: number;

  constructor(options: UsageSpendScannerOptions = {}) {
    this.cacheFile = options.cacheFile ?? null;
    this.homeDir = options.homeDir ?? os.homedir();
    this.explicitDirs = options.dirs;
    this.log = options.log ?? (() => undefined);
    this.pricing = options.pricing ?? bundledPricing;
    this.cache = this.loadCache();
  }

  private emptyCache(): UsageHistoryCacheFile {
    return {
      schemaVersion: 4,
      timeZone: currentTimeZone(),
      files: {},
      quotaHistory: {},
    };
  }

  private loadCache(): UsageHistoryCacheFile {
    if (this.cacheFile === null) return this.emptyCache();
    try {
      const raw = fs.readFileSync(this.cacheFile, "utf8");
      const parsed = JSON.parse(raw) as Partial<UsageHistoryCacheFile>;
      if (parsed.schemaVersion !== 4 || parsed.timeZone !== currentTimeZone()) {
        this.dirty = true;
        return {
          ...this.emptyCache(),
          quotaHistory:
            parsed.quotaHistory && typeof parsed.quotaHistory === "object" && !Array.isArray(parsed.quotaHistory)
              ? (parsed.quotaHistory as Record<string, UsageQuotaHistoryPoint[]>)
              : {},
        };
      }
      return {
        schemaVersion: 4,
        timeZone: currentTimeZone(),
        files: parsed.files && typeof parsed.files === "object" && !Array.isArray(parsed.files) ? parsed.files : {},
        quotaHistory:
          parsed.quotaHistory && typeof parsed.quotaHistory === "object" && !Array.isArray(parsed.quotaHistory)
            ? parsed.quotaHistory
            : {},
      };
    } catch (error: unknown) {
      const code = (error as NodeJS.ErrnoException | null)?.code;
      if (code !== "ENOENT") this.log(`could not load usage history cache: ${error instanceof Error ? error.message : String(error)}`);
      return this.emptyCache();
    }
  }

  flush(): void {
    if (!this.dirty || this.cacheFile === null) return;
    try {
      fs.mkdirSync(path.dirname(this.cacheFile), { recursive: true });
      const tmp = `${this.cacheFile}.tmp.${process.pid}.${randomBytes(4).toString("hex")}`;
      fs.writeFileSync(tmp, JSON.stringify(this.cache), { encoding: "utf8", mode: 0o600 });
      fs.renameSync(tmp, this.cacheFile);
      this.dirty = false;
    } catch (error: unknown) {
      this.log(`could not save usage history cache: ${error instanceof Error ? error.message : String(error)}`);
    }
  }

  /** Records a live quota reading into the rolling history for recency-weighted pace forecasts. */
  recordQuotaWindow(providerId: string, win: UsageWindow, capturedAtIso: string, nowMs: number): void {
    if (win.resetsAt === undefined) return;
    const key = `${providerId}:${win.id}`;
    const list = this.cache.quotaHistory[key] ?? [];
    const last = list[list.length - 1];
    const capturedMs = Date.parse(capturedAtIso);
    if (!Number.isFinite(capturedMs)) return;
    if (last !== undefined) {
      const lastMs = Date.parse(last.capturedAt);
      if (Number.isFinite(lastMs) && Math.abs(capturedMs - lastMs) < 60_000 && last.usedPercent === win.usedPercent && last.resetsAt === win.resetsAt) {
        return;
      }
    }
    const cutoff = nowMs - HISTORY_RETENTION_MS;
    const pruned = list.filter((pt) => {
      const ms = Date.parse(pt.capturedAt);
      return Number.isFinite(ms) && ms >= cutoff;
    });
    pruned.push({ capturedAt: capturedAtIso, resetsAt: win.resetsAt, usedPercent: win.usedPercent });
    this.cache.quotaHistory[key] = pruned.slice(-MAX_HISTORY_POINTS_PER_WINDOW);
    this.dirty = true;
  }

  quotaHistoryFor(providerId: string, windowId: string): readonly UsageQuotaHistoryPoint[] {
    return this.cache.quotaHistory[`${providerId}:${windowId}`] ?? [];
  }

  private resolveDirs(
    extraProfiles: readonly UsageExtraProfile[],
    profileScanDirs: readonly UsageProfileScanDir[],
    hostId?: string,
  ): SpendScanDirectories {
    const matchesHost = (entryHostId?: string): boolean =>
      entryHostId === undefined || entryHostId === "" || entryHostId === "*" || hostId === undefined || entryHostId === hostId;

    const claudeDirs: ProfileSpendDirEntry[] =
      this.explicitDirs !== undefined
        ? [...(this.explicitDirs.claudeDirs ?? [])]
        : [
            { profileKey: "default", profileLabel: "Claude", dir: path.join(this.homeDir, ".claude", "projects") },
            { profileKey: "default", profileLabel: "Claude", dir: path.join(this.homeDir, ".config", "claude", "projects") },
          ];
    const codexDirs: ProfileSpendDirEntry[] =
      this.explicitDirs !== undefined
        ? [...(this.explicitDirs.codexDirs ?? [])]
        : [
            { profileKey: "default", profileLabel: "Codex", dir: path.join(this.homeDir, ".codex", "sessions") },
            { profileKey: "default", profileLabel: "Codex", dir: path.join(this.homeDir, ".codex", "archived_sessions") },
          ];
    const grokDirs: ProfileSpendDirEntry[] =
      this.explicitDirs !== undefined
        ? [
            ...(this.explicitDirs.grokDirs ?? []),
            ...(this.explicitDirs.grokDir ? [{ profileKey: "default", profileLabel: "Grok", dir: this.explicitDirs.grokDir }] : []),
          ]
        : [{ profileKey: "default", profileLabel: "Grok", dir: path.join(this.homeDir, ".grok", "sessions") }];
    const cursorDirs: ProfileSpendDirEntry[] =
      this.explicitDirs !== undefined
        ? [
            ...(this.explicitDirs.cursorDirs ?? []),
            ...(this.explicitDirs.cursorDir ? [{ profileKey: "default", profileLabel: "Cursor", dir: this.explicitDirs.cursorDir }] : []),
          ]
        : [{ profileKey: "default", profileLabel: "Cursor", dir: path.join(this.homeDir, ".cursor", "usage") }];
    const agyDirs: ProfileSpendDirEntry[] =
      this.explicitDirs !== undefined
        ? [
            ...(this.explicitDirs.agyDirs ?? []),
            ...(this.explicitDirs.agyConversationsDir
              ? [{ profileKey: "default", profileLabel: "Antigravity", dir: this.explicitDirs.agyConversationsDir }]
              : []),
          ]
        : [{ profileKey: "default", profileLabel: "Antigravity", dir: path.join(this.homeDir, ".gemini", "antigravity-cli", "conversations") }];

    const pushForProvider = (provider: UsageExtraProfile["provider"], profileKey: string, profileLabel: string, baseDir: string): void => {
      if (provider === "claude") {
        claudeDirs.push({ profileKey, profileLabel, dir: path.join(baseDir, "projects") });
      } else if (provider === "codex") {
        codexDirs.push({ profileKey, profileLabel, dir: path.join(baseDir, "sessions") });
        codexDirs.push({ profileKey, profileLabel, dir: path.join(baseDir, "archived_sessions") });
      } else if (provider === "grok") {
        grokDirs.push({ profileKey, profileLabel, dir: path.join(baseDir, "sessions") });
      } else if (provider === "cursor") {
        cursorDirs.push({ profileKey, profileLabel, dir: path.join(baseDir, "usage") });
      } else if (provider === "agy") {
        agyDirs.push({ profileKey, profileLabel, dir: path.join(baseDir, "conversations") });
      }
    };

    for (const profile of extraProfiles) {
      if (!matchesHost(profile.hostId) || !isSafeProfileDir(profile.configDir)) continue;
      const resolved = expandTilde(profile.configDir, this.homeDir);
      pushForProvider(profile.provider, profile.id, profile.label, resolved);
    }

    for (const scanDir of profileScanDirs) {
      if (!matchesHost(scanDir.hostId)) continue;
      for (const sub of discoverScanSubdirs(scanDir.parentDir, scanDir.id, this.homeDir)) {
        pushForProvider(scanDir.provider, sub.profileKey, sub.profileLabel ?? sub.profileKey, sub.dir);
      }
    }

    return { claudeDirs, codexDirs, grokDirs, cursorDirs, agyDirs };
  }

  /**
   * Incrementally scans local logs for enabled providers over the last 30 days.
   * Uses mtime/size/inode caching so unchanged files are skipped.
   */
  async scan(options: {
    readonly enabledProviders: Readonly<Record<UsageProviderKind, boolean>>;
    readonly extraProfiles?: readonly UsageExtraProfile[];
    readonly profileScanDirs?: readonly UsageProfileScanDir[];
    readonly hostId?: string;
    readonly nowMs?: number;
  }): Promise<readonly ProviderSpendTotals[]> {
    const nowMs = options.nowMs ?? Date.now();
    const nowDate = new Date(nowMs);
    const cutoffDate = new Date(nowDate.getFullYear(), nowDate.getMonth(), nowDate.getDate() - 29);
    const cutoffMs = cutoffDate.getTime();

    const dirs = this.resolveDirs(options.extraProfiles ?? [], options.profileScanDirs ?? [], options.hostId);
    const activeFiles = new Set<string>();
    const scanFile = (
      file: string, provider: UsageProviderKind, profileKey: string, profileLabel: string,
      meta: Pick<CachedSpendFile, "size" | "mtimeMs" | "ino">, parse: () => SpendData,
    ): void => {
      activeFiles.add(file);
      const existing = this.cache.files[file];
      if (existing && existing.provider === provider && existing.profileKey === profileKey &&
          existing.size === meta.size && existing.mtimeMs === meta.mtimeMs && existing.ino === meta.ino &&
          prices.validData(existing) && prices.thresholdsMatch(existing, this.pricing)) {
        if (existing.profileLabel === profileLabel) return;
        this.cache.files[file] = { ...existing, profileLabel };
      } else {
        const parsed = parse();
        const thresholdsUsed = prices.thresholdsFor(parsed, this.pricing);
        this.cache.files[file] = {
          provider, profileKey, profileLabel, ...meta, ...parsed,
          ...(Object.keys(thresholdsUsed).length > 0 ? { thresholdsUsed } : {}),
        };
      }
      this.dirty = true;
    };
    const scanPlain = (
      provider: UsageProviderKind,
      profileKey: string,
      profileLabel: string,
      files: readonly string[],
      parser: (file: string, cutoff: number, pricing: PricingCatalogV1) => SpendData,
    ): void => {
      for (const file of files) {
        const meta = statPlainFile(file);
        if (meta === null) continue;
        scanFile(file, provider, profileKey, profileLabel, meta, () => parser(file, cutoffMs, this.pricing));
      }
    };

    if (options.enabledProviders.claude !== false && dirs.claudeDirs) {
      for (const item of dirs.claudeDirs) {
        const files = walkFilesByExt(item.dir, ".jsonl", cutoffMs);
        scanPlain("claude", item.profileKey, item.profileLabel ?? "Claude", files, parseClaudeJsonlSpend);
      }
    }

    if (options.enabledProviders.codex !== false && dirs.codexDirs) {
      for (const item of dirs.codexDirs) {
        const files = walkFilesByExt(item.dir, ".jsonl", cutoffMs);
        scanPlain("codex", item.profileKey, item.profileLabel ?? "Codex", files, parseCodexJsonlSpend);
      }
    }

    const grokList: readonly ProfileSpendDirEntry[] =
      dirs.grokDirs ?? (dirs.grokDir ? [{ profileKey: "default", profileLabel: "Grok", dir: dirs.grokDir }] : []);
    if (options.enabledProviders.grok !== false) {
      for (const item of grokList) {
        const usageJsonFiles = walkFilesByExt(item.dir, "usage.json", cutoffMs);
        const jsonlFiles = walkFilesByExt(item.dir, ".jsonl", cutoffMs);
        scanPlain("grok", item.profileKey, item.profileLabel ?? "Grok", [...usageJsonFiles, ...jsonlFiles], parseGrokSpendFile);
      }
    }

    const cursorList: readonly ProfileSpendDirEntry[] =
      dirs.cursorDirs ?? (dirs.cursorDir ? [{ profileKey: "default", profileLabel: "Cursor", dir: dirs.cursorDir }] : []);
    if (options.enabledProviders.cursor !== false) {
      for (const item of cursorList) {
        const cursorFiles = walkFilesByExt(item.dir, ".jsonl", cutoffMs);
        scanPlain("cursor", item.profileKey, item.profileLabel ?? "Cursor", cursorFiles, parseGrokSpendFile);
      }
    }

    const agyList: readonly ProfileSpendDirEntry[] =
      dirs.agyDirs ?? (dirs.agyConversationsDir ? [{ profileKey: "default", profileLabel: "Antigravity", dir: dirs.agyConversationsDir }] : []);
    if (options.enabledProviders.agy !== false && agyList.length > 0) {
      const DatabaseSync = await loadDatabaseSync();
      if (DatabaseSync !== null) {
        for (const item of agyList) {
          if (!fs.existsSync(item.dir)) continue;
          let names: string[] = [];
          try {
            names = fs.readdirSync(item.dir);
          } catch {
            names = [];
          }
          for (const name of names) {
            if (!UUID_DB_PATTERN.test(name)) continue;
            const file = path.join(item.dir, name);
            const meta = statAgyDbFile(file);
            if (meta === null || meta.mtimeMs < cutoffMs) continue;
            scanFile(file, "agy", item.profileKey, item.profileLabel ?? "Antigravity", meta,
              () => parseAgySqliteSpend(file, cutoffMs, DatabaseSync, this.pricing));
          }
        }
      }
    }

    // Prune cache entries for files no longer within the 30-day window.
    for (const cachedPath of Object.keys(this.cache.files)) {
      if (!activeFiles.has(cachedPath)) {
        delete this.cache.files[cachedPath];
        this.dirty = true;
      }
    }
    this.flush();

    this.scanTime = nowMs;
    return this.repriceCachedTotals(this.pricing, nowMs);
  }

  private rescanFileForThresholdChange(
    filePath: string,
    entry: CachedSpendFile,
    cutoffMs: number,
    pricing: PricingCatalogV1,
  ): CachedSpendFile | null {
    let meta: Pick<CachedSpendFile, "size" | "mtimeMs" | "ino"> | null = null;
    let parsed: SpendData | null = null;
    if (entry.provider === "claude") {
      meta = statPlainFile(filePath);
      if (meta !== null) parsed = parseClaudeJsonlSpend(filePath, cutoffMs, pricing);
    } else if (entry.provider === "codex") {
      meta = statPlainFile(filePath);
      if (meta !== null) parsed = parseCodexJsonlSpend(filePath, cutoffMs, pricing);
    } else if (entry.provider === "grok" || entry.provider === "cursor") {
      meta = statPlainFile(filePath);
      if (meta !== null) parsed = parseGrokSpendFile(filePath, cutoffMs, pricing);
    } else if (entry.provider === "agy") {
      meta = statAgyDbFile(filePath);
      if (meta !== null) {
        const DatabaseSync = tryLoadDatabaseSyncSync();
        if (DatabaseSync !== null) parsed = parseAgySqliteSpend(filePath, cutoffMs, DatabaseSync, pricing);
      }
    }
    if (meta === null || parsed === null) return null;
    const thresholdsUsed = prices.thresholdsFor(parsed, pricing);
    return {
      provider: entry.provider,
      profileKey: entry.profileKey,
      profileLabel: entry.profileLabel,
      ...meta,
      ...parsed,
      ...(Object.keys(thresholdsUsed).length > 0 ? { thresholdsUsed } : {}),
    };
  }

  /**
   * Recompute from memory when thresholds are unchanged (zero file opens).
   * If a model's longContextThresholdTokens was added or changed, re-scans ONLY
   * affected cached files still present on disk and falls back gracefully if removed.
   */
  repriceCachedTotals(pricing: PricingCatalogV1, nowMs = this.scanTime ?? Date.now()): ProviderSpendTotals[] {
    this.pricing = pricing;
    const now = new Date(nowMs);
    const today = localDayKey(now);
    const cutoffDate = new Date(now.getFullYear(), now.getMonth(), now.getDate() - 29);
    const cutoffMs = cutoffDate.getTime();
    const cutoff = localDayKey(cutoffDate);
    const groups = new Map<string, { entry: CachedSpendFile; spend: ReturnType<typeof prices.collector> }>();
    for (const [filePath, rawEntry] of Object.entries(this.cache.files)) {
      if (!prices.validData(rawEntry)) continue;
      let entry = rawEntry;
      if (!prices.thresholdsMatch(entry, pricing)) {
        const rescanned = this.rescanFileForThresholdChange(filePath, entry, cutoffMs, pricing);
        if (rescanned !== null) {
          entry = rescanned;
          this.cache.files[filePath] = rescanned;
          this.dirty = true;
        }
      }
      const key = entry.provider + ":" + entry.profileKey;
      const group = groups.get(key) ?? { entry, spend: prices.collector(pricing) };
      group.spend.include(entry, cutoff, today);
      groups.set(key, group);
    }
    this.flush();
    return [...groups.values()].map(({ entry, spend }) => {
      const data = spend.data();
      return {
        provider: entry.provider,
        profileKey: entry.profileKey,
        profileLabel: entry.profileLabel || providerDisplayName(entry.provider),
        ...prices.summarize(data, entry.provider, pricing, today),
        spendData: data,
        todayKey: today,
      };
    });
  }
}
