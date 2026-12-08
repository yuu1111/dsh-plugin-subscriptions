import { combineDays, combineModels, zeroModels } from "./schema-sums.js";
import type { Aggregate, Held } from "./store-types.js";
import type { DaySums, ModelSums, OpenFile } from "./usage-schema.js";
import {
	type AccountState,
	type SeriesState,
	SPLIT_BUCKETS,
	type TokenCounts,
	type WindowUsageEntry,
} from "./window-types.js";

/**
 * The window state of `file` if it was written under the clear `cutoff`
 * excludes snapshots taken before that clear, which anchor windows to
 * snapshots taken before it, which must not re-open after it.
 *
 * @param file - 開いたファイルの内容
 * @param cutoff - クリアの時刻
 * @returns cutoff と同じクリアの下で書かれたアカウントの状態(一致しなければ空)
 */
export function stateUnderClear(
	file: OpenFile,
	cutoff: number,
): AccountState[] {
	return (file.clearedAt ?? Number.NEGATIVE_INFINITY) === cutoff
		? file.accounts
		: [];
}

interface QuotaLatest {
	quotaUsedPercent?: number | undefined;
	quotaObservedAt?: number | undefined;
}

/**
 * 2 つの写しのうち、新しく観測された使用率を選ぶ
 *
 * @param a - 一方の写し
 * @param b - もう一方の写し(無ければ undefined)
 * @returns 採用する使用率とその観測時刻
 */
function latestQuota(
	a: Pick<WindowUsageEntry, "quotaUsedPercent" | "quotaObservedAt">,
	b: Pick<WindowUsageEntry, "quotaUsedPercent" | "quotaObservedAt"> | undefined,
): QuotaLatest {
	const aObs = a.quotaObservedAt;
	const bObs = b?.quotaObservedAt;
	if (b?.quotaUsedPercent === undefined) {
		return a.quotaUsedPercent === undefined
			? {}
			: { quotaUsedPercent: a.quotaUsedPercent, quotaObservedAt: aObs };
	}
	const takeB =
		a.quotaUsedPercent === undefined ||
		(aObs === undefined
			? bObs !== undefined
			: bObs !== undefined && bObs > aObs);
	return takeB
		? { quotaUsedPercent: b.quotaUsedPercent, quotaObservedAt: bObs }
		: { quotaUsedPercent: a.quotaUsedPercent, quotaObservedAt: aObs };
}

/**
 * Reconcile latest & peak observed quota utilization across two copies of one entry.
 *
 * @param a - 一方の写し
 * @param b - もう一方の写し(無ければ undefined)
 * @returns 使用率の最新値・最大値・観測時刻
 */
export function mergeQuotaFields(
	a: Pick<
		WindowUsageEntry,
		"quotaUsedPercent" | "quotaPeakPercent" | "quotaObservedAt"
	>,
	b:
		| Pick<
				WindowUsageEntry,
				"quotaUsedPercent" | "quotaPeakPercent" | "quotaObservedAt"
		  >
		| undefined,
): Pick<
	WindowUsageEntry,
	"quotaUsedPercent" | "quotaPeakPercent" | "quotaObservedAt"
> {
	const peaks = [
		a.quotaPeakPercent,
		a.quotaUsedPercent,
		b?.quotaPeakPercent,
		b?.quotaUsedPercent,
	].filter((v): v is number => v !== undefined);
	const quotaPeakPercent = peaks.length === 0 ? undefined : Math.max(...peaks);

	const { quotaUsedPercent, quotaObservedAt } = latestQuota(a, b);

	return {
		...(quotaUsedPercent === undefined ? {} : { quotaUsedPercent }),
		...(quotaPeakPercent === undefined ? {} : { quotaPeakPercent }),
		...(quotaObservedAt === undefined ? {} : { quotaObservedAt }),
	};
}

/**
 * `entry` (this process's view) with the stored copy's sums plus `delta`, reconciled quota %, and the later `lastAddedAt`.
 *
 * @param entry - このプロセスの見方のエントリ
 * @param stored - 保存済みの写し(無ければ undefined)
 * @param delta - 足す増分
 * @returns 合計を更新したエントリ
 */
export function withSums(
	entry: WindowUsageEntry,
	stored: WindowUsageEntry | undefined,
	delta: Aggregate,
): WindowUsageEntry {
	const lastAddedAt = Math.max(
		entry.lastAddedAt ?? Number.NEGATIVE_INFINITY,
		stored?.lastAddedAt ?? Number.NEGATIVE_INFINITY,
	);
	const {
		days: _localDays,
		quotaUsedPercent: _lu,
		quotaPeakPercent: _lp,
		quotaObservedAt: _lo,
		...base
	} = entry;
	const days = combineDays(stored?.days, delta.days);
	const quota = mergeQuotaFields(entry, stored);
	return {
		...base,
		models: combineModels(stored?.models ?? {}, delta.models),
		...(Object.keys(days).length === 0 ? {} : { days }),
		...(Number.isFinite(lastAddedAt) ? { lastAddedAt } : {}),
		...quota,
	};
}

/**
 * エントリからモデル別とデイリーの合計だけを取り出す
 *
 * @param entry - 取り出し元
 * @returns 合計だけにした写し
 */
export function pickAggregate(entry: Aggregate): Aggregate {
	return {
		models: entry.models,
		...(entry.days === undefined ? {} : { days: entry.days }),
	};
}

/**
 * エントリの合計から基準の合計を引いた増分を求める
 *
 * @param entry - 現在の合計
 * @param baseline - 引く基準の合計(無ければ undefined)
 * @returns 引いた後の合計
 */
export function aggregateDelta(
	entry: Aggregate,
	baseline: Aggregate | undefined,
): Aggregate {
	return {
		models: combineModels(entry.models, baseline?.models ?? {}, -1),
		days: combineDays(entry.days, baseline?.days, -1),
	};
}

/**
 * アカウントと系列から保持分の鍵を作る
 *
 * @param account - アカウントの名前
 * @param series - 系列の鍵
 * @returns 保持分の鍵
 */
export function heldKey(account: string, series: string): string {
	return JSON.stringify([account, series]);
}

/**
 * アカウントの状態から、系列ごとの保持分の写しを集める
 *
 * @param accounts - アカウントの状態
 * @returns 保持分の鍵から保持分の写しへの対応
 */
export function heldState(
	accounts: readonly AccountState[],
): Map<string, Held> {
	return new Map(
		accounts.flatMap((account) =>
			account.series.flatMap((series) =>
				series.held === undefined
					? []
					: [
							[
								heldKey(account.account, series.key),
								structuredClone(series.held),
							] as const,
						],
			),
		),
	);
}

/**
 * 2 つの合計を足し合わせる
 *
 * @param a - 一方の合計
 * @param b - もう一方の合計(無ければ undefined)
 * @returns 足し合わせた合計
 */
export function mergeAggregates(
	a: Aggregate,
	b: Aggregate | undefined,
): Aggregate {
	if (b === undefined) {
		return a;
	}
	return {
		models: combineModels(a.models, b.models),
		days: combineDays(a.days, b.days),
	};
}

function clampNonNegativeModels(models: ModelSums): ModelSums {
	const clamped: ModelSums = {};
	for (const [model, counts] of Object.entries(models)) {
		const next: TokenCounts = {
			inputTokens: Math.max(0, counts.inputTokens),
			outputTokens: Math.max(0, counts.outputTokens),
			cacheReadTokens: Math.max(0, counts.cacheReadTokens),
			cacheWriteTokens: Math.max(0, counts.cacheWriteTokens),
			reasoningTokens: Math.max(0, counts.reasoningTokens),
		};
		for (const bucket of SPLIT_BUCKETS) {
			if (counts[bucket] !== undefined) {
				next[bucket] = Math.max(0, counts[bucket]);
			}
		}
		if (!zeroModels({ next })) {
			clamped[model] = next;
		}
	}
	return clamped;
}

function clampNonNegativeDays(days: DaySums | undefined): DaySums | undefined {
	if (days === undefined) {
		return undefined;
	}
	const clamped: DaySums = {};
	for (const [day, models] of Object.entries(days)) {
		const sums = clampNonNegativeModels(models);
		if (!zeroModels(sums)) {
			clamped[day] = sums;
		}
	}
	return Object.keys(clamped).length === 0 ? undefined : clamped;
}

/**
 * A held sum is shared on disk, but each process holds its own snapshot of
 * it. Merge just the unsaved model/day deltas. If a peer has already moved
 * this held period into an open successor, route stale-process deltas to
 * that successor and keep the disk series. Otherwise, when this process
 * promoted its held sum into a tracked entry id, route the disk held
 * adjustment to that exact entry (even if it already closed before flush),
 * never into an unrelated newer open window.
 *
 * @param own - このプロセスのアカウントの状態
 * @param stored - ディスク上のアカウントの状態
 * @param baseline - 前回保存した保持分
 * @param promotions - 保持分から昇格したエントリの ID
 * @param entries - ディスク上の開いたエントリ
 * @returns 統合したアカウントの状態と、エントリごとの振り替え分
 */
export function mergeHeldAccounts(
	own: readonly AccountState[],
	stored: readonly AccountState[],
	baseline: ReadonlyMap<string, Held> | undefined,
	promotions: ReadonlyMap<string, string> | undefined,
	entries: ReadonlyMap<string, WindowUsageEntry>,
): { accounts: AccountState[]; transfers: ReadonlyMap<string, Aggregate> } {
	const current = new Map(
		stored.map((account) => [
			account.account,
			new Map(account.series.map((series) => [series.key, series])),
		]),
	);
	const transfers = new Map<string, Aggregate>();
	const transfer = (id: string, sums: Aggregate) =>
		transfers.set(
			id,
			mergeAggregates(transfers.get(id) ?? { models: {} }, sums),
		);
	const accounts = own.map((account) => ({
		...account,
		series: account.series.map((series) => {
			const key = heldKey(account.account, series.key);
			return mergeHeldSeries({
				series,
				disk: current.get(account.account)?.get(series.key),
				previous: baseline?.get(key),
				promotedId: promotions?.get(key),
				entries,
				transfer,
			});
		}),
	}));
	return { accounts, transfers };
}

/** Inputs to {@link mergeHeldSeries}: one series as this process holds it and as the disk holds it. */
interface HeldSeriesInput {
	series: SeriesState;
	disk: SeriesState | undefined;
	previous: Held | undefined;
	promotedId: string | undefined;
	entries: ReadonlyMap<string, WindowUsageEntry>;
	transfer: (id: string, sums: Aggregate) => void;
}

/**
 * 1 つの系列について、このプロセスの保持分とディスク上の保持分を統合する
 *
 * @param input - 系列の両方の見方と、振り替えの記録先
 * @returns ディスクへ書く系列
 */
function mergeHeldSeries(input: HeldSeriesInput): SeriesState {
	const { series, disk, previous, promotedId, entries, transfer } = input;
	const other = disk?.held;
	const local = series.held;
	const diskOpen =
		disk?.open === undefined ? undefined : entries.get(disk.open);

	if (
		local !== undefined &&
		diskOpen !== undefined &&
		diskOpen.countedFrom >= (series.lastEnd ?? local.countedFrom)
	) {
		transfer(diskOpen.id, aggregateDelta(local, previous));
		return disk ?? series;
	}
	if (
		local === undefined &&
		promotedId !== undefined &&
		(other !== undefined || previous !== undefined)
	) {
		// The local tracker already included `previous` in `promotedId` (which
		// may still be open or may have closed before this flush). Replace that
		// committed snapshot with the current disk allocation, which is empty if
		// another process already promoted the same hold.
		transfer(promotedId, aggregateDelta(other ?? { models: {} }, previous));
		return series;
	}
	return withMergedHeld(series, local, other, previous);
}

/**
 * 保持分の増分をディスク上の保持分へ足した系列を作る
 *
 * @param series - このプロセスの系列
 * @param local - このプロセスの保持分
 * @param other - ディスク上の保持分
 * @param previous - 前回保存した保持分
 * @returns 保持分を更新した系列(保持分が無ければ held を外す)
 */
function withMergedHeld(
	series: SeriesState,
	local: Held | undefined,
	other: Held | undefined,
	previous: Held | undefined,
): SeriesState {
	const delta = aggregateDelta(local ?? { models: {} }, previous);
	const models = clampNonNegativeModels(
		combineModels(other?.models ?? {}, delta.models),
	);
	const days = clampNonNegativeDays(combineDays(other?.days, delta.days));
	const output = { ...series };
	if ((local === undefined && other === undefined) || zeroModels(models)) {
		delete output.held;
		return output;
	}
	output.held = {
		countedFrom: Math.min(
			local?.countedFrom ?? Infinity,
			other?.countedFrom ?? Infinity,
		),
		lastAddedAt: Math.max(
			local?.lastAddedAt ?? -Infinity,
			other?.lastAddedAt ?? -Infinity,
		),
		models,
		...(days === undefined ? {} : { days }),
	};
	return output;
}
