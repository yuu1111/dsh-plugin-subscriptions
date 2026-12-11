import { startCatalogRefresh } from "../providers/base/catalog-refresh.js";
import type { Runtime } from "./runtime.js";

/**
 * 有効な全プロバイダーのモデルカタログを最新に保つ
 *
 * 起動時にキャッシュが 5 分以内のものかを確認し、
 * 以降は各更新処理の完了から 1 時間後に次の処理を実行する
 * モデル選択画面で読み取るだけでは更新を予約しない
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
 * キーチェーンに紐づく Claude アカウントを 5 分ごとに読み直す
 *
 * セッションがリクエストの間に
 * アイドル状態でも、このプラグインの外で更新された認証情報を取り込めるようにするため
 * OAuth 専用アカウントは必要に応じて更新するため、ここでは対象にしない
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
