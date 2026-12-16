// Pure tmux backend protocol: discovery format, parser, agent/status inference,
// topology mapping, and shell-safe command builders for macOS and Linux VPS.
//
// Zero Node-only imports so both main and renderer/shared tests can consume it.
// Mirrored 1:1 by Swift's Sources/HerdrKit/Backends/TmuxBackend.swift.

import type { AgentInfo, SessionTopology, TabInfo, TopologyPaneInfo, WorkspaceInfo } from "../../main/herdr/wire";
import { portableBase64Decode, portablePosixCommand, portableShellWord, utf8ToBase64 } from "./shell";

export const tmuxNotInstalledSentinel = "__TMUX_NOT_INSTALLED__";
export const tmuxNoServerSentinel = "__TMUX_NO_SERVER__";

/**
 * Resolves `tmux` across macOS and Linux PATHs (including Homebrew and standard
 * Linux system locations) without requiring a login shell.
 */
export const tmuxPathResolution =
  'TMUX_BIN=$(command -v tmux 2>/dev/null || true); ' +
  'for P in /opt/homebrew/bin/tmux /usr/local/bin/tmux /usr/bin/tmux /bin/tmux; do ' +
  '[ -n "$TMUX_BIN" ] && break; [ -x "$P" ] && TMUX_BIN="$P"; done; ' +
  '[ -x "$TMUX_BIN" ] || { echo __TMUX_NOT_INSTALLED__ >&2; exit 127; }; ';

/**
 * Tab-delimited format string for `tmux list-panes -a -F ...` with `pane_title`
 * last so titles with arbitrary characters are preserved intact.
 */
export const tmuxListPanesFormatFields: readonly string[] = [
  "#{session_id}",
  "#{session_name}",
  "#{session_attached}",
  "#{window_id}",
  "#{window_index}",
  "#{window_name}",
  "#{window_active}",
  "#{pane_id}",
  "#{pane_index}",
  "#{pane_active}",
  "#{pane_dead}",
  "#{pane_width}",
  "#{pane_height}",
  "#{pane_current_command}",
  "#{pane_current_path}",
  "#{pane_title}",
] as const;

export const tmuxListPanesFormat = tmuxListPanesFormatFields.join("\t");

export type TmuxSplitDirection = "right" | "down";

export interface TmuxPaneRecord {
  readonly sessionId: string;
  readonly sessionName: string;
  readonly sessionAttached: boolean;
  readonly windowId: string;
  readonly windowIndex: number;
  readonly windowName: string;
  readonly windowActive: boolean;
  readonly paneId: string;
  readonly paneIndex: number;
  readonly paneActive: boolean;
  readonly paneDead: boolean;
  readonly width: number;
  readonly height: number;
  readonly currentCommand: string;
  readonly currentPath: string;
  readonly title: string;
}

export type TmuxDetectedAgentKind = "claude" | "codex" | "opencode" | "agy" | "grok";

export type TmuxInferredStatus = "idle" | "working" | "blocked" | "exited";

export interface TmuxPaneInference {
  readonly agent?: TmuxDetectedAgentKind;
  readonly status: TmuxInferredStatus;
}

const tmuxPaneIdPattern = /^%[0-9]+$/;
const tmuxWindowIdPattern = /^@[0-9]+$/;
const tmuxSessionIdPattern = /^\$[0-9]+$/;

export function isValidTmuxPaneId(paneId: string): boolean {
  return tmuxPaneIdPattern.test(paneId);
}

export function isValidTmuxWindowId(windowId: string): boolean {
  return tmuxWindowIdPattern.test(windowId);
}

export function isValidTmuxSessionId(sessionId: string): boolean {
  return tmuxSessionIdPattern.test(sessionId);
}

/** Strips workspace prefix `tmux:ws:` when mapping back to a tmux session id/name. */
export function tmuxSessionTargetFromWorkspaceId(workspaceId: string): string {
  return workspaceId.startsWith("tmux:ws:") ? workspaceId.slice("tmux:ws:".length) : workspaceId;
}

/** Strips tab prefix `tmux:tab:` when mapping back to a tmux window id. */
export function tmuxWindowTargetFromTabId(tabId: string): string {
  return tabId.startsWith("tmux:tab:") ? tabId.slice("tmux:tab:".length) : tabId;
}

function assertValidPaneId(paneId: string): string {
  if (!isValidTmuxPaneId(paneId)) {
    throw new Error(`Invalid tmux pane id: ${paneId}`);
  }
  return paneId;
}

function hasControlChar(value: string): boolean {
  for (let i = 0; i < value.length; i += 1) {
    const code = value.charCodeAt(i);
    if (code <= 0x1f || code === 0x7f) return true;
  }
  return false;
}

function assertSafeTarget(target: string, label: string): string {
  const trimmed = target.trim();
  if (trimmed === "" || trimmed.length > 128 || hasControlChar(trimmed)) {
    throw new Error(`Invalid tmux ${label}`);
  }
  if (trimmed.startsWith("$") && !/^\$[0-9]+$/.test(trimmed)) {
    throw new Error(`Invalid tmux ${label}`);
  }
  if (trimmed.startsWith("@") && !/^@[0-9]+$/.test(trimmed)) {
    throw new Error(`Invalid tmux ${label}`);
  }
  return trimmed;
}

function assertSafeName(name: string, label: string): string {
  const trimmed = name.trim();
  if (trimmed === "" || trimmed.length > 128 || hasControlChar(trimmed)) {
    throw new Error(`Invalid tmux ${label}`);
  }
  return trimmed;
}

/**
 * Read-only discovery command returning all tmux panes across all sessions.
 * When tmux is installed but no server is running yet, emits the no-server
 * sentinel and exits 0 so Adari treats it as an empty ready tmux host rather
 * than offline.
 */
export function tmuxListPanesCommand(): string {
  const script =
    tmuxPathResolution +
    'OUT=$("$TMUX_BIN" list-panes -a -F "' +
    tmuxListPanesFormat +
    '" 2>&1); CODE=$?; ' +
    'if [ "$CODE" -eq 0 ]; then printf "%s" "$OUT"; exit 0; fi; ' +
    'case "$OUT" in *"no server running"*|*"No such file or directory"*|*"failed to connect to server"*) echo ' +
    tmuxNoServerSentinel +
    "; exit 0 ;; esac; " +
    'echo "$OUT" >&2; exit "$CODE"';
  return portablePosixCommand(script);
}

/**
 * Parses `tmux list-panes -a -F ...` stdout (accepting either ASCII unit
 * separator `\x1f` or `\t` tab delimiters). Ignores blank lines and the
 * no-server sentinel.
 */
export function parseTmuxListPanes(output: string): TmuxPaneRecord[] {
  const lines = output.replace(/\r\n/g, "\n").replace(/\r/g, "\n").split("\n");
  const records: TmuxPaneRecord[] = [];
  for (const rawLine of lines) {
    if (rawLine === "" || rawLine.trim() === tmuxNoServerSentinel) continue;
    const sep = rawLine.includes("\x1f") ? "\x1f" : "\t";
    const parts = rawLine.split(sep);
    if (parts.length < 15) continue;

    const sessionId = (parts[0] ?? "").trim();
    const sessionName = (parts[1] ?? "").trim();
    const sessionAttachedRaw = (parts[2] ?? "0").trim();
    const windowId = (parts[3] ?? "").trim();
    const windowIndex = Number.parseInt((parts[4] ?? "0").trim(), 10);
    const windowName = (parts[5] ?? "").trim();
    const windowActiveRaw = (parts[6] ?? "0").trim();
    const paneId = (parts[7] ?? "").trim();
    const paneIndex = Number.parseInt((parts[8] ?? "0").trim(), 10);
    const paneActiveRaw = (parts[9] ?? "0").trim();
    const paneDeadRaw = (parts[10] ?? "0").trim();
    const width = Number.parseInt((parts[11] ?? "80").trim(), 10);
    const height = Number.parseInt((parts[12] ?? "24").trim(), 10);
    const currentCommand = (parts[13] ?? "").trim();
    const currentPath = (parts[14] ?? "").trim();
    const title = parts.slice(15).join(sep).trim();

    if (sessionId === "" || windowId === "" || !isValidTmuxPaneId(paneId)) continue;

    records.push({
      sessionId,
      sessionName: sessionName === "" ? sessionId : sessionName,
      sessionAttached: sessionAttachedRaw !== "0" && sessionAttachedRaw !== "",
      windowId,
      windowIndex: Number.isFinite(windowIndex) ? windowIndex : 0,
      windowName: windowName === "" ? windowId : windowName,
      windowActive: windowActiveRaw === "1",
      paneId,
      paneIndex: Number.isFinite(paneIndex) ? paneIndex : 0,
      paneActive: paneActiveRaw === "1",
      paneDead: paneDeadRaw === "1",
      width: Number.isFinite(width) && width > 0 ? width : 80,
      height: Number.isFinite(height) && height > 0 ? height : 24,
      currentCommand,
      currentPath,
      title,
    });
  }
  return records;
}

const plainShellCommands: ReadonlySet<string> = new Set([
  "sh",
  "bash",
  "zsh",
  "fish",
  "nu",
  "nushell",
  "dash",
  "ash",
  "csh",
  "tcsh",
  "ksh",
  "mksh",
  "login",
  "-sh",
  "-bash",
  "-zsh",
  "-fish",
]);

function normalizeCommandBasename(cmd: string): string {
  const trimmed = cmd.trim();
  const slash = trimmed.lastIndexOf("/");
  const base = slash >= 0 ? trimmed.slice(slash + 1) : trimmed;
  return base.toLowerCase();
}

/** Strips ANSI CSI/OSC escape sequences for clean status and agent heuristics. */
export function stripAnsiSequences(text: string): string {
  let out = "";
  for (let i = 0; i < text.length; i += 1) {
    const code = text.charCodeAt(i);
    if (code !== 0x1b) {
      out += text[i]!;
      continue;
    }
    const next = text[i + 1];
    if (next === "[") {
      i += 2;
      while (i < text.length) {
        const c = text.charCodeAt(i);
        if (c >= 0x40 && c <= 0x7e) break;
        i += 1;
      }
    } else if (next === "]") {
      i += 2;
      while (i < text.length) {
        const c = text.charCodeAt(i);
        if (c === 0x07) break;
        if (c === 0x1b && text[i + 1] === "\\") {
          i += 1;
          break;
        }
        i += 1;
      }
    }
  }
  return out;
}

/**
 * Infers which AI coding CLI (if any) is running in a tmux pane from
 * `pane_current_command`, `pane_title`, and optional captured screen tail.
 */
export function inferTmuxAgent(
  currentCommand: string,
  title: string,
  screenTail?: string,
): TmuxDetectedAgentKind | undefined {
  const base = normalizeCommandBasename(currentCommand);
  const titleLower = title.toLowerCase();

  if (base === "claude" || base === "cl" || base.startsWith("claude-")) return "claude";
  if (base === "codex" || base.startsWith("codex-")) return "codex";
  if (base === "opencode" || base.startsWith("opencode-")) return "opencode";
  if (base === "agy" || base === "antigravity" || base.startsWith("antigravity-")) return "agy";
  if (base === "grok" || base.startsWith("grok-")) return "grok";

  if (plainShellCommands.has(base)) return undefined;

  // Many CLIs run under `node`, `bun`, `deno`, `python`, or version-numbered binaries (e.g. `2.1.322`).
  if (titleLower.includes("claude code") || titleLower.includes("claude")) return "claude";
  if (titleLower.includes("codex")) return "codex";
  if (titleLower.includes("opencode")) return "opencode";
  if (titleLower.includes("antigravity")) return "agy";
  if (titleLower.includes("grok")) return "grok";

  if (screenTail !== undefined && screenTail.trim() !== "") {
    const clean = stripAnsiSequences(screenTail);
    if (/\bClaude Code\b|bypass permissions|Shift\+Tab to cycle/i.test(clean)) return "claude";
    if (/\bOpenAI Codex\b|\bcodex\b.*(?:Esc to interrupt|context left|reasoning)/i.test(clean)) return "codex";
    if (/\bopencode\b/i.test(clean)) return "opencode";
    if (/\bAntigravity\b|\bagy\b/i.test(clean)) return "agy";
    if (/\bGrok\b.*(?:Build|xAI|SuperGrok)/i.test(clean)) return "grok";
  }

  return undefined;
}

/**
 * Infers live agent status from tmux pane dead state and captured screen tail.
 */
export function inferTmuxAgentStatus(paneDead: boolean, screenTail?: string): TmuxInferredStatus {
  if (paneDead) return "exited";
  if (screenTail === undefined || screenTail.trim() === "") return "idle";

  const clean = stripAnsiSequences(screenTail);
  const tailLines = clean
    .split(/\r?\n/)
    .map((line) => line.trim())
    .filter((line) => line !== "")
    .slice(-18);
  const tail = tailLines.join("\n");

  if (
    /(?:Do you want to|Allow once|Allow for this session|Approve this|Press Enter to confirm|Waiting for confirmation|\[Y\/n\]|\[y\/N\]|Yes, allow|No, and tell)/i.test(
      tail,
    )
  ) {
    return "blocked";
  }

  if (
    /(?:Esc to interrupt|esc to cancel|ctrl\+c to interrupt|Thinking\.\.\.|Working\.\.\.|Running\.\.\.|[⠋⠙⠹⠸⠼⠴⠦⠧⠇⠏])/i.test(
      tail,
    )
  ) {
    return "working";
  }

  return "idle";
}

/** Infers both agent kind and status for a tmux pane record. */
export function inferTmuxPane(pane: TmuxPaneRecord, screenTail?: string): TmuxPaneInference {
  const agent = inferTmuxAgent(pane.currentCommand, pane.title, screenTail);
  const status = inferTmuxAgentStatus(pane.paneDead, screenTail);
  return { ...(agent === undefined ? {} : { agent }), status };
}

/** Whether a pane's `pane_current_command` warrants capturing its tail for agent/status inference. */
export function shouldCaptureTmuxPane(pane: TmuxPaneRecord): boolean {
  if (pane.paneDead) return false;
  const base = normalizeCommandBasename(pane.currentCommand);
  if (plainShellCommands.has(base)) return false;
  return base !== "";
}

function combinedStatus(statuses: readonly string[]): string {
  if (statuses.includes("blocked")) return "blocked";
  if (statuses.includes("working")) return "working";
  if (statuses.includes("idle")) return "idle";
  if (statuses.includes("exited")) return "exited";
  return "idle";
}

/**
 * Maps discovered tmux panes (sessions -> workspaces, windows -> tabs, panes -> panes)
 * into Adari's standard `SessionTopology`.
 */
export function tmuxPanesToTopology(
  panes: readonly TmuxPaneRecord[],
  screens: ReadonlyMap<string, string> = new Map(),
): SessionTopology {
  const workspaceMap = new Map<string, { record: TmuxPaneRecord; tabs: Map<string, TmuxPaneRecord[]>; panes: TmuxPaneRecord[] }>();

  for (const pane of panes) {
    let ws = workspaceMap.get(pane.sessionId);
    if (ws === undefined) {
      ws = { record: pane, tabs: new Map(), panes: [] };
      workspaceMap.set(pane.sessionId, ws);
    }
    ws.panes.push(pane);
    let tabPanes = ws.tabs.get(pane.windowId);
    if (tabPanes === undefined) {
      tabPanes = [];
      ws.tabs.set(pane.windowId, tabPanes);
    }
    tabPanes.push(pane);
  }

  const workspaces: WorkspaceInfo[] = [];
  const tabs: TabInfo[] = [];
  const topologyPanes: TopologyPaneInfo[] = [];
  const agents: AgentInfo[] = [];

  let focusedWorkspaceID: string | undefined;
  let focusedTabID: string | undefined;
  let focusedPaneID: string | undefined;

  let wsNumber = 0;
  for (const [sessionId, ws] of workspaceMap) {
    wsNumber += 1;
    const workspaceID = `tmux:ws:${sessionId}`;
    const wsFocused = ws.record.sessionAttached || (focusedWorkspaceID === undefined && wsNumber === 1);
    if (wsFocused && focusedWorkspaceID === undefined) focusedWorkspaceID = workspaceID;

    let activeTabID = "";
    const wsStatuses: string[] = [];

    for (const [windowId, windowPanes] of ws.tabs) {
      const first = windowPanes[0]!;
      const tabID = `tmux:tab:${windowId}`;
      const tabFocused = first.windowActive;
      if (tabFocused || activeTabID === "") activeTabID = tabID;
      if (wsFocused && tabFocused) focusedTabID = tabID;

      const tabStatuses: string[] = [];

      for (const pane of windowPanes) {
        const screen = screens.get(pane.paneId);
        const inferred = inferTmuxPane(pane, screen);
        const paneFocused = wsFocused && tabFocused && pane.paneActive;
        if (paneFocused) focusedPaneID = pane.paneId;

        tabStatuses.push(inferred.status);
        wsStatuses.push(inferred.status);

        const displayTitle = pane.title !== "" ? pane.title : pane.windowName;
        const paneInfo: TopologyPaneInfo = {
          paneID: pane.paneId,
          terminalID: pane.paneId,
          workspaceID,
          tabID,
          focused: paneFocused,
          ...(pane.currentPath === "" ? {} : { cwd: pane.currentPath, foregroundCWD: pane.currentPath }),
          label: pane.windowName,
          ...(inferred.agent === undefined ? {} : { agent: inferred.agent, displayAgent: inferred.agent }),
          title: displayTitle,
          terminalTitleStripped: displayTitle,
          agentStatus: inferred.status,
          revision: 0,
        };
        topologyPanes.push(paneInfo);

        if (inferred.agent !== undefined) {
          agents.push({
            agent: inferred.agent,
            agentStatus: inferred.status,
            inputPending: inferred.status === "blocked",
            name: pane.windowName !== "" ? pane.windowName : inferred.agent,
            paneID: pane.paneId,
            tabID,
            workspaceID,
            terminalID: pane.paneId,
            terminalTitleStripped: displayTitle,
            ...(pane.currentPath === "" ? {} : { cwd: pane.currentPath }),
            focused: paneFocused,
            interactiveReady: !pane.paneDead,
          });
        }
      }

      tabs.push({
        tabID,
        workspaceID,
        number: first.windowIndex,
        label: first.windowName,
        focused: tabFocused,
        paneCount: windowPanes.length,
        agentStatus: combinedStatus(tabStatuses),
      });
    }

    workspaces.push({
      workspaceID,
      number: wsNumber,
      label: ws.record.sessionName,
      focused: wsFocused,
      paneCount: ws.panes.length,
      tabCount: ws.tabs.size,
      activeTabID,
      agentStatus: combinedStatus(wsStatuses),
    });
  }

  return {
    version: "tmux",
    protocolVersion: 0,
    ...(focusedWorkspaceID === undefined ? {} : { focusedWorkspaceID }),
    ...(focusedTabID === undefined ? {} : { focusedTabID }),
    ...(focusedPaneID === undefined ? {} : { focusedPaneID }),
    workspaces,
    tabs,
    panes: topologyPanes,
    agents,
  };
}

/** Captures the last `lines` lines of a tmux pane (`capture-pane -p -S -N`). */
export function tmuxCapturePaneCommand(paneId: string, lines = 80, styled = false): string {
  const id = assertValidPaneId(paneId);
  const clamped = Math.max(1, Math.min(2000, Math.floor(lines)));
  const flags = styled ? "-p -e -J" : "-p -J";
  return portablePosixCommand(
    tmuxPathResolution + 'exec "$TMUX_BIN" capture-pane ' + flags + " -t " + id + " -S -" + String(clamped),
  );
}

/** Normalizes an Adari / Herdr key name to a safe allowlisted tmux key token. */
export function normalizeTmuxKey(key: string): string | null {
  const trimmed = key.trim();
  const lower = trimmed.toLowerCase();
  switch (lower) {
    case "enter":
    case "return":
      return "Enter";
    case "esc":
    case "escape":
      return "Escape";
    case "tab":
      return "Tab";
    case "btab":
    case "shift+tab":
    case "shift-tab":
      return "BTab";
    case "up":
      return "Up";
    case "down":
      return "Down";
    case "left":
      return "Left";
    case "right":
      return "Right";
    case "bspace":
    case "backspace":
      return "BSpace";
    case "space":
      return "Space";
    case "dc":
    case "delete":
      return "DC";
    case "home":
      return "Home";
    case "end":
      return "End";
    case "ppage":
    case "pageup":
      return "PPage";
    case "npage":
    case "pagedown":
      return "NPage";
    case "c-c":
    case "ctrl+c":
    case "ctrl-c":
      return "C-c";
    case "c-d":
    case "ctrl+d":
    case "ctrl-d":
      return "C-d";
    case "c-u":
    case "ctrl+u":
    case "ctrl-u":
      return "C-u";
    case "c-l":
    case "ctrl+l":
    case "ctrl-l":
      return "C-l";
    case "c-z":
    case "ctrl+z":
    case "ctrl-z":
      return "C-z";
    case "c-a":
    case "ctrl+a":
    case "ctrl-a":
      return "C-a";
    case "c-e":
    case "ctrl+e":
    case "ctrl-e":
      return "C-e";
    default:
      if (/^C-[a-z]$/.test(trimmed)) return trimmed;
      if (/^M-[a-z0-9]$/.test(trimmed)) return trimmed;
      if (/^F(?:[1-9]|1[0-2])$/.test(trimmed)) return trimmed;
      if (/^[0-9A-Za-z]$/.test(trimmed)) return trimmed;
      return null;
  }
}

export interface TmuxPaneBinding {
  readonly sessionId?: string;
  readonly windowId?: string;
}

/**
 * Verifies that `paneId` currently exists and belongs to the expected tmux
 * session/window before any write or attach proceeds. Fails closed with exit 1
 * on vanished or mismatched targets without writing any bytes.
 */
function tmuxVerifyPaneTargetScript(paneId: string, binding?: TmuxPaneBinding): string {
  const id = assertValidPaneId(paneId);
  const rawSession = binding?.sessionId !== undefined && binding.sessionId.trim() !== ""
    ? assertSafeTarget(tmuxSessionTargetFromWorkspaceId(binding.sessionId), "session target")
    : null;
  const rawWindow = binding?.windowId !== undefined && binding.windowId.trim() !== ""
    ? assertSafeTarget(tmuxWindowTargetFromTabId(binding.windowId), "window target")
    : null;

  const query =
    'ADARI_CUR=$("$TMUX_BIN" display-message -p -t ' +
    id +
    ' "#{session_id}|#{window_id}|#{pane_id}" 2>/dev/null) || { echo "Adari: tmux pane ' +
    id +
    ' not found" >&2; exit 1; }; ';

  if (rawSession !== null && rawWindow !== null) {
    return (
      query +
      "ADARI_EXP=" +
      portableShellWord(`${rawSession}|${rawWindow}|${id}`) +
      '; [ "$ADARI_CUR" = "$ADARI_EXP" ] || { echo "Adari: tmux pane target mismatch" >&2; exit 1; }; '
    );
  }
  if (rawSession !== null) {
    return (
      query +
      "ADARI_S=" +
      portableShellWord(rawSession) +
      '; case "$ADARI_CUR" in "${ADARI_S}|"*"|' +
      id +
      '") ;; *) echo "Adari: tmux pane target mismatch" >&2; exit 1 ;; esac; '
    );
  }
  return (
    query +
    'case "$ADARI_CUR" in *"|' +
    id +
    '") ;; *) echo "Adari: tmux pane ' +
    id +
    ' not found" >&2; exit 1 ;; esac; '
  );
}

/**
 * Byte-preserving literal text delivery + allowlisted control keys for a tmux
 * pane. Verifies target pane identity first (failing closed on stale targets),
 * pipes base64-decoded payload directly into `tmux load-buffer -b ... -` and
 * `tmux paste-buffer -d -r -p` so trailing newlines and semicolons are never
 * stripped or parsed as tmux command separators, then sends any control keys.
 */
export function tmuxSendKeysCommand(
  paneId: string,
  text: string,
  keys: readonly string[],
  binding?: TmuxPaneBinding,
): string {
  const id = assertValidPaneId(paneId);
  const normalizedKeys: string[] = [];
  for (const key of keys) {
    const mapped = normalizeTmuxKey(key);
    if (mapped === null) {
      throw new Error(`Unsupported tmux key: ${key}`);
    }
    normalizedKeys.push(mapped);
  }
  if (text === "" && normalizedKeys.length === 0) {
    return portablePosixCommand(tmuxPathResolution + tmuxVerifyPaneTargetScript(id, binding) + "exit 0");
  }
  const steps: string[] = [];
  if (text !== "") {
    const encoded = utf8ToBase64(text);
    steps.push(
      'ADARI_BUF="adari_$$" && printf %s ' +
        encoded +
        " | " +
        portableBase64Decode +
        ' | "$TMUX_BIN" load-buffer -b "$ADARI_BUF" - && ("$TMUX_BIN" paste-buffer -d -r -p -b "$ADARI_BUF" -t ' +
        id +
        ' || { "$TMUX_BIN" delete-buffer -b "$ADARI_BUF" 2>/dev/null || true; exit 1; })',
    );
  }
  if (normalizedKeys.length > 0) {
    steps.push('"$TMUX_BIN" send-keys -t ' + id + " " + normalizedKeys.join(" "));
  }
  return portablePosixCommand(tmuxPathResolution + tmuxVerifyPaneTargetScript(id, binding) + steps.join(" && "));
}

/** Creates a new detached tmux session and prints its pane record line. */
export function tmuxNewSessionCommand(name: string, cwd?: string | null): string {
  const safeName = assertSafeName(name, "session name");
  const cwdPart = cwd !== undefined && cwd !== null && cwd.trim() !== "" ? " -c " + portableShellWord(cwd.trim()) : "";
  return portablePosixCommand(
    tmuxPathResolution +
      'exec "$TMUX_BIN" new-session -d -P -F "' +
      tmuxListPanesFormat +
      '" -s ' +
      portableShellWord(safeName) +
      cwdPart,
  );
}

/** Creates a new detached tmux window in `sessionTarget` and prints its pane record line. */
export function tmuxNewWindowCommand(sessionTarget: string, name?: string | null, cwd?: string | null): string {
  const target = assertSafeTarget(tmuxSessionTargetFromWorkspaceId(sessionTarget), "session target");
  const namePart = name !== undefined && name !== null && name.trim() !== "" ? " -n " + portableShellWord(assertSafeName(name, "window name")) : "";
  const cwdPart = cwd !== undefined && cwd !== null && cwd.trim() !== "" ? " -c " + portableShellWord(cwd.trim()) : "";
  return portablePosixCommand(
    tmuxPathResolution +
      'exec "$TMUX_BIN" new-window -d -P -F "' +
      tmuxListPanesFormat +
      '" -t ' +
      portableShellWord(target) +
      namePart +
      cwdPart,
  );
}

/** Splits a tmux pane right (`-h`) or down (`-v`) and prints the new pane record line. */
export function tmuxSplitPaneCommand(paneId: string, direction: TmuxSplitDirection, cwd?: string | null): string {
  const id = assertValidPaneId(paneId);
  const splitFlag = direction === "right" ? "-h" : "-v";
  const cwdPart = cwd !== undefined && cwd !== null && cwd.trim() !== "" ? " -c " + portableShellWord(cwd.trim()) : "";
  return portablePosixCommand(
    tmuxPathResolution +
      'exec "$TMUX_BIN" split-window -d -P -F "' +
      tmuxListPanesFormat +
      '" ' +
      splitFlag +
      " -t " +
      id +
      cwdPart,
  );
}

/** Renames a tmux session (`rename-session`). */
export function tmuxRenameSessionCommand(sessionTarget: string, newName: string): string {
  const target = assertSafeTarget(tmuxSessionTargetFromWorkspaceId(sessionTarget), "session target");
  const safeName = assertSafeName(newName, "session name");
  return portablePosixCommand(
    tmuxPathResolution + 'exec "$TMUX_BIN" rename-session -t ' + portableShellWord(target) + " -- " + portableShellWord(safeName),
  );
}

/** Renames a tmux window (`rename-window`). */
export function tmuxRenameWindowCommand(windowTarget: string, newName: string): string {
  const target = assertSafeTarget(tmuxWindowTargetFromTabId(windowTarget), "window target");
  const safeName = assertSafeName(newName, "window name");
  return portablePosixCommand(
    tmuxPathResolution + 'exec "$TMUX_BIN" rename-window -t ' + portableShellWord(target) + " -- " + portableShellWord(safeName),
  );
}

/** Kills a tmux pane (`kill-pane`). */
export function tmuxKillPaneCommand(paneId: string): string {
  const id = assertValidPaneId(paneId);
  return portablePosixCommand(tmuxPathResolution + 'exec "$TMUX_BIN" kill-pane -t ' + id);
}

/** Toggles zoom on a tmux pane (`resize-pane -Z`). */
export function tmuxZoomPaneCommand(paneId: string): string {
  const id = assertValidPaneId(paneId);
  return portablePosixCommand(tmuxPathResolution + 'exec "$TMUX_BIN" resize-pane -Z -t ' + id);
}

export interface TmuxAttachTarget {
  readonly sessionId: string;
  readonly windowId?: string;
  readonly paneId: string;
}

/**
 * Compact, fail-closed interactive PTY attach command for a tmux pane:
 * 1. Verifies that `paneId` currently exists and belongs to `sessionId` (and `windowId` when given).
 * 2. Creates a grouped session (`new-session -d -t <session> -s "$G"`) without setting
 *    `destroy-unattached on` ahead of attach (tmux 3.8 immediately reaps a detached session
 *    marked `destroy-unattached on`), selects the exact target window and pane, and chains
 *    `attach-session -t "$G" ";" set-option -t "$G" destroy-unattached on` so the grouped
 *    session is destroyed automatically upon detach.
 * 3. Fails closed with exit 1 on vanished/mismatched panes or failed grouped attach (no unsafe
 *    ungrouped fallback). Stays strictly under 800 bytes and single-quote POSIX safe.
 */
export function tmuxAttachCommand(target: TmuxAttachTarget): string {
  const session = assertSafeTarget(tmuxSessionTargetFromWorkspaceId(target.sessionId), "session target");
  const pane = assertValidPaneId(target.paneId);
  const windowTarget =
    target.windowId !== undefined && target.windowId !== ""
      ? assertSafeTarget(tmuxWindowTargetFromTabId(target.windowId), "window target")
      : undefined;
  const sessionWord = portableShellWord(session);
  const verifyTail =
    windowTarget !== undefined
      ? "E=" + portableShellWord(`${session}|${windowTarget}|${pane}`) + ';[ "$C" = "$E" ]||exit 1;'
      : "S=" + portableShellWord(session) + ';case "$C" in "${S}|"*"|' + pane + '") ;; *) exit 1 ;; esac;';
  const script =
    'T=$(command -v tmux 2>/dev/null||true);for P in /opt/homebrew/bin/tmux /usr/local/bin/tmux /usr/bin/tmux /bin/tmux;do [ -n "$T" ]&&break;[ -x "$P" ]&&T="$P";done;[ -x "$T" ]||{ echo ' +
    tmuxNotInstalledSentinel +
    ' >&2;exit 127;};' +
    'C=$("$T" display-message -p -t ' +
    pane +
    ' "#{session_id}|#{window_id}|#{pane_id}" 2>/dev/null)||exit 1;' +
    verifyTail +
    'W=${C#*|};W=${W%|*};G="adari_att_$$";' +
    '"$T" new-session -d -t ' +
    sessionWord +
    ' -s "$G"||exit 1;' +
    '("$T" select-window -t "$G:$W"&&"$T" select-pane -t ' +
    pane +
    ')|| { "$T" kill-session -t "$G" 2>/dev/null||true;exit 1;};' +
    'exec "$T" attach-session -t "$G" ";" set-option -t "$G" destroy-unattached on';
  return portablePosixCommand(script);
}
