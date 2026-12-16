import { watch, type FSWatcher } from "node:fs";
import { realpath } from "node:fs/promises";
import { fingerprintCommand } from "../../shared/changes/git";
import type { ReadOnlyCommandRunner } from "../../shared/changes/reader";
import type { HerdrHostBackend } from "../herdr/backend";
import { posixCommand, shellQuote } from "../herdr/commands";

export const changesPushDebounceMs = 250;
export const fingerprintIntervalMs = 5000;

export interface WatchChangesOptions {
  /** Fire one debounced catch-up notification when the first valid fingerprint baseline is installed. */
  readonly catchUpOnBaseline?: boolean;
}

export function watchChanges(
  folder: string,
  local: boolean,
  runner: ReadOnlyCommandRunner,
  relay: HerdrHostBackend["watchGit"],
  notify: () => void,
  debounceMs = changesPushDebounceMs,
  options?: WatchChangesOptions,
) {
  const life = new AbortController();
  let handle: { close(): void } | null = null;
  let pending: ReturnType<typeof setTimeout> | undefined;
  let next: ReturnType<typeof setTimeout> | undefined;
  let previous: string | undefined;
  let caughtUp = false;
  const changed = () => {
    if (life.signal.aborted) return;
    clearTimeout(pending);
    pending = setTimeout(notify, debounceMs);
  };
  const read = (command: string, limit: number) =>
    runner.runReadOnlyCommand(command, limit, AbortSignal.any([life.signal, AbortSignal.timeout(4000)]));

  async function attach() {
    if (local) {
      // Watch the directory, since git replaces files atomically, including
      // in linked worktrees where .git itself is a pointer.
      const dir = (await read(posixCommand(`git --no-optional-locks -C ${shellQuote(folder)} rev-parse --absolute-git-dir`), 4096)).trimEnd();
      if (!dir.startsWith("/") || !/\/\.git(?:\/worktrees\/[^/]+)?$/.test(dir) || await realpath(dir) !== dir || life.signal.aborted) return;
      const watcher: FSWatcher = watch(dir, { persistent: false }, (_, file) => {
        if (file === null || file === "index" || file === "HEAD" || file === "packed-refs") changed();
      });
      watcher.on("error", () => watcher.close());
      handle = watcher;
    } else if (relay) {
      const opened = await relay(folder, { changed, ended: () => { handle = null; } });
      if (life.signal.aborted) opened?.close();
      else handle = opened;
    }
  }

  // An unstaged edit need not touch git metadata. This also covers hosts
  // without relay watches. Never overlap probes or refresh on transient errors.
  async function check() {
    try {
      const value = (await read(fingerprintCommand(folder), 128)).trim();
      if (/^\d+\s+[1-9]\d*$/.test(value)) {
        if (previous !== undefined && previous !== value) {
          changed();
        } else if (previous === undefined && options?.catchUpOnBaseline === true && !caughtUp) {
          caughtUp = true;
          changed();
        }
        previous = value;
      }
    } catch {
      // Retry on the next interval while this repo is visible.
    }
    if (!life.signal.aborted) next = setTimeout(check, fingerprintIntervalMs);
  }
  void attach().catch(() => undefined);
  void check();
  return {
    close() {
      if (life.signal.aborted) return;
      life.abort();
      clearTimeout(next);
      clearTimeout(pending);
      try {
        handle?.close();
      } catch {
        // The remote connection may already have closed.
      }
      handle = null;
    },
  };
}
