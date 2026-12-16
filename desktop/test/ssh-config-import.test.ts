import { mkdirSync, mkdtempSync, readFileSync, symlinkSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { EventEmitter } from "node:events";
import { PassThrough } from "node:stream";
import type { Client, ConnectConfig } from "ssh2";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { discoverMachines } from "../src/main/ssh-discovery";
import { connectSsh } from "../src/main/herdr/ssh";
import { MemoryPinStore, PinningHostKeyPolicy, sshHostKeyFingerprintSHA256 } from "../src/main/herdr/host-key-pinning";
import { parseSshConfig } from "../src/shared/ssh-config-import";

it("applies positive and negated patterns in order, ignoring patterns as candidates", () => {
  const hosts = parseSshConfig(`Host *.ts.net !b.ts.net
  User first
Host a.ts.net b.ts.net *foo ?x !omit
  HostName=%h.example
  ProxyJump ops@jump:2222,next
  IdentityFile "keys/id one" # metadata
  ForwardAgent yes
Host *
  Port 2022
  User fallback
Host a.ts.net
  Port 2345`);
  expect(hosts).toHaveLength(2);
  expect(hosts[0]).toMatchObject({ alias: "a.ts.net", host: "a.ts.net.example", port: 2022, username: "first",
    proxyJump: "ops@jump:2222,next", identityFile: "keys/id one", forwardAgent: true });
  expect(hosts[1]?.username).toBe("fallback");
});

it("limits recursive includes and rejects unsafe aliases, paths and invalid routes", () => {
  const include = vi.fn(() => [{ path: "loop", text: "Include loop" }]);
  const hosts = parseSshConfig("Include loop\nHost -x a;bad box\nIdentityFile ${TOKEN}\nSetEnv VAR=hidden\nHost b\nPort 70000\nHost c\nProxyJump a;id", include);
  expect(include).toHaveBeenCalledTimes(5);
  expect(hosts).toEqual([{ alias: "box", host: "box", port: 22 }]);
});

it("uses fixture-relative sorted globs and flags duplicates, without reading IdentityFile", async () => {
  const home = mkdtempSync(join(tmpdir(), "adari-config-"));
  const dir = join(home, ".ssh");
  mkdirSync(join(dir, "entries"), { recursive: true });
  writeFileSync(join(dir, "config"), "Include entries/*.conf absent\nHost vps\nProxyJump hop\nIdentityFile ~/keys/id");
  writeFileSync(join(dir, "entries", "z.conf"), "Host hop\nUser later");
  writeFileSync(join(dir, "entries", "a.conf"), "Host hop\nHostName gateway.test\nPort 2222\nUser ops");
  const result = await discoverMachines("ssh", [{ host: "GATEWAY.test", port: 2222 }], { home, username: "local", refine: false });
  expect(result).toMatchObject({ available: true, machines: [
    { name: "hop", alreadyAdded: true }, { name: "vps", keyPath: join(home, "keys/id"), proxyJump: "ops@gateway.test:2222", alreadyAdded: false },
  ] });
});

it("restricts -G input and argv, keeps parsed values on failure, and shares the timeout", async () => {
  const read = vi.fn(() => "Host good spare\nUser base\nIdentityFile keys/id\nMatch exec bad\nSetEnv VAR=hidden");
  const run = vi.fn(async (_file: string, args: string[], _ms: number, _stdin?: string) => {
    if (args.at(-1) === "spare") throw new Error("hidden");
    return "hostname real.test\nuser resolved\nport 2022\nproxyjump user@jump\nsetenv VAR=hidden";
  });
  const result = await discoverMachines("ssh", [], { home: "/fixture", username: "me", read, run });
  expect(read).toHaveBeenCalledTimes(1);
  expect(run.mock.calls[0]?.[1]).toEqual(["-G", "-F", "-", "good"]);
  for (const [, , ms, stdin] of run.mock.calls) {
    expect(ms).toBeLessThanOrEqual(2000);
    expect(stdin).not.toMatch(/exec|hidden|IdentityFile/);
  }
  expect(result).toMatchObject({ available: true, machines: [
    { host: "real.test", username: "resolved", port: 2022, proxyJump: "user@jump" }, { host: "spare", username: "base" },
  ] });
  expect(JSON.stringify(result)).not.toContain("hidden");
});

it("stops a stalled resolution batch after two seconds, preserving parsed candidates", async () => {
  vi.useFakeTimers();
  try {
    const pending = discoverMachines("ssh", [], { home: "/fixture", username: "me",
      read: () => "Host one two three four five", run: () => new Promise(() => {}) });
    await vi.advanceTimersByTimeAsync(2000);
    const result = await pending;
    expect(result.available && result.machines.length).toBe(5);
  } finally { vi.useRealTimers(); }
});

it("never opens IdentityFile overlaps, key files in mixed globs, aliasing symlinks, or nested key includes", async () => {
  const home = mkdtempSync(join(tmpdir(), "adari-include-guard-"));
  const sshDir = join(home, ".ssh");
  const confDir = join(sshDir, "conf.d");
  const nestedDir = join(sshDir, "nested");
  const keysDir = join(home, "keys");
  mkdirSync(confDir, { recursive: true });
  mkdirSync(nestedDir, { recursive: true });
  mkdirSync(keysDir, { recursive: true });

  const declaredKey = join(keysDir, "custom_identity");
  const edKey = join(confDir, "id_ed25519");
  const pemKey = join(confDir, "server.pem");
  const rawKey = join(confDir, "prod.key");
  const p12Key = join(confDir, "client.p12");
  const pfxKey = join(confDir, "client.pfx");
  const authKeys = join(confDir, "authorized_keys");
  const knownHosts = join(confDir, "known_hosts.old");
  const targetEdKey = join(keysDir, "id_rsa");

  writeFileSync(declaredKey, "SYNTHETIC_DECLARED_KEY");
  writeFileSync(edKey, "SYNTHETIC_ED_KEY");
  writeFileSync(pemKey, "SYNTHETIC_PEM_KEY");
  writeFileSync(rawKey, "SYNTHETIC_RAW_KEY");
  writeFileSync(p12Key, "SYNTHETIC_P12_KEY");
  writeFileSync(pfxKey, "SYNTHETIC_PFX_KEY");
  writeFileSync(authKeys, "ssh-ed25519 AAAA");
  writeFileSync(knownHosts, "example.test ssh-ed25519 AAAA");
  writeFileSync(targetEdKey, "SYNTHETIC_RSA_KEY");

  // Symlinks aliasing both a standard private key and a declared IdentityFile.
  symlinkSync(targetEdKey, join(confDir, "alias-rsa.conf"));
  symlinkSync(declaredKey, join(confDir, "alias-declared.conf"));

  writeFileSync(join(confDir, "work.conf"), "Host work\n  HostName work.example\n  User dev\n");
  writeFileSync(join(nestedDir, "child.conf"), "Host nestedbox\n  HostName nested.example\n");
  writeFileSync(
    join(nestedDir, "parent.conf"),
    "Include ~/keys/custom_identity\nInclude nested/child.conf\nInclude conf.d/id_ed25519\n",
  );
  writeFileSync(
    join(sshDir, "config"),
    [
      "Include ~/keys/custom_identity",
      "Include conf.d/*",
      "Include nested/parent.conf",
      "Host mainbox",
      "  HostName main.example",
      "  IdentityFile ~/keys/custom_identity",
    ].join("\n"),
  );

  const readSpy = vi.fn((path: string) => readFileSync(path, "utf8"));
  const result = await discoverMachines("ssh", [], { home, username: "local", read: readSpy, refine: false });
  expect(result.available).toBe(true);
  if (result.available) {
    expect(result.machines.map((m) => m.name)).toEqual(["work", "nestedbox", "mainbox"]);
  }

  const opened = readSpy.mock.calls.map(([p]) => p);
  expect(opened).toContain(join(sshDir, "config"));
  expect(opened).toContain(join(confDir, "work.conf"));
  expect(opened).toContain(join(nestedDir, "parent.conf"));
  expect(opened).toContain(join(nestedDir, "child.conf"));
  for (const forbidden of [
    declaredKey,
    edKey,
    pemKey,
    rawKey,
    p12Key,
    pfxKey,
    authKeys,
    knownHosts,
    targetEdKey,
    join(confDir, "alias-rsa.conf"),
    join(confDir, "alias-declared.conf"),
  ]) {
    expect(opened).not.toContain(forbidden);
  }
});

it("enforces remaining include file count budget before opening files", async () => {
  const home = mkdtempSync(join(tmpdir(), "adari-include-budget-"));
  const sshDir = join(home, ".ssh");
  const partA = join(sshDir, "a");
  const partB = join(sshDir, "b");
  mkdirSync(partA, { recursive: true });
  mkdirSync(partB, { recursive: true });

  for (let i = 0; i < 100; i += 1) {
    const num = String(i).padStart(3, "0");
    writeFileSync(join(partA, `f${num}.conf`), `Host a${num}\n  HostName a${num}.example\n`);
  }
  for (let i = 0; i < 50; i += 1) {
    const num = String(i).padStart(3, "0");
    writeFileSync(join(partB, `g${num}.conf`), `Host b${num}\n  HostName b${num}.example\n`);
  }
  writeFileSync(join(sshDir, "config"), "Include a/*.conf\nInclude b/*.conf\n");

  const readSpy = vi.fn((path: string) => readFileSync(path, "utf8"));
  const result = await discoverMachines("ssh", [], { home, username: "local", read: readSpy, refine: false });
  expect(result.available).toBe(true);
  // 1 main config + at most 128 included files (100 from a + 28 from b).
  expect(readSpy).toHaveBeenCalledTimes(129);
  if (result.available) {
    expect(result.machines).toHaveLength(128);
  }
});

it("applies incremental sibling IdentityFile exclusions, reversed order, and tokenized %h paths without opening markers", async () => {
  // (a) + (b): Sibling 00-host.conf declares IdentityFile conf.d/work, alongside extensionless work and symlink z-link.conf -> work.
  const homeA = mkdtempSync(join(tmpdir(), "adari-inc-sibling-"));
  const sshA = join(homeA, ".ssh");
  const confA = join(sshA, "conf.d");
  mkdirSync(confA, { recursive: true });
  const markerA = join(confA, "work");
  const aliasA = join(confA, "z-link.conf");
  writeFileSync(join(sshA, "config"), "Include conf.d/*\n");
  writeFileSync(join(confA, "00-host.conf"), "Host work\n  HostName work.example\n  IdentityFile conf.d/work\n");
  writeFileSync(markerA, "SYNTHETIC_MARKER_A");
  symlinkSync(markerA, aliasA);

  const spyA = vi.fn((p: string) => readFileSync(p, "utf8"));
  const resA = await discoverMachines("ssh", [], { home: homeA, username: "local", read: spyA, refine: false });
  expect(resA.available).toBe(true);
  if (resA.available) {
    expect(resA.machines).toHaveLength(1);
    expect(resA.machines[0]?.name).toBe("work");
  }
  const openedA = spyA.mock.calls.map(([p]) => p);
  expect(openedA).toEqual([join(sshA, "config"), join(confA, "00-host.conf")]);
  expect(openedA).not.toContain(markerA);
  expect(openedA).not.toContain(aliasA);

  // (c): Reversed filename order where extensionless marker and symlink sort BEFORE zz-host.conf.
  const homeB = mkdtempSync(join(tmpdir(), "adari-inc-reversed-"));
  const sshB = join(homeB, ".ssh");
  const confB = join(sshB, "conf.d");
  mkdirSync(confB, { recursive: true });
  const markerB = join(confB, "00-work");
  const aliasB = join(confB, "00-link.conf");
  writeFileSync(join(sshB, "config"), "Include conf.d/*\n");
  writeFileSync(markerB, "SYNTHETIC_MARKER_B");
  symlinkSync(markerB, aliasB);
  writeFileSync(join(confB, "zz-host.conf"), "Host late\n  HostName late.example\n  IdentityFile conf.d/00-work\n");

  const spyB = vi.fn((p: string) => readFileSync(p, "utf8"));
  const resB = await discoverMachines("ssh", [], { home: homeB, username: "local", read: spyB, refine: false });
  expect(resB.available).toBe(true);
  if (resB.available) {
    expect(resB.machines.map((m) => m.name)).toEqual(["late"]);
  }
  const openedB = spyB.mock.calls.map(([p]) => p);
  expect(openedB).toEqual([join(sshB, "config"), join(confB, "zz-host.conf")]);
  expect(openedB).not.toContain(markerB);
  expect(openedB).not.toContain(aliasB);

  // (d): Tokenized IdentityFile path with %h excludes matching literal/wildcard files and symlink aliases.
  const homeC = mkdtempSync(join(tmpdir(), "adari-inc-token-"));
  const sshC = join(homeC, ".ssh");
  const keysC = join(sshC, "keys");
  const confC = join(sshC, "conf.d");
  mkdirSync(keysC, { recursive: true });
  mkdirSync(confC, { recursive: true });
  const tokenMarker = join(keysC, "work");
  const tokenConf = join(keysC, "work.conf");
  const tokenAlias = join(confC, "alias-token.conf");
  writeFileSync(tokenMarker, "SYNTHETIC_MARKER_C");
  writeFileSync(tokenConf, "SYNTHETIC_MARKER_C_CONF");
  symlinkSync(tokenMarker, tokenAlias);
  writeFileSync(join(confC, "good.conf"), "Host good\n  HostName good.example\n");
  writeFileSync(
    join(sshC, "config"),
    [
      "Include keys/work",
      "Include keys/work.conf",
      "Include conf.d/*",
      "Host prod",
      "  HostName prod.example",
      "  IdentityFile keys/%h",
    ].join("\n"),
  );

  const spyC = vi.fn((p: string) => readFileSync(p, "utf8"));
  const resC = await discoverMachines("ssh", [], { home: homeC, username: "local", read: spyC, refine: false });
  expect(resC.available).toBe(true);
  if (resC.available) {
    expect(resC.machines.map((m) => m.name)).toEqual(["good", "prod"]);
  }
  const openedC = spyC.mock.calls.map(([p]) => p);
  expect(openedC).toEqual([join(sshC, "config"), join(confC, "good.conf")]);
  expect(openedC).not.toContain(tokenMarker);
  expect(openedC).not.toContain(tokenConf);
  expect(openedC).not.toContain(tokenAlias);
});

describe("ProxyJump ordered config evaluation and connect options", () => {
  beforeEach(() => { vi.stubEnv("SSH_AUTH_SOCK", "/fixture/agent"); });
  afterEach(() => { vi.unstubAllEnvs(); });

  it("evaluates bare, wildcard-only, and explicitly qualified jump hops against ordered rules", async () => {
    const configText = [
      "Host *.test",
      "  HostName %h.internal",
      "  User ops",
      "  Port 2200",
      "Host target-wildcard",
      "  HostName app.internal",
      "  User ubuntu",
      "  ProxyJump bastion.test",
      "Host target-explicit",
      "  HostName app2.internal",
      "  User ubuntu",
      "  ProxyJump alice@bastion.test:2299,bob@bastion.test,bastion.test:2288",
      "Host target-bare",
      "  HostName app3.internal",
      "  User ubuntu",
      "  ProxyJump plainjump",
    ].join("\n");

    const discovered = await discoverMachines("ssh", [], {
      home: "/fixture",
      username: "localdev",
      read: () => configText,
      refine: false,
    });
    expect(discovered.available).toBe(true);
    if (!discovered.available) return;

    const byName = new Map(discovered.machines.map((m) => [m.name, m]));
    expect(byName.get("target-wildcard")?.proxyJump).toBe("ops@bastion.test.internal:2200");
    expect(byName.get("target-explicit")?.proxyJump).toBe(
      "alice@bastion.test.internal:2299,bob@bastion.test.internal:2200,ops@bastion.test.internal:2288",
    );
    expect(byName.get("target-bare")?.proxyJump).toBe("localdev@plainjump");

    // Verify final connectSsh options for wildcard-only, explicit, and bare jump hops.
    const connectOpts = async (proxyJump: string, targetUser: string) => {
      const policy = new PinningHostKeyPolicy(new MemoryPinStore());
      const seen: ConnectConfig[] = [];
      class FakeClient extends EventEmitter {
        connect(opts: ConnectConfig) {
          seen.push(opts);
          const wire = Buffer.from(`${opts.host}:${opts.port}`);
          policy.trustNewKey(opts.host!, opts.port!, sshHostKeyFingerprintSHA256(wire));
          const verify = opts.hostVerifier as (key: Buffer) => boolean;
          if (!verify(wire)) this.emit("error", new Error("bad key"));
          else this.emit("ready");
        }
        forwardOut(_s: string, _p: number, _h: string, _dp: number, cb: (e: Error | null, s?: PassThrough) => void) {
          cb(null, new PassThrough());
        }
        end() {}
      }
      const client = await connectSsh(
        {
          host: "app.internal",
          port: 22,
          username: targetUser,
          privateKeyPath: "",
          herdrSession: "default",
          auth: "password",
          secret: () => "pw",
          proxyJump,
        },
        policy,
        2000,
        { localUsername: "localdev", makeClient: () => new FakeClient() as unknown as Client },
      );
      client.end();
      return seen;
    };

    const wildcardOpts = await connectOpts(byName.get("target-wildcard")!.proxyJump!, "ubuntu");
    expect(wildcardOpts[0]).toMatchObject({ host: "bastion.test.internal", port: 2200, username: "ops" });
    expect(wildcardOpts[1]).toMatchObject({ host: "app.internal", port: 22, username: "ubuntu" });

    const explicitOpts = await connectOpts(byName.get("target-explicit")!.proxyJump!, "ubuntu");
    expect(explicitOpts[0]).toMatchObject({ host: "bastion.test.internal", port: 2299, username: "alice" });
    expect(explicitOpts[1]).toMatchObject({ host: "bastion.test.internal", port: 2200, username: "bob" });
    expect(explicitOpts[2]).toMatchObject({ host: "bastion.test.internal", port: 2288, username: "ops" });

    // Bare hop passed straight to connectSsh without user@ must use local username, NOT target's ubuntu.
    const bareOpts = await connectOpts("plainjump", "ubuntu");
    expect(bareOpts[0]).toMatchObject({ host: "plainjump", port: 22, username: "localdev" });
    expect(bareOpts[1]).toMatchObject({ host: "app.internal", port: 22, username: "ubuntu" });
  });
});
