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
import { resolveConfig } from "./plugin/resolve-config.js";
import { createSpeedState } from "./plugin/speed.js";
import { createUsageTracking } from "./plugin/usage.js";
import {
	startCatalogRefreshEffect,
	startClaudeKeychainSync,
} from "./plugin/background.js";
import { createAntigravityProvider } from "./plugin/providers/antigravity.js";
import { createClaudeProvider } from "./plugin/providers/claude.js";
import { createCodexProvider } from "./plugin/providers/codex.js";
import { createCopilotProvider } from "./plugin/providers/copilot.js";
import { createGrokProvider } from "./plugin/providers/grok.js";
import { createRuntime } from "./plugin/runtime.js";
import {
	registerCodexWebSearch,
	registerSubscriptionTools,
} from "./plugin/tools.js";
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
import type { Config } from "./config.js";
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
	const resolved = resolveConfig(config);
	const flows = new OAuthFlowManager();
	const deviceFlows = new DeviceFlowManager();
	void loadModelDefaults();
	const speedState = createSpeedState(ctx, preferences);
	const usage = createUsageTracking(ctx, (message) => {
		ctx.logger.warn(`dsh-plugin-subscriptions: ${message}`);
	});
	const runtime = createRuntime(
		ctx,
		config,
		resolved,
		preferences,
		speedState,
		usage,
	);
	const {
		codexVersion,
		claudeVersion,
		onWarn,
		resolveAttachments,
		handles,
		adapters,
		memberAdapters,
		accountTokens,
		usageFetchers,
		authChanged,
	} = runtime;
	const { modelSpeeds, speedBySession, speedBySessionModel, selectedSpeed } =
		speedState;
	const { usageStore, usageService, onRequestEnd } = usage;
	for (const provider of resolved.providers) {
		switch (provider) {
			case "codex":
				createCodexProvider(runtime);
				break;
			case "claude":
				createClaudeProvider(runtime);
				break;
			case "grok":
				createGrokProvider(runtime);
				break;
			case "copilot":
				createCopilotProvider(runtime);
				break;
			case "antigravity":
				createAntigravityProvider(runtime);
				break;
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
	const autoAccounts = poolConfig?.autoAccounts ?? true;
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
					const tokens = runtime.claudeTokens;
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
					const tokens = runtime.grokTokens;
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
		runtime.poolHealth = new PoolHealthRegistry();
		runtime.poolUsage = new PoolUsageTracker(fetcherFor);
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
		runtime.poolAdapter = new PoolAdapter({
			adapters: Object.fromEntries(memberAdapters),
			health: runtime.poolHealth,
			usage: runtime.poolUsage,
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
			const tiers = await runtime.poolAdapter?.modelsForProvider(provider);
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
			const fastModels =
				(await runtime.codexAdapter?.fastCapableModels()) ?? [];
			const accountPreferences = preferences.get("codex").accounts;
			for (const { key } of (await runtime.codexTokens?.list()) ?? []) {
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
					if (await runtime.codexAdapter?.supportsFastTier(model, key)) {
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
				runtime.poolAdapter?.invalidate();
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
			if (!runtime.codexTokens) {
				throw new BadRequest("Codex unavailable");
			}
			await consumeCodexResetCredit(
				await runtime.codexTokens.session(account),
				creditId,
				requestId,
				proxiedFetch,
				signal,
			);
		},
		(account) => runtime.poolUsage?.invalidate("codex", account),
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
			runtime.poolUsage,
			config.antigravity,
			{
				...(resolved.providers.includes("codex")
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
				...(resolved.providers.includes("claude")
					? { claude: presentedVersion(claudeVersion) }
					: {}),
			},
			resetRedemption,
			(provider, account) => runtime.poolHealth?.clear(provider, account),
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
				runtime.poolAdapter?.invalidate();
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
					runtime.poolAdapter?.invalidate();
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
						? ((await runtime.codexAdapter?.fastCapableModels()) ?? [])
						: [],
				);
				const { codexAdapter, grokAdapter } = runtime;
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
						? { promptCacheTtlDefault: resolved.claudePromptCacheTtl }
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
				runtime.poolAdapter?.invalidate();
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

	startCatalogRefreshEffect(runtime);
	startClaudeKeychainSync(runtime);
	registerCodexWebSearch(runtime);
	registerSubscriptionTools(runtime);
}
