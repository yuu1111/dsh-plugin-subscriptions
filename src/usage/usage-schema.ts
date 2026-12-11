import type { TrackedProvider } from "./constants.js";
import type {
	AccountState,
	TokenCounts,
	WindowUsageEntry,
} from "./windows/window-types.js";

export type { TrackedProvider } from "./constants.js";

/**
 * 1エントリのモデル別合計
 */
export type ModelSums = Record<string, TokenCounts>;

/**
 * UTC 日ごとのモデル別合計
 */
export type DaySums = Record<string, ModelSums>;

/**
 * `meta.json`.
 */
export interface UsageMeta {
	v: 1;
	trackingStartedAt: number;
	clearedAt: Partial<Record<TrackedProvider, number>>;
}

/**
 * `<provider>/open.json`
 *
 * 開いているエントリと、トラッカーが保持する対象プロバイダーのアカウント別のウィンドウ状態
 */
export interface OpenFile {
	v: 1;
	clearedAt?: number;
	entries: WindowUsageEntry[];
	accounts: AccountState[];
}

/**
 * `<provider>/pre-tracking.json`
 *
 * プロバイダー 1 件の `trackingStartedAt` より前の
 * 使用量を、UTC の日付・モデルごとに保持する
 *
 * 保存するのは重複しない集計区分だけ
 * DSH のログにはキャッシュ書き込みの保持期間がないため、Claude も含めて
 * 期間別の内訳は持たず、アカウントやセッションも保持しない
 *
 * バージョン 2 のファイルには `days` だけを保存する
 *
 * `models` は読み込み時にその合計を
 * 求めるので、両者が食い違うことはない
 *
 * バージョン 1 のファイル（モデルごとの合計だけで、
 * 日別データはない）も読み込めるため、以前の履歴の合計は引き続き表示される
 * 日別データを補うためにスキャンを再実行する
 */
export interface PreTrackingTotal {
	v: 1 | 2;
	trackingStartedAt: number;
	days: DaySums;
	models: ModelSums;
}
