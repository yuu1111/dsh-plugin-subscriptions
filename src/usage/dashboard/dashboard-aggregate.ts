import { type TrackedProvider, USAGE_TRACKED_PROVIDERS } from "../constants.js";
import type { DaySums, ModelSums } from "../usage-schema.js";
import type { ViewWindow } from "../windows/view-types.js";
import { accumulateDay } from "./dashboard-daily.js";
import type {
	DateBounds,
	ProcessedAccount,
	ProcessedProvider,
	ScopeAggregate,
} from "./dashboard-providers.js";
import {
	addTotals,
	countedTokens,
	countsToTotals,
	emptyTotals,
	enumerateUtcDates,
} from "./dashboard-totals.js";
import type {
	DashboardActiveWindowModel,
	DashboardModelSummary,
	DashboardProviderBreakdown,
	TokenTotals,
} from "./dashboard-types.js";

/**
 * 期間内の日別集計のトークン数を合計する
 *
 * @param days - 日別集計
 * @param bounds - 期間の日付範囲
 * @returns 期間内の合計トークン数
 */
function sumDaysInRange(days: DaySums, bounds: DateBounds): number {
	let total = 0;
	for (const [date, models] of Object.entries(days)) {
		if (
			bounds.fixedStartDate !== undefined &&
			(date < bounds.fixedStartDate || date > bounds.todayUtc)
		) {
			continue;
		}
		for (const counts of Object.values(models)) {
			total += countedTokens(counts);
		}
	}
	return total;
}

/**
 * プロバイダーごとの期間内トークン合計を求める
 *
 * @param providers - 加工済みのプロバイダー
 * @param bounds - 期間の日付範囲
 * @returns プロバイダーごとの合計
 */
export function computeProviderRangeTotals(
	providers: readonly ProcessedProvider[],
	bounds: DateBounds,
): Map<TrackedProvider, number> {
	const totals = new Map<TrackedProvider, number>();
	for (const p of providers) {
		let total = 0;
		for (const acct of p.accounts) {
			total += sumDaysInRange(acct.days, bounds);
		}
		// The provider pill counts the whole provider, and earlier history belongs to no account.
		total += sumDaysInRange(p.preTrackingDays, bounds);
		totals.set(p.provider, total);
	}
	return totals;
}

/**
 * 集計の入れ物を空の状態で作る
 *
 * @returns 空の集計状態
 */
function createScopeAggregate(): ScopeAggregate {
	return {
		rangeAccumulators: new Map(),
		heatmapAccumulators: new Map(),
		summaryTotals: emptyTotals(),
		activeModelsSet: new Set(),
		activeDaysSet: new Set(),
		activeAccountsSet: new Set(),
		modelTotalsMap: new Map(),
		providerBreakdownMap: new Map(),
		earliestFilteredDate: undefined,
		latestFilteredDate: undefined,
	};
}

/**
 * 期間内に現れた最小・最大の日付を更新する
 *
 * @param agg - 集計状態
 * @param date - 期間内の日付
 */
function widenFilteredDates(agg: ScopeAggregate, date: string): void {
	if (
		agg.earliestFilteredDate === undefined ||
		date < agg.earliestFilteredDate
	) {
		agg.earliestFilteredDate = date;
	}
	if (agg.latestFilteredDate === undefined || date > agg.latestFilteredDate) {
		agg.latestFilteredDate = date;
	}
}

/**
 * 期間内のモデル別・プロバイダー別の集計へトークン数を加える
 *
 * @param agg - 集計状態
 * @param provider - プロバイダー
 * @param model - モデル
 * @param account - アカウント、アカウントを特定できない履歴なら undefined
 * @param totals - 加えるトークン数
 */
function addModelAndProviderTotals(
	agg: ScopeAggregate,
	provider: TrackedProvider,
	model: string,
	account: string | undefined,
	totals: TokenTotals,
): void {
	const modelKey = `${provider}\u0000${model}`;
	let modelBucket = agg.modelTotalsMap.get(modelKey);
	if (modelBucket === undefined) {
		modelBucket = { provider, model, totals: emptyTotals() };
		agg.modelTotalsMap.set(modelKey, modelBucket);
	}
	addTotals(modelBucket.totals, totals);

	let providerBucket = agg.providerBreakdownMap.get(provider);
	if (providerBucket === undefined) {
		providerBucket = {
			totals: emptyTotals(),
			models: new Set(),
			accounts: new Set(),
		};
		agg.providerBreakdownMap.set(provider, providerBucket);
	}
	addTotals(providerBucket.totals, totals);
	if (totals.totalTokens > 0) {
		providerBucket.models.add(model);
		if (account !== undefined) {
			providerBucket.accounts.add(account);
		}
	}
}

/**
 * 期間内の 1 モデル分を日次・KPI・モデル別・プロバイダー別へ加える
 *
 * @param agg - 集計状態
 * @param provider - プロバイダー
 * @param account - アカウント、アカウントを特定できない履歴なら undefined
 * @param date - UTC の日付
 * @param model - モデル
 * @param totals - 加えるトークン数
 */
function accumulateInRange(
	agg: ScopeAggregate,
	provider: TrackedProvider,
	account: string | undefined,
	date: string,
	model: string,
	totals: TokenTotals,
): void {
	widenFilteredDates(agg, date);
	accumulateDay(agg.rangeAccumulators, date, provider, model, totals);
	addTotals(agg.summaryTotals, totals);
	if (totals.totalTokens > 0) {
		agg.activeModelsSet.add(`${provider}\u0000${model}`);
		agg.activeDaysSet.add(date);
		// Earlier history has no account, so it never adds one.
		if (account !== undefined) {
			agg.activeAccountsSet.add(`${provider}\u0000${account}`);
		}
	}
	addModelAndProviderTotals(agg, provider, model, account, totals);
}

/**
 * 1 日分のモデル別集計をヒートマップと期間内の集計へ振り分ける
 *
 * @param agg - 集計状態
 * @param bounds - 期間の日付範囲
 * @param provider - プロバイダー
 * @param account - アカウント、アカウントを特定できない履歴なら undefined
 * @param date - UTC の日付
 * @param models - その日のモデル別集計
 */
function accumulateModels(
	agg: ScopeAggregate,
	bounds: DateBounds,
	provider: TrackedProvider,
	account: string | undefined,
	date: string,
	models: ModelSums,
): void {
	const inHeatmap = date >= bounds.heatmapStartDate && date <= bounds.todayUtc;
	const inRange =
		bounds.fixedStartDate === undefined ||
		(date >= bounds.fixedStartDate && date <= bounds.todayUtc);
	for (const [model, counts] of Object.entries(models)) {
		const totals = countsToTotals(counts);
		if (totals.totalTokens <= 0 && totals.reasoningTokens <= 0) {
			continue;
		}
		if (inHeatmap) {
			accumulateDay(agg.heatmapAccumulators, date, provider, model, totals);
		}
		if (inRange) {
			accumulateInRange(agg, provider, account, date, model, totals);
		}
	}
}

/**
 * 絞り込み対象の全プロバイダー・アカウントを集計する
 *
 * @param matched - 絞り込み対象のプロバイダー
 * @param filterAccount - 絞り込むアカウントキー、全件なら "all"
 * @param bounds - 期間の日付範囲
 * @returns 集計状態
 */
export function aggregateScope(
	matched: readonly ProcessedProvider[],
	filterAccount: string,
	bounds: DateBounds,
): ScopeAggregate {
	const agg = createScopeAggregate();
	for (const p of matched) {
		for (const acct of accountsInScope(p, filterAccount)) {
			for (const [date, models] of Object.entries(acct.days)) {
				accumulateModels(agg, bounds, p.provider, acct.key, date, models);
			}
		}
		// The before-tracking days belong to no account: only the "all accounts" view can show them.
		if (filterAccount === "all") {
			for (const [date, models] of Object.entries(p.preTrackingDays)) {
				accumulateModels(agg, bounds, p.provider, undefined, date, models);
			}
		}
	}
	return agg;
}

/**
 * アカウント絞り込みに該当するアカウントを返す
 *
 * @param provider - 加工済みのプロバイダー
 * @param filterAccount - 絞り込むアカウントキー、全件なら "all"
 * @returns 該当するアカウント
 */
export function accountsInScope(
	provider: ProcessedProvider,
	filterAccount: string,
): ProcessedAccount[] {
	return filterAccount === "all"
		? provider.accounts
		: provider.accounts.filter((acct) => acct.key === filterAccount);
}

/**
 * 日次グラフの日付列を決める
 *
 * @param bounds - 期間の日付範囲
 * @param agg - 集計状態
 * @returns UTC 日付の昇順の列
 */
export function resolveDailyDates(
	bounds: DateBounds,
	agg: ScopeAggregate,
): string[] {
	if (bounds.fixedStartDate !== undefined) {
		return enumerateUtcDates(bounds.fixedStartDate, bounds.todayUtc);
	}
	if (agg.earliestFilteredDate === undefined) {
		return [];
	}
	const latest = agg.latestFilteredDate;
	return enumerateUtcDates(
		agg.earliestFilteredDate,
		latest !== undefined && latest > bounds.todayUtc ? latest : bounds.todayUtc,
	);
}

/**
 * モデル別の集計を割合つきで降順に並べる
 *
 * @param modelTotalsMap - モデルごとの合計
 * @param denom - 割合の分母
 * @returns モデル別の集計
 */
export function summarizeModels(
	modelTotalsMap: ScopeAggregate["modelTotalsMap"],
	denom: number,
): DashboardModelSummary[] {
	return [...modelTotalsMap.values()]
		.map((item) => ({
			provider: item.provider,
			model: item.model,
			...item.totals,
			share: denom > 0 ? item.totals.totalTokens / denom : 0,
		}))
		.sort(
			(a, b) =>
				b.totalTokens - a.totalTokens ||
				a.provider.localeCompare(b.provider) ||
				a.model.localeCompare(b.model),
		);
}

/**
 * プロバイダー別の集計を割合つきで降順に並べる
 *
 * @param providerBreakdownMap - プロバイダーごとの合計
 * @param denom - 割合の分母
 * @returns プロバイダー別の集計
 */
export function summarizeProviders(
	providerBreakdownMap: ScopeAggregate["providerBreakdownMap"],
	denom: number,
): DashboardProviderBreakdown[] {
	return [...providerBreakdownMap.entries()]
		.map(([provider, item]) => ({
			provider,
			...item.totals,
			share: denom > 0 ? item.totals.totalTokens / denom : 0,
			activeModels: item.models.size,
			activeAccounts: item.accounts.size,
		}))
		.sort(
			(a, b) =>
				b.totalTokens - a.totalTokens ||
				USAGE_TRACKED_PROVIDERS.indexOf(a.provider) -
					USAGE_TRACKED_PROVIDERS.indexOf(b.provider),
		);
}

/**
 * 窓内のモデル別集計を割合つきで降順に並べる
 *
 * @param win - 使用量の窓
 * @param winTotals - 窓全体の合計の出力先
 * @returns モデル別の集計
 */
export function summarizeWindowModels(
	win: ViewWindow,
	winTotals: TokenTotals,
): DashboardActiveWindowModel[] {
	const rawModels: Array<{ model: string; totals: TokenTotals }> = [];
	for (const [model, counts] of Object.entries(win.models)) {
		const t = countsToTotals(counts);
		addTotals(winTotals, t);
		rawModels.push({ model, totals: t });
	}
	rawModels.sort(
		(a, b) =>
			b.totals.totalTokens - a.totals.totalTokens ||
			a.model.localeCompare(b.model),
	);
	return rawModels.map(({ model, totals }) => ({
		model,
		...totals,
		share:
			winTotals.totalTokens > 0
				? totals.totalTokens / winTotals.totalTokens
				: 0,
	}));
}
