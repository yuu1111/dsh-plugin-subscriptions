import type { DashboardActiveWindow } from "../../../usage/dashboard/dashboard-types.js";
import {
	cycleAccountText,
	cycleKindLabel,
	cycleTimeRange,
	finitePercent,
	quotaColor,
	statusBadge,
} from "../../lib/dashboard/active-window-cycle.js";
import {
	formatCompactTokens,
	formatPercent,
	providerAccentColor,
	providerDisplayName,
	type Translate,
} from "../../lib/usage/usage-format.js";

/**
 * ツールチップに出すクォータ使用率の文言を作る
 *
 * @param pct - 使用率(未定義なら n/a)
 * @param peakPct - ピーク率
 * @param t - 翻訳関数
 * @returns 表示文言
 */
function quotaSummaryText(
	pct: number | undefined,
	peakPct: number | undefined,
	t: Translate,
): string {
	if (pct === undefined) {
		return t("usageCycleQuotaNa");
	}
	const used = t("usageCycleQuotaUsed", { percent: pct });
	if (peakPct === undefined || peakPct <= pct) {
		return used;
	}
	return `${used} (${t("usageCycleQuotaPeak", { percent: peakPct })})`;
}

/**
 * ホバー中の周期の詳細を出すツールチップを描く
 *
 * @param props - 周期、位置、総数、現在時刻、翻訳関数
 * @returns ツールチップの要素
 */
export function CycleTooltip(props: {
	cycle: DashboardActiveWindow;
	index: number;
	total: number;
	now: number;
	t: Translate;
}) {
	const { cycle, index, total, now, t } = props;
	const badge = statusBadge(cycle, now, t);
	const pct = finitePercent(cycle.quotaUsedPercent);
	const peakPct = finitePercent(cycle.quotaPeakPercent);

	return (
		<div
			className="dsh-usage-tooltip"
			style={
				index > total * 0.54
					? { left: 66, maxWidth: 270 }
					: { right: 56, maxWidth: 270 }
			}
		>
			<div
				style={{
					display: "flex",
					alignItems: "center",
					gap: 6,
					fontWeight: 600,
					marginBottom: 2,
				}}
			>
				<span
					className="dsh-usage-dot"
					style={{
						background: providerAccentColor(cycle.provider),
					}}
				/>
				<span>{providerDisplayName(cycle.provider)}</span>
				<span style={{ opacity: 0.6, fontWeight: 400 }}>·</span>
				<span
					style={{
						overflow: "hidden",
						textOverflow: "ellipsis",
						whiteSpace: "nowrap",
						fontWeight: 500,
					}}
				>
					{cycleAccountText(cycle, t)}
				</span>
			</div>
			<div style={{ opacity: 0.8, marginBottom: 4 }}>
				{cycleKindLabel(cycle, t)} · {badge.text}
			</div>
			<div style={{ opacity: 0.72, marginBottom: 6 }}>
				{cycleTimeRange(cycle, t)}
			</div>
			<div className="dsh-usage-tooltip-row" style={{ fontWeight: 600 }}>
				<span>{t("usageCycleTokensLabel")}</span>
				<span>{formatCompactTokens(cycle.totalTokens)}</span>
			</div>
			<div
				className="dsh-usage-tooltip-row"
				style={{ fontWeight: 600, marginBottom: 4 }}
			>
				<span>{t("usageCycleQuotaLabel")}</span>
				<span style={{ color: quotaColor(pct) }}>
					{quotaSummaryText(pct, peakPct, t)}
				</span>
			</div>
			<div
				style={{
					opacity: 0.78,
					marginBottom: cycle.models.length > 0 ? 4 : 0,
				}}
			>
				{t("usageKpiInputShort")} {formatCompactTokens(cycle.inputTokens)}
				{" · "}
				{t("usageKpiOutputShort")} {formatCompactTokens(cycle.outputTokens)}
				{" · "}
				{t("usageKpiCacheReadShort")}{" "}
				{formatCompactTokens(cycle.cacheReadTokens)}
			</div>
			{cycle.models.slice(0, 2).map((m) => (
				<div
					key={m.model}
					className="dsh-usage-tooltip-row"
					style={{ opacity: 0.85 }}
				>
					<span
						style={{
							overflow: "hidden",
							textOverflow: "ellipsis",
							whiteSpace: "nowrap",
						}}
					>
						{m.model}
					</span>
					<span>
						{formatCompactTokens(m.totalTokens)} ({formatPercent(m.share)})
					</span>
				</div>
			))}
		</div>
	);
}
