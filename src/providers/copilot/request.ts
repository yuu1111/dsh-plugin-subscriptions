import type { GenerateOptions } from "@deepseek-ai/dsh-llm";
import { toChatTools } from "../../translate/chat-completions-messages.js";
import {
	isCopilotGeminiModel,
	sanitizeCopilotGeminiChatTools,
} from "../../translate/copilot-gemini-schema.js";
import type { ResponsesRequestInput } from "../../translate/responses.js";
import { toResponsesTools } from "../../translate/responses.js";
import {
	sanitizeCopilotChatMessages,
	sanitizeCopilotResponsesInput,
} from "./sanitize.js";

/**
 * The chat tools of one request, repaired for Gemini models.
 *
 * @param options - the harness generate options
 * @returns the wire tools, or undefined when the request carries none
 */
function copilotChatTools(options: GenerateOptions) {
	if (options.tools === undefined || options.tools.length === 0) {
		return undefined;
	}
	const chatTools = toChatTools(options.tools);
	return isCopilotGeminiModel(options.model)
		? sanitizeCopilotGeminiChatTools(chatTools)
		: chatTools;
}

/**
 * The chat completions request body for one generation. The output cap rides
 * `max_completion_tokens` — the newer OpenAI-family models on Copilot reject
 * the legacy `max_tokens` parameter outright (HTTP 400 "Unsupported
 * parameter"), and the rest of the catalog accepts the new spelling.
 *
 * @param options - the harness generate options.
 * @param messages - translated wire messages (images pre-resolved).
 * @returns the JSON body.
 */
export function copilotChatRequestBody(
	options: GenerateOptions,
	messages: Record<string, unknown>[],
): Record<string, unknown> {
	const tools = copilotChatTools(options);
	return {
		model: options.model,
		messages: sanitizeCopilotChatMessages(messages),
		...(tools !== undefined && tools.length > 0
			? { tools, tool_choice: "auto" }
			: {}),
		...(options.maxTokens !== undefined
			? { max_completion_tokens: options.maxTokens }
			: {}),
		// The harness only passes an effort the resolved model advertised (the
		// catalog's reasoning_effort array), and copilotRequestWire keeps the
		// tools+effort combination off this wire for models that reject it.
		...(options.reasoningEffort !== undefined
			? { reasoning_effort: String(options.reasoningEffort) }
			: {}),
		// The upstream is stream-only; usage arrives on the terminal chunk.
		stream: true,
		stream_options: { include_usage: true },
	};
}

/**
 * The Responses request body for one generation (the wire the `/responses`-
 * only model families speak). Usage arrives on `response.completed`.
 *
 * @param options - the harness generate options.
 * @param resolved - translated instructions + input (images pre-resolved).
 * @returns the JSON body.
 */
export function copilotResponsesRequestBody(
	options: GenerateOptions,
	resolved: ResponsesRequestInput,
): Record<string, unknown> {
	return {
		model: options.model,
		...(resolved.instructions !== undefined
			? { instructions: resolved.instructions }
			: {}),
		input: sanitizeCopilotResponsesInput(resolved.input),
		...(options.tools !== undefined && options.tools.length > 0
			? {
					tools: toResponsesTools(options.tools, { strict: false }),
					tool_choice: "auto",
				}
			: {}),
		...(options.maxTokens !== undefined
			? { max_output_tokens: options.maxTokens }
			: {}),
		// The Responses wire spells the effort nested; only advertised efforts
		// ever reach this branch (see copilotChatRequestBody).
		...(options.reasoningEffort !== undefined
			? { reasoning: { effort: String(options.reasoningEffort) } }
			: {}),
		// [2026-08-23]-[a reasoning model continuing a tool chain must replay its
		// encrypted reasoning on the next request, and the blobs only arrive when
		// asked for; for non-reasoning models the include is a no-op]
		include: ["reasoning.encrypted_content"],
		stream: true,
	};
}
