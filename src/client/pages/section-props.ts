import type { ConnectionHandle } from "@deepseek-ai/dsh-api-remotes/client";
import type { SubscriptionsKey } from "../i18n/locales.js";

/**
 * {@link SubscriptionsSection} に注入する依存関係
 */
export interface SubscriptionsSectionInjected {
	rpc: ConnectionHandle["rpc"];
	t: (key: SubscriptionsKey, params?: Record<string, unknown>) => string;
	openUsageDashboard?: (() => void) | undefined;
}

/**
 * スロットの描画側が渡すプロパティ
 */
export type SubscriptionsSectionProps =
	Partial<SubscriptionsSectionInjected> & {
		hideUsageHint?: boolean;
		embedded?: boolean;
		close?: () => void;
	};
