import { createHmac, randomBytes } from "node:crypto";

import { uuid } from "../../../relay/watcher/protocol.mjs";
import type { PushWatcherStatus } from "../shared/ipc-contract";
import type { SshCommandExecutor } from "./backends/ssh-exec";
import { posixCommand } from "./herdr/commands";

export type WatcherAction = "status" | "start" | "stop" | "remove";
export type WatcherExecutor = Pick<SshCommandExecutor, "exec">;

export const STALE_PAIRING_ERROR = "The pairing changed or was removed. Refresh and confirm again.";

const REVISION_RE = /^rev-[A-Za-z0-9_-]{11}-[A-Za-z0-9_-]{11}-[A-Za-z0-9_-]{11}-[A-Za-z0-9_-]{10}$/;
const defaultRootKey = randomBytes(32);

export function deriveMachineRevisionKey(rootKey: Buffer, machineId: string): string {
  if (rootKey.length !== 32) throw Error("Invalid revision key");
  return createHmac("sha256", rootKey).update("push-watcher-machine:" + machineId).digest("hex");
}

export function watcherCommand(
  action: WatcherAction,
  machineId: string,
  expectedId: string | null,
  expectedRevision: string | null,
  module: string,
  revisionKey: string = deriveMachineRevisionKey(defaultRootKey, machineId),
) {
  // The phone already provisioned the config on this machine. Never copy
  // it out over SSH. Start installs only the unconfigured, bundled code.
  const request = {
    action,
    machineId,
    expectedId,
    expectedRevision,
    revisionKey,
    source: action === "start" ? module : "",
  };
  return {
    command: posixCommand('unset NODE_OPTIONS NODE_DEBUG; PATH="$PATH:/opt/homebrew/bin:/usr/local/bin"; export PATH; exec node --input-type=module -'),
    stdin: "const watcherRequest = " + JSON.stringify(request) + ";\n" + module,
  };
}

export function emptyStatus(machineId: string, lastError: string | null = null): PushWatcherStatus {
  return { machineId, state: lastError ? "error" : "stopped", savedHostId: null, relayOrigin: null, backend: null, lastError };
}

export async function runRemoteWatcher(
  executor: WatcherExecutor,
  action: WatcherAction,
  machineId: string,
  expectedId: string | null,
  expectedRevision: string | null,
  module: string,
  revisionKey: string = deriveMachineRevisionKey(defaultRootKey, machineId),
): Promise<PushWatcherStatus> {
  const { command, stdin } = watcherCommand(action, machineId, expectedId, expectedRevision, module, revisionKey);
  try {
    const { stdout, exitCode } = await executor.exec(command, 12_000, 2048, stdin);
    if (exitCode === 22 || exitCode === 127) return emptyStatus(machineId, "Requires Node 22.13 or later.");
    if (exitCode === 23) return emptyStatus(machineId, STALE_PAIRING_ERROR);
    if (exitCode !== 0 || Buffer.byteLength(stdout) >= 2048) throw Error("Watcher unavailable");
    return parseStatus(JSON.parse(stdout), action, machineId, expectedId, expectedRevision);
  } catch {
    return emptyStatus(machineId, "Could not manage the remote watcher. Check the connection and pairing.");
  }
}

function parseStatus(
  value: unknown,
  action: WatcherAction,
  machineId: string,
  expectedId: string | null,
  expectedRevision: string | null,
): PushWatcherStatus {
  if (value === null && (action === "status" || action === "remove")) return emptyStatus(machineId);
  // SSH output is untrusted. Reconstruct every field and never forward
  // stderr, a remote error, an arbitrary key, or URL credentials/path.
  if (!value || typeof value !== "object" || action === "remove") throw Error("Invalid watcher response");
  const { savedHostId, backend, relayOrigin, revision, running } = value as Record<string, unknown>;
  if (!uuid(savedHostId) || typeof revision !== "string" || !REVISION_RE.test(revision) ||
      (action === "start" && !running) || (action === "stop" && running) ||
      (expectedId && expectedId !== savedHostId) || (expectedRevision && expectedRevision !== revision) ||
      (backend !== "herdr" && backend !== "tmux") ||
      typeof running !== "boolean" || typeof relayOrigin !== "string" || relayOrigin.length > 512 ||
      /[a-f0-9]{32}/i.test(relayOrigin) || !relayOrigin.startsWith("https://") || new URL(relayOrigin).origin !== relayOrigin)
    throw Error("Invalid watcher response");
  return { machineId, savedHostId, backend, relayOrigin, revision, state: running ? "running" : "stopped", lastError: null };
}
