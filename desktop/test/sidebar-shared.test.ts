// The shared sidebar file's rules (src/shared/sidebar-shared.ts): what a read of
// `~/.adari/sidebar.json` gives for one session, the bytes a write makes, the
// first meeting and the steps per saved machine entry. The fixture under
// fixtures/sidebar-shared is HerdrKit's own (Tests/Fixtures/sidebar-shared, kept
// equal by fixtures-sync.test.ts): the phone's SidebarSharedTests read and write
// the same bytes.

import { readFileSync } from "node:fs";
import path from "node:path";

import { describe, expect, it } from "vitest";

import { emptyFoldState, fold, type SidebarFoldState } from "../src/shared/sidebar-model";
import {
  adoptArrangement,
  arrangementOf,
  decodeSharedMarks,
  emptyArrangement,
  firstMeeting,
  maximumSharedSidebarBytes,
  readSharedSidebar,
  sharedFolded,
  sharedLocalStep,
  sharedReadStep,
  sharedSidebarBytes,
  sharedWrittenStep,
  sharedWriteTarget,
  sharedIntentOf,
  firstMeetingBrings,
  samePlace,
  sharedPlace,
  type SharedArrangement,
} from "../src/shared/sidebar-shared";
import { fixturesRoot } from "./support/swift-fixtures";

const fixture = (name: string): Uint8Array => new Uint8Array(readFileSync(path.join(fixturesRoot, "sidebar-shared", name)));
const text = (data: Uint8Array | null): string | null => (data === null ? null : new TextDecoder().decode(data));
const bytes = (value: string): Uint8Array => new TextEncoder().encode(value);
const arrangement = (order: readonly [string, number][], folded: readonly string[] = []): SharedArrangement => ({
  order: order.map(([id, seen]) => ({ id, seen })),
  folded,
});

describe("the shared fixture, as the phone reads and writes it", () => {
  const expected = JSON.parse(text(fixture("expected.json"))!) as Record<string, SharedArrangement | null>;

  it("reads each session to the arrangement both apps take", () => {
    for (const [session, wanted] of Object.entries(expected)) {
      const read = readSharedSidebar(fixture("file.json"), session);
      expect(read.kind, session).toBe("usable");
      expect(read.kind === "usable" ? read.session : undefined, session).toEqual(wanted);
    }
  });

  it("writes the fixture, a file in the apps' form, back to the same bytes for every session", () => {
    for (const [session, wanted] of Object.entries(expected)) {
      if (wanted === null) continue;
      const read = readSharedSidebar(fixture("file.json"), session);
      expect(text(sharedSidebarBytes(read, session, wanted)), session).toBe(text(fixture("file.json")));
    }
  });

  it("a change to one session keeps the others, the unknown keys and their places", () => {
    const change = JSON.parse(text(fixture("change.json"))!) as SharedArrangement & { session: string };
    const read = readSharedSidebar(fixture("file.json"), change.session);
    expect(text(sharedSidebarBytes(read, change.session, change))).toBe(text(fixture("after.json")));
  });

  it("a new file holds the version, then the session's order, then its folded workspaces, sorted", () => {
    const change = JSON.parse(text(fixture("change.json"))!) as SharedArrangement & { session: string };
    expect(text(sharedSidebarBytes({ kind: "absent" }, change.session, change))).toBe(text(fixture("new.json")));
    expect(readSharedSidebar(fixture("new.json"), change.session)).toMatchObject({ kind: "usable", session: { order: change.order, folded: ["w3", "w9"] } });
  });
});

describe("a read", () => {
  it("no file is absent", () => {
    expect(readSharedSidebar(null, "default")).toEqual({ kind: "absent" });
  });

  it.each([
    ["not JSON", "{ not json"],
    ["an array", "[]"],
    ["version 2", '{"version": 2, "sessions": {}}'],
    ["no version", '{"sessions": {}}'],
    ["a version in words", '{"version": "1", "sessions": {}}'],
    ["sessions as a list", '{"version": 1, "sessions": []}'],
    ["the session's entry as a list", '{"version": 1, "sessions": {"default": []}}'],
    ["a number that does not come back", '{"version": 1, "sessions": {}, "big": 9007199254740993}'],
    ["a lone surrogate", '{"version": 1, "sessions": {}, "odd": "\\ud800"}'],
    ["not UTF-8", "ÿ"],
  ])("%s: never rewritten", (_name, body) => {
    const data = body === "ÿ" ? new Uint8Array([0x7b, 0xff, 0x7d]) : bytes(body);
    const read = readSharedSidebar(data, "default");
    expect(read.kind).toBe("unusable");
    expect(sharedSidebarBytes(read, "default", arrangement([["w1", 1]]))).toBeNull();
  });

  it("larger than 256 KB: never rewritten", () => {
    const big = bytes(`{"version": 1, "sessions": {}, "pad": "${"x".repeat(maximumSharedSidebarBytes)}"}`);
    expect(readSharedSidebar(big, "default")).toMatchObject({ kind: "unusable", reason: "larger than 256 KB" });
  });

  it("a session not in the file reads as none; another session's entry is not looked at", () => {
    const read = readSharedSidebar(bytes('{"version": 1, "sessions": {"work": 7}}'), "default");
    expect(read).toMatchObject({ kind: "usable", session: null });
    expect(readSharedSidebar(bytes('{"version": 1}'), "default")).toMatchObject({ kind: "usable", session: null });
  });

  it("each field on its own: a malformed or too long one reads as empty, as the local store reads it", () => {
    const long = JSON.stringify(Array.from({ length: 501 }, (_, index) => ({ id: `w${index}`, seen: 1 })));
    const cases: [string, SharedArrangement][] = [
      ['{"order": "w1", "folded": ["b", "a", "a"]}', arrangement([], ["a", "b"])],
      ['{"order": [{"id": "", "seen": 1}], "folded": [1]}', emptyArrangement],
      [`{"order": ${long}, "folded": ${JSON.stringify(Array.from({ length: 501 }, (_, index) => `f${index}`))}}`, emptyArrangement],
      ['{"order": [{"id": "w1", "seen": 5}], "folded": []}', arrangement([["w1", 5]])],
    ];
    for (const [entry, wanted] of cases) {
      expect(readSharedSidebar(bytes(`{"version": 1, "sessions": {"default": ${entry}}}`), "default"), entry).toMatchObject({ kind: "usable", session: wanted });
    }
  });

  it("a session called __proto__ is an entry like any other", () => {
    const read = readSharedSidebar(bytes('{"version": 1, "sessions": {"__proto__": {"order": [], "folded": ["w1"]}}}'), "__proto__");
    expect(read).toMatchObject({ kind: "usable", session: { order: [], folded: ["w1"] } });
    expect(text(sharedSidebarBytes(read, "__proto__", arrangement([], ["w2"])))).toBe(
      '{\n  "version": 1,\n  "sessions": {\n    "__proto__": {\n      "order": [],\n      "folded": [\n        "w2"\n      ]\n    }\n  }\n}\n',
    );
  });
});

describe("the arrangement in the fold state", () => {
  const state: SidebarFoldState = {
    ...emptyFoldState,
    mode: "priority",
    foldedWorkspaces: { m1: ["w2", "w1"], m2: ["x"] },
    expandedWorkspaces: { m1: ["w1"] },
    workspaceOrder: { m1: [{ id: "w2", seen: 4 }], m2: [{ id: "x", seen: 1 }] },
  };

  it("is the machine's order and its folded workspaces, sorted", () => {
    expect(arrangementOf(state, "m1")).toEqual(arrangement([["w2", 4]], ["w1", "w2"]));
    expect(arrangementOf(state, "none")).toEqual(emptyArrangement);
  });

  it("taking one replaces only that machine's order and folds", () => {
    const adopted = adoptArrangement(state, "m1", arrangement([["w1", 9]], ["w3"]));
    expect(adopted).toEqual({ ...state, foldedWorkspaces: { m1: ["w3"], m2: ["x"] }, workspaceOrder: { m1: [{ id: "w1", seen: 9 }], m2: [{ id: "x", seen: 1 }] } });
    const cleared = adoptArrangement(adoptArrangement(state, "m1", emptyArrangement), "m2", emptyArrangement);
    expect(cleared).toEqual({ mode: "priority", foldedWorkspaces: {}, expandedWorkspaces: { m1: ["w1"] }, foldedPrioritySections: [] });
    expect(fold.decode(JSON.parse(JSON.stringify(cleared)))).toEqual(cleared);
  });

  it("folded ids are kept once and sorted by UTF-16 units, at most 500", () => {
    expect(sharedFolded(["b", "B", "a", "b", "é", "z"])).toEqual(["B", "a", "b", "z", "é"]);
    expect(sharedFolded(Array.from({ length: 600 }, (_, index) => `f${String(index).padStart(3, "0")}`))).toHaveLength(500);
    // UTF-16 units: an emoji's surrogates sort before U+FF5E (the phone sorts them the same way).
    expect(sharedFolded(["\uFF5E", "\u{1F600}"])).toEqual(["\u{1F600}", "\uFF5E"]);
  });
});

describe("the steps per saved machine entry", () => {
  const own = arrangement([["w1", 1], ["w2", 1]], ["w2"]);
  const other = arrangement([["w2", 2], ["w1", 2]], ["w1"]);

  it("first meeting, no file, an own order: it goes in (the first meeting's write)", () => {
    expect(sharedReadStep(null, "p", null, own)).toEqual({ write: true, mark: { place: "p", pending: true, meeting: "both" }, base: emptyArrangement });
  });

  it("first meeting, both empty: nothing written, no file made", () => {
    expect(sharedReadStep(null, "p", null, emptyArrangement)).toEqual({ write: false, mark: { place: "p", pending: false }, base: emptyArrangement });
  });

  it("first meeting, a file with an order and folds: the file wins on both, nothing written", () => {
    expect(sharedReadStep(null, "p", other, own)).toEqual({ adopt: other, write: false, mark: { place: "p", pending: false }, base: other });
  });

  it("first meeting, a file with folds only: the order goes in, the folds are taken", () => {
    const folds = arrangement([], ["w9"]);
    const merged = arrangement([["w1", 1], ["w2", 1]], ["w9"]);
    expect(firstMeeting(own, folds)).toEqual(merged);
    expect(sharedReadStep(null, "p", folds, own)).toEqual({ adopt: merged, write: true, mark: { place: "p", pending: true, meeting: "order" }, base: folds });
  });

  it("met: the file wins at every read, and taking it never writes", () => {
    expect(sharedReadStep({ place: "p", pending: false }, "p", other, own)).toEqual({ adopt: other, write: false, mark: { place: "p", pending: false }, base: other });
    expect(sharedReadStep({ place: "p", pending: false }, "p", own, own)).toEqual({ write: false, mark: { place: "p", pending: false }, base: own });
  });

  it("a change still waiting is written instead of taking the file", () => {
    expect(sharedReadStep({ place: "p", pending: true }, "p", other, own)).toEqual({ write: true, mark: { place: "p", pending: true }, base: other });
    expect(sharedReadStep({ place: "p", pending: true }, "p", own, own)).toEqual({ write: false, mark: { place: "p", pending: false }, base: own });
  });

  it("a mark for another place (an edited account or session): the file's is taken whole, nothing written, a waiting change dropped", () => {
    expect(sharedReadStep({ place: "old", pending: true }, "p", other, own)).toEqual({ adopt: other, write: false, mark: { place: "p", pending: false }, base: other });
    // Nothing there for the session: Herdr's order, nothing folded (not the old place's arrangement).
    expect(sharedReadStep({ place: "old", pending: false }, "p", null, own)).toEqual({ adopt: emptyArrangement, write: false, mark: { place: "p", pending: false }, base: emptyArrangement });
    // Folds only there: those, and no order (no field of the old place's goes in).
    const folds = arrangement([], ["w9"]);
    expect(sharedReadStep({ place: "old", pending: true, meeting: "both" }, "p", folds, own)).toEqual({ adopt: folds, write: false, mark: { place: "p", pending: false }, base: folds });
    expect(sharedReadStep({ place: "old", pending: false }, "p", null, emptyArrangement)).toEqual({ write: false, mark: { place: "p", pending: false }, base: emptyArrangement });
    // No mark at all (kept from before the file was shared): the first meeting as before.
    expect(sharedReadStep(null, "p", null, own)).toEqual({ write: true, mark: { place: "p", pending: true, meeting: "both" }, base: emptyArrangement });
  });

  it("met, the session gone from the file: the app's own goes back in, field by field as a first meeting", () => {
    expect(sharedReadStep({ place: "p", pending: false }, "p", null, own)).toEqual({ write: true, mark: { place: "p", pending: true, meeting: "both" }, base: emptyArrangement });
  });

  it("a first meeting's write still waiting meets the file again at the next read; a change the person made is written whole", () => {
    const meeting = { place: "p", pending: true, meeting: "both" } as const;
    // Another device's order is there now: taken, and only the folds of its own go in.
    const theirs = arrangement([["w2", 2], ["w1", 2]], []);
    expect(sharedReadStep(meeting, "p", theirs, own)).toEqual({
      adopt: arrangement([["w2", 2], ["w1", 2]], ["w2"]),
      write: true,
      mark: { place: "p", pending: true, meeting: "folded" },
      base: theirs,
    });
    expect(sharedReadStep(meeting, "p", other, own)).toEqual({ adopt: other, write: false, mark: { place: "p", pending: false }, base: other });
    expect(sharedReadStep({ place: "p", pending: true }, "p", other, own)).toEqual({ write: true, mark: { place: "p", pending: true }, base: other });
  });

  it("a first meeting's write that brought one field puts in only that one; the other is the file's as it is then, also empty", () => {
    // It brought the order (the file held folds, taken); another device took the fold out since.
    const brought = { place: "p", pending: true, meeting: "order" } as const;
    expect(sharedReadStep(brought, "p", emptyArrangement, own)).toEqual({
      adopt: arrangement([["w1", 1], ["w2", 1]], []),
      write: true,
      mark: brought,
      base: emptyArrangement,
    });
    // Another device's order is there now: nothing of its own is left to add.
    const theirs = arrangement([["w2", 2], ["w1", 2]], []);
    expect(sharedReadStep(brought, "p", theirs, own)).toEqual({ adopt: theirs, write: false, mark: { place: "p", pending: false }, base: theirs });
    // The mirror: it brought the folds; another device's file holds no order now.
    const folds = { place: "p", pending: true, meeting: "folded" } as const;
    expect(sharedReadStep(folds, "p", emptyArrangement, own)).toEqual({ adopt: arrangement([], ["w2"]), write: true, mark: folds, base: emptyArrangement });
    // Gone from the file meanwhile: still only its own fields go back in.
    expect(sharedReadStep(brought, "p", null, own)).toEqual({ adopt: arrangement([["w1", 1], ["w2", 1]], []), write: true, mark: brought, base: emptyArrangement });
  });

  it("what a first meeting brings: the fields of its own where the file holds nothing", () => {
    const empty = emptyArrangement;
    expect(firstMeetingBrings(own, empty)).toBe("both");
    expect(firstMeetingBrings(own, arrangement([], ["w9"]))).toBe("order");
    expect(firstMeetingBrings(own, arrangement([["w3", 1]], []))).toBe("folded");
    expect(firstMeetingBrings(own, other)).toBeNull();
    expect(firstMeetingBrings(arrangement([["w1", 1]], []), empty)).toBe("order");
    expect(firstMeetingBrings(empty, empty)).toBeNull();
    expect(firstMeetingBrings(own, empty, "order")).toBe("order");
    expect(firstMeetingBrings(own, empty, "folded")).toBe("folded");
    expect(firstMeetingBrings(own, arrangement([], ["w9"]), "folded")).toBeNull();
  });

  it("the first meeting's write merges its own fields into the file as it finds it; a change the person made goes in whole", () => {
    const theirs = arrangement([["w2", 2], ["w1", 2]], []);
    expect(sharedWriteTarget("meeting-both", own, theirs)).toEqual(arrangement([["w2", 2], ["w1", 2]], ["w2"]));
    expect(sharedWriteTarget("meeting-both", own, other)).toEqual(other);
    expect(sharedWriteTarget("meeting-both", own, null)).toEqual(own);
    expect(sharedWriteTarget("change", own, other)).toEqual(own);
    // Only the fields it brought, and the file's for the other, also an empty one.
    expect(sharedWriteTarget("meeting-order", own, emptyArrangement)).toEqual(arrangement([["w1", 1], ["w2", 1]], []));
    expect(sharedWriteTarget("meeting-order", own, null)).toEqual(arrangement([["w1", 1], ["w2", 1]], []));
    expect(sharedWriteTarget("meeting-order", own, theirs)).toEqual(theirs);
    expect(sharedWriteTarget("meeting-folded", own, theirs)).toEqual(arrangement([["w2", 2], ["w1", 2]], ["w2"]));
    expect(sharedWriteTarget("meeting-folded", own, emptyArrangement)).toEqual(arrangement([], ["w2"]));
    expect(sharedIntentOf({ place: "p", pending: true })).toBe("change");
    expect(sharedIntentOf({ place: "p", pending: true, meeting: "order" })).toBe("meeting-order");
    expect(sharedIntentOf({ place: "p", pending: true, meeting: "folded" })).toBe("meeting-folded");
    expect(sharedIntentOf({ place: "p", pending: true, meeting: "both" })).toBe("meeting-both");
  });

  it("a change the person makes while the first meeting's write waits becomes that change", () => {
    expect(sharedLocalStep({ place: "p", pending: true, meeting: "order" }, emptyArrangement, own, false)).toEqual({ mark: { place: "p", pending: true }, write: true });
    expect(sharedLocalStep({ place: "p", pending: true, meeting: "order" }, emptyArrangement, own, true)).toEqual({ mark: { place: "p", pending: true }, write: true });
  });

  it("a change: never met stays local; met is marked and written; back to the file's is not written", () => {
    expect(sharedLocalStep(null, null, own, false)).toEqual({ mark: null, write: false });
    expect(sharedLocalStep({ place: "p", pending: false }, other, own, false)).toEqual({ mark: { place: "p", pending: true }, write: true });
    expect(sharedLocalStep({ place: "p", pending: false }, null, own, false)).toEqual({ mark: { place: "p", pending: true }, write: true });
    expect(sharedLocalStep({ place: "p", pending: true }, own, own, false)).toEqual({ mark: { place: "p", pending: false }, write: false });
    // A write out now may carry another state: the mark stays until it ends.
    expect(sharedLocalStep({ place: "p", pending: true }, own, own, true)).toEqual({ mark: { place: "p", pending: true }, write: true });
  });

  it("a write that went clears the mark unless the app's own moved on meanwhile", () => {
    expect(sharedWrittenStep({ place: "p", pending: true }, own, own)).toEqual({ mark: { place: "p", pending: false }, write: false });
    expect(sharedWrittenStep({ place: "p", pending: true }, other, own)).toEqual({ mark: { place: "p", pending: true }, write: true });
  });

  it("a place is the login, the host name in lower case, the port and the session; only the host name's letter case is set aside", () => {
    expect(sharedPlace("me@BOX.Test:22", "Default")).toBe("me@box.test:22 Default");
    expect(sharedPlace("local", "default")).toBe("local default");
    expect(samePlace("me@BOX.test:22 default", "me@box.test:22 default")).toBe(true);
    expect(samePlace(sharedPlace("me@Box.Test:22", "default"), sharedPlace("me@box.test:22", "default"))).toBe(true);
    // Another login (also in other letter case), port, session or host is another place.
    expect(samePlace("Me@box.test:22 default", "me@box.test:22 default")).toBe(false);
    expect(samePlace("me@box.test:2222 default", "me@box.test:22 default")).toBe(false);
    expect(samePlace("me@box.test:22 Default", "me@box.test:22 default")).toBe(false);
    expect(samePlace("me@box.test:22 work", "me@box.test:22 default")).toBe(false);
    expect(samePlace("me@other.test:22 default", "me@box.test:22 default")).toBe(false);
    expect(samePlace("me@box.test.:22 default", "me@box.test:22 default")).toBe(false);
    expect(samePlace("me@192.0.2.7:22 default", "me@box.test:22 default")).toBe(false);
  });

  it("a mark kept with the host name in other letter case is this place's: a change waiting there is written", () => {
    const kept = { place: "me@BOX.test:22 default", pending: true } as const;
    const place = sharedPlace("me@box.test:22", "default");
    expect(sharedReadStep(kept, place, other, own)).toEqual({ write: true, mark: { place, pending: true }, base: other });
    expect(sharedReadStep({ place: "me@BOX.test:22 default", pending: false }, place, other, own)).toEqual({
      adopt: other,
      write: false,
      mark: { place, pending: false },
      base: other,
    });
    // Another login is another place: the file's is taken, the change dropped.
    expect(sharedReadStep({ place: "Me@box.test:22 default", pending: true }, place, other, own)).toEqual({
      adopt: other,
      write: false,
      mark: { place, pending: false },
      base: other,
    });
  });

  it("marks read leniently", () => {
    expect(
      decodeSharedMarks({
        a: { place: "p", pending: true },
        b: { place: "q" },
        c: { pending: true },
        d: 3,
        e: { place: "" },
        f: { place: "m", pending: true, meeting: true },
        g: { place: "n", pending: false, meeting: "order" },
        h: { place: "o", pending: true, meeting: "order" },
        i: { place: "r", pending: true, meeting: "folded" },
        j: { place: "s", pending: true, meeting: "all" },
      }),
    ).toEqual({
      a: { place: "p", pending: true },
      b: { place: "q", pending: false },
      // A first meeting's mark kept before it named its fields: both.
      f: { place: "m", pending: true, meeting: "both" },
      g: { place: "n", pending: false },
      h: { place: "o", pending: true, meeting: "order" },
      i: { place: "r", pending: true, meeting: "folded" },
      j: { place: "s", pending: true },
    });
    expect(decodeSharedMarks("nope")).toEqual({});
  });
});
