// Antigravity CLI's shell auto-compact override (AGY_CLI_AUTO_COMPACT_OVERRIDE):
// - remote read-only script, one-time framing, 32-character bound, shell fallbacks;
// - value parser table;
// - context ring and card (known window, unknown window, value above window, unset);
// - read timing rules (none at launch, none without an Antigravity pane, once per
//   connection, one at a time, again on reconnect and on card open after 10 min);
// - in-memory only (no disk writes, no log output, no error shown on failure).

import { execFileSync, spawnSync } from "node:child_process";
import { chmodSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import path from "node:path";

import { afterAll, beforeEach, describe, expect, it, vi } from "vitest";

const registered = vi.hoisted(() => ({ handles: new Map<string, (...args: unknown[]) => unknown>() }));
vi.mock("electron", () => ({
  ipcMain: {
    handle: (channel: string, listener: (...args: unknown[]) => unknown) => registered.handles.set(channel, listener),
    on: () => undefined,
  },
}));
vi.mock("react", async (importOriginal) => {
  const actual = await importOriginal<typeof import("react")>();
  const { fakeReact } = await import("./support/fake-hooks");
  return { ...actual, ...fakeReact, default: { ...actual, ...fakeReact } };
});

import {
  AgyCompactOverrides,
  LocalAgyOverrideReader,
  RemoteAgyOverrideReader,
  agyOverrideMarkers,
  agyOverrideTimeoutMs,
  readRemoteAgyOverride,
  remoteAgyOverrideCommand,
  type AgyOverrideReader,
} from "../src/main/agy-compact-override";
import { DemoRemote } from "../src/main/demo/demo-remote";
import { decodeSessionTopology } from "../src/main/herdr/wire";
import {
  agyCompactOverrideVar,
  agyOverrideFreshMs,
  contextView,
  parseAgyCompactOverride,
} from "../src/shared/context-meter";
import { IPC, type AgyCompactOverrideChange, type AgyCompactOverrideView, type HostView } from "../src/shared/ipc-contract";
import type { RemoteCommandOutput, RemoteCommandRunner } from "../src/shared/remote-command";
import type { SidebarRow } from "../src/shared/sidebar-model";
import { scratch as scratchRoot } from "./support/this-mac-fake";

const { HookHost, elements } = await import("./support/fake-hooks");
const { agentPicks } = await import("../src/renderer/components/agent-picks");
const { agyOverrideStore } = await import("../src/renderer/components/agy-override-store");
const { ContextRing, contextCard } = await import("../src/renderer/components/ContextRing");
const { registerIpc } = await import("../src/main/ipc");
const { APP_ORIGIN } = await import("../src/main/protocol");

type Node = { type: unknown; props: Record<string, unknown> };

const testToken = "t0k3n0f0n3r3adAbc123";
const scratch = mkdtempSync(path.join(scratchRoot, "agy-override-"));

afterAll(() => {
  rmSync(scratch, { recursive: true, force: true });
});

function makeFakeShell(name: string, body: string): string {
  const dir = path.join(scratch, "shells");
  mkdirSync(dir, { recursive: true });
  const file = path.join(dir, name);
  writeFileSync(file, `#!/bin/sh\n${body}\n`, "utf8");
  chmodSync(file, 0o755);
  return file;
}

function runRemoteScript(commandText: string, env: Record<string, string>): string {
  // Never inherit the real machine's environment or startup files: pass a clean invented env only.
  return execFileSync("/bin/sh", ["-c", commandText], {
    env: { HOME: path.join(scratch, "home"), PATH: "/usr/bin:/bin", ...env },
    encoding: "utf8",
    stdio: ["ignore", "pipe", "pipe"],
  });
}

function runRemoteScriptStatus(commandText: string, env: Record<string, string>): { readonly status: number | null; readonly stdout: string } {
  const result = spawnSync("/bin/sh", ["-c", commandText], {
    env: { HOME: path.join(scratch, "home"), PATH: "/usr/bin:/bin", ...env },
    encoding: "utf8",
    stdio: ["ignore", "pipe", "pipe"],
  });
  return { status: result.status, stdout: result.stdout ?? "" };
}

describe("remote AGY_CLI_AUTO_COMPACT_OVERRIDE script and frame reader", () => {
  it("names only AGY_CLI_AUTO_COMPACT_OVERRIDE as a fixed word via /usr/bin/printenv and rejects malformed tokens", () => {
    const cmd = remoteAgyOverrideCommand(testToken);
    expect(cmd.intent).toEqual({ kind: "agy-compact-override", token: testToken });
    expect(cmd.text.startsWith("/bin/sh -c '")).toBe(true);
    expect(cmd.text).toContain(`/usr/bin/printenv ${agyCompactOverrideVar}`);
    expect(cmd.text).not.toContain("$PATH");
    expect(cmd.text).not.toContain("/usr/bin/env");
    for (const bad of ["short", "has space in token 123", "t0k3n;rm-rf-zzzzzzzz", "a".repeat(65)]) {
      expect(() => remoteAgyOverrideCommand(bad)).toThrow();
      expect(readRemoteAgyOverride("", bad)).toBeNull();
    }
  });

  it("reads only exported AGY_CLI_AUTO_COMPACT_OVERRIDE from a noisy interactive login shell and drops noise and other env vars", () => {
    const fakeShell = makeFakeShell(
      "noisy-interactive",
      'printf "Welcome banner\\nSECRET_SHOULD_NOT_APPEAR\\n"; export AGY_CLI_AUTO_COMPACT_OVERRIDE="400K"; export OTHER_SECRET="super-secret-value"; eval "$2"; printf "Goodbye noise\\n"',
    );
    const cmd = remoteAgyOverrideCommand(testToken);
    const out = runRemoteScript(cmd.text, { SHELL: fakeShell, OTHER_SECRET: "outer-secret" });
    expect(out).not.toContain("Welcome banner");
    expect(out).not.toContain("Goodbye noise");
    expect(out).not.toContain("super-secret-value");
    expect(out).not.toContain("outer-secret");
    expect(readRemoteAgyOverride(out, testToken)).toBe(400_000);

    // An unexported shell variable is not inherited by the CLI and must read as not set.
    const unexportedShell = makeFakeShell(
      "unexported-var",
      'AGY_CLI_AUTO_COMPACT_OVERRIDE="400K"; eval "$2"',
    );
    const unexported = runRemoteScriptStatus(cmd.text, { SHELL: unexportedShell });
    expect(unexported.status).toBe(0);
    expect(readRemoteAgyOverride(unexported.stdout, testToken)).toBeNull();
  });

  it("requires exit 0 on the inner shell, falls back to -lc, and exits non-zero with empty output when both fail", () => {
    const cmd = remoteAgyOverrideCommand(testToken);

    // A shell that prints a complete frame and then exits 1 is not accepted; the -lc try runs instead.
    const frameThenFailInteractive = makeFakeShell(
      "frame-then-fail-ilc",
      'if [ "$1" = "-ilc" ]; then export AGY_CLI_AUTO_COMPACT_OVERRIDE="200K"; eval "$2"; exit 1; fi; export AGY_CLI_AUTO_COMPACT_OVERRIDE="350.5k"; eval "$2"',
    );
    const recovered = runRemoteScriptStatus(cmd.text, { SHELL: frameThenFailInteractive });
    expect(recovered.status).toBe(0);
    expect(readRemoteAgyOverride(recovered.stdout, testToken)).toBe(350_500);

    // When both -ilc and -lc fail, nothing is printed and the script exits non-zero even if the outer env has a value.
    const brokenShell = makeFakeShell("broken", "exit 1");
    const bothFailed = runRemoteScriptStatus(cmd.text, { SHELL: brokenShell, AGY_CLI_AUTO_COMPACT_OVERRIDE: "0.4M" });
    expect(bothFailed.status).not.toBe(0);
    expect(bothFailed.stdout).toBe("");
    expect(readRemoteAgyOverride(bothFailed.stdout, testToken)).toBeNull();
  });

  it("bounds total script output to one line of at most 34 characters between markers for multiline and 5,000-character values", () => {
    const cmd = remoteAgyOverrideCommand(testToken);
    const marks = agyOverrideMarkers(testToken);

    // Two-line value (33 chars + newline + 34 chars): prints markers with an empty line between them.
    const multilineShell = makeFakeShell(
      "multiline-val",
      `export AGY_CLI_AUTO_COMPACT_OVERRIDE="${"a".repeat(33)}
${"b".repeat(34)}"; eval "$2"`,
    );
    const multi = runRemoteScriptStatus(cmd.text, { SHELL: multilineShell });
    expect(multi.status).toBe(0);
    expect(multi.stdout).toBe(`${marks.begin}\n\n${marks.end}\n`);
    expect(multi.stdout.length).toBe(marks.begin.length + 1 + 0 + 1 + marks.end.length + 1);
    expect(readRemoteAgyOverride(multi.stdout, testToken)).toBeNull();

    // 5,000-character single-line value: capped at 34 characters between markers and rejected as not set.
    const hugeShell = makeFakeShell(
      "huge-val",
      `export AGY_CLI_AUTO_COMPACT_OVERRIDE="${"9".repeat(5_000)}"; eval "$2"`,
    );
    const huge = runRemoteScriptStatus(cmd.text, { SHELL: hugeShell });
    expect(huge.status).toBe(0);
    expect(huge.stdout).toBe(`${marks.begin}\n${"9".repeat(34)}\n${marks.end}\n`);
    expect(huge.stdout.length).toBe(marks.begin.length + 1 + 34 + 1 + marks.end.length + 1);
    expect(readRemoteAgyOverride(huge.stdout, testToken)).toBeNull();
  });

  it("treats unset, no frame, two frames, wrong token, multiline, and 33-character values as not set", () => {
    const marks = agyOverrideMarkers(testToken);
    const other = agyOverrideMarkers("o7h3rT0k3n1234567890abcd");

    // One whole frame with surrounding noise: accepted.
    expect(readRemoteAgyOverride(`noise\n${marks.begin}\n400K\n${marks.end}\ntail\n`, testToken)).toBe(400_000);
    // Unset (empty line between markers): not set.
    expect(readRemoteAgyOverride(`\n${marks.begin}\n\n${marks.end}\n`, testToken)).toBeNull();
    // No frame / partial frame / inverted frame: not set.
    expect(readRemoteAgyOverride("400K\n", testToken)).toBeNull();
    expect(readRemoteAgyOverride(`${marks.begin}\n400K\n`, testToken)).toBeNull();
    expect(readRemoteAgyOverride(`400K\n${marks.end}\n`, testToken)).toBeNull();
    expect(readRemoteAgyOverride(`${marks.end}\n400K\n${marks.begin}\n`, testToken)).toBeNull();
    // Two frames / duplicate begin / duplicate end: not set.
    expect(readRemoteAgyOverride(`${marks.begin}\n400K\n${marks.end}\n${marks.begin}\n400K\n${marks.end}\n`, testToken)).toBeNull();
    expect(readRemoteAgyOverride(`${marks.begin}\n${marks.begin}\n400K\n${marks.end}\n`, testToken)).toBeNull();
    expect(readRemoteAgyOverride(`${marks.begin}\n400K\n${marks.end}\n${marks.end}\n`, testToken)).toBeNull();
    // Frame from another token: not set.
    expect(readRemoteAgyOverride(`${other.begin}\n400K\n${other.end}\n`, testToken)).toBeNull();
    // Multiline value between markers: not set.
    expect(readRemoteAgyOverride(`${marks.begin}\n400K\n500K\n${marks.end}\n`, testToken)).toBeNull();
    // 32-character value (with blanks) accepted; 33-character value rejected.
    expect(readRemoteAgyOverride(`${marks.begin}\n${" ".repeat(28)}400K\n${marks.end}\n`, testToken)).toBe(400_000);
    expect(readRemoteAgyOverride(`${marks.begin}\n${" ".repeat(29)}400K\n${marks.end}\n`, testToken)).toBeNull();
    expect(readRemoteAgyOverride(`${marks.begin}\n${"1".repeat(33)}\n${marks.end}\n`, testToken)).toBeNull();

    // Also verify a real shell exporting a 33-character value ends up treated as not set.
    const longShell = makeFakeShell("long-val", `export AGY_CLI_AUTO_COMPACT_OVERRIDE="${" ".repeat(29)}400K"; eval "$2"`);
    const cmd = remoteAgyOverrideCommand(testToken);
    expect(readRemoteAgyOverride(runRemoteScript(cmd.text, { SHELL: longShell }), testToken)).toBeNull();
  });

  it("treats truncated remote output as not set and supports DemoRemote intent", async () => {
    const truncatedRunner: RemoteCommandRunner = {
      run: async (): Promise<RemoteCommandOutput> => ({
        bytes: new TextEncoder().encode(`${agyOverrideMarkers(testToken).begin}\n400K\n${agyOverrideMarkers(testToken).end}\n`),
        truncated: true,
      }),
    };
    const reader = new RemoteAgyOverrideReader(truncatedRunner, () => testToken);
    expect(await reader.read(new AbortController().signal)).toBeNull();

    const demo = new DemoRemote([], { size: async () => 0, read: async () => new Uint8Array(), list: async () => [] } as never, 1_000_000);
    const demoReader = new RemoteAgyOverrideReader(demo, () => testToken);
    expect(await demoReader.read(new AbortController().signal)).toBeNull();
    demo.agyCompactOverride = "400K";
    expect(await demoReader.read(new AbortController().signal)).toBe(400_000);
  });
});

describe("parseAgyCompactOverride", () => {
  it("parses valid token counts with optional decimal and k/K/m/M suffix", () => {
    const valid: readonly [string, number][] = [
      ["400K", 400_000],
      ["400k", 400_000],
      ["400000", 400_000],
      ["0.4M", 400_000],
      ["0.4m", 400_000],
      ["350.5k", 350_500],
      ["1M", 1_000_000],
      ["1.5m", 1_500_000],
      ["  400K\t ", 400_000],
      ["\t0.4M ", 400_000],
      ["0.14M", 140_000],
      ["1.15M", 1_150_000],
      ["1", 1],
      [`${" ".repeat(28)}400K`, 400_000],
    ];
    for (const [input, expected] of valid) {
      expect(parseAgyCompactOverride(input), JSON.stringify(input)).toBe(expected);
    }
  });

  it("rejects zero, negatives, invalid syntax, trailing text, newlines, overflow, and values over 32 chars", () => {
    const invalid: readonly (string | null | undefined)[] = [
      null,
      undefined,
      "",
      "   ",
      "\t",
      "0",
      "0K",
      "0.0M",
      "0.0001",
      "-400K",
      "-1",
      "+400K",
      ".4M",
      "400.",
      "400.K",
      "4.0.0K",
      "400 K",
      "400KB",
      "400G",
      "400_000",
      "400,000",
      "4e5",
      "400K extra",
      "400K\n",
      "400K\n500K",
      "K",
      "M",
      "abc",
      `${" ".repeat(29)}400K`,
      "1".repeat(33),
      "999999999999999999999999999999M",
    ];
    for (const input of invalid) {
      expect(parseAgyCompactOverride(input), JSON.stringify(input)).toBeNull();
    }
  });
});

describe("Antigravity CLI contextView with AGY_CLI_AUTO_COMPACT_OVERRIDE", () => {
  it("uses the override as limit, percent, colours, tooltip, headline, tick, and source on a known model", () => {
    const view = contextView({
      agent: "agy",
      used: 293_000,
      window: null,
      model: "gemini-4-hydrogen-low",
      limits: { agyLimit: 400_000 },
      screenRemaining: null,
    });
    expect(view).toEqual({
      used: 293_000,
      limit: 400_000,
      percent: 73,
      tickPercent: 100,
      headline: "73% · 293k / 400k",
      tooltip: "293k of 400k",
      source: "compacts at 400k, AGY_CLI_AUTO_COMPACT_OVERRIDE in the shell",
      level: "accent",
    });
    expect(contextCard(view, null)).toMatchObject({
      title: "Context",
      headline: "73% · 293k / 400k",
      source: "compacts at 400k, AGY_CLI_AUTO_COMPACT_OVERRIDE in the shell",
      button: "Compact",
      disabled: false,
    });

    // Colours match Codex's thresholds against the override limit.
    expect(contextView({ agent: "agy", used: 316_000, window: null, model: "gemini-4-neon-high", limits: { agyLimit: 400_000 }, screenRemaining: null }).level).toBe("accent");
    expect(contextView({ agent: "agy", used: 320_000, window: null, model: "gemini-4-neon-high", limits: { agyLimit: 400_000 }, screenRemaining: null }).level).toBe("amber");
    expect(contextView({ agent: "agy", used: 356_000, window: null, model: "gemini-4-neon-high", limits: { agyLimit: 400_000 }, screenRemaining: null }).level).toBe("amber");
    expect(contextView({ agent: "agy", used: 360_000, window: null, model: "gemini-4-neon-high", limits: { agyLimit: 400_000 }, screenRemaining: null }).level).toBe("red");

    // Equal to the known 1M window is still accepted.
    const exact = contextView({ agent: "agy", used: 500_000, window: null, model: "gemini-4-argon-medium", limits: { agyLimit: 1_000_000 }, screenRemaining: null });
    expect(exact.limit).toBe(1_000_000);
    expect(exact.tickPercent).toBe(100);
    expect(exact.source).toBe("compacts at 1M, AGY_CLI_AUTO_COMPACT_OVERRIDE in the shell");
  });

  it("applies to a model whose window is not in the table, giving it a percent and tick", () => {
    const view = contextView({
      agent: "agy",
      used: 100_000,
      window: null,
      model: "claude-opus-5-5",
      limits: { agyLimit: 400_000 },
      screenRemaining: null,
    });
    expect(view).toEqual({
      used: 100_000,
      limit: 400_000,
      percent: 25,
      tickPercent: 100,
      headline: "25% · 100k / 400k",
      tooltip: "100k of 400k",
      source: "compacts at 400k, AGY_CLI_AUTO_COMPACT_OVERRIDE in the shell",
      level: "accent",
    });
  });

  it("treats an override above a known model window as not set, keeping today's behaviour", () => {
    const above = contextView({
      agent: "agy",
      used: 27_407,
      window: null,
      model: "gemini-4-hydrogen-low",
      limits: { agyLimit: 1_200_000 },
      screenRemaining: null,
    });
    expect(above).toEqual({
      used: 27_407,
      limit: 1_000_000,
      percent: 3,
      tickPercent: null,
      headline: "3% · 27.4k / 1M",
      tooltip: "27.4k of 1M",
      source: "the model's 1M window",
      level: "accent",
    });
  });

  it("is unchanged when agyLimit is null or absent", () => {
    const unsetKnown = contextView({ agent: "agy", used: 27_407, window: null, model: "gemini-4-hydrogen-low", limits: { agyLimit: null }, screenRemaining: null });
    expect(unsetKnown).toEqual({
      used: 27_407,
      limit: 1_000_000,
      percent: 3,
      tickPercent: null,
      headline: "3% · 27.4k / 1M",
      tooltip: "27.4k of 1M",
      source: "the model's 1M window",
      level: "accent",
    });
    const unsetUnknown = contextView({ agent: "agy", used: 27_407, window: null, model: "claude-opus-5-5", limits: { agyLimit: null }, screenRemaining: null });
    expect(unsetUnknown).toEqual({
      used: 27_407,
      limit: null,
      percent: null,
      tickPercent: null,
      headline: "27.4k used",
      tooltip: "27.4k used",
      source: null,
      level: "accent",
    });
  });
});

describe("AgyCompactOverrides timing, single-flight, reconnect, 10-minute card open, and silence", () => {
  it("runs nothing at launch, once per connection, one at a time, again on reconnect, and on card open after 10 minutes", async () => {
    let now = 1_000_000;
    let connection = "1:1:1";
    let connected = true;
    let reads = 0;
    let active = 0;
    let maxActive = 0;
    const pendingResolvers: Array<(value: number | null) => void> = [];
    const changes: Array<{ hostId: string; view: AgyCompactOverrideView }> = [];

    const reader: AgyOverrideReader = {
      read: () => {
        reads += 1;
        active += 1;
        maxActive = Math.max(maxActive, active);
        return new Promise<number | null>((resolve) => {
          pendingResolvers.push((value) => {
            active -= 1;
            resolve(value);
          });
        });
      },
    };

    const logSpy = vi.spyOn(console, "log").mockImplementation(() => undefined);
    const warnSpy = vi.spyOn(console, "warn").mockImplementation(() => undefined);
    const errorSpy = vi.spyOn(console, "error").mockImplementation(() => undefined);
    try {
      const service = new AgyCompactOverrides({
        machine: (hostId) => (connected && hostId === "host-a" ? { connection, reader } : null),
        now: () => now,
        changed: (hostId, view) => changes.push({ hostId, view }),
      });

      // Nothing runs at launch.
      expect(reads).toBe(0);
      expect(changes).toEqual([]);

      // First ask on host-a starts exactly one read; concurrent asks do not start a second.
      expect(service.view("host-a")).toEqual({ connection: "1:1:1", limit: null });
      expect(service.view("host-a")).toEqual({ connection: "1:1:1", limit: null });
      expect(service.view("host-a", { cardOpened: true })).toEqual({ connection: "1:1:1", limit: null });
      expect(reads).toBe(1);
      expect(maxActive).toBe(1);

      pendingResolvers.shift()!(400_000);
      await service.settle("host-a");
      expect(changes).toEqual([{ hostId: "host-a", view: { connection: "1:1:1", limit: 400_000 } }]);

      // Subsequent view and card opens within 10 minutes (including exactly 10 min) do not re-read.
      now += agyOverrideFreshMs;
      expect(service.view("host-a")).toEqual({ connection: "1:1:1", limit: 400_000 });
      expect(service.view("host-a", { cardOpened: true })).toEqual({ connection: "1:1:1", limit: 400_000 });
      expect(reads).toBe(1);

      // Past 10 minutes, plain view still does not re-read, but card open does.
      now += 1;
      expect(service.view("host-a")).toEqual({ connection: "1:1:1", limit: 400_000 });
      expect(reads).toBe(1);
      expect(service.view("host-a", { cardOpened: true })).toEqual({ connection: "1:1:1", limit: 400_000 });
      expect(reads).toBe(2);
      pendingResolvers.shift()!(350_000);
      await service.settle("host-a");
      expect(changes.at(-1)).toEqual({ hostId: "host-a", view: { connection: "1:1:1", limit: 350_000 } });

      // Reconnect: new connection immediately reports limit null (never stale) and reads once again.
      connection = "1:2:2";
      expect(service.view("host-a")).toEqual({ connection: "1:2:2", limit: null });
      expect(reads).toBe(3);

      // Reconnect again WHILE read #3 is in flight: still strictly one read at a time; #4 runs after #3 finishes.
      connection = "1:3:3";
      expect(service.view("host-a")).toEqual({ connection: "1:3:3", limit: null });
      expect(reads).toBe(3);
      expect(maxActive).toBe(1);
      // Finish stale read #3: its answer is ignored because connection moved to 1:3:3, and #4 starts.
      pendingResolvers.shift()!(200_000);
      for (let i = 0; i < 8; i += 1) await Promise.resolve();
      expect(reads).toBe(4);
      expect(maxActive).toBe(1);
      expect(changes.some((c) => c.view.limit === 200_000)).toBe(false);
      pendingResolvers.shift()!(500_000);
      await service.settle("host-a");
      expect(changes.at(-1)).toEqual({ hostId: "host-a", view: { connection: "1:3:3", limit: 500_000 } });

      // Disconnected host returns null and runs nothing.
      connected = false;
      expect(service.view("host-a")).toBeNull();
      expect(reads).toBe(4);

      // Nothing logged anywhere.
      expect(logSpy).not.toHaveBeenCalled();
      expect(warnSpy).not.toHaveBeenCalled();
      expect(errorSpy).not.toHaveBeenCalled();
    } finally {
      logSpy.mockRestore();
      warnSpy.mockRestore();
      errorSpy.mockRestore();
    }
  });

  it("ends a hanging read at 8 seconds and skips automatic reads after a timeout until a card open", async () => {
    expect(agyOverrideTimeoutMs).toBe(8_000);
    vi.useFakeTimers();
    try {
      let now = 5_000_000;
      let connection = "1:1:1";
      let reads = 0;
      let mode: "hang" | "ok" | "throw" = "hang";
      const changes: Array<{ hostId: string; view: AgyCompactOverrideView }> = [];
      const reader: AgyOverrideReader = {
        read: (signal) => {
          reads += 1;
          if (mode === "throw") return Promise.reject(new Error("ssh failed"));
          if (mode === "hang") {
            return new Promise<number | null>((_resolve, reject) => {
              signal.addEventListener("abort", () => reject(new Error("aborted")), { once: true });
            });
          }
          return Promise.resolve(400_000);
        },
      };
      const service = new AgyCompactOverrides({
        machine: () => ({ connection, reader }),
        now: () => now,
        changed: (hostId, view) => changes.push({ hostId, view }),
      });

      // Hanging read stays in flight before 8 seconds and ends at exactly 8 seconds.
      service.view("host-a");
      expect(reads).toBe(1);
      await vi.advanceTimersByTimeAsync(7_999);
      expect(changes).toEqual([]);
      await vi.advanceTimersByTimeAsync(1);
      await service.settle("host-a");
      expect(changes).toEqual([{ hostId: "host-a", view: { connection: "1:1:1", limit: null } }]);

      // After a timeout, a second ring on the same connection and a reconnect begin no automatic read.
      expect(service.view("host-a")).toEqual({ connection: "1:1:1", limit: null });
      expect(reads).toBe(1);
      connection = "1:2:2";
      expect(service.view("host-a")).toEqual({ connection: "1:2:2", limit: null });
      expect(reads).toBe(1);

      // Opening the ring's card begins a read again (even right after timeout).
      mode = "ok";
      service.view("host-a", { cardOpened: true });
      await service.settle("host-a");
      expect(reads).toBe(2);
      expect(changes.at(-1)).toEqual({ hostId: "host-a", view: { connection: "1:2:2", limit: 400_000 } });

      // A quick non-timeout failure keeps normal reconnect behaviour (not latched as timed out).
      mode = "throw";
      connection = "1:3:3";
      service.view("host-a");
      await service.settle("host-a");
      expect(reads).toBe(3);
      expect(service.view("host-a")).toEqual({ connection: "1:3:3", limit: null });
      expect(service.view("host-a", { cardOpened: true })).toEqual({ connection: "1:3:3", limit: null });
      expect(reads).toBe(3);

      mode = "ok";
      connection = "1:4:4";
      service.view("host-a");
      await service.settle("host-a");
      expect(reads).toBe(4);
      expect(changes.at(-1)).toEqual({ hostId: "host-a", view: { connection: "1:4:4", limit: 400_000 } });

      // Card open after 10 min still refreshes normally.
      now += agyOverrideFreshMs + 1;
      service.view("host-a", { cardOpened: true });
      await service.settle("host-a");
      expect(reads).toBe(5);
    } finally {
      vi.useRealTimers();
    }
  });

  it("on This Mac, two card opens 11 minutes apart and a reconnect never trigger a second shell capture and leave catalogEnvironment unchanged", async () => {
    let now = 2_000_000;
    let connection = "1:1:1";
    let captures = 0;
    let listEnvironment: Promise<NodeJS.ProcessEnv | null> | null = null;
    const readInteractiveCapture = async (): Promise<NodeJS.ProcessEnv | null> => {
      captures += 1;
      return {
        HOME: "/Users/example",
        SECRET_TOKEN: "never-touched",
        AGY_CLI_AUTO_COMPACT_OVERRIDE: "400K",
      };
    };
    const catalogEnvironment = async (): Promise<NodeJS.ProcessEnv> => {
      listEnvironment ??= readInteractiveCapture();
      return (await listEnvironment) ?? { HOME: "/Users/example" };
    };

    const localReader = new LocalAgyOverrideReader(() => catalogEnvironment());
    const service = new AgyCompactOverrides({
      machine: () => ({ connection, reader: localReader }),
      now: () => now,
      changed: () => undefined,
    });

    service.view("this-mac");
    await service.settle("this-mac");
    expect(captures).toBe(1);
    expect(service.view("this-mac")).toEqual({ connection: "1:1:1", limit: 400_000 });

    // Card open 11 minutes later and another 11 minutes after that cause no second capture.
    now += 11 * 60_000;
    service.view("this-mac", { cardOpened: true });
    await service.settle("this-mac");
    now += 11 * 60_000;
    service.view("this-mac", { cardOpened: true });
    await service.settle("this-mac");
    expect(captures).toBe(1);

    // Reconnect also causes no second capture.
    connection = "1:2:2";
    service.view("this-mac");
    await service.settle("this-mac");
    expect(captures).toBe(1);
    expect(service.view("this-mac")).toEqual({ connection: "1:2:2", limit: 400_000 });

    // Sharing the accessor with model lists keeps the exact same captured environment.
    expect((await catalogEnvironment())["AGY_CLI_AUTO_COMPACT_OVERRIDE"]).toBe("400K");
    expect(captures).toBe(1);

    // Unset value still returns null.
    const unset = new LocalAgyOverrideReader(() => ({ HOME: "/Users/example" }));
    expect(await unset.read(new AbortController().signal)).toBeNull();

    // Verify main.ts wires both LocalAgyOverrideReader and LocalCatalogRunner to the unchanged catalogEnvironment accessor.
    const mainSource = readFileSync(path.join(import.meta.dirname, "../src/main/main.ts"), "utf8");
    expect(mainSource).toContain("const catalogEnvironment = async (backend: ThisMacBackend): Promise<NodeJS.ProcessEnv> => {");
    expect(mainSource).toContain("new LocalAgyOverrideReader(() => catalogEnvironment(backend))");
    expect(mainSource).toContain("new LocalCatalogRunner(() => catalogEnvironment(backend), os.homedir())");
    expect(mainSource).not.toContain("paneEnvironment");
  });
});

describe("ContextRing renderer integration with AGY_CLI_AUTO_COMPACT_OVERRIDE", () => {
  let calls: Array<{ hostId: string; cardOpened: boolean }> = [];
  let listener: ((change: AgyCompactOverrideChange) => void) | null = null;
  let replyView: AgyCompactOverrideView | null = null;

  function makeHost(agent: "agy" | "claude", connection = 2, epoch = 1): HostView {
    const topology = decodeSessionTopology({
      version: "0.9.5",
      protocol: 22,
      workspaces: [],
      tabs: [],
      panes: [{ pane_id: "w1:p1", terminal_id: "t-7", workspace_id: "w1", tab_id: "w1:t1", focused: false, agent, agent_status: "idle", revision: 1 }],
      layouts: [],
      agents: [{ pane_id: "w1:p1", agent, agent_status: "idle", input_pending: false }],
    });
    return {
      id: "host-a",
      name: "Host A",
      state: "connected",
      topology,
      incarnation: 1,
      connection,
      epoch,
      run: { connection, arrivals: { "w1:p1": 1 } },
    } as unknown as HostView;
  }

  function makeRow(kind: "agy" | "claude"): SidebarRow {
    return { paneID: "w1:p1", name: "Notes", workspaceLabel: "work", kind, isAgent: true, status: "idle" } as unknown as SidebarRow;
  }

  beforeEach(() => {
    agentPicks.clear();
    agyOverrideStore.clear();
    calls = [];
    listener = null;
    replyView = { connection: "1:2:1", limit: null };
    vi.stubGlobal("window", {
      addEventListener: () => undefined,
      removeEventListener: () => undefined,
      herdrDesktop: {
        agyCompactOverride: async (hostId: string, cardOpened = false) => {
          calls.push({ hostId, cardOpened });
          return replyView;
        },
        onAgyCompactOverride: (cb: (change: AgyCompactOverrideChange) => void) => {
          listener = cb;
          return () => {
            listener = null;
          };
        },
        sendToPane: async () => undefined,
        copyText: () => undefined,
      },
    });
  });

  const flush = async (): Promise<void> => {
    for (let i = 0; i < 6; i += 1) await Promise.resolve();
  };

  it("does not request the override for non-Antigravity panes", async () => {
    const ui = new HookHost(ContextRing as (props: object) => unknown, { host: makeHost("claude"), row: makeRow("claude") });
    ui.render();
    await flush();
    expect(calls).toEqual([]);
    ui.unmount();
  });

  it("requests once when an Antigravity ring shows, draws the tick and source line, notifies on card open, and re-requests on reconnect", async () => {
    const key = "host-a/w1:p1";
    const scope = { terminalID: "t-7", session: null };
    agentPicks.receive(
      key,
      { scope, model: "gemini-4-hydrogen-low", modelLabel: "gemini-4-hydrogen-low", effort: null, used: 293_000, window: null, compactedAt: null, usedAt: 400 },
      null,
    );

    const ui = new HookHost(ContextRing as (props: object) => unknown, { host: makeHost("agy", 2, 1), row: makeRow("agy") });
    ui.render();
    await flush();
    expect(calls).toEqual([{ hostId: "host-a", cardOpened: false }]);

    // Main pushes the parsed 400k override and now keeps it for subsequent IPC views on the same connection.
    replyView = { connection: "1:2:1", limit: 400_000 };
    listener!({ hostId: "host-a", view: replyView });
    ui.render();

    let all = elements(ui.tree);
    const ringButton = all.find((e) => e.type === "button" && String(e.props["className"] ?? "").includes("ctx-ring"))!;
    expect(ringButton.props["title"]).toBe("293k of 400k");

    // Open the card: triggers cardOpened=true, shows headline, tick at 100%, and source line.
    (ringButton.props["onClick"] as () => void)();
    ui.render();
    await flush();
    expect(calls).toEqual([
      { hostId: "host-a", cardOpened: false },
      { hostId: "host-a", cardOpened: true },
    ]);
    all = elements(ui.tree);
    const textOf = (cls: string) => all.find((e) => e.props["className"] === cls)?.props["children"];
    expect(textOf("cc-h")).toBe("73% · 293k / 400k");
    expect(textOf("cc-s")).toBe("compacts at 400k, AGY_CLI_AUTO_COMPACT_OVERRIDE in the shell");
    const tick = all.find((e) => e.props["className"] === "cc-tick");
    expect(tick).toBeDefined();
    expect((tick!.props["style"] as Record<string, unknown>)["left"]).toBe("100%");

    // Reconnect (new connection/epoch): old 400k is not shown on the new connection, and a fresh read is requested.
    replyView = { connection: "1:3:2", limit: null };
    ui.render({ host: makeHost("agy", 3, 2), row: makeRow("agy") });
    await flush();
    expect(calls.some((c) => c.hostId === "host-a" && !c.cardOpened && calls.length >= 3)).toBe(true);
    all = elements(ui.tree) as Node[];
    expect(all.find((e) => e.props["className"] === "cc-s")?.props["children"]).toBe("the model's 1M window");
    expect(all.some((e) => e.props["className"] === "cc-tick")).toBe(false);

    ui.unmount();
  });

  it("validates IPC.agyCompactOverride arguments and delegates to AgyCompactOverrides.view", () => {
    registered.handles.clear();
    const seen: Array<{ hostId: string; cardOpened: boolean }> = [];
    registerIpc({
      agyOverrides: {
        view: (hostId: string, options?: { readonly cardOpened?: boolean }) => {
          seen.push({ hostId, cardOpened: options?.cardOpened === true });
          return { connection: "1:1:1", limit: 400_000 };
        },
      },
    } as never);
    const handler = registered.handles.get(IPC.agyCompactOverride)!;
    const ipcEvent = { senderFrame: { url: APP_ORIGIN }, sender: { id: 1 } };
    expect(handler(ipcEvent, "host-a", false)).toEqual({ connection: "1:1:1", limit: 400_000 });
    expect(handler(ipcEvent, "host-a", true)).toEqual({ connection: "1:1:1", limit: 400_000 });
    expect(seen).toEqual([
      { hostId: "host-a", cardOpened: false },
      { hostId: "host-a", cardOpened: true },
    ]);
    expect(() => handler(ipcEvent, "", false)).toThrow("bad request");
    expect(() => handler(ipcEvent, "host-a", "yes")).toThrow("bad request");
    expect(() => handler(ipcEvent, "host-a", false, "extra")).toThrow("bad request");
  });
});
