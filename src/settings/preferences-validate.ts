import { isRecord } from "../core/is-record.js";
import type { ProviderId } from "../core/provider-id.js";
import {
	type AccountPreferences,
	PROMPT_CACHE_TTLS,
	PROVIDER_TOOLS,
	type PromptCacheTtlSetting,
	type ProviderPreferences,
	type SubagentSpeedTier,
	type SubscriptionTool,
} from "./preferences-types.js";

function hasControlCharacter(value: string): boolean {
	for (let i = 0; i < value.length; i++) {
		const code = value.charCodeAt(i);
		if (code <= 0x1f || code === 0x7f) {
			return true;
		}
	}
	return false;
}

/**
 * 配列・null 以外のオブジェクトかを判定する
 *
 * @param value - 判定対象
 * @returns マップとして扱えるオブジェクトなら true
 */
function isMapObject(value: unknown): value is Record<string, unknown> {
	return !!value && typeof value === "object" && !Array.isArray(value);
}

/**
 * 表示名を検証して前後の空白を除く
 *
 * @param value - 検証前の表示名
 * @returns 正規化した表示名
 */
function validateName(value: unknown): string {
	if (
		typeof value !== "string" ||
		value.trim().length > 80 ||
		hasControlCharacter(value)
	) {
		throw new Error(
			"display name must be a single line of at most 80 characters",
		);
	}
	return value.trim();
}

/**
 * モデル ID の配列を検証して重複を除く
 *
 * @param value - 検証前の値
 * @param message - 不正時のエラーメッセージ
 * @returns 重複を除いたモデル ID の配列
 */
function validateModelIds(value: unknown, message: string): string[] {
	if (
		!Array.isArray(value) ||
		value.some((id) => typeof id !== "string" || !id.trim())
	) {
		throw new Error(message);
	}
	return [...new Set(value as string[])];
}

/**
 * モデルごとの表示名を検証して結果へ書き込む
 *
 * @param raw - 検証前の入力
 * @param result - 書き込み先
 */
function applyModelDisplayNames(
	raw: Record<string, unknown>,
	result: ProviderPreferences,
): void {
	if (raw.modelDisplayNames === undefined) {
		return;
	}
	if (!isMapObject(raw.modelDisplayNames)) {
		throw new Error("modelDisplayNames must be a model-to-name map");
	}
	const names: Record<string, string> = Object.create(null) as Record<
		string,
		string
	>;
	for (const [id, value] of Object.entries(raw.modelDisplayNames)) {
		if (!id.trim()) {
			throw new Error("model display name requires a model id");
		}
		const name = validateName(value);
		if (name) {
			names[id] = name;
		}
	}
	if (Object.keys(names).length) {
		result.modelDisplayNames = names;
	}
}

/**
 * 1 アカウント分の設定を検証する
 *
 * @param value - 検証前のアカウント設定
 * @returns 検証済みのアカウント設定
 */
function validateAccount(value: Record<string, unknown>): AccountPreferences {
	const parsed: AccountPreferences = {};
	if (value.alias !== undefined) {
		if (typeof value.alias !== "string") {
			throw new Error("account alias must be a string");
		}
		parsed.alias = value.alias.trim();
	}
	for (const field of ["poolEnabled", "independentEntry"] as const) {
		if (value[field] !== undefined) {
			if (typeof value[field] !== "boolean") {
				throw new Error(`${field} must be a boolean`);
			}
			parsed[field] = value[field];
		}
	}
	if (value.poolModels !== undefined) {
		parsed.poolModels = validateModelIds(
			value.poolModels,
			"poolModels must be an array of model ids",
		);
	}
	return parsed;
}

/**
 * アカウントごとの設定を検証して結果へ書き込む
 *
 * @param raw - 検証前の入力
 * @param result - 書き込み先
 */
function applyAccounts(
	raw: Record<string, unknown>,
	result: ProviderPreferences,
): void {
	if (raw.accounts === undefined) {
		return;
	}
	if (!isMapObject(raw.accounts)) {
		throw new Error("accounts must be an account-to-preferences map");
	}
	const accounts = Object.create(null) as Record<string, AccountPreferences>;
	result.accounts = accounts;
	for (const [key, value] of Object.entries(raw.accounts)) {
		if (!key.trim() || !isRecord(value)) {
			throw new Error("invalid account preferences");
		}
		accounts[key] = validateAccount(value);
	}
}

/**
 * Codex 専用のコンテキスト幅と出力予約を検証して結果へ書き込む
 *
 * @param provider - 対象プロバイダー
 * @param raw - 検証前の入力
 * @param result - 書き込み先
 */
function applyCodexBudgets(
	provider: ProviderId,
	raw: Record<string, unknown>,
	result: ProviderPreferences,
): void {
	for (const field of ["contextWindow", "defaultMaxTokens"] as const) {
		const value = raw[field];
		if (value === undefined) {
			continue;
		}
		if (provider !== "codex") {
			throw new Error(`${field} is currently supported only for Codex`);
		}
		if (
			typeof value !== "number" ||
			!Number.isSafeInteger(value) ||
			value <= 0
		) {
			throw new Error(`${field} must be a positive safe integer`);
		}
		result[field] = value;
	}
}

/**
 * モデルごとのコンテキスト幅の上書きを検証して結果へ書き込む
 *
 * @param provider - 対象プロバイダー
 * @param raw - 検証前の入力
 * @param result - 書き込み先
 */
function applyContextWindows(
	provider: ProviderId,
	raw: Record<string, unknown>,
	result: ProviderPreferences,
): void {
	if (raw.contextWindows === undefined) {
		return;
	}
	if (provider !== "codex" && provider !== "grok") {
		throw new Error(
			"context window overrides are currently supported only for Codex and Grok",
		);
	}
	if (!isMapObject(raw.contextWindows)) {
		throw new Error("contextWindows must be a model-to-token map");
	}
	const windows = Object.create(null) as Record<string, number>;
	result.contextWindows = windows;
	for (const [model, value] of Object.entries(raw.contextWindows)) {
		if (
			!model.trim() ||
			typeof value !== "number" ||
			!Number.isSafeInteger(value) ||
			value <= 0
		) {
			throw new Error("context windows must be positive safe integers");
		}
		windows[model] = value;
	}
}

/**
 * プロンプトキャッシュ TTL と Antigravity の有効化フラグを検証して結果へ書き込む
 *
 * @param provider - 対象プロバイダー
 * @param raw - 検証前の入力
 * @param result - 書き込み先
 */
function applyProviderFlags(
	provider: ProviderId,
	raw: Record<string, unknown>,
	result: ProviderPreferences,
): void {
	if (raw.promptCacheTtl !== undefined) {
		if (provider !== "claude") {
			throw new Error("promptCacheTtl is currently supported only for Claude");
		}
		if (
			!(PROMPT_CACHE_TTLS as readonly unknown[]).includes(raw.promptCacheTtl)
		) {
			throw new Error(
				`promptCacheTtl must be one of ${PROMPT_CACHE_TTLS.join(", ")}`,
			);
		}
		result.promptCacheTtl = raw.promptCacheTtl as PromptCacheTtlSetting;
	}
	if (raw.enabled !== undefined) {
		if (provider !== "antigravity") {
			throw new Error("enabled is currently supported only for Antigravity");
		}
		if (typeof raw.enabled !== "boolean") {
			throw new Error("enabled must be a boolean");
		}
		if (raw.enabled) {
			result.enabled = true;
		}
	}
}

/**
 * サブエージェントの速度設定を検証して結果へ書き込む
 *
 * @param provider - 対象プロバイダー
 * @param raw - 検証前の入力
 * @param result - 書き込み先
 */
function applySubagentSpeeds(
	provider: ProviderId,
	raw: Record<string, unknown>,
	result: ProviderPreferences,
): void {
	if (raw.subagentSpeeds === undefined) {
		return;
	}
	if (provider !== "codex") {
		throw new Error("subagent speeds are currently supported only for Codex");
	}
	if (!isMapObject(raw.subagentSpeeds)) {
		throw new Error("subagent speeds must be a model-to-speed map");
	}
	const speeds = Object.create(null) as Record<string, SubagentSpeedTier>;
	result.subagentSpeeds = speeds;
	for (const [model, tier] of Object.entries(raw.subagentSpeeds)) {
		if (!model.trim() || (tier !== "standard" && tier !== "fast")) {
			throw new Error(
				'subagent speeds require a model id and either "standard" or "fast"',
			);
		}
		speeds[model] = tier;
	}
}

/**
 * ツールごとの有効設定を検証して結果へ書き込む
 *
 * @param provider - 対象プロバイダー
 * @param raw - 検証前の入力
 * @param result - 書き込み先
 */
function applyTools(
	provider: ProviderId,
	raw: Record<string, unknown>,
	result: ProviderPreferences,
): void {
	if (raw.tools === undefined) {
		return;
	}
	if (!isMapObject(raw.tools)) {
		throw new Error("tools must be an object");
	}
	const tools: Partial<Record<SubscriptionTool, boolean>> = {};
	result.tools = tools;
	for (const [tool, enabled] of Object.entries(raw.tools)) {
		if (
			!(PROVIDER_TOOLS[provider] as readonly string[]).includes(tool) ||
			typeof enabled !== "boolean"
		) {
			throw new Error(`unsupported tool setting: ${provider}/${tool}`);
		}
		tools[tool as SubscriptionTool] = enabled;
	}
}

/**
 * プロバイダー設定の入力を検証して正規化する
 *
 * @param provider - 対象プロバイダー
 * @param input - 検証前の入力
 * @returns 検証済みの設定
 */
export function validatePreferences(
	provider: ProviderId,
	input: unknown,
): ProviderPreferences {
	if (!isRecord(input)) {
		throw new Error("settings must be an object");
	}
	const raw = input;
	const result: ProviderPreferences = {};
	if (raw.displayName !== undefined) {
		const name = validateName(raw.displayName);
		if (name) {
			result.displayName = name;
		}
	}
	applyModelDisplayNames(raw, result);
	applyAccounts(raw, result);
	if (raw.visibleModels !== undefined) {
		result.visibleModels = validateModelIds(
			raw.visibleModels,
			"visibleModels must be an array of model ids",
		);
	}
	applyCodexBudgets(provider, raw, result);
	applyContextWindows(provider, raw, result);
	applyProviderFlags(provider, raw, result);
	applySubagentSpeeds(provider, raw, result);
	applyTools(provider, raw, result);
	return result;
}
