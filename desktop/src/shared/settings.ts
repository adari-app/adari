// Settings, the page in the main window (the sidebar footer's
// button, the app menu's Settings… and ⌘, open it; Esc, its close button and
// ⌘, again go back). Its sections, the composer's "Send presses Return"
// (the iPhone app's CompanionComposerSettings, the same key), ⌘, itself, and
// the words of its rows, as the iPhone app's Settings has them
// (App/CompanionSettings.swift: CompanionMacFilesText). Pure, so they are
// tested without a window.

import type { ShortcutKey } from "./app-keys";
import type { UpdateView } from "./updates";

export type SettingsV2Section = "general" | "machines" | "agents" | "usage" | "advanced";

export type LegacySettingsSection = "chat" | "uploads" | "appearance" | "notifications" | "updates" | "about";

export type SettingsSection = SettingsV2Section | LegacySettingsSection;

/** The five canonical Halo v2 sections in rail order. */
export const settingsSections: readonly { readonly id: SettingsV2Section; readonly title: string }[] = [
  { id: "general", title: "General" },
  { id: "machines", title: "Machines" },
  { id: "agents", title: "Agents" },
  { id: "usage", title: "Usage & Quotas" },
  { id: "advanced", title: "Advanced" },
];

const legacySectionIds: readonly LegacySettingsSection[] = ["chat", "uploads", "appearance", "notifications", "updates", "about"];

export function isSettingsV2Section(value: unknown): value is SettingsV2Section {
  return typeof value === "string" && settingsSections.some((section) => section.id === value);
}

export function isSettingsSection(value: unknown): value is SettingsSection {
  return isSettingsV2Section(value) || (typeof value === "string" && (legacySectionIds as readonly string[]).includes(value));
}

/** Maps any canonical or legacy section identifier to its Halo v2 rail section. */
export function resolveSettingsSection(section: SettingsSection): SettingsV2Section {
  switch (section) {
    case "general":
    case "appearance":
    case "notifications":
    case "updates":
      return "general";
    case "machines":
      return "machines";
    case "agents":
    case "chat":
      return "agents";
    case "usage":
      return "usage";
    case "advanced":
    case "uploads":
    case "about":
      return "advanced";
  }
}

export interface SettingsSearchItem {
  readonly id: string;
  readonly label: string;
  readonly subtitle: string;
  readonly section: SettingsSection;
  readonly keywords: readonly string[];
}

/** Searchable settings entries surfaced in CommandPalette so any setting opens straight to its section. */
export const settingsSearchCatalog: readonly SettingsSearchItem[] = [
  {
    id: "setting-general",
    label: "Settings: General",
    subtitle: "Appearance, terminal font size, message box, notifications, and updates",
    section: "general",
    keywords: ["general", "appearance", "terminal", "message", "notifications", "updates"],
  },
  {
    id: "setting-machines",
    label: "Settings: Machines & SSH Hosts",
    subtitle: "Add, edit, or remove SSH machines, pair iPhone or iPad, and manage integrations",
    section: "machines",
    keywords: ["ssh", "hosts", "machines", "integrations", "herdr", "connect", "auto-install", "pair", "iphone", "ipad", "qr"],
  },
  {
    id: "setting-agents",
    label: "Settings: Agents & Start Commands",
    subtitle: "Auto-detected CLIs, Herdr integrations, CLI updates, and custom start commands",
    section: "agents",
    keywords: ["agents", "start", "commands", "claude", "codex", "grok", "cursor", "opencode", "agents.json", "cli"],
  },
  {
    id: "setting-usage",
    label: "Settings: Usage & Quotas",
    subtitle: "Include This Mac, refresh cadence, hide emails, and additional profiles",
    section: "usage",
    keywords: ["usage", "quotas", "profiles", "seats", "refresh", "emails", "runway", "headroom"],
  },
  {
    id: "setting-advanced",
    label: "Settings: Advanced",
    subtitle: "Worktree fan-out, experimental Mosh, uploaded images, privacy, and licenses",
    section: "advanced",
    keywords: ["advanced", "worktree", "fan-out", "fanout", "mosh", "udp", "uploads", "images", "privacy", "licenses"],
  },
  {
    id: "setting-chat-return",
    label: "Settings: Send Presses Return",
    subtitle: "Configure whether Return sends messages or adds a new line",
    section: "chat",
    keywords: ["chat", "composer", "enter", "return", "newline", "send"],
  },
  {
    id: "setting-chat-start",
    label: "Settings: Agent Start Commands",
    subtitle: "Customize per-machine CLI start commands in ~/.adari/agents.json",
    section: "chat",
    keywords: ["start", "commands", "claude", "codex", "grok", "cursor", "agents.json"],
  },
  {
    id: "setting-uploads",
    label: "Settings: Uploaded Images",
    subtitle: "Inspect attachment storage and delete uploaded images per machine",
    section: "uploads",
    keywords: ["uploads", "images", "attachments", "storage", "cleanup", "delete"],
  },
  {
    id: "setting-appearance-scale",
    label: "Settings: Interface Scale & Contrast",
    subtitle: "Adjust interface size and surface contrast preset",
    section: "appearance",
    keywords: ["appearance", "scale", "zoom", "contrast", "theme", "ui", "size", "font"],
  },
  {
    id: "setting-appearance-terminal",
    label: "Settings: Terminal Text Size",
    subtitle: "Change terminal font size in points",
    section: "appearance",
    keywords: ["terminal", "font", "text size", "points", "appearance"],
  },
  {
    id: "setting-notifications",
    label: "Settings: Notifications & Menu Bar",
    subtitle: "Needs-you alerts, sound, menu bar item, and test notification",
    section: "notifications",
    keywords: ["notifications", "alerts", "sound", "dock", "badge", "menu bar"],
  },
  {
    id: "setting-updates",
    label: "Settings: Updates & Agent CLIs",
    subtitle: "Check for Adari updates, automatic checks, and CLI update commands",
    section: "updates",
    keywords: ["updates", "version", "automatic", "cli", "privacy", "leaves device"],
  },
  {
    id: "setting-about",
    label: "Settings: About, Licenses & Feedback",
    subtitle: "App version, privacy summary, open-source licenses, and GitHub feedback",
    section: "about",
    keywords: ["about", "licenses", "privacy", "feedback", "report", "problem"],
  },
];

/** In-Settings live search index (Cmd+F) across all 5 Halo v2 sections and rows. */
export interface SettingsRowSearchEntry {
  readonly id: string;
  readonly section: SettingsV2Section;
  readonly group: string;
  readonly title: string;
  readonly help: string;
  readonly targetId: string;
  readonly keywords: readonly string[];
}

export const settingsRowSearchCatalog: readonly SettingsRowSearchEntry[] = [
  { id: "general-theme", section: "general", group: "Appearance", title: "Theme", help: "Halo Dark. Terminals keep their own colors.", targetId: "theme", keywords: ["dark", "halo", "colors"] },
  { id: "general-interface-size", section: "general", group: "Appearance", title: "Interface size", help: "Small, Default, or Large across sidebar, chat, and menus.", targetId: "ui-scale", keywords: ["scale", "zoom", "text", "ui", "120%"] },
  { id: "general-contrast", section: "general", group: "Appearance", title: "Contrast", help: "Standard or Higher hairlines and secondary text.", targetId: "surface-contrast", keywords: ["borders", "accessibility", "high", "elevated"] },
  { id: "general-font-size", section: "general", group: "Terminal", title: "Font size", help: "JetBrains Mono point size with live preview and Reset.", targetId: "size", keywords: ["terminal", "pt", "points", "jetbrains", "copy", "select", "clipboard"] },
  { id: "general-send-with", section: "general", group: "Message box", title: "Send with", help: "Choose Return or Command+Return to send messages.", targetId: "send-with", keywords: ["enter", "composer", "shortcut", "newline", "message"] },
  { id: "general-notifications", section: "general", group: "Notifications", title: "Notify when an agent needs you", help: "Needs-you alerts, sound, menu bar icon, test notification, and System Settings.", targetId: "notifications", keywords: ["alerts", "sound", "menu bar", "badge", "test", "system settings"] },
  { id: "general-updates", section: "general", group: "Updates", title: "Updates & automatic checks", help: "Version, Check now, and automatic update checks.", targetId: "updates", keywords: ["version", "download", "restart", "github", "check now", "automatic"] },
  { id: "machines-list", section: "machines", group: "Machines", title: "Configured machines", help: "Add, edit, or remove SSH machines and view connection status.", targetId: "machines", keywords: ["ssh", "hosts", "offline", "local", "add machine", "edit", "remove"] },
  { id: "machines-pair", section: "machines", group: "Machines", title: "Pair iPhone or iPad", help: "Generate a QR pairing code with names and addresses only.", targetId: "machines-header", keywords: ["qr", "phone", "ios", "mobile", "scan"] },
  { id: "machines-auto-install", section: "machines", group: "Connection", title: "Install Herdr integrations when starting an agent", help: "Adds Herdr hook files so Chat can read sessions.", targetId: "auto-install", keywords: ["herdr", "hooks", "integrations", "connection"] },
  { id: "agents-detected", section: "agents", group: "Detected CLIs", title: "Auto-detected CLIs & integrations", help: "Review detected agents, Herdr integration state, and Rescan.", targetId: "detected-agents", keywords: ["claude", "codex", "grok", "cursor", "opencode", "install", "rescan"] },
  { id: "agents-start-commands", section: "agents", group: "Start commands", title: "Custom start commands", help: "Override per-machine CLI launch commands in ~/.adari/agents.json.", targetId: "start-toggle", keywords: ["command", "override", "launch", "agents.json", "customize"] },
  { id: "agents-cli-updates", section: "agents", group: "Agent CLIs", title: "Agent CLI updates", help: "Review marked agent CLIs and per-machine CLI update commands.", targetId: "agent-clis", keywords: ["cli", "update", "resume", "claude", "codex"] },
  { id: "usage-open", section: "usage", group: "Usage & Quotas", title: "Open Usage", help: "Open the Usage & Quotas deck for live windows and spend.", targetId: "usage-header", keywords: ["open usage", "deck", "quotas", "spend", "windows"] },
  { id: "usage-include-mac", section: "usage", group: "Refresh & privacy", title: "Include This Mac", help: "Include local CLI quotas and spend alongside SSH machines.", targetId: "include-this-mac", keywords: ["local", "mac", "spend", "quota"] },
  { id: "usage-refresh", section: "usage", group: "Refresh & privacy", title: "Auto-refresh cadence", help: "Choose how often background quota checks run.", targetId: "refresh-cadence", keywords: ["interval", "minutes", "manual", "poll", "refresh"] },
  { id: "usage-hide-emails", section: "usage", group: "Refresh & privacy", title: "Hide emails", help: "Mask account email addresses and profile paths in Usage and screenshots.", targetId: "hide-emails", keywords: ["privacy", "mask", "redacted", "email"] },
  { id: "usage-runway-alerts", section: "usage", group: "Refresh & privacy", title: "Runway alerts", help: "Notify once when a quota window projects to cap before it resets.", targetId: "runway-alerts", keywords: ["runway", "alerts", "cap", "reset", "notification"] },
  { id: "usage-profiles", section: "usage", group: "Profiles", title: "Additional profiles & seats", help: "Configure multiple sign-in folders per provider and launcher profile mode.", targetId: "additional-profiles", keywords: ["profiles", "seats", "accounts", "folder", "headroom", "auto", "ask", "launcher"] },
  { id: "advanced-worktree", section: "advanced", group: "Workflows", title: "Worktree fan-out", help: "Run one brief in 2 to 4 git worktrees, then review and merge.", targetId: "worktree-fanout", keywords: ["git", "worktrees", "worktree", "lanes", "fanout", "fan-out", "merge"] },
  { id: "advanced-worktree-folder", section: "advanced", group: "Workflows", title: "Worktrees live in", help: "Folder pattern for fan-out worktrees, such as ../{repo}-worktrees.", targetId: "worktree-fanout", keywords: ["worktree folder", "worktrees live in", "folder pattern", "worktree"] },
  { id: "advanced-worktree-prefix", section: "advanced", group: "Workflows", title: "Branch prefix", help: "Git branch prefix for fan-out lanes, such as fanout/.", targetId: "worktree-fanout", keywords: ["branch prefix", "fanout", "worktree", "git", "after a merge", "cleanup"] },
  { id: "advanced-mosh", section: "advanced", group: "Experimental", title: "Mosh for terminals", help: "Experimental UDP 60000 to 61000 transport for resilient terminals.", targetId: "mosh", keywords: ["udp", "network", "roaming", "sleep", "experimental", "60000", "61000"] },
  { id: "advanced-uploads", section: "advanced", group: "Uploaded images", title: "Uploaded images", help: "Inspect uploaded counts per machine, 30-day retention, and delete now.", targetId: "uploads", keywords: ["uploads", "attachments", "cleanup", "storage", "delete", "keep uploads", "30 days"] },
  { id: "advanced-privacy", section: "advanced", group: "Privacy & about", title: "Privacy & open-source licenses", help: "No account, no analytics, no telemetry, licenses, report a problem, and feedback.", targetId: "privacy-about", keywords: ["about", "licenses", "view licenses", "notices", "feedback", "report", "problem", "github", "speed"] },
  { id: "advanced-catalog", section: "advanced", group: "Updates", title: "Model & pricing catalog", help: "Refresh model & pricing catalog automatically or refresh now.", targetId: "catalog", keywords: ["github", "models", "pricing", "usage", "refresh now"] },
  { id: "advanced-leaves", section: "advanced", group: "What leaves your device", title: "What leaves your device", help: "Review every outbound request Adari makes.", targetId: "leaves", keywords: ["leaves", "privacy", "telemetry", "network", "links"] },
];

/** Filters the in-Settings live search index by case-insensitive whitespace-separated terms. */
export function filterSettingsSearch(query: string): readonly SettingsRowSearchEntry[] {
  const terms = query
    .trim()
    .toLowerCase()
    .split(/\s+/)
    .filter((term) => term.length > 0);
  if (terms.length === 0) return [];
  return settingsRowSearchCatalog.filter((entry) => {
    const haystack = `${entry.section} ${entry.group} ${entry.title} ${entry.help} ${entry.keywords.join(" ")}`.toLowerCase();
    return terms.every((term) => haystack.includes(term));
  });
}

// --- Additive Halo v2 Settings preferences (persisted in renderer localStorage) ---

export const settingsPreferencesStorageKey = "adari.settings.v2";

export type InterfaceSizePreset = "small" | "default" | "large";
export type LauncherProfileMode = "ask" | "auto";
export type WorktreeMaxLanes = 2 | 3 | 4;

export interface SettingsPreferences {
  readonly interfaceSize: InterfaceSizePreset;
  readonly highContrast: boolean;
  readonly copyOnSelect: boolean;
  readonly sendPressesReturnInAgent: boolean;
  readonly additionalProfilesExpanded: boolean;
  readonly launcherProfileMode: LauncherProfileMode;
  readonly worktreeFanoutEnabled: boolean;
  readonly worktreeFolderPattern: string;
  readonly worktreeBranchPrefix: string;
  readonly worktreeMaxLanes: WorktreeMaxLanes;
  readonly worktreeCleanupAfterMerge: boolean;
  readonly moshExperimentalEnabled: boolean;
}

export const defaultSettingsPreferences: SettingsPreferences = {
  interfaceSize: "default",
  highContrast: false,
  copyOnSelect: true,
  sendPressesReturnInAgent: true,
  additionalProfilesExpanded: false,
  launcherProfileMode: "ask",
  worktreeFanoutEnabled: false,
  worktreeFolderPattern: "../{repo}-worktrees",
  worktreeBranchPrefix: "fanout/",
  worktreeMaxLanes: 3,
  worktreeCleanupAfterMerge: true,
  moshExperimentalEnabled: false,
};

const forbiddenShellChars = /[;&|$`<>\\"'*?[\]()!]/;
const allowedFolderLiteralChars = /^[A-Za-z0-9._/@~+-]+$/;
const forbiddenGitRefChars = /[~^:?*[\\]/;

function hasControlChar(value: string): boolean {
  for (let i = 0; i < value.length; i += 1) {
    const code = value.charCodeAt(i);
    if (code <= 0x1f || code === 0x7f) return true;
  }
  return false;
}

function hasForbiddenPatternChar(value: string): boolean {
  return forbiddenShellChars.test(value) || hasControlChar(value);
}

/** Validates the worktree folder pattern; returns null when valid or an inline error string. */
export function validateWorktreeFolderPattern(value: string): string | null {
  const trimmed = value.trim();
  if (trimmed.length === 0) return "Enter a folder pattern such as ../{repo}-worktrees.";
  if (trimmed.length > 160) return "Folder pattern must be 160 characters or fewer.";
  if (/\s/.test(trimmed) || hasForbiddenPatternChar(trimmed)) {
    return "Use a plain path without spaces, quotes, globs, or shell characters.";
  }
  const withoutPlaceholder = trimmed.replaceAll("{repo}", "repo");
  if (withoutPlaceholder.includes("{") || withoutPlaceholder.includes("}") || !allowedFolderLiteralChars.test(withoutPlaceholder)) {
    return "Only the {repo} placeholder and plain path characters are allowed.";
  }
  return null;
}

/** Validates the worktree branch prefix against git check-ref-format --branch rules for "<prefix>lane". */
export function validateWorktreeBranchPrefix(value: string): string | null {
  const trimmed = value.trim();
  if (trimmed.length === 0) return "Enter a branch prefix such as fanout/.";
  if (trimmed.length > 64) return "Branch prefix must be 64 characters or fewer.";
  if (
    /\s/.test(trimmed) ||
    hasForbiddenPatternChar(trimmed) ||
    forbiddenGitRefChars.test(trimmed) ||
    trimmed.includes("..") ||
    trimmed.includes("//") ||
    trimmed.includes("@{") ||
    trimmed.startsWith("/") ||
    trimmed.startsWith("-") ||
    trimmed.startsWith(".")
  ) {
    return "Use a valid git branch prefix without spaces, '..', '//', or reserved characters.";
  }
  const completed = `${trimmed}lane`;
  if (completed === "@" || completed.endsWith(".")) {
    return "Use a valid git branch prefix.";
  }
  const segments = completed.split("/");
  for (const segment of segments) {
    if (segment.length === 0 || segment.startsWith(".") || segment.endsWith(".") || segment.endsWith(".lock")) {
      return "Branch path segments cannot be empty, start or end with '.', or end with '.lock'.";
    }
  }
  return null;
}

function isInterfaceSizePreset(value: unknown): value is InterfaceSizePreset {
  return value === "small" || value === "default" || value === "large";
}

function isLauncherProfileMode(value: unknown): value is LauncherProfileMode {
  return value === "ask" || value === "auto";
}

function isWorktreeMaxLanes(value: unknown): value is WorktreeMaxLanes {
  return value === 2 || value === 3 || value === 4;
}

/**
 * Safely normalizes any stored or partial settings payload into a complete SettingsPreferences value.
 * Unknown fields are ignored and missing or malformed fields fall back to safe defaults.
 */
export function normalizeSettingsPreferences(raw: unknown): SettingsPreferences {
  if (typeof raw !== "object" || raw === null || Array.isArray(raw)) return defaultSettingsPreferences;
  const obj = raw as Record<string, unknown>;
  const folderRaw = typeof obj["worktreeFolderPattern"] === "string" ? obj["worktreeFolderPattern"].trim() : "";
  const prefixRaw = typeof obj["worktreeBranchPrefix"] === "string" ? obj["worktreeBranchPrefix"].trim() : "";
  return {
    interfaceSize: isInterfaceSizePreset(obj["interfaceSize"]) ? obj["interfaceSize"] : defaultSettingsPreferences.interfaceSize,
    highContrast: typeof obj["highContrast"] === "boolean" ? obj["highContrast"] : defaultSettingsPreferences.highContrast,
    copyOnSelect: typeof obj["copyOnSelect"] === "boolean" ? obj["copyOnSelect"] : defaultSettingsPreferences.copyOnSelect,
    sendPressesReturnInAgent:
      typeof obj["sendPressesReturnInAgent"] === "boolean" ? obj["sendPressesReturnInAgent"] : defaultSettingsPreferences.sendPressesReturnInAgent,
    additionalProfilesExpanded:
      typeof obj["additionalProfilesExpanded"] === "boolean" ? obj["additionalProfilesExpanded"] : defaultSettingsPreferences.additionalProfilesExpanded,
    launcherProfileMode: isLauncherProfileMode(obj["launcherProfileMode"]) ? obj["launcherProfileMode"] : defaultSettingsPreferences.launcherProfileMode,
    worktreeFanoutEnabled:
      typeof obj["worktreeFanoutEnabled"] === "boolean" ? obj["worktreeFanoutEnabled"] : defaultSettingsPreferences.worktreeFanoutEnabled,
    worktreeFolderPattern:
      validateWorktreeFolderPattern(folderRaw) === null ? folderRaw : defaultSettingsPreferences.worktreeFolderPattern,
    worktreeBranchPrefix:
      validateWorktreeBranchPrefix(prefixRaw) === null ? prefixRaw : defaultSettingsPreferences.worktreeBranchPrefix,
    worktreeMaxLanes: isWorktreeMaxLanes(obj["worktreeMaxLanes"]) ? obj["worktreeMaxLanes"] : defaultSettingsPreferences.worktreeMaxLanes,
    worktreeCleanupAfterMerge:
      typeof obj["worktreeCleanupAfterMerge"] === "boolean" ? obj["worktreeCleanupAfterMerge"] : defaultSettingsPreferences.worktreeCleanupAfterMerge,
    moshExperimentalEnabled:
      typeof obj["moshExperimentalEnabled"] === "boolean" ? obj["moshExperimentalEnabled"] : defaultSettingsPreferences.moshExperimentalEnabled,
  };
}

export function loadSettingsPreferences(storage: Pick<Storage, "getItem"> | null): SettingsPreferences {
  try {
    const raw = storage?.getItem(settingsPreferencesStorageKey);
    if (raw === null || raw === undefined) return defaultSettingsPreferences;
    return normalizeSettingsPreferences(JSON.parse(raw));
  } catch {
    return defaultSettingsPreferences;
  }
}

export function saveSettingsPreferences(storage: Pick<Storage, "setItem"> | null, prefs: SettingsPreferences): void {
  try {
    storage?.setItem(settingsPreferencesStorageKey, JSON.stringify(normalizeSettingsPreferences(prefs)));
  } catch {
    // Ignore storage quota or sandbox errors.
  }
}

export function interfaceSizeFromUiScale(scale: number): InterfaceSizePreset {
  if (scale <= 90) return "small";
  if (scale >= 110) return "large";
  return "default";
}

export function uiScaleFromInterfaceSize(size: InterfaceSizePreset): 90 | 100 | 110 {
  if (size === "small") return 90;
  if (size === "large") return 110;
  return 100;
}

/** The part of About's privacy line that is true of every build. */
export const privacyBase = "Adari talks to This Mac directly and to your other machines over SSH. No relay, no account, no telemetry.";

/** About describes app updates. Catalog requests have their own control and disclosure. */
export function privacyLine(update: Pick<UpdateView, "off" | "automatic"> | null): string {
  if (update === null || update.off !== null) return privacyBase;
  return update.automatic ? `${privacyBase} It checks GitHub for app updates, which you can turn off.` : `${privacyBase} It checks GitHub for app updates only when you ask.`;
}

/** Shared by Advanced and the Updates link. The timers are checked in leaves-device.test.ts. */
export const leavesDevice = {
  title: "What leaves your device",
  lead: "Adari has no analytics, tracking, crash reporting, account or server. Chats and terminals come straight from your machines.",
  rows: [
    {
      id: "update-check",
      title: "Update check",
      text: "While \"Check for updates automatically\" is on, the signed app checks GitHub for updates 15 seconds after it opens, then every 30 minutes. GitHub sees your IP address and language setting. The check carries no identifier.",
    },
    {
      id: "model-catalog",
      title: "Model & pricing catalog",
      text: "While automatic catalog refresh is on, Adari checks GitHub (adari-app/adari) for static model and pricing JSON 15 seconds after it opens, then every 30 minutes. Refresh now checks on demand. GitHub sees your IP address. Adari uses ETag caching, sends no identifier and downloads no executable code.",
    },
    {
      id: "feedback",
      title: "Feedback",
      text: "\"Report a problem\" and \"Send feedback\" open a filled-in GitHub issue in your browser. That text reaches GitHub when the page opens. It is posted and public only if you submit it.",
    },
    {
      id: "links",
      title: "Links",
      text: "Links open in your browser. Adari loads no pictures, fonts or scripts from websites.",
    },
    { id: "web-engine", title: "Web engine", text: "Its Reporting API and Network Error Logging are off." },
  ],
} as const;

/** ⌘, (Ctrl+, on Windows and Linux): Settings, and again back to the pane. */
export function isSettingsShortcut(event: ShortcutKey, mac: boolean): boolean {
  const mod = mac ? event.metaKey && !event.ctrlKey : event.ctrlKey && !event.metaKey;
  return mod && !event.altKey && !event.shiftKey && event.key === ",";
}

/** How ⌘, reads on this platform. */
export const settingsKey = (mac: boolean): string => (mac ? "⌘," : "Ctrl+,");

// --- Send presses Return (the iPhone app's adari.composer.sendPressesReturn, on by default) ---

export const sendPressesReturnKey = "adari.composer.sendPressesReturn";

/** On unless it was turned off (a value that is not "false" is on, as a missing one is). */
export function loadSendPressesReturn(storage: Pick<Storage, "getItem"> | null): boolean {
  try {
    return storage?.getItem(sendPressesReturnKey) !== "false";
  } catch {
    return true;
  }
}

export function saveSendPressesReturn(storage: Pick<Storage, "setItem"> | null, on: boolean): void {
  try {
    storage?.setItem(sendPressesReturnKey, on ? "true" : "false");
  } catch {
    // Not kept: the next launch has the default (on).
  }
}

export interface ReturnKey {
  readonly key: string;
  readonly shiftKey: boolean;
  readonly metaKey: boolean;
  readonly ctrlKey: boolean;
  readonly altKey: boolean;
  readonly isComposing?: boolean;
}

/**
 * Whether this key sends the composer's message. On (the default): Return
 * sends and Shift-Return adds a line. Off, as on the iPhone with
 * the setting off: Return adds a line and ⌘Return (Ctrl+Return on Windows and
 * Linux) sends. An IME's Return (composing) never sends.
 */
export function returnSends(event: ReturnKey, pressesReturn: boolean, mac: boolean): boolean {
  if (event.key !== "Enter" || event.isComposing === true || event.shiftKey) return false;
  if (pressesReturn) return true;
  const mod = mac ? event.metaKey && !event.ctrlKey : event.ctrlKey && !event.metaKey;
  return mod && !event.altKey;
}

/** The Send button's tooltip for the setting. */
export function sendButtonTitle(pressesReturn: boolean, mac: boolean): string {
  if (pressesReturn) return "Send (Return) · Shift-Return for a new line";
  return `Send (${mac ? "⌘Return" : "Ctrl+Return"}) · Return for a new line`;
}

/** The setting's line under its switch. */
export function sendPressesReturnFoot(mac: boolean): string {
  return `On: Return sends and Shift-Return adds a line. Off: Return adds a line and ${mac ? "⌘Return" : "Ctrl+Return"} sends.`;
}

// --- Uploaded images (CompanionMacFilesText) ---

/** The app's uploads on one machine, as a walk of its upload folders counted them. */
export interface UploadsInventory {
  readonly files: number;
  readonly bytes: number;
  /** What is counted so far; the count goes on (absent: the whole count). */
  readonly partial?: true;
}

/** What one Delete now did (src/main/uploads/sweep.ts sweepUploads with every age), and what is left. */
export interface UploadsDeleteResult {
  readonly removedFiles: number;
  readonly removedBytes: number;
  readonly removedFolders: number;
  /** Uploads left because something in this app still uses them (an upload under way, a draft, a send). */
  readonly keptFiles: number;
  /** Why it stopped early (nothing more was touched after it), or null. */
  readonly stopped: string | null;
  /** The uploads still on the machine after it (null: not counted again). */
  readonly remaining: UploadsInventory | null;
}

/** A machine's uploads as the page shows them. */
export type UploadsState =
  | { readonly kind: "unknown" }
  | { readonly kind: "counting" }
  | { readonly kind: "counted"; readonly inventory: UploadsInventory }
  | { readonly kind: "failed"; readonly reason: string }
  | { readonly kind: "deleting" };

/** A size as the Finder writes one (ByteCountFormatter's file style: 1000 bytes a KB). */
export function byteSize(bytes: number): string {
  const value = Number.isFinite(bytes) && bytes > 0 ? bytes : 0;
  if (value === 0) return "Zero KB";
  if (value < 1_000) return value === 1 ? "1 byte" : `${Math.round(value)} bytes`;
  if (value < 1_000_000) return `${Math.round(value / 1_000)} KB`;
  if (value < 1_000_000_000) return `${trimmed(value / 1_000_000, 1)} MB`;
  return `${trimmed(value / 1_000_000_000, 2)} GB`;
}

function trimmed(value: number, digits: number): string {
  return value.toFixed(digits).replace(/\.?0+$/, "");
}

export function filesText(count: number): string {
  return count === 1 ? "1 file" : `${count} files`;
}

/** The row's second line. */
export function uploadsCountText(state: UploadsState): string {
  switch (state.kind) {
    case "unknown":
    case "counting":
      return "Counting…";
    case "deleting":
      return "Deleting…";
    case "failed":
      return `Could not count them: ${state.reason}`;
    case "counted":
      if (state.inventory.partial === true) return `${filesText(state.inventory.files)} so far, ${byteSize(state.inventory.bytes)}, still counting\u2026`;
      return state.inventory.files === 0 ? "None" : `${filesText(state.inventory.files)}, ${byteSize(state.inventory.bytes)}`;
  }
}

/**
 * Delete now is offered for a count with files in it, and for a count still going on, even one that has found
 * nothing yet (its zero is not known to be the whole); a whole count of none is not.
 */
export function canDeleteUploads(state: UploadsState): boolean {
  return state.kind === "counted" && (state.inventory.files > 0 || state.inventory.partial === true);
}

/** A count with files in it that is the whole count (the confirmation names its files only then). */
const wholeCountWithFiles = (state: UploadsState): state is { readonly kind: "counted"; readonly inventory: UploadsInventory } =>
  state.kind === "counted" && state.inventory.files > 0 && state.inventory.partial !== true;

export function deleteConfirmTitle(machine: string): string {
  return `Delete the uploaded images on ${machine}?`;
}

export function deleteConfirmButton(state: UploadsState): string {
  if (wholeCountWithFiles(state)) {
    return state.inventory.files === 1 ? "Delete 1 file" : `Delete ${state.inventory.files} files`;
  }
  return "Delete files";
}

export function deleteConfirmMessage(state: UploadsState, machine: string): string {
  let what = `The images and files Adari uploaded to ${machine}`;
  if (wholeCountWithFiles(state)) what += ` (${filesText(state.inventory.files)}, ${byteSize(state.inventory.bytes)})`;
  return `${what} are deleted from Adari's upload folders there. Nothing else on the machine is touched. Files an upload under way, a draft or a send in this app still uses are kept.`;
}

/** The section's foot: the daily sweep, then the last Delete now's outcome. */
export function uploadsFoot(): string {
  return "Images and files you attach are uploaded to the machine for the agent to read. Once a day after connecting, Adari deletes the ones older than 30 days.";
}

export function deleteOutcome(result: UploadsDeleteResult): string {
  // An error part way leaves what was already removed removed (each was the app's own
  // upload, cleared for removal); said plainly, never as if nothing happened.
  if (result.stopped !== null) {
    const done =
      result.removedFiles > 0
        ? `${filesText(result.removedFiles)} (${byteSize(result.removedBytes)}) ${result.removedFiles === 1 ? "was" : "were"} already deleted before it; the rest are still on the machine.`
        : "Nothing was deleted.";
    return `Delete now stopped at an error (${result.stopped}). ${done}`;
  }
  const parts: string[] = [];
  parts.push(result.removedFiles > 0 ? `deleted ${filesText(result.removedFiles)} (${byteSize(result.removedBytes)})` : "nothing to delete");
  if (result.keptFiles > 0) parts.push(`kept ${result.keptFiles} still used in Adari`);
  return `Delete now: ${parts.join(", ")}.`;
}

// --- Updates and About ---

/** "0.1.0 · 5df5d784": the version and, when the build knew it, the commit it was built from. */
export function versionLine(version: string, commit: string | null): string {
  return commit === null || commit === "" ? version : `${version} · ${commit}`;
}
