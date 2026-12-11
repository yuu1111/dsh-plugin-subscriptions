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
	// Fixed when the entry is created, unique, and kept through reclassification.
	id: string;
	provider: TrackedProvider;
	account: string;
	kind: EntryKind;
	// Set only on Window 0 entries.
	window0?: "tracking-start" | "cleared";
	scope?: string;
	// Absent on Window 0.
	startsAt?: number;
	startSource: StartSource;
	// Latest observed reset; absent while a chained window's reset is not reported ("boundaries not known yet").
	resetsAt?: number;
	// Minimum and maximum observed reset, so a later tolerance can re-merge entries on read.
	resetRange?: [number, number];
	status: "open" | "closed" | "ended-early";
	// Set on ended-early entries, a closed Window 0, and a chained entry closed at its start + length.
	endedAt?: number;
	// Ended-early only: `detected` from a snapshot or an exact `redemption` (no note).
	endReason?: "detected" | "redemption";
	countedFrom: number;
	lastAddedAt?: number;
	// Latest observed provider quota utilization for this window (0–100).
	quotaUsedPercent?: number;
	// Peak observed provider quota utilization during this window (0–100).
	quotaPeakPercent?: number;
	// Epoch ms when `quotaUsedPercent` was observed (used for multi-process freshest-wins reconciliation).
	quotaObservedAt?: number;
	models: Record<string, TokenCounts>;
	// Actual UTC dates of recorded requests; legacy entries need not have any.
	days?: Record<string, Record<string, TokenCounts>>;
}

/**
 * 最新のスナップショットが 1 系列について報告した、表示用の情報
 */
export interface ObservedWindow {
	kind: WindowKind;
	scope?: string;
	// False shows "reset time not reported".
	resetReported: boolean;
	// The disclosed or nominal length, when known.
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
	// Actual UTC dates of recorded requests; legacy entries need not have any.
	days?: Record<string, Record<string, TokenCounts>>;
}

/**
 * 1 アカウントについて報告された 1 ウィンドウを、複数のスナップショットにわたって追跡する状態
 *
 * ストアが復元した状態を検証できるよう、型を公開する
 */
export interface SeriesState {
	// {@link seriesKey}: the provider's kind and scope; the identity of one reported window across snapshots.
	key: string;
	kind: WindowKind;
	scope?: string;
	resetReported: boolean;
	// The disclosed or nominal length; an observed reset-to-reset length is not used for it.
	lengthMs?: number;
	// Last reported reset, for classifying an `other` window by its observed length.
	lastReset?: number;
	// A start-less series anchors when this first observed reset is reached (R1).
	pendingR1?: number;
	anchored: boolean;

	// First observation of a series that appeared after the account's first
	// snapshot. Its earlier requests were not counted for it, so its
	// first real entry may not claim to count from before this instant.
	countFloor?: number;
	window0?: string;
	open?: string;
	// End of the last real entry, when the series has no open entry .
	lastEnd?: number;
	held?: Omit<HeldSum, "kind" | "scope">;

	// The account's latest snapshot did not report this window (a renamed
	// scope, a model dropped from Antigravity's list, a bucket a provider
	// omits for one fetch). It keeps counting into whatever target it already
	// has, its open entry, open Window 0 or held sum, until that ends, so a
	// one-fetch omission loses nothing; it creates nothing new: no chained
	// entry, Window 0, held sum or redemption split. It resumes by the normal rules when a later
	// snapshot reports it again.
	absent?: true;

	// A request applicable to this series was turned away while it was
	// absent with nothing to count into. The next entry it opens then counts
	// from its own opening observation, not from the previous end, so it
	// never claims coverage of requests it did not receive.
	turnedAway?: true;

	// Ids of the series' entries still in memory. While the series is
	// unclassified this also keeps drained ids, so the reclassification event
	// can name already saved entries, which become visible too.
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
	// Latest instant applied; absent before the first event (JSON has no -Infinity).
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
	// Every entry of the series, including ones already drained by {@link WindowTracker.drainClosed}.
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
	// When tracking started; nothing earlier is counted or anchors a window.
	trackingStartedAt: number;
	// Per-provider clear instants; nothing earlier is counted or anchors a window.
	clearedAt?: Partial<Record<TrackedProvider, number>>;
	state?: TrackerState;

	// Called once each time an entry leaves `open`; the store saves at window close. Like `onReclassify`, it runs after the operation that caused it
	// has finished, so it may call back into the tracker; its errors go to
	// `onWarn` and never reach the tracker's caller.
	onClose?: (entry: WindowUsageEntry) => void;
	// Called when a series is classified, naming its entries, drained ones included.
	onReclassify?: (change: Reclassification) => void;
	// Called when a series' held sum is promoted into a newly opened real entry.
	onHeldPromote?: (promotion: HeldPromotion) => void;
	// Rejected counts and callback errors.
	onWarn?: (message: string) => void;
}
