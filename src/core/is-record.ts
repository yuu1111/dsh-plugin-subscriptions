/**
 * 型が不明な外部入力を読み取れるように、null でも配列でもないオブジェクトに型を絞り込む
 *
 * @param value - 検査する値
 * @returns レコードなら true
 */
export function isRecord(value: unknown): value is Record<string, unknown> {
	return typeof value === "object" && value !== null && !Array.isArray(value);
}
