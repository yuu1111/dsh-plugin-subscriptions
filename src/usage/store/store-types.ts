import type { SeriesState, WindowUsageEntry } from "../windows/window-types.js";
import type { UsageFileSystem } from "./usage-files.js";

/**
 * WindowStore の生成オプション
 */
export interface WindowStoreOptions {
	// The usage directory; defaults to `dshHomePath('plugins', 'subscriptions', 'usage')`, resolved at construction.
	dir?: string;
	fs?: UsageFileSystem;
	// The clock for tracking start, lock age, the timer-driven advance and dispose.
	now?: () => number;
	onWarn?: (message: string) => void;
	saveDelayMs?: number;
	lockStaleMs?: number;
	advanceIntervalMs?: number;
}

/**
 * 1 つのプロバイダーの保存が終わった形
 */
export type SaveOutcome = "saved" | "held" | "failed";

/**
 * エントリのうち、モデル別とデイリーの合計だけを取り出した形
 */
export type Aggregate = Pick<WindowUsageEntry, "models" | "days">;

/**
 * 系列が保持している合計
 */
export type Held = NonNullable<SeriesState["held"]>;

/**
 * 年ファイルへ書く閉じたエントリと、保存済みの写しに足す delta
 */
export interface ClosedWrite {
	entry: WindowUsageEntry;
	delta: Aggregate;
	// Still open here but already closed by another process: only the delta is added, the stored line's fields stay.
	intoExisting?: true;
}

/**
 * 1 つのプロバイダーの保存で、開いたままにするエントリと閉じるエントリ
 */
export interface WritePlan {
	open: Map<string, WindowUsageEntry>;
	closed: ClosedWrite[];
}

/**
 * planWrite へ渡す、このプロセスの見方とディスク上の状態
 */
export interface WriteInput {
	inMemory: readonly WindowUsageEntry[];
	closing: readonly WindowUsageEntry[];
	fileEntries: readonly WindowUsageEntry[];
	stored: ReadonlyMap<string, WindowUsageEntry>;
	stale: ReadonlySet<string>;
	cutoff: number;
	baseline: ReadonlyMap<string, Aggregate>;
	transfers: ReadonlyMap<string, Aggregate>;
	closedElsewhere: ReadonlySet<string>;
}
