import type {
	GenerateOptions,
	LlmModelInfo,
	LlmProviderInfo,
	LlmResolvedModelInfo,
	PreparedAdapterCall,
	StreamChunk,
} from "@deepseek-ai/dsh-llm";
import { LlmAdapter, LlmError } from "@deepseek-ai/dsh-llm";
import {
	ACCOUNT_MODEL_PREFIX,
	accountModelId,
	parseAccountModelId,
} from "../../core/account-model-id.js";
import {
	antigravityModelId,
	antigravitySelectionId,
} from "../../core/antigravity-model-id.js";
import {
	DISCOVERY_TIMEOUT_MS,
	withAbortSignal,
	withTimeout,
} from "../../core/async.js";
import type { ProviderId } from "../../core/provider-id.js";
import type { RequestEndObserver } from "../../core/request-end.js";
import type { AccountPreferences } from "../../settings/preferences-types.js";
import type { ProviderSettingsStore } from "../../settings/provider-settings.js";
import type { AccountAwareAdapter } from "../base/accounts.js";
import { streamAccountWithReplay } from "../base/replay.js";
import type { PoolAdapter } from "./adapter.js";

/**
 * アカウントがモデルのプールに参加できるかを判定する
 *
 * @param preferences - アカウントの設定
 * @param model - モデル ID
 * @param provider - プロバイダー ID
 * @param models - 発見済みのモデル
 * @returns 参加できれば true
 */
export function accountAllowsPool(
	preferences: AccountPreferences | undefined,
	model: string,
	provider?: ProviderId,
	models: readonly { id: string }[] = [],
): boolean {
	if (preferences?.poolEnabled === false) {
		return false;
	}
	const selected = preferences?.poolModels;
	if (selected === undefined || selected.includes(model)) {
		return true;
	}
	return (
		provider === "antigravity" &&
		selected.some((id) => antigravitySelectionId(id, models) === model)
	);
}
/** Cheap pre-discovery filter: skips accounts whose allowlist cannot match even after legacy family mapping. */

function mayAllowPool(
	preferences: AccountPreferences | undefined,
	model: string,
	provider: ProviderId,
): boolean {
	if (preferences?.poolEnabled === false) {
		return false;
	}
	const selected = preferences?.poolModels;
	if (selected === undefined || selected.includes(model)) {
		return true;
	}
	return (
		provider === "antigravity" &&
		selected.some((id) => antigravityModelId(id) === model)
	);
}

interface Options {
	provider: ProviderId;
	adapter: AccountAwareAdapter;
	settings: ProviderSettingsStore;
	accounts: () => Promise<readonly { key: string; label: string }[]>;
	pool: () => PoolAdapter | undefined;
	// Per-account discovery bound (defaults to {@link DISCOVERY_TIMEOUT_MS}; tests shorten it).
	discoveryTimeoutMs?: number;
	// Usage tracking: told about every request this route serves on one account (pool requests report through the pool).
	onRequestEnd?: RequestEndObserver;
	// Opt-in gate (Antigravity): false hides models and refuses dispatch without touching upstream.
	enabled?: () => boolean;
}

/**
 * Keeps the registered route separate from raw adapters and pool member seams.
 */
export class AccountPreferencesAdapter extends LlmAdapter {
	constructor(private readonly options: Options) {
		super();
	}

	private isEnabled(): boolean {
		return this.options.enabled?.() !== false;
	}

	private disabledError(): LlmError {
		return new LlmError(
			`Provider ${this.options.provider} is disabled. Enable it manually in Settings > Subscriptions first.`,
			"NO_ADAPTER",
		);
	}

	override providerInfo(provider: string): LlmProviderInfo {
		const info = this.options.adapter.providerInfo(provider);
		// Native model groups read provider metadata, separately from model names.
		return {
			...info,
			name:
				this.options.settings.get(this.options.provider).displayName ??
				info.name,
		};
	}

	override providerRetryPolicy(provider: string) {
		return this.options.adapter.providerRetryPolicy(provider);
	}

	private preference(account: string): AccountPreferences | undefined {
		const accounts = this.options.settings.get(this.options.provider).accounts;
		return accounts && Object.hasOwn(accounts, account)
			? accounts[account]
			: undefined;
	}

	private async models(
		account: string,
		signal?: AbortSignal,
	): Promise<readonly LlmModelInfo[]> {
		const models = await withAbortSignal(
			() =>
				withTimeout(
					(signal) =>
						this.options.adapter.listOwnModels(
							this.options.provider,
							account,
							signal,
							true,
						),
					this.options.discoveryTimeoutMs ?? DISCOVERY_TIMEOUT_MS,
				),
			signal,
		);
		if (models !== undefined) {
			return models;
		}
		// Discovery timed out: the catalog this account listed last time beats
		// "no models", which would fail the turn with "No eligible account".
		return (
			(await withAbortSignal(
				async () =>
					this.options.adapter.lastKnownOwnModels?.(
						this.options.provider,
						account,
					),
				signal,
			)) ?? []
		);
	}

	private async requireAccount(
		account: string,
		model: string,
		independent: boolean,
		signal?: AbortSignal,
	): Promise<void> {
		const accounts = await withAbortSignal(this.options.accounts, signal);
		const preferences = this.preference(account);
		if (
			!accounts.some((entry) => entry.key === account) ||
			(independent
				? preferences?.independentEntry !== true
				: !mayAllowPool(preferences, model, this.options.provider))
		) {
			throw new LlmError(
				`Account route unavailable: ${this.options.provider}/${account}/${model}`,
				"NO_ADAPTER",
			);
		}
		const models = await this.models(account, signal);
		if (
			!models.some((entry) => entry.id === model) ||
			(independent
				? this.preference(account)?.independentEntry !== true
				: !accountAllowsPool(
						this.preference(account),
						model,
						this.options.provider,
						models,
					))
		) {
			throw new LlmError(
				`Account route unavailable: ${this.options.provider}/${account}/${model}`,
				"NO_ADAPTER",
			);
		}
	}

	private async fallback(model: string, signal?: AbortSignal): Promise<string> {
		for (const { key } of await withAbortSignal(
			this.options.accounts,
			signal,
		)) {
			try {
				await this.requireAccount(key, model, false, signal);
				return key;
			} catch {
				signal?.throwIfAborted();
			}
		}
		throw new LlmError(
			`No eligible account for ${this.options.provider}/${model}`,
			"NO_ADAPTER",
		);
	}
	// Pool-only facade: explicit families/tiers must obey the same policy as auto pools.

	poolMember(): AccountAwareAdapter {
		const raw = this.options.adapter;
		const keyFor = async (
			account: string | undefined,
			model: string,
			signal?: AbortSignal,
		): Promise<string> => {
			if (!this.isEnabled()) {
				throw this.disabledError();
			}
			if (model.startsWith(ACCOUNT_MODEL_PREFIX)) {
				throw new LlmError(
					"Independent entries cannot be pool members",
					"NO_ADAPTER",
				);
			}
			const key =
				account ??
				(await withAbortSignal(this.options.accounts, signal))[0]?.key;
			if (!key) {
				throw new LlmError("No account available", "NO_ADAPTER");
			}
			await this.requireAccount(key, model, false, signal);
			return key;
		};
		return new Proxy(raw, {
			get: (target, property) => {
				if (property === "streamAccount") {
					return async function* (options: GenerateOptions, account: string) {
						let key: string;
						try {
							key = await keyFor(account, options.model, options.signal);
						} catch (cause) {
							options.signal?.throwIfAborted();
							// Skip policy-excluded members without poisoning account health. The
							// pool treats TRANSPORT as switch-without-cooldown; raw is never called.
							throw new LlmError(
								"Pool member unavailable under account preferences",
								"TRANSPORT",
								{ cause },
							);
						}
						yield* raw.streamAccount(options, key);
					};
				}
				if (property === "resolveOwnModel") {
					return async (provider: string, model: string, account?: string) =>
						raw.resolveOwnModel(provider, model, await keyFor(account, model));
				}
				const value = Reflect.get(target, property);
				return typeof value === "function" ? value.bind(target) : value;
			},
		});
	}

	override async listModels(
		provider: string,
	): Promise<readonly LlmModelInfo[]> {
		if (!this.isEnabled()) {
			return [];
		}
		const result = new Map<string, LlmModelInfo>();
		const settled = await Promise.allSettled(
			(await this.options.accounts()).map(async (account) => ({
				...account,
				models: await this.models(account.key),
			})),
		);
		// Promise.all would drop every account's models when a single account's discovery fails.
		const catalogs = settled.flatMap((outcome) =>
			outcome.status === "fulfilled" ? [outcome.value] : [],
		);
		for (const catalog of catalogs) {
			this.addAccountModels(result, catalog);
		}
		await this.addPoolModels(result, provider);
		const priority = (model: LlmModelInfo): number =>
			(model as LlmModelInfo & { priority?: number }).priority ??
			Number.MAX_SAFE_INTEGER;
		return [...result.values()]
			.map((model) => ({
				...model,
				name: this.options.settings.modelName(
					this.options.provider,
					model.id,
					model.name,
				),
			}))
			.sort((left, right) => priority(left) - priority(right));
	}

	// 1 アカウント分のモデルを結果へ加える
	private addAccountModels(
		result: Map<string, LlmModelInfo>,
		{
			key,
			label,
			models,
		}: { key: string; label: string; models: readonly LlmModelInfo[] },
	): void {
		const preferences = this.preference(key);
		for (const model of models) {
			if (model.id.startsWith(ACCOUNT_MODEL_PREFIX)) {
				continue;
			}
			const visible = this.options.settings.visible(
				this.options.provider,
				model.id,
			);
			if (
				accountAllowsPool(
					preferences,
					model.id,
					this.options.provider,
					models,
				) &&
				visible &&
				!result.has(model.id)
			) {
				result.set(model.id, model);
			}
			if (preferences?.independentEntry === true && visible) {
				const id = accountModelId(key, model.id);
				result.set(id, {
					...model,
					id,
					name: `${preferences.alias || label} · ${this.options.settings.modelName(this.options.provider, model.id, model.name)}`,
				});
			}
		}
	}

	// プールが提供するモデルのうち解決できるものを結果へ加える
	private async addPoolModels(
		result: Map<string, LlmModelInfo>,
		provider: string,
	): Promise<void> {
		for (const model of (await this.options
			.pool()
			?.modelsForProvider(this.options.provider)) ?? []) {
			if (
				model.id.startsWith(ACCOUNT_MODEL_PREFIX) ||
				!this.options.settings.visible(this.options.provider, model.id)
			) {
				continue;
			}
			try {
				await this.options.pool()?.resolveModel(provider, model.id);
				result.set(model.id, model);
			} catch {
				/* excluded tier */
			}
		}
	}

	override async resolveModel(
		provider: string,
		id: string,
		signal?: AbortSignal,
	): Promise<LlmResolvedModelInfo> {
		return (await this.prepareCall(provider, id, signal)).model;
	}

	override async prepareCall(
		provider: string,
		id: string,
		signal?: AbortSignal,
	): Promise<PreparedAdapterCall> {
		signal?.throwIfAborted();
		if (!this.isEnabled()) {
			throw this.disabledError();
		}
		const independent = parseAccountModelId(id);
		const pool = this.options.pool();
		if (
			!independent &&
			pool &&
			(await withAbortSignal(
				() => pool.owns(this.options.provider, id),
				signal,
			))
		) {
			const prepared = await pool.prepareCall(provider, id, signal);
			return { ...prepared, model: this.present(id, prepared.model) };
		}
		const account = independent?.account ?? (await this.fallback(id, signal));
		const model = independent?.model ?? id;
		if (independent) {
			await this.requireAccount(account, model, true, signal);
		}
		const info = await withAbortSignal(
			() => this.options.adapter.resolveOwnModel(provider, model, account),
			signal,
		);
		const label = independent
			? ((await withAbortSignal(this.options.accounts, signal)).find(
					(entry) => entry.key === account,
				)?.label ?? account)
			: undefined;
		const { options: adapterOptions } = this;
		const isEnabled = (): boolean => this.isEnabled();
		const disabledError = (): Error => this.disabledError();
		const requireAccount = (
			key: string,
			requested: string,
			independentEntry: boolean,
			signal: AbortSignal | undefined,
		): Promise<void> =>
			this.requireAccount(key, requested, independentEntry, signal);
		const named = this.present(model, info);
		return {
			model: independent
				? {
						...named,
						id,
						name: `${this.preference(account)?.alias || label} · ${named.name}`,
					}
				: named,
			async *stream(options) {
				if (!isEnabled()) {
					throw disabledError();
				}
				// Keep the capability-bearing account; revoked permission must fail instead of rerouting.
				await requireAccount(
					account,
					model,
					independent !== undefined,
					options.signal,
				);
				options.signal?.throwIfAborted();
				yield* streamAccountWithReplay(
					adapterOptions.adapter,
					options,
					account,
					model,
					adapterOptions.onRequestEnd,
				);
			},
		};
	}
	// Presentation only: routing still uses the original model id.

	private present(
		id: string,
		info: LlmResolvedModelInfo,
	): LlmResolvedModelInfo {
		return {
			...info,
			name: this.options.settings.modelName(
				this.options.provider,
				id,
				info.name,
			),
		};
	}

	async *stream(options: GenerateOptions): AsyncIterable<StreamChunk> {
		if (!this.isEnabled()) {
			throw this.disabledError();
		}
		const independent = parseAccountModelId(options.model);
		if (independent) {
			await this.requireAccount(
				independent.account,
				independent.model,
				true,
				options.signal,
			);
			options.signal?.throwIfAborted();
			yield* streamAccountWithReplay(
				this.options.adapter,
				options,
				independent.account,
				independent.model,
				this.options.onRequestEnd,
			);
			return;
		}
		const pool = this.options.pool();
		if (
			pool &&
			(await withAbortSignal(
				() => pool.owns(this.options.provider, options.model),
				options.signal,
			))
		) {
			yield* pool.stream(options);
			return;
		}
		const account = await this.fallback(options.model, options.signal);
		options.signal?.throwIfAborted();
		yield* streamAccountWithReplay(
			this.options.adapter,
			options,
			account,
			options.model,
			this.options.onRequestEnd,
		);
	}
}
