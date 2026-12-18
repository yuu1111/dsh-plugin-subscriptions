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
	kimi: [],
	glm: [],
	qwen: [],
	"google-ai-ultra": [],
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
 * クライアントのバンドルで translate からのインポートが不要になるよう、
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
	poolEnabled?: boolean;
	independentEntry?: boolean;
	poolModels?: string[];
}

/**
 * プロバイダーごとの設定
 */
export interface ProviderPreferences {
	displayName?: string;
	modelDisplayNames?: Record<string, string>;
	accounts?: Record<string, AccountPreferences>;
	visibleModels?: string[];
	contextWindows?: Record<string, number>;
	contextWindow?: number;
	defaultMaxTokens?: number;
	subagentSpeeds?: Record<string, SubagentSpeedTier>;
	tools?: Partial<Record<SubscriptionTool, boolean>>;
	promptCacheTtl?: PromptCacheTtlSetting;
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
	codexNativeCompaction?: boolean;
	providers: Partial<Record<ProviderId, ProviderPreferences>>;
	toolHistory: ToolRevision[];
}
