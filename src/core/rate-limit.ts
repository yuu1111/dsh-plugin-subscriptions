import type { ResolvedRetryPolicy } from "@deepseek-ai/dsh-llm";
import { resolveRetryPolicy } from "@deepseek-ai/dsh-llm";

/**
 * 429 のレスポンスから、プロバイダーのレート制限が解除される時刻を読み取る
 *
 * @returns リセットのエポック時刻
 */
export type RateLimitResetReader = (
	response: Response,
	body: string,
	now: number,
) => number | undefined;

/**
 * プロバイダーが通知したすべての待機時間に加える余裕時間
 */
const RESET_GRACE_MS = 2_000;

/**
 * 予約する最短の待機時間
 */
const MIN_WAIT_MS = 1_000;

/**
 * 数値単体がこの値を下回る場合は、エポック時刻ではなく待機時間（秒）として扱う
 */
const EPOCH_SECONDS_FLOOR = 1_000_000_000;

/**
 * 数値単体のエポック時刻がこの値以上なら、すでにミリ秒単位
 */
const EPOCH_MILLIS_FLOOR = 1_000_000_000_000;

/**
 * Node のタイマーに指定できる最長の待機時間
 */
const MAX_TIMER_DELAY_MS = 2_147_483_647;

/**
 * レート制限の待機時間の既定上限
 *
 * 6 時間あれば 5 時間のセッション枠を余裕を持ってカバーできる
 */
export const DEFAULT_RATE_LIMIT_MAX_WAIT_MS = 6 * 60 * 60 * 1_000;

/**
 * 数値単体のレート制限値を解釈する
 *
 * @param value - 変換前の数値
 * @param now - 現在のエポック時刻（ミリ秒）
 * @returns リセットのエポック時刻（ミリ秒）
 */
export function resetInstantFromNumber(
	value: number,
	now: number,
): number | undefined {
	if (!Number.isFinite(value) || value <= 0) {
		return undefined;
	}
	if (value >= EPOCH_MILLIS_FLOOR) {
		return value;
	}
	if (value >= EPOCH_SECONDS_FLOOR) {
		return value * 1_000;
	}
	return now + value * 1_000;
}

/**
 * OpenAI 互換の `x-ratelimit-reset-*` ヘッダーが使う Go 形式の期間（`6m0s`、`1h2m3.5s`、`150ms`）をミリ秒に変換する
 *
 * @param text - 変換前のヘッダー値
 * @returns 期間（ミリ秒）
 */
export function durationMs(text: string): number | undefined {
	const trimmed = text.trim();
	if (trimmed.length === 0) {
		return undefined;
	}
	const pattern = /(\d+(?:\.\d+)?)(ms|h|m|s)/y;
	const units: Record<string, number> = {
		h: 3_600_000,
		m: 60_000,
		s: 1_000,
		ms: 1,
	};
	let total = 0;
	let matched = false;
	let index = 0;
	let previousUnit = Number.POSITIVE_INFINITY;
	for (;;) {
		pattern.lastIndex = index;
		const match = pattern.exec(trimmed);
		if (match === null) {
			break;
		}
		const [, amount, unitName] = match;
		const unit = unitName === undefined ? undefined : units[unitName];
		if (amount === undefined || unit === undefined || unit >= previousUnit) {
			return undefined;
		}
		previousUnit = unit;
		total += Number(amount) * unit;
		index = pattern.lastIndex;
		matched = true;
	}
	if (!matched || index !== trimmed.length) {
		return undefined;
	}
	return total > 0 ? total : undefined;
}

/**
 * レート制限の値 1 件を、制限が解除される時刻として解釈する
 *
 * @param value - 変換前のヘッダー値または JSON フィールド
 * @param now - 現在のエポック時刻（ミリ秒）
 * @returns リセットのエポック時刻（ミリ秒）
 */
export function resetInstantFromValue(
	value: unknown,
	now: number,
): number | undefined {
	if (typeof value === "number") {
		return resetInstantFromNumber(value, now);
	}
	if (typeof value !== "string") {
		return undefined;
	}
	const trimmed = value.trim();
	if (trimmed.length === 0) {
		return undefined;
	}
	const numeric = Number(trimmed);
	if (Number.isFinite(numeric)) {
		return resetInstantFromNumber(numeric, now);
	}
	const duration = durationMs(trimmed);
	if (duration !== undefined) {
		return now + duration;
	}
	const parsed = Date.parse(trimmed);
	return Number.isFinite(parsed) ? parsed : undefined;
}

/**
 * {@link resetInstantFromValue} が扱ういずれかの形式で値を持つヘッダーを読み取る
 *
 * @param response - 失敗レスポンス
 * @param name - 読み取るヘッダー名
 * @param now - 現在のエポック時刻（ミリ秒）
 * @returns リセットのエポック時刻（ミリ秒）
 */
export function resetInstantFromHeader(
	response: Response,
	name: string,
	now: number,
): number | undefined {
	return resetInstantFromValue(response.headers.get(name), now);
}

/**
 * RFC 7231 の `retry-after` ヘッダーを、待機時間（秒）と HTTP-date の両形式で読み取る
 *
 * @param response - 失敗レスポンス
 * @param now - 現在のエポック時刻（ミリ秒）
 * @returns リセットのエポック時刻（ミリ秒）
 *   ヘッダーがないか解釈できなければ undefined
 */
export function retryAfterInstant(
	response: Response,
	now: number,
): number | undefined {
	const raw = response.headers.get("retry-after");
	if (raw === null) {
		return undefined;
	}
	const trimmed = raw.trim();
	if (trimmed.length === 0) {
		return undefined;
	}
	const seconds = Number(trimmed);
	if (Number.isFinite(seconds)) {
		return seconds > 0 ? now + seconds * 1_000 : undefined;
	}
	const parsed = Date.parse(trimmed);
	return Number.isFinite(parsed) ? parsed : undefined;
}

/**
 * レスポンスボディーを JSON として解析する
 *
 * @param body - レスポンスボディー全体
 * @returns 解析結果
 *   レスポンスボディーが JSON でなければ undefined
 */
export function jsonBody(body: string): unknown {
	if (body.length === 0) {
		return undefined;
	}
	try {
		return JSON.parse(body) as unknown;
	} catch {
		return undefined;
	}
}

/**
 * {@link resetFromFields} が探索する深さ
 *
 * 観測したペイロードはいずれも 1 段または 2 段のネスト
 */
const MAX_BODY_DEPTH = 4;

/**
 * 解析済みのレスポンスボディーのどこにあっても、指定したキーのいずれかに対応するリセット時刻を探す
 *
 * @param value - 解析済みのレスポンスボディー、またはその中にネストした任意の値
 * @param keys - このプロバイダーがリセット時刻や待機時間を示すのに使うフィールド名
 * @param now - 現在のエポック時刻（ミリ秒）
 * @param depth - 残りの再帰の深さ
 * @returns 見つかった最も早い時刻
 */
export function resetFromFields(
	value: unknown,
	keys: readonly string[],
	now: number,
	depth = MAX_BODY_DEPTH,
): number | undefined {
	if (depth <= 0 || value === null || typeof value !== "object") {
		return undefined;
	}
	let earliest: number | undefined;
	const consider = (candidate: number | undefined): void => {
		if (
			candidate !== undefined &&
			(earliest === undefined || candidate < earliest)
		) {
			earliest = candidate;
		}
	};
	if (Array.isArray(value)) {
		for (const item of value) {
			consider(resetFromFields(item, keys, now, depth - 1));
		}
		return earliest;
	}
	for (const [key, nested] of Object.entries(value)) {
		if (keys.includes(key)) {
			consider(resetInstantFromValue(nested, now));
		} else {
			consider(resetFromFields(nested, keys, now, depth - 1));
		}
	}
	return earliest;
}

/**
 * リセット時刻の候補から未指定のものを除き、最も早い時刻を求める
 *
 * @param candidates - 順不同のリセット時刻
 * @returns 最も早い時刻
 */
export function earliestReset(
	...candidates: (number | undefined)[]
): number | undefined {
	let earliest: number | undefined;
	for (const candidate of candidates) {
		if (candidate === undefined) {
			continue;
		}
		if (earliest === undefined || candidate < earliest) {
			earliest = candidate;
		}
	}
	return earliest;
}

/**
 * リセット時刻を、`providerRetryAfterMs` として通知する待機時間に変換する
 *
 * @param instant - 制限が解除されるエポック時刻（ミリ秒）
 * @param now - 現在のエポック時刻（ミリ秒）
 * @returns 待機時間（ミリ秒）
 */
export function waitFromReset(instant: number, now: number): number {
	return Math.max(MIN_WAIT_MS, instant - now + RESET_GRACE_MS);
}

/**
 * 429 の通知からリセット時刻を認識できなかった場合に表示するヘッダー名
 */
const DIAGNOSTIC_HEADER = /rate-?limit|retry|reset|^x-codex-/i;

/**
 * リセット時刻を解析できなかった 429 について、レート制限に関連するヘッダーとレスポンスボディーの冒頭を表示用に整形する
 *
 * @param response - 失敗レスポンス
 * @param body - レスポンスボディー全体
 * @returns 1 行の診断情報
 */
export function rateLimitDiagnostics(response: Response, body: string): string {
	const headers: string[] = [];
	response.headers.forEach((value, key) => {
		if (DIAGNOSTIC_HEADER.test(key)) {
			headers.push(`${key}: ${value}`);
		}
	});
	headers.sort();
	const rendered = headers.length > 0 ? headers.join("; ") : "(none)";
	const head = body.slice(0, 200);
	return `429 disclosed no reset time; headers [${rendered}]; body ${head.length > 0 ? head : "(empty)"}`;
}

/**
 * サブスクリプションアダプターがルートごとに使うリトライの基本設定
 */
export interface RetryDefaults {
	readonly maxRetries: number;
	readonly initialDelayMs: number;
	readonly maxDelayMs: number;
	readonly jitterRatio: number;
}

/**
 * すべてのサブスクリプションルートが使うリトライの基本値は、Claude Code 自身の SDK と同じ
 */
export const DEFAULT_RETRY: RetryDefaults = Object.freeze({
	maxRetries: 10,
	initialDelayMs: 1_000,
	maxDelayMs: 60_000,
	jitterRatio: 0.2,
});

/**
 * レート制限の解除を待つ間、ルートがターンを維持できる最長時間
 */
export interface RateLimitWait {
	readonly wait: boolean;
	readonly maxWaitMs: number;
}

/**
 * プラグイン設定で受け付ける、レート制限時の待機設定
 */
export interface RateLimitConfig {
	wait?: boolean;
	maxWaitMs?: number;
}

/**
 * プラグインから待機設定が渡されない場合にルートが使う既定の動作（待機を有効にし、上限を 6 時間とする）
 */
export const DEFAULT_RATE_LIMIT_WAIT: RateLimitWait = Object.freeze({
	wait: true,
	maxWaitMs: DEFAULT_RATE_LIMIT_MAX_WAIT_MS,
});

/**
 * レート制限時の待機設定を検証し、未指定の値には既定値を補う
 *
 * @param config - 変換前のプラグイン設定セクション（指定された場合）
 * @param path - 対象の値を含む設定の診断用パス
 * @returns 確定済みの変更できない待機設定
 */
export function resolveRateLimitWait(
	config: RateLimitConfig | undefined,
	path: string,
): RateLimitWait {
	const wait = config?.wait ?? true;
	const maxWaitMs = config?.maxWaitMs ?? DEFAULT_RATE_LIMIT_MAX_WAIT_MS;
	if (!Number.isFinite(maxWaitMs) || maxWaitMs <= 0) {
		throw new Error(
			`${path}.maxWaitMs must be a positive finite number of milliseconds`,
		);
	}
	if (maxWaitMs > MAX_TIMER_DELAY_MS) {
		throw new Error(
			`${path}.maxWaitMs must be no greater than ${String(MAX_TIMER_DELAY_MS)} (the maximum schedulable delay)`,
		);
	}
	return Object.freeze({ wait, maxWaitMs });
}

/**
 * ルートのリトライ方針を確定する
 *
 * @param defaults - ルートの基本リトライ設定
 * @param rateLimit - 確定済みの待機設定
 * @param path - プロバイダールートを示す診断用パス
 * @returns `providerRetryPolicy` が返す方針
 */
export function subscriptionRetryPolicy(
	defaults: RetryDefaults,
	rateLimit: RateLimitWait,
	path: string,
): ResolvedRetryPolicy {
	const maxDelayMs = rateLimit.wait
		? Math.max(defaults.maxDelayMs, rateLimit.maxWaitMs)
		: defaults.maxDelayMs;
	return resolveRetryPolicy(
		{
			mode: "normal",
			maxRetries: defaults.maxRetries,
			backoff: {
				initialDelayMs: defaults.initialDelayMs,
				maxDelayMs,
				jitterRatio: defaults.jitterRatio,
			},
		},
		path,
	);
}
