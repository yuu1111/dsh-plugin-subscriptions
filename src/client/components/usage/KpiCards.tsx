import type { DashboardSummary } from "../../lib/dashboard/usage-dashboard-helpers.js";
import {
	formatCompactTokens,
	formatTokens,
	type Translate,
} from "../../lib/usage/usage-format.js";

interface KpiCardsProps {
	summary: DashboardSummary;
	t: Translate;
}

/**
 * 使用量の要約カード群
 */
export function KpiCards({ summary, t }: KpiCardsProps) {
	const ioTotal = summary.inputTokens + summary.outputTokens;
	const inputPct = ioTotal > 0 ? (summary.inputTokens / ioTotal) * 100 : 50;
	const cacheBase =
		summary.inputTokens + summary.cacheReadTokens + summary.cacheWriteTokens;
	const cacheHitPct =
		cacheBase > 0 ? Math.round((summary.cacheReadTokens / cacheBase) * 100) : 0;
	return (
		<section
			className="dsh-usage-kpi-grid"
			aria-label={t("usageDashboardTitle")}
		>
			<article className="dsh-usage-kpi-card">
				<span className="dsh-usage-kpi-label">{t("usageKpiTotal")}</span>
				<span
					className="dsh-usage-kpi-value"
					title={formatTokens(summary.totalTokens)}
				>
					{formatCompactTokens(summary.totalTokens)}
				</span>
				<div className="dsh-usage-kpi-sub">
					<span>
						{t("usageKpiExact", {
							count: formatTokens(summary.totalTokens),
						})}
					</span>
				</div>
			</article>

			<article className="dsh-usage-kpi-card">
				<span className="dsh-usage-kpi-label">{t("usageKpiInputOutput")}</span>
				<span className="dsh-usage-kpi-value" style={{ fontSize: 19 }}>
					{formatCompactTokens(summary.inputTokens)} /{" "}
					{formatCompactTokens(summary.outputTokens)}
				</span>
				<div className="dsh-usage-split-bar" aria-hidden="true">
					<div
						style={{
							width: `${inputPct}%`,
							background: "var(--dsh-tok-input)",
						}}
					/>
					<div
						style={{
							width: `${100 - inputPct}%`,
							background: "var(--dsh-tok-output)",
						}}
					/>
				</div>
				<div className="dsh-usage-kpi-sub">
					<span>
						{t("usageKpiInputShort")} {formatCompactTokens(summary.inputTokens)}
					</span>
					<span>
						{t("usageKpiOutputShort")}{" "}
						{formatCompactTokens(summary.outputTokens)}
					</span>
					{summary.reasoningTokens > 0 && (
						<span>
							{t("usageKpiReasoning", {
								count: formatCompactTokens(summary.reasoningTokens),
							})}
						</span>
					)}
				</div>
			</article>

			<article className="dsh-usage-kpi-card">
				<span className="dsh-usage-kpi-label">{t("usageKpiCache")}</span>
				<span className="dsh-usage-kpi-value" style={{ fontSize: 19 }}>
					{formatCompactTokens(summary.cacheReadTokens)} /{" "}
					{formatCompactTokens(summary.cacheWriteTokens)}
				</span>
				<div className="dsh-usage-split-bar" aria-hidden="true">
					<div
						style={{
							width: `${cacheHitPct}%`,
							background: "var(--dsh-tok-cache-read)",
						}}
					/>
					<div
						style={{
							width: `${Math.max(0, 100 - cacheHitPct)}%`,
							background: "var(--dsh-tok-cache-write)",
							opacity: summary.cacheWriteTokens > 0 ? 0.85 : 0.15,
						}}
					/>
				</div>
				<div className="dsh-usage-kpi-sub">
					{cacheBase > 0 ? (
						<span>{t("usageKpiCacheHit", { percent: cacheHitPct })}</span>
					) : (
						<span>
							{t("usageKpiCacheReadShort")} 0 · {t("usageKpiCacheWriteShort")} 0
						</span>
					)}
				</div>
			</article>

			<article className="dsh-usage-kpi-card">
				<span className="dsh-usage-kpi-label">{t("usageKpiActivity")}</span>
				<span className="dsh-usage-kpi-value">
					{t("usageKpiModelsCount", { count: summary.activeModels })}
				</span>
				<div className="dsh-usage-kpi-sub">
					<span>{t("usageKpiDaysCount", { days: summary.activeDays })}</span>
					<span>·</span>
					<span>
						{t("usageKpiAccountsCount", {
							accounts: summary.activeAccounts,
						})}
					</span>
				</div>
			</article>
		</section>
	);
}
