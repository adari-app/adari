// Two Mac apps (each main's registry and service, and its window's sync) on one machine's
// `~/.adari/sidebar.json`: the order and the folded workspaces one app arranges show in the other, and neither
// writes back and forth. The same cases run for the phone in HerdrKit's SidebarSharedFlowTests.

import { readFileSync } from "node:fs";
import path from "node:path";

import { afterEach, describe, expect, it } from "vitest";

import { revealRow } from "../src/shared/pane-manage";
import { emptyFoldState, workspaceOrderCap, type SidebarFoldState } from "../src/shared/sidebar-model";
import { adoptArrangement, readSharedSidebar, sharedSidebarBytes, type SharedArrangement } from "../src/shared/sidebar-shared";
import { sharedMarksKey } from "../src/renderer/sidebar-shared-sync";
import { MacApp, SharedMachine, foldKey, settle, sidebarPath } from "./support/sidebar-shared-world";
import { fixturesRoot } from "./support/swift-fixtures";

let apps: MacApp[] = [];
afterEach(() => {
  for (const app of apps) app.close();
  apps = [];
});

function app(storage?: Map<string, string>): MacApp {
  const made = new MacApp(storage);
  apps.push(made);
  return made;
}

const text = (value: unknown): string => `${JSON.stringify(value, null, 2)}\n`;
const fileOf = (sessions: Record<string, unknown>, extra: Record<string, unknown> = {}): string => text({ version: 1, sessions, ...extra });
const placed = (ids: readonly string[], seen = 1_763_900_000_000) => ids.map((id) => ({ id, seen }));

/** Two apps, each with its own entry for the machine (their own ids), both connected; the file as given. */
async function pair(file: string | null = null, relay = true) {
  const machine = new SharedMachine();
  if (file !== null) machine.addFile(sidebarPath, file);
  const a = app();
  const b = app();
  a.add(machine, { id: "entry-a", relay });
  b.add(machine, { id: "entry-b", relay });
  await a.connect("entry-a");
  await b.connect("entry-b");
  return { machine, a, b };
}

/** An app whose window kept `arrangement` for the entry from before (the fold state it saved). */
function withOwn(id: string, arrangement: SharedArrangement): MacApp {
  const storage = new Map<string, string>([[foldKey, JSON.stringify(adoptArrangement(emptyFoldState, id, arrangement))]]);
  return app(storage);
}

describe("1. a move on one app is written; the other adopts it and writes nothing", () => {
  it("the first move makes the file; the other app shows it after its next look, then each later move by the watch", async () => {
    const { machine, a, b } = await pair();
    // Nothing arranged anywhere: no file made.
    expect(machine.json()).toBeNull();
    expect(machine.writeRequests()).toEqual([]);

    a.move("entry-a", "w3", -1);
    expect(a.order("entry-a")).toEqual(["w1", "w3", "w2", "w4"]);
    await a.gather();
    expect(machine.sidebarWrites).toBe(1);
    expect((machine.json() as { sessions: { default: { order: { id: string }[] } } }).sessions.default.order.map((entry) => entry.id)).toEqual(["w1", "w3", "w2", "w4"]);

    // No file when B connected, so B's relay had nothing to watch: its next snapshot's look finds it.
    expect(b.order("entry-b")).toEqual(["w1", "w2", "w3", "w4"]);
    await b.poll("entry-b");
    expect(b.order("entry-b")).toEqual(["w1", "w3", "w2", "w4"]);

    // From now on the watch brings it, no poll.
    a.move("entry-a", "w4", -1);
    await a.gather();
    await settle();
    expect(b.order("entry-b")).toEqual(["w1", "w3", "w4", "w2"]);
    expect(a.order("entry-a")).toEqual(b.order("entry-b"));

    // B adopted twice and wrote nothing; nothing more from either.
    await b.gather();
    await a.gather();
    expect(b.asked).toEqual([]);
    expect(machine.sidebarWrites).toBe(2);
    // B's window saved what it adopted: its next launch shows it before it connects.
    const relaunched = app(new Map(b.storage));
    relaunched.add(machine, { id: "entry-b", relay: true });
    expect(relaunched.arrangement("entry-b")).toEqual(b.arrangement("entry-b"));
  });
});

describe("2. a fold and an unfold, the same", () => {
  it("a fold is written and adopted; an unfold a reveal made too; the adopting app writes nothing", async () => {
    const { machine, a, b } = await pair(fileOf({ default: { order: [], folded: [] } }));
    a.toggle("entry-a", "w2");
    await a.gather();
    await settle();
    expect(machine.sidebarWrites).toBe(1);
    expect(b.folded("entry-b")).toEqual(["w2"]);

    // B unfolds it by a reveal (a rename's row), not a tap.
    const view = revealRow([b.host("entry-b")], { fold: b.state, foldedHosts: new Set(), search: null }, { nowUnixMs: b.now }, "entry-b", "w2:p1");
    expect(view.fold).not.toBe(b.state);
    b.setState(view.fold);
    await b.gather();
    await settle();
    expect(machine.sidebarWrites).toBe(2);
    expect(a.folded("entry-a")).toEqual([]);
    await a.gather();
    expect(a.asked).toHaveLength(1);
    expect(b.asked).toHaveLength(1);
    expect(machine.sidebarWrites).toBe(2);
  });
});

describe("3. A writes, B adopts, A hears its own write: no write follows from either", () => {
  it("counts the writes", async () => {
    const { machine, a, b } = await pair(fileOf({ default: { order: placed(["w1", "w2", "w3", "w4"]), folded: ["w4"] } }));
    expect(machine.watches.size).toBe(2);
    a.move("entry-a", "w2", 1);
    a.toggle("entry-a", "w1");
    await a.gather();
    for (let round = 0; round < 3; round += 1) {
      await settle();
      await a.gather();
      await b.gather();
    }
    expect(machine.sidebarWrites).toBe(1);
    expect(a.asked).toHaveLength(1);
    expect(b.asked).toHaveLength(0);
    expect(b.order("entry-b")).toEqual(["w1", "w3", "w2", "w4"]);
    expect(b.folded("entry-b")).toEqual(["w1", "w4"]);
    // Both still watch the file, and a poll on either reads nothing new into a write.
    await a.poll("entry-a");
    await b.poll("entry-b");
    await a.gather();
    await b.gather();
    expect(machine.sidebarWrites).toBe(1);
  });
});

describe("4. the first meeting, field by field", () => {
  const own: SharedArrangement = { order: placed(["w3", "w1"]), folded: [] };

  it("no file and an order of its own: the order goes in", async () => {
    const machine = new SharedMachine();
    const a = withOwn("entry-a", own);
    a.add(machine, { id: "entry-a", relay: true });
    await a.connect("entry-a");
    await a.gather();
    expect(machine.json()).toEqual({ version: 1, sessions: { default: { order: placed(["w3", "w1"]), folded: [] } } });
    expect(machine.modeOf(sidebarPath)).toBe(0o600);
    expect(machine.modeOf(`${sidebarPath.slice(0, sidebarPath.lastIndexOf("/"))}`)).toBe(0o700);
    expect(a.order("entry-a")).toEqual(["w3", "w1", "w2", "w4"]);
  });

  it("a file with an order and an order of its own: the file wins, nothing written", async () => {
    const machine = new SharedMachine();
    const file = fileOf({ default: { order: placed(["w4", "w2"], 1_763_000_000_000), folded: [] } });
    machine.addFile(sidebarPath, file);
    const a = withOwn("entry-a", own);
    a.add(machine, { id: "entry-a", relay: true });
    await a.connect("entry-a");
    await a.gather();
    expect(a.order("entry-a")).toEqual(["w4", "w2", "w1", "w3"]);
    expect(machine.text(sidebarPath)).toBe(file);
    expect(machine.writeRequests()).toEqual([]);
  });

  it("a file with folds only and an order of its own: the order goes in, the folds are adopted", async () => {
    const machine = new SharedMachine();
    machine.addFile(sidebarPath, fileOf({ default: { order: [], folded: ["w2"] } }));
    const a = withOwn("entry-a", { order: placed(["w3", "w1"]), folded: ["w4"] });
    a.add(machine, { id: "entry-a", relay: true });
    await a.connect("entry-a");
    await a.gather();
    expect(a.folded("entry-a")).toEqual(["w2"]);
    expect(a.order("entry-a")).toEqual(["w3", "w1", "w2", "w4"]);
    expect(machine.json()).toEqual({ version: 1, sessions: { default: { order: placed(["w3", "w1"]), folded: ["w2"] } } });
    expect(machine.sidebarWrites).toBe(1);
  });

  it("both empty: no file made, no folder made", async () => {
    const { machine, a } = await pair(null);
    await a.gather();
    expect(machine.json()).toBeNull();
    expect(machine.writeRequests()).toEqual([]);
    expect(machine.nodes.has(`${sidebarPath.slice(0, sidebarPath.lastIndexOf("/"))}`)).toBe(false);
  });
});

describe("5. a change while disconnected", () => {
  const start = fileOf({ default: { order: placed(["w1", "w2", "w3", "w4"]), folded: [] } });

  it("is written at the next connect and not overwritten by the file", async () => {
    const { machine, a, b } = await pair(start);
    await a.disconnect("entry-a");
    expect(a.host("entry-a").sharedSidebar).toBeUndefined();
    // A connected entry's move would write at once; this one waits, marked.
    a.toggle("entry-a", "w3");
    await a.gather();
    expect(a.sync.mark("entry-a")?.pending).toBe(true);
    expect(machine.sidebarWrites).toBe(0);
    // Meanwhile B moves; the file has B's.
    b.move("entry-b", "w4", -1);
    await b.gather();
    expect(machine.sidebarWrites).toBe(1);
    await a.connect("entry-a");
    await a.gather();
    await settle();
    // A's change went in at the connect (its whole arrangement); B adopts it.
    expect(machine.sidebarWrites).toBe(2);
    expect(a.folded("entry-a")).toEqual(["w3"]);
    expect(a.order("entry-a")).toEqual(["w1", "w2", "w3", "w4"]);
    expect(b.folded("entry-b")).toEqual(["w3"]);
    expect(b.order("entry-b")).toEqual(["w1", "w2", "w3", "w4"]);
    expect(a.sync.mark("entry-a")?.pending).toBe(false);
  });

  it("also across a relaunch", async () => {
    const { machine, a } = await pair(start);
    await a.disconnect("entry-a");
    a.toggle("entry-a", "w1");
    await a.gather();
    a.close();
    expect(JSON.parse(a.storage.get(sharedMarksKey)!)).toEqual({ "entry-a": { place: "me@box:22 default", pending: true } });
    const relaunched = app(new Map(a.storage));
    relaunched.add(machine, { id: "entry-a", relay: true });
    await relaunched.connect("entry-a");
    await relaunched.gather();
    expect((machine.json() as { sessions: { default: { folded: string[] } } }).sessions.default.folded).toEqual(["w1"]);
  });

  it("without one, the file wins at every connect", async () => {
    const { machine, a, b } = await pair(start);
    await a.disconnect("entry-a");
    b.move("entry-b", "w4", -1);
    b.toggle("entry-b", "w2");
    await b.gather();
    await a.connect("entry-a");
    await a.gather();
    expect(a.order("entry-a")).toEqual(["w1", "w2", "w4", "w3"]);
    expect(a.folded("entry-a")).toEqual(["w2"]);
    expect(a.asked).toEqual([]);
    expect(machine.sidebarWrites).toBe(1);
  });
});

describe("6. another session's entry and unknown keys survive a rewrite", () => {
  it("everything but the session's order and folded keeps its value and place; a file in the apps' form keeps its other lines", async () => {
    const original = readFileSync(path.join(fixturesRoot, "sidebar-shared/file.json"));
    const machine = new SharedMachine();
    machine.addFile(sidebarPath, original);
    const a = app();
    a.add(machine, { id: "entry-a", relay: true, workspaces: ["w1", "w3", "w7", "w9"] });
    await a.connect("entry-a");
    // The file's arrangement adopted, nothing written.
    expect(machine.writeRequests()).toEqual([]);
    a.toggle("entry-a", "w9");
    await a.gather();
    expect(machine.sidebarWrites).toBe(1);
    const written = machine.text(sidebarPath)!;
    const expected = sharedSidebarBytes(readSharedSidebar(original, "default"), "default", a.arrangement("entry-a"));
    expect(written).toBe(new TextDecoder().decode(expected!));
    const before = JSON.parse(original.toString("utf8")) as Record<string, unknown> & { sessions: Record<string, Record<string, unknown>> };
    const after = JSON.parse(written) as typeof before;
    expect(Object.keys(after)).toEqual(Object.keys(before));
    expect(Object.keys(after.sessions)).toEqual(Object.keys(before.sessions));
    for (const key of Object.keys(before)) if (key !== "sessions") expect(after[key]).toEqual(before[key]);
    for (const session of Object.keys(before.sessions)) if (session !== "default") expect(after.sessions[session]).toEqual(before.sessions[session]);
    expect(Object.keys(after.sessions["default"]!)).toEqual(Object.keys(before.sessions["default"]!));
    expect(after.sessions["default"]!["pinned"]).toEqual(before.sessions["default"]!["pinned"]);
    // The fixture is in the apps' form, so each other session's lines are the original's.
    const work = original.toString("utf8").match(/ {4}"work": \{[\s\S]*?\n {4}\}/)![0];
    expect(written).toContain(work);
  });
});

describe("7. a file the app cannot use is never rewritten; its own arrangement stays; no error shown", () => {
  const own: SharedArrangement = { order: placed(["w2", "w1"]), folded: ["w3"] };
  const cases: readonly [string, (machine: SharedMachine) => void][] = [
    ["not JSON", (machine) => machine.addFile(sidebarPath, "{ order: w2 }\n")],
    ["larger than 256 KB", (machine) => machine.addFile(sidebarPath, fileOf({ default: { order: [], folded: [] } }, { padding: "x".repeat(256 * 1_024) }))],
    ["version 2", (machine) => machine.addFile(sidebarPath, text({ version: 2, sessions: { default: { order: placed(["w4"]), folded: [] } } }))],
    ["a folder", (machine) => machine.addFolder(sidebarPath)],
  ];
  for (const [what, make] of cases) {
    it(what, async () => {
      const machine = new SharedMachine();
      machine.addFolder(sidebarPath.slice(0, sidebarPath.lastIndexOf("/")));
      make(machine);
      const before = machine.text(sidebarPath);
      const a = withOwn("entry-a", own);
      a.add(machine, { id: "entry-a", relay: true });
      await a.connect("entry-a");
      a.move("entry-a", "w4", -1);
      a.toggle("entry-a", "w1");
      await a.gather();
      await a.poll("entry-a");
      await a.gather();
      expect(machine.text(sidebarPath)).toBe(before);
      expect(machine.writeRequests()).toEqual([]);
      expect(a.order("entry-a")).toEqual(["w2", "w1", "w4", "w3"]);
      expect(a.folded("entry-a")).toEqual(["w1", "w3"]);
      const host = a.host("entry-a");
      expect(host.sharedSidebar).toBeUndefined();
      expect(host.error).toBeNull();
      expect(host.state).toBe("connected");
      // One plain line in the log, once.
      expect(a.logs).toHaveLength(1);
      expect(a.logs[0]).toMatch(/^entry-a: ~\/\.adari\/sidebar\.json is left as it is: /);
    });
  }

  it("a machine where the folder cannot be made: the same, quietly; tried again only at the next read", async () => {
    const machine = new SharedMachine();
    machine.fail("mkdir", new Error("Permission denied"));
    const a = withOwn("entry-a", own);
    a.add(machine, { id: "entry-a", relay: true });
    await a.connect("entry-a");
    await a.gather();
    expect(machine.json()).toBeNull();
    expect(a.arrangement("entry-a")).toEqual(own);
    expect(a.host("entry-a").error).toBeNull();
    expect(a.sync.mark("entry-a")?.pending).toBe(true);
    const asked = a.asked.length;
    await a.poll("entry-a");
    await a.gather();
    expect(a.asked.length).toBe(asked);
    expect(a.logs.filter((line) => line.includes("was not saved"))).toHaveLength(1);
  });

  it("a machine that refuses the rename: nothing written, the temporary file taken away", async () => {
    const machine = new SharedMachine();
    machine.fail("replace", new Error("Operation unsupported"));
    const a = withOwn("entry-a", own);
    a.add(machine, { id: "entry-a", relay: true });
    await a.connect("entry-a");
    await a.gather();
    expect(machine.json()).toBeNull();
    expect([...machine.nodes.keys()].filter((name) => name.endsWith(".adari-tmp"))).toEqual([]);
    expect(a.arrangement("entry-a")).toEqual(own);
  });
});

describe("8. a machine saved twice, and two sessions on one machine", () => {
  it("each entry reads its own session; both entries of one session agree after a write; writes never overlap", async () => {
    const machine = new SharedMachine();
    machine.addFile(sidebarPath, fileOf({ default: { order: placed(["w2"]), folded: [] }, work: { order: placed(["w4"]), folded: ["w1"] } }));
    const a = app();
    a.add(machine, { id: "first", relay: true });
    a.add(machine, { id: "again", relay: true });
    a.add(machine, { id: "work", relay: true, session: "work" });
    await a.connect("first");
    await a.connect("again");
    await a.connect("work");
    expect(a.order("first")).toEqual(["w2", "w1", "w3", "w4"]);
    expect(a.order("again")).toEqual(["w2", "w1", "w3", "w4"]);
    expect(a.order("work")).toEqual(["w4", "w1", "w2", "w3"]);
    expect(a.folded("work")).toEqual(["w1"]);

    a.move("first", "w3", -1);
    a.toggle("work", "w2");
    await a.gather();
    await settle();
    await a.gather();
    expect(a.order("again")).toEqual(a.order("first"));
    expect(a.order("first")).toEqual(["w2", "w3", "w1", "w4"]);
    expect(a.folded("work")).toEqual(["w1", "w2"]);
    const file = machine.json() as { sessions: Record<string, { order: { id: string }[]; folded: string[] }> };
    expect(file.sessions["default"]!.order.map((entry) => entry.id)).toEqual(["w2", "w3", "w1", "w4"]);
    expect(file.sessions["work"]!.folded).toEqual(["w1", "w2"]);
    expect(machine.sidebarWrites).toBe(2);
    expect(a.mostOpen).toBe(1);
  });
});

describe("9. a workspace Herdr no longer lists, and the cap", () => {
  it("keeps its place in the file and comes back to it", async () => {
    const { machine, a, b } = await pair(fileOf({ default: { order: [], folded: [] } }));
    a.move("entry-a", "w4", -1);
    a.move("entry-a", "w4", -1);
    await a.gather();
    await settle();
    expect(b.order("entry-b")).toEqual(["w1", "w4", "w2", "w3"]);
    // w2 goes from Herdr's list; A moves w3 up past it.
    a.links.get("entry-a")!.workspaces = ["w1", "w3", "w4"];
    await a.poll("entry-a");
    a.move("entry-a", "w3", -1);
    await a.gather();
    await settle();
    const ids = (machine.json() as { sessions: { default: { order: { id: string }[] } } }).sessions.default.order.map((entry) => entry.id);
    expect(ids).toContain("w2");
    // w2 back in Herdr's list: at its place in both apps.
    expect(b.order("entry-b")).toEqual(["w1", "w3", "w4", "w2"]);
    a.links.get("entry-a")!.workspaces = ["w1", "w2", "w3", "w4"];
    await a.poll("entry-a");
    expect(a.order("entry-a")).toEqual(b.order("entry-b"));
  });

  it("the cap of 500 drops the one unseen longest", async () => {
    const order = Array.from({ length: workspaceOrderCap }, (_, index) => ({ id: `gone${index}`, seen: 1_763_000_000_000 + index }));
    // The one unseen longest is in the middle.
    order[200] = { id: "oldest", seen: 1_700_000_000_000 };
    const { machine, a, b } = await pair(fileOf({ default: { order, folded: [] } }));
    expect(a.arrangement("entry-a").order).toHaveLength(workspaceOrderCap);
    a.move("entry-a", "w2", -1);
    await a.gather();
    await settle();
    const written = (machine.json() as { sessions: { default: { order: { id: string }[] } } }).sessions.default.order;
    expect(written).toHaveLength(workspaceOrderCap);
    expect(written.map((entry) => entry.id)).not.toContain("oldest");
    expect(b.arrangement("entry-b")).toEqual(a.arrangement("entry-a"));
  });
});

describe("10. rapid changes, and a write that fails", () => {
  it("changes within the gathering go as one write of the last state", async () => {
    const { machine, a, b } = await pair(fileOf({ default: { order: [], folded: [] } }));
    a.move("entry-a", "w4", -1);
    a.move("entry-a", "w4", -1);
    a.toggle("entry-a", "w1");
    a.toggle("entry-a", "w2");
    a.toggle("entry-a", "w1");
    expect(a.pendingGathers()).toBe(1);
    await a.gather();
    await settle();
    expect(machine.sidebarWrites).toBe(1);
    expect(a.asked).toHaveLength(1);
    expect(b.order("entry-b")).toEqual(["w1", "w4", "w2", "w3"]);
    expect(b.folded("entry-b")).toEqual(["w2"]);
  });

  it("a change made while a write is out goes after it, as one more write", async () => {
    const { machine, a, b } = await pair(fileOf({ default: { order: [], folded: [] } }));
    a.toggle("entry-a", "w1");
    await a.gather();
    a.toggle("entry-a", "w2");
    a.toggle("entry-a", "w3");
    for (let round = 0; round < 3; round += 1) {
      await settle();
      await a.gather();
    }
    expect(machine.sidebarWrites).toBe(2);
    expect(b.folded("entry-b")).toEqual(["w1", "w2", "w3"]);
    expect(a.mostOpen).toBe(1);
  });

  it("a failed write leaves the mark and is not tried again in a loop; the next read writes it", async () => {
    const { machine, a, b } = await pair(fileOf({ default: { order: [], folded: [] } }));
    machine.fail("replace", new Error("Disk full"));
    a.toggle("entry-a", "w4");
    await a.gather();
    expect(a.asked).toHaveLength(1);
    expect(a.sync.mark("entry-a")?.pending).toBe(true);
    const requests = machine.requests.length;
    for (let round = 0; round < 5; round += 1) {
      await settle();
      await a.gather();
      await a.poll("entry-a");
    }
    expect(a.asked).toHaveLength(1);
    expect(machine.writeRequests().filter((request) => request.startsWith("writeNew"))).toHaveLength(1);
    expect(machine.requests.length - requests).toBeLessThan(5 * 4);
    expect(b.folded("entry-b")).toEqual([]);
    // The next read (a reconnect) writes it.
    await a.disconnect("entry-a");
    await a.connect("entry-a");
    await a.gather();
    await settle();
    expect(machine.sidebarWrites).toBe(1);
    expect(b.folded("entry-b")).toEqual(["w4"]);
    expect(a.sync.mark("entry-a")?.pending).toBe(false);
  });
});

describe("11. This Mac (no relay): a change made by a phone shows after the next poll", () => {
  it("the file looked at each snapshot, read only when it moved", async () => {
    const machine = new SharedMachine();
    machine.addFile(sidebarPath, fileOf({ default: { order: placed(["w2"]), folded: [] } }));
    const a = app();
    a.add(machine, { id: "this-mac", address: "local", relay: false });
    await a.connect("this-mac");
    expect(machine.watches.size).toBe(0);
    expect(a.order("this-mac")).toEqual(["w2", "w1", "w3", "w4"]);
    const reads = () => machine.requests.filter((request) => request.startsWith("read ")).length;
    const before = reads();
    await a.poll("this-mac");
    await a.poll("this-mac");
    expect(reads()).toBe(before);

    // The phone writes (a rename: a new inode).
    machine.put(fileOf({ default: { order: placed(["w4", "w3"]), folded: ["w1"] } }));
    await settle();
    expect(a.order("this-mac")).toEqual(["w2", "w1", "w3", "w4"]);
    await a.poll("this-mac");
    expect(reads()).toBe(before + 1);
    expect(a.order("this-mac")).toEqual(["w4", "w3", "w1", "w2"]);
    expect(a.folded("this-mac")).toEqual(["w1"]);
    await a.gather();
    expect(a.asked).toEqual([]);
    expect(machine.sidebarWrites).toBe(0);
  });
});

describe("12. a machine on the newer Herdr core only", () => {
  it("nothing is read or written; the arrangement stays the app's own", async () => {
    const machine = new SharedMachine();
    machine.addFile(sidebarPath, fileOf({ default: { order: placed(["w4"]), folded: ["w1"] } }));
    const a = app();
    a.add(machine, { id: "core", relay: true, core: true });
    await a.connect("core");
    a.move("core", "w3", -1);
    a.toggle("core", "w2");
    await a.gather();
    await a.poll("core");
    expect(machine.requests).toEqual([]);
    expect(a.host("core").sharedSidebar).toBeUndefined();
    expect(a.order("core")).toEqual(["w1", "w3", "w2", "w4"]);
    expect(a.folded("core")).toEqual(["w2"]);
    expect(a.asked).toEqual([]);
  });

  it("nor for a machine with no files to reach (a demo machine)", async () => {
    const machine = new SharedMachine();
    const a = app();
    a.add(machine, { id: "demo", noFiles: true });
    await a.connect("demo");
    a.toggle("demo", "w2");
    await a.gather();
    expect(machine.requests).toEqual([]);
    expect(a.asked).toEqual([]);
  });
});

describe("the first meeting's write, when another device wrote first", () => {
  // Both devices read no file and both mean to put their own in; the second's write finds the first's order on its
  // fresh read and stays a first meeting there: the file's order wins, only what the file still lacks goes in.
  async function both(second: SharedArrangement) {
    const machine = new SharedMachine();
    const a = withOwn("entry-a", { order: placed(["w3", "w2"]), folded: [] });
    const b = withOwn("entry-b", second);
    a.add(machine, { id: "entry-a", relay: true });
    b.add(machine, { id: "entry-b", relay: true });
    await a.connect("entry-a");
    await b.connect("entry-b");
    expect(machine.json()).toBeNull();
    expect(a.pendingGathers()).toBe(1);
    expect(b.pendingGathers()).toBe(1);
    await a.gather();
    expect(machine.sidebarWrites).toBe(1);
    return { machine, a, b };
  }

  it("two devices with different orders: one rename in all, the first one's order stays, the second shows it", async () => {
    const { machine, a, b } = await both({ order: placed(["w2", "w1"]), folded: [] });
    await b.gather();
    await settle();
    expect(machine.sidebarWrites).toBe(1);
    expect(machine.json()).toEqual({ version: 1, sessions: { default: { order: placed(["w3", "w2"]), folded: [] } } });
    expect(b.asked.map((write) => write.intent)).toEqual(["meeting-order"]);
    expect(b.order("entry-b")).toEqual(["w3", "w2", "w1", "w4"]);
    expect(a.order("entry-a")).toEqual(["w3", "w2", "w1", "w4"]);
    expect(b.sync.mark("entry-b")).toEqual({ place: "me@box:22 default", pending: false });
    await a.gather();
    await b.gather();
    expect(machine.sidebarWrites).toBe(1);
  });

  it("the second holding folds only: its folds go in beside the first one's order, the order untouched", async () => {
    const { machine, a, b } = await both({ order: [], folded: ["w4"] });
    await b.gather();
    await settle();
    expect(machine.sidebarWrites).toBe(2);
    expect(machine.json()).toEqual({ version: 1, sessions: { default: { order: placed(["w3", "w2"]), folded: ["w4"] } } });
    expect(b.order("entry-b")).toEqual(["w3", "w2", "w1", "w4"]);
    expect(b.folded("entry-b")).toEqual(["w4"]);
    // The first takes the folds by its watch and writes nothing more.
    await a.gather();
    expect(a.folded("entry-a")).toEqual(["w4"]);
    expect(a.asked).toHaveLength(1);
    expect(machine.sidebarWrites).toBe(2);
  });

  it("a move the person makes while the first meeting's write waits is that person's change: written whole", async () => {
    const { machine, a, b } = await both({ order: placed(["w2", "w1"]), folded: [] });
    b.move("entry-b", "w4", -1);
    expect(b.order("entry-b")).toEqual(["w2", "w1", "w4", "w3"]);
    await b.gather();
    await settle();
    expect(b.asked.map((write) => write.intent)).toEqual(["change"]);
    expect(machine.sidebarWrites).toBe(2);
    expect(machine.json()).toEqual({ version: 1, sessions: { default: { ...b.arrangement("entry-b") } } });
    expect(b.order("entry-b")).toEqual(["w2", "w1", "w4", "w3"]);
    await a.gather();
    expect(a.order("entry-a")).toEqual(["w2", "w1", "w4", "w3"]);
  });
});

describe("a first meeting's write puts in only the fields the app brought", () => {
  // At the first meeting the app takes the file's field and means to put in its own for the field the file lacked.
  // When that write reads the file fresh, the field it took is the file's as it is then: a fold another device took
  // out meanwhile stays out, and an order another device took out is not put back.
  async function meeting(start: SharedArrangement, own: SharedArrangement) {
    const machine = new SharedMachine();
    machine.addFile(sidebarPath, fileOf({ default: start }));
    const other = app();
    other.add(machine, { id: "entry-other", relay: true });
    await other.connect("entry-other");
    const a = withOwn("entry-a", own);
    a.add(machine, { id: "entry-a", relay: true });
    await a.connect("entry-a");
    expect(a.pendingGathers()).toBe(1);
    return { machine, other, a };
  }

  it("it brought its order and took the file's fold; another device unfolds before the write lands: the order goes in, the fold stays out", async () => {
    const { machine, other, a } = await meeting({ order: [], folded: ["w1"] }, { order: placed(["w3", "w2"]), folded: [] });
    expect(a.folded("entry-a")).toEqual(["w1"]);
    const mark = a.sync.mark("entry-a");
    other.toggle("entry-other", "w1");
    await other.gather();
    expect(machine.sidebarWrites).toBe(1);
    expect(machine.json()).toEqual({ version: 1, sessions: { default: { order: [], folded: [] } } });
    await a.gather();
    await settle();
    expect(machine.sidebarWrites).toBe(2);
    expect(machine.json()).toEqual({ version: 1, sessions: { default: { order: placed(["w3", "w2"]), folded: [] } } });
    expect(a.folded("entry-a")).toEqual([]);
    expect(other.folded("entry-other")).toEqual([]);
    expect(a.order("entry-a")).toEqual(["w3", "w2", "w1", "w4"]);
    expect(other.order("entry-other")).toEqual(["w3", "w2", "w1", "w4"]);
    await a.gather();
    await other.gather();
    expect(machine.sidebarWrites).toBe(2);
    // The mark named the field it brought, and the write went as that.
    expect(mark).toEqual({ place: "me@box:22 default", pending: true, meeting: "order" });
    expect(a.asked.map((write) => write.intent)).toEqual(["meeting-order"]);
  });

  it("it brought its folds and took the file's order; another device's write takes the order out: the folds go in, the order stays out", async () => {
    const { machine, other, a } = await meeting({ order: placed(["w3", "w2"]), folded: [] }, { order: [], folded: ["w4"] });
    expect(a.order("entry-a")).toEqual(["w3", "w2", "w1", "w4"]);
    const mark = a.sync.mark("entry-a");
    // Another device's write: the same session with no order.
    machine.put(fileOf({ default: { order: [], folded: [] } }));
    await settle();
    await a.gather();
    await settle();
    expect(machine.json()).toEqual({ version: 1, sessions: { default: { order: [], folded: ["w4"] } } });
    expect(a.order("entry-a")).toEqual(["w1", "w2", "w3", "w4"]);
    expect(other.order("entry-other")).toEqual(["w1", "w2", "w3", "w4"]);
    expect(a.folded("entry-a")).toEqual(["w4"]);
    expect(other.folded("entry-other")).toEqual(["w4"]);
    expect(mark).toEqual({ place: "me@box:22 default", pending: true, meeting: "folded" });
    expect(a.asked.map((write) => write.intent)).toEqual(["meeting-folded"]);
  });

  it("the same across a write that failed and a relaunch: the fields it brought are kept with the mark", async () => {
    const { machine, other, a } = await meeting({ order: [], folded: ["w1"] }, { order: placed(["w3", "w2"]), folded: [] });
    machine.fail("replace ", new Error("Disk full"));
    await a.gather();
    expect(machine.sidebarWrites).toBe(0);
    expect(a.sync.mark("entry-a")).toMatchObject({ pending: true });
    const storage = new Map(a.storage);
    a.close();
    other.toggle("entry-other", "w1");
    await other.gather();
    expect(machine.sidebarWrites).toBe(1);
    const reopened = app(storage);
    const kept = reopened.sync.mark("entry-a");
    expect(reopened.folded("entry-a")).toEqual(["w1"]);
    reopened.add(machine, { id: "entry-a", relay: true });
    await reopened.connect("entry-a");
    await reopened.gather();
    await settle();
    expect(machine.sidebarWrites).toBe(2);
    expect(machine.json()).toEqual({ version: 1, sessions: { default: { order: placed(["w3", "w2"]), folded: [] } } });
    expect(reopened.folded("entry-a")).toEqual([]);
    expect(other.folded("entry-other")).toEqual([]);
    expect(other.order("entry-other")).toEqual(["w3", "w2", "w1", "w4"]);
    // The mark kept across the relaunch named the field it brought.
    expect(kept).toEqual({ place: "me@box:22 default", pending: true, meeting: "order" });
  });
});

describe("a saved machine edited to another Herdr session", () => {
  // The window keeps the order and folds by the entry's id, the mark by place: after an edit the arrangement it
  // kept is the old place's. The new place's is the file's (none there: Herdr's order, nothing folded).
  const start = fileOf({ default: { order: placed(["w3", "w1"]), folded: ["w1"] } });

  /** One entry that met `file` at session "default", then (after `meanwhile`) edited to session "work". */
  async function edited(file: string, meanwhile: (a: MacApp) => Promise<void> = async () => undefined) {
    const machine = new SharedMachine();
    machine.addFile(sidebarPath, file);
    const a = app();
    a.add(machine, { id: "entry", relay: true });
    await a.connect("entry");
    expect(a.order("entry")).toEqual(["w3", "w1", "w2", "w4"]);
    expect(a.folded("entry")).toEqual(["w1"]);
    await meanwhile(a);
    a.registry.remove("entry");
    await settle();
    a.add(machine, { id: "entry", relay: true, session: "work" });
    await a.connect("entry");
    await a.gather();
    return { machine, a };
  }

  it("to a session with no entry in the file: Herdr's order, nothing folded, no rename, the old entry untouched", async () => {
    const { machine, a } = await edited(start);
    expect(a.order("entry")).toEqual(["w1", "w2", "w3", "w4"]);
    expect(a.folded("entry")).toEqual([]);
    expect(machine.sidebarWrites).toBe(0);
    expect(machine.text(sidebarPath)).toBe(start);
    expect(a.asked).toEqual([]);
    expect(a.sync.mark("entry")).toEqual({ place: "me@box:22 work", pending: false });
  });

  it("to a session with an entry: that entry is shown, and none of the old session's folds goes in beside its order", async () => {
    const file = fileOf({ default: { order: placed(["w3", "w1"]), folded: ["w1"] }, work: { order: placed(["w4"]), folded: [] } });
    const { machine, a } = await edited(file);
    expect(a.order("entry")).toEqual(["w4", "w1", "w2", "w3"]);
    expect(a.folded("entry")).toEqual([]);
    expect(machine.sidebarWrites).toBe(0);
    expect(machine.text(sidebarPath)).toBe(file);
  });

  it("a change waiting for the old session is not written to the new one", async () => {
    const { machine, a } = await edited(start, async (before) => {
      await before.disconnect("entry");
      before.move("entry", "w4", -1);
      expect(before.sync.mark("entry")).toEqual({ place: "me@box:22 default", pending: true });
    });
    expect(machine.sidebarWrites).toBe(0);
    expect(machine.text(sidebarPath)).toBe(start);
    expect(a.asked).toEqual([]);
    expect(a.order("entry")).toEqual(["w1", "w2", "w3", "w4"]);
    expect(a.sync.mark("entry")).toEqual({ place: "me@box:22 work", pending: false });
  });

  it("an arrangement kept with no mark at all (from before the file was shared) still goes in at the first meeting", async () => {
    const machine = new SharedMachine();
    machine.addFile(sidebarPath, start);
    const a = withOwn("entry", { order: placed(["w2", "w4"]), folded: ["w3"] });
    a.add(machine, { id: "entry", relay: true, session: "work" });
    await a.connect("entry");
    await a.gather();
    expect(machine.sidebarWrites).toBe(1);
    expect(machine.json()).toEqual({
      version: 1,
      sessions: { default: { order: placed(["w3", "w1"]), folded: ["w1"] }, work: { order: placed(["w2", "w4"]), folded: ["w3"] } },
    });
    expect(a.order("entry")).toEqual(["w2", "w4", "w1", "w3"]);
  });
});

describe("the same machine with its host name in other letter case", () => {
  // A host name's letter case does not make another machine: the saved machine edited from box.test to BOX.test
  // is the same place, and a change waiting there is written. Another login or session is another place.
  const start = fileOf({ default: { order: [], folded: [] } });

  /** An app that met the file at `address`, then moved w3 up while disconnected (waiting to be written). */
  async function movedOffline(address: string) {
    const machine = new SharedMachine();
    machine.addFile(sidebarPath, start);
    const a = app();
    a.add(machine, { id: "entry", relay: true, address });
    await a.connect("entry");
    await a.disconnect("entry");
    a.move("entry", "w3", -1);
    expect(a.order("entry")).toEqual(["w1", "w3", "w2", "w4"]);
    expect(a.sync.mark("entry")).toMatchObject({ pending: true });
    return { machine, a };
  }

  /** The saved machine edited (the same id) and connected again. */
  async function edited(a: MacApp, machine: SharedMachine, address: string, session = "default") {
    a.registry.remove("entry");
    a.add(machine, { id: "entry", relay: true, address, session });
    await a.connect("entry");
    await a.gather();
    await settle();
  }

  it("a move made while disconnected, the host name then edited to other letter case: the move is written at the connect and stays", async () => {
    const { machine, a } = await movedOffline("me@box.test:22");
    await edited(a, machine, "me@BOX.test:22");
    expect(a.order("entry")).toEqual(["w1", "w3", "w2", "w4"]);
    expect(machine.sidebarWrites).toBe(1);
    expect(machine.json()).toEqual({ version: 1, sessions: { default: a.arrangement("entry") } });
    expect(a.sync.mark("entry")).toEqual({ place: "me@box.test:22 default", pending: false });
  });

  it("a mark kept with the host name as typed before is this place's: a change waiting there is written at the connect", async () => {
    const machine = new SharedMachine();
    machine.addFile(sidebarPath, fileOf({ default: { order: placed(["w2", "w3"]), folded: ["w1"] } }));
    const own: SharedArrangement = { order: placed(["w4", "w1"]), folded: [] };
    const storage = new Map<string, string>([
      [foldKey, JSON.stringify(adoptArrangement(emptyFoldState, "entry", own))],
      [sharedMarksKey, JSON.stringify({ entry: { place: "me@BOX.test:22 default", pending: true } })],
    ]);
    const a = app(storage);
    a.add(machine, { id: "entry", relay: true, address: "me@box.test:22" });
    await a.connect("entry");
    await a.gather();
    await settle();
    expect(a.order("entry")).toEqual(["w4", "w1", "w2", "w3"]);
    expect(a.folded("entry")).toEqual([]);
    expect(machine.sidebarWrites).toBe(1);
    expect(machine.json()).toEqual({ version: 1, sessions: { default: own } });
    expect(a.sync.mark("entry")).toEqual({ place: "me@box.test:22 default", pending: false });
  });

  it("another login, or another session, is another place also with the host name in other letter case: the file's is taken, nothing written", async () => {
    const login = await movedOffline("me@box.test:22");
    await edited(login.a, login.machine, "Me@BOX.test:22");
    expect(login.a.order("entry")).toEqual(["w1", "w2", "w3", "w4"]);
    expect(login.machine.sidebarWrites).toBe(0);
    expect(login.a.sync.mark("entry")).toEqual({ place: "Me@box.test:22 default", pending: false });

    const session = await movedOffline("me@box.test:22");
    await edited(session.a, session.machine, "me@BOX.test:22", "work");
    expect(session.a.order("entry")).toEqual(["w1", "w2", "w3", "w4"]);
    expect(session.machine.sidebarWrites).toBe(0);
    expect(session.a.sync.mark("entry")).toEqual({ place: "me@box.test:22 work", pending: false });
  });
});

describe("the look at each snapshot, also with the relay's watch up", () => {
  // The watch call gives its handle before the relay has the file (it says nothing when it has it, and a refusal
  // comes later as the watch's end), so a change made in between is never signalled: the look at each snapshot
  // runs as it does without a watch and shows it. The watch only makes a change show sooner.
  const before = fileOf({ default: { order: placed(["w1", "w2"]), folded: [] } });
  const after = fileOf({ default: { order: placed(["w2", "w1"]), folded: [] } });
  const reads = (machine: SharedMachine) => machine.requests.filter((request) => request.startsWith("read ")).length;
  const lstats = (count: number) => Array.from({ length: count }, () => `lstat ${sidebarPath}`);

  /** One app on a machine over SFTP (no inode, whole seconds) with the relay. */
  async function connected(setUp: (machine: SharedMachine) => void = () => undefined) {
    expect(after.length).toBe(before.length);
    const machine = new SharedMachine();
    machine.inodes = false;
    machine.addFile(sidebarPath, before);
    setUp(machine);
    const a = app();
    a.add(machine, { id: "entry-a", relay: true });
    await a.connect("entry-a");
    expect(a.order("entry-a")).toEqual(["w1", "w2", "w3", "w4"]);
    return { machine, a };
  }

  /** A gate held until `release`. */
  function gate(): { promise: Promise<void>; release: () => void } {
    let release!: () => void;
    const promise = new Promise<void>((done) => {
      release = done;
    });
    return { promise, release };
  }

  it("a rename of a later second after the handle came back and before the relay has the file shows at the next look", async () => {
    const held = gate();
    const { machine, a } = await connected((m) => {
      m.registerGate = held.promise;
    });
    // The first read is done and the watch's handle is in; the relay does not have the file yet.
    expect(machine.watchAsks).toBe(1);
    expect(machine.watches.size).toBe(0);
    expect(reads(machine)).toBe(1);
    machine.requests.length = 0;
    machine.clock += 1_000;
    machine.put(after);
    machine.registerGate = null;
    held.release();
    await settle();
    expect(machine.watches.size).toBe(1);
    // No signal for it, and nothing read until the look.
    expect(a.order("entry-a")).toEqual(["w1", "w2", "w3", "w4"]);
    expect(machine.requests).toEqual([]);
    await a.poll("entry-a");
    expect(a.order("entry-a")).toEqual(["w2", "w1", "w3", "w4"]);
    // The look's lstat, then the read (the read's own lstat of the file, the bounded read).
    expect(machine.requests).toEqual([...lstats(2), `read ${sidebarPath}`]);
    expect(machine.watchAsks).toBe(1);
    expect(a.asked).toEqual([]);
  });

  it("a relay that refuses every watch after giving its handle: ten looks at an unchanged file read nothing and ask once each", async () => {
    const { machine, a } = await connected((m) => {
      m.refusing = true;
    });
    // The first read asked once; the refusal asks for nothing more by itself.
    await settle();
    expect(machine.watchAsks).toBe(1);
    expect(reads(machine)).toBe(1);
    machine.requests.length = 0;
    for (let look = 0; look < 10; look += 1) await a.poll("entry-a");
    expect(machine.requests).toEqual(lstats(10));
    expect(reads(machine)).toBe(0);
    expect(machine.watchAsks).toBe(11);
    expect(a.asked).toEqual([]);
  });

  it("the watch up and nothing changed: each look is one lstat and no read", async () => {
    const { machine, a } = await connected();
    expect(machine.watches.size).toBe(1);
    machine.requests.length = 0;
    for (let look = 0; look < 3; look += 1) await a.poll("entry-a");
    expect(machine.requests).toEqual(lstats(3));
    expect(machine.watchAsks).toBe(1);
  });

  it("the watch up and a signal: one read, and the next look reads nothing", async () => {
    const { machine, a } = await connected();
    machine.requests.length = 0;
    machine.clock += 1_000;
    machine.put(after);
    await settle();
    expect(a.order("entry-a")).toEqual(["w2", "w1", "w3", "w4"]);
    expect(machine.requests).toEqual([...lstats(2), `read ${sidebarPath}`]);
    await a.poll("entry-a");
    expect(machine.requests).toEqual([...lstats(2), `read ${sidebarPath}`, `lstat ${sidebarPath}`]);
  });

  it("a watch that ended is asked for again by the next look only, and a rename before the relay has it shows at the look after", async () => {
    const { machine, a } = await connected();
    const [watch] = [...machine.watches];
    machine.watches.clear();
    watch!.sink.ended();
    await settle();
    expect(machine.watchAsks).toBe(1);
    const held = gate();
    machine.registerGate = held.promise;
    await a.poll("entry-a");
    expect(machine.watchAsks).toBe(2);
    machine.clock += 1_000;
    machine.put(after);
    machine.registerGate = null;
    held.release();
    await settle();
    expect(a.order("entry-a")).toEqual(["w1", "w2", "w3", "w4"]);
    await a.poll("entry-a");
    expect(a.order("entry-a")).toEqual(["w2", "w1", "w3", "w4"]);
    expect(machine.watchAsks).toBe(2);
  });
});

describe("what stays as it was", () => {
  it("the first snapshot and the first draw never wait for the file", async () => {
    const machine = new SharedMachine();
    machine.addFile(sidebarPath, fileOf({ default: { order: placed(["w4"]), folded: [] } }));
    const own: SidebarFoldState = adoptArrangement(emptyFoldState, "entry-a", { order: placed(["w3"]), folded: [] });
    const a = app(new Map([[foldKey, JSON.stringify(own)]]));
    a.add(machine, { id: "entry-a", relay: true });
    // The window's own arrangement before anything is read.
    expect(a.arrangement("entry-a").order.map((entry) => entry.id)).toEqual(["w3"]);
    await settle(5);
    a.links.get("entry-a")!.connected = true;
    await a.registry.refresh("entry-a");
    // The snapshot landed; no file call was made in front of it.
    expect(a.host("entry-a").state).toBe("connected");
    expect(machine.requests).toEqual([]);
    expect(a.order("entry-a")).toEqual(["w3", "w1", "w2", "w4"]);
    await settle();
    expect(a.order("entry-a")).toEqual(["w4", "w1", "w2", "w3"]);
  });

  it("a window that closes and opens again takes the last read, not an older one", async () => {
    const { a, b } = await pair(fileOf({ default: { order: [], folded: [] } }));
    a.toggle("entry-a", "w3");
    await a.gather();
    await settle();
    a.reopenWindow();
    await settle();
    expect(a.folded("entry-a")).toEqual(["w3"]);
    expect(b.folded("entry-b")).toEqual(["w3"]);
  });
});
