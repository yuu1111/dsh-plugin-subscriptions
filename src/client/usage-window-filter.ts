import {
	antigravityQuotaApplies,
	antigravityQuotaScope,
} from "../core/antigravity-model-id.js";
import type {
	SubscriptionProvider,
	UsageWindow,
} from "./SubscriptionsSection.js";

/**
 * Presentation only: never trim the raw snapshots used by quota/routing logic.
 */
export function visibleUsageWindows(
	provider: SubscriptionProvider,
	windows: UsageWindow[] | undefined,
	visibleModels: readonly string[] | undefined,
): UsageWindow[] {
	const all = windows ?? [];
	if (provider !== "antigravity" || visibleModels === undefined) {
		return all;
	}
	return all.filter(
		(window) =>
			!window.scope ||
			antigravityQuotaScope(window.scope) ||
			visibleModels.some((model) =>
				antigravityQuotaApplies(window.scope, model),
			),
	);
}
