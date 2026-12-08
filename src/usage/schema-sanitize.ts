import {
	CACHE_WRITE_SPLIT_PROVIDER,
	type TrackedProvider,
	type WindowKind,
} from "./constants.js";
import {
	copyOptional,
	isCount,
	isInstant,
	isObject,
	isPercent,
	isPositiveInstant,
	isResetRange,
	isString,
	isTrue,
	type Json,
	oneOf,
} from "./schema-guards.js";
import type { DaySums, ModelSums } from "./usage-schema.js";
import {
	type AccountState,
	type EntryKind,
	type SeriesState,
	SPLIT_BUCKETS,
	type StartSource,
	type TokenCounts,
	type WindowUsageEntry,
} from "./window-types.js";

type EntryStatus = WindowUsageEntry["status"];

type Window0Reason = NonNullable<WindowUsageEntry["window0"]>;

type EndReason = NonNullable<WindowUsageEntry["endReason"]>;

const ENTRY_KINDS: readonly EntryKind[] = [
	"5h",
	"weekly",
	"monthly",
	"unclassified",
	"pending",
];
const WINDOW_KINDS: readonly WindowKind[] = [
	"5h",
	"weekly",
	"monthly",
	"unclassified",
];
const START_SOURCES: readonly StartSource[] = [
	"disclosed",
	"length",
	"nominal",
	"previous-reset",
	"redemption",
	"first-usage",
	"observed",
];
const STATUSES: readonly EntryStatus[] = ["open", "closed", "ended-early"];
const WINDOW0_REASONS: readonly Window0Reason[] = ["tracking-start", "cleared"];
const END_REASONS: readonly EndReason[] = ["detected", "redemption"];

/**
 * Per-model sums with exactly the allowlisted buckets: the five disjoint ones,
 * plus the two cache-write durations for Claude only.
 *
 * @param provider - 対象プロバイダー
 * @param value - 検証する値
 * @returns `undefined` when any bucket is missing or not a non-negative safe integer.
 */
export function sanitizeModels(
	provider: TrackedProvider,
	value: unknown,
): ModelSums | undefined {
	return sanitizeBuckets(value, provider === CACHE_WRITE_SPLIT_PROVIDER);
}

/**
 * 1 モデル分の集計から検証済みのトークン数を取り出す
 *
 * @param sums - 検証する集計オブジェクト
 * @param split - キャッシュ書き込みの内訳を残すかどうか
 * @returns 検証済みのトークン数 (不正な値があれば undefined)
 */
function sanitizeCounts(sums: Json, split: boolean): TokenCounts | undefined {
	const {
		inputTokens,
		outputTokens,
		cacheReadTokens,
		cacheWriteTokens,
		reasoningTokens,
	} = sums;
	if (
		!isCount(inputTokens) ||
		!isCount(outputTokens) ||
		!isCount(cacheReadTokens) ||
		!isCount(cacheWriteTokens) ||
		!isCount(reasoningTokens)
	) {
		return undefined;
	}
	const counts: TokenCounts = {
		inputTokens,
		outputTokens,
		cacheReadTokens,
		cacheWriteTokens,
		reasoningTokens,
	};
	if (split) {
		for (const bucket of SPLIT_BUCKETS) {
			const count = sums[bucket];
			if (count === undefined) {
				continue;
			}
			if (!isCount(count)) {
				return undefined;
			}
			counts[bucket] = count;
		}
	}
	return counts;
}

/**
 * {@link sanitizeModels} with the split buckets kept only when `split`.
 *
 * @param value - 検証する値
 * @param split - キャッシュ書き込みの内訳を残すかどうか
 * @returns 検証済みのモデル別合計、不正なら undefined
 */
export function sanitizeBuckets(
	value: unknown,
	split: boolean,
): ModelSums | undefined {
	if (!isObject(value)) {
		return undefined;
	}
	const models: ModelSums = {};
	for (const [model, sums] of Object.entries(value)) {
		if (!isObject(sums)) {
			return undefined;
		}
		const counts = sanitizeCounts(sums, split);
		if (counts === undefined) {
			return undefined;
		}
		Object.defineProperty(models, model, {
			value: counts,
			enumerable: true,
			configurable: true,
			writable: true,
		});
	}
	return models;
}

/** Keep only validated UTC dates and token counters; do not invent dates for old totals. */
function sanitizeDays(
	provider: TrackedProvider,
	value: unknown,
): DaySums | undefined {
	return sanitizeDaysWith(value, provider === CACHE_WRITE_SPLIT_PROVIDER);
}

/**
 * 日付と日ごとのモデル別合計を検証する
 *
 * @param value - 検証する値
 * @param split - キャッシュ書き込みの内訳を残すかどうか
 * @returns 検証済みの日別合計、不正なら undefined
 */
export function sanitizeDaysWith(
	value: unknown,
	split: boolean,
): DaySums | undefined {
	if (!isObject(value)) {
		return undefined;
	}
	const days: DaySums = {};
	for (const [day, models] of Object.entries(value)) {
		if (!/^\d{4}-\d{2}-\d{2}$/.test(day)) {
			return undefined;
		}
		const time = new Date(day);
		if (
			!Number.isFinite(time.getTime()) ||
			time.toISOString().slice(0, 10) !== day
		) {
			return undefined;
		}
		const sums = sanitizeBuckets(models, split);
		if (sums === undefined) {
			return undefined;
		}
		days[day] = sums;
	}
	return days;
}

/**
 * A copy of `value` holding only {@link WindowUsageEntry} keys, or
 * `undefined` when it is not a valid entry of `provider`.
 *
 * @param provider - 対象プロバイダー
 * @param value - 検証する値
 * @returns 整形したエントリ、不正なら undefined
 */
export function sanitizeEntry(
	provider: TrackedProvider,
	value: unknown,
): WindowUsageEntry | undefined {
	if (!isObject(value) || value.v !== 1 || value.provider !== provider) {
		return undefined;
	}
	if (
		typeof value.id !== "string" ||
		typeof value.account !== "string" ||
		!oneOf(value.kind, ENTRY_KINDS) ||
		!oneOf(value.startSource, START_SOURCES) ||
		!oneOf(value.status, STATUSES) ||
		!isInstant(value.countedFrom)
	) {
		return undefined;
	}
	const models = sanitizeModels(provider, value.models);
	if (models === undefined) {
		return undefined;
	}
	const days =
		value.days === undefined ? undefined : sanitizeDays(provider, value.days);
	if (value.days !== undefined && days === undefined) {
		return undefined;
	}
	const entry: WindowUsageEntry = {
		v: 1,
		id: value.id,
		provider,
		account: value.account,
		kind: value.kind,
		startSource: value.startSource,
		status: value.status,
		countedFrom: value.countedFrom,
		models,
		...(days === undefined ? {} : { days }),
	};
	const accepted = [
		copyOptional(entry, value, "window0", (field): field is Window0Reason =>
			oneOf(field, WINDOW0_REASONS),
		),
		copyOptional(entry, value, "scope", isString),
		copyOptional(entry, value, "startsAt", isInstant),
		copyOptional(entry, value, "resetsAt", isInstant),
		copyOptional(entry, value, "resetRange", isResetRange),
		copyOptional(entry, value, "endedAt", isInstant),
		copyOptional(entry, value, "endReason", (field): field is EndReason =>
			oneOf(field, END_REASONS),
		),
		copyOptional(entry, value, "lastAddedAt", isInstant),
		copyOptional(entry, value, "quotaUsedPercent", isPercent),
		copyOptional(entry, value, "quotaPeakPercent", isPercent),
		copyOptional(entry, value, "quotaObservedAt", isInstant),
	];
	if (!accepted.every(Boolean)) {
		return undefined;
	}
	if (entry.resetRange !== undefined) {
		entry.resetRange = [...entry.resetRange];
	}
	return entry;
}

/** The held sum of a series: aggregate instants and sums only. */
function sanitizeHeld(
	provider: TrackedProvider,
	value: unknown,
): SeriesState["held"] | undefined {
	if (
		!isObject(value) ||
		!isInstant(value.countedFrom) ||
		!isInstant(value.lastAddedAt)
	) {
		return undefined;
	}
	const models = sanitizeModels(provider, value.models);
	const days =
		value.days === undefined ? undefined : sanitizeDays(provider, value.days);
	if (
		models === undefined ||
		(value.days !== undefined && days === undefined)
	) {
		return undefined;
	}
	return {
		countedFrom: value.countedFrom,
		lastAddedAt: value.lastAddedAt,
		models,
		...(days === undefined ? {} : { days }),
	};
}

/** A copy of one series holding only {@link SeriesState} keys, or `undefined` when invalid. */
function sanitizeSeries(
	provider: TrackedProvider,
	value: unknown,
): SeriesState | undefined {
	if (
		!isObject(value) ||
		typeof value.key !== "string" ||
		!oneOf(value.kind, WINDOW_KINDS) ||
		typeof value.resetReported !== "boolean" ||
		typeof value.anchored !== "boolean" ||
		!Array.isArray(value.entryIds) ||
		!value.entryIds.every((id) => typeof id === "string")
	) {
		return undefined;
	}
	const series: SeriesState = {
		key: value.key,
		kind: value.kind,
		resetReported: value.resetReported,
		anchored: value.anchored,
		entryIds: [...value.entryIds],
	};
	const accepted = [
		copyOptional(series, value, "scope", isString),
		copyOptional(series, value, "lengthMs", isPositiveInstant),
		copyOptional(series, value, "lastReset", isInstant),
		copyOptional(series, value, "pendingR1", isInstant),
		copyOptional(series, value, "countFloor", isInstant),
		copyOptional(series, value, "window0", isString),
		copyOptional(series, value, "open", isString),
		copyOptional(series, value, "lastEnd", isInstant),
		copyOptional(series, value, "absent", isTrue),
		copyOptional(series, value, "turnedAway", isTrue),
	];
	if (!accepted.every(Boolean)) {
		return undefined;
	}
	if (value.held !== undefined) {
		const held = sanitizeHeld(provider, value.held);
		if (held === undefined) {
			return undefined;
		}
		series.held = held;
	}
	return series;
}

/**
 * A copy of one account's tracker state holding only {@link AccountState} keys, or `undefined` when invalid.
 *
 * @param provider - 対象プロバイダー
 * @param value - 検証する値
 * @returns 整形したアカウント状態、不正なら undefined
 */
export function sanitizeAccount(
	provider: TrackedProvider,
	value: unknown,
): AccountState | undefined {
	if (
		!isObject(value) ||
		value.provider !== provider ||
		typeof value.account !== "string" ||
		typeof value.snapshotSeen !== "boolean" ||
		!Array.isArray(value.series)
	) {
		return undefined;
	}
	if (value.pending !== undefined && typeof value.pending !== "string") {
		return undefined;
	}
	const series = value.series.map((item) => sanitizeSeries(provider, item));
	if (series.some((item) => item === undefined)) {
		return undefined;
	}
	return {
		provider,
		account: value.account,
		snapshotSeen: value.snapshotSeen,
		...(typeof value.pending === "string" ? { pending: value.pending } : {}),
		series: series as SeriesState[],
	};
}
