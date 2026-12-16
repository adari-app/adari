import { expect, it, vi } from "vitest";
import { discoverMachines } from "../src/main/ssh-discovery";
import { parseTailscaleStatus } from "../src/shared/tailscale-discovery";

const fixture = JSON.stringify({ BackendState: "Running", Self: { HostName: "mini", OS: "macOS", Online: true },
  Peer: {
    a: { HostName: "alpha", DNSName: "alpha.ts.net.", TailscaleIPs: ["fd00::1", "100.67.1.2"], OS: "linux", Online: true, Active: true, ExitNode: true },
    b: { HostName: "android", OS: "android" }, c: { HostName: "phone", OS: "iOS" },
    d: { HostName: "offline", OS: "linux" }, e: { HostName: "pc", OS: "windows", Online: true },
  } });

it("sorts desktops, identifies self, trims DNS, prefers IPv4 and optionally shows mobile", () => {
  const devices = parseTailscaleStatus(fixture, false, "me");
  expect(devices.map((d) => d.hostName)).toEqual(["alpha", "mini", "pc", "offline"]);
  expect(devices[0]).toMatchObject({ dnsName: "alpha.ts.net", ips: ["100.67.1.2", "fd00::1"], online: true,
    active: true, exitNode: true, isSelf: false, os: "linux", username: "me", backendPreference: "auto" });
  expect(devices[1]?.isSelf).toBe(true);
  expect(parseTailscaleStatus(fixture, true)).toHaveLength(6);
});

it("uses only status JSON with a bounded PATH fallback and compares all addresses", async () => {
  const run = vi.fn(async (file: string, _args: string[], _ms: number) => {
    if (file.startsWith("/")) throw new Error("unavailable");
    return fixture;
  });
  const result = await discoverMachines("tailscale", [{ host: "alpha.ts.net", port: 22 }], { run, username: "robin" });
  expect(run.mock.calls.map(([file]) => file)).toEqual(["/Applications/Tailscale.app/Contents/MacOS/Tailscale", "tailscale"]);
  for (const [, args, ms] of run.mock.calls) {
    expect(args).toEqual(["status", "--json"]);
    expect(ms).toBeLessThanOrEqual(3000);
  }
  expect(result.available && result.machines[0]).toMatchObject({ host: "100.67.1.2", username: "robin", alreadyAdded: true });
});

it.each(["bad json", '{"BackendState":"NeedsLogin","Peer":{}}', ""])("unavailable without exposing CLI output", async (output) => {
  const result = await discoverMachines("tailscale", [], { run: async () => {
    if (!output) throw new Error("sensitive");
    return output;
  } });
  expect(result).toMatchObject({ available: false, reason: expect.any(String) });
  expect(JSON.stringify(result)).not.toContain("sensitive");
});

it("enforces a single three-second deadline for a nonresponsive runner", async () => {
  vi.useFakeTimers();
  try {
    const run = vi.fn(() => new Promise<string>(() => {}));
    const pending = discoverMachines("tailscale", [], { run });
    await vi.advanceTimersByTimeAsync(3000);
    expect(await pending).toMatchObject({ available: false });
    expect(run).toHaveBeenCalledTimes(1);
  } finally { vi.useRealTimers(); }
});
