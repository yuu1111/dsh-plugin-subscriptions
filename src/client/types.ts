/**
 * Subscriptions ページと、コンポーネント、フック、バッジで共用する型
 * 下位の層から最上位のコンポーネントをインポートしなくて済むよう、ページとは別のファイルに定義する
 */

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
	// Picker selection; absent follows discovery, [] hides all model quotas.
	visibleModels?: string[];
	displayName?: string;
	// False when the provider is disabled by default and requires manual opt-in.
	enabled?: boolean;
	busy: boolean;
	accounts: AccountStatus[];
	detail?: string;
	// The CLI version the route presents (Codex, Claude), and where it came from.
	clientVersion?: { version: string; source: ClientVersionSource };
}

/**
 * クライアントバージョンの取得元
 */
export type ClientVersionSource = "npm" | "local" | "fallback" | "config";

/**
 * `status` エンドポイントの応答値
 *
 * 型は Node 側で定義する
 */
export interface StatusResponse {
	providers: Record<SubscriptionProvider, ProviderStatus>;
}

/**
 * 購入済みの Codex クレジットの残高
 *
 * 使用量上限をリセットするカードとは別の情報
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
 *
 * 型は Node 側で定義する
 */
export interface ProviderUsage {
	// Browser receipt time, NOT proof of an upstream quota refresh. Memory-only.
	receivedAt?: number;
	// Display-only telemetry; does not affect routing or cooldown decisions.
	fetchedAt?: number;
	staleAt?: number;
	stale?: boolean;
	refreshFailed?: boolean;
	retryAt?: number;

	supported: boolean;
	windows?: UsageWindow[];
	plan?: string;
	// Remaining purchased Codex credits from `wham/usage`, when disclosed.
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
	// Advertised effort levels, in catalog order (empty when the model has no reasoning).
	efforts: { id: string; name: string }[];
	// The user-configured default effort, when set.
	configured?: string;
}

/**
 * `proxyGet` エンドポイントの応答値
 *
 * 型は Node 側で定義する
 *
 * 秘密情報は含まない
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
 *
 * ユーザーが OAuth を完了するための URL
 */
export interface LoginResponse {
	authorizeUrl: string;
	// Device-flow providers (copilot): the code the user types at authorizeUrl.
	userCode?: string;
}
