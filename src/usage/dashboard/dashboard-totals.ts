import type { ViewKind } from "../windows/view-types.js";
import type { TokenCounts } from "../windows/window-types.js";
import type { DashboardRange, TokenTotals } from "./dashboard-types.js";

/**
 * カレンダーヒートマップの期間(26 週分、今日までの UTC 182 日)
 */
export const HEATMAP_DAYS = 182;

/**
 * 1 回のダッシュボード取得で返す、現在と直近の過去のクォータ周期の合計上限
 */
export const MAX_QUOTA_CYCLES = 40;

const DAY_MS = 24 * 60 * 60_000;

/**
 * "all" 以外の期間ごとの日数
 */
export const RANGE_DAYS: Readonly<
	Record<Exclude<DashboardRange, "all">, number>
> = {
	"7d": 7,
	"30d": 30,
	"90d": 90,
};

/**
 * 重なる 2 系列の日別・モデル別の合計が等しいときに優先する種別の順位
 */
export const CANONICAL_KIND_RANK: Readonly<Record<ViewKind, number>> = {
	weekly: 0,
	"5h": 1,
	monthly: 2,
	pending: 3,
};

/**
 * 全項目が 0 のトークン集計を作る
 *
 * @returns 全項目が 0 のトークン集計
 */
export function emptyTotals(): TokenTotals {
	return {
		totalTokens: 0,
		inputTokens: 0,
		outputTokens: 0,
		cacheReadTokens: 0,
		cacheWriteTokens: 0,
		reasoningTokens: 0,
	};
}

/**
 * 入力・出力・キャッシュのトークン数を合計する
 *
 * @param counts - トークン数の内訳
 * @returns 合計トークン数(推論トークンは出力に含まれるため加えない)
 */
export function countedTokens(counts: TokenCounts): number {
	return (
		counts.inputTokens +
		counts.outputTokens +
		counts.cacheReadTokens +
		counts.cacheWriteTokens
	);
}

/**
 * トークン数の内訳を、合計付きのトークン集計へ変換する
 *
 * @param counts - トークン数の内訳
 * @returns 入力・出力・キャッシュの合計を totalTokens に持つトークン集計
 */
export function countsToTotals(counts: TokenCounts): TokenTotals {
	const totalTokens =
		counts.inputTokens +
		counts.outputTokens +
		counts.cacheReadTokens +
		counts.cacheWriteTokens;
	return {
		totalTokens,
		inputTokens: counts.inputTokens,
		outputTokens: counts.outputTokens,
		cacheReadTokens: counts.cacheReadTokens,
		cacheWriteTokens: counts.cacheWriteTokens,
		reasoningTokens: counts.reasoningTokens,
	};
}

/**
 * トークン集計の各項目を加算先へ足し込む
 *
 * @param target - 加算先(直接書き換える)
 * @param add - 足すトークン集計
 */
export function addTotals(target: TokenTotals, add: TokenTotals): void {
	target.totalTokens += add.totalTokens;
	target.inputTokens += add.inputTokens;
	target.outputTokens += add.outputTokens;
	target.cacheReadTokens += add.cacheReadTokens;
	target.cacheWriteTokens += add.cacheWriteTokens;
	target.reasoningTokens += add.reasoningTokens;
}

/**
 * ミリ秒のタイムスタンプを UTC の日付文字列(YYYY-MM-DD)にする
 *
 * @param ms - エポックからのミリ秒
 * @returns UTC の日付文字列
 */
export function utcDateString(ms: number): string {
	return new Date(ms).toISOString().slice(0, 10);
}

/**
 * UTC の日付文字列に日数を足す
 *
 * @param dateStr - 基準の日付(YYYY-MM-DD)
 * @param deltaDays - 足す日数(負なら遡る)
 * @returns 日数を足した UTC の日付文字列
 */
export function addUtcDays(dateStr: string, deltaDays: number): string {
	const base = Date.parse(`${dateStr}T00:00:00.000Z`);
	return utcDateString(base + deltaDays * DAY_MS);
}

/**
 * 開始日から終了日までの UTC 日付を昇順に並べる
 *
 * @param startDate - 開始日(YYYY-MM-DD)
 * @param endDate - 終了日(YYYY-MM-DD、含む)
 * @returns 日付の並び、日付が不正または開始日が終了日より後なら空
 */
export function enumerateUtcDates(
	startDate: string,
	endDate: string,
): string[] {
	const start = Date.parse(`${startDate}T00:00:00.000Z`);
	const end = Date.parse(`${endDate}T00:00:00.000Z`);
	if (!Number.isFinite(start) || !Number.isFinite(end) || start > end) {
		return [];
	}
	const days: string[] = [];
	for (let t = start; t <= end; t += DAY_MS) {
		days.push(utcDateString(t));
	}
	return days;
}
