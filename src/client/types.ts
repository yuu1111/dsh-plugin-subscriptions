/**
 * Node 側の OAuth アダプターで決まるサブスクリプションプロバイダーの ID
 */
export type SubscriptionProvider =
	| "codex"
	| "claude"
	| "grok"
	| "copilot"
	| "antigravity";

/**
 * `status` エンドポイントが返す、ログイン済みアカウント 1 件の情報
 */
export interface AccountStatus {
	key: string;
	account?: string;
	expiresAt?: number;
	plan?: string;
	isDefault: boolean;
}

/**
 * `status` エンドポイントが返す、プロバイダー 1 件のログイン状態
 */
export interface ProviderStatus {
	visibleModels?: string[];
	displayName?: string;
	enabled?: boolean;
	busy: boolean;
	accounts: AccountStatus[];
	detail?: string;
	clientVersion?: { version: string; source: ClientVersionSource };
}

/**
 * クライアントバージョンの取得元
 */
export type ClientVersionSource = "npm" | "local" | "fallback" | "config";

/**
 * `status` エンドポイントの応答値
 */
export interface StatusResponse {
	providers: Record<SubscriptionProvider, ProviderStatus>;
}

/**
 * 購入済みの Codex クレジットの残高
 */
export interface CreditBalance {
	hasCredits: boolean;
	unlimited: boolean;
	balance?: string;
	overageLimitReached?: boolean;
}

/**
 * `usage` エンドポイントが返すレート制限ウィンドウ 1 件の情報
 */
export interface UsageWindow {
	kind: "session" | "weekly" | "other";
	scope?: string;
	usedPercent: number;
	resetsAt?: number;
}

/**
 * `usage` エンドポイントの応答値
 */
export interface ProviderUsage {
	receivedAt?: number;
	fetchedAt?: number;
	staleAt?: number;
	stale?: boolean;
	refreshFailed?: boolean;
	retryAt?: number;

	supported: boolean;
	windows?: UsageWindow[];
	plan?: string;
	credits?: CreditBalance;
	resetCredits?: { id?: string; grantedAt?: number; expiresAt?: number }[];
	resetCreditsError?: string;
}

/**
 * `modelDefaults` が返す、モデル 1 件の既定の努力度の選択状態
 */
export interface ModelDefaultView {
	id: string;
	name: string;
	efforts: { id: string; name: string }[];
	configured?: string;
}

/**
 * `proxyGet` エンドポイントの応答値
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
 * `proxyTest` エンドポイントの応答値
 */
export interface ProxyTestResult {
	ok: boolean;
	viaProxy: boolean;
	status?: number;
	latencyMs?: number;
	error?: string;
}

/**
 * `login` エンドポイントの応答値
 */
export interface LoginResponse {
	authorizeUrl: string;
	userCode?: string;
}
