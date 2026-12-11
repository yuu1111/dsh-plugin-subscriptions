/**
 * プロキシ設定と接続テストの型
 */

/**
 * 保存済みのプロキシ設定（proxy.json の形式）
 */
export interface ProxyConfig {
	// Whether outbound subscription requests route through {@link url}.
	enabled: boolean;
	// Proxy origin: `http://host:port` or `https://host:port`.
	url: string;
	// Optional proxy user for basic auth.
	username?: string;
	// Optional proxy password for basic auth; never sent back to the client.
	password?: string;
	// Hostnames (exact, suffix, or `*.example.com`) that use host routing instead.
	bypass: string[];
}

/**
 * クライアントに返すプロキシ設定
 *
 * 機密情報は有無を示すフラグに置き換える
 */
export interface ProxyConfigView {
	enabled: boolean;
	url: string;
	username?: string;
	// Whether a password is stored (the password itself never leaves the host).
	passwordSet: boolean;
	bypass: string[];
	// Last load/apply failure, when the stored config is unusable.
	error?: string;
}

/**
 * `proxySet` のペイロード 1 件
 */
export interface ProxyInput {
	enabled: boolean;
	url: string;
	username?: string;
	// `undefined` keeps the stored password, `null`/`''` clears it.
	password?: string | null;
	bypass?: string[];
}

/**
 * `proxyTest` の結果 1 件
 */
export interface ProxyTestResult {
	// Whether the destination answered with an HTTP status.
	ok: boolean;
	// Whether the plugin proxy was used; false means host routing, not necessarily direct.
	viaProxy: boolean;
	// Status of the answered request, when one was received.
	status?: number;
	// Round-trip latency in milliseconds.
	latencyMs?: number;
	// Failure message, when no response was received.
	error?: string;
}

/**
 * 1 回の接続テストに使う保存前のプロキシ設定
 *
 * 永続化はしない
 */
export interface ProxyDraft {
	url: string;
	username?: string;
	password?: string;
}
