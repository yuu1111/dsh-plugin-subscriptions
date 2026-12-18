import { WINDOW_LENGTH_MS } from "../../../usage/constants.js";
import type { DashboardDailyBucket } from "../../../usage/dashboard/dashboard-types.js";
import type { TrackedProvider } from "../../../usage/usage-schema.js";
import type {
	KindOption,
	ViewMarker,
} from "../../../usage/windows/view-types.js";
import type { SubscriptionsKey } from "../../i18n/locales.js";
import type { UsageWindow } from "../../types.js";

/**
 * ローカライズ関数の型
 */
export type Translate = (
	key: SubscriptionsKey,
	params?: Record<string, unknown>,
) => string;

/**
 * ダッシュボードのプロバイダー表示
 */
export const TRACKED_PROVIDERS: readonly {
	id: TrackedProvider;
	name: string;
	colorVar: string;
}[] = [
	{
		id: "codex",
		name: "Codex",
		colorVar: "var(--dsh-provider-codex, #10a37f)",
	},
	{
		id: "claude",
		name: "Claude",
		colorVar: "var(--dsh-provider-claude, #d97757)",
	},
	{ id: "grok", name: "Grok", colorVar: "var(--dsh-provider-grok, #7c6cff)" },
	{
		id: "antigravity",
		name: "Antigravity",
		colorVar: "var(--dsh-provider-antigravity, #3b82f6)",
	},
	{ id: "kimi", name: "Kimi", colorVar: "var(--dsh-provider-kimi, #2563eb)" },
	{ id: "glm", name: "GLM", colorVar: "var(--dsh-provider-glm, #b45309)" },
	{ id: "qwen", name: "Qwen", colorVar: "var(--dsh-provider-qwen, #be185d)" },
];

export function usageWindowLabel(t: Translate, window: UsageWindow): string {
	const { kind, durationMs, scope, label } = window;
	let key: SubscriptionsKey = "usageWindow";
	if (kind === "session") {
		key = "usageSession";
	} else if (kind === "weekly") {
		key = "usageWeekly";
	} else if (
		durationMs !== undefined &&
		durationMs >= WINDOW_LENGTH_MS.monthlyMin &&
		durationMs <= WINDOW_LENGTH_MS.monthlyMax
	) {
		key = "usageMonthly";
	}
	return [t(key), scope, label].filter(Boolean).join(" · ");
}

/**
 * プロバイダーの表示名を返す
 *
 * @param provider - 対象プロバイダー
 * @returns 表示名
 */
export function providerDisplayName(provider: TrackedProvider): string {
	return (
		TRACKED_PROVIDERS.find((entry) => entry.id === provider)?.name ?? provider
	);
}

/**
 * プロバイダーのアクセントカラー(CSS 変数)を返す
 *
 * @param provider - 対象プロバイダー
 * @returns CSS カラー値
 */
export function providerAccentColor(provider: TrackedProvider): string {
	return (
		TRACKED_PROVIDERS.find((entry) => entry.id === provider)?.colorVar ??
		"var(--dsw-alias-state-business-primary, #3b82f6)"
	);
}

/**
 * 使用量ウィンドウの印に使う翻訳キー
 */
export const MARKER_KEYS: Readonly<Record<ViewMarker, SubscriptionsKey>> = {
	"window0-tracking-start": "usageMarkerWindow0TrackingStart",
	"window0-cleared": "usageMarkerWindow0Cleared",
	"window0-pending": "usageMarkerWindow0Pending",
	"since-first-observed": "usageMarkerSinceFirstObserved",
	"since-tracking": "usageMarkerSinceTracking",
	"since-cleared": "usageMarkerSinceCleared",
	"ended-early": "usageMarkerEndedEarly",
	"ended-early-later-usage": "usageMarkerEndedEarlyLaterUsage",
	"reset-not-reported": "usageMarkerResetNotReported",
	"boundaries-unknown": "usageMarkerBoundariesUnknown",
};

const KIND_KEYS: Readonly<Record<KindOption["kind"], SubscriptionsKey>> = {
	"5h": "usageSession",
	weekly: "usageWeekly",
	monthly: "usageMonthly",
	pending: "usageNotObservedYet",
};

/**
 * ブラウザーのロケールでトークン数を整形する
 *
 * @param count - トークン数
 * @returns 整形済みの文字列
 */
export function formatTokens(count: number): string {
	return Math.round(count).toLocaleString();
}

/**
 * トークン数を読みやすい短縮表記にする（例: `12.4K`、`1.85M`、`2.3B`）
 *
 * @param count - トークン数
 * @returns 短縮表記の文字列
 */
export function formatCompactTokens(count: number): string {
	if (!Number.isFinite(count) || count <= 0) {
		return "0";
	}
	if (count < 1_000) {
		return String(Math.round(count));
	}
	if (count < 1_000_000) {
		const val = count / 1_000;
		return `${val >= 100 ? Math.round(val) : Number(val.toFixed(1))}K`;
	}
	if (count < 1_000_000_000) {
		const val = count / 1_000_000;
		return `${val >= 100 ? Math.round(val) : Number(val.toFixed(val >= 10 ? 1 : 2))}M`;
	}
	const val = count / 1_000_000_000;
	return `${val >= 100 ? Math.round(val) : Number(val.toFixed(2))}B`;
}

/**
 * 構成比のパーセント表記（`0%`、`<0.1%`、`12.4%`、`100%`）
 *
 * @param share - 0 から 1 の割合
 * @returns パーセント表記の文字列
 */
export function formatPercent(share: number): string {
	if (!Number.isFinite(share) || share <= 0) {
		return "0%";
	}
	const pct = share * 100;
	if (pct < 0.1) {
		return "<0.1%";
	}
	if (pct >= 99.95) {
		return "100%";
	}
	return `${pct >= 10 ? pct.toFixed(1) : pct.toFixed(1)}%`;
}

/**
 * 絶対時刻をブラウザーのロケールで整形する
 *
 * @param at - エポックミリ秒
 * @returns 整形済みの日時
 */
export function formatInstant(at: number): string {
	return new Date(at).toLocaleString();
}

/**
 * `Nov 23` のような短い UTC 日付ラベルを `YYYY-MM-DD` 形式の文字列から作る
 */
const SHORT_MONTHS = [
	"Jan",
	"Feb",
	"Mar",
	"Apr",
	"May",
	"Jun",
	"Jul",
	"Aug",
	"Sep",
	"Oct",
	"Nov",
	"Dec",
] as const;

/**
 * UTC の日付(YYYY-MM-DD)を「Mon 1」形式に短縮する
 *
 * @param isoDate - YYYY-MM-DD 形式の日付
 * @returns 短縮した日付 解釈できなければ入力のまま
 */
export function formatShortUtcDate(isoDate: string): string {
	const parts = isoDate.split("-");
	if (parts.length !== 3) {
		return isoDate;
	}
	const month = Number(parts[1]) - 1;
	const day = Number(parts[2]);
	if (month < 0 || month > 11 || !Number.isFinite(day)) {
		return isoDate;
	}
	return `${SHORT_MONTHS[month]} ${day}`;
}

/**
 * 表示ラベルの例: "5-hour window"、"Weekly · Opus"、"Not observed yet"
 *
 * @param t - ローカライズ関数
 * @param option - 表示対象の窓種別
 * @returns 表示ラベル
 */
export function kindLabel(t: Translate, option: KindOption): string {
	const base = t(KIND_KEYS[option.kind]);
	return option.scope === undefined ? base : `${base} · ${option.scope}`;
}

function pad2(n: number): string {
	return n < 10 ? `0${n}` : String(n);
}

function formatUtcMdHm(ts: number): { date: string; time: string } {
	const d = new Date(ts);
	return {
		date: `${pad2(d.getUTCMonth() + 1)}-${pad2(d.getUTCDate())}`,
		time: `${pad2(d.getUTCHours())}:${pad2(d.getUTCMinutes())}`,
	};
}

/**
 * 周期の UTC 時刻範囲を短く読みやすく表示する（例: `11-22 14:00 – 19:00 UTC`、`11-16 00:00 – 11-23 00:00 UTC`）
 *
 * @param t - ローカライズ関数
 * @param cycle - 対象サイクル
 * @returns 時刻範囲の文字列
 */
export function formatCycleTimeRange(
	t: Translate,
	cycle: { startsAt?: number; countedFrom: number; endsAt?: number },
): string {
	const startTs = cycle.startsAt ?? cycle.countedFrom;
	const start = formatUtcMdHm(startTs);
	if (cycle.endsAt === undefined) {
		return t("usageRangeOpen", { start: `${start.date} ${start.time} UTC` });
	}
	const end = formatUtcMdHm(cycle.endsAt);
	if (start.date === end.date) {
		return `${start.date} ${start.time} – ${end.time} UTC`;
	}
	return `${start.date} ${start.time} – ${end.date} ${end.time} UTC`;
}

/**
 * 相対時間の短縮表記（例: `3d 4h`、`2h 15m`、`45m`、`<1m`）
 *
 * @param ms - ミリ秒単位の長さ
 * @returns 相対時間の文字列
 */
export function formatRelativeDuration(ms: number): string {
	if (!Number.isFinite(ms) || ms <= 0) {
		return "<1m";
	}
	const totalMinutes = Math.floor(ms / 60_000);
	if (totalMinutes < 1) {
		return "<1m";
	}
	const days = Math.floor(totalMinutes / (60 * 24));
	const hours = Math.floor((totalMinutes % (60 * 24)) / 60);
	const minutes = totalMinutes % 60;
	if (days > 0) {
		return hours > 0 ? `${days}d ${hours}h` : `${days}d`;
	}
	if (hours > 0) {
		return minutes > 0 ? `${hours}h ${minutes}m` : `${hours}h`;
	}
	return `${minutes}m`;
}

/**
 * クォータの消費率に応じた重大度のトーン
 *
 * @param percent - 消費率(パーセント)
 * @returns 重大度を表すトーン
 */
export function quotaProgressTone(percent: number): "ok" | "warn" | "danger" {
	if (percent >= 90) {
		return "danger";
	}
	if (percent >= 70) {
		return "warn";
	}
	return "ok";
}

/**
 * クォータ周期の短い UTC 軸ラベル
 *
 * @param cycle - 対象サイクル
 * @returns 軸ラベル
 */
export function formatCycleAxisLabel(cycle: {
	kind: KindOption["kind"];
	startsAt?: number;
	countedFrom: number;
}): string {
	const ts = cycle.startsAt ?? cycle.countedFrom;
	const d = new Date(ts);
	const md = `${pad2(d.getUTCMonth() + 1)}-${pad2(d.getUTCDate())}`;
	if (cycle.kind === "5h") {
		return `${md} ${pad2(d.getUTCHours())}h`;
	}
	return md;
}

const NICE_FACTORS = [1, 2, 2.5, 5] as const;

/**
 * 0 から maxValue 以上の値まで、切りのよい Y 軸の目盛り値を 4〜5 個求める
 *
 * @param maxValue - 軸の最大値
 * @param segments - 目盛りの分割数
 * @returns 昇順の目盛り値
 */
export function computeNiceTicks(maxValue: number, segments: number): number[] {
	if (!Number.isFinite(maxValue) || maxValue <= 0) {
		return [0, 1];
	}
	const rawStep = maxValue / segments;
	const magnitude = 10 ** Math.floor(Math.log10(rawStep));
	const residual = rawStep / magnitude;
	const niceFactor = NICE_FACTORS.find((f) => residual <= f) ?? 10;
	const step = niceFactor * magnitude;
	const top = Math.ceil(maxValue / step) * step;
	const ticks: number[] = [];
	for (let v = 0; v <= top + step * 0.001; v += step) {
		ticks.push(Math.round(v));
	}
	return ticks;
}

/**
 * 1 日のトークン数を 0 から 4 までのヒートマップの強度に分類する
 *
 * @param tokens - その日のトークン数
 * @param maxTokens - 期間内の最大トークン数
 * @returns 0 から 4 の強度
 */
function heatmapLevel(tokens: number, maxTokens: number): 0 | 1 | 2 | 3 | 4 {
	if (!Number.isFinite(tokens) || tokens <= 0 || maxTokens <= 0) {
		return 0;
	}
	const ratio = Math.sqrt(tokens / maxTokens);
	if (ratio < 0.28) {
		return 1;
	}
	if (ratio < 0.54) {
		return 2;
	}
	if (ratio < 0.78) {
		return 3;
	}
	return 4;
}

/**
 * ヒートマップの 1 セル
 */
export interface HeatmapCell {
	date?: string;
	bucket?: DashboardDailyBucket;
	level: 0 | 1 | 2 | 3 | 4;
}

/**
 * ヒートマップ全体の週列と月ラベル
 */
export interface HeatmapGrid {
	weeks: HeatmapCell[][];
	monthLabels: { col: number; label: string }[];
	maxTokens: number;
}

/**
 * GitHub 風のカレンダーヒートマップ用に、UTC の日次バケットを日付順に日曜始まり・土曜終わりの週列へ並べる
 *
 * @param days - 日付昇順の日次バケット
 * @returns 週列と月ラベルを持つグリッド
 */
export function buildHeatmapWeeks(
	days: readonly DashboardDailyBucket[],
): HeatmapGrid {
	const [first] = days;
	if (first === undefined) {
		return { weeks: [], monthLabels: [], maxTokens: 0 };
	}
	let maxTokens = 0;
	for (const day of days) {
		if (day.totalTokens > maxTokens) {
			maxTokens = day.totalTokens;
		}
	}
	const weeks = chunkIntoWeeks(days, firstWeekday(first.date), maxTokens);
	return { weeks, monthLabels: buildMonthLabels(weeks), maxTokens };
}

/**
 * YYYY-MM-DD 形式の UTC 日付から曜日(日曜 0)を求める
 *
 * @param date - YYYY-MM-DD 形式の日付
 * @returns 0 から 6 の曜日、解釈できない場合は 0
 */
function firstWeekday(date: string): number {
	const parts = date.split("-").map(Number);
	const [year, month, day] = parts;
	if (
		parts.length === 3 &&
		year !== undefined &&
		month !== undefined &&
		day !== undefined
	) {
		return new Date(Date.UTC(year, month - 1, day)).getUTCDay();
	}
	return 0;
}

/**
 * 日次バケットを先頭の空白と末尾の空白で埋めた週列に並べる
 *
 * @param days - 日付昇順の日次バケット
 * @param leadingPad - 先頭週に置く空セルの数
 * @param maxTokens - 期間内の最大トークン数
 * @returns 7 セルずつの週列
 */
function chunkIntoWeeks(
	days: readonly DashboardDailyBucket[],
	leadingPad: number,
	maxTokens: number,
): HeatmapCell[][] {
	const weeks: HeatmapCell[][] = [];
	let currentWeek: HeatmapCell[] = [];
	for (let pad = 0; pad < leadingPad; pad++) {
		currentWeek.push({ level: 0 });
	}
	for (const bucket of days) {
		currentWeek.push({
			date: bucket.date,
			bucket,
			level: heatmapLevel(bucket.totalTokens, maxTokens),
		});
		if (currentWeek.length === 7) {
			weeks.push(currentWeek);
			currentWeek = [];
		}
	}
	if (currentWeek.length > 0) {
		while (currentWeek.length < 7) {
			currentWeek.push({ level: 0 });
		}
		weeks.push(currentWeek);
	}
	return weeks;
}

/**
 * 週列から月の切り替わり位置のラベルを作る
 *
 * @param weeks - 7 セルずつの週列
 * @returns 列番号と月名のラベル
 */
function buildMonthLabels(
	weeks: readonly HeatmapCell[][],
): { col: number; label: string }[] {
	const monthLabels: { col: number; label: string }[] = [];
	let lastMonth = -1;
	for (const [col, week] of weeks.entries()) {
		const firstDated = week.find((cell) => cell.date !== undefined);
		if (!firstDated?.date) {
			continue;
		}
		const month = Number(firstDated.date.split("-")[1]) - 1;
		const label = SHORT_MONTHS[month];
		if (month === lastMonth || label === undefined) {
			continue;
		}
		pushMonthLabel(monthLabels, col, label);
		lastMonth = month;
	}
	return monthLabels;
}

/**
 * 月ラベルを追加する 直前のラベルと近い場合は先頭の部分月だけを置き換える
 *
 * @param monthLabels - 追加先のラベル列
 * @param col - 新しいラベルの列番号
 * @param label - 新しいラベルの月名
 */
function pushMonthLabel(
	monthLabels: { col: number; label: string }[],
	col: number,
	label: string,
): void {
	const prev = monthLabels[monthLabels.length - 1];
	if (prev === undefined || col - prev.col >= 3) {
		monthLabels.push({ col, label });
		return;
	}
	if (prev.col === 0) {
		monthLabels[monthLabels.length - 1] = { col, label };
	}
}
