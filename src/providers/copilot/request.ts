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
 * 1 リクエスト分のチャット用ツール定義
 *
 * Gemini モデル向けの補正を施す
 *
 * @param options - ハーネスの生成オプション
 * @returns 送信用のツール定義
 *   リクエストにツールがなければ undefined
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
 * 1 回の生成に使う Chat Completions のリクエスト本文
 *
 * 出力上限には `max_completion_tokens` を使う
 * Copilot の新しい OpenAI 系モデルは旧来の `max_tokens` を拒否する（HTTP 400 "Unsupported parameter"）
 * 残りのモデルも新しい方のパラメーター名を受け付ける
 *
 * @param options - ハーネスの生成オプション
 * @param messages - 通信形式に変換したメッセージ（画像は解決済み）
 * @returns JSON 本文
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
 * 1 回の生成に使う Responses のリクエスト本文（`/responses` にのみ対応するモデル群の通信形式）
 * 使用量は `response.completed` で届く
 *
 * @param options - ハーネスの生成オプション
 * @param resolved - 通信形式に変換した指示と入力（画像は解決済み）
 * @returns JSON 本文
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
