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

export const pairingByteLimit = 1200;
export const pairingMachineLimit = 8;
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
 * True only when a direct SSH pairing target (no ProxyJump) positively matches one of This Mac's
 * verified phone-reachable local addresses or hostnames.
 */
export function isThisMacPairingHost(
  rawHost: string,
  proxyJump: string | undefined,
  localAddresses: readonly string[],
): boolean {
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

function normalize(input: unknown, mode: "encode" | "decode"): PairingPayload | null {
  if (!record(input, ["machines", "v"]) || input.v !== 1 || !Array.isArray(input.machines)
    || !input.machines.length || input.machines.length > pairingMachineLimit) return null;
  const machines: PairingMachine[] = [];
  for (const item of input.machines) {
    const checked = machine(item, mode);
    if (!checked) return null;
    machines.push(checked);
  }
  return { machines, v: 1 };
}

function wirePayload(payload: PairingPayload): unknown {
  // Construct fresh wire objects in the same sorted key order as Swift's JSONEncoder.
  return {
    machines: payload.machines.map((item) => ({
      backend: item.backend,
      host: item.host,
      hostKeyFp: item.hostKeyFp,
      label: item.label,
      port: item.port === 22 ? undefined : item.port,
      proxyJump: item.proxyJump,
      routes: item.routes,
      ...(item.terminalTransport === "moshAuto" ? { t: "moshAuto" } : {}),
      user: item.user,
    })),
    v: 1,
  };
}

function base64url(binary: string): string {
  return btoa(binary).replaceAll("+", "-").replaceAll("/", "_").replace(/=+$/, "");
}

export function pairingPreview(input: PairingPayload): { uri: string | null; bytes: number } | null {
  const payload = normalize(input, "encode");
  if (!payload) return null;
  const data = new TextEncoder().encode(JSON.stringify(wirePayload(payload)));
  const bytes = prefix.length + Math.ceil(data.length * 4 / 3);
  return { bytes, uri: bytes <= pairingByteLimit ? prefix + base64url(String.fromCharCode(...data)) : null };
}

export function encodePairing(input: PairingPayload): string | null {
  return pairingPreview(input)?.uri ?? null;
}

export function decodePairing(uri: string): PairingPayload | null {
  if (typeof uri !== "string" || uri.length > 1600 || uri.length > pairingByteLimit || !uri.startsWith(prefix)) return null;
  const encoded = uri.slice(prefix.length);
  if (!/^[a-zA-Z0-9_-]+$/.test(encoded)) return null;
  try {
    const binary = atob(encoded.replaceAll("-", "+").replaceAll("_", "/"));
    if (base64url(binary) !== encoded) return null;
    const data = Uint8Array.from(binary, c => c.charCodeAt(0));
    return normalize(JSON.parse(new TextDecoder("utf-8", { fatal: true }).decode(data)), "decode");
  } catch {
    return null;
  }
}
