import { createHash } from "node:crypto";
import type { GenerateOptions } from "@deepseek-ai/dsh-llm";
import { LlmError } from "@deepseek-ai/dsh-llm";
import type { CompatibleMessage as Message } from "../../core/compat.js";
import { ToolCallId } from "../../core/compat.js";
import type { ResponsesRequestInput } from "../../translate/responses.js";
import { toResponsesTools } from "../../translate/responses.js";
import { CODEX_FAST_SERVICE_TIER } from "./constants.js";

/** リクエストにシステムプロンプトがないときに使う既定の指示 */
const DEFAULT_CODEX_INSTRUCTIONS =
	"You are Codex, a coding agent based on GPT-5. " +
	"Help the user with their software engineering tasks.";

const CODEX_CALL_ID_MAX_LENGTH = 64;
const CODEX_CALL_ID_PREFIX = "call_";

/**
 * Codex への送信直前にツール呼び出し ID の長さを制限する
 *
 * Grok でも使う共通の Responses 変換は変更しない
 * 短い ID はそのまま使い、上限を超える ID は決定的なハッシュ値に置き換える
 *
 * リクエスト内の既存 ID をすべて
 * 先に予約し、生成した ID が有効な短い ID や、ほかの長すぎる ID と衝突しないようにする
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
 *
 * モデルは再試行の前に結果を確認する必要がある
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
 * すべての `function_call` に
 * 出力を割り当て、すべての `function_call_output` に対応する呼び出しがあるようにする
 * 出力がない場合は、結果不明の文言を含むエラー形式の出力を補い、呼び出し元のない出力は除外する
 * 同じ ID の呼び出しが重複しても、補う出力は 1 件だけ
 *
 * 補正はこのリクエスト内に限り、保存済みの履歴は正本として変更しない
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
 * Codex の "ultra" はクライアント側の選択肢
 * （最大の推論強度とサブエージェントへの先回りした委譲）で、Codex CLI 自体も Responses API に送る際は `max` に変換する
 * バックエンドに `ultra` をそのまま送ると HTTP 400 になる
 *
 * モデル検出の結果にはもう含まれないが、
 * その変更前に保存した推論強度はここに届く場合がある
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
 * 高速ティア（入力欄の Speed 切り替え、Codex CLI の高速モード）を
 * 使う場合は `service_tier: priority` を送る
 *
 * それ以外は CLI と同様にフィールド自体を省く（標準ティアは明示しない）
 *
 * @param options - 生成オプション
 * @param resolved - 解決済みのリクエスト入力
 * @param fast - 高速ティアを使うか
 * @returns Responses API のリクエスト本文
 */
export function codexRequestBody(
	options: GenerateOptions,
	resolved: ResponsesRequestInput,
	fast: boolean,
): Record<string, unknown> {
	return {
		model: options.model,
		instructions: resolved.instructions ?? DEFAULT_CODEX_INSTRUCTIONS,
		input: reconcileResponsesToolCalls(normalizeCodexCallIds(resolved.input)),
		// Omit tool controls for tool-less requests, matching the other adapters.
		// This is request-shape consistency, not a claim that Codex rejects the
		// controls when no tools are supplied.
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

/**
 * 現行ハーネスで独立したメッセージとして扱うツールメッセージを、Codex への送信前に変換する
 *
 * @param messages - 元のメッセージ列
 * @returns Codex 向けに射影したメッセージ列
 */
export function projectCodexMessages(messages: readonly Message[]): Message[] {
	return messages.map((message) => {
		if (String(message.role) !== "tool") {
			return message;
		}
		const current = message as Message & {
			toolCallId?: string;
			isError?: boolean;
		};
		const callId =
			current.toolCallId ??
			(current.source?.kind === "tool"
				? String(current.source.callId)
				: undefined);
		if (callId === undefined) {
			throw new LlmError("Codex tool result has no call id", "INVALID_REQUEST");
		}
		return {
			...(message.id === undefined ? {} : { id: message.id }),
			role: "user",
			source: { kind: "tool", callId: ToolCallId(callId) },
			content: [
				{
					type: "tool-result",
					toolCallId: ToolCallId(callId),
					content: [...message.content],
					...(current.isError === undefined
						? {}
						: { isError: current.isError }),
				},
			],
		};
	});
}
