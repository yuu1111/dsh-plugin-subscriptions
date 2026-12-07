import { antigravityQuotaApplies } from "./antigravity-model-id.js";
import type { ProviderId } from "./provider-id.js";
import type { UsageWindow } from "./usage-types.js";

const WINDOW_LENGTH_TOLERANCE = 0.05;

/**
 * Whether a reported duration approximately matches the expected window
 * length: within ±5%, both ends included. Unit-free (seconds here, ms in the
 * usage window tracker, which reuses it for classification).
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
 * Whether a window constrains this model: unscoped windows always do; a
 * model-scoped window (Claude's Opus/Sonnet lanes) applies when its scope
 * names the model family. Shared with the usage window tracker, which
 * places request counts by the same rule routing scores quota by.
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
