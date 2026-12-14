import type { GenerateOptions } from "@deepseek-ai/dsh-llm";
import type { DiscoveredModel } from "../base/models.js";

/**
 * Copilot モデルが対応する上流プロトコル
 */
export type CopilotWire = "chat-completions" | "responses";

/**
 * モデルが使う通信プロトコル
 *
 * @param entry - 検出済みカタログエントリー（取得済みの場合）
 * @returns このモデルへのリクエストで使うプロトコル
 */
function copilotWireFor(entry: DiscoveredModel | undefined): CopilotWire {
	return entry?.copilotWire === "responses" ? "responses" : "chat-completions";
}

/**
 * 各リクエストで使う上流プロトコル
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
