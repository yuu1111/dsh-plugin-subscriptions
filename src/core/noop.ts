/**
 * 何もしない関数. コールバックの既定値やスタブに使う.
 */
export function noop(): void {
	// 戻り値を持たせない: void の関数が値を返すと lint が違反とみなす
}

/**
 * 何もせず解決する Promise を返す関数.
 *
 * @returns 解決済みの Promise.
 */
export function noopAsync(): Promise<void> {
	return Promise.resolve();
}
