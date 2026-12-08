import type { ProviderStatus, SubscriptionProvider } from "../types.js";
import { hasAccount } from "./section-helpers.js";

/**
 * Card display metadata, in page order (names are brand names, not translated).
 */
export const PROVIDERS: readonly [
	{ id: SubscriptionProvider; name: string },
	...{ id: SubscriptionProvider; name: string }[],
] = [
	{ id: "codex", name: "Codex (ChatGPT)" },
	{ id: "claude", name: "Claude" },
	{ id: "grok", name: "Grok (X Premium)" },
	{ id: "copilot", name: "GitHub Copilot" },
	{ id: "antigravity", name: "Google Antigravity" },
];

/**
 * Whether a provider is currently disabled via the opt-in gate (Antigravity defaults to false).
 *
 * @param status - プロバイダーの状態
 * @returns 無効化されていれば true
 */
export function isProviderDisabled(
	status: ProviderStatus | undefined,
): boolean {
	return status?.enabled === false;
}

/**
 * Sort the visible provider names within connected, disconnected, and disabled groups.
 *
 * @param statuses - プロバイダーごとの状態
 */
export function sortedSubscriptionProviders(
	statuses: Partial<Record<SubscriptionProvider, ProviderStatus>>,
) {
	const rank = (status: ProviderStatus | undefined): number => {
		if (isProviderDisabled(status)) {
			return 2;
		}
		return hasAccount(status) ? 0 : 1;
	};
	const [head, ...tail] = PROVIDERS;
	const copy: [typeof head, ...(typeof head)[]] = [head, ...tail];
	return copy.sort((a, b) => {
		const order = rank(statuses[a.id]) - rank(statuses[b.id]);
		return (
			order ||
			(statuses[a.id]?.displayName || a.name).localeCompare(
				statuses[b.id]?.displayName || b.name,
			) ||
			a.id.localeCompare(b.id)
		);
	});
}
