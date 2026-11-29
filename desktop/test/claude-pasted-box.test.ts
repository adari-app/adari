// A message Claude Code shows in its box as its placeholder for pasted text (`[Pasted text #22 +7 lines]`, as
// 2.1.330 showed a message of seven lines sent from Chat and put back by an Esc) is still Chat's own while its bubble
// is unsettled: Esc puts it back in Chat's box once and Claude Code's box is cleared, a Send clears it first, a
// take-back takes it. At the read after an Esc, also while the message it settled into has nothing after it but the
// interrupt line. Never for a box that holds more, a count that fits nothing, or a send the transcript settled and
// something answered. The rule's boxes are shared with HerdrKit's tests (Tests/Fixtures/claude-pasted-boxes.json).
// Invented screens, a fake Herdr and a fake transcript only; nothing is read from a real session.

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

import { readFileSync } from "node:fs";
import path from "node:path";

import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

import { afterPrompt, afterStop, afterStopOnce, beforeSend, BoxKeysCalledOff, PaneTurns, SentTexts, sentTexts, showsSpare, type BoxRun, type ClaudeBoxSite } from "../src/main/herdr/claude-box";
import {
  claudeBoxTexts,
  held,
  heldInPlaceCounted,
  isOwn,
  maxUnsettledTexts,
  readClaudeScreenFacts,
  showsExactly,
  showsOwnSend,
  takeBackTexts,
  unansweredMessage,
  unsettledTexts,
  type Held,
  type QueuedTakeBack,
} from "../src/shared/claude-screen";
import { IPC, type ChatUpdateEvent } from "../src/shared/ipc-contract";
import { PendingMessages } from "../src/shared/chat/pending";
import type { ChatTimeline } from "../src/shared/chat/model";
import type { AgentInfo, TopologyPaneInfo } from "../src/main/herdr/wire";
import { takeBackAfterStop } from "../src/renderer/chat/esc-back";
import { progress, reply, timelineOf, tool, user, at } from "./support/chat-lines";
import { FakeClaudeQueue } from "./support/claude-queue-screens";
import { claudeScreen } from "./support/claude-screens";
import { repoRoot } from "./support/swift-fixtures";

const { registerIpc } = await import("../src/main/ipc");
const { APP_ORIGIN } = await import("../src/main/protocol");
const { TakeBacks } = await import("../src/renderer/chat/take-back");
const { sendWithPending, chatUpdates, newestAtHand, pendingMessages } = await import("../src/renderer/chat/chat-state");
const { draftKey } = await import("../src/renderer/components/composer-drafts");

interface SharedBox {
  readonly name: string;
  readonly message: string;
  readonly draft: string;
  readonly unsettled: boolean;
  readonly held: Held;
  readonly shows: boolean;
}

const shared = JSON.parse(readFileSync(path.join(repoRoot, "Tests/Fixtures/claude-pasted-boxes.json"), "utf8")) as {
  readonly messages: Readonly<Record<string, string>>;
  readonly boxes: readonly SharedBox[];
};
/** Four short paragraphs, an empty line between each: seven lines. */
const seven = shared.messages["seven"]!;
/** Three lines and a picture's path at the end. */
const three = shared.messages["three"]!;
const observed = "[Pasted text #22 +7 lines]";

describe("the shared boxes (Tests/Fixtures/claude-pasted-boxes.json, read by HerdrKit's tests too)", () => {
  it("each box reads as the table says: whitespace aside (held, isOwn) and word for word (showsExactly)", () => {
    expect(shared.boxes.length).toBe(27);
    for (const box of shared.boxes) {
      const sent = shared.messages[box.message]!;
      expect(held(box.draft, sent, box.unsettled), box.name).toBe(box.held);
      expect(isOwn(box.draft, sent, box.unsettled), box.name).toBe(box.held === "mine");
      expect(showsExactly(box.draft, [sent], null, box.unsettled), box.name).toBe(box.shows);
      // The box as main reads it off a whole screen holds these rows.
      expect(readClaudeScreenFacts(claudeScreen({ draft: box.draft })).draft, box.name).toBe(box.draft);
    }
  });

  it("a message shown in words reads exactly as before, unsettled or not", () => {
    for (const box of shared.boxes.filter((each) => !/\[Pasted/u.test(each.draft))) {
      const sent = shared.messages[box.message]!;
      expect(held(box.draft, sent, true)).toBe(held(box.draft, sent, false));
      expect(showsOwnSend(box.draft, sent, null, true)).toBe(showsOwnSend(box.draft, sent, null, false));
    }
    // And a placeholder stands for nothing unless the send is unsettled (the observed box as control).
    expect(isOwn(observed, seven, true)).toBe(true);
    expect(isOwn(observed, seven)).toBe(false);
    expect(showsSpare(observed, [seven])).toBeNull();
    expect(showsSpare(observed, [seven], true)).toBe(seven);
  });
});

// MARK: - through main's IPC and the page

const stopBinding = {
  terminalID: "t1",
  kind: "claude",
  session: "s1",
  episode: { status: "working", seq: "12", since: null },
  incarnation: 1,
  connection: 3,
  epoch: 7,
  name: "Claude Code",
};
const sendBinding = { terminalID: "t1", isAgent: true, kind: "claude", session: "s1" };

/**
 * One machine through the IPC and one page: Claude Code's box as the queue fake draws it (Herdr's prompt types into
 * the box, so text left there joins it). `stubborn`: what stays in the box after any clearing key (a box that will
 * not empty). The page sends with its unsettled bubbles and asks after an Esc with them, as MainPane does.
 */
function mac(claude: FakeClaudeQueue, stubborn: string | null = null) {
  const prompts: string[] = [];
  const keys: string[][] = [];
  const backend = {
    promptIO: () => ({ paneRead: async () => claude.read(), paneSendKeys: async () => undefined }),
    prompt: async (_pane: string, text: string) => {
      prompts.push(text);
      const joined = claude.state.input + text;
      claude.state.input = "";
      claude.prompt(joined);
    },
    agentKeys: async (_pane: string, sent: readonly string[]) => {
      keys.push([...sent]);
      claude.keys(sent);
      if (stubborn !== null) claude.state.input = stubborn;
    },
    sendText: async () => undefined,
    sendInput: async () => undefined,
  };
  const shownPane = { paneID: "w1:p1", terminalID: "t1", workspaceID: "w1", tabID: "w1:t1", focused: false, agent: "claude", agentStatus: "idle", revision: 1 };
  const shownAgent = { paneID: "w1:p1", agent: "claude", agentStatus: "idle", terminalID: "t1", agentSession: { source: "herdr:claude", agent: "claude", kind: "id", value: "s1" }, turnEpoch: 7 };
  const hosts = {
    backend: () => backend,
    name: () => "Fixture host",
    pane: () => shownPane,
    agent: () => shownAgent,
    run: () => ({ connection: 3, arrival: 1 }),
    fresh: async () => true,
    refresh: async () => undefined,
    connection: () => 3,
    connectionIdentity: () => ({ incarnation: 1, epoch: 7 }),
  };
  registerIpc({ hosts } as never);
  const event = { senderFrame: { url: APP_ORIGIN }, sender: { id: 1, isDestroyed: () => false, send: () => undefined } };
  const key = "fixture-host/w1:p1";
  const pending = new PendingMessages();
  let composer = "";
  const notes: string[] = [];
  const page = { drafts: { get: () => ({ text: composer }), edit: (_: string, next: string) => void (composer = next) }, pending, landing: () => undefined, note: (_: string, text: string) => void notes.push(text) };
  const handle = (channel: string) => registered.handles.get(channel)!;
  return {
    prompts,
    keys,
    pending,
    key,
    notes,
    composer: () => composer,
    /** Chat's Send: its bubble, then main's Send with the bubbles the transcript has not settled before it. */
    send: async (text: string): Promise<string> => {
      const unsettled = unsettledTexts(pending.forPane(key));
      const id = pending.add(key, text, Date.now());
      try {
        await (handle(IPC.paneSend)(event, "fixture-host", "w1:p1", text, sendBinding, unsettled) as Promise<unknown>);
        pending.delivered(id);
        return "sent";
      } catch (error) {
        pending.failed(id);
        return (error as Error).message;
      }
    },
    /** An Esc went: main's reads with what the page passes (as MainPane: `afterEscTexts`), then the page's take-back. */
    esc: async (unsettled: readonly string[] = pending.afterEscTexts(key)) => {
      const found = (await handle(IPC.paneAfterStop)(event, "fixture-host", "w1:p1", stopBinding, unsettled)) as { cancelled: string | null; cleared: boolean };
      takeBackAfterStop(page, key, found);
      return found;
    },
    /** The box empties on a clearing key again (a box that would not empty no longer). */
    release: () => void (stubborn = null),
    afterStopRaw: (unsettled: unknown) => handle(IPC.paneAfterStop)(event, "fixture-host", "w1:p1", stopBinding, unsettled) as Promise<unknown>,
    sendRaw: (text: string, unsettled: unknown) => handle(IPC.paneSend)(event, "fixture-host", "w1:p1", text, sendBinding, unsettled) as Promise<unknown>,
  };
}

/** One row cleared: Ctrl+U, then Backspace (claude-screen.ts boxClearKeys). */
const oneRow = ["ctrl+u", "Backspace"];

describe("after an Esc, Claude Code shows the message as its placeholder", () => {
  it("the observed case: the bubble goes, the composer holds the seven lines, Claude Code's box is cleared, once only", async () => {
    const claude = new FakeClaudeQueue({ working: false });
    const m = mac(claude);
    expect(await m.send(seven)).toBe("sent");
    expect(m.pending.forPane(m.key).map((bubble) => bubble.text)).toEqual([seven]);
    // Esc: Claude Code drops the message and puts it back in its box as one placeholder.
    claude.state.input = observed;
    expect(await m.esc()).toMatchObject({ cancelled: seven, cleared: true });
    expect(m.composer()).toBe(seven);
    expect(m.pending.forPane(m.key)).toEqual([]);
    expect(claude.state.input).toBe("");
    expect(m.keys).toEqual([oneRow]);
    expect(m.notes).toEqual([]);
    // A second Esc: nothing comes back again, no key.
    expect(await m.esc()).toMatchObject({ cancelled: null });
    expect(m.composer()).toBe(seven);
    expect(m.keys).toEqual([oneRow]);
  });

  it("the count one less (its line breaks): the same", async () => {
    const claude = new FakeClaudeQueue({ working: false });
    const m = mac(claude);
    expect(await m.send(seven)).toBe("sent");
    claude.state.input = "[Pasted text #22 +6 lines]";
    expect(await m.esc()).toMatchObject({ cancelled: seven, cleared: true });
    expect(m.composer()).toBe(seven);
    expect(claude.state.input).toBe("");
  });

  it("a count that fits nothing: not ours, nothing cleared, nothing put back (the fitting count then is)", async () => {
    const claude = new FakeClaudeQueue({ working: false });
    const m = mac(claude);
    expect(await m.send(seven)).toBe("sent");
    for (const count of [5, 8, 70]) {
      claude.state.input = `[Pasted text #22 +${count} lines]`;
      expect(await m.esc()).toMatchObject({ cancelled: null });
      expect(claude.state.input).toBe(`[Pasted text #22 +${count} lines]`);
    }
    expect(m.keys).toEqual([]);
    expect(m.composer()).toBe("");
    expect(m.pending.forPane(m.key).map((bubble) => bubble.text)).toEqual([seven]);
    claude.state.input = observed;
    expect(await m.esc()).toMatchObject({ cancelled: seven, cleared: true });
  });

  it("typed text before or after the placeholder: not ours, nothing cleared (the placeholder alone then is)", async () => {
    const claude = new FakeClaudeQueue({ working: false });
    const m = mac(claude);
    expect(await m.send(seven)).toBe("sent");
    for (const box of [`also ${observed}`, `${observed} also`, `${observed}\nand one more line`]) {
      claude.state.input = box;
      expect(await m.esc()).toMatchObject({ cancelled: null });
      expect(claude.state.input).toBe(box);
    }
    expect(m.keys).toEqual([]);
    expect(m.composer()).toBe("");
    claude.state.input = observed;
    expect(await m.esc()).toMatchObject({ cancelled: seven, cleared: true });
  });

  it("two placeholders standing for two runs of the message: ours, cleared", async () => {
    const claude = new FakeClaudeQueue({ working: false });
    const m = mac(claude);
    expect(await m.send(seven)).toBe("sent");
    claude.state.input = "[Pasted text #4 +3 lines] [Pasted text #5 +3 lines]";
    expect(await m.esc()).toMatchObject({ cancelled: seven, cleared: true });
    expect(m.composer()).toBe(seven);
    expect(claude.state.input).toBe("");
  });

  it("the box wraps the placeholder across two rows: ours, both rows cleared", async () => {
    const claude = new FakeClaudeQueue({ working: false, wrap: 20 });
    const m = mac(claude);
    expect(await m.send(seven)).toBe("sent");
    claude.state.input = observed;
    expect(readClaudeScreenFacts(claude.read()).draft).toBe("[Pasted text #22\n+7 lines]");
    expect(await m.esc()).toMatchObject({ cancelled: seven, cleared: true });
    expect(m.keys).toEqual([[...oneRow, ...oneRow]]);
    expect(m.composer()).toBe(seven);
  });

  it("a placeholder while Chat has no unsettled send for the pane: never ours (with the send unsettled it is)", async () => {
    const claude = new FakeClaudeQueue({ working: false });
    const m = mac(claude);
    expect(await m.send(seven)).toBe("sent");
    claude.state.input = observed;
    // Main still holds the send, but the page has no unsettled bubble for the pane.
    expect(await m.esc([])).toMatchObject({ cancelled: null });
    expect(await m.esc(["another message\nof two lines"])).toMatchObject({ cancelled: null });
    expect(claude.state.input).toBe(observed);
    expect(m.keys).toEqual([]);
    expect(m.composer()).toBe("");
    expect(await m.esc([seven])).toMatchObject({ cancelled: seven, cleared: true });
  });

  it("your own paste of seven lines typed in the terminal after Chat's send settled in the transcript: never ours", async () => {
    // The page's clock at the transcript's time (only Date is faked: main's waits run as usual).
    vi.useFakeTimers({ toFake: ["Date"] });
    vi.setSystemTime(at(20) * 1000);
    try {
      const claude = new FakeClaudeQueue({ working: false });
      const m = mac(claude);
      // The transcript as Chat shows it before the send, then with the send and its answer.
      const before = [user("hello there", "u0", 5), reply("Hello.", "a0", 6, true)];
      m.pending.observe(m.key, timelineOf(before).timeline);
      expect(await m.send(seven)).toBe("sent");
      m.pending.observe(m.key, timelineOf([...before, user(seven, "u1", 21), reply("Ran it: all green.", "a1", 40, true)]).timeline);
      expect(m.pending.forPane(m.key)).toEqual([]);
      await yourPaste(claude, m);
    } finally {
      vi.useRealTimers();
    }
  });

  /** After the settle: your paste in the box is never ours, for an Esc or a Send. */
  async function yourPaste(claude: FakeClaudeQueue, m: ReturnType<typeof mac>): Promise<void> {
    // You paste seven lines of your own into Claude Code's box; Claude Code shows them as its placeholder.
    claude.state.input = "[Pasted text #23 +7 lines]";
    expect(await m.esc()).toMatchObject({ cancelled: null });
    expect(claude.state.input).toBe("[Pasted text #23 +7 lines]");
    expect(m.keys).toEqual([]);
    expect(m.composer()).toBe("");
    // A Send now leaves your paste alone too (no clearing key): it goes as any Send to a box with other text does.
    expect(await m.send("one more thing")).toBe("sent");
    expect(m.keys).toEqual([]);
    // The control: the same box for a send still unsettled is ours.
    expect(isOwn("[Pasted text #23 +7 lines]", seven, true)).toBe(true);
  }

  it("the clear that does not empty the box: the note, the keys a one-line message gets, and nothing typed after it", async () => {
    // A message of one line Claude Code shows in words, put back by an Esc, in a box that will not empty either.
    const one = "a message of one line";
    const plain = new FakeClaudeQueue({ working: false });
    const words = mac(plain, one);
    expect(await words.send(one)).toBe("sent");
    plain.state.input = one;
    expect(await words.esc()).toMatchObject({ cancelled: one, cleared: false });
    expect(words.notes).toEqual([claudeBoxTexts.stillHasText]);
    const claude = new FakeClaudeQueue({ working: false });
    const m = mac(claude, observed);
    expect(await m.send(seven)).toBe("sent");
    claude.state.input = observed;
    expect(await m.esc()).toMatchObject({ cancelled: seven, cleared: false });
    expect(m.notes).toEqual([claudeBoxTexts.stillHasText]);
    expect(m.composer()).toBe(seven);
    expect(claude.state.input).toBe(observed);
    // The same keys as the message of one line got.
    expect(m.keys).toEqual(words.keys);
    // The next Send never joins the placeholder: refused, its text kept, nothing typed into the pane.
    expect(await m.send("the next message")).toBe(claudeBoxTexts.leftNotSent);
    expect(m.prompts).toEqual([seven]);
  });
});

describe("a Send reads Claude Code's box first", () => {
  it("a send whose Return was lost left it as a placeholder: the next Send clears it and goes alone, as for a message of one line", async () => {
    for (const [text, shown] of [
      ["a message of one line", "a message of one line"],
      [seven, observed],
    ] as const) {
      const claude = new FakeClaudeQueue({ working: false });
      const m = mac(claude);
      expect(await m.send(text)).toBe("sent");
      // Its Return was lost: it sits in Claude Code's box, its bubble unsettled.
      claude.sent.pop();
      claude.state.input = shown;
      expect(await m.send("the next message")).toBe("sent");
      expect(m.keys).toEqual([oneRow]);
      expect(claude.sent).toEqual(["the next message"]);
    }
  });

  it("the page sends its bubbles the transcript has not settled, before the new one's; main checks them", async () => {
    const seen: (readonly string[])[] = [];
    await sendWithPending(async (_host, _pane, _text, unsettled) => void seen.push(unsettled), "page-host", "w9:p1", seven, true);
    await sendWithPending(async (_host, _pane, _text, unsettled) => void seen.push(unsettled), "page-host", "w9:p1", "and one more", true);
    expect(seen).toEqual([[], [seven]]);
    // At most the newest maxUnsettledTexts go.
    const many = Array.from({ length: maxUnsettledTexts + 6 }, (_, index) => ({ text: `bubble ${index}` }));
    expect(unsettledTexts(many)).toEqual(many.slice(-maxUnsettledTexts).map((bubble) => bubble.text));
    // Main refuses anything else: not strings, too many, too long.
    const m = mac(new FakeClaudeQueue({ working: false }));
    for (const wrong of [[1], "text", Array.from({ length: maxUnsettledTexts + 1 }, () => "x"), ["x".repeat(100_001)]]) {
      await expect(m.afterStopRaw(wrong)).rejects.toThrow("bad request");
      await expect(m.sendRaw("hello", wrong)).rejects.toThrow("bad request");
    }
    await expect(m.afterStopRaw(undefined)).resolves.toMatchObject({ cancelled: null });
  });
});

// MARK: - a queued message taken back

const session = "esc-takeback-s1";
const run: BoxRun = { terminalID: "t-7", session, arrival: 2, epoch: "9" };
const takeBinding = { ...stopBinding, terminalID: "t-7", session };

/** Claude Code's queue, a text it took as a paste shown as its placeholder once Up pulls it into the box. */
class PastedQueue extends FakeClaudeQueue {
  readonly shows = new Map<string, string>();
  override keys(keys: readonly string[]): void {
    const queued = [...this.state.queued];
    super.keys(keys);
    if (keys.includes("Up") && queued.length > 0 && this.state.queued.length === 0) this.state.input = queued.map((text) => this.shows.get(text) ?? text).join("\n");
  }
}

/** A machine as main's take-back sees it, and the page's runner over its bubbles (take-back.ts). */
function queueMachine(claude: FakeClaudeQueue, texts: readonly string[]) {
  const pane: TopologyPaneInfo = { paneID: "w1:p1", terminalID: "t-7", workspaceID: "w1", tabID: "w1:t1", focused: false, agent: "claude", agentStatus: "working", revision: 1 };
  const agent: AgentInfo = { paneID: "w1:p1", agent: "claude", agentStatus: "working", terminalID: "t-7", stateChangeSeq: 12, turnEpoch: 9, agentSession: { source: "herdr:claude", agent: "claude", kind: "id", value: session } };
  const backend = {
    agentKeys: async (_paneID: string, keys: readonly string[]) => claude.keys(keys),
    promptIO: () => ({ paneRead: async () => claude.read(), paneSendKeys: async () => undefined }),
    prompt: async () => undefined,
    sendInput: async () => undefined,
    sendText: async () => undefined,
    transcripts: () => claude.reader(),
  };
  const hosts = {
    backend: () => backend,
    name: () => "Mac mini",
    pane: () => pane,
    agent: () => agent,
    run: () => ({ connection: 3, arrival: 2 }),
    connection: () => 3,
    connectionIdentity: () => ({ incarnation: 1, epoch: 7 }),
    fresh: async () => true,
    current: async () => true,
    eventsLive: () => true,
    refresh: async () => undefined,
  };
  registerIpc({ hosts } as never);
  for (const text of texts) sentTexts.record(backend, "w1:p1", text, run);
  const event = { senderFrame: { url: APP_ORIGIN }, sender: { id: 1 } };
  const pending = new PendingMessages();
  const key = "mac-mini/w1:p1";
  pending.observe(key, { turns: [] } as unknown as ChatTimeline);
  for (const text of texts) pending.delivered(pending.add(key, text, Date.now(), { terminalID: "t-7", session }));
  let composer = "";
  let note = "";
  const deps = {
    bridge: { takeBackQueued: () => registered.handles.get(IPC.paneTakeBack)!(event, "mac-mini", "w1:p1", takeBinding, texts) as Promise<QueuedTakeBack> },
    pending,
    drafts: { get: () => ({ text: composer }), edit: (_: string, next: string) => void (composer = next) },
    landing: () => undefined,
    note: (_: string, next: string) => void (note = next),
  };
  return {
    pending,
    key,
    composer: () => composer,
    note: () => note,
    take: () => new TakeBacks().run(deps, "mac-mini", "w1:p1", key, takeBinding, pending.forPane(key)),
  };
}

describe("a queued message of many lines, taken back while Claude Code shows it as its placeholder", () => {
  // Esc's first press, Up in an empty box and a bubble's Take back all start MainPane's one `takeBack`, the page's
  // runner below (take-back.ts TakeBacks.run), which asks main's paneTakeBack with the bubbles still waiting.
  for (const press of ["Esc's first press", "Up in an empty box", "the bubble's Take back"]) {
    it(`${press}: taken, back in Chat's box, Claude Code's row empty`, async () => {
      const claude = new PastedQueue({ queued: [seven], working: true });
      claude.shows.set(seven, observed);
      const m = queueMachine(claude, [seven]);
      expect(await m.take()).toBe("taken");
      expect(m.composer()).toBe(seven);
      expect(m.note()).toBe(takeBackTexts.taken);
      expect(m.pending.forPane(m.key)).toEqual([]);
      expect(claude.state.input).toBe("");
      expect(claude.keysSent()).toEqual(["Up", "ctrl+u"]);
    });
  }

  it("two queued messages, one in words and one as its placeholder: both taken", async () => {
    const claude = new PastedQueue({ queued: ["a short one", seven], working: true });
    claude.shows.set(seven, observed);
    const m = queueMachine(claude, ["a short one", seven]);
    expect(await m.take()).toBe("taken");
    expect(m.composer()).toBe(`a short one\n${seven}`);
    expect(claude.state.input).toBe("");
  });
});

// MARK: - the check after a prompt with a picture

/** A scripted box on a clock that moves with each wait: `boxes` in turn (the last one stays), the Return empties it. */
function scripted(boxes: readonly string[]) {
  let clock = 0;
  let reads = 0;
  let returned = false;
  const keys: string[][] = [];
  const site: ClaudeBoxSite = {
    read: async () => claudeScreen({ draft: returned ? "" : boxes[Math.min(reads++, boxes.length - 1)]! }),
    keys: async (sent) => {
      keys.push([...sent]);
      if (sent.includes("Enter")) returned = true;
    },
    wait: async (ms) => void (clock += ms),
    now: () => clock,
  };
  return { site, keys };
}

describe("a picture message whose Return was lost, its caption shown as a placeholder", () => {
  it("gets the one Return and is taken, as a one-line caption is", async () => {
    const one = "one line of caption /Users/fixture/shots/link-step.png";
    for (const [sent, box] of [
      [one, "[Image #5] one line of caption"],
      [three, "[Image #5] [Pasted text #6 +3 lines]"],
    ] as const) {
      const { site, keys } = scripted([box]);
      const found = await afterPrompt(site, sent, { idleBefore: true, before: { chips: new Set(), queued: false }, holds: () => true, mayPress: async () => true });
      expect(found, sent).toBe("taken");
      expect(keys).toEqual([["Enter"]]);
    }
  });

  it("a placeholder whose count fits nothing gets no Return", async () => {
    const { site, keys } = scripted(["[Image #5] [Pasted text #6 +9 lines]"]);
    const found = await afterPrompt(site, three, { idleBefore: true, before: { chips: new Set(), queued: false }, holds: () => true, mayPress: async () => true });
    expect(found).toBe("unknown");
    expect(keys).toEqual([]);
    // The control: the fitting count gets it.
    expect(held("[Image #5] [Pasted text #6 +3 lines]", three, true)).toBe("mine");
  });
});

describe("the steps' own calls", () => {
  it("afterStop with no unsettled texts never takes a placeholder; with the send among them it does", async () => {
    const site = (box: { draft: string }): ClaudeBoxSite => ({
      read: async () => claudeScreen({ draft: box.draft }),
      keys: async (keys) => void (keys.includes("ctrl+u") && (box.draft = "")),
      wait: async () => undefined,
    });
    expect(await afterStop(site({ draft: observed }), seven)).toEqual({ cancelled: null, cleared: false });
    expect(await afterStop(site({ draft: observed }), seven, undefined, undefined, [seven])).toEqual({ cancelled: seven, cleared: true });
    expect(await afterStop(site({ draft: "[Image #4] [Pasted text #3 +3 lines]" }), three, undefined, undefined, [three])).toEqual({ cancelled: three, cleared: true });
  });

  it("beforeSend clears an unsettled send's placeholder only, and a spare text's always", async () => {
    const site = (box: { draft: string }): ClaudeBoxSite => ({
      read: async () => claudeScreen({ draft: box.draft }),
      keys: async (keys) => void (keys.includes("ctrl+u") && (box.draft = "")),
      wait: async () => undefined,
    });
    expect(await beforeSend(site({ draft: observed }), [seven])).toEqual({ type: "go", cleared: null });
    expect(await beforeSend(site({ draft: observed }), [seven], undefined, undefined, undefined, [seven])).toEqual({ type: "go", cleared: seven });
    const row = { left: { spare: [seven], loose: true as const }, resolved: () => undefined };
    expect(await beforeSend(site({ draft: observed }), [], undefined, { ...row, runNow: null })).toEqual({ type: "go", cleared: null });
    const run = { terminalID: "t1", session: "s1", generation: 0 };
    expect(await beforeSend(site({ draft: observed }), [], undefined, { left: { spare: [seven], loose: true, run }, resolved: () => undefined, runNow: run })).toEqual({ type: "go", cleared: seven });
  });
});

// MARK: - a long message, and a dense box

describe("a long message and a dense box are read in full, with an answer and no error", () => {
  /** `count` rows of 100 characters (a row break after each but the last): prose, or dense words of one letter. */
  const rowsOf = (dense: boolean, count: number): string[] =>
    Array.from({ length: count }, (_, index) => {
      const end = index === count - 1;
      if (dense) return (end ? "z" : "y") + " y".repeat(49) + (end ? "z" : "");
      const words = `Row ${String(index).padStart(4, "0")} of an invented note on the build and the clock test that kept failing there `;
      return `${words.repeat(2).slice(0, end ? 99 : 98)}.`;
    });
  const shapes = [false, true] as const;

  it("a send of 200 lines whose Return was lost left it as a placeholder: the next Send clears it and goes alone", async () => {
    for (const dense of shapes) {
      const text = rowsOf(dense, 200).join("\n");
      expect(text.length).toBe(20_000);
      const claude = new FakeClaudeQueue({ working: false });
      const m = mac(claude);
      expect(await m.send(text)).toBe("sent");
      // Its Return was lost: it sits in Claude Code's box as its placeholder, its bubble unsettled.
      claude.sent.pop();
      claude.state.input = "[Pasted text #4 +200 lines]";
      expect(await m.send("the next message")).toBe("sent");
      expect(m.keys, `dense ${dense}`).toEqual([oneRow]);
      expect(claude.sent).toEqual(["the next message"]);
    }
  });

  it("the same message shown in words is ours by its words alone, as before; one word off or text around it is not", async () => {
    const site = (box: { draft: string }): ClaudeBoxSite => ({
      read: async () => claudeScreen({ draft: box.draft }),
      keys: async (keys) => void (keys.includes("ctrl+u") && (box.draft = "")),
      wait: async () => undefined,
    });
    for (const dense of shapes) {
      const text = rowsOf(dense, 200).join("\n");
      expect(held(text, text)).toBe("mine");
      expect(showsExactly(text, [text], null)).toBe(true);
      expect(showsOwnSend(text, text, null)).toBe(true);
      expect(held(`typed ${text}`, text)).toBe("within");
      const off = `${text.slice(0, -1)}q`;
      expect(held(off, text)).toBe("none");
      expect(showsOwnSend(off, text, null, true)).toBe(false);
      // A Send finds it in the box in words: cleared, then the next goes.
      expect(await beforeSend(site({ draft: text }), [text])).toEqual({ type: "go", cleared: text });
      expect(await beforeSend(site({ draft: off }), [text])).toEqual({ type: "go", cleared: null });
    }
  });

  it("a dense box of 196 rows after a placeholder for the first four lines is read: ours; a row changed is not", () => {
    const rows = rowsOf(true, 200);
    const text = rows.join("\n");
    const box = `[Pasted text #1 +4 lines]\n${rows.slice(4).join("\n")}`;
    expect(isOwn(box, text, true)).toBe(true);
    expect(showsOwnSend(box, text, null, true)).toBe(true);
    const changed = box.replace(/y$/mu, "q");
    expect(isOwn(changed, text, true)).toBe(false);
    expect(showsOwnSend(changed, text, null, true)).toBe(false);
  });

  it("a message of 100,000 bytes: every match answers, in words, as one placeholder, partly collapsed, and with a picture", () => {
    for (const dense of shapes) {
      const rows = rowsOf(dense, 1000);
      const text = rows.join("\n");
      expect(Buffer.byteLength(text)).toBe(100_000);
      const caption = rows.join("\n").slice(0, -30).trimEnd();
      const picture = `${caption} /Users/fixture/shots/link-step.png`;
      const cases: [string, string, boolean][] = [
        [text, text, true],
        ["[Pasted text #9 +1000 lines]", text, true],
        [`[Pasted text #9 +950 lines]\n${rows.slice(950).join("\n")}`, text, true],
        // A count fits its lines or its line breaks: 950 or 951 lines, never 952.
        [`[Pasted text #9 +950 lines]\n${rows.slice(951).join("\n")}`, text, true],
        [`[Pasted text #9 +950 lines]\n${rows.slice(952).join("\n")}`, text, false],
        [`[Image #2] ${caption}`, picture, true],
        [`[Pasted text #9 +1000 lines] [Image #2]`, picture, true],
        [`typed ${text}`, text, false],
      ];
      for (const [box, sent, ours] of cases) {
        const label = `dense ${dense}: ${box.slice(0, 40)}`;
        expect(isOwn(box, sent, true), label).toBe(ours);
        expect(showsOwnSend(box, sent, null, true), label).toBe(ours);
        expect(showsExactly(box, [sent], 120, true), label).toBe(ours);
      }
    }
  });
});

// MARK: - our picture message still in the box, its caption shown as a placeholder

describe("our picture message still in the box after its Return, its caption shown as a placeholder with its chip", () => {
  /** A box that a clearing key empties; its keys and the marks lifted are kept. */
  function box(draft: string) {
    const state = { draft, keys: [] as string[][], gone: [] as string[] };
    const site: ClaudeBoxSite = {
      read: async () => claudeScreen({ draft: state.draft }),
      keys: async (keys) => {
        state.keys.push([...keys]);
        if (keys.includes("ctrl+u")) state.draft = "";
      },
      wait: async () => undefined,
    };
    return { state, site, stuck: (sending: string) => ({ texts: [three], sending, gone: (text: string) => void state.gone.push(text) }) };
  }
  const shown = "[Image #1] [Pasted text #1 +3 lines]";

  it("refuses another Send as for a caption of one line, keeps its mark and sends no key", async () => {
    const one = "one line of caption /Users/fixture/shots/link-step.png";
    const words = box("[Image #1] one line of caption");
    const control = await beforeSend(words.site, [], undefined, undefined, { texts: [one], sending: "ls", gone: (text) => void words.state.gone.push(text) }, [one]);
    expect(control).toEqual({ type: "refused", note: claudeBoxTexts.stuckNotSent });
    expect(words.state.keys).toEqual([]);
    expect(words.state.gone).toEqual([]);
    // Its bubble unsettled (the page's own Send), and without the page's list (a command row, a model pick).
    for (const unsettled of [[three], []]) {
      const m = box(shown);
      expect(await beforeSend(m.site, [], undefined, undefined, m.stuck("ls"), unsettled), `unsettled ${unsettled.length}`).toEqual(control);
      expect(m.state.keys).toEqual([]);
      expect(m.state.gone).toEqual([]);
      expect(m.state.draft).toBe(shown);
    }
  });

  it("the same words sent again clear it only while its bubble is unsettled; an empty box or other text lifts the mark", async () => {
    const again = box(shown);
    expect(await beforeSend(again.site, [], undefined, undefined, again.stuck(three), [three])).toEqual({ type: "go", cleared: three });
    expect(again.state.keys[0]).toContain("ctrl+u");
    const unsure = box(shown);
    expect(await beforeSend(unsure.site, [], undefined, undefined, unsure.stuck(three), [])).toEqual({ type: "refused", note: claudeBoxTexts.stuckNotSent });
    expect(unsure.state.keys).toEqual([]);
    expect(unsure.state.gone).toEqual([]);
    for (const draft of ["", "[Image #1] [Pasted text #1 +9 lines]"]) {
      const other = box(draft);
      expect(await beforeSend(other.site, [], undefined, undefined, other.stuck("ls"), []), draft).toEqual({ type: "go", cleared: null });
      expect(other.state.gone, draft).toEqual([three]);
      expect(other.state.keys, draft).toEqual([]);
    }
  });
});

// MARK: - the message already settled into the transcript, nothing answered it

describe("after an Esc, the message settled into the transcript and nothing answered it", () => {
  // Claude Code records a message within about a second of its Return, so by the time you press Esc its bubble has
  // usually settled into its transcript message. An Esc before any answer still puts it back in Claude Code's box.
  // The page's clock at the transcript's time (only Date is faked: main's waits run as usual).
  beforeEach(() => {
    vi.useFakeTimers({ toFake: ["Date"] });
    vi.setSystemTime(at(20) * 1000);
  });
  afterEach(() => vi.useRealTimers());

  const before = [user("hello there", "u0", 5), reply("Hello.", "a0", 6, true)];

  /** The seven lines sent and settled into your message u1, then `after` in the transcript; the box shows `box`. */
  async function settled(after: readonly string[], box = observed) {
    const claude = new FakeClaudeQueue({ working: false });
    const m = mac(claude);
    m.pending.observe(m.key, timelineOf(before).timeline, true, true);
    expect(await m.send(seven)).toBe("sent");
    m.pending.observe(m.key, timelineOf([...before, user(seven, "u1", 21), ...after]).timeline, true, true);
    expect(m.pending.forPane(m.key)).toEqual([]);
    claude.state.input = box;
    return { claude, m };
  }

  it("the observed case as it most likely went: the message is hidden, the composer holds the seven lines, the box is cleared, once only", async () => {
    const { claude, m } = await settled([]);
    expect(await m.esc()).toMatchObject({ cancelled: seven, cleared: true });
    expect([...m.pending.takenBackFor(m.key)]).toEqual(["u1"]);
    expect(m.composer()).toBe(seven);
    expect(claude.state.input).toBe("");
    expect(m.keys).toEqual([oneRow]);
    // A second Esc: no second copy, no key.
    claude.state.input = observed;
    expect(await m.esc()).toMatchObject({ cancelled: null });
    expect(m.composer()).toBe(seven);
    expect(m.keys).toEqual([oneRow]);
  });

  it("only the interrupt line Claude Code writes after an Esc follows the message: taken", async () => {
    const { claude, m } = await settled([user("[Request interrupted by user]", "i1", 23)]);
    expect(await m.esc()).toMatchObject({ cancelled: seven, cleared: true });
    expect([...m.pending.takenBackFor(m.key)]).toEqual(["u1"]);
    expect(m.composer()).toBe(seven);
    expect(claude.state.input).toBe("");
  });

  it("an answer after the message (the agent's text; a tool use): never ours, no key, nothing put back (with nothing after it, it is)", async () => {
    for (const answer of [reply("On it.", "a1", 22), tool("t1", "ls", "a1", 22)]) {
      const { claude, m } = await settled([answer]);
      expect(await m.esc(), answer).toMatchObject({ cancelled: null });
      expect(claude.state.input).toBe(observed);
      expect(m.keys).toEqual([]);
      expect(m.composer()).toBe("");
      expect([...m.pending.takenBackFor(m.key)]).toEqual([]);
    }
    const { m } = await settled([]);
    expect(await m.esc()).toMatchObject({ cancelled: seven, cleared: true });
  });

  it("an older send answered, then your own paste of seven lines in the terminal: never ours (before the answer it would be)", async () => {
    const yours = "[Pasted text #23 +7 lines]";
    const { claude, m } = await settled([reply("Ran it: all green.", "a1", 40, true)], yours);
    expect(await m.esc()).toMatchObject({ cancelled: null });
    expect(claude.state.input).toBe(yours);
    expect(m.keys).toEqual([]);
    expect(m.composer()).toBe("");
    // The control: with nothing after the send yet, a fitting placeholder is taken for it (the card that is left).
    const unanswered = await settled([], yours);
    expect(await unanswered.m.esc()).toMatchObject({ cancelled: seven });
  });

  it("two sends, the first answered, the second settled and unanswered: a placeholder that fits the second is taken, the second only", async () => {
    const two = shared.messages["two"]!;
    const { claude, m } = await settled([reply("Ran it: all green.", "a1", 22, true)]);
    vi.setSystemTime(at(30) * 1000);
    expect(await m.send(two)).toBe("sent");
    m.pending.observe(m.key, timelineOf([...before, user(seven, "u1", 21), reply("Ran it: all green.", "a1", 22, true), user(two, "u2", 31)]).timeline, true, true);
    expect(m.pending.forPane(m.key)).toEqual([]);
    // A placeholder that fits only the first: not the last send's.
    claude.state.input = observed;
    expect(await m.esc()).toMatchObject({ cancelled: null });
    expect(m.keys).toEqual([]);
    claude.state.input = "[Pasted text #5 +2 lines]";
    expect(await m.esc()).toMatchObject({ cancelled: two, cleared: true });
    expect([...m.pending.takenBackFor(m.key)]).toEqual(["u2"]);
    expect(m.composer()).toBe(two);
  });

  it("the page's list for the read after an Esc: waiting bubbles, and the newest settled send only while nothing answered it", () => {
    const pending = new PendingMessages();
    const key = "fixture-host/w1:p1";
    pending.observe(key, timelineOf(before).timeline, true, true);
    pending.delivered(pending.add(key, seven, Date.now()));
    expect(pending.afterEscTexts(key)).toEqual([seven]);
    pending.observe(key, timelineOf([...before, user(seven, "u1", 21)]).timeline, true, true);
    expect(pending.forPane(key)).toEqual([]);
    expect(pending.afterEscTexts(key)).toEqual([seven]);
    pending.observe(key, timelineOf([...before, user(seven, "u1", 21), progress("Looking.", "p1", 22)]).timeline, true, true);
    expect(pending.afterEscTexts(key)).toEqual([]);
    // Another pane followed now: no timeline of this one, nothing settled is passed.
    pending.observe(key, timelineOf([...before, user(seven, "u1", 21)]).timeline, true, true);
    pending.observe("fixture-host/w1:p2", timelineOf(before).timeline, true, true);
    expect(pending.afterEscTexts(key)).toEqual([]);
  });

  it("nothing answered a message: only interrupt notices after it", () => {
    const base = [...before, user(seven, "u1", 21)];
    const cases: [string, readonly string[], boolean][] = [
      ["nothing after it", [], true],
      ["the interrupt line", [user("[Request interrupted by user]", "i1", 22)], true],
      ["the agent's text", [reply("On it.", "a1", 22)], false],
      ["a tool use", [tool("t1", "ls", "a1", 22)], false],
      ["a progress update", [progress("Looking.", "p1", 22)], false],
      ["another message of yours", [user("and one more", "u2", 22)], false],
      ["the interrupt line, then the agent's text", [user("[Request interrupted by user]", "i1", 22), reply("Stopped.", "a1", 23)], false],
    ];
    for (const [name, after, expected] of cases) {
      expect(unansweredMessage(timelineOf([...base, ...after]).timeline, "u1"), name).toBe(expected);
    }
    expect(unansweredMessage(timelineOf(base).timeline, "not-there")).toBe(false);
    expect(unansweredMessage(timelineOf(before).timeline, "u0")).toBe(false);
  });
});

describe("after an Esc, a settled send counts as unanswered only on a timeline with the transcript's newest rows", () => {
  beforeEach(() => {
    vi.useFakeTimers({ toFake: ["Date"] });
    vi.setSystemTime(at(20) * 1000);
  });
  afterEach(() => vi.useRealTimers());

  const before = [user("hello there", "u0", 5), reply("Hello.", "a0", 6, true)];
  const settledLines = [...before, user(seven, "u1", 21)];
  let deliver: ((event: ChatUpdateEvent) => void) | null = null;
  let panes = 0;

  /**
   * The seven lines sent from Chat and settled into u1, the page told of it by its own update handler (as main sends
   * updates): `last` is the update the page holds at the Esc. Then the Esc, with the list the page passes.
   */
  async function escAfter(last: Partial<ChatUpdateEvent> & { readonly timeline: ChatTimeline }) {
    if (deliver === null) {
      chatUpdates.attach({
        onChatUpdate: (listener: (event: ChatUpdateEvent) => void) => {
          deliver = listener;
          return () => undefined;
        },
      } as never);
    }
    panes += 1;
    const paneId = `w9:p${panes}`;
    chatUpdates.follow("fixture-host", paneId);
    const key = draftKey("fixture-host", paneId);
    const update = (event: Partial<ChatUpdateEvent> & { readonly timeline: ChatTimeline }): void =>
      deliver!({ hostId: "fixture-host", paneId, state: { status: "live" }, caughtUp: true, ...event });
    const claude = new FakeClaudeQueue({ working: false });
    const m = mac(claude);
    update({ timeline: timelineOf(before).timeline });
    expect(await m.send(seven)).toBe("sent");
    pendingMessages.delivered(pendingMessages.add(key, seven, Date.now()));
    update(last);
    expect(pendingMessages.forPane(key)).toEqual([]);
    claude.state.input = observed;
    const texts = pendingMessages.afterEscTexts(key);
    return { claude, m, texts, found: await m.esc(texts) };
  }

  it("newer rows waiting outside the timeline (it ends with the send, an answer may be among them): never ours, no key", async () => {
    const { claude, m, texts, found } = await escAfter({ timeline: { ...timelineOf(settledLines).timeline, newerWaiting: true } });
    expect(texts).toEqual([]);
    expect(found).toMatchObject({ cancelled: null });
    expect(m.keys).toEqual([]);
    expect(claude.state.input).toBe(observed);
    expect(m.composer()).toBe("");
  });

  it("the saved chat on show before its hand-over: never ours, no key", async () => {
    const { claude, m, texts, found } = await escAfter({ timeline: timelineOf(settledLines).timeline, catchingUp: true });
    expect(texts).toEqual([]);
    expect(found).toMatchObject({ cancelled: null });
    expect(m.keys).toEqual([]);
    expect(claude.state.input).toBe(observed);
  });

  it("a timeline not yet read to the transcript's end: never ours, no key", async () => {
    const { m, texts, found } = await escAfter({ timeline: timelineOf(settledLines).timeline, caughtUp: false });
    expect(texts).toEqual([]);
    expect(found).toMatchObject({ cancelled: null });
    expect(m.keys).toEqual([]);
  });

  it("the same timeline once current and unanswered: taken, the box cleared, the composer holds the seven lines", async () => {
    const { claude, m, texts, found } = await escAfter({ timeline: timelineOf(settledLines).timeline });
    expect(texts).toEqual([seven]);
    expect(found).toMatchObject({ cancelled: seven, cleared: true });
    expect(m.keys).toEqual([oneRow]);
    expect(claude.state.input).toBe("");
    expect(m.composer()).toBe(seven);
  });

  it("the page's rule for a current timeline, and the transcript check with newer rows waiting", () => {
    const timeline = timelineOf(settledLines).timeline;
    const live = { status: "live" } as const;
    expect(newestAtHand({ state: live, timeline, caughtUp: true })).toBe(true);
    expect(newestAtHand({ state: live, timeline: { ...timeline, newerWaiting: true }, caughtUp: true })).toBe(false);
    expect(newestAtHand({ state: live, timeline, caughtUp: true, catchingUp: true })).toBe(false);
    expect(newestAtHand({ state: live, timeline })).toBe(false);
    expect(newestAtHand({ state: { status: "loading" }, timeline, caughtUp: true })).toBe(false);
    expect(unansweredMessage(timeline, "u1")).toBe(true);
    expect(unansweredMessage({ ...timeline, newerWaiting: true }, "u1")).toBe(false);
  });
});

describe("one box gives back one send", () => {
  const first = "first line of the note\nsecond line of the note\nthird line of the note";
  const second = "another note\nof three lines\nsent after the first";
  const placeholder = "[Pasted text #1 +3 lines]";

  it("two waiting sends of as many lines, Esc, the clear leaves the placeholder, Esc again: the earlier send is not given back, no key beyond the retry", async () => {
    const claude = new FakeClaudeQueue({ working: false });
    const m = mac(claude, placeholder);
    expect(await m.send(first)).toBe("sent");
    expect(await m.send(second)).toBe("sent");
    claude.state.input = placeholder;
    expect(await m.esc()).toMatchObject({ cancelled: second, cleared: false });
    expect(m.keys).toEqual([oneRow, oneRow]);
    expect(m.composer()).toBe(second);
    // The next Esc: the box still shows the claimed send's leftover; the earlier send fits it too, and stays where it is.
    expect(await m.esc()).toMatchObject({ cancelled: null });
    expect(m.keys).toEqual([oneRow, oneRow]);
    expect(m.composer()).toBe(second);
    expect(m.pending.forPane(m.key).map((bubble) => bubble.text)).toEqual([first]);
    // A read sees the box empty (you emptied it in the terminal): the leftover ends.
    m.release();
    claude.state.input = "";
    expect(await m.esc()).toMatchObject({ cancelled: null });
    // Then Claude Code puts the earlier send back as its placeholder: a genuine take-back works.
    claude.state.input = placeholder;
    expect(await m.esc()).toMatchObject({ cancelled: first, cleared: true });
    expect(claude.state.input).toBe("");
    expect(m.keys).toEqual([oneRow, oneRow, oneRow]);
  });

  it("the box holding other text ends the leftover too", async () => {
    const claude = new FakeClaudeQueue({ working: false });
    const m = mac(claude, placeholder);
    expect(await m.send(first)).toBe("sent");
    expect(await m.send(second)).toBe("sent");
    claude.state.input = placeholder;
    expect(await m.esc()).toMatchObject({ cancelled: second, cleared: false });
    m.release();
    claude.state.input = "something you typed";
    expect(await m.esc()).toMatchObject({ cancelled: null });
    claude.state.input = placeholder;
    expect(await m.esc()).toMatchObject({ cancelled: first, cleared: true });
  });

  it("a message shown in words sent twice: the second Esc on its leftover claims nothing and sends no key", async () => {
    const words = "a message of one line";
    const claude = new FakeClaudeQueue({ working: false });
    const m = mac(claude, words);
    expect(await m.send(words)).toBe("sent");
    expect(await m.send(words)).toBe("sent");
    claude.state.input = words;
    expect(await m.esc()).toMatchObject({ cancelled: words, cleared: false });
    expect(m.keys).toEqual([oneRow, oneRow]);
    expect(await m.esc()).toMatchObject({ cancelled: null });
    expect(m.keys).toEqual([oneRow, oneRow]);
    expect(m.composer()).toBe(words);
  });
});

describe("a part of a claimed send left in the box is still its leftover, and the mark belongs to that send", () => {
  it("a send of two lines, then one of four drawn as two placeholders; the clear leaves the first: the next Esc gives back nothing, no key beyond the retry", async () => {
    const older = "first line of the note\nsecond line of the note";
    const newer = "one\ntwo\nthree\nfour";
    const claude = new FakeClaudeQueue({ working: false });
    // The clearing keys take the lower row only, and then nothing more.
    const m = mac(claude, "[Pasted text #1 +2 lines]");
    expect(await m.send(older)).toBe("sent");
    expect(await m.send(newer)).toBe("sent");
    claude.state.input = "[Pasted text #1 +2 lines]\n[Pasted text #2 +2 lines]";
    expect(await m.esc()).toMatchObject({ cancelled: newer, cleared: false });
    expect(m.keys).toHaveLength(2);
    expect(m.composer()).toBe(newer);
    // The first placeholder fits the older send too; it is the newer send's leftover, and the older stays.
    expect(await m.esc()).toMatchObject({ cancelled: null });
    expect(m.keys).toHaveLength(2);
    expect(m.composer()).toBe(newer);
    expect(m.pending.forPane(m.key).map((bubble) => bubble.text)).toEqual([older]);
    // Seen empty, the leftover ends; the older send's own placeholder is then taken.
    m.release();
    claude.state.input = "";
    expect(await m.esc()).toMatchObject({ cancelled: null });
    claude.state.input = "[Pasted text #3 +2 lines]";
    expect(await m.esc()).toMatchObject({ cancelled: older, cleared: true });
  });

  it("the first row of words left, and a short earlier send it fits: the next Esc gives back nothing, no key beyond the retry", async () => {
    const older = "please check the logs";
    const newer = "please check the logs\nand the build output after them";
    const claude = new FakeClaudeQueue({ working: false });
    const m = mac(claude, older);
    expect(await m.send(older)).toBe("sent");
    expect(await m.send(newer)).toBe("sent");
    claude.state.input = newer;
    expect(await m.esc()).toMatchObject({ cancelled: newer, cleared: false });
    expect(m.keys).toHaveLength(2);
    expect(await m.esc()).toMatchObject({ cancelled: null });
    expect(m.keys).toHaveLength(2);
    expect(m.composer()).toBe(newer);
    expect(m.pending.forPane(m.key).map((bubble) => bubble.text)).toEqual([older]);
  });

  it("a new send recorded while the older clear waits for its read: no mark comes back, and the next Esc takes the new send", async () => {
    const writer = {};
    const pane = "w1:p1";
    const sent = new SentTexts();
    const turns = new PaneTurns();
    const older = "first line of the note\nsecond line of the note\nthird line of the note";
    const newer = "another note\nof three lines\nsent after the first";
    let draft = "[Pasted text #1 +3 lines]";
    let cleared = 0;
    let sentAgain = false;
    const site: ClaudeBoxSite = {
      read: async () => claudeScreen({ draft }),
      // The binding calls off a clearing key once the new send went (the pane's input changed).
      keys: async () => {
        if (sentAgain) throw new BoxKeysCalledOff();
        cleared += 1;
        draft = "";
      },
      // While the clear waits for its read: the new send is recorded, and Esc puts it back as its placeholder.
      wait: async () => {
        if (cleared === 1 && !sentAgain) {
          sentAgain = true;
          sent.record(writer, pane, newer);
          draft = "[Pasted text #2 +3 lines]";
        }
      },
    };
    sent.record(writer, pane, older);
    expect(await afterStopOnce(writer, pane, site, sent, turns, undefined, undefined, undefined, [older])).toEqual({ cancelled: older, cleared: false });
    expect(sent.claims(writer, pane).leftover?.()).toBeNull();
    sentAgain = false;
    expect(await afterStopOnce(writer, pane, site, sent, turns, undefined, undefined, undefined, [newer])).toEqual({ cancelled: newer, cleared: true });
    expect(draft).toBe("");
  });
});

describe("a message of one line is matched by its words only, and a placeholder's count is a real one", () => {
  const one = shared.messages["one"]!;
  const two = shared.messages["two"]!;
  /** A placeholder of one line, and a count of zero: neither is ever a message of one line. */
  const boxes = ["[Pasted text #1 +1 line]", "[Pasted text #1 +0 lines]"];

  it("a send of one line whose Return was lost, the box a placeholder: never ours, no key, the box kept (a two-line send as +1 line is taken)", async () => {
    for (const box of boxes) {
      const claude = new FakeClaudeQueue({ working: false });
      const m = mac(claude);
      expect(await m.send(one)).toBe("sent");
      // Its Return was lost, and the box holds a placeholder, its bubble unsettled.
      claude.sent.pop();
      claude.state.input = box;
      expect(await m.send("the next message"), box).toBe("sent");
      expect(m.keys, box).toEqual([]);
      // Nothing cleared it: Herdr types the next message after it, as after any text not Chat's.
      expect(claude.sent, box).toEqual([`${box}the next message`]);
    }
    // The control: a send of two lines shown as `+1 line` (its one line break) is cleared first, and the next goes alone.
    const claude = new FakeClaudeQueue({ working: false });
    const m = mac(claude);
    expect(await m.send(two)).toBe("sent");
    claude.sent.pop();
    claude.state.input = boxes[0]!;
    expect(await m.send("the next message")).toBe("sent");
    expect(m.keys).toEqual([oneRow]);
    expect(claude.sent).toEqual(["the next message"]);
  });

  it("after an Esc, the same boxes: never ours, nothing cleared, nothing put back (the two-line send as +1 line is taken)", async () => {
    for (const box of boxes) {
      const claude = new FakeClaudeQueue({ working: false });
      const m = mac(claude);
      expect(await m.send(one)).toBe("sent");
      claude.state.input = box;
      expect(await m.esc(), box).toMatchObject({ cancelled: null });
      expect(claude.state.input, box).toBe(box);
      expect(m.keys, box).toEqual([]);
      expect(m.composer(), box).toBe("");
      expect(m.pending.forPane(m.key).map((bubble) => bubble.text), box).toEqual([one]);
    }
    const claude = new FakeClaudeQueue({ working: false });
    const m = mac(claude);
    expect(await m.send(two)).toBe("sent");
    claude.state.input = boxes[0]!;
    expect(await m.esc()).toMatchObject({ cancelled: two, cleared: true });
    expect(m.composer()).toBe(two);
    expect(m.keys).toEqual([oneRow]);
  });

  it("a placeholder of one line or a count of zero stands for no run of a longer message either; its words do", () => {
    for (const box of ["[Pasted text #1 +1 line] second line of the note", "[Pasted text #1 +0 lines] second line of the note"]) {
      expect(held(box, two, true), box).toBe("none");
      expect(showsOwnSend(box, two, null, true), box).toBe(false);
    }
    // The message in words with the placeholder before it: within, as for any text before it.
    expect(held(`[Pasted text #1 +1 line] ${two}`, two, true)).toBe("within");
    expect(held(one, one, true)).toBe("mine");
    expect(showsOwnSend(one, one, 120, true)).toBe(true);
  });
});

describe("a placeholder never stands for a picture: the picture shows as its path or its chip", () => {
  /** A box that a clearing key empties; its keys are kept. */
  function box(draft: string) {
    const state = { draft, keys: [] as string[][] };
    const site: ClaudeBoxSite = {
      read: async () => claudeScreen({ draft: state.draft }),
      keys: async (keys) => {
        state.keys.push([...keys]);
        if (keys.includes("ctrl+u")) state.draft = "";
      },
      wait: async () => undefined,
    };
    return { state, site };
  }
  const path = "/Users/fixture/shots/link-step.png";
  /** Your own paste of three lines in the terminal: no chip and no path, the picture shows nowhere. */
  const pastes = ["[Pasted text #1 +3 lines]", "[Pasted text #1 +2 lines]"];

  it("a Send while a picture message of three lines waits, a placeholder alone in the box: no key, not cleared", async () => {
    for (const draft of pastes) {
      const m = box(draft);
      expect(await beforeSend(m.site, [three], undefined, undefined, undefined, [three]), draft).toEqual({ type: "go", cleared: null });
      expect(m.state.keys, draft).toEqual([]);
      expect(m.state.draft, draft).toBe(draft);
    }
  });

  it("the read after an Esc, the same box: nothing taken, no key", async () => {
    for (const draft of pastes) {
      const m = box(draft);
      expect(await afterStop(m.site, three, undefined, undefined, [three]), draft).toEqual({ cancelled: null, cleared: false });
      expect(m.state.keys, draft).toEqual([]);
      expect(m.state.draft, draft).toBe(draft);
    }
  });

  it("with the picture's chip or path shown, first or in its place, the same message is taken by both", async () => {
    for (const draft of [
      "[Image #4] [Pasted text #3 +3 lines]",
      "[Pasted text #3 +3 lines] [Image #4]",
      `[Pasted text #3 +3 lines] ${path}`,
      "[Pasted text #3 +2 lines]\n[Image #4]",
    ]) {
      const send = box(draft);
      expect(await beforeSend(send.site, [three], undefined, undefined, undefined, [three]), draft).toEqual({ type: "go", cleared: three });
      expect(send.state.keys[0], draft).toContain("ctrl+u");
      const esc = box(draft);
      expect(await afterStop(esc.site, three, undefined, undefined, [three]), draft).toEqual({ cancelled: three, cleared: true });
    }
  });

  it("a picture inside a message: a run stops at it, and it must show", () => {
    const middle = `first line of the note\nsecond line ${path}\nthird line of the note\nfourth line of the note`;
    for (const draft of ["[Pasted text #1 +2 lines] [Image #1] [Pasted text #2 +2 lines]", "[Image #1] [Pasted text #1 +4 lines]", `[Pasted text #1 +2 lines] ${path} [Pasted text #2 +2 lines]`]) {
      expect(held(draft, middle, true), draft).toBe("mine");
      expect(showsOwnSend(draft, middle, null, true), draft).toBe(true);
    }
    for (const draft of ["[Pasted text #1 +4 lines]", "[Pasted text #1 +2 lines] [Pasted text #2 +2 lines]", "[Pasted text #1 +2 lines] third line of the note\nfourth line of the note"]) {
      expect(held(draft, middle, true), draft).toBe("none");
      expect(showsOwnSend(draft, middle, null, true), draft).toBe(false);
    }
  });
});

describe("a message shown in words is found in the box at a cost of the box and the message together", () => {
  /** `rows` rows of `columns` characters, one short field over and over, as a table of numbers left in the box. */
  const table = (columns: number, rows: number): string => Array.from({ length: rows }, () => "4|".repeat(columns / 2)).join("\n");
  /** The box: 54 rows. The message: 26 of the same rows, its last field or its second one changed, so a near match starts at every other place. */
  const layout = (columns: number) => ({
    box: table(columns, 54),
    lastOff: table(columns, 26).slice(0, -1) + "9",
    secondOff: "4|9" + table(columns, 26).slice(3),
  });

  it("the message differs at its last field: twice the size is about twice the comparisons, and nothing is ours", () => {
    const one = layout(100);
    const two = layout(200);
    const small = heldInPlaceCounted(one.box, one.lastOff);
    const large = heldInPlaceCounted(two.box, two.lastOff);
    expect([small.held, large.held]).toEqual(["none", "none"]);
    expect([held(one.box, one.lastOff), held(two.box, two.lastOff)]).toEqual(["none", "none"]);
    expect([isOwn(two.box, two.lastOff), showsOwnSend(two.box, two.lastOff, null)]).toEqual([false, false]);
    expect(large.compared / small.compared).toBeGreaterThan(1.5);
    expect(large.compared / small.compared).toBeLessThan(2.5);
  });

  it("differing early, the message alone and with your typing around it: about twice, and the answers as before", () => {
    const one = layout(100);
    const two = layout(200);
    const cases: [string, (shape: ReturnType<typeof layout>) => [string, string], Held][] = [
      ["second field off", (shape) => [shape.box, shape.secondOff], "none"],
      ["the message alone", (shape) => [shape.box, shape.box], "mine"],
      ["typing before and after", (shape) => ["ok " + shape.box + " thanks", shape.box], "within"],
    ];
    for (const [name, make, answer] of cases) {
      const [smallBox, smallText] = make(one);
      const [largeBox, largeText] = make(two);
      const small = heldInPlaceCounted(smallBox, smallText);
      const large = heldInPlaceCounted(largeBox, largeText);
      expect([small.held, large.held, held(largeBox, largeText)], name).toEqual([answer, answer, answer]);
      expect(large.compared / small.compared, name).toBeGreaterThan(1.5);
      expect(large.compared / small.compared, name).toBeLessThan(2.5);
    }
  });
});
