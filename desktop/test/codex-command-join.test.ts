// Where a Codex command's answer is taken from: the command row is the last row at the left margin above the box that
// is exactly the command line, and the rows right above it must be the read before's own rows, compared upward from
// their end (blank rows at the join skipped), for every row the read after still holds and at least three rows with
// words (codexJoinMinimum; all of them when the read before has fewer, never one alone), fitting nowhere else above it.
// Anything else is no answer: a miss offers the terminal, while wrong rows under a chip would be the command's word for
// something it never printed. Every screen is invented; the read before takes 40 rows and the read after 120.

import { describe, expect, it } from "vitest";

import { codexCommandAnswer, codexJoinMinimum } from "../src/shared/codex-command";
import { codexAnswerReadLines } from "../src/main/herdr/send";
import { promptReadLines } from "../src/shared/prompt/matcher";

const head = ["", "  >_ OpenAI Codex (v9.9.9)", "     /srv/sample-work", ""];
const history = [...head, "› hello, say hello back", "", "• Hello!", "", "  Worked for 2s • 4:31 AM", ""];
const box = "› Ask Codex to do anything";
const boxRows = ["", box, "", "  model-9-test high · /srv/sample-work", "  ← for agents · ? for shortcuts", ""];
const older = ["/status", "", "  Model:     model-9-test", "  Session:   00000000-0000-4000-8000-00000000000c", "  Credits:   100 credits"];
const newer = ["/status", "", "  Model:     model-9-test", "  Session:   00000000-0000-4000-8000-00000000000c", "  Credits:   99 credits"];
const reply = ["", "› Show me how to see the settings", "", "• Type this line:", ""];

/** The pane's rows with Codex's box under them, read as the send reads them. */
const screen = (rows: readonly string[]): string[] => [...rows, "", ...boxRows];
const before = (rows: readonly string[]): string => screen(rows).slice(-promptReadLines).join("\n");
const after = (rows: readonly string[]): string => screen(rows).slice(-codexAnswerReadLines).join("\n");
const answerOf = (block: readonly string[]): string => block.slice(2).join("\n");

const beforeOlder = before([...history, ...older]);

describe("a Codex command's answer is taken only where its row joins the read before", () => {
  it("states its minimum: three rows with words", () => {
    expect(codexJoinMinimum).toBe(3);
  });

  it("the same command again with the first answer whole above it: the new answer", () => {
    expect(codexCommandAnswer(beforeOlder, after([...history, ...older, "", ...newer]), "/status")).toBe(answerOf(newer));
  });

  it("the first answer partly scrolled away, its command row with it, three of its rows left: the new answer", () => {
    expect(codexCommandAnswer(beforeOlder, after([...older.slice(2), "", ...newer]), "/status")).toBe(answerOf(newer));
  });

  it("only one row of the read before left above the command row: none (one row is never a join)", () => {
    // Before this change the one surviving row placed the read and the new answer showed.
    expect(codexCommandAnswer(beforeOlder, after([older.at(-1)!, "", ...newer]), "/status")).toBeNull();
  });

  it("the first answer wholly scrolled away, one divider row of the read before left: none", () => {
    const divider = "  ────────────────────────────";
    const withDivider = before([...history, ...older, "", divider]);
    // Before this change the divider alone placed the read and the new answer showed.
    expect(codexCommandAnswer(withDivider, after([divider, "", ...newer]), "/status")).toBeNull();
  });

  it("a read before holding one row with words: never a join, none", () => {
    // Before this change the one row placed the read and the answer showed.
    expect(codexCommandAnswer(before(["  An only row"]), after(["  An only row", "", ...newer]), "/status")).toBeNull();
  });

  it("a read before with nothing above its box: the answer when nothing is above the command row, none when rows are", () => {
    expect(codexCommandAnswer(before([]), after(newer), "/status")).toBe(answerOf(newer));
    // Before this change rows above it were taken as older rows and the answer showed.
    expect(codexCommandAnswer(before([]), after(["  A row from elsewhere", "  And another", "", ...newer]), "/status")).toBeNull();
  });

  it("the screen cleared between the reads: none", () => {
    expect(codexCommandAnswer(beforeOlder, after(newer), "/status")).toBeNull();
  });

  it("rows rewrapped by a resize between the reads: none", () => {
    const rewrapped = [...history, "/status", "", older[2]!, "  Session:   00000000-0000-4000-", "  8000-00000000000c", older[4]!];
    expect(codexCommandAnswer(beforeOlder, after([...rewrapped, "", ...newer]), "/status")).toBeNull();
  });

  it("a reply that prints the command line at the margin while both real command rows show: none", () => {
    const rows = [...history, ...older, "", ...newer, ...reply, "/status", "  That is the line to type."];
    expect(codexCommandAnswer(beforeOlder, after(rows), "/status")).toBeNull();
  });

  it("a reply's own command line at the margin, the real one scrolled away, one of its rows like the read before's last: none", () => {
    const lastRow = "  A detail that comes again";
    const rows = [
      lastRow,
      ...Array.from({ length: 52 }, (_, n) => `  Rest of the real answer ${n + 1}`),
      ...reply,
      "/status",
      ...Array.from({ length: 50 }, (_, n) => `  The reply goes on ${n + 1}`),
    ];
    expect(screen(rows).length).toBeLessThanOrEqual(codexAnswerReadLines);
    // Before this change the one like row placed the read and the reply's rows showed under the chip.
    expect(codexCommandAnswer(before([...history, lastRow]), after(rows), "/status")).toBeNull();
  });

  it("a reply that prints the read before's rows again and then the command line, the real rows still above: none (two fits)", () => {
    const rows = [...history, ...older, "", ...newer, ...reply, ...history, ...older, "", "/status", "  That is the line to type."];
    // Before this change the later copy placed the read and the reply's row showed under the chip.
    expect(codexCommandAnswer(beforeOlder, after(rows), "/status")).toBeNull();
  });

  it("a reply that prints the read before's rows again with no command line after them: none", () => {
    const rows = [...history, ...older, "", ...newer, ...reply, ...history, ...older];
    expect(codexCommandAnswer(beforeOlder, after(rows), "/status")).toBeNull();
  });

  it("nothing of the read before in the read after: none", () => {
    expect(codexCommandAnswer(before(["  An original row", "  And its second row"]), after(["  Other rows of the pane", "", ...newer]), "/status")).toBeNull();
  });

  it("the same command twice in a row with the same 37-row answer: the new one", () => {
    const same = ["/status", "", ...Array.from({ length: 37 }, (_, n) => `  The same detail ${n + 1}`)];
    const rows = [...history, ...same, "", ...same];
    expect(screen(rows).length).toBeLessThanOrEqual(codexAnswerReadLines);
    // Before this change the later copy of the read before took the new command row as old: none.
    expect(codexCommandAnswer(before([...history, ...same]), after(rows), "/status")).toBe(answerOf(same));
  });

  it("known and left as is: a reply that reprints the read before's rows whole and then the command line, the real rows scrolled away, shows the reply's row", () => {
    const rows = [...Array.from({ length: 6 }, (_, n) => `  The reply's earlier text ${n + 1}`), "• Here are the rows again:", ...history, ...older, "", "/status", "  That is the line to type."];
    expect(codexCommandAnswer(beforeOlder, after(rows), "/status")).toBe("  That is the line to type.");
  });
});
