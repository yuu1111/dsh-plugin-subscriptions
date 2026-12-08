import type { RateLimitResetReader } from "../../core/rate-limit.js";
import { jsonBody, resetFromFields } from "../../core/rate-limit.js";

/** Body fields xAI uses to name a delay or reset. */
const GROK_RESET_FIELDS = [
	"retry_after",
	"retry_after_seconds",
	"resets_at",
	"reset_at",
] as const;

/**
 * Reads the reset instant of the xAI window that rejected a request.
 *
 * Body only. xAI serves the OpenAI-compatible `x-ratelimit-reset-*` family,
 * whose values are rollover durations (`6m0s`) present on every response, one
 * per bucket — on a 429 the earliest of them is usually a bucket with room
 * (`0s` for the request bucket while the token bucket is the one exhausted),
 * which would burn the whole retry budget in seconds. They reach the operator
 * through `rateLimitDiagnostics` instead.
 *
 * @param _response - 失敗したレスポンス（未使用）
 * @param body - レスポンス本文
 * @param now - 現在のエポックミリ秒
 * @returns リセット時刻のエポックミリ秒、不明なら undefined
 */
export const grokRateLimitReset: RateLimitResetReader = (
	_response,
	body,
	now,
) => resetFromFields(jsonBody(body), GROK_RESET_FIELDS, now);
