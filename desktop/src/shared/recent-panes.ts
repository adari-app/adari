// Tracks the 12 most recently visited panes for CommandPalette empty-query ranking.
// Pure data in, pure data out.

import { parsePinKey, pinKey } from "./sidebar-prefs";

export const recentPanesStorageKey = "adari.recent.panes";
export const maxRecentPanes = 12;

export function recordRecentPane(
  recent: readonly string[],
  hostId: string,
  paneId: string,
  limit: number = maxRecentPanes,
): string[] {
  const key = pinKey(hostId, paneId);
  if (recent[0] === key && recent.length <= limit) return [...recent];
  const next = [key, ...recent.filter((item) => item !== key)];
  return next.slice(0, Math.max(1, limit));
}

export function decodeRecentPanes(raw: unknown, limit: number = maxRecentPanes): string[] {
  if (!Array.isArray(raw)) return [];
  const seen = new Set<string>();
  const out: string[] = [];
  for (const item of raw as unknown[]) {
    if (typeof item !== "string" || parsePinKey(item) === null || seen.has(item)) continue;
    seen.add(item);
    out.push(item);
    if (out.length >= limit) break;
  }
  return out;
}

export function loadRecentPanes(storage: Pick<Storage, "getItem"> | null): string[] {
  try {
    const raw = storage?.getItem(recentPanesStorageKey);
    if (raw === null || raw === undefined) return [];
    return decodeRecentPanes(JSON.parse(raw));
  } catch {
    return [];
  }
}

export function saveRecentPanes(storage: Pick<Storage, "setItem"> | null, recent: readonly string[]): void {
  try {
    storage?.setItem(recentPanesStorageKey, JSON.stringify(recent.slice(0, maxRecentPanes)));
  } catch {
    // Ignore storage quota or sandbox errors.
  }
}
