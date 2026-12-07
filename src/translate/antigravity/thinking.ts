/** Cloud Code Assist thinking budgets, matched to the runtime model family. */

import type { LlmResolvedModelInfo } from "@deepseek-ai/dsh-llm";
import { LlmError, ReasoningEffortId } from "@deepseek-ai/dsh-llm";

/**
 * Efforts supported by the known Antigravity runtime families. Unknown models keep upstream defaults.
 *
 * @param model - 実行時のモデル名
 * @returns 対応する推論設定(未知のモデルなら undefined)
 */
export function antigravityReasoning(
	model: string,
): LlmResolvedModelInfo["reasoning"] {
	const ids = familyEfforts(model);
	const fixedEffort = /^(?:gemini|claude|gpt-oss)-.*-(low|medium|high)$/.exec(
		model,
	)?.[1];
	const efforts = fixedEffort !== undefined ? [fixedEffort] : ids;
	return efforts.length === 0
		? undefined
		: {
				efforts: efforts.map((id) => ({
					id: ReasoningEffortId(id),
					name: id.charAt(0).toUpperCase() + id.slice(1),
				})),
			};
}

/**
 * モデル名のファミリーごとに対応する推論の努力度を返す
 *
 * @param model - 実行時のモデル名
 * @returns 対応する努力度 id の一覧(未知のモデルなら空)
 */
function familyEfforts(model: string): string[] {
	if (model.startsWith("claude-")) {
		return ["high"];
	}
	if (model.startsWith("gpt-oss-")) {
		return ["medium"];
	}
	if (model.startsWith("gemini-3.1-pro") || model === "gemini-pro-agent") {
		return ["low", "high"];
	}
	if (/^gemini-(?:2\.5|[34])/.test(model)) {
		return ["low", "medium", "high"];
	}
	return [];
}

/**
 * 努力度と高・中・低それぞれの予算から思考トークン予算を選ぶ
 *
 * @param effort - 推論の努力度
 * @param high - high のときの予算
 * @param medium - medium のときの予算
 * @param low - それ以外のときの予算
 * @returns 選ばれた予算
 */
function pickBudget(
	effort: string,
	high: number,
	medium: number,
	low: number,
): number {
	if (effort === "high") {
		return high;
	}
	return effort === "medium" ? medium : low;
}

/**
 * 実行時のモデル名と努力度から思考トークン予算を決める
 *
 * @param model - 実行時のモデル名
 * @param effort - 推論の努力度
 * @returns 思考トークン予算
 */
function thinkingBudget(model: string, effort: string): number {
	if (model.startsWith("claude-")) {
		return 1024;
	}
	if (model.startsWith("gpt-oss-")) {
		return 8192;
	}
	if (model.startsWith("gemini-3.1-pro") || model === "gemini-pro-agent") {
		return effort === "high" ? 10001 : 1001;
	}
	if (
		model.startsWith("gemini-3.5-flash") ||
		model === "gemini-3-flash-agent"
	) {
		return pickBudget(effort, 10000, 4000, 1000);
	}
	return pickBudget(effort, -1, 4000, 1000);
}

/**
 * 指定の努力度をモデルが扱えるかを検証し、扱えなければ例外を投げる
 *
 * @param model - 実行時のモデル名
 * @param effort - 推論の努力度
 */
function assertSupportedEffort(model: string, effort: string): void {
	const supported = antigravityReasoning(model);
	if (
		supported === undefined ||
		(effort !== "off" &&
			!supported.efforts.some((entry) => entry.id === effort))
	) {
		throw new LlmError(
			`Antigravity model ${model} does not support reasoning effort ${effort}`,
			"UNSUPPORTED_REASONING_EFFORT",
		);
	}
}

/**
 * Build the v1internal thinking config; do not forward arbitrary DSH effort strings.
 *
 * @param model - 実行時のモデル名
 * @param effort - 推論の努力度
 * @param maxTokens - 出力トークンの上限
 * @returns thinking 設定
 */
export function antigravityThinking(
	model: string,
	effort: string | undefined,
	maxTokens?: number,
): Record<string, unknown> | undefined {
	if (effort === undefined) {
		return undefined;
	}
	assertSupportedEffort(model, effort);
	if (effort === "off") {
		return { includeThoughts: false, thinkingBudget: 0 };
	}
	// Reference: pi-antigravity src/models/models.ts at 697858c (v1internal wire).
	const budget = thinkingBudget(model, effort);
	if (maxTokens !== undefined && budget > 0 && maxTokens <= budget) {
		throw new LlmError(
			`Antigravity maxTokens must exceed the thinking budget (${budget}) for ${model}/${effort}`,
			"INVALID_REQUEST",
		);
	}
	return { includeThoughts: true, thinkingBudget: budget };
}
