/**
 * 非同期コールバックに同期のスタブを渡すと、呼び出し元が Promise を扱えないため
 *
 * @returns 解決済みの Promise
 */
export function noopAsync(): Promise<void> {
	return Promise.resolve();
}
