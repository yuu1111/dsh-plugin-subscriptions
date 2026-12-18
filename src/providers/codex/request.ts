import { createHash } from "node:crypto";
import type { GenerateOptions } from "@deepseek-ai/dsh-llm";
import type { ResponsesRequestInput } from "../../translate/openai/responses.js";
import { toResponsesTools } from "../../translate/openai/responses.js";
import { CODEX_FAST_SERVICE_TIER } from "./constants.js";

/**
 * リクエストにシステムプロンプトがないときに使う既定の指示
 */
const DEFAULT_CODEX_INSTRUCTIONS =
	"You are Codex, a coding agent based on GPT-5. " +
	"Help the user with their software engineering tasks.";

const CODEX_CALL_ID_MAX_LENGTH = 64;
const CODEX_CALL_ID_PREFIX = "call_";

/**
 * Codex への送信直前にツール呼び出し ID の長さを制限する
 */
function normalizeCodexCallIds(
	input: ResponsesRequestInput["input"],
): ResponsesRequestInput["input"] {
	const mapping = new Map<string, string>();
	const used = new Set<string>();
	const callId = (item: Record<string, unknown>): string | undefined =>
		(item.type === "function_call" || item.type === "function_call_output") &&
		typeof item.call_id === "string"
			? item.call_id
			: undefined;

	for (const item of input) {
		const id = callId(item);
		if (id !== undefined && id.length <= CODEX_CALL_ID_MAX_LENGTH) {
			mapping.set(id, id);
			used.add(id);
		}
	}

	for (const item of input) {
		const id = callId(item);
		if (id === undefined || mapping.has(id)) {
			continue;
		}
		let attempt = 0;
		let normalized: string;
		do {
			const hash = createHash("sha256");
			if (attempt > 0) {
				hash.update(String(attempt)).update("\0");
			}
			const digest = hash.update(id).digest("hex");
			normalized = `${CODEX_CALL_ID_PREFIX}${digest.slice(0, CODEX_CALL_ID_MAX_LENGTH - CODEX_CALL_ID_PREFIX.length)}`;
			attempt += 1;
		} while (used.has(normalized));
		mapping.set(id, normalized);
		used.add(normalized);
	}

	return input.map((item) => {
		const id = callId(item);
		if (id === undefined) {
			return item;
		}
		const normalized = mapping.get(id) ?? id;
		return normalized === id ? item : { ...item, call_id: normalized };
	});
}

/**
 * 補ったツール出力の結果が不明であることを示す文言
 */
export const CODEX_UNKNOWN_TOOL_OUTCOME =
	"The tool call has no recorded result. Its outcome is unknown; verify external state before retrying any operation that may have side effects.";

/**
 * Responses 入力から、呼び出し側と出力側それぞれの呼び出し ID を集める
 *
 * @param input - 正規化済みの Responses 入力項目
 * @returns `function_call` と `function_call_output` の各アイテムの ID
 */
function collectToolCallIds(input: ResponsesRequestInput["input"]): {
	calls: Set<string>;
	outputs: Set<string>;
} {
	const calls = new Set<string>();
	const outputs = new Set<string>();
	for (const item of input) {
		if (typeof item.call_id !== "string") {
			continue;
		}
		if (item.type === "function_call") {
			calls.add(item.call_id);
		} else if (item.type === "function_call_output") {
			outputs.add(item.call_id);
		}
	}
	return { calls, outputs };
}

/**
 * ID の正規化後に、Responses 入力のツール呼び出しと出力の対応を整える
 *
 * @param input - 正規化済みの Responses 入力項目
 * @returns 呼び出しと出力に欠落がなければ元の配列、そうでなければ補正後の配列
 */
export function reconcileResponsesToolCalls(
	input: ResponsesRequestInput["input"],
): ResponsesRequestInput["input"] {
	const { calls, outputs } = collectToolCallIds(input);
	const missing = new Set([...calls].filter((callId) => !outputs.has(callId)));
	if (missing.size === 0 && [...outputs].every((callId) => calls.has(callId))) {
		return input;
	}
	const balanced: ResponsesRequestInput["input"] = [];
	for (const item of input) {
		if (
			item.type === "function_call_output" &&
			(typeof item.call_id !== "string" || !calls.has(item.call_id))
		) {
			continue;
		}
		balanced.push(item);
		if (
			item.type === "function_call" &&
			typeof item.call_id === "string" &&
			missing.delete(item.call_id)
		) {
			balanced.push({
				type: "function_call_output",
				call_id: item.call_id,
				output: CODEX_UNKNOWN_TOOL_OUTCOME,
			});
		}
	}
	return balanced;
}

/**
 * 選択した推論強度に対応する、送信用の `reasoning.effort` の値
 *
 * @param effort - 内部の推論強度名
 * @returns API に送る推論強度名
 */
export function codexWireEffort(effort: string): string {
	return effort === "ultra" ? "max" : effort;
}

/**
 * 1 回の生成に使う Responses のリクエスト本文
 *
 * @param options - 生成オプション
 * @param resolved - 解決済みのリクエスト入力
 * @param fast - 高速ティアを使うか
 * @returns Responses API のリクエスト本文
 */
export function codexRequestBody(
	options: GenerateOptions<string>,
	resolved: ResponsesRequestInput,
	fast: boolean,
): Record<string, unknown> & { input: ResponsesRequestInput["input"] } {
	return {
		model: options.model,
		instructions: resolved.instructions ?? DEFAULT_CODEX_INSTRUCTIONS,
		input: reconcileResponsesToolCalls(normalizeCodexCallIds(resolved.input)),
		...(options.tools !== undefined && options.tools.length > 0
			? {
					tools: toResponsesTools(options.tools, { strict: false }),
					tool_choice: "auto",
					parallel_tool_calls: true,
				}
			: {}),
		...(options.reasoningEffort !== undefined
			? {
					reasoning: {
						effort: codexWireEffort(String(options.reasoningEffort)),
						summary: "auto",
					},
				}
			: {}),
		store: false,
		stream: true,
		include: ["reasoning.encrypted_content"],
		...(options.sessionId !== undefined
			? { prompt_cache_key: String(options.sessionId) }
			: {}),
		...(fast ? { service_tier: CODEX_FAST_SERVICE_TIER } : {}),
	};
}
