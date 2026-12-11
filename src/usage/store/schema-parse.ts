import type { TrackedProvider } from "../constants.js";
import { modelsOfDays } from "../schema-sums.js";
import type { OpenFile, PreTrackingTotal, UsageMeta } from "../usage-schema.js";
import { isTrackedProvider } from "../windows/window-classify.js";
import type { WindowUsageEntry } from "../windows/window-types.js";
import { isInstant, isObject } from "./schema-guards.js";
import {
	sanitizeAccount,
	sanitizeBuckets,
	sanitizeDaysWith,
	sanitizeEntry,
} from "./schema-sanitize.js";

/**
 * `pre-tracking.json` を解析する
 *
 * 有効な合計でなければ `undefined` を返す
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
 * `meta.json` を解析する
 *
 * 有効なメタデータファイルでなければ `undefined` を返す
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
 * `<provider>/open.json` を解析する
 *
 * 不正なエントリやアカウントだけを個別に除外して
 * 件数を記録するため、1 件の破損でほかのレコードが失われることはない
 *
 * @param provider - 対象プロバイダー
 * @param value - パース対象の値
 * @returns ファイル全体が開いているエントリのファイルとして無効なら `undefined`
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
 * エントリを保存する終了済みファイルの年
 *
 * `startsAt` の UTC 年を使い、なければ `countedFrom` の UTC 年を使う
 *
 * @param entry - 対象エントリ
 * @returns UTC の年
 */
export function closedYear(
	entry: Pick<WindowUsageEntry, "startsAt" | "countedFrom">,
): number {
	return new Date(entry.startsAt ?? entry.countedFrom).getUTCFullYear();
}
