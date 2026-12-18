import { createHash } from "node:crypto";
import type {
	GenerateOptions,
	StreamChunk,
	TokenUsage,
} from "@deepseek-ai/dsh-llm";
import { isRecord } from "../../core/is-record.js";
import type { ResponsesStreamEvent } from "../../translate/openai/responses-events.js";
import {
	isResponsesStreamEvent,
	mapResponsesUsage,
} from "../../translate/openai/responses-events.js";
import { streamResponses } from "../../translate/openai/responses-stream.js";
import { parseSse } from "../../translate/sse.js";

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
			return completedCompaction(event.response, item);
		}
		if (
			["response.failed", "response.incomplete", "error"].includes(event.type)
		) {
			break;
		}
	}
	throw new Error("Codex native compaction did not complete");
}

function completedCompaction(
	response: ResponsesStreamEvent["response"],
	item: Record<string, unknown> | undefined,
) {
	if (
		response === undefined ||
		(response.status !== undefined && response.status !== "completed")
	) {
		throw new Error("Codex native compaction did not complete");
	}
	return {
		item: item ?? response.output?.find(compactItem),
		usage:
			response.usage === undefined
				? undefined
				: mapResponsesUsage(response.usage),
	};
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
	const body = await send([...history, { type: "compaction_trigger" }], true);
	const { item, usage } = await readCompaction(body, watchdog.pulse);
	if (usage !== undefined) {
		recordUsage(usage);
	}
	if (item === undefined) {
		return undefined;
	}
	// A ciphertext-only checkpoint would lose its meaning after a route change.
	const retained = history.filter(
		(entry) => entry.type === "message" && entry.role === "user",
	);
	const replay = await send([...retained, item, directive], true);
	const chunks: StreamChunk[] = [];
	for await (const chunk of streamResponses(replay, watchdog.pulse)) {
		if (chunk.type === "usage") {
			recordUsage(chunk.usage);
		} else {
			chunks.push(chunk);
		}
	}
	return usableSummary(chunks) ? chunks : undefined;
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
	const native = await tryNativeSummary(
		input,
		send,
		watchdog,
		recordUsage,
	).catch(() => undefined);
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
		}
		yield chunk;
	}
}
