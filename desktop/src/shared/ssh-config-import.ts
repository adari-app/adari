/** Only explicit Host aliases become candidates. Includes are supplied by the caller. */
export interface SshCandidate {
  alias: string;
  host: string;
  port: number;
  username?: string;
  proxyJump?: string;
  identityFile?: string;
  forwardAgent?: boolean;
}

export interface JumpHop {
  host: string;
  port: number;
  username?: string;
}

export function parseProxyJump(spec: string): JumpHop[] {
  if (!spec || spec.length > 2048) throw new Error("Invalid jump host.");
  const parts = spec.split(",");
  if (parts.length > 5) throw new Error("Use at most five jump hosts.");
  return parts.map((part) => {
    const match = /^(?:([A-Za-z0-9_][\w.-]*)@)?([A-Za-z0-9_][\w.-]*|\[[\da-fA-F:]*:[\da-fA-F:]+\])(?::(\d{1,5}))?$/.exec(part);
    const port = Number(match?.[3] ?? 22);
    if (!match || port < 1 || port > 65535) throw new Error("Enter jump hosts as [user@]host[:port], separated by commas.");
    return { host: match[2]!.replace(/^\[|\]$/g, ""), port, username: match[1] };
  });
}

export interface IncludeContext {
  readonly remaining: number;
  readonly excludedIdentities: ReadonlySet<string>;
}

export type IncludeEntry =
  | { readonly path: string; readonly text: string }
  | { readonly path: string; read(context: IncludeContext): string | null };

export interface ResolvedSshHost {
  readonly host: string;
  readonly port: number;
  readonly username?: string;
}

type Include = (pattern: string, context: IncludeContext) => readonly IncludeEntry[];
type Line = { key: string; words: string[]; included?: Line[] };
const aliasPattern = /^[\w][\w.-]*$/;
const safeHost = /^[\w][\w.:-]*$/;
const ipv6Host = /^[\da-fA-F:]*:[\da-fA-F:]+$/;
const safePath = /^(?:~\/|\/)?[\w./+@ -]+$/;

const MAX_INCLUDE_FILES = 128;

function matches(patterns: string[], alias: string): boolean {
  let positive = false;
  for (const raw of patterns) {
    const pattern = raw.replace(/^!/, "");
    if (!/^[\w.*?-]+$/.test(pattern)) continue;
    // Linear-space wildcard matching, without building a regex out of config data.
    let i = 0, j = 0, star = -1, retry = 0;
    while (i < alias.length) {
      if (pattern[j] === "?" || pattern[j]?.toLowerCase() === alias[i]!.toLowerCase()) { i++; j++; }
      else if (pattern[j] === "*") { star = j++; retry = i; }
      else if (star >= 0) { j = star + 1; i = ++retry; }
      else break;
    }
    if (i === alias.length && /^\**$/.test(pattern.slice(j))) {
      if (raw.startsWith("!")) return false;
      positive = true;
    }
  }
  return positive;
}

function collectValues(lines: Line[], alias: string): { values: Map<string, string>; declared: boolean } {
  const values = new Map<string, string>();
  let declared = false;
  function apply(block: Line[]): void {
    let active = true;
    for (const { key, words, included } of block) {
      if (key === "host") {
        active = matches(words, alias);
        if (active && words.some((word) => word.toLowerCase() === alias.toLowerCase())) declared = true;
      } else if (key === "match") active = false; // Never execute a Match condition.
      else if (active && included) apply(included);
      else if (active && !values.has(key)) values.set(key, words.length === 1 ? words[0]! : "");
    }
  }
  apply(lines);
  return { values, declared };
}

export function parseSshConfigWithResolver(
  text: string,
  include: Include = () => [],
): { candidates: SshCandidate[]; resolveHost: (name: string) => ResolvedSshHost } {
  const aliases = new Map<string, string>();
  const declaredIdentities = new Set<string>();
  let files = 0;
  function read(source: string, depth: number): Line[] {
    const parsed: { key: string; words: string[] }[] = [];
    for (const raw of source.split(/\r?\n/)) {
      const directive = /^\s*([a-z]+)(?:\s*=\s*|\s+)(.*)$/i.exec(raw);
      if (!directive) continue;
      const key = directive[1]!.toLowerCase();
      const words = (directive[2]!.match(/"[^"]*"|'[^']*'|[^\s#'"]+|#.*/g) ?? [])
        .filter((w) => !w.startsWith("#")).map((w) => w.replace(/^(['"])(.*)\1$/, "$2"));
      if (key === "identityfile") {
        for (const word of words) {
          if (word && word.toLowerCase() !== "none") declaredIdentities.add(word);
        }
      }
      parsed.push({ key, words });
    }
    const lines: Line[] = [];
    for (const { key, words } of parsed) {
      if (key === "include") {
        if (depth >= 5) continue;
        for (const pattern of words) {
          const remaining = MAX_INCLUDE_FILES - files;
          if (remaining <= 0) break;
          const entries = [...include(pattern, { remaining, excludedIdentities: declaredIdentities })]
            .sort((a, b) => a.path < b.path ? -1 : a.path > b.path ? 1 : 0);
          for (const file of entries) {
            if (files >= MAX_INCLUDE_FILES) break;
            const fileText = "read" in file
              ? file.read({ remaining: MAX_INCLUDE_FILES - files, excludedIdentities: declaredIdentities })
              : file.text;
            if (fileText === null) continue;
            files += 1;
            lines.push({ key, words: [], included: read(fileText, depth + 1) });
          }
        }
      } else if (key === "host" || key === "match" || ["hostname", "user", "port", "proxyjump", "identityfile", "forwardagent"].includes(key)) {
        if (key === "host") {
          for (const word of words) {
            if (aliasPattern.test(word) && !aliases.has(word.toLowerCase())) aliases.set(word.toLowerCase(), word);
          }
        }
        lines.push({ key, words });
      }
    }
    return lines;
  }
  const lines = read(text, 0);
  const candidates: SshCandidate[] = [];
  for (const alias of aliases.values()) {
    const { values, declared } = collectValues(lines, alias);
    const host = (values.get("hostname") ?? alias).replaceAll("%h", alias);
    const username = values.get("user");
    const rawPort = values.get("port") ?? "22";
    const port = Number(rawPort);
    if (!declared || !safeHost.test(host) || (username !== undefined && !aliasPattern.test(username)) ||
        !/^\d{1,5}$/.test(rawPort) || port < 1 || port > 65535) continue;
    const item: SshCandidate = { alias, host, port, username };
    const jump = values.get("proxyjump");
    if (jump !== undefined && jump.toLowerCase() !== "none") {
      try { parseProxyJump(jump); } catch { continue; }
      item.proxyJump = jump;
    }
    const identity = values.get("identityfile");
    if (identity && identity.toLowerCase() !== "none" && safePath.test(identity) && !identity.includes("PRIVATE KEY")) item.identityFile = identity;
    const forward = values.get("forwardagent")?.toLowerCase();
    if (forward === "yes" || forward === "no") item.forwardAgent = forward === "yes";
    candidates.push(item);
  }
  const resolveHost = (name: string): ResolvedSshHost => {
    const { values } = collectValues(lines, name);
    const rawHost = values.get("hostname");
    const expandedHost = rawHost !== undefined ? rawHost.replaceAll("%h", name) : name;
    const host = (safeHost.test(expandedHost) || ipv6Host.test(expandedHost)) ? expandedHost : name;
    const rawUser = values.get("user");
    const username = rawUser !== undefined && aliasPattern.test(rawUser) ? rawUser : undefined;
    const rawPort = values.get("port") ?? "22";
    const parsedPort = Number(rawPort);
    const port = /^\d{1,5}$/.test(rawPort) && parsedPort >= 1 && parsedPort <= 65535 ? parsedPort : 22;
    return { host, port, username };
  };
  return { candidates, resolveHost };
}

export function parseSshConfig(text: string, include: Include = () => []): SshCandidate[] {
  return parseSshConfigWithResolver(text, include).candidates;
}
