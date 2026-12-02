// How fast the menu above the message box shows its rows on a far link: the
// app's own transcript reader on a far machine (test/support/slash-far.ts:
// 226 ms a round trip, each request its own trip), with the relay up (a file
// read is one relay `read`) and with SFTP alone (open, read and close). For a
// Codex pane (20 and 200 skills over its three folders), a Claude Code pane
// (20 and 200 skills and commands over its four, and 5 switched-on plugins)
// and an Antigravity CLI pane (20 skills over its two): the time from the
// menu's open to the person's own rows, to the plugins' rows, and to the
// newest rows, with the requests the open caused; for the first open, a
// second open within five minutes, and an open six minutes after the first.
// Then what a send and Chat's own reads wait behind while the menu's reads
// are out.

import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

import { fileReadsAtOnce, SlashFolderEntries, type SlashFolderReader } from "../src/main/chat/slash-entries";
import { slashEntries, type SlashEntry, type SlashSource } from "../src/shared/slash-menu";
import { farCommand, farHome, FarMachine, farSkill, type FarLink, type FarNode } from "./support/slash-far";

const app = `${farHome}/app`;
const rollout = `${farHome}/.codex/sessions/2026/11/29/rollout-1.jsonl`;
const claudeTranscript = `${farHome}/.claude/projects/-home-sam-app/0f4b.jsonl`;

const pad = (n: number): string => String(n).padStart(3, "0");

/** `count` skills named `<prefix><n>` in `folder`. */
function skills(folder: string, prefix: string, count: number): Record<string, FarNode> {
  const out: Record<string, FarNode> = {};
  for (let n = 0; n < count; n += 1) out[`${folder}/${prefix}${pad(n)}/SKILL.md`] = farSkill(`${prefix}${pad(n)}`, `A skill of ${prefix}`);
  return out;
}

function commands(folder: string, prefix: string, count: number): Record<string, FarNode> {
  const out: Record<string, FarNode> = {};
  for (let n = 0; n < count; n += 1) out[`${folder}/${prefix}${pad(n)}.md`] = farCommand(`A command of ${prefix}`);
  return out;
}

/** Codex: half in its home's skills, three tenths in home's shared folder, the rest in the pane's. */
const codexPane = (total: number): Record<string, FarNode> => {
  const first = Math.round(total * 0.5);
  const second = Math.round(total * 0.3);
  return {
    ...skills(`${farHome}/.codex/skills`, "cx", first),
    ...skills(`${farHome}/.agents/skills`, "sh", second),
    ...skills(`${app}/.agents/skills`, "pn", total - first - second),
  };
};

/** Five switched-on plugins of four skills and two commands each, in the config folder's plugin list. */
const plugins = (): Record<string, FarNode> => {
  const list: Record<string, object[]> = {};
  const on: Record<string, boolean> = {};
  let out: Record<string, FarNode> = {};
  for (let p = 0; p < 5; p += 1) {
    const folder = `${farHome}/.claude/plugins/cache/tools/plug${p}/1.0.0`;
    list[`plug${p}@tools`] = [{ scope: "user", installPath: folder, version: "1.0.0" }];
    on[`plug${p}@tools`] = true;
    out = { ...out, ...skills(`${folder}/skills`, `p${p}s`, 4), ...commands(`${folder}/commands`, `p${p}c`, 2) };
  }
  out[`${farHome}/.claude/plugins/installed_plugins.json`] = { file: JSON.stringify({ version: 2, plugins: list }) };
  out[`${farHome}/.claude/settings.json`] = { file: JSON.stringify({ enabledPlugins: on }) };
  return out;
};

/** Claude Code: half its config folder's skills, a fifth its commands, a fifth the pane's skills, a tenth its commands. */
const claudePane = (total: number): Record<string, FarNode> => ({
  ...skills(`${farHome}/.claude/skills`, "cs", Math.round(total * 0.5)),
  ...commands(`${farHome}/.claude/commands`, "cc", Math.round(total * 0.2)),
  ...skills(`${app}/.claude/skills`, "ps", Math.round(total * 0.2)),
  ...commands(`${app}/.claude/commands`, "pc", total - Math.round(total * 0.5) - 2 * Math.round(total * 0.2)),
  ...plugins(),
});

/** Antigravity CLI: twelve skills in home's shared folder, eight in the pane's. */
const agyPane = (): Record<string, FarNode> => ({ ...skills(`${farHome}/.agents/skills`, "ah", 12), ...skills(`${app}/.agents/skills`, "ap", 8) });

interface Pane {
  readonly name: string;
  readonly nodes: Record<string, FarNode>;
  readonly source: SlashSource;
  readonly transcript: string;
  readonly rows: number;
  readonly pluginRows: number;
}

const panes: readonly Pane[] = [
  { name: "codex 20", nodes: codexPane(20), source: "codex-skills", transcript: rollout, rows: 20, pluginRows: 0 },
  { name: "codex 200", nodes: codexPane(200), source: "codex-skills", transcript: rollout, rows: 200, pluginRows: 0 },
  { name: "claude 20", nodes: claudePane(20), source: "claude", transcript: claudeTranscript, rows: 20, pluginRows: 30 },
  { name: "claude 200", nodes: claudePane(200), source: "claude", transcript: claudeTranscript, rows: 200, pluginRows: 30 },
  { name: "agy 20", nodes: agyPane(), source: "agy", transcript: "", rows: 20, pluginRows: 0 },
];

/** One open of the menu: when each answer came (ms from the open) and the requests it caused, background ones too. */
interface Opened {
  /** The first answer, with the person's own rows. */
  readonly own: number;
  /** The first answer that holds the plugins' rows (Claude Code; else as `own`). */
  readonly plugins: number;
  /** The last answer (the newest rows). */
  readonly last: number;
  readonly requests: number;
  readonly rows: readonly SlashEntry[];
}

/** Runs the fake clock to the next timer until `done()`, what each timer set going sent before the clock moves on. */
async function until(done: () => boolean): Promise<void> {
  for (let step = 0; !done() && step < 100_000; step += 1) {
    await vi.advanceTimersToNextTimerAsync();
    for (let turn = 0; turn < 50 && !done(); turn += 1) await Promise.resolve();
  }
}

/** The menu opened now: its first answer, and when it says more is coming, the second, as the renderer asks. */
async function openMenu(entries: SlashFolderEntries, m: FarMachine, reader: SlashFolderReader, pane: Pane): Promise<Opened> {
  const start = Date.now();
  const before = m.count();
  let own = -1;
  let withPlugins = -1;
  let last = -1;
  let rows: readonly SlashEntry[] = [];
  const hasPlugins = (each: readonly SlashEntry[]): boolean => pane.pluginRows === 0 || each.some((entry) => entry.plugin !== undefined);
  const run = (async () => {
    const first = await entries.answer(reader, "far#1", pane.source, pane.transcript, app);
    own = Date.now() - start;
    rows = first.entries;
    if (hasPlugins(rows)) withPlugins = own;
    if (first.more) {
      const more = await entries.more(reader, "far#1", pane.source, pane.transcript, app);
      if (more !== null) rows = more;
    }
    last = Date.now() - start;
    if (withPlugins < 0 && hasPlugins(rows)) withPlugins = last;
  })();
  let ended = false;
  void run.then(() => (ended = true));
  await until(() => ended);
  // What the open started in the background ends too, its requests counted.
  await until(() => m.outNow === 0 && vi.getTimerCount() === 0);
  return { own, plugins: withPlugins, last, requests: m.count() - before, rows };
}

/** One pane's three opens: the first, one at a minute, one at six minutes (each from the first's start). */
async function threeOpens(pane: Pane, mode: "relay" | "sftp"): Promise<{ first: Opened; again: Opened; late: Opened; mostOut: number }> {
  const m = new FarMachine(pane.nodes);
  const reader = m.reader(mode);
  const entries = new SlashFolderEntries(() => Date.now());
  const zero = Date.now();
  const first = await openMenu(entries, m, reader, pane);
  vi.setSystemTime(zero + 60_000);
  const again = await openMenu(entries, m, reader, pane);
  vi.setSystemTime(zero + 6 * 60_000);
  const late = await openMenu(entries, m, reader, pane);
  return { first, again, late, mostOut: m.mostOut };
}

/** A table row: own ms / plugins ms / last ms / requests (plugins "-" with none). */
const cell = (opened: Opened, pane: Pane): string =>
  `${opened.own} / ${pane.pluginRows === 0 ? "-" : opened.plugins} / ${opened.last} / ${opened.requests}`;

beforeEach(() => {
  vi.useFakeTimers();
  vi.setSystemTime(1_000_000);
});
afterEach(() => vi.useRealTimers());

describe("the menu's rows on a 226 ms link: own, plugins and newest rows (ms from the open) and requests", () => {
  const table = async (mode: "relay" | "sftp"): Promise<Record<string, string[]>> => {
    const out: Record<string, string[]> = {};
    for (const pane of panes) {
      const { first, again, late, mostOut } = await threeOpens(pane, mode);
      // Every open lists every row, the plugins' after the person's own.
      for (const opened of [first, again, late]) {
        expect(opened.rows.filter((entry) => entry.plugin === undefined)).toHaveLength(pane.rows);
        expect(opened.rows.filter((entry) => entry.plugin !== undefined)).toHaveLength(pane.pluginRows);
        expect(slashEntries(pane.source, opened.rows).length).toBeGreaterThanOrEqual(pane.rows);
      }
      expect(mostOut).toBeLessThanOrEqual(2 * fileReadsAtOnce);
      out[pane.name] = [cell(first, pane), cell(again, pane), cell(late, pane)];
    }
    return out;
  };

  it("with the relay up (a file read is one relay read): first open, again within five minutes, after six", async () => {
    expect(await table("relay")).toEqual({
      "codex 20": ["2034 / - / 2034 / 47", "0 / - / 0 / 0", "0 / - / 2034 / 46"],
      "codex 200": ["3842 / - / 3842 / 407", "0 / - / 0 / 0", "0 / - / 12204 / 406"],
      "claude 20": ["1130 / 4068 / 4068 / 142", "0 / 0 / 0 / 0", "0 / 0 / 5876 / 141"],
      "claude 200": ["3616 / 6554 / 6554 / 502", "0 / 0 / 0 / 0", "0 / 0 / 16046 / 501"],
      "agy 20": ["1130 / - / 1130 / 45", "0 / - / 0 / 0", "0 / - / 1582 / 44"],
    });
  });

  it("over SFTP alone (a file read is open, read and close)", async () => {
    expect(await table("sftp")).toEqual({
      "codex 20": ["2712 / - / 2712 / 107", "0 / - / 0 / 0", "0 / - / 3842 / 106"],
      "codex 200": ["8136 / - / 8136 / 1007", "0 / - / 0 / 0", "0 / - / 28928 / 1006"],
      "claude 20": ["1808 / 6328 / 6328 / 296", "0 / 0 / 0 / 0", "0 / 0 / 11526 / 295"],
      "claude 200": ["8136 / 12656 / 12656 / 1196", "0 / 0 / 0 / 0", "0 / 0 / 36838 / 1195"],
      "agy 20": ["1808 / - / 1808 / 105", "0 / - / 0 / 0", "0 / - / 3390 / 104"],
    });
  });
});

describe("what a send and Chat's own reads wait behind while the menu's reads are out", () => {
  /** 200 skills of 4 KB each in Codex's home, and a conversation of 64 KB. */
  const nodes = (): Record<string, FarNode> => {
    const out: Record<string, FarNode> = {};
    for (let n = 0; n < 200; n += 1) {
      const body = `---\nname: k${pad(n)}\ndescription: A skill\n---\n`;
      out[`${farHome}/.codex/skills/k${pad(n)}/SKILL.md`] = { file: body + "x".repeat(4_096 - body.length) };
    }
    out[rollout] = { file: `${"{}\n".repeat(64 * 1_024 / 3)}` };
    return out;
  };

  /** A conversation read as Chat makes it (its size, then its bytes) and a send (a Herdr request line on the relay), started now. */
  async function chatAndSend(m: FarMachine, mode: "relay" | "sftp"): Promise<{ read: number; send: number | null }> {
    const reader = m.reader(mode);
    const start = Date.now();
    let read = -1;
    let send: number | null = null;
    const reading = reader.size(rollout).then((size) => reader.read(rollout, 0, size)).then(() => (read = Date.now() - start));
    const sending =
      mode === "relay"
        ? m
            .relay()
            .request(JSON.stringify({ id: "send-1", method: "agent.prompt", params: { pane_id: "w1:p1", text: "hello" } }), 60_000)
            .then(() => (send = Date.now() - start))
        : Promise.resolve();
    let ended = false;
    void Promise.all([reading, sending]).then(() => (ended = true));
    await until(() => ended);
    return { read, send };
  }

  const held: Record<string, { alone: { read: number; send: number | null }; during: { read: number; send: number | null }; out: { requests: number; fileReads: number } }> = {
    "the fake link (latency alone), relay": { alone: { read: 452, send: 226 }, during: { read: 452, send: 226 }, out: { requests: 32, fileReads: 32 } },
    "the fake link (latency alone), sftp": { alone: { read: 904, send: null }, during: { read: 904, send: null }, out: { requests: 24, fileReads: 23 } },
    "the link at 1.5 MB/s, relay": { alone: { read: 512, send: 227 }, during: { read: 549, send: 260 }, out: { requests: 32, fileReads: 32 } },
    "the link at 1.5 MB/s, sftp": { alone: { read: 951, send: null }, during: { read: 1000, send: null }, out: { requests: 32, fileReads: 29 } },
  };

  for (const [label, link] of [
    ["the fake link (latency alone)", { roundTripMs: 226, bytesPerMs: Infinity }],
    ["the link at 1.5 MB/s", { roundTripMs: 226, bytesPerMs: 1_500 }],
  ] as const satisfies readonly (readonly [string, FarLink])[]) {
    for (const mode of ["relay", "sftp"] as const) {
      it(`${label}, ${mode}: alone, and while the most of the menu's file reads are out`, async () => {
        const alone = await chatAndSend(new FarMachine(nodes(), link), mode);
        const fileReads = mode === "relay" ? "relay-read" : "read";
        const readsOut = (m: FarMachine): number => m.asked.filter((ask) => ask.call === fileReads && ask.doneAt > Date.now()).length;
        const open = (m: FarMachine) => new SlashFolderEntries(() => Date.now()).answer(m.reader(mode), "far#1", "codex-skills", rollout, null);
        // A first read alone finds the moment the most file reads are out; the second, the same up to then, stops there.
        const start = Date.now();
        const first = new FarMachine(nodes(), link);
        let peak = { reads: 0, after: 0 };
        let firstDone = false;
        void open(first).then(() => (firstDone = true));
        await until(() => {
          if (readsOut(first) > peak.reads) peak = { reads: readsOut(first), after: Date.now() - start };
          return firstDone;
        });
        const m = new FarMachine(nodes(), link);
        const second = Date.now();
        const menu = open(m);
        await until(() => Date.now() - second >= peak.after && readsOut(m) >= peak.reads);
        const out = { requests: m.asked.filter((ask) => ask.doneAt > Date.now()).length, fileReads: readsOut(m) };
        const during = await chatAndSend(m, mode);
        let rows = -1;
        void menu.then((answer) => (rows = answer.entries.length));
        await until(() => rows >= 0);
        expect(rows).toBe(200);
        // The same requests and bytes either way; on the latency alone none waits, at 1.5 MB/s each waits for
        // the menu's replies already on the link (32 files of 4 KB: about 177 KB as relay frames, 132 KB over SFTP).
        expect(out.requests).toBeLessThanOrEqual(fileReadsAtOnce);
        expect({ alone, during, out }).toEqual(held[`${label}, ${mode}`]);
      });
    }
  }
});

describe("the round trips of one file", () => {
  const nodes = (): Record<string, FarNode> => ({
    [`${farHome}/.claude/skills/kit/SKILL.md`]: farSkill("kit", "A kit"),
    // A folder named SKILL.md: not a regular file.
    [`${farHome}/.claude/skills/odd/SKILL.md/inner`]: { file: "never read" },
    [`${farHome}/.claude/skills/big/SKILL.md`]: { file: `---\nname: big\ndescription: Big\n---\n${"y".repeat(5_000)}` },
    [`${farHome}/.claude/skills/away`]: { link: "/opt/skills/away" },
    "/opt/skills/away/SKILL.md": farSkill("away", "never"),
  });
  /** The requests asked about one skill's file, in order. */
  const callsFor = (m: FarMachine, name: string): string[] => m.asked.filter((ask) => ask.path.startsWith(`${farHome}/.claude/skills/${name}/`) || ask.path === `${farHome}/.claude/skills/${name}`).map((ask) => ask.call);

  for (const mode of ["relay", "sftp"] as const) {
    it(`${mode}: what each file asks, and the rows`, async () => {
      const m = new FarMachine(nodes());
      let rows: readonly SlashEntry[] | null = null;
      void new SlashFolderEntries(() => Date.now()).answer(m.reader(mode), "far#1", "claude-skills", claudeTranscript, null).then((answer) => (rows = answer.entries));
      await until(() => rows !== null);
      expect(rows).toEqual([
        { name: "big", description: "Big" },
        { name: "kit", description: "A kit" },
      ]);
      const relayReads = m.asked.filter((ask) => ask.call === "relay-read").map((ask) => ask.path);
      expect({ kit: callsFor(m, "kit"), big: callsFor(m, "big"), odd: callsFor(m, "odd"), away: callsFor(m, "away"), relayReads }).toEqual(
        mode === "relay"
          ? {
              // The relay's read makes the stat's checks: a regular file, its size, at most 4 KB; a folder it
              // refuses is asked its stat over SFTP, as before, and never opened.
              kit: ["realpath", "relay-read"],
              big: ["realpath", "relay-read"],
              odd: ["realpath", "relay-read", "stat"],
              away: ["realpath"],
              relayReads: expect.arrayContaining([`${farHome}/.claude/skills/kit/SKILL.md`, `${farHome}/.claude/skills/big/SKILL.md`]),
            }
          : {
              kit: ["realpath", "stat", "open", "read", "close"],
              big: ["realpath", "stat", "open", "read", "close"],
              odd: ["realpath", "stat"],
              away: ["realpath"],
              relayReads: [],
            },
      );
    });
  }
});
