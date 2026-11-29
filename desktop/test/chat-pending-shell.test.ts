// A `!` line sent from Chat to Claude Code (a shell line): Claude Code runs it at once and records it as a command
// row of yours (`<bash-input>`), never as your message. Its bubble settles into that row, is never called Queued and
// is never taken back (src/shared/chat/pending.ts `shellCommand`, src/renderer/chat/take-back.ts `queuedSends`).
// Every other message, `!` or not, is as before.

import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

import { notSentLabel, notSentWhileWorkingMs, pendingLabel, PendingBackstop, PendingMessages, shellCommand, type PendingMessage } from "../src/shared/chat/pending";
import { turnToolCalls, type ChatTimeline } from "../src/shared/chat/model";
import { backstopMs, takeBackTexts } from "../src/shared/claude-screen";
import { at, queued, reply, timelineOf, tool, upload, user } from "./support/chat-lines";
import { HookHost, elements } from "./support/fake-hooks";
import { claudeScreen } from "./support/claude-screens";
import { afterStop, beforeSend, SentTexts, type ClaudeBoxSite } from "../src/main/herdr/claude-box";
import { takeBackAfterStop } from "../src/renderer/chat/esc-back";
import { sendBound, type SendSite } from "../src/main/herdr/send";
import { FakeClaudeQueue } from "./support/claude-queue-screens";

vi.mock("react", async (importOriginal) => {
  const actual = await importOriginal<typeof import("react")>();
  const { fakeReact } = await import("./support/fake-hooks");
  const hooks = { ...fakeReact, useLayoutEffect: fakeReact.useEffect };
  return { ...actual, ...hooks, default: { ...actual, ...hooks } };
});

const { PendingBubble } = await import("../src/renderer/chat/ChatView");
const { pendingMessages, sendWithPending } = await import("../src/renderer/chat/chat-state");
const { composerDrafts } = await import("../src/renderer/components/composer-drafts");
const { queuedSends, TakeBacks } = await import("../src/renderer/chat/take-back");

const key = "host/w1:p1";
const scope = { terminalID: "t1", session: "s-1" };
/** Milliseconds for `stamp(second)` (the transcript's clock). */
const ms = (second: number): number => at(second) * 1_000;

/** Claude Code working on your first message: a running turn. */
const working = [user("Run the scroll tests", "u1", 0), tool("toolu_1", "swift test", "a1", 2)];
/** The same turn ended: the agent idle. */
const idle = [user("Run the scroll tests", "u1", 0), reply("All green.", "a1", 2, true)];
/** Claude Code's record of a `!` command: its command row of yours, then its output. */
const shellRow = (command: string, uuid: string, second: number): string[] => [
  user(`<bash-input>${command}</bash-input>`, uuid, second),
  user("<bash-stdout>ok</bash-stdout><bash-stderr></bash-stderr>", `${uuid}-out`, second + 1),
];
const timeline = (lines: readonly string[]): ChatTimeline => timelineOf(lines).timeline;
/** Your command rows the timeline shows, by their command. */
const commandRows = (shown: ChatTimeline): string[] =>
  shown.turns.flatMap((turn) => turnToolCalls(turn).filter((call) => call.isUserShell).map((call) => call.target));
const labels = (store: PendingMessages, agentWorking: boolean, now: number): string[] => store.forPane(key).map((item) => pendingLabel(item, agentWorking, now));
const texts = (items: readonly PendingMessage[]): string[] => items.map((item) => item.text);

/** A store following the pane's live transcript `lines`, with a send of `text` Herdr took. */
function sentInto(lines: readonly string[], text: string, second: number, kind: string | null = "claude"): { store: PendingMessages; id: string } {
  const store = new PendingMessages();
  store.reconcile(new Map([[key, scope]]), () => true);
  store.observe(key, timeline(lines));
  const id = store.add(key, text, ms(second), scope, false, kind);
  store.delivered(id);
  return { store, id };
}

describe("what counts as a shell line", () => {
  it("is a `!` and a command sent to Claude Code with nothing attached; spaces before and after the `!` and several lines too", () => {
    expect(shellCommand("!npm test", "claude")).toBe("npm test");
    expect(shellCommand("  !  git status --short  ", "claude")).toBe("git status --short");
    expect(shellCommand("!echo one\necho two", "claude")).toBe("echo one\necho two");
    expect(shellCommand('!printf "%s" "a  b"', "claude")).toBe('printf "%s" "a  b"');
    expect(shellCommand("\t! \techo one\r\necho two \n", "claude")).toBe("echo one\necho two");
    expect(shellCommand("!ls", "Claude")).toBe("ls");
  });

  it("is never a lone `!`, a `!` later in the text, a line with an attachment, nor a line to another agent or a shell", () => {
    expect(shellCommand("!", "claude")).toBeNull();
    expect(shellCommand("  !   ", "claude")).toBeNull();
    expect(shellCommand("run it! now", "claude")).toBeNull();
    expect(shellCommand(`!open ${upload}`, "claude")).toBeNull();
    expect(shellCommand("!ls", "codex")).toBeNull();
    expect(shellCommand("!ls", null)).toBeNull();
  });
});

describe("a shell line settles into its command row", () => {
  it("sent while the agent works: never Queued, no take-back, and it goes when its row shows, the row there once", () => {
    const { store } = sentInto(working, "!npm test", 10);
    expect(labels(store, true, ms(10))).toEqual(["Sent"]);
    expect(labels(store, true, ms(10) + 60_000)).toEqual(["Sent"]);
    expect(queuedSends(store.forPane(key), "t1")).toEqual([]);
    expect(store.afterEscTexts(key)).toEqual([]);
    const shown = timeline([...working, ...shellRow("npm test", "b1", 12)]);
    store.observe(key, shown);
    expect(store.forPane(key)).toEqual([]);
    expect(commandRows(shown)).toEqual(["npm test"]);
  });

  it("sent while the agent is idle: the ordinary words, and it goes when its row shows", () => {
    const store = new PendingMessages();
    store.reconcile(new Map([[key, scope]]), () => true);
    store.observe(key, timeline(idle));
    const id = store.add(key, "!git status --short", ms(10), scope, false, "claude");
    expect(labels(store, false, ms(10))).toEqual([""]);
    expect(labels(store, false, ms(12))).toEqual(["Sending…"]);
    expect(labels(store, true, ms(12))).toEqual(["Sending…"]);
    store.delivered(id);
    expect(labels(store, false, ms(12))).toEqual(["Sent"]);
    const shown = timeline([...idle, ...shellRow("git status --short", "b1", 12)]);
    store.observe(key, shown);
    expect(store.forPane(key)).toEqual([]);
    expect(commandRows(shown)).toEqual(["git status --short"]);
  });

  it("matches the command as written: the `!`, the white space after it and both ends off, nothing inside changed", () => {
    const { store } = sentInto(working, " \t!  echo one\r\necho two \n", 10);
    store.observe(key, timeline([...working, ...shellRow("echo one\necho two", "b1", 12)]));
    expect(store.forPane(key)).toEqual([]);
  });

  it("a row whose command differs only inside by white space or by its lines is another command: the bubble stays", () => {
    const spaced = sentInto(working, '!printf "%s" "a  b"', 10);
    spaced.store.observe(key, timeline([...working, ...shellRow('printf "%s" "a b"', "b1", 12)]));
    expect(texts(spaced.store.forPane(key))).toEqual(['!printf "%s" "a  b"']);
    const lines = sentInto(working, "!echo one\necho two", 10);
    lines.store.observe(key, timeline([...working, ...shellRow("echo one echo two", "b1", 12)]));
    expect(texts(lines.store.forPane(key))).toEqual(["!echo one\necho two"]);
    const indented = sentInto(working, "!echo one\n  echo two", 10);
    indented.store.observe(key, timeline([...working, ...shellRow("echo one\necho two", "b1", 12)]));
    expect(texts(indented.store.forPane(key))).toEqual(["!echo one\n  echo two"]);
  });

  it("two sends of one command: one row settles the first, the next row the second", () => {
    const store = new PendingMessages();
    store.reconcile(new Map([[key, scope]]), () => true);
    store.observe(key, timeline(working));
    store.delivered(store.add(key, "!make lint", ms(10), scope, false, "claude"));
    const second = store.add(key, "!make lint", ms(11), scope, false, "claude");
    store.delivered(second);
    const one = [...working, ...shellRow("make lint", "b1", 12)];
    store.observe(key, timeline(one));
    expect(store.forPane(key).map((item) => item.id)).toEqual([second]);
    // The same timeline again settles nothing more.
    store.observe(key, timeline(one));
    expect(store.forPane(key).map((item) => item.id)).toEqual([second]);
    store.observe(key, timeline([...one, ...shellRow("make lint", "b2", 14)]));
    expect(store.forPane(key)).toEqual([]);
  });

  it("a row from before the send, another command after it, or a line typed by hand with more: the bubble stays", () => {
    const before = [...working, ...shellRow("npm test", "b0", 4)];
    const { store } = sentInto(before, "!npm test", 10);
    store.observe(key, timeline([...before, ...shellRow("npm run lint", "b1", 12), ...shellRow("npm test -- --watch", "b2", 14)]));
    expect(texts(store.forPane(key))).toEqual(["!npm test"]);
    // Load earlier brings an older row of the same command, before the baseline: it takes no bubble either.
    store.observe(key, timeline([...shellRow("npm test", "b-old", 0), ...before, ...shellRow("npm run lint", "b1", 12)]));
    expect(texts(store.forPane(key))).toEqual(["!npm test"]);
    // Its own row, after the send: it goes.
    store.observe(key, timeline([...before, ...shellRow("npm run lint", "b1", 12), ...shellRow("npm test", "b3", 16)]));
    expect(store.forPane(key)).toEqual([]);
  });

  it("never settles another bubble, and a joined message of yours never settles it", () => {
    const { store } = sentInto(working, "and then deploy", 10);
    store.delivered(store.add(key, "!npm test", ms(11), scope, false, "claude"));
    // A message holding both texts: the containment rule takes neither the shell line nor, through it, the other.
    const joined = user("and then deploy !npm test", "u2", 12);
    store.observe(key, timeline([...working, joined]));
    expect(texts(store.forPane(key))).toEqual(["and then deploy", "!npm test"]);
    // After your stop, the shell line's row settles the shell line only: the older bubble is not taken for one
    // Claude Code took back from its queue.
    const stop = user([{ type: "text", text: "[Request interrupted by user]" }], "i1", 13);
    store.observe(key, timeline([...working, joined, stop, ...shellRow("npm test", "b1", 14)]));
    expect(texts(store.forPane(key))).toEqual(["and then deploy"]);
  });

  it("sent first in a new session whose transcript was not found: it settles into the first command row of its text", () => {
    const store = new PendingMessages();
    store.reconcile(new Map([[key, scope]]), () => true);
    const id = store.add(key, "!ls -la", ms(10), scope, true, "claude");
    store.delivered(id);
    expect(store.forPane(key)[0]?.noTranscript).toBe(true);
    // The pane's first live transcript, written with the command: its row is the send's, not its baseline.
    const first = timeline([...shellRow("ls -la", "b1", 11), reply("That is the folder.", "a1", 13, true)]);
    store.observe(key, first);
    expect(store.forPane(key)).toEqual([]);
    expect(commandRows(first)).toEqual(["ls -la"]);
  });

  it("no row within the bound: the backstop's own words, as for any message", async () => {
    const { store } = sentInto(working, "!sleep 900", 10);
    let run: (() => void) | null = null;
    let now = ms(10);
    const backstop = new PendingBackstop(
      store,
      (fire) => ((run = fire), 1),
      () => undefined,
      () => now,
    );
    backstop.watch(key, "working", async () => false);
    now = ms(10) + notSentWhileWorkingMs;
    run!();
    expect(labels(store, true, now)).toEqual([notSentLabel]);
    // Idle the same bound: never the 5 s one, and Claude's screen is never read for it.
    const quiet = sentInto(idle, "!sleep 900", 10).store;
    let idleRun: (() => void) | null = null;
    let asked = 0;
    let idleNow = ms(10);
    new PendingBackstop(
      quiet,
      (fire, wait) => (expect(wait).toBe(notSentWhileWorkingMs), (idleRun = fire), 2),
      () => undefined,
      () => idleNow,
    ).watch(key, "idle", async () => (asked += 1, false));
    idleNow = ms(10) + notSentWhileWorkingMs;
    idleRun!();
    for (let i = 0; i < 5; i += 1) await Promise.resolve();
    expect(asked).toBe(0);
    expect(labels(quiet, false, idleNow)).toEqual([notSentLabel]);
    // Its row late after all: the "Not sent" bubble goes, as any message's does.
    quiet.observe(key, timeline([...idle, ...shellRow("sleep 900", "b1", 920)]));
    expect(quiet.forPane(key)).toEqual([]);
  });
});

describe("nothing that reads Claude Code's box takes a shell line", () => {
  /** Claude Code's box holding `draft`, and the keys sent to it. */
  function box(draft: string) {
    const state = { draft, keys: [] as string[] };
    const site: ClaudeBoxSite = {
      read: async () => claudeScreen({ draft: state.draft }),
      keys: async (keys) => {
        state.keys.push(...keys);
        if (keys.includes("ctrl+u")) state.draft = "";
      },
      wait: async () => undefined,
    };
    return { state, site };
  }
  const writer = {};
  const shell = "!echo one\necho two\necho three";
  const ordinary = "also check the iPad layout";
  /** What Esc's read after a stop finds of the sends recorded (main's afterStop), and what the page then puts back. */
  async function escAfter(sends: readonly (readonly [string, boolean])[], draft: string) {
    const texts = new SentTexts();
    for (const [text, isShell] of sends) texts.record(writer, "w1:p1", text, undefined, isShell);
    const claude = box(draft);
    const found = await afterStop(claude.site, texts.claims(writer, "w1:p1"), undefined, undefined, sends.map(([text]) => text));
    let composer = "";
    const store = new PendingMessages();
    takeBackAfterStop(
      { drafts: { get: () => ({ text: composer }), edit: (_key: string, next: string) => void (composer = next) } as never, pending: store, landing: () => undefined, note: () => undefined },
      key,
      found,
    );
    return { found, claude, composer };
  }

  it("main remembers each send to Claude Code with whether it is a shell line, and keeps a shell line out of its own texts", async () => {
    const claude = new FakeClaudeQueue({ queued: [] });
    const texts = new SentTexts();
    const remembered: (readonly [string, boolean])[] = [];
    const site: SendSite = {
      writer: { prompt: async (_pane, text) => claude.prompt(text), sendInput: async () => undefined, sendText: async () => undefined, agentKeys: async (_pane, keys) => claude.keys(keys) },
      fresh: async () => true,
      pane: () => ({ paneID: "w1:p1", terminalID: "t1", workspaceID: "w1", tabID: "w1:t1", focused: false, agent: "claude", agentStatus: "working", revision: 1 }) as never,
      agent: () => ({ paneID: "w1:p1", agent: "claude", terminalID: "t1" }) as never,
      box: {
        site: { read: async () => claude.read(), keys: async (keys) => claude.keys(keys), wait: async () => undefined },
        own: () => texts.recent(writer, "w1:p1"),
        sent: (text, _run, isShell) => {
          remembered.push([text, isShell === true]);
          texts.record(writer, "w1:p1", text, undefined, isShell === true);
        },
      },
    };
    const binding = { terminalID: "t1", isAgent: true, kind: "claude", session: null };
    await sendBound(site, "w1:p1", ordinary, binding);
    await sendBound(site, "w1:p1", "!npm test", binding);
    expect(remembered).toEqual([
      [ordinary, false],
      ["!npm test", true],
    ]);
    expect(texts.recent(writer, "w1:p1")).toEqual([ordinary]);
    expect(texts.claims(writer, "w1:p1").last()).toBe(ordinary);
  });

  it("the pane's kind gone from the snapshot taken during the write: a shell send is still remembered as one, an ordinary send as ours", async () => {
    for (const [text, isShell] of [
      ["!npm test", true],
      [ordinary, false],
    ] as const) {
      const claude = new FakeClaudeQueue({ queued: [] });
      const texts = new SentTexts();
      let known = true;
      const site: SendSite = {
        writer: {
          prompt: async (_pane, sent) => {
            claude.prompt(sent);
            // The snapshot that comes in while the write goes names no agent for the pane.
            known = false;
          },
          sendInput: async () => undefined,
          sendText: async () => undefined,
          agentKeys: async (_pane, keys) => claude.keys(keys),
        },
        fresh: async () => true,
        pane: () => ({ paneID: "w1:p1", terminalID: "t1", workspaceID: "w1", tabID: "w1:t1", focused: false, agent: known ? "claude" : undefined, agentStatus: "working", revision: 1 }) as never,
        agent: () => (known ? ({ paneID: "w1:p1", agent: "claude", terminalID: "t1" } as never) : null),
        box: {
          site: { read: async () => claude.read(), keys: async (keys) => claude.keys(keys), wait: async () => undefined },
          own: () => texts.recent(writer, "w1:p1"),
          sent: (sent, _run, shell) => texts.record(writer, "w1:p1", sent, undefined, shell === true),
        },
      };
      await sendBound(site, "w1:p1", text, { terminalID: "t1", isAgent: true, kind: "claude", session: null });
      expect(claude.sent.length + claude.state.queued.length, text).toBe(1);
      const esc = box(text);
      const found = await afterStop(esc.site, texts.claims(writer, "w1:p1"), undefined, undefined, [text]);
      expect(found.cancelled, text).toBe(isShell ? null : text);
      expect(esc.state.draft, text).toBe(isShell ? text : "");
    }
  });

  it("Esc after a shell send whose text Claude's box holds: nothing claimed, nothing cleared, nothing put back", async () => {
    const esc = await escAfter([["!npm test", true]], "!npm test");
    expect(esc.found.cancelled).toBeNull();
    expect(esc.claude.state).toEqual({ draft: "!npm test", keys: [] });
    expect(esc.composer).toBe("");
  });

  it("Esc with an ordinary message queued before the shell line: only the ordinary one comes back", async () => {
    const esc = await escAfter([
      [ordinary, false],
      ["!npm test", true],
    ], ordinary);
    expect(esc.found).toEqual({ cancelled: ordinary, cleared: true });
    expect(esc.composer).toBe(ordinary);
  });

  it("a pasted draft of three lines at Send while a shell line of three lines waits is left alone; an ordinary one's is cleared", async () => {
    const placeholder = "[Pasted text #1 +3 lines]";
    const paneOf = (text: string): string => (text === shell ? "w8:p1" : "w8:p2");
    for (const [text, isShell] of [
      [shell, true],
      ["one\ntwo\nthree", false],
    ] as const) {
      const texts = new SentTexts();
      const seen: (readonly string[])[] = [];
      const sending = async (_host: string, _pane: string, _text: string, unsettled: readonly string[]): Promise<void> => void seen.push(unsettled);
      await sendWithPending(sending, "box-host", paneOf(text), text, true, null, Date.now, false, {}, "claude");
      texts.record(writer, paneOf(text), text, undefined, isShell);
      await sendWithPending(sending, "box-host", paneOf(text), "the next one", true, null, Date.now, false, {}, "claude");
      const claude = box(placeholder);
      const result = await beforeSend(claude.site, texts.recent(writer, paneOf(text)), undefined, undefined, undefined, seen[1]!);
      if (isShell) {
        expect(seen[1]).toEqual([]);
        expect(result).toEqual({ type: "go", cleared: null });
        expect(claude.state.draft).toBe(placeholder);
      } else {
        expect(seen[1]).toEqual([text]);
        expect(result).toEqual({ type: "go", cleared: text });
      }
    }
  });
});

describe("ordinary messages claim first; a shell line takes its row", () => {
  /** A store following `lines` with sends of `sends` (text, second, agent kind) Herdr took, in order. */
  function sends(lines: readonly string[], list: readonly (readonly [string, number, string | null])[]): { store: PendingMessages; ids: string[] } {
    const store = new PendingMessages();
    store.reconcile(new Map([[key, scope]]), () => true);
    store.observe(key, timeline(lines));
    const ids = list.map(([text, second, kind]) => {
      const id = store.add(key, text, ms(second), scope, false, kind);
      store.delivered(id);
      return id;
    });
    return { store, ids };
  }

  it("an earlier shell line and a later ordinary message of the same text, then one message: the ordinary one settles, the shell line waits", () => {
    // The later send went before the pane's agent was known: an ordinary message.
    const { store, ids } = sends(working, [
      ["!npm test", 10, "claude"],
      ["!npm test", 11, null],
    ]);
    store.observe(key, timeline([...working, user("!npm test", "u2", 12)]));
    expect(store.forPane(key).map((item) => item.id)).toEqual([ids[0]]);
    expect(store.forPane(key)[0]?.shell).toBe("npm test");
  });

  it("a shell line with both its row and a message of its text takes the row, leaving the message to the ordinary one", () => {
    const { store } = sends(working, [
      ["!npm test", 10, "claude"],
      ["!npm test", 11, null],
    ]);
    store.observe(key, timeline([...working, user("!npm test", "u2", 12), ...shellRow("npm test", "b1", 13)]));
    expect(store.forPane(key)).toEqual([]);
  });

  it("no row and no ordinary claimant: it takes a message of yours of its whole line, and only of its whole line", () => {
    const literal = sends(working, [["!npm test", 10, "claude"]]);
    literal.store.observe(key, timeline([...working, user("!npm test", "u2", 12)]));
    expect(literal.store.forPane(key)).toEqual([]);
    const other = sends(working, [["!npm test", 10, "claude"]]);
    other.store.observe(key, timeline([...working, user("! npm test", "u2", 12)]));
    expect(texts(other.store.forPane(key))).toEqual(["!npm test"]);
  });
});

describe("with no row, a message of yours settles a shell line only as written", () => {
  const sent = '!printf "%s" "a  b"';
  it("a message of the line with its inside squeezed: the bubble stays; the line exactly as sent: it settles", () => {
    const squeezed = sentInto(working, sent, 10);
    squeezed.store.observe(key, timeline([...working, user('!printf "%s" "a b"', "u2", 12)]));
    expect(texts(squeezed.store.forPane(key))).toEqual([sent]);
    const exact = sentInto(working, sent, 10);
    exact.store.observe(key, timeline([...working, user(sent, "u2", 12)]));
    expect(exact.store.forPane(key)).toEqual([]);
  });

  it("the same for a send made with no session named, in its first live transcript", () => {
    for (const [shown, settles] of [
      ['!printf "%s" "a b"', false],
      [sent, true],
    ] as const) {
      const store = new PendingMessages();
      const unnamed = { terminalID: "t1", session: null };
      store.reconcile(new Map([[key, unnamed]]), () => true);
      store.delivered(store.add(key, sent, ms(10), unnamed, false, "claude"));
      expect(store.forPane(key)[0]?.noSession, shown).toBe(true);
      store.observe(key, timeline([...working, user(shown, "u2", 12)]));
      expect(texts(store.forPane(key)), shown).toEqual(settles ? [] : [sent]);
    }
  });
});

describe("the work a pane of ordinary messages costs", () => {
  it("guard: observing with ordinary bubbles waiting flattens the timeline once", () => {
    const { store } = sentInto(working, "check the iPad layout", 10, "claude");
    store.delivered(store.add(key, "and the Mac one", ms(11), scope, false, "claude"));
    const shown = timeline([...working, reply("Looking.", "a2", 12)]);
    let flattened = 0;
    const turns = [...shown.turns];
    const flatMap = turns.flatMap.bind(turns);
    turns.flatMap = ((...args: Parameters<typeof flatMap>) => ((flattened += 1), flatMap(...args))) as typeof turns.flatMap;
    store.observe(key, { ...shown, turns });
    expect(store.forPane(key)).toHaveLength(2);
    expect(flattened).toBe(1);
  });
});

describe("every other message is as before", () => {
  it("a `!` later in the text, a lone `!`, a `!` line with an attachment, a `!` line to another agent: Queued while the agent works", () => {
    for (const [text, kind] of [
      ["run it! now", "claude"],
      ["!", "claude"],
      [`!open ${upload}`, "claude"],
      ["!ls", "codex"],
    ] as const) {
      const { store } = sentInto(working, text, 10, kind);
      expect(store.forPane(key)[0]?.shell, text).toBeUndefined();
      expect(labels(store, true, ms(10)), text).toEqual(["Queued"]);
      expect(texts(queuedSends(store.forPane(key), "t1")), text).toEqual([text]);
      expect(store.afterEscTexts(key), text).toEqual([text]);
    }
  });

  it("a `!` line to another agent is never settled by a command row, and still by its own message", () => {
    const { store } = sentInto(working, "!ls", 10, "codex");
    store.observe(key, timeline([...working, ...shellRow("ls", "b1", 12)]));
    expect(texts(store.forPane(key))).toEqual(["!ls"]);
    store.observe(key, timeline([...working, ...shellRow("ls", "b1", 12), queued("!ls", "q1", "s1", 14)]));
    expect(store.forPane(key)).toEqual([]);
  });
});

describe("take-back acts on the ordinary message only", () => {
  beforeEach(() => {
    pendingMessages.clear();
    composerDrafts.clear();
  });
  afterEach(() => {
    pendingMessages.clear();
    composerDrafts.clear();
  });

  it("Esc's take-back and the bubble's Take back: the ordinary queued message goes back, the shell line stays", async () => {
    pendingMessages.reconcile(new Map([[key, scope]]), () => true);
    pendingMessages.observe(key, timeline(working));
    const send = async (): Promise<void> => undefined;
    await sendWithPending(send, "host", "w1:p1", "also check the iPad layout", true, scope, () => ms(10), false, {}, "claude");
    await sendWithPending(send, "host", "w1:p1", "!npm test", true, scope, () => ms(11), false, {}, "claude");
    const [ordinary, shell] = pendingMessages.forPane(key);
    expect(shell?.shell).toBe("npm test");
    expect(texts(queuedSends(pendingMessages.forPane(key), "t1"))).toEqual(["also check the iPad layout"]);
    expect(pendingMessages.afterEscTexts(key)).toEqual(["also check the iPad layout"]);
    // The bubbles as Chat draws them while Claude works: Take back under the ordinary one only.
    const takeBackOn = (message: PendingMessage): boolean => {
      const ui = new HookHost(PendingBubble as (props: object) => unknown, { message, working: true, now: ms(12), onMenu: () => undefined, onTakeBack: () => undefined });
      ui.render();
      return elements(ui.tree).some((element) => element.type === "button" && element.props["children"] === "Take back");
    };
    expect(takeBackOn(ordinary!)).toBe(true);
    expect(takeBackOn(shell!)).toBe(false);
    // The take-back (Esc's first press, Up, or the link) hands main the ordinary text only.
    const asked: string[][] = [];
    const end = await new TakeBacks().run(
      {
        bridge: { takeBackQueued: async (_h, _p, _b, sent) => (asked.push([...sent]), { type: "taken", texts: [...sent], note: takeBackTexts.taken }) },
        drafts: composerDrafts,
        pending: pendingMessages,
        landing: () => undefined,
        note: () => undefined,
      },
      "host",
      "w1:p1",
      key,
      {} as never,
      queuedSends(pendingMessages.forPane(key), "t1"),
    );
    expect(end).toBe("taken");
    expect(asked).toEqual([["also check the iPad layout"]]);
    expect(texts(pendingMessages.forPane(key))).toEqual(["!npm test"]);
    expect(composerDrafts.get(key).text).toBe("also check the iPad layout");
    // A take-back of the same words never takes the shell line.
    expect(pendingMessages.takeBack(key, "!npm test")).toBe(false);
    expect(texts(pendingMessages.forPane(key))).toEqual(["!npm test"]);
  });
});

/** Timers on a clock the test moves: what is due runs, oldest first, with the promises it starts. */
function testClock(start: number) {
  let now = start;
  const timers: { run: () => void; at: number; live: boolean }[] = [];
  return {
    now: () => now,
    schedule: (run: () => void, ms: number): unknown => {
      const timer = { run, at: now + ms, live: true };
      timers.push(timer);
      return timer;
    },
    cancel: (timer: unknown): void => {
      (timer as { live: boolean }).live = false;
    },
    async to(at: number): Promise<void> {
      for (;;) {
        const due = timers.filter((timer) => timer.live && timer.at <= at).sort((a, b) => a.at - b.at)[0];
        if (due === undefined) break;
        now = Math.max(now, due.at);
        due.live = false;
        due.run();
        for (let i = 0; i < 10; i += 1) await Promise.resolve();
      }
      now = at;
    },
  };
}

describe("a shell line whose command takes long", () => {
  const sent = ms(10);
  /** The moments a long command may still run with no row yet: 6 s, 60 s and 9 minutes after the send. */
  const moments = [6_000, 60_000, 9 * 60_000];

  /** A shell line sent to the pane, the backstop watching as Chat does (again on each change), Claude's screen showing no queue. */
  function watched(lines: readonly string[], status: () => string, ordinary = false) {
    const store = new PendingMessages();
    store.reconcile(new Map([[key, scope]]), () => true);
    store.observe(key, timeline(lines));
    if (ordinary) store.delivered(store.add(key, "also check the iPad layout", sent - 1_000, scope, false, "claude"));
    const id = store.add(key, "!npm run e2e", sent, scope, false, "claude");
    store.delivered(id);
    const clock = testClock(sent);
    let reads = 0;
    const backstop = new PendingBackstop(store, clock.schedule, clock.cancel, clock.now);
    const watch = (): void => backstop.watch(key, status(), async () => ((reads += 1), false));
    store.subscribe(watch);
    watch();
    const shell = (): PendingMessage | undefined => store.forPane(key).find((item) => item.id === id);
    return { store, clock, watch, shell, reads: () => reads, id };
  }

  for (const [name, lines] of [
    ["idle", idle],
    ["working", working],
  ] as const) {
    it(`agent ${name}: never Not sent and nothing put back before the long bound, the idle word shown; at the bound the existing words`, async () => {
      const pane = watched(lines, () => name);
      for (const moment of moments) {
        await pane.clock.to(sent + moment);
        expect(pane.shell()?.state, `${moment} ms`).toBe("sent");
        expect(pendingLabel(pane.shell()!, name === "working", sent + moment), `${moment} ms`).toBe("Sent");
        expect(pane.store.takeNotSent(pane.id), `${moment} ms`).toBeNull();
      }
      // No reading of Claude's screen decided anything about it.
      expect(pane.reads()).toBe(0);
      await pane.clock.to(sent + notSentWhileWorkingMs);
      expect(pendingLabel(pane.shell()!, name === "working", sent + notSentWhileWorkingMs)).toBe(notSentLabel);
    });

    for (const moment of [...moments, notSentWhileWorkingMs + 60_000]) {
      it(`agent ${name}: its row landing ${moment / 1_000} s after the send settles it`, async () => {
        const pane = watched(lines, () => name);
        await pane.clock.to(sent + moment);
        // Before its bound it still waits as sent; after it, the existing Not sent.
        expect(pane.shell()?.state).toBe(moment < notSentWhileWorkingMs ? "sent" : "notSent");
        pane.store.observe(key, timeline([...lines, ...shellRow("npm run e2e", "b1", 10 + moment / 1_000)]));
        expect(pane.store.forPane(key)).toEqual([]);
      });
    }
  }

  it("the agent ends its turn while the command still runs: still no short backstop for it", async () => {
    let status = "working";
    const pane = watched(working, () => status);
    await pane.clock.to(sent + 60_000);
    status = "idle";
    pane.watch();
    await pane.clock.to(sent + 9 * 60_000);
    expect(pane.shell()?.state).toBe("sent");
    expect(pane.reads()).toBe(0);
    await pane.clock.to(sent + notSentWhileWorkingMs);
    expect(pane.shell()?.state).toBe("notSent");
  });

  it("an ordinary message beside it gets the short backstop as before; the shell line waits on", async () => {
    const pane = watched(idle, () => "idle", true);
    await pane.clock.to(sent + backstopMs);
    expect(pane.reads()).toBe(1);
    expect(pane.store.forPane(key).map((item) => [item.text, item.state])).toEqual([
      ["also check the iPad layout", "notSent"],
      ["!npm run e2e", "sent"],
    ]);
    await pane.clock.to(sent + 9 * 60_000);
    expect(pane.shell()?.state).toBe("sent");
    expect(pane.reads()).toBe(1);
    await pane.clock.to(sent + notSentWhileWorkingMs);
    expect(pane.shell()?.state).toBe("notSent");
  });

  it("its deadline marks it only: an ordinary message Claude's screen still shows queued keeps its state, label and Take back", async () => {
    const store = new PendingMessages();
    store.reconcile(new Map([[key, scope]]), () => true);
    store.observe(key, timeline(idle));
    const ordinary = store.add(key, "also check the iPad layout", sent - 1_000, scope, false, "claude");
    store.delivered(ordinary);
    const id = store.add(key, "!npm run e2e", sent, scope, false, "claude");
    store.delivered(id);
    const clock = testClock(sent);
    const backstop = new PendingBackstop(store, clock.schedule, clock.cancel, clock.now);
    // The agent idle, its queue on screen holding the ordinary message every time it is read.
    const watch = (): void => backstop.watch(key, "idle", async () => true);
    store.subscribe(watch);
    watch();
    await clock.to(sent + notSentWhileWorkingMs);
    const now = sent + notSentWhileWorkingMs;
    expect(store.forPane(key).map((item) => [item.text, item.state])).toEqual([
      ["also check the iPad layout", "sent"],
      ["!npm run e2e", "notSent"],
    ]);
    expect(labels(store, true, now)).toEqual(["Queued", notSentLabel]);
    expect(texts(queuedSends(store.forPane(key), "t1"))).toEqual(["also check the iPad layout"]);
  });

  it("the ordinary deadlines mark ordinary messages only: a shell line past its bound waits for its own", () => {
    const store = new PendingMessages();
    store.reconcile(new Map([[key, scope]]), () => true);
    store.observe(key, timeline(working));
    const id = store.add(key, "!npm run e2e", sent, scope, false, "claude");
    store.delivered(id);
    const late = sent + notSentWhileWorkingMs + 60_000;
    // The short backstop's mark, then the working one's long bound.
    store.markNotSent(key, null, late);
    store.markNotSent(key, late - notSentWhileWorkingMs, late);
    expect(store.forPane(key).map((item) => item.state)).toEqual(["sent"]);
    store.markNotSent(key, late - notSentWhileWorkingMs, late, "shell");
    expect(store.forPane(key).map((item) => item.state)).toEqual(["notSent"]);
  });
});
