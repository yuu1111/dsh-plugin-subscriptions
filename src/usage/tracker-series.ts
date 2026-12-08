import type { UsageWindow } from "../core/usage-types.js";
import { windowApplies } from "../core/window-match.js";
import {
	DISCLOSED_START_SOURCE,
	NOMINAL_LENGTH_MS,
	RESET_MATCH_TOLERANCE_MS,
	type TrackedProvider,
	type WindowKind,
} from "./constants.js";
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
	// Move the clock to `now` (never backwards) and apply what became due. A
	// non-finite instant is ignored: `+Infinity` would close every window at
	// once, and the clock could never come back from it.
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

	// Pair each window of a snapshot with the account's existing series.
	//
	// A series is identified by the provider's kind and scope ({@link seriesKey}).
	// Keying by order or by disclosed class instead would re-key a series when
	// a provider reorders windows or starts or stops disclosing `durationMs`
	// (Grok's legacy billing never does), and the abandoned series would keep
	// counting: one request in two windows, which no per-request record could
	// undo. Several windows with one key in a snapshot (two unscoped
	// `other` windows, from Claude's unknown `limits[]` kinds or Codex's odd
	// lengths) are paired with that key's series as a whole, best pair first
	// ({@link pairScore}), so a newly reported window cannot take an existing
	// window's series and read as its early reset. Windows left over get
	// new series.
	// @returns the windows with their series; `undefined` where a new series is needed.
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

	// Create the series of one reported window if needed, and record what this snapshot says about it.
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
			// an `other` window with no disclosed length is classified by its
			// observed length R2 − R1, only when R1 and R2 end adjacent windows
			// only. Otherwise it stays unclassified until an adjacent pair. A
			// reset within the tolerance of R1 is R1 reported again (jitter),
			// not the next reset, so it measures no length.
			this.reclassify(state, series, classifyLength(reset - series.lastReset));
		}
		series.resetReported = reset !== undefined;
		// A length once disclosed is kept when a later snapshot omits it (Grok's
		// legacy shape); otherwise the nominal length of the kind, if any.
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

	// Classify an unclassified series once (`unclassified` itself is a
	// no-op); its in-memory entries take the kind, ids unchanged, and
	// `onReclassify` names every entry so the store can update the ones already
	// saved. A classified series never changes kind again: a later different
	// disclosed length is read as jitter of the provider's report, not as a
	// different window.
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

	// copy the pending Window 0 into a Window 0 per reported series, per model by `windowApplies`, then discard it.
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

	// One reported window's reset applied to its series; a window with no future reset changes nothing here.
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
		}
		// no derivable start, so the first observed reset R1 is the anchor.
		else if (start === undefined) {
			series.pendingR1 = reset;
		} else {
			this.anchor(state, series, start, reset, at);
		}
	}

	// Record the snapshot's observed quota utilization % (0–100) onto the series' active entry.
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

	// An open entry with a known reset sees `reset`: jitter of the same window, or an early reset.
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
			// matching both ends keeps the whole range within the tolerance,
			// so a reset drifting a little per fetch cannot creep unnoticed.
			open.resetsAt = reset;
			open.resetRange = [Math.min(low, reset), Math.max(high, reset)];
			return;
		}
		// C1, beyond the tolerance, later or earlier, while the open
		// reset has not passed (advance would have closed it otherwise).
		this.endEarly(open, at, "detected");
		this.openReal(state, series, start ?? observedStart(at), at, reset);
	}

	// the first reset reported after the series' last entry ended
	// opens the next window, which takes the held counts. It counts from the
	// first held request; else from the opening observation if a request was
	// turned away meanwhile (it must not claim that request); else from the
	// window's start, but not before the previous entry's end.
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

	// The first real entry of a series with a derivable start. It counts from the anchoring observation when a Window 0
	// closes there, or when a request was turned away before it (it must not
	// claim that request); otherwise from max(start, tracking start or clear,
	// the series' first observation).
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

	// Apply the transitions due by `this.now` to one series, oldest first, until none is due.
	protected advanceSeries(state: AccountState, series: SeriesState): void {
		while (
			this.chainAtReset(state, series) ||
			this.closeStale(series) ||
			this.reachR1(state, series)
		) {
			// Each call applies one transition; the window it opens may be due too.
		}
	}

	// an open entry whose reset is reached closes there, and the next window opens from it.
	protected chainAtReset(state: AccountState, series: SeriesState): boolean {
		const open = this.openEntry(series);
		if (open?.resetsAt === undefined || open.resetsAt > this.now) {
			return false;
		}
		const reset = open.resetsAt;
		this.close(open, "closed");
		// An absent series opens nothing; a later report reopens it.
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

	// a chained entry whose reset was never reported closes at its
	// start + length, kept even when empty, with no chaining across missed
	// windows. A series with no disclosed or nominal length (monthly or
	// unclassified without `durationMs`) never does: it stays open, still
	// counting, until the next observed reset closes it.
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

	// a start-less series anchors exactly at its first observed reset R1
	// once R1 is reached. An absent series opens nothing, so if R1
	// passes while it is absent, it waits until the window is reported again.
	// - If its Window 0 kept counting past R1 meanwhile, the split at
	//   R1 is no longer exact, and Window 0 closes only at an exact R1 (plan
	//   §3.3): R1 is dropped and the next reported reset anchors instead.
	// - If a request was turned away (no Window 0), the entry still starts at
	//   R1 but counts from its own opening, like {@link anchor}, so it never
	//   claims that request.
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

	// The series has no open entry from `end` until a reported reset reopens it .
	protected endSeries(series: SeriesState, end: number): void {
		delete series.open;
		series.lastEnd = end;
	}
}

/** The identity of one reported window: the provider's kind and scope (see `WindowTracker.matchSeries`). */
function seriesKey(window: UsageWindow): string {
	return [window.kind, window.scope ?? ""].join(KEY_SEPARATOR);
}

/**
 * How well a window continues a series of its key, lower first: a differing
 * disclosed length first (both sides disclose and disagree, so it is most
 * likely another window), then the distance between resets (a reset moves
 * only on an early reset). A window or series without a reset is
 * furthest. The order of the snapshot never matters.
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
 * Whether the reset R2, first reported at `at`, ends the window that began
 * at the previous reset R1, so R2 − R1 is one window's length.
 *
 * The decided condition is "a snapshot fetched after R1 and before R2
 * reported R2". Alone, that does not exclude a gap: a daily quota fetched
 * on day 0 (R1 = day 1) and next on day 7 (R2 = day 8) meets it. Seeing R2
 * in the first half of [R1, R2) does: if unobserved resets fell between
 * R1 and R2, the windows would be at most half of R2 − R1 long (equal
 * lengths, as every classified kind has), and the window ending at R2
 * could not contain `at`. A later first sighting waits for the next pair.
 */
function adjacentResets(r1: number, r2: number, at: number): boolean {
	return at >= r1 && at < r2 && (at - r1) * 2 < r2 - r1;
}

/** The fallback start: the instant the window was observed to begin. */
function observedStart(at: number): Start {
	return { startsAt: at, startSource: "observed" };
}

/** The window's reset when reported and still ahead of the observation; a passed reset anchors nothing. */
function futureReset(window: UsageWindow, at: number): number | undefined {
	const reset = window.resetsAt;
	return reset !== undefined && Number.isFinite(reset) && reset > at
		? reset
		: undefined;
}

/**
 * An open entry with no reset yet (chained, R1-anchored or redeemed)
 * learns it. A rule-4 start (`previous-reset`) is replaced only by a
 * provider-disclosed one (rules 1–2): a nominal start is a guess, and an
 * exact redemption instant is better than either.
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

/** Clamp a finite provider percentage to [0, 100]; ignore NaN/Infinity. */
function clampPercent(value: number | undefined): number | undefined {
	if (typeof value !== "number" || !Number.isFinite(value)) {
		return undefined;
	}
	return Math.min(100, Math.max(0, value));
}

/** Use the disclosed or nominal start; otherwise the series waits for an observed reset. */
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
