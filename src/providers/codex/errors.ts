import type { RateLimitResetReader } from "../../core/rate-limit.js";
import { jsonBody, resetFromFields } from "../../core/rate-limit.js";

/**
 * Body fields the backend uses to name a reset. A window-exhaustion rejection
 * carries `usage_limit_reached` with the seconds left on the window — the case
 * that used to classify as a terminal quota and never be retried at all.
 */
const CODEX_RESET_FIELDS = [
	"resets_in_seconds",
	"reset_after_seconds",
	"resets_at",
	"reset_at",
] as const;

/**
 * Reads the reset instant of the Codex window that rejected a request.
 *
 * Body only. The `x-codex-{primary,secondary}-reset-after-seconds` headers are
 * rollover snapshots the backend attaches to every response, one per window,
 * so they say nothing about which window refused: a burst 429 that would clear
 * in seconds still carries a primary rollover hours out, and reading it would
 * park the turn for those hours. They reach the operator through
 * `rateLimitDiagnostics` instead.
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
