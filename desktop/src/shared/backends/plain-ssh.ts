// Pure Plain SSH backend model and command builders (Mac + Linux VPS, zero
// multiplexer required).
//
// Exposes a single clean default workspace with direct interactive login-shell
// PTY sessions (spawn / close / rename), working directory discovery, and full
// compatibility with remote git Changes, localhost port forwarding, and Usage
// scanning. Mirrored 1:1 by Sources/HerdrKit/Backends/PlainSSHBackend.swift.

import type { SessionTopology, TabInfo, TopologyPaneInfo, WorkspaceInfo } from "../../main/herdr/wire";
import { portablePosixCommand, portableShellWord } from "./shell";

export const plainSshWorkspaceId = "ssh:ws:default";
export const plainSshDiscoveryBegin = "__ADARI_SSH_INFO_BEGIN__";
export const plainSshDiscoveryEnd = "__ADARI_SSH_INFO_END__";

export interface PlainSshSessionEntry {
  readonly id: string;
  readonly label: string;
  readonly cwd: string;
  readonly createdAtMs: number;
}

export interface PlainSshHostInfo {
  readonly home: string;
  readonly cwd: string;
  readonly shell: string;
  readonly os: string;
}

/**
 * Fast read-only POSIX probe discovering home directory, initial cwd, login
 * shell, and OS name on a plain SSH host. Zero single quotes, backslashes,
 * bangs or newlines.
 */
export function plainSshHomeDiscoveryCommand(): string {
  const script = [
    "echo " + plainSshDiscoveryBegin,
    'echo "home=${HOME:-}"',
    'echo "cwd=$(pwd 2>/dev/null || echo "${HOME:-/}")"',
    'echo "shell=${SHELL:-/bin/sh}"',
    'echo "os=$(uname -s 2>/dev/null || echo unknown)"',
    "echo " + plainSshDiscoveryEnd,
  ].join("; ");
  return portablePosixCommand(script);
}

/** Parses `plainSshHomeDiscoveryCommand` output into structured host info. */
export function parsePlainSshHomeDiscovery(raw: string): PlainSshHostInfo | null {
  const lines = raw.replace(/\r\n/g, "\n").replace(/\r/g, "\n").split("\n");
  const beginIndex = lines.findIndex((line) => line.trim() === plainSshDiscoveryBegin);
  const endIndex = lines.findIndex((line, index) => index > beginIndex && line.trim() === plainSshDiscoveryEnd);
  if (beginIndex < 0 || endIndex < 0) return null;

  const kv = new Map<string, string>();
  for (let i = beginIndex + 1; i < endIndex; i += 1) {
    const line = lines[i] ?? "";
    const eq = line.indexOf("=");
    if (eq <= 0) continue;
    kv.set(line.slice(0, eq).trim(), line.slice(eq + 1).trim());
  }

  const home = kv.get("home") ?? "";
  const cwd = kv.get("cwd") ?? (home !== "" ? home : "/");
  const shell = kv.get("shell") ?? "/bin/sh";
  const os = kv.get("os") ?? "unknown";
  return { home, cwd, shell, os };
}

/**
 * Interactive login-shell PTY command for a Plain SSH session entry.
 * When a concrete working directory is requested (non-empty and not "~"),
 * fails closed if `cd` fails so the shell never silently opens in `$HOME`.
 */
export function plainSshInteractiveShellCommand(cwd?: string | null): string {
  const trimmed = cwd?.trim() ?? "";
  const hasConcreteDir = trimmed !== "" && trimmed !== "~";
  const cdPart = hasConcreteDir
    ? "cd " +
      portableShellWord(trimmed) +
      ' || { echo "Adari: requested directory is missing or inaccessible" >&2; exit 1; }; '
    : "";
  const script =
    cdPart +
    'S="${SHELL:-/bin/sh}"; ' +
    'case "${S##*/}" in ' +
    'bash|zsh|ksh|fish|nu) exec "$S" -l ;; ' +
    '*) exec "$S" ;; ' +
    "esac";
  return portablePosixCommand(script);
}

/**
 * Pure in-memory session list for one Plain SSH host (spawn, close, rename,
 * cwd update, and projection into Adari's `SessionTopology`).
 */
export class PlainSshSessionStore {
  private readonly entries: PlainSshSessionEntry[] = [];
  private nextNumber = 1;
  private activeId: string | null = null;
  private workspaceLabel: string;
  private defaultCwd: string;

  constructor(workspaceLabel = "Shell", defaultCwd = "~") {
    this.workspaceLabel = workspaceLabel.trim() === "" ? "Shell" : workspaceLabel.trim();
    this.defaultCwd = defaultCwd;
  }

  setDefaultCwd(cwd: string): void {
    const trimmed = cwd.trim();
    if (trimmed === "") return;
    this.defaultCwd = trimmed;
    for (let i = 0; i < this.entries.length; i += 1) {
      const entry = this.entries[i]!;
      if (entry.cwd === "~" || entry.cwd === "") {
        this.entries[i] = { ...entry, cwd: trimmed };
      }
    }
  }

  renameWorkspace(label: string): void {
    const trimmed = label.trim();
    if (trimmed !== "") this.workspaceLabel = trimmed;
  }

  ensureDefaultSession(nowMs = Date.now()): PlainSshSessionEntry {
    if (this.entries.length > 0) return this.entries[0]!;
    return this.spawn(undefined, undefined, nowMs);
  }

  list(): readonly PlainSshSessionEntry[] {
    return this.entries;
  }

  get(paneId: string): PlainSshSessionEntry | null {
    return this.entries.find((entry) => entry.id === paneId) ?? null;
  }

  spawn(label?: string | null, cwd?: string | null, nowMs = Date.now()): PlainSshSessionEntry {
    const n = this.nextNumber;
    this.nextNumber += 1;
    const id = `ssh:pane:${n}`;
    const resolvedLabel = label !== undefined && label !== null && label.trim() !== "" ? label.trim() : `Shell ${n}`;
    const resolvedCwd = cwd !== undefined && cwd !== null && cwd.trim() !== "" ? cwd.trim() : this.defaultCwd;
    const entry: PlainSshSessionEntry = {
      id,
      label: resolvedLabel,
      cwd: resolvedCwd,
      createdAtMs: nowMs,
    };
    this.entries.push(entry);
    this.activeId = id;
    return entry;
  }

  rename(paneIdOrTabId: string, label: string): PlainSshSessionEntry | null {
    const targetId = paneIdOrTabId.startsWith("ssh:tab:") ? `ssh:pane:${paneIdOrTabId.slice("ssh:tab:".length)}` : paneIdOrTabId;
    const trimmed = label.trim();
    if (trimmed === "") return null;
    const idx = this.entries.findIndex((entry) => entry.id === targetId);
    if (idx < 0) return null;
    const updated: PlainSshSessionEntry = { ...this.entries[idx]!, label: trimmed };
    this.entries[idx] = updated;
    return updated;
  }

  setCwd(paneId: string, cwd: string): boolean {
    const trimmed = cwd.trim();
    if (trimmed === "") return false;
    const idx = this.entries.findIndex((entry) => entry.id === paneId);
    if (idx < 0) return false;
    this.entries[idx] = { ...this.entries[idx]!, cwd: trimmed };
    return true;
  }

  close(paneId: string): boolean {
    const idx = this.entries.findIndex((entry) => entry.id === paneId);
    if (idx < 0) return false;
    this.entries.splice(idx, 1);
    if (this.activeId === paneId) {
      this.activeId = this.entries[0]?.id ?? null;
    }
    return true;
  }

  toTopology(): SessionTopology {
    const entries = this.entries;
    const activePaneId = this.activeId ?? entries[0]?.id;
    const activeTabId = activePaneId === undefined ? "" : tabIdForPlainSshPane(activePaneId);

    const tabs: TabInfo[] = entries.map((entry, idx) => {
      const tabID = tabIdForPlainSshPane(entry.id);
      return {
        tabID,
        workspaceID: plainSshWorkspaceId,
        number: idx + 1,
        label: entry.label,
        focused: entry.id === activePaneId,
        paneCount: 1,
        agentStatus: "idle",
      };
    });

    const panes: TopologyPaneInfo[] = entries.map((entry) => ({
      paneID: entry.id,
      terminalID: entry.id,
      workspaceID: plainSshWorkspaceId,
      tabID: tabIdForPlainSshPane(entry.id),
      focused: entry.id === activePaneId,
      ...(entry.cwd === "" ? {} : { cwd: entry.cwd, foregroundCWD: entry.cwd }),
      label: entry.label,
      title: entry.label,
      terminalTitleStripped: entry.label,
      agentStatus: "idle",
      revision: 0,
    }));

    const workspace: WorkspaceInfo = {
      workspaceID: plainSshWorkspaceId,
      number: 1,
      label: this.workspaceLabel,
      focused: true,
      paneCount: panes.length,
      tabCount: tabs.length,
      activeTabID: activeTabId,
      agentStatus: "idle",
    };

    return {
      version: "ssh",
      protocolVersion: 0,
      focusedWorkspaceID: plainSshWorkspaceId,
      ...(activeTabId === "" ? {} : { focusedTabID: activeTabId }),
      ...(activePaneId === undefined ? {} : { focusedPaneID: activePaneId }),
      workspaces: [workspace],
      tabs,
      panes,
      agents: [],
    };
  }
}

export function tabIdForPlainSshPane(paneId: string): string {
  const suffix = paneId.startsWith("ssh:pane:") ? paneId.slice("ssh:pane:".length) : paneId;
  return `ssh:tab:${suffix}`;
}
