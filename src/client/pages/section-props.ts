import type { ConnectionHandle } from "@deepseek-ai/dsh-api-remotes/client";
import type { SubscriptionsKey } from "../i18n/locales.js";

/**
 * Injected dependencies of {@link SubscriptionsSection} (slot `inject`).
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
 * Props delivered by the slot outlet: the inject face spread flat (the
 * renderer erases the share boundary at the render call).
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
