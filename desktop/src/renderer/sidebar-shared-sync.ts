// The window's side of the shared sidebar file (`~/.adari/sidebar.json` on each machine; the rules are
// src/shared/sidebar-shared.ts, the reads and writes src/main/sidebar-shared.ts). The window keeps its own order
// and folds in `adari.sidebar.fold` as before; this takes each read main gives (HostView.sharedSidebar) into it
// when the rules say so, and asks main to write the window's own when it changes.
//
// Per machine entry: the mark across launches (`adari.sidebar.shared`: the place the entry last met the file,
// and whether a write of its own waits there: a change the person made, or the first meeting's with the fields it
// brought), and on this connection the file's arrangement as last known (the read's, or the write's after it). The
// first meeting's write stays one up to main's fresh read (only its fields, field by field there); what the file
// kept is taken when it comes back. A change gathers for 300 ms and goes as one write of the
// last state; one write per machine is out at a time, and a change made meanwhile goes after it. A write that
// fails or is refused leaves the mark: the next read (a new connection, a change of the file) writes it, never a
// retry from here. Taking the file's arrangement never writes.

import type { HostView, SharedSidebarWriteReply } from "../shared/ipc-contract";
import type { SidebarFoldState } from "../shared/sidebar-model";
import {
  adoptArrangement,
  arrangementOf,
  decodeSharedMarks,
  sameArrangement,
  sharedLocalStep,
  sharedIntentOf,
  sharedReadStep,
  sharedWrittenStep,
  type SharedArrangement,
  type SharedMark,
  type SharedWriteIntent,
} from "../shared/sidebar-shared";

/** Where the window keeps the marks (beside `adari.sidebar.fold`). */
export const sharedMarksKey = "adari.sidebar.shared";
/** Changes this close together go as one write (the last state). */
export const sharedWriteGatherMs = 300;

export interface SharedSidebarSyncPorts {
  /** The machine's order and folded workspaces become `arrangement` in the window's fold state (saved as before). */
  adopt(hostId: string, arrangement: SharedArrangement): void;
  /** Main's write (absent: the bridge has none, so nothing is written). */
  write?(hostId: string, place: string, arrangement: SharedArrangement, intent: SharedWriteIntent): Promise<SharedSidebarWriteReply>;
  /** The marks as kept, and keeping them. */
  loadMarks(): unknown;
  saveMarks(marks: Readonly<Record<string, SharedMark>>): void;
  setTimer?(run: () => void, ms: number): unknown;
  clearTimer?(timer: unknown): void;
}

interface EntryShared {
  /** The last read taken (its number), and its place while the machine has one on this connection (null: none now). */
  read: number | null;
  place: string | null;
  /** The file's arrangement as last known on this connection (null: not known now). */
  base: SharedArrangement | null;
  /** The window's own arrangement for it as last seen. */
  own: SharedArrangement;
  timer: unknown;
  writing: boolean;
}

export class SharedSidebarSync {
  private state: SidebarFoldState;
  private marks: Record<string, SharedMark>;
  private readonly entries = new Map<string, EntryShared>();

  constructor(
    initial: SidebarFoldState,
    private readonly ports: SharedSidebarSyncPorts,
  ) {
    this.state = initial;
    let kept: unknown = null;
    try {
      kept = ports.loadMarks();
    } catch {
      kept = null;
    }
    this.marks = decodeSharedMarks(kept);
  }

  /** The machines as main lists them: each new read is taken by the rules (adopted, written, or both left). */
  receive(hosts: readonly HostView[]): void {
    for (const view of hosts) {
      const entry = this.entry(view.id);
      const read = view.sharedSidebar;
      if (read === undefined) {
        // Not connected, or a file Adari does not use: changes wait (marked) for the next read.
        entry.place = null;
        entry.base = null;
        continue;
      }
      entry.place = read.place;
      if (entry.read === read.read) continue;
      entry.read = read.read;
      const step = sharedReadStep(this.marks[view.id] ?? null, read.place, read.arrangement, entry.own);
      entry.base = step.base;
      this.setMark(view.id, step.mark);
      if (step.adopt !== undefined) this.take(view.id, entry, step.adopt);
      if (step.write) this.schedule(view.id, entry);
    }
  }

  /** The window's fold state now (after any change: a move, a fold, an unfold a reveal made, an adoption). */
  changed(state: SidebarFoldState): void {
    this.state = state;
    for (const [hostId, entry] of this.entries) {
      const own = arrangementOf(state, hostId);
      if (sameArrangement(own, entry.own)) continue;
      entry.own = own;
      const step = sharedLocalStep(this.marks[hostId] ?? null, entry.place === null ? null : entry.base, own, entry.writing);
      if (step.mark !== null) this.setMark(hostId, step.mark);
      if (step.write) this.schedule(hostId, entry);
    }
  }

  /** The mark kept for a machine entry. */
  mark(hostId: string): SharedMark | null {
    return this.marks[hostId] ?? null;
  }

  /** Stops the gathering timers (the window goes). */
  close(): void {
    const clear = this.ports.clearTimer ?? ((timer: unknown) => clearTimeout(timer as ReturnType<typeof setTimeout>));
    for (const entry of this.entries.values()) {
      if (entry.timer !== null) clear(entry.timer);
      entry.timer = null;
    }
  }

  private entry(hostId: string): EntryShared {
    let entry = this.entries.get(hostId);
    if (entry === undefined) {
      entry = { read: null, place: null, base: null, own: arrangementOf(this.state, hostId), timer: null, writing: false };
      this.entries.set(hostId, entry);
    }
    return entry;
  }

  private take(hostId: string, entry: EntryShared, arrangement: SharedArrangement): void {
    this.state = adoptArrangement(this.state, hostId, arrangement);
    entry.own = arrangementOf(this.state, hostId);
    this.ports.adopt(hostId, arrangement);
  }

  private setMark(hostId: string, mark: SharedMark): void {
    const was = this.marks[hostId];
    if (was !== undefined && was.place === mark.place && was.pending === mark.pending && was.meeting === mark.meeting) return;
    this.marks = { ...this.marks, [hostId]: mark };
    try {
      this.ports.saveMarks(this.marks);
    } catch {
      // Kept in memory for this window; the next change of a mark tries again.
    }
  }

  /** One write after the gathering, unless one is out (then the reply's step writes again when the state moved). */
  private schedule(hostId: string, entry: EntryShared): void {
    if (entry.writing || entry.timer !== null) return;
    const set = this.ports.setTimer ?? ((run: () => void, ms: number) => setTimeout(run, ms));
    entry.timer = set(() => {
      entry.timer = null;
      void this.flush(hostId, entry);
    }, sharedWriteGatherMs);
  }

  private async flush(hostId: string, entry: EntryShared): Promise<void> {
    const mark = this.marks[hostId];
    const write = this.ports.write;
    // Waits for a read on this connection at the mark's place (the next connect writes it).
    if (mark === undefined || !mark.pending || entry.place === null || entry.place !== mark.place || write === undefined) return;
    entry.writing = true;
    let reply: SharedSidebarWriteReply;
    try {
      reply = await write(hostId, mark.place, entry.own, sharedIntentOf(mark));
    } catch {
      reply = { outcome: "failed" };
    }
    entry.writing = false;
    if (reply.outcome !== "written" && reply.outcome !== "same") return;
    const now = this.marks[hostId];
    if (now === undefined || now.place !== mark.place) return;
    if (entry.place === mark.place) entry.base = reply.arrangement;
    // The first meeting's write: what the file kept of its own is taken (not after a change the person made meanwhile).
    if (now.meeting !== undefined && !sameArrangement(reply.arrangement, entry.own)) this.take(hostId, entry, reply.arrangement);
    const step = sharedWrittenStep(now, entry.own, reply.arrangement);
    this.setMark(hostId, step.mark);
    if (step.write) this.schedule(hostId, entry);
  }
}
