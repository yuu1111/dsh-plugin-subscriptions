import type { UsageWindow } from "../core/usage-types.js";
import { matchesWindow } from "../core/window-match.js";
import {
	REPORTED_KIND,
	type TrackedProvider,
	USAGE_TRACKED_PROVIDERS,
	WINDOW_LENGTH_MS,
	type WindowKind,
} from "./constants.js";

/**
 * Whether `provider` is one of the tracked subscription routes.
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
 * Classify a window length (inclusive ranges); anything else is unclassified.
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
 * Classify one reported window: `session` and `weekly` by name, `other` by its disclosed length.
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
 * Return `value` when it is a finite positive length, otherwise undefined
 *
 * @param value - 検査するウィンドウ長のミリ秒
 * @returns 妥当な長さ、無効なら undefined
 */
export function validLength(value: number | undefined): number | undefined {
	return value !== undefined && Number.isFinite(value) && value > 0
		? value
		: undefined;
}
