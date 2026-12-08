import type { ProviderId } from "../core/provider-id.js";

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

/**
 * 永続化するプロバイダー設定の文書
 */
export interface Document {
	providers: Partial<Record<ProviderId, ProviderPreferences>>;
	toolHistory: ToolRevision[];
}
