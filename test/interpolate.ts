/**
 * 辞書の文言に含まれる `{name}` を params の値で置き換える.
 */
export function interpolate(
	template: string,
	params: Record<string, unknown> | undefined,
): string {
	return template.replace(/\{(\w+)\}/g, (_, name: string) => {
		const value = params?.[name];
		return typeof value === "string" ||
			typeof value === "number" ||
			typeof value === "boolean"
			? String(value)
			: "";
	});
}
