/**
 * GitHub Copilot subscription provider: OAuth device-authorization flow with
 * the VS Code Copilot Chat client id, a GitHub-token → Copilot-token exchange
 * against `copilot_internal/v2/token`, and streaming against two upstream
 * protocols chosen per model: the OpenAI-compatible chat completions endpoint
 * for models whose catalog entry lists `/chat/completions`, and the Responses
 * endpoint for the newer model families (gpt-5.5/5.6, …) that only list
 * `/responses`. Both upstreams are stream-only.
 *
 * Two token generations are in play: the long-lived GitHub OAuth token (kept
 * as the session's `refreshToken`) and the ~30-minute Copilot API token it
 * exchanges into (the session's `accessToken`). A TokenManager "refresh" is a
 * fresh exchange, so the standard preempt/401-retry machinery applies
 * unchanged.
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
import { streamChatCompletions } from "../../translate/chat-completions.js";
import { toChatMessages } from "../../translate/chat-completions-messages.js";
import type {
	TranslatableBlock,
	TranslatableMessage,
} from "../../translate/resolved.js";
import { resolveImages } from "../../translate/resolved.js";
import type { ReasoningReplayItem } from "../../translate/responses.js";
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
 * The output cap for one Copilot model: configuration may lower the default,
 * but never exceeds a server-advertised `max_output_tokens` ceiling; the
 * built-in constant is the last resort.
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

/** Whether any block (including nested legacy `tool-result` blocks) carries an image. */
function hasImageBlock(blocks: readonly TranslatableBlock[]): boolean {
	return blocks.some(
		(block) =>
			block.type === "image" ||
			(block.type === "tool-result" && hasImageBlock(block.content)),
	);
}

/** Whether any message in the request carries image input (top-level or inside tool results). */
function hasVisionBlocks(messages: readonly TranslatableMessage[]): boolean {
	return messages.some((message) => hasImageBlock(message.content));
}

/** One captured replay bundle: a response's completed reasoning items. */
interface ReasoningReplayEntry {
	// Completed reasoning items in output order, replayed ahead of the response's first function call.
	items: ReasoningReplayItem[];
	// Capture time (epoch ms); entries older than the TTL answer as misses.
	at: number;
}

/**
 * Copilot wire adapter: one instance serves the `copilot` provider route.
 */
export class CopilotAdapter extends LlmAdapter {
	private readonly catalogs: AccountCatalogSet;

	// [2026-08-23]-[a reasoning model continuing a tool chain must get its
	// reasoning back or it restarts from scratch every tool round trip; the
	// items live in ADAPTER memory because dsh-llm's reasoning ContentBlock is
	// a closed shape that cannot carry them through the harness]-[entries are
	// namespaced per ACCOUNT × CONVERSATION × MODEL, idle out via a sliding
	// TTL, and the whole store is dropped on auth transitions, so replay
	// degrades to the old behavior instead of leaking across contexts]
	private readonly replayByScope = new Map<
		string,
		Map<string, ReasoningReplayEntry>
	>();
	// Call-id entries kept per scope; see {@link captureReasoning}.
	private static readonly REPLAY_CALL_LIMIT = 64;
	// Conversation scopes kept at once; bounds memory when many sessions interleave.
	private static readonly REPLAY_SCOPE_LIMIT = 32;
	// How long a captured entry stays replayable; tool round trips take minutes, not hours.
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

	// Discovery fetcher: resolves the session through the refresh-aware path.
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

	// Drop cached catalogs after login/logout so the next list does not reuse a stale plan.
	clearAccountCatalog(account?: string): void {
		this.catalogs.clear(account);
	}

	// Default and secondary accounts each seed their own persisted catalog.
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
			// A permanent refresh failure deletes the stored session: the provider
			// is logged out, so hide it instead of showing a stale static catalog.
			if (isMissingOrInvalidCredential(error)) {
				return [];
			}
			this.options.onWarn?.(
				`copilot model discovery failed; using the built-in catalog (${errorChain(error)})`,
			);
			return this.staticModels(provider);
		}
	}

	// The discovered entry for one model. Resolved through the cache's
	// stale-while-revalidate path: capability metadata must stay stable across
	// a long conversation — a mid-turn refetch must neither block nor fail the
	// call before provider I/O.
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

	// [2026-08-23]-[a manually configured responses-only model combined with
	// `discovery:false` left discovered() undefined, so copilotRequestWire
	// silently defaulted to /chat/completions and the request 404/400'd at the
	// gateway; an explicit config wire must win over catalog inference]-[config
	// `models[].wire` now routes the request even without discovery]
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

	// The replay scope isolating one ACCOUNT × CONVERSATION × MODEL. The
	// account identity is the session's long-lived GitHub token (stable across
	// Copilot-token refreshes, different per GitHub login); the conversation is
	// the loop-stamped `sessionId`, falling back to the first message's id
	// when a hand-built request carries no session stamp. Identity-free
	// requests have no replay scope; the model separates
	// wire families. A call id captured in one scope is invisible to every
	// other scope, so reused ids cannot leak reasoning across accounts,
	// conversations, or models.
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

	// Store one response's completed reasoning items behind every call id it
	// produced, inside one replay scope. Retention: a CONSUMED entry is kept —
	// every later round of the same conversation replays ALL its earlier
	// function_calls — until it idles out of the TTL (see {@link replayFor})
	// or the per-scope entry cap evicts it oldest-first. All calls of one
	// response share ONE entry object: toResponsesInput dedupes replays by
	// array reference, so parallel calls replay the items once instead of once
	// per call.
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
			// Refresh the scope's recency so an active conversation is never the
			// scope-cap eviction victim.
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
		// Blobs reach tens of kilobytes; cap the ENTRY count and evict the oldest
		// by insertion order rather than tracking bytes — eviction merely degrades
		// ancient calls to the pre-capture behavior.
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

	// The replay items for one call id in one scope, when still fresh. The TTL
	// bounds IDLE time, not total age: a hit refreshes the entry (and its
	// eviction recency), so an ongoing conversation keeps its chain alive
	// while a conversation that stopped asking forgets within the TTL. An
	// absent or aged-out entry answers `undefined` — the no-replay
	// degradation, never an error.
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

	// Drop every captured replay entry. Lookup correctness never depends on
	// the call — the scope already carries the account identity — but the host
	// wiring invokes this on every copilot auth transition (login, logout,
	// credential death) so a switched account's memory never holds the
	// previous account's encrypted reasoning at all; conversation teardown is
	// bounded by the TTL and the caps.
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

	// Capability resolution of the provider's own models (the pool resolves members here).
	async resolveOwnModel(
		provider: string,
		model: string,
	): Promise<LlmResolvedModelInfo> {
		const discovered = await this.discovered(model);
		const configured = this.options.models.find((entry) => entry.id === model);
		// Efforts come from the discovered catalog's reasoning_effort array; a
		// model that did not advertise one exposes none, so the harness rejects
		// an explicit effort before provider I/O instead of the API 400ing
		// (Copilot returns invalid_request_body for models that cannot reason).
		// A configured default effort still merges in: the picker then
		// preselects it even for models the catalog does not cover.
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
			// The discovered catalog decides the protocol: `/responses`-only model
			// families (gpt-5.5/5.6, …) reject /chat/completions outright, and
			// dual-protocol models reroute there once the request combines function
			// tools with a reasoning effort (gpt-5.4 400s on the chat wire then).
			// A configured `wire` outranks the catalog (see configuredWireEntry).
			const configuredWire = this.configuredWireEntry(options.model);
			const discovered =
				configuredWire === undefined
					? await this.discovered(options.model)
					: undefined;
			const wire = copilotRequestWire(configuredWire ?? discovered, options);
			const maxOutputTokens = discovered?.maxOutputTokens;
			let session = await this.options.tokens.session(account);
			// Replay scope: account identity × conversation × model (see
			// replayScope); a Copilot-token refresh preserves the GitHub token, so
			// the 401 retry below reuses it too.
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
				// One forced refresh + retry on an unexpired-but-rejected token. The
				// editor version is force-refreshed too: a 401 `IDE token expired`
				// means GitHub raised its minimum VS Code version, and only a fresh
				// Editor-Version header fixes that (a new token does not).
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
					// Copilot has no provider-specific reset reader yet. The shared
					// mapper still honors its generic retry-after header and warns with
					// rate-limit-shaped headers/body when GitHub sends another signal.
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
				// The normalizer doubles as the capture point for completed reasoning.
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
						toResponsesInput(
							messages,
							effectiveOptions.system,
							// Captured completed reasoning replays ahead of its tool call.
							(callId) => this.replayFor(replayScopeKey, callId),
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
