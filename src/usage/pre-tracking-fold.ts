/**
 * Pure part of the before-tracking fold: DSH session logs in, per-provider
 * daily and model sums out ({@link PreTrackingFolder}).
 */

import { type TrackedProvider, USAGE_TRACKED_PROVIDERS } from "./constants.js";
import {
	HOST_EVENT,
	HOST_STREAM,
	type HostSessionEvent,
	type HostSessionLog,
	type HostTokenUsage,
} from "./host-events.js";
import { servedModel, usageCounts } from "./request-counts.js";
import { modelsOfDays, pruneModels } from "./schema-sums.js";
import {
	addModel,
	emptyCounts,
	overflows,
	validCounts,
} from "./token-counts.js";
import type { DaySums, ModelSums } from "./usage-schema.js";
import { isTrackedProvider } from "./window-classify.js";
import type { TokenCounts } from "./window-types.js";

/**
 * What the fold of a whole history gives.
 */
export interface PreTrackingFold {
	// Totals per provider and model, the sum of `days`.
	totals: Record<TrackedProvider, ModelSums>;
	// Totals per provider, UTC day and model.
	days: Record<TrackedProvider, DaySums>;
	// Usage samples with no provider at all: in no total, reported as a diagnostic.
	unattributed: number;
	// Usage samples rejected whole: a bucket not a non-negative safe integer, or a sum past `MAX_SAFE_INTEGER`.
	invalid: number;
}

/** A route: the provider and the served model of one usage sample. */
interface Route {
	provider: string;
	model: string;
}

/**
 * The (turn, step) slot of the latest usage sample, and where it was
 * counted. A later sample in the same slot replaces it.
 */
interface Slot {
	turn: number;
	step: number;
	// The provider, model and UTC day the sample was added to; absent when it was not counted.
	counted?: {
		provider: TrackedProvider;
		model: string;
		day: string;
		counts: TokenCounts;
	};
}

/** What {@link PreTrackingFolder.count} returns for a sample rejected whole, as opposed to one merely not counted. */
const REJECTED = Symbol("rejected");

type Json = Record<string, unknown>;

function isObject(value: unknown): value is Json {
	return value !== null && typeof value === "object" && !Array.isArray(value);
}

function routeOf(value: unknown): Route | undefined {
	if (
		!isObject(value) ||
		typeof value.provider !== "string" ||
		value.provider === "" ||
		typeof value.model !== "string"
	) {
		return undefined;
	}
	return { provider: value.provider, model: value.model };
}

/**
 * A DSH token-usage value, or `undefined` when there is none. Its buckets
 * are checked by the caller, so a usage object with a missing required
 * bucket is counted as invalid rather than passed over.
 */
function usageOf(value: unknown): HostTokenUsage | undefined {
	if (!isObject(value)) {
		return undefined;
	}
	const { cacheReadTokens, cacheWriteTokens, reasoningTokens } = value;
	return {
		inputTokens: bucketOf(value.inputTokens),
		outputTokens: bucketOf(value.outputTokens),
		...(cacheReadTokens === undefined || cacheReadTokens === null
			? {}
			: { cacheReadTokens: bucketOf(cacheReadTokens) }),
		...(cacheWriteTokens === undefined || cacheWriteTokens === null
			? {}
			: { cacheWriteTokens: bucketOf(cacheWriteTokens) }),
		...(reasoningTokens === undefined || reasoningTokens === null
			? {}
			: { reasoningTokens: bucketOf(reasoningTokens) }),
	};
}

/** A non-number is not dropped to 0: NaN makes `validCounts` reject the sample instead of counting corrupt usage as none. */
function bucketOf(value: unknown): number {
	return typeof value === "number" ? value : Number.NaN;
}

/** The last raw usage chunk of a compact stream (dsh-llm `lastAssistantStreamChunk(stream, 'usage')`). */
function lastStreamUsage(stream: unknown): HostTokenUsage | undefined {
	if (!Array.isArray(stream)) {
		return undefined;
	}
	for (let at = stream.length - 1; at >= 0; at--) {
		const record: unknown = stream[at];
		if (
			!isObject(record) ||
			record.type !== HOST_STREAM.rawRecord ||
			!isObject(record.chunk)
		) {
			continue;
		}
		if (record.chunk.type === HOST_STREAM.usageChunk) {
			return usageOf(record.chunk.usage);
		}
	}
	return undefined;
}

function isTurnStep(data: Json): data is Json & { turn: number; step: number } {
	return typeof data.turn === "number" && typeof data.step === "number";
}

/**
 * Whether `value` is a finite, non-negative epoch-millisecond time. A stored
 * log carries whatever an earlier DSH wrote, so an event can have `null`
 * (which compares below every number) or another value no day bucket can
 * name; such an event is skipped rather than put in a 1970 bucket.
 */
function isEventTime(value: unknown): value is number {
	return typeof value === "number" && Number.isFinite(value) && value >= 0;
}

/**
 * The UTC date of an event time, 'YYYY-MM-DD', or `undefined` when the time
 * is no date a day bucket can name. The fold rejects such a sample whole, so
 * the daily sums always add up to the model totals.
 */
function utcDay(time: unknown): string | undefined {
	if (!isEventTime(time)) {
		return undefined;
	}
	const date = new Date(time);
	if (!Number.isFinite(date.getTime()) || date.getUTCFullYear() > 9999) {
		return undefined;
	}
	return date.toISOString().slice(0, 10);
}

// 1 つのセッションを畳み込む間に持ち回る経路と slot
interface FoldState {
	context: Route | undefined;
	slot: Slot | undefined;
}

/**
 * 再試行の開始イベントを受けた後の slot を返す
 *
 * dsh-token-meter と同じく、再試行は slot を閉じ、再試行された試行が加算される
 *
 * @param slot - 直前の slot
 * @param data - 再試行開始イベントのデータ
 * @returns 再試行後の slot
 */
function slotAfterRetry(
	slot: Slot | undefined,
	data: unknown,
): Slot | undefined {
	if (
		slot !== undefined &&
		isObject(data) &&
		slot.turn === data.turn &&
		slot.step === data.step
	) {
		return undefined;
	}
	return slot;
}

/**
 * Folds DSH session logs into per-provider, per-model totals of the usage
 * before `trackingStartedAt` (PRE-FOLD). Pure: no clock, no I/O. Logs are
 * added one at a time, so a scan never holds more than one in memory.
 *
 * Counted events:
 * - `assistant/message`: its `usage`, else the last usage chunk of its
 *   stream; route from `message.source`, else the latest `request/context`.
 * - `assistant/attempt`: the last usage chunk of its stream; route from the
 *   latest `request/context`.
 * - `compaction/summary`: its `usage` and its own route.
 * Every other event type is ignored, so an unknown type never fails a scan.
 *
 * Only events strictly before `trackingStartedAt` count: one at the instant
 * belongs to the window entries (PRE-STRADDLE). The first
 * `inheritedEventCount` events of a fork are its parent's and are counted
 * there; a `request/context` among them still sets the route of the child's
 * own events, because DSH logs it only when the route changes.
 */
export class PreTrackingFolder {
	private readonly totals = Object.fromEntries(
		USAGE_TRACKED_PROVIDERS.map((provider) => [provider, {}]),
	) as Record<TrackedProvider, ModelSums>;
	private readonly days = Object.fromEntries(
		USAGE_TRACKED_PROVIDERS.map((provider) => [provider, {}]),
	) as Record<TrackedProvider, DaySums>;
	private unattributed = 0;
	private invalid = 0;

	constructor(private readonly trackingStartedAt: number) {}

	// Fold one session's complete log.
	add(log: HostSessionLog): void {
		const inherited = Math.max(0, log.inheritedEventCount);
		const state: FoldState = { context: undefined, slot: undefined };
		for (const [index, event] of log.events.entries()) {
			const own =
				index >= inherited &&
				isEventTime(event.time) &&
				event.time < this.trackingStartedAt;
			this.foldEvent(event, own, state);
		}
	}

	// Fold one event into the running route context and slot of its session.
	private foldEvent(
		event: HostSessionEvent,
		own: boolean,
		state: FoldState,
	): void {
		if (event.type === HOST_EVENT.requestContext) {
			state.context = routeOf(event.data) ?? state.context;
		} else if (event.type === HOST_EVENT.retryStarted) {
			state.slot = slotAfterRetry(state.slot, event.data);
		} else if (event.type === HOST_EVENT.compactionSummary) {
			if (own && isObject(event.data)) {
				this.count(routeOf(event.data), usageOf(event.data.usage), event.time);
			}
		} else {
			const sample = this.sampleOf(event, state.context);
			if (sample !== undefined) {
				state.slot = this.place(state.slot, sample, own);
			}
		}
	}

	// The totals so far: the daily sums, and their sum per model.
	result(): PreTrackingFold {
		// A replaced sample can leave a model at zero: no empty rows.
		const days = Object.fromEntries(
			USAGE_TRACKED_PROVIDERS.map((provider) => [
				provider,
				structuredClone(pruneDays(this.days[provider])),
			]),
		) as Record<TrackedProvider, DaySums>;
		const totals = Object.fromEntries(
			USAGE_TRACKED_PROVIDERS.map((provider) => [
				provider,
				modelsOfDays(days[provider]),
			]),
		) as Record<TrackedProvider, ModelSums>;
		return {
			totals,
			days,
			unattributed: this.unattributed,
			invalid: this.invalid,
		};
	}

	// The usage sample of an assistant settlement, with its slot, route and event time; `undefined` for any other event or none.
	private sampleOf(
		event: HostSessionEvent,
		context: Route | undefined,
	): (Slot & { route?: Route; usage: HostTokenUsage; at: number }) | undefined {
		if (
			event.type !== HOST_EVENT.assistantMessage &&
			event.type !== HOST_EVENT.assistantAttempt
		) {
			return undefined;
		}
		const data = event.data;
		if (!isObject(data) || !isTurnStep(data)) {
			return undefined;
		}
		const isMessage = event.type === HOST_EVENT.assistantMessage;
		// dsh-token-meter: a message's `usage` wins whenever present; only the route needs `message`.
		const usage =
			(isMessage ? usageOf(data.usage) : undefined) ??
			lastStreamUsage(data.stream);
		if (usage === undefined) {
			return undefined;
		}
		const route =
			routeOf(
				isMessage && isObject(data.message) ? data.message.source : undefined,
			) ?? context;
		return {
			turn: data.turn,
			step: data.step,
			usage,
			at: event.time,
			...(route === undefined ? {} : { route }),
		};
	}

	// dsh-token-meter's `tokenUsage` rule: a sample in the same (turn,
	// step) slot as the previous one replaces it, so its counts are taken
	// out again before the new ones are added. A replaced sample that was not
	// counted here (inherited, at or after the start, unattributed or
	// rejected) has nothing to take out. A sample that is not counted itself
	// replaces nothing: at or after the tracking start it belongs to the
	// window entries, which count every request on its own, so the earlier
	// sample stays in this total. A rejected sample is skipped whole,
	// as if it were not logged: the slot and the sample it would replace stay
	// .
	// @returns the slot held after the sample.
	private place(
		previous: Slot | undefined,
		sample: Slot & { route?: Route; usage: HostTokenUsage; at: number },
		own: boolean,
	): Slot | undefined {
		if (!own) {
			return { turn: sample.turn, step: sample.step };
		}
		const replaced =
			previous?.turn === sample.turn && previous.step === sample.step
				? previous.counted
				: undefined;
		// Taken out first, so the overflow check sees the sums the sample would join.
		if (replaced !== undefined) {
			this.removeCounted(replaced);
		}
		const counted = this.count(sample.route, sample.usage, sample.at);
		if (counted === REJECTED) {
			if (replaced !== undefined) {
				this.addCounted(replaced);
			}
			return previous;
		}
		return {
			turn: sample.turn,
			step: sample.step,
			...(counted === undefined ? {} : { counted }),
		};
	}

	// Add one sample to its provider's daily and model totals; `undefined` when it was not added, {@link REJECTED} when it was rejected whole.
	private count(
		route: Route | undefined,
		usage: HostTokenUsage | undefined,
		at: number,
	): Slot["counted"] | typeof REJECTED {
		if (usage === undefined) {
			return undefined;
		}
		const counts = usageCounts(usage);
		if (!validCounts(counts)) {
			this.invalid++;
			return REJECTED;
		}
		if (emptyCounts(counts)) {
			return undefined;
		}
		if (route === undefined) {
			this.unattributed++;
			return undefined;
		}
		// Copilot and non-subscription routes are out of scope.
		if (!isTrackedProvider(route.provider)) {
			return undefined;
		}
		const day = utcDay(at);
		if (day === undefined) {
			// The sample cannot be put in any daily bucket, so it is left out of
			// the totals too rather than making them disagree with the days.
			this.invalid++;
			return REJECTED;
		}
		const model = servedModel(route.model);
		const models = this.totals[route.provider];
		const providerDays = this.days[route.provider];
		const dayModels = providerDays[day] ?? {};
		if (
			overflows(models, model, counts) ||
			overflows(dayModels, model, counts)
		) {
			this.invalid++;
			return REJECTED;
		}
		addModel(models, model, counts);
		providerDays[day] = dayModels;
		addModel(dayModels, model, counts);
		return { provider: route.provider, model, day, counts };
	}

	// Put one counted sample back, into its day and into its provider's total.
	private addCounted(counted: NonNullable<Slot["counted"]>): void {
		addModel(this.totals[counted.provider], counted.model, counted.counts);
		const providerDays = this.days[counted.provider];
		const dayModels = providerDays[counted.day] ?? {};
		providerDays[counted.day] = dayModels;
		addModel(dayModels, counted.model, counted.counts);
	}

	// Take one counted sample out again, dropping the day when its last model leaves.
	private removeCounted(counted: NonNullable<Slot["counted"]>): void {
		addModel(
			this.totals[counted.provider],
			counted.model,
			negate(counted.counts),
		);
		const day = this.days[counted.provider][counted.day];
		if (day === undefined) {
			return;
		}
		addModel(day, counted.model, negate(counted.counts));
		const kept = pruneModels(day);
		if (Object.keys(kept).length === 0) {
			delete this.days[counted.provider][counted.day];
		} else {
			this.days[counted.provider][counted.day] = kept;
		}
	}
}

/** The days with their empty models and their empty days dropped. */
function pruneDays(days: DaySums): DaySums {
	const kept: DaySums = {};
	for (const [day, models] of Object.entries(days)) {
		const sums = pruneModels(models);
		if (Object.keys(sums).length > 0) {
			kept[day] = sums;
		}
	}
	return kept;
}

function negate(counts: TokenCounts): TokenCounts {
	return {
		inputTokens: -counts.inputTokens,
		outputTokens: -counts.outputTokens,
		cacheReadTokens: -counts.cacheReadTokens,
		cacheWriteTokens: -counts.cacheWriteTokens,
		reasoningTokens: -counts.reasoningTokens,
		...(counts.cacheWrite5mTokens === undefined
			? {}
			: { cacheWrite5mTokens: -counts.cacheWrite5mTokens }),
		...(counts.cacheWrite1hTokens === undefined
			? {}
			: { cacheWrite1hTokens: -counts.cacheWrite1hTokens }),
	};
}

/**
 * Fold a whole history at once (see {@link PreTrackingFolder}).
 *
 * @param logs - ホストのセッションログ
 * @param trackingStartedAt - 追跡開始時刻
 * @returns 畳み込み結果
 */
export function foldSessions(
	logs: Iterable<HostSessionLog>,
	trackingStartedAt: number,
): PreTrackingFold {
	const fold = new PreTrackingFolder(trackingStartedAt);
	for (const log of logs) {
		fold.add(log);
	}
	return fold.result();
}
