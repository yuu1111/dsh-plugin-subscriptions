import type { ModelDirectoriesLike } from "../components/badge/SpeedSelect.js";
import type { SubscriptionUsageBadgeInjected } from "./usage-badge-types.js";

/**
 * 注入する依存関係のうち `currentModel` を組み立てる
 *
 * ui-model-selection の
 * `modelDirectories` サービスから、セッションで実際に選ばれているモデルを取得する
 * このプラグインの後にサービスが登録される場合があるため、呼び出すたびにサービスを取得する
 * サービスがないシェルではモデルを不明として扱う
 *
 * モデルが不明ならビューに出ていた
 * サブスクリプション表示を維持し、既知のモデルがサブスクリプションに属さなければ
 * バッジを非表示にする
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
