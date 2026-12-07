/**
 * 非同期イテラブルを最後まで読み切り、値は捨てる.
 */
export async function drain<T>(stream: AsyncIterable<T>): Promise<void> {
	const iterator = stream[Symbol.asyncIterator]();
	while (!(await iterator.next()).done) {
		// 値は使わないので読み捨てる
	}
}
