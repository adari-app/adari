import { describe, expect, it } from "vitest";

import {
  buildUsageProbeScript,
  formatCliVersionsSummary,
  formatResetCountdown,
  parseAgyUsageJson,
  parseAgyUsageOutput,
  parseAgyUsageText,
  parseCodexRateLimitsJsonl,
  parseUsageFeedJson,
  parseUsageProbeOutput,
  usageBand,
  usageProbeMarkers,
  validateUsageFeedUrl,
} from "../src/shared/usage-quota";

const checkedAt = "2026-12-07T12:00:00.000Z";

describe("usage-quota parsers", () => {
  it("parses live agy usage --json including untouched epoch-0 buckets", () => {
    const raw = JSON.stringify({
      status: "SUCCESS",
      command: {
        name: "usage",
        data: {
          groups: [
            {
              name: "Gemini Models",
              buckets: [
                {
                  id: "gem-weekly",
                  name: "Weekly Limit",
                  window: "weekly",
                  remaining_fraction: 0.82,
                  reset_time: "2026-12-14T04:40:00Z",
                },
                {
                  id: "gem-5h",
                  name: "Five Hour Limit",
                  window: "5h",
                  remaining_fraction: 0.48,
                  reset_time: "2026-12-07T14:40:00Z",
                },
              ],
            },
            {
              name: "Claude and GPT models",
              buckets: [
                {
                  id: "cg-weekly",
                  name: "Weekly Limit",
                  window: "weekly",
                  remaining_fraction: 1.0,
                  reset_time: "1970-01-01T00:00:00Z",
                },
              ],
            },
          ],
        },
      },
    });

    const snap = parseAgyUsageJson(raw, {
      hostId: "mini",
      hostLabel: "Mac mini",
      checkedAt,
      cliVersion: "agy 1.5.22",
    });

    expect(snap).not.toBeNull();
    expect(snap!.status).toBe("ok");
    expect(snap!.provider).toBe("agy");
    expect(snap!.hostId).toBe("mini");
    expect(snap!.hostLabel).toBe("Mac mini");
    expect(snap!.cliVersion).toBe("agy 1.5.22");
    expect(snap!.windows).toHaveLength(3);

    expect(snap!.windows[0]).toEqual({
      id: "gem-5h",
      label: "Five Hour Limit",
      group: "Gemini Models",
      windowKind: "5h",
      remainingPercent: 48,
      usedPercent: 52,
      resetsAt: "2026-12-07T14:40:00.000Z",
      windowMinutes: 300,
    });

    expect(snap!.windows[1]).toEqual({
      id: "gem-weekly",
      label: "Weekly Limit",
      group: "Gemini Models",
      windowKind: "weekly",
      remainingPercent: 82,
      usedPercent: 18,
      resetsAt: "2026-12-14T04:40:00.000Z",
      windowMinutes: 10_080,
    });

    // Untouched bucket with Unix epoch 0 omits resetsAt.
    expect(snap!.windows[2]).toEqual({
      id: "cg-weekly",
      label: "Weekly Limit",
      group: "Claude and GPT models",
      windowKind: "weekly",
      remainingPercent: 100,
      usedPercent: 0,
      windowMinutes: 10_080,
    });
    expect("resetsAt" in snap!.windows[2]!).toBe(false);
  });

  it("falls back cleanly to plain-text agy usage output", () => {
    const plain = [
      "\u001b[1mGemini Models\u001b[0m          Weekly Limit Remaining     82%   2026-12-14 08:40 +04",
      "Gemini Models          Five Hour Limit Remaining  14%   2026-12-07 18:40 +04",
      "Claude and GPT models  Weekly Limit Remaining    100%   -",
    ].join("\n");

    const snap = parseAgyUsageOutput(plain, {
      hostId: "this-mac",
      hostLabel: "This Mac",
      checkedAt,
    });

    expect(snap.status).toBe("ok");
    expect(snap.windows).toHaveLength(3);
    expect(snap.windows[0]).toMatchObject({
      id: "gemini-5h",
      group: "Gemini Models",
      label: "Five Hour Limit",
      windowKind: "5h",
      remainingPercent: 14,
      usedPercent: 86,
      resetsAt: "2026-12-07T14:40:00.000Z",
      windowMinutes: 300,
    });
    expect(snap.windows[1]).toMatchObject({
      id: "gemini-weekly",
      group: "Gemini Models",
      label: "Weekly Limit",
      windowKind: "weekly",
      remainingPercent: 82,
      usedPercent: 18,
      resetsAt: "2026-12-14T04:40:00.000Z",
      windowMinutes: 10_080,
    });
    expect(snap.windows[2]).toMatchObject({
      id: "3p-weekly",
      group: "Claude and GPT models",
      label: "Weekly Limit",
      windowKind: "weekly",
      remainingPercent: 100,
      usedPercent: 0,
      windowMinutes: 10_080,
    });
    expect(snap.windows[2]!.resetsAt).toBeUndefined();
  });

  it("reports unavailable status when agy plain text says sign in required", () => {
    const snap = parseAgyUsageText("Error: Please sign in to view usage.", {
      hostId: "mini",
      hostLabel: "Mac mini",
      checkedAt,
    });
    expect(snap.status).toBe("unavailable");
    expect(snap.windows).toHaveLength(0);
    expect(snap.message).toMatch(/sign in/i);
  });

  it("parses latest Codex local transcript token_count rate_limits event", () => {
    const jsonl = [
      JSON.stringify({
        timestamp: "2026-12-07T10:00:00Z",
        type: "event_msg",
        payload: {
          type: "token_count",
          rate_limits: {
            primary: { used_percent: 10, window_minutes: 300, resets_at: 1796650000 },
            secondary: { used_percent: 5, window_minutes: 10080, resets_at: 1797250000 },
          },
        },
      }),
      "not-json-partial-line",
      JSON.stringify({
        timestamp: "2026-12-07T11:55:00Z",
        type: "event_msg",
        payload: {
          type: "token_count",
          rate_limits: {
            plan_type: "plus",
            primary: { used_percent: 32.5, window_minutes: 300, resets_at: 1796654400 },
            secondary: { used_percent: 0, window_minutes: 10080, resets_at: 0 },
          },
        },
      }),
    ].join("\n");

    const snap = parseCodexRateLimitsJsonl(jsonl, {
      hostId: "mini",
      hostLabel: "Mac mini",
      checkedAt,
      cliVersion: "codex 0.167.0",
    });

    expect(snap).not.toBeNull();
    expect(snap!.provider).toBe("codex");
    expect(snap!.account).toBe("plus");
    expect(snap!.cliVersion).toBe("codex 0.167.0");
    expect(snap!.checkedAt).toBe("2026-12-07T11:55:00.000Z");
    expect(snap!.windows).toEqual([
      {
        id: "codex-primary",
        label: "Five Hour Limit",
        windowKind: "5h",
        remainingPercent: 67.5,
        usedPercent: 32.5,
        resetsAt: new Date(1796654400 * 1_000).toISOString(),
      },
      {
        id: "codex-secondary",
        label: "Weekly Limit",
        windowKind: "weekly",
        remainingPercent: 100,
        usedPercent: 0,
      },
    ]);
  });

  it("parses HTTP JSON v1 quota feed and top-level limits payloads", () => {
    const v1Payload = JSON.stringify({
      version: 1,
      providers: [
        {
          id: "claude-team",
          provider: "claude",
          label: "Claude Team",
          account: "dev-seat",
          windows: [
            { id: "5h", label: "5-Hour Window", remainingPercent: 73, resetsAt: "2026-12-07T16:00:00Z" },
            { id: "wk", label: "Weekly Window", usedPercent: 88, resetsAt: "2026-12-13T00:00:00Z" },
          ],
        },
        {
          id: "grok-pool",
          provider: "grok",
          label: "Grok Pool",
          limits: [{ label: "Daily Burst", remaining_fraction: 0.35, reset_time: "1970-01-01T00:00:00Z" }],
        },
      ],
    });

    const providers = parseUsageFeedJson(v1Payload, checkedAt);
    expect(providers).toHaveLength(2);
    expect(providers[0]).toMatchObject({
      id: "claude-team",
      provider: "claude",
      label: "Claude Team",
      account: "dev-seat",
      status: "ok",
    });
    expect(providers[0]!.windows[0]).toMatchObject({
      windowKind: "5h",
      remainingPercent: 73,
      usedPercent: 27,
      resetsAt: "2026-12-07T16:00:00.000Z",
    });
    expect(providers[0]!.windows[1]).toMatchObject({
      windowKind: "weekly",
      remainingPercent: 12,
      usedPercent: 88,
    });
    expect(providers[1]!.windows[0]).toMatchObject({
      label: "Daily Burst",
      remainingPercent: 35,
      usedPercent: 65,
    });
    expect(providers[1]!.windows[0]!.resetsAt).toBeUndefined();

    // A top-level limits payload without a version field.
    const t3Payload = JSON.stringify({
      label: "Tailscale Quota",
      limits: [{ name: "Five Hour", used_percent: 25, resets_at: "2026-12-07T15:00:00Z" }],
    });
    const t3Providers = parseUsageFeedJson(t3Payload, checkedAt);
    expect(t3Providers).toHaveLength(1);
    expect(t3Providers[0]!.windows[0]).toMatchObject({
      label: "Five Hour",
      windowKind: "5h",
      remainingPercent: 75,
      usedPercent: 25,
    });

    // Reject unsupported version.
    expect(() => parseUsageFeedJson(JSON.stringify({ version: 2, providers: [] }), checkedAt)).toThrow(/Unsupported quota feed version/);
  });

  it("validates HTTP/HTTPS feed URLs and rejects unsafe schemes", () => {
    expect(validateUsageFeedUrl(null)).toEqual({ ok: true, url: null });
    expect(validateUsageFeedUrl("   ")).toEqual({ ok: true, url: null });
    expect(validateUsageFeedUrl("https://quota.tailnet.ts.net/v1/usage.json")).toEqual({
      ok: true,
      url: "https://quota.tailnet.ts.net/v1/usage.json",
    });
    expect(validateUsageFeedUrl("http://127.0.0.1:8787/usage")).toEqual({
      ok: true,
      url: "http://127.0.0.1:8787/usage",
    });

    for (const bad of [
      "file:///etc/passwd",
      "javascript:alert(1)",
      "data:application/json,{}",
      "ftp://example.com/usage.json",
      "https://user:secret@example.com/usage.json",
      "not-a-url",
      "https://example.com/\nheader",
    ]) {
      expect(validateUsageFeedUrl(bad).ok, `expected rejection for ${bad}`).toBe(false);
    }
  });

  it("frames and parses probe output with CLI versions", () => {
    const token = "abcdef1234567890abcd";
    const script = buildUsageProbeScript(token);
    expect(script).toContain("agy usage --json");
    expect(script).toContain("agy usage");
    expect(script).not.toContain(".secrets");
    expect(script).not.toContain(".ssh");

    const m = usageProbeMarkers(token);
    const stdout = [
      "some shell motd noise",
      m.begin,
      `${m.agyMode} json`,
      `${m.agyExit} 0`,
      '{"status":"SUCCESS","command":{"data":{"groups":[]}}}',
      m.versions,
      "herdr=herdr 0.9.5",
      "claude=2.1.322 (Claude Code)",
      "codex=codex-cli 0.167.0",
      "agy=1.5.22",
      m.end,
    ].join("\n");

    const parsed = parseUsageProbeOutput(stdout, token);
    expect(parsed).not.toBeNull();
    expect(parsed!.agyMode).toBe("json");
    expect(parsed!.agyExitCode).toBe(0);
    expect(formatCliVersionsSummary(parsed!.cliVersions)).toBe("agy 1.5.22 · claude 2.1.322 · codex 0.167.0 · herdr 0.9.5");
  });

  it("formats reset countdowns and quota color bands accurately", () => {
    const nowMs = Date.parse("2026-12-07T12:00:00Z");
    expect(formatResetCountdown(undefined, nowMs)).toBe("Not started");
    expect(formatResetCountdown("1970-01-01T00:00:00Z", nowMs)).toBe("Not started");
    expect(formatResetCountdown("2026-12-07T11:59:00Z", nowMs)).toBe("Resetting now");
    expect(formatResetCountdown("2026-12-07T12:00:30Z", nowMs)).toBe("resets in < 1m");
    expect(formatResetCountdown("2026-12-07T14:15:00Z", nowMs)).toBe("resets in 2h 15m");
    expect(formatResetCountdown("2026-12-10T17:00:00Z", nowMs)).toBe("resets in 3d 5h");

    expect(usageBand(82)).toBe("healthy");
    expect(usageBand(40.1)).toBe("healthy");
    expect(usageBand(40)).toBe("warn");
    expect(usageBand(15)).toBe("warn");
    expect(usageBand(14.9)).toBe("critical");
    expect(usageBand(0)).toBe("critical");
  });
});
