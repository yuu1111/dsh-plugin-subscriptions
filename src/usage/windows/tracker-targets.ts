import { windowApplies } from "../../core/window-match.js";
import { addTo, overflows, type Sum, type Target } from "./token-counts.js";
import { WindowsLayer } from "./tracker-windows.js";
import type { AccountState, SeriesState, TokenCounts } from "./window-types.js";

/**
 * リクエストの集計先を決めて加算する中間クラス
 */
export abstract class TargetsLayer extends WindowsLayer {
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
