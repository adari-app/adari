// The Swift app's Send rule (App/CompanionComposerModel.swift:
// CompanionMessageFraming, CompanionMessageRefusal, CompanionMessageRoute,
// CompanionMessageSender.deliver; CompanionInboxStore.sendMessage), the Send
// mode only (the desktop has no Insert):
//
// - a Claude, Codex or Antigravity CLI ordinary message gets Herdr's
//   `agent.prompt` (never a paste: Claude Code takes a paste as a possible
//   image paste; Antigravity CLI runs its screen read first);
// - any other agent (and an Antigravity CLI slash command line from the box)
//   gets one `pane.send_input` or bracketed paste (`ESC[200~ … ESC[201~`) and
//   exactly one Return;
// - a shell takes one line, typed plain, and its Return (a line break would run
//   each line as a command: refused with the pane-life note);
// - control characters are refused, nothing is sent, the text is kept.
//
// A command line for Claude Code or Codex (one line starting with `/` and a
// command name: src/shared/slash-command.ts) is typed (`pane.send_text`, no
// paste markers) and then its Return (`agent.send_keys`), as if the user typed
// it, never refused into a dialog; ordinary messages are unchanged.
//
// Every Send is bound to the pane as the user saw it
// (src/shared/send-binding.ts) and goes only while a fresh snapshot still shows
// it (sendBound, the Swift app's CompanionAgentGuard and liveSendRefusal).

import {
  AuthenticationFailedError,
  ConnectFailedError,
  ConnectTimedOutError,
  HerdrNotInstalledError,
  RemoteSocketFailedError,
  RequestTimedOutError,
  RequestTooLargeError,
} from "./errors";
import { agentKind, runsAgent, agentSession, isCompactCommand, notAtPromptText, paneChangedTexts, runChangedText, screenNotReadyText, type SendBinding } from "../../shared/send-binding";
import { agyTrace, matchPrompt, readRows, showsInputPrompt, trimWhitespace, withoutEscapes } from "../../shared/prompt/matcher";
import { APIError, type AgentInfo, type TopologyPaneInfo } from "./wire";
import { isSlashCommand } from "../../shared/slash-command";
import { codexClearedFolderRows, codexClearedLogoRows, codexClearedScreen, codexClearedStatusRows, codexCommandAnswer } from "../../shared/codex-command";
import { codexPlaceholders } from "../../shared/approval-modes";
import type { CommandAnswerWord } from "../../shared/speed-record";
import { catalogAgentNames } from "../../shared/model-catalog";
import {
  afterPrompt,
  beforeSend,
  boundBoxSite,
  boxBefore,
  BoxKeysCalledOff,
  composerWrites,
  recordProofGapMs,
  sameBoxRun,
  sameLeftoverRun,
  steadyNow,
  type BoxBefore,
  type BoxRun,
  type ClaudeBoxSite,
  type LeftoverRun,
  type PulledRow,
  type TakeBackTurn,
} from "./claude-box";
import {
  agyBoxDraft,
  agyClearedScreen,
  agyInputClear,
  agyPreSendReadMs,
  agySendReadMs,
  agyViewHintRow,
  agyViewOpenText,
  newAgyCommandResult,
  readAgyView,
  type AgyCommandAnswer,
} from "../../shared/agy-input";
import { agySurvey } from "../../shared/prompt/matcher";
import { agyAskingPane, answerTexts, showsAgyQuestion } from "../../shared/prompt/view";
import { claudeBoxTexts, imagePaths, sendProofBoundMs } from "../../shared/claude-screen";
import { shellCommand } from "../../shared/chat/pending";
import { startScreenKinds, startScreenNotSent, startScreenWhy } from "../../shared/prompt/start-screen";
import type { StartScreenGuard } from "../start-screens";
import {
  cursorEffortLabel,
  cursorPickRow,
  cursorPickShown,
  readCursorScreen,
  type CursorFooter,
  type CursorPick,
  type CursorScreen,
} from "../../shared/agent-settings";
import type { CursorPickResult, GrokPickResult, SendCheck, SendReceipt } from "../../shared/ipc-contract";
import { recordShows, type QueueRecord } from "../../shared/claude-queue-record";
import {
  grokFilesAgree,
  grokFilesTuple,
  grokScreenTuple,
  grokTarget,
  grokTypedRead,
  readGrokScreen,
  sameGrokTuple,
  type GrokFiles,
  type GrokPick,
  type GrokScreen,
  type GrokTuple,
} from "../../shared/agent-settings";

export { agentKind } from "../../shared/send-binding";

export const pasteStart = "\u001b[200~";
export const pasteEnd = "\u001b[201~";
export const returnKey = "Enter";

/** How a message reaches its pane. */
export type MessageRoute = "prompt" | "paste";

export const promptKinds: ReadonlySet<string> = new Set(["claude", "codex", "agy"]);

/** Why a message was not sent; its text stays in the composer. */
export type MessageRefusal = "empty" | "controlCharacters" | "noBracketedPaste" | "terminalNotAttached";

const refusalTexts: Record<MessageRefusal, string> = {
  empty: "Nothing to send.",
  controlCharacters: "Not sent: the text has control characters that cannot be pasted safely.",
  noBracketedPaste: "Not sent: this program has bracketed paste off, so each line would run on its own. The text is kept.",
  terminalNotAttached: "Not sent: the terminal is not attached, so the lines cannot go as one paste. The text is kept.",
};

/** CompanionMessageRefusal.text(route): a prompt is not pasted, so its note never says so. */
export function refusalText(refusal: MessageRefusal, route: MessageRoute): string {
  if (refusal === "controlCharacters" && route !== "paste") {
    return "Not sent: the text has control characters that cannot be sent safely.";
  }
  return refusalTexts[refusal];
}

/** CompanionPaneLifeBox.oneLineNote: a shell's box runs one line. */
export const oneLineNote = "Not run: a shell command is one line. The text is kept.";

/** Lines or tabs: the text goes only as one bracketed paste. */
export function needsPaste(text: string): boolean {
  return /[\n\r\t]/.test(text);
}

/**
 * CompanionMessageFraming.payload: the one write for `text`. A bracketed paste
 * when the program turned it on (true), the plain text otherwise; line breaks
 * and tabs need the paste, any other control character is refused.
 * `bracketedPaste` null: not known (no attached terminal), one plain line only.
 */
export function payload(
  text: string,
  bracketedPaste: boolean | null,
): { readonly ok: true; readonly text: string } | { readonly ok: false; readonly refusal: MessageRefusal } {
  if (text === "") return { ok: false, refusal: "empty" };
  for (const character of text) {
    const value = character.codePointAt(0)!;
    if (value === 0x7f || (value >= 0x80 && value <= 0x9f)) return { ok: false, refusal: "controlCharacters" };
    if (value >= 0x20) continue;
    if (value !== 0x0a && value !== 0x0d && value !== 0x09) return { ok: false, refusal: "controlCharacters" };
    if (bracketedPaste === true) continue;
    return { ok: false, refusal: bracketedPaste === false ? "noBracketedPaste" : "terminalNotAttached" };
  }
  return { ok: true, text: bracketedPaste === true ? pasteStart + text + pasteEnd : text };
}

/** CompanionMessageRoute.route for Send. */
export function messageRoute(isAgent: boolean, kind: string | null): MessageRoute {
  return isAgent && kind !== null && promptKinds.has(kind.toLowerCase()) ? "prompt" : "paste";
}

/** What one Send does. */
export type SendPlan =
  | { readonly kind: "prompt"; readonly text: string }
  | { readonly kind: "input"; readonly text: string; readonly keys: readonly string[] }
  /** A Claude or Codex command line (or a typed command main made): typed as characters, then its Return. */
  | { readonly kind: "typed"; readonly text: string; readonly keys: readonly string[] }
  | { readonly kind: "refused"; readonly reason: string };

/**
 * The Send for `text` to a pane. An agent's TUI (every agent Herdr knows turns
 * bracketed paste on) takes its text as one paste; a shell, one plain line. The
 * desktop has no paste-mode evidence from an attached terminal, so this is the
 * conservative reading of the Swift rule.
 */
export function planSend(text: string, target: { readonly isAgent: boolean; readonly kind: string | null }, typedCommand = false): SendPlan {
  if (text.trim() === "") return { kind: "refused", reason: refusalTexts.empty };
  if (!target.isAgent && needsPaste(text)) return { kind: "refused", reason: oneLineNote };
  // Antigravity CLI slash command lines from the box take the paste + Return route,
  // so choose that route before picking refusal wording or framing.
  const agyBoxCommand = !typedCommand && target.isAgent && target.kind?.toLowerCase() === "agy" && isSlashCommand(text);
  const route: MessageRoute = agyBoxCommand ? "paste" : messageRoute(target.isAgent, target.kind);
  // An agent.prompt is never a paste, so its lines need no paste mode (CompanionMessageFraming.pasteMode).
  const framed = payload(text, route === "prompt" || target.isAgent ? true : null);
  if (!framed.ok) return { kind: "refused", reason: refusalText(framed.refusal, route) };
  // A model pick or Compact main made for Grok, Cursor or Antigravity CLI is typed as characters, never pasted
  // (and a "/" line typed for Grok, when main's typed command for it holds).
  if (typedCommand && target.isAgent && isSlashCommand(text) && !needsPaste(text)) return { kind: "typed", text: text.trim(), keys: [returnKey] };
  if (route === "prompt" && isSlashCommand(text)) return { kind: "typed", text: text.trim(), keys: [returnKey] };
  if (route === "prompt") return { kind: "prompt", text };
  return { kind: "input", text: framed.text, keys: [returnKey] };
}

/** CompanionMessageRoute.refusal: Herdr refused the prompt before any input was sent; the text stays. */
export function promptRefusal(error: APIError): string {
  switch (error.code) {
    case "agent_blocked":
    case "agent_input_pending":
      return "Not sent: Herdr says the agent is waiting for an answer in its terminal. The text is kept.";
    case "agent_not_ready":
      return "Not sent: the agent is not ready for a message yet. The text is kept.";
    case "agent_unverified":
      return (
        "Not sent: herdr-core cannot confirm the agent is still running in that terminal (it reports no status). " +
        "Type in its terminal instead. The text is kept."
      );
    case "agent_word":
    case "agent_dialog":
    case "agent_unbound":
      return `${error.serverMessage} The text is kept.`;
    case "invalid_request":
      if (error.serverMessage.toLowerCase().includes("unknown variant")) {
        return "Not sent: the Herdr on this Mac cannot take agent messages (agent.prompt). Update Herdr on the Mac. The text is kept.";
      }
      return `Not sent: Herdr refused the message (${error.code}). The text is kept.`;
    default:
      return `Not sent: Herdr refused the message (${error.code}). The text is kept.`;
  }
}

/**
 * A write that got no answer is not claimed as sent. A message sent while
 * Claude works can fail to arrive, and "Sent, but the Mac did not confirm it"
 * would hide that: the note says plainly it did not go, and the box keeps the
 * text so one press sends it again.
 */
export const notTakenText = (name: string): string => `Not sent: ${name} did not take the message. It is still in the box.`;
/** The agent's name for that note. */
const takerNames: Record<string, string> = { claude: "Claude Code", codex: "Codex", grok: "Grok", cursor: "Cursor", agy: "Antigravity CLI" };
export function takerName(kind: string | null | undefined): string {
  return kind == null ? "the agent" : (takerNames[kind.toLowerCase()] ?? "the agent");
}
/**
 * CompanionMessageSender.unconfirmedText: a write whose reply was lost after it went out may have
 * landed; only an agent.prompt that ran out of time before it was written is known not taken.
 */
export const unconfirmedText = "Sent, but the Mac did not confirm it. Check the agent before sending again.";

/** What a backend needs to carry out a plan. */
export interface MessageWriter {
  prompt(paneID: string, text: string): Promise<void>;
  sendInput(paneID: string, text: string, keys: readonly string[]): Promise<void>;
}

/**
 * Carries out the plan: resolves when sent; throws an Error whose message is
 * the note to show (the composer keeps the text). A prompt Herdr refused gets
 * the Swift app's words; any other failure is not confirmed either way.
 */
export async function deliver(writer: MessageWriter, paneID: string, plan: SendPlan, kind: string | null = null): Promise<void> {
  if (plan.kind === "refused") throw new Error(plan.reason);
  try {
    if (plan.kind === "prompt") await writer.prompt(paneID, plan.text);
    else await writer.sendInput(paneID, plan.text, plan.keys);
  } catch (error) {
    throw new Error(writeFailure(error, plan.kind === "prompt", kind));
  }
}

/** The note for a write that threw: Herdr's refusal, never written, a prompt out of time (not taken, never claimed as sent), or not confirmed. */
function writeFailure(error: unknown, prompt: boolean, kind: string | null = null): string {
  if (error instanceof APIError) {
    return prompt ? promptRefusal(error) : `Not sent: Herdr refused the message (${error.code}). The text is kept.`;
  }
  // Failing before the request was written (no connection, no socket): nothing went.
  if (neverWritten(error)) return `Not sent: ${(error as Error).message}. The text is kept.`;
  // A prompt that ran out of time before it was written (never handed to SSH or the relay): not taken.
  // A reply lost after the write (a closed channel) may have landed, as may a paste. So may a
  // prompt written to the relay or handed to SSH on the exec path whose deadline passed (neither a cancel nor ending
  // the SSH client can recall it): not confirmed, never "not taken".
  return prompt && error instanceof RequestTimedOutError && !error.mayHaveLanded ? notTakenText(takerName(kind)) : unconfirmedText;
}

// MARK: - the bound Send (CompanionAgentGuard)

/** The Swift app's words for a Send that no longer fits its pane (App/CompanionComposerModel.swift, CompanionPaneLife.swift). */
export const guardTexts = {
  paneGone: paneChangedTexts.paneGone,
  otherProgram: paneChangedTexts.otherProgram,
  changedAgent: paneChangedTexts.changedAgent,
  agentStarted: paneChangedTexts.agentStarted,
  uncheckedPane: "Not sent: the app could not check the pane. The text is kept.",
  unchecked: (name: string) => `Not sent: the app could not check that ${name} is still in its pane. The text is kept.`,
  exited: paneChangedTexts.exited,
  returnRefused: (name: string) => `Typed into ${name}, but Herdr did not take its Return. Check the terminal before sending again.`,
  returnUnconfirmed: (name: string) => `Typed into ${name}, but the Mac did not confirm its Return. Check the agent before sending again.`,
  noReturn: (name: string, why: string) =>
    `Typed into ${name}, but ${why}, so no Return was pressed. Check the terminal before sending again.`,
} as const;

/** What a backend needs for a bound Send. */
export interface PaneWriter extends MessageWriter {
  /** `pane.send_text`: the text, nothing pressed. */
  sendText(paneID: string, text: string): Promise<void>;
  /** `agent.send_keys`: Herdr refuses them for a pane whose process is not an agent (gated). */
  agentKeys(paneID: string, keys: readonly string[]): Promise<void>;
}

/** The machine for one bound Send. */
export interface SendSite {
  readonly writer: PaneWriter;
  /** A snapshot asked for after this call began; false when none came. */
  fresh(): Promise<boolean>;
  /** The pane and its agent by the latest snapshot. */
  pane(): TopologyPaneInfo | null;
  agent(): AgentInfo | null;
  /** The connection and the pane's agent run by the latest snapshot (null: not answering; absent: not counted here). */
  run?(): { connection: number; arrival: number } | null;
  /**
   * Claude Code's box in the pane (read, emptied), and the messages Chat sent
   * to it lately; absent where the screen cannot be read.
   */
  box?: SendBox;
  /** The pane's Terminal input on this machine so far (PaneInputs); absent: not counted here. */
  inputGeneration?(): number;
  /**
   * Codex's hook review on the pane's screen, checked inside this Send's turn
   * (StartScreenService.sendGuard); absent where the screen is not read for it.
   */
  startScreen?(): StartScreenGuard;
  /**
   * Told once, right after Herdr took a prompt whose check follows (a picture message to Claude): the keys and
   * their Return went with no transport error, so the message is no longer the composer's. The check's outcome is
   * what the Send resolves with. Absent: nobody is told before the end.
   */
  typed?(): void;
  /** Told the outcome of that check, once, before the Send resolves (none for a send with no check). */
  checked?(outcome: SendCheck): void;
  /**
   * The page ended the check (its bubble settled, was put back or dismissed, or its pane went): the record is read no
   * more. Absent: never.
   */
  stopped?(): boolean;
  /**
   * An Antigravity CLI pane's screen, read now through the pane's read gate (PromptService.sendRead: a question it
   * shows whole becomes its card); null when the read failed or crossed a reconnect. Asked only for a Send to an agy
   * pane Herdr says is idle or done. Absent: no read here, so nothing is written to such a pane.
   */
  agyScreen?(): Promise<string | null>;
  /**
   * Reads the pane's screen for a slash command's answer (`promptReadLines`, the 40-line window of `agyScreen`): on an
   * Antigravity CLI pane after its Return (absent there: `agyScreen`); on a Codex pane once before the line is typed and
   * after its Return (absent there: no read and no answer).
   */
  commandRead?: CommandRead;
  /**
   * Receives the answer read asynchronously after a slash command's Return to an Antigravity CLI or Codex pane (absent:
   * no read for it, before or after); a Codex command's also with its word (shown, or why none showed).
   */
  commandAnswer?(answer: AgyCommandAnswer, word?: CommandAnswerWord): void;
  /** Wait between Antigravity CLI post-Return / post-Esc reads (defaults to 250 ms; injected in tests). */
  agyPause?(): Promise<void>;
  /** Clock for the 4 s post-Return answer deadline (defaults to Date.now; injected in tests). */
  agyNow?(): number;
  /** Shared one-Esc pre-send budget across stages of a single send (e.g. Compact / Model pick ready + sendBound). */
  readonly agyEscBudget?: AgyEscBudget;
  /** Notifies the pane's screen watch with a screen read after an Antigravity CLI slash command. */
  agyNoteScreen?(screen: string): void;
  /**
   * Told once when a read of an Antigravity CLI or Codex pane's screen after the Return of a command line that is
   * exactly `/clear` (from the box) shows the CLI's cleared start screen (agyClearedScreen, codexClearedScreen),
   * within the answer read's bound and with the pane, its run and its terminal input as at the Return. The read is the
   * command answer's own: nothing is read for it.
   */
  agyCleared?(): void;
  /**
   * The pane's screen read now as `kind`'s question card reads it, through the pane's read gate; null when the read
   * failed or crossed a reconnect. Asked only for a held pick to Claude Code or Codex (SendBinding.readsScreen), the
   * last thing awaited before its text. Absent: no read, so no such pick is typed.
   */
  pickScreen?(kind: string): Promise<string | null>;
}

/** What a Send to a Claude pane needs of its box. */
export interface SendBox {
  readonly site: ClaudeBoxSite;
  /** The messages Chat sent lately to `run` in the pane (its own text in Claude's box). */
  own(run: BoxRun | null): readonly string[];
  /**
   * A message went by agent.prompt to `run` (null: not known). `shell`: a `!` line to Claude Code (pending.ts
   * `shellCommand`), which Claude Code runs at once: never one of our texts in its box (no Esc or Send claims it).
   */
  sent(text: string, run: BoxRun | null, shell?: boolean): void;
  /** The pane's box marks so far (BoxChecks.marks: Stop, Esc, a pick, a failed send, Terminal input); absent: not counted here. */
  marks?(): number;
  /** The machine's entry still holds this Send's writer; absent: not checked here. */
  machine?(): boolean;
  /**
   * Whether this send reads the box first (Stop, Esc or a failed send since the last
   * read: BoxChecks); absent: every send reads it.
   */
  due?(): boolean;
  /** The box was read. */
  checked?(): void;
  /** The send failed: the next one reads the box. */
  failed?(): void;
  /** What a take-back left in Claude's row (PulledRows); absent: none kept here. */
  pulled?(): PulledRow | null;
  /** A read showed that row empty, or the cleanup emptied it. */
  resolved?(): void;
  /** The pane's run now as an Esc's leftover is bound to it (terminal, agent session, Terminal input); absent: not known. */
  pulledRun?(): LeftoverRun | null;
  /**
   * Claude Code's own record for the session the Send is bound to (its transcript: claude-queue-record.ts),
   * the proof a picture message went; absent or undefined: no session named, or no transcript reader.
   */
  record?(session: string | null): QueueRecord | undefined;
  /** Our sends to `run` still in Claude's box with no other copy (SentTexts.stuck); absent: none kept here. */
  stuck?(run: BoxRun | null): readonly string[];
  /**
   * The texts of the page's bubbles for the pane the transcript has not settled, as the page sent them with this
   * Send (its own bubble not among them); absent: none. Only for these may Claude Code's placeholder for pasted text
   * stand in the box (claude-box.ts beforeSend).
   */
  readonly unsettled?: readonly string[];
  /** The picture check saw `text` still in Claude's box after its corrective Return (SentTexts.markStuck). */
  markStuck?(text: string): void;
  /** A read showed Claude's box without `text`: it is not stuck there any more (SentTexts.unstuck). */
  unstuck?(text: string): void;
}

/** A picked connection and run (a hand-off's binding) still the same now; true for a binding without one. */
export function sameRun(expected: SendBinding, site: SendSite): boolean {
  if (expected.run === undefined) return true;
  const now = site.run?.() ?? null;
  return now !== null && now.connection === expected.run.connection && now.arrival === expected.run.arrival;
}

type Mismatch = "paneGone" | "otherProgram" | "exited" | "agentStarted" | "changedAgent" | "sessionUnknown";

/** Why the pane no longer fits the binding by this snapshot (the Swift liveSendRefusal and guard), or null. */
export function mismatch(expected: SendBinding, pane: TopologyPaneInfo | null, agent: AgentInfo | null): Mismatch | null {
  if (pane === null) return "paneGone";
  if (expected.terminalID !== "" && pane.terminalID !== expected.terminalID) return "otherProgram";
  const running = runsAgent(pane, agent);
  if (expected.isAgent && !running) return "exited";
  if (!expected.isAgent && running) return "agentStarted";
  if (expected.isAgent) {
    if (expected.kind !== null && agentKind(agent, pane) !== expected.kind) return "changedAgent";
    const session = agentSession(agent);
    if (expected.session !== null && session !== null && session !== expected.session) return "changedAgent";
    // A session the user saw must still be named: its absence confirms nothing.
    if (expected.session !== null && session === null) return "sessionUnknown";
  }
  return null;
}

function refusalFor(found: Mismatch, name: string): string {
  switch (found) {
    case "sessionUnknown":
      return guardTexts.unchecked(name);
    case "paneGone":
      return guardTexts.paneGone;
    case "otherProgram":
      return guardTexts.otherProgram;
    case "exited":
      return guardTexts.exited(name);
    case "agentStarted":
      return guardTexts.agentStarted;
    case "changedAgent":
      return guardTexts.changedAgent;
  }
}

export const noReturnWhy: Record<Mismatch, string> = {
  paneGone: "the pane is gone",
  otherProgram: "another program is in this pane now",
  exited: "the agent left",
  agentStarted: "the pane changed",
  changedAgent: "another agent is in this pane now",
  sessionUnknown: "the app could not check it before its Return",
};

/**
 * One Send bound to the pane the user chose. Text that cannot go is refused first;
 * then a fresh snapshot must still show the pane, terminal, agent kind and
 * session the user saw, else nothing is written and the note says why (the text
 * stays). A Claude, Codex or Antigravity CLI ordinary message goes as `agent.prompt` (Herdr gates it); a
 * shell line as one `pane.send_input`; any other agent's text (and an Antigravity CLI command line from the box) as one paste
 * (`pane.send_text`), checked again (`fresh`: the latest snapshot while the relay's
 * events keep it current; a fresh one otherwise), then its Return by
 * `agent.send_keys` (Herdr gates it). A paste whose pane changed before its
 * Return gets no Return and nothing else: the app cannot tell the line is still
 * the paste's (the user may have typed their own command since), so it never clears it;
 * the note says to check the terminal. Resolves when sent;
 * throws the note.
 */
export async function sendBound(site: SendSite, paneID: string, text: string, expected: SendBinding, command?: TypedCommand): Promise<void> {
  const after: { watch?: () => Promise<SendCheck>; commandAnswer?: () => Promise<void> } = {};
  const sendGen = beginPaneSend(site.writer, paneID);
  await inPaneTurnQuiet(site.writer, paneID, () => sendBoundNow(site, paneID, text, expected, command, after, sendGen));
  // Post-Return slash command answer reading runs outside the pane turn and never holds the send or box open.
  if (after.commandAnswer !== undefined) void after.commandAnswer();
  // A check that ended unknown: Claude Code's record is read on past the pane's turn (the next Send need not wait).
  if (after.watch !== undefined) site.checked?.(await after.watch());
}

/**
 * A command main made for an agent whose messages go as a paste (Grok's and Cursor's `/model …`): typed
 * as characters with its Return, under every guard of a typed pick (at the prompt only, for the run picked, never
 * into a dialog), and only after `ready`, read in the Send's own turn, says the agent's box is on its screen and
 * empty (its note otherwise: nothing is written). The snapshot's checks run again after that read.
 */
export interface TypedCommand {
  ready(): Promise<string | null>;
  /**
   * The agent's box read again after the command was typed, right before
   * its Return: "shows" only when the screen is the one Return needs (the box holding exactly `command`; for Cursor,
   * its own list for it under the box). "settling" while the screen is still plainly on
   * its way (the box not yet holding the whole command, or the command with no list yet): it is read again after
   * `pause`, at most typedReadBackReads times; "differs" for anything else (the user's text joined to it, another family
   * marked, a dialog, a failed read): no Return, at once.
   */
  shows(command: string): Promise<TypedReadBack>;
  /** The wait between two reads of the read-back (typedReadBackStepMs when not given). */
  pause?(): Promise<void>;
  /**
   * "message": a `/` line typed in the box for Grok. While the pane and the agent do not both read ready (atPrompt),
   * or `ready` says no, nothing is typed and the text goes as a message instead (the paste route, its own rules);
   * never a refusal. Its Return also goes only while they read ready. Unset: `ready`'s answer refuses the Send.
   */
  readonly otherwise?: "message";
}

/**
 * The typed command for a `/` line typed in the box for Grok, over `read` (the pane's screen): ready only when
 * Grok's box reads empty (the check its Model pick makes), read back until the box holds exactly the line; anything
 * else sends the line as a message, nothing typed (`otherwise`).
 */
export function grokTypedLine(read: () => Promise<string>, pause?: () => Promise<void>): TypedCommand {
  return {
    ready: async () => {
      let screen: string;
      try {
        screen = await read();
      } catch {
        return "the pane did not answer";
      }
      const grok = readGrokScreen(screen);
      if (grok === null) return "its box is not on the screen";
      return grok.draft === "" ? null : "its box has text in it";
    },
    shows: async (command) => {
      try {
        return grokTypedRead(await read(), command);
      } catch {
        return "differs";
      }
    },
    otherwise: "message",
    ...(pause === undefined ? {} : { pause }),
  };
}

/** What a typed command's read-back saw (TypedCommand.shows). */
export type TypedReadBack = "shows" | "settling" | "differs";

/**
 * The read-back waits for the agent to draw what was typed (Cursor 2026.11.11 drew
 * neither the text nor its list 0.01 s after a write, both from 0.16 s on): reads every typedReadBackStepMs, at most
 * typedReadBackReads of them (about 2 s), then no Return.
 */
export const typedReadBackStepMs = 150;
export const typedReadBackReads = 14;

/**
 * A typed command's Return withheld because the Terminal's text changed (the user's typing since the
 * box was read empty, or the box not holding exactly the command): nothing more is written, the user's text is left alone.
 */
export const typedCommandChangedText = "Not sent: the terminal's text changed, so the model pick was not sent. Check its terminal.";

/**
 * A typed command's Return withheld after the command went into the box (its read-back did not
 * show what Return needs, or the user's typing since): the line says the app's command is still in the terminal's box.
 */
export function typedCommandLeftText(name: string, command: string, moved: boolean): string {
  const why = moved ? "the terminal's text changed after it was typed" : `${name}'s screen did not show it as expected before its Return`;
  return `Not sent: ${why}, so no Return was pressed. ${command} is still in ${name}'s box in its terminal: press Return there or clear it.`;
}

/**
 * One complete Send (its text, then its Return) at a time per pane on this
 * machine: held picks and a typed line never run into each other's line. Each checks the pane
 * again when its turn comes; a refused one does not hold up the next. A Cursor
 * pick's whole walk through its menu is one such turn.
 */
function inPaneTurnQuiet<T>(writer: PaneWriter, paneID: string, work: () => Promise<T>): Promise<T> {
  let panes = sendQueues.get(writer);
  if (panes === undefined) {
    panes = new Map();
    sendQueues.set(writer, panes);
  }
  const queue = panes;
  const before = queue.get(paneID) ?? Promise.resolve();
  const turn = before.then(work);
  const settled = turn.then(
    () => undefined,
    () => undefined,
  );
  queue.set(paneID, settled);
  void settled.then(() => {
    if (queue.get(paneID) === settled) queue.delete(paneID);
  });
  return turn;
}

export function inPaneTurn<T>(writer: PaneWriter, paneID: string, work: () => Promise<T>): Promise<T> {
  beginPaneSend(writer, paneID);
  return inPaneTurnQuiet(writer, paneID, work);
}

/** Per machine (its writer) and pane: the end of the last Send queued. */
const sendQueues = new WeakMap<PaneWriter, Map<string, Promise<void>>>();

interface PaneSendState {
  gen: number;
  abort?: () => void;
}

/** Per machine (its writer) and pane: newest send generation and abort wake-up for any background answer read. */
const paneSends = new WeakMap<PaneWriter, Map<string, PaneSendState>>();
/** Monotonic per-process send token so clearing a pane never resets its generation back to 1. */
let nextPaneSendGen = 0;

function paneSendState(writer: PaneWriter, paneID: string): PaneSendState {
  let panes = paneSends.get(writer);
  if (panes === undefined) {
    panes = new Map();
    paneSends.set(writer, panes);
  }
  let state = panes.get(paneID);
  if (state === undefined) {
    state = { gen: 0 };
    panes.set(paneID, state);
  }
  return state;
}

function beginPaneSend(writer: PaneWriter, paneID: string): number {
  const state = paneSendState(writer, paneID);
  nextPaneSendGen += 1;
  state.gen = nextPaneSendGen;
  const abort = state.abort;
  state.abort = undefined;
  abort?.();
  return state.gen;
}

function isPaneSendCurrent(writer: PaneWriter, paneID: string, gen: number): boolean {
  return paneSends.get(writer)?.get(paneID)?.gen === gen;
}

/**
 * Drops tracked send-generation state and wakes any pending abortable sleep for `paneID` (or every pane on `writer`
 * when `paneID` is omitted). Safe to call on pane close or host disconnect.
 */
export function clearPaneSend(writer: PaneWriter, paneID?: string): void {
  const panes = paneSends.get(writer);
  if (panes === undefined) return;
  if (paneID === undefined) {
    for (const state of panes.values()) {
      const abort = state.abort;
      state.abort = undefined;
      abort?.();
    }
    panes.clear();
    paneSends.delete(writer);
    return;
  }
  const state = panes.get(paneID);
  if (state === undefined) return;
  panes.delete(paneID);
  const abort = state.abort;
  state.abort = undefined;
  abort?.();
  if (panes.size === 0) paneSends.delete(writer);
}

function sleepAbortable(writer: PaneWriter, paneID: string, gen: number, ms: number): Promise<void> {
  if (ms <= 0 || !isPaneSendCurrent(writer, paneID, gen)) return Promise.resolve();
  return new Promise((resolve) => {
    const state = paneSends.get(writer)?.get(paneID);
    if (state === undefined || state.gen !== gen) {
      resolve();
      return;
    }
    let done = false;
    const finish = () => {
      if (done) return;
      done = true;
      clearTimeout(timer);
      if (state.abort === finish) state.abort = undefined;
      resolve();
    };
    const timer = setTimeout(finish, ms);
    state.abort = finish;
  });
}

/**
 * The agent run in the pane by the latest snapshot (BoxRun); null when the pane, its terminal
 * or (where the site counts it) the machine's answering run is not known.
 */
export function boxRunOf(site: SendSite): BoxRun | null {
  const pane = site.pane();
  const run = site.run === undefined ? { connection: 0, arrival: 0 } : site.run();
  if (pane === null || pane.terminalID === "" || run === null) return null;
  const agent = site.agent();
  const epoch = agent?.turnEpoch;
  return { terminalID: pane.terminalID, session: agentSession(agent), arrival: run.arrival, epoch: epoch === undefined ? null : String(epoch) };
}

/**
 * What a Send's cleanup of Claude's box is bound to, taken before its first read:
 * the run in the pane then (`run`: only messages sent to it are ours), and `holds`, asked right before each
 * cleanup key with nothing awaited between: the Send's own binding still fits the latest snapshot (sameRun,
 * mismatch: the pane, terminal, agent kind and session), the connection and the run (terminal, session, arrival,
 * `turn_epoch`) are the ones taken, and no Terminal input and no box mark (Stop, Esc, a pick, a failed send)
 * came since. A run that cannot be read holds nothing. Nor may any composer write to
 * the pane have started since (`composerWrites`, on `paneID`, else the pane the snapshot shows): a newer Send's text
 * may be in the box with ours, so no key goes after it (the reads after an Esc are not ordered with a Send).
 */
export function cleanupBinding(
  site: SendSite,
  expected: SendBinding,
  box: SendBox,
  paneID: string | undefined = site.pane()?.paneID,
): { readonly run: BoxRun | null; readonly holds: () => boolean } {
  const { run, holds } = bindingNow(site, expected, box, paneID);
  return { run, holds };
}

/**
 * The binding `cleanupBinding` describes, taken now; `wrote` counts a composer write of the
 * binding's own (a prompt's corrective Return), which then still holds for it (and for no binding taken before).
 */
function bindingNow(
  site: SendSite,
  expected: SendBinding,
  box: SendBox,
  paneID: string | undefined,
): { readonly run: BoxRun | null; readonly holds: () => boolean; readonly wrote: () => void } {
  const run = boxRunOf(site);
  const connection = site.run?.()?.connection;
  const inputs = site.inputGeneration?.();
  const marks = box.marks?.();
  let writes = paneID === undefined ? undefined : composerWrites.count(site.writer, paneID);
  return {
    run,
    holds: () =>
      run !== null &&
      (box.machine?.() ?? true) &&
      sameRun(expected, site) &&
      mismatch(expected, site.pane(), site.agent()) === null &&
      site.run?.()?.connection === connection &&
      sameBoxRun(boxRunOf(site), run) &&
      site.inputGeneration?.() === inputs &&
      box.marks?.() === marks &&
      paneID !== undefined &&
      composerWrites.count(site.writer, paneID) === writes,
    wrote: () => {
      if (paneID === undefined) return;
      composerWrites.wrote(site.writer, paneID);
      writes = composerWrites.count(site.writer, paneID);
    },
  };
}

/**
 * What the reads after a prompt with pictures, and its one corrective Return, are bound to
 * (the Swift app's CompanionImagePrompt `holds` and `known`).
 * Taken right after the prompt's own write began (counted), from the snapshot the Send just checked, nothing
 * awaited since. `holds`: the machine, the Send's binding (pane, terminal, agent kind, session, picked run), the
 * connection and the run (terminal, session, arrival, `turn_epoch`) are the ones at the write, and no Terminal
 * input, box mark (Stop, Esc, a pick, a failed send) or other composer write came since. `known`: the run has an
 * id (`turn_epoch`) and it is the same now; without one no Return goes. `wrote`: the
 * Return, a composer write of this binding's own.
 */
export interface PromptBinding {
  readonly run: BoxRun | null;
  readonly holds: () => boolean;
  readonly known: () => boolean;
  readonly wrote: () => void;
}

export function promptBinding(site: SendSite, expected: SendBinding, box: SendBox, paneID: string): PromptBinding {
  const bound = bindingNow(site, expected, box, paneID);
  const run = bound.run;
  return {
    ...bound,
    known: () => run !== null && run.epoch !== null && sameBoxRun(boxRunOf(site), run),
  };
}

/**
 * Claude's box for the reads after a prompt with pictures: reads and waits as `box.site`; its
 * one Return goes only while `bound` holds and its run is known, checked right before the write with nothing
 * awaited between (else BoxKeysCalledOff, nothing written), and counts as this Send's own composer write.
 */
export function promptBoxSite(box: SendBox, bound: PromptBinding): ClaudeBoxSite {
  const site = box.site;
  return {
    read: () => site.read(),
    keys: (keys) => {
      if (!bound.holds() || !bound.known()) return Promise.reject(new BoxKeysCalledOff());
      bound.wrote();
      return site.keys(keys);
    },
    wait: (ms) => site.wait(ms),
    ...(site.now === undefined ? {} : { now: () => site.now!() }),
  };
}

/** Herdr said Claude was idle (or done) before the prompt, by every status the snapshot gives. */
function idleByStatus(site: SendSite): boolean {
  const statuses = [site.agent()?.agentStatus, site.pane()?.agentStatus].filter((status): status is string => status !== undefined);
  return statuses.length > 0 && statuses.every((status) => status === "idle" || status === "done");
}

/** The Send's own checks (a fresh snapshot, its run, its pane), as it runs them before its write: the note, or null. */
async function sendChecks(site: SendSite, expected: SendBinding, name: string): Promise<string | null> {
  if (!(await site.fresh())) return expected.isAgent ? guardTexts.unchecked(name) : guardTexts.uncheckedPane;
  if (!sameRun(expected, site)) return runChangedText(expected);
  const found = mismatch(expected, site.pane(), site.agent());
  return found === null ? null : refusalFor(found, found === "sessionUnknown" ? name : displayName(name));
}

async function sendBoundNow(
  site: SendSite,
  paneID: string,
  text: string,
  expected: SendBinding,
  command: TypedCommand | undefined,
  after: { watch?: () => Promise<SendCheck>; commandAnswer?: () => Promise<void> },
  sendGen: number,
): Promise<void> {
  let typedCommand = command !== undefined;
  const early = planSend(text, { isAgent: expected.isAgent, kind: expected.kind }, typedCommand);
  if (typedCommand && early.kind !== "typed") throw new Error("Not sent: that command cannot be typed.");
  if (early.kind === "refused") throw new Error(early.reason);
  // A named Codex session's command baseline starts beside the snapshot. A sessionless pane can use the identical
  // screen read by its start-screen guard, which runs after the snapshot. Ordinary messages need no baseline.
  const codexCommand = codexCommandLine(site, expected, early, command);
  const codexBeforeDeadline = Date.now() + agySendReadMs;
  const useStartScreen = codexCommand !== null && expected.session === null && site.startScreen !== undefined;
  let codexBefore = codexCommand === null || useStartScreen ? null : startCodexBeforeRead(() => codexCommand.read(), codexBeforeDeadline);
  let codexBeforeScreen: string | null = null;
  // A message never joins text already in Claude Code's box.
  const box = early.kind === "prompt" && expected.isAgent && expected.kind === "claude" ? site.box : undefined;
  const name = expected.kind ?? "the agent";
  // A take-back left text in Claude's row: a command line typed into it
  // would join it, so none goes; a prompt goes only once its read below shows the row resolved.
  // An Esc's leftover from another run (terminal, session or Terminal input changed) is stale: dropped, it never refuses.
  let pulled = expected.isAgent && expected.kind === "claude" ? (site.box?.pulled?.() ?? null) : null;
  if (pulled !== null && pulled.loose === true && !sameLeftoverRun(pulled.run ?? null, site.box?.pulledRun?.() ?? null)) {
    site.box?.resolved?.();
    pulled = null;
  }
  if (pulled !== null && box === undefined) throw new Error(claudeBoxTexts.pulledNotSent);
  // The box is read only when due (Stop, Esc or a failed send since its last read).
  if (box !== undefined && ((box.due?.() ?? true) || pulled !== null)) {
    // Bound before the read; our own message (sent to this run) found there, the
    // Send's own checks run before any key, and each key goes only while the binding holds (cleanupBinding).
    const bound = cleanupBinding(site, expected, box, paneID);
    // Every cleanup key (a take-back's spare row, or our own message left
    // in the box) also checks the take-back's dialog gate, synchronously right before the write, nothing awaited
    // between: the pane or the agent blocked, or input pending, by the latest snapshot. Refused: no key, the
    // spare mark and this Send's draft are kept, and the note says why.
    let intoDialog = false;
    const keysHold = (): boolean => {
      if (dialogShown(site.pane(), site.agent())) {
        intoDialog = true;
        return false;
      }
      return bound.holds();
    };
    const allowed = await beforeSend(
      boundBoxSite(box.site, keysHold),
      box.own(bound.run),
      () => sendChecks(site, expected, name),
      pulled === null ? undefined : { left: pulled, resolved: () => box.resolved?.(), runNow: box.pulledRun?.() ?? null },
      // Our earlier message still in the box with no other copy, whole or a start of it: never typed after, never
      // cleared (the same words replace it); a read without it drops its mark.
      { texts: box.stuck?.(bound.run) ?? [], sending: text, gone: (left) => box.unstuck?.(left) },
      box.unsettled ?? [],
    );
    if (allowed.type === "refused") throw new Error(intoDialog ? promptRefusal(new APIError("agent_blocked", "agent is blocked")) : allowed.note);
    // Only a read that lets the send go retires the check; a refusal (thrown above) or a box
    // not read stays due, so the next send reads it again.
    if (allowed.unverified !== true) box.checked?.();
  }
  // A prompt to Claude that carries pictures reads its box (readingBoxBefore in the Swift app)
  // once more right before the write, after any cleanup: its chips and queued hint then are the baseline. Only
  // chips not there stand for this prompt's pictures; not read (null), no Return can go.
  // The baseline is bound before its read (bindingNow: the machine, the Send's
  // binding, the connection, the run with its `turn_epoch`, session and arrival, Terminal input, box marks and
  // composer writes) and kept only while that binding still holds at the write, checked below with nothing
  // awaited before the write: another run's chips (an earlier message of a run found by the fresh snapshot) never
  // stand as this prompt's baseline. Changed: no baseline, so no Return goes and the send ends unconfirmed
  // unless the reads see it taken.
  const pictured = box !== undefined && imagePaths(text).length > 0;
  // Claude Code's record for the session the Send is bound to (only a named session has one): its end, read right
  // before the write (below), is where the proof that it went is looked for.
  const record = pictured && expected.session !== null ? box.record?.(expected.session) : undefined;
  let baselineBound: ReturnType<typeof bindingNow> | null = pictured && record === undefined ? bindingNow(site, expected, box, paneID) : null;
  let baseline: BoxBefore | null = pictured && record === undefined ? await boxBefore(box.site) : null;
  if (!(await site.fresh())) throw new Error(expected.isAgent ? guardTexts.unchecked(name) : guardTexts.uncheckedPane);
  // Nothing awaited between this check and the write (the hook review's read below checks it again after).
  const checkNow = (): Exclude<SendPlan, { readonly kind: "refused" }> => {
    if (!sameRun(expected, site)) throw new Error(runChangedText(expected));
    const found = mismatch(expected, site.pane(), site.agent());
    if (found !== null) throw new Error(refusalFor(found, found === "sessionUnknown" ? name : displayName(name)));
    const planned = planSend(text, { isAgent: expected.isAgent, kind: agentKind(site.agent(), site.pane()) }, typedCommand);
    if (planned.kind === "refused") throw new Error(planned.reason);
    return planned;
  };
  let plan = checkNow();
  // The agent's box read in this turn (on its screen, empty), then the snapshot's checks again.
  // The Terminal's input is bound before that read; any of the user's typing since stops the command
  // before each write (nothing written, or no Return), as a pick's keys stop (pickCheck).
  const typedInputs = command === undefined ? undefined : site.inputGeneration?.();
  const typedMoved = (): boolean => command !== undefined && site.inputGeneration?.() !== typedInputs;
  // A "/" line typed for Grok that cannot go typed goes as a message: nothing typed, the snapshot's checks again.
  const asMessage = (): void => {
    command = undefined;
    typedCommand = false;
    plan = checkNow();
  };
  const messageWhenNotReady = (): void => {
    if (command?.otherwise === "message" && !atPrompt(site.pane(), site.agent())) asMessage();
  };
  if (command !== undefined) {
    messageWhenNotReady();
  }
  if (command !== undefined) {
    if (expected.atPromptOnly === true && !atPrompt(site.pane(), site.agent())) throw new Error(notAtPromptText);
    const why = await command.ready();
    if (why !== null && command.otherwise === "message") asMessage();
    else {
      if (why !== null) throw new Error(why);
      if (typedMoved()) throw new Error(typedCommandChangedText);
      plan = checkNow();
      messageWhenNotReady();
    }
  }
  // A Codex pane with no session may show Codex's hook review while Herdr says
  // idle, where a Return picks a choice (and Grok Build's, Cursor Agent's or Gemini CLI's own
  // start question, where a letter in the text or its Return answers it). Its screen is read now, in this Send's
  // turn after the fresh snapshot; it showing the question, the read failing or the connection changing refuses the
  // Send (nothing written, the text kept).
  const screen = startScreenGuard(site, expected);
  if (screen !== null) {
    // Its screen, awaited here before the text, came before the Return: it is the command line's read from before.
    const clear = useStartScreen
      ? await screen.guard.read(screen.kind, screen.terminalID, (text) => {
          codexBeforeScreen = text;
        })
      : await screen.guard.read(screen.kind, screen.terminalID);
    if (!clear) throw new Error(screenRefusal(screen));
    // The read was awaited: the snapshot's checks again, nothing awaited from here to the write.
    plan = checkNow();
  } else if (useStartScreen && Date.now() < codexBeforeDeadline) {
    // A session acquired during the snapshot no longer needs the start guard. Its read is waited for within what is
    // left of the bound, and still counts when it settles before the Return. Past the bound none is started, as on
    // main: nothing is added in front of the write (no answer is read; the send's word is beforeLate).
    codexBefore = startCodexBeforeRead(() => codexCommand.read(), codexBeforeDeadline);
  }
  // Antigravity CLI says done (or idle) while one of its questions shows, where a digit or a Return answers it. On an
  // agy pane Herdr says is idle or done (by the snapshot just checked: nothing awaited since), its screen is read now,
  // the last thing awaited before the text (up to agyPreSendReadMs, retrying once within that same bound if the first
  // read fails outright): if an open view shows (both marks present), press Esc once, read again with the same bound,
  // and send only when the view is gone; only a read that shows agy's input box whole at the bottom (agyInputClear)
  // lets it go. When no read answered in time (late, failed twice, or no reader), nothing is written and the text is
  // kept with agyScreenUnreadText. When a read answered and showed anything else, nothing is written and the existing
  // survey, open-view, or waiting-for-an-answer refusal is kept.
  const agyPane = site.pane();
  const agyKind = expected.kind?.toLowerCase() === "agy";
  const agyPause = site.agyPause ?? defaultAgyPause;
  const agyBudget = site.agyEscBudget ?? { used: false };
  let agyBeforeScreen: string | null = null;
  let didAgyRead = false;
  if (command === undefined && expected.isAgent && agyPane !== null && agyAskingPane(agyPane, site.agent())) {
    didAgyRead = true;
    let seen = await agyPreSendRead(site);
    if (seen !== null && readAgyView(seen) !== null) {
      const dismissed = await dismissAgyViewIfOpen(
        seen,
        () => agyPreSendRead(site),
        async () => {
          composerWrites.wrote(site.writer, paneID);
          await site.writer.agentKeys(paneID, [cursorKeys.escape]);
        },
        () => {
          if (!sameRun(expected, site)) return runChangedText(expected);
          const found = mismatch(expected, site.pane(), site.agent());
          if (found !== null) return refusalFor(found, found === "sessionUnknown" ? name : displayName(name));
          const nowPane = site.pane();
          if (nowPane === null || !agyAskingPane(nowPane, site.agent())) return agyViewOpenText;
          return null;
        },
        agyPause,
        agyBudget,
      );
      if (!dismissed.closed) throw new Error(dismissed.refused ?? agyViewOpenText);
      seen = dismissed.screen;
    }
    if (seen === null) throw new Error(agyScreenUnreadText);
    if (!agyInputClear(seen)) {
      if (agySurvey(seen, paneID) !== null) throw new Error(answerTexts.surveyFeedback);
      if (showsAgyQuestion(matchPrompt(seen, paneID, "agy")) || agyTrace(seen)) {
        throw new Error(promptRefusal(new APIError("agent_blocked", "agent is blocked")));
      }
      // Neither a verified idle input box nor a recognizable question/trace: perform one short settle re-read
      // before refusing, and avoid reporting an unrelated transient screen as an unreadable question.
      await agyPause();
      const settled = await agyPreSendRead(site);
      if (settled === null) throw new Error(agyScreenUnreadText);
      if (readAgyView(settled) !== null) throw new Error(agyViewOpenText);
      if (!agyInputClear(settled)) {
        if (agySurvey(settled, paneID) !== null) throw new Error(answerTexts.surveyFeedback);
        if (showsAgyQuestion(matchPrompt(settled, paneID, "agy")) || agyTrace(settled)) {
          throw new Error(promptRefusal(new APIError("agent_blocked", "agent is blocked")));
        }
        throw new Error(agyScreenUnreadText);
      }
      seen = settled;
    }
    agyBeforeScreen = seen;
    plan = checkNow();
  } else if (command === undefined && expected.isAgent && agyKind) {
    // Working turn (or disagreeing status): read once to detect an open view or a live question/survey; zero Esc.
    didAgyRead = true;
    const seen = await agyRead(site);
    if (seen !== null) {
      if (readAgyView(seen) !== null) throw new Error(agyViewOpenText);
      if (agySurvey(seen, paneID) !== null) throw new Error(answerTexts.surveyFeedback);
      if (showsAgyQuestion(matchPrompt(seen, paneID, "agy"))) {
        throw new Error(promptRefusal(new APIError("agent_blocked", "agent is blocked")));
      }
    }
    agyBeforeScreen = seen;
    plan = checkNow();
  }
  // A held pick to Claude Code or Codex: Herdr may say the agent is at its prompt while a question shows (Claude
  // Code's "Switch model?" among them), whose Return the pick's would be. One read of its screen now, the last thing
  // awaited before the text; it goes only when no reader knows a question there and the agent's input box is empty
  // at the bottom. Anything else (or a failed read) writes nothing: the page holds it until the pane's status changes.
  const screenKind = expected.kind?.toLowerCase() ?? null;
  if (expected.readsScreen === true && expected.atPromptOnly === true && plan.kind === "typed" && (screenKind === "claude" || screenKind === "codex")) {
    // Not at its prompt by the snapshot (and no Compact Claude would queue): refused as before, with no read.
    const queues = expected.queuesWhileWorking === true && isCompactCommand(plan.text) && claudeQueues(site.pane(), site.agent());
    if (!atPrompt(site.pane(), site.agent()) && !queues) throw new Error(notAtPromptText);
    const seen = site.pickScreen === undefined ? null : await site.pickScreen(screenKind).catch(() => null);
    if (seen === null || !pickScreenClear(seen, paneID, screenKind)) {
      // At its prompt by the snapshot after the read: the screen is the refusal (held until the status changes);
      // working again by then: the status is (held for the next prompt, as before).
      throw new Error(atPrompt(site.pane(), site.agent()) ? screenNotReadyText : notAtPromptText);
    }
    plan = checkNow();
  }
  // The Codex command line's read before it is typed: waited for here (at most agySendReadMs from its start), then the
  // snapshot's checks again. It never holds the line back: one still out goes on, and counts only when it settles
  // before the Return is written (taken right before that key); one that failed is no "before", and no answer is read.
  if (codexBefore !== null && plan.kind === "typed") {
    codexBeforeScreen = await codexBefore.settled();
    plan = checkNow();
  }
  // Take boxBefore first and then record.end() right before the write (after every staging wait) so a delayed line
  // from an earlier identical picture send written during boxBefore cannot leak into since(recordFrom).
  let recordFrom: number | null = null;
  if (record !== undefined && plan.kind === "prompt") {
    baselineBound = pictured ? bindingNow(site, expected, box!, paneID) : null;
    baseline = pictured ? await boxBefore(box!.site) : null;
    recordFrom = await record.end().catch(() => null);
    plan = checkNow();
  }
  // The run (or its input) changed between the baseline read and this snapshot: neither baseline stands.
  if (baselineBound !== null && !baselineBound.holds()) {
    baseline = null;
    recordFrom = null;
  }
  // For an ordinary Antigravity CLI message on the prompt route, check the latest
  // snapshot again after the screen read (and any retry or Esc confirming read) right
  // before writing. With the relay up and sidebar events live, fresh() uses the current
  // snapshot with no extra request; otherwise it fetches one snapshot so any change to
  // the run, binding, or dialog state that landed during the read is refused with
  // nothing written. A change that lands while the prompt request itself is on its way
  // is not seen, as for the prompt route of Claude Code and Codex, and as it was for
  // Return on the two-request path.
  if (plan.kind === "prompt" && expected.isAgent && didAgyRead) {
    let checked = false;
    try {
      checked = await site.fresh();
    } catch {
      checked = false;
    }
    if (!checked) throw new Error(guardTexts.unchecked(name));
    plan = checkNow();
  }
  const sentKindEarly = agentKind(site.agent(), site.pane());
  let agyStaleFallback = false;
  let agyPrePrompt: AgyPrePromptBinding | null = null;
  let agySentRun: BoxRun | null = null;
  if (plan.kind === "prompt" && expected.isAgent && (agyKind || sentKindEarly === "agy")) {
    if (screen !== null && !screen.guard.clear()) throw new Error(screenRefusal(screen));
    // Nothing is awaited between the fresh snapshot checks above and agent.prompt; refuse
    // synchronously if the latest snapshot says the pane or agent is waiting for an answer.
    if (dialogShown(site.pane(), site.agent())) {
      throw new Error(promptRefusal(new APIError("agent_blocked", "agent is blocked")));
    }
    agySentRun = boxRunOf(site);
    agyPrePrompt = {
      run: site.run?.() ?? null,
      terminalID: site.pane()?.terminalID ?? "",
      session: agentSession(site.agent()),
    };
    composerWrites.wrote(site.writer, paneID);
    try {
      await site.writer.prompt(paneID, plan.text);
      site.box?.sent(plan.text, agySentRun, false);
      return;
    } catch (error) {
      if (!(error instanceof APIError) || !isAgyStaleBlockCode(error.code)) {
        throw new Error(writeFailure(error, true, sentKindEarly));
      }
      plan = await agyStaleBlockFallback(site, paneID, text, expected, name, agyPrePrompt, error);
      agyStaleFallback = true;
    }
  }
  if (plan.kind === "prompt" || !expected.isAgent) {
    // The run the message goes to, by the snapshot just checked (its own message for that run only).
    const sentRun = box === undefined ? null : boxRunOf(site);
    // The agent's kind by the same snapshot: what the write goes as and what the record keeps, whatever comes after.
    const sentKind = agentKind(site.agent(), site.pane());
    let pictures: { readonly bound: PromptBinding; readonly idleBefore: boolean } | null = null;
    // The latest read of the pane still shows no hook review (nothing awaited before the write).
    if (screen !== null && !screen.guard.clear()) throw new Error(screenRefusal(screen));
    try {
      // This write starts now: a cleanup bound before it writes no more keys.
      composerWrites.wrote(site.writer, paneID);
      // A prompt with pictures is bound now, by the snapshot just checked, this write counted.
      if (pictured && plan.kind === "prompt" && box !== undefined) {
        pictures = { bound: promptBinding(site, expected, box, paneID), idleBefore: idleByStatus(site) };
      }
      await deliver(site.writer, paneID, plan, sentKind);
    } catch (error) {
      box?.failed?.();
      throw error;
    }
    if (plan.kind === "prompt") box?.sent(plan.text, sentRun, shellCommand(plan.text, sentKind) !== null);
    if (pictures === null || box === undefined) return;
    // The keys and their Return went with no transport error: the message is not the composer's any more.
    site.typed?.();
    const clock = box.site.now === undefined ? steadyNow : () => box.site.now!();
    const typedAt = clock();
    // The record's reads for this send, in the check and the watch after it: one count, one deadline, each answer
    // taken only while the pane's binding still holds after the read (a session named, so the record alone proves it;
    // an end that could not be read proves nothing).
    const watch =
      record === undefined || expected.session === null
        ? undefined
        : recordWatch(record, recordFrom, plan.text, expected.session, typedAt + sendProofBoundMs, clock, recordLive(site, expected, box), () => site.stopped?.() === true);
    // Whether the record alone settles it is whether the session is named, not whether a reader could be made: with
    // a name and no reader nothing proves it here (unknown, never taken), and the screen is never the proof.
    const found = await confirmPictures(site, box, plan.text, baseline, pictures.bound, pictures.idleBefore, watch?.proof, expected.session !== null);
    // Nothing proved it yet: the record may still (Claude reads each picture before it writes the line).
    if (found === "unknown" && watch !== undefined && watch.open() && site.checked !== undefined) {
      after.watch = () => watchRecord(box.site, watch, typedAt + sendProofBoundMs);
      return;
    }
    site.checked?.(found);
    return;
  }
  // A hidden command (a pick, Compact) goes only while the agent is at its prompt now:
  // a send queued before it (Compact's Return) may have started work. Nothing is typed.
  // A held Compact for Claude goes while it works too (Claude queues it), never into a dialog,
  // and only for the line main itself planned being a typed `/compact`
  // (with or without one line of instructions); the page's flag alone admits nothing else while it works.
  const compactQueues = expected.queuesWhileWorking === true && plan.kind === "typed" && isCompactCommand(plan.text) && claudeQueues(site.pane(), site.agent());
  if (!agyStaleFallback && expected.atPromptOnly === true && !atPrompt(site.pane(), site.agent()) && !compactQueues) {
    throw new Error(notAtPromptText);
  }
  // A command line goes only for the run it was picked on (the page sends the run it showed).
  if (plan.kind === "typed" && expected.run === undefined) throw new Error(runChangedText(expected));
  // A "/" line for Grok whose pane or agent stopped reading ready since its box was read goes as a message.
  messageWhenNotReady();
  // A command typed into a dialog would answer it: refused as Herdr refuses a prompt there.
  if (plan.kind === "typed" && waitsForAnswer(site.agent())) throw new Error(promptRefusal(new APIError("agent_blocked", "agent is blocked")));

  // The latest read of the pane still shows no hook review (nothing awaited before the write).
  if (screen !== null && !screen.guard.clear()) throw new Error(screenRefusal(screen));
  // The user's Terminal input since the box was read empty: nothing is typed.
  if (typedMoved()) throw new Error(typedCommandChangedText);
  try {
    composerWrites.wrote(site.writer, paneID);
    await site.writer.sendText(paneID, plan.text);
  } catch (error) {
    throw new Error(writeFailure(error, false));
  }
  // A newer read of the pane asked for since (the watch's) is waited for
  // here, before the snapshot and the checks below; one that failed, or is still out at the check, takes no Return.
  if (screen !== null) await screen.guard.settle();
  // The same check between the paste and its Return. `fresh` is the send's check: with the
  // relay up and the sidebar's events live (hosts.current), the latest snapshot they keep current (no request);
  // otherwise, and while an event's snapshot is still due, a fresh snapshot.
  if (!(await site.fresh())) throw new Error(guardTexts.noReturn(name, "the app could not check it before its Return"));
  // For Grok Build, Cursor Agent and Gemini CLI, a read of the pane asked
  // for during that snapshot's await (the watch's) is waited for too, so an ordinary prompt gets its Return; one that
  // failed, crossed a reconnect or is still out after it still takes none. Codex's path does not wait here.
  if (screen !== null && screen.kind.toLowerCase() !== "codex") await screen.guard.settle();
  // The checks right before the Return, on the latest snapshot, nothing awaited in them.
  const returnChecks = (allowStaleDialog = false): void => {
    if (agyStaleFallback && agyPrePrompt !== null) {
      const staleBinding = agyStaleBlockBindingMismatch(site, expected, name, agyPrePrompt, true);
      if (staleBinding !== null) throw new Error(staleBinding);
    } else {
      if (!sameRun(expected, site)) throw new Error(guardTexts.noReturn(name, "it is not the one picked any more"));
      const after = mismatch(expected, site.pane(), site.agent());
      if (after !== null) throw new Error(guardTexts.noReturn(name, noReturnWhy[after]));
    }
    // A dialog or menu shown since the text went (the agent's or the pane's word) would take
    // this Return as its answer: none is pressed, now or later.
    if (!allowStaleDialog && (waitsForAnswer(site.agent()) || site.pane()?.agentStatus === "blocked")) {
      throw new Error(guardTexts.noReturn(name, `${name} is waiting for an answer now`));
    }
    // A hook review read since the text went takes no Return (nothing awaited before the key).
    if (screen !== null && !screen.guard.clear()) throw new Error(guardTexts.noReturn(name, screenNoReturnWhy(screen)));
    // A typed command's Return only at the prompt and with no Terminal input since its read.
    if (command !== undefined) {
      if (typedMoved()) throw new Error(typedCommandLeftText(typedAgentName(expected.kind), plan.text, true));
      if (expected.atPromptOnly === true && !atPrompt(site.pane(), site.agent())) throw new Error(guardTexts.noReturn(name, "it started working"));
      if (command.otherwise === "message" && !atPrompt(site.pane(), site.agent())) throw new Error(guardTexts.noReturn(name, "it is not at its prompt now"));
    }
  };
  // A typed command's box read back, the last await before its Return: exactly the command,
  // nothing joined to it. The checks below then run again on the latest snapshot with nothing awaited before the key.
  // The command is in the box by now: a refusal's line says so. It is read again while the
  // agent is still drawing it (at most typedReadBackReads reads), with every check before each read.
  if (command !== undefined) {
    const pause = command.pause ?? (() => new Promise<void>((resolve) => setTimeout(resolve, typedReadBackStepMs)));
    for (let reads = 1; ; reads += 1) {
      returnChecks();
      const seen = await command.shows(plan.text);
      if (seen === "shows") break;
      if (seen === "differs" || reads >= typedReadBackReads) throw new Error(typedCommandLeftText(typedAgentName(expected.kind), plan.text, typedMoved()));
      await pause();
    }
  }
  let allowStaleDialog = false;
  if (agyStaleFallback) {
    const afterScreen = await agyPreSendRead(site);
    if (!(await site.fresh())) throw new Error(guardTexts.noReturn(name, "the app could not check it before its Return"));
    if (agyPrePrompt !== null) {
      const staleBinding = agyStaleBlockBindingMismatch(site, expected, name, agyPrePrompt, true);
      if (staleBinding !== null) throw new Error(staleBinding);
    }
    const afterDraft = afterScreen === null ? null : agyStaleBlockBoxDraft(afterScreen, paneID);
    if (afterDraft === null || afterDraft.trim() === "") {
      const why =
        afterScreen !== null &&
        (showsAgyQuestion(matchPrompt(afterScreen, paneID, "agy")) || agySurvey(afterScreen, paneID) !== null || dialogShown(site.pane(), site.agent()))
          ? `${name} is waiting for an answer now`
          : `${name}'s screen did not show the message in its box before its Return`;
      throw new Error(guardTexts.noReturn(name, why));
    }
    allowStaleDialog = true;
  }
  returnChecks(allowStaleDialog);
  // A Codex command line's read from before, settled since the send stopped waiting for it, still came before this
  // Return (nothing awaited from here to the key).
  if (codexBeforeScreen === null && codexBefore !== null) codexBeforeScreen = codexBefore.now();
  const codexBeforeWord = codexBefore?.word() ?? (useStartScreen ? "beforeLate" : "beforeFailed");
  try {
    composerWrites.wrote(site.writer, paneID);
    await site.writer.agentKeys(paneID, [returnKey]);
  } catch (error) {
    if (!(error instanceof APIError)) throw new Error(guardTexts.returnUnconfirmed(name));
    // Herdr refused the Return: say so, and why when the pane shows it.
    const gone = (await site.fresh()) ? mismatch(expected, site.pane(), site.agent()) : null;
    throw new Error(gone === null ? guardTexts.returnRefused(name) : guardTexts.noReturn(name, noReturnWhy[gone]));
  }
  if (agyStaleFallback) {
    site.box?.sent(text, agySentRun, false);
  }
  if (codexCommand !== null && plan.kind === "typed") {
    const inputsAtReturn = site.inputGeneration?.();
    const onAnswer = codexCommand.answer;
    const read = codexCommand.read;
    const beforeScreen = codexBeforeScreen;
    const line = plan.text;
    const check = (): string | null => {
      if (!sameRun(expected, site)) return "run changed";
      if (mismatch(expected, site.pane(), site.agent()) !== null) return "pane changed";
      if (inputsAtReturn !== undefined && site.inputGeneration?.() !== inputsAtReturn) return "terminal input";
      return null;
    };
    after.commandAnswer = async () => {
      // A newer Send to the pane ended this read: it is settled by its id all the same (none, its word untold), so
      // its chip goes at its 30 s whether that newer Send is taken or refused.
      if (!isPaneSendCurrent(site.writer, paneID, sendGen)) return onAnswer({ kind: "none" }, "untold");
      let word: CommandAnswerWord = beforeScreen === null ? codexBeforeWord : "notFound";
      const answer = await readCodexCommandAnswer({
        command: line,
        beforeScreen,
        read,
        check,
        wait: (ms) => sleepAbortable(site.writer, paneID, sendGen, ms),
        superseded: () => !isPaneSendCurrent(site.writer, paneID, sendGen),
        missed: (why) => {
          if (beforeScreen !== null) word = why;
        },
        ...(site.agyCleared === undefined ? {} : { cleared: () => site.agyCleared!() }),
      });
      if (answer === null || !isPaneSendCurrent(site.writer, paneID, sendGen)) onAnswer({ kind: "none" }, "untold");
      else onAnswer(answer, answer.kind === "none" ? word : "shown");
    };
  }
  if (!agyStaleFallback && site.commandAnswer !== undefined && expected.isAgent && agyKind) {
    const inputsAtReturn = site.inputGeneration?.();
    const onAnswer = site.commandAnswer;
    const beforeScreen = agyBeforeScreen;
    const read =
      site.commandRead ??
      (async (): Promise<string> => {
        const screen = await site.agyScreen?.();
        if (screen == null) throw new Error("unread");
        return screen;
      });
    const wait =
      site.agyPause !== undefined
        ? async (): Promise<void> => {
            if (isPaneSendCurrent(site.writer, paneID, sendGen)) await site.agyPause!();
          }
        : (ms: number): Promise<void> => sleepAbortable(site.writer, paneID, sendGen, ms);
    const check = (): string | null => {
      if (!sameRun(expected, site)) return "run changed";
      if (mismatch(expected, site.pane(), site.agent()) !== null) return "pane changed";
      if (inputsAtReturn !== undefined && site.inputGeneration?.() !== inputsAtReturn) return "terminal input";
      return null;
    };
    const escCheck = (): string | null => {
      const base = check();
      if (base !== null) return base;
      const nowPane = site.pane();
      if (nowPane === null || !agyAskingPane(nowPane, site.agent())) return agyViewOpenText;
      return null;
    };
    after.commandAnswer = async () => {
      // Ended by a newer Send to the pane: settled by its id all the same (none).
      if (!isPaneSendCurrent(site.writer, paneID, sendGen)) return onAnswer({ kind: "none" });
      const answer = await readAgyCommandAnswer({
        command: text.trim(),
        beforeScreen,
        read,
        pressEsc: async () => {
          composerWrites.wrote(site.writer, paneID);
          await site.writer.agentKeys(paneID, [cursorKeys.escape]);
        },
        check,
        escCheck,
        wait,
        ...(site.agyNow === undefined ? {} : { now: site.agyNow }),
        superseded: () => !isPaneSendCurrent(site.writer, paneID, sendGen),
        isQuestion: (screen) => showsAgyQuestion(matchPrompt(screen, paneID, "agy")),
        escGuard: (work) =>
          inPaneTurnQuiet(site.writer, paneID, async () => {
            if (!isPaneSendCurrent(site.writer, paneID, sendGen)) return false;
            await work();
            return true;
          }),
        ...(site.agyNoteScreen === undefined ? {} : { noteScreen: site.agyNoteScreen }),
        ...(site.agyCleared === undefined ? {} : { cleared: () => site.agyCleared!() }),
      });
      onAnswer(answer !== null && isPaneSendCurrent(site.writer, paneID, sendGen) ? answer : { kind: "none" });
    };
  }
}

/**
 * A Send as the page gets it (IPC.paneSend): answered once its keys and Return went. A send with no check after it
 * answers when it ends (its failure is the answer, with its note); a picture message to Claude Code answers at its
 * Return with the id of the check that runs on (`checks`), so the composer empties then. A check never fails the
 * Send: an error in it reads as unknown.
 */
export async function sendWithReceipt(checks: SendChecks, send: (follow: Pick<SendSite, "typed" | "checked" | "stopped">) => Promise<void>): Promise<SendReceipt> {
  let typedNow: () => void = () => undefined;
  const typed = new Promise<"typed">((resolve) => {
    typedNow = () => resolve("typed");
  });
  let outcome: SendCheck = "unknown";
  let stopped = false;
  const sending = send({
    typed: typedNow,
    checked: (found) => {
      outcome = found;
    },
    stopped: () => stopped,
  });
  const first = await Promise.race([sending.then(() => "done" as const), typed]);
  if (first === "done") return { check: null };
  return {
    check: checks.open(
      sending.then((): SendCheck => outcome, (): SendCheck => "unknown"),
      () => {
        stopped = true;
      },
    ),
  };
}

/**
 * The checks that follow a Send's Return, by id until the page asks for one (once). One that ended is kept a minute
 * (a page that went never asks), and at most `kept` at a time.
 */
export class SendChecks {
  static readonly kept = 64;
  static readonly keptMs = 60_000;
  private serial = 0;
  private readonly checks = new Map<string, Promise<SendCheck>>();
  /** Per check still running, what stops its record reads (the page ended it); gone once it answered. */
  private readonly stops = new Map<string, () => void>();
  /** Per settled check, its expiry timer so `take`, `end`, cap eviction, and `clear` never leak timers. */
  private readonly timers = new Map<string, ReturnType<typeof setTimeout>>();

  static isId(id: string): boolean {
    return /^check-[0-9]{1,15}$/.test(id);
  }

  private clearTimer(id: string): void {
    const timer = this.timers.get(id);
    if (timer !== undefined) {
      clearTimeout(timer);
      this.timers.delete(id);
    }
  }

  open(outcome: Promise<SendCheck>, stop?: () => void): string {
    this.serial += 1;
    const id = `check-${this.serial}`;
    this.checks.set(id, outcome);
    if (stop !== undefined) this.stops.set(id, stop);
    for (const oldest of this.checks.keys()) {
      if (this.checks.size <= SendChecks.kept) break;
      this.checks.delete(oldest);
      this.clearTimer(oldest);
      const evictedStop = this.stops.get(oldest);
      this.stops.delete(oldest);
      evictedStop?.();
    }
    void outcome.then(() => {
      this.stops.delete(id);
      if (!this.checks.has(id)) return;
      const timer = setTimeout(() => {
        this.timers.delete(id);
        this.checks.delete(id);
      }, SendChecks.keptMs);
      timer.unref?.();
      this.timers.set(id, timer);
    });
    return id;
  }

  /** The page is done with check `id` (its bubble settled, put back or dismissed, its pane gone): its record reads stop. */
  end(id: string): void {
    const stop = this.stops.get(id);
    this.stops.delete(id);
    this.clearTimer(id);
    this.checks.delete(id);
    stop?.();
  }

  /** Stops all pending checks and clears all retained outcomes and expiry timers (disconnect / shutdown). */
  clear(): void {
    for (const stop of this.stops.values()) stop();
    this.stops.clear();
    for (const timer of this.timers.values()) clearTimeout(timer);
    this.timers.clear();
    this.checks.clear();
  }

  /** The outcome for `id` (waiting for it), once; null when none is kept. */
  async take(id: string): Promise<SendCheck | null> {
    const outcome = this.checks.get(id);
    if (outcome === undefined) return null;
    this.checks.delete(id);
    this.clearTimer(id);
    return outcome;
  }
}

/** At most this many reads of the record for one send, the check's and the watch's together (one a second to the bound). */
export const recordWatchReads = Math.ceil(sendProofBoundMs / recordProofGapMs);

/** One send's reads of Claude Code's record (recordWatch). */
interface RecordWatch {
  /** One read: true when the record shows the message and the pane's binding still held after the read. */
  readonly proof: () => Promise<boolean>;
  /** Reads may go on: none ended it (a changed binding, the page's stop), the count and the deadline not spent. */
  readonly open: () => boolean;
}

/**
 * The reads of `record` past `from` (its end right before the write) for `sent`, sent to `session`: at most
 * recordWatchReads in all (the check's and the watch's), none starting at or past `by` on `clock`, none once the page
 * stopped the check (`stopped`). The pane's binding (`live`) is asked before each read and again after it: changed,
 * the reads end and that read's answer is never taken. A `from` that could not be read proves nothing.
 */
function recordWatch(
  record: QueueRecord,
  from: number | null,
  sent: string,
  session: string,
  by: number,
  clock: () => number,
  live: () => boolean,
  stopped: () => boolean,
): RecordWatch {
  let reads = 0;
  let ended = from === null;
  const open = (): boolean => {
    if (!ended && (stopped() || !live() || reads >= recordWatchReads || clock() >= by)) ended = true;
    return !ended;
  };
  const proof = async (): Promise<boolean> => {
    if (!open() || from === null) return false;
    reads += 1;
    const lines = await record.since(from).catch(() => null);
    if (stopped() || !live()) {
      ended = true;
      return false;
    }
    return lines !== null && recordShows(lines, sent, session) !== null;
  };
  return { proof, open };
}

/**
 * The pane's binding a record answer is taken under: the machine's entry still this Send's, the run and connection
 * it was written on, the pane there with the same terminal, agent and session (mismatch). Asked after every read.
 */
function recordLive(site: SendSite, expected: SendBinding, box: SendBox): () => boolean {
  const connection = site.run?.()?.connection ?? null;
  return () =>
    (box.machine?.() ?? true) &&
    sameRun(expected, site) &&
    (site.run?.()?.connection ?? null) === connection &&
    mismatch(expected, site.pane(), site.agent()) === null;
}

/**
 * After a check that ended unknown, Claude Code's record is read once a second (recordProofGapMs) while the send's
 * reads may go on (`watch.open`: its count, the deadline `by`, its binding and the page's stop): `taken` once it
 * shows the message, `unknown` when the reads end. No key, no screen read: only the record.
 */
async function watchRecord(site: ClaudeBoxSite, watch: RecordWatch, by: number): Promise<SendCheck> {
  const clock = site.now === undefined ? steadyNow : () => site.now!();
  while (watch.open()) {
    await site.wait(Math.min(recordProofGapMs, Math.max(0, by - clock())));
    if (await watch.proof()) return "taken";
  }
  return "unknown";
}

/**
 * A held pick's screen (SendBinding.readsScreen) lets its text go: no question any reader knows on it for `kind`
 * (matchPrompt, "Switch model?" included), and `kind`'s own input box empty at its bottom (showsInputPrompt).
 */
export function pickScreenClear(screen: string, paneID: string, kind: string): boolean {
  return matchPrompt(screen, paneID, kind).type !== "matched" && showsInputPrompt(screen, kind);
}

/** A typed model pick on an Antigravity pane whose last read before the write shows text in its box. */
export const agyPickDraftText = "Not sent: Antigravity CLI's box has text in it. Send or clear it, then pick again.";

/** Shown when the pre-send screen read for an idle or done Antigravity CLI pane did not answer in time. */
export const agyScreenUnreadText = "Not sent: the app could not read the agent's screen in time. The text is kept, send it again.";

/** Pause between Antigravity CLI post-Return / post-Esc reads (matches model pick's openCodeSettleMs). */
export const agyCommandAnswerPauseMs = 250;
/** Wall-clock bound for finding a command answer, including time at the read gate. */
export const commandAnswerDeadlineMs = 10_000;
/** Reads after one Esc to confirm an open view closed (1 read when already closed, at most 2 if still drawing). */
export const agyViewCloseReads = 2;

/** `canStart` is also checked when a queued read reaches the pane gate; `lines`, the rows read (absent: promptReadLines). */
type CommandRead = (canStart?: () => boolean, lines?: number) => Promise<string>;

/**
 * The rows a Codex command's reads after its Return take: the read before the line's promptReadLines (40), whose rows
 * must show again right above the command row (codexCommandAnswer's join), and 80 more for the command row, its
 * answer and the blank rows around it (a 56-column `/status` is 29 rows; this leaves room for one wrapped almost
 * three times as tall). The read before the line stays at promptReadLines.
 */
export const codexAnswerReadLines = 120;

/** Tracks whether a single send has already pressed Esc across its pre-send stages (at most one Esc per send). */
export interface AgyEscBudget {
  used: boolean;
}

const defaultAgyPause = (): Promise<void> => new Promise((resolve) => setTimeout(resolve, agyCommandAnswerPauseMs));

/**
 * If `initial` shows an open Antigravity CLI view (both marks present):
 * - while a turn runs (`kind === "running"`): presses no Esc and refuses with `agyViewOpenText`;
 * - when idle (`kind === "idle"`): presses Esc once (guarded by `budget` and `check`), reads again, and reports
 *   whether the view closed. Never presses Esc on any screen without both marks; never presses more than one Esc
 *   per `budget`.
 */
export async function dismissAgyViewIfOpen(
  initial: string,
  read: () => Promise<string | null>,
  pressEsc: () => Promise<void>,
  check: () => string | null,
  pause: () => Promise<void> = defaultAgyPause,
  budget?: AgyEscBudget,
): Promise<{ readonly closed: boolean; readonly screen: string | null; readonly pressedEsc: boolean; readonly refused?: string }> {
  const view = readAgyView(initial);
  if (view === null) return { closed: true, screen: initial, pressedEsc: false };
  if (view.kind === "running") return { closed: false, screen: initial, pressedEsc: false, refused: agyViewOpenText };
  if (budget?.used === true) return { closed: false, screen: initial, pressedEsc: false, refused: agyViewOpenText };
  const why = check();
  if (why !== null) return { closed: false, screen: initial, pressedEsc: false, refused: why };
  if (budget !== undefined) budget.used = true;
  try {
    await pressEsc();
  } catch {
    return { closed: false, screen: initial, pressedEsc: true, refused: agyViewOpenText };
  }
  let last: string | null = null;
  for (let attempt = 0; attempt < agyViewCloseReads; attempt += 1) {
    if (attempt > 0) await pause();
    try {
      last = await read();
    } catch {
      last = null;
    }
    if (last !== null && readAgyView(last) === null && !agyViewHintRow(last)) {
      return { closed: true, screen: last, pressedEsc: true };
    }
  }
  return { closed: false, screen: last, pressedEsc: true, refused: agyViewOpenText };
}

/**
 * The tell of a `/clear` sent from the box, made from the reads of the pane's screen after its Return (Antigravity
 * CLI's and Codex's answer reads; nothing is read for it): only for a command line that is exactly `/clear`
 * (whitespace aside) with a `cleared` to tell, the first read that shows the CLI's cleared start screen (`isCleared`)
 * with `check` still clear after it tells it, once. A failure telling it is contained: the answer is read and handled
 * as for any command.
 */
function clearTeller(
  command: string,
  isCleared: (screen: string) => boolean,
  cleared: (() => void) | undefined,
): (screen: string, check: () => string | null) => void {
  let pending = cleared !== undefined && command.trim() === "/clear";
  return (screen, check) => {
    if (!pending || !isCleared(screen) || check() !== null) return;
    pending = false;
    try {
      cleared!();
    } catch {
      // Not shown cleared; nothing else changes.
    }
  };
}

/**
 * Reads Antigravity CLI's screen after a slash command's Return (10 s, with `agyCommandAnswerPauseMs` after each reply,
 * ending on a newer send or a question on screen):
 * (a) an open view while idle -> captures its rows, presses Esc once (guarded by `escCheck` and `escGuard`), and
 *     checks that the hint row is gone, with a separate 10 s budget; a running view is left open.
 * (b) a new `> <command>` + `⎿` result above the box (same window as `beforeScreen`) -> returns its text;
 * (c) neither within the bound, question shown, or uncertain attribution -> returns `{ kind: "none" }`.
 * Returns `null` when superseded by a newer send (dropped, zero Esc).
 * For a command that is exactly `/clear`, the first of these reads that shows the CLI's cleared start screen
 * (agyClearedScreen), with `check` still clear after it, tells `cleared` once; the reads and the answer go on as for
 * any other command (the same reads, the same bound).
 */
export async function readAgyCommandAnswer(options: {
  readonly command: string;
  readonly beforeScreen: string | null;
  readonly read: CommandRead;
  readonly pressEsc: () => Promise<void>;
  readonly check: () => string | null;
  readonly escCheck?: () => string | null;
  readonly pause?: () => Promise<void>;
  readonly wait?: (ms: number) => Promise<void>;
  readonly now?: () => number;
  readonly maxReads?: number;
  readonly superseded?: () => boolean;
  readonly isQuestion?: (screen: string) => boolean;
  readonly escGuard?: (work: () => Promise<void>) => Promise<boolean>;
  readonly noteScreen?: (screen: string) => void;
  readonly cleared?: () => void;
}): Promise<AgyCommandAnswer | null> {
  const now = options.now ?? Date.now;
  const superseded = options.superseded ?? (() => false);
  const escCheck = options.escCheck ?? options.check;
  const isQuestion = options.isQuestion ?? ((screen: string) => showsAgyQuestion(matchPrompt(screen, "", "agy")));
  const deadline = now() + commandAnswerDeadlineMs;
  const tellClear = clearTeller(options.command, agyClearedScreen, options.cleared);
  const waitStep = async (deadline: number): Promise<void> => {
    const remaining = deadline - now();
    if (remaining <= 0 || superseded()) return;
    if (options.wait !== undefined) {
      await options.wait(Math.min(agyCommandAnswerPauseMs, remaining));
    } else if (options.pause !== undefined) {
      await options.pause();
    } else {
      await new Promise<void>((resolve) => setTimeout(resolve, Math.min(agyCommandAnswerPauseMs, remaining)));
    }
  };
  for (let attempt = 0; ; attempt += 1) {
    if (options.maxReads !== undefined && attempt >= options.maxReads) break;
    if (now() >= deadline) break;
    if (attempt > 0) await waitStep(deadline);
    if (superseded()) return null;
    if (options.check() !== null) return { kind: "none" };
    const screen = await commandStepWithin(deadline, now, () => options.read(() => now() < deadline && !superseded()));
    if (superseded()) return null;
    if (now() >= deadline) break;
    if (screen === null) continue;
    options.noteScreen?.(screen);
    if (isQuestion(screen)) return { kind: "none" };
    tellClear(screen, options.check);
    const view = readAgyView(screen);
    if (view !== null) {
      if (options.check() !== null) return { kind: "none" };
      if (view.kind === "running") {
        return { kind: "view", text: view.text, stillOpen: true };
      }
      const closeDeadline = now() + agyPreSendReadMs;
      let pressed = false;
      const runEsc = async (): Promise<void> => {
        if (now() >= closeDeadline || superseded() || escCheck() !== null) return;
        await options.pressEsc();
        pressed = true;
      };
      const ran = await commandStepWithin(closeDeadline, now, async () => {
        if (options.escGuard !== undefined) return options.escGuard(runEsc);
        await runEsc();
        return true;
      });
      if (ran === false || superseded()) return null;
      if (ran === null || !pressed) {
        return { kind: "view", text: view.text, stillOpen: true };
      }
      for (let closeAttempt = 0; closeAttempt < agyViewCloseReads; closeAttempt += 1) {
        if (closeAttempt > 0) {
          await waitStep(closeDeadline);
          if (superseded()) return null;
        }
        const next = await commandStepWithin(closeDeadline, now, () => options.read(() => now() < closeDeadline && !superseded()));
        if (superseded()) return null;
        if (next !== null) options.noteScreen?.(next);
        if (next !== null && readAgyView(next) === null && !agyViewHintRow(next)) {
          return { kind: "view", text: view.text, stillOpen: false };
        }
      }
      return { kind: "view", text: view.text, stillOpen: true };
    }
    const inline = options.beforeScreen === null ? null : newAgyCommandResult(options.beforeScreen, screen, options.command);
    if (inline !== null) {
      if (options.check() !== null) return { kind: "none" };
      return { kind: "inline", text: inline };
    }
  }
  return superseded() ? null : { kind: "none" };
}

/** A command line from the box to a Codex pane whose answer is read: the site's reader and the page's ear; else null. */
function codexCommandLine(
  site: SendSite,
  expected: SendBinding,
  early: SendPlan,
  command: TypedCommand | undefined,
): { readonly read: CommandRead; readonly answer: (answer: AgyCommandAnswer, word?: CommandAnswerWord) => void } | null {
  if (command !== undefined || early.kind !== "typed" || !expected.isAgent || expected.kind?.toLowerCase() !== "codex") return null;
  const read = site.commandRead;
  const answer = site.commandAnswer;
  if (read === undefined || answer === undefined) return null;
  return { read: (canStart, lines) => read.call(site, canStart, lines), answer: (found, word) => answer.call(site, found, word) };
}

/**
 * The read of a Codex pane made for a command line before it is typed, begun at once. `settled` waits for it at most
 * until `deadline` (agySendReadMs from the send's start): its text when it settled by then, else null (the send goes
 * on). `now` is its text once it settled, whenever that was (taken right before the Return: a read that came before
 * the Return was made before the command row), or null; `word`, why there is none (failed, or still out: late).
 */
function startCodexBeforeRead(
  read: () => Promise<string>,
  deadline: number,
): { settled(): Promise<string | null>; now(): string | null; word(): "beforeFailed" | "beforeLate" } {
  let state: { readonly kind: "out" } | { readonly kind: "failed" } | { readonly kind: "read"; readonly text: string } = { kind: "out" };
  const screen = read().then(
    (text): string | null => {
      state = { kind: "read", text };
      return text;
    },
    (): string | null => {
      state = { kind: "failed" };
      return null;
    },
  );
  return {
    settled: async () => {
      let timer: ReturnType<typeof setTimeout> | undefined;
      const late = new Promise<null>((resolve) => {
        timer = setTimeout(() => resolve(null), Math.max(0, deadline - Date.now()));
      });
      try {
        return await Promise.race([screen, late]);
      } finally {
        clearTimeout(timer);
      }
    },
    now: () => (state.kind === "read" ? state.text : null),
    word: () => (state.kind === "failed" ? "beforeFailed" : "beforeLate"),
  };
}

const codexBannerTitleWithPrerelease = /^ +>_ OpenAI Codex \(v\d+(?:\.\d+)+(?:-[A-Za-z0-9][A-Za-z0-9.-]*)?(?:\+[A-Za-z0-9][A-Za-z0-9.-]*)?\)$/u;
const codexNotStatusWords = ["esc to interrupt", "esc to cancel", "enter to confirm"];
const isCodexLogoLine = (row: string): boolean => /^[ \u{2800}-\u{28FF}]*$/u.test(row) && /[\u{2800}-\u{28FF}]/u.test(row);
const isEmptyCodexBoxLine = (row: string): boolean => row === "\u{203A}" || codexPlaceholders.some((p) => row === `\u{203A} ${p}`);

function codexRowsSay(rows: readonly string[], words: string): boolean {
  const parts = rows.map((row) => trimWhitespace(row).toLowerCase());
  return [parts.join(" "), parts.join("")].some((joined) => joined.replace(/\s+/gu, " ").includes(words));
}

function isCodexFolderContinuation(trimmed: string, prevRow: string, prevTrimmed: string, bannerWidth: number): boolean {
  if (!/\s/u.test(trimmed)) return true;
  if (
    trimmed.includes("\t") ||
    trimmed.includes("  ") ||
    trimmed.includes(": ") ||
    trimmed.includes("\u{2022}") ||
    trimmed.includes("\u{B7}") ||
    trimmed.startsWith("\u{2514}") ||
    trimmed.startsWith("\u{26A0}") ||
    /[.!?]$/u.test(trimmed)
  ) {
    return false;
  }
  const lower = trimmed.toLowerCase();
  if (codexNotStatusWords.some((words) => lower.includes(words))) return false;
  // Require wrap evidence on the preceding folder row so same-indent prose after a short path is rejected.
  return (prevTrimmed.length > 1 && prevTrimmed.endsWith("/")) || trimmed.startsWith("/") || prevRow.length >= bannerWidth;
}

/**
 * Matches Codex's cleared start screen, extending `codexClearedScreen` to also accept prerelease version suffixes
 * (e.g. `v0.172.0-alpha.1`, `v0.172.0-rc.1`) and wrapped folder paths containing spaces (while still rejecting prose
 * or notices such as `"Notice: settings were reloaded."` or `"Waiting for approval"`). Mirrors
 * `CodexCommandAnswer.clearedScreen` in HerdrKit.
 */
export function codexClearedScreenMatch(text: string): boolean {
  if (codexClearedScreen(text)) return true;
  const rows = readRows(text).map((row) => withoutEscapes(row).replace(/\u{00A0}/gu, " ").replace(/\s+$/u, ""));
  const blank = (row: string): boolean => trimWhitespace(row) === "";
  const margin = (row: string): boolean => row !== "" && row[0] !== " ";
  while (rows.length > 0 && blank(rows.at(-1)!)) rows.pop();
  let top = rows.length;
  while (top > 0 && !blank(rows[top - 1]!) && !margin(rows[top - 1]!)) top -= 1;
  const status = rows.slice(top);
  if (status.length === 0 || status.length > codexClearedStatusRows || !codexRowsSay(status, " \u{B7} ")) return false;
  if (codexNotStatusWords.some((words) => codexRowsSay(status, words))) return false;
  const box = top - 2;
  if (box < 0 || !blank(rows[top - 1]!) || !isEmptyCodexBoxLine(rows[box]!)) return false;
  const above = rows.slice(0, box);
  let at = 0;
  while (at < above.length && blank(above[at]!)) at += 1;
  const banner = at < above.length && codexBannerTitleWithPrerelease.test(above[at]!);
  if (banner) {
    const bannerWidth = above[at]!.length;
    at += 1;
    const folder = above[at];
    if (folder !== undefined && !blank(folder)) {
      const path = trimWhitespace(folder);
      if (margin(folder) || !(path.startsWith("/") || path.startsWith("~"))) return false;
      const indent = /^ */u.exec(folder)![0].length;
      let prevRow = folder;
      let prevTrimmed = path;
      at += 1;
      for (let taken = 1; taken < codexClearedFolderRows && at < above.length; taken += 1) {
        const row = above[at]!;
        const trimmed = trimWhitespace(row);
        if (blank(row) || /^ */u.exec(row)![0].length !== indent || !isCodexFolderContinuation(trimmed, prevRow, prevTrimmed, bannerWidth)) break;
        prevRow = row;
        prevTrimmed = trimmed;
        at += 1;
      }
    }
    while (at < above.length && blank(above[at]!)) at += 1;
  }
  const logoStart = at;
  while (at < above.length && isCodexLogoLine(above[at]!)) at += 1;
  const logo = at - logoStart;
  if (logo > codexClearedLogoRows || (!banner && logo === 0)) return false;
  return above.slice(at).every(blank);
}

/**
 * Reads a Codex pane after a slash command's Return for what it printed (codexCommandAnswer), with the Antigravity CLI
 * answer's bound and pause after each reply, each read `codexAnswerReadLines` rows. Presses nothing. The answer's rows
 * as an `inline` answer; `none` when there is no read from before the line (except `/clear` with a `cleared` callback),
 * the pane or its run changed, the Terminal had input since the Return, or no read showed one (a list or a picker open,
 * a turn running, the rows scrolled away, the command row not joined to the read before), its word told to `missed`
 * (runChanged, paneChanged, terminalInput; unread when no read answered, else notFound); null once a newer Send to the
 * pane began (dropped).
 * For a command that is exactly `/clear`, the first of these reads that shows Codex's cleared start screen
 * (`codexClearedScreenMatch`), with `check` still clear after it, tells `cleared` once (clearTeller) and returns
 * `{ kind: "none" }` immediately instead of continuing to poll for the rest of the deadline.
 */
export async function readCodexCommandAnswer(options: {
  readonly command: string;
  readonly beforeScreen: string | null;
  readonly read: CommandRead;
  readonly check: () => string | null;
  readonly wait: (ms: number) => Promise<void>;
  readonly superseded?: () => boolean;
  readonly now?: () => number;
  readonly missed?: (word: CommandAnswerWord) => void;
  readonly cleared?: () => void;
}): Promise<AgyCommandAnswer | null> {
  const superseded = options.superseded ?? (() => false);
  const now = options.now ?? Date.now;
  const isClear = options.command.trim() === "/clear";
  const tellClear = clearTeller(options.command, codexClearedScreenMatch, options.cleared);
  const none: AgyCommandAnswer = { kind: "none" };
  const changed = (why: string): AgyCommandAnswer => {
    options.missed?.(why === "run changed" ? "runChanged" : why === "terminal input" ? "terminalInput" : "paneChanged");
    return none;
  };
  if (options.beforeScreen === null && !(isClear && options.cleared !== undefined)) return superseded() ? null : none;
  const deadline = now() + commandAnswerDeadlineMs;
  let answered = false;
  for (;;) {
    if (superseded()) return null;
    if (now() >= deadline) break;
    const why = options.check();
    if (why !== null) return changed(why);
    const screen = await commandStepWithin(deadline, now, () => options.read(() => now() < deadline && !superseded(), codexAnswerReadLines));
    if (superseded()) return null;
    if (screen !== null) {
      answered = true;
      if (isClear && codexClearedScreenMatch(screen) && options.check() === null) {
        tellClear(screen, options.check);
        return none;
      }
      tellClear(screen, options.check);
    }
    const text = screen === null || options.beforeScreen === null ? null : codexCommandAnswer(options.beforeScreen, screen, options.command);
    if (text !== null) {
      const after = options.check();
      return after === null ? { kind: "inline", text } : changed(after);
    }
    const remaining = deadline - now();
    if (remaining <= 0) break;
    await options.wait(Math.min(agyCommandAnswerPauseMs, remaining));
  }
  if (superseded()) return null;
  options.missed?.(answered ? "notFound" : "unread");
  return none;
}

/** Bounds the result wait without cancelling the underlying transport request or releasing its pane turn early. */
async function commandStepWithin<T>(deadline: number, now: () => number, work: () => Promise<T>): Promise<T | null> {
  const remaining = deadline - now();
  if (remaining <= 0) return null;
  let timer: ReturnType<typeof setTimeout> | undefined;
  const late = new Promise<null>((resolve) => {
    timer = setTimeout(() => resolve(null), remaining);
  });
  try {
    const result = await Promise.race([work(), late]);
    return now() < deadline ? result : null;
  } catch {
    return null;
  } finally {
    clearTimeout(timer);
  }
}

const agyStaleBlockCodes: ReadonlySet<string> = new Set(["agent_blocked", "agent_input_pending"]);

function isAgyStaleBlockCode(code: string): boolean {
  return agyStaleBlockCodes.has(code);
}

/**
 * Returns the parsed input box draft when a fresh screen read proves Antigravity CLI is at a clean
 * idle input box with no open view, close-hint row, feedback survey, or active question/approval prompt;
 * returns null otherwise.
 */
function agyStaleBlockBoxDraft(screen: string, paneID: string): string | null {
  if (readAgyView(screen) !== null || agyViewHintRow(screen)) return null;
  if (agySurvey(screen, paneID) !== null) return null;
  const reading = matchPrompt(screen, paneID, "agy");
  if (reading.type === "matched" || showsAgyQuestion(reading)) return null;
  return agyBoxDraft(screen);
}

interface AgyPrePromptBinding {
  readonly run: { readonly connection: number; readonly arrival: number } | null;
  readonly terminalID: string;
  readonly session: string | null;
}

/**
 * Checks that the pane's run, connection, terminal, agent kind, and session still match
 * what `agent.prompt` targeted; returns the refusal reason when anything changed, or null.
 */
function agyStaleBlockBindingMismatch(
  site: SendSite,
  expected: SendBinding,
  name: string,
  before: AgyPrePromptBinding,
  forReturn: boolean,
): string | null {
  const fail = (pre: string, why: string): string => (forReturn ? guardTexts.noReturn(name, why) : pre);
  if (!sameRun(expected, site)) return fail(runChangedText(expected), "it is not the one picked any more");
  if (before.run !== null) {
    const nowRun = site.run?.() ?? null;
    if (nowRun === null || nowRun.connection !== before.run.connection || nowRun.arrival !== before.run.arrival) {
      return fail(runChangedText(expected), "it is not the one picked any more");
    }
  }
  const found = mismatch(expected, site.pane(), site.agent());
  if (found !== null) {
    return fail(refusalFor(found, found === "sessionUnknown" ? name : displayName(name)), noReturnWhy[found]);
  }
  const nowPane = site.pane();
  const nowAgent = site.agent();
  if (before.terminalID !== "" && nowPane !== null && nowPane.terminalID !== before.terminalID) {
    return fail(guardTexts.otherProgram, noReturnWhy.otherProgram);
  }
  if (agentKind(nowAgent, nowPane) !== "agy") {
    return fail(guardTexts.changedAgent, noReturnWhy.changedAgent);
  }
  const nowSession = agentSession(nowAgent);
  if (nowSession !== before.session) {
    if (before.session !== null && nowSession === null) {
      return fail(guardTexts.unchecked(name), noReturnWhy.sessionUnknown);
    }
    return fail(guardTexts.changedAgent, noReturnWhy.changedAgent);
  }
  return null;
}

/**
 * Handles an ordinary Antigravity CLI `agent.prompt` refusal (`agent_blocked` or `agent_input_pending`):
 * re-reads the pane screen within the bounded pre-send window, re-checks a fresh snapshot and the pane's
 * binding/connection/terminal/session, and returns a bracketed-paste SendPlan ONLY when the fresh screen
 * proves `agy` is at a clean idle input box with zero open view, survey, or question. Otherwise throws
 * cleanly with zero keys sent.
 */
async function agyStaleBlockFallback(
  site: SendSite,
  paneID: string,
  text: string,
  expected: SendBinding,
  name: string,
  before: AgyPrePromptBinding,
  error: APIError,
): Promise<{ readonly kind: "input"; readonly text: string; readonly keys: readonly string[] }> {
  if (site.agyScreen === undefined) throw new Error(promptRefusal(error));
  const seen = await agyPreSendRead(site);
  let checked = false;
  try {
    checked = await site.fresh();
  } catch {
    checked = false;
  }
  if (!checked) throw new Error(guardTexts.unchecked(name));
  const bindingRefusal = agyStaleBlockBindingMismatch(site, expected, name, before, false);
  if (bindingRefusal !== null) throw new Error(bindingRefusal);
  if (seen === null || agyStaleBlockBoxDraft(seen, paneID) !== "") {
    throw new Error(promptRefusal(error));
  }
  const framed = payload(text, true);
  if (!framed.ok) throw new Error(refusalText(framed.refusal, "paste"));
  return { kind: "input", text: framed.text, keys: [returnKey] };
}

/**
 * A Send's pre-send read of an idle or done agy pane (SendSite.agyScreen): waits up to agyPreSendReadMs (its turn at
 * the pane's read gate included). If the first read fails outright before the bound expires, makes one more read within
 * the same bound, never running two reads at once. Returns the screen text, or null when there is no reader, the read
 * timed out, or both attempts failed.
 */
async function agyPreSendRead(site: SendSite): Promise<string | null> {
  if (site.agyScreen === undefined) return null;
  let timedOut = false;
  let timer: ReturnType<typeof setTimeout> | undefined;
  const late = new Promise<"late">((resolve) => {
    timer = setTimeout(() => {
      timedOut = true;
      resolve("late");
    }, agyPreSendReadMs);
  });
  try {
    for (let attempt = 0; attempt < 2; attempt += 1) {
      if (timedOut) return null;
      let pending: Promise<string | null>;
      try {
        pending = site.agyScreen();
      } catch {
        continue;
      }
      const outcome = await Promise.race([
        pending.then(
          (screen): { readonly kind: "ok"; readonly screen: string | null } => ({ kind: "ok", screen }),
          (): { readonly kind: "ok"; readonly screen: null } => ({ kind: "ok", screen: null }),
        ),
        late,
      ]);
      if (outcome === "late" || timedOut) return null;
      if (outcome.screen !== null) return outcome.screen;
    }
    return null;
  } finally {
    clearTimeout(timer);
  }
}

/**
 * A working agy pane's open-view check: its screen, or null when there is no reader, the read failed,
 * or it did not answer within agySendReadMs.
 */
async function agyRead(site: SendSite): Promise<string | null> {
  if (site.agyScreen === undefined) return null;
  let timer: ReturnType<typeof setTimeout> | undefined;
  const late = new Promise<null>((resolve) => {
    timer = setTimeout(() => resolve(null), agySendReadMs);
  });
  try {
    return await Promise.race([site.agyScreen().catch(() => null), late]);
  } finally {
    clearTimeout(timer);
  }
}

/** Why no Return went after the text (guardTexts.noReturn). */
export const hookReviewWhy = "Codex is asking whether to trust Herdr's hook in its terminal";

/** The note for a Send the start-screen check refused (Codex's names the hook review; the others name the screen). */
function screenRefusal(screen: { readonly guard: StartScreenGuard; readonly kind: string }): string {
  return startScreenNotSent(screen.kind, screen.guard.shown?.() ?? null);
}

/**
 * Why no Return went after the text, for a start screen read since the text went: Codex's hook review
 * (hookReviewWhy); for Grok Build, Cursor Agent and Gemini CLI (their text and its Return are two writes), the question the
 * newest read showed, or that it could not be checked.
 */
function screenNoReturnWhy(screen: { readonly guard: StartScreenGuard; readonly kind: string }): string {
  if (screen.kind.toLowerCase() === "codex") return hookReviewWhy;
  return startScreenWhy(screen.kind, screen.guard.shown?.() ?? null);
}

/**
 * The hook review's check for this Send, by the snapshot just checked: an agent
 * Send to a pane running a kind whose start screen is read (Codex, Grok Build, Cursor Agent,
 * Gemini CLI) with no session Herdr names, where the site reads screens. Null: no check.
 */
function startScreenGuard(site: SendSite, expected: SendBinding): { readonly guard: StartScreenGuard; readonly kind: string; readonly terminalID: string } | null {
  if (site.startScreen === undefined || !expected.isAgent) return null;
  const pane = site.pane();
  const agent = site.agent();
  const kind = agentKind(agent, pane);
  if (pane === null || kind === null || !startScreenKinds.has(kind.toLowerCase()) || agentSession(agent) !== null) return null;
  return { guard: site.startScreen(), kind, terminalID: pane.terminalID };
}

/**
 * As the Swift app's CompanionInboxStore.confirm: after Herdr took a prompt that carries pictures,
 * Claude's box is read on a steady clock (claude-box.ts afterPrompt), beside Claude Code's own record when the
 * session is known (`proof`), and its one corrective Return goes only once every picture shows as a chip new
 * since the write, Claude idle, the binding holding and the run known (checked again on a fresh snapshot right
 * before the key). The outcome is the Send's answer, never a failure: the keys went, so nothing comes back to the
 * composer on a screen guess. `taken` (the record or a read proved it), `unknown` (nothing proved it: the page's
 * bubble waits for the transcript, then says it could not confirm it), `stillInBox` (seen in the box after the one
 * Return: its only copy is there, so no other message is typed after it, SentTexts.markStuck). Anything but taken
 * marks the box due, so the next Send reads it first. Nothing is ever typed again by the app.
 */
async function confirmPictures(
  site: SendSite,
  box: SendBox,
  sent: string,
  before: BoxBefore | null,
  bound: PromptBinding,
  idleBefore: boolean,
  proof: (() => Promise<boolean>) | undefined,
  named: boolean,
): Promise<SendCheck> {
  const found = await afterPrompt(promptBoxSite(box, bound), sent, {
    idleBefore,
    before,
    holds: bound.holds,
    mayPress: async () => (await site.fresh()) && bound.known(),
    ...(proof === undefined ? {} : { record: proof }),
    named,
  });
  if (found === "taken") return found;
  box.failed?.();
  if (found === "stillInBox") box.markStuck?.(sent);
  return found;
}

/** At its prompt by this snapshot: the pane idle or done, the agent not working and no dialog. */
export function atPrompt(pane: TopologyPaneInfo | null, agent: AgentInfo | null): boolean {
  if (pane === null || (pane.agentStatus !== "idle" && pane.agentStatus !== "done")) return false;
  if (agent === null) return true;
  return agent.agentStatus !== "working" && !waitsForAnswer(agent);
}

/**
 * Claude Code takes a typed command line now and runs it, at once at its prompt
 * or queued for the end of its turn while it works: Claude by this snapshot, the pane idle, done or working, and
 * no dialog or pending menu (the agent's word or the pane's).
 */
export function claudeQueues(pane: TopologyPaneInfo | null, agent: AgentInfo | null): boolean {
  if (pane === null || agentKind(agent, pane) !== "claude") return false;
  if (pane.agentStatus !== "idle" && pane.agentStatus !== "done" && pane.agentStatus !== "working") return false;
  return !waitsForAnswer(agent);
}

/**
 * The turn a take-back is for (`expected`: the page's episode,
 * as it showed Claude working) by this snapshot: `dialog` while the agent or the pane shows a dialog or a pending
 * menu; `ended` once either status is not working (Claude Code sent its queue then); `moved` while it works in
 * another episode (a new turn, its queue maybe its prompt, or a dialog answered since); else `on`.
 */
export function takeBackTurn(
  expected: { readonly episode: { readonly status: string; readonly seq: string | null } },
  pane: TopologyPaneInfo | null,
  agent: AgentInfo | null,
): TakeBackTurn {
  if (dialogShown(pane, agent)) return "dialog";
  const statuses = [agent?.agentStatus, pane?.agentStatus].filter((status): status is string => status !== undefined);
  if (expected.episode.status !== "working" || statuses.length === 0 || statuses.some((status) => status !== "working")) return "ended";
  const seq = agent?.stateChangeSeq;
  if (expected.episode.seq !== null && seq !== undefined && String(seq) !== expected.episode.seq) return "moved";
  return "on";
}

/**
 * The take-back's dialog gate, by this snapshot: the agent blocked or with input pending
 * (a dialog or a pending menu), or the pane blocked. No key from Claude's box steps goes while it shows.
 */
export function dialogShown(pane: TopologyPaneInfo | null, agent: AgentInfo | null): boolean {
  return waitsForAnswer(agent) || pane?.agentStatus === "blocked";
}

/** The agent shows a dialog or a pending menu by this snapshot. */
function waitsForAnswer(agent: AgentInfo | null): boolean {
  return agent !== null && (agent.agentStatus === "blocked" || agent.inputPending === true);
}

/** A typed command's agent as its line names it (Grok, Cursor). */
function typedAgentName(kind: string | null | undefined): string {
  const known = kind === undefined || kind === null ? undefined : (catalogAgentNames as Readonly<Record<string, string>>)[kind.toLowerCase()];
  return known ?? "The agent";
}

/** The agent's name at the start of a sentence. */
function displayName(name: string): string {
  return name === "the agent" ? "The agent" : name;
}

/** Failed before the request was written (no connection, no socket): nothing went. */
export function neverWritten(error: unknown): boolean {
  return (
    error instanceof ConnectFailedError ||
    error instanceof ConnectTimedOutError ||
    error instanceof AuthenticationFailedError ||
    error instanceof HerdrNotInstalledError ||
    error instanceof RemoteSocketFailedError ||
    error instanceof RequestTooLargeError
  );
}

// MARK: - a Cursor pick through its own menu

/** Herdr's key names for Cursor's menu (`pane.send_keys`). */
export const cursorKeys = { enter: "Enter", escape: "Escape", tab: "Tab", up: "Up", down: "Down", backspace: "Backspace" } as const;
/** What a pick types first: Cursor's own command for its model menu. */
export const cursorModelCommand = "/model";

/** A Cursor pick's words (the chip's note). */
export const cursorPickTexts = {
  noFooter: "Not set: Cursor's footer does not show its model now. Check its terminal.",
  noWindow: "Not set: Cursor's footer shows no context window for this model.",
  draft: "Not set: Cursor's box has text in it. Send or clear it, then pick again.",
  unexpected: "Not set: Cursor's menu did not show what was expected, so it was closed with Esc.",
  stuck: "Not set: Cursor's menu did not close by itself. Check its terminal.",
  /** A screen that is not a menu this pick opened: no key went after it. */
  elsewhere: "Not set: Cursor showed something else, so nothing more was pressed. Check Terminal.",
  unanswered: "Not set: the pane did not answer. Check its terminal.",
  stopped: (why: string) => `Not set: ${why}. Check its terminal.`,
  notShown: (footer: CursorFooter) => `Not set: Cursor's footer says ${describeCursorFooter(footer)}.`,
} as const;

/** "Grok 4.7 256K High Fast". */
export function describeCursorFooter(footer: CursorFooter): string {
  return [footer.model, footer.window, cursorEffortLabel(footer.effort), footer.fast ? "Fast" : null].filter((part) => part !== null).join(" ");
}

/** The pane's screen and keys for one pick, and the check before each write. */
export interface CursorMenuIO {
  /** `pane.read` (recent, plain text). */
  read(): Promise<string>;
  /** `pane.send_text`: the text, nothing pressed. */
  type(text: string): Promise<void>;
  /** `pane.send_keys`. */
  keys(keys: readonly string[]): Promise<void>;
  /** Right before each write, by the latest snapshot (nothing awaited): null while it is still the pane, terminal, agent and run picked; else why not. */
  check(): string | null;
  /** Optional pause between settle reads when Cursor has not yet redrawn after a key/write (defaults to `typedReadBackStepMs`). */
  wait?(ms: number): Promise<void>;
}

class CursorStop extends Error {
  constructor(readonly why: string) {
    super(why);
  }
}

/**
 * Drives Cursor's own menu for one pick, reading the screen after every key
 * and checking it is the one expected (never counting keys): `/model`, its
 * command list with `/model` highlighted, Enter, the selector with the
 * arrow on the footer's model, (the Model chip stops here: the selector is
 * the user's) Tab, that model's Edit Parameters, the arrow moved row by row to the
 * target (each key one row), Enter (unless it is already so), Esc to the
 * selector, Esc to the box, whose footer must then say the pick. Any other
 * screen backs out: Esc until the box shows again (the typed `/model` taken
 * back with six Backspaces, only when the box holds exactly that), and the
 * note says so; the chip then shows what the footer says. Each Esc goes only after a fresh read shows a menu
 * this pick opened (its `/model` list while typed, the selector after its
 * Enter, its model's Edit Parameters after its Tab); any other screen
 * (unknown, another menu, unreadable) stops with no key and the note says to
 * check Terminal. Nothing goes
 * unless the first screen is Cursor's box, empty, idle, under a footer that
 * reads. `check` runs before every write; a refusal stops all keys.
 * Resolves with the result and the last screen read (null: none).
 */
export async function driveCursorPick(io: CursorMenuIO, pick: CursorPick): Promise<{ readonly result: CursorPickResult; readonly screen: string | null }> {
  let last: string | null = null;
  const pause = io.wait ?? ((ms: number) => new Promise<void>((resolve) => setTimeout(resolve, ms)));
  const look = async (): Promise<CursorScreen> => {
    last = await io.read();
    return readCursorScreen(last);
  };
  /**
   * Reads after a write/key, giving Cursor up to `typedReadBackReads` polls (~2 s) to redraw if the raw screen is
   * still identical to `before`. Returns immediately on the very first read when the screen changed (zero extra
   * reads on fast/synchronous menus and instant back-out on unexpected screens).
   */
  const settle = async (before: string | null): Promise<CursorScreen> => {
    let seen = await look();
    for (let attempt = 1; attempt < typedReadBackReads && before !== null && last === before; attempt += 1) {
      const why = io.check();
      if (why !== null) throw new CursorStop(why);
      await pause(typedReadBackStepMs);
      const afterPause = io.check();
      if (afterPause !== null) throw new CursorStop(afterPause);
      seen = await look();
    }
    return seen;
  };
  const done = (result: CursorPickResult): { result: CursorPickResult; screen: string | null } => ({ result, screen: last });
  const refused = (note: string, footer: CursorFooter | null) => done({ type: "refused", note, footer });
  let screen: CursorScreen;
  try {
    screen = await look();
  } catch {
    return refused(cursorPickTexts.unanswered, null);
  }
  if (screen.kind !== "box" || screen.footer === null) return refused(cursorPickTexts.noFooter, null);
  if (screen.working) return done({ type: "busy" });
  if (!screen.empty) return refused(cursorPickTexts.draft, screen.footer);
  const footer = screen.footer;
  if (cursorPickShown(pick, footer)) return done({ type: "set", footer });
  if (pick.kind === "context" && footer.window === null) return refused(cursorPickTexts.noWindow, footer);
  const write = async (action: () => Promise<void>): Promise<void> => {
    const why = io.check();
    if (why !== null) throw new CursorStop(why);
    await action();
  };
  let typed = false;
  /** The menus this pick has opened so far (the selector after its Enter, Edit Parameters after its Tab). */
  let openedSelector = false;
  let openedParameters = false;
  /** A menu this pick opened, on the screen just read: Esc may go to it; nothing else gets a key. */
  const ownMenu = (read: CursorScreen): boolean => {
    switch (read.kind) {
      case "commands":
        return typed && read.draft === cursorModelCommand;
      case "models":
        return openedSelector;
      case "parameters":
        return openedParameters && read.model === footer.model;
      default:
        return false;
    }
  };
  /** Esc until the box shows again; the `/model` typed taken back (six Backspaces) only when the box holds exactly that. */
  const backOut = async (): Promise<{ result: CursorPickResult; screen: string | null }> => {
    for (let round = 0; round < 5; round += 1) {
      if (screen.kind === "box") {
        if (typed && screen.draft === cursorModelCommand) {
          typed = false;
          const prev = last;
          await write(() => io.keys(Array.from({ length: cursorModelCommand.length }, () => cursorKeys.backspace)));
          screen = await settle(prev);
          continue;
        }
        return screen.empty ? refused(cursorPickTexts.unexpected, screen.footer) : refused(cursorPickTexts.stuck, screen.footer);
      }
      if (!ownMenu(screen)) return refused(cursorPickTexts.elsewhere, null);
      const prev = last;
      await write(() => io.keys([cursorKeys.escape]));
      screen = await settle(prev);
    }
    return refused(cursorPickTexts.stuck, null);
  };
  try {
    const listShown = (read: CursorScreen): boolean => read.kind === "commands" && read.draft === cursorModelCommand && read.highlighted === cursorModelCommand;
    const beforeType = last;
    await write(() => io.type(cursorModelCommand));
    typed = true;
    screen = await settle(beforeType);
    if (!listShown(screen)) return await backOut();
    // Read again right before Enter: the box holds exactly `/model` (its list up), nothing else.
    screen = await look();
    if (!listShown(screen)) return await backOut();
    const beforeEnter = last;
    await write(() => io.keys([cursorKeys.enter]));
    openedSelector = true;
    screen = await settle(beforeEnter);
    if (screen.kind !== "models" || screen.current !== footer.model) return await backOut();
    typed = false;
    if (pick.kind === "model") return done({ type: "opened" });
    const target = cursorPickRow(pick)!;
    const beforeTab = last;
    await write(() => io.keys([cursorKeys.tab]));
    openedParameters = true;
    screen = await settle(beforeTab);
    if (screen.kind !== "parameters" || screen.model !== footer.model) return await backOut();
    const shape = (rows: readonly { section: string; label: string }[]): string => rows.map((row) => `${row.section}/${row.label}`).join("|");
    const rows = shape(screen.rows);
    const goal = screen.rows.findIndex((row) => row.section === target.section && row.label === target.label);
    const arrowAt = (read: CursorScreen): number => {
      if (read.kind !== "parameters") return -1;
      const marked = read.rows.filter((row) => row.cursor);
      return marked.length === 1 ? read.rows.indexOf(marked[0]!) : -1;
    };
    let at = arrowAt(screen);
    if (goal < 0 || at < 0) return await backOut();
    for (let steps = 0; at !== goal; steps += 1) {
      if (steps > screen.rows.length) return await backOut();
      const down = goal > at;
      const beforeArrow = last;
      await write(() => io.keys([down ? cursorKeys.down : cursorKeys.up]));
      screen = await settle(beforeArrow);
      if (screen.kind !== "parameters" || screen.model !== footer.model || shape(screen.rows) !== rows) return await backOut();
      const next = arrowAt(screen);
      if (next !== at + (down ? 1 : -1)) return await backOut();
      at = next;
    }
    const wanted = pick.kind === "fast" ? pick.value : true;
    if (screen.kind === "parameters" && screen.rows[goal]!.chosen !== wanted) {
      // Read again right before Enter: the same rows, the arrow on the target, not yet chosen.
      screen = await look();
      if (screen.kind !== "parameters" || screen.model !== footer.model || shape(screen.rows) !== rows || arrowAt(screen) !== goal || screen.rows[goal]!.chosen === wanted) {
        return await backOut();
      }
      const beforePickEnter = last;
      await write(() => io.keys([cursorKeys.enter]));
      screen = await settle(beforePickEnter);
      // The model the pick started from (another model's menu goes to backOut, which refuses it).
      if (screen.kind !== "parameters" || screen.model !== footer.model || shape(screen.rows) !== rows || screen.rows[goal]!.chosen !== wanted) return await backOut();
    }
    // Every Esc of the pick, the normal cleanup's too, only to a menu it opened.
    if (!ownMenu(screen)) return await backOut();
    const beforeEsc1 = last;
    await write(() => io.keys([cursorKeys.escape]));
    screen = await settle(beforeEsc1);
    if (screen.kind !== "models" || !ownMenu(screen)) return await backOut();
    const beforeEsc2 = last;
    await write(() => io.keys([cursorKeys.escape]));
    screen = await settle(beforeEsc2);
    if (screen.kind !== "box" || screen.footer === null) return await backOut();
    if (!cursorPickShown(pick, screen.footer)) return refused(cursorPickTexts.notShown(screen.footer), screen.footer);
    return done({ type: "set", footer: screen.footer });
  } catch (error) {
    if (error instanceof CursorStop) return refused(cursorPickTexts.stopped(error.why), null);
    return refused(cursorPickTexts.unanswered, null);
  }
}

/** What a bound Cursor pick needs of its machine. */
export interface CursorPickSite extends SendSite {
  /** The pane's screen and keys (`pane.read`, `pane.send_keys`). */
  readonly calls: { paneRead(pane: string, lines: number): Promise<string>; paneSendKeys(pane: string, keys: readonly string[]): Promise<void> };
  /** One read of the pane at a time (the gate the live and needs-you reads share). */
  reading?<T>(read: () => Promise<T>): Promise<T>;
  /** The pane's Terminal input on this machine so far (PaneInputs); absent: not counted here. */
  inputGeneration?(): number;
}

/** Why a pick's next key may not go (the pane, its run, the user's Terminal input since it began), or null. */
export function pickCheck(site: CursorPickSite, expected: SendBinding, started: number | undefined, atPromptOnly: boolean): () => string | null {
  return () => {
    if (!sameRun(expected, site)) return "the agent in the pane started again";
    const now = mismatch(expected, site.pane(), site.agent());
    if (now !== null) return noReturnWhy[now];
    if (started !== undefined && site.inputGeneration?.() !== started) return pickTypedMeanwhile;
    if (atPromptOnly && !atPrompt(site.pane(), site.agent())) return "it started working";
    return null;
  };
}

/** A pick stopped by the user's Terminal input (the note's middle). */
export const pickTypedMeanwhile = "there was typing in its Terminal meanwhile";

/** How many lines a pick reads: the live reads' (the menus are some 30 lines under the box). */
export const cursorPickReadLines = 80;

/**
 * A Cursor pick bound to the pane the user chose, in the pane's send turn: a fresh
 * snapshot must still show the pane, terminal, Cursor and run the user saw, at its
 * prompt, else nothing is written; then driveCursorPick, every write checked
 * on the latest snapshot (the same pane, terminal, agent, session and run).
 */
export function pickCursorBound(site: CursorPickSite, paneID: string, pick: CursorPick, expected: SendBinding): Promise<{ readonly result: CursorPickResult; readonly screen: string | null }> {
  return inPaneTurn(site.writer, paneID, async () => {
    const refused = (note: string) => ({ result: { type: "refused", note, footer: null } as CursorPickResult, screen: null });
    if (expected.kind !== "cursor" || !expected.isAgent || expected.run === undefined) return refused(runChangedText(expected));
    if (!(await site.fresh())) return refused("Not set: the app could not check that Cursor is still in its pane.");
    if (!sameRun(expected, site)) return refused(runChangedText(expected));
    const found = mismatch(expected, site.pane(), site.agent());
    if (found !== null) return refused(`Not set: ${noReturnWhy[found]}.`);
    if (!atPrompt(site.pane(), site.agent())) return { result: { type: "busy" } as CursorPickResult, screen: null };
    // The user's Terminal input from here on stops the pick.
    const started = site.inputGeneration?.();
    const read = (): Promise<string> => site.calls.paneRead(paneID, cursorPickReadLines);
    return driveCursorPick(
      {
        read: () => (site.reading === undefined ? read() : site.reading(read)),
        type: (text) => site.writer.sendText(paneID, text),
        keys: (keys) => site.calls.paneSendKeys(paneID, keys),
        check: pickCheck(site, expected, started, false),
      },
      pick,
    );
  });
}

// MARK: - a Grok pick, one typed command

export const grokPickTexts = {
  noBox: "Not set: Grok's box is not on its screen now (a dialog or a list). Check its terminal.",
  draft: "Not set: Grok's box has text in it. Send or clear it, then pick again.",
  unknown: "Not set: Grok's model, window or effort is not known yet.",
  disagree: "Not set: Grok's summary.json or signals.json does not say what its screen shows (model, window or effort), so nothing was sent. Try again in a moment.",
  moved: "Not set: Grok's model, window or effort changed on its screen before Enter, so its command was taken back.",
  unexpected: "Not set: Grok's box did not show the command as typed, so nothing was sent and its box was left as it is. Check its terminal.",
  notShown: "Not set: Grok's screen did not show the change, so the chip shows what its summary.json says.",
  unanswered: "Not set: the pane did not answer. Check its terminal.",
  stopped: (why: string) => `Not set: ${why}. Check its terminal.`,
} as const;

/** Reads after Enter before a pick that does not show is given up. */
export const grokSettleReads = 5;

/**
 * Types a Grok pick's one command and Enter, reading the screen before (its box on screen and empty) and
 * after. The command is built from that first read, in the pane's turn: the model and
 * effort on the box's border, the window on its top line, all known; summary.json and signals.json (`files`)
 * only when they agree with it (an unread part says nothing), else nothing is typed; the pick changes only
 * its trait. The command is read back in the box twice, the second right before Enter: not
 * exactly the command, the box is left as it is (no Backspace); exactly it but the screen's
 * model, window or effort moved meanwhile, its own command is taken back. Enter, then up to grokSettleReads
 * reads (`wait` between) for the screen, or `confirm` (a fresh read of the files), to show the
 * whole resulting tuple. The Model chip's `/model` and Enter leave Grok's list open for the user.
 * The same steps as Sources/HerdrKit GrokPickDriver.
 */
export async function driveGrokPick(
  io: CursorMenuIO,
  pick: GrokPick,
  files: GrokFiles,
  wait: () => Promise<void>,
  confirm?: () => Promise<GrokFiles | null>,
): Promise<{ readonly result: GrokPickResult; readonly screen: string | null }> {
  let last: string | null = null;
  const look = async (): Promise<GrokScreen | null> => {
    last = await io.read();
    return readGrokScreen(last);
  };
  const done = (result: GrokPickResult) => ({ result, screen: last });
  const refused = (note: string) => done({ type: "refused", note });
  const write = async (action: () => Promise<void>): Promise<void> => {
    const why = io.check();
    if (why !== null) throw new CursorStop(why);
    await action();
  };
  try {
    const first = await look();
    if (first === null) return refused(grokPickTexts.noBox);
    if (first.draft !== "") return refused(grokPickTexts.draft);
    let shown: GrokTuple | null = null;
    let target: GrokTuple | null = null;
    let command = "/model";
    if (pick.kind !== "model") {
      shown = grokScreenTuple(first);
      if (shown === null) return refused(grokPickTexts.unknown);
      if (!grokFilesAgree(files, shown)) return refused(grokPickTexts.disagree);
      target = grokTarget(pick, shown);
      if (sameGrokTuple(target, shown)) return done({ type: "set", effort: shown.effort, window: shown.window });
      command = `/model ${target.model} ${target.window} ${target.effort}`;
    }
    await write(() => io.type(command));
    // What is in the box now is not known to be the pick's: it is left as it is (no Backspace).
    const typed = await look();
    if (typed === null || typed.draft !== command) return refused(grokPickTexts.unexpected);
    // Read again right before Enter: the box holds exactly the command, nothing else.
    const ready = await look();
    if (ready === null || ready.draft !== command) return refused(grokPickTexts.unexpected);
    if (shown !== null && !sameGrokTuple(grokScreenTuple(ready), shown)) {
      // Exactly its own command in the box (just read), the screen's tuple moved: taken back, checked like every write.
      await write(() => io.keys(Array<string>(command.length).fill(cursorKeys.backspace)));
      return refused(grokPickTexts.moved);
    }
    await write(() => io.keys([cursorKeys.enter]));
    if (target === null) return done({ type: "opened" });
    for (let read = 0; read < grokSettleReads; read += 1) {
      const now = await look();
      const seen = now === null ? null : grokScreenTuple(now);
      if (sameGrokTuple(seen, target)) return done({ type: "set", effort: target.effort, window: target.window });
      if (confirm !== undefined && sameGrokTuple(grokFilesTuple(await confirm()), target)) return done({ type: "set", effort: target.effort, window: target.window });
      await wait();
    }
    return refused(grokPickTexts.notShown);
  } catch (error) {
    if (error instanceof CursorStop) return refused(grokPickTexts.stopped(error.why));
    return refused(grokPickTexts.unanswered);
  }
}

/** A Grok pick bound to the pane the user chose, in the pane's send turn, under pickCursorBound's rules. */
export function pickGrokBound(
  site: CursorPickSite,
  paneID: string,
  pick: GrokPick,
  files: GrokFiles,
  expected: SendBinding,
  wait: () => Promise<void> = () => new Promise((resolve) => setTimeout(resolve, 600)),
  confirm?: () => Promise<GrokFiles | null>,
): Promise<{ readonly result: GrokPickResult; readonly screen: string | null }> {
  return inPaneTurn(site.writer, paneID, async () => {
    const refused = (note: string) => ({ result: { type: "refused", note } as GrokPickResult, screen: null });
    if (expected.kind !== "grok" || !expected.isAgent || expected.run === undefined) return refused(runChangedText(expected));
    if (!(await site.fresh())) return refused("Not set: the app could not check that Grok is still in its pane.");
    if (!sameRun(expected, site)) return refused(runChangedText(expected));
    const found = mismatch(expected, site.pane(), site.agent());
    if (found !== null) return refused(`Not set: ${noReturnWhy[found]}.`);
    if (!atPrompt(site.pane(), site.agent())) return { result: { type: "busy" } as GrokPickResult, screen: null };
    // The user's Terminal input from here on stops the pick.
    const started = site.inputGeneration?.();
    const read = (): Promise<string> => site.calls.paneRead(paneID, cursorPickReadLines);
    return driveGrokPick(
      {
        read: () => (site.reading === undefined ? read() : site.reading(read)),
        type: (text) => site.writer.sendText(paneID, text),
        keys: (keys) => site.calls.paneSendKeys(paneID, keys),
        check: pickCheck(site, expected, started, true),
      },
      pick,
      files,
      wait,
      confirm,
    );
  });
}
