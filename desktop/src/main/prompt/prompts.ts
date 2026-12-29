// The needs-you card's main process half (the Swift app's
// CompanionPromptAnswerer, its paneIO, and CompanionComposerModel's
// answerWithMessage).
//
// - While Herdr says a pane's agent is blocked or input-pending, and only while
//   its machine is connected, its screen is read (`pane.read`, plain text, 40
//   lines) every 2.5 s, one read at a time per pane; the matcher's reading goes
//   to the page (PanePrompt). No other pane is ever read.
// - An answer (AnswerRequest) is bound like Stop (src/main/herdr/stop.ts): the
//   machine's entry, connection and command connection the page saw, then a
//   fresh snapshot that still shows the same agent waiting; then the answerer
//   reads the pane again and sends the option's keys (`pane.send_keys`, as the
//   Swift app does: Herdr refuses agent input while the agent is blocked) only
//   while the question on screen has the fingerprint the page showed, with
//   nothing awaited between the last check and the keys. The keys are the
//   option's as main read it, never the page's.
// - The "No, tell…" option with text: the option first, then, once Herdr says
//   the agent is idle or done and its own empty text field shows, the text as
//   one agent.prompt (within 4 s; otherwise the text stays in the box).
// - The user's own Terminal input on this
//   machine (PaneInputs, the counter the chip picks use) is noted when an
//   answer begins and compared in the last gate, beside the connection, agent
//   and block checks: any input meanwhile (a key that cancelled the question
//   the last read still showed) sends nothing, keeps no claim, and the card
//   says Answer in Terminal. Every answer that sends keys: Claude's and
//   Codex's menus and [y/N] lines, Codex's form, Grok's frame, the box's
//   "No, tell…". Input from another device, or typed into Herdr on the Mac,
//   is not seen here.
// - Antigravity CLI's own questions: an agy pane Herdr says is done or idle
//   (agy 1.5.13 reports `done` while its create and edit questions show) is
//   read too, by the same reads and gate: on sight of each new status (its
//   block, promptEpisode) and then every 2.5 s for its first 10 s, and for as
//   long as one of agy's questions shows. Only agy panes, never while working.
//   Its reading is listed (PanePrompt.whileNotBlocked) only while it is one of
//   agy's questions; the page shows the pane as needing you then
//   (applyAgyQuestions), and an answer is bound to that done or idle block as a
//   blocked pane's is to its block.
// - Codex's "Implement this
//   plan?" list the same way. Codex 0.171.0 marks its turn done before it draws
//   the list, and the list reports no blocking, so a Codex pane Herdr says is
//   done or idle is read on each new status, every 2.5 s for its first 10 s
//   (four reads), and for as long as the list shows. Its reading is listed only
//   while it is that list (`codexPlan`); every other screen on such a pane
//   makes no card and no needs-you mark.
// - Every read of a Claude pane for the card (the
//   watch's and an answer's) is readPromptScreen's: 40 lines, then once 200
//   when the 40 end in Claude's frame cut off at its top (a command or diff
//   taller than the read). A frame still cut after it is unmatched, so it is
//   never answered here. An agy pane's the same, when the 40 end in one of its
//   permission questions with its title above them.
// - Antigravity CLI's question dialog (its `ask_question` tool) is answered by
//   its own drive (shared/prompt/agy-ask-drive.ts), key by key, each key after a
//   read that shows the expected question, and each through the same last gate.
//   Herdr may call the pane blocked and done in turn while the dialog moves, so
//   past the first key the gate asks for the same agent on the same connection,
//   not for the same block. Whatever the drive left on screen is the reading.
// - "The same question" is matcher.ts
//   `sameFingerprint` everywhere here (the card's reading against main's last,
//   the answerer's fresh read, the claim): the question's words, not how its
//   rows wrap. Each answer not sent because the question changed is recorded
//   (`refusals`, the last 50, in memory; Report a Problem carries them):
//   `shown` (main's last reading is not the card's), `fresh` (the read before
//   the key), `trustStep` (agy's trust read between the arrow and Return).

import type { HerdrHostBackend, PromptPaneCalls } from "../herdr/backend";
import { APIError, type AgentInfo, type SessionTopology, type TopologyPaneInfo } from "../herdr/wire";
import type { ConnectionIdentity } from "../hosts";
import type { PaneInputs } from "../pane-inputs";
import type { HostView } from "../../shared/ipc-contract";
import { agentKind, agentSession } from "../../shared/send-binding";
import { PaneReadGate } from "../../shared/chat/live-reader";
import { ChatLiveScreen } from "../../shared/chat/live-screen";
import { episodeOf, type StopBinding } from "../../shared/agent-stop";
import { agyInputClear, agyViewHintRow, agyViewOpenText, readAgyView } from "../../shared/agy-input";
import { agyAskAgrees, agyAskDialog, agyAskMatch, agyAskPlan, type AgyAskPlan } from "../../shared/prompt/agy-ask";
import { agyAskOutcome, agyAskTexts, driveAgyAsk } from "../../shared/prompt/agy-ask-drive";
import { answerPrompt, grokSettleMs } from "../../shared/prompt/answerer";
import { codexAsyncOpenKey, codexAsyncQuestions, type CodexAsyncOpened, type CodexAsyncOpenRequest } from "../../shared/prompt/codex-async";
import { planSend } from "../herdr/send";
import {
  agyKind,
  matchPrompt,
  optionByKey,
  type PromptFingerprint,
  type PromptKind,
  promptReadLines,
  readingAgyAsk,
  readingForAgent,
  readingMatch,
  readPromptScreen,
  sameFingerprint,
  showsInputPrompt,
  type PromptMatch,
  type PromptReading,
} from "../../shared/prompt/matcher";
import { afterRead, marked, type QuietState } from "../../shared/prompt/quiet";
import { RefusalLog, refusalRecord, type RefusalPlace } from "../../shared/prompt/refusals";
import type { ScreenCardPane } from "../../shared/prompt/screen-keys";
import { readScreenQuestion } from "../../shared/prompt/screen-question";
import { answerTexts, doneAskingPane, paneBlocked, promptEpisode, showsDoneQuestion, type AgyAskAnswer, type AnswerRequest, type AnswerResult, type PanePrompt } from "../../shared/prompt/view";

/** What the service needs of the machines (HostRegistry has it all). */
export interface PromptHosts {
  list(): HostView[];
  backend(hostId: string): HerdrHostBackend | null;
  name(hostId: string): string | null;
  /** The answering connection's number; null while it does not answer. */
  connection(hostId: string): number | null;
  connectionIdentity(hostId: string): ConnectionIdentity | null;
  snapshotEpoch(hostId: string): number | null;
  fresh(hostId: string): Promise<boolean>;
  pane(hostId: string, paneId: string): TopologyPaneInfo | null;
  agent(hostId: string, paneId: string): AgentInfo | null;
  refresh(hostId: string): Promise<void>;
}

export interface PromptClock {
  now(): number;
  sleep(ms: number): Promise<void>;
  every(ms: number, tick: () => void): () => void;
}

export const realPromptClock: PromptClock = {
  now: () => Date.now(),
  sleep: (ms) => new Promise((resolve) => setTimeout(resolve, ms)),
  every: (ms, tick) => {
    const timer = setInterval(tick, ms);
    return () => clearInterval(timer);
  },
};

/** How often a blocked pane is read (every 2 to 3 s). */
export const promptReadIntervalMs = 2_500;
/** How long the text after a "No, tell…" option waits for the agent's empty field, and how often it looks. */
export const fieldWaitMs = 4_000;
export const fieldPollMs = 250;
/** How long after an agy pane is seen done or idle (a new block) it is read while none of agy's questions shows. */
export const agyDoneWindowMs = 10_000;

interface Watch {
  readonly hostId: string;
  readonly paneId: string;
  readonly episode: string;
  readonly kind: string | null;
  /** The machine's entry and connection the block was seen on (and its command connection's epoch). */
  readonly incarnation: number;
  readonly connection: number;
  readonly epoch: number | null;
  /** When the app first saw this block. */
  readonly since: number;
  reading: PromptReading | null;
  /** The two-read rule's state (quiet.ts). */
  quiet: QuietState;
  /** A read of it is under way. */
  inFlight: boolean;
  /** An agy or Codex pane read while Herdr says done or idle (doneAskingPane), not blocked. */
  readonly whileNotBlocked: boolean;
}

const keyOf = (hostId: string, paneId: string): string => `${hostId}\u0000${paneId}`;

/**
 * As the Swift app's CompanionAnswerOutbox claim: an answer's
 * keys went, or may have, to this question in this block. Another answer for
 * the pane is refused until a whole frame shows another question, or a
 * snapshot of the connected machine shows another block or agent, or the pane
 * no longer blocked. A partly drawn, clipped or quiet read proves nothing and
 * keeps it.
 */
interface Claim {
  readonly hostId: string;
  readonly episode: string;
  readonly kind: PromptKind;
  readonly fingerprint: PromptFingerprint;
}

/**
 * The panes read: every blocked one, and every agy or Codex pane Herdr says is done or idle (agy's own questions show
 * then; Codex's "Implement this plan?" list does). No other pane, and no other kind's done or idle pane.
 */
function readPanes(topology: SessionTopology): { pane: TopologyPaneInfo; agent: AgentInfo | null; whileNotBlocked: boolean }[] {
  return topology.panes.flatMap((pane): { pane: TopologyPaneInfo; agent: AgentInfo | null; whileNotBlocked: boolean }[] => {
    const agent = topology.agents.find((candidate) => candidate.paneID === pane.paneID) ?? null;
    if (paneBlocked(pane, agent)) return [{ pane, agent, whileNotBlocked: false }];
    return doneAskingPane(pane, agent) ? [{ pane, agent, whileNotBlocked: true }] : [];
  });
}


/**
 * The pane's width in columns around a read, for the readers that use it (Codex's, whose
 * frame shows no width): its cell rectangle in `pane.layout` (Herdr's panes tile the tab with no border, so a pane's
 * rectangle is its terminal). Undefined for any other agent's pane, so no layout call is made for it.
 */
function paneColumns(calls: PromptPaneCalls, paneId: string, kind: string | null): (() => Promise<number | null>) | undefined {
  const layout = calls.paneLayout;
  if (kind?.toLowerCase() !== "codex" || layout === undefined) return undefined;
  return async () => (await layout.call(calls, paneId)).panes.find((pane) => pane.paneId === paneId)?.rect.width ?? null;
}
export class PromptService {
  private readonly watches = new Map<string, Watch>();
  /** Per pane: the answer under way (a second one is refused). */
  private readonly answering = new Set<string>();
  /** Per pane, the question an answer went to. */
  private readonly claims = new Map<string, Claim>();
  private stopTimer: (() => void) | null = null;
  private last = "[]";
  /** Each answer not sent because the question changed (counts only), for Report a Problem. */
  readonly refusals = new RefusalLog();

  constructor(
    private readonly hosts: PromptHosts,
    /** Every blocked pane's reading, whenever one changes. */
    private readonly push: (prompts: PanePrompt[]) => void,
    private readonly clock: PromptClock = realPromptClock,
    /** The panes with a read out, shared with Chat's live reads: a pane is never read twice at once. */
    private readonly gate: PaneReadGate = new PaneReadGate(),
    /** Each pane's Terminal input on this machine; absent: not counted here. */
    private readonly inputs?: Pick<PaneInputs, "generation">,
  ) {}

  start(intervalMs = promptReadIntervalMs): void {
    this.stop();
    this.stopTimer = this.clock.every(intervalMs, () => void this.tick());
    void this.tick();
  }

  stop(): void {
    this.stopTimer?.();
    this.stopTimer = null;
  }

  list(): PanePrompt[] {
    // A done or idle agy pane's reading only while it is one of agy's questions; a Codex pane's while it is the plan list.
    return [...this.watches.values()]
      .filter((watch) => !watch.whileNotBlocked || showsDoneQuestion(watch.reading))
      .map((watch) => ({
        hostId: watch.hostId,
        paneId: watch.paneId,
        episode: watch.episode,
        incarnation: watch.incarnation,
        connection: watch.connection,
        epoch: watch.epoch,
        reading: watch.reading,
        quiet: watch.quiet.lastQuietAt !== null,
        cleared: watch.quiet.cleared,
        ...(watch.whileNotBlocked ? { whileNotBlocked: true as const } : {}),
      }));
  }

  private emit(): void {
    const prompts = this.list();
    const text = JSON.stringify(prompts);
    if (text === this.last) return;
    this.last = text;
    this.push(prompts);
  }

  /**
   * One round: the blocked panes of the connected machines by their last
   * snapshots, each read once (unless a read of it is still under way); the
   * rest forgotten.
   */
  async tick(): Promise<void> {
    const seen = new Set<string>();
    const answering = new Set<string>();
    const reads: Promise<void>[] = [];
    for (const view of this.hosts.list()) {
      const connection = this.hosts.connection(view.id);
      if (view.state !== "connected" || connection === null || view.topology === null) continue;
      answering.add(view.id);
      for (const { pane, agent, whileNotBlocked } of readPanes(view.topology)) {
        const key = keyOf(view.id, pane.paneID);
        seen.add(key);
        const episode = promptEpisode(pane, agent);
        const epoch = this.hosts.connectionIdentity(view.id)?.epoch ?? null;
        let watch = this.watches.get(key);
        if (
          watch === undefined ||
          watch.episode !== episode ||
          watch.connection !== connection ||
          watch.incarnation !== (view.incarnation ?? 0) ||
          watch.epoch !== epoch
        ) {
          watch = {
            hostId: view.id,
            paneId: pane.paneID,
            episode,
            kind: agentKind(agent, pane),
            incarnation: view.incarnation ?? 0,
            connection,
            epoch,
            since: this.clock.now(),
            reading: null,
            quiet: marked,
            inFlight: false,
            whileNotBlocked,
          };
          this.watches.set(key, watch);
        }
        // A done or idle agy or Codex pane: in its first 10 s, and while its question (agy's, Codex's plan list) shows.
        const due = !watch.whileNotBlocked || showsDoneQuestion(watch.reading) || this.clock.now() - watch.since < agyDoneWindowMs;
        if (!watch.inFlight && due) reads.push(this.read(watch));
      }
    }
    for (const key of this.watches.keys()) if (!seen.has(key)) this.watches.delete(key);
    // A connected machine's snapshot shows the pane no longer blocked, or another block or agent: the claim ends.
    for (const [key, claim] of this.claims) {
      if (answering.has(claim.hostId) && (!seen.has(key) || this.watches.get(key)?.episode !== claim.episode)) this.claims.delete(key);
    }
    this.emit();
    await Promise.all(reads);
  }

  /**
   * A Send's own read of an agy pane Herdr says is idle or done (send.ts sendBoundNow, before any text), through the
   * pane's read gate (waiting its turn, never two reads of a pane at once): the text, or null when there is no reader,
   * the read failed or it crossed a reconnect. A question it shows becomes the pane's card as the watch's own read
   * would (the watch of this block, on this connection, takes the reading).
   */
  async sendRead(hostId: string, paneId: string): Promise<string | null> {
    const startedAt = this.clock.now();
    const read = await this.screenRead(hostId, paneId, agyKind);
    if (read === null) return null;
    const watch = this.watches.get(keyOf(hostId, paneId));
    const pane = this.hosts.pane(hostId, paneId);
    const agent = this.hosts.agent(hostId, paneId);
    if (watch !== undefined && watch.whileNotBlocked && watch.connection === read.connection && pane !== null && promptEpisode(pane, agent) === watch.episode) {
      this.observe(watch, read.text, startedAt);
      this.emit();
    }
    return read.text;
  }

  /**
   * A held pick's read of its Claude Code or Codex pane right before its text (send.ts SendSite.pickScreen): read as
   * `kind`'s question card reads it, through the pane's read gate. Null when there is no reader, the read failed or it
   * crossed a reconnect.
   */
  async pickRead(hostId: string, paneId: string, kind: string): Promise<string | null> {
    return (await this.screenRead(hostId, paneId, kind))?.text ?? null;
  }

  /** One read of the pane as `kind`'s card reads it, in its turn at the read gate, on one connection throughout (else null). */
  private async screenRead(hostId: string, paneId: string, kind: string): Promise<{ readonly text: string; readonly connection: number } | null> {
    const calls = this.hosts.backend(hostId)?.promptIO?.();
    const before = this.hosts.connectionIdentity(hostId);
    const connection = this.hosts.connection(hostId);
    if (calls === undefined || before === null || connection === null) return null;
    let text: string | null;
    try {
      text = await this.gate.reading(keyOf(hostId, paneId), () => readPromptScreen((lines) => calls.paneRead(paneId, lines), kind));
    } catch {
      text = null;
    }
    const after = this.hosts.connectionIdentity(hostId);
    if (text === null || after === null || after.incarnation !== before.incarnation || after.epoch !== before.epoch || this.hosts.connection(hostId) !== connection) return null;
    return { text, connection };
  }

  /** Reads the pane once; a read that crossed a reconnect, or a block that changed meanwhile, counts as failed. */
  private async read(watch: Watch): Promise<void> {
    const calls = this.hosts.backend(watch.hostId)?.promptIO?.();
    if (calls === undefined) return;
    // A live read of the pane is out: this round leaves it.
    const gateKey = keyOf(watch.hostId, watch.paneId);
    if (!this.gate.begin(gateKey)) return;
    watch.inFlight = true;
    const before = this.hosts.connectionIdentity(watch.hostId);
    const startedAt = this.clock.now();
    let text: string | null;
    let columns: number | null = null;
    try {
      // A Claude frame cut off at its top is read again, taller, once.
      // For Codex, call pane.read FIRST and only fetch pane.layout when a Codex prompt pattern actually matches.
      const first = await readPromptScreen((lines) => calls.paneRead(watch.paneId, lines), watch.kind);
      text = first;
      const getColumns = paneColumns(calls, watch.paneId, watch.kind);
      if (getColumns !== undefined && readingMatch(matchPrompt(first, watch.paneId, watch.kind)) !== null) {
        columns = await getColumns().catch(() => null);
      }
    } catch {
      text = null;
    }
    this.gate.end(gateKey);
    watch.inFlight = false;
    if (this.watches.get(keyOf(watch.hostId, watch.paneId)) !== watch) return;
    const after = this.hosts.connectionIdentity(watch.hostId);
    const sameConnection =
      before !== null &&
      after !== null &&
      before.incarnation === after.incarnation &&
      before.epoch === after.epoch &&
      this.hosts.connection(watch.hostId) === watch.connection;
    this.observe(watch, sameConnection ? text : null, startedAt, columns);
    this.emit();
  }

  /** A read's text (null: it failed or proves nothing). */
  private observe(watch: Watch, text: string | null, startedAt: number, columns: number | null = null): void {
    if (text !== null) {
      // The pane's agent picks the reader (a Grok pane reads Grok 1.0.70's approval frame).
      watch.reading = readingForAgent(matchPrompt(text, watch.paneId, watch.kind, columns), watch.kind);
      // A whole frame of another question ends the claim; for the feedback survey on a done or idle pane,
      // a read that positively shows the idle input box also ends the survey claim so a later survey can be answered.
      // Every other kind keeps its claim across blank or unmatched reads.
      const key = keyOf(watch.hostId, watch.paneId);
      const claim = this.claims.get(key);
      const shown = readingMatch(watch.reading);
      if (claim !== undefined) {
        const anotherQuestion = shown !== null && !sameFingerprint(shown.fingerprint, claim.fingerprint);
        const surveyGone = claim.kind === "agySurvey" && watch.whileNotBlocked && agyInputClear(text);
        if (anotherQuestion || surveyGone) this.claims.delete(key);
        // Antigravity CLI's questions were answered and the whole screen asks nothing since: still "Sent your answers"
        // (its working screen ends in "esc to cancel", so its last rows alone do not tell).
        if (claim.kind === "agyQuestions" && watch.reading.type === "unmatched" && !showsDoneQuestion(watch.reading) && !readScreenQuestion(text, watch.kind).asks) {
          watch.reading = { type: "unmatched", lines: [] };
        }
      }
    }
    // Two quiet reads in a row clear the mark; a prompt, or a read that failed, brings it back.
    // Read as the pane's agent (Grok's frame rows count on a Grok pane only).
    watch.quiet = afterRead(watch.quiet, { startedAt, text }, watch.since, watch.kind);
  }

  /** The machine's entry and connections now, as a Stop binding names them. */
  private identity(hostId: string): { incarnation: number; connection: number | null; epoch: number | null } | null {
    const identity = this.hosts.connectionIdentity(hostId);
    return identity === null ? null : { incarnation: identity.incarnation, connection: this.hosts.connection(hostId), epoch: identity.epoch };
  }

  /** The page's connection and command connection are the machine's now (an epoch must be known). */
  private onPageConnection(hostId: string, expected: StopBinding): boolean {
    const now = this.identity(hostId);
    return (
      now !== null &&
      now.incarnation === expected.incarnation &&
      now.connection === expected.connection &&
      now.epoch !== null &&
      now.epoch === expected.epoch
    );
  }

  /** Why the agent in the pane is not the one the page saw; null when it is (asking or not). */
  private otherAgent(expected: StopBinding, pane: TopologyPaneInfo | null, agent: AgentInfo | null): string | null {
    if (pane === null) return answerTexts.paneGone;
    if (expected.terminalID !== "" && pane.terminalID !== expected.terminalID) return answerTexts.otherAgent;
    const kind = agentKind(agent, pane);
    if (kind === null || (expected.kind !== null && kind !== expected.kind)) return answerTexts.otherAgent;
    const session = agentSession(agent);
    if (expected.session !== null && session !== expected.session) return answerTexts.otherAgent;
    return null;
  }

  /** Why the agent the page saw waiting is not the one waiting in the pane now; null when it is. */
  private refusal(expected: StopBinding, pane: TopologyPaneInfo | null, agent: AgentInfo | null, whileNotBlocked = false): string | null {
    const other = this.otherAgent(expected, pane, agent);
    if (other !== null || pane === null) return other;
    // A done or idle pane's question (agy's, Codex's plan list): the pane still done or idle; else blocked.
    if (!(whileNotBlocked ? doneAskingPane(pane, agent) : paneBlocked(pane, agent))) return answerTexts.notAsking(expected.name);
    return null;
  }

  /**
   * Why the reading `watch` holds is not the question
   * of the agent the page saw, by the last snapshot (synchronous: the last
   * gate calls it right before the keys); null when it is. The watch must be
   * main's current one, read on the page's machine entry and connection, and
   * the pane must still show the agent of `expected` in the block the
   * reading was taken in (terminal, kind, session, status and its change).
   */
  private stale(hostId: string, paneId: string, expected: StopBinding, watch: Watch): string | null {
    const machine = this.hosts.name(hostId) ?? "the machine";
    if (this.watches.get(keyOf(hostId, paneId)) !== watch) return answerTexts.notAsking(expected.name);
    if (watch.incarnation !== expected.incarnation || watch.connection !== expected.connection || watch.epoch !== expected.epoch) {
      return answerTexts.connectionChanged(machine);
    }
    const pane = this.hosts.pane(hostId, paneId);
    const agent = this.hosts.agent(hostId, paneId);
    const refusal = this.refusal(expected, pane, agent, watch.whileNotBlocked);
    if (refusal !== null) return refusal;
    const now = episodeOf(pane, agent);
    const same = now.status === expected.episode.status && now.seq === expected.episode.seq && now.since === expected.episode.since;
    if (!same || pane === null || promptEpisode(pane, agent) !== watch.episode) return answerTexts.notAsking(expected.name);
    return null;
  }

  /** One record of an answer not sent because the question changed: the part that differed and the two readings' shapes. */
  private noteRefusal(agent: string | null, place: RefusalPlace, shown: Pick<PromptMatch, "kind" | "fingerprint">, now: Pick<PromptMatch, "kind" | "fingerprint"> | null): void {
    this.refusals.record(refusalRecord(this.clock.now(), agent, place, shown, now));
  }

  /** Answers from the page: one at a time per pane. */
  async answer(request: AnswerRequest): Promise<AnswerResult> {
    const key = keyOf(request.hostId, request.paneId);
    if (this.answering.has(key)) return { type: "refused", note: answerTexts.busy };
    this.answering.add(key);
    try {
      return await (request.ask === undefined ? this.answerNow(request) : this.answerAsk(request, request.ask));
    } finally {
      this.answering.delete(key);
    }
  }

  /**
   * A fresh snapshot of the page's connection that still shows its agent in the block `watch` read; why not, or null.
   * Every answer asks it before its first read of the screen.
   */
  private async notReady(request: AnswerRequest, watch: Watch, machine: string): Promise<string | null> {
    const { hostId, paneId, binding } = request;
    const checked = await this.hosts.fresh(hostId);
    const now = this.identity(hostId);
    if (now === null || now.incarnation !== binding.incarnation) return answerTexts.connectionChanged(machine);
    if (now.connection === null) return answerTexts.offline(machine);
    if (!checked) return answerTexts.unchecked(binding.name);
    if (!this.onPageConnection(hostId, binding) || this.hosts.snapshotEpoch(hostId) !== binding.epoch) return answerTexts.connectionChanged(machine);
    return this.stale(hostId, paneId, binding, watch);
  }

  /** The plan for the dialog main read last: the call the page asked, when that dialog is one of its questions, else the dialog's own question, when it is the one the page showed. */
  private askPlan(watch: Watch | undefined, request: AnswerRequest, ask: AgyAskAnswer): AgyAskPlan | null {
    const dialog = watch === undefined || watch.episode !== request.episode ? null : readingAgyAsk(watch.reading);
    if (dialog === null) return null;
    if (ask.call !== null) return agyAskAgrees(dialog, ask.call) ? agyAskPlan({ type: "call", call: ask.call }, ask.picks) : null;
    return sameFingerprint(agyAskMatch(dialog, request.paneId).fingerprint, request.fingerprint) ? agyAskPlan({ type: "screen", dialog }, ask.picks) : null;
  }

  /** The answer to Antigravity CLI's question dialog: every key by its drive, none on a screen it does not expect. */
  private async answerAsk(request: AnswerRequest, ask: AgyAskAnswer): Promise<AnswerResult> {
    const { hostId, paneId, binding } = request;
    const key = keyOf(hostId, paneId);
    const typedAt = this.inputs?.generation(hostId, paneId);
    const machine = this.hosts.name(hostId) ?? "the machine";
    const refused = (note: string): AnswerResult => ({ type: "refused", note });
    const calls = this.hosts.backend(hostId)?.promptIO?.();
    if (this.claims.has(key)) return refused(answerTexts.answered);
    if (calls === undefined || (this.identity(hostId)?.connection ?? null) === null) return refused(answerTexts.offline(machine));
    if (!this.onPageConnection(hostId, binding)) return refused(answerTexts.connectionChanged(machine));
    const watch = this.watches.get(key);
    const plan = this.askPlan(watch, request, ask);
    const asked = { kind: "agyQuestions" as const, fingerprint: request.fingerprint };
    if (watch === undefined || plan === null) {
      this.noteRefusal(watch?.kind ?? binding.kind, "shown", asked, watch === undefined ? null : readingMatch(watch.reading));
      return { type: "changed", note: answerTexts.changed, now: watch?.reading ?? { type: "unmatched", lines: [] } };
    }
    const notReady = await this.notReady(request, watch, machine);
    if (notReady !== null) return refused(notReady);
    // What closed the gate, and whether a key has gone.
    let late = null as string | null;
    let typed = false;
    let going = false;
    const run = await driveAgyAsk(plan, {
      read: () => this.gate.reading(key, () => readPromptScreen((lines) => calls.paneRead(paneId, lines), watch.kind)),
      send: (name) => calls.paneSendKeys(paneId, [name]),
      settle: () => this.clock.sleep(grokSettleMs),
      maySend: () => {
        if (!this.onPageConnection(hostId, binding) || this.hosts.snapshotEpoch(hostId) !== binding.epoch) late = answerTexts.connectionChanged(machine);
        else late = going ? this.otherAgent(binding, this.hosts.pane(hostId, paneId), this.hosts.agent(hostId, paneId)) : this.stale(hostId, paneId, binding, watch);
        typed = typedAt !== undefined && this.inputs?.generation(hostId, paneId) !== typedAt;
        going ||= late === null && !typed;
        return late === null && !typed;
      },
    });
    const outcome = agyAskOutcome(run, typed ? agyAskTexts.typed : (late?.replace(/^Not sent: /u, "") ?? null));
    const reading: PromptReading | null = run.screen === null ? null : readingForAgent(matchPrompt(run.screen, paneId, watch.kind), watch.kind);
    // The pane's watch now (its block may have moved under the keys): the card follows the screen the drive left.
    const current = this.watches.get(key);
    const show = (next: PromptReading | null): void => {
      if (next === null || current === undefined || current.connection !== watch.connection || current.incarnation !== watch.incarnation) return;
      current.reading = next;
      this.emit();
    };
    const claim = (fingerprint: PromptFingerprint): void => {
      this.claims.set(key, { hostId, episode: (current ?? watch).episode, kind: "agyQuestions", fingerprint });
    };
    if (run.keys.length > 0) void this.hosts.refresh(hostId);
    switch (outcome.type) {
      case "sent":
        // The dialog is gone: a read made while the drive moved it is not kept as what the pane shows.
        if (!(current ?? watch).whileNotBlocked) claim(request.fingerprint);
        show(reading?.type === "matched" && reading.match.kind !== "agyQuestions" ? reading : { type: "unmatched", lines: [] });
        return { type: "sent", label: agyAskTexts.label };
      case "moved":
        show(reading);
        return { type: "sent", label: agyAskTexts.label, moved: true };
      case "unsettled": {
        // Bound to the question the screen still shows: answered once, the rest is the Terminal's.
        const left = run.screen === null ? null : agyAskDialog(run.screen);
        claim(left === null ? request.fingerprint : agyAskMatch(left, paneId).fingerprint);
        show(reading);
        return { type: "unsettled", label: agyAskTexts.label, note: outcome.note };
      }
      case "changed":
        this.noteRefusal(watch.kind ?? binding.kind, "fresh", asked, readingMatch(reading));
        show(reading);
        return { type: "changed", note: answerTexts.changed, now: reading ?? { type: "unmatched", lines: [] } };
      case "unread":
        return refused(answerTexts.unread("the pane could not be read"));
      case "withdrawn":
        return typed ? { type: "refused", note: answerTexts.typedMeanwhile, terminal: true } : refused(late ?? answerTexts.connectionChanged(machine));
      case "refused":
        show(reading);
        return { type: "refused", note: outcome.note, terminal: true };
    }
  }

  /**
   * "Answer in Terminal" on the questions Codex asks while it works: a fresh read, then the key that opens them, only
   * while it still shows their two rows above its message box, on the page's connection, with the page's agent in the
   * pane and nothing typed in its Terminal since the press. The page shows the Terminal after it either way.
   */
  async openCodexQuestions({ hostId, paneId, binding }: CodexAsyncOpenRequest): Promise<CodexAsyncOpened> {
    const key = keyOf(hostId, paneId);
    const typedAt = this.inputs?.generation(hostId, paneId);
    const calls = this.hosts.backend(hostId)?.promptIO?.();
    if (calls === undefined) return "unread";
    if (this.answering.has(key)) return "withdrawn";
    this.answering.add(key);
    try {
      const screen = await this.gate.reading(key, () => calls.paneRead(paneId, ChatLiveScreen.readLines)).catch(() => null);
      if (screen === null) return "unread";
      if (codexAsyncQuestions(screen) === null) return "gone";
      const pane = this.hosts.pane(hostId, paneId);
      const agent = this.hosts.agent(hostId, paneId);
      if (!this.onPageConnection(hostId, binding) || this.otherAgent(binding, pane, agent) !== null || agentKind(agent, pane!) !== "codex") return "withdrawn";
      if (typedAt !== undefined && this.inputs?.generation(hostId, paneId) !== typedAt) return "withdrawn";
      return await calls.paneSendKeys(paneId, [codexAsyncOpenKey]).then(
        () => "opened" as const,
        () => "unconfirmed" as const,
      );
    } finally {
      this.answering.delete(key);
    }
  }

  // The card for a question no reader knows (screen-card.ts).

  /** An answer, or a key of that card, is on its way to the pane. */
  isAnswering(hostId: string, paneId: string): boolean {
    return this.answering.has(keyOf(hostId, paneId));
  }

  /** Runs `run` as the pane's one answer under way; null, with nothing run, while there is one already. */
  async alone<T>(hostId: string, paneId: string, run: () => Promise<T>): Promise<T | null> {
    const key = keyOf(hostId, paneId);
    if (this.answering.has(key)) return null;
    this.answering.add(key);
    try {
      return await run();
    } finally {
      this.answering.delete(key);
    }
  }

  /** The pane's last reading is a question no reader knows, in the block the page saw: that card's pane. */
  showsUnknownQuestion({ hostId, paneId, episode }: ScreenCardPane): boolean {
    const watch = this.watches.get(keyOf(hostId, paneId));
    return watch !== undefined && watch.episode === episode && watch.reading?.type === "unmatched";
  }

  /** `text`, just read for that card, is a question a reader here knows: its own card's, not that one's. */
  knowsScreen({ hostId, paneId }: ScreenCardPane, text: string): boolean {
    const watch = this.watches.get(keyOf(hostId, paneId));
    return watch !== undefined && readingMatch(readingForAgent(matchPrompt(text, paneId, watch.kind), watch.kind)) !== null;
  }

  /** The watch's own read of the pane now, not at its next turn (left out while another read of it is under way). */
  async look({ hostId, paneId }: ScreenCardPane): Promise<void> {
    const watch = this.watches.get(keyOf(hostId, paneId));
    if (watch !== undefined && !watch.inFlight) await this.read(watch);
  }

  /** `text` still shows the question of Antigravity CLI's that an answer went to, its last key in doubt: the rest is the Terminal's. */
  private showsAnsweredAsk(hostId: string, paneId: string, text: string): boolean {
    const claim = this.claims.get(keyOf(hostId, paneId));
    const dialog = claim?.kind === "agyQuestions" ? agyAskDialog(text) : null;
    return claim !== undefined && dialog !== null && sameFingerprint(agyAskMatch(dialog, paneId).fingerprint, claim.fingerprint);
  }

  /**
   * Whether that card may type into the pane now, by the last snapshot and the text just read (synchronous: called
   * right before the key): its reading is one no reader knows, of the block, agent and connection the page saw. A
   * blocked pane: yes (the card's own reader still says whether the screen asks). A done or idle one: only while the
   * text is what such a pane is read for, so a message box or a finished reply never gets a key. A working one: no.
   */
  takesScreenKeys(pane: ScreenCardPane, text: string): boolean {
    const { hostId, paneId, binding } = pane;
    const watch = this.watches.get(keyOf(hostId, paneId));
    if (watch === undefined || !this.showsUnknownQuestion(pane)) return false;
    if (!this.onPageConnection(hostId, binding) || this.hosts.snapshotEpoch(hostId) !== binding.epoch) return false;
    if (this.stale(hostId, paneId, binding, watch) !== null || this.showsAnsweredAsk(hostId, paneId, text)) return false;
    return !watch.whileNotBlocked || showsDoneQuestion(readingForAgent(matchPrompt(text, paneId, watch.kind), watch.kind));
  }

  private async answerNow(request: AnswerRequest): Promise<AnswerResult> {
    const { hostId, paneId, binding, fingerprint, text } = request;
    // The user's Terminal input so far; the last gate stops the answer at any change.
    const typedAt = this.inputs?.generation(hostId, paneId);
    const machine = this.hosts.name(hostId) ?? "the machine";
    const kept = (note: string): string => (text === undefined || note.endsWith("kept.") ? note : `${note}. The text is kept.`);
    const refused = (note: string): AnswerResult => ({ type: "refused", note: kept(note) });
    const backend = this.hosts.backend(hostId);
    const calls: PromptPaneCalls | undefined = backend?.promptIO?.();
    // One answer per question.
    if (this.claims.has(keyOf(hostId, paneId))) return refused(answerTexts.answered);
    if (backend === null || calls === undefined) return refused(answerTexts.offline(machine));
    const start = this.identity(hostId);
    if (start === null || start.connection === null) return refused(answerTexts.offline(machine));
    if (!this.onPageConnection(hostId, binding)) return refused(answerTexts.connectionChanged(machine));
    // The question the page showed must be the one main read last, and offer that option; its keys are main's.
    const watch = this.watches.get(keyOf(hostId, paneId));
    // The request names the reading (its block) it answers.
    const named = watch !== undefined && watch.episode === request.episode;
    const shown = !named || watch.reading === null ? null : readingMatch(watch.reading);
    const option = shown === null || !sameFingerprint(shown.fingerprint, fingerprint) ? null : optionByKey(shown, request.key);
    if (watch === undefined || shown === null || option === null) {
      // The page's question is known by its fingerprint alone: compared as one of the same kind (a kind of its own shows in its words).
      const kind = shown?.kind ?? "menu";
      this.noteRefusal(watch?.kind ?? binding.kind, "shown", { kind, fingerprint }, shown);
      return { type: "changed", note: answerTexts.changed, now: watch?.reading ?? { type: "unmatched", lines: [] } };
    }
    // A choice answered in the Terminal (Codex's update question): nothing is ever sent for it.
    if (option.inTerminal === true || option.keys.length === 0) return { type: "refused", note: answerTexts.inTerminal, terminal: true };
    if (text !== undefined) {
      if (!option.opensComposer) return refused(answerTexts.noText(option.label));
      if (text.trim() === "") return refused(answerTexts.emptyText);
    }
    const notReady = await this.notReady(request, watch, machine);
    if (notReady !== null) return refused(notReady);
    let late = null as string | null;
    let typed = false;
    const outcome = await answerPrompt(
      // The fingerprint's read takes the pane's turn with the live and watch reads.
      {
        // Read as the watch reads it (the taller read when the frame is cut off).
        read: (pane) => this.gate.reading(keyOf(hostId, pane), () => readPromptScreen((lines) => calls.paneRead(pane, lines), watch.kind)),
        sendKeys: (keys, pane) => calls.paneSendKeys(pane, keys),
        // Grok's wait between its key and the read that checks it, on the service's clock.
        sleep: (ms) => this.clock.sleep(ms),
        // The pane's width around each read, for the readers that use it.
        columns: (pane) => paneColumns(calls, pane, watch.kind)?.() ?? Promise.resolve(null),
      },
      option,
      shown,
      // Right before the keys, nothing awaited after: still the page's connection, the snapshot came on it,
      // and it still shows the same agent in the same block,
      // and nothing was typed into its Terminal here since the answer began.
      () => {
        if (!this.onPageConnection(hostId, binding) || this.hosts.snapshotEpoch(hostId) !== binding.epoch) return false;
        late = this.stale(hostId, paneId, binding, watch);
        if (late !== null) return false;
        typed = typedAt !== undefined && this.inputs?.generation(hostId, paneId) !== typedAt;
        return !typed;
      },
      // Each refusal because the question changed: recorded, counts only.
      (place, now) => this.noteRefusal(watch.kind ?? binding.kind, place, shown, now),
    );
    switch (outcome.type) {
      case "changed": {
        const reading = readingForAgent(outcome.now, watch?.kind ?? binding.kind);
        if (watch !== undefined && this.watches.get(keyOf(hostId, paneId)) === watch) {
          watch.reading = reading;
          this.emit();
        }
        return { type: "changed", note: text === undefined ? answerTexts.changed : `${answerTexts.changed}. The text is kept.`, now: reading };
      }
      case "unread":
        return refused(answerTexts.unread(outcome.reason));
      case "withdrawn":
        // Nothing went and no claim is kept; the card offers Answer in Terminal.
        if (typed) return { type: "refused", note: kept(answerTexts.typedMeanwhile), terminal: true };
        return refused(late ?? answerTexts.connectionChanged(machine));
      case "refused":
        return refused(outcome.reason);
      case "unconfirmed":
        this.claims.set(keyOf(hostId, paneId), { hostId, episode: watch.episode, kind: shown.kind, fingerprint: shown.fingerprint });
        void this.hosts.refresh(hostId);
        return text === undefined
          ? { type: "unconfirmed", label: option.label, note: answerTexts.unconfirmed }
          : { type: "answeredOnly", label: option.label, note: answerTexts.textUnconfirmed(option.label) };
      case "sent":
        // For the feedback survey on a done or idle pane, the read-back already proved the survey is gone:
        // drop the survey reading now so the card closes and the message box reopens immediately.
        if (shown.kind === "agySurvey" && watch.whileNotBlocked && this.watches.get(keyOf(hostId, paneId)) === watch) {
          watch.reading = { type: "unmatched", lines: [] };
          this.claims.delete(keyOf(hostId, paneId));
          this.emit();
        } else {
          this.claims.set(keyOf(hostId, paneId), { hostId, episode: watch.episode, kind: shown.kind, fingerprint: shown.fingerprint });
        }
        break;
      case "unsettled": {
        // Grok's digit went, its screen did not show the frame gone: nothing more goes
        // (this question is answered once), the card shows what the screen showed and Answer in Terminal.
        this.claims.set(keyOf(hostId, paneId), { hostId, episode: watch.episode, kind: shown.kind, fingerprint: shown.fingerprint });
        if (outcome.now !== null && this.watches.get(keyOf(hostId, paneId)) === watch) {
          watch.reading = readingForAgent(outcome.now, watch.kind);
          this.emit();
        }
        void this.hosts.refresh(hostId);
        return { type: "unsettled", label: option.label, note: answerTexts.unsettled(binding.name) };
      }
    }
    void this.hosts.refresh(hostId);
    if (text === undefined) return { type: "sent", label: option.label };
    return this.sendText(request, backend, calls, option.label, machine);
  }

  /**
   * The text after a "No, tell…" option: once Herdr says the agent is idle or
   * done and a read shows its own empty text field, one agent.prompt; nothing
   * awaited between that read and the prompt but the prompt.
   */
  private async sendText(request: AnswerRequest, backend: HerdrHostBackend, calls: PromptPaneCalls, label: string, machine: string): Promise<AnswerResult> {
    const { hostId, paneId, binding } = request;
    const text = request.text ?? "";
    const notSent = (reason: string): AnswerResult => ({ type: "answeredOnly", label, note: answerTexts.textNotSent(label, reason) });
    /**
     * The text's destination by the last snapshot
     * (synchronous): the page's machine entry, connection and epoch, a
     * snapshot from it and the same writer; the same terminal, kind and
     * session; "wait" while the agent is not idle or done with no input
     * pending. Null when the text may go.
     */
    const destination = (): string | "wait" | null => {
      if (!this.onPageConnection(hostId, binding) || this.hosts.snapshotEpoch(hostId) !== binding.epoch || this.hosts.backend(hostId) !== backend) {
        return `the connection to ${machine} changed`;
      }
      const pane = this.hosts.pane(hostId, paneId);
      const agent = this.hosts.agent(hostId, paneId);
      if (pane === null) return "the agent is gone";
      const kind = agentKind(agent, pane);
      if (
        (binding.terminalID !== "" && pane.terminalID !== binding.terminalID) ||
        kind === null ||
        (binding.kind !== null && kind !== binding.kind) ||
        (binding.session !== null && agentSession(agent) !== binding.session)
      ) {
        return "another agent is in this pane now";
      }
      const status = agent?.agentStatus ?? pane.agentStatus;
      return (status !== "idle" && status !== "done") || agent?.inputPending === true ? "wait" : null;
    };
    const deadline = this.clock.now() + fieldWaitMs;
    let agyEscUsed = false;
    while (this.clock.now() < deadline) {
      await this.clock.sleep(fieldPollMs);
      if (!(await this.hosts.fresh(hostId))) continue;
      const before = destination();
      if (before === "wait") continue;
      if (before !== null) return notSent(before);
      let screen: string;
      try {
        // The field's read takes the pane's turn too.
        screen = await this.gate.reading(keyOf(hostId, paneId), () => calls.paneRead(paneId, promptReadLines));
      } catch {
        continue;
      }
      const view = binding.kind?.toLowerCase() === agyKind ? readAgyView(screen) : null;
      if (view !== null) {
        if (view.kind === "running" || agyEscUsed) return notSent(agyViewOpenText);
        const beforeEsc = destination();
        if (beforeEsc !== null) return notSent(beforeEsc === "wait" ? `${binding.name} is not waiting for text now` : beforeEsc);
        agyEscUsed = true;
        try {
          await backend.agentKeys(paneId, ["Escape"]);
        } catch {
          return notSent(agyViewOpenText);
        }
        try {
          screen = await this.gate.reading(keyOf(hostId, paneId), () => calls.paneRead(paneId, promptReadLines));
        } catch {
          return notSent(agyViewOpenText);
        }
        if (readAgyView(screen) !== null || agyViewHintRow(screen)) return notSent(agyViewOpenText);
      }
      if (!showsInputPrompt(screen, binding.kind)) continue;
      // Right before the text, nothing awaited after: the same destination, still ready.
      const after = destination();
      if (after !== null) return notSent(after === "wait" ? `${binding.name} is not waiting for text now` : after);
      const plan = planSend(text, { isAgent: true, kind: binding.kind });
      if (plan.kind === "refused") return notSent(plan.reason);
      try {
        if (plan.kind === "prompt") {
          await backend.prompt(paneId, plan.text);
        } else if (plan.kind === "input") {
          await backend.sendInput(paneId, plan.text, plan.keys);
        } else {
          await backend.sendText(paneId, plan.text);
          const beforeReturn = destination();
          if (beforeReturn !== null) return notSent(beforeReturn === "wait" ? `${binding.name} is not waiting for text now` : beforeReturn);
          await backend.agentKeys(paneId, plan.keys);
        }
      } catch (error) {
        return error instanceof APIError ? notSent(`Herdr refused the message (${error.code})`) : notSent(`${binding.name} did not take it`);
      }
      void this.hosts.refresh(hostId);
      return { type: "sent", label };
    }
    return notSent(`${binding.name} did not open its text field yet`);
  }
}
