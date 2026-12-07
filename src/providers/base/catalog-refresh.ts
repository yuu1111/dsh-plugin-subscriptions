import { noop } from "../../core/noop.js";

/**
 * Model catalogs refresh at startup, then one hour after each run completes.
 */
export const CATALOG_REFRESH_INTERVAL_MS = 60 * 60_000;

/**
 * Start a non-overlapping, disposable loop; failures wait for the next interval.
 *
 * @param refresh - カタログを更新する処理
 * @param onError - 更新失敗の通知先
 * @returns ループを止める破棄用オブジェクト
 */
export function startCatalogRefresh(
	refresh: (signal: AbortSignal) => Promise<unknown>,
	onError: (error: unknown) => void = noop,
): () => void {
	const controller = new AbortController();
	let timer: ReturnType<typeof setTimeout> | undefined;
	const run = async (): Promise<void> => {
		if (controller.signal.aborted) {
			return;
		}
		try {
			await refresh(controller.signal);
		} catch (error) {
			if (!controller.signal.aborted) {
				onError(error);
			}
		} finally {
			if (!controller.signal.aborted) {
				timer = setTimeout(() => {
					void run();
				}, CATALOG_REFRESH_INTERVAL_MS);
				timer.unref();
			}
		}
	};
	void run();
	return () => {
		controller.abort();
		if (timer !== undefined) {
			clearTimeout(timer);
		}
	};
}
