// "Compacting…" ends only on a compaction written after Compact's command went. The mark is the newest
// transcript line the chips had read when the command was sent (not at the press, not while it was held); a
// compaction read later from before it (a late read, Load earlier, a cold chat's first read) never ends it. A chat
// not read when the command went takes its mark from its first read. A second press while one runs sends nothing.
// Claude Code, Codex and Antigravity CLI, the three agents with Compact. Invented offsets only.

import { describe, expect, it } from "vitest";

import { AgentPicks, type PickContext } from "../src/renderer/components/agent-picks";
import { AgentSettingsReader, readMark, type PaneSettings } from "../src/shared/agent-settings";
import type { SendBinding } from "../src/shared/send-binding";

const flush = async (): Promise<void> => {
  for (let i = 0; i < 40; i += 1) await Promise.resolve();
};

const key = "mac-a/p1";
const compact = { kind: "compact" as const, value: "compact", label: "Compact" };
type Agent = "claude" | "codex" | "agy";
const agents: readonly Agent[] = ["claude", "codex", "agy"];

const bindingOf = (agent: Agent): SendBinding => ({ terminalID: "t1", isAgent: true, kind: agent, session: "session-1", run: { connection: 2, arrival: 1 } });
const ctx = (agent: Agent, status: PickContext["status"]): PickContext => ({ hostId: "mac-a", paneId: "p1", agent, status, binding: bindingOf(agent) });

/** What a chat update carries: the values with their offsets in the transcript. */
const read = (values: { compactedAt?: number | null; usedAt?: number | null; compactFailedAt?: number; modeAt?: number }): PaneSettings => ({
  model: "model-x",
  modelLabel: "Model X",
  effort: "high",
  used: 40_000,
  window: 200_000,
  compactedAt: values.compactedAt ?? null,
  usedAt: values.usedAt ?? null,
  ...(values.compactFailedAt === undefined ? {} : { compactFailedAt: values.compactFailedAt }),
  ...(values.modeAt === undefined ? {} : { mode: "auto", modeAt: values.modeAt }),
  scope: { terminalID: "t1", session: "session-1" },
});

function picksWithLog(): { picks: AgentPicks; sent: string[] } {
  const sent: string[] = [];
  const picks = new AgentPicks({ send: async (_h, _p, text) => void sent.push(text), copy: () => undefined, now: () => 1_000 });
  return { picks, sent };
}

describe("the mark is the newest line read", () => {
  it("is the largest offset any value was read at, -1 with none", () => {
    expect(readMark(read({}))).toBe(-1);
    expect(readMark(read({ usedAt: 5_000, compactedAt: 1_200 }))).toBe(5_000);
    expect(readMark(read({ usedAt: 5_000, compactFailedAt: 7_000 }))).toBe(7_000);
    expect(readMark(read({ usedAt: 5_000, modeAt: 8_000 }))).toBe(8_000);
  });
});

describe.each(agents)("%s: Compacting ends only on a compaction made after the command went", (agent) => {
  const binding = bindingOf(agent);

  it("an older compaction read after the send does not end it; a newer one does", async () => {
    const { picks, sent } = picksWithLog();
    picks.receive(key, read({ usedAt: 5_000 }), "turn-1");
    picks.pick(ctx(agent, "idle"), compact);
    await flush();
    expect(sent).toEqual(["/compact"]);
    expect(picks.compacting(key, binding)).toBe("running");
    // Load earlier (or a late read) brings a compaction from before the send.
    picks.receive(key, read({ usedAt: 5_000, compactedAt: 1_200 }), "turn-1");
    expect(picks.compacting(key, binding)).toBe("running");
    // The compaction the command made.
    picks.receive(key, read({ usedAt: 9_000, compactedAt: 9_000 }), "turn-2");
    expect(picks.compacting(key, binding)).toBeNull();
    expect(sent).toEqual(["/compact"]);
  });

  it("a cold chat sets its mark at its first read: nothing in that read ends it, a later compaction does", async () => {
    const { picks, sent } = picksWithLog();
    picks.pick(ctx(agent, "idle"), compact);
    await flush();
    expect(sent).toEqual(["/compact"]);
    // The chat's first read: an older compaction in the transcript's tail.
    picks.receive(key, read({ usedAt: 4_000, compactedAt: 3_000 }), "turn-1");
    expect(picks.compacting(key, binding)).toBe("running");
    picks.receive(key, read({ usedAt: 4_500, compactedAt: 4_500 }), "turn-2");
    expect(picks.compacting(key, binding)).toBeNull();
  });

  it("a read for another session sets no mark", async () => {
    const { picks } = picksWithLog();
    picks.pick(ctx(agent, "idle"), compact);
    await flush();
    picks.receive(key, { ...read({ usedAt: 9_500, compactedAt: 9_500 }), scope: { terminalID: "t1", session: "session-2" } }, "turn-9");
    expect(picks.compacting(key, binding)).toBe("running");
    picks.receive(key, read({ usedAt: 2_000, compactedAt: 1_000 }), "turn-1");
    expect(picks.compacting(key, binding)).toBe("running");
    picks.receive(key, read({ usedAt: 2_500, compactedAt: 2_500 }), "turn-2");
    expect(picks.compacting(key, binding)).toBeNull();
  });

  it("a compaction made while it was held is older than the send", async () => {
    const { picks, sent } = picksWithLog();
    picks.receive(key, read({ usedAt: 100 }), "turn-1");
    picks.pick(ctx(agent, "working"), compact);
    expect(picks.compacting(key, binding)).toBe("held");
    // The agent compacts by itself during the turn.
    picks.receive(key, read({ usedAt: 2_000, compactedAt: 2_000 }), "turn-1");
    picks.sync(key, ctx(agent, "idle"));
    await flush();
    expect(sent).toEqual(["/compact"]);
    expect(picks.compacting(key, binding)).toBe("running");
    picks.receive(key, read({ usedAt: 3_000, compactedAt: 3_000 }), "turn-2");
    expect(picks.compacting(key, binding)).toBeNull();
  });

  it("a second press while compacting sends nothing, also after an older compaction was read late", async () => {
    const { picks, sent } = picksWithLog();
    picks.receive(key, read({ usedAt: 5_000 }), "turn-1");
    picks.pick(ctx(agent, "idle"), compact);
    await flush();
    picks.receive(key, read({ usedAt: 5_000, compactedAt: 1_200 }), "turn-1");
    picks.pick(ctx(agent, "idle"), compact);
    await flush();
    expect(sent).toEqual(["/compact"]);
    expect(picks.compacting(key, binding)).toBe("running");
  });
});

describe("Claude's word that a compaction failed counts only after the mark too", () => {
  it("an older failure in a cold chat's first read does not end it or say it failed", async () => {
    const { picks } = picksWithLog();
    const binding = bindingOf("claude");
    picks.pick(ctx("claude", "idle"), compact);
    await flush();
    picks.receive(key, read({ usedAt: 500, compactFailedAt: 300 }), "turn-1");
    expect(picks.compacting(key, binding)).toBe("running");
    expect(picks.note(key)).toBeNull();
    // A failure written after the mark ends it, with the line.
    picks.receive(key, read({ usedAt: 500, compactFailedAt: 900 }), "turn-2");
    expect(picks.compacting(key, binding)).toBeNull();
    expect(picks.note(key)).not.toBeNull();
  });
});

describe("Codex and Antigravity first populated read ending at a historical checkpoint keeps Compact running", () => {
  it("Codex: first read ending at a historical compacted record sets the baseline and blocks a second click", async () => {
    const { picks, sent } = picksWithLog();
    const binding = bindingOf("codex");
    const scope = { terminalID: "t1", session: "session-1" };

    picks.pick(ctx("codex", "idle"), compact);
    await flush();
    expect(sent).toEqual(["/compact"]);
    expect(picks.compacting(key, binding)).toBe("running");

    // Real Codex reader fed a historical compacted record at offset 3_000 (no later usage, no loading event).
    const reader = new AgentSettingsReader("codex");
    reader.line(JSON.stringify({ type: "compacted", payload: { message: "earlier compaction" } }), 3_000);
    expect(reader.settings.used).toBeNull();
    expect(reader.settings.usedAt).toBe(3_000);
    expect(reader.settings.compactedAt).toBe(3_000);

    picks.receive(key, { ...reader.settings, scope }, "turn-1");
    expect(picks.compacting(key, binding)).toBe("running");

    // Second click while running is ignored.
    picks.pick(ctx("codex", "idle"), compact);
    await flush();
    expect(sent).toEqual(["/compact"]);

    // A later compaction past offset 3_000 settles it.
    reader.line(JSON.stringify({ type: "compacted", payload: { message: "new compaction" } }), 3_500);
    picks.receive(key, { ...reader.settings, scope }, "turn-2");
    expect(picks.compacting(key, binding)).toBeNull();
  });

  it("Antigravity: first read ending at a historical DONE system CHECKPOINT sets the baseline and blocks a second click", async () => {
    const { picks, sent } = picksWithLog();
    const binding = bindingOf("agy");
    const scope = { terminalID: "t1", session: "session-1" };

    picks.pick(ctx("agy", "idle"), compact);
    await flush();
    expect(sent).toEqual(["/compact"]);
    expect(picks.compacting(key, binding)).toBe("running");

    // Real Antigravity reader fed a historical DONE system CHECKPOINT at offset 3_000 (no later usage, no loading event).
    const reader = new AgentSettingsReader("antigravity");
    reader.line(JSON.stringify({ type: "CHECKPOINT", status: "DONE", source: "SYSTEM" }), 3_000);
    expect(reader.settings.used).toBeNull();
    expect(reader.settings.usedAt).toBe(3_000);
    expect(reader.settings.compactedAt).toBe(3_000);

    picks.receive(key, { ...reader.settings, scope }, "turn-1");
    expect(picks.compacting(key, binding)).toBe("running");

    // Second click while running is ignored.
    picks.pick(ctx("agy", "idle"), compact);
    await flush();
    expect(sent).toEqual(["/compact"]);

    // A later CHECKPOINT past offset 3_000 settles it.
    reader.line(JSON.stringify({ type: "CHECKPOINT", status: "DONE", source: "SYSTEM" }), 3_500);
    picks.receive(key, { ...reader.settings, scope }, "turn-2");
    expect(picks.compacting(key, binding)).toBeNull();
  });
});
