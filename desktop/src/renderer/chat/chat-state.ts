// The page's side of Chat: the latest update from the main process for each
// pane this window follows, and your pending bubbles (src/shared/chat/pending.ts),
// renderer-wide so a bubble survives switching panes and tabs.

import type { ChatUpdateEvent, HerdrDesktopBridge, HostView, SendCheck, SendReceipt } from "../../shared/ipc-contract";
import type { ChatTimeline, ChatTurn } from "../../shared/chat/model";
import { applyTailPatch, reuseChatTurnItems, sameChatTurn, type ChatTailPatch } from "../../shared/chat/shelf";
import { sendProofBoundMs, unsettledTexts } from "../../shared/claude-screen";
import { PendingBackstop, PendingMessages, sentAttachments, type PaneScope } from "../../shared/chat/pending";
import { sendTimes } from "../speed-watches";
import type { UnprovedSend } from "../../shared/drafts";
import { draftKey } from "../components/composer-drafts";
import { agentPicks, turnAnchor } from "../components/agent-picks";
import { armedStops } from "../components/agent-stop";
import { handoffStore } from "../handoff/handoff-state";

export const pendingMessages = new PendingMessages();
/** No bubble says "Queued" until restart. */
export const pendingBackstop = new PendingBackstop(pendingMessages);
// A send that failed started no turn, so a stop armed for it goes.
pendingMessages.onFailed((id) => armedStops.cancelSend(id));
export const subscribePending = (onChange: () => void): (() => void) => pendingMessages.subscribe(onChange);
// A timed send ends as its bubble settles or goes (speed-watches.ts): looked at only while one is timed.
pendingMessages.subscribe(() => {
  if (sendTimes.busy) sendTimes.changed((id) => pendingMessages.item(id), (id) => pendingMessages.wasSettled(id), (id) => pendingMessages.wasTakenBack(id));
});

/** Whether a message carries pictures or files (a picture message keeps its own timing). */
function carriesAttachments(text: string): boolean {
  return sentAttachments(text).count > 0;
}

/**
 * The page's side of main's kept copies of picture messages past their Return (drafts.json `unproved`): each bubble
 * the transcript settles, or that is put back, dismissed or taken back, releases its copy and ends main's check (a
 * receipt that comes after the transcript settled its bubble too); each copy is told where its session's transcript
 * stood when it went (its bubble's baseline), so after a reload or a start its bubble (restoreUnproved) settles only
 * by its own message; one brought back whose message the transcript Chat reads cannot tell is looked for in its
 * session's file by main (pending.ts `onLook`).
 */
export function attachSendKeeping(bridge: Pick<HerdrDesktopBridge, "unprovedRelease" | "sendCheckEnd" | "unprovedHistory" | "unprovedLook">): () => void {
  const offReleased = pendingMessages.onReleased((item) => {
    if (item.kept !== undefined) void bridge.unprovedRelease?.(item.kept).catch(() => undefined);
    if (item.check !== undefined) void bridge.sendCheckEnd?.(item.check).catch(() => undefined);
  });
  const offHistory = pendingMessages.onHistory((kept, anchor) => {
    void bridge.unprovedHistory?.(kept, anchor).catch(() => undefined);
  });
  // A bubble brought back whose own message the followed transcript cannot tell: main's look answers it (a failed
  // look is one that found nothing). A bridge without the look asks nothing: the bubble stays as it was.
  const look = bridge.unprovedLook;
  const offLook =
    look === undefined
      ? () => undefined
      : pendingMessages.onLook((items) => {
          void look(items.map((item) => item.kept)).then(
            (counts) => pendingMessages.lookAnswered(items.map((item, at) => ({ id: item.id, count: Array.isArray(counts) && typeof counts[at] === "number" ? counts[at] : 0 }))),
            () => pendingMessages.lookAnswered(items.map((item) => ({ id: item.id, count: 0 }))),
          );
        });
  return () => {
    offReleased();
    offHistory();
    offLook();
  };
}

/**
 * Main's kept copies at launch (`add`): each comes back as its bubble, never into the composer; one still checking
 * turns "could not confirm" at its bound unless main's word comes first. Each time main's drafts change (`add` false):
 * main's newer word for the bubbles shown only (a send whose receipt is still on its way is never shown twice).
 */
export function restoreUnproved(entries: readonly UnprovedSend[], add = true, now: () => number = Date.now, wait: (ms: number) => Promise<void> = realWait): void {
  for (const restored of pendingMessages.restore(entries, now(), add)) {
    void wait(Math.max(0, restored.boundAt - now())).then(() => pendingMessages.unconfirmed(restored.id));
  }
}

/** Wire shape of `ChatUpdateEvent` carrying an optional incremental tail patch or full-snapshot epoch. */
export type ChatUpdateWireEvent = ChatUpdateEvent & {
  readonly tailPatch?: ChatTailPatch;
  readonly tailEpoch?: string;
};

/** Last 8 visited panes retained in renderer memory for 0 ms frame-0 paints on switch-back. */
export const rendererSnapshotLimit = 8;

/** Cooldown before retrying a dropped or raced tailPatch resync request. */
export const resyncRetryMs = 2_000;

interface PaneRunIdentity {
  readonly hostId: string;
  readonly paneId: string;
  readonly connection: number | undefined;
  readonly generation: number;
  readonly running: boolean;
  readonly terminalID: string;
  readonly agentKind: string;
  readonly session: string;
  readonly cwd: string;
}

interface RetainedSnapshot {
  readonly event: ChatUpdateEvent;
  readonly identity: string | null;
}

const paneIdentityKey = (id: PaneRunIdentity): string =>
  `${id.connection ?? ""}|${id.generation}|${id.running ? 1 : 0}|${id.terminalID}|${id.agentKind}|${id.session}|${id.cwd}`;

const epochKeyOf = (paneKey: string, follow: number | undefined): string => `${paneKey}\n${follow ?? ""}`;

/**
 * Preserves object identity for unchanged turns (and unchanged items within a growing turn) when a new timeline
 * arrives over IPC, so memoized Turn and ItemRow components skip re-rendering and markdown parsing while streaming.
 */
export function reuseUnchangedTurns(previous: ChatTimeline | null, next: ChatTimeline): ChatTimeline {
  if (previous === null || previous === next || previous.turns.length === 0 || next.turns.length === 0) return next;
  const prevById = new Map<string, ChatTurn>();
  for (const turn of previous.turns) prevById.set(turn.id, turn);
  let changed = false;
  let allSameAsPrevious = previous.turns.length === next.turns.length;
  const turns = next.turns.map((turn, index) => {
    const old = prevById.get(turn.id);
    if (old !== undefined && sameChatTurn(old, turn)) {
      if (old !== turn) changed = true;
      if (allSameAsPrevious && previous.turns[index] !== old) allSameAsPrevious = false;
      return old;
    }
    allSameAsPrevious = false;
    if (old !== undefined) {
      const reconciled = reuseChatTurnItems(old, turn);
      if (reconciled !== turn) changed = true;
      return reconciled;
    }
    return turn;
  });
  if (allSameAsPrevious) return { ...next, turns: previous.turns };
  return changed ? { ...next, turns } : next;
}

/**
 * The newest update for each pane whose Chat shows (one, or each tile's), plus an 8-pane LRU of
 * recently visited live timelines so switching back paints on frame 0 with zero blank flash.
 * Only the Chats followed now accept incoming IPC updates; late updates from an earlier follow are dropped.
 */
export class ChatUpdates {
  private current: ChatUpdateEvent | null = null;
  private readonly panes = new Map<string, ChatUpdateEvent>();
  /** LRU of the last `snapshotLimit` visited live non-empty pane snapshots (oldest first), by draftKey. */
  private readonly retained = new Map<string, RetainedSnapshot>();
  /** Last applied full-snapshot or tail-patch epoch per `(paneKey, follow)` key, for prefix validation. */
  private readonly epochs = new Map<string, string>();
  /** Timestamp (ms) of the last resync request per `(paneKey, follow)` so dropped resyncs retry after cooldown. */
  private readonly pendingResync = new Map<string, number>();
  /** Active chat slot per `(paneKey, follow)` key so resync requests pass the exact slot. */
  private readonly followSlots = new Map<string, string | undefined>();
  /** Last observed connection generation per host, to evict snapshots on reconnect. */
  private readonly hostConnections = new Map<string, number | undefined>();
  /** Last observed pane run identity (connection, generation, terminal, agent kind, session, cwd) per pane key. */
  private readonly paneRuns = new Map<string, PaneRunIdentity>();
  /** The pane's follows on screen now (one in practice: a window shows a pane once), by draftKey. */
  private readonly follows = new Map<string, Set<number>>();
  private generation = 0;
  private readonly listeners = new Set<() => void>();
  private attached: (() => void) | null = null;
  private hostsAttached: (() => void) | null = null;
  private resyncHandler: ((hostId: string, paneId: string, follow: number | undefined, slot?: string) => void) | null = null;

  constructor(
    private readonly snapshotLimit: number = rendererSnapshotLimit,
    private readonly now: () => number = Date.now,
  ) {}

  /** Registers the handler invoked when a compact tailPatch fails validation and requires a full snapshot resync. */
  setResyncHandler(handler: ((hostId: string, paneId: string, follow: number | undefined, slot?: string) => void) | null): void {
    this.resyncHandler = handler;
  }

  private currentIdentity(key: string): string | null {
    const run = this.paneRuns.get(key);
    return run === undefined ? null : paneIdentityKey(run);
  }

  private clearEpochsForPane(key: string): void {
    const prefix = `${key}\n`;
    for (const eKey of Array.from(this.epochs.keys())) {
      if (eKey.startsWith(prefix)) this.epochs.delete(eKey);
    }
    for (const eKey of Array.from(this.pendingResync.keys())) {
      if (eKey.startsWith(prefix)) this.pendingResync.delete(eKey);
    }
  }

  private clearPaneState(key: string): boolean {
    let changed = false;
    if (this.panes.delete(key)) changed = true;
    if (this.retained.delete(key)) changed = true;
    if (this.current !== null && draftKey(this.current.hostId, this.current.paneId) === key) {
      this.current = null;
      changed = true;
    }
    this.clearEpochsForPane(key);
    return changed;
  }

  /** The newest update of any pane. */
  get(): ChatUpdateEvent | null {
    return this.current;
  }

  /** The newest update for the pane (or its retained frame-0 LRU snapshot), or null. */
  forPane(hostId: string, paneId: string): ChatUpdateEvent | null {
    const key = draftKey(hostId, paneId);
    const live = this.panes.get(key);
    if (live !== undefined) return live;
    const cached = this.retained.get(key);
    if (cached === undefined) return null;
    const expected = this.currentIdentity(key);
    if (expected !== null && cached.identity !== null && cached.identity !== expected) return null;
    return cached.event;
  }

  /** Keys currently retained in the frame-0 LRU snapshot map, oldest first (tests/diagnostics). */
  retainedKeys(): readonly string[] {
    return Array.from(this.retained.keys());
  }

  /** A Chat of the pane comes on screen: its generation, passed to openChat and echoed on its updates. */
  follow(hostId: string, paneId: string, slot?: string): number {
    this.generation += 1;
    const key = draftKey(hostId, paneId);
    const follows = this.follows.get(key) ?? new Set<number>();
    follows.add(this.generation);
    this.follows.set(key, follows);
    this.followSlots.set(epochKeyOf(key, this.generation), slot === "" ? undefined : slot);
    const cached = this.retained.get(key);
    if (cached !== undefined) {
      // Refresh LRU recency on revisit.
      this.retained.delete(key);
      this.retained.set(key, cached);
    }
    return this.generation;
  }

  /** That Chat left the screen: active follow ends; any live non-empty timeline stays in the 8-pane LRU. */
  unfollow(hostId: string, paneId: string, follow: number): void {
    const key = draftKey(hostId, paneId);
    const eKey = epochKeyOf(key, follow);
    this.epochs.delete(eKey);
    this.pendingResync.delete(eKey);
    this.followSlots.delete(eKey);
    const follows = this.follows.get(key);
    if (follows === undefined || !follows.delete(follow) || follows.size > 0) return;
    this.follows.delete(key);
    this.panes.delete(key);
    if (this.current !== null && draftKey(this.current.hostId, this.current.paneId) === key) this.current = null;
  }

  /** Whether a Chat of the pane is on screen. */
  followed(hostId: string, paneId: string): boolean {
    return this.follows.has(draftKey(hostId, paneId));
  }

  /** Evicts all active and retained snapshots for a host (disconnect, removal, or reconnect). */
  evictHost(hostId: string): void {
    const keys = new Set<string>();
    for (const [key, entry] of this.panes) if (entry.hostId === hostId) keys.add(key);
    for (const [key, entry] of this.retained) if (entry.event.hostId === hostId) keys.add(key);
    let changed = false;
    for (const key of keys) {
      if (this.clearPaneState(key)) changed = true;
    }
    if (this.current !== null && this.current.hostId === hostId) {
      this.current = null;
      changed = true;
    }
    for (const [key, run] of Array.from(this.paneRuns)) {
      if (run.hostId === hostId) this.paneRuns.delete(key);
    }
    this.hostConnections.delete(hostId);
    if (changed) this.notify();
  }

  /** Evicts a single pane's active and retained snapshot (pane closed or session cleared/replaced). */
  evictPane(hostId: string, paneId: string): void {
    const key = draftKey(hostId, paneId);
    const changed = this.clearPaneState(key);
    if (changed) this.notify();
  }

  /** Drops all retained snapshots (tests or full reset). */
  clearSnapshots(): void {
    const had = this.retained.size > 0;
    this.retained.clear();
    this.epochs.clear();
    this.pendingResync.clear();
    this.hostConnections.clear();
    this.paneRuns.clear();
    if (had) this.notify();
  }

  private requestResync(hostId: string, paneId: string, follow: number | undefined, force = false): void {
    const key = draftKey(hostId, paneId);
    const eKey = epochKeyOf(key, follow);
    const at = this.now();
    const pendingAt = this.pendingResync.get(eKey);
    if (!force && pendingAt !== undefined && at - pendingAt < resyncRetryMs) return;
    this.pendingResync.set(eKey, at);
    this.resyncHandler?.(hostId, paneId, follow, this.followSlots.get(eKey));
  }

  /**
   * Reconciles active and retained snapshots against the latest host list: evicts on host disconnect/removal,
   * connection change, pane removal, or agent run/session replacement (including null-session runs) so stale
   * data never leaks across panes or runs.
   */
  observeHosts(hosts: readonly Pick<HostView, "id" | "state" | "topology" | "connection">[]): void {
    const byId = new Map<string, Pick<HostView, "id" | "state" | "topology" | "connection">>();
    for (const host of hosts) byId.set(host.id, host);
    let changed = false;
    const resyncPanes = new Map<string, { readonly hostId: string; readonly paneId: string }>();

    const trackedHosts = new Set<string>(this.hostConnections.keys());
    for (const entry of this.panes.values()) trackedHosts.add(entry.hostId);
    for (const entry of this.retained.values()) trackedHosts.add(entry.event.hostId);
    for (const run of this.paneRuns.values()) trackedHosts.add(run.hostId);

    for (const hostId of trackedHosts) {
      const host = byId.get(hostId);
      const prevConn = this.hostConnections.get(hostId);
      const connChanged = host !== undefined && prevConn !== undefined && host.connection !== undefined && prevConn !== host.connection;
      if (host === undefined || host.state !== "connected" || connChanged) {
        const keys = new Map<string, string>();
        for (const [key, entry] of this.panes) if (entry.hostId === hostId) keys.set(key, entry.paneId);
        for (const [key, entry] of this.retained) if (entry.event.hostId === hostId) keys.set(key, entry.event.paneId);
        for (const [key, paneId] of keys) {
          if (this.clearPaneState(key)) changed = true;
          if (host !== undefined && host.state === "connected" && connChanged && this.follows.has(key)) {
            resyncPanes.set(key, { hostId, paneId });
          }
        }
        if (this.current !== null && this.current.hostId === hostId) {
          this.current = null;
          changed = true;
        }
        for (const [key, run] of Array.from(this.paneRuns)) {
          if (run.hostId === hostId) this.paneRuns.delete(key);
        }
        if (host === undefined || host.state !== "connected") this.hostConnections.delete(hostId);
      }
    }

    for (const host of hosts) {
      if (host.state !== "connected") continue;
      if (host.connection !== undefined) this.hostConnections.set(host.id, host.connection);
      if (host.topology === null) continue;
      const livePanes = new Set<string>();
      for (const pane of host.topology.panes) {
        livePanes.add(pane.paneID);
        const key = draftKey(host.id, pane.paneID);
        const liveAgent = host.topology.agents.find((agent) => agent.paneID === pane.paneID && agent.archived === undefined);
        const running = liveAgent !== undefined;
        const terminalID = liveAgent?.terminalID ?? pane.terminalID ?? "";
        const agentKind = liveAgent?.agent ?? "";
        const sessionInfo = liveAgent?.agentSession ?? liveAgent?.coreFound;
        const session = sessionInfo === undefined ? "" : `${sessionInfo.source}|${sessionInfo.agent}|${sessionInfo.kind}|${sessionInfo.value}`;
        const cwd = session === "" ? (liveAgent?.cwd ?? pane.cwd ?? "") : "";
        const prev = this.paneRuns.get(key);
        let generation = prev?.generation ?? 1;
        if (prev !== undefined) {
          const changedRun =
            prev.connection !== host.connection ||
            prev.running !== running ||
            prev.terminalID !== terminalID ||
            prev.agentKind !== agentKind ||
            prev.session !== session ||
            (session === "" && prev.cwd !== cwd);
          if (changedRun) {
            generation = prev.generation + 1;
            if (this.clearPaneState(key)) changed = true;
            if (this.follows.has(key)) resyncPanes.set(key, { hostId: host.id, paneId: pane.paneID });
          }
        }
        const nextRun: PaneRunIdentity = {
          hostId: host.id,
          paneId: pane.paneID,
          connection: host.connection,
          generation,
          running,
          terminalID,
          agentKind,
          session,
          cwd,
        };
        this.paneRuns.set(key, nextRun);
        const retained = this.retained.get(key);
        const expected = paneIdentityKey(nextRun);
        if (retained !== undefined && retained.identity !== null && retained.identity !== expected) {
          if (this.clearPaneState(key)) changed = true;
          if (this.follows.has(key)) resyncPanes.set(key, { hostId: host.id, paneId: pane.paneID });
        }
      }
      const removedKeys = new Set<string>();
      for (const [key, entry] of this.panes) if (entry.hostId === host.id && !livePanes.has(entry.paneId)) removedKeys.add(key);
      for (const [key, entry] of this.retained) if (entry.event.hostId === host.id && !livePanes.has(entry.event.paneId)) removedKeys.add(key);
      for (const [key, run] of this.paneRuns) if (run.hostId === host.id && !livePanes.has(run.paneId)) removedKeys.add(key);
      for (const key of removedKeys) {
        if (this.clearPaneState(key)) changed = true;
        this.paneRuns.delete(key);
        resyncPanes.delete(key);
      }
    }

    if (changed) this.notify();
    for (const [key, target] of resyncPanes) {
      const activeFollows = this.follows.get(key);
      if (activeFollows === undefined) continue;
      for (const follow of activeFollows) {
        this.pendingResync.delete(epochKeyOf(key, follow));
        this.requestResync(target.hostId, target.paneId, follow, true);
      }
    }
  }

  private retainSnapshot(key: string, event: ChatUpdateEvent): void {
    if (this.snapshotLimit <= 0) return;
    if (event.cleared !== undefined || event.state.status === "unavailable") {
      this.retained.delete(key);
      return;
    }
    if (event.state.status !== "live" || event.timeline.turns.length === 0) return;
    const identity = this.currentIdentity(key);
    const existing = this.retained.get(key);
    const snapshot: RetainedSnapshot =
      existing !== undefined && existing.event.timeline === event.timeline && existing.identity === identity
        ? existing
        : {
            event: { hostId: event.hostId, paneId: event.paneId, state: { status: "live" }, timeline: event.timeline },
            identity,
          };
    this.retained.delete(key);
    this.retained.set(key, snapshot);
    while (this.retained.size > this.snapshotLimit) {
      const oldest = this.retained.keys().next().value;
      if (oldest === undefined) break;
      this.retained.delete(oldest);
      if (!this.follows.has(oldest)) this.clearEpochsForPane(oldest);
    }
  }

  private notify(): void {
    for (const listener of Array.from(this.listeners)) listener();
  }

  /**
   * Whether the pane's own Chat on screen says its session's transcript was not found (ChatView's notFound line): a
   * session named whose file is not written yet (Pi, Claude Code before their first message). False for a Chat not
   * on screen, loading, live, or unavailable for another reason.
   */
  transcriptNotFound(hostId: string, paneId: string): boolean {
    if (!this.followed(hostId, paneId)) return false;
    const state = this.forPane(hostId, paneId)?.state;
    return state?.status === "unavailable" && state.reason === "notFound";
  }

  /** A live event is for a Chat followed now (and from that follow, when it says), as an update is. */
  accepts(event: Pick<ChatUpdateEvent, "hostId" | "paneId" | "follow">): boolean {
    return this.takes(event);
  }

  /** Whether the update is for a Chat followed now (and from that follow, when it says). */
  private takes(event: Pick<ChatUpdateEvent, "hostId" | "paneId" | "follow">): boolean {
    const follows = this.follows.get(draftKey(event.hostId, event.paneId));
    return follows !== undefined && (event.follow === undefined || follows.has(event.follow));
  }

  subscribe = (listener: () => void): (() => void) => {
    this.listeners.add(listener);
    return () => this.listeners.delete(listener);
  };

  /** Receives one update from main (applying incremental tail patches or full snapshots). */
  receive(rawEvent: ChatUpdateWireEvent): void {
    if (!this.takes(rawEvent)) return;
    const key = draftKey(rawEvent.hostId, rawEvent.paneId);
    const eKey = epochKeyOf(key, rawEvent.follow);
    const previous = this.panes.get(key) ?? this.forPane(rawEvent.hostId, rawEvent.paneId);
    const { tailPatch, tailEpoch, ...baseEvent } = rawEvent;
    let timeline: ChatTimeline;
    if (tailPatch !== undefined) {
      const patched = applyTailPatch(previous?.timeline ?? null, this.epochs.get(eKey), tailPatch);
      if (patched !== null) {
        timeline = patched;
        this.epochs.set(eKey, tailPatch.epoch);
        this.pendingResync.delete(eKey);
      } else if (baseEvent.timeline.turns.length > 0) {
        // Mismatch with a fallback full timeline present: replace cleanly.
        timeline = reuseUnchangedTurns(previous?.timeline ?? null, baseEvent.timeline);
        if (typeof tailEpoch === "string" && tailEpoch.length > 0) this.epochs.set(eKey, tailEpoch);
        else this.epochs.delete(eKey);
        this.pendingResync.delete(eKey);
      } else {
        // Mismatched compact patch (e.g. dropped IPC message): preserve current state and trigger a full resync.
        this.epochs.delete(eKey);
        this.requestResync(rawEvent.hostId, rawEvent.paneId, rawEvent.follow);
        return;
      }
    } else {
      timeline = reuseUnchangedTurns(previous?.timeline ?? null, baseEvent.timeline);
      if (typeof tailEpoch === "string" && tailEpoch.length > 0) this.epochs.set(eKey, tailEpoch);
      else this.epochs.delete(eKey);
      this.pendingResync.delete(eKey);
    }
    const nextEvent: ChatUpdateEvent = timeline === baseEvent.timeline && tailPatch === undefined && tailEpoch === undefined ? baseEvent : { ...baseEvent, timeline };
    this.current = nextEvent;
    this.panes.set(key, nextEvent);
    this.retainSnapshot(key, nextEvent);
    // While the pane's conversation shows cleared, its rows under the cleared line (`feed`) still prove the bubbles.
    pendingMessages.observe(key, nextEvent.feed ?? nextEvent.timeline, nextEvent.state.status === "live", newestAtHand(nextEvent), nextEvent.cleared ?? null);
    // The Model and Effort chips' values, and the turn a confirmed pick's quiet line goes in.
    // Unread loading snapshots carry empty settings before the first real file read completes: withhold them so
    // Compact preserves an unknown baseline (or retains its last real in-scope position).
    const settingsForPicks = nextEvent.state.status === "loading" ? null : (nextEvent.settings ?? null);
    agentPicks.receive(key, settingsForPicks, turnAnchor(nextEvent.timeline.turns));
    // The Grok session Chat follows, for the Resume chip once the agent leaves.
    if (nextEvent.followed !== undefined) handoffStore.life.followed(nextEvent.hostId, nextEvent.paneId, nextEvent.followed);
    this.notify();
  }

  /** Listens to the main process once for the page's life. */
  attach(bridge: HerdrDesktopBridge): void {
    if (this.attached !== null) return;
    if (this.resyncHandler === null && typeof bridge.openChat === "function") {
      this.resyncHandler = (hostId, paneId, follow, slot) => {
        void Promise.resolve(bridge.openChat(hostId, paneId, slot, follow)).catch(() => undefined);
      };
    }
    this.attached = bridge.onChatUpdate((event) => this.receive(event as ChatUpdateWireEvent));
    if (this.hostsAttached === null && typeof bridge.onHostsChanged === "function") {
      this.hostsAttached = bridge.onHostsChanged((hosts) => this.observeHosts(hosts));
    }
  }
}

export const chatUpdates = new ChatUpdates();

/**
 * The update's timeline has the transcript's newest rows at hand: live, read to the transcript's end (`caughtUp`), not
 * the launch cache still on show before its hand-over (`catchingUp`), and no newer rows waiting outside the window
 * (`newerWaiting`, after Load earlier). Only such a timeline tells that nothing answered a send (pending.ts
 * `unansweredSend`).
 */
export function newestAtHand(event: Pick<ChatUpdateEvent, "state" | "timeline" | "caughtUp" | "catchingUp">): boolean {
  return event.state.status === "live" && event.caughtUp === true && event.catchingUp !== true && !event.timeline.newerWaiting;
}

/**
 * Your sends from this Mac's box, counted per pane:
 * each one that adds a row (a message, pictures, a typed / command's row)
 * takes that pane's Chat to its end, following again, wherever you were
 * scrolled. Per pane, so a send in another tile does not move this one.
 */
export class ChatSends {
  private readonly counts = new Map<string, number>();
  private readonly listeners = new Set<() => void>();

  subscribe = (listener: () => void): (() => void) => {
    this.listeners.add(listener);
    return () => this.listeners.delete(listener);
  };

  /** How many sends the pane's box has made (0 before the first). */
  count(key: string): number {
    return this.counts.get(key) ?? 0;
  }

  /** You sent from the pane's box. */
  sent(key: string): void {
    this.counts.set(key, this.count(key) + 1);
    for (const listener of Array.from(this.listeners)) listener();
  }
}

export const chatSends = new ChatSends();

/** What follows a Send whose receipt names a check (a picture message to Claude Code). */
export interface SendFollow {
  /** The check's outcome by its id (the bridge's sendCheck); absent: an older bridge, so the receipt is the word. */
  readonly check?: (checkId: string) => Promise<SendCheck | null>;
  /** Waits `ms` (the bound; tests drive it). */
  readonly wait?: (ms: number) => Promise<void>;
}

function realWait(ms: number): Promise<void> {
  return new Promise((resolve) => setTimeout(resolve, ms));
}

/**
 * Sends through the main process's Send rule; an agent pane's message shows at
 * once as a pending bubble, which goes when the transcript has it (or at once
 * when the send fails: the box keeps the text and its note).
 *
 * Resolves as soon as the keys and the Return went (so the composer empties then, its chips too). A receipt that
 * names a check keeps the bubble sending (past its Return: Esc's take-back may try it) until the check's outcome:
 * `taken` delivers it; `stillInBox` turns it "still in the terminal's box"; `unknown` (or no outcome) leaves it
 * sending. The bound (`sendProofBoundMs`) runs on its own clock from the receipt, raced against the check: once it
 * passes with the transcript not settling it, the bubble says Adari could not confirm it, and a later answer applies
 * only while the bubble is still there. Nothing is put back on the app's own word once the keys went.
 */
export function sendWithPending(
  /** `unsettled`: the texts of the pane's other bubbles the transcript has not settled, as they were before this one. */
  send: (hostId: string, paneId: string, text: string, unsettled: readonly string[]) => Promise<SendReceipt | void>,
  hostId: string,
  paneId: string,
  text: string,
  isAgent: boolean,
  scope: PaneScope | null = null,
  now: () => number = Date.now,
  /** The pane's own Chat said its transcript was not found as it went (chatUpdates.transcriptNotFound). */
  noTranscript = false,
  follow: SendFollow = {},
  /** The pane's agent kind: a `!` line to Claude Code is a shell line (pending.ts `shellCommand`). */
  kind: string | null = null,
): Promise<void> {
  // The bubbles the transcript has not settled, before this one's: only theirs may show as Claude Code's placeholder.
  // A shell line never waits in Claude Code's box, so never one of them.
  const unsettled = isAgent ? unsettledTexts(pendingMessages.forPane(draftKey(hostId, paneId)).filter((item) => item.shell === undefined)) : [];
  // A text message's timing (speed-watches.ts), begun before its bubble; one with pictures or files is not timed here.
  const timing = isAgent && !carriesAttachments(text) ? sendTimes.start(kind) : null;
  const id = isAgent ? pendingMessages.add(draftKey(hostId, paneId), text, now(), scope, noTranscript, kind) : null;
  if (id !== null) sendTimes.track(timing, id, draftKey(hostId, paneId), pendingMessages.item(id)?.shell !== undefined);
  return send(hostId, paneId, text, unsettled).then(
    (receipt) => {
      if (id === null) return;
      sendTimes.wrote(id);
      const checkId = receipt?.check ?? null;
      if (checkId === null || follow.check === undefined) {
        pendingMessages.delivered(id);
        return;
      }
      pendingMessages.typed(id, { check: checkId, kept: receipt?.kept ?? null });
      void followCheck(id, follow.check(checkId), follow.wait ?? realWait);
    },
    (failure: unknown) => {
      if (id !== null) {
        sendTimes.failed(id);
        pendingMessages.failed(id);
      }
      throw failure;
    },
  );
}

/**
 * The check's outcome for bubble `id` against the bound, which starts at the receipt on its own clock: a check that
 * never answers still ends in "could not confirm" at the bound; an answer after it applies only while the bubble is
 * still there (pending.checked).
 */
async function followCheck(id: string, checked: Promise<SendCheck | null>, wait: (ms: number) => Promise<void>): Promise<void> {
  const answer = checked.catch((): null => null);
  const bound = wait(sendProofBoundMs).then((): "bound" => "bound");
  const first = await Promise.race([answer, bound]);
  if (first === "taken" || first === "stillInBox") {
    pendingMessages.checked(id, first);
    return;
  }
  if (first !== "bound") await bound;
  pendingMessages.unconfirmed(id);
  if (first !== "bound") return;
  const late = await answer;
  if (late === "taken" || late === "stillInBox") pendingMessages.checked(id, late);
}
