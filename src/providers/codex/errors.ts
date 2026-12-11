import type { RateLimitResetReader } from "../../core/rate-limit.js";
import { jsonBody, resetFromFields } from "../../core/rate-limit.js";

/**
 * バックエンドがリセット時刻を示すために使う応答本文のフィールド
 *
 * 使用量ウィンドウの枠を使い切って拒否された場合は
 * `usage_limit_reached` とウィンドウの残り秒数が返る
 *
 * このケースは以前、再試行しても解消しないクォータ切れと判定され、
 * まったく再試行されなかった
 */
const CODEX_RESET_FIELDS = [
	"resets_in_seconds",
	"reset_after_seconds",
	"resets_at",
	"reset_at",
] as const;

/**
 * リクエストを拒否した Codex の使用量ウィンドウのリセット時刻を取得する
 *
 * 参照するのは応答本文のみ
 *
 * バックエンドは `x-codex-{primary,secondary}-reset-after-seconds` ヘッダーを
 * 全応答にウィンドウごとに付ける
 *
 * これは各ウィンドウの切り替わり時刻までの秒数であり、どのウィンドウが
 * リクエストを拒否したかはわからない
 *
 * 短時間にリクエストが集中して数秒で解消する 429 にも、数時間先の
 * プライマリーウィンドウの切り替わりが含まれ、それに従うとターンを数時間待たせることになる
 * これらのヘッダーは、代わりに `rateLimitDiagnostics` を通じて運用者に知らせる
 *
 * @param _response - 失敗したレスポンス（ヘッダーは使わない）
 * @param body - レスポンス本文
 * @param now - 現在時刻のエポックミリ秒
 * @returns リセット時刻のエポックミリ秒（読み取れなければ undefined）
 */
export const codexRateLimitReset: RateLimitResetReader = (
	_response,
	body,
	now,
) => resetFromFields(jsonBody(body), CODEX_RESET_FIELDS, now);
