import { parseRetryAfterMs } from "./errors.js";
import { isRecord } from "./is-record.js";

/**
 * OAuth トークンエンドポイントのエラー
 */
export class OAuthEndpointError extends Error {
	readonly status: number;
	readonly oauthCode: string | undefined;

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
		/* 応答を解析できなくても、トークン交換の HTTP エラーを優先する */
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
