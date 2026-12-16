import { execFileSync, spawn } from "node:child_process";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { afterEach, expect, it, vi } from "vitest";
import type { HerdrHostBackend } from "../src/main/herdr/backend";
import {
  mirrorRemoteUsage, writePeerHostSnapshot, writeUsageHostConfig,
} from "../src/main/usage-peer-host";
import { UsageService } from "../src/main/usage-service";
import type { HostView } from "../src/shared/ipc-contract";
import type { RemoteCommandRunner } from "../src/shared/remote-command";
import {
  assembleHostProvidersFromProbe,
  buildUsageProbeScript,
  defaultUsageDeckPrefs,
  parseClaudeHeadlessUsage,
  parseUsageProbeOutput,
  usageHostConfigForHost,
  usageHostConfigRelPath,
  usagePeerSnapshotRelPath,
  usageProbeMarkers,
  type UsagePeerHostSnapshotV1,
} from "../src/shared/usage-quota";

const homes: string[] = [];
function home(): string {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), "usage-mirror-"));
  homes.push(root);
  return root;
}
afterEach(() => {
  for (const root of homes.splice(0)) fs.rmSync(root, { recursive: true, force: true });
});

const now = Date.parse("2026-12-13T18:40:00Z");
const prefs = defaultUsageDeckPrefs();
const snapshot: UsagePeerHostSnapshotV1 = {
  schemaVersion: 1, writtenAt: new Date(now).toISOString(), providers: [],
};
function shell(root: string): RemoteCommandRunner {
  return {
    async run(command) {
      expect(command.text.startsWith("/bin/sh -c 'set -euC")).toBe(true);
      const bytes = execFileSync("/bin/sh", ["-c", command.text], {
        env: { HOME: root, PATH: "/usr/bin:/bin" }, cwd: root, stdio: ["ignore", "pipe", "pipe"],
      });
      return { bytes, truncated: false };
    },
  };
}

it("projects only non-secret host fields and rejects invalid and oversized config", () => {
  const input = {
    ...prefs, feedUrl: "https://example.invalid/private", password: "never",
    profileScanDirs: [
      { id: "team", provider: "claude", parentDir: "~/team", hostId: "mini", auth: "never" },
      { id: "other", provider: "claude", parentDir: "~/other", hostId: "other" },
      { id: "bad", provider: "claude", parentDir: "~/../escape" },
    ],
    extraProfiles: [
      { id: "a", provider: "codex", configDir: "~/a", label: "a@example.org", cookie: "never" },
      { id: "b", provider: "claude", configDir: "~/a@example.org", label: "B" },
    ],
    customQuotaCommands: ["my-quota --json", "tool --token abc", "echo hi", "curl -H Cookie:123", "tool $(id)"]
      .map((command, i) => ({ id: "cmd" + i, label: "Quota", command })),
  } as const;
  const config = usageHostConfigForHost(input, "mini", now);
  expect(config).toEqual({
    schemaVersion: 1, writtenAt: now, claudeHeadlessProbe: true, enabledProviders: prefs.enabledProviders,
    profileScanDirs: [{ id: "team", provider: "claude", parentDir: "~/team" }],
    extraProfiles: [{ id: "a", provider: "codex", configDir: "~/a", label: "Codex" }],
    customQuotaCommands: [{ id: "cmd0", label: "Quota", command: "my-quota --json" }],
  });
  expect(() => usageHostConfigForHost(input, "mini", NaN)).toThrow();
  expect(() => usageHostConfigForHost({ ...prefs, extraProfiles: Array.from({ length: 32 }, (_, i) => ({
    id: "p" + i, provider: "agy", label: "A", configDir: "~/" + "台".repeat(990),
  })) }, "mini", now)).toThrow(/limits/);
});

it("writes private atomic files locally and via sh, including large quoted snapshot payloads", async () => {
  const local = home(), remote = home();
  const payload = { ...snapshot, hostLabel: "'; touch injected; # $(touch injected)" + "台".repeat(50000) };
  for (let i = 0; i < 2; i++) {
    writeUsageHostConfig(local, prefs, now + i);
    writePeerHostSnapshot(payload, path.join(local, usagePeerSnapshotRelPath));
    await mirrorRemoteUsage(shell(remote), "mini", prefs, now + i, payload);
  }
  for (const root of [local, remote]) {
    expect(fs.existsSync(path.join(root, "injected"))).toBe(false);
    for (const rel of [usageHostConfigRelPath, usagePeerSnapshotRelPath]) {
      const file = path.join(root, rel);
      expect(fs.statSync(file).mode & 0o777).toBe(0o600);
      expect(fs.statSync(path.dirname(file)).mode & 0o777).toBe(0o700);
      expect(fs.readdirSync(path.dirname(file))).toEqual([path.basename(file)]);
      expect(JSON.parse(fs.readFileSync(file, "utf8"))).toEqual(
        rel === usageHostConfigRelPath ? usageHostConfigForHost(prefs, "mini", now + 1) : payload,
      );
    }
  }
});

it.each([".adari", usageHostConfigRelPath, ".cache", ".cache/adari", usagePeerSnapshotRelPath])(
  "refuses linked %s locally and remotely", async (rel) => {
    const root = home(), outside = home(), link = path.join(root, rel);
    fs.mkdirSync(path.dirname(link), { recursive: true });
    const target = rel.endsWith("json") ? path.join(outside, "missing") : outside;
    fs.symlinkSync(target, link);
    expect(() => rel.startsWith(".cache")
      ? writePeerHostSnapshot(snapshot, path.join(root, usagePeerSnapshotRelPath))
      : writeUsageHostConfig(root, prefs, now)).toThrow();
    await expect(mirrorRemoteUsage(shell(root), "mini", prefs, now, snapshot)).rejects.toThrow();
    expect(fs.lstatSync(link).isSymbolicLink()).toBe(true);
    expect(fs.readdirSync(outside)).toEqual([]);
  },
);

it("publishes only each connected SSH host’s own spend and folders on refresh and save", async () => {
  const local = home(), roots = new Map([["mini", home()], ["box", home()]]);
  const list = (): HostView[] => [...roots.keys()].map((id) => ({
    id, name: id, kind: "ssh", state: "connected", address: id, platform: null,
    topology: null, fetchedAtMs: null, error: null, connection: 1,
  }));
  const log = vi.fn();
  let fail = false;
  const service = new UsageService({
    homeDir: local, now: () => now, log,
    hosts: { list, backend: (id) => {
      const runner: RemoteCommandRunner = {
        async run(cmd, max) {
          if (cmd.intent.kind !== "usage-probe") throw Error("unexpected");
          if (cmd.text.includes("set -euC")) {
            if (fail) throw Error("private diagnostic");
            return shell(roots.get(id)!).run(cmd, max);
          }
          const m = usageProbeMarkers(cmd.intent.token);
          const profiles = [{ provider: "claude", profileKey: id, profileLabel: id, todayUsd: 2,
            yesterdayUsd: 1, thirtyDaysUsd: id === "mini" ? 20 : 40, tokens30d: 1000, daily: [] }];
          return { bytes: Buffer.from([m.begin, m.remoteSpend, JSON.stringify({ profiles }), m.end].join("\n")), truncated: false };
        },
      };
      return { commands: () => runner } as HerdrHostBackend;
    } },
  });
  await service.snapshot({ force: true });
  service.setPrefs({ profileScanDirs: [{ id: "s", provider: "claude", parentDir: "~/seats", hostId: "mini" }] });
  await vi.waitFor(() => {
    for (const [id, root] of roots) {
      const config = JSON.parse(fs.readFileSync(path.join(root, usageHostConfigRelPath), "utf8"));
      expect(config.profileScanDirs).toHaveLength(id === "mini" ? 1 : 0);
      const peer = JSON.parse(fs.readFileSync(path.join(root, usagePeerSnapshotRelPath), "utf8")) as UsagePeerHostSnapshotV1;
      expect(peer.providers.every((p) => p.hostId === id)).toBe(true);
      expect(peer.hostSpend?.profiles.map((p) => p.profileKey)).toEqual([id]);
      expect(peer.hostSpend?.total30dUsd).toBe(id === "mini" ? 20 : 40);
    }
  });
  expect(JSON.parse(fs.readFileSync(path.join(local, usageHostConfigRelPath), "utf8")).profileScanDirs).toEqual([]);
  expect(log).not.toHaveBeenCalled();
  fail = true;
  await service.snapshot({ force: true });
  await service.snapshot({ force: true });
  await vi.waitFor(() => expect(log).toHaveBeenCalledTimes(2));
  expect(JSON.stringify(log.mock.calls)).not.toContain("private diagnostic");
});

it("keeps ~/desk-seats and ~/task-runner while rejecting token-prefixed paths like ~/sk-ant-secret", () => {
  const input = {
    ...prefs,
    profileScanDirs: [
      { id: "desk", provider: "claude" as const, parentDir: "~/desk-seats", hostId: "mini" },
      { id: "task", provider: "codex" as const, parentDir: "~/task-runner", hostId: "mini" },
      { id: "leak1", provider: "claude" as const, parentDir: "~/sk-ant-secret", hostId: "mini" },
      { id: "leak2", provider: "claude" as const, parentDir: "~/sk-1234", hostId: "mini" },
    ],
  };
  const config = usageHostConfigForHost(input, "mini", now);
  expect(config.profileScanDirs.map((d) => d.parentDir)).toEqual(["~/desk-seats", "~/task-runner"]);
});

it("keeps the previous machine’s accounts and spend off a changed SSH destination", async () => {
  const local = home(), rootA = home(), rootB = home();
  const snapFile = path.join(local, "usage-last-snapshot.json");
  let active: "A" | "B" = "A";
  const hostView = (): HostView => ({
    id: "mini",
    name: active === "A" ? "Mac A" : "Mac B",
    kind: "ssh",
    state: "connected",
    address: active === "A" ? "alice@host-a:22" : "bob@host-b:22",
    platform: "macOS",
    topology: null,
    fetchedAtMs: now,
    error: null,
    connection: active === "A" ? 1 : 2,
  });
  const backendA = {
    commands: (): RemoteCommandRunner => ({
      async run(cmd, max) {
        if (cmd.intent.kind !== "usage-probe") throw new Error("unexpected");
        if (cmd.text.includes("set -euC")) return shell(rootA).run(cmd, max);
        const m = usageProbeMarkers(cmd.intent.token);
        const claudeLine = JSON.stringify({
          type: "control_response",
          request_id: "i1",
          response: { account: { email: "alice@example.org", subscriptionType: "max" } },
        });
        const usageLine = JSON.stringify({
          type: "control_response",
          response: { request_id: "u1", response: { five_hour: { utilization: 0.25 } } },
        });
        const spend = {
          profiles: [{ provider: "claude", profileKey: "default", profileLabel: "Claude", todayUsd: 9, yesterdayUsd: 4, thirtyDaysUsd: 88, tokens30d: 4000, daily: [] }],
        };
        return {
          bytes: Buffer.from([m.begin, `${m.claudeQuota} default\tClaude\t0`, claudeLine, usageLine, m.remoteSpend, JSON.stringify(spend), m.end].join("\n")),
          truncated: false,
        };
      },
    }),
  } as HerdrHostBackend;
  const backendB = {
    commands: (): RemoteCommandRunner => ({
      async run(cmd, max) {
        if (cmd.text.includes("set -euC")) return shell(rootB).run(cmd, max);
        throw new Error("Machine B should not have been probed yet");
      },
    }),
  } as HerdrHostBackend;

  const service = new UsageService({
    homeDir: local,
    snapshotCacheFile: snapFile,
    now: () => now,
    hosts: {
      list: () => [hostView()],
      backend: (id) => (id === "mini" ? (active === "A" ? backendA : backendB) : null),
    },
  });

  await service.snapshot({ force: true });
  await vi.waitFor(() => {
    expect(fs.existsSync(path.join(rootA, usagePeerSnapshotRelPath))).toBe(true);
  });
  const snapA = JSON.parse(fs.readFileSync(path.join(rootA, usagePeerSnapshotRelPath), "utf8")) as UsagePeerHostSnapshotV1;
  expect(JSON.stringify(snapA)).toContain("alice@example.org");

  // Edit the saved host to point to Machine B (same saved ID "mini", new address/connection/backend)
  active = "B";
  service.setPrefs({ hideEmails: true });
  await vi.waitFor(() => {
    expect(fs.existsSync(path.join(rootB, usageHostConfigRelPath))).toBe(true);
  });
  // Flush microtasks/queue to be certain no snapshot write happens for Machine B
  await new Promise((r) => setTimeout(r, 40));
  expect(fs.existsSync(path.join(rootB, usagePeerSnapshotRelPath))).toBe(false);

  // Even a freshly restarted UsageService loading A's persisted deck must never write A's cards onto B
  const restarted = new UsageService({
    homeDir: local,
    snapshotCacheFile: snapFile,
    now: () => now + 1000,
    hosts: {
      list: () => [hostView()],
      backend: (id) => (id === "mini" ? backendB : null),
    },
  });
  restarted.setPrefs({ hideEmails: false });
  await vi.waitFor(() => {
    const cfg = JSON.parse(fs.readFileSync(path.join(rootB, usageHostConfigRelPath), "utf8"));
    expect(cfg.writtenAt).toBe(now + 1000);
  });
  await new Promise((r) => setTimeout(r, 40));
  expect(fs.existsSync(path.join(rootB, usagePeerSnapshotRelPath))).toBe(false);
});

it("preserves a good snapshot when a CLI is missing and keeps the original timestamp on older data", async () => {
  const local = home(), remote = home();
  let mode: "good" | "missing-cli" | "stale-fallback" = "good";
  let clock = now;
  const host: HostView = {
    id: "mini", name: "Mini", kind: "ssh", state: "connected", address: "u@mini:22",
    platform: "macOS", topology: null, fetchedAtMs: now, error: null, connection: 1,
  };
  const twoHoursAgoIso = new Date(now - 2 * 60 * 60 * 1000).toISOString();
  const stalePeerPayload: UsagePeerHostSnapshotV1 = {
    schemaVersion: 1,
    writtenAt: twoHoursAgoIso,
    hostLabel: "Mini",
    providers: [
      {
        id: "mini:claude",
        provider: "claude",
        label: "Claude",
        hostId: "mini",
        hostLabel: "Mini",
        profileKey: "default",
        checkedAt: twoHoursAgoIso,
        dataUpdatedAt: twoHoursAgoIso,
        status: "ok",
        windows: [{ id: "w1", label: "Session", windowKind: "5h", remainingPercent: 77, usedPercent: 23 }],
        sourceKind: "claude-headless",
      },
    ],
  };

  const service = new UsageService({
    homeDir: local,
    now: () => clock,
    hosts: {
      list: () => [host],
      backend: () => ({
        commands: (): RemoteCommandRunner => ({
          async run(cmd, max) {
            if (cmd.intent.kind !== "usage-probe") throw new Error("unexpected");
            if (cmd.text.includes("set -euC")) return shell(remote).run(cmd, max);
            const m = usageProbeMarkers(cmd.intent.token);
            if (mode === "good") {
              const usageLine = JSON.stringify({ response: { response: { five_hour: { utilization: 0.2 } } } });
              return { bytes: Buffer.from([m.begin, `${m.claudeQuota} default\tClaude\t0`, usageLine, m.end].join("\n")), truncated: false };
            }
            if (mode === "missing-cli") {
              return { bytes: Buffer.from([m.begin, `${m.agyMode} missing`, `${m.agyExit} 127`, m.end].join("\n")), truncated: false };
            }
            return {
              bytes: Buffer.from([
                m.begin,
                m.peerSnapshot,
                JSON.stringify(stalePeerPayload),
                `${m.agyMode} missing`,
                `${m.agyExit} 127`,
                `${m.claudeQuota} default\tClaude\t1`,
                "Error: macOS Keychain locked over SSH",
                m.end,
              ].join("\n")),
              truncated: false,
            };
          },
        }),
      } as HerdrHostBackend),
    },
  });

  // (a) Seed good remote snapshot, then return missing-CLI / unavailable-only probe -> must NOT overwrite good snapshot
  await service.snapshot({ force: true });
  await vi.waitFor(() => {
    expect(fs.existsSync(path.join(remote, usagePeerSnapshotRelPath))).toBe(true);
  });
  const goodDisk = JSON.parse(fs.readFileSync(path.join(remote, usagePeerSnapshotRelPath), "utf8")) as UsagePeerHostSnapshotV1;
  expect(goodDisk.providers.find((p) => p.provider === "claude")?.windows).toHaveLength(1);
  expect(goodDisk.writtenAt).toBe(new Date(now).toISOString());

  mode = "missing-cli";
  clock = now + 60_000;
  await service.snapshot({ force: true });
  await vi.waitFor(() => {
    const cfg = JSON.parse(fs.readFileSync(path.join(remote, usageHostConfigRelPath), "utf8"));
    expect(cfg.writtenAt).toBe(now + 60_000);
  });
  const afterMissingDisk = JSON.parse(fs.readFileSync(path.join(remote, usagePeerSnapshotRelPath), "utf8")) as UsagePeerHostSnapshotV1;
  expect(afterMissingDisk).toEqual(goodDisk);

  // (b) 2-hour-old peer fallback with failed direct read must NOT forge a fresh writtenAt
  fs.rmSync(path.join(remote, usagePeerSnapshotRelPath));
  writePeerHostSnapshot(stalePeerPayload, path.join(remote, usagePeerSnapshotRelPath));
  mode = "stale-fallback";
  clock = now + 120_000;
  const fallbackSnap = await service.snapshot({ force: true });
  expect(fallbackSnap.providers.find((p) => p.provider === "claude")?.windows[0]?.remainingPercent).toBe(77);
  await vi.waitFor(() => {
    const cfg = JSON.parse(fs.readFileSync(path.join(remote, usageHostConfigRelPath), "utf8"));
    expect(cfg.writtenAt).toBe(now + 120_000);
  });
  const afterStaleDisk = JSON.parse(fs.readFileSync(path.join(remote, usagePeerSnapshotRelPath), "utf8")) as UsagePeerHostSnapshotV1;
  expect(afterStaleDisk.writtenAt).toBe(twoHoursAgoIso);
});

it("discards a late refresh when account discovery has already saved a newer snapshot", async () => {
  const local = home(), remote = home();
  let clock = now;
  const host: HostView = {
    id: "mini", name: "Mini", kind: "ssh", state: "connected", address: "u@mini:22",
    platform: "macOS", topology: null, fetchedAtMs: now, error: null, connection: 1,
  };
  let releaseSlow!: () => void;
  const slowGate = new Promise<void>((resolve) => { releaseSlow = resolve; });
  let slowStarted!: () => void;
  const slowStartedPromise = new Promise<void>((resolve) => { slowStarted = resolve; });

  const service = new UsageService({
    homeDir: local,
    now: () => clock,
    hosts: {
      list: () => [host],
      backend: () => ({
        commands: (): RemoteCommandRunner => ({
          async run(cmd, max) {
            if (cmd.intent.kind !== "usage-probe") throw new Error("unexpected");
            if (cmd.text.includes("set -euC")) return shell(remote).run(cmd, max);
            const m = usageProbeMarkers(cmd.intent.token);
            const isDiscover = cmd.text.includes(m.discover);
            if (!isDiscover) {
              slowStarted();
              await slowGate;
              const usageLine = JSON.stringify({ response: { response: { five_hour: { utilization: 0.9 } } } });
              return { bytes: Buffer.from([m.begin, `${m.claudeQuota} default\tClaude\t0`, usageLine, m.end].join("\n")), truncated: false };
            }
            const usageLine = JSON.stringify({ response: { response: { five_hour: { utilization: 0.1 } } } });
            return { bytes: Buffer.from([m.begin, `${m.claudeQuota} default\tClaude\t0`, usageLine, m.end].join("\n")), truncated: false };
          },
        }),
      } as HerdrHostBackend),
    },
  });

  // Start slow force refresh at t=now
  const slowPromise = service.snapshot({ force: true });
  await slowStartedPromise;

  // Start faster Auto-Discover Accounts at t=now+60s and wait for it to finish
  clock = now + 60_000;
  const fastSnap = await service.snapshot({ discoverProfiles: true });
  expect(fastSnap.providers.find((p) => p.provider === "claude")?.windows[0]?.remainingPercent).toBe(90);
  await vi.waitFor(() => {
    const disk = JSON.parse(fs.readFileSync(path.join(remote, usagePeerSnapshotRelPath), "utf8")) as UsagePeerHostSnapshotV1;
    expect(disk.writtenAt).toBe(new Date(now + 60_000).toISOString());
  });

  // Now release the slower earlier force-refresh -> must NOT move writtenAt backwards or overwrite newer cache
  releaseSlow();
  await slowPromise;
  await new Promise((r) => setTimeout(r, 40));

  const diskAfterSlow = JSON.parse(fs.readFileSync(path.join(remote, usagePeerSnapshotRelPath), "utf8")) as UsagePeerHostSnapshotV1;
  expect(diskAfterSlow.writtenAt).toBe(new Date(now + 60_000).toISOString());
  expect(diskAfterSlow.providers.find((p) => p.provider === "claude")?.windows[0]?.remainingPercent).toBe(90);
  expect(service.cachedSnapshot()?.providers.find((p) => p.provider === "claude")?.windows[0]?.remainingPercent).toBe(90);

  // Also verify mirrorRemoteUsage itself refuses to overwrite a newer remote snapshot with an older observation
  const newerRemote: UsagePeerHostSnapshotV1 = {
    schemaVersion: 1,
    writtenAt: new Date(now + 180_000).toISOString(),
    hostLabel: "Mini",
    providers: [],
  };
  writePeerHostSnapshot(newerRemote, path.join(remote, usagePeerSnapshotRelPath));
  await mirrorRemoteUsage(shell(remote), "mini", prefs, now + 90_000, {
    schemaVersion: 1,
    writtenAt: new Date(now + 90_000).toISOString(),
    hostLabel: "Older",
    providers: [],
  });
  const preserved = JSON.parse(fs.readFileSync(path.join(remote, usagePeerSnapshotRelPath), "utf8")) as UsagePeerHostSnapshotV1;
  expect(preserved.writtenAt).toBe(newerRemote.writtenAt);
  expect(preserved.hostLabel).toBe("Mini");
});

it("prefers direct quotas to spend-only or expired readings and keeps fresh peer data if a probe fails", () => {
  const token = "abcdef1234567890";
  const m = usageProbeMarkers(token);
  const checkedIso = new Date(now).toISOString();

  // (a) Spend-only fresh peer + successful direct quota -> keeps spend AND adds direct windows
  const spendOnlyPeer: UsagePeerHostSnapshotV1 = {
    schemaVersion: 1,
    writtenAt: new Date(now - 5 * 60_000).toISOString(),
    providers: [
      {
        id: "mini:claude:scan:team:one",
        provider: "claude",
        label: "one",
        hostId: "mini",
        profileKey: "scan:team:one",
        checkedAt: new Date(now - 5 * 60_000).toISOString(),
        status: "ok",
        windows: [],
        thirtyDaysUsd: 12,
        todayUsd: 3,
      },
    ],
  };
  const directWeekly = JSON.stringify({ response: { response: { seven_day: { utilization: 0.3 } } } });
  const rawA = [m.begin, m.peerSnapshot, JSON.stringify(spendOnlyPeer), `${m.claudeQuota} scan:team:one\tone\t0`, directWeekly, m.end].join("\n");
  const assembledA = assembleHostProvidersFromProbe(
    parseUsageProbeOutput(rawA, token)!,
    { hostId: "mini", hostLabel: "Mini", checkedAt: checkedIso, nowMs: now },
    defaultUsageDeckPrefs(),
  );
  const cardA = assembledA.find((p) => p.profileKey === "scan:team:one")!;
  expect(cardA.thirtyDaysUsd).toBe(12);
  expect(cardA.windows).toHaveLength(1);
  expect(cardA.windows[0]?.remainingPercent).toBe(70);

  // (b) 25-minute peer + default 15-minute refresh + successful direct quota -> direct quota wins
  const peer25m: UsagePeerHostSnapshotV1 = {
    schemaVersion: 1,
    writtenAt: new Date(now - 25 * 60_000).toISOString(),
    providers: [
      {
        id: "mini:claude",
        provider: "claude",
        label: "Claude",
        hostId: "mini",
        profileKey: "default",
        checkedAt: new Date(now - 25 * 60_000).toISOString(),
        status: "ok",
        windows: [{ id: "w1", label: "Session", windowKind: "5h", remainingPercent: 40, usedPercent: 60 }],
      },
    ],
  };
  const directFresh = JSON.stringify({ response: { response: { five_hour: { utilization: 0.15 } } } });
  const rawB = [m.begin, m.peerSnapshot, JSON.stringify(peer25m), `${m.claudeQuota} default\tClaude\t0`, directFresh, m.end].join("\n");
  const assembledB = assembleHostProvidersFromProbe(
    parseUsageProbeOutput(rawB, token)!,
    { hostId: "mini", hostLabel: "Mini", checkedAt: checkedIso, nowMs: now },
    defaultUsageDeckPrefs(),
  );
  const cardB = assembledB.find((p) => p.provider === "claude")!;
  expect(cardB.windows[0]?.remainingPercent).toBe(85);

  // (c) Healthy fresh peer + failed direct probe -> preserves peer
  const healthyPeer: UsagePeerHostSnapshotV1 = {
    schemaVersion: 1,
    writtenAt: new Date(now - 5 * 60_000).toISOString(),
    providers: [
      {
        id: "mini:claude",
        provider: "claude",
        label: "Claude",
        hostId: "mini",
        profileKey: "default",
        checkedAt: new Date(now - 5 * 60_000).toISOString(),
        status: "ok",
        windows: [{ id: "w1", label: "Session", windowKind: "5h", remainingPercent: 77, usedPercent: 23 }],
      },
    ],
  };
  const rawC = [m.begin, m.peerSnapshot, JSON.stringify(healthyPeer), `${m.claudeQuota} default\tClaude\t1`, "Error: Keychain locked", m.end].join("\n");
  const assembledC = assembleHostProvidersFromProbe(
    parseUsageProbeOutput(rawC, token)!,
    { hostId: "mini", hostLabel: "Mini", checkedAt: checkedIso, nowMs: now },
    defaultUsageDeckPrefs(),
  );
  const cardC = assembledC.find((p) => p.provider === "claude")!;
  expect(cardC.status).toBe("ok");
  expect(cardC.windows[0]?.remainingPercent).toBe(77);
});

it("reads rate_limits and usage together and keeps the windows when only status follows", () => {
  const checkedAt = new Date(now).toISOString();
  const s1 = parseClaudeHeadlessUsage(
    '{"rate_limits":{"five_hour":{"utilization":0.3}},"usage":{"input_tokens":1}}',
    { hostId: "mini", hostLabel: "Mini", checkedAt },
  );
  expect(s1?.status).toBe("ok");
  expect(s1?.windows).toHaveLength(1);
  expect(s1?.windows[0]?.usedPercent).toBe(30);

  const s2 = parseClaudeHeadlessUsage(
    '{"response":{"response":{"seven_day":{"utilization":0.5}}}}\n{"rate_limits_available":false}',
    { hostId: "mini", hostLabel: "Mini", checkedAt },
  );
  expect(s2?.status).toBe("ok");
  expect(s2?.windows).toHaveLength(1);
  expect(s2?.windows[0]?.usedPercent).toBe(50);

  const s3 = parseClaudeHeadlessUsage(
    '{"usage":{"account":{"email":"dev@example.org","subscriptionType":"team","organizationName":"Studio"},"rate_limits":{"five_hour":{"utilization":0.2}}}}',
    { hostId: "mini", hostLabel: "Mini", checkedAt },
  );
  expect(s3?.account).toBe("dev@example.org");
  expect(s3?.planLabel).toBe("Team");
  expect(s3?.detailRows).toContainEqual({ label: "Organization", value: "Studio" });
  expect(s3?.windows).toHaveLength(1);
});

it("Hardening (Mac): allowlists initialize against bulky unknown fields and flushes unterminated JSON at EOF in Node and Python", () => {
  const root = home();
  const binDir = path.join(root, ".local", "bin");
  fs.mkdirSync(binDir, { recursive: true });
  const fakeClaude = path.join(binDir, "claude");
  fs.writeFileSync(
    fakeClaude,
    [
      "#!/bin/sh",
      '[ "$1" != "--version" ] || { echo "2.1.0"; exit 0; }',
      "read -r init",
      'printf \'{"type":"control_response","request_id":"i1","response":{"response":{"outputStyles":["%045000d"],"account":{"email":"a@example.org","subscriptionType":"max","organizationName":"Studio"}}}}\\n\' 0',
      "read -r usage",
      // Emit complete JSON reply with NO trailing newline right before EOF
      'printf \'{"type":"control_response","response":{"request_id":"u1","response":{"five_hour":{"utilization":0.25}}}}\'',
    ].join("\n"),
    { mode: 0o700 },
  );
  const token = "abcdef1234567890";
  const script = buildUsageProbeScript(token, {
    enabledProviders: { agy: false, codex: false, claude: true, grok: false, cursor: false, custom: false },
    claudeHeadlessProbe: true,
    includeRemoteSpend: false,
    includePeerSnapshot: false,
  });

  for (const forcePython of [false, true]) {
    const cmd = forcePython ? script.replace(/command -v node/g, "command -v absent-node") : script;
    const raw = execFileSync("/bin/sh", ["-c", cmd], {
      env: { HOME: root, PATH: `${path.dirname(process.execPath)}:/usr/bin:/bin` },
      cwd: root,
      encoding: "utf8",
    });
    const parsed = parseUsageProbeOutput(raw, token);
    expect(parsed?.claudeQuotas).toHaveLength(1);
    const snap = parseClaudeHeadlessUsage(parsed!.claudeQuotas[0]!.output, {
      hostId: "mini",
      hostLabel: "Mini",
      checkedAt: new Date(now).toISOString(),
    });
    expect(snap?.status).toBe("ok");
    expect(snap?.account).toBe("a@example.org");
    expect(snap?.planLabel).toBe("Max");
    expect(snap?.windows).toHaveLength(1);
    expect(snap?.windows[0]?.remainingPercent).toBe(75);
  }
});

it("H1: never rewrites remote snapshot on unmatched peer fallbacks, fresh peer-only reads, or stale 48h Codex tails", async () => {
  const local = home(), remote = home();
  const baseMs = Date.parse("2026-12-14T12:00:00Z");
  const tenAmIso = "2026-12-14T10:00:00.000Z";
  const fiveMinAgoIso = new Date(baseMs - 5 * 60_000).toISOString();
  const fortyEightHoursAgoMs = baseMs - 48 * 60 * 60_000;
  const fortyEightHoursAgoIso = new Date(fortyEightHoursAgoMs).toISOString();

  let clock = baseMs;
  let scenario: "unmatched-peer" | "scan-fallback" | "fresh-peer-only" | "stale-codex-only" = "unmatched-peer";
  const host: HostView = {
    id: "mini", name: "Mini", kind: "ssh", state: "connected", address: "u@mini:22",
    platform: "macOS", topology: null, fetchedAtMs: baseMs, error: null, connection: 1,
  };

  const tenAmPeer: UsagePeerHostSnapshotV1 = {
    schemaVersion: 1,
    writtenAt: tenAmIso,
    hostLabel: "This Mac",
    providers: [
      {
        id: "this-mac:claude",
        provider: "claude",
        label: "Claude",
        hostId: "this-mac",
        hostLabel: "This Mac",
        profileKey: "default",
        checkedAt: tenAmIso,
        dataUpdatedAt: tenAmIso,
        status: "ok",
        windows: [{ id: "w1", label: "Session", windowKind: "5h", remainingPercent: 77, usedPercent: 23 }],
        todayUsd: 12,
        thirtyDaysUsd: 12,
        sourceKind: "claude-headless",
      },
    ],
  };

  const scanFallbackPeer: UsagePeerHostSnapshotV1 = {
    schemaVersion: 1,
    writtenAt: tenAmIso,
    hostLabel: "This Mac",
    providers: [
      {
        id: "this-mac:claude:scan:team:one",
        provider: "claude",
        label: "one",
        hostId: "this-mac",
        hostLabel: "This Mac",
        profileKey: "scan:team:one",
        checkedAt: tenAmIso,
        dataUpdatedAt: tenAmIso,
        status: "ok",
        windows: [{ id: "w1", label: "Session", windowKind: "5h", remainingPercent: 68, usedPercent: 32 }],
        sourceKind: "claude-headless",
      },
    ],
  };

  const freshFiveMinPeer: UsagePeerHostSnapshotV1 = {
    schemaVersion: 1,
    writtenAt: fiveMinAgoIso,
    hostLabel: "Mini",
    providers: [
      {
        id: "mini:claude",
        provider: "claude",
        label: "Claude",
        hostId: "mini",
        hostLabel: "Mini",
        profileKey: "default",
        checkedAt: fiveMinAgoIso,
        dataUpdatedAt: fiveMinAgoIso,
        status: "ok",
        windows: [{ id: "w1", label: "Session", windowKind: "5h", remainingPercent: 82, usedPercent: 18 }],
        sourceKind: "claude-headless",
      },
    ],
  };

  const service = new UsageService({
    homeDir: local,
    now: () => clock,
    hosts: {
      list: () => [host],
      backend: () => ({
        commands: (): RemoteCommandRunner => ({
          async run(cmd, max) {
            if (cmd.intent.kind !== "usage-probe") throw new Error("unexpected");
            if (cmd.text.includes("set -euC")) return shell(remote).run(cmd, max);
            const m = usageProbeMarkers(cmd.intent.token);
            if (scenario === "unmatched-peer") {
              // Claude section omitted completely (Claude absent on remote host)
              return {
                bytes: Buffer.from([
                  m.begin,
                  m.peerSnapshot,
                  JSON.stringify(tenAmPeer),
                  `${m.agyMode} missing`,
                  `${m.agyExit} 127`,
                  m.end,
                ].join("\n")),
                truncated: false,
              };
            }
            if (scenario === "scan-fallback") {
              return {
                bytes: Buffer.from([
                  m.begin,
                  m.peerSnapshot,
                  JSON.stringify(scanFallbackPeer),
                  `${m.agyMode} missing`,
                  `${m.agyExit} 127`,
                  `${m.claudeQuota} default\tClaude\t1`,
                  "Error: Keychain locked",
                  m.end,
                ].join("\n")),
                truncated: false,
              };
            }
            if (scenario === "fresh-peer-only") {
              return {
                bytes: Buffer.from([
                  m.begin,
                  m.peerSnapshot,
                  JSON.stringify(freshFiveMinPeer),
                  m.end,
                ].join("\n")),
                truncated: false,
              };
            }
            // stale-codex-only: 48h-old Codex transcript tail only, no Claude
            const staleCodexLine = JSON.stringify({
              timestamp: fortyEightHoursAgoIso,
              payload: {
                rate_limits: {
                  primary: { used_percent: 84, window_minutes: 300 },
                },
              },
            });
            return {
              bytes: Buffer.from([
                m.begin,
                `${m.agyMode} missing`,
                `${m.agyExit} 127`,
                `${m.codexTail} default\tCodex\t${Math.floor(fortyEightHoursAgoMs / 1000)}`,
                staleCodexLine,
                m.end,
              ].join("\n")),
              truncated: false,
            };
          },
        }),
      } as HerdrHostBackend),
    },
  });

  const remoteSnapPath = path.join(remote, usagePeerSnapshotRelPath);
  const remoteCfgPath = path.join(remote, usageHostConfigRelPath);

  // (a1) 10:00 peer Claude card + Claude absent on 12:00 probe -> disk must stay at 10:00
  writePeerHostSnapshot(tenAmPeer, remoteSnapPath);
  scenario = "unmatched-peer";
  clock = baseMs;
  const snapA = await service.snapshot({ force: true });
  expect(snapA.providers.find((p) => p.provider === "claude")?.windows[0]?.remainingPercent).toBe(77);
  await vi.waitFor(() => {
    const cfg = JSON.parse(fs.readFileSync(remoteCfgPath, "utf8"));
    expect(cfg.writtenAt).toBe(baseMs);
  });
  const diskA = JSON.parse(fs.readFileSync(remoteSnapPath, "utf8")) as UsagePeerHostSnapshotV1;
  expect(diskA.writtenAt).toBe(tenAmIso);
  expect(diskA.providers[0]?.hostId).toBe("this-mac");

  // (a2) Failed default Claude + unmatched scan:team:one peer fallback -> disk must stay at 10:00
  fs.rmSync(remoteSnapPath);
  writePeerHostSnapshot(scanFallbackPeer, remoteSnapPath);
  scenario = "scan-fallback";
  clock = baseMs + 10_000;
  await service.snapshot({ force: true });
  await vi.waitFor(() => {
    const cfg = JSON.parse(fs.readFileSync(remoteCfgPath, "utf8"));
    expect(cfg.writtenAt).toBe(baseMs + 10_000);
  });
  expect((JSON.parse(fs.readFileSync(remoteSnapPath, "utf8")) as UsagePeerHostSnapshotV1).writtenAt).toBe(tenAmIso);

  // (a3) Fresh 5-minute peer-only read -> must NOT advance writtenAt on disk
  fs.rmSync(remoteSnapPath);
  writePeerHostSnapshot(freshFiveMinPeer, remoteSnapPath);
  scenario = "fresh-peer-only";
  clock = baseMs + 20_000;
  await service.snapshot({ force: true });
  await vi.waitFor(() => {
    const cfg = JSON.parse(fs.readFileSync(remoteCfgPath, "utf8"));
    expect(cfg.writtenAt).toBe(baseMs + 20_000);
  });
  expect((JSON.parse(fs.readFileSync(remoteSnapPath, "utf8")) as UsagePeerHostSnapshotV1).writtenAt).toBe(fiveMinAgoIso);

  // (b) 5-minute-old good mini mirror + 48h-old stale Codex tail only -> must NOT overwrite and erase Claude window
  scenario = "stale-codex-only";
  clock = baseMs + 30_000;
  const staleSnap = await service.snapshot({ force: true });
  expect(staleSnap.providers.find((p) => p.provider === "codex")?.stale).toBe(true);
  await vi.waitFor(() => {
    const cfg = JSON.parse(fs.readFileSync(remoteCfgPath, "utf8"));
    expect(cfg.writtenAt).toBe(baseMs + 30_000);
  });
  const diskAfterStale = JSON.parse(fs.readFileSync(remoteSnapPath, "utf8")) as UsagePeerHostSnapshotV1;
  expect(diskAfterStale.writtenAt).toBe(fiveMinAgoIso);
  expect(diskAfterStale.providers.find((p) => p.provider === "claude")?.windows[0]?.remainingPercent).toBe(82);
});

it("H2: coordinates writePeerHostSnapshot and putMirror shell with a shared host-local lock without rollback or lock leaks", async () => {
  const root = home();
  const snapPath = path.join(root, usagePeerSnapshotRelPath);
  const lockPath = path.join(path.dirname(snapPath), ".usage-host-snapshot-v1.lock");

  const asyncShell = (targetHome: string): RemoteCommandRunner => ({
    run(command) {
      return new Promise((resolve, reject) => {
        const child = spawn("/bin/sh", ["-c", command.text], {
          env: { HOME: targetHome, PATH: "/usr/bin:/bin" },
          cwd: targetHome,
          stdio: ["ignore", "pipe", "pipe"],
        });
        const chunks: Buffer[] = [];
        child.stdout.on("data", (d: Buffer) => chunks.push(d));
        child.on("error", reject);
        child.on("close", (code) => {
          if (code !== 0) reject(new Error(`shell exited ${code}`));
          else resolve({ bytes: Buffer.concat(chunks), truncated: false });
        });
      });
    },
  });

  const t1149 = Date.parse("2026-12-14T11:49:00.000Z");
  const t1155 = Date.parse("2026-12-14T11:55:00.000Z");
  const t1159 = Date.parse("2026-12-14T11:59:00.000Z");
  const padding = "x".repeat(8_000);
  const heavySeed: UsagePeerHostSnapshotV1 = {
    schemaVersion: 1,
    writtenAt: new Date(t1149).toISOString(),
    hostLabel: "Seed",
    providers: Array.from({ length: 40 }, (_, i) => ({
      id: `this-mac:claude:seat-${i}`,
      provider: "claude" as const,
      label: `Seat ${i}`,
      hostId: "this-mac",
      profileKey: `seat-${i}`,
      checkedAt: new Date(t1149).toISOString(),
      status: "ok" as const,
      windows: [{ id: "w1", label: "Session", windowKind: "5h" as const, remainingPercent: 50, usedPercent: 50 }],
      detailRows: [{ label: "Note", value: padding }],
    })),
  };

  for (const delayMs of [0, 2, 5, 10, 15, 25]) {
    fs.rmSync(snapPath, { force: true });
    writePeerHostSnapshot(heavySeed, snapPath);

    const olderMirror: UsagePeerHostSnapshotV1 = {
      schemaVersion: 1,
      writtenAt: new Date(t1155).toISOString(),
      hostLabel: "OlderMirror",
      providers: [],
    };
    const newerLocal: UsagePeerHostSnapshotV1 = {
      schemaVersion: 1,
      writtenAt: new Date(t1159).toISOString(),
      hostLabel: "NewerLocal",
      providers: [],
    };

    const mirrorPromise = mirrorRemoteUsage(asyncShell(root), "mini", prefs, t1155, olderMirror);
    await new Promise((r) => setTimeout(r, delayMs));
    writePeerHostSnapshot(newerLocal, snapPath);
    await mirrorPromise;

    const finalDisk = JSON.parse(fs.readFileSync(snapPath, "utf8")) as UsagePeerHostSnapshotV1;
    expect(finalDisk.writtenAt).toBe(new Date(t1159).toISOString());
    expect(finalDisk.hostLabel).toBe("NewerLocal");
    expect(fs.existsSync(lockPath)).toBe(false);
  }

  // Reverse direction: a delayed older local write must never roll back a newer snapshot on disk
  const olderLocalAfterNewer = writePeerHostSnapshot(
    { schemaVersion: 1, writtenAt: new Date(t1155).toISOString(), hostLabel: "StaleLocal", providers: [] },
    snapPath,
  );
  expect(olderLocalAfterNewer.writtenAt).toBe(new Date(t1159).toISOString());
  expect((JSON.parse(fs.readFileSync(snapPath, "utf8")) as UsagePeerHostSnapshotV1).hostLabel).toBe("NewerLocal");
  expect(fs.existsSync(lockPath)).toBe(false);

  // Stale lock recovery: a 20s-old abandoned lock directory is recovered cleanly
  fs.mkdirSync(lockPath, { mode: 0o700 });
  const staleTime = new Date(Date.now() - 20_000);
  fs.utimesSync(lockPath, staleTime, staleTime);
  const t1200 = Date.parse("2026-12-14T12:00:00.000Z");
  writePeerHostSnapshot(
    { schemaVersion: 1, writtenAt: new Date(t1200).toISOString(), hostLabel: "Recovered", providers: [] },
    snapPath,
  );
  expect((JSON.parse(fs.readFileSync(snapPath, "utf8")) as UsagePeerHostSnapshotV1).hostLabel).toBe("Recovered");
  expect(fs.existsSync(lockPath)).toBe(false);
});

it("H3: shares local observation generation across snapshot() and refreshLocalHost() before mutating caches or disk", async () => {
  const baseMs = Date.parse("2026-12-14T12:00:00.000Z");

  // (a) Slow snapshot({force:true}) + fast snapshot({discoverProfiles:true}) + subsequent snapshot() within TTL
  {
    const root = home();
    const peerPath = path.join(root, usagePeerSnapshotRelPath);
    const snapFile = path.join(root, "usage-last-snapshot.json");
    let clock = baseMs;
    let connectedHosts: HostView[] = [];
    let probeCalls = 0;
    let releaseSlow!: () => void;
    const slowGate = new Promise<void>((resolve) => { releaseSlow = resolve; });
    let slowStarted!: () => void;
    const slowStartedP = new Promise<void>((resolve) => { slowStarted = resolve; });

    const service = new UsageService({
      homeDir: root,
      peerSnapshotPath: peerPath,
      snapshotCacheFile: snapFile,
      now: () => clock,
      hosts: {
        list: () => connectedHosts,
        backend: () => ({
          commands: (): RemoteCommandRunner => ({
            async run(cmd) {
              if (cmd.intent.kind !== "usage-probe") throw new Error("unexpected");
              const m = usageProbeMarkers(cmd.intent.token);
              return { bytes: Buffer.from([m.begin, `${m.agyMode} missing`, `${m.agyExit} 127`, m.end].join("\n")), truncated: false };
            },
          }),
        } as HerdrHostBackend),
      },
      claudeProber: {
        async probe() {
          probeCalls += 1;
          const callNum = probeCalls;
          if (callNum === 1) {
            slowStarted();
            await slowGate;
            return JSON.stringify({ response: { response: { five_hour: { utilization: 0.9 } } } });
          }
          return JSON.stringify({ response: { response: { five_hour: { utilization: 0.1 } } } });
        },
      },
    });
    service.setPrefs({ includeThisMac: true, claudeHeadlessProbe: true });

    const slowP = service.snapshot({ force: true });
    await slowStartedP;

    clock = baseMs + 60_000;
    const fastSnap = await service.snapshot({ discoverProfiles: true });
    expect(fastSnap.providers.find((p) => p.id === "this-mac:claude")?.windows[0]?.remainingPercent).toBe(90);

    releaseSlow();
    await slowP;

    // Connect an SSH host so snapshot fingerprint changes within TTL -> must hit claudeCache (still 90%, NOT 10%)
    connectedHosts = [{
      id: "mini", name: "Mini", kind: "ssh", state: "connected", address: "u@mini:22",
      platform: "macOS", topology: null, fetchedAtMs: clock, error: null, connection: 1,
    }];
    clock = baseMs + 70_000;
    const afterTtlSnap = await service.snapshot();
    expect(probeCalls).toBe(2);
    expect(afterTtlSnap.providers.find((p) => p.id === "this-mac:claude")?.windows[0]?.remainingPercent).toBe(90);
    const peerDisk = JSON.parse(fs.readFileSync(peerPath, "utf8")) as UsagePeerHostSnapshotV1;
    expect(peerDisk.providers.find((p) => p.id === "this-mac:claude")?.windows[0]?.remainingPercent).toBe(90);
  }

  // (b) Slow refreshLocalHost({force:true}) + fast snapshot({discoverProfiles:true})
  {
    const root = home();
    const peerPath = path.join(root, usagePeerSnapshotRelPath);
    const snapFile = path.join(root, "usage-last-snapshot.json");
    let clock = baseMs;
    let probeCalls = 0;
    let releaseSlow!: () => void;
    const slowGate = new Promise<void>((resolve) => { releaseSlow = resolve; });
    let slowStarted!: () => void;
    const slowStartedP = new Promise<void>((resolve) => { slowStarted = resolve; });

    const service = new UsageService({
      homeDir: root,
      peerSnapshotPath: peerPath,
      snapshotCacheFile: snapFile,
      now: () => clock,
      hosts: { list: () => [], backend: () => null },
      claudeProber: {
        async probe() {
          probeCalls += 1;
          const callNum = probeCalls;
          if (callNum === 1) {
            slowStarted();
            await slowGate;
            return JSON.stringify({ response: { response: { five_hour: { utilization: 0.9 } } } });
          }
          return JSON.stringify({ response: { response: { five_hour: { utilization: 0.1 } } } });
        },
      },
    });
    service.setPrefs({ includeThisMac: true, claudeHeadlessProbe: true });

    const slowRefreshP = service.refreshLocalHost({ force: true });
    await slowStartedP;

    clock = baseMs + 60_000;
    const fastSnap = await service.snapshot({ discoverProfiles: true });
    expect(fastSnap.providers.find((p) => p.id === "this-mac:claude")?.windows[0]?.remainingPercent).toBe(90);

    releaseSlow();
    await slowRefreshP;

    const diskDeck = JSON.parse(fs.readFileSync(snapFile, "utf8")) as { checkedAt: string; providers: { id: string; windows: { remainingPercent: number }[] }[] };
    const diskPeer = JSON.parse(fs.readFileSync(peerPath, "utf8")) as UsagePeerHostSnapshotV1;
    expect(diskDeck.checkedAt).toBe(new Date(baseMs + 60_000).toISOString());
    expect(diskDeck.providers.find((p) => p.id === "this-mac:claude")?.windows[0]?.remainingPercent).toBe(90);
    expect(diskPeer.writtenAt).toBe(new Date(baseMs + 60_000).toISOString());
    expect(diskPeer.providers.find((p) => p.id === "this-mac:claude")?.windows[0]?.remainingPercent).toBe(90);
  }
});

it("H4 (Mac): selects complete direct spend as a unit over stale peer spend while partial direct spend preserves complete peer spend", () => {
  const token = "abcdef1234567890";
  const m = usageProbeMarkers(token);
  const checkedIso = new Date(now).toISOString();
  const peer25mIso = new Date(now - 25 * 60_000).toISOString();

  const peer25m: UsagePeerHostSnapshotV1 = {
    schemaVersion: 1,
    writtenAt: peer25mIso,
    providers: [
      {
        id: "mini:claude",
        provider: "claude",
        label: "Claude",
        hostId: "mini",
        profileKey: "default",
        checkedAt: peer25mIso,
        status: "ok",
        windows: [{ id: "w1", label: "Session", windowKind: "5h", remainingPercent: 77, usedPercent: 23 }],
        todayUsd: 12,
        thirtyDaysUsd: 12,
        tokens30d: 1200,
        cacheSavingsUsd: 2,
        dailyTrend: [{ date: "2026-12-13", costUsd: 12, tokens: 1200 }],
      },
      {
        id: "mini:claude:scan:team:one",
        provider: "claude",
        label: "one",
        hostId: "mini",
        profileKey: "scan:team:one",
        checkedAt: peer25mIso,
        status: "ok",
        windows: [{ id: "w2", label: "Session", windowKind: "5h", remainingPercent: 77, usedPercent: 23 }],
        todayUsd: 12,
        thirtyDaysUsd: 12,
        tokens30d: 1200,
      },
      {
        id: "mini:claude:work",
        provider: "claude",
        label: "Work",
        hostId: "mini",
        profileKey: "work",
        checkedAt: peer25mIso,
        status: "ok",
        windows: [{ id: "w3", label: "Session", windowKind: "5h", remainingPercent: 77, usedPercent: 23 }],
        todayUsd: 12,
        thirtyDaysUsd: 12,
        tokens30d: 1200,
      },
    ],
    hostSpend: {
      profiles: [],
      total30dUsd: 36,
      todayUsd: 36,
      yesterdayUsd: 0,
      totalTokens30d: 3600,
    },
  };

  const directQuota = JSON.stringify({ response: { response: { five_hour: { utilization: 0.15 } } } });
  const completeSpendPayload = JSON.stringify({
    profiles: [
      { provider: "claude", profileKey: "default", profileLabel: "Claude", todayUsd: 19, yesterdayUsd: 0, thirtyDaysUsd: 19, tokens30d: 1900, daily: [{ date: "2026-12-13", costUsd: 19, tokens: 1900 }] },
      { provider: "claude", profileKey: "scan:team:one", profileLabel: "one", todayUsd: 19, yesterdayUsd: 0, thirtyDaysUsd: 19, tokens30d: 1900, daily: [{ date: "2026-12-13", costUsd: 19, tokens: 1900 }] },
      { provider: "claude", profileKey: "work", profileLabel: "Work", todayUsd: 19, yesterdayUsd: 0, thirtyDaysUsd: 19, tokens30d: 1900, daily: [{ date: "2026-12-13", costUsd: 19, tokens: 1900 }] },
    ],
  });

  const rawComplete = [
    m.begin,
    m.peerSnapshot,
    JSON.stringify(peer25m),
    `${m.claudeQuota} default\tClaude\t0`,
    directQuota,
    `${m.claudeQuota} scan:team:one\tone\t0`,
    directQuota,
    `${m.claudeQuota} work\tWork\t0`,
    directQuota,
    m.remoteSpend,
    completeSpendPayload,
    m.end,
  ].join("\n");

  const assembledComplete = assembleHostProvidersFromProbe(
    parseUsageProbeOutput(rawComplete, token)!,
    { hostId: "mini", hostLabel: "Mini", checkedAt: checkedIso, nowMs: now },
    defaultUsageDeckPrefs(),
  );
  for (const pk of ["default", "scan:team:one", "work"]) {
    const card = assembledComplete.find((p) => p.provider === "claude" && (p.profileKey ?? "default") === pk)!;
    expect(card.windows[0]?.remainingPercent).toBe(85);
    expect(card.todayUsd).toBe(19);
    expect(card.thirtyDaysUsd).toBe(19);
    expect(card.tokens30d).toBe(1900);
    // Spend selected as a unit: old peer cacheSavingsUsd must not leak onto direct spend record
    expect(card.cacheSavingsUsd).toBeUndefined();
  }

  // Partial direct spend still preserves complete peer $12
  const partialSpendPayload = JSON.stringify({
    partial: { filesDone: 1, filesTotal: 5 },
    profiles: [
      { provider: "claude", profileKey: "default", profileLabel: "Claude", todayUsd: 4, yesterdayUsd: 0, thirtyDaysUsd: 4, tokens30d: 400, daily: [] },
    ],
  });
  const rawPartial = [
    m.begin,
    m.peerSnapshot,
    JSON.stringify(peer25m),
    `${m.claudeQuota} default\tClaude\t0`,
    directQuota,
    m.remoteSpend,
    partialSpendPayload,
    m.end,
  ].join("\n");
  const assembledPartial = assembleHostProvidersFromProbe(
    parseUsageProbeOutput(rawPartial, token)!,
    { hostId: "mini", hostLabel: "Mini", checkedAt: checkedIso, nowMs: now },
    defaultUsageDeckPrefs(),
  );
  const partialDefault = assembledPartial.find((p) => p.provider === "claude" && (p.profileKey ?? "default") === "default")!;
  expect(partialDefault.windows[0]?.remainingPercent).toBe(85);
  expect(partialDefault.todayUsd).toBe(12);
  expect(partialDefault.thirtyDaysUsd).toBe(12);
  expect(partialDefault.tokens30d).toBe(1200);
});

it("M1 (Mac): probes uncovered spend-only sibling in Node and ignores bare mtime when Node is absent", () => {
  const root = home();
  for (const dir of [".cache/adari", ".local/bin", "seats/one", "seats/two"]) {
    fs.mkdirSync(path.join(root, dir), { recursive: true });
  }
  const probeLog = path.join(root, "probed.log");
  const fakeClaude = path.join(root, ".local/bin/claude");
  fs.writeFileSync(
    fakeClaude,
    [
      "#!/bin/sh",
      '[ "$1" != "--version" ] || { echo "2.1.0"; exit 0; }',
      'printf "%s\\n" "${CLAUDE_CONFIG_DIR:-default}" >> "$HOME/probed.log"',
      "read -r init",
      'printf \'{"type":"control_response","request_id":"i1","response":{"response":{"account":{"subscriptionType":"max"}}}}\\n\'',
      "read -r usage",
      'printf \'{"type":"control_response","response":{"request_id":"u1","response":{"five_hour":{"utilization":0.2}}}}\\n\'',
    ].join("\n"),
    { mode: 0o700 },
  );

  const peerFile = path.join(root, usagePeerSnapshotRelPath);
  const nowReal = Date.now();
  const threeMinAgoIso = new Date(nowReal - 3 * 60_000).toISOString();
  const twoHoursAgoIso = new Date(nowReal - 2 * 60 * 60_000).toISOString();
  const token = "abcdef1234567890";

  // (a) Mac Node helper: one has fresh live window, two has 3-minute spend-only card -> must probe two (and skip one)
  const siblingPeer: UsagePeerHostSnapshotV1 = {
    schemaVersion: 1,
    writtenAt: threeMinAgoIso,
    providers: [
      {
        id: "this-mac:claude:scan:team:one",
        provider: "claude",
        label: "one",
        hostId: "this-mac",
        profileKey: "scan:team:one",
        checkedAt: threeMinAgoIso,
        status: "ok",
        windows: [{ id: "w1", label: "Session", windowKind: "5h", remainingPercent: 88, usedPercent: 12 }],
      },
      {
        id: "this-mac:claude:scan:team:two",
        provider: "claude",
        label: "two",
        hostId: "this-mac",
        profileKey: "scan:team:two",
        checkedAt: threeMinAgoIso,
        status: "ok",
        windows: [],
        todayUsd: 5,
        thirtyDaysUsd: 12,
      },
    ],
  };
  fs.writeFileSync(peerFile, JSON.stringify(siblingPeer), { mode: 0o600 });
  const scanScript = buildUsageProbeScript(token, {
    hostId: "mini",
    enabledProviders: { agy: false, codex: false, claude: true, grok: false, cursor: false, custom: false },
    claudeHeadlessProbe: true,
    profileScanDirs: [{ id: "team", provider: "claude", parentDir: "~/seats", hostId: "mini" }],
    includeRemoteSpend: false,
    includePeerSnapshot: true,
    refreshMinutes: 15,
  });
  fs.rmSync(probeLog, { force: true });
  execFileSync("/bin/sh", ["-c", scanScript], {
    env: { HOME: root, PATH: `${path.dirname(process.execPath)}:/usr/bin:/bin` },
    cwd: root,
    encoding: "utf8",
  });
  const probedNode = fs.readFileSync(probeLog, "utf8");
  expect(probedNode).toContain("seats/two");
  expect(probedNode).not.toContain("seats/one");

  // (b) Absent Node (Python-only AND shell-only): freshly touched mtime with 2h-old writtenAt OR fresh spend-only default -> must probe Claude
  const defaultScript = buildUsageProbeScript(token, {
    hostId: "mini",
    enabledProviders: { agy: false, codex: false, claude: true, grok: false, cursor: false, custom: false },
    claudeHeadlessProbe: true,
    includeRemoteSpend: false,
    includePeerSnapshot: true,
    refreshMinutes: 15,
  });
  const noNodePythonScript = defaultScript.replace(/command -v node/g, "command -v absent-node");
  const noNodeNoPythonScript = noNodePythonScript.replace(/command -v python3/g, "command -v absent-python3");

  const staleWrittenPeer: UsagePeerHostSnapshotV1 = {
    schemaVersion: 1,
    writtenAt: twoHoursAgoIso,
    providers: [
      {
        id: "this-mac:claude",
        provider: "claude",
        label: "Claude",
        hostId: "this-mac",
        profileKey: "default",
        checkedAt: twoHoursAgoIso,
        status: "ok",
        windows: [{ id: "w1", label: "Session", windowKind: "5h", remainingPercent: 80, usedPercent: 20 }],
      },
    ],
  };
  const spendOnlyDefaultPeer: UsagePeerHostSnapshotV1 = {
    schemaVersion: 1,
    writtenAt: threeMinAgoIso,
    providers: [
      {
        id: "this-mac:claude",
        provider: "claude",
        label: "Claude",
        hostId: "this-mac",
        profileKey: "default",
        checkedAt: threeMinAgoIso,
        status: "ok",
        windows: [],
        todayUsd: 5,
        thirtyDaysUsd: 12,
      },
    ],
  };

  for (const peerPayload of [staleWrittenPeer, spendOnlyDefaultPeer]) {
    fs.writeFileSync(peerFile, JSON.stringify(peerPayload), { mode: 0o600 });
    for (const scriptVariant of [noNodePythonScript, noNodeNoPythonScript]) {
      fs.rmSync(probeLog, { force: true });
      execFileSync("/bin/sh", ["-c", scriptVariant], {
        env: { HOME: root, PATH: "/usr/bin:/bin" },
        cwd: root,
        encoding: "utf8",
      });
      const probed = fs.existsSync(probeLog) ? fs.readFileSync(probeLog, "utf8") : "";
      expect(probed).toContain("default");
    }
  }
});

it("M3 + NSNull (Mac): ignores empty window objects and parses sibling usage/rateLimits keys", () => {
  const checkedAt = new Date(now).toISOString();

  // 1. Empty five_hour in rate_limits must not shadow real seven_day in usage
  const s1 = parseClaudeHeadlessUsage(
    '{"rate_limits":{"five_hour":{}},"usage":{"seven_day":{"utilization":0.5}}}',
    { hostId: "mini", hostLabel: "Mini", checkedAt },
  );
  expect(s1?.status).toBe("ok");
  expect(s1?.windows).toHaveLength(1);
  expect(s1?.windows[0]?.windowKind).toBe("weekly");
  expect(s1?.windows[0]?.usedPercent).toBe(50);

  // 2. Trailing empty window object with rate_limits_available:false must not discard earlier valid weekly window
  const s2 = parseClaudeHeadlessUsage(
    '{"seven_day":{"utilization":0.5}}\n{"rate_limits_available":false,"five_hour":{}}',
    { hostId: "mini", hostLabel: "Mini", checkedAt },
  );
  expect(s2?.status).toBe("ok");
  expect(s2?.windows).toHaveLength(1);
  expect(s2?.windows[0]?.windowKind).toBe("weekly");
  expect(s2?.windows[0]?.usedPercent).toBe(50);

  // 3. Explicit null rate_limits must not shadow valid camelCase rateLimits
  const s3 = parseClaudeHeadlessUsage(
    '{"rate_limits":null,"rateLimits":{"five_hour":{"utilization":0.3}}}',
    { hostId: "mini", hostLabel: "Mini", checkedAt },
  );
  expect(s3?.status).toBe("ok");
  expect(s3?.windows).toHaveLength(1);
  expect(s3?.windows[0]?.windowKind).toBe("5h");
  expect(s3?.windows[0]?.usedPercent).toBe(30);
});
