import { useState } from "react";
import type {
	DashboardModelSummary,
	DashboardProviderBreakdown,
} from "../../../usage/dashboard/dashboard-types.js";
import {
	formatCompactTokens,
	formatPercent,
	formatTokens,
	providerAccentColor,
	providerDisplayName,
	type Translate,
} from "../../lib/usage/usage-format.js";
import type { DistributionMode } from "../../state/usage-dashboard-state.js";
import { TokenProgressBar } from "./TokenProgressBar.js";

/**
 * モデル別またはプロバイダー別のトークン分布を一覧表示する
 *
 * @returns 分布グラフの要素
 */
export function DistributionChart({
	models,
	providerBreakdown,
	mode,
	onMode,
	t,
}: {
	models: readonly DashboardModelSummary[];
	providerBreakdown: readonly DashboardProviderBreakdown[];
	mode: DistributionMode;
	onMode: (mode: DistributionMode) => void;
	t: Translate;
}) {
	const [expanded, setExpanded] = useState(false);
	const MAX_VISIBLE = 7;

	const rows = mode === "model" ? models : providerBreakdown;
	const visibleRows =
		mode === "model" && !expanded ? models.slice(0, MAX_VISIBLE) : rows;
	const maxTokens = rows[0]?.totalTokens ?? 0;

	return (
		<section
			className="dsh-usage-card"
			aria-label={t("usageDistributionTitle")}
		>
			<div className="dsh-usage-card-header">
				<h2 className="dsh-usage-card-title">{t("usageDistributionTitle")}</h2>
				<fieldset
					className="dsh-usage-segmented dsh-usage-segmented-compact"
					style={{ margin: 0, minInlineSize: 0 }}
					aria-label={t("usageDistributionTitle")}
				>
					<button
						type="button"
						className="dsh-usage-pill"
						aria-pressed={mode === "model"}
						onClick={() => onMode("model")}
					>
						{t("usageByModel")}
					</button>
					<button
						type="button"
						className="dsh-usage-pill"
						aria-pressed={mode === "provider"}
						onClick={() => onMode("provider")}
					>
						{t("usageByProvider")}
					</button>
				</fieldset>
			</div>

			{rows.length === 0 ? (
				<p
					className="dsh-usage-card-subtitle"
					style={{ margin: "24px 0", textAlign: "center" }}
				>
					{t("usageDistributionEmpty")}
				</p>
			) : (
				<div className="dsh-usage-dist-list">
					{mode === "model"
						? (visibleRows as readonly DashboardModelSummary[]).map((entry) => (
								<div
									key={`${entry.provider}:${entry.model}`}
									className="dsh-usage-dist-row"
								>
									<div className="dsh-usage-dist-head">
										<span
											className="dsh-usage-dist-label"
											title={`${providerDisplayName(entry.provider)} · ${entry.model}`}
										>
											<span
												className="dsh-usage-dot"
												style={{
													background: providerAccentColor(entry.provider),
												}}
											/>
											<span>{entry.model}</span>
										</span>
										<span
											className="dsh-usage-dist-val"
											title={formatTokens(entry.totalTokens)}
										>
											<strong>{formatCompactTokens(entry.totalTokens)}</strong>{" "}
											· {formatPercent(entry.share)}
										</span>
									</div>
									<TokenProgressBar totals={entry} maxTokens={maxTokens} />
									<div className="dsh-usage-dist-sub">
										{providerDisplayName(entry.provider)} ·{" "}
										{t("usageKpiInputShort")}{" "}
										{formatCompactTokens(entry.inputTokens)}
										{" · "}
										{t("usageKpiOutputShort")}{" "}
										{formatCompactTokens(entry.outputTokens)}
										{" · "}
										{t("usageKpiCacheReadShort")}{" "}
										{formatCompactTokens(entry.cacheReadTokens)}
										{entry.cacheWriteTokens > 0 &&
											` · ${t("usageKpiCacheWriteShort")} ${formatCompactTokens(entry.cacheWriteTokens)}`}
										{entry.reasoningTokens > 0 &&
											` · ${t("usageKpiReasoning", { count: formatCompactTokens(entry.reasoningTokens) })}`}
									</div>
								</div>
							))
						: (visibleRows as readonly DashboardProviderBreakdown[]).map(
								(entry) => (
									<div key={entry.provider} className="dsh-usage-dist-row">
										<div className="dsh-usage-dist-head">
											<span className="dsh-usage-dist-label">
												<span
													className="dsh-usage-dot"
													style={{
														background: providerAccentColor(entry.provider),
													}}
												/>
												<span>{providerDisplayName(entry.provider)}</span>
											</span>
											<span
												className="dsh-usage-dist-val"
												title={formatTokens(entry.totalTokens)}
											>
												<strong>
													{formatCompactTokens(entry.totalTokens)}
												</strong>{" "}
												· {formatPercent(entry.share)}
											</span>
										</div>
										<TokenProgressBar totals={entry} maxTokens={maxTokens} />
										<div className="dsh-usage-dist-sub">
											{t("usageKpiModelsCount", { count: entry.activeModels })}
											{" · "}
											{t("usageKpiAccountsCount", {
												accounts: entry.activeAccounts,
											})}
											{" · "}
											{t("usageKpiInputShort")}{" "}
											{formatCompactTokens(entry.inputTokens)}
											{" · "}
											{t("usageKpiOutputShort")}{" "}
											{formatCompactTokens(entry.outputTokens)}
											{" · "}
											{t("usageKpiCacheReadShort")}{" "}
											{formatCompactTokens(entry.cacheReadTokens)}
										</div>
									</div>
								),
							)}
					{mode === "model" && models.length > MAX_VISIBLE && (
						<button
							type="button"
							className="dsh-usage-btn dsh-usage-btn-quiet"
							style={{
								alignSelf: "flex-start",
								padding: "0 6px",
								minHeight: 26,
							}}
							onClick={() => setExpanded((prev) => !prev)}
						>
							{expanded
								? t("usageDistributionShowLess")
								: t("usageDistributionShowMore", {
										count: models.length - MAX_VISIBLE,
									})}
						</button>
					)}
				</div>
			)}
		</section>
	);
}
