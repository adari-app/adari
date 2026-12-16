// The SSH transcript reader (src/main/chat/ssh-reader.ts) against a fake ssh2
// client: the locate exec, SFTP stat and bounded reads, "no such file", the
// output bound, a missed deadline dropping the connection, and close. No
// network, no SSH.

import { EventEmitter } from "node:events";

import type { Client } from "ssh2";
import { describe, expect, it } from "vitest";

import { AdaptiveMachineBackend } from "../src/main/backends/adaptive-backend";
import { maxLocateOutputBytes, maxReadBytes, SshTranscriptReader } from "../src/main/chat/ssh-reader";
import { RelayClient, RelayRefusedError } from "../src/main/herdr/relay";
import { freshStartCommandsOf, startCommandsOf } from "../src/main/start-commands";
import { TranscriptNotFoundError } from "../src/shared/chat/feed";
import { locateCommand, makeSessionRef } from "../src/shared/chat/locator";
import { typedStart } from "../src/shared/start-commands";

const id = "5b1d7c2e-8f3a-4e6b-9c0d-1a2b3c4d5e6f";
const id2 = "6c2e8d3f-9a4b-4f7c-8d1e-2b3c4d5e6f70";
const id3 = "7d3f9e40-ab5c-408d-9e2f-3c4d5e6f7081";
const path = `/home/me/.claude/projects/-home-me-proj/${id}.jsonl`;

class FakeChannel extends EventEmitter {
  readonly stderr = new EventEmitter();
  closed = false;
  close(): void {
    this.closed = true;
  }
}

const encodedSingleWordPattern = /^\/bin\/sh -c 's=\$\(printf %s ([A-Za-z0-9+/=]+) \| \(base64 -d 2>\/dev\/null \|\| base64 -D\)\) && exec \/bin\/sh -c "\$s"'$/;

function decodeSingleWordCommand(command: string): string {
  const match = encodedSingleWordPattern.exec(command);
  if (match === null) throw new Error(`expected single-word encoded /bin/sh -c command, got: ${command}`);
  return Buffer.from(match[1]!, "base64").toString("utf8");
}

class FakeSftp {
  readonly files = new Map<string, Buffer>();
  readonly opens: string[] = [];
  failOpen: Error | null = null;
  /** At most this many bytes per read reply (SFTP servers split reads). */
  chunk = 5;
  hang = false;
  reads = 0;
  stat(file: string, cb: (error: unknown, stats: { size: number }) => void): void {
    if (this.hang) return;
    const data = this.files.get(file);
    if (data === undefined) cb(Object.assign(new Error("No such file"), { code: 2 }), { size: 0 });
    else cb(undefined, { size: data.length });
  }
  realpath(file: string, cb: (error: unknown, real: string) => void): void {
    if (this.hang) return;
    if (this.files.has(file)) cb(undefined, file);
    else cb(Object.assign(new Error("No such file"), { code: 2 }), "");
  }
  open(file: string, _flags: string, cb: (error: unknown, handle: Buffer) => void): void {
    this.opens.push(file);
    if (this.failOpen !== null) {
      cb(this.failOpen, Buffer.alloc(0));
      return;
    }
    const data = this.files.get(file);
    if (data === undefined) cb(Object.assign(new Error("No such file"), { code: 2 }), Buffer.alloc(0));
    else cb(undefined, Buffer.from(file));
  }
  read(handle: Buffer, buffer: Buffer, offset: number, length: number, position: number, cb: (error: unknown, bytesRead: number) => void): void {
    this.reads += 1;
    const data = this.files.get(handle.toString())!;
    const part = data.subarray(position, Math.min(data.length, position + Math.min(length, this.chunk)));
    part.copy(buffer, offset);
    cb(undefined, part.length);
  }
  close(_handle: Buffer, cb: () => void): void {
    cb();
  }
}

class FakeClient extends EventEmitter {
  readonly commands: string[] = [];
  sftpOpens = 0;
  ended = false;
  output: string | Buffer = path + "\n";
  constructor(readonly sftpServer: FakeSftp) {
    super();
  }
  exec(command: string, cb: (error: Error | undefined, channel: FakeChannel) => void): void {
    this.commands.push(command);
    const channel = new FakeChannel();
    cb(undefined, channel);
    queueMicrotask(() => {
      channel.emit("data", Buffer.isBuffer(this.output) ? this.output : Buffer.from(this.output));
      channel.emit("close");
    });
  }
  sftp(cb: (error: Error | undefined, sftp: FakeSftp) => void): void {
    this.sftpOpens += 1;
    cb(undefined, this.sftpServer);
  }
  end(): void {
    this.ended = true;
    this.emit("end");
  }
}

function reader(sftp = new FakeSftp(), timeoutMs = 1_000) {
  const clients: FakeClient[] = [];
  const instance = new SshTranscriptReader({ host: "box", port: 22, username: "me", privateKeyPath: "/k", herdrSession: "default" }, {} as never, {
    timeoutMs,
    connect: () => {
      const client = new FakeClient(sftp);
      clients.push(client);
      return Promise.resolve(client as unknown as Client);
    },
  });
  return { instance, clients, sftp };
}

describe("the SSH transcript reader", () => {
  it("uses this machine's parsed seat instead of a stock-only relay lookup", async () => {
    const client = new FakeClient(new FakeSftp());
    const ref = makeSessionRef("claude", { kind: "id", id })!;
    const seat = { env: { CLAUDE_CONFIG_DIR: "~/team" } };
    const relay = { up: true, supportsLocate: true, onEnd: () => {}, locate: () => { throw new Error("unexpected relay locate"); } };
    const instance = new SshTranscriptReader({ host: "box", port: 22, username: "me", privateKeyPath: "/k", herdrSession: "default" }, {} as never, {
      connect: async () => client as unknown as Client,
      relay: async () => relay as unknown as RelayClient,
      startCommandsSource: { readStartCommandsFile: async () => Buffer.from(JSON.stringify({
        claude: { command: "cl", ...seat }, codex: { command: "cx", env: { CODEX_HOME: "~/other" } },
      })) },
    });
    client.output = path.replace(".claude", "team");
    expect(await instance.locate(ref)).toBe(client.output);
    expect(client.commands).toEqual([locateCommand(ref, seat)]);
    expect(decodeSingleWordCommand(client.commands[0]!)).toContain("team");
    instance.close();
  });

  describe("canonical per-machine start-commands cache across AdaptiveMachineBackend", () => {
    const config = { host: "box", port: 22, username: "me", privateKeyPath: "/k", herdrSession: "default" };
    const agentsFile = ".adari/agents.json";
    const seatJson = (dir: string) => Buffer.from(JSON.stringify({ claude: { command: "cl", env: { CLAUDE_CONFIG_DIR: dir } } }));

    for (const preference of ["herdr", "tmux", "ssh"] as const) {
      it(`${preference}: shares one initial read and propagates refreshed seats immediately to locate`, async () => {
        const sftp = new FakeSftp();
        sftp.chunk = 4_096;
        sftp.files.set(agentsFile, seatJson("~/teamA"));
        const client = new FakeClient(sftp);
        const machine = new AdaptiveMachineBackend(config, {} as never, {
          preference,
          connect: async () => client as unknown as Client,
        });
        try {
          const ref = makeSessionRef("claude", { kind: "id", id })!;
          const initial = await startCommandsOf(machine);
          expect(typedStart(initial, "claude")).toEqual({ type: "typed", command: `CLAUDE_CONFIG_DIR="$HOME"'/teamA' cl` });
          expect(sftp.opens.filter((file) => file === agentsFile)).toHaveLength(1);

          client.output = path.replace(".claude", "teamA") + "\n";
          expect(await machine.transcripts()!.locate(ref)).toBe(path.replace(".claude", "teamA"));
          // No duplicate initial SFTP read when locate reads the same canonical cache.
          expect(sftp.opens.filter((file) => file === agentsFile)).toHaveLength(1);
          expect(decodeSingleWordCommand(client.commands.at(-1)!)).toContain("teamA");

          // Refreshing agents.json on the outer machine immediately updates locate.
          sftp.files.set(agentsFile, seatJson("~/teamB"));
          const refreshed = await freshStartCommandsOf(machine);
          expect(typedStart(refreshed, "claude")).toEqual({ type: "typed", command: `CLAUDE_CONFIG_DIR="$HOME"'/teamB' cl` });
          client.output = path.replace(".claude", "teamB") + "\n";
          expect(await machine.transcripts()!.locate(ref)).toBe(path.replace(".claude", "teamB"));
          const afterRefresh = decodeSingleWordCommand(client.commands.at(-1)!);
          expect(afterRefresh).toContain("teamB");
          expect(afterRefresh).not.toContain("teamA");
        } finally {
          machine.close();
        }
      });

      it(`${preference}: absent initial config does one read, caches stock locate, and bypasses cache once refreshed to a custom seat`, async () => {
        const sftp = new FakeSftp();
        sftp.chunk = 4_096;
        const client = new FakeClient(sftp);
        const machine = new AdaptiveMachineBackend(config, {} as never, {
          preference,
          connect: async () => client as unknown as Client,
        });
        try {
          const ref = makeSessionRef("claude", { kind: "id", id })!;
          expect((await startCommandsOf(machine)).status.type).toBe("absent");
          expect(sftp.opens.filter((file) => file === agentsFile)).toHaveLength(1);

          client.output = path + "\n";
          expect(await machine.transcripts()!.locate(ref)).toBe(path);
          expect(sftp.opens.filter((file) => file === agentsFile)).toHaveLength(1);
          const execsAfterStock = client.commands.length;
          // Cached stock hit serves a repeat locate without another exec or SFTP read.
          expect(await machine.transcripts()!.locate(ref)).toBe(path);
          expect(client.commands.length).toBe(execsAfterStock);

          // Once a custom seat is configured and refreshed, locate bypasses the cached stock hit.
          sftp.files.set(agentsFile, seatJson("~/teamB"));
          await freshStartCommandsOf(machine);
          client.output = path.replace(".claude", "teamB") + "\n";
          expect(await machine.transcripts()!.locate(ref)).toBe(path.replace(".claude", "teamB"));
          expect(client.commands.length).toBe(execsAfterStock + 1);
          expect(decodeSingleWordCommand(client.commands.at(-1)!)).toContain("teamB");
        } finally {
          machine.close();
        }
      });

      it(`${preference}: retries after an unreadable initial start-commands read`, async () => {
        const sftp = new FakeSftp();
        sftp.chunk = 4_096;
        sftp.failOpen = new Error("temporary SFTP failure");
        const client = new FakeClient(sftp);
        const machine = new AdaptiveMachineBackend(config, {} as never, {
          preference,
          connect: async () => client as unknown as Client,
        });
        try {
          const ref = makeSessionRef("claude", { kind: "id", id })!;
          expect((await startCommandsOf(machine)).status.type).toBe("unreadable");

          sftp.failOpen = null;
          sftp.files.set(agentsFile, seatJson("~/teamB"));
          client.output = path.replace(".claude", "teamB") + "\n";
          expect(await machine.transcripts()!.locate(ref)).toBe(path.replace(".claude", "teamB"));
          expect(decodeSingleWordCommand(client.commands.at(-1)!)).toContain("teamB");
        } finally {
          machine.close();
        }
      });
    }
  });

  it("finds a session's transcript with the locator's one command", async () => {
    const { instance, clients } = reader();
    const ref = makeSessionRef("claude", { kind: "id", id })!;
    expect(await instance.locate(ref)).toBe(path);
    expect(clients[0]!.commands).toEqual([locateCommand(ref)]);
    clients[0]!.output = "/etc/passwd\n";
    expect(await instance.locate(makeSessionRef("claude", { kind: "id", id: id2 })!)).toBeNull();
    clients[0]!.output = "";
    expect(await instance.locate(makeSessionRef("claude", { kind: "id", id: id3 })!)).toBeNull();
    expect(clients.length).toBe(1);
  });

  it("checks a path Herdr names with a stat", async () => {
    const { instance, sftp, clients } = reader();
    sftp.files.set(path, Buffer.from("x\n"));
    expect(await instance.locate(makeSessionRef("claude", { kind: "path", path })!)).toBe(path);
    expect(await instance.locate(makeSessionRef("claude", { kind: "path", path: "/gone/a.jsonl" })!)).toBeNull();
    expect(clients[0]!.commands).toEqual([]);
  });

  it("gives the size, and TranscriptNotFoundError for a file that is gone", async () => {
    const { instance, sftp } = reader();
    sftp.files.set(path, Buffer.from("0123456789"));
    expect(await instance.size(path)).toBe(10);
    await expect(instance.size("/gone.jsonl")).rejects.toBeInstanceOf(TranscriptNotFoundError);
    await expect(instance.read("/gone.jsonl", 0, 4)).rejects.toBeInstanceOf(TranscriptNotFoundError);
  });

  it("reads a range across several SFTP replies, fewer bytes at the end", async () => {
    const { instance, sftp } = reader();
    sftp.files.set(path, Buffer.from("0123456789abcdef"));
    expect(Buffer.from(await instance.read(path, 3, 9)).toString()).toBe("3456789ab");
    expect(Buffer.from(await instance.read(path, 12, 100)).toString()).toBe("cdef");
    expect((await instance.read(path, 16, 10)).length).toBe(0);
    expect((await instance.read(path, 0, 0)).length).toBe(0);
    expect(maxReadBytes).toBe(16 * 1_024 * 1_024);
  });

  it("refuses a locate answer longer than a path", async () => {
    const { instance, clients } = reader();
    const ref = makeSessionRef("claude", { kind: "id", id })!;
    await instance.locate(ref);
    clients[0]!.output = Buffer.alloc(maxLocateOutputBytes + 1, 0x61);
    await expect(instance.locate(makeSessionRef("claude", { kind: "id", id: id2 })!)).rejects.toThrow("more than a path");
  });

  it("a checked realpath: the path, null when the server says it is not there, a rejection at a missed deadline (realpath: null)", async () => {
    const { instance, sftp } = reader(new FakeSftp(), 20);
    sftp.files.set(path, Buffer.from("abc"));
    expect(await instance.realpathChecked(path)).toBe(path);
    expect(await instance.realpathChecked("/gone/a.json")).toBeNull();
    sftp.hang = true;
    await expect(instance.realpathChecked(path)).rejects.toThrow("did not finish");
    expect(await instance.realpath(path)).toBeNull();
  });

  it("drops the connection at a missed deadline and reconnects next time", async () => {
    const { instance, sftp, clients } = reader(new FakeSftp(), 20);
    sftp.files.set(path, Buffer.from("abc"));
    sftp.hang = true;
    await expect(instance.size(path)).rejects.toThrow("did not finish");
    expect(clients[0]!.ended).toBe(true);
    sftp.hang = false;
    expect(await instance.size(path)).toBe(3);
    expect(clients.length).toBe(2);
  });

  it("ends its connection on close and refuses afterwards", async () => {
    const { instance, sftp, clients } = reader();
    sftp.files.set(path, Buffer.from("abc"));
    await instance.size(path);
    instance.close();
    await Promise.resolve();
    expect(clients[0]!.ended).toBe(true);
    await expect(instance.size(path)).rejects.toThrow("closed");
  });

  // The deadline covers connecting and the SFTP setup,
  // and close or a dropped connection ends a client whose setup never finished.
  describe("while the connection is set up", () => {
    class SilentSftpClient extends EventEmitter {
      ended = 0;
      sftp(_cb: unknown): void {}
      end(): void {
        this.ended += 1;
      }
    }
    const config = { host: "box", port: 22, username: "me", privateKeyPath: "/k", herdrSession: "default" };
    const wait = (ms: number) => new Promise((resolve) => setTimeout(resolve, ms));

    it("misses the deadline when the SFTP callback never arrives, and ends that client", async () => {
      const client = new SilentSftpClient();
      const instance = new SshTranscriptReader(config, {} as never, { timeoutMs: 10, connect: async () => client as unknown as Client });
      let outcome: unknown = "pending";
      void instance.size("/fixture.jsonl").then(
        () => (outcome = "resolved"),
        (error: Error) => (outcome = error.message),
      );
      await wait(60);
      expect(outcome).toMatch(/did not finish within/);
      expect(client.ended).toBe(1);
    });

    it("ends the client on close while its SFTP setup is still waiting", async () => {
      const client = new SilentSftpClient();
      const instance = new SshTranscriptReader(config, {} as never, { timeoutMs: 60_000, connect: async () => client as unknown as Client });
      const sized = instance.size("/fixture.jsonl");
      await wait(5);
      instance.close();
      await expect(sized).rejects.toThrow("closed");
      expect(client.ended).toBe(1);
    });

    it("ends a client whose connect finished after close or after the deadline", async () => {
      const late = new SilentSftpClient();
      let arrive: (client: Client) => void = () => undefined;
      const instance = new SshTranscriptReader(config, {} as never, {
        timeoutMs: 10,
        connect: () => new Promise<Client>((resolve) => (arrive = resolve)),
      });
      await expect(instance.size("/fixture.jsonl")).rejects.toThrow(/did not finish within/);
      arrive(late as unknown as Client);
      await wait(5);
      expect(late.ended).toBe(1);

      const afterClose = new SilentSftpClient();
      const second = new SshTranscriptReader(config, {} as never, {
        timeoutMs: 60_000,
        connect: () => new Promise<Client>((resolve) => (arrive = resolve)),
      });
      const sized = second.size("/fixture.jsonl");
      second.close();
      await expect(sized).rejects.toThrow("closed");
      arrive(afterClose as unknown as Client);
      await wait(5);
      expect(afterClose.ended).toBe(1);
    });

    it("fails the setup at once when the connection closes before SFTP answers", async () => {
      const client = new SilentSftpClient();
      const instance = new SshTranscriptReader(config, {} as never, { timeoutMs: 60_000, connect: async () => client as unknown as Client });
      const sized = instance.size("/fixture.jsonl");
      await wait(5);
      client.emit("close");
      await expect(sized).rejects.toThrow("closed");
    });

    // ssh2 throws "Not connected" from sftp() when the socket is
    // gone. The throw fails the setup at once, with that error, through the same
    // cleanup, and leaves no rejected promise behind.
    it("fails the setup at once with the error sftp() throws, ending the client once", async () => {
      let ended = 0;
      const client = Object.assign(new EventEmitter(), {
        sftp: () => {
          throw new Error("Not connected");
        },
        end: () => {
          ended += 1;
        },
      });
      const escaped: string[] = [];
      const onEscaped = (reason: unknown): void => void escaped.push(reason instanceof Error ? reason.message : String(reason));
      process.on("unhandledRejection", onEscaped);
      const instance = new SshTranscriptReader(config, {} as never, { timeoutMs: 60_000, connect: async () => client as unknown as Client });
      let outcome: unknown = "pending";
      void instance.size("/fixture.jsonl").then(
        () => (outcome = "resolved"),
        (error: Error) => (outcome = error.message),
      );
      try {
        await wait(20);
      } finally {
        process.off("unhandledRejection", onEscaped);
        instance.close();
      }
      expect({ outcome, escaped, ended }).toEqual({ outcome: "Not connected", escaped: [], ended: 1 });
    });
  });

  describe("lazy SFTP open, relay locate, and locate cache", () => {
    it("never opens SFTP for exec-only calls, and opens SFTP once lazily on first SFTP use", async () => {
      const { instance, sftp, clients } = reader();
      sftp.files.set(path, Buffer.from("hello\n"));
      const ref = makeSessionRef("claude", { kind: "id", id })!;

      expect(await instance.locate(ref)).toBe(path);
      expect(await instance.runReadOnlyCommand("echo ok", 1024)).toBe(path + "\n");
      const out = await instance.run({ text: "echo ok", intent: { kind: "git-log", folder: "/tmp", since: 0, maxCount: 1 } }, 1024);
      expect(Buffer.from(out.bytes).toString("utf8")).toBe(path + "\n");
      expect(clients.length).toBe(1);
      expect(clients[0]!.sftpOpens).toBe(0);

      expect(await instance.size(path)).toBe(6);
      expect(clients[0]!.sftpOpens).toBe(1);
      expect(Buffer.from(await instance.read(path, 0, 6)).toString()).toBe("hello\n");
      expect(clients[0]!.sftpOpens).toBe(1);
    });

    it("routes locate through the open relay when supported and caches hits until ENOENT, inode change, or reconnect", async () => {
      const frames: Record<string, unknown>[] = [];
      let locateReplyPath = path;
      let currentIno = 42;
      let fileGone = false;
      let relay: RelayClient;
      let connectCount = 0;

      const makeRelay = (advertiseLocate: boolean): RelayClient => {
        const client = new RelayClient(
          {
            write: (raw) => {
              const frame = JSON.parse(raw) as Record<string, unknown>;
              frames.push(frame);
              queueMicrotask(() => {
                if (frame["relay"] === "locate") {
                  client.data(
                    Buffer.from(
                      JSON.stringify({
                        relay: "locate",
                        id: frame["id"],
                        matches: fileGone ? [] : [{ path: locateReplyPath, mtime: 1_700_000_000, size: 12, ino: currentIno, dev: 1 }],
                      }) + "\n",
                    ),
                  );
                } else if (frame["relay"] === "read") {
                  if (fileGone) {
                    client.data(Buffer.from(JSON.stringify({ relay: "gone", id: frame["id"] }) + "\n"));
                  } else {
                    const max = typeof frame["max"] === "number" ? frame["max"] : 5;
                    const payload = Buffer.from("hello").subarray(0, max);
                    client.data(
                      Buffer.from(
                        JSON.stringify({
                          relay: "read",
                          id: frame["id"],
                          size: 5,
                          ino: currentIno,
                          offset: 0,
                          data: payload.toString("base64"),
                        }) + "\n",
                      ),
                    );
                  }
                }
              });
            },
            close: () => undefined,
          },
          "/fake/herdr.sock",
        );
        const hello = advertiseLocate ? { relay: "hello", v: 1, caps: ["locate"] } : { relay: "hello", v: 1 };
        client.data(Buffer.from(JSON.stringify(hello) + "\n"));
        return client;
      };

      relay = makeRelay(true);
      const fakeSftp = new FakeSftp();
      const sshClients: FakeClient[] = [];
      const instance = new SshTranscriptReader({ host: "box", port: 22, username: "me", privateKeyPath: "/k", herdrSession: "default" }, {} as never, {
        timeoutMs: 1_000,
        relay: async () => relay,
        connect: async () => {
          connectCount += 1;
          const c = new FakeClient(fakeSftp);
          sshClients.push(c);
          return c as unknown as Client;
        },
      });

      const ref = makeSessionRef("claude", { kind: "id", id })!;
      // First locate uses relay, never opens SSH/exec.
      expect(await instance.locate(ref)).toBe(path);
      expect(connectCount).toBe(0);
      expect(frames.filter((f) => f["relay"] === "locate").length).toBe(1);

      // Second locate hits cache (no extra relay locate frame).
      expect(await instance.locate(ref)).toBe(path);
      expect(frames.filter((f) => f["relay"] === "locate").length).toBe(1);

      // ENOENT on size() invalidates the cached path.
      fileGone = true;
      await expect(instance.size(path)).rejects.toBeInstanceOf(TranscriptNotFoundError);
      fileGone = false;
      expect(await instance.locate(ref)).toBe(path);
      expect(frames.filter((f) => f["relay"] === "locate").length).toBe(2);

      // Inode change observed by size() invalidates the cached path.
      currentIno = 99;
      expect(await instance.size(path)).toBe(5);
      expect(await instance.locate(ref)).toBe(path);
      expect(frames.filter((f) => f["relay"] === "locate").length).toBe(3);

      // Relay reconnect (old relay ends, new relay installed) bumps connectionEpoch and invalidates cache.
      relay.close("reconnecting");
      relay = makeRelay(true);
      expect(await instance.locate(ref)).toBe(path);
      expect(frames.filter((f) => f["relay"] === "locate").length).toBe(4);

      // Older relay without locate capability falls back cleanly to SSH exec (without opening SFTP).
      relay.close("old");
      relay = makeRelay(false);
      expect(await instance.locate(ref)).toBe(path);
      expect(connectCount).toBe(1);
      expect(sshClients[0]!.commands).toEqual([locateCommand(ref)]);
      expect(sshClients[0]!.sftpOpens).toBe(0);
    });

    it("invalidates exec-located cache entries on SFTP ENOENT and on SSH reconnect", async () => {
      const { instance, sftp, clients } = reader();
      const ref = makeSessionRef("claude", { kind: "id", id })!;

      expect(await instance.locate(ref)).toBe(path);
      expect(await instance.locate(ref)).toBe(path);
      expect(clients[0]!.commands.length).toBe(1);

      // SFTP ENOENT invalidates the cached path.
      await expect(instance.size(path)).rejects.toBeInstanceOf(TranscriptNotFoundError);
      expect(await instance.locate(ref)).toBe(path);
      expect(clients[0]!.commands.length).toBe(2);

      // SSH connection drop bumps connectionEpoch and invalidates cache.
      sftp.files.set(path, Buffer.from("ok"));
      clients[0]!.emit("close");
      expect(await instance.locate(ref)).toBe(path);
      expect(clients.length).toBe(2);
      expect(clients[1]!.commands.length).toBe(1);
    });

    it("never falls back to exec on refused_path/bad_frame, but falls back on incomplete and truncated onlyOne", async () => {
      let replyMode: "refused_path" | "bad_frame" | "incomplete" | "truncated_onlyone" = "refused_path";
      const piPath = `/home/me/.pi/agent/sessions/--tmp-a--/2026-01-01_${id}.jsonl`;
      const relay = new RelayClient(
        {
          write: (raw) => {
            const frame = JSON.parse(raw) as Record<string, unknown>;
            queueMicrotask(() => {
              if (frame["relay"] !== "locate") return;
              if (replyMode === "truncated_onlyone") {
                relay.data(
                  Buffer.from(
                    JSON.stringify({
                      relay: "locate",
                      id: frame["id"],
                      truncated: true,
                      matches: [{ path: piPath, mtime: 100, size: 10, ino: 7, dev: 1 }],
                    }) + "\n",
                  ),
                );
              } else {
                relay.data(
                  Buffer.from(
                    JSON.stringify({
                      relay: "error",
                      id: frame["id"],
                      code: replyMode,
                      detail: replyMode,
                    }) + "\n",
                  ),
                );
              }
            });
          },
          close: () => undefined,
        },
        "/fake/herdr.sock",
      );
      relay.data(Buffer.from(JSON.stringify({ relay: "hello", v: 1, caps: ["locate"] }) + "\n"));

      const fakeSftp = new FakeSftp();
      const sshClients: FakeClient[] = [];
      let nextExecReply = path + "\n";
      const instance = new SshTranscriptReader({ host: "box", port: 22, username: "me", privateKeyPath: "/k", herdrSession: "default" }, {} as never, {
        timeoutMs: 1_000,
        relay: async () => relay,
        connect: async () => {
          const c = new FakeClient(fakeSftp);
          c.output = nextExecReply;
          sshClients.push(c);
          return c as unknown as Client;
        },
      });

      const claudeRef = makeSessionRef("claude", { kind: "id", id })!;
      replyMode = "refused_path";
      await expect(instance.locate(claudeRef)).rejects.toSatisfy(
        (error: unknown) => error instanceof RelayRefusedError && error.code === "refused_path",
      );
      expect(sshClients.length).toBe(0);

      replyMode = "bad_frame";
      await expect(instance.locate(claudeRef)).rejects.toSatisfy(
        (error: unknown) => error instanceof RelayRefusedError && error.code === "bad_frame",
      );
      expect(sshClients.length).toBe(0);

      // incomplete falls back to SSH exec.
      replyMode = "incomplete";
      expect(await instance.locate(claudeRef)).toBe(path);
      expect(sshClients.length).toBe(1);
      expect(sshClients[0]!.commands).toEqual([locateCommand(claudeRef)]);

      // onlyOne with truncated: true falls back to SSH exec rather than trusting uniqueness.
      const piRef = makeSessionRef("pi", { kind: "id", id })!;
      replyMode = "truncated_onlyone";
      sshClients[0]!.output = piPath + "\n";
      nextExecReply = piPath + "\n";
      expect(await instance.locate(piRef)).toBe(piPath);
      expect(sshClients[0]!.commands.length).toBe(2);
      expect(sshClients[0]!.commands[1]).toBe(locateCommand(piRef));
    });

    it("bypasses locate cache for folder lookups, antigravity promotion, and onlyOne formats while caching stable IDs", async () => {
      const { instance, clients } = reader();
      const folderRef = makeSessionRef("claude", { kind: "folder", folder: "/home/me/proj" })!;
      const folderA = `/home/me/.claude/projects/-home-me-proj/${id}.jsonl`;
      const folderB = `/home/me/.claude/projects/-home-me-proj/${id2}.jsonl`;

      // Folder lookups are never cached: a newer transcript is observed immediately.
      expect(await instance.locate(folderRef)).toBe(folderA);
      clients[0]!.output = folderB + "\n";
      expect(await instance.locate(folderRef)).toBe(folderB);
      expect(clients[0]!.commands.length).toBe(2);

      // Antigravity lookups are never cached: short->full promotion is observed immediately.
      const agyRef = makeSessionRef("antigravity", { kind: "id", id })!;
      const agyShort = `/home/me/.gemini/antigravity-cli/brain/${id}/.system_generated/logs/transcript.jsonl`;
      const agyFull = `/home/me/.gemini/antigravity-cli/brain/${id}/.system_generated/logs/transcript_full.jsonl`;
      clients[0]!.output = agyShort + "\n";
      expect(await instance.locate(agyRef)).toBe(agyShort);
      clients[0]!.output = agyFull + "\n";
      expect(await instance.locate(agyRef)).toBe(agyFull);

      // onlyOne formats (pi) are never cached: a newly appearing duplicate turns locate into null.
      const piRef = makeSessionRef("pi", { kind: "id", id })!;
      const piPath = `/home/me/.pi/agent/sessions/--tmp-a--/2026-01-01_${id}.jsonl`;
      clients[0]!.output = piPath + "\n";
      expect(await instance.locate(piRef)).toBe(piPath);
      clients[0]!.output = "";
      expect(await instance.locate(piRef)).toBeNull();

      // Stable IDs (codex, cursor) are still cached across repeat locate calls.
      const codexRef = makeSessionRef("codex", { kind: "id", id })!;
      const codexPath = `/home/me/.codex/sessions/2026/01/01/rollout-2026-01-01-${id}.jsonl`;
      clients[0]!.output = codexPath + "\n";
      const before = clients[0]!.commands.length;
      expect(await instance.locate(codexRef)).toBe(codexPath);
      expect(await instance.locate(codexRef)).toBe(codexPath);
      expect(clients[0]!.commands.length).toBe(before + 1);
    });

    it("evicts a cached locate path when a store-backed size() or read() throws TranscriptNotFoundError", async () => {
      const cursorRef = makeSessionRef("cursor", { kind: "id", id })!;
      const oldStore = `/home/me/.cursor/chats/0123456789abcdef0123456789abcdef/${id}/store.db`;
      const newStore = `/home/me/.cursor/chats/fedcba9876543210fedcba9876543210/${id}/store.db`;

      let reply = oldStore + "\n";
      const fakeSftp = new FakeSftp();
      const sshClients: FakeClient[] = [];
      const cursorReader = new SshTranscriptReader({ host: "box", port: 22, username: "me", privateKeyPath: "/k", herdrSession: "default" }, {} as never, {
        timeoutMs: 1_000,
        connect: async () => {
          const c = new FakeClient(fakeSftp);
          c.output = reply;
          sshClients.push(c);
          return c as unknown as Client;
        },
      });

      expect(await cursorReader.locate(cursorRef)).toBe(oldStore);
      expect(await cursorReader.locate(cursorRef)).toBe(oldStore);
      expect(sshClients[0]!.commands.length).toBe(1);

      // Missing store.db makes store.size() throw TranscriptNotFoundError and evicts oldStore from cache.
      await expect(cursorReader.size(oldStore)).rejects.toBeInstanceOf(TranscriptNotFoundError);
      sshClients[0]!.output = newStore + "\n";
      reply = newStore + "\n";
      expect(await cursorReader.locate(cursorRef)).toBe(newStore);
      expect(sshClients[0]!.commands.length).toBe(2);

      // Also verify store.read() eviction on TranscriptNotFoundError.
      await expect(cursorReader.read(newStore, 0, 64)).rejects.toBeInstanceOf(TranscriptNotFoundError);
      sshClients[0]!.output = oldStore + "\n";
      expect(await cursorReader.locate(cursorRef)).toBe(oldStore);
      expect(sshClients[0]!.commands.length).toBe(3);
    });
  });
});
