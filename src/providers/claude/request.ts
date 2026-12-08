import type { GenerateOptions } from "@deepseek-ai/dsh-llm";
import type { PromptCacheTtl } from "../../translate/anthropic-cache.js";
import { requestBaseDigest } from "../../translate/anthropic-digest.js";
import {
	assembleAnthropicMessages,
	markMessageCache,
} from "../../translate/anthropic-messages.js";
import { toAnthropicSystem } from "../../translate/anthropic-system.js";
import {
	toAnthropicTools,
	toAnthropicToolsDeferred,
} from "../../translate/anthropic-tools.js";
import type { ThinkingBinding } from "../../translate/anthropic-types.js";
import type {
	ImageRequestLimit,
	TranslatableMessage,
} from "../../translate/resolved.js";

/**
 * Anthropic rejects any image edge over 2000px once a request carries many
 * images, and every later turn resends the history, so one oversized
 * screenshot would fail the session for good (#110). Images are sent within
 * this cap; 3.75MB encoded stays under the 5MB base64 per-image limit.
 * Images over 1MB are re-encoded at their own size too: a lossless 2–4MB
 * screenshot would otherwise let only five or six images fit the request
 * image budget below before older ones are offloaded.
 */
export const CLAUDE_IMAGE_LIMIT: ImageRequestLimit = {
	maxEdge: 2000,
	maxBytes: 3_750_000,
	softBytes: 1_000_000,
};

/**
 * Inline image data a Claude request may carry, in base64 bytes. Every turn
 * resends the history, so screenshots accumulate until the request passes the
 * API's 32MB body limit and every later turn and compaction fails with HTTP
 * 413 `request_too_large`. Past this budget the host offloads the oldest
 * images to text and retries; the remaining 12MB holds prompts, tools, and text.
 */
export const CLAUDE_REQUEST_IMAGE_BUDGET = 20 * 1024 * 1024;

/**
 * Beta that lets a request choose what happens to a replayed thinking block
 * whose prefix no longer matches, and makes the API report every dropped
 * block in `input_transformations`. Claude Code sends it.
 * https://platform.claude.com/docs/en/build-with-claude/preserved-thinking#preserved-thinking-controls
 */
export const CLAUDE_THINKING_BINDING_BETA =
	"thinking-binding-controls-2026-08-01";

/**
 * Whether a model checks a replayed thinking block's prefix: Claude 5.1 and
 * later. Ids spell the version as `-<major>-<minor>` (`claude-opus-5-5`,
 * `claude-fable-5-1`); a bare major (`claude-opus-5`) or a date suffix is x.0.
 *
 * @param model - モデル ID
 * @returns プレフィックスを検査するなら true
 */
export function checksThinkingPrefix(model: string): boolean {
	const match = /^claude-[a-z]+-(\d+)(?:-(\d{1,2}))?(?:-|$)/.exec(model);
	if (match === null) {
		return false;
	}
	const major = Number(match[1]);
	const minor = match[2] === undefined ? 0 : Number(match[2]);
	return major > 5 || (major === 5 && minor >= 1);
}

/**
 * The request's `thinking` parameter with `block_binding` set to drop, not
 * reject, a replayed block that no longer matches its prefix.
 *
 * The plugin only replays blocks whose recorded prefix still matches, so this
 * is a backstop for a mismatch it cannot see. Accounts created on or after
 * 2026-08-31 otherwise get an HTTP 400 for it. It is sent only to models that
 * run the check ({@link checksThinkingPrefix}), only alongside
 * {@link CLAUDE_THINKING_BINDING_BETA} (without which the API rejects the
 * field), and only on adaptive thinking, which Sonnet and Haiku 5.5 require
 * for it.
 *
 * @param model - the concrete model.
 * @param thinking - the thinking parameter the model takes, if any.
 * @returns the parameter to send.
 */
export function withThinkingBinding(
	model: string,
	thinking: Record<string, unknown> | undefined,
): Record<string, unknown> | undefined {
	if (thinking?.type !== "adaptive" || !checksThinkingPrefix(model)) {
		return thinking;
	}
	return {
		...thinking,
		block_binding: { prefix_mismatch_behavior: "drop_block" },
	};
}

/**
 * リクエストのツール定義を Anthropic 形式へ変換する 遅延読み込み指定があれば遅延形式を使う
 *
 * @param requestTools - リクエストのツール定義
 * @param deferToolPatterns - 遅延読み込みにするツール名パターン
 * @returns Anthropic の tools 配列、ツールがなければ undefined
 */
function buildAnthropicTools(
	requestTools: GenerateOptions<string>["tools"],
	deferToolPatterns: readonly string[],
): Record<string, unknown>[] | undefined {
	if (requestTools === undefined || requestTools.length === 0) {
		return undefined;
	}
	if (
		deferToolPatterns.length === 0 &&
		!requestTools.some((tool) => tool.deferLoading === true)
	) {
		return toAnthropicTools(requestTools);
	}
	return toAnthropicToolsDeferred(requestTools, {
		deferPatterns: deferToolPatterns,
	});
}

/**
 * Assemble the Anthropic request body.
 *
 * Extracted from the adapter so the wire shape — cache breakpoints above all —
 * is testable without a network round trip. The message array is marked before
 * it is placed so the breakpoints land on the blocks the body ships: one on the
 * last `system` block (covering `tools` + `system`, which render ahead of it)
 * and up to three across the history, Anthropic's four-slot maximum.
 *
 * @param options - the generate request.
 * @param messages - conversation messages with images already resolved.
 * @param maxTokens - the resolved output cap.
 * @param thinking - the thinking parameter, when the model takes one.
 * @param effort - the reasoning effort, when the model advertises efforts.
 * @param cacheTtl - lifetime of every cache breakpoint; defaults to five minutes.
 * @param deferToolPatterns - tool-name patterns to send deferred (see {@link toAnthropicToolsDeferred}); empty keeps the body unchanged.
 * Requests that carry a `purpose` (compaction, session titles) always use five
 * minutes to preserve their existing auxiliary-request behavior. A five-minute
 * mark can still read an entry a one-hour mark wrote.
 * @returns the JSON body to POST.
 */
export function claudeRequestBody(
	options: GenerateOptions<string>,
	messages: readonly TranslatableMessage[],
	maxTokens: number,
	thinking?: Record<string, unknown>,
	effort?: string,
	cacheTtl?: PromptCacheTtl,
	deferToolPatterns: readonly string[] = [],
): Record<string, unknown> {
	return claudeRequest(
		options,
		messages,
		maxTokens,
		thinking,
		effort,
		cacheTtl,
		true,
		deferToolPatterns,
	).body;
}

/**
 * {@link claudeRequestBody} plus the binding the response to it must record.
 *
 * @param options - 生成オプション
 * @param messages - 変換済みメッセージ
 * @param maxTokens - 最大トークン数
 * @param thinking - thinking 設定
 * @param effort - 推論強度
 * @param cacheTtl - プロンプトキャッシュの TTL
 * @param replayThinking - false sends no replayed thinking (the fallback after
 * the API refused a replayed block).
 * @param deferToolPatterns - tool-name patterns to send deferred (see {@link toAnthropicToolsDeferred}); empty keeps the body unchanged.
 * @returns リクエスト本文・thinking の束縛・再送した thinking 数
 */
export function claudeRequest(
	options: GenerateOptions<string>,
	messages: readonly TranslatableMessage[],
	maxTokens: number,
	thinking?: Record<string, unknown>,
	effort?: string,
	cacheTtl?: PromptCacheTtl,
	replayThinking = true,
	deferToolPatterns: readonly string[] = [],
): {
	body: Record<string, unknown>;
	binding: ThinkingBinding;
	replayedThinking: number;
} {
	const ttl = options.purpose === undefined ? cacheTtl : undefined;
	const system = toAnthropicSystem(options.system, messages, ttl);
	const tools = buildAnthropicTools(options.tools, deferToolPatterns);
	// Signed thinking goes back only to the route and model that produced it,
	// and only while its prefix is unchanged; the account pool has already
	// narrowed replay to the same account.
	const assembled = assembleAnthropicMessages(messages, {
		provider: options.provider,
		model: options.model,
		base: requestBaseDigest(system, tools),
		...(replayThinking ? {} : { disabled: true }),
	});
	markMessageCache(assembled.messages, ttl);
	const bound = withThinkingBinding(options.model, thinking);
	return {
		body: {
			model: options.model,
			max_tokens: maxTokens,
			system,
			messages: assembled.messages,
			...(tools === undefined ? {} : { tools }),
			...(bound === undefined ? {} : { thinking: bound }),
			...(effort === undefined ? {} : { output_config: { effort } }),
			stream: true,
			...(options.sessionId !== undefined
				? { metadata: { user_id: String(options.sessionId) } }
				: {}),
		},
		binding: assembled.binding,
		replayedThinking: assembled.replayedThinking,
	};
}
