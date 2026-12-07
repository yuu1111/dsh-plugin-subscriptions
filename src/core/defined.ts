/**
 * 値が undefined / null でないことを確認して、その値を返す.
 *
 * @typeParam T - 値の型.
 * @param value - 確認する値.
 * @param message - 値が無いときのエラーメッセージ.
 * @returns undefined / null を除いた値.
 * @throws 値が undefined または null のとき.
 */
export function defined<T>(value: T | null | undefined, message: string): T {
	if (value === undefined || value === null) {
		throw new Error(message);
	}
	return value;
}
