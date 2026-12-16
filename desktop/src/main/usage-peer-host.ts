// Local Mac peer-host publisher and user-only Unix domain socket server for
// automatic Adari-to-Adari Usage & Quotas sync over SSH.
//
// Security & privacy properties:
// - Zero TCP ports, zero network exposure, zero relay servers.
// - Writes sanitized non-secret snapshots atomically to
//   ~/.cache/adari/usage-host-snapshot-v1.json (mode 0600 inside dir mode 0700).
// - Listens on user-only Unix socket ~/.cache/adari/usage.sock (mode 0600)
//   for on-demand refresh/snapshot requests from remote SSH probes.
// - Every payload passes through recursive stripCredentialKeys and OpenRouter
//   exclusion before writing to disk or replying on the socket.

import { randomBytes } from "node:crypto";
import fs from "node:fs";
import net from "node:net";
import os from "node:os";
import path from "node:path";

import { writePrivateJson } from "./catalog-service";
import { withDeadline, type RemoteCommandRunner } from "../shared/remote-command";
import {
  usageHostConfigForHost,
  usageHostConfigRelPath,
  type UsageDeckPrefs,
  stripCredentialKeys,
  usagePeerSnapshotRelPath,
  usagePeerSocketRelPath,
  type UsagePeerHostSnapshotV1,
  type UsageProviderKind,
} from "../shared/usage-quota";

export const defaultPeerRefreshThrottleMs = 15_000;
export const peerSocketMaxLineBytes = 4_096;
export const peerSocketTimeoutMs = 10_000;

export interface PeerHostPaths {
  readonly dir: string;
  readonly snapshotPath: string;
  readonly socketPath: string;
}

export function defaultPeerHostPaths(homeDir: string = os.homedir()): PeerHostPaths {
  const snapshotPath = path.join(homeDir, usagePeerSnapshotRelPath);
  const socketPath = path.join(homeDir, usagePeerSocketRelPath);
  return {
    dir: path.dirname(snapshotPath),
    snapshotPath,
    socketPath,
  };
}

function isOpenRouterProvider(value: unknown): boolean {
  return typeof value === "string" && value.trim().toLowerCase() === "openrouter";
}

/**
 * Recursively strips credential keys and excludes any OpenRouter entries
 * before persisting a peer snapshot or returning it over usage.sock.
 */
export function sanitizePeerHostSnapshot(snapshot: UsagePeerHostSnapshotV1): UsagePeerHostSnapshotV1 {
  const stripped = stripCredentialKeys(snapshot);
  const cleanProviders = stripped.providers.filter((p) => !isOpenRouterProvider((p as { readonly provider?: unknown }).provider));

  const cleanHostSpend =
    stripped.hostSpend === undefined
      ? undefined
      : {
          ...stripped.hostSpend,
          profiles: stripped.hostSpend.profiles.filter(
            (p) => !isOpenRouterProvider((p as { readonly provider?: unknown }).provider),
          ),
        };

  let cleanErrors: Partial<Record<UsageProviderKind, string>> | undefined;
  if (stripped.providerErrors !== undefined) {
    const out: Partial<Record<UsageProviderKind, string>> = {};
    for (const [key, val] of Object.entries(stripped.providerErrors)) {
      if (isOpenRouterProvider(key)) continue;
      if (typeof val === "string" && val.trim() !== "") {
        out[key as UsageProviderKind] = val;
      }
    }
    if (Object.keys(out).length > 0) cleanErrors = out;
  }

  return {
    schemaVersion: 1,
    writtenAt: stripped.writtenAt,
    ...(stripped.hostLabel === undefined ? {} : { hostLabel: stripped.hostLabel }),
    providers: cleanProviders,
    ...(cleanHostSpend === undefined ? {} : { hostSpend: cleanHostSpend }),
    ...(cleanErrors === undefined ? {} : { providerErrors: cleanErrors }),
  };
}

function ensurePrivateCacheDir(dirPath: string): void {
  const parent = path.dirname(dirPath);
  if (path.basename(parent) === ".cache" && fs.lstatSync(parent, { throwIfNoEntry: false })?.isSymbolicLink()) {
    throw new Error("Linked Usage cache parent");
  }
  fs.mkdirSync(dirPath, { recursive: true, mode: 0o700 });
  if (!fs.lstatSync(dirPath).isDirectory()) throw new Error("Unsafe Usage directory");
  fs.chmodSync(dirPath, 0o700);
}

const SNAPSHOT_LOCK_STALE_MS = 15_000;
const SNAPSHOT_LOCK_TIMEOUT_MS = 4_000;
const SNAPSHOT_LOCK_SLEEP_MS = 10;

function snapshotLockName(fileName: string): string {
  return `.${fileName.replace(/\.json$/i, "")}.lock`;
}

function sleepSyncMs(ms: number): void {
  try {
    Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0, ms);
  } catch {
    const until = Date.now() + ms;
    while (Date.now() < until) {
      // Fallback wait when SharedArrayBuffer is unavailable.
    }
  }
}

function withSnapshotDirLock<T>(lockPath: string, fn: () => T): T {
  const deadline = Date.now() + SNAPSHOT_LOCK_TIMEOUT_MS;
  let acquired = false;
  while (!acquired) {
    try {
      fs.mkdirSync(lockPath, { mode: 0o700 });
      acquired = true;
      break;
    } catch (error: unknown) {
      const code = (error as NodeJS.ErrnoException | null)?.code;
      if (code !== "EEXIST") throw error;
      const st = fs.lstatSync(lockPath, { throwIfNoEntry: false });
      if (st === undefined) continue;
      if (st.isSymbolicLink() || !st.isDirectory()) {
        throw new Error("Unsafe Usage snapshot lock.");
      }
      if (Date.now() - st.mtimeMs >= SNAPSHOT_LOCK_STALE_MS) {
        try {
          fs.rmdirSync(lockPath);
        } catch {
          // Another writer already removed or recreated it.
        }
        continue;
      }
      if (Date.now() >= deadline) {
        throw new Error("Timed out waiting for Usage snapshot lock.");
      }
      sleepSyncMs(SNAPSHOT_LOCK_SLEEP_MS);
    }
  }
  try {
    return fn();
  } finally {
    try {
      fs.rmdirSync(lockPath);
    } catch {
      // Lock directory already removed.
    }
  }
}

function readExistingPeerSnapshot(snapshotPath: string): UsagePeerHostSnapshotV1 | null {
  try {
    const st = fs.lstatSync(snapshotPath);
    if (st.isSymbolicLink() || !st.isFile() || st.size <= 0 || st.size > 2 * 1024 * 1024) return null;
    const parsed = JSON.parse(fs.readFileSync(snapshotPath, "utf8")) as Partial<UsagePeerHostSnapshotV1> | null;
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
  } catch {
    return null;
  }
}

export function writePeerHostSnapshot(
  snapshot: UsagePeerHostSnapshotV1,
  snapshotPath: string = defaultPeerHostPaths().snapshotPath,
): UsagePeerHostSnapshotV1 {
  const sanitized = sanitizePeerHostSnapshot(snapshot);
  const dir = path.dirname(snapshotPath);
  ensurePrivateCacheDir(dir);
  const preStat = fs.lstatSync(snapshotPath, { throwIfNoEntry: false });
  if (preStat !== undefined && (preStat.isSymbolicLink() || !preStat.isFile())) {
    throw new Error("Refusing to overwrite a linked file.");
  }

  // Stage payload outside the host-local lock so the critical section only holds reread -> compare -> rename.
  const tempPath = `${snapshotPath}.${randomBytes(12).toString("hex")}.tmp`;
  fs.writeFileSync(tempPath, JSON.stringify(sanitized), { mode: 0o600, flag: "wx" });
  fs.chmodSync(tempPath, 0o600);

  const lockPath = path.join(dir, snapshotLockName(path.basename(snapshotPath)));
  const incomingWrittenAtMs = Date.parse(sanitized.writtenAt);
  try {
    return withSnapshotDirLock(lockPath, () => {
      const curStat = fs.lstatSync(snapshotPath, { throwIfNoEntry: false });
      if (curStat !== undefined && (curStat.isSymbolicLink() || !curStat.isFile())) {
        throw new Error("Refusing to overwrite a linked file.");
      }
      if (Number.isFinite(incomingWrittenAtMs)) {
        const existing = readExistingPeerSnapshot(snapshotPath);
        if (existing !== null) {
          const existingWrittenAtMs = Date.parse(existing.writtenAt);
          if (Number.isFinite(existingWrittenAtMs) && existingWrittenAtMs > incomingWrittenAtMs) {
            return existing;
          }
        }
      }
      fs.renameSync(tempPath, snapshotPath);
      return sanitized;
    });
  } finally {
    try {
      fs.unlinkSync(tempPath);
    } catch {
      // Temp file was already renamed or removed.
    }
  }
}

export function writeUsageHostConfig(home: string, prefs: UsageDeckPrefs, now: number): void {
  writePrivateJson(path.join(home, usageHostConfigRelPath), usageHostConfigForHost(prefs, "this-mac", now));
}

function shellQuote(value: string): string {
  return `'${value.replace(/'/g, `'\\''`)}'`;
}

// Exits 0 iff the existing snapshot file contains a valid writtenAt strictly newer than `inc` (epoch ms).
const REMOTE_SNAPSHOT_NEWER_AWK = [
  'function dim(y, m) {',
  '  if (m == 2) return ((y % 4 == 0 && y % 100 != 0) || y % 400 == 0) ? 29 : 28',
  '  if (m == 4 || m == 6 || m == 9 || m == 11) return 30',
  '  return 31',
  '}',
  'function days(y, m, d,   era, yoe, doy, doe) {',
  '  if (m <= 2) y -= 1',
  '  era = int((y >= 0 ? y : y - 399) / 400)',
  '  yoe = y - era * 400',
  '  doy = int((153 * (m + (m > 2 ? -3 : 9)) + 2) / 5) + d - 1',
  '  doe = yoe * 365 + int(yoe / 4) - int(yoe / 100) + doy',
  '  return era * 146097 + doe - 719468',
  '}',
  '{',
  '  if (found) next',
  '  if (match($0, /"writtenAt"[[:space:]]*:[[:space:]]*"[0-9]{4}-[0-9]{2}-[0-9]{2}T[0-9]{2}:[0-9]{2}:[0-9]{2}(\\.[0-9]+)?(Z|[+-][0-9]{2}:[0-9]{2})"/)) {',
  '    s = substr($0, RSTART, RLENGTH)',
  '    sub(/^"writtenAt"[[:space:]]*:[[:space:]]*"/, "", s)',
  '    sub(/"$/, "", s)',
  '    y = substr(s, 1, 4) + 0; mo = substr(s, 6, 2) + 0; da = substr(s, 9, 2) + 0',
  '    hh = substr(s, 12, 2) + 0; mi = substr(s, 15, 2) + 0; ss = substr(s, 18, 2) + 0',
  '    if (mo < 1 || mo > 12 || da < 1 || da > dim(y, mo) || hh > 23 || mi > 59 || ss > 59) next',
  '    rest = substr(s, 20); ms = 0',
  '    if (substr(rest, 1, 1) == ".") {',
  '      rest = substr(rest, 2)',
  '      match(rest, /^[0-9]+/)',
  '      ms = substr(substr(rest, 1, RLENGTH) "000", 1, 3) + 0',
  '      rest = substr(rest, RLENGTH + 1)',
  '    }',
  '    tz = 0',
  '    if (substr(rest, 1, 1) == "+" || substr(rest, 1, 1) == "-") {',
  '      tzh = substr(rest, 2, 2) + 0; tzm = substr(rest, 5, 2) + 0',
  '      if (tzh > 23 || tzm > 59) next',
  '      tz = (tzh * 60 + tzm) * 60000',
  '      if (substr(rest, 1, 1) == "+") tz = -tz',
  '    }',
  '    cur = ((days(y, mo, da) * 86400 + hh * 3600 + mi * 60 + ss) * 1000) + ms + tz',
  '    found = 1',
  '  }',
  '}',
  'END { exit (found && cur > inc) ? 0 : 1 }',
].join("\n");

// The runner caps stdout but does not report exit status. Require a success
// receipt. Only fixed paths, random hex, indices and base64 enter sh. Stage
// large snapshots in pieces below Linux's per-argument byte limit.
async function putMirror(
  runner: RemoteCommandRunner,
  relative: typeof usageHostConfigRelPath | typeof usagePeerSnapshotRelPath,
  data: unknown,
  incomingWrittenAtMs?: number,
): Promise<void> {
  const bytes = Buffer.from(JSON.stringify(data));
  if (bytes.length > 2 * 1024 * 1024) throw new Error("Oversize Usage mirror");
  const encoded = bytes.toString("base64");
  const id = randomBytes(12).toString("hex");
  const dir = path.posix.dirname(relative);
  const file = path.posix.basename(relative);
  const parts: string[] = [];
  const useLock = relative === usagePeerSnapshotRelPath;
  const lockDir = snapshotLockName(file);
  const checkNewer =
    useLock &&
    incomingWrittenAtMs !== undefined &&
    Number.isFinite(incomingWrittenAtMs) &&
    Number.isSafeInteger(Math.trunc(incomingWrittenAtMs));
  const incomingInt = checkNewer ? Math.trunc(incomingWrittenAtMs) : 0;
  for (let offset = 0; offset < encoded.length; offset += 81920) {
    const piece = encoded.slice(offset, offset + 81920);
    const last = offset + piece.length === encoded.length;
    const part = `.usage-${id}.${parts.length}`;
    parts.push(part);
    const moveStep = checkNewer
      ? `if [ ! -f ${file} ] || ! LC_ALL=C awk -v inc=${incomingInt} ${shellQuote(REMOTE_SNAPSHOT_NEWER_AWK)} ${file} >/dev/null 2>&1; then
mv -f .usage-${id}.tmp ${file}
fi`
      : `mv -f .usage-${id}.tmp ${file}`;
    const lockedCommit = useLock
      ? `_lock_try=0
while ! mkdir ${lockDir} 2>/dev/null; do
  [ ! -L ${lockDir} ] || exit 1
  if [ ! -e ${lockDir} ]; then
    continue
  fi
  [ -d ${lockDir} ] || exit 1
  _lm=$(stat -f %m ${lockDir} 2>/dev/null || stat -c %Y ${lockDir} 2>/dev/null || echo 0)
  _ln=$(date +%s 2>/dev/null || echo 0)
  if [ "$_lm" -gt 0 ] 2>/dev/null && [ "$_ln" -gt 0 ] 2>/dev/null && [ $((_ln - _lm)) -ge 15 ]; then
    rmdir ${lockDir} 2>/dev/null || :
    continue
  fi
  _lock_try=$((_lock_try + 1))
  [ "$_lock_try" -lt 80 ] || exit 1
  sleep 0.05 2>/dev/null || sleep 1
done
_got_lock=1
[ ! -L ${file} ]
[ ! -e ${file} ] || [ -f ${file} ]
${moveStep}
rmdir ${lockDir} 2>/dev/null || :
_got_lock=0`
      : `[ ! -L ${file} ]
${moveStep}`;
    const cleanupTrap = useLock
      ? `trap 'if [ "$_got_lock" = 1 ]; then rmdir ${lockDir} 2>/dev/null || :; fi; for f in ${parts.join(" ")} .usage-${id}.tmp; do unlink "$f" 2>/dev/null || :; done' 0`
      : `trap 'for f in ${parts.join(" ")} .usage-${id}.tmp; do unlink "$f" 2>/dev/null || :; done' 0`;
    const script = `set -euC
umask 077
unset CDPATH
PATH=/usr/bin:/bin
case "$HOME" in /*) ;; *) exit 1 ;; esac
cd "$HOME"
${relative === usagePeerSnapshotRelPath ? '[ ! -L .cache ] && { [ -d .cache ] || mkdir .cache; } || exit 1' : ""}
[ ! -L ${dir} ]
[ -d ${dir} ] || mkdir ${dir}
cd ${dir}
chmod 700 .
[ ! -L ${file} ]
[ ! -e ${file} ] || [ -f ${file} ]
printf %s ${piece} > ${part}
${last ? `_got_lock=0
${cleanupTrap}
for f in ${parts.join(" ")}; do [ ! -L "$f" ]; [ -f "$f" ]; done
flag=-d
if base64 -D </dev/null >/dev/null 2>&1; then flag=-D; fi
cat ${parts.join(" ")} | base64 "$flag" > .usage-${id}.tmp
[ "$(wc -c < .usage-${id}.tmp)" -eq ${bytes.length} ]
chmod 600 .usage-${id}.tmp
${lockedCommit}` : ""}
printf ok`;
    const result = await withDeadline(5000, (signal) => runner.run({
      text: `/bin/sh -c ${shellQuote(script)}`,
      intent: { kind: "usage-probe", token: id },
    }, 32, signal), () => new Error("Usage mirror timed out"));
    if (result.truncated || Buffer.from(result.bytes).toString().trim() !== "ok") throw new Error("Usage mirror failed");
  }
}

export async function mirrorRemoteUsage(
  runner: RemoteCommandRunner, hostId: string, prefs: UsageDeckPrefs, now: number,
  snapshot: UsagePeerHostSnapshotV1 | undefined,
): Promise<void> {
  try {
    await putMirror(runner, usageHostConfigRelPath, usageHostConfigForHost(prefs, hostId, now));
  } finally {
    if (snapshot) {
      const sanitized = sanitizePeerHostSnapshot(snapshot);
      const writtenAtMs = Date.parse(sanitized.writtenAt);
      await putMirror(
        runner,
        usagePeerSnapshotRelPath,
        sanitized,
        Number.isFinite(writtenAtMs) ? writtenAtMs : undefined,
      );
    }
  }
}

export interface UsagePeerHostPublisher {
  publish(snapshot: UsagePeerHostSnapshotV1): UsagePeerHostSnapshotV1 | null;
  latest(): UsagePeerHostSnapshotV1 | null;
}

export function createUsagePeerHostPublisher(options?: {
  readonly snapshotPath?: string;
  readonly log?: (line: string) => void;
}): UsagePeerHostPublisher {
  const snapshotPath = options?.snapshotPath ?? defaultPeerHostPaths().snapshotPath;
  const log = options?.log ?? (() => undefined);
  let current: UsagePeerHostSnapshotV1 | null = null;

  return {
    publish(snapshot: UsagePeerHostSnapshotV1): UsagePeerHostSnapshotV1 | null {
      try {
        const written = writePeerHostSnapshot(snapshot, snapshotPath);
        current = written;
        return written;
      } catch (error: unknown) {
        log(`could not write peer usage snapshot: ${error instanceof Error ? error.message : String(error)}`);
        return null;
      }
    },
    latest(): UsagePeerHostSnapshotV1 | null {
      return current;
    },
  };
}

function probeExistingSocket(socketPath: string, timeoutMs = 400): Promise<"alive" | "stale"> {
  return new Promise((resolve) => {
    let settled = false;
    const finish = (state: "alive" | "stale"): void => {
      if (settled) return;
      settled = true;
      clearTimeout(timer);
      try {
        client.destroy();
      } catch {
        // Already closed.
      }
      resolve(state);
    };
    const client = net.createConnection(socketPath);
    const timer = setTimeout(() => finish("stale"), timeoutMs);
    client.once("connect", () => finish("alive"));
    client.once("error", () => finish("stale"));
  });
}

export interface UsagePeerHostServerOptions {
  readonly socketPath?: string;
  readonly getSnapshot: () => UsagePeerHostSnapshotV1 | null;
  readonly onRefresh: () => Promise<UsagePeerHostSnapshotV1 | null>;
  readonly refreshThrottleMs?: number;
  readonly now?: () => number;
  readonly log?: (line: string) => void;
}

/**
 * User-only Unix domain socket server (`~/.cache/adari/usage.sock`, mode 0600)
 * handling newline-delimited JSON `{"op":"snapshot"}` and `{"op":"refresh"}` requests.
 */
export class UsagePeerHostServer {
  private readonly socketPath: string;
  private readonly getSnapshot: () => UsagePeerHostSnapshotV1 | null;
  private readonly onRefresh: () => Promise<UsagePeerHostSnapshotV1 | null>;
  private readonly refreshThrottleMs: number;
  private readonly now: () => number;
  private readonly log: (line: string) => void;

  private server: net.Server | null = null;
  private ownedSocket = false;
  private closed = false;
  private readonly connections = new Set<net.Socket>();
  private inFlightRefresh: Promise<UsagePeerHostSnapshotV1 | null> | null = null;
  private lastRefreshCompletedAtMs: number | null = null;

  constructor(options: UsagePeerHostServerOptions) {
    this.socketPath = options.socketPath ?? defaultPeerHostPaths().socketPath;
    this.getSnapshot = options.getSnapshot;
    this.onRefresh = options.onRefresh;
    this.refreshThrottleMs = options.refreshThrottleMs ?? defaultPeerRefreshThrottleMs;
    this.now = options.now ?? Date.now;
    this.log = options.log ?? (() => undefined);
  }

  path(): string {
    return this.socketPath;
  }

  isListening(): boolean {
    return this.server !== null && this.server.listening;
  }

  async start(): Promise<boolean> {
    if (this.closed) return false;
    if (this.server !== null && this.server.listening) return true;

    try {
      ensurePrivateCacheDir(path.dirname(this.socketPath));
    } catch (error: unknown) {
      this.log(`could not create peer socket directory: ${error instanceof Error ? error.message : String(error)}`);
      return false;
    }

    let exists = false;
    try {
      fs.lstatSync(this.socketPath);
      exists = true;
    } catch {
      exists = false;
    }

    if (exists) {
      const state = await probeExistingSocket(this.socketPath);
      if (state === "alive") {
        this.log("another Adari instance is already serving usage.sock; skipping bind");
        return false;
      }
      try {
        fs.unlinkSync(this.socketPath);
      } catch {
        // Ignore ENOENT if removed concurrently.
      }
    }

    if (this.closed) return false;

    return new Promise<boolean>((resolve) => {
      const server = net.createServer((socket) => this.handleConnection(socket));
      let settled = false;

      const onError = (error: Error): void => {
        if (!settled) {
          settled = true;
          this.log(`could not bind peer usage socket: ${error.message}`);
          try {
            server.close();
          } catch {
            // Ignore close failure.
          }
          resolve(false);
          return;
        }
        this.log(`peer usage socket error: ${error.message}`);
      };

      server.on("error", onError);
      server.listen(this.socketPath, () => {
        if (settled) return;
        settled = true;
        this.server = server;
        this.ownedSocket = true;
        try {
          fs.chmodSync(this.socketPath, 0o600);
        } catch (error: unknown) {
          this.log(`could not chmod peer usage socket: ${error instanceof Error ? error.message : String(error)}`);
        }
        resolve(true);
      });
    });
  }

  async close(): Promise<void> {
    this.closed = true;
    for (const socket of this.connections) {
      try {
        socket.destroy();
      } catch {
        // Already destroyed.
      }
    }
    this.connections.clear();

    const server = this.server;
    this.server = null;
    if (server !== null) {
      await new Promise<void>((resolve) => {
        try {
          server.close(() => resolve());
        } catch {
          resolve();
        }
      });
    }

    if (this.ownedSocket) {
      this.ownedSocket = false;
      try {
        fs.unlinkSync(this.socketPath);
      } catch {
        // Ignore ENOENT.
      }
    }
  }

  private handleConnection(socket: net.Socket): void {
    this.connections.add(socket);
    socket.setTimeout(peerSocketTimeoutMs);

    let receivedBytes = 0;
    let buffer = "";
    let handled = false;

    const cleanup = (): void => {
      this.connections.delete(socket);
    };

    const replyAndEnd = (payload: Record<string, unknown>): void => {
      if (socket.destroyed) return;
      try {
        socket.end(`${JSON.stringify(payload)}\n`);
      } catch {
        try {
          socket.destroy();
        } catch {
          // Ignore.
        }
      }
    };

    const processLine = async (rawLine: string): Promise<void> => {
      let parsed: unknown;
      try {
        parsed = JSON.parse(rawLine);
      } catch {
        replyAndEnd({ ok: false, error: "invalid_request" });
        return;
      }
      if (parsed === null || typeof parsed !== "object" || Array.isArray(parsed)) {
        replyAndEnd({ ok: false, error: "invalid_request" });
        return;
      }
      const op = (parsed as Record<string, unknown>).op;
      if (op === "snapshot") {
        const snap = this.getSnapshot();
        if (snap === null) {
          replyAndEnd({ ok: false, error: "empty" });
          return;
        }
        const sanitized = sanitizePeerHostSnapshot(snap);
        replyAndEnd({ ok: true, writtenAt: sanitized.writtenAt, snapshot: sanitized });
        return;
      }
      if (op === "refresh") {
        try {
          const snap = await this.triggerRefresh();
          const writtenAt = snap?.writtenAt ?? this.getSnapshot()?.writtenAt ?? new Date(this.now()).toISOString();
          replyAndEnd({ ok: true, writtenAt });
        } catch {
          replyAndEnd({ ok: false, error: "refresh_failed" });
        }
        return;
      }
      replyAndEnd({ ok: false, error: "invalid_request" });
    };

    socket.on("timeout", () => {
      socket.destroy();
    });
    socket.on("error", () => {
      cleanup();
    });
    socket.on("close", cleanup);

    socket.on("data", (chunk: Buffer) => {
      if (handled) return;
      receivedBytes += chunk.byteLength;
      if (receivedBytes > peerSocketMaxLineBytes) {
        handled = true;
        replyAndEnd({ ok: false, error: "invalid_request" });
        return;
      }
      buffer += chunk.toString("utf8");
      const nlIdx = buffer.indexOf("\n");
      if (nlIdx >= 0) {
        handled = true;
        const line = buffer.slice(0, nlIdx).trim();
        void processLine(line);
      }
    });

    socket.on("end", () => {
      if (handled) return;
      const line = buffer.trim();
      if (line === "") {
        handled = true;
        replyAndEnd({ ok: false, error: "invalid_request" });
        return;
      }
      handled = true;
      void processLine(line);
    });
  }

  private async triggerRefresh(): Promise<UsagePeerHostSnapshotV1 | null> {
    if (this.inFlightRefresh !== null) {
      return this.inFlightRefresh;
    }
    const nowMs = this.now();
    if (
      this.lastRefreshCompletedAtMs !== null &&
      nowMs - this.lastRefreshCompletedAtMs < this.refreshThrottleMs
    ) {
      return this.getSnapshot();
    }

    const run = this.onRefresh()
      .then((snap) => {
        this.lastRefreshCompletedAtMs = this.now();
        return snap;
      })
      .finally(() => {
        if (this.inFlightRefresh === run) {
          this.inFlightRefresh = null;
        }
      });

    this.inFlightRefresh = run;
    return run;
  }
}
