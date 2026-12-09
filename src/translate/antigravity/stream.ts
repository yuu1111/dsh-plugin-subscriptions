/**
 * Antigravity response/SSE translation back to the harness streaming contract.
 */

import { randomUUID } from "node:crypto";
import type { AttachmentStore } from "@deepseek-ai/dsh-attachment";
import type {
	ContentBlock,
	StreamChunk,
	TokenUsage,
} from "@deepseek-ai/dsh-llm";
import { EMPTY_RESPONSE_CODE, LlmError } from "@deepseek-ai/dsh-llm";
import { ToolCallId } from "../../core/compat.js";
import { isAbsent } from "../../core/is-absent.js";
import { isRecord } from "../../core/is-record.js";
import { parseSse } from "../sse.js";
import { AntigravityOutputImages } from "./images.js";
import type {
	AntigravityBlockReplay,
	AntigravityPart,
	AntigravityReplayResponse,
} from "./translate.js";

/**
 * A response part: `inlineData` is unvalidated wire data until the image saver checks it.
 */
export interface AntigravityResponsePart
	extends Omit<AntigravityPart, "inlineData"> {
	inlineData?: unknown;
}

/**
 * Antigravity SSE/non-stream response subset.
 */
export interface AntigravityResponseEvent {
	response?: {
		candidates?: {
			content?: { parts?: AntigravityResponsePart[] };
			finishReason?: string;
		}[];
		usageMetadata?: {
			promptTokenCount?: number;
			candidatesTokenCount?: number;
			thoughtsTokenCount?: number;
			totalTokenCount?: number;
			cachedContentTokenCount?: number;
		};
	};
}

function hasOnly(
	record: Record<string, unknown>,
	keys: readonly string[],
	type: "string" | "number" | "boolean",
): boolean {
	return Object.entries(record).every(
		([key, value]) =>
			!keys.includes(key) || isAbsent(value) || typeof value === type,
	);
}

function isResponsePart(value: unknown): value is AntigravityResponsePart {
	if (
		!isRecord(value) ||
		!hasOnly(value, ["text", "thoughtSignature"], "string") ||
		!hasOnly(value, ["thought"], "boolean")
	) {
		return false;
	}
	const { functionCall } = value;
	return (
		isAbsent(functionCall) ||
		(isRecord(functionCall) && hasOnly(functionCall, ["id", "name"], "string"))
	);
}

function isCandidate(value: unknown): boolean {
	if (!isRecord(value) || !hasOnly(value, ["finishReason"], "string")) {
		return false;
	}
	const { content } = value;
	if (isAbsent(content)) {
		return true;
	}
	if (!isRecord(content)) {
		return false;
	}
	return (
		isAbsent(content.parts) ||
		(Array.isArray(content.parts) && content.parts.every(isResponsePart))
	);
}

/** Checks the fields the translator reads. `inlineData` stays unchecked: the image saver rejects a bad one with its own error code. */
function isAntigravityResponseEvent(
	value: unknown,
): value is AntigravityResponseEvent {
	if (!isRecord(value)) {
		return false;
	}
	const { response } = value;
	if (isAbsent(response)) {
		return true;
	}
	if (!isRecord(response)) {
		return false;
	}
	const { candidates, usageMetadata } = response;
	return (
		(isAbsent(candidates) ||
			(Array.isArray(candidates) && candidates.every(isCandidate))) &&
		(isAbsent(usageMetadata) ||
			(isRecord(usageMetadata) &&
				hasOnly(
					usageMetadata,
					[
						"promptTokenCount",
						"candidatesTokenCount",
						"thoughtsTokenCount",
						"totalTokenCount",
						"cachedContentTokenCount",
					],
					"number",
				)))
	);
}

/**
 * Validate one decoded response frame.
 *
 * @param value - デコード済みのフレーム
 * @returns 検証済みのレスポンスイベント
 * @throws LlmError MALFORMED_RESPONSE when the frame does not have the shape the translator reads.
 */
export function parseAntigravityEvent(
	value: unknown,
): AntigravityResponseEvent {
	if (!isAntigravityResponseEvent(value)) {
		throw new LlmError(
			"malformed Antigravity response payload",
			"MALFORMED_RESPONSE",
		);
	}
	return value;
}

/**
 * Map Gemini usage metadata to the harness's disjoint counters.
 *
 * @param metadata - Gemini の usageMetadata
 * @returns ハーネスのトークン使用量
 */
export function mapAntigravityUsage(
	metadata: NonNullable<
		NonNullable<AntigravityResponseEvent["response"]>["usageMetadata"]
	>,
): TokenUsage {
	const cached = metadata.cachedContentTokenCount ?? 0;
	return {
		inputTokens: Math.max(0, (metadata.promptTokenCount ?? 0) - cached),
		outputTokens: metadata.candidatesTokenCount ?? 0,
		...(cached > 0 ? { cacheReadTokens: cached } : {}),
		...(metadata.thoughtsTokenCount === undefined
			? {}
			: { reasoningTokens: metadata.thoughtsTokenCount }),
	};
}

interface OpenBlock {
	index: number;
	kind: "text" | "reasoning" | "tool-call";
	text: string;
	id?: string;
	name?: string;
	thoughtSignature?: string;
}

/**
 * Push translator for both parsed SSE events and one non-stream response.
 */
export class AntigravityStreamTranslator {
	private blocks = new Map<string, OpenBlock>();
	private closed: AntigravityBlockReplay[] = [];
	private nextIndex = 0;
	private sawContent = false;
	private sawThoughtImage = false;
	private sawReasoning = false;
	private sawToolCall = false;
	terminated = false;
	private usage: TokenUsage | undefined;
	private readonly images: AntigravityOutputImages;

	constructor(attachments?: AttachmentStore, signal?: AbortSignal) {
		this.images = new AntigravityOutputImages(attachments, signal);
	}

	private open(
		key: string,
		kind: OpenBlock["kind"],
		chunks: StreamChunk[],
		values: Partial<OpenBlock> = {},
	): OpenBlock {
		const block: OpenBlock = {
			index: this.nextIndex++,
			kind,
			text: "",
			...values,
		};
		this.blocks.set(key, block);
		chunks.push({ type: "block-start", index: block.index, blockType: kind });
		return block;
	}

	private close(key: string, chunks: StreamChunk[]): void {
		const block = this.blocks.get(key);
		if (block === undefined) {
			return;
		}
		this.blocks.delete(key);
		let content: ContentBlock;
		if (block.kind === "text") {
			content = { type: "text", text: block.text };
		} else if (block.kind === "reasoning") {
			content = { type: "reasoning", text: block.text };
		} else {
			content = {
				type: "tool-call",
				id: ToolCallId(block.id ?? `call_${randomUUID().replaceAll("-", "")}`),
				name: block.name ?? "",
				arguments: block.text,
			};
		}
		this.closed[block.index] =
			block.thoughtSignature === undefined
				? {}
				: { thoughtSignature: block.thoughtSignature };
		chunks.push({ type: "block-end", index: block.index, block: content });
	}

	private closeAll(chunks: StreamChunk[]): void {
		for (const key of Array.from(this.blocks.keys())) {
			this.close(key, chunks);
		}
	}

	private finish(reason: string | undefined): StreamChunk {
		const replayState = {
			response: {
				kind: "antigravity",
				version: 1,
			} satisfies AntigravityReplayResponse,
			blocks: this.closed,
		};
		if (!this.sawContent && (!this.sawReasoning || this.sawThoughtImage)) {
			return {
				type: "finish",
				reason: {
					kind: "error",
					failure: {
						message: "Antigravity returned no content",
						code: EMPTY_RESPONSE_CODE,
					},
				},
			};
		}
		if (reason === "MAX_TOKENS") {
			return { type: "finish", reason: { kind: "max-tokens" }, replayState };
		}
		if (
			reason === "SAFETY" ||
			reason === "RECITATION" ||
			reason === "BLOCKLIST"
		) {
			return {
				type: "finish",
				reason: {
					kind: "error",
					failure: {
						message: `Antigravity blocked the response (${reason})`,
						code: "CONTENT_FILTER",
					},
				},
			};
		}
		return {
			type: "finish",
			reason: { kind: this.sawToolCall ? "tool-calls" : "stop" },
			replayState,
		};
	}

	// Process one decoded Antigravity response frame.
	async push(event: AntigravityResponseEvent): Promise<StreamChunk[]> {
		if (this.terminated) {
			return [];
		}
		const chunks: StreamChunk[] = [];
		const usage = event.response?.usageMetadata;
		if (usage !== undefined) {
			this.usage = mapAntigravityUsage(usage);
		}
		const candidate = event.response?.candidates?.[0];
		for (const [partIndex, part] of (
			candidate?.content?.parts ?? []
		).entries()) {
			await this.pushPart(part, partIndex, chunks);
		}
		if (candidate?.finishReason !== undefined) {
			this.closeAll(chunks);
			if (this.usage !== undefined) {
				chunks.push({ type: "usage", usage: this.usage });
			}
			chunks.push(this.finish(candidate.finishReason));
			this.terminated = true;
		}
		return chunks;
	}

	// Translate one response part into chunks, by the kind of content it carries.
	private async pushPart(
		part: AntigravityResponsePart,
		partIndex: number,
		chunks: StreamChunk[],
	): Promise<void> {
		const hasText = typeof part.text === "string" && part.text.length > 0;
		if (part.thought === true && part.inlineData !== undefined) {
			// Intermediate sketches are not answer attachments or replayable final images.
			// Keep the parts on either side separate so their signatures stay aligned.
			this.closeAll(chunks);
			this.sawThoughtImage = true;
		} else if (hasText) {
			this.pushText(part, part.thought === true, chunks);
		} else if (part.inlineData !== undefined) {
			await this.pushImage(part, part.inlineData, chunks);
		} else if (part.functionCall !== undefined) {
			this.pushFunctionCall(part, part.functionCall, partIndex, chunks);
		}
	}

	// Append a text or reasoning delta to its open block.
	private pushText(
		part: AntigravityResponsePart,
		reasoning: boolean,
		chunks: StreamChunk[],
	): void {
		const text = part.text ?? "";
		const key = reasoning ? "reasoning" : "text";
		const block = this.blocks.get(key) ?? this.open(key, key, chunks);
		block.text += text;
		if (part.thoughtSignature !== undefined) {
			block.thoughtSignature = part.thoughtSignature;
		}
		if (reasoning) {
			this.sawReasoning = true;
			chunks.push({ type: "reasoning-delta", index: block.index, text });
		} else {
			this.sawContent = true;
			chunks.push({ type: "text-delta", index: block.index, text });
		}
	}

	// Store an inline image and emit it as its own block.
	private async pushImage(
		part: AntigravityResponsePart,
		inlineData: unknown,
		chunks: StreamChunk[],
	): Promise<void> {
		// Finish preceding text so later text cannot coalesce across an image.
		// Do not publish a partial image before storage/admission succeeds.
		const block = await this.images.save(inlineData);
		this.closeAll(chunks);
		const index = this.nextIndex++;
		chunks.push({ type: "block-start", index, blockType: "image" });
		chunks.push({ type: "block-end", index, block });
		this.closed[index] =
			part.thoughtSignature === undefined
				? {}
				: { thoughtSignature: part.thoughtSignature };
		this.sawContent = true;
	}

	// Emit one complete function call as its own block.
	private pushFunctionCall(
		part: AntigravityResponsePart,
		call: NonNullable<AntigravityResponsePart["functionCall"]>,
		partIndex: number,
		chunks: StreamChunk[],
	): void {
		const id =
			typeof call.id === "string" && call.id.length > 0
				? call.id
				: `call_${randomUUID().replaceAll("-", "")}`;
		const key = `call:${id}:${String(partIndex)}`;
		const args = JSON.stringify(call.args ?? {});
		const block = this.open(key, "tool-call", chunks, {
			id,
			name: call.name ?? "",
			...(part.thoughtSignature === undefined
				? {}
				: { thoughtSignature: part.thoughtSignature }),
		});
		block.text = args;
		this.sawContent = true;
		this.sawToolCall = true;
		chunks.push({
			type: "tool-call-delta",
			index: block.index,
			id: ToolCallId(id),
			name: call.name ?? "",
			argumentsDelta: args,
		});
		this.close(key, chunks);
	}
}

/**
 * Consume Antigravity's SSE response into the DSH streaming contract.
 *
 * @param stream - SSE のバイト列ストリーム
 * @param onActivity - 受信のたびに呼ぶコールバック
 * @param attachments - 添付ストア
 * @param signal - 中断シグナル
 * @returns ストリームのチャンク
 */
export async function* streamAntigravity(
	stream: ReadableStream<Uint8Array>,
	onActivity?: () => void,
	attachments?: AttachmentStore,
	signal?: AbortSignal,
): AsyncGenerator<StreamChunk> {
	const translator = new AntigravityStreamTranslator(attachments, signal);
	for await (const event of parseSse(stream, onActivity)) {
		if (event.data === "[DONE]") {
			break;
		}
		let parsed: unknown;
		try {
			parsed = JSON.parse(event.data);
		} catch (error) {
			throw new LlmError(
				"malformed Antigravity SSE payload",
				"MALFORMED_RESPONSE",
				{ cause: error },
			);
		}
		yield* await translator.push(parseAntigravityEvent(parsed));
		if (translator.terminated) {
			return;
		}
	}
	if (!translator.terminated) {
		throw new LlmError(
			"Antigravity SSE stream ended before a finish chunk",
			"STREAM_CLOSED",
		);
	}
}

/**
 * Translate a non-stream generateContent response using the same state machine.
 *
 * @param event - 非ストリームのレスポンス
 * @param attachments - 添付ストア
 * @param signal - 中断シグナル
 * @returns 変換したチャンク
 */
export async function parseAntigravityResponse(
	event: AntigravityResponseEvent,
	attachments?: AttachmentStore,
	signal?: AbortSignal,
): Promise<StreamChunk[]> {
	const translator = new AntigravityStreamTranslator(attachments, signal);
	const chunks = await translator.push(event);
	if (!translator.terminated) {
		throw new LlmError(
			"Antigravity response ended before a finish reason",
			"STREAM_CLOSED",
		);
	}
	return chunks;
}
