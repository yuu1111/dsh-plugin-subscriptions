import type {
	ContentBlock,
	StreamChunk,
	TokenUsage,
	ToolSchema,
} from "@deepseek-ai/dsh-llm";
import {
	CONTEXT_WINDOW_EXCEEDED_CODE,
	EMPTY_RESPONSE_CODE,
	isContextWindowExceededError,
	isQuotaExceededError,
	LlmError,
	QUOTA_EXCEEDED_CODE,
} from "@deepseek-ai/dsh-llm";
import { ToolCallId } from "../core/compat.js";
import { isRecord } from "../core/is-record.js";
import type {
	ResolvedToolResultBlock,
	TranslatableMessage,
} from "./resolved.js";
import { withToolResultImages } from "./resolved.js";
import { parseSse } from "./sse.js";

/**
 * Assembled `instructions` + `input` pair for one Responses request.
 */
export interface ResponsesRequestInput {
	instructions?: string;
	input: Record<string, unknown>[];
}

/**
 * One COMPLETED reasoning output item captured off a response, replayed as
 * the complete item on a later request of the same conversation. The
 * Responses input schema does not treat a reasoning item's `id` or
 * `summary` as optional — a bare `{ type, encrypted_content }` is not a
 * valid input item — so the capture keeps the item's gateway id (as it
 * arrived on the done event), its summary parts, its status, and the
 * encrypted payload. `encrypted_content` is the only required field here:
 * items without one are simply never captured.
 */
export interface ReasoningReplayItem {
	type: "reasoning";
	// The item's gateway id as it arrived on the done event.
	id?: string;
	// Summary parts, passed through when the gateway disclosed them.
	summary?: unknown[];
	// Item lifecycle status, passed through when present (typically `completed`).
	status?: string;
	// Encrypted reasoning payload; the reason the item is worth replaying.
	encrypted_content: string;
}

/** Flatten a tool result's content to plain text for `function_call_output`. */
function toolResultText(block: ResolvedToolResultBlock): string {
	return block.content
		.map((part) => (part.type === "text" ? part.text : ""))
		.join("");
}

/**
 * 直近に再送した推論アイテム配列の参照
 */
interface ReplayState {
	last: readonly ReasoningReplayItem[] | undefined;
}

/**
 * Responses 入力の組み立て対象になる 1 メッセージ
 */
type InputMessage = ReturnType<typeof withToolResultImages>[number];

/**
 * role=tool のメッセージを function_call_output アイテムへ変換する
 *
 * @param message - ツール結果のメッセージ
 * @returns function_call_output アイテム
 */
function toolMessageOutput(message: InputMessage): Record<string, unknown> {
	const callId =
		message.toolCallId ??
		message.tool_call_id ??
		(message.source?.kind === "tool"
			? String(message.source.callId)
			: undefined);
	if (callId === undefined) {
		throw new LlmError("tool result has no call id", "INVALID_REQUEST");
	}
	return {
		type: "function_call_output",
		call_id: callId,
		output: message.content
			.map((block) => (block.type === "text" ? block.text : ""))
			.join(""),
	};
}

/**
 * ツール呼び出しの前に置く推論アイテムを入力へ追加する 同じ配列は 1 度だけ再送する
 *
 * @param input - 追加先の入力アイテム列
 * @param encrypted - 呼び出しに対応する推論アイテム
 * @param replay - 直近に再送した配列の参照
 */
function appendReasoningReplay(
	input: Record<string, unknown>[],
	encrypted: readonly ReasoningReplayItem[] | undefined,
	replay: ReplayState,
): void {
	if (encrypted === undefined || encrypted === replay.last) {
		return;
	}
	for (const item of encrypted) {
		input.push({
			type: "reasoning",
			...(item.id === undefined ? {} : { id: item.id }),
			...(item.summary === undefined ? {} : { summary: item.summary }),
			...(item.status === undefined ? {} : { status: item.status }),
			encrypted_content: item.encrypted_content,
		});
	}
	replay.last = encrypted;
}

/**
 * user / assistant メッセージのブロックを Responses の入力アイテムへ変換して追加する
 *
 * @param input - 追加先の入力アイテム列
 * @param message - 変換するメッセージ
 * @param reasoningFor - 呼び出し ID から推論アイテムを引く関数
 * @param replay - 直近に再送した配列の参照
 */
function appendMessageItems(
	input: Record<string, unknown>[],
	message: InputMessage,
	reasoningFor:
		| ((callId: string) => readonly ReasoningReplayItem[] | undefined)
		| undefined,
	replay: ReplayState,
): void {
	const role = message.role;
	let content: Record<string, unknown>[] = [];
	const flushMessage = (): void => {
		if (content.length === 0) {
			return;
		}
		input.push({ type: "message", role, content });
		content = [];
	};
	for (const block of message.content) {
		switch (block.type) {
			case "text":
				content.push({
					type: role === "assistant" ? "output_text" : "input_text",
					text: block.text,
				});
				break;
			case "tool-call":
				flushMessage();
				appendReasoningReplay(input, reasoningFor?.(String(block.id)), replay);
				input.push({
					type: "function_call",
					call_id: String(block.id),
					name: block.name,
					arguments: block.arguments,
				});
				break;
			case "tool-result":
				flushMessage();
				input.push({
					type: "function_call_output",
					call_id: String(block.toolCallId),
					output: toolResultText(block),
				});
				break;
			case "image":
				if ("dataBase64" in block) {
					content.push({
						type: "input_image",
						image_url: `data:${block.mediaType};base64,${block.dataBase64}`,
					});
				}
				// An unresolved ImageBlock carries only an attachment reference; the
				// adapter resolves images before translation, so this is skipped.
				break;
			default:
				// reasoning's text form is not replayed (encrypted replay rides
				// reasoningFor), unknown blocks.
				break;
		}
	}
	flushMessage();
}

/**
 * Convert harness messages into Responses `instructions` + `input` items.
 * System-role messages become `instructions`; an explicit `system` argument
 * wins over them when both exist. Reasoning blocks are never replayed in
 * their text form: a Responses model continuing past a tool call needs its
 * reasoning back as the provider's completed reasoning items (id, summary,
 * and the ENCRYPTED payload), so `reasoningFor` may resolve per-call
 * captured items, replayed ahead of the matching function_call item. Images
 * must arrive pre-resolved
 * ({@link TranslatableMessage}); an unresolved ImageBlock is skipped because
 * its bytes are unreachable here.
 *
 * @param messages - ordered conversation messages with resolved images.
 * @param system - explicit system prompt, which takes precedence.
 * @param reasoningFor - resolves one tool call id to the COMPLETED reasoning
 *   items captured for it (id, summary, status, encrypted payload), replayed
 *   ahead of the matching function_call item, when the adapter kept them.
 * @returns request fields ready to merge into the request body.
 */
export function toResponsesInput(
	messages: readonly TranslatableMessage[],
	system?: string,
	reasoningFor?: (callId: string) => readonly ReasoningReplayItem[] | undefined,
): ResponsesRequestInput {
	const input: Record<string, unknown>[] = [];
	const systemTexts: string[] = [];
	// [2026-08-23]-[reasoning models lose their chain of thought across a tool
	// round trip unless the completed reasoning items ride back in; dedupe by
	// ARRAY REFERENCE so parallel calls of one response (which share one array
	// instance) replay the items once, before the first of them]
	const replay: ReplayState = { last: undefined };
	for (const message of withToolResultImages(messages)) {
		if (message.role === "system") {
			for (const block of message.content) {
				if (block.type === "text") {
					systemTexts.push(block.text);
				}
			}
			continue;
		}
		// Current harness tool results are first-class role=tool messages.
		// Responses represents their text as function_call_output items.
		if (message.role === "tool") {
			input.push(toolMessageOutput(message));
			continue;
		}
		appendMessageItems(input, message, reasoningFor, replay);
	}
	const instructions =
		system ?? (systemTexts.length > 0 ? systemTexts.join("\n\n") : undefined);
	return { ...(instructions === undefined ? {} : { instructions }), input };
}

/**
 * Map harness tool schemas to Responses function tools.
 *
 * OpenAI Responses may normalize schemas into strict mode when `strict` is
 * omitted. Codex and Copilot opt out to preserve harness optional parameters;
 * this does not prevent a model from voluntarily supplying optional fields.
 * Other providers keep their existing defaults unless explicitly opted out.
 *
 * @param tools - tool schemas from the request.
 * @param options - provider-specific opt-out from strict schema normalization.
 * @returns Responses `tools` array entries.
 */
export function toResponsesTools(
	tools: readonly ToolSchema[],
	options: { strict?: false } = {},
): Record<string, unknown>[] {
	return tools.map((tool) => ({
		type: "function",
		name: tool.name,
		description: tool.description,
		parameters: tool.parameters,
		...(options.strict === undefined ? {} : { strict: options.strict }),
	}));
}

/**
 * The subset of Responses SSE event shapes this translator reads.
 */
export interface ResponsesStreamEvent {
	type: string;
	item_id?: string;

	// Position of the event's item in the response's output array. The spec
	// carries it on output_item/delta events; Copilot's adapter uses it as the
	// stable item correlator when the gateway mints fresh ids per event.
	output_index?: number;
	content_index?: number;
	summary_index?: number;
	delta?: string;
	item?: {
		type?: string;
		id?: string;
		call_id?: string;
		name?: string;
		arguments?: string;
		// Encrypted reasoning payload, present when the request asked to include it.
		encrypted_content?: string;
		// Summary parts of a completed reasoning item, when the gateway disclosed them.
		summary?: unknown[];
		// Item lifecycle status (e.g. `completed`), when present.
		status?: string;
		content?: Array<{ type?: string; text?: string }>;
	};
	response?: {
		status?: string;
		output?: NonNullable<ResponsesStreamEvent["item"]>[];
		usage?: ResponsesUsage;
		error?: { code?: string; message?: string; headers?: unknown };
		incomplete_details?: { reason?: string };
	};
	code?: string;
	message?: string;

	// Present on `error` events: the provider nests the real failure inside it
	// (`{"type":"error","error":{"code","message","headers"}}`). The top-level
	// `code`/`message` above stay for the flat shape Copilot and some gateways
	// emit, so read both.
	error?: { code?: string; message?: string; headers?: unknown };
}

/**
 * Responses `usage` object shape.
 */
export interface ResponsesUsage {
	input_tokens: number;
	output_tokens: number;
	input_tokens_details?: { cached_tokens?: number };
	output_tokens_details?: { reasoning_tokens?: number };
}

/**
 * Map Responses usage to disjoint harness counts (cached input is subtracted
 * out of `inputTokens` and reported as `cacheReadTokens`).
 *
 * @param usage - wire usage from `response.completed`.
 * @returns harness token usage.
 */
export function mapResponsesUsage(usage: ResponsesUsage): TokenUsage {
	const cached = usage.input_tokens_details?.cached_tokens;
	const reasoning = usage.output_tokens_details?.reasoning_tokens;
	return {
		inputTokens: usage.input_tokens - (cached ?? 0),
		outputTokens: usage.output_tokens,
		...(cached !== undefined ? { cacheReadTokens: cached } : {}),
		...(reasoning !== undefined ? { reasoningTokens: reasoning } : {}),
	};
}

/**
 * Read the provider's own backoff hint off a Responses error payload.
 *
 * Overload shedding arrives as
 * `{"error":{"code":"server_is_overloaded","headers":{"retry-after":"317","retry-after-ms":"317000"}}}`.
 * The retry plugin honours `providerRetryAfterMs` for every retryable code
 * (see `httpLlmError`), so surfacing it here replaces a blind exponential
 * backoff with the delay upstream actually asked for.
 * @param headers - the error payload's `headers` member, when present.
 * @returns the wait in ms, or undefined when the payload carried none.
 */
function retryAfterMsFromPayload(headers: unknown): number | undefined {
	if (typeof headers !== "object" || headers === null) {
		return undefined;
	}
	for (const [name, multiplier] of [
		["retry-after-ms", 1],
		["retry-after", 1000],
	] as const) {
		const raw =
			name in headers
				? Object.entries(headers).find(([key]) => key === name)?.[1]
				: undefined;
		if (typeof raw !== "number" && typeof raw !== "string") {
			continue;
		}
		const value = Number(raw);
		if (!Number.isFinite(value) || value <= 0) {
			continue;
		}
		const delay = Math.max(1, Math.round(value * multiplier));
		if (Number.isSafeInteger(delay) && delay <= 2_147_483_647) {
			return delay;
		}
	}
	return undefined;
}

/**
 * Classify a Responses failure payload into a thrown LlmError.
 *
 * @param code - provider error code, when present.
 * @param message - provider error message, when present.
 * @param headers - the payload's `headers` member, carrying `retry-after`.
 * @returns the mapped error (context overflow, quota, otherwise SERVER).
 */
export function responsesFailure(
	code: string | undefined,
	message: string | undefined,
	headers?: unknown,
): LlmError {
	const text = message ?? code ?? "the provider reported a failed response";
	const detail = `${code ?? ""} ${message ?? ""}`;
	const retryAfterMs = retryAfterMsFromPayload(headers);
	const extra =
		retryAfterMs === undefined ? {} : { providerRetryAfterMs: retryAfterMs };
	if (
		code === "context_window_exceeded" ||
		isContextWindowExceededError(detail)
	) {
		return new LlmError(text, CONTEXT_WINDOW_EXCEEDED_CODE, extra);
	}
	if (
		(code !== undefined && /insufficient|quota/i.test(code)) ||
		isQuotaExceededError(detail)
	) {
		return new LlmError(text, QUOTA_EXCEEDED_CODE, extra);
	}
	return new LlmError(text, "SERVER", extra);
}

/** One open harness block under assembly. */
interface OpenBlock {
	key: string;
	index: number;
	kind: "text" | "reasoning" | "tool-call";
	text: string;
	callId: string;
	name?: string;
}

/** Assemble the final ContentBlock for one open block. */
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
 * Push-model Responses SSE translator: feed each parsed event object to
 * {@link push} and collect the emitted harness StreamChunks. Block indexes
 * are allocated in first-seen order; `usage` is emitted before the terminal
 * `finish`, and nothing is emitted after it. Terminal provider failures
 * throw {@link LlmError}.
 */
export class ResponsesStreamTranslator {
	private blocks = new Map<string, OpenBlock>();
	private order: OpenBlock[] = [];
	private nextIndex = 0;
	private sawToolCall = false;
	// Declarations are not executable calls until a tool-call block was assembled.
	private declaredCalls = new Set<string>();
	private completedCallItems = new Set<string>();
	// Set once `response.completed` produced the terminal finish chunk.
	terminated = false;

	private open(
		key: string,
		kind: OpenBlock["kind"],
		chunks: StreamChunk[],
		callId = "",
		name?: string,
	): OpenBlock {
		const block: OpenBlock = {
			key,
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

	private textBlock(key: string, chunks: StreamChunk[]): OpenBlock {
		return this.blocks.get(key) ?? this.open(key, "text", chunks);
	}

	private reasoningBlock(key: string, chunks: StreamChunk[]): OpenBlock {
		return this.blocks.get(key) ?? this.open(key, "reasoning", chunks);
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

	// Close every still-open block for one output item (prefix match on the key).
	private closeItem(itemId: string, chunks: StreamChunk[]): void {
		for (const key of Array.from(this.blocks.keys())) {
			if (key.startsWith(`${itemId}:`)) {
				this.close(key, chunks);
			}
		}
	}

	// Close every still-open block (provider ended the response without done events).
	private closeAll(chunks: StreamChunk[]): void {
		for (const block of this.order) {
			this.closeKeyIfOpen(block, chunks);
		}
	}

	private closeKeyIfOpen(block: OpenBlock, chunks: StreamChunk[]): void {
		for (const [key, candidate] of this.blocks) {
			if (candidate === block) {
				this.blocks.delete(key);
				chunks.push({
					type: "block-end",
					index: block.index,
					block: closeBlock(block),
				});
				return;
			}
		}
	}

	// Process one parsed Responses SSE event.
	// @param event - the parsed event object.
	// @returns the StreamChunks this event produced (possibly none).
	push(event: ResponsesStreamEvent): StreamChunk[] {
		if (this.terminated) {
			return [];
		}
		const chunks: StreamChunk[] = [];
		this.trackCalls(event);
		switch (event.type) {
			case "response.output_item.added":
				this.onItemAdded(event, chunks);
				return chunks;
			case "response.output_text.delta":
				this.onTextDelta(event, chunks);
				return chunks;
			case "response.reasoning_summary_text.delta":
			case "response.reasoning_text.delta":
				this.onReasoningDelta(event, chunks);
				return chunks;
			case "response.function_call_arguments.delta":
				this.onArgumentsDelta(event, chunks);
				return chunks;
			case "response.output_item.done":
				this.onItemDone(event, chunks);
				return chunks;
			case "response.completed":
				this.onCompleted(event, chunks);
				return chunks;
			case "response.failed":
				throw responsesFailure(
					event.response?.error?.code,
					event.response?.error?.message,
					event.response?.error?.headers,
				);
			case "response.incomplete":
				throw responsesFailure(
					event.response?.incomplete_details?.reason,
					event.response?.error?.message ??
						`the provider reported an incomplete response (${event.response?.incomplete_details?.reason ?? "unknown reason"})`,
				);
			case "error":
				// The wire shape is `{"type":"error","error":{"code","message","headers"}}`.
				// Reading `event.code` / `event.message` here yielded undefined for both,
				// so every streamed upstream failure collapsed to the generic "the
				// provider reported a failed response" and lost its retry hint.
				throw responsesFailure(
					event.error?.code ?? event.code,
					event.error?.message ?? event.message,
					event.error?.headers,
				);
			default:
				// response.created, response.in_progress, content_part events, etc.: no chunks.
				return chunks;
		}
	}

	// Remember declared and argument-complete calls so completion can detect unassembled ones.
	private trackCalls(event: ResponsesStreamEvent): void {
		if (
			(event.type === "response.output_item.added" ||
				event.type === "response.output_item.done") &&
			event.item?.type === "function_call"
		) {
			this.declaredCalls.add(
				typeof event.item.call_id === "string" ? event.item.call_id : "",
			);
		}
		if (event.type === "response.function_call_arguments.done") {
			this.completedCallItems.add(
				typeof event.item_id === "string" ? `${event.item_id}:call` : "",
			);
		}
	}

	private onItemAdded(
		event: ResponsesStreamEvent,
		chunks: StreamChunk[],
	): void {
		const item = event.item;
		if (item?.type !== "function_call" || item.id === undefined) {
			return;
		}
		this.sawToolCall = true;
		const callId = item.call_id ?? "";
		const block = this.open(
			`${item.id}:call`,
			"tool-call",
			chunks,
			callId,
			item.name,
		);
		chunks.push({
			type: "tool-call-delta",
			index: block.index,
			id: ToolCallId(callId),
			...(item.name === undefined ? {} : { name: item.name }),
			argumentsDelta: "",
		});
	}

	private onTextDelta(
		event: ResponsesStreamEvent,
		chunks: StreamChunk[],
	): void {
		const key = `${event.item_id ?? ""}:text:${String(event.content_index ?? 0)}`;
		const block = this.textBlock(key, chunks);
		block.text += event.delta ?? "";
		chunks.push({
			type: "text-delta",
			index: block.index,
			text: event.delta ?? "",
		});
	}

	private onReasoningDelta(
		event: ResponsesStreamEvent,
		chunks: StreamChunk[],
	): void {
		const sub = event.summary_index ?? event.content_index ?? 0;
		const key = `${event.item_id ?? ""}:reason:${String(sub)}`;
		const block = this.reasoningBlock(key, chunks);
		block.text += event.delta ?? "";
		chunks.push({
			type: "reasoning-delta",
			index: block.index,
			text: event.delta ?? "",
		});
	}

	private onArgumentsDelta(
		event: ResponsesStreamEvent,
		chunks: StreamChunk[],
	): void {
		const key = `${event.item_id ?? ""}:call`;
		let block = this.blocks.get(key);
		if (block === undefined) {
			// The item.added event was missed; open the block from the delta alone.
			this.sawToolCall = true;
			block = this.open(key, "tool-call", chunks);
		}
		block.text += event.delta ?? "";
		chunks.push({
			type: "tool-call-delta",
			index: block.index,
			id: ToolCallId(block.callId),
			...(block.name === undefined ? {} : { name: block.name }),
			argumentsDelta: event.delta ?? "",
		});
	}

	private onItemDone(event: ResponsesStreamEvent, chunks: StreamChunk[]): void {
		const item = event.item;
		if (item === undefined || item.id === undefined) {
			return;
		}
		if (item.type === "function_call") {
			const key = `${item.id}:call`;
			// The provider may deliver the complete arguments only on done.
			const block = this.blocks.get(key);
			if (
				block !== undefined &&
				block.text.length === 0 &&
				item.arguments !== undefined
			) {
				block.text = item.arguments;
			}
			this.close(key, chunks);
			return;
		}
		if (item.type === "message") {
			this.synthesizeMessageBlocks(item.id, item.content, chunks);
		}
		this.closeItem(item.id, chunks);
	}

	// No deltas arrived for a done message item: synthesize blocks from its payload.
	private synthesizeMessageBlocks(
		itemId: string,
		content: NonNullable<ResponsesStreamEvent["item"]>["content"],
		chunks: StreamChunk[],
	): void {
		if (
			[...this.blocks.keys()].some((key) => key.startsWith(`${itemId}:text:`))
		) {
			return;
		}
		for (const [partIndex, part] of (content ?? []).entries()) {
			// An explicit empty string is valid silent output, just like an empty delta.
			if (part?.type !== "output_text" || typeof part.text !== "string") {
				continue;
			}
			const block = this.open(`${itemId}:text:${partIndex}`, "text", chunks);
			block.text = part.text;
			this.close(`${itemId}:text:${partIndex}`, chunks);
		}
	}

	// Do not let an empty text block hide a call that was declared but never
	// assembled. Compare call_id, not item.id: gateways may rewrite item IDs.
	private hasUnassembledCall(event: ResponsesStreamEvent): boolean {
		for (const item of event.response?.output ?? []) {
			if (item.type === "function_call") {
				this.declaredCalls.add(
					typeof item.call_id === "string" ? item.call_id : "",
				);
			}
		}
		const callBlocks = this.order.filter((block) => block.kind === "tool-call");
		const representedCalls = new Set(callBlocks.map((block) => block.callId));
		const representedItems = new Set(callBlocks.map((block) => block.key));
		return (
			[...this.declaredCalls].some(
				(id) => id.length === 0 || !representedCalls.has(id),
			) ||
			[...this.completedCallItems].some(
				(key) => key.length === 0 || !representedItems.has(key),
			)
		);
	}

	private onCompleted(
		event: ResponsesStreamEvent,
		chunks: StreamChunk[],
	): void {
		const missingCall = this.hasUnassembledCall(event);
		this.terminated = true;
		this.closeAll(chunks);
		const usage = event.response?.usage;
		if (usage !== undefined) {
			chunks.push({ type: "usage", usage: mapResponsesUsage(usage) });
		}
		if (missingCall) {
			chunks.push({
				type: "finish",
				reason: {
					kind: "error",
					failure: {
						message: "completed response contains an unassembled function call",
						code: "MALFORMED_RESPONSE",
					},
				},
			});
		} else if (this.order.length === 0) {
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
		} else {
			chunks.push({
				type: "finish",
				reason: { kind: this.sawToolCall ? "tool-calls" : "stop" },
			});
		}
	}
}

function hasWrongType(
	record: Record<string, unknown>,
	keys: readonly string[],
	type: "string" | "number",
): boolean {
	return Object.entries(record).some(
		([key, value]) =>
			keys.includes(key) && value !== undefined && typeof value !== type,
	);
}

function isStreamItem(value: unknown): boolean {
	return (
		isRecord(value) &&
		!hasWrongType(
			value,
			[
				"type",
				"id",
				"call_id",
				"name",
				"arguments",
				"encrypted_content",
				"status",
			],
			"string",
		) &&
		(value.summary === undefined || Array.isArray(value.summary)) &&
		(value.content === undefined || Array.isArray(value.content))
	);
}

function isStreamResponse(value: unknown): boolean {
	if (!isRecord(value) || hasWrongType(value, ["status"], "string")) {
		return false;
	}
	const { output, usage } = value;
	return (
		(output === undefined ||
			(Array.isArray(output) && output.every(isStreamItem))) &&
		(usage === undefined ||
			(isRecord(usage) &&
				!hasWrongType(usage, ["input_tokens", "output_tokens"], "number")))
	);
}

/**
 * Check the fields {@link ResponsesStreamTranslator} reads. Failure payloads
 * (`code`, `message`, `error`) are not checked: a gateway that sends a numeric
 * `code` must still surface its real failure, not a generic malformed-payload one.
 */
function isResponsesStreamEvent(value: unknown): value is ResponsesStreamEvent {
	if (!isRecord(value) || typeof value.type !== "string") {
		return false;
	}
	return (
		!hasWrongType(value, ["item_id", "delta"], "string") &&
		!hasWrongType(
			value,
			["output_index", "content_index", "summary_index"],
			"number",
		) &&
		(value.item === undefined || isStreamItem(value.item)) &&
		(value.response === undefined || isStreamResponse(value.response))
	);
}

/**
 * Consume a Responses SSE byte stream and yield harness StreamChunks.
 *
 * @param stream - raw response body.
 * @param onActivity - transport-activity callback for the idle watchdog.
 * @param transform - optional per-event rewrite applied before translation
 *   (Copilot's gateway mints a fresh item id per event; the adapter rewrites
 *   them into stable per-item keys).
 * @returns the chunk stream; throws when the stream ends before `response.completed`.
 */
export async function* streamResponses(
	stream: ReadableStream<Uint8Array>,
	onActivity?: () => void,
	transform?: (event: ResponsesStreamEvent) => ResponsesStreamEvent,
): AsyncGenerator<StreamChunk> {
	const translator = new ResponsesStreamTranslator();
	for await (const sseEvent of parseSse(stream, onActivity)) {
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
		if (!isResponsesStreamEvent(parsed)) {
			throw new LlmError(
				`malformed SSE payload: ${sseEvent.data.slice(0, 120)}`,
				"MALFORMED_RESPONSE",
			);
		}
		let event = parsed;
		if (transform !== undefined) {
			event = transform(event);
		}
		yield* translator.push(event);
		if (translator.terminated) {
			return;
		}
	}
	throw new LlmError(
		"Responses SSE stream ended before response.completed",
		"STREAM_CLOSED",
	);
}
