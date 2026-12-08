/**
 * Claude Pro/Max subscription provider: OAuth against claude.ai /
 * platform.claude.com with the Claude Code client id, and streaming against
 * the Anthropic Messages API with the Claude Code identity headers.
 */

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
} from "@deepseek-ai/dsh-llm";
import type { ClaudeSession } from "../../auth/session-types.js";
import { DISCOVERY_TIMEOUT_MS, idleWatchdog } from "../../core/async.js";
import { httpLlmError, mapFetchFailure } from "../../core/errors.js";
import { proxiedFetch } from "../../core/http.js";
import type { ProviderId } from "../../core/provider-id.js";
import {
	DEFAULT_RATE_LIMIT_WAIT,
	DEFAULT_RETRY,
	subscriptionRetryPolicy,
} from "../../core/rate-limit.js";
import { streamAnthropic } from "../../translate/anthropic-stream.js";
import { isRefusedThinkingError } from "../../translate/anthropic-thinking.js";
import type { ThinkingBinding } from "../../translate/anthropic-types.js";
import {
	hostSupportsImageOffload,
	IMAGE_OFFLOAD_REQUIRED,
	requiredImageOffloadCount,
	resolveImages,
} from "../../translate/resolved.js";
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
import { claudeMaxTokens, fetchClaudeModels } from "./catalog.js";
import { claudeCliUserAgent, localClaudeCliVersion } from "./cli-identity.js";
import {
	CLAUDE_API_URL,
	CLAUDE_BETA_FALLBACK,
	CLAUDE_CONTEXT_WINDOW,
} from "./constants.js";
import { claudeRateLimitReset } from "./errors.js";
import type { ClaudeAdapterOptions } from "./options.js";
import {
	CLAUDE_IMAGE_LIMIT,
	CLAUDE_REQUEST_IMAGE_BUDGET,
	CLAUDE_THINKING_BINDING_BETA,
	claudeRequest,
} from "./request.js";

const CLAUDE_BETA_FLAGS = CLAUDE_BETA_FALLBACK;

/** The Claude 4.5 family accepts image input. */
const CLAUDE_MODALITIES: readonly ("text" | "image")[] = ["text", "image"];

/**
 * Claude wire adapter: one instance serves the `claude` provider route.
 */
export class ClaudeAdapter extends LlmAdapter {
	private readonly catalogs: AccountCatalogSet;

	constructor(private readonly options: ClaudeAdapterOptions) {
		super();
		this.catalogs = new AccountCatalogSet({
			catalogStore: options.catalogStore,
			accountCatalogStore: options.accountCatalogStore,
			onCatalogChanged: options.onCatalogChanged,
			defaultAccount: () => options.tokens.defaultAccount(),
		});
	}

	private async fetchCatalog(
		account?: string,
		signal?: AbortSignal,
	): Promise<DiscoveredModel[]> {
		return fetchClaudeModels(
			await this.options.tokens.session(account),
			this.options.fetchFn,
			signal,
			this.options.resolveCliVersion,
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

	private async discovered(
		model: string,
	): Promise<DiscoveredModel | undefined> {
		if (!this.options.discovery) {
			return undefined;
		}
		const accounts = (await this.options.tokens.list()).map(
			(entry) => entry.key,
		);
		return discoverAcrossAccounts(accounts, async (account) => {
			const catalog = await this.catalogFor(account);
			const models = await catalog.resolve(() => this.fetchCatalog(account));
			return models?.find((entry) => entry.id === model);
		});
	}

	private staticModels(provider: string): LlmModelInfo[] {
		return this.options.models.map((model) => ({
			provider,
			id: model.id,
			name: model.name ?? model.id,
			inputModalities: model.inputModalities ?? CLAUDE_MODALITIES,
		}));
	}

	override providerInfo(provider: string): LlmProviderInfo {
		return { id: provider, name: "Claude (Subscription)" };
	}

	override providerRetryPolicy(provider: string) {
		return subscriptionRetryPolicy(
			DEFAULT_RETRY,
			this.options.rateLimit ?? DEFAULT_RATE_LIMIT_WAIT,
			`claude: provider "${provider}" retryPolicy`,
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
		if (!(await this.options.tokens.hasSession(account))) {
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
			return models.map((model) => ({
				provider,
				id: model.id,
				name: model.name,
				inputModalities: CLAUDE_MODALITIES,
			}));
		} catch (error: unknown) {
			if (isDiscoveryAborted(error, signal)) {
				throw error;
			}
			if (isMissingOrInvalidCredential(error)) {
				return [];
			}
			this.options.onWarn?.(
				`claude model discovery failed; using the built-in catalog (${errorChain(error)})`,
			);
			return this.staticModels(provider);
		}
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
	): Promise<LlmResolvedModelInfo> {
		const disc = await this.discovered(model);
		const configured = this.options.models.find((entry) => entry.id === model);
		const reasoning = mergeReasoning(
			this.options.defaultEffortOf?.(model),
			disc?.reasoning,
		);
		return {
			provider,
			id: model,
			name: disc?.name ?? configured?.name ?? model,
			inputModalities: configured?.inputModalities ?? CLAUDE_MODALITIES,
			context: {
				contextWindow:
					disc?.contextWindow ??
					configured?.contextWindow ??
					CLAUDE_CONTEXT_WINDOW,
			},
			defaultMaxTokens: claudeMaxTokens(configured, disc),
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
			let sent = await this.request(options, session, watchdog.signal);
			if (sent.response.status === 401) {
				session = await this.options.tokens.session(account, true);
				sent = await this.request(options, session, watchdog.signal);
			}
			let failure = sent.response.ok
				? undefined
				: await this.failure(sent.response);
			if (
				failure !== undefined &&
				sent.replayedThinking > 0 &&
				isRefusedThinkingError(failure)
			) {
				// The API refused a replayed thinking block (an invalid signature, or a
				// prefix it no longer matches). Resending the same body fails the same
				// way, so send the turn once without replayed thinking; the response
				// records the refusal, so no thinking from before it is sent again.
				this.options.onWarn?.(
					`claude: replayed thinking was refused; retrying without it (${failure.message.slice(0, 200)})`,
				);
				sent = await this.request(options, session, watchdog.signal, false);
				failure = sent.response.ok
					? undefined
					: await this.failure(sent.response);
			}
			if (failure !== undefined) {
				throw failure;
			}
			if (sent.response.body === null) {
				throw new LlmError(
					"claude API returned no response body",
					EMPTY_RESPONSE_CODE,
				);
			}
			yield* streamAnthropic(
				sent.response.body,
				() => {
					watchdog.pulse();
				},
				sent.binding,
			);
		} catch (error: unknown) {
			throw mapFetchFailure("claude API", error, watchdog, options.signal);
		} finally {
			watchdog.stop();
		}
	}

	// `display: 'summarized'` is set explicitly on both shapes: `adaptive`-type
	// models default to `display: 'omitted'`, which returns thinking blocks with
	// an empty `thinking` field — without this override the "Think" panel would
	// always render empty even though real reasoning (and billed thinking_tokens)
	// ran.
	private thinkingParam(
		thinkingType: "enabled" | "adaptive" | undefined,
		maxTokens: number,
	): Record<string, unknown> | undefined {
		if (thinkingType === "adaptive") {
			return { type: "adaptive", display: "summarized" };
		}
		if (thinkingType === "enabled") {
			const budget = Math.min(
				Math.max(1_024, Math.floor(maxTokens * 0.5)),
				maxTokens - 100,
			);
			if (budget < 1_024) {
				return undefined;
			}
			return { type: "enabled", budget_tokens: budget, display: "summarized" };
		}
		return undefined;
	}

	private failure(response: Response): Promise<LlmError> {
		return httpLlmError(response, "claude API", {
			rateLimitReset: claudeRateLimitReset,
			...(this.options.onWarn === undefined
				? {}
				: { onWarn: this.options.onWarn }),
		});
	}

	private async request(
		options: GenerateOptions,
		session: ClaudeSession,
		signal: AbortSignal,
		replayThinking = true,
	): Promise<{
		response: Response;
		binding: ThinkingBinding;
		replayedThinking: number;
	}> {
		const messages = await resolveImages(
			options.messages,
			this.options.resolveAttachments?.(),
			signal,
			CLAUDE_IMAGE_LIMIT,
			this.options.resolveHostPathMapper?.(),
		);
		if (hostSupportsImageOffload()) {
			const offloadImages = requiredImageOffloadCount(
				messages,
				CLAUDE_REQUEST_IMAGE_BUDGET,
			);
			if (offloadImages > 0) {
				// Older dsh-llm option types lack `offloadImages`; 0.2+ hosts read it.
				throw new LlmError(
					`claude request images exceed the ${CLAUDE_REQUEST_IMAGE_BUDGET}-byte base64 budget; ` +
						`${offloadImages} more oldest image(s) must be offloaded`,
					IMAGE_OFFLOAD_REQUIRED,
					{ offloadImages } as ErrorOptions,
				);
			}
		}
		const disc = await this.discovered(options.model);
		const maxTokens =
			options.maxTokens ??
			claudeMaxTokens(
				this.options.models.find((entry) => entry.id === options.model),
				disc,
			);
		const thinking = this.thinkingParam(disc?.thinkingType, maxTokens);
		const effort =
			options.reasoningEffort !== undefined && disc?.reasoning !== undefined
				? String(options.reasoningEffort)
				: undefined;
		const cacheTtl =
			this.options.promptCacheTtlOverride?.() ?? this.options.promptCacheTtl;
		const built = claudeRequest(
			options,
			messages,
			maxTokens,
			thinking,
			effort,
			cacheTtl,
			replayThinking,
			this.options.deferToolPatterns?.() ?? [],
		);
		const bound =
			(built.body.thinking as Record<string, unknown> | undefined)
				?.block_binding !== undefined;
		const cliVersion = await (
			this.options.resolveCliVersion ?? localClaudeCliVersion
		)();
		const response = await proxiedFetch(CLAUDE_API_URL, {
			method: "POST",
			headers: {
				authorization: `Bearer ${session.accessToken}`,
				"anthropic-version": "2023-06-01",
				// `block_binding` is only accepted alongside its beta.
				"anthropic-beta": bound
					? `${CLAUDE_BETA_FLAGS},${CLAUDE_THINKING_BINDING_BETA}`
					: CLAUDE_BETA_FLAGS,
				"user-agent": claudeCliUserAgent(cliVersion),
				"x-app": "cli",
				"anthropic-dangerous-direct-browser-access": "true",
				accept: "text/event-stream",
				"content-type": "application/json",
			},
			body: JSON.stringify(built.body),
			signal,
		});
		return {
			response,
			binding: built.binding,
			replayedThinking: built.replayedThinking,
		};
	}
}
