import z from "@deepseek-ai/schemastery";
import type { ProviderId } from "./core/provider-id.js";
import type { RateLimitConfig } from "./core/rate-limit.js";
import { DEFAULT_RATE_LIMIT_MAX_WAIT_MS } from "./core/rate-limit.js";
import type { AntigravityRuntimeConfig } from "./providers/antigravity/adapter.js";
import type { ModelEntry } from "./providers/base/models.js";
import { validateModels } from "./providers/base/models.js";
import type { PoolMemberRef } from "./providers/pool/family.js";
import type { PromptCacheTtl } from "./translate/anthropic-cache.js";
import { DEFAULT_PROMPT_CACHE_TTL } from "./translate/anthropic-cache.js";

/**
 * プラグイン名
 */
export const name = "dsh-plugin-subscriptions";

/**
 * Default maximum provider idle time while one stream read is outstanding.
 */
export const DEFAULT_STREAM_IDLE_TIMEOUT_MS = 300_000;

/**
 * Plugin config, validated by the same-named schemastery schema.
 */
export interface Config {
	codexClientVersion?: string;
	providers?: ProviderId[];
	streamIdleTimeoutMs?: number;
	claudePromptCacheTtl?: PromptCacheTtl;
	claudeDeferTools?: string[];
	rateLimit?: RateLimitConfig;
	models?: {
		codex?: ModelEntry[];
		claude?: ModelEntry[];
		grok?: ModelEntry[];
		copilot?: ModelEntry[];
		antigravity?: ModelEntry[];
	};
	antigravity?: AntigravityRuntimeConfig & {
		clientId?: string;
		clientSecret?: string;
	};
	pool?: {
		enabled?: boolean;
		strategy?: "priority" | "quota_aware" | "quota_normalized";
		switchMargin?: number;
		autoAccounts?: boolean;
		families?: Record<string, PoolMemberRef[]>;
		tiers?: Record<string, PoolMemberRef[]>;
	};
}

const providerIdSchema = z.union([
	"codex",
	"claude",
	"grok",
	"copilot",
	"antigravity",
]);
const modelEntrySchema: z<ModelEntry> = z.object({
	id: z.string().required(),
	name: z.string(),
	contextWindow: z.number().step(1).min(1),
	maxTokens: z.number().step(1).min(1),
	inputModalities: z.array(z.union(["text", "image"])),
	wire: z.union(["chat-completions", "responses"]),
});

const poolMemberSchema: z<PoolMemberRef> = z.object({
	provider: providerIdSchema.required(),
	account: z.string(),
	model: z.string().required(),
});

/**
 * プラグイン設定のスキーマ
 */
export const Config: z<Config> = z.object({
	providers: z
		.array(providerIdSchema)
		.default(["codex", "claude", "grok", "copilot", "antigravity"]),
	codexClientVersion: z.string(),
	streamIdleTimeoutMs: z
		.number()
		.min(1)
		.default(DEFAULT_STREAM_IDLE_TIMEOUT_MS),
	claudePromptCacheTtl: z.union(["5m", "1h"]).default(DEFAULT_PROMPT_CACHE_TTL),
	claudeDeferTools: z.array(z.string()).default([]),
	rateLimit: z.object({
		wait: z.boolean().default(true),
		maxWaitMs: z.number().min(1).default(DEFAULT_RATE_LIMIT_MAX_WAIT_MS),
	}),
	models: z.object({
		codex: z.array(modelEntrySchema),
		claude: z.array(modelEntrySchema),
		grok: z.array(modelEntrySchema),
		copilot: z.array(modelEntrySchema),
		antigravity: z.array(modelEntrySchema),
	}),
	antigravity: z.object({
		clientId: z.string(),
		clientSecret: z.string().role("secret"),
		baseURL: z.string(),
		userAgent: z.string(),
		onboard: z.boolean().default(true),
	}),
	pool: z.object({
		enabled: z.boolean().default(true),
		strategy: z
			.union(["priority", "quota_aware", "quota_normalized"])
			.default("quota_aware"),
		switchMargin: z.number().min(1).default(2),
		autoAccounts: z.boolean().default(true),
		families: z.dict(z.array(poolMemberSchema)),
		tiers: z.dict(z.array(poolMemberSchema)),
	}),
});

/** Built-in catalogs used when the config does not override a provider's models. */
const DEFAULT_MODELS: Record<ProviderId, ModelEntry[]> = {
	codex: [
		{ id: "gpt-5.1-codex", name: "GPT-5.1 Codex" },
		{ id: "gpt-5.1-codex-mini", name: "GPT-5.1 Codex Mini" },
		{ id: "gpt-5.1", name: "GPT-5.1" },
	],
	claude: [
		{
			id: "claude-opus-5-5",
			name: "Claude Opus 5.5",
			maxTokens: 128_000,
			contextWindow: 1_000_000,
		},
		{
			id: "claude-opus-5",
			name: "Claude Opus 5",
			maxTokens: 128_000,
			contextWindow: 1_000_000,
		},
		{
			id: "claude-sonnet-5",
			name: "Claude Sonnet 5",
			maxTokens: 128_000,
			contextWindow: 1_000_000,
		},
		{
			id: "claude-fable-5",
			name: "Claude Fable 5",
			maxTokens: 128_000,
			contextWindow: 1_000_000,
		},
		{
			id: "claude-haiku-4-5-20251001",
			name: "Claude Haiku 4.5",
			maxTokens: 64_000,
		},
	],
	grok: [
		{ id: "grok-4", name: "Grok 4" },
		{ id: "grok-4-fast-reasoning", name: "Grok 4 Fast Reasoning" },
		{ id: "grok-code-fast-1", name: "Grok Code Fast 1" },
	],
	copilot: [
		{ id: "gpt-4.1", name: "GPT-4.1", inputModalities: ["text", "image"] },
		{ id: "gpt-4o", name: "GPT-4o", inputModalities: ["text", "image"] },
		{
			id: "claude-sonnet-4.5",
			name: "Claude Sonnet 4.5",
			inputModalities: ["text", "image"],
		},
		{
			id: "gemini-2.5-pro",
			name: "Gemini 2.5 Pro",
			inputModalities: ["text", "image"],
		},
	],
	// Static fallback only; the authenticated fetchAvailableModels response wins.
	antigravity: [
		{
			id: "gemini-3-flash",
			name: "Gemini 3 Flash",
			inputModalities: ["text", "image"],
		},
		{
			id: "gemini-3.1-pro-high",
			name: "Gemini 3.1 Pro High",
			inputModalities: ["text", "image"],
		},
		{
			id: "claude-sonnet-4-6",
			name: "Claude Sonnet 4.6",
			inputModalities: ["text", "image"],
		},
		{
			id: "claude-opus-4-6-thinking",
			name: "Claude Opus 4.6 Thinking",
			inputModalities: ["text", "image"],
		},
	],
};

/**
 * Validate and detach the model catalog for every provider.
 *
 * @param models - 設定されたモデルカタログ
 * @returns プロバイダーごとのモデル一覧
 */
export function resolveCatalog(
	models: Config["models"],
): Record<ProviderId, ModelEntry[]> {
	const resolve = (provider: ProviderId): ModelEntry[] => {
		const configured = models?.[provider];
		const entries =
			configured !== undefined && configured.length > 0
				? configured
				: DEFAULT_MODELS[provider];
		return validateModels(entries, `${name}: models.${provider}`);
	};
	return {
		codex: resolve("codex"),
		claude: resolve("claude"),
		grok: resolve("grok"),
		copilot: resolve("copilot"),
		antigravity: resolve("antigravity"),
	};
}
