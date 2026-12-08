// The on-disk shapes of the usage store and their allowlist. Pure: parsing, validation and sum arithmetic only.
//
// Every entry is rebuilt from named keys before it is written, and every
// loaded value is validated, so a field the schema does not name (a prompt,
// a token, a per-request time) can never reach a file, and a damaged file
// cannot feed the tracker malformed state.

import type { WindowKind } from "./constants.js";
import {
	CACHE_WRITE_SPLIT_PROVIDER,
	type TrackedProvider,
} from "./constants.js";
import { isTrackedProvider } from "./window-classify.js";
import {
	type AccountState,
	type EntryKind,
	REQUIRED_BUCKETS,
	type SeriesState,
	SPLIT_BUCKETS,
	type StartSource,
	type TokenCounts,
	type WindowUsageEntry,
} from "./window-types.js";

export type { TrackedProvider } from "./constants.js";

/**
 * Per-model sums of one entry.
 */
export type ModelSums = Record<string, TokenCounts>;

/**
 * UTC 日ごとのモデル別合計
 */
export type DaySums = Record<string, ModelSums>;

/**
 * `meta.json`.
 */
export interface UsageMeta {
	v: 1;
	trackingStartedAt: number;
	clearedAt: Partial<Record<TrackedProvider, number>>;
}

/**
 * `<provider>/open.json`: open entries plus the tracker's window state of the provider's accounts.
 */
export interface OpenFile {
	v: 1;

	// The provider's `clearedAt` its writer knew. Window state written before
	// a clear would re-open windows from snapshots taken before it,
	// so the purge drops `accounts` unless this matches the clear.
	clearedAt?: number;
	entries: WindowUsageEntry[];
	accounts: AccountState[];
}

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

type Json = Record<string, unknown>;

function isObject(value: unknown): value is Json {
	return value !== null && typeof value === "object" && !Array.isArray(value);
}

function isInstant(value: unknown): value is number {
	return typeof value === "number" && Number.isFinite(value);
}

function isCount(value: unknown): value is number {
	return typeof value === "number" && Number.isSafeInteger(value) && value >= 0;
}

function isString(value: unknown): value is string {
	return typeof value === "string";
}

function isTrue(value: unknown): value is true {
	return value === true;
}

function isPositiveInstant(value: unknown): value is number {
	return isInstant(value) && value > 0;
}

function isPercent(value: unknown): value is number {
	return (
		typeof value === "number" &&
		Number.isFinite(value) &&
		value >= 0 &&
		value <= 100
	);
}

function oneOf<T extends string>(
	value: unknown,
	allowed: readonly T[],
): value is T {
	return allowed.some((item) => item === value);
}

/** Copy `key` from `from` when present and `valid`; `false` when present but invalid. */
function copyOptional<T extends object, K extends keyof T & string>(
	to: T,
	from: Json,
	key: K,
	valid: (value: unknown) => value is NonNullable<T[K]>,
): boolean {
	const field = from[key];
	if (field === undefined) {
		return true;
	}
	if (!valid(field)) {
		return false;
	}
	to[key] = field;
	return true;
}

function isResetRange(value: unknown): value is [number, number] {
	return (
		Array.isArray(value) &&
		value.length === 2 &&
		isInstant(value[0]) &&
		isInstant(value[1])
	);
}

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

/** {@link sanitizeModels} with the split buckets kept only when `split`. */
function sanitizeBuckets(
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

function sanitizeDaysWith(value: unknown, split: boolean): DaySums | undefined {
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
 * `<provider>/pre-tracking.json`: one provider's usage from before
 * `trackingStartedAt`, per UTC day and model. It holds the disjoint buckets
 * only: DSH logs never record the cache-write duration, so there is no
 * split, Claude included, and no account or session.
 *
 * A version 2 file stores only `days`; `models` is their sum, derived on read
 * so the two can never disagree. A version 1 file (one total per model, no
 * days) still reads, so its earlier-history total stays visible, and the scan
 * runs again to fill in the days.
 */
export interface PreTrackingTotal {
	v: 1 | 2;
	// The tracking start this total was folded up to (exclusive).
	trackingStartedAt: number;
	// UTC day sums. Empty for a version 1 total, which stored only `models`.
	days: DaySums;
	// The provider's sums per model.
	models: ModelSums;
}

/**
 * Parse `pre-tracking.json`; `undefined` when it is not a valid total.
 *
 * @param value - パース対象の値
 * @returns パースした合計、不正なら undefined
 */
export function parsePreTracking(value: unknown): PreTrackingTotal | undefined {
	if (!isObject(value) || !isInstant(value.trackingStartedAt)) {
		return undefined;
	}
	if (value.v === 1) {
		const models = sanitizeBuckets(value.models, false);
		return models === undefined
			? undefined
			: { v: 1, trackingStartedAt: value.trackingStartedAt, days: {}, models };
	}
	if (value.v !== 2) {
		return undefined;
	}
	const days = sanitizeDaysWith(value.days, false);
	return days === undefined
		? undefined
		: {
				v: 2,
				trackingStartedAt: value.trackingStartedAt,
				days,
				models: modelsOfDays(days),
			};
}

/**
 * Parse `meta.json`; `undefined` when it is not a valid meta file.
 *
 * @param value - パース対象の値
 * @returns パースしたメタ情報、不正なら undefined
 */
export function parseMeta(value: unknown): UsageMeta | undefined {
	if (
		!isObject(value) ||
		value.v !== 1 ||
		!isInstant(value.trackingStartedAt) ||
		!isObject(value.clearedAt)
	) {
		return undefined;
	}
	const clearedAt: Partial<Record<TrackedProvider, number>> = {};
	for (const [provider, at] of Object.entries(value.clearedAt)) {
		if (!isTrackedProvider(provider) || !isInstant(at)) {
			return undefined;
		}
		clearedAt[provider] = at;
	}
	return { v: 1, trackingStartedAt: value.trackingStartedAt, clearedAt };
}

/**
 * Parse `<provider>/open.json`. Invalid entries and accounts are dropped one
 * by one, with their count, so one damaged record does not cost the others.
 *
 * @param provider - 対象プロバイダー
 * @param value - パース対象の値
 * @returns `undefined` when the file as a whole is not an open file.
 */
export function parseOpenFile(
	provider: TrackedProvider,
	value: unknown,
): { file: OpenFile; dropped: number } | undefined {
	if (!isObject(value) || value.v !== 1 || !Array.isArray(value.entries)) {
		return undefined;
	}
	const rawAccounts = Array.isArray(value.accounts) ? value.accounts : [];
	const entries = value.entries.map((item) => sanitizeEntry(provider, item));
	const accounts = rawAccounts.map((item) => sanitizeAccount(provider, item));
	const valid = <T>(item: T | undefined): item is T => item !== undefined;
	return {
		file: {
			v: 1,
			...(isInstant(value.clearedAt) ? { clearedAt: value.clearedAt } : {}),
			entries: entries.filter(valid),
			accounts: accounts.filter(valid),
		},
		dropped:
			entries.length +
			accounts.length -
			entries.filter(valid).length -
			accounts.filter(valid).length,
	};
}

/**
 * The closed-file year of an entry: the UTC year of `startsAt`, else of `countedFrom`.
 *
 * @param entry - 対象エントリ
 * @returns UTC の年
 */
export function closedYear(
	entry: Pick<WindowUsageEntry, "startsAt" | "countedFrom">,
): number {
	return new Date(entry.startsAt ?? entry.countedFrom).getUTCFullYear();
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
