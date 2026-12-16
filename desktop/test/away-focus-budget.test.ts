// Away focus pacing and unchanged transcript skip: brief focus switches under 5 minutes
// do not trigger a background scan unless the user explicitly opens Away; live event streams
// avoid redundant refreshAll() snapshots; and unchanged transcripts skip reading bytes.

import { describe, expect, it } from "vitest";

import { AwayService, awayMinBlurSeconds, type AwayHosts } from "../src/main/away/service";
import { MemorySinceStore } from "../src/main/away/since-store";
import type { HerdrHostBackend } from "../src/main/herdr/backend";
import { decodeSessionTopology, type SessionTopology } from "../src/main/herdr/wire";
import type { AwayPane } from "../src/shared/away/digest";
import {
  awayMtimeSkewSeconds,
  collectAway,
  type AwayTranscriptCacheEntry,
  type AwayTranscriptReader,
} from "../src/shared/away/readers";
import { TranscriptNotFoundError } from "../src/shared/chat/feed";
import type { TranscriptSessionRef } from "../src/shared/chat/locator";
import type { RemoteCommandOutput, RemoteCommandRunner } from "../src/shared/remote-command";
import type { HostView } from "../src/shared/ipc-contract";
import { json } from "./support/chat-lines";

const start = Date.parse("2026-11-02T09:00:00.000Z") / 1000;
const iso = (seconds: number): string => new Date(seconds * 1000).toISOString();
const transcriptPath = "/home/fixture/.claude/projects/-srv-app/5b1d7c2e-8f3a-4e6b-9c0d-1a2b3c4d5e6f.jsonl";

const flush = async (): Promise<void> => {
  for (let i = 0; i < 15; i += 1) await new Promise((resolve) => setImmediate(resolve));
};

function exchange(time: number, index: number): string {
  return (
    json({ type: "user", uuid: `u${index}`, timestamp: iso(time), cwd: "/srv/app", isSidechain: false, message: { role: "user", content: `Question ${index}` } }) +
    "\n" +
    json({
      type: "assistant",
      uuid: `a${index}`,
      timestamp: iso(time + 30),
      isSidechain: false,
      message: { id: `msg_${index}`, role: "assistant", type: "message", stop_reason: "end_turn", content: [{ type: "text", text: `Answer ${index}` }] },
    }) +
    "\n"
  );
}

function topology(): SessionTopology {
  return decodeSessionTopology({
    version: "0.9.5",
    protocol: 22,
    workspaces: [{ workspace_id: "w1", number: 1, label: "app", focused: true, pane_count: 1, tab_count: 1, active_tab_id: "w1:t1", agent_status: "done" }],
    tabs: [{ tab_id: "w1:t1", workspace_id: "w1", number: 1, label: "main", focused: true, pane_count: 1, agent_status: "done" }],
    panes: [{ pane_id: "p1", terminal_id: "t-p1", workspace_id: "w1", tab_id: "w1:t1", focused: true, cwd: "/srv/app", agent: "claude", agent_status: "done", revision: 1 }],
    layouts: [],
    agents: [
      { pane_id: "p1", agent: "claude", agent_status: "done", cwd: "/srv/app", agent_session: { source: "herdr:claude", agent: "claude", kind: "path", value: transcriptPath } },
    ],
  });
}

class CountingReader implements AwayTranscriptReader {
  text = "";
  mtime: number | null = null;
  reads = 0;
  stats = 0;
  sizes = 0;

  constructor(private readonly exposeStat: boolean) {}

  locate(): Promise<string | null> {
    return Promise.resolve(transcriptPath);
  }

  size(file: string): Promise<number> {
    this.sizes += 1;
    if (file !== transcriptPath) return Promise.reject(new TranscriptNotFoundError(file));
    return Promise.resolve(Buffer.byteLength(this.text));
  }

  read(_file: string, offset: number, maxBytes: number): Promise<Uint8Array> {
    this.reads += 1;
    return Promise.resolve(new Uint8Array(Buffer.from(this.text).subarray(offset, offset + maxBytes)));
  }

  stat = (file: string) => {
    if (!this.exposeStat) return Promise.resolve(null);
    this.stats += 1;
    if (file !== transcriptPath) return Promise.reject(new TranscriptNotFoundError(file));
    return Promise.resolve({ size: Buffer.byteLength(this.text), mtime: this.mtime ?? start });
  };
}

class QuietRunner implements RemoteCommandRunner {
  runs = 0;
  run(): Promise<RemoteCommandOutput> {
    this.runs += 1;
    return Promise.resolve({ bytes: new Uint8Array(), truncated: false });
  }
}

function makeHost(id: string, topo: SessionTopology): HostView {
  return {
    id,
    name: `Host ${id}`,
    kind: "ssh",
    address: `${id}.example:22`,
    platform: "darwin",
    state: "connected",
    error: null,
    topology: topo,
    fetchedAtMs: start * 1000,
  };
}

describe("AwayService focus budget and live-event avoidance", () => {
  it("skips automatic scan after brief blurs under 5 minutes, scans after 5 minutes, and refreshes immediately on open()", async () => {
    let now = start;
    const reader = new CountingReader(true);
    reader.text = exchange(start - 600, 1);
    reader.mtime = start - 500;
    const runner = new QuietRunner();
    const topo = topology();
    const host = makeHost("m1", topo);
    let refreshAllCalls = 0;

    const hosts: AwayHosts = {
      list: () => [host],
      backend: () =>
        ({
          transcripts: () => reader,
          commands: () => runner,
        }) as unknown as HerdrHostBackend,
      refreshAll: async () => {
        refreshAllCalls += 1;
        return [host];
      },
      eventsLive: () => true,
      refresh: async () => undefined,
    };

    const service = new AwayService({ hosts, store: new MemorySinceStore(), send: () => undefined, now: () => now });

    // First focus starts initial visit without calling refreshAll because eventsLive is true.
    service.focus();
    await flush();
    expect(refreshAllCalls).toBe(0);
    expect(runner.runs).toBe(1);
    expect(reader.reads).toBe(1);
    service.shown();

    // Brief 30 s blur/focus: must NOT trigger another scan.
    now += 60;
    service.blur();
    now += 30;
    service.focus();
    await flush();
    expect(runner.runs).toBe(1);
    expect(reader.reads).toBe(1);
    expect(refreshAllCalls).toBe(0);

    // Explicit open() while focused after a brief blur MUST refresh immediately.
    service.open();
    await flush();
    expect(runner.runs).toBe(2);
    // Unchanged (size, mtime) transcript skips reading bytes on the second visit.
    expect(reader.reads).toBe(1);

    // Blur for at least awayMinBlurSeconds (5 minutes): automatic focus() runs a scan again.
    now += 10;
    service.blur();
    now += awayMinBlurSeconds;
    service.focus();
    await flush();
    expect(runner.runs).toBe(3);
    expect(reader.reads).toBe(1);

    service.close();
  });

  it("refreshes only hosts without live sidebar events and reads live hosts immediately", async () => {
    const topo = topology();
    const liveHost = makeHost("live", topo);
    const pollHost = makeHost("poll", topo);
    let refreshAllCalls = 0;
    const refreshedIds: string[] = [];

    const hosts: AwayHosts = {
      list: () => [liveHost, pollHost],
      backend: () => ({ transcripts: () => null, commands: () => null }) as unknown as HerdrHostBackend,
      refreshAll: async () => {
        refreshAllCalls += 1;
        return [liveHost, pollHost];
      },
      eventsLive: (id) => id === "live",
      refresh: async (id) => {
        refreshedIds.push(id);
      },
    };

    const service = new AwayService({ hosts, store: new MemorySinceStore(), send: () => undefined, now: () => start });
    service.focus();
    await flush();

    expect(refreshAllCalls).toBe(0);
    expect(refreshedIds).toEqual(["poll"]);
    service.close();
  });
});

describe("Away transcript skip by stat and size cache", () => {
  const pane: AwayPane = {
    paneID: "p1",
    name: "app",
    kind: "claude",
    status: "done",
    statusSince: start - 1_000,
    folder: "/srv/app",
    session: {
      source: "herdr:claude",
      ref: { format: "claude", lookup: { kind: "path", path: transcriptPath } } as TranscriptSessionRef,
      paneFolders: ["/srv/app"],
    },
  };

  it("skips reading bytes on first visit when mtime is older than since minus skew allowance", async () => {
    const reader = new CountingReader(true);
    reader.text = exchange(start - 7_200, 1);
    reader.mtime = start - 3_600 - awayMtimeSkewSeconds - 10;
    const cache = new Map<string, AwayTranscriptCacheEntry>();

    const result = await collectAway({
      id: "m1",
      name: "Mac",
      since: start - 3_600,
      panes: [pane],
      reader,
      runner: null,
      transcriptCache: cache,
    });

    expect(reader.stats).toBe(1);
    expect(reader.reads).toBe(0);
    expect(result.panes[0]!.transcript.kind).toBe("read");
  });

  it("skips reading bytes on subsequent visits when size is unchanged even without stat(), and re-reads when size grows", async () => {
    const baseReader = new CountingReader(false);
    // Remove stat method to exercise the size-only remote path.
    const sizeOnlyReader: AwayTranscriptReader = {
      locate: () => baseReader.locate(),
      size: (file) => baseReader.size(file),
      read: (file, offset, max) => baseReader.read(file, offset, max),
    };
    baseReader.text = exchange(start - 500, 1);
    const cache = new Map<string, AwayTranscriptCacheEntry>();

    await collectAway({
      id: "m1",
      name: "Mac",
      since: start - 1_000,
      panes: [pane],
      reader: sizeOnlyReader,
      runner: null,
      transcriptCache: cache,
    });
    expect(baseReader.reads).toBe(1);

    // Same file size on a newer since window: no bytes read.
    await collectAway({
      id: "m1",
      name: "Mac",
      since: start - 100,
      panes: [pane],
      reader: sizeOnlyReader,
      runner: null,
      transcriptCache: cache,
    });
    expect(baseReader.reads).toBe(1);

    // File grows with a new exchange: re-reads tail and picks up new activity.
    baseReader.text += exchange(start - 50, 2);
    const updated = await collectAway({
      id: "m1",
      name: "Mac",
      since: start - 100,
      panes: [pane],
      reader: sizeOnlyReader,
      runner: null,
      transcriptCache: cache,
    });
    expect(baseReader.reads).toBe(2);
    expect(updated.panes[0]!.transcript.kind).toBe("read");
    if (updated.panes[0]!.transcript.kind === "read") {
      expect(updated.panes[0]!.transcript.activity.turnsFinished).toBe(1);
      expect(updated.panes[0]!.transcript.activity.lastReply?.lines[0]).toBe("Answer 2");
    }
  });
});
