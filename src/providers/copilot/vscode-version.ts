import type { FetchFn } from "../../core/async.js";
import { proxiedFetch } from "../../core/http.js";
import { FALLBACK_VSCODE_VERSION, VSCODE_RELEASES_URL } from "./constants.js";

const VSCODE_VERSION_TTL_MS = 24 * 3_600_000;

let vscodeVersionCache: { version: string; at: number } | undefined;
let vscodeVersionInflight: Promise<string> | undefined;

/**
 * Editor-Version として提示する VS Code のバージョンを解決する
 *
 * 更新フィードから最新の安定版を取得し、
 * 1 日間キャッシュする
 *
 * フィードから取得できなければ固定のバージョンを使う
 *
 * 並行する解決処理は 1 回の取得にまとめる
 *
 * @param fetchFn - fetch の実装（テストで差し替え可能）
 * @param forceRefresh - キャッシュを使わずに取得する（401 `IDE token expired` 後の再試行用）
 * @returns `major.minor.patch` 形式のバージョン文字列
 */
export async function latestVsCodeVersion(
	fetchFn: FetchFn = proxiedFetch,
	forceRefresh = false,
): Promise<string> {
	if (
		!forceRefresh &&
		vscodeVersionCache !== undefined &&
		Date.now() - vscodeVersionCache.at < VSCODE_VERSION_TTL_MS
	) {
		return vscodeVersionCache.version;
	}
	vscodeVersionInflight ??= (async () => {
		try {
			const response = await fetchFn(VSCODE_RELEASES_URL, {
				headers: { accept: "application/json" },
			});
			if (!response.ok) {
				throw new Error(`HTTP ${String(response.status)}`);
			}
			const releases: unknown = await response.json();
			const version = Array.isArray(releases)
				? releases.find(
						(entry) =>
							typeof entry === "string" && /^\d+\.\d+\.\d+$/.test(entry),
					)
				: undefined;
			if (version === undefined) {
				throw new Error("no version string in the feed");
			}
			vscodeVersionCache = { version: version as string, at: Date.now() };
			return version as string;
		} catch {
			// A feed failure must never break provider traffic: serve the stale
			// cache, else the pinned fallback.
			return vscodeVersionCache?.version ?? FALLBACK_VSCODE_VERSION;
		}
	})().finally(() => {
		vscodeVersionInflight = undefined;
	});
	return vscodeVersionInflight;
}
