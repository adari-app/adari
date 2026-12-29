// Regression tests for Claude Code post-Esc stop and restore:
// 1. claudeInputScreen strips dim suggestions even when the inverted caret (SGR 7) sits on the first cell,
//    while preserving real typed text with an inverted caret intact.
// 2. afterStop prefers styled reads, does not abort early on dim suggestions or partial mid-redraw frames,
//    clears multi-paragraph boxes with blank lines and titled top rules, and tolerates slow aborts (>1 s)
//    within a monotonic clock cap while clearing "Stopping..." on the first idle read.
// 3. clearClaudeBox verifies empty via styled reads so immediate dim predictive suggestions do not cause
//    false cleared: false.
// 4. Cross-device / post-reload unanswered timeline fallback (strictly verbatim, single-claim per run,
//    never hiding or clearing answered messages) and tab-switch unfollow preservation in PendingMessages.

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

import { describe, expect, it, vi } from "vitest";

import {
  afterAgyStop,
  afterStop,
  afterStopIdleReads,
  afterStopOnce,
  afterStopReads,
  afterStopWaitMs,
  clearClaudeBox,
  clearVerifyWaitMs,
  PaneTurns,
  SentTexts,
  type BoxRun,
  type ClaudeBoxSite,
} from "../src/main/herdr/claude-box";
import { takeBackAfterStop } from "../src/renderer/chat/esc-back";
import { readClaudeModeScreen } from "../src/shared/approval-modes";
import { PendingMessages, withoutTakenBack } from "../src/shared/chat/pending";
import { claudeInputScreen } from "../src/shared/claude-box";
import { claudeBoxRows, readClaudeScreenFacts, typedInBox } from "../src/shared/claude-screen";
import { IPC } from "../src/shared/ipc-contract";
import { FakeClaudeQueue } from "./support/claude-queue-screens";
import { checkHerdrKeys } from "./support/herdr-keys";
import { shown, timelineOf } from "./support/chat-lines";

const { registerIpc } = await import("../src/main/ipc");
const { APP_ORIGIN } = await import("../src/main/protocol");

const esc = "\u001b";
const dash = "\u2500";
const ruleColor = `${esc}[38;2;136;136;136m`;
const footerColor = `${esc}[38;2;255;193;7m`;
const workingLine = "\u273B Cogitating\u2026 (12s \u00B7 \u2193 340 tokens \u00B7 esc to interrupt)";

function styledTitledScreen(options: {
  readonly title?: string;
  readonly rows: readonly string[];
  readonly working?: boolean;
}): string {
  const title = options.title ?? "Z NK";
  const top = `${ruleColor}${dash.repeat(4)} ${title} ${dash}${esc}[0m`;
  const bottom = `${ruleColor}${dash.repeat(72)}${esc}[0m`;
  const footer = `  ${footerColor}\u23F5\u23F5 auto mode on (shift+tab to cycle)${esc}[0m`;
  return [
    "\u23FA Done.",
    "",
    ...(options.working ? [workingLine] : []),
    top,
    ...options.rows,
    bottom,
    footer,
  ].join("\r\n");
}

function userLine(text: string, uuid: string, sec: number): string {
  return JSON.stringify({
    type: "user",
    uuid,
    timestamp: new Date(1_700_000_000_000 + sec * 1_000).toISOString(),
    message: { role: "user", content: text },
  });
}

function replyLine(text: string, uuid: string, sec: number): string {
  return JSON.stringify({
    type: "assistant",
    uuid,
    timestamp: new Date(1_700_000_000_000 + sec * 1_000).toISOString(),
    message: { role: "assistant", content: [{ type: "text", text }] },
  });
}

function interruptLine(uuid: string, sec: number): string {
  return userLine("[Request interrupted by user]", uuid, sec);
}

function toolReplyLine(uuid: string, toolId: string, sec: number): string {
  return JSON.stringify({
    type: "assistant",
    uuid,
    timestamp: new Date(1_700_000_000_000 + sec * 1_000).toISOString(),
    message: {
      role: "assistant",
      content: [{ type: "tool_use", id: toolId, name: "Bash", input: { command: "ls" } }],
    },
  });
}

function agyScreen(options: { readonly draft?: string; readonly working?: boolean }): string {
  const rule = dash.repeat(72);
  const draft = options.draft ?? "";
  const body = draft === "" ? [">"] : draft.split("\n").map((line, index) => (index === 0 ? `> ${line}` : `  ${line}`));
  const footer = options.working
    ? "esc to cancel               auto \u00B7 Gemini 4 Neon \u00B7 high"
    : "? for shortcuts             auto \u00B7 Gemini 4 Neon \u00B7 high";
  return [...(options.working ? ["  Generating..."] : []), rule, ...body, rule, footer].join("\n");
}

describe("claudeInputScreen inverted-caret handling on dim suggestions", () => {
  it("reads Try and non-Try dim suggestions with inverted cursor on the first character as empty draft", () => {
    const cases: readonly [string, string][] = [
      ["Try suggestion with SGR 7 then SGR 2", `\u276F\u00A0${esc}[7mT${esc}[27m${esc}[2mry "refactor the parser"${esc}[0m`],
      ["Try suggestion with combined SGR 2;7", `\u276F\u00A0${esc}[2;7mT${esc}[27mry "refactor the parser"${esc}[0m`],
      ["predictive suggestion with SGR 7 then SGR 2", `\u276F\u00A0${esc}[7mr${esc}[27m${esc}[2mun the tests${esc}[0m`],
      ["predictive suggestion with combined SGR 2;7", `\u276F\u00A0${esc}[2;7mr${esc}[27mun the tests${esc}[0m`],
    ];
    for (const [label, row] of cases) {
      const raw = styledTitledScreen({ rows: [row] });
      const cleaned = claudeInputScreen(raw);
      expect(readClaudeModeScreen(cleaned)?.draft, label).toBe("");
      expect(readClaudeModeScreen(cleaned)?.empty, label).toBe(true);
      expect(readClaudeScreenFacts(raw).draft, label).toBe("");
      expect(claudeBoxRows(cleaned), label).toBe(1);
    }
  });

  it("preserves real typed text with an inverted trailing caret or mid-word caret verbatim", () => {
    const trailingCaret = styledTitledScreen({
      rows: [`\u276F\u00A0${esc}[0mrun the tests${esc}[7m ${esc}[27m`],
    });
    expect(readClaudeModeScreen(claudeInputScreen(trailingCaret))?.draft).toBe("run the tests");
    expect(readClaudeScreenFacts(trailingCaret).draft).toBe("run the tests");

    const charCaret = styledTitledScreen({
      rows: [`\u276F\u00A0${esc}[0mrun the test${esc}[7ms${esc}[27m`],
    });
    expect(readClaudeModeScreen(claudeInputScreen(charCaret))?.draft).toBe("run the tests");
    expect(readClaudeScreenFacts(charCaret).draft).toBe("run the tests");

    const multiParagraph = styledTitledScreen({
      rows: [
        `\u276F\u00A0${esc}[0mfirst paragraph`,
        "",
        `  second paragraph${esc}[7m ${esc}[27m`,
      ],
    });
    const cleaned = claudeInputScreen(multiParagraph);
    expect(readClaudeScreenFacts(multiParagraph).draft).toBe("first paragraph\nsecond paragraph");
    expect(claudeBoxRows(cleaned)).toBe(3);
  });

  it("preserves a lone non-dim nonblank SGR 7 character when there is no dim suffix, while stripping SGR 7 over a dim suggestion", async () => {
    const loneInverse = styledTitledScreen({
      rows: [`\u276F\u00A0${esc}[7mx${esc}[27m`],
    });
    expect(readClaudeModeScreen(claudeInputScreen(loneInverse))?.draft).toBe("x");
    expect(readClaudeScreenFacts(loneInverse).draft).toBe("x");
    expect(typedInBox(loneInverse)).toBe(true);

    const inverseWithDimSuffix = styledTitledScreen({
      rows: [`\u276F\u00A0${esc}[7mx${esc}[27m${esc}[2myz${esc}[0m`],
    });
    expect(readClaudeModeScreen(claudeInputScreen(inverseWithDimSuffix))?.draft).toBe("");
    expect(readClaudeScreenFacts(inverseWithDimSuffix).draft).toBe("");
    expect(typedInBox(inverseWithDimSuffix)).toBe(false);

    // Verification after a no-op clear does not falsely report cleared when lone inverse "x" stays in the box.
    const site: ClaudeBoxSite = {
      read: async () => loneInverse,
      readStyled: async () => loneInverse,
      keys: async () => undefined,
      wait: async () => undefined,
    };
    expect(await clearClaudeBox(site, "x")).toBe(false);
  });
});

describe("afterStop resilience against dim suggestions, partial redraws, and slow aborts", () => {
  it("does not abort early on read 0 dim suggestion or partial mid-redraw, then clears multi-paragraph titled box including blank line", async () => {
    const prompt = "check the logs\n\nthen verify the build";
    const dimSuggestion = styledTitledScreen({
      title: "Z NK",
      rows: [`\u276F\u00A0${esc}[7mr${esc}[27m${esc}[2mun the tests${esc}[0m`],
    });
    const partialRedraw = styledTitledScreen({
      title: "Z NK",
      rows: [`\u276F\u00A0${esc}[0mcheck the logs`],
    });
    const fullRedraw = styledTitledScreen({
      title: "Z NK",
      rows: [
        `\u276F\u00A0${esc}[0mcheck the logs`,
        "",
        `  then verify the build${esc}[7m ${esc}[27m`,
      ],
    });
    const clearedWithSuggestion = styledTitledScreen({
      title: "Z NK",
      rows: [`\u276F\u00A0${esc}[7mr${esc}[27m${esc}[2mun the tests${esc}[0m`],
    });

    for (const firstFrame of [dimSuggestion, partialRedraw]) {
      const frames = [firstFrame, partialRedraw, fullRedraw, clearedWithSuggestion];
      let readIdx = 0;
      const keysLog: string[][] = [];
      const site: ClaudeBoxSite = {
        read: async () => {
          throw new Error("plain read should not be used when readStyled succeeds");
        },
        readStyled: async () => {
          const frame = frames[Math.min(readIdx, frames.length - 1)]!;
          readIdx += 1;
          return frame;
        },
        keys: async (keys) => {
          checkHerdrKeys(keys);
          keysLog.push([...keys]);
        },
        wait: async () => undefined,
      };
      const found = await afterStop(site, prompt);
      expect(found).toEqual({ cancelled: prompt, cleared: true });
      // 3 drawn rows (paragraph 1, blank line, paragraph 2) -> 3 pairs of ctrl+u + Backspace.
      expect(keysLog).toEqual([["ctrl+u", "Backspace", "ctrl+u", "Backspace", "ctrl+u", "Backspace"]]);
    }
  });

  it("catches a prompt restored at read 8 after >1.0 s of working: true and fires seen(false) on the first idle read", async () => {
    const prompt = "investigate the slow abort";
    const workingFrame = styledTitledScreen({ working: true, rows: [`\u276F\u00A0${esc}[0m`] });
    const idleEmpty = styledTitledScreen({ working: false, rows: [`\u276F\u00A0${esc}[7mr${esc}[27m${esc}[2mun the tests${esc}[0m`] });
    const idleRestored = styledTitledScreen({ working: false, rows: [`\u276F\u00A0${esc}[0m${prompt}${esc}[7m ${esc}[27m`] });

    let readIdx = 0;
    let clockMs = 0;
    const seenLog: [number, boolean][] = [];
    const keysLog: string[][] = [];
    const site: ClaudeBoxSite = {
      read: async () => idleEmpty,
      readStyled: async () => {
        const current = readIdx;
        readIdx += 1;
        if (current <= 6) return workingFrame; // reads 0..6: working (>1.2 s)
        if (current === 7) return idleEmpty; // read 7: first idle read -> seen(false) fires immediately
        if (current === 8) return idleRestored; // read 8: prompt populated
        return idleEmpty; // post-clear verification (with dim suggestion)
      },
      keys: async (keys) => {
        checkHerdrKeys(keys);
        keysLog.push([...keys]);
      },
      wait: async (ms) => {
        clockMs += ms;
      },
      now: () => clockMs,
    };

    const found = await afterStop(site, prompt, (working) => seenLog.push([readIdx - 1, working]));
    expect(found).toEqual({ cancelled: prompt, cleared: true });
    expect(seenLog).toEqual([
      [0, true],
      [1, true],
      [2, true],
      [3, true],
      [4, true],
      [5, true],
      [6, true],
      [7, false],
      [8, false],
    ]);
    expect(keysLog).toEqual([["ctrl+u", "Backspace"]]);
  });

  it("stops polling when the monotonic clock cap (afterStopWaitMs) is reached during slow round-trips", async () => {
    const workingFrame = styledTitledScreen({ working: true, rows: [`\u276F\u00A0${esc}[0m`] });
    let clockMs = 0;
    let reads = 0;
    const site: ClaudeBoxSite = {
      read: async () => workingFrame,
      readStyled: async () => {
        reads += 1;
        clockMs += 1_100; // simulate slow SSH round trip
        return workingFrame;
      },
      keys: async () => undefined,
      wait: async (ms) => {
        clockMs += ms;
      },
      now: () => clockMs,
    };
    const found = await afterStop(site, "slow prompt");
    expect(found).toEqual({ cancelled: null, cleared: false });
    expect(reads).toBeLessThanOrEqual(Math.ceil(afterStopWaitMs / 1_100));
  });

  it("falls back to plain read when readStyled throws", async () => {
    const claude = new FakeClaudeQueue({ working: false, input: "fallback read works" });
    const site: ClaudeBoxSite = {
      read: async () => claude.read(),
      readStyled: async () => {
        throw new Error("styled read unavailable");
      },
      keys: async (keys) => claude.keys(keys),
      wait: async () => undefined,
    };
    expect(await afterStop(site, "fallback read works")).toEqual({ cancelled: "fallback read works", cleared: true });
    expect(claude.state.input).toBe("");
  });
});

describe("clearClaudeBox with immediate dim predictive suggestion", () => {
  it("returns true instead of false stillHasText when Claude renders a dim predictive suggestion right after clearing", async () => {
    const claude = new FakeClaudeQueue({ working: false, input: "my cancelled prompt", suggestion: "run the tests" });
    const site: ClaudeBoxSite = {
      read: async () => claude.read(),
      readStyled: async () => {
        if (claude.state.input === "") {
          return styledTitledScreen({ rows: [`\u276F\u00A0${esc}[7mr${esc}[27m${esc}[2mun the tests${esc}[0m`] });
        }
        return claude.readStyled();
      },
      keys: async (keys) => claude.keys(keys),
      wait: async () => undefined,
    };
    expect(await clearClaudeBox(site, "my cancelled prompt")).toBe(true);
    expect(claude.state.input).toBe("");
  });
});

describe("cross-device / post-reload fallback and tab-switch unfollow", () => {
  const key = "mini/w1:p1";
  const scope = { terminalID: "t1", session: "s1" };
  const run: BoxRun = { terminalID: "t1", session: "s1", arrival: 1, epoch: "7" };

  it("recovers an unanswered cross-device message once, clears CLI box, hides bubble, and never re-claims on second Esc", async () => {
    const prompt = "deploy the staging build";
    const pending = new PendingMessages();
    pending.reconcile(new Map([[key, scope]]), () => true);
    const tl = timelineOf([
      userLine("earlier question", "u0", 1),
      replyLine("earlier answer", "a0", 2),
      userLine(prompt, "u1", 10),
    ]).timeline;
    pending.observe(key, tl, true, true);

    // No in-memory pending bubbles or settled records (message came from iPhone / before reload).
    expect(pending.forPane(key)).toEqual([]);
    expect(pending.afterEscTexts(key)).toEqual([]);
    expect(pending.unansweredTimelineSend(key)).toEqual({ id: "u1", text: prompt });

    const writer = {};
    const sent = new SentTexts(); // empty: claims.last() === null
    const turns = new PaneTurns();
    const claude = new FakeClaudeQueue({ working: false, input: prompt, suggestion: "run the tests" });
    const site: ClaudeBoxSite = {
      read: async () => claude.read(),
      readStyled: async () => claude.readStyled(),
      keys: async (keys) => claude.keys(keys),
      wait: async () => undefined,
    };

    const fallbackEntry = pending.unansweredTimelineSend(key);
    const first = await afterStopOnce(writer, "w1:p1", site, sent, turns, undefined, run, undefined, [], fallbackEntry);
    expect(first).toEqual({ cancelled: prompt, cleared: true, cancelledId: "u1" });
    expect(claude.state.input).toBe("");

    const draftsMap = new Map<string, string>();
    const drafts = { get: (k: string) => ({ text: draftsMap.get(k) ?? "" }), edit: (k: string, t: string) => void draftsMap.set(k, t) };
    const took = takeBackAfterStop({ drafts, pending, landing: () => undefined, note: () => undefined }, key, first);
    expect(took).toBe(true);
    expect(drafts.get(key).text).toBe(prompt);
    expect(pending.takenBackFor(key).has("u1")).toBe(true);
    expect(shown(withoutTakenBack(tl, pending.takenBackFor(key)))).toEqual(["user:earlier question", "agent:earlier answer"]);
    // After takeBack hid u1, unansweredTimelineSend returns null (u0 is answered).
    expect(pending.unansweredTimelineSend(key)).toBeNull();

    // Even if the box somehow holds the same text again on a second Esc, main never re-claims the same row ID on the same run.
    claude.state.input = prompt;
    const keysBefore = claude.keysSent().length;
    const second = await afterStopOnce(writer, "w1:p1", site, sent, turns, undefined, run, undefined, [], fallbackEntry);
    expect(second).toEqual({ cancelled: null, cleared: false });
    expect(claude.keysSent().length).toBe(keysBefore);
    expect(claude.state.input).toBe(prompt);
  });

  it("never hides or clears an answered user message in timeline, rejects opaque chips without local proof, and refuses single-line partial clear retries", async () => {
    const prompt = "run tests\nsecond line";
    const pending = new PendingMessages();
    pending.reconcile(new Map([[key, scope]]), () => true);
    const answered = timelineOf([
      userLine(prompt, "u1", 10),
      replyLine("All 42 tests passed.", "a1", 12),
    ]).timeline;
    pending.observe(key, answered, true, true);
    expect(pending.unansweredTimelineSend(key)).toBeNull();
    expect(pending.takeBack(key, prompt)).toBe(false);
    expect(pending.takenBackFor(key).size).toBe(0);

    // Strictly literal without local proof: paste placeholder, image chip substitution, literal chip spelling, and merged words all write 0 keys.
    const writer = {};
    const sent = new SentTexts();
    const turns = new PaneTurns();
    const cases: readonly [string, string][] = [
      ["[Pasted text #1 +2 lines]", prompt],
      ["[Pasted text #1 +2 lines]", "[Pasted text #1 +2 lines]"],
      ["[Image #99]", "/tmp/earlier.png"],
      ["[Image #99] check this", "/tmp/earlier.png check this"],
      ["[Image #99]", "[Image #99]"],
      ["runtests", "run tests"],
    ];
    for (const [index, [boxInput, fallbackText]] of cases.entries()) {
      const box = new FakeClaudeQueue({ working: false, input: boxInput });
      const site: ClaudeBoxSite = {
        read: async () => box.read(),
        readStyled: async () => box.readStyled(),
        keys: async (k) => box.keys(k),
        wait: async () => undefined,
      };
      expect(
        await afterStopOnce(writer, `w1:p${index + 10}`, site, sent, turns, undefined, run, undefined, [], { id: `u-chip-${index}`, text: fallbackText }),
        `${boxInput} vs ${fallbackText}`,
      ).toEqual({ cancelled: null, cleared: false });
      expect(box.keysSent(), `${boxInput} vs ${fallbackText}`).toEqual([]);
    }

    // clearClaudeBox retry refuses an unrelated single-line prefix ("run" after matching "run tests").
    const frames = [
      styledTitledScreen({ rows: [`\u276F\u00A0${esc}[0mrun`] }),
      styledTitledScreen({ rows: [`\u276F\u00A0${esc}[0m`] }),
    ];
    let readIdx = 0;
    const keysLog: string[][] = [];
    const retrySite: ClaudeBoxSite = {
      read: async () => frames[Math.min(readIdx, frames.length - 1)]!,
      readStyled: async () => {
        const frame = frames[Math.min(readIdx, frames.length - 1)]!;
        readIdx += 1;
        return frame;
      },
      keys: async (keys) => {
        checkHerdrKeys(keys);
        keysLog.push([...keys]);
      },
      wait: async () => undefined,
    };
    expect(await clearClaudeBox(retrySite, "run tests")).toBe(false);
    expect(keysLog).toHaveLength(1);
  });

  it("restores two distinct same-text cross-device sends u1 and u2 cleanly while deduplicating repeated Esc and local+fallback on the same row", async () => {
    const text = "continue";
    const pending = new PendingMessages();
    pending.reconcile(new Map([[key, scope]]), () => true);

    const tl1 = timelineOf([userLine(text, "u1", 10)]).timeline;
    pending.observe(key, tl1, true, true);
    expect(pending.unansweredTimelineSend(key)).toEqual({ id: "u1", text });

    const writer = {};
    const sent = new SentTexts();
    const turns = new PaneTurns();
    const claude = new FakeClaudeQueue({ working: false, input: text });
    const site: ClaudeBoxSite = {
      read: async () => claude.read(),
      readStyled: async () => claude.readStyled(),
      keys: async (keys) => claude.keys(keys),
      wait: async () => undefined,
    };
    const draftsMap = new Map<string, string>();
    const drafts = { get: (k: string) => ({ text: draftsMap.get(k) ?? "" }), edit: (k: string, t: string) => void draftsMap.set(k, t) };
    const deps = { drafts, pending, landing: () => undefined, note: () => undefined };

    // Cancel and restore u1.
    const fb1 = pending.unansweredTimelineSend(key)!;
    const first = await afterStopOnce(writer, "w1:p1", site, sent, turns, undefined, run, undefined, [], fb1);
    expect(first).toEqual({ cancelled: text, cleared: true, cancelledId: "u1" });
    expect(takeBackAfterStop(deps, key, first)).toBe(true);
    expect(drafts.get(key).text).toBe(text);
    expect(pending.takenBackFor(key).has("u1")).toBe(true);

    // Repeated Esc / duplicate answer on the same row u1 is suppressed in both main and renderer.
    // An unrelated shell command record must not wipe claimed fallback IDs.
    sent.record(writer, "w1:p1", "!ls", run, true);
    claude.state.input = text;
    expect(await afterStopOnce(writer, "w1:p1", site, sent, turns, undefined, run, undefined, [], fb1)).toEqual({ cancelled: null, cleared: false });
    expect(takeBackAfterStop(deps, key, first)).toBe(false);

    // Clear composer; a distinct second send u2 with identical text arrives on the same pane (same run, then also verified across epoch).
    drafts.edit(key, "");
    const tl2 = timelineOf([userLine(text, "u1", 10), interruptLine("i1", 11), userLine(text, "u2", 20)]).timeline;
    pending.observe(key, tl2, true, true);
    const fb2 = pending.unansweredTimelineSend(key)!;
    expect(fb2).toEqual({ id: "u2", text });
    claude.state.input = text;

    const second = await afterStopOnce(writer, "w1:p1", site, sent, turns, undefined, run, undefined, [], fb2);
    expect(second).toEqual({ cancelled: text, cleared: true, cancelledId: "u2" });
    expect(claude.state.input).toBe("");
    expect(takeBackAfterStop(deps, key, second)).toBe(true);
    expect(drafts.get(key).text).toBe(text);
    expect(pending.takenBackFor(key).has("u2")).toBe(true);

    // Local claim followed by a queued second Esc carrying the same row's fallback does not double-claim.
    const localSent = new SentTexts();
    localSent.record(writer, "w1:p2", text, run);
    const localClaude = new FakeClaudeQueue({ working: false, input: text });
    const localSite: ClaudeBoxSite = {
      read: async () => localClaude.read(),
      readStyled: async () => localClaude.readStyled(),
      keys: async (keys) => localClaude.keys(keys),
      wait: async () => undefined,
    };
    const [r1, r2] = await Promise.all([
      afterStopOnce(writer, "w1:p2", localSite, localSent, turns, undefined, run, undefined, [], { id: "u3", text }),
      afterStopOnce(writer, "w1:p2", localSite, localSent, turns, undefined, run, undefined, [], { id: "u3", text }),
    ]);
    expect(r1).toEqual({ cancelled: text, cleared: true, cancelledId: "u3" });
    expect(r2).toEqual({ cancelled: null, cleared: false });
    // Even if the box were refilled with the same text, a follow-up fallback for u3 is still suppressed.
    localClaude.state.input = text;
    expect(await afterStopOnce(writer, "w1:p2", localSite, localSent, turns, undefined, run, undefined, [], { id: "u3", text })).toEqual({ cancelled: null, cleared: false });
  });

  it("revalidates provisional hides from unfollowed or partial snapshots and unhides answered prompts while keeping interrupt-only hidden", () => {
    const prompt = "run the database migration";
    const pending = new PendingMessages();
    pending.reconcile(new Map([[key, scope]]), () => true);

    // 1. Unfollowed snapshot hide followed by a complete timeline containing an assistant reply -> unhides and notifies subscribers.
    const beforeReply = timelineOf([userLine(prompt, "u1", 10)]).timeline;
    pending.observe(key, beforeReply, true, true);
    pending.unfollow(key);
    expect(pending.takeBack(key, prompt, "u1")).toBe(true);
    expect(pending.takenBackFor(key).has("u1")).toBe(true);

    let notifications = 0;
    const unsubscribe = pending.subscribe(() => {
      notifications += 1;
    });
    const withAssistantReply = timelineOf([
      userLine(prompt, "u1", 10),
      replyLine("Migration completed.", "a1", 12),
    ]).timeline;
    pending.observe(key, withAssistantReply, true, true);
    expect(pending.takenBackFor(key).has("u1")).toBe(false);
    expect(notifications).toBeGreaterThan(0);
    expect(shown(withoutTakenBack(withAssistantReply, pending.takenBackFor(key)))).toEqual([`user:${prompt}`, "agent:Migration completed."]);

    // 2. Partial (current = false) live snapshot hide followed by a complete timeline containing a tool call reply -> unhides and notifies.
    const toolKey = "mini/w1:p2";
    const toolScope = { terminalID: "t2", session: "s2" };
    pending.reconcile(new Map([[key, scope], [toolKey, toolScope]]), () => true);
    pending.observe(toolKey, timelineOf([userLine(prompt, "u2", 20)]).timeline, true, false);
    expect(pending.takeBack(toolKey, prompt, "u2")).toBe(true);
    expect(pending.takenBackFor(toolKey).has("u2")).toBe(true);
    const beforeToolNotify = notifications;
    const withToolReply = timelineOf([
      userLine(prompt, "u2", 20),
      toolReplyLine("a2", "tool-1", 21),
    ]).timeline;
    pending.observe(toolKey, withToolReply, true, true);
    expect(pending.takenBackFor(toolKey).has("u2")).toBe(false);
    expect(notifications).toBeGreaterThan(beforeToolNotify);

    // 3. Interrupt-only remains hidden after complete live revalidation, and a later same-text row is never targeted by the earlier ID.
    const intKey = "mini/w1:p3";
    const intScope = { terminalID: "t3", session: "s3" };
    pending.reconcile(new Map([[key, scope], [toolKey, toolScope], [intKey, intScope]]), () => true);
    pending.observe(intKey, timelineOf([userLine(prompt, "u3", 30)]).timeline, true, true);
    pending.unfollow(intKey);
    expect(pending.takeBack(intKey, prompt, "u3")).toBe(true);
    const withInterruptOnly = timelineOf([
      userLine(prompt, "u3", 30),
      interruptLine("i3", 31),
    ]).timeline;
    pending.observe(intKey, withInterruptOnly, true, true);
    expect(pending.takenBackFor(intKey).has("u3")).toBe(true);

    // A later same-text row u4 is NOT hidden by u3's hide.
    const withLaterSameText = timelineOf([
      userLine(prompt, "u3", 30),
      interruptLine("i3", 31),
      userLine(prompt, "u4", 40),
    ]).timeline;
    pending.observe(intKey, withLaterSameText, true, true);
    expect(pending.takenBackFor(intKey).has("u3")).toBe(true);
    expect(pending.takenBackFor(intKey).has("u4")).toBe(false);
    expect(pending.unansweredTimelineSend(intKey)).toEqual({ id: "u4", text: prompt });
    unsubscribe();
  });

  it("hides the cancelled unanswered bubble even if the user switched tabs (unfollow) while afterStop was in flight", () => {
    const prompt = "check the migration plan";
    const pending = new PendingMessages();
    pending.reconcile(new Map([[key, scope]]), () => true);
    const base = timelineOf([userLine("hi", "u0", 1), replyLine("hello", "a0", 2)]).timeline;
    pending.observe(key, base, true, true);
    pending.add(key, prompt, 1_700_000_005_000, scope);
    const withPrompt = timelineOf([
      userLine("hi", "u0", 1),
      replyLine("hello", "a0", 2),
      userLine(prompt, "u1", 6),
      interruptLine("i1", 7),
    ]).timeline;
    pending.observe(key, withPrompt, true, true);
    expect(pending.forPane(key)).toEqual([]);

    // User switches from Chat tab to Claude Code terminal tab while afterStop is in flight.
    pending.unfollow(key);

    // afterStop resolves and calls takeBack: bubble is still hidden on the same scope.
    expect(pending.takeBack(key, prompt)).toBe(true);
    expect(pending.takenBackFor(key).has("u1")).toBe(true);
    expect(shown(withoutTakenBack(withPrompt, pending.takenBackFor(key)))).toEqual(["user:hi", "agent:hello", "notice:Interrupted"]);

    // Also works for a cross-device unanswered message after unfollow (not in settled).
    const crossKey = "mini/w1:p2";
    const crossScope = { terminalID: "t2", session: "s2" };
    pending.reconcile(new Map([[key, scope], [crossKey, crossScope]]), () => true);
    const crossTl = timelineOf([userLine("from iphone", "u9", 20)]).timeline;
    pending.observe(crossKey, crossTl, true, true);
    pending.unfollow(crossKey);
    expect(pending.unansweredTimelineSend(crossKey)).toEqual({ id: "u9", text: "from iphone" });
    expect(pending.takeBack(crossKey, "from iphone", "u9")).toBe(true);
    expect(pending.takenBackFor(crossKey).has("u9")).toBe(true);

    // Changing the pane's session via reconcile drops the unfollowed timeline so stale sessions are never matched.
    const changedKey = "mini/w1:p3";
    pending.reconcile(new Map([[changedKey, { terminalID: "t3", session: "s3" }]]), () => true);
    pending.observe(changedKey, timelineOf([userLine("old session msg", "u10", 20)]).timeline, true, true);
    pending.unfollow(changedKey);
    pending.reconcile(new Map([[changedKey, { terminalID: "t3", session: "s4" }]]), () => true);
    expect(pending.unansweredTimelineSend(changedKey)).toBeNull();
    expect(pending.takeBack(changedKey, "old session msg")).toBe(false);
  });

  it("IPC.paneAfterStop accepts string or { text, id } fallback, validates bounds, and keeps 4-arg callers compatible", async () => {
    const prompt = "cross-device prompt via ipc";
    const claude = new FakeClaudeQueue({ working: false, input: prompt, suggestion: "run the tests" });
    const backend = {
      promptIO: () => ({
        paneRead: async () => claude.read(),
        paneReadStyled: async () => claude.readStyled(),
        paneSendKeys: async () => undefined,
      }),
      agentKeys: async (_pane: string, keys: readonly string[]) => claude.keys(keys),
    };
    const hosts = {
      backend: () => backend,
      name: () => "Mac mini",
      pane: () => ({ paneID: "w1:p1", terminalID: "t1", workspaceID: "w1", tabID: "w1:t1", focused: false, agent: "claude", agentStatus: "working", revision: 1 }),
      agent: () => ({ paneID: "w1:p1", agent: "claude", agentStatus: "working", terminalID: "t1", agentSession: { source: "herdr:claude", agent: "claude", kind: "id", value: "s1" }, turnEpoch: 7 }),
      run: () => ({ connection: 3, arrival: 1 }),
      connection: () => 3,
      connectionIdentity: () => ({ incarnation: 1, epoch: 7 }),
      refresh: async () => undefined,
    };
    registerIpc({ hosts } as never);
    const handler = registered.handles.get(IPC.paneAfterStop)!;
    const event = { senderFrame: { url: APP_ORIGIN }, sender: { id: 1, isDestroyed: () => false, send: () => undefined } };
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

    // Oversized or invalid fallback is rejected (both plain string and object shapes).
    await expect(handler(event, "mini", "w1:p1", stopBinding, [], "x".repeat(100_001))).rejects.toThrow("bad request");
    await expect(handler(event, "mini", "w1:p1", stopBinding, [], 123)).rejects.toThrow("bad request");
    await expect(handler(event, "mini", "w1:p1", stopBinding, [], { text: prompt, id: "" })).rejects.toThrow("bad request");
    await expect(handler(event, "mini", "w1:p1", stopBinding, [], { text: prompt, id: "   " })).rejects.toThrow("bad request");
    await expect(handler(event, "mini", "w1:p1", stopBinding, [], { text: prompt, id: "x".repeat(257) })).rejects.toThrow("bad request");
    await expect(handler(event, "mini", "w1:p1", stopBinding, [], { text: "x".repeat(100_001), id: "u1" })).rejects.toThrow("bad request");

    // 4-arg caller still works seamlessly (no sentTexts recorded -> returns null).
    expect(await handler(event, "mini", "w1:p1", stopBinding)).toEqual({ cancelled: null, cleared: false, working: false });

    // 5-arg caller with plain string fallback remains compatible.
    expect(await handler(event, "mini", "w1:p1", stopBinding, [], prompt)).toEqual({ cancelled: prompt, cleared: true, working: false });
    expect(claude.state.input).toBe("");

    // Second Esc with same plain string fallback is deduplicated.
    claude.state.input = prompt;
    expect(await handler(event, "mini", "w1:p1", stopBinding, [], prompt)).toEqual({ cancelled: null, cleared: false, working: false });

    // Object fallback { text, id } restores distinct row u1 and deduplicates repeated Esc on u1, then restores u2 with identical text.
    claude.state.input = prompt;
    expect(await handler(event, "mini", "w1:p1", stopBinding, [], { text: prompt, id: "u1" })).toEqual({
      cancelled: prompt,
      cleared: true,
      cancelledId: "u1",
      working: false,
    });
    expect(claude.state.input).toBe("");
    claude.state.input = prompt;
    expect(await handler(event, "mini", "w1:p1", stopBinding, [], { text: prompt, id: "u1" })).toEqual({
      cancelled: null,
      cleared: false,
      working: false,
    });
    expect(await handler(event, "mini", "w1:p1", stopBinding, [], { text: prompt, id: "u2" })).toEqual({
      cancelled: prompt,
      cleared: true,
      cancelledId: "u2",
      working: false,
    });
    expect(claude.state.input).toBe("");
  });
});

describe("strict deadline enforcement and post-idle settle bounds in afterStop and afterAgyStop", () => {
  it("discards a late matching read past afterStopWaitMs without sending keys or starting a plain fallback", async () => {
    const prompt = "late match prompt";
    const matching = styledTitledScreen({ rows: [`\u276F\u00A0${esc}[0m${prompt}`] });
    let clockMs = 0;
    const keysLog: string[][] = [];
    let plainReads = 0;
    const knownCalls: unknown[] = [];

    const slowMatchSite: ClaudeBoxSite = {
      read: async () => {
        plainReads += 1;
        return matching;
      },
      readStyled: async () => {
        clockMs += afterStopWaitMs + 500;
        return matching;
      },
      keys: async (keys) => {
        keysLog.push([...keys]);
      },
      wait: async (ms) => {
        clockMs += ms;
      },
      now: () => clockMs,
    };
    const found = await afterStop(slowMatchSite, prompt, undefined, (result) => knownCalls.push(result));
    expect(found).toEqual({ cancelled: null, cleared: false });
    expect(keysLog).toEqual([]);
    expect(plainReads).toBe(0);
    expect(knownCalls).toEqual([{ cancelled: null, cleared: false }]);

    // Failed styled read after expiry must not trigger a plain fallback read.
    clockMs = 0;
    const slowFailSite: ClaudeBoxSite = {
      read: async () => {
        plainReads += 1;
        return matching;
      },
      readStyled: async () => {
        clockMs += afterStopWaitMs + 100;
        throw new Error("timed out");
      },
      keys: async (keys) => {
        keysLog.push([...keys]);
      },
      wait: async (ms) => {
        clockMs += ms;
      },
      now: () => clockMs,
    };
    expect(await afterStop(slowFailSite, prompt)).toEqual({ cancelled: null, cleared: false });
    expect(plainReads).toBe(0);
    expect(keysLog).toEqual([]);
  });

  it("bounds stalled reads with the remaining deadline, fires tell(), writes 0 late keys, and unblocks PaneTurns", async () => {
    vi.useFakeTimers();
    try {
      const prompt = "stalled transport prompt";
      const matching = styledTitledScreen({ rows: [`\u276F\u00A0${esc}[0m${prompt}`] });
      let resolveLate: ((value: string) => void) | null = null;
      const keysLog: string[][] = [];
      let plainReads = 0;
      const knownCalls: unknown[] = [];

      const stalledSite: ClaudeBoxSite = {
        read: async () => {
          plainReads += 1;
          return matching;
        },
        readStyled: () =>
          new Promise<string>((resolve) => {
            resolveLate = resolve;
          }),
        keys: async (keys) => {
          keysLog.push([...keys]);
        },
        wait: (ms) => new Promise((resolve) => setTimeout(resolve, ms)),
      };

      const start = performance.now();
      const pendingStop = afterStop(stalledSite, prompt, undefined, (result) => knownCalls.push(result));
      await vi.advanceTimersByTimeAsync(afterStopWaitMs);
      const found = await pendingStop;
      const elapsed = performance.now() - start;

      expect(found).toEqual({ cancelled: null, cleared: false });
      expect(elapsed).toBeLessThanOrEqual(afterStopWaitMs);
      expect(knownCalls).toEqual([{ cancelled: null, cleared: false }]);
      expect(plainReads).toBe(0);
      expect(keysLog).toEqual([]);

      // Late completion after timeout must not send any clearing keys.
      resolveLate!(matching);
      await vi.advanceTimersByTimeAsync(500);
      expect(keysLog).toEqual([]);

      // Same stalled-read deadline enforcement for afterAgyStop.
      const agyKnown: unknown[] = [];
      const agyKeys: string[][] = [];
      const agyStalled: ClaudeBoxSite = {
        read: () => new Promise<string>(() => undefined),
        keys: async (keys) => {
          agyKeys.push([...keys]);
        },
        wait: (ms) => new Promise((resolve) => setTimeout(resolve, ms)),
      };
      const agyStart = performance.now();
      const agyPromise = afterAgyStop(agyStalled, prompt, undefined, (result) => agyKnown.push(result), [prompt]);
      await vi.advanceTimersByTimeAsync(afterStopWaitMs);
      expect(await agyPromise).toEqual({ cancelled: null, cleared: false });
      expect(performance.now() - agyStart).toBeLessThanOrEqual(afterStopWaitMs);
      expect(agyKnown).toEqual([{ cancelled: null, cleared: false }]);
      expect(agyKeys).toEqual([]);
    } finally {
      vi.useRealTimers();
    }
  });

  it("bounds post-clear verification separately when a clear already started and reports unproved clear conservatively", async () => {
    vi.useFakeTimers();
    try {
      const prompt = "clear started before expiry";
      const matching = styledTitledScreen({ rows: [`\u276F\u00A0${esc}[0m${prompt}`] });
      let call = 0;
      const keysLog: string[][] = [];
      const site: ClaudeBoxSite = {
        read: async () => matching,
        readStyled: () => {
          call += 1;
          if (call === 1) return Promise.resolve(matching);
          // Post-clear verification stalls indefinitely.
          return new Promise<string>(() => undefined);
        },
        keys: async (keys) => {
          keysLog.push([...keys]);
        },
        wait: (ms) => new Promise((resolve) => setTimeout(resolve, ms)),
      };
      const promise = afterStop(site, prompt);
      await vi.advanceTimersByTimeAsync(clearVerifyWaitMs + 50);
      expect(await promise).toEqual({ cancelled: prompt, cleared: false });
      expect(keysLog).toHaveLength(1);
    } finally {
      vi.useRealTimers();
    }
  });

  it("enforces the post-idle settle cap across idle-then-dialog (Claude), idle-then-working (Antigravity), and counts styled failures plus plain fallbacks consistently", async () => {
    // Claude: 1 idle frame followed by dialogs stops after afterStopIdleReads (5), not 15.
    const idleEmpty = styledTitledScreen({ working: false, rows: [`\u276F\u00A0${esc}[0m`] });
    const dialog = "Do you want to proceed?\n 1. Yes\n 2. No";
    let claudeReads = 0;
    const claudeDialogSite: ClaudeBoxSite = {
      read: async () => dialog,
      readStyled: async () => {
        claudeReads += 1;
        return claudeReads === 1 ? idleEmpty : dialog;
      },
      keys: async () => undefined,
      wait: async () => undefined,
    };
    expect(await afterStop(claudeDialogSite, "some prompt")).toEqual({ cancelled: null, cleared: false });
    expect(claudeReads).toBe(afterStopIdleReads);

    // Antigravity: 1 empty idle frame followed by working frames stops after afterStopIdleReads (5), not 15.
    let agyReads = 0;
    const agySeen: boolean[] = [];
    const agyWorkingAfterIdle: ClaudeBoxSite = {
      read: async () => {
        agyReads += 1;
        return agyReads === 1 ? agyScreen({ draft: "", working: false }) : agyScreen({ working: true });
      },
      keys: async () => undefined,
      wait: async () => undefined,
    };
    expect(await afterAgyStop(agyWorkingAfterIdle, "some prompt", (w) => agySeen.push(w), undefined, ["some prompt"])).toEqual({
      cancelled: null,
      cleared: false,
    });
    expect(agySeen).toEqual([false, true, true, true, true]);
    expect(agyReads).toBe(afterStopIdleReads);

    // Claude: failed readStyled + plain fallback both count against afterStopReads (15 total backend reads).
    const workingFrame = styledTitledScreen({ working: true, rows: [`\u276F\u00A0${esc}[0m`] });
    let styledCalls = 0;
    let plainCalls = 0;
    const failingStyledSite: ClaudeBoxSite = {
      readStyled: async () => {
        styledCalls += 1;
        throw new Error("styled unsupported");
      },
      read: async () => {
        plainCalls += 1;
        return workingFrame;
      },
      keys: async () => undefined,
      wait: async () => undefined,
    };
    expect(await afterStop(failingStyledSite, "still working")).toEqual({ cancelled: null, cleared: false });
    expect(styledCalls + plainCalls).toBeLessThanOrEqual(afterStopReads);
    expect(styledCalls + plainCalls).toBe(afterStopReads);
  });
});
