// Live Perl relay tests for locate, chunked large-read interleaving, immediate
// watch catch-up on full 256 KiB chunks, and RelayClient double-JSON-parse
// avoidance for large Herdr RPC replies.

import { spawn, type ChildProcess } from "node:child_process";
import { existsSync, mkdirSync, mkdtempSync, symlinkSync, utimesSync, writeFileSync } from "node:fs";
import os from "node:os";
import path from "node:path";
import { fileURLToPath } from "node:url";

import { afterEach, describe, expect, it, vi } from "vitest";

import { RelayClient, RelayRefusedError, scanHerdrReplyId } from "../src/main/herdr/relay";
import { relayScript } from "../src/main/herdr/relay-script";

const fakeHerdr = fileURLToPath(new URL("../../scripts/relay-tests/fake-herdr.pl", import.meta.url));
const scratch = process.env["HERDR_TEST_SCRATCH"] || os.tmpdir();

const children: ChildProcess[] = [];
const groups: number[] = [];
const closers: (() => void)[] = [];

afterEach(() => {
  for (const close of closers.splice(0)) {
    try {
      close();
    } catch {
      // Already closed.
    }
  }
  for (const child of children.splice(0)) {
    if (child.exitCode !== null || child.signalCode !== null) continue;
    try {
      child.kill("SIGCONT");
      child.kill("SIGKILL");
    } catch {
      // Gone.
    }
  }
  for (const group of groups.splice(0)) {
    try {
      process.kill(-group, "SIGKILL");
    } catch {
      // Gone.
    }
  }
});

const sleep = (ms: number): Promise<void> => new Promise((resolve) => setTimeout(resolve, ms));

async function until(condition: () => boolean, ms = 5_000): Promise<boolean> {
  const end = Date.now() + ms;
  while (Date.now() < end) {
    if (condition()) return true;
    await sleep(5);
  }
  return condition();
}

interface World {
  readonly dir: string;
  readonly home: string;
  readonly sock: string;
  readonly env: NodeJS.ProcessEnv;
}

async function makeWorld(): Promise<World> {
  const dir = mkdtempSync(path.join(scratch, "rloc-"));
  const home = path.join(dir, "home");
  const configRoot = path.join(dir, "cfg");
  mkdirSync(home);
  mkdirSync(path.join(configRoot, "herdr"), { recursive: true });
  const sock = path.join(configRoot, "herdr", "herdr.sock");
  const log = path.join(dir, "fake.log");
  const fake = spawn("/usr/bin/perl", [fakeHerdr, sock, log, ""], { stdio: "ignore", detached: true });
  children.push(fake);
  if (fake.pid !== undefined) groups.push(fake.pid);
  expect(await until(() => existsSync(sock))).toBe(true);
  const env = { HOME: home, XDG_CONFIG_HOME: configRoot, PATH: "/usr/bin:/bin:/usr/sbin:/sbin", LANG: "C" };
  return { dir, home, sock, env };
}

function startRelay(w: World): { client: RelayClient; child: ChildProcess; rawFrames: string[] } {
  const child = spawn("/usr/bin/perl", ["-e", relayScript, "--", w.sock], { env: w.env, stdio: ["pipe", "pipe", "ignore"] });
  children.push(child);
  child.stdin!.on("error", () => undefined);
  const rawFrames: string[] = [];
  let partial = "";
  const client = new RelayClient(
    {
      write: (text) => {
        child.stdin!.write(text);
      },
      close: () => child.stdin!.end(),
    },
    w.sock,
  );
  child.stdout!.on("data", (chunk: Buffer) => {
    partial += chunk.toString("utf8");
    for (let nl = partial.indexOf("\n"); nl >= 0; nl = partial.indexOf("\n")) {
      rawFrames.push(partial.slice(0, nl));
      partial = partial.slice(nl + 1);
    }
    client.data(chunk);
  });
  child.on("exit", () => client.finish("relay exited"));
  closers.push(() => client.close("test over"));
  return { client, child, rawFrames };
}

describe("adari-relay.pl locate operation", () => {
  it("advertises locate in hello, locates candidates sorted by mtime with size/ino, and returns empty for missing paths", async () => {
    const w = await makeWorld();
    const sid = "5b1d7c2e-8f3a-4e6b-9c0d-1a2b3c4d5e6f";
    const dirA = path.join(w.home, ".claude", "projects", "-tmp-a");
    const dirB = path.join(w.home, ".claude-seats", "s1", "projects", "-tmp-b");
    mkdirSync(dirA, { recursive: true });
    mkdirSync(dirB, { recursive: true });
    const older = path.join(dirA, `${sid}.jsonl`);
    const newer = path.join(dirB, `${sid}.jsonl`);
    writeFileSync(older, "old\n");
    writeFileSync(newer, "newer-content\n");
    utimesSync(older, 1_700_000_100, 1_700_000_100);
    utimesSync(newer, 1_700_000_200, 1_700_000_200);

    const { client } = startRelay(w);
    expect(await client.hello).toBe(true);
    expect(client.supportsLocate).toBe(true);

    const located = await client.locate(
      [
        [".claude", "projects", "*", `${sid}.jsonl`],
        [".claude-seats", "*", "projects", "*", `${sid}.jsonl`],
      ],
      5_000,
    );
    expect(located.truncated).toBe(false);
    const matches = located.matches;
    expect(matches.length).toBe(2);
    expect(matches[0]!.path).toBe(newer);
    expect(matches[0]!.size).toBe(14);
    expect(matches[0]!.mtime).toBe(1_700_000_200);
    expect(matches[0]!.ino).toBeGreaterThan(0);
    expect(matches[1]!.path).toBe(older);
    expect(matches[1]!.size).toBe(4);
    expect(matches[1]!.mtime).toBe(1_700_000_100);

    // Asking with limit=1 sets truncated: true when more candidates exist.
    const limited = await client.locate(
      [
        [".claude", "projects", "*", `${sid}.jsonl`],
        [".claude-seats", "*", "projects", "*", `${sid}.jsonl`],
      ],
      5_000,
      1,
    );
    expect(limited.matches.length).toBe(1);
    expect(limited.matches[0]!.path).toBe(newer);
    expect(limited.truncated).toBe(true);

    const missing = await client.locate([[".claude", "projects", "*", "00000000-0000-0000-0000-000000000000.jsonl"]], 5_000);
    expect(missing).toEqual({ matches: [], truncated: false });
  });

  it("rejects path traversal, disallowed roots, shell metacharacters/separators, and ignores symlinks escaping root or HOME", async () => {
    const w = await makeWorld();
    const sid = "5b1d7c2e-8f3a-4e6b-9c0d-1a2b3c4d5e6f";
    const proj = path.join(w.home, ".claude", "projects", "-tmp-x");
    const otherUnderHome = path.join(w.home, "other-dir");
    mkdirSync(proj, { recursive: true });
    mkdirSync(otherUnderHome, { recursive: true });
    const outsideFile = path.join(w.dir, "outside.jsonl");
    const otherHomeFile = path.join(otherUnderHome, `${sid}.jsonl`);
    writeFileSync(outsideFile, "secret\n");
    writeFileSync(otherHomeFile, "other-home-secret\n");
    symlinkSync(outsideFile, path.join(proj, `${sid}.jsonl`));
    // Directory symlink inside .claude pointing to another directory under $HOME (outside .claude).
    symlinkSync(otherUnderHome, path.join(w.home, ".claude", "projects", "-tmp-other"));

    const { client } = startRelay(w);
    expect(await client.hello).toBe(true);

    // Symlinks escaping $HOME or escaping the permitted root (.claude) into another $HOME dir are skipped.
    expect(await client.locate([[".claude", "projects", "*", `${sid}.jsonl`]], 5_000)).toEqual({ matches: [], truncated: false });

    // Traversal and disallowed roots fail with refused_path.
    const refusedCases: string[][][] = [
      [[".claude", "..", "outside.jsonl"]],
      [[".claude", ".", "projects"]],
      [[".claude", "projects/../../etc", "passwd"]],
      [[".ssh", "id_ed25519"]],
      [["etc", "passwd"]],
      [[".claude", "projects\n;id", `${sid}.jsonl`]],
    ];
    for (const patterns of refusedCases) {
      await expect(client.locate(patterns, 5_000)).rejects.toSatisfy(
        (error: unknown) => error instanceof RelayRefusedError && error.code === "refused_path",
      );
    }

    // Excessive wildcards or malformed pattern shape fail with bad_frame.
    await expect(client.locate([[".claude", "a*b*c*d"]], 5_000)).rejects.toSatisfy(
      (error: unknown) => error instanceof RelayRefusedError && error.code === "bad_frame",
    );
    await expect(client.locate([], 5_000)).rejects.toSatisfy(
      (error: unknown) => error instanceof RelayRefusedError && error.code === "bad_frame",
    );
  });

  it("returns incomplete when the walk exceeds the match cap", async () => {
    const w = await makeWorld();
    const proj = path.join(w.home, ".claude", "projects", "-tmp-many");
    mkdirSync(proj, { recursive: true });
    for (let i = 0; i < 513; i += 1) {
      writeFileSync(path.join(proj, `m${i}.jsonl`), "");
    }
    const { client } = startRelay(w);
    expect(await client.hello).toBe(true);
    await expect(client.locate([[".claude", "projects", "*", "*.jsonl"]], 5_000, 16)).rejects.toSatisfy(
      (error: unknown) => error instanceof RelayRefusedError && error.code === "incomplete",
    );
  });
});

describe("adari-relay.pl chunked large-read interleaving and fast watch catch-up", () => {
  it("interleaves pings and Herdr RPCs ahead of a 4 MiB read without corrupting the 4 MiB payload", async () => {
    const w = await makeWorld();
    const bigBytes = 4 * 1_024 * 1_024;
    const payload = Buffer.alloc(bigBytes, 0x61);
    payload.write("HEAD-MARKER\n", 0, "utf8");
    payload.write("\nTAIL-MARKER", bigBytes - 12, "utf8");
    const bigPath = path.join(w.home, "big-transcript.jsonl");
    writeFileSync(bigPath, payload);

    const { client, child, rawFrames } = startRelay(w);
    expect(await client.hello).toBe(true);

    // Send a 4 MiB read, a ping, and an RPC in a single corked stdin write. Because large reads
    // are sliced across select ticks, the ping is answered and framed before the 4 MiB read finishes.
    child.stdin!.cork();
    const bigRead = client.read(bigPath, 0, bigBytes, 10_000);
    const pong = client.ping(5_000);
    const rpc = client.request(JSON.stringify({ id: "fast-rpc", method: "agent.list", params: {} }), 5_000);
    child.stdin!.uncork();

    const [pongOk, rpcReply, readResult] = await Promise.all([pong, rpc, bigRead]);
    expect(pongOk).toBe(true);
    expect(JSON.parse(rpcReply)).toMatchObject({ id: "fast-rpc", result: { method: "agent.list" } });
    expect(readResult).not.toBeNull();
    expect(readResult!.size).toBe(bigBytes);
    expect(readResult!.data.length).toBe(bigBytes);
    expect(Buffer.from(readResult!.data).equals(payload)).toBe(true);

    const pongIndex = rawFrames.findIndex((line) => line.includes('"relay":"pong"'));
    const readIndex = rawFrames.findIndex((line) => line.includes('"relay":"read"'));
    expect(pongIndex).toBeGreaterThan(0);
    expect(readIndex).toBeGreaterThan(pongIndex);

    // Avoid unused warning while keeping child reference clean.
    expect(child.pid).toBeGreaterThan(0);
  });

  it("drains a multi-chunk watch burst immediately without sleeping 50 ms between full 256 KiB chunks", async () => {
    const w = await makeWorld();
    const logPath = path.join(w.home, "burst.jsonl");
    const total = 1_024 * 1_024 + 512; // 4 full 256 KiB chunks + 512 bytes
    const expected = Buffer.alloc(total, 0x78);
    expected[0] = 0x41;
    expected[total - 1] = 0x5a;
    writeFileSync(logPath, expected);

    const { client } = startRelay(w);
    expect(await client.hello).toBe(true);

    const parts: Uint8Array[] = [];
    let received = 0;
    let firstFrameAt = 0;
    let doneAt = 0;
    const handle = client.watch(logPath, 0, {
      grew: (offset, _size, data) => {
        if (firstFrameAt === 0) firstFrameAt = Date.now();
        expect(offset).toBe(received);
        parts.push(data);
        received += data.length;
        if (received === total) doneAt = Date.now();
      },
      reset: () => undefined,
      gone: () => undefined,
      ended: () => undefined,
    });
    expect(await until(() => received === total, 5_000)).toBe(true);
    handle.close();

    expect(parts.length).toBe(5);
    expect(Buffer.concat(parts).equals(expected)).toBe(true);
    // With 50 ms sleep per chunk, 4 intervals would be >= 200 ms; with 0-wait catch-up it completes in tens of ms.
    expect(doneAt - firstFrameAt).toBeLessThan(180);
  });
});

describe("RelayClient double-JSON-parse avoidance for Herdr RPC replies", () => {
  it("resolves a large Herdr RPC reply without calling JSON.parse on the full payload", async () => {
    const sent: string[] = [];
    const client = new RelayClient(
      {
        write: (line) => {
          sent.push(line);
        },
        close: () => undefined,
      },
      "/fake/herdr.sock",
    );
    client.data(Buffer.from('{"relay":"hello","v":1,"caps":["locate"]}\n'));
    expect(await client.hello).toBe(true);

    const bigBody = "x".repeat(256 * 1_024);
    const req = client.request(JSON.stringify({ id: "caller-9", method: "session.snapshot", params: {} }), 5_000);
    const wireId = (JSON.parse(sent[0]!) as { id: string }).id;
    const replyLine = `{"result":{"seq":9007199254740993,"text":"${bigBody}","nested":{"id":"${wireId}"}},"id":"${wireId}"}`;

    const parseSpy = vi.spyOn(JSON, "parse");
    try {
      client.data(Buffer.from(replyLine + "\n"));
      const answer = await req;
      expect(answer).toBe(`{"result":{"seq":9007199254740993,"text":"${bigBody}","nested":{"id":"${wireId}"}},"id":"caller-9"}`);
      expect(parseSpy).not.toHaveBeenCalled();
    } finally {
      parseSpy.mockRestore();
      client.close();
    }
  });

  it("scanHerdrReplyId rejects relay frames, escaped top-level keys, duplicate ids, and invalid bare literals", () => {
    expect(scanHerdrReplyId('{"id":"r1","relay":"error","code":"io"}')).toBeNull();
    expect(scanHerdrReplyId('{"\\u0072elay":"pong","id":"r1"}')).toBeNull();
    expect(scanHerdrReplyId('{"id":"r1","result":oops,"id":"r2"}')).toBeNull();
    expect(scanHerdrReplyId('{"id":"r1","result":true,"count":-42.5e2}')).toEqual({ start: 6, end: 10, value: "r1" });
  });
});
