import type { FetchFn } from "../../core/async.js";
import { proxiedFetch } from "../../core/http.js";
import { FALLBACK_VSCODE_VERSION, VSCODE_RELEASES_URL } from "./constants.js";

const VSCODE_VERSION_TTL_MS = 24 * 3_600_000;

let vscodeVersionCache: { version: string; at: number } | undefined;
let vscodeVersionInflight: Promise<string> | undefined;

/**
 * Resolve the VS Code version presented as Editor-Version: the latest stable
 * from the update feed, cached for a day, falling back to a pinned version
 * when the feed fails. Concurrent resolves coalesce behind one fetch.
 *
 * @param fetchFn - fetch implementation (injectable for tests).
 * @param forceRefresh - bypass the cache (a 401 `IDE token expired` retry).
 * @returns a `major.minor.patch` version string.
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
