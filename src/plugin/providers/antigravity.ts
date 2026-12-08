import type {
	AntigravitySession,
	StoredSession,
} from "../../auth/session-types.js";
import { proxiedFetch } from "../../core/http.js";
import { AntigravityAdapter } from "../../providers/antigravity/adapter.js";
import {
	ANTIGRAVITY_PREEMPT_MS,
	resolveAntigravityOAuthConfig,
} from "../../providers/antigravity/config.js";
import {
	isAntigravityPermanentRefreshError,
	refreshAntigravity,
} from "../../providers/antigravity/oauth.js";
import { fetchAntigravityUsage } from "../../providers/antigravity/usage.js";
import { AccountTokenManager } from "../../providers/base/accounts.js";
import {
	accountCatalogStore,
	catalogStore,
} from "../../providers/base/catalog-store.js";
import { defaultEffortOf } from "../../settings/model-defaults.js";
import type { Runtime } from "../runtime.js";

/**
 * Builds the Antigravity token manager and adapter, then registers the route.
 *
 * @param runtime - プラグインの実行時状態
 */
export function createAntigravityProvider(runtime: Runtime): void {
	const {
		config,
		resolved,
		onWarn,
		resolveAttachments,
		handles,
		adapters,
		accountTokens,
		usageFetchers,
		catalogChanged,
		authChanged,
		register,
	} = runtime;
	const tokens = new AccountTokenManager<AntigravitySession>({
		provider: "antigravity",
		displayName: "Google Antigravity",
		makeOptions: () => ({
			preemptMs: ANTIGRAVITY_PREEMPT_MS,
			refresh: (session) =>
				refreshAntigravity(
					session,
					resolveAntigravityOAuthConfig(config.antigravity),
				),
			isPermanent: isAntigravityPermanentRefreshError,
		}),
		onAccountRemoved: (account) => {
			authChanged("antigravity", account);
		},
	});
	accountTokens.set(
		"antigravity",
		tokens as AccountTokenManager<StoredSession>,
	);
	usageFetchers.antigravity = async (account, signal) =>
		fetchAntigravityUsage(
			await tokens.session(account),
			config.antigravity,
			proxiedFetch,
			signal,
		);
	const adapter = new AntigravityAdapter({
		models: resolved.catalog.antigravity,
		streamIdleTimeoutMs: resolved.streamIdleTimeoutMs,
		rateLimit: resolved.rateLimit,
		tokens,
		discovery: !resolved.overridden.has("antigravity"),
		...(config.antigravity === undefined
			? {}
			: { runtime: config.antigravity }),
		onWarn,
		resolveAttachments,
		catalogStore: catalogStore("antigravity"),
		onCatalogChanged: catalogChanged,
		accountCatalogStore: (account) =>
			accountCatalogStore("antigravity", account),
		defaultEffortOf: (model) => defaultEffortOf("antigravity", model),
		pool: () => runtime.poolAdapter,
	});
	adapters.set("antigravity", adapter);
	handles.set("antigravity", register("antigravity", adapter));
}
