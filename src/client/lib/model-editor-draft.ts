import type {
	ProviderPreferences,
	SubagentSpeedTier,
	SubscriptionTool,
} from "../../settings/provider-settings.js";
import type { SubscriptionsKey } from "../i18n/locales.js";
import type { SubscriptionProvider } from "../types.js";
import type { AccountCatalogRow } from "./account-preferences.js";
import { pruneDefaultContextOverrides } from "./model-filter.js";

/**
 * モデルエディターに表示するモデル一件分の情報
 */
export interface ModelRow {
	id: string;
	name: string;
	contextWindow?: number;
	defaultContextWindow?: number;
	// Selectable tiers the provider's catalog advertises (ascending), when it discloses a choice.
	contextWindowOptions?: number[];
	efforts?: { id: string; name: string }[];
	configured?: string;
	maxContextWindow?: number;
	fastTier?: boolean;
}

/**
 * モデルエディターが読み込むプロバイダー設定のカタログ
 */
export interface ModelEditorCatalog {
	provider: SubscriptionProvider;
	settings: ProviderPreferences;
	models: ModelRow[];
	// One row per connected account; `unavailable` means its discovery failed.
	accounts: AccountCatalogRow[];
	tools: SubscriptionTool[];
}

/**
 * The editor's unsaved edits, collected by the owning dialog's single Save.
 */
export interface ModelDraft {
	// Provider settings minus `accounts`; absent when the draft has no edits.
	settings?: ProviderPreferences;
	// Reasoning-effort overrides that differ from the catalog; '' clears one.
	efforts: { model: string; effort: string }[];
}

/**
 * ツールの表示名に対応する翻訳キーを返す
 *
 * @param tool - 対象のツール
 * @returns 翻訳キー
 */
export function toolLabelKey(tool: SubscriptionTool): SubscriptionsKey {
	if (tool === "image_generate") {
		return "modelsImage";
	}
	if (tool === "video_generate") {
		return "modelsVideo";
	}
	if (tool === "web_search") {
		return "modelsWebSearch";
	}
	return "modelsSearch";
}

/**
 * 文字列で入力されたコンテキストウィンドウを数値に変換する
 *
 * @param contexts - モデル ID から入力文字列への対応
 * @returns 変換結果、または最初に不正だったモデル ID
 */
export function parseContextWindows(
	contexts: Record<string, string>,
): { windows: Record<string, number> } | { invalid: string } {
	const windows: Record<string, number> = Object.create(null) as Record<
		string,
		number
	>;
	for (const [model, text] of Object.entries(contexts)) {
		if (!text.trim()) {
			continue;
		}
		const value = Number(text);
		if (
			!/^\d+$/.test(text.trim()) ||
			!Number.isSafeInteger(value) ||
			value <= 0
		) {
			return { invalid: model };
		}
		windows[model] = value;
	}
	return { windows };
}

/**
 * 保存対象の下書きを組み立てる
 *
 * @param input - カタログ、編集中の設定、変換済みのウィンドウ、推論強度、プロバイダー
 * @returns 親ダイアログが保存する下書き
 */
export function buildModelDraft(input: {
	catalog: ModelEditorCatalog;
	draft: ProviderPreferences;
	windows: Record<string, number>;
	efforts: Record<string, string>;
	provider: SubscriptionProvider;
}): ModelDraft {
	const { catalog, draft, windows, efforts, provider } = input;
	// A saved grok value equal to the advertised default is rendered as
	// "follow provider"; persist that choice by dropping the key, never by
	// pinning it. Keep Codex's explicit numeric overrides intact.
	const keptWindows =
		provider === "grok"
			? pruneDefaultContextOverrides(windows, catalog.models)
			: windows;
	const { accounts: _accounts, ...settings } = {
		...draft,
		...(provider === "codex" || provider === "grok"
			? { contextWindows: keptWindows }
			: {}),
	};
	return {
		settings,
		efforts: catalog.models.flatMap((model) => {
			const effort = efforts[model.id] ?? "";
			return effort === (model.configured ?? "") || !model.efforts?.length
				? []
				: [{ model: model.id, effort }];
		}),
	};
}

/**
 * 保存済みの grok コンテキスト上書きが、公開された既定値と異なるかを判定する
 *
 * @param model - 対象のモデル
 * @param contextWindows - 保存済みのコンテキストウィンドウ
 * @returns 既定値と異なる上書きがあれば true
 */
export function hasGrokContextOverride(
	model: ModelRow,
	contextWindows: Record<string, number> | undefined,
): boolean {
	const saved = Object.hasOwn(contextWindows ?? {}, model.id)
		? contextWindows?.[model.id]
		: undefined;
	return saved !== undefined && saved !== model.defaultContextWindow;
}

/**
 * 保存済みの subagent 速度を返す(未設定なら標準)
 *
 * @param speeds - モデルごとの速度設定
 * @param id - モデル ID
 * @returns 速度
 */
export function subagentSpeedOf(
	speeds: Record<string, SubagentSpeedTier> | undefined,
	id: string,
): SubagentSpeedTier | undefined {
	return Object.hasOwn(speeds ?? {}, id) ? speeds?.[id] : "standard";
}

/**
 * codex のコンテキスト入力欄に出すプレースホルダーを返す
 *
 * @param model - 対象のモデル
 * @param maxContextWindow - モデルの上限
 * @param globalContextWindow - 全体のコンテキストウィンドウ
 * @returns プレースホルダー
 */
export function codexContextPlaceholder(
	model: ModelRow,
	maxContextWindow: number,
	globalContextWindow: number | undefined,
): string {
	if (globalContextWindow === undefined) {
		return String(model.defaultContextWindow ?? "");
	}
	return String(Math.min(globalContextWindow, maxContextWindow));
}

/**
 * モデル行の説明要素に付ける id を、プレフィックスとモデル ID から作る
 *
 * @param prefix - コンポーネントごとの id のプレフィックス
 * @param id - モデル ID
 * @returns UTF-16 単位を十六進にしたモデル ID を含む DOM の id
 */
export function modelDescriptionId(prefix: string, id: string): string {
	return `${prefix}-model-id-${Array.from({ length: id.length }, (_, i) => id.charCodeAt(i).toString(16).padStart(4, "0")).join("")}`;
}
