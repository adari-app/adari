import { execFileSync, spawnSync } from "node:child_process";
import { mkdirSync, mkdtempSync, rmSync, symlinkSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";

import { describe, expect, it } from "vitest";

import {
  attachCommand,
  heldSocketCommand,
  herdrPathResolution,
  officialRequestCommand,
  perlUnixSocketBridgeBase64,
  portableBase64Decode,
  portableUnixSocketExec,
  posixCommand,
  shellWord,
  socketCommand,
} from "../src/main/herdr/commands";
import { relayLaunchCommand } from "../src/main/herdr/relay";
import { relayScript } from "../src/main/herdr/relay-script";
import { machineDoctorCommand } from "../src/shared/backends/doctor";
import { plainSshHomeDiscoveryCommand } from "../src/shared/backends/plain-ssh";
import { tmuxListPanesCommand } from "../src/shared/backends/tmux";
import { buildUsageProbeScript, parseUsageProbeOutput } from "../src/shared/usage-quota";

function assertOnePlainSingleQuotedShCommand(cmd: string): void {
  const normalized = cmd.startsWith("exec ") ? cmd.slice("exec ".length) : cmd;
  expect(normalized.startsWith("/bin/sh -c '")).toBe(true);
  expect(normalized.endsWith("'")).toBe(true);
  const inner = normalized.slice("/bin/sh -c '".length, -1);
  // No embedded single quotes, backslashes, history bangs, or newlines:
  // guarantees identical parsing under sh, bash, zsh, fish, and nushell.
  expect(inner).not.toContain("'");
  expect(inner).not.toContain("\\");
  expect(inner).not.toContain("!");
  expect(inner).not.toContain("\n");
}

describe("Linux and macOS remote exec portability", () => {
  it("avoids macOS-only hardcoded tool paths and bare base64 -D commands", () => {
    const req = officialRequestCommand('{"id":"1","method":"session.topology"}', "default");
    const sock = socketCommand('{"id":"1","method":"session.topology"}', ".config/herdr/herdr.sock");
    const held = heldSocketCommand("default");
    const attach = attachCommand({ kind: "agent", paneID: "pane-1" }, "default");
    const relay = relayLaunchCommand("default", relayScript);

    for (const cmd of [req, sock, held, attach, relay]) {
      expect(cmd).not.toContain("/usr/bin/gzip");
      expect(cmd).not.toContain("/usr/bin/which");
      expect(cmd.replaceAll(portableBase64Decode, "")).not.toContain("base64 -D");
    }

    expect(relay).toContain("command -v perl");
    expect(relay).toContain("command -v gzip");
    expect(herdrPathResolution).toContain("$HOME/.cargo/bin/herdr");
    expect(herdrPathResolution).toContain("which herdr");
  });

  it("wraps every remote command as one single-quoted /bin/sh -c word for sh/bash/zsh/fish/nushell", () => {
    const commands = [
      officialRequestCommand('{"id":"1","method":"session.topology"}', "default"),
      socketCommand('{"id":"1","method":"session.topology"}', ".config/herdr/herdr.sock"),
      heldSocketCommand("default"),
      attachCommand({ kind: "agent", paneID: "pane-1" }, "default"),
      relayLaunchCommand("default", relayScript),
      machineDoctorCommand(),
      tmuxListPanesCommand(),
      plainSshHomeDiscoveryCommand(),
    ];

    for (const cmd of commands) {
      assertOnePlainSingleQuotedShCommand(cmd);
    }
  });

  it("portableBase64Decode decodes UTF-8 payloads through local /bin/sh", () => {
    const payload = "hello linux + macos: 'quotes' & $vars";
    const b64 = Buffer.from(payload, "utf8").toString("base64");
    const out = execFileSync("/bin/sh", ["-c", `printf %s ${b64} | ${portableBase64Decode}`], {
      encoding: "utf8",
    });
    expect(out).toBe(payload);
  });

  it("shellWord round-trips quotes, spaces, and shell metacharacters without single quotes", () => {
    const tricky = "a 'b' $HOME `id` ; rm -rf / && echo hi";
    const word = shellWord(tricky);
    expect(word).not.toContain("'");
    expect(word).not.toContain("\\");
    const cmd = posixCommand(`printf %s ${word}`);
    assertOnePlainSingleQuotedShCommand(cmd);
    const inner = cmd.slice("/bin/sh -c '".length, -1);
    const out = execFileSync("/bin/sh", ["-c", inner], { encoding: "utf8" });
    expect(out).toBe(tricky);
  });

  it("portableUnixSocketExec covers Darwin nc, Linux socat, Perl IO::Socket::UNIX, and nc -U", () => {
    expect(portableUnixSocketExec).toContain('uname -s 2>/dev/null)" = Darwin');
    expect(portableUnixSocketExec).toContain("/usr/bin/nc -U");
    expect(portableUnixSocketExec).toContain("command -v socat");
    expect(portableUnixSocketExec).toContain("UNIX-CONNECT:");
    expect(portableUnixSocketExec).toContain("command -v perl");
    expect(portableUnixSocketExec).toContain(perlUnixSocketBridgeBase64);
    expect(portableUnixSocketExec).toContain("command -v nc");

    const perlSource = Buffer.from(perlUnixSocketBridgeBase64, "base64").toString("utf8");
    expect(perlSource).toContain("IO::Socket::UNIX");
    expect(perlSource).toContain("IO::Select");
    const check = spawnSync("perl", ["-c", "-e", perlSource], { encoding: "utf8" });
    expect(check.status).toBe(0);
  });

  it("relayLaunchCommand boots the real Perl relay locally in an isolated temp dir", () => {
    const tmpDir = mkdtempSync(path.join(tmpdir(), "adari-relay-boot-"));
    try {
      const cmd = relayLaunchCommand("nonexistent-test-session", relayScript);
      assertOnePlainSingleQuotedShCommand(cmd);
      const inner = cmd.slice("/bin/sh -c '".length, -1);
      const perlStart = inner.indexOf("PERL=");
      expect(perlStart).toBeGreaterThan(0);
      const dummySocket = path.join(tmpDir, "missing.sock");
      const perlClause = inner.slice(perlStart).replace('"$SOCKET"', dummySocket);
      const result = spawnSync("/bin/sh", ["-c", perlClause], {
        input: "",
        encoding: "utf8",
        env: { HOME: tmpDir, XDG_CONFIG_HOME: path.join(tmpDir, ".config"), PATH: "/usr/bin:/bin" },
        timeout: 5000,
      });
      expect(result.error).toBeUndefined();
      expect(result.stderr).not.toContain("not found");
      expect(result.stderr).not.toContain("illegal option");
      expect(result.stdout).toContain('"relay":"hello"');
    } finally {
      rmSync(tmpDir, { recursive: true, force: true });
    }
  });

  it("remote usage probe excludes default antigravity-cli from custom discovery and deduplicates symlinked spend files", () => {
    const tmpHome = mkdtempSync(path.join(tmpdir(), "adari-usage-iso-"));
    try {
      // Create default antigravity-cli dir (must NOT be discovered as custom profile "cli")
      // plus one genuine custom profile antigravity-work (MUST be discovered as "work").
      mkdirSync(path.join(tmpHome, ".gemini", "antigravity-cli"), { recursive: true });
      mkdirSync(path.join(tmpHome, ".gemini", "antigravity-work"), { recursive: true });

      // Create a Claude spend JSONL in ~/.claude/projects and symlink ~/.config/claude -> ~/.claude
      // to verify physical file deduplication (dev:ino / realpath) prevents double-counting!
      const claudeProjects = path.join(tmpHome, ".claude", "projects", "p1");
      mkdirSync(claudeProjects, { recursive: true });
      const nowIso = new Date().toISOString();
      const jsonlLine = JSON.stringify({
        type: "assistant",
        timestamp: nowIso,
        message: {
          id: "msg_dedup_1",
          model: "claude-sonnet-4-5",
          usage: { input_tokens: 1000, output_tokens: 500 },
        },
      });
      writeFileSync(path.join(claudeProjects, "s1.jsonl"), `${jsonlLine}\n`, "utf8");
      mkdirSync(path.join(tmpHome, ".config"), { recursive: true });
      symlinkSync(path.join(tmpHome, ".claude"), path.join(tmpHome, ".config", "claude"));

      const token = "linuxtesttoken123456";
      const script = buildUsageProbeScript(token, {
        includeRemoteSpend: true,
        discoverProfiles: true,
        claudeHeadlessProbe: false,
        codexLiveProbe: false,
        includePeerSnapshot: false,
      });

      for (const dir of ["$HOME/.bun/bin", "$HOME/.cargo/bin", "$HOME/.volta/bin", "$HOME/.npm-global/bin", "/snap/bin"]) {
        expect(script).toContain(dir);
      }
      expect(script).toContain('grep -a "rate_limits"');
      expect(script).toContain('grep "rate_limits"');

      const run = spawnSync("/bin/sh", ["-c", script], {
        encoding: "utf8",
        env: {
          HOME: tmpHome,
          XDG_CONFIG_HOME: path.join(tmpHome, ".config"),
          PATH: `${path.dirname(process.execPath)}:/usr/bin:/bin`,
        },
        timeout: 8000,
      });
      expect(run.error).toBeUndefined();
      const parsed = parseUsageProbeOutput(run.stdout, token);
      expect(parsed).not.toBeNull();

      // antigravity-cli must NOT appear as a discovered custom profile "cli", while antigravity-work DOES
      const discovered = parsed!.discoveredProfiles ?? [];
      expect(discovered.some((p) => p.label === "cli" || p.configDir.includes("antigravity-cli"))).toBe(false);
      expect(discovered.some((p) => p.label === "work" && p.configDir.includes("antigravity-work"))).toBe(true);

      // Symlinked ~/.config/claude -> ~/.claude must NOT double-count tokens (1500, not 3000)
      const claudeProf = parsed!.remoteSpend.find((p) => p.provider === "claude");
      expect(claudeProf?.tokens30d).toBe(1500);
    } finally {
      rmSync(tmpHome, { recursive: true, force: true });
    }
  });
});
