// Claude Code's countdown inside its approval question. In auto mode the CLI draws, as the last paragraph of its
// frame's body, "⚠ Claude Code will automatically block this request in 1:53, to avoid holding up an unattended
// session" and redraws it each second until 0:00, when it blocks the request and the question is gone. The time is
// never part of "the same question"; anything else about the notice is.
//
// - The recorded screens (Tests/Fixtures/claude-countdown-screens.json): A, B, C and D one question; E no question.
// - The countdown cases (both apps read them: prompt-countdown-cases.json, and the pair table): screen A with only
//   the rows named changed, and the same drawn at 120, 62 and 40 cells; at eight widths where the notice's widest
//   row once moved the edge the rest of the body is joined at, four pairs of times.
// - Every width from 40 to 200 cells (claude-countdown-sweep.json, which the phone sweeps too): four pairs of times
//   one question each, and with another command another.
// - Through the real PromptService and the fake Herdr: the card read at one time, the answer's read at a later one,
//   the key goes once; the command changed in the later read, or the question gone (screen E), nothing is sent.
// - What the card shows of the notice (nothing), the remembered selection across a tick, the page's answer check, a
//   fingerprint whose counted rows are not the notice, a count over the reader's row limit for the notice (8), and
//   the cost of the check on long rows.

import { readFileSync, writeFileSync } from "node:fs";
import path from "node:path";

import { describe, expect, it } from "vitest";

import { HostRegistry } from "../src/main/hosts";
import { PromptService } from "../src/main/prompt/prompts";
import { NeedsCardStore } from "../src/renderer/chat/needs-card-store";
import { stopBindingOf } from "../src/shared/agent-stop";
import { cardContent } from "../src/shared/prompt/card";
import { fingerprintDifference, matchPrompt, readingMatch, sameFingerprint, type PromptFingerprint, type PromptMatch } from "../src/shared/prompt/matcher";
import { isAnswerRequest, type AnswerRequest, type PanePrompt } from "../src/shared/prompt/view";
import { countdownLetters, isCountdownSection, isCountdownText, rowsWithoutCountdown } from "../src/shared/prompt/words";
import { countdownCases, countdownEdgeWidths, countdownFixture, countdownScreen, countdownScreens, countdownSweep, countdownSweepCommand, countdownSweepTimes, countdownSweepWidths } from "./support/card-words-fixtures";
import { backend, clock, FakeHerdr, show, snapshot } from "./support/prompt-herdr";
import { claudeCountdown, countdownNotice, drawClaudeCountdown } from "./support/redraw";
import { repoRoot } from "./support/swift-fixtures";

const update = process.env["HERDR_UPDATE_FIXTURES"] === "1";
const casesFile = path.join(repoRoot, "Tests/Fixtures/prompt-countdown-cases.json");
const sweepFile = path.join(repoRoot, "Tests/Fixtures/claude-countdown-sweep.json");

const read = (text: string): PromptMatch | null => readingMatch(matchPrompt(text, "w1:p1", "claude"));
const must = (text: string): PromptMatch => {
  const match = read(text);
  if (match === null) throw new Error(`no reading: ${text.slice(-300)}`);
  return match;
};

describe("the recorded screens", () => {
  it("the drawer draws screen A row for row at 57 cells", () => {
    expect(countdownScreens.columns).toBe(57);
    expect(drawClaudeCountdown(57)).toBe(countdownScreen("A"));
  });

  it("A, B, C and D are one question, read with the pane's width or without; E is no question", () => {
    const a = must(countdownScreen("A"));
    for (const name of ["B", "C", "D"]) {
      for (const columns of [null, 57]) {
        const other = readingMatch(matchPrompt(countdownScreen(name), "w1:p1", "claude", columns))!;
        expect(fingerprintDifference(a.fingerprint, other.fingerprint), name).toBeNull();
        expect(fingerprintDifference(other.fingerprint, a.fingerprint), name).toBeNull();
      }
    }
    expect(read(countdownScreen("E"))).toBeNull();
  });

  it("the notice is counted (two rows at 57) and left out of the body's text; the rest of the body is as drawn", () => {
    const a = must(countdownScreen("A"));
    expect(a.kind).toBe("menu");
    expect(a.options.map((option) => option.label)).toEqual(["Yes", "No"]);
    expect(a.fingerprint.words?.countdown).toBe(2);
    expect(a.fingerprint.words?.body).not.toContain("automatically block");
    expect(a.fingerprint.words?.body).toContain('args=(${(f)"$(cat a.txt)"}); echo "${#args} args"');
    expect(a.fingerprint.words?.body).toContain("can't tell what it does.");
    // The fingerprint keeps every row as drawn, the notice's too.
    expect(a.fingerprint.body).toContain(" 1:53, to avoid holding up an unattended session");
  });

  it("one row at 120 cells, three at 40, two at 62", () => {
    expect(must(drawClaudeCountdown(120)).fingerprint.words?.countdown).toBe(1);
    expect(must(drawClaudeCountdown(40)).fingerprint.words?.countdown).toBe(3);
    expect(must(drawClaudeCountdown(62)).fingerprint.words?.countdown).toBe(2);
  });
});

describe("the countdown cases", () => {
  it("prompt-countdown-cases.json is the cases as built, with the Mac's reading of each screen", () => {
    const text = `${JSON.stringify(countdownFixture(), null, 2)}\n`;
    if (update) writeFileSync(casesFile, text);
    expect(readFileSync(casesFile, "utf8")).toBe(text);
  });

  it("the pair table holds every case", () => {
    const table = JSON.parse(readFileSync(path.join(repoRoot, "Tests/Fixtures/prompt-same-question-pairs.json"), "utf8")) as { pairs: { name: string; same: boolean }[] };
    const names = new Set(table.pairs.map((pair) => pair.name));
    for (const entry of countdownCases()) expect(names.has(`claude countdown: ${entry.name}`), entry.name).toBe(true);
  });

  for (const entry of countdownCases()) {
    it(`${entry.name}: ${entry.same ? "one question" : `another (${entry.part})`}`, () => {
      const a = must(entry.a);
      const b = must(entry.b);
      expect(fingerprintDifference(a.fingerprint, b.fingerprint)).toBe(entry.part);
      expect(fingerprintDifference(b.fingerprint, a.fingerprint)).toBe(entry.part);
      expect(sameFingerprint(a.fingerprint, b.fingerprint)).toBe(entry.same);
    });
  }
});

describe("every width from 40 to 200 cells", () => {
  it("claude-countdown-sweep.json is the sweep as built, and its screens are the drawer's", () => {
    const sweep = countdownSweep() as { widths: { columns: number; prefix: string[]; commands: Record<string, string[]>; middle: string[]; notices: Record<string, string[]>; suffix: string[] }[] };
    const text = `${JSON.stringify(sweep, null, 2)}\n`;
    if (update) writeFileSync(sweepFile, text);
    expect(readFileSync(sweepFile, "utf8")).toBe(text);
    const at40 = sweep.widths[0]!;
    expect([...at40.prefix, ...at40.commands["recorded"]!, ...at40.middle, ...at40.notices["9:59"]!, ...at40.suffix].join("\n")).toBe(drawClaudeCountdown(40, { ...claudeCountdown, notice: countdownNotice("9:59") }));
  });

  it("the named widths are cases in the pair table", () => {
    const names = new Set(countdownCases().map((entry) => entry.name));
    for (const width of countdownEdgeWidths) {
      for (const [first, second] of countdownSweepTimes) expect(names.has(`at ${width} cells: ${first} and ${second}`)).toBe(true);
      expect(names.has(`at ${width} cells: 10:00 and another command at 9:59`)).toBe(true);
    }
  });

  it("10:00 and 9:59, 1:53 and 1:52, 1:00 and 0:59, 99:59 and 0:00 are one question; with another command in the second, another", () => {
    const draw = (width: number, time: string, command = claudeCountdown.command): string => drawClaudeCountdown(width, { ...claudeCountdown, notice: countdownNotice(time), command });
    const wrong: string[] = [];
    for (const width of countdownSweepWidths) {
      for (const [first, second] of countdownSweepTimes) {
        const a = must(draw(width, first));
        const b = must(draw(width, second));
        const other = must(draw(width, second, countdownSweepCommand));
        if (a.fingerprint.words?.countdown === undefined || b.fingerprint.words?.countdown === undefined) wrong.push(`${width} ${first}/${second}: not counted`);
        if (fingerprintDifference(a.fingerprint, b.fingerprint) !== null || fingerprintDifference(b.fingerprint, a.fingerprint) !== null) wrong.push(`${width} ${first}/${second}: another`);
        if (fingerprintDifference(a.fingerprint, other.fingerprint) !== "body" || fingerprintDifference(other.fingerprint, a.fingerprint) !== "body") wrong.push(`${width} ${first}/${second} with another command: not body`);
      }
    }
    expect(wrong).toEqual([]);
  });
});

/** A fake Herdr whose pane w1:p1 runs Claude Code, blocked, showing `screen`; the PromptService read it once. */
async function setup(screen: string) {
  const json = snapshot();
  const panes = json["panes"] as Record<string, unknown>[];
  const agents = json["agents"] as Record<string, unknown>[];
  panes[0]!["agent"] = "claude";
  agents[0]!["agent"] = "claude";
  agents[0]!["agent_session"] = { source: "herdr:claude", agent: "claude", kind: "id", value: "s-1" };
  const herdr = new FakeHerdr(json, { "w1:p1": [screen], "w1:p2": [""] });
  const registry = new HostRegistry(() => undefined);
  registry.add({ id: "mac", name: "Mac mini", kind: "demo", address: "demo", platform: "macOS" }, backend(herdr, { value: 1 }));
  await registry.refreshAll();
  const service = new PromptService(registry, () => undefined, clock());
  await service.tick();
  const prompt = (): PanePrompt => service.list().find((entry) => entry.paneId === "w1:p1")!;
  const shown = (): PromptMatch => readingMatch(prompt().reading!)!;
  const request = (key: string): AnswerRequest => ({
    hostId: "mac",
    paneId: "w1:p1",
    binding: stopBindingOf(registry.list()[0]!, "w1:p1", "claude"),
    fingerprint: shown().fingerprint,
    episode: prompt().episode,
    key,
  });
  return { herdr, service, shown, request };
}

const keysSent = (herdr: FakeHerdr): unknown[] => herdr.sent("pane.send_keys").map((entry) => entry["keys"]);

describe("an answer across a tick, through the PromptService", () => {
  const later = [
    ["screen B (1:52)", countdownScreen("B")],
    ["screen C (1:47)", countdownScreen("C")],
    ["screen D (0:00)", countdownScreen("D")],
  ] as const;
  for (const [name, screen] of later) {
    it(`the card read on screen A, the answer's read on ${name}: Yes goes once`, async () => {
      const { herdr, service, shown, request } = await setup(countdownScreen("A"));
      expect(shown().fingerprint.words?.countdown).toBe(2);
      const asked = request("1");
      show(herdr, "w1:p1", screen);
      const result = await service.answer(asked);
      expect(result.type).toBe("sent");
      expect(keysSent(herdr)).toEqual([["1"]]);
      expect(service.refusals.list()).toEqual([]);
    });
  }

  it("main read the later screen before the answer came (its last reading, the `shown` place): Yes goes once", async () => {
    const { herdr, service, request } = await setup(countdownScreen("A"));
    const asked = request("1");
    show(herdr, "w1:p1", countdownScreen("B"));
    await service.tick();
    show(herdr, "w1:p1", countdownScreen("C"));
    expect((await service.answer(asked)).type).toBe("sent");
    expect(keysSent(herdr)).toEqual([["1"]]);
    expect(service.refusals.list()).toEqual([]);
  });

  it("at 40 cells, 10:00 on the card and 9:59 at the answer (the notice wrapped otherwise): Yes goes once", async () => {
    const { herdr, service, request } = await setup(drawClaudeCountdown(40, { ...claudeCountdown, notice: countdownNotice("10:00") }));
    const asked = request("1");
    show(herdr, "w1:p1", drawClaudeCountdown(40, { ...claudeCountdown, notice: countdownNotice("9:59") }));
    expect((await service.answer(asked)).type).toBe("sent");
    expect(keysSent(herdr)).toEqual([["1"]]);
  });

  it("the later read shows another command: nothing is sent, the question changed, one record naming the body", async () => {
    const { herdr, service, request } = await setup(countdownScreen("A"));
    const asked = request("1");
    show(herdr, "w1:p1", countdownScreen("B").replace(' args=(${(f)"$(cat a.txt)"}); echo "${#args} args"\n╌', " wc -l a.txt\n╌"));
    const result = await service.answer(asked);
    expect(result).toMatchObject({ type: "changed", note: "Not sent: the question changed" });
    expect(keysSent(herdr)).toEqual([]);
    expect(service.refusals.list().map((record) => [record.place, record.part])).toEqual([["fresh", "body"]]);
  });

  it("the countdown ended (screen E): nothing is sent, the question changed", async () => {
    const { herdr, service, request } = await setup(countdownScreen("A"));
    const asked = request("1");
    show(herdr, "w1:p1", countdownScreen("E"));
    const result = await service.answer(asked);
    expect(result).toMatchObject({ type: "changed", note: "Not sent: the question changed" });
    expect(keysSent(herdr)).toEqual([]);
  });
});

describe("the card and the page", () => {
  it("the card shows nothing of the notice (so no time on it goes stale)", () => {
    for (const text of [countdownScreen("A"), drawClaudeCountdown(40), drawClaudeCountdown(120)]) {
      const content = JSON.stringify(cardContent(must(text), "claude"));
      expect(content).not.toContain("automatically");
      expect(content).not.toContain("1:53");
    }
  });

  it("the remembered selection holds across a tick, not across another command", () => {
    const prompt = (text: string): PanePrompt => ({ hostId: "box", paneId: "w1:p1", episode: "e1", incarnation: 1, connection: 1, epoch: 1, reading: matchPrompt(text, "w1:p1", "claude"), quiet: false, cleared: false });
    const store = new NeedsCardStore();
    store.receive([prompt(countdownScreen("A"))]);
    const atA = readingMatch(store.forPane("box", "w1:p1")!.reading!)!;
    store.select("box", "w1:p1", atA, 1);
    store.receive([prompt(countdownScreen("B"))]);
    const atB = readingMatch(store.forPane("box", "w1:p1")!.reading!)!;
    expect(store.selection("box", "w1:p1", atB, 0)).toBe(1);
    const other = must(countdownScreen("B").replace(' args=(${(f)"$(cat a.txt)"}); echo "${#args} args"\n╌', " wc -l a.txt\n╌"));
    expect(store.selection("box", "w1:p1", other, 0)).toBe(0);
  });

  it("the page's answer carries a countdown only as a count of body rows, at most the reader's row limit for the notice (8)", async () => {
    const { request } = await setup(countdownScreen("A"));
    const base = request("1");
    const fingerprint = base.fingerprint;
    const withCount = (countdown: unknown): unknown => ({ ...base, fingerprint: { ...fingerprint, words: { ...fingerprint.words, countdown } } });
    expect(fingerprint.words?.countdown).toBe(2);
    expect(isAnswerRequest(base)).toBe(true);
    expect(isAnswerRequest(withCount(1))).toBe(true);
    expect(isAnswerRequest(withCount(8))).toBe(true);
    for (const bad of [0, -1, 1.5, "2", null, 9, 200, 201]) expect(isAnswerRequest(withCount(bad)), String(bad)).toBe(false);
  });
});

describe("the rule's edges", () => {
  it("the notice's text exactly, any time of one or two digits, a colon and two digits", () => {
    for (const time of ["0:00", "1:53", "9:59", "10:00", "59:59"]) expect(isCountdownText(countdownNotice(time)), time).toBe(true);
    for (const time of ["100:00", "1:5", ":53", "1-53", "1:53 ", "١:٥٣", "1:5a", ""]) expect(isCountdownText(countdownNotice(time)), time).toBe(false);
    expect(isCountdownText(countdownNotice("1:53").replace("⚠", "⚠️"))).toBe(false);
    expect(isCountdownText(countdownNotice("1:53").replace("session", "session."))).toBe(false);
    expect(isCountdownText(countdownNotice("1:53").replace("Claude Code", "Claude  Code"))).toBe(false);
    expect(isCountdownText(` ${countdownNotice("1:53")}`)).toBe(false);
  });

  it("a fingerprint whose counted rows are not the notice is another question, even against itself", () => {
    const a = must(countdownScreen("A")).fingerprint;
    const forged = (countdown: number): PromptFingerprint => ({ ...a, words: { ...a.words!, countdown } });
    // Three rows: the notice's two and the note's last row.
    expect(fingerprintDifference(forged(3), a)).toBe("body");
    expect(fingerprintDifference(forged(3), forged(3))).toBe("body");
    expect(fingerprintDifference(forged(1), forged(1))).toBe("body");
    expect(fingerprintDifference(forged(0), forged(0))).toBe("body");
    expect(fingerprintDifference(forged(400), forged(400))).toBe("body");
    expect(rowsWithoutCountdown(a.body, 2)).toEqual(a.body.slice(0, a.body.indexOf(" ⚠ Claude Code will automatically block this request in")));
    expect(countdownLetters([" ⚠ Claude Code will automatically block this request in", " 1:53, to avoid holding up an unattended session"])).toBe(true);
    expect(countdownLetters([" ⚠ Claude Code will automatically block this request in", " 1:53, to avoid holding up an unattended session", " x"])).toBe(false);
  });

  it("a count over the reader's row limit for the notice (8) is refused before any row is joined, even where its rows hold the notice", () => {
    const words = countdownNotice("1:53").split(" ");
    // The notice cut into `count` rows, one cell in, as many words on each as it takes.
    const cut = (count: number): string[] => Array.from({ length: count }, (_, row) => ` ${words.slice(Math.floor((row * words.length) / count), Math.floor(((row + 1) * words.length) / count)).join(" ")}`);
    expect(rowsWithoutCountdown(["above", ...cut(8)], 8)).toEqual(["above"]);
    expect(rowsWithoutCountdown(["above", ...cut(9)], 9)).toBeNull();
    const nine = cut(9);
    expect(countdownLetters(nine)).toBe(true);
    // Refused without reading the rows: a row that throws when joined is never touched.
    const untouchable = new Proxy(nine, { get: (target, key) => (key === "slice" || key === "join" ? () => { throw new Error("joined"); } : Reflect.get(target, key)) });
    expect(rowsWithoutCountdown(untouchable, 9)).toBeNull();
    expect(rowsWithoutCountdown(untouchable, 200)).toBeNull();
    const a = must(countdownScreen("A")).fingerprint;
    const notice = a.body.slice(a.body.indexOf(" ⚠ Claude Code will automatically block this request in"));
    const forged: PromptFingerprint = { ...a, body: [...a.body.slice(0, a.body.length - notice.length), ...cut(9)], words: { ...a.words!, countdown: 9 } };
    expect(fingerprintDifference(forged, forged)).toBe("body");
    for (const count of [0, -1, 1.5]) expect(rowsWithoutCountdown(a.body, count), String(count)).toBeNull();
  });

  it("rows that would join two ways at the frame are no notice (the end of a row that fills it exactly, the edge not known)", () => {
    const frame = { style: "ink" as const, low: 50, high: 60 };
    const section = { rows: [" ⚠ Claude Code will automatically block this request", " in 1:53, to avoid holding up an unattended session"], next: 1, lines: false };
    expect(isCountdownSection(section, () => frame)).toBe(true);
    // The same rows with the first one's last word cut: "request" or "requ" + "est", the edge anywhere from 50 to 60.
    const cut = { rows: [" ⚠ Claude Code will automatically block this requ", " est in 1:53, to avoid holding up an unattended session"], next: 1, lines: false };
    expect(isCountdownSection(cut, () => frame)).toBe(false);
  });
});

describe("the cost of the notice's check", () => {
  const time = (run: () => unknown): number => {
    run();
    const start = performance.now();
    for (let round = 0; round < 5; round += 1) run();
    return (performance.now() - start) / 5;
  };

  it("a long row that starts like the notice: well under 5 ms; 200 long rows counted as one: refused; a comparison with the notice costs about what it costs without it", () => {
    const frame = { style: "ink" as const, low: 100_000, high: 100_010 };
    const long = ` ⚠ Claude Code will automatically block this request in ${"1:".repeat(50_000)}, to avoid holding up an unattended session`;
    expect(isCountdownSection({ rows: [long], next: 1, lines: false }, () => frame)).toBe(false);
    expect(time(() => isCountdownSection({ rows: [long], next: 1, lines: false }, () => frame))).toBeLessThan(5);
    const rows = Array.from({ length: 200 }, () => "⚠ a b ".repeat(80));
    expect(rowsWithoutCountdown(rows, 200)).toBeNull();
    const a = must(countdownScreen("A")).fingerprint;
    // The comparison with 200 rows of 480 characters above the notice (each compared as before; the notice's two rows checked).
    const above = Array.from({ length: 200 }, (_, index) => `${String(index).padStart(3, "0")}${"a b ".repeat(120)}`);
    const padded: PromptFingerprint = { ...a, body: [...above, ...a.body] };
    expect(sameFingerprint(padded, padded)).toBe(true);
    // The same comparison without the notice (its rows and its count gone): what the check adds is the notice's rows.
    const { countdown, ...words } = a.words!;
    const plain: PromptFingerprint = { ...padded, body: rowsWithoutCountdown(padded.body, countdown)!, words };
    expect(sameFingerprint(plain, plain)).toBe(true);
    // The fastest of nine runs of each, taken in turn (a pause of the machine's lands in one run, not in the fastest).
    let without = Number.POSITIVE_INFINITY;
    let withNotice = Number.POSITIVE_INFINITY;
    for (let round = 0; round < 9; round += 1) {
      let start = performance.now();
      sameFingerprint(plain, plain);
      without = Math.min(without, performance.now() - start);
      start = performance.now();
      sameFingerprint(padded, padded);
      withNotice = Math.min(withNotice, performance.now() - start);
    }
    expect(withNotice).toBeLessThan(without * 1.5 + 1);
  });
});
