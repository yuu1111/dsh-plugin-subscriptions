// Pure cross-provider & cross-account usage dashboard aggregator.
//
// Aggregates deduplicated UTC daily token counts across tracked providers and
// accounts without double-counting overlapping quota windows (e.g. a request
// counted in both `5h` and `weekly`, or `weekly` + `weekly (scope: opus)`).
//
// Usage from before tracking started has no account: its daily sums are added
// only when every account is shown (`account === 'all'`), while the
// per-account series and quota cycles stay ledger-only.
//
// Deduplication rule per `(provider, account, day, model)`:
// - Within one `(kind, scope)` series, entries are sequential windows; summing
//   all `id`-deduplicated visible entries in that series gives that series'
//   total for `(day, model)`.
// - Across overlapping series of the same `(provider, account)`, every
//   applicable series observed the same underlying request stream. We pick one
//   canonical series per `(provider, account, day, model)` (highest total
//   tokens, preferring unscoped `weekly > 5h > monthly > pending` on ties), so
//   overlapping 5h + weekly windows never double-count, while disjoint
//   model-family scopes (e.g. Antigravity's Gemini vs Claude pools) each
//   contribute their own models without loss.
import { type TrackedProvider, USAGE_TRACKED_PROVIDERS } from "./constants.js";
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
 * Build the complete Usage Dashboard response from loaded provider snapshots.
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

	// Index inputs by canonical provider order.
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

	// Validate requested account filter against matched providers so stale/cleared accounts fall back to 'all'.
	const matchedProviders =
		filterProvider === "all"
			? processedProviders
			: processedProviders.filter((item) => item.provider === filterProvider);
	const filterAccount = resolveFilterAccount(
		query.account ?? "all",
		matchedProviders,
	);

	// Determine UTC date bounds for the selected range and for the 182-day heatmap.
	const fixedDays = range === "all" ? undefined : RANGE_DAYS[range];
	const bounds: DateBounds = {
		heatmapStartDate: addUtcDays(todayUtc, -(HEATMAP_DAYS - 1)),
		todayUtc,
		fixedStartDate:
			fixedDays === undefined
				? undefined
				: addUtcDays(todayUtc, -(fixedDays - 1)),
	};

	// Compute per-provider totals for the selected range (for provider tabs/pills).
	const providerRangeTotals = computeProviderRangeTotals(
		processedProviders,
		bounds,
	);

	// Aggregate filtered scope across daily range, heatmap, models, providers, and KPIs.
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

	// Build current + recent historical quota cycle cards for matched accounts.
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
	// Current open cycles first (canonical provider/account/kind order), then recent historical cycles newest-first.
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
