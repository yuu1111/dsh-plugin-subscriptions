/**
 * プロキシ設定と接続テストの型
 */

/**
 * 保存済みのプロキシ設定（proxy.json の形式）
 */
export interface ProxyConfig {
	enabled: boolean;
	url: string;
	username?: string;
	password?: string;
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
	passwordSet: boolean;
	bypass: string[];
	error?: string;
}

/**
 * `proxySet` のペイロード 1 件
 */
export interface ProxyInput {
	enabled: boolean;
	url: string;
	username?: string;
	password?: string | null;
	bypass?: string[];
}

/**
 * `proxyTest` の結果 1 件
 */
export interface ProxyTestResult {
	ok: boolean;
	viaProxy: boolean;
	status?: number;
	latencyMs?: number;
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
