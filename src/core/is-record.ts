/**
 * A non-null, non-array object, narrowed for reading unknown external input.
 */
export function isRecord(value: unknown): value is Record<string, unknown> {
	return typeof value === "object" && value !== null && !Array.isArray(value);
}
