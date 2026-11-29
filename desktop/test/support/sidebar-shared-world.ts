// A Herdr machine with its `~/.adari/sidebar.json` in memory, a relay that signals the file's replacement and
// its going, and a Mac app put together as main.ts and App.tsx put it: the host registry, the main process's
// SidebarSharedService and the window's SharedSidebarSync, its fold state saved as the window saves it. The
// window hears main's lists a turn later (as IPC), and takes an adoption a turn later (as React's state).

import type { TranscriptWatchSink } from "../../src/shared/chat/feed";
import type { HostView } from "../../src/shared/ipc-contract";
import { emptyFoldState, fold, type SidebarFoldState } from "../../src/shared/sidebar-model";
import { adoptArrangement, arrangementOf, type SharedArrangement, type SharedWriteIntent } from "../../src/shared/sidebar-shared";
import { machineWorkspaceOrder, stepWorkspace } from "../../src/shared/desktop-sidebar";
import { decodeSessionTopology, type SessionTopology } from "../../src/main/herdr/wire";
import { HostRegistry } from "../../src/main/hosts";
import { SidebarSharedService } from "../../src/main/sidebar-shared";
import { MemoryStartCommandsFiles } from "../../src/main/start-commands-memory";
import type { StartCommandsFileAccess, StartFileInfo } from "../../src/main/start-commands-write";
import { SharedSidebarSync, sharedMarksKey } from "../../src/renderer/sidebar-shared-sync";

export const home = "/Users/demo";
export const sidebarPath = `${home}/.adari/sidebar.json`;
export const foldKey = "adari.sidebar.fold";

/** Herdr's workspaces on the machine, in its own order. */
export function topology(workspaces: readonly string[]): SessionTopology {
  return decodeSessionTopology({
    version: "0.9.5",
    protocol: 22,
    workspaces: workspaces.map((id, index) => ({ workspace_id: id, number: index + 1, label: id, focused: index === 0, pane_count: 1, tab_count: 1, active_tab_id: `${id}:t1`, agent_status: "idle" })),
    tabs: workspaces.map((id) => ({ tab_id: `${id}:t1`, workspace_id: id, number: 1, label: "main", focused: true, pane_count: 1, agent_status: "idle" })),
    panes: workspaces.map((id) => ({ pane_id: `${id}:p1`, terminal_id: `term-${id}`, workspace_id: id, tab_id: `${id}:t1`, focused: false, cwd: "/fixture", agent: "codex", agent_status: "idle", revision: 1 })),
    layouts: [],
    agents: [],
  });
}

/** Turns of the event loop: the relay's signals, main's queue, the window's IPC and its state. */
export async function settle(turns = 40): Promise<void> {
  for (let turn = 0; turn < turns; turn += 1) await new Promise<void>((done) => setImmediate(done));
}

/** The machine: its files (every request recorded), the relay's watches, and the file's writes counted. */
export class SharedMachine extends MemoryStartCommandsFiles {
  readonly watches = new Set<{ readonly path: string; readonly sink: TranscriptWatchSink }>();
  /** Renames over the sidebar file (a write that went). */
  sidebarWrites = 0;
  /**
   * Its calls give each file's inode (This Mac's do); false: none, and the time in whole seconds (as SFTP), so a look
   * cannot tell a same-size rename within the same second.
   */
  inodes = true;
  /** The machine's clock (ms): a file made now has this time. */
  clock = 1_763_950_000_000;
  /** Each file's time, by its inode (a rename keeps it). */
  private readonly times = new Map<number, number>();
  /** With the handle given, the relay has the file only once this is done (it sends no word when it has). */
  registerGate: Promise<void> | null = null;
  /** The relay refuses every watch after the handle was given (the watch ends). */
  refusing = false;
  /** The watches asked for. */
  watchAsks = 0;
  constructor() {
    super(home);
  }

  override async lstat(path: string): Promise<StartFileInfo | null> {
    const info = await super.lstat(path);
    return info === null ? null : this.given(info);
  }

  override async stat(path: string): Promise<StartFileInfo> {
    return this.given(await super.stat(path));
  }

  private given(info: StartFileInfo): StartFileInfo {
    if (this.inodes) return info;
    const time = info.ino === undefined ? undefined : this.times.get(info.ino);
    return { kind: info.kind, mode: info.mode, size: info.size, ...(time === undefined ? {} : { modifiedMs: Math.floor(time / 1_000) * 1_000 }) };
  }

  private made(path: string): void {
    const ino = this.nodes.get(path)?.ino;
    if (ino !== undefined) this.times.set(ino, this.clock);
  }

  /** A file, and its folder when it is not there (a file is always in one). */
  override addFile(path: string, text: string | Uint8Array, mode = 0o600): void {
    const folder = path.slice(0, path.lastIndexOf("/"));
    if (!this.nodes.has(folder)) this.addFolder(folder);
    super.addFile(path, text, mode);
    this.made(path);
  }

  override async writeNew(path: string, data: Uint8Array, mode: number): Promise<void> {
    await super.writeNew(path, data, mode);
    this.made(path);
  }

  override async replace(from: string, to: string): Promise<void> {
    await super.replace(from, to);
    if (to === sidebarPath) {
      this.sidebarWrites += 1;
      this.signal("reset");
    }
  }

  /** Another writer's file (a person, or an app not in the test), as the relay sees it. */
  put(text: string | Uint8Array): void {
    this.addFile(sidebarPath, text);
    this.signal("reset");
  }

  /** The file as JSON, or null when it is not there. */
  json(): unknown {
    const text = this.text(sidebarPath);
    return text === null ? null : JSON.parse(text);
  }

  /** The relay's signal to every watch of the file (a gone one ends the watch). */
  signal(kind: "reset" | "gone"): void {
    for (const watch of this.watches) {
      if (watch.path !== sidebarPath) continue;
      if (kind === "gone") this.watches.delete(watch);
      setImmediate(() => watch.sink[kind]());
    }
  }

  /** The file's writes by any app: renames over it, and temporary files made beside it. */
  writeRequests(): string[] {
    return this.requests.filter((request) => request.startsWith("writeNew") || request.startsWith("replace") || request.startsWith("mkdir"));
  }
}

export interface EntryOptions {
  readonly id: string;
  /** The machine's account as the entry names it (two entries of one machine share it). */
  readonly address?: string;
  readonly session?: string;
  /** The connection has a relay (a watch); without one the snapshot poll looks (This Mac). */
  readonly relay?: boolean;
  /** The machine runs the newer Herdr core only. */
  readonly core?: boolean;
  readonly workspaces?: readonly string[];
  /** No files calls at all (a demo machine). */
  readonly noFiles?: boolean;
}

interface EntryLink {
  readonly options: EntryOptions;
  readonly machine: SharedMachine;
  connected: boolean;
  epoch: number;
  workspaces: readonly string[];
  readonly mine: Set<{ readonly path: string; readonly sink: TranscriptWatchSink }>;
}

/** A Mac app: main's registry and service, the window's sync and fold state, and its localStorage. */
export class MacApp {
  readonly registry: HostRegistry;
  readonly service: SidebarSharedService;
  sync: SharedSidebarSync;
  state: SidebarFoldState;
  readonly storage: Map<string, string>;
  readonly links = new Map<string, EntryLink>();
  readonly logs: string[] = [];
  /** The window's 300 ms gathers waiting (run by gather()). */
  private timers = new Map<number, () => void>();
  private timerIds = 0;
  /** The window is open (main keeps reading while it is not). */
  private windowOpen = true;
  now = 1_763_950_000_000;
  /** This app's files calls out at once on its machine, at most (one turn per machine inside one app). */
  open = 0;
  mostOpen = 0;
  /** The window's writes asked of main. */
  readonly asked: { hostId: string; place: string; arrangement: SharedArrangement; intent: SharedWriteIntent }[] = [];

  constructor(storage: Map<string, string> = new Map()) {
    this.storage = storage;
    const saved = storage.get(foldKey);
    this.state = saved === undefined ? emptyFoldState : fold.decode(JSON.parse(saved));
    this.registry = new HostRegistry(
      (hosts) => {
        // The window hears it a turn later (IPC); main's service now (main.ts's order).
        setImmediate(() => {
          if (this.windowOpen) this.sync.receive(hosts);
        });
        this.service.hostsChanged(hosts);
      },
      () => this.now,
      (text) => text,
      { snapshot: (hostId) => this.service.snapshot(hostId) },
    );
    this.service = new SidebarSharedService(this.registry, {
      placeOf: (hostId) => {
        const link = this.links.get(hostId);
        if (link === undefined || link.options.noFiles === true) return null;
        return { address: link.options.address ?? "me@box:22", session: link.options.session ?? "default" };
      },
      log: (line) => this.logs.push(line),
      pollGapMs: 0,
      random: () => "0123456789abcdef",
    });
    this.sync = this.newSync();
  }

  private newSync(): SharedSidebarSync {
    return new SharedSidebarSync(this.state, {
      adopt: (hostId, arrangement) => {
        // React's state: the next render, then the effect.
        queueMicrotask(() => this.setState(adoptArrangement(this.state, hostId, arrangement)));
      },
      write: (hostId, place, arrangement, intent) => {
        this.asked.push({ hostId, place, arrangement, intent });
        // Through IPC: a turn each way.
        return new Promise((done) => setImmediate(() => void this.service.write(hostId, place, arrangement, intent).then((reply) => setImmediate(() => done(reply)))));
      },
      loadMarks: () => JSON.parse(this.storage.get(sharedMarksKey) ?? "null") as unknown,
      saveMarks: (marks) => this.storage.set(sharedMarksKey, JSON.stringify(marks)),
      setTimer: (run) => {
        this.timerIds += 1;
        this.timers.set(this.timerIds, run);
        return this.timerIds;
      },
      clearTimer: (timer) => this.timers.delete(timer as number),
    });
  }

  /** A machine entry (added to the registry as main adds a saved one), not connected yet. */
  add(machine: SharedMachine, options: EntryOptions): void {
    const link: EntryLink = { options, machine, connected: false, epoch: 1, workspaces: options.workspaces ?? ["w1", "w2", "w3", "w4"], mine: new Set() };
    this.links.set(options.id, link);
    const backend = {
      kind: options.core === true ? ("herdr-core" as const) : ("herdr-tui" as const),
      snapshot: () => (link.connected ? Promise.resolve(topology(link.workspaces)) : Promise.reject(new Error("The machine did not answer."))),
      connectionEpoch: () => (link.connected ? link.epoch : null),
      close: () => undefined,
      coreOnly: () => options.core === true,
      ...(options.noFiles === true
        ? {}
        : {
            withAdariFiles: async <T>(_what: string, work: (files: StartCommandsFileAccess) => Promise<T>): Promise<T> => {
              if (!link.connected) throw new Error("The machine did not answer.");
              this.open += 1;
              this.mostOpen = Math.max(this.mostOpen, this.open);
              try {
                await new Promise<void>((done) => setImmediate(done));
                return await work(machine);
              } finally {
                this.open -= 1;
              }
            },
            watchFile: async (path: string, _offset: number, sink: TranscriptWatchSink) => {
              machine.watchAsks += 1;
              if (options.relay !== true || !link.connected) return null;
              const watch = { path, sink };
              let closed = false;
              // The relay opens the file after the handle is given (no word back); a refusal ends the watch.
              const register = () => {
                if (closed || !link.connected) return;
                if (machine.refusing) {
                  setImmediate(() => sink.ended());
                  return;
                }
                machine.watches.add(watch);
                link.mine.add(watch);
              };
              if (machine.registerGate === null) register();
              else void machine.registerGate.then(register);
              return {
                close: () => {
                  closed = true;
                  machine.watches.delete(watch);
                  link.mine.delete(watch);
                },
              };
            },
          }),
    };
    this.registry.add({ id: options.id, name: options.id, kind: "ssh", address: options.address ?? "me@box:22", platform: null }, backend as never);
  }

  /** The machine answers (again): a snapshot, the service's read after it, the window's step. */
  async connect(hostId: string): Promise<void> {
    const link = this.links.get(hostId)!;
    // The look made when it was added (unanswered) ends first.
    await settle(5);
    link.connected = true;
    await this.registry.refresh(hostId);
    await settle();
  }

  /** The connection drops: the relay's watches end, the next snapshot fails. */
  async disconnect(hostId: string): Promise<void> {
    const link = this.links.get(hostId)!;
    link.connected = false;
    link.epoch += 1;
    for (const watch of link.mine) {
      link.machine.watches.delete(watch);
      link.mine.delete(watch);
      watch.sink.ended();
    }
    await this.registry.refresh(hostId);
    await settle();
  }

  /** The registry's poll: one snapshot of the machine (and the service's look at the file where it has no watch). */
  async poll(hostId: string): Promise<void> {
    await this.registry.refresh(hostId);
    await settle();
  }

  host(hostId: string): HostView {
    return this.registry.list().find((view) => view.id === hostId)!;
  }

  /** The machine's workspaces as this app's sidebar lists them. */
  order(hostId: string): string[] {
    return machineWorkspaceOrder(this.host(hostId), this.state);
  }

  folded(hostId: string): readonly string[] {
    return [...(this.state.foldedWorkspaces[hostId] ?? [])].sort();
  }

  arrangement(hostId: string): SharedArrangement {
    return arrangementOf(this.state, hostId);
  }

  /** The window's fold state changes (its own action, or an adoption), saved and told to the sync (App's effect). */
  setState(next: SidebarFoldState): void {
    if (next === this.state) return;
    this.state = next;
    this.storage.set(foldKey, JSON.stringify(next));
    this.sync.changed(next);
  }

  /** Move up (-1) or Move down (1) from a workspace header's menu. */
  move(hostId: string, workspaceId: string, step: -1 | 1): void {
    this.now += 1_000;
    this.setState(stepWorkspace(this.state, this.host(hostId), workspaceId, step, this.now));
  }

  toggle(hostId: string, workspaceId: string): void {
    this.setState(fold.toggleWorkspace(this.state, workspaceId, hostId));
  }

  /** The 300 ms gathers run out; the writes go. */
  async gather(): Promise<void> {
    for (let round = 0; round < 5 && this.timers.size > 0; round += 1) {
      const due = [...this.timers.values()];
      this.timers.clear();
      for (const run of due) run();
      await settle();
    }
  }

  pendingGathers(): number {
    return this.timers.size;
  }

  /** The window closes and opens again (main keeps running): a new sync from what the window kept. */
  reopenWindow(): void {
    this.sync.close();
    this.windowOpen = true;
    this.sync = this.newSync();
    this.sync.receive(this.registry.list());
  }

  close(): void {
    this.sync.close();
    this.service.close();
    this.registry.close();
  }
}
