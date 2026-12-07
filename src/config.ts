import z from "@deepseek-ai/schemastery";
import type { ProviderId } from "./core/provider-id.js";
import type { RateLimitConfig } from "./core/rate-limit.js";
import { DEFAULT_RATE_LIMIT_MAX_WAIT_MS } from "./core/rate-limit.js";
import type { AntigravityRuntimeConfig } from "./providers/antigravity/adapter.js";
import type { ModelEntry } from "./providers/base/models.js";
import { validateModels } from "./providers/base/models.js";
import type { PoolMemberRef } from "./providers/pool/family.js";
import type { PromptCacheTtl } from "./translate/anthropic.js";
import { DEFAULT_PROMPT_CACHE_TTL } from "./translate/anthropic.js";

export const name = "dsh-plugin-subscriptions";

/** Default maximum provider idle time while one stream read is outstanding. */
export const DEFAULT_STREAM_IDLE_TIMEOUT_MS = 300_000;

/** Plugin config, validated by the same-named schemastery schema. */
export interface Config {
	codexClientVersion?: string;
	providers?: ProviderId[];
	/** Maximum provider idle time while one stream read is outstanding (default five minutes). */
	streamIdleTimeoutMs?: number;
	/**
	 * How long Anthropic keeps the Claude conversation cache after its last use:
	 * `'5m'` (default, the API's own default) or `'1h'`. One hour writes cache
	 * entries at 2× the input price instead of 1.25×, and pays off when you
	 * regularly pause longer than five minutes between messages. Claude only;
	 * compaction and session-title requests always stay on five minutes.
	 */
	claudePromptCacheTtl?: PromptCacheTtl;
	/**
	 * Claude only: tool-name patterns sent with `defer_loading: true`, with the
	 * server-side tool search tool added, so the model loads those definitions
	 * on demand instead of carrying them in every request. A pattern is a
	 * literal name or a prefix ending in `*` (`mcp__*`). Default empty: the
	 * request body is unchanged.
	 */
	claudeDeferTools?: string[];
	/** Whether and how long a route waits out a closed rate-limit window. */
	rateLimit?: RateLimitConfig;
	/** Advisory model catalogs overriding the built-in defaults, per provider. */
	models?: {
		codex?: ModelEntry[];
		claude?: ModelEntry[];
		grok?: ModelEntry[];
		copilot?: ModelEntry[];
		antigravity?: ModelEntry[];
	};
	/** Antigravity-specific OAuth and endpoint configuration. */
	antigravity?: AntigravityRuntimeConfig & {
		/** Google OAuth client id. May instead be supplied as ANTIGRAVITY_CLIENT_ID. */
		clientId?: string;
		/** Google OAuth client secret, when required by the client registration. */
		clientSecret?: string;
	};
	/** Same-subscription account pools (and optional extra tier models). */
	pool?: {
		/** Enable account pooling (default true; needs ≥2 accounts of one provider). */
		enabled?: boolean;
		/** Member selection: plain priority failover, or quota-aware urgency scheduling. */
		strategy?: "priority" | "quota_aware" | "quota_normalized";
		/** A challenger must out-score the sticky member by this factor to take over (default 2). */
		switchMargin?: number;
		/** Auto-pool every catalog model across a provider's logged-in accounts (default true). */
		autoAccounts?: boolean;
		/** @deprecated Use {@link autoAccounts}. */
		autoFamilies?: boolean;
		/** Explicit account lists for one catalog model (same provider); replaces the auto pool. */
		families?: Record<string, PoolMemberRef[]>;
		/** Extra picker entries with heterogeneous fallbacks, listed under the first member's provider. */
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
		autoFamilies: z.boolean(),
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
	// Static fallback only: the live /models catalog (with per-model vision
	// flags and context windows) wins whenever discovery succeeds.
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

/** Validate and detach the model catalog for every provider. */
export function resolveCatalog(
	models: Config["models"],
): Record<ProviderId, ModelEntry[]> {
	const resolve = (provider: ProviderId): ModelEntry[] => {
		// Schemastery injects `[]` for omitted array fields, so an empty list
		// cannot be told apart from an absent one: both mean the built-ins.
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
