import type { FetchFn } from "../../core/async.js";
import { httpLlmError } from "../../core/errors.js";
import {
	ANTIGRAVITY_DEFAULT_BASE_URL,
	ANTIGRAVITY_DEFAULT_USER_AGENT,
	ANTIGRAVITY_PROD_BASE_URL,
	type AntigravityRuntimeConfig,
	antigravityBaseURL,
} from "./config.js";

/**
 * Try the production endpoint only when the default endpoint is unavailable.
 *
 * @param method - v1internal のメソッド名
 * @param init - fetch に渡す初期化オブジェクト
 * @param runtime - 実行時設定
 * @param fetchFn - 通信に使う fetch 関数
 * @returns 上流のレスポンス
 */
export async function fetchAntigravity(
	method: string,
	init: RequestInit,
	runtime: AntigravityRuntimeConfig,
	fetchFn: FetchFn,
): Promise<Response> {
	// Explicit origins stay pinned, and onboarding is not repeated across endpoints.
	const endpoints =
		runtime.baseURL?.trim() || method === "onboardUser"
			? [antigravityBaseURL(runtime.baseURL)]
			: [ANTIGRAVITY_DEFAULT_BASE_URL, ANTIGRAVITY_PROD_BASE_URL];
	for (const [index, endpoint] of endpoints.entries()) {
		init.signal?.throwIfAborted();
		let response: Response;
		try {
			response = await fetchFn(`${endpoint}/v1internal:${method}`, init);
		} catch (error) {
			if (init.signal?.aborted || index === endpoints.length - 1) {
				throw error;
			}
			continue;
		}
		if (
			index === endpoints.length - 1 ||
			![404, 502, 503, 504].includes(response.status)
		) {
			return response;
		}
		await response.body?.cancel();
	}
	throw new Error("Antigravity endpoint list is empty");
}

/**
 * Shared Antigravity API headers.
 *
 * @param accessToken - アクセストークン
 * @param userAgent - User-Agent ヘッダーの値
 * @returns リクエストヘッダー
 */
export function antigravityHeaders(
	accessToken: string,
	userAgent = ANTIGRAVITY_DEFAULT_USER_AGENT,
): Record<string, string> {
	return {
		authorization: `Bearer ${accessToken}`,
		"content-type": "application/json",
		"user-agent": userAgent,
	};
}

/**
 * POST a v1internal JSON method and classify non-2xx responses.
 *
 * @param method - v1internal のメソッド名
 * @param body - リクエスト本文
 * @param accessToken - アクセストークン
 * @param runtime - 実行時設定
 * @param fetchFn - 通信に使う fetch 関数
 * @param signal - 中断用シグナル
 * @returns 応答本文を JSON として読み取った値
 */
export async function callInternal(
	method: string,
	body: unknown,
	accessToken: string,
	runtime: AntigravityRuntimeConfig,
	fetchFn: FetchFn,
	signal?: AbortSignal,
): Promise<unknown> {
	const response = await fetchAntigravity(
		method,
		{
			method: "POST",
			headers: antigravityHeaders(accessToken, runtime.userAgent),
			body: JSON.stringify(body),
			...(signal === undefined ? {} : { signal }),
		},
		runtime,
		fetchFn,
	);
	if (!response.ok) {
		throw await httpLlmError(response, `Antigravity ${method}`);
	}
	return response.json();
}
