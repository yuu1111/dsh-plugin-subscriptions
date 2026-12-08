/**
 * Shapes the Subscriptions page shares with its components, hooks and badge.
 * Kept apart from the page so lower layers never import the top-level component.
 */

/**
 * Subscription provider ids, fixed by the node half's OAuth adapters.
 */
export type SubscriptionProvider =
	| "codex"
	| "claude"
	| "grok"
	| "copilot"
	| "antigravity";

/**
 * One logged-in account as answered by the `status` endpoint.
 */
export interface AccountStatus {
	key: string;
	account?: string;
	expiresAt?: number;
	plan?: string;
	isDefault: boolean;
}

/**
 * One provider's login state as answered by the `status` endpoint.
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
 * `status` endpoint value: the node half owns this shape.
 */
export interface StatusResponse {
	providers: Record<SubscriptionProvider, ProviderStatus>;
}

/**
 * Purchased Codex credit balance. Not a usage-limit reset card.
 */
export interface CreditBalance {
	hasCredits: boolean;
	unlimited: boolean;
	balance?: string;
	overageLimitReached?: boolean;
}

/**
 * One rate-limit window as answered by the `usage` endpoint.
 */
export interface UsageWindow {
	kind: "session" | "weekly" | "other";
	scope?: string;
	usedPercent: number;
	resetsAt?: number;
}

/**
 * `usage` endpoint value: the node half owns this shape.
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
 * One model's default-effort picker state as answered by `modelDefaults`.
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
 * `proxyGet` endpoint value: the node half owns this shape (no secrets).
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
 * `proxyTest` endpoint value.
 */
export interface ProxyTestResult {
	ok: boolean;
	viaProxy: boolean;
	status?: number;
	latencyMs?: number;
	error?: string;
}

/**
 * `login` endpoint value: the URL the user completes OAuth at.
 */
export interface LoginResponse {
	authorizeUrl: string;
	// Device-flow providers (copilot): the code the user types at authorizeUrl.
	userCode?: string;
}
