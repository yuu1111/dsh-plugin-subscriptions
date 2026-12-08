/**
 * One Anthropic request message.
 */
export interface AnthropicMessage {
	role: "user" | "assistant";
	content: Record<string, unknown>[];
}

/**
 * What a response's thinking is bound to, recorded with the response.
 *
 * Anthropic binds each returned `thinking` / `redacted_thinking` block to its
 * prefix (the top-level `system`, the set of `tools`, and everything before
 * the block in `messages`, thinking blocks and cache markers aside) and to the
 * thinking block that preceded it. A block sent back after its prefix changed
 * fails the server's check: it is silently dropped or the request is rejected
 * (HTTP 400), depending on the account. Recording the binding lets a later
 * request tell, before sending, which blocks are still valid. See
 * https://platform.claude.com/docs/en/build-with-claude/preserved-thinking#prefix-check
 */
export interface ThinkingBinding {
	// {@link prefixDigest} of the request the response was produced for.
	prefix: string;
	// {@link replayDigest} of the last thinking block that request sent; null when it sent none.
	prev: string | null;

	// Set on the response to a request sent after the API refused replayed
	// thinking: no thinking from before that response is sent again.
	reset?: true;
}

/**
 * Response-level part of the replay envelope this translator emits. The tag
 * keeps a history entry written by another adapter (or another envelope
 * shape) from being read as Anthropic thinking metadata, and a response
 * recorded without its binding is never replayed.
 */
export interface AnthropicReplayResponse extends Partial<ThinkingBinding> {
	kind: "anthropic";
	version: 2;
	// {@link responseContentDigest} of the response's own non-thinking content, as streamed.
	content?: string;
}

/**
 * Per-block replay metadata, aligned with the emitted blocks: a `thinking`
 * block keeps its signature, a `redacted_thinking` block keeps its opaque
 * payload, and every other block needs nothing.
 */
export type AnthropicBlockReplay =
	| Record<string, never>
	| { signature: string }
	| { redactedData: string };
