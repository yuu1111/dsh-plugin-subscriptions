import type {
	GenerateOptions,
	LlmModelInfo,
	LlmProviderInfo,
	LlmResolvedModelInfo,
	StreamChunk,
} from "@deepseek-ai/dsh-llm";
import {
	EMPTY_RESPONSE_CODE,
	errorChain,
	LlmAdapter,
	LlmError,
	ReasoningEffortId,
} from "@deepseek-ai/dsh-llm";
import { DISCOVERY_TIMEOUT_MS, idleWatchdog } from "../../core/async.js";
import { httpLlmError, mapFetchFailure } from "../../core/errors.js";
import type { ProviderId } from "../../core/provider-id.js";
import {
	DEFAULT_RATE_LIMIT_WAIT,
	DEFAULT_RETRY,
	subscriptionRetryPolicy,
} from "../../core/rate-limit.js";
import {
	parseAntigravityEvent,
	parseAntigravityResponse,
	streamAntigravity,
} from "../../translate/antigravity/stream.js";
import { antigravityReasoning } from "../../translate/antigravity/thinking.js";
import { toAntigravityRequest } from "../../translate/antigravity/translate.js";
import { resolveImages } from "../../translate/resolved.js";
import { AccountCatalogSet } from "../base/account-catalogs.js";
import { unionAccountCatalogs } from "../base/accounts.js";
import {
	discoverOrRetryAuth,
	isDiscoveryAborted,
	isMissingOrInvalidCredential,
	type ModelCatalogCache,
} from "../base/catalog-cache.js";
import type { DiscoveredModel } from "../base/models.js";
import { discoverAcrossAccounts, mergeReasoning } from "../base/models.js";
import { fetchAntigravityModels } from "./catalog.js";
import { ANTIGRAVITY_CONTEXT_WINDOW } from "./config.js";
import { groupAntigravityModels, selectAntigravityVariant } from "./models.js";
import type { AntigravityAdapterOptions } from "./options.js";
import { requestAntigravityContent } from "./request.js";

// Fallback only when discovery is unavailable or the model omits its output cap.
const ANTIGRAVITY_DEFAULT_MAX_TOKENS = 32_768;

interface ModelSelection {
	options: GenerateOptions;
	wireModel: string;
	profile?: DiscoveredModel["antigravity"];
}

/**
 * Selection for a concrete (non-grouped) model id, validating any requested effort.
 *
 * @param options - 生成オプション
 * @param models - アカウントで利用できるモデル
 * @returns 送信に使うオプションとワイヤモデル
 */
function concreteModelSelection(
	options: GenerateOptions,
	models: readonly DiscoveredModel[],
): ModelSelection {
	// A synthetic group must not be sent to an account where only other models exist.
	if (!models.some((entry) => entry.id === options.model)) {
		throw new LlmError(
			`Antigravity model ${options.model} is not available for this account`,
			"NO_ADAPTER",
		);
	}
	const concrete = models.find((entry) => entry.id === options.model);
	const fixed = antigravityReasoning(options.model)?.efforts;
	const profile = concrete?.antigravity;
	const effort =
		profile?.thinkingLevel?.toLowerCase() ??
		(fixed?.length === 1 && /-(low|medium|high)$/.test(options.model)
			? fixed[0]?.id
			: undefined);
	const profileField = profile === undefined ? {} : { profile };
	if (concrete === undefined || effort === undefined) {
		return { options, wireModel: options.model, ...profileField };
	}
	if (
		options.reasoningEffort !== undefined &&
		options.reasoningEffort !== effort
	) {
		throw new LlmError(
			`Antigravity model ${options.model} does not support reasoning effort ${options.reasoningEffort}`,
			"UNSUPPORTED_REASONING_EFFORT",
		);
	}
	const { reasoningEffort: _effort, ...generation } = options;
	return { options: generation, wireModel: options.model, ...profileField };
}

/**
 * DSH provider adapter for the `antigravity` route.
 */
export class AntigravityAdapter extends LlmAdapter {
	private readonly catalogs: AccountCatalogSet;

	constructor(private readonly options: AntigravityAdapterOptions) {
		super();
		this.catalogs = new AccountCatalogSet({
			catalogStore: options.catalogStore,
			accountCatalogStore: options.accountCatalogStore,
			onCatalogChanged: options.onCatalogChanged,
			defaultAccount: () => options.tokens.defaultAccount(),
		});
	}

	override providerInfo(provider: string): LlmProviderInfo {
		return { id: provider, name: "Google Antigravity" };
	}

	// Drop cached catalogs after login/logout so the next list does not reuse a stale plan.
	clearAccountCatalog(account?: string): void {
		this.catalogs.clear(account);
	}

	// Default and secondary accounts each seed their own persisted catalog.
	private catalogFor(account?: string): Promise<ModelCatalogCache> {
		return this.catalogs.catalogFor(account);
	}

	override providerRetryPolicy(provider: string) {
		return subscriptionRetryPolicy(
			DEFAULT_RETRY,
			this.options.rateLimit ?? DEFAULT_RATE_LIMIT_WAIT,
			`antigravity: provider "${provider}" retryPolicy`,
		);
	}

	private staticModels(provider: string): LlmModelInfo[] {
		return this.options.models.map((model) => ({
			provider,
			id: model.id,
			name: model.name ?? model.id,
			inputModalities: model.inputModalities ?? ["text", "image"],
		}));
	}

	private fetchCatalog(
		account?: string,
		signal?: AbortSignal,
	): Promise<DiscoveredModel[]> {
		return this.options.tokens
			.session(account)
			.then((session) =>
				fetchAntigravityModels(
					session,
					this.options.runtime,
					this.options.fetchFn,
					signal,
				),
			);
	}

	override async listModels(
		provider: string,
	): Promise<readonly LlmModelInfo[]> {
		const own = await this.listOwnModels(provider, undefined, undefined, true);
		const pool = this.options.pool?.();
		if (pool === undefined) {
			return own;
		}
		const extra = await pool.modelsForProvider(provider as ProviderId);
		const seen = new Set(own.map((model) => model.id));
		// Account pools reuse the catalog row; only configured tiers are extra.
		return [...own, ...extra.filter((model) => !seen.has(model.id))];
	}

	// The provider's own catalog: union of every account, or one account when named.
	async listOwnModels(
		provider: string,
		account?: string,
		signal?: AbortSignal,
		preferCached = false,
	): Promise<readonly LlmModelInfo[]> {
		if (account === undefined) {
			const accounts = (await this.options.tokens.list()).map(
				(entry) => entry.key,
			);
			if (accounts.length === 0) {
				return [];
			}
			return unionAccountCatalogs(
				accounts,
				(key, accountSignal) =>
					this.listOwnModels(provider, key, accountSignal, preferCached),
				{
					timeoutMs: DISCOVERY_TIMEOUT_MS,
					...(signal === undefined ? {} : { signal }),
				},
			);
		}
		if ((await this.options.tokens.peek(account)) === undefined) {
			return [];
		}
		if (!this.options.discovery) {
			return this.staticModels(provider);
		}
		const catalog = await this.catalogFor(account);
		try {
			const models = await catalog.get(
				() =>
					discoverOrRetryAuth(
						(force) => this.options.tokens.session(account, force),
						catalog,
						() => this.fetchCatalog(account, signal),
					),
				preferCached,
			);
			return groupAntigravityModels(models).map((model) => ({
				provider,
				id: model.id,
				name: model.name,
				...(model.description === undefined
					? {}
					: { description: model.description }),
				inputModalities: model.inputModalities ?? ["text", "image"],
			}));
		} catch (error) {
			if (isDiscoveryAborted(error, signal)) {
				throw error;
			}
			if (isMissingOrInvalidCredential(error)) {
				return [];
			}
			const known = await catalog.resolve(() => Promise.reject(error));
			if (known !== undefined) {
				return groupAntigravityModels(known).map((model) => ({
					provider,
					id: model.id,
					name: model.name,
					inputModalities: model.inputModalities ?? ["text", "image"],
				}));
			}
			this.options.onWarn?.(
				`Antigravity model discovery failed; no verified catalog available (${errorChain(error)})`,
			);
			return [];
		}
	}

	private async discovered(
		model: string,
		account?: string,
	): Promise<DiscoveredModel | undefined> {
		if (!this.options.discovery) {
			return undefined;
		}
		const accounts =
			account === undefined
				? (await this.options.tokens.list()).map((entry) => entry.key)
				: [account];
		return discoverAcrossAccounts(accounts, async (key) => {
			const catalog = await this.catalogFor(key);
			const models = await catalog.resolve(() => this.fetchCatalog(key));
			return (
				(models === undefined
					? undefined
					: groupAntigravityModels(models).find(
							(entry) => entry.id === model,
						)) ?? models?.find((entry) => entry.id === model)
			);
		});
	}

	override async resolveModel(
		provider: string,
		model: string,
	): Promise<LlmResolvedModelInfo> {
		const pool = this.options.pool?.();
		if (
			pool !== undefined &&
			(await pool.owns(provider as ProviderId, model))
		) {
			return pool.resolveModel(provider, model);
		}
		return this.resolveOwnModel(provider, model);
	}

	// Capability resolution of the provider's own models (the pool resolves members here).
	async resolveOwnModel(
		provider: string,
		model: string,
		account?: string,
	): Promise<LlmResolvedModelInfo> {
		const discovered = await this.discovered(model, account);
		const configured = this.options.models.find((entry) => entry.id === model);
		const fixedLevel = discovered?.antigravity?.thinkingLevel?.toLowerCase();
		const fixedReasoning =
			fixedLevel === undefined
				? antigravityReasoning(model)
				: {
						efforts: [
							{
								id: ReasoningEffortId(fixedLevel),
								name: fixedLevel.charAt(0).toUpperCase() + fixedLevel.slice(1),
							},
						],
					};
		const reasoning = mergeReasoning(
			this.options.defaultEffortOf?.(model),
			discovered?.reasoning ?? fixedReasoning,
		);
		const outputLimit = discovered?.maxOutputTokens;
		const preferredMaxTokens =
			configured?.maxTokens ?? outputLimit ?? ANTIGRAVITY_DEFAULT_MAX_TOKENS;
		// Configuration may lower the default, but must not exceed a known server cap.
		const defaultMaxTokens =
			outputLimit === undefined
				? preferredMaxTokens
				: Math.min(preferredMaxTokens, outputLimit);
		return {
			provider,
			id: model,
			name: discovered?.name ?? configured?.name ?? model,
			...(discovered?.description === undefined
				? {}
				: { description: discovered.description }),
			inputModalities: discovered?.inputModalities ??
				configured?.inputModalities ?? ["text", "image"],
			context: {
				contextWindow:
					discovered?.contextWindow ??
					configured?.contextWindow ??
					ANTIGRAVITY_CONTEXT_WINDOW,
			},
			defaultMaxTokens,
			...(reasoning === undefined ? {} : { reasoning }),
		};
	}

	async *stream(options: GenerateOptions): AsyncIterable<StreamChunk> {
		const pool = this.options.pool?.();
		if (
			pool !== undefined &&
			(await pool.owns(options.provider as ProviderId, options.model))
		) {
			yield* pool.stream(options);
			return;
		}
		yield* this.streamCore(options);
	}

	// Pool seam: stream through one specific account instead of the default.
	streamAccount(
		options: GenerateOptions,
		account: string,
	): AsyncIterable<StreamChunk> {
		return this.streamCore(options, account);
	}

	// Resolve a presentation id against the serving account, keeping legacy concrete ids usable.
	private async selectedOptions(
		options: GenerateOptions,
		account?: string,
	): Promise<{
		options: GenerateOptions;
		wireModel: string;
		profile?: DiscoveredModel["antigravity"];
	}> {
		if (!this.options.discovery) {
			return { options, wireModel: options.model };
		}
		const catalog = await this.catalogFor(account);
		const models = await catalog.resolve(() =>
			this.fetchCatalog(account, options.signal),
		);
		options.signal?.throwIfAborted();
		if (models === undefined) {
			throw new LlmError(
				"Antigravity model catalog is unavailable; refresh the subscription model list",
				"NO_ADAPTER",
			);
		}
		const group = groupAntigravityModels(models).find(
			(entry) => entry.id === options.model,
		);
		if (group?.variants === undefined) {
			return concreteModelSelection(options, models);
		}
		const configured = this.options.defaultEffortOf?.(options.model);
		const validDefault = group.reasoning?.efforts.some(
			(entry) => entry.id === configured,
		)
			? configured
			: group.reasoning?.defaultEffort;
		const effort = options.reasoningEffort ?? validDefault;
		const variant = selectAntigravityVariant(group, effort);
		const { reasoningEffort: _effort, ...generation } = options;
		return {
			// The variant encodes effort; do not also impose the unrelated legacy thinking budget.
			options: generation,
			wireModel: variant.id,
			...(variant.antigravity === undefined
				? {}
				: { profile: variant.antigravity }),
		};
	}

	private async *streamCore(
		options: GenerateOptions,
		account?: string,
	): AsyncIterable<StreamChunk> {
		const watchdog = idleWatchdog(
			options.signal,
			this.options.streamIdleTimeoutMs,
		);
		try {
			let session = await this.options.tokens.session(account);
			const messages = await resolveImages(
				options.messages,
				this.options.resolveAttachments?.(),
				watchdog.signal,
			);
			let selected = await this.selectedOptions(
				{ ...options, signal: watchdog.signal },
				account,
			);
			let payload = toAntigravityRequest(
				selected.options,
				messages,
				session.projectId,
				true,
				selected.wireModel,
				selected.profile,
			);
			let response = await requestAntigravityContent(
				session,
				payload,
				true,
				this.options.runtime,
				this.options.fetchFn,
				watchdog.signal,
			);
			if (response.status === 401) {
				this.clearAccountCatalog(account);
				session = await this.options.tokens.session(account, true);
				selected = await this.selectedOptions(
					{ ...options, signal: watchdog.signal },
					account,
				);
				payload = toAntigravityRequest(
					selected.options,
					messages,
					session.projectId,
					true,
					selected.wireModel,
					selected.profile,
				);
				response = await requestAntigravityContent(
					session,
					payload,
					true,
					this.options.runtime,
					this.options.fetchFn,
					watchdog.signal,
				);
			}
			if (!response.ok) {
				throw await httpLlmError(response, "Antigravity API");
			}
			if (response.body === null) {
				throw new LlmError(
					"Antigravity API returned no response body",
					EMPTY_RESPONSE_CODE,
				);
			}
			for await (const chunk of streamAntigravity(
				response.body,
				() => {
					watchdog.pulse();
				},
				this.options.resolveAttachments?.(),
				watchdog.signal,
			)) {
				yield withWireModel(chunk, selected.wireModel);
			}
		} catch (error) {
			throw mapFetchFailure("Antigravity API", error, watchdog, options.signal);
		} finally {
			watchdog.stop();
		}
	}

	// Non-stream forwarding seam used by tests and future DSH complete calls.
	async generate(options: GenerateOptions): Promise<StreamChunk[]> {
		const session = await this.options.tokens.session();
		const messages = await resolveImages(
			options.messages,
			this.options.resolveAttachments?.(),
			options.signal,
		);
		const selected = await this.selectedOptions(options);
		const response = await requestAntigravityContent(
			session,
			toAntigravityRequest(
				selected.options,
				messages,
				session.projectId,
				false,
				selected.wireModel,
				selected.profile,
			),
			false,
			this.options.runtime,
			this.options.fetchFn,
			options.signal,
		);
		if (!response.ok) {
			throw await httpLlmError(response, "Antigravity API");
		}
		return (
			await parseAntigravityResponse(
				parseAntigravityEvent(await response.json()),
				this.options.resolveAttachments?.(),
				options.signal,
			)
		).map((chunk) => withWireModel(chunk, selected.wireModel));
	}
}

/** Bind replay signatures to the effective variant, not just its presentation group. */
function withWireModel(chunk: StreamChunk, wireModel: string): StreamChunk {
	if (chunk.type !== "finish" || chunk.replayState === undefined) {
		return chunk;
	}
	const state = chunk.replayState as {
		response?: Record<string, unknown>;
		blocks?: unknown[];
	};
	return {
		...chunk,
		replayState: { ...state, response: { ...state.response, wireModel } },
	};
}
