/**
 * GitHub Copilot サブスクリプションのプロバイダー
 *
 * VS Code Copilot Chat のクライアント ID で
 * OAuth デバイス認可を行い、`copilot_internal/v2/token` で GitHub トークンを Copilot トークンに交換する
 * 上流のストリーミング API はモデルごとに選ぶ
 *
 * カタログに `/chat/completions` があるモデルには
 * OpenAI 互換の Chat Completions エンドポイントを使い、`/responses` だけを掲載する新しいモデル群
 * （gpt-5.5/5.6 など）には Responses エンドポイントを使う
 *
 * どちらもストリーミング専用
 *
 * 有効期間の長い GitHub OAuth トークンをセッションの `refreshToken` として保持し、
 * 交換で得た有効期間約 30 分の Copilot API トークンを `accessToken` として保持する
 * TokenManager の「更新」では新たにトークン交換を行うため、標準の事前更新と 401 時の再試行を
 * 変更せずに使える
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
import type { CopilotSession } from "../../auth/session-types.js";
import { DISCOVERY_TIMEOUT_MS, idleWatchdog } from "../../core/async.js";
import { httpLlmError, mapFetchFailure } from "../../core/errors.js";
import { proxiedFetch } from "../../core/http.js";
import type { ProviderId } from "../../core/provider-id.js";
import {
	DEFAULT_RATE_LIMIT_WAIT,
	DEFAULT_RETRY,
	subscriptionRetryPolicy,
} from "../../core/rate-limit.js";
import { streamChatCompletions } from "../../translate/openai/chat-completions.js";
import { toChatMessages } from "../../translate/openai/chat-completions-messages.js";
import type { ReasoningReplayItem } from "../../translate/openai/responses.js";
import { toResponsesInput } from "../../translate/openai/responses.js";
import { streamResponses } from "../../translate/openai/responses-stream.js";
import type {
	TranslatableBlock,
	TranslatableMessage,
} from "../../translate/resolved.js";
import { resolveImages } from "../../translate/resolved.js";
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
 *
 * 設定で既定値を引き下げられるが、サーバーが公開した
 * `max_output_tokens` は超えない
 *
 * ほかに値がなければ組み込みの定数を使う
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
 * いずれかのブロックに画像が含まれるか
 *
 * 旧形式の入れ子になった `tool-result` ブロックも調べる
 */
function hasImageBlock(blocks: readonly TranslatableBlock[]): boolean {
	return blocks.some(
		(block) =>
			block.type === "image" ||
			(block.type === "tool-result" && hasImageBlock(block.content)),
	);
}

/**
 * リクエスト内のいずれかのメッセージに画像入力があるか
 *
 * 直下とツール結果内の両方を調べる
 */
function hasVisionBlocks(messages: readonly TranslatableMessage[]): boolean {
	return messages.some((message) => hasImageBlock(message.content));
}

/**
 * 再送用に記録した一組のデータ
 *
 * 1 応答分の完了済み推論アイテムを含む
 */
interface ReasoningReplayEntry {
	items: ReasoningReplayItem[];
	at: number;
}

/**
 * Copilot の通信アダプター
 *
 * `copilot` プロバイダールートを 1 インスタンスで処理する
 */
export class CopilotAdapter extends LlmAdapter {
	private readonly catalogs: AccountCatalogSet;

	private readonly replayByScope = new Map<
		string,
		Map<string, ReasoningReplayEntry>
	>();
	private static readonly REPLAY_CALL_LIMIT = 64;
	private static readonly REPLAY_SCOPE_LIMIT = 32;
	private static readonly REPLAY_TTL_MS = 30 * 60_000;

	constructor(private readonly options: CopilotAdapterOptions) {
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
		return fetchCopilotModels(
			await this.options.tokens.session(account),
			this.options.fetchFn,
			signal,
		);
	}

	clearAccountCatalog(account?: string): void {
		this.catalogs.clear(account);
	}

	private catalogFor(account?: string): Promise<ModelCatalogCache> {
		return this.catalogs.catalogFor(account);
	}

	override providerInfo(provider: string): LlmProviderInfo {
		return { id: provider, name: "GitHub Copilot" };
	}

	override providerRetryPolicy(provider: string) {
		return subscriptionRetryPolicy(
			DEFAULT_RETRY,
			this.options.rateLimit ?? DEFAULT_RATE_LIMIT_WAIT,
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
		return [...own, ...extra.filter((model) => !seen.has(model.id))];
	}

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
			this.options.onWarn?.(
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

	async resolveOwnModel(
		provider: string,
		model: string,
	): Promise<LlmResolvedModelInfo> {
		const discovered = await this.discovered(model);
		const configured = this.options.models.find((entry) => entry.id === model);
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
				await latestVsCodeVersion(this.options.fetchFn ?? proxiedFetch, true);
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
					...(this.options.onWarn === undefined
						? {}
						: { onWarn: this.options.onWarn }),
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
		const messages = await resolveImages(
			options.messages,
			this.options.resolveAttachments?.(),
			signal,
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
		return proxiedFetch(
			wire === "responses" ? COPILOT_RESPONSES_URL : COPILOT_API_URL,
			{
				method: "POST",
				headers: {
					authorization: `Bearer ${session.accessToken}`,
					accept: "text/event-stream",
					"content-type": "application/json",
					...copilotHeaders(
						hasVision,
						await latestVsCodeVersion(this.options.fetchFn ?? proxiedFetch),
					),
				},
				body: JSON.stringify(body),
				signal,
			},
		);
	}
}
