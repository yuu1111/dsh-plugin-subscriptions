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
import type { CopilotSession } from "../../auth/session-types.js";
import { idleWatchdog } from "../../core/async.js";
import { httpLlmError, mapFetchFailure } from "../../core/errors.js";
import { proxiedFetch } from "../../core/http.js";
import type { ProviderId } from "../../core/provider-id.js";
import {
	DEFAULT_RETRY,
	subscriptionRetryPolicy,
} from "../../core/rate-limit.js";
import { streamChatCompletions } from "../../translate/openai/chat-completions.js";
import { toChatMessages } from "../../translate/openai/chat-completions-messages.js";
import type { ReasoningReplayItem } from "../../translate/openai/responses.js";
import { toResponsesInput } from "../../translate/openai/responses.js";
import { streamResponses } from "../../translate/openai/responses-stream.js";
import type { TranslatableMessage } from "../../translate/resolved.js";
import { resolveCopilotImages } from "../../translate/resolved.js";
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
import type { DiscoveredModel, ModelEntry } from "../base/models.js";
import { discoverAcrossAccounts, mergeReasoning } from "../base/models.js";
import { fetchCopilotModels } from "./catalog.js";
import {
	COPILOT_API_URL,
	COPILOT_CONTEXT_WINDOW,
	COPILOT_DEFAULT_MAX_TOKENS,
	COPILOT_RESPONSES_URL,
} from "./constants.js";
import { copilotHeaders } from "./headers.js";
import type { CopilotAdapterOptions } from "./options.js";
import {
	copilotChatRequestBody,
	copilotResponsesRequestBody,
} from "./request.js";
import { CopilotResponsesItemNormalizer } from "./responses-normalizer.js";
import { latestVsCodeVersion } from "./vscode-version.js";
import type { CopilotWire } from "./wire.js";
import { copilotRequestWire } from "./wire.js";

/**
 * Copilot モデルごとの出力上限
 */
function copilotMaxTokens(
	configured: ModelEntry | undefined,
	discovered: DiscoveredModel | undefined,
): number {
	const outputLimit = discovered?.maxOutputTokens;
	const preferred =
		configured?.maxTokens ?? outputLimit ?? COPILOT_DEFAULT_MAX_TOKENS;
	return outputLimit === undefined
		? preferred
		: Math.min(preferred, outputLimit);
}

/**
 * リクエスト内のいずれかのメッセージに画像入力があるか
 */
function hasVisionBlocks(messages: readonly TranslatableMessage[]): boolean {
	return messages.some((message) =>
		message.content.some(
			(block) =>
				block.type === "image" ||
				(block.type === "tool-result" &&
					block.content.some((part) => part.type === "image")),
		),
	);
}

/**
 * 再送用に記録した一組のデータ
 */
interface ReasoningReplayEntry {
	items: ReasoningReplayItem[];
	at: number;
}

function reactiveImageOffloadCount(lengths: readonly number[]): number {
	if (lengths.length <= 1) {
		return lengths.length;
	}
	const target = Math.ceil(lengths.reduce((sum, bytes) => sum + bytes, 0) / 2);
	let dropped = 0;
	let count = 0;
	// 最新画像だけで成功する可能性があるので、一度にすべては外さない。
	for (const bytes of lengths.slice(0, -1)) {
		dropped += bytes;
		count += 1;
		if (dropped >= target) {
			break;
		}
	}
	return count;
}

/**
 * Copilot の通信アダプター
 */
export class CopilotAdapter implements AccountAwareAdapter {
	private readonly catalogs: AccountCatalogSet;

	private readonly replayByScope = new Map<
		string,
		Map<string, ReasoningReplayEntry>
	>();
	private static readonly REPLAY_CALL_LIMIT = 64;
	private static readonly REPLAY_SCOPE_LIMIT = 32;
	private static readonly REPLAY_TTL_MS = 30 * 60_000;

	constructor(private readonly options: CopilotAdapterOptions) {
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
		return fetchCopilotModels(
			await this.options.tokens.session(account),
			signal,
		);
	}

	clearAccountCatalog(account?: string): void {
		this.catalogs.clear(account);
	}

	private catalogFor(account?: string): Promise<ModelCatalogCache> {
		return this.catalogs.catalogFor(account);
	}

	providerInfo(provider: string): LlmProviderInfo {
		return { id: provider, name: "GitHub Copilot" };
	}

	providerRetryPolicy(provider: string) {
		return subscriptionRetryPolicy(
			DEFAULT_RETRY,
			this.options.rateLimit,
			`copilot: provider "${provider}" retryPolicy`,
		);
	}

	private staticModels(provider: string): LlmModelInfo[] {
		return this.options.models.map((model) => ({
			provider,
			id: model.id,
			name: model.name ?? model.id,
			inputModalities: model.inputModalities ?? ["text"],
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
			const discovered = await catalog.get(
				() =>
					discoverOrRetryAuth(
						(force) => this.options.tokens.session(account, force),
						catalog,
						() => this.fetchCatalog(account, signal),
					),
				preferCached,
			);
			return discovered.map((model) => ({
				provider,
				id: model.id,
				name: model.name,
				...(model.description === undefined
					? {}
					: { description: model.description }),
				...(model.inputModalities === undefined
					? {}
					: { inputModalities: model.inputModalities }),
			}));
		} catch (error: unknown) {
			if (isDiscoveryAborted(error, signal)) {
				throw error;
			}
			if (isMissingOrInvalidCredential(error)) {
				return [];
			}
			this.options.onWarn(
				`copilot model discovery failed; using the built-in catalog (${errorChain(error)})`,
			);
			return this.staticModels(provider);
		}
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

	private configuredWireEntry(model: string): DiscoveredModel | undefined {
		const configured = this.options.models.find((entry) => entry.id === model);
		return configured?.wire === undefined
			? undefined
			: {
					id: configured.id,
					name: configured.name ?? configured.id,
					copilotWire: configured.wire,
				};
	}

	private replayScope(
		tokenKey: string,
		options: GenerateOptions,
	): string | undefined {
		let conversation: string | undefined;
		if (options.sessionId !== undefined) {
			conversation = `session:${String(options.sessionId)}`;
		} else if (options.messages[0]?.id !== undefined) {
			conversation = `anchor:${String(options.messages[0].id)}`;
		}
		if (conversation === undefined) {
			return undefined;
		}
		return `${tokenKey}\u0000${conversation}\u0000${options.model}`;
	}

	private captureReasoning(
		scope: string | undefined,
		callIds: readonly string[],
		items: readonly ReasoningReplayItem[],
	): void {
		if (scope === undefined) {
			return;
		}
		let entries = this.replayByScope.get(scope);
		if (entries === undefined) {
			entries = new Map<string, ReasoningReplayEntry>();
			this.replayByScope.set(scope, entries);
		} else {
			this.replayByScope.delete(scope);
			this.replayByScope.set(scope, entries);
		}
		const now = Date.now();
		for (const [callId, entry] of entries) {
			if (now - entry.at >= CopilotAdapter.REPLAY_TTL_MS) {
				entries.delete(callId);
			}
		}
		const entry: ReasoningReplayEntry = { items: [...items], at: now };
		for (const callId of callIds) {
			entries.set(callId, entry);
		}
		while (entries.size > CopilotAdapter.REPLAY_CALL_LIMIT) {
			const oldest = entries.keys().next().value;
			if (oldest === undefined) {
				break;
			}
			entries.delete(oldest);
		}
		while (this.replayByScope.size > CopilotAdapter.REPLAY_SCOPE_LIMIT) {
			const oldest = this.replayByScope.keys().next().value;
			if (oldest === undefined) {
				break;
			}
			this.replayByScope.delete(oldest);
		}
	}

	private replayFor(
		scope: string | undefined,
		callId: string,
	): readonly ReasoningReplayItem[] | undefined {
		if (scope === undefined) {
			return undefined;
		}
		const entries = this.replayByScope.get(scope);
		const entry = entries?.get(callId);
		if (entries === undefined || entry === undefined) {
			return undefined;
		}
		const now = Date.now();
		if (now - entry.at >= CopilotAdapter.REPLAY_TTL_MS) {
			return undefined;
		}
		entry.at = now;
		entries.delete(callId);
		entries.set(callId, entry);
		this.replayByScope.delete(scope);
		this.replayByScope.set(scope, entries);
		return entry.items;
	}

	clearReplayState(): void {
		this.replayByScope.clear();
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
		const discovered = await this.discovered(model);
		const configured = this.options.models.find((entry) => entry.id === model);
		const reasoning = mergeReasoning(
			this.options.defaultEffortOf(model),
			discovered?.reasoning,
		);
		return {
			provider,
			id: model,
			name: discovered?.name ?? configured?.name ?? model,
			...(discovered?.description === undefined
				? {}
				: { description: discovered.description }),
			inputModalities: discovered?.inputModalities ??
				configured?.inputModalities ?? ["text"],
			context: {
				contextWindow:
					discovered?.contextWindow ??
					configured?.contextWindow ??
					COPILOT_CONTEXT_WINDOW,
			},
			defaultMaxTokens: copilotMaxTokens(configured, discovered),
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
			const configuredWire = this.configuredWireEntry(options.model);
			const discovered =
				configuredWire === undefined
					? await this.discovered(options.model)
					: undefined;
			const wire = copilotRequestWire(configuredWire ?? discovered, options);
			const maxOutputTokens = discovered?.maxOutputTokens;
			let session = await this.options.tokens.session(account);
			const scope = this.replayScope(session.refreshToken, options);
			let response = await this.request(
				options,
				session,
				watchdog.signal,
				wire,
				scope,
				maxOutputTokens,
			);
			if (response.status === 401) {
				await latestVsCodeVersion(true);
				session = await this.options.tokens.session(account, true);
				response = await this.request(
					options,
					session,
					watchdog.signal,
					wire,
					scope,
					maxOutputTokens,
				);
			}
			if (!response.ok) {
				throw await httpLlmError(response, "copilot API", {
					onWarn: this.options.onWarn,
					requestIdHeader: "x-github-request-id",
				});
			}
			if (response.body === null) {
				throw new LlmError(
					"copilot API returned no response body",
					EMPTY_RESPONSE_CODE,
				);
			}
			const pulse = (): void => {
				watchdog.pulse();
			};
			if (wire === "responses") {
				const normalizer = new CopilotResponsesItemNormalizer(
					(callIds, items) => {
						this.captureReasoning(scope, callIds, items);
					},
				);
				yield* streamResponses(response.body, pulse, (event) =>
					normalizer.push(event),
				);
			} else {
				yield* streamChatCompletions(response.body, pulse);
			}
		} catch (error: unknown) {
			throw mapFetchFailure("copilot API", error, watchdog, options.signal);
		} finally {
			watchdog.stop();
		}
	}

	private async request(
		options: GenerateOptions,
		session: CopilotSession,
		signal: AbortSignal,
		wire: CopilotWire,
		replayScopeKey: string | undefined,
		maxOutputTokens?: number,
	): Promise<Response> {
		const { messages, imageLengths } = await resolveCopilotImages(
			options.messages,
			this.options.resolveAttachments(),
			signal,
			this.options.resolveHostPathMapper?.(),
		);
		const hasVision = hasVisionBlocks(messages);
		const effectiveOptions =
			maxOutputTokens !== undefined &&
			options.maxTokens !== undefined &&
			options.maxTokens > maxOutputTokens
				? { ...options, maxTokens: maxOutputTokens }
				: options;
		const body =
			wire === "responses"
				? copilotResponsesRequestBody(
						effectiveOptions,
						toResponsesInput(messages, effectiveOptions.system, (callId) =>
							this.replayFor(replayScopeKey, callId),
						),
					)
				: copilotChatRequestBody(
						effectiveOptions,
						toChatMessages(messages, effectiveOptions.system),
					);
		const response = await proxiedFetch(
			wire === "responses" ? COPILOT_RESPONSES_URL : COPILOT_API_URL,
			{
				method: "POST",
				headers: {
					authorization: `Bearer ${session.accessToken}`,
					accept: "text/event-stream",
					"content-type": "application/json",
					...copilotHeaders(hasVision, await latestVsCodeVersion()),
				},
				body: JSON.stringify(body),
				signal,
			},
		);
		if (response.status === 413 && imageLengths.length > 0) {
			const offloadImages = reactiveImageOffloadCount(imageLengths);
			await response.body?.cancel().catch(() => undefined);
			throw new LlmError(
				`copilot API rejected the request as too large (HTTP 413); ` +
					`offload ${offloadImages} oldest image(s) to retry`,
				IMAGE_OFFLOAD_REQUIRED_CODE,
				{ status: 413, offloadImages },
			);
		}
		return response;
	}
}
