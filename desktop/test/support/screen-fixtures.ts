// The recorded screens the card for a question no reader knows is tested on, read from their place in the repo.

import { mobileTests, readRepoFile } from "./swift-fixtures";

export const repo = readRepoFile;
/** The reader's own screens (Antigravity CLI's, and the two `claude-built-*`, built by hand and never seen live). */
export const own = (name: string): string => repo(`Tests/HerdrKitTests/Fixtures/ScreenQuestion/${name}.txt`);
/** The app tests' screens (Claude Code's, Codex's, Grok's). */
export const app = (name: string): string => repo(`${mobileTests}/Fixtures/${name}.txt`);

/** Idle, working and finished screens of each agent: no key button on any of them. */
export const quietScreens: readonly (readonly [string, string, string])[] = [
  ...[
    "ask-question-after-submit-1.6.2", "idle-accept-edits", "idle-after-esc", "idle-after-reply", "idle-ask-mode", "idle-cleared", "idle-plan",
    "idle-start", "idle-two-lines", "idle-typed", "working", "slash-menu-1.5.18", "compact-done-1.5.18", "compact-typed-1.5.18", "compact-typed-1.5.20",
    "compact-typed-blank-row-2026-11-30", "compact-working-1.5.18", "context-view-1.5.20", "context-view-during-turn-201-1.5.20", "model-picker-1.5.14",
    "model-set-result-1.5.20", "model-typed-1.5.20", "model-unknown-1.5.14",
  ].map((name) => [`agy ${name}`, "agy", own(`agy-${name}`)] as const),
  ...[
    "Live/claude-2.1.303-after-no", "Live/claude-2.1.303-cleared.ansi", "Live/claude-2.1.303-idle-field", "Live/claude-2.1.303-named-after-no",
    "Live/claude-2.1.303-named-idle-field", "Live/claude-2.1.303-narrow39-after-no", "Live/claude-2.1.303-narrow54-after-no",
    "Live/claude-2.1.303-narrow54-cleared", "Live/claude-2.1.303-narrow54-cleared-after-no", "Live/claude-2.1.303-narrow54-idle-field",
    "Live/claude-2.1.303-typed", "Live/claude-2.1.303-working", "Live/claude-2.1.303-working-early", "ClaudeAsk/claude-2.1.325-ask-after",
  ].map((name) => [name, "claude", app(name)] as const),
  ...[
    "Live/codex-0.163.0-after-no", "Live/codex-0.163.0-idle-field", "Live/codex-0.163.0-typed", "Live/codex-0.163.0-working",
    "Live/codex-0.163.0-narrow51-after-3", "Codex/codex-0.166.0-form-after", "CodexQuestion/codex-0.171.0-question-built-after",
    "CodexQuestion/codex-0.171.0-question-built-plan-after-fresh", "CodexQuestion/codex-0.171.0-question-built-plan-after-implement",
    "CodexQuestion/codex-0.171.0-question-built-plan-after-stay",
  ].map((name) => [name, "codex", app(name)] as const),
  ...["Live/grok-1.0.60-idle-field", "Live/grok-1.0.60-typed", "Grok/grok-1.0.70-after", "Grok/grok-1.0.70-no-prompt", "Grok/grok-1.0.70-live-after-4", "Grok/grok-1.0.70-live-cancelled"].map(
    (name) => [name, "grok", app(name)] as const,
  ),
];

const entities: Readonly<Record<string, string>> = { "&amp;": "&", "&lt;": "<", "&gt;": ">", "&quot;": '"', "&#x27;": "'" };

/** The rows a rendered card (or its confirm) shows, from its markup: one list per screen in it. */
export function shownScreens(html: string): string[][] {
  return [...html.matchAll(/<div class="nc-lines sc-rows"[^>]*><pre>(.*?)<\/pre>/gsu)].map((screen) =>
    [...screen[1]!.matchAll(/<span class="sc-row(?: on)?">(.*?)\n<\/span>/gsu)].map((row) => row[1]!.replace(/&(?:amp|lt|gt|quot|#x27);/gu, (entity) => entities[entity]!)),
  );
}
