/**
 * 未検証の値を扱う連想配列の型
 */
export type Json = Record<string, unknown>;

/**
 * 値が配列でないオブジェクトかを判定する
 *
 * @param value - 判定する値
 * @returns 配列でないオブジェクトなら true
 */
export function isObject(value: unknown): value is Json {
	return value !== null && typeof value === "object" && !Array.isArray(value);
}

/**
 * 値が有限の数値かを判定する
 *
 * @param value - 判定する値
 * @returns 有限の数値なら true
 */
export function isInstant(value: unknown): value is number {
	return typeof value === "number" && Number.isFinite(value);
}

/**
 * 値が 0 以上の安全な整数かを判定する
 *
 * @param value - 判定する値
 * @returns 0 以上の安全な整数なら true
 */
export function isCount(value: unknown): value is number {
	return typeof value === "number" && Number.isSafeInteger(value) && value >= 0;
}

/**
 * 値が文字列かを判定する
 *
 * @param value - 判定する値
 * @returns 文字列なら true
 */
export function isString(value: unknown): value is string {
	return typeof value === "string";
}

/**
 * 値が true かを判定する
 *
 * @param value - 判定する値
 * @returns true なら true
 */
export function isTrue(value: unknown): value is true {
	return value === true;
}

/**
 * 値が 0 より大きい有限の数値かを判定する
 *
 * @param value - 判定する値
 * @returns 0 より大きい有限の数値なら true
 */
export function isPositiveInstant(value: unknown): value is number {
	return isInstant(value) && value > 0;
}

/**
 * 値が 0 以上 100 以下の有限の数値かを判定する
 *
 * @param value - 判定する値
 * @returns 0 以上 100 以下の有限の数値なら true
 */
export function isPercent(value: unknown): value is number {
	return (
		typeof value === "number" &&
		Number.isFinite(value) &&
		value >= 0 &&
		value <= 100
	);
}

/**
 * 値が許可された文字列のいずれかかを判定する
 *
 * @typeParam T - 許可する文字列の型
 * @param value - 判定する値
 * @param allowed - 許可する文字列の一覧
 * @returns 一覧に含まれるなら true
 */
export function oneOf<T extends string>(
	value: unknown,
	allowed: readonly T[],
): value is T {
	return allowed.some((item) => item === value);
}

/**
 * 検証を通ったキーだけをコピーする
 *
 * @typeParam T - コピー先の型
 * @typeParam K - コピーするキー
 * @param to - コピー先
 * @param from - コピー元
 * @param key - コピーするキー
 * @param valid - 値の検証関数
 * @returns キーが無いか有効なら true、あって不正なら false
 */
export function copyOptional<T extends object, K extends keyof T & string>(
	to: T,
	from: Json,
	key: K,
	valid: (value: unknown) => value is NonNullable<T[K]>,
): boolean {
	const field = from[key];
	if (field === undefined) {
		return true;
	}
	if (!valid(field)) {
		return false;
	}
	to[key] = field;
	return true;
}

/**
 * 値が有限の数値 2 つからなるリセット範囲かを判定する
 *
 * @param value - 判定する値
 * @returns リセット範囲なら true
 */
export function isResetRange(value: unknown): value is [number, number] {
	return (
		Array.isArray(value) &&
		value.length === 2 &&
		isInstant(value[0]) &&
		isInstant(value[1])
	);
}
