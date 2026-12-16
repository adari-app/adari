// "Check This Machine" diagnostic probe runner (`checkMachineDoctor`) for main
// process hosts. Executes one read-only POSIX command via SshCommandExecutor
// and parses the framed output into a structured MachineDoctorReport.

import {
  machineDoctorCommand,
  parseMachineDoctorOutput,
  type MachineDoctorReport,
} from "../../shared/backends";
import type { SshCommandExecutor } from "./ssh-exec";

export const defaultDoctorTimeoutMs = 10_000;

/** Strips ANSI escape codes and control characters from raw stderr before surfacing diagnostics. */
export function sanitizeDoctorStderr(raw: string): string {
  let out = "";
  let i = 0;
  while (i < raw.length) {
    const code = raw.charCodeAt(i);
    if (code === 0x1b && i + 1 < raw.length && raw.charCodeAt(i + 1) === 0x5b) {
      i += 2;
      while (i < raw.length) {
        const c = raw.charCodeAt(i);
        i += 1;
        if (c >= 0x40 && c <= 0x7e) break;
      }
      continue;
    }
    if (code < 0x20 || code === 0x7f) {
      out += " ";
    } else {
      out += raw[i]!;
    }
    i += 1;
  }
  const collapsed = out.replace(/\s+/g, " ").trim();
  return collapsed.length > 200 ? `${collapsed.slice(0, 197)}...` : collapsed;
}

/**
 * Runs the read-only Machine Doctor probe once over `executor` and returns a
 * structured diagnostic report. Rejects nonzero exit codes even if framed
 * stdout exists, and sanitizes stderr diagnostics.
 */
export async function checkMachineDoctor(
  executor: Pick<SshCommandExecutor, "exec">,
  options?: { readonly herdrSession?: string; readonly timeoutMs?: number },
): Promise<MachineDoctorReport> {
  const command = machineDoctorCommand(options?.herdrSession ?? "default");
  const result = await executor.exec(command, options?.timeoutMs ?? defaultDoctorTimeoutMs, 128 * 1024);
  if (result.exitCode !== 0) {
    const detail = sanitizeDoctorStderr(result.stderr);
    throw new Error(
      detail !== "" ? `Machine probe exited with code ${result.exitCode}: ${detail}` : `Machine probe exited with code ${result.exitCode}.`,
    );
  }
  const report = parseMachineDoctorOutput(result.stdout);
  if (report === null) {
    const detail = sanitizeDoctorStderr(result.stderr);
    throw new Error(detail !== "" ? `Machine probe returned unexpected output: ${detail}` : "Machine probe returned no diagnostic markers.");
  }
  return report;
}
