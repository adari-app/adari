// Main-process Plain SSH backend adapter implementing HerdrHostBackend for
// macOS and Linux VPS hosts with zero multiplexer required (no Herdr, no tmux).
//
// Exposes one clean default workspace with direct interactive login-shell PTY
// sessions (spawn, close, rename), working directory discovery, and full
// compatibility with remote git Changes, localhost port forwarding, folder
// browsing, and Usage scanning.

import {
  PlainSshSessionStore,
  parsePlainSshHomeDiscovery,
  plainSshHomeDiscoveryCommand,
  plainSshInteractiveShellCommand,
  plainSshWorkspaceId,
  tabIdForPlainSshPane,
  type MachineBackendPreference,
  type MachineDoctorReport,
  type PlainSshHostInfo,
} from "../../shared/backends";
import type { ReadOnlyCommandRunner } from "../../shared/changes/reader";
import type { TranscriptFileReader } from "../../shared/chat/feed";
import type { TranscriptSessionRef } from "../../shared/chat/locator";
import type { FolderListing } from "../../shared/folder-browse";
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
  type TerminalHandle,
  type TerminalSink,
} from "../herdr/backend";
import { TransportError } from "../herdr/errors";
import type { PinningHostKeyPolicy } from "../herdr/host-key-pinning";
import type { NewAgentHerdr } from "../herdr/new-agent";
import { connectSsh, type SshHostConfig } from "../herdr/ssh";
import type { TerminalDimensions } from "../herdr/terminal";
import type { AgentInfo, SessionTopology, TabCreation, TopologyPaneInfo } from "../herdr/wire";
import type { StartCommandsSource } from "../start-commands";
import { sftpStartCommandsFiles } from "../start-commands-sftp";
import { saveStartCommand, type StartCommandsFileAccess } from "../start-commands-write";
import { ssh2UploadSftp } from "../uploads/sftp";
import { removeUpload, uploadAttachment } from "../uploads/upload";
import { checkMachineDoctor } from "./doctor-service";
import { GenericSshPtySession, SshCommandPool, type SshCommandExecutor } from "./ssh-exec";

export interface PlainSshHostBackendOptions {
  readonly hostLabel?: string;
  readonly connect?: ClientConnector;
  readonly executor?: SshCommandExecutor;
  readonly machineKey?: string;
  readonly preference?: MachineBackendPreference;
  readonly initialDoctor?: MachineDoctorReport | null;
  readonly startCommandsSource?: StartCommandsSource;
}

const textEncoder = new TextEncoder();
const maxReplayBufferBytes = 64 * 1024;

interface LivePlainSshPty {
  readonly session: GenericSshPtySession;
  readonly ready: Promise<void>;
  isReady: boolean;
  activeSink: TerminalSink | null;
  subscriberId: number;
  readonly pendingWrites: Uint8Array[];
  pendingResize: TerminalDimensions | null;
  readonly chunks: Uint8Array[];
  bufferedBytes: number;
  exited: boolean;
}

function appendReplayBytes(live: LivePlainSshPty, chunk: Uint8Array): void {
  if (chunk.length === 0) return;
  if (chunk.length >= maxReplayBufferBytes) {
    live.chunks.length = 0;
    live.chunks.push(chunk.slice(chunk.length - maxReplayBufferBytes));
    live.bufferedBytes = maxReplayBufferBytes;
    return;
  }
  live.chunks.push(chunk.slice());
  live.bufferedBytes += chunk.length;
  while (live.bufferedBytes > maxReplayBufferBytes && live.chunks.length > 0) {
    const excess = live.bufferedBytes - maxReplayBufferBytes;
    const head = live.chunks[0]!;
    if (head.length <= excess) {
      live.chunks.shift();
      live.bufferedBytes -= head.length;
    } else {
      live.chunks[0] = head.subarray(excess);
      live.bufferedBytes -= excess;
    }
  }
}

function mergeReplayBytes(live: LivePlainSshPty): Uint8Array {
  if (live.bufferedBytes === 0 || live.chunks.length === 0) return new Uint8Array(0);
  const out = new Uint8Array(live.bufferedBytes);
  let offset = 0;
  for (const chunk of live.chunks) {
    out.set(chunk, offset);
    offset += chunk.length;
  }
  return out;
}

export class PlainSshHostBackend implements HerdrHostBackend {
  readonly kind = "ssh" as const;
  private readonly connect: ClientConnector;
  private readonly executor: SshCommandExecutor;
  private readonly ownsExecutor: boolean;
  private readonly store: PlainSshSessionStore;
  private readonly preference: MachineBackendPreference;
  private readonly activePtys = new Map<string, LivePlainSshPty>();
  private nextSubscriberId = 0;
  private reader: SshTranscriptReader | null = null;
  private hostInfo: PlainSshHostInfo | null = null;
  private lastDoctor: MachineDoctorReport | null;

  constructor(
    private readonly config: SshHostConfig,
    private readonly policy: PinningHostKeyPolicy,
    private readonly options: PlainSshHostBackendOptions = {},
  ) {
    this.connect = options.connect ?? ((c, p) => connectSsh(c, p));
    if (options.executor !== undefined) {
      this.executor = options.executor;
      this.ownsExecutor = false;
    } else {
      this.executor = new SshCommandPool(config, policy, this.connect);
      this.ownsExecutor = true;
    }
    this.preference = options.preference ?? "ssh";
    this.lastDoctor = options.initialDoctor ?? null;
    this.store = new PlainSshSessionStore(options.hostLabel ?? config.host, options.initialDoctor?.home || "~");
  }

  activeBackendKind(): "ssh" {
    return "ssh";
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
    if (report.home !== "") this.store.setDefaultCwd(report.home);
    return report;
  }

  connectionEpoch(): number | null {
    return this.executor.connectionEpoch();
  }

  connectedAt(): number | null {
    return this.executor.connectedAt();
  }

  /** Direct access to session store for unit tests and session inspection. */
  sessions(): PlainSshSessionStore {
    return this.store;
  }

  async snapshot(): Promise<SessionTopology> {
    const result = await this.executor.exec(plainSshHomeDiscoveryCommand(), 10_000, 64 * 1024);
    if (result.exitCode !== 0) {
      const detail = result.stderr.trim() || `SSH shell probe exited with code ${result.exitCode}`;
      throw new TransportError(detail);
    }
    const parsed = parsePlainSshHomeDiscovery(result.stdout);
    if (parsed === null) {
      const detail = result.stderr.trim();
      throw new TransportError(
        detail !== "" ? `SSH home discovery returned incomplete output: ${detail}` : "SSH home discovery returned no markers.",
      );
    }
    this.hostInfo = parsed;
    const defaultDir = parsed.cwd !== "" ? parsed.cwd : parsed.home;
    if (defaultDir !== "") this.store.setDefaultCwd(defaultDir);
    this.store.ensureDefaultSession();
    return this.store.toTopology();
  }

  private enqueueOrSend(live: LivePlainSshPty, bytes: Uint8Array): void {
    if (live.exited || bytes.length === 0) return;
    if (live.isReady) {
      live.session.send(bytes);
    } else {
      live.pendingWrites.push(bytes.slice());
    }
  }

  private enqueueOrResize(live: LivePlainSshPty, cols: number, rows: number): void {
    if (live.exited) return;
    if (live.isReady) {
      live.session.resize(cols, rows);
    } else {
      live.pendingResize = { cols, rows };
    }
  }

  private async writeToActivePty(paneID: string, payload: string): Promise<void> {
    const live = this.activePtys.get(paneID);
    if (live === undefined || live.exited) {
      throw new TransportError("Open the terminal for this SSH session to send input.");
    }
    const encoded = textEncoder.encode(payload);
    if (live.isReady) {
      live.session.send(encoded);
      return;
    }
    live.pendingWrites.push(encoded);
    await live.ready;
    if (live.exited) {
      throw new TransportError("SSH session closed before input could be delivered.");
    }
  }

  private terminatePanePty(paneID: string): void {
    const live = this.activePtys.get(paneID);
    if (live !== undefined) {
      this.activePtys.delete(paneID);
      live.activeSink = null;
      live.subscriberId = -1;
      live.pendingWrites.length = 0;
      live.exited = true;
      live.session.close();
    }
  }

  async sendInput(paneID: string, text: string, keys: readonly string[]): Promise<void> {
    let suffix = "";
    for (const key of keys) {
      const lower = key.trim().toLowerCase();
      if (lower === "enter" || lower === "return") suffix += "\r";
      else if (lower === "esc" || lower === "escape") suffix += "\u001b";
      else if (lower === "c-c" || lower === "ctrl+c" || lower === "ctrl-c") suffix += "\u0003";
      else if (lower === "c-d" || lower === "ctrl+d" || lower === "ctrl-d") suffix += "\u0004";
      else if (lower === "tab") suffix += "\t";
    }
    await this.writeToActivePty(paneID, text + suffix);
  }

  async prompt(paneID: string, text: string): Promise<void> {
    await this.sendInput(paneID, text, ["Enter"]);
  }

  async sendText(paneID: string, text: string): Promise<void> {
    await this.writeToActivePty(paneID, text);
  }

  async agentKeys(paneID: string, keys: readonly string[]): Promise<void> {
    await this.sendInput(paneID, "", keys);
  }

  workspaceActions(): NewAgentHerdr {
    return {
      agentList: async (): Promise<AgentInfo[]> => [],
      createTerminalTab: async (_workspaceID, label, cwd): Promise<TabCreation> => {
        const entry = this.store.spawn(label, cwd);
        const tabID = tabIdForPlainSshPane(entry.id);
        const tabIndex = this.store.list().length;
        return {
          tab: {
            tabID,
            workspaceID: plainSshWorkspaceId,
            number: tabIndex,
            label: entry.label,
            focused: true,
            paneCount: 1,
            agentStatus: "idle",
          },
          rootPane: {
            paneID: entry.id,
            terminalID: entry.id,
            workspaceID: plainSshWorkspaceId,
            tabID,
            focused: true,
            cwd: entry.cwd,
            foregroundCWD: entry.cwd,
            label: entry.label,
            title: entry.label,
            terminalTitleStripped: entry.label,
            agentStatus: "idle",
            revision: 0,
          },
        };
      },
      startAgent: async () => {
        throw new TransportError("Direct agent launch requires Herdr or tmux. Open a shell tab to run commands directly.");
      },
      closePane: async (paneID) => {
        this.terminatePanePty(paneID);
        this.store.close(paneID);
      },
      sendInput: (pane, text, keys) => this.sendInput(pane, text, keys),
    };
  }

  paneActions(): PaneLayoutHerdr {
    return {
      paneLayout: async (paneID) => {
        const entry = this.store.get(paneID);
        const tabId = tabIdForPlainSshPane(paneID);
        return {
          tabId,
          workspaceId: plainSshWorkspaceId,
          area: { x: 0, y: 0, width: 80, height: 24 },
          focusedPaneId: entry?.id ?? paneID,
          panes: [{ paneId: paneID, rect: { x: 0, y: 0, width: 80, height: 24 }, focused: true }],
          splits: [],
          zoomed: false,
        };
      },
      splitPane: async () => {
        throw new TransportError("Split panes require Herdr or tmux on this machine.");
      },
      setSplitRatio: async (tabID) => ({
        tabId: tabID,
        workspaceId: plainSshWorkspaceId,
        zoomed: false,
        focusedPaneId: this.store.list()[0]?.id ?? "",
        root: { type: "pane", paneId: this.store.list()[0]?.id ?? null },
      }),
      zoomPane: async (paneID, zoomed) => ({
        zoomed,
        focusedPaneId: paneID,
        layout: {
          tabId: tabIdForPlainSshPane(paneID),
          workspaceId: plainSshWorkspaceId,
          area: { x: 0, y: 0, width: 80, height: 24 },
          focusedPaneId: paneID,
          panes: [{ paneId: paneID, rect: { x: 0, y: 0, width: 80, height: 24 }, focused: true }],
          splits: [],
          zoomed,
        },
      }),
      closePane: async (paneID) => {
        this.terminatePanePty(paneID);
        this.store.close(paneID);
      },
      renamePane: async (paneID, label) => {
        if (label !== null) this.store.rename(paneID, label);
      },
      renameTab: async (tabID, label) => {
        this.store.rename(tabID, label);
      },
      renameWorkspace: async (_workspaceID, label) => {
        this.store.renameWorkspace(label);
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

  async homeFolder(): Promise<string> {
    if (this.hostInfo !== null && this.hostInfo.home !== "") return this.hostInfo.home;
    const reader = this.transcripts() as SshTranscriptReader;
    return reader.withSftp("Reading the home folder", (sftp) => sftpFolderReader(sftp).home(), folderBrowseTimeoutMs);
  }

  changesRunner(): ReadOnlyCommandRunner {
    return this.transcripts() as SshTranscriptReader;
  }

  commands(): RemoteCommandRunner {
    return this.transcripts() as SshTranscriptReader;
  }

  private waitForReady(ready: Promise<void>, signal?: AbortSignal): Promise<void> {
    if (signal === undefined) return ready;
    if (signal.aborted) return Promise.reject(new TransportError("Terminal attach was cancelled."));
    return new Promise<void>((resolve, reject) => {
      const onAbort = (): void => {
        reject(new TransportError("Terminal attach was cancelled."));
      };
      signal.addEventListener("abort", onAbort, { once: true });
      ready.then(
        () => {
          signal.removeEventListener("abort", onAbort);
          resolve();
        },
        (error: unknown) => {
          signal.removeEventListener("abort", onAbort);
          reject(error);
        },
      );
    });
  }

  async openTerminal(pane: TopologyPaneInfo, size: TerminalDimensions, sink: TerminalSink, signal?: AbortSignal): Promise<TerminalHandle> {
    if (signal?.aborted === true) throw new TransportError("Terminal attach was cancelled.");
    const existing = this.activePtys.get(pane.paneID);
    if (existing !== undefined && !existing.exited) {
      // Reuse the live (or currently connecting) PTY across tab switches:
      // assign a unique subscriber id, replay buffered bytes, await readiness so
      // zero bytes are dropped during connect, and resize.
      const subscriberId = (this.nextSubscriberId += 1);
      existing.activeSink = sink;
      existing.subscriberId = subscriberId;
      const buffered = mergeReplayBytes(existing);
      if (buffered.length > 0) sink.data(buffered);
      if (!existing.isReady) {
        try {
          await this.waitForReady(existing.ready, signal);
        } catch (error) {
          if (existing.subscriberId === subscriberId) {
            existing.activeSink = null;
          }
          throw error;
        }
        if (existing.exited) {
          throw new TransportError("SSH session exited while attaching.");
        }
      }
      this.enqueueOrResize(existing, size.cols, size.rows);
      return {
        input: (data) => this.enqueueOrSend(existing, data),
        resize: (cols, rows) => this.enqueueOrResize(existing, cols, rows),
        close: () => {
          if (existing.subscriberId === subscriberId) existing.activeSink = null;
        },
      };
    }

    const entry = this.store.get(pane.paneID);
    const requestedCwd = entry?.cwd ?? pane.cwd ?? null;
    const verifiedDefault = this.hostInfo?.cwd || this.hostInfo?.home || null;
    const targetCwd = requestedCwd !== null && requestedCwd.trim() !== "" && requestedCwd.trim() !== "~" ? requestedCwd.trim() : verifiedDefault;
    const command = plainSshInteractiveShellCommand(targetCwd);

    const subscriberId = (this.nextSubscriberId += 1);
    let live!: LivePlainSshPty;
    const session = new GenericSshPtySession(
      this.config,
      this.policy,
      command,
      size,
      {
        data: (bytes) => {
          appendReplayBytes(live, bytes);
          live.activeSink?.data(bytes);
        },
        exit: (reason) => {
          live.exited = true;
          live.pendingWrites.length = 0;
          if (this.activePtys.get(pane.paneID) === live) this.activePtys.delete(pane.paneID);
          const currentSink = live.activeSink;
          live.activeSink = null;
          currentSink?.exit(reason);
        },
      },
      this.connect,
    );

    const ready = (async (): Promise<void> => {
      try {
        await session.start(signal);
        if (live.exited) {
          session.close();
          return;
        }
        live.isReady = true;
        if (live.pendingResize !== null) {
          const { cols, rows } = live.pendingResize;
          live.pendingResize = null;
          live.session.resize(cols, rows);
        }
        if (live.pendingWrites.length > 0) {
          const queued = live.pendingWrites.splice(0, live.pendingWrites.length);
          for (const chunk of queued) live.session.send(chunk);
        }
      } catch (error) {
        if (this.activePtys.get(pane.paneID) === live) this.activePtys.delete(pane.paneID);
        live.activeSink = null;
        live.pendingWrites.length = 0;
        live.exited = true;
        session.close();
        throw error;
      }
    })();
    // Prevent unhandled rejection when no concurrent caller awaits `ready` besides this call.
    ready.catch(() => {});

    live = {
      session,
      ready,
      isReady: false,
      activeSink: sink,
      subscriberId,
      pendingWrites: [],
      pendingResize: null,
      chunks: [],
      bufferedBytes: 0,
      exited: false,
    };
    this.activePtys.set(pane.paneID, live);
    await ready;
    return {
      input: (data) => this.enqueueOrSend(live, data),
      resize: (cols, rows) => this.enqueueOrResize(live, cols, rows),
      close: () => {
        // Disposing the view handle on tab switch detaches only if this view is still
        // the active subscriber; the remote PTY stays alive until explicit closePane or close().
        if (live.subscriberId === subscriberId) live.activeSink = null;
      },
    };
  }

  close(): void {
    for (const live of this.activePtys.values()) {
      live.activeSink = null;
      live.exited = true;
      live.session.close();
    }
    this.activePtys.clear();
    if (this.ownsExecutor) this.executor.close();
    this.reader?.close();
    this.reader = null;
  }
}
