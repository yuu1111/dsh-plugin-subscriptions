import type { TrackedProvider, WindowKind } from "../constants.js";
import type { PreTrackingStatus } from "../tracking/pre-tracking.js";
import type { DaySums, ModelSums } from "../usage-schema.js";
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
 * 表示順に並べたマーカー ID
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
	startsAt?: number;
	countedFrom: number;
	end?: number;
	resetsAt?: number;
	status: WindowUsageEntry["status"];
	current: boolean;
	oldest: boolean;
	quotaUsedPercent?: number;
	quotaPeakPercent?: number;
	markers: ViewMarker[];
	models: ModelSums;
	days: DaySums;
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
	entries: readonly WindowUsageEntry[];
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
	window?: ViewWindow;
	previousAt?: number;
	nextAt?: number;
	empty?: "no-usage" | "cleared" | "not-observed";
	clearedAt?: number;
	trackingStartedAt: number;
	providerTotal: ProviderTotalView;
}

/**
 * セレクターの順に並べた全表示種別
 */
export const VIEW_KINDS: readonly ViewKind[] = [
	"5h",
	"weekly",
	"monthly",
	"pending",
];
