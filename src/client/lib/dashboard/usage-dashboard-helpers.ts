import type {
	DashboardRange,
	UsageDashboardResponse,
} from "../../../usage/dashboard/dashboard-types.js";
import { en } from "../../i18n/en.js";
import type { SubscriptionsKey } from "../../i18n/locales.js";
import type { UsageDashboardState } from "../../state/usage-dashboard-state.js";
import type { Translate } from "../usage/usage-format.js";

/**
 * 期間フィルターの選択肢
 */
export const RANGES: readonly { id: DashboardRange; key: SubscriptionsKey }[] =
	[
		{ id: "7d", key: "usageRange7d" },
		{ id: "30d", key: "usageRange30d" },
		{ id: "90d", key: "usageRange90d" },
		{ id: "all", key: "usageRangeAll" },
	];

/**
 * 翻訳関数が注入されないときの英語フォールバック
 *
 * @param key - 翻訳キー
 * @param params - 置換パラメーター
 * @returns 翻訳済みの文字列
 */
export function fallbackTranslate(
	key: SubscriptionsKey,
	params?: Record<string, unknown>,
): string {
	let text: string = en[key];
	for (const [name, value] of Object.entries(params ?? {})) {
		text = text.replaceAll(`{${name}}`, String(value));
	}
	return text;
}

/**
 * ダッシュボード応答のプロバイダー項目
 */
export type DashboardProviderEntry =
	UsageDashboardResponse["providers"][number];

/**
 * ダッシュボード応答の要約
 */
export type DashboardSummary = UsageDashboardResponse["summary"];

/**
 * アカウント選択の表示ラベルを返す
 *
 * @param acct - アカウント
 * @param t - 翻訳関数
 * @returns 表示ラベル
 */
export function accountLabel(
	acct: DashboardProviderEntry["accounts"][number],
	t: Translate,
): string {
	return acct.loggedIn
		? (acct.label ?? acct.key)
		: t("usageAccountLoggedOut", { account: acct.label ?? acct.key });
}

/**
 * アカウント選択の現在値を返す
 *
 * @param request - 現在のリクエスト条件
 * @returns select の value
 */
export function accountSelectValueOf(
	request: UsageDashboardState["request"],
): string {
	if (request.account === "all") {
		return "all";
	}
	if (request.provider === "all") {
		return request.account;
	}
	return `${request.provider}\u0000${request.account}`;
}

/**
 * 空状態の説明文のキーを返す
 *
 * @param filteredWithUsage - 絞り込みによって空になったか
 * @param cleared - 履歴が消去済みか
 * @returns 翻訳キー
 */
export function emptyDescKey(
	filteredWithUsage: boolean,
	cleared: boolean,
): SubscriptionsKey {
	if (filteredWithUsage) {
		return "usageDashboardSubtitle";
	}
	return cleared ? "usageEmptyDashboardCleared" : "usageEmptyDashboardHint";
}

/**
 * 表示できる使用量があるかを返す
 *
 * @param response - ダッシュボードの応答
 * @returns 表示できる使用量があれば true
 */
export function hasVisibleUsageIn(
	response: UsageDashboardResponse | undefined,
): boolean {
	return (
		response !== undefined &&
		(response.summary.totalTokens > 0 ||
			response.heatmap.some((d) => d.totalTokens > 0) ||
			response.quotaCycles.length > 0 ||
			response.activeWindows.length > 0)
	);
}
