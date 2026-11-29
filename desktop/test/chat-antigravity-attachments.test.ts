// A message sent from Chat with uploads, as Antigravity CLI's transcript keeps it: the typed words, then each upload's
// path after a single space (src/shared/attachments.ts). The reader takes the paths out as every other agent's reader
// does, so the message shows its words with its attachments and the bubble shown at the send settles into it.
// Invented steps only, written in the shape of the synthetic fixtures in chat-antigravity-parser.test.ts.

import { describe, expect, it } from "vitest";

import { ChatTimelineBuilder } from "../src/shared/chat/builder";
import { turnUserMessage, type ChatTimeline, type ChatUserMessage, type TranscriptEvent } from "../src/shared/chat/model";
import { TranscriptParser } from "../src/shared/chat/parser";
import { pendingLabel, PendingMessages, userMessages } from "../src/shared/chat/pending";

const time = (second: number): string => `2026-11-08T10:00:${String(second).padStart(2, "0")}Z`;
const seconds = (second: number): number => Date.parse(time(second)) / 1_000;

function step(index: number, type: string, extra: Record<string, unknown> = {}): string {
  const source = type === "USER_INPUT" ? "USER_EXPLICIT" : type === "CONVERSATION_HISTORY" ? "SYSTEM" : "MODEL";
  return JSON.stringify({ step_index: index, source, type, status: "DONE", created_at: time(index), ...extra });
}
/** The user's prompt as the CLI writes it: the request, then its metadata blocks. */
const prompt = (text: string): string =>
  `<USER_REQUEST>\n${text}\n</USER_REQUEST>\n<ADDITIONAL_METADATA>\nThe current local time is: 2026-11-08T05:00:00-05:00.\n</ADDITIONAL_METADATA>`;
const said = (index: number, text: string): string => step(index, "USER_INPUT", { content: prompt(text) });

const folder = "/Users/fixture/.adari-attachments-0123456789abcdef0123456789abcdef";
const picture = `${folder}/attachment-55555555-5555-4555-8555-555555555555.png`;
const notes = `${folder}/attachment-66666666-6666-4666-8666-666666666666.pdf`;
/** The upload folder's name before the app was renamed. */
const older = "/Users/fixture/.herdr-companion-attachments-0123456789abcdef0123456789abcdef/attachment-77777777-7777-4777-8777-777777777777.jpg";

function events(lines: readonly string[]): TranscriptEvent[] {
  const parser = new TranscriptParser("antigravity");
  let offset = 0;
  return lines.flatMap((line) => {
    const read = parser.parse(line, offset).events;
    offset += new TextEncoder().encode(line).length + 1;
    return read;
  });
}
const messages = (lines: readonly string[]): ChatUserMessage[] =>
  events(lines).flatMap((event) => (event.type === "userMessage" ? [event.message] : []));
function timeline(lines: readonly string[]): ChatTimeline {
  const parser = new TranscriptParser("antigravity");
  const builder = new ChatTimelineBuilder();
  let offset = 0;
  for (const line of lines) {
    builder.apply(parser.parse(line, offset).events, offset);
    offset += new TextEncoder().encode(line).length + 1;
  }
  return builder.timeline;
}

describe("antigravity transcript: a message with uploads", () => {
  it("one upload after the words: the words alone, with that upload as its attachment", () => {
    expect(messages([said(0, `What is in this picture? ${picture}`)])).toEqual([
      { id: "agy-0", text: "What is in this picture?", time: seconds(0), attachments: [{ path: picture, mediaType: null }] },
    ]);
  });

  it("two uploads: both, in the order they were sent", () => {
    const [message] = messages([said(0, `Compare these ${picture} ${notes}`)]);
    expect(message?.text).toBe("Compare these");
    expect(message?.attachments.map((item) => item.path)).toEqual([picture, notes]);
  });

  it("an upload in the folder named before the app's rename comes out the same way", () => {
    const [message] = messages([said(0, `Look at this ${older}`)]);
    expect(message?.text).toBe("Look at this");
    expect(message?.attachments).toEqual([{ path: older, mediaType: null }]);
  });

  it("an upload with no words is a message of its attachment alone", () => {
    expect(messages([said(0, picture)])).toEqual([{ id: "agy-0", text: "", time: seconds(0), attachments: [{ path: picture, mediaType: null }] }]);
  });

  it("only the user's request is read: a path in the metadata blocks is not an attachment of the message", () => {
    const content = `<USER_REQUEST>\nTidy the project\n</USER_REQUEST>\n<ADDITIONAL_METADATA>\nOpen file: ${picture}\n</ADDITIONAL_METADATA>`;
    expect(messages([step(0, "USER_INPUT", { content })])).toEqual([{ id: "agy-0", text: "Tidy the project", time: seconds(0), attachments: [] }]);
  });

  it("no upload: the message is exactly what it was, words, lines and indent kept", () => {
    const typed = "Fix the header:\n  - keep the logo\n  - drop the border";
    expect(messages([said(0, typed)])).toEqual([{ id: "agy-0", text: typed, time: seconds(0), attachments: [] }]);
    // With no request block the content without its metadata blocks is the message, as before.
    const bare = "Run the tests\n<ADDITIONAL_METADATA>\nThe current local time is: 2026-11-08T05:00:00-05:00.\n</ADDITIONAL_METADATA>";
    expect(messages([step(1, "USER_INPUT", { content: bare })])).toEqual([{ id: "agy-1", text: "Run the tests", time: seconds(1), attachments: [] }]);
    // Nothing typed is still no message.
    expect(messages([said(2, "   ")])).toEqual([]);
  });
});

describe("antigravity: the bubble shown at the send settles into the transcript's message", () => {
  const key = "host/w1:p1";
  const before = [said(0, "Tidy the project"), step(1, "CONVERSATION_HISTORY"), step(2, "PLANNER_RESPONSE", { content: "Tidied." })];

  it("words and one upload: one message, the transcript's, with its picture; no bubble is left saying Queued", () => {
    const store = new PendingMessages();
    store.observe(key, timeline(before));
    store.add(key, `What is in this picture? ${picture}`, seconds(3) * 1_000);
    expect(pendingLabel(store.forPane(key)[0]!, true, seconds(3) * 1_000)).toBe("Queued");
    const after = timeline([...before, said(4, `What is in this picture? ${picture}`), step(5, "PLANNER_RESPONSE", { content: "Working on it." })]);
    store.observe(key, after);
    expect(store.forPane(key)).toEqual([]);
    const last = turnUserMessage(after.turns.at(-1)!);
    expect(last?.text).toBe("What is in this picture?");
    expect(last?.attachments).toEqual([{ path: picture, mediaType: null }]);
    expect(userMessages(after).map((message) => message.text)).toEqual(["Tidy the project", "What is in this picture?"]);
  });

  it("the same send with the words alone settles as it did", () => {
    const store = new PendingMessages();
    store.observe(key, timeline(before));
    store.add(key, "What is in this picture?", seconds(3) * 1_000);
    store.observe(key, timeline([...before, said(4, "What is in this picture?")]));
    expect(store.forPane(key)).toEqual([]);
  });
});
