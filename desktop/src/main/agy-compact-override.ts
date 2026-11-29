// Reads Antigravity CLI's shell auto-compact override (AGY_CLI_AUTO_COMPACT_OVERRIDE)
// for a machine:
//
// - This Mac reads that one named variable from the interactive login shell's
//   environment already held for the model lists (the login environment as
//   fallback), never triggering a second shell capture and never keeping or
//   logging any other variable.
// - Another Mac runs one read-only `/bin/sh -c '<script>'` over the existing
//   RemoteCommandRunner path that prints only the exported
//   AGY_CLI_AUTO_COMPACT_OVERRIDE between one-time markers via /usr/bin/printenv,
//   inside the user's interactive login shell with a login-shell fallback,
//   requiring exit 0, stdin empty, everything outside the markers dropped, and
//   at most one line of 34 characters emitted between the markers.
//
// Timing and storage:
// - Never runs at launch and never runs for a machine without an Antigravity
//   pane's ring in view.
// - Runs once per machine and connection when an Antigravity ring first shows
//   there, again after a reconnect, and again when the ring's card is opened
//   and the kept answer is older than 10 minutes.
// - One read at a time per machine. Kept in memory only (never on disk, never
//   logged). Deadline is 8 seconds. After a timeout, no automatic read runs
//   again for that machine (not on reconnect or another ring) until the user
//   opens the ring's card. Any failure, timeout, truncated output, or invalid
//   frame means "not set" with no error shown to the user.

import {
  agyCompactOverrideVar,
  agyOverrideFreshMs,
  parseAgyCompactOverride,
} from "../shared/context-meter";
import { withDeadline, type RemoteCommand, type RemoteCommandRunner } from "../shared/remote-command";
import type { AgyCompactOverrideView } from "../shared/ipc-contract";
import { listToken } from "./model-catalogs";

/** The lines the remote script prints around the one variable's value; each ends `-<token>`. */
export const agyOverrideBeginMarker = "#adari-agy-env";
export const agyOverrideEndMarker = "#adari-agy-end";
/** Output cap for the one-variable read (headroom for markers and any startup output before filtering). */
export const agyOverrideMaxBytes = 65_536;
/** Deadline for the one-variable read (8 seconds, shorter than the shared reader's 20 s timer). */
export const agyOverrideTimeoutMs = 8_000;

const tokenForm = /^[A-Za-z0-9]{16,64}$/;
const quote = (value: string): string => `'${value.split("'").join(`'"'"'`)}'`;

class AgyOverrideTimeoutError extends Error {
  constructor() {
    super("timed out");
  }
}

export interface AgyOverrideMarkers {
  readonly begin: string;
  readonly end: string;
}

/** The markers of one override read; a token of any other form throws. */
export function agyOverrideMarkers(token: string): AgyOverrideMarkers {
  if (!tokenForm.test(token)) throw new Error("its read token is not letters and digits");
  return {
    begin: `${agyOverrideBeginMarker}-${token}`,
    end: `${agyOverrideEndMarker}-${token}`,
  };
}

/**
 * Checks that the shell output holds exactly one whole frame (begin once, then end once) and emits
 * only that frame with at most one line of at most 34 characters between the markers (so anything
 * over 32 characters stays over 32 characters and is rejected as not set, a multi-line value emits
 * an empty line between the markers, and startup output never leaves the shell).
 */
const awkFrameFilter =
  "$0 == b { nb++; on = 1; next } " +
  "$0 == e { ne++; if (nb == 1 && on) after = 1; on = 0; next } " +
  'on { n++; if (n == 1) buf = substr($0, 1, 34); else buf = "" } ' +
  'END { if (nb == 1 && ne == 1 && after == 1) { printf "%s\\n%s\\n%s\\n", b, (n <= 1 ? buf : ""), e; exit 0 } exit 1 }';

/**
 * The remote read-only script for AGY_CLI_AUTO_COMPACT_OVERRIDE.
 * The variable name is a fixed word: no value from a setting, pane, or transcript ever enters the script.
 * Only an exported value (via /usr/bin/printenv) from an interactive login shell or login shell that
 * exited 0 with one whole frame is printed; otherwise the script prints nothing and exits 1.
 */
export function remoteAgyOverrideCommand(token: string): RemoteCommand {
  const markers = agyOverrideMarkers(token);
  const body =
    `\\printf '\\n%s\\n' ${quote(markers.begin)}; ` +
    `/usr/bin/printenv ${agyCompactOverrideVar} 2>/dev/null || :; ` +
    `\\printf '%s\\n' ${quote(markers.end)}`;
  const filter = `/usr/bin/awk -v b=${quote(markers.begin)} -v e=${quote(markers.end)} "$A"`;
  const script =
    `S="\${SHELL:-/bin/sh}"; case "$S" in /*) ;; *) S=/bin/sh;; esac; ` +
    `I=${quote(body)}; ` +
    `A=${quote(awkFrameFilter)}; ` +
    `O=$("$S" -ilc "$I" </dev/null 2>/dev/null); C=$?; ` +
    `if [ "$C" = 0 ] && \\printf '%s\\n' "$O" | ${filter}; then exit 0; fi; ` +
    `O=$("$S" -lc "$I" </dev/null 2>/dev/null); C=$?; ` +
    `if [ "$C" = 0 ] && \\printf '%s\\n' "$O" | ${filter}; then exit 0; fi; ` +
    `exit 1`;
  return { text: `/bin/sh -c ${quote(script)}`, intent: { kind: "agy-compact-override", token } };
}

/**
 * Parses the remote script's output: accepts only one whole frame matching `token` (begin once,
 * end once after begin) and parses the text between them via `parseAgyCompactOverride`.
 * No frame, multiple frames, wrong token, values over 32 chars, or invalid values return null.
 */
export function readRemoteAgyOverride(text: string, token: string): number | null {
  let markers: AgyOverrideMarkers;
  try {
    markers = agyOverrideMarkers(token);
  } catch {
    return null;
  }
  const lines = text.split("\n");
  const begins: number[] = [];
  const ends: number[] = [];
  lines.forEach((line, index) => {
    if (line === markers.begin) begins.push(index);
    if (line === markers.end) ends.push(index);
  });
  const [begin] = begins;
  const [end] = ends;
  if (begins.length !== 1 || ends.length !== 1 || begin === undefined || end === undefined || end <= begin) {
    return null;
  }
  const between = lines.slice(begin + 1, end).join("\n");
  return parseAgyCompactOverride(between);
}

/** Reads AGY_CLI_AUTO_COMPACT_OVERRIDE for one machine; returns parsed tokens or null. */
export interface AgyOverrideReader {
  read(signal: AbortSignal): Promise<number | null>;
}

/** This Mac: reads only AGY_CLI_AUTO_COMPACT_OVERRIDE from the shared login environment. */
export class LocalAgyOverrideReader implements AgyOverrideReader {
  constructor(private readonly environment: () => NodeJS.ProcessEnv | Promise<NodeJS.ProcessEnv>) {}

  async read(_signal: AbortSignal): Promise<number | null> {
    const env = await this.environment();
    return parseAgyCompactOverride(env[agyCompactOverrideVar]);
  }
}

/** Another Mac (or the demo): runs the one-variable read-only command with a fresh one-time token. */
export class RemoteAgyOverrideReader implements AgyOverrideReader {
  constructor(
    private readonly runner: RemoteCommandRunner,
    private readonly token: () => string = listToken,
  ) {}

  async read(signal: AbortSignal): Promise<number | null> {
    const token = this.token();
    const output = await this.runner.run(remoteAgyOverrideCommand(token), agyOverrideMaxBytes, signal);
    if (output.truncated) return null;
    return readRemoteAgyOverride(new TextDecoder().decode(output.bytes), token);
  }
}

export interface AgyOverrideMachine {
  readonly connection: string;
  readonly reader: AgyOverrideReader;
}

export interface AgyCompactOverridesDeps {
  /** The connected machine and its connection identity now, or null while disconnected or unlisted. */
  machine(hostId: string): AgyOverrideMachine | null;
  now(): number;
  changed(hostId: string, view: AgyCompactOverrideView): void;
  readonly deadlineMs?: number;
  readonly freshMs?: number;
}

interface Entry {
  readonly connection: string;
  readonly limit: number | null;
  readonly readAt: number;
}

interface Running {
  readonly connection: string;
  readonly promise: Promise<void>;
}

/** In-memory store and single-flight scheduler for each machine's AGY_CLI_AUTO_COMPACT_OVERRIDE. */
export class AgyCompactOverrides {
  private readonly entries = new Map<string, Entry>();
  private readonly running = new Map<string, Running>();
  private readonly pending = new Map<string, { readonly cardOpened: boolean }>();
  private readonly timedOut = new Set<string>();
  private readonly deadlineMs: number;
  private readonly freshMs: number;

  constructor(private readonly deps: AgyCompactOverridesDeps) {
    this.deadlineMs = deps.deadlineMs ?? agyOverrideTimeoutMs;
    this.freshMs = deps.freshMs ?? agyOverrideFreshMs;
  }

  /**
   * Returns the kept override for `hostId` on its current connection (or null when not connected),
   * and starts at most one background read when needed:
   * - once per machine and connection on first ask,
   * - again after a reconnect (different connection identity),
   * - again when `cardOpened` is true and the kept answer is older than 10 minutes,
   * - after a timeout on `hostId`, never automatically (not on reconnect or another ring),
   *   only when `cardOpened` is true.
   */
  view(hostId: string, options: { readonly cardOpened?: boolean } = {}): AgyCompactOverrideView | null {
    const machine = this.deps.machine(hostId);
    if (machine === null) return null;
    const entry = this.entries.get(hostId);
    const sameConn = entry !== undefined && entry.connection === machine.connection;
    const cardOpened = options.cardOpened === true;
    const age = entry === undefined ? 0 : this.deps.now() - entry.readAt;
    const staleForCard = sameConn && cardOpened && (age > this.freshMs || age < 0);
    const shouldRead = this.timedOut.has(hostId) ? cardOpened : !sameConn || staleForCard;
    if (shouldRead) {
      const active = this.running.get(hostId);
      if (active !== undefined) {
        // Strictly one read at a time per machine; if a newer connection wants a read, run it once this one ends.
        if (active.connection !== machine.connection) {
          const prev = this.pending.get(hostId);
          this.pending.set(hostId, { cardOpened: (prev?.cardOpened ?? false) || cardOpened });
        }
      } else {
        const promise = this.read(hostId, machine);
        this.running.set(hostId, { connection: machine.connection, promise });
      }
    }
    return sameConn ? { connection: entry.connection, limit: entry.limit } : { connection: machine.connection, limit: null };
  }

  /** Waits until any in-flight (and queued follow-up) read for `hostId` completes (tests). */
  async settle(hostId: string): Promise<void> {
    while (true) {
      const active = this.running.get(hostId);
      if (active === undefined) return;
      await active.promise;
    }
  }

  private async read(hostId: string, machine: AgyOverrideMachine): Promise<void> {
    let limit: number | null = null;
    let didTimeOut = false;
    try {
      limit = await withDeadline(
        this.deadlineMs,
        (signal) => machine.reader.read(signal),
        () => new AgyOverrideTimeoutError(),
      );
    } catch (error) {
      if (error instanceof AgyOverrideTimeoutError) didTimeOut = true;
      limit = null;
    } finally {
      if (didTimeOut) this.timedOut.add(hostId);
      else this.timedOut.delete(hostId);
      const current = this.deps.machine(hostId);
      if (current !== null && current.connection === machine.connection) {
        const before = this.entries.get(hostId);
        this.entries.set(hostId, { connection: machine.connection, limit, readAt: this.deps.now() });
        if (before === undefined || before.connection !== machine.connection || before.limit !== limit) {
          this.deps.changed(hostId, { connection: machine.connection, limit });
        }
      }
      this.running.delete(hostId);
      const next = this.pending.get(hostId);
      if (next !== undefined) {
        this.pending.delete(hostId);
        this.view(hostId, { cardOpened: next.cardOpened });
      }
    }
  }
}
