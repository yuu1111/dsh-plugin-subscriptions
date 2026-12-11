/**
 * 使用量ウィンドウのトラッカーにスナップショットを渡すための共通フック
 *
 * Codex プールと共用する設定画面の取得関数テーブルをラップし、プロバイダーからの
 * 取得が完了した場合だけ観測する
 *
 * 他のプールの取得関数は個別に報告するため、
 * 既存のタイムアウトとアカウントの解決方法はそのまま使える
 */

import { errorMessage } from "../../core/http.js";
import type { ProviderId } from "../../core/provider-id.js";
import type { ProviderUsage } from "../../core/usage-types.js";

/**
 * 1 アカウントの使用量を取得する関数
 */
export type UsageFetcher = (
	account: string,
	signal: AbortSignal,
) => Promise<ProviderUsage>;

/**
 * プロバイダー別・アカウント別に使用量を取得する
 *
 * 使用量のエンドポイントがないプロバイダー（copilot）は含まれない
 */

export type UsageFetchers = Partial<Record<ProviderId, UsageFetcher>>;

/**
 * 取得成功した使用量スナップショットの観測関数
 */
export type SnapshotObserver = (
	provider: ProviderId,
	account: string,
	snapshot: ProviderUsage,
	completedAt: number,
) => void;

/**
 * `fetchers` にある取得関数をその場でラップし、成功した取得結果を
 * 処理の完了後に `observe` に渡す
 *
 * 取得に失敗した場合は報告しない
 * 観測処理の例外は `onWarn` に渡し、取得関数の呼び出し元には伝えない
 * 呼び出し元には常に取得関数自身のスナップショットを返す
 * 同じテーブルには一度だけ適用する
 *
 * 二度呼ぶとラッパーを再度ラップし、
 * 取得結果が毎回二重に観測される
 *
 * @param fetchers - ラップ対象の取得関数テーブル
 * @param observe - スナップショットの観測関数
 * @param onWarn - 観測側の例外の通知先
 * @param now - 現在時刻を返す関数
 * @returns 引数で渡された `fetchers` オブジェクトそのもの
 */
export function observeUsageFetchers(
	fetchers: UsageFetchers,
	observe: SnapshotObserver,
	onWarn: (message: string) => void = () => undefined,
	now: () => number = Date.now,
): UsageFetchers {
	for (const provider of Object.keys(fetchers) as ProviderId[]) {
		const fetcher = fetchers[provider];
		if (fetcher === undefined) {
			continue;
		}
		fetchers[provider] = async (account, signal) => {
			const snapshot = await fetcher(account, signal);
			try {
				observe(provider, account, snapshot, now());
			} catch (error) {
				onWarn(
					`usage window tracking failed for ${provider}: ${errorMessage(error)}`,
				);
			}
			return snapshot;
		};
	}
	return fetchers;
}
