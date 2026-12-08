import { parseJsonText } from "../core/json-text.js";
import { parseClosed } from "./closed-lines.js";
import { type TrackedProvider, USAGE_FILES } from "./constants.js";
import type { PreTrackingStatus } from "./pre-tracking.js";
import { parseOpenFile } from "./schema-parse.js";
import { errorCode } from "./usage-files.js";
import type { WindowUsageEntry } from "./window-types.js";

/**
 * What a clear would remove.
 */
export interface StoredSummary {
	// Accounts with visible stored history.
	accounts: number;
	// Earliest `countedFrom` of the stored windows; absent when nothing is stored.
	from?: number;

	// Latest end of the stored windows, each ending as §3.5 defines it:
	// `endedAt`, else its reset (also for an open window, so this can lie in
	// the future), else its last counted request; absent when nothing is stored.
	to?: number;
	// A non-empty before-tracking total is stored; listed as "earlier history" without dates.
	earlierHistory: boolean;
}

/**
 * Stands in for an error with no plain code.
 */
const NO_ERROR_CODE = "no error code";

/**
 * 使用量サービスが結果に載せるエラー文言の生成関数
 */
export const SERVICE_ERRORS = {
	disposed: "the usage service was disposed",
	inactive: "usage tracking is not active",
	openInvalid: (path: string) =>
		`${path}: not a valid open-entries file; its entries were skipped`,
	openDropped: (path: string, count: number) =>
		`${path}: ${count} invalid record(s) skipped`,
	closedLine: (path: string, line: number) =>
		`${path} line ${line}: not a valid entry; skipped`,
	preTrackingInvalid: (path: string) =>
		`${path}: not a valid total; earlier history shows as not computed`,
	// Only a code, never the error's message: Node file errors quote absolute paths (SVC-ERRORS).
	unreadable: (path: string, error: unknown) =>
		`${path}: could not be read (${errorCode(error) ?? NO_ERROR_CODE})`,
	clearIncomplete: (label: string, error: unknown) =>
		`${label}: usage history could not be fully cleared (${errorCode(error) ?? NO_ERROR_CODE}); the cut-off holds and the removal is retried`,
	clearNotRecorded: (provider: string) =>
		`the clear of ${provider} was not recorded`,
} as const;

/**
 * One file's parsed content, valid while its stat key is unchanged.
 */
export interface CachedFile {
	key: string;
	entries: WindowUsageEntry[];
	errors: string[];
}

/**
 * Compute clear-confirmation summary from already-loaded entries without spread stack limits.
 *
 * @param all - 読み込み済みの全エントリ
 * @param total - 追跡開始前の合計
 * @param clearedAt - 直近の削除時刻
 * @returns 削除確認用の概要
 */
export function summarizeStored(
	all: readonly WindowUsageEntry[],
	total: PreTrackingStatus,
	clearedAt?: number,
): StoredSummary {
	const cutoff = clearedAt ?? Number.NEGATIVE_INFINITY;
	const accounts = new Set<string>();
	let from = Number.POSITIVE_INFINITY;
	let to = Number.NEGATIVE_INFINITY;
	let count = 0;
	for (const entry of all) {
		if (entry.countedFrom < cutoff) {
			continue;
		}
		count++;
		accounts.add(entry.account);
		if (entry.countedFrom < from) {
			from = entry.countedFrom;
		}
		const end =
			entry.endedAt ?? entry.resetsAt ?? entry.lastAddedAt ?? entry.countedFrom;
		if (end > to) {
			to = end;
		}
	}
	return {
		accounts: accounts.size,
		...(count === 0 ? {} : { from, to }),
		// An empty stored total has nothing to remove.
		earlierHistory:
			total.state === "stored" && Object.keys(total.total.models).length > 0,
	};
}

/**
 * 保存済みのコピーの方が新しい観測かを返す
 *
 * @param entry - このプロセスのメモリ上のエントリ
 * @param copy - 保存済みのコピー
 * @returns コピーの割合と観測時刻を採用すべきなら true
 */
function storedQuotaIsNewer(
	entry: WindowUsageEntry,
	copy: WindowUsageEntry,
): boolean {
	if (copy.quotaUsedPercent === undefined) {
		return false;
	}
	if (entry.quotaUsedPercent === undefined) {
		return true;
	}
	return (
		copy.quotaObservedAt !== undefined &&
		(entry.quotaObservedAt === undefined ||
			copy.quotaObservedAt > entry.quotaObservedAt)
	);
}

/**
 * メモリ上のエントリに保存済みのコピーの合計と割合を取り込む
 *
 * @param entry - このプロセスのメモリ上のエントリ
 * @param copy - 保存済みのコピー
 * @returns 取り込んだエントリ
 */
export function mergeStoredCopy(
	entry: WindowUsageEntry,
	copy: WindowUsageEntry,
): WindowUsageEntry {
	const peaks = [
		entry.quotaPeakPercent,
		entry.quotaUsedPercent,
		copy.quotaPeakPercent,
		copy.quotaUsedPercent,
	].filter((v): v is number => v !== undefined);
	const quotaPeakPercent = peaks.length === 0 ? undefined : Math.max(...peaks);
	const newer = storedQuotaIsNewer(entry, copy);
	const quotaUsedPercent = newer
		? copy.quotaUsedPercent
		: entry.quotaUsedPercent;
	const quotaObservedAt = newer ? copy.quotaObservedAt : entry.quotaObservedAt;
	return {
		...entry,
		models: copy.models,
		...(copy.days === undefined ? {} : { days: copy.days }),
		...(quotaUsedPercent === undefined ? {} : { quotaUsedPercent }),
		...(quotaPeakPercent === undefined ? {} : { quotaPeakPercent }),
		...(quotaObservedAt === undefined ? {} : { quotaObservedAt }),
	};
}

/**
 * 使用量ファイルの名前が閉じたウィンドウのファイルかを判定する
 *
 * @param name - ファイル名
 * @returns 閉じたウィンドウのファイルなら true
 */
export function isClosedFile(name: string): boolean {
	return (
		name.startsWith(USAGE_FILES.closedPrefix) &&
		name.endsWith(USAGE_FILES.closedSuffix)
	);
}

/**
 * `open.json` の内容を解析する
 *
 * @param provider - 対象プロバイダー
 * @param path - 表示用のファイルパス
 * @param text - ファイルの内容
 * @returns エントリとエラー
 */
export function parseOpen(
	provider: TrackedProvider,
	path: string,
	text: string,
): Omit<CachedFile, "key"> {
	let parsed: ReturnType<typeof parseOpenFile>;
	try {
		parsed = parseOpenFile(provider, parseJsonText(text));
	} catch {
		parsed = undefined;
	}
	if (parsed === undefined) {
		return { entries: [], errors: [SERVICE_ERRORS.openInvalid(path)] };
	}
	return {
		entries: parsed.file.entries,
		errors:
			parsed.dropped > 0
				? [SERVICE_ERRORS.openDropped(path, parsed.dropped)]
				: [],
	};
}

/**
 * 閉じたウィンドウのファイルの内容を解析する
 *
 * @param provider - 対象プロバイダー
 * @param path - 表示用のファイルパス
 * @param text - ファイルの内容
 * @returns エントリとエラー
 */
export function parseClosedFile(
	provider: TrackedProvider,
	path: string,
	text: string,
): Omit<CachedFile, "key"> {
	const lines = parseClosed(provider, text);
	return {
		entries: lines.flatMap((line) =>
			line.entry === undefined ? [] : [line.entry],
		),
		errors: lines.flatMap((line) =>
			line.entry === undefined
				? [SERVICE_ERRORS.closedLine(path, line.line ?? 0)]
				: [],
		),
	};
}
