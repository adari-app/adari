// Which web addresses point at the machine that printed them (its own
// loopback), and the same address rewritten to reach that machine through a
// port forward on this one. An agent on another Mac that prints
// http://localhost:3000 means that Mac's port 3000, never this one's, so a
// click forwards the port over SSH and opens the rewritten address (link-router.ts).
//
// The rules are read by hand rather than by the platform's URL parser, so this
// file and Sources/HerdrKit/LoopbackURL.swift agree byte for byte (the WHATWG
// parser and Foundation's URL normalize differently). The same table of cases
// is tested on both sides (test/loopback-url.test.ts, LoopbackURLTests.swift).
// T3 Code's loopbackWebPort and forwardedUrl (apps/web/src/browser/useOpenInSystemBrowser.ts,
// apps/web/src/state/portForwards.ts) with its later fixes: *.localhost
// counts, and an explicit 127.0.0.1 or [::1] stays as printed.

/** The longest address read (src/shared/external-url.ts's limit). */
export const maxLoopbackUrlLength = 8_192;

/** How the printed host reads: a name, the IPv4 or IPv6 loopback as printed, another loopback form, or a wildcard. */
export type LoopbackHostKind = "name" | "ipv4" | "ipv6" | "ipv4-other" | "wildcard";

export interface LoopbackUrl {
  /** "http" or "https", lowercased. */
  readonly scheme: "http" | "https";
  /** The host exactly as printed (brackets kept for IPv6). */
  readonly host: string;
  readonly hostKind: LoopbackHostKind;
  /** The port printed, or the scheme's default (80, 443). */
  readonly port: number;
  /** Whether the address names its port. */
  readonly explicitPort: boolean;
  /** Everything after the host and port, byte for byte: path, query and fragment ("" when none). */
  readonly tail: string;
}

/** True for a byte the reader refuses anywhere in an address: a space, a control character or DEL. */
function isRefusedCode(code: number): boolean {
  return code <= 0x20 || code === 0x7f;
}

const schemePattern = /^(https?):\/\//i;
const portPattern = /^[0-9]{1,5}$/;
const octetPattern = /^(0|[1-9][0-9]{0,2})$/;
const labelPattern = /^[a-z0-9]([a-z0-9-]{0,61}[a-z0-9])?$/;

/** The four parts of a dotted-quad IPv4 address, or null. */
function ipv4Octets(text: string): number[] | null {
  const parts = text.split(".");
  if (parts.length !== 4) return null;
  const octets: number[] = [];
  for (const part of parts) {
    if (!octetPattern.test(part)) return null;
    const value = Number(part);
    if (value > 255) return null;
    octets.push(value);
  }
  return octets;
}

/** How a host (lowercased, brackets kept) reads as loopback, or null when it is not one. */
export function loopbackHostKind(host: string): LoopbackHostKind | null {
  const name = host.toLowerCase();
  if (name === "localhost" || name === "localhost.") return "name";
  if (name.endsWith(".localhost") || name.endsWith(".localhost.")) {
    const trimmed = name.endsWith(".") ? name.slice(0, -1) : name;
    const labels = trimmed.split(".");
    return labels.every((label) => labelPattern.test(label)) ? "name" : null;
  }
  if (name === "0.0.0.0") return "wildcard";
  const octets = ipv4Octets(name);
  if (octets !== null) {
    if (octets[0] !== 127) return null;
    return name === "127.0.0.1" ? "ipv4" : "ipv4-other";
  }
  if (name === "[::1]" || name === "[0:0:0:0:0:0:0:1]") return "ipv6";
  if (name === "[::]" || name === "[0:0:0:0:0:0:0:0]") return "wildcard";
  if (name.startsWith("[::ffff:") && name.endsWith("]")) {
    const inner = name.slice("[::ffff:".length, -1);
    if (inner === "0:0" || inner === "0.0.0.0") return "wildcard";
    const mapped = ipv4Octets(inner);
    if (mapped !== null && mapped[0] === 127) return "ipv4-other";
  }
  return null;
}

/**
 * The address read as a loopback web address: http or https, a loopback or wildcard host, a port from 1 to 65535
 * (or the scheme's default). Null for anything else: another scheme (file:, javascript:, ssh:), another host, a
 * bad or zero port, credentials, an escape or a character past ASCII in the host part, a space or control
 * character anywhere, or too long.
 */
export function parseLoopbackUrl(candidate: string): LoopbackUrl | null {
  if (typeof candidate !== "string" || candidate.length > maxLoopbackUrlLength) return null;
  for (let index = 0; index < candidate.length; index += 1) {
    if (isRefusedCode(candidate.charCodeAt(index))) return null;
  }
  const scheme = schemePattern.exec(candidate);
  if (scheme === null) return null;
  const rest = candidate.slice(scheme[0].length);
  let end = rest.length;
  for (const stop of ["/", "?", "#"]) {
    const at = rest.indexOf(stop);
    if (at !== -1 && at < end) end = at;
  }
  const authority = rest.slice(0, end);
  const tail = rest.slice(end);
  // Printable ASCII only (so lowercasing is ASCII's on every platform), and no credentials or escapes.
  if (authority.length === 0 || /[^\x21-\x7e]/.test(authority) || /[@\\%]/.test(authority)) return null;
  let host: string;
  let portText: string | null = null;
  if (authority.startsWith("[")) {
    const close = authority.indexOf("]");
    if (close === -1) return null;
    host = authority.slice(0, close + 1);
    const after = authority.slice(close + 1);
    if (after.length > 0) {
      if (!after.startsWith(":")) return null;
      portText = after.slice(1);
    }
  } else {
    const colon = authority.indexOf(":");
    host = colon === -1 ? authority : authority.slice(0, colon);
    if (colon !== -1) portText = authority.slice(colon + 1);
    if (host.includes("[") || host.includes("]")) return null;
  }
  const hostKind = loopbackHostKind(host);
  if (hostKind === null) return null;
  const lowerScheme = scheme[1]!.toLowerCase() === "https" ? "https" : "http";
  let port = lowerScheme === "https" ? 443 : 80;
  if (portText !== null) {
    if (!portPattern.test(portText)) return null;
    port = Number(portText);
    if (port < 1 || port > 65_535) return null;
  }
  return { scheme: lowerScheme, host, hostKind, port, explicitPort: portText !== null, tail };
}

/** The port a loopback web address reaches (explicit or the scheme's default), or null when it is not one. */
export function loopbackWebPort(candidate: string): number | null {
  return parseLoopbackUrl(candidate)?.port ?? null;
}

/**
 * The host the forwarded address names: a name, 127.0.0.1 and [::1] as printed (cookies, OAuth redirect lists and
 * dev-server host checks name them), another IPv4 loopback form as 127.0.0.1 (the forward listens there), and a
 * wildcard as localhost (a browser cannot open 0.0.0.0 or [::]).
 */
export function forwardedHost(url: LoopbackUrl): string {
  switch (url.hostKind) {
    case "name":
    case "ipv4":
    case "ipv6":
      return url.host;
    case "ipv4-other":
      return "127.0.0.1";
    case "wildcard":
      return "localhost";
  }
}

/**
 * The address rewritten to reach the forward at `localPort` on this machine: the scheme lowercased, the host as
 * forwardedHost says, the new port, and the path, query and fragment byte for byte. Null when `candidate` is not a
 * loopback web address or the port is not 1 to 65535.
 */
export function forwardedLoopbackUrl(candidate: string | LoopbackUrl, localPort: number): string | null {
  const url = typeof candidate === "string" ? parseLoopbackUrl(candidate) : candidate;
  if (url === null || !Number.isInteger(localPort) || localPort < 1 || localPort > 65_535) return null;
  return `${url.scheme}://${forwardedHost(url)}:${localPort}${url.tail}`;
}

/**
 * Whether a hostname the platform's URL parser produced names this machine's loopback or a wildcard. A guard for
 * an address the strict reader above refuses but a browser would still send to loopback (127.1, an IPv4-mapped
 * address in hex): such a link is never opened on this machine as if it were the other's.
 */
export function looksLikeLoopbackHostname(hostname: string): boolean {
  const name = hostname.toLowerCase().replace(/^\[|\]$/g, "");
  if (name === "localhost" || name.endsWith(".localhost") || name === "localhost." || name.endsWith(".localhost.")) return true;
  if (
    name === "::1" ||
    name === "::" ||
    name === "0.0.0.0" ||
    name === "::ffff:0:0" ||
    name === "::ffff:0.0.0.0" ||
    name.startsWith("::ffff:7f") ||
    name.startsWith("::ffff:127.")
  ) return true;
  if (/^0+(:0+){7}$/.test(name) || /^0+(:0+){6}:0*1$/.test(name)) return true;
  return name.startsWith("127.");
}

/** The toast's words for a live forward: "Forwarded mini:3000 to localhost:3000". */
export function forwardedText(forward: { readonly hostLabel: string; readonly remotePort: number; readonly localPort: number }): string {
  return `Forwarded ${forward.hostLabel}:${forward.remotePort} to localhost:${forward.localPort}`;
}
