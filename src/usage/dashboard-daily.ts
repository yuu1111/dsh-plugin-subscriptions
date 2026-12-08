import type { TrackedProvider } from "./constants.js";
import {
	addTotals,
	CANONICAL_KIND_RANK,
	countedTokens,
	emptyTotals,
} from "./dashboard-totals.js";
import type {
	DashboardDailyBucket,
	DashboardDailyModelEntry,
	TokenTotals,
} from "./dashboard-types.js";
import { combineModels } from "./schema-sums.js";
import type { DaySums, ModelSums } from "./usage-schema.js";
import type { ViewKind } from "./view-types.js";
import type { TokenCounts, WindowUsageEntry } from "./window-types.js";

/**
 * エントリー ID で重複を除き(終了済みを進行中より優先)、履歴削除前と未分類のエントリーを除外する
 *
 * @param provider - 対象のプロバイダー
 * @param entries - 窓エントリー
 * @param clearedAt - 履歴削除の時刻、未指定なら削除前の除外をしない
 * @returns 種別が分類済みの、対象プロバイダーのエントリー
 */
export function visibleProviderEntries(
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
export function deduplicateAccountDays(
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

/**
 * 1 日分のトークン集計
 */
export interface DayAccumulator {
	totals: TokenTotals;
	byProvider: Partial<Record<TrackedProvider, number>>;
	byModel: Map<string, DashboardDailyModelEntry>;
}

/**
 * 1 日分の集計へ、プロバイダーとモデルのトークン数を加える
 *
 * @param map - 日付ごとの集計
 * @param date - 加える日付
 * @param provider - 対象のプロバイダー
 * @param model - 対象のモデル
 * @param totals - 加えるトークン数
 */
export function accumulateDay(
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

/**
 * 日付の並びに沿って、集計から日別のバケット列を作る
 *
 * @param dates - 出力する日付の並び
 * @param accumulators - 日付ごとの集計
 * @returns 日付ごとのバケット
 */
export function materializeDailySeries(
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
