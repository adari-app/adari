// Single shared 1-second tick store for leaf-level working-duration counters.
// Runs ONE interval only while at least one leaf component is subscribed, so
// Sidebar and ChatView never re-render every second.

import { useSyncExternalStore } from "react";

class LiveSecondClock {
  private now = Date.now();
  private readonly listeners = new Set<() => void>();
  private timer: ReturnType<typeof setInterval> | null = null;

  getSnapshot = (): number => this.now;

  subscribe = (listener: () => void): (() => void) => {
    this.listeners.add(listener);
    if (this.timer === null) {
      this.now = Date.now();
      this.timer = setInterval(() => {
        this.now = Date.now();
        for (const fn of this.listeners) fn();
      }, 1_000);
    }
    return () => {
      this.listeners.delete(listener);
      if (this.listeners.size === 0 && this.timer !== null) {
        clearInterval(this.timer);
        this.timer = null;
      }
    };
  };
}

export const liveSecondClock = new LiveSecondClock();

const noopSubscribe = (): (() => void) => () => undefined;

/** Subscribes a leaf component to the shared 1-second clock while `active` is true. */
export function useLiveSecond(active: boolean): number {
  return useSyncExternalStore(
    active ? liveSecondClock.subscribe : noopSubscribe,
    liveSecondClock.getSnapshot,
    liveSecondClock.getSnapshot,
  );
}
