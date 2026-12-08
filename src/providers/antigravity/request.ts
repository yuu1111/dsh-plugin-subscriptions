import type { AntigravitySession } from "../../auth/session-types.js";
import type { FetchFn } from "../../core/async.js";
import { proxiedFetch } from "../../core/http.js";
import type { AntigravityRequest } from "../../translate/antigravity/translate.js";
import { type AntigravityRuntimeConfig, antigravityBaseURL } from "./config.js";
import { antigravityHeaders, fetchAntigravity } from "./http.js";

/**
 * URL for either v1internal generation transport.
 *
 * @param baseURL - ベース URL
 * @param stream - ストリーミングなら true
 * @returns 生成エンドポイントの URL
 */
export function antigravityGenerateURL(
	baseURL: string | undefined,
	stream: boolean,
): string {
	return `${antigravityBaseURL(baseURL)}/v1internal:${stream ? "streamGenerateContent?alt=sse" : "generateContent"}`;
}

/**
 * Forward one already-built payload to generateContent or streamGenerateContent.
 *
 * @param session - セッション
 * @param payload - 構築済みのペイロード
 * @param stream - ストリーミングなら true
 * @param runtime - 実行時設定
 * @param fetchFn - 通信に使う fetch 関数
 * @param signal - 中断用シグナル
 * @returns 上流のレスポンス
 */
export async function requestAntigravityContent(
	session: AntigravitySession,
	payload: AntigravityRequest,
	stream: boolean,
	runtime: AntigravityRuntimeConfig = {},
	fetchFn: FetchFn = proxiedFetch,
	signal?: AbortSignal,
): Promise<Response> {
	return fetchAntigravity(
		stream ? "streamGenerateContent?alt=sse" : "generateContent",
		{
			method: "POST",
			headers: {
				...antigravityHeaders(session.accessToken, runtime.userAgent),
				accept: stream ? "text/event-stream" : "application/json",
			},
			body: JSON.stringify(payload),
			...(signal === undefined ? {} : { signal }),
		},
		runtime,
		fetchFn,
	);
}
