// Text in Claude Code's box that Chat did not put there. A plain read cannot tell the person's typing in the
// Terminal from the CLI's own dim suggested prompt, so before a Send the box is read once more with its styles kept.
// Text drawn as typed refuses the Send before any key: the message stays in Chat's box, the note says what to do,
// and nothing in Claude Code's box is changed. The dim suggestion, an empty box, the queued hint, Claude Code's
// `Try "…"` line and Chat's own message left there behave as before, and so does a box whose styles cannot be read.
// The styled rows copy a 2.1.319 capture: `❯`, a no-break space, ESC[0m ESC[2m, the suggestion, ESC[0m, CR LF.

import { describe, expect, it } from "vitest";

import { beforeSend, type ClaudeBoxSite } from "../src/main/herdr/claude-box";
import { sendBound, type SendSite } from "../src/main/herdr/send";
import { sendDraft, ComposerDrafts } from "../src/renderer/components/composer-drafts";
import { claudeBoxTexts, typedInBox } from "../src/shared/claude-screen";
import { checkHerdrKeys } from "./support/herdr-keys";
import { FakeClaudeQueue } from "./support/claude-queue-screens";

const claudeBinding = { terminalID: "t1", isAgent: true, kind: "claude", session: null };
const esc = "\u001b";

/** Claude Code's box with the queue fake drawing it, read plain and styled; every key and prompt logged. */
function machine(claude: FakeClaudeQueue, own: readonly string[] = [], styled: "kept" | "absent" | "fails" | "stripped" = "kept") {
  const log: unknown[][] = [];
  const box: ClaudeBoxSite = {
    read: async () => {
      log.push(["read"]);
      return claude.read();
    },
    ...(styled === "absent"
      ? {}
      : {
          readStyled: async () => {
            log.push(["read styled"]);
            if (styled === "fails") throw new Error("pane.read failed");
            return styled === "stripped" ? claude.read() : claude.readStyled();
          },
        }),
    keys: async (keys) => {
      checkHerdrKeys(keys);
      log.push(["keys", [...keys]]);
      claude.keys(keys);
    },
    wait: async () => undefined,
  };
  const site: SendSite = {
    writer: {
      prompt: async (_pane, text) => {
        log.push(["prompt", text]);
        claude.prompt(claude.state.input + text);
        claude.state.input = "";
      },
      sendInput: async () => undefined,
      sendText: async () => undefined,
      agentKeys: async (_pane, keys) => void log.push(["agentKeys", [...keys]]),
    },
    fresh: async () => true,
    pane: () => ({ paneID: "w1:p1", terminalID: "t1", workspaceID: "w1", tabID: "w1:t1", focused: false, agent: "claude", agentStatus: "idle", revision: 1 }) as never,
    agent: () => ({ paneID: "w1:p1", agent: "claude", terminalID: "t1" }) as never,
    box: { site: box, own: () => own, sent: () => undefined },
  };
  return { log, site, box };
}

const flush = async (): Promise<void> => {
  for (let i = 0; i < 4; i += 1) await new Promise((resolve) => setTimeout(resolve, 0));
};

describe("other text in Claude Code's box refuses the Send", () => {
  it("text typed in the Terminal: refused with the line before any key, nothing typed, the box as it was", async () => {
    const claude = new FakeClaudeQueue({ working: false, input: "half a command" });
    const m = machine(claude, ["an earlier message"]);
    await expect(sendBound(m.site, "w1:p1", "please check the tablet", claudeBinding)).rejects.toThrow(claudeBoxTexts.otherText);
    expect(m.log).toEqual([["read"], ["read styled"]]);
    expect(claude.state.input).toBe("half a command");
    expect(claude.sent).toEqual([]);
  });

  it("the note's words", () => {
    expect(claudeBoxTexts.otherText).toBe("Claude Code's box already holds text. Send or clear it in the Terminal, then send again.");
  });

  it("the message stays in Chat's box with the note under it", async () => {
    const claude = new FakeClaudeQueue({ working: false, input: "half a command" });
    const m = machine(claude);
    const drafts = new ComposerDrafts();
    drafts.edit("host/w1:p1", "please check the tablet");
    sendDraft(drafts, (_h, p, t) => sendBound(m.site, p, t, claudeBinding), "host", "w1:p1", null);
    await flush();
    expect(drafts.get("host/w1:p1").text).toBe("please check the tablet");
    expect(drafts.get("host/w1:p1").error).toBe(claudeBoxTexts.otherText);
    expect(m.log.some((entry) => entry[0] === "prompt" || entry[0] === "keys" || entry[0] === "agentKeys")).toBe(false);
  });

  it("typed text across two rows of the box refuses too", async () => {
    const claude = new FakeClaudeQueue({ working: false, input: "first typed line\nsecond typed line" });
    expect(await beforeSend(machine(claude).box, [])).toEqual({ type: "refused", note: claudeBoxTexts.otherText });
  });
});

describe("what still sends as before", () => {
  it("Claude Code's dim suggested prompt (a plain read sees it as text): one prompt, no key, no note", async () => {
    const claude = new FakeClaudeQueue({ working: false, suggestion: "run the tests again" });
    const m = machine(claude, ["an earlier message"]);
    expect(claude.read()).toContain("\u{276F} run the tests again");
    await sendBound(m.site, "w1:p1", "test", claudeBinding);
    expect(m.log).toEqual([["read"], ["read styled"], ["prompt", "test"]]);
  });

  it("an empty box: one plain read, then the prompt (no styled read)", async () => {
    const claude = new FakeClaudeQueue({ working: false });
    const m = machine(claude);
    await sendBound(m.site, "w1:p1", "go on", claudeBinding);
    expect(m.log).toEqual([["read"], ["prompt", "go on"]]);
  });

  it("the queued hint alone in the box reads empty: the prompt goes", async () => {
    const claude = new FakeClaudeQueue({ working: true, queued: ["an earlier message"] });
    const m = machine(claude);
    await sendBound(m.site, "w1:p1", "and one more", claudeBinding);
    expect(m.log).toEqual([["read"], ["prompt", "and one more"]]);
  });

  it("Claude Code's `Try \"…\"` line reads empty: the prompt goes", async () => {
    const claude = new FakeClaudeQueue({ working: false, input: 'Try "how does the parser work?"' });
    const m = machine(claude);
    await sendBound(m.site, "w1:p1", "go on", claudeBinding);
    expect(m.log).toEqual([["read"], ["prompt", "go on"]]);
  });

  it("Chat's own message left there: cleared without a pre-clear styled read, verified empty with styled read, then the send goes", async () => {
    const claude = new FakeClaudeQueue({ working: false, input: "an earlier message" });
    const m = machine(claude, ["an earlier message"]);
    await sendBound(m.site, "w1:p1", "the next message", claudeBinding);
    expect(m.log).toEqual([["read"], ["keys", ["ctrl+u", "Backspace"]], ["read styled"], ["prompt", "the next message"]]);
    expect(claude.sent).toEqual(["the next message"]);
  });

  for (const styled of ["absent", "fails", "stripped"] as const) {
    it(`styles not known (styled read ${styled}): the Send goes as before, never refused on a plain read alone`, async () => {
      const claude = new FakeClaudeQueue({ working: false, input: "half a command" });
      expect(await beforeSend(machine(claude, [], styled).box, [])).toEqual({ type: "go", cleared: null });
    });
  }
});

describe("typedInBox reads a styled screen", () => {
  const titled = `${esc}[38;2;136;136;136m${"\u{2500}".repeat(60)} a session ${"\u{2500}"}${esc}[0m`;
  const rule = `${esc}[38;2;136;136;136m${"\u{2500}".repeat(72)}${esc}[0m`;
  const footer = `  ${esc}[0m${esc}[38;2;255;193;7m\u{23F5}\u{23F5} auto mode on${esc}[0m`;
  const screen = (...rows: string[]): string => ["\u{23FA} Done.", "", titled, ...rows, rule, footer].join("\r\n");

  it("the 2.1.319 suggestion's bytes: only dim text, not typed", () => {
    expect(typedInBox(screen(`\u{276F}\u{00A0}${esc}[0m${esc}[2mmerge the branch into main${esc}[0m`))).toBe(false);
  });

  it("plain text after the mark is typed", () => {
    expect(typedInBox(screen(`\u{276F}\u{00A0}${esc}[0mhalf a command`))).toBe(true);
  });

  it("typed words with a dim completion after them are typed", () => {
    expect(typedInBox(screen(`\u{276F}\u{00A0}${esc}[0m/mo${esc}[2mdel${esc}[0m`))).toBe(true);
  });

  it("dim ended by SGR 22 and then plain text is typed", () => {
    expect(typedInBox(screen(`\u{276F}\u{00A0}${esc}[2mghost${esc}[22m typed`))).toBe(true);
  });

  it("a colour's own numbers are not codes: 38;2;2;2;2 does not make the text dim", () => {
    expect(typedInBox(screen(`\u{276F}\u{00A0}${esc}[38;2;2;2;2mtyped${esc}[0m`))).toBe(true);
  });

  it("a dim suggestion wrapped onto a second row is dim on both rows: not typed", () => {
    expect(typedInBox(screen(`\u{276F}\u{00A0}${esc}[0m${esc}[2mmerge the branch into main, then run the`, `  whole suite again and say what failed${esc}[0m`))).toBe(false);
  });

  it("typed text on two rows is typed", () => {
    expect(typedInBox(screen(`\u{276F}\u{00A0}${esc}[0mmerge the branch into main, then run the`, `  whole suite again`))).toBe(true);
  });

  it("a truecolour in colon form with a 2 among its numbers does not make the text dim", () => {
    expect(typedInBox(screen(`\u{276F}\u{00A0}${esc}[38:2::2:2:2mtyped${esc}[0m`))).toBe(true);
    expect(typedInBox(screen(`\u{276F}\u{00A0}${esc}[38:2:2:2:2mtyped${esc}[0m`))).toBe(true);
    expect(typedInBox(screen(`\u{276F}\u{00A0}${esc}[48:2::200:2:0;1mtyped${esc}[0m`))).toBe(true);
  });

  it("an empty box, and one holding only the inverted caret, are not typed", () => {
    expect(typedInBox(screen(`\u{276F}\u{00A0}${esc}[0m`))).toBe(false);
    expect(typedInBox(screen(`\u{276F}\u{00A0}${esc}[7m ${esc}[27m`))).toBe(false);
  });

  it("a read with no escape at all (styles not kept), or no box at the bottom: not known", () => {
    expect(typedInBox(["\u{23FA} Done.", "\u{2500}".repeat(72), "\u{276F} half a command", "\u{2500}".repeat(72)].join("\n"))).toBeNull();
    expect(typedInBox(`${esc}[1mDo you want to proceed?${esc}[0m\r\n\u{276F} 1. Yes`)).toBeNull();
  });
});
