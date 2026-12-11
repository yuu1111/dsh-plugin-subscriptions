/**
 * Copilot プロバイダーが使う OpenAI Chat Completions の SSE ワイヤ形式を変換する
 * Responses の変換処理と同様に、SSE チャンクを StreamChunk に変換するプッシュ型の
 * 状態機械（{@link ChatCompletionsStreamTranslator}）なので、テストにストリームは不要
 */

import type {
	ContentBlock,
	StreamChunk,
	TokenUsage,
} from "@deepseek-ai/dsh-llm";
import { EMPTY_RESPONSE_CODE, LlmError } from "@deepseek-ai/dsh-llm";
import { ToolCallId } from "../core/compat.js";
import { parseSse } from "./sse.js";

/**
 * この変換処理が読み取る Chat Completions チャンクの型のサブセット
 */
export interface ChatCompletionsStreamEvent {
	choices?: {
		index?: number;
		delta?: {
			content?: string | null;
			role?: string;
			reasoning_content?: string | null;
			// Copilot's Gemini models stream thinking as `reasoning_text`.
			reasoning_text?: string | null;
			tool_calls?: {
				index?: number;
				id?: string;
				function?: { name?: string; arguments?: string };
			}[];
		};
		finish_reason?: string | null;
	}[];
	usage?: ChatCompletionsUsage | null;
}

/** イベントのフィールドはすべて省略可能なので、構造上の要件は JSON オブジェクトであることだけ */
function isStreamEvent(value: unknown): value is ChatCompletionsStreamEvent {
	return typeof value === "object" && value !== null && !Array.isArray(value);
}

/**
 * Chat Completions の `usage` オブジェクトの構造
 */
export interface ChatCompletionsUsage {
	prompt_tokens: number;
	completion_tokens: number;
	prompt_tokens_details?: { cached_tokens?: number };
	completion_tokens_details?: { reasoning_tokens?: number };
}

/**
 * Chat Completions の使用量を、重複のないハーネスの集計値に変換する
 *
 * キャッシュ済みの
 * 入力は `inputTokens` から差し引き、`cacheReadTokens` に計上する
 *
 * @param usage - 終端チャンクで受け取った使用量
 * @returns ハーネス形式のトークン使用量
 */
export function mapChatCompletionsUsage(
	usage: ChatCompletionsUsage,
): TokenUsage {
	const cached = usage.prompt_tokens_details?.cached_tokens;
	const reasoning = usage.completion_tokens_details?.reasoning_tokens;
	return {
		inputTokens: usage.prompt_tokens - (cached ?? 0),
		outputTokens: usage.completion_tokens,
		...(cached !== undefined ? { cacheReadTokens: cached } : {}),
		...(reasoning !== undefined ? { reasoningTokens: reasoning } : {}),
	};
}

/** 組み立て中で、まだ閉じていないハーネスのブロック1件 */
interface OpenBlock {
	index: number;
	kind: "text" | "reasoning" | "tool-call";
	text: string;
	callId: string;
	name?: string;
}

/** 開いているブロック1件から最終的な ContentBlock を組み立てる */
function closeBlock(block: OpenBlock): ContentBlock {
	switch (block.kind) {
		case "text":
			return { type: "text", text: block.text };
		case "reasoning":
			return { type: "reasoning", text: block.text };
		case "tool-call":
			return {
				type: "tool-call",
				id: ToolCallId(block.callId),
				name: block.name ?? "",
				arguments: block.text,
			};
	}
}

/**
 * 差分から推論テキストを読み取る
 *
 * Copilot の Gemini モデルは `reasoning_text` を使用する
 *
 * @param delta - 選択肢の差分
 * @returns 推論テキスト
 *   差分に含まれなければ undefined
 */
function reasoningOf(delta: {
	reasoning_content?: string | null;
	reasoning_text?: string | null;
}): string | undefined {
	if (typeof delta.reasoning_content === "string") {
		return delta.reasoning_content;
	}
	return typeof delta.reasoning_text === "string"
		? delta.reasoning_text
		: undefined;
}

/**
 * プッシュ型の Chat Completions SSE 変換処理
 *
 * パース済みのチャンクオブジェクトを順に
 * {@link push} に渡し、出力されるハーネスの StreamChunks を集める
 *
 * 終端の
 * `finish_reason` チャンクですべてのブロックを閉じるが、finish チャンクは送信待ちにする
 * だけ
 *
 * 使用量は終端の finish より先に出力する必要があり、使用量を含むチャンクは上流に
 * よって異なる
 *
 * OpenAI 形式のストリームは末尾に使用量だけのチャンクを送る
 * （stream_options.include_usage）
 *
 * 一方、Copilot の Gemini モデルは使用量オブジェクトを
 * 全チャンクに付けるが、実際の値は finish チャンクにだけ入り、ほかはゼロになる
 * したがって `usage` の存在だけでチャンクの処理を打ち切らず、差分は常に処理する
 * finish が送信待ちになり、使用量も受信したら、終端の2チャンクを順に出力する
 * （finish が送信待ちの後に使用量だけのチャンクが届いた場合も同様）
 *
 * `flush()` は
 * ストリームで `[DONE]`（または EOF）を受け取った時点で残っているものを出力する
 */
export class ChatCompletionsStreamTranslator {
	// Text/reasoning blocks keyed by kind; tool calls keyed by their wire index.
	private blocks = new Map<string, OpenBlock>();
	private order: OpenBlock[] = [];
	private nextIndex = 0;
	private sawToolCall = false;
	private pendingUsage: ChatCompletionsUsage | undefined;
	private armedFinish: StreamChunk | undefined;
	// Set once the terminal finish chunk was emitted.
	terminated = false;

	private open(
		key: string,
		kind: OpenBlock["kind"],
		chunks: StreamChunk[],
		callId = "",
		name?: string,
	): OpenBlock {
		const block: OpenBlock = {
			index: this.nextIndex++,
			kind,
			text: "",
			callId,
			...(name === undefined ? {} : { name }),
		};
		this.blocks.set(key, block);
		this.order.push(block);
		chunks.push({ type: "block-start", index: block.index, blockType: kind });
		return block;
	}

	private close(key: string, chunks: StreamChunk[]): void {
		const block = this.blocks.get(key);
		if (block === undefined) {
			return;
		}
		this.blocks.delete(key);
		chunks.push({
			type: "block-end",
			index: block.index,
			block: closeBlock(block),
		});
	}

	private closeAll(chunks: StreamChunk[]): void {
		for (const key of this.blocks.keys()) {
			this.close(key, chunks);
		}
	}

	// Build the terminal finish chunk for one wire finish reason.
	private finishChunk(finishReason: string | null | undefined): StreamChunk {
		if (this.order.length === 0) {
			return {
				type: "finish",
				reason: {
					kind: "error",
					failure: {
						message: "model returned a completed response with no content",
						code: EMPTY_RESPONSE_CODE,
					},
				},
			};
		}
		switch (finishReason) {
			case "tool_calls":
				return { type: "finish", reason: { kind: "tool-calls" } };
			case "length":
				return { type: "finish", reason: { kind: "max-tokens" } };
			case "content_filter":
				return {
					type: "finish",
					reason: {
						kind: "error",
						failure: {
							message:
								"the response was blocked by the provider content filter",
							code: "CONTENT_FILTER",
						},
					},
				};
			default:
				return {
					type: "finish",
					reason: { kind: this.sawToolCall ? "tool-calls" : "stop" },
				};
		}
	}

	// Usage, then the armed finish: the only order the harness accepts.
	private drainTerminal(chunks: StreamChunk[]): void {
		if (this.pendingUsage !== undefined) {
			chunks.push({
				type: "usage",
				usage: mapChatCompletionsUsage(this.pendingUsage),
			});
			this.pendingUsage = undefined;
		}
		if (this.armedFinish !== undefined) {
			chunks.push(this.armedFinish);
			this.armedFinish = undefined;
			this.terminated = true;
		}
	}

	// Emit text, reasoning and tool-call deltas of one chunk's delta.
	// @param delta - the choice delta.
	// @param chunks - output list the produced chunks are appended to.
	private pushDelta(
		delta: NonNullable<
			NonNullable<ChatCompletionsStreamEvent["choices"]>[number]["delta"]
		>,
		chunks: StreamChunk[],
	): void {
		if (typeof delta.content === "string" && delta.content.length > 0) {
			const block =
				this.blocks.get("content") ?? this.open("content", "text", chunks);
			block.text += delta.content;
			chunks.push({
				type: "text-delta",
				index: block.index,
				text: delta.content,
			});
		}
		const reasoning = reasoningOf(delta);
		if (reasoning !== undefined && reasoning.length > 0) {
			const block =
				this.blocks.get("reasoning") ??
				this.open("reasoning", "reasoning", chunks);
			block.text += reasoning;
			chunks.push({
				type: "reasoning-delta",
				index: block.index,
				text: reasoning,
			});
		}
		for (const call of delta.tool_calls ?? []) {
			this.pushToolCall(call, chunks);
		}
	}

	// Emit the deltas of one streamed tool call, opening its block on first sight.
	// @param call - the streamed tool-call fragment.
	// @param chunks - output list the produced chunks are appended to.
	private pushToolCall(
		call: NonNullable<
			NonNullable<
				NonNullable<ChatCompletionsStreamEvent["choices"]>[number]["delta"]
			>["tool_calls"]
		>[number],
		chunks: StreamChunk[],
	): void {
		const key = `call:${String(call.index ?? 0)}`;
		let block = this.blocks.get(key);
		if (block === undefined) {
			this.sawToolCall = true;
			block = this.open(
				key,
				"tool-call",
				chunks,
				call.id ?? "",
				call.function?.name,
			);
			chunks.push({
				type: "tool-call-delta",
				index: block.index,
				id: ToolCallId(block.callId),
				...(block.name === undefined ? {} : { name: block.name }),
				argumentsDelta: "",
			});
		}
		if (
			call.function?.arguments !== undefined &&
			call.function.arguments.length > 0
		) {
			block.text += call.function.arguments;
			chunks.push({
				type: "tool-call-delta",
				index: block.index,
				id: ToolCallId(block.callId),
				argumentsDelta: call.function.arguments,
			});
		}
	}

	// Process one parsed chat-completion chunk.
	// @param event - the parsed chunk object.
	// @returns the StreamChunks this event produced (possibly none).
	push(event: ChatCompletionsStreamEvent): StreamChunk[] {
		if (this.terminated) {
			return [];
		}
		const chunks: StreamChunk[] = [];
		const usage = event.usage;
		const hasUsage = usage !== undefined && usage !== null;
		if (hasUsage) {
			this.pendingUsage = usage;
		}
		const choice = event.choices?.[0];
		const delta = choice?.delta;
		if (delta !== undefined) {
			this.pushDelta(delta, chunks);
		}
		if (choice?.finish_reason !== undefined && choice.finish_reason !== null) {
			this.closeAll(chunks);
			// Only arm: usage must be emitted before the terminal finish, and it
			// may still arrive (OpenAI's trailing usage-only chunk) or may have
			// arrived in this very chunk (Gemini folds it in). The drain below or
			// flush() releases the pair.
			if (this.armedFinish === undefined) {
				this.armedFinish = this.finishChunk(choice.finish_reason);
			}
		}
		// Drain at the terminal point: this chunk carried usage AND either the
		// finish is armed (usage + finish pair complete — same chunk for Gemini,
		// trailing chunk for OpenAI) or the chunk is usage-only (no choices to
		// process). Mid-stream usage carriers (Gemini's zero-usage deltas) keep
		// their pendingUsage for a later drain; only the final real usage is
		// emitted.
		if (hasUsage && (this.armedFinish !== undefined || choice === undefined)) {
			this.drainTerminal(chunks);
		}
		return chunks;
	}

	// Emit whatever the stream left pending (`[DONE]` or EOF without a final
	// usage chunk). Safe to call repeatedly.
	// @returns the remaining terminal chunks.
	flush(): StreamChunk[] {
		const chunks: StreamChunk[] = [];
		this.drainTerminal(chunks);
		return chunks;
	}
}

/**
 * Chat Completions の SSE バイトストリームを読み取り、ハーネスの StreamChunks を生成する
 *
 * @param stream - 生のレスポンス本文
 * @param onActivity - 無通信状態の監視に使う、通信があったときのコールバック
 * @returns チャンクのストリーム
 *   finish チャンクが一度も来ずにストリームが終わると例外をスローする
 */
export async function* streamChatCompletions(
	stream: ReadableStream<Uint8Array>,
	onActivity?: () => void,
): AsyncGenerator<StreamChunk> {
	const translator = new ChatCompletionsStreamTranslator();
	for await (const sseEvent of parseSse(stream, onActivity)) {
		if (sseEvent.data === "[DONE]") {
			yield* translator.flush();
			return;
		}
		let parsed: unknown;
		try {
			parsed = JSON.parse(sseEvent.data);
		} catch (error) {
			throw new LlmError(
				`malformed SSE payload: ${sseEvent.data.slice(0, 120)}`,
				"MALFORMED_RESPONSE",
				{ cause: error },
			);
		}
		if (!isStreamEvent(parsed)) {
			throw new LlmError(
				`malformed SSE payload: ${sseEvent.data.slice(0, 120)}`,
				"MALFORMED_RESPONSE",
			);
		}
		yield* translator.push(parsed);
		if (translator.terminated) {
			return;
		}
	}
	yield* translator.flush();
	if (!translator.terminated) {
		throw new LlmError(
			"chat completions SSE stream ended before a finish chunk",
			"STREAM_CLOSED",
		);
	}
}
