/**
 * 各要素に、内容と同じ内容が何番目の出現かを組み合わせた React の key を付ける.
 *
 * @typeParam T - 要素の型.
 * @param items - key を付ける要素の一覧.
 * @param contentOf - 要素から key の元になる文字列を取り出す関数.
 * @returns 要素と key の組の一覧.
 */
export function withOccurrenceKeys<T>(
	items: readonly T[],
	contentOf: (item: T) => string,
): { item: T; key: string }[] {
	const seen = new Map<string, number>();
	return items.map((item) => {
		const content = contentOf(item);
		const occurrence = seen.get(content) ?? 0;
		seen.set(content, occurrence + 1);
		return { item, key: `${content}#${occurrence}` };
	});
}
