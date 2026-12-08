/**
 * Grok (X Premium / xAI) subscription provider: OIDC-discovered OAuth against
 * auth.x.ai with the Grok CLI client id, and streaming against the xAI
 * Responses-style endpoint.
 */

import type {
	GenerateOptions,
	LlmModelInfo,
	LlmProviderInfo,
	LlmResolvedModelInfo,
	StreamChunk,
} from "@deepseek-ai/dsh-llm";
import {
	attributionHeaders,
	EMPTY_RESPONSE_CODE,
	errorChain,
	LlmAdapter,
	LlmError,
} from "@deepseek-ai/dsh-llm";
import type { GrokSession } from "../../auth/session-types.js";
import { DISCOVERY_TIMEOUT_MS, idleWatchdog } from "../../core/async.js";
import { httpLlmError, mapFetchFailure } from "../../core/errors.js";
import { proxiedFetch } from "../../core/http.js";
import type { ProviderId } from "../../core/provider-id.js";
import {
	DEFAULT_RATE_LIMIT_WAIT,
	DEFAULT_RETRY,
	subscriptionRetryPolicy,
} from "../../core/rate-limit.js";
import { resolveImages } from "../../translate/resolved.js";
import { toResponsesInput } from "../../translate/responses.js";
import { streamResponses } from "../../translate/responses-stream.js";
import { AccountCatalogSet } from "../base/account-catalogs.js";
import { unionAccountCatalogs } from "../base/accounts.js";
import {
	discoverOrRetryAuth,
	isDiscoveryAborted,
	isMissingOrInvalidCredential,
	type ModelCatalogCache,
} from "../base/catalog-cache.js";
import type { DiscoveredModel, ModelEntry } from "../base/models.js";
import { discoverAcrossAccounts, mergeReasoning } from "../base/models.js";
import { fetchGrokModels } from "./catalog.js";
import {
	GROK_API_URL,
	GROK_CONTEXT_WINDOW,
	GROK_DEFAULT_MAX_TOKENS,
} from "./constants.js";
import { grokRateLimitReset } from "./errors.js";
import type { GrokAdapterOptions } from "./options.js";
import { grokRequestBody } from "./request.js";

/**
 * Input modalities for one grok model: chat models (grok-4 family) accept
 * images; code and embedding models are text-only.
 */
function grokModalities(id: string): readonly ("text" | "image")[] {
	return /code|embed/i.test(id) ? ["text"] : ["text", "image"];
}

/** Advertised default window, largest selectable tier, and tiers for one resolved model. */
function grokContextBounds(
	discovered: DiscoveredModel | undefined,
	configured: ModelEntry | undefined,
): { default: number; max: number; options?: number[] } {
	const fallback =
		discovered?.contextWindow ??
		configured?.contextWindow ??
		GROK_CONTEXT_WINDOW;
	const options = discovered?.contextWindowOptions ?? [];
	return {
		default: fallback,
		max: Math.max(fallback, ...options),
		...(options.length === 0 ? {} : { options: [...options] }),
	};
}

/**
 * Grok wire adapter: one instance serves the `grok` provider route.
 */
export class GrokAdapter extends LlmAdapter {
	private readonly catalogs: AccountCatalogSet;

	constructor(private readonly options: GrokAdapterOptions) {
		super();
		this.catalogs = new AccountCatalogSet({
			catalogStore: options.catalogStore,
			accountCatalogStore: options.accountCatalogStore,
			onCatalogChanged: options.onCatalogChanged,
			defaultAccount: () => options.tokens.defaultAccount(),
		});
	}

	// Discovery fetcher: resolves the session through the refresh-aware path.
	private async fetchCatalog(
		account?: string,
		signal?: AbortSignal,
	): Promise<DiscoveredModel[]> {
		const lastKnown = await this.catalogs.lastKnown(account);
		return fetchGrokModels(
			await this.options.tokens.session(account),
			this.options.fetchFn,
			this.options.onWarn,
			lastKnown,
			signal,
		);
	}

	// Drop cached catalogs after login/logout so the next list does not reuse a stale plan.
	clearAccountCatalog(account?: string): void {
		this.catalogs.clear(account);
	}

	// Default and secondary accounts each seed their own persisted catalog.
	private catalogFor(account?: string): Promise<ModelCatalogCache> {
		return this.catalogs.catalogFor(account);
	}

	private listed(
		provider: string,
		discovered: readonly DiscoveredModel[],
	): LlmModelInfo[] {
		return discovered.map((model) => ({
			provider,
			id: model.id,
			name: model.name,
			...(model.description === undefined
				? {}
				: { description: model.description }),
			inputModalities: grokModalities(model.id),
		}));
	}

	override providerInfo(provider: string): LlmProviderInfo {
		return { id: provider, name: "Grok (Subscription)" };
	}

	override providerRetryPolicy(provider: string) {
		return subscriptionRetryPolicy(
			DEFAULT_RETRY,
			this.options.rateLimit ?? DEFAULT_RATE_LIMIT_WAIT,
			`grok: provider "${provider}" retryPolicy`,
		);
	}

	private staticModels(provider: string): LlmModelInfo[] {
		return this.options.models.map((model) => ({
			provider,
			id: model.id,
			name: model.name ?? model.id,
			inputModalities: model.inputModalities ?? grokModalities(model.id),
		}));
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
		if (!(await this.options.tokens.hasSession(account))) {
			return [];
		}
		if (!this.options.discovery) {
			return this.staticModels(provider);
		}
		const catalog = await this.catalogFor(account);
		try {
			// The fetcher runs only on a cache miss, and resolves the session
			// through the refresh-aware path so an expired access token renews here
			// instead of failing discovery into the static fallback.
			return this.listed(
				provider,
				await catalog.get(
					() =>
						discoverOrRetryAuth(
							(force) => this.options.tokens.session(account, force),
							catalog,
							() => this.fetchCatalog(account, signal),
						),
					preferCached,
				),
			);
		} catch (error: unknown) {
			if (isDiscoveryAborted(error, signal)) {
				throw error;
			}
			// A permanent refresh failure deletes the stored session: the provider
			// is logged out, so hide it instead of showing a stale static catalog.
			if (isMissingOrInvalidCredential(error)) {
				return [];
			}
			this.options.onWarn?.(
				`grok model discovery failed; using the built-in catalog (${errorChain(error)})`,
			);
			return this.staticModels(provider);
		}
	}

	// The discovered entry for one model. Resolved through the cache's
	// stale-while-revalidate path: capability metadata must stay stable across
	// a long conversation — a session that selected a reasoning effort calls
	// this on EVERY step, and forgetting the efforts just because the TTL
	// lapsed mid-turn would fail the call with UNSUPPORTED_REASONING_EFFORT
	// before provider I/O.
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
		return discoverAcrossAccounts(accounts, async (account) => {
			const catalog = await this.catalogFor(account);
			const models = await catalog.resolve(() => this.fetchCatalog(account));
			return models?.find((entry) => entry.id === model);
		});
	}

	// The advertised default window, the largest selectable tier, and the tiers
	// themselves for one model (optionally scoped to one account). The tiers
	// come from the live CLI catalog; an absent list means the advertised
	// default is the only choice, so a user override can only shrink the budget
	// in that case.
	async contextLimits(
		model: string,
		account?: string,
	): Promise<{ default: number; max: number; options?: number[] }> {
		return grokContextBounds(
			await this.discovered(model, account),
			this.options.models.find((entry) => entry.id === model),
		);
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
		const bounds = grokContextBounds(discovered, configured);
		// Efforts come from the discovered CLI catalog; models it does not
		// cover expose none, so the harness rejects explicit efforts before
		// provider I/O instead of the API 400ing. A configured default effort
		// still merges in: the picker then preselects it even for models the
		// CLI catalog does not cover.
		const reasoning = mergeReasoning(
			this.options.defaultEffortOf?.(model),
			discovered?.reasoning,
		);
		return {
			provider,
			id: model,
			name: discovered?.name ?? configured?.name ?? model,
			...(discovered?.description === undefined
				? {}
				: { description: discovered.description }),
			inputModalities: configured?.inputModalities ?? grokModalities(model),
			context: {
				contextWindow: Math.min(
					this.options.contextWindowOf?.(model) ?? bounds.default,
					bounds.max,
				),
			},
			defaultMaxTokens: configured?.maxTokens ?? GROK_DEFAULT_MAX_TOKENS,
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
			let response = await this.request(options, session, watchdog.signal);
			if (response.status === 401) {
				// One forced refresh + retry on an unexpired-but-rejected token.
				session = await this.options.tokens.session(account, true);
				response = await this.request(options, session, watchdog.signal);
			}
			if (!response.ok) {
				throw await httpLlmError(response, "grok API", {
					rateLimitReset: grokRateLimitReset,
					...(this.options.onWarn === undefined
						? {}
						: { onWarn: this.options.onWarn }),
				});
			}
			if (response.body === null) {
				throw new LlmError(
					"grok API returned no response body",
					EMPTY_RESPONSE_CODE,
				);
			}
			yield* streamResponses(response.body, () => {
				watchdog.pulse();
			});
		} catch (error: unknown) {
			throw mapFetchFailure("grok API", error, watchdog, options.signal);
		} finally {
			watchdog.stop();
		}
	}

	private async request(
		options: GenerateOptions,
		session: GrokSession,
		signal: AbortSignal,
	): Promise<Response> {
		const messages = await resolveImages(
			options.messages,
			this.options.resolveAttachments?.(),
			signal,
		);
		const body = grokRequestBody(
			options,
			toResponsesInput(messages, options.system),
		);
		return proxiedFetch(GROK_API_URL, {
			method: "POST",
			headers: {
				authorization: `Bearer ${session.accessToken}`,
				accept: "text/event-stream",
				"content-type": "application/json",
				...attributionHeaders(),
			},
			body: JSON.stringify(body),
			signal,
		});
	}
}
