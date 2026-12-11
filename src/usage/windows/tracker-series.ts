import type { UsageWindow } from "../../core/usage-types.js";
import { windowApplies } from "../../core/window-match.js";
import {
	DISCLOSED_START_SOURCE,
	NOMINAL_LENGTH_MS,
	RESET_MATCH_TOLERANCE_MS,
	type TrackedProvider,
	type WindowKind,
} from "../constants.js";
import { addModels } from "./token-counts.js";
import { KEY_SEPARATOR, scopeField } from "./tracker-base.js";
import { TargetsLayer } from "./tracker-targets.js";
import type { Start } from "./tracker-windows.js";
import {
	classifyLength,
	classifyWindow,
	validLength,
} from "./window-classify.js";
import type {
	AccountState,
	HeldPromotion,
	Reclassification,
	SeriesState,
	TokenCounts,
	WindowUsageEntry,
} from "./window-types.js";

/**
 * 系列の対応付け・リセット適用・時間経過による遷移を担う中間クラス
 */
export abstract class SeriesLayer extends TargetsLayer {
	protected advanceTo(now: number): number {
		if (!Number.isFinite(now)) {
			return this.now;
		}
		this.now = Math.max(this.now, now);
		for (const state of this.accounts.values()) {
			for (const series of state.series) {
				this.advanceSeries(state, series);
			}
		}
		return this.now;
	}

	protected matchSeries(
		state: AccountState,
		windows: readonly UsageWindow[],
	): { window: UsageWindow; series: SeriesState | undefined }[] {
		const pairs = windows
			.flatMap((window, index) =>
				state.series
					.filter((series) => series.key === seriesKey(window))
					.map((series) => ({
						index,
						series,
						score: pairScore(series, window),
					})),
			)
			.sort((a, b) => a.score[0] - b.score[0] || a.score[1] - b.score[1]);
		const matched = new Map<number, SeriesState>();
		const taken = new Set<SeriesState>();
		for (const { index, series } of pairs) {
			if (matched.has(index) || taken.has(series)) {
				continue;
			}
			matched.set(index, series);
			taken.add(series);
		}
		return windows.map((window, index) => ({
			window,
			series: matched.get(index),
		}));
	}

	protected upsertSeries(
		state: AccountState,
		window: UsageWindow,
		existing: SeriesState | undefined,
		at: number,
	): SeriesState {
		let series = existing;
		if (series === undefined) {
			series = {
				key: seriesKey(window),
				kind: "unclassified",
				resetReported: false,
				anchored: false,
				entryIds: [],
				...scopeField(window.scope),
				...(state.snapshotSeen ? { countFloor: at } : {}),
			};
			state.series.push(series);
		}
		const reset = futureReset(window, at);
		const disclosed = validLength(window.durationMs);
		this.reclassify(state, series, classifyWindow(window));
		if (disclosed !== undefined) {
			series.lengthMs = disclosed;
		} else if (
			series.kind === "unclassified" &&
			reset !== undefined &&
			series.lastReset !== undefined &&
			series.lastReset <= at &&
			reset - series.lastReset > RESET_MATCH_TOLERANCE_MS &&
			adjacentResets(series.lastReset, reset, at)
		) {
			this.reclassify(state, series, classifyLength(reset - series.lastReset));
		}
		series.resetReported = reset !== undefined;
		if (disclosed === undefined) {
			const nominal = NOMINAL_LENGTH_MS[series.kind];
			if (nominal !== undefined) {
				series.lengthMs ??= nominal;
			}
		}
		if (reset !== undefined) {
			series.lastReset = reset;
		}
		return series;
	}

	protected reclassify(
		state: AccountState,
		series: SeriesState,
		kind: WindowKind,
	): void {
		if (kind === "unclassified" || series.kind !== "unclassified") {
			return;
		}
		series.kind = kind;
		for (const id of series.entryIds) {
			const entry = this.entryById.get(id);
			if (entry !== undefined) {
				entry.kind = kind;
			}
		}
		const change: Reclassification = {
			provider: state.provider,
			account: state.account,
			kind,
			ids: [...series.entryIds],
		};
		series.entryIds = series.entryIds.filter((id) => this.entryById.has(id));
		const notify = this.options.onReclassify;
		if (notify !== undefined && change.ids.length > 0) {
			this.notifications.push(() => {
				notify(change);
			});
		}
	}

	protected splitPending(state: AccountState): void {
		const pending = this.lookup(state.pending);
		delete state.pending;
		if (pending === undefined) {
			return;
		}
		this.entryById.delete(pending.id);
		for (const series of state.series) {
			const models: Record<string, TokenCounts> = {};
			addModels(models, pending.models, (model) =>
				windowApplies(series, model, state.provider),
			);
			if (Object.keys(models).length === 0) {
				continue;
			}
			const window0 = this.createWindow0(
				state,
				series.kind,
				series.scope,
				pending.countedFrom,
			);
			window0.models = models;
			for (const [day, sums] of Object.entries(pending.days ?? {})) {
				const applicable = Object.fromEntries(
					Object.entries(sums).filter(([model]) =>
						windowApplies(series, model, state.provider),
					),
				);
				if (Object.keys(applicable).length > 0) {
					const days = window0.days ?? {};
					window0.days = days;
					days[day] = structuredClone(applicable);
				}
			}
			if (pending.lastAddedAt !== undefined) {
				window0.lastAddedAt = pending.lastAddedAt;
			}
			this.attachWindow0(series, window0);
		}
	}

	protected applyReset(
		state: AccountState,
		series: SeriesState,
		window: UsageWindow,
		at: number,
	): void {
		const reset = futureReset(window, at);
		if (reset === undefined) {
			return;
		}
		const start = startFor(state.provider, series.kind, window, reset);
		const open = this.openEntry(series);
		if (open?.resetsAt !== undefined) {
			this.compareReset(state, series, open, open.resetsAt, reset, start, at);
		} else if (open !== undefined) {
			learnReset(open, reset, start);
		} else if (series.anchored) {
			this.reopen(state, series, start ?? observedStart(at), reset, at);
		} else if (start === undefined) {
			series.pendingR1 = reset;
		} else {
			this.anchor(state, series, start, reset, at);
		}
	}

	protected recordQuotaPercent(
		series: SeriesState,
		window: UsageWindow,
		at: number,
	): void {
		const pct = clampPercent(window.usedPercent);
		if (pct === undefined) {
			return;
		}
		const target =
			this.openEntry(series) ??
			(!series.anchored ? this.lookup(series.window0) : undefined);
		if (target === undefined) {
			return;
		}
		if (target.quotaObservedAt === undefined || at >= target.quotaObservedAt) {
			target.quotaUsedPercent = pct;
			target.quotaObservedAt = at;
		}
		target.quotaPeakPercent =
			target.quotaPeakPercent === undefined
				? pct
				: Math.max(target.quotaPeakPercent, pct);
	}

	protected compareReset(
		state: AccountState,
		series: SeriesState,
		open: WindowUsageEntry,
		knownReset: number,
		reset: number,
		start: Start | undefined,
		at: number,
	): void {
		const [low, high] = open.resetRange ?? [knownReset, knownReset];
		if (
			reset >= high - RESET_MATCH_TOLERANCE_MS &&
			reset <= low + RESET_MATCH_TOLERANCE_MS
		) {
			open.resetsAt = reset;
			open.resetRange = [Math.min(low, reset), Math.max(high, reset)];
			return;
		}
		this.endEarly(open, at, "detected");
		this.openReal(state, series, start ?? observedStart(at), at, reset);
	}

	protected reopen(
		state: AccountState,
		series: SeriesState,
		start: Start,
		reset: number,
		at: number,
	): void {
		const held = series.held;
		delete series.held;
		const countedFrom =
			held?.countedFrom ??
			(series.turnedAway === true
				? at
				: Math.max(start.startsAt, series.lastEnd ?? Number.NEGATIVE_INFINITY));
		const entry = this.openReal(state, series, start, countedFrom, reset);
		if (held !== undefined) {
			addModels(entry.models, held.models);
			if (held.days !== undefined) {
				entry.days = structuredClone(held.days);
			}
			entry.lastAddedAt = held.lastAddedAt;
			const notify = this.options.onHeldPromote;
			if (notify !== undefined) {
				const promotion: HeldPromotion = {
					provider: state.provider,
					account: state.account,
					seriesKey: series.key,
					entryId: entry.id,
				};
				this.notifications.push(() => {
					notify(promotion);
				});
			}
		}
	}

	protected anchor(
		state: AccountState,
		series: SeriesState,
		start: Start,
		reset: number,
		at: number,
	): void {
		const hadWindow0 = this.closeWindow0(series, at);
		const countedFrom =
			hadWindow0 || series.turnedAway === true
				? at
				: Math.max(
						start.startsAt,
						this.cutoff(state.provider),
						series.countFloor ?? Number.NEGATIVE_INFINITY,
					);
		this.openReal(state, series, start, countedFrom, reset);
	}

	protected advanceSeries(state: AccountState, series: SeriesState): void {
		while (
			this.chainAtReset(state, series) ||
			this.closeStale(series) ||
			this.reachR1(state, series)
		) {
			/* 条件式が次の遷移を適用するため、本体では状態を更新しない */
		}
	}

	protected chainAtReset(state: AccountState, series: SeriesState): boolean {
		const open = this.openEntry(series);
		if (open?.resetsAt === undefined || open.resetsAt > this.now) {
			return false;
		}
		const reset = open.resetsAt;
		this.close(open, "closed");
		if (series.absent === true) {
			this.endSeries(series, reset);
		} else {
			this.openReal(
				state,
				series,
				{ startsAt: reset, startSource: "previous-reset" },
				reset,
			);
		}
		return true;
	}

	protected closeStale(series: SeriesState): boolean {
		const open = this.openEntry(series);
		if (
			open === undefined ||
			open.resetsAt !== undefined ||
			open.startsAt === undefined ||
			series.lengthMs === undefined
		) {
			return false;
		}
		const end = open.startsAt + series.lengthMs;
		if (end > this.now) {
			return false;
		}
		open.endedAt = end;
		this.close(open, "closed");
		this.endSeries(series, end);
		return true;
	}

	protected reachR1(state: AccountState, series: SeriesState): boolean {
		const r1 = series.pendingR1;
		if (
			series.anchored ||
			series.absent === true ||
			r1 === undefined ||
			r1 > this.now
		) {
			return false;
		}
		delete series.pendingR1;
		if (
			(this.lookup(series.window0)?.lastAddedAt ?? Number.NEGATIVE_INFINITY) >=
			r1
		) {
			return true;
		}
		this.closeWindow0(series, r1);
		this.openReal(
			state,
			series,
			{ startsAt: r1, startSource: "previous-reset" },
			series.turnedAway === true ? this.now : r1,
		);
		return true;
	}

	protected endSeries(series: SeriesState, end: number): void {
		delete series.open;
		series.lastEnd = end;
	}
}

function seriesKey(window: UsageWindow): string {
	return [window.kind, window.scope ?? ""].join(KEY_SEPARATOR);
}

/**
 * ウィンドウが同じキーを持つ系列の続きかを判定するスコア
 */
function pairScore(
	series: SeriesState,
	window: UsageWindow,
): [lengthMismatch: number, resetDistanceMs: number] {
	const length = validLength(window.durationMs);
	const mismatch =
		length !== undefined &&
		series.lengthMs !== undefined &&
		length !== series.lengthMs
			? 1
			: 0;
	const reset = window.resetsAt;
	const distance =
		reset === undefined || series.lastReset === undefined
			? Number.POSITIVE_INFINITY
			: Math.abs(reset - series.lastReset);
	return [mismatch, distance];
}

/**
 * `at` に初めて報告されたリセット時刻 R2 が、前のリセット時刻 R1 に始まった
 * ウィンドウを終えるものか、つまり R2 − R1 が 1 ウィンドウ分の長さかを判定する
 */
function adjacentResets(r1: number, r2: number, at: number): boolean {
	return at >= r1 && at < r2 && (at - r1) * 2 < r2 - r1;
}

/**
 * 代わりに使う開始時刻
 */
function observedStart(at: number): Start {
	return { startsAt: at, startSource: "observed" };
}

/**
 * リセット時刻が報告され、かつ観測時刻より後なら、そのリセット時刻を返す
 */
function futureReset(window: UsageWindow, at: number): number | undefined {
	const reset = window.resetsAt;
	return reset !== undefined && Number.isFinite(reset) && reset > at
		? reset
		: undefined;
}

/**
 * 開いているエントリにリセット時刻がなければ記録する
 */
function learnReset(
	open: WindowUsageEntry,
	reset: number,
	start: Start | undefined,
): void {
	open.resetsAt = reset;
	open.resetRange = [reset, reset];
	if (
		start !== undefined &&
		open.startSource === "previous-reset" &&
		start.startSource !== "nominal"
	) {
		Object.assign(open, start);
	}
}

/**
 * プロバイダーの有限な使用率を [0, 100] の範囲に収める
 */
function clampPercent(value: number | undefined): number | undefined {
	if (typeof value !== "number" || !Number.isFinite(value)) {
		return undefined;
	}
	return Math.min(100, Math.max(0, value));
}

/**
 * 開示値または公称値から開始時刻を求める
 */
function startFor(
	provider: TrackedProvider,
	kind: WindowKind,
	window: UsageWindow,
	reset: number,
): Start | undefined {
	const disclosed = DISCLOSED_START_SOURCE[provider];
	const length = validLength(window.durationMs);
	if (disclosed !== undefined && length !== undefined) {
		return { startsAt: reset - length, startSource: disclosed };
	}
	const nominal = NOMINAL_LENGTH_MS[kind];
	return nominal === undefined
		? undefined
		: { startsAt: reset - nominal, startSource: "nominal" };
}
