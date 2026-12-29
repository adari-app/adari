import type { HostSettings } from "./ipc-contract";
import { isMachineBackendPreference, type MachineBackendPreference } from "./backends/types";
import { loopbackHostKind } from "./loopback-url";

export type PairingTerminalTransport = "ssh" | "moshAuto";

export interface PairingMachine {
  readonly label: string;
  readonly host: string;
  readonly port?: number;
  readonly user: string;
  readonly backend: MachineBackendPreference;
  readonly routes?: readonly string[];
  readonly proxyJump?: string;
  readonly hostKeyFp?: string;
  readonly terminalTransport?: PairingTerminalTransport;
}

export interface PairingPayload {
  readonly v: 1;
  readonly machines: readonly PairingMachine[];
}

export interface PairingPayloadV2 {
  readonly exp: number;
  readonly k: string;
  readonly machines: readonly PairingMachine[];
  readonly pid: string;
  readonly v: 2;
}

export type PairingAny = PairingPayload | PairingPayloadV2;
export const pairingV2ByteLimit = 1600;
export const pairingByteLimit = 1200;
export const pairingMachineLimit = 8;
const prefixV2 = "adari://pair?v=2&p=";
const prefix = "adari://pair?v=1&p=";
const encodeFields = ["backend", "host", "hostKeyFp", "label", "port", "proxyJump", "routes", "terminalTransport", "user"];
const decodeFields = ["backend", "host", "hostKeyFp", "label", "port", "proxyJump", "routes", "t", "terminalTransport", "user"];

function record(value: unknown, allowed: string[]): value is Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value)
    && Object.keys(value).every(key => allowed.includes(key));
}

function clean(value: unknown, limit: number): string | null {
  if (typeof value !== "string" || /[\p{Cc}\p{Cs}\p{Zl}\p{Zp}]|-----BEGIN .*PRIVATE KEY/iu.test(value)) return null;
  const trimmed = value.trim();
  return trimmed && Array.from(trimmed).length <= limit ? trimmed : null;
}

function address(value: unknown): string | null {
  const host = clean(value, 253);
  if (!host) return null;
  if (host.includes(":")) {
    if (!/^[a-fA-F0-9:.]+$/.test(host)) return null;
    try {
      new URL("http://[" + host + "]/");
      return host;
    } catch {
      return null;
    }
  }
  const parts = host.split(".");
  if (/^[0-9.]+$/.test(host) && parts.length > 1) {
    return parts.length === 4 && parts.every(p => /^(0|[1-9]\d{0,2})$/.test(p) && +p <= 255) ? host : null;
  }
  return parts.every(p => /^[a-z0-9](?:[a-z0-9-]{0,61}[a-z0-9])?$/i.test(p)) ? host : null;
}

function validPort(port: unknown): port is number {
  return typeof port === "number" && Number.isInteger(port) && port >= 1 && port <= 65535;
}

// A single [user@]host[:port] hop, with brackets around an IPv6 literal.
export function pairingJumpHost(value: unknown): string | null {
  if (typeof value !== "string" || /\s/.test(value)) return null;
  const match = /^(?:[a-z0-9_][a-z0-9_.-]{0,63}@)?(?:\[([a-f0-9:.]+)\]|([a-z0-9.-]+))(?::([0-9]{1,5}))?$/i.exec(value);
  if (!match || (match[1] && !match[1].includes(":"))) return null;
  const host = address(match[1] ?? match[2]);
  if (!host || (match[3] && !validPort(Number(match[3])))) return null;
  return host;
}

function validJump(value: unknown): value is string {
  return pairingJumpHost(value) !== null;
}

/** True when a host literal or name points to a remote address (not local, loopback, or wildcard, including IPv4-mapped forms). */
export function isRemotePairingHost(rawHost: string): boolean {
  const host = rawHost.trim().replace(/^\[([a-f0-9:.]+)\]$/i, "$1");
  if (!host || host.toLowerCase() === "local") return false;
  const literal = host.includes(":") ? `[${host}]` : host;
  try {
    const canonical = new URL(`http://${literal}/`).hostname;
    if (loopbackHostKind(canonical) !== null) return false;
    if (/^\[::ffff:(?:7f[0-9a-f]{2}:[0-9a-f]{1,4}|0:0)\]$/.test(canonical)) return false;
    return true;
  } catch {
    return false;
  }
}

/** Canonicalizes a remote pairing host for equality matching (lowercase, stripped brackets and trailing dot). */
export function normalizePairingHost(rawHost: string): string | null {
  const host = rawHost.trim().replace(/^\[([a-f0-9:.]+)\]$/i, "$1").replace(/\.$/, "");
  if (!host || !isRemotePairingHost(host)) return null;
  const literal = host.includes(":") ? `[${host}]` : host;
  try {
    const canonical = new URL(`http://${literal}/`).hostname.toLowerCase();
    return canonical.replace(/^\[([a-f0-9:.]+)\]$/, "$1");
  } catch {
    return null;
  }
}

/**
 * True only when a direct SSH pairing target on the built-in SSH port (22, no ProxyJump)
 * positively matches one of This Mac's verified phone-reachable local addresses or hostnames.
 */
export function isThisMacPairingHost(
  rawHost: string,
  proxyJump: string | undefined,
  localAddresses: readonly string[],
  port?: number,
): boolean {
  if (port !== undefined && port !== 22) return false;
  if (proxyJump !== undefined && proxyJump.trim() !== "") return false;
  if (localAddresses.length === 0) return false;
  const target = normalizePairingHost(rawHost);
  if (target === null) return false;
  for (const candidate of localAddresses) {
    const normalized = normalizePairingHost(candidate);
    if (normalized !== null && normalized === target) return true;
  }
  return false;
}

function isSafeTransportString(value: string): boolean {
  return !/[\p{Cc}\p{Cs}\p{Zl}\p{Zp}]|-----BEGIN .*PRIVATE KEY/iu.test(value);
}

interface ParsedTransportValue {
  readonly kind: "string" | "scalar";
  readonly key: string;
  readonly transport: PairingTerminalTransport;
}

function parseTransportValue(value: unknown): ParsedTransportValue | null {
  if (typeof value === "string") {
    if (!isSafeTransportString(value)) return null;
    const trimmed = value.trim();
    return { kind: "string", key: trimmed, transport: trimmed === "moshAuto" ? "moshAuto" : "ssh" };
  }
  if (value === null || typeof value === "number" || typeof value === "boolean") {
    return { kind: "scalar", key: `${typeof value}:${String(value)}`, transport: "ssh" };
  }
  // Reject nested objects/arrays or any container carrying unchecked data.
  return null;
}

function machine(input: unknown, mode: "encode" | "decode"): PairingMachine | null {
  if (!record(input, mode === "encode" ? encodeFields : decodeFields)) return null;
  const { backend, port, hostKeyFp, proxyJump } = input;
  const label = clean(input.label, 64);
  const user = clean(input.user, 64);
  const host = address(input.host);
  if (!label || !user || /[\s@:]/.test(user) || !host || !isMachineBackendPreference(backend)) return null;
  if (port !== undefined && !validPort(port)) return null;
  if (proxyJump !== undefined && !validJump(proxyJump)) return null;
  if (hostKeyFp !== undefined && (typeof hostKeyFp !== "string" || !/^SHA256:[A-Za-z0-9+/]{42}[AEIMQUYcgkosw048]$/.test(hostKeyFp))) return null;
  let routes: string[] | undefined;
  if (input.routes !== undefined) {
    if (!Array.isArray(input.routes) || input.routes.length > 3) return null;
    routes = [];
    for (const route of input.routes) {
      const checked = address(route);
      if (!checked) return null;
      routes.push(checked);
    }
  }
  let terminalTransport: PairingTerminalTransport | undefined;
  if (mode === "encode") {
    const rawTransport = input.terminalTransport;
    if (rawTransport !== undefined) {
      if (rawTransport !== "ssh" && rawTransport !== "moshAuto") return null;
      if (rawTransport === "moshAuto") terminalTransport = "moshAuto";
    }
  } else {
    const hasT = Object.prototype.hasOwnProperty.call(input, "t");
    const hasLong = Object.prototype.hasOwnProperty.call(input, "terminalTransport");
    const parsedT = hasT ? parseTransportValue(input.t) : null;
    const parsedLong = hasLong ? parseTransportValue(input.terminalTransport) : null;
    if ((hasT && parsedT === null) || (hasLong && parsedLong === null)) return null;
    if (parsedT !== null && parsedLong !== null) {
      if (parsedT.kind !== parsedLong.kind || parsedT.key !== parsedLong.key) return null;
    }
    const resolved = parsedT ?? parsedLong;
    if (resolved?.transport === "moshAuto") terminalTransport = "moshAuto";
  }
  const normalized: PairingMachine = {
    backend,
    host,
    hostKeyFp,
    label,
    port: port === 22 ? undefined : port,
    proxyJump,
    routes,
    ...(terminalTransport === "moshAuto" ? { terminalTransport: "moshAuto" as const } : {}),
    user,
  };
  return normalized;
}

function normalize(input: unknown, version: 1 | 2, mode: "encode" | "decode"): PairingAny | null {
  const fields = version === 1 ? ["machines", "v"] : ["exp", "k", "machines", "pid", "v"];
  if (!record(input, fields) || input.v !== version || !Array.isArray(input.machines)
    || !input.machines.length || input.machines.length > pairingMachineLimit) return null;
  const machines: PairingMachine[] = [];
  for (const item of input.machines) {
    const checked = machine(item, mode);
    if (!checked) return null;
    machines.push(checked);
  }
  if (version === 1) return { machines, v: 1 };
  const { exp, k, pid } = input;
  if (typeof exp !== "number" || !Number.isSafeInteger(exp) || exp <= 0
    || typeof pid !== "string" || !/^[a-f0-9]{16,32}$/.test(pid)
    || typeof k !== "string" || !/^[A-Za-z0-9_-]{43}$/.test(k) || k.includes("-----BEGIN")
    || decodeBytes(k)?.length !== 32) return null;
  return { exp, k, machines, pid, v: 2 };
}

function wirePayload(payload: PairingAny): unknown {
  // Fresh objects preserve Swift's sorted keys, including the short transport tag.
  const machines = payload.machines.map((item) => ({
    backend: item.backend,
    host: item.host,
    hostKeyFp: item.hostKeyFp,
    label: item.label,
    port: item.port === 22 ? undefined : item.port,
    proxyJump: item.proxyJump,
    routes: item.routes,
    ...(item.terminalTransport === "moshAuto" ? { t: "moshAuto" } : {}),
    user: item.user,
  }));
  if (payload.v === 1) return { machines, v: 1 };
  return { exp: payload.exp, k: payload.k, machines, pid: payload.pid, v: 2 };
}

function base64url(binary: string): string {
  return btoa(binary).replaceAll("+", "-").replaceAll("/", "_").replace(/=+$/, "");
}

export function pairingPreview(input: PairingPayload): { uri: string | null; bytes: number } | null {
  return preview(input, 1);
}

function preview(input: PairingAny, version: 1 | 2) {
  const payload = normalize(input, version, "encode");
  if (!payload) return null;
  const data = new TextEncoder().encode(JSON.stringify(wirePayload(payload)));
  const head = version === 1 ? prefix : prefixV2;
  const limit = version === 1 ? pairingByteLimit : pairingV2ByteLimit;
  const bytes = head.length + Math.ceil(data.length * 4 / 3);
  return { bytes, uri: bytes <= limit ? head + base64url(String.fromCharCode(...data)) : null };
}

export function encodePairing(input: PairingPayload): string | null {
  return pairingPreview(input)?.uri ?? null;
}

export function encodePairingV2(input: PairingPayloadV2): string | null {
  return preview(input, 2)?.uri ?? null;
}

function decodeBytes(encoded: string): Uint8Array | null {
  if (!/^[a-zA-Z0-9_-]+$/.test(encoded)) return null;
  try {
    const binary = atob(encoded.replaceAll("-", "+").replaceAll("_", "/"));
    return base64url(binary) === encoded ? Uint8Array.from(binary, c => c.charCodeAt(0)) : null;
  } catch {
    return null;
  }
}

export function decodePairingAny(uri: string): PairingAny | null {
  if (typeof uri !== "string" || uri.length > pairingV2ByteLimit) return null;
  const version = uri.startsWith(prefixV2) ? 2 : uri.startsWith(prefix) && uri.length <= pairingByteLimit ? 1 : null;
  if (!version) return null;
  const data = decodeBytes(uri.slice(version === 1 ? prefix.length : prefixV2.length));
  if (!data) return null;
  try {
    return normalize(JSON.parse(new TextDecoder("utf-8", { fatal: true }).decode(data)), version, "decode");
  } catch {
    return null;
  }
}

export function decodePairing(uri: string): PairingPayload | null {
  const payload = decodePairingAny(uri);
  return payload?.v === 1 ? payload : null;
}

export function decodePairingV2(uri: string): PairingPayloadV2 | null {
  const payload = decodePairingAny(uri);
  return payload?.v === 2 ? payload : null;
}

export function savedPairingMachine(settings: Pick<HostSettings,
  "name" | "username" | "port" | "host" | "backendPreference" | "proxyJump" | "hostKeyFp"> | null): PairingMachine | null {
  if (!settings) return null;
  const { name, username, port, backendPreference } = settings;
  const host = settings.host.trim().replace(/^\[([a-f0-9:.]+)\]$/i, "$1");
  const proxyJump = settings.proxyJump?.trim() || undefined;
  const machine: PairingMachine = {
    label: name, host, port, user: username, backend: backendPreference ?? "auto",
    ...(settings.hostKeyFp ? { hostKeyFp: settings.hostKeyFp } : {}),
    ...(proxyJump ? { proxyJump } : {}),
  };
  if (!pairingPreview({ v: 1, machines: [machine] }) || !isRemotePairingHost(host)) return null;
  if (proxyJump !== undefined) {
    const jumpHost = pairingJumpHost(proxyJump);
    if (jumpHost === null || !isRemotePairingHost(jumpHost)) return null;
  }
  return machine;
}

/**
 * Returns an actionable reason when a machine cannot complete Instant (v=2) auto-pairing on iOS,
 * or null when the machine meets the direct pinned Herdr/Auto requirements.
 */
export function instantPairingIneligibleReason(machine: PairingMachine): string | null {
  if (machine.proxyJump !== undefined && machine.proxyJump.trim() !== "") {
    return "SSH ProxyJump is not supported for Instant pairing yet. Use Address only.";
  }
  if (machine.backend === "tmux") {
    return "tmux backend is not supported for Instant pairing yet. Use Address only.";
  }
  if (machine.backend === "ssh") {
    return "Plain SSH backend is not supported for Instant pairing yet. Use Address only.";
  }
  if (!machine.hostKeyFp) {
    return "Trust this machine's SSH host key before using Instant pairing.";
  }
  return null;
}

/** Projects This Mac to its primary address without alternate routes for Address-only (v=1) links. */
export function pairingV1Machine(machine: PairingMachine, isThisMac: boolean): PairingMachine {
  if (!isThisMac || machine.routes === undefined) return machine;
  const { routes: _omitted, ...primaryOnly } = machine;
  return primaryOnly;
}

export interface CoalescablePairingEntry {
  readonly id: string;
  readonly machine: PairingMachine;
  readonly isThisMac?: boolean;
  readonly moshInstalled?: boolean;
}

export function pairingAccountKeys(
  entry: Pick<CoalescablePairingEntry, "id" | "machine" | "isThisMac">,
  localAddresses: readonly string[],
  localUser?: string,
): string[] {
  const user = entry.machine.user.trim();
  const port = entry.machine.port ?? 22;
  const keys: string[] = [];
  if (entry.machine.hostKeyFp) {
    keys.push(`fp:${entry.machine.hostKeyFp}\0${user}`);
  }
  const isBuiltInThisMac = entry.id === "this-mac" || entry.isThisMac === true;
  const matchesLocalSelfAddress = port === 22
    && (localUser === undefined || user === localUser)
    && isThisMacPairingHost(entry.machine.host, entry.machine.proxyJump, localAddresses, port);
  if (isBuiltInThisMac || matchesLocalSelfAddress) {
    keys.push(`local:${user}`);
  }
  const normalizedHost = normalizePairingHost(entry.machine.host);
  if (normalizedHost !== null) {
    const jump = entry.machine.proxyJump?.trim() ?? "";
    keys.push(`ep:${normalizedHost}\0${port}\0${jump}\0${user}`);
  }
  return keys;
}

function hasConflictingHostKeyFp(a: string | undefined, b: string | undefined): boolean {
  return Boolean(a && b && a !== b);
}

/**
 * Deduplicates verified aliases pointing to the same machine account (pinned hostKeyFp + user,
 * verified This Mac built-in port 22 local addresses + local user, or identical endpoint + user)
 * while preserving distinct verified host keys, non-22 forwarded SSH servers without a matching
 * pin, distinct users on the same host, and distinct hosts.
 */
export function coalescePairingEntries<T extends CoalescablePairingEntry>(
  entries: readonly T[],
  localAddresses: readonly string[] = [],
  prefer?: (candidate: T, existing: T) => boolean,
): T[] {
  const effectiveLocalAddresses: string[] = [...localAddresses];
  let localUser: string | undefined;
  for (const entry of entries) {
    if (entry.id === "this-mac" || entry.isThisMac === true) {
      effectiveLocalAddresses.push(entry.machine.host);
      if (entry.machine.routes) effectiveLocalAddresses.push(...entry.machine.routes);
      if (localUser === undefined) localUser = entry.machine.user.trim();
    }
  }
  const kept: T[] = [];
  const groupFps: Array<string | undefined> = [];
  const keyToIndices = new Map<string, number[]>();
  const registerKeys = (keys: readonly string[], index: number) => {
    for (const key of keys) {
      const list = keyToIndices.get(key);
      if (!list) keyToIndices.set(key, [index]);
      else if (!list.includes(index)) list.push(index);
    }
  };
  for (const entry of entries) {
    const keys = pairingAccountKeys(entry, effectiveLocalAddresses, localUser);
    let existingIndex: number | undefined;
    for (const key of keys) {
      const candidates = keyToIndices.get(key);
      if (!candidates) continue;
      for (const idx of candidates) {
        if (!hasConflictingHostKeyFp(entry.machine.hostKeyFp, groupFps[idx])) {
          existingIndex = idx;
          break;
        }
      }
      if (existingIndex !== undefined) break;
    }
    if (existingIndex === undefined) {
      const nextIndex = kept.length;
      kept.push(entry);
      groupFps.push(entry.machine.hostKeyFp);
      registerKeys(keys, nextIndex);
    } else {
      const existing = kept[existingIndex]!;
      const shouldReplace = existing.id !== "this-mac"
        && (entry.id === "this-mac" || (prefer ? prefer(entry, existing) : false));
      const winner = shouldReplace ? entry : existing;
      const mergedMosh = winner.moshInstalled === true || existing.moshInstalled === true || entry.moshInstalled === true;
      kept[existingIndex] = mergedMosh && winner.moshInstalled !== true
        ? { ...winner, moshInstalled: true }
        : winner;
      if (!groupFps[existingIndex] && entry.machine.hostKeyFp) {
        groupFps[existingIndex] = entry.machine.hostKeyFp;
      }
      registerKeys(keys, existingIndex);
    }
  }
  return kept;
}
