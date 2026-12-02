// A Codex command sent from Chat's box (`/status`) and the cases where no answer shows under its chip. The screens
// are rebuilt from invented values in the shape of a live pane about 150 cells wide: `/status` sent before any
// message, a message and its reply, `/status` again. Each case says whether an answer is shown and, when none is,
// which condition said no and the word the send's speed timings line keeps for it.

import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

import { codexCommandAnswer } from "../src/shared/codex-command";
import { codexAnswerReadLines, readCodexCommandAnswer, sendBound, type SendSite } from "../src/main/herdr/send";
import { agySendReadMs } from "../src/shared/agy-input";
import { promptReadLines } from "../src/shared/prompt/matcher";
import type { AgentInfo, TopologyPaneInfo } from "../src/main/herdr/wire";
import type { AgyCommandAnswer, CommandAnswerEvent } from "../src/shared/ipc-contract";
import type { SendBinding } from "../src/shared/send-binding";
import { commandAnswerWord, SendTimes, speedTiming } from "../src/renderer/speed-watches";
import { CommandRows, commandQuietMs, commandReadMs, sendCommandRow } from "../src/renderer/chat/command-rows";
import { speedLine, speedRecordFrom, type SpeedRecord } from "../src/shared/speed-record";

// MARK: - the screens (every value invented)

const head = ["", "  >_ OpenAI Codex (v9.9.9)", "     /srv/sample-work", ""];
/** `/status` on a pane with no session yet: 18 rows under its command row. */
const firstStatus = [
  "",
  "  >_ OpenAI Codex (v9.9.9)",
  "",
  "  Visit https://example.test/usage for up-to-date",
  "  information on rate limits and credits",
  "",
  "  Model:               model-9-test (reasoning high, summaries auto)",
  "  Model provider:      example",
  "  Directory:           /srv/sample-work",
  "  Permissions:         Workspace (Approve for me)",
  "  Agents.md:           AGENTS.md",
  "  Account:             someone@example.test (Plus)",
  "  Workspace:           00000000-0000-4000-8000-00000000000a",
  "  Collaboration mode:  Default",
  "  Session:             00000000-0000-4000-8000-00000000000b",
  "",
  "  5h limit:            [████████████████████] 100% left (resets 9:00 AM)",
  "  Weekly limit:        [██████████░░░░░░░░░░] 50% left (resets 9:00 AM on 9 Dec)",
  "  Credits:             100 credits",
].slice(1);
/** `/status` once the session has a turn: 20 rows (its thread name and context window added). */
const secondStatus = [
  ...firstStatus.slice(0, 11),
  "  Thread name:         Say hello back",
  ...firstStatus.slice(11, 15),
  "  Context window:      96% left (10K used / 400K)",
  ...firstStatus.slice(15),
];
const turnRows = ["› hello, say hello back", "", "", "• Hello!", "", "  Worked for 2s • 4:31 AM", ""];
const box = "› Ask Codex to do anything";
const boxRows = ["", box, "", "  model-9-test high · /srv/sample-work · Say hello back", "  ← for agents · ? for shortcuts", ""];
/** A `pane.read` of `lines` rows: the last rows of the pane. */
const read = (rows: readonly string[], lines = promptReadLines): string => rows.slice(-lines).join("\n");

const startScreen = [...head, ...boxRows];
const afterFirst = [...head, "/status", "", ...firstStatus, "", "", ...boxRows];
const beforeSecond = [...head, "/status", "", ...firstStatus, "", "", ...turnRows, ...boxRows];
const afterSecond = [...head, "/status", "", ...firstStatus, "", "", ...turnRows, "/status", "", ...secondStatus, "", "", ...boxRows];

// MARK: - a Codex pane on a fake link

const bindNamed: SendBinding = { terminalID: "t1", isAgent: true, kind: "codex", session: "s-1", run: { connection: 1, arrival: 1 } };
const bindNew: SendBinding = { ...bindNamed, session: null };

function pane(): TopologyPaneInfo {
  return { paneID: "w1:p1", terminalID: "t1", workspaceID: "w1", tabID: "w1:t1", focused: false, agentStatus: "idle", revision: 1n as never, agent: "codex" };
}

interface LinkOptions {
  readonly session: boolean;
  /** Each request's time on the link (ms). */
  readonly latency: number;
  /** The read before the line: its own time, or "fails". */
  readonly before: number | "fails";
  readonly beforeScreen: string;
  readonly after: (readAfter: number) => string;
}

/** A send site whose requests each take their time on the fake clock; the start screen's guard reads `beforeScreen`. */
function link(options: LinkOptions) {
  const log: [string, number][] = [];
  const answers: AgyCommandAnswer[] = [];
  const words: (string | undefined)[] = [];
  const prompts: string[] = [];
  const wait = (ms: number) => new Promise<void>((resolve) => setTimeout(resolve, ms));
  const write = (name: string) => async () => {
    log.push([name, Date.now()]);
    await wait(options.latency);
  };
  let readsAfter = 0;
  let returned = false;
  const agent = (): AgentInfo => ({
    paneID: "w1:p1",
    agent: "codex",
    terminalID: "t1",
    ...(options.session ? { agentSession: { source: "herdr:codex", agent: "codex", kind: "id", value: "s-1" } } : {}),
  }) as AgentInfo;
  const site: SendSite = {
    writer: {
      prompt: async (_pane: string, text: string) => {
        prompts.push(text);
        await write("prompt")();
      },
      sendInput: write("input"),
      sendText: write("pane.send_text"),
      agentKeys: async () => {
        log.push(["agent.send_keys Enter", Date.now()]);
        await wait(options.latency);
        returned = true;
      },
    },
    fresh: async () => {
      log.push(["session.snapshot", Date.now()]);
      await wait(options.latency);
      return true;
    },
    pane,
    agent,
    run: () => ({ connection: 1, arrival: 1 }),
    commandRead: async () => {
      log.push(["pane.read", Date.now()]);
      if (!returned) {
        if (options.before === "fails") {
          await wait(options.latency);
          throw new Error("unread");
        }
        await wait(options.before);
        return options.beforeScreen;
      }
      await wait(options.latency);
      readsAfter += 1;
      return options.after(readsAfter);
    },
    commandAnswer: (answer, word) => {
      answers.push(answer);
      words.push(word);
    },
    startScreen: () => ({
      read: async (_kind, _terminalID, observe) => {
        log.push(["pane.read", Date.now()]);
        await wait(options.latency);
        observe?.(options.beforeScreen);
        return true;
      },
      clear: () => true,
      settle: async () => undefined,
    }),
  };
  return { site, log, answers, words, prompts };
}

beforeEach(() => {
  vi.useFakeTimers();
  vi.setSystemTime(0);
});
afterEach(() => vi.useRealTimers());

async function sendStatus(options: LinkOptions) {
  const m = link(options);
  const sent = sendBound(m.site, "w1:p1", "/status", options.session ? bindNamed : bindNew);
  await vi.advanceTimersByTimeAsync(30_000);
  await sent;
  return m;
}

// MARK: - the cases

describe("Codex /status: the cases where no answer showed", () => {
  it("(a) the first /status on a pane with no session, the start screen as the read from before: shown on a quick link", async () => {
    const m = await sendStatus({ session: false, latency: 300, before: 300, beforeScreen: read(startScreen), after: () => read(afterFirst, 120) });
    expect(m.answers).toEqual([{ kind: "inline", text: firstStatus.join("\n") }]);
    // The start screen's guard read comes after the snapshot, one after the other.
    expect(m.log.slice(0, 2)).toEqual([["session.snapshot", 0], ["pane.read", 300]]);
    expect(m.words).toEqual(["shown"]);
  });

  it("(a) on a slow link the guard's read settles past three seconds from the send's start: it still came before the Return, shown", async () => {
    const m = await sendStatus({ session: false, latency: 1_600, before: 1_600, beforeScreen: read(startScreen), after: () => read(afterFirst, 120) });
    expect(m.log.slice(0, 3)).toEqual([["session.snapshot", 0], ["pane.read", 1_600], ["pane.send_text", 3_200]]);
    expect(3_200).toBeGreaterThan(agySendReadMs);
    expect(m.answers).toEqual([{ kind: "inline", text: firstStatus.join("\n") }]);
  });

  it("(b) a read from before that settles after three seconds but before the Return is written: counted, shown, the send held no longer", async () => {
    const m = await sendStatus({ session: true, latency: 1_000, before: 3_500, beforeScreen: read(beforeSecond), after: () => read(afterSecond, 120) });
    const at = (name: string) => m.log.find(([logged]) => logged === name)![1];
    // The read went at 0 and came at 3.5 s; the send waited for it until 3 s, as before, and its Return went at 5 s.
    expect(at("pane.send_text")).toBe(agySendReadMs);
    expect(at("agent.send_keys Enter")).toBe(5_000);
    expect(m.answers).toEqual([{ kind: "inline", text: secondStatus.join("\n") }]);
  });

  it("(b) a read from before still out when the Return is written: none, beforeLate", async () => {
    const m = await sendStatus({ session: true, latency: 1_000, before: 5_500, beforeScreen: read(beforeSecond), after: () => read(afterSecond, 120) });
    expect(m.log.find(([logged]) => logged === "agent.send_keys Enter")![1]).toBe(5_000);
    expect(m.answers).toEqual([{ kind: "none" }]);
    expect(m.words).toEqual(["beforeLate"]);
    expect(m.log.filter(([name]) => name === "pane.read")).toHaveLength(1);
  });

  it("(c) a read from before that fails: none, beforeFailed", async () => {
    const m = await sendStatus({ session: true, latency: 300, before: "fails", beforeScreen: "", after: () => read(afterSecond) });
    expect(m.answers).toEqual([{ kind: "none" }]);
    expect(m.words).toEqual(["beforeFailed"]);
    expect(m.log.filter(([name]) => name === "pane.read")).toHaveLength(1);
  });

  it("(d) the second /status: the earlier /status row in the read before and scrolled out of the read after is counted on the same rows", () => {
    const before = read(beforeSecond);
    const after = read(afterSecond);
    expect(before.split("\n")).toContain("/status");
    expect(after.split("\n").filter((row) => row === "/status")).toHaveLength(1);
    // The read after begins inside the read before: its rows above that point (the earlier /status among them) are
    // not counted, so the one new command row is found, at 40 rows as at the wider read after the Return.
    expect(codexCommandAnswer(before, after, "/status")).toBe(secondStatus.join("\n"));
    expect(codexCommandAnswer(before, read(afterSecond, codexAnswerReadLines), "/status")).toBe(secondStatus.join("\n"));
  });

  it("(d) an answer taller than 40 rows (a narrow pane where rows wrap): found in the wider read after the Return", async () => {
    const tall = Array.from({ length: 38 }, (_, at) => `  Sample row ${at + 1} of a wrapped answer`);
    const rows = [...head, "/status", "", ...tall, "", "", ...boxRows];
    expect(codexCommandAnswer(read(startScreen), read(rows), "/status")).toBeNull();
    expect(codexCommandAnswer(read(startScreen), read(rows, codexAnswerReadLines), "/status")).toBe(tall.join("\n"));
    // The reads after the Return ask for codexAnswerReadLines rows; the one before the line stays at promptReadLines.
    const asked: (number | undefined)[] = [];
    const answer = await readCodexCommandAnswer({
      command: "/status",
      beforeScreen: read(startScreen),
      read: async (_canStart, lines) => {
        asked.push(lines);
        return read(rows, lines);
      },
      check: () => null,
      wait: async () => undefined,
    });
    expect(answer).toEqual({ kind: "inline", text: tall.join("\n") });
    expect(asked).toEqual([codexAnswerReadLines]);
  });

  it("(e) the box is the last row at the left margin, and only when it reads as Codex's box: a footer row at the margin under it stays none", () => {
    const marginFooter = ["", box, "", "  model-9-test high · /srv/sample-work", "? for shortcuts", ""];
    const before = read([...head, ...marginFooter]);
    const after = read([...head, "/status", "", ...firstStatus, "", "", ...marginFooter]);
    expect(codexCommandAnswer(before, after, "/status")).toBeNull();
    // The sample's own rows under the box are indented: the box is found and so is the answer.
    expect(codexCommandAnswer(read(startScreen), read(afterFirst), "/status")).toBe(firstStatus.join("\n"));
  });

  it("never counts a read after that cannot be placed on the read before's rows (another screen drawn): none", () => {
    const redrawn = read(["• Something else entirely", "", "/status", "", ...firstStatus, "", "", ...boxRows]);
    expect(codexCommandAnswer(read(beforeSecond), redrawn, "/status")).toBeNull();
  });

  it("a session first found by a snapshot after the three seconds: no read from before, the text and the Return go when main's did", async () => {
    const m = link({ session: true, latency: 3_500, before: 100, beforeScreen: read(startScreen), after: () => read(afterFirst, 120) });
    // Bound as a pane with no session: the snapshot that answers after 3.5 s names one.
    const sent = sendBound(m.site, "w1:p1", "/status", bindNew);
    await vi.advanceTimersByTimeAsync(30_000);
    await sent;
    // Before this change a read went at 3.5 s and the text waited a turn for its expired bound (3501 ms, the Return 10501 ms).
    expect(m.log).toEqual([["session.snapshot", 0], ["pane.send_text", 3_500], ["session.snapshot", 7_000], ["agent.send_keys Enter", 10_500]]);
    expect(m.answers).toEqual([{ kind: "none" }]);
    expect(m.words).toEqual(["beforeLate"]);
  });

  it("each kind of miss after the Return names itself in one word", async () => {
    const words: string[] = [];
    const base = { command: "/status", wait: async () => undefined, missed: (word: string) => void words.push(word) };
    const found = { ...base, beforeScreen: read(startScreen), read: async () => read(afterFirst) };
    expect(await readCodexCommandAnswer({ ...found, check: () => "run changed" })).toEqual({ kind: "none" });
    expect(await readCodexCommandAnswer({ ...found, check: () => "pane changed" })).toEqual({ kind: "none" });
    expect(await readCodexCommandAnswer({ ...found, check: () => "terminal input" })).toEqual({ kind: "none" });
    let clock = 0;
    const timed = { ...base, beforeScreen: read(startScreen), check: () => null, now: () => clock, wait: async (ms: number) => void (clock += ms) };
    expect(await readCodexCommandAnswer({ ...timed, read: async () => read(startScreen) })).toEqual({ kind: "none" });
    clock = 0;
    expect(await readCodexCommandAnswer({ ...timed, read: async () => Promise.reject(new Error("unread")) })).toEqual({ kind: "none" });
    expect(words).toEqual(["runChanged", "paneChanged", "terminalInput", "notFound", "unread"]);
  });

  it("a message sent while the answer is still being read goes with the same requests and bytes as before", async () => {
    const m = link({ session: true, latency: 300, before: 300, beforeScreen: read(beforeSecond), after: () => read(beforeSecond, 120) });
    await (async () => {
      const first = sendBound(m.site, "w1:p1", "/status", bindNamed);
      await vi.advanceTimersByTimeAsync(2_000);
      await first;
      const from = m.log.length;
      const message = sendBound(m.site, "w1:p1", "hello again", bindNamed);
      await vi.advanceTimersByTimeAsync(2_000);
      await message;
      expect(m.log.slice(from).filter(([name]) => name !== "pane.read")).toEqual([["session.snapshot", 2_000], ["prompt", 2_300]]);
      expect(m.prompts).toEqual(["hello again"]);
    })();
    await vi.advanceTimersByTimeAsync(30_000);
    // The command's reads ended with the message: settled by its id as none (untold), and its chip goes as the
    // message is accepted.
    expect(m.answers).toEqual([{ kind: "none" }]);
    expect(m.words).toEqual(["untold"]);
  });
});

// MARK: - what the app records

describe("what the speed timings line keeps for a Codex command", () => {
  const at = Date.UTC(2026, 0, 1);
  const lineOf = (record: SpeedRecord) => speedLine({ ...record, at });

  it("the word after the outcome: shown, or why none showed; the steps and total still end at the write", async () => {
    expect(speedTiming.on).toBe(true);
    const kept: SpeedRecord[] = [];
    let clock = 0;
    const times = new SendTimes({ now: () => clock, keep: (record) => void kept.push(record) });
    for (const word of ["shown", "beforeLate", "notFound"] as const) {
      await times.command(
        "codex",
        async () => {
          clock += 120;
          return { check: null, commandAnswerId: "cmd-1" };
        },
        async () => {
          clock += 4_000;
          return word;
        },
      );
    }
    // An Antigravity CLI command (no word asked) is as before.
    await times.command("agy", async () => {
      clock += 120;
      return { check: null };
    });
    await vi.runAllTimersAsync();
    expect(kept.map(lineOf)).toEqual([
      "2026-01-01T00:00:00Z send codex: write 120, total 120; command shown",
      "2026-01-01T00:00:00Z send codex: write 120, total 120; command beforeLate",
      "2026-01-01T00:00:00Z send codex: write 120, total 120; command notFound",
      "2026-01-01T00:00:00Z send agy: write 120, total 120; command",
    ]);
    // Main keeps the word only from its list, only on a command's send.
    expect(speedRecordFrom({ ...kept[1]!, word: "beforeLate" })?.word).toBe("beforeLate");
    expect(speedRecordFrom({ ...kept[1]!, word: "/srv/sample-work" })).toBeNull();
    expect(speedRecordFrom({ ...kept[1]!, outcome: "settled", word: "shown" })).toBeNull();
  });

  it("the word comes from main's answer event for the receipt's id, told before or after the receipt, untold past its bound", async () => {
    const listeners = new Set<(event: CommandAnswerEvent) => void>();
    const listen = (listener: (event: CommandAnswerEvent) => void) => {
      listeners.add(listener);
      return () => void listeners.delete(listener);
    };
    const tell = (event: CommandAnswerEvent) => listeners.forEach((listener) => listener(event));
    const ids = { hostId: "h", paneId: "w1:p1" };
    const early = commandAnswerWord(listen, "h", "w1:p1");
    tell({ ...ids, answerId: "cmd-1", answer: { kind: "none" }, word: "beforeFailed" });
    expect(await early({ check: null, commandAnswerId: "cmd-1" })).toBe("beforeFailed");
    const later = commandAnswerWord(listen, "h", "w1:p1");
    const word = later({ check: null, commandAnswerId: "cmd-2" });
    tell({ ...ids, paneId: "w1:p2", answerId: "cmd-2", answer: { kind: "none" }, word: "notFound" });
    tell({ ...ids, answerId: "cmd-2", answer: { kind: "inline", text: "  Model: sample" } });
    expect(await word).toBe("shown");
    const lost = commandAnswerWord(listen, "h", "w1:p1");
    const untold = lost({ check: null, commandAnswerId: "cmd-3" });
    await vi.advanceTimersByTimeAsync(commandReadMs);
    expect(await untold).toBe("untold");
    expect(await commandAnswerWord(listen, "h", "w1:p1")({ check: null })).toBeNull();
    // Every listener let go.
    expect(listeners.size).toBe(0);
  });

  it("a shown answer's word is shown (main's event for it carries no word: codex-command.test.ts checks it whole)", async () => {
    const m = await sendStatus({ session: true, latency: 300, before: 300, beforeScreen: read(beforeSecond), after: () => read(afterSecond, 120) });
    expect(m.words).toEqual(["shown"]);
  });
});

// MARK: - a read ended by a newer send, and a refused command's listener

describe("an answer read a newer send ended, and a refused command", () => {
  it("a refused newer send still settles the earlier read by its id: the earlier chip goes at its 30 seconds", async () => {
    const m = link({ session: true, latency: 300, before: 300, beforeScreen: read(beforeSecond), after: () => read(beforeSecond, 120) });
    const rows = new CommandRows();
    const key = "h/w1:p1";
    rows.openChat(key);
    const site: SendSite = {
      ...m.site,
      commandAnswer: (answer, word) => {
        m.answers.push(answer);
        m.words.push(word);
        rows.applyAnswer(key, "cmd-1", answer);
      },
    };
    const command = sendCommandRow(
      async (_host, pane, text) => {
        await sendBound(site, pane, text, bindNamed);
        return { check: null, commandAnswerId: "cmd-1" };
      },
      "h",
      "w1:p1",
      "/status",
      rows,
    );
    await vi.advanceTimersByTimeAsync(2_000);
    await command;
    const sentAt = rows.forPane(key)[0]!.sentAt!;
    // The message is refused after its snapshot: nothing written, and the command's read ended with its start.
    const refused = sendBound({ ...site, fresh: async () => false }, "w1:p1", "A sample message", bindNamed).then(
      () => false,
      () => true,
    );
    await vi.advanceTimersByTimeAsync(1_000);
    expect(await refused).toBe(true);
    expect(m.answers).toEqual([{ kind: "none" }]);
    expect(m.words).toEqual(["untold"]);
    // Before this change nothing was told: the chip waited out its read's 60 seconds.
    expect(rows.nextEnd(key)).toBe(sentAt + commandQuietMs);
    vi.setSystemTime(sentAt + commandQuietMs);
    expect(rows.forPane(key)).toEqual([]);
  });

  it("a refused command lets its word listener go, its timing on or off", async () => {
    const listeners = new Set<(event: CommandAnswerEvent) => void>();
    const listen = (listener: (event: CommandAnswerEvent) => void) => {
      listeners.add(listener);
      return () => void listeners.delete(listener);
    };
    const times = new SendTimes({ now: () => Date.now(), keep: () => undefined });
    const refuse = async (): Promise<{ check: null; commandAnswerId: string }> => Promise.reject(new Error("Not sent"));
    await times.command("codex", refuse, commandAnswerWord(listen, "h", "w1:p1")).catch(() => undefined);
    await vi.advanceTimersByTimeAsync(0);
    // Before this change it stayed subscribed for good.
    expect(listeners.size).toBe(0);
    speedTiming.on = false;
    try {
      await times.command("codex", refuse, commandAnswerWord(listen, "h", "w1:p1")).catch(() => undefined);
      await vi.advanceTimersByTimeAsync(0);
      expect(listeners.size).toBe(0);
    } finally {
      speedTiming.on = true;
    }
  });
});
