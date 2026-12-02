// The menu's newer rows, read behind the rows shown, on a far machine
// (test/support/slash-far.ts: the app's own reader, the relay up): a read that
// fails for the connection's reasons (a dropped link, a relay read that timed
// out) never takes rows away, and the next open reads again; a folder really
// emptied loses its rows once a whole read lands. Plugin rows read at another
// time than the person's own still make 300 rows at most, a real file once,
// and are read again after own rows that changed. A relay read the menu gave
// up on stays counted until its reply comes, so no more than
// slashRequestsAtOnce of the menu's requests are ever on the wire. A file the
// relay refuses (a project outside home) is read over SFTP alone.

import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

import { SlashFolderEntries, slashRequestsAtOnce } from "../src/main/chat/slash-entries";
import { RequestTimedOutError } from "../src/main/herdr/errors";
import type { SlashEntry } from "../src/shared/slash-menu";
import { farCommand, farHome, FarMachine, farSkill, type FarNode } from "./support/slash-far";

const rollout = `${farHome}/.codex/sessions/2026/11/29/rollout-1.jsonl`;
const claudeTranscript = `${farHome}/.claude/projects/-home-sam-app/0f4b.jsonl`;
const codexSkills = `${farHome}/.codex/skills`;
const app = `${farHome}/app`;
const plugin = `${farHome}/.claude/plugins/cache/tools/acme/1.0.0`;
const pluginList = `${farHome}/.claude/plugins/installed_plugins.json`;
const names = (entries: readonly SlashEntry[] | null): string[] => (entries ?? []).map((entry) => entry.name);
const lost = (): Error => Object.assign(new Error("connection lost"), { code: 7 });

const pluginNodes = (): Record<string, FarNode> => ({
  [pluginList]: { file: JSON.stringify({ version: 2, plugins: { "acme@tools": [{ scope: "user", installPath: plugin }] } }) },
  [`${farHome}/.claude/settings.json`]: { file: JSON.stringify({ enabledPlugins: { "acme@tools": true } }) },
  [`${plugin}/skills/report/SKILL.md`]: farSkill("report", "A plugin's skill"),
  [`${plugin}/commands/format.md`]: farCommand("A plugin's command"),
});

beforeEach(() => {
  vi.useFakeTimers();
  vi.setSystemTime(1_000_000);
});
afterEach(() => vi.useRealTimers());

/** Runs the fake clock to the next timer until `done()`, what each timer set going sent before the clock moves on. */
async function until(done: () => boolean): Promise<void> {
  for (let step = 0; step < 100_000; step += 1) {
    for (let turn = 0; turn < 50 && !done(); turn += 1) await Promise.resolve();
    if (done()) return;
    await vi.advanceTimersToNextTimerAsync();
  }
  throw new Error("the fake clock ran out");
}

async function settled<T>(promise: Promise<T>): Promise<T> {
  let value: { v: T } | null = null;
  void promise.then((v) => (value = { v }));
  await until(() => value !== null);
  return value!.v;
}

describe("a read behind the rows shown that does not end whole", () => {
  const faults = {
    "a folder's listing lost with the link": (m: FarMachine, reader: ReturnType<FarMachine["reader"]>): (() => number) => {
      let left = 1;
      const list = reader.list.bind(reader);
      reader.list = async (path) => {
        if (path === codexSkills && left > 0) {
          left -= 1;
          throw lost();
        }
        return list(path);
      };
      return () => 1 - left;
    },
    "a file's relay read timed out": (m: FarMachine): (() => number) => {
      const relay = m.relay();
      const read = relay.read.bind(relay);
      let left = 1;
      relay.read = (path, ...rest) => {
        if (path.startsWith(`${codexSkills}/alpha/`) && left > 0) {
          left -= 1;
          return Promise.reject(new RequestTimedOutError(20));
        }
        return read(path, ...rest);
      };
      return () => 1 - left;
    },
  };

  for (const [fault, inject] of Object.entries(faults)) {
    it(`${fault}: the rows kept stay, with their age (the next open reads again); a whole read then takes their place`, async () => {
      const m = new FarMachine({
        [`${codexSkills}/alpha/SKILL.md`]: farSkill("alpha", "The first"),
        [`${codexSkills}/beta/SKILL.md`]: farSkill("beta", "The second"),
      });
      const reader = m.reader("relay");
      const entries = new SlashFolderEntries();
      const open = () => entries.answer(reader, "far#1", "codex-skills", rollout, null);
      const more = () => entries.more(reader, "far#1", "codex-skills", rollout, null);
      expect(names((await settled(open())).entries)).toEqual(["alpha", "beta"]);
      vi.setSystemTime(Date.now() + 6 * 60_000);
      // Gone on the far machine: only a whole read may take it away.
      m.remove(`${codexSkills}/beta`);
      const failed = inject(m, reader);
      const first = await settled(open());
      expect(first.more).toBe(true);
      expect(names(first.entries)).toEqual(["alpha", "beta"]);
      // The read behind them did not end whole: the rows kept, not what it read.
      expect(names(await settled(more()))).toEqual(["alpha", "beta"]);
      expect(failed()).toBe(1);
      // Their age as it was: the next open shows them and reads again.
      const next = await settled(open());
      expect(next).toEqual({ entries: first.entries, more: true });
      expect(names(await settled(more()))).toEqual(["alpha"]);
      expect(names((await settled(open())).entries)).toEqual(["alpha"]);
      expect((await settled(open())).more).toBe(false);
    });
  }

  it("a first read with nothing kept answers what it read, as before", async () => {
    const m = new FarMachine({ [`${codexSkills}/alpha/SKILL.md`]: farSkill("alpha", "The first") });
    const reader = m.reader("relay");
    const list = reader.list.bind(reader);
    let left = 1;
    reader.list = async (path) => {
      if (left > 0) {
        left -= 1;
        throw lost();
      }
      return list(path);
    };
    const entries = new SlashFolderEntries();
    expect(await settled(entries.answer(reader, "far#1", "codex-skills", rollout, null))).toEqual({ entries: [], more: false });
  });

  for (const fault of ["fails with the link", "meets its bound"] as const) {
    it(`Claude Code's plugin read ${fault}: the plugin rows kept stay in the open menu`, async () => {
      const m = new FarMachine({ ...pluginNodes(), [`${app}/.claude/commands/own.md`]: farCommand("The person's own") }, { roundTripMs: 5, bytesPerMs: Infinity });
      const reader = m.reader("relay");
      const entries = new SlashFolderEntries(undefined, 100);
      const open = () => entries.answer(reader, "far#1", "claude", claudeTranscript, app);
      const more = () => entries.more(reader, "far#1", "claude", claudeTranscript, app);
      expect(names(await settled(entries.load(reader, "far#1", "claude", claudeTranscript, app)))).toEqual(["own", "acme:format", "acme:report"]);
      vi.setSystemTime(Date.now() + 6 * 60_000);
      let left = 1;
      const read = reader.read.bind(reader);
      reader.read = async (path, ...rest) => {
        if (path === pluginList && left > 0) {
          left -= 1;
          if (fault === "fails with the link") throw lost();
          await new Promise((resolve) => setTimeout(resolve, 2_000));
        }
        return read(path, ...rest);
      };
      const first = await settled(open());
      expect(names(first.entries)).toEqual(["own", "acme:format", "acme:report"]);
      expect(first.more).toBe(true);
      expect(names(await settled(more()))).toEqual(["own", "acme:format", "acme:report"]);
      expect(left).toBe(0);
      // Not whole: the next open reads them again, and that read lands.
      expect((await settled(open())).more).toBe(true);
      expect(names(await settled(more()))).toEqual(["own", "acme:format", "acme:report"]);
    });
  }
});

describe("own rows and plugin rows read at different times", () => {
  it("300 rows at most and a real file once, and the plugin rows read again after own rows that changed", async () => {
    const m = new FarMachine({ ...pluginNodes(), [`${app}/.claude/skills/initial/SKILL.md`]: farSkill("initial", "The first own skill") });
    const reader = m.reader("relay");
    const entries = new SlashFolderEntries();
    const start = Date.now();
    expect(names(await settled(entries.load(reader, "far#1", "claude", claudeTranscript, app)))).toEqual(["initial", "acme:format", "acme:report"]);
    for (let n = 0; n < 297; n += 1) m.put(`${app}/.claude/skills/n${String(n).padStart(3, "0")}/SKILL.md`, farSkill(`n${String(n).padStart(3, "0")}`, "A newer own skill"));
    // An own link to the plugin's own skill: one real file, one row (the person's).
    m.put(`${app}/.claude/skills/report`, { link: `${plugin}/skills/report` });
    // The own rows old, the plugin rows still fresh (read after them).
    vi.setSystemTime(start + 300_250);
    const refreshed = Date.now();
    const first = await settled(entries.answer(reader, "far#1", "claude", claudeTranscript, app));
    expect(first.more).toBe(true);
    const newest = (await settled(entries.more(reader, "far#1", "claude", claudeTranscript, app)))!;
    expect(newest).toHaveLength(300);
    expect(names(newest)).toContain("report");
    expect(names(newest)).not.toContain("acme:report");
    expect(names(newest).at(-1)).toBe("acme:format");
    expect(m.asked.filter((ask) => ask.path === pluginList && ask.call === "realpath" && ask.sentAt >= refreshed)).toHaveLength(1);
    // Asked again: the same, nothing more read.
    const count = m.asked.length;
    expect(await settled(entries.answer(reader, "far#1", "claude", claudeTranscript, app))).toEqual({ entries: newest, more: false });
    expect(m.asked).toHaveLength(count);
  });
});

describe("a relay read the menu gave up on", () => {
  it(`stays counted until its reply comes: never more than ${slashRequestsAtOnce} of the menu's requests on the wire`, async () => {
    const nodes: Record<string, FarNode> = {};
    for (let n = 0; n < 90; n += 1) {
      const name = `s${String(n).padStart(3, "0")}`;
      const start = `---\nname: ${name}\ndescription: A long skill\n---\n`;
      nodes[`${codexSkills}/${name}/SKILL.md`] = { file: start + "x".repeat(4096 - start.length) };
    }
    // 5 KB a second: 32 replies of 4 KB take far longer than the reader's 20 s.
    const m = new FarMachine(nodes, { roundTripMs: 226, bytesPerMs: 5 });
    const reader = m.reader("relay");
    Reflect.set(reader, "timeoutMs", 20_000);
    const relay = m.relay();
    const read = relay.read.bind(relay);
    let timeouts = 0;
    relay.read = (...args) =>
      read(...args).catch((error: unknown) => {
        if (error instanceof RequestTimedOutError) timeouts += 1;
        throw error;
      });
    let gaveUp = 0;
    const fileStart = reader.fileStart.bind(reader);
    reader.fileStart = (...args) =>
      fileStart(...args).catch((error: unknown) => {
        if (error instanceof RequestTimedOutError) gaveUp += 1;
        throw error;
      });
    await settled(new SlashFolderEntries().answer(reader, "far#1", "codex-skills", rollout, null));
    const reads = m.asked.filter((ask) => ask.call === "relay-read");
    const most = Math.max(...reads.map(({ sentAt }) => reads.filter((ask) => ask.sentAt <= sentAt && ask.doneAt > sentAt).length));
    expect(most).toBeLessThanOrEqual(slashRequestsAtOnce);
    expect(m.mostOut).toBeLessThanOrEqual(slashRequestsAtOnce);
    // Gave up at the reader's deadline, but the relay request stayed out for its reply.
    expect(gaveUp).toBeGreaterThan(0);
    expect(timeouts).toBe(0);
    relay.close();
  });
});

describe("a file the relay refuses", () => {
  it("a project's skill outside home: its stat and read over SFTP alone, the relay asked once", async () => {
    const project = "/work/example";
    const file = `${project}/.agents/skills/project/SKILL.md`;
    const m = new FarMachine({ [`${codexSkills}/keep/SKILL.md`]: farSkill("keep", "In home"), [file]: farSkill("project", "A project outside home") });
    const reader = m.reader("relay");
    const rows = await settled(new SlashFolderEntries().load(reader, "far#1", "codex-skills", rollout, project));
    expect(names(rows)).toEqual(["keep", "project"]);
    expect(m.asked.filter((ask) => ask.path === file).map((ask) => ask.call)).toEqual(["realpath", "relay-read", "stat", "open", "read", "close"]);
  });
});
