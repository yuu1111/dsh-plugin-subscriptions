/**
 * サブスクリプションアダプターで共通のレート制限枠を扱う
 *
 * サブスクリプションプランは、5 時間のセッション枠、週次枠、一部プランではモデル別の週次枠といったレート制限を前提としている
 *
 * 429 を受けても、プロバイダーが通知する時刻になれば制限は解除される
 * このモジュールは通知内容を、任意の `@deepseek-ai/dsh-llm-retry` プラグインが使う待機時間 `providerRetryAfterMs` に変換する
 *
 * また、ルートがターンをどれだけ待機させてよいかを `maxDelayMs` で定めるリトライ方針を確定する
 *
 * 待機の実行はプロバイダーに依存しない
 *
 * アダプターが方針を決め、リトライプラグインが実行する
 * 異なるのはリセット時刻の抽出方法だけなので、各アダプターは、ここで定義する解析関数を使って {@link RateLimitResetReader} を 1 つ実装する
 *
 * @module dsh-plugin-subscriptions/providers/rate-limit
 */

import type { ResolvedRetryPolicy } from "@deepseek-ai/dsh-llm";
import { resolveRetryPolicy } from "@deepseek-ai/dsh-llm";

/**
 * 429 のレスポンスから、プロバイダーのレート制限が解除される時刻を読み取る
 *
 * ヘッダーを読むための失敗レスポンス、JSON の解析に使う完全なレスポンスボディー（切り詰めない）、および現在のエポック時刻（ミリ秒）を受け取る
 *
 * 時刻は、解析をテストできるように外部から渡す
 *
 * @returns リセットのエポック時刻（ミリ秒）
 *   プロバイダーが通知していなければ undefined
 */
export type RateLimitResetReader = (
	response: Response,
	body: string,
	now: number,
) => number | undefined;

/**
 * プロバイダーが通知したすべての待機時間に加える余裕時間
 *
 * ハーネスとプロバイダーの時計のずれを吸収し、制限解除の直前に再試行して再度 429 を受け、試行回数を消費するのを防ぐ
 */
const RESET_GRACE_MS = 2_000;

/**
 * 予約する最短の待機時間
 *
 * リセット時刻が過去でもこの値を下回らない
 */
const MIN_WAIT_MS = 1_000;

/** 数値単体がこの値を下回る場合は、エポック時刻ではなく待機時間（秒）として扱う */
const EPOCH_SECONDS_FLOOR = 1_000_000_000;

/** 数値単体のエポック時刻がこの値以上なら、すでにミリ秒単位 */
const EPOCH_MILLIS_FLOOR = 1_000_000_000_000;

/**
 * Node のタイマーに指定できる最長の待機時間
 *
 * これを超える待機は予約できない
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
 * プロバイダーが使う形式は、エポック時刻（ミリ秒）、エポック時刻（秒）、待機時間（秒）の 3 種類
 * 実際に取り得る値なら、大きさだけで区別できる
 *
 * 現在のエポック時刻は秒で約 1.8e9、待機時間は 1 週間でも約 6e5
 *
 * @param value - 変換前の数値
 * @param now - 現在のエポック時刻（ミリ秒）
 * @returns リセットのエポック時刻（ミリ秒）
 *   解釈できなければ undefined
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
	// Provider body fields in this helper's allowlists are contracted as
	// seconds. A provider that sends milliseconds here (for example,
	// `retry_after: 30000`) would be interpreted as 30,000 seconds (~8.3 h),
	// so such a field must be normalized by its provider reader first.
	return now + value * 1_000;
}

/**
 * OpenAI 互換の `x-ratelimit-reset-*` ヘッダーが使う Go 形式の期間（`6m0s`、`1h2m3.5s`、`150ms`）をミリ秒に変換する
 *
 * @param text - 変換前のヘッダー値
 * @returns 期間（ミリ秒）
 *   期間を示す文字列でなければ undefined
 */
export function durationMs(text: string): number | undefined {
	const trimmed = text.trim();
	if (trimmed.length === 0) {
		return undefined;
	}
	// Sticky: every component must abut the previous one, so trailing or
	// interleaved junk ("6m0s later") fails the length check below.
	const pattern = /(\d+(?:\.\d+)?)(ms|h|m|s)/y;
	const units: Record<string, number> = {
		h: 3_600_000,
		m: 60_000,
		s: 1_000,
		ms: 1,
	};
	let total = 0;
	let matched = false;
	// A failed sticky exec resets `lastIndex` to zero, so the reached offset is
	// tracked separately rather than read back off the regex after the loop.
	let index = 0;
	// Components run strictly coarse to fine, the only order Go writes them in;
	// a repeated or out-of-order unit ("1s2h", "1s1s") is not a duration and
	// must not be silently summed into one.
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
	// A zero duration ("0s") is not a disclosed reset — it is a bucket that has
	// already rolled over — and reporting it as one would short-circuit the real
	// signal behind it with a wait of `now`. The numeric path agrees:
	// {@link resetInstantFromNumber} rejects zero too.
	return total > 0 ? total : undefined;
}

/**
 * レート制限の値 1 件を、制限が解除される時刻として解釈する
 *
 * 数値、数値文字列、期間（`6m0s`）、日付に対応する
 * すべての形式を同じ処理で読み取るため、プロバイダーが既存フィールドの表記を変更しても、ここを修正する必要はない
 *
 * @param value - 変換前のヘッダー値または JSON フィールド
 * @param now - 現在のエポック時刻（ミリ秒）
 * @returns リセットのエポック時刻（ミリ秒）
 *   解釈できなければ undefined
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
 *   ヘッダーがないか解釈できなければ undefined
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
 * 待機時間の値は、大きさにかかわらずエポック時刻として解釈しない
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
 * 負荷が高いときにプロバイダーが返すことがある HTML のゲートウェイページなど、JSON でないレスポンスでも例外は投げない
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
		// Only swallow body parsing: header-derived signals still apply.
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
 * パスではなくキーで検索するのは、プロバイダーがエンドポイントやバージョンに応じて同じフィールドを `detail`、`error`、トップレベルの間で移動し、パスに依存した処理では通知なしで読み取れなくなるため
 * プロバイダーごとに異なるのはキーの一覧だけ
 *
 * @param value - 解析済みのレスポンスボディー、またはその中にネストした任意の値
 * @param keys - このプロバイダーがリセット時刻や待機時間を示すのに使うフィールド名
 * @param now - 現在のエポック時刻（ミリ秒）
 * @param depth - 残りの再帰の深さ
 * @returns 見つかった最も早い時刻
 *   キーが一致しなければ undefined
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
 * 通知された制限のいずれかで初めてリクエストが再び許可される時刻を使うため
 *
 * @param candidates - 順不同のリセット時刻
 * @returns 最も早い時刻
 *   候補がすべて未指定なら undefined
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
 * あえて上限は適用しない
 *
 * リセットまでの待機時間が方針の `maxDelayMs` を超える場合、待機時間を上限まで切り詰めて制限中に試行回数を消費するのではなく、リトライプラグインは直ちに処理を委譲する
 *
 * これにより、実際のリセット時刻をメッセージに含めてターンを直ちに失敗させる
 *
 * @param instant - 制限が解除されるエポック時刻（ミリ秒）
 * @param now - 現在のエポック時刻（ミリ秒）
 * @returns 待機時間（ミリ秒）
 *   {@link MIN_WAIT_MS} を下回らない
 */
export function waitFromReset(instant: number, now: number): number {
	return Math.max(MIN_WAIT_MS, instant - now + RESET_GRACE_MS);
}

/** 429 の通知からリセット時刻を認識できなかった場合に表示するヘッダー名 */
const DIAGNOSTIC_HEADER = /rate-?limit|retry|reset|^x-codex-/i;

/**
 * リセット時刻を解析できなかった 429 について、レート制限に関連するヘッダーとレスポンスボディーの冒頭を表示用に整形する
 * アダプターの `onWarn` で出力するため、未対応のプロバイダーフィールドを推測せず、実際のレスポンスから確認できる
 *
 * バケット別の更新情報も意図的にここへ出力する
 *
 * 429 からリクエストを拒否したバケットを特定できないため、読み取り処理はこの情報でターンを待機させない
 *
 * それでも運用者はプロバイダーが通知した内容を確認できる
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
	// Retries after the first attempt.
	readonly maxRetries: number;
	// First local backoff delay.
	readonly initialDelayMs: number;
	// Local backoff ceiling, and the accepted-provider-delay ceiling when waiting is off.
	readonly maxDelayMs: number;
	// Symmetric jitter around each local delay.
	readonly jitterRatio: number;
}

/**
 * すべてのサブスクリプションルートが使うリトライの基本値は、Claude Code 自身の SDK と同じ
 *
 * 初回の試行後に最大 10 回再試行し、指数バックオフは 1 秒から試行ごとに倍増して上限を 60 秒とし、20% のジッターを加える
 *
 * この値を claude だけでなく 4 ルートすべてで共有するのは、いずれもセッション枠を持つ個人向けサブスクリプションエンドポイントだからだ
 *
 * 負荷が一時的に集中するとリクエストが拒否されるため、集中が収まるまで再試行を続けるほうがよい
 * dsh-llm の既定値（500 ミリ秒から 10 秒までの待機で 5 回再試行）では約 15 秒で打ち切るため、この用途には短い
 *
 * 60 秒の上限はローカルのバックオフにのみ適用する
 *
 * 通知されたレート制限のリセット時刻については、設定された待機時間の上限まで受け付ける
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
	// Whether a disclosed reset may be waited out at all.
	readonly wait: boolean;
	// Ceiling on one wait; a reset further out fails the turn instead.
	readonly maxWaitMs: number;
}

/**
 * プラグイン設定で受け付ける、レート制限時の待機設定
 */
export interface RateLimitConfig {
	// Wait for a disclosed reset instead of failing the turn (default true).
	wait?: boolean;
	// Ceiling on one wait in milliseconds (default six hours).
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
 * 待機の上限を設定値まで引き上げ、リセット時刻が数時間先と通知されても、想定する待機時間の範囲内なら受け付ける
 *
 * 上限はローカルの指数バックオフと共有されるため、引き上げると、無関係な一時障害でバックオフできる時間も延びる
 *
 * それでも再試行回数が有限なので、claude ルートの 10 回の再試行では 1 回あたり最大 512 秒にとどまる
 * この上限がバックオフに適用されるのは、プロバイダーから待機時間の通知がない場合だけであり、その場合は長く待つほうが安全な見積もりとなる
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
