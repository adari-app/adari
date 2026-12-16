// Focused unit tests for Wave 2B (Claude Code & Codex bugs, 0-RTT Codex streaming,
// feed pipeline, new chat / restart / model catalog speedups, and confirmed Mac bugs B6/B11/B13/B14/B17/B18/R3).

import { execFile } from "node:child_process";
import { readFileSync } from "node:fs";
import { chmod, mkdtemp, rm, writeFile } from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import { promisify } from "node:util";
import { describe, expect, it, vi } from "vitest";

import { ChatService, type ChatHosts } from "../src/main/chat/service";
import { SshTranscriptReader } from "../src/main/chat/ssh-reader";
import { MemoryPinStore, PinningHostKeyPolicy } from "../src/main/herdr/host-key-pinning";
import { newAgent, type NewAgentHerdr, type NewAgentMachine } from "../src/main/herdr/new-agent";
import { RelayClient, type RelayPipe, type RelayWatchSink } from "../src/main/herdr/relay";
import { restartAgent, type RestartSite } from "../src/main/herdr/restart";
import {
  clearPaneSend,
  codexClearedScreenMatch,
  pasteEnd,
  pasteStart,
  readAgyCommandAnswer,
  readCodexCommandAnswer,
  sendBound,
  SendChecks,
  type PaneWriter,
  type SendSite,
} from "../src/main/herdr/send";
import type { AgentInfo, TopologyPaneInfo } from "../src/main/herdr/wire";
import { readRemoteList, remoteListCommand } from "../src/main/model-catalogs";
import { PromptService, type PromptClock, type PromptHosts } from "../src/main/prompt/prompts";
import { rebuildOmitted } from "../src/shared/chat/blobs";
import { clearedMark, goesOnAfter } from "../src/shared/chat/cleared";
import {
  ChatFeed,
  standardColdLoad,
  type TranscriptFileReader,
  type TranscriptIdentityRead,
  type TranscriptIdentityReading,
  type TranscriptReadOptions,
  type TranscriptWatch,
  type TranscriptWatchSink,
  type TranscriptWatching,
} from "../src/shared/chat/feed";
import { makeSessionRef, type TranscriptSessionRef } from "../src/shared/chat/locator";
import { makeTurn, type ChatItem, type ChatSubagent, type ChatTimeline } from "../src/shared/chat/model";
import { SubagentSteps, type SubagentStepReader } from "../src/shared/chat/subagent-steps";
import { recordShows, transcriptQueueRecord } from "../src/shared/claude-queue-record";

const execFileAsync = promisify(execFile);
const encoder = new TextEncoder();

function makePane(id = "p1", cwd = "/work", agent = "claude", agentStatus = "idle"): TopologyPaneInfo {
  return {
    paneID: id,
    terminalID: "term-1",
    workspaceID: "w1",
    tabID: "t1",
    focused: true,
    cwd,
    agent,
    agentStatus,
    revision: 1,
  };
}

function makeAgent(kind: string, extra: Partial<AgentInfo> = {}): AgentInfo {
  return {
    agent: kind,
    name: kind,
    paneID: "p1",
    terminalID: "term-1",
    cwd: "/work",
    agentStatus: "idle",
    ...extra,
  };
}

function makeSubagent(id: string, agentID: string | null): ChatSubagent {
  return {
    id,
    description: "Explore",
    type: "Explore",
    background: agentID !== null,
    name: null,
    agentID,
    prompt: null,
    state: "running",
    startedAt: 1,
    finishedAt: null,
    report: null,
  };
}

describe("Section 1: Claude >1 MB picture-send bug & pre-send speed", () => {
  const sessionId = "sess-big-pic";
  const transcriptPath = "/home/u/.claude/projects/-work-proj/sess-big-pic.jsonl";
  const claudeRef: TranscriptSessionRef = {
    format: "claude",
    lookup: { kind: "id", id: sessionId },
  };

  it("recordShows parses each line once and matches queued/taken records", () => {
    const queued = JSON.stringify({ type: "queue-operation", operation: "enqueue", sessionId, content: "look at this screenshot" });
    const taken = JSON.stringify({ type: "user", sessionId, message: { role: "user", content: [{ type: "text", text: "look at this screenshot" }] } });
    expect(recordShows([queued], "look at this screenshot", sessionId)).toBe("queued");
    expect(recordShows([taken], "look at this screenshot", sessionId)).toBe("taken");
    expect(recordShows([queued, taken], "look at this screenshot", sessionId)).toBe("taken");
  });

  it("relay reader with omit skips a >1.5 MB base64 image line using rebuilt-buffer semantics and advances cursor cleanly", async () => {
    const bigB64 = "A".repeat(1_600_000);
    const imgLine = `{"type":"user","sessionId":"${sessionId}","message":{"role":"user","content":[{"type":"image","source":{"type":"base64","media_type":"image/png","data":"${bigB64}"}},{"type":"text","text":"older"}]}}\n`;
    const newLine = `{"type":"user","sessionId":"${sessionId}","message":{"role":"user","content":"follow up question"}}\n`;
    const secondLine = `{"type":"user","sessionId":"${sessionId}","message":{"role":"user","content":"second prompt after"}}\n`;
    let fileText = imgLine;

    const readCalls: { offset: number; maxBytes: number; omit?: boolean }[] = [];
    const reader: TranscriptFileReader<TranscriptSessionRef> & TranscriptIdentityReading = {
      async locate() {
        return transcriptPath;
      },
      async size() {
        return encoder.encode(fileText).length;
      },
      async read(_p, offset, maxBytes) {
        return encoder.encode(fileText).subarray(offset, offset + maxBytes);
      },
      async readWithIdentity(_p, offset, maxBytes, options?: TranscriptReadOptions): Promise<TranscriptIdentityRead | null> {
        readCalls.push({ offset, maxBytes, omit: options?.omit });
        const raw = encoder.encode(fileText);
        const end = Math.min(raw.length, offset + maxBytes);
        if (options?.omit) {
          const b64Start = fileText.indexOf(bigB64);
          const b64End = b64Start + bigB64.length;
          if (offset <= b64Start && end >= b64End) {
            const before = raw.subarray(offset, b64Start);
            const after = raw.subarray(b64End, end);
            const kept = new Uint8Array(before.length + after.length);
            kept.set(before, 0);
            kept.set(after, before.length);
            const omitted: readonly (readonly [number, number])[] = [[b64Start, bigB64.length]];
            // Match ssh-reader.ts:649 rebuilt-buffer semantics: data already spans [offset, end).
            const rebuilt = rebuildOmitted(offset, kept, omitted, maxBytes)!;
            return { size: raw.length, ino: 42, offset, data: rebuilt, omitted };
          }
        }
        return { size: raw.length, ino: 42, offset, data: raw.subarray(offset, end), omitted: [] };
      },
    };

    const record = transcriptQueueRecord(reader, claudeRef, transcriptPath);
    const start = await record.end();
    expect(start).toBe(encoder.encode(imgLine).length);
    fileText = imgLine + newLine;
    const lines = await record.since(0);
    expect(lines).not.toBeNull();
    expect(recordShows(lines!, "follow up question", sessionId)).toBe("taken");
    expect(readCalls.some((c) => c.omit === true && c.maxBytes === 4 * 1_024 * 1_024)).toBe(true);

    // Append a second line and verify the cursor did NOT overshoot past EOF on the omitted read.
    const cursorAfterFirst = encoder.encode(fileText).length;
    fileText = fileText + secondLine;
    const lines2 = await record.since(0);
    expect(lines2).not.toBeNull();
    expect(recordShows(lines2!, "second prompt after", sessionId)).toBe("taken");
    expect(readCalls.at(-1)?.offset).toBe(cursorAfterFirst);
  });

  it("keeps a short partial line after an oversized line ends near a 1 MiB chunk boundary", async () => {
    // Oversized line ends 30 bytes before the 1 MiB read boundary so the next prompt is split across chunks 1 and 2.
    const targetPrefix = 1_024 * 1_024 - 30;
    const padLen = targetPrefix - `{"type":"user","sessionId":"${sessionId}","message":{"role":"user","content":""}}\n`.length;
    const hugeLine = `{"type":"user","sessionId":"${sessionId}","message":{"role":"user","content":"${"C".repeat(padLen)}"}}\n`;
    expect(encoder.encode(hugeLine).length).toBe(targetPrefix);
    const promptLine = `{"type":"user","sessionId":"${sessionId}","message":{"role":"user","content":"split boundary prompt"}}\n`;
    const fullBytes = encoder.encode(hugeLine + promptLine);

    const reader: TranscriptFileReader<TranscriptSessionRef> = {
      async locate() {
        return transcriptPath;
      },
      async size() {
        return fullBytes.length;
      },
      async read(_p, offset, maxBytes) {
        return fullBytes.subarray(offset, offset + maxBytes);
      },
    };
    const record = transcriptQueueRecord(reader, claudeRef, transcriptPath);
    const lines = await record.since(0);
    expect(lines).not.toBeNull();
    expect(recordShows(lines!, "split boundary prompt", sessionId)).toBe("taken");
  });

  it("rejects shrink below current scan cursor and inode replacement, discarding cached lines", async () => {
    const line1 = `{"type":"user","sessionId":"${sessionId}","message":{"role":"user","content":"first prompt"}}\n`;
    const line2 = `{"type":"user","sessionId":"${sessionId}","message":{"role":"user","content":"second prompt with more text"}}\n`;
    let fileText = line1 + line2;
    let ino = 100;

    const reader: TranscriptFileReader<TranscriptSessionRef> & TranscriptIdentityReading = {
      async locate() {
        return transcriptPath;
      },
      async size() {
        return encoder.encode(fileText).length;
      },
      async read(_p, offset, maxBytes) {
        return encoder.encode(fileText).subarray(offset, offset + maxBytes);
      },
      async readWithIdentity(_p, offset, maxBytes) {
        const raw = encoder.encode(fileText);
        return { size: raw.length, ino, offset, data: raw.subarray(offset, offset + maxBytes), omitted: [] };
      },
    };

    const record = transcriptQueueRecord(reader, claudeRef, transcriptPath);
    const base = await record.end();
    expect(base).toBe(encoder.encode(fileText).length);

    // Append more, read it (cursor advances), then shrink below cursor while still >= from (0).
    fileText = fileText + `{"type":"user","sessionId":"${sessionId}","message":{"role":"user","content":"third"}}\n`;
    const read1 = await record.since(0);
    expect(read1).not.toBeNull();
    expect(recordShows(read1!, "third", sessionId)).toBe("taken");

    // Shrink below cursor (still >= from = 0): must reject and return null.
    fileText = line1;
    expect(await record.since(0)).toBeNull();

    // Fresh record bound to baseline inode: replacing inode must reject and return null.
    const record2 = transcriptQueueRecord(reader, claudeRef, transcriptPath);
    const base2 = await record2.end();
    expect(base2).toBe(encoder.encode(fileText).length);
    ino = 101;
    fileText = line1 + line2;
    expect(await record2.since(base2!)).toBeNull();
  });

  it("knownPath retries reader.locate once if the known path fails before baseline", async () => {
    let locateCalls = 0;
    const realPath = "/home/u/.claude/projects/-work-proj/discovered.jsonl";
    const reader: TranscriptFileReader<TranscriptSessionRef> = {
      async locate() {
        locateCalls += 1;
        return realPath;
      },
      async size(p) {
        if (p !== realPath) throw new Error("ENOENT");
        return 250;
      },
      async read() {
        return new Uint8Array(0);
      },
    };
    const record = transcriptQueueRecord(reader, claudeRef, "/stale/wrong/path.jsonl");
    expect(await record.end()).toBe(250);
    expect(locateCalls).toBe(1);
  });

  it("plain non-relay reader skips an oversized (>1 MiB) image line without getting stuck and uses incremental cursor", async () => {
    const bigLine = `{"type":"user","sessionId":"${sessionId}","message":{"role":"user","content":"${"B".repeat(1_200_000)}"}}\n`;
    const newLine = `{"type":"user","sessionId":"${sessionId}","message":{"role":"user","content":"after huge line"}}\n`;
    const fullBytes = encoder.encode(bigLine + newLine);
    const readOffsets: number[] = [];
    const reader: TranscriptFileReader<TranscriptSessionRef> = {
      async locate() {
        return transcriptPath;
      },
      async size() {
        return fullBytes.length;
      },
      async read(_p, offset, maxBytes) {
        readOffsets.push(offset);
        return fullBytes.subarray(offset, offset + maxBytes);
      },
    };

    const record = transcriptQueueRecord(reader, claudeRef, transcriptPath);
    const lines1 = await record.since(0);
    expect(lines1).not.toBeNull();
    expect(recordShows(lines1!, "after huge line", sessionId)).toBe("taken");
    expect(readOffsets[0]).toBe(0);

    // Second call with unchanged file size must NOT re-read from 0 (incremental cursor advanced to EOF).
    const beforeCount = readOffsets.length;
    const lines2 = await record.since(0);
    expect(lines2).not.toBeNull();
    expect(recordShows(lines2!, "not present", sessionId)).toBeNull();
    expect(readOffsets.length).toBe(beforeCount);
  });

  it("knownPath skips reader.locate discovery", async () => {
    let located = false;
    const reader: TranscriptFileReader<TranscriptSessionRef> = {
      async locate() {
        located = true;
        return transcriptPath;
      },
      async size() {
        return 100;
      },
      async read() {
        return new Uint8Array(0);
      },
    };
    const record = transcriptQueueRecord(reader, claudeRef, transcriptPath);
    expect(await record.end()).toBe(100);
    expect(located).toBe(false);
  });
});

describe("Section 2: Claude subagent bugs & O(1) ClearedChats", () => {
  it("negative-caches unparseable/ownerless meta.json for 30s and avoids double reading discovery meta.json", async () => {
    const transcript = "/home/u/.claude/projects/-p/sess.jsonl";
    const subDir = "/home/u/.claude/projects/-p/sess/subagents";
    const badMetaPath = `${subDir}/agent-bad1.meta.json`;
    const goodMetaPath = `${subDir}/agent-good1.meta.json`;
    const goodJsonlPath = `${subDir}/agent-good1.jsonl`;
    const goodMeta = encoder.encode(JSON.stringify({ toolUseId: "call-1" }));
    const badMeta = encoder.encode("{not-json");
    const goodJsonl = encoder.encode(
      `${JSON.stringify({ type: "assistant", message: { content: [{ type: "tool_use", name: "Bash", input: { description: "Run checks" } }] } })}\n`,
    );

    let now = 10_000;
    const reads = new Map<string, number>();
    const reader: SubagentStepReader = {
      async list() {
        return ["agent-bad1.meta.json", "agent-good1.meta.json"];
      },
      async size(p) {
        if (p === badMetaPath) return badMeta.length;
        if (p === goodMetaPath) return goodMeta.length;
        if (p === goodJsonlPath) return goodJsonl.length;
        throw new Error("ENOENT");
      },
      async read(p) {
        reads.set(p, (reads.get(p) ?? 0) + 1);
        if (p === badMetaPath) return badMeta;
        if (p === goodMetaPath) return goodMeta;
        if (p === goodJsonlPath) return goodJsonl;
        throw new Error("ENOENT");
      },
    };

    const steps = new SubagentSteps(1_000, () => now);
    const agents = [makeSubagent("call-1", null), makeSubagent("call-2", null)];

    // Tick 1: reads goodMeta ONCE (not twice!), reads badMeta ONCE.
    const r1 = await steps.read(reader, transcript, agents, () => true);
    expect(r1.get("call-1")).toBe("Ran");
    expect(reads.get(goodMetaPath)).toBe(1);
    expect(reads.get(badMetaPath)).toBe(1);

    // Tick 2 (+2s, within 30s negative-cache TTL): badMeta is NOT re-read.
    now += 2_000;
    await steps.read(reader, transcript, agents, () => true);
    expect(reads.get(badMetaPath)).toBe(1);

    // Tick 3 (+31s, past 30s TTL): size unchanged -> still not re-read.
    now += 31_000;
    await steps.read(reader, transcript, agents, () => true);
    expect(reads.get(badMetaPath)).toBe(1);
  });

  it("known background agentID does not stall when meta.json is absent", async () => {
    const transcript = "/home/u/.claude/projects/-p/sess.jsonl";
    const subDir = "/home/u/.claude/projects/-p/sess/subagents";
    const jsonlPath = `${subDir}/agent-bg99.jsonl`;
    const jsonl = encoder.encode(
      `${JSON.stringify({ type: "assistant", message: { content: [{ type: "tool_use", name: "Read", input: { file_path: "/tmp/a.swift" } }] } })}\n`,
    );

    const reader: SubagentStepReader = {
      async size(p) {
        if (p === jsonlPath) return jsonl.length;
        throw new Error("ENOENT");
      },
      async read(p) {
        if (p === jsonlPath) return jsonl;
        throw new Error("ENOENT");
      },
    };

    const steps = new SubagentSteps(1_000, () => 5_000);
    const out = await steps.read(reader, transcript, [makeSubagent("call-bg", "bg99")], () => true);
    expect(out.get("call-bg")).toBe("Read a.swift");
  });

  it("ClearedChats clearedMark and goesOnAfter stay O(1) on large timelines", () => {
    const items: ChatItem[] = Array.from({ length: 4_000 }, (_, i) => ({
      type: "agentText" as const,
      value: { id: `item-${i}`, markdown: `msg ${i}`, time: 1_700_000_000 + i },
    }));
    const timeline: ChatTimeline = {
      title: null,
      turns: [makeTurn("t1", { items, startedAt: 1_700_000_000, endedAt: 1_700_004_000, isFinished: true })],
      earlier: "none",
      newerWaiting: false,
    };
    const mark = clearedMark(timeline);
    expect(mark.last?.id).toBe("item-3999");
    expect(goesOnAfter(timeline, mark)).toBe(false);

    const next: ChatTimeline = {
      ...timeline,
      turns: [
        {
          ...timeline.turns[0]!,
          items: [...items, { type: "agentText", value: { id: "item-4000", markdown: "new", time: 1_700_004_001 } }],
        },
      ],
    };
    expect(goesOnAfter(next, mark)).toBe(true);
  });
});

describe("Section 3: Codex 0-RTT live streaming via relay grew ino", () => {
  it("RelayClient forwards ino on grew frames", async () => {
    let sinkGrew: Parameters<RelayWatchSink["grew"]> | null = null;
    const chunks: string[] = [];
    const pipe: RelayPipe = {
      write(text: string) {
        chunks.push(text);
      },
      close() {},
    };
    const relay = new RelayClient(pipe, "/tmp/fake.sock", 5_000);
    relay.data(Buffer.from(`${JSON.stringify({ relay: "hello", v: 1 })}\n`, "utf8"));
    expect(await relay.hello).toBe(true);

    const handle = relay.watch("/tmp/rollout.jsonl", 10, {
      grew: (offset, size, data, omitted, ino) => {
        sinkGrew = [offset, size, data, omitted, ino];
      },
      reset: () => {},
      gone: () => {},
      ended: () => {},
    });
    const sent = JSON.parse(chunks[chunks.length - 1]!.trim()) as { id: string };
    relay.data(
      Buffer.from(
        `${JSON.stringify({
          relay: "grew",
          id: sent.id,
          offset: 10,
          size: 15,
          ino: 998877,
          data: Buffer.from("hello").toString("base64"),
        })}\n`,
        "utf8",
      ),
    );
    expect(sinkGrew).not.toBeNull();
    expect(sinkGrew![0]).toBe(10);
    expect(sinkGrew![1]).toBe(15);
    expect(sinkGrew![4]).toBe(998877);
    handle.close();
    relay.close();
  });

  it("ChatFeed Codex streaming skips readWithIdentity(file, 0, 0) when grew carries matching ino", async () => {
    const file = "/home/u/.codex/sessions/2026/12/07/rollout-2026-12-07T00-00-00-cid1.jsonl";
    const line1 = `${JSON.stringify({ ordinal: 0, timestamp: "2026-12-07T00:00:00.000Z", type: "session_meta", payload: { id: "cid1", cwd: "/work/proj", source: "cli" } })}\n`;
    const line2 = `${JSON.stringify({ ordinal: 1, timestamp: "2026-12-07T00:00:01.000Z", type: "response_item", payload: { content: [{ text: "hello", type: "input_text" }], id: "m1", role: "user", type: "message" } })}\n`;
    const line3 = `${JSON.stringify({ ordinal: 2, timestamp: "2026-12-07T00:00:02.000Z", type: "response_item", payload: { content: [{ text: "world", type: "output_text" }], id: "m2", phase: "final_answer", role: "assistant", status: "completed", type: "message" } })}\n`;
    let content = line1 + line2;
    let watchSink: TranscriptWatchSink | null = null;
    let zeroByteIdentityChecks = 0;

    const reader: TranscriptFileReader<TranscriptSessionRef> & TranscriptIdentityReading & TranscriptWatching = {
      async locate() {
        return file;
      },
      async size() {
        return encoder.encode(content).length;
      },
      async read(_p, offset, maxBytes) {
        return encoder.encode(content).subarray(offset, offset + maxBytes);
      },
      async readWithIdentity(_p, offset, maxBytes): Promise<TranscriptIdentityRead> {
        if (offset === 0 && maxBytes === 0) zeroByteIdentityChecks += 1;
        const raw = encoder.encode(content);
        const end = Math.min(raw.length, offset + maxBytes);
        return { size: raw.length, ino: 555, offset, data: raw.subarray(offset, end), omitted: [] };
      },
      async watch(_p, _offset, sink): Promise<TranscriptWatch> {
        watchSink = sink;
        return { close() {} };
      },
    };

    const feed = new ChatFeed<TranscriptSessionRef>(reader, { pollIntervalMs: 500 });
    const session: TranscriptSessionRef = {
      format: "codex",
      lookup: { kind: "id", id: "cid1" },
    };
    feed.start(session, ["/work/proj"]);
    expect(await feed.loaded()).toBe(true);
    await new Promise((r) => setTimeout(r, 20));
    expect(watchSink).not.toBeNull();
    zeroByteIdentityChecks = 0;

    const prevLen = encoder.encode(content).length;
    content += line3;
    const chunk = encoder.encode(line3);
    watchSink!.grew(prevLen, prevLen + chunk.length, chunk, undefined, 555);
    await new Promise((r) => setTimeout(r, 40));
    expect(JSON.stringify(feed.timeline)).toContain("world");
    expect(zeroByteIdentityChecks).toBe(0);
    feed.stop();
  });
});

describe("Section 4: Codex /clear & 1-RPC prompt polling", () => {
  it("codexClearedScreenMatch accepts prerelease versions & wrapped folder paths with spaces, rejecting prose notices", () => {
    const prerelease =
      "\n  >_ OpenAI Codex (v0.168.0-alpha.1)\n     ~/Documents/My Projects/\n     client app/ios\n     worktree\n\n\u203a Ask Codex to do anything\n\n  GPT-6.2-Sol medium \u00b7 ~/Documents/My Projects\n";
    expect(codexClearedScreenMatch(prerelease)).toBe(true);

    const prose =
      "\n  >_ OpenAI Codex (v0.168.0-alpha.1)\n     ~/Documents/My Projects/\n     Notice: settings were reloaded.\n\n\u203a Ask Codex to do anything\n\n  GPT-6.2-Sol medium \u00b7 ~/Documents/My Projects\n";
    expect(codexClearedScreenMatch(prose)).toBe(false);
  });

  it("readCodexCommandAnswer /clear exits in 1 read and works when beforeScreen is null", async () => {
    const clearedScreen =
      "\n  >_ OpenAI Codex (v0.172.0)\n     /tmp/work/sample\n\n\u203a Ask Codex to do anything\n\n  GPT-6.2-Sol medium \u00b7 /tmp/work/sample\n";
    let reads = 0;
    let told = 0;
    const answer = await readCodexCommandAnswer({
      command: "/clear",
      beforeScreen: null,
      read: async () => {
        reads += 1;
        return clearedScreen;
      },
      check: () => null,
      wait: async () => undefined,
      cleared: () => {
        told += 1;
      },
    });
    expect(answer).toEqual({ kind: "none" });
    expect(reads).toBe(1);
    expect(told).toBe(1);
  });

  it("Codex prompt polling calls pane.read first and skips pane.layout when no prompt matches", async () => {
    let layoutCalls = 0;
    let readCalls = 0;
    const pane = makePane("p1", "/work", "codex", "waiting_input");
    const agent = makeAgent("codex", { agentStatus: "waiting_input", inputPending: true });
    const backend = {
      promptIO: () => ({
        paneRead: async () => {
          readCalls += 1;
          return "plain idle codex output\n› Ask Codex to do anything\n";
        },
        paneLayout: async () => {
          layoutCalls += 1;
          return { paneWidth: 80, paneHeight: 24 };
        },
      }),
    };
    const hosts: PromptHosts = {
      list: () => [{ id: "h1", name: "Mac", state: "connected" } as never],
      backend: () => backend as never,
      name: () => "Mac",
      connection: () => 1,
      connectionIdentity: () => ({ incarnation: 1, epoch: 1 } as never),
      snapshotEpoch: () => 1,
      fresh: async () => true,
      pane: () => pane,
      agent: () => agent,
      refresh: async () => undefined,
    };
    let now = 1_000;
    const clock: PromptClock = {
      now: () => now,
      sleep: async (ms) => {
        now += ms;
      },
      every: () => () => undefined,
    };
    const service = new PromptService(hosts, () => undefined, clock);
    await (
      service as unknown as {
        read: (watch: { hostId: string; paneId: string; kind: string; inFlight: boolean; quiet: unknown }) => Promise<void>;
      }
    ).read({ hostId: "h1", paneId: "p1", kind: "codex", inFlight: false, quiet: { state: "idle" } });
    expect(readCalls).toBe(1);
    expect(layoutCalls).toBe(0);
    service.stop();
  });
});

describe("Section 5: Feed pipeline, new-agent, restart, model-catalogs & Mac bugs", () => {
  it("B11: PromptService.sendText routes non-promptKinds agents (e.g. grok) via sendInput instead of prompt", async () => {
    const calls: string[] = [];
    const pane = makePane("p1", "/work", "grok", "idle");
    const agent = makeAgent("grok", { agentStatus: "idle" });
    const promptCalls = {
      paneRead: async () => "╭──────────╮\n│ ❯        │\n╰──────────╯\n",
    };
    const backend = {
      promptIO: () => promptCalls,
      prompt: async () => {
        calls.push("prompt");
      },
      sendInput: async (_paneId: string, text: string, keys: readonly string[]) => {
        calls.push(`sendInput:${text}:${keys.join(",")}`);
      },
      sendText: async (_paneId: string, text: string) => {
        calls.push(`sendText:${text}`);
      },
      agentKeys: async (_paneId: string, keys: readonly string[]) => {
        calls.push(`agentKeys:${keys.join(",")}`);
      },
    };
    let now = 1_000;
    const service = new PromptService(
      {
        list: () => [],
        backend: () => backend as never,
        name: () => "Mac",
        connection: () => 1,
        connectionIdentity: () => ({ incarnation: 1, connection: 1, epoch: 1 } as never),
        snapshotEpoch: () => 1,
        fresh: async () => true,
        pane: () => pane,
        agent: () => agent,
        refresh: async () => undefined,
      },
      () => undefined,
      {
        now: () => now,
        sleep: async (ms) => {
          now += ms;
        },
        every: () => () => undefined,
      },
    );
    const result = await (
      service as unknown as {
        sendText: (
          request: {
            hostId: string;
            paneId: string;
            text: string;
            binding: { terminalID: string; kind: string | null; session: string | null; connection: number; epoch: number; incarnation: number; name: string };
          },
          b: typeof backend,
          c: typeof promptCalls,
          label: string,
          machine: string,
        ) => Promise<{ type: string; label?: string; reason?: string }>;
      }
    ).sendText(
      {
        hostId: "h1",
        paneId: "p1",
        text: "yes please",
        binding: { terminalID: "term-1", kind: "grok", session: null, connection: 1, epoch: 1, incarnation: 1, name: "Grok" },
      },
      backend,
      promptCalls,
      "Other",
      "Mac",
    );
    expect(result).toEqual({ type: "sent", label: "Other" });
    expect(calls).toEqual([`sendInput:${pasteStart}yes please${pasteEnd}:Enter`]);
    service.stop();
  });

  it("B17: readAgyCommandAnswer runs readAgyView and detects /clear even when beforeScreen is null", async () => {
    const agyClearFixture = JSON.parse(readFileSync(path.resolve(__dirname, "../../Tests/Fixtures/agy-clear-screens.json"), "utf8")) as {
      screens: { name: string; text: string }[];
    };
    const clearedScreen = agyClearFixture.screens.find((s) => s.name === "evidence-200")!.text;
    let told = 0;
    let now = 1_000;
    const answer = await readAgyCommandAnswer({
      command: "/clear",
      beforeScreen: null,
      read: async () => clearedScreen,
      pressEsc: async () => undefined,
      check: () => null,
      wait: async (ms) => {
        now += ms;
      },
      now: () => now,
      cleared: () => {
        told += 1;
      },
    });
    expect(answer).toEqual({ kind: "none" });
    expect(told).toBe(1);
  });

  it("B18: restartAgent treats empty agentSession.value as null", async () => {
    let sentKeys: readonly string[] = [];
    let readCount = 0;
    let exited = false;
    let now = 1_000;
    const site: RestartSite = {
      writer: {
        sendText: async () => undefined,
        agentKeys: async (_p, keys) => {
          sentKeys = keys;
          exited = true;
        },
        sendInput: async () => undefined,
      },
      machine: "Mac",
      fresh: async () => true,
      pane: () => makePane("p1", "/work", "claude", exited ? "none" : "idle"),
      agent: () =>
        exited ? null : makeAgent("claude", { agentSession: { agent: "claude", kind: "claude", value: "", source: "hook" } }),
      identity: () => ({ incarnation: 1, connection: 1, epoch: 1 } as never),
      snapshotEpoch: () => 1,
      startCommands: async () => ({ status: { type: "read" }, commands: { claude: "claude" }, refused: {} }),
      read: async () => {
        readCount += 1;
        return readCount === 1 ? "❯ \n" : "$ ";
      },
      sleep: async (ms) => {
        now += ms;
      },
      now: () => now,
    };
    const error = await restartAgent(site, "p1", {
      terminalID: "term-1",
      kind: "claude",
      session: null,
      incarnation: 1,
      connection: 1,
      epoch: 1,
      name: "Claude Code",
    });
    // Empty agentSession.value normalizes to null via agentSession(agent), so it matches expected.session === null
    // (does NOT falsely report "another agent is in this pane now") and cleanly hits the no-session-id guard.
    expect(error).toBe("Not restarted: no session id known to resume");
    expect(sentKeys).toEqual([]);
  });

  it("B13: ChatService ignores archived agents on a pane", () => {
    const archived = makeAgent("claude", { archived: { at: "2026-12-07T00:00:00Z" } });
    const hosts: ChatHosts = {
      backend: () => null,
      connection: () => 1,
      pane: () => makePane("p1"),
      agent: () => archived,
    };
    const service = new ChatService(hosts, "chat:update");
    expect(service.transcriptPath("h1", "p1")).toBeNull();
    service.closeAll();
  });

  it("B14: SendChecks cleans up on cap eviction and clear(); clearPaneSend clears without leak", async () => {
    vi.useFakeTimers();
    try {
      const checks = new SendChecks();
      let evicted = 0;
      const ids: string[] = [];
      for (let i = 0; i < SendChecks.kept + 2; i += 1) {
        ids.push(
          checks.open(Promise.resolve("taken"), () => {
            evicted += 1;
          }),
        );
      }
      expect(evicted).toBe(2);
      expect(await checks.take(ids[0]!)).toBeNull();
      expect(await checks.take(ids[2]!)).toBe("taken");
      checks.clear();
      expect(await checks.take(ids[ids.length - 1]!)).toBeNull();

      const writer: PaneWriter = {
        prompt: async () => undefined,
        sendInput: async () => undefined,
        sendText: async () => undefined,
        agentKeys: async () => undefined,
      };
      clearPaneSend(writer, "p1");
      clearPaneSend(writer);
    } finally {
      vi.useRealTimers();
    }
  });

  it("R3: sendBound with command skips duplicate agyPreSendRead", async () => {
    let agyScreenCalls = 0;
    const site: SendSite = {
      writer: {
        prompt: async () => undefined,
        sendInput: async () => undefined,
        sendText: async () => undefined,
        agentKeys: async () => undefined,
      },
      fresh: async () => true,
      pane: () => makePane("p1", "/work", "agy", "idle"),
      agent: () => makeAgent("agy"),
      run: () => ({ connection: 1, arrival: 1 }),
      agyScreen: async () => {
        agyScreenCalls += 1;
        return "❯ \n";
      },
      agyPause: async () => undefined,
      agyNow: () => 1_000,
    };
    await sendBound(
      site,
      "p1",
      "/status",
      { terminalID: "term-1", kind: "agy", session: null, isAgent: true, run: { connection: 1, arrival: 1 } },
      {
        kind: "agy",
        label: "/status",
        ready: async () => null,
        shows: async () => "shows",
      } as never,
    );
    expect(agyScreenCalls).toBe(0);
  });

  it("newAgent skips agentList when knownAgents is supplied and caches ~ per connection", async () => {
    let listCalls = 0;
    let homeCalls = 0;
    const pane = makePane("p1", "/Users/test/proj");
    const herdr: NewAgentHerdr = {
      agentList: async () => {
        listCalls += 1;
        return [];
      },
      createTerminalTab: async () => ({
        tab: { tabID: "t1", workspaceID: "w1", number: 1, label: "claude", focused: false, paneCount: 1, agentStatus: "idle" },
        rootPane: pane,
      }),
      startAgent: async () => makeAgent("claude"),
      closePane: async () => undefined,
      sendInput: async () => undefined,
    };
    const machine: NewAgentMachine = {
      name: "Mac",
      home: async () => {
        homeCalls += 1;
        return "/Users/test";
      },
      knownAgents: [],
    };
    let now = 1_000;
    const clock = {
      now: () => now,
      sleep: async (ms: number) => {
        now += ms;
      },
    };
    const startCommands = { status: { type: "absent" as const }, commands: {}, refused: {} };

    await newAgent(herdr, startCommands, { workspaceId: "w1", folder: "~/proj", kind: "claude" }, clock, 5_000, 100, machine);
    await newAgent(herdr, startCommands, { workspaceId: "w1", folder: "~/proj", kind: "claude" }, clock, 5_000, 100, machine);
    expect(listCalls).toBe(0);
    expect(homeCalls).toBe(1);
  });

  it("remoteListCommand direct PATH fast-path skips $SHELL -ilc when binary is found directly", async () => {
    const tmp = await mkdtemp(path.join(os.tmpdir(), "adari-model-fast-"));
    try {
      const binDir = path.join(tmp, "bin");
      const markerFile = path.join(tmp, "shell-was-invoked");
      await execFileAsync("/bin/mkdir", ["-p", binDir]);
      const fakeBin = path.join(binDir, "fake-codex");
      const fakeShell = path.join(tmp, "fake-shell");
      await writeFile(fakeBin, "#!/bin/sh\nprintf 'fast-path-ok\\n'\n");
      await writeFile(fakeShell, `#!/bin/sh\ntouch '${markerFile}'\nexec /bin/sh "$@"\n`);
      await chmod(fakeBin, 0o755);
      await chmod(fakeShell, 0o755);

      const token = "a1b2c3d4e5f6a1b2c3d4e5f6";
      const cmd = remoteListCommand("codex", { program: fakeBin, args: [], stdin: null, timeoutMs: 5_000 }, token);
      const { stdout } = await execFileAsync("/bin/sh", ["-c", cmd.text], {
        env: { HOME: tmp, SHELL: fakeShell, PATH: "/usr/bin:/bin" },
      });
      const parsed = readRemoteList(stdout, token);
      expect(parsed).toEqual({ kind: "ran", code: 0, output: "fast-path-ok\n" });
      await expect(execFileAsync("/bin/test", ["-e", markerFile])).rejects.toThrow();
    } finally {
      await rm(tmp, { recursive: true, force: true });
    }
  });
});

describe("Send order, transcript updates and session detection", () => {
  it("reads the send boundary after the input box and discards both if the input changes", async () => {
    const order: string[] = [];
    const sinceCalls: number[] = [];
    let inputGen = 1;
    const pane = makePane("p1", "/work", "claude", "idle");
    const agent = makeAgent("claude", { agentStatus: "idle", agentSession: { source: "herdr:claude", agent: "claude", kind: "id", value: "sess-f4" } });
    const writer: PaneWriter = {
      sendInput: async () => undefined,
      sendText: async () => undefined,
      prompt: async () => undefined,
      agentKeys: async () => undefined,
    };
    const binding = { terminalID: "term-1", isAgent: true, kind: "claude", session: "sess-f4", run: { connection: 1, arrival: 1 } };
    const text1 = "/tmp/.adari-attachments-0123456789abcdef0123456789abcdef/attachment-1.png look";
    let readBox!: () => Promise<string>;
    const site: SendSite = {
      writer,
      fresh: async () => true,
      pane: () => pane,
      agent: () => agent,
      run: () => ({ connection: 1, arrival: 1 }),
      inputGeneration: () => inputGen,
      box: {
        site: {
          read: () => readBox(),
          keys: async () => undefined,
          wait: async () => undefined,
        },
        own: () => [],
        sent: () => undefined,
        due: () => false,
        record: () => ({
          end: async () => {
            order.push("record.end");
            return 420;
          },
          since: async (from) => {
            sinceCalls.push(from);
            return [JSON.stringify({ type: "user", sessionId: "sess-f4", message: { role: "user", content: text1 } })];
          },
        }),
      },
    };

    // Normal path: boxBefore completes strictly before record.end(), and since(420) runs.
    readBox = async () => {
      order.push("boxBefore:start");
      await new Promise((r) => setTimeout(r, 10));
      order.push("boxBefore:end");
      return "╭──────────╮\n│ ❯        │\n╰──────────╯\n";
    };
    await sendBound(site, "p1", text1, binding);
    await new Promise((r) => setTimeout(r, 20));
    expect(order.slice(0, 3)).toEqual(["boxBefore:start", "boxBefore:end", "record.end"]);
    expect(sinceCalls).toEqual([420]);

    // Input changed during boxBefore: both baseline and recordFrom must be invalidated so record.since() is never called.
    sinceCalls.length = 0;
    let firstRead = true;
    readBox = async () => {
      if (firstRead) {
        firstRead = false;
        inputGen = 2;
      }
      return "╭──────────╮\n│ ❯        │\n╰──────────╯\n";
    };
    await sendBound(site, "p1", text1, binding);
    await new Promise((r) => setTimeout(r, 20));
    expect(sinceCalls).toEqual([]);
  });

  it("keeps send tokens unique so an old command reader cannot match a new send", async () => {
    const writer: PaneWriter = {
      sendInput: async () => undefined,
      sendText: async () => undefined,
      prompt: async () => undefined,
      agentKeys: async () => undefined,
    };
    const pane = makePane("p-mono", "/work", "codex", "idle");
    const agent = makeAgent("codex", {
      agentStatus: "idle",
      agentSession: { source: "herdr:codex", agent: "codex", kind: "id", value: "codex-s1" },
    });
    const binding = { terminalID: "term-1", isAgent: true, kind: "codex", session: "codex-s1", run: { connection: 1, arrival: 1 } };

    let releaseFirstRead!: () => void;
    const firstReadGate = new Promise<void>((r) => {
      releaseFirstRead = r;
    });
    const answers: { tag: string; kind: string; word?: string }[] = [];
    const clearedBy: string[] = [];
    let resolveFirstDone!: () => void;
    const firstDone = new Promise<void>((r) => {
      resolveFirstDone = r;
    });
    let resolveSecondDone!: () => void;
    const secondDone = new Promise<void>((r) => {
      resolveSecondDone = r;
    });
    const beforeText = "\n  >_ OpenAI Codex (v0.172.0)\n     /tmp/work/sample\n\n› hi\n\n• hello\n\n› Ask Codex to do anything\n\n  GPT-6.2-Sol medium · /tmp/work/sample\n";
    const clearedText = "\n  >_ OpenAI Codex (v0.172.0)\n     /tmp/work/sample\n\n\n\n› Ask Codex to do anything\n\n  GPT-6.2-Sol medium · /tmp/work/sample\n";

    let call1 = 0;
    const site1: SendSite = {
      writer,
      fresh: async () => true,
      pane: () => pane,
      agent: () => agent,
      run: () => ({ connection: 1, arrival: 1 }),
      commandRead: async () => {
        call1 += 1;
        if (call1 === 1) return beforeText;
        await firstReadGate;
        return clearedText;
      },
      agyCleared: () => {
        clearedBy.push("first");
      },
      commandAnswer: (answer, word) => {
        answers.push({ tag: "first", kind: answer.kind, word });
        resolveFirstDone();
      },
    };
    await sendBound(site1, "p-mono", "/clear", binding);

    // Tear down pane send state, then run a brand-new send on the same writer + pane.
    clearPaneSend(writer, "p-mono");
    let call2 = 0;
    const site2: SendSite = {
      writer,
      fresh: async () => true,
      pane: () => pane,
      agent: () => agent,
      run: () => ({ connection: 1, arrival: 1 }),
      commandRead: async () => {
        call2 += 1;
        return call2 === 1 ? beforeText : clearedText;
      },
      agyCleared: () => {
        clearedBy.push("second");
      },
      commandAnswer: (answer, word) => {
        answers.push({ tag: "second", kind: answer.kind, word });
        resolveSecondDone();
      },
    };
    await sendBound(site2, "p-mono", "/clear", binding);
    await secondDone;
    releaseFirstRead();
    await firstDone;
    // Stale first reader MUST be dropped as superseded ("untold", never firing agyCleared),
    // proving clearPaneSend + new sendBound never reused the earlier send token.
    expect(clearedBy).toEqual(["second"]);
    expect(answers.find((a) => a.tag === "first")).toEqual({ tag: "first", kind: "none", word: "untold" });
    expect(answers.find((a) => a.tag === "second")?.word).not.toBe("untold");
  });

  it("passes the inode to ChatFeed so Codex can read appended text without another round trip", async () => {
    const codexId = "019a3c2e-7d41-7b20-9f3e-2c1d0e9f8a7b";
    const filePath = `/fake/.codex/sessions/2026/01/01/rollout-${codexId}.jsonl`;
    const line1 = `${JSON.stringify({ type: "session_meta", payload: { cwd: "/work/proj" } })}\n`;
    const line2 = `${JSON.stringify({ type: "response_item", payload: { type: "message", role: "user", content: [{ type: "input_text", text: "zero rtt plain" }] } })}\n`;
    const line3 = `${JSON.stringify({ type: "response_item", payload: { type: "message", role: "assistant", content: [{ type: "output_text", text: "zero rtt omit" }] } })}\n`;
    let fileBuf = Buffer.from(line1, "utf8");
    const ino = 9001;
    let watchId: string | null = null;
    let zeroByteReads = 0;

    let client!: RelayClient;
    const pipe: RelayPipe = {
      write(text: string) {
        for (const raw of text.split("\n")) {
          if (!raw.trim()) continue;
          const frame = JSON.parse(raw) as Record<string, unknown>;
          if (frame["relay"] === "read") {
            const offset = Number(frame["offset"] ?? 0);
            const max = Number(frame["max"] ?? 0);
            if (max === 0) zeroByteReads += 1;
            const tail = frame["tail"] === undefined ? undefined : Number(frame["tail"]);
            const start = tail === undefined ? offset : Math.max(0, fileBuf.length - tail);
            const slice = fileBuf.subarray(start, start + (tail ?? max));
            client.data(
              Buffer.from(
                `${JSON.stringify({
                  relay: "read",
                  id: frame["id"],
                  size: fileBuf.length,
                  ino,
                  offset: start,
                  data: slice.toString("base64"),
                  ...(frame["omit"] === undefined ? {} : { omitted: [] }),
                })}\n`,
              ),
            );
          } else if (frame["relay"] === "watch") {
            watchId = String(frame["id"]);
          }
        }
      },
      close() {},
    };
    client = new RelayClient(pipe, "/tmp/herdr.sock");
    client.data(Buffer.from('{"relay":"hello","v":1}\n'));

    const reader = new SshTranscriptReader(
      { host: "fixture.invalid", port: 22, username: "fixture", privateKeyPath: "", herdrSession: "default" },
      new PinningHostKeyPolicy(new MemoryPinStore()),
      { relay: async () => client, timeoutMs: 2_000 },
    );
    reader.locate = async () => filePath;
    const feed = new ChatFeed(reader, { pollIntervalMs: 10_000 });
    feed.start(makeSessionRef("codex", { kind: "path", path: filePath }), ["/work/proj"]);
    await feed.loaded();
    for (let i = 0; i < 20 && watchId === null; i += 1) await new Promise((r) => setTimeout(r, 10));
    expect(watchId).not.toBeNull();
    zeroByteReads = 0;

    // Push a v1.2+ grew frame (omitted: []) WITH ino.
    const at2 = fileBuf.length;
    const chunk2 = Buffer.from(line2, "utf8");
    fileBuf = Buffer.concat([fileBuf, chunk2]);
    client.data(
      Buffer.from(
        `${JSON.stringify({ relay: "grew", id: watchId, offset: at2, size: fileBuf.length, ino, data: chunk2.toString("base64"), omitted: [] })}\n`,
      ),
    );
    await new Promise((r) => setTimeout(r, 30));
    expect(JSON.stringify(feed.timeline)).toContain("zero rtt plain");

    // Also push a plain grew frame (no omitted field) WITH ino.
    const at3 = fileBuf.length;
    const chunk3 = Buffer.from(line3, "utf8");
    fileBuf = Buffer.concat([fileBuf, chunk3]);
    client.data(
      Buffer.from(`${JSON.stringify({ relay: "grew", id: watchId, offset: at3, size: fileBuf.length, ino, data: chunk3.toString("base64") })}\n`),
    );
    await new Promise((r) => setTimeout(r, 30));
    expect(JSON.stringify(feed.timeline)).toContain("zero rtt omit");
    expect(zeroByteReads).toBe(0);
    feed.stop();
  });

  it("keeps an empty omission list for large files on v1.2 and reads just one 512 KiB tail on v1.1", async () => {
    const filePath = "/fake/big-plain.jsonl";
    const row = `${JSON.stringify({ type: "user", message: { role: "user", content: "x".repeat(400) } })}\n`;
    const repeats = Math.ceil((1_800 * 1_024) / row.length);
    const bigBuf = Buffer.from(row.repeat(repeats), "utf8");
    expect(bigBuf.length).toBeGreaterThan(1_536 * 1_024);

    // Case 1: v1.2+ capable relay with empty omitted: [] -> exactly ONE read frame!
    const v12Frames: Record<string, unknown>[] = [];
    let client12!: RelayClient;
    client12 = new RelayClient(
      {
        write(text) {
          for (const raw of text.split("\n")) {
            if (!raw.trim()) continue;
            const frame = JSON.parse(raw) as Record<string, unknown>;
            if (frame["relay"] === "read") {
              v12Frames.push(frame);
              const tail = frame["tail"] === undefined ? undefined : Number(frame["tail"]);
              const offset = Number(frame["offset"] ?? 0);
              const max = Number(frame["max"] ?? 0);
              const start = tail === undefined ? offset : Math.max(0, bigBuf.length - tail);
              const slice = bigBuf.subarray(start, start + (tail ?? max));
              client12.data(
                Buffer.from(
                  `${JSON.stringify({
                    relay: "read",
                    id: frame["id"],
                    size: bigBuf.length,
                    ino: 55,
                    offset: start,
                    data: slice.toString("base64"),
                    ...(frame["omit"] === undefined ? {} : { omitted: [] }),
                  })}\n`,
                ),
              );
            }
          }
        },
        close() {},
      },
      "/tmp/herdr.sock",
    );
    client12.data(Buffer.from('{"relay":"hello","v":1}\n'));
    const reader12 = new SshTranscriptReader(
      { host: "fixture.invalid", port: 22, username: "fixture", privateKeyPath: "", herdrSession: "default" },
      new PinningHostKeyPolicy(new MemoryPinStore()),
      { relay: async () => client12, timeoutMs: 2_000 },
    );
    reader12.locate = async () => filePath;
    const feed12 = new ChatFeed(reader12, { pollIntervalMs: 10_000, cold: standardColdLoad });
    feed12.start(makeSessionRef("claude", { kind: "path", path: filePath }));
    await feed12.loaded();
    feed12.stop();
    expect(v12Frames.length).toBe(1);
    expect(v12Frames[0]).toMatchObject({ tail: standardColdLoad.omitWindow, omit: 1_024 });

    // Case 2: v1.1 relay (ignores omit/tail, omits `omitted` field) -> falls back to 512 KiB plainTail and reuses it (no 3rd read).
    const v11Frames: Record<string, unknown>[] = [];
    let client11!: RelayClient;
    client11 = new RelayClient(
      {
        write(text) {
          for (const raw of text.split("\n")) {
            if (!raw.trim()) continue;
            const frame = JSON.parse(raw) as Record<string, unknown>;
            if (frame["relay"] === "read") {
              v11Frames.push(frame);
              const offset = Number(frame["offset"] ?? 0);
              const max = Number(frame["max"] ?? 0);
              const slice = bigBuf.subarray(offset, offset + max);
              client11.data(
                Buffer.from(
                  `${JSON.stringify({
                    relay: "read",
                    id: frame["id"],
                    size: bigBuf.length,
                    ino: 55,
                    offset,
                    data: slice.toString("base64"),
                  })}\n`,
                ),
              );
            }
          }
        },
        close() {},
      },
      "/tmp/herdr.sock",
    );
    client11.data(Buffer.from('{"relay":"hello","v":1}\n'));
    const reader11 = new SshTranscriptReader(
      { host: "fixture.invalid", port: 22, username: "fixture", privateKeyPath: "", herdrSession: "default" },
      new PinningHostKeyPolicy(new MemoryPinStore()),
      { relay: async () => client11, timeoutMs: 2_000 },
    );
    reader11.locate = async () => filePath;
    const feed11 = new ChatFeed(reader11, { pollIntervalMs: 10_000, cold: standardColdLoad });
    feed11.start(makeSessionRef("claude", { kind: "path", path: filePath }));
    await feed11.loaded();
    feed11.stop();
    // Frame 0: initial probe with omit+tail (v1.1 ignores). Frame 1: plainTail 512 KiB tail read, reused by follower (no frame 2).
    expect(v11Frames.length).toBe(2);
    expect(v11Frames[1]).toMatchObject({ offset: bigBuf.length - standardColdLoad.window, max: standardColdLoad.window });
  });

  it("selects the live agent even when an archived one appears first", async () => {
    const archived = makeAgent("claude", {
      paneID: "p-dup",
      agentStatus: "archived",
      archived: { at: "2026-01-01T00:00:00Z" },
      agentSession: { source: "herdr:claude", agent: "claude", kind: "id", value: "old-archived" },
    });
    const live = makeAgent("claude", {
      paneID: "p-dup",
      agentStatus: "idle",
      agentSession: { source: "herdr:claude", agent: "claude", kind: "id", value: "live-session-id" },
    });
    const pane = makePane("p-dup", "/work", "claude", "idle");
    const reader: TranscriptFileReader<TranscriptSessionRef> = {
      async locate(ref) {
        return ref.lookup.kind === "id" && ref.lookup.id === "live-session-id" ? "/fake/live.jsonl" : null;
      },
      async size() {
        return 0;
      },
      async read() {
        return new Uint8Array(0);
      },
    };
    const backend = { transcripts: () => reader };
    const hosts: ChatHosts = {
      backend: () => backend as never,
      pane: () => pane,
      // Simulate HostRegistry.agent returning the first (archived) row:
      agent: () => archived,
      topology: () => ({ workspaces: [], tabs: [], panes: [pane], agents: [archived, live] } as never),
    };
    const service = new ChatService(hosts, "chat:update");
    const events: unknown[] = [];
    const owner = { id: 1, isDestroyed: () => false, send: (_ch: string, ev: unknown) => events.push(ev) };
    service.open(owner, "h1", "p-dup");
    await new Promise((r) => setTimeout(r, 30));
    expect(service.transcriptPath("h1", "p-dup", "live-session-id")).toBe("/fake/live.jsonl");
    expect(service.transcriptPath("h1", "p-dup", "old-archived")).toBeNull();
    service.closeAll();
  });

  it("recognizes wrapped paths with spaces without treating indented prose as part of the path", () => {
    const proseAfterShortPath = [
      "",
      "  >_ OpenAI Codex (v0.172.0)",
      "     /tmp/work/sample",
      "     Waiting for approval",
      "",
      "\u203a Ask Codex to do anything",
      "",
      "  GPT-6.2-Sol medium \u00b7 /tmp/work/sample",
      "",
    ].join("\n");
    expect(codexClearedScreenMatch(proseAfterShortPath)).toBe(false);

    const slashProseAfterShortPath = proseAfterShortPath.replace("Waiting for approval", "Error running /bin/sh");
    expect(codexClearedScreenMatch(slashProseAfterShortPath)).toBe(false);

    const wrappedSpacedSlash = [
      "",
      "  >_ OpenAI Codex (v0.172.0-rc.1)",
      "     ~/Documents/My Projects/",
      "     client app/ios",
      "",
      "\u203a Ask Codex to do anything",
      "",
      "  GPT-6.2-Sol medium \u00b7 ~/Documents/My Projects",
      "",
    ].join("\n");
    expect(codexClearedScreenMatch(wrappedSpacedSlash)).toBe(true);

    const wrappedLongSpaced = [
      "",
      "  >_ OpenAI Codex (v0.172.0)",
      "     /Users/alice/Documents/My Projects/Work",
      "     client app",
      "",
      "\u203a Ask Codex to do anything",
      "",
      "  GPT-6.2-Sol medium \u00b7 /Users/alice",
      "",
    ].join("\n");
    expect(codexClearedScreenMatch(wrappedLongSpaced)).toBe(true);
  });
});
