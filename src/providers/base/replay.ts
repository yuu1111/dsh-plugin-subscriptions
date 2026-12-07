import { createHash } from "node:crypto";
import type {
	GenerateOptions,
	ReplayEnvelope,
	StreamChunk,
} from "@deepseek-ai/dsh-llm";
import type { RequestEndObserver, UsageChunk } from "../../core/request-end.js";
import type { AccountAwareAdapter } from "./accounts.js";

const REPLAY_KIND = "subscriptions-account-replay";

type ReplayMessage = GenerateOptions["messages"][number];

/**
 * 1 件のメッセージの再生状態を、実際に使うアカウントとモデルへ結び直す
 *
 * @param message - 対象のメッセージ
 * @param options - 生成オプション
 * @param key - アカウントとモデルから作った識別キー
 * @param model - 実際に使うモデル
 * @returns 再生状態を結び直した(または捨てた)メッセージ
 */
function rebindReplay(
	message: ReplayMessage,
	options: GenerateOptions,
	key: string,
	model: string,
): ReplayMessage {
	if (
		message.role !== "assistant" ||
		message.source?.replayState === undefined
	) {
		return message;
	}
	const source = message.source;
	if (
		source.replayState === null ||
		typeof source.replayState !== "object" ||
		!("response" in source.replayState)
	) {
		return message;
	}
	const replay = source.replayState as ReplayEnvelope;
	const response = replay.response;
	if (
		response !== null &&
		typeof response === "object" &&
		"kind" in response &&
		response.kind === REPLAY_KIND
	) {
		if (
			"version" in response &&
			response.version === 1 &&
			"key" in response &&
			response.key === key &&
			"state" in response
		) {
			return {
				...message,
				source: {
					...source,
					provider: options.provider,
					model,
					replayState: { ...replay, response: response.state },
				},
			};
		}
		const { replayState: _discarded, ...withoutReplay } = source;
		return { ...message, source: withoutReplay };
	}
	// Unwrapped older histories retain their existing direct-route behavior.
	// An alias alone cannot identify which concrete member produced old replay.
	if (source.provider === options.provider && source.model === model) {
		return message;
	}
	const { replayState: _discarded, ...withoutReplay } = source;
	return { ...message, source: withoutReplay };
}

/**
 * Bind opaque provider replay to the concrete account/model behind a public route alias.
 *
 * This is the one path the pool member, independent-entry and direct-fallback
 * routes all reach, so it is also where a finished request is reported to
 * `onRequestEnd`. The report runs in `finally`, so it
 * covers a stream that ends normally, throws, or is closed early: the pool
 * closes a member with `return()` after a failed-before-output attempt that
 * may already have yielded usage, and DSH counts such attempts too. Only the
 * last usage chunk counts, and a stream without one reports nothing.
 *
 * @param adapter - アカウント指定でストリームするアダプター
 * @param options - 生成オプション
 * @param account - 実際に使うアカウント
 * @param model - 実際に使うモデル
 * @param onRequestEnd - リクエスト終了時の通知先
 * @returns ストリームのチャンク
 */
export async function* streamAccountWithReplay(
	adapter: Pick<AccountAwareAdapter, "streamAccount">,
	options: GenerateOptions,
	account: string,
	model = options.model,
	onRequestEnd?: RequestEndObserver,
): AsyncIterable<StreamChunk> {
	const key = createHash("sha256")
		.update(JSON.stringify([options.provider, account, model]))
		.digest("hex");
	const messages = options.messages.map((message) =>
		rebindReplay(message, options, key, model),
	);
	let usage: UsageChunk | undefined;
	try {
		for await (const chunk of adapter.streamAccount(
			{ ...options, model, messages },
			account,
		)) {
			if (chunk.type === "usage") {
				usage = chunk;
			}
			if (chunk.type === "finish" && chunk.replayState !== undefined) {
				yield {
					...chunk,
					replayState: {
						...chunk.replayState,
						response: {
							kind: REPLAY_KIND,
							version: 1,
							key,
							state: chunk.replayState.response,
						},
					},
				};
			} else {
				yield chunk;
			}
		}
	} finally {
		if (usage !== undefined && onRequestEnd !== undefined) {
			try {
				onRequestEnd({
					provider: options.provider,
					account,
					model,
					chunk: usage,
					finishedAt: Date.now(),
				});
			} catch {
				// Tracking must never alter the stream (HOOK-NONBLOCK); the observer warns itself.
			}
		}
	}
}
