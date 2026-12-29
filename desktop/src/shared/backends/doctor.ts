// Read-only "Check This Machine" diagnostic probe (`checkMachineDoctor`).
// Runs one fast POSIX `/bin/sh -c` check returning key=value lines framed by
// sentinel markers so login banners or MOTD text never break parsing.

import { portablePosixCommand } from "./shell";
import {
  platformLabelForOs,
  recommendBackendFromDoctor,
  type MachineDoctorCliStatus,
  type MachineDoctorHerdrStatus,
  type MachineDoctorReport,
  type MachineDoctorTmuxStatus,
  type MachineDoctorToolsStatus,
} from "./types";

export const doctorBeginMarker = "__ADARI_DOCTOR_BEGIN__";
export const doctorEndMarker = "__ADARI_DOCTOR_END__";

/**
 * Builds one fast, strictly read-only POSIX `/bin/sh -c` command that inspects
 * OS, architecture, login shell, Herdr, tmux, core tools (perl, gzip, base64,
 * socat, nc, git), and AI CLIs (claude, codex, opencode, agy, grok).
 *
 * Holds no single quote, backslash, bang or newline so it wraps cleanly as one
 * plain single-quoted word across sh, bash, zsh, fish, nushell, csh and tcsh.
 */
export function machineDoctorCommand(herdrSession = "default"): string {
  const sessionSafe = /^[0-9A-Za-z._-]+$/.test(herdrSession) ? herdrSession : "default";
  const socketExpr =
    sessionSafe === "default"
      ? '"$CONFIG_ROOT/herdr/herdr.sock"'
      : '"$CONFIG_ROOT/herdr/sessions/' + sessionSafe + '/herdr.sock"';

  return portablePosixCommand(buildBackslashFreeDoctorScript(socketExpr));
}

/**
 * Same diagnostic probe written with `echo` instead of `printf ... \n` so the
 * script contains zero single quotes, backslashes, bangs or newlines. That
 * guarantees `/bin/sh -c '<script>'` stays one plain single-quoted word for
 * every login shell including fish, nushell, csh and tcsh.
 */
function buildBackslashFreeDoctorScript(socketExpr: string): string {
  return [
    "unset HERDR_SOCKET_PATH",
    'PATH="$HOME/.local/bin:$HOME/.bun/bin:$HOME/.cargo/bin:$HOME/.volta/bin:$HOME/.npm-global/bin:/opt/homebrew/bin:/usr/local/bin:/usr/bin:/bin:/snap/bin:${PATH:-}"',
    "export PATH",
    'CONFIG_ROOT=${XDG_CONFIG_HOME:-"$HOME/.config"}',
    "echo " + doctorBeginMarker,
    'echo "os=$(uname -s 2>/dev/null || echo unknown)"',
    'echo "arch=$(uname -m 2>/dev/null || echo unknown)"',
    'echo "shell=${SHELL:-/bin/sh}"',
    'echo "home=${HOME:-}"',
    'HERDR_BIN=$(command -v herdr 2>/dev/null || true)',
    'if [ -n "$HERDR_BIN" ] && [ -x "$HERDR_BIN" ]; then echo herdr_installed=1; echo "herdr_version=$("$HERDR_BIN" --version </dev/null 2>/dev/null | head -n 1)"; else echo herdr_installed=0; echo herdr_version=; fi',
    "if [ -S " + socketExpr + " ]; then echo herdr_running=1; else echo herdr_running=0; fi",
    'HC_BIN=$(command -v herdr-core 2>/dev/null || true)',
    'if [ -n "$HC_BIN" ] && [ -x "$HC_BIN" ]; then echo herdr_core_installed=1; else echo herdr_core_installed=0; fi',
    'if command -v mosh-server >/dev/null 2>&1; then echo mosh_installed=1; else echo mosh_installed=0; fi',
    'TMUX_BIN=$(command -v tmux 2>/dev/null || true)',
    'if [ -n "$TMUX_BIN" ] && [ -x "$TMUX_BIN" ]; then echo tmux_installed=1; echo "tmux_version=$("$TMUX_BIN" -V </dev/null 2>/dev/null | head -n 1)"; TSESS=$("$TMUX_BIN" list-sessions -F "#{session_id}" </dev/null 2>/dev/null || true); if [ -n "$TSESS" ]; then echo tmux_running=1; echo "tmux_sessions=$(echo "$TSESS" | wc -l | tr -d " ")"; else echo tmux_running=0; echo tmux_sessions=0; fi; else echo tmux_installed=0; echo tmux_version=; echo tmux_running=0; echo tmux_sessions=0; fi',
    'for T in perl gzip base64 socat nc git; do if command -v "$T" >/dev/null 2>&1; then echo "tool_${T}=1"; else echo "tool_${T}=0"; fi; done',
    'if command -v base64 >/dev/null 2>&1; then if base64 -d </dev/null >/dev/null 2>&1; then echo tool_base64_flag=-d; elif base64 -D </dev/null >/dev/null 2>&1; then echo tool_base64_flag=-D; else echo tool_base64_flag=; fi; else echo tool_base64_flag=; fi',
    'for C in claude codex opencode agy grok; do if command -v "$C" >/dev/null 2>&1; then echo "cli_${C}=1"; else echo "cli_${C}=0"; fi; done',
    "echo " + doctorEndMarker,
  ].join("; ");
}

function parseBoolFlag(value: string | undefined): boolean {
  return value === "1" || value === "true";
}

function parseWholeInt(value: string | undefined): number {
  if (value === undefined) return 0;
  const parsed = Number.parseInt(value.trim(), 10);
  return Number.isFinite(parsed) && parsed > 0 ? parsed : 0;
}

function nonEmpty(value: string | undefined): string | null {
  if (value === undefined) return null;
  const trimmed = value.trim();
  return trimmed === "" ? null : trimmed;
}

/** Builds a concise one-line human-readable summary with no em dashes. */
export function summarizeDoctorReport(
  os: string,
  arch: string,
  herdr: MachineDoctorHerdrStatus,
  tmux: MachineDoctorTmuxStatus,
  clis: MachineDoctorCliStatus,
  recommendedBackend: MachineDoctorReport["recommendedBackend"],
): string {
  const osLabel = platformLabelForOs(os) ?? os;
  const hostPart = arch !== "" && arch !== "unknown" ? `${osLabel} (${arch})` : osLabel;
  const backendPart =
    recommendedBackend === "herdr"
      ? herdr.version !== null
        ? `Herdr active (${herdr.version})`
        : "Herdr active"
      : recommendedBackend === "tmux"
        ? tmux.running
          ? `tmux (${tmux.sessionCount} ${tmux.sessionCount === 1 ? "session" : "sessions"})`
          : tmux.version !== null
            ? `${tmux.version} ready`
            : "tmux ready"
        : "Plain SSH shell";
  const detectedClis: string[] = [];
  if (clis.claude) detectedClis.push("claude");
  if (clis.codex) detectedClis.push("codex");
  if (clis.opencode) detectedClis.push("opencode");
  if (clis.agy) detectedClis.push("agy");
  if (clis.grok) detectedClis.push("grok");
  const cliPart = detectedClis.length > 0 ? `CLIs: ${detectedClis.join(", ")}` : "No AI CLIs on PATH";
  return `${hostPart} | ${backendPart} | ${cliPart}`;
}

/** Parses stdout from `machineDoctorCommand` into a structured report, or null if markers are absent. */
export function parseMachineDoctorOutput(raw: string): MachineDoctorReport | null {
  const lines = raw.replace(/\r\n/g, "\n").replace(/\r/g, "\n").split("\n");
  const beginIndex = lines.findIndex((line) => line.trim() === doctorBeginMarker);
  const endIndex = lines.findIndex((line, index) => index > beginIndex && line.trim() === doctorEndMarker);
  if (beginIndex < 0 || endIndex < 0) return null;

  const kv = new Map<string, string>();
  for (let i = beginIndex + 1; i < endIndex; i += 1) {
    const line = lines[i] ?? "";
    const eq = line.indexOf("=");
    if (eq <= 0) continue;
    const key = line.slice(0, eq).trim();
    const value = line.slice(eq + 1).trim();
    kv.set(key, value);
  }

  const os = kv.get("os") ?? "unknown";
  const arch = kv.get("arch") ?? "unknown";
  const shell = kv.get("shell") ?? "/bin/sh";
  const home = kv.get("home") ?? "";

  const herdr: MachineDoctorHerdrStatus = {
    installed: parseBoolFlag(kv.get("herdr_installed")),
    running: parseBoolFlag(kv.get("herdr_running")),
    version: nonEmpty(kv.get("herdr_version")),
    coreInstalled: parseBoolFlag(kv.get("herdr_core_installed")),
  };

  const tmux: MachineDoctorTmuxStatus = {
    installed: parseBoolFlag(kv.get("tmux_installed")),
    running: parseBoolFlag(kv.get("tmux_running")),
    sessionCount: parseWholeInt(kv.get("tmux_sessions")),
    version: nonEmpty(kv.get("tmux_version")),
  };

  const rawFlag = kv.get("tool_base64_flag");
  const base64Flag: "-d" | "-D" | null = rawFlag === "-d" || rawFlag === "-D" ? rawFlag : null;
  const tools: MachineDoctorToolsStatus = {
    perl: parseBoolFlag(kv.get("tool_perl")),
    gzip: parseBoolFlag(kv.get("tool_gzip")),
    base64: parseBoolFlag(kv.get("tool_base64")),
    base64Flag,
    socat: parseBoolFlag(kv.get("tool_socat")),
    nc: parseBoolFlag(kv.get("tool_nc")),
    git: parseBoolFlag(kv.get("tool_git")),
  };

  const clis: MachineDoctorCliStatus = {
    claude: parseBoolFlag(kv.get("cli_claude")),
    codex: parseBoolFlag(kv.get("cli_codex")),
    opencode: parseBoolFlag(kv.get("cli_opencode")),
    agy: parseBoolFlag(kv.get("cli_agy")),
    grok: parseBoolFlag(kv.get("cli_grok")),
  };

  const recommendedBackend = recommendBackendFromDoctor(herdr, tmux);
  const summary = summarizeDoctorReport(os, arch, herdr, tmux, clis, recommendedBackend);

  return {
    os,
    arch,
    shell,
    home,
    mosh: parseBoolFlag(kv.get("mosh_installed")),
    moshVersion: nonEmpty(kv.get("mosh_version")),
    herdr,
    tmux,
    tools,
    clis,
    recommendedBackend,
    summary,
  };
}
