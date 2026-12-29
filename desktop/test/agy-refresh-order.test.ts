// The page's model lists (src/renderer/components/model-catalog-store.ts) follow main's newest word for a machine and
// agent: an answer to a call gives way to a change main sent after the call was made. A read that ends at once (the
// machine is not connected) sends its end before the call's answer, which still says it reads; the picker's Refresh
// must not stay "Refreshing…" then. Main's real handlers (ipc.ts) and model lists (model-catalogs.ts) with a fake
// machine and a cache file in the test scratch folder, the page's store over a fake bridge; never the real CLI.

import { mkdtempSync, mkdirSync, readFileSync, writeFileSync } from "node:fs";
import path from "node:path";

import { afterEach, describe, expect, it, vi } from "vitest";

import type { ModelCatalogChange } from "../src/shared/ipc-contract";
import { HookHost, elements } from "./support/fake-hooks";
import { scratch as scratchRoot } from "./support/this-mac-fake";

vi.mock("react", async (importOriginal) => {
  const actual = await importOriginal<typeof import("react")>();
  const { fakeReact } = await import("./support/fake-hooks");
  return { ...actual, ...fakeReact, default: { ...actual, ...fakeReact } };
});

const registered = vi.hoisted(() => ({ handles: new Map<string, (...args: unknown[]) => unknown>() }));
vi.mock("electron", () => ({
  ipcMain: {
    handle: (channel: string, listener: (...args: unknown[]) => unknown) => registered.handles.set(channel, listener),
    on: () => undefined,
  },
}));

const { registerIpc } = await import("../src/main/ipc");
const { APP_ORIGIN } = await import("../src/main/protocol");
const { IPC } = await import("../src/shared/ipc-contract");
const { catalogCacheText, FileCatalogStore, ModelCatalogs } = await import("../src/main/model-catalogs");
const { agyBuiltIn, agyKeptFailureLine, parseCatalog } = await import("../src/shared/model-catalog");
const { ModelCatalogStore } = await import("../src/renderer/components/model-catalog-store");
const { ModelPicker } = await import("../src/renderer/components/ModelPicker");

type ListRun = import("../src/main/model-catalogs").ListRun;
type CatalogView = import("../src/shared/model-catalog").CatalogView;
type Node = { type: unknown; props: Record<string, unknown> };

const listOutput = readFileSync(path.join(__dirname, "..", "fixtures", "agy", "models-1.5.14.txt"), "utf8");
const listed = (() => {
  const parsed = parseCatalog("agy", listOutput);
  if (!parsed.ok) throw new Error(parsed.reason);
  return parsed.models;
})();

const scratch = mkdtempSync(path.join(scratchRoot, "agy-refresh-order-"));
const T = 1_700_000_000_000;
let worlds = 0;

afterEach(() => {
  vi.unstubAllGlobals();
});

const settle = async (): Promise<void> => {
  for (let i = 0; i < 4; i += 1) {
    await new Promise((resolve) => setTimeout(resolve, 0));
    for (let j = 0; j < 8; j += 1) await Promise.resolve();
  }
};

/**
 * Main with one machine ("mini"), the page's store over a bridge to main's real handlers. `changesFirst`: main's changes
 * for a call reach the page before the call's answer (a read that ends at once); else the answer comes as soon as the
 * handler gives it and each change when `deliver` is called (the usual order: a read still running).
 */
function rig(options: { failed: boolean; changesFirst: boolean }) {
  const dir = path.join(scratch, `world-${(worlds += 1)}`);
  mkdirSync(dir, { recursive: true });
  const file = path.join(dir, "model-catalogs.json");
  if (options.failed) writeFileSync(file, catalogCacheText([], [{ host: "mini", agent: "agy", at: T - 60_000, kind: "error" }]), { mode: 0o600 });
  let answerHeld: (() => void) | null = null;
  const machine = {
    connected: false,
    held: false,
    runs: 0,
    runner: {
      where: "Mac mini",
      run: (): Promise<ListRun> => {
        machine.runs += 1;
        const answer: ListRun = { kind: "ran", code: 0, output: listOutput };
        if (!machine.held) return Promise.resolve(answer);
        return new Promise<ListRun>((resolve) => (answerHeld = () => resolve(answer)));
      },
    },
  };
  const queued: ModelCatalogChange[] = [];
  const catalogs = new ModelCatalogs({
    machine: () => (machine.connected ? { runner: machine.runner, startCommand: async () => null } : null),
    store: new FileCatalogStore(file),
    now: () => T,
    changed: (hostId: string, view: CatalogView) => void queued.push({ hostId, view }),
    // Longer than a held read ever takes here, on a busy machine too: no test of this file is about a read that times out.
    deadlineMs: 10_000,
  });
  registered.handles.clear();
  registerIpc({ hosts: { backend: () => null, list: () => [], refresh: async () => undefined }, modelCatalogs: catalogs } as never);
  const event = { senderFrame: { url: APP_ORIGIN }, sender: { id: 1 } };
  let listener: ((change: ModelCatalogChange) => void) | null = null;
  const deliver = (): void => {
    for (const change of queued.splice(0)) listener?.(change);
  };
  const pending: Promise<unknown>[] = [];
  const invoke = (channel: string, hostId: string, agent: string): Promise<CatalogView> => {
    const call = (async () => {
      const answer = (await registered.handles.get(channel)!(event, hostId, agent)) as CatalogView;
      if (options.changesFirst) {
        // The read that ends at once has ended: its end goes to the page before the answer.
        await catalogs.afterReading(hostId, agent as never);
        await settle();
        deliver();
      }
      return answer;
    })();
    pending.push(call.catch(() => undefined));
    return call;
  };
  /** Every call answered and taken in by the page. */
  const answered = async (): Promise<void> => {
    await Promise.all(pending.splice(0));
    await settle();
  };
  const store = new ModelCatalogStore(() => ({
    modelCatalog: (hostId: string, agent: string) => invoke(IPC.modelCatalog, hostId, agent),
    refreshModelCatalog: (hostId: string, agent: string) => invoke(IPC.modelCatalogRefresh, hostId, agent),
    onModelCatalog: (next: (change: ModelCatalogChange) => void) => {
      listener = next;
      return () => (listener = null);
    },
  }) as never);
  /** Lets the held read answer; back once main has ended it (its list kept in the cache file, its change sent). */
  const release = async (): Promise<void> => {
    answerHeld?.();
    await catalogs.afterReading("mini", "agy");
    await settle();
  };
  return { machine, store, deliver, answered, release };
}

/** The picker as the page draws it from the store's view, and its Refresh button. */
function refreshButton(view: CatalogView | null): Node | undefined {
  vi.stubGlobal("window", { addEventListener: () => undefined, removeEventListener: () => undefined });
  const ui = new HookHost(ModelPicker as (props: object) => unknown, {
    agent: "agy",
    view,
    models: view?.models ?? [],
    current: null,
    defaultRow: { ticked: true, note: null },
    favourites: new Set<string>(),
    onToggleFavourite: () => undefined,
    onPick: () => undefined,
    onClose: () => undefined,
    onRefresh: () => undefined,
  });
  ui.render();
  return (elements(ui.tree) as Node[]).find((e) => e.props["className"] === "mp-refresh");
}

describe("the page follows main's newest word for a list", () => {
  it("Refresh on a machine not connected, its failure remembered: the read's end wins over the answer; the picker's Refresh can be pressed, and reads once connected", async () => {
    const r = rig({ failed: true, changesFirst: true });
    r.store.load("mini", "agy");
    await r.answered();
    expect(r.store.view("mini", "agy")).toMatchObject({ models: agyBuiltIn, error: agyKeptFailureLine, loading: false });

    r.store.refresh("mini", "agy");
    await r.answered();
    expect(r.machine.runs).toBe(0);
    expect(r.store.view("mini", "agy")?.loading).toBe(false);
    const button = refreshButton(r.store.view("mini", "agy"));
    expect(button?.props["children"]).toBe("Refresh");
    expect(button?.props["aria-disabled"]).toBe(false);

    // The machine is back: a second press reads once.
    r.machine.connected = true;
    r.store.refresh("mini", "agy");
    await r.answered();
    r.deliver();
    await settle();
    expect(r.machine.runs).toBe(1);
    expect(r.store.view("mini", "agy")).toMatchObject({ models: listed, error: null, loading: false });
  });

  it("the picker's ordinary ask on a machine not connected: the read's end wins over the answer", async () => {
    const r = rig({ failed: false, changesFirst: true });
    r.store.load("mini", "agy");
    await r.answered();
    expect(r.machine.runs).toBe(0);
    expect(r.store.view("mini", "agy")?.loading).toBe(false);
    expect(refreshButton(r.store.view("mini", "agy"))?.props["aria-disabled"]).toBe(false);
  });

  it("a read that ends after the answer (the usual order) shows reading until its end arrives", async () => {
    const r = rig({ failed: true, changesFirst: false });
    r.machine.connected = true;
    r.machine.held = true;
    r.store.load("mini", "agy");
    await r.answered();
    expect(r.store.view("mini", "agy")?.loading).toBe(false);

    r.store.refresh("mini", "agy");
    await r.answered();
    expect(r.machine.runs).toBe(1);
    expect(r.store.view("mini", "agy")?.loading).toBe(true);
    const reading = refreshButton(r.store.view("mini", "agy"));
    expect(reading?.props["children"]).toBe("Refreshing\u{2026}");
    expect(reading?.props["aria-disabled"]).toBe(true);

    await r.release();
    expect(r.store.view("mini", "agy")?.loading).toBe(true);
    r.deliver();
    expect(r.store.view("mini", "agy")).toMatchObject({ models: listed, error: null, loading: false });
    expect(r.machine.runs).toBe(1);
  });
});
