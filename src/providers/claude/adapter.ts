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
	IMAGE_OFFLOAD_REQUIRED_CODE,
	LlmError,
} from "@deepseek-ai/dsh-llm";
import type { ClaudeSession } from "../../auth/session-types.js";
import { idleWatchdog } from "../../core/async.js";
import { httpLlmError, mapFetchFailure } from "../../core/errors.js";
import { proxiedFetch } from "../../core/http.js";
import type { ProviderId } from "../../core/provider-id.js";
import {
	DEFAULT_RETRY,
	subscriptionRetryPolicy,
} from "../../core/rate-limit.js";
import { streamAnthropic } from "../../translate/anthropic/stream.js";
import { isRefusedThinkingError } from "../../translate/anthropic/thinking.js";
import type { ThinkingBinding } from "../../translate/anthropic/types.js";
import {
	CLAUDE_REQUEST_IMAGE_BUDGET,
	resolveClaudeImages,
} from "../../translate/resolved.js";
import { AccountCatalogSet } from "../base/account-catalogs.js";
import {
	type AccountAwareAdapter,
	unionAccountCatalogs,
} from "../base/accounts.js";
import {
	discoverOrRetryAuth,
	isDiscoveryAborted,
	isMissingOrInvalidCredential,
	type ModelCatalogCache,
} from "../base/catalog-cache.js";
import type { DiscoveredModel } from "../base/models.js";
import { discoverAcrossAccounts, mergeReasoning } from "../base/models.js";
import { claudeMaxTokens, fetchClaudeModels } from "./catalog.js";
import { claudeCliUserAgent } from "./cli-identity.js";
import {
	CLAUDE_API_URL,
	CLAUDE_BETA_FALLBACK,
	CLAUDE_CONTEXT_WINDOW,
} from "./constants.js";
import { claudeRateLimitReset } from "./errors.js";
import {
	CLAUDE_FAST_MODE_BETA,
	claudeSupportsFastMode,
	fastModeCooldown,
} from "./fast-mode.js";
import type { ClaudeAdapterOptions } from "./options.js";
import { CLAUDE_THINKING_BINDING_BETA, claudeRequest } from "./request.js";

const CLAUDE_BETA_FLAGS = CLAUDE_BETA_FALLBACK;

/**
 * Claude 4.5 ファミリーは画像入力に対応する
 */
const CLAUDE_MODALITIES: readonly ("text" | "image")[] = ["text", "image"];

/**
 * Claude の通信アダプター
 */
export class ClaudeAdapter implements AccountAwareAdapter {
	private readonly catalogs: AccountCatalogSet;
	private readonly fastCooldowns = new Map<string, Map<string, number>>();

	constructor(private readonly options: ClaudeAdapterOptions) {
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
			signal,
			this.options.resolveCliVersion,
		);
	}

	clearAccountCatalog(account?: string): void {
		this.catalogs.clear(account);
		this.clearFastCooldown(account);
	}

	clearFastCooldown(account?: string, model?: string): void {
		for (const [key, cooldowns] of this.fastCooldowns) {
			if (account !== undefined && account !== key) {
				continue;
			}
			if (model !== undefined) {
				cooldowns.delete(model);
			}
			if (model === undefined || cooldowns.size === 0) {
				this.fastCooldowns.delete(key);
			}
		}
	}

	private fastCoolingDown(account: string, model: string): boolean {
		const until = this.fastCooldowns.get(account)?.get(model);
		if (until !== undefined && Date.now() < until) {
			return true;
		}
		if (until !== undefined) {
			this.clearFastCooldown(account, model);
		}
		return false;
	}

	private noteFastRefusal(
		account: string,
		model: string,
		duration: number,
	): void {
		const cooldowns =
			this.fastCooldowns.get(account) ?? new Map<string, number>();
		cooldowns.set(model, Date.now() + duration);
		this.fastCooldowns.set(account, cooldowns);
	}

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

	providerInfo(provider: string): LlmProviderInfo {
		return { id: provider, name: "Claude (Subscription)" };
	}

	providerRetryPolicy(provider: string) {
		return subscriptionRetryPolicy(
			DEFAULT_RETRY,
			this.options.rateLimit,
			`claude: provider "${provider}" retryPolicy`,
		);
	}

	async listModels(provider: string): Promise<readonly LlmModelInfo[]> {
		const own = await this.listOwnModels(provider, undefined, undefined, true);
		const pool = this.options.pool();
		if (pool === undefined) {
			return own;
		}
		const extra = await pool.modelsForProvider(provider as ProviderId);
		const seen = new Set(own.map((model) => model.id));
		return [...own, ...extra.filter((model) => !seen.has(model.id))];
	}

	async listOwnModels(
		provider: string,
		account: string | undefined,
		signal: AbortSignal | undefined,
		preferCached: boolean,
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
				signal,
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
			this.options.onWarn(
				`claude model discovery failed; using the built-in catalog (${errorChain(error)})`,
			);
			return this.staticModels(provider);
		}
	}

	async fastCapableModels(account?: string): Promise<string[]> {
		if (
			account !== undefined &&
			!(await this.options.tokens.hasSession(account))
		) {
			return [];
		}
		const accounts =
			account === undefined
				? (await this.options.tokens.list()).map((entry) => entry.key)
				: [account];
		if (accounts.length === 0) {
			return [];
		}
		const catalogs = this.options.discovery
			? await Promise.all(
					accounts.map(async (key) => {
						const catalog = await this.catalogFor(key);
						return (
							(await catalog.resolve(() =>
								discoverOrRetryAuth(
									(force) => this.options.tokens.session(key, force),
									catalog,
									() => this.fetchCatalog(key),
								),
							)) ?? []
						);
					}),
				)
			: [this.options.models];
		return [
			...new Set(
				catalogs.flatMap((models) =>
					models.map(({ id }) => id).filter(claudeSupportsFastMode),
				),
			),
		];
	}

	async resolveModel(
		provider: string,
		model: string,
	): Promise<LlmResolvedModelInfo> {
		const pool = this.options.pool();
		if (
			pool !== undefined &&
			(await pool.owns(provider as ProviderId, model))
		) {
			return pool.resolveModel(provider, model);
		}
		return this.resolveOwnModel(provider, model);
	}

	async resolveOwnModel(
		provider: string,
		model: string,
	): Promise<LlmResolvedModelInfo> {
		const disc = await this.discovered(model);
		const configured = this.options.models.find((entry) => entry.id === model);
		const reasoning = mergeReasoning(
			this.options.defaultEffortOf(model),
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

	async *streamAccount(
		options: GenerateOptions,
		account: string,
	): AsyncIterable<StreamChunk> {
		const watchdog = idleWatchdog(
			options.signal,
			this.options.streamIdleTimeoutMs,
		);
		try {
			let session = await this.options.tokens.session(account);
			let replayThinking = true;
			let fast =
				options.purpose === undefined &&
				options.sessionId !== undefined &&
				claudeSupportsFastMode(options.model) &&
				!this.fastCoolingDown(account, options.model) &&
				this.options.speedFor?.(options.sessionId, options.model) === true;
			const send = () =>
				this.request(options, session, watchdog.signal, replayThinking, fast);
			let sent = await send();
			if (sent.response.status === 401) {
				await sent.response.body?.cancel().catch(() => undefined);
				session = await this.options.tokens.session(account, true);
				sent = await send();
			}
			while (!sent.response.ok) {
				const failure = await this.failure(sent.response);
				const cooldown = fast ? fastModeCooldown(failure) : undefined;
				if (cooldown !== undefined) {
					this.noteFastRefusal(account, options.model, cooldown);
					this.options.onWarn(
						`claude: fast mode was refused (HTTP ${sent.response.status}); retrying at standard speed`,
					);
					fast = false;
				} else if (
					replayThinking &&
					sent.replayedThinking > 0 &&
					isRefusedThinkingError(failure)
				) {
					this.options.onWarn(
						`claude: replayed thinking was refused; retrying without it (${failure.message.slice(0, 200)})`,
					);
					replayThinking = false;
				} else {
					throw failure;
				}
				sent = await send();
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
			onWarn: this.options.onWarn,
		});
	}

	private async request(
		options: GenerateOptions,
		session: ClaudeSession,
		signal: AbortSignal,
		replayThinking: boolean,
		fast: boolean,
	): Promise<{
		response: Response;
		binding: ThinkingBinding;
		replayedThinking: number;
	}> {
		const { messages, offloadImages } = await resolveClaudeImages(
			options.messages,
			this.options.resolveAttachments(),
			signal,
			this.options.resolveHostPathMapper(),
		);
		if (offloadImages > 0) {
			throw new LlmError(
				`claude request images exceed the ${CLAUDE_REQUEST_IMAGE_BUDGET}-byte base64 budget; ` +
					`${offloadImages} more oldest image(s) must be offloaded`,
				IMAGE_OFFLOAD_REQUIRED_CODE,
				{ offloadImages } as ErrorOptions,
			);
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
			this.options.promptCacheTtlOverride() ?? this.options.promptCacheTtl;
		const built = claudeRequest(
			options,
			messages,
			maxTokens,
			thinking,
			effort,
			cacheTtl,
			replayThinking,
			this.options.deferToolPatterns(),
		);
		const bound =
			(built.body.thinking as Record<string, unknown> | undefined)
				?.block_binding !== undefined;
		const betas = [CLAUDE_BETA_FLAGS];
		if (bound) {
			betas.push(CLAUDE_THINKING_BINDING_BETA);
		}
		if (fast) {
			betas.push(CLAUDE_FAST_MODE_BETA);
		}
		const cliVersion = await this.options.resolveCliVersion();
		const response = await proxiedFetch(CLAUDE_API_URL, {
			method: "POST",
			headers: {
				authorization: `Bearer ${session.accessToken}`,
				"anthropic-version": "2023-06-01",
				"anthropic-beta": betas.join(","),
				"user-agent": claudeCliUserAgent(cliVersion),
				"x-app": "cli",
				"anthropic-dangerous-direct-browser-access": "true",
				accept: "text/event-stream",
				"content-type": "application/json",
			},
			body: JSON.stringify(
				fast ? { ...built.body, speed: "fast" } : built.body,
			),
			signal,
		});
		return {
			response,
			binding: built.binding,
			replayedThinking: built.replayedThinking,
		};
	}
}
