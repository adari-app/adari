// Refresh in the model picker (src/renderer/components/ModelPicker.tsx), with the fake hooks: shown for Antigravity
// CLI only (its list is kept 7 days and a failed read is not tried again on its own); pressing it asks main to read the
// list now (model-catalog-store.ts refresh, the bridge's refreshModelCatalog) and keeps the picker open with its search
// and its highlight; while a read runs it says so and a press does nothing. The Model chip and New agent both offer it.

import { readFileSync } from "node:fs";
import path from "node:path";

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
const { catalogAgents, parseCatalog } = await import("../src/shared/model-catalog");
const { readAgyStatusRow } = await import("../src/shared/agy-input");
const { lastKindKey, newAgentPlaces } = await import("../src/shared/new-agent");

type Node = { type: unknown; props: Record<string, unknown> };

const listText = readFileSync(path.join(__dirname, "..", "fixtures", "agy", "models-1.5.14.txt"), "utf8");
const listed = (() => {
  const parsed = parseCatalog("agy", listText);
  if (!parsed.ok) throw new Error(parsed.reason);
  return parsed.models;
})();

afterEach(() => {
  agentPicks.clear();
  modelCatalogStore.clear();
  vi.unstubAllGlobals();
});

const flush = async (): Promise<void> => {
  for (let i = 0; i < 8; i += 1) await Promise.resolve();
};

function picker(agent: string, extra: Record<string, unknown> = {}) {
  vi.stubGlobal("window", { addEventListener: () => undefined, removeEventListener: () => undefined });
  let refreshes = 0;
  let closed = 0;
  const picked: (string | null)[] = [];
  const props = {
    agent,
    view: { agent, models: listed, readAt: 1, error: null, loading: false, none: null },
    models: listed,
    current: null,
    defaultRow: { ticked: true, note: null },
    favourites: new Set<string>(),
    onToggleFavourite: () => undefined,
    onPick: (id: string | null) => picked.push(id),
    onClose: () => (closed += 1),
    onRefresh: () => (refreshes += 1),
    ...extra,
  };
  const ui = new HookHost(ModelPicker as (props: object) => unknown, props);
  ui.render();
  const all = (): Node[] => elements(ui.tree) as Node[];
  const button = () => all().find((e) => e.props["className"] === "mp-refresh");
  const input = () => all().find((e) => e.type === "input")!;
  const highlighted = () => all().find((e) => e.props["role"] === "option" && String(e.props["className"]).includes(" hl"))?.props["title"];
  const event = (key = "") => {
    const calls: string[] = [];
    return { calls, key, preventDefault: () => calls.push("prevent"), stopPropagation: () => calls.push("stop") };
  };
  return {
    ui,
    props,
    button,
    input,
    highlighted,
    event,
    refreshes: () => refreshes,
    closed: () => closed,
    picked,
    type: (text: string) => {
      (input().props["onChange"] as (event: object) => void)({ target: { value: text } });
      ui.render();
    },
    key: (name: string) => {
      const root = all().find((e) => e.props["role"] === "dialog")!;
      (root.props["onKeyDown"] as (event: object) => void)({ key: name, preventDefault: () => undefined, stopPropagation: () => undefined });
      ui.render();
    },
  };
}

describe("the picker's Refresh", () => {
  it("shows for Antigravity CLI only, labelled Refresh, read out as reading its models again", () => {
    const p = picker("agy");
    expect(p.button()?.props["children"]).toBe("Refresh");
    expect(p.button()?.props["aria-label"]).toBe("Read Antigravity CLI's models again");
    expect(p.button()?.props["type"]).toBe("button");
    expect(p.button()?.props["aria-disabled"]).toBe(false);
    for (const agent of catalogAgents.filter((one) => one !== "agy")) expect(picker(agent).button()).toBeUndefined();
    // No Refresh asked for: none shown.
    expect(picker("agy", { onRefresh: undefined }).button()).toBeUndefined();
  });

  it("a press asks once and keeps the picker open with its search text and highlight", () => {
    const p = picker("agy");
    p.type("argon");
    p.key("ArrowDown");
    const before = p.highlighted();
    expect(before).toBeDefined();
    // The click does not take the focus from the search (mouse down's default is kept from it).
    const down = p.event();
    (p.button()!.props["onMouseDown"] as (event: object) => void)(down);
    expect(down.calls).toEqual(["prevent"]);
    (p.button()!.props["onClick"] as () => void)();
    p.ui.render();
    expect(p.refreshes()).toBe(1);
    expect(p.closed()).toBe(0);
    expect(p.picked).toEqual([]);
    expect(p.input().props["value"]).toBe("argon");
    expect(p.highlighted()).toBe(before);
    // A new list from the read keeps the search and the highlight (only a new search moves it).
    p.ui.render({ ...p.props, view: { ...p.props.view, readAt: 2 }, models: [...listed] });
    expect(p.input().props["value"]).toBe("argon");
    expect(p.highlighted()).toBe(before);
  });

  it("Enter and Space press it from the keyboard without reaching the list's keys; Escape still closes", () => {
    const p = picker("agy");
    for (const key of ["Enter", " "]) {
      const event = p.event(key);
      (p.button()!.props["onKeyDown"] as (event: object) => void)(event);
      expect(event.calls).toEqual(["stop"]);
    }
    const escape = p.event("Escape");
    (p.button()!.props["onKeyDown"] as (event: object) => void)(escape);
    expect(escape.calls).toEqual([]);
  });

  it("while a read runs it says so and a press does nothing", () => {
    const p = picker("agy", { view: { agent: "agy", models: listed, readAt: 1, error: null, loading: true, none: null } });
    expect(p.button()?.props["children"]).toBe("Refreshing\u{2026}");
    expect(p.button()?.props["aria-disabled"]).toBe(true);
    expect(p.button()?.props["aria-busy"]).toBe(true);
    (p.button()!.props["onClick"] as () => void)();
    expect(p.refreshes()).toBe(0);
    expect(p.closed()).toBe(0);
  });
});

describe("the Model chip and New agent offer it, through main's one call", () => {
  function bridge(asked: string[]) {
    vi.stubGlobal("window", {
      addEventListener: () => undefined,
      removeEventListener: () => undefined,
      herdrDesktop: {
        sendToPane: async () => undefined,
        modelPick: async () => undefined,
        modePick: async () => undefined,
        copyText: () => undefined,
        startCommands: async () => null,
        modelCatalog: async (_host: string, agent: string) => ({ agent, models: agent === "agy" ? listed : [], readAt: 1, error: null, loading: false, none: null }),
        refreshModelCatalog: async (host: string, agent: string) => {
          asked.push(`${host} ${agent}`);
          return { agent, models: listed, readAt: 1, error: null, loading: true, none: null };
        },
        onModelCatalog: () => () => undefined,
      },
    });
  }

  it("an Antigravity pane's Model chip: its picker's Refresh asks main for that machine's Antigravity CLI list", async () => {
    const asked: string[] = [];
    bridge(asked);
    const binding = { terminalID: "t-7", isAgent: true, kind: "agy", session: null, run: { connection: 3, arrival: 2 } };
    const row = readAgyStatusRow(readFileSync(path.join(__dirname, "fixtures", "agy-input", "idle-start.txt"), "utf8"));
    agentPicks.receiveMode("mac-mini/w1:p1", { scope: { terminalID: "t-7", session: null }, run: binding.run, agent: "agy", mode: row?.mode ?? null, agyRow: row });
    const topology = decodeSessionTopology({
      version: "0.9.5",
      protocol: 22,
      workspaces: [],
      tabs: [],
      panes: [{ pane_id: "w1:p1", terminal_id: "t-7", workspace_id: "w1", tab_id: "w1:t1", focused: false, agent: "agy", agent_status: "idle", revision: 1 }],
      layouts: [],
      agents: [{ pane_id: "w1:p1", agent: "agy", agent_status: "idle" }],
    });
    const host = { id: "mac-mini", name: "Mac mini", state: "connected", topology, run: { connection: 3, arrivals: { "w1:p1": 2 } } } as unknown as HostView;
    const sidebarRow = { paneID: "w1:p1", name: "Notes", workspaceLabel: "notes", kind: "agy", isAgent: true, status: "idle" } as unknown as SidebarRow;
    const ui = new HookHost(AgentChips as (props: object) => unknown, { host, row: sidebarRow });
    ui.render();
    await flush();
    ui.render();
    const all = (): Node[] => elements(ui.tree) as Node[];
    const chip = all().find((e) => e.props["className"] === "pick-b" && String(e.props["aria-label"]).startsWith("Model"))!;
    (chip.props["onClick"] as () => void)();
    ui.render();
    await flush();
    ui.render();
    const props = all().find((e) => e.type === ModelPicker)!.props;
    (props["onRefresh"] as () => void)();
    await flush();
    expect(asked).toEqual(["mac-mini agy"]);
    // The answer (a read under way) is what the picker shows next.
    expect(modelCatalogStore.view("mac-mini", "agy")?.loading).toBe(true);
  });

  it("New agent's Model list: its Refresh asks main for that machine's Antigravity CLI list", async () => {
    const asked: string[] = [];
    bridge(asked);
    const storage = new Map<string, string>();
    storage.set(lastKindKey, "agy");
    const topology = decodeSessionTopology({
      version: "0.9.5",
      protocol: 22,
      workspaces: [{ workspace_id: "w1", number: 1, label: "app", focused: true, pane_count: 1, tab_count: 1, active_tab_id: "w1:t1", agent_status: "idle" }],
      tabs: [{ tab_id: "w1:t1", workspace_id: "w1", number: 1, label: "1", focused: true, pane_count: 1, agent_status: "idle" }],
      panes: [{ pane_id: "w1:p1", terminal_id: "t1", workspace_id: "w1", tab_id: "w1:t1", focused: false, cwd: "/Users/fixture/app", agent_status: "unknown", revision: 1 }],
      layouts: [],
      agents: [],
    });
    const mini = { id: "mini", name: "Mac mini", kind: "ssh", address: "fixture", platform: null, state: "connected", error: null, fetchedAtMs: 0, topology } as unknown as HostView;
    const ui = new HookHost(NewAgentDialog as (props: object) => unknown, {
      places: newAgentPlaces([mini]),
      wanted: { hostId: "mini", workspaceId: "w1" },
      storage: { getItem: (key: string) => storage.get(key) ?? null, setItem: (key: string, value: string) => void storage.set(key, value) },
      start: () => new Promise(() => undefined),
      onStarted: () => undefined,
      onClose: () => undefined,
    });
    for (let i = 0; i < 3; i += 1) {
      ui.render();
      await new Promise((resolve) => setTimeout(resolve, 0));
    }
    ui.render();
    const field = elements(ui.tree).find((e) => typeof e.props["className"] === "string" && (e.props["className"] as string).startsWith("inp na-model"))!;
    (field.props["onClick"] as () => void)();
    ui.render();
    const props = (elements(ui.tree) as Node[]).find((e) => e.type === ModelPicker)!.props;
    expect(props["agent"]).toBe("agy");
    (props["onRefresh"] as () => void)();
    await flush();
    expect(asked).toEqual(["mini agy"]);
  });
});
