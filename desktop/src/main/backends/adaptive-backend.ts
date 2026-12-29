// Adaptive MachineBackend wrapper for saved SSH hosts.
//
// Keeps existing Herdr hosts 100% unchanged in behavior, IDs, and performance:
// - When preference is "herdr": delegates strictly to HerdrMachineBackend.
// - When preference is "tmux": activates TmuxHostBackend directly.
// - When preference is "ssh": activates PlainSshHostBackend directly.
// - When preference is "auto" (default): tries HerdrMachineBackend first with
//   zero extra RTT. Only if Herdr is absent (HerdrNotInstalledError,
//   RemoteSocketFailedError, or herdr-core unavailable), runs one fast
//   read-only Machine Doctor probe and activates TmuxHostBackend (if tmux is
//   installed) or PlainSshHostBackend (zero-multiplexer fallback).

import {
  normalizeBackendPreference,
  type MachineBackendKind,
  type MachineBackendPreference,
  type MachineDoctorReport,
} from "../../shared/backends";
import type { ReadOnlyCommandRunner } from "../../shared/changes/reader";
import type { TranscriptFileReader, TranscriptWatch, TranscriptWatchSink } from "../../shared/chat/feed";
import type { TranscriptSessionRef } from "../../shared/chat/locator";
import type { FolderListing } from "../../shared/folder-browse";
import type { RemoteCommandRunner } from "../../shared/remote-command";
import type { AgentStartCommands } from "../../shared/start-commands";
import type {
  BackendKind,
  ClientConnector,
  HerdrHostBackend,
  HostUploads,
  IntegrationHerdr,
  PaneLayoutHerdr,
  PromptPaneCalls,
  TerminalHandle,
  TerminalSink,
} from "../herdr/backend";
import { CoreFollowerError } from "../herdr/core-follower";
import { HerdrMachineBackend, type HerdrMachineOptions } from "../herdr/core-host";
import { HerdrNotInstalledError, RemoteSocketFailedError } from "../herdr/errors";
import { socketMissingDetail } from "../herdr/transport";
import { relayOffReason, type EventSink, type EventSubscription, type PaneSubscription } from "../herdr/events";
import type { PinningHostKeyPolicy } from "../herdr/host-key-pinning";
import type { NewAgentHerdr } from "../herdr/new-agent";
import { connectSsh, type SshHostConfig } from "../herdr/ssh";
import type { TerminalDimensions } from "../herdr/terminal";
import type { SessionTopology, TopologyPaneInfo } from "../herdr/wire";
import type { StartCommandsFileAccess } from "../start-commands-write";
import { checkMachineDoctor } from "./doctor-service";
import { PlainSshHostBackend } from "./plain-ssh-backend";
import { SshCommandPool, type SshCommandExecutor } from "./ssh-exec";
import { TmuxHostBackend } from "./tmux-backend";

export interface AdaptiveMachineBackendOptions {
  readonly hostLabel?: string;
  readonly preference?: MachineBackendPreference;
  readonly connect?: ClientConnector;
  readonly herdrOptions?: HerdrMachineOptions;
  /** Test/override seams. */
  readonly makeHerdr?: () => HerdrHostBackend;
  readonly makeTmux?: (executor: SshCommandExecutor, doctor: MachineDoctorReport | null) => HerdrHostBackend;
  readonly makePlainSsh?: (executor: SshCommandExecutor, doctor: MachineDoctorReport | null) => HerdrHostBackend;
  readonly executor?: SshCommandExecutor;
}

/**
 * True ONLY when a Herdr snapshot failure explicitly confirms Herdr is absent
 * or not running on the host (never permission errors, missing socket bridge,
 * nonzero exits, authentication, host-key, or transient transport errors).
 */
export function isHerdrAbsentError(error: unknown): boolean {
  if (error instanceof HerdrNotInstalledError) return true;
  if (error instanceof RemoteSocketFailedError) {
    return error.socketMissing || error.detail === socketMissingDetail;
  }
  if (error instanceof CoreFollowerError && error.kind === "unavailable") return true;
  return false;
}

export class AdaptiveMachineBackend implements HerdrHostBackend {
  private readonly preference: MachineBackendPreference;
  private readonly connect: ClientConnector;
  private readonly executor: SshCommandExecutor;
  private readonly ownsExecutor: boolean;
  private activeKind: MachineBackendKind;
  private activeBackend: HerdrHostBackend;
  private lastDoctor: MachineDoctorReport | null = null;
  private reprobeHerdrOnNextSnapshot = false;
  private closed = false;

  constructor(
    private readonly config: SshHostConfig,
    private readonly policy: PinningHostKeyPolicy,
    private readonly options: AdaptiveMachineBackendOptions = {},
  ) {
    this.preference = normalizeBackendPreference(options.preference);
    this.connect = options.connect ?? options.herdrOptions?.route?.connect ?? ((c, p) => connectSsh(c, p));
    if (options.executor !== undefined) {
      this.executor = options.executor;
      this.ownsExecutor = false;
    } else {
      this.executor = new SshCommandPool(config, policy, this.connect);
      this.ownsExecutor = true;
    }

    if (this.preference === "tmux") {
      this.activeKind = "tmux";
      this.activeBackend = this.createTmuxBackend(null);
    } else if (this.preference === "ssh") {
      this.activeKind = "ssh";
      this.activeBackend = this.createPlainSshBackend(null);
    } else {
      // "herdr" or "auto": start on HerdrMachineBackend with zero extra RTT for Herdr hosts.
      this.activeKind = "herdr";
      this.activeBackend = this.createHerdrBackend();
    }
  }

  get kind(): BackendKind {
    return this.activeBackend.kind;
  }

  activeBackendKind(): MachineBackendKind {
    return this.activeKind;
  }

  backendPreference(): MachineBackendPreference {
    return this.preference;
  }

  doctorReport(): MachineDoctorReport | null {
    return this.lastDoctor;
  }

  async checkDoctor(): Promise<MachineDoctorReport> {
    const report = await checkMachineDoctor(this.executor, { herdrSession: this.config.herdrSession });
    this.lastDoctor = report;
    return report;
  }

  /** Pairing must never start a connection or prompt for a new host key. */
  async execConnected(command: string, stdin: string): Promise<string | null> {
    if (this.closed) return null;
    if (this.activeBackend instanceof HerdrMachineBackend) {
      return this.activeBackend.tui.execConnected(command, stdin);
    }
    if (this.executor.connectionEpoch() === null) return null;
    const result = await this.executor.exec(command, 4000, 512, stdin);
    return result.exitCode === 0 ? result.stdout : null;
  }

  watcherExecutor(): Pick<SshCommandExecutor, "exec"> {
    return this.executor;
  }

  private createHerdrBackend(): HerdrHostBackend {
    if (this.options.makeHerdr !== undefined) return this.options.makeHerdr();
    const baseOptions = this.options.herdrOptions ?? {};
    const route =
      this.options.connect === undefined
        ? baseOptions.route
        : { ...baseOptions.route, connect: this.options.connect };
    return new HerdrMachineBackend(this.config, this.policy, {
      ...baseOptions,
      startCommandsSource: baseOptions.startCommandsSource ?? this,
      ...(route === undefined ? {} : { route }),
    });
  }

  private createTmuxBackend(doctor: MachineDoctorReport | null): HerdrHostBackend {
    if (this.options.makeTmux !== undefined) return this.options.makeTmux(this.executor, doctor);
    return new TmuxHostBackend(this.config, this.policy, {
      connect: this.connect,
      executor: this.executor,
      preference: this.preference,
      initialDoctor: doctor,
      startCommandsSource: this,
    });
  }

  private createPlainSshBackend(doctor: MachineDoctorReport | null): HerdrHostBackend {
    if (this.options.makePlainSsh !== undefined) return this.options.makePlainSsh(this.executor, doctor);
    return new PlainSshHostBackend(this.config, this.policy, {
      ...(this.options.hostLabel === undefined ? {} : { hostLabel: this.options.hostLabel }),
      connect: this.connect,
      executor: this.executor,
      preference: this.preference,
      initialDoctor: doctor,
      startCommandsSource: this,
    });
  }

  private switchBackend(nextKind: MachineBackendKind, next: HerdrHostBackend): void {
    const prev = this.activeBackend;
    this.activeKind = nextKind;
    this.activeBackend = next;
    if (prev !== next) {
      try {
        prev.close();
      } catch {
        // Ignore close error on superseded backend.
      }
    }
  }

  /**
   * Called on explicit retry/reconnect so an `auto` host that previously fell
   * back to tmux/plain SSH re-checks Herdr on the next snapshot instead of
   * remaining locked on fallback forever.
   */
  resetBackendDetection(): void {
    if (this.preference === "auto" && this.activeKind !== "herdr") {
      this.reprobeHerdrOnNextSnapshot = true;
    }
  }

  private async resolveFallbackAfterHerdrAbsence(herdrError: unknown): Promise<SessionTopology> {
    // Propagate auth, host-key, cancellation, and transport errors from Doctor unchanged
    // without instantiating or invoking any fallback backend.
    const doctor = await this.checkDoctor();
    if (this.closed) throw herdrError;

    // If Doctor reports Herdr is running or recommends Herdr, surface the Herdr error
    // rather than silently dropping to tmux or Plain SSH.
    if (doctor.recommendedBackend === "herdr" || doctor.herdr.running) {
      throw herdrError;
    }

    const candidateKind: MachineBackendKind = doctor.recommendedBackend === "tmux" ? "tmux" : "ssh";
    // Preserve the already-active healthy fallback backend (and its live PTYs/tabs)
    // when an explicit `auto` retry confirms Herdr is still absent and the resolved
    // backend kind has not changed.
    if (this.activeKind === candidateKind) {
      return this.activeBackend.snapshot();
    }
    const candidate = candidateKind === "tmux" ? this.createTmuxBackend(doctor) : this.createPlainSshBackend(doctor);
    try {
      const topology = await candidate.snapshot();
      if (this.closed) {
        candidate.close();
        throw herdrError;
      }
      // Commit atomically ONLY after the replacement produces a valid snapshot.
      this.switchBackend(candidateKind, candidate);
      return topology;
    } catch (fallbackError) {
      try {
        candidate.close();
      } catch {
        // Ignore close error on rejected candidate.
      }
      throw fallbackError;
    }
  }

  async snapshot(): Promise<SessionTopology> {
    if (this.preference !== "auto") {
      return this.activeBackend.snapshot();
    }

    // Re-evaluate Herdr on explicit retry/reconnect if we previously fell back.
    if (this.activeKind !== "herdr" && this.reprobeHerdrOnNextSnapshot) {
      this.reprobeHerdrOnNextSnapshot = false;
      const herdrCandidate = this.createHerdrBackend();
      try {
        const topology = await herdrCandidate.snapshot();
        if (this.closed) {
          herdrCandidate.close();
          throw new Error("Backend closed.");
        }
        this.switchBackend("herdr", herdrCandidate);
        return topology;
      } catch (error) {
        try {
          herdrCandidate.close();
        } catch {
          // Ignore close error on failed Herdr probe.
        }
        if (!isHerdrAbsentError(error) || this.closed) throw error;
        return this.resolveFallbackAfterHerdrAbsence(error);
      }
    }

    if (this.activeKind !== "herdr") {
      return this.activeBackend.snapshot();
    }

    try {
      return await this.activeBackend.snapshot();
    } catch (error) {
      if (!isHerdrAbsentError(error) || this.closed) throw error;
      return this.resolveFallbackAfterHerdrAbsence(error);
    }
  }

  sendInput(paneID: string, text: string, keys: readonly string[]): Promise<void> {
    return this.activeBackend.sendInput(paneID, text, keys);
  }

  prompt(paneID: string, text: string): Promise<void> {
    return this.activeBackend.prompt(paneID, text);
  }

  sendText(paneID: string, text: string): Promise<void> {
    return this.activeBackend.sendText(paneID, text);
  }

  agentKeys(paneID: string, keys: readonly string[]): Promise<void> {
    return this.activeBackend.agentKeys(paneID, keys);
  }

  get paneText(): ((paneID: string, lines: number) => Promise<string>) | undefined {
    const fn = this.activeBackend.paneText;
    return fn === undefined ? undefined : (paneID, lines) => fn.call(this.activeBackend, paneID, lines);
  }

  transcripts(): TranscriptFileReader<TranscriptSessionRef> | null {
    return this.activeBackend.transcripts();
  }

  uploads(): HostUploads | null {
    return this.activeBackend.uploads?.() ?? null;
  }

  readStartCommandsFile(): Promise<Uint8Array | null> {
    return this.activeBackend.readStartCommandsFile?.() ?? Promise.resolve(null);
  }

  saveStartCommand(kind: string, command: string): Promise<AgentStartCommands> {
    if (this.activeBackend.saveStartCommand === undefined) {
      return Promise.reject(new Error("This backend cannot save start commands."));
    }
    return this.activeBackend.saveStartCommand(kind, command);
  }

  withAdariFiles<T>(what: string, work: (files: StartCommandsFileAccess) => Promise<T>, timeoutMs: number): Promise<T> {
    if (this.activeBackend.withAdariFiles === undefined) {
      return Promise.reject(new Error("This backend cannot access remote Adari files."));
    }
    return this.activeBackend.withAdariFiles(what, work, timeoutMs);
  }

  watchFile(path: string, offset: number, sink: TranscriptWatchSink): Promise<TranscriptWatch | null> {
    return this.activeBackend.watchFile?.(path, offset, sink) ?? Promise.resolve(null);
  }

  coreOnly(): boolean {
    return this.activeBackend.coreOnly?.() ?? false;
  }

  browseFolder(directory: string): Promise<FolderListing> {
    if (this.activeBackend.browseFolder === undefined) {
      return Promise.reject(new Error("This backend cannot browse remote folders."));
    }
    return this.activeBackend.browseFolder(directory);
  }

  homeFolder(): Promise<string> {
    if (this.activeBackend.homeFolder === undefined) {
      return Promise.reject(new Error("This backend cannot resolve the remote home folder."));
    }
    return this.activeBackend.homeFolder();
  }

  get integrations(): (() => IntegrationHerdr) | undefined {
    const fn = this.activeBackend.integrations;
    return fn === undefined ? undefined : () => fn.call(this.activeBackend);
  }

  get workspaceActions(): (() => NewAgentHerdr) | undefined {
    const fn = this.activeBackend.workspaceActions;
    return fn === undefined ? undefined : () => fn.call(this.activeBackend);
  }

  changesRunner(): ReadOnlyCommandRunner | null {
    return this.activeBackend.changesRunner?.() ?? null;
  }

  commands(): RemoteCommandRunner | null {
    return this.activeBackend.commands?.() ?? null;
  }

  get paneActions(): (() => PaneLayoutHerdr) | undefined {
    const fn = this.activeBackend.paneActions;
    return fn === undefined ? undefined : () => fn.call(this.activeBackend);
  }

  get promptIO(): (() => PromptPaneCalls) | undefined {
    const fn = this.activeBackend.promptIO;
    return fn === undefined ? undefined : () => fn.call(this.activeBackend);
  }

  get subscribeEvents(): ((kinds: readonly string[], sink: EventSink) => EventSubscription) | undefined {
    const fn = this.activeBackend.subscribeEvents;
    return fn === undefined ? undefined : (kinds, sink) => fn.call(this.activeBackend, kinds, sink);
  }

  get subscribeSidebar():
    | ((kinds: readonly string[], panes: readonly PaneSubscription[], sink: EventSink) => EventSubscription)
    | undefined {
    const fn = this.activeBackend.subscribeSidebar;
    if (fn === undefined) return undefined;
    return (kinds, panes, sink) => {
      if (this.activeBackend.subscribeSidebar === undefined) {
        queueMicrotask(() => sink.ended(relayOffReason));
        return { close: () => undefined };
      }
      return this.activeBackend.subscribeSidebar(kinds, panes, sink);
    };
  }

  watchGit(folder: string, sink: { changed(): void; ended(reason: string): void }): Promise<{ close(): void } | null> {
    return this.activeBackend.watchGit?.(folder, sink) ?? Promise.resolve(null);
  }

  openKeepAwake(command: string, onExit: () => void): Promise<{ close(): void } | null> {
    return this.activeBackend.openKeepAwake?.(command, onExit) ?? Promise.resolve(null);
  }

  liveness(event: "visible" | "hidden" | "wake"): Promise<void> | void {
    return this.activeBackend.liveness?.(event);
  }

  openTerminal(pane: TopologyPaneInfo, size: TerminalDimensions, sink: TerminalSink, signal?: AbortSignal): Promise<TerminalHandle> {
    return this.activeBackend.openTerminal(pane, size, sink, signal);
  }

  connectionEpoch(): number | null {
    return this.activeBackend.connectionEpoch?.() ?? null;
  }

  connectedAt(): number | null {
    return this.activeBackend.connectedAt?.() ?? null;
  }

  observedRttMs(): number | null {
    return this.activeBackend.observedRttMs?.() ?? null;
  }

  observeSnapshot(topology: SessionTopology): void {
    this.activeBackend.observeSnapshot?.(topology);
  }

  close(): void {
    this.closed = true;
    this.activeBackend.close();
    if (this.ownsExecutor) this.executor.close();
  }
}
