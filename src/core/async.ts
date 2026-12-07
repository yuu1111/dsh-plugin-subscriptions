/**
 * Fetch signature adapters accept for discovery calls (injectable for tests).
 */
export type FetchFn = typeof fetch;

/**
 * Bound on one account catalog fetch or usage poll — a hang must not block the picker.
 */
export const DISCOVERY_TIMEOUT_MS = 10_000;

/**
 * Cancel one caller's wait without cancelling catalog work shared with other callers.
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
 * Run `work` with an aborting signal. Resolves undefined when the timeout
 * fires (the fetch is aborted); other failures propagate.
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
 * An idle watchdog: aborts its signal when no SSE activity arrives within the timeout.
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
 * Create an idle watchdog chained to the caller's signal.
 *
 * @param caller - the request's own abort signal, when present.
 * @param timeoutMs - maximum idle interval while a stream read is outstanding.
 * @returns the watchdog; always {@link IdleWatchdog.stop} it when the stream ends.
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
