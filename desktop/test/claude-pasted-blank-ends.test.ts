// Claude Code's placeholder for pasted text standing for a message of Chat's that starts or ends with blank lines.
// Chat sends the message as it is, blank lines included; whether Claude Code counts those lines in `+N lines` was not
// seen. So the placeholder is Chat's when its count fits the message's lines without them (trimmed) or with them
// (untrimmed), and by nothing wider: otherwise it is not read as Chat's and the next Send would join it. A count
// fits a run of lines as before: its lines, or its line breaks (one less). Invented texts and screens only.

import { describe, expect, it } from "vitest";

import { beforeSend, type ClaudeBoxSite } from "../src/main/herdr/claude-box";
import { held, isOwn, showsExactly } from "../src/shared/claude-screen";
import { FakeClaudeQueue } from "./support/claude-queue-screens";

/** Two lines of words, then two blank lines (four lines as Chat sends it: two trimmed). */
const endsBlank = "first line\nsecond line\n\n";
/** Two blank lines, then two lines of words. */
const startsBlank = "\n\nfirst line\nsecond line";
/** One blank line on each side. */
const bothBlank = "\nfirst line\nsecond line\n";
const placeholder = (count: number): string => `[Pasted text #5 +${count} lines]`;

/** Chat's own message, unsettled, as the placeholder `draft` in Claude Code's box: read every way the apps read it. */
function chats(draft: string, sent: string): boolean {
  const own = isOwn(draft, sent, true);
  expect(held(draft, sent, true) === "mine", draft).toBe(own);
  expect(showsExactly(draft, [sent], null, true), draft).toBe(own);
  return own;
}

describe("a message ending in two blank lines", () => {
  it("the placeholder naming the untrimmed count (4 lines, or its 3 line breaks) is Chat's", () => {
    expect(chats(placeholder(4), endsBlank)).toBe(true);
    expect(chats(placeholder(3), endsBlank)).toBe(true);
  });

  it("the trimmed count (2 lines, or its 1 line break) is Chat's, as before", () => {
    expect(chats(placeholder(2), endsBlank)).toBe(true);
    expect(chats("[Pasted text #5 +1 line]", endsBlank)).toBe(true);
  });

  it("a count that is neither is not", () => {
    expect(chats(placeholder(5), endsBlank)).toBe(false);
    expect(chats(placeholder(6), endsBlank)).toBe(false);
  });

  it("never with the bubble settled (no unsettled send of Chat's)", () => {
    expect(isOwn(placeholder(4), endsBlank, false)).toBe(false);
  });

  it("the next Send clears it first and goes alone", async () => {
    const claude = new FakeClaudeQueue({ working: false, input: placeholder(4) });
    const site: ClaudeBoxSite = { read: async () => claude.read(), keys: async (keys) => claude.keys(keys), wait: async () => undefined };
    expect(await beforeSend(site, [endsBlank], undefined, undefined, undefined, [endsBlank])).toEqual({ type: "go", cleared: endsBlank });
    expect(claude.state.input).toBe("");
  });
});

describe("blank lines before the first word, and on both sides", () => {
  it("two blank lines first: the untrimmed count is Chat's, the trimmed too, one past both is not", () => {
    expect(chats(placeholder(4), startsBlank)).toBe(true);
    expect(chats(placeholder(2), startsBlank)).toBe(true);
    expect(chats(placeholder(5), startsBlank)).toBe(false);
  });

  it("one on each side: the untrimmed count (both added) is Chat's, one past it is not", () => {
    expect(chats(placeholder(4), bothBlank)).toBe(true);
    expect(chats(placeholder(2), bothBlank)).toBe(true);
    expect(chats(placeholder(5), bothBlank)).toBe(false);
  });

  it("a run inside the message (words shown around it) counts no blank line of the message's ends", () => {
    const sent = "\n\nintro\nfirst line\nsecond line\noutro\n\n";
    expect(chats(`intro ${placeholder(2)} outro`, sent)).toBe(true);
    expect(chats(`intro ${placeholder(4)} outro`, sent)).toBe(false);
  });
});
