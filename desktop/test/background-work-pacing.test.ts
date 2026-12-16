// Background work pacing and failure recovery:
// - UploadService defers automatic sweeps on connect and cancels on disconnect, close, or deleteNow.
// - ChangesService overlaps git status with transcript tool reads instead of serializing them.
// - SearchRun throttles rapid per-hit updates while flushing final results immediately.
// - SlashFolderEntries clears entry.reading cleanly when a background refresh rejects.
// - HostRegistry.fresh() retries once on a live session timeout and tags metadata-only updates.

import { afterEach, describe, expect, it, vi } from "vitest";

import { ChangesService, type ChangesHosts } from "../src/main/changes/service";
import { SlashFolderEntries, type SlashFolderReader } from "../src/main/chat/slash-entries";
import type { HerdrHostBackend } from "../src/main/herdr/backend";
import { RequestTimedOutError } from "../src/main/herdr/errors";
import { decodeSessionTopology, type SessionTopology } from "../src/main/herdr/wire";
import { HostRegistry, type HostChangeMeta } from "../src/main/hosts";
import { MemoryUploadSftp } from "../src/main/uploads/memory";
import { UploadService, sweepDeferMs } from "../src/main/uploads/service";
import { uploadAttachment } from "../src/main/uploads/upload";
import type { UploadSweepLog } from "../src/main/uploads/sweep";
import type { ReadOnlyCommandRunner } from "../src/shared/changes/reader";
import type { TranscriptFileReader } from "../src/shared/chat/feed";
import { makeSessionRef, type TranscriptSessionRef } from "../src/shared/chat/locator";
import type { HostView } from "../src/shared/ipc-contract";
import { isFinal, SearchRun, searchPublishIntervalMs, type SearchUpdate } from "../src/shared/search/runner";
import { SearchQuery, type SearchTarget } from "../src/shared/search/search";
import { slashRereadMs } from "../src/shared/slash-menu";
import { claudePath, user } from "./support/chat-lines";
import { SearchFakeRemote, until } from "./support/search-fake";

const encoder = new TextEncoder();

function sampleTopology(): SessionTopology {
  return decodeSessionTopology({
    version: "0.9.5",
    protocol: 22,
    workspaces: [{ workspace_id: "w1", number: 1, label: "app", focused: true, pane_count: 1, tab_count: 1, active_tab_id: "w1:t1", agent_status: "idle" }],
    tabs: [{ tab_id: "w1:t1", workspace_id: "w1", number: 1, label: "main", focused: true, pane_count: 1, agent_status: "idle" }],
    panes: [{ pane_id: "w1:p1", terminal_id: "term", workspace_id: "w1", tab_id: "w1:t1", focused: true, cwd: "/srv/repo", agent: "claude", agent_status: "idle", revision: 1 }],
    layouts: [],
    agents: [
      { pane_id: "w1:p1", agent: "claude", agent_status: "idle", cwd: "/srv/repo", agent_session: { source: "herdr:claude", agent: "claude", kind: "path", value: "/srv/session.jsonl" } },
    ],
  });
}

afterEach(() => {
  vi.useRealTimers();
});

describe("UploadService deferred sweep", () => {
  it("cancels a deferred sweep when the host disconnects, closes, or deleteNow runs before the delay elapses", async () => {
    vi.useFakeTimers();
    const sftp = new MemoryUploadSftp("/Users/fixture");
    const notes = new Map<string, number>();
    const log: UploadSweepLog = { lastSweep: (m) => notes.get(m) ?? null, noteSweep: (m, at) => notes.set(m, at) };
    let sweeps = 0;
    const backend = {
      uploads: () => ({
        machineKey: "me@mac:22",
        upload: (data: Uint8Array, ext: string) => uploadAttachment(sftp, data, ext),
        withFiles: <T>(work: (s: MemoryUploadSftp) => Promise<T>) => {
          sweeps += 1;
          return work(sftp);
        },
      }),
    };

    const service = new UploadService({ backend: () => backend as never }, log, () => 1_793_588_400_000);
    service.hostsChanged([{ id: "mac", state: "connected" } as never]);
    await vi.advanceTimersByTimeAsync(sweepDeferMs - 1_000);
    expect(sweeps).toBe(0);

    // Disconnect cancels the pending sweep.
    service.hostsChanged([{ id: "mac", state: "offline" } as never]);
    await vi.advanceTimersByTimeAsync(sweepDeferMs * 2);
    expect(sweeps).toBe(0);

    // Reconnect schedules again, then close() cancels it cleanly.
    service.hostsChanged([{ id: "mac", state: "connected" } as never]);
    service.close();
    await vi.advanceTimersByTimeAsync(sweepDeferMs * 2);
    expect(sweeps).toBe(0);

    // Reconnect again, then deleteNow() cancels the scheduled automatic sweep.
    service.hostsChanged([{ id: "mac", state: "connected" } as never]);
    await service.deleteNow("mac", () => false);
    const afterDeleteNow = sweeps;
    await vi.advanceTimersByTimeAsync(sweepDeferMs * 2);
    expect(sweeps).toBe(afterDeleteNow);
  });
});

describe("ChangesService git status overlap", () => {
  it("starts git status while the transcript tool read is still pending", async () => {
    const topo = sampleTopology();
    let releaseTranscript: (() => void) | null = null;
    let statusStartedWhileTranscriptPending = false;
    let transcriptResolved = false;

    const transcripts: TranscriptFileReader<TranscriptSessionRef> = {
      locate: async () => "/srv/session.jsonl",
      size: () =>
        new Promise<number>((resolve) => {
          releaseTranscript = () => {
            transcriptResolved = true;
            resolve(0);
          };
        }),
      read: async () => new Uint8Array(),
    };

    const runner: ReadOnlyCommandRunner = {
      runReadOnlyCommand: async (command: string) => {
        if (command.includes("status --porcelain") && !transcriptResolved) {
          statusStartedWhileTranscriptPending = true;
        }
        return "";
      },
    };

    const hostView: HostView = {
      id: "h1",
      name: "Mac",
      kind: "ssh",
      address: "h1.example:22",
      platform: "darwin",
      state: "connected",
      error: null,
      topology: topo,
      fetchedAtMs: 1_000,
    };

    const hosts: ChangesHosts = {
      list: () => [hostView],
      backend: () =>
        ({
          transcripts: () => transcripts,
          changesRunner: () => runner,
        }) as unknown as HerdrHostBackend,
    };

    const service = new ChangesService(hosts);
    const pendingRead = service.agent({ id: 1 }, "h1", "w1:p1");

    // Flush microtasks so both locate() and git status kick off.
    for (let i = 0; i < 10; i += 1) await Promise.resolve();
    expect(statusStartedWhileTranscriptPending).toBe(true);
    expect(releaseTranscript).not.toBeNull();

    releaseTranscript!();
    const state = await pendingRead;
    expect(state).not.toBeNull();
    expect(state!.online).toBe(true);
    service.closeAll();
  });
});

describe("SearchRun publish throttling", () => {
  it("coalesces rapid per-hit updates during reading and flushes final results immediately", async () => {
    const lines = Array.from({ length: 12 }, (_, index) => user(`beacon message ${index + 1}`, `b-${index + 1}`, index * 60));
    const bytes = encoder.encode(lines.join("\n") + "\n");
    let offset = 0;
    let output = `#0:${claudePath}\n`;
    lines.forEach((line, index) => {
      output += `${claudePath}:${index + 1}:${offset}:x\n`;
      offset += encoder.encode(line).length + 1;
    });

    const searched = SearchQuery.make("beacon")!;
    const target: SearchTarget = { paneID: "p1", session: makeSessionRef("claude", { kind: "path", path: claudePath })! };
    const remote = new SearchFakeRemote(output, { files: { [claudePath]: bytes } });

    // Fixed clock inside a single millisecond burst so per-hit publishes are throttled.
    const updates: SearchUpdate[] = [];
    const run = new SearchRun(searched, [target], remote, undefined, searchPublishIntervalMs, () => 1_000);
    run.onUpdate((update) => updates.push(update));
    const final = await until(run, isFinal);
    run.cancel();

    const readingPublishes = updates.filter((u) => u.phase === "reading");
    const donePublishes = updates.filter((u) => u.phase === "done");
    // Unthrottled code emits 1 initial "reading" + 1 per hit (6 total for 5 shown matches);
    // throttled code emits at most the initial "reading" + 1 flush when readLines finishes.
    expect(readingPublishes.length).toBeLessThanOrEqual(2);
    expect(donePublishes).toHaveLength(1);
    expect(final.results.matchesIn("p1")).toHaveLength(5);
  });
});

describe("SlashFolderEntries background rejection recovery", () => {
  it("clears entry.reading on background refresh rejection so a later open refreshes cleanly", async () => {
    let now = 1_000_000;
    let phase: "initial" | "throw" | "recovered" = "initial";

    const fileContent = (file: string): Uint8Array =>
      encoder.encode(file.includes("second") ? "---\ndescription: Second\n---\n" : "---\ndescription: First\n---\n");

    const reader: SlashFolderReader = {
      locate: async () => null,
      size: async (file) => fileContent(file).byteLength,
      read: async (file) => fileContent(file),
      home: async () => "/home/fixture",
      realpath: async (p) => p,
      list: async (folder) => {
        if (folder !== "/home/fixture/.claude/commands") return [];
        if (phase === "throw") {
          // Returning an invalid non-iterable object causes readSlashFolders to reject outside reader.list().catch().
          return null as unknown as string[];
        }
        if (phase === "recovered") return ["first.md", "second.md"];
        return ["first.md"];
      },
    };

    const entries = new SlashFolderEntries(() => now);
    const first = await entries.answer(reader, "m1#1", "claude", "/home/fixture/.claude/projects/-srv/a.jsonl", "/srv");
    expect(first.entries.map((e) => e.name)).toEqual(["first"]);

    // Advance past reread interval; background refresh rejects unexpectedly.
    now += slashRereadMs + 1_000;
    phase = "throw";
    const second = await entries.answer(reader, "m1#1", "claude", "/home/fixture/.claude/projects/-srv/a.jsonl", "/srv");
    expect(second.entries.map((e) => e.name)).toEqual(["first"]);
    expect(second.more).toBe(true);
    // Await background read via more(); must resolve cleanly with prior rows and not leave reading wedged.
    const afterFailure = await entries.more(reader, "m1#1", "claude", "/home/fixture/.claude/projects/-srv/a.jsonl", "/srv");
    expect(afterFailure?.map((e) => e.name)).toEqual(["first"]);

    // Now the folder recovers: the next open MUST start a new refresh instead of staying wedged.
    phase = "recovered";
    const third = await entries.answer(reader, "m1#1", "claude", "/home/fixture/.claude/projects/-srv/a.jsonl", "/srv");
    expect(third.more).toBe(true);
    const afterRecovery = await entries.more(reader, "m1#1", "claude", "/home/fixture/.claude/projects/-srv/a.jsonl", "/srv");
    expect(afterRecovery?.map((e) => e.name)).toEqual(["first", "second"]);
  });
});

describe("HostRegistry.fresh retry and metadataOnly change tagging", () => {
  it("retries fresh() once on a live session timeout and tags metadata-only updates", async () => {
    const topo = sampleTopology();
    let asks = 0;
    const metas: Array<HostChangeMeta | undefined> = [];

    const backend = {
      kind: "ssh",
      connectionEpoch: () => 1,
      snapshot: async () => {
        asks += 1;
        // Ask 1 (initial connect): ok. Ask 2 (fresh first try): timeout. Ask 3 (fresh retry): ok.
        if (asks === 2) throw new RequestTimedOutError(10);
        return topo;
      },
      openTerminal: () => {
        throw new Error("unused");
      },
      transcripts: () => null,
      close: () => undefined,
    } as unknown as HerdrHostBackend;

    const registry = new HostRegistry((_hosts, meta) => {
      metas.push(meta);
    });
    registry.add({ id: "h1", name: "Mac", kind: "ssh", address: "h1.example:22", platform: "darwin" }, backend);
    await registry.refresh("h1");
    expect(registry.list()[0]!.state).toBe("connected");
    expect(metas.every((m) => m?.metadataOnly === false)).toBe(true);

    // fresh() encounters one timeout on live epoch 1, retries once, succeeds, and stays connected.
    const ok = await registry.fresh("h1");
    expect(ok).toBe(true);
    expect(asks).toBe(3);
    expect(registry.list()[0]!.state).toBe("connected");

    // Metadata-only setters tag onChange with metadataOnly: true.
    const beforeMeta = metas.length;
    registry.setUpdateReady("h1", ["w1:p1"]);
    registry.setIntegrations("h1", { incarnation: 1, connection: 1, epoch: 1, tools: [] } as never);
    registry.setStartScreens("h1", { incarnation: 1, connection: 1, epoch: 1, panes: {} } as never);
    registry.setSharedSidebar("h1", {
      incarnation: 1,
      connection: 1,
      epoch: 1,
      read: "loaded",
      place: { address: "h1.example:22", session: "default" },
      arrangement: { order: [], folded: [] },
    } as never);

    const addedMetas = metas.slice(beforeMeta);
    expect(addedMetas).toHaveLength(4);
    expect(addedMetas.every((m) => m?.metadataOnly === true)).toBe(true);
    registry.close();
  });
});
