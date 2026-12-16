// Halo v2 Step 2 Run Strip for Worktree Multi-Agent Fan-Out.
// Displays the live summary line and horizontal lane cells with scoped
// Option+1..4 keyboard lane switching that never intercepts typing or nested buttons.

import type { CSSProperties } from "react";
import { useEffect } from "react";

import {
  summarizeRunLanes,
  type FanoutLaneRun,
  type FanoutLaneStatus,
  type FanoutRun,
} from "../../../shared/fanout";
import { AgentGlyph, agentName } from "../agent-kind";

export interface FanoutShortcutKeyEvent {
  readonly altKey: boolean;
  readonly metaKey: boolean;
  readonly ctrlKey: boolean;
  readonly shiftKey: boolean;
  readonly defaultPrevented?: boolean;
  readonly isComposing?: boolean;
  readonly target?: unknown;
  readonly code?: string;
  readonly key: string;
}

const EDITABLE_SELECTOR = 'input, textarea, select, [contenteditable=""], [contenteditable="true"], [role="textbox"]';

/** True when a keyboard event target is inside an editable input, textarea, select, contenteditable, or textbox. */
export function isEditableEventTarget(target: unknown): boolean {
  if (typeof target !== "object" || target === null) return false;
  const node = target as {
    readonly tagName?: unknown;
    readonly isContentEditable?: unknown;
    readonly contentEditable?: unknown;
    readonly getAttribute?: (name: string) => string | null;
    readonly closest?: (selector: string) => unknown;
    readonly parentElement?: unknown;
  };

  if (typeof node.tagName === "string") {
    const tag = node.tagName.toUpperCase();
    if (tag === "INPUT" || tag === "TEXTAREA" || tag === "SELECT") return true;
  }
  if (node.isContentEditable === true) return true;
  if (node.contentEditable === "true" || node.contentEditable === "") return true;
  if (typeof node.getAttribute === "function") {
    const role = node.getAttribute("role");
    if (role !== null && role.toLowerCase() === "textbox") return true;
    const ce = node.getAttribute("contenteditable");
    if (ce === "" || ce === "true") return true;
  }
  if (typeof node.closest === "function") {
    try {
      if (node.closest(EDITABLE_SELECTOR) !== null) return true;
    } catch {
      // Ignore synthetic nodes with non-standard closest implementations.
    }
  }
  if (node.parentElement !== undefined && node.parentElement !== null && node.parentElement !== target) {
    return isEditableEventTarget(node.parentElement);
  }
  return false;
}

/**
 * Resolves Option+1..Option+4 (Alt+1..Alt+4) to a zero-based lane index.
 * Ignores handled, composing, and editable-target events; checks physical `code`
 * first so macOS Option-digit composed characters still match.
 */
export function fanoutLaneIndexFromKeyEvent(
  event: FanoutShortcutKeyEvent,
  laneCount: number,
): number | null {
  if (event.defaultPrevented === true || event.isComposing === true) return null;
  if (isEditableEventTarget(event.target)) return null;
  if (!event.altKey || event.metaKey || event.ctrlKey || event.shiftKey) return null;
  const maxLanes = Math.min(4, Math.max(0, laneCount));
  if (maxLanes === 0) return null;

  let digit: number | null = null;
  if (typeof event.code === "string" && /^Digit[1-4]$/.test(event.code)) {
    digit = Number(event.code.slice(5));
  } else if (/^[1-4]$/.test(event.key)) {
    digit = Number(event.key);
  }
  if (digit === null || digit < 1 || digit > maxLanes) return null;
  return digit - 1;
}

function laneStatusText(lane: FanoutLaneRun): { readonly label: string; readonly className: string } {
  switch (lane.status) {
    case "starting":
      return { label: lane.elapsedLabel ?? "Starting", className: "sw2 live" };
    case "working":
      return { label: lane.elapsedLabel ?? "Working", className: "sw2 live" };
    case "needs_you":
      return { label: "Needs you", className: "sw2 ny" };
    case "ready":
      return { label: "Ready", className: "sw2" };
    case "error":
      return { label: "Error", className: "sw2 err" };
    case "stopped":
      return { label: "Stopped", className: "sw2" };
  }
}

function statusAriaLabel(status: FanoutLaneStatus): string {
  switch (status) {
    case "starting":
      return "starting";
    case "working":
      return "working";
    case "needs_you":
      return "needs you";
    case "ready":
      return "ready";
    case "error":
      return "error";
    case "stopped":
      return "stopped";
  }
}

export interface FanoutRunStripProps {
  readonly run: FanoutRun;
  readonly selectedLaneId: string;
  readonly startedAgoLabel?: string;
  readonly onSelectLane: (laneId: string) => void;
  readonly onOpenChat?: (laneId: string) => void;
  readonly onOpenReview?: (laneId: string) => void;
  readonly onOpenReport?: (laneId: string) => void;
  readonly onStopAll?: () => void;
  readonly onOpenMergeBack?: () => void;
  readonly enableKeyboardShortcuts?: boolean;
  readonly active?: boolean;
}

export function FanoutRunStrip({
  run,
  selectedLaneId,
  startedAgoLabel,
  onSelectLane,
  onOpenChat,
  onOpenReview,
  onOpenReport,
  onStopAll,
  onOpenMergeBack,
  enableKeyboardShortcuts = true,
  active = true,
}: FanoutRunStripProps) {
  const summary = summarizeRunLanes(run.lanes);

  useEffect(() => {
    if (!active || !enableKeyboardShortcuts || typeof window === "undefined") return;
    const handleKeyDown = (event: KeyboardEvent) => {
      const idx = fanoutLaneIndexFromKeyEvent(event, run.lanes.length);
      if (idx === null) return;
      const targetLane = run.lanes[idx];
      if (targetLane === undefined) return;
      event.preventDefault();
      onSelectLane(targetLane.id);
    };
    window.addEventListener("keydown", handleKeyDown);
    return () => {
      window.removeEventListener("keydown", handleKeyDown);
    };
  }, [active, enableKeyboardShortcuts, onSelectLane, run.lanes]);

  const gridStyle = {
    "--fo-lane-cols": String(Math.max(1, Math.min(4, run.lanes.length))),
  } as CSSProperties;

  return (
    <section className="fo-strip-w" aria-label="Fan-out lanes" data-fanout-run-strip="">
      <div className="fo-strip-t">
        <b>
          {summary.total} {summary.total === 1 ? "lane" : "lanes"}
        </b>
        {summary.summaryText.length > 0 && <span>· {summary.summaryText}</span>}
        {startedAgoLabel !== undefined && startedAgoLabel.length > 0 && (
          <span className="faint">· started {startedAgoLabel}</span>
        )}
        <div className="r">
          <button
            type="button"
            className="fo-btn sm ghost"
            onClick={onStopAll}
            disabled={onStopAll === undefined}
          >
            Stop all
          </button>
          <button
            type="button"
            className="fo-btn sm"
            onClick={onOpenMergeBack}
            disabled={onOpenMergeBack === undefined}
          >
            Merge back...
          </button>
        </div>
      </div>

      <div className="fo-fstrip" style={gridStyle} role="tablist" aria-label="Fan-out lane selector">
        {run.lanes.map((lane, idx) => {
          const isSelected = lane.id === selectedLaneId;
          const isNeedsYou = lane.status === "needs_you";
          const stateInfo = laneStatusText(lane);
          const agentDisplay = agentName(lane.agentKind);
          const modelDisplay = lane.modelLabel ? `${agentDisplay} · ${lane.modelLabel}` : agentDisplay;
          const hasLineDiff = !lane.reportOnly && (lane.addedLines > 0 || lane.deletedLines > 0);
          const hasFileOnlyDiff = !lane.reportOnly && !hasLineDiff && lane.changedFiles > 0;
          const branchDisplay = lane.reportOnly
            ? "report only"
            : lane.branchSuffix
              ? `.../${lane.branchSuffix}`
              : lane.branch || "no branch";
          const branchTitle = lane.reportOnly ? "Report only (no branch)" : lane.branch || lane.roleName;
          const cardClasses = [
            "fo-ln-c",
            isSelected ? "on" : "",
            isNeedsYou ? "ny" : "",
          ]
            .filter(Boolean)
            .join(" ");

          return (
            <div
              key={lane.id}
              role="tab"
              tabIndex={isSelected ? 0 : -1}
              aria-selected={isSelected}
              aria-label={`${lane.roleName}, ${agentDisplay}, ${statusAriaLabel(lane.status)}, Option+${idx + 1}`}
              className={cardClasses}
              data-lane-id={lane.id}
              data-lane-index={idx}
              data-selected={isSelected ? "true" : "false"}
              data-status={lane.status}
              onClick={() => onSelectLane(lane.id)}
              onKeyDown={(event) => {
                if (event.target !== event.currentTarget) return;
                if (event.key === "Enter" || event.key === " ") {
                  event.preventDefault();
                  onSelectLane(lane.id);
                }
              }}
            >
              <div className="a1">
                <span className={`fo-st ${lane.status}`} aria-hidden="true" />
                <span className="fo-ag" aria-hidden="true">
                  <AgentGlyph kind={lane.agentKind} size={13} />
                </span>
                <span className="nm" title={lane.roleName}>
                  {lane.roleName}
                </span>
                <span className="md" title={modelDisplay}>
                  {lane.modelLabel ?? agentDisplay}
                </span>
              </div>

              <div className="a2">
                <span className="br" title={branchTitle}>
                  {branchDisplay}
                </span>
                <span className="r">
                  {hasLineDiff ? (
                    <span>
                      <span className="fo-add">+{lane.addedLines}</span>{" "}
                      <span className="fo-del">-{lane.deletedLines}</span>
                    </span>
                  ) : hasFileOnlyDiff ? (
                    <span>
                      {lane.changedFiles} {lane.changedFiles === 1 ? "file" : "files"}
                    </span>
                  ) : (
                    <span className="fo-faint">no changes</span>
                  )}
                  <span className={stateInfo.className}>{stateInfo.label}</span>
                </span>
              </div>

              <div className="a3" data-lane-actions={lane.id}>
                <span className="fo-k" aria-hidden="true">
                  ⌥{idx + 1}
                </span>
                <span className="acts">
                  <button
                    type="button"
                    className="fo-btn sm ghost"
                    onClick={(event) => {
                      event.stopPropagation();
                      onSelectLane(lane.id);
                      onOpenChat?.(lane.id);
                    }}
                  >
                    Chat
                  </button>
                  {lane.reportOnly ? (
                    <button
                      type="button"
                      className="fo-btn sm ghost"
                      onClick={(event) => {
                        event.stopPropagation();
                        onSelectLane(lane.id);
                        onOpenReport?.(lane.id);
                      }}
                    >
                      Report
                    </button>
                  ) : (
                    <button
                      type="button"
                      className="fo-btn sm ghost"
                      onClick={(event) => {
                        event.stopPropagation();
                        onSelectLane(lane.id);
                        onOpenReview?.(lane.id);
                      }}
                    >
                      Review
                    </button>
                  )}
                </span>
              </div>
            </div>
          );
        })}
      </div>
    </section>
  );
}
