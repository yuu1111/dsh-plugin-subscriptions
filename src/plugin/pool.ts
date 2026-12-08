import type { LlmModelInfo } from "@deepseek-ai/dsh-llm";
import type { AntigravitySession } from "../auth/session-types.js";
import { DISCOVERY_TIMEOUT_MS, withTimeout } from "../core/async.js";
import { proxiedFetch } from "../core/http.js";
import type { ProviderId } from "../core/provider-id.js";
import type { ProviderUsage } from "../core/usage-types.js";
import { fetchAntigravityUsage } from "../providers/antigravity/usage.js";
import { fetchClaudeUsage } from "../providers/claude/usage.js";
import { fetchGrokUsage } from "../providers/grok/usage.js";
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

type PoolSources = Parameters<typeof buildAccountPools>[0];

/**
 * Wraps a defined value into a usage fetcher, or yields no fetcher.
 *
 * @typeParam T - the value the fetcher is built from
 * @param value - the value, or undefined when the provider is not configured
 * @param make - builds the fetcher from the defined value
 * @returns the fetcher, or undefined when the value is missing
 */
function whenDefined<T>(
	value: T | undefined,
	make: (value: T) => () => Promise<ProviderUsage>,
): (() => Promise<ProviderUsage>) | undefined {
	return value === undefined ? undefined : make(value);
}

/**
 * Resolves the usage fetcher of one account. Every poll gets a hard timeout: a
 * cold usage cache AWAITS the first fetch during member selection, and a hanging
 * usage endpoint must degrade the strategy (zero urgency), not stall the user's
 * request. Copilot has no usage endpoint, so its accounts resolve no fetcher and
 * score zero urgency — the natural last resort.
 *
 * @param runtime - プラグインのランタイム
 * @param provider - the provider owning the account
 * @param account - the account key
 * @returns the usage fetcher, or undefined when the provider has none
 */
function rawUsageFetcher(
	runtime: Runtime,
	provider: ProviderId,
	account: string,
): (() => Promise<ProviderUsage>) | undefined {
	switch (provider) {
		case "codex":
			// Settings reads the pool cache too: use the complete usage fetcher
			// so reset credits (and optional lookup errors) survive this path.
			return whenDefined(
				runtime.usageFetchers.codex,
				(fetcher) => () =>
					fetcher(account, AbortSignal.timeout(POOL_USAGE_TIMEOUT_MS)),
			);
		case "claude":
			return whenDefined(
				runtime.claudeTokens,
				(tokens) => async () =>
					fetchClaudeUsage(
						await tokens.session(account),
						proxiedFetch,
						AbortSignal.timeout(POOL_USAGE_TIMEOUT_MS),
						() => runtime.claudeVersion.resolve(),
					),
			);
		case "grok":
			return whenDefined(
				runtime.grokTokens,
				(tokens) => async () =>
					fetchGrokUsage(
						await tokens.session(account),
						proxiedFetch,
						AbortSignal.timeout(POOL_USAGE_TIMEOUT_MS),
					),
			);
		case "antigravity":
			return whenDefined(
				runtime.accountTokens.get("antigravity"),
				(tokens) => async () =>
					fetchAntigravityUsage(
						(await tokens.session(account)) as AntigravitySession,
						runtime.config.antigravity,
						proxiedFetch,
						AbortSignal.timeout(POOL_USAGE_TIMEOUT_MS),
					),
			);
		case "copilot":
			return undefined;
	}
}

/**
 * Lists one account's poolable models; a hang or discovery failure yields none.
 *
 * @param runtime - プラグインのランタイム
 * @param provider - the provider owning the account
 * @param adapter - the provider adapter
 * @param account - the account key
 * @returns the account and its poolable models, or undefined when discovery timed out
 */
async function accountCatalog(
	runtime: Runtime,
	provider: ProviderId,
	adapter: NonNullable<ReturnType<Runtime["adapters"]["get"]>>,
	account: string,
) {
	const models = await withTimeout(
		(signal) => adapter.listOwnModels(provider, account, signal, true),
		POOL_USAGE_TIMEOUT_MS,
	);
	const settings = runtime.preferences.get(provider).accounts;
	const policy =
		settings && Object.hasOwn(settings, account)
			? settings[account]
			: undefined;
	if (models === undefined) {
		return undefined;
	}
	return {
		account,
		models: models.filter((model) =>
			accountAllowsPool(policy, model.id, provider, models),
		),
	};
}

/**
 * Discovers each account's catalog of one provider for pooling.
 *
 * @param runtime - プラグインのランタイム
 * @param provider - the provider to discover
 * @param adapter - the provider adapter
 * @param sources - receives the provider's catalogs when any were found
 */
async function discoverProviderSource(
	runtime: Runtime,
	provider: ProviderId,
	adapter: NonNullable<ReturnType<Runtime["adapters"]["get"]>>,
	sources: PoolSources,
): Promise<void> {
	try {
		if (!runtime.preferences.providerEnabled(provider)) {
			return;
		}
		const accounts = (
			(await runtime.accountTokens.get(provider)?.list()) ?? []
		).map((entry) => entry.key);
		if (accounts.length === 0) {
			return;
		}
		const catalogs = (
			await Promise.all(
				accounts.map((account) =>
					accountCatalog(runtime, provider, adapter, account),
				),
			)
		).filter((entry) => entry !== undefined);
		if (catalogs.length > 0) {
			sources[provider] = { catalogs };
		}
	} catch {
		// Discovery failures are already reported by the owning adapter.
	}
}

/**
 * Discovers each account's catalog separately: a model only pools the accounts
 * that actually list it (Plus is not asked to serve Pro-only models).
 *
 * @param runtime - プラグインのランタイム
 * @returns the per-provider account catalogs
 */
async function discoverAccountSources(runtime: Runtime): Promise<PoolSources> {
	const sources: PoolSources = {};
	await Promise.all(
		[...runtime.adapters].map(([provider, adapter]) =>
			discoverProviderSource(runtime, provider, adapter, sources),
		),
	);
	return sources;
}

/**
 * Adds the configured families to the pools, dropping cross-provider members.
 *
 * @param pools - receives one definition per configured family
 * @param families - the configured families by id
 * @param onWarn - reports ignored members
 */
function addConfiguredFamilies(
	pools: Map<string, PoolDefinition>,
	families: NonNullable<Runtime["config"]["pool"]>["families"] & object,
	onWarn: (message: string) => void,
): void {
	for (const [id, members] of Object.entries(families)) {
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
		const rawFetcherFor = (provider: ProviderId, account: string) =>
			rawUsageFetcher(runtime, provider, account);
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
				for (const [key, definition] of buildAccountPools(
					await discoverAccountSources(runtime),
				)) {
					pools.set(key, definition);
				}
			}
			addConfiguredFamilies(pools, poolConfig?.families ?? {}, onWarn);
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
