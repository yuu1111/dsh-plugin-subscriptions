import type { DashboardActiveWindow } from "../../../usage/dashboard/dashboard-types.js";
import {
	barFillOpacity,
	interactionState,
	PAD_LEFT,
	PAD_TOP,
	PLOT_H,
} from "../../lib/dashboard/active-window-chart-layout.js";
import {
	finitePercent,
	toneStrokeColor,
} from "../../lib/dashboard/active-window-cycle.js";
import {
	providerAccentColor,
	quotaProgressTone,
} from "../../lib/usage/usage-format.js";

interface CycleLayerProps {
	win: DashboardActiveWindow;
	index: number;
	id: string;
	step: number;
	hoveredIdx: number | undefined;
	selectedId: string | undefined;
}

interface CycleBarProps extends CycleLayerProps {
	barWidth: number;
	maxTokens: number;
}

/**
 * 1 周期分の棒、進行中マーカー、プロバイダー色の点を描く
 *
 * @param props - 周期と描画に必要な寸法・状態
 * @returns SVG のグループ
 */ export function CycleBar(props: CycleBarProps) {
	const { win, index, id, step, barWidth, maxTokens, hoveredIdx, selectedId } =
		props;
	const slotX = PAD_LEFT + index * step;
	const cx = slotX + step / 2;
	const barX = slotX + (step - barWidth) / 2;
	const barH =
		win.totalTokens > 0 && maxTokens > 0
			? Math.max(3, (win.totalTokens / maxTokens) * PLOT_H)
			: 0;
	const barY = PAD_TOP + PLOT_H - barH;
	const { isSelected, emphasized, dimmed } = interactionState(
		index,
		id,
		hoveredIdx,
		selectedId,
	);
	const providerColor = providerAccentColor(win.provider);

	return (
		<g>
			{emphasized && (
				<rect
					x={slotX + 1}
					y={PAD_TOP}
					width={Math.max(2, step - 2)}
					height={PLOT_H}
					rx={4}
					fill={
						isSelected
							? "var(--dsw-alias-interactive-bg-active, rgba(128,128,128,0.14))"
							: "var(--dsw-alias-interactive-bg-hover, rgba(128,128,128,0.08))"
					}
				/>
			)}
			{/* Token usage bar */}
			{barH > 0 && (
				<rect
					x={barX}
					y={barY}
					width={barWidth}
					height={barH}
					rx={3.5}
					fill={providerColor}
					fillOpacity={barFillOpacity(emphasized, dimmed, win.isCurrent)}
					stroke={
						win.isCurrent || isSelected
							? "var(--dsw-alias-label-primary)"
							: "none"
					}
					strokeOpacity={win.isCurrent ? 0.6 : 0.85}
					strokeWidth={win.isCurrent || isSelected ? 1.25 : 0}
				/>
			)}

			{/* Active cycle top dot marker */}
			{win.isCurrent && (
				<circle
					cx={cx}
					cy={Math.max(PAD_TOP + 4, barY - 7)}
					r={3}
					fill="var(--dsw-alias-state-success-primary, #10b981)"
				/>
			)}

			{/* Provider color dot beneath baseline */}
			<circle
				cx={cx}
				cy={PAD_TOP + PLOT_H + 10}
				r={2.8}
				fill={providerColor}
				opacity={dimmed ? 0.4 : 0.95}
			/>
		</g>
	);
}

/**
 * 割合の最大値を示す破線と端の目印を描く
 *
 * @param props - 位置と色
 * @returns SVG の断片
 */
function PeakMarker(props: {
	cx: number;
	cy: number;
	peakY: number;
	color: string;
}) {
	const { cx, cy, peakY, color } = props;
	return (
		<>
			<line
				x1={cx}
				x2={cx}
				y1={cy - 4}
				y2={peakY}
				stroke={color}
				strokeWidth="1.25"
				strokeDasharray="2 1.5"
				opacity="0.8"
			/>
			<line
				x1={cx - 3.5}
				x2={cx + 3.5}
				y1={peakY}
				y2={peakY}
				stroke={color}
				strokeWidth="1.5"
				strokeLinecap="round"
			/>
		</>
	);
}

/**
 * 1 周期分のクォータ割合の点を描く(割合がなければ中空の点にする)
 *
 * @param props - 周期と描画に必要な寸法・状態
 * @returns SVG の要素
 */ export function QuotaMarker(props: CycleLayerProps) {
	const { win, index, id, step, hoveredIdx, selectedId } = props;
	const cx = PAD_LEFT + index * step + step / 2;
	const { emphasized } = interactionState(index, id, hoveredIdx, selectedId);
	const pct = finitePercent(win.quotaUsedPercent);

	if (pct === undefined) {
		return (
			<circle
				data-quota-na="true"
				cx={cx}
				cy={PAD_TOP + PLOT_H - 4}
				r={emphasized ? 4.2 : 3.2}
				fill="var(--dsw-alias-card-fill, var(--dsw-alias-bg-layer-1))"
				stroke="var(--dsw-alias-label-tertiary)"
				strokeWidth="1.5"
				style={{ pointerEvents: "none" }}
			/>
		);
	}

	const cy = PAD_TOP + PLOT_H - (pct / 100) * PLOT_H;
	const tone = quotaProgressTone(pct);
	const dotColor = toneStrokeColor(tone);
	const peakPct = finitePercent(win.quotaPeakPercent);
	const peakY =
		peakPct !== undefined && peakPct > pct
			? PAD_TOP + PLOT_H - (peakPct / 100) * PLOT_H
			: undefined;

	return (
		<g style={{ pointerEvents: "none" }}>
			{peakY !== undefined && (
				<PeakMarker cx={cx} cy={cy} peakY={peakY} color={dotColor} />
			)}
			<circle
				cx={cx}
				cy={cy}
				r={emphasized ? 6.5 : 5.2}
				fill="var(--dsw-alias-card-fill, var(--dsw-alias-bg-layer-1))"
			/>
			<circle
				data-quota-point="true"
				data-tone={tone}
				cx={cx}
				cy={cy}
				r={emphasized ? 4.8 : 3.6}
				fill={dotColor}
			/>
		</g>
	);
}
