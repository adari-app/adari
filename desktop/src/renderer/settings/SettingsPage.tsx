// Halo v2 Settings: full-window 232 px rail + 680 px content column with a fixed 248 px
// right-hand control column, live search (Cmd+F), instant save with fading "Saved" tick,
// progressive disclosure for multi-profile usage and worktree fan-out, and 5 sections:
// General, Machines, Agents, Usage & Quotas, Advanced.

import { useCallback, useEffect, useMemo, useRef, useState, useSyncExternalStore, type ReactNode } from "react";

import type { CatalogState } from "../../shared/dynamic-catalog";
import { restartKinds } from "../../shared/agent-restart";
import { feedbackFoot, feedbackKinds, feedbackMenuLabels, feedbackRowButton, feedbackRowTitles } from "../../shared/feedback";
import { speedCopySaidMs, speedCopyTexts } from "../../shared/speed-record";
import type { AppInfo, HerdrDesktopBridge, HostView } from "../../shared/ipc-contract";
import { useMoshStatus } from "../components/use-mosh-status";
import { usePushWatcher } from "./use-push-watcher";
import {
  canDeleteUploads,
  deleteConfirmButton,
  deleteConfirmMessage,
  deleteConfirmTitle,
  deleteOutcome,
  filterSettingsSearch,
  leavesDevice,
  loadSettingsPreferences,
  privacyLine,
  resolveSettingsSection,
  saveSettingsPreferences,
  sendPressesReturnFoot,
  settingsSections,
  uiScaleFromInterfaceSize,
  uploadsCountText,
  uploadsFoot,
  validateWorktreeBranchPrefix,
  validateWorktreeFolderPattern,
  versionLine,
  type InterfaceSizePreset,
  type LauncherProfileMode,
  type SettingsPreferences,
  type SettingsSection,
  type SettingsV2Section,
  type WorktreeMaxLanes,
} from "../../shared/settings";
import {
  commandFor,
  editableStartKinds,
  hasSeatMetadata,
  isAgentStartCommands,
  startCommandSaveRefusal,
  startCommandsDisplayPath,
  typedStart,
  updateCommandFor,
  updateCommandKey,
  updateCommandSaveRefusal,
  type AgentStartCommands,
  type EditableStartKind,
} from "../../shared/start-commands";
import { agentUpdateWords, updateLineKinds } from "../../shared/update-mark";
import { agentUpdateTexts, isUpdateCommandKind, updateCliName, updateKinds, updateWorkspace } from "../../shared/agent-update";
import { AgentUpdateButton } from "../components/agent-update";
import { automaticFoot, automaticLabel, lastCheckLine, offLine, offReasonText, updateStatusLine, type UpdateView } from "../../shared/updates";
import { defaultTerminalFontSize, maximumTerminalFontSize, minimumTerminalFontSize, type ViewCommand } from "../../shared/view-commands";
import { CheckIcon, ChevronLeftIcon, CloseIcon, ExternalIcon, PlusIcon, SearchIcon } from "../icons";
import { composerSettings } from "../components/composer-settings";
import { escapeOwners, keyOwners } from "../components/escape-owners";
import { startCommandsStore } from "../components/resume";
import { UpdateMark } from "../components/UpdateMark";
import { handoffStore } from "../handoff/handoff-state";
import { AgentGlyph, agentName, ChatEarlyBadge } from "../components/agent-kind";
import { IntegrationsLine, settingsIntegrationItems, useAutoInstall } from "../components/integrations";
import { autoInstallTexts } from "../../shared/integrations";
import { uploadsStore } from "./uploads-store";
import { defaultNotifySettings, isNotifyDelivery, notifyTexts, type NotifyDelivery, type NotifySettings } from "../../shared/needs-notify";
import { defaultUiPrefs, type SurfaceContrast, type UiPrefs, type UiScale } from "../../shared/ui-prefs";
import {
  defaultUsageDeckPrefs,
  isSafeProfileDir,
  maskSensitiveText,
  providerDisplayName,
  usageAccountProviderKinds,
  type UsageAccountProviderKind,
  type UsageDeckPrefs,
  type UsageDeckSnapshot,
  type UsageDiscoveredProfile,
  type UsageExtraProfile,
  type UsageProviderSnapshot,
} from "../../shared/usage-quota";

/** An agent pane whose CLI has an update (HostView.updateReady), as the sidebar names it. */
export interface UpdateReadyPane {
  readonly hostId: string;
  readonly paneId: string;
  readonly name: string;
  readonly place: string;
  /** Its agent kind ("claude", "codex"); absent: Claude Code. */
  readonly kind?: string | null;
  /** Its workspace (an Update's shell tab goes in the first marked agent's); absent: not known. */
  readonly workspaceId?: string | null;
}

export interface SettingsPageProps {
  readonly bridge: HerdrDesktopBridge;
  readonly info: AppInfo;
  readonly hosts: readonly HostView[];
  readonly section: SettingsSection;
  onSection(section: SettingsSection): void;
  /** Esc, Back to agents (Cmd+, and the menu are App's): back to the pane. */
  onClose(): void;
  /** A dialog over the page (Add or Edit machine, Pair modal) has Esc. */
  readonly covered: boolean;
  /** The terminal's text size (View > Bigger Text, Smaller Text, Actual Size). */
  readonly fontSize: number;
  onFontCommand(command: Extract<ViewCommand, "font-bigger" | "font-smaller" | "font-reset">): void;
  onAddMachine(): void;
  onPairPhone?(): void;
  onEditMachine(hostId: string): void;
  /** Remove, after its confirmation: the sidebar's removeHost. */
  onRemoveMachine(hostId: string): Promise<void>;
  readonly updateReady: readonly UpdateReadyPane[];
  onOpenPane(hostId: string, paneId: string): void;
  /** Adari's own update state (renderer/updates/update-store.ts; absent: not known yet). */
  readonly update?: UpdateView | null;
  /** The pill's Download and Restart (Restart asks first, in the main process). */
  onUpdateAction?(action: "download" | "install"): void;
  /** The pane in view under the page (an Update's shell tab goes in its workspace when no agent of the CLI is marked). */
  readonly inView?: { readonly hostId: string; readonly workspaceId: string } | null;
  /** Opens the on-demand Usage & Quotas deck. */
  onOpenUsage?(): void;
  /** Interface scale and subtle surface contrast preset. */
  readonly uiPrefs?: UiPrefs;
  onUiPrefs?(next: UiPrefs): void;
}

/** A confirmation over the page. */
type Confirm =
  | { readonly kind: "watcher"; readonly hostId: string; readonly name: string; readonly savedHostId: string; readonly revision: string }
  | { readonly kind: "delete"; readonly hostId: string; readonly name: string }
  | { readonly kind: "remove"; readonly hostId: string; readonly name: string };

const SAVED_BADGE_MS = 1200;
const REFRESH_CADENCE_OPTIONS: readonly { readonly minutes: number; readonly label: string }[] = [
  { minutes: 0, label: "Manual only" },
  { minutes: 5, label: "5 minutes" },
  { minutes: 10, label: "10 minutes" },
  { minutes: 15, label: "15 minutes" },
  { minutes: 30, label: "30 minutes" },
  { minutes: 60, label: "60 minutes" },
];
const INTERFACE_SIZE_OPTIONS: readonly { readonly id: InterfaceSizePreset; readonly label: string }[] = [
  { id: "small", label: "Small" },
  { id: "default", label: "Default" },
  { id: "large", label: "Large" },
];
const WORKTREE_LANE_OPTIONS: readonly WorktreeMaxLanes[] = [2, 3, 4];

/** A main-process refusal as the page puts it (Electron's "Error invoking remote method ..." taken off). */
function reason(failure: unknown): string {
  return String(failure instanceof Error ? failure.message : failure).replace(/^Error invoking remote method '[^']+': (Error: )?/, "");
}

function hostAddress(host: HostView): string {
  if (host.kind === "local") return "This Mac, no SSH";
  if (host.kind === "demo") return "Demo machine";
  return host.platform === null ? host.address : `${host.address} · ${host.platform}`;
}

function hostState(host: HostView): { text: string; off: boolean } {
  if (host.state === "connected") return { text: "Connected", off: false };
  if (host.state === "connecting") return { text: "Connecting…", off: false };
  if (host.notRunning !== undefined) return { text: "Herdr not running", off: false };
  return { text: "Offline", off: true };
}

function hostBackendLabel(host: HostView): string | null {
  if (host.activeBackend === "herdr") return "Herdr";
  if (host.activeBackend === "tmux") return "tmux";
  if (host.activeBackend === "ssh") return "SSH";
  return null;
}

function storageOrNull(): Storage | null {
  try {
    return typeof window !== "undefined" && window.localStorage !== undefined ? window.localStorage : null;
  } catch {
    return null;
  }
}

// --- Inline Halo v2 icons for the 232 px Settings rail and section cards ---

function RailIcon({ section }: { readonly section: SettingsV2Section }) {
  switch (section) {
    case "general":
      return (
        <svg width={15} height={15} viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth={1.6} strokeLinecap="round" strokeLinejoin="round" aria-hidden="true">
          <path d="M4 7h9M18 7h2M4 17h3M12 17h8" />
          <circle cx="15.5" cy="7" r="2.2" />
          <circle cx="9.5" cy="17" r="2.2" />
        </svg>
      );
    case "machines":
      return (
        <svg width={15} height={15} viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth={1.6} strokeLinecap="round" strokeLinejoin="round" aria-hidden="true">
          <rect x="3.5" y="4" width="17" height="7" rx="2" />
          <rect x="3.5" y="13" width="17" height="7" rx="2" />
          <path d="M7.5 7.5h.01M7.5 16.5h.01" />
        </svg>
      );
    case "agents":
      return (
        <svg width={15} height={15} viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth={1.6} strokeLinecap="round" strokeLinejoin="round" aria-hidden="true">
          <rect x="6" y="6" width="12" height="12" rx="2.5" />
          <path d="M9.5 2.5v3M14.5 2.5v3M9.5 18.5v3M14.5 18.5v3M2.5 9.5h3M2.5 14.5h3M18.5 9.5h3M18.5 14.5h3" />
        </svg>
      );
    case "usage":
      return (
        <svg width={15} height={15} viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth={1.6} strokeLinecap="round" strokeLinejoin="round" aria-hidden="true">
          <path d="M4.4 17.5a8.5 8.5 0 1 1 15.2 0" />
          <path d="M12 13.5l3.8-4.3" />
          <circle cx="12" cy="14" r="1.2" />
        </svg>
      );
    case "advanced":
      return (
        <svg width={15} height={15} viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth={1.6} strokeLinecap="round" strokeLinejoin="round" aria-hidden="true">
          <path d="M12 4l8.5 4.5L12 13 3.5 8.5z" />
          <path d="M3.5 12.5L12 17l8.5-4.5M3.5 16.5L12 21l8.5-4.5" />
        </svg>
      );
  }
}

function QrGlyph() {
  return (
    <svg width={14} height={14} viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth={1.6} strokeLinecap="round" strokeLinejoin="round" aria-hidden="true">
      <rect x="4" y="4" width="6" height="6" rx="1" />
      <rect x="14" y="4" width="6" height="6" rx="1" />
      <rect x="4" y="14" width="6" height="6" rx="1" />
      <path d="M14 14h2.5v2.5H14zM17.5 17.5H20V20h-2.5zM14 20h1M20 14v1" />
    </svg>
  );
}

function ShieldGlyph() {
  return (
    <svg width={15} height={15} viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth={1.6} strokeLinecap="round" strokeLinejoin="round" aria-hidden="true">
      <path d="M12 3.5l7 2.8v5.2c0 4.3-3 7.6-7 9-4-1.4-7-4.7-7-9V6.3z" />
    </svg>
  );
}

// --- Layout helpers ---

interface RowParts {
  readonly title: ReactNode;
  readonly badge?: ReactNode;
  readonly help?: ReactNode;
  readonly status?: ReactNode;
  readonly control?: ReactNode;
  readonly savedTick?: boolean;
  readonly fullWidth?: boolean;
  readonly className?: string;
  readonly data?: Record<`data-${string}`, string>;
}

/**
 * Copy speed timings: every kept timing record's line to the clipboard (main writes it), then "Copied" for a moment;
 * with none, "No timings yet" and nothing copied. It opens nothing and sends nothing.
 */
export function SpeedCopyButton({ bridge }: { readonly bridge: Pick<HerdrDesktopBridge, "copySpeedTimings"> }) {
  const [said, setSaid] = useState<string | null>(null);
  useEffect(() => {
    if (said === null) return;
    const timer = setTimeout(() => setSaid(null), speedCopySaidMs);
    return () => clearTimeout(timer);
  }, [said]);
  return (
    <button
      className="btn sm"
      disabled={typeof bridge.copySpeedTimings !== "function"}
      onClick={() => {
        void bridge.copySpeedTimings?.().then(
          (count) => setSaid(count > 0 ? speedCopyTexts.copied : speedCopyTexts.none),
          () => setSaid(null),
        );
      }}
    >
      {said ?? speedCopyTexts.button}
    </button>
  );
}

function row(key: string, parts: RowParts) {
  return (
    <div className={parts.className === undefined ? "set-row" : `set-row ${parts.className}`} key={key} data-set-row={key} {...parts.data}>
      {parts.savedTick ? (
        <span className="set-row-saved" role="status" aria-live="polite">
          <CheckIcon size={11} />
          Saved
        </span>
      ) : null}
      <div className={parts.fullWidth ? "set-ri full" : "set-ri"}>
        <div className="set-rt">
          <div className="set-rh">
            <span className="set-k">{parts.title}</span>
            {parts.badge ?? null}
          </div>
          {parts.help === undefined || parts.help === null ? null : <div className="set-rd">{parts.help}</div>}
          {parts.status === undefined || parts.status === null ? null : <div className="set-rs">{parts.status}</div>}
        </div>
        {parts.control === undefined || parts.control === null ? null : <div className="set-rc">{parts.control}</div>}
      </div>
    </div>
  );
}

/** A grouped card section with an uppercase mono group label above an s1 rounded card. */
function section(
  id: string,
  title: string,
  lead: ReactNode,
  body: ReactNode,
  options: { action?: ReactNode; foot?: ReactNode; subtitle?: string } = {},
) {
  return (
    <section className="set-sec" aria-labelledby={`set-h-${id}`} key={id} data-set-sec={id}>
      <div className="set-grp-h">
        <h2 id={`set-h-${id}`}>{title}</h2>
        {options.subtitle === undefined ? null : <span className="set-grp-sub">{options.subtitle}</span>}
        {options.action === undefined ? null : <div className="set-grp-r">{options.action}</div>}
      </div>
      {lead === null ? null : <p className="set-lead">{lead}</p>}
      {body}
      {options.foot === undefined || options.foot === null ? null : <p className="set-foot">{options.foot}</p>}
    </section>
  );
}

function chip(text: string, tone: "plain" | "off" | "on" = "plain") {
  return <span className={tone === "plain" ? "set-chip" : `set-chip ${tone}`}>{text}</span>;
}

/**
 * The page's own reading of the machines' uploads, for each machine that answers (never
 * a count kept from an earlier read). Read each time Uploaded images (Advanced) shows,
 * when a machine connects again, and whenever its count went stale.
 */
function useUploadCounts(bridge: HerdrDesktopBridge, hosts: readonly HostView[], counting: SettingsV2Section | null): void {
  const version = useSyncExternalStore(uploadsStore.subscribe, uploadsStore.version);
  const connected = hosts
    .filter((host) => host.state === "connected")
    .map((host) => `${host.id}\u0000${host.connection ?? 0}`)
    .join("\n");
  const read = useRef<{ section: SettingsV2Section | null; keys: Set<string> }>({ section: null, keys: new Set() });
  useEffect(() => {
    if (read.current.section !== counting) read.current = { section: counting, keys: new Set() };
    if (counting === null) return;
    const now = connected === "" ? [] : connected.split("\n");
    for (const key of read.current.keys) if (!now.includes(key)) read.current.keys.delete(key);
    for (const key of now) {
      const hostId = key.slice(0, key.indexOf("\u0000"));
      if (read.current.keys.has(key) && uploadsStore.state(hostId).kind !== "unknown") continue;
      read.current.keys.add(key);
      void uploadsStore.refresh(bridge, hostId);
    }
  }, [bridge, counting, connected, version]);
}

/**
 * A machine's uploads as one row of Uploaded images (exported for its tests): the machine, what is there,
 * and Delete now in the fixed 248 px actions column; the last Delete now's outcome under it.
 */
export function UploadsLine({ host, onDelete, label }: { host: HostView; onDelete(): void; label?: string }) {
  useSyncExternalStore(uploadsStore.subscribe, uploadsStore.version);
  const state = uploadsStore.state(host.id);
  const outcome = uploadsStore.outcome(host.id);
  const online = host.state === "connected";
  return (
    <div className="set-row tight" data-uploads={host.id}>
      <div className="set-ri">
        <div className="set-rt">
          <div className="set-rh">
            <span className="set-k">{label ?? host.name}</span>
          </div>
          <div className="set-rd">
            <span className="set-up-c">{online || state.kind === "deleting" ? uploadsCountText(state) : "Not counted while it is not connected"}</span>
          </div>
          {outcome === null ? null : (
            <div className="set-rs">
              <span className="set-up-o">{typeof outcome === "string" ? outcome : deleteOutcome(outcome)}</span>
            </div>
          )}
        </div>
        <div className="set-rc">
          <button className="btn sm" disabled={!online || !canDeleteUploads(state)} onClick={onDelete} title="Delete the uploads Adari left on this machine">
            Delete now
          </button>
        </div>
      </div>
    </div>
  );
}

function Switch({
  on,
  label,
  disabled,
  onChange,
  data,
}: {
  on: boolean;
  label: string;
  disabled?: boolean;
  onChange(on: boolean): void;
  data?: Record<`data-${string}`, string>;
}) {
  return (
    <button
      type="button"
      className={on ? "set-switch on" : "set-switch"}
      role="switch"
      aria-checked={on}
      aria-label={label}
      disabled={disabled}
      onClick={() => onChange(!on)}
      {...data}
    >
      <i />
    </button>
  );
}

/**
 * Notifications group (embedded in General; exported for tests): three switches kept by main,
 * Send a test notification, and Open Notification Settings on macOS.
 */
export function NotificationsSection({
  bridge,
  mac,
  onSaved,
}: {
  readonly bridge: HerdrDesktopBridge;
  readonly mac: boolean;
  onSaved?(key: string): void;
}) {
  const [kept, setKept] = useState<NotifySettings | null>(null);
  const [tested, setTested] = useState<string | null>(null);
  const [testing, setTesting] = useState(false);
  const [delivery, setDelivery] = useState<NotifyDelivery | null>(null);
  const live = useRef(true);
  const readDelivery = (): void => {
    void bridge.notifyDelivery?.().then(
      (value) => {
        if (live.current) setDelivery(isNotifyDelivery(value) ? value : null);
      },
      () => undefined,
    );
  };
  useEffect(() => {
    live.current = true;
    void bridge.notifySettings?.().then(
      (value) => {
        if (live.current) setKept(value);
      },
      () => undefined,
    );
    if (mac) readDelivery();
    return () => {
      live.current = false;
    };
    // readDelivery reads the same bridge.
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [bridge, mac]);
  const off = mac && delivery?.outcome === "failed";
  const now = kept ?? defaultNotifySettings;
  const change =
    (key: keyof NotifySettings) =>
    (on: boolean): void => {
      const previous = kept;
      setKept({ ...now, [key]: on });
      const write = bridge.setNotifySettings?.({ [key]: on });
      if (write === undefined) return;
      void write.then(
        (saved) => {
          if (!live.current) return;
          setKept(saved);
          onSaved?.(`notify-${key}`);
        },
        () => {
          if (live.current) setKept(previous);
        },
      );
    };
  const toggle = (key: keyof NotifySettings, title: string, help: string) =>
    row(key, { title, help, control: <Switch on={now[key]} label={title} data={{ "data-notify-switch": key }} onChange={change(key)} /> });
  return section(
    "notifications",
    notifyTexts.title,
    notifyTexts.lead,
    <div className="set-group">
      {toggle("notify", notifyTexts.notify, notifyTexts.notifyHelp)}
      {toggle("sound", notifyTexts.sound, notifyTexts.soundHelp)}
      {mac ? toggle("menuBar", notifyTexts.menuBar, notifyTexts.menuBarHelp) : null}
      {row("test", {
        title: notifyTexts.testTitle,
        help: notifyTexts.testHelp,
        status: tested === notifyTexts.offLine ? <span className="set-bad" data-notify-off="">{tested}</span> : tested,
        data: { "data-notify-test": "" },
        control: (
          <button
            type="button"
            className="btn sm"
            disabled={testing || typeof bridge.testNotification !== "function"}
            onClick={() => {
              setTesting(true);
              void bridge
                .testNotification?.()
                .then(setTested, () => setTested(notifyTexts.testFailed))
                .finally(() => {
                  setTesting(false);
                  if (mac) readDelivery();
                });
            }}
          >
            {notifyTexts.test}
          </button>
        ),
      })}
      {mac
        ? row("system", {
            title: "System Settings",
            help: notifyTexts.macLine,
            status: off && tested !== notifyTexts.offLine ? <span className="set-bad" data-notify-off="">{notifyTexts.offLine}</span> : null,
            data: { "data-notify-system": "" },
            control: (
              <button
                type="button"
                className="btn sm"
                disabled={typeof bridge.openNotificationSettings !== "function"}
                onClick={() => bridge.openNotificationSettings?.()}
                data-notify-open-settings=""
              >
                {notifyTexts.openSettings}
              </button>
            ),
          })
        : null}
    </div>,
    { foot: mac ? null : notifyTexts.otherLine },
  );
}

/**
 * Each machine's start commands, read once per machine while Agents/Chat/Updates shows
 * (the main process reads ~/.adari/agents.json), and set to what a save answered.
 */
function useStartCommands(bridge: HerdrDesktopBridge, hosts: readonly HostView[], shown: boolean) {
  const [read, setRead] = useState<ReadonlyMap<string, AgentStartCommands>>(new Map());
  const saves = useRef(new Map<string, number>());
  const connected = hosts
    .filter((host) => host.state === "connected")
    .map((host) => `${host.id}\u0000${host.connection ?? 0}`)
    .join("\n");
  useEffect(() => {
    if (!shown || connected === "" || typeof bridge.startCommands !== "function") return;
    let live = true;
    for (const key of connected.split("\n")) {
      const hostId = key.slice(0, key.indexOf("\u0000"));
      const before = saves.current.get(hostId) ?? 0;
      void bridge.startCommands(hostId).then(
        (commands) => {
          if (!live || !isAgentStartCommands(commands) || (saves.current.get(hostId) ?? 0) !== before) return;
          setRead((current) => new Map(current).set(hostId, commands));
        },
        () => undefined,
      );
    }
    return () => {
      live = false;
    };
  }, [bridge, shown, connected]);
  const set = (hostId: string, commands: AgentStartCommands): void => {
    saves.current.set(hostId, (saves.current.get(hostId) ?? 0) + 1);
    setRead((current) => new Map(current).set(hostId, commands));
  };
  return { read, set };
}

/**
 * A field's Saved line. Only the kinds restart knows (Claude Code, Codex, Grok Build)
 * promise a restart; Cursor Agent's command is typed by New agent and Resume only.
 */
export function savedText(entry: EditableStartKind, command: string, keepsSeat = false): string {
  if (command === "") {
    return keepsSeat
      ? `Saved. ${entry.name} starts with ${entry.stock} again, keeping its seat settings.`
      : `Saved. ${entry.name} starts with ${entry.stock} again.`;
  }
  return Object.hasOwn(restartKinds, entry.kind) ? `Saved. New agent, Resume and restart type ${command}.` : `Saved. New agent and Resume type ${command}.`;
}

type SaveState =
  | { readonly kind: "saving"; readonly command: string }
  | { readonly kind: "saved"; readonly text: string }
  | { readonly kind: "failed"; readonly text: string };

const fieldKey = (hostId: string, kind: string): string => `${hostId}\u0000${kind}`;

function startFileNote(host: HostView, commands: AgentStartCommands | undefined): string | null {
  if (host.state !== "connected") return "Not connected. Start commands are read and saved while it is connected.";
  if (commands === undefined) return `Reading ${startCommandsDisplayPath}…`;
  if (commands.status.type === "malformed") {
    return `${startCommandsDisplayPath} was not read: ${commands.status.reason}. Fix it on the machine first; Adari does not rewrite a file it cannot read.`;
  }
  if (commands.status.type === "unreadable") {
    return `${startCommandsDisplayPath} was not read: ${commands.status.reason}. It is read again when the machine connects again.`;
  }
  return null;
}

function startFileLine(commands: AgentStartCommands | undefined): string {
  if (commands === undefined || commands.status.type === "unreadable" || commands.status.type === "malformed") return startCommandsDisplayPath;
  if (commands.status.type === "absent") return `No ${startCommandsDisplayPath} yet: each agent starts with its own command.`;
  return `From ${startCommandsDisplayPath}`;
}

function kindNote(commands: AgentStartCommands | undefined, entry: EditableStartKind): string | null {
  if (commands === undefined || commands.status.type !== "read") return null;
  const start = typedStart(commands, entry.kind);
  if (start.type === "typed" || start.notTyped === null) return null;
  return `Not used: ${start.notTyped}. ${entry.name} starts with ${entry.stock} until it is changed here.`;
}

const EMAIL_TOKEN_PATTERN = /\S+@\S+/g;

function displayProfileLabel(label: string, hideEmails: boolean): string {
  if (!hideEmails) return label;
  const scrubbed = maskSensitiveText(label.replace(EMAIL_TOKEN_PATTERN, "hidden"));
  if (scrubbed === "" || scrubbed === "hidden" || scrubbed === "~") return "Hidden profile";
  return scrubbed;
}

function displayProfilePath(configDir: string, hideEmails: boolean): string {
  return hideEmails ? "hidden path" : configDir;
}

function isDefaultSnapshotEntry(entry: UsageProviderSnapshot, provider: UsageAccountProviderKind): boolean {
  if (entry.provider !== provider) return false;
  if (entry.profileKey !== undefined && entry.profileKey !== "") return entry.profileKey === "default";
  return entry.id === provider || entry.id.endsWith(`:${provider}`);
}

function matchesExactProfileId(candidate: string | undefined, profileId: string): boolean {
  return candidate !== undefined && (candidate === profileId || candidate.endsWith(`:${profileId}`));
}

function matchesExtraProfileSnapshot(entry: UsageProviderSnapshot, extra: UsageExtraProfile): boolean {
  if (entry.provider !== extra.provider) return false;
  if (extra.hostId !== undefined && extra.hostId !== "" && extra.hostId !== "*") {
    const hostMatch = entry.hostId === extra.hostId || (entry.seenOnHostIds?.includes(extra.hostId) ?? false);
    if (!hostMatch) return false;
  }
  return (
    entry.profileKey === extra.id ||
    matchesExactProfileId(entry.id, extra.id) ||
    (entry.mergedAccountIds?.some((id) => matchesExactProfileId(id, extra.id)) ?? false)
  );
}

function snapshotMinRemaining(entries: readonly UsageProviderSnapshot[]): number | null {
  const withWindows = entries.filter((entry) => entry.windows.length > 0);
  if (withWindows.length === 0) return null;
  const mins = withWindows.map((entry) => Math.min(...entry.windows.map((window) => Math.max(0, Math.min(100, Math.round(window.remainingPercent))))));
  return Math.min(...mins);
}

function defaultProfileRemainingPercent(snapshot: UsageDeckSnapshot | null, provider: UsageAccountProviderKind): number | null {
  if (snapshot === null) return null;
  return snapshotMinRemaining(snapshot.providers.filter((entry) => isDefaultSnapshotEntry(entry, provider)));
}

function extraProfileRemainingPercent(snapshot: UsageDeckSnapshot | null, extra: UsageExtraProfile): number | null {
  if (snapshot === null) return null;
  return snapshotMinRemaining(snapshot.providers.filter((entry) => matchesExtraProfileSnapshot(entry, extra)));
}

function isEditableElement(target: EventTarget | null): boolean {
  if (target === null || typeof target !== "object") return false;
  const el = target as { tagName?: unknown; isContentEditable?: unknown };
  if (el.isContentEditable === true) return true;
  if (typeof el.tagName === "string") {
    const tag = el.tagName.toUpperCase();
    return tag === "INPUT" || tag === "TEXTAREA" || tag === "SELECT";
  }
  return false;
}

const FOCUSABLE_SELECTOR =
  'button:not([disabled]), input:not([disabled]), select:not([disabled]), textarea:not([disabled]), a[href], [tabindex]:not([tabindex="-1"])';

function focusableInside(container: HTMLElement | null): HTMLElement[] {
  if (container === null || typeof container.querySelectorAll !== "function") return [];
  return [...container.querySelectorAll<HTMLElement>(FOCUSABLE_SELECTOR)];
}

function isValidUsagePrefs(value: unknown): value is UsageDeckPrefs {
  return value !== undefined && value !== null && typeof value === "object" && Array.isArray((value as UsageDeckPrefs).extraProfiles);
}

export function SettingsPage(props: SettingsPageProps) {
  const { bridge, info, hosts, section: shownSection } = props;
  const activeV2Section = resolveSettingsSection(shownSection);
  const mac = info.platform === "darwin";

  const ownHold = useRef(0);
  useEffect(() => {
    const release = escapeOwners.hold();
    ownHold.current = escapeOwners.latest();
    return release;
  }, []);

  const [confirm, setConfirm] = useState<Confirm | null>(null);
  const [addedKinds, setAddedKinds] = useState<ReadonlySet<string>>(new Set());
  const [checked, setChecked] = useState<{ readonly text: string; readonly at: number } | null>(null);
  const [checking, setChecking] = useState(false);
  const [catalog, setCatalog] = useState<CatalogState | null>(null);
  useEffect(() => {
    let live = true;
    let changed = false;
    const stop = bridge.onCatalogState?.((state) => {
      changed = true;
      if (live) setCatalog(state);
    });
    void bridge.catalogState?.().then((state) => {
      if (live && !changed) setCatalog(state);
    }, () => undefined);
    return () => { live = false; stop?.(); };
  }, [bridge]);
  const [now, setNow] = useState(() => Date.now());
  const [drafts, setDrafts] = useState<ReadonlyMap<string, string>>(new Map());
  const [saves, setSaves] = useState<ReadonlyMap<string, SaveState>>(new Map());
  const [licensesNote, setLicensesNote] = useState<string | null>(null);

  // Halo v2 additive state: live search, instant fading Saved tick, v2 preferences, progressive disclosures.
  const [searchQuery, setSearchQuery] = useState("");
  const [savedTick, setSavedTick] = useState<{ readonly key: string; readonly seq: number } | null>(null);
  const savedTimer = useRef<ReturnType<typeof setTimeout> | null>(null);
  const [prefs, setPrefs] = useState<SettingsPreferences>(() => loadSettingsPreferences(storageOrNull()));
  const [customCmdsOpen, setCustomCmdsOpen] = useState<boolean | null>(null);
  const [agentHostFilter, setAgentHostFilter] = useState<string>("all");
  const [seenScale120, setSeenScale120] = useState(() => props.uiPrefs?.scale === 120);
  const [seenElevatedContrast, setSeenElevatedContrast] = useState(() => props.uiPrefs?.contrast === "elevated");

  // Advanced worktree text field drafts (commit on Return/blur, Esc reverts, inline rose error if invalid).
  const [folderDraft, setFolderDraft] = useState<string | null>(null);
  const [prefixDraft, setPrefixDraft] = useState<string | null>(null);

  // Live Usage & Quotas preferences and optional cached snapshot for profiles disclosure.
  const [usagePrefs, setUsagePrefs] = useState<UsageDeckPrefs>(defaultUsageDeckPrefs);
  const usagePrefsRef = useRef<UsageDeckPrefs>(usagePrefs);
  usagePrefsRef.current = usagePrefs;
  const [usageSnapshot, setUsageSnapshot] = useState<UsageDeckSnapshot | null>(null);
  const [usageLoading, setUsageLoading] = useState(false);
  const [usageMutating, setUsageMutating] = useState(false);
  const usageLoadGen = useRef(0);
  const usageBusy = usageLoading || usageMutating;
  const [profilesUserToggled, setProfilesUserToggled] = useState<boolean | null>(null);
  const [addProfileOpen, setAddProfileOpen] = useState(false);
  const [newProfileProvider, setNewProfileProvider] = useState<UsageAccountProviderKind>("claude");
  const [newProfileHostId, setNewProfileHostId] = useState("");
  const [newProfileLabel, setNewProfileLabel] = useState("");
  const [newProfileDir, setNewProfileDir] = useState("");
  const [newProfileError, setNewProfileError] = useState<string | null>(null);

  const pressesReturn = useSyncExternalStore(composerSettings.subscribe, composerSettings.sendPressesReturn);
  useUploadCounts(bridge, hosts, activeV2Section === "advanced" && shownSection !== "about" ? "advanced" : null);
  const startCommands = useStartCommands(bridge, hosts, activeV2Section === "agents" || shownSection === "updates");
  const [autoInstall, setAutoInstall] = useAutoInstall(bridge);
  const [moshCmdCopied, setMoshCmdCopied] = useState(false);
  const nonDemoHosts = hosts.filter(h => h.kind !== "demo");
  const hasPushWatcherMachines = !info.demo && nonDemoHosts.length > 0;
  const watcher = usePushWatcher(
    bridge,
    hosts,
    hasPushWatcherMachines && activeV2Section === "machines" && !props.covered,
    usagePrefs.hideEmails,
  );
  const moshActive = !props.info.demo && mac && activeV2Section === "machines" && !props.covered;
  const { moshStatus, installingNow: moshInstallingNow, installMosh: handleInstallMosh } = useMoshStatus({
    active: moshActive,
    bridge,
    formatError: reason,
  });

  const rootRef = useRef<HTMLDivElement>(null);
  const nav = useRef<HTMLElement>(null);
  const scrollRef = useRef<HTMLDivElement>(null);
  const searchInput = useRef<HTMLInputElement>(null);
  const confirmDialogRef = useRef<HTMLDivElement>(null);
  const confirmButton = useRef<HTMLButtonElement>(null);
  const pendingScrollTarget = useRef<string | null>(null);
  const prevCoveredRef = useRef(props.covered);
  const prevShownSectionRef = useRef(shownSection);

  useEffect(() => {
    if (props.uiPrefs?.scale === 120) setSeenScale120(true);
    if (props.uiPrefs?.contrast === "elevated") setSeenElevatedContrast(true);
  }, [props.uiPrefs?.scale, props.uiPrefs?.contrast]);

  const flashSaved = useCallback((key: string) => {
    setSavedTick((current) => ({ key, seq: (current?.seq ?? 0) + 1 }));
    if (savedTimer.current !== null) clearTimeout(savedTimer.current);
    savedTimer.current = setTimeout(() => {
      savedTimer.current = null;
      setSavedTick(null);
    }, SAVED_BADGE_MS);
  }, []);

  useEffect(() => {
    return () => {
      if (savedTimer.current !== null) clearTimeout(savedTimer.current);
    };
  }, []);

  const updatePrefs = useCallback(
    (patch: Partial<SettingsPreferences>, savedKey: string) => {
      setPrefs((current) => {
        const next: SettingsPreferences = { ...current, ...patch };
        saveSettingsPreferences(storageOrNull(), next);
        return next;
      });
      flashSaved(savedKey);
    },
    [flashSaved],
  );

  // Refresh integrations on open.
  useEffect(() => {
    void bridge.refreshIntegrations?.().catch(() => undefined);
  }, [bridge]);

  // Load Usage preferences and cached snapshot when Usage & Quotas opens, becomes uncovered, or regains window focus.
  const reloadUsage = useCallback(() => {
    const gen = ++usageLoadGen.current;
    const hasPrefsReader = typeof bridge.usagePrefs === "function";
    if (hasPrefsReader) setUsageLoading(true);
    void bridge.usagePrefs?.().then(
      (loaded) => {
        if (gen !== usageLoadGen.current) return;
        if (isValidUsagePrefs(loaded)) {
          usagePrefsRef.current = loaded;
          setUsagePrefs(loaded);
        }
        setUsageLoading(false);
      },
      () => {
        if (gen === usageLoadGen.current) setUsageLoading(false);
      },
    );
    void bridge.usageSnapshot?.({ cachedOnly: true }).then(
      (snap) => {
        if (gen !== usageLoadGen.current) return;
        if (snap !== undefined && snap !== null) setUsageSnapshot(snap);
      },
      () => undefined,
    );
  }, [bridge]);

  useEffect(() => {
    if (activeV2Section !== "usage" || props.covered) return;
    reloadUsage();
    if (typeof window.addEventListener !== "function") return;
    const onFocus = (): void => reloadUsage();
    window.addEventListener("focus", onFocus);
    return () => {
      usageLoadGen.current += 1;
      window.removeEventListener("focus", onFocus);
    };
  }, [activeV2Section, props.covered, reloadUsage]);

  // Clear active search on external section change or when an overlay/palette uncovers Settings.
  useEffect(() => {
    const sectionChanged = prevShownSectionRef.current !== shownSection;
    const uncoveredNow = prevCoveredRef.current && !props.covered;
    prevShownSectionRef.current = shownSection;
    prevCoveredRef.current = props.covered;
    if (sectionChanged || uncoveredNow) {
      setSearchQuery("");
    }
  }, [shownSection, props.covered]);

  // Move focus into the rail as Settings opens.
  useEffect(() => {
    const current = nav.current?.querySelector<HTMLButtonElement>('[aria-current="page"]');
    current?.focus();
  }, []);

  useEffect(() => {
    if (confirm !== null) confirmButton.current?.focus();
  }, [confirm]);

  // Clock tick for Updates last-check line.
  const lastCheckAt = props.update?.lastCheck?.at ?? null;
  useEffect(() => {
    if (activeV2Section !== "general" && shownSection !== "updates") return;
    setNow(Date.now());
    const clock = setInterval(() => setNow(Date.now()), 60_000);
    return () => clearInterval(clock);
  }, [activeV2Section, shownSection, lastCheckAt]);

  // Keyboard handling: Cmd+F / Ctrl+F focuses Search settings (when safe); Tab wraps inside Settings; Esc closes confirm -> clears search -> closes Settings.
  const closeRef = useRef(props.onClose);
  closeRef.current = props.onClose;
  const coveredRef = useRef(props.covered);
  coveredRef.current = props.covered;
  const confirmRef = useRef(confirm);
  confirmRef.current = confirm;
  const searchRef = useRef(searchQuery);
  searchRef.current = searchQuery;

  useEffect(() => {
    if (typeof window.addEventListener !== "function") return;
    const onKey = (event: KeyboardEvent): void => {
      if (event.defaultPrevented || event.isComposing || event.keyCode === 229 || coveredRef.current || escapeOwners.heldAfter(ownHold.current)) {
        return;
      }
      const mod = mac ? event.metaKey && !event.ctrlKey : event.ctrlKey && !event.metaKey;
      if (mod && !event.altKey && !event.shiftKey && event.key.toLowerCase() === "f") {
        if (confirmRef.current !== null || keyOwners.any()) return;
        const activeEl = typeof document !== "undefined" ? document.activeElement : null;
        if (
          (isEditableElement(event.target) && event.target !== searchInput.current) ||
          (isEditableElement(activeEl) && activeEl !== searchInput.current)
        ) {
          return;
        }
        event.preventDefault();
        searchInput.current?.focus();
        searchInput.current?.select?.();
        return;
      }
      if (event.key === "Tab" && !keyOwners.any()) {
        const container = confirmRef.current !== null ? confirmDialogRef.current : rootRef.current;
        const items = focusableInside(container);
        if (items.length > 0 && typeof document !== "undefined") {
          const activeEl = document.activeElement as HTMLElement | null;
          const first = items[0]!;
          const last = items[items.length - 1]!;
          if (event.shiftKey) {
            if (activeEl === first || activeEl === null || (container !== null && typeof container.contains === "function" && !container.contains(activeEl))) {
              event.preventDefault();
              last.focus();
            }
          } else if (activeEl === last || activeEl === null || (container !== null && typeof container.contains === "function" && !container.contains(activeEl))) {
            event.preventDefault();
            first.focus();
          }
        }
        return;
      }
      if (event.key !== "Escape" || keyOwners.any()) return;
      event.preventDefault();
      if (confirmRef.current !== null) setConfirm(null);
      else if (searchRef.current.trim() !== "") setSearchQuery("");
      else closeRef.current();
    };
    window.addEventListener("keydown", onKey);
    return () => window.removeEventListener("keydown", onKey);
  }, [mac]);

  const confirmTitle = confirm === null ? "" : confirm.kind === "delete" ? deleteConfirmTitle(confirm.name)
    : confirm.kind === "watcher" ? `Remove push config from ${confirm.name}?` : `Remove ${confirm.name}?`;
  const confirmNow = (): void => {
    const asked = confirm;
    setConfirm(null);
    if (asked === null) return;
    if (asked.kind === "watcher") {
      void watcher.change(asked.hostId, "remove", asked.savedHostId, asked.revision);
    } else if (asked.kind === "delete") void uploadsStore.deleteNow(bridge, asked.hostId);
    else void props.onRemoveMachine(asked.hostId).then(() => uploadsStore.forget(asked.hostId));
  };

  const pick = (next: SettingsV2Section, targetId: string | null = null): void => {
    pendingScrollTarget.current = targetId;
    setSearchQuery("");
    if (next !== shownSection) props.onSection(next);
  };

  // Reset section scroll on navigation, or scroll the chosen search hit into view.
  const searchingNow = searchQuery.trim() !== "";
  useEffect(() => {
    const scroller = scrollRef.current;
    if (scroller === null) return;
    if (searchingNow) {
      scroller.scrollTop = 0;
      return;
    }
    const target = pendingScrollTarget.current;
    if (target !== null) {
      pendingScrollTarget.current = null;
      const escaped = target.replace(/"/g, '\\"');
      const el =
        scroller.querySelector?.<HTMLElement>(`[data-set-row="${escaped}"]`) ??
        scroller.querySelector?.<HTMLElement>(`[data-set-sec="${escaped}"]`) ??
        scroller.querySelector?.<HTMLElement>(`[data-set-anchor="${escaped}"]`) ??
        null;
      if (el !== null) {
        el.scrollIntoView?.({ block: "center" });
        return;
      }
    }
    scroller.scrollTop = 0;
  }, [shownSection, activeV2Section, searchingNow]);

  const askDelete = (host: HostView) => () => setConfirm({ kind: "delete", hostId: host.id, name: host.name });

  const saveUsagePrefs = (patch: Partial<UsageDeckPrefs>, savedKey: string): void => {
    const previous = usagePrefsRef.current;
    const optimistic: UsageDeckPrefs = { ...previous, ...patch };
    usagePrefsRef.current = optimistic;
    setUsagePrefs(optimistic);
    const write = bridge.setUsagePrefs?.(patch);
    if (write === undefined) return;
    const gen = ++usageLoadGen.current;
    void write.then(
      (saved) => {
        if (gen !== usageLoadGen.current) return;
        if (isValidUsagePrefs(saved)) {
          usagePrefsRef.current = saved;
          setUsagePrefs(saved);
        }
        flashSaved(savedKey);
      },
      () => {
        if (gen !== usageLoadGen.current) return;
        usagePrefsRef.current = previous;
        setUsagePrefs(previous);
      },
    );
  };

  const mutateExtraProfiles = async (
    transform: (latest: readonly UsageExtraProfile[]) => readonly UsageExtraProfile[],
    savedKey: string,
  ): Promise<boolean> => {
    if (usageBusy) return false;
    setUsageMutating(true);
    const gen = ++usageLoadGen.current;
    let base = usagePrefsRef.current;
    try {
      if (typeof bridge.usagePrefs === "function") {
        const fresh = await bridge.usagePrefs();
        if (gen !== usageLoadGen.current) return false;
        if (isValidUsagePrefs(fresh)) {
          base = fresh;
          usagePrefsRef.current = fresh;
          setUsagePrefs(fresh);
        }
      }
      const nextProfiles = [...transform(base.extraProfiles)];
      const optimistic: UsageDeckPrefs = { ...base, extraProfiles: nextProfiles };
      usagePrefsRef.current = optimistic;
      setUsagePrefs(optimistic);
      if (typeof bridge.setUsagePrefs !== "function") return true;
      const saved = await bridge.setUsagePrefs({ extraProfiles: nextProfiles });
      if (gen !== usageLoadGen.current) return false;
      if (isValidUsagePrefs(saved)) {
        usagePrefsRef.current = saved;
        setUsagePrefs(saved);
      }
      flashSaved(savedKey);
      return true;
    } catch {
      if (gen === usageLoadGen.current) {
        usagePrefsRef.current = base;
        setUsagePrefs(base);
      }
      return false;
    } finally {
      if (gen === usageLoadGen.current) setUsageMutating(false);
    }
  };

  // --- Shared start-commands & update-commands helpers ---

  const setDraft = (key: string, value: string | null): void =>
    setDrafts((current) => {
      const next = new Map(current);
      if (value === null) next.delete(key);
      else next.set(key, value);
      return next;
    });

  const setSave = (key: string, value: SaveState | null): void =>
    setSaves((current) => {
      const next = new Map(current);
      if (value === null) next.delete(key);
      else next.set(key, value);
      return next;
    });

  const saveField = (
    host: HostView,
    key: string,
    command: string,
    draft: string,
    current: string,
    refuse: (command: string) => string | null,
    send: ((hostId: string, command: string) => Promise<AgentStartCommands>) | null,
    savedLine: string,
  ): void => {
    if (command === current) {
      setDraft(key, null);
      return;
    }
    const running = saves.get(key);
    if (running?.kind === "saving" && running.command === command) return;
    const refusal = refuse(command);
    if (refusal !== null) {
      setSave(key, { kind: "failed", text: `Not saved: ${refusal}` });
      return;
    }
    if (send === null) {
      setSave(key, { kind: "failed", text: "Not saved: this build cannot save start commands." });
      return;
    }
    setSave(key, { kind: "saving", command });
    void send(host.id, command).then(
      (saved) => {
        if (!isAgentStartCommands(saved)) {
          setSave(key, { kind: "failed", text: "Not saved: the answer was not start commands." });
          return;
        }
        startCommands.set(host.id, saved);
        startCommandsStore.saved(host.id, handoffStore.life.connection(host.id), saved);
        setDrafts((currentDrafts) => {
          if (currentDrafts.get(key) !== draft) return currentDrafts;
          const next = new Map(currentDrafts);
          next.delete(key);
          return next;
        });
        setSave(key, { kind: "saved", text: savedLine });
        flashSaved(`field-${key}`);
      },
      (failure: unknown) => setSave(key, { kind: "failed", text: `Not saved: ${reason(failure)}` }),
    );
  };

  const commitStart = (host: HostView, entry: EditableStartKind): void => {
    const key = fieldKey(host.id, entry.kind);
    const draft = drafts.get(key);
    if (draft === undefined) return;
    const commands = startCommands.read.get(host.id);
    const command = draft.trim();
    const current = commands === undefined ? "" : (commandFor(commands, entry.kind) ?? "");
    const keepsSeat = commands !== undefined && hasSeatMetadata(commands.seats?.[entry.kind]);
    if (command === "" && keepsSeat && current === entry.stock) {
      setDraft(key, null);
      return;
    }
    const send = typeof bridge.saveStartCommand === "function" ? (hostId: string, text: string) => bridge.saveStartCommand!(hostId, entry.kind, text) : null;
    saveField(host, key, command, draft, current, startCommandSaveRefusal, send, savedText(entry, command, keepsSeat));
  };

  const startField = (host: HostView, entry: EditableStartKind, commands: AgentStartCommands | undefined, editable: boolean) => {
    const key = fieldKey(host.id, entry.kind);
    const draft = drafts.get(key);
    const saved = commands === undefined ? null : commandFor(commands, entry.kind);
    const value = draft ?? saved ?? "";
    const refusal = draft === undefined ? null : startCommandSaveRefusal(draft.trim());
    const save = saves.get(key) ?? null;
    const note = kindNote(commands, entry);
    const status =
      refusal !== null ? (
        <span className="set-bad">{refusal}</span>
      ) : save?.kind === "saving" ? (
        "Saving…"
      ) : save?.kind === "failed" ? (
        <span className="set-bad">{save.text}</span>
      ) : save?.kind === "saved" ? (
        <span className="set-good">{save.text}</span>
      ) : draft !== undefined && draft.trim() !== (saved ?? "") ? (
        "Not saved yet: Return saves it on the machine, Esc puts it back."
      ) : note === null ? null : (
        <span className="set-bad">{note}</span>
      );
    return row(entry.kind, {
      title: entry.name,
      badge: <ChatEarlyBadge kind={entry.kind} />,
      ...(entry.note === undefined ? {} : { help: entry.note }),
      status,
      data: { "data-start-kind": entry.kind },
      control: (
        <input
          className={refusal !== null ? "inp mono set-in w bad" : "inp mono set-in w"}
          data-start-input={`${host.id}/${entry.kind}`}
          aria-label={`${entry.name} start command on ${host.name}`}
          aria-invalid={refusal !== null}
          placeholder={entry.stock}
          value={value}
          disabled={!editable}
          spellCheck={false}
          autoCapitalize="off"
          autoCorrect="off"
          autoComplete="off"
          onChange={(event) => {
            setDraft(key, event.target.value);
            if (save?.kind !== "saving") setSave(key, null);
          }}
          onBlur={() => commitStart(host, entry)}
          onKeyDown={(event) => {
            if (event.key === "Enter" && !event.nativeEvent.isComposing) {
              event.preventDefault();
              commitStart(host, entry);
            } else if (event.key === "Escape" && draft !== undefined) {
              event.preventDefault();
              event.stopPropagation();
              setDraft(key, null);
              setSave(key, null);
            }
          }}
        />
      ),
    });
  };

  const commitUpdate = (host: HostView, kind: string, taken: string | null = null): void => {
    const key = fieldKey(host.id, updateCommandKey(kind));
    const draft = taken ?? drafts.get(key);
    if (draft === undefined) return;
    const commands = startCommands.read.get(host.id);
    const command = draft.trim();
    const current = commands === undefined ? "" : (updateCommandFor(commands, kind) ?? "");
    const send = typeof bridge.saveUpdateCommand === "function" ? (hostId: string, text: string) => bridge.saveUpdateCommand!(hostId, kind, text) : null;
    saveField(host, key, command, draft, current, updateCommandSaveRefusal, send, agentUpdateTexts.saved(command));
  };

  const updateField = (host: HostView, kind: string, marked: readonly UpdateReadyPane[]) => {
    const key = fieldKey(host.id, updateCommandKey(kind));
    const commands = startCommands.read.get(host.id);
    const editable = startFileNote(host, commands) === null;
    const draft = drafts.get(key);
    const saved = commands === undefined ? null : updateCommandFor(commands, kind);
    const value = draft ?? saved ?? "";
    const refusal = draft === undefined ? null : updateCommandSaveRefusal(draft.trim());
    const save = saves.get(key) ?? null;
    const cli = updateCliName(kind);
    const suggestion = host.updateSuggestions?.[kind] ?? null;
    const offered = suggestion !== null && suggestion !== saved && editable ? suggestion : null;
    const workspaceId = updateWorkspace(
      [
        ...marked.filter((pane) => pane.hostId === host.id).map((pane) => ({ workspaceId: pane.workspaceId ?? null })),
        ...(host.topology?.agents ?? [])
          .filter((agent) => (agent.agent ?? "").toLowerCase() === kind && agent.archived === undefined)
          .map((agent) => ({ workspaceId: agent.workspaceID ?? null })),
      ],
      props.inView?.hostId === host.id ? props.inView.workspaceId : null,
    );
    const line =
      refusal !== null ? (
        <span className="set-bad">{refusal}</span>
      ) : save?.kind === "saving" ? (
        "Saving…"
      ) : save?.kind === "failed" ? (
        <span className="set-bad">{save.text}</span>
      ) : save?.kind === "saved" ? (
        <span className="set-good">{save.text}</span>
      ) : draft !== undefined && draft.trim() !== (saved ?? "") ? (
        agentUpdateTexts.unsaved
      ) : editable ? null : (
        startFileNote(host, commands)
      );
    return row(`update-${host.id}-${kind}`, {
      title: host.name,
      status:
        line === null && offered === null ? null : (
          <>
            {line === null ? null : <span data-update-command-status="">{line}</span>}
            {offered === null ? null : (
              <span className="set-sugg" data-update-suggestion={kind}>
                {agentUpdateTexts.suggestion(cli)} <span className="mono">{offered}</span>
                <button type="button" className="set-int-b" data-update-suggestion-take="" onClick={() => commitUpdate(host, kind, offered)}>
                  {agentUpdateTexts.take}
                </button>
              </span>
            )}
          </>
        ),
      data: { "data-update-command": `${host.id}/${kind}` },
      control: (
        <span className="set-upd-cmd">
          <input
            className={refusal !== null ? "inp mono set-in bad" : "inp mono set-in"}
            data-update-command-input={`${host.id}/${kind}`}
            aria-label={`${cli} update command on ${host.name}`}
            aria-invalid={refusal !== null}
            placeholder="None"
            value={value}
            disabled={!editable}
            spellCheck={false}
            autoCapitalize="off"
            autoCorrect="off"
            autoComplete="off"
            onChange={(event) => {
              setDraft(key, event.target.value);
              if (save?.kind !== "saving") setSave(key, null);
            }}
            onBlur={() => commitUpdate(host, kind)}
            onKeyDown={(event) => {
              if (event.key === "Enter" && !event.nativeEvent.isComposing) {
                event.preventDefault();
                commitUpdate(host, kind);
              } else if (event.key === "Escape" && draft !== undefined) {
                event.preventDefault();
                event.stopPropagation();
                setDraft(key, null);
                setSave(key, null);
              }
            }}
          />
          {saved === null || draft !== undefined || host.state !== "connected" ? null : (
            <AgentUpdateButton
              bridge={bridge}
              host={host}
              kind={kind}
              command={saved}
              workspaceId={workspaceId}
              onOpened={props.onOpenPane}
              onCommands={(hostId, nextCommands) => startCommands.set(hostId, nextCommands)}
            />
          )}
        </span>
      ),
    });
  };

  // --- Shared Updates + Agent CLIs + Privacy blocks ---

  const commit = info.commit ?? null;
  const update = props.update ?? null;
  const updatesOn = update === null ? info.updates.enabled : update.status !== "off";
  const shownCheck = checked !== null && (update?.lastCheck === null || update?.lastCheck === undefined || update.lastCheck.at <= checked.at) ? checked.text : null;
  const switchShown = updatesOn && update !== null;
  const footText = !updatesOn ? (update?.off === null || update?.off === undefined ? offLine : offReasonText(update.off)) : automaticFoot(update?.automatic ?? true);
  const foot = <span data-update-foot="">{footText}</span>;

  const updateActions = (
    <span className="set-acts" data-update-actions="">
      {update?.status === "available" ? (
        <button
          type="button"
          className="btn sm pri"
          title={`Download Adari ${update.available ?? ""}; it installs only when you restart Adari`}
          onClick={() => props.onUpdateAction?.("download")}
        >
          Download
        </button>
      ) : null}
      {update?.status === "downloading" ? (
        <button type="button" className="btn sm" disabled>
          Downloading… {Math.floor(update.percent ?? 0)}%
        </button>
      ) : null}
      {update?.status === "downloaded" ? (
        <button
          type="button"
          className="btn sm pri"
          title="Asks first, then quits Adari and opens the new version"
          onClick={() => props.onUpdateAction?.("install")}
        >
          Restart…
        </button>
      ) : null}
      {update?.status === "installing" ? (
        <button type="button" className="btn sm" disabled>
          Restarting…
        </button>
      ) : null}
      <button
        type="button"
        className="btn sm"
        disabled={!updatesOn || checking || update?.checking === true || update?.status === "downloading" || update?.status === "installing"}
        title={updatesOn ? `Ask ${info.updates.feedUrl ?? "the update feed"} for a newer version` : offLine}
        onClick={() => {
          setChecking(true);
          void bridge.checkForUpdates().then(
            (outcome) => {
              setChecking(false);
              setChecked({ text: outcome, at: Date.now() });
            },
            () => {
              setChecking(false);
              setChecked({ text: "Could not check for updates.", at: Date.now() });
            },
          );
        }}
      >
        {checking || update?.checking === true ? "Checking…" : "Check now"}
      </button>
    </span>
  );

  const catalogLabel = "Refresh model & pricing catalog automatically";
  const catalogRefresh = catalog === null ? null : row("catalog-refresh", {
    title: "Model & pricing catalog",
    help: <span role="status">{[
      catalog.source === "github" ? "Source: GitHub" : "Source: Bundled",
      catalog.fetchedAt ? "Updated " + new Date(catalog.fetchedAt).toLocaleString() : null,
      catalog.lastError,
    ].filter(Boolean).join(" · ")}</span>,
    control: (
      <button type="button" className="btn sm" disabled={catalog.refreshing}
        title="Check GitHub for model and pricing updates"
        onClick={() => void bridge.refreshCatalogNow?.().then(setCatalog, () => undefined)}>
        {catalog.refreshing ? "Refreshing…" : "Refresh now"}
      </button>
    ),
  });
  const catalogSection = catalog === null ? null : section("catalog", "Catalog updates", null,
    <div className="set-group">
      {row("catalog-automatic", {
        title: catalogLabel,
        help: "Check GitHub 15 seconds after opening Adari, then every 30 minutes.",
        control: <Switch on={catalog.autoRefresh} label={catalogLabel}
          onChange={(on) => void bridge.setCatalogAutoRefresh?.(on).then(setCatalog, () => undefined)} />,
      })}
      {catalogRefresh}
    </div>,
  );

  const updatesCard = (
    <div className="set-group">
      {row("version", { title: "Version", control: <span className="set-v mono">{versionLine(info.version, commit)}</span> })}
      {row("update", {
        title: "Updates",
        help: <span data-update-status="">{update === null ? (info.updates.enabled ? "Not checked yet." : offLine) : updateStatusLine(update)}</span>,
        status: (
          <>
            {updatesOn ? (
              <span className="set-line-s" data-update-last="">
                {checking ? "Checking…" : shownCheck !== null ? shownCheck : update === null ? "Not checked yet." : lastCheckLine(update, now)}
              </span>
            ) : null}
            {switchShown ? null : foot}
          </>
        ),
        data: { "data-update-state": update?.status ?? (info.updates.enabled ? "unknown" : "off") },
        control: updateActions,
      })}
      {switchShown
        ? row("automatic", {
            title: automaticLabel,
            help: foot,
            savedTick: savedTick?.key === "automatic-updates",
            control: (
              <Switch
                on={update.automatic}
                label={automaticLabel}
                data={{ "data-update-automatic": "" }}
                onChange={(on) => {
                  const write = bridge.setAutomaticUpdates?.(on);
                  if (write === undefined) return;
                  void write.then(
                    () => flashSaved("automatic-updates"),
                    () => undefined,
                  );
                }}
              />
            ),
          })
        : null}
    </div>
  );

  const coveredKinds = [...updateLineKinds].sort(
    (a, b) => editableStartKinds.findIndex((entry) => entry.kind === a) - editableStartKinds.findIndex((entry) => entry.kind === b),
  );
  const paneKind = (pane: UpdateReadyPane): string => {
    const kind = (pane.kind ?? "claude").toLowerCase();
    return Object.hasOwn(agentUpdateWords, kind) ? kind : "claude";
  };
  const resumeForm = (kind: string): string | null => {
    const restart = Object.hasOwn(restartKinds, kind) ? restartKinds[kind]! : null;
    return restart === null ? null : restart.resume(restart.executable, "<session>");
  };
  const coveredNames = coveredKinds.map((kind) => agentUpdateWords[kind]!.cli);
  const uncovered = editableStartKinds.filter((entry) => !updateLineKinds.has(entry.kind)).map((entry) => entry.name);

  const renderAgentClisUpdateSection = (scopedHosts: readonly HostView[], scopedUpdateReady: readonly UpdateReadyPane[]) => {
    const otherKinds: string[] = [];
    for (const host of scopedHosts) {
      for (const kind of updateKinds(startCommands.read.get(host.id) ?? null)) {
        if (!updateLineKinds.has(kind) && !otherKinds.includes(kind)) otherKinds.push(kind);
      }
    }
    const otherHosts = (kind: string): HostView[] => scopedHosts.filter((host) => updateKinds(startCommands.read.get(host.id) ?? null).includes(kind));

    const otherUpdates =
      otherKinds.length === 0 ? null : (
        <div className="set-group" key="others" data-update-others="">
          {row("others", { className: "set-row-head", title: agentUpdateTexts.othersTitle, help: agentUpdateTexts.othersHelp, fullWidth: true })}
          {otherKinds.flatMap((kind) => {
            const name = updateCliName(kind);
            const machines = otherHosts(kind);
            const saved = machines.some((host) => {
              const commands = startCommands.read.get(host.id);
              return commands !== undefined && updateCommandFor(commands, kind) !== null;
            });
            if (!saved && !addedKinds.has(kind)) {
              return [
                row(`other-${kind}`, {
                  title: name,
                  data: { "data-update-other": kind },
                  control: (
                    <button type="button" className="btn sm" data-update-add={kind} onClick={() => setAddedKinds((current) => new Set([...current, kind]))}>
                      {agentUpdateTexts.add}
                    </button>
                  ),
                }),
              ];
            }
            return [
              row(`other-${kind}`, { title: name, help: agentUpdateTexts.help(name), data: { "data-update-other": kind, "data-update-command-help": kind }, fullWidth: true }),
              ...machines.map((host) => updateField(host, kind, [])),
            ];
          })}
        </div>
      );

    return section(
      "agent-clis",
      "Agent CLIs",
      `An agent whose CLI says on its screen that it has a newer version, read from the same few lines as before. Covered: ${coveredNames.join(" and ")}.`,
      <div className="set-groups">
        {coveredKinds.map((kind) => {
          const words = agentUpdateWords[kind]!;
          const panes = scopedUpdateReady.filter((pane) => paneKind(pane) === kind);
          const resume = resumeForm(kind);
          return (
            <div className="set-group" key={kind} data-update-kind={kind}>
              {row("cli", {
                className: "set-row-head",
                title: words.cli,
                badge: chip(words.label, panes.length > 0 ? "on" : "plain"),
                help: words.words,
                status:
                  resume === null ? null : (
                    <span data-update-resume={kind}>
                      Resume types <span className="mono">{resume}</span>. Restart on the new version, in the agent’s header, does the /exit and the Resume.
                    </span>
                  ),
                control: <span className="set-v faint">{panes.length === 0 ? "None now" : panes.length === 1 ? "1 agent" : `${panes.length} agents`}</span>,
              })}
              {kind === "claude"
                ? row("self", { title: "Updates", help: agentUpdateTexts.claude, data: { "data-update-self": kind }, fullWidth: true })
                : isUpdateCommandKind(kind)
                  ? [
                      row("update-help", { title: agentUpdateTexts.field, help: agentUpdateTexts.help(words.cli), data: { "data-update-command-help": kind }, fullWidth: true }),
                      ...scopedHosts.map((host) => updateField(host, kind, panes)),
                    ]
                  : null}
              {panes.map((pane) => (
                <button
                  type="button"
                  className="set-upd"
                  key={`${pane.hostId}/${pane.paneId}`}
                  onClick={() => props.onOpenPane(pane.hostId, pane.paneId)}
                  title={`Open ${pane.name}`}
                >
                  <UpdateMark kind={kind} />
                  <span className="set-mn">{pane.name}</span>
                  <span className="set-v faint">{pane.place}</span>
                  <span className="set-open">Open</span>
                </button>
              ))}
            </div>
          );
        })}
        {otherUpdates}
      </div>,
      { foot: uncovered.length === 0 ? null : agentUpdateTexts.unmarked(uncovered) },
    );
  };

  const leavesSection = section(
    "leaves",
    leavesDevice.title,
    leavesDevice.lead,
    <div className="set-group" data-leaves="">
      {leavesDevice.rows.map((line) => row(`leaves-${line.id}`, { title: line.title, help: line.text, fullWidth: true, data: { "data-leaves-row": line.id } }))}
    </div>,
  );

  const privacyAndAboutGroup = (
    <div className="set-group">
      {row("version", { title: "Version", control: <span className="set-v mono">{versionLine(info.version, commit)}</span> })}
      {row("privacy", {
        title: "Privacy",
        help: <span className="set-privacy">{privacyLine(update)}</span>,
        fullWidth: true,
      })}
      {row("licenses", {
        title: "Open-source licenses",
        help: "The notices and licence texts of the code and fonts this build ships, in the app’s THIRD_PARTY_NOTICES.md.",
        status: licensesNote === null ? null : <span className="set-bad">{licensesNote}</span>,
        data: { "data-licenses": "" },
        control: (
          <button
            type="button"
            className="btn sm"
            disabled={typeof bridge.openLicenses !== "function"}
            onClick={() => {
              setLicensesNote(null);
              void bridge.openLicenses?.().then(
                (why) => setLicensesNote(why),
                (failure: unknown) => setLicensesNote(`Could not open it: ${reason(failure)}`),
              );
            }}
          >
            View licenses
            <ExternalIcon size={12} />
          </button>
        ),
      })}
      {feedbackKinds.map((kind) =>
        row(`feedback-${kind}`, {
          title: feedbackRowTitles[kind],
          data: { "data-feedback": kind },
          control: (
            <>
              <button
                type="button"
                className="btn sm"
                aria-label={feedbackMenuLabels[kind]}
                title={feedbackMenuLabels[kind]}
                disabled={typeof bridge.openFeedback !== "function"}
                onClick={() => bridge.openFeedback?.(kind)}
              >
                {feedbackRowButton}
                <ExternalIcon size={12} />
              </button>
              {kind === "problem" ? <SpeedCopyButton bridge={bridge} /> : null}
            </>
          ),
        }),
      )}
    </div>
  );

  // --- 1. GENERAL ---

  const activeUiPrefs = props.uiPrefs ?? defaultUiPrefs;
  const activeUiScale: UiScale = props.uiPrefs !== undefined ? activeUiPrefs.scale : uiScaleFromInterfaceSize(prefs.interfaceSize);
  const activeContrast: SurfaceContrast = props.uiPrefs !== undefined ? activeUiPrefs.contrast : prefs.highContrast ? "high" : "standard";
  const showScale120 = seenScale120 || activeUiScale === 120;
  const showElevatedContrast = seenElevatedContrast || activeContrast === "elevated";

  const generalPage = (
    <>
      <div className="set-ph">
        <div className="set-ph-t">
          <h1>General</h1>
          <p>How Adari looks, how the message box sends, notifications, and how it stays up to date.</p>
        </div>
      </div>

      {section(
        "appearance",
        "Appearance",
        null,
        <div className="set-group">
          {row("theme", {
            title: "Theme",
            help: "Adari is dark only. Terminals keep their own colors.",
            control: (
              <span className="set-v" data-theme-value="halo-dark">
                Halo Dark
                <span className="set-sws" aria-hidden="true">
                  <i style={{ background: "#000000" }} />
                  <i style={{ background: "#F4F5F7" }} />
                  <i style={{ background: "#2D6CEB" }} />
                  <i style={{ background: "#F5CB45" }} />
                </span>
              </span>
            ),
          })}
          {row("ui-scale", {
            title: "Interface size",
            help: `Sidebar, chat, and menus. ${mac ? "⌘+ and ⌘−" : "Ctrl++ and Ctrl+-"} change the terminal only.`,
            data: { "data-ui-scale-row": "" },
            savedTick: savedTick?.key === "interface-size",
            control: (
              <div className="set-seg fill" role="group" aria-label="Interface size">
                {INTERFACE_SIZE_OPTIONS.map((option) => {
                  const optionScale = uiScaleFromInterfaceSize(option.id);
                  const active = activeUiScale === optionScale;
                  return (
                    <button
                      key={option.id}
                      type="button"
                      className={active ? "on" : ""}
                      aria-pressed={active}
                      data-ui-size-opt={option.id}
                      onClick={() => {
                        updatePrefs({ interfaceSize: option.id }, "interface-size");
                        props.onUiPrefs?.({ ...activeUiPrefs, scale: optionScale });
                      }}
                    >
                      {option.label}
                    </button>
                  );
                })}
                {showScale120 ? (
                  <button
                    type="button"
                    className={activeUiScale === 120 ? "on" : ""}
                    aria-pressed={activeUiScale === 120}
                    data-ui-size-opt="120"
                    onClick={() => {
                      updatePrefs({ interfaceSize: "large" }, "interface-size");
                      props.onUiPrefs?.({ ...activeUiPrefs, scale: 120 });
                    }}
                  >
                    120%
                  </button>
                ) : null}
              </div>
            ),
          })}
          {row("surface-contrast", {
            title: "Contrast",
            help: "Higher brightens hairlines and secondary text while keeping true black.",
            data: { "data-ui-contrast-row": "" },
            savedTick: savedTick?.key === "contrast",
            control: (
              <div className="set-seg fill" role="group" aria-label="Contrast">
                <button
                  type="button"
                  className={activeContrast === "standard" ? "on" : ""}
                  aria-pressed={activeContrast === "standard"}
                  data-ui-contrast-opt="standard"
                  onClick={() => {
                    updatePrefs({ highContrast: false }, "contrast");
                    props.onUiPrefs?.({ ...activeUiPrefs, contrast: "standard" });
                  }}
                >
                  Standard
                </button>
                {showElevatedContrast ? (
                  <button
                    type="button"
                    className={activeContrast === "elevated" ? "on" : ""}
                    aria-pressed={activeContrast === "elevated"}
                    data-ui-contrast-opt="elevated"
                    onClick={() => {
                      updatePrefs({ highContrast: false }, "contrast");
                      props.onUiPrefs?.({ ...activeUiPrefs, contrast: "elevated" });
                    }}
                  >
                    Elevated
                  </button>
                ) : null}
                <button
                  type="button"
                  className={activeContrast === "high" ? "on" : ""}
                  aria-pressed={activeContrast === "high"}
                  data-ui-contrast-opt="high"
                  onClick={() => {
                    updatePrefs({ highContrast: true }, "contrast");
                    props.onUiPrefs?.({ ...activeUiPrefs, contrast: "high" });
                  }}
                >
                  Higher
                </button>
              </div>
            ),
          })}
        </div>,
      )}

      {section(
        "terminal",
        "Terminal",
        null,
        <div className="set-group">
          {row("size", {
            title: "Font size",
            help: "JetBrains Mono, in this window’s terminals.",
            savedTick: savedTick?.key === "font-size",
            control: (
              <>
                <button
                  type="button"
                  className="btn ghost sm"
                  disabled={props.fontSize === defaultTerminalFontSize}
                  onClick={() => {
                    props.onFontCommand("font-reset");
                    flashSaved("font-size");
                  }}
                  title={`Actual Size (${mac ? "⌘0" : "Ctrl+0"})`}
                >
                  Reset
                </button>
                <div className="set-step" role="group" aria-label="Font size">
                  <button
                    type="button"
                    aria-label="Smaller Text"
                    title={`Smaller Text (${mac ? "⌘−" : "Ctrl+−"})`}
                    disabled={props.fontSize <= minimumTerminalFontSize}
                    onClick={() => {
                      props.onFontCommand("font-smaller");
                      flashSaved("font-size");
                    }}
                  >
                    −
                  </button>
                  <span className="set-step-v" aria-live="polite" data-font-size={props.fontSize}>
                    {props.fontSize} pt
                  </span>
                  <button
                    type="button"
                    aria-label="Bigger Text"
                    title={`Bigger Text (${mac ? "⌘+" : "Ctrl++"})`}
                    disabled={props.fontSize >= maximumTerminalFontSize}
                    onClick={() => {
                      props.onFontCommand("font-bigger");
                      flashSaved("font-size");
                    }}
                  >
                    +
                  </button>
                </div>
              </>
            ),
          })}
          <div className="set-preview-wrap">
            <div className="set-preview" style={{ fontSize: props.fontSize }} data-terminal-preview="">
              <span className="p">~/acme-api ❯</span> npm test -- retry{"\n"}
              <span className="ok">✓</span> 214 passed <span className="p">· 2.1s</span>
            </div>
          </div>
        </div>,
        { foot: "Terminal copies automatically on select." },
      )}

      {section(
        "message-box",
        "Message box",
        null,
        <div className="set-group">
          {row("send-with", {
            title: "Send with",
            help: pressesReturn
              ? "Return sends. Shift+Return adds a new line."
              : `${mac ? "⌘Return" : "Ctrl+Return"} sends. Return adds a new line.`,
            savedTick: savedTick?.key === "send-with",
            control: (
              <div className="set-seg fill" role="group" aria-label="Send with">
                <button
                  type="button"
                  className={pressesReturn ? "on" : ""}
                  aria-pressed={pressesReturn}
                  data-send-with="return"
                  onClick={() => {
                    composerSettings.setSendPressesReturn(true);
                    flashSaved("send-with");
                  }}
                >
                  Return
                </button>
                <button
                  type="button"
                  className={!pressesReturn ? "on" : ""}
                  aria-pressed={!pressesReturn}
                  data-send-with="mod-return"
                  onClick={() => {
                    composerSettings.setSendPressesReturn(false);
                    flashSaved("send-with");
                  }}
                >
                  {mac ? "⌘ Return" : "Ctrl+Return"}
                </button>
              </div>
            ),
          })}
        </div>,
      )}

      <NotificationsSection bridge={bridge} mac={mac} onSaved={flashSaved} />

      {section("updates", "Updates", null, updatesCard)}
    </>
  );

  // --- 2. MACHINES ---

  const machinesPage = (
    <>
      <div className="set-ph" data-set-anchor="machines-header">
        <div className="set-ph-t">
          <h1>Machines</h1>
          <p>Macs and Linux servers Adari reaches over SSH, through Herdr, tmux or a plain shell, whichever the machine has.</p>
        </div>
        <div className="set-ph-acts">
          {props.onPairPhone ? (
            <button type="button" className="btn sm" onClick={props.onPairPhone} aria-haspopup="dialog" data-settings-pair-phone="">
              <QrGlyph />
              Pair iPhone or iPad
            </button>
          ) : null}
          <button type="button" className="btn pri sm" onClick={props.onAddMachine} title="Add a machine (SSH)">
            <PlusIcon size={13} />
            Add machine
          </button>
        </div>
      </div>

      {section(
        "machines",
        "Configured machines",
        null,
        <div className="set-group">
          {hosts.length === 0 ? <div className="set-empty">No machines yet. Add a machine to see its agents.</div> : null}
          {hosts.map((host) => {
            const state = hostState(host);
            const backend = hostBackendLabel(host);
            return row(host.id, {
              title: host.name,
              badge: (
                <>
                  {backend === null ? null : chip(backend)}
                  {chip(state.text, state.off ? "off" : host.state === "connected" ? "on" : "plain")}
                </>
              ),
              help: hostAddress(host),
              status: settingsIntegrationItems(host).length === 0 ? null : <IntegrationsLine host={host} bridge={bridge} />,
              data: { "data-machine": host.id },
              control:
                host.kind === "ssh" ? (
                  <>
                    <button type="button" className="btn sm" onClick={() => props.onEditMachine(host.id)}>
                      Edit…
                    </button>
                    <button type="button" className="btn sm danger" onClick={() => setConfirm({ kind: "remove", hostId: host.id, name: host.name })}>
                      Remove…
                    </button>
                  </>
                ) : (
                  <span className="set-built">{host.kind === "local" ? "Built in" : "Demo"}</span>
                ),
            });
          })}
        </div>,
      )}

      {hasPushWatcherMachines && bridge.pushWatcher ? section(
        "mobile-push",
        "Mobile push watcher",
        "Send alerts to your paired phone. The relay sees the alert type and timing. Details are encrypted. Quitting Adari stops only the watcher on This Mac.",
        <div className="set-group">
          {nonDemoHosts.map(host => {
            const status = watcher.statuses.find(s => s.machineId === host.id);
            const name = watcher.hideEmails ? maskSensitiveText(host.name.replace(EMAIL_TOKEN_PATTERN, "hidden")) : host.name;
            const offline = host.state !== "connected";
            const running = status?.state === "running";
            const stopping = running || status?.state === "starting";
            const targetId = status?.savedHostId ?? null;
            const targetRevision = status?.revision ?? null;
            const disabled = offline || !targetId || !targetRevision || watcher.busy !== null;
            const label = offline ? "Disconnected" : !status ? "Checking…" : status.lastError ? "Unavailable"
              : !targetId ? "Not paired" : running ? `Running · ${status.backend === "herdr" ? "Herdr" : "tmux"}`
              : stopping ? "Starting…" : "Ready (stopped)";
            return row("push-" + host.id, {
              title: name,
              badge: chip(label, offline ? "off" : running ? "on" : "plain"),
              help: offline ? null : status?.lastError ?? (status?.relayOrigin && (watcher.hideEmails ? "Relay hidden" : status.relayOrigin)),
              data: { "data-push-watcher": host.id },
              control: <>
                <button type="button" className="btn sm" disabled={disabled}
                  onClick={() => targetId && targetRevision && void watcher.change(host.id, stopping ? "stop" : "start", targetId, targetRevision)}>
                  {watcher.busy === host.id ? "Updating…" : stopping ? "Stop" : "Start watcher"}
                </button>
                <button type="button" className="btn sm danger" disabled={disabled}
                  onClick={() => targetId && targetRevision && setConfirm({
                    kind: "watcher", hostId: host.id, name, savedHostId: targetId, revision: targetRevision,
                  })}>
                  Remove config
                </button>
              </>,
            });
          })}
        </div>,
        {
          action: <button type="button" className="btn sm" onClick={watcher.refresh} disabled={watcher.busy !== null}>Refresh</button>,
          foot: watcher.error && <span role="alert" className="set-bad">{watcher.error}</span>,
        },
      ) : null}

      {section(
        "connection",
        "Connection",
        null,
        <div className="set-group">
          {row("auto-install", {
            title: autoInstallTexts.title,
            help: autoInstallTexts.help,
            data: { "data-integration-auto": "" },
            savedTick: savedTick?.key === "auto-install",
            control: (
              <Switch
                on={autoInstall}
                label={autoInstallTexts.title}
                data={{ "data-integration-auto-switch": "" }}
                onChange={(on) => {
                  setAutoInstall(on);
                  flashSaved("auto-install");
                }}
              />
            ),
          })}
          {!props.info.demo && mac && moshStatus !== null
            ? row("mosh-roaming", {
                title: "Mobile roaming (Mosh)",
                badge: moshStatus.installed
                  ? chip(moshStatus.version ? `Mosh ready (${moshStatus.version})` : "Mosh ready", "on")
                  : chip("Not installed", "plain"),
                help: moshStatus.installed
                  ? "Mosh is ready on This Mac. Opt in when pairing This Mac to include Mosh Auto with SSH fallback."
                  : moshStatus.brewAvailable
                    ? "Install mosh-server on This Mac so paired iPhones can roam across networks with SSH fallback."
                    : "Homebrew is required on This Mac first. Install Homebrew, then run brew install mosh in Terminal to enable mobile roaming.",
                status:
                  !moshStatus.installed && moshStatus.lastError !== null ? (
                    <span className="set-bad" data-mosh-error="">
                      {moshStatus.lastError}
                    </span>
                  ) : null,
                data: { "data-mosh-row": "" },
                control: moshStatus.installed ? (
                  <span className="set-built" data-mosh-ready="">
                    This Mac
                  </span>
                ) : moshStatus.brewAvailable ? (
                  <button
                    type="button"
                    className="btn sm"
                    disabled={moshInstallingNow || typeof bridge.installMosh !== "function"}
                    data-mosh-install=""
                    onClick={handleInstallMosh}
                  >
                    {moshInstallingNow ? "Installing..." : "Install via Homebrew"}
                  </button>
                ) : (
                  <div className="set-mosh-hint">
                    <code className="set-mosh-cmd">brew install mosh</code>
                    <button
                      type="button"
                      className="btn sm"
                      data-mosh-copy-cmd=""
                      onClick={() => {
                        bridge.copyText("brew install mosh");
                        setMoshCmdCopied(true);
                      }}
                    >
                      {moshCmdCopied ? "Copied" : "Copy"}
                    </button>
                  </div>
                ),
              })
            : null}
        </div>,
      )}
    </>
  );

  // --- 3. AGENTS ---

  const visibleAgentHosts = useMemo(() => {
    if (agentHostFilter === "all") return hosts;
    const match = hosts.filter((host) => host.id === agentHostFilter);
    return match.length > 0 ? match : hosts;
  }, [hosts, agentHostFilter]);

  const visibleAgentUpdateReady = useMemo(() => {
    const allowed = new Set(visibleAgentHosts.map((host) => host.id));
    return props.updateReady.filter((pane) => allowed.has(pane.hostId));
  }, [visibleAgentHosts, props.updateReady]);

  const hasSavedCustomStartCommands = useMemo(
    () =>
      visibleAgentHosts.some((host) => {
        const commands = startCommands.read.get(host.id);
        return commands !== undefined && editableStartKinds.some((entry) => commandFor(commands, entry.kind) !== null);
      }),
    [visibleAgentHosts, startCommands.read],
  );
  const startCommandsExpanded = customCmdsOpen !== null ? customCmdsOpen : hasSavedCustomStartCommands;

  const detectedAgentRows = useMemo(() => {
    const map = new Map<string, { kind: string; name: string; hosts: string[]; hasUpdate: boolean }>();
    for (const host of visibleAgentHosts) {
      for (const item of settingsIntegrationItems(host)) {
        const key = item.kind.toLowerCase();
        const existing = map.get(key) ?? { kind: key, name: item.name, hosts: [], hasUpdate: false };
        if (!existing.hosts.includes(host.name)) existing.hosts.push(host.name);
        map.set(key, existing);
      }
      for (const agent of host.topology?.agents ?? []) {
        const key = (agent.agent ?? "").toLowerCase();
        if (key === "" || key === "shell") continue;
        const existing = map.get(key) ?? { kind: key, name: agentName(key), hosts: [], hasUpdate: false };
        if (!existing.hosts.includes(host.name)) existing.hosts.push(host.name);
        map.set(key, existing);
      }
    }
    for (const pane of visibleAgentUpdateReady) {
      const key = (pane.kind ?? "claude").toLowerCase();
      const existing = map.get(key);
      if (existing !== undefined) existing.hasUpdate = true;
    }
    return [...map.values()];
  }, [visibleAgentHosts, visibleAgentUpdateReady]);

  const agentsPage = (
    <>
      <div className="set-ph">
        <div className="set-ph-t">
          <h1>Agents</h1>
          <p>Auto-detected coding agents, Herdr integrations, CLI updates, and custom start commands.</p>
        </div>
        {hosts.length > 3 ? (
          <div className="set-ph-acts">
            <select
              className="set-select set-host-select"
              aria-label="Filter by machine"
              data-agent-host-select=""
              value={agentHostFilter}
              onChange={(event) => setAgentHostFilter(event.target.value)}
            >
              <option value="all">All machines</option>
              {hosts.map((host) => (
                <option key={host.id} value={host.id}>
                  {host.name}
                </option>
              ))}
            </select>
          </div>
        ) : hosts.length > 1 ? (
          <div className="set-ph-acts">
            <div className="set-seg" role="group" aria-label="Filter by machine">
              <button type="button" className={agentHostFilter === "all" ? "on" : ""} onClick={() => setAgentHostFilter("all")}>
                All
              </button>
              {hosts.map((host) => (
                <button
                  key={host.id}
                  type="button"
                  className={agentHostFilter === host.id ? "on" : ""}
                  title={host.name}
                  aria-label={host.name}
                  onClick={() => setAgentHostFilter(host.id)}
                >
                  {host.name}
                </button>
              ))}
            </div>
          </div>
        ) : null}
      </div>

      {section(
        "detected-agents",
        "Auto-detected CLIs & integrations",
        null,
        <div className="set-groups">
          <div className="set-group">
            {detectedAgentRows.length === 0 ? (
              <div className="set-empty">Connect a machine running Herdr to inspect installed agent CLIs and integrations.</div>
            ) : (
              detectedAgentRows.map((entry) =>
                row(`detected-${entry.kind}`, {
                  title: (
                    <>
                      <AgentGlyph kind={entry.kind} size={14} />
                      <span>{entry.name}</span>
                    </>
                  ),
                  badge: <ChatEarlyBadge kind={entry.kind} />,
                  help: `Found on ${entry.hosts.join(", ")}`,
                  control: (
                    <span className="set-v">
                      {entry.hasUpdate ? chip("Update ready", "on") : null}
                      <span className="set-good">Ready</span>
                    </span>
                  ),
                }),
              )
            )}
          </div>
          {visibleAgentHosts
            .filter((host) => settingsIntegrationItems(host).length > 0)
            .map((host) => (
              <div className="set-group" key={`int-${host.id}`}>
                {row(`int-host-${host.id}`, {
                  title: host.name,
                  badge: chip("Herdr integrations"),
                  status: <IntegrationsLine host={host} bridge={bridge} />,
                  fullWidth: true,
                })}
              </div>
            ))}
        </div>,
        {
          action: (
            <button type="button" className="set-int-b" onClick={() => void bridge.refreshIntegrations?.().catch(() => undefined)}>
              Rescan
            </button>
          ),
        },
      )}

      {section(
        "start",
        "Start commands",
        null,
        <div className="set-groups">
          <div className="set-group">
            {row("start-toggle", {
              title: "Custom start commands",
              help: startCommandsExpanded
                ? `Leave a field empty to use the agent’s stock command. Return or blur saves in ${startCommandsDisplayPath}; Esc reverts.`
                : "Off. Each agent starts with its own stock command.",
              control: (
                <button
                  type="button"
                  className="btn sm"
                  data-start-commands-toggle=""
                  onClick={() => setCustomCmdsOpen(!startCommandsExpanded)}
                >
                  {startCommandsExpanded ? "Done" : "Customize"}
                </button>
              ),
            })}
          </div>
          {startCommandsExpanded
            ? visibleAgentHosts.map((host) => {
                const commands = startCommands.read.get(host.id);
                const note = startFileNote(host, commands);
                const state = hostState(host);
                return (
                  <div className="set-group" key={host.id} data-start={host.id}>
                    {row("machine", {
                      className: "set-row-head",
                      title: host.name,
                      badge: chip(state.text, state.off ? "off" : host.state === "connected" ? "on" : "plain"),
                      help: note ?? startFileLine(commands),
                      fullWidth: true,
                    })}
                    {editableStartKinds.map((entry) => startField(host, entry, commands, note === null))}
                  </div>
                );
              })
            : null}
        </div>,
      )}

      {renderAgentClisUpdateSection(visibleAgentHosts, visibleAgentUpdateReady)}
    </>
  );

  // --- 4. USAGE & QUOTAS ---

  const hostLabelFor = (hostId: string | undefined): string => {
    if (hostId === undefined || hostId === "" || hostId === "*") return "All machines";
    if (hostId === "this-mac") return "This Mac";
    return hosts.find((host) => host.id === hostId)?.name ?? hostId;
  };

  const hasConfiguredProfiles = usagePrefs.extraProfiles.length > 0 || usagePrefs.profileScanDirs.length > 0;
  const profilesExpanded =
    profilesUserToggled !== null ? profilesUserToggled : prefs.additionalProfilesExpanded || hasConfiguredProfiles;

  const unaddedDiscovered = useMemo(() => {
    const discovered = usageSnapshot?.discoveredProfiles ?? [];
    const seen = new Set<string>();
    const out: UsageDiscoveredProfile[] = [];
    for (const item of discovered) {
      const dedupeKey = `${item.provider}\u0000${item.configDir}\u0000${item.hostId}`;
      if (seen.has(dedupeKey)) continue;
      const coversHost = (hostId: string | undefined): boolean =>
        hostId === undefined || hostId === "" || hostId === "*" || hostId === item.hostId;
      const alreadyProfile = usagePrefs.extraProfiles.some(
        (existing) => existing.provider === item.provider && existing.configDir === item.configDir && coversHost(existing.hostId),
      );
      const alreadyScan = usagePrefs.profileScanDirs.some(
        (scan) => scan.provider === item.provider && scan.parentDir === item.configDir && coversHost(scan.hostId),
      );
      if (alreadyProfile || alreadyScan) continue;
      seen.add(dedupeKey);
      out.push(item);
    }
    return out;
  }, [usageSnapshot, usagePrefs.extraProfiles, usagePrefs.profileScanDirs]);

  const handleAddProfile = (): void => {
    if (usageBusy) return;
    const label = newProfileLabel.trim();
    const dir = newProfileDir.trim();
    if (label === "") {
      setNewProfileError("Enter a short profile name such as work.");
      return;
    }
    if (!isSafeProfileDir(dir)) {
      setNewProfileError("Enter a valid folder path such as ~/agent-profiles/claude-work.");
      return;
    }
    const nextEntry: UsageExtraProfile = {
      id: `${newProfileProvider}:${label.toLowerCase().replace(/[^a-z0-9]+/g, "-")}:${Date.now()}`,
      provider: newProfileProvider,
      label,
      ...(newProfileHostId === "" ? {} : { hostId: newProfileHostId }),
      configDir: dir,
    };
    void mutateExtraProfiles(
      (latest) => (latest.some((item) => item.id === nextEntry.id) ? latest : [...latest, nextEntry]),
      "add-profile",
    ).then((ok) => {
      if (!ok) return;
      setNewProfileLabel("");
      setNewProfileDir("");
      setNewProfileHostId("");
      setNewProfileError(null);
      setAddProfileOpen(false);
    });
  };

  const cadenceOptions = useMemo(() => {
    const minutes = usagePrefs.autoRefreshMinutes;
    if (REFRESH_CADENCE_OPTIONS.some((option) => option.minutes === minutes)) return REFRESH_CADENCE_OPTIONS;
    return [...REFRESH_CADENCE_OPTIONS, { minutes, label: `${minutes} minutes (custom)` }];
  }, [usagePrefs.autoRefreshMinutes]);

  const nextDiscovered = unaddedDiscovered[0] ?? null;
  const nextDiscoveredLabel = nextDiscovered === null ? "" : displayProfileLabel(nextDiscovered.label, usagePrefs.hideEmails);
  const nextDiscoveredPath = nextDiscovered === null ? "" : displayProfilePath(nextDiscovered.configDir, usagePrefs.hideEmails);

  const usagePage = (
    <>
      <div className="set-ph" data-set-anchor="usage-header">
        <div className="set-ph-t">
          <h1>Usage &amp; Quotas</h1>
          <p>Read-only quota and spend from your machines. Catalog checks send no usage data.</p>
        </div>
        {props.onOpenUsage === undefined ? null : (
          <div className="set-ph-acts">
            <button type="button" className="btn sm" onClick={props.onOpenUsage} data-settings-open-usage="">
              Open Usage
            </button>
          </div>
        )}
      </div>

      {section(
        "usage-defaults",
        "Refresh & privacy",
        null,
        <div className="set-group">
          {row("include-this-mac", {
            title: "Include This Mac",
            help: "Include local CLI quotas and spend alongside remote SSH machines. Deduplication prevents double counts.",
            savedTick: savedTick?.key === "usage-include-mac",
            control: (
              <Switch
                on={usagePrefs.includeThisMac}
                label="Include This Mac"
                data={{ "data-usage-include-mac": "" }}
                onChange={(on) => saveUsagePrefs({ includeThisMac: on }, "usage-include-mac")}
              />
            ),
          })}
          {catalogRefresh}
          {row("refresh-cadence", {
            title: "Auto-refresh cadence",
            help: "How often Adari reads quota windows in the background.",
            savedTick: savedTick?.key === "usage-refresh",
            control: (
              <select
                className="set-select w"
                aria-label="Auto-refresh cadence"
                data-usage-refresh-select=""
                value={String(usagePrefs.autoRefreshMinutes)}
                onChange={(event) => saveUsagePrefs({ autoRefreshMinutes: Number(event.target.value) }, "usage-refresh")}
              >
                {cadenceOptions.map((option) => (
                  <option key={option.minutes} value={String(option.minutes)}>
                    {option.label}
                  </option>
                ))}
              </select>
            ),
          })}
          {row("hide-emails", {
            title: "Hide emails",
            help: "Shows y•••@example.com and hidden paths in Usage, Settings, and screenshots.",
            savedTick: savedTick?.key === "usage-hide-emails",
            control: (
              <Switch
                on={usagePrefs.hideEmails}
                label="Hide emails"
                data={{ "data-usage-hide-emails": "" }}
                onChange={(on) => saveUsagePrefs({ hideEmails: on }, "usage-hide-emails")}
              />
            ),
          })}
          {row("runway-alerts", {
            title: "Runway alerts",
            help: "One notification when a quota window projects to cap before it resets.",
            savedTick: savedTick?.key === "usage-runway-alerts",
            control: (
              <Switch
                on={usagePrefs.runwayAlerts}
                label="Runway alerts"
                data={{ "data-usage-runway-alerts": "" }}
                onChange={(on) => saveUsagePrefs({ runwayAlerts: on }, "usage-runway-alerts")}
              />
            ),
          })}
        </div>,
      )}

      {section(
        "usage-profiles",
        "Profiles",
        null,
        <div className="set-group" data-usage-profiles-card="">
          {row("additional-profiles", {
            title: "Additional profiles & seats",
            help: profilesExpanded
              ? `${usagePrefs.extraProfiles.length + 1} profile slot${usagePrefs.extraProfiles.length === 0 ? "" : "s"} active. New agents can ask or pick the one with the most headroom.`
              : "Off. One account per provider. Turn on if you use more than one sign-in for the same agent.",
            data: { "data-usage-profiles-row": "" },
            savedTick: savedTick?.key === "additional-profiles",
            control: (
              <Switch
                on={profilesExpanded}
                label="Additional profiles & seats"
                data={{ "data-usage-profiles-switch": "" }}
                onChange={(on) => {
                  setProfilesUserToggled(on);
                  updatePrefs({ additionalProfilesExpanded: on }, "additional-profiles");
                }}
              />
            ),
          })}

          {profilesExpanded ? (
            <div data-usage-profiles-body="">
              {nextDiscovered !== null ? (
                <div className="set-callout" data-usage-discovered-callout="">
                  <SearchIcon size={14} />
                  <span>
                    {unaddedDiscovered.length === 1
                      ? `Found ${providerDisplayName(nextDiscovered.provider)} profile "${nextDiscoveredLabel}" (${nextDiscoveredPath}) on ${nextDiscovered.hostLabel}.`
                      : `Found ${unaddedDiscovered.length} profile folders. Next: ${providerDisplayName(nextDiscovered.provider)} "${nextDiscoveredLabel}" (${nextDiscoveredPath}) on ${nextDiscovered.hostLabel}.`}
                  </span>
                  <button
                    type="button"
                    className="btn sm"
                    disabled={usageBusy}
                    aria-label={`Add ${providerDisplayName(nextDiscovered.provider)} profile ${nextDiscoveredLabel} on ${nextDiscovered.hostLabel}`}
                    data-usage-discovered-add=""
                    onClick={() => {
                      const entry: UsageExtraProfile = {
                        id: nextDiscovered.id,
                        provider: nextDiscovered.provider,
                        label: nextDiscovered.label,
                        hostId: nextDiscovered.hostId,
                        configDir: nextDiscovered.configDir,
                      };
                      void mutateExtraProfiles(
                        (latest) => (latest.some((item) => item.id === entry.id) ? latest : [...latest, entry]),
                        "add-discovered-profile",
                      );
                    }}
                  >
                    Add
                  </button>
                </div>
              ) : null}

              {usageAccountProviderKinds.map((provider) => {
                const extras = usagePrefs.extraProfiles.filter((item) => item.provider === provider);
                const defaultPct = defaultProfileRemainingPercent(usageSnapshot, provider);
                return (
                  <div key={provider} data-usage-provider-profiles={provider}>
                    <div className="set-prov-h">
                      <AgentGlyph kind={provider === "agy" ? "gemini" : provider} size={13} />
                      <span>{providerDisplayName(provider)}</span>
                      <span className="faint">
                        {extras.length + 1} {extras.length === 0 ? "profile" : "profiles"}
                      </span>
                    </div>
                    <div className="set-prof" data-usage-default-profile={provider}>
                      <span className="set-prof-nm">Default</span>
                      <span className="set-prof-pth">default sign-in</span>
                      <span className="set-prof-host">All machines</span>
                      <span className="set-prof-lf">
                        {defaultPct !== null ? (
                          <>
                            <span className={defaultPct <= 15 ? "set-qbar cap" : "set-qbar"}>
                              <span style={{ width: `${defaultPct}%` }} />
                            </span>
                            <span className={defaultPct <= 15 ? "set-bad" : ""}>{defaultPct}%</span>
                          </>
                        ) : (
                          <span className="set-v faint">Unknown</span>
                        )}
                      </span>
                      <span />
                    </div>
                    {extras.map((extra) => {
                      const pct = extraProfileRemainingPercent(usageSnapshot, extra);
                      const shownLabel = displayProfileLabel(extra.label, usagePrefs.hideEmails);
                      const shownPath = displayProfilePath(extra.configDir, usagePrefs.hideEmails);
                      const hostText = hostLabelFor(extra.hostId);
                      return (
                        <div className="set-prof" key={extra.id} data-usage-extra-profile={extra.id}>
                          <span className="set-prof-nm">{shownLabel}</span>
                          <span className="set-prof-pth">{shownPath}</span>
                          <span className="set-prof-host" data-usage-profile-host={extra.id}>
                            {hostText}
                          </span>
                          <span className="set-prof-lf">
                            {pct !== null ? (
                              <>
                                <span className={pct <= 15 ? "set-qbar cap" : "set-qbar"}>
                                  <span style={{ width: `${pct}%` }} />
                                </span>
                                <span className={pct <= 15 ? "set-bad" : ""}>{pct}%</span>
                              </>
                            ) : (
                              <span className="set-v faint">Unknown</span>
                            )}
                          </span>
                          <button
                            type="button"
                            className="ib"
                            disabled={usageBusy}
                            aria-label={`Remove ${shownLabel}`}
                            data-usage-remove-profile={extra.id}
                            onClick={() =>
                              void mutateExtraProfiles(
                                (latest) => latest.filter((item) => item.id !== extra.id),
                                `remove-profile-${extra.id}`,
                              )
                            }
                          >
                            <CloseIcon size={13} />
                          </button>
                        </div>
                      );
                    })}
                  </div>
                );
              })}

              <div className="set-addp-bar">
                {addProfileOpen ? (
                  <>
                    <div
                      className="set-addp-row"
                      data-usage-add-profile-form=""
                      onKeyDown={(event) => {
                        if (event.key === "Escape" && !event.nativeEvent.isComposing) {
                          event.preventDefault();
                          event.stopPropagation();
                          setAddProfileOpen(false);
                          setNewProfileError(null);
                        }
                      }}
                    >
                      <select
                        className="set-select"
                        aria-label="Profile provider"
                        disabled={usageBusy}
                        value={newProfileProvider}
                        onChange={(event) => setNewProfileProvider(event.target.value as UsageAccountProviderKind)}
                      >
                        {usageAccountProviderKinds.map((kind) => (
                          <option key={kind} value={kind}>
                            {providerDisplayName(kind)}
                          </option>
                        ))}
                      </select>
                      <select
                        className="set-select"
                        aria-label="Profile machine"
                        disabled={usageBusy}
                        value={newProfileHostId}
                        onChange={(event) => setNewProfileHostId(event.target.value)}
                      >
                        <option value="">All machines</option>
                        {hosts.map((host) => (
                          <option key={host.id} value={host.id}>
                            {host.name}
                          </option>
                        ))}
                      </select>
                      <input
                        className="inp set-in"
                        aria-label="Profile label"
                        disabled={usageBusy}
                        placeholder="work"
                        value={newProfileLabel}
                        onChange={(event) => {
                          setNewProfileLabel(event.target.value);
                          setNewProfileError(null);
                        }}
                        onKeyDown={(event) => {
                          if (event.key === "Enter" && !event.nativeEvent.isComposing) {
                            event.preventDefault();
                            handleAddProfile();
                          }
                        }}
                      />
                      <input
                        className={newProfileError !== null ? "inp mono set-in bad" : "inp mono set-in"}
                        aria-label="Profile folder"
                        aria-invalid={newProfileError !== null}
                        disabled={usageBusy}
                        placeholder="~/agent-profiles/claude-work"
                        value={newProfileDir}
                        onChange={(event) => {
                          setNewProfileDir(event.target.value);
                          setNewProfileError(null);
                        }}
                        onKeyDown={(event) => {
                          if (event.key === "Enter" && !event.nativeEvent.isComposing) {
                            event.preventDefault();
                            handleAddProfile();
                          }
                        }}
                      />
                      <button type="button" className="btn pri sm" disabled={usageBusy} onClick={handleAddProfile}>
                        Add
                      </button>
                    </div>
                    {newProfileError !== null ? <div className="set-rs set-bad">{newProfileError}</div> : null}
                  </>
                ) : (
                  <button
                    type="button"
                    className="set-addp-btn"
                    disabled={usageBusy}
                    data-usage-add-profile=""
                    onClick={() => setAddProfileOpen(true)}
                  >
                    <PlusIcon size={13} />
                    Add profile folder
                  </button>
                )}
              </div>

              {row("launcher-profile-mode", {
                title: "When a provider has several profiles",
                help: "Auto starts new agents on the profile with the most % left in its tightest window.",
                savedTick: savedTick?.key === "launcher-profile-mode",
                control: (
                  <div className="set-seg fill" role="group" aria-label="Launcher profile mode">
                    {(
                      [
                        { id: "ask", label: "Ask each time" },
                        { id: "auto", label: "Auto: most headroom" },
                      ] as readonly { readonly id: LauncherProfileMode; readonly label: string }[]
                    ).map((option) => (
                      <button
                        key={option.id}
                        type="button"
                        className={prefs.launcherProfileMode === option.id ? "on" : ""}
                        aria-pressed={prefs.launcherProfileMode === option.id}
                        data-launcher-profile-mode={option.id}
                        onClick={() => updatePrefs({ launcherProfileMode: option.id }, "launcher-profile-mode")}
                      >
                        {option.label}
                      </button>
                    ))}
                  </div>
                ),
              })}
            </div>
          ) : null}
        </div>,
      )}
    </>
  );

  // --- 5. ADVANCED ---

  const folderValue = folderDraft ?? prefs.worktreeFolderPattern;
  const folderError = folderDraft === null ? null : validateWorktreeFolderPattern(folderDraft);
  const prefixValue = prefixDraft ?? prefs.worktreeBranchPrefix;
  const prefixError = prefixDraft === null ? null : validateWorktreeBranchPrefix(prefixDraft);

  const commitWorktreeFolder = (): void => {
    if (folderDraft === null) return;
    const trimmed = folderDraft.trim();
    if (trimmed === prefs.worktreeFolderPattern) {
      setFolderDraft(null);
      return;
    }
    if (validateWorktreeFolderPattern(trimmed) !== null) return;
    updatePrefs({ worktreeFolderPattern: trimmed }, "worktree-folder");
    setFolderDraft(null);
  };

  const commitWorktreePrefix = (): void => {
    if (prefixDraft === null) return;
    const trimmed = prefixDraft.trim();
    if (trimmed === prefs.worktreeBranchPrefix) {
      setPrefixDraft(null);
      return;
    }
    if (validateWorktreeBranchPrefix(trimmed) !== null) return;
    updatePrefs({ worktreeBranchPrefix: trimmed }, "worktree-prefix");
    setPrefixDraft(null);
  };

  const advancedPage = (
    <>
      <div className="set-ph">
        <div className="set-ph-t">
          <h1>Advanced</h1>
          <p>Opt-in workflows, experiments, uploaded images, privacy, and open-source licenses.</p>
        </div>
      </div>

      {section(
        "workflows",
        "Workflows",
        null,
        <div className="set-group" data-worktree-group="">
          {row("worktree-fanout", {
            title: "Worktree fan-out",
            help: "Run one brief in 2 to 4 git worktrees at once, then review and merge each branch.",
            savedTick: savedTick?.key === "worktree-fanout",
            control: (
              <Switch
                on={prefs.worktreeFanoutEnabled}
                label="Worktree fan-out"
                data={{ "data-worktree-fanout-switch": "" }}
                onChange={(on) => updatePrefs({ worktreeFanoutEnabled: on }, "worktree-fanout")}
              />
            ),
          })}
          {prefs.worktreeFanoutEnabled ? (
            <>
              {row("worktree-folder", {
                className: "sub tight",
                title: "Worktrees live in",
                status: folderError !== null ? <span className="set-bad">{folderError}</span> : null,
                savedTick: savedTick?.key === "worktree-folder",
                control: (
                  <input
                    className={folderError !== null ? "inp mono set-in w bad" : "inp mono set-in w"}
                    data-worktree-folder-input=""
                    aria-label="Worktree folder pattern"
                    aria-invalid={folderError !== null}
                    placeholder="../{repo}-worktrees"
                    value={folderValue}
                    spellCheck={false}
                    onChange={(event) => setFolderDraft(event.target.value)}
                    onBlur={commitWorktreeFolder}
                    onKeyDown={(event) => {
                      if (event.key === "Enter" && !event.nativeEvent.isComposing) {
                        event.preventDefault();
                        commitWorktreeFolder();
                      } else if (event.key === "Escape" && folderDraft !== null) {
                        event.preventDefault();
                        event.stopPropagation();
                        setFolderDraft(null);
                      }
                    }}
                  />
                ),
              })}
              {row("worktree-prefix", {
                className: "sub tight",
                title: "Branch prefix",
                status: prefixError !== null ? <span className="set-bad">{prefixError}</span> : null,
                savedTick: savedTick?.key === "worktree-prefix",
                control: (
                  <input
                    className={prefixError !== null ? "inp mono set-in w bad" : "inp mono set-in w"}
                    data-worktree-prefix-input=""
                    aria-label="Worktree branch prefix"
                    aria-invalid={prefixError !== null}
                    placeholder="fanout/"
                    value={prefixValue}
                    spellCheck={false}
                    onChange={(event) => setPrefixDraft(event.target.value)}
                    onBlur={commitWorktreePrefix}
                    onKeyDown={(event) => {
                      if (event.key === "Enter" && !event.nativeEvent.isComposing) {
                        event.preventDefault();
                        commitWorktreePrefix();
                      } else if (event.key === "Escape" && prefixDraft !== null) {
                        event.preventDefault();
                        event.stopPropagation();
                        setPrefixDraft(null);
                      }
                    }}
                  />
                ),
              })}
              {row("worktree-lanes", {
                className: "sub tight",
                title: "Most lanes at once",
                savedTick: savedTick?.key === "worktree-lanes",
                control: (
                  <div className="set-seg fill" role="group" aria-label="Most lanes at once">
                    {WORKTREE_LANE_OPTIONS.map((lanes) => (
                      <button
                        key={lanes}
                        type="button"
                        className={prefs.worktreeMaxLanes === lanes ? "on" : ""}
                        aria-pressed={prefs.worktreeMaxLanes === lanes}
                        data-worktree-lanes={String(lanes)}
                        onClick={() => updatePrefs({ worktreeMaxLanes: lanes }, "worktree-lanes")}
                      >
                        {lanes}
                      </button>
                    ))}
                  </div>
                ),
              })}
              {row("worktree-cleanup", {
                className: "sub tight",
                title: "After a merge",
                savedTick: savedTick?.key === "worktree-cleanup",
                control: (
                  <select
                    className="set-select w"
                    aria-label="After a merge"
                    data-worktree-cleanup-select=""
                    value={prefs.worktreeCleanupAfterMerge ? "remove" : "keep"}
                    onChange={(event) => updatePrefs({ worktreeCleanupAfterMerge: event.target.value === "remove" }, "worktree-cleanup")}
                  >
                    <option value="remove">Remove worktree</option>
                    <option value="keep">Keep worktree</option>
                  </select>
                ),
              })}
            </>
          ) : null}
        </div>,
      )}

      {section(
        "experimental",
        "Experimental",
        null,
        <div className="set-group">
          {row("mosh", {
            title: "Mosh for terminals",
            badge: chip("UDP"),
            help: "Experimental. Terminals survive Wi-Fi changes and sleep. Needs mosh-server on the machine and UDP 60000 to 61000 open. Chat stays on SSH.",
            savedTick: savedTick?.key === "mosh",
            control: (
              <Switch
                on={prefs.moshExperimentalEnabled}
                label="Mosh for terminals"
                data={{ "data-mosh-switch": "" }}
                onChange={(on) => updatePrefs({ moshExperimentalEnabled: on }, "mosh")}
              />
            ),
          })}
        </div>,
      )}

      {section(
        "uploads",
        "Uploaded images",
        null,
        <div className="set-group">
          {row("uploads-retention", {
            title: "Keep uploads",
            help: uploadsFoot(),
            control: <span className="set-v">30 days</span>,
          })}
          {hosts.length === 0 ? <div className="set-empty">No machines yet.</div> : null}
          {hosts.map((host) => (
            <UploadsLine key={host.id} host={host} onDelete={askDelete(host)} />
          ))}
        </div>,
      )}

      {catalogSection}
      {section(
        "privacy-about",
        "Privacy & about",
        null,
        <div className="set-group">
          {row("privacy-banner", {
            title: (
              <>
                <ShieldGlyph />
                <span>No account, no analytics, no telemetry</span>
              </>
            ),
            help: <span className="set-privacy">{privacyLine(update)}</span>,
            fullWidth: true,
          })}
          {row("licenses", {
            title: "Open-source licenses",
            help: "The notices and licence texts of the code and fonts this build ships, in the app’s THIRD_PARTY_NOTICES.md.",
            status: licensesNote === null ? null : <span className="set-bad">{licensesNote}</span>,
            data: { "data-licenses": "" },
            control: (
              <button
                type="button"
                className="btn sm"
                disabled={typeof bridge.openLicenses !== "function"}
                onClick={() => {
                  setLicensesNote(null);
                  void bridge.openLicenses?.().then(
                    (why) => setLicensesNote(why),
                    (failure: unknown) => setLicensesNote(`Could not open it: ${reason(failure)}`),
                  );
                }}
              >
                View licenses
                <ExternalIcon size={12} />
              </button>
            ),
          })}
          {feedbackKinds.map((kind) =>
            row(`feedback-${kind}`, {
              title: feedbackRowTitles[kind],
              data: { "data-feedback": kind },
              control: (
                <>
                  <button
                    type="button"
                    className="btn sm"
                    aria-label={feedbackMenuLabels[kind]}
                    title={feedbackMenuLabels[kind]}
                    disabled={typeof bridge.openFeedback !== "function"}
                    onClick={() => bridge.openFeedback?.(kind)}
                  >
                    {feedbackRowButton}
                    <ExternalIcon size={12} />
                  </button>
                  {kind === "problem" ? <SpeedCopyButton bridge={bridge} /> : null}
                </>
              ),
            }),
          )}
        </div>,
        { foot: <span data-feedback-foot="">{feedbackFoot}</span> },
      )}

      {leavesSection}
    </>
  );

  // --- Backward-compatible views for direct legacy section deep-links ("chat", "updates", "about") ---

  const legacyChatPage = (
    <>
      {section(
        "chat",
        "Message box",
        "How the message box under a Chat sends what you type.",
        <div className="set-group">
          {row("return", {
            title: "Send presses Return",
            help: sendPressesReturnFoot(mac),
            savedTick: savedTick?.key === "send-return-legacy",
            control: (
              <Switch
                on={pressesReturn}
                label="Send presses Return"
                onChange={(on) => {
                  composerSettings.setSendPressesReturn(on);
                  flashSaved("send-return-legacy");
                }}
              />
            ),
          })}
        </div>,
      )}
      {section(
        "start",
        "Start commands",
        <>
          What New agent, Resume and a restart type to start each agent on a machine. Empty starts it with its own command, shown in grey. Return or leaving the field
          saves it in <span className="mono">{startCommandsDisplayPath}</span> on that machine; the file’s other entries stay as they are. Esc puts it back.
        </>,
        <div className="set-groups">
          {hosts.length === 0 ? (
            <div className="set-group">
              <div className="set-empty">No machines yet.</div>
            </div>
          ) : null}
          {hosts.map((host) => {
            const commands = startCommands.read.get(host.id);
            const note = startFileNote(host, commands);
            const state = hostState(host);
            return (
              <div className="set-group" key={host.id} data-start={host.id}>
                {row("machine", {
                  className: "set-row-head",
                  title: host.name,
                  badge: chip(state.text, state.off ? "off" : host.state === "connected" ? "on" : "plain"),
                  help: note ?? startFileLine(commands),
                  fullWidth: true,
                })}
                {editableStartKinds.map((entry) => startField(host, entry, commands, note === null))}
              </div>
            );
          })}
        </div>,
      )}
    </>
  );

  const legacyUpdatesPage = (
    <>
      {section("updates", "Adari", "This app’s version and its own updates.", updatesCard)}
      {catalogSection}
      {leavesSection}
      {renderAgentClisUpdateSection(hosts, props.updateReady)}
    </>
  );

  const legacyAboutPage = section("about", "About", "This build of Adari.", privacyAndAboutGroup, {
    foot: <span data-feedback-foot="">{feedbackFoot}</span>,
  });

  // --- Rail metadata & live search ---

  const anyMachineOffline = hosts.some((host) => hostState(host).off);
  const railAgentCount = useMemo(() => {
    const kinds = new Set<string>();
    for (const host of hosts) {
      for (const item of settingsIntegrationItems(host)) kinds.add(item.kind.toLowerCase());
      for (const agent of host.topology?.agents ?? []) {
        const key = (agent.agent ?? "").toLowerCase();
        if (key !== "" && key !== "shell") kinds.add(key);
      }
    }
    return kinds.size;
  }, [hosts]);

  const railUpdateStatus = !updatesOn
    ? "Manual updates"
    : update === null
      ? "Not checked yet"
      : update.status === "idle" && update.lastCheck?.outcome === "failed"
        ? "Update check failed"
        : updateStatusLine(update);

  const searchMatches = useMemo(() => filterSettingsSearch(searchQuery), [searchQuery]);
  const searching = searchingNow;

  const v2Pages: Record<SettingsV2Section, ReactNode> = {
    general: generalPage,
    machines: machinesPage,
    agents: agentsPage,
    usage: usagePage,
    advanced: advancedPage,
  };

  const activeContent: ReactNode = searching ? (
    <section className="set-sec" aria-label="Search results" data-settings-search-results="">
      <div className="set-ph">
        <div className="set-ph-t">
          <h1>Search results</h1>
          <p>
            {searchMatches.length === 0
              ? `No settings match “${searchQuery.trim()}”.`
              : `${searchMatches.length} matching ${searchMatches.length === 1 ? "setting" : "settings"}`}
          </p>
        </div>
      </div>
      <div className="set-group set-search-results">
        {searchMatches.length === 0 ? (
          <div className="set-empty">Try searching for font, contrast, worktree, mosh, profiles, or uploads.</div>
        ) : (
          searchMatches.map((entry) => (
            <button
              key={entry.id}
              type="button"
              className="set-search-hit"
              data-search-hit={entry.id}
              onClick={() => pick(entry.section, entry.targetId)}
            >
              <span className="set-rt">
                <span className="set-k">{entry.title}</span>
                <span className="set-rd">{entry.help}</span>
              </span>
              <span className="set-search-sec">{settingsSections.find((item) => item.id === entry.section)?.title ?? entry.section}</span>
            </button>
          ))
        )}
      </div>
    </section>
  ) : shownSection === "chat" ? (
    legacyChatPage
  ) : shownSection === "updates" ? (
    legacyUpdatesPage
  ) : shownSection === "about" ? (
    legacyAboutPage
  ) : (
    v2Pages[activeV2Section]
  );

  return (
    <div
      ref={rootRef}
      className="settings-page"
      role="region"
      aria-label="Settings"
      data-section={shownSection}
      data-v2-section={activeV2Section}
      data-platform={mac ? "mac" : "non-mac"}
    >
      <nav className="set-rail" aria-label="Settings sections" ref={nav}>
        <button type="button" className="set-back" title="Back to agents (Esc)" aria-label="Close Settings" onClick={props.onClose}>
          <ChevronLeftIcon size={14} />
          <span>Back to agents</span>
          <span className="set-kbd">esc</span>
        </button>

        <div className="set-search">
          <SearchIcon size={14} />
          <input
            ref={searchInput}
            type="search"
            className="set-search-in"
            aria-label="Search settings"
            placeholder="Search settings"
            value={searchQuery}
            onChange={(event) => setSearchQuery(event.target.value)}
            onKeyDown={(event) => {
              if (event.key === "Escape" && searchQuery !== "") {
                event.preventDefault();
                event.stopPropagation();
                setSearchQuery("");
              } else if (event.key === "Enter" && searchMatches.length > 0) {
                event.preventDefault();
                pick(searchMatches[0]!.section, searchMatches[0]!.targetId);
              }
            }}
          />
          {searchQuery !== "" ? (
            <button type="button" className="set-search-clear" aria-label="Clear search" onClick={() => setSearchQuery("")}>
              <CloseIcon size={12} />
            </button>
          ) : (
            <span className="set-kbd">{mac ? "⌘F" : "Ctrl+F"}</span>
          )}
        </div>

        <div className="set-nav">
          {settingsSections.map((entry, index) => {
            const active = !searching && entry.id === activeV2Section;
            return (
              <button
                key={entry.id}
                type="button"
                className={active ? "set-nav-i on" : "set-nav-i"}
                aria-current={active ? "page" : undefined}
                data-section={entry.id}
                onClick={() => pick(entry.id)}
                onKeyDown={(event) => {
                  const step = event.key === "ArrowDown" ? 1 : event.key === "ArrowUp" ? -1 : 0;
                  if (step === 0) return;
                  event.preventDefault();
                  const next = settingsSections[(index + step + settingsSections.length) % settingsSections.length]!;
                  pick(next.id);
                  const target = (event.currentTarget.parentElement as HTMLElement | null)?.querySelector<HTMLButtonElement>(`[data-section="${next.id}"]`);
                  target?.focus();
                }}
              >
                <RailIcon section={entry.id} />
                <span>{entry.title}</span>
                {entry.id === "machines" && hosts.length > 0 ? (
                  <span className="set-nav-c" data-rail-machines-count="">
                    {anyMachineOffline ? <span className="set-dot err" data-rail-offline-dot="" aria-label="Offline machine" /> : null}
                    {hosts.length}
                  </span>
                ) : entry.id === "agents" && railAgentCount > 0 ? (
                  <span className="set-nav-c" data-rail-agents-count="">
                    {railAgentCount}
                  </span>
                ) : null}
              </button>
            );
          })}
        </div>

        <div className="set-rail-foot" data-rail-footer="">
          <b>Adari {info.version}</b>
          <span>{railUpdateStatus}</span>
        </div>
      </nav>

      <div className="set-main">
        <div className="set-top">
          <span className={savedTick !== null ? "set-saved show" : "set-saved"} role="status" aria-live="polite" data-settings-saved={savedTick !== null ? "true" : "false"}>
            <CheckIcon size={13} />
            Saved
          </span>
        </div>
        <div className="set-scroll" ref={scrollRef}>
          <div className="set-col">{activeContent}</div>
        </div>
      </div>

      {confirm === null ? null : (
        <>
          <div className="scrim" onClick={() => setConfirm(null)} />
          <div
            ref={confirmDialogRef}
            className="dlg confirm set-confirm"
            role="alertdialog"
            aria-label={confirmTitle}
          >
            <div className="dt">{confirmTitle}</div>
            <div className="confirm-body">
              {confirm.kind === "delete"
                ? deleteConfirmMessage(uploadsStore.state(confirm.hostId), confirm.name)
                : confirm.kind === "watcher"
                ? "This stops the watcher and deletes its configuration and notification history on this machine. Pair again on your phone to restore alerts."
                : "Adari forgets this machine, its saved password or passphrase and its drafts here. Nothing on the machine changes."}
            </div>
            <div className="df">
              <span className="note" />
              <button type="button" className="btn" onClick={() => setConfirm(null)}>
                Cancel
              </button>
              <button type="button" className="btn danger" ref={confirmButton} data-confirm={confirm.kind} onClick={confirmNow}>
                {confirm.kind === "delete" ? deleteConfirmButton(uploadsStore.state(confirm.hostId)) : "Remove"}
              </button>
            </div>
          </div>
        </>
      )}
    </div>
  );
}
