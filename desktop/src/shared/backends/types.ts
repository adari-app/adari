// Shared types for Adari's modular machine backend layer.
// Every connected machine resolves to one of three backend kinds:
// - "herdr": Herdr TUI or herdr-core (existing workflow, unchanged)
// - "tmux": standard tmux on macOS or Linux VPS
// - "ssh": plain interactive SSH login shell (zero multiplexer required)

export type MachineBackendKind = "herdr" | "tmux" | "ssh";

export type MachineBackendPreference = "auto" | MachineBackendKind;

export const machineBackendKinds: readonly MachineBackendKind[] = ["herdr", "tmux", "ssh"] as const;

export const machineBackendPreferences: readonly MachineBackendPreference[] = ["auto", "herdr", "tmux", "ssh"] as const;

export function isMachineBackendKind(value: unknown): value is MachineBackendKind {
  return value === "herdr" || value === "tmux" || value === "ssh";
}

export function isMachineBackendPreference(value: unknown): value is MachineBackendPreference {
  return value === "auto" || isMachineBackendKind(value);
}

export function normalizeBackendPreference(value: unknown): MachineBackendPreference {
  return isMachineBackendPreference(value) ? value : "auto";
}

export interface MachineBackendCapabilities {
  readonly kind: MachineBackendKind;
  readonly supportsMultiplexing: boolean;
  readonly supportsSplitPanes: boolean;
  readonly supportsPaneCapture: boolean;
  readonly supportsSendKeys: boolean;
  readonly supportsInteractiveAttach: boolean;
  readonly supportsEventStream: boolean;
  readonly supportsIntegrations: boolean;
}

export function capabilitiesForBackend(kind: MachineBackendKind): MachineBackendCapabilities {
  switch (kind) {
    case "herdr":
      return {
        kind: "herdr",
        supportsMultiplexing: true,
        supportsSplitPanes: true,
        supportsPaneCapture: true,
        supportsSendKeys: true,
        supportsInteractiveAttach: true,
        supportsEventStream: true,
        supportsIntegrations: true,
      };
    case "tmux":
      return {
        kind: "tmux",
        supportsMultiplexing: true,
        supportsSplitPanes: true,
        supportsPaneCapture: true,
        supportsSendKeys: true,
        supportsInteractiveAttach: true,
        supportsEventStream: false,
        supportsIntegrations: false,
      };
    case "ssh":
      return {
        kind: "ssh",
        supportsMultiplexing: false,
        supportsSplitPanes: false,
        supportsPaneCapture: false,
        supportsSendKeys: false,
        supportsInteractiveAttach: true,
        supportsEventStream: false,
        supportsIntegrations: false,
      };
  }
}

export interface MachineDoctorHerdrStatus {
  readonly installed: boolean;
  readonly running: boolean;
  readonly version: string | null;
  readonly coreInstalled: boolean;
}

export interface MachineDoctorTmuxStatus {
  readonly installed: boolean;
  readonly running: boolean;
  readonly sessionCount: number;
  readonly version: string | null;
}

export interface MachineDoctorToolsStatus {
  readonly perl: boolean;
  readonly gzip: boolean;
  readonly base64: boolean;
  readonly base64Flag: "-d" | "-D" | null;
  readonly socat: boolean;
  readonly nc: boolean;
  readonly git: boolean;
}

export interface MachineDoctorCliStatus {
  readonly claude: boolean;
  readonly codex: boolean;
  readonly opencode: boolean;
  readonly agy: boolean;
  readonly grok: boolean;
}

/** Structured read-only diagnostic report returned by checkMachineDoctor. */
export interface MachineDoctorReport {
  readonly mosh?: boolean;
  readonly moshVersion?: string | null;
  readonly os: string;
  readonly arch: string;
  readonly shell: string;
  readonly home: string;
  readonly herdr: MachineDoctorHerdrStatus;
  readonly tmux: MachineDoctorTmuxStatus;
  readonly tools: MachineDoctorToolsStatus;
  readonly clis: MachineDoctorCliStatus;
  readonly recommendedBackend: MachineBackendKind;
  readonly summary: string;
}

/**
 * Recommends the best backend for a probed machine:
 * 1. "herdr" if Herdr is running (active socket) or herdr-core is installed
 * 2. "tmux" if tmux is installed (running or ready to create sessions)
 * 3. "ssh" plain interactive login shell fallback
 */
export function recommendBackendFromDoctor(
  herdr: Pick<MachineDoctorHerdrStatus, "running" | "coreInstalled">,
  tmux: Pick<MachineDoctorTmuxStatus, "installed" | "running">,
): MachineBackendKind {
  if (herdr.running || herdr.coreInstalled) return "herdr";
  if (tmux.installed || tmux.running) return "tmux";
  return "ssh";
}

/** Resolves a host's effective backend from its preference and detected capabilities. */
export function resolveBackendKind(
  preference: MachineBackendPreference,
  recommended: MachineBackendKind,
): MachineBackendKind {
  return preference === "auto" ? recommended : preference;
}

/** Human-readable platform label from `uname -s`. */
export function platformLabelForOs(os: string): string | null {
  const trimmed = os.trim();
  if (trimmed === "") return null;
  if (trimmed === "Darwin") return "macOS";
  if (trimmed === "Linux") return "Linux";
  return trimmed;
}
