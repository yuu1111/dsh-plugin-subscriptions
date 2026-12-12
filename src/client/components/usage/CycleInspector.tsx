import type { DashboardActiveWindow } from "../../../usage/dashboard/dashboard-types.js";
import {
	cycleAccountText,
	cycleKindLabel,
	cycleTimeRange,
	finitePercent,
	quotaTone,
	statusBadge,
} from "../../lib/dashboard/active-window-cycle.js";
import {
	formatCompactTokens,
	formatPercent,
	formatTokens,
	MARKER_KEYS,
	providerAccentColor,
	providerDisplayName,
	type Translate,
} from "../../lib/usage/usage-format.js";

/**
 * インスペクターのプロバイダー、アカウント、状態、期間、選択解除ボタンを描く
 *
 * @param props - 周期、現在時刻、翻訳関数、選択解除の処理
 * @returns 見出し行の要素
 */
function InspectorTop(props: {
	cycle: DashboardActiveWindow;
	now: number;
	t: Translate;
	onClear: () => void;
}) {
	const { cycle, now, t, onClear } = props;
	const label = cycleKindLabel(cycle, t);
	const accountText = cycleAccountText(cycle, t);
	const badge = statusBadge(cycle, now, t);

	return (
		<div className="dsh-usage-window-top">
			<span className="dsh-usage-window-id">
				<span
					className="dsh-usage-dot"
					style={{
						background: providerAccentColor(cycle.provider),
					}}
				/>
				<span className="dsh-usage-window-provider">
					{providerDisplayName(cycle.provider)}
				</span>
				<span className="dsh-usage-window-sep" aria-hidden="true">
					·
				</span>
				<span className="dsh-usage-window-account" title={accountText}>
					{accountText}
				</span>
			</span>
			<div className="dsh-usage-window-meta">
				<span className="dsh-usage-badge" title={label}>
					{label}
				</span>
				<span className={badge.className}>{badge.text}</span>
				<span className="dsh-usage-dist-sub">{cycleTimeRange(cycle, t)}</span>
				<button
					type="button"
					className="dsh-usage-btn dsh-usage-btn-quiet"
					style={{ minHeight: 24, padding: "0 8px" }}
					onClick={onClear}
				>
					{t("usageCyclesClearSelection")}
				</button>
			</div>
		</div>
	);
}

/**
 * クォータの進捗バーを描く(割合がなければ非表示の枠だけを出す)
 *
 * @param props - 使用率、ピーク率、色調、翻訳関数
 * @returns 進捗バーの要素
 */
function QuotaTrack(props: {
	usedPct: number | undefined;
	peakPct: number | undefined;
	tone: string;
	t: Translate;
}) {
	const { usedPct, peakPct, tone, t } = props;
	const showPeak =
		usedPct !== undefined && peakPct !== undefined && peakPct > usedPct;
	const accessibility =
		usedPct === undefined
			? { "aria-hidden": true as const }
			: {
					role: "progressbar",
					"aria-valuenow": usedPct,
					"aria-valuemin": 0,
					"aria-valuemax": 100,
					"aria-label": t("usageCycleQuotaUsed", { percent: usedPct }),
				};

	return (
		<div
			className="dsh-usage-quota-track"
			data-na={usedPct === undefined ? "true" : "false"}
			{...accessibility}
		>
			{usedPct !== undefined && (
				<div
					className="dsh-usage-quota-fill"
					data-tone={tone}
					style={{ width: `${usedPct}%` }}
				/>
			)}
			{showPeak && (
				<div
					className="dsh-usage-quota-peak-mark"
					style={{ left: `calc(${peakPct}% - 1px)` }}
					title={t("usageCycleQuotaPeak", { percent: peakPct })}
				/>
			)}
		</div>
	);
}

/**
 * インスペクターのトークン内訳を 1 行の文言で描く
 *
 * @param props - 周期と翻訳関数
 * @returns 内訳の要素
 */
function InspectorBreakdown(props: {
	cycle: DashboardActiveWindow;
	t: Translate;
}) {
	const { cycle, t } = props;
	return (
		<div className="dsh-usage-dist-sub">
			{t("usageKpiInputShort")} {formatCompactTokens(cycle.inputTokens)}
			{" · "}
			{t("usageKpiOutputShort")} {formatCompactTokens(cycle.outputTokens)}
			{" · "}
			{t("usageKpiCacheReadShort")} {formatCompactTokens(cycle.cacheReadTokens)}
			{cycle.cacheWriteTokens > 0 &&
				` · ${t("usageKpiCacheWriteShort")} ${formatCompactTokens(cycle.cacheWriteTokens)}`}
			{cycle.reasoningTokens > 0 &&
				` · ${t("usageKpiReasoning", { count: formatCompactTokens(cycle.reasoningTokens) })}`}
		</div>
	);
}

/**
 * インスペクター左列のトークン量、クォータ率、進捗バー、内訳を描く
 *
 * @param props - 周期と翻訳関数
 * @returns 左列の要素
 */
function InspectorMetrics(props: {
	cycle: DashboardActiveWindow;
	t: Translate;
}) {
	const { cycle, t } = props;
	const usedPct = finitePercent(cycle.quotaUsedPercent);
	const peakPct = finitePercent(cycle.quotaPeakPercent);
	const tone = quotaTone(usedPct);
	const showPeak =
		usedPct !== undefined && peakPct !== undefined && peakPct > usedPct;

	return (
		<div className="dsh-usage-cycle-inspector-col">
			<div className="dsh-usage-cycle-metrics">
				<div>
					<div className="dsh-usage-cycle-metric-label">
						{t("usageCycleTokensLabel")}
					</div>
					<span
						className="dsh-usage-window-total"
						title={t("usageTokens", {
							count: formatTokens(cycle.totalTokens),
						})}
					>
						{formatCompactTokens(cycle.totalTokens)}
					</span>
				</div>
				<div className="dsh-usage-cycle-quota-col">
					<div className="dsh-usage-cycle-metric-label">
						{t("usageCycleQuotaLabel")}
					</div>
					<span className="dsh-usage-cycle-quota-val" data-tone={tone}>
						{usedPct === undefined
							? t("usageCycleQuotaNa")
							: t("usageCycleQuotaUsed", { percent: usedPct })}
					</span>
					{showPeak && (
						<span className="dsh-usage-dist-sub">
							{t("usageCycleQuotaPeak", { percent: peakPct })}
						</span>
					)}
				</div>
			</div>

			<QuotaTrack usedPct={usedPct} peakPct={peakPct} tone={tone} t={t} />
			<InspectorBreakdown cycle={cycle} t={t} />
		</div>
	);
}

/**
 * インスペクター右列のモデル内訳とマーカー一覧を描く
 *
 * @param props - 周期と翻訳関数
 * @returns 右列の要素
 */
function InspectorDetails(props: {
	cycle: DashboardActiveWindow;
	t: Translate;
}) {
	const { cycle, t } = props;
	return (
		<div className="dsh-usage-cycle-inspector-col">
			{cycle.models.length > 0 && (
				<div className="dsh-usage-window-models">
					{cycle.models.slice(0, 5).map((entry) => (
						<span
							key={entry.model}
							className="dsh-usage-model-chip"
							title={formatTokens(entry.totalTokens)}
						>
							<span>{entry.model}</span>
							<strong>{formatCompactTokens(entry.totalTokens)}</strong>
							{entry.share > 0 && <span>({formatPercent(entry.share)})</span>}
						</span>
					))}
					{cycle.models.length > 5 && (
						<span className="dsh-usage-model-chip">
							+{cycle.models.length - 5}
						</span>
					)}
				</div>
			)}
			{cycle.markers.length > 0 && (
				<ul className="dsh-usage-markers">
					{cycle.markers.map((marker) => (
						<li key={marker}>{t(MARKER_KEYS[marker])}</li>
					))}
				</ul>
			)}
		</div>
	);
}

/**
 * 選択した周期の詳細を出すインスペクターを描く
 *
 * @param props - 周期、現在時刻、翻訳関数、選択解除の処理
 * @returns インスペクターの要素
 */
export function CycleInspector(props: {
	cycle: DashboardActiveWindow;
	now: number;
	t: Translate;
	onClear: () => void;
}) {
	const { cycle, now, t, onClear } = props;
	return (
		<aside className="dsh-usage-cycle-inspector" aria-live="polite">
			<InspectorTop cycle={cycle} now={now} t={t} onClear={onClear} />
			<div className="dsh-usage-cycle-inspector-grid">
				<InspectorMetrics cycle={cycle} t={t} />
				<InspectorDetails cycle={cycle} t={t} />
			</div>
		</aside>
	);
}
