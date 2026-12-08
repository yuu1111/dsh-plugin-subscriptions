/**
 * プールのモデル情報を、メンバーが解決した能力の共通部分から組み立てる
 */

import type { LlmResolvedModelInfo } from "@deepseek-ai/dsh-llm";
import type { PoolDefinition } from "./family.js";

/**
 * Build the pool's model info from the intersection of its members' capabilities.
 *
 * @param provider - the pool's provider route
 * @param model - the pool model id
 * @param definition - the pool definition
 * @param resolved - the resolved info of every usable member
 * @returns the conservative pool model info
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

/** Reasoning efforts every member supports (id intersection, first member's order). */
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

/** Modalities all members accept; undefined when any member leaves it unknown. */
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
