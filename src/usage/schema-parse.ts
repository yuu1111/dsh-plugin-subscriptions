import type { TrackedProvider } from "./constants.js";
import { isInstant, isObject } from "./schema-guards.js";
import {
	sanitizeAccount,
	sanitizeBuckets,
	sanitizeDaysWith,
	sanitizeEntry,
} from "./schema-sanitize.js";
import { modelsOfDays } from "./schema-sums.js";
import type { OpenFile, PreTrackingTotal, UsageMeta } from "./usage-schema.js";
import { isTrackedProvider } from "./window-classify.js";
import type { WindowUsageEntry } from "./window-types.js";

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
