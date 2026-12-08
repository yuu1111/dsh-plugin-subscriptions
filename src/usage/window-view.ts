// The Usage view model: one account's stored window
// entries presented as navigable windows, one at a time. Pure: the caller
// passes the entries, what the latest snapshot reported, the live quota
// and the tracked token totals.
//
// Presentation only: merging and de-duplication never rewrite a
// stored entry. Every user-facing text is a marker id or an `empty` id; the
// client owns the words.

import { defined } from "../core/defined.js";
import type { WindowKind } from "./constants.js";
import { RESET_MATCH_TOLERANCE_MS, type TrackedProvider } from "./constants.js";
import type { PreTrackingStatus } from "./pre-tracking.js";
import {
	combineDays,
	combineModels,
	type DaySums,
	type ModelSums,
} from "./usage-schema.js";
import type { ObservedWindow, WindowUsageEntry } from "./window-types.js";

/**
 * 表示するウィンドウの種別
 */
export type ViewKind = Exclude<WindowKind, "unclassified"> | "pending";

/**
 * 選択できるウィンドウ種別とスコープ
 */
export interface KindOption {
	kind: ViewKind;
	scope?: string;
}

/**
 * Marker ids, in display order. There is no "estimated" marker and no rolling period.
 */
export const VIEW_MARKERS = [
	"window0-tracking-start",
	"window0-cleared",
	"window0-pending",
	"since-first-observed",
	"since-tracking",
	"since-cleared",
	"ended-early",
	"ended-early-later-usage",
	"reset-not-reported",
	"boundaries-unknown",
] as const;

/**
 * ウィンドウに付く注記の識別子
 */
export type ViewMarker = (typeof VIEW_MARKERS)[number];

/**
 * 表示用に整えた 1 つの使用量ウィンドウ
 */
export interface ViewWindow {
	kind: ViewKind;
	scope?: string;
	window0: boolean;
	// Absent on Window 0.
	startsAt?: number;
	countedFrom: number;
	// `endedAt ?? resetsAt`; absent when neither is known (an open Window 0, boundaries not known yet).
	end?: number;
	resetsAt?: number;
	status: WindowUsageEntry["status"];
	// The newest window of its kind and scope.
	current: boolean;
	oldest: boolean;
	// Latest observed provider quota utilization for this window (0–100), when reported.
	quotaUsedPercent?: number;
	// Peak observed provider quota utilization during this window (0–100), when reported.
	quotaPeakPercent?: number;
	markers: ViewMarker[];
	models: ModelSums;
	// UTC day -> per-model totals inside this window only.
	days: DaySums;
	// The stored entries shown as this window; more than one when merged.
	entryIds: string[];
}

/**
 * プロバイダー全体の合計の表示状態
 */
export type ProviderTotalView =
	| { state: "stored"; models: ModelSums }
	| { state: "cleared" | "not-computed" | "unavailable" };

/**
 * 使用量の表示を組み立てる入力
 */
export interface ViewInput {
	provider: TrackedProvider;
	account: string;
	// Every stored entry of the provider: any account, open and closed, possibly one id twice.
	entries: readonly WindowUsageEntry[];
	// What the account's latest snapshot reported; `[]` before its first snapshot or when unknown.
	observed: readonly ObservedWindow[];
	trackingStartedAt: number;
	clearedAt?: number;
	preTracking: PreTrackingStatus;
}

/**
 * 表示するウィンドウの問い合わせ条件
 */
export interface ViewQuery {
	kind?: ViewKind;
	scope?: string;
	// "The window containing this instant". Omitted: the current window.
	at?: number;
}

/**
 * 1 アカウント分の使用量の表示
 */
export interface UsageView {
	provider: TrackedProvider;
	account: string;
	kinds: KindOption[];
	selected?: KindOption;
	// Absent: "no window".
	window?: ViewWindow;
	// `countedFrom` of the nearest older window; absent at the oldest.
	previousAt?: number;
	// `countedFrom` of the nearest newer window; absent at the current one.
	nextAt?: number;
	// Set only when the account has no visible window in any kind.
	empty?: "no-usage" | "cleared" | "not-observed";
	clearedAt?: number;
	trackingStartedAt: number;
	// The before-tracking block, independent of the selected window.
	providerTotal: ProviderTotalView;
}

/**
 * Every view kind, in selector order; a pending Window 0 is listed last ("Not observed yet").
 */
export const VIEW_KINDS: readonly ViewKind[] = [
	"5h",
	"weekly",
	"monthly",
	"pending",
];
const WINDOW0_MARKER: Readonly<
	Record<"tracking-start" | "cleared" | "pending", ViewMarker>
> = {
	"tracking-start": "window0-tracking-start",
	cleared: "window0-cleared",
	pending: "window0-pending",
};

/** One presented window before presentation: one stored entry, or several merged. */
interface Group {
	entries: WindowUsageEntry[];
	window0: boolean;
	countedFrom: number;
	startsAt?: number;
	resetsAt?: number;
	endedAt?: number;
	range?: [number, number];
	status: WindowUsageEntry["status"];
}

function optionKey(option: KindOption): string {
	return `${option.kind}\u0000${option.scope ?? ""}`;
}

function sameOption(
	entry: WindowUsageEntry | ObservedWindow,
	option: KindOption,
): boolean {
	return entry.kind === option.kind && entry.scope === option.scope;
}

function isWindow0(entry: WindowUsageEntry): boolean {
	return entry.window0 !== undefined || entry.kind === "pending";
}

/**
 * This account's entries a reader may show: none counted before the clear
 *, and one copy per id, the closed copy winning over a stale open one
 * left by a crash between the two writes (STORE-DEDUP).
 */
function visibleEntries(input: ViewInput): WindowUsageEntry[] {
	const byId = new Map<string, WindowUsageEntry>();
	for (const entry of input.entries) {
		if (entry.account !== input.account || entry.provider !== input.provider) {
			continue;
		}
		if (input.clearedAt !== undefined && entry.countedFrom < input.clearedAt) {
			continue;
		}
		const kept = byId.get(entry.id);
		if (
			kept === undefined ||
			(kept.status === "open" && entry.status !== "open")
		) {
			byId.set(entry.id, entry);
		}
	}
	return [...byId.values()].filter((entry) => entry.kind !== "unclassified");
}

function kindOptions(
	entries: readonly WindowUsageEntry[],
	observed: readonly ObservedWindow[],
): KindOption[] {
	const options = new Map<string, KindOption>();
	for (const { kind, scope } of [...entries, ...observed]) {
		if (kind === "unclassified") {
			continue;
		}
		const option: KindOption = scope === undefined ? { kind } : { kind, scope };
		options.set(optionKey(option), option);
	}
	return [...options.values()].sort(
		(a, b) =>
			VIEW_KINDS.indexOf(a.kind) - VIEW_KINDS.indexOf(b.kind) ||
			Number(a.scope !== undefined) - Number(b.scope !== undefined) ||
			(a.scope ?? "").localeCompare(b.scope ?? ""),
	);
}

function groupOf(entry: WindowUsageEntry): Group {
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

function maxDefined(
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

/** C2 merge on read: earliest start and `countedFrom`, latest reset and end, open wins. */
function merge(a: Group, b: Group): Group {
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
interface MergeRule {
	interval: (group: Group) => [number, number] | undefined;
	// Inclusive for real windows; Window 0 intervals must strictly overlap.
	touches: (gap: number) => boolean;
}

/** Real windows merge when their reset ranges are within the tolerance, inclusive; one with no reset never merges. */
const REAL_MERGE: MergeRule = {
	interval: (group) => group.range,
	touches: (gap) => gap <= RESET_MATCH_TOLERANCE_MS,
};

/** Window 0 entries merge when `[countedFrom, endedAt)` overlap; an open one has no end. */
const WINDOW0_MERGE: MergeRule = {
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
 */
function mergeAll(groups: Group[], rule: MergeRule): Group[] {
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

function endOf(group: Group): number | undefined {
	return group.endedAt ?? group.resetsAt;
}

/**
 * Windows that start counting at the same instant are presented as one
 *. A window is
 * addressed by an instant, so two windows sharing `countedFrom` could
 * not both be reached and Previous would loop. The groups are sorted by
 * `countedFrom`, so equal starts are adjacent.
 */
function mergeSameStart(sorted: readonly Group[]): Group[] {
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

/** The windows of one kind and scope, oldest first. */
function windowsOf(
	entries: readonly WindowUsageEntry[],
	option: KindOption,
): Group[] {
	const groups = entries
		.filter((entry) => sameOption(entry, option))
		.map(groupOf);
	return mergeSameStart(
		[
			...mergeAll(
				groups.filter((group) => group.window0),
				WINDOW0_MERGE,
			),
			...mergeAll(
				groups.filter((group) => !group.window0),
				REAL_MERGE,
			),
		].sort(
			(a, b) =>
				a.countedFrom - b.countedFrom ||
				(endOf(a) ?? Number.POSITIVE_INFINITY) -
					(endOf(b) ?? Number.POSITIVE_INFINITY),
		),
	);
}

/** `[countedFrom, end)`; a zero-length window still answers for its own instant, so it stays reachable. */
function contains(group: Group, at: number): boolean {
	const end = endOf(group) ?? Number.POSITIVE_INFINITY;
	return (
		group.countedFrom <= at &&
		(at < end || (at === group.countedFrom && end === group.countedFrom))
	);
}

/**
 * ウィンドウ 0 のマーカーを返す
 *
 * @param first - グループの先頭エントリ
 * @returns ウィンドウ 0 のマーカー
 */
function window0MarkerOf(first: WindowUsageEntry | undefined): ViewMarker {
	if (first?.window0 === "cleared") {
		return WINDOW0_MARKER.cleared;
	}
	if (first?.kind === "pending") {
		return WINDOW0_MARKER.pending;
	}
	return WINDOW0_MARKER["tracking-start"];
}

/**
 * 実ウィンドウに付くマーカーを集める
 *
 * @param group - 対象のグループ
 * @param index - グループの位置
 * @param groups - 同じ種別のグループ一覧
 * @param input - 表示を組み立てる入力
 * @returns 実ウィンドウのマーカー
 */
function realWindowMarkers(
	group: Group,
	index: number,
	groups: readonly Group[],
	input: ViewInput,
): ViewMarker[] {
	const markers: ViewMarker[] = [];
	// The first real window after a Window 0 counts from the anchoring observation, not its start (W0-NO-SPLIT).
	if (
		groups.findIndex((candidate) => !candidate.window0) === index &&
		groups.some((candidate) => candidate.window0)
	) {
		markers.push("since-first-observed");
	}
	const startedEarlier =
		group.startsAt !== undefined && group.startsAt < group.countedFrom;
	if (startedEarlier && group.countedFrom === input.trackingStartedAt) {
		markers.push("since-tracking");
	}
	if (startedEarlier && group.countedFrom === input.clearedAt) {
		markers.push("since-cleared");
	}
	if (group.resetsAt === undefined) {
		markers.push("boundaries-unknown");
	}
	return markers;
}

function markersOf(
	group: Group,
	index: number,
	groups: readonly Group[],
	input: ViewInput,
	observed: ObservedWindow | undefined,
): ViewMarker[] {
	// After a clear the first Window 0 reads "since history was cleared" even before the kind is known;
	// otherwise a pending Window 0 has the not-observed label.
	const markers = new Set<ViewMarker>(
		group.window0
			? [window0MarkerOf(group.entries[0])]
			: realWindowMarkers(group, index, groups, input),
	);
	if (group.status === "ended-early") {
		markers.add("ended-early");
		if (group.entries.some((entry) => entry.endReason === "detected")) {
			markers.add("ended-early-later-usage");
		}
	}
	if (index === groups.length - 1 && observed?.resetReported === false) {
		markers.add("reset-not-reported");
	}
	return VIEW_MARKERS.filter((marker) => markers.has(marker));
}

function mergedQuota(entries: readonly WindowUsageEntry[]): {
	quotaUsedPercent?: number;
	quotaPeakPercent?: number;
} {
	let peak: number | undefined;
	let latestPct: number | undefined;
	let latestObs = Number.NEGATIVE_INFINITY;
	for (const entry of entries) {
		if (entry.quotaPeakPercent !== undefined) {
			peak = maxDefined(peak, entry.quotaPeakPercent);
		}
		if (entry.quotaUsedPercent !== undefined) {
			peak = maxDefined(peak, entry.quotaUsedPercent);
			const obs =
				entry.quotaObservedAt ?? entry.lastAddedAt ?? entry.countedFrom;
			if (latestPct === undefined || obs >= latestObs) {
				latestPct = entry.quotaUsedPercent;
				latestObs = obs;
			}
		}
	}
	return {
		...(latestPct === undefined ? {} : { quotaUsedPercent: latestPct }),
		...(peak === undefined ? {} : { quotaPeakPercent: peak }),
	};
}

function presentWindow(
	group: Group,
	index: number,
	groups: readonly Group[],
	option: KindOption,
	input: ViewInput,
): ViewWindow {
	const current = index === groups.length - 1;
	const end = endOf(group);
	const models = group.entries.reduce(
		(sum, entry) => combineModels(sum, entry.models),
		{},
	);
	const quota = mergedQuota(group.entries);
	return {
		...option,
		window0: group.window0,
		...(group.window0 || group.startsAt === undefined
			? {}
			: { startsAt: group.startsAt }),
		countedFrom: group.countedFrom,
		...(end === undefined ? {} : { end }),
		...(group.resetsAt === undefined ? {} : { resetsAt: group.resetsAt }),
		status: group.status,
		current,
		oldest: index === 0,
		...quota,
		markers: markersOf(
			group,
			index,
			groups,
			input,
			input.observed.find((window) => sameOption(window, option)),
		),
		models,
		days: group.entries.reduce(
			(sum, entry) => combineDays(sum, entry.days),
			{},
		),
		entryIds: group.entries.map((entry) => entry.id),
	};
}

function providerTotal(input: ViewInput): ProviderTotalView {
	const status = input.preTracking;
	if (status.state !== "stored") {
		return { state: status.state };
	}
	return { state: "stored", models: status.total.models };
}

function emptyState(input: ViewInput): UsageView["empty"] {
	if (input.clearedAt !== undefined) {
		return "cleared";
	}
	if (
		input.observed.length > 0 &&
		input.observed.every((window) => window.kind === "unclassified")
	) {
		return "not-observed";
	}
	return "no-usage";
}

/**
 * 問い合わせに対して表示する種別を選ぶ
 *
 * @param query - 表示するウィンドウの条件
 * @param kinds - 表示できる種別
 * @param byOption - 種別ごとのグループ一覧
 * @param input - 表示を組み立てる入力
 * @param pendingTransition - pending から報告済みの種別への遷移中か
 * @returns 選んだ種別、なければ undefined
 */
function selectOption(
	query: ViewQuery,
	kinds: readonly KindOption[],
	byOption: ReadonlyMap<string, Group[]>,
	input: ViewInput,
	pendingTransition: boolean,
): KindOption | undefined {
	if (query.kind !== undefined && !pendingTransition) {
		return {
			kind: query.kind,
			...(query.scope === undefined ? {} : { scope: query.scope }),
		};
	}
	const newlyReported = pendingTransition
		? kinds.find((option) =>
				input.observed.some((window) => sameOption(window, option)),
			)
		: undefined;
	return (
		newlyReported ??
		kinds.find(
			(option) => (byOption.get(optionKey(option))?.length ?? 0) > 0,
		) ??
		kinds[0]
	);
}

/**
 * 指定した時刻を含むウィンドウの位置を返す
 *
 * @param groups - 選んだ種別のグループ一覧
 * @param at - 時刻、省略時は現在のウィンドウ
 * @param pendingTransition - pending から報告済みの種別への遷移中か
 * @returns グループの位置、見つからなければ -1
 */
function windowIndexAt(
	groups: readonly Group[],
	at: number | undefined,
	pendingTransition: boolean,
): number {
	if (at === undefined || pendingTransition) {
		return groups.length - 1;
	}
	return groups.findLastIndex((group) => contains(group, at));
}

/**
 * Build the view of one account for one query: the kinds it can
 * show, the selected window with markers and token totals, and the navigation
 * facts. Without a query it is the default view: the current window of the
 * first kind that has one.
 *
 * @param input - 表示を組み立てる入力
 * @param query - 表示するウィンドウの条件
 * @returns 使用量の表示
 */
export function buildUsageView(
	input: ViewInput,
	query: ViewQuery = {},
): UsageView {
	const entries = visibleEntries(input);
	const kinds = kindOptions(entries, input.observed);
	const byOption = new Map(
		kinds.map((option) => [optionKey(option), windowsOf(entries, option)]),
	);
	// The first snapshot may reclassify the formerly pending window between
	// reads. Only that transient selection can follow the new reported kind.
	const pendingTransition =
		query.kind === "pending" &&
		query.scope === undefined &&
		!kinds.some((option) => option.kind === "pending");
	const selected = selectOption(
		query,
		kinds,
		byOption,
		input,
		pendingTransition,
	);
	const groups =
		selected === undefined ? [] : (byOption.get(optionKey(selected)) ?? []);
	const index = windowIndexAt(groups, query.at, pendingTransition);
	const group = index < 0 ? undefined : groups[index];
	const previous = index <= 0 ? undefined : groups[index - 1];
	const next = group === undefined ? undefined : groups[index + 1];
	const anyWindow = [...byOption.values()].some(
		(windows) => windows.length > 0,
	);
	const empty = anyWindow ? undefined : emptyState(input);
	return {
		provider: input.provider,
		account: input.account,
		kinds,
		...(selected === undefined ? {} : { selected }),
		...(group === undefined
			? {}
			: {
					window: presentWindow(
						group,
						index,
						groups,
						defined(selected, "selected is missing"),
						input,
					),
				}),
		...(previous === undefined ? {} : { previousAt: previous.countedFrom }),
		...(next === undefined ? {} : { nextAt: next.countedFrom }),
		...(empty === undefined ? {} : { empty }),
		...(input.clearedAt === undefined ? {} : { clearedAt: input.clearedAt }),
		trackingStartedAt: input.trackingStartedAt,
		providerTotal: providerTotal(input),
	};
}

/**
 * Every merged window (current and historical) for every reported or stored
 * (kind, scope) of one account. Reuses {@link windowsOf} and {@link presentWindow}
 * so each returned cycle has exact deduped totals, markers, and quota %.
 *
 * @param input - 表示を組み立てる入力
 * @returns 全ウィンドウの一覧
 */
export function allWindowsOf(input: ViewInput): ViewWindow[] {
	const entries = visibleEntries(input);
	const kinds = kindOptions(entries, input.observed);
	const result: ViewWindow[] = [];
	for (const option of kinds) {
		const groups = windowsOf(entries, option);
		for (let i = 0; i < groups.length; i++) {
			result.push(
				presentWindow(
					defined(groups[i], "groups[i] is missing"),
					i,
					groups,
					option,
					input,
				),
			);
		}
	}
	return result;
}
