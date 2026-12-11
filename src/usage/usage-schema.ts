// The on-disk shapes of the usage store and their allowlist. Pure: parsing, validation and sum arithmetic only.
//
// Every entry is rebuilt from named keys before it is written, and every
// loaded value is validated, so a field the schema does not name (a prompt,
// a token, a per-request time) can never reach a file, and a damaged file
// cannot feed the tracker malformed state.

import type { TrackedProvider } from "./constants.js";
import type {
	AccountState,
	TokenCounts,
	WindowUsageEntry,
} from "./window-types.js";

export type { TrackedProvider } from "./constants.js";

/**
 * 1 エントリのモデル別合計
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

	// The provider's `clearedAt` its writer knew. Window state written before
	// a clear would re-open windows from snapshots taken before it,
	// so the purge drops `accounts` unless this matches the clear.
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
	// The tracking start this total was folded up to (exclusive).
	trackingStartedAt: number;
	// UTC day sums. Empty for a version 1 total, which stored only `models`.
	days: DaySums;
	// The provider's sums per model.
	models: ModelSums;
}
