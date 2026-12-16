import { describe, expect, it } from "vitest";
import { agyBoxDraft, agyBoxEmpty, agyInputClear, readAgyStatusRow } from "../src/shared/agy-input";
import { answerPrompt } from "../src/shared/prompt/answerer";
import { agyAsk, agySurvey, agyTrace, agyTrust, matchPrompt } from "../src/shared/prompt/matcher";
import { agyScreenUnreadText, promptRefusal, sendBound, type SendSite } from "../src/main/herdr/send";
import { APIError } from "../src/main/herdr/wire";

const rule = (width: number): string => "─".repeat(width);
const row = (left: string, right: string, width: number): string =>
  left + " ".repeat(Math.max(2, width - left.length - Array.from(right).length)) + right;

describe("Fix 5: Antigravity CLI 1.5.25+ questions, narrow idle panes, and send settle retry", () => {
  it("Card 551: parses permission, trust, and survey questions with 5-part background-task mode footers", () => {
    const mode5 = "auto · Gemini 4 Neon · high · 2 task(s) · /tasks";
    const width = 100;

    // Permission command question with 5-part mode footer on `esc to cancel` row.
    const cmdScreen = [
      "Command",
      rule(width),
      "Requesting permission for:",
      "  git status",
      "",
      "Run this command?",
      "> 1. Yes, run command",
      "  2. Yes, and always allow in this conversation for commands that start with 'git'",
      "  3. Yes, and always allow for commands that start with 'git' (Persist to settings.json)",
      "  4. No, cancel",
      "",
      "  ↑/↓ Navigate · tab Amend · ctrl+g Edit/Expand command",
      row("esc to cancel", mode5, width),
    ].join("\n");
    const cmdMatch = agyAsk(cmdScreen, "p1");
    expect(cmdMatch).not.toBeNull();
    expect(cmdMatch!.kind).toBe("agyAsk");
    expect(cmdMatch!.question).toBe("Run this command?");
    expect(cmdMatch!.options.map((o) => o.key)).toEqual(["1", "2", "3", "4"]);

    // Folder trust question with 5-part mode footer (including background task count and /tasks).
    const trustScreen = [
      "Accessing workspace:",
      "",
      "/Volumes/Data/Code/project",
      "",
      "Do you trust the contents of this project?",
      "",
      "Antigravity CLI requires permission to read, edit, and execute files here.",
      "",
      "> Yes, I trust this folder",
      "  No, exit",
      "",
      "  ↑/↓ Navigate · enter Confirm",
      row("", "auto · Gemini 4 Neon · high · 1 background task · /tasks", width),
    ].join("\n");
    const trustMatch = agyTrust(trustScreen, "p1");
    expect(trustMatch).not.toBeNull();
    expect(trustMatch!.kind).toBe("agyTrust");
    expect(trustMatch!.options.map((o) => o.label)).toEqual(["Yes, I trust this folder", "No, exit"]);

    // Periodic feedback survey with 5-part mode footer.
    const surveyScreen = [
      "How's the CLI experience so far? Help us improve:",
      "[1] Good  [2] Fine  [3] Bad  [0] Skip",
      "",
      row("? for shortcuts", mode5, width),
    ].join("\n");
    const surveyMatch = agySurvey(surveyScreen, "p1");
    expect(surveyMatch).not.toBeNull();
    expect(surveyMatch!.kind).toBe("agySurvey");
    expect(surveyMatch!.options.map((o) => o.key)).toEqual(["1", "2", "3", "0"]);
  });

  it("matches interactive in-chat choice questions (bulleted and numbered with standalone mode row)", () => {
    const width = 80;
    const bulletedQuestion = [
      "Clarification",
      rule(width),
      "Which target should we update first?",
      "",
      "> ○ Mac desktop app",
      "  ○ iOS companion app",
      "  ○ Both platforms together",
      "",
      "  ↑/↓ Navigate · enter Confirm",
      row("", "auto · Gemini 4 Neon · high · 1 task · /tasks", width),
    ].join("\n");

    const reading = matchPrompt(bulletedQuestion, "p1", "agy");
    expect(reading.type).toBe("matched");
    const matched = reading.type === "matched" ? reading.match : null;
    expect(matched).not.toBeNull();
    expect(matched!.kind).toBe("agyAsk");
    expect(matched!.question).toBe("Which target should we update first?");
    expect(matched!.options.map((o) => o.label)).toEqual([
      "Mac desktop app",
      "iOS companion app",
      "Both platforms together",
    ]);
    // Bulleted cursor-selected choices use Enter / arrows + Enter.
    expect(matched!.options[0]!.keys).toEqual(["Enter"]);
    expect(matched!.options[1]!.keys).toEqual(["Down", "Enter"]);
    expect(matched!.options[2]!.keys).toEqual(["Down", "Down", "Enter"]);
    expect(agyTrace(bulletedQuestion)).toBe(true);
  });

  it("accepts narrow 55-col idle panes with wrapped multi-line background-task strips and truncated footers", () => {
    const width = 55;
    const narrowIdle = [
      "Done with the check.",
      rule(width),
      ">",
      rule(width),
      "  ⠋ Build iOS target (ExampleProjectTests)",
      "    running xcodebuild on simulator (12s)",
      "  ✓ Lint desktop TypeScript",
      "    0 warnings, 0 errors",
      rule(width),
      "? for… auto · Gemini 4 Neon · high · 2 task(s) · /tas…",
    ].join("\n");

    expect(agyInputClear(narrowIdle)).toBe(true);
    expect(agyBoxEmpty(narrowIdle)).toBe(true);
    expect(agyBoxDraft(narrowIdle)).toBe("");
    expect(readAgyStatusRow(narrowIdle)).toEqual({
      mode: "auto",
      model: "Gemini 4 Neon",
      level: "high",
    });

    // Narrow pane where `? for shortcuts` is omitted completely on the mode row, with a task strip header.
    const narrowOmittedLeft = [
      rule(width),
      ">",
      rule(width),
      "  Background tasks",
      "    spinner detail wrapped onto second line",
      rule(width),
      "  auto · Gemini 4 Neon · high · 42% · 1 running",
    ].join("\n");
    expect(agyInputClear(narrowOmittedLeft)).toBe(true);
  });

  it("idle-pane send retries once after a short settle pause and refuses with unreadable screen (never false question) when still non-box", async () => {
    const width = 80;
    const idleBox = [
      rule(width),
      ">",
      rule(width),
      row("? for shortcuts", "auto · Gemini 4 Neon · high", width),
    ].join("\n");
    const transientRedraw = "Updating terminal buffer...\n\n";

    // Case 1: first read catches a transient non-box redraw, settle re-read sees the idle box -> sends cleanly.
    const prompts: string[] = [];
    let reads = 0;
    let pauses = 0;
    const makeSite = (screens: readonly string[]): SendSite => ({
      writer: {
        prompt: async (_p, text) => void prompts.push(text),
        sendInput: async () => undefined,
        sendText: async () => undefined,
        agentKeys: async () => undefined,
      },
      fresh: async () => true,
      pane: () => ({ paneID: "p1", terminalID: "t1", agent: "agy", agentStatus: "idle" }) as never,
      agent: () => ({ paneID: "p1", terminalID: "t1", agent: "agy", agentStatus: "idle", agentSession: { source: "herdr:agy", kind: "id", value: "s1" } }) as never,
      run: () => ({ connection: 1, arrival: 1 }),
      agyScreen: async () => {
        const idx = Math.min(reads, screens.length - 1);
        reads += 1;
        return screens[idx]!;
      },
      agyPause: async () => {
        pauses += 1;
      },
    });
    const binding = { terminalID: "t1", isAgent: true, kind: "agy", session: "s1", run: { connection: 1, arrival: 1 } };

    await sendBound(makeSite([transientRedraw, idleBox]), "p1", "hello after settle", binding);
    expect(reads).toBe(2);
    expect(pauses).toBe(1);
    expect(prompts).toEqual(["hello after settle"]);

    // Case 2: persistent non-question screen -> refuses with agyScreenUnreadText, NOT agent_blocked.
    reads = 0;
    pauses = 0;
    prompts.length = 0;
    await expect(sendBound(makeSite([transientRedraw, transientRedraw]), "p1", "should not lie", binding)).rejects.toThrow(agyScreenUnreadText);
    expect(reads).toBe(2);
    expect(pauses).toBe(1);
    expect(prompts).toEqual([]);

    // Case 3: partial question trace (e.g. navigate footer without full frame) -> refuses with asking refusal without extra settle wait.
    const partialTrace = "  ↑/↓ Navigate · enter Confirm\n";
    reads = 0;
    pauses = 0;
    await expect(sendBound(makeSite([partialTrace]), "p1", "blocked by trace", binding)).rejects.toThrow(
      promptRefusal(new APIError("agent_blocked", "agent is blocked")),
    );
    expect(reads).toBe(1);
    expect(pauses).toBe(0);
  });

  it("joins wrapped choices, checks the highlight before Enter and allows a blank row before numbered choices", async () => {
    const width = 80;
    const makeWrappedBulleted = (selected: 0 | 1 | 2): string =>
      [
        "Clarification",
        rule(width),
        "Which approach should we take?",
        "",
        `${selected === 0 ? ">" : " "} ○ Implement a fix`,
        "  with tests",
        `${selected === 1 ? ">" : " "} ○ Do nothing`,
        `${selected === 2 ? ">" : " "} ○ Something else`,
        "",
        "  ↑/↓ Navigate · enter Confirm",
        row("", "auto · Gemini 4 Neon · high", width),
      ].join("\n");

    const screen0 = makeWrappedBulleted(0);
    const matched = agyAsk(screen0, "p1");
    expect(matched).not.toBeNull();
    // Must be 3 options (not 4), with wrapped line joined onto option 1!
    expect(matched!.options.map((o) => o.label)).toEqual([
      "Implement a fix with tests",
      "Do nothing",
      "Something else",
    ]);
    expect(matched!.options[0]!.keys).toEqual(["Enter"]);
    expect(matched!.options[1]!.keys).toEqual(["Down", "Enter"]);
    expect(matched!.options[2]!.keys).toEqual(["Down", "Down", "Enter"]);

    // Verified cursor movement before Return: clicking "Do nothing" sends ["Down"], re-reads to verify
    // "Do nothing" is now marked `>`, then sends ["Enter"].
    const sentOk: string[][] = [];
    let readStep = 0;
    const okOutcome = await answerPrompt(
      {
        read: async () => {
          readStep += 1;
          return readStep === 1 ? screen0 : makeWrappedBulleted(1);
        },
        sendKeys: async (keys) => void sentOk.push([...keys]),
        sleep: async () => undefined,
      },
      matched!.options[1]!,
      matched!,
    );
    expect(okOutcome).toEqual({ type: "sent" });
    expect(sentOk).toEqual([["Down"], ["Enter"]]);

    // If cursor lands on the wrong option ("Something else") instead of "Do nothing", NEVER send Enter!
    const sentWrong: string[][] = [];
    let wrongStep = 0;
    const wrongOutcome = await answerPrompt(
      {
        read: async () => {
          wrongStep += 1;
          return wrongStep === 1 ? screen0 : makeWrappedBulleted(2);
        },
        sendKeys: async (keys) => void sentWrong.push([...keys]),
        sleep: async () => undefined,
      },
      matched!.options[1]!,
      matched!,
    );
    expect(wrongOutcome.type).toBe("unsettled");
    expect(sentWrong).toEqual([["Down"]]);

    // Ambiguous mixed layout (unbulleted `> ` mixed with bulleted `  ○ `) falls back to unmatched.
    const mixedAmbiguous = [
      "Clarification",
      rule(width),
      "Which approach should we take?",
      "",
      "> Implement a fix",
      "  ○ Do nothing",
      "",
      "  ↑/↓ Navigate · enter Confirm",
      row("", "auto · Gemini 4 Neon · high", width),
    ].join("\n");
    expect(agyAsk(mixedAmbiguous, "p1")).toBeNull();

    // Standalone numbered clarification with a blank separator line before `1.` parses cleanly with digit keys.
    const standaloneNumberedWithBlank = [
      "Clarification",
      rule(width),
      "Which target should we deploy first?",
      "",
      "> 1. Staging",
      "  2. Production",
      "",
      "  ↑/↓ Navigate · enter Confirm",
      row("", "auto · Gemini 4 Neon · high", width),
    ].join("\n");
    const numbered = agyAsk(standaloneNumberedWithBlank, "p1");
    expect(numbered).not.toBeNull();
    expect(numbered!.question).toBe("Which target should we deploy first?");
    expect(numbered!.options.map((o) => [o.key, o.label, o.keys])).toEqual([
      ["1", "Staging", ["1"]],
      ["2", "Production", ["2"]],
    ]);
  });
});
