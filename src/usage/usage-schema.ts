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
 * Per-model sums of one entry.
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
 * `<provider>/open.json`: open entries plus the tracker's window state of the provider's accounts.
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
 * `<provider>/pre-tracking.json`: one provider's usage from before
 * `trackingStartedAt`, per UTC day and model. It holds the disjoint buckets
 * only: DSH logs never record the cache-write duration, so there is no
 * split, Claude included, and no account or session.
 *
 * A version 2 file stores only `days`; `models` is their sum, derived on read
 * so the two can never disagree. A version 1 file (one total per model, no
 * days) still reads, so its earlier-history total stays visible, and the scan
 * runs again to fill in the days.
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
