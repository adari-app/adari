// A far machine for the menu above the message box: invented folders, files
// and links (realpath and stat follow links as SFTP's do; a loop or a dangling
// link does not resolve), reached over one link of `roundTripMs` a round trip
// (226 ms by default, the far link of test/slash-links.test.ts). The app's own
// readers sit on it: the real SshTranscriptReader over a fake ssh2 client
// (SFTP's realpath, readdir, stat, open, read and close) and, in "relay" mode,
// the real RelayClient over a fake relay pipe that answers `read` as
// adari-relay.pl does (a regular file inside home only, its size and at most
// `max` bytes in one trip; docs/relay.md) and a Herdr request line with a
// short reply. Each request is answered one round trip after it is sent, its
// reply bytes on one downstream line at `bytesPerMs` in the order they were
// sent (Infinity: the latency alone). Timers are setTimeout: a test drives
// them with vitest's fake clock. Every request is recorded with its path, and
// the most out at once is kept.

import { EventEmitter } from "node:events";

import { SshTranscriptReader } from "../../src/main/chat/ssh-reader";
import { MemoryPinStore, PinningHostKeyPolicy } from "../../src/main/herdr/host-key-pinning";
import { RelayClient } from "../../src/main/herdr/relay";

export type FarNode = { readonly file: string } | { readonly link: string } | "folder";

/** One request on the link: an SFTP call, a relay read or a Herdr request line (`herdr`). */
export interface FarAsked {
  readonly call: "realpath" | "readdir" | "stat" | "open" | "read" | "close" | "relay-read" | "herdr";
  readonly path: string;
  readonly sentAt: number;
  doneAt: number;
}

export interface FarLink {
  readonly roundTripMs: number;
  /** The downstream rate in bytes a millisecond (Infinity: no queue of bytes). */
  readonly bytesPerMs: number;
}

export const farHome = "/home/sam";
const encoder = new TextEncoder();
const noSuchFile = (): Error => Object.assign(new Error("No such file"), { code: 2 });

export class FarMachine {
  readonly asked: FarAsked[] = [];
  mostOut = 0;
  private out = 0;
  private downFreeAt = 0;
  private readonly tree = new Map<string, FarNode>();
  private client: RelayClient | null = null;
  private readonly handles = new Map<string, string>();
  private nextHandle = 0;

  constructor(
    nodes: Record<string, FarNode>,
    readonly link: FarLink = { roundTripMs: 226, bytesPerMs: Infinity },
  ) {
    this.tree.set(farHome, "folder");
    for (const [path, node] of Object.entries(nodes)) this.put(path, node);
  }

  /** Adds (or replaces) a node, the folders above it too. */
  put(path: string, node: FarNode): void {
    this.tree.set(path, node);
    for (let at = path.lastIndexOf("/"); at > 0; at = path.lastIndexOf("/", at - 1)) {
      const parent = path.slice(0, at);
      if (!this.tree.has(parent)) this.tree.set(parent, "folder");
    }
  }

  /** Takes a node out (and everything under it). */
  remove(path: string): void {
    for (const key of Array.from(this.tree.keys())) if (key === path || key.startsWith(`${path}/`)) this.tree.delete(key);
  }

  /** Requests asked of `call` (all when absent). */
  count(call?: FarAsked["call"]): number {
    return call === undefined ? this.asked.length : this.asked.filter((ask) => ask.call === call).length;
  }

  /** Requests out now. */
  get outNow(): number {
    return this.out;
  }

  /** The real path, links followed component by component (40 at most: a loop does not resolve); null when missing. */
  resolve(path: string): string | null {
    const start = path === "." ? farHome : path;
    if (!start.startsWith("/")) return null;
    let pending = start.slice(1).split("/");
    let real = "";
    let hops = 0;
    while (pending.length > 0) {
      const part = pending.shift()!;
      if (part === "" || part === ".") continue;
      if (part === "..") {
        real = real.slice(0, Math.max(0, real.lastIndexOf("/")));
        continue;
      }
      const next = `${real}/${part}`;
      const node = this.tree.get(next);
      if (node === undefined) return null;
      if (typeof node === "object" && "link" in node) {
        hops += 1;
        if (hops > 40) return null;
        const target = node.link.startsWith("/") ? node.link : `${real}/${node.link}`;
        pending = [...target.slice(1).split("/"), ...pending];
        real = "";
        continue;
      }
      real = next;
    }
    return real === "" ? "/" : real;
  }

  private nodeAt(path: string): FarNode | undefined {
    const real = this.resolve(path);
    return real === null ? undefined : this.tree.get(real);
  }

  private fileBytes(path: string): Uint8Array | null {
    const node = this.nodeAt(path);
    return node !== undefined && node !== "folder" && "file" in node ? encoder.encode(node.file) : null;
  }

  /** A request whose reply is `wire` bytes: `then` when it arrives. */
  private request(call: FarAsked["call"], path: string, wire: number, then: () => void): void {
    const now = Date.now();
    const ask: FarAsked = { call, path, sentAt: now, doneAt: 0 };
    this.asked.push(ask);
    this.out += 1;
    this.mostOut = Math.max(this.mostOut, this.out);
    const half = this.link.roundTripMs / 2;
    const start = Math.max(now + half, this.downFreeAt);
    this.downFreeAt = Number.isFinite(this.link.bytesPerMs) ? start + wire / this.link.bytesPerMs : start;
    const at = this.downFreeAt + half;
    ask.doneAt = at;
    setTimeout(
      () => {
        this.out -= 1;
        then();
      },
      Math.max(0, Math.ceil(at - now)),
    );
  }

  // MARK: SFTP

  private sftp(): unknown {
    return {
      realpath: (path: string, done: (error: unknown, real?: string) => void): void => {
        this.request("realpath", path, 80 + path.length, () => {
          const real = this.resolve(path);
          if (real === null) done(noSuchFile());
          else done(undefined, real);
        });
      },
      readdir: (folder: string, done: (error: unknown, entries: unknown[]) => void): void => {
        const real = this.resolve(folder);
        const names = new Set<string>();
        if (real !== null && this.tree.get(real) === "folder") {
          for (const path of this.tree.keys()) if (path.startsWith(`${real}/`)) names.add(path.slice(real.length + 1).split("/")[0]!);
        }
        const wire = 40 + [...names].reduce((sum, name) => sum + name.length * 2 + 80, 0);
        this.request("readdir", folder, wire, () => {
          if (real === null || this.tree.get(real) !== "folder") done(noSuchFile(), []);
          else done(undefined, [...names].map((filename) => ({ filename })));
        });
      },
      stat: (path: string, done: (error: unknown, stats?: unknown) => void): void => {
        this.request("stat", path, 120, () => {
          const node = this.nodeAt(path);
          if (node === undefined) done(noSuchFile());
          else {
            const bytes = this.fileBytes(path);
            done(undefined, { size: bytes?.length ?? 4_096, mtime: 1, isFile: () => bytes !== null });
          }
        });
      },
      open: (path: string, _flags: string, done: (error: unknown, handle?: Buffer) => void): void => {
        this.request("open", path, 80, () => {
          if (this.fileBytes(path) === null) {
            done(noSuchFile());
            return;
          }
          this.nextHandle += 1;
          const handle = `h${this.nextHandle}`;
          this.handles.set(handle, path);
          done(undefined, Buffer.from(handle));
        });
      },
      read: (handle: Buffer, buffer: Uint8Array, at: number, length: number, position: number, done: (error: unknown, bytesRead: number) => void): void => {
        const path = this.handles.get(handle.toString()) ?? "";
        const bytes = this.fileBytes(path) ?? new Uint8Array(0);
        const part = bytes.subarray(Math.min(position, bytes.length), Math.min(bytes.length, position + length));
        this.request("read", path, part.length + 40, () => {
          buffer.set(part, at);
          done(undefined, part.length);
        });
      },
      close: (handle: Buffer, done: () => void): void => {
        const path = this.handles.get(handle.toString()) ?? "";
        this.handles.delete(handle.toString());
        this.request("close", path, 40, done);
      },
    };
  }

  /** An ssh2 client on the transcript connection (already connected: no handshake on the clock). */
  private sshClient(): unknown {
    const client = new EventEmitter() as EventEmitter & Record<string, unknown>;
    client["sftp"] = (done: (error: Error | undefined, sftp: unknown) => void): void => done(undefined, this.sftp());
    client["exec"] = (): void => {
      throw new Error("the far machine runs no command");
    };
    client["end"] = (): void => {
      client.emit("end");
    };
    return client;
  }

  // MARK: the relay

  /** The relay on the command connection, up (its hello in); the same one every call. */
  relay(): RelayClient {
    if (this.client !== null) return this.client;
    const client = new RelayClient({ write: (line) => this.relayLine(line), close: () => undefined }, "/fake/herdr.sock");
    client.data(Buffer.from('{"relay":"hello","v":1}\n'));
    this.client = client;
    return client;
  }

  private reply(call: FarAsked["call"], path: string, frame: Record<string, unknown>): void {
    const line = JSON.stringify(frame) + "\n";
    this.request(call, path, Buffer.byteLength(line), () => this.client?.data(Buffer.from(line)));
  }

  private relayLine(line: string): void {
    const frame = JSON.parse(line) as Record<string, unknown>;
    const id = frame["id"];
    if (frame["relay"] === undefined) {
      // A Herdr request the relay forwards (a send): a short reply.
      this.reply("herdr", String(frame["method"] ?? ""), { id, result: { type: "ok" } });
      return;
    }
    if (frame["relay"] !== "read") return;
    const path = String(frame["path"]);
    const real = this.resolve(path);
    const node = real === null ? undefined : this.tree.get(real);
    if (node === undefined) {
      this.reply("relay-read", path, { relay: "gone", id });
      return;
    }
    // A regular file whose real path is inside home only, as adari-relay.pl takes it.
    if (node === "folder" || !("file" in node) || !(real === farHome || real!.startsWith(`${farHome}/`))) {
      this.reply("relay-read", path, { relay: "error", id, code: "refused_path", detail: "not a regular file inside home" });
      return;
    }
    const bytes = encoder.encode(node.file);
    const offset = Number(frame["offset"] ?? 0);
    const max = Math.min(4 * 1_024 * 1_024, Number(frame["max"] ?? 4 * 1_024 * 1_024));
    const slice = bytes.subarray(Math.min(offset, bytes.length), Math.min(bytes.length, offset + max));
    this.reply("relay-read", path, { relay: "read", id, size: bytes.length, ino: 1, offset, data: Buffer.from(slice).toString("base64") });
  }

  /** The app's transcript reader on this machine: relay reads while `mode` is relay, SFTP otherwise. */
  reader(mode: "relay" | "sftp"): SshTranscriptReader {
    const relay = mode === "relay" ? this.relay() : null;
    const config = { host: "far.invalid", port: 22, username: "sam", privateKeyPath: "", herdrSession: "default" };
    return new SshTranscriptReader(config, new PinningHostKeyPolicy(new MemoryPinStore()), {
      timeoutMs: 120_000,
      connect: async () => this.sshClient() as never,
      ...(relay === null ? {} : { relay: async () => relay }),
    });
  }
}

export const farSkill = (name: string, description: string): FarNode => ({ file: `---\nname: ${name}\ndescription: ${description}\n---\n\nThe body.\n` });
export const farCommand = (description: string): FarNode => ({ file: `---\ndescription: ${description}\n---\nSteps.\n` });
