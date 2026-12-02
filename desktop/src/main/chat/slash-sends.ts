// The sends to each machine, as the menu above the box needs them: while a
// send to a machine is out (from its first request until its last is answered
// or fails), the menu asks nothing new on that machine's connections, so a
// send's reply never queues behind more of the menu's (slash-entries.ts
// SlashSlots). The send only tells it when it began and when it ended: nothing
// here waits, and nothing here can throw into the send or hold it. Also how
// long a relay read the menu gave up on stays counted for its reply.

/** A send not told to have ended counts as out at most this long (two minutes), so the menu never stops for good. */
export const slashSendHoldMs = 120_000;

/** A relay request the menu gave up on stays counted, and out, at most this long for its reply (a minute). */
export const slashReplyHoldMs = 60_000;

export class SlashSendGate {
  private readonly out = new Map<string, number>();
  private readonly waiting = new Map<string, (() => void)[]>();

  constructor(private readonly holdMs: number = slashSendHoldMs) {}

  /** A send to `host` began: the returned function says it ended (again: nothing). */
  began(host: string): () => void {
    this.out.set(host, (this.out.get(host) ?? 0) + 1);
    let over = false;
    const end = (): void => {
      if (over) return;
      over = true;
      clearTimeout(timer);
      const left = (this.out.get(host) ?? 1) - 1;
      if (left > 0) {
        this.out.set(host, left);
        return;
      }
      this.out.delete(host);
      const waiting = this.waiting.get(host) ?? [];
      this.waiting.delete(host);
      // The menu goes on after the send's own turn, never inside it.
      if (waiting.length > 0) {
        queueMicrotask(() => {
          for (const resume of waiting) {
            try {
              resume();
            } catch {
              // The menu's trouble is its own.
            }
          }
        });
      }
    };
    const timer = setTimeout(end, this.holdMs);
    (timer as { unref?: () => void }).unref?.();
    return end;
  }

  /** Whether a send to `host` is out now. */
  busy(host: string): boolean {
    return (this.out.get(host) ?? 0) > 0;
  }

  /** Resolves once no send to `host` is out (at once when none is). */
  idle(host: string): Promise<void> {
    if (!this.busy(host)) return Promise.resolve();
    return new Promise<void>((resolve) => {
      const list = this.waiting.get(host) ?? [];
      list.push(resolve);
      this.waiting.set(host, list);
    });
  }
}

/** The app's one gate: the Send (ipc.ts) tells it, the menu's reads (slash-entries.ts) heed it. */
export const slashSends = new SlashSendGate();

/**
 * Tells the menu a send to `host` began; the returned function says it ended. Never throws, and the function it
 * returns never throws: the menu can never hold or fail a send.
 */
export function menuSendBegan(host: string, gate: Pick<SlashSendGate, "began"> = slashSends): () => void {
  let ended: () => void;
  try {
    ended = gate.began(host);
  } catch {
    return () => undefined;
  }
  return () => {
    try {
      ended();
    } catch {
      // The menu's trouble is its own.
    }
  };
}
