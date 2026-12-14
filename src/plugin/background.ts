import { startCatalogRefresh } from "../providers/base/catalog-refresh.js";
import type { Runtime } from "./runtime.js";

/**
 * 有効な全プロバイダーのモデルカタログを最新に保つ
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
							await adapter.listOwnModels(provider, undefined, signal, false);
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
 * キーチェーンに紐づく Claude アカウントを 5 分ごとに読み直す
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
					tokens.session(key).catch(() => undefined);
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
