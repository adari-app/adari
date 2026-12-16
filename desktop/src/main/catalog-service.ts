import { randomBytes } from "node:crypto";
import fs from "node:fs";
import path from "node:path";
import {
  bundledModels, bundledPricing, catalogByteLimit, isModelsCatalog, isPricingCatalog,
  type CatalogState, type ModelsCatalogV1, type PricingCatalogV1,
} from "../shared/dynamic-catalog";
import type { CatalogAgent, CatalogModel } from "../shared/model-catalog";
import { withDeadline } from "../shared/remote-command";
import { checkIntervalMs, firstCheckDelayMs } from "./updates";

export const catalogBaseUrl = "https://raw.githubusercontent.com/adari-app/adari/main/catalog/";
const refreshError = "Could not refresh the catalog. Using the last available data.";
const saveError = "Could not save the catalog on this Mac.";

function ensurePrivateDir(dir: string): void {
  let stat: fs.Stats | null = null;
  try {
    stat = fs.lstatSync(dir);
  } catch (error) {
    if ((error as NodeJS.ErrnoException | null)?.code !== "ENOENT") throw error;
  }
  if (stat !== null) {
    if (stat.isSymbolicLink() || !stat.isDirectory()) {
      throw new Error("Refusing to write inside a linked or non-directory path.");
    }
    fs.chmodSync(dir, 0o700);
    return;
  }
  fs.mkdirSync(dir, { recursive: true, mode: 0o700 });
  const created = fs.lstatSync(dir);
  if (created.isSymbolicLink() || !created.isDirectory()) {
    throw new Error("Refusing to write inside a linked or non-directory path.");
  }
  fs.chmodSync(dir, 0o700);
}

export function writePrivateJson(file: string, payload: unknown): void {
  ensurePrivateDir(path.dirname(file));
  try {
    if (fs.lstatSync(file).isSymbolicLink()) {
      throw new Error("Refusing to overwrite a linked file.");
    }
  } catch (error) {
    if ((error as NodeJS.ErrnoException | null)?.code !== "ENOENT") throw error;
  }
  const temp = file + "." + randomBytes(12).toString("hex") + ".tmp";
  try {
    fs.writeFileSync(temp, JSON.stringify(payload), { mode: 0o600, flag: "wx" });
    fs.chmodSync(temp, 0o600);
    fs.renameSync(temp, file);
  } catch (error) {
    try { fs.unlinkSync(temp); } catch { /* No temporary file. */ }
    throw error;
  }
}

interface SavedCatalog {
  schemaVersion: 1;
  autoRefresh: boolean;
  fetchedAt: number | null;
  pricingEtag: string | null;
  modelsEtag: string | null;
  pricing: PricingCatalogV1;
  models: ModelsCatalogV1;
  lastError: string | null;
}

interface Options {
  userData: string;
  mirrorDir: string;
  fetch?: typeof fetch;
  changed?: (state: CatalogState) => void;
  activated?: (pricing: PricingCatalogV1, models: ModelsCatalogV1) => void;
}

function etag(value: unknown): string | null {
  return typeof value === "string" && /^[\x21-\x7e]{1,256}$/.test(value) ? value : null;
}

function mirrorModels(models: ModelsCatalogV1): ModelsCatalogV1 {
  const agents: Partial<Record<CatalogAgent, readonly CatalogModel[]>> = {};
  for (const [agent, list] of Object.entries(models.agents) as [CatalogAgent, readonly CatalogModel[] | undefined][]) {
    if (!list) continue;
    agents[agent] = list.map(({ note: _note, ...model }) => model);
  }
  return {
    schemaVersion: models.schemaVersion,
    updatedAt: models.updatedAt,
    agents,
    ...(models.contextWindows === undefined ? {} : { contextWindows: models.contextWindows }),
  };
}

function mirror(state: SavedCatalog) {
  const { fetchedAt, pricing, models } = state;
  return {
    schemaVersion: 1,
    source: fetchedAt === null ? "bundled" : "github",
    fetchedAt: fetchedAt ?? Date.now(),
    pricing,
    models: mirrorModels(models),
  };
}

function fits(state: SavedCatalog): boolean {
  return Buffer.byteLength(JSON.stringify(mirror(state))) <= catalogByteLimit;
}

function load(file: string): SavedCatalog {
  const defaults: SavedCatalog = {
    schemaVersion: 1, autoRefresh: true, fetchedAt: null, pricingEtag: null, modelsEtag: null,
    pricing: bundledPricing, models: bundledModels, lastError: null,
  };
  try {
    if (fs.statSync(file).size > catalogByteLimit + 4096) return defaults;
    const saved = JSON.parse(fs.readFileSync(file, "utf8"));
    defaults.autoRefresh = saved.autoRefresh !== false;
    if (saved.lastError === refreshError || saved.lastError === saveError) defaults.lastError = saved.lastError;
    if (saved.schemaVersion === 1 && Number.isSafeInteger(saved.fetchedAt) && saved.fetchedAt > 0
        && isPricingCatalog(saved.pricing) && isModelsCatalog(saved.models) && fits(saved)) {
      return { ...defaults, fetchedAt: saved.fetchedAt, pricing: saved.pricing, models: saved.models,
        pricingEtag: etag(saved.pricingEtag), modelsEtag: etag(saved.modelsEtag) };
    }
  } catch { /* First launch or invalid state. */ }
  return defaults;
}

export class CatalogService {
  private readonly file: string;
  private readonly hostFile: string;
  private saved: SavedCatalog;
  private flight?: Promise<CatalogState>;
  private first?: ReturnType<typeof setTimeout>;
  private interval?: ReturnType<typeof setInterval>;

  constructor(private readonly options: Options) {
    this.file = path.join(options.userData, "catalog-state.json");
    this.hostFile = path.join(options.mirrorDir, "catalog-cache.json");
    this.saved = load(this.file);
    if (this.saved.fetchedAt !== null || !fs.existsSync(this.hostFile)) this.writeMirror();
  }

  get pricing() { return this.saved.pricing; }
  get models() { return this.saved.models; }

  state(): CatalogState {
    const { autoRefresh, fetchedAt, lastError } = this.saved;
    return { autoRefresh, fetchedAt, lastError, source: fetchedAt === null ? "bundled" : "github", refreshing: !!this.flight };
  }

  start(): void {
    if (this.interval) return;
    const check = () => { if (this.saved.autoRefresh) void this.refreshNow(); };
    this.first = setTimeout(check, firstCheckDelayMs);
    this.interval = setInterval(check, checkIntervalMs);
  }

  stop(): void {
    clearTimeout(this.first);
    clearInterval(this.interval);
    this.interval = undefined;
  }

  private writeMirror(): void {
    try { writePrivateJson(this.hostFile, mirror(this.saved)); }
    catch { this.saved.lastError = saveError; }
  }

  private save(): void {
    try { writePrivateJson(this.file, this.saved); }
    catch { this.saved.lastError = saveError; }
  }

  setAutoRefresh(on: boolean): CatalogState {
    this.saved.autoRefresh = on;
    this.save();
    this.options.changed?.(this.state());
    return this.state();
  }

  refreshNow(): Promise<CatalogState> {
    if (this.flight) return this.flight;
    this.flight = this.refresh().catch(() => {
      this.saved.lastError = refreshError;
    }).then(() => {
      this.flight = undefined;
      const state = this.state();
      this.options.changed?.(state);
      return state;
    });
    this.options.changed?.(this.state());
    return this.flight;
  }

  private async request<T>(name: string, tag: string | null, previous: T, valid: (data: unknown) => data is T) {
    return withDeadline(10_000, async (signal) => {
      const response = await (this.options.fetch ?? fetch)(catalogBaseUrl + name + ".json", {
        method: "GET", credentials: "omit", redirect: "error", signal,
        headers: tag ? { "If-None-Match": tag } : {},
      });
      if (response.status === 304 && tag) return { data: previous, tag };
      if (response.status !== 200 || !response.body || Number(response.headers.get("content-length")) > catalogByteLimit) {
        void response.body?.cancel().catch(() => undefined);
        throw new Error(refreshError);
      }
      const reader = response.body.getReader();
      const buffer = Buffer.allocUnsafe(catalogByteLimit);
      let bytes = 0;
      for (;;) {
        const { value, done } = await reader.read();
        if (done) break;
        if (bytes + value.byteLength > catalogByteLimit) {
          void reader.cancel().catch(() => undefined);
          throw new Error(refreshError);
        }
        buffer.set(value, bytes);
        bytes += value.byteLength;
      }
      const data: unknown = JSON.parse(new TextDecoder("utf-8", { fatal: true }).decode(buffer.subarray(0, bytes)));
      if (!valid(data)) throw new Error(refreshError);
      return { data, tag: etag(response.headers.get("etag")) };
    }, () => new Error(refreshError));
  }

  private async refresh(): Promise<void> {
    // Publish both files together. A failed half must never advance either validator.
    const [pricing, models] = await Promise.allSettled([
      this.request("pricing", this.saved.pricingEtag, this.pricing, isPricingCatalog),
      this.request("models", this.saved.modelsEtag, this.models, isModelsCatalog),
    ]);
    if (pricing.status === "fulfilled" && models.status === "fulfilled") {
      const next: SavedCatalog = { ...this.saved, fetchedAt: Date.now(), lastError: null,
        pricing: pricing.value.data, pricingEtag: pricing.value.tag,
        models: models.value.data, modelsEtag: models.value.tag };
      if (fits(next)) {
        const changed = next.pricing !== this.pricing || next.models !== this.models;
        const needsMirror = changed || !fs.existsSync(this.hostFile) || this.saved.lastError === saveError;
        if (!needsMirror && !this.saved.lastError) return;
        if (!changed) next.fetchedAt = this.saved.fetchedAt;
        this.saved = next;
        if (needsMirror) this.writeMirror();
        this.save();
        if (changed) this.options.activated?.(this.pricing, this.models);
        return;
      }
    }
    this.saved.lastError = refreshError;
    this.save();
  }
}
