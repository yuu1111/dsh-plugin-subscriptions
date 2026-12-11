/**
 * 追跡開始前の集計のうち、入出力以外の処理
 *
 * DSH のセッションログを受け取り、
 * プロバイダーごとに日別・モデル別の合計を返す（{@link PreTrackingFolder}）
 */

import { type TrackedProvider, USAGE_TRACKED_PROVIDERS } from "../constants.js";
import { modelsOfDays, pruneModels } from "../schema-sums.js";
import type { DaySums, ModelSums } from "../usage-schema.js";
import {
	addModel,
	emptyCounts,
	overflows,
	validCounts,
} from "../windows/token-counts.js";
import { isTrackedProvider } from "../windows/window-classify.js";
import type { TokenCounts } from "../windows/window-types.js";
import {
	HOST_EVENT,
	HOST_STREAM,
	type HostSessionEvent,
	type HostSessionLog,
	type HostTokenUsage,
} from "./host-events.js";
import { servedModel, usageCounts } from "./request-counts.js";

/**
 * セッション履歴全体を集計した結果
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

/** 1 件の使用量サンプルの経路を表す、プロバイダーと実際に応答したモデル */
interface Route {
	provider: string;
	model: string;
}

/**
 * 最新の使用量サンプルが属する (turn, step) スロットと、その集計先
 * 同じスロットで後から受け取ったサンプルで置き換える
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

/** {@link PreTrackingFolder.count} が、単に加算しなかった場合とは区別して、サンプル全体を無効とした場合に返す値 */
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
 * DSH のトークン使用量
 *
 * 値がなければ `undefined` を返す
 *
 * 集計区分は
 * 呼び出し元が検証するため、必須の区分が欠けた使用量オブジェクトは、
 * 読み飛ばさず無効なサンプルとして数える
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

/**
 * 数値以外を 0 に変換しない
 *
 * 不正な使用量を 0 として加算する代わりに、NaN を渡して `validCounts` でサンプルを無効とする
 */
function bucketOf(value: unknown): number {
	return typeof value === "number" ? value : Number.NaN;
}

/** コンパクト形式のストリームの最後の生の使用量チャンク（dsh-llm の `lastAssistantStreamChunk(stream, 'usage')`） */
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
 * `value` がエポックからのミリ秒を表す有限の非負数かを判定する
 * 保存済みのログには以前の DSH が書き込んだ値がそのまま入っているため、イベントの時刻が
 * `null`（数値との比較ではどの数値よりも小さいとみなされる）だったり、日付に変換できない
 * 別の値だったりすることがある
 *
 * その場合は 1970 年の日付に計上せず、イベントを読み飛ばす
 */
function isEventTime(value: unknown): value is number {
	return typeof value === "number" && Number.isFinite(value) && value >= 0;
}

/**
 * イベント時刻の UTC 日付を 'YYYY-MM-DD' 形式で返す
 *
 * 日付に変換できない値なら
 * `undefined` を返す
 *
 * そのサンプルは丸ごと集計から外すため、
 * 日別の合計を足し合わせると、必ずモデル別の合計と一致する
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
 * DSH のセッションログから、`trackingStartedAt` より前の使用量を
 * プロバイダー別・モデル別に集計する（PRE-FOLD）
 *
 * 時計も I/O も使わない
 * ログを 1 件ずつ追加するため、スキャン中にメモリに置くログは最大 1 件
 *
 * 集計対象のイベント：
 * - `assistant/message`：`usage` を使い、なければストリームの最後の使用量チャンクを使う
 *   経路は `message.source` から、なければ最新の `request/context` から取得する
 * - `assistant/attempt`：ストリームの最後の使用量チャンクを使い、経路は
 *   最新の `request/context` から取得する
 * - `compaction/summary`：イベント自身の `usage` と経路を使う
 * 他のイベント種別はすべて無視するため、未知の種別があってもスキャンは失敗しない
 *
 * 集計するのは `trackingStartedAt` より前のイベントだけ
 *
 * その時刻ちょうどのイベントは
 * ウィンドウのエントリに計上する（PRE-STRADDLE）
 *
 * フォークの先頭から
 * `inheritedEventCount` 件のイベントは親に属し、親のログで集計する
 *
 * ただし、その中の
 * `request/context` は子自身のイベントの経路を決める際にも使う
 * DSH は経路が変わったときにしかこのイベントを記録しないため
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

/** 全項目が 0 のモデルと、モデルが残らなかった日を除いた日別集計 */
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
 * 履歴全体を一度に集計する（{@link PreTrackingFolder} を参照）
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
