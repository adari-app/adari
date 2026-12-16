import { execFileSync } from "node:child_process";
import { EventEmitter } from "node:events";
import { chmodSync, mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import os from "node:os";
import path from "node:path";

import type { ConnectConfig } from "ssh2";
import { afterEach, describe, expect, it, vi } from "vitest";

import { SshTranscriptReader } from "../src/main/chat/ssh-reader";
import { attachScript, typedAttachLine } from "../src/main/herdr/commands";
import { CoreBridgeTransport } from "../src/main/herdr/core-bridge";
import { CoreConnection, wakeCoreConnections } from "../src/main/herdr/core-connection";
import { CoreFollower } from "../src/main/herdr/core-follower";
import { CoreHostTransport } from "../src/main/herdr/core-host-transport";
import { CoreBackoff, CoreSession } from "../src/main/herdr/core-session";
import { MemoryPinStore, PinningHostKeyPolicy } from "../src/main/herdr/host-key-pinning";
import {
  SshHerdrTransport,
  SshTerminalSession,
  connectSsh,
  herdrCoreProbeAbsentMarker,
  herdrCoreProbeCommand,
  herdrCoreProbePresentMarker,
  sshAuthHandler,
  wakeSshTerminals,
  type SshHostConfig,
} from "../src/main/herdr/ssh";
import {
  TerminalOutputBatcher,
  TerminalResizeDebouncer,
  defaultOutputBatchWindowMs,
  defaultResizeDebounceMs,
  execAttachCommand,
  minimalAttachPath,
} from "../src/main/herdr/terminal";
import { HostRegistry } from "../src/main/hosts";
import { CoreLinkError } from "../src/main/herdr/core-ssh";
import { CoreTestLink } from "./support/core-test-link";
import { FakeCore } from "./support/fake-core";
import { InProcessMac } from "./support/in-process-ssh";
import { TUIFixtureTransport } from "./support/tui-fixture";

const baseConfig: SshHostConfig = {
  host: "mac-mini.local",
  port: 22,
  username: "robin",
  auth: "password",
  privateKeyPath: "",
  herdrSession: "default",
  secret: () => "fixture-password",
};

const policy = () => new PinningHostKeyPolicy(new MemoryPinStore());

afterEach(() => {
  vi.useRealTimers();
});

describe("Fix 2: lightweight herdr-core probe and exponential backoff", () => {
  it("herdrCoreProbeCommand uses non-login POSIX sh and detects absent vs executable binary", () => {
    expect(herdrCoreProbeCommand).not.toContain("$SHELL");
    expect(herdrCoreProbeCommand).not.toContain(" -lc ");
    expect(herdrCoreProbeCommand).toContain("$HOME/.local/bin/herdr-core");
    expect(herdrCoreProbeCommand).toContain("/opt/homebrew/bin/herdr-core");
    expect(herdrCoreProbeCommand).toContain("/usr/local/bin/herdr-core");
    expect(herdrCoreProbeCommand).toContain("command -v herdr-core");

    const tempHome = mkdtempSync(path.join(os.tmpdir(), "herdr-core-probe-"));
    try {
      const env = { HOME: tempHome, PATH: "/usr/bin:/bin" };
      const absent = execFileSync("/bin/sh", ["-c", herdrCoreProbeCommand], { env }).toString("utf8");
      expect(absent).toContain(herdrCoreProbeAbsentMarker);

      const binDir = path.join(tempHome, ".local", "bin");
      mkdirSync(binDir, { recursive: true });
      const binPath = path.join(binDir, "herdr-core");
      writeFileSync(binPath, "#!/bin/sh\nexit 0\n");
      chmodSync(binPath, 0o755);

      const present = execFileSync("/bin/sh", ["-c", herdrCoreProbeCommand], { env }).toString("utf8");
      expect(present).toContain(herdrCoreProbePresentMarker);
    } finally {
      rmSync(tempHome, { recursive: true, force: true });
    }
  });

  it("SshHerdrTransport.probeHerdrCorePresence reuses the existing command SSH client without opening a new one", async () => {
    let connects = 0;
    const execs: string[] = [];
    let probeOutput = `${herdrCoreProbeAbsentMarker}\n`;
    const client = Object.assign(new EventEmitter(), {
      exec: (command: string, callback: (error: Error | undefined, channel: unknown) => void) => {
        execs.push(command);
        const channel = Object.assign(new EventEmitter(), { stderr: new EventEmitter(), close: () => undefined });
        callback(undefined, channel);
        queueMicrotask(() => {
          if (command === herdrCoreProbeCommand) {
            channel.emit("data", Buffer.from(probeOutput));
            channel.emit("close");
          } else {
            channel.emit("data", Buffer.from('{"id":"1","result":{"agents":[]}}\n'));
            channel.emit("exit", 0);
            channel.emit("close");
          }
        });
      },
      end: () => undefined,
    });
    const transport = new SshHerdrTransport(baseConfig, policy(), {
      connect: async () => {
        connects += 1;
        return client as never;
      },
      relayScript: "",
    });

    // Disconnected: returns null without opening a connection.
    expect(await transport.probeHerdrCorePresence()).toBeNull();
    expect(connects).toBe(0);

    // Warm command connection with one request.
    await transport.roundTrip(JSON.stringify({ id: "1", method: "agent.list", params: {} }));
    expect(connects).toBe(1);

    // Probe reuses the exact same SSH client.
    expect(await transport.probeHerdrCorePresence()).toBe(false);
    expect(connects).toBe(1);
    expect(execs.at(-1)).toBe(herdrCoreProbeCommand);

    probeOutput = `${herdrCoreProbePresentMarker}\n`;
    expect(await transport.probeHerdrCorePresence()).toBe(true);
    expect(connects).toBe(1);
    transport.close();
  });

  it("CoreHostTransport backs off 60 s -> 5 min -> 30 min using coreProbe and resets on reconnect", async () => {
    let nowMs = 1_000_000;
    let coreInstalled = false;
    let probeCalls = 0;
    let linkAttempts = 0;
    let tuiEpoch = 1;
    const fakeCore = new FakeCore([FakeCore.terminal("t1")]);

    const tui = Object.assign(new TUIFixtureTransport(), {
      connectionEpoch: () => tuiEpoch,
    });
    const session = new CoreSession({
      backoff: new CoreBackoff(0.01, 0.02),
      helloTimeoutSeconds: 2,
      makeLink: async () => {
        linkAttempts += 1;
        if (!coreInstalled) throw new CoreLinkError({ kind: "notInstalled" });
        return fakeCore.makeLink();
      },
    });
    const follower = new CoreFollower(session, { heartbeatSilenceSeconds: 120, watchdogIntervalSeconds: 60, machinePollSeconds: 60, snapshotWaitSeconds: 2 });
    const bridge = new CoreBridgeTransport(follower);
    const host = new CoreHostTransport(tui, bridge, {
      coreGraceSeconds: 0.5,
      coreRecheckSeconds: 60,
      now: () => nowMs,
      coreProbe: async () => {
        probeCalls += 1;
        return coreInstalled;
      },
    });

    const snapshot = () => host.roundTrip(JSON.stringify({ id: "s", method: "session.snapshot", params: {} }));

    // Initial connect checks core once; wait until the refusal is recorded and starts the 60 s backoff clock.
    await snapshot();
    await vi.waitFor(() => {
      expect(follower.availability().kind).toBe("refused");
    });
    await snapshot();
    expect(linkAttempts).toBe(1);
    expect(probeCalls).toBe(0);

    // At +59 s: no probe.
    nowMs += 59_000;
    await snapshot();
    expect(probeCalls).toBe(0);

    // At +60 s (1x): runs lightweight probe (false) -> NO rediscover(), advances to 5 min.
    nowMs += 1_000;
    await snapshot();
    await new Promise((r) => setTimeout(r, 10));
    expect(probeCalls).toBe(1);
    expect(linkAttempts).toBe(1);

    // At +299 s: still in 5 min window -> no probe.
    nowMs += 299_000;
    await snapshot();
    expect(probeCalls).toBe(1);

    // At +300 s (5x): runs 2nd probe (false) -> advances to 30 min.
    nowMs += 1_000;
    await snapshot();
    await new Promise((r) => setTimeout(r, 10));
    expect(probeCalls).toBe(2);
    expect(linkAttempts).toBe(1);

    // At +1799 s: still in 30 min window -> no probe.
    nowMs += 1_799_000;
    await snapshot();
    expect(probeCalls).toBe(2);

    // Reconnect (epoch changes 1 -> 2): resets backoff back to 60 s.
    tuiEpoch = 2;
    await snapshot();
    expect(probeCalls).toBe(2);

    // Install herdr-core and advance 60 s: probe returns true -> triggers rediscover().
    coreInstalled = true;
    nowMs += 60_000;
    await snapshot();
    await vi.waitFor(() => {
      expect(probeCalls).toBe(3);
      expect(linkAttempts).toBeGreaterThanOrEqual(2);
    });
    follower.close();
  });
});

describe("Fix 4: ssh2 authHandler, TCP_NODELAY, and wake broadcast", () => {
  it("sshAuthHandler skips 'none' and offers password before keyboard-interactive for password hosts", () => {
    expect(sshAuthHandler({ auth: "key" })).toEqual(["publickey"]);
    expect(sshAuthHandler({ auth: undefined })).toEqual(["publickey"]);
    expect(sshAuthHandler({ auth: "password" })).toEqual(["password", "keyboard-interactive"]);
  });

  it("connectSsh passes authHandler skipping 'none' and enables TCP_NODELAY on _sock", async () => {
    const noDelayCalls: boolean[] = [];
    let capturedConfig: ConnectConfig | undefined;
    const client = Object.assign(new EventEmitter(), {
      _sock: { setNoDelay: (flag: boolean) => noDelayCalls.push(flag) },
      connect(cfg: ConnectConfig) {
        capturedConfig = cfg;
        queueMicrotask(() => {
          client.emit("connect");
          client.emit("ready");
        });
        return client;
      },
      end: () => client,
    });

    await connectSsh(baseConfig, policy(), 5_000, { makeClient: () => client as never });
    expect(capturedConfig?.authHandler).toEqual(["password", "keyboard-interactive"]);
    expect(noDelayCalls.length).toBeGreaterThanOrEqual(1);
    expect(noDelayCalls.every((v) => v === true)).toBe(true);
  });

  it("real in-process SSH connect never sends a wasted 'none' authentication attempt", async () => {
    const mac = new InProcessMac();
    const { Client } = await import("ssh2");
    class InMemoryClient extends Client {
      override connect(cfg: ConnectConfig): this {
        return super.connect({ ...cfg, sock: mac.socket() });
      }
    }
    const pin = policy();
    const { sshHostKeyFingerprintSHA256 } = await import("../src/main/herdr/host-key-pinning");
    pin.trustNewKey(baseConfig.host, baseConfig.port, sshHostKeyFingerprintSHA256(mac.hostKey.wire));

    const connected = await connectSsh(baseConfig, pin, 5_000, { makeClient: () => new InMemoryClient() });
    connected.end();
    expect(mac.seen.authentications).not.toContain("none");
    expect(mac.seen.authentications).toEqual(["password"]);
  });

  it("HostRegistry.liveness('wake') drops silent transcript, terminal, and core connections promptly while keeping live ones", async () => {
    // 1. SshTranscriptReader: silent socket drops on wake; healthy socket stays.
    let readerClients = 0;
    let readerSilent = false;
    const readerEnds: number[] = [];
    const makeReaderClient = () => {
      const id = ++readerClients;
      const client = Object.assign(new EventEmitter(), {
        exec: (_cmd: string, cb: (error: Error | undefined, channel: unknown) => void) => {
          const ch = Object.assign(new EventEmitter(), { stderr: new EventEmitter(), close: () => undefined });
          cb(undefined, ch);
          if (!readerSilent) queueMicrotask(() => ch.emit("close"));
        },
        sftp: (cb: (error: Error | undefined, sftp: unknown) => void) => {
          cb(undefined, {
            stat: (_p: string, scb: (e: Error | undefined, s: { size: number; isFile: () => boolean }) => void) =>
              scb(undefined, { size: 42, isFile: () => true }),
            realpath: (_p: string, rcb: (e: Error | undefined, r: string) => void) => rcb(undefined, "/home/robin"),
            end: () => undefined,
          });
        },
        end: () => readerEnds.push(id),
      });
      return Promise.resolve(client as never);
    };
    const reader = new SshTranscriptReader(baseConfig, policy(), { connect: makeReaderClient, timeoutMs: 2_000 });
    expect(await reader.size("/home/robin/t.jsonl")).toBe(42);
    expect(await reader.wake(80)).toBe(true);
    expect(readerEnds).toEqual([]);

    readerSilent = true;
    expect(await reader.wake(40)).toBe(false);
    expect(readerEnds).toEqual([1]);

    // 2. SshTerminalSession: live terminal stays; silent post-sleep terminal exits promptly on wake.
    let termSilent = false;
    const exits: (string | null)[] = [];
    const termClient = Object.assign(new EventEmitter(), {
      exec: (cmd: string, options: unknown, cb?: (e: Error | undefined, ch: unknown) => void) => {
        const callback = typeof options === "function" ? (options as (e: Error | undefined, ch: unknown) => void) : cb;
        const ch = Object.assign(new EventEmitter(), {
          stderr: new EventEmitter(),
          write: () => true,
          setWindow: () => undefined,
          close: () => undefined,
        });
        callback?.(undefined, ch);
        if (cmd === ":" && !termSilent) queueMicrotask(() => ch.emit("close"));
      },
      end: () => undefined,
    });
    const term = new SshTerminalSession(
      baseConfig,
      policy(),
      { kind: "terminal", terminalID: "t1" },
      { cols: 80, rows: 24 },
      { data: () => undefined, exit: (reason) => exits.push(reason) },
      async () => termClient as never,
    );
    await term.start();
    await wakeSshTerminals(60);
    expect(exits).toEqual([]);

    termSilent = true;
    await wakeSshTerminals(40);
    expect(exits).toHaveLength(1);
    expect(exits[0]).toMatch(/stopped answering after wake/i);

    // 3. CoreConnection: live core stays; silent post-sleep core closes link immediately on wake.
    let coreSilent = false;
    class WakeTestLink extends CoreTestLink {
      override send(bytes: Uint8Array): boolean {
        const ok = super.send(bytes);
        if (!ok) return false;
        const text = Buffer.from(bytes).toString("utf8").trim();
        const start = text.indexOf("{");
        if (start < 0) return true;
        const req = JSON.parse(text.slice(start)) as { id: number; method: string };
        if (req.method === "hello") {
          this.deliver(
            `${JSON.stringify({
              jsonrpc: "2.0",
              id: req.id,
              result: {
                generation: 1,
                version: "0.1.0",
                core: { id: "c1", name: "studio" },
                framed: false,
                methods: ["machine.list", "terminal.list", "terminal.attach", "events.subscribe"],
                features: [],
              },
            })}\n`,
          );
        } else if (!coreSilent) {
          this.deliver(`${JSON.stringify({ jsonrpc: "2.0", id: req.id, result: { machines: [] } })}\n`);
        }
        return true;
      }
    }
    const link = new WakeTestLink();
    const coreConn = await CoreConnection.open(link, { framed: false, required: [] });
    await wakeCoreConnections(0.08);
    expect(coreConn.isClosed).toBe(false);

    coreSilent = true;
    await wakeCoreConnections(0.04);
    expect(coreConn.isClosed).toBe(true);
    expect(link.isClosed).toBe(true);

    // 4. HostRegistry.liveness('wake') broadcasts to backend + transcripts reader.
    const backendWake = vi.fn();
    const readerWake = vi.fn();
    const registry = new HostRegistry(() => undefined);
    registry.add(
      { id: "h1", name: "Mini", kind: "ssh", address: "mini.invalid", platform: null },
      {
        snapshot: async () => ({ panes: [], agents: [], workspaces: [], tabs: [] }),
        liveness: backendWake,
        transcripts: () => ({ wake: readerWake }),
        close: () => undefined,
      } as never,
    );
    registry.liveness("wake");
    expect(backendWake).toHaveBeenCalledWith("wake");
    expect(readerWake).toHaveBeenCalledOnce();
    registry.close();
    reader.close();
  });
});

describe("Fix 5: fast terminal attach, output batching, and resize debouncing", () => {
  it("execAttachCommand exports minimal PATH while preserving inherited PATH, the whole run by /bin/sh", () => {
    const cmd = execAttachCommand("exec herdr terminal attach t1");
    expect(cmd).toBe(`exec /bin/sh -c 'PATH="\${PATH:+$PATH:}${minimalAttachPath}"; export PATH; exec herdr terminal attach t1'`);
  });

  it("TerminalOutputBatcher coalesces chunks in a 4-8 ms window and flushes immediately on flush/high-water", () => {
    vi.useFakeTimers();
    expect(defaultOutputBatchWindowMs).toBeGreaterThanOrEqual(4);
    expect(defaultOutputBatchWindowMs).toBeLessThanOrEqual(8);

    const delivered: string[] = [];
    const batcher = new TerminalOutputBatcher((chunk) => delivered.push(Buffer.from(chunk).toString("utf8")), 6, 16);
    batcher.push(Buffer.from("hel"));
    batcher.push(Buffer.from("lo "));
    batcher.push(Buffer.from("world"));
    expect(delivered).toEqual([]);

    vi.advanceTimersByTime(6);
    expect(delivered).toEqual(["hello world"]);

    // High-water mark flushes immediately without waiting for timer.
    batcher.push(Buffer.from("0123456789abcdef"));
    expect(delivered).toEqual(["hello world", "0123456789abcdef"]);

    // Explicit flush delivers tail bytes synchronously (before exit).
    batcher.push(Buffer.from("tail"));
    batcher.flush();
    expect(delivered).toEqual(["hello world", "0123456789abcdef", "tail"]);
  });

  it("TerminalResizeDebouncer coalesces drag-resize bursts over 30-50 ms to the latest size", () => {
    vi.useFakeTimers();
    expect(defaultResizeDebounceMs).toBeGreaterThanOrEqual(30);
    expect(defaultResizeDebounceMs).toBeLessThanOrEqual(50);

    const applied: { cols: number; rows: number }[] = [];
    const debouncer = new TerminalResizeDebouncer((dims) => applied.push(dims), 40, { cols: 80, rows: 24 });

    // Identical to initial size: ignored.
    debouncer.schedule({ cols: 80, rows: 24 });
    vi.advanceTimersByTime(50);
    expect(applied).toEqual([]);

    // Rapid burst during drag-resize: only the final dimensions are sent once.
    debouncer.schedule({ cols: 90, rows: 26 });
    vi.advanceTimersByTime(15);
    debouncer.schedule({ cols: 100, rows: 30 });
    vi.advanceTimersByTime(15);
    debouncer.schedule({ cols: 112, rows: 36 });
    expect(applied).toEqual([]);

    vi.advanceTimersByTime(40);
    expect(applied).toEqual([{ cols: 112, rows: 36 }]);
  });

  it("SshTerminalSession batches stdout, flushes tail on exit, and debounces setWindow resizes", async () => {
    vi.useFakeTimers();
    const received: string[] = [];
    const resizes: [number, number][] = [];
    const exits: (string | null)[] = [];
    let channel!: EventEmitter & { stderr: EventEmitter; setWindow: (r: number, c: number) => void; close: () => void };

    const client = Object.assign(new EventEmitter(), {
      exec: (_cmd: string, _opts: unknown, cb: (e: Error | undefined, ch: unknown) => void) => {
        channel = Object.assign(new EventEmitter(), {
          stderr: new EventEmitter(),
          write: () => true,
          setWindow: (rows: number, cols: number) => resizes.push([cols, rows]),
          close: () => undefined,
        });
        cb(undefined, channel);
      },
      end: () => undefined,
    });

    const term = new SshTerminalSession(
      baseConfig,
      policy(),
      { kind: "terminal", terminalID: "t1" },
      { cols: 80, rows: 24 },
      { data: (bytes) => received.push(Buffer.from(bytes).toString("utf8")), exit: (r) => exits.push(r) },
      async () => client as never,
      { outputBatchWindowMs: 6, resizeDebounceMs: 40 },
    );
    await term.start();

    channel.emit("data", Buffer.from("one-"));
    channel.emit("data", Buffer.from("two"));
    expect(received).toEqual([]);
    vi.advanceTimersByTime(6);
    expect(received).toEqual(["one-two"]);

    term.resize(95, 28);
    term.resize(110, 34);
    expect(resizes).toEqual([]);
    vi.advanceTimersByTime(40);
    expect(resizes).toEqual([[110, 34]]);

    // Tail output right before channel close is flushed before sink.exit.
    channel.emit("data", Buffer.from("bye"));
    channel.emit("close");
    expect(received).toEqual(["one-two", "bye"]);
    expect(exits).toEqual([null]);
  });
});

describe("Wake probes, command discovery and terminal attachment", () => {
  it("SshHerdrTransport.wake falls through to bounded exec probe when relay setup resolved to null", async () => {
    let connects = 0;
    let ended = 0;
    let silentProbe = true;
    const execs: string[] = [];
    const makeClient = () => {
      connects += 1;
      return Object.assign(new EventEmitter(), {
        exec: (command: string, cb: (error: Error | undefined, ch: unknown) => void) => {
          execs.push(command);
          if (command.includes("HERDR_RELAY_FAIL")) {
            // Simulate relay start failure so relay resolves to null (exec fallback).
            const ch = Object.assign(new EventEmitter(), { stderr: new EventEmitter(), write: () => true, close: () => undefined });
            cb(undefined, ch);
            queueMicrotask(() => ch.emit("close"));
            return;
          }
          if (command === ":") {
            const ch = Object.assign(new EventEmitter(), { stderr: new EventEmitter(), close: () => undefined });
            cb(undefined, ch);
            if (!silentProbe) queueMicrotask(() => ch.emit("close"));
            return;
          }
          const ch = Object.assign(new EventEmitter(), { stderr: new EventEmitter(), close: () => undefined });
          cb(undefined, ch);
          queueMicrotask(() => {
            ch.emit("data", Buffer.from('{"id":"1","result":{"agents":[]}}\n'));
            ch.emit("exit", 0);
            ch.emit("close");
          });
        },
        end: () => {
          ended += 1;
        },
      }) as never;
    };

    const transport = new SshHerdrTransport(baseConfig, policy(), {
      connect: async () => makeClient(),
      relayScript: "HERDR_RELAY_FAIL",
    });

    await transport.roundTrip(JSON.stringify({ id: "1", method: "agent.list", params: {} }));
    expect(connects).toBe(1);

    // Relay failed to start (resolved null), so wake() must probe via bounded exec and drop silent socket.
    expect(await transport.wake(40)).toBe(false);
    expect(execs).toContain(":");
    expect(ended).toBe(1);

    silentProbe = false;
    transport.close();
  });

  it("explicit remote CHANNEL_OPEN_FAILURE (e.g. MaxSessions=1) keeps wake targets alive, while unexpected close drops them", async () => {
    const channelLimitError = Object.assign(new Error("(SSH) Channel open failure: open failed"), { reason: 1 });
    const unexpectedCloseError = Object.assign(new Error("(SSH) Channel open failure: server closed channel unexpectedly"), { reason: "" });

    // 1. SshTerminalSession
    let termErr: Error = channelLimitError;
    const termExits: (string | null)[] = [];
    const termClient = Object.assign(new EventEmitter(), {
      exec: (cmd: string, optsOrCb: unknown, maybeCb?: (e: Error | undefined, ch: unknown) => void) => {
        const cb = (typeof optsOrCb === "function" ? optsOrCb : maybeCb)!;
        if (cmd === ":") {
          cb(termErr, undefined);
          return;
        }
        const ch = Object.assign(new EventEmitter(), { stderr: new EventEmitter(), write: () => true, setWindow: () => undefined, close: () => undefined });
        cb(undefined, ch);
      },
      end: () => undefined,
    });
    const term = new SshTerminalSession(
      baseConfig,
      policy(),
      { kind: "terminal", terminalID: "t1" },
      { cols: 80, rows: 24 },
      { data: () => undefined, exit: (r) => termExits.push(r) },
      async () => termClient as never,
    );
    await term.start();
    expect(await term.wake(80)).toBe(true);
    expect(termExits).toEqual([]);

    termErr = unexpectedCloseError;
    expect(await term.wake(80)).toBe(false);
    expect(termExits).toHaveLength(1);

    // 2. SshTranscriptReader: channel refusal stays alive; still-authenticating attempt is not timed out or dropped.
    let readerErr: Error = channelLimitError;
    const readerEnds: number[] = [];
    const reader = new SshTranscriptReader(baseConfig, policy(), {
      connect: async () =>
        Object.assign(new EventEmitter(), {
          exec: (_cmd: string, cb: (e: Error | undefined, ch: unknown) => void) => cb(readerErr, undefined),
          sftp: (cb: (e: Error | undefined, s: unknown) => void) =>
            cb(undefined, {
              stat: (_p: string, scb: (e: Error | undefined, s: { size: number; isFile: () => boolean }) => void) =>
                scb(undefined, { size: 7, isFile: () => true }),
              end: () => undefined,
            }),
          end: () => readerEnds.push(1),
        }) as never,
      timeoutMs: 2_000,
    });
    expect(await reader.size("/home/robin/a.jsonl")).toBe(7);
    expect(await reader.wake(80)).toBe(true);
    expect(readerEnds).toEqual([]);

    readerErr = unexpectedCloseError;
    expect(await reader.wake(80)).toBe(false);
    expect(readerEnds).toEqual([1]);
    reader.close();

    // Still-authenticating reader: wake() returns true immediately without dropping the pending handshake.
    let resolveConnect!: (c: unknown) => void;
    let slowEnded = 0;
    const slowReader = new SshTranscriptReader(baseConfig, policy(), {
      connect: () => new Promise((r) => { resolveConnect = r; }) as never,
      timeoutMs: 5_000,
    });
    const pendingStat = slowReader.size("/home/robin/b.jsonl");
    expect(await slowReader.wake(20)).toBe(true);
    await new Promise((r) => setTimeout(r, 35));
    expect(slowEnded).toBe(0);
    resolveConnect(
      Object.assign(new EventEmitter(), {
        sftp: (cb: (e: Error | undefined, s: unknown) => void) =>
          cb(undefined, {
            stat: (_p: string, scb: (e: Error | undefined, s: { size: number; isFile: () => boolean }) => void) =>
              scb(undefined, { size: 99, isFile: () => true }),
            end: () => undefined,
          }),
        end: () => { slowEnded += 1; },
      }),
    );
    expect(await pendingStat).toBe(99);
    slowReader.close();
  });

  it("herdrCoreProbeCommand detects valid hc installs and ignores unrelated hc binaries", () => {
    const tmp = mkdtempSync(path.join(os.tmpdir(), "adari-hc-probe-"));
    try {
      const localBin = path.join(tmp, ".local", "bin");
      mkdirSync(localBin, { recursive: true });
      const env = { HOME: tmp, PATH: "/usr/bin:/bin" };

      // Unrelated hc binary: must stay absent.
      const hc = path.join(localBin, "hc");
      writeFileSync(hc, "#!/bin/sh\necho 'herbstluftwm 0.9'\n", "utf8");
      chmodSync(hc, 0o755);
      expect(execFileSync("/bin/sh", ["-c", herdrCoreProbeCommand], { env }).toString("utf8")).toContain(
        herdrCoreProbeAbsentMarker,
      );

      // Genuine herdr-core hc binary: must report present.
      writeFileSync(hc, "#!/bin/sh\necho 'hc 0.1.16'\n", "utf8");
      chmodSync(hc, 0o755);
      expect(execFileSync("/bin/sh", ["-c", herdrCoreProbeCommand], { env }).toString("utf8")).toContain(
        herdrCoreProbePresentMarker,
      );
    } finally {
      rmSync(tmp, { recursive: true, force: true });
    }
  });

  it("CoreHostTransport runs occasional full rediscover at the 30 min ceiling for login-PATH installs", async () => {
    let nowMs = 1_000_000;
    let probeCalls = 0;
    let linkAttempts = 0;
    const fakeCore = new FakeCore([FakeCore.terminal("t1")]);

    const tui = new TUIFixtureTransport();
    const session = new CoreSession({
      backoff: new CoreBackoff(0.01, 0.02),
      helloTimeoutSeconds: 2,
      makeLink: async () => {
        linkAttempts += 1;
        // Installed only in login PATH (lightweight probe still returns false), succeeds on 2nd link attempt.
        if (linkAttempts < 2) throw new CoreLinkError({ kind: "notInstalled" });
        return fakeCore.makeLink();
      },
    });
    const follower = new CoreFollower(session, { heartbeatSilenceSeconds: 120, watchdogIntervalSeconds: 60, machinePollSeconds: 60, snapshotWaitSeconds: 2 });
    const host = new CoreHostTransport(tui, new CoreBridgeTransport(follower), {
      coreGraceSeconds: 0.5,
      coreRecheckSeconds: 60,
      now: () => nowMs,
      coreProbe: async () => {
        probeCalls += 1;
        return false;
      },
    });
    const snapshot = () => host.roundTrip(JSON.stringify({ id: "s", method: "session.snapshot", params: {} }));

    await snapshot();
    await vi.waitFor(() => expect(follower.availability().kind).toBe("refused"));
    await snapshot();
    expect(linkAttempts).toBe(1);

    // Step 0 (+60 s) and step 1 (+5 min): lightweight probe only, zero new SSH attempts.
    nowMs += 60_000;
    await snapshot();
    await vi.waitFor(() => expect(probeCalls).toBe(1));
    expect(linkAttempts).toBe(1);

    nowMs += 300_000;
    await snapshot();
    await vi.waitFor(() => expect(probeCalls).toBe(2));
    expect(linkAttempts).toBe(1);

    // Step 2 (+30 min ceiling): runs full rediscover() so login-PATH installs are discovered.
    nowMs += 1_800_000;
    await snapshot();
    await vi.waitFor(() => expect(linkAttempts).toBeGreaterThanOrEqual(2));
    expect(probeCalls).toBe(2);
    follower.close();
  });

  it("execAttachCommand executes cleanly in POSIX sh, preserves inherited PATH, and falls back to login lookup on miss", () => {
    const tmp = mkdtempSync(path.join(os.tmpdir(), "adari-attach-posix-"));
    try {
      const customDir = path.join(tmp, "custom");
      const loginDir = path.join(tmp, "login-only");
      mkdirSync(customDir, { recursive: true });
      mkdirSync(loginDir, { recursive: true });

      const customHerdr = path.join(customDir, "herdr");
      writeFileSync(customHerdr, "#!/bin/sh\nprintf 'CUSTOM:%s\\n' \"$*\"\n", "utf8");
      chmodSync(customHerdr, 0o755);

      const loginHerdr = path.join(loginDir, "herdr");
      writeFileSync(loginHerdr, "#!/bin/sh\nprintf 'LOGIN:%s\\n' \"$*\"\n", "utf8");
      chmodSync(loginHerdr, 0o755);

      const shellCalls = path.join(tmp, "shell-calls");
      // Named as a login shell the lookup asks with -l -c (zsh); any other name is passed over for /bin/sh.
      mkdirSync(path.join(tmp, "fake-login"), { recursive: true });
      const fakeShell = path.join(tmp, "fake-login", "zsh");
      writeFileSync(
        fakeShell,
        `#!/bin/sh\nprintf 'called\\n' >> "${shellCalls}"\nprintf '%s\\n' "${loginHerdr}"\n`,
        "utf8",
      );
      chmodSync(fakeShell, 0o755);

      const target = { kind: "terminal", terminalID: "term_1" } as const;
      typedAttachLine(target, "default", false);
      const cmd = execAttachCommand(attachScript(target, "default", false));

      // 1. Inherited PATH hit: runs custom herdr directly without invoking login shell.
      const outCustom = execFileSync("/bin/sh", ["-c", cmd], {
        env: { HOME: tmp, PATH: `${customDir}:/usr/bin:/bin`, SHELL: fakeShell },
      }).toString("utf8");
      expect(outCustom).toContain("CUSTOM:--session default terminal attach term_1");

      // 2. Standard-path miss (simulate host without homebrew/usr-local herdr): falls back to login shell lookup.
      const missCmd = cmd
        .replaceAll("/opt/homebrew/bin/herdr", path.join(tmp, "no-brew-herdr"))
        .replaceAll("/usr/local/bin/herdr", path.join(tmp, "no-local-herdr"))
        .replaceAll("/opt/homebrew/bin", path.join(tmp, "no-brew-dir"))
        .replaceAll("/usr/local/bin", path.join(tmp, "no-local-dir"));
      const outLogin = execFileSync("/bin/sh", ["-c", missCmd], {
        env: { HOME: tmp, PATH: "/usr/bin:/bin", SHELL: fakeShell },
      }).toString("utf8");
      expect(outLogin).toContain("LOGIN:--session default terminal attach term_1");
    } finally {
      rmSync(tmp, { recursive: true, force: true });
    }
  });
});
