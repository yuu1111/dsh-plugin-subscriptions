import timers from "node:timers/promises";
import type { AttachmentStore } from "@deepseek-ai/dsh-attachment";
import type {
	GenerateOptions,
	LlmModelInfo,
	LlmProviderInfo,
	LlmResolvedModelInfo,
	StreamChunk,
} from "@deepseek-ai/dsh-llm";
import {
	EMPTY_RESPONSE_CODE,
	LlmError,
	ReasoningEffortId,
} from "@deepseek-ai/dsh-llm";
import { idleWatchdog, withAbortSignal } from "../../core/async.js";
import { mapFetchFailure } from "../../core/errors.js";
import { proxiedFetch } from "../../core/http.js";
import {
	GoogleInteractionsStream,
	googleInteractionsRequest,
} from "../../translate/google-ai-ultra.js";
import { resolveImages } from "../../translate/resolved.js";
import { parseSse } from "../../translate/sse.js";
import type {
	AccountAwareAdapter,
	AccountTokenManager,
} from "../base/accounts.js";
import {
	effortDisplayName,
	type ModelEntry,
	mergeReasoning,
} from "../base/models.js";
import {
	classifyGoogleAiUltraError,
	GoogleAllowanceCooldowns,
	type GoogleErrorDecision,
	googleAiUltraLlmError,
} from "./errors.js";
import {
	GOOGLE_AI_ULTRA_CONTEXT_WINDOW,
	googleThinkingProfile,
	SINGLE_REQUEST_OUTPUT_CAP,
} from "./models.js";
import type { GoogleAiUltraSession } from "./session.js";

type FetchFn = typeof fetch;
interface Options {
	models: readonly ModelEntry[];
	tokens: Pick<
		AccountTokenManager<GoogleAiUltraSession>,
		"session" | "defaultAccount" | "hasSession" | "resolveAccount"
	>;
	streamIdleTimeoutMs: number;
	clientId: string;
	fetchFn?: FetchFn;
	resolveAttachments?: () => AttachmentStore | undefined;
	defaultEffortOf?: (model: string) => string | undefined;
	cooldowns?: GoogleAllowanceCooldowns;
}

class GoogleRequestError extends Error {
	constructor(readonly decision: GoogleErrorDecision) {
		super(decision.message);
	}
}

export class GoogleAiUltraAdapter implements AccountAwareAdapter {
	private readonly url: string;
	private readonly cooldowns: GoogleAllowanceCooldowns;

	constructor(private readonly options: Options) {
		this.url =
			"https://generativelanguage.googleapis.com/v1beta/interactions:createPerUserQuota";
		this.cooldowns = options.cooldowns ?? new GoogleAllowanceCooldowns();
	}

	providerInfo(provider: string): LlmProviderInfo {
		return { id: provider, name: "Google AI Ultra" };
	}

	providerRetryPolicy() {
		// All request retries are accounted for here, including the one-time 401 refresh.
		return {
			mode: "normal" as const,
			maxRetries: 0,
			retryableCodes: [],
			initialDelayMs: 500,
			maxDelayMs: 10_000,
			jitterRatio: 0,
		};
	}

	listModels(provider: string): Promise<readonly LlmModelInfo[]> {
		return this.listOwnModels(provider);
	}

	async listOwnModels(
		provider: string,
		account?: string,
	): Promise<readonly LlmModelInfo[]> {
		const key = account ?? (await this.options.tokens.defaultAccount());
		if (key === undefined || !(await this.options.tokens.hasSession(key))) {
			return [];
		}
		return this.options.models.map(({ id, name, inputModalities }) => ({
			provider,
			id,
			name: name ?? id,
			...(inputModalities === undefined ? {} : { inputModalities }),
		}));
	}

	clearAccountCatalog(account?: string): void {
		this.cooldowns.clear(account);
	}

	resolveModel(provider: string, model: string): Promise<LlmResolvedModelInfo> {
		return this.resolveOwnModel(provider, model);
	}

	async resolveOwnModel(
		provider: string,
		model: string,
	): Promise<LlmResolvedModelInfo> {
		const entry = this.options.models.find((item) => item.id === model);
		if (!entry) {
			throw new LlmError(
				`Unknown Google AI Ultra model: ${model}`,
				"NO_ADAPTER",
			);
		}
		const profile = googleThinkingProfile(model);
		const reasoning = mergeReasoning(
			this.options.defaultEffortOf?.(model),
			profile && {
				efforts: profile.levels.map((level) => ({
					id: ReasoningEffortId(level),
					name: effortDisplayName(level),
				})),
				defaultEffort: ReasoningEffortId(profile.defaultLevel),
			},
		);
		return {
			provider,
			id: model,
			name: entry.name ?? model,
			inputModalities: entry.inputModalities ?? ["text", "image"],
			context: {
				contextWindow: entry.contextWindow ?? GOOGLE_AI_ULTRA_CONTEXT_WINDOW,
			},
			defaultMaxTokens: Math.min(
				entry.maxTokens ?? SINGLE_REQUEST_OUTPUT_CAP,
				SINGLE_REQUEST_OUTPUT_CAP,
			),
			...(reasoning ? { reasoning } : {}),
		};
	}

	async *stream(options: GenerateOptions): AsyncIterable<StreamChunk> {
		const account = await this.options.tokens.defaultAccount();
		if (account === undefined) {
			throw new LlmError(
				"Sign in to Google AI Ultra in Settings → Subscriptions.",
				"MISSING_CREDENTIAL",
			);
		}
		yield* this.streamAccount(options, account);
	}

	async *streamAccount(
		options: GenerateOptions,
		account: string,
	): AsyncIterable<StreamChunk> {
		const key = await this.options.tokens.resolveAccount(account);
		const active = this.cooldowns.active(key);
		if (active) {
			throw googleAiUltraLlmError(active);
		}
		const info = await this.resolveOwnModel(options.provider, options.model);
		const watchdog = idleWatchdog(
			options.signal,
			this.options.streamIdleTimeoutMs,
		);
		const signal = watchdog.signal;
		const tokens = this.options.tokens;
		let session: GoogleAiUltraSession;
		let didRefresh = false;
		let rpmRetries = 0;
		let transientRetries = 0;
		try {
			const messages = await resolveImages(
				options.messages,
				this.options.resolveAttachments?.(),
				signal,
			);
			const body = JSON.stringify(
				googleInteractionsRequest(options, messages, info.defaultMaxTokens),
			);
			session = await withAbortSignal(() => tokens.session(key), signal);
			for (;;) {
				signal.throwIfAborted();
				if (session.clientId !== this.options.clientId) {
					throw new LlmError(
						"Sign in with the current approved Google AI Ultra client",
						"AUTH",
					);
				}
				const cooldown = this.cooldowns.active(key);
				if (cooldown) {
					throw googleAiUltraLlmError(cooldown);
				}
				let emitted = false;
				try {
					watchdog.pulse();
					const response = await (this.options.fetchFn ?? proxiedFetch)(
						this.url,
						{
							method: "POST",
							redirect: "error",
							signal,
							body,
							headers: {
								Authorization: `Bearer ${session.accessToken}`,
								"Content-Type": "application/json",
								Accept: "text/event-stream",
							},
						},
					);
					if (!response.ok) {
						const error = await response.text().catch(() => "");
						throw new GoogleRequestError(
							classifyGoogleAiUltraError(
								response.status,
								error,
								response.headers,
							),
						);
					}
					if (!response.body) {
						throw new LlmError(
							"Google AI Ultra returned no stream",
							EMPTY_RESPONSE_CODE,
						);
					}
					const stream = new GoogleInteractionsStream((error) => {
						throw new GoogleRequestError(
							classifyGoogleAiUltraError(undefined, error, response.headers),
						);
					});
					for await (const frame of parseSse(response.body, () =>
						watchdog.pulse(),
					)) {
						if (frame.data.trim() === "[DONE]") {
							continue;
						}
						let payload: unknown;
						try {
							payload = JSON.parse(frame.data);
						} catch {
							if (frame.event === "error") {
								throw new GoogleRequestError(
									classifyGoogleAiUltraError(
										undefined,
										frame.data,
										response.headers,
									),
								);
							}
							throw new LlmError(
								"Google AI Ultra returned a malformed stream event",
								"TRANSPORT",
							);
						}
						for (const chunk of stream.push(payload, frame.event)) {
							emitted = true;
							yield chunk;
						}
						if (stream.completed) {
							return;
						}
					}
					signal.throwIfAborted();
					throw new LlmError(
						"Google stream ended before interaction.completed",
						"TRANSPORT",
					);
				} catch (error) {
					signal.throwIfAborted();
					if (!(error instanceof GoogleRequestError)) {
						throw error;
					}
					const { decision } = error;
					this.cooldowns.record(key, decision);
					// A response that has begun streaming cannot be replayed safely.
					if (!emitted && decision.kind === "unauthorized" && !didRefresh) {
						didRefresh = true;
						session = await withAbortSignal(
							() => tokens.session(key, true),
							signal,
						);
						continue;
					}
					if (!emitted) {
						let delay: number | undefined;
						if (decision.kind === "rate_limited" && rpmRetries < 2) {
							rpmRetries += 1;
							delay =
								(decision.waitSeconds ?? 15) * 1000 + Math.random() * 2000;
						} else if (decision.kind === "transient" && transientRetries < 2) {
							delay = 2000 * 2 ** transientRetries;
							transientRetries += 1;
						}
						if (delay !== undefined) {
							watchdog.pause();
							await timers.setTimeout(delay, undefined, { signal });
							continue;
						}
					}
					throw googleAiUltraLlmError(decision);
				}
			}
		} catch (error) {
			// Transport errors are surfaced without causes that might echo request headers.
			if (error instanceof LlmError && !signal.aborted) {
				throw error;
			}
			throw mapFetchFailure(
				"Google AI Ultra",
				undefined,
				watchdog,
				options.signal,
			);
		} finally {
			watchdog.stop();
		}
	}
}
