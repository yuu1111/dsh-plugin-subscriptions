import {
	fetchKimiModels,
	isKimiPermanentRefreshError,
	KIMI_API_BASE,
	KIMI_PREEMPT_MS,
	kimiHeaders,
	refreshKimi,
} from "../../auth/kimi.js";
import {
	isQwenPermanentRefreshError,
	parseQwenApiKey,
	QWEN_USER_AGENT,
	refreshQwen,
} from "../../auth/qwen.js";
import { listQwenConsoleModels } from "../../auth/qwen-console.js";
import type {
	GlmSession,
	KimiSession,
	QwenSession,
	StoredSession,
} from "../../auth/session-types.js";
import { updateQwenConsole } from "../../auth/store.js";
import { isGlmPermanentRefreshError, refreshGlm } from "../../auth/zcode.js";
import { proxiedFetch } from "../../core/http.js";
import type { ProviderUsage } from "../../core/usage-types.js";
import { AccountTokenManager } from "../../providers/base/accounts.js";
import {
	accountCatalogStore,
	catalogStore,
} from "../../providers/base/catalog-store.js";
import {
	ChatSubscriptionAdapter,
	type ChatSubscriptionDefinition,
	type ChatSubscriptionReasoning,
	type ChatSubscriptionSession,
} from "../../providers/chat-subscription.js";
import { fetchGlmModels } from "../../providers/glm-models.js";
import { fetchGlmUsage } from "../../providers/glm-usage.js";
import { fetchKimiUsage } from "../../providers/kimi-usage.js";
import { fetchQwenUsage } from "../../providers/qwen-usage.js";
import { defaultEffortOf } from "../../settings/model-defaults.js";
import type { Runtime } from "../runtime.js";

const levelNames: Record<string, string> = {
	low: "Low",
	high: "High",
	max: "Max",
	medium: "Medium",
	xhigh: "Extra High",
};
function reasoning(
	levels: string[],
	defaultEffort: string,
	thinking = false,
): ChatSubscriptionReasoning {
	return {
		efforts: levels.map((id) => ({ id, name: levelNames[id] ?? id })),
		defaultEffort,
		body: (effort) => ({
			reasoning_effort: effort,
			...(thinking ? { thinking: { type: "enabled" } } : {}),
		}),
	};
}

function activeConsole(session: QwenSession) {
	return session.console !== undefined && session.console.expiresAt > Date.now()
		? session.console
		: undefined;
}

async function persistConsoleToken(
	account: string,
	session: QwenSession,
	token: string,
): Promise<void> {
	const previous = session.console;
	if (previous === undefined || token === previous.cliAccessToken) {
		return;
	}
	await updateQwenConsole(
		account,
		(current) =>
			current.accessToken === session.accessToken &&
			current.console?.accessToken === previous.accessToken &&
			current.console?.cliAccessToken === previous.cliAccessToken,
		{ ...previous, cliAccessToken: token },
	);
}

type ChatProvider = "kimi" | "glm" | "qwen";

function register<S extends ChatSubscriptionSession & StoredSession>(
	runtime: Runtime,
	definition: ChatSubscriptionDefinition & { id: ChatProvider },
	refresh: (session: S) => Promise<S>,
	isPermanent: (error: unknown) => boolean,
	preemptMs: number,
	usage: (
		session: S,
		account: string,
		signal: AbortSignal,
	) => Promise<ProviderUsage>,
): void {
	const { id, name } = definition;
	const tokens = new AccountTokenManager<S>({
		provider: id,
		displayName: name,
		makeOptions: () => ({ refresh, isPermanent, preemptMs }),
		onAccountRemoved: (account) => runtime.authChanged(id, account),
	});
	const adapter = new ChatSubscriptionAdapter({
		definition,
		tokens,
		models: runtime.resolved.catalog[id],
		discovery: !runtime.resolved.overridden.has(id),
		catalogStore: catalogStore(id),
		accountCatalogStore: (account) => accountCatalogStore(id, account),
		onCatalogChanged: runtime.catalogChanged,
		defaultEffortOf: (model) => defaultEffortOf(id, model),
		streamIdleTimeoutMs: runtime.resolved.streamIdleTimeoutMs,
		rateLimit: runtime.resolved.rateLimit,
		onWarn: runtime.onWarn,
		resolveAttachments: runtime.resolveAttachments,
		pool: () => runtime.poolAdapter,
	});
	runtime.accountTokens.set(id, tokens as AccountTokenManager<StoredSession>);
	runtime.usageFetchers[id] = async (account, signal) =>
		usage(await tokens.session(account), account, signal);
	runtime.adapters.set(id, adapter);
	runtime.handles.set(id, runtime.register(id, adapter));
}

export function createChatSubscriptionProvider(
	runtime: Runtime,
	provider: ChatProvider,
): void {
	switch (provider) {
		case "kimi":
			register(
				runtime,
				{
					id: provider,
					name: "Kimi Code",
					label: "Kimi Code",
					endpoint: `${KIMI_API_BASE}/chat/completions`,
					headers: kimiHeaders,
					replayReasoning: true,
					reasoning: (model) =>
						/^(?:k3(?:[.-]|$)|kimi-for-coding$)/.test(model)
							? reasoning(
									["low", "high", "max"],
									model === "kimi-for-coding" ? "max" : "high",
								)
							: undefined,
					discoveredReasoningBody: (effort) => ({ reasoning_effort: effort }),
					discover: (session, fetchFn, signal) =>
						fetchKimiModels(session as KimiSession, fetchFn, signal),
				},
				refreshKimi,
				isKimiPermanentRefreshError,
				KIMI_PREEMPT_MS,
				(session, _account, signal) =>
					fetchKimiUsage(session, proxiedFetch, signal),
			);
			break;
		case "glm":
			register(
				runtime,
				{
					id: provider,
					name: "GLM Coding Plan",
					label: "GLM Coding Plan",
					endpoint: (session) =>
						(session as GlmSession).station === "zai"
							? "https://api.z.ai/api/coding/paas/v4/chat/completions"
							: "https://open.bigmodel.cn/api/coding/paas/v4/chat/completions",
					replayReasoning: true,
					reasoning: (model) =>
						/^glm-5(?:[.-]|$)/i.test(model) && !/-legal$/i.test(model)
							? reasoning(["low", "high", "max"], "max", true)
							: undefined,
					discover: async (session, fetchFn, signal) =>
						(await fetchGlmModels(session as GlmSession, fetchFn, signal)).map(
							(id) => {
								const known = runtime.resolved.catalog.glm.find(
									(model) => model.id === id,
								);
								return {
									id,
									name: known?.name ?? id,
									contextWindow: known?.contextWindow ?? 1_000_000,
									maxTokens: known?.maxTokens ?? 128_000,
									inputModalities: known?.inputModalities ?? ["text"],
								};
							},
						),
				},
				refreshGlm,
				isGlmPermanentRefreshError,
				24 * 60 * 60_000,
				(session, _account, signal) =>
					fetchGlmUsage(session, proxiedFetch, signal),
			);
			break;
		case "qwen":
			register(
				runtime,
				{
					id: provider,
					name: "Qwen",
					label: "Qwen",
					endpoint: (session) =>
						`${parseQwenApiKey(session.accessToken).baseURL}/chat/completions`,
					headers: () => ({ "user-agent": QWEN_USER_AGENT }),
					reasoning: (model) =>
						/^(qwen4|qwen3.8|deepseek-v4-pro$)/.test(model)
							? reasoning(["low", "medium", "xhigh"], "xhigh")
							: undefined,
					canDiscover: (session) =>
						activeConsole(session as QwenSession) !== undefined,
					discover: async (session, fetchFn, signal, account) => {
						const qwen = session as QwenSession;
						const console = activeConsole(qwen);
						if (console === undefined) {
							return undefined;
						}
						const ids = await listQwenConsoleModels(
							console,
							fetchFn,
							signal,
							(token) => persistConsoleToken(account, qwen, token),
						);
						return ids.map((id) => {
							const known = runtime.resolved.catalog.qwen.find(
								(model) => model.id === id,
							);
							return {
								id,
								name: known?.name ?? id,
								contextWindow: known?.contextWindow ?? 1_000_000,
								maxTokens: known?.maxTokens ?? 131_072,
								inputModalities: known?.inputModalities ?? ["text"],
							};
						});
					},
				},
				refreshQwen,
				isQwenPermanentRefreshError,
				60_000,
				async (session, account, signal) => {
					const { usage, updated } = await fetchQwenUsage(
						session,
						proxiedFetch,
						signal,
					);
					const token = updated?.console?.cliAccessToken;
					if (token !== undefined) {
						await persistConsoleToken(account, session, token);
					}
					return usage;
				},
			);
			break;
	}
}
