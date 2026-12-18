import type { ProviderStatus, SubscriptionProvider } from "../../types.js";
import { hasAccount } from "./section-helpers.js";

/**
 * ページの表示順に並べたカードの表示情報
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
	{ id: "kimi", name: "Kimi Code" },
	{ id: "glm", name: "GLM Coding Plan" },
	{ id: "qwen", name: "Qwen" },
	{ id: "google-ai-ultra", name: "Google AI Ultra" },
];

/**
 * 明示的に有効化する設定によって、プロバイダーが現在無効かどうかを調べる（Antigravity の既定値は false）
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
 * 接続済み、未接続、無効の各グループ内で、プロバイダーを表示名順に並べる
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
	const copy: [typeof head, ...(typeof head)[]] = [
		head,
		...tail.filter(
			({ id }) => id !== "google-ai-ultra" || statuses[id] !== undefined,
		),
	];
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
