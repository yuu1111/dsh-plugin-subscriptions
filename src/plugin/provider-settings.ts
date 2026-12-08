import type { LlmModelInfo } from "@deepseek-ai/dsh-llm";
import { accountOf } from "../auth/accounts.js";
import type { OAuthFlowManager } from "../auth/oauth-flow.js";
import { BadRequest } from "../auth/rpc-errors.js";
import type { ProviderSettingsController } from "../auth/rpc-types.js";
import { DISCOVERY_TIMEOUT_MS, withTimeout } from "../core/async.js";
import type { ProviderId } from "../core/provider-id.js";
import {
	defaultEffortOf,
	loadModelDefaults,
} from "../settings/model-defaults.js";
import { PROVIDER_TOOLS } from "../settings/preferences-types.js";
import { validatePreferences } from "../settings/preferences-validate.js";
import type { Runtime } from "./runtime.js";

interface GrokContext {
	default: number;
	max: number;
	options?: number[];
}

function aggregateGrokContext(grokContexts: readonly GrokContext[]) {
	const [firstContext] = grokContexts;
	if (firstContext === undefined) {
		return undefined;
	}
	const defaultWindow = Math.min(...grokContexts.map((entry) => entry.default));
	const maxWindow = Math.min(...grokContexts.map((entry) => entry.max));
	const optionSets = grokContexts.map(
		(entry) => new Set(entry.options ?? [entry.default]),
	);
	const commonOptions = [
		...new Set(firstContext.options ?? [firstContext.default]),
	]
		.filter(
			(option) =>
				option <= maxWindow && optionSets.every((set) => set.has(option)),
		)
		.sort((left, right) => left - right);
	return {
		default: defaultWindow,
		max: maxWindow,
		...(commonOptions.length > 1 ? { options: commonOptions } : {}),
	};
}

type AccountAdapter = NonNullable<ReturnType<Runtime["adapters"]["get"]>>;

interface AccountCatalog {
	account: string;
	models: readonly { id: string }[] | undefined;
}

interface ModelRowContext {
	provider: ProviderId;
	adapter: AccountAdapter;
	accountCatalogs: readonly AccountCatalog[];
	tierIds: ReadonlySet<string>;
	fastModels: ReadonlySet<string>;
	codexAdapter: Runtime["codexAdapter"];
	grokAdapter: Runtime["grokAdapter"];
}

/**
 * モデルを持つ各アカウントのコンテキスト上限を順に集める
 *
 * @typeParam T - コンテキスト上限の型
 * @param modelId - 対象のモデル ID
 * @param accountCatalogs - アカウントごとのモデル一覧
 * @param fetchLimits - アカウントのコンテキスト上限を取得する関数
 * @returns 取得できたコンテキスト上限
 */
async function collectContextLimits<T>(
	modelId: string,
	accountCatalogs: readonly AccountCatalog[],
	fetchLimits: (account: string) => Promise<T | undefined>,
): Promise<T[]> {
	const found: T[] = [];
	for (const account of accountCatalogs) {
		if (!account.models?.some((entry) => entry.id === modelId)) {
			continue;
		}
		const limits = await withTimeout(
			() => fetchLimits(account.account),
			DISCOVERY_TIMEOUT_MS,
		).catch(() => undefined);
		if (limits) {
			found.push(limits);
		}
	}
	return found;
}

/**
 * Codex のアカウント別コンテキスト上限から行のフィールドを作る
 *
 * @param contexts - アカウントごとのコンテキスト上限
 * @returns 既定値と最大値のコンテキストウィンドウ、上限がなければ空
 */
function codexContextFields(
	contexts: readonly { default: number; max: number }[],
): { defaultContextWindow?: number; maxContextWindow?: number } {
	if (contexts.length === 0) {
		return {};
	}
	return {
		defaultContextWindow: Math.min(...contexts.map((entry) => entry.default)),
		maxContextWindow: Math.min(...contexts.map((entry) => entry.max)),
	};
}

/**
 * Grok の集約したコンテキスト上限から行のフィールドを作る
 *
 * @param limits - 集約したコンテキスト上限
 * @returns コンテキストウィンドウの各フィールド、上限がなければ空
 */
function grokContextFields(limits: ReturnType<typeof aggregateGrokContext>): {
	defaultContextWindow?: number;
	maxContextWindow?: number;
	contextWindowOptions?: number[];
} {
	if (limits === undefined) {
		return {};
	}
	return {
		defaultContextWindow: limits.default,
		maxContextWindow: limits.max,
		...(limits.options === undefined
			? {}
			: { contextWindowOptions: limits.options }),
	};
}

/**
 * モデルを持つアカウントから Codex のコンテキスト上限を集める
 *
 * @param ctx - 行の組み立てに使う共通の状態
 * @param modelId - 対象のモデル ID
 * @returns アカウントごとのコンテキスト上限
 */
async function codexContexts(
	ctx: ModelRowContext,
	modelId: string,
): Promise<{ default: number; max: number }[]> {
	const { codexAdapter } = ctx;
	if (ctx.provider !== "codex" || !codexAdapter) {
		return [];
	}
	return collectContextLimits(modelId, ctx.accountCatalogs, (account) =>
		codexAdapter.contextLimits(modelId, account),
	);
}

/**
 * モデルを持つアカウントから Grok のコンテキスト上限を集める
 *
 * @param ctx - 行の組み立てに使う共通の状態
 * @param modelId - 対象のモデル ID
 * @returns アカウントごとのコンテキスト上限
 */
async function grokContexts(
	ctx: ModelRowContext,
	modelId: string,
): Promise<GrokContext[]> {
	const { grokAdapter } = ctx;
	if (ctx.provider !== "grok" || !grokAdapter) {
		return [];
	}
	return collectContextLimits<GrokContext>(
		modelId,
		ctx.accountCatalogs,
		(account) => grokAdapter.contextLimits(modelId, account),
	);
}

/**
 * 設定画面のモデル 1 行を組み立てる
 *
 * @param ctx - 行の組み立てに使う共通の状態
 * @param model - 対象のモデル
 * @returns モデルの行
 */
async function buildModelRow(ctx: ModelRowContext, model: LlmModelInfo) {
	const { provider, tierIds } = ctx;
	const contexts = await codexContexts(ctx, model.id);
	const grokLimits = aggregateGrokContext(await grokContexts(ctx, model.id));
	// A model with unavailable capabilities can still be hidden or restored.
	const info = await withTimeout(
		() => ctx.adapter.resolveModel(provider, model.id),
		DISCOVERY_TIMEOUT_MS,
	).catch(() => undefined);
	return {
		id: model.id,
		name: model.name,
		contextWindow: info?.context?.contextWindow,
		efforts: tierIds.has(model.id)
			? []
			: (info?.reasoning?.efforts.map(({ id, name }) => ({ id, name })) ?? []),
		configured: defaultEffortOf(provider, model.id),
		...(provider === "codex"
			? { fastTier: !tierIds.has(model.id) && ctx.fastModels.has(model.id) }
			: {}),
		...codexContextFields(contexts),
		...grokContextFields(grokLimits),
	};
}

/**
 * Codex の高速ティアに対応するモデル ID を返す
 *
 * @param runtime - プラグインの実行時状態
 * @param provider - 対象のプロバイダー
 * @returns 高速ティアに対応するモデル ID、Codex 以外は空
 */
async function fastCapableModelIds(
	runtime: Runtime,
	provider: ProviderId,
): Promise<readonly string[]> {
	if (provider !== "codex") {
		return [];
	}
	return (await runtime.codexAdapter?.fastCapableModels()) ?? [];
}

/**
 * 強制更新のときに、プロバイダーのキャッシュを破棄する
 *
 * @param runtime - プラグインの実行時状態
 * @param provider - 対象のプロバイダー
 * @param adapter - プロバイダーのアダプター
 */
function invalidateForRefresh(
	runtime: Runtime,
	provider: ProviderId,
	adapter: AccountAdapter,
): void {
	if (provider === "codex") {
		runtime.codexVersion.invalidate();
	}
	if (provider === "claude") {
		runtime.claudeVersion.invalidate();
	}
	adapter.clearAccountCatalog();
	runtime.poolAdapter?.invalidate();
}

/**
 * 保存する設定に enabled を補うべきか判定する
 *
 * @param provider - 対象のプロバイダー
 * @param settings - クライアントが送った設定
 * @param enabled - プロバイダーが有効か
 * @returns Antigravity で有効なまま enabled が未指定なら true
 */
function shouldImplyEnabled(
	provider: ProviderId,
	settings: unknown,
	enabled: boolean,
): boolean {
	return (
		provider === "antigravity" &&
		enabled &&
		typeof settings === "object" &&
		settings !== null &&
		!Object.hasOwn(settings, "enabled")
	);
}

/**
 * プロバイダー設定画面の操作を束ねるコントローラーを作る
 *
 * @param runtime - プラグインの実行時状態
 * @param deps - OAuth フロー・カタログ・プール階層の依存
 * @returns プロバイダー設定のコントローラー
 */
export function createProviderSettingsController(
	runtime: Runtime,
	deps: {
		flows: OAuthFlowManager;
		fullCatalogs: ReadonlyMap<
			ProviderId,
			(provider: string) => Promise<readonly LlmModelInfo[]>
		>;
		poolTierIds: (provider: ProviderId) => Promise<ReadonlySet<string>>;
	},
): ProviderSettingsController {
	const { preferences, adapters, handles, accountTokens, resolved } = runtime;
	const { flows, fullCatalogs, poolTierIds } = deps;
	return {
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
				invalidateForRefresh(runtime, provider, adapter);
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
			const fastModels = new Set(await fastCapableModelIds(runtime, provider));
			const { codexAdapter, grokAdapter } = runtime;
			const rowContext: ModelRowContext = {
				provider,
				adapter,
				accountCatalogs,
				tierIds,
				fastModels,
				codexAdapter,
				grokAdapter,
			};
			const rows = await Promise.all(
				models.map((model) => buildModelRow(rowContext, model)),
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
			let validated: ReturnType<typeof validatePreferences>;
			try {
				validated = validatePreferences(provider, settings);
			} catch (error) {
				throw new BadRequest(
					error instanceof Error ? error.message : String(error),
					{ cause: error },
				);
			}
			const next = shouldImplyEnabled(
				provider,
				settings,
				preferences.providerEnabled("antigravity"),
			)
				? { ...validated, enabled: true }
				: validated;
			await preferences.set(provider, next);
			runtime.poolAdapter?.invalidate();
			for (const [route, handle] of handles) {
				handle.replace([route]);
			}
		},
	};
}
