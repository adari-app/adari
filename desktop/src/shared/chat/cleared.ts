// A conversation cleared from Chat's box. After `/clear` is accepted on an Antigravity CLI or a Codex pane and the read
// of its screen after the Return shows the CLI's cleared start screen (agy-input.ts agyClearedScreen, codex-command.ts
// codexClearedScreen), Herdr's snapshot keeps naming the conversation from before until the next message starts the
// new one. While it does, Chat shows none of that conversation's turns, only `clearedText` in their place; nothing of
// it is deleted or rewritten, only not shown.
// Kept in memory only (main's, so every window and a Chat left and opened again agree), per machine, pane and the
// session that was cleared, with the pane's agent run then. It ends when the snapshot names another session for the
// pane, when the pane's run changes or the pane goes, and with the app; a snapshot naming no session changes nothing.
// It also ends when the conversation goes on under the same id: the feed shows a row past where it ended at the clear
// (`clearedMark`, `goesOnAfter`: a new message, a reply, a tool row, a late tail of a turn still finishing), and Chat
// shows the conversation again, whole. Rows from before that mark read again (history loading, a read from the
// start) never end it. Never written to disk, never part of the launch cache. The phone's twin: HerdrKit
// ChatCleared.swift.

import type { ChatTimeline } from "./model";

type TimelineItem = ChatTimeline["turns"][number]["items"][number];

/** The one quiet line in the timeline's place while a pane's conversation is cleared. */
export const clearedText = "Conversation cleared. Your next message starts a new one.";

/** A line sent from Chat's box that is the clear command: exactly `/clear`, white space around it aside. */
export const isClearLine = (text: string): boolean => text.trim() === "/clear";

/** The pane's agent run as Chat counts it: its terminal and its arrival (a new run after none ran, or another terminal). */
export interface ClearedRun {
  readonly terminalID: string;
  readonly generation: number;
  readonly running: boolean;
}

/** Where the cleared conversation's feed ended at the clear: its last row (its id and what it held), or none. */
export interface ClearedMark {
  readonly last: { readonly id: string; readonly value: string } | null;
}

/** Per-item serialized fingerprint cache so repeated checks on an unchanged last item are O(1) with zero JSON.stringify. */
const itemFingerprints = new WeakMap<TimelineItem, string>();

function fingerprintOf(item: TimelineItem): string {
  let cached = itemFingerprints.get(item);
  if (cached === undefined) {
    cached = JSON.stringify(item);
    itemFingerprints.set(item, cached);
  }
  return cached;
}

/** The feed's newest item in O(1) (walking backwards over trailing empty turns at most). */
function lastItemOf(timeline: ChatTimeline): TimelineItem | null {
  for (let t = timeline.turns.length - 1; t >= 0; t -= 1) {
    const items = timeline.turns[t]!.items;
    if (items.length > 0) return items[items.length - 1]!;
  }
  return null;
}

/** The mark of a live feed at the clear. */
export function clearedMark(timeline: ChatTimeline): ClearedMark {
  const last = lastItemOf(timeline);
  return { last: last === null ? null : { id: last.value.id, value: fingerprintOf(last) } };
}

/**
 * The conversation went on past `mark` in this live feed: a row after the mark's row, the mark's row changed (a late
 * tail written into it), any row when the feed was empty at the clear, or rows with the mark's row not among them (not
 * told apart: shown). Rows up to the mark, more of them or fewer (history loading, a read from the start), are not.
 * O(1): only the newest item can equal the mark without newer rows following it.
 */
export function goesOnAfter(timeline: ChatTimeline, mark: ClearedMark): boolean {
  const last = lastItemOf(timeline);
  if (last === null) return false;
  if (mark.last === null) return true;
  if (last.value.id !== mark.last.id) return true;
  return fingerprintOf(last) !== mark.last.value;
}

interface Cleared {
  readonly session: string;
  readonly terminalID: string;
  readonly generation: number;
  readonly mark: ClearedMark;
}

const paneKey = (hostId: string, paneId: string): string => `${hostId}\n${paneId}`;

/** The panes whose conversation was cleared, by machine and pane. */
export class ClearedChats {
  private readonly panes = new Map<string, Cleared>();

  /**
   * `/clear` cleared `session` on the pane, whose run is `run` and whose snapshot names `named` now. Kept only while
   * the run runs and the snapshot names that session or none (one that names another already moved on). `mark`:
   * where its live feed ended then (`clearedMark`). True when kept.
   */
  start(hostId: string, paneId: string, session: string, run: ClearedRun, named: string | null, mark: ClearedMark): boolean {
    if (session === "" || !run.running || (named !== null && named !== session)) return false;
    this.panes.set(paneKey(hostId, paneId), { session, terminalID: run.terminalID, generation: run.generation, mark });
    return true;
  }

  /**
   * A live feed of the pane following `session`: the state ends when it shows the conversation going on past the
   * clear's mark (`goesOnAfter`). True when it ended now.
   */
  read(hostId: string, paneId: string, session: string | null, timeline: ChatTimeline): boolean {
    const key = paneKey(hostId, paneId);
    const kept = this.panes.get(key);
    if (kept === undefined || session !== kept.session || !goesOnAfter(timeline, kept.mark)) return false;
    this.panes.delete(key);
    return true;
  }

  /**
   * A snapshot of the pane (`run` by it, null when the pane is gone; `named` its session, null for none): the state
   * ends on another session, another run, the run's end or the pane gone. True when it ended now.
   */
  observe(hostId: string, paneId: string, run: ClearedRun | null, named: string | null): boolean {
    const key = paneKey(hostId, paneId);
    const kept = this.panes.get(key);
    if (kept === undefined) return false;
    const sameRun = run !== null && run.running && run.terminalID === kept.terminalID && run.generation === kept.generation;
    if (sameRun && (named === null || named === kept.session)) return false;
    this.panes.delete(key);
    return true;
  }

  /** The session cleared on the pane when its snapshot names it now; else null (Chat shows the pane as usual). */
  shown(hostId: string, paneId: string, named: string | null): string | null {
    const kept = this.panes.get(paneKey(hostId, paneId));
    return kept !== undefined && named === kept.session ? kept.session : null;
  }

  /** The panes held now, as `hostId` and `paneId` (each snapshot looks at them again). */
  keys(): { readonly hostId: string; readonly paneId: string }[] {
    return [...this.panes.keys()].map((key) => {
      const [hostId = "", paneId = ""] = key.split("\n");
      return { hostId, paneId };
    });
  }
}
