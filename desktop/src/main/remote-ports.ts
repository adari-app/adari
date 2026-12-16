import type { ListeningPort, LoopbackFamily } from "../shared/ipc-contract";
import type { ReadOnlyCommandRunner } from "../shared/changes/reader";

const byteLimit = 64 * 1024;
const probe = `/bin/sh -c '(lsof -nP -iTCP -sTCP:LISTEN 2>/dev/null || ss -ltnp 2>/dev/null) | head -c ${byteLimit}'`;

function listenerFamily(host: string, lsofType?: string): LoopbackFamily | undefined {
  if (host === "127.0.0.1" || host === "0.0.0.0") return "ipv4";
  if (host === "::1" || host === "::") return "ipv6";
  if (lsofType === "IPv6") return "ipv6";
  if (lsofType === "IPv4") return "ipv4";
  return undefined;
}

export function parseListeners(output: string): ListeningPort[] {
  const found = new Map<string, ListeningPort>();
  for (const line of output.slice(0, byteLimit).split("\n")) {
    const lsof = /^(\S+)\s+(\d+)\s+(.*)\bTCP\s+(\S+)\s+\(LISTEN\)\s*$/.exec(line);
    const ss = /^\s*LISTEN\s+\d+\s+\d+\s+(\S+)\s+\S+(.*)$/.exec(line);
    const address = lsof?.[4] ?? ss?.[1];
    const match = address?.match(/^(\*|127\.0\.0\.1|0\.0\.0\.0|\[::1\]|::1|\[::\]|::):(\d{1,5})$/);
    if (!match) continue;
    const port = Number(match[2]);
    if (port < 1 || port > 65535) continue;
    const owner = /"([^"]+)",pid=(\d+)/.exec(ss?.[2] ?? "");
    const name = lsof?.[1]?.replace(/\\x20/g, " ") ?? owner?.[1];
    const pid = Number(lsof?.[2] ?? owner?.[2]);
    const host = match[1]!.replace(/[[\]]/g, "");
    const lsofType = lsof ? /\b(IPv4|IPv6)\b/.exec(lsof[3]!)?.[1] : undefined;
    const family = listenerFamily(host, lsofType);
    const listener: ListeningPort = {
      port,
      host,
      ...(family === undefined ? {} : { family }),
      process: name?.slice(0, 80) ?? null,
      pid: Number.isSafeInteger(pid) && pid > 0 ? pid : null,
    };
    found.set(`${port}/${host}/${family ?? ""}/${listener.pid}`, listener);
    if (found.size >= 256) break;
  }
  return [...found.values()].sort((a, b) => a.port - b.port);
}

export async function listeningPorts(runner: ReadOnlyCommandRunner): Promise<ListeningPort[]> {
  return parseListeners(await runner.runReadOnlyCommand(probe, byteLimit, AbortSignal.timeout(3000)));
}
