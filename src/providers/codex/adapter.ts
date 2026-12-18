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
	LlmError,
	ReasoningEffortId,
} from "@deepseek-ai/dsh-llm";
import type { CodexSession } from "../../auth/session-types.js";
import { idleWatchdog } from "../../core/async.js";
import { httpLlmError, mapFetchFailure } from "../../core/errors.js";
import { proxiedFetch } from "../../core/http.js";
import type { ProviderId } from "../../core/provider-id.js";
import {
	DEFAULT_RETRY,
	subscriptionRetryPolicy,
} from "../../core/rate-limit.js";
import {
	CODEX_CONTEXT_WINDOW,
	CODEX_DEFAULT_MAX_TOKENS,
} from "../../settings/codex-budget-defaults.js";
import { toResponsesInput } from "../../translate/openai/responses.js";
import { streamResponses } from "../../translate/openai/responses-stream.js";
import { resolveImages } from "../../translate/resolved.js";
import { AccountCatalogSet } from "../base/account-catalogs.js";
import {
	type AccountAwareAdapter,
	unionAccountCatalogs,
} from "../base/accounts.js";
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
import { isBasicCompaction, streamNativeSummary } from "./native-compaction.js";
import type { CodexAdapterOptions } from "./options.js";
import { codexRequestBody } from "./request.js";
import { deterministicSessionId } from "./session-id.js";

const CODEX_EFFORTS = [
	{ id: ReasoningEffortId("minimal"), name: "Minimal" },
	{ id: ReasoningEffortId("low"), name: "Low" },
	{ id: ReasoningEffortId("medium"), name: "Medium" },
	{ id: ReasoningEffortId("high"), name: "High" },
	{ id: ReasoningEffortId("xhigh"), name: "Extra High" },
] as const;
const CODEX_DEFAULT_EFFORT = ReasoningEffortId("high");

/**
 * gpt-5.x の Codex モデルはすべて画像入力に対応する
 */
const CODEX_MODALITIES: readonly ("text" | "image")[] = ["text", "image"];

/**
 * Codex の通信アダプター
 */
export class CodexAdapter implements AccountAwareAdapter {
	private readonly catalogs: AccountCatalogSet;

	constructor(private readonly options: CodexAdapterOptions) {
		if (options.clientVersion !== undefined) {
			codexClientVersion(options.clientVersion);
		}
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
		const version =
			this.options.clientVersion ?? (await this.options.resolveClientVersion());
		signal?.throwIfAborted();
		return fetchCodexModels(
			await this.options.tokens.session(account),
			version,
			signal,
		);
	}

	clearAccountCatalog(account?: string): void {
		this.catalogs.clear(account);
	}

	private catalogFor(account?: string): Promise<ModelCatalogCache> {
		return this.catalogs.catalogFor(account);
	}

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

	providerInfo(provider: string): LlmProviderInfo {
		return { id: provider, name: "ChatGPT (Codex)" };
	}

	providerRetryPolicy(provider: string) {
		return subscriptionRetryPolicy(
			DEFAULT_RETRY,
			this.options.rateLimit,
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
			signal,
		);
	}

	async listOwnModels(
		provider: string,
		account: string | undefined,
		signal: AbortSignal | undefined,
		preferCached: boolean,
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
			if (isDiscoveryAborted(error, signal)) {
				throw error;
			}
			if (isMissingOrInvalidCredential(error)) {
				return [];
			}
			if (isDiscoveryAuthFailure(error)) {
				const who =
					(await this.options.tokens.peek(account))?.emailAddress ??
					account ??
					"default account";
				this.options.onWarn(
					`codex rejected the login of ${who}; hiding its models until it logs in again (${errorChain(error)})`,
				);
				return [];
			}
			const known = catalog.lastKnown();
			if (known !== undefined) {
				this.options.onWarn(
					`codex model discovery failed; using the last discovered catalog (${errorChain(error)})`,
				);
				return this.listed(provider, known);
			}
			this.options.onWarn(
				`codex model discovery failed; using the built-in catalog (${errorChain(error)})`,
			);
			return this.staticModels(provider);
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
		return discoverAcrossAccounts(accounts, async (account) => {
			const catalog = await this.catalogFor(account);
			const models = await catalog.resolve(() => this.fetchCatalog(account));
			return models?.find((entry) => entry.id === model);
		});
	}

	async supportsFastTier(model: string, account?: string): Promise<boolean> {
		return (await this.discovered(model, account))?.fastTier === true;
	}

	async fastCapableModels(): Promise<string[]> {
		if (!this.options.discovery) {
			return [];
		}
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
				/* 一つのアカウントで取得できなくても、ほかのアカウントのモデルは返す */
			}
		}
		return ids;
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
		account?: string,
	): Promise<LlmResolvedModelInfo> {
		const discovered = await this.discovered(model, account);
		const configured = this.options.models.find((entry) => entry.id === model);
		const reasoning = mergeReasoning(
			this.options.defaultEffortOf(model),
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
				this.options.defaultMaxTokens() ??
				CODEX_DEFAULT_MAX_TOKENS,
			...(reasoning === undefined ? {} : { reasoning }),
		};
	}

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
			this.options.contextWindowOf(model) ??
			this.options.defaultContextWindow() ??
			limits.default;
		return Math.min(requested, limits.max);
	}

	async *streamAccount(
		options: GenerateOptions<string>,
		account: string,
	): AsyncIterable<StreamChunk> {
		const watchdog = idleWatchdog(
			options.signal,
			this.options.streamIdleTimeoutMs,
		);
		try {
			let session = await this.options.tokens.session(account);
			const body = await this.requestBody(options, watchdog.signal);
			const send = async (input: typeof body.input, native: boolean) => {
				let response = await this.request(
					options,
					session,
					watchdog.signal,
					{ ...body, input },
					native,
				);
				if (response.status === 401 && !native) {
					await response.body?.cancel();
					session = await this.options.tokens.session(account, true);
					response = await this.request(
						options,
						session,
						watchdog.signal,
						{ ...body, input },
						false,
					);
				}
				if (!response.ok) {
					throw await httpLlmError(response, "codex API", {
						rateLimitReset: codexRateLimitReset,
						onWarn: this.options.onWarn,
					});
				}
				if (response.body === null) {
					throw new LlmError(
						"codex API returned no response body",
						EMPTY_RESPONSE_CODE,
					);
				}
				return response.body;
			};
			if (this.options.nativeCompaction?.() && isBasicCompaction(options)) {
				yield* streamNativeSummary(body.input, send, watchdog);
			} else {
				yield* streamResponses(await send(body.input, false), watchdog.pulse);
			}
		} catch (error: unknown) {
			throw mapFetchFailure("codex API", error, watchdog, options.signal);
		} finally {
			watchdog.stop();
		}
	}

	private async requestBody(
		options: GenerateOptions<string>,
		signal: AbortSignal,
	) {
		const messages = await resolveImages(
			options.messages,
			this.options.resolveAttachments(),
			signal,
		);
		const fast = await this.options.speedFor(options.sessionId, options.model);
		return codexRequestBody(
			options,
			toResponsesInput(messages, options.system),
			fast,
		);
	}

	private request(
		options: GenerateOptions<string>,
		session: CodexSession,
		signal: AbortSignal,
		body: ReturnType<typeof codexRequestBody>,
		native: boolean,
	): Promise<Response> {
		return proxiedFetch(CODEX_API_URL, {
			method: "POST",
			headers: {
				authorization: `Bearer ${session.accessToken}`,
				"chatgpt-account-id": session.accountId,
				originator: "codex_cli_rs",
				...(native ? { "openai-beta": "responses=experimental" } : {}),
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
