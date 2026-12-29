// The questions Codex asks while it keeps working (shared/prompt/codex-async.ts) as one small line at the end of Chat,
// as the iPhone app draws it (App/CompanionCodexAsyncLine.swift): "Codex has 2 questions", the seconds left when Codex
// shows them, and Answer in Terminal. Off the reads of Chat's live row; it asks for no read of its own.

import { useState, useSyncExternalStore } from "react";

import { stopBindingOf } from "../../shared/agent-stop";
import type { HerdrDesktopBridge, HostView } from "../../shared/ipc-contract";
import { codexAsyncLine, codexAsyncTime } from "../../shared/prompt/codex-async";
import { chatUpdates } from "./chat-state";
import { liveRows } from "./live-rows";

/**
 * Opens the questions in Codex, then the Terminal whatever came of it, unless the pane's Chat left the screen by then
 * (`stillShown`; the open questions may already have put a card in the line's place).
 */
export async function openCodexAsync(
  bridge: Pick<HerdrDesktopBridge, "openCodexQuestions">,
  host: HostView,
  paneId: string,
  stillShown: () => boolean,
  onShowTerminal: () => void,
): Promise<void> {
  try {
    await bridge.openCodexQuestions?.({ hostId: host.id, paneId, binding: stopBindingOf(host, paneId, "Codex") });
  } catch {
    // The questions are still there to open in the Terminal.
  }
  if (stillShown()) onShowTerminal();
}

export function CodexAsyncLine({ host, paneId, onShowTerminal }: { readonly host: HostView; readonly paneId: string; readonly onShowTerminal: () => void }) {
  useSyncExternalStore(liveRows.subscribe, liveRows.version, liveRows.version);
  const [opening, setOpening] = useState(false);
  const questions = host.state === "connected" ? liveRows.asks(host.id, paneId) : null;
  if (questions === null) return null;
  const time = codexAsyncTime(questions);
  const answer = (): void => {
    if (opening) return;
    setOpening(true);
    void openCodexAsync(window.herdrDesktop, host, paneId, () => chatUpdates.followed(host.id, paneId), onShowTerminal).then(() => setOpening(false));
  };
  return (
    <div className="cx-async" data-codex-async={questions.count}>
      <span className="cx-line">{codexAsyncLine(questions)}</span>
      {time === null ? null : <span className="cx-time">{time}</span>}
      <button type="button" className="btn sm" disabled={opening} onClick={answer}>
        Answer in Terminal
      </button>
    </div>
  );
}
