import { type TrackedProvider, USAGE_TRACKED_PROVIDERS } from "../constants.js";
import {
	accountsInScope,
	aggregateScope,
	computeProviderRangeTotals,
	resolveDailyDates,
	summarizeModels,
	summarizeProviders,
} from "./dashboard-aggregate.js";
import {
	collectAccountCycles,
	compareOpenOrder,
	compareQuotaCycles,
} from "./dashboard-cycles.js";
import { materializeDailySeries } from "./dashboard-daily.js";
import {
	collectNewErrors,
	type DateBounds,
	type ProcessedProvider,
	processProvider,
	resolveFilterAccount,
} from "./dashboard-providers.js";
import {
	addUtcDays,
	enumerateUtcDates,
	HEATMAP_DAYS,
	MAX_QUOTA_CYCLES,
	RANGE_DAYS,
	utcDateString,
} from "./dashboard-totals.js";
import type {
	DashboardActiveWindow,
	DashboardBuildInput,
	DashboardClearInfo,
	DashboardProviderInfo,
	DashboardRange,
	DashboardSummary,
	ProviderDashboardInput,
	UsageDashboardPayload,
	UsageDashboardResponse,
} from "./dashboard-types.js";

/**
 * 取得済みのプロバイダー別スナップショットから、使用量ダッシュボードのレスポンス全体を組み立てる
 *
 * @param input - 読み込み済みのプロバイダー別データ
 * @param query - 絞り込み条件
 * @returns ダッシュボードのレスポンス
 */
export function buildUsageDashboard(
	input: DashboardBuildInput,
	query: UsageDashboardPayload = {},
): UsageDashboardResponse {
	const now = input.now;
	const todayUtc = utcDateString(now);
	const range: DashboardRange = query.range ?? "30d";
	const filterProvider: TrackedProvider | "all" = query.provider ?? "all";

	const inputByProvider = new Map<TrackedProvider, ProviderDashboardInput>(
		input.providers.map((item) => [item.provider, item]),
	);

	const errors: string[] = [];
	const seenErrors = new Set<string>();
	const clearInfo = {} as Record<TrackedProvider, DashboardClearInfo>;
	const processedProviders: ProcessedProvider[] = [];
	for (const provider of USAGE_TRACKED_PROVIDERS) {
		const item = inputByProvider.get(provider);
		collectNewErrors(item?.errors ?? [], seenErrors, errors);
		processedProviders.push(processProvider(provider, item, clearInfo));
	}

	const matchedProviders =
		filterProvider === "all"
			? processedProviders
			: processedProviders.filter((item) => item.provider === filterProvider);
	const filterAccount = resolveFilterAccount(
		query.account ?? "all",
		matchedProviders,
	);

	const fixedDays = range === "all" ? undefined : RANGE_DAYS[range];
	const bounds: DateBounds = {
		heatmapStartDate: addUtcDays(todayUtc, -(HEATMAP_DAYS - 1)),
		todayUtc,
		fixedStartDate:
			fixedDays === undefined
				? undefined
				: addUtcDays(todayUtc, -(fixedDays - 1)),
	};

	const providerRangeTotals = computeProviderRangeTotals(
		processedProviders,
		bounds,
	);

	const agg = aggregateScope(matchedProviders, filterAccount, bounds);
	const daily = materializeDailySeries(
		resolveDailyDates(bounds, agg),
		agg.rangeAccumulators,
	);
	const heatmap = materializeDailySeries(
		enumerateUtcDates(bounds.heatmapStartDate, todayUtc),
		agg.heatmapAccumulators,
	);

	const summary: DashboardSummary = {
		...agg.summaryTotals,
		activeModels: agg.activeModelsSet.size,
		activeDays: agg.activeDaysSet.size,
		activeAccounts: agg.activeAccountsSet.size,
	};
	const denom = summary.totalTokens;
	const models = summarizeModels(agg.modelTotalsMap, denom);
	const providerBreakdown = summarizeProviders(agg.providerBreakdownMap, denom);

	const activeWindows: DashboardActiveWindow[] = [];
	const allCycles: DashboardActiveWindow[] = [];
	for (const p of matchedProviders) {
		for (const acct of accountsInScope(p, filterAccount)) {
			collectAccountCycles(
				p,
				acct,
				input.trackingStartedAt,
				activeWindows,
				allCycles,
			);
		}
	}
	activeWindows.sort((a, b) => {
		const openDiff = Number(b.isCurrent) - Number(a.isCurrent);
		if (openDiff !== 0) {
			return openDiff;
		}
		return compareOpenOrder(a, b);
	});
	allCycles.sort(compareQuotaCycles);
	const quotaCycles = allCycles.slice(0, MAX_QUOTA_CYCLES);

	const providers: DashboardProviderInfo[] = processedProviders.map((p) => ({
		provider: p.provider,
		totalTokens: providerRangeTotals.get(p.provider) ?? 0,
		accounts: p.accounts.map((acct) => ({
			key: acct.key,
			...(acct.label === undefined ? {} : { label: acct.label }),
			loggedIn: acct.loggedIn,
			isDefault: acct.isDefault,
			totalTokens: acct.lifetimeTokens,
		})),
		...(p.clearedAt === undefined ? {} : { clearedAt: p.clearedAt }),
	}));

	const cleared =
		summary.totalTokens === 0 &&
		activeWindows.length === 0 &&
		quotaCycles.length === 0 &&
		matchedProviders.length > 0 &&
		matchedProviders.every((p) => p.clearedAt !== undefined);

	return {
		generatedAt: now,
		range,
		filters: {
			provider: filterProvider,
			account: filterAccount,
		},
		providers,
		summary,
		daily,
		heatmap,
		models,
		providerBreakdown,
		activeWindows,
		quotaCycles,
		clearInfo,
		cleared,
		trackingStartedAt: input.trackingStartedAt,
		errors,
	};
}
