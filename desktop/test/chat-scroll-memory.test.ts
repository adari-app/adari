import { describe, expect, it } from "vitest";

import {
  autoLoadEarlierThreshold,
  ChatScrollMemory,
  defaultScrollMemoryCap,
  shouldAutoLoadEarlier,
} from "../src/renderer/chat/scroll-memory";

describe("ChatScrollMemory (40-pane LRU)", () => {
  it("defaults to a 40-pane cap and evicts least-recently-used panes", () => {
    expect(defaultScrollMemoryCap).toBe(40);
    const memory = new ChatScrollMemory(3);
    memory.set("p1", { atBottom: true, scrollTop: 100 });
    memory.set("p2", { atBottom: false, scrollTop: 42, anchorRowId: "m2", offsetInRow: 5 });
    memory.set("p3", { atBottom: true, scrollTop: 200 });

    // Touch p1 so p2 becomes the oldest.
    expect(memory.get("p1")).toEqual({ atBottom: true, scrollTop: 100 });

    memory.set("p4", { atBottom: false, scrollTop: 12 });
    expect(memory.size).toBe(3);
    expect(memory.get("p2")).toBeNull();
    expect(memory.get("p1")).toEqual({ atBottom: true, scrollTop: 100 });
    expect(memory.get("p3")).toEqual({ atBottom: true, scrollTop: 200 });
    expect(memory.get("p4")).toEqual({ atBottom: false, scrollTop: 12 });
  });

  it("supports deleting and clearing entries", () => {
    const memory = new ChatScrollMemory(5);
    memory.set("p1", { atBottom: false, scrollTop: 80 });
    memory.delete("p1");
    expect(memory.get("p1")).toBeNull();
    memory.set("p2", { atBottom: true, scrollTop: 0 });
    memory.clear();
    expect(memory.size).toBe(0);
  });
});

describe("shouldAutoLoadEarlier", () => {
  const base = {
    following: false,
    scrollTop: 120,
    clientHeight: 500,
    scrollHeight: 2_400,
    earlier: "available" as const,
    confirmed: true,
    inFlight: false,
  };

  it("triggers when scrolled within threshold of top and earlier history is available", () => {
    expect(autoLoadEarlierThreshold(500)).toBe(625);
    expect(autoLoadEarlierThreshold(300)).toBe(600);
    expect(shouldAutoLoadEarlier(base)).toBe(true);
    expect(shouldAutoLoadEarlier({ ...base, scrollTop: 625 })).toBe(true);
    expect(shouldAutoLoadEarlier({ ...base, scrollTop: 626 })).toBe(false);
  });

  it("does not trigger when following, unconfirmed, in flight, not available, or non-scrollable", () => {
    expect(shouldAutoLoadEarlier({ ...base, following: true })).toBe(false);
    expect(shouldAutoLoadEarlier({ ...base, confirmed: false })).toBe(false);
    expect(shouldAutoLoadEarlier({ ...base, inFlight: true })).toBe(false);
    expect(shouldAutoLoadEarlier({ ...base, earlier: "loading" })).toBe(false);
    expect(shouldAutoLoadEarlier({ ...base, earlier: "none" })).toBe(false);
    expect(shouldAutoLoadEarlier({ ...base, scrollHeight: 500 })).toBe(false);
  });
});
