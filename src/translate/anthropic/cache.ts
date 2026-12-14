/**
 * Claude Code として識別するためのブロック
 */
export const CLAUDE_CODE_IDENTITY =
	"You are Claude Code, Anthropic's official CLI for Claude.";

/**
 * 会話途中のシステムメッセージを履歴中の元の位置で囲むタグ
 */
export const SYSTEM_REMINDER_OPEN = "<system-reminder>";

/**
 * 履歴中のシステムメッセージを閉じるタグ
 */
export const SYSTEM_REMINDER_CLOSE = "</system-reminder>";

/**
 * 隣り合うメッセージのブレークポイント間の距離（コンテンツブロック数）
 */
export const CACHE_BLOCK_STRIDE = 15;

/**
 * 1リクエストあたりのメッセージのブレークポイント数
 */
export const MESSAGE_CACHE_BREAKPOINTS = 3;

/**
 * Anthropic が最後の利用からキャッシュエントリを保持する期間
 */
export type PromptCacheTtl = "5m" | "1h";

/**
 * API の既定値
 */
export const DEFAULT_PROMPT_CACHE_TTL: PromptCacheTtl = "5m";

/**
 * `cache_control` マーカーを1つ作成する
 *
 * @param ttl - キャッシュの有効期間
 * @returns 新しいマーカーオブジェクト
 *   呼び出し側では各マーカーを1ブロックに付ける
 */
export function cacheControl(ttl: PromptCacheTtl): Record<string, unknown> {
	return ttl === "1h"
		? { type: "ephemeral", ttl: "1h" }
		: { type: "ephemeral" };
}
