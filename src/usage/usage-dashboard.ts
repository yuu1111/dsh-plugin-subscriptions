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
import type { PreTrackingStatus } from "./pre-tracking.js";
import { type StoredSummary, summarizeStored } from "./service.js";
import type { LoggedInAccount } from "./usage-rpc.js";
import { combineModels, type DaySums, type ModelSums } from "./usage-schema.js";
import type {
	ObservedWindow,
	TokenCounts,
	WindowUsageEntry,
} from "./window-tracker.js";
import {
	allWindowsOf,
	VIEW_KINDS,
	type ViewKind,
	type ViewMarker,
	type ViewWindow,
} from "./window-view.js";

/**
 * ダッシュボードで選べる期間の一覧
 */
export const DASHBOARD_RANGES = ["7d", "30d", "90d", "all"] as const;

/**
 * ダッシュボードの集計期間
 */
export type DashboardRange = (typeof DASHBOARD_RANGES)[number];

/**
 * ダッシュボード取得リクエストの本文
 */
export interface UsageDashboardPayload {
	// Provider filter; omitted or 'all' aggregates all tracked providers.
	provider?: TrackedProvider | "all";
	// Account filter; omitted or 'all' aggregates all accounts.
	account?: string;
	// Time range for KPI summary, daily trend, models, and providerBreakdown; defaults to '30d'.
	range?: DashboardRange;
}

/**
 * トークン種別ごとの合計
 */
export interface TokenTotals {
	// inputTokens + outputTokens + cacheReadTokens + cacheWriteTokens (reasoningTokens is a subset of outputTokens).
	totalTokens: number;
	inputTokens: number;
	outputTokens: number;
	cacheReadTokens: number;
	cacheWriteTokens: number;
	reasoningTokens: number;
}

/**
 * プロバイダー配下のアカウント情報
 */
export interface DashboardProviderAccount {
	key: string;
	// Display identity (email / login) when logged in; omitted for logged-out historical accounts.
	label?: string;
	loggedIn: boolean;
	isDefault: boolean;
	// Deduplicated total tokens for this account across all stored dated history.
	totalTokens: number;
}

/**
 * プロバイダーごとの概要
 */
export interface DashboardProviderInfo {
	provider: TrackedProvider;
	// Deduplicated total tokens for this provider in the selected range.
	totalTokens: number;
	accounts: DashboardProviderAccount[];
	clearedAt?: number;
}

/**
 * 期間全体の KPI 集計
 */
export interface DashboardSummary extends TokenTotals {
	activeModels: number;
	activeDays: number;
	activeAccounts: number;
}

/**
 * 日次バケット内のモデル別集計
 */
export interface DashboardDailyModelEntry extends TokenTotals {
	provider: TrackedProvider;
	model: string;
}

/**
 * UTC 日単位の集計バケット
 */
export interface DashboardDailyBucket extends TokenTotals {
	// UTC date 'YYYY-MM-DD'.
	date: string;
	byProvider: Partial<Record<TrackedProvider, number>>;
	byModel: DashboardDailyModelEntry[];
}

/**
 * モデルごとの集計と割合
 */
export interface DashboardModelSummary extends TokenTotals {
	provider: TrackedProvider;
	model: string;
	share: number;
}

/**
 * プロバイダーごとの集計と割合
 */
export interface DashboardProviderBreakdown extends TokenTotals {
	provider: TrackedProvider;
	share: number;
	activeModels: number;
	activeAccounts: number;
}

/**
 * アクティブな窓内のモデル別集計
 */
export interface DashboardActiveWindowModel extends TokenTotals {
	model: string;
	// Share of this cycle's totalTokens in [0, 1].
	share: number;
}

/**
 * アクティブな使用量窓の集計
 */
export interface DashboardActiveWindow extends TokenTotals {
	// Stable unique key for React lists (`${provider}:${account}:${kind}:${scope ?? ''}:${countedFrom}`).
	id: string;
	provider: TrackedProvider;
	account: string;
	accountLabel?: string;
	loggedIn: boolean;
	kind: ViewKind;
	scope?: string;
	window0: boolean;
	// True for currently open/active cycles (`status === 'open'`); false for recent closed/ended-early historical cycles.
	isCurrent: boolean;
	startsAt?: number;
	countedFrom: number;
	endsAt?: number;
	resetAt?: number;
	status: "open" | "closed" | "ended-early";
	// Latest observed provider quota utilization for this cycle (0–100), omitted when never observed.
	quotaUsedPercent?: number;
	// Peak observed provider quota utilization during this cycle (0–100), omitted when never observed.
	quotaPeakPercent?: number;
	markers: ViewMarker[];
	models: DashboardActiveWindowModel[];
}

/**
 * 履歴削除の対象情報
 */
export interface DashboardClearInfo extends StoredSummary {
	provider: TrackedProvider;
	clearedAt?: number;
}

/**
 * ダッシュボード取得のレスポンス
 */
export interface UsageDashboardResponse {
	generatedAt: number;
	range: DashboardRange;
	filters: {
		provider: TrackedProvider | "all";
		account: string;
	};
	providers: DashboardProviderInfo[];
	summary: DashboardSummary;
	daily: DashboardDailyBucket[];
	heatmap: DashboardDailyBucket[];
	models: DashboardModelSummary[];
	providerBreakdown: DashboardProviderBreakdown[];
	activeWindows: DashboardActiveWindow[];
	// Current open cycles first, followed by recent closed/ended-early cycles newest-first (capped at 40).
	quotaCycles: DashboardActiveWindow[];
	clearInfo: Record<TrackedProvider, DashboardClearInfo>;
	cleared: boolean;
	trackingStartedAt: number;
	errors: string[];
}

/**
 * プロバイダー 1 件分の集計入力
 */
export interface ProviderDashboardInput {
	provider: TrackedProvider;
	entries: readonly WindowUsageEntry[];
	loggedIn: readonly LoggedInAccount[];
	observed: (account: string) => readonly ObservedWindow[];
	clearedAt?: number;
	preTracking: PreTrackingStatus;
	errors: readonly string[];
}

/**
 * ダッシュボード構築の入力
 */
export interface DashboardBuildInput {
	now: number;
	trackingStartedAt: number;
	providers: readonly ProviderDashboardInput[];
}

/** Calendar heatmap span: 26 full weeks (182 UTC days ending today). */
const HEATMAP_DAYS = 182;
/** Cap on total current + recent historical quota cycles returned per dashboard query. */
const MAX_QUOTA_CYCLES = 40;
const DAY_MS = 24 * 60 * 60_000;
const RANGE_DAYS: Readonly<Record<Exclude<DashboardRange, "all">, number>> = {
	"7d": 7,
	"30d": 30,
	"90d": 90,
};

/** Canonical tie-break preference when two overlapping series have equal day/model totals. */
const CANONICAL_KIND_RANK: Readonly<Record<ViewKind, number>> = {
	weekly: 0,
	"5h": 1,
	monthly: 2,
	pending: 3,
};

function emptyTotals(): TokenTotals {
	return {
		totalTokens: 0,
		inputTokens: 0,
		outputTokens: 0,
		cacheReadTokens: 0,
		cacheWriteTokens: 0,
		reasoningTokens: 0,
	};
}

/**
 * 入力・出力・キャッシュのトークン数を合計する
 *
 * @param counts - トークン数の内訳
 * @returns 合計トークン数(推論トークンは出力に含まれるため加えない)
 */
function countedTokens(counts: TokenCounts): number {
	return (
		counts.inputTokens +
		counts.outputTokens +
		counts.cacheReadTokens +
		counts.cacheWriteTokens
	);
}

function countsToTotals(counts: TokenCounts): TokenTotals {
	const totalTokens =
		counts.inputTokens +
		counts.outputTokens +
		counts.cacheReadTokens +
		counts.cacheWriteTokens;
	return {
		totalTokens,
		inputTokens: counts.inputTokens,
		outputTokens: counts.outputTokens,
		cacheReadTokens: counts.cacheReadTokens,
		cacheWriteTokens: counts.cacheWriteTokens,
		reasoningTokens: counts.reasoningTokens,
	};
}

function addTotals(target: TokenTotals, add: TokenTotals): void {
	target.totalTokens += add.totalTokens;
	target.inputTokens += add.inputTokens;
	target.outputTokens += add.outputTokens;
	target.cacheReadTokens += add.cacheReadTokens;
	target.cacheWriteTokens += add.cacheWriteTokens;
	target.reasoningTokens += add.reasoningTokens;
}

function utcDateString(ms: number): string {
	return new Date(ms).toISOString().slice(0, 10);
}

function addUtcDays(dateStr: string, deltaDays: number): string {
	const base = Date.parse(`${dateStr}T00:00:00.000Z`);
	return utcDateString(base + deltaDays * DAY_MS);
}

function enumerateUtcDates(startDate: string, endDate: string): string[] {
	const start = Date.parse(`${startDate}T00:00:00.000Z`);
	const end = Date.parse(`${endDate}T00:00:00.000Z`);
	if (!Number.isFinite(start) || !Number.isFinite(end) || start > end) {
		return [];
	}
	const days: string[] = [];
	for (let t = start; t <= end; t += DAY_MS) {
		days.push(utcDateString(t));
	}
	return days;
}

/** Deduplicate by entry id (closed wins over open), drop pre-clear and unclassified entries. */
function visibleProviderEntries(
	provider: TrackedProvider,
	entries: readonly WindowUsageEntry[],
	clearedAt?: number,
): (WindowUsageEntry & { kind: ViewKind })[] {
	const byId = new Map<string, WindowUsageEntry>();
	for (const entry of entries) {
		if (entry.provider !== provider) {
			continue;
		}
		if (clearedAt !== undefined && entry.countedFrom < clearedAt) {
			continue;
		}
		const kept = byId.get(entry.id);
		if (
			kept === undefined ||
			(kept.status === "open" && entry.status !== "open")
		) {
			byId.set(entry.id, entry);
		}
	}
	return [...byId.values()].filter(
		(entry): entry is WindowUsageEntry & { kind: ViewKind } =>
			entry.kind !== "unclassified",
	);
}

interface SeriesCandidate {
	kind: ViewKind;
	scope?: string;
	counts: TokenCounts;
	total: number;
}

function betterCandidate(a: SeriesCandidate, b: SeriesCandidate): boolean {
	if (a.total !== b.total) {
		return a.total > b.total;
	}
	const aScoped = a.scope === undefined ? 0 : 1;
	const bScoped = b.scope === undefined ? 0 : 1;
	if (aScoped !== bScoped) {
		return aScoped < bScoped;
	}
	const aKind = CANONICAL_KIND_RANK[a.kind];
	const bKind = CANONICAL_KIND_RANK[b.kind];
	if (aKind !== bKind) {
		return aKind < bKind;
	}
	if (a.counts.reasoningTokens !== b.counts.reasoningTokens) {
		return a.counts.reasoningTokens > b.counts.reasoningTokens;
	}
	if (a.counts.cacheReadTokens !== b.counts.cacheReadTokens) {
		return a.counts.cacheReadTokens > b.counts.cacheReadTokens;
	}
	return (a.scope ?? "").localeCompare(b.scope ?? "") < 0;
}

interface SeriesBucket {
	kind: ViewKind;
	scope?: string;
	days: Map<string, ModelSums>;
}

/**
 * 同じ日の集計を系列のバケットへ合算する
 *
 * @param bucket - 合算先の系列
 * @param days - 窓エントリーの日別集計
 */
function mergeEntryDays(bucket: SeriesBucket, days: DaySums): void {
	for (const [day, models] of Object.entries(days)) {
		bucket.days.set(day, combineModels(bucket.days.get(day) ?? {}, models));
	}
}

/**
 * エントリーを `(kind, scope)` の系列ごとにまとめる
 *
 * @param entries - 種別が分類済みの窓エントリー
 * @returns 系列キーごとのバケット
 */
function groupSeries(
	entries: readonly (WindowUsageEntry & { kind: ViewKind })[],
): Map<string, SeriesBucket> {
	const bySeries = new Map<string, SeriesBucket>();
	for (const entry of entries) {
		if (entry.days === undefined) {
			continue;
		}
		const key = `${entry.kind}\u0000${entry.scope ?? ""}`;
		let bucket = bySeries.get(key);
		if (bucket === undefined) {
			bucket = {
				kind: entry.kind,
				...(entry.scope === undefined ? {} : { scope: entry.scope }),
				days: new Map(),
			};
			bySeries.set(key, bucket);
		}
		mergeEntryDays(bucket, entry.days);
	}
	return bySeries;
}

/**
 * 1 日分のモデル別集計から、より優れた系列の候補を採用する
 *
 * @param dayMap - モデルごとの採用済み候補
 * @param series - 候補の元になる系列
 * @param models - その系列の 1 日分のモデル別集計
 */
function considerSeriesModels(
	dayMap: Map<string, SeriesCandidate>,
	series: SeriesBucket,
	models: ModelSums,
): void {
	for (const [model, counts] of Object.entries(models)) {
		const total = countedTokens(counts);
		if (total <= 0 && counts.reasoningTokens <= 0) {
			continue;
		}
		const candidate: SeriesCandidate = {
			kind: series.kind,
			...(series.scope === undefined ? {} : { scope: series.scope }),
			counts,
			total,
		};
		const prev = dayMap.get(model);
		if (prev === undefined || betterCandidate(candidate, prev)) {
			dayMap.set(model, candidate);
		}
	}
}

/**
 * 重なり合う系列から、日とモデルごとに最良の候補を選ぶ
 *
 * @param bySeries - 系列ごとのバケット
 * @returns 日 → モデル → 採用した候補
 */
function pickBestCandidates(
	bySeries: ReadonlyMap<string, SeriesBucket>,
): Map<string, Map<string, SeriesCandidate>> {
	const best = new Map<string, Map<string, SeriesCandidate>>();
	for (const series of bySeries.values()) {
		for (const [day, models] of series.days) {
			let dayMap = best.get(day);
			if (dayMap === undefined) {
				dayMap = new Map();
				best.set(day, dayMap);
			}
			considerSeriesModels(dayMap, series, models);
		}
	}
	return best;
}

/**
 * Deduplicate daily per-model counts for one account across overlapping
 * `(kind, scope)` series.
 *
 * @param entries - 1 アカウント分の窓エントリー
 * @returns 重複を除いた日別集計
 */
function deduplicateAccountDays(
	entries: readonly (WindowUsageEntry & { kind: ViewKind })[],
): DaySums {
	const best = pickBestCandidates(groupSeries(entries));
	const deduped: DaySums = {};
	for (const [day, modelMap] of best) {
		const models: ModelSums = {};
		for (const [model, candidate] of modelMap) {
			models[model] = candidate.counts;
		}
		deduped[day] = models;
	}
	return deduped;
}

interface DayAccumulator {
	totals: TokenTotals;
	byProvider: Partial<Record<TrackedProvider, number>>;
	byModel: Map<string, DashboardDailyModelEntry>;
}

function accumulateDay(
	map: Map<string, DayAccumulator>,
	date: string,
	provider: TrackedProvider,
	model: string,
	totals: TokenTotals,
): void {
	let acc = map.get(date);
	if (acc === undefined) {
		acc = { totals: emptyTotals(), byProvider: {}, byModel: new Map() };
		map.set(date, acc);
	}
	addTotals(acc.totals, totals);
	acc.byProvider[provider] =
		(acc.byProvider[provider] ?? 0) + totals.totalTokens;
	const modelKey = `${provider}\u0000${model}`;
	let modelEntry = acc.byModel.get(modelKey);
	if (modelEntry === undefined) {
		modelEntry = { provider, model, ...emptyTotals() };
		acc.byModel.set(modelKey, modelEntry);
	}
	addTotals(modelEntry, totals);
}

function materializeDailySeries(
	dates: readonly string[],
	accumulators: ReadonlyMap<string, DayAccumulator>,
): DashboardDailyBucket[] {
	return dates.map((date) => {
		const acc = accumulators.get(date);
		if (acc === undefined) {
			return { date, ...emptyTotals(), byProvider: {}, byModel: [] };
		}
		const byModel = [...acc.byModel.values()].sort(
			(a, b) =>
				b.totalTokens - a.totalTokens ||
				a.provider.localeCompare(b.provider) ||
				a.model.localeCompare(b.model),
		);
		return {
			date,
			...acc.totals,
			byProvider: acc.byProvider,
			byModel,
		};
	});
}

interface ProcessedAccount {
	key: string;
	label?: string;
	loggedIn: boolean;
	isDefault: boolean;
	days: DaySums;
	lifetimeTokens: number;
}

interface ProcessedProvider {
	provider: TrackedProvider;
	visibleEntries: (WindowUsageEntry & { kind: ViewKind })[];
	accounts: ProcessedAccount[];
	clearedAt?: number;
	preTracking: PreTrackingStatus;
	// Daily sums from before tracking started; no account can be named for them.
	preTrackingDays: DaySums;
	observed: (account: string) => readonly ObservedWindow[];
}

interface OrderedAccount {
	key: string;
	label?: string;
	loggedIn: boolean;
	isDefault: boolean;
}

interface DateBounds {
	heatmapStartDate: string;
	todayUtc: string;
	fixedStartDate: string | undefined;
}

interface ScopeAggregate {
	rangeAccumulators: Map<string, DayAccumulator>;
	heatmapAccumulators: Map<string, DayAccumulator>;
	summaryTotals: TokenTotals;
	activeModelsSet: Set<string>;
	activeDaysSet: Set<string>;
	activeAccountsSet: Set<string>;
	modelTotalsMap: Map<
		string,
		{ provider: TrackedProvider; model: string; totals: TokenTotals }
	>;
	providerBreakdownMap: Map<
		TrackedProvider,
		{
			totals: TokenTotals;
			models: Set<string>;
			accounts: Set<string>;
		}
	>;
	earliestFilteredDate: string | undefined;
	latestFilteredDate: string | undefined;
}

/**
 * 未出力のエラーだけを出力順に加える
 *
 * @param source - プロバイダーが報告したエラー
 * @param seen - 出力済みのエラー
 * @param errors - 出力先のエラー一覧
 */
function collectNewErrors(
	source: readonly string[],
	seen: Set<string>,
	errors: string[],
): void {
	for (const err of source) {
		if (!seen.has(err)) {
			seen.add(err);
			errors.push(err);
		}
	}
}

/**
 * エントリーをアカウントごとに振り分ける
 *
 * @param entries - 種別が分類済みの窓エントリー
 * @returns アカウントキーごとのエントリー
 */
function groupEntriesByAccount(
	entries: readonly (WindowUsageEntry & { kind: ViewKind })[],
): Map<string, (WindowUsageEntry & { kind: ViewKind })[]> {
	const byAccount = new Map<
		string,
		(WindowUsageEntry & { kind: ViewKind })[]
	>();
	for (const entry of entries) {
		const list = byAccount.get(entry.account);
		if (list === undefined) {
			byAccount.set(entry.account, [entry]);
		} else {
			list.push(entry);
		}
	}
	return byAccount;
}

/**
 * ログイン中のアカウントを先頭に、履歴だけのアカウントを後ろに並べる
 *
 * @param loggedIn - ログイン中のアカウント
 * @param storedKeys - 履歴に現れるアカウントキー
 * @returns 表示順のアカウント
 */
function orderAccounts(
	loggedIn: readonly LoggedInAccount[],
	storedKeys: Iterable<string>,
): OrderedAccount[] {
	const loggedInKeys = new Set(loggedIn.map((account) => account.key));
	const storedOnlyKeys = [...storedKeys]
		.filter((key) => !loggedInKeys.has(key))
		.sort();
	return [
		...loggedIn.map((account, index) => ({
			key: account.key,
			...(account.label === undefined ? {} : { label: account.label }),
			loggedIn: true,
			isDefault: index === 0,
		})),
		...storedOnlyKeys.map((key) => ({
			key,
			loggedIn: false,
			isDefault: false,
		})),
	];
}

/**
 * 日別集計の全トークン数を合計する
 *
 * @param days - 日別集計
 * @returns 合計トークン数
 */
function lifetimeTokensOf(days: DaySums): number {
	let total = 0;
	for (const models of Object.values(days)) {
		for (const counts of Object.values(models)) {
			total += countedTokens(counts);
		}
	}
	return total;
}

/**
 * 1 プロバイダー分の入力をダッシュボード用に加工する
 *
 * @param provider - 対象のプロバイダー
 * @param item - そのプロバイダーの入力、未取得なら undefined
 * @param clearInfo - 履歴削除情報の出力先
 * @returns 加工済みのプロバイダー
 */
function processProvider(
	provider: TrackedProvider,
	item: ProviderDashboardInput | undefined,
	clearInfo: Record<TrackedProvider, DashboardClearInfo>,
): ProcessedProvider {
	const rawEntries = item?.entries ?? [];
	const clearedAt = item?.clearedAt;
	const preTracking: PreTrackingStatus = item?.preTracking ?? {
		state: "unavailable",
	};
	const storedSummary = summarizeStored(rawEntries, preTracking, clearedAt);
	clearInfo[provider] = {
		provider,
		...storedSummary,
		...(clearedAt === undefined ? {} : { clearedAt }),
	};

	const visibleEntries = visibleProviderEntries(
		provider,
		rawEntries,
		clearedAt,
	);
	const entriesByAccount = groupEntriesByAccount(visibleEntries);
	const accounts: ProcessedAccount[] = orderAccounts(
		item?.loggedIn ?? [],
		entriesByAccount.keys(),
	).map((acct) => {
		const days = deduplicateAccountDays(entriesByAccount.get(acct.key) ?? []);
		return { ...acct, days, lifetimeTokens: lifetimeTokensOf(days) };
	});
	return {
		provider,
		visibleEntries,
		accounts,
		...(clearedAt === undefined ? {} : { clearedAt }),
		preTracking,
		preTrackingDays:
			clearedAt === undefined && preTracking.state === "stored"
				? preTracking.total.days
				: {},
		observed: item?.observed ?? (() => []),
	};
}

/**
 * 指定されたアカウント絞り込みが有効か確かめ、無効なら全アカウントに戻す
 *
 * @param requested - リクエストされたアカウント
 * @param matched - 絞り込み対象のプロバイダー
 * @returns 有効なアカウントキー、または "all"
 */
function resolveFilterAccount(
	requested: string,
	matched: readonly ProcessedProvider[],
): string {
	const exists =
		requested !== "all" &&
		matched.some((item) =>
			item.accounts.some((account) => account.key === requested),
		);
	return exists ? requested : "all";
}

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
function computeProviderRangeTotals(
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
function aggregateScope(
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
function accountsInScope(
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
function resolveDailyDates(bounds: DateBounds, agg: ScopeAggregate): string[] {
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
function summarizeModels(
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
function summarizeProviders(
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
function summarizeWindowModels(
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

/**
 * 使用量の窓を 1 件のサイクルカードへ変換する
 *
 * @param provider - プロバイダー
 * @param acct - アカウント
 * @param win - 使用量の窓
 * @returns サイクルカード
 */
function toCycle(
	provider: TrackedProvider,
	acct: { key: string; label?: string; loggedIn: boolean },
	win: ViewWindow,
): DashboardActiveWindow {
	const winTotals = emptyTotals();
	const winModels = summarizeWindowModels(win, winTotals);
	const cycleId = `${provider}:${acct.key}:${win.kind}:${win.scope ?? ""}:${win.countedFrom}`;
	return {
		id: cycleId,
		provider,
		account: acct.key,
		...(acct.label === undefined ? {} : { accountLabel: acct.label }),
		loggedIn: acct.loggedIn,
		kind: win.kind,
		...(win.scope === undefined ? {} : { scope: win.scope }),
		window0: win.window0,
		isCurrent: win.status === "open",
		...(win.startsAt === undefined ? {} : { startsAt: win.startsAt }),
		countedFrom: win.countedFrom,
		...(win.end === undefined ? {} : { endsAt: win.end }),
		...(win.resetsAt === undefined ? {} : { resetAt: win.resetsAt }),
		status: win.status,
		...(win.quotaUsedPercent === undefined
			? {}
			: { quotaUsedPercent: win.quotaUsedPercent }),
		...(win.quotaPeakPercent === undefined
			? {}
			: { quotaPeakPercent: win.quotaPeakPercent }),
		markers: win.markers,
		...winTotals,
		models: winModels,
	};
}

/**
 * 1 アカウント分のサイクルカードを集める
 *
 * @param p - 加工済みのプロバイダー
 * @param acct - アカウント
 * @param trackingStartedAt - 追跡を始めた時刻
 * @param activeWindows - 現在のサイクルの出力先
 * @param allCycles - 全サイクルの出力先
 */
function collectAccountCycles(
	p: ProcessedProvider,
	acct: ProcessedAccount,
	trackingStartedAt: number,
	activeWindows: DashboardActiveWindow[],
	allCycles: DashboardActiveWindow[],
): void {
	const windows = allWindowsOf({
		provider: p.provider,
		account: acct.key,
		entries: p.visibleEntries,
		observed: p.observed(acct.key),
		trackingStartedAt,
		...(p.clearedAt === undefined ? {} : { clearedAt: p.clearedAt }),
		preTracking: p.preTracking,
	});
	for (const win of windows) {
		const cycle = toCycle(p.provider, acct, win);
		const hasSignal =
			cycle.status === "open" ||
			cycle.totalTokens > 0 ||
			cycle.quotaUsedPercent !== undefined;
		if (!hasSignal) {
			continue;
		}
		allCycles.push(cycle);
		if (win.current && (cycle.status === "open" || cycle.totalTokens > 0)) {
			activeWindows.push(cycle);
		}
	}
}

/**
 * サイクルカードを正準のプロバイダー・アカウント・種別の順で比較する
 *
 * @param a - 比較対象
 * @param b - 比較対象
 * @returns 並び順を表す数値
 */
function compareOpenOrder(
	a: DashboardActiveWindow,
	b: DashboardActiveWindow,
): number {
	const pDiff =
		USAGE_TRACKED_PROVIDERS.indexOf(a.provider) -
		USAGE_TRACKED_PROVIDERS.indexOf(b.provider);
	if (pDiff !== 0) {
		return pDiff;
	}
	const logDiff = Number(b.loggedIn) - Number(a.loggedIn);
	if (logDiff !== 0) {
		return logDiff;
	}
	const acctDiff = a.account.localeCompare(b.account);
	if (acctDiff !== 0) {
		return acctDiff;
	}
	const kindDiff = VIEW_KINDS.indexOf(a.kind) - VIEW_KINDS.indexOf(b.kind);
	if (kindDiff !== 0) {
		return kindDiff;
	}
	const scopePresence =
		Number(a.scope !== undefined) - Number(b.scope !== undefined);
	if (scopePresence !== 0) {
		return scopePresence;
	}
	return (a.scope ?? "").localeCompare(b.scope ?? "");
}

/**
 * 現在のサイクルを先に、終了済みを新しい順に比較する
 *
 * @param a - 比較対象
 * @param b - 比較対象
 * @returns 並び順を表す数値
 */
function compareQuotaCycles(
	a: DashboardActiveWindow,
	b: DashboardActiveWindow,
): number {
	const openDiff = Number(b.isCurrent) - Number(a.isCurrent);
	if (openDiff !== 0) {
		return openDiff;
	}
	if (a.isCurrent && b.isCurrent) {
		return compareOpenOrder(a, b);
	}
	const aTime = a.endsAt ?? a.resetAt ?? a.countedFrom;
	const bTime = b.endsAt ?? b.resetAt ?? b.countedFrom;
	if (aTime !== bTime) {
		return bTime - aTime;
	}
	return compareOpenOrder(a, b);
}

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
