// Relay compression, timeouts and pane prefetching on slow connections.
// 1. Gzip-compressed relay launch round-trip through real /bin/sh + /usr/bin/gzip -dc.
// 2. Gzip wire compression for large read/grew frames, bomb-safe decompression caps, and unknown encoding rejection.
// 3. Backward compatibility with non-gzip frames and relays without the gzip capability.
// 4. WAN-safe timeouts, smoothed RTT adaptation, and bounded automatic relay retry on the same SSH connection.
// 5. Live timeline preservation on transient read/timeout errors vs terminal errors.
// 6. RTT-adaptive LiveReads pacing and active-chat bandwidth priority (deferring warming while catching up).

import { spawn } from "node:child_process";
import { EventEmitter } from "node:events";
import { appendFileSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import { gzipSync } from "node:zlib";

import { afterEach, describe, expect, it, vi } from "vitest";

import { defaultRoundTripTimeoutMs } from "../src/main/herdr/commands";
import {
  adaptiveWakePingMs,
  RelayClient,
  relayHelloMs,
  relayLaunchCommand,
  relayMaxRetries,
  relayMaxWakePingMs,
  relayPingEveryMs,
  relayRetryDelayMs,
  relaySilenceMs,
  relayWakePingMs,
} from "../src/main/herdr/relay";
import { relayScript } from "../src/main/herdr/relay-script";
import { SshHerdrTransport } from "../src/main/herdr/ssh";
import type { HerdrHostBackend } from "../src/main/herdr/backend";
import { ChatService, type ChatHosts } from "../src/main/chat/service";
import { LiveReads, type LiveHosts } from "../src/main/chat/live-reads";
import { ChatFeed, liveFailureLimit, type ChatFeedUpdate } from "../src/shared/chat/feed";
import { adaptiveLiveReadIntervalMs } from "../src/shared/chat/live-reader";
import type { ChatLiveEvent } from "../src/shared/ipc-contract";
import { claudePath, claudeSession, eventually, FakeTranscriptReader, reply, text, user } from "./support/chat-lines";

const cleanups: (() => void)[] = [];

afterEach(() => {
  vi.useRealTimers();
  for (const cleanup of cleanups.splice(0).reverse()) {
    try {
      cleanup();
    } catch {
      // best effort cleanup
    }
  }
});

interface MockRelayPair {
  client: RelayClient;
  sent: Record<string, unknown>[];
  out: (frame: Record<string, unknown>) => void;
  close: () => void;
}

function makeMockRelay(helloFrame: Record<string, unknown> = { relay: "hello", v: 1, caps: ["locate", "gzip"] }): MockRelayPair {
  const sent: Record<string, unknown>[] = [];
  const pipe = {
    write: (frame: string) => {
      for (const raw of frame.split("\n")) {
        if (raw !== "") sent.push(JSON.parse(raw) as Record<string, unknown>);
      }
    },
    close: () => undefined,
  };
  const client = new RelayClient(pipe, "/fake/herdr.sock");
  const out = (frame: Record<string, unknown>): void => {
    client.data(Buffer.from(`${JSON.stringify(frame)}\n`));
  };
  out(helloFrame);
  return { client, sent, out, close: () => client.close() };
}

describe("WAN resilience: gzip relay launch and wire compression", () => {
  it("gzip-compressed relay launch round-trips through /bin/sh and advertises gzip capability", async () => {
    const launch = relayLaunchCommand("default", relayScript);
    const bytes = Buffer.byteLength(launch, "utf8");
    expect(bytes).toBeLessThan(15_000);
    expect(launch).toContain('| (base64 -d 2>/dev/null || base64 -D) | "$GZIP" -dc');

    const dir = mkdtempSync(path.join(tmpdir(), "wan-launch-"));
    cleanups.push(() => rmSync(dir, { recursive: true, force: true }));
    const file = path.join(dir, "transcript.jsonl");
    const bigLine = `${"a".repeat(24 * 1024)}\n`;
    writeFileSync(file, bigLine, "utf8");

    const perlStart = launch.indexOf("PERL=$(command -v perl");
    expect(perlStart).toBeGreaterThan(0);
    const perlExec = launch.slice(perlStart, -1);

    const child = spawn("/bin/sh", ["-c", `SOCKET=/dev/null; ${perlExec}`], {
      env: { ...process.env, HOME: dir, XDG_CONFIG_HOME: path.join(dir, "cfg") },
      stdio: ["pipe", "pipe", "ignore"],
    });
    cleanups.push(() => child.kill("SIGKILL"));

    const rawFrames: Record<string, unknown>[] = [];
    let buffer = "";
    const client = new RelayClient(
      {
        write: (frame: string) => {
          child.stdin!.write(frame);
        },
        close: () => {
          child.kill("SIGKILL");
        },
      },
      path.join(dir, "cfg", "herdr", "herdr.sock"),
    );
    cleanups.push(() => client.close());
    child.stdout!.on("data", (chunk: Buffer) => {
      buffer += chunk.toString("utf8");
      for (;;) {
        const nl = buffer.indexOf("\n");
        if (nl < 0) break;
        const raw = buffer.slice(0, nl);
        buffer = buffer.slice(nl + 1);
        if (raw !== "") rawFrames.push(JSON.parse(raw) as Record<string, unknown>);
      }
      client.data(chunk);
    });
    child.on("close", () => client.close());

    expect(await client.hello).toBe(true);
    expect(client.supportsGzip).toBe(true);

    // Large (> 4 KiB) compressible read comes back gzip-compressed on the wire and decodes identically.
    const read = await client.read(file, 0, 64 * 1024, 5_000);
    expect(read).not.toBeNull();
    expect(Buffer.from(read!.data).toString("utf8")).toBe(bigLine);
    const readFrame = rawFrames.find((frame) => frame["relay"] === "read");
    expect(readFrame?.["encoding"]).toBe("gzip");
    expect(String(readFrame?.["data"]).length).toBeLessThan(1_024);

    // Watch growth > 4 KiB also comes back gzip-compressed and decodes cleanly.
    const grewChunks: Uint8Array[] = [];
    const watch = client.watch(file, Buffer.byteLength(bigLine, "utf8"), {
      grew: (_offset, _size, bytesGot) => grewChunks.push(bytesGot),
      reset: () => undefined,
      gone: () => undefined,
      ended: () => undefined,
    });
    const growth = `${"b".repeat(16 * 1024)}\n`;
    appendFileSync(file, growth, "utf8");
    expect(await eventually(() => grewChunks.length > 0, 5_000)).toBe(true);
    expect(Buffer.from(grewChunks[0]!).toString("utf8")).toBe(growth);
    const grewFrame = rawFrames.find((frame) => frame["relay"] === "grew");
    expect(grewFrame?.["encoding"]).toBe("gzip");
    expect(String(grewFrame?.["data"]).length).toBeLessThan(1_024);
    watch.close();
  });

  it("rejects decompression bombs exceeding requested read or growth coverage and rejects unknown encodings", async () => {
    const r = makeMockRelay();
    cleanups.push(r.close);
    expect(await r.client.hello).toBe(true);
    expect(r.client.supportsGzip).toBe(true);

    // Bomb payload: 1 MiB of zeroes compresses to ~1 KiB, but caller only asked for 16 KiB.
    const bomb = gzipSync(Buffer.alloc(1024 * 1024, 0x00), { level: 9 }).toString("base64");
    const bombRead = r.client.read("/tmp/bomb.jsonl", 0, 16 * 1024, 5_000);
    const readId = String(r.sent.at(-1)!["id"]);
    expect(r.sent.at(-1)!["gzip"]).toBe(true);
    r.out({
      relay: "read",
      id: readId,
      size: 1024 * 1024,
      offset: 0,
      encoding: "gzip",
      data: bomb,
    });
    await expect(bombRead).rejects.toThrow();

    // Unknown encoding is rejected cleanly.
    const badEnc = r.client.read("/tmp/bad.jsonl", 0, 16 * 1024, 5_000);
    const badId = String(r.sent.at(-1)!["id"]);
    r.out({
      relay: "read",
      id: badId,
      size: 16,
      offset: 0,
      encoding: "brotli",
      data: Buffer.from("hello").toString("base64"),
    });
    await expect(badEnc).rejects.toThrow();

    // Decompression bomb on a watch grew frame is dropped (never delivered).
    let grewCount = 0;
    const watch = r.client.watch("/tmp/w.jsonl", 0, {
      grew: () => {
        grewCount += 1;
      },
      reset: () => undefined,
      gone: () => undefined,
      ended: () => undefined,
    });
    const watchId = String(r.sent.at(-1)!["id"]);
    expect(r.sent.at(-1)!["gzip"]).toBe(true);
    r.out({
      relay: "grew",
      id: watchId,
      offset: 0,
      size: 128,
      encoding: "gzip",
      data: bomb,
    });
    expect(grewCount).toBe(0);
    watch.close();
  });

  it("stays backward compatible with older relays that do not advertise gzip", async () => {
    const r = makeMockRelay({ relay: "hello", v: 1, caps: ["locate"] });
    cleanups.push(r.close);
    expect(await r.client.hello).toBe(true);
    expect(r.client.supportsGzip).toBe(false);

    const readPromise = r.client.read("/tmp/plain.jsonl", 0, 4096, 5_000);
    const readReq = r.sent.at(-1)!;
    expect(readReq["gzip"]).toBeUndefined();
    r.out({
      relay: "read",
      id: String(readReq["id"]),
      size: 5,
      ino: 7,
      offset: 0,
      data: Buffer.from("hello").toString("base64"),
    });
    const result = await readPromise;
    expect(Buffer.from(result!.data).toString("utf8")).toBe("hello");

    const watch = r.client.watch("/tmp/plain.jsonl", 5, {
      grew: () => undefined,
      reset: () => undefined,
      gone: () => undefined,
      ended: () => undefined,
    });
    const watchReq = r.sent.at(-1)!;
    expect(watchReq["gzip"]).toBeUndefined();
    watch.close();
  });
});

describe("WAN resilience: timeouts, RTT adaptation, and bounded automatic relay retry", () => {
  it("uses WAN-safe default timeout and liveness budgets and scales wakeCheck with smoothed RTT", async () => {
    expect(defaultRoundTripTimeoutMs).toBe(20_000);
    expect(relayHelloMs).toBe(12_000);
    expect(relayPingEveryMs).toBe(10_000);
    expect(relaySilenceMs).toBe(30_000);
    expect(relayWakePingMs).toBe(5_000);
    expect(relayMaxWakePingMs).toBe(8_000);
    expect(relayRetryDelayMs).toBe(5_000);
    expect(relayMaxRetries).toBe(2);

    expect(adaptiveWakePingMs(null)).toBe(5_000);
    expect(adaptiveWakePingMs(400)).toBe(5_000);
    expect(adaptiveWakePingMs(1_000)).toBe(6_000);
    expect(adaptiveWakePingMs(2_000)).toBe(8_000);

    vi.useFakeTimers();
    const r = makeMockRelay();
    cleanups.push(r.close);
    await r.client.hello;
    expect(r.client.observedRttMs).toBeNull();

    // Measure RTT across pings: first sample initializes smoothed RTT.
    const firstPing = r.client.ping(5_000);
    const firstId = String(r.sent.at(-1)!["id"]);
    await vi.advanceTimersByTimeAsync(1_000);
    r.out({ relay: "pong", id: firstId });
    expect(await firstPing).toBe(true);
    expect(r.client.observedRttMs).toBe(1_000);

    // At 1000 ms smoothed RTT, wakeCheck deadline scales to 6000 ms (6 * 1000 ms).
    let wakeResult: boolean | null = null;
    void r.client.wakeCheck().then((ok) => (wakeResult = ok));
    await vi.advanceTimersByTimeAsync(5_999);
    expect(wakeResult).toBeNull();
    await vi.advanceTimersByTimeAsync(1);
    expect(wakeResult).toBe(false);
  });

  it("retries initial relay hello failure up to 2 times on the same SSH connection without blocking callers, then stops", async () => {
    vi.useFakeTimers();
    let execCalls = 0;
    const fakeClient = Object.assign(new EventEmitter(), {
      exec: (_command: string, callback: (error: Error | undefined, channel: unknown) => void) => {
        execCalls += 1;
        // Silent channel that never sends hello.
        const ch = Object.assign(new EventEmitter(), { stderr: new EventEmitter(), write: () => true, close: () => void ch.emit("close") });
        callback(undefined, ch);
      },
      end: () => {
        fakeClient.emit("end");
        fakeClient.emit("close");
      },
    });
    const transport = new SshHerdrTransport({ host: "fake.invalid", port: 22, username: "fixture", herdrSession: "fixture" } as never, {} as never, {
      connect: async () => fakeClient,
      relayScript: "# fake",
    } as never);
    cleanups.push(() => transport.close());

    // Initial open times out at 12 s and returns null so callers use fallback immediately.
    let initial: unknown = "pending";
    void transport.openRelay().then((r) => (initial = r));
    await vi.advanceTimersByTimeAsync(relayHelloMs);
    expect(initial).toBeNull();
    expect(execCalls).toBe(1);

    // Active callers immediately get null without blocking while retry timer is pending.
    expect(await transport.openRelay()).toBeNull();

    // Retry 1 fires after 5 s delay, then times out after 12 s.
    await vi.advanceTimersByTimeAsync(relayRetryDelayMs);
    expect(execCalls).toBe(2);
    await vi.advanceTimersByTimeAsync(relayHelloMs);

    // Retry 2 fires after 5 s delay, then times out after 12 s.
    await vi.advanceTimersByTimeAsync(relayRetryDelayMs);
    expect(execCalls).toBe(3);
    await vi.advanceTimersByTimeAsync(relayHelloMs);

    // No further retries after maxRetries (2).
    await vi.advanceTimersByTimeAsync(60_000);
    expect(execCalls).toBe(3);
  });

  it("upgrades seamlessly to the relay when an automatic retry succeeds on the same SSH connection", async () => {
    vi.useFakeTimers();
    let execCalls = 0;
    const fakeClient = Object.assign(new EventEmitter(), {
      exec: (_command: string, callback: (error: Error | undefined, channel: unknown) => void) => {
        execCalls += 1;
        const ch = Object.assign(new EventEmitter(), { stderr: new EventEmitter(), write: () => true, close: () => void ch.emit("close") });
        callback(undefined, ch);
        if (execCalls === 2) {
          queueMicrotask(() => ch.emit("data", Buffer.from('{"relay":"hello","v":1,"caps":["locate","gzip"]}\n')));
        }
      },
      end: () => {
        fakeClient.emit("end");
        fakeClient.emit("close");
      },
    });
    const transport = new SshHerdrTransport({ host: "fake.invalid", port: 22, username: "fixture", herdrSession: "fixture" } as never, {} as never, {
      connect: async () => fakeClient,
      relayScript: "# fake",
    } as never);
    cleanups.push(() => transport.close());

    let initial: unknown = "pending";
    void transport.openRelay().then((r) => (initial = r));
    await vi.advanceTimersByTimeAsync(relayHelloMs);
    expect(initial).toBeNull();
    expect(execCalls).toBe(1);

    // Retry 1 fires after 5 s and succeeds, upgrading future callers to the live relay.
    await vi.advanceTimersByTimeAsync(relayRetryDelayMs);
    await vi.advanceTimersByTimeAsync(0);
    expect(execCalls).toBe(2);
    const upgraded = await transport.openRelay();
    expect(upgraded).not.toBeNull();
    expect(upgraded?.up).toBe(true);
    expect(upgraded?.supportsGzip).toBe(true);
  });
});

describe("WAN resilience: live timeline preservation vs hard terminal errors", () => {
  it("preserves a live timeline with turns across >= 6 transient failures and still fails hard on terminal notFound", async () => {
    expect(liveFailureLimit).toBe(6);
    const reader = new FakeTranscriptReader();
    reader.put(claudePath, `${user("keep me visible", "u1", 1)}\n`, claudePath);
    const feed = new ChatFeed(reader, { pollIntervalMs: 10 });
    cleanups.push(() => feed.stop());

    const updates: ChatFeedUpdate[] = [];
    const unsub = feed.subscribe((u) => updates.push(u));
    cleanups.push(unsub);

    feed.start(claudeSession);
    expect(await eventually(() => feed.state.status === "live" && feed.timeline.turns.length === 1)).toBe(true);

    // 7 consecutive transient size errors: stays live with turns preserved and enters reconnecting.
    reader.failNextSizes(7);
    expect(await eventually(() => feed.reconnecting === true, 5_000)).toBe(true);
    expect(feed.state).toEqual({ status: "live" });
    expect(feed.timeline.turns).toHaveLength(1);
    expect(updates.some((u) => u.state.status === "unavailable")).toBe(false);

    // Next successful read clears reconnecting and delivers appended turn.
    reader.append(claudePath, `${user("new message", "u2", 5)}\n`);
    expect(await eventually(() => !feed.reconnecting && feed.timeline.turns.length === 2, 5_000)).toBe(true);

    // Terminal notFound still transitions cleanly to unavailable.
    reader.remove(claudePath);
    expect(await eventually(() => feed.state.status === "unavailable" && feed.state.reason === "notFound", 5_000)).toBe(true);
  });
});

describe("WAN resilience: RTT-adaptive LiveReads pacing and active-chat bandwidth priority", () => {
  it("keeps 400 ms live-read pacing <= 150 ms RTT and scales up to 1500 ms at high RTT", async () => {
    expect(adaptiveLiveReadIntervalMs(null)).toBe(400);
    expect(adaptiveLiveReadIntervalMs(50)).toBe(400);
    expect(adaptiveLiveReadIntervalMs(150)).toBe(400);
    expect(adaptiveLiveReadIntervalMs(200)).toBe(500);
    expect(adaptiveLiveReadIntervalMs(400)).toBe(1_000);
    expect(adaptiveLiveReadIntervalMs(500)).toBe(1_250);
    expect(adaptiveLiveReadIntervalMs(800)).toBe(1_500);

    vi.useFakeTimers();
    let rttMs: number | null = 40;
    let reads = 0;
    const hosts: LiveHosts = {
      backend: () =>
        ({
          observedRttMs: () => rttMs,
          promptIO: () => ({
            paneRead: async () => {
              reads += 1;
              return "Claude Code\nworking...\n";
            },
          }),
        }) as unknown as HerdrHostBackend,
      connection: () => 1,
      connectionIdentity: () => ({ incarnation: 1, epoch: 1 }),
      pane: () => ({ paneID: "p1", terminalID: "t1", agentStatus: "working", agent: "claude" }) as never,
      agent: () => ({ paneID: "p1", agent: "claude", agentStatus: "working", agentSession: { source: "herdr:claude", agent: "claude", kind: "id", value: "s1" } }) as never,
    };
    const owner = { id: 1, isDestroyed: () => false, send: () => undefined };
    const events: ChatLiveEvent[] = [];
    const liveReads = new LiveReads(
      hosts,
      () => [{ owner, slot: "main", follow: 1, hostId: "h1", paneId: "p1" }],
      (_chat, event) => events.push(event),
      { intervalMs: 400 },
    );
    cleanups.push(() => liveReads.closeAll());

    liveReads.sync();
    await vi.advanceTimersByTimeAsync(0);
    expect(reads).toBe(1);

    // Raise observed RTT to 400 ms before read #2 finishes so the next sleep uses 1000 ms.
    rttMs = 400;
    await vi.advanceTimersByTimeAsync(400);
    expect(reads).toBe(2);

    // Next read waits 1000 ms (400 * 2.5).
    await vi.advanceTimersByTimeAsync(999);
    expect(reads).toBe(2);
    // Raise observed RTT to 800 ms before read #3 fires so the following sleep caps at 1500 ms.
    rttMs = 800;
    await vi.advanceTimersByTimeAsync(1);
    expect(reads).toBe(3);

    // Next read waits 1500 ms (capped).
    await vi.advanceTimersByTimeAsync(1_499);
    expect(reads).toBe(3);
    await vi.advanceTimersByTimeAsync(1);
    expect(reads).toBe(4);
    expect(events.length).toBeGreaterThan(0);
  });

  it("defers background pane warming on a host while an active on-screen chat on that host is catching up", async () => {
    const readerB = new FakeTranscriptReader();
    const sidA1 = "11111111-1111-4111-8111-111111111111";
    const sidA2 = "22222222-2222-4222-8222-222222222222";
    const sidB1 = "33333333-3333-4333-8333-333333333333";
    const pathA1 = `/Users/fixture/.claude/projects/-proj/${sidA1}.jsonl`;
    const pathA2 = `/Users/fixture/.claude/projects/-proj/${sidA2}.jsonl`;
    const pathB1 = `/Users/fixture/.claude/projects/-proj/${sidB1}.jsonl`;
    const body = (label: string) => text([user(`ask ${label}`, `u-${label}`, 1), reply(`ans ${label}`, `a-${label}`, 2, true)]);

    const filesA = new Map<string, Uint8Array>([
      [pathA1, new TextEncoder().encode(body("a1"))],
      [pathA2, new TextEncoder().encode(body("a2"))],
    ]);
    let holdA1 = true;
    let releaseA1: (() => void) | null = null;
    const transcriptsA = {
      locate: async (ref: { lookup: { id?: string; value?: string } }) =>
        (ref.lookup.id ?? ref.lookup.value) === sidA1 ? pathA1 : pathA2,
      size: async (p: string) => filesA.get(p)!.length,
      read: async (p: string, offset: number, maxBytes: number) => {
        if (p === pathA1 && holdA1) {
          await new Promise<void>((resolve) => {
            releaseA1 = resolve;
          });
        }
        return filesA.get(p)!.subarray(offset, offset + maxBytes);
      },
    };
    readerB.put(pathB1, body("b1"), pathB1);

    const backends: Record<string, HerdrHostBackend> = {
      hostA: { transcripts: () => transcriptsA } as unknown as HerdrHostBackend,
      hostB: { transcripts: () => readerB } as unknown as HerdrHostBackend,
    };
    const panes = [
      { hostId: "hostA", paneId: "pA1", session: sidA1, status: "working" },
      { hostId: "hostA", paneId: "pA2", session: sidA2, status: "working" },
      { hostId: "hostB", paneId: "pB1", session: sidB1, status: "working" },
    ];
    const hosts = {
      backend: (id: string) => backends[id] ?? null,
      pane: (hostId: string, paneId: string) => {
        const p = panes.find((item) => item.hostId === hostId && item.paneId === paneId);
        return p === undefined ? null : { paneID: paneId, terminalID: `t-${paneId}`, agent: "claude", cwd: "/Users/fixture/proj", agentStatus: p.status };
      },
      agent: (hostId: string, paneId: string) => {
        const p = panes.find((item) => item.hostId === hostId && item.paneId === paneId);
        return p === undefined
          ? null
          : {
              paneID: paneId,
              agent: "claude",
              cwd: "/Users/fixture/proj",
              agentStatus: p.status,
              agentSession: { source: "herdr:claude", agent: "claude", kind: "id", value: p.session },
            };
      },
      agentPanes: () => panes.map(({ hostId, paneId }) => ({ hostId, paneId })),
    } as unknown as ChatHosts;

    const service = new ChatService(hosts, "chat", { pollIntervalMs: 25 });
    cleanups.push(() => service.closeAll());

    const updates: { paneId: string; caughtUp?: boolean }[] = [];
    const owner = { id: 1, isDestroyed: () => false, send: (_ch: string, event: unknown) => updates.push(event as { paneId: string; caughtUp?: boolean }) };

    // Open pA1 on hostA while its initial read is held (still catching up).
    service.open(owner, "hostA", "pA1");
    expect(await eventually(() => releaseA1 !== null, 2_000)).toBe(true);

    // Prefetch defers hostA's background warming (pA2) while pA1 is catching up, but still warms hostB (pB1).
    service.prefetch();
    expect(service.warmingKeys.some((key) => key.startsWith("hostA|"))).toBe(false);
    expect(service.warmedKeys.some((key) => key.startsWith("hostA|"))).toBe(false);
    expect(await eventually(() => service.warmedKeys.some((key) => key.startsWith("hostB|")), 2_000)).toBe(true);

    // Release pA1's initial load: once pA1 catches up, hostA's deferred warming (pA2) starts automatically.
    holdA1 = false;
    releaseA1!();
    expect(await eventually(() => updates.some((u) => u.paneId === "pA1" && u.caughtUp === true), 2_000)).toBe(true);
    expect(await eventually(() => service.warmedKeys.some((key) => key.startsWith("hostA|")), 2_000)).toBe(true);
  });

  it("keeps panes warm on other hosts while a higher priority host waits", async () => {
    const sidA1 = "11111111-1111-4111-8111-111111111112";
    const sidA2 = "22222222-2222-4222-8222-222222222223";
    const sidsB = [
      "33333333-3333-4333-8333-333333333331",
      "33333333-3333-4333-8333-333333333332",
      "33333333-3333-4333-8333-333333333333",
      "33333333-3333-4333-8333-333333333334",
    ];
    const pathOf = (sid: string) => `/Users/fixture/.claude/projects/-proj/${sid}.jsonl`;
    const body = (label: string) => text([user(`ask ${label}`, `u-${label}`, 1), reply(`ans ${label}`, `a-${label}`, 2, true)]);

    const filesA = new Map<string, Uint8Array>([
      [pathOf(sidA1), new TextEncoder().encode(body("a1"))],
      [pathOf(sidA2), new TextEncoder().encode(body("a2"))],
    ]);
    const filesB = new Map<string, Uint8Array>(sidsB.map((sid, i) => [pathOf(sid), new TextEncoder().encode(body(`b${i}`))]));
    let holdA1 = true;
    let releaseA1: (() => void) | null = null;
    let locateCallsB = 0;
    let readCallsB = 0;

    const transcriptsA = {
      locate: async (ref: { lookup: { id?: string; value?: string } }) => pathOf(ref.lookup.id ?? ref.lookup.value ?? sidA2),
      size: async (p: string) => filesA.get(p)!.length,
      read: async (p: string, offset: number, maxBytes: number) => {
        if (p === pathOf(sidA1) && holdA1) {
          await new Promise<void>((resolve) => {
            releaseA1 = resolve;
          });
        }
        return filesA.get(p)!.subarray(offset, offset + maxBytes);
      },
    };
    const transcriptsB = {
      locate: async (ref: { lookup: { id?: string; value?: string } }) => {
        locateCallsB += 1;
        return pathOf(ref.lookup.id ?? ref.lookup.value ?? sidsB[0]!);
      },
      size: async (p: string) => filesB.get(p)!.length,
      read: async (p: string, offset: number, maxBytes: number) => {
        readCallsB += 1;
        return filesB.get(p)!.subarray(offset, offset + maxBytes);
      },
    };

    const backends: Record<string, HerdrHostBackend> = {
      hostA: { transcripts: () => transcriptsA } as unknown as HerdrHostBackend,
      hostB: { transcripts: () => transcriptsB } as unknown as HerdrHostBackend,
    };
    const panes = [
      { hostId: "hostA", paneId: "pA1", session: sidA1, status: "working" },
      { hostId: "hostA", paneId: "pA2", session: sidA2, status: "blocked" },
      ...sidsB.map((sid, i) => ({ hostId: "hostB", paneId: `pB${i}`, session: sid, status: "working" })),
    ];
    const hosts = {
      backend: (id: string) => backends[id] ?? null,
      pane: (hostId: string, paneId: string) => {
        const p = panes.find((item) => item.hostId === hostId && item.paneId === paneId);
        return p === undefined ? null : { paneID: paneId, terminalID: `t-${paneId}`, agent: "claude", cwd: "/Users/fixture/proj", agentStatus: p.status };
      },
      agent: (hostId: string, paneId: string) => {
        const p = panes.find((item) => item.hostId === hostId && item.paneId === paneId);
        return p === undefined
          ? null
          : {
              paneID: paneId,
              agent: "claude",
              cwd: "/Users/fixture/proj",
              agentStatus: p.status,
              agentSession: { source: "herdr:claude", agent: "claude", kind: "id", value: p.session },
            };
      },
      agentPanes: () => panes.map(({ hostId, paneId }) => ({ hostId, paneId })),
    } as unknown as ChatHosts;

    const service = new ChatService(hosts, "chat", { pollIntervalMs: 25 });
    cleanups.push(() => service.closeAll());

    const owner = { id: 1, isDestroyed: () => false, send: () => undefined };
    service.open(owner, "hostA", "pA1");
    expect(await eventually(() => releaseA1 !== null, 2_000)).toBe(true);

    // Warm all 4 working panes on hostB while pA1 is loading on hostA.
    service.prefetch();
    expect(await eventually(() => service.warmedKeys.length === 4 && service.warmingKeys.length === 0, 3_000)).toBe(true);
    expect(service.warmedKeys.every((key) => key.startsWith("hostB|"))).toBe(true);
    const locatesBefore = locateCallsB;
    const readsBefore = readCallsB;

    // Repeated prefetch passes while pA1 is still loading must NOT evict any hostB pane or re-warm hostB.
    for (let i = 0; i < 8; i += 1) service.prefetch();
    expect(service.warmingKeys).toEqual([]);
    expect(service.warmedKeys).toHaveLength(4);
    expect(service.warmedKeys.every((key) => key.startsWith("hostB|"))).toBe(true);
    expect(locateCallsB).toBe(locatesBefore);
    expect(readCallsB).toBe(readsBefore);

    // Once pA1 finishes catching up, hostA's needs_you pane (pA2) reclaims a slot and warms cleanly.
    holdA1 = false;
    releaseA1!();
    expect(await eventually(() => service.warmedKeys.some((key) => key.startsWith("hostA|")), 3_000)).toBe(true);
  });

  it("lets other panes warm up while a chat reconnects or shows older history", async () => {
    const sidA1 = "44444444-4444-4444-8444-444444444441";
    const sidA2 = "44444444-4444-4444-8444-444444444442";
    const sidA3 = "44444444-4444-4444-8444-444444444443";
    const pathOf = (sid: string) => `/Users/fixture/.claude/projects/-proj/${sid}.jsonl`;
    const body = (label: string) => text([user(`ask ${label}`, `u-${label}`, 1), reply(`ans ${label}`, `a-${label}`, 2, true)]);

    const files = new Map<string, Uint8Array>([
      [pathOf(sidA1), new TextEncoder().encode(text(Array.from({ length: 12 }, (_, i) => user(`msg ${i}`, `u-${i}`, i + 1))))],
      [pathOf(sidA2), new TextEncoder().encode(body("a2"))],
      [pathOf(sidA3), new TextEncoder().encode(body("a3"))],
    ]);
    let failA1Sizes = 0;
    const transcripts = {
      locate: async (ref: { lookup: { id?: string; value?: string } }) => pathOf(ref.lookup.id ?? ref.lookup.value ?? sidA1),
      size: async (p: string) => {
        if (p === pathOf(sidA1) && failA1Sizes > 0) {
          failA1Sizes -= 1;
          throw new Error("transient network timeout");
        }
        return files.get(p)!.length;
      },
      read: async (p: string, offset: number, maxBytes: number) => files.get(p)!.subarray(offset, offset + maxBytes),
    };

    const activePanes = [
      { hostId: "hostA", paneId: "pA1", session: sidA1, status: "idle" },
      { hostId: "hostA", paneId: "pA2", session: sidA2, status: "idle" },
      { hostId: "hostA", paneId: "pA3", session: sidA3, status: "idle" },
    ];
    const backend = { transcripts: () => transcripts } as unknown as HerdrHostBackend;
    const hosts = {
      backend: () => backend,
      pane: (_hostId: string, paneId: string) => {
        const p = activePanes.find((item) => item.paneId === paneId);
        return p === undefined ? null : { paneID: paneId, terminalID: `t-${paneId}`, agent: "claude", cwd: "/Users/fixture/proj", agentStatus: p.status };
      },
      agent: (_hostId: string, paneId: string) => {
        const p = activePanes.find((item) => item.paneId === paneId);
        return p === undefined
          ? null
          : {
              paneID: paneId,
              agent: "claude",
              cwd: "/Users/fixture/proj",
              agentStatus: p.status,
              agentSession: { source: "herdr:claude", agent: "claude", kind: "id", value: p.session },
            };
      },
      agentPanes: () => activePanes.map(({ hostId, paneId }) => ({ hostId, paneId })),
    } as unknown as ChatHosts;

    // Small historyCap (10) so scrolling up and appending new messages triggers newerWaiting = true, caughtUp = false.
    const service = new ChatService(hosts, "chat", { pollIntervalMs: 10, maxItems: 5, historyCap: 10 });
    cleanups.push(() => service.closeAll());

    const updates: { paneId: string; caughtUp?: boolean; timeline?: { newerWaiting?: boolean } }[] = [];
    const owner = {
      id: 1,
      isDestroyed: () => false,
      send: (_ch: string, event: unknown) => updates.push(event as { paneId: string; caughtUp?: boolean; timeline?: { newerWaiting?: boolean } }),
    };

    service.open(owner, "hostA", "pA1");
    expect(await eventually(() => updates.some((u) => u.paneId === "pA1" && u.caughtUp === true), 2_000)).toBe(true);

    // 1) User scrolls up (stops following newest) and new messages push pA1 to newerWaiting = true, caughtUp = false.
    service.setFollowingNewest(owner, false);
    const extra = new TextEncoder().encode(text(Array.from({ length: 10 }, (_, i) => user(`newer ${i}`, `n-${i}`, 50 + i))));
    const prev = files.get(pathOf(sidA1))!;
    const combined = new Uint8Array(prev.length + extra.length);
    combined.set(prev, 0);
    combined.set(extra, prev.length);
    files.set(pathOf(sidA1), combined);
    expect(await eventually(() => updates.at(-1)?.timeline?.newerWaiting === true && updates.at(-1)?.caughtUp !== true, 2_000)).toBe(true);

    // pA2 becomes working: must warm immediately instead of being starved by pA1's older-history view.
    activePanes[1]!.status = "working";
    service.prefetch();
    expect(await eventually(() => service.warmedKeys.some((key) => key.includes(sidA2)), 2_000)).toBe(true);

    // 2) Return to bottom and catch up, then trigger transient failures so pA1 enters reconnecting (caughtUp = false).
    service.setFollowingNewest(owner, true);
    expect(await eventually(() => updates.at(-1)?.caughtUp === true, 2_000)).toBe(true);
    failA1Sizes = liveFailureLimit + 1;
    expect(await eventually(() => updates.at(-1)?.caughtUp !== true, 3_000)).toBe(true);

    // pA3 becomes working while pA1 is reconnecting: must warm immediately instead of being starved.
    activePanes[2]!.status = "working";
    service.prefetch();
    expect(await eventually(() => service.warmedKeys.some((key) => key.includes(sidA3)), 2_000)).toBe(true);
  });

  it("resumes prefetching when the only loading chat closes or hides, without waiting for another snapshot", async () => {
    const sidA1 = "55555555-5555-4555-8555-555555555551";
    const sidA2 = "55555555-5555-4555-8555-555555555552";
    const pathOf = (sid: string) => `/Users/fixture/.claude/projects/-proj/${sid}.jsonl`;
    const body = (label: string) => text([user(`ask ${label}`, `u-${label}`, 1), reply(`ans ${label}`, `a-${label}`, 2, true)]);

    const files = new Map<string, Uint8Array>([
      [pathOf(sidA1), new TextEncoder().encode(body("a1"))],
      [pathOf(sidA2), new TextEncoder().encode(body("a2"))],
    ]);
    let releaseA1: (() => void) | null = null;
    const transcripts = {
      locate: async (ref: { lookup: { id?: string; value?: string } }) => pathOf(ref.lookup.id ?? ref.lookup.value ?? sidA1),
      size: async (p: string) => files.get(p)!.length,
      read: async (p: string, offset: number, maxBytes: number) => {
        if (p === pathOf(sidA1)) {
          await new Promise<void>((resolve) => {
            releaseA1 = resolve;
          });
        }
        return files.get(p)!.subarray(offset, offset + maxBytes);
      },
    };

    const backend = { transcripts: () => transcripts } as unknown as HerdrHostBackend;
    const panes = [
      { hostId: "hostA", paneId: "pA1", session: sidA1, status: "working" },
      { hostId: "hostA", paneId: "pA2", session: sidA2, status: "working" },
    ];
    const hosts = {
      backend: () => backend,
      pane: (_hostId: string, paneId: string) => {
        const p = panes.find((item) => item.paneId === paneId);
        return p === undefined ? null : { paneID: paneId, terminalID: `t-${paneId}`, agent: "claude", cwd: "/Users/fixture/proj", agentStatus: p.status };
      },
      agent: (_hostId: string, paneId: string) => {
        const p = panes.find((item) => item.paneId === paneId);
        return p === undefined
          ? null
          : {
              paneID: paneId,
              agent: "claude",
              cwd: "/Users/fixture/proj",
              agentStatus: p.status,
              agentSession: { source: "herdr:claude", agent: "claude", kind: "id", value: p.session },
            };
      },
      agentPanes: () => panes.map(({ hostId, paneId }) => ({ hostId, paneId })),
    } as unknown as ChatHosts;

    const service = new ChatService(hosts, "chat", { pollIntervalMs: 25 });
    cleanups.push(() => {
      releaseA1?.();
      service.closeAll();
    });

    const owner = { id: 1, isDestroyed: () => false, send: () => undefined };
    service.open(owner, "hostA", "pA1");
    expect(await eventually(() => releaseA1 !== null, 2_000)).toBe(true);

    // Initial prefetch defers pA2 while pA1 is loading.
    service.prefetch();
    expect(service.warmingKeys).toEqual([]);
    expect(service.warmedKeys).toEqual([]);

    // Closing the only loading chat (with NO additional refresh/snapshot) immediately starts warming pA2.
    service.close(owner);
    expect(await eventually(() => service.warmedKeys.some((key) => key.includes(sidA2)), 2_000)).toBe(true);
  });
});
