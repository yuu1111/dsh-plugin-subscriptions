import { refreshClaudeSynced } from "../../auth/claude-code-creds.js";
import type { ClaudeSession, StoredSession } from "../../auth/session-types.js";
import { proxiedFetch } from "../../core/http.js";
import { AccountTokenManager } from "../../providers/base/accounts.js";
import {
	accountCatalogStore,
	catalogStore,
} from "../../providers/base/catalog-store.js";
import { ClaudeAdapter } from "../../providers/claude/adapter.js";
import { CLAUDE_PREEMPT_MS } from "../../providers/claude/constants.js";
import {
	isClaudePermanentRefreshError,
	refreshClaude,
} from "../../providers/claude/oauth.js";
import { fetchClaudeUsage } from "../../providers/claude/usage.js";
import { defaultEffortOf } from "../../settings/model-defaults.js";
import type { Runtime } from "../runtime.js";

/**
 * Builds the Claude token manager and adapter, then registers the route.
 *
 * @param runtime - プラグインの実行時状態
 */
export function createClaudeProvider(runtime: Runtime): void {
	const {
		resolved,
		preferences,
		claudeVersion,
		onWarn,
		resolveAttachments,
		resolveHostPathMapper,
		handles,
		adapters,
		accountTokens,
		usageFetchers,
		catalogChanged,
		authChanged,
		register,
	} = runtime;
	const tokens = new AccountTokenManager<ClaudeSession>({
		provider: "claude",
		displayName: "Claude (Subscription)",
		makeOptions: () => ({
			preemptMs: CLAUDE_PREEMPT_MS,
			refresh: (session) =>
				session.keychainBound === true
					? refreshClaudeSynced(session, refreshClaude)
					: refreshClaude(session),
			isPermanent: isClaudePermanentRefreshError,
		}),
		onAccountRemoved: (account) => {
			authChanged("claude", account);
		},
	});
	runtime.claudeTokens = tokens;
	accountTokens.set("claude", tokens as AccountTokenManager<StoredSession>);
	usageFetchers.claude = async (account, signal) =>
		fetchClaudeUsage(await tokens.session(account), proxiedFetch, signal, () =>
			claudeVersion.resolve(),
		);
	const adapter = new ClaudeAdapter({
		models: resolved.catalog.claude,
		streamIdleTimeoutMs: resolved.streamIdleTimeoutMs,
		rateLimit: resolved.rateLimit,
		tokens,
		discovery: !resolved.overridden.has("claude"),
		onWarn,
		resolveAttachments,
		resolveHostPathMapper,
		catalogStore: catalogStore("claude"),
		onCatalogChanged: catalogChanged,
		accountCatalogStore: (account) => accountCatalogStore("claude", account),
		defaultEffortOf: (model: string) => defaultEffortOf("claude", model),
		resolveCliVersion: () => claudeVersion.resolve(),
		promptCacheTtl: resolved.claudePromptCacheTtl,
		promptCacheTtlOverride: () => preferences.promptCacheTtl(),
		deferToolPatterns: () => resolved.claudeDeferTools,
		pool: () => runtime.poolAdapter,
	});
	adapters.set("claude", adapter);
	handles.set("claude", register("claude", adapter));
}
