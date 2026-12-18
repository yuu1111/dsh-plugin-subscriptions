import type { RateLimitResetReader } from "../../core/rate-limit.js";
import { jsonBody, resetFromFields } from "../../core/rate-limit.js";

export const CODEX_WEBSOCKET_UNCERTAIN = "CODEX_WEBSOCKET_UNCERTAIN";
export const CODEX_COMPACTION_UNCERTAIN = "CODEX_COMPACTION_UNCERTAIN";

/**
 * バックエンドがリセット時刻を示すために使う応答本文のフィールド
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
