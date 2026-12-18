import { createHash } from "node:crypto";
import type {
	GenerateOptions,
	StreamChunk,
	TokenUsage,
} from "@deepseek-ai/dsh-llm";
import {
	CONTEXT_WINDOW_EXCEEDED_CODE,
	EMPTY_RESPONSE_CODE,
	LlmError,
	QUOTA_EXCEEDED_CODE,
} from "@deepseek-ai/dsh-llm";
import { isRecord } from "../../core/is-record.js";
import type { ResponsesStreamEvent } from "../../translate/openai/responses-events.js";
import {
	isResponsesStreamEvent,
	mapResponsesUsage,
	responsesFailure,
} from "../../translate/openai/responses-events.js";
import { streamResponses } from "../../translate/openai/responses-stream.js";
import { parseSse } from "../../translate/sse.js";
import { CODEX_COMPACTION_UNCERTAIN } from "./errors.js";

// Never replace a custom summarizer’s final message with a native trigger.
const BASIC_DIRECTIVE_SHA256 =
	"1ae7e26f69afaf696dc64931ef12b99a0dc0be0cbce6a50e251e9cf0e6e0d57e";

export function isBasicCompaction(options: GenerateOptions<string>): boolean {
	const last = options.messages.at(-1);
	const directive = last?.content[0];
	return (
		options.purpose === "compaction" &&
		options.messages.length > 1 &&
		last?.role === "user" &&
		last.content.length === 1 &&
		directive?.type === "text" &&
		createHash("sha256").update(directive.text).digest("hex") ===
			BASIC_DIRECTIVE_SHA256
	);
}

type Input = Record<string, unknown>[];
type Send = (
	input: Input,
	native: boolean,
) => Promise<ReadableStream<Uint8Array>>;

function compactItem(value: unknown): value is Record<string, unknown> {
	return (
		isRecord(value) &&
		value.type === "compaction" &&
		typeof value.encrypted_content === "string" &&
		value.encrypted_content.length > 0
	);
}

async function readCompaction(
	body: ReadableStream<Uint8Array>,
	pulse: () => void,
	recordUsage: (usage: TokenUsage) => void,
) {
	let item: Record<string, unknown> | undefined;
	for await (const { data } of parseSse(body, pulse)) {
		const event: unknown = data === "[DONE]" ? undefined : JSON.parse(data);
		if (!isResponsesStreamEvent(event)) {
			break;
		}
		if (event.type === "response.output_item.done" && compactItem(event.item)) {
			if (item !== undefined) {
				break;
			}
			item = event.item;
		}
		if (event.type === "response.completed" || event.type === "response.done") {
			recordResponseUsage(event, recordUsage);
			return completedCompaction(event.response, item);
		}
		throwOnFailedResponse(event, recordUsage);
	}
	throw new LlmError(
		"Codex native compaction ended without a usable terminal event",
		"STREAM_CLOSED",
	);
}

function recordResponseUsage(
	event: ResponsesStreamEvent,
	record: (usage: TokenUsage) => void,
) {
	const usage = event.response?.usage;
	if (usage != null) {
		record(mapResponsesUsage(usage));
	}
}

function isFailedResponse(event: ResponsesStreamEvent) {
	return ["response.failed", "response.incomplete", "error"].includes(
		event.type,
	);
}

function throwOnFailedResponse(
	event: ResponsesStreamEvent,
	record: (usage: TokenUsage) => void,
) {
	if (isFailedResponse(event)) {
		recordResponseUsage(event, record);
		const error = event.response?.error ?? event.error;
		throw responsesFailure(
			error?.code ?? event.code ?? event.response?.incomplete_details?.reason,
			error?.message ?? event.message,
			error?.headers,
		);
	}
}

function completedCompaction(
	response: ResponsesStreamEvent["response"],
	item: Record<string, unknown> | undefined,
) {
	if (
		response === undefined ||
		(response.status !== undefined && response.status !== "completed")
	) {
		throw new LlmError(
			"Codex native compaction did not complete",
			"MALFORMED_RESPONSE",
		);
	}
	const checkpoint = item ?? response.output?.find(compactItem);
	if (checkpoint === undefined) {
		throw new LlmError(
			"Codex native compaction returned no checkpoint",
			"MALFORMED_RESPONSE",
		);
	}
	return checkpoint;
}

function addUsage(a: TokenUsage | undefined, b: TokenUsage): TokenUsage {
	if (a === undefined) {
		return b;
	}
	const result: TokenUsage = {
		inputTokens: a.inputTokens + b.inputTokens,
		outputTokens: a.outputTokens + b.outputTokens,
	};
	for (const key of [
		"cacheReadTokens",
		"cacheWriteTokens",
		"reasoningTokens",
	] as const) {
		if (a[key] !== undefined || b[key] !== undefined) {
			result[key] = (a[key] ?? 0) + (b[key] ?? 0);
		}
	}
	return result;
}

type Watchdog = { signal: AbortSignal; pulse(): void };

async function sendNative(send: Send, input: Input, signal: AbortSignal) {
	signal.throwIfAborted();
	try {
		return await send(input, true);
	} catch (error) {
		// A transport or server error can hide a request the provider already ran.
		if (
			error instanceof LlmError &&
			[400, 422].some(
				(status) =>
					error.failure.status === status &&
					error.failure.code === `HTTP_${status}`,
			)
		) {
			return undefined;
		}
		throw error;
	}
}

function usableSummary(chunks: StreamChunk[]): boolean {
	const finish = chunks.at(-1);
	return (
		finish?.type === "finish" &&
		finish.reason.kind === "stop" &&
		chunks.some(
			(chunk) =>
				chunk.type === "block-end" &&
				chunk.block.type === "text" &&
				chunk.block.text.trim() !== "",
		)
	);
}

async function tryNativeSummary(
	input: Input,
	send: Send,
	watchdog: Watchdog,
	recordUsage: (usage: TokenUsage) => void,
) {
	const directive = input.at(-1);
	if (directive === undefined) {
		return undefined;
	}
	const history = input.slice(0, -1);
	const body = await sendNative(
		send,
		[...history, { type: "compaction_trigger" }],
		watchdog.signal,
	);
	if (body === undefined) {
		return undefined;
	}
	const item = await readCompaction(body, watchdog.pulse, recordUsage);
	// A ciphertext-only checkpoint would lose its meaning after a route change.
	const retained = history.filter(
		(entry) => entry.type === "message" && entry.role === "user",
	);
	const replay = await sendNative(
		send,
		[...retained, item, directive],
		watchdog.signal,
	);
	if (replay === undefined) {
		return undefined;
	}
	const chunks: StreamChunk[] = [];
	for await (const chunk of streamResponses(replay, watchdog.pulse, (event) => {
		if (isFailedResponse(event)) {
			recordResponseUsage(event, recordUsage);
		}
		return event;
	})) {
		if (chunk.type === "usage") {
			recordUsage(chunk.usage);
		} else {
			chunks.push(chunk);
		}
	}
	const terminal = chunks.at(-1);
	if (terminal?.type === "finish" && terminal.reason.kind === "error") {
		throw LlmError.fromFailure(terminal.reason.failure);
	}
	if (!usableSummary(chunks)) {
		throw new LlmError(
			"Codex native compaction returned no portable summary",
			EMPTY_RESPONSE_CODE,
		);
	}
	return chunks;
}

function nativeFailure(error: unknown) {
	if (
		error instanceof LlmError &&
		[
			"AUTH",
			"RATE_LIMIT",
			QUOTA_EXCEEDED_CODE,
			CONTEXT_WINDOW_EXCEEDED_CODE,
			"ABORTED",
		].includes(error.failure.code)
	) {
		return error;
	}
	return LlmError.fromFailure(
		{
			message:
				"Codex native compaction did not produce a usable checkpoint; not retrying automatically",
			code: CODEX_COMPACTION_UNCERTAIN,
		},
		{ cause: error },
	);
}

export async function* streamNativeSummary(
	input: Input,
	send: Send,
	watchdog: Watchdog,
): AsyncGenerator<StreamChunk> {
	let usage: TokenUsage | undefined;
	const recordUsage = (current: TokenUsage) => {
		usage = addUsage(usage, current);
	};
	try {
		const native = await tryNativeSummary(
			input,
			send,
			watchdog,
			recordUsage,
		).catch((error: unknown) => {
			throw nativeFailure(error);
		});
		watchdog.signal.throwIfAborted();
		const chunks =
			native ?? streamResponses(await send(input, false), watchdog.pulse);
		for await (const chunk of chunks) {
			if (chunk.type === "usage") {
				recordUsage(chunk.usage);
				continue;
			}
			if (chunk.type === "finish" && usage !== undefined) {
				yield { type: "usage", usage };
				usage = undefined;
			}
			yield chunk;
		}
	} catch (error) {
		if (usage !== undefined) {
			yield { type: "usage", usage };
		}
		throw error;
	}
}
