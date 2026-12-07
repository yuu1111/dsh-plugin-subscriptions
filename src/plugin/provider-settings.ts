import type { LlmModelInfo } from "@deepseek-ai/dsh-llm";
import { accountOf } from "../auth/accounts.js";
import type { OAuthFlowManager } from "../auth/oauth-flow.js";
import type { ProviderSettingsController } from "../auth/rpc.js";
import { BadRequest } from "../auth/rpc.js";
import { DISCOVERY_TIMEOUT_MS, withTimeout } from "../core/async.js";
import type { ProviderId } from "../core/provider-id.js";
import {
	defaultEffortOf,
	loadModelDefaults,
} from "../settings/model-defaults.js";
import {
	PROVIDER_TOOLS,
	validatePreferences,
} from "../settings/provider-settings.js";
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
				if (provider === "codex") {
					runtime.codexVersion.invalidate();
				}
				if (provider === "claude") {
					runtime.claudeVersion.invalidate();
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
					const grokContexts: GrokContext[] = [];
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
					const grokLimits = aggregateGrokContext(grokContexts);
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
									fastTier: !tierIds.has(model.id) && fastModels.has(model.id),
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
			let validated: ReturnType<typeof validatePreferences>;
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
	};
}
