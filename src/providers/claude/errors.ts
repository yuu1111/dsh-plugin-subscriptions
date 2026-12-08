import type { RateLimitResetReader } from "../../core/rate-limit.js";
import {
	earliestReset,
	jsonBody,
	resetFromFields,
	resetInstantFromHeader,
} from "../../core/rate-limit.js";

/**
 * Body fields Anthropic uses to name a reset instant, read when the unified
 * headers are absent.
 */
const CLAUDE_RESET_FIELDS = [
	"resets_at",
	"resetsAt",
	"reset_at",
	"retry_after",
] as const;

/**
 * Reads the reset instant of the Anthropic window that rejected a request.
 *
 * `anthropic-ratelimit-unified-*` is the subscription-plan family — the one
 * Claude Code renders as "resets 3pm" — and is the only header that names the
 * window which actually rejected this request. The per-bucket
 * `anthropic-ratelimit-{requests,tokens,input-tokens,output-tokens}-reset`
 * headers are deliberately not read: they are rollover snapshots attached to
 * every response, so on a 429 they cannot say which bucket refused, and the
 * earliest of them is typically the bucket that still had room — a wait that
 * lands straight back in the closed window. They reach the operator through
 * `rateLimitDiagnostics` instead.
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
