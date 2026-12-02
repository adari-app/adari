// A picture message sent while Claude Code works and absorbed mid-turn (queued-picture-settle.test.ts has its lines)
// leaves a kept copy in drafts.json while it waits. That copy never comes back as a "Sent" bubble at the bottom for a
// message the transcript already holds: after an app start whose Chat reads only the tail (a compaction and more turns
// since, so neither its baseline item nor its own line is read), main looks for its record in the session's file
// (kept-look.ts) before the bubble shows; found, the copy is released and no bubble shows; not found with a later turn,
// it says Adari could not confirm it, at its place in time, nothing typed or sent again. One still waiting (no later
// turn) comes back as before. Two sends of the same words: one delivery is one bubble's.
// Through the real DraftStore, the real IPC (registerIpc's look, registerDraftsIpc's release), the page's real stores
// and a fake transcript reader. Invented content only; no socket.

const registered = vi.hoisted(() => ({
  handles: new Map<string, (...args: unknown[]) => unknown>(),
  ons: new Map<string, (...args: unknown[]) => void>(),
}));
vi.mock("electron", () => ({
  ipcMain: {
    handle: (channel: string, listener: (...args: unknown[]) => unknown) => registered.handles.set(channel, listener),
    on: (channel: string, listener: (...args: unknown[]) => void) => registered.ons.set(channel, listener),
  },
}));
vi.mock("react", async (importOriginal) => {
  const actual = await importOriginal<typeof import("react")>();
  const { fakeReact } = await import("./support/fake-hooks");
  return { ...actual, ...fakeReact, default: { ...actual, ...fakeReact } };
});

import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

import { DraftStore, MemoryDraftFiles } from "../src/main/drafts";
import { notConfirmedLabel, pendingLabel, placePending } from "../src/shared/chat/pending";
import { IPC } from "../src/shared/ipc-contract";
import { claudePath, FakeTranscriptReader, session } from "./support/chat-lines";
import { absorbed, absorbedTurn, answer, enqueue, head, laterTurns, popAll, queuedCommand, sent, sentAt, text, tl, toolResult, toolUse } from "./support/kept-picture-lines";

const { registerIpc } = await import("../src/main/ipc");
const { registerDraftsIpc } = await import("../src/main/drafts-ipc");
const { APP_ORIGIN } = await import("../src/main/protocol");
const { attachSendKeeping, pendingMessages, restoreUnproved } = await import("../src/renderer/chat/chat-state");

const host = "fixture-host";
const key = `${host}/w1:p1`;
const scope = { terminalID: "t1", session };

const tick = async (): Promise<void> => {
  for (let i = 0; i < 80; i += 1) await Promise.resolve();
};

/**
 * The app as it runs here: main's DraftStore, its look and release on the real IPC (the session's file on `reader`),
 * and the page's stores attached to them.
 */
function app(reader: FakeTranscriptReader, files = new MemoryDraftFiles(), now = () => sentAt) {
  const store = new DraftStore(files, { now, delayMs: 100_000 });
  registerIpc({
    hosts: { backend: (id: string) => (id === host ? { transcripts: () => reader } : null) },
    unproved: { keep: () => null, outcome: () => undefined, find: (id: string) => store.state().unproved?.find((one) => one.id === id) ?? null },
  } as never);
  registerDraftsIpc(store, { agentOf: () => "claude", notify: () => undefined });
  const event = { senderFrame: { url: APP_ORIGIN }, sender: { id: 1, isDestroyed: () => false, send: () => undefined } };
  const looked: string[][] = [];
  const bridge = {
    unprovedRelease: async (id: string) => void (await registered.handles.get(IPC.unprovedRelease)!(event, id)),
    sendCheckEnd: async () => undefined,
    unprovedHistory: async (id: string, anchor: string | null) => void (await registered.handles.get(IPC.unprovedHistory)!(event, id, anchor)),
    unprovedLook: async (ids: readonly string[]) => {
      looked.push([...ids]);
      return (await registered.handles.get(IPC.unprovedLook)!(event, ids)) as number[];
    },
  };
  return { store, bridge, looked };
}

/**
 * Before the restart: Chat showed the turn live, the person sent the picture message (main kept it at its Return and
 * its record proved it), and the page told main where the transcript stood. Returns the kept copy's id.
 */
function sendBefore(m: ReturnType<typeof app>, message = sent, at = sentAt): string {
  pendingMessages.reconcile(new Map([[key, scope]]), () => true);
  pendingMessages.observe(key, tl(head));
  const kept = m.store.keepUnproved({ hostId: host, paneId: "w1:p1", text: message, terminalID: "t1", session })!;
  const id = pendingMessages.add(key, message, at, scope, false, "claude");
  pendingMessages.typed(id, { check: `check-${kept}`, kept });
  m.store.unprovedOutcome(kept, "taken");
  pendingMessages.checked(id, "taken");
  return kept;
}

let detach: (() => void) | null = null;
beforeEach(() => {
  pendingMessages.clear();
  registered.handles.clear();
});
afterEach(() => {
  detach?.();
  detach = null;
});

/** An app start: the page's memory is gone; main's drafts stay. The kept copies come back; Chat reads `lines`. */
async function startWith(m: ReturnType<typeof app>, lines: readonly string[]): Promise<void> {
  detach?.();
  pendingMessages.clear();
  detach = attachSendKeeping(m.bridge);
  restoreUnproved(m.store.state().unproved ?? [], true, () => sentAt + 115 * 60_000, () => new Promise(() => undefined));
  pendingMessages.reconcile(new Map([[key, scope]]), () => true);
  pendingMessages.observe(key, tl(lines), true, true);
  await tick();
}

describe("after an app start, a kept picture message the transcript already holds never shows as a Sent bubble", () => {
  it("compacted and hours later, only the tail read: main finds its record, the copy is released, no bubble", async () => {
    const reader = new FakeTranscriptReader();
    const m = app(reader);
    detach = attachSendKeeping(m.bridge);
    const kept = sendBefore(m);
    // Main kept where the transcript stood: the running tool call, Claude Code's own id.
    expect(m.store.state().unproved?.find((one) => one.id === kept)?.history).toEqual({ anchor: "toolu_1" });
    const tail = laterTurns();
    reader.put(claudePath, text([...head, ...absorbedTurn(), ...tail]), claudePath);
    await startWith(m, tail);
    expect(pendingMessages.forPane(key)).toEqual([]);
    expect(m.store.state().unproved).toBeUndefined();
    expect(m.looked).toEqual([[kept]]);
    // Read backward from the end, and no further than its baseline item's line.
    expect(reader.calls.filter((call) => call.startsWith("read"))).toHaveLength(1);
  });

  it("not found (the queue gave it back, never delivered): could not confirm at its place in time, never Sent again, nothing sent", async () => {
    const reader = new FakeTranscriptReader();
    const m = app(reader);
    detach = attachSendKeeping(m.bridge);
    const kept = sendBefore(m);
    const tail = laterTurns();
    reader.put(claudePath, text([...head, enqueue(sent, 10), popAll(sent, 30), toolResult("r-1", "toolu_1", 50), answer("a-9", "Done.", 60), ...tail]), claudePath);
    await startWith(m, tail);
    const [bubble] = pendingMessages.forPane(key);
    expect(bubble?.state).toBe("unconfirmed");
    expect(pendingLabel(bubble!, false, sentAt)).toBe(notConfirmedLabel);
    // Not at the bottom: before the first turn that began after it went.
    const places = placePending(pendingMessages.forPane(key), tl(tail));
    expect(places.waiting).toEqual([]);
    expect(places.placed.get(0)).toEqual([bubble]);
    // Main's older word (proved) never puts it back at the bottom as Sent; its copy stays for Put back or Dismiss.
    restoreUnproved(m.store.state().unproved ?? [], false);
    expect(pendingMessages.forPane(key).map((one) => one.state)).toEqual(["unconfirmed"]);
    expect(m.store.state().unproved?.map((one) => one.id)).toEqual([kept]);
    expect(pendingMessages.dismiss(bubble!.id)).toBe(true);
    await tick();
    expect(m.store.state().unproved).toBeUndefined();
  });

  it("still waiting at the start (no later turn): its bubble comes back as before, nothing looked for; its line later settles it", async () => {
    const reader = new FakeTranscriptReader();
    const m = app(reader);
    detach = attachSendKeeping(m.bridge);
    const kept = sendBefore(m);
    // A long turn still running: its tail holds neither the baseline item nor the message, and no turn began since.
    const running = Array.from({ length: 4 }, (_, n) => [toolUse(`b-${n}`, `toolu_b${n}`, `make part ${n}`, 200 + n * 20), toolResult(`rb-${n}`, `toolu_b${n}`, 210 + n * 20)]).flat();
    reader.put(claudePath, text([...head, enqueue(sent, 10), ...running]), claudePath);
    await startWith(m, running);
    expect(m.looked).toEqual([]);
    const [bubble] = pendingMessages.forPane(key);
    expect(bubble?.state).toBe("sent");
    expect(placePending(pendingMessages.forPane(key), tl(running)).waiting).toEqual([bubble]);
    // Claude takes it mid-turn: its line is read now (the baseline item still is not): found, released, gone.
    const landed = [...running, absorbed(sent, 300), queuedCommand(sent, 10_000 - 110)];
    reader.put(claudePath, text([...head, enqueue(sent, 10), ...landed]), claudePath);
    pendingMessages.observe(key, tl(landed), true, true);
    await tick();
    expect(pendingMessages.forPane(key)).toEqual([]);
    expect(m.store.state().unproved).toBeUndefined();
    expect(m.looked).toEqual([[kept]]);
  });

  it("two sends of the same words with a picture, one delivered and one still waiting: one bubble", async () => {
    const reader = new FakeTranscriptReader();
    const m = app(reader);
    detach = attachSendKeeping(m.bridge);
    const first = sendBefore(m, sent, sentAt);
    const second = sendBefore(m, sent, sentAt + 5_000);
    // While the app runs: the first settles on its line, the second waits (today's rule).
    expect(pendingMessages.forPane(key)).toHaveLength(2);
    // After a start: the turn still runs, the first one's line in the tail, the second still queued.
    const running = [toolUse("b-0", "toolu_b0", "make part 0", 200), toolResult("rb-0", "toolu_b0", 210), absorbed(sent, 300), queuedCommand(sent, 10_000 - 110)];
    reader.put(claudePath, text([...head, enqueue(sent, 10), enqueue(sent, 15), ...running]), claudePath);
    await startWith(m, running);
    expect(pendingMessages.forPane(key).map((one) => one.kept)).toEqual([second]);
    expect(pendingMessages.forPane(key)[0]?.state).toBe("sent");
    expect(m.store.state().unproved?.map((one) => one.id)).toEqual([second]);
    expect(m.looked).toEqual([[first, second]]);
  });
});

describe("other ways a Sent bubble could outlive its message", () => {
  it("sent in this run, Chat away from the pane while the session grew past what it reads: on its return, found, gone", async () => {
    const reader = new FakeTranscriptReader();
    const m = app(reader);
    detach = attachSendKeeping(m.bridge);
    sendBefore(m);
    // Chat shows another pane meanwhile; back on this one it reads the tail only (its item and its line both before it).
    pendingMessages.unfollow(key);
    const tail = laterTurns();
    reader.put(claudePath, text([...head, ...absorbedTurn(), ...tail]), claudePath);
    pendingMessages.observe(key, tl(tail), true, true);
    await tick();
    expect(pendingMessages.forPane(key)).toEqual([]);
    expect(m.store.state().unproved).toBeUndefined();
  });

  it("brought back with no item kept (the page never saw the transcript live before the start): found by the time alone", async () => {
    const reader = new FakeTranscriptReader();
    const m = app(reader);
    const kept = m.store.keepUnproved({ hostId: host, paneId: "w1:p1", text: sent, terminalID: "t1", session })!;
    m.store.unprovedOutcome(kept, "taken");
    expect(m.store.state().unproved?.[0]?.history).toBeUndefined();
    const tail = laterTurns();
    reader.put(claudePath, text([...head, ...absorbedTurn(), ...tail]), claudePath);
    await startWith(m, tail);
    expect(pendingMessages.forPane(key)).toEqual([]);
    expect(m.store.state().unproved).toBeUndefined();
  });

  it("the pane's session replaced (resumed under a new file): the proved bubble goes with the quiet line, its copy released, nothing looked for", async () => {
    const reader = new FakeTranscriptReader();
    const m = app(reader);
    detach = attachSendKeeping(m.bridge);
    sendBefore(m);
    reader.put(claudePath, text([...head, ...absorbedTurn()]), claudePath);
    pendingMessages.reconcile(new Map([[key, { terminalID: "t1", session: "00000000-0000-4000-8000-000000000001" }]]), () => true);
    await tick();
    expect(pendingMessages.forPane(key)).toEqual([]);
    expect(pendingMessages.droppedFor(key)).toBe(1);
    expect(m.store.state().unproved).toBeUndefined();
    expect(m.looked).toEqual([]);
  });
});

describe("the look runs when its conditions first hold, whichever comes last, and only on a current live read", () => {
  /** An app start where the page observed the pane's live read before main's kept copies came back. */
  async function readThenRestore(m: ReturnType<typeof app>, lines: readonly string[]): Promise<void> {
    detach?.();
    pendingMessages.clear();
    detach = attachSendKeeping(m.bridge);
    pendingMessages.reconcile(new Map([[key, scope]]), () => true);
    pendingMessages.observe(key, tl(lines), true, true);
    await tick();
    restoreUnproved(m.store.state().unproved ?? [], true, () => sentAt + 115 * 60_000, () => new Promise(() => undefined));
    await tick();
  }

  it("the live read observed first, then the restore, then no further read: asked once, found, no bubble", async () => {
    const reader = new FakeTranscriptReader();
    const m = app(reader);
    detach = attachSendKeeping(m.bridge);
    const kept = sendBefore(m);
    const tail = laterTurns();
    reader.put(claudePath, text([...head, ...absorbedTurn(), ...tail]), claudePath);
    await readThenRestore(m, tail);
    expect(pendingMessages.forPane(key)).toEqual([]);
    expect(m.store.state().unproved).toBeUndefined();
    expect(m.looked).toEqual([[kept]]);
  });

  it("the same, not found: could not confirm at its place in time, asked once", async () => {
    const reader = new FakeTranscriptReader();
    const m = app(reader);
    detach = attachSendKeeping(m.bridge);
    const kept = sendBefore(m);
    const tail = laterTurns();
    reader.put(claudePath, text([...head, enqueue(sent, 10), popAll(sent, 30), ...tail]), claudePath);
    await readThenRestore(m, tail);
    const [bubble] = pendingMessages.forPane(key);
    expect(bubble?.state).toBe("unconfirmed");
    expect(placePending(pendingMessages.forPane(key), tl(tail)).waiting).toEqual([]);
    expect(m.looked).toEqual([[kept]]);
  });

  it("a saved or partial read alone asks nothing; the current live read after it asks once, and the same read again does not", async () => {
    const reader = new FakeTranscriptReader();
    const m = app(reader);
    detach = attachSendKeeping(m.bridge);
    const kept = sendBefore(m);
    const tail = laterTurns();
    reader.put(claudePath, text([...head, ...absorbedTurn(), ...tail]), claudePath);
    detach();
    pendingMessages.clear();
    detach = attachSendKeeping(m.bridge);
    restoreUnproved(m.store.state().unproved ?? [], true, () => sentAt + 115 * 60_000, () => new Promise(() => undefined));
    pendingMessages.reconcile(new Map([[key, scope]]), () => true);
    // The saved tail still catching up (live, not current), then a read not live: nothing asked, the bubble as before.
    pendingMessages.observe(key, tl(tail), true, false);
    pendingMessages.observe(key, tl(tail), false, false);
    await tick();
    expect(m.looked).toEqual([]);
    expect(pendingMessages.forPane(key).map((one) => one.state)).toEqual(["sent"]);
    // A restore with nothing current to judge against asks nothing either.
    restoreUnproved(m.store.state().unproved ?? [], true, () => sentAt + 115 * 60_000, () => new Promise(() => undefined));
    await tick();
    expect(m.looked).toEqual([]);
    pendingMessages.observe(key, tl(tail), true, true);
    await tick();
    expect(m.looked).toEqual([[kept]]);
    expect(pendingMessages.forPane(key)).toEqual([]);
    pendingMessages.observe(key, tl(tail), true, true);
    await tick();
    expect(m.looked).toEqual([[kept]]);
  });

  it("a bubble brought back after a current read, then the pane's later read not current: neither the restore nor more such reads ask; the next current one does, once", async () => {
    const reader = new FakeTranscriptReader();
    const m = app(reader);
    detach = attachSendKeeping(m.bridge);
    const kept = sendBefore(m);
    const tail = laterTurns();
    reader.put(claudePath, text([...head, ...absorbedTurn(), ...tail]), claudePath);
    detach();
    pendingMessages.clear();
    detach = attachSendKeeping(m.bridge);
    pendingMessages.reconcile(new Map([[key, scope]]), () => true);
    pendingMessages.observe(key, tl(tail), true, true);
    // Superseded: the pane's next read is a partial one.
    pendingMessages.observe(key, tl(tail), true, false);
    restoreUnproved(m.store.state().unproved ?? [], true, () => sentAt + 115 * 60_000, () => new Promise(() => undefined));
    await tick();
    expect(m.looked).toEqual([]);
    expect(pendingMessages.forPane(key).map((one) => one.state)).toEqual(["sent"]);
    // Another partial read with the bubble on show: still nothing.
    pendingMessages.observe(key, tl(tail), true, false);
    await tick();
    expect(m.looked).toEqual([]);
    pendingMessages.observe(key, tl(tail), true, true);
    await tick();
    expect(m.looked).toEqual([[kept]]);
    expect(pendingMessages.forPane(key)).toEqual([]);
  });
});
