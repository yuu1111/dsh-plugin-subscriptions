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
 * 開いているエントリと、トラッカーが保持する対象プロバイダーのアカウント別のウィンドウ状態
 */
export interface OpenFile {
	v: 1;
	clearedAt?: number;
	entries: WindowUsageEntry[];
	accounts: AccountState[];
}

/**
 * `<provider>/pre-tracking.json` には、追跡開始前の使用量を UTC 日別・モデル別の `days` として保存し、`models` は読み込み時に集計する
 */
export interface PreTrackingTotal {
	v: 2;
	trackingStartedAt: number;
	days: DaySums;
	models: ModelSums;
}
