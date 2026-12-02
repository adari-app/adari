// A link that stalls: the modelled relay link (cold-link.ts) with the app's own transcript reader on it at its
// real deadline (20 s a read), where each relay `read` frame can be answered, never answered (dropped) or
// answered late. Chat's reads are the reader's; nothing here stands in for a deadline.

import { vi } from "vitest";

import { SshTranscriptReader } from "../../src/main/chat/ssh-reader";
import { MemoryPinStore, PinningHostKeyPolicy } from "../../src/main/herdr/host-key-pinning";
import { ChatFeed, standardColdLoad, type ChatFeedUpdate } from "../../src/shared/chat/feed";
import type { TranscriptSessionRef } from "../../src/shared/chat/locator";
import { ChatWarmGate, WarmingReader } from "../../src/shared/chat/shelf";
import { claudeSession } from "./chat-lines";
import { ColdLink, coldPath, coldSession, itemCount } from "./cold-link";

/** One relay `read` frame the reader wrote. */
export interface StallRead {
  readonly index: number;
  readonly path: string;
  /** Its offset (null for a tail read). */
  readonly offset: number | null;
  readonly max: number;
  readonly at: number;
  readonly fate: ReadFate;
}

/** What the link does with a read frame: answers it, never answers it, or answers it this many ms late. */
export type ReadFate = "answer" | "drop" | { readonly lateMs: number };

/** A long session: a first window of 512 KB holds one turn of it, so the screenful takes several reads back. */
let longText: string | null = null;
export const longSession = (): string => (longText ??= coldSession({ textTurns: 100, imageTurns: 8, rounds: 4 }));

export class StallLink {
  readonly link: ColdLink;
  readonly reader: SshTranscriptReader;
  readonly reads: StallRead[] = [];
  /** Decides each read frame's fate, by its place among the transcript's reads. */
  plan: (read: Omit<StallRead, "fate">) => ReadFate = () => "answer";
  /** The watch frames are taken (true) or never answered (false: no growth is pushed). */
  watches = true;
  private readonly start = Date.now();
  private pending = 0;

  constructor(text: string, path: string = coldPath) {
    this.link = new ColdLink(path, text);
    const link = this.link as unknown as { relayLine: (line: string) => void };
    const pass = link.relayLine.bind(this.link);
    link.relayLine = (line: string) => {
      const frame = JSON.parse(line) as Record<string, unknown>;
      if (frame["relay"] === "watch" && !this.watches) return;
      if (frame["relay"] !== "read") {
        pass(line);
        return;
      }
      const asked = {
        index: this.reads.length,
        path: String(frame["path"]),
        offset: typeof frame["offset"] === "number" ? frame["offset"] : null,
        max: Number(frame["max"] ?? 0),
        at: Date.now() - this.start,
      };
      const fate = this.plan(asked);
      this.reads.push({ ...asked, fate });
      if (fate === "answer") pass(line);
      else if (fate !== "drop") setTimeout(() => pass(line), fate.lateMs);
    };
    const relay = this.link.relay();
    const config = { host: "mini.invalid", port: 22, username: "fixture", privateKeyPath: "", herdrSession: "default" };
    // The app's reader as the backend makes it: its own deadline (20 s), reads on the command connection's relay.
    this.reader = new SshTranscriptReader(config, new PinningHostKeyPolicy(new MemoryPinStore()), {
      connect: async () => this.link.sshClient() as never,
      // As the transport's readyRelay: the relay while it is up, else none (the reader goes over SFTP).
      relay: async () => (relay.up ? relay : null),
    });
    // Reads the feed is waiting on now (asked, not yet answered or failed).
    const counted = <A extends unknown[], T>(call: (...args: A) => Promise<T>) => (...args: A): Promise<T> => {
      this.pending += 1;
      return call(...args).finally(() => {
        this.pending -= 1;
      });
    };
    const reader = this.reader as unknown as Record<string, unknown>;
    reader["readWithIdentity"] = counted(this.reader.readWithIdentity.bind(this.reader));
    reader["read"] = counted(this.reader.read.bind(this.reader));
    reader["size"] = counted(this.reader.size.bind(this.reader));
  }

  /** Milliseconds since the link was made (the fake clock). */
  get now(): number {
    return Date.now() - this.start;
  }

  /** Reads of the transcript the reader is waiting on now. */
  get inFlight(): number {
    return this.pending;
  }

  /** The transcript's read frames from `from` ms on whose range starts before `before` (reads back of earlier bytes). */
  readsBack(before: number, from = 0): StallRead[] {
    return this.reads.filter((read) => read.at >= from && read.max > 0 && read.offset !== null && read.offset < before);
  }
}

/** One update as a step: when, the state, the items and what the earlier row says. */
export interface StallStep {
  readonly at: number;
  readonly status: string;
  readonly items: number;
  readonly earlier: string;
}

/** A Chat opened cold on the link as a window's is (the service's reader on show, the standard cold load), its steps kept. */
export function openChat(stall: StallLink, options: { readonly pollIntervalMs?: number } = {}): { feed: ChatFeed<TranscriptSessionRef>; steps: StallStep[] } {
  const reader = new WarmingReader<TranscriptSessionRef>(stall.reader, "mini", new ChatWarmGate(), false);
  // On show in a window (as the service says of a chat a window shows).
  const feed = new ChatFeed<TranscriptSessionRef>(reader, {
    cold: standardColdLoad,
    open: () => true,
    ...(options.pollIntervalMs === undefined ? {} : { pollIntervalMs: options.pollIntervalMs }),
  });
  const steps: StallStep[] = [];
  feed.subscribe((update: ChatFeedUpdate) => steps.push({ at: stall.now, status: update.state.status, items: itemCount(update.timeline), earlier: update.timeline.earlier }));
  feed.start(claudeSession);
  return { feed, steps };
}

/** Runs the fake clock `ms` on, timer by timer. */
export async function runFor(ms: number): Promise<void> {
  const end = Date.now() + ms;
  while (Date.now() < end) {
    const next = vi.getTimerCount() === 0 ? end : Math.min(end, Date.now() + 1_000);
    await vi.advanceTimersByTimeAsync(Math.max(1, Math.min(next - Date.now(), 250)));
  }
}
