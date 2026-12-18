import type { ProviderId as SubscriptionProvider } from "../core/provider-id.js";

export type { ProviderId as SubscriptionProvider } from "../core/provider-id.js";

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
	poolCooldown?: boolean;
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
	durationMs?: number;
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
