import { RESET_MATCH_TOLERANCE_MS } from "./constants.js";
import type { WindowUsageEntry } from "./window-types.js";

/**
 * One presented window before presentation: one stored entry, or several merged.
 */
export interface Group {
	entries: WindowUsageEntry[];
	window0: boolean;
	countedFrom: number;
	startsAt?: number;
	resetsAt?: number;
	endedAt?: number;
	range?: [number, number];
	status: WindowUsageEntry["status"];
}

function isWindow0(entry: WindowUsageEntry): boolean {
	return entry.window0 !== undefined || entry.kind === "pending";
}

/**
 * 保存されたエントリ 1 件から表示前のグループを作る
 *
 * @param entry - 保存されたエントリ
 * @returns 1 件だけを含むグループ
 */
export function groupOf(entry: WindowUsageEntry): Group {
	return {
		entries: [entry],
		window0: isWindow0(entry),
		countedFrom: entry.countedFrom,
		...(entry.startsAt === undefined ? {} : { startsAt: entry.startsAt }),
		...(entry.resetsAt === undefined ? {} : { resetsAt: entry.resetsAt }),
		...(entry.endedAt === undefined ? {} : { endedAt: entry.endedAt }),
		...resetRangeOf(entry),
		status: entry.status,
	};
}

function resetRangeOf(entry: WindowUsageEntry): { range?: [number, number] } {
	if (entry.resetRange !== undefined) {
		return { range: [...entry.resetRange] };
	}
	return entry.resetsAt === undefined
		? {}
		: { range: [entry.resetsAt, entry.resetsAt] };
}

/**
 * 未定義を無視して 2 つの値から一方を選ぶ
 *
 * @param a - 一方の値
 * @param b - 他方の値
 * @param pick - 両方が定義されているときの選択関数
 * @returns 選んだ値、両方が未定義なら undefined
 */
function pickDefined(
	a: number | undefined,
	b: number | undefined,
	pick: (x: number, y: number) => number,
): number | undefined {
	if (a === undefined) {
		return b;
	}
	if (b === undefined) {
		return a;
	}
	return pick(a, b);
}

function minDefined(
	a: number | undefined,
	b: number | undefined,
): number | undefined {
	return pickDefined(a, b, Math.min);
}

/**
 * 未定義を無視して 2 つの値の大きい方を返す
 *
 * @param a - 一方の値
 * @param b - 他方の値
 * @returns 大きい方の値、両方が未定義なら undefined
 */
export function maxDefined(
	a: number | undefined,
	b: number | undefined,
): number | undefined {
	return pickDefined(a, b, Math.max);
}

/**
 * 2 つのグループの状態を統合する
 *
 * @param a - 一方のグループ
 * @param b - 他方のグループ
 * @returns open、ended-early、closed の順に優先した状態
 */
function mergedStatus(a: Group, b: Group): Group["status"] {
	if (a.status === "open" || b.status === "open") {
		return "open";
	}
	if (a.status === "ended-early" || b.status === "ended-early") {
		return "ended-early";
	}
	return "closed";
}

/**
 * C2 merge on read: earliest start and `countedFrom`, latest reset and end, open wins.
 *
 * @param a - 一方のグループ
 * @param b - 他方のグループ
 * @returns 統合したグループ
 */
export function merge(a: Group, b: Group): Group {
	const startsAt = minDefined(a.startsAt, b.startsAt);
	const resetsAt = maxDefined(a.resetsAt, b.resetsAt);
	const endedAt = maxDefined(a.endedAt, b.endedAt);
	const range =
		a.range === undefined || b.range === undefined
			? (a.range ?? b.range)
			: ([
					Math.min(a.range[0], b.range[0]),
					Math.max(a.range[1], b.range[1]),
				] as [number, number]);
	const status = mergedStatus(a, b);
	// Only a merge of Window 0 entries is a Window 0; a zero-length Window 0 joined to the real window starting at its instant is real (V-SAME-START).
	const window0 = a.window0 && b.window0;
	return {
		entries: [...a.entries, ...b.entries],
		window0,
		countedFrom: Math.min(a.countedFrom, b.countedFrom),
		...(startsAt === undefined ? {} : { startsAt }),
		...(resetsAt === undefined ? {} : { resetsAt }),
		// An open Window 0 has no end yet, so a merge with one is still open-ended.
		...(endedAt === undefined || (window0 && status === "open")
			? {}
			: { endedAt }),
		...(range === undefined ? {} : { range }),
		status,
	};
}

/**
 * One way to merge a list of windows as intervals: each group's interval,
 * and the largest gap at which two intervals still merge.
 */
export interface MergeRule {
	interval: (group: Group) => [number, number] | undefined;
	// Inclusive for real windows; Window 0 intervals must strictly overlap.
	touches: (gap: number) => boolean;
}

/**
 * Real windows merge when their reset ranges are within the tolerance, inclusive; one with no reset never merges.
 */
export const REAL_MERGE: MergeRule = {
	interval: (group) => group.range,
	touches: (gap) => gap <= RESET_MATCH_TOLERANCE_MS,
};

/**
 * Window 0 entries merge when `[countedFrom, endedAt)` overlap; an open one has no end.
 */
export const WINDOW0_MERGE: MergeRule = {
	interval: (group) => [
		group.countedFrom,
		group.status === "open"
			? Number.POSITIVE_INFINITY
			: (group.endedAt ?? Number.POSITIVE_INFINITY),
	],
	touches: (gap) => gap < 0,
};

/**
 * Merge overlapping intervals transitively in one sweep over the groups
 * sorted by interval start: O(n log n), so years of stored windows stay
 * cheap to present on every read.
 *
 * @param groups - 統合するグループ
 * @param rule - 区間の取り方と統合する間隔の規則
 * @returns 統合したグループ
 */
export function mergeAll(groups: Group[], rule: MergeRule): Group[] {
	const result: Group[] = [];
	const sweep = groups
		.flatMap((group) => {
			const interval = rule.interval(group);
			return interval === undefined ? [] : [{ group, interval }];
		})
		.sort((a, b) => a.interval[0] - b.interval[0]);
	let current: Group | undefined;
	let currentEnd = Number.NEGATIVE_INFINITY;
	for (const {
		group,
		interval: [start, end],
	} of sweep) {
		if (current !== undefined && rule.touches(start - currentEnd)) {
			current = merge(current, group);
			currentEnd = Math.max(currentEnd, end);
			continue;
		}
		if (current !== undefined) {
			result.push(current);
		}
		current = group;
		currentEnd = end;
	}
	if (current !== undefined) {
		result.push(current);
	}
	return [
		...result,
		...groups.filter((group) => rule.interval(group) === undefined),
	];
}

/**
 * グループの終了時刻を返す
 *
 * @param group - 対象のグループ
 * @returns 終了時刻、なければリセット時刻
 */
export function endOf(group: Group): number | undefined {
	return group.endedAt ?? group.resetsAt;
}

/**
 * Windows that start counting at the same instant are presented as one
 *. A window is
 * addressed by an instant, so two windows sharing `countedFrom` could
 * not both be reached and Previous would loop. The groups are sorted by
 * `countedFrom`, so equal starts are adjacent.
 *
 * @param sorted - `countedFrom` で並べたグループ
 * @returns 開始が同じグループを統合した一覧
 */
export function mergeSameStart(sorted: readonly Group[]): Group[] {
	const result: Group[] = [];
	for (const group of sorted) {
		const last = result.at(-1);
		if (last !== undefined && last.countedFrom === group.countedFrom) {
			result[result.length - 1] = merge(last, group);
		} else {
			result.push(group);
		}
	}
	return result;
}
