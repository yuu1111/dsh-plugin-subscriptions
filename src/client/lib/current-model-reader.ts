import type { ModelDirectoriesLike } from "../components/badge/SpeedSelect.js";
import type { SubscriptionUsageBadgeInjected } from "./usage-badge-types.js";

/**
 * The `currentModel` half of the inject face: the session's effective
 * model selection through ui-model-selection's `modelDirectories` service,
 * resolved lazily per call (the service may register after this plugin, and
 * a shell without it reports "unknown"; an unknown model keeps whatever
 * subscription this view already showed, while a model that is known and is
 * not a subscription hides the badge).
 *
 * @param models - モデルディレクトリを遅延解決する関数
 * @param sessionId - 対象セッションの ID
 * @returns 現在のモデル選択を読む関数
 */
export function createCurrentModelReader(
	models: () => ModelDirectoriesLike | undefined,
	sessionId: string,
): SubscriptionUsageBadgeInjected["currentModel"] {
	return async () => {
		const directories = models();
		if (directories === undefined) {
			return undefined;
		}
		const { current } = await directories.directoryFor(sessionId).load();
		return current ?? undefined;
	};
}
