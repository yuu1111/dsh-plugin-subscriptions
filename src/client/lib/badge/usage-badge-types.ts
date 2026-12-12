import type { ConnectionHandle } from "@deepseek-ai/dsh-api-remotes/client";
import type { SubscriptionsKey } from "../../i18n/locales.js";
import type {
	ProviderStatus,
	ProviderUsage,
	SubscriptionProvider,
	UsageWindow,
} from "../../types.js";

/**
 * セッションごとにスロットの `inject` で渡す依存関係
 */
export interface SubscriptionUsageBadgeInjected {
	rpc: ConnectionHandle["rpc"];
	currentModel: () => Promise<{ provider: string; model: string } | undefined>;
}

/**
 * 展開したダイアログに表示する、ログイン済みアカウント 1 件分の使用量ウィンドウ
 */
export interface AccountUsageDisplay {
	key: string;
	account?: string;
	plan?: string;
	isDefault: boolean;
	windows: UsageWindow[];
	usage?: ProviderUsage;
	loadFailed?: boolean;
}

/**
 * クォータが不明なものも含めた、ログイン済みアカウントの一覧
 */
export interface ProviderUsageDisplay {
	provider: SubscriptionProvider;
	name: string;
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
