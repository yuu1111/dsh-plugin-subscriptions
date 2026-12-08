import { readFileSync } from "node:fs";
import { mkdir, rename, rm, writeFile } from "node:fs/promises";
import { dirname } from "node:path";
import { dshHomePath } from "@deepseek-ai/dsh-home-paths";
import { antigravityModelId } from "../core/antigravity-model-id.js";
import { isRecord } from "../core/is-record.js";
import { parseJsonText } from "../core/json-text.js";
import { PROVIDER_IDS, type ProviderId } from "../core/provider-id.js";

/**
 * プロバイダーごとに設定できるツール一覧
 */
export const PROVIDER_TOOLS = {
	codex: ["image_generate", "web_search"],
	claude: [],
	grok: ["image_generate", "video_generate", "x_search"],
	copilot: [],
	antigravity: [],
} as const;

/**
 * サブスクリプション経由で提供するツール名
 */
export type SubscriptionTool =
	| "image_generate"
	| "video_generate"
	| "x_search"
	| "web_search";

/**
 * Mirrors `PromptCacheTtl` in translate/anthropic-cache.ts; kept here so the client bundle needs no translate import.
 */

export const PROMPT_CACHE_TTLS = ["5m", "1h"] as const;

/**
 * プロンプトキャッシュ TTL の設定値
 */
export type PromptCacheTtlSetting = (typeof PROMPT_CACHE_TTLS)[number];

/**
 * サブエージェントの速度ティア
 */
export type SubagentSpeedTier = "standard" | "fast";

/**
 * アカウントごとの設定
 */
export interface AccountPreferences {
	alias?: string;
	// Absent means included.
	poolEnabled?: boolean;
	// Absent means no separate picker entries.
	independentEntry?: boolean;
	// Absent allows every model; [] allows none.
	poolModels?: string[];
}

/**
 * プロバイダーごとの設定
 */
export interface ProviderPreferences {
	// Presentation only; never used as a provider or model routing key.
	displayName?: string;
	modelDisplayNames?: Record<string, string>;
	accounts?: Record<string, AccountPreferences>;
	// Absent follows discovery; an explicit selection hides newly discovered models.
	visibleModels?: string[];
	contextWindows?: Record<string, number>;
	// Codex-only provider-wide local context budget and output reservation.
	contextWindow?: number;
	defaultMaxTokens?: number;
	// Codex only: per-model defaults for subagents, independent of main-session speed.
	subagentSpeeds?: Record<string, SubagentSpeedTier>;
	tools?: Partial<Record<SubscriptionTool, boolean>>;
	// Claude only: overrides the plugin config's `claudePromptCacheTtl`; absent follows config.
	promptCacheTtl?: PromptCacheTtlSetting;
	// Antigravity only: opt-in toggle; absent or false keeps the provider disabled by default.
	enabled?: boolean;
}

interface ToolRevision {
	at: number;
	provider: ProviderId;
	tools: Partial<Record<SubscriptionTool, boolean>>;
}

interface Document {
	providers: Partial<Record<ProviderId, ProviderPreferences>>;
	toolHistory: ToolRevision[];
}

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

/**
 * Durable user preferences, independent of expiring discovery caches.
 */
export class ProviderSettingsStore {
	private current: Document = { providers: {}, toolHistory: [] };
	private writes: Promise<void> = Promise.resolve();
	readonly path: string;

	constructor(
		path = dshHomePath("plugins", "subscriptions", "provider-settings.json"),
	) {
		this.path = path;
		try {
			const raw = parseJsonText(readFileSync(path, "utf8")) as Document;
			if (!raw.providers || !Array.isArray(raw.toolHistory)) {
				throw new Error("invalid settings document");
			}
			for (const provider of PROVIDER_IDS) {
				if (Object.hasOwn(raw.providers, provider)) {
					this.current.providers[provider] = validatePreferences(
						provider,
						raw.providers[provider],
					);
				}
			}
			this.current.toolHistory = raw.toolHistory
				.map((revision) => {
					if (
						!PROVIDER_IDS.includes(revision.provider) ||
						!Number.isSafeInteger(revision.at) ||
						revision.at < 0
					) {
						throw new Error("invalid tool history");
					}
					const tools =
						validatePreferences(revision.provider, { tools: revision.tools })
							.tools ?? {};
					return { at: revision.at, provider: revision.provider, tools };
				})
				.sort((a, b) => a.at - b.at);
		} catch (error) {
			if (
				!(error instanceof Error && "code" in error && error.code === "ENOENT")
			) {
				throw new Error(`Cannot read provider settings at ${path}`, {
					cause: error,
				});
			}
		}
	}

	get(provider: ProviderId): ProviderPreferences {
		return structuredClone(this.current.providers[provider] ?? {});
	}

	visible(provider: ProviderId, model: string): boolean {
		const selected = this.current.providers[provider]?.visibleModels;
		if (selected === undefined) {
			return true;
		}
		if (selected.includes(model)) {
			return true;
		}
		// Old selections name concrete variants; the picker now enumerates families.
		return (
			provider === "antigravity" &&
			antigravityModelId(model) === model &&
			selected.some((id) => antigravityModelId(id) === model)
		);
	}

	modelName(provider: ProviderId, model: string, fallback: string): string {
		const names = this.current.providers[provider]?.modelDisplayNames;
		return names && Object.hasOwn(names, model)
			? (names[model] ?? fallback)
			: fallback;
	}

	contextWindow(provider: ProviderId, model: string): number | undefined {
		const windows = this.current.providers[provider]?.contextWindows;
		return windows && Object.hasOwn(windows, model)
			? windows[model]
			: undefined;
	}

	// Read on every request so saved changes apply to the next subagent request.
	subagentSpeed(model: string): SubagentSpeedTier {
		const speeds = this.current.providers.codex?.subagentSpeeds;
		return speeds && Object.hasOwn(speeds, model)
			? (speeds[model] ?? "standard")
			: "standard";
	}

	// The Settings-page Claude cache TTL; undefined follows the plugin config. Read per request, so no clone.
	promptCacheTtl(): PromptCacheTtlSetting | undefined {
		return this.current.providers.claude?.promptCacheTtl;
	}

	// Antigravity is opt-in (disabled by default); every other provider stays enabled.
	providerEnabled(provider: ProviderId): boolean {
		return (
			provider !== "antigravity" ||
			this.current.providers.antigravity?.enabled === true
		);
	}

	// Creation-time policy survives restarts and never changes an existing session.
	toolEnabled(
		provider: ProviderId,
		tool: SubscriptionTool,
		createdAt = Date.now(),
	): boolean {
		let enabled = true;
		for (const revision of this.current.toolHistory) {
			if (revision.at > createdAt) {
				break;
			}
			if (revision.provider === provider) {
				enabled = revision.tools[tool] !== false;
			}
		}
		return enabled;
	}

	private async persist(next: Document): Promise<void> {
		await mkdir(dirname(this.path), { recursive: true });
		const temporary = `${this.path}.${process.pid}.${Math.random().toString(36).slice(2)}.tmp`;
		try {
			await writeFile(temporary, JSON.stringify(next, null, 2), {
				mode: 0o600,
			});
			await rename(temporary, this.path);
		} finally {
			await rm(temporary, { force: true });
		}
		this.current = next;
	}

	setProviderEnabled(provider: ProviderId, enabled: boolean): Promise<void> {
		if (provider !== "antigravity") {
			throw new Error("enabled is currently supported only for Antigravity");
		}
		if (typeof enabled !== "boolean") {
			throw new Error("enabled must be a boolean");
		}
		const run = this.writes.then(async () => {
			const next = structuredClone(this.current);
			const current = { ...next.providers[provider] };
			if (enabled) {
				current.enabled = true;
			} else {
				delete current.enabled;
			}
			next.providers[provider] = current;
			await this.persist(next);
		});
		this.writes = run.catch(() => undefined);
		return run;
	}

	set(provider: ProviderId, input: unknown): Promise<void> {
		const preferences = validatePreferences(provider, input);
		const run = this.writes.then(async () => {
			const next = structuredClone(this.current);
			const before = next.providers[provider]?.tools ?? {};
			next.providers[provider] = preferences;
			if (
				PROVIDER_TOOLS[provider].some(
					(tool) =>
						(before[tool] !== false) !== (preferences.tools?.[tool] !== false),
				)
			) {
				next.toolHistory.push({
					at: Date.now(),
					provider,
					tools: preferences.tools ?? {},
				});
			}
			await this.persist(next);
		});
		this.writes = run.catch(() => undefined);
		return run;
	}
}
