// Port forwards: another machine's loopback port reached from this Mac over the
// SSH trust it already has (a direct-tcpip channel, RFC 4254 7.2), nothing
// installed or started on that machine and no relay in the path.
//
// One forward per (machine, remote port). Each has its own listener on this
// Mac's 127.0.0.1, and a twin on ::1 at the same port so a browser that tries
// localhost on ::1 first never lands on another local server. The same port as
// the remote one comes first (origins, OAuth redirect addresses and dev-server
// pins name it); when it is busy here, an ephemeral port is used instead. Each
// accepted connection opens one channel to the machine's own 127.0.0.1 (then
// ::1 when that refuses: a Node server that bound localhost may listen on ::1
// only), never to a host taken from a link, so a link can never reach past the
// machine's loopback.
//
// The channels ride a dedicated ssh2 client per machine, opened lazily with
// connectSsh (host-key pinning, the sign-in latch, keepalives), so a page's
// heavy traffic never stalls the commands and the relay on the main client.
// A dropped client is opened again by the next connection; the listeners stay.
// A forward ends on Stop, when its machine is edited or removed, at quit, or
// after a quarter hour with no connection at all.
//
// T3 Code's LoopbackTunnel (apps/desktop/src/preview/LoopbackTunnel.ts:
// forward, serveForward, the 64-connection cap and the 8 ephemeral tries), over
// SSH instead of its WebSocket tunnel.

import { AsyncLocalStorage } from "node:async_hooks";
import net, { type AddressInfo, type Server, type Socket } from "node:net";
import type { Duplex } from "node:stream";

import type { Client } from "ssh2";
import { disposeSshClient } from "./ssh";

import type { LoopbackFamily, PortForwardView } from "../../shared/ipc-contract";

/** At most this many live connections per forward; more are closed at once (T3's MAX_FORWARD_CONNECTIONS). */
export const maxForwardConnections = 64;
/** Ephemeral binds tried before giving up (T3's EPHEMERAL_BIND_ATTEMPTS). */
export const ephemeralBindAttempts = 8;
/** How long one connection waits for its channel (T3's CONNECT_TIMEOUT). */
export const forwardDialTimeoutMs = 10_000;
/** A forward with no connection for this long is stopped. */
export const forwardIdleStopMs = 15 * 60_000;
/** How often idle forwards are looked for. */
export const forwardIdleCheckMs = 60_000;

/** SSH_OPEN_ADMINISTRATIVELY_PROHIBITED: the server's AllowTcpForwarding (or PermitOpen) refuses. */
export const channelOpenProhibited = 1;
/** SSH_OPEN_CONNECT_FAILED: the server could not connect (nothing listening there). */
export const channelOpenConnectFailed = 2;

/** The remote loopback addresses a channel may name, in the order tried. */
export type RemoteLoopback = "127.0.0.1" | "::1";

const requestedFamilyStorage = new AsyncLocalStorage<LoopbackFamily | undefined>();

/** Runs `work` with an ambient requested loopback family for bridges that forward only `(hostId, remotePort)`. */
export function withLoopbackFamily<T>(family: LoopbackFamily | undefined, work: () => T): T {
  return requestedFamilyStorage.run(family, work);
}

/** What a forward needs of an SSH client (sshForwardClient adapts ssh2's). */
export interface ForwardClient {
  /** A direct-tcpip channel; rejects with an error whose `reason` is the server's open-failure code. */
  forwardOut(srcIP: string, srcPort: number, dstIP: RemoteLoopback, dstPort: number): Promise<Duplex>;
  close(): void;
  onClose(listener: () => void): void;
}

/** ssh2's client as a ForwardClient. */
export function sshForwardClient(client: Client): ForwardClient {
  return {
    forwardOut: (srcIP, srcPort, dstIP, dstPort) =>
      new Promise<Duplex>((resolve, reject) => {
        try {
          client.forwardOut(srcIP, srcPort, dstIP, dstPort, (error, channel) => {
            if (error) reject(error);
            else resolve(channel);
          });
        } catch (error) {
          // ssh2 throws "Not connected" when the connection has gone.
          reject(error instanceof Error ? error : new Error(String(error)));
        }
      }),
    close: () => disposeSshClient(client),
    onClose: (listener) => {
      client.once("close", listener);
    },
  };
}

/** The open-failure code an error carries (ssh2 sets `reason`), or null. */
export function channelOpenReason(error: unknown): number | null {
  const reason = (error as { reason?: unknown } | null)?.reason;
  return typeof reason === "number" ? reason : null;
}

export type PortForwardFailure = "nothing-listening" | "forwarding-refused" | "offline" | "no-local-port" | "stopped";

/** Why a forward could not start, in words for the toast. */
export class PortForwardError extends Error {
  constructor(
    readonly failure: PortForwardFailure,
    message: string,
  ) {
    super(message);
    this.name = "PortForwardError";
  }
}

/** One live forward as the page sees it. */
export type PortForwardInfo = PortForwardView;

/** The local listening side, a seam so tests can stand in for the kernel's answers. */
export interface ForwardListenerSeams {
  /** Starts listening on host:port (0: any free port); rejects with the bind error (code EADDRINUSE, EACCES…). */
  listen(server: Server, host: "127.0.0.1" | "::1", port: number): Promise<void>;
  /** Whether something on this Mac already answers on 127.0.0.1 or ::1 at the port. */
  answersLocally(port: number): Promise<boolean>;
}

export interface PortForwardOptions {
  /** A new dedicated client for the machine (main: connectSsh with the machine's config and latch). */
  openClient(hostId: string, signal?: AbortSignal): Promise<ForwardClient>;
  /** The machine's name for messages (absent: its id). */
  hostLabel?(hostId: string): string;
  /** The list after any change (a forward started or stopped, a connection came or went). */
  changed?(list: readonly PortForwardInfo[]): void;
  /** Bind the ::1 twin (absent: true). */
  readonly ipv6?: boolean;
  readonly maxConnections?: number;
  readonly dialTimeoutMs?: number;
  readonly idleStopMs?: number;
  readonly idleCheckMs?: number;
  readonly now?: () => number;
  readonly listener?: Partial<ForwardListenerSeams>;
}

interface Forward {
  readonly key: string;
  readonly hostId: string;
  readonly remotePort: number;
  readonly family: LoopbackFamily | undefined;
  readonly localPort: number;
  readonly samePort: boolean;
  readonly servers: Server[];
  readonly sockets: Set<Socket>;
  /** The remote loopback that answered last (tried first next time). */
  dst: RemoteLoopback;
  lastActive: number;
  closed: boolean;
}

const forwardKey = (hostId: string, remotePort: number, family?: LoopbackFamily): string =>
  family === undefined ? `${hostId}\n${remotePort}` : `${hostId}\n${remotePort}\n${family}`;

function describe(error: unknown): string {
  return error instanceof Error ? error.message : String(error);
}

function errorCode(error: unknown): string | undefined {
  const code = (error as { code?: unknown } | null)?.code;
  return typeof code === "string" ? code : undefined;
}

/** Listens with the kernel (exclusive: never shares a handle with a cluster worker). */
function kernelListen(server: Server, host: "127.0.0.1" | "::1", port: number): Promise<void> {
  return new Promise((resolve, reject) => {
    const failed = (error: Error): void => reject(error);
    server.once("error", failed);
    server.listen({ host, port, exclusive: true }, () => {
      server.removeListener("error", failed);
      resolve();
    });
  });
}

/** Connects once to host:port on this Mac; true when something accepts within a moment. */
function answersAt(host: "127.0.0.1" | "::1", port: number, timeoutMs = 300): Promise<boolean> {
  return new Promise((resolve) => {
    const socket = net.connect({ host, port });
    const done = (answer: boolean): void => {
      clearTimeout(timer);
      socket.destroy();
      resolve(answer);
    };
    const timer = setTimeout(() => done(false), timeoutMs);
    socket.once("connect", () => done(true));
    socket.once("error", () => done(false));
  });
}

async function kernelAnswersLocally(port: number): Promise<boolean> {
  const [v4, v6] = await Promise.all([answersAt("127.0.0.1", port), answersAt("::1", port)]);
  return v4 || v6;
}

function closeServer(server: Server): void {
  try {
    server.close();
  } catch {
    // Never listened.
  }
}

/** The bind errors that mean this Mac has no IPv6 loopback (the twin is skipped, not counted as busy). */
const noIpv6Codes = new Set(["EADDRNOTAVAIL", "EAFNOSUPPORT", "EPROTONOSUPPORT"]);

export class PortForwardManager {
  private readonly forwards = new Map<string, Forward>();
  private readonly pending = new Map<string, Promise<PortForwardInfo>>();
  private readonly clients = new Map<string, { promise: Promise<ForwardClient>; readonly abort: AbortController }>();
  /** Bumped by stopHost: a start that began before it does not install its forward. */
  private readonly generations = new Map<string, number>();
  private idleTimer: ReturnType<typeof setInterval> | null = null;
  private readonly seams: ForwardListenerSeams;

  constructor(private readonly options: PortForwardOptions) {
    this.seams = {
      listen: options.listener?.listen ?? kernelListen,
      answersLocally: options.listener?.answersLocally ?? kernelAnswersLocally,
    };
  }

  private now(): number {
    return this.options.now?.() ?? Date.now();
  }

  private label(hostId: string): string {
    return this.options.hostLabel?.(hostId) ?? hostId;
  }

  /** Every live forward, oldest first. */
  list(): PortForwardInfo[] {
    return [...this.forwards.values()].map((forward) => this.info(forward));
  }

  /** The live forward for the machine's port, or null. */
  find(hostId: string, remotePort: number, family?: LoopbackFamily): PortForwardInfo | null {
    const exact = this.forwards.get(forwardKey(hostId, remotePort, family));
    if (exact !== undefined) return this.info(exact);
    if (family !== undefined) return null;
    for (const forward of this.forwards.values()) {
      if (forward.hostId === hostId && forward.remotePort === remotePort) return this.info(forward);
    }
    return null;
  }

  private info(forward: Forward): PortForwardInfo {
    return {
      hostId: forward.hostId,
      hostLabel: this.label(forward.hostId),
      remotePort: forward.remotePort,
      localPort: forward.localPort,
      samePort: forward.samePort,
      sockets: forward.sockets.size,
    };
  }

  private changed(): void {
    this.options.changed?.(this.list());
  }

  /**
   * The forward for the machine's port: the live one when there is one (or the one starting), else a new one.
   * Before it listens, the machine is reached and the port dialled once, so a refusal says why (nothing listening,
   * forwarding not allowed, the machine offline) instead of a browser's blank error.
   */
  ensure(hostId: string, remotePort: number, family?: LoopbackFamily): Promise<PortForwardInfo> {
    if (!Number.isInteger(remotePort) || remotePort < 1 || remotePort > 65_535) {
      return Promise.reject(new PortForwardError("nothing-listening", `Port ${String(remotePort)} is not a port.`));
    }
    const requestedFamily = family ?? requestedFamilyStorage.getStore();
    const key = forwardKey(hostId, remotePort, requestedFamily);
    const live = this.forwards.get(key);
    if (live !== undefined) return Promise.resolve(this.info(live));
    const waiting = this.pending.get(key);
    if (waiting !== undefined) return waiting;
    const started = this.start(hostId, remotePort, requestedFamily).finally(() => {
      if (this.pending.get(key) === started) this.pending.delete(key);
      // A start that failed (or was stopped) leaves no forward: its client goes when nothing else of the machine needs it.
      this.releaseIfUnused(hostId);
    });
    this.pending.set(key, started);
    return started;
  }

  private async start(hostId: string, remotePort: number, family?: LoopbackFamily): Promise<PortForwardInfo> {
    const generation = this.generations.get(hostId) ?? 0;
    const stale = (): boolean => (this.generations.get(hostId) ?? 0) !== generation;
    let client: ForwardClient;
    try {
      client = await this.client(hostId);
    } catch (error) {
      if (stale()) throw new PortForwardError("stopped", `The forward to ${this.label(hostId)} was stopped.`);
      throw new PortForwardError("offline", `Could not reach ${this.label(hostId)}: ${describe(error)}`);
    }
    if (stale()) throw new PortForwardError("stopped", `The forward to ${this.label(hostId)} was stopped.`);
    const initialDst: RemoteLoopback = family === "ipv6" ? "::1" : "127.0.0.1";
    const probe = await this.withDeadline(
      hostId,
      this.dialFamilies(client, hostId, remotePort, initialDst, 0, family),
      (late) => late.stream.destroy(),
    );
    probe.stream.destroy();
    if (stale()) throw new PortForwardError("stopped", `The forward to ${this.label(hostId)} was stopped.`);
    const bound = await this.bind(remotePort);
    if (stale()) {
      bound.servers.forEach(closeServer);
      throw new PortForwardError("stopped", `The forward to ${this.label(hostId)} was stopped.`);
    }
    const forward: Forward = {
      key: forwardKey(hostId, remotePort, family),
      hostId,
      remotePort,
      family,
      localPort: bound.localPort,
      samePort: bound.samePort,
      servers: bound.servers,
      sockets: new Set(),
      dst: probe.dst,
      lastActive: this.now(),
      closed: false,
    };
    for (const server of forward.servers) {
      server.on("connection", (socket: Socket) => this.accept(forward, socket));
      // A listener's later error (rare: the descriptor failed) ends the forward rather than the process.
      server.on("error", () => this.stop(hostId, remotePort, family));
    }
    this.forwards.set(forward.key, forward);
    this.armIdle();
    this.changed();
    return this.info(forward);
  }

  /** The machine's forward client: the one held, the one being opened, or a new one. */
  private client(hostId: string): Promise<ForwardClient> {
    const held = this.clients.get(hostId);
    if (held !== undefined) return held.promise;
    const abort = new AbortController();
    const entry: { promise: Promise<ForwardClient>; readonly abort: AbortController } = {
      promise: Promise.resolve() as unknown as Promise<ForwardClient>,
      abort,
    };
    const opening: Promise<ForwardClient> = this.options.openClient(hostId, abort.signal).then((client) => {
      if (abort.signal.aborted || this.clients.get(hostId) !== entry) {
        client.close();
        throw new Error("The port-forward connection was cancelled.");
      }
      client.onClose(() => {
        if (this.clients.get(hostId) === entry) {
          this.clients.delete(hostId);
          abort.abort();
        }
      });
      return client;
    });
    opening.catch(() => {
      if (this.clients.get(hostId) === entry) this.clients.delete(hostId);
    });
    entry.promise = opening;
    this.clients.set(hostId, entry);
    return opening;
  }

  /** Closes the machine's client; with `only`, just when that one is still the one held (never a newer one). */
  private dropClient(hostId: string, only?: Promise<ForwardClient>): void {
    const held = this.clients.get(hostId);
    if (held === undefined || (only !== undefined && held.promise !== only)) return;
    this.clients.delete(hostId);
    held.abort.abort();
    void held.promise.then((client) => client.close()).catch(() => undefined);
  }

  /**
   * One channel to the machine's loopback at `remotePort`: `first` (the family that answered last), then the other
   * when the server says it could not connect. A server that does not allow forwarding, or nothing listening on
   * either, rejects with a PortForwardError that says so.
   */
  private async dialFamilies(
    client: ForwardClient,
    hostId: string,
    remotePort: number,
    first: RemoteLoopback,
    srcPort: number,
    family?: LoopbackFamily,
  ): Promise<{ stream: Duplex; dst: RemoteLoopback }> {
    const order: RemoteLoopback[] =
      family === "ipv4"
        ? ["127.0.0.1"]
        : family === "ipv6"
          ? ["::1"]
          : first === "::1"
            ? ["::1", "127.0.0.1"]
            : ["127.0.0.1", "::1"];
    for (const dst of order) {
      try {
        return { stream: await client.forwardOut("127.0.0.1", srcPort, dst, remotePort), dst };
      } catch (error) {
        const reason = channelOpenReason(error);
        if (reason === channelOpenProhibited) {
          throw new PortForwardError(
            "forwarding-refused",
            `${this.label(hostId)}'s SSH server does not allow port forwarding (AllowTcpForwarding in its sshd_config).`,
          );
        }
        if (reason !== channelOpenConnectFailed) throw error;
      }
    }
    throw new PortForwardError("nothing-listening", `Nothing is listening on port ${remotePort} on ${this.label(hostId)}.`);
  }

  /** A channel for one accepted connection: a dropped client is opened again once; never longer than the dial timeout. */
  private dial(forward: Forward, srcPort: number): Promise<Duplex> {
    const stopped = (): PortForwardError => new PortForwardError("stopped", `The forward to ${this.label(forward.hostId)} was stopped.`);
    const attempt = async (): Promise<Duplex> => {
      for (let round = 0; ; round += 1) {
        // A forward stopped meanwhile (stopHost, Stop, idle) never opens a client again.
        if (forward.closed) throw stopped();
        const held = this.client(forward.hostId);
        const client = await held;
        try {
          const opened = await this.dialFamilies(client, forward.hostId, forward.remotePort, forward.dst, srcPort, forward.family);
          forward.dst = opened.dst;
          return opened.stream;
        } catch (error) {
          // A refusal is the server's answer; anything else (the connection gone) gets one fresh client.
          if (error instanceof PortForwardError || channelOpenReason(error) !== null || round > 0) throw error;
          if (forward.closed) throw stopped();
          // Only the client this dial used: a newer one opened meanwhile stays.
          this.dropClient(forward.hostId, held);
        }
      }
    };
    return this.withDeadline(forward.hostId, attempt(), (late) => late.destroy());
  }

  /** `work` within the dial timeout; a channel that arrives after it is closed at once. */
  private withDeadline<T>(hostId: string, work: Promise<T>, discard: (late: T) => void): Promise<T> {
    const timeoutMs = this.options.dialTimeoutMs ?? forwardDialTimeoutMs;
    return new Promise<T>((resolve, reject) => {
      let settled = false;
      const timer = setTimeout(() => {
        settled = true;
        reject(new PortForwardError("offline", `${this.label(hostId)} did not answer in time.`));
      }, timeoutMs);
      work.then(
        (value) => {
          clearTimeout(timer);
          if (settled) discard(value);
          else resolve(value);
          settled = true;
        },
        (error: unknown) => {
          clearTimeout(timer);
          if (!settled) reject(error);
          settled = true;
        },
      );
    });
  }

  /** Pipes one accepted connection to a new channel, both ways, half-close and backpressure kept. */
  private accept(forward: Forward, socket: Socket): void {
    if (forward.closed || forward.sockets.size >= (this.options.maxConnections ?? maxForwardConnections)) {
      socket.destroy();
      return;
    }
    forward.sockets.add(socket);
    forward.lastActive = this.now();
    socket.setNoDelay(true);
    // Its bytes wait in the kernel until the channel is open (the server pauses on connect).
    let stream: Duplex | null = null;
    let done = false;
    const finish = (): void => {
      if (done) return;
      done = true;
      forward.sockets.delete(socket);
      forward.lastActive = this.now();
      socket.destroy();
      stream?.destroy();
      this.changed();
    };
    socket.once("close", finish);
    socket.on("error", finish);
    this.changed();
    this.dial(forward, socket.remotePort ?? 0).then(
      (opened) => {
        if (done || forward.closed) {
          opened.destroy();
          finish();
          return;
        }
        stream = opened;
        opened.on("error", finish);
        // The machine closed the channel: what it sent is written out, then the connection closes.
        opened.once("close", () => {
          if (socket.destroyed) return;
          if (socket.writableFinished) socket.destroy();
          else {
            socket.once("finish", () => socket.destroy());
            socket.end();
          }
        });
        socket.pipe(opened);
        opened.pipe(socket);
        socket.resume();
      },
      () => finish(),
    );
  }

  /** The listeners for a forward: the same port first (unless busy here), else an ephemeral one. */
  private async bind(remotePort: number): Promise<{ servers: Server[]; localPort: number; samePort: boolean }> {
    const ours = [...this.forwards.values()].some((forward) => forward.localPort === remotePort);
    if (!ours && !(await this.seams.answersLocally(remotePort))) {
      const pair = await this.bindPair(remotePort);
      if (pair !== null) return { servers: pair, localPort: remotePort, samePort: true };
    }
    // Ports rejected because ::1 is busy there stay bound until one is kept, so the kernel cannot hand them back.
    const held: Server[] = [];
    try {
      for (let index = 0; index < ephemeralBindAttempts; index += 1) {
        const v4 = this.newServer();
        try {
          await this.seams.listen(v4, "127.0.0.1", 0);
        } catch {
          closeServer(v4);
          continue;
        }
        const port = (v4.address() as AddressInfo | null)?.port ?? 0;
        const twin = await this.bindTwin(port);
        if (twin === "busy" || port === 0) {
          held.push(v4);
          continue;
        }
        return { servers: twin === null ? [v4] : [v4, twin], localPort: port, samePort: false };
      }
    } finally {
      held.forEach(closeServer);
    }
    throw new PortForwardError("no-local-port", "No free port on this Mac for the forward.");
  }

  /** 127.0.0.1 and its ::1 twin at `port`, or null when either is busy here. */
  private async bindPair(port: number): Promise<Server[] | null> {
    const v4 = this.newServer();
    try {
      await this.seams.listen(v4, "127.0.0.1", port);
    } catch {
      closeServer(v4);
      return null;
    }
    const twin = await this.bindTwin(port);
    if (twin === "busy") {
      closeServer(v4);
      return null;
    }
    return twin === null ? [v4] : [v4, twin];
  }

  /** The ::1 twin at `port`: a server, null when this Mac has no IPv6 loopback (or it is off), "busy" when held. */
  private async bindTwin(port: number): Promise<Server | null | "busy"> {
    if (this.options.ipv6 === false) return null;
    const v6 = this.newServer();
    try {
      await this.seams.listen(v6, "::1", port);
      return v6;
    } catch (error) {
      closeServer(v6);
      const code = errorCode(error);
      return code !== undefined && noIpv6Codes.has(code) ? null : "busy";
    }
  }

  private newServer(): Server {
    // A connection whose browser side ends its writes still gets the whole reply (half-close).
    return net.createServer({ allowHalfOpen: true, pauseOnConnect: true });
  }

  /** Stops one forward (or all families for the port when family is omitted): listeners close and connections end. */
  stop(hostId: string, remotePort: number, family?: LoopbackFamily): boolean {
    if (family !== undefined) {
      const forward = this.forwards.get(forwardKey(hostId, remotePort, family));
      if (forward === undefined) return false;
      this.close(forward);
      this.afterStop(hostId);
      return true;
    }
    const matching = [...this.forwards.values()].filter((forward) => forward.hostId === hostId && forward.remotePort === remotePort);
    if (matching.length === 0) return false;
    for (const forward of matching) this.close(forward);
    this.afterStop(hostId);
    return true;
  }

  /** Stops every forward of a machine (removed, edited, or its credentials changed) and closes its client. */
  stopHost(hostId: string): void {
    this.generations.set(hostId, (this.generations.get(hostId) ?? 0) + 1);
    for (const key of this.pending.keys()) {
      if (key.startsWith(`${hostId}\n`)) this.pending.delete(key);
    }
    for (const forward of this.forwards.values()) if (forward.hostId === hostId) this.close(forward);
    this.dropClient(hostId);
    this.afterStop(hostId);
  }

  /** Stops everything (the app quits). */
  stopAll(): void {
    const hosts = new Set([...this.forwards.values()].map((forward) => forward.hostId));
    for (const hostId of this.clients.keys()) hosts.add(hostId);
    for (const hostId of hosts) this.stopHost(hostId);
    this.disarmIdle();
  }

  private close(forward: Forward): void {
    forward.closed = true;
    this.forwards.delete(forward.key);
    forward.servers.forEach(closeServer);
    for (const socket of forward.sockets) socket.destroy();
    forward.sockets.clear();
  }

  private afterStop(hostId: string): void {
    this.releaseIfUnused(hostId);
    if (this.forwards.size === 0) this.disarmIdle();
    this.changed();
  }

  /** Closes the machine's client when no live forward and no start still needs it. */
  private releaseIfUnused(hostId: string): void {
    for (const forward of this.forwards.values()) if (forward.hostId === hostId) return;
    for (const key of this.pending.keys()) if (key.startsWith(`${hostId}\n`)) return;
    this.dropClient(hostId);
  }

  /** Stops the forwards with no connection for the idle time; returns how many. Runs on its own timer too. */
  sweepIdle(): number {
    const limit = this.options.idleStopMs ?? forwardIdleStopMs;
    const now = this.now();
    let stopped = 0;
    for (const forward of this.forwards.values()) {
      if (forward.sockets.size === 0 && now - forward.lastActive >= limit) {
        this.stop(forward.hostId, forward.remotePort, forward.family);
        stopped += 1;
      }
    }
    return stopped;
  }

  private armIdle(): void {
    if (this.idleTimer !== null) return;
    this.idleTimer = setInterval(() => this.sweepIdle(), this.options.idleCheckMs ?? forwardIdleCheckMs);
    this.idleTimer.unref?.();
  }

  private disarmIdle(): void {
    if (this.idleTimer === null) return;
    clearInterval(this.idleTimer);
    this.idleTimer = null;
  }
}
