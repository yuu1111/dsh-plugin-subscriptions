/**
 * 日次推移グラフ全体の幅
 */
export const CHART_W = 580;

/**
 * 日次推移グラフ全体の高さ
 */
export const CHART_H = 224;

/**
 * 日次推移グラフのプロット領域の左余白
 */
export const PAD_LEFT = 48;

/**
 * 日次推移グラフのプロット領域の右余白
 */
export const PAD_RIGHT = 12;

/**
 * 日次推移グラフのプロット領域の上余白
 */
export const PAD_TOP = 12;
const PAD_BOTTOM = 28;

/**
 * 日次推移グラフのプロット領域の幅
 */
export const PLOT_W = CHART_W - PAD_LEFT - PAD_RIGHT;

/**
 * 日次推移グラフのプロット領域の高さ
 */
export const PLOT_H = CHART_H - PAD_TOP - PAD_BOTTOM;

/**
 * X 軸に目盛りを置く日のインデックスを均等に選ぶ
 *
 * @param length - 日数
 * @returns 目盛りを置くインデックスの昇順配列
 */
export function xTickIndicesFor(length: number): number[] {
	const indices: number[] = [];
	if (length === 0) {
		return indices;
	}
	const target = Math.min(6, length);
	if (target === 1) {
		indices.push(0);
		return indices;
	}
	for (let i = 0; i < target; i++) {
		const idx = Math.round((i * (length - 1)) / (target - 1));
		if (indices[indices.length - 1] !== idx) {
			indices.push(idx);
		}
	}
	return indices;
}

/**
 * X 軸ラベルのテキストアンカーを位置から決める
 *
 * @param idx - 日のインデックス
 * @param length - 日数
 * @returns 先頭は start、末尾は end、それ以外は middle
 */
export function tickAnchor(
	idx: number,
	length: number,
): "start" | "end" | "middle" {
	if (idx === 0) {
		return "start";
	}
	if (idx === length - 1) {
		return "end";
	}
	return "middle";
}
