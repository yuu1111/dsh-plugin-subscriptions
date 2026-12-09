/**
 * undefined と null をどちらも「値が無い」ものとして扱う判定
 *
 * @param value - 検査する値
 * @returns undefined または null なら true
 */
export function isAbsent(value: unknown): value is null | undefined {
	return value === undefined || value === null;
}
