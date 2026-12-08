/**
 * fetch の第1引数を URL 文字列にする.
 *
 * @param input - fetch の第1引数
 * @returns URL 文字列
 */
export function requestUrl(input: RequestInfo | URL): string {
	if (typeof input === "string") {
		return input;
	}
	return input instanceof URL ? input.href : input.url;
}

/**
 * fetch の body を文字列として取り出す.文字列以外の body は想定しない.
 *
 * @param init - fetch の第2引数
 * @returns body の文字列
 */
export function requestBody(init: RequestInit | undefined): string {
	const body = init?.body;
	if (body === undefined || body === null) {
		return "";
	}
	if (typeof body !== "string") {
		throw new TypeError("テストの fetch body は文字列のみ対応");
	}
	return body;
}
