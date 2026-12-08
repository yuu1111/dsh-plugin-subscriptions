import {
	REQUIRED_BUCKETS,
	SPLIT_BUCKETS,
	type TokenCounts,
	type WindowUsageEntry,
} from "./window-types.js";

/**
 * Every bucket a non-negative safe integer; exported so the store can validate a usage chunk once.
 *
 * @param counts - 検査するトークン集計
 * @returns すべて妥当なら true
 */
export function validCounts(counts: TokenCounts): boolean {
	const values = [
		...REQUIRED_BUCKETS.map((bucket) => counts[bucket]),
		...SPLIT_BUCKETS.flatMap((bucket) =>
			counts[bucket] === undefined ? [] : [counts[bucket]],
		),
	];
	return values.every((value) => Number.isSafeInteger(value) && value >= 0);
}

/**
 * All buckets zero: such a chunk adds nothing and creates no entry.
 *
 * @param counts - 検査するトークン集計
 * @returns すべて 0 なら true
 */
export function emptyCounts(counts: TokenCounts): boolean {
	return (
		REQUIRED_BUCKETS.every((bucket) => counts[bucket] === 0) &&
		SPLIT_BUCKETS.every((bucket) => (counts[bucket] ?? 0) === 0)
	);
}

function zeroCounts(): TokenCounts {
	return Object.fromEntries(
		REQUIRED_BUCKETS.map((bucket) => [bucket, 0]),
	) as Record<(typeof REQUIRED_BUCKETS)[number], number>;
}

/**
 * Whether adding `counts` to `models[model]` would pass `MAX_SAFE_INTEGER` in any bucket; exported for the before-tracking fold.
 *
 * @param models - モデルごとの集計
 * @param model - 加算先のモデル
 * @param counts - 加算する集計
 * @returns 溢れるなら true
 */
export function overflows(
	models: Record<string, TokenCounts>,
	model: string,
	counts: TokenCounts,
): boolean {
	const sum = models[model];
	if (sum === undefined) {
		return false;
	}
	return [...REQUIRED_BUCKETS, ...SPLIT_BUCKETS].some(
		(bucket) =>
			!Number.isSafeInteger((sum[bucket] ?? 0) + (counts[bucket] ?? 0)),
	);
}

/**
 * Add `counts` into `models[model]` in place; exported for the before-tracking fold.
 *
 * @param models - モデルごとの集計
 * @param model - 加算先のモデル
 * @param counts - 加算する集計
 */
export function addModel(
	models: Record<string, TokenCounts>,
	model: string,
	counts: TokenCounts,
): void {
	const sum = models[model] ?? zeroCounts();
	for (const bucket of REQUIRED_BUCKETS) {
		sum[bucket] += counts[bucket];
	}
	for (const bucket of SPLIT_BUCKETS) {
		const value = counts[bucket];
		if (value !== undefined) {
			sum[bucket] = (sum[bucket] ?? 0) + value;
		}
	}
	models[model] = sum;
}

/**
 * Add every model sum of `from` (those `applies` accepts) into `models`, in place.
 *
 * @param models - 加算先のモデルごとの集計
 * @param from - 加算元のモデルごとの集計
 * @param applies - 加算対象のモデルを選ぶ述語
 */
export function addModels(
	models: Record<string, TokenCounts>,
	from: Record<string, TokenCounts>,
	applies: (model: string) => boolean = () => true,
): void {
	for (const [model, counts] of Object.entries(from)) {
		if (applies(model)) {
			addModel(models, model, counts);
		}
	}
}

/**
 * A running sum one request is added to: an entry, or a series' held sum
 */
export type Sum = Pick<WindowUsageEntry, "models" | "lastAddedAt" | "days">;

/**
 * Where one request goes for one series; `id` is absent for a held sum, which is not an entry yet
 */
export interface Target {
	sum: Sum;
	id?: string;
}

/**
 * Add one request's `counts` for `model`, finished at `at`, to `sum`
 *
 * @param sum - 加算先の集計
 * @param model - 加算するモデル
 * @param counts - 加算する集計
 * @param at - リクエストが終わった時刻のエポックミリ秒
 * @param day - 記録する UTC 日付、無ければ undefined
 */
export function addTo(
	sum: Sum,
	model: string,
	counts: TokenCounts,
	at: number,
	day: string | undefined,
): void {
	addModel(sum.models, model, counts);
	if (day !== undefined) {
		const days = sum.days ?? {};
		sum.days = days;
		const dayModels = days[day] ?? {};
		days[day] = dayModels;
		addModel(dayModels, model, counts);
	}
	sum.lastAddedAt = at;
}
