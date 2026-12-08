import {
	CLAUDE_CODE_IDENTITY,
	cacheControl,
	type PromptCacheTtl,
} from "./anthropic-cache.js";
import type { TranslatableMessage } from "./resolved.js";

/**
 * Index of the first non-system message; `messages.length` when every message
 * is a system one.
 *
 * A system message before the conversation starts is the operator's opening
 * instruction and belongs in the `system` slot. One that arrives later is
 * mid-conversation context, and hoisting it into `system` would move bytes in
 * front of the whole history — invalidating every cached turn behind it — so
 * it stays where it is, as a reminder block in `messages`.
 *
 * @param messages - ordered conversation messages.
 * @returns the boundary index separating the two.
 */
export function conversationStart(
	messages: readonly TranslatableMessage[],
): number {
	const index = messages.findIndex((message) => message.role !== "system");
	return index === -1 ? messages.length : index;
}

/**
 * Build the Anthropic `system` array: the mandatory Claude Code identity
 * block, then the explicit system prompt, then any system-role messages.
 *
 * @param system - explicit system prompt, when set.
 * @param messages - conversation messages; the system-role text preceding the
 * conversation is appended, and a later one is left to {@link toAnthropicMessages}.
 * @param ttl - cache lifetime for the tools+system mark; defaults to five minutes.
 * @returns the system content blocks.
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
