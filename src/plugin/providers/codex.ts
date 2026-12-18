import { SessionId } from "@deepseek-ai/dsh-session";
import type { CodexSession, StoredSession } from "../../auth/session-types.js";
import { AccountTokenManager } from "../../providers/base/accounts.js";
import {
	accountCatalogStore,
	catalogStore,
} from "../../providers/base/catalog-store.js";
import { CodexAdapter } from "../../providers/codex/adapter.js";
import { CODEX_PREEMPT_MS } from "../../providers/codex/constants.js";
import {
	isCodexPermanentRefreshError,
	refreshCodex,
} from "../../providers/codex/oauth.js";
import {
	fetchCodexResetCredits,
	fetchCodexUsage,
} from "../../providers/codex/usage.js";
import { defaultEffortOf } from "../../settings/model-defaults.js";
import { recoverNativeHistory } from "../native-compaction-recovery.js";
import type { Runtime } from "../runtime.js";

/**
 * Codex のトークンマネージャーとアダプターを組み立ててから、ルートを登録する
 *
 * @param runtime - プラグインの実行時状態
 */
export function createCodexProvider(runtime: Runtime): void {
	const {
		config,
		resolved,
		preferences,
		codexVersion,
		onWarn,
		resolveAttachments,
		handles,
		adapters,
		accountTokens,
		usageFetchers,
		catalogChanged,
		authChanged,
		register,
		selectedSpeed,
	} = runtime;
	const tokens = new AccountTokenManager<CodexSession>({
		provider: "codex",
		displayName: "ChatGPT (Codex)",
		makeOptions: () => ({
			preemptMs: CODEX_PREEMPT_MS,
			refresh: refreshCodex,
			isPermanent: isCodexPermanentRefreshError,
		}),
		onAccountRemoved: (account) => {
			authChanged("codex", account);
		},
	});
	runtime.codexTokens = tokens;
	accountTokens.set("codex", tokens as AccountTokenManager<StoredSession>);
	usageFetchers.codex = async (account, signal) => {
		const session = await tokens.session(account);
		const usage = await fetchCodexUsage(session, signal);
		try {
			const resetCredits = await fetchCodexResetCredits(session, signal);
			return { ...usage, resetCredits };
		} catch (error) {
			const message = error instanceof Error ? error.message : String(error);
			return { ...usage, resetCreditsError: message };
		}
	};
	let adapter!: CodexAdapter;
	adapter = new CodexAdapter({
		...(config.codexClientVersion === undefined
			? {}
			: { clientVersion: config.codexClientVersion }),
		resolveClientVersion: () => codexVersion.resolve(),
		nativeCompaction: () =>
			preferences.codexNativeCompaction(config.codexNativeCompaction === true),
		getSession: (id) => runtime.ctx.get("sessions")?.get(SessionId(id)),
		recoverHistory: (options, target, summarize) =>
			recoverNativeHistory(runtime.ctx, options, { ...target, summarize }),
		webSocketContextReuse: config.codexWebSocketContextReuse === true,
		models: resolved.catalog.codex,
		streamIdleTimeoutMs: resolved.streamIdleTimeoutMs,
		rateLimit: resolved.rateLimit,
		tokens,
		discovery: !resolved.overridden.has("codex"),
		onWarn,
		resolveAttachments,
		catalogStore: catalogStore("codex"),
		onCatalogChanged: catalogChanged,
		accountCatalogStore: (account) => accountCatalogStore("codex", account),
		defaultEffortOf: (model: string) => defaultEffortOf("codex", model),
		contextWindowOf: (model) => preferences.contextWindow("codex", model),
		defaultContextWindow: () => preferences.get("codex").contextWindow,
		defaultMaxTokens: () => preferences.get("codex").defaultMaxTokens,
		pool: () => runtime.poolAdapter,
		speedFor: (
			sessionId: string | undefined,
			model: string,
		): boolean | Promise<boolean> =>
			sessionId !== undefined &&
			selectedSpeed(sessionId, model) === "fast" &&
			adapter.supportsFastTier(model),
	});
	runtime.codexAdapter = adapter;
	runtime.ctx.effect(
		() => () => adapter.closeTransport(),
		"subscriptions: Codex WebSocket transport",
	);
	adapters.set("codex", adapter);
	handles.set("codex", register("codex", adapter));
}
