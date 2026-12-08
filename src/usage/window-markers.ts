import { VIEW_MARKERS, type ViewInput, type ViewMarker } from "./view-types.js";
import type { Group } from "./window-merge.js";
import type { ObservedWindow, WindowUsageEntry } from "./window-types.js";

const WINDOW0_MARKER: Readonly<
	Record<"tracking-start" | "cleared" | "pending", ViewMarker>
> = {
	"tracking-start": "window0-tracking-start",
	cleared: "window0-cleared",
	pending: "window0-pending",
};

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

/**
 * グループに付くマーカーを表示順に集める
 *
 * @param group - 対象のグループ
 * @param index - グループの位置
 * @param groups - 同じ種別のグループ一覧
 * @param input - 表示を組み立てる入力
 * @param observed - 同じ種別とスコープで最後に報告されたウィンドウ
 * @returns 表示順のマーカー
 */
export function markersOf(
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
