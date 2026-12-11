// The usage window tracker turns observed quota snapshots
// into window boundaries and places finished requests' token counts into
// one aggregate entry per account, window kind and scope.
//
// The tracker is pure and synchronous. It owns no clock, timer, file or
// network access: every method takes the instant it applies at, and the
// caller supplies it. The store handles persistence. Entries leave memory through
// {@link WindowTracker.drainClosed}.
//
// Model of one account:
// - Before the account's first snapshot its kinds are unknown, so counts go
//   to one account-level Window 0 of kind `pending`.
// - Each reported window is a *series*, keyed by the provider's own kind and
//   scope, because an `other` window's tracker kind can change once its
//   observed length classifies it while it stays the same window.
// - A series is first *unanchored*: counts go to its Window 0. It anchors at
//   the first snapshot that reports a reset and a start from rules 1–3, or
//   at the first reported reset R1 when no start is derivable. From then on
//   it always has an open real entry, except after a chained entry with no
//   reported reset has outlived its length: then counts are held
//   until the next snapshot opens a window.
import type { ProviderUsage } from "../../core/usage-types.js";
import { REDEMPTION_RESET_KINDS } from "../constants.js";
import { emptyCounts, validCounts } from "./token-counts.js";
import { accountKey, scopeField } from "./tracker-base.js";
import { SeriesLayer } from "./tracker-series.js";
import { isTrackedProvider } from "./window-classify.js";
import type {
	HeldSum,
	ObservedWindow,
	TokenCounts,
	TrackerState,
	WindowUsageEntry,
} from "./window-types.js";

/**
 * アカウントごとの使用量ウィンドウを追跡する
 */
export class WindowTracker extends SeriesLayer {
	// Record one completed usage fetch, observed at `observedAt` (the fetch
	// completion time). Opens, updates, chains or ends entries; never
	// throws for an untracked provider or an unsupported snapshot.
	observe(
		provider: string,
		account: string,
		snapshot: ProviderUsage,
		observedAt: number,
	): void {
		if (!this.admits(provider, observedAt)) {
			return;
		}
		const windows = snapshot.windows ?? [];
		if (!snapshot.supported || windows.length === 0) {
			return;
		}
		this.operation(() => {
			const at = this.advanceTo(observedAt);
			const state = this.accountState(provider, account);
			const observed = this.matchSeries(state, windows).map(
				({ window, series }) => ({
					window,
					series: this.upsertSeries(state, window, series, at),
				}),
			);
			const reported = new Set(observed.map(({ series }) => series));
			for (const series of state.series) {
				if (reported.has(series)) {
					delete series.absent;
				} else {
					series.absent = true;
				}
			}
			// A series reported again applies what came due while it was absent
			// (its R1, see `reachR1`) before this snapshot's reset replaces it.
			for (const series of reported) {
				this.advanceSeries(state, series);
			}
			if (!state.snapshotSeen) {
				state.snapshotSeen = true;
				this.splitPending(state);
			}
			for (const { window, series } of observed) {
				this.applyReset(state, series, window, at);
				this.recordQuotaPercent(series, window, at);
			}
		});
	}

	// Add one finished request's counts for `model`, finished at `finishedAt`,
	// to every window of the account it applies to.
	// @returns the ids of the entries that received the counts; held counts
	//   and ignored requests return none.
	add(
		provider: string,
		account: string,
		model: string,
		finishedAt: number,
		counts: TokenCounts,
	): string[] {
		if (!this.admits(provider, finishedAt) || emptyCounts(counts)) {
			return [];
		}
		if (!validCounts(counts)) {
			this.warn(
				`usage counts rejected for ${provider}/${model}: every bucket must be a non-negative safe integer`,
			);
			return [];
		}
		return this.operation(() => {
			// Time advances to `finishedAt` even when the chunk is then rejected
			// That is an observation of the clock, not of the chunk.
			const at = this.advanceTo(finishedAt);
			const state = this.accountState(provider, account);
			const date = new Date(finishedAt);
			const day =
				Number.isFinite(date.getTime()) &&
				date.getUTCFullYear() >= 0 &&
				date.getUTCFullYear() <= 9999
					? date.toISOString().slice(0, 10)
					: undefined;
			return state.snapshotSeen
				? this.addToSeries(state, model, counts, at, day)
				: this.addToPending(state, model, counts, at, day);
		});
	}

	// A credit redeemed through the plugin at `at` (confirmed success only):
	// the account's open 5-hour and weekly entries end early, exactly, and new
	// entries open from `at`. An absent series
	// is skipped because it creates no new entry; its open entry keeps
	// counting, and the moved reset is applied by the snapshot rules
	// once the window is reported again.
	redeem(provider: string, account: string, at: number): void {
		if (!this.admits(provider, at)) {
			return;
		}
		this.operation(() => {
			const instant = this.advanceTo(at);
			const state = this.accounts.get(accountKey(provider, account));
			if (state === undefined) {
				return;
			}
			for (const series of state.series) {
				const open = this.openEntry(series);
				if (
					open === undefined ||
					series.absent === true ||
					!REDEMPTION_RESET_KINDS.includes(series.kind)
				) {
					continue;
				}
				this.endEarly(open, instant, "redemption");
				this.openReal(
					state,
					series,
					{ startsAt: instant, startSource: "redemption" },
					instant,
				);
			}
		});
	}

	// Apply every transition due by `now`: resets reached (even with
	// no request), first resets R1 reached, and stale chained entries closed
	// at start + length. Called by every mutating method first; the store also calls
	// it from a timer so windows close on time without traffic.
	// @returns the instant applied (never earlier than one already applied).
	advance(now: number): number {
		return this.operation(() => this.advanceTo(now));
	}

	// Forget one provider's memory after a clear at `clearedAt`; later Window
	// 0 are `cleared`. Notifications already queued for it are
	// still delivered; the store's `clearedAt` cut-off drops them.
	clear(provider: string, clearedAt: number): void {
		if (!isTrackedProvider(provider)) {
			return;
		}
		this.clearedAt[provider] = Math.max(
			this.clearedAt[provider] ?? Number.NEGATIVE_INFINITY,
			clearedAt,
		);
		for (const [key, state] of this.accounts) {
			if (state.provider === provider) {
				this.accounts.delete(key);
			}
		}
		for (const [id, entry] of this.entryById) {
			if (entry.provider === provider) {
				this.entryById.delete(id);
			}
		}
	}

	// Copies of the entries in memory (open and not yet drained), oldest `countedFrom` first.
	entries(provider?: string, account?: string): WindowUsageEntry[] {
		return [...this.entryById.values()]
			.filter(
				(entry) =>
					(provider === undefined || entry.provider === provider) &&
					(account === undefined || entry.account === account),
			)
			.sort((a, b) => a.countedFrom - b.countedFrom)
			.map((entry) => structuredClone(entry));
	}

	// The windows the account's latest snapshot reported, with what it said; stored entries of others stay in `entries`.
	observedWindows(provider: string, account: string): ObservedWindow[] {
		return (this.accounts.get(accountKey(provider, account))?.series ?? [])
			.filter((series) => series.absent !== true)
			.map((series) => ({
				kind: series.kind,
				...scopeField(series.scope),
				resetReported: series.resetReported,
				...(series.lengthMs === undefined ? {} : { lengthMs: series.lengthMs }),
			}));
	}

	// Counts held between a stale chained entry and the next snapshot.
	heldSums(provider: string, account: string): HeldSum[] {
		return (
			this.accounts.get(accountKey(provider, account))?.series ?? []
		).flatMap((series) =>
			series.held === undefined
				? []
				: [
						{
							kind: series.kind,
							...scopeField(series.scope),
							...structuredClone(series.held),
						},
					],
		);
	}

	// Remove the closed and ended-early entries from memory and return them, for the store to append.
	drainClosed(): WindowUsageEntry[] {
		const closed = [...this.entryById.values()].filter(
			(entry) => entry.status !== "open",
		);
		for (const entry of closed) {
			this.entryById.delete(entry.id);
		}
		const drained = new Set(closed.map((entry) => entry.id));
		for (const state of this.accounts.values()) {
			for (const series of state.series) {
				if (series.kind !== "unclassified") {
					series.entryIds = series.entryIds.filter((id) => !drained.has(id));
				}
			}
		}
		return closed;
	}

	// A JSON-serialisable deep copy of the whole tracker memory. The store persists
	// the open entries from this (not by merging ids), because a pending
	// Window 0 copied into per-kind Window 0 entries is discarded without an
	// event.
	state(): TrackerState {
		return structuredClone({
			v: 1 as const,
			...(Number.isFinite(this.now) ? { now: this.now } : {}),
			accounts: [...this.accounts.values()],
			entries: [...this.entryById.values()],
		});
	}
}
