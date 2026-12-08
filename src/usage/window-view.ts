// The Usage view model: one account's stored window
// entries presented as navigable windows, one at a time. Pure: the caller
// passes the entries, what the latest snapshot reported, the live quota
// and the tracked token totals.
//
// Presentation only: merging and de-duplication never rewrite a
// stored entry. Every user-facing text is a marker id or an `empty` id; the
// client owns the words.

import { defined } from "../core/defined.js";
import { combineDays, combineModels } from "./schema-sums.js";
import {
	type KindOption,
	type ProviderTotalView,
	type UsageView,
	VIEW_KINDS,
	type ViewInput,
	type ViewQuery,
	type ViewWindow,
} from "./view-types.js";
import { markersOf } from "./window-markers.js";
import {
	endOf,
	type Group,
	groupOf,
	maxDefined,
	mergeAll,
	mergeSameStart,
	REAL_MERGE,
	WINDOW0_MERGE,
} from "./window-merge.js";
import type { ObservedWindow, WindowUsageEntry } from "./window-types.js";

function optionKey(option: KindOption): string {
	return `${option.kind}\u0000${option.scope ?? ""}`;
}

function sameOption(
	entry: WindowUsageEntry | ObservedWindow,
	option: KindOption,
): boolean {
	return entry.kind === option.kind && entry.scope === option.scope;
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
