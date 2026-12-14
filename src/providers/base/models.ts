import { ReasoningEffortId } from "@deepseek-ai/dsh-llm";

/**
 * 設定によるモデルカタログの項目 1 件
 */
export interface ModelEntry {
	id: string;
	name?: string;
	contextWindow?: number;
	maxTokens?: number;
	inputModalities?: ("text" | "image")[];

	wire?: "chat-completions" | "responses";
}

/**
 * 設定されたモデルカタログを検証する（llm-deepseek の `resolveModels` と同じ方式）
 *
 * @param models - 検証前の設定項目
 * @param label - プロバイダー名を示す診断用の接頭辞
 * @returns 検証済みの項目
 */
export function validateModels(
	models: readonly ModelEntry[],
	label: string,
): ModelEntry[] {
	const seen = new Set<string>();
	return models.map((model) => {
		assertModelFields(model, label);
		if (seen.has(model.id)) {
			throw new Error(`${label}: duplicate catalog model "${model.id}"`);
		}
		seen.add(model.id);
		return copyModelEntry(model);
	});
}

/**
 * 値が正の整数であるかを判定する
 *
 * @param value - 判定する値
 * @returns 正の整数なら true
 */
function isPositiveInteger(value: number): boolean {
	return Number.isInteger(value) && value > 0;
}

/**
 * 入力モダリティの設定が不正かを判定する
 *
 * @param modalities - 設定されたモダリティ
 * @returns 空、または未知の値を含むなら true
 */
function invalidModalities(modalities: readonly string[]): boolean {
	return (
		modalities.length === 0 ||
		modalities.some((modality) => modality !== "text" && modality !== "image")
	);
}

/**
 * カタログのモデル 1 件について、ID 以外の各項目を検証する
 *
 * @param model - 検証するモデル
 * @param label - プロバイダー名を示す診断用の接頭辞
 */
function assertModelFields(model: ModelEntry, label: string): void {
	if (model.id.length === 0) {
		throw new Error(`${label}: catalog model ids must be non-empty`);
	}
	if (model.name !== undefined && model.name.length === 0) {
		throw new Error(`${label}: catalog model "${model.id}" has an empty name`);
	}
	if (
		model.contextWindow !== undefined &&
		!isPositiveInteger(model.contextWindow)
	) {
		throw new Error(
			`${label}: catalog model "${model.id}" contextWindow must be a positive integer`,
		);
	}
	if (model.maxTokens !== undefined && !isPositiveInteger(model.maxTokens)) {
		throw new Error(
			`${label}: catalog model "${model.id}" maxTokens must be a positive integer`,
		);
	}
	if (
		model.inputModalities !== undefined &&
		invalidModalities(model.inputModalities)
	) {
		throw new Error(
			`${label}: catalog model "${model.id}" inputModalities must be a non-empty list of "text"/"image"`,
		);
	}
	if (
		model.wire !== undefined &&
		model.wire !== "chat-completions" &&
		model.wire !== "responses"
	) {
		throw new Error(
			`${label}: catalog model "${model.id}" wire must be "chat-completions" or "responses"`,
		);
	}
}

/**
 * 設定済みの項目だけを持つモデルのコピーを作る
 *
 * @param model - コピー元のモデル
 * @returns 未設定の項目を含まない新しいモデル
 */
function copyModelEntry(model: ModelEntry): ModelEntry {
	return {
		id: model.id,
		...(model.name === undefined ? {} : { name: model.name }),
		...(model.contextWindow === undefined
			? {}
			: { contextWindow: model.contextWindow }),
		...(model.maxTokens === undefined ? {} : { maxTokens: model.maxTokens }),
		...(model.inputModalities === undefined
			? {}
			: { inputModalities: [...model.inputModalities] }),
		...(model.wire === undefined ? {} : { wire: model.wire }),
	};
}

/**
 * プロバイダーのモデル一覧エンドポイントから検出したモデル 1 件
 */
export interface DiscoveredModel {
	maxContextWindow?: number;
	id: string;
	name: string;
	description?: string;
	contextWindow?: number;

	contextWindowOptions?: number[];
	maxOutputTokens?: number;
	priority?: number;
	reasoning?: {
		efforts: { id: ReasoningEffortId; name: string; description?: string }[];
		defaultEffort?: ReasoningEffortId;
	};
	inputModalities?: ("text" | "image")[];
	thinkingType?: "enabled" | "adaptive";
	antigravity?: {
		visible: boolean;
		thinkingLevel?: "LOW" | "MEDIUM" | "HIGH";
		thinkingBudget?: number;
	};
	fastTier?: boolean;
	copilotWire?: "chat-completions" | "responses";

	copilotResponses?: boolean;
}

/**
 * プロトコル上の推論強度識別子に対応する表示名
 *
 * @param effort - 推論強度の識別子
 * @returns 表示名
 */
export function effortDisplayName(effort: string): string {
	return effort === "xhigh"
		? "Extra High"
		: effort.charAt(0).toUpperCase() + effort.slice(1);
}

/**
 * 各呼び出し元が {@link mergeReasoning} に渡す推論設定の構造
 */
export interface ReasoningBlock {
	efforts: readonly {
		id: ReasoningEffortId;
		name: string;
		description?: string;
	}[];
	defaultEffort?: ReasoningEffortId;
}

/**
 * モデルごとに設定された既定の努力度を推論設定に取り込み、DSH ランタイムの不変条件 `defaultEffort ∈ efforts` を保つ
 *
 * @param configuredDefault - ユーザーが既定に指定した努力度の ID
 *   指定がなければ `undefined`
 * @param base - 検出した、または組み込みの推論設定
 *   なければ `undefined`
 * @param options - 基準が拡張可能な代替値である場合は `extendable` を指定する
 * @returns 統合した推論設定
 *   どちらにも設定がなければ `undefined`
 */
export function mergeReasoning(
	configuredDefault: string | undefined,
	base: ReasoningBlock | undefined,
	options?: { extendable?: boolean },
): DiscoveredModel["reasoning"] | undefined {
	const detached =
		base === undefined
			? undefined
			: {
					efforts: [...base.efforts],
					...(base.defaultEffort === undefined
						? {}
						: { defaultEffort: base.defaultEffort }),
				};
	if (configuredDefault === undefined) {
		return detached;
	}
	const effort = ReasoningEffortId(configuredDefault);
	if (base === undefined) {
		return options?.extendable === true
			? {
					efforts: [{ id: effort, name: effortDisplayName(effort) }],
					defaultEffort: effort,
				}
			: undefined;
	}
	if (base.efforts.some((entry) => entry.id === effort)) {
		return { efforts: [...base.efforts], defaultEffort: effort };
	}
	if (options?.extendable !== true) {
		return detached;
	}
	return {
		efforts: [...base.efforts, { id: effort, name: effortDisplayName(effort) }],
		defaultEffort: effort,
	};
}

/**
 * `model` を扱う最初のアカウントのカタログを参照する（呼び出し元は既定アカウントを先頭に渡す）
 *
 * @param accounts - アカウントキー(既定が先頭)
 * @param lookup - アカウントごとのモデル検索
 * @returns 最初に見つかったモデル(無ければ `undefined`)
 */
export async function discoverAcrossAccounts(
	accounts: readonly string[],
	lookup: (account: string) => Promise<DiscoveredModel | undefined>,
): Promise<DiscoveredModel | undefined> {
	for (const account of accounts) {
		try {
			const found = await lookup(account);
			if (found !== undefined) {
				return found;
			}
		} catch {
			/* 一つの候補の失敗だけでは、ほかの候補の探索を打ち切らない */
		}
	}
	return undefined;
}
