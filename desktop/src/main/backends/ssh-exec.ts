// Shared SSH exec runner and generic interactive PTY session for non-Herdr
// backends (tmux, plain SSH) and the Machine Doctor probe. Reuses connectSsh,
// PinningHostKeyPolicy, AuthLatch, TerminalOutputBatcher, and
// TerminalResizeDebouncer so auth, host-key pinning, and flow control stay
// identical across all backends.

import type { Client, ClientChannel } from "ssh2";

import type { ClientConnector, TerminalHandle, TerminalSink } from "../herdr/backend";
import { defaultRoundTripTimeoutMs } from "../herdr/commands";
import { RequestTimedOutError, TransportError } from "../herdr/errors";
import type { PinningHostKeyPolicy } from "../herdr/host-key-pinning";
import { connectSsh, disposeSshClient, isRemoteChannelOpenRefusal, type SshHostConfig } from "../herdr/ssh";
import {
  TerminalOutputBatcher,
  TerminalResizeDebouncer,
  clampDimensions,
  type TerminalDimensions,
} from "../herdr/terminal";

export interface ExecCommandResult {
  readonly stdout: string;
  readonly stderr: string;
  readonly exitCode: number;
}

export interface SshCommandExecutor {
  exec(
    command: string,
    timeoutMs?: number,
    maxOutputBytes?: number,
    stdin?: string,
    maxStdinBytes?: number,
  ): Promise<ExecCommandResult>;
  openExecHold?(command: string, onExit: () => void): Promise<{ close(): void } | null>;
  connectionEpoch(): number | null;
  connectedAt(): number | null;
  close(): void;
}

const defaultMaxExecOutputBytes = 2 * 1024 * 1024;
export const defaultMaxExecStdinBytes = 262_144;

/**
 * Holds one reusable SSH command client per host for tmux/plain-SSH exec calls
 * and Machine Doctor probes. Concurrent first-use shares one connect attempt,
 * tracks connection epoch, and drops a stalled client on timeout.
 */
export class SshCommandPool implements SshCommandExecutor {
  private client: Client | null = null;
  private connecting: Promise<Client> | null = null;
  private epoch: number | null = null;
  private nextEpoch = 1;
  private readyAt: number | null = null;
  private closed = false;
  private readonly connect: ClientConnector;
  private clientAbort: AbortController | null = null;
  private readonly inFlight = new Set<(error: Error) => void>();

  constructor(
    private readonly config: SshHostConfig,
    private readonly policy: PinningHostKeyPolicy,
    connect?: ClientConnector,
  ) {
    this.connect = connect ?? ((c, p) => connectSsh(c, p));
  }

  connectionEpoch(): number | null {
    return this.epoch;
  }

  connectedAt(): number | null {
    return this.readyAt;
  }

  private abortInFlight(error: Error): void {
    const callbacks = [...this.inFlight];
    this.inFlight.clear();
    for (const cb of callbacks) cb(error);
  }

  private async getClient(): Promise<Client> {
    if (this.closed) throw new TransportError("The SSH command pool is closed.");
    if (this.client !== null) return this.client;
    if (this.connecting !== null) return this.connecting;

    const attemptAbort = new AbortController();
    this.clientAbort = attemptAbort;
    const config = this.config.proxyJump ? { ...this.config, signal: attemptAbort.signal } : this.config;
    const pending = this.connect(config, this.policy).then((client) => {
      if (this.closed || attemptAbort.signal.aborted) {
        attemptAbort.abort();
        disposeSshClient(client);
        throw new TransportError("The SSH command pool is closed.");
      }
      this.client = client;
      this.epoch = this.nextEpoch;
      this.nextEpoch += 1;
      this.readyAt = performance.now();
      client.once("close", () => {
        if (this.client === client) {
          this.client = null;
          this.epoch = null;
          this.readyAt = null;
          if (this.clientAbort === attemptAbort) this.clientAbort = null;
          attemptAbort.abort();
          this.abortInFlight(new TransportError("SSH connection closed before command finished."));
        }
      });
      client.once("error", (err: Error) => {
        if (this.client === client) {
          this.client = null;
          this.epoch = null;
          this.readyAt = null;
          if (this.clientAbort === attemptAbort) this.clientAbort = null;
          attemptAbort.abort();
          this.abortInFlight(new TransportError(`SSH connection error: ${err.message}`));
        }
      });
      return client;
    }, (error) => {
      if (this.clientAbort === attemptAbort) this.clientAbort = null;
      attemptAbort.abort();
      throw error;
    });

    this.connecting = pending;
    try {
      return await pending;
    } finally {
      if (this.connecting === pending) this.connecting = null;
    }
  }

  private dropClient(stale: Client): void {
    if (this.client === stale) {
      this.client = null;
      this.epoch = null;
      this.readyAt = null;
      const abort = this.clientAbort;
      this.clientAbort = null;
      abort?.abort();
      this.abortInFlight(new TransportError("SSH connection dropped before command finished."));
    }
    disposeSshClient(stale);
  }

  async exec(
    command: string,
    timeoutMs: number = defaultRoundTripTimeoutMs,
    maxOutputBytes: number = defaultMaxExecOutputBytes,
    stdin?: string,
    maxStdinBytes: number = defaultMaxExecStdinBytes,
  ): Promise<ExecCommandResult> {
    if (stdin !== undefined) {
      if (!Number.isSafeInteger(maxStdinBytes) || maxStdinBytes < 0) {
        throw new TransportError("SSH stdin limit is invalid.");
      }
      if (Buffer.byteLength(stdin, "utf8") > maxStdinBytes) {
        throw new TransportError(`SSH stdin exceeds the ${maxStdinBytes}-byte limit.`);
      }
    }
    const client = await this.getClient();
    return new Promise<ExecCommandResult>((resolve, reject) => {
      let settled = false;
      let dispatched = false;
      let channel: ClientChannel | null = null;
      const stdoutChunks: Buffer[] = [];
      const stderrChunks: Buffer[] = [];
      let stdoutBytes = 0;
      let stderrBytes = 0;
      let exitCode: number | null = null;
      let exitSignal: string | null = null;

      const onAbort = (error: Error): void => {
        finish({ ok: false, error });
      };

      const finish = (outcome: { ok: true; value: ExecCommandResult } | { ok: false; error: unknown }): void => {
        if (settled) return;
        settled = true;
        clearTimeout(timer);
        this.inFlight.delete(onAbort);
        if (outcome.ok) resolve(outcome.value);
        else reject(outcome.error);
      };

      this.inFlight.add(onAbort);

      const timer = setTimeout(() => {
        try {
          channel?.close();
        } catch {
          // Ignore close error.
        }
        const seconds = Math.max(1, Math.round(timeoutMs / 1000));
        // Report uncertain write outcome (mayHaveLanded=true) whenever timeout fires after exec dispatch.
        const timeoutError = new RequestTimedOutError(seconds, dispatched);
        finish({ ok: false, error: timeoutError });
        this.dropClient(client);
      }, timeoutMs);

      dispatched = true;
      client.exec(command, (error, ch) => {
        if (error) {
          // Match herdr/ssh.ts: treat remote CHANNEL_OPEN_FAILURE (e.g. MaxSessions)
          // as a per-exec refusal without destroying the healthy shared SSH client.
          if (!isRemoteChannelOpenRefusal(error)) {
            this.dropClient(client);
          }
          finish({ ok: false, error: new TransportError(`SSH exec failed: ${error.message}`) });
          return;
        }
        channel = ch;
        if (settled) {
          ch.close();
          return;
        }
        ch.on("data", (chunk: Buffer) => {
          if (stdoutBytes >= maxOutputBytes) return;
          const take = Math.min(chunk.length, maxOutputBytes - stdoutBytes);
          stdoutChunks.push(take === chunk.length ? chunk : chunk.subarray(0, take));
          stdoutBytes += take;
        });
        ch.stderr.on("data", (chunk: Buffer) => {
          if (stderrBytes >= 65_536) return;
          const take = Math.min(chunk.length, 65_536 - stderrBytes);
          stderrChunks.push(take === chunk.length ? chunk : chunk.subarray(0, take));
          stderrBytes += take;
        });
        ch.on("exit", (code: number | null, signal?: string | null) => {
          if (typeof code === "number") exitCode = code;
          if (typeof signal === "string" && signal !== "") exitSignal = signal;
        });
        ch.on("error", (err: Error) => {
          finish({ ok: false, error: new TransportError(`SSH channel error: ${err.message}`) });
        });
        ch.on("close", (code?: number | null, signal?: string | null) => {
          if (typeof code === "number" && exitCode === null) exitCode = code;
          if (typeof signal === "string" && signal !== "" && exitSignal === null) exitSignal = signal;
          if (exitSignal !== null) {
            finish({ ok: false, error: new TransportError(`SSH command terminated by signal ${exitSignal}.`) });
            return;
          }
          if (exitCode === null) {
            finish({ ok: false, error: new TransportError("SSH command closed without an exit status.") });
            return;
          }
          finish({
            ok: true,
            value: {
              stdout: Buffer.concat(stdoutChunks).toString("utf8"),
              stderr: Buffer.concat(stderrChunks).toString("utf8"),
              exitCode,
            },
          });
        });
        if (stdin !== undefined) ch.end(stdin);
      });
    });
  }

  async openExecHold(command: string, onExit: () => void): Promise<{ close(): void } | null> {
    if (this.closed) return null;
    const client = this.client;
    if (client === null || typeof client.exec !== "function") return null;
    return new Promise((resolve) => {
      try {
        client.exec(command, (error, channel) => {
          if (error !== undefined || channel === undefined) {
            resolve(null);
            return;
          }
          let closed = false;
          const finish = (): void => {
            if (closed) return;
            closed = true;
            this.inFlight.delete(onAbort);
            onExit();
          };
          const onAbort = (): void => {
            try {
              channel.end();
            } catch {
              // Best-effort EOF.
            }
            try {
              channel.close();
            } catch {
              // Best-effort close.
            }
            finish();
          };
          this.inFlight.add(onAbort);
          channel.on("data", () => undefined);
          channel.stderr.on("data", () => undefined);
          channel.on("error", finish);
          channel.on("close", finish);
          resolve({
            close: () => {
              if (closed) return;
              closed = true;
              this.inFlight.delete(onAbort);
              try {
                channel.end();
              } catch {
                // Best-effort EOF.
              }
              try {
                channel.close();
              } catch {
                // Best-effort close.
              }
            },
          });
        });
      } catch {
        resolve(null);
      }
    });
  }

  close(): void {
    this.closed = true;
    const abort = this.clientAbort;
    this.clientAbort = null;
    abort?.abort();
    const current = this.client;
    this.client = null;
    this.epoch = null;
    this.readyAt = null;
    this.abortInFlight(new TransportError("The SSH command pool was closed."));
    disposeSshClient(current);
  }
}

/**
 * Interactive SSH PTY session for tmux attach or plain login shell.
 * Opens its own SSH connection so heavy terminal output never stalls control
 * execs, batches stdout, debounces resize, and closes cleanly on exit.
 */
export class GenericSshPtySession {
  private client: Client | null = null;
  private channel: ClientChannel | null = null;
  private readonly outputBatcher: TerminalOutputBatcher;
  private readonly resizeDebouncer: TerminalResizeDebouncer;
  private dimensions: TerminalDimensions;
  private exitCode: number | null = null;
  private closed = false;

  constructor(
    private readonly config: SshHostConfig,
    private readonly policy: PinningHostKeyPolicy,
    private readonly command: string,
    size: TerminalDimensions,
    private readonly sink: TerminalSink,
    private readonly connect: ClientConnector = (c, p) => connectSsh(c, p),
  ) {
    this.dimensions = clampDimensions(size.cols, size.rows);
    this.outputBatcher = new TerminalOutputBatcher((merged) => {
      if (!this.closed) this.sink.data(merged);
    });
    this.resizeDebouncer = new TerminalResizeDebouncer(
      (next) => {
        if (!this.closed) this.channel?.setWindow(next.rows, next.cols, 0, 0);
      },
      undefined,
      this.dimensions,
    );
  }

  private readonly opening = new AbortController();
  private cancelPendingExec: ((error: Error) => void) | null = null;

  async start(signal?: AbortSignal): Promise<TerminalHandle> {
    if (this.closed || signal?.aborted === true) {
      this.close();
      throw new TransportError("Terminal attach was cancelled.");
    }
    const cancel = () => {
      this.close();
    };
    const config = this.config.proxyJump ? { ...this.config, signal: this.opening.signal } : this.config;
    signal?.addEventListener("abort", cancel, { once: true });
    try {
      const client = await this.connect(config, this.policy);
      if (this.closed || Boolean(signal?.aborted)) {
        this.opening.abort();
        disposeSshClient(client);
        throw new TransportError("Terminal attach was cancelled.");
      }
      this.client = client;
      client.once("close", () => this.finish());

      await new Promise<void>((resolve, reject) => {
        if (this.closed || Boolean(signal?.aborted)) {
          reject(new TransportError("Terminal attach was cancelled."));
          return;
        }
        let settled = false;
        const settle = (err?: Error): void => {
          if (settled) return;
          settled = true;
          this.cancelPendingExec = null;
          if (err) reject(err);
          else resolve();
        };
        this.cancelPendingExec = (err) => settle(err);
        const onClientClose = (): void => settle(new TransportError("SSH connection closed before PTY opened."));
        client.once("close", onClientClose);
        try {
          client.exec(
            this.command,
            { pty: { term: "xterm-256color", cols: this.dimensions.cols, rows: this.dimensions.rows, width: 0, height: 0 } },
            (error, channel) => {
              client.removeListener("close", onClientClose);
              if (error) {
                settle(new TransportError(`PTY exec failed: ${error.message}`));
                return;
              }
              if (this.closed || Boolean(signal?.aborted) || settled) {
                try { channel.close(); } catch { /* Already closed. */ }
                try { channel.destroy?.(); } catch { /* Already closed. */ }
                settle(new TransportError("Terminal attach was cancelled."));
                return;
              }
              this.channel = channel;
              const onOutput = (chunk: Buffer): void => {
                this.outputBatcher.push(chunk);
              };
              channel.on("data", onOutput);
              channel.stderr.on("data", onOutput);
              channel.on("exit", (code: number | null) => {
                this.exitCode = code;
              });
              channel.on("close", () => this.finish());
              settle();
            },
          );
        } catch (error) {
          client.removeListener("close", onClientClose);
          settle(new TransportError(`PTY exec failed: ${error instanceof Error ? error.message : String(error)}`));
        }
      });
    } catch (error) {
      this.close();
      throw error;
    } finally {
      this.cancelPendingExec = null;
      signal?.removeEventListener("abort", cancel);
    }

    return {
      input: (data) => this.send(data),
      resize: (cols, rows) => this.resize(cols, rows),
      close: () => this.close(),
    };
  }

  send(data: Uint8Array): void {
    if (this.closed || this.channel === null || data.length === 0) return;
    this.channel.write(Buffer.from(data));
  }

  resize(cols: number, rows: number): void {
    this.dimensions = clampDimensions(cols, rows);
    if (this.channel !== null) this.resizeDebouncer.schedule(this.dimensions);
  }

  private finish(): void {
    if (this.closed) return;
    this.outputBatcher.flush();
    this.resizeDebouncer.dispose();
    this.closed = true;
    this.opening.abort();
    const cancelPending = this.cancelPendingExec;
    this.cancelPendingExec = null;
    cancelPending?.(new TransportError("Terminal attach was cancelled."));
    const reason = this.exitCode !== null && this.exitCode !== 0 ? `Shell exited with code ${this.exitCode}.` : null;
    this.channel = null;
    const client = this.client;
    this.client = null;
    disposeSshClient(client);
    this.sink.exit(reason);
  }

  close(): void {
    if (this.closed) return;
    this.closed = true;
    this.opening.abort();
    const cancelPending = this.cancelPendingExec;
    this.cancelPendingExec = null;
    cancelPending?.(new TransportError("Terminal attach was cancelled."));
    this.outputBatcher.dispose();
    this.resizeDebouncer.dispose();
    try {
      this.channel?.close();
    } catch {
      // Ignore close error.
    }
    this.channel = null;
    const client = this.client;
    this.client = null;
    disposeSshClient(client);
  }
}
