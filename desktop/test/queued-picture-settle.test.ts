// A picture message sent while Claude Code works, absorbed mid-turn, while the app runs: Claude Code writes its enqueue
// line, about 100 seconds of the turn's other lines, its `remove` line (reason absorbed_mid_turn), then its
// queued_command attachment line, whose own timestamp is the enqueue time (older than the lines just before it); no
// user line ever carries its text. The bubble settles on that line, once, at its place, with its picture, as a message
// without a picture does; two sends of the same words are two bubbles, one line settling one. Invented content only.

import { describe, expect, it } from "vitest";

import { PendingMessages } from "../src/shared/chat/pending";
import { session, shown } from "./support/chat-lines";
import { absorbedTurn, head, picture, sent, sentAt, tl, words } from "./support/kept-picture-lines";

const key = "fixture-host/w1:p1";
const scope = { terminalID: "t1", session };

describe("while the app runs: a picture message sent while Claude works settles on its queued_command line", () => {
  for (const withPicture of [true, false]) {
    it(withPicture ? "with its picture: one message row, at its place, and no bubble left" : "without a picture: the same (today's behaviour)", () => {
      const message = withPicture ? sent : words;
      const store = new PendingMessages();
      const released: string[] = [];
      store.onReleased((item) => released.push(item.kept ?? ""));
      store.reconcile(new Map([[key, scope]]), () => true);
      store.observe(key, tl(head));
      const id = store.add(key, message, sentAt, scope, false, "claude");
      if (withPicture) {
        store.typed(id, { check: "check-1", kept: "kept-1" });
        store.checked(id, "taken");
      } else store.delivered(id);
      const timeline = tl([...head, ...absorbedTurn(message)]);
      store.observe(key, timeline);
      expect(store.forPane(key)).toEqual([]);
      expect(store.wasSettled(id)).toBe(true);
      expect(released).toEqual(withPicture ? ["kept-1"] : []);
      // One row of the person's message, at the queued_command line's place (after the turn's second tool call).
      const rows = shown(timeline);
      expect(rows.filter((row) => row === `user:${words}`)).toHaveLength(1);
      expect(rows.indexOf(`user:${words}`)).toBeGreaterThan(rows.indexOf("tool:make step two"));
      const mine = timeline.turns.flatMap((turn) => turn.items).find((item) => item.type === "user" && item.value.text === words);
      expect(mine?.type === "user" ? mine.value.attachments.map((one) => one.path) : null).toEqual(withPicture ? [picture] : []);
    });
  }

  it("two sends of the same words with a picture: one line settles one bubble, the other waits", () => {
    const store = new PendingMessages();
    store.reconcile(new Map([[key, scope]]), () => true);
    store.observe(key, tl(head));
    const a = store.add(key, sent, sentAt, scope, false, "claude");
    const b = store.add(key, sent, sentAt + 5_000, scope, false, "claude");
    store.typed(a, { kept: "kept-a" });
    store.typed(b, { kept: "kept-b" });
    store.observe(key, tl([...head, ...absorbedTurn()]));
    expect(store.forPane(key).map((one) => one.id)).toEqual([b]);
  });
});
