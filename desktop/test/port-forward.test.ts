// Port forwards to another machine's loopback (src/main/herdr/port-forward.ts)
// and where a clicked link opens (src/main/link-router.ts). No SSH connection
// is made: the "machine" is a TCP server on this Mac's loopback, reached by a
// fake client whose channels are plain local connections, so the real
// listeners, binds, pipes and half-closes are what the tests see.

import { EventEmitter } from "node:events";
import net, { type AddressInfo, type Server, type Socket } from "node:net";
import { PassThrough, type Duplex } from "node:stream";
import type { Client, ConnectConfig } from "ssh2";

import { afterEach, describe, expect, it, vi } from "vitest";

const registered = vi.hoisted(() => ({
  on: new Map<string, (...args: unknown[]) => unknown>(),
  handle: new Map<string, (...args: unknown[]) => unknown>(),
}));
vi.mock("electron", () => ({
  ipcMain: {
    handle: (channel: string, listener: (...args: unknown[]) => unknown) => registered.handle.set(channel, listener),
    on: (channel: string, listener: (...args: unknown[]) => unknown) => registered.on.set(channel, listener),
  },
}));

const {
  PortForwardError,
  PortForwardManager,
  channelOpenReason,
  sshForwardClient,
} = await import("../src/main/herdr/port-forward");
const { connectSsh } = await import("../src/main/herdr/ssh");
const { MemoryPinStore, PinningHostKeyPolicy, sshHostKeyFingerprintSHA256 } = await import("../src/main/herdr/host-key-pinning");
type ForwardClient = import("../src/main/herdr/port-forward").ForwardClient;
type RemoteLoopback = import("../src/main/herdr/port-forward").RemoteLoopback;
const { routeLink } = await import("../src/main/link-router");
const { linkContext, registerIpc } = await import("../src/main/ipc");
const { APP_ORIGIN } = await import("../src/main/protocol");
const { IPC } = await import("../src/shared/ipc-contract");
const { openLink } = await import("../src/renderer/open-link");
const { osc8Provider, routeOsc8Links } = await import("../src/renderer/terminal/terminal-links");
const { portForwardToastText } = await import("../src/renderer/ports/PortForwardToast");

// MARK: - helpers

const cleanups: (() => void | Promise<void>)[] = [];
afterEach(async () => {
  while (cleanups.length > 0) await cleanups.pop()!();
});

function listen(server: Server, host: string, port: number): Promise<number> {
  return new Promise((resolve, reject) => {
    server.once("error", reject);
    server.listen({ host, port, exclusive: true }, () => resolve((server.address() as AddressInfo).port));
  });
}

function closed(server: Server): Promise<void> {
  return new Promise((resolve) => server.close(() => resolve()));
}

/** A port free right now on 127.0.0.1 and ::1 (bound and let go). */
async function freePort(): Promise<number> {
  for (;;) {
    const probe = net.createServer();
    const port = await listen(probe, "127.0.0.1", 0);
    await closed(probe);
    const twin = net.createServer();
    try {
      await listen(twin, "::1", port);
      await closed(twin);
      return port;
    } catch (error) {
      if ((error as { code?: string }).code !== "EADDRINUSE") return port;
    }
  }
}

/** The "remote" dev server: answers each chunk with "echo:<chunk>"; after the client's end, "got:<all>" then its own end. */
async function remoteServer(): Promise<{ port: number; connections: () => number }> {
  let count = 0;
  const sockets = new Set<Socket>();
  const server = net.createServer({ allowHalfOpen: true }, (socket) => {
    count += 1;
    sockets.add(socket);
    let all = "";
    socket.on("data", (chunk: Buffer) => {
      all += chunk.toString();
      socket.write(`echo:${chunk.toString()}`);
    });
    socket.on("end", () => socket.end(`got:${all}`));
    socket.on("error", () => undefined);
    socket.on("close", () => sockets.delete(socket));
  });
  const port = await listen(server, "127.0.0.1", 0);
  cleanups.push(async () => {
    for (const socket of sockets) socket.destroy();
    await closed(server);
  });
  return { port, connections: () => count };
}

interface FakeMachine {
  readonly client: ForwardClient;
  readonly dials: { dst: RemoteLoopback; dstPort: number }[];
  closedCount: number;
  /** Families the machine says nothing listens on (reason 2). */
  refuse: Set<RemoteLoopback>;
  /** The machine's sshd refuses forwarding (reason 1). */
  prohibited: boolean;
  /** The next dial throws as ssh2 does once its connection is gone (no reason). */
  goneOnce: boolean;
  /** The next dial waits for this, then fails as a gone connection does (null: none). */
  goneAfter: Promise<void> | null;
  /** The next dial never answers. */
  silentOnce: boolean;
  /** The next dial waits for this, then goes on as usual (null: none). */
  holdOnce: Promise<void> | null;
}

/** A fake SSH client whose channels connect to `target` on this Mac's loopback. */
function fakeMachine(target: number): FakeMachine {
  const listeners: (() => void)[] = [];
  const machine: FakeMachine = {
    dials: [],
    closedCount: 0,
    refuse: new Set(),
    prohibited: false,
    goneOnce: false,
    goneAfter: null,
    silentOnce: false,
    holdOnce: null,
    client: {
      forwardOut: (_srcIP, _srcPort, dst, dstPort) => {
        machine.dials.push({ dst, dstPort });
        if (machine.silentOnce) {
          machine.silentOnce = false;
          return new Promise<Duplex>(() => undefined);
        }
        if (machine.holdOnce !== null) {
          const gate = machine.holdOnce;
          machine.holdOnce = null;
          return gate.then(() => machine.client.forwardOut(_srcIP, _srcPort, dst, dstPort)).then((stream) => {
            machine.dials.pop();
            return stream;
          });
        }
        if (machine.goneAfter !== null) {
          const gate = machine.goneAfter;
          machine.goneAfter = null;
          return gate.then(() => Promise.reject(new Error("Not connected")));
        }
        if (machine.goneOnce) {
          machine.goneOnce = false;
          return Promise.reject(new Error("Not connected"));
        }
        if (machine.prohibited) return Promise.reject(Object.assign(new Error("(SSH) Channel open failure: administratively prohibited"), { reason: 1 }));
        if (machine.refuse.has(dst)) return Promise.reject(Object.assign(new Error("(SSH) Channel open failure: Connection refused"), { reason: 2 }));
        return new Promise<Duplex>((resolve, reject) => {
          const socket = net.connect({ host: "127.0.0.1", port: target, allowHalfOpen: true }, () => resolve(socket));
          socket.once("error", reject);
        });
      },
      close: () => {
        machine.closedCount += 1;
        for (const listener of listeners.splice(0)) listener();
      },
      onClose: (listener) => listeners.push(listener),
    },
  };
  return machine;
}

function manager(machine: FakeMachine | ((hostId: string) => FakeMachine), extra: Partial<ConstructorParameters<typeof PortForwardManager>[0]> = {}) {
  let opened = 0;
  const forwards = new PortForwardManager({
    openClient: async (hostId) => {
      opened += 1;
      return (typeof machine === "function" ? machine(hostId) : machine).client;
    },
    hostLabel: (hostId) => (hostId === "h1" ? "mini" : hostId),
    ipv6: false,
    ...extra,
  });
  cleanups.push(() => forwards.stopAll());
  return { forwards, opened: () => opened };
}

/** Connects to host:port, writes `payload`, optionally ends; resolves with everything read until the far end ends. */
function exchange(port: number, payload: string, options: { end?: boolean; host?: string; until?: string } = {}): Promise<string> {
  return new Promise((resolve, reject) => {
    let got = "";
    const socket = net.connect({ host: options.host ?? "127.0.0.1", port, allowHalfOpen: true }, () => {
      socket.write(payload);
      if (options.end === true) socket.end();
    });
    socket.on("data", (chunk: Buffer) => {
      got += chunk.toString();
      if (options.until !== undefined && got.includes(options.until)) {
        socket.destroy();
        resolve(got);
      }
    });
    socket.on("end", () => {
      socket.end();
      resolve(got);
    });
    socket.on("close", () => resolve(got));
    socket.on("error", reject);
  });
}

function refusedAt(port: number, host = "127.0.0.1"): Promise<boolean> {
  return new Promise((resolve) => {
    const socket = net.connect({ host, port });
    socket.once("connect", () => {
      socket.destroy();
      resolve(false);
    });
    socket.once("error", () => resolve(true));
  });
}

const until = async (check: () => boolean, ms = 2_000): Promise<void> => {
  const end = Date.now() + ms;
  while (!check()) {
    if (Date.now() > end) throw new Error("timed out waiting");
    await new Promise((resolve) => setTimeout(resolve, 10));
  }
};

// MARK: - the forward

describe("a port forward's listener", () => {
  it("listens on the same port as the remote one when it is free here, and carries bytes both ways", async () => {
    const remote = await remoteServer();
    const port = await freePort();
    const { forwards } = manager(fakeMachine(remote.port));
    const forward = await forwards.ensure("h1", port);
    expect(forward).toMatchObject({ hostId: "h1", hostLabel: "mini", remotePort: port, localPort: port, samePort: true });
    expect(await exchange(port, "hello", { until: "echo:hello" })).toContain("echo:hello");
  });

  it("falls back to an ephemeral port when the port is already taken on this Mac", async () => {
    const remote = await remoteServer();
    const port = await freePort();
    const occupant = net.createServer((socket) => {
      socket.on("error", () => undefined);
      socket.end("local app");
    });
    await listen(occupant, "127.0.0.1", port);
    cleanups.push(() => closed(occupant));
    const { forwards } = manager(fakeMachine(remote.port));
    const forward = await forwards.ensure("h1", port);
    expect(forward.samePort).toBe(false);
    expect(forward.localPort).not.toBe(port);
    expect(await exchange(forward.localPort, "x", { until: "echo:x" })).toContain("echo:x");
    // The local app on the port is untouched.
    expect(await exchange(port, "", {})).toBe("local app");
  });

  it("falls back when the same-port bind itself is refused (busy, but nothing answered the check)", async () => {
    const remote = await remoteServer();
    const port = await freePort();
    const occupant = net.createServer((socket) => socket.on("error", () => undefined));
    await listen(occupant, "127.0.0.1", port);
    cleanups.push(() => closed(occupant));
    const { forwards } = manager(fakeMachine(remote.port), { listener: { answersLocally: async () => false } });
    const forward = await forwards.ensure("h1", port);
    expect(forward.samePort).toBe(false);
    expect(await exchange(forward.localPort, "y", { until: "echo:y" })).toContain("echo:y");
  });

  it("goes ephemeral when ::1 at the port is held here (localhost would reach that server first)", async () => {
    const remote = await remoteServer();
    const port = await freePort();
    // ::1 at the remote port is held by another local server; elsewhere this stand-in Mac has no ::1.
    const busyOnSamePort = async (server: Server, host: "127.0.0.1" | "::1", at: number): Promise<void> => {
      if (host === "::1") throw Object.assign(new Error("listen"), { code: at === port ? "EADDRINUSE" : "EADDRNOTAVAIL" });
      await listen(server, host, at);
    };
    const { forwards } = manager(fakeMachine(remote.port), { ipv6: true, listener: { listen: busyOnSamePort, answersLocally: async () => false } });
    const forward = await forwards.ensure("h1", port);
    expect(forward.samePort).toBe(false);
    expect(forward.localPort).not.toBe(port);
    expect(await refusedAt(port)).toBe(true);
  });

  it("keeps the same port with 127.0.0.1 alone when this Mac has no IPv6 loopback", async () => {
    const remote = await remoteServer();
    const port = await freePort();
    const noIpv6 = async (server: Server, host: "127.0.0.1" | "::1", at: number): Promise<void> => {
      if (host === "::1") throw Object.assign(new Error("listen EADDRNOTAVAIL"), { code: "EADDRNOTAVAIL" });
      await listen(server, host, at);
    };
    const { forwards } = manager(fakeMachine(remote.port), { ipv6: true, listener: { listen: noIpv6, answersLocally: async () => false } });
    const forward = await forwards.ensure("h1", port);
    expect(forward).toMatchObject({ localPort: port, samePort: true });
  });

  it("twins on ::1 at the same port where this Mac has IPv6 loopback", async () => {
    const remote = await remoteServer();
    const port = await freePort();
    const { forwards } = manager(fakeMachine(remote.port), { ipv6: true });
    const forward = await forwards.ensure("h1", port);
    expect(forward.samePort).toBe(true);
    const v6 = await exchange(port, "six", { host: "::1", until: "echo:six" }).catch(() => null);
    // Some machines have no ::1; when it binds, it carries bytes like 127.0.0.1.
    if (v6 !== null) expect(v6).toContain("echo:six");
  });

  it("passes a half-close through: the browser's end reaches the machine and its whole reply still comes back", async () => {
    const remote = await remoteServer();
    const port = await freePort();
    const { forwards } = manager(fakeMachine(remote.port));
    await forwards.ensure("h1", port);
    const reply = await exchange(port, "body", { end: true });
    expect(reply).toContain("echo:body");
    expect(reply).toContain("got:body");
  });
});

describe("a forward's channels", () => {
  it("dials the machine's 127.0.0.1 and falls back to ::1 when it refuses, then tries ::1 first", async () => {
    const remote = await remoteServer();
    const machine = fakeMachine(remote.port);
    machine.refuse.add("127.0.0.1");
    const port = await freePort();
    const { forwards } = manager(machine);
    await forwards.ensure("h1", port);
    // The check before listening: 127.0.0.1 refused, ::1 answered.
    expect(machine.dials).toEqual([
      { dst: "127.0.0.1", dstPort: port },
      { dst: "::1", dstPort: port },
    ]);
    machine.dials.length = 0;
    expect(await exchange(port, "v6", { until: "echo:v6" })).toContain("echo:v6");
    expect(machine.dials).toEqual([{ dst: "::1", dstPort: port }]);
  });

  it("never names a host from the link: every channel goes to the machine's own loopback", async () => {
    const remote = await remoteServer();
    const machine = fakeMachine(remote.port);
    const { forwards } = manager(machine);
    const port = await freePort();
    await forwards.ensure("h1", port);
    await exchange(port, "a", { until: "echo:a" });
    expect(machine.dials.every((dial) => dial.dst === "127.0.0.1" || dial.dst === "::1")).toBe(true);
  });

  it("says when the machine's sshd does not allow forwarding, and listens on nothing", async () => {
    const machine = fakeMachine(1);
    machine.prohibited = true;
    const { forwards } = manager(machine);
    const port = await freePort();
    const error = await forwards.ensure("h1", port).catch((failure: unknown) => failure);
    expect(error).toBeInstanceOf(PortForwardError);
    expect((error as InstanceType<typeof PortForwardError>).failure).toBe("forwarding-refused");
    expect((error as Error).message).toContain("AllowTcpForwarding");
    expect(forwards.list()).toEqual([]);
    expect(await refusedAt(port)).toBe(true);
  });

  it("says when nothing listens on the port on either loopback", async () => {
    const machine = fakeMachine(1);
    machine.refuse = new Set(["127.0.0.1", "::1"]);
    const { forwards } = manager(machine);
    const error = await forwards.ensure("h1", 5173).catch((failure: unknown) => failure);
    expect((error as InstanceType<typeof PortForwardError>).failure).toBe("nothing-listening");
    expect((error as Error).message).toBe("Nothing is listening on port 5173 on mini.");
  });

  it("says when the machine cannot be reached", async () => {
    const forwards = new PortForwardManager({
      openClient: async () => {
        throw new Error("the connection closed");
      },
      hostLabel: () => "mini",
      ipv6: false,
    });
    const error = await forwards.ensure("h1", 3000).catch((failure: unknown) => failure);
    expect((error as InstanceType<typeof PortForwardError>).failure).toBe("offline");
    expect((error as Error).message).toBe("Could not reach mini: the connection closed");
  });

  it("opens the client again once when the held one has gone", async () => {
    const remote = await remoteServer();
    const machine = fakeMachine(remote.port);
    const { forwards, opened } = manager(machine);
    const port = await freePort();
    await forwards.ensure("h1", port);
    expect(opened()).toBe(1);
    machine.goneOnce = true;
    expect(await exchange(port, "again", { until: "echo:again" })).toContain("echo:again");
    expect(opened()).toBe(2);
    expect(machine.closedCount).toBe(1);
  });

  it("closes connections beyond the cap at once", async () => {
    const remote = await remoteServer();
    const { forwards } = manager(fakeMachine(remote.port), { maxConnections: 1 });
    const port = await freePort();
    await forwards.ensure("h1", port);
    const first = net.connect({ host: "127.0.0.1", port });
    first.on("error", () => undefined);
    cleanups.push(() => void first.destroy());
    await new Promise((resolve) => first.once("connect", resolve));
    await until(() => forwards.find("h1", port)?.sockets === 1);
    // Closed at once: nothing comes back (a reset or an empty end).
    const second = await exchange(port, "over", {}).catch(() => "");
    expect(second).toBe("");
    expect(forwards.find("h1", port)?.sockets).toBe(1);
  });

  it("reads ssh2's open-failure reason", () => {
    expect(channelOpenReason(Object.assign(new Error("x"), { reason: 2 }))).toBe(2);
    expect(channelOpenReason(new Error("Not connected"))).toBeNull();
    expect(channelOpenReason(null)).toBeNull();
  });

  it("adapts ssh2's client: a callback error rejects, a thrown one too", async () => {
    const calls: unknown[][] = [];
    const fakeSsh = {
      forwardOut: (...args: unknown[]) => {
        calls.push(args.slice(0, 4));
        const callback = args[4] as (error: Error | undefined, channel?: unknown) => void;
        callback(Object.assign(new Error("refused"), { reason: 2 }));
      },
      end: vi.fn(),
      once: vi.fn(),
    };
    const client = sshForwardClient(fakeSsh as never);
    await expect(client.forwardOut("127.0.0.1", 0, "::1", 80)).rejects.toMatchObject({ reason: 2 });
    expect(calls).toEqual([["127.0.0.1", 0, "::1", 80]]);
    const throwing = sshForwardClient({ forwardOut: () => { throw new Error("Not connected"); }, end: vi.fn(), once: vi.fn() } as never);
    await expect(throwing.forwardOut("127.0.0.1", 0, "127.0.0.1", 80)).rejects.toThrow("Not connected");
    client.close();
    expect(fakeSsh.end).toHaveBeenCalled();
  });
});

describe("the forwards kept", () => {
  it("dedupes: one start for concurrent asks, the live forward after", async () => {
    const remote = await remoteServer();
    const { forwards, opened } = manager(fakeMachine(remote.port));
    const port = await freePort();
    const [a, b] = await Promise.all([forwards.ensure("h1", port), forwards.ensure("h1", port)]);
    expect(a).toEqual(b);
    const c = await forwards.ensure("h1", port);
    expect(c.localPort).toBe(a.localPort);
    expect(opened()).toBe(1);
    expect(forwards.list()).toHaveLength(1);
  });

  it("gives a second machine on the same port an ephemeral port of its own", async () => {
    const remote = await remoteServer();
    const machines = new Map<string, FakeMachine>();
    const { forwards } = manager((hostId) => machines.get(hostId) ?? machines.set(hostId, fakeMachine(remote.port)).get(hostId)!);
    const port = await freePort();
    const first = await forwards.ensure("h1", port);
    const second = await forwards.ensure("h2", port);
    expect(first.localPort).toBe(port);
    expect(second.localPort).not.toBe(port);
    expect(forwards.list().map((each) => each.hostId)).toEqual(["h1", "h2"]);
  });

  it("Stop closes the listener and its connections, and the machine's client when it was the last", async () => {
    const remote = await remoteServer();
    const machine = fakeMachine(remote.port);
    const changes: number[] = [];
    const { forwards } = manager(machine, { changed: (list) => changes.push(list.length) });
    const port = await freePort();
    await forwards.ensure("h1", port);
    const open = net.connect({ host: "127.0.0.1", port });
    open.on("error", () => undefined);
    await new Promise((resolve) => open.once("connect", resolve));
    await until(() => forwards.find("h1", port)?.sockets === 1);
    const gone = new Promise((resolve) => open.once("close", resolve));
    expect(forwards.stop("h1", port)).toBe(true);
    await gone;
    expect(await refusedAt(port)).toBe(true);
    expect(forwards.list()).toEqual([]);
    await until(() => machine.closedCount === 1);
    expect(forwards.stop("h1", port)).toBe(false);
    expect(changes.at(-1)).toBe(0);
  });

  it("stopHost ends that machine's forwards only, and a start still on its way", async () => {
    const remote = await remoteServer();
    const machines = new Map<string, FakeMachine>();
    const { forwards } = manager((hostId) => machines.get(hostId) ?? machines.set(hostId, fakeMachine(remote.port)).get(hostId)!);
    const [p1, p2] = [await freePort(), await freePort()];
    await forwards.ensure("h1", p1);
    await forwards.ensure("h2", p2);
    forwards.stopHost("h1");
    expect(forwards.list().map((each) => each.hostId)).toEqual(["h2"]);
    expect(await refusedAt(p1)).toBe(true);
    const starting = forwards.ensure("h1", p1);
    forwards.stopHost("h1");
    await expect(starting).rejects.toMatchObject({ failure: "stopped" });
    expect(forwards.find("h1", p1)).toBeNull();
  });

  it("stopAll ends every forward", async () => {
    const remote = await remoteServer();
    const { forwards } = manager(() => fakeMachine(remote.port));
    const [p1, p2] = [await freePort(), await freePort()];
    await forwards.ensure("h1", p1);
    await forwards.ensure("h2", p2);
    forwards.stopAll();
    expect(forwards.list()).toEqual([]);
    expect(await refusedAt(p1)).toBe(true);
    expect(await refusedAt(p2)).toBe(true);
  });

  it("stops a forward that had no connection for the idle time", async () => {
    const remote = await remoteServer();
    let now = 1_000;
    const { forwards } = manager(fakeMachine(remote.port), { now: () => now, idleStopMs: 60_000 });
    const port = await freePort();
    await forwards.ensure("h1", port);
    await exchange(port, "z", { until: "echo:z" });
    await until(() => forwards.find("h1", port)?.sockets === 0);
    now += 59_999;
    expect(forwards.sweepIdle()).toBe(0);
    now += 1;
    expect(forwards.sweepIdle()).toBe(1);
    expect(forwards.list()).toEqual([]);
  });

  it("refuses a port that is not one", async () => {
    const { forwards } = manager(fakeMachine(1));
    await expect(forwards.ensure("h1", 0)).rejects.toBeInstanceOf(PortForwardError);
    await expect(forwards.ensure("h1", 70_000)).rejects.toBeInstanceOf(PortForwardError);
  });
});

describe("a forward's client is never left behind", () => {
  it("stopHost during a slow failing dial: no retry, no new client, the one opened is closed", async () => {
    const remote = await remoteServer();
    const machine = fakeMachine(remote.port);
    const { forwards, opened } = manager(machine);
    const info = await forwards.ensure("h1", remote.port);
    let release!: () => void;
    machine.goneAfter = new Promise((resolve) => (release = resolve));
    const page = exchange(info.localPort, "a").catch(() => "");
    await until(() => machine.dials.length === 2);
    forwards.stopHost("h1");
    release();
    await page;
    await new Promise((resolve) => setTimeout(resolve, 50));
    expect(machine.dials).toHaveLength(2);
    expect(opened()).toBe(1);
    expect(machine.closedCount).toBe(1);
    expect(forwards.list()).toEqual([]);
  });

  it("a late failure on a client that dropped never closes the newer one, and the retry uses it", async () => {
    const remote = await remoteServer();
    const machines: FakeMachine[] = [];
    const { forwards } = manager(() => {
      const machine = fakeMachine(remote.port);
      machines.push(machine);
      return machine;
    });
    const info = await forwards.ensure("h1", remote.port);
    let release!: () => void;
    machines[0]!.goneAfter = new Promise((resolve) => (release = resolve));
    const page = exchange(info.localPort, "a", { until: "echo:a" });
    await until(() => machines[0]!.dials.length === 2);
    // The first connection drops, and a second port of the machine opens a new client meanwhile.
    machines[0]!.client.close();
    const other = await remoteServer();
    await forwards.ensure("h1", other.port);
    expect(machines).toHaveLength(2);
    release();
    expect(await page).toBe("echo:a");
    expect(machines).toHaveLength(2);
    expect(machines[1]!.closedCount).toBe(0);
    expect(machines[1]!.dials).toHaveLength(2);
  });

  for (const [what, set] of [
    ["the sshd refuses forwarding", (machine: FakeMachine) => (machine.prohibited = true)],
    ["nothing listens on the port", (machine: FakeMachine) => machine.refuse.add("127.0.0.1").add("::1")],
  ] as const) {
    it(`a first dial that fails (${what}) closes the client it opened`, async () => {
      const machine = fakeMachine(1);
      set(machine);
      const { forwards, opened } = manager(machine);
      await expect(forwards.ensure("h1", 3000)).rejects.toBeInstanceOf(PortForwardError);
      await until(() => machine.closedCount === 1);
      expect(opened()).toBe(1);
      expect(forwards.list()).toEqual([]);
    });
  }

  it("a first dial that never answers fails at the dial timeout and closes its client", async () => {
    const machine = fakeMachine(1);
    machine.silentOnce = true;
    const { forwards, opened } = manager(machine, { dialTimeoutMs: 50 });
    const error = await forwards.ensure("h1", 3000).catch((caught: unknown) => caught);
    expect(error).toBeInstanceOf(PortForwardError);
    expect((error as InstanceType<typeof PortForwardError>).failure).toBe("offline");
    expect((error as Error).message).toBe("mini did not answer in time.");
    await until(() => machine.closedCount === 1);
    expect(opened()).toBe(1);
  });

  it("stopping one forward keeps the client while another port of the machine is still starting", async () => {
    const remote = await remoteServer();
    const machine = fakeMachine(remote.port);
    const { forwards, opened } = manager(machine);
    await forwards.ensure("h1", remote.port);
    let release!: () => void;
    machine.holdOnce = new Promise<void>((resolve) => (release = resolve));
    const other = await remoteServer();
    const starting = forwards.ensure("h1", other.port);
    forwards.stop("h1", remote.port);
    release();
    await starting;
    expect(machine.closedCount).toBe(0);
    expect(opened()).toBe(1);
  });
});

// MARK: - where a link opens

type Notice = import("../src/shared/ipc-contract").PortForwardNotice;
type HostKind = import("../src/shared/ipc-contract").HostKind;

function router(hosts: Record<string, HostKind>, ensure?: (hostId: string, port: number) => Promise<import("../src/shared/ipc-contract").PortForwardView>) {
  const opened: string[] = [];
  const notices: Notice[] = [];
  const asked: [string, number][] = [];
  const deps = {
    host: (hostId: string) => (hostId in hosts ? { kind: hosts[hostId]!, name: hostId === "h1" ? "mini" : hostId } : null),
    ensureForward: async (hostId: string, port: number) => {
      asked.push([hostId, port]);
      if (ensure !== undefined) return ensure(hostId, port);
      return { hostId, hostLabel: "mini", remotePort: port, localPort: port, samePort: true, sockets: 0 };
    },
    openExternal: (url: string) => opened.push(url),
    notify: (notice: Notice) => notices.push(notice),
  };
  return { deps, opened, notices, asked };
}

describe("host-aware link routing", () => {
  it("opens a non-loopback link as it is, wherever it was shown", async () => {
    const r = router({ h1: "ssh" });
    expect(await routeLink("https://example.invalid/docs", { hostId: "h1", source: "chat" }, r.deps)).toEqual({ kind: "direct", url: "https://example.invalid/docs" });
    expect(r.opened).toEqual(["https://example.invalid/docs"]);
    expect(r.asked).toEqual([]);
  });

  it("forwards another machine's localhost and opens the forwarded address, with the toast's notice", async () => {
    const r = router({ h1: "ssh" }, async (hostId, port) => ({ hostId, hostLabel: "mini", remotePort: port, localPort: 54_321, samePort: false, sockets: 0 }));
    const route = await routeLink("http://localhost:3000/app?x=1#y", { hostId: "h1", source: "terminal" }, r.deps);
    expect(route.kind).toBe("forwarded");
    expect(r.asked).toEqual([["h1", 3000]]);
    expect(r.opened).toEqual(["http://localhost:54321/app?x=1#y"]);
    expect(r.notices).toEqual([
      { kind: "forwarded", hostId: "h1", hostLabel: "mini", remotePort: 3000, localPort: 54_321, forwardedUrl: "http://localhost:54321/app?x=1#y" },
    ]);
    expect(portForwardToastText(r.notices[0]!)).toBe("Forwarded mini:3000 to localhost:54321");
  });

  it("forwards 127.0.0.1, [::1] and 0.0.0.0 links too, each to the right local address", async () => {
    const r = router({ h1: "ssh" });
    await routeLink("http://127.0.0.1:5173/", { hostId: "h1" }, r.deps);
    await routeLink("http://[::1]:8080/x", { hostId: "h1" }, r.deps);
    await routeLink("http://0.0.0.0:3000/", { hostId: "h1" }, r.deps);
    expect(r.opened).toEqual(["http://127.0.0.1:5173/", "http://[::1]:8080/x", "http://localhost:3000/"]);
  });

  it("reads a loopback form the platform normalizes (127.1) and still forwards it", async () => {
    const r = router({ h1: "ssh" });
    await routeLink("http://127.1:3000/", { hostId: "h1" }, r.deps);
    expect(r.asked).toEqual([["h1", 3000]]);
    expect(r.opened).toEqual(["http://127.0.0.1:3000/"]);
  });

  it("never opens another machine's loopback in a form it cannot forward", async () => {
    const r = router({ h1: "ssh" });
    const route = await routeLink("http://[::ffff:7f00:1]:3000/", { hostId: "h1" }, r.deps);
    expect(route.kind).toBe("failed");
    expect(r.opened).toEqual([]);
  });

  it("opens This Mac's and a demo machine's localhost as it is", async () => {
    const r = router({ "this-mac": "local", demo: "demo" });
    await routeLink("http://localhost:3000/", { hostId: "this-mac" }, r.deps);
    await routeLink("http://localhost:4000/", { hostId: "demo" }, r.deps);
    expect(r.opened).toEqual(["http://localhost:3000/", "http://localhost:4000/"]);
    expect(r.asked).toEqual([]);
  });

  it("does not open a localhost link with no machine, or an unknown one", async () => {
    const r = router({ h1: "ssh" });
    expect((await routeLink("http://localhost:3000/", {}, r.deps)).kind).toBe("failed");
    expect((await routeLink("http://localhost:3000/", { hostId: "gone" }, r.deps)).kind).toBe("failed");
    expect(r.opened).toEqual([]);
    expect(r.notices.map((notice) => notice.kind)).toEqual(["failed", "failed"]);
  });

  it("says why a forward failed and opens nothing", async () => {
    const r = router({ h1: "ssh" }, async () => {
      throw new PortForwardError("nothing-listening", "Nothing is listening on port 3000 on mini.");
    });
    expect(await routeLink("http://localhost:3000/", { hostId: "h1" }, r.deps)).toEqual({ kind: "failed", message: "Nothing is listening on port 3000 on mini." });
    expect(r.opened).toEqual([]);
    expect(r.notices).toEqual([{ kind: "failed", message: "Nothing is listening on port 3000 on mini." }]);
  });

  it("refuses what is not http or https", async () => {
    const r = router({ h1: "ssh" });
    for (const url of ["javascript:alert(1)", "file:///etc/passwd", "ssh://localhost:22"]) {
      expect(await routeLink(url, { hostId: "h1" }, r.deps)).toEqual({ kind: "refused" });
    }
    expect(r.opened).toEqual([]);
  });

  it("runs end to end over a real forward", async () => {
    const remote = await remoteServer();
    const port = await freePort();
    const { forwards } = manager(fakeMachine(remote.port));
    const r = router({ h1: "ssh" }, (hostId, remotePort) => forwards.ensure(hostId, remotePort));
    await routeLink(`http://localhost:${port}/`, { hostId: "h1", source: "chat" }, r.deps);
    expect(r.opened).toEqual([`http://localhost:${port}/`]);
    expect(await exchange(port, "GET", { until: "echo:GET" })).toContain("echo:GET");
    expect(remote.connections()).toBeGreaterThanOrEqual(2);
  });

  it("keeps IPv4 and IPv6 loopback forwards independent on the same remote port in both selection orders", async () => {
    const { parseListeners } = await import("../src/main/remote-ports");
    const { portEntries } = await import("../src/renderer/components/CommandPalette");
    const v4Server = await remoteServer();
    const v6Server = await remoteServer();

    const makeDualStackMachine = () => {
      const dials: { dst: RemoteLoopback; dstPort: number }[] = [];
      const listeners: (() => void)[] = [];
      const client: ForwardClient = {
        forwardOut: (_srcIP, _srcPort, dst, dstPort) => {
          dials.push({ dst, dstPort });
          const target = dst === "::1" ? v6Server.port : v4Server.port;
          return new Promise<Duplex>((resolve, reject) => {
            const socket = net.connect({ host: "127.0.0.1", port: target, allowHalfOpen: true }, () => resolve(socket));
            socket.once("error", reject);
          });
        },
        close: () => {
          for (const listener of listeners.splice(0)) listener();
        },
        onClose: (listener) => listeners.push(listener),
      };
      return { client, dials };
    };

    for (const order of [["v4-first", "alpha", "beta"], ["v6-first", "beta", "alpha"]] as const) {
      const port = await freePort();
      const ssOutput = [
        `LISTEN 0 128 127.0.0.1:${port} *:* users:(("alpha",pid=101,fd=9))`,
        `LISTEN 0 128 [::1]:${port} [::]:* users:(("beta",pid=202,fd=10))`,
      ].join("\n");
      const parsed = parseListeners(ssOutput);
      const entries = portEntries(parsed.map((p) => ({ ...p, hostId: "h1", hostName: "mini" })), ">ports");
      const byName = (name: string) => {
        const found = entries.find((entry) => entry.kind === "action" && entry.action.label.startsWith(`${name} `));
        if (found?.kind !== "action" || !found.action.portUrl) throw new Error(`missing ${name}`);
        return found.action.portUrl;
      };

      const machine = makeDualStackMachine();
      const forwards = new PortForwardManager({
        openClient: async () => machine.client,
        hostLabel: () => "mini",
        ipv6: false,
      });
      cleanups.push(() => forwards.stopAll());
      // Mirrors main.ts's 2-argument ensureForward wrapper.
      const r = router({ h1: "ssh" }, (hostId, remotePort) => forwards.ensure(hostId, remotePort));

      const firstUrl = byName(order[1]);
      const secondUrl = byName(order[2]);
      const firstRoute = await routeLink(firstUrl, { hostId: "h1" }, r.deps);
      expect(firstRoute.kind, order[0]).toBe("forwarded");
      expect(machine.dials, order[0]).toEqual([{ dst: order[1] === "alpha" ? "127.0.0.1" : "::1", dstPort: port }]);

      machine.dials.length = 0;
      const secondRoute = await routeLink(secondUrl, { hostId: "h1" }, r.deps);
      expect(secondRoute.kind, order[0]).toBe("forwarded");
      expect(machine.dials, order[0]).toEqual([{ dst: order[2] === "alpha" ? "127.0.0.1" : "::1", dstPort: port }]);

      if (firstRoute.kind !== "forwarded" || secondRoute.kind !== "forwarded") throw new Error("expected forwarded");
      expect(firstRoute.forward.localPort, order[0]).not.toBe(secondRoute.forward.localPort);

      machine.dials.length = 0;
      await exchange(firstRoute.forward.localPort, "one", { until: "echo:one" });
      await exchange(secondRoute.forward.localPort, "two", { until: "echo:two" });
      expect(machine.dials, order[0]).toEqual([
        { dst: order[1] === "alpha" ? "127.0.0.1" : "::1", dstPort: port },
        { dst: order[2] === "alpha" ? "127.0.0.1" : "::1", dstPort: port },
      ]);

      // Stopping without explicit family cleans up both family forwards for the port.
      expect(forwards.stop("h1", port)).toBe(true);
      expect(forwards.list()).toEqual([]);
    }
  });

  it("never silently falls back to the other loopback family when an explicit IPv4 or IPv6 address is requested", async () => {
    const remote = await remoteServer();
    const port = await freePort();
    const machine = fakeMachine(remote.port);
    machine.refuse.add("::1");
    const { forwards } = manager(machine);
    const r = router({ h1: "ssh" }, (hostId, remotePort) => forwards.ensure(hostId, remotePort));

    const v6 = await routeLink(`http://[::1]:${port}/`, { hostId: "h1" }, r.deps);
    expect(v6.kind).toBe("failed");
    expect(machine.dials).toEqual([{ dst: "::1", dstPort: port }]);

    // Unspecified localhost still falls back automatically across families.
    machine.dials.length = 0;
    machine.refuse.clear();
    machine.refuse.add("127.0.0.1");
    const auto = await routeLink(`http://localhost:${port}/`, { hostId: "h1" }, r.deps);
    expect(auto.kind).toBe("forwarded");
    expect(machine.dials).toEqual([
      { dst: "127.0.0.1", dstPort: port },
      { dst: "::1", dstPort: port },
    ]);
  });
});

describe("the link's way from the page to main", () => {
  it("the renderer sends the machine with a link", () => {
    const sent: unknown[][] = [];
    const bridge = { openLink: (...args: unknown[]) => void sent.push(args) };
    expect(openLink("http://localhost:3000/", { hostId: "h1", source: "terminal" }, bridge)).toBe(true);
    expect(openLink("https://example.invalid/", {}, bridge)).toBe(true);
    expect(sent).toEqual([["http://localhost:3000/", { hostId: "h1", source: "terminal" }], ["https://example.invalid/"]]);
  });

  it("main keeps only a well-formed context", () => {
    expect(linkContext({ hostId: "h1", source: "chat" })).toEqual({ hostId: "h1", source: "chat" });
    expect(linkContext({ hostId: "", source: "elsewhere" })).toEqual({});
    expect(linkContext({ hostId: 4 })).toEqual({});
    expect(linkContext("h1")).toEqual({});
    expect(linkContext(undefined)).toEqual({});
  });

  it("main's doors: open-link with its context, stop and list", async () => {
    registered.on.clear();
    registered.handle.clear();
    const opened: unknown[][] = [];
    const stopped: unknown[][] = [];
    registerIpc({
      hosts: { backend: () => null, list: () => [], refresh: async () => undefined },
      openLink: (url: string, context: unknown) => opened.push([url, context]),
      stopPortForward: (hostId: string, port: number) => {
        stopped.push([hostId, port]);
        return true;
      },
      listPortForwards: () => [{ hostId: "h1", hostLabel: "mini", remotePort: 3000, localPort: 3000, samePort: true, sockets: 0 }],
    } as never);
    const page = { senderFrame: { url: APP_ORIGIN }, sender: { id: 1 } };
    registered.on.get(IPC.openLink)!(page, "http://localhost:3000/", { hostId: "h1", source: "osc8" });
    registered.on.get(IPC.openLink)!(page, "http://localhost:3000/", { hostId: 7 });
    registered.on.get(IPC.openLink)!(page, "javascript:alert(1)", { hostId: "h1" });
    expect(opened).toEqual([
      ["http://localhost:3000/", { hostId: "h1", source: "osc8" }],
      ["http://localhost:3000/", {}],
    ]);
    expect(await registered.handle.get(IPC.portForwardStop)!(page, "h1", 3000)).toBe(true);
    await expect(Promise.resolve().then(() => registered.handle.get(IPC.portForwardStop)!(page, "h1", 0))).rejects.toThrow();
    expect(stopped).toEqual([["h1", 3000]]);
    expect(await registered.handle.get(IPC.portForwardList)!(page)).toHaveLength(1);
  });
});

describe("a terminal program's own hyperlinks (OSC 8)", () => {
  const link = (text: string) => ({
    text,
    range: { start: { x: 0, y: 0 }, end: { x: 5, y: 0 } },
    activate: () => {
      throw new Error("ghostty-web's window.open ran");
    },
  });

  it("open through the terminal's open on ⌘-click, never window.open", () => {
    const opened: string[] = [];
    const inner = { provideLinks: (_y: number, callback: (links: ReturnType<typeof link>[] | undefined) => void) => callback([link("http://localhost:3000/"), link("file:///etc/passwd")]) };
    const provider = osc8Provider(inner, (url) => opened.push(url), "MacIntel");
    let links: { activate(event: { metaKey: boolean; ctrlKey: boolean }): void }[] = [];
    provider.provideLinks(0, (found) => {
      links = found ?? [];
    });
    expect(links).toHaveLength(2);
    links[0]!.activate({ metaKey: false, ctrlKey: false });
    links[0]!.activate({ metaKey: true, ctrlKey: false });
    links[1]!.activate({ metaKey: true, ctrlKey: false });
    expect(opened).toEqual(["http://localhost:3000/"]);
  });

  it("route in place of ghostty-web's OSC 8 provider, the others kept", () => {
    class Osc8 {
      provideLinks(_y: number, callback: (links: unknown[] | undefined) => void): void {
        callback(undefined);
      }
    }
    const other = { provideLinks: () => undefined };
    const detector = { providers: [new Osc8(), other] as unknown[], invalidateCache: vi.fn() };
    const terminal = { linkDetector: detector };
    expect(routeOsc8Links(terminal, (provider) => provider instanceof Osc8, () => undefined)).toBe(true);
    expect(detector.providers[0]).not.toBeInstanceOf(Osc8);
    expect(detector.providers[1]).toBe(other);
    expect(detector.invalidateCache).toHaveBeenCalled();
    expect(routeOsc8Links({}, () => true, () => undefined)).toBe(false);
  });
});

describe("PortForwardManager ProxyJump cancellation", () => {
  it("aborts a pending bastion forwardOut synchronously on stopHost without creating target client, while a replacement survives", async () => {
    vi.stubEnv("SSH_AUTH_SOCK", "/fixture/agent");
    cleanups.push(() => { vi.unstubAllEnvs(); });

    const remote = await remoteServer();
    const policy = new PinningHostKeyPolicy(new MemoryPinStore());
    for (const [host, port] of [["bastion", 2222], ["target", 2022]] as const) {
      policy.trustNewKey(host, port, sshHostKeyFingerprintSHA256(Buffer.from(host)));
    }

    type ForwardReply = (error: Error | null, stream?: Duplex) => void;
    class JumpMockClient extends EventEmitter {
      options!: ConnectConfig;
      ended = false;
      destroyed = false;
      forwardReply?: ForwardReply;
      constructor(private readonly stallBastionForward: boolean) { super(); }
      connect(options: ConnectConfig) {
        this.options = options;
        const verify = options.hostVerifier as (key: Buffer) => boolean;
        if (!verify(Buffer.from(options.host!))) this.emit("error", new Error("bad key"));
        else this.emit("ready");
      }
      forwardOut(_srcIP: string, _srcPort: number, dstIP: string, dstPort: number, cb: ForwardReply) {
        if (this.options.host === "bastion") {
          if (this.stallBastionForward) {
            this.forwardReply = cb;
            return;
          }
          cb(null, new PassThrough());
          return;
        }
        // Target client dials the local test server.
        const socket = net.connect({ host: dstIP, port: dstPort });
        socket.once("connect", () => cb(null, socket));
        socket.once("error", (err) => cb(err));
      }
      destroy() {
        this.destroyed = true;
      }
      end() {
        this.ended = true;
        this.emit("close");
      }
    }

    const attempt1Clients: JumpMockClient[] = [];
    const attempt2Clients: JumpMockClient[] = [];
    let attempt = 0;

    const manager = new PortForwardManager({
      ipv6: false,
      openClient: async (_hostId, signal) => {
        attempt += 1;
        const isFirst = attempt === 1;
        const bucket = isFirst ? attempt1Clients : attempt2Clients;
        const client = await connectSsh(
          {
            host: "target",
            port: 2022,
            username: "dev",
            privateKeyPath: "",
            herdrSession: "default",
            auth: "password",
            secret: () => "pw",
            proxyJump: "ops@bastion:2222",
            signal,
          },
          policy,
          5_000,
          {
            localUsername: "local",
            makeClient: () => {
              const mock = new JumpMockClient(isFirst);
              bucket.push(mock);
              return mock as unknown as Client;
            },
          },
        );
        return sshForwardClient(client);
      },
    });
    cleanups.push(() => manager.stopAll());

    // Start first forward: pauses in bastion.forwardOut.
    const firstEnsure = manager.ensure("h1", remote.port).catch((err: unknown) => err);
    await new Promise((r) => setTimeout(r, 10));
    expect(attempt1Clients).toHaveLength(1);
    expect(attempt1Clients[0]?.options.host).toBe("bastion");
    expect(attempt1Clients[0]?.forwardReply).toBeDefined();

    // Stop host synchronously while bastion forwardOut is still pending.
    manager.stopHost("h1");
    expect(attempt1Clients[0]?.ended).toBe(true);
    expect(attempt1Clients[0]?.destroyed).toBe(true);

    // Start replacement immediately while attempt 1's late reply has not arrived yet.
    const secondEnsure = manager.ensure("h1", remote.port);

    // Deliver late bastion reply: late stream must be destroyed and NO target client created.
    const lateStream = new PassThrough();
    attempt1Clients[0]!.forwardReply!(null, lateStream);
    await new Promise((r) => setTimeout(r, 10));
    expect(lateStream.destroyed).toBe(true);
    expect(attempt1Clients).toHaveLength(1);

    const firstOutcome = await firstEnsure;
    expect(firstOutcome).toBeInstanceOf(PortForwardError);
    expect(firstOutcome).toMatchObject({ failure: "stopped" });

    // Replacement connection for the same host succeeds and survives intact after attempt 1 settles.
    const secondInfo = await secondEnsure;
    expect(secondInfo.hostId).toBe("h1");
    expect(secondInfo.remotePort).toBe(remote.port);
    expect(attempt2Clients).toHaveLength(2);
    expect(attempt2Clients[0]?.ended).toBe(false);
    expect(attempt2Clients[1]?.ended).toBe(false);
    expect(manager.find("h1", remote.port)).toEqual(secondInfo);
  });
});
