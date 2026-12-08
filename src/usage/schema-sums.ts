import type { DaySums, ModelSums } from "./usage-schema.js";
import {
	REQUIRED_BUCKETS,
	SPLIT_BUCKETS,
	type TokenCounts,
} from "./window-types.js";

/**
 * The sums of every day, per model.
 *
 * @param days - 日ごとの合計
 * @returns モデル別の合計
 */
export function modelsOfDays(days: DaySums): ModelSums {
	let models: ModelSums = {};
	for (const day of Object.keys(days).sort()) {
		const sums = days[day];
		if (sums !== undefined) {
			models = combineModels(models, sums);
		}
	}
	return pruneModels(models);
}

/**
 * `a + sign × b`, bucket by bucket and model by model, as a new object.
 *
 * @param a - 基準となる合計
 * @param b - 加減する合計
 * @param sign - 加算なら 1、減算なら -1
 * @returns 合成した合計
 */
export function combineModels(
	a: ModelSums,
	b: ModelSums,
	sign: 1 | -1 = 1,
): ModelSums {
	const result = structuredClone(a);
	for (const [model, counts] of Object.entries(b)) {
		const sum = result[model] ?? zeroLike(counts);
		for (const bucket of REQUIRED_BUCKETS) {
			sum[bucket] += sign * counts[bucket];
		}
		for (const bucket of SPLIT_BUCKETS) {
			if (counts[bucket] !== undefined) {
				sum[bucket] = (sum[bucket] ?? 0) + sign * counts[bucket];
			}
		}
		result[model] = sum;
	}
	return result;
}

function zeroLike(counts: TokenCounts): TokenCounts {
	const zero: TokenCounts = {
		inputTokens: 0,
		outputTokens: 0,
		cacheReadTokens: 0,
		cacheWriteTokens: 0,
		reasoningTokens: 0,
	};
	for (const bucket of SPLIT_BUCKETS) {
		if (counts[bucket] !== undefined) {
			zero[bucket] = 0;
		}
	}
	return zero;
}

/**
 * Every bucket of every model zero (or no model at all).
 *
 * @param models - モデル別の合計
 * @returns すべて 0 なら true
 */
export function zeroModels(models: ModelSums): boolean {
	return Object.values(models).every(
		(counts) =>
			REQUIRED_BUCKETS.every((bucket) => counts[bucket] === 0) &&
			SPLIT_BUCKETS.every((bucket) => (counts[bucket] ?? 0) === 0),
	);
}

/**
 * Drop models whose sums are all zero, so a subtracted share leaves no empty rows.
 *
 * @param models - モデル別の合計
 * @returns 空行を除いた合計
 */
export function pruneModels(models: ModelSums): ModelSums {
	return Object.fromEntries(
		Object.entries(models).filter(([, counts]) => !zeroModels({ counts })),
	);
}

/**
 * Daywise addition/subtraction, preserving unallocated legacy window counts separately.
 *
 * @param a - 基準となる日別合計
 * @param b - 加減する日別合計
 * @param sign - 加算なら 1、減算なら -1
 * @returns 合成した日別合計
 */
export function combineDays(
	a: DaySums | undefined,
	b: DaySums | undefined,
	sign: 1 | -1 = 1,
): DaySums {
	const days: DaySums = {};
	for (const day of new Set([
		...Object.keys(a ?? {}),
		...Object.keys(b ?? {}),
	])) {
		const sums = pruneModels(
			combineModels(a?.[day] ?? {}, b?.[day] ?? {}, sign),
		);
		if (!zeroModels(sums)) {
			days[day] = sums;
		}
	}
	return days;
}
