/**
 * アダプターが情報の取得に使う fetch のシグネチャー
 *
 * テストから差し替えられる
 */
export type FetchFn = typeof fetch;

/**
 * アカウントのカタログ取得または使用量ポーリング 1 回の時間上限
 *
 * 応答がなくても選択欄を操作不能にしない
 */
export const DISCOVERY_TIMEOUT_MS = 10_000;

/**
 * ほかの呼び出し元と共有するカタログ処理は中止せず、1 つの呼び出し元の待機だけを中止する
 *
 * @typeParam T - 処理の結果の型
 * @param work - 共有される非同期処理
 * @param signal - この呼び出し側の待機を中断するシグナル
 * @returns 処理の結果
 */
export async function withAbortSignal<T>(
	work: () => Promise<T>,
	signal?: AbortSignal,
): Promise<T> {
	signal?.throwIfAborted();
	if (signal === undefined) {
		return work();
	}
	return new Promise<T>((resolve, reject) => {
		const cleanup = () => signal.removeEventListener("abort", abort);
		const abort = () => {
			cleanup();
			reject(signal.reason);
		};
		signal.addEventListener("abort", abort, { once: true });
		Promise.resolve()
			.then(() => {
				signal.throwIfAborted();
				return work();
			})
			.then(
				(value) => {
					cleanup();
					resolve(value);
				},
				(error) => {
					cleanup();
					reject(error);
				},
			);
	});
}

/**
 * 中止シグナル付きで `work` を実行する
 *
 * タイムアウト時は fetch を中止して undefined で解決し、ほかの失敗は呼び出し元に伝える
 *
 * @typeParam T - 処理の結果の型
 * @param work - 中断シグナルを受け取る非同期処理
 * @param timeoutMs - タイムアウトまでのミリ秒
 * @returns 処理の結果、タイムアウト時は undefined
 */
export function withTimeout<T>(
	work: (signal: AbortSignal) => Promise<T>,
	timeoutMs: number,
): Promise<T | undefined> {
	const signal = AbortSignal.timeout(timeoutMs);
	const aborted = new Promise<undefined>((resolve) => {
		if (signal.aborted) {
			resolve(undefined);
		} else {
			signal.addEventListener("abort", () => resolve(undefined), {
				once: true,
			});
		}
	});
	return Promise.race([
		work(signal).then(
			(value) => (signal.aborted ? undefined : value),
			(error: unknown) => {
				if (signal.aborted) {
					return undefined;
				}
				throw error;
			},
		),
		aborted,
	]);
}

/**
 * SSE の無通信を監視し、制限時間内に通信がなければ自身のシグナルを中止する
 */
export interface IdleWatchdog {
	// Signal to pass to fetch and body reads; aborts on caller cancel or idle expiry.
	readonly signal: AbortSignal;
	// Reset the idle timer (call on every received SSE event).
	pulse(): void;
	// Stop the timer and detach from the caller signal.
	stop(): void;
	// Whether the last abort came from idle expiry rather than caller cancellation.
	timedOut(): boolean;
}

/**
 * 呼び出し元のシグナルに連動する無通信監視を作成する
 *
 * @param caller - リクエスト自身の中止シグナル（指定された場合）
 * @param timeoutMs - ストリームの読み取りを待っている間に許容する無通信時間の上限
 * @returns 無通信監視
 *   ストリームが終了したら必ず {@link IdleWatchdog.stop} で停止する
 */
export function idleWatchdog(
	caller: AbortSignal | undefined,
	timeoutMs: number,
): IdleWatchdog {
	const controller = new AbortController();
	let expired = false;
	let timer: ReturnType<typeof setTimeout> | undefined;
	const arm = (): void => {
		if (timer !== undefined) {
			clearTimeout(timer);
		}
		timer = setTimeout(() => {
			expired = true;
			controller.abort(
				new Error(`stream idle timeout after ${String(timeoutMs)}ms`),
			);
		}, timeoutMs);
		timer.unref();
	};
	const onCallerAbort = (): void => controller.abort(caller?.reason);
	if (caller?.aborted === true) {
		controller.abort(caller.reason);
	} else {
		caller?.addEventListener("abort", onCallerAbort, { once: true });
	}
	arm();
	return {
		signal: controller.signal,
		pulse: arm,
		stop() {
			if (timer !== undefined) {
				clearTimeout(timer);
			}
			caller?.removeEventListener("abort", onCallerAbort);
		},
		timedOut: () => expired,
	};
}
