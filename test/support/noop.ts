/**
 * 戻り値を使わない同期コールバックでは Promise を返さない
 */
export function noop(): void {
	return;
}

/**
 * 非同期コールバックに同期のスタブを渡すと、呼び出し元が Promise を扱えないため
 *
 * @returns 解決済みの Promise
 */
export function noopAsync(): Promise<void> {
	return Promise.resolve();
}
