import assert from "node:assert/strict";
import { test } from "node:test";
import { SessionId } from "@deepseek-ai/dsh-session/types";
import { act, createElement } from "react";
import {
	SubagentSubscriptionUsageBadge,
	type SubagentSubscriptionUsageBadgeProps,
} from "../../src/client/components/badge/SubagentSubscriptionUsageBadge.js";
import { SubscriptionUsageBadge } from "../../src/client/components/badge/SubscriptionUsageBadge.js";
import type { SubscriptionUsageBadgeInjected } from "../../src/client/lib/badge/usage-badge-types.js";
import { publishUsage } from "../../src/client/lib/usage/usage-cache.js";
import { setupDom } from "../support/dom.js";

const status = {
	providers: { codex: { accounts: [{ key: "a", isDefault: true }] } },
};
const usage = {
	supported: true,
	windows: [{ kind: "session" as const, usedPercent: 12 }],
};
const route = { provider: "codex", model: "example" };
const pillSelector = ".dsh-subscription-usage-pill";

void test("sibling badges share one refresh and show then clear its failure", async (t) => {
	const { container, render } = setupDom(t);
	const pending = Promise.withResolvers<unknown>();
	const calls: unknown[] = [];
	let statuses = 0;
	const rpc = {
		call: async (
			_channel: string,
			method: string,
			payload: { force?: boolean },
		) => {
			if (method.endsWith(".status")) {
				statuses += 1;
				return { ok: true, value: status };
			}
			calls.push(payload);
			return payload.force ? pending.promise : { ok: true, value: usage };
		},
	} as SubscriptionUsageBadgeInjected["rpc"];
	await render(
		createElement(
			"div",
			null,
			...[1, 2].map((key) =>
				createElement(SubscriptionUsageBadge, {
					key,
					header: true,
					rpc,
					selectedModel: route,
				}),
			),
		),
	);
	assert.equal(statuses, 1);
	assert.deepEqual(calls, [{ provider: "codex", account: "a" }]);
	const buttons = container.querySelectorAll<HTMLButtonElement>(pillSelector);
	assert.equal(buttons.length, 2);
	await act(async () => {
		buttons.item(0).click();
	});
	assert.equal(buttons.item(1).getAttribute("aria-busy"), "true");
	await act(async () => {
		buttons.item(0).click();
		buttons.item(1).click();
	});
	assert.deepEqual(calls, [
		{ provider: "codex", account: "a" },
		{ provider: "codex", account: "a", force: true, badge: true },
	]);
	await act(async () =>
		pending.resolve({
			ok: false,
			error: { message: "quota service unavailable" },
		}),
	);
	assert.match(
		buttons.item(1).getAttribute("aria-label") ?? "",
		/quota service unavailable/,
	);
	await act(async () => publishUsage(rpc, "codex:a", usage));
	assert.doesNotMatch(
		buttons.item(1).getAttribute("aria-label") ?? "",
		/quota service unavailable/,
	);
});

void test("subagent badges use the latest completed turn only and do not subscribe for parent sessions", async (t) => {
	const { container, render } = setupDom(t);
	const rpc = {
		call: async (_channel: string, method: string) => ({
			ok: true,
			value: method.endsWith(".status") ? status : usage,
		}),
	} as SubscriptionUsageBadgeInjected["rpc"];
	let projections = 0;
	const prior = {
		kind: "turn-tail",
		anchorSeq: 1,
		data: { tokenUsage: { routes: [route] } },
	};
	const noRoute = { kind: "turn-tail", anchorSeq: 2, data: {} };
	const sessionId = SessionId("child");
	type Session = Parameters<
		Parameters<SubagentSubscriptionUsageBadgeProps["useSession"]>[0]
	>[0];
	type Sessions = Parameters<
		Parameters<SubagentSubscriptionUsageBadgeProps["useSessions"]>[0]
	>[0];
	type Conversation = Parameters<
		Parameters<SubagentSubscriptionUsageBadgeProps["useConversation"]>[0]
	>[0];
	const renderSession = (subagent: boolean, nodes: readonly unknown[]) =>
		render(
			createElement(SubagentSubscriptionUsageBadge, {
				rpc,
				sessionId,
				useSession: (select) => select({} as Session),
				useSessions: (select) =>
					select({
						byId: { [sessionId]: { origin: subagent ? "subagent" : "user" } },
					} as Sessions),
				useConversation: (select) => {
					projections += 1;
					return select({
						views: {
							get: (target: string) =>
								target === "chat" ? { nodes } : undefined,
						},
					} as Conversation);
				},
			}),
		);
	await renderSession(false, [prior]);
	assert.equal(projections, 0);
	assert.equal(container.querySelector(pillSelector), null);
	await renderSession(true, [prior]);
	assert.match(
		container.querySelector(pillSelector)?.textContent ?? "",
		/Codex/,
	);
	await renderSession(true, [noRoute, prior]);
	assert.equal(container.querySelector(pillSelector), null);
});
