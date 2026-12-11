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
	provider?: TrackedProvider | "all";
	account?: string;
	range?: DashboardRange;
}

/**
 * トークン種別ごとの合計
 */
export interface TokenTotals {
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
	label?: string;
	loggedIn: boolean;
	isDefault: boolean;
	totalTokens: number;
}

/**
 * プロバイダーごとの概要
 */
export interface DashboardProviderInfo {
	provider: TrackedProvider;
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
	share: number;
}

/**
 * アクティブな使用量窓の集計
 */
export interface DashboardActiveWindow extends TokenTotals {
	id: string;
	provider: TrackedProvider;
	account: string;
	accountLabel?: string;
	loggedIn: boolean;
	kind: ViewKind;
	scope?: string;
	window0: boolean;
	isCurrent: boolean;
	startsAt?: number;
	countedFrom: number;
	endsAt?: number;
	resetAt?: number;
	status: "open" | "closed" | "ended-early";
	quotaUsedPercent?: number;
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
