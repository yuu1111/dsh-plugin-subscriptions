/**
 * 全プロバイダーで共通のモデルカタログ項目の型と、推論の努力度を統合する処理
 */

import { ReasoningEffortId } from "@deepseek-ai/dsh-llm";

/**
 * 設定によるモデルカタログの項目 1 件
 */
export interface ModelEntry {
	// Wire model id; must be non-empty.
	id: string;
	// Selector label; defaults to the id.
	name?: string;
	// Known combined request/response context capacity.
	contextWindow?: number;
	// Per-request output cap for this model.
	maxTokens?: number;
	// Accepted request modalities; when set, wins over the provider default.
	inputModalities?: ("text" | "image")[];

	// Force this model's upstream protocol. Only the copilot adapter consumes
	// the semantics; the union is inlined here to avoid a circular import of
	// the copilot module's `CopilotWire`.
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
	// Account-specific server-advertised ceiling for local context overrides.
	maxContextWindow?: number;
	// Wire model id.
	id: string;
	// Human-readable display name.
	name: string;
	description?: string;
	// Advertised combined context capacity in tokens.
	contextWindow?: number;

	// Selectable context-window tiers the provider advertises, ascending and
	// deduplicated. Present only when the catalog offers more than one tier, so
	// an absent list means the advertised `contextWindow` is the only choice.
	contextWindowOptions?: number[];
	// Server-advertised per-request output token ceiling, when disclosed.
	maxOutputTokens?: number;
	// Provider sort hint; lower sorts earlier.
	priority?: number;
	// Advertised reasoning efforts, when the provider discloses them.
	reasoning?: {
		efforts: { id: ReasoningEffortId; name: string; description?: string }[];
		defaultEffort?: ReasoningEffortId;
	};
	// Accepted request modalities the endpoint advertised (e.g. Copilot's vision support flag).
	inputModalities?: ("text" | "image")[];
	// Claude-specific: which extended-thinking wire shape this model accepts.
	thinkingType?: "enabled" | "adaptive";
	// Antigravity's selectable roster and fixed SKU thinking settings.
	antigravity?: {
		visible: boolean;
		thinkingLevel?: "LOW" | "MEDIUM" | "HIGH";
		thinkingBudget?: number;
	};
	// Codex-specific: the catalog advertises a fast (priority) service tier.
	fastTier?: boolean;
	// Copilot-specific: which upstream protocol the model's endpoints speak.
	copilotWire?: "chat-completions" | "responses";

	// Copilot-specific: the catalog also lists `/responses` for this model
	// (dual-protocol entries, e.g. gpt-5.4), so a chat-wire request may reroute
	// there when it combines function tools with a reasoning effort.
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
 * モデルごとに設定された既定の努力度を推論設定に取り込み、
 * DSH ランタイムの不変条件 `defaultEffort ∈ efforts` を保つ
 * ランタイムは未知の既定値を `INVALID_MODEL_REASONING` で拒否する
 *
 * 基準の一覧にない設定値は、追加せずに*除外*する
 *
 * claude/grok/copilot では、
 * プロバイダーの最新のカタログが、モデルが受け付ける値を示す
 *
 * 古くなった上書き設定を採用すると、
 * ハーネス側で通信前に拒否できず、未対応の努力度を毎回プロバイダーへ送ることになる
 * ユーザーがカタログに残っているレベルを選び直すまでは、プロバイダー自身の既定値を使う
 *
 * `extendable` を指定すると逆の規則を適用する
 *
 * 基準が検出結果ではなく*組み込みの代替値*である場合に使う
 * たとえば codex では静的な努力度一覧がバックエンドより遅れて更新されることが分かっているため、
 * 設定値を追加して初めて、新たに提供されたレベルを選べる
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
		// No capability information at all (catalog unavailable, or a model the
		// catalog does not cover). Inventing a reasoning block here would claim a
		// capability nobody advertised; only a fallback-based provider may.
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
 * 検索に失敗したアカウントだけを除外し、他のアカウントのメタデータは引き続き解決できる
 * モデル選択欄でカタログを統合する処理と同じように、失敗の影響を分離する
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
			// sit out
		}
	}
	return undefined;
}
