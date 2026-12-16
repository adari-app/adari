// Read-only mosh-server detection and explicit user-initiated Homebrew installation on macOS.
// Never runs automatically: installMoshViaHomebrew is invoked only on an explicit user click via IPC.

import { execFile } from "node:child_process";
import { constants as fsConstants } from "node:fs";
import { access, stat } from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import { stripVTControlCharacters } from "node:util";

import type { MoshStatus } from "../shared/ipc-contract";
import { normalizePairingHost } from "../shared/qr-pairing";

export const MOSH_INSTALL_TIMEOUT_MS = 180_000;
const MOSH_VERSION_TIMEOUT_MS = 5_000;
const MAX_EXEC_BUFFER_BYTES = 4 * 1024 * 1024;

export interface MoshCommandResult {
  readonly stdout: string;
  readonly stderr: string;
  readonly exitCode: number;
  readonly timedOut?: boolean;
  readonly maxBufferExceeded?: boolean;
}

export type MoshCommandRunner = (
  file: string,
  args: readonly string[],
  options: { readonly timeoutMs: number; readonly env: NodeJS.ProcessEnv },
) => Promise<MoshCommandResult>;

export type ExecutableChecker = (candidatePath: string) => Promise<boolean>;

export interface MoshInstallOptions {
  readonly platform?: NodeJS.Platform;
  readonly homeDir?: string;
  readonly env?: NodeJS.ProcessEnv;
  readonly isExecutable?: ExecutableChecker;
  readonly runner?: MoshCommandRunner;
  readonly installTimeoutMs?: number;
  readonly localAddresses?: () => readonly string[];
}

export interface MoshInstallService {
  detectMoshStatus(): Promise<MoshStatus>;
  installMoshViaHomebrew(): Promise<MoshStatus>;
}

function isLinkLocalAddress(ip: string): boolean {
  return ip.startsWith("169.254.") || /^fe[89ab][0-9a-f]:/i.test(ip);
}

/**
 * Collects phone-reachable local addresses and hostnames positively belonging to This Mac
 * (non-internal, non-link-local IPv4/IPv6 interface addresses plus the local hostname).
 */
export function collectLocalPairingAddresses(options?: {
  readonly hostname?: string;
  readonly interfaces?: NodeJS.Dict<os.NetworkInterfaceInfo[]>;
}): readonly string[] {
  const found = new Set<string>();
  const interfaces = options?.interfaces ?? os.networkInterfaces();
  for (const entries of Object.values(interfaces)) {
    if (!entries) continue;
    for (const entry of entries) {
      if (entry.internal) continue;
      const bare = entry.address.split("%")[0]?.trim() ?? "";
      if (!bare || isLinkLocalAddress(bare)) continue;
      const normalized = normalizePairingHost(bare);
      if (normalized !== null) found.add(normalized);
    }
  }

  const rawHost = (options?.hostname ?? os.hostname()).trim().replace(/\.$/, "");
  const normalizedHost = normalizePairingHost(rawHost);
  if (normalizedHost !== null) {
    found.add(normalizedHost);
    if (!normalizedHost.includes(".")) {
      const mdns = normalizePairingHost(`${normalizedHost}.local`);
      if (mdns !== null) found.add(mdns);
    }
  }

  return [...found].sort();
}

/** Standard macOS search directories in priority order. */
export function moshSearchDirectories(homeDir: string = os.homedir()): readonly string[] {
  const dirs = ["/opt/homebrew/bin", "/usr/local/bin"];
  const trimmedHome = homeDir.trim();
  if (trimmedHome !== "") {
    dirs.push(path.join(trimmedHome, ".local", "bin"));
  }
  dirs.push("/usr/bin", "/bin");
  return dirs;
}

/** Parses a concise version string from `mosh-server --version` output. */
export function parseMoshServerVersion(stdout: string, stderr = ""): string | null {
  const combined = `${stdout}\n${stderr}`;
  const firstLine = combined
    .split(/\r?\n/)
    .map((line) => line.trim())
    .find((line) => line.length > 0);
  if (firstLine === undefined) return null;

  const moshMatch = /mosh(?:-server)?\s*\(?\s*(?:mosh\s+)?v?(\d+\.\d+(?:\.\d+)*(?:[+-][0-9A-Za-z.-]+)?)/i.exec(firstLine);
  if (moshMatch?.[1] !== undefined) return moshMatch[1];

  const genericMatch = /\b(\d+\.\d+(?:\.\d+)*)\b/.exec(firstLine);
  if (genericMatch?.[1] !== undefined) return genericMatch[1];

  return null;
}

async function defaultIsExecutable(candidatePath: string): Promise<boolean> {
  try {
    await access(candidatePath, fsConstants.X_OK);
    const info = await stat(candidatePath);
    return info.isFile();
  } catch {
    return false;
  }
}

export function classifyExecFileError(
  error: NodeJS.ErrnoException & { readonly killed?: boolean; readonly signal?: string | null },
  stdout: string,
  stderr: string,
): MoshCommandResult {
  const rawCode: unknown = error.code;
  const maxBufferExceeded = rawCode === "ERR_CHILD_PROCESS_STDIO_MAXBUFFER";
  const timedOut =
    !maxBufferExceeded && (rawCode === "ETIMEDOUT" || (error.killed === true && error.signal === "SIGKILL"));
  const exitCode = typeof rawCode === "number" && rawCode !== 0 ? rawCode : 1;
  const fallbackStderr = stderr.trim() !== "" ? stderr : error.message;
  return {
    stdout,
    stderr: fallbackStderr,
    exitCode,
    timedOut,
    maxBufferExceeded,
  };
}

const defaultRunner: MoshCommandRunner = (file, args, options) =>
  new Promise((resolve) => {
    execFile(
      file,
      [...args],
      {
        timeout: options.timeoutMs,
        killSignal: "SIGKILL",
        maxBuffer: MAX_EXEC_BUFFER_BYTES,
        encoding: "utf8",
        env: options.env,
      },
      (error, stdout, stderr) => {
        if (error === null) {
          resolve({
            stdout: String(stdout ?? ""),
            stderr: String(stderr ?? ""),
            exitCode: 0,
            timedOut: false,
            maxBufferExceeded: false,
          });
          return;
        }
        resolve(
          classifyExecFileError(
            error as NodeJS.ErrnoException & { readonly killed?: boolean; readonly signal?: string | null },
            String(stdout ?? ""),
            String(stderr ?? ""),
          ),
        );
      },
    );
  });

export function sanitizeErrorSummary(raw: string): string {
  // Strip VT escape sequences with Node's built-in stripper, then remove 8-bit CSI (U+009B)
  // and any remaining C0/DEL/C1 control characters before truncating to a compact single line.
  const vtStripped = stripVTControlCharacters(raw);
  let cleaned = "";
  let i = 0;
  while (i < vtStripped.length) {
    const code = vtStripped.charCodeAt(i);
    if (code === 0x9b) {
      let j = i + 1;
      while (j < vtStripped.length && vtStripped.charCodeAt(j) >= 0x20 && vtStripped.charCodeAt(j) <= 0x3f) {
        j += 1;
      }
      if (j < vtStripped.length && vtStripped.charCodeAt(j) >= 0x40 && vtStripped.charCodeAt(j) <= 0x7e) {
        i = j + 1;
        continue;
      }
      i += 1;
      continue;
    }
    if (code === 0x0a || code === 0x0d || code === 0x2028 || code === 0x2029) {
      cleaned += "\n";
    } else if (code < 0x20 || (code >= 0x7f && code <= 0x9f)) {
      // Drop remaining C0, DEL, and C1 control characters.
    } else {
      cleaned += vtStripped[i]!;
    }
    i += 1;
  }
  const lines = cleaned
    .split(/\n+/)
    .map((line) => line.replace(/\s+/g, " ").trim())
    .filter((line) => line.length > 0);
  const errorLine =
    [...lines].reverse().find((line) => /^error:/i.test(line)) ??
    lines[lines.length - 1] ??
    "Homebrew failed to install mosh.";
  return errorLine.length > 200 ? `${errorLine.slice(0, 197)}...` : errorLine;
}

function buildSearchEnv(baseEnv: NodeJS.ProcessEnv, dirs: readonly string[]): NodeJS.ProcessEnv {
  const existing = (baseEnv["PATH"] ?? "")
    .split(":")
    .map((entry) => entry.trim())
    .filter((entry) => entry.length > 0);
  const merged: string[] = [];
  for (const dir of [...dirs, ...existing]) {
    if (!merged.includes(dir)) merged.push(dir);
  }
  return { ...baseEnv, PATH: merged.join(":") };
}

async function findExecutable(
  binaryName: string,
  dirs: readonly string[],
  isExecutable: ExecutableChecker,
): Promise<string | null> {
  for (const dir of dirs) {
    const candidate = path.posix.join(dir, binaryName);
    if (await isExecutable(candidate)) {
      return candidate;
    }
  }
  return null;
}

export function createMoshInstallService(options: MoshInstallOptions = {}): MoshInstallService {
  const platform = options.platform ?? process.platform;
  const homeDir = options.homeDir ?? os.homedir();
  const baseEnv = options.env ?? process.env;
  const isExecutable = options.isExecutable ?? defaultIsExecutable;
  const runner = options.runner ?? defaultRunner;
  const installTimeoutMs = options.installTimeoutMs ?? MOSH_INSTALL_TIMEOUT_MS;
  const localAddressesProvider = options.localAddresses;
  const dirs = moshSearchDirectories(homeDir);
  const env = buildSearchEnv(baseEnv, dirs);

  let installInProgress = false;
  let lastError: string | null = null;
  let inFlight: Promise<MoshStatus> | null = null;

  function statusWithLocal(base: Omit<MoshStatus, "localAddresses">): MoshStatus {
    if (localAddressesProvider === undefined) return base;
    return { ...base, localAddresses: localAddressesProvider() };
  }

  async function probe(): Promise<{
    readonly installed: boolean;
    readonly moshPath: string | null;
    readonly version: string | null;
    readonly brewPath: string | null;
    readonly probeError: string | null;
  }> {
    const [moshPath, brewPath] = await Promise.all([
      findExecutable("mosh-server", dirs, isExecutable),
      findExecutable("brew", dirs, isExecutable),
    ]);

    if (moshPath === null) {
      return { installed: false, moshPath: null, version: null, brewPath, probeError: null };
    }

    try {
      const result = await runner(moshPath, ["--version"], { timeoutMs: MOSH_VERSION_TIMEOUT_MS, env });
      if (result.timedOut === true) {
        return {
          installed: false,
          moshPath,
          version: null,
          brewPath,
          probeError: `mosh-server at ${moshPath} timed out while checking its version. Reinstall Mosh to repair it.`,
        };
      }
      if (result.maxBufferExceeded === true) {
        return {
          installed: false,
          moshPath,
          version: null,
          brewPath,
          probeError: `mosh-server at ${moshPath} produced unexpected output while checking its version. Reinstall Mosh to repair it.`,
        };
      }
      if (result.exitCode !== 0) {
        const detail = sanitizeErrorSummary(result.stderr || result.stdout || `exited with code ${result.exitCode}`);
        return {
          installed: false,
          moshPath,
          version: null,
          brewPath,
          probeError: `mosh-server at ${moshPath} failed to run (${detail}).`,
        };
      }
      return {
        installed: true,
        moshPath,
        version: parseMoshServerVersion(result.stdout, result.stderr),
        brewPath,
        probeError: null,
      };
    } catch (error) {
      const detail = sanitizeErrorSummary(error instanceof Error ? error.message : String(error));
      return {
        installed: false,
        moshPath,
        version: null,
        brewPath,
        probeError: `mosh-server at ${moshPath} failed to run (${detail}).`,
      };
    }
  }

  async function detectMoshStatus(): Promise<MoshStatus> {
    const post = await probe();
    return statusWithLocal({
      installed: post.installed,
      path: post.moshPath,
      version: post.version,
      brewAvailable: post.brewPath !== null,
      installInProgress,
      lastError: post.installed ? null : (lastError ?? post.probeError),
    });
  }

  async function installMoshViaHomebrew(): Promise<MoshStatus> {
    if (inFlight !== null) {
      return inFlight;
    }

    const run = (async (): Promise<MoshStatus> => {
      installInProgress = true;
      lastError = null;
      if (platform !== "darwin") {
        lastError = "Homebrew install is only available on macOS.";
      } else {
        const brewPath = await findExecutable("brew", dirs, isExecutable);
        if (brewPath === null) {
          lastError = "Homebrew is not installed. Install Homebrew first, then run `brew install mosh`.";
        } else {
          let result: MoshCommandResult | null = null;
          try {
            // Direct binary invocation via execFile, never through a shell.
            result = await runner(brewPath, ["install", "mosh"], { timeoutMs: installTimeoutMs, env });
          } catch (error) {
            const message = error instanceof Error ? error.message : String(error);
            lastError = sanitizeErrorSummary(message);
          }

          if (result !== null) {
            if (result.maxBufferExceeded === true) {
              lastError = "Homebrew produced too much output to capture. Run `brew install mosh` in Terminal.";
            } else if (result.timedOut === true) {
              lastError = `Homebrew install timed out after ${Math.round(installTimeoutMs / 1000)}s. Run \`brew install mosh\` in Terminal.`;
            } else if (result.exitCode !== 0) {
              lastError = sanitizeErrorSummary(result.stderr || result.stdout || `brew exited with code ${result.exitCode}`);
            }
          }
        }
      }
      // Re-detect after install attempt while still holding inFlight so concurrent callers coalesce cleanly.
      const post = await probe();
      if (lastError === null && !post.installed) {
        lastError = post.probeError ?? "Homebrew finished, but mosh-server was not found on PATH.";
      }
      return statusWithLocal({
        installed: post.installed,
        path: post.moshPath,
        version: post.version,
        brewAvailable: post.brewPath !== null,
        installInProgress: false,
        lastError,
      });
    })();

    inFlight = run.finally(() => {
      installInProgress = false;
      inFlight = null;
    });
    return inFlight;
  }

  return { detectMoshStatus, installMoshViaHomebrew };
}
