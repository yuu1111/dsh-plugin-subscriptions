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

	advance(now: number): number {
		return this.operation(() => this.advanceTo(now));
	}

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

	state(): TrackerState {
		return structuredClone({
			v: 1 as const,
			...(Number.isFinite(this.now) ? { now: this.now } : {}),
			accounts: [...this.accounts.values()],
			entries: [...this.entryById.values()],
		});
	}
}
