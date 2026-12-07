/**
 * Only concrete, explicit effort suffixes establish an Antigravity model family.
 *
 * @param id - モデル ID
 * @returns effort 接尾辞を除いたファミリー ID
 */
export function antigravityModelId(id: string): string {
	return id.replace(
		/^((?:gemini|claude|gpt-oss)-.+)-(?:low|medium|high|xhigh)$/,
		"$1",
	);
}

/**
 * Map a retired effort selection only when its family replaces it in this account's catalog.
 *
 * @param id - 選択中のモデル ID
 * @param models - アカウントのカタログに含まれるモデル
 * @returns カタログ上で有効な選択 ID
 */
export function antigravitySelectionId(
	id: string,
	models: readonly { id: string }[],
): string {
	if (models.some((model) => model.id === id)) {
		return id;
	}
	const family = antigravityModelId(id);
	return models.some((model) => model.id === family) ? family : id;
}

/**
 * Quota scopes retain concrete upstream ids; selectors use the family id.
 *
 * @param left - 比較するモデル ID
 * @param right - もう一方のモデル ID
 * @returns 同じファミリーなら true
 */
export function sameAntigravityModel(
	left: string | undefined,
	right: string | undefined,
): boolean {
	return (
		left !== undefined &&
		right !== undefined &&
		antigravityModelId(left) === antigravityModelId(right)
	);
}

/**
 * Antigravity が公開するクォータスコープの一覧
 */
export const ANTIGRAVITY_QUOTA_SCOPES = [
	"Gemini Models",
	"Claude and GPT models",
	"Gemini 4 Argon",
] as const;

/**
 * Antigravity のクォータスコープ名
 */
export type AntigravityQuotaScope = (typeof ANTIGRAVITY_QUOTA_SCOPES)[number];

/**
 * Summary labels are account-wide quota families, not model IDs.
 *
 * @param value - サマリーのラベル
 * @returns 一致したクォータスコープ、なければ undefined
 */
export function antigravityQuotaScope(
	value: string | undefined,
): AntigravityQuotaScope | undefined {
	return ANTIGRAVITY_QUOTA_SCOPES.find(
		(scope) => scope.toLowerCase() === value?.trim().toLowerCase(),
	);
}

/**
 * クォータスコープが指定モデルに適用されるか判定する
 *
 * @param scope - クォータスコープのラベル
 * @param model - 判定対象のモデル ID
 * @returns 適用されるなら true
 */
export function antigravityQuotaApplies(
	scope: string | undefined,
	model: string | undefined,
): boolean {
	if (model === undefined) {
		return false;
	}
	switch (antigravityQuotaScope(scope)) {
		case "Gemini Models":
			return model.startsWith("gemini-");
		case "Claude and GPT models":
			return /^(?:claude-|gpt-oss-)/.test(model);
		case "Gemini 4 Argon":
			return /^gemini-4-argon(?:-|$)/.test(model);
		default:
			return sameAntigravityModel(scope, model);
	}
}
