// Main-process tmux backend adapter implementing HerdrHostBackend for macOS and
// Linux VPS hosts running tmux (without Herdr).
//
// Reuses SshTranscriptReader for remote transcripts, uploads, folder browsing,
// Changes git commands, and Usage probes, and SshCommandPool + GenericSshPtySession
// for tmux control commands and interactive `tmux attach-session` PTYs.

import {
  parseTmuxListPanes,
  shouldCaptureTmuxPane,
  tmuxAttachCommand,
  tmuxCapturePaneCommand,
  tmuxKillPaneCommand,
  tmuxListPanesCommand,
  tmuxNewSessionCommand,
  tmuxNewWindowCommand,
  tmuxNoServerSentinel,
  tmuxNotInstalledSentinel,
  tmuxPanesToTopology,
  tmuxRenameSessionCommand,
  tmuxRenameWindowCommand,
  tmuxSendKeysCommand,
  tmuxSplitPaneCommand,
  tmuxZoomPaneCommand,
  type MachineBackendPreference,
  type MachineDoctorReport,
  type TmuxPaneBinding,
  type TmuxPaneRecord,
} from "../../shared/backends";
import type { ReadOnlyCommandRunner } from "../../shared/changes/reader";
import type { TranscriptFileReader } from "../../shared/chat/feed";
import type { TranscriptSessionRef } from "../../shared/chat/locator";
import type { FolderListing } from "../../shared/folder-browse";
import type { PaneLayout } from "../../shared/pane-layout";
import type { RemoteCommandRunner } from "../../shared/remote-command";
import { maximumStartCommandsBytes, readFirstStartCommandsFile, type AgentStartCommands } from "../../shared/start-commands";
import { SshTranscriptReader } from "../chat/ssh-reader";
import { browseFolder, folderBrowseTimeoutMs, sftpFolderReader } from "../folder-browse";
import {
  discardTimeoutMs,
  startCommandSaveTimeoutMs,
  sweepTimeoutMs,
  uploadTimeoutMs,
  type ClientConnector,
  type HerdrHostBackend,
  type HostUploads,
  type PaneLayoutHerdr,
  type PromptPaneCalls,
  type TerminalHandle,
  type TerminalSink,
} from "../herdr/backend";
import { TransportError } from "../herdr/errors";
import type { PinningHostKeyPolicy } from "../herdr/host-key-pinning";
import type { NewAgentHerdr } from "../herdr/new-agent";
import type { SplitParams } from "../herdr/pane-methods";
import { connectSsh, type SshHostConfig } from "../herdr/ssh";
import type { TerminalDimensions } from "../herdr/terminal";
import type {
  AgentInfo,
  PaneZoom,
  SessionTopology,
  SplitRatioLayout,
  TabCreation,
  TopologyPaneInfo,
  WorkspaceCreation,
} from "../herdr/wire";
import type { StartCommandsSource } from "../start-commands";
import { sftpStartCommandsFiles } from "../start-commands-sftp";
import { saveStartCommand, type StartCommandsFileAccess } from "../start-commands-write";
import { ssh2UploadSftp } from "../uploads/sftp";
import { removeUpload, uploadAttachment } from "../uploads/upload";
import { checkMachineDoctor } from "./doctor-service";
import { GenericSshPtySession, SshCommandPool, type SshCommandExecutor } from "./ssh-exec";

export interface TmuxHostBackendOptions {
  readonly connect?: ClientConnector;
  readonly executor?: SshCommandExecutor;
  readonly machineKey?: string;
  readonly captureTailLines?: number;
  readonly maxCapturedPanes?: number;
  readonly preference?: MachineBackendPreference;
  readonly initialDoctor?: MachineDoctorReport | null;
  readonly startCommandsSource?: StartCommandsSource;
}

export class TmuxHostBackend implements HerdrHostBackend {
  readonly kind = "tmux" as const;
  private readonly connect: ClientConnector;
  private readonly executor: SshCommandExecutor;
  private readonly ownsExecutor: boolean;
  private readonly terminals = new Set<GenericSshPtySession>();
  private readonly captureTailLines: number;
  private readonly maxCapturedPanes: number;
  private readonly preference: MachineBackendPreference;
  private reader: SshTranscriptReader | null = null;
  private lastRecords: TmuxPaneRecord[] = [];
  private lastTopology: SessionTopology | null = null;
  private lastDoctor: MachineDoctorReport | null;
  /** Host-wide capture-pane concurrency limiter (at most 4 concurrent execs across overlapping snapshots). */
  private activeCaptures = 0;
  private readonly captureWaiters: (() => void)[] = [];
  private readonly maxConcurrentCaptures = 4;

  constructor(
    private readonly config: SshHostConfig,
    private readonly policy: PinningHostKeyPolicy,
    private readonly options: TmuxHostBackendOptions = {},
  ) {
    this.connect = options.connect ?? ((c, p) => connectSsh(c, p));
    if (options.executor !== undefined) {
      this.executor = options.executor;
      this.ownsExecutor = false;
    } else {
      this.executor = new SshCommandPool(config, policy, this.connect);
      this.ownsExecutor = true;
    }
    this.captureTailLines = options.captureTailLines ?? 40;
    this.maxCapturedPanes = options.maxCapturedPanes ?? 12;
    this.preference = options.preference ?? "tmux";
    this.lastDoctor = options.initialDoctor ?? null;
  }

  activeBackendKind(): "tmux" {
    return "tmux";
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

  connectionEpoch(): number | null {
    return this.executor.connectionEpoch();
  }

  connectedAt(): number | null {
    return this.executor.connectedAt();
  }

  openKeepAwake(command: string, onExit: () => void): Promise<{ close(): void } | null> {
    if (this.lastDoctor !== null && this.lastDoctor.os !== "macos") return Promise.resolve(null);
    if (this.executor.openExecHold === undefined) return Promise.resolve(null);
    return this.executor.openExecHold(command, onExit);
  }

  private async runTmux(command: string): Promise<string> {
    const result = await this.executor.exec(command);
    if (result.exitCode !== 0) {
      if (result.stderr.includes(tmuxNotInstalledSentinel)) {
        throw new TransportError(`tmux is not installed on ${this.config.host}.`);
      }
      const detail = result.stderr.trim() || result.stdout.trim() || `tmux exited with status ${result.exitCode}`;
      throw new TransportError(detail);
    }
    return result.stdout;
  }

  private async withCaptureSlot<T>(work: () => Promise<T>): Promise<T> {
    if (this.activeCaptures >= this.maxConcurrentCaptures) {
      await new Promise<void>((resolve) => {
        this.captureWaiters.push(resolve);
      });
    }
    this.activeCaptures += 1;
    try {
      return await work();
    } finally {
      this.activeCaptures -= 1;
      const next = this.captureWaiters.shift();
      if (next !== undefined) next();
    }
  }

  private requireBindingForPane(paneID: string): TmuxPaneBinding {
    const rec = this.lastRecords.find((r) => r.paneId === paneID);
    if (rec === undefined) {
      throw new TransportError(`tmux pane ${paneID} is no longer present in the latest snapshot.`);
    }
    return { sessionId: rec.sessionId, windowId: rec.windowId };
  }

  private recordCreatedPane(record: TmuxPaneRecord): void {
    const idx = this.lastRecords.findIndex((r) => r.paneId === record.paneId);
    if (idx >= 0) this.lastRecords[idx] = record;
    else this.lastRecords.push(record);
  }

  private forgetPane(paneID: string): void {
    this.lastRecords = this.lastRecords.filter((r) => r.paneId !== paneID);
  }

  async snapshot(): Promise<SessionTopology> {
    const raw = await this.runTmux(tmuxListPanesCommand());
    const listingEpoch = this.executor.connectionEpoch();
    const trimmed = raw.trim();
    const isNoServer = trimmed === tmuxNoServerSentinel;
    const records = isNoServer ? [] : parseTmuxListPanes(raw);
    if (!isNoServer && records.length === 0) {
      throw new TransportError("tmux list-panes returned incomplete output.");
    }
    this.lastRecords = [...records];

    const screens = new Map<string, string>();
    const toCapture = records.filter(shouldCaptureTmuxPane).slice(0, this.maxCapturedPanes);
    if (toCapture.length > 0) {
      await Promise.all(
        toCapture.map((pane) =>
          this.withCaptureSlot(async () => {
            try {
              const out = await this.executor.exec(tmuxCapturePaneCommand(pane.paneId, this.captureTailLines, false), 5_000, 128 * 1024);
              if (out.exitCode === 0) screens.set(pane.paneId, out.stdout);
            } catch {
              // Capture is best-effort for status inference unless the listing connection itself dropped.
            }
          }),
        ),
      );
    }

    const postCaptureEpoch = this.executor.connectionEpoch();
    if (listingEpoch !== null && (postCaptureEpoch === null || postCaptureEpoch !== listingEpoch)) {
      throw new TransportError("SSH connection disconnected during tmux snapshot.");
    }

    const topology = tmuxPanesToTopology(records, screens);
    this.lastTopology = topology;
    return topology;
  }

  async sendInput(paneID: string, text: string, keys: readonly string[]): Promise<void> {
    await this.runTmux(tmuxSendKeysCommand(paneID, text, keys, this.requireBindingForPane(paneID)));
  }

  async prompt(paneID: string, text: string): Promise<void> {
    await this.runTmux(tmuxSendKeysCommand(paneID, text, ["Enter"], this.requireBindingForPane(paneID)));
  }

  async sendText(paneID: string, text: string): Promise<void> {
    await this.runTmux(tmuxSendKeysCommand(paneID, text, [], this.requireBindingForPane(paneID)));
  }

  async agentKeys(paneID: string, keys: readonly string[]): Promise<void> {
    await this.runTmux(tmuxSendKeysCommand(paneID, "", keys, this.requireBindingForPane(paneID)));
  }

  async paneText(paneID: string, lines: number): Promise<string> {
    return this.runTmux(tmuxCapturePaneCommand(paneID, lines, false));
  }

  promptIO(): PromptPaneCalls {
    return {
      paneRead: (pane, lines) => this.runTmux(tmuxCapturePaneCommand(pane, lines, false)),
      paneReadStyled: (pane, lines) => this.runTmux(tmuxCapturePaneCommand(pane, lines, true)),
      paneSendKeys: (pane, keys) => this.agentKeys(pane, keys),
      paneLayout: (pane) => this.buildPaneLayout(pane),
    };
  }

  private async buildPaneLayout(paneID: string): Promise<PaneLayout> {
    const records = this.lastRecords.length > 0 ? this.lastRecords : parseTmuxListPanes(await this.runTmux(tmuxListPanesCommand()));
    const target = records.find((r) => r.paneId === paneID);
    const sameWindow = target === undefined ? [] : records.filter((r) => r.windowId === target.windowId);
    const panes = sameWindow.length > 0 ? sameWindow : target !== undefined ? [target] : [];
    const width = panes.reduce((acc, p) => Math.max(acc, p.width), 80);
    const height = panes.reduce((acc, p) => Math.max(acc, p.height), 24);
    const tabId = target === undefined ? "tmux:tab:unknown" : `tmux:tab:${target.windowId}`;
    const workspaceId = target === undefined ? "tmux:ws:unknown" : `tmux:ws:${target.sessionId}`;
    return {
      tabId,
      workspaceId,
      area: { x: 0, y: 0, width, height },
      focusedPaneId: paneID,
      panes: panes.map((p) => ({
        paneId: p.paneId,
        rect: { x: 0, y: 0, width: p.width, height: p.height },
        focused: p.paneId === paneID,
      })),
      splits: [],
      zoomed: false,
    };
  }

  private parseCreatedRecord(stdout: string, context: string): TmuxPaneRecord {
    const parsed = parseTmuxListPanes(stdout);
    const record = parsed[0];
    if (record === undefined) throw new TransportError(`tmux did not return pane details for ${context}.`);
    return record;
  }

  workspaceActions(): NewAgentHerdr {
    return {
      agentList: async (): Promise<AgentInfo[]> => {
        const topology = await this.snapshot();
        return [...topology.agents];
      },
      createTerminalTab: async (workspaceID, label, cwd): Promise<TabCreation> => {
        const out = await this.runTmux(tmuxNewWindowCommand(workspaceID, label, cwd));
        const record = this.parseCreatedRecord(out, "new window");
        this.recordCreatedPane(record);
        const topo = tmuxPanesToTopology([record]);
        const tab = topo.tabs[0];
        const rootPane = topo.panes[0];
        if (tab === undefined || rootPane === undefined) throw new TransportError("tmux returned an incomplete window.");
        return { tab, rootPane };
      },
      startAgent: async (name, kind, paneID, args): Promise<AgentInfo> => {
        const cmd = [kind, ...(args ?? [])].join(" ").trim();
        await this.sendInput(paneID, cmd, ["Enter"]);
        const record = this.lastRecords.find((r) => r.paneId === paneID);
        return {
          agent: kind,
          agentStatus: "working",
          name,
          paneID,
          ...(record === undefined
            ? {}
            : {
                tabID: `tmux:tab:${record.windowId}`,
                workspaceID: `tmux:ws:${record.sessionId}`,
                cwd: record.currentPath,
              }),
          terminalID: paneID,
          interactiveReady: true,
        };
      },
      closePane: async (paneID): Promise<void> => {
        await this.runTmux(tmuxKillPaneCommand(paneID));
        this.forgetPane(paneID);
      },
      sendInput: (pane, text, keys) => this.sendInput(pane, text, keys),
      splitPane: async (split): Promise<TopologyPaneInfo> => this.splitPaneImpl(split),
      paneText: (paneID, lines) => this.paneText(paneID, lines),
      createWorkspace: async (label, cwd): Promise<WorkspaceCreation> => {
        const out = await this.runTmux(tmuxNewSessionCommand(label, cwd));
        const record = this.parseCreatedRecord(out, "new session");
        this.recordCreatedPane(record);
        const topo = tmuxPanesToTopology([record]);
        const workspace = topo.workspaces[0];
        const tab = topo.tabs[0];
        const rootPane = topo.panes[0];
        if (workspace === undefined || tab === undefined || rootPane === undefined) {
          throw new TransportError("tmux returned an incomplete session.");
        }
        return { workspace, tab, rootPane };
      },
    };
  }

  private async splitPaneImpl(split: SplitParams): Promise<TopologyPaneInfo> {
    const out = await this.runTmux(tmuxSplitPaneCommand(split.targetPaneId, split.direction, split.cwd ?? null));
    const record = this.parseCreatedRecord(out, "split pane");
    this.recordCreatedPane(record);
    const topo = tmuxPanesToTopology([record]);
    const pane = topo.panes[0];
    if (pane === undefined) throw new TransportError("tmux returned an incomplete split pane.");
    return pane;
  }

  paneActions(): PaneLayoutHerdr {
    return {
      paneLayout: (paneID) => this.buildPaneLayout(paneID),
      splitPane: (split) => this.splitPaneImpl(split),
      setSplitRatio: async (tabID): Promise<SplitRatioLayout> => {
        const match = this.lastTopology?.tabs.find((t) => t.tabID === tabID);
        return {
          tabId: tabID,
          workspaceId: match?.workspaceID ?? "tmux:ws:default",
          zoomed: false,
          focusedPaneId: this.lastTopology?.focusedPaneID ?? "",
          root: { type: "pane", paneId: this.lastTopology?.focusedPaneID ?? null },
        };
      },
      zoomPane: async (paneID, zoomed): Promise<PaneZoom> => {
        await this.runTmux(tmuxZoomPaneCommand(paneID));
        const layout = await this.buildPaneLayout(paneID);
        return { zoomed, focusedPaneId: paneID, layout: { ...layout, zoomed } };
      },
      closePane: async (paneID) => {
        await this.runTmux(tmuxKillPaneCommand(paneID));
        this.forgetPane(paneID);
      },
      renameTab: async (tabID, label) => {
        await this.runTmux(tmuxRenameWindowCommand(tabID, label));
      },
      renameWorkspace: async (workspaceID, label) => {
        await this.runTmux(tmuxRenameSessionCommand(workspaceID, label));
      },
    };
  }

  transcripts(): TranscriptFileReader<TranscriptSessionRef> {
    this.reader ??= new SshTranscriptReader(this.config, this.policy, {
      startCommandsSource: this.options.startCommandsSource ?? this,
      connect: this.connect,
    });
    return this.reader;
  }

  uploads(): HostUploads {
    const reader = this.transcripts() as SshTranscriptReader;
    return {
      machineKey: this.options.machineKey ?? `${this.config.username}@${this.config.host}:${this.config.port}`,
      upload: (data, extension, signal) =>
        reader.withSftp(
          "Uploading the attachment",
          (sftp) => uploadAttachment(ssh2UploadSftp(sftp), data, extension, undefined, signal === undefined ? {} : { signal }),
          uploadTimeoutMs,
        ),
      discard: (path) => reader.withSftp("Removing the attachment", (sftp) => removeUpload(ssh2UploadSftp(sftp), path), discardTimeoutMs),
      withFiles: (work) => reader.withSftp("Cleaning up old uploads", (sftp) => work(ssh2UploadSftp(sftp)), sweepTimeoutMs),
    };
  }

  readStartCommandsFile(): Promise<Uint8Array | null> {
    const reader = this.transcripts() as SshTranscriptReader;
    return readFirstStartCommandsFile((path) => reader.readSmallFile(path, maximumStartCommandsBytes + 1));
  }

  saveStartCommand(kind: string, command: string): Promise<AgentStartCommands> {
    return this.withAdariFiles("Saving the start commands", (files) => saveStartCommand(files, kind, command), startCommandSaveTimeoutMs);
  }

  withAdariFiles<T>(what: string, work: (files: StartCommandsFileAccess) => Promise<T>, timeoutMs: number): Promise<T> {
    const reader = this.transcripts() as SshTranscriptReader;
    return reader.withSftp(what, (sftp) => work(sftpStartCommandsFiles(sftp)), timeoutMs);
  }

  browseFolder(directory: string): Promise<FolderListing> {
    const reader = this.transcripts() as SshTranscriptReader;
    return reader.withSftp("Listing a folder", (sftp) => browseFolder(sftpFolderReader(sftp), directory), folderBrowseTimeoutMs);
  }

  homeFolder(): Promise<string> {
    const reader = this.transcripts() as SshTranscriptReader;
    return reader.withSftp("Reading the home folder", (sftp) => sftpFolderReader(sftp).home(), folderBrowseTimeoutMs);
  }

  changesRunner(): ReadOnlyCommandRunner {
    return this.transcripts() as SshTranscriptReader;
  }

  commands(): RemoteCommandRunner {
    return this.transcripts() as SshTranscriptReader;
  }

  async openTerminal(pane: TopologyPaneInfo, size: TerminalDimensions, sink: TerminalSink, signal?: AbortSignal): Promise<TerminalHandle> {
    const command = tmuxAttachCommand({
      sessionId: pane.workspaceID,
      windowId: pane.tabID,
      paneId: pane.paneID,
    });
    const session = new GenericSshPtySession(
      this.config,
      this.policy,
      command,
      size,
      {
        data: (bytes) => sink.data(bytes),
        exit: (reason) => {
          this.terminals.delete(session);
          sink.exit(reason);
        },
      },
      this.connect,
    );
    this.terminals.add(session);
    try {
      const handle = await session.start(signal);
      return {
        input: (data) => handle.input(data),
        resize: (cols, rows) => handle.resize(cols, rows),
        close: () => {
          this.terminals.delete(session);
          handle.close();
        },
      };
    } catch (error) {
      this.terminals.delete(session);
      session.close();
      throw error;
    }
  }

  close(): void {
    for (const session of this.terminals) session.close();
    this.terminals.clear();
    if (this.ownsExecutor) this.executor.close();
    this.reader?.close();
    this.reader = null;
  }
}
