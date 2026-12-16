// Multi-Host Subscription Usage & Quota service for the Mac main process.
//
// Design rules:
// - 100% standalone, zero UsageDeck port 8777 auto-detect or bridge.
// - Persists the latest snapshot in `userData/usage-last-snapshot.json` (mode 0600)
//   for 0 ms cache-first opens (`{ cachedOnly: true }`).
// - Honors user-configured `autoRefreshMinutes` (default 15m, 0 = manual only) as
//   the automatic cache TTL, with in-flight deduplication on concurrent/double-click refreshes.
// - Probes every connected host in parallel with the unified standalone collector
//   (`AGY`, newest `CODEX_TAILS` by mtime, `CLAUDE_QUOTAS`, `REMOTE_SPEND`, optional `CUSTOM_CMD`,
//   and CLI `--version` lines).
// - Includes `This Mac` automatically when connected or when `prefs.includeThisMac === true`;
//   never leaks local MacBook spend onto remote SSH hosts.
// - Never reads any auth, OAuth, cookie, or keychain file.

import { spawn } from "node:child_process";
import { randomBytes } from "node:crypto";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";

import { bundledPricing, type PricingCatalogV1 } from "../shared/dynamic-catalog";
import { sessionRefFromAgentSession } from "../shared/chat/locator";
import type { HostView } from "../shared/ipc-contract";
import { withDeadline, type RemoteCommand, type RemoteCommandRunner } from "../shared/remote-command";
import {
  assembleHostProvidersFromProbeWithFacts,
  buildApiValueSummary,
  buildProviderPools,
  buildUsageProbeScript,
  codexTailMaxBytes,
  compactCliVersion,
  deduplicateUsageProviders,
  defaultUsageDeckPrefs,
  enrichWindowPace,
  filterVisibleProviders,
  isSafeCustomCommand,
  isSafeProfileDir,
  maxUsageFeedBytes,
  mergeCustomCommandCard,
  normalizeUsageDeckPrefs,
  parseAgyUsageJson,
  parseAgyUsageOutput,
  parseClaudeHeadlessUsage,
  parseCodexAppServerRateLimits,
  parseCodexRateLimitsJsonl,
  parsePeerHostSnapshot,
  parseUsageFeedJson,
  parseUsageProbeOutput,
  providerDisplayName,
  providerIndexMap,
  pruneEmptyDefaultProviders,
  repriceRemoteProvider,
  STANDARD_PROFILE_PARENT_DIRS,
  STANDARD_PROFILE_PREFIXES,
  usageCacheTtlMsForPrefs,
  usageFeedTimeoutMs,
  usageProbeMaxBytes,
  usageProbeTimeoutMs,
  usageStaleThresholdMs,
  validateUsageFeedUrl,
  type HostProbeDirectObservations,
  type ParsedRemoteSpendProfile,
  type UsageDeckPrefs,
  type UsageDeckSnapshot,
  type UsageDiscoveredProfile,
  type UsageExtraProfile,
  type UsagePeerHostSnapshotV1,
  type UsageProbeOptions,
  type UsageProviderKind,
  type UsageProviderSnapshot,
  type UsageScanProgress,
  type UsageSnapshotRequest,
  type UsageSpendResult,
} from "../shared/usage-quota";
import type { HerdrHostBackend } from "./herdr/backend";
import {
  createUsagePeerHostPublisher,
  mirrorRemoteUsage,
  writeUsageHostConfig,
  defaultPeerHostPaths,
  sanitizePeerHostSnapshot,
  type UsagePeerHostPublisher,
} from "./usage-peer-host";
import { discoverScanSubdirs, type ProviderSpendTotals, type UsageSpendScanner } from "./usage-spend";

export interface UsageSettingsStore {
  loadFeedUrl(): string | null;
  saveFeedUrl(url: string | null): void;
  loadPrefs?(): UsageDeckPrefs;
  savePrefs?(prefs: UsageDeckPrefs): void;
}

export function memoryUsageSettings(initialUrl: string | null = null, initialPrefs?: Partial<UsageDeckPrefs>): UsageSettingsStore {
  let prefs = normalizeUsageDeckPrefs({ ...defaultUsageDeckPrefs(), ...initialPrefs, feedUrl: initialUrl });
  return {
    loadFeedUrl: () => prefs.feedUrl,
    saveFeedUrl: (url) => {
      prefs = { ...prefs, feedUrl: url };
    },
    loadPrefs: () => prefs,
    savePrefs: (next) => {
      prefs = normalizeUsageDeckPrefs(next);
    },
  };
}

/** Stores UsageDeckPrefs (plus backward-compatible `usageFeedUrl`) in `userData/usage-settings.json` (mode 0600). */
export function fileUsageSettings(file: string, log: (line: string) => void = () => undefined): UsageSettingsStore {
  let loaded = false;
  let kept: UsageDeckPrefs = defaultUsageDeckPrefs();

  const readFromDisk = (): UsageDeckPrefs => {
    try {
      const raw = fs.readFileSync(file, "utf8");
      const parsed: unknown = JSON.parse(raw);
      return normalizeUsageDeckPrefs(parsed);
    } catch (error: unknown) {
      const code = (error as NodeJS.ErrnoException | null)?.code;
      if (code !== "ENOENT") log(`could not read usage settings: ${error instanceof Error ? error.message : String(error)}`);
      return defaultUsageDeckPrefs();
    }
  };

  const writeToDisk = (prefs: UsageDeckPrefs): void => {
    try {
      fs.mkdirSync(path.dirname(file), { recursive: true });
      const payload = {
        ...prefs,
        usageFeedUrl: prefs.feedUrl,
      };
      const tmp = `${file}.tmp.${process.pid}.${randomBytes(4).toString("hex")}`;
      fs.writeFileSync(tmp, JSON.stringify(payload, null, 2) + "\n", { encoding: "utf8", mode: 0o600 });
      fs.renameSync(tmp, file);
    } catch (error: unknown) {
      log(`could not save usage settings: ${error instanceof Error ? error.message : String(error)}`);
    }
  };

  const ensureLoaded = (): UsageDeckPrefs => {
    if (!loaded) {
      kept = readFromDisk();
      loaded = true;
    }
    return kept;
  };

  return {
    loadFeedUrl: () => ensureLoaded().feedUrl,
    saveFeedUrl: (url) => {
      const current = ensureLoaded();
      kept = { ...current, feedUrl: url };
      writeToDisk(kept);
    },
    loadPrefs: () => ensureLoaded(),
    savePrefs: (next) => {
      kept = normalizeUsageDeckPrefs(next);
      loaded = true;
      writeToDisk(kept);
    },
  };
}

/** Injectable HTTP fetcher for the optional advanced quota feed (so tests never hit the network). */
export interface UsageHttpFetcher {
  fetchText(url: string, options: { readonly timeoutMs: number; readonly maxBytes: number; readonly signal?: AbortSignal }): Promise<string>;
}

export function defaultUsageHttpFetcher(): UsageHttpFetcher {
  return {
    async fetchText(url, { timeoutMs, maxBytes, signal }) {
      const checked = validateUsageFeedUrl(url);
      if (!checked.ok || checked.url === null) {
        throw new Error(checked.ok ? "No quota feed URL configured." : checked.reason);
      }
      const controller = new AbortController();
      const onOuterAbort = (): void => controller.abort();
      signal?.addEventListener("abort", onOuterAbort, { once: true });
      const timer = setTimeout(() => controller.abort(new Error(`Quota feed timed out after ${Math.round(timeoutMs / 1_000)}s.`)), timeoutMs);
      try {
        const response = await fetch(checked.url, {
          method: "GET",
          headers: { Accept: "application/json" },
          redirect: "follow",
          signal: controller.signal,
        });
        if (!response.ok) {
          throw new Error(`Quota feed returned HTTP ${response.status}.`);
        }
        const lengthHeader = response.headers.get("content-length");
        if (lengthHeader !== null) {
          const declared = Number(lengthHeader);
          if (Number.isFinite(declared) && declared > maxBytes) {
            throw new Error(`Quota feed response exceeds ${Math.round(maxBytes / 1_024)} KiB limit.`);
          }
        }
        if (response.body === null) {
          const text = await response.text();
          if (Buffer.byteLength(text, "utf8") > maxBytes) {
            throw new Error(`Quota feed response exceeds ${Math.round(maxBytes / 1_024)} KiB limit.`);
          }
          return text;
        }
        const reader = response.body.getReader();
        const chunks: Uint8Array[] = [];
        let total = 0;
        for (;;) {
          const { done, value } = await reader.read();
          if (done) break;
          if (value === undefined) continue;
          total += value.byteLength;
          if (total > maxBytes) {
            void reader.cancel().catch(() => undefined);
            throw new Error(`Quota feed response exceeds ${Math.round(maxBytes / 1_024)} KiB limit.`);
          }
          chunks.push(value);
        }
        return Buffer.concat(chunks).toString("utf8");
      } catch (error: unknown) {
        if (controller.signal.aborted && error instanceof Error && error.name === "AbortError") {
          throw new Error(`Quota feed timed out after ${Math.round(timeoutMs / 1_000)}s.`);
        }
        throw error;
      } finally {
        clearTimeout(timer);
        signal?.removeEventListener("abort", onOuterAbort);
      }
    },
  };
}

/** Injectable zero-token Claude headless `get_usage` control request prober. */
export interface ClaudeHeadlessProber {
  probe(options: { readonly configDir?: string; readonly timeoutMs: number; readonly signal?: AbortSignal }): Promise<string>;
}

const CLAUDE_INITIALIZE_REQUEST = `${JSON.stringify({
  type: "control_request",
  request_id: "i1",
  request: { subtype: "initialize" },
})}\n`;

const CLAUDE_GET_USAGE_REQUEST = `${JSON.stringify({
  type: "control_request",
  request_id: "u1",
  request: { subtype: "get_usage", skip_behaviors: true, skipBehaviors: true },
})}\n`;

export interface ClaudeHeadlessProberOptions {
  readonly envProvider?: () => Promise<NodeJS.ProcessEnv>;
  readonly command?: string;
  readonly args?: readonly string[];
  readonly fallbackDelayMs?: number;
}

/**
 * Invokes Claude Code's own headless zero-token 2-step control handshake (`initialize` -> `get_usage`)
 * with an open stdin pipe and without touching Keychain or auth files:
 * `claude -p --no-session-persistence --setting-sources user --settings '{"disableAllHooks":true}' --input-format stream-json --output-format stream-json --verbose`
 */
export function spawnClaudeHeadlessProber(
  envProviderOrOptions?: (() => Promise<NodeJS.ProcessEnv>) | ClaudeHeadlessProberOptions,
): ClaudeHeadlessProber {
  const opts: ClaudeHeadlessProberOptions =
    typeof envProviderOrOptions === "function" ? { envProvider: envProviderOrOptions } : (envProviderOrOptions ?? {});
  const envProvider = opts.envProvider;
  const command = opts.command ?? "claude";
  const commandArgs = opts.args ?? [
    "-p",
    "--no-session-persistence",
    "--setting-sources",
    "user",
    "--settings",
    '{"disableAllHooks":true}',
    "--input-format",
    "stream-json",
    "--output-format",
    "stream-json",
    "--verbose",
  ];

  return {
    async probe({ configDir, timeoutMs, signal }) {
      const baseEnv = envProvider !== undefined ? await envProvider() : { ...process.env };
      const env: NodeJS.ProcessEnv = {
        ...baseEnv,
        PATH: `${baseEnv.PATH ? `${baseEnv.PATH}:` : ""}${os.homedir()}/.local/bin:/opt/homebrew/bin:/usr/local/bin:/usr/bin:/bin`,
      };
      if (configDir !== undefined && configDir.trim() !== "") {
        const trimmed = configDir.trim();
        env.CLAUDE_CONFIG_DIR = trimmed.startsWith("~/") ? path.join(os.homedir(), trimmed.slice(2)) : trimmed;
      }

      return new Promise<string>((resolve, reject) => {
        if (signal?.aborted) {
          reject(new Error("Claude headless usage probe aborted."));
          return;
        }
        const child = spawn(command, [...commandArgs], { env, stdio: ["pipe", "pipe", "pipe"] });

        let settled = false;
        let stdout = "";
        let lineBuf = "";
        let stderr = "";
        let usageSent = false;
        let fallbackTimer: ReturnType<typeof setTimeout> | null = null;

        const finish = (err: Error | null, output?: string): void => {
          if (settled) return;
          settled = true;
          clearTimeout(timer);
          if (fallbackTimer !== null) {
            clearTimeout(fallbackTimer);
            fallbackTimer = null;
          }
          signal?.removeEventListener("abort", onAbort);
          try {
            child.stdin.end();
          } catch {
            // Ignore closed stdin.
          }
          try {
            child.kill("SIGTERM");
          } catch {
            // Already exited.
          }
          if (err !== null) reject(err);
          else resolve(output ?? stdout);
        };

        const sendGetUsage = (): void => {
          if (usageSent || settled) return;
          usageSent = true;
          if (fallbackTimer !== null) {
            clearTimeout(fallbackTimer);
            fallbackTimer = null;
          }
          try {
            child.stdin.write(CLAUDE_GET_USAGE_REQUEST);
          } catch {
            // Handled by error/close events.
          }
        };

        const processLine = (line: string): void => {
          const trimmed = line.trim();
          if (trimmed === "" || !trimmed.startsWith("{")) return;
          let parsed: Record<string, unknown>;
          try {
            const val: unknown = JSON.parse(trimmed);
            if (val === null || typeof val !== "object" || Array.isArray(val)) return;
            parsed = val as Record<string, unknown>;
          } catch {
            return;
          }
          if (parsed.type !== "control_response") return;
          const resp =
            parsed.response !== null && typeof parsed.response === "object" && !Array.isArray(parsed.response)
              ? (parsed.response as Record<string, unknown>)
              : null;
          const rid =
            typeof resp?.request_id === "string"
              ? resp.request_id
              : typeof parsed.request_id === "string"
                ? parsed.request_id
                : undefined;

          if (!usageSent && (rid === "i1" || rid === undefined)) {
            sendGetUsage();
          } else if (usageSent && (rid === "u1" || rid !== "i1")) {
            finish(null, stdout);
          }
        };

        const onAbort = (): void => finish(new Error("Claude headless usage probe aborted."));
        signal?.addEventListener("abort", onAbort, { once: true });
        const timer = setTimeout(() => {
          if (stdout.trim() !== "") finish(null, stdout);
          else finish(new Error(`Claude CLI usage timed out after ${Math.round(timeoutMs / 1_000)}s.`));
        }, timeoutMs);

        const fallbackDelay = opts.fallbackDelayMs ?? Math.min(3_000, Math.max(250, Math.floor(timeoutMs / 2)));
        fallbackTimer = setTimeout(sendGetUsage, fallbackDelay);

        child.on("error", (err) => finish(err));
        child.stdout.on("data", (chunk: Buffer) => {
          const text = chunk.toString("utf8");
          stdout += text;
          lineBuf += text;
          let nl = lineBuf.indexOf("\n");
          while (nl >= 0) {
            const line = lineBuf.slice(0, nl);
            lineBuf = lineBuf.slice(nl + 1);
            processLine(line);
            if (settled) return;
            nl = lineBuf.indexOf("\n");
          }
          if (stdout.length > usageProbeMaxBytes) {
            finish(null, stdout);
          }
        });
        child.stderr.on("data", (chunk: Buffer) => {
          if (stderr.length < 4_096) stderr += chunk.toString("utf8");
        });
        child.on("close", () => {
          if (lineBuf.trim() !== "") processLine(lineBuf);
          if (stdout.trim() !== "") finish(null, stdout);
          else finish(new Error(stderr.trim() || "Claude CLI exited without usage output."));
        });

        try {
          child.stdin.write(CLAUDE_INITIALIZE_REQUEST);
        } catch {
          // Handled by error/close events.
        }
      });
    },
  };
}

/** Injectable local Antigravity (`agy`) profile prober for `This Mac` when `this-mac` host is offline. */
export interface AgyProfileProber {
  probe(options: { readonly configDir?: string; readonly timeoutMs: number; readonly signal?: AbortSignal }): Promise<{
    readonly mode: "json" | "text";
    readonly output: string;
  }>;
}

export interface AgyProfileProberOptions {
  readonly envProvider?: () => Promise<NodeJS.ProcessEnv>;
  readonly command?: string;
}

export function spawnAgyProfileProber(
  envProviderOrOptions?: (() => Promise<NodeJS.ProcessEnv>) | AgyProfileProberOptions,
): AgyProfileProber {
  const opts: AgyProfileProberOptions =
    typeof envProviderOrOptions === "function" ? { envProvider: envProviderOrOptions } : (envProviderOrOptions ?? {});
  const envProvider = opts.envProvider;
  const command = opts.command ?? "agy";

  const runAgy = async (
    args: readonly string[],
    configDir: string | undefined,
    timeoutMs: number,
    signal?: AbortSignal,
  ): Promise<{ readonly exitCode: number; readonly output: string }> => {
    const baseEnv = envProvider !== undefined ? await envProvider() : { ...process.env };
    const env: NodeJS.ProcessEnv = {
      ...baseEnv,
      PATH: `${baseEnv.PATH ? `${baseEnv.PATH}:` : ""}${os.homedir()}/.local/bin:/opt/homebrew/bin:/usr/local/bin:/usr/bin:/bin`,
    };
    if (configDir !== undefined && configDir.trim() !== "") {
      const trimmed = configDir.trim();
      const resolved = trimmed.startsWith("~/") ? path.join(os.homedir(), trimmed.slice(2)) : trimmed;
      env.ANTIGRAVITY_HOME = resolved;
      env.AGY_HOME = resolved;
      env.ANTIGRAVITY_CONFIG_DIR = resolved;
      env.AGY_CONFIG_DIR = resolved;
    }

    return new Promise((resolve, reject) => {
      if (signal?.aborted) {
        reject(new Error("Antigravity usage probe aborted."));
        return;
      }
      const child = spawn(command, [...args], { env, stdio: ["ignore", "pipe", "pipe"] });
      let settled = false;
      let stdout = "";
      let stderr = "";
      const combineOutput = (): string => {
        if (stdout !== "" && stderr !== "") return `${stdout}\n${stderr}`;
        return stdout !== "" ? stdout : stderr;
      };
      const finish = (err: Error | null, exitCode = 1): void => {
        if (settled) return;
        settled = true;
        clearTimeout(timer);
        signal?.removeEventListener("abort", onAbort);
        try {
          child.kill("SIGTERM");
        } catch {
          // Already exited.
        }
        if (err !== null) reject(err);
        else resolve({ exitCode, output: combineOutput() });
      };
      const onAbort = (): void => finish(new Error("Antigravity usage probe aborted."));
      signal?.addEventListener("abort", onAbort, { once: true });
      const timer = setTimeout(() => finish(new Error(`agy usage timed out after ${Math.round(timeoutMs / 1_000)}s.`)), timeoutMs);
      child.on("error", (err) => finish(err));
      child.stdout.on("data", (chunk: Buffer) => {
        stdout += chunk.toString("utf8");
        if (stdout.length + stderr.length > usageProbeMaxBytes) finish(null, 0);
      });
      child.stderr.on("data", (chunk: Buffer) => {
        stderr += chunk.toString("utf8");
        if (stdout.length + stderr.length > usageProbeMaxBytes) finish(null, 0);
      });
      child.on("close", (code) => finish(null, code ?? 1));
    });
  };

  return {
    async probe({ configDir, timeoutMs, signal }) {
      const deadlineMs = Date.now() + Math.max(100, timeoutMs);
      const probeCtx = { checkedAt: new Date(0).toISOString() };
      const jsonRes = await runAgy(["usage", "--json"], configDir, timeoutMs, signal);
      const jsonSnap = parseAgyUsageJson(jsonRes.output, probeCtx);
      if (jsonRes.exitCode === 0 && jsonSnap !== null && jsonSnap.status === "ok" && jsonSnap.windows.length > 0) {
        return { mode: "json", output: jsonRes.output };
      }

      const remainingMs = deadlineMs - Date.now();
      if (remainingMs > 50 && !signal?.aborted) {
        try {
          const textRes = await runAgy(["usage"], configDir, remainingMs, signal);
          const textSnap = parseAgyUsageOutput(textRes.output, probeCtx);
          if (textRes.exitCode === 0 && textSnap.status === "ok" && textSnap.windows.length > 0) {
            return { mode: "text", output: textRes.output };
          }
          if (jsonRes.exitCode === 0 && jsonSnap !== null && jsonSnap.status === "ok") {
            return { mode: "json", output: jsonRes.output };
          }
          if (jsonRes.output.trim() !== "") {
            return { mode: jsonSnap !== null ? "json" : "text", output: jsonRes.output };
          }
          return { mode: "text", output: textRes.output };
        } catch (err) {
          if (signal?.aborted) throw err;
          if (jsonRes.output.trim() !== "") {
            return { mode: jsonSnap !== null ? "json" : "text", output: jsonRes.output };
          }
          throw err;
        }
      }

      if (jsonRes.exitCode === 0 && jsonSnap !== null && jsonSnap.status === "ok") {
        return { mode: "json", output: jsonRes.output };
      }
      return { mode: jsonSnap !== null ? "json" : "text", output: jsonRes.output };
    },
  };
}

/** Injectable live Codex `codex app-server` (`account/rateLimits/read`) prober. */
export interface CodexLiveProber {
  probe(options: { readonly configDir?: string; readonly timeoutMs: number; readonly signal?: AbortSignal }): Promise<string>;
}

const CODEX_INITIALIZE_REQUEST = `${JSON.stringify({
  jsonrpc: "2.0",
  id: 1,
  method: "initialize",
  params: { clientInfo: { name: "adari", version: "0.1.4" } },
})}\n`;

const CODEX_RATE_LIMITS_READ_REQUEST = `${JSON.stringify({
  jsonrpc: "2.0",
  id: 2,
  method: "account/rateLimits/read",
  params: null,
})}\n`;

export interface CodexLiveProberOptions {
  readonly envProvider?: () => Promise<NodeJS.ProcessEnv>;
  readonly command?: string;
  readonly args?: readonly string[];
}

/**
 * Invokes `codex app-server` with an open stdin pipe to run the 2-step JSON-RPC handshake
 * (`initialize` -> `account/rateLimits/read`), emitting the `id: 2` response line and
 * shutting down cleanly without touching any auth or credential files directly.
 */
export function spawnCodexLiveProber(
  envProviderOrOptions?: (() => Promise<NodeJS.ProcessEnv>) | CodexLiveProberOptions,
): CodexLiveProber {
  const opts: CodexLiveProberOptions =
    typeof envProviderOrOptions === "function" ? { envProvider: envProviderOrOptions } : (envProviderOrOptions ?? {});
  const envProvider = opts.envProvider;
  const command = opts.command ?? "codex";
  const commandArgs = opts.args ?? ["app-server"];

  return {
    async probe({ configDir, timeoutMs, signal }) {
      const baseEnv = envProvider !== undefined ? await envProvider() : { ...process.env };
      const env: NodeJS.ProcessEnv = {
        ...baseEnv,
        PATH: `${baseEnv.PATH ? `${baseEnv.PATH}:` : ""}${os.homedir()}/.local/bin:/opt/homebrew/bin:/usr/local/bin:/usr/bin:/bin`,
      };
      if (configDir !== undefined && configDir.trim() !== "") {
        const trimmed = configDir.trim();
        env.CODEX_HOME = trimmed.startsWith("~/") ? path.join(os.homedir(), trimmed.slice(2)) : trimmed;
      }

      return new Promise<string>((resolve, reject) => {
        if (signal?.aborted) {
          reject(new Error("Codex live usage probe aborted."));
          return;
        }
        const child = spawn(command, [...commandArgs], { env, stdio: ["pipe", "pipe", "pipe"] });

        let settled = false;
        let lineBuf = "";
        let stderr = "";
        let readSent = false;

        const finish = (err: Error | null, output?: string): void => {
          if (settled) return;
          settled = true;
          clearTimeout(timer);
          signal?.removeEventListener("abort", onAbort);
          try {
            child.stdin.end();
          } catch {
            // Ignore closed stdin.
          }
          try {
            child.kill("SIGTERM");
          } catch {
            // Already exited.
          }
          if (err !== null) reject(err);
          else resolve(output ?? "");
        };

        const processLine = (rawLine: string): void => {
          const trimmed = rawLine.trim();
          if (trimmed === "" || !trimmed.startsWith("{")) return;
          let parsed: Record<string, unknown>;
          try {
            const val: unknown = JSON.parse(trimmed);
            if (val === null || typeof val !== "object" || Array.isArray(val)) return;
            parsed = val as Record<string, unknown>;
          } catch {
            return;
          }
          if (parsed.id === 1 && !readSent) {
            readSent = true;
            try {
              child.stdin.write(CODEX_RATE_LIMITS_READ_REQUEST);
            } catch {
              // Handled by error/close events.
            }
          } else if (parsed.id === 2) {
            if (parsed.result !== null && typeof parsed.result === "object" && !Array.isArray(parsed.result)) {
              finish(null, trimmed);
            } else {
              const errObj =
                parsed.error !== null && typeof parsed.error === "object"
                  ? (parsed.error as Record<string, unknown>)
                  : null;
              const msg = typeof errObj?.message === "string" ? errObj.message : "Codex app-server returned an error.";
              finish(new Error(msg));
            }
          }
        };

        const onAbort = (): void => finish(new Error("Codex live usage probe aborted."));
        signal?.addEventListener("abort", onAbort, { once: true });
        const timer = setTimeout(() => {
          finish(new Error(`Codex app-server timed out after ${Math.round(timeoutMs / 1_000)}s.`));
        }, timeoutMs);

        child.on("error", (err) => finish(err));
        child.stdout.on("data", (chunk: Buffer) => {
          lineBuf += chunk.toString("utf8");
          let nl = lineBuf.indexOf("\n");
          while (nl >= 0) {
            const line = lineBuf.slice(0, nl);
            lineBuf = lineBuf.slice(nl + 1);
            processLine(line);
            if (settled) return;
            nl = lineBuf.indexOf("\n");
          }
        });
        child.stderr.on("data", (chunk: Buffer) => {
          if (stderr.length < 4_096) stderr += chunk.toString("utf8");
        });
        child.on("close", () => {
          if (!settled && lineBuf.trim() !== "") processLine(lineBuf);
          if (!settled) {
            finish(new Error(stderr.trim() || "Codex app-server exited without rate limits."));
          }
        });

        try {
          child.stdin.write(CODEX_INITIALIZE_REQUEST);
        } catch {
          // Handled by error/close events.
        }
      });
    },
  };
}

/** Injectable local Codex extra-profile tail reader (for extra `CODEX_HOME` profiles). */
export interface CodexExtraProfileReader {
  readLatestTail(configDir: string): Promise<string | { readonly jsonl: string; readonly mtimeMs?: number } | null>;
}

export function fsCodexExtraProfileReader(homeDir: string = os.homedir()): CodexExtraProfileReader {
  return {
    async readLatestTail(configDir: string): Promise<{ readonly jsonl: string; readonly mtimeMs: number } | null> {
      const resolved = configDir.startsWith("~/") ? path.join(homeDir, configDir.slice(2)) : configDir;
      const roots = [path.join(resolved, "sessions"), path.join(resolved, "archived_sessions")].filter((d) => fs.existsSync(d));
      if (roots.length === 0) return null;

      const candidates: { readonly file: string; readonly mtimeMs: number }[] = [];
      const stack = [...roots];
      let inspected = 0;
      while (stack.length > 0 && inspected < 2_000) {
        const dir = stack.pop()!;
        let entries: fs.Dirent[];
        try {
          entries = fs.readdirSync(dir, { withFileTypes: true });
        } catch {
          continue;
        }
        for (const entry of entries) {
          inspected += 1;
          const full = path.join(dir, entry.name);
          if (entry.isDirectory()) {
            stack.push(full);
          } else if (entry.isFile() && entry.name.endsWith(".jsonl")) {
            try {
              const st = fs.statSync(full);
              candidates.push({ file: full, mtimeMs: st.mtimeMs });
            } catch {
              // Ignore vanished file.
            }
          }
        }
      }
      if (candidates.length === 0) return null;
      candidates.sort((a, b) => b.mtimeMs - a.mtimeMs);

      const probeCheckedAt = new Date().toISOString();
      for (const candidate of candidates.slice(0, 5)) {
        let fd: number | undefined;
        try {
          const st = fs.statSync(candidate.file);
          const start = Math.max(0, st.size - codexTailMaxBytes);
          const len = Math.min(st.size - start, codexTailMaxBytes);
          if (len <= 0) continue;
          fd = fs.openSync(candidate.file, "r");
          const buf = Buffer.alloc(len);
          const bytesRead = fs.readSync(fd, buf, 0, len, start);
          const jsonl = buf.subarray(0, bytesRead).toString("utf8");
          const parsed = parseCodexRateLimitsJsonl(jsonl, {
            hostId: "this-mac",
            hostLabel: "This Mac",
            checkedAt: probeCheckedAt,
          });
          if (parsed !== null) {
            return { jsonl, mtimeMs: st.mtimeMs };
          }
        } catch {
          // Try next newest file.
        } finally {
          if (fd !== undefined) fs.closeSync(fd);
        }
      }
      return null;
    },
  };
}

export interface UsageHostSource {
  list(): HostView[];
  backend(hostId: string): HerdrHostBackend | null;
}

export type LocalCustomCommandRunner = (
  command: string,
  timeoutMs: number,
) => Promise<{ readonly exitCode: number; readonly output: string }>;

function spawnLocalCustomCommand(command: string, timeoutMs: number): Promise<{ readonly exitCode: number; readonly output: string }> {
  return new Promise((resolve) => {
    const env: NodeJS.ProcessEnv = {
      ...process.env,
      PATH: `${os.homedir()}/.local/bin:/opt/homebrew/bin:/usr/local/bin:/usr/bin:/bin:${process.env.PATH ?? ""}`,
    };
    const child = spawn("/bin/sh", ["-c", command], { env, stdio: ["ignore", "pipe", "pipe"] });
    let settled = false;
    let out = "";
    const finish = (exitCode: number): void => {
      if (settled) return;
      settled = true;
      clearTimeout(timer);
      try {
        child.kill("SIGTERM");
      } catch {
        // Already exited.
      }
      resolve({ exitCode, output: out });
    };
    const timer = setTimeout(() => finish(124), timeoutMs);
    const onData = (chunk: Buffer): void => {
      if (out.length < 131_072) {
        out += chunk.toString("utf8").slice(0, 131_072 - out.length);
      }
    };
    child.stdout.on("data", onData);
    child.stderr.on("data", onData);
    child.on("error", () => finish(1));
    child.on("close", (code) => finish(code ?? 1));
  });
}

export interface UsageServiceOptions {
  readonly hosts: UsageHostSource;
  readonly settings?: UsageSettingsStore;
  readonly snapshotCacheFile?: string | null;
  readonly homeDir?: string;
  readonly http?: UsageHttpFetcher;
  readonly spendScanner?: UsageSpendScanner;
  readonly pricing?: PricingCatalogV1;
  readonly claudeProber?: ClaudeHeadlessProber;
  readonly codexLiveProber?: CodexLiveProber;
  readonly agyProber?: AgyProfileProber;
  readonly codexExtraReader?: CodexExtraProfileReader;
  readonly peerPublisher?: UsagePeerHostPublisher | null;
  readonly peerSnapshotPath?: string | null;
  readonly peerHostLabel?: string;
  readonly onDeckUpdated?: (snapshot: UsageDeckSnapshot, fresh?: boolean) => void;
  readonly initialBackgroundDelayMs?: number;
  readonly localCustomCommandRunner?: LocalCustomCommandRunner;
  readonly now?: () => number;
  readonly token?: () => string;
  /** Optional explicit cache TTL override (primarily for tests); otherwise derived from `prefs.autoRefreshMinutes`. */
  readonly cacheTtlMs?: number;
  readonly probeTimeoutMs?: number;
  readonly feedTimeoutMs?: number;
  readonly feedMaxBytes?: number;
  readonly redact?: (text: string) => string;
  readonly log?: (line: string) => void;
}

interface HostProvenance {
  readonly hostId: string;
  readonly kind: HostView["kind"];
  readonly address: string;
  readonly connection: number;
  readonly backend: HerdrHostBackend | null;
}

interface HostObservationState {
  readonly provenanceKey: string;
  readonly acceptedGen: number;
  readonly acceptedObservedAtMs?: number;
}

interface CacheEntry {
  readonly mirrorCheckedAt?: string;
  readonly fetchedAtMs: number;
  readonly key: string;
  readonly providers: readonly UsageProviderSnapshot[];
  readonly scanProgress?: UsageScanProgress;
  readonly provenance?: HostProvenance;
  readonly provenanceKey?: string;
  readonly generation?: number;
}

function hostProvenanceKey(host: Pick<HostView, "id" | "kind" | "address" | "connection">): string {
  return JSON.stringify([host.id, host.kind, host.address, host.connection ?? 0]);
}

function isUsableUsageCard(card: UsageProviderSnapshot): boolean {
  if (card.sourceKind === "feed") return false;
  if (card.status === "ok" && card.windows.length > 0 && card.stale !== true) return true;
  return (
    (card.todayUsd ?? 0) > 0 ||
    (card.yesterdayUsd ?? 0) > 0 ||
    (card.thirtyDaysUsd ?? 0) > 0 ||
    (card.tokens30d ?? 0) > 0
  );
}

function generateProbeToken(): string {
  return randomBytes(12).toString("hex");
}

function describeError(error: unknown, redact: (text: string) => string): string {
  const raw = error instanceof Error ? error.message : String(error);
  return redact(raw).trim() || "Unknown error";
}

export function usageProbeCommand(token: string, options?: UsageProbeOptions): RemoteCommand {
  return {
    text: buildUsageProbeScript(token, options),
    intent: { kind: "usage-probe", token },
  };
}

const DISCOVER_SKIP_SUFFIX = /(?:[-_](?:seats|accounts|profiles|cache|tmp))$/i;

function isDirectoryPath(targetPath: string, dirent?: fs.Dirent): boolean {
  if (dirent !== undefined && dirent.isDirectory()) return true;
  try {
    return fs.statSync(targetPath).isDirectory();
  } catch {
    return false;
  }
}

/**
 * Strictly read-only local profile folder discovery for 1-click Auto-Discover Accounts.
 * Inspects only directory names under standard multi-profile parent folders (`~/.claude-seats`,
 * `~/.codex-*`, `~/.config/*`, etc.) and never reads any file contents, auth stores, or `~/.config/herdr`.
 */
export function discoverLocalUsageProfiles(
  homeDir: string = os.homedir(),
  hostId = "this-mac",
  hostLabel = "This Mac",
): UsageDiscoveredProfile[] {
  const out: UsageDiscoveredProfile[] = [];
  const seen = new Set<string>();
  const maxProfiles = 32;

  const pushProfile = (entry: Omit<UsageDiscoveredProfile, "id">): void => {
    if (out.length >= maxProfiles) return;
    if (!isSafeProfileDir(entry.configDir)) return;
    const label = entry.label.trim().slice(0, 80);
    if (label === "") return;
    const dedup = `${entry.provider}::${entry.configDir}`;
    if (seen.has(dedup)) return;
    seen.add(dedup);
    out.push({
      id: `${hostId}:${entry.provider}:${entry.configDir}`,
      ...entry,
      label,
    });
  };

  for (const spec of STANDARD_PROFILE_PARENT_DIRS) {
    if (out.length >= maxProfiles) break;
    const rel = spec.parentDir.startsWith("~/") ? spec.parentDir.slice(2) : spec.parentDir;
    const fullParent = path.join(homeDir, rel);
    let entries: fs.Dirent[];
    try {
      entries = fs.readdirSync(fullParent, { withFileTypes: true });
    } catch {
      continue;
    }
    const sorted = [...entries].sort((a, b) => a.name.localeCompare(b.name));
    for (const entry of sorted) {
      if (out.length >= maxProfiles) break;
      if (entry.name.startsWith(".")) continue;
      const fullChild = path.join(fullParent, entry.name);
      if (!isDirectoryPath(fullChild, entry)) continue;
      const configDir = `${spec.parentDir}/${entry.name}`;
      pushProfile({
        provider: spec.provider,
        label: entry.name,
        configDir,
        hostId,
        hostLabel,
        kind: "parent",
        parentDir: spec.parentDir,
      });
    }
  }

  const dirCache = new Map<string, fs.Dirent[]>();
  const readBaseEntries = (baseSubdir: "" | ".config" | ".gemini"): fs.Dirent[] => {
    const cached = dirCache.get(baseSubdir);
    if (cached !== undefined) return cached;
    const targetDir = baseSubdir === "" ? homeDir : path.join(homeDir, baseSubdir);
    let entries: fs.Dirent[];
    try {
      entries = [...fs.readdirSync(targetDir, { withFileTypes: true })].sort((a, b) => a.name.localeCompare(b.name));
    } catch {
      entries = [];
    }
    dirCache.set(baseSubdir, entries);
    return entries;
  };

  for (const spec of STANDARD_PROFILE_PREFIXES) {
    if (out.length >= maxProfiles) break;
    const entries = readBaseEntries(spec.baseSubdir);
    const baseDir = spec.baseSubdir === "" ? homeDir : path.join(homeDir, spec.baseSubdir);
    const tildeBase = spec.baseSubdir === "" ? "~" : `~/.${spec.baseSubdir.slice(1)}`;
    for (const entry of entries) {
      if (out.length >= maxProfiles) break;
      if (!entry.name.startsWith(spec.prefix)) continue;
      if (entry.name === "herdr" || entry.name.startsWith("herdr-")) continue;
      if (entry.name === "antigravity-cli" || entry.name === ".antigravity-cli") continue;
      if (DISCOVER_SKIP_SUFFIX.test(entry.name)) continue;
      const suffix = entry.name.slice(spec.prefix.length).trim();
      if (suffix === "") continue;
      const fullPath = path.join(baseDir, entry.name);
      if (!isDirectoryPath(fullPath, entry)) continue;
      pushProfile({
        provider: spec.provider,
        label: suffix,
        configDir: `${tildeBase}/${entry.name}`,
        hostId,
        hostLabel,
        kind: "folder",
      });
    }
  }

  return out.sort(
    (a, b) =>
      a.provider.localeCompare(b.provider) ||
      a.label.localeCompare(b.label) ||
      a.configDir.localeCompare(b.configDir),
  );
}

function isLocalHost(host: HostView): boolean {
  return host.kind === "local" || host.id === "this-mac";
}

export class UsageService {
  private readonly hosts: UsageHostSource;
  private readonly settings: UsageSettingsStore;
  private readonly snapshotCacheFile: string | null;
  private readonly homeDir: string;
  private readonly http: UsageHttpFetcher;
  private pricing: PricingCatalogV1;
  private readonly spendScanner: UsageSpendScanner | null;
  private readonly claudeProber: ClaudeHeadlessProber | null;
  private readonly codexLiveProber: CodexLiveProber | null;
  private readonly agyProber: AgyProfileProber | null;
  private readonly codexExtraReader: CodexExtraProfileReader | null;
  private readonly peerPublisher: UsagePeerHostPublisher | null;
  private readonly mirrorHome: string | null;
  private readonly mirrorWrites = new Map<string, Promise<void>>();
  private readonly mirrorFailures = new Set<string>();
  private readonly peerSnapshotPath: string | null;
  private readonly peerHostLabel: string;
  private readonly onDeckUpdated: UsageServiceOptions["onDeckUpdated"] | null;
  private readonly initialBackgroundDelayMs: number;
  private readonly localCustomCommandRunner: LocalCustomCommandRunner;
  private readonly now: () => number;
  private readonly token: () => string;
  private readonly explicitCacheTtlMs: number | undefined;
  private readonly probeTimeoutMs: number;
  private readonly feedTimeoutMs: number;
  private readonly feedMaxBytes: number;
  private readonly redact: (text: string) => string;
  private readonly log: (line: string) => void;

  private readonly hostCache = new Map<string, CacheEntry>();
  private readonly hostObservations = new Map<string, HostObservationState>();
  private hostReadSeq = 0;
  private snapshotSeq = 0;
  private lastAcceptedSnapshotSeq = 0;
  private localObsSeq = 0;
  private lastAcceptedLocalObsSeq = 0;
  private feedCache: CacheEntry | null = null;
  private claudeCache: CacheEntry | null = null;
  private codexLiveCache: CacheEntry | null = null;

  private lastSnapshot: UsageDeckSnapshot | null = null;
  private lastSnapshotKey: string | null = null;
  private lastDiscoveredProfiles: readonly UsageDiscoveredProfile[] = [];
  private latestPeerSnapshot: UsagePeerHostSnapshotV1 | null = null;
  private inFlightLive: Promise<UsageDeckSnapshot> | null = null;
  private inFlightLocalRefresh: Promise<UsagePeerHostSnapshotV1 | null> | null = null;

  private refreshTimer: ReturnType<typeof setTimeout> | null = null;
  private initialRefreshTimer: ReturnType<typeof setTimeout> | null = null;
  private nextRefreshAtMs: number | null = null;
  private refreshListener: ((snapshot: UsageDeckSnapshot) => void) | null = null;
  private autoRefreshActive = false;
  private backgroundRefreshMode = false;

  constructor(options: UsageServiceOptions) {
    this.hosts = options.hosts;
    this.settings = options.settings ?? memoryUsageSettings();
    this.snapshotCacheFile = options.snapshotCacheFile ?? null;
    this.homeDir = options.homeDir ?? os.homedir();
    this.http = options.http ?? defaultUsageHttpFetcher();
    this.spendScanner = options.spendScanner ?? null;
    this.pricing = options.pricing ?? bundledPricing;
    this.claudeProber = options.claudeProber ?? null;
    this.codexLiveProber = options.codexLiveProber ?? null;
    this.agyProber = options.agyProber ?? null;
    this.codexExtraReader = options.codexExtraReader ?? null;
    this.now = options.now ?? Date.now;
    this.token = options.token ?? generateProbeToken;
    this.explicitCacheTtlMs = options.cacheTtlMs;
    this.probeTimeoutMs = options.probeTimeoutMs ?? usageProbeTimeoutMs;
    this.feedTimeoutMs = options.feedTimeoutMs ?? usageFeedTimeoutMs;
    this.feedMaxBytes = options.feedMaxBytes ?? maxUsageFeedBytes;
    this.redact = options.redact ?? ((text) => text);
    this.log = options.log ?? (() => undefined);
    this.peerHostLabel = options.peerHostLabel ?? (os.hostname().replace(/\.local$/i, "") || "This Mac");
    this.onDeckUpdated = options.onDeckUpdated ?? null;
    this.initialBackgroundDelayMs = options.initialBackgroundDelayMs ?? 8_000;
    this.localCustomCommandRunner = options.localCustomCommandRunner ?? spawnLocalCustomCommand;
    this.peerSnapshotPath = options.peerSnapshotPath ?? null;
    // Live Usage wires the standard peer path. Keep demo and isolated cache-only services offline.
    this.mirrorHome = options.homeDir ?? (this.peerSnapshotPath === defaultPeerHostPaths().snapshotPath ? this.homeDir : null);
    this.peerPublisher =
      options.peerPublisher !== undefined
        ? options.peerPublisher
        : this.peerSnapshotPath !== null
          ? createUsagePeerHostPublisher({ snapshotPath: this.peerSnapshotPath, log: this.log })
          : null;

    this.lastSnapshot = this.readPersistedSnapshot();
    this.latestPeerSnapshot = this.peerPublisher?.latest() ?? this.readPersistedPeerSnapshot();
    if (options.pricing || (this.spendScanner !== null && (this.lastSnapshot !== null || this.latestPeerSnapshot !== null))) {
      this.repriceCachedTotals(this.pricing, false);
    }
  }

  /** A catalog change must not start a probe, change quota freshness or add a card. */
  repriceCachedTotals(pricing: PricingCatalogV1, notify = true): void {
    this.pricing = pricing;
    const local = this.spendScanner?.repriceCachedTotals(pricing, this.now()) ?? [];
    const reprice = (p: UsageProviderSnapshot): UsageProviderSnapshot => {
      if (p.remoteSpendData) return repriceRemoteProvider(p, pricing);
      if (p.hostId !== "this-mac") return p;
      const spendKey =
        p.localSpendKey ??
        (p.sourceKind === "local-spend" || p.todayUsd !== undefined || p.thirtyDaysUsd !== undefined
          ? (p.profileKey ?? "default")
          : undefined);
      if (spendKey === undefined) return p;
      const spend = local.find((s) => s.provider === p.provider && s.profileKey === spendKey);
      if (!spend) return p;
      const { cacheSavingsUsd: _oldSavings, dailyTrend: _oldTrend, ...rest } = p;
      return {
        ...rest,
        todayUsd: spend.todayUsd,
        yesterdayUsd: spend.yesterdayUsd,
        thirtyDaysUsd: spend.thirtyDaysUsd,
        tokens30d: spend.tokens30d,
        ...(spend.cacheSavingsUsd > 0 ? { cacheSavingsUsd: spend.cacheSavingsUsd } : {}),
        ...(spend.daily.length > 0 ? { dailyTrend: spend.daily } : {}),
      };
    };
    for (const [hostId, entry] of this.hostCache.entries()) {
      this.hostCache.set(hostId, { ...entry, providers: entry.providers.map(reprice) });
    }
    if (this.lastSnapshot) {
      const providers = this.lastSnapshot.providers.map(reprice);
      this.lastSnapshot = this.withUpdatedDerivedFields({ ...this.lastSnapshot, providers }, this.prefs());
    }
    if (local.length > 0) {
      if (this.latestPeerSnapshot) {
        const peer = this.latestPeerSnapshot;
        this.publishLocalPeerSnapshot(peer.providers.map(reprice), local, peer.writtenAt, peer.hostSpend?.partial);
      } else if (this.peerPublisher !== null && this.lastSnapshot !== null) {
        const localCards = this.lastSnapshot.providers.filter((p) => p.hostId === "this-mac");
        if (localCards.length > 0) {
          this.publishLocalPeerSnapshot(localCards, local, this.lastSnapshot.checkedAt, this.lastSnapshot.scanProgress);
        }
      }
    }
    if (!this.lastSnapshot) return;
    if (notify) {
      this.writePersistedSnapshot(this.lastSnapshot);
      this.onDeckUpdated?.(this.lastSnapshot, false);
      this.refreshListener?.(this.lastSnapshot);
    }
  }

  /** Latest cached deck snapshot with up-to-date derived fields, or null if none exists yet. */
  cachedSnapshot(): UsageDeckSnapshot | null {
    if (this.lastSnapshot === null) return null;
    return this.withUpdatedDerivedFields(this.lastSnapshot, this.prefs());
  }

  /** Latest sanitized local-host peer snapshot published by this Mac, if any. */
  peerSnapshot(): UsagePeerHostSnapshotV1 | null {
    return this.latestPeerSnapshot ?? this.peerPublisher?.latest() ?? null;
  }

  private effectiveCacheTtlMs(prefs: UsageDeckPrefs): number {
    if (this.explicitCacheTtlMs !== undefined) return this.explicitCacheTtlMs;
    return usageCacheTtlMsForPrefs(prefs);
  }

  private readPersistedSnapshot(): UsageDeckSnapshot | null {
    if (this.snapshotCacheFile === null) return null;
    try {
      const raw = fs.readFileSync(this.snapshotCacheFile, "utf8");
      const parsed = JSON.parse(raw) as Partial<UsageDeckSnapshot> | null;
      if (parsed !== null && typeof parsed === "object" && typeof parsed.checkedAt === "string" && Array.isArray(parsed.providers)) {
        return parsed as UsageDeckSnapshot;
      }
    } catch (error: unknown) {
      const code = (error as NodeJS.ErrnoException | null)?.code;
      if (code !== "ENOENT") this.log(`could not read cached usage snapshot: ${error instanceof Error ? error.message : String(error)}`);
    }
    return null;
  }

  private readPersistedPeerSnapshot(): UsagePeerHostSnapshotV1 | null {
    if (this.peerSnapshotPath === null) return null;
    try {
      const dir = path.dirname(this.peerSnapshotPath);
      if (!fs.lstatSync(dir).isDirectory()) return null;
      if (path.basename(path.dirname(dir)) === ".cache" && fs.lstatSync(path.dirname(dir)).isSymbolicLink()) return null;
      const st = fs.lstatSync(this.peerSnapshotPath);
      if (st.isSymbolicLink() || !st.isFile() || st.size > 2 * 1024 * 1024) return null;
      const raw = fs.readFileSync(this.peerSnapshotPath, "utf8");
      const parsed = JSON.parse(raw) as Partial<UsagePeerHostSnapshotV1> | null;
      if (
        parsed === null ||
        typeof parsed !== "object" ||
        parsed.schemaVersion !== 1 ||
        typeof parsed.writtenAt !== "string" ||
        !Number.isFinite(Date.parse(parsed.writtenAt)) ||
        !Array.isArray(parsed.providers)
      ) {
        return null;
      }
      return sanitizePeerHostSnapshot(parsed as UsagePeerHostSnapshotV1);
    } catch (error: unknown) {
      const code = (error as NodeJS.ErrnoException | null)?.code;
      if (code !== "ENOENT") this.log(`could not read cached peer usage snapshot: ${error instanceof Error ? error.message : String(error)}`);
      return null;
    }
  }

  private writePersistedSnapshot(snapshot: UsageDeckSnapshot): void {
    if (this.snapshotCacheFile === null) return;
    try {
      fs.mkdirSync(path.dirname(this.snapshotCacheFile), { recursive: true });
      const tmp = `${this.snapshotCacheFile}.tmp.${process.pid}.${randomBytes(4).toString("hex")}`;
      fs.writeFileSync(tmp, JSON.stringify(snapshot), { encoding: "utf8", mode: 0o600 });
      fs.renameSync(tmp, this.snapshotCacheFile);
    } catch (error: unknown) {
      this.log(`could not save cached usage snapshot: ${error instanceof Error ? error.message : String(error)}`);
    }
  }

  prefs(): UsageDeckPrefs {
    if (this.settings.loadPrefs !== undefined) {
      return this.settings.loadPrefs();
    }
    return {
      ...defaultUsageDeckPrefs(),
      feedUrl: this.settings.loadFeedUrl(),
    };
  }

  setPrefs(patch: Partial<UsageDeckPrefs>): UsageDeckPrefs {
    const current = this.prefs();
    if (patch.feedUrl !== undefined) {
      const check = validateUsageFeedUrl(patch.feedUrl);
      if (!check.ok) throw new Error(check.reason);
    }
    const merged = normalizeUsageDeckPrefs({
      ...current,
      ...patch,
      enabledProviders:
        patch.enabledProviders !== undefined
          ? { ...current.enabledProviders, ...patch.enabledProviders }
          : current.enabledProviders,
      accountNicknames: patch.accountNicknames !== undefined ? patch.accountNicknames : current.accountNicknames,
      hiddenAccountIds: patch.hiddenAccountIds !== undefined ? patch.hiddenAccountIds : current.hiddenAccountIds,
      extraProfiles: patch.extraProfiles !== undefined ? patch.extraProfiles : current.extraProfiles,
      profileScanDirs: patch.profileScanDirs !== undefined ? patch.profileScanDirs : current.profileScanDirs,
      customQuotaCommands: patch.customQuotaCommands !== undefined ? patch.customQuotaCommands : current.customQuotaCommands,
    });

    if (this.settings.savePrefs !== undefined) {
      this.settings.savePrefs(merged);
    } else {
      this.settings.saveFeedUrl(merged.feedUrl);
    }

    this.mirrorLocalConfig(merged);
    this.pruneStaleHostCaches();
    if (this.mirrorHome) {
      for (const host of this.hosts.list()) {
        if (host.state !== "connected" || host.kind !== "ssh" || isLocalHost(host)) continue;
        const provenance = this.captureProvenance(host);
        // Never infer provenance from lastSnapshot or replay older cached observations on preference saves.
        this.queueRemoteMirror(host, provenance, null, merged, [], undefined, undefined);
      }
    }

    if (merged.feedUrl !== current.feedUrl) this.feedCache = null;

    const collectorChanged =
      merged.claudeHeadlessProbe !== current.claudeHeadlessProbe ||
      merged.includeThisMac !== current.includeThisMac ||
      JSON.stringify(merged.enabledProviders) !== JSON.stringify(current.enabledProviders) ||
      JSON.stringify(merged.extraProfiles) !== JSON.stringify(current.extraProfiles) ||
      JSON.stringify(merged.profileScanDirs) !== JSON.stringify(current.profileScanDirs) ||
      JSON.stringify(merged.customQuotaCommands) !== JSON.stringify(current.customQuotaCommands);

    if (collectorChanged) {
      this.claudeCache = null;
      this.codexLiveCache = null;
      this.hostCache.clear();
      this.lastSnapshotKey = null;
      this.lastAcceptedLocalObsSeq = ++this.localObsSeq;
      this.lastAcceptedSnapshotSeq = ++this.snapshotSeq;
      const barrierGen = ++this.hostReadSeq;
      for (const host of this.hosts.list()) {
        const provKey = hostProvenanceKey(host);
        const prev = this.hostObservations.get(host.id);
        this.hostObservations.set(host.id, {
          provenanceKey: provKey,
          acceptedGen: barrierGen,
          ...(prev !== undefined && prev.provenanceKey === provKey && prev.acceptedObservedAtMs !== undefined
            ? { acceptedObservedAtMs: prev.acceptedObservedAtMs }
            : {}),
        });
      }
    }

    if (this.autoRefreshActive && merged.autoRefreshMinutes !== current.autoRefreshMinutes) {
      this.rescheduleAutoRefresh();
    }
    return merged;
  }

  feedUrl(): string | null {
    return this.prefs().feedUrl;
  }

  setFeedUrl(raw: string | null): string | null {
    const validation = validateUsageFeedUrl(raw);
    if (!validation.ok) throw new Error(validation.reason);
    const updated = this.setPrefs({ feedUrl: validation.url });
    this.feedCache = null;
    this.lastSnapshotKey = null;
    return updated.feedUrl;
  }

  /** Starts the lightweight background refresh timer (runs ONLY when >= 1 host is connected). */
  startAutoRefresh(onUpdated?: (snapshot: UsageDeckSnapshot) => void): void {
    this.refreshListener = onUpdated ?? null;
    this.backgroundRefreshMode = false;
    this.autoRefreshActive = true;
    this.rescheduleAutoRefresh();
  }

  /** Stops the background refresh timer cleanly (called on quit/cleanup). */
  stopAutoRefresh(): void {
    this.autoRefreshActive = false;
    this.backgroundRefreshMode = false;
    this.nextRefreshAtMs = null;
    if (this.initialRefreshTimer !== null) {
      clearTimeout(this.initialRefreshTimer);
      this.initialRefreshTimer = null;
    }
    if (this.refreshTimer !== null) {
      clearTimeout(this.refreshTimer);
      this.refreshTimer = null;
    }
  }

  /**
   * Starts periodic macOS background refresh:
   * - Runs an initial quiet local refresh shortly after app ready (default 8s delay).
   * - Then refreshes every `prefs.autoRefreshMinutes` (disabled when 0; reschedules on `setPrefs`).
   * - Keeps `~/.cache/adari/usage-host-snapshot-v1.json` and the menu bar fresh even with the window closed.
   */
  startBackgroundRefresh(onUpdated?: (snapshot: UsageDeckSnapshot) => void): void {
    if (onUpdated !== undefined) this.refreshListener = onUpdated;
    this.backgroundRefreshMode = true;
    this.autoRefreshActive = true;
    if (this.initialRefreshTimer !== null) {
      clearTimeout(this.initialRefreshTimer);
      this.initialRefreshTimer = null;
    }
    const mins = this.prefs().autoRefreshMinutes;
    if (mins > 0) {
      this.initialRefreshTimer = setTimeout(() => {
        this.initialRefreshTimer = null;
        if (!this.autoRefreshActive || !this.backgroundRefreshMode) return;
        void this.runBackgroundTick();
      }, this.initialBackgroundDelayMs);
      if (typeof this.initialRefreshTimer.unref === "function") {
        this.initialRefreshTimer.unref();
      }
    }
    this.rescheduleAutoRefresh();
  }

  /** Stops periodic background refresh and any pending initial quiet refresh. */
  stopBackgroundRefresh(): void {
    this.stopAutoRefresh();
  }

  nextRefreshAt(): string | undefined {
    return this.nextRefreshAtMs !== null ? new Date(this.nextRefreshAtMs).toISOString() : undefined;
  }

  private async runBackgroundTick(): Promise<void> {
    const connectedHosts = this.hosts.list().filter((host) => host.state === "connected");
    if (connectedHosts.length > 0) {
      try {
        const snap = await this.snapshot({ force: true });
        this.refreshListener?.(snap);
      } catch {
        // Non-fatal background tick error.
      }
      const hasConnectedThisMac = connectedHosts.some((h) => isLocalHost(h));
      if (!hasConnectedThisMac && !this.prefs().includeThisMac && this.peerPublisher !== null) {
        await this.refreshLocalHost({ force: true }).catch(() => null);
      }
      return;
    }
    if (this.backgroundRefreshMode) {
      await this.refreshLocalHost({ force: true }).catch(() => null);
    }
  }

  private rescheduleAutoRefresh(): void {
    if (this.refreshTimer !== null) {
      clearTimeout(this.refreshTimer);
      this.refreshTimer = null;
    }
    if (!this.autoRefreshActive) {
      this.nextRefreshAtMs = null;
      return;
    }
    const mins = this.prefs().autoRefreshMinutes;
    if (mins <= 0) {
      this.nextRefreshAtMs = null;
      return;
    }
    const intervalMs = mins * 60_000;
    this.nextRefreshAtMs = this.now() + intervalMs;
    this.refreshTimer = setTimeout(() => {
      this.refreshTimer = null;
      if (!this.autoRefreshActive) return;
      const hasConnected = this.hosts.list().some((host) => host.state === "connected");
      if (hasConnected || this.backgroundRefreshMode) {
        void this.runBackgroundTick()
          .catch(() => undefined)
          .finally(() => {
            if (this.autoRefreshActive) this.rescheduleAutoRefresh();
          });
      } else {
        this.rescheduleAutoRefresh();
      }
    }, intervalMs);
    if (typeof this.refreshTimer.unref === "function") {
      this.refreshTimer.unref();
    }
  }

  private snapshotFingerprint(connectedHosts: readonly HostView[], prefs: UsageDeckPrefs): string {
    const hostsKey = connectedHosts.map((h) => `${h.id}:${h.address}:${h.connection ?? 0}`).join(",");
    return JSON.stringify({
      hostsKey,
      feedUrl: prefs.feedUrl,
      claudeHeadlessProbe: prefs.claudeHeadlessProbe,
      includeThisMac: prefs.includeThisMac,
      enabled: prefs.enabledProviders,
      extraProfiles: prefs.extraProfiles,
      profileScanDirs: prefs.profileScanDirs,
      customQuotaCommands: prefs.customQuotaCommands,
    });
  }

  private withUpdatedDerivedFields(snap: UsageDeckSnapshot, prefs: UsageDeckPrefs): UsageDeckSnapshot {
    const deduped = deduplicateUsageProviders(snap.providers);
    const visible = filterVisibleProviders(deduped, prefs);
    const apiValue = buildApiValueSummary(visible, prefs.enabledProviders);
    const pools = buildProviderPools(visible, prefs, this.now(), providerIndexMap(deduped));
    const nextRefresh = this.nextRefreshAt();
    const discoveredProfiles =
      snap.discoveredProfiles !== undefined
        ? snap.discoveredProfiles
        : this.lastDiscoveredProfiles.length > 0
          ? this.lastDiscoveredProfiles
          : undefined;
    return {
      checkedAt: snap.checkedAt,
      ...(nextRefresh === undefined ? {} : { nextRefreshAt: nextRefresh }),
      providers: snap.providers,
      apiValue,
      pools,
      ...(snap.scanProgress === undefined ? {} : { scanProgress: snap.scanProgress }),
      ...(discoveredProfiles === undefined ? {} : { discoveredProfiles }),
    };
  }

  async snapshot(request?: UsageSnapshotRequest): Promise<UsageDeckSnapshot> {
    const prefs = this.prefs();
    const nowMs = this.now();

    // 0 ms cache-first open: return persisted/in-memory snapshot immediately with zero probes.
    if (request?.cachedOnly === true) {
      if (this.lastSnapshot !== null) {
        return this.withUpdatedDerivedFields(this.lastSnapshot, prefs);
      }
      const nextRefresh = this.nextRefreshAt();
      return {
        checkedAt: new Date(nowMs).toISOString(),
        ...(nextRefresh === undefined ? {} : { nextRefreshAt: nextRefresh }),
        providers: [],
        apiValue: buildApiValueSummary([], prefs.enabledProviders),
        pools: [],
      };
    }

    const discoverProfiles = request?.discoverProfiles === true;
    const force = request?.force === true || discoverProfiles;
    const connectedHosts = this.hosts.list().filter((host) => host.state === "connected");
    const fingerprint = this.snapshotFingerprint(connectedHosts, prefs);
    const ttlMs = this.effectiveCacheTtlMs(prefs);

    // Honor autoRefreshMinutes TTL on automatic opens/switches without firing new probes
    // (skip TTL reuse when the previous snapshot was a partial initial spend scan or discovery was requested).
    if (!force && this.lastSnapshot !== null && this.lastSnapshot.scanProgress === undefined) {
      const snapAgeMs = nowMs - Date.parse(this.lastSnapshot.checkedAt);
      const sameKey = this.lastSnapshotKey === null || this.lastSnapshotKey === fingerprint;
      if (Number.isFinite(snapAgeMs) && snapAgeMs >= 0 && snapAgeMs < ttlMs && sameKey) {
        return this.withUpdatedDerivedFields(this.lastSnapshot, prefs);
      }
    }

    // In-flight deduplication: coalesce concurrent requests (e.g. double-clicks on Refresh).
    if (this.inFlightLive !== null && !discoverProfiles) {
      return this.inFlightLive;
    }

    const run = this.collectLiveSnapshot(connectedHosts, force, nowMs, prefs, ttlMs, fingerprint, discoverProfiles).finally(() => {
      if (this.inFlightLive === run) this.inFlightLive = null;
    });
    this.inFlightLive = run;
    return run;
  }

  private async collectLiveSnapshot(
    connectedHosts: readonly HostView[],
    force: boolean,
    nowMs: number,
    prefs: UsageDeckPrefs,
    ttlMs: number,
    fingerprint: string,
    discoverProfiles = false,
  ): Promise<UsageDeckSnapshot> {
    const snapSeq = ++this.snapshotSeq;
    const checkedAt = new Date(nowMs).toISOString();

    this.pruneStaleHostCaches();

    const hasConnectedThisMac = connectedHosts.some((h) => isLocalHost(h));
    // Include This Mac when connected, when enabled in prefs (default true), or when zero remote hosts are connected
    // and local probers/scanners are configured. Never leak local MacBook spend when includeThisMac is explicitly false.
    const includeLocalMac =
      hasConnectedThisMac ||
      prefs.includeThisMac === true ||
      (connectedHosts.length === 0 &&
        (this.claudeProber !== null ||
          this.codexLiveProber !== null ||
          this.agyProber !== null ||
          this.codexExtraReader !== null));
    const localGen = includeLocalMac ? ++this.localObsSeq : null;

    const hostTasks = connectedHosts.map((host) => this.readHost(host, force, nowMs, checkedAt, prefs, ttlMs, discoverProfiles));
    const configuredFeed = prefs.feedUrl;
    const feedTask =
      configuredFeed !== null
        ? this.readFeed(configuredFeed, force, nowMs, checkedAt, ttlMs)
        : Promise.resolve<readonly UsageProviderSnapshot[]>([]);
    const claudeTask = includeLocalMac
      ? this.readClaudeHeadlessProfiles(force, nowMs, checkedAt, prefs, ttlMs)
      : Promise.resolve<{ readonly providers: readonly UsageProviderSnapshot[]; readonly cacheUpdate?: CacheEntry }>({ providers: [] });
    const codexLiveTask = includeLocalMac
      ? this.readLocalCodexLiveProfiles(force, nowMs, checkedAt, prefs, ttlMs)
      : Promise.resolve<{ readonly providers: readonly UsageProviderSnapshot[]; readonly cacheUpdate?: CacheEntry }>({ providers: [] });
    const extraCodexTask = includeLocalMac
      ? this.readExtraCodexProfiles(nowMs, checkedAt, prefs, !hasConnectedThisMac)
      : Promise.resolve<readonly UsageProviderSnapshot[]>([]);
    const localAgyTask =
      includeLocalMac && !hasConnectedThisMac
        ? this.readLocalAgyProfiles(checkedAt, prefs)
        : Promise.resolve<readonly UsageProviderSnapshot[]>([]);
    const localCustomCmdTask =
      includeLocalMac && !hasConnectedThisMac
        ? this.readLocalCustomCommands(checkedAt, prefs)
        : Promise.resolve<readonly UsageProviderSnapshot[]>([]);
    const scanPricing = this.pricing;
    const spendTask =
      includeLocalMac && this.spendScanner !== null
        ? this.spendScanner
            .scan({
              enabledProviders: prefs.enabledProviders,
              extraProfiles: prefs.extraProfiles,
              profileScanDirs: prefs.profileScanDirs,
              hostId: "this-mac",
              nowMs,
            })
            .catch(() => [] as readonly ProviderSpendTotals[])
        : Promise.resolve<readonly ProviderSpendTotals[]>([]);

    const [
      hostResults,
      feedResults,
      claudeRead,
      codexLiveRead,
      extraCodexResults,
      localAgyResults,
      localCustomCmdResults,
      scanned,
    ] = await Promise.all([
      Promise.all(hostTasks),
      feedTask,
      claudeTask,
      codexLiveTask,
      extraCodexTask,
      localAgyTask,
      localCustomCmdTask,
      spendTask,
    ]);

    const claudeResults = claudeRead.providers;
    const codexLiveResults = codexLiveRead.providers;

    const spendResults = this.currentSpend(scanned, scanPricing, nowMs);
    const hostProviders: UsageProviderSnapshot[] = [];
    const discoveredList: UsageDiscoveredProfile[] = [];
    const seenDiscoveredKey = new Set<string>();
    const addDiscovered = (items: readonly UsageDiscoveredProfile[]): void => {
      for (const item of items) {
        const k = `${item.hostId}::${item.provider}::${item.configDir}`;
        if (seenDiscoveredKey.has(k)) continue;
        seenDiscoveredKey.add(k);
        discoveredList.push(item);
      }
    };
    let scanFilesDone = 0;
    let scanFilesTotal = 0;
    let hasPartialScan = false;
    for (const hostRes of hostResults) {
      hostProviders.push(...hostRes.providers.map((p) => repriceRemoteProvider(p, this.pricing)));
      if (hostRes.discoveredProfiles !== undefined && hostRes.discoveredProfiles.length > 0) {
        addDiscovered(hostRes.discoveredProfiles);
      }
      if (hostRes.scanProgress !== undefined) {
        hasPartialScan = true;
        scanFilesDone += hostRes.scanProgress.filesDone;
        scanFilesTotal += hostRes.scanProgress.filesTotal;
      }
    }
    if (discoverProfiles && includeLocalMac) {
      addDiscovered(discoverLocalUsageProfiles(this.homeDir, "this-mac", "This Mac"));
    }
    if (discoverProfiles) {
      this.lastDiscoveredProfiles = discoveredList;
    }
    const effectiveDiscovered = discoverProfiles
      ? discoveredList
      : this.lastDiscoveredProfiles.length > 0
        ? this.lastDiscoveredProfiles
        : undefined;
    const scanProgress: UsageScanProgress | undefined =
      hasPartialScan && scanFilesTotal > 0 ? { filesDone: scanFilesDone, filesTotal: scanFilesTotal } : undefined;

    // Merge live `agy usage --json` windows onto an explicit feed's spend-only Antigravity card when present.
    const mergedFeed = [...feedResults];
    const consumedHostIds = new Set<string>();
    const liveAgy = hostProviders.find((p) => p.provider === "agy" && p.status === "ok" && p.windows.length > 0);
    if (liveAgy !== undefined) {
      const spendOnlyFeedAgyIndex = mergedFeed.findIndex((p) => p.provider === "agy" && p.windows.length === 0);
      if (spendOnlyFeedAgyIndex >= 0) {
        const target = mergedFeed[spendOnlyFeedAgyIndex]!;
        mergedFeed[spendOnlyFeedAgyIndex] = {
          ...target,
          status: "ok",
          windows: liveAgy.windows,
          ...(liveAgy.cliVersion === undefined ? {} : { cliVersion: liveAgy.cliVersion }),
          ...(liveAgy.account !== undefined && target.account === undefined ? { account: liveAgy.account } : {}),
          message: undefined,
        };
        consumedHostIds.add(liveAgy.id);
      }
    }

    // Deduplicate local Claude/Codex/Antigravity profiles already produced by This Mac's host probe,
    // and hold `this-mac` custom-cmd cards so they smart-merge AFTER local Claude/Codex/Spend cards exist.
    const thisMacCustomCards: UsageProviderSnapshot[] = [];
    const baseHostProviders: UsageProviderSnapshot[] = [];
    for (const p of hostProviders) {
      if (consumedHostIds.has(p.id)) continue;
      if (p.hostId === "this-mac" && p.sourceKind === "custom-cmd") {
        thisMacCustomCards.push(p);
      } else {
        baseHostProviders.push(p);
      }
    }
    // Prefer live `codex app-server` cards over older JSONL tail cards for the same (hostId, profileKey),
    // preserving cliVersion and any already-attached spend totals.
    for (const liveCard of codexLiveResults) {
      const liveProfile = liveCard.profileKey ?? "default";
      const replaceIdx = baseHostProviders.findIndex(
        (p) =>
          p.id === liveCard.id ||
          (p.hostId === liveCard.hostId && p.provider === "codex" && (p.profileKey ?? "default") === liveProfile),
      );
      if (replaceIdx >= 0) {
        const prev = baseHostProviders[replaceIdx]!;
        baseHostProviders[replaceIdx] = {
          ...liveCard,
          ...(liveCard.cliVersion === undefined && prev.cliVersion !== undefined ? { cliVersion: prev.cliVersion } : {}),
          ...(prev.todayUsd === undefined ? {} : { todayUsd: prev.todayUsd }),
          ...(prev.yesterdayUsd === undefined ? {} : { yesterdayUsd: prev.yesterdayUsd }),
          ...(prev.thirtyDaysUsd === undefined ? {} : { thirtyDaysUsd: prev.thirtyDaysUsd }),
          ...(prev.tokens30d === undefined ? {} : { tokens30d: prev.tokens30d }),
          ...(prev.cacheSavingsUsd === undefined ? {} : { cacheSavingsUsd: prev.cacheSavingsUsd }),
          ...(prev.remoteSpendData ? { remoteSpendData: prev.remoteSpendData } : {}),
          ...(prev.dailyTrend === undefined ? {} : { dailyTrend: prev.dailyTrend }),
        };
      } else {
        baseHostProviders.push(liveCard);
      }
    }

    const existingIds = new Set(baseHostProviders.map((p) => p.id));
    let providers: UsageProviderSnapshot[] = [
      ...baseHostProviders,
      ...claudeResults.filter((p) => !existingIds.has(p.id)),
      ...extraCodexResults.filter((p) => !existingIds.has(p.id)),
      ...localAgyResults.filter((p) => !existingIds.has(p.id)),
      ...mergedFeed,
    ];

    // Attach local `This Mac` spend totals strictly onto `this-mac` cards (NEVER remote SSH hosts!).
    if (includeLocalMac && spendResults.length > 0) {
      providers = this.attachLocalSpend(providers, spendResults, checkedAt);
    }

    // Smart-merge `this-mac` custom-command cards onto local discovered/spend cards without duplicating.
    const allLocalCustomCards = [...thisMacCustomCards, ...localCustomCmdResults];
    if (allLocalCustomCards.length > 0) {
      const merged = [...providers];
      allLocalCustomCards.forEach((card, idx) => {
        mergeCustomCommandCard(merged, card, card.provider, "this-mac", card.hostLabel ?? "This Mac", "local", idx);
      });
      providers = merged;
    }

    // Hide empty unauthenticated default cards when discovered profiles for the same (hostId, provider) have data.
    providers = pruneEmptyDefaultProviders(providers);

    // Reject superseded snapshots BEFORE mutating collector caches, history, lastSnapshot, or local peer publisher.
    if (snapSeq < this.lastAcceptedSnapshotSeq) {
      if (this.lastSnapshot !== null) {
        return this.withUpdatedDerivedFields(this.lastSnapshot, this.prefs());
      }
      const dedupedFallback = deduplicateUsageProviders(providers);
      const visibleFallback = filterVisibleProviders(dedupedFallback, prefs);
      const nextRefreshFallback = this.nextRefreshAt();
      return {
        checkedAt,
        ...(nextRefreshFallback === undefined ? {} : { nextRefreshAt: nextRefreshFallback }),
        providers,
        apiValue: buildApiValueSummary(visibleFallback, prefs.enabledProviders),
        pools: buildProviderPools(visibleFallback, prefs, nowMs, providerIndexMap(dedupedFallback)),
        ...(scanProgress === undefined ? {} : { scanProgress }),
        ...(effectiveDiscovered === undefined ? {} : { discoveredProfiles: effectiveDiscovered }),
      };
    }

    const localSuperseded = localGen !== null && localGen < this.lastAcceptedLocalObsSeq;
    if (localGen !== null && !localSuperseded) {
      this.lastAcceptedLocalObsSeq = localGen;
      if (claudeRead.cacheUpdate !== undefined) this.claudeCache = claudeRead.cacheUpdate;
      if (codexLiveRead.cacheUpdate !== undefined) this.codexLiveCache = codexLiveRead.cacheUpdate;
    }

    // Record live quota windows in rolling history & enrich every window with elapsedFraction + pace.
    providers = providers.map((provider) => {
      if (provider.windows.length === 0) return provider;
      const canRecordHistory = !localSuperseded || provider.hostId !== "this-mac";
      const enrichedWindows = provider.windows.map((win) => {
        if (this.spendScanner !== null && provider.status === "ok" && canRecordHistory) {
          this.spendScanner.recordQuotaWindow(provider.id, win, provider.checkedAt, nowMs);
        }
        const history = this.spendScanner !== null ? this.spendScanner.quotaHistoryFor(provider.id, win.id) : [];
        return enrichWindowPace(win, history, nowMs);
      });
      return { ...provider, windows: enrichedWindows };
    });

    this.spendScanner?.flush();

    const dedupedProviders = deduplicateUsageProviders(providers);
    const visibleProviders = filterVisibleProviders(dedupedProviders, prefs);
    const apiValue = buildApiValueSummary(visibleProviders, prefs.enabledProviders);
    const pools = buildProviderPools(visibleProviders, prefs, nowMs, providerIndexMap(dedupedProviders));
    const nextRefresh = this.nextRefreshAt();

    const result: UsageDeckSnapshot = {
      checkedAt,
      ...(nextRefresh === undefined ? {} : { nextRefreshAt: nextRefresh }),
      providers,
      apiValue,
      pools,
      ...(scanProgress === undefined ? {} : { scanProgress }),
      ...(effectiveDiscovered === undefined ? {} : { discoveredProfiles: effectiveDiscovered }),
    };

    this.lastAcceptedSnapshotSeq = snapSeq;
    this.lastSnapshot = result;
    this.lastSnapshotKey = fingerprint;
    this.writePersistedSnapshot(result);

    if (includeLocalMac && !localSuperseded) {
      this.publishLocalPeerSnapshot(providers, spendResults, checkedAt);
    }
    this.onDeckUpdated?.(result);

    return result;
  }

  /**
   * Refreshes local (`this-mac`) providers natively via their CLIs/scanners,
   * publishes `~/.cache/adari/usage-host-snapshot-v1.json`, and notifies the menu bar.
   */
  async refreshLocalHost(options?: { readonly force?: boolean }): Promise<UsagePeerHostSnapshotV1 | null> {
    if (this.inFlightLocalRefresh !== null) {
      return this.inFlightLocalRefresh;
    }
    const run = this.collectLocalHostSnapshot(options?.force === true).finally(() => {
      if (this.inFlightLocalRefresh === run) this.inFlightLocalRefresh = null;
    });
    this.inFlightLocalRefresh = run;
    return run;
  }

  // A catalog refresh can complete while other providers are still probing.
  private currentSpend(scanned: readonly ProviderSpendTotals[], scanPricing: PricingCatalogV1, nowMs: number) {
    return scanPricing !== this.pricing && scanned.length && this.spendScanner
      ? this.spendScanner.repriceCachedTotals(this.pricing, nowMs) : scanned;
  }

  private async collectLocalHostSnapshot(force: boolean): Promise<UsagePeerHostSnapshotV1 | null> {
    const localGen = ++this.localObsSeq;
    const snapSeq = ++this.snapshotSeq;
    const prefs = this.prefs();
    const nowMs = this.now();
    const checkedAt = new Date(nowMs).toISOString();
    const ttlMs = this.effectiveCacheTtlMs(prefs);

    const scanPricing = this.pricing;
    const [claudeRead, codexLiveRead, extraCodexResults, localAgyResults, localCustomCards, scanned] =
      await Promise.all([
        this.readClaudeHeadlessProfiles(force, nowMs, checkedAt, prefs, ttlMs),
        this.readLocalCodexLiveProfiles(force, nowMs, checkedAt, prefs, ttlMs),
        this.readExtraCodexProfiles(nowMs, checkedAt, prefs, true),
        this.readLocalAgyProfiles(checkedAt, prefs),
        this.readLocalCustomCommands(checkedAt, prefs),
        this.spendScanner !== null
          ? this.spendScanner
              .scan({
                enabledProviders: prefs.enabledProviders,
                extraProfiles: prefs.extraProfiles,
                profileScanDirs: prefs.profileScanDirs,
                hostId: "this-mac",
                nowMs,
              })
              .catch(() => [] as readonly ProviderSpendTotals[])
          : Promise.resolve<readonly ProviderSpendTotals[]>([]),
      ]);

    // Reject superseded local refresh BEFORE mutating collector caches, history, peer snapshot, or deck.
    if (localGen < this.lastAcceptedLocalObsSeq) {
      return this.latestPeerSnapshot;
    }

    const claudeResults = claudeRead.providers;
    const codexLiveResults = codexLiveRead.providers;
    this.lastAcceptedLocalObsSeq = localGen;
    if (claudeRead.cacheUpdate !== undefined) this.claudeCache = claudeRead.cacheUpdate;
    if (codexLiveRead.cacheUpdate !== undefined) this.codexLiveCache = codexLiveRead.cacheUpdate;

    const spendResults = this.currentSpend(scanned, scanPricing, nowMs);
    const base: UsageProviderSnapshot[] = [...codexLiveResults];
    const existingIds = new Set(base.map((p) => p.id));
    for (const p of extraCodexResults) {
      const pk = p.profileKey ?? "default";
      const hasLive = base.some((b) => b.provider === "codex" && (b.profileKey ?? "default") === pk);
      if (!hasLive && !existingIds.has(p.id)) {
        base.push(p);
        existingIds.add(p.id);
      }
    }
    for (const p of [...claudeResults, ...localAgyResults]) {
      if (!existingIds.has(p.id)) {
        base.push(p);
        existingIds.add(p.id);
      }
    }

    let localProviders = spendResults.length > 0 ? this.attachLocalSpend(base, spendResults, checkedAt) : base;

    if (localCustomCards.length > 0) {
      const merged = [...localProviders];
      localCustomCards.forEach((card, idx) => {
        mergeCustomCommandCard(merged, card, card.provider, "this-mac", card.hostLabel ?? "This Mac", "local", idx);
      });
      localProviders = merged;
    }

    localProviders = pruneEmptyDefaultProviders(localProviders).map((provider) => {
      if (provider.windows.length === 0) return provider;
      const enrichedWindows = provider.windows.map((win) => {
        if (this.spendScanner !== null && provider.status === "ok") {
          this.spendScanner.recordQuotaWindow(provider.id, win, provider.checkedAt, nowMs);
        }
        const history = this.spendScanner !== null ? this.spendScanner.quotaHistoryFor(provider.id, win.id) : [];
        return enrichWindowPace(win, history, nowMs);
      });
      return { ...provider, windows: enrichedWindows };
    });

    this.spendScanner?.flush();

    const published = this.publishLocalPeerSnapshot(localProviders, spendResults, checkedAt);

    // The deck shows only remote machines when some are connected, none is This Mac and This Mac is not asked for:
    // the local refresh then only publishes the peer snapshot (merging here made local cards come and go each tick).
    const connectedHosts = this.hosts.list().filter((host) => host.state === "connected");
    if (connectedHosts.length > 0 && !connectedHosts.some((h) => isLocalHost(h)) && prefs.includeThisMac !== true) {
      return published;
    }
    if (snapSeq < this.lastAcceptedSnapshotSeq) {
      return published;
    }
    this.lastAcceptedSnapshotSeq = snapSeq;

    // Keep cached deck snapshot and menu bar in sync with updated local host data.
    const priorRemote = (this.lastSnapshot?.providers ?? []).filter((p) => p.hostId !== "this-mac");
    const combinedProviders = [...priorRemote, ...localProviders];
    const dedupedCombined = deduplicateUsageProviders(combinedProviders);
    const visibleProviders = filterVisibleProviders(dedupedCombined, prefs);
    const nextRefresh = this.nextRefreshAt();
    const priorScan = this.lastSnapshot?.scanProgress;
    const updatedDeck: UsageDeckSnapshot = {
      checkedAt,
      ...(nextRefresh === undefined ? {} : { nextRefreshAt: nextRefresh }),
      providers: combinedProviders,
      apiValue: buildApiValueSummary(visibleProviders, prefs.enabledProviders),
      pools: buildProviderPools(visibleProviders, prefs, nowMs, providerIndexMap(dedupedCombined)),
      ...(priorScan === undefined || priorRemote.length === 0 ? {} : { scanProgress: priorScan }),
      ...(this.lastDiscoveredProfiles.length > 0 ? { discoveredProfiles: this.lastDiscoveredProfiles } : {}),
    };
    this.lastSnapshot = updatedDeck;
    this.writePersistedSnapshot(updatedDeck);
    this.onDeckUpdated?.(updatedDeck);
    this.refreshListener?.(updatedDeck);

    return published;
  }

  private publishLocalPeerSnapshot(
    allProviders: readonly UsageProviderSnapshot[],
    spendResults: readonly ProviderSpendTotals[],
    checkedAt: string,
    scanProgress?: UsageScanProgress,
  ): UsagePeerHostSnapshotV1 {
    this.mirrorLocalConfig(this.prefs());
    const sanitized = this.hostSnapshot("this-mac", this.peerHostLabel, allProviders, spendResults, checkedAt, scanProgress);
    this.latestPeerSnapshot = sanitized;
    this.peerPublisher?.publish(sanitized);
    return sanitized;
  }

  private mirrorLocalConfig(prefs: UsageDeckPrefs): void {
    if (!this.mirrorHome) return;
    try {
      writeUsageHostConfig(this.mirrorHome, prefs, this.now());
      this.mirrorFailures.delete("this-mac");
    } catch {
      this.logMirrorFailure("this-mac");
    }
  }

  private logMirrorFailure(id: string): void {
    if (!this.mirrorFailures.has(id)) this.log("Could not write a private Usage mirror.");
    this.mirrorFailures.add(id);
  }

  private captureProvenance(host: HostView, backend?: HerdrHostBackend | null): HostProvenance {
    return {
      hostId: host.id,
      kind: host.kind,
      address: host.address,
      connection: host.connection ?? 0,
      backend: backend !== undefined ? backend : this.hosts.backend(host.id),
    };
  }

  private isProvenanceActive(prov: HostProvenance): boolean {
    const live = this.hosts.list().find((h) => h.id === prov.hostId);
    if (!live || live.state !== "connected") return false;
    if (live.kind !== prov.kind || live.address !== prov.address || (live.connection ?? 0) !== prov.connection) return false;
    const b1 = this.hosts.backend(prov.hostId);
    const b2 = this.hosts.backend(prov.hostId);
    if (b1 === null) return false;
    if (b1 === b2 && prov.backend !== null && b1 !== prov.backend) return false;
    return true;
  }

  private pruneStaleHostCaches(): void {
    const liveById = new Map<string, HostView>();
    for (const h of this.hosts.list()) {
      if (h.state === "connected") liveById.set(h.id, h);
    }
    for (const [hostId, entry] of this.hostCache.entries()) {
      const live = liveById.get(hostId);
      if (!live || entry.provenance === undefined || !this.isProvenanceActive(entry.provenance)) {
        this.hostCache.delete(hostId);
      }
    }
    for (const [hostId, obs] of this.hostObservations.entries()) {
      const live = liveById.get(hostId);
      if (!live || hostProvenanceKey(live) !== obs.provenanceKey) {
        this.hostObservations.delete(hostId);
      }
    }
  }

  private resolveMirrorObservation(
    cards: readonly UsageProviderSnapshot[],
    hostId: string,
    checkedAt: string,
    peerWrittenAt: string | undefined,
    observations: HostProbeDirectObservations,
  ): { readonly writtenAt: string; readonly writtenAtMs: number } | undefined {
    const own = cards.filter((p) => p.hostId === hostId && p.sourceKind !== "feed");
    const usable = own.filter(isUsableUsageCard);
    if (usable.length === 0) return undefined;

    if (!observations.hasDirectNonStaleQuota && !observations.hasDirectSpend) {
      // Only peer-host fallback data or stale/unavailable reads survived:
      // never forge a fresh writtenAt or bounce unmodified peer data back over the remote snapshot.
      return undefined;
    }

    if (!observations.hasDirectNonStaleQuota && observations.peerQuotaObservationTimesMs.length > 0) {
      // Direct spend succeeded, but quota windows came solely from older peer fallback cards:
      // keep the older quota observation timestamp so iOS does not skip direct quota probing.
      const times = [...observations.peerQuotaObservationTimesMs].filter(Number.isFinite);
      const peerMs = peerWrittenAt !== undefined ? Date.parse(peerWrittenAt) : NaN;
      if (Number.isFinite(peerMs)) times.push(peerMs);
      if (times.length > 0) {
        const oldestMs = Math.min(...times);
        return { writtenAt: new Date(oldestMs).toISOString(), writtenAtMs: oldestMs };
      }
    }

    const checkedMs = Date.parse(checkedAt);
    if (!Number.isFinite(checkedMs)) return undefined;
    return { writtenAt: checkedAt, writtenAtMs: checkedMs };
  }

  private queueRemoteMirror(
    host: HostView,
    provenance: HostProvenance,
    readGen: number | null,
    prefs: UsageDeckPrefs,
    cards: readonly UsageProviderSnapshot[],
    checkedAt?: string,
    partial?: UsageScanProgress,
  ): void {
    if (!this.mirrorHome || host.kind !== "ssh" || isLocalHost(host)) return;
    const now = this.now();
    const provKey = hostProvenanceKey(host);
    // Serialize per host so a slower previous write cannot overwrite a newer one.
    const write = (this.mirrorWrites.get(host.id) ?? Promise.resolve()).then(async () => {
      if (!this.isProvenanceActive(provenance)) return;
      const runner = this.hosts.backend(host.id)?.commands?.();
      if (!runner) return;
      const own = cards.filter((p) => p.hostId === host.id && p.sourceKind !== "feed");
      let snapshot: UsagePeerHostSnapshotV1 | undefined;
      if (readGen !== null && checkedAt !== undefined && own.some(isUsableUsageCard)) {
        const obs = this.hostObservations.get(host.id);
        const superseded = obs !== undefined && obs.provenanceKey === provKey && readGen < obs.acceptedGen;
        const writtenAtMs = Date.parse(checkedAt);
        const olderThanAccepted =
          obs !== undefined &&
          obs.provenanceKey === provKey &&
          obs.acceptedObservedAtMs !== undefined &&
          Number.isFinite(writtenAtMs) &&
          writtenAtMs < obs.acceptedObservedAtMs;
        if (!superseded && !olderThanAccepted) {
          snapshot = this.hostSnapshot(host.id, host.name, own, [], checkedAt, partial);
        }
      }
      await mirrorRemoteUsage(runner, host.id, prefs, now, snapshot);
      this.mirrorFailures.delete(host.id);
    }).catch(() => this.logMirrorFailure(host.id)).finally(() => {
      if (this.mirrorWrites.get(host.id) === write) this.mirrorWrites.delete(host.id);
    });
    this.mirrorWrites.set(host.id, write);
  }

  private hostSnapshot(
    hostId: string, hostLabel: string, allProviders: readonly UsageProviderSnapshot[],
    spendResults: readonly ProviderSpendTotals[], checkedAt: string, scanProgress?: UsageScanProgress,
  ): UsagePeerHostSnapshotV1 {
    const localProviders = allProviders.filter((p) => p.hostId === hostId);
    let bucketBudget = 256 * 1024;
    const profiles: ParsedRemoteSpendProfile[] =
      spendResults.length > 0
        ? spendResults.map((s) => {
            const reported = s.spendData?.reported;
            const base: ParsedRemoteSpendProfile = {
              provider: s.provider,
              profileKey: s.profileKey,
              profileLabel: s.profileLabel,
              todayUsd: s.todayUsd,
              yesterdayUsd: s.yesterdayUsd,
              thirtyDaysUsd: s.thirtyDaysUsd,
              tokens30d: s.tokens30d,
              ...(s.cacheSavingsUsd > 0 ? { cacheSavingsUsd: s.cacheSavingsUsd } : {}),
              daily: s.daily,
              ...(s.todayKey ? { todayKey: s.todayKey } : {}),
              ...(reported && reported.length > 0 && reported.length <= 30 ? { reported } : {}),
            };
            const buckets = s.spendData?.tokenBuckets;
            if (buckets && buckets.length > 0 && buckets.length <= 2000 && s.todayKey) {
              const size = Buffer.byteLength(JSON.stringify(buckets));
              if (size <= bucketBudget) {
                bucketBudget -= size;
                return { ...base, tokenBuckets: buckets };
              }
            }
            return base;
          })
        : localProviders
            .filter(
              (p) =>
                (p.todayUsd ?? 0) > 0 ||
                (p.yesterdayUsd ?? 0) > 0 ||
                (p.thirtyDaysUsd ?? 0) > 0 ||
                (p.tokens30d ?? 0) > 0,
            )
            .map((p) => ({
              provider: p.provider,
              profileKey: p.profileKey ?? "default",
              profileLabel: p.label,
              todayUsd: p.todayUsd ?? 0,
              yesterdayUsd: p.yesterdayUsd ?? 0,
              thirtyDaysUsd: p.thirtyDaysUsd ?? 0,
              tokens30d: p.tokens30d ?? 0,
              ...(p.cacheSavingsUsd !== undefined && p.cacheSavingsUsd > 0 ? { cacheSavingsUsd: p.cacheSavingsUsd } : {}),
              daily: p.dailyTrend ?? [],
              ...p.remoteSpendData,
            }));

    const apiValue = buildApiValueSummary(localProviders);
    const hostSpend: UsageSpendResult = {
      profiles,
      total30dUsd: apiValue.total30dUsd,
      todayUsd: apiValue.todayUsd,
      yesterdayUsd: apiValue.yesterdayUsd,
      totalTokens30d: apiValue.totalTokens30d,
      ...(apiValue.cacheSavingsUsd === undefined ? {} : { cacheSavingsUsd: apiValue.cacheSavingsUsd }),
      ...(apiValue.dailyTrend.length > 0 ? { dailyTrend: apiValue.dailyTrend } : {}),
      ...(scanProgress === undefined ? {} : { partial: scanProgress }),
    };

    const providerErrors: Partial<Record<UsageProviderKind, string>> = {};
    for (const p of localProviders) {
      if (p.status === "error" && p.message !== undefined && p.message.trim() !== "") {
        providerErrors[p.provider] = p.message;
      }
    }

    const payload: UsagePeerHostSnapshotV1 = {
      schemaVersion: 1,
      writtenAt: checkedAt,
      hostLabel,
      providers: localProviders,
      hostSpend,
      ...(Object.keys(providerErrors).length > 0 ? { providerErrors } : {}),
    };

    return sanitizePeerHostSnapshot(payload);
  }

  private async readLocalCustomCommands(
    checkedAt: string,
    prefs: UsageDeckPrefs,
  ): Promise<readonly UsageProviderSnapshot[]> {
    const matchesLocal = (hostId?: string): boolean =>
      hostId === undefined || hostId === "" || hostId === "*" || hostId === "this-mac";
    const localCommands = prefs.customQuotaCommands.filter(
      (c) => matchesLocal(c.hostId) && isSafeCustomCommand(c.command),
    );
    if (localCommands.length === 0) return [];

    const out: UsageProviderSnapshot[] = [];
    for (const cmd of localCommands) {
      const res = await this.localCustomCommandRunner(cmd.command, 6_000).catch(() => ({ exitCode: 1, output: "" }));
      if (res.output.trim() === "") {
        if (res.exitCode !== 0) {
          out.push({
            id: `this-mac:cmd:${cmd.id}`,
            provider: cmd.provider ?? "custom",
            label: cmd.label,
            hostId: "this-mac",
            hostLabel: "This Mac",
            checkedAt,
            status: "error",
            message: `Command exited with status ${res.exitCode}.`,
            windows: [],
            sourceKind: "custom-cmd",
          });
        }
        continue;
      }
      try {
        const parsed = parseUsageFeedJson(res.output, checkedAt, cmd.provider);
        parsed.forEach((item, idx) => {
          const resolvedProvider = item.provider === "custom" && cmd.provider !== undefined ? cmd.provider : item.provider;
          if (prefs.enabledProviders[resolvedProvider] === false) return;
          out.push({
            ...item,
            id: `this-mac:cmd:${cmd.id}:${idx}`,
            provider: resolvedProvider,
            hostId: "this-mac",
            hostLabel: "This Mac",
            sourceKind: "custom-cmd",
          });
        });
      } catch (error: unknown) {
        out.push({
          id: `this-mac:cmd:${cmd.id}`,
          provider: cmd.provider ?? "custom",
          label: cmd.label,
          hostId: "this-mac",
          hostLabel: "This Mac",
          checkedAt,
          status: "error",
          message: describeError(error, this.redact),
          windows: [],
          sourceKind: "custom-cmd",
        });
      }
    }
    return out;
  }

  private attachLocalSpend(
    providers: readonly UsageProviderSnapshot[],
    spendTotals: readonly ProviderSpendTotals[],
    checkedAt: string,
  ): UsageProviderSnapshot[] {
    const out = [...providers];
    for (const spend of spendTotals) {
      if (spend.todayUsd <= 0 && spend.yesterdayUsd <= 0 && spend.thirtyDaysUsd <= 0 && spend.tokens30d <= 0) continue;

      // Match ONLY `this-mac` cards so local MacBook spend NEVER attaches to remote SSH host cards!
      const matchIdx = out.findIndex((p) => {
        if (p.hostId !== "this-mac") return false;
        if (p.provider !== spend.provider) return false;
        if (spend.profileKey !== "default") {
          return p.profileKey === spend.profileKey || p.id.endsWith(`:${spend.profileKey}`);
        }
        return (p.profileKey === undefined || p.profileKey === "default") && p.thirtyDaysUsd === undefined && p.todayUsd === undefined;
      });

      if (matchIdx >= 0) {
        const existing = out[matchIdx]!;
        out[matchIdx] = {
          ...existing,
          localSpendKey: spend.profileKey,
          todayUsd: spend.todayUsd,
          yesterdayUsd: spend.yesterdayUsd,
          thirtyDaysUsd: spend.thirtyDaysUsd,
          tokens30d: spend.tokens30d,
          ...(spend.cacheSavingsUsd > 0 ? { cacheSavingsUsd: spend.cacheSavingsUsd } : {}),
          ...(spend.daily.length > 0 ? { dailyTrend: spend.daily } : {}),
        };
      } else {
        const id =
          spend.profileKey === "default"
            ? `this-mac:${spend.provider}:spend`
            : `this-mac:${spend.provider}:${spend.profileKey}`;
        out.push({
          id,
          provider: spend.provider,
          label: spend.profileLabel || providerDisplayName(spend.provider),
          hostId: "this-mac",
          hostLabel: "This Mac",
          profileKey: spend.profileKey,
          checkedAt,
          dataUpdatedAt: checkedAt,
          status: "ok",
          windows: [],
          localSpendKey: spend.profileKey,
          todayUsd: spend.todayUsd,
          yesterdayUsd: spend.yesterdayUsd,
          thirtyDaysUsd: spend.thirtyDaysUsd,
          tokens30d: spend.tokens30d,
          ...(spend.cacheSavingsUsd > 0 ? { cacheSavingsUsd: spend.cacheSavingsUsd } : {}),
          ...(spend.daily.length > 0 ? { dailyTrend: spend.daily } : {}),
          sourceKind: "local-spend",
        });
      }
    }
    return out;
  }

  private async readClaudeHeadlessProfiles(
    force: boolean,
    nowMs: number,
    checkedAt: string,
    prefs: UsageDeckPrefs,
    ttlMs: number,
  ): Promise<{ readonly providers: readonly UsageProviderSnapshot[]; readonly cacheUpdate?: CacheEntry }> {
    if (this.claudeProber === null || !prefs.enabledProviders.claude || prefs.claudeHeadlessProbe !== true) {
      return { providers: [] };
    }
    const matchesLocal = (hostId?: string): boolean => hostId === undefined || hostId === "" || hostId === "*" || hostId === "this-mac";
    const extraClaude: readonly UsageExtraProfile[] = prefs.extraProfiles.filter(
      (p) => p.provider === "claude" && matchesLocal(p.hostId) && isSafeProfileDir(p.configDir),
    );
    const scannedClaude = prefs.profileScanDirs
      .filter((d) => d.provider === "claude" && matchesLocal(d.hostId))
      .flatMap((d) => discoverScanSubdirs(d.parentDir, d.id, this.homeDir));

    const cacheKey = `claude:${extraClaude.map((p) => `${p.id}=${p.configDir}`).join(",")}:${scannedClaude.map((s) => `${s.profileKey}=${s.dir}`).join(",")}`;
    if (!force && this.claudeCache !== null && this.claudeCache.key === cacheKey && nowMs - this.claudeCache.fetchedAtMs < ttlMs) {
      return { providers: this.claudeCache.providers };
    }

    const targets: { readonly id: string; readonly profileKey: string; readonly label: string; readonly configDir?: string }[] = [
      { id: "this-mac:claude", profileKey: "default", label: "Claude" },
      ...extraClaude.map((p) => ({ id: `this-mac:claude:${p.id}`, profileKey: p.id, label: p.label, configDir: p.configDir })),
      ...scannedClaude.map((s) => ({
        id: `this-mac:claude:${s.profileKey}`,
        profileKey: s.profileKey,
        label: s.profileLabel ?? s.profileKey,
        configDir: s.dir,
      })),
    ];

    const results = await Promise.all(
      targets.map(async (target): Promise<UsageProviderSnapshot | null> => {
        try {
          const raw = await withDeadline(
            this.probeTimeoutMs,
            (signal) => this.claudeProber!.probe({ configDir: target.configDir, timeoutMs: this.probeTimeoutMs, signal }),
            () => new Error(`Claude CLI usage timed out after ${Math.round(this.probeTimeoutMs / 1_000)}s.`),
          );
          return parseClaudeHeadlessUsage(raw, {
            id: target.id,
            label: target.label,
            hostId: "this-mac",
            hostLabel: "This Mac",
            profileKey: target.profileKey,
            checkedAt,
          });
        } catch (error: unknown) {
          return {
            id: target.id,
            provider: "claude",
            label: target.label,
            hostId: "this-mac",
            hostLabel: "This Mac",
            profileKey: target.profileKey,
            checkedAt,
            status: "unavailable",
            message: describeError(error, this.redact),
            windows: [],
            sourceKind: "claude-headless",
          };
        }
      }),
    );

    const providers = results.filter((item): item is UsageProviderSnapshot => item !== null);
    return { providers, cacheUpdate: { fetchedAtMs: nowMs, key: cacheKey, providers } };
  }

  private async readLocalCodexLiveProfiles(
    force: boolean,
    nowMs: number,
    checkedAt: string,
    prefs: UsageDeckPrefs,
    ttlMs: number,
  ): Promise<{ readonly providers: readonly UsageProviderSnapshot[]; readonly cacheUpdate?: CacheEntry }> {
    if (this.codexLiveProber === null || !prefs.enabledProviders.codex) return { providers: [] };
    const matchesLocal = (hostId?: string): boolean => hostId === undefined || hostId === "" || hostId === "*" || hostId === "this-mac";
    const extraCodex = prefs.extraProfiles.filter(
      (p) => p.provider === "codex" && matchesLocal(p.hostId) && isSafeProfileDir(p.configDir),
    );
    const scannedCodex = prefs.profileScanDirs
      .filter((d) => d.provider === "codex" && matchesLocal(d.hostId))
      .flatMap((d) => discoverScanSubdirs(d.parentDir, d.id, this.homeDir));

    const cacheKey = `codex-live:${extraCodex.map((p) => `${p.id}=${p.configDir}`).join(",")}:${scannedCodex.map((s) => `${s.profileKey}=${s.dir}`).join(",")}`;
    if (!force && this.codexLiveCache !== null && this.codexLiveCache.key === cacheKey && nowMs - this.codexLiveCache.fetchedAtMs < ttlMs) {
      return { providers: this.codexLiveCache.providers };
    }

    const targets: { readonly id: string; readonly profileKey: string; readonly label: string; readonly configDir?: string }[] = [
      { id: "this-mac:codex", profileKey: "default", label: "Codex" },
      ...extraCodex.map((p) => ({ id: `this-mac:codex:${p.id}`, profileKey: p.id, label: p.label, configDir: p.configDir })),
      ...scannedCodex.map((s) => ({
        id: `this-mac:codex:${s.profileKey}`,
        profileKey: s.profileKey,
        label: s.profileLabel ?? s.profileKey,
        configDir: s.dir,
      })),
    ];

    const perProfileTimeoutMs = Math.min(this.probeTimeoutMs, 6_000);
    const results = await Promise.all(
      targets.map(async (target): Promise<UsageProviderSnapshot | null> => {
        try {
          const raw = await withDeadline(
            perProfileTimeoutMs,
            (signal) => this.codexLiveProber!.probe({ configDir: target.configDir, timeoutMs: perProfileTimeoutMs, signal }),
            () => new Error("Codex live usage probe timed out."),
          );
          return parseCodexAppServerRateLimits(raw, {
            id: target.id,
            label: target.label,
            hostId: "this-mac",
            hostLabel: "This Mac",
            profileKey: target.profileKey,
            checkedAt,
          });
        } catch {
          return null;
        }
      }),
    );

    const providers = results.filter((item): item is UsageProviderSnapshot => item !== null);
    return { providers, cacheUpdate: { fetchedAtMs: nowMs, key: cacheKey, providers } };
  }

  private async readExtraCodexProfiles(
    nowMs: number,
    checkedAt: string,
    prefs: UsageDeckPrefs,
    includeDefault = false,
  ): Promise<readonly UsageProviderSnapshot[]> {
    if (this.codexExtraReader === null || !prefs.enabledProviders.codex) return [];
    const matchesLocal = (hostId?: string): boolean => hostId === undefined || hostId === "" || hostId === "*" || hostId === "this-mac";
    const extraCodex = prefs.extraProfiles.filter(
      (p) => p.provider === "codex" && matchesLocal(p.hostId) && isSafeProfileDir(p.configDir),
    );
    const scannedCodex = prefs.profileScanDirs
      .filter((d) => d.provider === "codex" && matchesLocal(d.hostId))
      .flatMap((d) => discoverScanSubdirs(d.parentDir, d.id, this.homeDir));

    const targets: { readonly id: string; readonly profileKey: string; readonly label: string; readonly configDir: string }[] = [
      ...(includeDefault ? [{ id: "this-mac:codex", profileKey: "default", label: "Codex", configDir: path.join(this.homeDir, ".codex") }] : []),
      ...extraCodex.map((p) => ({ id: `this-mac:codex:${p.id}`, profileKey: p.id, label: p.label, configDir: p.configDir })),
      ...scannedCodex.map((s) => ({
        id: `this-mac:codex:${s.profileKey}`,
        profileKey: s.profileKey,
        label: s.profileLabel ?? s.profileKey,
        configDir: s.dir,
      })),
    ];
    if (targets.length === 0) return [];

    const results = await Promise.all(
      targets.map(async (target): Promise<UsageProviderSnapshot | null> => {
        try {
          const read = await this.codexExtraReader!.readLatestTail(target.configDir);
          if (read === null) return null;
          const jsonl = typeof read === "string" ? read : read.jsonl;
          const mtimeMs = typeof read === "string" ? undefined : read.mtimeMs;
          const snap = parseCodexRateLimitsJsonl(jsonl, {
            hostId: "this-mac",
            hostLabel: "This Mac",
            checkedAt,
          });
          if (snap === null) return null;
          const dataUpdatedAt = snap.dataUpdatedAt ?? (mtimeMs !== undefined ? new Date(mtimeMs).toISOString() : snap.checkedAt);
          const dataMs = Date.parse(dataUpdatedAt);
          const stale =
            snap.stale === true ||
            (Number.isFinite(dataMs) && nowMs - dataMs > usageStaleThresholdMs) ||
            (mtimeMs !== undefined && nowMs - mtimeMs > usageStaleThresholdMs);
          return {
            ...snap,
            id: target.id,
            label: target.label,
            profileKey: target.profileKey,
            dataUpdatedAt,
            ...(stale ? { stale: true } : {}),
            sourceKind: "transcript",
          };
        } catch {
          return null;
        }
      }),
    );

    return results.filter((item): item is UsageProviderSnapshot => item !== null);
  }

  private async readLocalAgyProfiles(checkedAt: string, prefs: UsageDeckPrefs): Promise<readonly UsageProviderSnapshot[]> {
    if (this.agyProber === null || !prefs.enabledProviders.agy) return [];
    const matchesLocal = (hostId?: string): boolean => hostId === undefined || hostId === "" || hostId === "*" || hostId === "this-mac";
    const extraAgy = prefs.extraProfiles.filter(
      (p) => p.provider === "agy" && matchesLocal(p.hostId) && isSafeProfileDir(p.configDir),
    );
    const scannedAgy = prefs.profileScanDirs
      .filter((d) => d.provider === "agy" && matchesLocal(d.hostId))
      .flatMap((d) => discoverScanSubdirs(d.parentDir, d.id, this.homeDir));

    const targets: { readonly id: string; readonly profileKey: string; readonly label: string; readonly configDir?: string }[] = [
      { id: "this-mac:agy", profileKey: "default", label: "Antigravity (agy)" },
      ...extraAgy.map((p) => ({ id: `this-mac:agy:${p.id}`, profileKey: p.id, label: p.label, configDir: p.configDir })),
      ...scannedAgy.map((s) => ({
        id: `this-mac:agy:${s.profileKey}`,
        profileKey: s.profileKey,
        label: s.profileLabel ?? s.profileKey,
        configDir: s.dir,
      })),
    ];

    const results = await Promise.all(
      targets.map(async (target): Promise<UsageProviderSnapshot | null> => {
        try {
          const res = await withDeadline(
            this.probeTimeoutMs,
            (signal) => this.agyProber!.probe({ configDir: target.configDir, timeoutMs: this.probeTimeoutMs, signal }),
            () => new Error(`Antigravity usage probe timed out after ${Math.round(this.probeTimeoutMs / 1_000)}s.`),
          );
          if (res.output.trim() === "") return null;
          const ctx = { hostId: "this-mac", hostLabel: "This Mac", checkedAt };
          const snap = parseAgyUsageOutput(res.output, ctx);
          return {
            ...snap,
            id: target.id,
            label: target.label,
            profileKey: target.profileKey,
            dataUpdatedAt: checkedAt,
            sourceKind: "cli",
          };
        } catch {
          return null;
        }
      }),
    );

    return results.filter((item): item is UsageProviderSnapshot => item !== null);
  }

  private async readHost(
    host: HostView,
    force: boolean,
    nowMs: number,
    checkedAt: string,
    prefs: UsageDeckPrefs,
    ttlMs: number,
    discoverProfiles = false,
  ): Promise<{
    readonly providers: readonly UsageProviderSnapshot[];
    readonly scanProgress?: UsageScanProgress;
    readonly discoveredProfiles?: readonly UsageDiscoveredProfile[];
  }> {
    const provKey = hostProvenanceKey(host);
    const cacheKey = JSON.stringify({
      id: host.id,
      address: host.address,
      conn: host.connection ?? 0,
      enabled: prefs.enabledProviders,
      claudeProbe: prefs.claudeHeadlessProbe,
      extraProfiles: prefs.extraProfiles.filter((p) => !p.hostId || p.hostId === host.id),
      profileScanDirs: prefs.profileScanDirs.filter((d) => !d.hostId || d.hostId === host.id),
      customQuotaCommands: prefs.customQuotaCommands.filter((c) => !c.hostId || c.hostId === host.id),
    });
    const cached = this.hostCache.get(host.id);
    if (
      !force &&
      !discoverProfiles &&
      cached !== undefined &&
      cached.scanProgress === undefined &&
      cached.key === cacheKey &&
      cached.provenanceKey === provKey &&
      cached.provenance !== undefined &&
      this.isProvenanceActive(cached.provenance) &&
      nowMs - cached.fetchedAtMs < ttlMs
    ) {
      return { providers: cached.providers };
    }

    const readGen = ++this.hostReadSeq;
    const backend = this.hosts.backend(host.id);
    const provenance = this.captureProvenance(host, backend);
    const runner: RemoteCommandRunner | null = backend?.commands?.() ?? null;
    const providers: UsageProviderSnapshot[] = [];
    const discoveredProfiles: UsageDiscoveredProfile[] = [];
    let cliVersions: Readonly<Record<string, string>> = {};
    let hasProbeCodexDefault = false;
    let scanProgress: UsageScanProgress | undefined;

    let peerWrittenAt: string | undefined;
    let hasDirectNonStaleQuota = false;
    let hasDirectSpend = false;
    const peerQuotaObservationTimesMs: number[] = [];
    const localMac = isLocalHost(host);
    const probeOptions: UsageProbeOptions = {
      hostId: host.id,
      enabledProviders: prefs.enabledProviders,
      // On This Mac when claudeProber / codexLiveProber are wired, let Node handle them directly.
      claudeHeadlessProbe: localMac && this.claudeProber !== null ? false : prefs.claudeHeadlessProbe,
      codexLiveProbe: localMac && this.codexLiveProber !== null ? false : true,
      extraProfiles: prefs.extraProfiles,
      profileScanDirs: prefs.profileScanDirs,
      customQuotaCommands: prefs.customQuotaCommands,
      // On This Mac when spendScanner is wired, use local UsageSpendScanner instead of spawning node.
      includeRemoteSpend: !(localMac && this.spendScanner !== null),
      // Peer sync is for remote SSH hosts (never self-read on This Mac).
      includePeerSnapshot: !localMac,
      forceRefresh: !localMac && force,
      discoverProfiles: discoverProfiles && !localMac,
      refreshMinutes: prefs.autoRefreshMinutes,
    };

    if (runner !== null) {
      try {
        const probeToken = this.token();
        const output = await withDeadline(
          this.probeTimeoutMs,
          (signal) => runner.run(usageProbeCommand(probeToken, probeOptions), usageProbeMaxBytes, signal),
          () => new Error(`Usage probe timed out after ${Math.round(this.probeTimeoutMs / 1_000)}s.`),
        );
        const text = new TextDecoder().decode(output.bytes);
        const parsed = parseUsageProbeOutput(text, probeToken, this.pricing);
        if (parsed === null) {
          if (prefs.enabledProviders.agy !== false) {
            providers.push({
              id: `${host.id}:agy`,
              provider: "agy",
              label: "Antigravity (agy)",
              hostId: host.id,
              hostLabel: host.name,
              profileKey: "default",
              checkedAt,
              status: "error",
              message: output.truncated ? "Usage output exceeded size limit." : "Could not read usage output from host.",
              windows: [],
              sourceKind: "cli",
            });
          }
        } else {
          cliVersions = parsed.cliVersions;
          scanProgress = parsed.remoteSpendPartial;
          if (parsed.peerSnapshot !== undefined && parsed.peerSnapshot.trim() !== "") {
            const peerParsed = parsePeerHostSnapshot(
              parsed.peerSnapshot,
              host.id,
              host.name,
              nowMs,
              prefs.autoRefreshMinutes,
              this.pricing,
            );
            if (peerParsed !== null) {
              peerWrittenAt = peerParsed.writtenAt;
              if (peerParsed.isFresh && !parsed.remoteSpend.length) {
                scanProgress ??= peerParsed.hostSpend?.partial;
              }
            }
          }
          const assembled = assembleHostProvidersFromProbeWithFacts(
            parsed,
            { hostId: host.id, hostLabel: host.name, checkedAt, nowMs },
            prefs,
            this.pricing,
          );
          hasDirectNonStaleQuota = assembled.observations.hasDirectNonStaleQuota;
          hasDirectSpend = assembled.observations.hasDirectSpend;
          peerQuotaObservationTimesMs.push(...assembled.observations.peerQuotaObservationTimesMs);
          if (parsed.discoveredProfiles !== undefined) {
            for (const item of parsed.discoveredProfiles) {
              discoveredProfiles.push({
                id: `${host.id}:${item.provider}:${item.configDir}`,
                provider: item.provider,
                label: item.label,
                configDir: item.configDir,
                hostId: host.id,
                hostLabel: host.name,
                kind: item.kind,
                ...(item.parentDir === undefined ? {} : { parentDir: item.parentDir }),
              });
            }
          }
          hasProbeCodexDefault = assembled.providers.some(
            (p) => p.provider === "codex" && (p.profileKey === "default" || p.id === `${host.id}:codex`),
          );
          providers.push(...assembled.providers);
        }
      } catch (error: unknown) {
        if (prefs.enabledProviders.agy !== false) {
          providers.push({
            id: `${host.id}:agy`,
            provider: "agy",
            label: "Antigravity (agy)",
            hostId: host.id,
            hostLabel: host.name,
            profileKey: "default",
            checkedAt,
            status: "error",
            message: describeError(error, this.redact),
            windows: [],
            sourceKind: "cli",
          });
        }
      }
    } else if (prefs.enabledProviders.agy !== false) {
      providers.push({
        id: `${host.id}:agy`,
        provider: "agy",
        label: "Antigravity (agy)",
        hostId: host.id,
        hostLabel: host.name,
        profileKey: "default",
        checkedAt,
        status: "unavailable",
        message: "Host transport does not support read-only command probes.",
        windows: [],
        sourceKind: "cli",
      });
    }

    // Legacy fallback: opportunistic Codex rate_limits from an already-active Codex pane transcript
    // if the standalone newest-mtime Codex tail probe returned nothing (e.g. older fixtures).
    if (prefs.enabledProviders.codex !== false && !hasProbeCodexDefault) {
      const codexSnapshot = await this.readCodexRateLimits(host, backend, cliVersions["codex"], checkedAt);
      if (codexSnapshot !== null) {
        const dataMs = codexSnapshot.dataUpdatedAt !== undefined ? Date.parse(codexSnapshot.dataUpdatedAt) : NaN;
        const stale = codexSnapshot.stale === true || (Number.isFinite(dataMs) && nowMs - dataMs > usageStaleThresholdMs);
        const card: UsageProviderSnapshot = {
          ...codexSnapshot,
          profileKey: "default",
          ...(stale ? { stale: true } : {}),
          sourceKind: "transcript",
        };
        providers.push(card);
        if (card.status === "ok" && card.windows.length > 0 && card.stale !== true) {
          hasDirectNonStaleQuota = true;
        }
      }
    }

    if (!this.isProvenanceActive(provenance)) {
      return {
        providers: [],
      };
    }

    const prevObs = this.hostObservations.get(host.id);
    if (prevObs !== undefined && prevObs.provenanceKey === provKey && readGen < prevObs.acceptedGen) {
      const newer = this.hostCache.get(host.id);
      return {
        providers: newer !== undefined && newer.provenanceKey === provKey ? newer.providers : providers,
        ...(newer?.scanProgress === undefined ? {} : { scanProgress: newer.scanProgress }),
      };
    }

    const mirrorObs = this.resolveMirrorObservation(providers, host.id, checkedAt, peerWrittenAt, {
      hasDirectNonStaleQuota,
      hasDirectSpend,
      peerQuotaObservationTimesMs,
    });
    const prevObservedAtMs = prevObs !== undefined && prevObs.provenanceKey === provKey ? prevObs.acceptedObservedAtMs : undefined;
    const mirrorIsOlder =
      mirrorObs !== undefined && prevObservedAtMs !== undefined && mirrorObs.writtenAtMs < prevObservedAtMs;
    const nextObservedAtMs =
      mirrorObs !== undefined && !mirrorIsOlder
        ? Math.max(prevObservedAtMs ?? -Infinity, mirrorObs.writtenAtMs)
        : prevObservedAtMs;
    this.hostObservations.set(host.id, {
      provenanceKey: provKey,
      acceptedGen: readGen,
      ...(nextObservedAtMs !== undefined && Number.isFinite(nextObservedAtMs) ? { acceptedObservedAtMs: nextObservedAtMs } : {}),
    });

    const mirrorCheckedAt = mirrorObs !== undefined && !mirrorIsOlder ? mirrorObs.writtenAt : undefined;
    if (runner && !localMac) {
      this.queueRemoteMirror(
        host,
        provenance,
        readGen,
        this.prefs(),
        mirrorCheckedAt !== undefined ? providers : [],
        mirrorCheckedAt,
        scanProgress,
      );
    }
    this.hostCache.set(host.id, {
      fetchedAtMs: nowMs,
      key: cacheKey,
      providers,
      mirrorCheckedAt,
      provenance,
      provenanceKey: provKey,
      generation: readGen,
      ...(scanProgress === undefined ? {} : { scanProgress }),
    });
    return {
      providers,
      ...(scanProgress === undefined ? {} : { scanProgress }),
      ...(discoveredProfiles.length > 0 ? { discoveredProfiles } : {}),
    };
  }

  private async readCodexRateLimits(
    host: HostView,
    backend: HerdrHostBackend | null,
    codexRawVersion: string | undefined,
    checkedAt: string,
  ): Promise<UsageProviderSnapshot | null> {
    if (backend === null || host.topology === null) return null;
    const reader = backend.transcripts();
    if (reader === null) return null;

    const codexAgents = host.topology.agents.filter(
      (agent) => agent.agent === "codex" || agent.agentSession?.agent === "codex" || agent.agentSession?.source === "herdr:codex",
    );
    if (codexAgents.length === 0) return null;

    const codexVersion = codexRawVersion !== undefined ? compactCliVersion("codex", codexRawVersion) : undefined;

    for (const agent of codexAgents.slice(0, 3)) {
      const ref = agent.agentSession !== undefined ? sessionRefFromAgentSession(agent.agentSession) : null;
      if (ref === null || ref.format !== "codex") continue;
      try {
        const snapshot = await withDeadline(
          this.probeTimeoutMs,
          async () => {
            const filePath = await reader.locate(ref);
            if (filePath === null) return null;
            const totalSize = await reader.size(filePath);
            if (totalSize <= 0) return null;
            const offset = Math.max(0, totalSize - codexTailMaxBytes);
            const length = Math.min(totalSize - offset, codexTailMaxBytes);
            const bytes = await reader.read(filePath, offset, length);
            const tailText = new TextDecoder().decode(bytes);
            return parseCodexRateLimitsJsonl(tailText, {
              hostId: host.id,
              hostLabel: host.name,
              checkedAt,
              cliVersion: codexVersion,
            });
          },
          () => new Error("Codex transcript rate-limit read timed out."),
        );
        if (snapshot !== null) return snapshot;
      } catch {
        // Skip unreadable transcript and try next Codex pane if any.
      }
    }
    return null;
  }

  private async readFeed(
    url: string,
    force: boolean,
    nowMs: number,
    checkedAt: string,
    ttlMs: number,
  ): Promise<readonly UsageProviderSnapshot[]> {
    if (!force && this.feedCache !== null && this.feedCache.key === url && nowMs - this.feedCache.fetchedAtMs < ttlMs) {
      return this.feedCache.providers;
    }

    let providers: readonly UsageProviderSnapshot[];
    try {
      const body = await this.http.fetchText(url, {
        timeoutMs: this.feedTimeoutMs,
        maxBytes: this.feedMaxBytes,
      });
      providers = parseUsageFeedJson(body, checkedAt);
    } catch (error: unknown) {
      providers = [
        {
          id: "custom-feed:error",
          provider: "custom",
          label: "Custom Quota Feed",
          hostId: "custom-feed",
          hostLabel: "Custom Feed",
          checkedAt,
          status: "error",
          message: describeError(error, this.redact),
          windows: [],
          sourceKind: "feed",
        },
      ];
    }

    this.feedCache = { fetchedAtMs: nowMs, key: url, providers };
    return providers;
  }
}
