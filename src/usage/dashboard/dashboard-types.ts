import type { TrackedProvider } from "../constants.js";
import type { StoredSummary } from "../store/service-files.js";
import type { PreTrackingStatus } from "../tracking/pre-tracking.js";
import type { LoggedInAccount } from "../usage-rpc.js";
import type { ViewKind, ViewMarker } from "../windows/view-types.js";
import type {
	ObservedWindow,
	WindowUsageEntry,
} from "../windows/window-types.js";

/**
 * ダッシュボードで選べる期間の一覧
 */
export const DASHBOARD_RANGES = ["7d", "30d", "90d", "all"] as const;

/**
 * ダッシュボードの集計期間
 */
export type DashboardRange = (typeof DASHBOARD_RANGES)[number];

/**
 * ダッシュボード取得リクエストの本文
 */
export interface UsageDashboardPayload {
	// Provider filter; omitted or 'all' aggregates all tracked providers.
	provider?: TrackedProvider | "all";
	// Account filter; omitted or 'all' aggregates all accounts.
	account?: string;
	// Time range for KPI summary, daily trend, models, and providerBreakdown; defaults to '30d'.
	range?: DashboardRange;
}

/**
 * トークン種別ごとの合計
 */
export interface TokenTotals {
	// inputTokens + outputTokens + cacheReadTokens + cacheWriteTokens (reasoningTokens is a subset of outputTokens).
	totalTokens: number;
	inputTokens: number;
	outputTokens: number;
	cacheReadTokens: number;
	cacheWriteTokens: number;
	reasoningTokens: number;
}

/**
 * プロバイダー配下のアカウント情報
 */
export interface DashboardProviderAccount {
	key: string;
	// Display identity (email / login) when logged in; omitted for logged-out historical accounts.
	label?: string;
	loggedIn: boolean;
	isDefault: boolean;
	// Deduplicated total tokens for this account across all stored dated history.
	totalTokens: number;
}

/**
 * プロバイダーごとの概要
 */
export interface DashboardProviderInfo {
	provider: TrackedProvider;
	// Deduplicated total tokens for this provider in the selected range.
	totalTokens: number;
	accounts: DashboardProviderAccount[];
	clearedAt?: number;
}

/**
 * 期間全体の KPI 集計
 */
export interface DashboardSummary extends TokenTotals {
	activeModels: number;
	activeDays: number;
	activeAccounts: number;
}

/**
 * 日次バケット内のモデル別集計
 */
export interface DashboardDailyModelEntry extends TokenTotals {
	provider: TrackedProvider;
	model: string;
}

/**
 * UTC 日単位の集計バケット
 */
export interface DashboardDailyBucket extends TokenTotals {
	// UTC date 'YYYY-MM-DD'.
	date: string;
	byProvider: Partial<Record<TrackedProvider, number>>;
	byModel: DashboardDailyModelEntry[];
}

/**
 * モデルごとの集計と割合
 */
export interface DashboardModelSummary extends TokenTotals {
	provider: TrackedProvider;
	model: string;
	share: number;
}

/**
 * プロバイダーごとの集計と割合
 */
export interface DashboardProviderBreakdown extends TokenTotals {
	provider: TrackedProvider;
	share: number;
	activeModels: number;
	activeAccounts: number;
}

/**
 * アクティブな窓内のモデル別集計
 */
export interface DashboardActiveWindowModel extends TokenTotals {
	model: string;
	// Share of this cycle's totalTokens in [0, 1].
	share: number;
}

/**
 * アクティブな使用量窓の集計
 */
export interface DashboardActiveWindow extends TokenTotals {
	// Stable unique key for React lists (`${provider}:${account}:${kind}:${scope ?? ''}:${countedFrom}`).
	id: string;
	provider: TrackedProvider;
	account: string;
	accountLabel?: string;
	loggedIn: boolean;
	kind: ViewKind;
	scope?: string;
	window0: boolean;
	// True for currently open/active cycles (`status === 'open'`); false for recent closed/ended-early historical cycles.
	isCurrent: boolean;
	startsAt?: number;
	countedFrom: number;
	endsAt?: number;
	resetAt?: number;
	status: "open" | "closed" | "ended-early";
	// Latest observed provider quota utilization for this cycle (0–100), omitted when never observed.
	quotaUsedPercent?: number;
	// Peak observed provider quota utilization during this cycle (0–100), omitted when never observed.
	quotaPeakPercent?: number;
	markers: ViewMarker[];
	models: DashboardActiveWindowModel[];
}

/**
 * 履歴削除の対象情報
 */
export interface DashboardClearInfo extends StoredSummary {
	provider: TrackedProvider;
	clearedAt?: number;
}

/**
 * ダッシュボード取得のレスポンス
 */
export interface UsageDashboardResponse {
	generatedAt: number;
	range: DashboardRange;
	filters: {
		provider: TrackedProvider | "all";
		account: string;
	};
	providers: DashboardProviderInfo[];
	summary: DashboardSummary;
	daily: DashboardDailyBucket[];
	heatmap: DashboardDailyBucket[];
	models: DashboardModelSummary[];
	providerBreakdown: DashboardProviderBreakdown[];
	activeWindows: DashboardActiveWindow[];
	// Current open cycles first, followed by recent closed/ended-early cycles newest-first (capped at 40).
	quotaCycles: DashboardActiveWindow[];
	clearInfo: Record<TrackedProvider, DashboardClearInfo>;
	cleared: boolean;
	trackingStartedAt: number;
	errors: string[];
}

/**
 * プロバイダー 1 件分の集計入力
 */
export interface ProviderDashboardInput {
	provider: TrackedProvider;
	entries: readonly WindowUsageEntry[];
	loggedIn: readonly LoggedInAccount[];
	observed: (account: string) => readonly ObservedWindow[];
	clearedAt?: number;
	preTracking: PreTrackingStatus;
	errors: readonly string[];
}

/**
 * ダッシュボード構築の入力
 */
export interface DashboardBuildInput {
	now: number;
	trackingStartedAt: number;
	providers: readonly ProviderDashboardInput[];
}
