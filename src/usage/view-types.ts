import type { TrackedProvider, WindowKind } from "./constants.js";
import type { PreTrackingStatus } from "./pre-tracking.js";
import type { DaySums, ModelSums } from "./usage-schema.js";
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
