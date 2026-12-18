import z from "@deepseek-ai/schemastery";
import type { GlmStation } from "./auth/zcode.js";
import type { ProviderId } from "./core/provider-id.js";
import type { RateLimitConfig } from "./core/rate-limit.js";
import { DEFAULT_RATE_LIMIT_MAX_WAIT_MS } from "./core/rate-limit.js";
import type { AntigravityRuntimeConfig } from "./providers/antigravity/config.js";
import type { ModelEntry } from "./providers/base/models.js";
import { validateModels } from "./providers/base/models.js";
import type { GoogleAiUltraConfig } from "./providers/google-ai-ultra/config.js";
import { GOOGLE_AI_ULTRA_FALLBACK } from "./providers/google-ai-ultra/models.js";
import type { PoolMemberRef } from "./providers/pool/family.js";
import type { PromptCacheTtl } from "./translate/anthropic/cache.js";
import { DEFAULT_PROMPT_CACHE_TTL } from "./translate/anthropic/cache.js";

/**
 * プラグイン名
 */
export const name = "dsh-plugin-subscriptions";

/**
 * ストリームからの読み取りを待つ間に許容する、プロバイダーの無通信時間の既定上限
 */
export const DEFAULT_STREAM_IDLE_TIMEOUT_MS = 300_000;

/**
 * 同名の schemastery スキーマで検証するプラグイン設定
 */
export interface Config {
	codexClientVersion?: string;
	codexNativeCompaction?: boolean;
	codexWebSocketContextReuse?: boolean;
	googleAiUltra?: GoogleAiUltraConfig;
	providers?: ProviderId[];
	streamIdleTimeoutMs?: number;
	claudePromptCacheTtl?: PromptCacheTtl;
	claudeDeferTools?: string[];
	glm?: { station?: GlmStation };
	rateLimit?: RateLimitConfig;
	models?: {
		codex?: ModelEntry[];
		claude?: ModelEntry[];
		grok?: ModelEntry[];
		copilot?: ModelEntry[];
		antigravity?: ModelEntry[];
		"google-ai-ultra"?: ModelEntry[];
		kimi?: ModelEntry[];
		glm?: ModelEntry[];
		qwen?: ModelEntry[];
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
		cooldown?: boolean;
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
	"google-ai-ultra",
	"kimi",
	"glm",
	"qwen",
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
		.default(["codex", "claude", "grok", "copilot", "kimi", "glm", "qwen"]),
	codexClientVersion: z.string(),
	codexNativeCompaction: z.boolean().default(false),
	codexWebSocketContextReuse: z.boolean().default(false),
	streamIdleTimeoutMs: z
		.number()
		.min(1)
		.default(DEFAULT_STREAM_IDLE_TIMEOUT_MS),
	claudePromptCacheTtl: z.union(["5m", "1h"]).default(DEFAULT_PROMPT_CACHE_TTL),
	claudeDeferTools: z.array(z.string()).default([]),
	glm: z.object({ station: z.union(["bigmodel", "zai"]).default("bigmodel") }),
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
		"google-ai-ultra": z.array(modelEntrySchema),
		kimi: z.array(modelEntrySchema),
		glm: z.array(modelEntrySchema),
		qwen: z.array(modelEntrySchema),
	}),
	antigravity: z.object({
		clientId: z.string(),
		clientSecret: z.string().role("secret"),
		baseURL: z.string(),
		userAgent: z.string(),
		onboard: z.boolean().default(true),
	}),
	googleAiUltra: z.object({
		clientId: z.string(),
		clientSecretEnv: z.string(),
	}),
	pool: z.object({
		enabled: z.boolean().default(true),
		strategy: z
			.union(["priority", "quota_aware", "quota_normalized"])
			.default("quota_aware"),
		switchMargin: z.number().min(1).default(2),
		autoAccounts: z.boolean().default(true),
		cooldown: z.boolean().default(true),
		families: z.dict(z.array(poolMemberSchema)),
		tiers: z.dict(z.array(poolMemberSchema)),
	}),
});

/**
 * プロバイダーのモデル一覧に設定で上書きがない場合に使う組み込みカタログ
 */
const DEFAULT_MODELS: Record<ProviderId, ModelEntry[]> = {
	"google-ai-ultra": GOOGLE_AI_ULTRA_FALLBACK,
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
	kimi: [
		{
			id: "kimi-for-coding",
			name: "Kimi for Coding (K2.8)",
			contextWindow: 1_048_576,
		},
		{
			id: "kimi-for-coding-highspeed",
			name: "Kimi for Coding Highspeed",
			contextWindow: 262_144,
		},
		{ id: "k3", name: "K3", contextWindow: 1_048_576 },
		{ id: "k3-256k", name: "K3 256K", contextWindow: 262_144 },
		{ id: "k3.1-pro", name: "K3.1 Pro", contextWindow: 1_048_576 },
		{
			id: "k3.1-pro-highspeed",
			name: "K3.1 Pro Highspeed",
			contextWindow: 1_048_576,
		},
	],
	glm: [
		{
			id: "glm-5.4",
			name: "GLM-5.4",
			contextWindow: 1_000_000,
			maxTokens: 128_000,
			inputModalities: ["text", "image"],
		},
		{
			id: "glm-5.3",
			name: "GLM-5.3",
			contextWindow: 1_000_000,
			maxTokens: 128_000,
		},
		{
			id: "glm-5.3-flash",
			name: "GLM-5.3 Flash",
			contextWindow: 1_000_000,
			maxTokens: 128_000,
			inputModalities: ["text", "image"],
		},
	],
	qwen: [
		{
			id: "qwen4-max-preview",
			name: "Qwen4 Max Preview",
			contextWindow: 1_000_000,
			maxTokens: 131_072,
		},
		{
			id: "qwen4-max",
			name: "Qwen4 Max",
			contextWindow: 1_000_000,
			maxTokens: 131_072,
		},
		{
			id: "qwen3.8-max",
			name: "Qwen3.8 Max",
			contextWindow: 1_000_000,
			maxTokens: 131_072,
		},
		{
			id: "qwen3.8-flash",
			name: "Qwen3.8 Flash",
			contextWindow: 1_000_000,
			maxTokens: 131_072,
		},
		{
			id: "qwen3.7-plus",
			name: "Qwen3.7 Plus",
			contextWindow: 1_000_000,
			maxTokens: 131_072,
		},
		{
			id: "deepseek-v4-pro",
			name: "DeepSeek V4 Pro",
			contextWindow: 1_000_000,
			maxTokens: 393_216,
		},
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
 * プロバイダーごとのモデルカタログを検証し、元の配列とは別の一覧を作る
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
		"google-ai-ultra": resolve("google-ai-ultra"),
		kimi: resolve("kimi"),
		glm: resolve("glm"),
		qwen: resolve("qwen"),
	};
}
