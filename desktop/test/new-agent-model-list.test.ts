// New agent's Model list for Codex against the Model chip's picker, both on
// main's real list service (src/main/model-catalogs.ts) with a fake runner,
// wired to the page's store as the bridge does (a change main sends while it
// answers arrives before that answer): the kept list older than 10 minutes
// shows at once, a read runs behind, and when it lands while the list is open
// the rows change in place. Which machine's list each shows, and how many
// requests one open makes.

import { afterEach, describe, expect, it, vi } from "vitest";

import type { HostView } from "../src/shared/ipc-contract";
import type { SidebarRow } from "../src/shared/sidebar-model";
import { decodeSessionTopology } from "../src/main/herdr/wire";
import { HookHost, elements } from "./support/fake-hooks";

vi.mock("react", async (importOriginal) => {
  const actual = await importOriginal<typeof import("react")>();
  const { fakeReact } = await import("./support/fake-hooks");
  return { ...actual, ...fakeReact, default: { ...actual, ...fakeReact } };
});

const { ModelPicker } = await import("../src/renderer/components/ModelPicker");
const { AgentChips } = await import("../src/renderer/components/AgentChips");
const { NewAgentDialog } = await import("../src/renderer/components/NewAgentDialog");
const { agentPicks } = await import("../src/renderer/components/agent-picks");
const { modelCatalogStore } = await import("../src/renderer/components/model-catalog-store");
const { ModelCatalogs } = await import("../src/main/model-catalogs");
const { parseCatalog } = await import("../src/shared/model-catalog");
const { lastKindKey, newAgentPlaces } = await import("../src/shared/new-agent");
const { rememberStartChoice } = await import("../src/shared/model-prefs");

type Node = { type: unknown; props: Record<string, unknown> };
type Run = { kind: "ran"; code: number; output: string };

/** A Codex list as `codex debug models` prints it: the slugs in priority order. */
const codexList = (slugs: readonly string[]): string =>
  JSON.stringify({
    models: slugs.map((slug, priority) => ({
      slug,
      display_name: slug,
      visibility: "list",
      priority,
      supported_reasoning_levels: [{ effort: "low" }, { effort: "medium" }, { effort: "high" }],
      default_reasoning_level: "medium",
    })),
  });
const modelsOf = (slugs: readonly string[]) => {
  const parsed = parseCatalog("codex", codexList(slugs));
  if (!parsed.ok) throw new Error(parsed.reason);
  return parsed.models;
};

const keptSlugs = ["gpt-6-sol", "gpt-6-luna", "gpt-5.6-sol"];
const newSlugs = ["gpt-7-sol", "gpt-7-luna", "gpt-6-sol", "gpt-6-luna"];
const thisMacSlugs = ["gpt-6-sol", "gpt-6-luna", "gpt-5.6-sol", "gpt-5.6-luna", "gpt-5.5-sol"];
const start = 50_000_000;
const minutes = 60_000;

afterEach(() => {
  agentPicks.clear();
  modelCatalogStore.clear();
  vi.unstubAllGlobals();
});

const flush = async (): Promise<void> => {
  for (let i = 0; i < 4; i += 1) await new Promise((resolve) => setTimeout(resolve, 0));
};

/**
 * Main's list service and the page's bridge to it. The far machine ("mini") keeps a Codex list read 11 minutes ago;
 * This Mac ("this-mac") keeps its own, read a minute ago, from an older CLI. Each read on the far machine waits until
 * `land()`; This Mac's answers at once.
 */
function world() {
  const now = start;
  const runs: string[] = [];
  const held: ((run: Run) => void)[] = [];
  const asked: string[] = [];
  const listeners = new Set<(change: unknown) => void>();
  const stored = [
    { host: "mini", agent: "codex" as const, readAt: now - 11 * minutes, models: modelsOf(keptSlugs) },
    { host: "this-mac", agent: "codex" as const, readAt: now - 1 * minutes, models: modelsOf(thisMacSlugs) },
  ];
  const catalogs = new ModelCatalogs({
    machine: (hostId) => ({
      runner: {
        where: hostId,
        run: () => {
          runs.push(hostId);
          if (hostId === "this-mac") return Promise.resolve({ kind: "ran", code: 0, output: codexList(thisMacSlugs) });
          return new Promise<Run>((resolve) => held.push(resolve));
        },
      },
      startCommand: async () => null,
    }),
    store: { load: async () => stored, save: async () => undefined },
    now: () => now,
    thisMac: () => "this-mac",
    machineName: (hostId) => hostId,
    // As webContents.send: a copy, delivered in the order it was sent (before an answer still being made).
    changed: (hostId, view) => {
      for (const listener of Array.from(listeners)) listener(structuredClone({ hostId, view }));
    },
  });
  vi.stubGlobal("window", {
    addEventListener: () => undefined,
    removeEventListener: () => undefined,
    innerHeight: 900,
    herdrDesktop: {
      sendToPane: async () => undefined,
      modelPick: async () => undefined,
      modePick: async () => undefined,
      copyText: () => undefined,
      startCommands: async () => null,
      modelCatalog: async (hostId: string, agent: "codex") => {
        asked.push(`${hostId} ${agent}`);
        return structuredClone(await catalogs.view(hostId, agent));
      },
      refreshModelCatalog: async () => {
        throw new Error("not offered for Codex");
      },
      onModelCatalog: (listener: (change: unknown) => void) => {
        listeners.add(listener);
        return () => listeners.delete(listener);
      },
    },
  });
  return {
    runs,
    asked,
    /** The far machine's read under way ends with `slugs`. */
    land: (slugs: readonly string[]) => held.shift()!({ kind: "ran", code: 0, output: codexList(slugs) }),
    reading: () => held.length,
  };
}

function hostOf(id: string, name: string, kind: "ssh" | "local" = "ssh"): HostView {
  const topology = decodeSessionTopology({
    version: "0.9.5",
    protocol: 22,
    workspaces: [{ workspace_id: "w1", number: 1, label: "app", focused: true, pane_count: 1, tab_count: 1, active_tab_id: "w1:t1", agent_status: "idle" }],
    tabs: [{ tab_id: "w1:t1", workspace_id: "w1", number: 1, label: "1", focused: true, pane_count: 1, agent_status: "idle" }],
    panes: [{ pane_id: "w1:p1", terminal_id: "t-7", workspace_id: "w1", tab_id: "w1:t1", focused: false, cwd: "/Users/fixture/app", agent: "codex", agent_status: "idle", revision: 1 }],
    layouts: [],
    agents: [{ pane_id: "w1:p1", agent: "codex", agent_status: "idle", agent_session: { source: "herdr:codex", agent: "codex", kind: "id", value: "s-1" } }],
  });
  return { id, name, kind, address: "fixture", platform: null, state: "connected", error: null, fetchedAtMs: 0, topology, run: { connection: 3, arrivals: { "w1:p1": 2 } } } as unknown as HostView;
}

const mini = hostOf("mini", "Mac mini");
const thisMac = hostOf("this-mac", "This Mac", "local");

/** New agent on `hosts` (the first is the one it opens on), Codex chosen; `remembered`: a model picked there before. */
async function sheet(hosts: readonly HostView[], remembered: string | null = null) {
  const storage = new Map<string, string>();
  const prefs = { getItem: (key: string) => storage.get(key) ?? null, setItem: (key: string, value: string) => void storage.set(key, value) };
  storage.set(lastKindKey, "codex");
  if (remembered !== null) rememberStartChoice(prefs, hosts[0]!.id, "codex", { model: remembered, effort: null });
  const ui = new HookHost(NewAgentDialog as (props: object) => unknown, {
    places: newAgentPlaces(hosts),
    wanted: { hostId: hosts[0]!.id, workspaceId: "w1" },
    storage: prefs,
    start: () => new Promise(() => undefined),
    onStarted: () => undefined,
    onClose: () => undefined,
  });
  ui.render();
  await flush();
  ui.render();
  const all = (): Node[] => elements(ui.tree) as Node[];
  const field = () => all().find((e) => typeof e.props["className"] === "string" && (e.props["className"] as string).startsWith("inp na-model"))!;
  const picker = () => all().find((e) => e.type === ModelPicker)?.props as { models: { id: string }[]; view: { loading: boolean } | null; current: string | null; onPick(id: string | null): void } | undefined;
  return {
    ui,
    storage,
    picker,
    rows: () => picker()?.models.map((model) => model.id),
    chosen: () => String(field().props["aria-label"]).replace(/^Model: /, ""),
    openModel: async () => {
      (field().props["onClick"] as () => void)();
      ui.render();
      await flush();
      ui.render();
    },
    machine: async (hostId: string) => {
      const select = all().find((e) => e.type === "select" && e.props["aria-label"] === "Workspace")!;
      (select.props["onChange"] as (event: object) => void)({ target: { value: `${hostId}|w1` } });
      ui.render();
      await flush();
      ui.render();
    },
    settle: async () => {
      await flush();
      ui.render();
    },
  };
}

async function chip(host: HostView) {
  const pane = { paneID: "w1:p1", name: "Notes", workspaceLabel: "notes", kind: "codex", isAgent: true, status: "idle" } as unknown as SidebarRow;
  const ui = new HookHost(AgentChips as (props: object) => unknown, { host, row: pane });
  ui.render();
  const all = (): Node[] => elements(ui.tree) as Node[];
  const picker = () => all().find((e) => e.type === ModelPicker)?.props as { models: { id: string }[]; view: { loading: boolean } | null } | undefined;
  return {
    rows: () => picker()?.models.map((model) => model.id),
    loading: () => picker()?.view?.loading,
    open: async () => {
      const button = all().find((e) => e.props["className"] === "pick-b" && String(e.props["aria-label"]).startsWith("Model"))!;
      (button.props["onClick"] as () => void)();
      ui.render();
      await flush();
      ui.render();
    },
    settle: async () => {
      await flush();
      ui.render();
    },
  };
}

describe("New agent's Codex Model list while a read runs", () => {
  it("shows the kept list at once, then the newly read one in place when the read lands while it is open", async () => {
    const w = world();
    const s = await sheet([mini]);
    // Nothing asked before Model opens (no remembered choice).
    expect(w.asked).toEqual([]);
    await s.openModel();
    expect(s.rows()).toEqual(keptSlugs);
    expect(s.picker()!.view!.loading).toBe(true);
    // One request from the page, one read on the machine.
    expect(w.asked).toEqual(["mini codex"]);
    expect(w.runs).toEqual(["mini"]);
    w.land(newSlugs);
    await s.settle();
    expect(s.picker()).toBeDefined();
    expect(s.rows()).toEqual(newSlugs);
    expect(s.picker()!.view!.loading).toBe(false);
    expect(w.asked).toEqual(["mini codex"]);
    expect(w.runs).toEqual(["mini"]);
  });

  it("a model picked from the kept list stays chosen when the new list has it", async () => {
    const w = world();
    const s = await sheet([mini]);
    await s.openModel();
    s.picker()!.onPick("gpt-6-luna");
    s.ui.render();
    expect(s.chosen()).toBe("gpt-6-luna");
    w.land(newSlugs);
    await s.settle();
    expect(s.chosen()).toBe("gpt-6-luna");
  });

  it("a model picked from the kept list that the new list drops goes back to the agent's default", async () => {
    const w = world();
    const s = await sheet([mini]);
    await s.openModel();
    s.picker()!.onPick("gpt-5.6-sol");
    s.ui.render();
    expect(s.chosen()).toBe("gpt-5.6-sol");
    w.land(newSlugs);
    await s.settle();
    expect(s.chosen()).toBe("Agent's default");
  });

  it("a model remembered from an earlier start asks once as the sheet opens; dropped by the new list, the field says the agent's default", async () => {
    const w = world();
    const s = await sheet([mini], "gpt-5.6-sol");
    expect(w.asked).toEqual(["mini codex"]);
    expect(s.chosen()).toBe("gpt-5.6-sol");
    await s.openModel();
    expect(s.rows()).toEqual(keptSlugs);
    expect(s.picker()!.current).toBe("gpt-5.6-sol");
    // Opening Model asks again: main answers from what it holds (the read under way is the one read).
    expect(w.asked).toEqual(["mini codex", "mini codex"]);
    expect(w.runs).toEqual(["mini"]);
    w.land(newSlugs);
    await s.settle();
    expect(s.rows()).toEqual(newSlugs);
    expect(s.picker()!.current).toBeNull();
    expect(s.chosen()).toBe("Agent's default");
    expect(w.runs).toEqual(["mini"]);
  });

  it("on another machine than the one it opened on: that machine's own list, never This Mac's", async () => {
    const w = world();
    const s = await sheet([thisMac, mini]);
    await s.openModel();
    expect(s.rows()).toEqual(thisMacSlugs);
    await s.machine("mini");
    await s.openModel();
    expect(s.rows()).toEqual(keptSlugs);
    w.land(newSlugs);
    await s.settle();
    expect(s.rows()).toEqual(newSlugs);
    expect(w.asked).toEqual(["this-mac codex", "mini codex"]);
  });
});

describe("the Model chip's picker on a Codex pane, the same list", () => {
  it("shows the kept list at once, then the newly read one in place", async () => {
    const w = world();
    const c = await chip(mini);
    await c.open();
    expect(c.rows()).toEqual(keptSlugs);
    expect(c.loading()).toBe(true);
    expect(w.asked).toEqual(["mini codex"]);
    w.land(newSlugs);
    await c.settle();
    expect(c.rows()).toEqual(newSlugs);
    expect(w.runs).toEqual(["mini"]);
  });
});
