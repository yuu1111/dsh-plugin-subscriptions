/**
 * The CLI version a route presents on the Settings page.
 */

import type { CliVersion, NpmCliVersionCache } from "./npm-cli-version.js";

/** How long the Settings status waits on a CLI version refresh before showing the last one. */
const STATUS_VERSION_WAIT_MS = 1000;

/**
 * Read the CLI version a route presents for the Settings page. The first
 * lookup is awaited (bounded by its own 5s deadline) so a slow registry is
 * not misreported as a fallback; a later refresh is waited on only briefly,
 * because the whole page waits on `status`, and the last result shows.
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
