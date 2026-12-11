import { antigravityQuotaApplies } from "./antigravity-model-id.js";
import type { ProviderId } from "./provider-id.js";
import type { UsageWindow } from "./usage-types.js";

const WINDOW_LENGTH_TOLERANCE = 0.05;

/**
 * 報告された期間が、期待する計測期間の長さにおおむね一致するかを判定する
 *
 * 許容範囲は ±5% で、両端を含む
 * 単位は問わない
 *
 * ここでは秒を使い、同じ判定を分類に使う使用量ウィンドウの追跡処理ではミリ秒を使う
 *
 * @param value - 報告された長さ
 * @param expected - 期待する長さ
 * @returns 許容範囲内なら true
 */
export function matchesWindow(value: number, expected: number): boolean {
	return (
		value >= expected * (1 - WINDOW_LENGTH_TOLERANCE) &&
		value <= expected * (1 + WINDOW_LENGTH_TOLERANCE)
	);
}

/**
 * 制限枠がこのモデルに適用されるか判定する
 *
 * モデルの指定がない枠は常に適用され、モデル別の枠（Claude の Opus/Sonnet 枠）は対象のモデルファミリーが一致する場合に適用される
 * 使用量ウィンドウの追跡処理も同じ判定を使い、ルーティングでクォータを評価するときと同じ基準でリクエスト数を各枠に割り当てる
 *
 * @param window - 判定対象の窓
 * @param model - モデル名
 * @param provider - プロバイダー
 * @returns 窓がモデルに適用されるなら true
 */
export function windowApplies(
	window: Pick<UsageWindow, "scope">,
	model: string,
	provider: ProviderId,
): boolean {
	if (window.scope === undefined) {
		return true;
	}
	if (
		provider === "antigravity" &&
		antigravityQuotaApplies(window.scope, model)
	) {
		return true;
	}
	return model.toLowerCase().includes(window.scope.toLowerCase());
}
