export interface TailscaleDevice {
  hostName: string;
  dnsName: string;
  ips: string[];
  os: string;
  online: boolean;
  active: boolean;
  exitNode: boolean;
  isSelf: boolean;
  backendPreference: "auto";
  username?: string;
}

export function parseTailscaleStatus(text: string, showAll = false, username?: string): TailscaleDevice[] {
  const status = JSON.parse(text);
  if (!status || (status.BackendState !== undefined && status.BackendState !== "Running") || (!status.Self && !status.Peer)) {
    throw new Error("Tailscale is not connected.");
  }
  const devices: TailscaleDevice[] = [];
  function add(value: unknown, isSelf: boolean): void {
    if (!value || typeof value !== "object") return;
    const v = value as Record<string, unknown>;
    const os = typeof v.OS === "string" ? v.OS : "";
    if (!isSelf && !showAll && /^(ios|android)$/i.test(os)) return;
    const hostName = typeof v.HostName === "string" ? v.HostName : "";
    const dnsName = typeof v.DNSName === "string" ? v.DNSName.replace(/\.$/, "") : "";
    const ips = Array.isArray(v.TailscaleIPs) ? v.TailscaleIPs.filter((ip): ip is string =>
      typeof ip === "string" && (/^100(?:\.\d{1,3}){3}$/.test(ip) || /^[\da-f]*:[\da-f:]+$/i.test(ip))) : [];
    ips.sort((a, b) => Number(b.startsWith("100.")) - Number(a.startsWith("100.")));
    if (!hostName && !dnsName && !ips.length) return;
    devices.push({ hostName, dnsName, ips, os, online: v.Online === true, active: v.Active === true,
      exitNode: v.ExitNode === true, isSelf, backendPreference: "auto", username });
  }
  add(status.Self, true);
  for (const peer of Object.values(status.Peer ?? {})) add(peer, false);
  const rank = (d: TailscaleDevice) => d.online ? (/^(macos|linux)$/i.test(d.os) ? 0 : 1) : 2;
  return devices.sort((a, b) => rank(a) - rank(b) || a.hostName.localeCompare(b.hostName));
}
