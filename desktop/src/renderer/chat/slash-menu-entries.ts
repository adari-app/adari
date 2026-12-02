// The rows main adds to an agent's built-in ones in the menu above the box
// (the person's and the project's commands and skills, Claude Code's
// switched-on plugins', or Grok's commands),
// per machine, pane, scope (SlashScope) and character, as main last answered. Asked each time the
// menu opens: main answers the rows it keeps at once, whatever their age, and
// reads again in the background when they are older than five minutes (a
// reconnect starts from nothing), one read at a time. While newer rows or
// Claude Code's plugins are still read, main says more is coming: asked
// again, it answers them once that read ends, and they take the place of the
// rows shown (the open menu keeps its text and its marked row while listed).
// Memory only, renderer-wide.

import type { SlashEntry } from "../../shared/slash-menu";

/** Main's answer: the rows, or the rows so far with more to come (asked again with `more`). */
type SlashAnswer = readonly SlashEntry[] | { readonly entries: readonly SlashEntry[]; readonly more: true } | null;

interface SlashBridge {
  slashEntries?(hostId: string, paneId: string, character: string, word?: boolean, more?: boolean): Promise<SlashAnswer>;
}

/**
 * What a pane's rows belong to: the connection, the pane, the agent's kind, its session (or run) and the pane's
 * folder. Rows read under one scope are never shown under another.
 */
export interface SlashScope {
  readonly connection: number;
  readonly kind: string | null;
  readonly session: string | null;
  readonly arrival: number;
  readonly folder: string | null;
}

export function scopeKey(scope: SlashScope): string {
  return JSON.stringify([scope.connection, scope.kind, scope.session, scope.arrival, scope.folder]);
}

const paneOf = (hostId: string, paneId: string): string => JSON.stringify([hostId, paneId]);
/** A word in a message (`word`: skills only) is its own list, apart from the start of the box's. */
const entryKey = (hostId: string, paneId: string, scope: string, character: string, word: boolean): string =>
  JSON.stringify([hostId, paneId, scope, word ? `${character} word` : character]);

export class SlashMenuEntries {
  private readonly answers = new Map<string, readonly SlashEntry[]>();
  private readonly asking = new Set<string>();
  /** Each pane's scope now: a reply asked under another is dropped. */
  private readonly scopes = new Map<string, string>();
  private readonly listeners = new Set<() => void>();
  private revision = 0;

  subscribe = (listener: () => void): (() => void) => {
    this.listeners.add(listener);
    return () => this.listeners.delete(listener);
  };

  version = (): number => this.revision;

  private changed(): void {
    this.revision += 1;
    for (const listener of Array.from(this.listeners)) listener();
  }

  /** The pane's scope now. Another than before empties the pane's rows (none of the old scope stays). */
  scope(hostId: string, paneId: string, scope: string): void {
    const pane = paneOf(hostId, paneId);
    if (this.scopes.get(pane) === scope) return;
    this.scopes.set(pane, scope);
    const prefix = pane.slice(0, -1) + ",";
    let dropped = false;
    for (const key of Array.from(this.answers.keys())) {
      if (key.startsWith(prefix) && !key.startsWith(`${prefix}${JSON.stringify(scope)},`)) {
        this.answers.delete(key);
        dropped = true;
      }
    }
    // A bounded memory of scopes too.
    while (this.scopes.size > 256) this.scopes.delete(this.scopes.keys().next().value!);
    if (dropped) this.changed();
  }

  /**
   * Asks main for the pane's rows for `character` under `scope` (one question at a time per pane, scope and
   * character). The reply counts only while `scope` is still the pane's; a reply of nothing leaves the built-in
   * rows alone (no older rows kept). A reply that says more is coming shows its rows and asks once more (still
   * asking meanwhile); that second reply's rows replace them, null leaving them as they are.
   */
  ask(bridge: SlashBridge | undefined, hostId: string, paneId: string, scope: string, character: string, word = false): void {
    this.scope(hostId, paneId, scope);
    const key = entryKey(hostId, paneId, scope, character, word);
    const slashEntries = bridge?.slashEntries;
    if (slashEntries === undefined || this.asking.has(key)) return;
    this.asking.add(key);
    const current = (): boolean => this.scopes.get(paneOf(hostId, paneId)) === scope;
    const done = (): void => {
      this.asking.delete(key);
    };
    void (word ? slashEntries.call(bridge, hostId, paneId, character, true) : slashEntries.call(bridge, hostId, paneId, character)).then((answer) => {
      if (answer === null || Array.isArray(answer) || !("more" in answer)) {
        done();
        if (!current()) return;
        if (answer === null) {
          if (this.answers.delete(key)) this.changed();
          return;
        }
        this.keep(key, answer as readonly SlashEntry[]);
        return;
      }
      if (current()) this.keep(key, answer.entries);
      void slashEntries.call(bridge, hostId, paneId, character, word, true).then((rest) => {
        done();
        if (current() && rest !== null && Array.isArray(rest)) this.keep(key, rest as readonly SlashEntry[]);
        else if (current()) this.changed();
      }, () => {
        done();
        if (current()) this.changed();
      });
    }, done);
  }

  private keep(key: string, entries: readonly SlashEntry[]): void {
    this.answers.set(key, entries);
    // A bounded memory: the oldest go first.
    while (this.answers.size > 64) this.answers.delete(this.answers.keys().next().value!);
    this.changed();
  }

  /** What main last answered for the pane, scope and character (none yet, or another scope: empty). */
  extra(hostId: string, paneId: string, scope: string, character: string, word = false): readonly SlashEntry[] {
    if (this.scopes.get(paneOf(hostId, paneId)) !== scope) return [];
    return this.answers.get(entryKey(hostId, paneId, scope, character, word)) ?? [];
  }

  /** Whether main is still being asked for these rows (a menu with none yet waits for them rather than closing). */
  waiting(hostId: string, paneId: string, scope: string, character: string, word = false): boolean {
    return this.asking.has(entryKey(hostId, paneId, scope, character, word));
  }

  clear(): void {
    this.answers.clear();
    this.asking.clear();
    this.scopes.clear();
    this.changed();
  }
}

export const slashMenuEntries = new SlashMenuEntries();
