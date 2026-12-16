import { EventEmitter } from "node:events";
import { mkdtempSync, readFileSync } from "node:fs";
import { tmpdir, userInfo } from "node:os";
import { join } from "node:path";
import { PassThrough } from "node:stream";
import type { Client, ClientChannel, ConnectConfig } from "ssh2";
import { afterEach, beforeEach, expect, it, vi } from "vitest";
import { parseProxyJump } from "../src/shared/ssh-config-import";
import { SshHerdrTransport, SshTerminalSession, connectSsh, sshAuthOptions, type SshHostConfig } from "../src/main/herdr/ssh";
import { GenericSshPtySession, SshCommandPool } from "../src/main/backends/ssh-exec";
import { sshCoreLink } from "../src/main/herdr/core-ssh";
import { SshTranscriptReader } from "../src/main/chat/ssh-reader";
import { openSshEventStream } from "../src/main/herdr/events";
import { HostKeyRejectedError, MemoryPinStore, NewHostKeyError, PinningHostKeyPolicy, sshHostKeyFingerprintSHA256 } from "../src/main/herdr/host-key-pinning";
import { HostStore, SavedHosts, isCosmeticHostEdit, validateAddHost } from "../src/main/host-store";
import { SecretStore } from "../src/main/secret-store";
import { fakeCipher } from "./support/fake-cipher";

const request = { host: "target", port: 2022, username: "robin", name: "Box", herdrSession: "default", auth: "key" as const,
  keyPath: "", secret: "" };
const config = { ...request, privateKeyPath: "", secret: () => "target-only", auth: "password" as const, proxyJump: "ops@a:2222,b" };

beforeEach(() => { vi.stubEnv("SSH_AUTH_SOCK", "/fixture/agent"); });
afterEach(() => { vi.unstubAllEnvs(); vi.useRealTimers(); });

it("parses bounded hops, trims on save, rejects malformed requests", () => {
  expect(parseProxyJump("me@[::1]:2222,b")).toEqual([{ username: "me", host: "::1", port: 2222 }, { host: "b", port: 22 }]);
  for (const proxyJump of ["a,,b", "a b", "-a", "a;id", "a\n", "a:0", "x:65536", "$x", "a|b", "a,b,c,d,e,f", "user:pass@box"]) {
    expect(() => validateAddHost({ ...request, proxyJump, useSshAgent: true })).toThrow();
  }
});

it("persists agent and jump through a cosmetic edit, without a secret or key path", () => {
  const dir = mkdtempSync(join(tmpdir(), "adari-jump-"));
  const path = join(dir, "hosts.json");
  const book = new SavedHosts(new HostStore(path), new SecretStore(join(dir, "secrets.json"), fakeCipher()));
  const saved = book.add({ ...request, proxyJump: " a,b ", useSshAgent: true, secret: "not-saved" });
  const next = book.update({ ...request, name: "Renamed", id: saved.id, secret: null });
  expect(isCosmeticHostEdit(saved, next)).toBe(true);
  expect(book.settings(saved.id)).toMatchObject({ proxyJump: "a,b", useSshAgent: true, secretSaved: false });
  expect(new HostStore(path).load()[0]).toEqual(next);
  expect(readFileSync(path, "utf8")).not.toMatch(/not-saved|fixture\/agent/);
  expect(isCosmeticHostEdit(next, { ...next, proxyJump: "c" })).toBe(false);
  expect(book.update({ ...request, id: saved.id, proxyJump: "" }).proxyJump).toBeUndefined();
});

it("uses the local agent without reading secrets and fails closed if unavailable", () => {
  const read = vi.fn();
  const agent = { ...config, useSshAgent: true, secret: read };
  expect(sshAuthOptions(agent, read).connect).toEqual({ agent: "/fixture/agent" });
  expect(read).not.toHaveBeenCalled();
  vi.stubEnv("SSH_AUTH_SOCK", "");
  expect(() => sshAuthOptions(agent, read)).toThrow(/agent unavailable/);
});

type Forward = (error: Error | null, stream?: PassThrough) => void;
class MockClient extends EventEmitter {
  options!: ConnectConfig;
  ended = false;
  destination?: [string, number];
  stream = new PassThrough();
  reply?: Forward;
  constructor(readonly mode: string) { super(); }
  connect(options: ConnectConfig) {
    this.options = options;
    const verify = options.hostVerifier as (key: Buffer) => boolean;
    if (!verify(Buffer.from(options.host!))) this.emit("error", new Error("host verifier"));
    else this.emit("ready");
  }
  forwardOut(_src: string, _port: number, host: string, port: number, reply: Forward) {
    this.destination = [host, port];
    if (this.mode === "stall") this.reply = reply;
    else if (this.mode === "refuse") reply(new Error("refused"));
    else reply(null, this.stream);
  }
  end() { this.ended = true; }
}

function network(mode = "ready", signal?: AbortSignal) {
  const policy = new PinningHostKeyPolicy(new MemoryPinStore());
  const clients: MockClient[] = [];
  for (const [name, port] of [["a", 2222], ["b", 22], ["target", 2022]] as const) {
    if (mode === "ask" && name === "a") continue;
    const wire = Buffer.from(mode === "changed" && name === "b" ? "different" : name);
    policy.trustNewKey(name, port, sshHostKeyFingerprintSHA256(wire));
  }
  const pending = connectSsh(config, policy, 2000, { signal, makeClient: () => {
    const client = new MockClient(mode);
    clients.push(client);
    return client as unknown as Client;
  } });
  return { clients, pending };
}

it("verifies each hop, nests streams and only hands the target its password", async () => {
  const { clients, pending } = network();
  const target = await pending;
  expect(target).toBe(clients[2]);
  expect(clients.map((c) => c.destination)).toEqual([["b", 22], ["target", 2022], undefined]);
  expect(clients[0]?.options).toMatchObject({ username: "ops", agent: "/fixture/agent", authHandler: ["agent"] });
  expect(clients[1]?.options.username).toBe(userInfo().username);
  expect(clients.slice(0, 2).every((c) => !c.options.password && !c.options.agentForward)).toBe(true);
  expect(clients[1]?.options.sock).toBe(clients[0]?.stream);
  expect(clients[2]?.options.sock).toBe(clients[1]?.stream);
  expect(clients[2]?.options.password).toBe("target-only");
  clients[2]!.emit("close");
  expect(clients.every((c) => c.ended)).toBe(true);
  expect(clients.slice(0, 2).every((c) => c.stream.destroyed)).toBe(true);
});

it.each(["ask", "changed", "refuse"])("stops and cleans up on %s", async (mode) => {
  const { clients, pending } = network(mode);
  if (mode === "ask") await expect(pending).rejects.toBeInstanceOf(NewHostKeyError);
  if (mode === "changed") await expect(pending).rejects.toBeInstanceOf(HostKeyRejectedError);
  if (mode === "refuse") await expect(pending).rejects.toThrow(/refused/);
  expect(clients.length).toBeLessThan(3);
  expect(clients.every((c) => c.ended)).toBe(true);
});

it("destroys a late stream on abort, and ends the chain on a live hop error", async () => {
  const controller = new AbortController();
  const { clients, pending } = network("stall", controller.signal);
  await Promise.resolve();
  controller.abort();
  await expect(pending).rejects.toThrow(/cancelled/);
  const late = new PassThrough();
  clients[0]!.reply!(null, late);
  expect(late.destroyed).toBe(true);
  const live = network();
  await live.pending;
  live.clients[0]!.emit("error", new Error("gone"));
  expect(live.clients.every((c) => c.ended)).toBe(true);
});

it("bounds a stuck tunnel request", async () => {
  vi.useFakeTimers();
  const { clients, pending } = network("stall");
  const failed = expect(pending).rejects.toThrow(/in time/i);
  await vi.advanceTimersByTimeAsync(2000);
  await failed;
  expect(clients[0]?.ended).toBe(true);
});

/** Simulates an ssh2 Channel with a zero outgoing window and queued write: end() never emits finish/close. */
class ZeroWindowChannel extends EventEmitter {
  writableEnded = false;
  destroyed = false;
  closed = false;
  end() {
    this.writableEnded = true;
    // Deliberately does NOT emit "finish" or "close" (zero outgoing window stalls drain).
  }
  destroy() {
    this.destroyed = true;
    this.emit("close");
  }
  close() {
    this.closed = true;
  }
}

class TeardownMockClient extends EventEmitter {
  options!: ConnectConfig;
  ended = false;
  destroyed = false;
  _sock?: ZeroWindowChannel;
  stream = new ZeroWindowChannel();
  forwardReply?: (error: Error | null, stream?: ZeroWindowChannel) => void;
  execReply?: (error: Error | null, channel?: ClientChannel) => void;
  constructor(readonly mode: "ready" | "ready-keep-open" | "stall-forward" | "stall-exec" = "ready") { super(); }
  connect(options: ConnectConfig) {
    this.options = options;
    if (options.sock) this._sock = options.sock as unknown as ZeroWindowChannel;
    const verify = options.hostVerifier as (key: Buffer) => boolean;
    if (!verify(Buffer.from(options.host!))) this.emit("error", new Error("host verifier"));
    else this.emit("ready");
  }
  forwardOut(_src: string, _port: number, _host: string, _portDst: number, reply: (error: Error | null, stream?: ZeroWindowChannel) => void) {
    if (this.mode === "stall-forward") this.forwardReply = reply;
    else reply(null, this.stream);
  }
  exec(_cmd: string, optsOrCb: unknown, maybeCb?: (error: Error | null, channel?: ClientChannel) => void) {
    const cb = typeof optsOrCb === "function" ? (optsOrCb as (error: Error | null, channel?: ClientChannel) => void) : maybeCb!;
    if (this.mode === "stall-exec") {
      this.execReply = cb;
      return;
    }
    const ch = Object.assign(new EventEmitter(), {
      stderr: new EventEmitter(),
      write: () => true,
      close: () => { ch.emit("close", 0); },
      destroy: () => { ch.emit("close", 0); },
      setWindow: () => {},
    });
    cb(null, ch as unknown as ClientChannel);
    if (this.mode === "ready") {
      queueMicrotask(() => {
        ch.emit("data", Buffer.from('{"id":"1","result":{"type":"ok"}}\n'));
        ch.emit("close", 0);
      });
    }
  }
  destroy() {
    this.destroyed = true;
    // Mirror ssh2 Client.destroy(): if _sock.writableEnded is already true, Client.destroy() skips _sock.destroy().
    if (this._sock && !this._sock.writableEnded) this._sock.destroy();
  }
  end() {
    this.ended = true;
    if (this._sock && !this._sock.writableEnded) this._sock.end();
  }
}

function makeJumpPolicy(): PinningHostKeyPolicy {
  const policy = new PinningHostKeyPolicy(new MemoryPinStore());
  for (const [name, port] of [["a", 2222], ["b", 22], ["target", 2022]] as const) {
    policy.trustNewKey(name, port, sshHostKeyFingerprintSHA256(Buffer.from(name)));
  }
  return policy;
}

it("settles GenericSshPtySession immediately when aborted during pending PTY exec and closes late channels", async () => {
  const policy = makeJumpPolicy();
  const clients: TeardownMockClient[] = [];
  const connect = (c: SshHostConfig, p: PinningHostKeyPolicy) =>
    connectSsh(c, p, 2000, {
      localUsername: "local",
      makeClient: () => {
        const client = new TeardownMockClient("stall-exec");
        clients.push(client);
        return client as unknown as Client;
      },
    });

  const controller = new AbortController();
  const session = new GenericSshPtySession(
    { ...config, proxyJump: "ops@a:2222" },
    policy,
    "tmux attach",
    { cols: 80, rows: 24 },
    { data: () => {}, exit: () => {} },
    connect,
  );

  const pending = session.start(controller.signal);
  // Let connectSsh complete and enter pending client.exec.
  await new Promise((r) => setTimeout(r, 10));
  expect(clients).toHaveLength(2);
  expect(clients[1]?.execReply).toBeDefined();

  controller.abort();
  await expect(pending).rejects.toThrow(/cancelled/i);

  // Both outer jump client and target client plus the forwarding stream are torn down.
  expect(clients[0]?.ended).toBe(true);
  expect(clients[0]?.destroyed).toBe(true);
  expect(clients[1]?.ended).toBe(true);
  expect(clients[0]?.stream.destroyed).toBe(true);

  // A late PTY channel arriving after cancellation is immediately closed.
  let lateClosed = false;
  const lateChannel = Object.assign(new EventEmitter(), {
    stderr: new EventEmitter(),
    close: () => { lateClosed = true; },
    destroy: () => { lateClosed = true; },
  }) as unknown as ClientChannel;
  clients[1]!.execReply!(null, lateChannel);
  expect(lateClosed).toBe(true);
});

it("closes core link and transcript reader while forwardOut is pending without creating target client", async () => {
  const policy = makeJumpPolicy();
  const jumpConfig = { ...config, proxyJump: "ops@a:2222" };

  // CoreSshLink closed mid-forwardOut.
  const coreClients: TeardownMockClient[] = [];
  const coreLink = sshCoreLink(jumpConfig, policy, (c, p) =>
    connectSsh(c, p, 2000, {
      localUsername: "local",
      makeClient: () => {
        const client = new TeardownMockClient("stall-forward");
        coreClients.push(client);
        return client as unknown as Client;
      },
    }),
  );
  await new Promise((r) => setTimeout(r, 10));
  expect(coreClients).toHaveLength(1);
  expect(coreClients[0]?.forwardReply).toBeDefined();

  coreLink.close();
  expect(coreClients[0]?.ended).toBe(true);
  expect(coreClients[0]?.destroyed).toBe(true);

  // Delivering late forwardOut callback destroys the late stream and never opens the target client.
  const lateCoreStream = new ZeroWindowChannel();
  coreClients[0]!.forwardReply!(null, lateCoreStream);
  await new Promise((r) => setTimeout(r, 10));
  expect(lateCoreStream.destroyed).toBe(true);
  expect(coreClients).toHaveLength(1);

  // SshTranscriptReader closed mid-forwardOut.
  const readerClients: TeardownMockClient[] = [];
  const reader = new SshTranscriptReader(jumpConfig, policy, {
    connect: (c, p) =>
      connectSsh(c, p, 2000, {
        localUsername: "local",
        makeClient: () => {
          const client = new TeardownMockClient("stall-forward");
          readerClients.push(client);
          return client as unknown as Client;
        },
      }),
  });
  const readPromise = reader
    .locate({ format: "claude", lookup: { kind: "id", id: "0b6f3c1e-8a2d-4f7b-9c11-2e5d7a9b3f40" } })
    .catch(() => null);
  await new Promise((r) => setTimeout(r, 10));
  expect(readerClients).toHaveLength(1);
  expect(readerClients[0]?.forwardReply).toBeDefined();

  reader.close();
  await readPromise;
  expect(readerClients[0]?.ended).toBe(true);
  expect(readerClients[0]?.destroyed).toBe(true);

  const lateReaderStream = new ZeroWindowChannel();
  readerClients[0]!.forwardReply!(null, lateReaderStream);
  await new Promise((r) => setTimeout(r, 10));
  expect(lateReaderStream.destroyed).toBe(true);
  expect(readerClients).toHaveLength(1);
});

it("tears down outer jump clients after readiness even when the forwarding channel has a zero outgoing window", async () => {
  const policy = makeJumpPolicy();
  const jumpConfig = { ...config, proxyJump: "ops@a:2222" };

  const makeFactory = (mode: "ready" | "ready-keep-open" = "ready") => {
    const clients: TeardownMockClient[] = [];
    const connect = (c: SshHostConfig, p: PinningHostKeyPolicy) =>
      connectSsh(c, p, 2000, {
        localUsername: "local",
        makeClient: () => {
          const client = new TeardownMockClient(mode);
          clients.push(client);
          return client as unknown as Client;
        },
      });
    return { clients, connect };
  };

  // 1. SshHerdrTransport
  const f1 = makeFactory("ready");
  const transport = new SshHerdrTransport(jumpConfig, policy, { connect: f1.connect });
  await transport.roundTrip('{"id":"1","method":"session.snapshot"}');
  expect(f1.clients).toHaveLength(2);
  expect(f1.clients[0]?.ended).toBe(false);
  transport.close();
  expect(f1.clients[0]?.ended).toBe(true);
  expect(f1.clients[0]?.stream.destroyed).toBe(true);

  // 2. SshCommandPool
  const f2 = makeFactory("ready");
  const pool = new SshCommandPool(jumpConfig, policy, f2.connect);
  await pool.exec("true");
  expect(f2.clients).toHaveLength(2);
  expect(f2.clients[0]?.ended).toBe(false);
  pool.close();
  expect(f2.clients[0]?.ended).toBe(true);
  expect(f2.clients[0]?.stream.destroyed).toBe(true);

  // 3. GenericSshPtySession
  const f3 = makeFactory("ready-keep-open");
  const pty = new GenericSshPtySession(jumpConfig, policy, "sh", { cols: 80, rows: 24 }, { data: () => {}, exit: () => {} }, f3.connect);
  const ptyHandle = await pty.start();
  expect(f3.clients).toHaveLength(2);
  expect(f3.clients[0]?.ended).toBe(false);
  ptyHandle.close();
  expect(f3.clients[0]?.ended).toBe(true);
  expect(f3.clients[0]?.stream.destroyed).toBe(true);

  // 4. SshTerminalSession
  const f4 = makeFactory("ready-keep-open");
  const term = new SshTerminalSession(
    jumpConfig,
    policy,
    { kind: "terminal", terminalID: "t1" },
    { cols: 80, rows: 24 },
    { data: () => {}, exit: () => {} },
    f4.connect,
  );
  await term.start();
  expect(f4.clients).toHaveLength(2);
  expect(f4.clients[0]?.ended).toBe(false);
  term.close();
  expect(f4.clients[0]?.ended).toBe(true);
  expect(f4.clients[0]?.stream.destroyed).toBe(true);

  // 5. CoreSshLink
  const f5 = makeFactory("ready-keep-open");
  const core = sshCoreLink(jumpConfig, policy, f5.connect);
  await new Promise((r) => setTimeout(r, 10));
  expect(f5.clients).toHaveLength(2);
  expect(f5.clients[0]?.ended).toBe(false);
  core.close();
  expect(f5.clients[0]?.ended).toBe(true);
  expect(f5.clients[0]?.stream.destroyed).toBe(true);

  // 6. SshTranscriptReader
  const f6 = makeFactory("ready");
  const reader = new SshTranscriptReader(jumpConfig, policy, { connect: f6.connect });
  await reader.locate({ format: "claude", lookup: { kind: "id", id: "0b6f3c1e-8a2d-4f7b-9c11-2e5d7a9b3f40" } });
  expect(f6.clients).toHaveLength(2);
  expect(f6.clients[0]?.ended).toBe(false);
  reader.close();
  expect(f6.clients[0]?.ended).toBe(true);
  expect(f6.clients[0]?.stream.destroyed).toBe(true);

  // 7. openSshEventStream
  const f7 = makeFactory("ready-keep-open");
  const events = openSshEventStream(
    jumpConfig,
    policy,
    ["pane_created"],
    { started: () => {}, event: () => {}, ended: () => {} },
    f7.connect,
  );
  await new Promise((r) => setTimeout(r, 10));
  expect(f7.clients).toHaveLength(2);
  expect(f7.clients[0]?.ended).toBe(false);
  events.close();
  expect(f7.clients[0]?.ended).toBe(true);
  expect(f7.clients[0]?.stream.destroyed).toBe(true);
});
