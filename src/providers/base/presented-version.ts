/**
 * ルートが設定画面に表示する CLI バージョン
 */

import type { CliVersion, NpmCliVersionCache } from "./npm-cli-version.js";

/**
 * 設定画面のステータスが CLI バージョンの更新を待ち、前回の値を表示するまでの時間
 */
const STATUS_VERSION_WAIT_MS = 1000;

/**
 * 設定画面に表示するため、ルートが提示する CLI バージョンを読み取る
 * レジストリの応答が遅いだけで代替値と誤表示しないよう、初回は取得処理に固有の 5 秒の上限まで待つ
 * 2 回目以降はページ全体が `status` を待つため、更新を短時間だけ待ち、間に合わなければ前回の値を表示する
 *
 * @param cache - CLI バージョンのキャッシュ
 * @param waitMs - 再取得を待つ上限のミリ秒
 * @returns バージョンを返す関数
 */
export function presentedVersion(
	cache: Pick<NpmCliVersionCache, "resolve" | "current">,
	waitMs = STATUS_VERSION_WAIT_MS,
): () => Promise<CliVersion | undefined> {
	return async () => {
		if (cache.current() === undefined) {
			await cache.resolve();
			return cache.current();
		}
		let timer: ReturnType<typeof setTimeout> | undefined;
		await Promise.race([
			cache.resolve(),
			new Promise<void>((resolve) => {
				timer = setTimeout(resolve, waitMs);
			}),
		]).finally(() => {
			clearTimeout(timer);
		});
		return cache.current();
	};
}
