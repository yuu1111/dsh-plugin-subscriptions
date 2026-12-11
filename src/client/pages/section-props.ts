import type { ConnectionHandle } from "@deepseek-ai/dsh-api-remotes/client";
import type { SubscriptionsKey } from "../i18n/locales.js";

/**
 * {@link SubscriptionsSection} に注入する依存関係（スロット `inject`）
 */
export interface SubscriptionsSectionInjected {
	// Generic logical-RPC caller over the Connection transport.
	rpc: ConnectionHandle["rpc"];
	// Section copy: translate a 'settings.subscriptions' key with `{name}` template params.
	t: (key: SubscriptionsKey, params?: Record<string, unknown>) => string;
	// Selects the dashboard page; absent on hosts without the optional layout service.
	openUsageDashboard?: (() => void) | undefined;
}

/**
 * スロットの描画側が渡すプロパティ
 *
 * 描画時に共有プロパティの区切りが
 * なくなるため、注入用インターフェースの各プロパティが同じ階層に並ぶ
 */
export type SubscriptionsSectionProps =
	Partial<SubscriptionsSectionInjected> & {
		// Omit the pointer to the sidebar Usage page when already hosted inside it.
		hideUsageHint?: boolean;
		// Expand section max-width comfortably when rendered inside the full-width sidebar page.
		embedded?: boolean;
		// Close the Settings panel; the shell supplies it, embedded renders do not get one.
		close?: () => void;
	};
