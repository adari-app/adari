// What a held pick's read of its pane shows (send.ts SendSite.pickScreen), for the fake panes of the pick tests:
// the agent's empty input box while Herdr says it is at its prompt, its working screen while it works, and its
// question while it asks. Invented screens, from the repo's prompt fixtures.

import { CQ, F, S } from "./prompt-fixtures";

type Status = "idle" | "done" | "working" | "blocked";

/** Claude Code's box with its spinner over it (a turn running). */
const claudeWorking = F.claudeInput.replace("  ⎿  Interrupted · What should Claude do instead?", "✻ Thinking… (4s · esc to interrupt)");

/** The pane's screen for `kind` while Herdr says `status` (a pending menu: `asking`). */
export function pickScreenOf(kind: string, status: Status, asking = false): string {
  const codex = kind.toLowerCase() === "codex";
  if (asking || status === "blocked") return codex ? CQ.q1of2 : S.drawn;
  if (status === "working") return codex ? F.working : claudeWorking;
  return codex ? F.codexInput : F.claudeInput;
}
