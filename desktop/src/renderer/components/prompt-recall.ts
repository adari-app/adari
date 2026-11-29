// Up recalls your earlier prompts. In an empty box, with nothing queued to take
// back (Up's first job), no card answering from the box, no attachment and no
// send under way, Up puts the newest message you sent in this pane's Chat in
// the box, its text only, the caret at its end. While that text is untouched,
// Up goes to the one before and Down to the one after; Down past the newest
// empties the box again.
//
// A recalled prompt is in one of two states. Shown only: Up or Down put it
// there and nothing else happened. It is not the draft (composer-drafts.ts
// keeps it apart as `recalled`): never saved, and anything the app lands in
// the box (a take-back, Put back, a hand-off) replaces it and never joins it;
// a card taking the box, another pane or the box closing clears it. Taken: the
// person typed, edited, pasted or dictated in it, or added a chip (a picture,
// a file, a long paste), or sent it. From then it is their draft, saved as
// shown, and the arrows are the box's own again.
//
// The list is read when the recall starts, from the Chat's timeline as
// loaded (typed in Chat or in the terminal): newest first, the same text twice
// in a row once, at most 50. Nothing is stored.

import type { ChatTimeline } from "../../shared/chat/model";

/** The most messages one recall goes back through. */
export const recallCap = 50;

/** Your own messages in the timeline: newest first, text only (none of only pictures), the same text twice in a row once, at most 50. */
export function recallList(timeline: ChatTimeline): string[] {
  const list: string[] = [];
  for (let t = timeline.turns.length - 1; t >= 0 && list.length < recallCap; t -= 1) {
    const items = timeline.turns[t]!.items;
    for (let i = items.length - 1; i >= 0 && list.length < recallCap; i -= 1) {
      const item = items[i]!;
      if (item.type !== "user" || item.value.text.trim() === "") continue;
      if (list.at(-1) === item.value.text) continue;
      list.push(item.value.text);
    }
  }
  return list;
}

/** A plain Up or Down (no modifier, no input method composing), or null. */
export function recallArrow(event: {
  readonly key: string;
  readonly metaKey: boolean;
  readonly altKey: boolean;
  readonly ctrlKey: boolean;
  readonly shiftKey: boolean;
  readonly isComposing: boolean;
}): "up" | "down" | null {
  if (event.metaKey || event.altKey || event.ctrlKey || event.shiftKey || event.isComposing) return null;
  return event.key === "ArrowUp" ? "up" : event.key === "ArrowDown" ? "down" : null;
}

interface Recall {
  readonly list: readonly string[];
  /** The one the box shows (0: the newest). */
  readonly index: number;
}

/** Each pane's recall under way (by its draft key). */
export class PromptRecall {
  private readonly recalls = new Map<string, Recall>();

  /** Whether a walk is under way for the pane (its prompt shown, untouched: composer-drafts.ts `recalled`). */
  walking(key: string): boolean {
    return this.recalls.has(key);
  }

  /** Starts a recall at the newest of `list`; its text, or null with nothing to recall. */
  start(key: string, list: readonly string[]): string | null {
    if (list.length === 0) return null;
    this.recalls.set(key, { list, index: 0 });
    return list[0]!;
  }

  /** Up: the one before; at the oldest, the same one again. */
  older(key: string): string | null {
    const recall = this.recalls.get(key);
    if (recall === undefined) return null;
    const index = Math.min(recall.index + 1, recall.list.length - 1);
    this.recalls.set(key, { ...recall, index });
    return recall.list[index]!;
  }

  /** Down: the one after; past the newest, "" (the box empty again, the recall over). */
  newer(key: string): string | null {
    const recall = this.recalls.get(key);
    if (recall === undefined) return null;
    if (recall.index === 0) {
      this.recalls.delete(key);
      return "";
    }
    const index = recall.index - 1;
    this.recalls.set(key, { ...recall, index });
    return recall.list[index]!;
  }

  end(key: string): void {
    this.recalls.delete(key);
  }

  clear(): void {
    this.recalls.clear();
  }
}

export const promptRecall = new PromptRecall();
