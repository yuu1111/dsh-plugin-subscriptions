import type { ProviderId as SubscriptionProvider } from "../core/provider-id.js";
import type { ProviderUsage as ReportedUsage } from "../core/usage-types.js";

export type { ProviderId as SubscriptionProvider } from "../core/provider-id.js";
export type { CreditBalance, UsageWindow } from "../core/usage-types.js";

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
	glmStation?: "bigmodel" | "zai";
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
	googleOAuthSettings?: boolean;
}

/**
 * `usage` エンドポイントの応答値
 */
export interface ProviderUsage extends ReportedUsage {
	receivedAt?: number;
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
