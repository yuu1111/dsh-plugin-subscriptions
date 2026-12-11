/**
 * OAuth トークンまたはデバイスコードのエンドポイントで発生したエラー
 *
 * 通知された Retry-After も保持する
 */

import { parseRetryAfterMs } from "./errors.js";
import { isRecord } from "./is-record.js";

/**
 * OAuth トークンエンドポイントのエラー
 *
 * プロバイダーが送信した場合は `error` コードも保持する
 */
export class OAuthEndpointError extends Error {
	// HTTP status of the token endpoint response.
	readonly status: number;
	// The provider's OAuth `error` code (e.g. `invalid_grant`), when present.
	readonly oauthCode: string | undefined;

	// The endpoint's `retry-after`, in ms, when it sent one. Usage/models
	// endpoints reuse this error type and can rate-limit progressively (each
	// hit within the window extends the next one), so a caller retrying on a
	// fixed schedule instead of honoring this can keep an account locked out
	// indefinitely.
	readonly retryAfterMs: number | undefined;

	constructor(
		message: string,
		status: number,
		oauthCode?: string,
		retryAfterMs?: number,
	) {
		super(message);
		this.name = "OAuthEndpointError";
		this.status = status;
		this.oauthCode = oauthCode;
		this.retryAfterMs = retryAfterMs;
	}
}

/**
 * OAuth エラー本文から エラーコードと詳細文を取り出す
 *
 * @param parsed - JSON として解釈済みのエラー本文
 * @returns エラーコードと詳細文 (無ければ undefined と空文字)
 */
function readOAuthErrorBody(parsed: Record<string, unknown>): {
	oauthCode: string | undefined;
	detail: string;
} {
	let oauthCode: string | undefined;
	let detail = "";
	if (typeof parsed.error === "string") {
		oauthCode = parsed.error;
	} else if (isRecord(parsed.error)) {
		const nested = parsed.error;
		if (typeof nested.code === "string" && nested.code.length > 0) {
			oauthCode = nested.code;
		}
		if (typeof nested.message === "string") {
			detail = nested.message;
		}
	}
	if (typeof parsed.error_description === "string") {
		detail = parsed.error_description;
	}
	return { oauthCode, detail };
}

/**
 * OAuth の JSON エラーボディーを読み取り、{@link OAuthEndpointError} に変換する
 *
 * 対応する形式は、RFC 6749（`{ error: "invalid_grant", error_description }`）と、現在 auth.openai.com のトークンエンドポイントが返す OpenAI API のエンベロープ（`{ error: { code: "refresh_token_reused", message } }`）の 2 種類
 * 恒久的な失敗の判定は `oauthCode` を使うため、どちらの形式でもエラーコードをここに設定する必要がある
 *
 * 形式を認識できないと、無効になったログインが削除されずに残り続ける
 *
 * @param response - トークンエンドポイントの失敗レスポンス
 * @param label - 診断情報の接頭辞に使うプロバイダー名
 * @returns 投げるエラー
 */
export async function oauthEndpointError(
	response: Response,
	label: string,
): Promise<OAuthEndpointError> {
	let oauthCode: string | undefined;
	let detail = "";
	try {
		const parsed: unknown = await response.json();
		if (isRecord(parsed)) {
			({ oauthCode, detail } = readOAuthErrorBody(parsed));
		}
		if (detail.length === 0) {
			detail = oauthCode ?? "";
		}
	} catch {
		// Only swallow error-body parsing: the HTTP status still identifies the failure.
	}
	const message =
		detail.length > 0
			? `${label} token endpoint error (HTTP ${String(response.status)}): ${detail}`
			: `${label} token endpoint error (HTTP ${String(response.status)})`;
	return new OAuthEndpointError(
		message,
		response.status,
		oauthCode,
		parseRetryAfterMs(response),
	);
}
