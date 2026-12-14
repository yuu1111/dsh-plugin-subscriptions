import type { CliVersion, NpmCliVersionCache } from "./npm-cli-version.js";

/**
 * 設定画面のステータスが CLI バージョンの更新を待ち、前回の値を表示するまでの時間
 */
const STATUS_VERSION_WAIT_MS = 1000;

/**
 * 設定画面に表示するため、ルートが提示する CLI バージョンを読み取る
 *
 * @param cache - CLI バージョンのキャッシュ
 * @returns バージョンを返す関数
 */
export function presentedVersion(
	cache: Pick<NpmCliVersionCache, "resolve" | "current">,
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
				timer = setTimeout(resolve, STATUS_VERSION_WAIT_MS);
			}),
		]).finally(() => {
			clearTimeout(timer);
		});
		return cache.current();
	};
}
