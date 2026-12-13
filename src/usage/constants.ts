import { PROVIDER_IDS, type ProviderId } from "../core/provider-id.js";
import type { UsageWindow } from "../core/usage-types.js";

/**
 * 使用量を集計するサブスクリプション経路
 */
export type TrackedProvider = Exclude<ProviderId, "copilot">;

/**
 * 使用量を追跡するプロバイダーの一覧
 */
export const USAGE_TRACKED_PROVIDERS: readonly TrackedProvider[] =
	PROVIDER_IDS.filter(
		(provider): provider is TrackedProvider => provider !== "copilot",
	);

/**
 * 表示できるウィンドウ種別
 */
export type WindowKind = "5h" | "weekly" | "monthly" | "unclassified";

const HOUR_MS = 60 * 60_000;
const DAY_MS = 24 * HOUR_MS;

/**
 * 分類と公称の開始時刻を求める規則に使うウィンドウ長（ミリ秒）
 */
export const WINDOW_LENGTH_MS = {
	fiveHour: 5 * HOUR_MS,
	weekly: 7 * DAY_MS,
	monthlyMin: 28 * DAY_MS,
	monthlyMax: 31 * DAY_MS,
} as const;

/**
 * 開始時刻の規則 3
 */
export const NOMINAL_LENGTH_MS: Readonly<Partial<Record<WindowKind, number>>> =
	{
		"5h": WINDOW_LENGTH_MS.fiveHour,
		weekly: WINDOW_LENGTH_MS.weekly,
	};

/**
 * プロバイダーが報告するウィンドウ種別と、追跡に使う種別の対応
 *
 * `other` は期間の長さで分類する
 */
export const REPORTED_KIND: Readonly<
	Record<Exclude<UsageWindow["kind"], "other">, WindowKind>
> = {
	session: "5h",
	weekly: "weekly",
};

/**
 * プロバイダーが `UsageWindow.durationMs` でウィンドウ長を開示する場合に、そのプロバイダーと開始時刻の規則を対応付ける
 */
export const DISCLOSED_START_SOURCE: Readonly<
	Partial<Record<TrackedProvider, "disclosed" | "length">>
> = {
	grok: "disclosed",
	codex: "length",
};

/**
 * プラグイン経由で Codex クレジットを引き換えた時点でリセットされるウィンドウ種別
 */
export const REDEMPTION_RESET_KINDS: readonly WindowKind[] = ["5h", "weekly"];

/**
 * リセット時刻を同一とみなすための厳格な許容差
 */
export const RESET_MATCH_TOLERANCE_MS = 60_000;

/**
 * キャッシュ書き込みの内訳を保持期間別に保存する唯一のプロバイダー
 */
export const CACHE_WRITE_SPLIT_PROVIDER: TrackedProvider = "claude";

/**
 * C5 の保存待ち時間
 */
export const USAGE_SAVE_DELAY_MS = 5_000;

/**
 * 使用量のロックが取得されてからこの時間を超えたら、保存中にプロセスが異常終了したとみなしてロックを引き継ぐ
 */
export const USAGE_LOCK_STALE_MS = 10_000;

/**
 * 終了時とクリア時に、ロックを取得できるまで再試行する間隔
 */
export const USAGE_LOCK_POLL_MS = 100;

/**
 * 期限切れの直後に再試行できるよう、ロックの寿命だけでは打ち切らない
 */
export const USAGE_LOCK_WAIT_MS = USAGE_LOCK_STALE_MS + USAGE_LOCK_POLL_MS;

/**
 * 終了時の保存にかける時間の上限
 */
export const USAGE_SHUTDOWN_LOCK_WAITS = 2;

/**
 * リクエストがないときにストアがトラッカーの時刻を進める間隔
 */
export const USAGE_ADVANCE_INTERVAL_MS = 60_000;

/**
 * 使用量ディレクトリ内のファイル名
 */
export const USAGE_FILES = {
	meta: "meta.json",
	open: "open.json",
	preTracking: "pre-tracking.json",
	closedPrefix: "closed-",
	closedSuffix: ".jsonl",
	lockSuffix: ".lock",
	metaLock: "meta",
	tempMark: ".tmp-",
	corruptMark: ".corrupt-",
} as const;

/**
 * DSH ホーム配下の使用量ディレクトリ：`plugins/subscriptions/usage`
 */
export const USAGE_DIR_SEGMENTS = [
	"plugins",
	"subscriptions",
	"usage",
] as const;
