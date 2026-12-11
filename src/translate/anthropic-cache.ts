/**
 * Claude Code として識別するためのブロック
 *
 * サブスクリプション用エンドポイントは
 * Claude Code を名乗らないリクエストを拒否するため、すべてのリクエストで
 * このブロックを最初の system エントリに置く必要がある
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
 *
 * ブレークポイントは、先行リクエストが書き込んだエントリを最大20ブロック前までしか
 * 探索しないため、マーカーの間隔はそれより短くする
 *
 * エージェントの1ターンで十数個の
 * tool_use/tool_result ブロックが一度に追加されることがあり、末尾だけにマーカーを
 * 置くと、通知なしに前回のマーカーが探索範囲外になり、プレフィックス全体を再構築する
 */
export const CACHE_BLOCK_STRIDE = 15;

/**
 * 1リクエストあたりのメッセージのブレークポイント数
 *
 * Anthropic が許容するのは
 * 合計4つで、最後の `system` ブロックが4つ目を使うため履歴に使えるのは3つ
 * これにより、1ターンでおよそ {@link CACHE_BLOCK_STRIDE} × 3 ブロック追加されても、
 * キャッシュから読み取れる
 */
export const MESSAGE_CACHE_BREAKPOINTS = 3;

/**
 * Anthropic が最後の利用からキャッシュエントリを保持する期間
 *
 * 5分（API の既定値）
 * または1時間
 *
 * 書き込み料金は入力の基本料金に対して1時間では2倍、5分では1.25倍
 * 読み取り料金はどちらも同じ
 */
export type PromptCacheTtl = "5m" | "1h";

/**
 * API の既定値
 *
 * この TTL のマーカーには `ttl` フィールドを含めない
 */
export const DEFAULT_PROMPT_CACHE_TTL: PromptCacheTtl = "5m";

/**
 * `cache_control` マーカーを1つ作成する
 *
 * 5分は `ttl` の省略で表すため、明示的に変更しないリクエストは過去のリリースが
 * 送信したものとバイト単位で一致する
 *
 * @param ttl - キャッシュの有効期間
 *   既定値は5分
 * @returns 新しいマーカーオブジェクト
 *   呼び出し側では各マーカーを1ブロックに付ける
 */
export function cacheControl(
	ttl: PromptCacheTtl = DEFAULT_PROMPT_CACHE_TTL,
): Record<string, unknown> {
	return ttl === "1h"
		? { type: "ephemeral", ttl: "1h" }
		: { type: "ephemeral" };
}
