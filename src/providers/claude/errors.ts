import type { RateLimitResetReader } from "../../core/rate-limit.js";
import {
	earliestReset,
	jsonBody,
	resetFromFields,
	resetInstantFromHeader,
} from "../../core/rate-limit.js";

/**
 * Anthropic がリセット時刻を示すために使う応答本文のフィールド
 * 統合レート制限ヘッダーがない場合に参照する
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
 * `anthropic-ratelimit-unified-*` はサブスクリプションプラン用のヘッダー群で、Claude Code では
 * "resets 3pm" のように表示される
 *
 * 実際にリクエストを拒否したウィンドウを特定できるのは、
 * このヘッダー群だけである
 *
 * バケットごとの
 * `anthropic-ratelimit-{requests,tokens,input-tokens,output-tokens}-reset` ヘッダーはあえて参照しない
 * 各バケットの切り替わり時刻を全応答に付けるだけなので、429 の原因となったバケットはわからない
 * 通常、最も早い時刻を示すのはまだ余裕のあるバケットで、その時刻まで待って再試行しても制限にかかる
 * これらのヘッダーは、代わりに `rateLimitDiagnostics` を通じて運用者に知らせる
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
