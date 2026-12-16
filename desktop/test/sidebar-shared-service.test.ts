// The main process's reads and writes of a machine's `~/.adari/sidebar.json` (src/main/sidebar-shared.ts): the
// write's steps as agents.json's, what it answers, when it reads, and the window's request checks.

import { mkdirSync, mkdtempSync, renameSync, statSync, writeFileSync } from "node:fs";
import path from "node:path";

import { afterEach, describe, expect, it } from "vitest";

import { LocalSftp } from "../src/main/herdr/local";
import { sftpStartCommandsFiles } from "../src/main/start-commands-sftp";

import { isSharedArrangement, isSharedIntent, isSharedPlace } from "../src/main/sidebar-shared";
import { maximumSharedSidebarBytes } from "../src/shared/sidebar-shared";
import { MacApp, SharedMachine, home, settle, sidebarPath } from "./support/sidebar-shared-world";
import { scratch } from "./support/this-mac-fake";

let apps: MacApp[] = [];
afterEach(() => {
  for (const app of apps) app.close();
  apps = [];
});

const text = (value: unknown): string => `${JSON.stringify(value, null, 2)}\n`;
const empty = text({ version: 1, sessions: { default: { order: [], folded: [] } } });
const place = "me@box:22 default";

async function connected(file: string | null, options: { relay?: boolean } = {}) {
  const machine = new SharedMachine();
  if (file !== null) machine.addFile(sidebarPath, file);
  const app = new MacApp();
  apps.push(app);
  app.add(machine, { id: "box", relay: options.relay ?? true });
  await app.connect("box");
  return { machine, app };
}

describe("the write, as agents.json's", () => {
  it("a new file: the folder made 0700, a temporary file beside it made exclusively 0600, one rename over it", async () => {
    const { machine, app } = await connected(null);
    machine.requests.length = 0;
    const reply = await app.service.write("box", place, { order: [{ id: "w2", seen: 5 }], folded: ["w3", "w1", "w3"] });
    expect(reply).toEqual({ outcome: "written", arrangement: { order: [{ id: "w2", seen: 5 }], folded: ["w1", "w3"] } });
    const temporary = `${home}/.adari/.sidebar.json.0123456789abcdef.adari-tmp`;
    expect(machine.writeRequests()).toEqual([`mkdir ${home}/.adari`, `writeNew ${temporary}`, `replace ${temporary} -> ${sidebarPath}`]);
    expect(machine.modeOf(`${home}/.adari`)).toBe(0o700);
    expect(machine.modeOf(sidebarPath)).toBe(0o600);
    expect(machine.text(sidebarPath)).toBe(text({ version: 1, sessions: { default: { order: [{ id: "w2", seen: 5 }], folded: ["w1", "w3"] } } }));
  });

  it("an existing file keeps its mode; a symlink's file is the one replaced", async () => {
    const machine = new SharedMachine();
    machine.addFile(`${home}/dotfiles/sidebar.json`, empty, 0o644);
    machine.addFolder(`${home}/.adari`);
    machine.addSymlink(sidebarPath, `${home}/dotfiles/sidebar.json`);
    const app = new MacApp();
    apps.push(app);
    app.add(machine, { id: "box", relay: true });
    await app.connect("box");
    const reply = await app.service.write("box", place, { order: [], folded: ["w9"] });
    expect(reply.outcome).toBe("written");
    expect(machine.nodes.get(sidebarPath)?.kind).toBe("symlink");
    expect(machine.modeOf(`${home}/dotfiles/sidebar.json`)).toBe(0o644);
    expect(machine.text(`${home}/dotfiles/sidebar.json`)).toContain('"w9"');
  });

  it("nothing written when the file holds it already, or holds nothing and the arrangement is empty", async () => {
    const { machine, app } = await connected(empty);
    expect(await app.service.write("box", place, { order: [], folded: [] })).toEqual({ outcome: "same", arrangement: { order: [], folded: [] } });
    const none = await connected(null);
    expect(await none.app.service.write("box", place, { order: [], folded: [] })).toEqual({ outcome: "same", arrangement: { order: [], folded: [] } });
    expect(machine.writeRequests()).toEqual([]);
    expect(none.machine.writeRequests()).toEqual([]);
    expect(none.machine.nodes.has(`${home}/.adari`)).toBe(false);
  });

  it("off before a read on this connection, at another place, and while disconnected", async () => {
    const machine = new SharedMachine();
    const app = new MacApp();
    apps.push(app);
    app.add(machine, { id: "box", relay: true });
    expect(await app.service.write("box", place, { order: [], folded: ["w1"] })).toEqual({ outcome: "off" });
    await app.connect("box");
    expect(await app.service.write("box", "me@box:22 work", { order: [], folded: ["w1"] })).toEqual({ outcome: "off" });
    expect(await app.service.write("elsewhere", place, { order: [], folded: ["w1"] })).toEqual({ outcome: "off" });
    await app.disconnect("box");
    expect(await app.service.write("box", place, { order: [], folded: ["w1"] })).toEqual({ outcome: "off" });
    expect(machine.writeRequests()).toEqual([]);
  });

  it("refused for a file it cannot use, and for one the write would make larger than 256 KB", async () => {
    const { machine, app } = await connected(text({ version: 2, sessions: {} }));
    expect(await app.service.write("box", place, { order: [], folded: ["w1"] })).toEqual({ outcome: "off" });
    const big = text({ version: 1, sessions: { default: { order: [], folded: [] } }, note: "x".repeat(maximumSharedSidebarBytes - 120) });
    const near = await connected(big);
    const reply = await near.app.service.write("box", place, { order: Array.from({ length: 20 }, (_, index) => ({ id: `workspace-${index}`, seen: 1_763_900_000_000 })), folded: [] });
    expect(reply).toEqual({ outcome: "refused" });
    expect(near.machine.text(sidebarPath)).toBe(big);
    expect(machine.writeRequests()).toEqual([]);
    expect(near.machine.writeRequests()).toEqual([]);
    expect(near.app.logs.filter((line) => line.includes("larger than 256 KB"))).toHaveLength(1);
  });

  it("a too large file is read no further than 256 KB and one byte, and left as it is", async () => {
    const huge = text({ version: 1, sessions: {}, note: "x".repeat(2 * maximumSharedSidebarBytes) });
    const machine = new SharedMachine();
    machine.addFile(sidebarPath, huge);
    const limits: number[] = [];
    const read = machine.read.bind(machine);
    machine.read = (path: string, limit: number) => {
      limits.push(limit);
      return read(path, limit);
    };
    const app = new MacApp();
    apps.push(app);
    app.add(machine, { id: "box", relay: true });
    await app.connect("box");
    expect(limits).toEqual([maximumSharedSidebarBytes + 1]);
    expect(app.host("box").sharedSidebar).toBeUndefined();
    expect(app.logs).toEqual([`box: ~/.adari/sidebar.json is left as it is: larger than ${maximumSharedSidebarBytes / 1_024} KB`]);
    expect(machine.watches.size).toBe(0);
  });
});

describe("when it reads", () => {
  it("only a file Adari uses is watched; a file that goes ends the watch, the read says so, and the poll finds a new one", async () => {
    const { machine, app } = await connected(empty);
    expect(machine.watches.size).toBe(1);
    machine.nodes.delete(sidebarPath);
    machine.signal("gone");
    await settle();
    expect(machine.watches.size).toBe(0);
    expect(app.host("box").sharedSidebar?.arrangement).toBeNull();
    machine.addFile(sidebarPath, text({ version: 1, sessions: { default: { order: [], folded: ["w2"] } } }));
    await app.poll("box");
    expect(app.folded("box")).toEqual(["w2"]);
    expect(machine.watches.size).toBe(1);
  });

  it("a watch that ends (the relay gone) leaves the poll to look", async () => {
    const { machine, app } = await connected(empty);
    const [watch] = [...machine.watches];
    machine.watches.clear();
    watch!.sink.ended();
    machine.addFile(sidebarPath, text({ version: 1, sessions: { default: { order: [], folded: ["w4"] } } }));
    await settle();
    expect(app.folded("box")).toEqual([]);
    await app.poll("box");
    expect(app.folded("box")).toEqual(["w4"]);
  });

  it("a machine that turns out to be on the core only after its first snapshot: its read is taken away, nothing more is read", async () => {
    const { machine, app } = await connected(empty);
    expect(app.host("box").sharedSidebar).toBeDefined();
    const backend = app.registry.backend("box") as unknown as { coreOnly: () => boolean };
    backend.coreOnly = () => true;
    await app.poll("box");
    await settle();
    expect(app.host("box").sharedSidebar).toBeUndefined();
    const requests = machine.requests.length;
    machine.put(text({ version: 1, sessions: { default: { order: [], folded: ["w1"] } } }));
    await app.poll("box");
    expect(machine.requests.length).toBe(requests);
    expect(machine.watches.size).toBe(0);

    // Returning from core-only to normal mode with identical
    // HostView rows and epoch restores the watch and sharedSidebar read on the next poll.
    backend.coreOnly = () => false;
    await app.poll("box");
    await settle();
    expect(app.host("box").sharedSidebar).toBeDefined();
    expect(app.folded("box")).toEqual(["w1"]);
    expect(machine.watches.size).toBe(1);
  });

  it("a read that fails is tried again at the next look, and said once", async () => {
    const machine = new SharedMachine();
    machine.addFile(sidebarPath, empty);
    machine.fail("home", new Error("Channel open failure"));
    const app = new MacApp();
    apps.push(app);
    app.add(machine, { id: "box", relay: true });
    await app.connect("box");
    expect(app.host("box").sharedSidebar).toBeUndefined();
    expect(app.logs).toEqual(["box: ~/.adari/sidebar.json was not read: Channel open failure"]);
    await app.poll("box");
    expect(app.host("box").sharedSidebar?.arrangement).toEqual({ order: [], folded: [] });
  });
});

describe("This Mac's file calls", () => {
  it("give the inode and the time to the millisecond, so a rewrite of the same size within a second is seen", async () => {
    const root = mkdtempSync(path.join(scratch, "sidebar-shared-"));
    mkdirSync(path.join(root, ".adari"));
    const files = sftpStartCommandsFiles(new LocalSftp(root) as never);
    const file = `${await files.home()}/.adari/sidebar.json`;
    writeFileSync(path.join(root, ".adari/sidebar.json"), empty);
    const first = await files.lstat(file);
    expect(first?.ino).toBe(statSync(path.join(root, ".adari/sidebar.json")).ino);
    expect(first?.modifiedMs).toBe(statSync(path.join(root, ".adari/sidebar.json")).mtimeMs);
    // Another app's write: a new file of the same size renamed over it.
    writeFileSync(path.join(root, ".adari/next"), empty.replace("default", "defaulT"));
    renameSync(path.join(root, ".adari/next"), path.join(root, ".adari/sidebar.json"));
    const second = await files.lstat(file);
    expect(second?.size).toBe(first?.size);
    expect(second?.ino).not.toBe(first?.ino);
  });
});

describe("the window's write request", () => {
  it("takes an arrangement of placed workspaces and folded ids only, within the caps", () => {
    expect(isSharedArrangement({ order: [{ id: "w1", seen: 1 }], folded: ["w2"] })).toBe(true);
    expect(isSharedArrangement({ order: [], folded: [] })).toBe(true);
    for (const bad of [
      null,
      [],
      "x",
      { order: [] },
      { order: [], folded: [], extra: 1 },
      { order: [{ id: "w1" }], folded: [] },
      { order: [{ id: "w1", seen: Number.NaN }], folded: [] },
      { order: [{ id: "", seen: 1 }], folded: [] },
      { order: [{ id: "w1", seen: 1, more: true }], folded: [] },
      { order: [], folded: [1] },
      { order: [], folded: ["x".repeat(1_025)] },
      { order: Array.from({ length: 501 }, (_, index) => ({ id: `w${index}`, seen: 1 })), folded: [] },
      { order: [], folded: Array.from({ length: 501 }, (_, index) => `w${index}`) },
    ]) {
      expect(isSharedArrangement(bad), JSON.stringify(bad)?.slice(0, 80)).toBe(false);
    }
    expect(isSharedPlace(place)).toBe(true);
    expect(isSharedPlace("")).toBe(false);
    expect(isSharedPlace(7)).toBe(false);
    expect(isSharedPlace("x".repeat(4_097))).toBe(false);
  });

  it("names what the write is for: a change the person made, or the first meeting with the fields it brought", () => {
    for (const intent of ["change", "meeting-order", "meeting-folded", "meeting-both"]) expect(isSharedIntent(intent), intent).toBe(true);
    for (const bad of [undefined, null, "", "Change", "merge", "meeting", "meeting-", "meeting-all", 1, true, {}]) expect(isSharedIntent(bad), String(bad)).toBe(false);
  });

  it("the first meeting's write keeps what another device put in meanwhile; a change goes in whole", async () => {
    const { machine, app } = await connected(text({ version: 1, sessions: { default: { order: [{ id: "w3", seen: 2 }], folded: [] } } }));
    machine.requests.length = 0;
    const own = { order: [{ id: "w1", seen: 5 }], folded: ["w2"] };
    // A first meeting that brought only the order puts none of the folds the app holds in beside the file's order.
    expect(await app.service.write("box", place, own, "meeting-order")).toEqual({ outcome: "same", arrangement: { order: [{ id: "w3", seen: 2 }], folded: [] } });
    expect(await app.service.write("box", place, own, "meeting-both")).toEqual({ outcome: "written", arrangement: { order: [{ id: "w3", seen: 2 }], folded: ["w2"] } });
    expect(await app.service.write("box", place, { order: [{ id: "w1", seen: 5 }], folded: [] }, "meeting-both")).toEqual({
      outcome: "same",
      arrangement: { order: [{ id: "w3", seen: 2 }], folded: ["w2"] },
    });
    expect(await app.service.write("box", place, own, "change")).toEqual({ outcome: "written", arrangement: own });
    expect(machine.sidebarWrites).toBe(2);
  });
});
