import assert from "node:assert/strict";
import { test } from "node:test";
import type { MessageSource } from "@deepseek-ai/dsh-llm";
import { LlmError, MessageId, ToolCallId } from "@deepseek-ai/dsh-llm";
import { streamChatCompletions } from "../../src/translate/openai/chat-completions.js";
import {
	toChatMessages,
	toChatTools,
} from "../../src/translate/openai/chat-completions-messages.js";
import type {
	TranslatableBlock,
	TranslatableMessage,
} from "../../src/translate/resolved.js";
import { drain as drainStream } from "../support/drain.js";
import { noop } from "../support/noop.js";

let messageCounter = 0;

/**
 * 凍結されたコンストラクターを使わずに最小限のメッセージを作る
 */
function message(
	role: TranslatableMessage["role"],
	content: TranslatableBlock[],
	source?: MessageSource,
): TranslatableMessage {
	const resolvedSource =
		source ??
		(role === "assistant"
			? { kind: "model" as const, provider: "copilot", model: "gpt-4.1" }
			: { kind: "user" as const });
	return {
		id: MessageId(`m-${++messageCounter}`),
		role,
		content,
		source: resolvedSource,
	};
}

function toolCall(id: string, name: string, args: string): TranslatableBlock {
	return { type: "tool-call", id: ToolCallId(id), name, arguments: args };
}

function toolResult(callId: string, text: string): TranslatableBlock {
	return {
		type: "tool-result",
		toolCallId: ToolCallId(callId),
		content: [{ type: "text", text }],
	};
}

void test("toChatMessages: text, tool call, and tool result round trip", () => {
	const messages = toChatMessages(
		[
			message("user", [{ type: "text", text: "list files" }]),
			message("assistant", [
				{ type: "text", text: "running ls" },
				toolCall("call-1", "bash", '{"cmd":"ls"}'),
			]),
			message("user", [toolResult("call-1", "file-a\nfile-b")], {
				kind: "tool",
				callId: ToolCallId("call-1"),
			}),
		],
		"be helpful",
	);

	assert.deepEqual(messages, [
		{ role: "system", content: "be helpful" },
		{ role: "user", content: "list files" },
		{
			role: "assistant",
			content: "running ls",
			tool_calls: [
				{
					id: "call-1",
					type: "function",
					function: { name: "bash", arguments: '{"cmd":"ls"}' },
				},
			],
		},
		{ role: "tool", tool_call_id: "call-1", content: "file-a\nfile-b" },
	]);
});

void test("toChatMessages: system-role messages become a system message unless options.system wins", () => {
	const systemMessage = message("system", [
		{ type: "text", text: "from history" },
	]);
	const fromMessages = toChatMessages([systemMessage], undefined);
	assert.deepEqual(fromMessages, [{ role: "system", content: "from history" }]);
	const fromOptions = toChatMessages([systemMessage], "explicit");
	assert.deepEqual(fromOptions, [{ role: "system", content: "explicit" }]);
});

void test("toChatMessages: resolved images become image_url parts, text first", () => {
	const resolved: TranslatableMessage[] = [
		{
			role: "user",
			content: [
				{ type: "text", text: "what is this" },
				{ type: "image", mediaType: "image/png", dataBase64: "aGVsbG8=" },
			],
		},
	];
	const messages = toChatMessages(resolved, undefined);
	assert.deepEqual(messages, [
		{
			role: "user",
			content: [
				{ type: "text", text: "what is this" },
				{
					type: "image_url",
					image_url: { url: "data:image/png;base64,aGVsbG8=" },
				},
			],
		},
	]);
});

void test("toChatMessages: an assistant message with only tool calls keeps empty content", () => {
	const messages = toChatMessages(
		[message("assistant", [toolCall("call-9", "bash", "{}")])],
		undefined,
	);
	assert.deepEqual(messages, [
		{
			role: "assistant",
			content: "",
			tool_calls: [
				{
					id: "call-9",
					type: "function",
					function: { name: "bash", arguments: "{}" },
				},
			],
		},
	]);
});

void test("toChatTools maps schemas to function tools", () => {
	const tools = toChatTools([
		{
			name: "bash",
			description: "run a command",
			parameters: { type: "object", properties: { cmd: { type: "string" } } },
		},
	]);
	assert.deepEqual(tools, [
		{
			type: "function",
			function: {
				name: "bash",
				description: "run a command",
				parameters: { type: "object", properties: { cmd: { type: "string" } } },
			},
		},
	]);
});

void test("toChatTools strips top-level $schema/$id and defaults missing root type without mutating input", () => {
	const withMeta = {
		$schema: "https://json-schema.org/draft/2020-12/schema",
		$id: "tool://search",
		type: "object",
		properties: { q: { type: "string" } },
	};
	const bareEmpty: Record<string, unknown> = {};
	const missingType = { properties: { path: { type: "string" } } };
	const snapshot = structuredClone([withMeta, bareEmpty, missingType]);
	const tools = toChatTools([
		{ name: "search", description: "search", parameters: withMeta },
		{ name: "ping", description: "ping", parameters: bareEmpty },
		{ name: "read", description: "read", parameters: missingType },
	]);
	assert.deepEqual(
		tools.map((t) => {
			const fn = t.function;
			assert.ok(
				typeof fn === "object" && fn !== null && "parameters" in fn,
				"tool must carry function parameters",
			);
			return fn.parameters;
		}),
		[
			{ type: "object", properties: { q: { type: "string" } } },
			{ type: "object" },
			{ type: "object", properties: { path: { type: "string" } } },
		],
	);
	assert.deepEqual(
		[withMeta, bareEmpty, missingType],
		snapshot,
		"caller schemas must stay untouched",
	);
});

/**
 * 各チャンクに文字列を 1 つずつ格納した読み取り用バイトストリーム
 */
function byteStream(parts: string[]): ReadableStream<Uint8Array> {
	const encoder = new TextEncoder();
	return new ReadableStream({
		start(controller) {
			for (const part of parts) {
				controller.enqueue(encoder.encode(part));
			}
			controller.close();
		},
	});
}

/**
 * SSE のデータフレーム 1 件
 */
function frame(payload: unknown): string {
	return `data: ${JSON.stringify(payload)}\n\n`;
}

void test("streamChatCompletions: trailing usage precedes finish and separates cached input and reasoning", async () => {
	const stream = byteStream([
		frame({ choices: [{ delta: { content: "Hel" } }] }),
		frame({ choices: [{ delta: { content: "lo" } }] }),
		frame({ choices: [{ delta: {}, finish_reason: "stop" }] }),
		frame({
			choices: [],
			usage: {
				prompt_tokens: 100,
				completion_tokens: 40,
				prompt_tokens_details: { cached_tokens: 30 },
				completion_tokens_details: { reasoning_tokens: 10 },
			},
		}),
		"data: [DONE]\n\n",
	]);
	const chunks = await Array.fromAsync(streamChatCompletions(stream, noop));
	assert.deepEqual(chunks, [
		{ type: "block-start", index: 0, blockType: "text" },
		{ type: "text-delta", index: 0, text: "Hel" },
		{ type: "text-delta", index: 0, text: "lo" },
		{ type: "block-end", index: 0, block: { type: "text", text: "Hello" } },
		{
			type: "usage",
			usage: {
				inputTokens: 70,
				outputTokens: 40,
				cacheReadTokens: 30,
				reasoningTokens: 10,
			},
		},
		{ type: "finish", reason: { kind: "stop" } },
	]);
});

void test("streamChatCompletions stops after trailing usage without token details", async () => {
	const stream = byteStream([
		frame({ choices: [{ delta: { content: "hi" } }] }),
		frame({ choices: [{ delta: {}, finish_reason: "stop" }] }),
		frame({ choices: [], usage: { prompt_tokens: 10, completion_tokens: 5 } }),
		"data: {late malformed event\n\n",
	]);
	const chunks = await Array.fromAsync(streamChatCompletions(stream, noop));
	assert.deepEqual(chunks.slice(-2), [
		{ type: "usage", usage: { inputTokens: 10, outputTokens: 5 } },
		{ type: "finish", reason: { kind: "stop" } },
	]);
});

void test("streamChatCompletions: tool call fragments assemble into one tool-call block at EOF", async () => {
	const stream = byteStream([
		frame({
			choices: [
				{
					delta: {
						tool_calls: [
							{
								index: 0,
								id: "call-1",
								function: { name: "bash", arguments: "" },
							},
						],
					},
				},
			],
		}),
		frame({
			choices: [
				{
					delta: {
						tool_calls: [{ index: 0, function: { arguments: '{"cmd"' } }],
					},
				},
			],
		}),
		frame({
			choices: [
				{
					delta: {
						tool_calls: [{ index: 0, function: { arguments: ':"ls"}' } }],
					},
				},
			],
		}),
		frame({ choices: [{ delta: {}, finish_reason: "tool_calls" }] }),
	]);
	const chunks = await Array.fromAsync(streamChatCompletions(stream, noop));
	assert.deepEqual(chunks, [
		{ type: "block-start", index: 0, blockType: "tool-call" },
		{
			type: "tool-call-delta",
			index: 0,
			id: ToolCallId("call-1"),
			name: "bash",
			argumentsDelta: "",
		},
		{
			type: "tool-call-delta",
			index: 0,
			id: ToolCallId("call-1"),
			argumentsDelta: '{"cmd"',
		},
		{
			type: "tool-call-delta",
			index: 0,
			id: ToolCallId("call-1"),
			argumentsDelta: ':"ls"}',
		},
		{
			type: "block-end",
			index: 0,
			block: {
				type: "tool-call",
				id: ToolCallId("call-1"),
				name: "bash",
				arguments: '{"cmd":"ls"}',
			},
		},
		{ type: "finish", reason: { kind: "tool-calls" } },
	]);
});

void test("streamChatCompletions: reasoning_content becomes a reasoning block and [DONE] flushes finish without usage", async () => {
	const stream = byteStream([
		frame({ choices: [{ delta: { reasoning_content: "thinking…" } }] }),
		frame({ choices: [{ delta: {}, finish_reason: "stop" }] }),
		"data: [DONE]\n\n",
	]);
	const chunks = await Array.fromAsync(streamChatCompletions(stream, noop));
	assert.deepEqual(chunks, [
		{ type: "block-start", index: 0, blockType: "reasoning" },
		{ type: "reasoning-delta", index: 0, text: "thinking…" },
		{
			type: "block-end",
			index: 0,
			block: { type: "reasoning", text: "thinking…" },
		},
		{ type: "finish", reason: { kind: "stop" } },
	]);
});

void test("streamChatCompletions: Copilot Gemini keeps deltas and reports only the final usage", async () => {
	const stream = byteStream([
		frame({
			choices: [
				{
					index: 0,
					delta: {
						content: null,
						role: "assistant",
						reasoning_text: "greeting…",
					},
				},
			],
			usage: { prompt_tokens: 0, completion_tokens: 0 },
		}),
		frame({
			choices: [
				{
					index: 0,
					delta: { content: "Hello, how are you today?", role: "assistant" },
				},
			],
			usage: { prompt_tokens: 0, completion_tokens: 0 },
		}),
		frame({
			choices: [
				{
					index: 0,
					delta: { content: null, role: "assistant" },
					finish_reason: "stop",
				},
			],
			usage: {
				prompt_tokens: 8,
				completion_tokens: 7,
				prompt_tokens_details: { cached_tokens: 0 },
				completion_tokens_details: { reasoning_tokens: 4 },
			},
		}),
		"data: [DONE]\n\n",
	]);
	const chunks = await Array.fromAsync(streamChatCompletions(stream, noop));
	assert.deepEqual(chunks, [
		{ type: "block-start", index: 0, blockType: "reasoning" },
		{ type: "reasoning-delta", index: 0, text: "greeting…" },
		{ type: "block-start", index: 1, blockType: "text" },
		{ type: "text-delta", index: 1, text: "Hello, how are you today?" },
		{
			type: "block-end",
			index: 0,
			block: { type: "reasoning", text: "greeting…" },
		},
		{
			type: "block-end",
			index: 1,
			block: { type: "text", text: "Hello, how are you today?" },
		},
		{
			type: "usage",
			usage: {
				inputTokens: 8,
				outputTokens: 7,
				cacheReadTokens: 0,
				reasoningTokens: 4,
			},
		},
		{ type: "finish", reason: { kind: "stop" } },
	]);
});

void test("streamChatCompletions: finish reasons map to harness kinds", async () => {
	for (const [finish_reason, reason] of [
		["length", { kind: "max-tokens" }],
		[
			"content_filter",
			{
				kind: "error",
				failure: {
					message: "the response was blocked by the provider content filter",
					code: "CONTENT_FILTER",
				},
			},
		],
	] as const) {
		const stream = byteStream([
			frame({ choices: [{ delta: { content: "x" } }] }),
			frame({ choices: [{ delta: {}, finish_reason }] }),
		]);
		const chunks = await Array.fromAsync(streamChatCompletions(stream, noop));
		assert.deepEqual(
			chunks.filter((chunk) => chunk.type === "finish"),
			[{ type: "finish", reason }],
		);
	}
});

void test("streamChatCompletions: an empty completion finishes with an error", async () => {
	const stream = byteStream([
		frame({ choices: [{ delta: {}, finish_reason: "stop" }] }),
	]);
	const [finish] = await Array.fromAsync(streamChatCompletions(stream, noop));
	assert.ok(finish?.type === "finish" && finish.reason.kind === "error");
	assert.equal(finish.reason.failure.code, "EMPTY_RESPONSE");
});

void test("streamChatCompletions: a stream without a finish chunk throws STREAM_CLOSED", async () => {
	const stream = byteStream([
		frame({ choices: [{ delta: { content: "hi" } }] }),
	]);
	await assert.rejects(
		async () => {
			await drainStream(streamChatCompletions(stream, noop));
		},
		(error: unknown) =>
			error instanceof LlmError && error.code === "STREAM_CLOSED",
	);
});

void test("streamChatCompletions: malformed payload throws MALFORMED_RESPONSE", async () => {
	const stream = byteStream(["data: {not json\n\n"]);
	await assert.rejects(
		async () => {
			await drainStream(streamChatCompletions(stream, noop));
		},
		(error: unknown) =>
			error instanceof LlmError && error.code === "MALFORMED_RESPONSE",
	);
});
