import type { AttachmentStore } from "@deepseek-ai/dsh-attachment";
import type {
	BuiltinLlmFailureCode,
	GenerateOptions,
	LlmModelInfo,
	LlmProviderInfo,
	LlmResolvedModelInfo,
	StreamChunk,
} from "@deepseek-ai/dsh-llm";
import { LlmError, ReasoningEffortId } from "@deepseek-ai/dsh-llm";
import { DISCOVERY_TIMEOUT_MS, idleWatchdog } from "../core/async.js";
import { httpLlmError, mapFetchFailure } from "../core/errors.js";
import { proxiedFetch } from "../core/http.js";
import type { ProviderId } from "../core/provider-id.js";
import type { RateLimitWait } from "../core/rate-limit.js";
import { DEFAULT_RETRY, subscriptionRetryPolicy } from "../core/rate-limit.js";
import { streamChatCompletions } from "../translate/openai/chat-completions.js";
import {
	toChatMessages,
	toChatTools,
} from "../translate/openai/chat-completions-messages.js";
import type { TranslatableMessage } from "../translate/resolved.js";
import { resolveImages } from "../translate/resolved.js";
import { AccountCatalogSet } from "./base/account-catalogs.js";
import type {
	AccountAwareAdapter,
	AccountTokenManager,
} from "./base/accounts.js";
import { unionAccountCatalogs } from "./base/accounts.js";
import type {
	CatalogPersistence,
	ModelCatalogCache,
} from "./base/catalog-cache.js";
import type { DiscoveredModel, ModelEntry } from "./base/models.js";
import { discoverAcrossAccounts, mergeReasoning } from "./base/models.js";
import type { PoolAdapter } from "./pool/adapter.js";

export interface ChatSubscriptionSession {
	accessToken: string;
	refreshToken: string;
	expiresAt: number;
	account?: string;
}

export interface ChatSubscriptionDiscovered {
	id: string;
	name: string;
	contextWindow?: number;
	maxTokens?: number;
	inputModalities?: ("text" | "image")[];
	efforts?: readonly { id: string; name: string }[];
	defaultEffort?: string;
}

export interface ChatSubscriptionReasoning {
	efforts: readonly { id: string; name: string }[];
	defaultEffort?: string;
	body: (effort: string) => Record<string, unknown>;
}

export interface ChatSubscriptionDefinition {
	id: ProviderId;
	name: string;
	endpoint: string | ((session: ChatSubscriptionSession) => string);
	label: string;
	canDiscover?: (session: ChatSubscriptionSession) => boolean;
	discover?: (
		session: ChatSubscriptionSession,
		fetchFn: typeof fetch,
		signal: AbortSignal,
		account: string,
	) => Promise<ChatSubscriptionDiscovered[] | undefined>;
	replayReasoning?: boolean;
	headers?: (
		session: ChatSubscriptionSession,
	) => Promise<Record<string, string>> | Record<string, string>;
	reasoning?: (model: string) => ChatSubscriptionReasoning | undefined;
	discoveredReasoningBody?: ChatSubscriptionReasoning["body"];
}

export interface ChatSubscriptionAdapterOptions {
	definition: ChatSubscriptionDefinition;
	tokens: Pick<
		AccountTokenManager<ChatSubscriptionSession>,
		"defaultAccount" | "list" | "peek" | "session"
	>;
	models: readonly ModelEntry[];
	discovery?: boolean;
	catalogStore: CatalogPersistence;
	accountCatalogStore: (account: string) => CatalogPersistence;
	onCatalogChanged: () => void;
	streamIdleTimeoutMs: number;
	rateLimit: RateLimitWait;
	onWarn?: (message: string) => void;
	resolveAttachments: () => AttachmentStore | undefined;
	defaultEffortOf?: (model: string) => string | undefined;
	pool?: () => PoolAdapter | undefined;
	fetchFn?: typeof fetch;
}

const ownedErrors = new WeakSet<Error>();

function failure(message: string, code: BuiltinLlmFailureCode): LlmError {
	const error = new LlmError(message, code);
	ownedErrors.add(error);
	return error;
}

export function withAssistantReasoning(
	messages: readonly TranslatableMessage[],
	system?: string,
): Record<string, unknown>[] {
	const result = toChatMessages(messages, system);
	const assistants = messages.filter(
		(message) =>
			message.role === "assistant" &&
			message.content.some(
				(block) => block.type === "text" || block.type === "tool-call",
			),
	);
	let index = 0;
	for (const wire of result) {
		if (wire.role !== "assistant") {
			continue;
		}
		const source = assistants[index++];
		const reasoning = source?.content
			.filter((block) => block.type === "reasoning")
			.map((block) => block.text)
			.join("");
		if (reasoning !== undefined && reasoning.length > 0) {
			wire.reasoning_content = reasoning;
		}
	}
	return result;
}

function toModelInfo(provider: string, entry: DiscoveredModel): LlmModelInfo {
	return {
		provider,
		id: entry.id,
		name: entry.name,
		...(entry.inputModalities === undefined
			? {}
			: { inputModalities: entry.inputModalities }),
	};
}

function reasoningMetadata(
	efforts: ChatSubscriptionReasoning["efforts"],
	defaultEffort?: string,
): DiscoveredModel["reasoning"] {
	if (efforts.length === 0) {
		return undefined;
	}
	return {
		efforts: efforts.map((effort) => ({
			id: ReasoningEffortId(effort.id),
			name: effort.name,
		})),
		...(defaultEffort !== undefined &&
		efforts.some((effort) => effort.id === defaultEffort)
			? { defaultEffort: ReasoningEffortId(defaultEffort) }
			: {}),
	};
}

export class ChatSubscriptionAdapter implements AccountAwareAdapter {
	private readonly catalogs: AccountCatalogSet;
	private readonly discover: ChatSubscriptionDefinition["discover"];
	private readonly fetchFn: typeof fetch;

	constructor(private readonly options: ChatSubscriptionAdapterOptions) {
		this.fetchFn = options.fetchFn ?? proxiedFetch;
		this.discover =
			options.discovery === false ? undefined : options.definition.discover;
		this.catalogs = new AccountCatalogSet({
			catalogStore: options.catalogStore,
			accountCatalogStore: options.accountCatalogStore,
			onCatalogChanged: options.onCatalogChanged,
			defaultAccount: () => options.tokens.defaultAccount(),
		});
	}

	providerInfo(provider: string): LlmProviderInfo {
		return { id: provider, name: this.options.definition.name };
	}

	providerRetryPolicy(provider: string) {
		return subscriptionRetryPolicy(
			DEFAULT_RETRY,
			this.options.rateLimit,
			`${this.options.definition.id}: provider "${provider}" retryPolicy`,
		);
	}

	private checkRoute(provider: string): void {
		if (provider !== this.options.definition.id) {
			throw failure(
				`${this.options.definition.name} provider route mismatch`,
				"INVALID_REQUEST",
			);
		}
	}

	private staticModels(provider: string): LlmModelInfo[] {
		return this.options.models.map((model) => ({
			provider,
			id: model.id,
			name: model.name ?? model.id,
			...(model.inputModalities === undefined
				? {}
				: { inputModalities: model.inputModalities }),
		}));
	}

	private catalogFor(account: string): Promise<ModelCatalogCache> {
		return this.catalogs.catalogFor(account);
	}

	private canDiscover(session: ChatSubscriptionSession): boolean {
		return (
			this.discover !== undefined &&
			(this.options.definition.canDiscover?.(session) ?? true)
		);
	}

	private async discoverableCatalog(
		account: string,
	): Promise<ModelCatalogCache | undefined> {
		const session = await this.options.tokens.peek(account);
		return session !== undefined && this.canDiscover(session)
			? this.catalogFor(account)
			: undefined;
	}

	private async fetchCatalog(
		account: string,
		signal = AbortSignal.timeout(DISCOVERY_TIMEOUT_MS),
	): Promise<DiscoveredModel[]> {
		const session = await this.options.tokens.session(account);
		const entries = await this.discover?.(
			session,
			this.fetchFn,
			signal,
			account,
		);
		if (entries === undefined) {
			throw new Error("Discovery does not apply to this session");
		}
		return entries.map(({ maxTokens, efforts, defaultEffort, ...entry }) => {
			const reasoning =
				efforts === undefined
					? undefined
					: reasoningMetadata(efforts, defaultEffort);
			return {
				...entry,
				...(maxTokens === undefined ? {} : { maxOutputTokens: maxTokens }),
				...(reasoning === undefined ? {} : { reasoning }),
			};
		});
	}

	private async ownCatalog(
		provider: string,
		account: string,
		signal?: AbortSignal,
		preferCached = false,
	): Promise<LlmModelInfo[]> {
		const session = await this.options.tokens.peek(account);
		if (session === undefined) {
			return [];
		}
		if (!this.canDiscover(session)) {
			return this.staticModels(provider);
		}
		const catalog = await this.catalogFor(account);
		try {
			const models = await catalog.get(
				() => this.fetchCatalog(account, signal),
				preferCached,
			);
			return (
				models?.map((entry) => toModelInfo(provider, entry)) ??
				this.staticModels(provider)
			);
		} catch (error) {
			signal?.throwIfAborted();
			const known = catalog.lastKnown();
			if (known !== undefined) {
				return known.map((entry) => toModelInfo(provider, entry));
			}
			this.options.onWarn?.(
				`${this.options.definition.name} model discovery failed; using the built-in catalog (${String(error)})`,
			);
			return this.staticModels(provider);
		}
	}

	async listModels(provider: string): Promise<readonly LlmModelInfo[]> {
		const own = await this.listOwnModels(provider, undefined, undefined, true);
		const pool = this.options.pool?.();
		if (pool === undefined) {
			return own;
		}
		const extra = await pool.modelsForProvider(provider as ProviderId);
		const seen = new Set(own.map((model) => model.id));
		return [...own, ...extra.filter((model) => !seen.has(model.id))];
	}

	async listOwnModels(
		provider: string,
		account?: string,
		signal?: AbortSignal,
		preferCached = false,
	): Promise<readonly LlmModelInfo[]> {
		this.checkRoute(provider);
		if (account !== undefined) {
			return this.ownCatalog(provider, account, signal, preferCached);
		}
		const accounts = (await this.options.tokens.list()).map(
			(entry) => entry.key,
		);
		if (accounts.length === 0) {
			return [];
		}
		return unionAccountCatalogs(
			accounts,
			(key, accountSignal) =>
				this.ownCatalog(provider, key, accountSignal, preferCached),
			signal,
		);
	}

	async lastKnownOwnModels(
		provider: string,
		account: string,
	): Promise<readonly LlmModelInfo[] | undefined> {
		if (this.discover === undefined) {
			return undefined;
		}
		const catalog = await this.discoverableCatalog(account);
		return (await catalog?.lastKnown())?.map((entry) =>
			toModelInfo(provider, entry),
		);
	}

	clearAccountCatalog(account?: string): void {
		this.catalogs.clear(account);
	}

	private staticEntry(model: string): DiscoveredModel | undefined {
		const entry = this.options.models.find(
			(candidate) => candidate.id === model,
		);
		return entry === undefined
			? undefined
			: {
					id: entry.id,
					name: entry.name ?? entry.id,
					...(entry.contextWindow === undefined
						? {}
						: { contextWindow: entry.contextWindow }),
					...(entry.maxTokens === undefined
						? {}
						: { maxOutputTokens: entry.maxTokens }),
					...(entry.inputModalities === undefined
						? {}
						: { inputModalities: entry.inputModalities }),
				};
	}

	async resolveOwnModel(
		provider: string,
		model: string,
		account?: string,
	): Promise<LlmResolvedModelInfo> {
		this.checkRoute(provider);
		const accounts =
			this.discover === undefined
				? []
				: account !== undefined
					? [account]
					: (await this.options.tokens.list()).map((entry) => entry.key);
		const knownModel = await discoverAcrossAccounts(accounts, async (key) => {
			const catalog = await this.discoverableCatalog(key);
			return (await catalog?.lastKnown())?.find((entry) => entry.id === model);
		});
		const found =
			knownModel ??
			this.staticEntry(model) ??
			(await discoverAcrossAccounts(accounts, async (key) => {
				const catalog = await this.discoverableCatalog(key);
				const models = await catalog?.resolve(() => this.fetchCatalog(key));
				return models?.find((entry) => entry.id === model);
			}));
		if (found === undefined) {
			throw failure(
				`${this.options.definition.name} has no model "${model}"; configure a supported model in this route catalog`,
				"MODEL_UNSUPPORTED",
			);
		}
		const reasoning = this.reasoningOf(model, found.reasoning);
		return {
			provider,
			id: model,
			name: found.name ?? model,
			inputModalities: found.inputModalities ?? ["text"],
			...(found.contextWindow === undefined
				? {}
				: { context: { contextWindow: found.contextWindow } }),
			...(found.maxOutputTokens === undefined
				? {}
				: { defaultMaxTokens: found.maxOutputTokens }),
			...(reasoning === undefined ? {} : { reasoning }),
		};
	}

	private reasoningOf(
		model: string,
		discovered?: DiscoveredModel["reasoning"],
	): LlmResolvedModelInfo["reasoning"] | undefined {
		const config = this.options.definition.reasoning?.(model);
		const base =
			discovered ??
			(config === undefined
				? undefined
				: reasoningMetadata(config.efforts, config.defaultEffort));
		return mergeReasoning(
			this.options.defaultEffortOf?.(model),
			base,
		) as LlmResolvedModelInfo["reasoning"];
	}

	resolveModel(provider: string, model: string): Promise<LlmResolvedModelInfo> {
		return this.resolveOwnModel(provider, model);
	}

	stream(options: GenerateOptions): AsyncIterable<StreamChunk> {
		return this.streamCore(options, undefined);
	}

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
		this.checkRoute(options.provider);
		const definition = this.options.definition;
		account ??= await this.options.tokens.defaultAccount();
		const resolved = await this.resolveOwnModel(
			options.provider,
			options.model,
			account,
		);
		const signal = options.signal;
		const watchdog = idleWatchdog(signal, this.options.streamIdleTimeoutMs);
		let response: Response | undefined;
		try {
			let session = await this.options.tokens.session(account);
			const messages = await resolveImages(
				options.messages,
				this.options.resolveAttachments(),
				watchdog.signal,
			);
			const selectedEffort =
				options.reasoningEffort ?? resolved.reasoning?.defaultEffort;
			let effortBody: Record<string, unknown> = {};
			if (selectedEffort !== undefined) {
				const effortFields =
					definition.reasoning?.(options.model)?.body ??
					definition.discoveredReasoningBody;
				if (
					effortFields === undefined ||
					!resolved.reasoning?.efforts.some(
						(entry) => entry.id === selectedEffort,
					)
				) {
					throw failure(
						`${definition.label} model ${options.model} does not support reasoning effort ${String(selectedEffort)}`,
						"UNSUPPORTED_REASONING_EFFORT",
					);
				}
				effortBody = effortFields(selectedEffort);
			}
			const body: Record<string, unknown> = {
				model: options.model,
				...effortBody,
				messages:
					definition.replayReasoning === true
						? withAssistantReasoning(messages, options.system)
						: toChatMessages(messages, options.system),
				stream: true,
				stream_options: { include_usage: true },
				...(options.tools === undefined || options.tools.length === 0
					? {}
					: { tools: toChatTools(options.tools) }),
				...(options.temperature === undefined
					? {}
					: { temperature: options.temperature }),
				...(options.maxTokens === undefined &&
				resolved.defaultMaxTokens === undefined
					? {}
					: { max_tokens: options.maxTokens ?? resolved.defaultMaxTokens }),
				...(options.stop === undefined ? {} : { stop: options.stop }),
			};
			const endpoint =
				typeof definition.endpoint === "function"
					? definition.endpoint(session)
					: definition.endpoint;
			const request = async (token: string): Promise<Response> => {
				const headers: Record<string, string> = {
					authorization: `Bearer ${token}`,
					"content-type": "application/json",
					accept: "text/event-stream",
					...(await definition.headers?.(session)),
				};
				return this.fetchFn(endpoint, {
					method: "POST",
					redirect: "error",
					signal: watchdog.signal,
					headers,
					body: JSON.stringify(body),
				});
			};
			response = await request(session.accessToken);
			if (response.status === 401) {
				void response.body?.cancel().catch(() => {});
				session = await this.options.tokens.session(account, true);
				response = await request(session.accessToken);
			}
			if (
				response.redirected ||
				(response.status >= 300 && response.status < 400)
			) {
				throw failure(
					`${definition.label} redirects are forbidden; the token is sent only to the fixed subscription endpoint`,
					"INVALID_RESPONSE",
				);
			}
			if (!response.ok) {
				throw await httpLlmError(
					response,
					`${definition.label} request rejected`,
					this.options.onWarn === undefined
						? {}
						: { onWarn: this.options.onWarn },
				);
			}
			const bodyStream = response.body;
			if (bodyStream === null) {
				throw failure(
					`${definition.label} returned no response body`,
					"EMPTY_RESPONSE",
				);
			}
			for await (const chunk of streamChatCompletions(bodyStream, () => {
				watchdog.pulse();
			})) {
				yield chunk;
			}
		} catch (error) {
			if (error instanceof Error && ownedErrors.has(error)) {
				throw error;
			}
			throw mapFetchFailure(definition.label, error, watchdog, signal);
		} finally {
			watchdog.stop();
			const leftover = response?.body;
			if (leftover !== undefined && leftover !== null && !leftover.locked) {
				void leftover.cancel().catch(() => {});
			}
		}
	}
}
