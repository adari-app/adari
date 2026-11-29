// Antigravity CLI's model list is read once and kept (src/main/model-catalogs.ts, shared/model-catalog.ts
// catalogPolicy): a list read is kept 7 days, a read that ran and failed is never begun again on its own (not a minute
// later, not after 7 days, not after a relaunch: the cache file keeps a time and one fixed word for it), and only the
// picker's Refresh (ModelCatalogs.readAgain over IPC.modelCatalogRefresh) reads it then. A read that never ran (no
// connection) keeps nothing; a CLI with no list command is asked once per launch. Every other agent keeps the 10-minute
// and one-minute rule (test/model-catalogs.test.ts). A fake runner and a cache file in the test scratch folder; never
// the real CLI. The same cases as Tests/HerdrKitTests/AgyCacheTests.swift.

import { mkdtempSync, readFileSync, statSync } from "node:fs";
import path from "node:path";

import { describe, expect, it, vi } from "vitest";

import {
  catalogCacheText,
  FileCatalogStore,
  ListRanFailure,
  ModelCatalogs,
  parseCatalogCacheAll,
  readRemoteList,
  type CatalogRunner,
  type ListRun,
  type StoredCatalog,
} from "../src/main/model-catalogs";
import {
  agyBuiltIn,
  agyFallbackLine,
  agyKeptFailureLine,
  agySshSignInLine,
  agySshSignInReason,
  antigravityNoList,
  catalogAgents,
  catalogErrorLine,
  catalogModelFields,
  catalogPolicy,
  catalogRefreshable,
  isCatalogAgent,
  isCatalogModel,
  isFreshRead,
  maxCatalogModels,
  parseCatalog,
  type CatalogView,
} from "../src/shared/model-catalog";
import { agyPreselect } from "../src/shared/model-prefs";
import { scratch as scratchRoot } from "./support/this-mac-fake";

const registered = vi.hoisted(() => ({ handles: new Map<string, (...args: unknown[]) => unknown>() }));
vi.mock("electron", () => ({
  ipcMain: {
    handle: (channel: string, listener: (...args: unknown[]) => unknown) => registered.handles.set(channel, listener),
    on: () => undefined,
  },
}));

const { newAgentFlags, registerIpc } = await import("../src/main/ipc");
const { APP_ORIGIN } = await import("../src/main/protocol");
const { IPC } = await import("../src/shared/ipc-contract");

const fixture = (name: string): string => readFileSync(path.join(__dirname, "..", "fixtures", "agy", name), "utf8");
const listOutput = fixture("models-1.5.14.txt");
const listed = (() => {
  const parsed = parseCatalog("agy", listOutput);
  if (!parsed.ok) throw new Error(parsed.reason);
  return parsed.models;
})();

const scratch = mkdtempSync(path.join(scratchRoot, "agy-cache-"));

const minute = 60_000;
const hour = 60 * minute;
const day = 24 * hour;
const T = 1_700_000_000_000;

type Answer = () => Promise<ListRun>;
const list: Answer = () => Promise.resolve({ kind: "ran", code: 0, output: listOutput });
// What RemoteCatalogRunner hands on for 1.5.14's answer over SSH (plainSaid: its fixed reason).
const signIn: Answer = () => Promise.resolve({ kind: "ran", code: 1, output: "", said: agySshSignInReason });
const never: Answer = () => new Promise<ListRun>(() => undefined);
const missing: Answer = () => Promise.resolve({ kind: "missing" });
const unreadable: Answer = () => Promise.resolve({ kind: "ran", code: 0, output: "Fetching available models...\n" });
const cutOff: Answer = () => Promise.reject(new ListRanFailure("its answer was cut off", "unreadable"));
const noListCommand: Answer = () => Promise.resolve({ kind: "ran", code: 1, output: 'error: unknown command "models"\n' });

/** The machine's `agy models` as `answer` says, each run counted. */
class Machine implements CatalogRunner {
  readonly where = "Mac mini";
  runs = 0;
  answer: Answer = list;
  connected = true;
  run(): Promise<ListRun> {
    this.runs += 1;
    return this.answer();
  }
}

let worlds = 0;

/** One machine, one clock and one cache file; `launch` is the app starting (again) on that file. */
function world() {
  const file = path.join(scratch, `world-${(worlds += 1)}`, "model-catalogs.json");
  const machine = new Machine();
  const clock = { now: T };
  const launch = (): ModelCatalogs =>
    new ModelCatalogs({
      machine: () => (machine.connected ? { runner: machine, startCommand: async () => null } : null),
      store: new FileCatalogStore(file),
      now: () => clock.now,
      changed: () => undefined,
      deadlineMs: 20,
    });
  return { file, machine, clock, launch, disk: () => new FileCatalogStore(file).loadAll(), text: () => readFileSync(file, "utf8") };
}

/** Every way the app asks for the list (a picker opening, a Chat showing, New agent's check), each waited out. */
async function ask(catalogs: ModelCatalogs): Promise<CatalogView> {
  await catalogs.view("mini", "agy");
  await catalogs.settled("mini", "agy");
  return catalogs.afterReading("mini", "agy");
}

const flush = async (): Promise<void> => {
  for (let i = 0; i < 6; i += 1) await new Promise((resolve) => setImmediate(resolve));
};

describe("the rule, in one place", () => {
  it("Antigravity CLI: fresh 7 days, a failure not tried again, a time in the future old; every other agent as before", () => {
    expect(catalogPolicy("agy")).toEqual({ freshMs: 7 * day, retriesFailure: false });
    for (const agent of catalogAgents.filter((one) => one !== "agy")) {
      expect(catalogPolicy(agent)).toEqual({ freshMs: 10 * minute, retriesFailure: true });
      expect(catalogRefreshable(agent)).toBe(false);
      // A read time in the future stays fresh for them, as before.
      expect(isFreshRead(agent, T + day, T)).toBe(true);
      expect(isFreshRead(agent, T, T + 11 * minute)).toBe(false);
    }
    expect(catalogRefreshable("agy")).toBe(true);
    expect(isFreshRead("agy", T, T + 7 * day - 1)).toBe(true);
    expect(isFreshRead("agy", T, T + 7 * day)).toBe(false);
    expect(isFreshRead("agy", T + 1, T)).toBe(false);
  });
});

describe("a list read is kept 7 days", () => {
  it("asks at 11 minutes, 6 days and after a relaunch run nothing; at 7 days and a minute one read, the kept list shown meanwhile", async () => {
    const w = world();
    const first = w.launch();
    expect((await ask(first)).models).toEqual(listed);
    expect(w.machine.runs).toBe(1);
    for (const later of [11 * minute, hour, 6 * day]) {
      w.clock.now = T + later;
      await ask(first);
      expect(w.machine.runs).toBe(1);
    }
    // A start with a picked model begins no read either.
    await newAgentFlags(first, "mini", { workspaceId: "w1", folder: null, kind: "agy", ...agyPreselect });
    await flush();
    expect(w.machine.runs).toBe(1);
    // A relaunch: the list from the file, nothing run.
    const again = w.launch();
    const shown = await ask(again);
    expect(shown).toMatchObject({ readAt: T, error: null, loading: false });
    expect(shown.models).toEqual(listed);
    expect(w.machine.runs).toBe(1);
    // 7 days and a minute: the kept list shows while one read runs behind it.
    w.clock.now = T + 7 * day + minute;
    const old = await again.view("mini", "agy");
    expect(old.loading).toBe(true);
    expect(old.models).toEqual(listed);
    await again.afterReading("mini", "agy");
    expect(w.machine.runs).toBe(2);
    expect((await ask(again)).readAt).toBe(T + 7 * day + minute);
    expect(w.machine.runs).toBe(2);
  });

  it("a read time in the future (the clock set back) is old: one read, then the rule again", async () => {
    const w = world();
    await ask(w.launch());
    w.clock.now = T - day;
    const relaunched = w.launch();
    await ask(relaunched);
    expect(w.machine.runs).toBe(2);
    w.clock.now = T - day + minute;
    expect((await ask(relaunched)).readAt).toBe(T - day);
    expect(w.machine.runs).toBe(2);
  });
});

describe("a failed read is never begun again on its own", () => {
  it.each([
    ["the sign-in over SSH", signIn, "sign-in", agySshSignInLine, agySshSignInLine],
    ["a time out", never, "timeout", agyFallbackLine("it did not answer within 20 s"), agyKeptFailureLine],
    ["a missing program", missing, "not-found", agyFallbackLine("agy was not found on Mac mini"), agyKeptFailureLine],
    ["an answer naming no model", unreadable, "unreadable", agyFallbackLine("its list named no model"), agyKeptFailureLine],
    ["a cut answer", cutOff, "unreadable", agyFallbackLine("its answer was cut off"), agyKeptFailureLine],
  ] as const)("%s: the built-in list under its line; a minute, an hour, 8 days and a relaunch later nothing runs", async (_name, answer, kind, line, keptLine) => {
    const w = world();
    w.machine.answer = answer;
    const first = w.launch();
    const failed = await ask(first);
    expect(failed).toMatchObject({ readAt: null, error: line, none: null, loading: false });
    expect(failed.models).toEqual(agyBuiltIn);
    expect(w.machine.runs).toBe(1);
    // The machine would answer now: it is not asked.
    w.machine.answer = list;
    for (const later of [minute, hour, 8 * day]) {
      w.clock.now = T + later;
      expect((await ask(first)).error).toBe(line);
      expect(w.machine.runs).toBe(1);
    }
    expect(await w.disk()).toEqual({ catalogs: [], failures: [{ host: "mini", agent: "agy", at: T, kind }] });
    // A relaunch: the built-in list under the kept kind's fixed line; nothing run, also 8 days on.
    const again = w.launch();
    for (const later of [8 * day, 30 * day]) {
      w.clock.now = T + later;
      const shown = await ask(again);
      expect(shown).toMatchObject({ readAt: null, error: keptLine, none: null, loading: false });
      expect(shown.models).toEqual(agyBuiltIn);
      expect(w.machine.runs).toBe(1);
    }
  });

  it("the remote runner's cut answer is a read that ran (unreadable), not one that never ran", () => {
    let thrown: unknown = null;
    try {
      readRemoteList("startup noise only\n", "t0k3n0f0n3r3adAbc123");
    } catch (error) {
      thrown = error;
    }
    expect(thrown).toBeInstanceOf(ListRanFailure);
    expect(thrown).toMatchObject({ kind: "unreadable", message: "its answer was cut off" });
  });

  it("a kept list whose later read failed: the list stays, nothing runs again on its own, also after a relaunch", async () => {
    const w = world();
    const first = w.launch();
    await ask(first);
    w.clock.now = T + 8 * day;
    w.machine.answer = signIn;
    const failed = await ask(first);
    expect(w.machine.runs).toBe(2);
    expect(failed).toMatchObject({ readAt: T, error: catalogErrorLine("agy", agySshSignInReason) });
    expect(failed.models).toEqual(listed);
    w.machine.answer = list;
    for (const later of [8 * day + minute, 20 * day]) {
      w.clock.now = T + later;
      await ask(first);
      expect(w.machine.runs).toBe(2);
    }
    const disk = await w.disk();
    expect(disk.catalogs.map((entry) => [entry.host, entry.agent, entry.readAt, entry.models.length])).toEqual([["mini", "agy", T, 23]]);
    expect(disk.failures).toEqual([{ host: "mini", agent: "agy", at: T + 8 * day, kind: "sign-in" }]);
    // A relaunch: the kept list as read, nothing run.
    const again = w.launch();
    const shown = await ask(again);
    expect(shown).toMatchObject({ readAt: T, loading: false, none: null });
    expect(shown.models).toEqual(listed);
    expect(w.machine.runs).toBe(2);
  });
});

describe("Refresh", () => {
  it("reads at once whatever the list's age, and whatever failed before", async () => {
    const w = world();
    const app = w.launch();
    await ask(app);
    w.clock.now = T + minute;
    await app.readAgain("mini", "agy");
    await app.afterReading("mini", "agy");
    expect(w.machine.runs).toBe(2);
    w.machine.answer = signIn;
    await app.readAgain("mini", "agy");
    await app.afterReading("mini", "agy");
    expect(w.machine.runs).toBe(3);
    await app.readAgain("mini", "agy");
    await app.afterReading("mini", "agy");
    expect(w.machine.runs).toBe(4);
  });

  it("a press while a read runs begins no second run", async () => {
    const w = world();
    const app = w.launch();
    let release: (run: ListRun) => void = () => undefined;
    w.machine.answer = () => new Promise<ListRun>((resolve) => (release = resolve));
    const first = await app.readAgain("mini", "agy");
    expect(first.loading).toBe(true);
    const second = await app.readAgain("mini", "agy");
    expect(second.loading).toBe(true);
    await app.view("mini", "agy");
    await flush();
    expect(w.machine.runs).toBe(1);
    release({ kind: "ran", code: 0, output: listOutput });
    expect((await app.afterReading("mini", "agy")).models).toEqual(listed);
    expect(w.machine.runs).toBe(1);
  });

  it("success replaces the list and clears the kept failure, in memory and in the file; a failure keeps what was there", async () => {
    const w = world();
    w.machine.answer = signIn;
    const app = w.launch();
    await ask(app);
    expect((await w.disk()).failures).toHaveLength(1);
    w.machine.answer = list;
    w.clock.now = T + hour;
    await app.readAgain("mini", "agy");
    const read = await app.afterReading("mini", "agy");
    expect(read).toMatchObject({ readAt: T + hour, error: null, none: null });
    expect(read.models).toEqual(listed);
    expect(await w.disk()).toMatchObject({ failures: [] });
    expect(w.text()).not.toContain("failures");
    // A relaunch reads nothing: the list is fresh and nothing failed.
    const again = w.launch();
    await ask(again);
    expect(w.machine.runs).toBe(2);
    // A Refresh that fails keeps the list, says why, and keeps that it failed.
    w.machine.answer = signIn;
    await again.readAgain("mini", "agy");
    const kept = await again.afterReading("mini", "agy");
    expect(kept.models).toEqual(listed);
    expect(kept.error).toBe(catalogErrorLine("agy", agySshSignInReason));
    expect((await w.disk()).failures).toEqual([{ host: "mini", agent: "agy", at: T + hour, kind: "sign-in" }]);
  });

  it("main's call takes a machine and Antigravity CLI only; every other agent and a malformed request are refused", async () => {
    const asked: string[] = [];
    const view: CatalogView = { agent: "agy", models: agyBuiltIn, readAt: null, error: null, loading: true, none: null };
    registered.handles.clear();
    registerIpc({
      hosts: { backend: () => null, list: () => [], refresh: async () => undefined },
      modelCatalogs: {
        view: async () => view,
        settled: async () => view,
        readAgain: async (hostId: string, agent: string) => (asked.push(`${hostId} ${agent}`), view),
      },
    } as never);
    const event = { senderFrame: { url: APP_ORIGIN }, sender: { id: 1 } };
    const call = (...args: unknown[]) => Promise.resolve().then(() => registered.handles.get(IPC.modelCatalogRefresh)!(event, ...args));
    await expect(call("mini", "agy")).resolves.toEqual(view);
    for (const agent of catalogAgents.filter((one) => one !== "agy")) await expect(call("mini", agent)).rejects.toThrow("bad request");
    for (const args of [["mini"], ["mini", "gemini"], ["mini", "agy", "extra"], [3, "agy"], ["", "agy"], ["mini", null], ["x".repeat(4_096), "agy"], [{ id: "mini" }, "agy"]]) {
      await expect(call(...args)).rejects.toThrow("bad request");
    }
    expect(asked).toEqual(["mini agy"]);
  });
});

describe("what is not a failure", () => {
  it("nothing was run (the machine is not connected): no failure kept, and a later ask on a connected machine reads", async () => {
    const w = world();
    w.machine.connected = false;
    const app = w.launch();
    const view = await ask(app);
    expect(view.error).toBe(agyFallbackLine("the machine is not connected"));
    expect(w.machine.runs).toBe(0);
    expect(await w.disk()).toEqual({ catalogs: [], failures: [] });
    w.machine.connected = true;
    w.clock.now = T + minute;
    expect((await ask(app)).models).toEqual(listed);
    expect(w.machine.runs).toBe(1);
  });

  it("a CLI with no list command: no second run in the same launch, nothing kept, one run after a relaunch", async () => {
    const w = world();
    w.machine.answer = noListCommand;
    const app = w.launch();
    expect(await ask(app)).toMatchObject({ models: [], error: null, none: antigravityNoList });
    for (const later of [minute, 8 * day]) {
      w.clock.now = T + later;
      await ask(app);
      expect(w.machine.runs).toBe(1);
    }
    expect(await w.disk()).toEqual({ catalogs: [], failures: [] });
    const again = w.launch();
    expect(await ask(again)).toMatchObject({ models: [], none: antigravityNoList });
    expect(w.machine.runs).toBe(2);
    await ask(again);
    expect(w.machine.runs).toBe(2);
  });

  it("another agent's failure is never kept in the file, and is tried again a minute later as before", async () => {
    const w = world();
    w.machine.answer = missing;
    const app = w.launch();
    await app.settled("mini", "grok");
    expect(await w.disk()).toEqual({ catalogs: [], failures: [] });
    w.clock.now = T + minute;
    await app.view("mini", "grok");
    await app.afterReading("mini", "grok");
    expect(w.machine.runs).toBe(2);
  });
});

/** The cache file's parser as main (before this change) has it, copied whole: what an older build reads. */
function parseOnMain(text: string): StoredCatalog[] {
  const maxStoredCatalogs = 64;
  let parsed: unknown;
  try {
    parsed = JSON.parse(text);
  } catch {
    return [];
  }
  const record = typeof parsed === "object" && parsed !== null ? (parsed as Record<string, unknown>) : null;
  if (record?.["version"] !== 1 || !Array.isArray(record["catalogs"])) return [];
  const out: StoredCatalog[] = [];
  for (const raw of record["catalogs"].slice(0, maxStoredCatalogs)) {
    const entry = typeof raw === "object" && raw !== null ? (raw as Record<string, unknown>) : null;
    if (entry === null || typeof entry["host"] !== "string" || entry["host"].length > 256 || !isCatalogAgent(entry["agent"])) continue;
    if (typeof entry["readAt"] !== "number" || !Number.isFinite(entry["readAt"]) || !Array.isArray(entry["models"])) continue;
    const models = entry["models"].slice(0, maxCatalogModels).filter(isCatalogModel).map(catalogModelFields);
    if (models.length === 0) continue;
    // An OpenCode list kept from before its display names were read (`--verbose`) is read again.
    if (entry["agent"] === "opencode" && !models.some((model) => model.variants !== undefined)) continue;
    out.push({ host: entry["host"], agent: entry["agent"], readAt: entry["readAt"], models });
  }
  return out;
}

describe("the cache file", () => {
  const codex: StoredCatalog = { host: "mini", agent: "codex", readAt: T - hour, models: [{ id: "gpt-6-sol", label: "GPT-6-Sol", group: null, efforts: ["low", "high"], defaultEffort: "low", isDefault: false }] };

  it("a file written before this change loads unchanged, and with nothing failed this build writes the same bytes", () => {
    const before = JSON.stringify({ version: 1, catalogs: [{ host: codex.host, agent: codex.agent, readAt: codex.readAt, models: codex.models }] });
    expect(catalogCacheText([codex])).toBe(before);
    expect(parseCatalogCacheAll(before)).toEqual({ catalogs: parseOnMain(before), failures: [] });
  });

  it("a file this build wrote loads in the parser before it, every other list intact; and the reverse", async () => {
    const w = world();
    const app = w.launch();
    w.machine.answer = () => Promise.resolve({ kind: "ran", code: 0, output: JSON.stringify([{ slug: "gpt-6-sol", display_name: "GPT-6-Sol", supported_reasoning_levels: ["low", "high"], default_reasoning_level: "low" }]) });
    await app.settled("mini", "codex");
    w.machine.answer = signIn;
    await app.settled("box", "agy");
    w.clock.now = T + minute;
    w.machine.answer = list;
    await app.settled("mini", "agy");
    const text = w.text();
    expect(JSON.parse(text)).toMatchObject({ version: 1, failures: [{ host: "box", agent: "agy", at: T, kind: "sign-in" }] });
    // The older parser: the lists as written, the failures skipped.
    expect(parseOnMain(text)).toEqual((await w.disk()).catalogs);
    expect(parseOnMain(text).map((entry) => `${entry.host} ${entry.agent}`).sort()).toEqual(["mini agy", "mini codex"]);
    // The file the older build writes back (its catalogCacheText: no failures) still loads here.
    const older = JSON.stringify({ version: 1, catalogs: parseOnMain(text) });
    expect(parseCatalogCacheAll(older)).toEqual({ catalogs: parseOnMain(text), failures: [] });
    expect(statSync(w.file).mode & 0o777).toBe(0o600);
  });

  it("a failure holds a time and a fixed word only: never the program's words, a path or a name", async () => {
    const w = world();
    w.machine.answer = () => Promise.resolve({ kind: "ran", code: 1, output: "", said: "/Users/fixture-person/Library/vault.db: Pat Example could not open the vault" });
    const app = w.launch();
    const view = await ask(app);
    // The line on screen now says the program's words (as before); the file keeps none of them.
    expect(view.error).toContain("Pat Example");
    const text = w.text();
    for (const word of ["/Users", "fixture-person", "vault", "Pat", "Example", "could not", "open"]) expect(text).not.toContain(word);
    const failures = (JSON.parse(text) as { failures: Record<string, unknown>[] }).failures;
    expect(failures).toEqual([{ host: "mini", agent: "agy", at: T, kind: "error" }]);
    expect(Object.keys(failures[0]!)).toEqual(["host", "agent", "at", "kind"]);
    // After a relaunch the line is the fixed one.
    expect((await ask(w.launch())).error).toBe(agyKeptFailureLine);
  });

  it("an entry or field it does not know is skipped; other agents' failures, bad kinds, times and hosts dropped; at most 64", () => {
    const good = { host: "mini", agent: "agy", at: T, kind: "timeout" };
    const text = JSON.stringify({
      version: 1,
      catalogs: [{ host: codex.host, agent: codex.agent, readAt: codex.readAt, models: codex.models, extra: "kept out" }],
      failures: [
        { ...good, reason: "Pat Example's words", path: "/Users/fixture-person" },
        { ...good, agent: "codex" },
        { ...good, agent: "gemini" },
        { ...good, kind: "it could not read /Users/fixture-person" },
        { ...good, at: "yesterday" },
        { ...good, host: "h".repeat(257) },
        "not an entry",
      ],
      future: { anything: true },
    });
    expect(parseCatalogCacheAll(text)).toEqual({ catalogs: [codex], failures: [good] });
    expect(parseCatalogCacheAll(JSON.stringify({ version: 1, catalogs: [], failures: "none" }))).toEqual({ catalogs: [], failures: [] });
    const many = Array.from({ length: 70 }, (_, index) => ({ host: `h${index}`, agent: "agy" as const, at: index, kind: "sign-in" as const }));
    const written = parseCatalogCacheAll(catalogCacheText([], many));
    expect(written.failures).toHaveLength(64);
    expect(written.failures[0]).toEqual({ host: "h69", agent: "agy", at: 69, kind: "sign-in" });
  });
});
