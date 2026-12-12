import type { DashboardActiveWindow } from "../../../usage/dashboard/dashboard-types.js";
import { computeNiceTicks } from "../usage/usage-format.js";
import { clampPercent } from "./active-window-cycle.js";

/**
 * グラフ全体の幅
 */
export const CHART_W = 980;

/**
 * グラフ全体の高さ
 */
export const CHART_H = 290;

/**
 * プロット領域の左余白
 */
export const PAD_LEFT = 58;

/**
 * プロット領域の右余白
 */
export const PAD_RIGHT = 48;

/**
 * プロット領域の上余白
 */
export const PAD_TOP = 26;
const PAD_BOTTOM = 44;

/**
 * プロット領域の幅
 */
export const PLOT_W = CHART_W - PAD_LEFT - PAD_RIGHT;

/**
 * プロット領域の高さ
 */
export const PLOT_H = CHART_H - PAD_TOP - PAD_BOTTOM;

/**
 * X 軸ラベルの寄せ方向を決める
 *
 * @param idx - ラベルの周期の位置
 * @param count - 周期の総数
 * @returns SVG の text-anchor 値
 */
export function xTickAnchor(
	idx: number,
	count: number,
): "start" | "end" | "middle" {
	if (count <= 4) {
		return "middle";
	}
	if (idx === 0) {
		return "start";
	}
	return idx === count - 1 ? "end" : "middle";
}

/**
 * X 軸に出すラベルの位置を重ならない数に間引く
 *
 * @param n - 周期の総数
 * @returns ラベルを出す周期の位置
 */
export function pickXTickIndices(n: number): number[] {
	const indices: number[] = [];
	if (n === 0) {
		return indices;
	}
	const maxLabels = Math.min(n, 8);
	for (let i = 0; i < maxLabels; i++) {
		const idx =
			maxLabels === n ? i : Math.round((i * (n - 1)) / (maxLabels - 1));
		if (indices[indices.length - 1] !== idx) {
			indices.push(idx);
		}
	}
	return indices;
}

/**
 * 割合が定義された周期だけをつなぐ折れ線の区間を作る
 *
 * @param cycles - 時系列順の周期
 * @returns 2 点以上の連続区間
 */
export function buildLineSegments(
	cycles: readonly DashboardActiveWindow[],
): { points: string }[] {
	const stepVal = cycles.length > 0 ? PLOT_W / cycles.length : PLOT_W;
	const segments: { points: string }[] = [];
	let currentPts: string[] = [];
	for (const [i, cycle] of cycles.entries()) {
		const pct = cycle.quotaUsedPercent;
		if (pct !== undefined && Number.isFinite(pct)) {
			const cx = PAD_LEFT + i * stepVal + stepVal / 2;
			const cy = PAD_TOP + PLOT_H - (clampPercent(pct) / 100) * PLOT_H;
			currentPts.push(`${cx.toFixed(1)},${cy.toFixed(1)}`);
		} else {
			if (currentPts.length >= 2) {
				segments.push({ points: currentPts.join(" ") });
			}
			currentPts = [];
		}
	}
	if (currentPts.length >= 2) {
		segments.push({ points: currentPts.join(" ") });
	}
	return segments;
}

/**
 * グラフの軸目盛り、X 軸ラベル位置、折れ線区間を計算する
 *
 * @param cycles - 時系列順の周期
 * @returns グラフの描画に使うレイアウト
 */
export function computeChartLayout(cycles: readonly DashboardActiveWindow[]): {
	tokenTicks: number[];
	maxTokens: number;
	xTickIndices: number[];
	lineSegments: { points: string }[];
} {
	let peakTok = 0;
	for (const win of cycles) {
		if (win.totalTokens > peakTok) {
			peakTok = win.totalTokens;
		}
	}
	const ticks = computeNiceTicks(peakTok, 4);
	return {
		tokenTicks: ticks,
		maxTokens: ticks[ticks.length - 1] ?? 1,
		xTickIndices: pickXTickIndices(cycles.length),
		lineSegments: buildLineSegments(cycles),
	};
}

/**
 * ホバーと選択の状態から周期の強調表示を決める
 *
 * @param index - 周期の位置
 * @param id - 周期のキー
 * @param hoveredIdx - ホバー中の位置
 * @param selectedId - 選択中のキー
 * @returns 強調と減光の判定
 */
export function interactionState(
	index: number,
	id: string,
	hoveredIdx: number | undefined,
	selectedId: string | undefined,
): { isSelected: boolean; emphasized: boolean; dimmed: boolean } {
	const isHovered = hoveredIdx === index;
	const isSelected = selectedId === id;
	const hoverDimmed = hoveredIdx !== undefined && !isHovered;
	const selectDimmed =
		hoveredIdx === undefined && selectedId !== undefined && !isSelected;
	return {
		isSelected,
		emphasized: isHovered || isSelected,
		dimmed: hoverDimmed || selectDimmed,
	};
}

/**
 * 棒グラフの塗りの不透明度を決める
 *
 * @param emphasized - 強調中か
 * @param dimmed - 減光中か
 * @param isCurrent - 進行中の周期か
 * @returns 不透明度
 */
export function barFillOpacity(
	emphasized: boolean,
	dimmed: boolean,
	isCurrent: boolean,
): number {
	if (emphasized) {
		return 0.96;
	}
	if (dimmed) {
		return 0.36;
	}
	return isCurrent ? 0.88 : 0.68;
}
