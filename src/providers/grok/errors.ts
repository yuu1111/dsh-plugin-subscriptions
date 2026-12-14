import type { RateLimitResetReader } from "../../core/rate-limit.js";
import { jsonBody, resetFromFields } from "../../core/rate-limit.js";

/**
 * xAI が待機時間またはリセット時刻を示す応答本文のフィールド
 */
const GROK_RESET_FIELDS = [
	"retry_after",
	"retry_after_seconds",
	"resets_at",
	"reset_at",
] as const;

/**
 * リクエストを拒否した xAI の使用量ウィンドウのリセット時刻を取得する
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
