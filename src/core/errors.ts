import type { ProviderRequestId } from "@deepseek-ai/dsh-llm";
import {
	CONTEXT_WINDOW_EXCEEDED_CODE,
	isContextWindowExceededError,
	isQuotaExceededError,
	LlmError,
	QUOTA_EXCEEDED_CODE,
} from "@deepseek-ai/dsh-llm";
import type { IdleWatchdog } from "./async.js";
import type { RateLimitResetReader } from "./rate-limit.js";
import {
	durationMs,
	rateLimitDiagnostics,
	retryAfterInstant,
	waitFromReset,
} from "./rate-limit.js";

/**
 * 利用規約違反によるアカウント停止を、再認証で解消できる認証エラーと区別する
 */
export const ACCOUNT_SUSPENDED_CODE = "ACCOUNT_SUSPENDED";

/**
 * {@link httpLlmError} がレート制限の期間や診断用ヘッダーを読み取るために使う、呼び出しごとの任意のフック
 */
export interface HttpLlmErrorOptions {
	rateLimitReset?: RateLimitResetReader;
	onWarn?: (message: string) => void;

	requestIdHeader?: string;
}

/**
 * 403 のレスポンスボディーが利用規約違反による Google アカウントの無効化を示すか判定する
 *
 * @param body - レスポンスボディー全体
 * @returns レスポンスボディーが利用規約違反の理由を含むかどうか
 */
function googleAccountSuspended(body: string): boolean {
	return body.includes("TOS_VIOLATION");
}

/**
 * プロバイダーが発行したリクエスト ID をレスポンスヘッダーから読み取る
 *
 * @param response - 失敗レスポンス
 * @param header - プロバイダーがリクエスト ID を返す場合のヘッダー名
 * @returns 前後の空白を除いた空でない ID
 *   取得できなければ undefined
 */
function requestIdOf(
	response: Response,
	header: string | undefined,
): string | undefined {
	const raw =
		header === undefined ? undefined : response.headers.get(header)?.trim();
	return raw !== undefined && raw.length > 0 ? raw : undefined;
}

/**
 * 2xx 以外のレスポンスを、一貫したエラーコードに変換する
 *
 * @param status - HTTP ステータス
 * @param body - レスポンスボディー全体
 * @param shown - 表示用に切り詰めたレスポンスボディー
 * @returns エラーコード
 */
function codeOfFailure(status: number, body: string, shown: string): string {
	if (status === 401) {
		return "AUTH";
	}
	if (status === 403) {
		return googleAccountSuspended(body) ? ACCOUNT_SUSPENDED_CODE : "AUTH";
	}
	if (status === 429) {
		return "RATE_LIMIT";
	}
	if (isQuotaExceededError(shown)) {
		return QUOTA_EXCEEDED_CODE;
	}
	if (status === 400 && isContextWindowExceededError(shown)) {
		return CONTEXT_WINDOW_EXCEEDED_CODE;
	}
	if (status === 408 || status === 504) {
		return "TIMEOUT";
	}
	if (status >= 500) {
		return "SERVER";
	}
	return `HTTP_${String(status)}`;
}

/**
 * プロバイダーの 2xx 以外のレスポンスから LlmError を作る
 *
 * @param response - 失敗レスポンス
 * @param label - 診断情報の接頭辞に使うプロバイダー API 名
 * @param options - 呼び出し元のプロバイダーが使うレート制限の読み取り処理と警告の出力先
 * @returns 分類済みのエラー
 */
export async function httpLlmError(
	response: Response,
	label: string,
	options: HttpLlmErrorOptions = {},
): Promise<LlmError> {
	let body = "";
	try {
		body = await response.text();
	} catch {
		/* 本文の読み取りが失敗しても、HTTP の状態とリクエスト ID は報告する */
	}
	const shown = body.slice(0, 500);
	const requestId = requestIdOf(response, options.requestIdHeader);
	const requestTag =
		requestId === undefined || options.requestIdHeader === undefined
			? ""
			: ` [${options.requestIdHeader}: ${requestId}]`;
	const message =
		shown.length > 0
			? `${label} error (HTTP ${String(response.status)})${requestTag}: ${shown}`
			: `${label} error (HTTP ${String(response.status)})${requestTag}`;
	const code = codeOfFailure(response.status, body, shown);
	const now = Date.now();
	const rateLimited = response.status === 429;
	const reset = rateLimited
		? (options.rateLimitReset?.(response, body, now) ??
			googleQuotaReset(body, now) ??
			retryAfterInstant(response, now))
		: retryAfterInstant(response, now);
	if (reset === undefined && rateLimited) {
		options.onWarn?.(`${label}: ${rateLimitDiagnostics(response, body)}`);
	}
	return LlmError.fromFailure({
		message,
		code,
		status: response.status,
		...(reset === undefined
			? {}
			: { providerRetryAfterMs: waitFromReset(reset, now) }),
		...(requestId === undefined
			? {}
			: { requestId: requestId as ProviderRequestId }),
	});
}

/**
 * 429 のレスポンスボディーから Google RPC クォータのリセット時刻を読み取る
 *
 * @param body - レスポンスボディー全体
 * @param now - 現在のエポック時刻（ミリ秒）
 * @returns リセット時刻
 */
function googleQuotaReset(body: string, now: number): number | undefined {
	const delay = /"quotaResetDelay"\s*:\s*"([^"]+)"/.exec(body)?.[1];
	if (delay !== undefined) {
		const ms = durationMs(delay);
		if (ms !== undefined && ms > 0) {
			return now + ms;
		}
	}
	const stamp = /"quotaResetTimeStamp"\s*:\s*"([^"]+)"/.exec(body)?.[1];
	if (stamp === undefined) {
		return undefined;
	}
	const instant = Date.parse(stamp);
	return Number.isFinite(instant) && instant > now ? instant : undefined;
}

/**
 * レスポンスの `retry-after` ヘッダーを秒からミリ秒に変換する
 *
 * @param response - 失敗レスポンス
 * @returns 待機時間（ミリ秒）
 *   ヘッダーがないか解釈できなければ undefined
 */
export function parseRetryAfterMs(response: Response): number | undefined {
	const retryAfter = response.headers.get("retry-after");
	if (retryAfter === null) {
		return undefined;
	}
	const seconds = Number(retryAfter);
	return Number.isFinite(seconds) && seconds > 0 ? seconds * 1000 : undefined;
}

/**
 * fetch が投げたエラーを分類する
 *
 * 呼び出し元による中止は ABORTED、無通信タイムアウトは TIMEOUT、それ以外（DNS、TLS、接続拒否）は原因をチェーンに残して TRANSPORT にする
 *
 * @param label - 診断情報の接頭辞に使うプロバイダー API 名
 * @param error - 投げられた値
 * @param watchdog - リクエストの無通信監視
 * @param caller - リクエスト自身の中止シグナル（指定された場合）
 * @returns 分類済みのエラー
 */
export function mapFetchFailure(
	label: string,
	error: unknown,
	watchdog: IdleWatchdog,
	caller: AbortSignal | undefined,
): LlmError {
	if (watchdog.timedOut()) {
		return new LlmError(`${label} stream idle timeout`, "TIMEOUT", {
			cause: error,
		});
	}
	if (caller?.aborted === true) {
		return new LlmError(`${label} request aborted by caller`, "ABORTED", {
			cause: error,
		});
	}
	if (error instanceof LlmError) {
		return error;
	}
	return new LlmError(`${label} request failed`, "TRANSPORT", { cause: error });
}
