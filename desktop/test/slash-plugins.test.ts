// Claude Code's plugins in the menu above the message box (shared/slash-menu.ts
// and main/chat/slash-entries.ts), on a fake machine of invented folders,
// files and links (realpath follows links as SFTP's does): a plugin lists its
// skills and commands as `<plugin>:<name>` after the person's own only when
// its key is true in the nearest settings file that names it; an entry with a
// projectPath only in that folder; its folder only when it really is inside
// home; a plugin list that does not read leaves the menu as without plugins.
// The rows equal Tests/Fixtures/slash-menu/plugins/rows.txt (HerdrKit's
// SlashPluginsTests reads the same folder). Typing finds a row by the start of
// its name after the colon, a pick puts the full name, and the menu's 300 rows
// hold with the plugins' rows the first left out.

import { readdirSync, readFileSync, statSync } from "node:fs";
import path from "node:path";

import { describe, expect, it } from "vitest";

import { refusedForTheFile, SlashFolderEntries, type SlashFolderReader } from "../src/main/chat/slash-entries";
import { TranscriptNotFoundError } from "../src/shared/chat/feed";
import {
  builtinEntries,
  filterEntries,
  isEntryName,
  pluginRow,
  slashEntries,
  slashPickInWord,
  slashPickText,
  slashPlugins,
  slashRereadMs,
  type SlashEntry,
} from "../src/shared/slash-menu";
import { keepEnabledPlugins } from "../src/shared/context-meter";
import { repoRoot } from "./support/swift-fixtures";

const encoder = new TextEncoder();
const home = "/home/sam";
const config = "/home/sam/claude-config";
const transcript = `${config}/projects/-home-sam-app/0001.jsonl`;
const pane = "/home/sam/app";
const listPath = `${config}/plugins/installed_plugins.json`;

type Node = { readonly file: string } | { readonly link: string } | "folder";

interface Asked {
  readonly call: "realpath" | "list" | "size" | "fileSize" | "read";
  readonly path: string;
}

/** A machine of folders, files and links (folders above each path exist); every request, with the path as asked. */
function machine(nodes: Record<string, Node>) {
  const tree = new Map<string, Node>();
  for (const [at, node] of Object.entries(nodes)) {
    tree.set(at, node);
    for (let cut = at.lastIndexOf("/"); cut > 0; cut = at.lastIndexOf("/", cut - 1)) {
      if (!tree.has(at.slice(0, cut))) tree.set(at.slice(0, cut), "folder");
    }
  }
  const asked: Asked[] = [];
  /** Links followed component by component (40 at most); null when missing or not absolute. */
  const resolve = (at: string): string | null => {
    if (!at.startsWith("/")) return null;
    let pending = at.slice(1).split("/");
    let real = "";
    let hops = 0;
    while (pending.length > 0) {
      const part = pending.shift()!;
      if (part === "" || part === ".") continue;
      if (part === "..") {
        real = real.slice(0, Math.max(0, real.lastIndexOf("/")));
        continue;
      }
      const next = `${real}/${part}`;
      const node = tree.get(next);
      if (node === undefined) return null;
      if (typeof node === "object" && "link" in node) {
        hops += 1;
        if (hops > 40) return null;
        pending = [...node.link.slice(1).split("/"), ...pending];
        real = "";
        continue;
      }
      real = next;
    }
    return real === "" ? "/" : real;
  };
  const fileOf = (at: string): string | null => {
    const real = resolve(at);
    const node = real === null ? undefined : tree.get(real);
    return node !== undefined && node !== "folder" && "file" in node ? node.file : null;
  };
  const reader: SlashFolderReader = {
    locate: () => Promise.resolve(null),
    home: () => Promise.resolve(home),
    realpath: (at) => {
      asked.push({ call: "realpath", path: at });
      return Promise.resolve(resolve(at));
    },
    list: (folder) => {
      asked.push({ call: "list", path: folder });
      const real = resolve(folder);
      if (real === null || tree.get(real) !== "folder") return Promise.reject(new TranscriptNotFoundError(folder));
      const names = new Set<string>();
      for (const each of tree.keys()) if (each.startsWith(`${real}/`)) names.add(each.slice(real.length + 1).split("/")[0]!);
      return Promise.resolve([...names]);
    },
    size: (at) => {
      asked.push({ call: "size", path: at });
      const text = fileOf(at);
      return text === null ? Promise.reject(new TranscriptNotFoundError(at)) : Promise.resolve(encoder.encode(text).length);
    },
    fileSize: (at) => {
      asked.push({ call: "fileSize", path: at });
      const text = fileOf(at);
      return text === null ? Promise.reject(new TranscriptNotFoundError(at)) : Promise.resolve(encoder.encode(text).length);
    },
    read: (at, offset, max) => {
      asked.push({ call: "read", path: at });
      const text = fileOf(at);
      return text === null ? Promise.reject(new TranscriptNotFoundError(at)) : Promise.resolve(encoder.encode(text).subarray(offset, offset + max));
    },
  };
  return { reader, asked, paths: () => asked.map((ask) => ask.path) };
}

const skill = (name: string, description: string): Node => ({ file: `---\nname: ${name}\ndescription: ${description}\n---\n\nThe body.\n` });
const command = (description: string): Node => ({ file: `---\ndescription: ${description}\n---\nSteps.\n` });
const json = (value: unknown): Node => ({ file: JSON.stringify(value) });
const installed = (plugins: Record<string, object[]>): Node => json({ version: 2, plugins });
const entry = (installPath: string, more: object = {}): object => ({
  scope: "user",
  installPath,
  version: "1.0.0",
  installedAt: "2026-01-02T03:04:05.000Z",
  lastUpdated: "2026-01-02T03:04:05.000Z",
  gitCommitSha: "0000000000000000000000000000000000000001",
  ...more,
});
const switched = (map: Record<string, boolean>): Node => json({ enabledPlugins: map });
const acmeAt = (folder: string): Record<string, Node> => ({
  [`${folder}/skills/report/SKILL.md`]: skill("report", "Writes the weekly report"),
  [`${folder}/skills/summary/SKILL.md`]: skill("summary", "Sums up a long thread"),
  [`${folder}/commands/tidy.md`]: command("Tidies the working folder"),
});
const acme = `${config}/plugins/cache/tools-market/acme/1.4.0`;
const own: Record<string, Node> = { [`${config}/skills/own-notes/SKILL.md`]: skill("own-notes", "The person's own skill") };
const acmeRows = ["acme:report", "acme:summary", "acme:tidy"];
/** A second plugin, switched on beside acme in the cases that keep acme out: its row shows that plugins do list. */
const beta = `${config}/plugins/cache/tools-market/beta/2.0.0`;
const betaFiles: Record<string, Node> = { [`${beta}/skills/plan/SKILL.md`]: skill("plan", "Plans the week") };

const load = (nodes: Record<string, Node>, source: "claude" | "claude-skills" = "claude", cwd: string | null = pane) => {
  const m = machine(nodes);
  return new SlashFolderEntries().load(m.reader, "mac#1", source, transcript, cwd).then((entries) => ({ entries, m }));
};
/** The names as the menu lists the rows read (beside the built-in ones): the person's own, then the plugins', by name. */
const names = (entries: readonly SlashEntry[]): string[] => slashEntries("claude-skills", entries).map((each) => each.name);

/** The shared fixture's folder tree, `home/` as /home/sam. */
function fixtureMachine(): Record<string, Node> {
  const root = path.join(repoRoot, "Tests/Fixtures/slash-menu/plugins/home");
  const out: Record<string, Node> = {};
  const walk = (folder: string): void => {
    for (const name of readdirSync(folder)) {
      const full = path.join(folder, name);
      if (statSync(full).isDirectory()) walk(full);
      else out[`${home}/${path.relative(root, full).split(path.sep).join("/")}`] = { file: readFileSync(full, "utf8") };
    }
  };
  walk(root);
  return out;
}

const fixtureRows = (): SlashEntry[] =>
  readFileSync(path.join(repoRoot, "Tests/Fixtures/slash-menu/plugins/rows.txt"), "utf8")
    .split("\n")
    .filter((line) => line !== "")
    .map((line) => ({ name: line.slice(1, line.indexOf("\t")), description: line.slice(line.indexOf("\t") + 1) }));

describe("a switched-on plugin's rows", () => {
  it("two skills and a command: three rows `<plugin>:<name>` after the person's own, equal to the shared fixture", async () => {
    const { entries, m } = await load(fixtureMachine());
    const menu = slashEntries("claude", entries);
    const extra = menu.slice(builtinEntries("claude").length);
    expect(extra.map(({ name, description }) => ({ name, description }))).toEqual(fixtureRows());
    expect(extra.slice(1).every((row) => row.plugin === "acme")).toBe(true);
    expect(extra[0]!.plugin).toBeUndefined();
    // The switched-off plugin's folder, the plugin's manifest and its other folders are never asked.
    expect(m.paths().some((at) => at.includes("/quiet/"))).toBe(false);
    expect(m.paths().some((at) => at.includes(".claude-plugin") || at.includes("/agents"))).toBe(false);
    // Nothing outside home is asked.
    expect(m.paths().every((at) => at.startsWith(`${home}/`))).toBe(true);
  });

  it("in the middle of a message: the plugin's skills, not its command", async () => {
    const { entries } = await load(fixtureMachine(), "claude-skills");
    expect(names(slashEntries("claude-skills", entries))).toEqual(["own-notes", "acme:report", "acme:summary"]);
  });

  it("the person's own rows first, then the plugins', each by name; an own row of the same name wins", () => {
    const rows: SlashEntry[] = [
      { name: "acme:report", description: "plugin", plugin: "acme" },
      { name: "zeta", description: "own" },
      { name: "acme:report", description: "own" },
      { name: "beta:alpha", description: "plugin", plugin: "beta" },
    ];
    expect(slashEntries("claude-skills", rows)).toEqual([
      { name: "acme:report", description: "own" },
      { name: "zeta", description: "own" },
      { name: "beta:alpha", description: "plugin", plugin: "beta" },
    ]);
  });
});

describe("which plugins", () => {
  const list = (more: object = {}) => installed({ "acme@tools-market": [entry(acme, more)] });

  it("switched off, named in no settings file, or its projectPath another folder: no rows (a switched-on sibling lists)", async () => {
    const both = (more: object = {}) => installed({ "acme@tools-market": [entry(acme, more)], "beta@tools-market": [entry(beta)] });
    const cases: [object, Record<string, boolean>][] = [
      [{}, { "acme@tools-market": false, "beta@tools-market": true }],
      [{}, { "beta@tools-market": true }],
      [{ scope: "local", projectPath: "/home/sam/other" }, { "acme@tools-market": true, "beta@tools-market": true }],
      // A neighbour whose name only starts the same is another folder.
      [{ scope: "local", projectPath: "/home/sam/ap" }, { "acme@tools-market": true, "beta@tools-market": true }],
    ];
    for (const [more, map] of cases) {
      const { entries, m } = await load({ ...own, ...acmeAt(acme), ...betaFiles, [listPath]: both(more), [`${config}/settings.json`]: switched(map) });
      expect(names(entries)).toEqual(["own-notes", "beta:plan"]);
      // Its folder is never read.
      expect(m.paths().some((at) => at.startsWith(acme))).toBe(false);
    }
  });

  it("a projectPath that is the pane's folder or holds it: rows", async () => {
    for (const projectPath of [pane, "/home/sam"]) {
      const { entries } = await load(
        { ...acmeAt(acme), [listPath]: list({ scope: "local", projectPath }), [`${config}/settings.json`]: switched({ "acme@tools-market": true }) },
        "claude",
        `${pane}/src`,
      );
      expect(names(entries)).toEqual(acmeRows);
    }
  });

  it("the nearest settings file that names the key decides: off in the pane's local settings beats on in the config's, and the reverse", async () => {
    const base = { ...acmeAt(acme), [listPath]: list() };
    const offNear = await load({
      ...base,
      [`${pane}/.claude/settings.local.json`]: switched({ "acme@tools-market": false }),
      [`${config}/settings.json`]: switched({ "acme@tools-market": true }),
    });
    expect(names(offNear.entries)).toEqual([]);
    const onNear = await load({
      ...base,
      [`${pane}/.claude/settings.local.json`]: switched({ "acme@tools-market": true }),
      [`${config}/settings.json`]: switched({ "acme@tools-market": false }),
    });
    expect(names(onNear.entries)).toEqual(acmeRows);
    // The project's settings.json sits between: it decides over the config's, the local file over it.
    const project = await load({
      ...base,
      [`${pane}/.claude/settings.json`]: switched({ "acme@tools-market": true }),
      [`${config}/settings.json`]: switched({ "acme@tools-market": false }),
    });
    expect(names(project.entries)).toEqual(acmeRows);
    // The local file decided: the farther files are not read.
    expect(onNear.m.paths()).not.toContain(`${config}/settings.json`);
  });

  it("only the enabledPlugins map is kept of a settings file, true alone switching a plugin on", () => {
    const kept = keepEnabledPlugins(
      JSON.stringify({ apiKeyHelper: "never kept", env: { TOKEN: "x" }, enabledPlugins: { "a@m": true, "b@m": false, "c@m": "yes", "bad key": true } }),
    );
    expect(kept).toEqual(
      new Map([
        ["a@m", true],
        ["b@m", false],
        ["c@m", false],
      ]),
    );
    expect(keepEnabledPlugins("{ not json")).toBeNull();
    expect(keepEnabledPlugins("[]")).toBeNull();
    expect(keepEnabledPlugins('{"theme":"dark"}')).toEqual(new Map());
  });
});

describe("where a plugin's files may be", () => {
  const on = { [`${config}/settings.json`]: switched({ "acme@tools-market": true }) };

  it("an installPath outside home, a link leaving it, a relative one or one with ..: no rows and nothing asked outside home (a sibling in home lists)", async () => {
    const outside = "/opt/plugins/acme";
    for (const installPath of [outside, "/home/sam/linked-acme", "claude-config/plugins/cache/tools-market/acme/1.4.0", "/home/sam/x/../../opt/plugins/acme"]) {
      const { entries, m } = await load({
        ...own,
        ...acmeAt(outside),
        ...betaFiles,
        "/home/sam/x/keep": { file: "x" },
        "/home/sam/linked-acme": { link: outside },
        [listPath]: installed({ "acme@tools-market": [entry(installPath)], "beta@tools-market": [entry(beta)] }),
        [`${config}/settings.json`]: switched({ "acme@tools-market": true, "beta@tools-market": true }),
      });
      expect(names(entries)).toEqual(["own-notes", "beta:plan"]);
      // Only the link's own path is resolved; nothing under /opt is listed or read, nor asked at all as written.
      expect(m.asked.filter((ask) => !ask.path.startsWith(`${home}/`))).toEqual([]);
      expect(m.asked.some((ask) => ask.call !== "realpath" && ask.path.includes("acme"))).toBe(false);
    }
  });

  it("a plugin's skill that is a link leaving home is passed over, its other skills listed", async () => {
    const { entries, m } = await load({
      ...acmeAt(acme),
      [`${acme}/skills/away`]: { link: "/opt/away" },
      "/opt/away/SKILL.md": skill("away", "Outside"),
      [listPath]: installed({ "acme@tools-market": [entry(acme)] }),
      ...on,
    });
    expect(names(entries)).toEqual(acmeRows);
    expect(m.asked.filter((ask) => ask.call !== "realpath").some((ask) => ask.path.includes("away"))).toBe(false);
  });

  it("<config>/plugins a link to a folder inside home, the installPath under another config folder in home: rows; a link leaving home: none", async () => {
    const elsewhere = "/home/sam/other-config/plugins/cache/tools-market/acme/1.4.0";
    const inside = await load({
      ...acmeAt(elsewhere),
      [`${config}/plugins`]: { link: "/home/sam/shared/plugins" },
      "/home/sam/shared/plugins/installed_plugins.json": installed({ "acme@tools-market": [entry(elsewhere)] }),
      ...on,
    });
    expect(names(inside.entries)).toEqual(acmeRows);
    const { entries, m } = await load({
      ...own,
      ...acmeAt(acme),
      [`${config}/plugins`]: { link: "/opt/shared/plugins" },
      "/opt/shared/plugins/installed_plugins.json": installed({ "acme@tools-market": [entry(acme)] }),
      ...on,
    });
    expect(names(entries)).toEqual(["own-notes"]);
    expect(m.asked.filter((ask) => ask.call !== "realpath").some((ask) => ask.path.startsWith("/opt"))).toBe(false);
  });

  it("a name with an odd character, or a colon of its own, is passed over", async () => {
    const { entries } = await load({
      ...acmeAt(acme),
      [`${acme}/skills/spaced/SKILL.md`]: skill("two words", "Odd"),
      [`${acme}/skills/colon/SKILL.md`]: skill("acme:again", "Colon"),
      [`${acme}/commands/odd$.md`]: command("Odd"),
      [listPath]: installed({ "acme@tools-market": [entry(acme)] }),
      ...on,
    });
    expect(names(entries)).toEqual(acmeRows);
    expect(pluginRow("acme", { name: "report", description: "" })).toEqual({ name: "acme:report", description: "", plugin: "acme" });
    expect(pluginRow("acme", { name: "a:b", description: "" })).toBeNull();
    expect(pluginRow("acme", { name: "x".repeat(124), description: "" })).toBeNull();
    expect(isEntryName("acme:report")).toBe(true);
  });
});

describe("a plugin list that does not read", () => {
  const on = { [`${config}/settings.json`]: switched({ "acme@tools-market": true }) };
  const without = async (): Promise<SlashEntry[]> => slashEntries("claude", (await load({ ...own, ...acmeAt(acme), ...on })).entries);

  it("a list that reads gives rows; not JSON, another shape, or over its 64 KB: the menu as without plugins", async () => {
    const plain = await without();
    expect(plain.map((row) => row.name).slice(-1)).toEqual(["own-notes"]);
    const read = await load({ ...own, ...acmeAt(acme), [listPath]: installed({ "acme@tools-market": [entry(acme)] }), ...on });
    expect(names(read.entries)).toEqual(["own-notes", ...acmeRows]);
    const big = JSON.stringify({ version: 2, plugins: { "acme@tools-market": [entry(acme)] }, pad: "x".repeat(64 * 1_024) });
    for (const list of ["{ not json", "[]", '{"version":2,"plugins":[]}', '{"version":2}', big]) {
      const { entries, m } = await load({ ...own, ...acmeAt(acme), [listPath]: { file: list }, ...on });
      expect(slashEntries("claude", entries)).toEqual(plain);
      expect(m.paths().some((at) => at.startsWith(acme))).toBe(false);
    }
    // The size is asked; the larger list is never read.
    const { m } = await load({ ...own, [listPath]: { file: big }, ...on });
    expect(m.asked.some((ask) => ask.call === "read" && ask.path === listPath)).toBe(false);
  });

  it("an entry of another shape is passed over, the others listed", () => {
    const text = JSON.stringify({
      plugins: {
        "acme@tools-market": [entry(acme)],
        "nopath@tools-market": [{ scope: "user" }],
        "odd key": [entry(acme)],
        "managed@tools-market": [entry(acme, { scope: "managed" })],
        "list@tools-market": entry(acme),
      },
    });
    expect(slashPlugins(text, pane, home)).toEqual([{ key: "acme@tools-market", name: "acme", installPath: acme }]);
  });
});

describe("typing and picking", () => {
  const rows = (): SlashEntry[] =>
    slashEntries("claude-skills", [
      { name: "about-reports", description: "" },
      { name: "acme:report", description: "", plugin: "acme" },
      { name: "acme:summary", description: "", plugin: "acme" },
    ]);
  const listed = (entries: readonly SlashEntry[]): string[] => entries.map((each) => each.name);

  it("the start of the name after the colon finds the row, as does the start of the full name, after the person's own", () => {
    // "/rep" starts acme:report's name after the colon; about-reports only holds it, and is the person's own: the
    // plugins' rows come after every own row that matches (arriving later, they only add to the end).
    expect(listed(filterEntries(rows(), "rep"))).toEqual(["about-reports", "acme:report"]);
    expect(listed(filterEntries(rows(), "acme:s"))).toEqual(["acme:summary"]);
    expect(listed(filterEntries(rows(), "acme"))).toEqual(["acme:report", "acme:summary"]);
    // An own row with a colon is found by the start of its full name only (after it, as any name that holds the text).
    const mixed = [
      { name: "team:deploy", description: "" },
      { name: "deploy-now", description: "" },
    ];
    expect(listed(filterEntries(mixed, "dep"))).toEqual(["deploy-now", "team:deploy"]);
  });

  it("a pick of the row \"rep\" finds puts the full name, at the start of the box and in a message", async () => {
    const start = filterEntries(slashEntries("claude", (await load(fixtureMachine())).entries), "acme:r")[0]!;
    expect(slashPickText("/", start.name)).toBe("/acme:report ");
    const word = filterEntries(slashEntries("claude-skills", (await load(fixtureMachine(), "claude-skills")).entries), "rep")[0]!;
    const text = "please /rep";
    expect(slashPickInWord(text, 7, text.length, "/", word.name)).toEqual({ text: "please /acme:report ", caret: 20 });
  });
});

describe("the menu's 300 rows", () => {
  const on = { [`${config}/settings.json`]: switched({ "acme@tools-market": true }) };

  it("more plugin skills than fit: the person's own rows all show, the plugins' fill what is left", async () => {
    const nodes: Record<string, Node> = { [listPath]: installed({ "acme@tools-market": [entry(acme)] }), ...on };
    for (let n = 0; n < 290; n += 1) nodes[`${config}/skills/own-${String(n).padStart(3, "0")}/SKILL.md`] = skill(`own-${String(n).padStart(3, "0")}`, "x");
    for (let n = 0; n < 20; n += 1) nodes[`${acme}/skills/p-${String(n).padStart(2, "0")}/SKILL.md`] = skill(`p-${String(n).padStart(2, "0")}`, "x");
    const { entries, m } = await load(nodes);
    expect(entries).toHaveLength(300);
    expect(entries.filter((row) => row.plugin === undefined)).toHaveLength(290);
    expect(names(entries.filter((row) => row.plugin !== undefined))).toEqual(Array.from({ length: 10 }, (_, n) => `acme:p-0${n}`));
    // The ones left out are never read.
    expect(m.asked.some((ask) => ask.call === "read" && ask.path.includes("/p-15/"))).toBe(false);
    // With 300 of the person's own, the plugin list is not read at all.
    for (let n = 290; n < 300; n += 1) nodes[`${config}/skills/own-${String(n).padStart(3, "0")}/SKILL.md`] = skill(`own-${String(n).padStart(3, "0")}`, "x");
    const full = await load(nodes);
    expect(full.entries.every((row) => row.plugin === undefined)).toBe(true);
    expect(full.m.paths()).not.toContain(listPath);
  });
});

describe("the cost", () => {
  it("six switched-on plugins with 100 skills in all: the requests over the connection", async () => {
    const nodes: Record<string, Node> = {};
    const plugins: Record<string, object[]> = {};
    const switches: Record<string, boolean> = {};
    for (let p = 0; p < 6; p += 1) {
      const folder = `${config}/plugins/cache/tools-market/plug${p}/1.0.0`;
      plugins[`plug${p}@tools-market`] = [entry(folder)];
      switches[`plug${p}@tools-market`] = true;
      for (let s = 0; s < (p < 4 ? 17 : 16); s += 1) nodes[`${folder}/skills/s${s}/SKILL.md`] = skill(`s${s}`, "x");
    }
    nodes[listPath] = installed(plugins);
    nodes[`${config}/settings.json`] = switched(switches);
    const { entries, m } = await load(nodes);
    expect(entries).toHaveLength(100);
    const count = (call: Asked["call"]) => m.asked.filter((ask) => ask.call === call).length;
    // The person's own two config folders and the pane's two: 4 realpaths (none there).
    // The list: realpath, size, read. Settings, nearest first: the pane's two missing (a realpath each), the config's
    // realpath, size, read. Each plugin: its folder's realpath, then commands (realpath, missing) and skills (realpath,
    // list). Each skill: realpath, fileSize, read.
    expect({ realpath: count("realpath"), list: count("list"), size: count("size"), fileSize: count("fileSize"), read: count("read") }).toEqual({
      realpath: 4 + 1 + 3 + 6 * 3 + 100,
      list: 6,
      size: 2,
      fileSize: 100,
      read: 2 + 100,
    });
    expect(m.asked).toHaveLength(126 + 6 + 2 + 100 + 102);
  });
});

/**
 * The reader with the requests `held` picks (by path) left unanswered until `release`, which answers them and lets
 * every later one through; `waiting`: how many are unanswered now; `asked`: every path asked, held or not.
 */
function holding(reader: SlashFolderReader, held: (at: string) => boolean) {
  let open = false;
  const waiting: (() => void)[] = [];
  const asked: string[] = [];
  const gate = <T>(at: string, work: () => Promise<T>): Promise<T> => {
    asked.push(at);
    return !open && held(at) ? new Promise<void>((resolve) => waiting.push(resolve)).then(work) : work();
  };
  const out: SlashFolderReader = {
    ...reader,
    realpath: (at) => gate(at, () => reader.realpath!(at)),
    list: (at) => gate(at, () => reader.list!(at)),
    size: (at) => gate(at, () => reader.size(at)),
    fileSize: (at) => gate(at, () => reader.fileSize!(at)),
    read: (at, offset, max, options) => gate(at, () => reader.read(at, offset, max, options)),
  };
  return {
    reader: out,
    asked,
    waiting: () => waiting.length,
    release: () => {
      open = true;
      for (const answer of waiting.splice(0)) answer();
    },
  };
}

/** The promise's value, or "late" when it has not come within `ms`. */
const within = <T>(promise: Promise<T>, ms = 1_000): Promise<T | "late"> =>
  Promise.race([promise, new Promise<"late">((resolve) => setTimeout(() => resolve("late"), ms))]);

const settled = async (): Promise<void> => {
  for (let i = 0; i < 20; i += 1) await new Promise((resolve) => setTimeout(resolve, 0));
};

describe("the person's own rows first, the plugins' after them", () => {
  const on = { [`${config}/settings.json`]: switched({ "acme@tools-market": true, "beta@tools-market": true }) };
  const both = installed({ "acme@tools-market": [entry(acme)], "beta@tools-market": [entry(beta)] });
  const nodes = (): Record<string, Node> => ({ ...own, ...acmeAt(acme), ...betaFiles, [listPath]: both, ...on });

  it("a plugin read that never answers: the person's own rows are answered after the own requests alone, the same as without plugins", async () => {
    const m = machine(nodes());
    const held = holding(m.reader, (at) => at === listPath);
    const first = await within(new SlashFolderEntries().answer(held.reader, "mac#1", "claude", transcript, pane));
    if (first === "late") throw new Error("the person's own rows waited for the plugin read");
    expect(names(first.entries)).toEqual(["own-notes"]);
    expect(first.more).toBe(true);
    // Answered when the own read ended: its 8 requests, what it asks with no plugins at all; the plugin read
    // started after them with the plugin list's realpath, unanswered.
    await settled();
    const ownRequests = held.asked.slice(0, 8);
    expect(held.asked).toEqual([...ownRequests, listPath]);
    expect(ownRequests.includes(listPath)).toBe(false);
    // With no plugin list at all: the same, the list's realpath the one request more.
    const plain = machine(own);
    await new SlashFolderEntries().answer(plain.reader, "mac#1", "claude", transcript, pane);
    await settled();
    expect(plain.paths()).toEqual([...ownRequests, listPath]);
    expect(held.waiting()).toBe(1);
  });

  it("a second pane's own rows are answered while the first pane's plugin read runs", async () => {
    const web = "/home/sam/web";
    const m = machine({ ...nodes(), [`${web}/.claude/skills/web-notes/SKILL.md`]: skill("web-notes", "The web project's skill") });
    const held = holding(m.reader, (at) => at === listPath);
    const entries = new SlashFolderEntries();
    expect(await within(entries.answer(held.reader, "mac#1", "claude", transcript, pane))).not.toBe("late");
    const second = await within(entries.answer(held.reader, "mac#1", "claude", `${config}/projects/-home-sam-web/0002.jsonl`, web));
    if (second === "late") throw new Error("the second pane's own rows waited for the first pane's plugin read");
    expect(names(second.entries)).toEqual(["own-notes", "web-notes"]);
    expect(second.more).toBe(true);
  });

  it("a plugin read cut at its bound shows what it found for that open; the next open reads again and shows all; a whole read is kept 5 minutes", async () => {
    let now = 1_000;
    const m = machine(nodes());
    // beta's folder does not answer before the bound (50 ms here).
    const held = holding(m.reader, (at) => at.startsWith(beta));
    const entries = new SlashFolderEntries(() => now, 50);
    const answer = () => entries.answer(held.reader, "mac#1", "claude", transcript, pane);
    const more = async () => names((await entries.more(held.reader, "mac#1", "claude", transcript, pane))!);
    expect((await answer()).more).toBe(true);
    expect(await more()).toEqual(["own-notes", ...acmeRows]);
    // The cut read is not kept: once it has settled, the next open reads the plugins again, and this time all of them.
    held.release();
    await settled();
    const again = await answer();
    expect(again.more).toBe(true);
    expect(names(again.entries)).toEqual(["own-notes"]);
    expect(await more()).toEqual(["own-notes", ...acmeRows, "beta:plan"]);
    // That read ended whole: kept, so an open inside the 5 minutes asks nothing and has all the rows at once.
    const asked = m.asked.length;
    now += slashRereadMs - 1;
    const kept = await answer();
    expect(kept).toEqual({ entries: expect.any(Array), more: false });
    expect(names(kept.entries)).toEqual(["own-notes", ...acmeRows, "beta:plan"]);
    expect(m.asked).toHaveLength(asked);
    now += 1;
    expect((await answer()).more).toBe(true);
  });

  it("a request that fails for the connection's reasons: the rows found show for that open and the next open reads again; a missing file is passed over", async () => {
    const m = machine(nodes());
    let failed = 0;
    const reader: SlashFolderReader = {
      ...m.reader,
      read: (at, offset, max, options) => {
        if (at.startsWith(beta) && failed === 0) {
          failed += 1;
          return Promise.reject(new Error("timed out"));
        }
        return m.reader.read(at, offset, max, options);
      },
    };
    const entries = new SlashFolderEntries();
    const open = async () => {
      await entries.answer(reader, "mac#1", "claude", transcript, pane);
      return names((await entries.more(reader, "mac#1", "claude", transcript, pane))!);
    };
    expect(await open()).toEqual(["own-notes", ...acmeRows]);
    await settled();
    expect(await open()).toEqual(["own-notes", ...acmeRows, "beta:plan"]);
    // Read whole (beta's commands folder is missing: passed over): kept.
    expect(await entries.answer(reader, "mac#1", "claude", transcript, pane)).toEqual({ entries: expect.any(Array), more: false });
    // The file's reasons: missing, refused, any SFTP status but "no connection" (6) and "connection lost" (7).
    const status = (code: number) => Object.assign(new Error("status"), { code });
    expect([new TranscriptNotFoundError("/x"), status(2), status(3), status(4)].map(refusedForTheFile)).toEqual([true, true, true, true]);
    expect([new Error("timed out"), status(6), status(7), Object.assign(new Error("reset"), { code: "ECONNRESET" })].map(refusedForTheFile)).toEqual([
      false,
      false,
      false,
      false,
    ]);
  });

  it("two opens while one plugin read runs start one plugin read", async () => {
    const m = machine(nodes());
    const held = holding(m.reader, (at) => at === listPath);
    const entries = new SlashFolderEntries();
    await entries.answer(held.reader, "mac#1", "claude", transcript, pane);
    await entries.answer(held.reader, "mac#1", "claude", transcript, pane);
    await entries.answer(held.reader, "mac#1", "claude-skills", transcript, pane);
    await settled();
    expect(held.asked.filter((at) => at === listPath)).toHaveLength(1);
    held.release();
    expect(names((await entries.more(held.reader, "mac#1", "claude", transcript, pane))!)).toEqual(["own-notes", ...acmeRows, "beta:plan"]);
    expect(m.asked.filter((ask) => ask.call === "realpath" && ask.path === listPath)).toHaveLength(1);
  });

  it("no folder known, then the home folder as the pane's folder with the plugin off in its local settings: no row", async () => {
    // The config folder is home's .claude: with the pane's folder home, the menu's folders are the same as with none.
    const dotClaude = `${home}/.claude`;
    const installedAt = `${dotClaude}/plugins/cache/tools-market/acme/1.4.0`;
    const m = machine({
      ...acmeAt(installedAt),
      [`${dotClaude}/plugins/installed_plugins.json`]: installed({ "acme@tools-market": [entry(installedAt)] }),
      [`${dotClaude}/settings.json`]: switched({ "acme@tools-market": true }),
      [`${dotClaude}/settings.local.json`]: switched({ "acme@tools-market": false }),
    });
    const entries = new SlashFolderEntries();
    const session = `${dotClaude}/projects/-home-sam/0003.jsonl`;
    // No folder known: the config's settings alone decide, and the plugin is on.
    expect(names(await entries.load(m.reader, "mac#1", "claude", session, null))).toEqual(acmeRows);
    // Home as the pane's folder: its local settings switch the plugin off.
    expect(names(await entries.load(m.reader, "mac#1", "claude", session, home))).toEqual([]);
  });
});
