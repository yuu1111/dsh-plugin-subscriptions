/**
 * Read plugin-owned JSON saved with or without a leading UTF-8 byte order mark.
 *
 * @param text - JSON 文字列
 * @returns パース結果
 */
export function parseJsonText(text: string): unknown {
	return JSON.parse(text.charCodeAt(0) === 0xfeff ? text.slice(1) : text);
}
