// The menu above the Mac's message box shows the rows it keeps at once, on a
// far machine (test/support/slash-far.ts: the app's own reader, 226 ms a round
// trip, the relay up): rows older than five minutes answer at once while one
// read runs in the background, and its rows take their place when it lands
// (a row gone from the folder goes); rows kept for one pane's folders or one
// connection never answer for another; the menu's reads on one connection
// never have more than slashRequestsAtOnce requests out at once; the first
// open of 200 linked skills is read within its bound with every check made.
// In the box (the real Composer on the small hooks host, a fake bridge): the
// newer rows land in the open menu, filtered by what is typed, the marked row
// kept while it is still listed, the text and caret untouched, and nothing
// opens over text that no longer asks for the menu.

import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

import { decodeSessionTopology } from "../src/main/herdr/wire";
import type { HostView } from "../src/shared/ipc-contract";
import type { SidebarRow } from "../src/shared/sidebar-model";
import { slashEntries, slashFileBytes, type SlashEntry } from "../src/shared/slash-menu";
import { farCommand, farHome, FarMachine, farSkill, type FarNode } from "./support/slash-far";
import { elements, find, HookHost } from "./support/fake-hooks";

vi.mock("react", async (importOriginal) => {
  const actual = await importOriginal<typeof import("react")>();
  const { fakeReact } = await import("./support/fake-hooks");
  return { ...actual, ...fakeReact, default: { ...actual, ...fakeReact } };
});

const { SlashFolderEntries, slashRequestsAtOnce } = await import("../src/main/chat/slash-entries");
const { Composer } = await import("../src/renderer/components/MainPane");
const { composerDrafts } = await import("../src/renderer/components/composer-drafts");
const { pendingMessages } = await import("../src/renderer/chat/chat-state");
const { commandRows } = await import("../src/renderer/chat/command-rows");
const { slashMenuEntries } = await import("../src/renderer/chat/slash-menu-entries");

const rollout = `${farHome}/.codex/sessions/2026/11/29/rollout-1.jsonl`;
const claudeTranscript = `${farHome}/.claude/projects/-home-sam-app/0f4b.jsonl`;
const app = `${farHome}/app`;
/** The names as the menu lists them (by name, the plugins' after). */
const names = (entries: readonly SlashEntry[]): string[] => slashEntries("claude-skills", entries).map((entry) => entry.name);
const pad = (n: number): string => String(n).padStart(3, "0");

beforeEach(() => {
  vi.useFakeTimers();
  vi.setSystemTime(1_000_000);
});
afterEach(() => {
  vi.useRealTimers();
  vi.unstubAllGlobals();
});

/** Runs the fake clock to the next timer until `done()`, what each timer set going sent before the clock moves on. */
async function until(done: () => boolean): Promise<void> {
  for (let step = 0; step < 100_000; step += 1) {
    for (let turn = 0; turn < 50 && !done(); turn += 1) await Promise.resolve();
    if (done()) return;
    await vi.advanceTimersToNextTimerAsync();
  }
}

/** The promise's value once the fake clock has run to it, and the ms it took. */
async function timed<T>(promise: Promise<T>): Promise<{ value: T; ms: number }> {
  const start = Date.now();
  let value: { v: T } | null = null;
  void promise.then((v) => (value = { v }));
  await until(() => value !== null);
  return { value: value!.v, ms: Date.now() - start };
}

describe("rows older than five minutes", () => {
  it("answer at once, one read runs in the background, and its rows take their place when it lands: a row gone goes", async () => {
    const m = new FarMachine({
      [`${farHome}/.codex/skills/humanize/SKILL.md`]: farSkill("humanize", "Plain words"),
      [`${farHome}/.codex/skills/release-notes/SKILL.md`]: farSkill("release-notes", "Writes release notes"),
      [`${app}/.agents/skills/lint-fix/SKILL.md`]: farSkill("lint-fix", "From the pane's folder"),
    });
    const reader = m.reader("relay");
    const entries = new SlashFolderEntries(() => Date.now());
    const answer = () => entries.answer(reader, "far#1", "codex-skills", rollout, app);
    const first = await timed(answer());
    expect(first.value.more).toBe(false);
    expect(names(first.value.entries)).toEqual(["humanize", "lint-fix", "release-notes"]);
    expect(first.ms).toBeGreaterThan(0);
    const firstRequests = m.count();

    // Six minutes on, one skill gone and one new.
    vi.setSystemTime(Date.now() + 6 * 60_000);
    m.remove(`${farHome}/.codex/skills/release-notes`);
    m.put(`${farHome}/.codex/skills/glossary/SKILL.md`, farSkill("glossary", "Words the team uses"));
    const asked = m.count();
    const old = await timed(answer());
    expect(old).toEqual({ value: { entries: first.value.entries, more: true }, ms: 0 });
    // Opened again while that read runs: the same old rows at once, and no second read.
    const again = await timed(answer());
    expect(again).toEqual({ value: { entries: first.value.entries, more: true }, ms: 0 });
    const newest = await timed(entries.more(reader, "far#1", "codex-skills", rollout, app));
    expect(names(newest.value ?? [])).toEqual(["glossary", "humanize", "lint-fix"]);
    expect(newest.ms).toBeGreaterThan(0);
    await until(() => m.outNow === 0);
    // One read in the background: the first read's requests less the home's.
    expect(m.count() - asked).toBe(firstRequests - 1);
    // Taken: the next open has the new rows at once, nothing more to come and nothing asked.
    const after = m.count();
    expect(await timed(answer())).toEqual({ value: { entries: newest.value, more: false }, ms: 0 });
    expect(m.count()).toBe(after);
  });

  it("Claude Code: the kept plugin rows answer at once with the own rows; the newer of both come with more", async () => {
    const plugin = `${farHome}/.claude/plugins/cache/tools/acme/1.0.0`;
    const m = new FarMachine({
      [`${farHome}/.claude/skills/own-notes/SKILL.md`]: farSkill("own-notes", "The person's own skill"),
      [`${plugin}/skills/report/SKILL.md`]: farSkill("report", "Writes the weekly report"),
      [`${farHome}/.claude/plugins/installed_plugins.json`]: { file: JSON.stringify({ version: 2, plugins: { "acme@tools": [{ scope: "user", installPath: plugin }] } }) },
      [`${farHome}/.claude/settings.json`]: { file: JSON.stringify({ enabledPlugins: { "acme@tools": true } }) },
    });
    const reader = m.reader("relay");
    const entries = new SlashFolderEntries(() => Date.now());
    const open = async () => {
      const first = await timed(entries.answer(reader, "far#1", "claude", claudeTranscript, app));
      const more = first.value.more ? await timed(entries.more(reader, "far#1", "claude", claudeTranscript, app)) : null;
      return { first, more };
    };
    const one = await open();
    expect(names(one.more?.value ?? [])).toContain("acme:report");
    vi.setSystemTime(Date.now() + 6 * 60_000);
    m.put(`${plugin}/skills/summary/SKILL.md`, farSkill("summary", "Sums up a thread"));
    const late = await open();
    expect(late.first.ms).toBe(0);
    expect(late.first.value.more).toBe(true);
    expect(names(late.first.value.entries).filter((name) => name !== "own-notes" && !name.startsWith("acme:"))).toEqual([]);
    expect(names(late.first.value.entries)).toEqual(["own-notes", "acme:report"]);
    expect(names(late.more?.value ?? [])).toEqual(["own-notes", "acme:report", "acme:summary"]);
  });
});

describe("never another pane's, folder's or connection's rows", () => {
  it("a pane's old rows answer at once for its own folders only; another folder and another connection start from nothing", async () => {
    const m = new FarMachine({
      [`${farHome}/.agents/skills/glossary/SKILL.md`]: farSkill("glossary", "From the shared folder"),
      [`${app}/.agents/skills/lint-fix/SKILL.md`]: farSkill("lint-fix", "From the app"),
      [`${farHome}/web/.agents/skills/deploy/SKILL.md`]: farSkill("deploy", "From the site"),
    });
    const reader = m.reader("relay");
    const entries = new SlashFolderEntries(() => Date.now());
    const answer = (machine: string, cwd: string) => timed(entries.answer(reader, machine, "agy", "", cwd));
    expect(names((await answer("far#1", app)).value.entries)).toEqual(["glossary", "lint-fix"]);
    vi.setSystemTime(Date.now() + 6 * 60_000);
    // The app's rows, old: at once.
    const old = await answer("far#1", app);
    expect({ ms: old.ms, rows: names(old.value.entries), more: old.value.more }).toEqual({ ms: 0, rows: ["glossary", "lint-fix"], more: true });
    // Another pane's folder: its own read, its own rows, none of the app's.
    const site = await answer("far#1", `${farHome}/web`);
    expect(site.ms).toBeGreaterThan(0);
    expect(names(site.value.entries)).toEqual(["deploy", "glossary"]);
    // A new connection: nothing kept answers; it reads from nothing.
    const reconnected = await answer("far#2", app);
    expect(reconnected.ms).toBeGreaterThan(0);
    expect({ rows: names(reconnected.value.entries), more: reconnected.value.more }).toEqual({ rows: ["glossary", "lint-fix"], more: false });
  });
});

/** Claude Code's folders with `count` skills, two commands and three switched-on plugins of eight skills, for the pane in `cwd`. */
function claudeMachine(count: number, cwd: string): Record<string, FarNode> {
  const out: Record<string, FarNode> = {};
  for (let n = 0; n < count; n += 1) out[`${farHome}/.claude/skills/s${pad(n)}/SKILL.md`] = farSkill(`s${pad(n)}`, "A skill");
  out[`${cwd}/.claude/commands/ship.md`] = farCommand("Ships it");
  out[`${cwd}/.claude/commands/tidy.md`] = farCommand("Tidies it");
  const list: Record<string, object[]> = {};
  const on: Record<string, boolean> = {};
  for (let p = 0; p < 3; p += 1) {
    const folder = `${farHome}/.claude/plugins/cache/tools/plug${p}/1.0.0`;
    list[`plug${p}@tools`] = [{ scope: "user", installPath: folder }];
    on[`plug${p}@tools`] = true;
    for (let s = 0; s < 8; s += 1) out[`${folder}/skills/k${s}/SKILL.md`] = farSkill(`k${s}`, "A plugin skill");
  }
  out[`${farHome}/.claude/plugins/installed_plugins.json`] = { file: JSON.stringify({ version: 2, plugins: list }) };
  out[`${farHome}/.claude/settings.json`] = { file: JSON.stringify({ enabledPlugins: on }) };
  return out;
}

describe("the requests out at once on one connection", () => {
  it(`at most ${slashRequestsAtOnce}: two panes' own reads, a plugin read and a read in the background together`, async () => {
    const web = `${farHome}/web`;
    const m = new FarMachine({ ...claudeMachine(120, app), ...claudeMachine(120, web) });
    const reader = m.reader("relay");
    const entries = new SlashFolderEntries(() => Date.now());
    const webTranscript = `${farHome}/.claude/projects/-home-sam-web/0002.jsonl`;
    // The app's pane read once, then old.
    await timed(entries.load(reader, "far#1", "claude", claudeTranscript, app));
    vi.setSystemTime(Date.now() + 6 * 60_000);
    let ended = 0;
    // The app's old rows (a read in the background, then its plugins), the web pane's first open and its plugins.
    void entries.load(reader, "far#1", "claude", claudeTranscript, app).then(() => (ended += 1));
    void entries.load(reader, "far#1", "claude", webTranscript, web).then(() => (ended += 1));
    void entries.load(reader, "far#1", "claude-skills", webTranscript, web).then(() => (ended += 1));
    await until(() => ended === 3 && m.outNow === 0);
    expect(m.mostOut).toBeLessThanOrEqual(slashRequestsAtOnce);
    expect(m.mostOut).toBe(slashRequestsAtOnce);
  });
});

describe("the first open of 200 linked skills with the relay up", () => {
  it("in under 4 s on a 226 ms link, every check made: the links inside home, the regular file, the 4 KB, each file once", async () => {
    const nodes: Record<string, FarNode> = { [`${farHome}/.codex/skills`]: { link: `${farHome}/shared` } };
    for (let n = 0; n < 200; n += 1) {
      nodes[`${farHome}/shared/k${pad(n)}`] = { link: `${farHome}/store/k${pad(n)}` };
      nodes[`${farHome}/store/k${pad(n)}/SKILL.md`] = farSkill(`k${pad(n)}`, "A skill of the shared folder");
    }
    // A big one (its first 4 KB), a link out of home, a dangling one, a folder named SKILL.md, a second link to one file.
    nodes[`${farHome}/store/k000/SKILL.md`] = { file: `---\nname: k000\ndescription: Big\n---\n${"y".repeat(5_000)}` };
    nodes[`${farHome}/shared/away`] = { link: "/opt/skills/away" };
    nodes["/opt/skills/away/SKILL.md"] = farSkill("away", "never");
    nodes[`${farHome}/shared/gone`] = { link: `${farHome}/store/gone` };
    nodes[`${farHome}/shared/odd/SKILL.md/inner`] = { file: "never read" };
    nodes[`${farHome}/shared/twin`] = { link: `${farHome}/store/k001` };
    const m = new FarMachine(nodes);
    const asks: { max: number; path: string }[] = [];
    const reader = m.reader("relay");
    const read = reader.fileStart.bind(reader);
    reader.fileStart = (path: string, max: number) => (asks.push({ path, max }), read(path, max));
    const { value, ms } = await timed(new SlashFolderEntries(() => Date.now()).answer(reader, "far#1", "codex-skills", rollout, null));
    expect(names(value.entries)).toHaveLength(200);
    expect(names(value.entries)).not.toContain("away");
    expect(names(value.entries)).not.toContain("twin");
    expect(value.entries[0]).toEqual({ name: "k000", description: "Big" });
    expect(ms).toBeLessThan(4_000);
    // Every entry's realpath, then one relay read of at most 4 KB of each file inside home (none outside).
    expect(m.asked.filter((ask) => ask.call === "realpath" && ask.path.startsWith(`${farHome}/shared/`))).toHaveLength(204);
    expect(asks.every((ask) => ask.max === slashFileBytes && ask.path.startsWith(`${farHome}/`))).toBe(true);
    expect(m.asked.some((ask) => ask.path.startsWith("/opt"))).toBe(false);
    // The folder named SKILL.md: the relay refuses it, its stat says so, it is never opened.
    expect(m.asked.filter((ask) => ask.path === `${farHome}/shared/odd/SKILL.md`).map((ask) => ask.call)).toEqual(["realpath", "relay-read", "stat"]);
    expect(m.mostOut).toBeLessThanOrEqual(slashRequestsAtOnce);
  });
});

// MARK: - in the box

const answerMs = 2_000;
const rowsOf = (...list: string[]): SlashEntry[] => list.map((name) => ({ name, description: `About ${name}` }));

function hostOf(agent: string): HostView {
  const topology = decodeSessionTopology({
    version: "0.9.5",
    protocol: 22,
    workspaces: [],
    tabs: [],
    panes: [{ pane_id: "w1:p1", terminal_id: "t1", workspace_id: "w1", tab_id: "w1:t1", focused: false, agent_status: "idle", agent, revision: 1 }],
    layouts: [],
    agents: [{ pane_id: "w1:p1", agent, agent_status: "idle", agent_session: { source: `herdr:${agent}`, agent, kind: "id", value: "s-1" } }],
  });
  return { id: "mac-mini", name: "Mac mini", state: "connected", topology, run: { connection: 1, arrivals: { "w1:p1": 1 } } } as unknown as HostView;
}

/** Main answers the kept rows at once with more to come, and the newer rows `answerMs` later. */
function bridge(kept: SlashEntry[], newer: SlashEntry[]) {
  const asked: unknown[][] = [];
  vi.stubGlobal("window", {
    herdrDesktop: {
      sendToPane: () => Promise.resolve(),
      slashEntries: (...args: unknown[]) => {
        asked.push(args);
        if (args[4] !== true) return Promise.resolve({ entries: kept, more: true });
        return new Promise((resolve) => setTimeout(() => resolve(newer), answerMs));
      },
      copyText: () => undefined,
    },
  });
  return asked;
}

function box() {
  const row = { paneID: "w1:p1", name: "Notes", workspaceLabel: "notes", kind: "codex", isAgent: true, status: "idle" } as unknown as SidebarRow;
  const ui = new HookHost(Composer as (props: object) => unknown, { host: hostOf("codex"), row });
  ui.render();
  const textarea = () => find(ui.tree, "textarea")!;
  const value = () => textarea().props["value"] as string;
  let caret = 0;
  const element = { style: {} as Record<string, string>, scrollHeight: 24, focus: () => undefined, setSelectionRange: (start: number) => (caret = start) };
  const attach = () => {
    const ref = textarea().props["ref"] as { current: unknown } | undefined;
    if (ref !== undefined) ref.current = element;
  };
  attach();
  const typeOn = (characters: string) => {
    for (const character of characters) {
      const text = value();
      const next = text.slice(0, caret) + character + text.slice(caret);
      caret += character.length;
      (textarea().props["onChange"] as (e: unknown) => void)({ target: { value: next, selectionStart: caret }, nativeEvent: { inputType: "insertText", isComposing: false } });
      attach();
    }
  };
  const key = (name: string) => {
    (textarea().props["onKeyDown"] as (e: unknown) => void)({ key: name, shiftKey: false, metaKey: false, ctrlKey: false, altKey: false, nativeEvent: { isComposing: false }, preventDefault: () => undefined, stopPropagation: () => undefined });
    attach();
  };
  const rows = () => elements(ui.tree).filter((e) => e.type === "div" && typeof e.props["className"] === "string" && (e.props["className"] as string).startsWith("sm-row"));
  const nameOf = (row: ReturnType<typeof rows>[number]) => (elements(row).find((e) => e.props["className"] === "sm-n")?.props["children"] as string) ?? "";
  const rowNames = () => rows().map(nameOf);
  const marked = () => rows().filter((row) => row.props["className"] === "sm-row on").map(nameOf);
  const wait = async (ms: number) => {
    await vi.advanceTimersByTimeAsync(ms);
    attach();
  };
  return { value, typeOn, key, rowNames, marked, wait, caret: () => caret };
}

describe("the newer rows land in the open menu", () => {
  beforeEach(() => {
    // Boxes of the tests before still listen to the store: they render against a bridge too.
    bridge([], []);
    composerDrafts.clear();
    commandRows.clear();
    pendingMessages.clear();
    slashMenuEntries.clear();
  });

  it("in place: the marked row kept while still listed, the text and caret untouched; a row gone goes", async () => {
    const asked = bridge(rowsOf("alpha", "chart-kit", "humanize"), rowsOf("aaa-new", "alpha", "chart-kit"));
    const b = box();
    b.typeOn("$");
    await b.wait(0);
    expect(b.rowNames()).toEqual(["$alpha", "$chart-kit", "$humanize"]);
    b.key("ArrowDown");
    expect(b.marked()).toEqual(["$chart-kit"]);
    await b.wait(answerMs);
    expect(b.rowNames()).toEqual(["$aaa-new", "$alpha", "$chart-kit"]);
    expect(b.marked()).toEqual(["$chart-kit"]);
    expect({ text: b.value(), caret: b.caret() }).toEqual({ text: "$", caret: 1 });
    // One open: the first question and the one for more.
    expect(asked.map((args) => args[4] === true)).toEqual([false, true]);
    b.key("Enter");
    expect(b.value()).toBe("$chart-kit ");
  });

  it("unmarked, the row shown first stays marked; filtered by what is typed meanwhile", async () => {
    bridge(rowsOf("bravo", "humanize", "hum-notes"), rowsOf("hum-a", "humanize", "hum-notes", "zulu"));
    const b = box();
    b.typeOn("$hu");
    await b.wait(0);
    expect(b.rowNames()).toEqual(["$hum-notes", "$humanize"]);
    expect(b.marked()).toEqual(["$hum-notes"]);
    b.typeOn("m");
    expect(b.marked()).toEqual(["$hum-notes"]);
    await b.wait(answerMs);
    expect(b.rowNames()).toEqual(["$hum-a", "$hum-notes", "$humanize"]);
    expect(b.marked()).toEqual(["$hum-notes"]);
    expect(b.value()).toBe("$hum");
  });

  it("the marked row gone: the mark stays where it was; the text moved on: nothing opens when they land", async () => {
    bridge(rowsOf("alpha", "chart-kit", "humanize"), rowsOf("alpha", "delta", "humanize"));
    const b = box();
    b.typeOn("$");
    await b.wait(0);
    b.key("ArrowDown");
    expect(b.marked()).toEqual(["$chart-kit"]);
    await b.wait(answerMs);
    expect(b.rowNames()).toEqual(["$alpha", "$delta", "$humanize"]);
    expect(b.marked()).toEqual(["$delta"]);
    slashMenuEntries.clear();
    composerDrafts.clear();
    bridge(rowsOf("humanize"), rowsOf("humanize", "humble"));
    const c = box();
    c.typeOn("$hu");
    await c.wait(0);
    expect(c.rowNames()).toEqual(["$humanize"]);
    c.typeOn(" please");
    await c.wait(answerMs);
    expect(c.rowNames()).toEqual([]);
    expect(c.value()).toBe("$hu please");
  });
});
