import { startCatalogRefresh } from "../providers/base/catalog-refresh.js";
import type { Runtime } from "./runtime.js";

/**
 * Keeps every enabled provider's model catalog fresh: a startup check
 * (five-minute cache freshness), then one hour between completed runs. Picker
 * reads never schedule refreshes.
 *
 * @param runtime - 共有ランタイム
 */
export function startCatalogRefreshEffect(runtime: Runtime): void {
	runtime.ctx.effect(
		() =>
			startCatalogRefresh(
				async (signal) => {
					await Promise.all(
						[...runtime.adapters].map(async ([provider, adapter]) => {
							if (
								signal.aborted ||
								runtime.resolved.overridden.has(provider) ||
								!runtime.preferences.providerEnabled(provider)
							) {
								return;
							}
							// Account unions bound each discovery and omit logged-out accounts.
							await adapter.listOwnModels(provider, undefined, signal);
						}),
					);
				},
				() =>
					runtime.onWarn(
						"background model catalog refresh failed; next automatic attempt is in one hour",
					),
			),
		"dsh-plugin-subscriptions: hourly model catalog refresh",
	);
}

/**
 * Re-reads keychain-bound Claude accounts every five minutes, so a session left
 * idle between requests does not go stale after a rotation made outside this
 * plugin. OAuth-only accounts refresh on demand and are not touched.
 *
 * @param runtime - 共有ランタイム
 */
export function startClaudeKeychainSync(runtime: Runtime): void {
	const tokens = runtime.claudeTokens;
	if (tokens === undefined) {
		return;
	}
	const syncTimer = setInterval(() => {
		void tokens.list().then(
			(accounts) => {
				for (const { key, session } of accounts) {
					if (session.keychainBound !== true) {
						continue;
					}
					tokens.session(key).catch(() => {
						// Best-effort: TokenManager already surfaces failures via onRemoved.
					});
				}
			},
			() => undefined,
		);
	}, 5 * 60_000);
	runtime.ctx.effect(
		() => () => {
			clearInterval(syncTimer);
		},
		"dsh-plugin-subscriptions: claude background sync timer",
	);
}
