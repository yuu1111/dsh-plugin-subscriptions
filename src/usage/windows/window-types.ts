import type { TrackedProvider, WindowKind } from "../constants.js";

/**
 * アカウントで最初のスナップショットを受け取る前のウィンドウ 0 には、まだ種別がない
 */
export type EntryKind = WindowKind | "pending";

/**
 * エントリの `startsAt` の決め方
 *
 * 通常は `disclosed`、`length`、`nominal`、
 * `previous-reset` のいずれか
 *
 * `redemption` はプラグイン内でクレジットを引き換えた
 * 正確な時刻を、`first-usage` はウィンドウ 0 を表す
 *
 * `observed` はどの規則からも
 * 開始時刻が得られず、ウィンドウを開いた観測時刻を開始に使ったことを表す
 * （早期リセット後に使う代替手段）
 */
export type StartSource =
	| "disclosed"
	| "length"
	| "nominal"
	| "previous-reset"
	| "redemption"
	| "first-usage"
	| "observed";

/**
 * 1 モデルの重複しないトークン集計区分
 *
 * キャッシュ書き込みの保持期間別の 2 区分は `cacheWriteTokens` の内訳
 */
export interface TokenCounts {
	inputTokens: number;
	outputTokens: number;
	cacheReadTokens: number;
	cacheWriteTokens: number;
	reasoningTokens: number;
	cacheWrite5mTokens?: number;
	cacheWrite1hTokens?: number;
}

/**
 * すべてのモデル別合計に共通する、重複しない集計区分
 *
 * ストアが集計と検証に同じ区分を使えるように公開する
 */
export const REQUIRED_BUCKETS = [
	"inputTokens",
	"outputTokens",
	"cacheReadTokens",
	"cacheWriteTokens",
	"reasoningTokens",
] as const;

/**
 * `cacheWriteTokens` の保持期間別の内訳
 *
 * Claude のみ
 */
export const SPLIT_BUCKETS = [
	"cacheWrite5mTokens",
	"cacheWrite1hTokens",
] as const;

/**
 * 1 ウィンドウ分の集計エントリ
 */
export interface WindowUsageEntry {
	v: 1;
	id: string;
	provider: TrackedProvider;
	account: string;
	kind: EntryKind;
	window0?: "tracking-start" | "cleared";
	scope?: string;
	startsAt?: number;
	startSource: StartSource;
	resetsAt?: number;
	resetRange?: [number, number];
	status: "open" | "closed" | "ended-early";
	endedAt?: number;
	endReason?: "detected" | "redemption";
	countedFrom: number;
	lastAddedAt?: number;
	quotaUsedPercent?: number;
	quotaPeakPercent?: number;
	quotaObservedAt?: number;
	models: Record<string, TokenCounts>;
	days?: Record<string, Record<string, TokenCounts>>;
}

/**
 * 最新のスナップショットが 1 系列について報告した、表示用の情報
 */
export interface ObservedWindow {
	kind: WindowKind;
	scope?: string;
	resetReported: boolean;
	lengthMs?: number;
}

/**
 * 連鎖で作ったエントリが古くなってから次のスナップショットまで、系列に保持するカウント
 */
export interface HeldSum {
	kind: WindowKind;
	scope?: string;
	countedFrom: number;
	lastAddedAt: number;
	models: Record<string, TokenCounts>;
	days?: Record<string, Record<string, TokenCounts>>;
}

/**
 * 1 アカウントについて報告された 1 ウィンドウを、複数のスナップショットにわたって追跡する状態
 *
 * ストアが復元した状態を検証できるよう、型を公開する
 */
export interface SeriesState {
	key: string;
	kind: WindowKind;
	scope?: string;
	resetReported: boolean;
	lengthMs?: number;
	lastReset?: number;
	pendingR1?: number;
	anchored: boolean;

	countFloor?: number;
	window0?: string;
	open?: string;
	lastEnd?: number;
	held?: Omit<HeldSum, "kind" | "scope">;

	absent?: true;

	turnedAway?: true;

	entryIds: string[];
}

/**
 * 1 アカウント分のトラッカーのメモリ上の状態
 *
 * ストアが復元した状態を検証できるよう、型を公開する
 */
export interface AccountState {
	provider: TrackedProvider;
	account: string;
	snapshotSeen: boolean;
	pending?: string;
	series: SeriesState[];
}

/**
 * シリアライズ可能なトラッカーの状態
 *
 * {@link WindowTracker.state} が返し、コンストラクターが復元する
 */
export interface TrackerState {
	v: 1;
	now?: number;
	accounts: AccountState[];
	entries: WindowUsageEntry[];
}

/**
 * 一部のエントリを作成した後で分類された系列
 *
 * それらのエントリにも `kind` が付いたことを表す
 */
export interface Reclassification {
	provider: TrackedProvider;
	account: string;
	kind: WindowKind;
	ids: string[];
}

/**
 * 系列を再び開いた際に、保持分のカウントを実ウィンドウのエントリへ昇格させたことを表す
 */
export interface HeldPromotion {
	provider: TrackedProvider;
	account: string;
	seriesKey: string;
	entryId: string;
}

/**
 * WindowTracker の生成オプション
 */
export interface WindowTrackerOptions {
	trackingStartedAt: number;
	clearedAt?: Partial<Record<TrackedProvider, number>>;
	state?: TrackerState;

	onClose?: (entry: WindowUsageEntry) => void;
	onReclassify?: (change: Reclassification) => void;
	onHeldPromote?: (promotion: HeldPromotion) => void;
	onWarn?: (message: string) => void;
}
