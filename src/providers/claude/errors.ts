import type { RateLimitResetReader } from "../../core/rate-limit.js";
import {
	earliestReset,
	jsonBody,
	resetFromFields,
	resetInstantFromHeader,
} from "../../core/rate-limit.js";

/**
 * Anthropic がリセット時刻を示すために使う応答本文のフィールド
 */
const CLAUDE_RESET_FIELDS = [
	"resets_at",
	"resetsAt",
	"reset_at",
	"retry_after",
] as const;

/**
 * リクエストを拒否した Anthropic の使用量ウィンドウのリセット時刻を取得する
 *
 * @param response - 429 応答
 * @param body - 応答本文
 * @param now - 現在時刻(エポックミリ秒)
 */
export const claudeRateLimitReset: RateLimitResetReader = (
	response,
	body,
	now,
) => {
	const unified = earliestReset(
		resetInstantFromHeader(response, "anthropic-ratelimit-unified-reset", now),
		resetInstantFromHeader(
			response,
			"anthropic-ratelimit-unified-fallback-reset",
			now,
		),
	);
	if (unified !== undefined) {
		return unified;
	}
	return resetFromFields(jsonBody(body), CLAUDE_RESET_FIELDS, now);
};
