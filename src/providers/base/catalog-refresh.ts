import { noop } from "../../core/noop.js";

/**
 * モデルカタログは起動時に更新し、以後は前回の更新が終わってから 1 時間後に更新する
 */
export const CATALOG_REFRESH_INTERVAL_MS = 60 * 60_000;

/**
 * 更新が重複せず、停止できるループを開始する
 *
 * 失敗した場合は次の実行時刻まで待つ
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
