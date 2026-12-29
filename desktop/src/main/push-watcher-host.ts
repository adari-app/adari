// Bundled as a single ES module. Executing it as a file runs watcher.mjs's
// own CLI. Importing it in main or streaming it to node on SSH only inspects
// the pairing until an explicit action is requested.
import { execFileSync, spawn } from "node:child_process";
import { createHmac, randomUUID } from "node:crypto";
import {
  type BigIntStats, closeSync, constants, fstatSync, fsyncSync, linkSync, lstatSync, openSync,
  readdirSync, readSync, renameSync, statSync, unlinkSync, writeFileSync,
} from "node:fs";
import { homedir } from "node:os";
import { basename, dirname, isAbsolute, join, resolve } from "node:path";
import { setTimeout as wait } from "node:timers/promises";

import { hexDigest, uuid } from "../../../relay/watcher/protocol.mjs";
import { systemSymlinkPathVariants, withPrivateDirectory } from "../../../relay/watcher/storage.mjs";
import { isDirectEntry, readConfig } from "../../../relay/watcher/watcher.mjs";

export type ProcessLeaseOwner = "local" | "detached";
export type LeaseOwner = ProcessLeaseOwner | "local-backoff";

export interface Pairing {
  readonly backend: "herdr" | "tmux";
  readonly relayOrigin: string;
  readonly savedHostId: string;
  readonly path: string;
  readonly revision: string;
}

export interface ProcessLeaseRecord {
  readonly v: 1;
  readonly owner: ProcessLeaseOwner;
  readonly pid: number;
  readonly savedHostId: string;
  readonly configPath: string;
}

export interface BackoffLeaseRecord {
  readonly v: 1;
  readonly owner: "local-backoff";
  readonly generation: string;
  readonly savedHostId: string;
  readonly configPath: string;
}

export type LeaseRecord = ProcessLeaseRecord | BackoffLeaseRecord;

export type StopLeaseTarget =
  | { readonly kind: "lease"; readonly lease: LeaseRecord }
  | { readonly kind: "abandoned-empty"; readonly dev: bigint; readonly ino: bigint }
  | { readonly kind: "stale" }
  | { readonly kind: "none" };

export interface ProcessInspector {
  readonly platform: NodeJS.Platform;
  readonly uid: number;
  readonly procRoot?: string;
  alive?(pid: number): boolean;
  procAvailable?(): boolean;
  readProcStat?(pid: number): { readonly uid: number; readonly isDirectory: boolean } | null;
  readProcCmdline?(pid: number): Buffer | null;
  listProcPids?(): readonly number[];
  psCommand?(pid: number): string;
  psAllCommands?(): string;
}

export type LeaseInspection =
  | { readonly state: "running"; readonly lease: ProcessLeaseRecord }
  | {
    readonly state: "stopped";
    readonly stale?: boolean;
    readonly backoff?: BackoffLeaseRecord;
    readonly abandonedEmpty?: { readonly dev: bigint; readonly ino: bigint };
  };

export class PairingChangedError extends Error {
  readonly code = "PAIRING_CHANGED";
  constructor(message = "Pairing changed") {
    super(message);
    this.name = "PairingChangedError";
  }
}

export class BackoffCancelledError extends Error {
  readonly code = "BACKOFF_CANCELLED";
  constructor(message = "Backoff cancelled") {
    super(message);
    this.name = "BackoffCancelledError";
  }
}

const REVISION_RE = /^rev-[A-Za-z0-9_-]{11}-[A-Za-z0-9_-]{11}-[A-Za-z0-9_-]{11}-[A-Za-z0-9_-]{10}$/;
const MAX_CONFIG_BYTES = 65536;
const MAX_LEASE_BYTES = 1024;
const MAX_CMDLINE_BYTES = 16384;

export function isValidRevision(value: unknown): value is string {
  return typeof value === "string" && REVISION_RE.test(value);
}

function normalizeRevisionKey(key: Buffer | string): Buffer {
  if (Buffer.isBuffer(key)) {
    if (key.length !== 32) throw Error("Invalid revision key");
    return key;
  }
  if (typeof key === "string" && hexDigest(key)) {
    return Buffer.from(key, "hex");
  }
  throw Error("Invalid revision key");
}

function privateFile(path: string, uid: number, limit = Infinity) {
  const st = lstatSync(path, { throwIfNoEntry: false });
  if (st && (!st.isFile() || st.nlink !== 1 || st.uid !== uid || (st.mode & 0o7777) !== 0o600 || st.size > limit))
    throw Error("Unsafe watcher file");
  return st;
}

function privateFileBig(path: string, uid: number, limit: bigint): BigIntStats | undefined {
  const st = lstatSync(path, { bigint: true, throwIfNoEntry: false });
  if (st && (!st.isFile() || st.nlink !== 1n || st.uid !== BigInt(uid) || (st.mode & 0o7777n) !== 0o600n || st.size > limit))
    throw Error("Unsafe watcher file");
  return st;
}

function readBoundedFd(fd: number, limit: number): Buffer {
  const buf = Buffer.allocUnsafe(limit + 1);
  let offset = 0;
  while (offset <= limit) {
    const n = readSync(fd, buf, offset, limit + 1 - offset, null);
    if (n === 0) break;
    offset += n;
  }
  if (offset > limit) throw Error("Unsafe watcher file");
  return buf.subarray(0, offset);
}

function readPrivateBytes(path: string, uid: number, limit: number): { readonly bytes: Buffer; readonly stat: BigIntStats } {
  const before = privateFileBig(path, uid, BigInt(limit));
  if (!before) throw Error("Missing pairing");
  const fd = openSync(path, constants.O_RDONLY | constants.O_NOFOLLOW | constants.O_NONBLOCK);
  try {
    const stat = fstatSync(fd, { bigint: true });
    if (!stat.isFile() || stat.nlink !== 1n || stat.uid !== BigInt(uid) ||
        (stat.mode & 0o7777n) !== 0o600n || stat.size > BigInt(limit) ||
        stat.dev !== before.dev || stat.ino !== before.ino) {
      throw Error("Unsafe watcher file");
    }
    const bytes = readBoundedFd(fd, limit);
    if (BigInt(bytes.length) !== stat.size) throw Error("Unsafe watcher file");
    const after = privateFileBig(path, uid, BigInt(limit));
    if (!after || after.dev !== stat.dev || after.ino !== stat.ino ||
        after.size !== stat.size || after.mtimeNs !== stat.mtimeNs || after.ctimeNs !== stat.ctimeNs) {
      throw new PairingChangedError();
    }
    return { bytes, stat };
  } finally {
    closeSync(fd);
  }
}

function computeRevision(
  key: Buffer,
  machineId: string,
  backend: "herdr" | "tmux",
  savedHostId: string,
  stat: BigIntStats,
  bytes: Buffer,
): string {
  const hmac = createHmac("sha256", key);
  hmac.update("adari-push-watcher-revision-v1\0");
  hmac.update(machineId);
  hmac.update("\0");
  hmac.update(backend);
  hmac.update("\0");
  hmac.update(savedHostId);
  hmac.update("\0");
  hmac.update(`${stat.dev}:${stat.ino}:${stat.size}:${stat.mtimeNs}:${stat.ctimeNs}\0`);
  hmac.update(bytes);
  const raw = hmac.digest("base64url");
  return `rev-${raw.slice(0, 11)}-${raw.slice(11, 22)}-${raw.slice(22, 33)}-${raw.slice(33)}`;
}

function pairing(path: string, uid: number, machineId: string, key: Buffer): Pairing {
  const { bytes, stat } = readPrivateBytes(path, uid, MAX_CONFIG_BYTES);
  const { backend, relayUrl, savedHostId } = readConfig(path);
  const after = privateFileBig(path, uid, BigInt(MAX_CONFIG_BYTES));
  if (!after || after.dev !== stat.dev || after.ino !== stat.ino || after.size !== stat.size ||
      after.mtimeNs !== stat.mtimeNs || after.ctimeNs !== stat.ctimeNs ||
      !path.endsWith("/" + savedHostId + ".json") || /[a-f0-9]{32}/i.test(relayUrl) || relayUrl.length > 512) {
    throw Error("Invalid pairing");
  }
  privateFile(path + ".state", uid, 2 * 1024 * 1024);
  const revision = computeRevision(key, machineId, backend, savedHostId, stat, bytes);
  return { path, backend, relayOrigin: relayUrl, savedHostId, revision };
}

function withPrivateConfigDir<T>(
  configPath: string,
  fn: (canonicalPath: string, uid: number, verify: () => void) => T,
): T {
  const abs = resolve(configPath);
  return withPrivateDirectory(dirname(abs), (dir, uid, verify) => fn(join(dir, basename(abs)), uid, verify));
}

export function isConfigPresentAndSafe(configPath: string): boolean {
  try {
    return withPrivateConfigDir(configPath, (canonicalPath, uid) => {
      const st = privateFileBig(canonicalPath, uid, BigInt(MAX_CONFIG_BYTES));
      if (!st) return false;
      const { savedHostId, relayUrl } = readConfig(canonicalPath);
      if (!canonicalPath.endsWith("/" + savedHostId + ".json") || /[a-f0-9]{32}/i.test(relayUrl) || relayUrl.length > 512) {
        return false;
      }
      privateFile(canonicalPath + ".state", uid, 2 * 1024 * 1024);
      return true;
    });
  } catch {
    return false;
  }
}

export function discover(home: string, machineId: string, revisionKey: Buffer | string): Pairing | null {
  if (!isAbsolute(home)) throw Error("Missing home");
  const key = normalizeRevisionKey(revisionKey);
  const folder = join(home, ".adari", "push-relay");
  try {
    return withPrivateDirectory(folder, (dir, uid, verify) => {
      const valid: Pairing[] = [];
      let invalid = false;
      for (const name of readdirSync(dir)) {
        if (!name.endsWith(".json") || !uuid(name.slice(0, -5))) continue;
        verify();
        try { valid.push(pairing(join(dir, name), uid, machineId, key)); } catch { invalid = true; }
      }
      // Phone and desktop IDs are independently assigned. Never guess which
      // phone to manage when several have paired with the same account.
      const exact = valid.find(p => p.savedHostId === machineId);
      if (exact) return exact;
      if (valid.length > 1) throw Error("Multiple pairings");
      if (!valid.length && invalid) throw Error("Invalid pairing");
      return valid[0] ?? null;
    });
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code === "ENOENT") return null;
    throw error;
  }
}

function defaultInspector(uid?: number): ProcessInspector {
  if (typeof process.getuid !== "function") throw Error("Cannot verify watcher");
  return {
    platform: process.platform,
    uid: uid ?? process.getuid(),
    procRoot: "/proc",
  };
}

function alive(pid: number, inspector?: ProcessInspector): boolean {
  if (inspector?.alive) return inspector.alive(pid);
  try { process.kill(pid, 0); return true; }
  catch (error) {
    if ((error as NodeJS.ErrnoException).code === "ESRCH") return false;
    throw error;
  }
}

function parseProcCmdline(buf: Buffer): string[] {
  if (buf.length === 0 || buf[buf.length - 1] !== 0) return [];
  const body = buf.subarray(0, buf.length - 1);
  if (body.length === 0) return [];
  return body.toString("utf8").split("\0");
}

function matchesWatcherArgv(argv: readonly string[], owner: ProcessLeaseOwner, configPath: string): boolean {
  if (argv.length !== 4 || argv[0] === undefined || argv[0].length === 0) return false;
  if (owner === "detached") {
    return argv[1] === configPath + ".mjs" && argv[2] === configPath && argv[3] === "--background";
  }
  return argv[1] !== undefined && argv[1].endsWith("/watcher.mjs") && argv[2] === configPath && argv[3] === "--local";
}

function matchesMacCommand(command: string, owner: ProcessLeaseOwner, configPath: string): boolean {
  const trimmed = command.trimEnd();
  const candidates = process.platform === "darwin" ? systemSymlinkPathVariants(configPath) : [configPath];
  for (const candidate of candidates) {
    if (owner === "detached") {
      if (trimmed.endsWith(" " + candidate + ".mjs " + candidate + " --background")) return true;
    } else if (trimmed.endsWith("/watcher.mjs " + candidate + " --local")) {
      return true;
    }
  }
  return false;
}

function checkProcAvailable(inspector: ProcessInspector): string {
  const procRoot = inspector.procRoot ?? "/proc";
  if (inspector.procAvailable) {
    if (!inspector.procAvailable()) throw Error("Cannot verify watcher");
    return procRoot;
  }
  try {
    const st = statSync(join(procRoot, "self"));
    if (!st.isDirectory()) throw Error("Cannot verify watcher");
    return procRoot;
  } catch {
    throw Error("Cannot verify watcher");
  }
}

function readLinuxProcStat(procRoot: string, pid: number, inspector: ProcessInspector): { readonly uid: number; readonly isDirectory: boolean } | null {
  try {
    if (inspector.readProcStat) return inspector.readProcStat(pid);
    const st = lstatSync(join(procRoot, String(pid)));
    return { uid: st.uid, isDirectory: st.isDirectory() };
  } catch (error) {
    const code = (error as NodeJS.ErrnoException).code;
    if (code === "ENOENT" || code === "ESRCH") return null;
    throw Error("Cannot verify watcher");
  }
}

function readLinuxProcCmdline(procRoot: string, pid: number, inspector: ProcessInspector): Buffer | null {
  let fd: number | null = null;
  try {
    if (inspector.readProcCmdline) return inspector.readProcCmdline(pid);
    fd = openSync(join(procRoot, String(pid), "cmdline"), constants.O_RDONLY | constants.O_NOFOLLOW | constants.O_NONBLOCK);
    const buf = Buffer.allocUnsafe(MAX_CMDLINE_BYTES + 1);
    let offset = 0;
    while (offset <= MAX_CMDLINE_BYTES) {
      const n = readSync(fd, buf, offset, MAX_CMDLINE_BYTES + 1 - offset, null);
      if (n === 0) break;
      offset += n;
    }
    if (offset > MAX_CMDLINE_BYTES) throw Error("Cannot verify watcher");
    return buf.subarray(0, offset);
  } catch (error) {
    const code = (error as NodeJS.ErrnoException).code;
    if (code === "ENOENT" || code === "ESRCH") return null;
    throw Error("Cannot verify watcher");
  } finally {
    if (fd !== null) closeSync(fd);
  }
}

function verifyLinuxPid(pid: number, owner: ProcessLeaseOwner, configPath: string, inspector: ProcessInspector): boolean {
  const procRoot = checkProcAvailable(inspector);
  const st = readLinuxProcStat(procRoot, pid, inspector);
  if (!st) {
    if (alive(pid, inspector)) throw Error("Cannot verify watcher");
    return false;
  }
  if (!st.isDirectory) throw Error("Cannot verify watcher");
  if (st.uid !== inspector.uid) return false;
  const cmdline = readLinuxProcCmdline(procRoot, pid, inspector);
  if (cmdline === null) {
    if (alive(pid, inspector)) throw Error("Cannot verify watcher");
    return false;
  }
  const argv = parseProcCmdline(cmdline);
  if (!matchesWatcherArgv(argv, owner, configPath)) return false;
  const stAfter = readLinuxProcStat(procRoot, pid, inspector);
  if (!stAfter || !stAfter.isDirectory || stAfter.uid !== inspector.uid) return false;
  return true;
}

// A PID can have been reused since the last session. Ask only about this PID
// and never include process output in a response or error.
export function ownsLease(lease: ProcessLeaseRecord, configPath: string, inspector?: ProcessInspector): boolean {
  if (lease.configPath !== configPath) return false;
  const env = inspector ?? defaultInspector();
  if (env.platform === "linux") {
    return verifyLinuxPid(lease.pid, lease.owner, configPath, env);
  }
  if (env.platform === "darwin") {
    if (!alive(lease.pid, env)) return false;
    try {
      const command = env.psCommand
        ? env.psCommand(lease.pid)
        : execFileSync("/bin/ps", ["-ww", "-p", String(lease.pid), "-o", "command="], {
            encoding: "utf8", stdio: ["ignore", "pipe", "ignore"], timeout: 1500, maxBuffer: 8192,
          });
      return matchesMacCommand(command, lease.owner, configPath);
    } catch {
      if (!alive(lease.pid, env)) return false;
      throw Error("Cannot verify watcher");
    }
  }
  throw Error("Cannot verify watcher");
}

export function hasAnyLiveWatcherProcess(configPath: string, inspector?: ProcessInspector): boolean {
  const env = inspector ?? defaultInspector();
  if (env.platform === "linux") {
    const procRoot = checkProcAvailable(env);
    let pids: readonly number[];
    if (env.listProcPids) {
      pids = env.listProcPids();
    } else {
      try {
        pids = readdirSync(procRoot)
          .filter(name => /^[1-9]\d*$/.test(name))
          .map(Number);
      } catch {
        throw Error("Cannot verify watcher");
      }
    }
    for (const pid of pids) {
      const st = readLinuxProcStat(procRoot, pid, env);
      if (!st) continue;
      if (!st.isDirectory || st.uid !== env.uid) continue;
      // Same-uid candidate: ENOENT/ESRCH returns null, while EACCES/EPERM throws to fail closed.
      const cmdline = readLinuxProcCmdline(procRoot, pid, env);
      if (cmdline === null) {
        if (alive(pid, env)) throw Error("Cannot verify watcher");
        continue;
      }
      const argv = parseProcCmdline(cmdline);
      if (matchesWatcherArgv(argv, "detached", configPath) || matchesWatcherArgv(argv, "local", configPath)) {
        return true;
      }
    }
    return false;
  }
  if (env.platform === "darwin") {
    try {
      const output = env.psAllCommands
        ? env.psAllCommands()
        : execFileSync("/bin/ps", ["-ww", "-u", String(env.uid), "-o", "command="], {
            encoding: "utf8", stdio: ["ignore", "pipe", "ignore"], timeout: 2000, maxBuffer: 1024 * 1024,
          });
      for (const line of output.split("\n")) {
        if (matchesMacCommand(line, "detached", configPath) || matchesMacCommand(line, "local", configPath)) {
          return true;
        }
      }
      return false;
    } catch {
      throw Error("Cannot verify watcher");
    }
  }
  throw Error("Cannot verify watcher");
}

type LeaseReadResult =
  | { readonly kind: "none" }
  | { readonly kind: "abandoned-empty"; readonly dev: bigint; readonly ino: bigint }
  | { readonly kind: "record"; readonly record: LeaseRecord; readonly dev: bigint; readonly ino: bigint };

function sameLease(a: LeaseRecord, b: LeaseRecord): boolean {
  if (a.v !== b.v || a.owner !== b.owner || a.savedHostId !== b.savedHostId || a.configPath !== b.configPath) {
    return false;
  }
  if (a.owner === "local-backoff" && b.owner === "local-backoff") {
    return a.generation === b.generation;
  }
  if (a.owner !== "local-backoff" && b.owner !== "local-backoff") {
    return a.pid === b.pid;
  }
  return false;
}

function parseLeaseText(value: string, expectedSavedHostId: string, expectedConfigPath: string): LeaseRecord {
  // Support legacy plain-PID lease files created by earlier detached watchers.
  if (/^[1-9]\d{0,9}$/.test(value)) {
    const pid = Number(value);
    if (!Number.isSafeInteger(pid) || pid <= 1 || pid > 2147483647 || String(pid) !== value) {
      throw Error("Invalid PID");
    }
    return { v: 1, owner: "detached", pid, savedHostId: expectedSavedHostId, configPath: expectedConfigPath };
  }
  let parsed: unknown;
  try {
    parsed = JSON.parse(value);
  } catch {
    throw Error("Invalid lease");
  }
  if (!parsed || typeof parsed !== "object" || Array.isArray(parsed)) throw Error("Invalid lease");
  const obj = parsed as Record<string, unknown>;
  const keys = Object.keys(obj);
  const { v, owner, savedHostId, configPath } = obj;
  if (v !== 1 || typeof savedHostId !== "string" || !uuid(savedHostId) || savedHostId !== expectedSavedHostId ||
      typeof configPath !== "string" || configPath !== expectedConfigPath) {
    throw Error("Invalid lease");
  }
  if (owner === "local-backoff") {
    if (keys.length !== 5 || !["v", "owner", "generation", "savedHostId", "configPath"].every(k => k in obj)) {
      throw Error("Invalid lease");
    }
    const { generation } = obj;
    if (typeof generation !== "string" || !uuid(generation)) throw Error("Invalid lease");
    return { v: 1, owner: "local-backoff", generation, savedHostId, configPath };
  }
  if (owner !== "local" && owner !== "detached") throw Error("Invalid lease");
  if (keys.length !== 5 || !["v", "owner", "pid", "savedHostId", "configPath"].every(k => k in obj)) {
    throw Error("Invalid lease");
  }
  const { pid } = obj;
  if (typeof pid !== "number" || !Number.isSafeInteger(pid) || pid <= 1 || pid > 2147483647) {
    throw Error("Invalid lease");
  }
  return { v: 1, owner, pid, savedHostId, configPath };
}

function readLease(
  file: string,
  uid: number,
  expectedSavedHostId: string,
  expectedConfigPath: string,
  inspector?: ProcessInspector,
): LeaseReadResult {
  const st = privateFileBig(file, uid, BigInt(MAX_LEASE_BYTES));
  if (!st) return { kind: "none" };
  const fd = openSync(file, constants.O_RDONLY | constants.O_NOFOLLOW | constants.O_NONBLOCK);
  try {
    const actual = fstatSync(fd, { bigint: true });
    if (st.dev !== actual.dev || st.ino !== actual.ino || actual.size > BigInt(MAX_LEASE_BYTES) ||
        actual.uid !== BigInt(uid) || (actual.mode & 0o7777n) !== 0o600n || actual.nlink !== 1n) {
      throw Error("PID changed");
    }
    const bytes = readBoundedFd(fd, MAX_LEASE_BYTES);
    if (BigInt(bytes.length) !== actual.size) throw Error("PID changed");
    if (bytes.length === 0) {
      // Abandoned 0-byte lease recovery: only recoverable once process verification
      // confirms no live watcher owns this pairing.
      const env = inspector ?? defaultInspector(uid);
      if (hasAnyLiveWatcherProcess(expectedConfigPath, env)) {
        throw Error("Active watcher without lease");
      }
      return { kind: "abandoned-empty", dev: actual.dev, ino: actual.ino };
    }
    return {
      kind: "record",
      record: parseLeaseText(bytes.toString("utf8"), expectedSavedHostId, expectedConfigPath),
      dev: actual.dev,
      ino: actual.ino,
    };
  } finally {
    closeSync(fd);
  }
}

function unlinkVerifiedInode(file: string, uid: number, dev: bigint, ino: bigint, verify: () => void): void {
  const current = privateFileBig(file, uid, BigInt(MAX_LEASE_BYTES));
  if (!current) return;
  if (current.dev !== dev || current.ino !== ino) {
    throw Error("Lease changed");
  }
  verify();
  unlinkSync(file);
}

function unlinkAbandonedEmpty(file: string, uid: number, dev: bigint, ino: bigint, verify: () => void): void {
  const current = privateFileBig(file, uid, BigInt(MAX_LEASE_BYTES));
  if (!current) return;
  if (current.dev !== dev || current.ino !== ino || current.size !== 0n) {
    throw Error("Lease changed");
  }
  verify();
  unlinkSync(file);
}

function writeLeaseTemp(file: string, record: LeaseRecord, uid: number): { readonly tmp: string; readonly stat: BigIntStats } {
  const tmp = file + "." + randomUUID();
  const fd = openSync(tmp, constants.O_WRONLY | constants.O_CREAT | constants.O_EXCL | constants.O_NOFOLLOW, 0o600);
  try {
    const stat = fstatSync(fd, { bigint: true });
    if (!stat.isFile() || stat.nlink !== 1n || stat.uid !== BigInt(uid) ||
        (stat.mode & 0o7777n) !== 0o600n) {
      throw Error("Unsafe watcher file");
    }
    writeFileSync(fd, JSON.stringify(record));
    fsyncSync(fd);
    return { tmp, stat };
  } catch (error) {
    try { unlinkSync(tmp); } catch { /* ignore cleanup failure */ }
    throw error;
  } finally {
    closeSync(fd);
  }
}

function publishLeaseAtomically(file: string, record: LeaseRecord, uid: number, verify: () => void): void {
  const { tmp, stat: tmpStat } = writeLeaseTemp(file, record, uid);
  try {
    verify();
    linkSync(tmp, file);
  } finally {
    try { unlinkSync(tmp); } catch { /* ignore cleanup failure */ }
  }
  verify();
  const published = privateFileBig(file, uid, BigInt(MAX_LEASE_BYTES));
  if (!published || published.dev !== tmpStat.dev || published.ino !== tmpStat.ino) {
    throw Error("Lease publication failed");
  }
}

function replaceLeaseAtomically(
  file: string,
  expectedDev: bigint,
  expectedIno: bigint,
  record: LeaseRecord,
  uid: number,
  verify: () => void,
): void {
  const { tmp, stat: tmpStat } = writeLeaseTemp(file, record, uid);
  let renamed = false;
  try {
    verify();
    const current = privateFileBig(file, uid, BigInt(MAX_LEASE_BYTES));
    if (!current || current.dev !== expectedDev || current.ino !== expectedIno) {
      throw Error("Lease changed");
    }
    renameSync(tmp, file);
    renamed = true;
  } finally {
    if (!renamed) {
      try { unlinkSync(tmp); } catch { /* ignore cleanup failure */ }
    }
  }
  verify();
  const published = privateFileBig(file, uid, BigInt(MAX_LEASE_BYTES));
  if (!published || published.dev !== tmpStat.dev || published.ino !== tmpStat.ino) {
    throw Error("Lease publication failed");
  }
}

export function inspectLease(config: Pairing, inspector?: ProcessInspector): LeaseInspection {
  return withPrivateConfigDir(config.path, (canonicalPath, uid) => {
    const file = canonicalPath + ".pid";
    const found = readLease(file, uid, config.savedHostId, canonicalPath, inspector);
    if (found.kind === "none") return { state: "stopped" };
    if (found.kind === "abandoned-empty") {
      return { state: "stopped", abandonedEmpty: { dev: found.dev, ino: found.ino } };
    }
    if (found.record.owner === "local-backoff") {
      return { state: "stopped", backoff: found.record };
    }
    const env = inspector ?? defaultInspector(uid);
    if (ownsLease(found.record, canonicalPath, env)) {
      return { state: "running", lease: found.record };
    }
    return { state: "stopped", stale: true };
  });
}

export function prepareLocalLease(config: Pairing, inspector?: ProcessInspector): void {
  withPrivateConfigDir(config.path, (canonicalPath, uid, verify) => {
    const file = canonicalPath + ".pid";
    const found = readLease(file, uid, config.savedHostId, canonicalPath, inspector);
    if (found.kind === "abandoned-empty") {
      unlinkAbandonedEmpty(file, uid, found.dev, found.ino, verify);
    } else if (found.kind === "record") {
      if (found.record.owner === "local-backoff") {
        unlinkVerifiedInode(file, uid, found.dev, found.ino, verify);
      } else {
        const env = inspector ?? defaultInspector(uid);
        if (ownsLease(found.record, canonicalPath, env)) {
          throw Error("Watcher already running");
        }
        unlinkVerifiedInode(file, uid, found.dev, found.ino, verify);
      }
    }
  });
}

export function acquireLocalLease(
  config: Pairing,
  pid: number,
  inspector?: ProcessInspector,
  expectedBackoffGeneration?: string,
): void {
  if (!Number.isSafeInteger(pid) || pid <= 1 || pid > 2147483647) throw Error("Invalid PID");
  withPrivateConfigDir(config.path, (canonicalPath, uid, verify) => {
    const file = canonicalPath + ".pid";
    const record: ProcessLeaseRecord = {
      v: 1,
      owner: "local",
      pid,
      savedHostId: config.savedHostId,
      configPath: canonicalPath,
    };
    if (expectedBackoffGeneration !== undefined) {
      const st = privateFileBig(file, uid, BigInt(MAX_LEASE_BYTES));
      if (!st || st.size === 0n) throw new BackoffCancelledError();
      const found = readLease(file, uid, config.savedHostId, canonicalPath, inspector);
      if (found.kind !== "record" || found.record.owner !== "local-backoff" ||
          found.record.generation !== expectedBackoffGeneration) {
        throw new BackoffCancelledError();
      }
      try {
        replaceLeaseAtomically(file, found.dev, found.ino, record, uid, verify);
      } catch (error) {
        if (error instanceof Error && error.message === "Lease changed") {
          throw new BackoffCancelledError();
        }
        throw error;
      }
      return;
    }
    const found = readLease(file, uid, config.savedHostId, canonicalPath, inspector);
    if (found.kind === "abandoned-empty") {
      unlinkAbandonedEmpty(file, uid, found.dev, found.ino, verify);
    } else if (found.kind === "record") {
      if (found.record.owner === "local-backoff") {
        unlinkVerifiedInode(file, uid, found.dev, found.ino, verify);
      } else {
        const env = inspector ?? defaultInspector(uid);
        if (ownsLease(found.record, canonicalPath, env)) {
          throw Error("Watcher already running");
        }
        unlinkVerifiedInode(file, uid, found.dev, found.ino, verify);
      }
    }
    publishLeaseAtomically(file, record, uid, verify);
  });
}

export function transitionLocalLeaseToBackoff(config: Pairing, pid: number, generation: string): boolean {
  if (!Number.isSafeInteger(pid) || pid <= 1 || pid > 2147483647 || !uuid(generation)) return false;
  try {
    return withPrivateConfigDir(config.path, (canonicalPath, uid, verify) => {
      const file = canonicalPath + ".pid";
      const st = privateFileBig(file, uid, BigInt(MAX_LEASE_BYTES));
      if (!st || st.size === 0n) return false;
      const found = readLease(file, uid, config.savedHostId, canonicalPath);
      if (found.kind !== "record" || found.record.owner !== "local" || found.record.pid !== pid) {
        return false;
      }
      const record: BackoffLeaseRecord = {
        v: 1,
        owner: "local-backoff",
        generation,
        savedHostId: config.savedHostId,
        configPath: canonicalPath,
      };
      replaceLeaseAtomically(file, found.dev, found.ino, record, uid, verify);
      return true;
    });
  } catch {
    return false;
  }
}

export function transitionBackoffLease(
  config: Pairing,
  expectedGeneration: string | null,
  nextGeneration: string,
  inspector?: ProcessInspector,
): boolean {
  if (!uuid(nextGeneration)) return false;
  try {
    return withPrivateConfigDir(config.path, (canonicalPath, uid, verify) => {
      const file = canonicalPath + ".pid";
      const record: BackoffLeaseRecord = {
        v: 1,
        owner: "local-backoff",
        generation: nextGeneration,
        savedHostId: config.savedHostId,
        configPath: canonicalPath,
      };
      if (expectedGeneration !== null) {
        const st = privateFileBig(file, uid, BigInt(MAX_LEASE_BYTES));
        if (!st || st.size === 0n) return false;
        const found = readLease(file, uid, config.savedHostId, canonicalPath, inspector);
        if (found.kind !== "record" || found.record.owner !== "local-backoff" ||
            found.record.generation !== expectedGeneration) {
          return false;
        }
        replaceLeaseAtomically(file, found.dev, found.ino, record, uid, verify);
        return true;
      }
      const found = readLease(file, uid, config.savedHostId, canonicalPath, inspector);
      if (found.kind === "abandoned-empty") {
        unlinkAbandonedEmpty(file, uid, found.dev, found.ino, verify);
      } else if (found.kind === "record") {
        if (found.record.owner === "local-backoff") return false;
        const env = inspector ?? defaultInspector(uid);
        if (ownsLease(found.record, canonicalPath, env)) return false;
        unlinkVerifiedInode(file, uid, found.dev, found.ino, verify);
      }
      publishLeaseAtomically(file, record, uid, verify);
      return true;
    });
  } catch {
    return false;
  }
}

export function hasOwnedLease(configPath: string, savedHostId: string, owner: ProcessLeaseOwner, pid: number): boolean {
  try {
    return withPrivateConfigDir(configPath, (canonicalPath, uid) => {
      const file = canonicalPath + ".pid";
      const st = privateFileBig(file, uid, BigInt(MAX_LEASE_BYTES));
      if (!st || st.size === 0n) return false;
      const found = readLease(file, uid, savedHostId, canonicalPath);
      return found.kind === "record" && found.record.owner === owner && found.record.pid === pid;
    });
  } catch {
    return false;
  }
}

export function hasBackoffLease(configPath: string, savedHostId: string, generation: string): boolean {
  try {
    return withPrivateConfigDir(configPath, (canonicalPath, uid) => {
      const file = canonicalPath + ".pid";
      const st = privateFileBig(file, uid, BigInt(MAX_LEASE_BYTES));
      if (!st || st.size === 0n) return false;
      const found = readLease(file, uid, savedHostId, canonicalPath);
      return found.kind === "record" && found.record.owner === "local-backoff" && found.record.generation === generation;
    });
  } catch {
    return false;
  }
}

export function releaseLease(configPath: string, savedHostId: string, owner: ProcessLeaseOwner, pid: number): void {
  try {
    withPrivateConfigDir(configPath, (canonicalPath, uid, verify) => {
      const file = canonicalPath + ".pid";
      const st = privateFileBig(file, uid, BigInt(MAX_LEASE_BYTES));
      if (!st || st.size === 0n) return;
      const found = readLease(file, uid, savedHostId, canonicalPath);
      if (found.kind === "record" && found.record.owner === owner && found.record.pid === pid) {
        unlinkVerifiedInode(file, uid, found.dev, found.ino, verify);
      }
    });
  } catch {
    // Best-effort lease release when directory or lease is already gone.
  }
}

export function releaseBackoffLease(configPath: string, savedHostId: string, generation: string): void {
  try {
    withPrivateConfigDir(configPath, (canonicalPath, uid, verify) => {
      const file = canonicalPath + ".pid";
      const st = privateFileBig(file, uid, BigInt(MAX_LEASE_BYTES));
      if (!st || st.size === 0n) return;
      const found = readLease(file, uid, savedHostId, canonicalPath);
      if (found.kind === "record" && found.record.owner === "local-backoff" && found.record.generation === generation) {
        unlinkVerifiedInode(file, uid, found.dev, found.ino, verify);
      }
    });
  } catch {
    // Best-effort backoff lease release when directory or lease is already gone.
  }
}

export async function stopExternalLease(
  config: Pairing,
  inspector?: ProcessInspector,
  target?: StopLeaseTarget,
): Promise<boolean> {
  const outcome = withPrivateConfigDir(config.path, (canonicalPath, uid, verify): { kind: "process"; pid: number } | { kind: "backoff" } | null => {
    const file = canonicalPath + ".pid";
    const found = readLease(file, uid, config.savedHostId, canonicalPath, inspector);
    if (target) {
      if (target.kind === "none") {
        if (found.kind === "none") return null;
        if (found.kind === "abandoned-empty") throw Error("Lease changed");
        if (found.record.owner === "local-backoff") throw Error("Watcher restarted");
        const env = inspector ?? defaultInspector(uid);
        if (ownsLease(found.record, canonicalPath, env)) throw Error("Watcher restarted");
        return null;
      }
      if (target.kind === "abandoned-empty") {
        if (found.kind === "none") return null;
        if (found.kind !== "abandoned-empty" || found.dev !== target.dev || found.ino !== target.ino) {
          throw Error("Lease changed");
        }
        unlinkAbandonedEmpty(file, uid, found.dev, found.ino, verify);
        return null;
      }
      if (target.kind === "stale") {
        if (found.kind === "none") return null;
        if (found.kind !== "record" || found.record.owner === "local-backoff") throw Error("Lease changed");
        const env = inspector ?? defaultInspector(uid);
        if (ownsLease(found.record, canonicalPath, env)) throw Error("Watcher restarted");
        unlinkVerifiedInode(file, uid, found.dev, found.ino, verify);
        return null;
      }
      // target.kind === "lease"
      if (found.kind === "none") return null;
      if (found.kind !== "record" || !sameLease(found.record, target.lease)) {
        throw Error("Lease changed");
      }
      if (found.record.owner === "local-backoff") {
        unlinkVerifiedInode(file, uid, found.dev, found.ino, verify);
        return { kind: "backoff" };
      }
      const env = inspector ?? defaultInspector(uid);
      const running = ownsLease(found.record, canonicalPath, env);
      unlinkVerifiedInode(file, uid, found.dev, found.ino, verify);
      return running ? { kind: "process", pid: found.record.pid } : null;
    }

    if (found.kind === "none") return null;
    if (found.kind === "abandoned-empty") {
      unlinkAbandonedEmpty(file, uid, found.dev, found.ino, verify);
      return null;
    }
    if (found.record.owner === "local-backoff") {
      unlinkVerifiedInode(file, uid, found.dev, found.ino, verify);
      return { kind: "backoff" };
    }
    const env = inspector ?? defaultInspector(uid);
    const running = ownsLease(found.record, canonicalPath, env);
    unlinkVerifiedInode(file, uid, found.dev, found.ino, verify);
    return running ? { kind: "process", pid: found.record.pid } : null;
  });
  if (!outcome) return false;
  if (outcome.kind === "backoff") return true;
  for (let i = 0; i < 40 && alive(outcome.pid, inspector); i++) await wait(100);
  if (alive(outcome.pid, inspector)) throw Error("Stop failed");
  return true;
}

export function removePairing(
  config: Pairing,
  machineId: string,
  revisionKey: Buffer | string,
  inspector?: ProcessInspector,
): void {
  const key = normalizeRevisionKey(revisionKey);
  withPrivateConfigDir(config.path, (canonicalPath, uid, verify) => {
    let current: Pairing;
    try {
      current = pairing(canonicalPath, uid, machineId, key);
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code === "ENOENT") throw new PairingChangedError();
      throw error;
    }
    if (current.savedHostId !== config.savedHostId || current.revision !== config.revision) {
      throw new PairingChangedError();
    }
    const pidFile = canonicalPath + ".pid";
    const found = readLease(pidFile, uid, config.savedHostId, canonicalPath, inspector);
    if (found.kind === "abandoned-empty") {
      unlinkAbandonedEmpty(pidFile, uid, found.dev, found.ino, verify);
    } else if (found.kind === "record") {
      if (found.record.owner === "local-backoff") throw Error("Watcher restarted");
      const env = inspector ?? defaultInspector(uid);
      if (ownsLease(found.record, canonicalPath, env)) throw Error("Watcher restarted");
      unlinkVerifiedInode(pidFile, uid, found.dev, found.ino, verify);
    }
    const script = canonicalPath + ".mjs";
    if (privateFile(script, uid)) {
      verify();
      unlinkSync(script);
    }
    const state = canonicalPath + ".state";
    if (privateFile(state, uid)) {
      verify();
      unlinkSync(state);
    }
    verify();
    unlinkSync(canonicalPath);
  });
}

function checkLease(path: string, expectedOwner: ProcessLeaseOwner): void {
  try {
    withPrivateConfigDir(path, (canonicalPath, uid) => {
      const st = privateFileBig(canonicalPath + ".pid", uid, BigInt(MAX_LEASE_BYTES));
      if (!st || st.size === 0n) process.exit(0);
      const name = basename(canonicalPath);
      if (!name.endsWith(".json")) process.exit(1);
      const savedHostId = name.slice(0, -5);
      const found = readLease(canonicalPath + ".pid", uid, savedHostId, canonicalPath);
      if (found.kind !== "record" || found.record.owner !== expectedOwner ||
          found.record.pid !== process.pid || !privateFile(canonicalPath, uid, MAX_CONFIG_BYTES)) {
        process.exit(0);
      }
    });
  } catch { process.exit(1); }
}

function install(config: Pairing, source: string, inspector?: ProcessInspector): number {
  return withPrivateConfigDir(config.path, (canonicalPath, uid, verify) => {
    const script = canonicalPath + ".mjs";
    const file = canonicalPath + ".pid";
    const temp = script + "." + randomUUID();
    privateFile(script, uid);
    const existing = readLease(file, uid, config.savedHostId, canonicalPath, inspector);
    if (existing.kind === "abandoned-empty") {
      unlinkAbandonedEmpty(file, uid, existing.dev, existing.ino, verify);
    } else if (existing.kind === "record") {
      if (existing.record.owner === "local-backoff") {
        unlinkVerifiedInode(file, uid, existing.dev, existing.ino, verify);
      } else {
        const env = inspector ?? defaultInspector(uid);
        if (ownsLease(existing.record, canonicalPath, env)) throw Error("Watcher already running");
        unlinkVerifiedInode(file, uid, existing.dev, existing.ino, verify);
      }
    }
    let spawned: ReturnType<typeof spawn> | null = null;
    try {
      writeFileSync(temp, source, { flag: "wx", mode: 0o600 });
      verify();
      const st = privateFile(temp, uid);
      renameSync(temp, script);
      const installed = privateFile(script, uid);
      if (!st || st.ino !== installed?.ino || st.dev !== installed.dev) throw Error("Installation failed");
      verify();
      const child = spawn(process.execPath, [script, canonicalPath, "--background"], {
        detached: true, stdio: "ignore", cwd: dirname(script),
        env: { HOME: homedir(), PATH: process.env.PATH },
      });
      spawned = child;
      child.on("error", () => undefined);
      if (!child.pid) throw Error("Start failed");
      const record: ProcessLeaseRecord = {
        v: 1,
        owner: "detached",
        pid: child.pid,
        savedHostId: config.savedHostId,
        configPath: canonicalPath,
      };
      publishLeaseAtomically(file, record, uid, verify);
      child.unref();
      return child.pid;
    } catch (error) {
      if (spawned?.pid) {
        try { spawned.kill("SIGTERM"); } catch { /* ignore */ }
      }
      verify();
      if (privateFile(temp, uid)) unlinkSync(temp);
      throw error;
    }
  });
}

interface Request {
  action: "status" | "start" | "stop" | "remove";
  machineId: string;
  expectedId: string | null;
  expectedRevision: string | null;
  revisionKey: string;
  source: string;
}

async function remote({ action, machineId, expectedId, expectedRevision, revisionKey, source }: Request) {
  const key = normalizeRevisionKey(revisionKey);
  const home = homedir();
  const config = discover(home, machineId, key);
  if (!config) {
    if (action !== "status") throw new PairingChangedError();
    return null;
  }
  const { path, savedHostId, backend, relayOrigin, revision } = config;
  if (action !== "status") {
    if (!expectedId || !expectedRevision || savedHostId !== expectedId || revision !== expectedRevision) {
      throw new PairingChangedError();
    }
  }
  if (action === "status") {
    const inspected = inspectLease(config);
    return { savedHostId, backend, relayOrigin, revision, running: inspected.state === "running" };
  }
  if (action === "stop") {
    await stopExternalLease(config);
    const latest = discover(home, machineId, key);
    if (!latest || latest.path !== path || latest.savedHostId !== expectedId || latest.revision !== expectedRevision) {
      throw new PairingChangedError();
    }
    const after = inspectLease(latest);
    if (after.state === "running" || after.backoff) throw Error("Watcher restarted");
    return { savedHostId, backend, relayOrigin, revision, running: false };
  }
  if (action === "remove") {
    await stopExternalLease(config);
    const latest = discover(home, machineId, key);
    if (!latest || latest.path !== path || latest.savedHostId !== expectedId || latest.revision !== expectedRevision) {
      throw new PairingChangedError();
    }
    removePairing(latest, machineId, key);
    return null;
  }
  // action === "start"
  const inspected = inspectLease(config);
  if (inspected.state === "running") {
    return { savedHostId, backend, relayOrigin, revision, running: true };
  }
  const latest = discover(home, machineId, key);
  if (!latest || latest.path !== path || latest.savedHostId !== expectedId || latest.revision !== expectedRevision) {
    throw new PairingChangedError();
  }
  const started = install(latest, source);
  await wait(350);
  try {
    const expectedLease: ProcessLeaseRecord = { v: 1, owner: "detached", pid: started, savedHostId, configPath: path };
    if (!ownsLease(expectedLease, path)) throw Error("Start failed");
  } catch {
    releaseLease(path, savedHostId, "detached", started);
    throw Error("Start failed");
  }
  return { savedHostId, backend, relayOrigin, revision, running: true };
}

// Only the stdin command supplies this binding. An installed file contains
// neither a command nor a pairing, and never receives credentials in argv.
declare const watcherRequest: Request;
if (process.argv[1] === "-" && typeof watcherRequest !== "undefined") {
  const [major = 0, minor = 0] = process.versions.node.split(".").map(Number);
  if (major < 22 || (major === 22 && minor < 13)) process.exitCode = 22;
  else {
    process.umask(0o077);
    remote(watcherRequest).then(
      result => process.stdout.write(JSON.stringify(result)),
      error => { process.exitCode = error instanceof PairingChangedError ? 23 : 1; },
    );
  }
} else if (
  isDirectEntry(import.meta.url) &&
  (process.argv[3] === "--background" || process.argv[3] === "--local") &&
  process.argv[2]
) {
  const config = process.argv[2];
  const expectedOwner: ProcessLeaseOwner = process.argv[3] === "--background" ? "detached" : "local";
  setInterval(() => checkLease(config, expectedOwner), 250).unref();
}
