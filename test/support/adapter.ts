import { resolveRateLimitWait } from "../../src/core/rate-limit.js";
import { noop, noopAsync } from "./noop.js";

const emptyCatalog = {
	load: async () => undefined,
	save: noopAsync,
	clear: noopAsync,
};

/**
 * 単体テストではホストの設定や保存済みカタログを参照しない
 */
export const adapterDefaults = {
	pool: () => undefined,
	rateLimit: resolveRateLimitWait(undefined, "rateLimit"),
	onWarn: noop,
	resolveAttachments: () => undefined,
	resolveHostPathMapper: () => undefined,
	catalogStore: emptyCatalog,
	onCatalogChanged: noop,
	accountCatalogStore: () => emptyCatalog,
	defaultEffortOf: () => undefined,
	promptCacheTtl: "5m" as const,
	promptCacheTtlOverride: () => undefined,
	deferToolPatterns: () => [],
	contextWindowOf: () => undefined,
	defaultContextWindow: () => undefined,
	defaultMaxTokens: () => undefined,
	speedFor: () => false,
};
