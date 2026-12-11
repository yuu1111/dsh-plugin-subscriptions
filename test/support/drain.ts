/**
 * 非同期イテラブルを最後まで読み切り、値は捨てる.
 *
 * @typeParam T - 要素の型
 * @param stream - 読み切る非同期イテラブル
 */
export async function drain<T>(stream: AsyncIterable<T>): Promise<void> {
	const iterator = stream[Symbol.asyncIterator]();
	while (!(await iterator.next()).done) {
		/* 完了だけを待つので、各要素は保持しない */
	}
}
