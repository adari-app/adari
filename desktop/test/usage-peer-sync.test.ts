import fs from "node:fs";
import net from "node:net";
import os from "node:os";
import path from "node:path";

import { afterEach, describe, expect, it, vi } from "vitest";

import { NeedsNotifier, RecordedNotifyPort, memoryNotifySettings } from "../src/main/needs-notifier";
import type { HerdrHostBackend } from "../src/main/herdr/backend";
import { UsagePeerHostServer, writePeerHostSnapshot } from "../src/main/usage-peer-host";
import { UsageService, memoryUsageSettings } from "../src/main/usage-service";
import { UsageSpendScanner } from "../src/main/usage-spend";
import { bundledPricing } from "../src/shared/dynamic-catalog";
import type { HostView } from "../src/shared/ipc-contract";
import { emptyNeedsYouReport, menuBarView, type NeedsYouReport } from "../src/shared/needs-notify";
import type { RemoteCommand, RemoteCommandOutput, RemoteCommandRunner } from "../src/shared/remote-command";
import {
  assembleHostProvidersFromProbe,
  buildApiValueSummary,
  buildMenuBarUsageSummary,
  buildUsageProbeScript,
  defaultUsageDeckPrefs,
  parsePeerHostSnapshot,
  parseUsageProbeOutput,
  usageProbeMarkers,
  type UsageDeckSnapshot,
  type UsagePeerHostSnapshotV1,
  type UsageProviderSnapshot,
} from "../src/shared/usage-quota";

const tempDirs: string[] = [];
const openServers: UsagePeerHostServer[] = [];

function makeTempDir(prefix = "ap-"): string {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), prefix));
  tempDirs.push(dir);
  return dir;
}

function sendUnixLine(socketPath: string, payload: string): Promise<string> {
  return new Promise((resolve, reject) => {
    const client = net.createConnection(socketPath);
    let data = "";
    const timer = setTimeout(() => {
      client.destroy();
      reject(new Error("Timed out waiting for Unix socket reply"));
    }, 5_000);
    client.on("connect", () => {
      client.write(payload);
    });
    client.on("data", (chunk) => {
      data += chunk.toString("utf8");
    });
    client.on("end", () => {
      clearTimeout(timer);
      resolve(data);
    });
    client.on("error", (err) => {
      clearTimeout(timer);
      reject(err);
    });
  });
}

afterEach(async () => {
  vi.useRealTimers();
  while (openServers.length > 0) {
    const srv = openServers.pop()!;
    await srv.close();
  }
  while (tempDirs.length > 0) {
    const dir = tempDirs.pop()!;
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

describe("UsagePeerHostServer and writePeerHostSnapshot", () => {
  it("writes snapshot atomically with 0700 dir, 0600 file, 0600 socket, strips credentials, excludes OpenRouter, and serves snapshot/refresh with 15s throttle", async () => {
    const root = makeTempDir();
    const cacheDir = path.join(root, "adari");
    const snapshotPath = path.join(cacheDir, "usage-host-snapshot-v1.json");
    const socketPath = path.join(cacheDir, "usage.sock");

    let currentNow = Date.parse("2026-12-08T12:00:00Z");
    const rawSnapshot = {
      schemaVersion: 1 as const,
      writtenAt: new Date(currentNow).toISOString(),
      hostLabel: "Host A",
      access_token: "secret-top-token",
      providers: [
        {
          id: "this-mac:claude:seat-a",
          provider: "claude",
          label: "seat-a",
          hostId: "this-mac",
          hostLabel: "This Mac",
          profileKey: "seat-a",
          checkedAt: new Date(currentNow).toISOString(),
          status: "ok",
          oauthToken: "secret-nested-oauth",
          windows: [
            { id: "w1", label: "Session", windowKind: "5h", remainingPercent: 85, usedPercent: 15 },
            { id: "w2", label: "Weekly", windowKind: "weekly", remainingPercent: 62, usedPercent: 38 },
            { id: "w3", label: "Fable weekly", windowKind: "weekly", remainingPercent: 12, usedPercent: 88 },
          ],
          todayUsd: 42.5,
          thirtyDaysUsd: 1_250,
          tokens30d: 9_000_000,
        },
        {
          id: "this-mac:openrouter",
          provider: "openrouter",
          label: "OpenRouter",
          hostId: "this-mac",
          checkedAt: new Date(currentNow).toISOString(),
          status: "ok",
          windows: [],
        },
      ],
      hostSpend: {
        profiles: [
          {
            provider: "claude",
            profileKey: "seat-a",
            profileLabel: "seat-a",
            todayUsd: 42.5,
            yesterdayUsd: 30,
            thirtyDaysUsd: 1_250,
            tokens30d: 9_000_000,
            daily: [{ date: "2026-12-08", costUsd: 42.5, tokens: 400_000 }],
          },
          {
            provider: "openrouter",
            profileKey: "default",
            profileLabel: "OpenRouter",
            todayUsd: 5,
            yesterdayUsd: 5,
            thirtyDaysUsd: 100,
            tokens30d: 100_000,
            daily: [],
          },
        ],
        total30dUsd: 1_250,
        todayUsd: 42.5,
        yesterdayUsd: 30,
        totalTokens30d: 9_000_000,
      },
      providerErrors: {
        openrouter: "should be dropped",
      },
    } as unknown as UsagePeerHostSnapshotV1;

    let latest = writePeerHostSnapshot(rawSnapshot, snapshotPath);

    expect(fs.statSync(cacheDir).mode & 0o777).toBe(0o700);
    expect(fs.statSync(snapshotPath).mode & 0o777).toBe(0o600);

    const diskRaw = fs.readFileSync(snapshotPath, "utf8");
    expect(diskRaw).not.toContain("secret-top-token");
    expect(diskRaw).not.toContain("secret-nested-oauth");
    expect(diskRaw.toLowerCase()).not.toContain("openrouter");
    expect(latest.providers).toHaveLength(1);
    expect(latest.hostSpend?.profiles).toHaveLength(1);

    let refreshCount = 0;
    const server = new UsagePeerHostServer({
      socketPath,
      getSnapshot: () => latest,
      onRefresh: async () => {
        refreshCount += 1;
        latest = writePeerHostSnapshot(
          {
            ...latest,
            writtenAt: new Date(currentNow).toISOString(),
          },
          snapshotPath,
        );
        return latest;
      },
      refreshThrottleMs: 15_000,
      now: () => currentNow,
    });
    openServers.push(server);

    const started = await server.start();
    expect(started).toBe(true);
    expect(fs.statSync(socketPath).mode & 0o777).toBe(0o600);

    // 1. Snapshot op returns sanitized snapshot
    const snapReply = JSON.parse(await sendUnixLine(socketPath, '{"op":"snapshot"}\n')) as {
      ok: boolean;
      writtenAt: string;
      snapshot: UsagePeerHostSnapshotV1;
    };
    expect(snapReply.ok).toBe(true);
    expect(snapReply.snapshot.providers).toHaveLength(1);
    expect(JSON.stringify(snapReply)).not.toContain("secret-");

    // 2. Refresh op runs onRefresh once, then throttles within 15s
    const r1 = JSON.parse(await sendUnixLine(socketPath, '{"op":"refresh"}\n')) as { ok: boolean; writtenAt: string };
    expect(r1.ok).toBe(true);
    expect(refreshCount).toBe(1);

    currentNow += 5_000;
    const r2 = JSON.parse(await sendUnixLine(socketPath, '{"op":"refresh"}\n')) as { ok: boolean; writtenAt: string };
    expect(r2.ok).toBe(true);
    expect(refreshCount).toBe(1);

    // After 15s throttle passes, refresh runs again
    currentNow += 15_000;
    const r3 = JSON.parse(await sendUnixLine(socketPath, '{"op":"refresh"}\n')) as { ok: boolean; writtenAt: string };
    expect(r3.ok).toBe(true);
    expect(refreshCount).toBe(2);

    // 3. Invalid request returns invalid_request cleanly
    const bad = JSON.parse(await sendUnixLine(socketPath, "not-json\n")) as { ok: boolean; error: string };
    expect(bad).toEqual({ ok: false, error: "invalid_request" });

    // 4. Another server on the same live socket skips gracefully without crashing or unlinking
    const second = new UsagePeerHostServer({
      socketPath,
      getSnapshot: () => latest,
      onRefresh: async () => latest,
    });
    openServers.push(second);
    expect(await second.start()).toBe(false);
    expect(server.isListening()).toBe(true);

    await server.close();
    expect(fs.existsSync(socketPath)).toBe(false);
  });

  it("recovers from a stale socket file left behind after a crash", async () => {
    const root = makeTempDir();
    const socketPath = path.join(root, "usage.sock");

    // Create a stale socket file by binding a raw server and destroying its fd without unlinking.
    fs.writeFileSync(socketPath, "", { mode: 0o600 });
    expect(fs.existsSync(socketPath)).toBe(true);

    const server = new UsagePeerHostServer({
      socketPath,
      getSnapshot: () => null,
      onRefresh: async () => null,
    });
    openServers.push(server);

    expect(await server.start()).toBe(true);
    const reply = JSON.parse(await sendUnixLine(socketPath, '{"op":"snapshot"}\n')) as { ok: boolean; error: string };
    expect(reply).toEqual({ ok: false, error: "empty" });
  });
});

describe("Peer host probe script, parser, and assembler", () => {
  it("emits Section 0 peer snapshot marker, usage.sock ping on forceRefresh, and _peer_fresh fast-path", () => {
    const token = "abcdef1234567890";
    const m = usageProbeMarkers(token);
    const normalScript = buildUsageProbeScript(token, { hostId: "host-a" });
    expect(normalScript).toContain(m.peerSnapshot);
    expect(normalScript).toContain(".cache/adari/usage-host-snapshot-v1.json");
    expect(normalScript).toContain('_peer_fresh" != "1"');
    expect(normalScript).not.toContain('{"op":"refresh"}');

    const forcedScript = buildUsageProbeScript(token, { hostId: "host-a", forceRefresh: true });
    expect(forcedScript).toContain(".cache/adari/usage.sock");
    expect(forcedScript).toContain('{"op":"refresh"}');
  });

  it("uses fresh peer snapshot fast-path, remaps host, preserves windows/credits/spend without double counting, and smart-merges custom commands", () => {
    const token = "abcdef1234567890";
    const m = usageProbeMarkers(token);
    const nowMs = Date.parse("2026-12-08T12:10:00Z");
    const writtenAt = "2026-12-08T12:05:00Z";

    const peerPayload = {
      schemaVersion: 1,
      writtenAt,
      hostLabel: "Host A",
      api_key: "must-be-stripped",
      providers: [
        {
          id: "this-mac:claude:seat-a",
          provider: "claude",
          label: "seat-a",
          hostId: "this-mac",
          hostLabel: "This Mac",
          profileKey: "seat-a",
          checkedAt: writtenAt,
          status: "ok",
          planLabel: "Max 20x",
          windows: [
            { id: "w1", label: "Session", windowKind: "5h", remainingPercent: 92, usedPercent: 8 },
            { id: "w2", label: "Weekly", windowKind: "weekly", remainingPercent: 64, usedPercent: 36 },
            { id: "w3", label: "Fable weekly", windowKind: "weekly", remainingPercent: 10, usedPercent: 90 },
          ],
          todayUsd: 50,
          yesterdayUsd: 40,
          thirtyDaysUsd: 1_500,
          tokens30d: 12_000_000,
          cacheSavingsUsd: 210,
          dailyTrend: [{ date: "2026-12-08", costUsd: 50, tokens: 500_000 }],
        },
        {
          id: "this-mac:codex",
          provider: "codex",
          label: "Codex",
          hostId: "this-mac",
          hostLabel: "This Mac",
          profileKey: "default",
          checkedAt: writtenAt,
          status: "ok",
          planLabel: "Pro Lite",
          windows: [{ id: "c1", label: "Weekly", windowKind: "weekly", remainingPercent: 75, usedPercent: 25 }],
          extraUsageLabel: "Credits: 60,475 (~$2,419)",
          detailRows: [{ label: "Credits", value: "60,475 (~$2,419)" }],
        },
        {
          id: "this-mac:openrouter",
          provider: "openrouter",
          label: "OpenRouter",
          hostId: "this-mac",
          checkedAt: writtenAt,
          status: "ok",
          windows: [],
        },
      ],
      hostSpend: {
        profiles: [
          {
            provider: "claude",
            profileKey: "seat-a",
            profileLabel: "seat-a",
            todayUsd: 50,
            yesterdayUsd: 40,
            thirtyDaysUsd: 1_500,
            tokens30d: 12_000_000,
            cacheSavingsUsd: 210,
            daily: [{ date: "2026-12-08", costUsd: 50, tokens: 500_000 }],
          },
          {
            provider: "grok",
            profileKey: "default",
            profileLabel: "Grok",
            todayUsd: 12,
            yesterdayUsd: 8,
            thirtyDaysUsd: 240,
            tokens30d: 2_000_000,
            daily: [{ date: "2026-12-08", costUsd: 12, tokens: 100_000 }],
          },
        ],
        total30dUsd: 1_740,
        todayUsd: 62,
        yesterdayUsd: 48,
        totalTokens30d: 14_000_000,
      },
    };

    const customCmdJson = JSON.stringify({
      accounts: {
        "seat-a": {
          provider: "claude",
          label: "seat-a",
          five_hour: { utilization: 5 },
          weekly: {
            all: { utilization: 30, is_active: false },
            fable: { utilization: 85, is_active: false },
          },
        },
      },
    });

    const rawProbe = [
      m.begin,
      m.peerSnapshot,
      JSON.stringify(peerPayload),
      `${m.customCmd} cmd1\tPool Status\tclaude\t0`,
      customCmdJson,
      m.versions,
      "claude=2.1.0",
      m.end,
    ].join("\n");

    const parsed = parseUsageProbeOutput(rawProbe, token);
    expect(parsed).not.toBeNull();
    expect(parsed!.peerSnapshot).toBeDefined();

    const peerCheck = parsePeerHostSnapshot(parsed!.peerSnapshot!, "host-a", "Host A", nowMs, 15);
    expect(peerCheck).not.toBeNull();
    expect(peerCheck!.isFresh).toBe(true);
    expect(peerCheck!.providers.some((p) => (p.provider as string) === "openrouter")).toBe(false);

    const assembled = assembleHostProvidersFromProbe(
      parsed!,
      { hostId: "host-a", hostLabel: "Host A", checkedAt: new Date(nowMs).toISOString(), nowMs },
      defaultUsageDeckPrefs(),
    );

    // 3 cards: claude:seat-a (smart-merged, zero duplicate!), codex, grok:spend
    expect(assembled.map((p) => p.id).sort()).toEqual(["host-a:claude:seat-a", "host-a:codex", "host-a:grok:spend"]);

    const claudeCard = assembled.find((p) => p.id === "host-a:claude:seat-a")!;
    expect(claudeCard.hostId).toBe("host-a");
    expect(claudeCard.hostLabel).toBe("Host A");
    expect(claudeCard.windows.map((w) => w.label)).toEqual(["Session", "Weekly", "Fable weekly"]);
    expect(claudeCard.windows.map((w) => w.remainingPercent)).toEqual([95, 70, 15]);
    // Spend preserved cleanly with zero double counting!
    expect(claudeCard.thirtyDaysUsd).toBe(1_500);
    expect(claudeCard.todayUsd).toBe(50);

    const apiValue = buildApiValueSummary(assembled);
    expect(apiValue.total30dUsd).toBe(1_740);
    expect(apiValue.todayUsd).toBe(62);
  });

  it("falls back seamlessly to direct SSH probes when peer snapshot is stale (> 20m) or invalid", () => {
    const token = "abcdef1234567890";
    const m = usageProbeMarkers(token);
    const nowMs = Date.parse("2026-12-08T12:00:00Z");
    const staleWrittenAt = "2026-12-08T09:00:00Z"; // 3 hours old: stale (> 30m), usable fallback (< 24h)

    const stalePeer = {
      schemaVersion: 1,
      writtenAt: staleWrittenAt,
      providers: [
        {
          id: "this-mac:claude",
          provider: "claude",
          label: "Claude",
          hostId: "this-mac",
          profileKey: "default",
          checkedAt: staleWrittenAt,
          status: "ok",
          windows: [{ id: "w1", label: "Session", windowKind: "5h", remainingPercent: 77, usedPercent: 23 }],
        },
        {
          id: "this-mac:agy",
          provider: "agy",
          label: "Antigravity (agy)",
          hostId: "this-mac",
          profileKey: "default",
          checkedAt: staleWrittenAt,
          status: "ok",
          windows: [{ id: "old-agy", label: "5h", windowKind: "5h", remainingPercent: 10, usedPercent: 90 }],
        },
      ],
    };

    const liveAgyJson = JSON.stringify({
      groups: [{ name: "Flash", buckets: [{ name: "5h", remainingPercent: 94, resetsAt: "2026-12-08T15:00:00Z" }] }],
    });
    const claudeKeychainErr = "Error: macOS Keychain locked over SSH";

    const rawProbe = [
      m.begin,
      m.peerSnapshot,
      JSON.stringify(stalePeer),
      `${m.agyMode} json`,
      `${m.agyExit} 0`,
      liveAgyJson,
      `${m.claudeQuota} default\tClaude\t1`,
      claudeKeychainErr,
      m.versions,
      m.end,
    ].join("\n");

    const parsed = parseUsageProbeOutput(rawProbe, token)!;
    const assembled = assembleHostProvidersFromProbe(
      parsed,
      { hostId: "host-a", hostLabel: "Host A", checkedAt: new Date(nowMs).toISOString(), nowMs },
      defaultUsageDeckPrefs(),
    );

    // Direct SSH live AGY wins over stale peer snapshot
    const agyCard = assembled.find((p) => p.provider === "agy")!;
    expect(agyCard.windows[0]!.remainingPercent).toBe(94);

    // Claude failed over SSH (0 windows), so stale peer snapshot fills its windows with real checkedAt
    const claudeCard = assembled.find((p) => p.provider === "claude")!;
    expect(claudeCard.status).toBe("ok");
    expect(claudeCard.windows).toHaveLength(1);
    expect(claudeCard.windows[0]!.remainingPercent).toBe(77);
    expect(claudeCard.checkedAt).toBe(staleWrittenAt);

    // Invalid JSON or wrong schemaVersion returns null
    expect(parsePeerHostSnapshot("{bad json", "host-a", "Host A", nowMs)).toBeNull();
    expect(parsePeerHostSnapshot(JSON.stringify({ schemaVersion: 2, writtenAt: staleWrittenAt, providers: [] }), "host-a", "Host A", nowMs)).toBeNull();
  });
});

describe("UsageService peer publishing and background refresh", () => {
  it("publishes local peer snapshot on refreshLocalHost and notifies onDeckUpdated on background refresh", async () => {
    vi.useFakeTimers();
    const fixedNow = Date.parse("2026-12-08T12:00:00Z");
    vi.setSystemTime(fixedNow);

    const root = makeTempDir();
    const peerSnapshotPath = path.join(root, "adari", "usage-host-snapshot-v1.json");
    const updates: UsageDeckSnapshot[] = [];

    const service = new UsageService({
      hosts: { list: () => [], backend: () => null },
      settings: memoryUsageSettings(null, { autoRefreshMinutes: 15 }),
      peerSnapshotPath,
      peerHostLabel: "Workstation",
      initialBackgroundDelayMs: 8_000,
      onDeckUpdated: (snap) => updates.push(snap),
      agyProber: {
        probe: async () => ({
          mode: "json",
          output: JSON.stringify({
            groups: [{ name: "Pro", buckets: [{ name: "5h", remainingPercent: 88, resetsAt: "2026-12-08T16:00:00Z" }] }],
          }),
        }),
      },
      now: () => Date.now(),
    });

    service.startBackgroundRefresh();
    expect(fs.existsSync(peerSnapshotPath)).toBe(false);

    await vi.advanceTimersByTimeAsync(8_000);
    expect(fs.existsSync(peerSnapshotPath)).toBe(true);
    expect(updates.length).toBeGreaterThanOrEqual(1);

    const disk = JSON.parse(fs.readFileSync(peerSnapshotPath, "utf8")) as UsagePeerHostSnapshotV1;
    expect(disk.schemaVersion).toBe(1);
    expect(disk.hostLabel).toBe("Workstation");
    expect(disk.providers).toHaveLength(1);
    expect(disk.providers[0]!.provider).toBe("agy");

    service.stopBackgroundRefresh();
  });
});

describe("macOS menu bar Usage & Quotas summary", () => {
  it("keeps 1-arg menuBarView(report) 100% unchanged and adds Usage section on 2-arg call", () => {
    const report: NeedsYouReport = {
      ...emptyNeedsYouReport,
    };

    const legacy = menuBarView(report);
    expect(legacy.items).toEqual([
      { kind: "line", label: "No agent needs you" },
      { kind: "separator" },
      { kind: "open", label: "Open Adari" },
      { kind: "settings", label: "Settings…" },
      { kind: "quit", label: "Quit Adari" },
    ]);

    const nowMs = Date.parse("2026-12-08T12:00:00Z");
    const providers: UsageProviderSnapshot[] = [
      {
        id: "h1:claude:a",
        provider: "claude",
        label: "seat-a",
        account: "alice@example.com",
        hostId: "h1",
        profileKey: "seat-a",
        checkedAt: "2026-12-08T11:58:00Z",
        status: "ok",
        todayUsd: 100,
        thirtyDaysUsd: 10_000,
        windows: [
          { id: "c1", label: "Session", windowKind: "5h", remainingPercent: 100, usedPercent: 0 },
          { id: "c2", label: "Weekly", windowKind: "weekly", remainingPercent: 80, usedPercent: 20 },
        ],
      },
      {
        id: "h1:claude:b",
        provider: "claude",
        label: "seat-b",
        account: "bob@example.com",
        hostId: "h1",
        profileKey: "seat-b",
        checkedAt: "2026-12-08T11:58:00Z",
        status: "ok",
        todayUsd: 123,
        thirtyDaysUsd: 8_900,
        windows: [
          { id: "c3", label: "Session", windowKind: "5h", remainingPercent: 98, usedPercent: 2 },
          { id: "c4", label: "Weekly", windowKind: "weekly", remainingPercent: 56, usedPercent: 44 },
          {
            id: "c5",
            label: "Fable weekly",
            windowKind: "weekly",
            remainingPercent: 1,
            usedPercent: 99,
            resetsAt: "2026-12-10T06:00:00Z",
          },
        ],
      },
      {
        id: "h1:codex",
        provider: "codex",
        label: "Codex",
        account: "dev@example.com",
        hostId: "h1",
        profileKey: "default",
        checkedAt: "2026-12-08T11:58:00Z",
        status: "ok",
        planLabel: "Pro Lite",
        windows: [{ id: "x1", label: "Weekly", windowKind: "weekly", remainingPercent: 0, usedPercent: 100 }],
        detailRows: [{ label: "Credits", value: "60,475 (~$2,419)" }],
      },
      {
        id: "h1:agy",
        provider: "agy",
        label: "Antigravity (agy)",
        account: "user@example.com",
        hostId: "h1",
        profileKey: "default",
        checkedAt: "2026-12-08T11:58:00Z",
        status: "ok",
        windows: [
          { id: "a1", label: "Session", windowKind: "5h", remainingPercent: 97, usedPercent: 3 },
          { id: "a2", label: "Weekly", windowKind: "weekly", remainingPercent: 70, usedPercent: 30 },
        ],
      },
    ];

    const deck: UsageDeckSnapshot = {
      checkedAt: "2026-12-08T11:58:00Z",
      providers,
      apiValue: buildApiValueSummary(providers),
    };

    const summary = buildMenuBarUsageSummary(deck, nowMs);
    expect(summary).not.toBeNull();
    // The header is the tightest runway: the capped Codex weekly, then windows by soonest cap and fullest end.
    expect(summary!.headerLine).toBe("Codex (Pro Lite) · Weekly: capped");
    expect(summary!.lines.length).toBeLessThanOrEqual(6);
    expect(summary!.lines).toEqual([
      "Claude seat-b · Fable weekly: cap in 1h 16m",
      "Claude seat-b · Weekly: 44% used",
      "Antigravity · Weekly: 30% used",
      "Claude seat-a · Weekly: 20% used",
      "Codex · $2,419 credits",
      "Spend at list price · Today $223 · 30d $18.9K",
    ]);
    // The cap is more than an hour out, so nothing rides beside the menu bar mark.
    expect(summary!.titleAlert).toBeUndefined();

    // Zero raw emails and zero em dashes anywhere in menu bar items
    const allText = [summary!.headerLine, ...summary!.lines].join("\n");
    expect(allText).not.toContain("@");
    expect(allText).not.toContain("\u2014");

    const view = menuBarView(report, summary);
    expect(view.title).toBe("");
    expect(view.items.some((item) => item.kind === "usage" && item.label === "Open Usage Deck")).toBe(true);
    expect(view.items.some((item) => item.kind === "refresh-usage" && item.label === "Refresh Usage")).toBe(true);

    // NeedsNotifier.setUsageSummary updates menu bar and dispatches openUsage / refreshUsage cleanly
    const port = new RecordedNotifyPort();
    const notifier = new NeedsNotifier(port, memoryNotifySettings());
    notifier.start();
    notifier.setUsageSummary(summary);
    expect(port.menuBar?.items.some((i) => i.kind === "usage")).toBe(true);
    port.pick({ kind: "usage" });
    port.pick({ kind: "refresh-usage" });
    expect(port.usageOpened).toBe(1);
    expect(port.usageRefreshed).toBe(1);
  });
});

describe("Dynamic catalog peer sync, identity merges, and cold-start repricing regressions", () => {
  const encoder = new TextEncoder();

  function makeRemoteHost(id: string, name: string): HostView {
    return {
      id,
      name,
      kind: "ssh",
      address: `user@${id}:22`,
      platform: "macOS",
      state: "connected",
      error: null,
      fetchedAtMs: 1_000,
      connection: 1,
      topology: { version: "0.9.5", protocolVersion: 22, workspaces: [], tabs: [], panes: [], agents: [] },
    };
  }

  function makeBackend(runner: RemoteCommandRunner): HerdrHostBackend {
    return {
      kind: "herdr-tui",
      snapshot: async () => ({ version: "0.9.5", protocolVersion: 22, workspaces: [], tabs: [], panes: [], agents: [] }),
      sendInput: async () => undefined,
      prompt: async () => undefined,
      sendText: async () => undefined,
      agentKeys: async () => undefined,
      transcripts: () => null,
      commands: () => runner,
      openTerminal: async () => {
        throw new Error("unused");
      },
      close: () => undefined,
    };
  }

  it("H1: gives complete direct spend buckets precedence over legacy dollar-only 25-min peer snapshots without double counting, and carries bounded buckets in 5-min peers", async () => {
    const root = makeTempDir("adari-h1-peer-");
    const day = "2026-12-10";
    const pubNowMs = Date.parse(`${day}T12:00:00Z`);
    const astra = bundledPricing.models["gpt-6.3-astra"]!;
    const pricing12 = {
      ...bundledPricing,
      models: { ...bundledPricing.models, "gpt-6.3-astra": { ...astra, inputPerMTokUSD: 12 } },
    };
    const pricing16 = {
      ...bundledPricing,
      models: { ...bundledPricing.models, "gpt-6.3-astra": { ...astra, inputPerMTokUSD: 16 } },
    };

    // Part A: 25-minute legacy dollar-only peer ($1.20 at $8/M) + fresh direct remote spend buckets ($1.80 at $12/M)
    const now25mMs = pubNowMs + 25 * 60_000;
    const legacyPeer = {
      schemaVersion: 1,
      writtenAt: new Date(pubNowMs).toISOString(),
      hostLabel: "Host A",
      providers: [
        {
          id: "this-mac:codex",
          provider: "codex",
          label: "Codex",
          hostId: "this-mac",
          profileKey: "default",
          account: "dev@example.com",
          accountEmail: "dev@example.com",
          accountId: "acct-codex-1",
          profileFingerprint: "fp-codex-1",
          checkedAt: new Date(pubNowMs).toISOString(),
          status: "ok",
          windows: [{ id: "w1", label: "Weekly", windowKind: "weekly", remainingPercent: 80, usedPercent: 20 }],
          todayUsd: 1.2,
          yesterdayUsd: 0,
          thirtyDaysUsd: 1.2,
          tokens30d: 150_000,
          dailyTrend: [{ date: day, costUsd: 1.2, tokens: 150_000 }],
        },
      ],
      hostSpend: {
        profiles: [
          {
            provider: "codex",
            profileKey: "default",
            profileLabel: "Codex",
            todayUsd: 1.2,
            yesterdayUsd: 0,
            thirtyDaysUsd: 1.2,
            tokens30d: 150_000,
            daily: [{ date: day, costUsd: 1.2, tokens: 150_000 }],
          },
        ],
        total30dUsd: 1.2,
        todayUsd: 1.2,
      },
    };
    const directRemoteSpend = {
      schemaVersion: 1,
      partial: null,
      profiles: [
        {
          provider: "codex",
          profileKey: "default",
          profileLabel: "Codex",
          todayUsd: 1.2,
          yesterdayUsd: 0,
          thirtyDaysUsd: 1.2,
          tokens30d: 150_000,
          todayKey: day,
          tokenBuckets: [
            {
              day,
              model: "gpt-6.3-astra",
              fast: false,
              longCtx: false,
              input: 150_000,
              output: 0,
              cacheRead: 0,
              cacheCreation5m: 0,
              cacheCreation1h: 0,
            },
          ],
          daily: [{ date: day, costUsd: 1.2, tokens: 150_000 }],
        },
      ],
    };

    let probeCalls = 0;
    const deckFileA = path.join(root, "deck-a.json");
    const serviceA = new UsageService({
      hosts: {
        list: () => [makeRemoteHost("mac-a", "Mac A")],
        backend: () =>
          makeBackend({
            async run(command: RemoteCommand): Promise<RemoteCommandOutput> {
              if (command.intent.kind !== "usage-probe") throw new Error("unexpected command");
              probeCalls += 1;
              const m = usageProbeMarkers(command.intent.token);
              const text = [m.begin, m.peerSnapshot, JSON.stringify(legacyPeer), m.remoteSpend, JSON.stringify(directRemoteSpend), m.end].join("\n");
              return { bytes: encoder.encode(text), truncated: false };
            },
          }),
      },
      settings: memoryUsageSettings(null, { includeThisMac: false }),
      snapshotCacheFile: deckFileA,
      pricing: pricing12,
      now: () => now25mMs,
    });

    const snapA = await serviceA.snapshot();
    const codexA = snapA.providers.find((p) => p.provider === "codex")!;
    expect(codexA.windows).toHaveLength(1);
    expect(codexA.accountEmail).toBe("dev@example.com");
    expect(codexA.accountId).toBe("acct-codex-1");
    expect(codexA.profileFingerprint).toBe("fp-codex-1");
    expect(codexA.todayUsd).toBe(1.8);
    expect(codexA.thirtyDaysUsd).toBe(1.8);
    expect(codexA.remoteSpendData?.tokenBuckets).toHaveLength(1);
    expect(snapA.apiValue?.todayUsd).toBe(1.8);

    // Updating catalog to $16/M reprices card, deck, and persisted snapshot to $2.40 with zero new SSH probes
    serviceA.repriceCachedTotals(pricing16);
    const repricedA = await serviceA.snapshot({ cachedOnly: true });
    expect(repricedA.apiValue?.todayUsd).toBe(2.4);
    expect(JSON.parse(fs.readFileSync(deckFileA, "utf8")).apiValue.todayUsd).toBe(2.4);
    expect(probeCalls).toBe(1);

    // Partial direct scan must NOT overwrite existing complete peer spend
    const partialProbeToken = "abcdef1234567890";
    const mp = usageProbeMarkers(partialProbeToken);
    const partialRaw = [
      mp.begin,
      mp.peerSnapshot,
      JSON.stringify(legacyPeer),
      mp.remoteSpend,
      JSON.stringify({ ...directRemoteSpend, partial: { filesDone: 1, filesTotal: 5 } }),
      mp.end,
    ].join("\n");
    const partialParsed = parseUsageProbeOutput(partialRaw, partialProbeToken, pricing12)!;
    const partialAssembled = assembleHostProvidersFromProbe(
      partialParsed,
      { hostId: "mac-a", hostLabel: "Mac A", checkedAt: new Date(now25mMs).toISOString(), nowMs: now25mMs },
      defaultUsageDeckPrefs(),
      pricing12,
    );
    expect(partialAssembled.find((p) => p.provider === "codex")?.todayUsd).toBe(1.2);

    // Part B: 5-minute peer-only refresh (direct scan suppressed) carrying bounded remoteSpendData published by real UsageService
    const pubHome = path.join(root, "pub-home");
    const codexSess = path.join(pubHome, ".codex", "sessions");
    fs.mkdirSync(codexSess, { recursive: true });
    fs.writeFileSync(
      path.join(codexSess, "rollout.jsonl"),
      JSON.stringify({
        timestamp: `${day}T11:30:00Z`,
        type: "event_msg",
        payload: {
          type: "token_count",
          model: "gpt-6.3-astra",
          info: { last_token_usage: { input_tokens: 150_000, output_tokens: 0, cached_input_tokens: 0 } },
        },
      }) + "\n",
    );
    const peerPath = path.join(root, "peer-v1.json");
    const pubScanner = new UsageSpendScanner({ cacheFile: path.join(root, "pub-cache.json"), homeDir: pubHome, pricing: bundledPricing });
    const publisherSvc = new UsageService({
      hosts: { list: () => [], backend: () => null },
      spendScanner: pubScanner,
      peerSnapshotPath: peerPath,
      pricing: bundledPricing,
      now: () => pubNowMs,
    });
    const published = await publisherSvc.refreshLocalHost({ force: true });
    expect(published?.hostSpend?.profiles[0]?.tokenBuckets).toHaveLength(1);
    expect(published?.hostSpend?.profiles[0]?.todayKey).toBe(day);
    expect(published?.hostSpend?.total30dUsd).toBe(1.2);

    // Receiver reads ONLY the 5-minute-old peer snapshot under $12/M pricing, then reprices to $16/M
    const now5mMs = pubNowMs + 5 * 60_000;
    const peerJsonText = fs.readFileSync(peerPath, "utf8");
    const serviceB = new UsageService({
      hosts: {
        list: () => [makeRemoteHost("mac-a", "Mac A")],
        backend: () =>
          makeBackend({
            async run(command: RemoteCommand): Promise<RemoteCommandOutput> {
              if (command.intent.kind !== "usage-probe") throw new Error("unexpected command");
              const m = usageProbeMarkers(command.intent.token);
              return { bytes: encoder.encode([m.begin, m.peerSnapshot, peerJsonText, m.end].join("\n")), truncated: false };
            },
          }),
      },
      settings: memoryUsageSettings(null, { includeThisMac: false }),
      pricing: pricing12,
      now: () => now5mMs,
    });
    const snapB = await serviceB.snapshot();
    expect(snapB.apiValue?.todayUsd).toBe(1.8);
    expect(snapB.providers.find((p) => p.provider === "codex")?.remoteSpendData?.tokenBuckets).toHaveLength(1);
    serviceB.repriceCachedTotals(pricing16);
    expect((await serviceB.snapshot({ cachedOnly: true })).apiValue?.todayUsd).toBe(2.4);
  });

  it("Card 3: preserves accountEmail, accountId, and profileFingerprint across stale-peer and custom-command merges", () => {
    const token = "1234567890abcdef";
    const m = usageProbeMarkers(token);
    const nowMs = Date.parse("2026-12-10T12:45:00Z");
    const staleWrittenAt = "2026-12-10T12:00:00Z"; // 45 min old (> 30 min fresh window, < 24h fallback)

    const stalePeer = {
      schemaVersion: 1,
      writtenAt: staleWrittenAt,
      providers: [
        {
          id: "this-mac:codex",
          provider: "codex",
          label: "Codex",
          hostId: "this-mac",
          profileKey: "default",
          account: "Pro Workspace",
          accountEmail: "owner@example.com",
          accountId: "org_stable_42",
          profileFingerprint: "fp_stable_42",
          checkedAt: staleWrittenAt,
          status: "ok",
          windows: [{ id: "w1", label: "Weekly", windowKind: "weekly", remainingPercent: 72, usedPercent: 28 }],
        },
      ],
    };
    const remoteSpend = {
      schemaVersion: 1,
      partial: null,
      profiles: [
        {
          provider: "codex",
          profileKey: "default",
          profileLabel: "Codex",
          todayUsd: 1.2,
          yesterdayUsd: 0,
          thirtyDaysUsd: 1.2,
          tokens30d: 150_000,
          todayKey: "2026-12-10",
          tokenBuckets: [
            {
              day: "2026-12-10",
              model: "gpt-6.3-astra",
              fast: false,
              longCtx: false,
              input: 150_000,
              output: 0,
              cacheRead: 0,
              cacheCreation5m: 0,
              cacheCreation1h: 0,
            },
          ],
          daily: [{ date: "2026-12-10", costUsd: 1.2, tokens: 150_000 }],
        },
      ],
    };

    // 1. Stale-peer merge onto spend-only card
    const staleRaw = [m.begin, m.peerSnapshot, JSON.stringify(stalePeer), m.remoteSpend, JSON.stringify(remoteSpend), m.end].join("\n");
    const staleAssembled = assembleHostProvidersFromProbe(
      parseUsageProbeOutput(staleRaw, token)!,
      { hostId: "mac-b", hostLabel: "Mac B", checkedAt: new Date(nowMs).toISOString(), nowMs },
      defaultUsageDeckPrefs(),
    );
    const staleMerged = staleAssembled.find((p) => p.provider === "codex")!;
    expect(staleMerged.windows).toHaveLength(1);
    expect(staleMerged.remoteSpendData?.tokenBuckets).toHaveLength(1);
    expect(staleMerged.accountEmail).toBe("owner@example.com");
    expect(staleMerged.accountId).toBe("org_stable_42");
    expect(staleMerged.profileFingerprint).toBe("fp_stable_42");

    // 2. Custom-command merge onto fresh peer card
    const freshWrittenAt = "2026-12-10T12:40:00Z";
    const freshPeer = {
      ...stalePeer,
      writtenAt: freshWrittenAt,
      providers: [{ ...stalePeer.providers[0]!, checkedAt: freshWrittenAt }],
    };
    const customCmdJson = JSON.stringify({
      providers: [
        {
          id: "custom-codex",
          provider: "codex",
          label: "Codex",
          profileKey: "default",
          planLabel: "Team",
          extraUsageLabel: "Credits: 500",
          windows: [{ id: "w1", label: "Weekly", windowKind: "weekly", remainingPercent: 65, usedPercent: 35 }],
        },
      ],
    });
    const customRaw = [
      m.begin,
      m.peerSnapshot,
      JSON.stringify(freshPeer),
      `${m.customCmd} cmd1\tCustom Codex\tcodex\t0`,
      customCmdJson,
      m.end,
    ].join("\n");
    const customAssembled = assembleHostProvidersFromProbe(
      parseUsageProbeOutput(customRaw, token)!,
      { hostId: "mac-b", hostLabel: "Mac B", checkedAt: new Date(nowMs).toISOString(), nowMs },
      defaultUsageDeckPrefs(),
    );
    const customMerged = customAssembled.find((p) => p.provider === "codex")!;
    expect(customMerged.planLabel).toBe("Team");
    expect(customMerged.extraUsageLabel).toBe("Credits: 500");
    expect(customMerged.windows[0]?.remainingPercent).toBe(65);
    expect(customMerged.accountEmail).toBe("owner@example.com");
    expect(customMerged.accountId).toBe("org_stable_42");
    expect(customMerged.profileFingerprint).toBe("fp_stable_42");
  });

  it("Card 4: cold-start repriced local cards refresh the persisted peer snapshot while preserving original writtenAt", async () => {
    const root = makeTempDir("adari-card4-cold-");
    const day = "2026-12-10";
    const originalNowMs = Date.parse(`${day}T10:00:00Z`);
    const originalWrittenAt = new Date(originalNowMs).toISOString();
    const restartNowMs = Date.parse(`${day}T11:30:00Z`);

    const grokDir = path.join(root, ".grok", "sessions");
    const cursorDir = path.join(root, ".cursor", "usage");
    fs.mkdirSync(grokDir, { recursive: true });
    fs.mkdirSync(cursorDir, { recursive: true });

    // Grok: 10 x 200k input on grok-4.7 (<= 200k threshold -> $2/M bundled = $4; $6/M override = $12)
    fs.writeFileSync(
      path.join(grokDir, "g.jsonl"),
      Array.from({ length: 10 }, () =>
        JSON.stringify({ timestamp: `${day}T09:00:00Z`, model: "grok-4.7", usage: { inputTokens: 200_000, outputTokens: 0 } }),
      ).join("\n") + "\n",
    );
    // Cursor: 5 x 200k input on gpt-6.3-astra (<= 272k threshold -> $8/M bundled = $8; $16/M override = $16)
    fs.writeFileSync(
      path.join(cursorDir, "c.jsonl"),
      Array.from({ length: 5 }, () =>
        JSON.stringify({ timestamp: `${day}T09:10:00Z`, model: "gpt-6.3-astra", usage: { inputTokens: 200_000, outputTokens: 0 } }),
      ).join("\n") + "\n",
    );

    const cacheFile = path.join(root, "usage-history-cache.json");
    const deckFile = path.join(root, "usage-last-snapshot.json");
    const peerFile = path.join(root, "usage-host-snapshot-v1.json");

    const highPricing = {
      ...bundledPricing,
      models: {
        ...bundledPricing.models,
        "grok-4.7": { ...bundledPricing.models["grok-4.7"]!, inputPerMTokUSD: 6 },
        "gpt-6.3-astra": { ...bundledPricing.models["gpt-6.3-astra"]!, inputPerMTokUSD: 16 },
      },
    };

    const scanner1 = new UsageSpendScanner({ cacheFile, homeDir: root, pricing: highPricing });
    const svc1 = new UsageService({
      hosts: { list: () => [], backend: () => null },
      spendScanner: scanner1,
      snapshotCacheFile: deckFile,
      peerSnapshotPath: peerFile,
      pricing: highPricing,
      now: () => originalNowMs,
    });
    const pub1 = await svc1.refreshLocalHost({ force: true });
    expect(pub1?.writtenAt).toBe(originalWrittenAt);
    expect(pub1?.hostSpend?.total30dUsd).toBe(28);
    expect(JSON.parse(fs.readFileSync(peerFile, "utf8")).hostSpend.total30dUsd).toBe(28);

    // Cold-start restart 90 minutes later with original bundledPricing ($12) and the persisted v4 cache
    const scanner2 = new UsageSpendScanner({ cacheFile, homeDir: root, pricing: bundledPricing });
    const svc2 = new UsageService({
      hosts: { list: () => [], backend: () => null },
      spendScanner: scanner2,
      snapshotCacheFile: deckFile,
      peerSnapshotPath: peerFile,
      pricing: bundledPricing,
      now: () => restartNowMs,
    });

    expect(svc2.cachedSnapshot()?.apiValue?.total30dUsd).toBe(12);
    expect(svc2.peerSnapshot()?.hostSpend?.total30dUsd).toBe(12);
    expect(svc2.peerSnapshot()?.writtenAt).toBe(originalWrittenAt);

    const peerOnDisk = JSON.parse(fs.readFileSync(peerFile, "utf8")) as UsagePeerHostSnapshotV1;
    expect(peerOnDisk.hostSpend?.total30dUsd).toBe(12);
    expect(peerOnDisk.writtenAt).toBe(originalWrittenAt);
    expect(peerOnDisk.writtenAt).not.toBe(new Date(restartNowMs).toISOString());
  });
});
