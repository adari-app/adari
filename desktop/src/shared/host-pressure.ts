export interface HostMetrics {
  load1m?: number;
  cpuCount?: number;
  memUsedRatio?: number;
}

export function hostPressure({ load1m = 0, cpuCount = 1, memUsedRatio = 0 }: HostMetrics): "calm" | "busy" | "high" {
  const ratio = load1m / Math.max(1, cpuCount);
  if (ratio >= 1.5 || memUsedRatio >= 0.9) return "high";
  if (ratio >= 0.85 || memUsedRatio >= 0.78) return "busy";
  return "calm";
}

export function pressureTooltip({ load1m, cpuCount, memUsedRatio }: HostMetrics): string {
  const parts: string[] = [];
  if (load1m !== undefined && Number.isFinite(load1m)) {
    const cores = cpuCount && cpuCount > 0 ? ` / ${cpuCount} ${cpuCount === 1 ? "core" : "cores"}` : "";
    parts.push(`Load ${load1m.toFixed(1)}${cores}`);
  }
  if (memUsedRatio !== undefined && Number.isFinite(memUsedRatio)) parts.push(`${Math.round(memUsedRatio * 100)}% RAM`);
  return parts.join(" · ");
}
