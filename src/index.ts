import type { Context } from "@deepseek-ai/cordis";
import type {} from "@deepseek-ai/dsh-agent";
import type { AttachmentStore } from "@deepseek-ai/dsh-attachment";
import type {
	AdapterRegistrationHandle,
	GenerateOptions,
	LlmModelInfo,
	LlmResolvedModelInfo,
} from "@deepseek-ai/dsh-llm";
import type {} from "@deepseek-ai/dsh-tools";
import type {} from "@deepseek-ai/dsh-web";
import { accountOf } from "./auth/accounts.js";
import { refreshClaudeSynced } from "./auth/claude-code-creds.js";
import { SubscriptionsAuthController } from "./auth/controller.js";
import { DeviceFlowManager } from "./auth/device-flow.js";
import { OAuthFlowManager } from "./auth/oauth-flow.js";
import type {
	ModelDefaultsCatalog,
	ModelDefaultsController,
	ModelDefaultView,
	SpeedController,
} from "./auth/rpc.js";
import { BadRequest, registerAuthRpc } from "./auth/rpc.js";
import type {
	AntigravitySession,
	ClaudeSession,
	CodexSession,
	CopilotSession,
	GrokSession,
	StoredSession,
} from "./auth/store.js";
import { listAccounts } from "./auth/store.js";
import {
	type Config,
	DEFAULT_STREAM_IDLE_TIMEOUT_MS,
	name,
	resolveCatalog,
} from "./config.js";
import {
	accountModelId,
	parseAccountModelId,
} from "./core/account-model-id.js";
import { DISCOVERY_TIMEOUT_MS, withTimeout } from "./core/async.js";
import {
	ensureConnectAttemptTimeout,
	proxiedFetch,
	proxyGetConfig,
	proxySetConfig,
	proxyTestConnection,
	restoreConnectAttemptTimeout,
} from "./core/http.js";
import type { ProviderId } from "./core/provider-id.js";
import { PROVIDER_IDS } from "./core/provider-id.js";
import { resolveRateLimitWait } from "./core/rate-limit.js";
import type { RequestEnd } from "./core/request-end.js";
import type { SpeedTier } from "./core/speed-tier.js";
import type { ProviderUsage } from "./core/usage-types.js";
import {
	ANTIGRAVITY_PREEMPT_MS,
	AntigravityAdapter,
	fetchAntigravityUsage,
	isAntigravityPermanentRefreshError,
	refreshAntigravity,
	resolveAntigravityOAuthConfig,
} from "./providers/antigravity/adapter.js";
import type { AccountAwareAdapter } from "./providers/base/accounts.js";
import { AccountTokenManager } from "./providers/base/accounts.js";
import { startCatalogRefresh } from "./providers/base/catalog-refresh.js";
import {
	accountCatalogStore,
	catalogStore,
} from "./providers/base/catalog-store.js";
import { presentedVersion } from "./providers/base/presented-version.js";
import {
	CLAUDE_PREEMPT_MS,
	ClaudeAdapter,
	fetchClaudeUsage,
	isClaudePermanentRefreshError,
	refreshClaude,
} from "./providers/claude/adapter.js";
import { ClaudeCliVersionCache } from "./providers/claude/cli-version.js";
import {
	CODEX_PREEMPT_MS,
	CodexAdapter,
	consumeCodexResetCredit,
	fetchCodexResetCredits,
	fetchCodexUsage,
	isCodexPermanentRefreshError,
	refreshCodex,
} from "./providers/codex/adapter.js";
import { CodexClientVersionCache } from "./providers/codex/client-version.js";
import { ResetRedemption } from "./providers/codex/reset-redemption.js";
import { CodexWebSearchProvider } from "./providers/codex/search.js";
import {
	COPILOT_PREEMPT_MS,
	CopilotAdapter,
	isCopilotPermanentRefreshError,
	refreshCopilot,
} from "./providers/copilot/adapter.js";
import {
	fetchGrokUsage,
	GROK_PREEMPT_MS,
	GrokAdapter,
	isGrokPermanentRefreshError,
	refreshGrok,
} from "./providers/grok/adapter.js";
import {
	AccountPreferencesAdapter,
	accountAllowsPool,
} from "./providers/pool/account-preferences.js";
import { PoolAdapter } from "./providers/pool/adapter.js";
import type { PoolDefinition } from "./providers/pool/family.js";
import { buildAccountPools, poolKey } from "./providers/pool/family.js";
import { PoolHealthRegistry } from "./providers/pool/health.js";
import { ImageAccountPool } from "./providers/pool/image.js";
import { PoolUsageTracker } from "./providers/pool/usage.js";
import {
	defaultEffortOf,
	loadModelDefaults,
	setDefaultEffort,
} from "./settings/model-defaults.js";
import { ModelSpeeds } from "./settings/model-speeds.js";
import {
	PROVIDER_TOOLS,
	ProviderSettingsStore,
	validatePreferences,
} from "./settings/provider-settings.js";
import { createImageGenerateTool } from "./tools/image-generate.js";
import { registerWithAlias } from "./tools/registration.js";
import { createVideoGenerateTool } from "./tools/video-generate.js";
import { createXSearchTool } from "./tools/x-search.js";
import { DEFAULT_PROMPT_CACHE_TTL } from "./translate/anthropic.js";
import type { HostPathMapper } from "./translate/resolved.js";
import type { HostSessionQuery } from "./usage/host-events.js";
import { PreTracking } from "./usage/pre-tracking.js";
import { UsageService } from "./usage/service.js";
import {
	observeUsageFetchers,
	type SnapshotObserver,
	type UsageFetchers,
} from "./usage/snapshot-hook.js";
import { createUsageHistoryController } from "./usage/usage-rpc.js";
import { WindowStore } from "./usage/window-store.js";

export { SubscriptionsAuthController } from "./auth/controller.js";
export type { ProviderStatus } from "./auth/rpc.js";
export type {
	AntigravitySession,
	ClaudeSession,
	CodexSession,
	CopilotSession,
	GrokSession,
} from "./auth/store.js";
export { Config, DEFAULT_STREAM_IDLE_TIMEOUT_MS, name } from "./config.js";
export type { ProviderId } from "./core/provider-id.js";
export type { RateLimitConfig, RateLimitWait } from "./core/rate-limit.js";
export type { ProviderUsage, UsageWindow } from "./core/usage-types.js";
export type { ModelEntry } from "./providers/base/models.js";
export { presentedVersion } from "./providers/base/presented-version.js";
export type {
	AccountPreferences,
	ProviderPreferences,
} from "./settings/provider-settings.js";

/** Bound on one pool quota poll — member selection must not hang on a usage endpoint. */
const POOL_USAGE_TIMEOUT_MS = DISCOVERY_TIMEOUT_MS;

export const inject = ["llm"];

export function apply(ctx: Context, config: Config): void {
	const previousAttemptTimeout = ensureConnectAttemptTimeout();
	ctx.effect(
		() => () => {
			restoreConnectAttemptTimeout(previousAttemptTimeout);
		},
		"dsh-plugin-subscriptions: connect attempt timeout",
	);
	const preferences = new ProviderSettingsStore();
	const codexVersion = new CodexClientVersionCache();
	const claudeVersion = new ClaudeCliVersionCache();
	const providers = [...new Set(config.providers ?? [...PROVIDER_IDS])];
	const streamIdleTimeoutMs =
		config.streamIdleTimeoutMs ?? DEFAULT_STREAM_IDLE_TIMEOUT_MS;
	if (!Number.isFinite(streamIdleTimeoutMs) || streamIdleTimeoutMs <= 0) {
		throw new Error(
			`${name}: streamIdleTimeoutMs must be a positive finite number`,
		);
	}
	// The schema rejects anything else in the settings UI, but `apply` is also
	// called with a plain object (tests, `--patch` overlays), so check here too.
	const claudePromptCacheTtl =
		config.claudePromptCacheTtl ?? DEFAULT_PROMPT_CACHE_TTL;
	if (claudePromptCacheTtl !== "5m" && claudePromptCacheTtl !== "1h") {
		throw new Error(`${name}: claudePromptCacheTtl must be '5m' or '1h'`);
	}
	const claudeDeferTools = config.claudeDeferTools ?? [];
	if (
		!Array.isArray(claudeDeferTools) ||
		claudeDeferTools.some(
			(pattern) =>
				typeof pattern !== "string" ||
				pattern.length === 0 ||
				pattern !== pattern.trim(),
		)
	) {
		// A pattern with surrounding whitespace would silently match nothing, so it is rejected rather than trimmed.
		throw new Error(
			`${name}: claudeDeferTools must be an array of non-empty strings without surrounding whitespace`,
		);
	}
	const rateLimit = resolveRateLimitWait(
		config.rateLimit,
		`${name}: rateLimit`,
	);
	const catalog = resolveCatalog(config.models);
	// A non-empty configured catalog is an explicit override: it wins over live
	// discovery entirely (schemastery injects [] for omitted arrays, so only a
	// non-empty list counts as configured).
	const overridden = new Set<ProviderId>(
		PROVIDER_IDS.filter(
			(provider) => (config.models?.[provider]?.length ?? 0) > 0,
		),
	);
	const flows = new OAuthFlowManager();
	const deviceFlows = new DeviceFlowManager();
	const onWarn = (message: string): void => {
		ctx.logger.warn(`dsh-plugin-subscriptions: ${message}`);
	};
	const resolveAttachments = (): AttachmentStore | undefined =>
		ctx.get("attachments") as AttachmentStore | undefined;
	const resolveHostPathMapper = (): HostPathMapper | undefined => {
		const fs = ctx.get("fs") as
			| { processPathFromHostPath?: HostPathMapper }
			| undefined;
		const map = fs?.processPathFromHostPath;
		return typeof map === "function"
			? (hostPath) => map.call(fs, hostPath)
			: undefined;
	};
	const handles = new Map<string, AdapterRegistrationHandle>();
	const adapters = new Map<ProviderId, AccountAwareAdapter>();
	const accountTokens = new Map<
		ProviderId,
		AccountTokenManager<StoredSession>
	>();
	let poolHealth: PoolHealthRegistry | undefined;
	let poolUsage: PoolUsageTracker | undefined;
	let poolAdapter: PoolAdapter | undefined;
	const imagePool = new ImageAccountPool({
		enabled:
			config.pool?.enabled !== false &&
			(config.pool?.autoAccounts ?? config.pool?.autoFamilies ?? true),
		onWarn,
	});
	const catalogChanged = (): void => {
		poolAdapter?.invalidate();
		for (const [route, handle] of handles) {
			handle.replace([route]);
		}
	};
	const authChanged = (provider: ProviderId, account?: string): void => {
		if (provider === "codex" || provider === "grok") {
			imagePool.clear(provider, account);
		}
		if (provider === "copilot") {
			copilotAdapter?.clearReplayState();
		}
		adapters.get(provider)?.clearAccountCatalog(account);
		poolHealth?.clear(provider, account);
		poolUsage?.invalidate(provider, account);
		poolAdapter?.invalidate();
		for (const [route, handle] of handles) {
			handle.replace([route]);
		}
	};
	void loadModelDefaults();
	let codexTokens: AccountTokenManager<CodexSession> | undefined;
	let claudeTokens: AccountTokenManager<ClaudeSession> | undefined;
	let grokTokens: AccountTokenManager<GrokSession> | undefined;
	const usageFetchers: UsageFetchers = {};
	const modelSpeeds = new ModelSpeeds();
	const speedBySession = new Map<string, SpeedTier>();
	const speedBySessionModel = new Map<string, Map<string, SpeedTier>>();
	const selectedSpeed = (sessionId: string, model?: string): SpeedTier => {
		if (model !== undefined) {
			model = parseAccountModelId(model)?.model ?? model;
		}
		const explicit =
			(model === undefined
				? undefined
				: speedBySessionModel.get(sessionId)?.get(model)) ??
			speedBySession.get(sessionId);
		if (explicit !== undefined) {
			return explicit;
		}
		const agent = ctx
			.get("agents")
			?.get(sessionId as NonNullable<GenerateOptions["sessionId"]>);
		if (model !== undefined && agent?.session.header.origin === "subagent") {
			return preferences.subagentSpeed(
				parseAccountModelId(model)?.model ?? model,
			);
		}
		return model === undefined
			? "standard"
			: (modelSpeeds.get(model) ?? "standard");
	};
	let codexAdapter: CodexAdapter | undefined;
	let grokAdapter: GrokAdapter | undefined;
	let copilotAdapter: CopilotAdapter | undefined;
	const memberAdapters = new Map<ProviderId, AccountAwareAdapter>();
	const usageStore = new WindowStore({ onWarn });
	ctx.effect(
		() => () => usageStore.dispose(),
		"dsh-plugin-subscriptions: usage window store",
	);
	const preTracking = new PreTracking({
		onWarn,
		trackingStartedAt: async () => {
			await usageStore.ready;
			return usageStore.trackingStartedAt;
		},
	});
	ctx.inject(["sessionQuery", "sessionPersistence"], (queryCtx) => {
		queryCtx.effect(
			() =>
				preTracking.attach(queryCtx.get("sessionQuery") as HostSessionQuery),
			"dsh-plugin-subscriptions: earlier usage history scan",
		);
	});
	const usageService = new UsageService({ store: usageStore, preTracking });
	ctx.effect(
		() => () => {
			usageService.dispose();
		},
		"dsh-plugin-subscriptions: usage service",
	);
	const onRequestEnd = (end: RequestEnd): void => {
		usageStore.recordRequest(end);
	};
	const register = (
		provider: ProviderId,
		adapter: AccountAwareAdapter,
	): AdapterRegistrationHandle => {
		const route = new AccountPreferencesAdapter({
			provider,
			adapter,
			settings: preferences,
			pool: () => poolAdapter,
			onRequestEnd,
			enabled: () => preferences.providerEnabled(provider),
			accounts: async () =>
				((await accountTokens.get(provider)?.list()) ?? []).map(
					({ key, session }) => ({
						key,
						label: accountOf(provider, session) ?? key,
					}),
				),
		});
		memberAdapters.set(provider, route.poolMember());
		return ctx.llm.registerAdapter([provider], route);
	};
	for (const provider of providers) {
		switch (provider) {
			case "codex": {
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
				codexTokens = tokens;
				accountTokens.set(
					"codex",
					tokens as AccountTokenManager<StoredSession>,
				);
				usageFetchers.codex = async (account, signal) => {
					const session = await tokens.session(account);
					const usage = await fetchCodexUsage(session, proxiedFetch, signal);
					try {
						const resetCredits = await fetchCodexResetCredits(
							session,
							proxiedFetch,
							signal,
						);
						return { ...usage, resetCredits };
					} catch (error) {
						// Reset credits are an optional private endpoint; preserve ordinary usage.
						const message =
							error instanceof Error ? error.message : String(error);
						return { ...usage, resetCreditsError: message };
					}
				};
				let adapter!: CodexAdapter;
				adapter = new CodexAdapter({
					...(config.codexClientVersion === undefined
						? {}
						: { clientVersion: config.codexClientVersion }),
					resolveClientVersion: () => codexVersion.resolve(),
					models: catalog.codex,
					streamIdleTimeoutMs,
					rateLimit,
					tokens,
					discovery: !overridden.has("codex"),
					onWarn,
					resolveAttachments,
					catalogStore: catalogStore("codex"),
					onCatalogChanged: catalogChanged,
					accountCatalogStore: (account) =>
						accountCatalogStore("codex", account),
					defaultEffortOf: (model: string) => defaultEffortOf("codex", model),
					contextWindowOf: (model) => preferences.contextWindow("codex", model),
					defaultContextWindow: () => preferences.get("codex").contextWindow,
					defaultMaxTokens: () => preferences.get("codex").defaultMaxTokens,
					pool: () => poolAdapter,
					speedFor: (
						sessionId: string | undefined,
						model: string,
					): boolean | Promise<boolean> =>
						sessionId !== undefined &&
						selectedSpeed(sessionId, model) === "fast" &&
						adapter.supportsFastTier(model),
				});
				codexAdapter = adapter;
				adapters.set("codex", adapter);
				handles.set("codex", register("codex", adapter));
				break;
			}
			case "claude": {
				const tokens = new AccountTokenManager<ClaudeSession>({
					provider: "claude",
					displayName: "Claude (Subscription)",
					makeOptions: () => ({
						preemptMs: CLAUDE_PREEMPT_MS,
						refresh: (session) =>
							session.keychainBound === true
								? refreshClaudeSynced(session, refreshClaude)
								: refreshClaude(session),
						isPermanent: isClaudePermanentRefreshError,
					}),
					onAccountRemoved: (account) => {
						authChanged("claude", account);
					},
				});
				claudeTokens = tokens;
				accountTokens.set(
					"claude",
					tokens as AccountTokenManager<StoredSession>,
				);
				usageFetchers.claude = async (account, signal) =>
					fetchClaudeUsage(
						await tokens.session(account),
						proxiedFetch,
						signal,
						() => claudeVersion.resolve(),
					);
				const adapter = new ClaudeAdapter({
					models: catalog.claude,
					streamIdleTimeoutMs,
					rateLimit,
					tokens,
					discovery: !overridden.has("claude"),
					onWarn,
					resolveAttachments,
					resolveHostPathMapper,
					catalogStore: catalogStore("claude"),
					onCatalogChanged: catalogChanged,
					accountCatalogStore: (account) =>
						accountCatalogStore("claude", account),
					defaultEffortOf: (model: string) => defaultEffortOf("claude", model),
					resolveCliVersion: () => claudeVersion.resolve(),
					promptCacheTtl: claudePromptCacheTtl,
					promptCacheTtlOverride: () => preferences.promptCacheTtl(),
					deferToolPatterns: () => claudeDeferTools,
					pool: () => poolAdapter,
				});
				adapters.set("claude", adapter);
				handles.set("claude", register("claude", adapter));
				break;
			}
			case "grok": {
				const tokens = new AccountTokenManager<GrokSession>({
					provider: "grok",
					displayName: "Grok (Subscription)",
					makeOptions: () => ({
						preemptMs: GROK_PREEMPT_MS,
						refresh: refreshGrok,
						isPermanent: isGrokPermanentRefreshError,
					}),
					onAccountRemoved: (account) => {
						authChanged("grok", account);
					},
				});
				grokTokens = tokens;
				accountTokens.set("grok", tokens as AccountTokenManager<StoredSession>);
				usageFetchers.grok = async (account, signal) =>
					fetchGrokUsage(await tokens.session(account), proxiedFetch, signal);
				const adapter = new GrokAdapter({
					models: catalog.grok,
					streamIdleTimeoutMs,
					rateLimit,
					tokens,
					discovery: !overridden.has("grok"),
					onWarn,
					resolveAttachments,
					// Durable catalog: capability metadata (reasoning efforts) survives
					// restarts, so a resumed session's selected effort keeps resolving.
					catalogStore: catalogStore("grok"),
					onCatalogChanged: catalogChanged,
					accountCatalogStore: (account) =>
						accountCatalogStore("grok", account),
					defaultEffortOf: (model: string) => defaultEffortOf("grok", model),
					// Catalog-driven context tiers (issue #149): the Settings page
					// offers the window list and the adapter caps the request here.
					contextWindowOf: (model) => preferences.contextWindow("grok", model),
					pool: () => poolAdapter,
				});
				grokAdapter = adapter;
				adapters.set("grok", adapter);
				handles.set("grok", register("grok", adapter));
				break;
			}
			case "copilot": {
				const tokens = new AccountTokenManager<CopilotSession>({
					provider: "copilot",
					displayName: "GitHub Copilot",
					makeOptions: () => ({
						preemptMs: COPILOT_PREEMPT_MS,
						refresh: refreshCopilot,
						isPermanent: isCopilotPermanentRefreshError,
					}),
					onAccountRemoved: (account) => {
						authChanged("copilot", account);
					},
				});
				accountTokens.set(
					"copilot",
					tokens as AccountTokenManager<StoredSession>,
				);
				copilotAdapter = new CopilotAdapter({
					models: catalog.copilot,
					streamIdleTimeoutMs,
					rateLimit,
					tokens,
					discovery: !overridden.has("copilot"),
					onWarn,
					resolveAttachments,
					// Durable catalog: capability metadata (per-model vision support,
					// context windows) survives restarts and network failures.
					catalogStore: catalogStore("copilot"),
					onCatalogChanged: catalogChanged,
					accountCatalogStore: (account) =>
						accountCatalogStore("copilot", account),
					defaultEffortOf: (model: string) => defaultEffortOf("copilot", model),
					pool: () => poolAdapter,
				});
				adapters.set("copilot", copilotAdapter);
				handles.set("copilot", register("copilot", copilotAdapter));
				break;
			}
			case "antigravity": {
				const tokens = new AccountTokenManager<AntigravitySession>({
					provider: "antigravity",
					displayName: "Google Antigravity",
					makeOptions: () => ({
						preemptMs: ANTIGRAVITY_PREEMPT_MS,
						refresh: (session) =>
							refreshAntigravity(
								session,
								resolveAntigravityOAuthConfig(config.antigravity),
							),
						isPermanent: isAntigravityPermanentRefreshError,
					}),
					onAccountRemoved: (account) => {
						authChanged("antigravity", account);
					},
				});
				accountTokens.set(
					"antigravity",
					tokens as AccountTokenManager<StoredSession>,
				);
				usageFetchers.antigravity = async (account, signal) =>
					fetchAntigravityUsage(
						await tokens.session(account),
						config.antigravity,
						proxiedFetch,
						signal,
					);
				const adapter = new AntigravityAdapter({
					models: catalog.antigravity,
					streamIdleTimeoutMs,
					rateLimit,
					tokens,
					discovery: !overridden.has("antigravity"),
					...(config.antigravity === undefined
						? {}
						: { runtime: config.antigravity }),
					onWarn,
					resolveAttachments,
					catalogStore: catalogStore("antigravity"),
					onCatalogChanged: catalogChanged,
					accountCatalogStore: (account) =>
						accountCatalogStore("antigravity", account),
					defaultEffortOf: (model) => defaultEffortOf("antigravity", model),
					pool: () => poolAdapter,
				});
				adapters.set("antigravity", adapter);
				handles.set("antigravity", register("antigravity", adapter));
				break;
			}
		}
	}

	const trackUsage: SnapshotObserver = (provider, account, snapshot, at) => {
		try {
			usageStore.observe(provider, account, snapshot, at);
		} catch {
			onWarn(`Could not track the ${provider} quota window`);
		}
	};
	observeUsageFetchers(usageFetchers, trackUsage);

	// Same-subscription account pools: a catalog model with ≥2 accounts of
	// that provider is served through the pool (same id, same picker group).
	// Configured tiers are extra picker rows. Built whenever enabled; a
	// provider with fewer than two accounts simply has nothing to pool.
	const poolConfig = config.pool;
	const autoAccounts =
		poolConfig?.autoAccounts ?? poolConfig?.autoFamilies ?? true;
	if (poolConfig?.enabled !== false && adapters.size >= 1) {
		// Every poll gets a hard timeout: a cold usage cache AWAITS the first
		// fetch during member selection, and a hanging usage endpoint must
		// degrade the strategy (zero urgency), not stall the user's request.
		// Copilot has no usage endpoint, so its accounts resolve no fetcher and
		// score zero urgency — the natural last resort.
		const rawFetcherFor = (
			provider: ProviderId,
			account: string,
		): (() => Promise<ProviderUsage>) | undefined => {
			switch (provider) {
				case "codex": {
					// Settings reads the pool cache too: use the complete usage fetcher
					// so reset credits (and optional lookup errors) survive this path.
					const fetcher = usageFetchers.codex;
					return fetcher === undefined
						? undefined
						: () =>
								fetcher(account, AbortSignal.timeout(POOL_USAGE_TIMEOUT_MS));
				}
				case "claude": {
					const tokens = claudeTokens;
					return tokens === undefined
						? undefined
						: async () =>
								fetchClaudeUsage(
									await tokens.session(account),
									proxiedFetch,
									AbortSignal.timeout(POOL_USAGE_TIMEOUT_MS),
									() => claudeVersion.resolve(),
								);
				}
				case "grok": {
					const tokens = grokTokens;
					return tokens === undefined
						? undefined
						: async () =>
								fetchGrokUsage(
									await tokens.session(account),
									proxiedFetch,
									AbortSignal.timeout(POOL_USAGE_TIMEOUT_MS),
								);
				}
				case "antigravity": {
					const tokens = accountTokens.get("antigravity");
					return tokens === undefined
						? undefined
						: async () =>
								fetchAntigravityUsage(
									(await tokens.session(account)) as AntigravitySession,
									config.antigravity,
									proxiedFetch,
									AbortSignal.timeout(POOL_USAGE_TIMEOUT_MS),
								);
				}
				case "copilot":
					return undefined;
			}
		};
		// Codex already goes through the observed fetcher table. The other pool
		// fetchers keep their existing timeout/lookup behavior and report here.
		const fetcherFor = (
			provider: ProviderId,
			account: string,
		): (() => Promise<ProviderUsage>) | undefined => {
			const fetch = rawFetcherFor(provider, account);
			if (fetch === undefined || provider === "codex") {
				return fetch;
			}
			return async () => {
				const snapshot = await fetch();
				trackUsage(provider, account, snapshot, Date.now());
				return snapshot;
			};
		};
		poolHealth = new PoolHealthRegistry();
		poolUsage = new PoolUsageTracker(fetcherFor);
		const families = async (): Promise<Map<string, PoolDefinition>> => {
			const pools = new Map<string, PoolDefinition>();
			if (autoAccounts) {
				// Discover each account's catalog separately: a model only pools the
				// accounts that actually list it (Plus is not asked to serve Pro-only
				// models). A hang or discovery failure sits that account out.
				const sources: Parameters<typeof buildAccountPools>[0] = {};
				await Promise.all(
					[...adapters].map(async ([provider, adapter]) => {
						try {
							if (!preferences.providerEnabled(provider)) {
								return;
							}
							const accounts = (
								(await accountTokens.get(provider)?.list()) ?? []
							).map((entry) => entry.key);
							if (accounts.length === 0) {
								return;
							}
							const catalogs = (
								await Promise.all(
									accounts.map(async (account) => {
										const models = await withTimeout(
											(signal) =>
												adapter.listOwnModels(provider, account, signal, true),
											POOL_USAGE_TIMEOUT_MS,
										);
										const settings = preferences.get(provider).accounts;
										const policy =
											settings && Object.hasOwn(settings, account)
												? settings[account]
												: undefined;
										return models === undefined
											? undefined
											: {
													account,
													models: models.filter((model) =>
														accountAllowsPool(
															policy,
															model.id,
															provider,
															models,
														),
													),
												};
									}),
								)
							).filter((entry) => entry !== undefined);
							if (catalogs.length > 0) {
								sources[provider] = { catalogs };
							}
						} catch {
							// Discovery failures are already reported by the owning adapter.
						}
					}),
				);
				for (const [key, definition] of buildAccountPools(sources)) {
					pools.set(key, definition);
				}
			}
			for (const [id, members] of Object.entries(poolConfig?.families ?? {})) {
				const [first] = members;
				if (first === undefined) {
					continue;
				}
				const owner = first.provider;
				const kept = members.filter((member) => member.provider === owner);
				if (kept.length < members.length) {
					onWarn(
						`pool "${id}": cross-provider members are ignored; only ${owner} accounts are pooled`,
					);
				}
				pools.set(poolKey(owner, id), { members: kept });
			}
			return pools;
		};
		poolAdapter = new PoolAdapter({
			adapters: Object.fromEntries(memberAdapters),
			health: poolHealth,
			usage: poolUsage,
			strategy: poolConfig?.strategy ?? "quota_aware",
			switchMargin: poolConfig?.switchMargin ?? 2,
			defaultAccount: (provider) =>
				accountTokens.get(provider)?.defaultAccount() ??
				Promise.resolve(undefined),
			resolveAccount: (provider, account) =>
				accountTokens.get(provider)?.resolveAccount(account) ??
				Promise.resolve(account),
			families,
			tiers: poolConfig?.tiers ?? {},
			onWarn,
			onRequestEnd,
		});
	}

	// Keep the full catalog for the editor and routing; filter only picker enumeration.
	const fullCatalogs = new Map<
		ProviderId,
		(provider: string) => Promise<readonly LlmModelInfo[]>
	>();
	for (const [provider, adapter] of adapters) {
		const list = adapter.listModels.bind(adapter);
		fullCatalogs.set(provider, list);
		adapter.listModels = async (route) =>
			(await list(route)).filter((model) =>
				preferences.visible(provider, model.id),
			);
	}

	async function poolTierIds(
		provider: ProviderId,
	): Promise<ReadonlySet<string>> {
		let tierIds: ReadonlySet<string> = new Set();
		try {
			const tiers = await poolAdapter?.modelsForProvider(provider);
			if (tiers !== undefined) {
				tierIds = new Set(tiers.map((tier) => tier.id));
			}
		} catch {
			// A pool that cannot enumerate leaves every row listed; the worst
			// case is the pre-existing behaviour, not a missing card.
		}
		return tierIds;
	}

	const speed: SpeedController = {
		async speed(sessionId, model) {
			const fastModels = (await codexAdapter?.fastCapableModels()) ?? [];
			const accountPreferences = preferences.get("codex").accounts;
			for (const { key } of (await codexTokens?.list()) ?? []) {
				if (
					!accountPreferences ||
					!Object.hasOwn(accountPreferences, key) ||
					accountPreferences[key]?.independentEntry !== true
				) {
					continue;
				}
				for (const model of fastModels) {
					if (parseAccountModelId(model)) {
						continue;
					}
					if (await codexAdapter?.supportsFastTier(model, key)) {
						fastModels.push(accountModelId(key, model));
					}
				}
			}
			return {
				tier:
					model !== undefined && !fastModels.includes(model)
						? "standard"
						: selectedSpeed(sessionId, model),
				fastModels,
			};
		},
		async setSpeed(sessionId, tier, model) {
			if (model === undefined) {
				speedBySession.set(sessionId, tier);
				return;
			}
			model = parseAccountModelId(model)?.model ?? model;
			await modelSpeeds.set(model, tier);
			const choices =
				speedBySessionModel.get(sessionId) ?? new Map<string, SpeedTier>();
			choices.set(model, tier);
			speedBySessionModel.set(sessionId, choices);
		},
	};
	// Per-model default effort overrides (the Settings page's model pickers).
	// The catalog re-reads the live model info per model — same source as the
	// session model picker, so the offered effort levels match the picker
	// exactly, and the configured default merges in through the adapters.
	const modelDefaults: ModelDefaultsController = {
		async catalog(force = false): Promise<ModelDefaultsCatalog[]> {
			if (force) {
				codexVersion.invalidate();
				claudeVersion.invalidate();
				// This is not an auth transition: retain health, usage and Copilot
				// reasoning replay, but bypass every account's discovery cache.
				for (const adapter of adapters.values()) {
					adapter.clearAccountCatalog();
				}
				poolAdapter?.invalidate();
				for (const [route, handle] of handles) {
					handle.replace([route]);
				}
			}
			const visible = new Set(
				(await ctx.llm.listProviders()).map((provider) => provider.id),
			);
			const catalog: ModelDefaultsCatalog[] = [];
			for (const provider of PROVIDER_IDS) {
				if (!visible.has(provider)) {
					continue;
				}
				let models: readonly { id: string; name: string }[] = [];
				try {
					models = await ctx.llm.listModels(provider);
				} catch {
					continue; // provider unregistered or catalog unavailable; leave it out
				}
				// Configured tier rows resolve through the pool, which intersects its
				// members' own capabilities and never consults defaultEffortOf for the
				// tier id — an override on one would save cleanly and do nothing. Leave
				// them out rather than offer a control that cannot take effect.
				const tierIds = await poolTierIds(provider);
				const views: ModelDefaultView[] = [];
				for (const model of models) {
					if (tierIds.has(model.id) || parseAccountModelId(model.id)) {
						continue;
					}
					let info: LlmResolvedModelInfo | undefined;
					try {
						info = await ctx.llm.resolveModelInfo(provider, model.id);
					} catch {
						continue; // one broken entry must not hide the rest
					}
					if (info === undefined) {
						continue;
					}
					// `defaultEffortOf` rather than a bare index: model ids are catalog
					// data, and an id like `toString` would otherwise inherit a function.
					const override = defaultEffortOf(provider, model.id);
					views.push({
						id: model.id,
						name: model.name,
						efforts:
							info.reasoning?.efforts.map((effort) => ({
								id: effort.id,
								name: effort.name,
							})) ?? [],
						...(override === undefined ? {} : { configured: override }),
					});
				}
				catalog.push({ provider, models: views });
			}
			return catalog;
		},
		async set(provider, model, effort) {
			// Garbage in, garbage out: accept only levels the model's own catalog
			// actually advertises (clearing with `undefined` always passes). A value
			// from elsewhere — a hand-edited store file — would otherwise ride on
			// every request and 400. An unknown effort fails the save instead of
			// silently saving something unusable.
			if (effort !== undefined) {
				let info: LlmResolvedModelInfo | undefined;
				try {
					info = await ctx.llm.resolveModelInfo(provider, model);
				} catch {
					// Fall through when the catalog is unavailable: rejecting the save
					// here would make every write fail during an outage.
				}
				const offered = info?.reasoning?.efforts ?? [];
				if (
					offered.length > 0 &&
					!offered.some((entry) => entry.id === effort)
				) {
					throw new BadRequest(
						`model ${model} does not advertise a "${effort}" reasoning effort`,
					);
				}
			}
			await setDefaultEffort(provider, model, effort);
			// Re-announce the route so the model picker re-queries `listModels` and
			// reflects the new default immediately (same path as auth changes).
			handles.get(provider)?.replace([provider]);
		},
	};
	const resetRedemption = new ResetRedemption(
		async (account, signal) => {
			if (!usageFetchers.codex) {
				throw new BadRequest("Codex unavailable");
			}
			return usageFetchers.codex(account, signal);
		},
		async (account, creditId, requestId, signal) => {
			if (!codexTokens) {
				throw new BadRequest("Codex unavailable");
			}
			await consumeCodexResetCredit(
				await codexTokens.session(account),
				creditId,
				requestId,
				proxiedFetch,
				signal,
			);
		},
		(account) => poolUsage?.invalidate("codex", account),
		(account, at) => {
			usageStore.redeem("codex", account, at);
		},
	);
	registerAuthRpc(
		ctx,
		new SubscriptionsAuthController(
			flows,
			deviceFlows,
			authChanged,
			resolveAttachments,
			usageFetchers,
			undefined,
			poolUsage,
			config.antigravity,
			{
				...(providers.includes("codex")
					? {
							codex:
								config.codexClientVersion === undefined
									? presentedVersion(codexVersion)
									: async () => ({
											version: config.codexClientVersion!,
											source: "config" as const,
										}),
						}
					: {}),
				...(providers.includes("claude")
					? { claude: presentedVersion(claudeVersion) }
					: {}),
			},
			resetRedemption,
			(provider, account) => poolHealth?.clear(provider, account),
			(provider) => preferences.providerEnabled(provider),
		),
		speed,
		{
			get: () => proxyGetConfig(),
			set: (input) => proxySetConfig(input),
			test: (payload) => proxyTestConnection(payload.url, payload.proxy),
		},
		modelDefaults,
		{
			displayName: (provider) => preferences.get(provider).displayName,
			visibleModels: (provider) => preferences.get(provider).visibleModels,
			enabled: (provider) => preferences.providerEnabled(provider),
			async setEnabled(provider, enabled) {
				if (provider !== "antigravity") {
					throw new BadRequest(
						"Only Antigravity supports toggling enabled state",
					);
				}
				if (!adapters.has(provider)) {
					throw new BadRequest(`provider ${provider} is not configured`);
				}
				await preferences.setProviderEnabled(provider, enabled);
				if (!enabled) {
					flows.pending(provider)?.cancel();
				}
				poolAdapter?.invalidate();
				for (const [route, handle] of handles) {
					handle.replace([route]);
				}
			},
			async get(provider, force) {
				await loadModelDefaults();
				const adapter = adapters.get(provider);
				if (!adapter) {
					throw new BadRequest(`provider ${provider} is not configured`);
				}
				if (!preferences.providerEnabled(provider)) {
					throw new BadRequest(
						`provider ${provider} is disabled; enable it manually in Settings > Subscriptions first`,
					);
				}
				if (force) {
					if (provider === "codex") {
						codexVersion.invalidate();
					}
					if (provider === "claude") {
						claudeVersion.invalidate();
					}
					adapter.clearAccountCatalog();
					poolAdapter?.invalidate();
				}
				const listFull = fullCatalogs.get(provider);
				if (listFull === undefined) {
					throw new BadRequest(`provider ${provider} is not configured`);
				}
				const models = await listFull(provider);
				// Enumerate each account once, with the same bounds used by pool discovery.
				const accounts = (await accountTokens.get(provider)?.list()) ?? [];
				const accountCatalogs = await Promise.all(
					accounts.map(async (account) => ({
						account: account.key,
						models: await withTimeout(
							(signal) =>
								adapter.listOwnModels(provider, account.key, signal, !force),
							DISCOVERY_TIMEOUT_MS,
						).catch(() => undefined),
					})),
				);
				const tierIds = await poolTierIds(provider);
				const fastModels = new Set(
					provider === "codex"
						? ((await codexAdapter?.fastCapableModels()) ?? [])
						: [],
				);
				const rows = await Promise.all(
					models.map(async (model) => {
						const contexts: { default: number; max: number }[] = [];
						if (provider === "codex" && codexAdapter) {
							for (const account of accountCatalogs) {
								if (account.models?.some((entry) => entry.id === model.id)) {
									const limits = await withTimeout(
										() => codexAdapter.contextLimits(model.id, account.account),
										DISCOVERY_TIMEOUT_MS,
									).catch(() => undefined);
									if (limits) {
										contexts.push(limits);
									}
								}
							}
						}
						const grokContexts: {
							default: number;
							max: number;
							options?: number[];
						}[] = [];
						if (provider === "grok" && grokAdapter) {
							for (const account of accountCatalogs) {
								if (account.models?.some((entry) => entry.id === model.id)) {
									const limits = await withTimeout(
										() => grokAdapter.contextLimits(model.id, account.account),
										DISCOVERY_TIMEOUT_MS,
									).catch(() => undefined);
									if (limits) {
										grokContexts.push(limits);
									}
								}
							}
						}
						const grokLimits = (() => {
							const [firstContext] = grokContexts;
							if (firstContext === undefined) {
								return undefined;
							}
							const defaultWindow = Math.min(
								...grokContexts.map((entry) => entry.default),
							);
							const maxWindow = Math.min(
								...grokContexts.map((entry) => entry.max),
							);
							const optionSets = grokContexts.map(
								(entry) => new Set(entry.options ?? [entry.default]),
							);
							const commonOptions = [
								...new Set(firstContext.options ?? [firstContext.default]),
							]
								.filter(
									(option) =>
										option <= maxWindow &&
										optionSets.every((set) => set.has(option)),
								)
								.sort((left, right) => left - right);
							return {
								default: defaultWindow,
								max: maxWindow,
								...(commonOptions.length > 1 ? { options: commonOptions } : {}),
							};
						})();
						// A model with unavailable capabilities can still be hidden or restored.
						const info = await withTimeout(
							() => adapter.resolveModel(provider, model.id),
							DISCOVERY_TIMEOUT_MS,
						).catch(() => undefined);
						return {
							id: model.id,
							name: model.name,
							contextWindow: info?.context?.contextWindow,
							efforts: tierIds.has(model.id)
								? []
								: (info?.reasoning?.efforts.map(({ id, name }) => ({
										id,
										name,
									})) ?? []),
							configured: defaultEffortOf(provider, model.id),
							...(provider === "codex"
								? {
										fastTier:
											!tierIds.has(model.id) && fastModels.has(model.id),
									}
								: {}),
							...(contexts.length
								? {
										defaultContextWindow: Math.min(
											...contexts.map((entry) => entry.default),
										),
										maxContextWindow: Math.min(
											...contexts.map((entry) => entry.max),
										),
									}
								: {}),
							...(grokLimits === undefined
								? {}
								: {
										defaultContextWindow: grokLimits.default,
										maxContextWindow: grokLimits.max,
										...(grokLimits.options === undefined
											? {}
											: { contextWindowOptions: grokLimits.options }),
									}),
						};
					}),
				);
				// Announce forced refresh only after the replacement catalog is ready.
				if (force) {
					handles.get(provider)?.replace([provider]);
				}
				return {
					provider,
					settings: preferences.get(provider),
					models: rows,
					tools: PROVIDER_TOOLS[provider],
					// The config value the "follow config" choice resolves to, for the Settings page to label it.
					...(provider === "claude"
						? { promptCacheTtlDefault: claudePromptCacheTtl }
						: {}),
					accounts: accounts.map(({ key, session }) => {
						const catalog = accountCatalogs.find(
							(entry) => entry.account === key,
						)?.models;
						return {
							key,
							label: accountOf(provider, session) ?? key,
							models: (catalog ?? []).map(({ id, name }) => ({ id, name })),
							...(catalog === undefined ? { unavailable: true } : {}),
						};
					}),
				};
			},
			async set(provider, settings) {
				if (!adapters.has(provider)) {
					throw new BadRequest(`provider ${provider} is not configured`);
				}
				let validated;
				try {
					validated = validatePreferences(provider, settings);
				} catch (error) {
					throw new BadRequest(
						error instanceof Error ? error.message : String(error),
					);
				}
				const next =
					provider === "antigravity" &&
					preferences.providerEnabled("antigravity") &&
					typeof settings === "object" &&
					settings !== null &&
					!Object.hasOwn(settings, "enabled")
						? { ...validated, enabled: true }
						: validated;
				await preferences.set(provider, next);
				poolAdapter?.invalidate();
				for (const [route, handle] of handles) {
					handle.replace([route]);
				}
			},
		},
		createUsageHistoryController(
			usageService,
			// The auth store's list (default first), as the card shows it; reading it refreshes no token.
			async (provider) =>
				(await listAccounts(provider)).map(({ key, session }) => {
					const label = accountOf(provider, session);
					return label === undefined ? { key } : { key, label };
				}),
		),
	);

	// OpenCode-style cadence: a startup check (five-minute cache freshness),
	// then one hour between completed runs. Picker reads never schedule refreshes.
	ctx.effect(
		() =>
			startCatalogRefresh(
				async (signal) => {
					await Promise.all(
						[...adapters].map(async ([provider, adapter]) => {
							if (
								signal.aborted ||
								overridden.has(provider) ||
								!preferences.providerEnabled(provider)
							) {
								return;
							}
							// Account unions bound each discovery and omit logged-out accounts.
							await adapter.listOwnModels(provider, undefined, signal);
						}),
					);
				},
				() =>
					onWarn(
						"background model catalog refresh failed; next automatic attempt is in one hour",
					),
			),
		"dsh-plugin-subscriptions: hourly model catalog refresh",
	);

	if (claudeTokens !== undefined) {
		const tokens = claudeTokens;
		const syncTimer = setInterval(() => {
			void tokens.list().then(
				(accounts) => {
					for (const { key, session } of accounts) {
						if (session.keychainBound !== true) {
							continue;
						}
						tokens.session(key).catch(() => {
							// Best-effort: TokenManager already surfaces failures via onRemoved.
						});
					}
				},
				() => undefined,
			);
		}, 5 * 60_000);
		ctx.effect(
			() => () => {
				clearInterval(syncTimer);
			},
			"dsh-plugin-subscriptions: claude background sync timer",
		);
	}

	if (codexTokens !== undefined) {
		const tokens = codexTokens;
		ctx.inject(["web"], (webCtx) => {
			webCtx.web.registerSearchProvider(
				new CodexWebSearchProvider({
					tokens,
					enabled: () => preferences.toolEnabled("codex", "web_search"),
					fetchFn: proxiedFetch,
				}),
			);
		});
	}

	ctx.inject(["tools"], (toolsCtx) => {
		const registeredNames = new Map<string, string>();
		if (grokTokens !== undefined) {
			for (const definition of [
				createXSearchTool({ tokens: grokTokens }),
				createVideoGenerateTool({ tokens: grokTokens }),
			]) {
				const result = registerWithAlias(toolsCtx.tools, definition);
				if (result !== undefined) {
					registeredNames.set(definition.name, result.name);
				}
			}
		}
		if (codexTokens !== undefined || grokTokens !== undefined) {
			const result = registerWithAlias(
				toolsCtx.tools,
				createImageGenerateTool({
					imagePool,
					...(codexTokens === undefined ? {} : { codexTokens }),
					...(grokTokens === undefined ? {} : { grokTokens }),
					resolveAttachments,
					resolveLlm: () => ctx.get("llm"),
					providerEnabled: (provider, createdAt) =>
						preferences.toolEnabled(provider, "image_generate", createdAt),
				}),
			);
			if (result !== undefined) {
				registeredNames.set("image_generate", result.name);
			}
		}
		toolsCtx.on("agent/created", ({ agent }) => {
			const at = agent.session.header.createdAt;
			const deny: string[] = [];
			if (grokTokens !== undefined) {
				for (const tool of ["x_search", "video_generate"] as const) {
					const registered = registeredNames.get(tool);
					if (
						registered !== undefined &&
						!preferences.toolEnabled("grok", tool, at)
					) {
						deny.push(registered);
					}
				}
			}
			if (
				(codexTokens !== undefined || grokTokens !== undefined) &&
				!(
					codexTokens !== undefined &&
					preferences.toolEnabled("codex", "image_generate", at)
				) &&
				!(
					grokTokens !== undefined &&
					preferences.toolEnabled("grok", "image_generate", at)
				)
			) {
				const registered = registeredNames.get("image_generate");
				if (registered !== undefined) {
					deny.push(registered);
				}
			}
			if (deny.length) {
				agent.ctx.tools.restrict({ deny });
			}
			return undefined;
		});
	});
}
