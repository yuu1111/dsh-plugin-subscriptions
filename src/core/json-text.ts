/**
 * プラグインが保存した JSON を、先頭の UTF-8 バイトオーダーマークの有無にかかわらず読み取る
 *
 * @param text - JSON 文字列
 * @returns パース結果
 */
export function parseJsonText(text: string): unknown {
	return JSON.parse(text.charCodeAt(0) === 0xfeff ? text.slice(1) : text);
}
