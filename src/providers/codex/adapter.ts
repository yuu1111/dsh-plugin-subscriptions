/**
 * ChatGPT/Codex subscription provider: OAuth against auth.openai.com with the
 * Codex CLI client id, and streaming against the ChatGPT backend Responses
 * endpoint.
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
	ReasoningEffortId,
} from "@deepseek-ai/dsh-llm";
import type { CodexSession } from "../../auth/session-types.js";
import { DISCOVERY_TIMEOUT_MS, idleWatchdog } from "../../core/async.js";
import { httpLlmError, mapFetchFailure } from "../../core/errors.js";
import { proxiedFetch } from "../../core/http.js";
import type { ProviderId } from "../../core/provider-id.js";
import {
	DEFAULT_RATE_LIMIT_WAIT,
	DEFAULT_RETRY,
	subscriptionRetryPolicy,
} from "../../core/rate-limit.js";
import {
	CODEX_CONTEXT_WINDOW,
	CODEX_DEFAULT_MAX_TOKENS,
} from "../../settings/codex-budget-defaults.js";
import { resolveImages } from "../../translate/resolved.js";
import { toResponsesInput } from "../../translate/responses.js";
import { streamResponses } from "../../translate/responses-stream.js";
import { AccountCatalogSet } from "../base/account-catalogs.js";
import { unionAccountCatalogs } from "../base/accounts.js";
import {
	discoverOrRetryAuth,
	isDiscoveryAborted,
	isDiscoveryAuthFailure,
	isMissingOrInvalidCredential,
	type ModelCatalogCache,
} from "../base/catalog-cache.js";
import type { DiscoveredModel } from "../base/models.js";
import { discoverAcrossAccounts, mergeReasoning } from "../base/models.js";
import { codexClientVersion, fetchCodexModels } from "./catalog.js";
import { CODEX_API_URL } from "./constants.js";
import { codexRateLimitReset } from "./errors.js";
import type { CodexAdapterOptions } from "./options.js";
import { codexRequestBody, projectCodexMessages } from "./request.js";
import { deterministicSessionId } from "./session-id.js";

const CODEX_EFFORTS = [
	{ id: ReasoningEffortId("minimal"), name: "Minimal" },
	{ id: ReasoningEffortId("low"), name: "Low" },
	{ id: ReasoningEffortId("medium"), name: "Medium" },
	{ id: ReasoningEffortId("high"), name: "High" },
	{ id: ReasoningEffortId("xhigh"), name: "Extra High" },
] as const;
const CODEX_DEFAULT_EFFORT = ReasoningEffortId("high");
/** Every gpt-5.x codex model accepts image input. */
const CODEX_MODALITIES: readonly ("text" | "image")[] = ["text", "image"];

/**
 * Codex wire adapter: one instance serves the `codex` provider route.
 */
export class CodexAdapter extends LlmAdapter {
	private readonly catalogs: AccountCatalogSet;

	constructor(private readonly options: CodexAdapterOptions) {
		super();
		codexClientVersion(options.clientVersion);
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
		const version =
			this.options.clientVersion ??
			(await this.options.resolveClientVersion?.());
		signal?.throwIfAborted();
		return fetchCodexModels(
			await this.options.tokens.session(account),
			this.options.fetchFn,
			signal,
			version,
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

	// Picker rows for discovered entries (the wire id doubles as the route id).
	private listed(
		provider: string,
		models: readonly DiscoveredModel[],
	): LlmModelInfo[] {
		return models.map(
			(model) =>
				({
					provider,
					id: model.id,
					name: model.name,
					...(model.description === undefined
						? {}
						: { description: model.description }),
					inputModalities: CODEX_MODALITIES,
					...(model.priority === undefined ? {} : { priority: model.priority }),
				}) as LlmModelInfo,
		);
	}

	// The last catalog one account successfully listed, without any network.
	// Routing asks for this when live discovery times out: an account that
	// listed a model minutes ago is still a better answer than "no models".
	async lastKnownOwnModels(
		provider: string,
		account: string,
	): Promise<readonly LlmModelInfo[] | undefined> {
		if (
			!this.options.discovery ||
			!(await this.options.tokens.hasSession(account))
		) {
			return undefined;
		}
		const known = (await this.catalogFor(account)).lastKnown();
		return known === undefined ? undefined : this.listed(provider, known);
	}

	override providerInfo(provider: string): LlmProviderInfo {
		return { id: provider, name: "ChatGPT (Codex)" };
	}

	override providerRetryPolicy(provider: string) {
		return subscriptionRetryPolicy(
			DEFAULT_RETRY,
			this.options.rateLimit ?? DEFAULT_RATE_LIMIT_WAIT,
			`codex: provider "${provider}" retryPolicy`,
		);
	}

	private staticModels(provider: string): LlmModelInfo[] {
		return this.options.models.map((model) => ({
			provider,
			id: model.id,
			name: model.name ?? model.id,
			inputModalities: model.inputModalities ?? CODEX_MODALITIES,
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

	// The union of every stored account's catalog.
	// @param provider - the provider route.
	// @param signal - caller cancellation.
	// @param preferCached - answer from a cached catalog when one exists.
	// @returns the merged catalog, empty when no account is stored.
	private async listAllAccountModels(
		provider: string,
		signal: AbortSignal | undefined,
		preferCached: boolean,
	): Promise<readonly LlmModelInfo[]> {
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
				timeoutMs: this.options.discoveryTimeoutMs ?? DISCOVERY_TIMEOUT_MS,
				...(signal === undefined ? {} : { signal }),
			},
		);
	}

	// The provider's own catalog: union of every account, or one account when named.
	async listOwnModels(
		provider: string,
		account?: string,
		signal?: AbortSignal,
		preferCached = false,
	): Promise<readonly LlmModelInfo[]> {
		if (account === undefined) {
			return this.listAllAccountModels(provider, signal, preferCached);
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
			const discovered = await catalog.get(
				() =>
					discoverOrRetryAuth(
						(force) => this.options.tokens.session(account, force),
						catalog,
						() => this.fetchCatalog(account, signal),
					),
				preferCached,
			);
			return this.listed(provider, discovered);
		} catch (error: unknown) {
			// A cancelled discovery must not fall back to the static catalog — the
			// caller (pool assembly) treats abort as "this account sits out".
			if (isDiscoveryAborted(error, signal)) {
				throw error;
			}
			// A permanent refresh failure deletes the stored session: the provider
			// is logged out, so hide it instead of showing a stale static catalog.
			if (isMissingOrInvalidCredential(error)) {
				return [];
			}
			// The backend rejected the token again right after a forced refresh:
			// the login is revoked server-side. Listing the built-in catalog here
			// would route requests to a dead account and show phantom models.
			if (isDiscoveryAuthFailure(error)) {
				const who =
					(await this.options.tokens.peek(account))?.emailAddress ??
					account ??
					"default account";
				this.options.onWarn?.(
					`codex rejected the login of ${who}; hiding its models until it logs in again (${errorChain(error)})`,
				);
				return [];
			}
			// A transient failure (network, 5xx, timeout) must not demote a
			// working account to the built-in catalog, which lags the backend by
			// generations: the last successful discovery is the truthful answer.
			const known = catalog.lastKnown();
			if (known !== undefined) {
				this.options.onWarn?.(
					`codex model discovery failed; using the last discovered catalog (${errorChain(error)})`,
				);
				return this.listed(provider, known);
			}
			this.options.onWarn?.(
				`codex model discovery failed; using the built-in catalog (${errorChain(error)})`,
			);
			return this.staticModels(provider);
		}
	}

	// The discovered entry for one model. Resolved through the cache's
	// stale-while-revalidate path so capability metadata stays stable across a
	// long conversation: a discovered-only effort (one missing from the static
	// CODEX_EFFORTS list) selected by the user must not vanish — and fail the
	// call — just because the TTL lapsed mid-turn.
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

	// Whether the discovered catalog advertises a fast tier for this model.
	async supportsFastTier(model: string, account?: string): Promise<boolean> {
		return (await this.discovered(model, account))?.fastTier === true;
	}

	// Ids of every discovered model with a fast tier (the Speed toggle's visibility list).
	async fastCapableModels(): Promise<string[]> {
		if (!this.options.discovery) {
			return [];
		}
		// Not logged in → no fast models, so the Speed toggle hides after logout
		// (mirrors the listModels guard above). Union every account: a fast-capable
		// model only the non-default lists (e.g. gpt-5.6-sol) must still show Speed.
		const accounts = (await this.options.tokens.list()).map(
			(entry) => entry.key,
		);
		if (accounts.length === 0) {
			return [];
		}
		const seen = new Set<string>();
		const ids: string[] = [];
		for (const account of accounts) {
			try {
				const catalog = await this.catalogFor(account);
				const models = await catalog.resolve(() => this.fetchCatalog(account));
				for (const model of models ?? []) {
					if (model.fastTier !== true || seen.has(model.id)) {
						continue;
					}
					seen.add(model.id);
					ids.push(model.id);
				}
			} catch {
				// sit out
			}
		}
		return ids;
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
		// Discovered metadata (when discovery is on) wins over the static entry;
		// the static entry wins over the built-in defaults. A configured default
		// effort merges over both.
		const discovered = await this.discovered(model, account);
		const configured = this.options.models.find((entry) => entry.id === model);
		// `extendable` only while falling back to the built-in list: that one is
		// known to trail the backend, so a configured level it omits still has to
		// be selectable. A discovered catalog is the truth about what the model
		// accepts, and a stale override must not be forced onto every request.
		const reasoning = mergeReasoning(
			this.options.defaultEffortOf?.(model),
			discovered?.reasoning ?? {
				efforts: CODEX_EFFORTS,
				defaultEffort: CODEX_DEFAULT_EFFORT,
			},
			{ extendable: discovered?.reasoning === undefined },
		);
		return {
			provider,
			id: model,
			name: discovered?.name ?? configured?.name ?? model,
			...(discovered?.description === undefined
				? {}
				: { description: discovered.description }),
			inputModalities: configured?.inputModalities ?? CODEX_MODALITIES,
			context: { contextWindow: await this.contextWindowFor(model, account) },
			defaultMaxTokens:
				configured?.maxTokens ??
				this.options.defaultMaxTokens?.() ??
				CODEX_DEFAULT_MAX_TOKENS,
			...(reasoning === undefined ? {} : { reasoning }),
		};
	}

	// Account-specific bounds; absent maximum conservatively keeps the advertised default.
	async contextLimits(
		model: string,
		account?: string,
	): Promise<{ default: number; max: number }> {
		const discovered = await this.discovered(model, account);
		const configured = this.options.models.find((entry) => entry.id === model);
		const fallback =
			discovered?.contextWindow ??
			configured?.contextWindow ??
			CODEX_CONTEXT_WINDOW;
		return { default: fallback, max: discovered?.maxContextWindow ?? fallback };
	}

	private async contextWindowFor(
		model: string,
		account?: string,
	): Promise<number> {
		const limits = await this.contextLimits(model, account);
		const requested =
			this.options.contextWindowOf?.(model) ??
			this.options.defaultContextWindow?.() ??
			limits.default;
		return Math.min(requested, limits.max);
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
				throw await httpLlmError(response, "codex API", {
					rateLimitReset: codexRateLimitReset,
					...(this.options.onWarn === undefined
						? {}
						: { onWarn: this.options.onWarn }),
				});
			}
			if (response.body === null) {
				throw new LlmError(
					"codex API returned no response body",
					EMPTY_RESPONSE_CODE,
				);
			}
			yield* streamResponses(response.body, () => {
				watchdog.pulse();
			});
		} catch (error: unknown) {
			throw mapFetchFailure("codex API", error, watchdog, options.signal);
		} finally {
			watchdog.stop();
		}
	}

	private async request(
		options: GenerateOptions,
		session: CodexSession,
		signal: AbortSignal,
	): Promise<Response> {
		const messages = await resolveImages(
			projectCodexMessages(options.messages),
			this.options.resolveAttachments?.(),
			signal,
		);
		const fast =
			this.options.speedFor !== undefined &&
			(await this.options.speedFor(options.sessionId, options.model));
		const body = codexRequestBody(
			options,
			toResponsesInput(messages, options.system),
			fast,
		);
		return proxiedFetch(CODEX_API_URL, {
			method: "POST",
			headers: {
				authorization: `Bearer ${session.accessToken}`,
				"chatgpt-account-id": session.accountId,
				originator: "codex_cli_rs",
				"session-id": deterministicSessionId(options.sessionId),
				accept: "text/event-stream",
				"content-type": "application/json",
				...attributionHeaders(),
			},
			body: JSON.stringify(body),
			signal,
		});
	}
}
