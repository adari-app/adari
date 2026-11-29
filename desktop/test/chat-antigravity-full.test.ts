// Antigravity CLI keeps two transcripts per conversation, side by side in its log folder: `transcript.jsonl`, where
// every string over about 4 KB is cut to its first and last 2,048 characters around a `<truncated N bytes>` line
// (the line gains a `truncated_fields` key), and `transcript_full.jsonl`, the same lines whole. Chat follows the full
// one when it is there, else the short one, chosen once where the file is located. The fixture pair
// (desktop/fixtures/chat/antigravity-cut-table/, invented content, shared with HerdrKit's AntigravityFullTranscriptTests)
// holds a reply with a six-row table of about 8 KB, cut in the short file and whole in the full one.

import { execFileSync } from "node:child_process";
import { mkdirSync, mkdtempSync, readFileSync, realpathSync, utimesSync, writeFileSync } from "node:fs";
import os from "node:os";
import path from "node:path";

import { describe, expect, it } from "vitest";

import { cachedChat } from "../src/main/launch-cache";
import { ChatService, type ChatHosts, type ChatOwner } from "../src/main/chat/service";
import type { HerdrHostBackend } from "../src/main/herdr/backend";
import { AgentSettingsReader } from "../src/shared/agent-settings";
import { antigravityConversationID, antigravityTranscriptNames } from "../src/shared/chat/agents/gemini-family";
import { ChatTimelineBuilder } from "../src/shared/chat/builder";
import { ChatFeed } from "../src/shared/chat/feed";
import { maxLineBytes, pollWindow } from "../src/shared/chat/follower";
import { locateCommand, makeSessionRef, parseLocateOutput } from "../src/shared/chat/locator";
import { parseMarkdown } from "../src/shared/chat/markdown";
import type { ChatItem, ChatTimeline } from "../src/shared/chat/model";
import { TranscriptParser } from "../src/shared/chat/parser";
import type { ChatUpdateEvent } from "../src/shared/ipc-contract";
import { eventually, FakeTranscriptReader } from "./support/chat-lines";
import { readRepoFile } from "./support/swift-fixtures";

const conversation = "7e1f0a2b-3c4d-4e5f-8a9b-0c1d2e3f4a5b";
const other = "9a8b7c6d-5e4f-4a3b-8c2d-1e0f9a8b7c6d";
const logsOf = (home: string, id = conversation): string => `${home}/.gemini/antigravity-cli/brain/${id}/.system_generated/logs`;
const shortPath = `${logsOf("/Users/fixture")}/transcript.jsonl`;
const fullPath = `${logsOf("/Users/fixture")}/transcript_full.jsonl`;
const ref = makeSessionRef("antigravity", { kind: "id", id: conversation })!;
const proj = "/Users/fixture/proj";

const pairFile = (name: string): string => readRepoFile(`desktop/fixtures/chat/antigravity-cut-table/${name}`);
const shortText = pairFile("transcript.jsonl");
const fullText = pairFile("transcript_full.jsonl");
const linesOf = (text: string): string[] => text.split("\n").filter((line) => line.length > 0);
const stepOf = (line: string): number => (JSON.parse(line) as { step_index: number }).step_index;
/** The table reply's step (3) as each file holds it. */
const tableIn = (text: string): string => (JSON.parse(linesOf(text)[3]!) as { content: string }).content;

const rows = (timeline: ChatTimeline): ChatItem[] => timeline.turns.flatMap((turn) => turn.items);
const ids = (timeline: ChatTimeline): string[] => rows(timeline).map((item) => item.value.id);
const replies = (timeline: ChatTimeline): string[] => rows(timeline).flatMap((item) => (item.type === "agentText" ? [item.value.markdown] : []));

function timeline(text: string): ChatTimeline {
  const parser = new TranscriptParser("antigravity");
  const builder = new ChatTimelineBuilder();
  let offset = 0;
  for (const line of linesOf(text)) {
    builder.apply(parser.parse(line, offset).events, offset);
    offset += Buffer.byteLength(line) + 1;
  }
  return builder.timeline;
}

/** The tables a reply's markdown holds, as Chat renders it. */
const tables = (markdown: string) => parseMarkdown(markdown).flatMap((block) => (block.type === "table" ? [block] : []));

describe("antigravity: the fixture pair", () => {
  it("the two files hold the same steps in the same order; only the short one carries cut text", () => {
    const short = linesOf(shortText);
    const full = linesOf(fullText);
    expect(short.length).toBe(full.length);
    expect(short.map(stepOf)).toEqual(full.map(stepOf));
    expect(full.some((line) => line.includes("<truncated "))).toBe(false);
    expect(full.some((line) => line.includes("truncated_fields"))).toBe(false);
    expect(short.filter((line) => line.includes("truncated_fields")).length).toBe(3);
    expect(Buffer.byteLength(tableIn(fullText))).toBeGreaterThan(7_500);
    expect(Buffer.byteLength(tableIn(fullText))).toBeLessThan(9_000);
  });
});

describe("antigravity: which of the two files is followed", () => {
  const scratch = realpathSync(process.env["HERDR_TEST_SCRATCH"] || os.tmpdir());
  const put = (file: string, modified = 1_000): void => {
    mkdirSync(path.dirname(file), { recursive: true });
    writeFileSync(file, "{}\n");
    utimesSync(file, modified, modified);
  };
  const putEmpty = (file: string): void => {
    mkdirSync(path.dirname(file), { recursive: true });
    writeFileSync(file, "");
  };
  /** The command run through both shells, as the transport hands it over, each output parsed as the locator does. */
  const located = (home: string, session = ref): (string | null)[] =>
    ["/bin/sh", "/bin/zsh"].map((shell) =>
      parseLocateOutput(execFileSync(shell, ["-c", locateCommand(session)!], { env: { ...process.env, HOME: home }, encoding: "utf8", timeout: 10_000 }), session),
    );

  it("the full transcript when both are there, the short one when only it is, nothing when neither is", () => {
    const home = mkdtempSync(path.join(scratch, "hc-agy-two-files-"));
    const short = `${logsOf(home)}/transcript.jsonl`;
    const full = `${logsOf(home)}/transcript_full.jsonl`;
    expect(located(home)).toEqual([null, null]);
    put(short);
    expect(located(home)).toEqual([short, short]);
    // Written together, with one time: the full one is taken for its name, not for being newer.
    put(full);
    expect(located(home)).toEqual([full, full]);
    // Even when the short one is newer.
    put(short, 5_000);
    expect(located(home)).toEqual([full, full]);
    // Another conversation's full transcript is never this one's.
    put(`${logsOf(home, other)}/transcript_full.jsonl`);
    expect(located(home, makeSessionRef("antigravity", { kind: "id", id: other })!)).toEqual(Array(2).fill(`${logsOf(home, other)}/transcript_full.jsonl`));
  });

  it("end to end: the file the command picks, read and parsed, holds the six-row table whole", () => {
    const home = mkdtempSync(path.join(scratch, "hc-agy-two-files-pair-"));
    mkdirSync(logsOf(home), { recursive: true });
    writeFileSync(`${logsOf(home)}/transcript.jsonl`, shortText);
    writeFileSync(`${logsOf(home)}/transcript_full.jsonl`, fullText);
    for (const file of located(home)) {
      expect(file).not.toBeNull();
      const table = replies(timeline(readFileSync(file!, "utf8"))).filter((markdown) => markdown.startsWith("Here are the six build steps"));
      expect(table.length).toBe(1);
      expect(table[0]).not.toContain("<truncated");
      expect(tables(table[0]!).map((one) => one.rows.length)).toEqual([6]);
    }
  });

  it("a folder by the full transcript's name is not the file: the short one is followed", () => {
    const home = mkdtempSync(path.join(scratch, "hc-agy-two-files-dir-"));
    const short = `${logsOf(home)}/transcript.jsonl`;
    put(short);
    mkdirSync(`${logsOf(home)}/transcript_full.jsonl`, { recursive: true });
    expect(located(home)).toEqual([short, short]);
  });

  it("a folder by the short transcript's name is not the file either: an empty full one is followed", () => {
    const home = mkdtempSync(path.join(scratch, "hc-agy-two-files-dir-short-"));
    const full = `${logsOf(home)}/transcript_full.jsonl`;
    putEmpty(full);
    mkdirSync(`${logsOf(home)}/transcript.jsonl`, { recursive: true });
    expect(located(home)).toEqual([full, full]);
  });

  it("an empty full transcript never hides a short one with lines", () => {
    const home = mkdtempSync(path.join(scratch, "hc-agy-two-files-empty-"));
    const short = `${logsOf(home)}/transcript.jsonl`;
    const full = `${logsOf(home)}/transcript_full.jsonl`;
    // Empty full, short with lines: the short one.
    putEmpty(full);
    put(short);
    expect(located(home)).toEqual([short, short]);
    // Both with lines: the full one.
    put(full);
    expect(located(home)).toEqual([full, full]);
    // Empty full and no short: the full one, the only file there.
    const alone = mkdtempSync(path.join(scratch, "hc-agy-two-files-alone-"));
    const aloneFull = `${logsOf(alone)}/transcript_full.jsonl`;
    putEmpty(aloneFull);
    expect(located(alone)).toEqual([aloneFull, aloneFull]);
    // Both empty: the short one (the full one holds nothing, the short one is a file).
    putEmpty(full);
    putEmpty(short);
    expect(located(home)).toEqual([short, short]);
  });

  it("located and followed: an empty full transcript beside a short one shows the short one's rows, and a line appended to it", async () => {
    const home = mkdtempSync(path.join(scratch, "hc-agy-two-files-follow-"));
    const prompt = JSON.stringify({ step_index: 0, source: "USER_EXPLICIT", type: "USER_INPUT", status: "DONE", created_at: "2026-11-28T09:30:00Z", content: "<USER_REQUEST>\nName the build steps.\n</USER_REQUEST>" });
    const reply = JSON.stringify({ step_index: 1, source: "MODEL", type: "PLANNER_RESPONSE", status: "DONE", created_at: "2026-11-28T09:30:05Z", content: "Fetch, compile, test." });
    const later = JSON.stringify({ step_index: 2, source: "MODEL", type: "PLANNER_RESPONSE", status: "DONE", created_at: "2026-11-28T09:30:09Z", content: "Then package." });
    const short = `${logsOf(home)}/transcript.jsonl`;
    const full = `${logsOf(home)}/transcript_full.jsonl`;
    mkdirSync(logsOf(home), { recursive: true });
    writeFileSync(full, "");
    writeFileSync(short, prompt + "\n" + reply + "\n");
    const found = located(home);
    expect(found).toEqual([short, short]);
    const reader = new FakeTranscriptReader();
    reader.put(full, "", null);
    reader.put(short, prompt + "\n" + reply + "\n", found[0]!);
    const feed = new ChatFeed(reader, { pollIntervalMs: 5 });
    feed.start(ref, [proj]);
    expect(await eventually(() => feed.state.status === "live" && ids(feed.timeline).includes("agy-1"))).toBe(true);
    expect(replies(feed.timeline)).toEqual(["Fetch, compile, test."]);
    reader.append(short, later + "\n");
    expect(await eventually(() => ids(feed.timeline).includes("agy-2"))).toBe(true);
    expect(replies(feed.timeline)).toEqual(["Fetch, compile, test.", "Then package."]);
    expect(reader.readPaths.every((file) => file === short)).toBe(true);
    feed.stop();
  });

  it("the command only reads: tests on the two names only, no listing, no redirection, the same text as HerdrKit's", () => {
    const command = locateCommand(ref)!;
    const shellQuote = (value: string): string => "'" + value.split("'").join("'\"'\"'") + "'";
    const folder = `"$HOME"/'.gemini'/'antigravity-cli'/'brain'/'${conversation}'/'.system_generated'/'logs'`;
    // Written the same in Tests/HerdrKitTests/AntigravityFullTranscriptTests.swift.
    const script =
      `f=${folder}/'transcript_full.jsonl'; s=${folder}/'transcript.jsonl'; ` +
      `if [ -f "$f" ] && [ -s "$f" ]; then printf '%s\\n' "$f"; elif [ -f "$s" ]; then printf '%s\\n' "$s"; ` +
      `elif [ -f "$f" ]; then printf '%s\\n' "$f"; fi; exit 0`;
    expect(command).toBe("/bin/sh -c " + shellQuote(script));
    expect(command).not.toContain(">");
    expect(command).not.toContain("/bin/ls");
    for (const word of [" rm ", " mv ", "touch", " tee ", " cp ", "mkdir", "chmod", " ln "]) expect(command).not.toContain(word);
    expect(command.indexOf("transcript_full.jsonl")).toBeLessThan(command.indexOf("transcript.jsonl"));
    expect(antigravityTranscriptNames).toEqual(["transcript_full.jsonl", "transcript.jsonl"]);
  });

  it("a path with either name is recognised, and gives the conversation id of its folder", () => {
    for (const file of [shortPath, fullPath]) {
      expect(parseLocateOutput(file + "\n", ref)).toBe(file);
      expect(antigravityConversationID(file)).toBe(conversation);
    }
    const otherRef = makeSessionRef("antigravity", { kind: "id", id: other })!;
    expect(parseLocateOutput(fullPath + "\n", otherRef)).toBeNull();
    for (const bad of [
      `${logsOf("/Users/fixture")}/transcript_fullx.jsonl`,
      `${logsOf("/Users/fixture")}/transcript-full.jsonl`,
      `${logsOf("/Users/fixture")}/chunks/transcript_full.jsonl`,
      `/Users/fixture/.gemini/antigravity-cli/brain/${conversation}/logs/transcript_full.jsonl`,
      `/Users/fixture/.gemini/antigravity/brain/${conversation}/.system_generated/logs/transcript_full.jsonl`,
      `/Users/fixture/.gemini/antigravity-cli/brain/not-a-conversation/.system_generated/logs/transcript_full.jsonl`,
      `.gemini/antigravity-cli/brain/${conversation}/.system_generated/logs/transcript_full.jsonl`,
    ]) {
      expect(parseLocateOutput(bad + "\n", ref), bad).toBeNull();
      expect(antigravityConversationID(bad), bad).toBeNull();
    }
  });
});

describe("antigravity: a long reply", () => {
  it("from the full transcript: one table of six rows, no marker", () => {
    const built = timeline(fullText);
    const table = replies(built).filter((markdown) => markdown.startsWith("Here are the six build steps"));
    expect(table).toEqual([tableIn(fullText)]);
    expect(table[0]).not.toContain("<truncated");
    const parsed = tables(table[0]!);
    expect(parsed.length).toBe(1);
    expect(parsed[0]!.rows.length).toBe(6);
  });

  it("from the short transcript alone: shown as the file holds it, the marker kept as text, nothing repaired", () => {
    const built = timeline(shortText);
    const table = replies(built).filter((markdown) => markdown.startsWith("Here are the six build steps"));
    expect(table).toEqual([tableIn(shortText).trim()]);
    expect(table[0]).toMatch(/\n<truncated \d+ bytes>\n/);
    // The cut table: the rows before the marker are a table, the rest after it is text, as before this change.
    const parsed = tables(table[0]!);
    expect(parsed.length).toBe(1);
    expect(parsed[0]!.rows.length).toBeLessThan(6);
  });

  it("both files give the same rows, ids and order (only the cut texts differ)", () => {
    const short = timeline(shortText);
    const full = timeline(fullText);
    expect(ids(full)).toEqual(ids(short));
    expect(new Set(ids(full)).size).toBe(ids(full).length);
  });

  it("the ring's counts and the compaction line are the same from both files", () => {
    const settingsOf = (text: string, upTo: number) => {
      const reader = new AgentSettingsReader("antigravity");
      let offset = 0;
      for (const line of linesOf(text).slice(0, upTo)) {
        reader.line(line, offset);
        offset += Buffer.byteLength(line) + 1;
      }
      const { model, modelLabel, used, window, compactedAt } = reader.settings;
      return { model, modelLabel, used, window, compacted: compactedAt !== null && compactedAt !== undefined };
    };
    for (const upTo of [2, 4, 6, 7]) expect(settingsOf(fullText, upTo), `${upTo} lines`).toEqual(settingsOf(shortText, upTo));
    expect(settingsOf(fullText, 4).used).toBe(2_400 + 5_100);
    expect(settingsOf(fullText, 6)).toMatchObject({ used: null, compacted: true });
    expect(settingsOf(fullText, 7)).toMatchObject({ used: 800 + 1_500, compacted: true, model: "gemini-4-neon" });
    const notices = (text: string) => rows(timeline(text)).flatMap((item) => (item.type === "notice" ? [[item.value.id, item.value.kind]] : []));
    expect(notices(fullText)).toEqual([["agy-5", "compacted"]]);
    expect(notices(shortText)).toEqual(notices(fullText));
  });
});

describe("antigravity: a chat read on the short file opens fresh on the full one", () => {
  it("a follow keeps the file it located; located again, it reads the full file from its start: no row doubled or missing", async () => {
    const reader = new FakeTranscriptReader();
    const short = linesOf(shortText);
    // Half of the conversation, as a build that followed the short file had read it.
    reader.put(shortPath, short.slice(0, 4).join("\n") + "\n", shortPath);
    const feed = new ChatFeed(reader, { pollIntervalMs: 5 });
    feed.start(ref, [proj]);
    expect(await eventually(() => feed.state.status === "live" && ids(feed.timeline).includes("agy-3"))).toBe(true);
    // The full file appears beside it while the chat follows: the follow stays on the file it located.
    reader.put(fullPath, fullText, null);
    reader.append(shortPath, short.slice(4).join("\n") + "\n");
    expect(await eventually(() => ids(feed.timeline).includes("agy-6"))).toBe(true);
    expect(reader.readPaths.every((file) => file === shortPath)).toBe(true);
    expect(replies(feed.timeline).some((markdown) => markdown.includes("<truncated"))).toBe(true);
    // The same chat started again while it follows is the same follow: nothing is located again.
    reader.setLocated(fullPath);
    reader.clearCalls();
    feed.start(ref, [proj]);
    await new Promise((resolve) => setTimeout(resolve, 30));
    expect(reader.calls).not.toContain("locate");
    expect(reader.readPaths.every((file) => file === shortPath)).toBe(true);
    // Located again (the next open): the full file, read from its start.
    feed.stop();
    reader.clearCalls();
    feed.start(ref, [proj]);
    expect(await eventually(() => feed.state.status === "live" && ids(feed.timeline).includes("agy-6") && reader.readPaths.length > 0)).toBe(true);
    expect(reader.readPaths.every((file) => file === fullPath)).toBe(true);
    expect(ids(feed.timeline)).toEqual(ids(timeline(fullText)));
    expect(replies(feed.timeline)).toEqual(replies(timeline(fullText)));
    expect(replies(feed.timeline).some((markdown) => markdown.includes("<truncated"))).toBe(false);
    feed.stop();
  });

  it("the launch cache saved from the short file shows until the live read of the full file takes over whole, never mixed", async () => {
    const saved = cachedChat(timeline(shortText))!;
    expect(replies(saved).some((markdown) => markdown.includes("<truncated"))).toBe(true);
    const reader = new FakeTranscriptReader();
    reader.put(shortPath, shortText, null);
    reader.put(fullPath, fullText, fullPath);
    let answered = false;
    const agent = { paneID: "g", agent: "agy", cwd: proj, agentSession: { source: "herdr:antigravity_cli", agent: "agy", kind: "id", value: conversation } };
    const backend = { kind: "herdr", transcripts: () => reader } as unknown as HerdrHostBackend;
    const hosts: ChatHosts = {
      backend: () => backend,
      pane: () => (answered ? ({ paneID: "g", agent: "agy", cwd: proj } as never) : null),
      agent: () => (answered ? (agent as never) : null),
      hostAgentPanes: () => ["g"],
    };
    const service = new ChatService(hosts, "chat", { pollIntervalMs: 5 });
    service.useLaunchCache({ chat: () => saved, catchingUp: () => !answered, noteChat: () => undefined });
    const updates: ChatUpdateEvent[] = [];
    const page: ChatOwner = { id: 1, send: (_channel: string, payload: ChatUpdateEvent) => updates.push(payload), isDestroyed: () => false } as unknown as ChatOwner;
    try {
      service.open(page, "mac", "g");
      expect(await eventually(() => updates.some((update) => update.catchingUp === true))).toBe(true);
      answered = true;
      service.refresh();
      const whole = timeline(fullText);
      expect(await eventually(() => updates.at(-1)?.state.status === "live" && updates.at(-1)?.catchingUp !== true && ids(updates.at(-1)!.timeline).includes("agy-6"))).toBe(true);
      const last = updates.at(-1)!.timeline;
      expect(ids(last)).toEqual(ids(whole));
      expect(replies(last)).toEqual(replies(whole));
      // Every timeline shown is the saved chat's alone or the live read's alone: no cut row beside the live read's.
      const savedWords = new Set(replies(saved));
      for (const update of updates) {
        const words = replies(update.timeline);
        if (update.catchingUp === true) expect(words.every((markdown) => savedWords.has(markdown))).toBe(true);
        else expect(words.filter((markdown) => markdown.includes("<truncated"))).toEqual([]);
        expect(new Set(ids(update.timeline)).size).toBe(ids(update.timeline).length);
      }
      expect(reader.readPaths.every((file) => file === fullPath)).toBe(true);
    } finally {
      service.closeAll();
    }
  });
});

describe("antigravity: a 300 KB line", () => {
  const big = (index: number, bytes: number): string => {
    const head = "Long reply start. ";
    const text = head + "x".repeat(bytes - head.length - 9) + " The end.";
    return JSON.stringify({ step_index: index, source: "MODEL", type: "PLANNER_RESPONSE", status: "DONE", created_at: "2026-11-28T09:20:00Z", content: text });
  };
  const prompt = JSON.stringify({ step_index: 0, source: "USER_EXPLICIT", type: "USER_INPUT", status: "DONE", created_at: "2026-11-28T09:19:00Z", content: "<USER_REQUEST>\nWrite a lot.\n</USER_REQUEST>" });

  it("is under every bound on the way: the line bound, and it fits in one follow read", () => {
    expect(300 * 1_024).toBeLessThan(maxLineBytes);
    expect(300 * 1_024).toBeLessThan(pollWindow);
  });

  it("written in pieces while followed: shown whole once its line ends, never in part", async () => {
    const line = big(1, 300 * 1_024);
    const reader = new FakeTranscriptReader();
    reader.put(fullPath, prompt + "\n", fullPath);
    const feed = new ChatFeed(reader, { pollIntervalMs: 5 });
    feed.start(ref, [proj]);
    expect(await eventually(() => feed.state.status === "live" && ids(feed.timeline).includes("agy-0"))).toBe(true);
    const bytes = new TextEncoder().encode(line + "\n");
    const piece = 100 * 1_024;
    for (let at = 0; at < bytes.length; at += piece) {
      reader.appendBytes(fullPath, bytes.slice(at, Math.min(bytes.length, at + piece)));
      await new Promise((resolve) => setTimeout(resolve, 20));
      if (at + piece < bytes.length) expect(ids(feed.timeline)).not.toContain("agy-1");
    }
    expect(await eventually(() => ids(feed.timeline).includes("agy-1"))).toBe(true);
    expect(replies(feed.timeline)).toEqual([(JSON.parse(line) as { content: string }).content]);
    feed.stop();
  });

  it("read cold at the end of a long file (a 512 KB first window): whole", async () => {
    const filler = Array.from({ length: 40 }, (_, index) =>
      JSON.stringify({ step_index: index + 1, source: "MODEL", type: "PLANNER_RESPONSE", status: "DONE", created_at: "2026-11-28T09:19:30Z", content: `Reply ${index}: ` + "y".repeat(20_000) }),
    );
    const line = big(41, 300 * 1_024);
    const reader = new FakeTranscriptReader();
    reader.put(fullPath, [prompt, ...filler, line].join("\n") + "\n", fullPath);
    const feed = new ChatFeed(reader, { pollIntervalMs: 5, cold: { window: 512 * 1_024, turns: 4, items: 20, chunkBytes: 2 * 1_024 * 1_024 } });
    feed.start(ref, [proj]);
    expect(await eventually(() => feed.state.status === "live" && ids(feed.timeline).includes("agy-41"))).toBe(true);
    expect(replies(feed.timeline).at(-1)).toBe((JSON.parse(line) as { content: string }).content);
    feed.stop();
  });
});
