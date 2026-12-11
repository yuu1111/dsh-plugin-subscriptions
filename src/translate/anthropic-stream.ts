import type {
	ContentBlock,
	ReplayEnvelope,
	StreamChunk,
	TokenUsage,
} from "@deepseek-ai/dsh-llm";
import {
	CONTEXT_WINDOW_EXCEEDED_CODE,
	EMPTY_RESPONSE_CODE,
	LlmError,
} from "@deepseek-ai/dsh-llm";
import { ToolCallId } from "../core/compat.js";
import {
	REDACTED_THINKING_TEXT,
	responseContentDigest,
} from "./anthropic-digest.js";
import {
	type AnthropicStreamEvent,
	parseStreamEvent,
} from "./anthropic-stream-events.js";
import type {
	AnthropicBlockReplay,
	AnthropicReplayResponse,
	ThinkingBinding,
} from "./anthropic-types.js";
import { parseSse } from "./sse.js";

/** 組み立て中で、まだ閉じていないハーネスのブロック1件 */
interface OpenBlock {
	index: number;
	kind: "text" | "reasoning" | "tool-call";
	text: string;
	callId: string;
	name?: string;
	// A `thinking` block's signature, accumulated from `signature_delta`.
	signature?: string;
	// A `redacted_thinking` block's opaque payload.
	redactedData?: string;
}

/** 閉じたブロック1件から終了時のエンベロープに追加するリプレイ用エントリ */
function blockReplay(block: OpenBlock): AnthropicBlockReplay {
	if (block.kind !== "reasoning") {
		return {};
	}
	if (block.redactedData !== undefined && block.redactedData.length > 0) {
		return { redactedData: block.redactedData };
	}
	if (block.signature !== undefined && block.signature.length > 0) {
		return { signature: block.signature };
	}
	return {};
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
 * Anthropic の `error` イベントを分類し、スロー用の LlmError に変換する
 *
 * @param error - 受信したエラーオブジェクト
 * @returns 変換後のエラー
 */
export function anthropicFailure(
	error: { type?: string; message?: string } | undefined,
): LlmError {
	const type = error?.type ?? "unknown_error";
	const message = error?.message ?? `Anthropic reported ${type}`;
	if (type === "invalid_request_error" && /prompt is too long/i.test(message)) {
		return new LlmError(message, CONTEXT_WINDOW_EXCEEDED_CODE);
	}
	if (type === "rate_limit_error") {
		return new LlmError(message, "RATE_LIMIT");
	}
	if (type === "authentication_error") {
		return new LlmError(message, "AUTH");
	}
	return new LlmError(message, "SERVER");
}

/** 終端の使用量チャンクまで保持する入力トークン数 */
interface PendingUsage {
	inputTokens: number;
	cacheReadTokens?: number;
	cacheWriteTokens?: number;
}

/**
 * メッセージ開始時に記録した使用量を、`message_delta` で報告されたフィールドの値に置き換える
 *
 * @param total - `message_delta` イベントの使用量オブジェクト
 * @param pending - `message_start` で記録した使用量
 * @returns 入力側の累積使用量
 */
function cumulativeUsage(
	total: NonNullable<AnthropicStreamEvent["usage"]>,
	pending: PendingUsage | undefined,
): PendingUsage {
	const cacheRead = total.cache_read_input_tokens ?? pending?.cacheReadTokens;
	const cacheWrite =
		total.cache_creation_input_tokens ?? pending?.cacheWriteTokens;
	return {
		inputTokens: total.input_tokens ?? pending?.inputTokens ?? 0,
		...(cacheRead !== undefined ? { cacheReadTokens: cacheRead } : {}),
		...(cacheWrite !== undefined ? { cacheWriteTokens: cacheWrite } : {}),
	};
}

/**
 * Anthropic の `stop_reason` をハーネスの終了理由に変換する
 *
 * @param reason - 受信した終了理由
 * @param current - 受信した理由が不明か存在しない場合に維持する理由
 * @returns ハーネスの終了理由
 */
function mapStopReason(
	reason: string | undefined,
	current: "stop" | "tool-calls" | "max-tokens",
): "stop" | "tool-calls" | "max-tokens" {
	switch (reason) {
		case "end_turn":
		case "stop_sequence":
			return "stop";
		case "tool_use":
			return "tool-calls";
		case "max_tokens":
			return "max-tokens";
		default:
			return current;
	}
}

/**
 * 推論ブロックに `signature_delta` の断片を追加する
 *
 * @param block - 差分の対象となる組み立て中のブロック
 * @param fragment - イベントに含まれる署名の断片
 *   存在する場合のみ
 */
function appendSignature(block: OpenBlock, fragment: string | undefined): void {
	if (block.kind === "reasoning") {
		block.signature = (block.signature ?? "") + (fragment ?? "");
	}
}

/**
 * プッシュ型の Anthropic SSE 変換処理
 *
 * パース済みのイベントオブジェクトを順に
 * {@link push} に渡し、出力されるハーネスの StreamChunks を集める
 *
 * ブロックの
 * インデックスは出現順に割り当てる
 *
 * 終端の `finish` より前に `usage` を出力し、
 * その後は何も出力しない
 *
 * `error` イベントでは {@link LlmError} をスローする
 */
export class AnthropicStreamTranslator {
	private blocks = new Map<number, OpenBlock>();
	// Replay entry per emitted block, by harness index.
	private replay: AnthropicBlockReplay[] = [];
	// Each emitted block, by harness index, for the response-content digest.
	private emitted: ContentBlock[] = [];
	// Set once any block carries a signature or redacted payload worth replaying.
	private sawSignedThinking = false;
	private nextIndex = 0;

	// @param binding - what the request this response answers is bound to
	// ({@link assembleAnthropicMessages}); without it the response's thinking
	// is recorded unbound and never replayed.
	constructor(private readonly binding?: ThinkingBinding) {}

	private sawAnyBlock = false;
	private pendingUsage: PendingUsage | undefined;
	private outputTokens: number | undefined;
	private stopReason: "stop" | "tool-calls" | "max-tokens" = "stop";
	private usageEmitted = false;
	// Set once `message_stop` produced the terminal finish chunk.
	terminated = false;

	private open(
		wireIndex: number,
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
		this.blocks.set(wireIndex, block);
		this.sawAnyBlock = true;
		chunks.push({ type: "block-start", index: block.index, blockType: kind });
		return block;
	}

	// Emit one block's `block-end` and record its replay entry.
	private close(block: OpenBlock, chunks: StreamChunk[]): void {
		const entry = blockReplay(block);
		if (Object.keys(entry).length > 0) {
			this.sawSignedThinking = true;
		}
		this.replay[block.index] = entry;
		const content = closeBlock(block);
		this.emitted[block.index] = content;
		chunks.push({ type: "block-end", index: block.index, block: content });
	}

	// The finish envelope: each thinking block's signature aligned with the
	// emitted blocks, plus the binding of the request it answered and a digest
	// of the response's own content. Absent when no block needs replay
	// metadata, so a response without signed thinking stores exactly what it
	// did before.
	private replayState(): ReplayEnvelope | undefined {
		// A response to a request sent after a refusal records the refusal even
		// without thinking of its own, so older thinking is never resent.
		if (!this.sawSignedThinking && this.binding?.reset !== true) {
			return undefined;
		}
		const blocks: AnthropicBlockReplay[] = [];
		for (let index = 0; index < this.nextIndex; index++) {
			blocks.push(this.replay[index] ?? {});
		}
		const emitted = this.emitted.filter(
			(block): block is ContentBlock => block !== undefined,
		);
		const response: AnthropicReplayResponse = {
			kind: "anthropic",
			version: 2,
			...(this.binding === undefined
				? {}
				: {
						prefix: this.binding.prefix,
						prev: this.binding.prev,
						...(this.binding.reset === true ? { reset: true as const } : {}),
					}),
			content: responseContentDigest(emitted),
		};
		return { response, blocks };
	}

	private emitUsage(chunks: StreamChunk[]): void {
		if (this.usageEmitted) {
			return;
		}
		this.usageEmitted = true;
		const usage: TokenUsage = {
			inputTokens: this.pendingUsage?.inputTokens ?? 0,
			outputTokens: this.outputTokens ?? 0,
			...(this.pendingUsage?.cacheReadTokens !== undefined
				? { cacheReadTokens: this.pendingUsage.cacheReadTokens }
				: {}),
			...(this.pendingUsage?.cacheWriteTokens !== undefined
				? { cacheWriteTokens: this.pendingUsage.cacheWriteTokens }
				: {}),
		};
		chunks.push({ type: "usage", usage });
	}

	// Record the usage a `message_start` event reports.
	// @param event - the `message_start` event.
	private onMessageStart(event: AnthropicStreamEvent): void {
		const usage = event.message?.usage;
		if (usage === undefined) {
			return;
		}
		this.pendingUsage = {
			inputTokens: usage.input_tokens ?? 0,
			...(usage.cache_read_input_tokens !== undefined
				? { cacheReadTokens: usage.cache_read_input_tokens }
				: {}),
			...(usage.cache_creation_input_tokens !== undefined
				? { cacheWriteTokens: usage.cache_creation_input_tokens }
				: {}),
		};
		this.outputTokens = usage.output_tokens ?? this.outputTokens;
	}

	// Open the harness block a `content_block_start` event begins.
	// @param event - the `content_block_start` event.
	// @param chunks - output list the produced chunks are appended to.
	private onBlockStart(
		event: AnthropicStreamEvent,
		chunks: StreamChunk[],
	): void {
		const wireIndex = event.index ?? 0;
		const block = event.content_block;
		switch (block?.type) {
			case "text":
				this.open(wireIndex, "text", chunks);
				break;
			case "thinking":
				this.startThinking(wireIndex, block, chunks);
				break;
			case "redacted_thinking": {
				// Encrypted reasoning: nothing readable to show, but the payload
				// must go back verbatim for the model to keep its reasoning.
				const opened = this.open(wireIndex, "reasoning", chunks);
				opened.text = REDACTED_THINKING_TEXT;
				if (typeof block.data === "string") {
					opened.redactedData = block.data;
				}
				chunks.push({
					type: "reasoning-delta",
					index: opened.index,
					text: REDACTED_THINKING_TEXT,
				});
				break;
			}
			case "tool_use": {
				const opened = this.open(
					wireIndex,
					"tool-call",
					chunks,
					block.id ?? "",
					block.name,
				);
				chunks.push({
					type: "tool-call-delta",
					index: opened.index,
					id: ToolCallId(opened.callId),
					...(block.name === undefined ? {} : { name: block.name }),
					argumentsDelta: "",
				});
				break;
			}
			default:
				break;
		}
	}

	// Open a reasoning block, keeping whatever signature and text the start event carries.
	// @param wireIndex - the wire index of the block.
	// @param block - the `thinking` content block of the start event.
	// @param chunks - output list the produced chunks are appended to.
	private startThinking(
		wireIndex: number,
		block: NonNullable<AnthropicStreamEvent["content_block"]>,
		chunks: StreamChunk[],
	): void {
		const opened = this.open(wireIndex, "reasoning", chunks);
		// Both fields normally arrive empty and fill in through deltas;
		// keep whatever the start event already carries.
		if (typeof block.signature === "string" && block.signature.length > 0) {
			opened.signature = block.signature;
		}
		if (typeof block.thinking === "string" && block.thinking.length > 0) {
			opened.text = block.thinking;
			chunks.push({
				type: "reasoning-delta",
				index: opened.index,
				text: block.thinking,
			});
		}
	}

	// Append the delta of a `content_block_delta` event to its open block.
	// @param event - the `content_block_delta` event.
	// @param chunks - output list the produced chunks are appended to.
	private onBlockDelta(
		event: AnthropicStreamEvent,
		chunks: StreamChunk[],
	): void {
		const block = this.blocks.get(event.index ?? 0);
		const delta = event.delta;
		if (block === undefined || delta === undefined) {
			return;
		}
		switch (delta.type) {
			case "text_delta":
				block.text += delta.text ?? "";
				chunks.push({
					type: "text-delta",
					index: block.index,
					text: delta.text ?? "",
				});
				break;
			case "thinking_delta":
				block.text += delta.thinking ?? "";
				chunks.push({
					type: "reasoning-delta",
					index: block.index,
					text: delta.thinking ?? "",
				});
				break;
			case "input_json_delta":
				block.text += delta.partial_json ?? "";
				chunks.push({
					type: "tool-call-delta",
					index: block.index,
					id: ToolCallId(block.callId),
					...(block.name === undefined ? {} : { name: block.name }),
					argumentsDelta: delta.partial_json ?? "",
				});
				break;
			case "signature_delta":
				// Not harness content: the signature rides in the finish
				// envelope so the next request can replay this thinking block.
				appendSignature(block, delta.signature);
				break;
			default:
				// Future deltas carry no harness content.
				break;
		}
	}

	// Close the block a `content_block_stop` event ends.
	// @param event - the `content_block_stop` event.
	// @param chunks - output list the produced chunks are appended to.
	private onBlockStop(
		event: AnthropicStreamEvent,
		chunks: StreamChunk[],
	): void {
		const wireIndex = event.index ?? 0;
		const block = this.blocks.get(wireIndex);
		if (block === undefined) {
			return;
		}
		this.blocks.delete(wireIndex);
		this.close(block, chunks);
	}

	// Fold a `message_delta` event's output tokens, cumulative usage and stop reason in.
	// @param event - the `message_delta` event.
	private onMessageDelta(event: AnthropicStreamEvent): void {
		if (event.usage?.output_tokens !== undefined) {
			this.outputTokens = event.usage.output_tokens;
		}
		// When the server runs a tool search inside the turn, `message_start` reports only the first iteration's input;
		// `message_delta` then carries the cumulative total. Replace the start figures only for the fields it sends,
		// so an ordinary reply (no input fields in the delta) keeps reporting exactly what it did before.
		const total = event.usage;
		if (
			total !== undefined &&
			(total.input_tokens !== undefined ||
				total.cache_read_input_tokens !== undefined ||
				total.cache_creation_input_tokens !== undefined)
		) {
			this.pendingUsage = cumulativeUsage(total, this.pendingUsage);
		}
		this.stopReason = mapStopReason(event.delta?.stop_reason, this.stopReason);
	}

	// Close every open block and emit usage and the terminal finish chunk.
	// @param chunks - output list the produced chunks are appended to.
	private onMessageStop(chunks: StreamChunk[]): void {
		this.terminated = true;
		for (const [wireIndex, block] of this.blocks) {
			this.blocks.delete(wireIndex);
			this.close(block, chunks);
		}
		this.emitUsage(chunks);
		if (this.stopReason === "stop" && !this.sawAnyBlock) {
			chunks.push({
				type: "finish",
				reason: {
					kind: "error",
					failure: {
						message: "model returned a completed response with no content",
						code: EMPTY_RESPONSE_CODE,
					},
				},
			});
			return;
		}
		const replayState = this.replayState();
		chunks.push({
			type: "finish",
			reason: { kind: this.stopReason },
			...(replayState === undefined ? {} : { replayState }),
		});
	}

	// Process one parsed Anthropic SSE event.
	// @param event - the parsed event object.
	// @returns the StreamChunks this event produced (possibly none).
	push(event: AnthropicStreamEvent): StreamChunk[] {
		if (this.terminated) {
			return [];
		}
		const chunks: StreamChunk[] = [];
		switch (event.type) {
			case "message_start":
				this.onMessageStart(event);
				break;
			case "content_block_start":
				this.onBlockStart(event, chunks);
				break;
			case "content_block_delta":
				this.onBlockDelta(event, chunks);
				break;
			case "content_block_stop":
				this.onBlockStop(event, chunks);
				break;
			case "message_delta":
				this.onMessageDelta(event);
				break;
			case "message_stop":
				this.onMessageStop(chunks);
				break;
			case "error":
				throw anthropicFailure(event.error);
			default:
				// ping and future event types carry no harness content.
				break;
		}
		return chunks;
	}
}

/**
 * Anthropic の SSE バイトストリームを読み取り、ハーネスの StreamChunks を生成する
 *
 * @param stream - 生のレスポンス本文
 * @param onActivity - 無通信状態の監視に使う、通信があったときのコールバック
 * @param binding - リクエストの関連付け情報
 *   推論とともに記録する
 * @returns チャンクのストリーム
 *   `message_stop` より先にストリームが終わると例外をスローする
 */
export async function* streamAnthropic(
	stream: ReadableStream<Uint8Array>,
	onActivity?: () => void,
	binding?: ThinkingBinding,
): AsyncGenerator<StreamChunk> {
	const translator = new AnthropicStreamTranslator(binding);
	for await (const sseEvent of parseSse(stream, onActivity)) {
		let event: AnthropicStreamEvent | undefined;
		try {
			event = parseStreamEvent(JSON.parse(sseEvent.data));
		} catch {
			event = undefined;
		}
		if (event === undefined) {
			throw new LlmError(
				`malformed SSE payload: ${sseEvent.data.slice(0, 120)}`,
				"MALFORMED_RESPONSE",
			);
		}
		yield* translator.push(event);
		if (translator.terminated) {
			return;
		}
	}
	throw new LlmError(
		"Anthropic SSE stream ended before message_stop",
		"STREAM_CLOSED",
	);
}
