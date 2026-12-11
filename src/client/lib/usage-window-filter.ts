import {
	antigravityQuotaApplies,
	antigravityQuotaScope,
} from "../../core/antigravity-model-id.js";
import type { SubscriptionProvider, UsageWindow } from "../types.js";

/**
 * 絞り込みは表示用に限る
 *
 * クォータ判定やルーティングに使う元のスナップショットは削らない
 *
 * @param provider - 対象のプロバイダー
 * @param windows - 使用量ウィンドウの一覧
 * @param visibleModels - 表示対象のモデル
 * @returns 表示するウィンドウ
 */
export function visibleUsageWindows(
	provider: SubscriptionProvider,
	windows: UsageWindow[] | undefined,
	visibleModels: readonly string[] | undefined,
): UsageWindow[] {
	const all = windows ?? [];
	if (provider !== "antigravity" || visibleModels === undefined) {
		return all;
	}
	return all.filter(
		(window) =>
			!window.scope ||
			antigravityQuotaScope(window.scope) ||
			visibleModels.some((model) =>
				antigravityQuotaApplies(window.scope, model),
			),
	);
}
