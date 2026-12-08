/**
 * プロキシ設定と接続テストの型
 */

/**
 * Stored proxy configuration (the proxy.json shape).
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
 * The proxy config as served to the client: secrets replaced by a flag.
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
 * One `proxySet` payload.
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
 * One `proxyTest` result.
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
 * A draft proxy for one test probe (never persisted).
 */
export interface ProxyDraft {
	url: string;
	username?: string;
	password?: string;
}
