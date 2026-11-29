// A long agent run opened in the Mac Chat while it is still being written: one message from you at the very
// start, then an hour of the agent's work (replies, tool calls whose results are 5 to 200 KB, a few subagent
// blocks), built by hand with invented content, never read from a real transcript. Lines are appended about
// once a second while the chat opens. Claude Code's shape, and Codex's beside it.
//
// Three links, each under the app's own readers and the real ChatService (the window's updates as it sends
// them): this Mac (the real SshTranscriptReader over node fs, as This Mac reads without SSH, on the real
// clock), a near machine (5 ms round trip, 20 MB/s) and the far one cold-link.ts models (226 ms, 1.5 MB/s),
// both relay on, on vitest's fake clock. What a run records: when the first messages are on screen (the first
// timeline the window would draw), when the loading line is gone, how long a line written meanwhile takes to
// show, what was read (bytes, frames, bytes read twice) and the size of every update sent to the window.

import { EventEmitter } from "node:events";
import { appendFileSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";

import { vi } from "vitest";

import { ChatService, type ChatHosts } from "../../src/main/chat/service";
import { SshTranscriptReader } from "../../src/main/chat/ssh-reader";
import { MemoryPinStore, PinningHostKeyPolicy } from "../../src/main/herdr/host-key-pinning";
import { LocalSftp } from "../../src/main/herdr/local";
import type { ChatFeedOptions } from "../../src/shared/chat/feed";
import type { ChatTimeline } from "../../src/shared/chat/model";
import type { ChatUpdateEvent } from "../../src/shared/ipc-contract";
import { coldFolder, coldHost, coldHosts, coldLines, coldPane, coldPath, ColdLink, coldSessionID, itemCount, rereadBytes, runClock, words, type LinkModel, type LinkRead } from "./cold-link";

// MARK: the transcript

/** A small seeded generator (mulberry32): the same session for the same seed. */
export function seeded(seed: number): () => number {
  let state = seed >>> 0;
  return () => {
    state = (state + 0x6d2b79f5) >>> 0;
    let t = state;
    t = Math.imul(t ^ (t >>> 15), t | 1);
    t ^= t + Math.imul(t ^ (t >>> 7), t | 61);
    return ((t ^ (t >>> 14)) >>> 0) / 4_294_967_296;
  };
}

/** A tool result's line size: 5 to 50 KB (four in ten), 50 to 120 KB (a third), 120 to 200 KB (a quarter). */
function resultBytes(random: () => number): number {
  const pick = random();
  const within = (low: number, high: number): number => Math.floor(low + random() * (high - low));
  if (pick < 0.4) return within(5_000, 50_000);
  if (pick < 0.75) return within(50_000, 120_000);
  return within(120_000, 200_000);
}

const stamp = (second: number): string => new Date((1_793_000_000 + second) * 1_000).toISOString();

/** A subagent's own line (Claude Code wrote them into the session's file): `isSidechain`, never shown. */
export function sidechainLine(uuid: string, text: string, t: number, assistant: boolean): string {
  const head = `"isSidechain":true,"sessionId":"${coldSessionID}","timestamp":"${stamp(t)}","uuid":"${uuid}","cwd":"${coldFolder}"`;
  return assistant
    ? `{${head},"type":"assistant","message":{"model":"claude-opus-5-5","role":"assistant","content":[{"type":"text","text":"${text}"}]}}`
    : `{${head},"type":"user","message":{"role":"user","content":[{"type":"tool_result","tool_use_id":"${uuid}-t","content":"${text}"}]}}`;
}

/** About `bytes` of a subagent's own lines (none of them shown), from second `t` on. */
export function sidechainRun(bytes: number, t = 100, seed = 5): string {
  const random = seeded(seed);
  const lines: string[] = [];
  for (let index = 0, written = 0; written < bytes; index += 1) {
    const line = sidechainLine(`lsx-${index}`, words(10_000 + Math.floor(random() * 30_000), index), t + index, index % 2 === 0);
    lines.push(line);
    written += line.length + 1;
  }
  return lines.join("\n") + "\n";
}

/** The words a growth line's reply carries, to find it on screen. */
export const growthMark = (index: number): string => `growth mark ${index} written.`;
const markPattern = /growth mark (\d+) written\./;

/** One tool call and its result (the result's line about `bytes` long: Bash and Read write their output twice). */
function toolStep(step: string, random: () => number, bytes: number, t: number): string[] {
  const id = `toolu_lr${step}`;
  const half = Math.max(1, Math.floor(bytes / 2) - 300);
  const kind = random();
  if (kind < 0.5) {
    return [
      coldLines.toolUse(`lc${step}`, id, "Bash", `{"command":"npm test -- --run part${step}","description":"Run the tests"}`, t),
      coldLines.bashResult(`lr${step}`, id, words(half, Number(step.replace(/\D/g, "")) || 0), t + 1),
    ];
  }
  if (kind < 0.8) {
    return [
      coldLines.toolUse(`lc${step}`, id, "Read", `{"file_path":"/Users/fixture/proj/Sources/Part${step}.swift"}`, t),
      coldLines.textReadResult(`lr${step}`, id, words(half, Number(step.replace(/\D/g, "")) || 0), t + 1),
    ];
  }
  return [
    coldLines.toolUse(`lc${step}`, id, "Grep", `{"pattern":"func part${step}","path":"/Users/fixture/proj"}`, t),
    coldLines.bashResult(`lr${step}`, id, words(half, 3), t + 1),
  ];
}

export interface LongRun {
  readonly text: string;
  readonly bytes: number;
  readonly toolCalls: number;
  readonly subagents: number;
  readonly replies: number;
}

/**
 * Claude Code's transcript of a long agent run, about `targetBytes`: your one message at the start, then steps of
 * an optional reply, a tool call and its result (5 to 200 KB), and every 150 steps a subagent block (the Task
 * call, 24 of its own lines of 10 to 40 KB, never shown, and its report).
 */
export function longRunSession(targetBytes: number, seed = 7, options: { readonly runningSubagentBytes?: number } = {}): LongRun {
  const random = seeded(seed);
  const lines: string[] = [coldLines.user("lr-u0", "please build the whole import feature, then run every test and fix what fails", 0)];
  let bytes = lines[0]!.length + 1;
  let toolCalls = 0;
  let subagents = 0;
  let replies = 0;
  let t = 10;
  const push = (more: readonly string[]): void => {
    for (const line of more) {
      lines.push(line);
      bytes += line.length + 1;
    }
  };
  for (let step = 0; bytes < targetBytes; step += 1) {
    t += 20;
    if (step > 0 && step % 150 === 0) {
      subagents += 1;
      const id = `toolu_lr_agent${step}`;
      push([
        coldLines.toolUse(
          `lt${step}`,
          id,
          "Task",
          `{"description":"Survey part ${step}","prompt":"Read the sources of part ${step} and list what is slow","subagent_type":"general-purpose"}`,
          t,
        ),
      ]);
      for (let index = 0; index < 24; index += 1) push([sidechainLine(`ls${step}-${index}`, words(10_000 + Math.floor(random() * 30_000), index), t + index, index % 2 === 0)]);
      push([coldLines.bashResult(`lu${step}`, id, `Part ${step} is surveyed. ${words(3_000, step)} agentId: a${step}`, t + 30)]);
      t += 40;
      continue;
    }
    if (random() < 0.35) {
      replies += 1;
      push([coldLines.agent(`la${step}`, `Step ${step}: ` + words(300 + Math.floor(random() * 1_700), step), t)]);
    }
    toolCalls += 1;
    push(toolStep(`${step}`, random, resultBytes(random), t + 2));
  }
  // A subagent still running at the end: its call, then its own lines (never shown), no report yet.
  const running = options.runningSubagentBytes ?? 0;
  if (running > 0) {
    subagents += 1;
    push([coldLines.toolUse("lt-running", "toolu_lr_running", "Task", '{"description":"Survey the last part","prompt":"Read the last part and list what is slow","subagent_type":"general-purpose"}', t + 10)]);
    for (let index = 0, written = 0; written < running; index += 1) {
      const line = sidechainLine(`lsr-${index}`, words(10_000 + Math.floor(random() * 30_000), index), t + 11 + index, index % 2 === 0);
      push([line]);
      written += line.length + 1;
    }
  }
  const text = lines.join("\n") + "\n";
  return { text, bytes: text.length, toolCalls, subagents, replies };
}

/** The lines written in one second of growth: a reply carrying `growthMark(index)`, then a tool call and a result of 5 to 30 KB. */
export function longRunGrowth(index: number): string {
  const random = seeded(10_000 + index);
  const t = 5_000_000 + index * 2;
  const lines = [coldLines.agent(`lg${index}`, `Still working: ${growthMark(index)}`, t), ...toolStep(`g${index}`, random, 5_000 + Math.floor(random() * 25_000), t + 1)];
  return lines.join("\n") + "\n";
}

const codexID = "019a3c2e-7d41-7b20-9f3e-2c1d0e9f8a7b";
export const codexLongRunID = codexID;

/** Codex's rollout of a long agent run, about `targetBytes`: its header, your one message, then calls and outputs of 5 to 200 KB with a reply now and then. */
export function codexLongRun(targetBytes: number, seed = 11): LongRun {
  const random = seeded(seed);
  const at = (second: number): string => new Date((1_793_500_000 + second) * 1_000).toISOString();
  const line = (type: string, payload: Record<string, unknown>, second: number): string => JSON.stringify({ payload, timestamp: at(second), type });
  const lines = [
    line("session_meta", { cli_version: "0.170.0", cwd: coldFolder, id: codexID, model_provider: "openai", originator: "codex_cli_rs", session_id: codexID, source: "cli", timestamp: at(0) }, 0),
    line("turn_context", { approval_policy: "never", cwd: coldFolder, effort: "high", model: "gpt-5.5-codex" }, 1),
    line("event_msg", { turn_id: "turn-a", type: "task_started" }, 2),
    line("response_item", { content: [{ text: "please build the whole import feature, then run every test and fix what fails", type: "input_text" }], id: "m0", role: "user", type: "message" }, 3),
  ];
  let bytes = lines.reduce((total, one) => total + one.length + 1, 0);
  let toolCalls = 0;
  let replies = 0;
  for (let step = 0; bytes < targetBytes; step += 1) {
    const second = 10 + step * 20;
    const more: string[] = [];
    if (random() < 0.35) {
      replies += 1;
      more.push(line("response_item", { content: [{ text: `Step ${step}: ` + words(300 + Math.floor(random() * 1_700), step), type: "output_text" }], id: `ma${step}`, role: "assistant", type: "message" }, second));
    }
    toolCalls += 1;
    const call = `call_${step}`;
    more.push(line("response_item", { arguments: JSON.stringify({ command: ["bash", "-lc", `npm test -- --run part${step}`], workdir: coldFolder }), call_id: call, name: "shell", type: "function_call" }, second + 1));
    more.push(line("response_item", { call_id: call, output: words(resultBytes(random), step), type: "function_call_output" }, second + 2));
    for (const one of more) {
      lines.push(one);
      bytes += one.length + 1;
    }
  }
  const text = lines.join("\n") + "\n";
  return { text, bytes: text.length, toolCalls, subagents: 0, replies };
}

/** Codex's growth for one second: a reply carrying `growthMark(index)`, then a call and its output. */
export function codexGrowth(index: number): string {
  const at = (second: number): string => new Date((1_799_000_000 + second) * 1_000).toISOString();
  const line = (payload: Record<string, unknown>, second: number): string => JSON.stringify({ payload, timestamp: at(second), type: "response_item" });
  const call = `call_g${index}`;
  return (
    [
      line({ content: [{ text: `Still working: ${growthMark(index)}`, type: "output_text" }], id: `mg${index}`, role: "assistant", type: "message" }, index * 2),
      line({ arguments: JSON.stringify({ command: ["bash", "-lc", "swift build"], workdir: coldFolder }), call_id: call, name: "shell", type: "function_call" }, index * 2 + 1),
      line({ call_id: call, output: words(5_000 + (index % 5) * 5_000, index), type: "function_call_output" }, index * 2 + 1),
    ].join("\n") + "\n"
  );
}

/** The highest growth mark `timeline` shows (-1: none). */
export function shownMark(timeline: ChatTimeline): number {
  let best = -1;
  const turn = timeline.turns.at(-1);
  if (turn === undefined) return best;
  // Growth lands at the end: the newest items are enough.
  for (let index = turn.items.length - 1; index >= Math.max(0, turn.items.length - 400); index -= 1) {
    const item = turn.items[index]!;
    if (item.type !== "agentText") continue;
    const match = markPattern.exec(item.value.markdown);
    if (match !== null) best = Math.max(best, Number(match[1]));
  }
  return best;
}

// MARK: the links

export type OpenLinkName = "this Mac" | "near" | "far";
export const nearLink: LinkModel = { roundTripMs: 5, bytesPerMs: 20_000 };
export const farLink: LinkModel = { roundTripMs: ColdLink.roundTripMs, bytesPerMs: ColdLink.bytesPerMs };

/** This Mac's reads, as LinkRead rows (SFTP over node fs: no wire, no trips). */
class CountingSftp {
  readonly reads: LinkRead[] = [];

  constructor(
    private readonly sftp: LocalSftp,
    private readonly file: string,
  ) {}

  wrap(): unknown {
    const sftp = this.sftp;
    return new Proxy(sftp, {
      get: (target, key) => {
        if (key !== "read") {
          const value = Reflect.get(target, key, target) as unknown;
          return typeof value === "function" ? (value as (...args: unknown[]) => unknown).bind(target) : value;
        }
        return (handle: Buffer, buffer: Uint8Array, at: number, length: number, position: number, done: (error: unknown, bytesRead: number) => void) => {
          const read: LinkRead = { kind: "sftp", path: this.file, offset: position, covered: 0, kept: 0, omit: false, omitted: [], wire: 0, sentAt: performance.now(), doneAt: 0 };
          this.reads.push(read);
          target.read(handle, buffer as Buffer, at, length, position, (error: unknown, got?: number) => {
            const bytesRead = got ?? 0;
            (read as { covered: number }).covered = bytesRead;
            (read as { kept: number }).kept = bytesRead;
            read.doneAt = performance.now();
            done(error, bytesRead);
          });
        };
      },
    });
  }
}

/** This Mac: the transcript a real file in a scratch folder, read by the app's reader over node fs (no relay, as This Mac reads). */
class ThisMacLink {
  readonly folder: string;
  readonly file: string;
  private readonly counting: CountingSftp;
  bytes = 0;

  constructor(text: string) {
    this.folder = mkdtempSync(path.join(process.env["HERDR_TEST_SCRATCH"] || tmpdir(), "long-run-"));
    this.file = path.join(this.folder, `${coldSessionID}.jsonl`);
    writeFileSync(this.file, text);
    this.bytes = Buffer.byteLength(text);
    this.counting = new CountingSftp(new LocalSftp(this.folder), this.file);
  }

  get reads(): LinkRead[] {
    return this.counting.reads;
  }

  append(text: string): void {
    appendFileSync(this.file, text);
    this.bytes += Buffer.byteLength(text);
  }

  /** The locate's command answered at once with the file (the real one runs /bin/sh over the agent's folder, never run here). */
  reader(): SshTranscriptReader {
    const client = new EventEmitter() as EventEmitter & Record<string, unknown>;
    client["exec"] = (_command: string, done: (error: Error | undefined, channel: unknown) => void): void => {
      const channel = Object.assign(new EventEmitter(), { stderr: new EventEmitter(), close: () => undefined });
      setImmediate(() => {
        done(undefined, channel);
        setImmediate(() => {
          channel.emit("data", Buffer.from(this.file + "\n"));
          channel.emit("close");
        });
      });
    };
    client["sftp"] = (done: (error: Error | undefined, sftp: unknown) => void): void => done(undefined, this.counting.wrap());
    client["end"] = (): void => void client.emit("end");
    const config = { host: "this-mac.invalid", port: 22, username: "fixture", privateKeyPath: "", herdrSession: "default" };
    return new SshTranscriptReader(config, new PinningHostKeyPolicy(new MemoryPinStore()), { timeoutMs: 120_000, connect: async () => client as never });
  }

  remove(): void {
    rmSync(this.folder, { recursive: true, force: true });
  }
}

/** Two other sessions of the same shape (the same lines under their own session ids), for panes w1:p2 and w1:p3. */
function otherSessions(text: string): { readonly paneId: string; readonly id: string; readonly path: string; readonly text: string }[] {
  return ["w1:p2", "w1:p3"].map((paneId, index) => {
    const id = `${index === 0 ? "6c2e8d3f" : "7d3f9e40"}-9a4b-4f7c-8d1e-2b3c4d5e6f70`;
    return { paneId, id, path: coldPath.replace(coldSessionID, id), text: text.split(coldSessionID).join(id) };
  });
}

/** The hosts with the other panes working (the sidebar lists them; the service warms them). */
function withOtherPanes(hosts: ChatHosts, others: readonly { readonly paneId: string; readonly id: string }[]): void {
  const pane = hosts.pane.bind(hosts);
  const agent = hosts.agent.bind(hosts);
  hosts.agentPanes = () => [...others.map((other) => ({ hostId: coldHost, paneId: other.paneId })), { hostId: coldHost, paneId: "w1:p1" }];
  hosts.pane = (host, id) => {
    const info = pane(host, "w1:p1");
    return info === null ? null : ({ ...info, paneID: id, terminalID: `t-${id}` } as typeof info);
  };
  hosts.agent = (host, id) => {
    const info = agent(host, "w1:p1");
    const other = others.find((one) => one.paneId === id);
    if (info === null) return null;
    return { ...info, paneID: id, agentStatus: "working", ...(other === undefined ? {} : { agentSession: { ...info.agentSession!, value: other.id } }) } as typeof info;
  };
}

// MARK: one open measured

export interface LoadEarlierPage {
  readonly ms: number;
  readonly reads: number;
  readonly bytes: number;
  readonly before: number;
  readonly after: number;
  readonly updateBytes: number;
}

/** One update the window got. */
export interface OpenUpdate {
  readonly at: number;
  readonly status: string;
  readonly items: number;
  readonly turns: number;
  readonly earlier: string;
  readonly mark: number;
  readonly payload: ChatUpdateEvent;
}

export interface OpenMeasure {
  readonly label: string;
  readonly link: OpenLinkName;
  readonly fileBytes: number;
  readonly updates: readonly OpenUpdate[];
  /** When each growth mark was written (ms from the open). */
  readonly marksWritten: readonly number[];
  readonly reads: readonly LinkRead[];
  /** Watch pushes (relay `grew` frames). */
  readonly pushes: number;
  readonly wireBytes: number;
  /** When the open began (the clock its reads' times are on: Date.now() on the modelled links, performance.now() on this Mac). */
  readonly startedAt: number;
  /** Commands run on the transcript connection (the locate's; the modelled links only). */
  readonly execs: number;
  /** Each Load earlier after the open: its time, reads, file bytes, the items before and after, the update it sent. */
  readonly pages: readonly LoadEarlierPage[];
  /** How long each pane read took to answer (contention runs only). */
  readonly paneReads: readonly number[];
  /** Each pane read's ask and answer, on the reads' clock (contention runs only). */
  readonly paneReadSpans: readonly { readonly sentAt: number; readonly doneAt: number }[];
  /** Every frame on the link, the other panes' too (the modelled links only). */
  readonly allReads: readonly LinkRead[];
  /** Reads of the warming panes' transcripts (contention runs only). */
  readonly warmingReads: number;
  /** Real time the run took (this Mac: the open itself; the modelled links: the CPU the reads and parses took). */
  readonly cpuMs: number;
}

/** The first update with messages on screen (live, not the launch cache). */
export function firstDraw(run: OpenMeasure): OpenUpdate | undefined {
  return run.updates.find((update) => update.status === "live" && update.items > 0 && update.payload.catchingUp !== true);
}

/** The first live update after the first draw with no loading line. */
export function loadingGone(run: OpenMeasure): OpenUpdate | undefined {
  const first = firstDraw(run);
  if (first === undefined) return undefined;
  return run.updates.find((update) => update.at >= first.at && update.status === "live" && update.earlier !== "loading");
}

/** How long growth mark `index` took to show from when it was written (null: it never did in the run). */
export function markDelay(run: OpenMeasure, index: number): number | null {
  const written = run.marksWritten[index];
  if (written === undefined) return null;
  const shown = run.updates.find((update) => update.mark >= index);
  return shown === undefined ? null : shown.at - written;
}

/** The longest delay of a mark written after the first draw and before the loading line was gone (null: none written then). */
export function fillMarkDelay(run: OpenMeasure): number | null {
  const first = firstDraw(run);
  const gone = loadingGone(run);
  if (first === undefined) return null;
  let worst: number | null = null;
  for (const [index, written] of run.marksWritten.entries()) {
    if (written < first.at || (gone !== undefined && written >= gone.at)) continue;
    const delay = markDelay(run, index);
    if (delay === null) return Infinity;
    worst = Math.max(worst ?? 0, delay);
  }
  return worst;
}

/** The longest delay of a mark written after the loading line was gone. */
export function afterMarkDelay(run: OpenMeasure): number | null {
  const gone = loadingGone(run);
  if (gone === undefined) return null;
  let worst: number | null = null;
  for (const [index, written] of run.marksWritten.entries()) {
    if (written < gone.at) continue;
    const delay = markDelay(run, index);
    if (delay === null) continue;
    worst = Math.max(worst ?? 0, delay);
  }
  return worst;
}

/** The transcript reads that had answered by `at` (ms from the open). */
export function readsBy(run: OpenMeasure, at: number): LinkRead[] {
  return run.reads.filter((read) => read.doneAt > 0 && read.doneAt - run.startedAt <= at);
}

/**
 * The launch cache's hand-over in an open that showed it: when the live chat replaced it (the first draw, ms from the
 * open; null: never), the transcript's frames asked until then (how many, the largest, the file bytes they covered,
 * the bytes on the wire) and the pane reads asked while the cache showed (how many, the slowest from ask to answer).
 */
export interface HandOver {
  readonly at: number | null;
  readonly frames: number;
  readonly largest: number;
  readonly covered: number;
  readonly wire: number;
  readonly paneReads: number;
  readonly slowestPaneRead: number | null;
  /** The other panes' frames asked until then (contention runs only). */
  readonly warmingFrames: number;
}

export function handOverOf(run: OpenMeasure): HandOver {
  const at = firstDraw(run)?.at ?? null;
  const until = at ?? Infinity;
  const frames = run.reads.filter((read) => read.covered > 0 && read.sentAt - run.startedAt <= until);
  const asked = run.paneReadSpans.filter((span) => span.sentAt - run.startedAt <= until);
  const path = run.reads[0]?.path;
  return {
    at,
    frames: frames.length,
    largest: Math.max(0, ...frames.map((read) => read.covered)),
    covered: frames.reduce((total, read) => total + read.covered, 0),
    wire: frames.reduce((total, read) => total + read.wire, 0),
    warmingFrames: run.allReads.filter((read) => read.path !== path && read.covered > 0 && read.sentAt - run.startedAt <= until).length,
    paneReads: asked.length,
    slowestPaneRead: asked.length === 0 ? null : Math.max(...asked.map((span) => span.doneAt - span.sentAt)),
  };
}

/**
 * Two launch caches of `text` (a long run): saved three lines before its end (the live read holds its rows, the oldest
 * about 60 rows back) and saved at 20 MB (the live read holds none of them, so the count decides).
 */
export function savedChats(text: string, save: (end: number) => ChatTimeline): { readonly name: string; readonly cache: ChatTimeline }[] {
  let fewLines = text.length - 1;
  for (let line = 0; line < 3; line += 1) fewLines = text.lastIndexOf("\n", fewLines - 1);
  return [
    { name: "cache written 3 lines ago", cache: save(fewLines + 1) },
    { name: "cache written at 20 MB", cache: save(text.lastIndexOf("\n", 20_000_000) + 1) },
  ];
}

/** The size of an update as the window gets it (its JSON, about what the IPC copy carries). */
export const updateBytes = (update: OpenUpdate): number => JSON.stringify(update.payload).length;

/** Opens the run's chat in the ChatService over `link`, appending a second of growth every `growEveryMs`, until the loading line is gone and `marksAfter` marks written after it have shown (or `limitMs`). */
export async function openLongRun(options: {
  readonly link: OpenLinkName;
  readonly text: string;
  readonly label: string;
  readonly format?: "claude" | "codex";
  readonly growEveryMs?: number;
  readonly marksAfter?: number;
  readonly limitMs?: number;
  /**
   * The far or near machine busy as it often is: two other working panes (sessions of the same size) warming
   * on the same relay channel as the chat opens, and the live row's pane reads every 400 ms (each the next
   * once the last answered).
   */
  readonly contention?: boolean;
  /** With `contention`: the other panes start warming this long before the chat opens (absent: with it). */
  readonly warmFirstMs?: number;
  /** Then Load earlier this many times, as clicks do, each once the last is done. */
  readonly loadEarlierPages?: number;
  /** The launch cache on show as the chat opens (the pane answers just after the open, as on a launch). */
  readonly launchCache?: ChatTimeline;
  /** The service's feed options (absent: the app's). */
  readonly feedOptions?: ChatFeedOptions;
}): Promise<OpenMeasure> {
  const format = options.format ?? "claude";
  const grow = format === "codex" ? codexGrowth : longRunGrowth;
  const growEveryMs = options.growEveryMs ?? 1_000;
  const marksAfter = options.marksAfter ?? 2;
  const limitMs = options.limitMs ?? 180_000;
  const local = options.link === "this Mac" ? new ThisMacLink(options.text) : null;
  const remote = local === null ? new ColdLink(format === "codex" ? `/Users/fixture/.codex/sessions/2026/11/01/rollout-2026-11-01T03-00-00-${codexID}.jsonl` : coldPath, options.text, options.link === "near" ? nearLink : farLink) : null;
  const reader = local !== null ? local.reader() : remote!.reader("relay");
  let answered = options.launchCache === undefined;
  const hosts = coldHosts(reader, () => answered);
  const others = options.contention === true && remote !== null ? otherSessions(options.text) : [];
  for (const other of others) remote!.others.set(other.path, new TextEncoder().encode(other.text));
  if (others.length > 0) withOtherPanes(hosts, others);
  if (format === "codex") {
    const agent = hosts.agent.bind(hosts);
    const pane = hosts.pane.bind(hosts);
    hosts.agent = (host, id) => {
      const info = agent(host, id);
      return info === null ? null : ({ ...info, agent: "codex", agentSession: { source: "herdr:codex", agent: "codex", kind: "id", value: codexID } } as typeof info);
    };
    hosts.pane = (host, id) => {
      const info = pane(host, id);
      return info === null ? null : ({ ...info, agent: "codex" } as typeof info);
    };
  }
  const service = new ChatService(hosts, "chat", options.feedOptions);
  const cache = options.launchCache;
  if (cache !== undefined) service.useLaunchCache({ chat: () => cache, catchingUp: () => !answered, noteChat: () => undefined });
  if (others.length > 0 && options.warmFirstMs !== undefined) {
    service.prefetch();
    await vi.advanceTimersByTimeAsync(options.warmFirstMs);
  }
  const updates: OpenUpdate[] = [];
  const marksWritten: number[] = [];
  const pages: LoadEarlierPage[] = [];
  const pageOwner = { id: 1 };
  const now = (): number => (local !== null ? performance.now() : Date.now());
  const start = now();
  const realStart = performance.now();
  const append = (text: string): void => (local !== null ? local.append(text) : remote!.append(text));
  const writeMark = (): void => {
    marksWritten.push(now() - start);
    append(grow(marksWritten.length - 1));
  };
  let drawn = false;
  const page = {
    id: 1,
    send: (_channel: string, payload: ChatUpdateEvent) => {
      const update: OpenUpdate = {
        at: now() - start,
        status: payload.state.status,
        items: itemCount(payload.timeline),
        turns: payload.timeline.turns.length,
        earlier: payload.timeline.earlier,
        mark: shownMark(payload.timeline),
        payload,
      };
      updates.push(update);
      // A line is written the moment the first messages are on screen, while the open is still going on.
      if (!drawn && update.status === "live" && update.items > 0) {
        drawn = true;
        writeMark();
      }
    },
    isDestroyed: () => false,
  };
  const growth = setInterval(writeMark, growEveryMs);
  service.open(page, coldHost, coldPane);
  if (!answered) {
    answered = true;
    service.refresh();
  }
  // The other panes start warming with the same snapshot.
  if (others.length > 0 && options.warmFirstMs === undefined) service.prefetch();
  const paneReads: number[] = [];
  const paneReadSpans: { sentAt: number; doneAt: number }[] = [];
  let reading = options.contention === true && remote !== null;
  const paneLoop = async (): Promise<void> => {
    let serial = 0;
    while (reading) {
      const asked = Date.now();
      serial += 1;
      try {
        await remote!.client!.request(JSON.stringify({ id: `pane-read-${serial}`, method: "pane.read", params: { pane_id: "w1:p1", lines: 80 } }), 60_000);
      } catch {
        break;
      }
      paneReads.push(Date.now() - asked);
      paneReadSpans.push({ sentAt: asked, doneAt: Date.now() });
      await new Promise((resolve) => setTimeout(resolve, 400));
    }
  };
  if (reading) void paneLoop();
  const done = (): boolean => {
    const run = measureOf();
    const gone = loadingGone(run);
    if (gone === undefined) return false;
    const after = marksWritten.map((at, index) => ({ at, index })).filter((mark) => mark.at >= gone.at);
    return after.length >= marksAfter && after.slice(0, marksAfter).every((mark) => markDelay(run, mark.index) !== null);
  };
  const measureOf = (): OpenMeasure => ({
    label: options.label,
    link: options.link,
    fileBytes: Buffer.byteLength(options.text),
    updates,
    marksWritten,
    reads: local !== null ? local.reads : remote!.readsOf(),
    pushes: remote?.pushes ?? 0,
    paneReads,
    paneReadSpans,
    allReads: remote?.reads ?? [],
    pages,
    warmingReads: others.reduce((total, other) => total + remote!.readsOf(other.path).length, 0),
    wireBytes: remote?.wireBytes ?? 0,
    execs: remote?.execs ?? 0,
    startedAt: start,
    cpuMs: performance.now() - realStart,
  });
  try {
    if (local !== null) {
      const end = performance.now() + limitMs;
      while (!done() && performance.now() < end) await new Promise((resolve) => setTimeout(resolve, 2));
    } else {
      await runClock(done, limitMs);
    }
    for (let page = 0; page < (options.loadEarlierPages ?? 0); page += 1) {
      const last = updates.at(-1);
      if (last === undefined || last.earlier !== "available") break;
      const at = now() - start;
      const readsBefore = measureOf().reads.length;
      const covered = (): number => measureOf().reads.reduce((total, read) => total + read.covered, 0);
      const bytesBefore = covered();
      let finished = false;
      void service.loadEarlier(pageOwner).finally(() => (finished = true));
      if (local !== null) {
        const end = performance.now() + limitMs;
        while (!finished && performance.now() < end) await new Promise((resolve) => setTimeout(resolve, 2));
      } else await runClock(() => finished, limitMs);
      pages.push({ ms: now() - start - at, reads: measureOf().reads.length - readsBefore, bytes: covered() - bytesBefore, before: last.items, after: updates.at(-1)?.items ?? 0, updateBytes: updateBytes(updates.at(-1)!) });
    }
  } finally {
    reading = false;
    clearInterval(growth);
    service.closeAll();
    local?.remove();
  }
  return measureOf();
}

/** A run's row: first draw, loading gone, a new line's delay during the fill and after it, bytes, frames, bytes read twice, updates. */
export function openRow(run: OpenMeasure): string {
  const first = firstDraw(run);
  const gone = loadingGone(run);
  const ms = (value: number | null | undefined): string => (value === null || value === undefined ? "never" : value === Infinity ? "not shown" : `${Math.round(value)} ms`);
  const until = gone?.at ?? Infinity;
  const reads = readsBy(run, until);
  const covered = run.reads.reduce((total, read) => total + read.covered, 0);
  const sizes = run.updates.map(updateBytes);
  const toGone = gone === undefined ? sizes : sizes.slice(0, run.updates.indexOf(gone) + 1);
  return (
    `${run.label} [${run.link}] ${(run.fileBytes / 1_000_000).toFixed(1)} MB: first draw ${ms(first?.at)} (${first?.items ?? 0} items), ` +
    `loading gone ${ms(gone?.at)} (${gone?.items ?? 0} items), new line during the open ${ms(fillMarkDelay(run))}, after ${ms(afterMarkDelay(run))}; ` +
    `read ${(covered / 1_000_000).toFixed(2)} MB in ${run.reads.length} reads (${reads.length} to loading gone) and ${run.pushes} pushes, ` +
    `${(rereadBytes(run.reads) / 1_000_000).toFixed(2)} MB twice, ${(run.wireBytes / 1_000_000).toFixed(2)} MB on the wire; ` +
    `${sizes.length} updates (${toGone.length} to loading gone), largest ${(Math.max(0, ...sizes) / 1_000).toFixed(0)} KB, ` +
    `${(toGone.reduce((a, b) => a + b, 0) / 1_000_000).toFixed(2)} MB to loading gone; ${Math.round(run.cpuMs)} ms real time` +
    (run.paneReads.length === 0 ? "" : `; pane reads ${run.paneReads.length}, slowest ${Math.max(...run.paneReads)} ms; ${run.warmingReads} warming reads`)
  );
}
