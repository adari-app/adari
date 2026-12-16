// LaunchCache non-blocking async flushes: atomic disk writes with 0600 permissions,
// serialized concurrent flushes, flushSync precedence over in-flight async writes,
// and exact UTF-8 byte budget enforcement without per-item JSON.stringify probing.

import fs from "node:fs";
import os from "node:os";
import path from "node:path";

import { afterEach, describe, expect, it } from "vitest";

import { decodeSessionTopology } from "../src/main/herdr/wire";
import {
  LaunchCache,
  cacheWriteEveryMs,
  cachedChatBytes,
  cachedChatItems,
  diskCacheFiles,
  type CacheFiles,
} from "../src/main/launch-cache";
import { makeTurn, type ChatItem, type ChatTimeline } from "../src/shared/chat/model";

const dirs: string[] = [];

function tempDir(): string {
  const base = process.env.HERDR_TEST_SCRATCH ?? os.tmpdir();
  const dir = fs.mkdtempSync(path.join(base, "launch-cache-async-"));
  dirs.push(dir);
  return dir;
}

function topology(label = "main") {
  return decodeSessionTopology({
    version: "0.9.5",
    protocol: 22,
    workspaces: [{ workspace_id: "w1", number: 1, label, focused: true, pane_count: 1, tab_count: 1, active_tab_id: "w1:t1", agent_status: "idle" }],
    tabs: [{ tab_id: "w1:t1", workspace_id: "w1", number: 1, label, focused: true, pane_count: 1, agent_status: "idle" }],
    panes: [{ pane_id: "w1:p1", terminal_id: "term", workspace_id: "w1", tab_id: "w1:t1", focused: false, cwd: "/fixture", agent: "claude", agent_status: "idle", revision: 1 }],
    layouts: [],
    agents: [{ pane_id: "w1:p1", agent: "claude", agent_status: "idle", agent_session: { source: "herdr:claude", agent: "claude", kind: "id", value: "s-1" } }],
  });
}

function chat(items: ChatItem[]): ChatTimeline {
  return {
    turns: [makeTurn("t1", { items, startedAt: 1_700_000_000, endedAt: 1_700_000_010, isFinished: true })],
    title: null,
    earlier: "none",
    newerWaiting: false,
  };
}

afterEach(() => {
  for (const dir of dirs.splice(0)) fs.rmSync(dir, { recursive: true, force: true });
});

describe("LaunchCache async flush", () => {
  it("writes atomically on disk with 0600 mode and leaves no temp files behind", async () => {
    const dir = tempDir();
    const files = diskCacheFiles(dir);
    const cache = new LaunchCache(files, () => 10_000);
    cache.noteTopology("h1", topology("alpha"));
    cache.noteChat("h1", "w1:p1", chat([{ type: "user", value: { id: "u1", text: "Hello cache", time: 100, attachments: [] } }]));

    await cache.flush();

    const entries = fs.readdirSync(dir).sort();
    const hostHash = LaunchCache.hostHash("h1");
    expect(entries).toEqual([hostHash, `${hostHash}.json`].sort());
    const hostMode = fs.statSync(path.join(dir, `${hostHash}.json`)).mode & 0o777;
    expect(hostMode).toBe(0o600);
    const paneFile = path.join(dir, LaunchCache.paneFileOf("h1", "w1:p1"));
    expect(fs.statSync(paneFile).mode & 0o777).toBe(0o600);
    expect(fs.readdirSync(path.join(dir, hostHash))).toEqual([`pane-${LaunchCache.paneHash("w1:p1")}.json`]);

    const fresh = new LaunchCache(diskCacheFiles(dir), () => 11_000);
    expect(fresh.load("h1")?.topology?.workspaces[0]?.label).toBe("alpha");
    expect(fresh.chat("h1", "w1:p1")?.turns[0]?.items[0]).toMatchObject({ type: "user", value: { text: "Hello cache" } });
  });

  it("aborts atomic writeAsync cleanly when canCommit returns false", async () => {
    const dir = tempDir();
    const files = diskCacheFiles(dir);
    files.write("h1.json", '{"keep":true}');

    await files.writeAsync!("h1.json", '{"stale":true}', () => false);

    expect(fs.readdirSync(dir)).toEqual(["h1.json"]);
    expect(fs.readFileSync(path.join(dir, "h1.json"), "utf8")).toBe('{"keep":true}');
  });

  it("uses writeAsync for periodic flush, serializes concurrent flushes, and lets flushSync win over stale async writes", async () => {
    const store = new Map<string, string>();
    let syncWrites = 0;
    let asyncWrites = 0;
    let activeAsync = 0;
    let maxConcurrentAsync = 0;
    const pending: Array<() => void> = [];

    const files: CacheFiles = {
      read: (file) => store.get(file) ?? null,
      write: (file, text) => {
        syncWrites += 1;
        store.set(file, text);
      },
      writeAsync: async (file, text, canCommit) => {
        asyncWrites += 1;
        activeAsync += 1;
        maxConcurrentAsync = Math.max(maxConcurrentAsync, activeAsync);
        await new Promise<void>((resolve) => pending.push(resolve));
        activeAsync -= 1;
        if (canCommit !== undefined && !canCommit()) return;
        store.set(file, text);
      },
      remove: (file) => {
        store.delete(file);
      },
    };

    let now = 20_000;
    const cache = new LaunchCache(files, () => now);
    const onlyJson = () => JSON.parse([...store.values()][0]!);
    cache.noteTopology("h1", topology("v1"));
    const first = cache.flush();
    await Promise.resolve();
    expect(asyncWrites).toBe(1);
    expect(syncWrites).toBe(0);

    // Trigger a second concurrent flush while the first write is still in flight and data changed.
    cache.noteTopology("h1", topology("v2"));
    now += cacheWriteEveryMs;
    const second = cache.flush();
    await Promise.resolve();
    expect(asyncWrites).toBe(1);

    // Release first write -> second write should serialize right after it.
    pending.shift()!();
    for (let i = 0; i < 6; i += 1) await Promise.resolve();
    expect(maxConcurrentAsync).toBe(1);
    expect(asyncWrites).toBe(2);

    // While the v2 async write is still pending, update to v3 and call flushSync() (e.g. before-quit).
    cache.noteTopology("h1", topology("v3"));
    cache.flushSync();
    expect(syncWrites).toBe(1);
    expect(onlyJson().topology.workspaces[0].label).toBe("v3");

    // Now let the stale v2 async write finish: it MUST NOT overwrite the v3 synchronous write.
    pending.shift()!();
    await Promise.all([first, second]);
    expect(onlyJson().topology.workspaces[0].label).toBe("v3");
  });

  it("enforces cachedChatItems and cachedChatBytes accurately with multi-byte UTF-8 and JSON escapes", async () => {
    const store = new Map<string, string>();
    const files: CacheFiles = {
      read: (file) => store.get(file) ?? null,
      write: (file, text) => void store.set(file, text),
      writeAsync: async (file, text) => void store.set(file, text),
      remove: (file) => void store.delete(file),
    };
    const cache = new LaunchCache(files, () => 30_000);
    const chunk = `Line "quoted" \\ slash \n café 🚀 `.repeat(120);
    const items: ChatItem[] = Array.from({ length: cachedChatItems + 30 }, (_, index) =>
      index % 2 === 0
        ? { type: "user", value: { id: `m-${index}`, text: `${index}: ${chunk}`, time: 1_700_000_000 + index, attachments: [] } }
        : { type: "agentText", value: { id: `m-${index}`, markdown: `${index}: ${chunk}`, time: 1_700_000_000 + index } },
    );

    cache.noteChat("h1", "w1:p1", chat(items));
    await cache.flush();

    const paneFileKey = LaunchCache.paneFileOf("h1", "w1:p1");
    expect(store.has(paneFileKey)).toBe(true);
    const parsed = JSON.parse(store.get(paneFileKey)!);
    const cachedTimeline = parsed.timeline;
    expect(Buffer.byteLength(store.get(paneFileKey)!, "utf8")).toBeLessThanOrEqual(cachedChatBytes);
    expect(Buffer.byteLength(JSON.stringify(cachedTimeline), "utf8")).toBeLessThanOrEqual(cachedChatBytes);
    const kept = cachedTimeline.turns.flatMap((t: { items: ChatItem[] }) => t.items);
    expect(kept.length).toBeGreaterThan(0);
    expect(kept.length).toBeLessThanOrEqual(cachedChatItems);
    // Newest item must always be preserved.
    expect(kept[kept.length - 1].value.id).toBe(`m-${items.length - 1}`);
  });
});
