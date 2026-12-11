import type { GenerateOptions } from "@deepseek-ai/dsh-llm";
import type { ResponsesRequestInput } from "../../translate/openai/responses.js";
import { toResponsesTools } from "../../translate/openai/responses.js";

/**
 * xAI Responses のリクエスト本文を組み立てる（{@link codexRequestBody} と同様にテスト用に公開する）
 * ツール関連の 3 項目はツールがある場合にだけ出力する
 *
 * ツールなしの呼び出しで xAI が
 * 400 invalid-argument を返したとの報告があるため、ツールを渡さない場合は制御項目も省く
 * このエンドポイント固有の互換性対策を、ほかのバックエンドに関する前提へ広げない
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
		...(options.reasoningEffort !== undefined
			? { reasoning: { effort: String(options.reasoningEffort) } }
			: {}),
		...(options.sessionId !== undefined
			? { prompt_cache_key: String(options.sessionId) }
			: {}),
		store: false,
		stream: true,
	};
}
