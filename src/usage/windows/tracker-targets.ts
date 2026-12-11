import { windowApplies } from "../../core/window-match.js";
import { addTo, overflows, type Sum, type Target } from "./token-counts.js";
import { WindowsLayer } from "./tracker-windows.js";
import type { AccountState, SeriesState, TokenCounts } from "./window-types.js";

/**
 * リクエストの集計先を決めて加算する中間クラス
 */
export abstract class TargetsLayer extends WindowsLayer {
	// Before the account's first snapshot its kinds are unknown: the request goes to the pending Window 0.
	protected addToPending(
		state: AccountState,
		model: string,
		counts: TokenCounts,
		at: number,
		day: string | undefined,
	): string[] {
		const existing = this.lookup(state.pending);
		if (
			existing !== undefined &&
			this.rejectsOverflow(state, model, counts, [existing])
		) {
			return [];
		}
		const pending =
			existing ?? this.createWindow0(state, "pending", undefined, at);
		state.pending = pending.id;
		addTo(pending, model, counts, at, day);
		return [pending.id];
	}

	// After the first snapshot: into the {@link target} of every series the model applies to.
	protected addToSeries(
		state: AccountState,
		model: string,
		counts: TokenCounts,
		at: number,
		day: string | undefined,
	): string[] {
		const applicable = state.series.filter((series) =>
			windowApplies(series, model, state.provider),
		);
		// check every existing target before anything is created or
		// added, so a rejected chunk changes no window (a target created below
		// starts at zero and cannot overflow).
		const existing = applicable.flatMap(
			(series) => this.existingTarget(series)?.sum ?? [],
		);
		if (this.rejectsOverflow(state, model, counts, existing)) {
			return [];
		}
		const ids: string[] = [];
		for (const series of applicable) {
			const target = this.target(state, series, at);
			if (target === undefined) {
				series.turnedAway = true;
				continue;
			}
			addTo(target.sum, model, counts, at, day);
			if (target.id !== undefined) {
				ids.push(target.id);
			}
		}
		return ids;
	}

	// Whether adding `counts` would pass `MAX_SAFE_INTEGER` in any of `sums`; warns when it would.
	protected rejectsOverflow(
		state: AccountState,
		model: string,
		counts: TokenCounts,
		sums: readonly Sum[],
	): boolean {
		if (!sums.some((sum) => overflows(sum.models, model, counts))) {
			return false;
		}
		this.warn(
			`usage counts rejected for ${state.provider}/${model}: a window sum would pass MAX_SAFE_INTEGER`,
		);
		return true;
	}

	// Where a request for `series` goes: what the series already has
	// ({@link existingTarget}), else a new held sum (anchored) or a
	// new Window 0 (created lazily before anchoring).
	//
	// An absent series creates nothing new (decision T2-4), so with no
	// existing target the request is turned away. What it already has keeps
	// counting, so each entry covers exactly the requests it received.
	// A renamed scope that still matches by `windowApplies` counts
	// into the old target too until it ends or the user clears.
	protected target(
		state: AccountState,
		series: SeriesState,
		at: number,
	): Target | undefined {
		const existing = this.existingTarget(series);
		if (existing !== undefined || series.absent === true) {
			return existing;
		}
		if (series.anchored) {
			series.held = { countedFrom: at, lastAddedAt: at, models: {} };
			return { sum: series.held };
		}
		const window0 = this.createWindow0(state, series.kind, series.scope, at);
		this.attachWindow0(series, window0);
		return { sum: window0, id: window0.id };
	}

	// The series' open real entry; else, once anchored, its held sum; before anchoring, its Window 0.
	protected existingTarget(series: SeriesState): Target | undefined {
		const open = this.openEntry(series);
		if (open !== undefined) {
			return { sum: open, id: open.id };
		}
		if (series.anchored) {
			return series.held === undefined ? undefined : { sum: series.held };
		}
		const window0 = this.lookup(series.window0);
		return window0 === undefined ? undefined : { sum: window0, id: window0.id };
	}
}
