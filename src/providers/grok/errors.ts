import type { RateLimitResetReader } from "../../core/rate-limit.js";
import { jsonBody, resetFromFields } from "../../core/rate-limit.js";

/** xAI が待機時間またはリセット時刻を示す応答本文のフィールド */
const GROK_RESET_FIELDS = [
	"retry_after",
	"retry_after_seconds",
	"resets_at",
	"reset_at",
] as const;

/**
 * リクエストを拒否した xAI の使用量ウィンドウのリセット時刻を取得する
 *
 * 参照するのは応答本文のみ
 *
 * xAI は OpenAI 互換の `x-ratelimit-reset-*` ヘッダー群を返すが、
 * 各値はバケットの切り替わりまでの時間（`6m0s` など）であり、全応答にバケットごとに付く
 * 429 の場合でも、通常、最短の値はまだ余裕があるバケットのものになる
 * （たとえばトークン枠を使い切ってもリクエスト枠は `0s`）
 *
 * それに従って待つと再試行回数を数秒で
 * 使い切りかねない
 *
 * これらのヘッダーは、代わりに `rateLimitDiagnostics` を通じて運用者に知らせる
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
