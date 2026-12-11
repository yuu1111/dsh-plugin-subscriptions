import {
	CLAUDE_CODE_IDENTITY,
	cacheControl,
	type PromptCacheTtl,
} from "./anthropic-cache.js";
import type { TranslatableMessage } from "./resolved.js";

/**
 * 最初の非システムメッセージのインデックス
 *
 * すべてがシステムメッセージなら
 * `messages.length`
 *
 * 会話の開始前にあるシステムメッセージは、運用者の冒頭の指示として `system` に入れる
 * 一方、開始後のシステムメッセージは会話途中の文脈である
 *
 * これを `system` に移すと
 * 履歴全体の前のバイト列が変わり、それ以降の全ターンのキャッシュが無効になる
 * そのため、`messages` 内の元の位置にリマインダーブロックとして残す
 *
 * @param messages - 会話順に並んだメッセージ
 * @returns 会話開始前と開始後を分けるインデックス
 */
export function conversationStart(
	messages: readonly TranslatableMessage[],
): number {
	const index = messages.findIndex((message) => message.role !== "system");
	return index === -1 ? messages.length : index;
}

/**
 * 必須の Claude Code 識別ブロック、明示的なシステムプロンプト、システムロールの
 * メッセージの順に Anthropic の `system` 配列を作る
 *
 * @param system - 明示的なシステムプロンプト
 *   指定されている場合のみ使用する
 * @param messages - 会話メッセージ
 *   会話開始前のシステムロールのテキストは末尾に追加し、
 * 開始後のシステムロールのメッセージは {@link toAnthropicMessages} に任せる
 * @param ttl - ツールとシステムのマーカーに使うキャッシュの有効期間
 *   既定値は5分
 * @returns システムのコンテンツブロック
 */
export function toAnthropicSystem(
	system?: string,
	messages?: readonly TranslatableMessage[],
	ttl?: PromptCacheTtl,
): Record<string, unknown>[] {
	const identity: Record<string, unknown> = {
		type: "text",
		text: CLAUDE_CODE_IDENTITY,
	};
	const blocks: Record<string, unknown>[] = [identity];
	if (system !== undefined && system.length > 0) {
		blocks.push({ type: "text", text: system });
	}
	const history = messages ?? [];
	for (const message of history.slice(0, conversationStart(history))) {
		for (const block of message.content) {
			if (block.type === "text") {
				blocks.push({ type: "text", text: block.text });
			}
		}
	}
	// `tools` renders ahead of `system`, so this one marker caches both. It is
	// deliberately separate from the message marks: a tool_choice or thinking
	// change invalidates the messages tier only, and this entry survives it.
	//
	// Anthropic processes `tools`, `system`, then `messages`, and rejects a
	// one-hour mark that follows a five-minute one (HTTP 400). This mark and the
	// message marks therefore share one TTL, which can never hit that ordering.
	const last = blocks.at(-1) ?? identity;
	last.cache_control = cacheControl(ttl);
	return blocks;
}
