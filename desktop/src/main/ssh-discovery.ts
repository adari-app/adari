import { execFile } from "node:child_process";
import { lstatSync, readFileSync, readdirSync, realpathSync, statSync } from "node:fs";
import { homedir, userInfo } from "node:os";
import { basename, dirname, join, matchesGlob, resolve } from "node:path";
import type { DiscoveryResult, DiscoverySource } from "../shared/ipc-contract";
import {
  parseProxyJump,
  parseSshConfig,
  parseSshConfigWithResolver,
  type ResolvedSshHost,
  type SshCandidate,
} from "../shared/ssh-config-import";
import { parseTailscaleStatus } from "../shared/tailscale-discovery";

type Runner = (file: string, args: string[], timeout: number, input?: string) => Promise<string>;
interface Options {
  home?: string;
  username?: string;
  read?: (path: string) => string;
  run?: Runner;
  refine?: boolean;
  showAll?: boolean;
}
// Enforce the batch deadline even for an injected runner that never resolves.
function bounded(run: Runner): Runner {
  return (file, args, timeout, input) => new Promise((resolve, reject) => {
    const timer = setTimeout(() => reject(new Error("Discovery timed out.")), timeout);
    void run(file, args, timeout, input).then(resolve, reject).finally(() => clearTimeout(timer));
  });
}

const execute: Runner = (file, args, timeout, input) => new Promise((accept, reject) => {
  const process = execFile(file, args, { timeout, killSignal: "SIGKILL", maxBuffer: 4_194_304 }, (error, output) =>
    error ? reject(new Error("Discovery failed.")) : accept(output));
  process.stdin?.on("error", () => {}).end(input);
});

const MAX_INCLUDE_FILES = 128;

const blockedIncludeBasename =
  /^(?:id_|authorized_keys|known_hosts|environment$|rc$)|\.(?:pem|key|p12|pfx|ppk|pub|crt|cer|der|p8|pk8|pkcs8|pkcs12|pkcs7|p7b|jks|keystore|kdbx|asc|gpg|pgp|ovpn|sec|priv)$|(?:^|[._-])(?:private[_-]?key|privkey|keypair|passphrase|secret|credential)(?:$|[._-])|(?:_rsa|_ed25519|_ecdsa|_dsa|_sk)$/i;

const identifiableConfigBasename = /^(?:config|ssh_config|sshconfig)$|\.(?:conf|cfg|config|ssh|sshconfig)$/i;

function isBlockedIncludeBasename(name: string): boolean {
  return !name || blockedIncludeBasename.test(name);
}

function isIdentifiableConfigBasename(name: string): boolean {
  return Boolean(name) && identifiableConfigBasename.test(name);
}

function tryRealpath(path: string): string | null {
  try {
    return realpathSync(path);
  } catch {
    return null;
  }
}

function compileTokenPattern(resolvedPath: string): RegExp {
  let out = "^";
  for (let i = 0; i < resolvedPath.length; i += 1) {
    const ch = resolvedPath[i]!;
    if (ch === "%" && i + 1 < resolvedPath.length) {
      const next = resolvedPath[i + 1]!;
      if (next === "%") {
        out += "%";
        i += 1;
        continue;
      }
      if (/[A-Za-z]/.test(next)) {
        out += next === "d" ? ".+" : "[^/]+";
        i += 1;
        continue;
      }
    }
    out += ch.replace(/[.+?^${}()|[\]\\*]/g, "\\$&");
  }
  out += "$";
  return new RegExp(out);
}

interface ExcludedIdentityMatchers {
  readonly logical: Set<string>;
  readonly canonical: Set<string>;
  readonly tokenPatterns: RegExp[];
}

function configCandidates(
  home: string,
  read: (path: string) => string,
): { candidates: SshCandidate[]; resolveHost: (name: string) => ResolvedSshHost } {
  const directory = join(home, ".ssh");
  const mainConfigPath = resolve(directory, "config");
  const mainCanonical = tryRealpath(mainConfigPath);
  const usingRealFs = read === readConfig;
  let budget = 1_048_576;
  let totalFiles = 0;
  let cachedExcludedSize = -1;
  let cachedExcluded: ExcludedIdentityMatchers = { logical: new Set(), canonical: new Set(), tokenPatterns: [] };

  function load(path: string): string {
    try {
      if (usingRealFs) {
        const stat = statSync(path);
        if (!stat.isFile() || stat.size > budget) return "";
      }
      const text = read(path);
      budget -= Buffer.byteLength(text);
      return budget >= 0 ? text : "";
    } catch { return ""; }
  }

  function excludedMatchers(identities: ReadonlySet<string>): ExcludedIdentityMatchers {
    if (identities.size === cachedExcludedSize) return cachedExcluded;
    const logical = new Set<string>();
    const canonical = new Set<string>();
    const tokenPatterns: RegExp[] = [];
    const seenPatterns = new Set<string>();

    const addTokenPattern = (resolvedPath: string): void => {
      if (!seenPatterns.has(resolvedPath)) {
        seenPatterns.add(resolvedPath);
        tokenPatterns.push(compileTokenPattern(resolvedPath));
      }
      const percent = resolvedPath.indexOf("%");
      const slash = percent >= 0 ? resolvedPath.lastIndexOf("/", percent) : -1;
      if (slash >= 0) {
        const prefixDir = slash === 0 ? "/" : resolvedPath.slice(0, slash);
        const realPrefix = tryRealpath(prefixDir);
        if (realPrefix !== null && realPrefix !== prefixDir) {
          const canonicalPattern = `${realPrefix === "/" ? "" : realPrefix}${resolvedPath.slice(slash)}`;
          if (!seenPatterns.has(canonicalPattern)) {
            seenPatterns.add(canonicalPattern);
            tokenPatterns.push(compileTokenPattern(canonicalPattern));
          }
        }
      }
    };

    const addCandidate = (candidate: string): void => {
      const resolved = resolve(candidate);
      if (/%[A-Za-z%]/.test(resolved)) {
        addTokenPattern(resolved);
        return;
      }
      logical.add(resolved);
      const real = tryRealpath(resolved);
      if (real !== null) canonical.add(real);
    };

    for (const raw of identities) {
      if (raw.startsWith("~/")) {
        addCandidate(resolve(home, raw.slice(2)));
      } else if (raw.startsWith("/")) {
        addCandidate(raw);
      } else {
        // Relative IdentityFile paths may be interpreted relative to $HOME or ~/.ssh.
        addCandidate(resolve(home, raw));
        addCandidate(resolve(directory, raw));
      }
    }
    cachedExcludedSize = identities.size;
    cachedExcluded = { logical, canonical, tokenPatterns };
    return cachedExcluded;
  }

  function isExcludedPath(path: string, excluded: ExcludedIdentityMatchers): boolean {
    if (excluded.logical.has(path) || excluded.canonical.has(path)) return true;
    return excluded.tokenPatterns.some((pattern) => pattern.test(path));
  }

  function mayReadInclude(
    candidate: string,
    isGlob: boolean,
    excluded: ExcludedIdentityMatchers,
  ): boolean {
    const resolved = resolve(candidate);
    if (resolved === mainConfigPath) return false;
    const base = basename(resolved);
    if (isBlockedIncludeBasename(base)) return false;
    if (isGlob && !isIdentifiableConfigBasename(base)) return false;
    if (isExcludedPath(resolved, excluded)) return false;

    let lstat: ReturnType<typeof lstatSync> | null = null;
    try {
      lstat = lstatSync(resolved);
    } catch {
      if (usingRealFs) return false;
    }

    if (lstat !== null) {
      // Never auto-follow symlinks in wildcard globs; they can alias extensionless keys before sibling declarations are parsed.
      if (isGlob && lstat.isSymbolicLink()) return false;
      const canonical = tryRealpath(resolved);
      if (canonical === null) return false;
      if (mainCanonical !== null && canonical === mainCanonical) return false;
      const canonicalBase = basename(canonical);
      if (isBlockedIncludeBasename(canonicalBase)) return false;
      if (lstat.isSymbolicLink() && !isIdentifiableConfigBasename(canonicalBase)) return false;
      if (isExcludedPath(canonical, excluded)) return false;
      try {
        const stat = statSync(canonical);
        if (!stat.isFile() || stat.size > budget) return false;
      } catch {
        return false;
      }
    }
    return true;
  }

  return parseSshConfigWithResolver(load(mainConfigPath), (pattern, context) => {
    if (budget <= 0 || totalFiles >= MAX_INCLUDE_FILES || context.remaining <= 0 || pattern.includes("$")) return [];
    const target = resolve(directory, pattern.replace(/^~\//, home + "/"));
    try {
      const isGlob = /[*?[]/.test(target);
      const globBase = basename(target);
      const paths = isGlob
        ? readdirSync(dirname(target))
            .filter((name) => (!name.startsWith(".") || globBase.startsWith(".")) && matchesGlob(name, globBase))
            .sort()
            .map((name) => join(dirname(target), name))
        : [target];
      return paths.map((candidate) => ({
        path: candidate,
        read: (current) => {
          if (budget <= 0 || totalFiles >= MAX_INCLUDE_FILES || current.remaining <= 0) return null;
          const excluded = excludedMatchers(current.excludedIdentities);
          if (!mayReadInclude(candidate, isGlob, excluded)) return null;
          totalFiles += 1;
          return load(candidate);
        },
      }));
    } catch { return []; }
  });
}

const readConfig = (path: string) => readFileSync(path, "utf8");

// Give ssh only the supported directives. Reading the original file with -G could run Match exec.
async function refine(item: SshCandidate, run: Runner, timeout: number): Promise<void> {
  const input = [`Host ${item.alias}`, `HostName ${item.host}`, `Port ${item.port}`,
    item.username && `User ${item.username}`, item.proxyJump && `ProxyJump ${item.proxyJump}`].filter(Boolean).join("\n");
  try {
    const output = await run("/usr/bin/ssh", ["-G", "-F", "-", item.alias], timeout, input + "\n");
    const fields = output.split(/\r?\n/).filter((line) => /^(hostname|user|port|proxyjump)\s/i.test(line));
    const effective = parseSshConfig(`Host ${item.alias}\n${fields.join("\n")}\n${input}`)[0];
    if (effective) Object.assign(item, effective);
  } catch { /* Keep parsed values. */ }
}

export async function discoverMachines(source: DiscoverySource, saved: readonly { host: string; port: number }[], options: Options = {}): Promise<DiscoveryResult> {
  const run = bounded(options.run ?? execute);
  const username = options.username ?? userInfo().username;
  const added = (port: number, ...names: string[]) => saved.some((s) => s.port === port &&
    names.some((name) => name && name.toLowerCase() === s.host.toLowerCase()));
  if (source === "tailscale") {
    const deadline = Date.now() + 3000;
    for (const file of ["/Applications/Tailscale.app/Contents/MacOS/Tailscale", "tailscale"]) {
      const remaining = deadline - Date.now();
      if (remaining <= 0) break;
      try {
        const peers = parseTailscaleStatus(await run(file, ["status", "--json"], remaining), options.showAll, username);
        return { available: true, machines: peers.map((d) => ({
          name: d.hostName || d.dnsName, host: d.ips[0] || d.dnsName || d.hostName, username, port: 22,
          backendPreference: d.backendPreference, isSelf: d.isSelf, online: d.online, os: d.os,
          alreadyAdded: added(22, ...d.ips, d.dnsName, d.hostName),
        })) };
      } catch { /* Try PATH, without relaying CLI output. */ }
    }
    return { available: false, reason: "Install Tailscale, open it and sign in to see devices." };
  }
  const home = options.home ?? homedir();
  const { candidates: items, resolveHost } = configCandidates(home, options.read ?? readConfig);
  if (!items.length) return { available: false, reason: "No named hosts found in ~/.ssh/config." };
  if (options.refine !== false) {
    const deadline = Date.now() + 2000;
    let index = 0;
    await Promise.all(Array.from({ length: Math.min(4, items.length) }, async () => {
      while (index < items.length && Date.now() < deadline) await refine(items[index++]!, run, Math.max(1, deadline - Date.now()));
    }));
  }
  const aliases = new Map(items.map((item) => [item.alias.toLowerCase(), item]));
  return { available: true, machines: items.map((item) => {
    const rawParts = item.proxyJump ? item.proxyJump.split(",") : [];
    const proxyJump = item.proxyJump && parseProxyJump(item.proxyJump).map((hop, index) => {
      const rawPart = rawParts[index] ?? "";
      const hasExplicitPort = /:\d+$/.test(rawPart);
      const aliasMatch = aliases.get(hop.host.toLowerCase());
      const match = aliasMatch ?? resolveHost(hop.host);
      const user = hop.username ?? match.username ?? username;
      const port = hasExplicitPort ? hop.port : match.port;
      const formattedHost = match.host.includes(":") ? `[${match.host}]` : match.host;
      return port !== 22 || hasExplicitPort || aliasMatch !== undefined
        ? `${user}@${formattedHost}:${port}`
        : `${user}@${formattedHost}`;
    }).join(",");
    return { name: item.alias, host: item.host, port: item.port, username: item.username ?? username, proxyJump,
      keyPath: item.identityFile ? resolve(home, item.identityFile.replace(/^~\//, home + "/")) : undefined, backendPreference: "auto",
      alreadyAdded: added(item.port, item.host, item.alias) };
  }) };
}
