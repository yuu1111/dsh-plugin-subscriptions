import { createRoot } from "react-dom/client";
import type { SubscriptionUsageBadgeInjected } from "../../src/client/components/badge/SubscriptionUsageBadge.js";
import { SubscriptionUsageBadge } from "../../src/client/components/badge/SubscriptionUsageBadge.js";
import { SubscriptionsSection } from "../../src/client/pages/SubscriptionsSection.js";
import { defined } from "../../src/core/defined.js";

const rpc = {
	call: async (_channel: string, method: string, payload: unknown) => {
		const response = await fetch(`/api/${method}`, {
			method: "POST",
			signal: AbortSignal.timeout(30_000),
			headers: { "content-type": "application/json" },
			body: JSON.stringify({
				type: "client-request",
				rpcId: "browser-test",
				method,
				payload,
			}),
		});
		return (await response.json()).result;
	},
} as SubscriptionUsageBadgeInjected["rpc"];
const currentModel = async () => ({
	provider: "codex",
	model: "synthetic-model",
});
createRoot(
	defined(
		document.getElementById("root"),
		"document.getElementById('root') is missing",
	),
).render(
	<>
		<div data-composer-stats />
		<SubscriptionUsageBadge rpc={rpc} currentModel={currentModel} />
		<SubscriptionsSection rpc={rpc} />
	</>,
);
