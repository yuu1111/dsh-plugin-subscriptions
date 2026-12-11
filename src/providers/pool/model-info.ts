/**
 * プールのモデル情報を、メンバーが解決した能力の共通部分から組み立てる
 */

import type { LlmResolvedModelInfo } from "@deepseek-ai/dsh-llm";
import type { PoolDefinition } from "./family.js";

/**
 * 各メンバーが共通して対応する機能から、プールのモデル情報を組み立てる
 *
 * @param provider - プールのプロバイダールート
 * @param model - プールのモデル ID
 * @param definition - プール定義
 * @param resolved - 利用可能な全メンバーについて解決したモデル情報
 * @returns 全メンバーで使える範囲に絞ったプールのモデル情報
 */
export function poolModelInfo(
	provider: string,
	model: string,
	definition: PoolDefinition,
	resolved: readonly LlmResolvedModelInfo[],
): LlmResolvedModelInfo {
	const contextWindows = resolved
		.map((info) => info.context?.contextWindow)
		.filter(isNumber);
	const maxTokens = resolved
		.map((info) => info.defaultMaxTokens)
		.filter(isNumber);
	const reasoning = intersectReasoning(resolved);
	const modalities = intersectModalities(resolved);
	return {
		provider,
		id: model,
		name: definition.name ?? model,
		...(definition.description === undefined
			? {}
			: { description: definition.description }),
		...(contextWindows.length > 0
			? { context: { contextWindow: Math.min(...contextWindows) } }
			: {}),
		...(maxTokens.length > 0
			? { defaultMaxTokens: Math.min(...maxTokens) }
			: {}),
		...(reasoning === undefined ? {} : { reasoning }),
		...(modalities === undefined ? {} : { inputModalities: modalities }),
	};
}

function isNumber(value: number | undefined): value is number {
	return value !== undefined;
}

/**
 * 全メンバーに共通の推論の努力度
 *
 * 共通する ID だけを、先頭メンバーと同じ順に並べる
 */
function intersectReasoning(
	resolved: readonly LlmResolvedModelInfo[],
): LlmResolvedModelInfo["reasoning"] | undefined {
	const [first, ...rest] = resolved;
	if (first?.reasoning === undefined) {
		return undefined;
	}
	const efforts = first.reasoning.efforts.filter((effort) =>
		rest.every(
			(info) =>
				info.reasoning?.efforts.some((other) => other.id === effort.id) ===
				true,
		),
	);
	if (efforts.length === 0) {
		return undefined;
	}
	const defaultEffort =
		first.reasoning.defaultEffort !== undefined &&
		efforts.some((effort) => effort.id === first.reasoning?.defaultEffort)
			? first.reasoning.defaultEffort
			: undefined;
	return { efforts, ...(defaultEffort === undefined ? {} : { defaultEffort }) };
}

/**
 * 全メンバーが受け付けるモダリティ
 *
 * モダリティが不明なメンバーが 1 件でもあれば `undefined`
 */
function intersectModalities(
	resolved: readonly LlmResolvedModelInfo[],
): LlmResolvedModelInfo["inputModalities"] | undefined {
	const [first, ...rest] = resolved;
	if (first?.inputModalities === undefined) {
		return undefined;
	}
	const modalities = first.inputModalities.filter((modality) =>
		rest.every((info) => info.inputModalities?.includes(modality) === true),
	);
	// An empty intersection would declare negative capability ("accepts
	// nothing"); report unknown instead — the serving member enforces its own
	// limits at request time.
	return modalities.length === 0 ? undefined : modalities;
}
