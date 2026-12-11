import type { UsageWindow } from "../../core/usage-types.js";
import { matchesWindow } from "../../core/window-match.js";
import {
	REPORTED_KIND,
	type TrackedProvider,
	USAGE_TRACKED_PROVIDERS,
	WINDOW_LENGTH_MS,
	type WindowKind,
} from "../constants.js";

/**
 * `provider` が追跡対象のサブスクリプション経路かを判定する
 *
 * @param provider - プロバイダー ID
 * @returns 追跡対象なら true
 */
export function isTrackedProvider(
	provider: string,
): provider is TrackedProvider {
	return (USAGE_TRACKED_PROVIDERS as readonly string[]).includes(provider);
}

/**
 * ウィンドウ長を、境界を含む範囲で分類する
 *
 * どの範囲にも当てはまらなければ未分類とする
 *
 * @param lengthMs - ウィンドウ長のミリ秒
 * @returns 分類した種別
 */
export function classifyLength(lengthMs: number): WindowKind {
	if (matchesWindow(lengthMs, WINDOW_LENGTH_MS.fiveHour)) {
		return "5h";
	}
	if (matchesWindow(lengthMs, WINDOW_LENGTH_MS.weekly)) {
		return "weekly";
	}
	if (
		lengthMs >= WINDOW_LENGTH_MS.monthlyMin &&
		lengthMs <= WINDOW_LENGTH_MS.monthlyMax
	) {
		return "monthly";
	}
	return "unclassified";
}

/**
 * 報告されたウィンドウを分類する
 *
 * `session` と `weekly` は名前で、`other` は開示された期間の長さで判定する
 *
 * @param window - 報告されたウィンドウ
 * @returns 分類した種別
 */
export function classifyWindow(window: UsageWindow): WindowKind {
	if (window.kind !== "other") {
		return REPORTED_KIND[window.kind];
	}
	const length = validLength(window.durationMs);
	return length === undefined ? "unclassified" : classifyLength(length);
}

/**
 * `value` が有限かつ正の長さならその値を返し、それ以外なら undefined を返す
 *
 * @param value - 検査するウィンドウ長のミリ秒
 * @returns 妥当な長さ、無効なら undefined
 */
export function validLength(value: number | undefined): number | undefined {
	return value !== undefined && Number.isFinite(value) && value > 0
		? value
		: undefined;
}
