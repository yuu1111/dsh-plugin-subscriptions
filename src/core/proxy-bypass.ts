/**
 * プロキシ URL の検証と、バイパス対象ホストの判定
 */

/**
 * Parse and validate a proxy URL. Only HTTP(S) proxies are supported because
 * the undici dispatcher speaks CONNECT over HTTP; socks5 is not supported.
 *
 * @param raw - the URL the user configured.
 * @returns the parsed URL (credentials attached by the caller).
 */
export function parseProxyUrl(raw: string): URL {
	let url: URL;
	try {
		url = new URL(raw);
	} catch (error) {
		throw new Error(`proxy URL "${raw}" is not a valid URL`, { cause: error });
	}
	if (url.protocol !== "http:" && url.protocol !== "https:") {
		throw new Error(
			`proxy URL must use the http:// or https:// scheme (got "${raw}")`,
		);
	}
	if (url.hostname === "") {
		throw new Error("proxy URL must include a host");
	}
	return url;
}

/**
 * バイパス設定の 1 件をホスト名の比較用に正規化する
 *
 * @param raw - 設定された 1 件
 * @returns 正規化したエントリー、使えない値なら undefined
 */
function normalizeBypassEntry(raw: string): string | undefined {
	let entry = raw.trim().toLowerCase();
	if (entry === "") {
		return undefined;
	}
	if (entry.includes("://")) {
		try {
			entry = new URL(entry).hostname;
		} catch {
			return undefined;
		}
	}
	entry = entry.replace(/:\d+$/, "");
	return entry === "" || entry === "*" ? undefined : entry;
}

/**
 * ホスト名が 1 件のバイパスエントリーに一致するか判定する
 *
 * @param host - 小文字化したリクエストのホスト名
 * @param entry - 正規化済みのバイパスエントリー
 * @returns 一致するなら true
 */
function hostMatchesBypassEntry(host: string, entry: string): boolean {
	if (entry.startsWith("*.")) {
		return host.endsWith(entry.slice(1));
	}
	return host === entry || host.endsWith(`.${entry}`);
}

/**
 * Whether a request hostname bypasses the proxy.
 *
 * @param hostname - the request's hostname.
 * @param entries - configured bypass entries: exact host, plain suffix
 *   (`example.com` also matches `api.example.com`), or `*.example.com`.
 * @returns バイパス対象なら true
 */
export function matchesBypass(
	hostname: string,
	entries: readonly string[],
): boolean {
	const host = hostname.toLowerCase();
	for (const raw of entries) {
		const entry = normalizeBypassEntry(raw);
		if (entry !== undefined && hostMatchesBypassEntry(host, entry)) {
			return true;
		}
	}
	return false;
}
