import {
	type Config,
	DEFAULT_STREAM_IDLE_TIMEOUT_MS,
	name,
	resolveCatalog,
} from "../config.js";
import type { ProviderId } from "../core/provider-id.js";
import { PROVIDER_IDS } from "../core/provider-id.js";
import { resolveRateLimitWait } from "../core/rate-limit.js";
import { DEFAULT_PROMPT_CACHE_TTL } from "../translate/anthropic-cache.js";
import type { ResolvedConfig } from "./runtime.js";

/**
 * Validates the plugin config and resolves its defaults. `apply` is also
 * called with a plain object (tests, `--patch` overlays), so the checks the
 * settings schema already makes are repeated here.
 *
 * @param config - プラグイン設定
 * @returns 既定値を解決した設定
 */
export function resolveConfig(config: Config): ResolvedConfig {
	const providers = [...new Set(config.providers ?? [...PROVIDER_IDS])];
	const streamIdleTimeoutMs =
		config.streamIdleTimeoutMs ?? DEFAULT_STREAM_IDLE_TIMEOUT_MS;
	if (!Number.isFinite(streamIdleTimeoutMs) || streamIdleTimeoutMs <= 0) {
		throw new Error(
			`${name}: streamIdleTimeoutMs must be a positive finite number`,
		);
	}
	// The schema rejects anything else in the settings UI, but `apply` is also
	// called with a plain object (tests, `--patch` overlays), so check here too.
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
		// A pattern with surrounding whitespace would silently match nothing, so it is rejected rather than trimmed.
		throw new Error(
			`${name}: claudeDeferTools must be an array of non-empty strings without surrounding whitespace`,
		);
	}
	const rateLimit = resolveRateLimitWait(
		config.rateLimit,
		`${name}: rateLimit`,
	);
	const catalog = resolveCatalog(config.models);
	// A non-empty configured catalog is an explicit override: it wins over live
	// discovery entirely (schemastery injects [] for omitted arrays, so only a
	// non-empty list counts as configured).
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
