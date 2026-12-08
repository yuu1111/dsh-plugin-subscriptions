import type { ConnectionHandle } from "@deepseek-ai/dsh-api-remotes/client";
import type { SubscriptionsKey } from "../i18n/locales.js";
import type {
	ProviderStatus,
	ProviderUsage,
	SubscriptionProvider,
	UsageWindow,
} from "../types.js";

/**
 * Injected dependencies (slot `inject`, session-bound).
 */
export interface SubscriptionUsageBadgeInjected {
	// Connection RPC caller to reach the `subscriptions-auth` endpoints.
	rpc: ConnectionHandle["rpc"];
	// Resolve the session's effective provider and model together.
	currentModel: () => Promise<{ provider: string; model: string } | undefined>;
}

/**
 * One logged-in account's usage windows, as listed in the expanded dialog.
 */
export interface AccountUsageDisplay {
	// Account key (the `usage` endpoint's `account` argument).
	key: string;
	// Display handle (email / login), when the provider reports one.
	account?: string;
	plan?: string;
	// Configured default, not evidence of which account served a request.
	isDefault: boolean;
	windows: UsageWindow[];
	usage?: ProviderUsage;
	loadFailed?: boolean;
}

/**
 * Every signed-in account, including those with unknown quota.
 */
export interface ProviderUsageDisplay {
	provider: SubscriptionProvider;
	name: string;
	// Default account first, then the rest in the `status` endpoint's order.
	accounts: AccountUsageDisplay[];
}

/**
 * モデル選択のプロバイダーとモデルの組
 */
export type ModelSelection = { provider: string; model: string };

/**
 * 翻訳関数の型
 */
export type Translate = (
	key: SubscriptionsKey,
	params?: Record<string, unknown>,
) => string;

/**
 * `status` エンドポイントの応答の型
 */
export type StatusResponse = {
	providers: Record<SubscriptionProvider, ProviderStatus>;
};
