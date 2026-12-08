import type {
	CopilotSession,
	StoredSession,
} from "../../auth/session-types.js";
import { AccountTokenManager } from "../../providers/base/accounts.js";
import {
	accountCatalogStore,
	catalogStore,
} from "../../providers/base/catalog-store.js";
import { CopilotAdapter } from "../../providers/copilot/adapter.js";
import { COPILOT_PREEMPT_MS } from "../../providers/copilot/constants.js";
import {
	isCopilotPermanentRefreshError,
	refreshCopilot,
} from "../../providers/copilot/oauth.js";
import { defaultEffortOf } from "../../settings/model-defaults.js";
import type { Runtime } from "../runtime.js";

/**
 * Builds the Copilot token manager and adapter, then registers the route.
 *
 * @param runtime - プラグインのランタイム
 */
export function createCopilotProvider(runtime: Runtime): void {
	const {
		resolved,
		onWarn,
		resolveAttachments,
		handles,
		adapters,
		accountTokens,
		catalogChanged,
		authChanged,
		register,
	} = runtime;
	const tokens = new AccountTokenManager<CopilotSession>({
		provider: "copilot",
		displayName: "GitHub Copilot",
		makeOptions: () => ({
			preemptMs: COPILOT_PREEMPT_MS,
			refresh: refreshCopilot,
			isPermanent: isCopilotPermanentRefreshError,
		}),
		onAccountRemoved: (account) => {
			authChanged("copilot", account);
		},
	});
	accountTokens.set("copilot", tokens as AccountTokenManager<StoredSession>);
	runtime.copilotAdapter = new CopilotAdapter({
		models: resolved.catalog.copilot,
		streamIdleTimeoutMs: resolved.streamIdleTimeoutMs,
		rateLimit: resolved.rateLimit,
		tokens,
		discovery: !resolved.overridden.has("copilot"),
		onWarn,
		resolveAttachments,
		// Durable catalog: capability metadata (per-model vision support,
		// context windows) survives restarts and network failures.
		catalogStore: catalogStore("copilot"),
		onCatalogChanged: catalogChanged,
		accountCatalogStore: (account) => accountCatalogStore("copilot", account),
		defaultEffortOf: (model: string) => defaultEffortOf("copilot", model),
		pool: () => runtime.poolAdapter,
	});
	adapters.set("copilot", runtime.copilotAdapter);
	handles.set("copilot", register("copilot", runtime.copilotAdapter));
}
