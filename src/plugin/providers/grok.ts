import type { GrokSession, StoredSession } from "../../auth/session-types.js";
import { proxiedFetch } from "../../core/http.js";
import { AccountTokenManager } from "../../providers/base/accounts.js";
import {
	accountCatalogStore,
	catalogStore,
} from "../../providers/base/catalog-store.js";
import { GrokAdapter } from "../../providers/grok/adapter.js";
import { GROK_PREEMPT_MS } from "../../providers/grok/constants.js";
import {
	isGrokPermanentRefreshError,
	refreshGrok,
} from "../../providers/grok/oauth.js";
import { fetchGrokUsage } from "../../providers/grok/usage.js";
import { defaultEffortOf } from "../../settings/model-defaults.js";
import type { Runtime } from "../runtime.js";

/**
 * Builds the Grok token manager and adapter, then registers the route.
 *
 * @param runtime - 共有ランタイム
 */
export function createGrokProvider(runtime: Runtime): void {
	const {
		resolved,
		preferences,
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
	const tokens = new AccountTokenManager<GrokSession>({
		provider: "grok",
		displayName: "Grok (Subscription)",
		makeOptions: () => ({
			preemptMs: GROK_PREEMPT_MS,
			refresh: refreshGrok,
			isPermanent: isGrokPermanentRefreshError,
		}),
		onAccountRemoved: (account) => {
			authChanged("grok", account);
		},
	});
	runtime.grokTokens = tokens;
	accountTokens.set("grok", tokens as AccountTokenManager<StoredSession>);
	usageFetchers.grok = async (account, signal) =>
		fetchGrokUsage(await tokens.session(account), proxiedFetch, signal);
	const adapter = new GrokAdapter({
		models: resolved.catalog.grok,
		streamIdleTimeoutMs: resolved.streamIdleTimeoutMs,
		rateLimit: resolved.rateLimit,
		tokens,
		discovery: !resolved.overridden.has("grok"),
		onWarn,
		resolveAttachments,
		// Durable catalog: capability metadata (reasoning efforts) survives
		// restarts, so a resumed session's selected effort keeps resolving.
		catalogStore: catalogStore("grok"),
		onCatalogChanged: catalogChanged,
		accountCatalogStore: (account) => accountCatalogStore("grok", account),
		defaultEffortOf: (model: string) => defaultEffortOf("grok", model),
		// Catalog-driven context tiers (issue #149): the Settings page
		// offers the window list and the adapter caps the request here.
		contextWindowOf: (model) => preferences.contextWindow("grok", model),
		pool: () => runtime.poolAdapter,
	});
	runtime.grokAdapter = adapter;
	adapters.set("grok", adapter);
	handles.set("grok", register("grok", adapter));
}
