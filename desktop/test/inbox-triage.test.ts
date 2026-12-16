import { readFileSync } from "node:fs";
import { describe, expect, it } from "vitest";

import { decodeSessionTopology } from "../src/main/herdr/wire";
import {
  activityMarkerOf,
  agentCompletionSeq,
  applyTriageUndo,
  clearMarkedUnread,
  decodeInboxTriage,
  emptyInboxTriageState,
  expireTimedSnoozes,
  formatSnoozeBadge,
  inboxTriageStorageKey,
  isPaneMarkedUnread,
  isPaneSettled,
  isPaneSnoozed,
  loadInboxTriage,
  markUnreadPane,
  nextSnoozeExpiryMs,
  reconcileInboxTriage,
  recordTriageUndo,
  saveInboxTriage,
  settlePane,
  snoozePane,
  triageKey,
  triageUndoLabel,
  unsettlePane,
  wakePane,
} from "../src/shared/inbox-triage";

function memoryStorage() {
  const store = new Map<string, string>();
  return {
    getItem: (key: string) => store.get(key) ?? null,
    setItem: (key: string, value: string) => {
      store.set(key, value);
    },
  };
}

describe("Mac inbox triage state", () => {
  const base = 1_700_000_000_000;
  const k1 = triageKey("mac-1", "w1:p1");
  const k2 = triageKey("mac-1", "w1:p2");
  const k3 = triageKey("mac-1", "w1:p3");

  it("snoozes for 15m and 1h and auto-expires once the deadline passes", () => {
    let state = snoozePane(emptyInboxTriageState, k1, "15m", base);
    state = snoozePane(state, k2, "1h", base);

    expect(isPaneSnoozed(state, k1, "done", base + 60_000)).toBe(true);
    expect(isPaneSnoozed(state, k1, "done", base + 15 * 60_000)).toBe(false);
    expect(isPaneSnoozed(state, k2, "idle", base + 59 * 60_000)).toBe(true);
    expect(isPaneSnoozed(state, k2, "idle", base + 60 * 60_000)).toBe(false);

    expect(nextSnoozeExpiryMs(state)).toBe(base + 15 * 60_000);
    expect(formatSnoozeBadge(state.snoozed[k1]!, base + 5 * 60_000)).toBe("10m");
    expect(formatSnoozeBadge(state.snoozed[k2]!, base)).toBe("1h");

    const after15m = expireTimedSnoozes(state, base + 15 * 60_000);
    expect(after15m.snoozed[k1]).toBeUndefined();
    expect(after15m.snoozed[k2]).toBeDefined();
  });

  it("never hides a needs-you (blocked) agent even while snoozed", () => {
    const state = snoozePane(emptyInboxTriageState, k1, "1h", base);
    expect(isPaneSnoozed(state, k1, "blocked", base + 5_000)).toBe(false);
    expect(isPaneSnoozed(state, k1, "done", base + 5_000)).toBe(true);
  });

  it("wakes untilReply snooze on idle -> working -> idle and on higher completionSeq", () => {
    // Case A: snoozed from idle, transitions to working, then finishes back to idle.
    const idleBaseline = activityMarkerOf("idle", base - 10_000);
    let state = snoozePane(emptyInboxTriageState, k1, "untilReply", base, idleBaseline, 1);
    expect(formatSnoozeBadge(state.snoozed[k1]!, base)).toBe("Reply");

    // Still idle at same completionSeq: stays snoozed.
    state = reconcileInboxTriage(
      state,
      [{ hostId: "mac-1", paneId: "w1:p1", status: "idle", statusSinceUnixMs: base - 10_000, completionSeq: 1 }],
      new Set(["mac-1"]),
      base + 1_000,
    );
    expect(state.snoozed[k1]).toBeDefined();

    // Agent begins working: stays snoozed, records sawWorking: true.
    state = reconcileInboxTriage(
      state,
      [{ hostId: "mac-1", paneId: "w1:p1", status: "working", statusSinceUnixMs: base + 2_000, completionSeq: 1 }],
      new Set(["mac-1"]),
      base + 2_000,
    );
    expect(state.snoozed[k1]).toBeDefined();
    expect(state.snoozed[k1]?.kind === "untilReply" && state.snoozed[k1].sawWorking).toBe(true);

    // Agent finishes back to idle (even if completionSeq was omitted): wakes reliably!
    state = reconcileInboxTriage(
      state,
      [{ hostId: "mac-1", paneId: "w1:p1", status: "idle", statusSinceUnixMs: base + 8_000 }],
      new Set(["mac-1"]),
      base + 8_000,
    );
    expect(state.snoozed[k1]).toBeUndefined();

    // Case B: snoozed from done(seq=3), then a second done(seq=4) arrives directly without observing intermediate working.
    let stateB = snoozePane(emptyInboxTriageState, k2, "untilReply", base, activityMarkerOf("done", base), 3);
    expect(isPaneSnoozed(stateB, k2, "done", base + 1_000, activityMarkerOf("done", base), 3)).toBe(true);
    expect(isPaneSnoozed(stateB, k2, "done", base + 5_000, activityMarkerOf("done", base), 4)).toBe(false);
    stateB = reconcileInboxTriage(
      stateB,
      [{ hostId: "mac-1", paneId: "w1:p2", status: "done", statusSinceUnixMs: base, completionSeq: 4 }],
      new Set(["mac-1"]),
      base + 5_000,
    );
    expect(stateB.snoozed[k2]).toBeUndefined();

    // Case C: blocked immediately wakes untilReply too, while timed snooze stays unaffected until expiry.
    const stateC = snoozePane(snoozePane(emptyInboxTriageState, k1, "untilReply", base, idleBaseline, 1), k2, "15m", base);
    expect(isPaneSnoozed(stateC, k1, "blocked", base + 1_000, idleBaseline, 1)).toBe(false);
    expect(isPaneSnoozed(stateC, k2, "idle", base + 1_000)).toBe(true);
    expect(agentCompletionSeq({ lastCompletedTurn: { turn: 7n } })).toBe(7);

    const woken = wakePane(stateC, k1);
    expect(woken.snoozed[k1]).toBeUndefined();
  });

  it("settles done/idle panes and restores them on new activity or working/blocked status", () => {
    const marker = activityMarkerOf("done", base - 5_000);
    const state = settlePane(emptyInboxTriageState, k1, base, marker);

    expect(isPaneSettled(state, k1, "done", marker)).toBe(true);
    expect(isPaneSettled(state, k1, "working", marker)).toBe(false);
    expect(isPaneSettled(state, k1, "blocked", marker)).toBe(false);
    expect(isPaneSettled(state, k1, "done", activityMarkerOf("done", base + 10_000))).toBe(false);

    const restored = unsettlePane(state, k1);
    expect(isPaneSettled(restored, k1, "done", marker)).toBe(false);
  });

  it("marks unread, clears snooze/settle on mark unread, and clears unread on read", () => {
    let state = snoozePane(emptyInboxTriageState, k1, "15m", base);
    state = markUnreadPane(state, k1);
    expect(isPaneMarkedUnread(state, k1)).toBe(true);
    expect(state.snoozed[k1]).toBeUndefined();

    const read = clearMarkedUnread(state, k1);
    expect(isPaneMarkedUnread(read, k1)).toBe(false);
  });

  it("reconciles expired snoozes, woken replies, new activity, and removed panes on live hosts", () => {
    const marker = activityMarkerOf("done", base - 5_000);
    let state = snoozePane(emptyInboxTriageState, k1, "15m", base);
    state = settlePane(state, k2, base, marker);
    state = markUnreadPane(state, triageKey("mac-1", "gone-pane"));
    const offlineKey = triageKey("mac-2", "w9:p1");
    state = markUnreadPane(state, offlineKey);

    const reconciled = reconcileInboxTriage(
      state,
      [
        { hostId: "mac-1", paneId: "w1:p1", status: "done", statusSinceUnixMs: base },
        { hostId: "mac-1", paneId: "w1:p2", status: "working", statusSinceUnixMs: base + 1_000 },
      ],
      new Set(["mac-1"]),
      base + 20 * 60_000,
    );

    expect(reconciled.snoozed[k1]).toBeUndefined();
    expect(reconciled.settled[k2]).toBeUndefined();
    expect(reconciled.markedUnread[triageKey("mac-1", "gone-pane")]).toBeUndefined();
    expect(reconciled.markedUnread[offlineKey]).toBe(true);
  });

  it("scopes grouped Cmd+Z Undo strictly to affected keys without wiping intervening unread or wake on other panes", () => {
    // Start with k3 already snoozed.
    const initial = snoozePane(emptyInboxTriageState, k3, "1h", base);

    // User snoozes k1 -> record undo group.
    const afterSnoozeA = snoozePane(initial, k1, "15m", base + 500);
    const group1 = recordTriageUndo(null, "snooze", k1, "Claude", initial, base + 500);
    expect(triageUndoLabel(group1)).toBe("Snoozed Claude");

    // Intervening actions on OTHER panes before Cmd+Z:
    // 1. User marks k2 unread.
    // 2. k3 wakes due to intervening activity (snooze removed).
    let current = markUnreadPane(afterSnoozeA, k2);
    current = wakePane(current, k3);

    // Undo Snooze on k1: must clear k1's snooze, KEEP k2's unread mark, and NOT reinstate k3's cleared snooze!
    const undone = applyTriageUndo(current, group1, base + 2_000);
    expect(undone).not.toBeNull();
    expect(undone!.snoozed[k1]).toBeUndefined();
    expect(undone!.markedUnread[k2]).toBe(true);
    expect(undone!.snoozed[k3]).toBeUndefined();

    // Grouped snooze of k1 then k2 within 5s restores both k1 and k2 while leaving k3 untouched.
    const start2 = snoozePane(emptyInboxTriageState, k3, "1h", base);
    const s1 = snoozePane(start2, k1, "15m", base + 1_000);
    const g1 = recordTriageUndo(null, "snooze", k1, "Claude", start2, base + 1_000);
    const s2 = snoozePane(s1, k2, "15m", base + 2_000);
    const g2 = recordTriageUndo(g1, "snooze", k2, "Codex", s1, base + 2_000);
    expect(g2.id).toBe(g1.id);
    expect(triageUndoLabel(g2)).toBe("Snoozed 2 panes");

    const afterWake3 = wakePane(s2, k3);
    const undoneGroup = applyTriageUndo(afterWake3, g2, base + 4_000);
    expect(undoneGroup!.snoozed[k1]).toBeUndefined();
    expect(undoneGroup!.snoozed[k2]).toBeUndefined();
    expect(undoneGroup!.snoozed[k3]).toBeUndefined();

    // Past the 5s window (extended from base + 2_000 -> base + 7_000), undo expires.
    expect(applyTriageUndo(afterWake3, g2, base + 7_001)).toBeNull();
  });

  it("preserves intervening working -> idle completion and same-pane Mark Unread during Triage Undo", () => {
    // (a) snooze until reply -> settle -> observe working then idle -> Undo -> snooze stays cleared!
    const idleBaseline = activityMarkerOf("idle", base);
    const snoozed = snoozePane(emptyInboxTriageState, k1, "untilReply", base, idleBaseline, 1);
    const settled = settlePane(snoozed, k1, base + 500, idleBaseline);
    const settleUndo = recordTriageUndo(null, "settle", k1, "Claude", snoozed, base + 500, undefined, settled);

    // Intervening work then return to idle (without completionSeq or new timestamp).
    const duringWork = reconcileInboxTriage(
      settled,
      [{ hostId: "mac-1", paneId: "w1:p1", status: "working", statusSinceUnixMs: base + 1_000 }],
      new Set(["mac-1"]),
      base + 1_000,
    );
    const backToIdle = reconcileInboxTriage(
      duringWork,
      [{ hostId: "mac-1", paneId: "w1:p1", status: "idle", statusSinceUnixMs: base + 2_000 }],
      new Set(["mac-1"]),
      base + 2_000,
    );

    const undoneAfterWork = applyTriageUndo(
      backToIdle,
      settleUndo,
      base + 3_000,
      [{ hostId: "mac-1", paneId: "w1:p1", status: "idle", statusSinceUnixMs: base + 2_000 }],
      new Set(["mac-1"]),
    );
    expect(undoneAfterWork).not.toBeNull();
    expect(undoneAfterWork!.snoozed[k1]).toBeUndefined();
    expect(undoneAfterWork!.settled[k1]).toBeUndefined();

    // Control check: when NO intervening work occurred, Undo settle cleanly restores the prior untilReply snooze.
    const untouchedIdle = reconcileInboxTriage(
      settled,
      [{ hostId: "mac-1", paneId: "w1:p1", status: "idle", statusSinceUnixMs: base, completionSeq: 1 }],
      new Set(["mac-1"]),
      base + 1_000,
    );
    const undoneClean = applyTriageUndo(
      untouchedIdle,
      settleUndo,
      base + 1_500,
      [{ hostId: "mac-1", paneId: "w1:p1", status: "idle", statusSinceUnixMs: base, completionSeq: 1 }],
      new Set(["mac-1"]),
    );
    expect(undoneClean!.snoozed[k1]?.kind).toBe("untilReply");
    expect(undoneClean!.settled[k1]).toBeUndefined();

    // (b) settle -> Mark Unread on SAME pane -> Undo settle -> unread mark is preserved!
    const settledB = settlePane(emptyInboxTriageState, k2, base + 500, activityMarkerOf("done", base));
    const settleUndoB = recordTriageUndo(null, "settle", k2, "Codex", emptyInboxTriageState, base + 500, undefined, settledB);
    const markedUnreadB = markUnreadPane(settledB, k2);

    const undoneB = applyTriageUndo(markedUnreadB, settleUndoB, base + 2_000);
    expect(undoneB).not.toBeNull();
    expect(undoneB!.markedUnread[k2]).toBe(true);
    expect(undoneB!.settled[k2]).toBeUndefined();
  });

  it("reads decoded wire completionSeq directly (without timestamps or last_completed_turn) to wake untilReply on 3 -> 4", () => {
    const wireSnapshot = (completionSeq: number) =>
      decodeSessionTopology({
        version: "0.9.5",
        protocol: 22,
        workspaces: [
          {
            workspace_id: "w1",
            number: 1,
            label: "App",
            focused: true,
            pane_count: 1,
            tab_count: 1,
            active_tab_id: "w1:t1",
            agent_status: "done",
          },
        ],
        tabs: [
          {
            tab_id: "w1:t1",
            workspace_id: "w1",
            number: 1,
            label: "main",
            focused: true,
            pane_count: 1,
            agent_status: "done",
          },
        ],
        panes: [
          {
            pane_id: "w1:p1",
            terminal_id: "term-1",
            workspace_id: "w1",
            tab_id: "w1:t1",
            focused: true,
            cwd: "/code/app",
            agent: "claude",
            agent_status: "done",
            revision: 1,
          },
        ],
        layouts: [],
        agents: [
          {
            pane_id: "w1:p1",
            agent: "claude",
            agent_status: "done",
            completion_seq: completionSeq,
          },
        ],
      });

    const snap3 = wireSnapshot(3);
    const seq3 = agentCompletionSeq(snap3.agents[0]);
    expect(seq3).toBe(3);

    // Snooze untilReply with no timestamps and no last_completed_turn, only decoded completionSeq = 3.
    const marker = activityMarkerOf("done", undefined);
    let state = snoozePane(emptyInboxTriageState, k1, "untilReply", base, marker, seq3);

    // Still at completion_seq: 3 -> remains snoozed.
    state = reconcileInboxTriage(
      state,
      [{ hostId: "mac-1", paneId: "w1:p1", status: "done", completionSeq: seq3 }],
      new Set(["mac-1"]),
      base + 2_000,
    );
    expect(state.snoozed[k1]).toBeDefined();

    // Next decoded wire snapshot carries completion_seq: 4 (still no timestamps, no last_completed_turn) -> wakes!
    const snap4 = wireSnapshot(4);
    const seq4 = agentCompletionSeq(snap4.agents[0]);
    expect(seq4).toBe(4);

    state = reconcileInboxTriage(
      state,
      [{ hostId: "mac-1", paneId: "w1:p1", status: "done", completionSeq: seq4 }],
      new Set(["mac-1"]),
      base + 5_000,
    );
    expect(state.snoozed[k1]).toBeUndefined();

    // Also accepts WideInt bigint completionSeq directly.
    expect(agentCompletionSeq({ completionSeq: 9n })).toBe(9);
  });

  it("round-trips state (including untilReply completionSeq and sawWorking) through storage", () => {
    const storage = memoryStorage();
    let state = snoozePane(emptyInboxTriageState, k1, "untilReply", base, "working|100", 5);
    state = settlePane(state, k2, base, "done|100");
    state = markUnreadPane(state, triageKey("mac-2", "p3"));

    saveInboxTriage(storage, state);
    expect(loadInboxTriage(storage)).toEqual(state);

    storage.setItem(inboxTriageStorageKey, "{broken json");
    expect(loadInboxTriage(storage)).toEqual(emptyInboxTriageState);
    expect(decodeInboxTriage({ snoozed: { badKey: { kind: "until", untilMs: 123 } } })).toEqual(emptyInboxTriageState);
  });

  it("targets the actual .row-w wrapper in qol.css and resets nested .row-pin positioning", () => {
    const qolCss = readFileSync(new URL("../src/renderer/styles/qol.css", import.meta.url), "utf8");
    expect(qolCss).toContain(".row-w:hover .qol-row-acts");
    expect(qolCss).toContain(".row-w:focus-within .qol-row-acts");
    expect(qolCss).not.toContain(".row-wrap");
    expect(qolCss).toMatch(/\.qol-row-acts\s*>\s*\.row-pin\s*\{[\s\S]*position:\s*static/);
  });
});
