import { DISCOVERY_TIMEOUT_MS, withTimeout } from "../core/async.js";
import type { ProviderId } from "../core/provider-id.js";
import type { ProviderUsage } from "../core/usage-types.js";
import { fetchClaudeUsage } from "../providers/claude/usage.js";
import { isNativeCheckpoint } from "../providers/codex/native-checkpoint.js";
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
} from "../usage/tracking/snapshot-hook.js";
import { hostLocale } from "./locale.js";
import { recoverNativeHistory } from "./native-compaction-recovery.js";
import type { Runtime } from "./runtime.js";
import type { UsageTracking } from "./usage.js";

/**
 * プールのクォータを 1 回取得する際の時間上限
 */
const POOL_USAGE_TIMEOUT_MS = DISCOVERY_TIMEOUT_MS;

/**
 * プールのティア解決
 */
export interface Pool {
	poolTierIds: (provider: ProviderId) => Promise<ReadonlySet<string>>;
}

type PoolSources = Parameters<typeof buildAccountPools>[0];

/**
 * 値があれば使用量の取得処理に組み込み、なければ取得処理を返さない
 *
 * @typeParam T - 取得処理の組み立てに使う値の型
 * @param value - 取得処理の組み立てに使う値
 * @param make - 値から取得処理を組み立てる関数
 * @returns 使用量の取得処理
 */
function whenDefined<T>(
	value: T | undefined,
	make: (value: T) => () => Promise<ProviderUsage>,
): (() => Promise<ProviderUsage>) | undefined {
	return value === undefined ? undefined : make(value);
}

/**
 * アカウント 1 件分の使用量取得処理を解決する
 *
 * @param runtime - プラグインのランタイム
 * @param provider - アカウントが属するプロバイダー
 * @param account - アカウントキー
 * @returns 使用量の取得処理
 */
function rawUsageFetcher(
	runtime: Runtime,
	provider: ProviderId,
	account: string,
): (() => Promise<ProviderUsage>) | undefined {
	switch (provider) {
		case "codex":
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
						AbortSignal.timeout(POOL_USAGE_TIMEOUT_MS),
					),
			);
		case "kimi":
		case "glm":
		case "qwen":
			return whenDefined(
				runtime.usageFetchers[provider],
				(fetcher) => () =>
					fetcher(account, AbortSignal.timeout(POOL_USAGE_TIMEOUT_MS)),
			);
		case "antigravity":
		case "copilot":
		case "google-ai-ultra":
			return undefined;
	}
}

/**
 * アカウント 1 件について、プールに組み入れられるモデルを列挙する
 *
 * @param runtime - プラグインのランタイム
 * @param provider - アカウントが属するプロバイダー
 * @param adapter - プロバイダーのアダプター
 * @param account - アカウントキー
 * @returns アカウントとプールに組み入れられるモデル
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
		models: models.filter((model) => accountAllowsPool(policy, model.id)),
	};
}

/**
 * プール構成のため、1 プロバイダーの各アカウントのカタログを探索する
 *
 * @param runtime - プラグインのランタイム
 * @param provider - 探索対象のプロバイダー
 * @param adapter - プロバイダーのアダプター
 * @param sources - カタログが見つかった場合に格納する先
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
		// このプロバイダーの検出失敗を理由に、ほかのプール候補は除外しない
	}
}

/**
 * カタログはアカウントごとに探索する
 *
 * @param runtime - プラグインのランタイム
 * @returns プロバイダーごとにまとめた各アカウントのカタログ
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
 * 設定されたファミリーをプールに追加し、別のプロバイダーに属するメンバーを除外する
 *
 * @param pools - 設定済みのファミリーごとに 1 件の定義を格納する先
 * @param families - ID ごとにまとめた設定済みファミリー
 * @param onWarn - 除外したメンバーの通知先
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

	const rawFetcherFor = (provider: ProviderId, account: string) =>
		rawUsageFetcher(runtime, provider, account);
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
	runtime.poolUsage = new PoolUsageTracker(fetcherFor);
	const poolConfig = config.pool;
	const autoAccounts = poolConfig?.autoAccounts ?? true;
	if (poolConfig?.enabled !== false && adapters.size >= 1) {
		runtime.poolHealth = new PoolHealthRegistry();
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
			get locale() {
				return hostLocale(runtime.ctx);
			},
			adapters: Object.fromEntries(memberAdapters),
			async recoverHistory(options, member) {
				if (
					member.provider === "codex" ||
					!options.messages.some(isNativeCheckpoint)
				) {
					return options;
				}
				const adapter = memberAdapters.get(member.provider);
				if (adapter === undefined) {
					return options;
				}
				const info = await adapter.resolveOwnModel(
					member.provider,
					member.model,
					member.account,
				);
				return recoverNativeHistory(
					runtime.ctx,
					{ ...options, provider: member.provider, model: member.model },
					{
						contextWindow: info.context?.contextWindow,
						defaultMaxTokens: info.defaultMaxTokens,
						cacheScope: member.account,
						summarize: (summary) =>
							adapter.streamAccount(summary, member.account),
					},
				);
			},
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
			// 一時的な取得失敗で、保持しているティア一覧は破棄しない
		}
		return tierIds;
	}

	return { poolTierIds };
}
