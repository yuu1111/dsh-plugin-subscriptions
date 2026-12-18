import {
	type Config,
	DEFAULT_STREAM_IDLE_TIMEOUT_MS,
	name,
	resolveCatalog,
} from "../config.js";
import type { ProviderId } from "../core/provider-id.js";
import { PROVIDER_IDS } from "../core/provider-id.js";
import { resolveRateLimitWait } from "../core/rate-limit.js";
import { DEFAULT_PROMPT_CACHE_TTL } from "../translate/anthropic/cache.js";
import type { ResolvedConfig } from "./runtime.js";

/**
 * プラグイン設定を検証して既定値を解決する
 *
 * @param config - プラグイン設定
 * @returns 既定値を解決した設定
 */
export function resolveConfig(
	config: Config,
	googleUltraAvailable = false,
): ResolvedConfig {
	const providers = [...new Set(config.providers ?? [...PROVIDER_IDS])].filter(
		(provider) =>
			provider !== "antigravity" &&
			(provider !== "google-ai-ultra" ||
				(googleUltraAvailable &&
					config.providers?.includes(provider) === true)),
	);
	const streamIdleTimeoutMs =
		config.streamIdleTimeoutMs ?? DEFAULT_STREAM_IDLE_TIMEOUT_MS;
	if (!Number.isFinite(streamIdleTimeoutMs) || streamIdleTimeoutMs <= 0) {
		throw new Error(
			`${name}: streamIdleTimeoutMs must be a positive finite number`,
		);
	}
	const claudePromptCacheTtl =
		config.claudePromptCacheTtl ?? DEFAULT_PROMPT_CACHE_TTL;
	if (claudePromptCacheTtl !== "5m" && claudePromptCacheTtl !== "1h") {
		throw new Error(`${name}: claudePromptCacheTtl must be '5m' or '1h'`);
	}
	const claudeDeferTools = config.claudeDeferTools ?? [];
	if (
		!Array.isArray(claudeDeferTools) ||
		claudeDeferTools.some(
			(pattern) =>
				typeof pattern !== "string" ||
				pattern.length === 0 ||
				pattern !== pattern.trim(),
		)
	) {
		throw new Error(
			`${name}: claudeDeferTools must be an array of non-empty strings without surrounding whitespace`,
		);
	}
	const rateLimit = resolveRateLimitWait(
		config.rateLimit,
		`${name}: rateLimit`,
	);
	const catalog = resolveCatalog(config.models);
	const overridden = new Set<ProviderId>(
		PROVIDER_IDS.filter(
			(provider) => (config.models?.[provider]?.length ?? 0) > 0,
		),
	);
	return {
		providers,
		streamIdleTimeoutMs,
		claudePromptCacheTtl,
		claudeDeferTools,
		rateLimit,
		catalog,
		overridden,
	};
}
