// Global Cmd+K quick-jump and command palette across all connected hosts.
//
// Keyboard-first: Up/Down moves selection, Enter jumps to a pane or runs a quick action,
// Cmd+P (Ctrl+P elsewhere) pins/unpins the highlighted pane, Esc closes cleanly via useEscapeOwner.

import { useEffect, useMemo, useRef, useState } from "react";

import type { HostView, ListeningPort } from "../../shared/ipc-contract";
import { openLink } from "../open-link";
import { settingsSearchCatalog, type SettingsSection } from "../../shared/settings";
import {
  quickJumpBucket,
  rankQuickJumpCandidates,
  scoreFields,
  type QuickJumpCandidate,
} from "../../shared/sidebar-prefs";
import { CloseIcon, SearchIcon, StarIcon } from "../icons";
import { AgentGlyph, agentName } from "./agent-kind";
import { useEscapeOwner } from "./escape-owners";
import { Glyph, waitingAction } from "./Sidebar";

export interface CommandPaletteAction {
  readonly id: string;
  readonly label: string;
  readonly subtitle?: string;
  readonly shortcut?: string;
  readonly keywords?: readonly string[];
  readonly active?: boolean;
  readonly portUrl?: string;
  readonly category?: "action" | "setting";
  onRun(): void;
}

export interface PaletteBuildOptions {
  /** Ordered up to 12 most recent pane pinKeys (`hostId::paneId`), newest first. */
  readonly recentPaneKeys?: readonly string[];
  /** Optional handler to include built-in Settings search items opening directly to their section. */
  readonly onOpenSettingsSection?: (section: SettingsSection) => void;
}

export type PaletteEntry =
  | {
      readonly kind: "pane";
      readonly id: string;
      readonly section: string;
      readonly candidate: QuickJumpCandidate;
      readonly score: number;
    }
  | {
      readonly kind: "action";
      readonly id: string;
      readonly section: string;
      readonly action: CommandPaletteAction;
      readonly score: number;
    };

export interface CommandPaletteProps {
  readonly hosts?: readonly HostView[];
  readonly initialQuery?: string;
  onFanout?(): void;
  readonly candidates: readonly QuickJumpCandidate[];
  readonly actions: readonly CommandPaletteAction[];
  readonly selectedKey: string | null;
  readonly mac: boolean;
  readonly recentPaneKeys?: readonly string[];
  onOpenSettingsSection?(section: SettingsSection): void;
  onJump(hostId: string, paneId: string): void;
  onTogglePin(hostId: string, paneId: string): void;
  onClose(): void;
}

function emptySectionLabel(candidate: QuickJumpCandidate): string {
  if (candidate.pinned) return "Pinned";
  switch (quickJumpBucket(candidate)) {
    case 0:
      return "Needs you";
    case 1:
      return "Working";
    case 2:
      return "Done";
    case 3:
      return "Idle";
    default:
      return "Shells";
  }
}

function paneSubtitle(candidate: QuickJumpCandidate): string {
  const parts: string[] = [];
  if (candidate.workspaceName !== "") parts.push(candidate.workspaceName);
  if (
    candidate.folderBasename !== "" &&
    candidate.folderBasename.toLowerCase() !== candidate.workspaceName.toLowerCase()
  ) {
    parts.push(candidate.folderBasename);
  }
  if (
    candidate.tabLabel !== "" &&
    candidate.tabLabel.toLowerCase() !== candidate.title.toLowerCase() &&
    candidate.tabLabel.toLowerCase() !== candidate.workspaceName.toLowerCase()
  ) {
    parts.push(candidate.tabLabel);
  }
  return parts.join(" · ");
}

function buildSettingsActions(onOpenSettingsSection?: (section: SettingsSection) => void): CommandPaletteAction[] {
  if (onOpenSettingsSection === undefined) return [];
  return settingsSearchCatalog.map((item) => ({
    id: item.id,
    label: item.label,
    subtitle: item.subtitle,
    keywords: item.keywords,
    category: "setting",
    onRun: () => onOpenSettingsSection(item.section),
  }));
}

function scoreAction(action: CommandPaletteAction, needle: string): number | null {
  const fields = [
    { text: action.label, weight: 1.3 },
    { text: action.subtitle ?? "", weight: 0.9 },
    ...(action.keywords ?? []).map((keyword) => ({ text: keyword, weight: 1.0 })),
  ];
  return scoreFields(needle, fields);
}

/**
 * Pure item builder for CommandPalette:
 * - `>` prefix mode lists only commands & settings (fuzzy filtered by text after `>`).
 * - Empty query ranks up to 12 most recent panes first (when `recentPaneKeys` provided),
 *   followed by remaining panes and quick actions.
 * - Non-empty fuzzy query matches panes, actions, and Settings search items.
 */
export function buildPaletteEntries(
  candidates: readonly QuickJumpCandidate[],
  actions: readonly CommandPaletteAction[],
  query: string,
  options?: PaletteBuildOptions,
): PaletteEntry[] {
  const trimmed = query.trim();
  const settingsActions = buildSettingsActions(options?.onOpenSettingsSection);

  // `>` action prefix mode: show commands and settings only (no panes).
  if (trimmed.startsWith(">")) {
    const actionQuery = trimmed.slice(1).trim();
    const allCommands = [...actions, ...settingsActions];
    if (actionQuery === "") {
      return allCommands.map((action) => ({
        kind: "action",
        id: `action:${action.id}`,
        section: action.category === "setting" ? "Settings" : "Commands",
        action,
        score: 0,
      }));
    }
    const matched: { readonly action: CommandPaletteAction; readonly score: number }[] = [];
    for (const action of allCommands) {
      const score = scoreAction(action, actionQuery);
      if (score !== null) matched.push({ action, score });
    }
    matched.sort((a, b) => b.score - a.score || a.action.label.localeCompare(b.action.label));
    return matched.map(({ action, score }) => ({
      kind: "action",
      id: `action:${action.id}`,
      section: action.category === "setting" ? "Settings" : "Commands",
      action,
      score,
    }));
  }

  const rankedPanes = rankQuickJumpCandidates(candidates, trimmed);

  if (trimmed === "") {
    const recentOrder = (options?.recentPaneKeys ?? []).slice(0, 12);
    const byPinKey = new Map<string, QuickJumpCandidate>();
    for (const { candidate } of rankedPanes) byPinKey.set(candidate.pinKey, candidate);

    const recentSeen = new Set<string>();
    const recentEntries: PaletteEntry[] = [];
    for (const pk of recentOrder) {
      if (recentSeen.has(pk)) continue;
      const candidate = byPinKey.get(pk);
      if (candidate === undefined) continue;
      recentSeen.add(pk);
      recentEntries.push({
        kind: "pane",
        id: `pane:${candidate.pinKey}`,
        section: "Recent",
        candidate,
        score: 0,
      });
    }

    const otherPaneEntries: PaletteEntry[] = rankedPanes
      .filter(({ candidate }) => !recentSeen.has(candidate.pinKey))
      .map(({ candidate, score }) => ({
        kind: "pane",
        id: `pane:${candidate.pinKey}`,
        section: emptySectionLabel(candidate),
        candidate,
        score,
      }));

    const actionEntries: PaletteEntry[] = actions.map((action) => ({
      kind: "action",
      id: `action:${action.id}`,
      section: "Quick actions",
      action,
      score: 0,
    }));
    return [...recentEntries, ...otherPaneEntries, ...actionEntries];
  }

  const paneEntries: PaletteEntry[] = rankedPanes.map(({ candidate, score }) => ({
    kind: "pane",
    id: `pane:${candidate.pinKey}`,
    section: "Panes",
    candidate,
    score,
  }));

  const matchedActions: { readonly action: CommandPaletteAction; readonly score: number }[] = [];
  for (const action of actions) {
    const score = scoreAction(action, trimmed);
    if (score !== null) matchedActions.push({ action, score });
  }
  matchedActions.sort((a, b) => b.score - a.score || a.action.label.localeCompare(b.action.label));

  const matchedSettings: { readonly action: CommandPaletteAction; readonly score: number }[] = [];
  for (const setting of settingsActions) {
    const score = scoreAction(setting, trimmed);
    if (score !== null) matchedSettings.push({ action: setting, score });
  }
  matchedSettings.sort((a, b) => b.score - a.score || a.action.label.localeCompare(b.action.label));

  const actionEntries: PaletteEntry[] = matchedActions.map(({ action, score }) => ({
    kind: "action",
    id: `action:${action.id}`,
    section: "Quick actions",
    action,
    score,
  }));
  const settingEntries: PaletteEntry[] = matchedSettings.map(({ action, score }) => ({
    kind: "action",
    id: `action:${action.id}`,
    section: "Settings",
    action,
    score,
  }));

  return [...paneEntries, ...actionEntries, ...settingEntries];
}

type HostPort = ListeningPort & { hostId: string; hostName: string };

export function portEntries(ports: readonly HostPort[], query: string): PaletteEntry[] {
  const needle = query.trim().replace(/^>\s*ports\b/i, "").trim().toLowerCase();
  return ports.flatMap(({ hostId, hostName, port, process, pid, host, family }): PaletteEntry[] => {
    const resolvedFamily =
      family ?? (host === "::1" || host === "::" ? "ipv6" : host === "127.0.0.1" || host === "0.0.0.0" ? "ipv4" : undefined);
    const hostDisplay =
      host === "*" && resolvedFamily !== undefined ? (resolvedFamily === "ipv6" ? "* (IPv6)" : "* (IPv4)") : host;
    const label = `${process ?? "TCP"} · ${port}`;
    const subtitle = [hostName, hostDisplay, pid && `PID ${pid}`].filter(Boolean).join(" · ");
    if (!`${label} ${subtitle}`.toLowerCase().includes(needle)) return [];
    const urlHost = resolvedFamily === "ipv6" ? "[::1]" : resolvedFamily === "ipv4" ? "127.0.0.1" : "localhost";
    const portUrl = `http://${urlHost}:${port}/`;
    const id = `port:${hostId}:${host}:${resolvedFamily ?? "any"}:${port}:${pid}`;
    return [{ kind: "action", id, section: "Listening ports", score: 0,
      action: { id, label, subtitle, portUrl, onRun: () => openLink(portUrl, { hostId }) } }];
  });
}

// Only while searching. Coalesce keystrokes and never overlap reads for a host.
function useListeningPorts(hosts: readonly HostView[], active: boolean) {
  const machines = JSON.stringify(hosts.filter(host => host.state === "connected" && host.kind !== "demo")
    .map(({ id, name, connection, incarnation }) => ({ id, name, connection, incarnation })));
  const [result, setResult] = useState<{ machines: string; ports: HostPort[]; failed: boolean } | null>(null);
  useEffect(() => {
    if (!active || !window.herdrDesktop?.listeningPorts) return;
    const read = window.herdrDesktop.listeningPorts;
    const targets = JSON.parse(machines) as { id: string; name: string }[];
    let closed = false;
    const refresh = async () => {
      let failed = false;
      const groups = await Promise.all(targets.map(async ({ id, name }) => {
        try {
          return (await read(id)).map(port => ({ ...port, hostId: id, hostName: name }));
        } catch {
          failed = true;
          return [];
        }
      }));
      if (closed) return;
      setResult({ machines, ports: groups.flat(), failed });
      timer = setTimeout(refresh, 10_000);
    };
    let timer = setTimeout(refresh, 200);
    return () => { closed = true; clearTimeout(timer); };
  }, [active, machines]);
  return active && result?.machines === machines ? result : null;
}

export function CommandPalette({
  hosts = [],
  initialQuery = "",
  onFanout,
  candidates,
  actions,
  selectedKey,
  mac,
  recentPaneKeys,
  onOpenSettingsSection,
  onJump,
  onTogglePin,
  onClose,
}: CommandPaletteProps) {
  useEscapeOwner();

  const [query, setQuery] = useState(initialQuery);
  const portsOnly = /^>\s*ports\b/i.test(query.trim());
  const listeners = useListeningPorts(hosts, portsOnly || (query.trim() !== "" && !query.trim().startsWith(">")));
  const [copiedPort, setCopiedPort] = useState<string | null>(null);
  const [activeIndex, setActiveIndex] = useState(0);
  const inputRef = useRef<HTMLInputElement>(null);
  const listRef = useRef<HTMLDivElement>(null);

  const entries = useMemo(() => {
    const commands = onFanout ? [...actions, {
      id: "fanout-brief",
      label: "Fan-Out Brief...",
      subtitle: "Start agents in local worktrees on This Mac",
      keywords: ["fanout", "worktrees", "lanes"],
      onRun: onFanout,
    }] : actions;
    const ports = portEntries(listeners?.ports ?? [], query);
    if (portsOnly) return ports;
    const matches = buildPaletteEntries(candidates, commands, query, { recentPaneKeys, onOpenSettingsSection });
    return [...matches, ...ports];
  }, [candidates, actions, query, recentPaneKeys, onOpenSettingsSection, onFanout, portsOnly, listeners]);

  const clampedIndex = entries.length === 0 ? -1 : Math.min(activeIndex, entries.length - 1);

  useEffect(() => {
    setActiveIndex(0);
  }, [query]);

  useEffect(() => {
    inputRef.current?.focus();
  }, []);

  useEffect(() => {
    if (clampedIndex < 0) return;
    const target = listRef.current?.querySelector(`[data-cp-index="${clampedIndex}"]`);
    target?.scrollIntoView({ block: "nearest" });
  }, [clampedIndex]);

  const executeEntry = (entry: PaletteEntry): void => {
    if (entry.kind === "pane") {
      onJump(entry.candidate.hostId, entry.candidate.paneId);
      onClose();
    } else {
      onClose();
      entry.action.onRun();
    }
  };

  const handleKeyDown = (event: React.KeyboardEvent): void => {
    if (event.nativeEvent.isComposing || event.nativeEvent.keyCode === 229) return;
    if (event.key === "Enter" && (event.target as HTMLElement | null)?.closest?.("button")) return;
    const mod = mac ? event.metaKey && !event.ctrlKey : event.ctrlKey && !event.metaKey;

    if (event.key === "Escape") {
      event.preventDefault();
      event.stopPropagation();
      onClose();
      return;
    }

    if (mod && !event.altKey && !event.shiftKey && (event.key === "k" || event.key === "K")) {
      event.preventDefault();
      event.stopPropagation();
      onClose();
      return;
    }

    if (event.key === "ArrowDown") {
      event.preventDefault();
      event.stopPropagation();
      if (entries.length > 0) setActiveIndex((current) => (current + 1) % entries.length);
      return;
    }

    if (event.key === "ArrowUp") {
      event.preventDefault();
      event.stopPropagation();
      if (entries.length > 0) setActiveIndex((current) => (current - 1 + entries.length) % entries.length);
      return;
    }

    if (mod && !event.altKey && !event.shiftKey && (event.key === "p" || event.key === "P")) {
      const current = clampedIndex >= 0 ? entries[clampedIndex] : undefined;
      if (current !== undefined && current.kind === "pane") {
        event.preventDefault();
        event.stopPropagation();
        onTogglePin(current.candidate.hostId, current.candidate.paneId);
      }
      return;
    }

    if (event.key === "Enter" && !event.nativeEvent.isComposing) {
      const current = clampedIndex >= 0 ? entries[clampedIndex] : undefined;
      if (current !== undefined) {
        event.preventDefault();
        event.stopPropagation();
        executeEntry(current);
      }
    }
  };

  const pinShortcut = mac ? "⌘P" : "Ctrl+P";
  let lastSection: string | null = null;

  return (
    <>
      <div className="scrim cp-scrim" onClick={onClose} />
      <div
        className="dlg cp-dlg"
        role="dialog"
        aria-modal="true"
        aria-label="Quick Jump and Command Palette"
        data-command-palette=""
        onKeyDown={handleKeyDown}
      >
        <div className="cp-search">
          <SearchIcon size={15} />
          <input
            ref={inputRef}
            type="text"
            className="cp-input"
            placeholder="Jump to pane, setting, or type > for commands..."
            aria-label="Jump to pane, setting, or type > for commands"
            value={query}
            onChange={(event) => setQuery(event.target.value)}
            data-cp-input=""
          />
          {query !== "" ? (
            <button
              type="button"
              className="ib cp-clear"
              title="Clear query"
              aria-label="Clear query"
              onClick={() => {
                setQuery("");
                inputRef.current?.focus();
              }}
            >
              <CloseIcon size={12} />
            </button>
          ) : null}
          <span className="cp-kbd">Esc</span>
        </div>

        <div className="cp-list" ref={listRef} role="listbox" aria-label="Quick jump results">
          {entries.length === 0 ? (
            <div className="cp-empty">{!portsOnly ? "No matching panes or actions" : !listeners ? "Reading ports…" :
              listeners.failed ? "Could not read all machines" : "No matching listening ports"}</div>
          ) : (
            entries.map((entry, index) => {
              const showHeader = entry.section !== lastSection;
              lastSection = entry.section;
              const isHighlighted = index === clampedIndex;

              if (entry.kind === "pane") {
                const { candidate } = entry;
                const subtitle = paneSubtitle(candidate);
                const isSelectedPane = selectedKey === candidate.rowKey;
                const pill = candidate.glyph === "needsYou" ? waitingAction[candidate.needsPillKind ?? "input"] : null;
                return (
                  <div key={entry.id}>
                    {showHeader ? <div className="cp-sec">{entry.section}</div> : null}
                    <div
                      className={`cp-item pane${isHighlighted ? " on" : ""}${isSelectedPane ? " cur" : ""}`}
                      role="option"
                      aria-selected={isHighlighted}
                      data-cp-index={index}
                      data-cp-pane={candidate.pinKey}
                      onMouseEnter={() => setActiveIndex(index)}
                      onClick={() => executeEntry(entry)}
                    >
                      <span className="cp-st">
                        <Glyph glyph={candidate.glyph} />
                      </span>
                      <div className="cp-main">
                        <div className="cp-top">
                          <span className="cp-name">{candidate.title}</span>
                          {candidate.isAgent ? (
                            <span className="cp-kd" title={agentName(candidate.agentKind)}>
                              <AgentGlyph kind={candidate.agentKind} size={12} />
                            </span>
                          ) : null}
                          {pill !== null ? (
                            <span className={`cp-pill ${candidate.needsPillKind ?? "input"}`}>{pill}</span>
                          ) : null}
                        </div>
                        {subtitle !== "" ? <div className="cp-sub">{subtitle}</div> : null}
                      </div>
                      <span className={candidate.hostState === "offline" ? "cp-host off" : "cp-host"}>
                        {candidate.hostName}
                      </span>
                      <button
                        type="button"
                        className={candidate.pinned ? "cp-pin on" : "cp-pin"}
                        title={candidate.pinned ? `Unpin (${pinShortcut})` : `Pin (${pinShortcut})`}
                        aria-label={candidate.pinned ? `Unpin ${candidate.title}` : `Pin ${candidate.title}`}
                        aria-pressed={candidate.pinned}
                        data-cp-pin={candidate.pinKey}
                        onClick={(event) => {
                          event.stopPropagation();
                          onTogglePin(candidate.hostId, candidate.paneId);
                        }}
                      >
                        <StarIcon size={12} filled={candidate.pinned} />
                      </button>
                    </div>
                  </div>
                );
              }

              const { action } = entry;
              return (
                <div key={entry.id}>
                  {showHeader ? <div className="cp-sec">{entry.section}</div> : null}
                  <div
                    className={`cp-item action${isHighlighted ? " on" : ""}${action.active === true ? " active" : ""}`}
                    role="option"
                    aria-selected={isHighlighted}
                    data-cp-index={index}
                    data-cp-action={action.id}
                    onMouseEnter={() => setActiveIndex(index)}
                    onClick={() => executeEntry(entry)}
                  >
                    <div className="cp-main">
                      <div className="cp-top">
                        <span className="cp-name">{action.label}</span>
                        {action.active === true ? <span className="cp-badge">Active</span> : null}
                      </div>
                      {action.subtitle !== undefined && action.subtitle !== "" ? (
                        <div className="cp-sub">{action.subtitle}</div>
                      ) : null}
                    </div>
                    {action.portUrl && <>
                      <button type="button" className="cp-port" title="Open through Adari in your browser"
                        onClick={event => { event.stopPropagation(); executeEntry(entry); }}>Preview in Adari</button>
                      <button type="button" className="cp-port" title="Copy URL on the listening machine"
                        onClick={event => {
                          event.stopPropagation();
                          window.herdrDesktop.copyText(action.portUrl!);
                          setCopiedPort(action.id);
                        }}>{copiedPort === action.id ? "Copied" : "Copy URL"}</button>
                    </>}
                    {action.shortcut !== undefined && action.shortcut !== "" ? (
                      <span className="cp-kbd">{action.shortcut}</span>
                    ) : null}
                  </div>
                </div>
              );
            })
          )}
        </div>

        <div className="cp-foot">
          <span>↑↓ navigate</span>
          <span>↵ open</span>
          <span>&gt; commands</span>
          <span>{pinShortcut} pin</span>
          <span>Esc close</span>
        </div>
      </div>
    </>
  );
}
