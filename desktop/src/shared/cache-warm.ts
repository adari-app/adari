import type { ChatTimeline } from "./chat/model";

export function lastMessageMs(timeline?: ChatTimeline | null): number | null {
  if (!timeline) return null;
  for (let i = timeline.turns.length - 1; i >= 0; i--) {
    const item = timeline.turns[i]!.items.findLast((row) =>
      (row.type === "agentText" || row.type === "user" || row.type === "progress") && row.value.time !== null);
    if (item?.value.time != null) return item.value.time * 1000;
  }
  return null;
}

export function cacheWarm(kind: string | null, lastMs: number | null, now = Date.now(), ttlMs = 300_000):
  { warm: false } | { warm: true; remainingMs: number; label: string } {
  if (kind !== "claude" || lastMs === null) return { warm: false };
  const remainingMs = lastMs + ttlMs - now;
  if (!(remainingMs > 0 && remainingMs <= ttlMs)) return { warm: false };
  const seconds = Math.ceil(remainingMs / 1000);
  return { warm: true, remainingMs, label: `Cache ${Math.floor(seconds / 60)}:${String(seconds % 60).padStart(2, "0")}` };
}
