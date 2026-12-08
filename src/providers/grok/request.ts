import type { GenerateOptions } from "@deepseek-ai/dsh-llm";
import type { ResponsesRequestInput } from "../../translate/responses.js";
import { toResponsesTools } from "../../translate/responses.js";

/**
 * Build one xAI Responses request body (exported for tests, like
 * {@link codexRequestBody}). The tool trio renders only when tools exist:
 * A reported xAI 400 invalid-argument on tool-less calls motivated omitting
 * tool controls when no tools are supplied. Keep this endpoint-specific
 * compatibility measure separate from assumptions about other backends.
 *
 * @param options - 生成オプション
 * @param resolved - 解決済みの Responses 入力
 * @returns リクエスト本文
 */
export function grokRequestBody(
	options: GenerateOptions,
	resolved: ResponsesRequestInput,
): Record<string, unknown> {
	return {
		model: options.model,
		...(resolved.instructions === undefined
			? {}
			: { instructions: resolved.instructions }),
		input: resolved.input,
		...(options.tools !== undefined && options.tools.length > 0
			? {
					tools: toResponsesTools(options.tools),
					tool_choice: "auto",
					parallel_tool_calls: true,
				}
			: {}),
		...(options.maxTokens !== undefined
			? { max_output_tokens: options.maxTokens }
			: {}),
		// The harness only passes an effort the resolved model advertised (the
		// CLI catalog's), so this never reaches a model that rejects it.
		...(options.reasoningEffort !== undefined
			? { reasoning: { effort: String(options.reasoningEffort) } }
			: {}),
		// Cache-affinity hint (mirrors codex): xAI caches prompts per server,
		// and `prompt_cache_key` is the Responses-API signal that routes repeat
		// requests back to the cache-holding shard — without it every turn's
		// cache hit is shard-routing luck. The session id is the stable key
		// xAI's own docs recommend.
		...(options.sessionId !== undefined
			? { prompt_cache_key: String(options.sessionId) }
			: {}),
		store: false,
		stream: true,
	};
}
