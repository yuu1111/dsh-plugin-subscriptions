import {
	REQUIRED_BUCKETS,
	SPLIT_BUCKETS,
	type TokenCounts,
	type WindowUsageEntry,
} from "./window-types.js";

/**
 * すべての集計区分が非負の安全な整数かを判定する
 *
 * ストアが使用量チャンクを一度だけ検証できるように公開する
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
 * すべての集計区分が 0 かを判定する
 *
 * このようなチャンクは加算せず、エントリも作らない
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
 * `models[model]` に `counts` を加えたとき、いずれかの区分が `MAX_SAFE_INTEGER` を超えるかを判定する
 *
 * 追跡開始前の集計からも使えるように公開する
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
 * `counts` を `models[model]` に直接加算する
 *
 * 追跡開始前の集計からも使えるように公開する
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
 * `from` にあるモデル別の合計のうち `applies` が対象とするものを、`models` に直接加算する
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
 * 1 リクエスト分を加える累計
 *
 * エントリまたは系列の保持分
 */
export type Sum = Pick<WindowUsageEntry, "models" | "lastAddedAt" | "days">;

/**
 * 1 リクエスト分の、1 系列での加算先
 *
 * 保持分はまだエントリではないため、`id` を持たない
 */
export interface Target {
	sum: Sum;
	id?: string;
}

/**
 * `at` に完了した 1 リクエストのモデル `model` の集計値 `counts` を `sum` に加える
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
