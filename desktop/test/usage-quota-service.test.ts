import { describe, expect, it } from "vitest";

import type { TranscriptFileReader } from "../src/shared/chat/feed";
import type { TranscriptSessionRef } from "../src/shared/chat/locator";
import type { HostView } from "../src/shared/ipc-contract";
import type { RemoteCommand, RemoteCommandOutput, RemoteCommandRunner } from "../src/shared/remote-command";
import { usageProbeMarkers } from "../src/shared/usage-quota";
import type { HerdrHostBackend } from "../src/main/herdr/backend";
import { memoryUsageSettings, UsageService, type UsageHostSource, type UsageHttpFetcher } from "../src/main/usage-service";

const encoder = new TextEncoder();

function makeFramedProbeOutput(token: string, agyBody: string, mode: "json" | "text" | "missing" = "json"): Uint8Array {
  const m = usageProbeMarkers(token);
  const lines = [
    "",
    m.begin,
    `${m.agyMode} ${mode}`,
    `${m.agyExit} ${mode === "missing" ? 127 : 0}`,
    ...(mode === "missing" ? [] : [agyBody]),
    m.versions,
    "herdr=herdr 0.9.5",
    "claude=2.1.322 (Claude Code)",
    "codex=codex-cli 0.167.0",
    "agy=1.5.22",
    m.end,
    "",
  ];
  return encoder.encode(lines.join("\n"));
}

function makeHostView(id: string, name: string, withCodexPane: boolean): HostView {
  return {
    id,
    name,
    kind: id === "this-mac" ? "local" : "ssh",
    address: id === "this-mac" ? "local" : `user@${id}:22`,
    platform: "macOS",
    state: "connected",
    error: null,
    fetchedAtMs: 1_000,
    connection: 1,
    topology: {
      version: "0.9.5",
      protocolVersion: 22,
      workspaces: [],
      tabs: [],
      panes: [],
      agents: withCodexPane
        ? [
            {
              paneID: "w1:p1",
              workspaceID: "w1",
              tabID: "w1:t1",
              agent: "codex",
              agentStatus: "idle",
              cwd: "/tmp/work",
              agentSession: {
                source: "herdr:codex",
                agent: "codex",
                kind: "id",
                value: "019a1234-5678-7abc-8def-1234567890ab",
              },
            },
          ]
        : [],
    },
  };
}

function makeFakeBackend(runner: RemoteCommandRunner, codexJsonl?: string): HerdrHostBackend {
  const transcripts: TranscriptFileReader<TranscriptSessionRef> | null =
    codexJsonl === undefined
      ? null
      : {
          locate: async () => "/fake/codex/rollout.jsonl",
          size: async () => encoder.encode(codexJsonl).byteLength,
          read: async (_path, offset, length) => encoder.encode(codexJsonl).subarray(offset, offset + length),
        };
  return {
    kind: "herdr-tui",
    snapshot: async () => ({ version: "0.9.5", protocolVersion: 22, workspaces: [], tabs: [], panes: [], agents: [] }),
    sendInput: async () => undefined,
    prompt: async () => undefined,
    sendText: async () => undefined,
    agentKeys: async () => undefined,
    transcripts: () => transcripts,
    commands: () => runner,
    openTerminal: async () => {
      throw new Error("unused");
    },
    close: () => undefined,
  };
}

describe("UsageService caching, refresh, Codex tail, and HTTP feed", () => {
  it("runs only on demand, caches for 60 s, and bypasses cache on force refresh", async () => {
    let nowMs = Date.parse("2026-12-07T12:00:00Z");
    let probeCalls = 0;
    let feedCalls = 0;

    const agyJson = JSON.stringify({
      status: "SUCCESS",
      command: {
        name: "usage",
        data: {
          groups: [
            {
              name: "Gemini Models",
              buckets: [
                { id: "g-5h", name: "Five Hour Limit", window: "5h", remaining_fraction: 0.65, reset_time: "2026-12-07T15:00:00Z" },
              ],
            },
          ],
        },
      },
    });

    const codexLine = JSON.stringify({
      timestamp: "2026-12-07T11:58:00Z",
      type: "event_msg",
      payload: {
        type: "token_count",
        rate_limits: {
          plan_type: "pro",
          primary: { used_percent: 20, window_minutes: 300, resets_at: 1796654400 },
          secondary: { used_percent: 45, window_minutes: 10080, resets_at: 1797259200 },
        },
      },
    });

    const runner: RemoteCommandRunner = {
      async run(command: RemoteCommand): Promise<RemoteCommandOutput> {
        probeCalls += 1;
        if (command.intent.kind !== "usage-probe") throw new Error("unexpected command");
        return { bytes: makeFramedProbeOutput(command.intent.token, agyJson, "json"), truncated: false };
      },
    };

    const backend = makeFakeBackend(runner, codexLine);
    const hosts: UsageHostSource = {
      list: () => [makeHostView("this-mac", "This Mac", true)],
      backend: (id) => (id === "this-mac" ? backend : null),
    };

    const http: UsageHttpFetcher = {
      async fetchText(): Promise<string> {
        feedCalls += 1;
        return JSON.stringify({
          version: 1,
          providers: [
            {
              id: "claude-feed",
              provider: "claude",
              label: "Claude Team",
              windows: [{ id: "5h", label: "Five Hour Limit", remainingPercent: 80, resetsAt: "2026-12-07T16:00:00Z" }],
            },
          ],
        });
      },
    };

    const settings = memoryUsageSettings("https://quota.local.test/v1/usage.json");
    const service = new UsageService({
      hosts,
      settings,
      http,
      cacheTtlMs: 60_000,
      now: () => nowMs,
      token: () => "1234567890abcdef1234",
    });

    // Zero calls before snapshot() is requested.
    expect(probeCalls).toBe(0);
    expect(feedCalls).toBe(0);

    // First snapshot fetches host probe + Codex transcript + HTTP feed.
    const first = await service.snapshot();
    expect(probeCalls).toBe(1);
    expect(feedCalls).toBe(1);
    expect(first.providers.map((p) => p.provider)).toEqual(["agy", "codex", "claude"]);
    expect(first.providers[0]!.cliVersion).toBe("agy 1.5.22 · claude 2.1.322 · codex 0.167.0 · herdr 0.9.5");
    expect(first.providers[1]!.windows[0]!.remainingPercent).toBe(80);

    // Within 60 s (at +30 s), cached results are returned with zero new calls.
    nowMs += 30_000;
    const cached = await service.snapshot({ force: false });
    expect(probeCalls).toBe(1);
    expect(feedCalls).toBe(1);
    expect(cached.providers).toHaveLength(3);

    // Manual Refresh (`force: true`) bypasses 60 s cache.
    nowMs += 5_000;
    await service.snapshot({ force: true });
    expect(probeCalls).toBe(2);
    expect(feedCalls).toBe(2);

    // After 60 s TTL expires, normal snapshot refreshes again.
    nowMs += 61_000;
    await service.snapshot();
    expect(probeCalls).toBe(3);
    expect(feedCalls).toBe(3);
  });

  it("rejects invalid feed URLs and isolates feed errors from connected hosts", async () => {
    const hosts: UsageHostSource = {
      list: () => [makeHostView("mini", "Mac mini", false)],
      backend: () =>
        makeFakeBackend({
          async run(command: RemoteCommand): Promise<RemoteCommandOutput> {
            if (command.intent.kind !== "usage-probe") throw new Error("unexpected");
            return {
              bytes: makeFramedProbeOutput(
                command.intent.token,
                "Gemini Models          Weekly Limit Remaining     90%   2026-12-14 08:40 +04",
                "text",
              ),
              truncated: false,
            };
          },
        }),
    };

    const http: UsageHttpFetcher = {
      async fetchText(): Promise<string> {
        throw new Error("Quota feed response exceeds 512 KiB limit.");
      },
    };

    const service = new UsageService({
      hosts,
      settings: memoryUsageSettings(),
      http,
      token: () => "abcdef1234567890abcd",
    });

    expect(() => service.setFeedUrl("file:///etc/passwd")).toThrow(/http:\/\/ and https:\/\//i);
    expect(() => service.setFeedUrl("javascript:alert(1)")).toThrow(/http:\/\/ and https:\/\//i);
    expect(service.feedUrl()).toBeNull();

    expect(service.setFeedUrl("https://tailnet.ts.net/usage.json")).toBe("https://tailnet.ts.net/usage.json");
    const snap = await service.snapshot();
    expect(snap.providers).toHaveLength(2);
    expect(snap.providers[0]!.status).toBe("ok");
    expect(snap.providers[0]!.windows[0]!.remainingPercent).toBe(90);
    expect(snap.providers[1]!.status).toBe("error");
    expect(snap.providers[1]!.message).toContain("512 KiB");

    // Clearing the feed URL removes the feed from subsequent snapshots.
    expect(service.setFeedUrl("")).toBeNull();
    const afterClear = await service.snapshot({ force: true });
    expect(afterClear.providers).toHaveLength(1);
  });
});

it("re-prices a cached VPS profile and its deck without another SSH probe", async () => {
  const { bundledPricing } = await import("../src/shared/dynamic-catalog");
  const day = "2026-12-07";
  let calls = 0;
  const backend = makeFakeBackend({
    async run(command) {
      if (command.intent.kind !== "usage-probe") throw new Error("unexpected command");
      calls++;
      const m = usageProbeMarkers(command.intent.token);
      const payload = { profiles: [{ provider: "claude", todayUsd: 999, thirtyDaysUsd: 999, todayKey: day,
        tokenBuckets: [{ day, model: "claude-opus-5-5", fast: false, longCtx: false,
          input: 1_000_000, output: 0, cacheRead: 0, cacheCreation5m: 0, cacheCreation1h: 0 }] }] };
      return { truncated: false, bytes: encoder.encode([m.begin, m.remoteSpend, JSON.stringify(payload), m.end].join("\n")) };
    },
  });
  const service = new UsageService({
    hosts: { list: () => [makeHostView("vps", "VPS", false)], backend: () => backend },
    now: () => Date.parse(day + "T12:00:00Z"),
  });
  const original = await service.snapshot();
  expect(original.apiValue?.todayUsd).toBe(4);
  const model = "claude-opus-5-5";
  service.repriceCachedTotals({ ...bundledPricing, models: { ...bundledPricing.models,
    [model]: { ...bundledPricing.models[model]!, inputPerMTokUSD: 12 } } });
  const next = await service.snapshot({ cachedOnly: true });
  expect(next.apiValue?.todayUsd).toBe(12);
  expect(next.providers.find((p) => p.provider === "claude")?.dailyTrend).toEqual([{ date: day, costUsd: 12, tokens: 1_000_000 }]);
  expect(calls).toBe(1);
});
