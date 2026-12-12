import { useMemo, useState } from "react";
import type {
	DashboardDailyBucket,
	DashboardModelSummary,
	DashboardProviderBreakdown,
} from "../../../usage/dashboard/dashboard-types.js";
import {
	CHART_H,
	CHART_W,
	PAD_LEFT,
	PAD_RIGHT,
	PAD_TOP,
	PLOT_H,
	PLOT_W,
	tickAnchor,
	xTickIndicesFor,
} from "../../lib/dashboard/usage-trend-chart-layout.js";
import {
	computeNiceTicks,
	formatCompactTokens,
	formatShortUtcDate,
	formatTokens,
	type Translate,
} from "../../lib/usage/usage-format.js";
import type { DistributionMode } from "../../state/usage-dashboard-state.js";
import { DistributionChart } from "./DistributionChart.js";

interface Props {
	daily: readonly DashboardDailyBucket[];
	models: readonly DashboardModelSummary[];
	providerBreakdown: readonly DashboardProviderBreakdown[];
	distributionMode: DistributionMode;
	onDistributionMode: (mode: DistributionMode) => void;
	onSelectDate?: (date: string) => void;
	t: Translate;
}

function DailyTrendChart({
	daily,
	onSelectDate,
	t,
}: {
	daily: readonly DashboardDailyBucket[];
	onSelectDate?: (date: string) => void;
	t: Translate;
}) {
	const [hoveredIdx, setHoveredIdx] = useState<number | undefined>(undefined);

	const { maxVal, ticks, hasData, xTickIndices } = useMemo(() => {
		let max = 0;
		for (const day of daily) {
			if (day.totalTokens > max) {
				max = day.totalTokens;
			}
		}
		const niceTicks = computeNiceTicks(max, 4);
		const top = niceTicks[niceTicks.length - 1] ?? 1;
		const indices = xTickIndicesFor(daily.length);
		return {
			maxVal: top,
			ticks: niceTicks,
			hasData: max > 0,
			xTickIndices: indices,
		};
	}, [daily]);

	const hovered = hoveredIdx !== undefined ? daily[hoveredIdx] : undefined;
	const step = daily.length > 0 ? PLOT_W / daily.length : PLOT_W;
	const barWidth = Math.max(2, Math.min(24, step * 0.68));

	return (
		<section className="dsh-usage-card" aria-label={t("usageTrendTitle")}>
			<div className="dsh-usage-card-header">
				<div>
					<h2 className="dsh-usage-card-title">{t("usageTrendTitle")}</h2>
					<p className="dsh-usage-card-subtitle">{t("usageTrendSubtitle")}</p>
				</div>
				<div className="dsh-usage-legend" aria-hidden="true">
					<span className="dsh-usage-legend-item">
						<span
							className="dsh-usage-legend-swatch"
							style={{ background: "var(--dsh-tok-input)" }}
						/>
						{t("usageLegendInput")}
					</span>
					<span className="dsh-usage-legend-item">
						<span
							className="dsh-usage-legend-swatch"
							style={{ background: "var(--dsh-tok-output)" }}
						/>
						{t("usageLegendOutput")}
					</span>
					<span className="dsh-usage-legend-item">
						<span
							className="dsh-usage-legend-swatch"
							style={{ background: "var(--dsh-tok-cache-read)" }}
						/>
						{t("usageLegendCacheRead")}
					</span>
					<span className="dsh-usage-legend-item">
						<span
							className="dsh-usage-legend-swatch"
							style={{ background: "var(--dsh-tok-cache-write)" }}
						/>
						{t("usageLegendCacheWrite")}
					</span>
				</div>
			</div>

			{!hasData ? (
				<p
					className="dsh-usage-card-subtitle"
					style={{ margin: "24px 0", textAlign: "center" }}
				>
					{t("usageTrendEmpty")}
				</p>
			) : (
				<div className="dsh-usage-chart-wrap">
					<svg
						className="dsh-usage-chart-svg"
						viewBox={`0 0 ${CHART_W} ${CHART_H}`}
						role="img"
						aria-label={t("usageTrendTitle")}
					>
						{/* Horizontal gridlines + Y ticks */}
						{ticks.map((tick) => {
							const y = PAD_TOP + PLOT_H - (tick / maxVal) * PLOT_H;
							return (
								<g key={tick}>
									<line
										x1={PAD_LEFT}
										x2={CHART_W - PAD_RIGHT}
										y1={y}
										y2={y}
										stroke="var(--dsw-alias-border-l2)"
										strokeWidth="0.75"
										strokeDasharray={tick === 0 ? undefined : "3 3"}
									/>
									<text
										x={PAD_LEFT - 8}
										y={y + 3.5}
										textAnchor="end"
										fontSize="10.5"
										fill="var(--dsw-alias-label-tertiary)"
										style={{ fontVariantNumeric: "tabular-nums" }}
									>
										{formatCompactTokens(tick)}
									</text>
								</g>
							);
						})}

						{/* Stacked bars */}
						{daily.map((day, index) => {
							const slotX = PAD_LEFT + index * step;
							const barX = slotX + (step - barWidth) / 2;
							const segments = [
								{
									key: "input",
									value: day.inputTokens,
									color: "var(--dsh-tok-input)",
								},
								{
									key: "output",
									value: day.outputTokens,
									color: "var(--dsh-tok-output)",
								},
								{
									key: "cacheRead",
									value: day.cacheReadTokens,
									color: "var(--dsh-tok-cache-read)",
								},
								{
									key: "cacheWrite",
									value: day.cacheWriteTokens,
									color: "var(--dsh-tok-cache-write)",
								},
							];
							let yCursor = PAD_TOP + PLOT_H;
							const isHovered = hoveredIdx === index;
							return (
								<g key={day.date}>
									{isHovered && (
										<rect
											x={slotX}
											y={PAD_TOP}
											width={step}
											height={PLOT_H}
											rx={3}
											fill="var(--dsw-alias-interactive-bg-hover, rgba(128,128,128,0.08))"
										/>
									)}
									{segments.map((seg) => {
										if (seg.value <= 0) {
											return null;
										}
										const h = Math.max(1, (seg.value / maxVal) * PLOT_H);
										yCursor -= h;
										return (
											<rect
												key={seg.key}
												x={barX}
												y={yCursor}
												width={barWidth}
												height={h}
												rx={1.2}
												fill={seg.color}
												opacity={
													hoveredIdx === undefined || isHovered ? 0.94 : 0.52
												}
											/>
										);
									})}
								</g>
							);
						})}

						{/* X-axis ticks */}
						{xTickIndices.map((idx) => {
							const day = daily[idx];
							if (day === undefined) {
								return null;
							}
							const x = PAD_LEFT + idx * step + step / 2;
							const anchor = tickAnchor(idx, daily.length);
							return (
								<text
									key={day.date}
									x={x}
									y={CHART_H - 6}
									textAnchor={anchor}
									fontSize="10.5"
									fill="var(--dsw-alias-label-tertiary)"
								>
									{formatShortUtcDate(day.date)}
								</text>
							);
						})}
					</svg>

					{daily.map((day, index) => (
						<button
							key={day.date}
							type="button"
							aria-label={`${day.date}: ${formatTokens(day.totalTokens)}`}
							style={{
								position: "absolute",
								left: `${((PAD_LEFT + index * step) / CHART_W) * 100}%`,
								top: `${(PAD_TOP / CHART_H) * 100}%`,
								width: `${(step / CHART_W) * 100}%`,
								height: `${(PLOT_H / CHART_H) * 100}%`,
								padding: 0,
								border: 0,
								background: "transparent",
								cursor: onSelectDate ? "pointer" : "default",
							}}
							onMouseEnter={() => setHoveredIdx(index)}
							onMouseLeave={() =>
								setHoveredIdx((current) =>
									current === index ? undefined : current,
								)
							}
							onFocus={() => setHoveredIdx(index)}
							onBlur={() =>
								setHoveredIdx((current) =>
									current === index ? undefined : current,
								)
							}
							onClick={() => onSelectDate?.(day.date)}
						/>
					))}

					{hovered !== undefined && hoveredIdx !== undefined && (
						<div
							className="dsh-usage-tooltip"
							style={
								hoveredIdx > daily.length * 0.58 ? { left: 12 } : { right: 12 }
							}
						>
							<div style={{ fontWeight: 600, marginBottom: 4 }}>
								{hovered.date} (UTC)
							</div>
							<div
								className="dsh-usage-tooltip-row"
								style={{ fontWeight: 600, marginBottom: 4 }}
							>
								<span>{t("usageKpiTotal")}</span>
								<span>{formatTokens(hovered.totalTokens)}</span>
							</div>
							<div className="dsh-usage-tooltip-row">
								<span style={{ color: "var(--dsh-tok-input)" }}>
									{t("usageLegendInput")}
								</span>
								<span>{formatTokens(hovered.inputTokens)}</span>
							</div>
							<div className="dsh-usage-tooltip-row">
								<span style={{ color: "var(--dsh-tok-output)" }}>
									{t("usageLegendOutput")}
								</span>
								<span>{formatTokens(hovered.outputTokens)}</span>
							</div>
							<div className="dsh-usage-tooltip-row">
								<span style={{ color: "var(--dsh-tok-cache-read)" }}>
									{t("usageLegendCacheRead")}
								</span>
								<span>{formatTokens(hovered.cacheReadTokens)}</span>
							</div>
							<div className="dsh-usage-tooltip-row">
								<span style={{ color: "var(--dsh-tok-cache-write)" }}>
									{t("usageLegendCacheWrite")}
								</span>
								<span>{formatTokens(hovered.cacheWriteTokens)}</span>
							</div>
							{hovered.reasoningTokens > 0 && (
								<div style={{ marginTop: 4, opacity: 0.8 }}>
									{t("usageKpiReasoning", {
										count: formatTokens(hovered.reasoningTokens),
									})}
								</div>
							)}
						</div>
					)}
				</div>
			)}
		</section>
	);
}

/**
 * 使用量の日次推移・モデル別・プロバイダー別のグラフ群
 *
 * @returns グラフ群の要素
 */
export function UsageCharts({
	daily,
	models,
	providerBreakdown,
	distributionMode,
	onDistributionMode,
	onSelectDate,
	t,
}: Props) {
	return (
		<div className="dsh-usage-charts-grid">
			<DailyTrendChart
				daily={daily}
				{...(onSelectDate ? { onSelectDate } : {})}
				t={t}
			/>
			<DistributionChart
				models={models}
				providerBreakdown={providerBreakdown}
				mode={distributionMode}
				onMode={onDistributionMode}
				t={t}
			/>
		</div>
	);
}
