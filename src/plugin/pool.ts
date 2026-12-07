import type { LlmModelInfo } from "@deepseek-ai/dsh-llm";
import type { AntigravitySession } from "../auth/store.js";
import { DISCOVERY_TIMEOUT_MS, withTimeout } from "../core/async.js";
import { proxiedFetch } from "../core/http.js";
import type { ProviderId } from "../core/provider-id.js";
import type { ProviderUsage } from "../core/usage-types.js";
import { fetchAntigravityUsage } from "../providers/antigravity/adapter.js";
import { fetchClaudeUsage } from "../providers/claude/adapter.js";
import { fetchGrokUsage } from "../providers/grok/adapter.js";
import { accountAllowsPool } from "../providers/pool/account-preferences.js";
import { PoolAdapter } from "../providers/pool/adapter.js";
import type { PoolDefinition } from "../providers/pool/family.js";
import { buildAccountPools, poolKey } from "../providers/pool/family.js";
import { PoolHealthRegistry } from "../providers/pool/health.js";
import { PoolUsageTracker } from "../providers/pool/usage.js";
import {
	observeUsageFetchers,
	type SnapshotObserver,
} from "../usage/snapshot-hook.js";
import type { Runtime } from "./runtime.js";
import type { UsageTracking } from "./usage.js";

/** Bound on one pool quota poll — member selection must not hang on a usage endpoint. */
const POOL_USAGE_TIMEOUT_MS = DISCOVERY_TIMEOUT_MS;

/**
 * プールのカタログとティア解決の集合
 */
export interface Pool {
	fullCatalogs: Map<
		ProviderId,
		(provider: string) => Promise<readonly LlmModelInfo[]>
	>;
	poolTierIds: (provider: ProviderId) => Promise<ReadonlySet<string>>;
}

/**
 * アカウントプールのカタログとティア解決を作る
 *
 * @param runtime - プラグインのランタイム
 * @param usage - 使用量トラッキング
 * @returns プールの関数群
 */
export function createPool(runtime: Runtime, usage: UsageTracking): Pool {
	const {
		config,
		preferences,
		claudeVersion,
		onWarn,
		adapters,
		memberAdapters,
		accountTokens,
		usageFetchers,
	} = runtime;
	const trackUsage: SnapshotObserver = (provider, account, snapshot, at) => {
		try {
			usage.usageStore.observe(provider, account, snapshot, at);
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
			onRequestEnd: usage.onRequestEnd,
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

	return { fullCatalogs, poolTierIds };
}
