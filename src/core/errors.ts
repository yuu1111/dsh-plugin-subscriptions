/**
 * HTTP レスポンスや fetch の失敗を、ハーネスで使う LlmError に変換する
 */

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
 * 外部またはプラグイン固有の失敗を、コードや詳細を失わずに再送出する
 * DSH 0.2.2 はコンストラクターが受け付けるコードを組み込みのものに限定し、fromFailure を追加した
 *
 * それ以前の対応ホストでは、コンストラクターで任意のコードを受け付ける
 *
 * @param failure - 再送出する失敗
 * @param options - `cause` などのエラーオプション
 * @returns 生成した LlmError
 */
export function llmErrorFromFailure(
	failure: LlmError["failure"],
	options?: ErrorOptions,
): LlmError {
	const llmError = LlmError as typeof LlmError & {
		fromFailure?: (
			failure: LlmError["failure"],
			options?: ErrorOptions,
		) => LlmError;
	};
	if (typeof llmError.fromFailure === "function") {
		return llmError.fromFailure(failure, options);
	}
	const legacy: unknown = Reflect.construct(LlmError, [
		failure.message,
		failure.code,
		{ ...failure, ...options },
	]);
	if (!(legacy instanceof LlmError)) {
		throw new TypeError("LlmError construction did not produce an LlmError");
	}
	return legacy;
}

/**
 * 利用規約違反により Google が無効化したアカウントを表すコード
 *
 * この型キャストは意図的に行う
 *
 * `BuiltinLlmFailureCode` は dsh-llm が提供するコードに限定されたユニオン型で、恒久的に停止したアカウントと認証情報の異常を区別するコードがない
 *
 * 型の拡張を決めるのはこのプラグインではなく、上流プロジェクト
 * 実行時の LlmError はコードとして空でない任意の文字列を受け付けるため、この値を変えずに UI へ渡せる
 *
 * 従来の UI ではすべての `AUTH` を無効な API キーとして表示し、アカウントが拒否された本当の理由が分からなかった
 */
export const ACCOUNT_SUSPENDED_CODE =
	"ACCOUNT_SUSPENDED" as ConstructorParameters<typeof LlmError>[1];

/**
 * {@link httpLlmError} がレート制限の期間や診断用ヘッダーを読み取るために使う、呼び出しごとの任意のフック
 */
export interface HttpLlmErrorOptions {
	// The calling provider's reader for the instant its rate-limit window
	// reopens. Consulted on a 429 only, and there ahead of the generic
	// `retry-after` header, because a provider's own field names the window while
	// `retry-after` often names a short backoff.
	rateLimitReset?: RateLimitResetReader;
	// Diagnostic sink for a 429 that disclosed no reset instant this code recognizes.
	onWarn?: (message: string) => void;

	// Non-secret response header carrying a provider-issued request id (e.g.
	// `x-github-request-id` for Copilot). When present and non-empty, attached
	// to `LlmError.failure.requestId` and included in the error message for
	// diagnostics.
	requestIdHeader?: string;
}

/**
 * 403 のレスポンスボディーが利用規約違反による Google アカウントの無効化を示すか判定する
 *
 * Antigravity と Cloud Code Private API は、利用規約違反による停止時に `details[].reason: "TOS_VIOLATION"` と異議申し立て用 URL、および "This service has been disabled in this account for violation of
 * Terms of Service" という文言を含む Google RPC エラーを返す
 * これはリクエストの拒否ではなくアカウントの恒久的な状態で、再認証では解除できず、異議申し立てでのみ解除できる
 * エンベロープを解析せず理由の識別子を照合することで、レスポンス内の位置が異なっても判定できる
 *
 * 表示用の冒頭 500 文字より後にある詳細オブジェクトも判定に使えるよう、レスポンスボディー全体を検索する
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
function codeOfFailure(
	status: number,
	body: string,
	shown: string,
): ConstructorParameters<typeof LlmError>[1] {
	// A 403 covers two unrelated failures: a credential this route will not
	// accept, and an account Google has permanently disabled. Only the former is
	// an authentication problem; classifying the ban as `AUTH` showed it to the
	// user as an invalid API key, so the real reason never reached the surface.
	// A 401 is always about the credential itself and is never a ToS ban.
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
	return `HTTP_${String(status)}` as `HTTP_${number}`;
}

/**
 * プロバイダーの 2xx 以外のレスポンスから LlmError を作る
 *
 * ステータスを一貫したエラーコードに変換し、レート制限されたリクエストでは、通知されたリセット時刻からリトライプラグインの待機時間 `providerRetryAfterMs` を求める
 *
 * 429 はクォータ関連の文言を確かめる前に、ステータスだけで `RATE_LIMIT` に分類する
 *
 * 対象のルートに区別すべき恒久的なクォータ切れはなく、サブスクリプションには残高を補充する仕組みもない
 * あるのは再開する制限枠だけだが、プロバイダーがその上限到達を通知する文言（`usage_limit_reached`）を共通の分類処理は恒久的なエラーと解釈する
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
		// Only swallow error-body reading: the HTTP status still identifies the failure.
	}
	// Truncated for display only; the readers below need the whole body to parse it.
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
	// The provider's reader runs on a 429 and nowhere else. Providers attach
	// their rate-limit headers to every response, so reading them on a transient
	// 500 would report the current window's rollover — hours out — as the delay
	// before retrying a failure that has nothing to do with the window, and the
	// retry plugin honours `providerRetryAfterMs` for every retryable code.
	// `retry-after` stays readable on any status: there it is a real backoff the
	// provider asked for (a 503 shedding load), not a window snapshot.
	//
	// On a 429 the provider's own field wins outright rather than being raced
	// against `retry-after`: a rejected window often carries both, and the
	// generic header then names a short backoff that would burn the retry budget
	// re-hitting the same closed window.
	const rateLimited = response.status === 429;
	const reset = rateLimited
		? (options.rateLimitReset?.(response, body, now) ??
			googleQuotaReset(body, now) ??
			retryAfterInstant(response, now))
		: retryAfterInstant(response, now);
	if (reset === undefined && rateLimited) {
		options.onWarn?.(`${label}: ${rateLimitDiagnostics(response, body)}`);
	}
	return new LlmError(message, code, {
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
 * Antigravity は `quotaResetDelay` と `quotaResetTimeStamp` で制限枠について通知し、レート制限の読み取り処理を渡さない
 * 待機時間がルートの上限を超える場合、制限が解除されていない状態でリトライ回数を消費せず、リトライプラグインはそのターンを直ちに失敗させる
 * 相対的な待機時間を優先する
 *
 * レスポンスを基準に測るため、絶対時刻とは異なり、ローカルの時計のずれで待機が長くなったり不要と判定されたりしない
 * @param body - レスポンスボディー全体
 * @param now - 現在のエポック時刻（ミリ秒）
 * @returns リセット時刻
 *   レスポンスボディーに指定がなければ undefined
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
