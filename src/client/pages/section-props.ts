import type { ConnectionHandle } from "@deepseek-ai/dsh-api-remotes/client";
import type { SubscriptionsKey } from "../i18n/locales.js";

/**
 * {@link SubscriptionsSection} に注入する依存関係（スロット `inject`）
 */
export interface SubscriptionsSectionInjected {
	rpc: ConnectionHandle["rpc"];
	t: (key: SubscriptionsKey, params?: Record<string, unknown>) => string;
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
		hideUsageHint?: boolean;
		embedded?: boolean;
		close?: () => void;
	};
