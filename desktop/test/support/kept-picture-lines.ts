// Invented lines in Claude Code's transcript shapes for a picture message sent while Claude works and absorbed
// mid-turn: its enqueue line, the turn's work, its `remove` line (reason absorbed_mid_turn), then its queued_command
// attachment line timed at the enqueue (older than the lines just before it); a compaction and later turns after it.

import type { ChatTimeline } from "../../src/shared/chat/model";
import { json, session, timelineOf } from "./chat-lines";

export const picture = "/Users/fixture/.adari-attachments-0123456789abcdef0123456789abcdef/attachment-44444444-4444-4444-4444-444444444444.png";
export const words = "tighten the header spacing like this";
export const sent = `${words} ${picture}`;
export const base = Date.parse("2026-11-20T10:00:00.000Z");
/** The send's Return, on this Mac's clock: ten seconds into the turn. */
export const sentAt = base + 10_000;
export const iso = (ms: number): string => new Date(base + ms).toISOString();
export const sec = (s: number): string => iso(s * 1_000);

export type J = Parameters<typeof json>[0];
export const line = (fields: Record<string, J>): string => json({ cwd: "/fixture/proj", isSidechain: false, sessionId: session, userType: "external", version: "2.1.316", ...fields });
export const typedLine = (uuid: string, text: string, s: number, extra: Record<string, J> = {}): string =>
  line({ type: "user", uuid, parentUuid: null, timestamp: sec(s), message: { role: "user", content: text }, ...extra });
export const toolUse = (uuid: string, id: string, command: string, s: number): string =>
  line({ type: "assistant", uuid, timestamp: sec(s), message: { id: `msg_${uuid}`, role: "assistant", type: "message", stop_reason: "tool_use", content: [{ type: "tool_use", id, name: "Bash", input: { command } }] } });
export const toolResult = (uuid: string, id: string, s: number): string =>
  line({ type: "user", uuid, timestamp: sec(s), message: { role: "user", content: [{ type: "tool_result", tool_use_id: id, content: "ok", is_error: false }] } });
export const answer = (uuid: string, text: string, s: number): string =>
  line({ type: "assistant", uuid, timestamp: sec(s), message: { id: `msg_${uuid}`, role: "assistant", type: "message", stop_reason: "end_turn", content: [{ type: "text", text }] } });
export const enqueue = (text: string, s: number): string => json({ type: "queue-operation", operation: "enqueue", timestamp: sec(s), sessionId: session, content: text });
export const popAll = (text: string, s: number): string => json({ type: "queue-operation", operation: "popAll", timestamp: sec(s), sessionId: session, content: text });
export const absorbed = (text: string, s: number, n = 1): string =>
  json({ type: "queue-operation", operation: "remove", timestamp: sec(s), sessionId: session, content: text, reason: "absorbed_mid_turn", commandUuid: `cmd-${n}`, deliveryId: `delivery-${n}` });
/** Claude Code's queued_command line: its own timestamp is the enqueue time (`ms` into the file's clock). */
export const queuedCommand = (text: string, ms: number, n = 1): string =>
  line({
    type: "attachment",
    uuid: `queued-${n}`,
    parentUuid: "r-2",
    timestamp: iso(ms),
    attachment: { type: "queued_command", prompt: text, source_uuid: `source-${n}`, delivery_id: `delivery-${n}`, commandMode: "prompt", origin: { kind: "human" }, timestamp: iso(ms), humanTurn: true },
    rendered: [{ content: text }],
    renderedRole: "system",
  });
export const compacted = (s: number): string => typedLine("compact-1", "Summary of the conversation so far.", s, { isCompactSummary: true });

/** The turn the message went into: the person's prompt and a running tool call (its baseline's last item). */
export const head = [typedLine("u-0", "start the refactor", 0), toolUse("a-1", "toolu_1", "make step one", 2)];
/** The rest of that turn: the queue's enqueue at the send, the turn's work, the absorb, its queued_command line. */
export const absorbedTurn = (text = sent): string[] => [
  enqueue(text, 10),
  toolResult("r-1", "toolu_1", 50),
  toolUse("a-2", "toolu_2", "make step two", 60),
  toolResult("r-2", "toolu_2", 109),
  absorbed(text, 110),
  queuedCommand(text, 10_000 - 110),
  answer("a-9", "Done, spacing tightened.", 112),
];
/** About 53 minutes later the session is compacted, and the conversation goes on for hours. */
export const laterTurns = (from = 3_180, turns = 6): string[] => [
  compacted(from),
  ...Array.from({ length: turns }, (_, n) => [typedLine(`u-${n + 10}`, `next step ${n}`, from + 60 + n * 1_800), answer(`d-${n + 10}`, `step ${n} done`, from + 90 + n * 1_800)]).flat(),
];

export const text = (lines: readonly string[]): string => lines.join("\n") + "\n";
export const tl = (lines: readonly string[]): ChatTimeline => timelineOf(lines).timeline;
