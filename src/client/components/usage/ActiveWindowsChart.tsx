import type { DashboardActiveWindow } from "../../../usage/dashboard/dashboard-types.js";
import {
	CHART_H,
	CHART_W,
	PAD_LEFT,
	PAD_RIGHT,
	PAD_TOP,
	PLOT_H,
	xTickAnchor,
} from "../../lib/dashboard/active-window-chart-layout.js";
import { cycleKey } from "../../lib/dashboard/active-window-cycle.js";
import {
	formatCompactTokens,
	formatCycleAxisLabel,
	type Translate,
} from "../../lib/usage/usage-format.js";
import { CycleBar, QuotaMarker } from "./ActiveWindowsChartMarks.js";

const QUOTA_TICKS = [0, 25, 50, 75, 100] as const;

interface ChartProps {
	chartCycles: readonly DashboardActiveWindow[];
	tokenTicks: readonly number[];
	maxTokens: number;
	xTickIndices: readonly number[];
	lineSegments: readonly { points: string }[];
	step: number;
	barWidth: number;
	hoveredIdx: number | undefined;
	selectedId: string | undefined;
	t: Translate;
}

/**
 * トークン量の棒とクォータ割合の折れ線を重ねた SVG チャートを描く
 *
 * @param props - 周期、軸の目盛り、寸法、ホバーと選択の状態、翻訳関数
 * @returns SVG の要素
 */
export function ActiveWindowsChart(props: ChartProps) {
	const {
		chartCycles,
		tokenTicks,
		maxTokens,
		xTickIndices,
		lineSegments,
		step,
		barWidth,
		hoveredIdx,
		selectedId,
		t,
	} = props;
	return (
		<svg
			className="dsh-usage-combo-svg"
			viewBox={`0 0 ${CHART_W} ${CHART_H}`}
			role="img"
			aria-label={t("usageActiveWindowsTitle")}
		>
			{/* Axis titles */}
			<text
				x={PAD_LEFT - 10}
				y={13}
				textAnchor="end"
				fontSize="10"
				fontWeight="500"
				fill="var(--dsw-alias-label-tertiary)"
			>
				{t("usageCyclesAxisTokens")}
			</text>
			<text
				x={CHART_W - PAD_RIGHT + 8}
				y={13}
				textAnchor="start"
				fontSize="10"
				fontWeight="500"
				fill="var(--dsw-alias-label-tertiary)"
			>
				{t("usageCyclesAxisQuota")}
			</text>

			{/* Horizontal gridlines + Right Y-axis (0%..100%) */}
			{QUOTA_TICKS.map((pct) => {
				const y = PAD_TOP + PLOT_H - (pct / 100) * PLOT_H;
				return (
					<g key={`q-${pct}`}>
						<line
							x1={PAD_LEFT}
							x2={CHART_W - PAD_RIGHT}
							y1={y}
							y2={y}
							stroke="var(--dsw-alias-border-l2)"
							strokeWidth="0.75"
							strokeDasharray={pct === 0 ? undefined : "3 3"}
						/>
						<text
							x={CHART_W - PAD_RIGHT + 8}
							y={y + 3.5}
							textAnchor="start"
							fontSize="10.5"
							fill="var(--dsw-alias-label-tertiary)"
							style={{ fontVariantNumeric: "tabular-nums" }}
						>
							{pct}%
						</text>
					</g>
				);
			})}

			{/* Subtle 80% quota warning guide */}
			<line
				x1={PAD_LEFT}
				x2={CHART_W - PAD_RIGHT}
				y1={PAD_TOP + PLOT_H - 0.8 * PLOT_H}
				y2={PAD_TOP + PLOT_H - 0.8 * PLOT_H}
				stroke="var(--dsw-alias-state-warn-primary, #f59e0b)"
				strokeOpacity="0.28"
				strokeWidth="1"
				strokeDasharray="4 4"
			/>

			{/* Left Y-axis ticks (Token Usage) */}
			{tokenTicks.map((tick) => {
				const ratio = maxTokens > 0 ? tick / maxTokens : 0;
				const y = PAD_TOP + PLOT_H - ratio * PLOT_H;
				return (
					<text
						key={`t-${tick}`}
						x={PAD_LEFT - 10}
						y={y + 3.5}
						textAnchor="end"
						fontSize="10.5"
						fill="var(--dsw-alias-label-tertiary)"
						style={{ fontVariantNumeric: "tabular-nums" }}
					>
						{formatCompactTokens(tick)}
					</text>
				);
			})}

			{/* Cycle Bars + Provider Dots + Hit Targets */}
			{chartCycles.map((win, index) => {
				const id = cycleKey(win, index);
				return (
					<CycleBar
						key={id}
						win={win}
						index={index}
						id={id}
						step={step}
						barWidth={barWidth}
						maxTokens={maxTokens}
						hoveredIdx={hoveredIdx}
						selectedId={selectedId}
					/>
				);
			})}

			{/* Quota % Polyline (contiguous segments only — never bridging undefined as 0%) */}
			{lineSegments.map((seg) => (
				<g key={seg.points} style={{ pointerEvents: "none" }}>
					<polyline
						points={seg.points}
						fill="none"
						stroke="var(--dsw-alias-card-fill, var(--dsw-alias-bg-layer-1))"
						strokeWidth="4.5"
						strokeLinecap="round"
						strokeLinejoin="round"
						opacity="0.85"
					/>
					<polyline
						points={seg.points}
						fill="none"
						stroke="var(--dsw-alias-label-primary)"
						strokeWidth="2"
						strokeLinecap="round"
						strokeLinejoin="round"
						opacity="0.82"
					/>
				</g>
			))}

			{/* Quota % Semantic Dots + Peak Ticks + Hollow N/A Markers */}
			{chartCycles.map((win, index) => {
				const id = cycleKey(win, index);
				return (
					<QuotaMarker
						key={`dot-${id}`}
						win={win}
						index={index}
						id={id}
						step={step}
						hoveredIdx={hoveredIdx}
						selectedId={selectedId}
					/>
				);
			})}

			{/* X-axis chronological cycle labels (thinned to guarantee zero overlap) */}
			{xTickIndices.map((idx) => {
				const win = chartCycles[idx];
				if (win === undefined) {
					return null;
				}
				const x = PAD_LEFT + idx * step + step / 2;
				const anchor = xTickAnchor(idx, chartCycles.length);
				return (
					<text
						key={`x-${idx}`}
						x={x}
						y={CHART_H - 10}
						textAnchor={anchor}
						fontSize="10.5"
						fill="var(--dsw-alias-label-tertiary)"
						style={{ fontVariantNumeric: "tabular-nums" }}
					>
						{formatCycleAxisLabel(win)}
					</text>
				);
			})}
		</svg>
	);
}
