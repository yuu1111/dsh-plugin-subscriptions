import type { GenerateOptions } from "@deepseek-ai/dsh-llm";
import type { DiscoveredModel } from "../base/models.js";

/**
 * Copilot モデルが対応する上流プロトコル
 */
export type CopilotWire = "chat-completions" | "responses";

/**
 * モデルが使う通信プロトコル
 *
 * 検出済みカタログエントリーに記録された選択を使う
 * モデルの情報がない場合（静的カタログやモデル検出なしの設定）、および両エンドポイントを掲載するモデルでは、
 * Chat Completions を既定とする
 *
 * @param entry - 検出済みカタログエントリー（取得済みの場合）
 * @returns このモデルへのリクエストで使うプロトコル
 */
export function copilotWireFor(
	entry: DiscoveredModel | undefined,
): CopilotWire {
	return entry?.copilotWire === "responses" ? "responses" : "chat-completions";
}

/**
 * 各リクエストで使う上流プロトコル
 *
 * 通常はモデルの既定に従う
 *
 * ただし、両プロトコルに対応し、
 * 既定が Chat Completions のモデルに、関数ツールと推論強度を併用するリクエストを送る場合は Responses に切り替える
 * Copilot は /chat/completions でこの組み合わせを HTTP 400 invalid_request_body として拒否するが、
 * /responses では受け付ける（gpt-5.4 で "Function tools with reasoning_effort are
 * not supported … use /v1/responses or set reasoning_effort to 'none'" を確認）
 * 推論強度が 'none' なら Chat Completions でも併用できるため切り替えない
 * /responses を掲載しないモデルでも切り替えは行わない
 *
 * @param entry - 検出済みカタログエントリー（取得済みの場合）
 * @param options - ハーネスの生成オプション（ツールと推論強度のみ）
 * @returns このモデルへのリクエストで使うプロトコル
 */
export function copilotRequestWire(
	entry: DiscoveredModel | undefined,
	options: Pick<GenerateOptions, "tools" | "reasoningEffort">,
): CopilotWire {
	const wire = copilotWireFor(entry);
	if (wire !== "chat-completions") {
		return wire;
	}
	if (entry?.copilotResponses !== true) {
		return wire;
	}
	if (options.tools === undefined || options.tools.length === 0) {
		return wire;
	}
	if (
		options.reasoningEffort === undefined ||
		options.reasoningEffort === "none"
	) {
		return wire;
	}
	return "responses";
}
