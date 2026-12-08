import { useMemo, useState } from "react";
import type { DashboardActiveWindow } from "../../../usage/dashboard-types.js";
import {
	CHART_H,
	CHART_W,
	computeChartLayout,
	PAD_LEFT,
	PAD_TOP,
	PLOT_H,
	PLOT_W,
} from "../../lib/active-window-chart-layout.js";
import {
	type CycleKindFilter,
	countWindowKinds,
	cycleAriaLabel,
	cycleKey,
	selectActivePills,
	selectChartCycles,
} from "../../lib/active-window-cycle.js";
import type { Translate } from "../../lib/usage-format.js";
import { ActiveStrip } from "./ActiveStrip.js";
import { ActiveWindowsChart } from "./ActiveWindowsChart.js";
import { CycleInspector } from "./CycleInspector.js";
import { CycleTooltip } from "./CycleTooltip.js";

interface Props {
	windows: readonly DashboardActiveWindow[];
	now?: number;
	initialKind?: CycleKindFilter;
	initialSelectedId?: string;
	t: Translate;
}

/**
 * Pure-SVG Dual-Axis Combo Chart for Quota Cycles:
 * - Left Y-axis + rounded bars: Cycle Token Usage (`totalTokens`), colored by provider
 * - Right Y-axis (0–100%) + line & semantic dots: Quota Utilization % (`quotaUsedPercent`), breaking cleanly across missing gaps
 * - Top clickable strip for active (`isCurrent`) cycles + click-to-pin inline Cycle Inspector strip below
 */
export function ActiveWindowsPanel({
	windows,
	now = Date.now(),
	initialKind = "all",
	initialSelectedId,
	t,
}: Props) {
	const [kindFilter, setKindFilter] = useState<CycleKindFilter>(initialKind);
	const [hoveredIdx, setHoveredIdx] = useState<number | undefined>(undefined);
	const [selectedId, setSelectedId] = useState<string | undefined>(
		initialSelectedId,
	);

	const kindCounts = useMemo(() => countWindowKinds(windows), [windows]);

	const chartCycles = useMemo(
		() => selectChartCycles(windows, kindFilter),
		[windows, kindFilter],
	);

	const activePills = useMemo(
		() => selectActivePills(chartCycles),
		[chartCycles],
	);

	const { tokenTicks, maxTokens, xTickIndices, lineSegments } = useMemo(
		() => computeChartLayout(chartCycles),
		[chartCycles],
	);

	const selectedCycle = useMemo(() => {
		if (selectedId === undefined) {
			return undefined;
		}
		return chartCycles.find((win, idx) => cycleKey(win, idx) === selectedId);
	}, [chartCycles, selectedId]);

	const hoveredCycle =
		hoveredIdx !== undefined ? chartCycles[hoveredIdx] : undefined;
	const step = chartCycles.length > 0 ? PLOT_W / chartCycles.length : PLOT_W;
	const barWidth = Math.max(10, Math.min(34, step * 0.56));

	const toggleSelect = (id: string) => {
		setSelectedId((current) => (current === id ? undefined : id));
	};

	return (
		<section
			className="dsh-usage-card"
			aria-label={t("usageActiveWindowsTitle")}
		>
			<div className="dsh-usage-card-header">
				<div>
					<h2 className="dsh-usage-card-title">
						{t("usageActiveWindowsTitle")}
					</h2>
					<p className="dsh-usage-card-subtitle">
						{t("usageActiveWindowsNote")}
					</p>
				</div>

				{windows.length > 0 && (
					<div className="dsh-usage-cycle-controls">
						<fieldset
							className="dsh-usage-segmented"
							style={{ margin: 0, minInlineSize: 0 }}
							aria-label={t("usageKind")}
						>
							<button
								type="button"
								className="dsh-usage-pill"
								aria-pressed={kindFilter === "all"}
								onClick={() => setKindFilter("all")}
							>
								{t("usageCyclesKindAll", { count: kindCounts.all })}
							</button>
							<button
								type="button"
								className="dsh-usage-pill"
								aria-pressed={kindFilter === "5h"}
								disabled={kindCounts["5h"] === 0}
								onClick={() => setKindFilter("5h")}
							>
								{t("usageCyclesKind5h", { count: kindCounts["5h"] })}
							</button>
							<button
								type="button"
								className="dsh-usage-pill"
								aria-pressed={kindFilter === "weekly"}
								disabled={kindCounts.weekly === 0}
								onClick={() => setKindFilter("weekly")}
							>
								{t("usageCyclesKindWeekly", { count: kindCounts.weekly })}
							</button>
						</fieldset>
					</div>
				)}
			</div>

			{chartCycles.length === 0 ? (
				<p
					className="dsh-usage-card-subtitle"
					style={{ margin: "12px 0", textAlign: "center" }}
				>
					{t("usageActiveWindowsEmpty")}
				</p>
			) : (
				<>
					{/* Compact Active Cycles Summary Strip + Chart Legend */}
					<div className="dsh-usage-cycles-legend-row">
						{activePills.length > 0 ? (
							<ActiveStrip
								pills={activePills}
								selectedId={selectedId}
								onToggle={toggleSelect}
								t={t}
							/>
						) : (
							<span />
						)}

						<div className="dsh-usage-legend" aria-hidden="true">
							<span className="dsh-usage-legend-item">
								<span
									className="dsh-usage-legend-swatch"
									style={{ background: "var(--dsh-tok-input)" }}
								/>
								{t("usageCyclesLegendTokens")}
							</span>
							<span className="dsh-usage-legend-item">
								<span className="dsh-usage-legend-active-bar" />
								{t("usageCyclesLegendActive")}
							</span>
							<span className="dsh-usage-legend-item">
								<span className="dsh-usage-legend-line" />
								{t("usageCyclesLegendQuota")}
							</span>
							<span className="dsh-usage-legend-item">
								<span className="dsh-usage-legend-hollow" />
								{t("usageCyclesLegendNa")}
							</span>
						</div>
					</div>

					{/* Pure-SVG Dual-Axis Combo Chart */}
					<div className="dsh-usage-combo-wrap">
						<ActiveWindowsChart
							chartCycles={chartCycles}
							tokenTicks={tokenTicks}
							maxTokens={maxTokens}
							xTickIndices={xTickIndices}
							lineSegments={lineSegments}
							step={step}
							barWidth={barWidth}
							hoveredIdx={hoveredIdx}
							selectedId={selectedId}
							t={t}
						/>

						{chartCycles.map((win, index) => {
							const id = cycleKey(win, index);
							return (
								<button
									key={id}
									type="button"
									aria-pressed={selectedId === id}
									aria-label={cycleAriaLabel(win, t)}
									style={{
										position: "absolute",
										left: `${((PAD_LEFT + index * step) / CHART_W) * 100}%`,
										top: `${(PAD_TOP / CHART_H) * 100}%`,
										width: `${(step / CHART_W) * 100}%`,
										height: `${((PLOT_H + 22) / CHART_H) * 100}%`,
										padding: 0,
										border: 0,
										background: "transparent",
										cursor: "pointer",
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
									onClick={() => toggleSelect(id)}
								/>
							);
						})}

						{/* Interactive Auto-Flipping Hover Tooltip */}
						{hoveredCycle !== undefined && hoveredIdx !== undefined && (
							<CycleTooltip
								cycle={hoveredCycle}
								index={hoveredIdx}
								total={chartCycles.length}
								now={now}
								t={t}
							/>
						)}
					</div>

					{/* Click-to-Pin Inline Cycle Inspector Strip */}
					{selectedCycle !== undefined ? (
						<CycleInspector
							cycle={selectedCycle}
							now={now}
							t={t}
							onClear={() => setSelectedId(undefined)}
						/>
					) : (
						<p className="dsh-usage-card-subtitle" style={{ margin: 0 }}>
							{t("usageCyclesInspectorHint")}
						</p>
					)}
				</>
			)}
		</section>
	);
}
