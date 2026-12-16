// Antigravity CLI (agy) post-Escape message restoration:
// After Escape stops a running agy turn, Adari inspects agy's idle input box (or recovers the cancelled
// pending/unanswered user message when agy stops back to an empty idle box without an assistant reply)
// and puts the cancelled text back into the composer without clobbering user typing or duplicating messages.

import { describe, expect, it } from "vitest";

import { afterAgyStop, SentTexts, afterAgyStopOnce, PaneTurns, type ClaudeBoxSite } from "../src/main/herdr/claude-box";
import { boxRunOf, sendBound, type SendSite } from "../src/main/herdr/send";
import { APIError } from "../src/main/herdr/wire";
import { takeBackAfterStop } from "../src/renderer/chat/esc-back";
import { agyBoxStillHasText, isAgyOwn, readAgyScreenFacts } from "../src/shared/agy-input";
import { PendingMessages } from "../src/shared/chat/pending";
import { checkHerdrKeys } from "./support/herdr-keys";

const rule = "─".repeat(72);

function agyIdle(draft = ""): string {
  const mode = draft === ""
    ? "? for shortcuts             auto · Gemini 4 Neon · high"
    : "                            auto · Gemini 4 Neon · high";
  const body = draft === ""
    ? [">"]
    : draft.split("\n").map((line, idx) => (idx === 0 ? `> ${line}` : `  ${line}`));
  return [rule, ...body, rule, mode].join("\n");
}

function agyWorking(): string {
  return [
    "  Generating...",
    rule,
    ">",
    rule,
    "esc to cancel               auto · Gemini 4 Neon · high",
  ].join("\n");
}

function boxSite(screens: readonly string[]): ClaudeBoxSite & { log: unknown[][] } {
  const log: unknown[][] = [];
  let index = 0;
  return {
    log,
    read: async () => {
      log.push(["read"]);
      const screen = screens[Math.min(index, screens.length - 1)]!;
      index += 1;
      return screen;
    },
    keys: async (keys) => {
      checkHerdrKeys(keys);
      log.push(["keys", [...keys]]);
    },
    wait: async () => undefined,
  };
}

function drafts(initial = "") {
  const texts = new Map<string, string>();
  const landings: [string, number][] = [];
  return {
    landings,
    get: (key: string) => ({ text: texts.get(key) ?? initial }),
    edit: (key: string, text: string) => void texts.set(key, text),
  };
}

const key = "host/w1:p1";

describe("Antigravity CLI (agy) post-Escape restore", () => {
  it("reads agy working and idle box screen facts cleanly", () => {
    expect(readAgyScreenFacts(agyWorking())).toEqual({ draft: null, working: true, rows: 0 });
    expect(readAgyScreenFacts(agyIdle())).toEqual({ draft: "", working: false, rows: 1 });
    expect(readAgyScreenFacts(agyIdle("check the logs"))).toEqual({ draft: "check the logs", working: false, rows: 1 });
  });

  it("restores a cancelled message found in agy's idle box and clears agy's box", async () => {
    const sent = "refactor the retry loop";
    const site = boxSite([agyWorking(), agyIdle(sent), agyIdle()]);
    const seen: boolean[] = [];
    const found = await afterAgyStop(site, sent, (working) => seen.push(working), undefined, [sent]);
    expect(found).toEqual({ cancelled: sent, cleared: true });
    expect(seen).toEqual([true, false]);
    expect(site.log).toEqual([["read"], ["read"], ["keys", ["ctrl+u", "Backspace"]], ["read"]]);
  });

  it("recovers a cancelled pending/unanswered message when agy stops back to an empty idle box", async () => {
    const sent = "summarize the diff";
    const site = boxSite([agyWorking(), agyIdle(), agyIdle()]);
    const found = await afterAgyStop(site, sent, undefined, undefined, [sent]);
    expect(found).toEqual({ cancelled: sent, cleared: true });
    // No clear keys needed because agy's box is already empty.
    expect(site.log.every((entry) => entry[0] === "read")).toBe(true);
  });

  it("does not restore an already-answered message (not in unsettled) when agy's box is empty", async () => {
    const sent = "already answered prompt";
    const site = boxSite([agyIdle(), agyIdle()]);
    const found = await afterAgyStop(site, sent, undefined, undefined, []);
    expect(found).toEqual({ cancelled: null, cleared: false });
  });

  it("never touches unrelated text typed in Terminal and never restores while still working", async () => {
    const sent = "my adari message";
    const other = boxSite([agyIdle("typed in terminal")]);
    expect(await afterAgyStop(other, sent, undefined, undefined, [sent])).toEqual({ cancelled: null, cleared: false });
    expect(other.log.every((entry) => entry[0] === "read")).toBe(true);

    const stillWorking = boxSite([agyWorking()]);
    expect(await afterAgyStop(stillWorking, sent, undefined, undefined, [sent])).toEqual({ cancelled: null, cleared: false });
  });

  it("puts restored agy text into Adari's composer without clobbering user-typed draft and avoids duplicates", async () => {
    const pending = new PendingMessages();
    const sent = "run the full suite";
    pending.add(key, sent, 0);
    const box = drafts("my new follow-up");
    const notes: string[] = [];

    const writer = {};
    const sentStore = new SentTexts();
    const run = { terminalID: "t1", session: "s1", arrival: 1, epoch: "1" };
    sentStore.record(writer, "w1:p1", sent, run);
    const turns = new PaneTurns();

    const first = await afterAgyStopOnce(
      writer,
      "w1:p1",
      boxSite([agyIdle(), agyIdle()]),
      sentStore,
      turns,
      undefined,
      run,
      undefined,
      pending.afterEscTexts(key),
    );
    expect(first).toEqual({ cancelled: sent, cleared: true });

    const took = takeBackAfterStop(
      {
        drafts: box,
        pending,
        landing: (at, pos) => box.landings.push([at, pos]),
        note: (_at, text) => notes.push(text),
      },
      key,
      first,
      agyBoxStillHasText,
    );
    expect(took).toBe(true);
    expect(box.get(key).text).toBe(`${sent}\nmy new follow-up`);
    expect(pending.forPane(key)).toEqual([]);
    expect(notes).toEqual([]);

    // A second Esc must not duplicate the message in the composer or re-claim it.
    const second = await afterAgyStopOnce(
      writer,
      "w1:p1",
      boxSite([agyIdle(), agyIdle()]),
      sentStore,
      turns,
      undefined,
      run,
      undefined,
      pending.afterEscTexts(key),
    );
    expect(second).toEqual({ cancelled: null, cleared: false });
    expect(
      takeBackAfterStop(
        {
          drafts: box,
          pending,
          landing: (at, pos) => box.landings.push([at, pos]),
          note: (_at, text) => notes.push(text),
        },
        key,
        first,
        agyBoxStillHasText,
      ),
    ).toBe(false);
    expect(box.get(key).text).toBe(`${sent}\nmy new follow-up`);
  });

  it("reports Antigravity CLI note when agy's input box could not be proved empty", () => {
    const pending = new PendingMessages();
    const sent = "stuck draft";
    pending.add(key, sent, 0);
    const box = drafts("");
    const notes: string[] = [];
    const took = takeBackAfterStop(
      {
        drafts: box,
        pending,
        landing: (at, pos) => box.landings.push([at, pos]),
        note: (_at, text) => notes.push(text),
      },
      key,
      { cancelled: sent, cleared: false },
      agyBoxStillHasText,
    );
    expect(took).toBe(true);
    expect(box.get(key).text).toBe(sent);
    expect(notes).toEqual([agyBoxStillHasText]);
  });

  it("records successful Antigravity prompts and fallback pastes in SentTexts, excluding slash commands", async () => {
    const paneID = "w1:p1";
    const binding = { terminalID: "t1", isAgent: true, kind: "agy", session: "s1", run: { connection: 1, arrival: 7 } };
    const makeHarness = (promptImpl: (text: string) => Promise<void>, screens: readonly string[]) => {
      const sentStore = new SentTexts();
      const turns = new PaneTurns();
      let screenIdx = 0;
      const writer = {
        prompt: async (_p: string, text: string) => promptImpl(text),
        sendInput: async () => undefined,
        sendText: async () => undefined,
        agentKeys: async () => undefined,
      };
      const site: SendSite = {
        writer,
        fresh: async () => true,
        pane: () => ({ paneID, terminalID: "t1", agent: "agy", agentStatus: "idle" }) as never,
        agent: () =>
          ({
            paneID,
            terminalID: "t1",
            agent: "agy",
            agentStatus: "idle",
            turnEpoch: 3,
            agentSession: { source: "herdr:agy", kind: "id", value: "s1" },
          }) as never,
        run: () => ({ connection: 1, arrival: 7 }),
        agyScreen: async () => {
          const text = screens[Math.min(screenIdx, screens.length - 1)]!;
          screenIdx += 1;
          return text;
        },
        agyPause: async () => undefined,
        box: {
          site: boxSite([agyIdle()]),
          own: (run) => sentStore.recent(writer, paneID, run),
          sent: (sent, run, shell) => sentStore.record(writer, paneID, sent, run, shell === true),
          machine: () => true,
        },
      };
      return { sentStore, turns, writer, site };
    };

    // Route A: ordinary prompt success -> recorded once with real boxRunOf(site) -> afterAgyStopOnce recovers without manual seeding.
    const promptH = makeHarness(async () => undefined, [agyIdle()]);
    await sendBound(promptH.site, paneID, "ordinary neon prompt", binding);
    const runA = boxRunOf(promptH.site);
    expect(promptH.sentStore.recent(promptH.writer, paneID, runA)).toEqual(["ordinary neon prompt"]);
    const recoveredA = await afterAgyStopOnce(
      promptH.writer,
      paneID,
      boxSite([agyWorking(), agyIdle(), agyIdle()]),
      promptH.sentStore,
      promptH.turns,
      undefined,
      runA,
      undefined,
      ["ordinary neon prompt"],
    );
    expect(recoveredA).toEqual({ cancelled: "ordinary neon prompt", cleared: true });

    // Route B: stale agent_blocked -> paste + Return fallback -> records original text once after Return -> afterAgyStopOnce recovers.
    const fallbackH = makeHarness(
      async () => {
        throw new APIError("agent_blocked", "stale");
      },
      [agyIdle(), agyIdle(), agyIdle("stale block prompt")],
    );
    await sendBound(fallbackH.site, paneID, "stale block prompt", binding);
    const runB = boxRunOf(fallbackH.site);
    expect(fallbackH.sentStore.recent(fallbackH.writer, paneID, runB)).toEqual(["stale block prompt"]);
    const recoveredB = await afterAgyStopOnce(
      fallbackH.writer,
      paneID,
      boxSite([agyWorking(), agyIdle(), agyIdle()]),
      fallbackH.sentStore,
      fallbackH.turns,
      undefined,
      runB,
      undefined,
      ["stale block prompt"],
    );
    expect(recoveredB).toEqual({ cancelled: "stale block prompt", cleared: true });

    // Failed send must NOT record.
    const failedH = makeHarness(
      async () => {
        throw new APIError("agent_not_ready", "not ready");
      },
      [agyIdle()],
    );
    await expect(sendBound(failedH.site, paneID, "never recorded", binding)).rejects.toThrow();
    expect(failedH.sentStore.recent(failedH.writer, paneID, boxRunOf(failedH.site))).toEqual([]);

    // Slash command must NOT record.
    const slashH = makeHarness(async () => undefined, [agyIdle()]);
    await sendBound(slashH.site, paneID, "/context", binding);
    expect(slashH.sentStore.recent(slashH.writer, paneID, boxRunOf(slashH.site))).toEqual([]);
  });

  it("leaves answered prompts and unrelated terminal drafts alone", async () => {
    // Word-boundary check: soft-wrap matches, concatenated words do not.
    expect(isAgyOwn("run\ntests", "run tests")).toBe(true);
    expect(isAgyOwn("runtests", "run tests")).toBe(false);

    // (a) Pending "run tests" gets answered during the async Escape poll -> composer and timeline stay untouched.
    let stillPending = true;
    let reads = 0;
    const keysA: string[][] = [];
    const dynamicSite: ClaudeBoxSite = {
      read: async () => {
        reads += 1;
        if (reads === 1) return agyWorking();
        if (reads === 2) {
          // Assistant reply arrived while polling!
          stillPending = false;
          return agyIdle();
        }
        return agyIdle();
      },
      keys: async (keys) => void keysA.push([...keys]),
      wait: async () => undefined,
    };
    const foundAnswered = await afterAgyStop(
      dynamicSite,
      "run tests",
      undefined,
      undefined,
      ["run tests"],
      (text) => stillPending && text === "run tests",
    );
    expect(foundAnswered).toEqual({ cancelled: null, cleared: false });
    expect(keysA).toEqual([]);

    // Renderer-side guard: even if main returned cancelled, takeBackAfterStop rechecks stillEligible before mutating composer or pending.
    const pending = new PendingMessages();
    const box = drafts("keep my draft");
    const took = takeBackAfterStop(
      {
        drafts: box,
        pending,
        landing: (at, pos) => box.landings.push([at, pos]),
        note: () => undefined,
      },
      key,
      { cancelled: "run tests", cleared: true },
      agyBoxStillHasText,
      (text) => pending.afterEscTexts(key).includes(text),
    );
    expect(took).toBe(false);
    expect(box.get(key).text).toBe("keep my draft");
    expect(pending.takenBackFor(key).size).toBe(0);

    // (b) Empty eligible list + unrelated "runtests" in terminal box -> zero Ctrl+U/Backspace writes and zero restore.
    const siteB = boxSite([agyIdle("runtests")]);
    const foundEmptyEligible = await afterAgyStop(
      siteB,
      "run tests",
      undefined,
      undefined,
      [],
    );
    expect(foundEmptyEligible).toEqual({ cancelled: null, cleared: false });
    expect(siteB.log.filter((entry) => entry[0] === "keys")).toEqual([]);

    // Even if "run tests" IS eligible, unrelated "runtests" in terminal box must never be cleared or restored.
    const siteC = boxSite([agyIdle("runtests")]);
    const foundMismatchWords = await afterAgyStop(
      siteC,
      "run tests",
      undefined,
      undefined,
      ["run tests"],
    );
    expect(foundMismatchWords).toEqual({ cancelled: null, cleared: false });
    expect(siteC.log.filter((entry) => entry[0] === "keys")).toEqual([]);
  });
});
