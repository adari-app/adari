// The Usage Deck's burn chart for one quota window (shared/usage-quota.ts buildBurnChart):
// the window's own readings as a stepped line over its cycle, the projection dashed from now
// to the cap or the reset, the overrun stretch shaded, and hairlines at now, at the reset and
// at the 100% cap. Lines are SVG with non-scaling strokes; every label and reading dot is
// HTML placed by percent, so text never stretches with the plot. Fewer than 2 readings is a
// warming state that still draws the rules and any projection, never an empty box.

import { useMemo } from "react";

import {
  buildBurnChart,
  clampPercent,
  formatBurnRate,
  formatCompactDuration,
  isRedundantProviderLabel,
  maskSensitiveText,
  type UsageBurnChartPoint,
  type UsageRunwayRow,
} from "../../shared/usage-quota";

const plotWidth = 600;
const plotHeight = 180;

function px(point: UsageBurnChartPoint): string {
  return `${(point.x * plotWidth).toFixed(1)} ${(plotHeight - (point.y / 100) * plotHeight).toFixed(1)}`;
}

function stepPath(points: readonly UsageBurnChartPoint[]): string {
  if (points.length === 0) return "";
  return points.map((point, index) => `${index === 0 ? "M" : "L"} ${px(point)}`).join(" ");
}

function edgeAnchor(x: number): "start" | "middle" | "end" {
  if (x < 0.08) return "start";
  if (x > 0.92) return "end";
  return "middle";
}

export function UsageRunwayChart({
  row,
  nowMs,
  hideEmails = false,
}: {
  readonly row: UsageRunwayRow | null;
  readonly nowMs: number;
  readonly hideEmails?: boolean;
}) {
  const chart = useMemo(() => (row === null ? null : buildBurnChart(row.window, nowMs)), [row, nowMs]);

  if (row === null || chart === null) {
    return (
      <section className="usage-burn" data-usage-burn-chart="empty">
        <div className="usage-burn-head">
          <span className="usage-kicker">Burn</span>
        </div>
        <div className="usage-burn-note">Pick a window to see its burn. Windows appear once a machine reports a quota.</div>
      </section>
    );
  }

  const runway = row.runway;
  const risk = runway.risk;
  const steps = stepPath(chart.steps);
  const caption =
    runway.status === "reset_passed"
      ? "This window reset since it was last read"
      : chart.state === "warming"
        ? `Collecting readings · ${Math.min(chart.sampleCount, 1)} of 2`
        : `${chart.sampleCount} readings this cycle`;
  const nowAnchor = edgeAnchor(chart.nowX);
  const resetX = chart.resetX;
  const showReset = resetX !== undefined && Math.abs(resetX - chart.nowX) > 0.06;

  const remainingPct = Math.round(clampPercent(100 - runway.usedPercent));
  const accountTitle = hideEmails ? maskSensitiveText(row.accountTitle) : row.accountTitle;
  const windowName = hideEmails ? maskSensitiveText(row.windowName) : row.windowName;
  const titleParts = isRedundantProviderLabel(accountTitle, row.provider)
    ? [row.providerName, windowName]
    : accountTitle.toLowerCase().startsWith(row.providerName.toLowerCase())
      ? [accountTitle, windowName]
      : [row.providerName, accountTitle, windowName];
  const chartTitle = titleParts.join(" · ");

  return (
    <section className={`usage-burn risk-${risk}`} data-usage-burn-chart={chart.state} data-usage-burn-window={row.key}>
      <div className="usage-burn-head">
        <span className="usage-kicker">Burn</span>
        <span className="usage-burn-title" title={chartTitle}>
          {chartTitle}
        </span>
        <span className="sp" />
        <span className="usage-burn-figure">{formatBurnRate(runway)}</span>
        <span className="usage-burn-figure dim">{remainingPct}% left</span>
      </div>

      <div className="usage-burn-frame">
        <div className="usage-burn-yaxis" aria-hidden="true">
          <span style={{ top: "0%" }}>100</span>
          <span style={{ top: "50%" }}>50</span>
          <span style={{ top: "100%" }}>0</span>
        </div>
        <div className="usage-burn-plot">
          <svg
            className="usage-burn-svg"
            viewBox={`0 0 ${plotWidth} ${plotHeight}`}
            preserveAspectRatio="none"
            role="img"
            aria-label={`${windowName}: ${Math.round(runway.usedPercent)}% used, ${runway.headline}`}
          >
            {chart.overrun !== undefined ? (
              <rect
                className="usage-burn-overrun"
                x={chart.overrun.x1 * plotWidth}
                y={0}
                width={Math.max(0, (chart.overrun.x2 - chart.overrun.x1) * plotWidth)}
                height={plotHeight}
              />
            ) : null}
            {[25, 50, 75].map((level) => (
              <line
                key={level}
                className="usage-burn-grid"
                x1={0}
                x2={plotWidth}
                y1={plotHeight - (level / 100) * plotHeight}
                y2={plotHeight - (level / 100) * plotHeight}
                vectorEffect="non-scaling-stroke"
              />
            ))}
            <line className="usage-burn-cap" x1={0} x2={plotWidth} y1={0.5} y2={0.5} vectorEffect="non-scaling-stroke" />
            <line className="usage-burn-base" x1={0} x2={plotWidth} y1={plotHeight - 0.5} y2={plotHeight - 0.5} vectorEffect="non-scaling-stroke" />
            {resetX !== undefined ? (
              <line
                className="usage-burn-rule reset"
                x1={Math.min(plotWidth - 0.5, resetX * plotWidth)}
                x2={Math.min(plotWidth - 0.5, resetX * plotWidth)}
                y1={0}
                y2={plotHeight}
                vectorEffect="non-scaling-stroke"
              />
            ) : null}
            <line
              className="usage-burn-rule now"
              x1={Math.max(0.5, chart.nowX * plotWidth)}
              x2={Math.max(0.5, chart.nowX * plotWidth)}
              y1={0}
              y2={plotHeight}
              vectorEffect="non-scaling-stroke"
            />
            {chart.projection !== undefined ? (
              <path
                className="usage-burn-projection"
                d={`M ${px(chart.projection.from)} L ${px(chart.projection.to)}`}
                vectorEffect="non-scaling-stroke"
              />
            ) : null}
            {steps !== "" ? <path className="usage-burn-steps" d={steps} vectorEffect="non-scaling-stroke" /> : null}
          </svg>
          {chart.samples.map((point, index) => (
            <span
              key={index}
              className="usage-burn-dot"
              style={{ left: `${point.x * 100}%`, top: `${100 - point.y}%` }}
              aria-hidden="true"
            />
          ))}
          <span className="usage-burn-caption">{caption}</span>
        </div>
      </div>

      <div className="usage-burn-xaxis" aria-hidden="true">
        <span className="start">{resetX !== undefined ? "Window start" : "First reading"}</span>
        <span className={`now ${nowAnchor}`} style={{ left: `${chart.nowX * 100}%` }}>
          Now
        </span>
        {showReset && resetX !== undefined ? (
          <span className={`reset ${edgeAnchor(resetX)}`} style={{ left: `${resetX * 100}%` }}>
            Reset{runway.resetInMs !== undefined ? ` ${formatCompactDuration(runway.resetInMs)}` : ""}
          </span>
        ) : null}
      </div>

      <div className="usage-burn-legend">
        <span className="usage-burn-key observed">Observed</span>
        <span className="usage-burn-key projected">{runway.burnSource === "average" ? "Projected from average" : "Projected"}</span>
        {chart.overrun !== undefined ? <span className="usage-burn-key overrun">Past cap</span> : null}
        <span className="sp" />
        <span className={`usage-burn-verdict risk-${risk}`}>{runway.headline}</span>
      </div>
    </section>
  );
}
