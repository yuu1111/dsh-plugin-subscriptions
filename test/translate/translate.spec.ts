import assert from "node:assert/strict";
import { test } from "node:test";
import type { ImageAttachmentRef } from "@deepseek-ai/dsh-attachment";
import { AttachmentId } from "@deepseek-ai/dsh-attachment";
import type { MessageSource } from "@deepseek-ai/dsh-llm";
import { LlmError, MessageId, ToolCallId } from "@deepseek-ai/dsh-llm";
import type { CompatibleMessage } from "../../src/core/compat.js";
import {
	CLAUDE_CODE_IDENTITY,
	cacheControl,
} from "../../src/translate/anthropic/cache.js";
import {
	assembleAnthropicMessages,
	markMessageCache,
} from "../../src/translate/anthropic/messages.js";
import { streamAnthropic } from "../../src/translate/anthropic/stream.js";
import type { AnthropicStreamEvent } from "../../src/translate/anthropic/stream-events.js";
import { toAnthropicSystem } from "../../src/translate/anthropic/system.js";
import { toAnthropicTools } from "../../src/translate/anthropic/tools.js";
import type { AnthropicMessage } from "../../src/translate/anthropic/types.js";
import { toChatMessages } from "../../src/translate/openai/chat-completions-messages.js";
import type { ReasoningReplayItem } from "../../src/translate/openai/responses.js";
import {
	toResponsesInput,
	toResponsesTools,
} from "../../src/translate/openai/responses.js";
import type { ResponsesStreamEvent } from "../../src/translate/openai/responses-events.js";
import { streamResponses } from "../../src/translate/openai/responses-stream.js";
import {
	resolveImages,
	type TranslatableBlock,
	type TranslatableMessage,
} from "../../src/translate/resolved.js";
import { noop } from "../support/noop.js";

function anthropicMessages(messages: readonly TranslatableMessage[]) {
	return assembleAnthropicMessages(messages, {
		provider: "claude",
		model: "claude-opus-5-5",
		base: "base",
	}).messages;
}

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
			? { kind: "model" as const, provider: "codex", model: "gpt-5.1-codex" }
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

function toolResult(
	callId: string,
	text: string,
	isError?: boolean,
): TranslatableBlock {
	return {
		type: "tool-result",
		toolCallId: ToolCallId(callId),
		content: [{ type: "text", text }],
		...(isError === undefined ? {} : { isError }),
	};
}

function responses(events: ResponsesStreamEvent[]) {
	const stream = new Blob(
		events.map((event) => `data: ${JSON.stringify(event)}\n\n`),
	).stream();
	return Array.fromAsync(streamResponses(stream, noop));
}

void test("toResponsesInput: text, tool call, and tool result round trip", () => {
	const { instructions, input } = toResponsesInput(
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

	assert.equal(instructions, "be helpful");
	assert.deepEqual(input, [
		{
			type: "message",
			role: "user",
			content: [{ type: "input_text", text: "list files" }],
		},
		{
			type: "message",
			role: "assistant",
			content: [{ type: "output_text", text: "running ls" }],
		},
		{
			type: "function_call",
			call_id: "call-1",
			name: "bash",
			arguments: '{"cmd":"ls"}',
		},
		{
			type: "function_call_output",
			call_id: "call-1",
			output: "file-a\nfile-b",
		},
	]);
});

void test("toResponsesInput: first-class tool-role messages become function outputs", async () => {
	const result: CompatibleMessage = {
		role: "tool",
		toolCallId: "call-current",
		content: [{ type: "text", text: "current result" }],
	};
	const messages = await resolveImages(
		[message("assistant", [toolCall("call-current", "bash", "{}")]), result],
		undefined,
		new AbortController().signal,
	);
	const { input } = toResponsesInput(messages, undefined);
	assert.deepEqual(input, [
		{
			type: "function_call",
			call_id: "call-current",
			name: "bash",
			arguments: "{}",
		},
		{
			type: "function_call_output",
			call_id: "call-current",
			output: "current result",
		},
	]);
	assert.deepEqual(toChatMessages(messages, undefined)[1], {
		role: "tool",
		tool_call_id: "call-current",
		content: "current result",
	});
	assert.deepEqual(anthropicMessages(messages)[1], {
		role: "user",
		content: [
			{
				type: "tool_result",
				tool_use_id: "call-current",
				content: "current result",
			},
		],
	});
});

void test("tool results without an association fail instead of dropping their contents", async () => {
	await assert.rejects(
		resolveImages(
			[{ role: "tool", content: [{ type: "text", text: "unpaired" }] }],
			undefined,
			new AbortController().signal,
		),
		(error: unknown) =>
			error instanceof LlmError && error.code === "INVALID_REQUEST",
	);
	const messages = await resolveImages(
		[
			{
				role: "tool",
				toolCallId: "",
				content: [{ type: "text", text: "empty id" }],
			},
		],
		undefined,
		new AbortController().signal,
	);
	assert.deepEqual(toResponsesInput(messages, undefined).input, [
		{ type: "function_call_output", call_id: "", output: "empty id" },
	]);
});

void test("first-class parallel tool results preserve Claude error flags and call order", async () => {
	const messages = await resolveImages(
		[
			message("assistant", [
				toolCall("first", "bash", "{}"),
				toolCall("second", "bash", "{}"),
			]),
			{
				role: "tool",
				toolCallId: "first",
				isError: true,
				content: [{ type: "text", text: "failed" }],
			},
			{
				role: "tool",
				toolCallId: "second",
				isError: false,
				content: [{ type: "text", text: "done" }],
			},
		],
		undefined,
		new AbortController().signal,
	);
	assert.deepEqual(anthropicMessages(messages)[1], {
		role: "user",
		content: [
			{
				type: "tool_result",
				tool_use_id: "first",
				content: "failed",
				is_error: true,
			},
			{ type: "tool_result", tool_use_id: "second", content: "done" },
		],
	});
	assert.deepEqual(toChatMessages(messages, undefined).slice(1), [
		{ role: "tool", tool_call_id: "first", content: "failed" },
		{ role: "tool", tool_call_id: "second", content: "done" },
	]);
});

void test("developer messages from DSH 0.1.7 are not attributed to the assistant", () => {
	const messages: TranslatableMessage[] = [
		{
			role: "developer",
			content: [{ type: "text", text: "Tool inventory changed." }],
		},
	];
	assert.equal(
		toResponsesInput(messages, undefined).input[0]?.role,
		"developer",
	);
	assert.deepEqual(toChatMessages(messages, undefined), [
		{ role: "developer", content: "Tool inventory changed." },
	]);
	assert.deepEqual(anthropicMessages(messages), [
		{
			role: "user",
			content: [{ type: "text", text: "Tool inventory changed." }],
		},
	]);
});

void test("toResponsesInput: first-class tool images follow the function output", async () => {
	const ref: ImageAttachmentRef = {
		attachmentId: AttachmentId("image-1"),
		mediaType: "image/png",
		bytes: 2,
		width: 1,
		height: 1,
	};
	const resolved = await resolveImages(
		[
			{
				role: "tool",
				toolCallId: "call-image",
				content: [
					{ type: "text", text: "caption" },
					{ type: "image", attachment: ref },
				],
			},
		],
		{
			readImage: async () => ({ ref, data: new Uint8Array([104, 105]) }),
		} as never,
		new AbortController().signal,
	);
	const input = toResponsesInput(resolved, undefined).input;
	assert.deepEqual(
		input.map((item) => item.type),
		["function_call_output", "message"],
	);
	const [output, followUp] = input;
	assert.ok(
		output && followUp,
		"output and image follow-up must both be present",
	);
	assert.equal(output.call_id, "call-image");
	const prefix =
		"captionImage reference (for image_generate.referenceImages): ";
	assert.ok(
		typeof output.output === "string" && output.output.startsWith(prefix),
	);
	assert.deepEqual(JSON.parse(output.output.slice(prefix.length)), ref);
	assert.equal(
		(followUp.content as Record<string, unknown>[])[1]?.type,
		"input_image",
	);
});

void test("resolveImages preserves first-class tool call ids", async () => {
	const ref: ImageAttachmentRef = {
		attachmentId: AttachmentId("image-1"),
		mediaType: "image/png",
		bytes: 2,
		width: 1,
		height: 1,
	};
	const result: CompatibleMessage = {
		role: "tool",
		toolCallId: "call-image",
		content: [{ type: "image", attachment: ref }],
	};
	const resolved = await resolveImages(
		[result],
		{
			readImage: async () => ({ ref, data: new Uint8Array([104, 105]) }),
		} as never,
		new AbortController().signal,
	);
	assert.equal(resolved[0]?.content[0]?.type, "tool-result");
	assert.equal(
		toResponsesInput(resolved, undefined).input[0]?.call_id,
		"call-image",
	);
});

void test("toResponsesInput: system-role messages become instructions unless options.system wins", () => {
	const systemMessage = message("system", [
		{ type: "text", text: "from history" },
	]);
	const fromMessages = toResponsesInput([systemMessage], undefined);
	assert.equal(fromMessages.instructions, "from history");
	assert.deepEqual(fromMessages.input, []);
	const explicit = toResponsesInput([systemMessage], "explicit system");
	assert.equal(explicit.instructions, "explicit system");
});

void test("toResponsesInput: reasoningFor replays completed reasoning items ahead of the tool call", () => {
	const messages = () => [
		message("user", [{ type: "text", text: "go" }]),
		message("assistant", [
			toolCall("call-1", "bash", "{}"),
			toolCall("call-2", "grep", "{}"),
		]),
	];
	const item = (id: string, enc: string): ReasoningReplayItem => ({
		type: "reasoning",
		id,
		summary: [{ type: "summary_text", text: "thought" }],
		status: "completed",
		encrypted_content: enc,
	});
	const shared = [item("rs_1", "ENC1"), item("rs_2", "ENC2")];
	assert.deepEqual(
		toResponsesInput(messages(), undefined, () => shared).input,
		[
			{
				type: "message",
				role: "user",
				content: [{ type: "input_text", text: "go" }],
			},
			{
				type: "reasoning",
				id: "rs_1",
				summary: [{ type: "summary_text", text: "thought" }],
				status: "completed",
				encrypted_content: "ENC1",
			},
			{
				type: "reasoning",
				id: "rs_2",
				summary: [{ type: "summary_text", text: "thought" }],
				status: "completed",
				encrypted_content: "ENC2",
			},
			{
				type: "function_call",
				call_id: "call-1",
				name: "bash",
				arguments: "{}",
			},
			{
				type: "function_call",
				call_id: "call-2",
				name: "grep",
				arguments: "{}",
			},
		],
	);
	const byCall: Record<string, ReasoningReplayItem[]> = {
		"call-1": [item("rs_1", "E1")],
		"call-2": [item("rs_2", "E2")],
	};
	assert.deepEqual(
		toResponsesInput(messages(), undefined, (callId) => byCall[callId]).input,
		[
			{
				type: "message",
				role: "user",
				content: [{ type: "input_text", text: "go" }],
			},
			{
				type: "reasoning",
				id: "rs_1",
				summary: [{ type: "summary_text", text: "thought" }],
				status: "completed",
				encrypted_content: "E1",
			},
			{
				type: "function_call",
				call_id: "call-1",
				name: "bash",
				arguments: "{}",
			},
			{
				type: "reasoning",
				id: "rs_2",
				summary: [{ type: "summary_text", text: "thought" }],
				status: "completed",
				encrypted_content: "E2",
			},
			{
				type: "function_call",
				call_id: "call-2",
				name: "grep",
				arguments: "{}",
			},
		],
	);
	const minimal: ReasoningReplayItem[] = [
		{ type: "reasoning", id: "rs_3", encrypted_content: "E3" },
	];
	assert.deepEqual(
		toResponsesInput(
			[message("assistant", [toolCall("call-x", "bash", "{}")])],
			undefined,
			() => minimal,
		).input,
		[
			{ type: "reasoning", id: "rs_3", encrypted_content: "E3" },
			{
				type: "function_call",
				call_id: "call-x",
				name: "bash",
				arguments: "{}",
			},
		],
	);
	const toolOnly = [
		{ type: "function_call", call_id: "call-x", name: "bash", arguments: "{}" },
	];
	assert.deepEqual(
		toResponsesInput(
			[message("assistant", [toolCall("call-x", "bash", "{}")])],
			undefined,
			() => undefined,
		).input,
		toolOnly,
	);
	assert.deepEqual(
		toResponsesInput(
			[message("assistant", [toolCall("call-x", "bash", "{}")])],
			undefined,
		).input,
		toolOnly,
	);
});

void test("toResponsesTools maps to Responses function tools", () => {
	assert.deepEqual(
		toResponsesTools(
			[{ name: "bash", description: "run", parameters: { type: "object" } }],
			{ strict: false },
		),
		[
			{
				type: "function",
				name: "bash",
				description: "run",
				parameters: { type: "object" },
				strict: false,
			},
		],
	);
});

void test("toResponsesInput: resolved image parts become input_image data URLs", () => {
	const { input } = toResponsesInput(
		[
			{
				role: "user",
				content: [
					{ type: "text", text: "what is this?" },
					{ type: "image", mediaType: "image/png", dataBase64: "aGk=" },
				],
			},
		],
		undefined,
	);
	assert.deepEqual(input, [
		{
			type: "message",
			role: "user",
			content: [
				{ type: "input_text", text: "what is this?" },
				{ type: "input_image", image_url: "data:image/png;base64,aGk=" },
			],
		},
	]);
	const unresolved = toResponsesInput(
		[
			{
				role: "user",
				content: [
					{ type: "image", attachment: { attachmentId: "x" } } as never,
				],
			},
		],
		undefined,
	);
	assert.deepEqual(unresolved.input, []);
});

void test("resolveImages: passthrough, loud failure without attachments, and resolution", async () => {
	const plain = [message("user", [{ type: "text", text: "hi" }])];
	assert.equal(
		await resolveImages(plain, undefined, new AbortController().signal),
		plain,
		"no images → same array, no service needed",
	);

	const withImage = [
		message("user", [
			{
				type: "image",
				attachment: {
					attachmentId: "a1",
					mediaType: "image/png",
					bytes: 3,
					width: 1,
					height: 1,
				},
			} as never,
		]),
	];
	await assert.rejects(
		() => resolveImages(withImage, undefined, new AbortController().signal),
		(error: unknown) =>
			error instanceof LlmError && error.code === "UNSUPPORTED",
	);

	const attachments = {
		readImage: (ref: unknown) =>
			Promise.resolve({ ref, data: new Uint8Array([104, 105]) }),
	} as never;
	const resolved = await resolveImages(
		withImage,
		attachments,
		new AbortController().signal,
	);
	const [first] = resolved;
	assert.ok(first, "the message must survive resolution");
	assert.deepEqual(first.content[0], {
		type: "image",
		mediaType: "image/png",
		dataBase64: "aGk=",
	});
	assert.match(
		(first.content[1] as { text: string }).text,
		/image_generate.referenceImages/,
	);
	assert.match(
		(first.content[1] as { text: string }).text,
		/"attachmentId":"a1"/,
	);
});

void test("imported nested results retain each call's output, errors and attachments", async () => {
	const ref: ImageAttachmentRef = {
		attachmentId: AttachmentId("nested-image"),
		mediaType: "image/png",
		bytes: 2,
		width: 1,
		height: 1,
	};
	const history = [
		message("assistant", [
			toolCall("outer", "shell", "{}"),
			toolCall("inner", "read_image", "{}"),
		]),
		{
			role: "tool",
			tool_call_id: "outer",
			content: [
				{ type: "text", text: "before " },
				{
					type: "tool-result",
					toolCallId: ToolCallId("outer"),
					isError: true,
					content: [
						{ type: "text", text: "inner wrapper " },
						{
							type: "tool-result",
							toolCallId: ToolCallId("inner"),
							content: [{ type: "image", attachment: ref }],
						},
					],
				},
				{ type: "text", text: "after" },
			],
		},
	] satisfies CompatibleMessage<TranslatableBlock>[];
	const before = structuredClone(history);
	const messages = await resolveImages(
		history,
		{
			readImage: async () => ({ ref, data: new Uint8Array([104, 105]) }),
		} as never,
		new AbortController().signal,
	);
	const results = anthropicMessages(messages)[1]?.content;
	assert.deepEqual(results?.[0], {
		type: "tool_result",
		tool_use_id: "outer",
		is_error: true,
		content: "before inner wrapper after",
	});
	assert.equal(results?.[1]?.tool_use_id, "inner");
	const inner = results?.[1]?.content;
	assert.ok(Array.isArray(inner));
	assert.deepEqual(inner[0], {
		type: "image",
		source: { type: "base64", media_type: "image/png", data: "aGk=" },
	});
	assert.deepEqual(history, before);
});

void test("tool-result images: resolve attachments and retain parallel results before image follow-up", async () => {
	const ref = {
		attachmentId: "tool-image",
		mediaType: "image/png",
		bytes: 2,
		width: 1,
		height: 1,
	};
	const messages = [
		message(
			"assistant",
			["a", "b"].map((id) => ({
				type: "tool-call",
				id: ToolCallId(id),
				name: "read_image",
				arguments: "{}",
			})),
		),
		...["a", "b"].map((id) =>
			message("user", [
				{
					type: "tool-result",
					toolCallId: ToolCallId(id),
					isError: false,
					content: [
						{ type: "text", text: id },
						{ type: "image", attachment: ref } as never,
					],
				},
			]),
		),
	];
	const before = structuredClone(messages);
	const signal = new AbortController().signal;
	let reads = 0;
	const resolved = await resolveImages(
		messages,
		{
			readImage: async (attachment: unknown, actualSignal: unknown) => {
				assert.equal(attachment, ref);
				assert.equal(actualSignal, signal);
				reads++;
				return { ref, data: new Uint8Array([104, 105]) };
			},
		} as never,
		signal,
	);
	assert.equal(reads, 2);
	assert.deepEqual(messages, before, "must not mutate stored history");
	const anthropic = anthropicMessages(resolved);
	const toolTurn = anthropic[1];
	assert.ok(toolTurn, "the tool results must ride in the second message");
	for (const result of toolTurn.content) {
		assert.equal(result.type, "tool_result");
		assert.deepEqual((result.content as unknown[])[1], {
			type: "image",
			source: { type: "base64", media_type: "image/png", data: "aGk=" },
		});
	}
	const responses = toResponsesInput(resolved, undefined).input;
	assert.deepEqual(
		responses.map((item) => item.type),
		[
			"function_call",
			"function_call",
			"function_call_output",
			"function_call_output",
			"message",
		],
	);
	const responseFollowUp = responses[4];
	assert.ok(responseFollowUp, "the image follow-up message must be present");
	const responseImages = (
		responseFollowUp.content as Record<string, unknown>[]
	).filter((part) => part.type === "input_image");
	assert.equal(responseImages.length, 2);
	assert.equal(responseImages[0]?.image_url, "data:image/png;base64,aGk=");
	const chat = toChatMessages(resolved, undefined);
	assert.deepEqual(
		chat.map((item) => item.role),
		["assistant", "tool", "tool", "user"],
	);
	const chatFollowUp = chat[3];
	assert.ok(chatFollowUp, "the image follow-up message must be present");
	assert.equal(
		(chatFollowUp.content as Record<string, unknown>[]).filter(
			(part) => part.type === "image_url",
		).length,
		2,
	);
	await assert.rejects(
		() => resolveImages(messages, undefined, new AbortController().signal),
		(error: unknown) =>
			error instanceof LlmError && error.code === "UNSUPPORTED",
	);
	await assert.rejects(
		() =>
			resolveImages(
				messages,
				{
					readImage: async () => {
						throw new Error("read failed");
					},
				} as never,
				new AbortController().signal,
			),
		/read failed/,
	);
});

void test("tool-result images: image-only errors, multiple images and separate turns retain their content", () => {
	const image = {
		type: "image" as const,
		mediaType: "image/jpeg",
		dataBase64: "aGk=",
	};
	const messages: TranslatableMessage[] = [
		{
			role: "user",
			content: [
				{
					type: "tool-result",
					toolCallId: ToolCallId("first"),
					isError: true,
					content: [image, image],
				},
			],
		},
		{
			role: "assistant",
			content: [{ type: "text", text: "first image seen" }],
		},
		{
			role: "user",
			content: [
				{
					type: "tool-result",
					toolCallId: ToolCallId("second"),
					content: [{ type: "text", text: "caption" }, image],
				},
			],
		},
	];
	const anthropic = anthropicMessages(messages);
	const erroredResult = anthropic[0]?.content[0];
	assert.ok(erroredResult, "the errored tool result must be present");
	assert.equal(erroredResult.is_error, true);
	assert.equal((erroredResult.content as unknown[]).length, 2);
	const responses = toResponsesInput(messages, undefined).input;
	const [
		imageOnlyOutput,
		firstImages,
		assistantTurn,
		captionOutput,
		secondImages,
	] = responses;
	assert.ok(
		imageOnlyOutput &&
			firstImages &&
			assistantTurn &&
			captionOutput &&
			secondImages,
		"five response items expected",
	);
	assert.equal(
		imageOnlyOutput.output,
		"",
		"image-only result still answers its tool call",
	);
	assert.equal(
		(firstImages.content as unknown[]).length,
		3,
		"label followed by two images",
	);
	assert.equal(assistantTurn.role, "assistant");
	assert.equal(captionOutput.output, "caption");
	assert.equal((secondImages.content as unknown[]).length, 2);
	const chat = toChatMessages(messages, undefined);
	assert.deepEqual(
		chat.map((item) => item.role),
		["tool", "user", "assistant", "tool", "user"],
	);
	const chatImages = chat[1];
	assert.ok(
		chatImages && Array.isArray(chatImages.content),
		"the image follow-up message must carry content parts",
	);
	assert.deepEqual(chatImages.content[1], {
		type: "image_url",
		image_url: { url: "data:image/jpeg;base64,aGk=" },
	});
});

void test("Responses translator: text + tool call stream yields usage before finish", async () => {
	const events: ResponsesStreamEvent[] = [
		{
			type: "response.output_item.added",
			item: { type: "message", id: "msg-1" },
		},
		{
			type: "response.output_text.delta",
			item_id: "msg-1",
			content_index: 0,
			delta: "Hel",
		},
		{
			type: "response.output_text.delta",
			item_id: "msg-1",
			content_index: 0,
			delta: "lo",
		},
		{
			type: "response.output_item.added",
			item: {
				type: "function_call",
				id: "fc-1",
				call_id: "call-1",
				name: "bash",
			},
		},
		{
			type: "response.function_call_arguments.delta",
			item_id: "fc-1",
			delta: '{"cmd":',
		},
		{
			type: "response.function_call_arguments.delta",
			item_id: "fc-1",
			delta: '"ls"}',
		},
		{
			type: "response.output_item.done",
			item: {
				type: "function_call",
				id: "fc-1",
				call_id: "call-1",
				name: "bash",
				arguments: '{"cmd":"ls"}',
			},
		},
		{
			type: "response.output_item.done",
			item: { type: "message", id: "msg-1" },
		},
		{
			type: "response.completed",
			response: {
				usage: {
					input_tokens: 100,
					output_tokens: 20,
					input_tokens_details: { cached_tokens: 30 },
					output_tokens_details: { reasoning_tokens: 5 },
				},
			},
		},
	];
	const chunks = await responses(events);
	assert.deepEqual(chunks, [
		{ type: "block-start", index: 0, blockType: "text" },
		{ type: "text-delta", index: 0, text: "Hel" },
		{ type: "text-delta", index: 0, text: "lo" },
		{ type: "block-start", index: 1, blockType: "tool-call" },
		{
			type: "tool-call-delta",
			index: 1,
			id: "call-1",
			name: "bash",
			argumentsDelta: "",
		},
		{
			type: "tool-call-delta",
			index: 1,
			id: "call-1",
			name: "bash",
			argumentsDelta: '{"cmd":',
		},
		{
			type: "tool-call-delta",
			index: 1,
			id: "call-1",
			name: "bash",
			argumentsDelta: '"ls"}',
		},
		{
			type: "block-end",
			index: 1,
			block: {
				type: "tool-call",
				id: "call-1",
				name: "bash",
				arguments: '{"cmd":"ls"}',
			},
		},
		{ type: "block-end", index: 0, block: { type: "text", text: "Hello" } },
		{
			type: "usage",
			usage: {
				inputTokens: 70,
				outputTokens: 20,
				cacheReadTokens: 30,
				reasoningTokens: 5,
			},
		},
		{ type: "finish", reason: { kind: "tool-calls" } },
	]);
});

void test("Responses translator: plain text completion finishes with stop", async () => {
	const chunks = await responses([
		{
			type: "response.output_text.delta",
			item_id: "msg-1",
			content_index: 0,
			delta: "hi",
		},
		{
			type: "response.completed",
			response: { usage: { input_tokens: 10, output_tokens: 2 } },
		},
	]);
	assert.deepEqual(chunks.at(-2), {
		type: "usage",
		usage: { inputTokens: 10, outputTokens: 2 },
	});
	assert.deepEqual(chunks.at(-1), { type: "finish", reason: { kind: "stop" } });
});

void test("Responses translator: empty completion is an EMPTY_RESPONSE error finish", async () => {
	const chunks = await responses([
		{
			type: "response.completed",
			response: { usage: { input_tokens: 1, output_tokens: 0 } },
		},
	]);
	assert.deepEqual(chunks.at(-1), {
		type: "finish",
		reason: {
			kind: "error",
			failure: {
				message: "model returned a completed response with no content",
				code: "EMPTY_RESPONSE",
			},
		},
	});
	const usageIndex = chunks.findIndex((chunk) => chunk.type === "usage");
	assert.ok(
		usageIndex >= 0 && usageIndex < chunks.length - 1,
		"usage comes before finish",
	);
});

void test("Responses translator: response.failed maps context overflow and quota", async () => {
	await assert.rejects(
		responses([
			{
				type: "response.failed",
				response: {
					error: { code: "context_window_exceeded", message: "too long" },
				},
			},
		]),
		(error: unknown) =>
			error instanceof LlmError && error.code === "CONTEXT_WINDOW_EXCEEDED",
	);
	await assert.rejects(
		responses([
			{
				type: "response.failed",
				response: {
					error: { code: "insufficient_quota", message: "out of credits" },
				},
			},
		]),
		(error: unknown) => error instanceof LlmError && error.code === "QUOTA",
	);
	await assert.rejects(
		responses([{ type: "error", code: "server_error", message: "boom" }]),
		(error: unknown) => error instanceof LlmError && error.code === "SERVER",
	);
});

void test("assembleAnthropicMessages: merge, tool_use input parsing, tool_result", () => {
	const messages = anthropicMessages([
		message("system", [{ type: "text", text: "system text" }]),
		message("user", [{ type: "text", text: "first" }]),
		message("user", [
			{ type: "text", text: "second" },
			toolResult("call-1", "result text", true),
		]),
		message("assistant", [
			{ type: "text", text: "calling" },
			toolCall("call-1", "bash", '{"cmd":"ls"}'),
		]),
	]);
	assert.deepEqual(messages, [
		{
			role: "user",
			content: [
				{
					type: "tool_result",
					tool_use_id: "call-1",
					content: "result text",
					is_error: true,
				},
				{ type: "text", text: "first" },
				{ type: "text", text: "second" },
			],
		},
		{
			role: "assistant",
			content: [
				{ type: "text", text: "calling" },
				{ type: "tool_use", id: "call-1", name: "bash", input: { cmd: "ls" } },
			],
		},
	]);

	const malformed = anthropicMessages([
		message("assistant", [toolCall("c", "n", "{bad")]),
	]);
	assert.deepEqual(malformed[0]?.content[0], {
		type: "tool_use",
		id: "c",
		name: "n",
		input: {},
	});
});

void test("assembleAnthropicMessages: a replayed tool call in a user message rides as text", () => {
	const messages = anthropicMessages([
		message(
			"user",
			[
				{
					type: "text",
					text: "Background subagent 7f21c45a failed before it finished.",
				},
				toolCall("toolu_01MG", "bash", '{"command":"ls"}'),
			],
			{ kind: "user" },
		),
	]);
	assert.deepEqual(messages, [
		{
			role: "user",
			content: [
				{
					type: "text",
					text: "Background subagent 7f21c45a failed before it finished.",
				},
				{ type: "text", text: '[tool call bash: {"command":"ls"}]' },
			],
		},
	]);
	assert.ok(!JSON.stringify(messages).includes("tool_use"));
});

void test("assembleAnthropicMessages: merged user message keeps tool_result blocks in one leading run", () => {
	const messages = anthropicMessages([
		message("assistant", [
			toolCall("call-1", "bash", "{}"),
			toolCall("call-2", "bash", "{}"),
		]),
		message("user", [toolResult("call-1", "first")], {
			kind: "tool",
			callId: ToolCallId("call-1"),
		}),
		message("user", [{ type: "text", text: "spliced notice" }]),
		message("user", [toolResult("call-2", "second")], {
			kind: "tool",
			callId: ToolCallId("call-2"),
		}),
	]);
	assert.deepEqual(messages[1], {
		role: "user",
		content: [
			{ type: "tool_result", tool_use_id: "call-1", content: "first" },
			{ type: "tool_result", tool_use_id: "call-2", content: "second" },
			{ type: "text", text: "spliced notice" },
		],
	});

	const plain = anthropicMessages([
		message("user", [
			{ type: "text", text: "a" },
			{ type: "text", text: "b" },
		]),
	]);
	assert.deepEqual(plain[0]?.content, [
		{ type: "text", text: "a" },
		{ type: "text", text: "b" },
	]);
});

void test("assembleAnthropicMessages: resolved image parts become base64 image blocks", () => {
	const messages = anthropicMessages([
		{
			role: "user",
			content: [
				{ type: "image", mediaType: "image/png", dataBase64: "aGk=" },
				{ type: "text", text: "what is this?" },
			],
		},
	]);
	assert.deepEqual(messages, [
		{
			role: "user",
			content: [
				{
					type: "image",
					source: { type: "base64", media_type: "image/png", data: "aGk=" },
				},
				{ type: "text", text: "what is this?" },
			],
		},
	]);
});

void test("toAnthropicSystem: Claude Code identity first, then explicit and history system text", () => {
	const blocks = toAnthropicSystem(
		"explicit",
		[message("system", [{ type: "text", text: "from history" }])],
		"5m",
	);
	assert.deepEqual(blocks, [
		{ type: "text", text: CLAUDE_CODE_IDENTITY },
		{ type: "text", text: "explicit" },
		{
			type: "text",
			text: "from history",
			cache_control: { type: "ephemeral" },
		},
	]);
	assert.equal(
		toAnthropicSystem(undefined, [], "5m").length,
		1,
		"the identity block is always present",
	);
});

void test("toAnthropicSystem hoists only the system messages that precede the conversation", () => {
	const history = [
		message("system", [{ type: "text", text: "opening" }]),
		message("user", [{ type: "text", text: "hi" }]),
		message("system", [{ type: "text", text: "mid-conversation" }]),
	];
	assert.deepEqual(
		toAnthropicSystem("explicit", history, "5m"),
		[
			{ type: "text", text: CLAUDE_CODE_IDENTITY },
			{ type: "text", text: "explicit" },
			{ type: "text", text: "opening", cache_control: { type: "ephemeral" } },
		],
		"a later system message must not move in front of the cached history",
	);
});

void test("assembleAnthropicMessages: a mid-conversation system message rides in place as a reminder", () => {
	const messages = anthropicMessages([
		message("system", [{ type: "text", text: "opening" }]),
		message("user", [{ type: "text", text: "hi" }]),
		message("assistant", [{ type: "text", text: "hello" }]),
		message("system", [{ type: "text", text: "terse mode" }]),
	]);
	assert.deepEqual(messages, [
		{ role: "user", content: [{ type: "text", text: "hi" }] },
		{ role: "assistant", content: [{ type: "text", text: "hello" }] },
		{
			role: "user",
			content: [
				{ type: "text", text: "<system-reminder>terse mode</system-reminder>" },
			],
		},
	]);
});

void test("toAnthropicSystem marks its last block as the tools+system breakpoint", () => {
	const blocks = toAnthropicSystem("explicit", [], "5m");
	assert.deepEqual(blocks, [
		{ type: "text", text: CLAUDE_CODE_IDENTITY },
		{ type: "text", text: "explicit", cache_control: { type: "ephemeral" } },
	]);
});

void test("markMessageCache marks the tail and one block every stride backwards", () => {
	const content: Record<string, unknown>[] = Array.from(
		{ length: 40 },
		(_, index) => ({ type: "text", text: `b${index}` }),
	);
	const messages: AnthropicMessage[] = [{ role: "user", content }];
	markMessageCache(messages, "5m");
	const marked = content.flatMap((block, index) =>
		"cache_control" in block ? [index] : [],
	);
	assert.deepEqual(
		marked,
		[9, 24, 39],
		"three marks, 15 blocks apart, anchored at the tail",
	);
});

void test("markMessageCache marks across messages and stops at the start of a short one", () => {
	const first: Record<string, unknown>[] = [{ type: "text", text: "hi" }];
	const second: Record<string, unknown>[] = [{ type: "text", text: "hello" }];
	const messages: AnthropicMessage[] = [
		{ role: "user", content: first },
		{ role: "assistant", content: second },
	];
	markMessageCache(messages, "5m");
	assert.deepEqual(
		first,
		[{ type: "text", text: "hi" }],
		"no mark within a stride of the tail",
	);
	assert.deepEqual(second, [
		{ type: "text", text: "hello", cache_control: { type: "ephemeral" } },
	]);
});

void test("markMessageCache leaves an empty conversation alone", () => {
	assert.doesNotThrow(() => {
		markMessageCache([], "5m");
	});
});

void test("assembleAnthropicMessages: a system reminder merged with tool results stays behind the leading run", () => {
	const messages = anthropicMessages([
		message("user", [{ type: "text", text: "go" }]),
		message("assistant", [toolCall("c1", "bash", "{}")]),
		message("user", [toolResult("c1", "ok")]),
		message("system", [{ type: "text", text: "terse mode" }]),
	]);
	assert.deepEqual(
		messages[2]?.content,
		[
			{ type: "tool_result", tool_use_id: "c1", content: "ok" },
			{ type: "text", text: "<system-reminder>terse mode</system-reminder>" },
		],
		"tool_result blocks must still lead the merged message",
	);
});

void test("an all-system history hoists everything and leaves no messages", () => {
	const history = [
		message("system", [{ type: "text", text: "first" }]),
		message("system", [{ type: "text", text: "second" }]),
	];
	assert.deepEqual(toAnthropicSystem(undefined, history, "5m"), [
		{ type: "text", text: CLAUDE_CODE_IDENTITY },
		{ type: "text", text: "first" },
		{ type: "text", text: "second", cache_control: { type: "ephemeral" } },
	]);
	assert.deepEqual(anthropicMessages(history), []);
});

void test("toAnthropicSystem marks the identity block when it is the only one", () => {
	assert.deepEqual(toAnthropicSystem(undefined, [], "5m"), [
		{
			type: "text",
			text: CLAUDE_CODE_IDENTITY,
			cache_control: { type: "ephemeral" },
		},
	]);
});

void test("markMessageCache marks a tool_result block when the turn ends on one", () => {
	const content: Record<string, unknown>[] = [
		{ type: "tool_result", tool_use_id: "c1", content: "ok" },
		{ type: "tool_result", tool_use_id: "c2", content: "ok" },
	];
	markMessageCache([{ role: "user", content }], "5m");
	const [unmarked, marked] = content;
	assert.ok(unmarked && marked, "both tool_result blocks must be present");
	assert.equal(unmarked.cache_control, undefined);
	assert.deepEqual(marked.cache_control, { type: "ephemeral" });
});

void test("cacheControl spells five minutes by omitting ttl, and one hour explicitly", () => {
	assert.deepEqual(cacheControl("5m"), { type: "ephemeral" });
	assert.deepEqual(cacheControl("1h"), { type: "ephemeral", ttl: "1h" });
	assert.notEqual(
		cacheControl("1h"),
		cacheControl("1h"),
		"every mark is its own object",
	);
});

void test("markMessageCache and toAnthropicSystem apply one TTL to every mark they place", () => {
	const content: Record<string, unknown>[] = Array.from(
		{ length: 40 },
		(_, index) => ({ type: "text", text: `b${index}` }),
	);
	markMessageCache([{ role: "user", content }], "1h");
	const marked = content.filter((block) => "cache_control" in block);
	assert.equal(marked.length, 3);
	for (const block of marked) {
		assert.deepEqual(block.cache_control, { type: "ephemeral", ttl: "1h" });
	}

	assert.deepEqual(toAnthropicSystem("explicit", [], "1h"), [
		{ type: "text", text: CLAUDE_CODE_IDENTITY },
		{
			type: "text",
			text: "explicit",
			cache_control: { type: "ephemeral", ttl: "1h" },
		},
	]);
});

void test("toAnthropicTools maps to input_schema tools", () => {
	assert.deepEqual(
		toAnthropicTools([
			{ name: "bash", description: "run", parameters: { type: "object" } },
		]),
		[{ name: "bash", description: "run", input_schema: { type: "object" } }],
	);
});

void test("toAnthropicTools sorts by name so the tools prefix survives registration order", () => {
	const schemas = [
		{
			name: "write",
			description: "write a file",
			parameters: { type: "object" },
		},
		{ name: "bash", description: "run", parameters: { type: "object" } },
	];
	assert.deepEqual(toAnthropicTools(schemas), [
		{ name: "bash", description: "run", input_schema: { type: "object" } },
		{
			name: "write",
			description: "write a file",
			input_schema: { type: "object" },
		},
	]);
	assert.deepEqual(
		toAnthropicTools([...schemas].reverse()),
		toAnthropicTools(schemas),
		"the wire order does not depend on the input order",
	);
});

function anthropicChunks(events: AnthropicStreamEvent[]) {
	const stream = new Blob(
		events.map((event) => `data: ${JSON.stringify(event)}\n\n`),
	).stream();
	return Array.fromAsync(
		streamAnthropic(stream, noop, { prefix: "p", prev: null }),
	);
}

void test("Anthropic translator: text + tool_use stream with usage before finish", async () => {
	const events: AnthropicStreamEvent[] = [
		{
			type: "message_start",
			message: { usage: { input_tokens: 50, cache_read_input_tokens: 10 } },
		},
		{ type: "content_block_start", index: 0, content_block: { type: "text" } },
		{
			type: "content_block_delta",
			index: 0,
			delta: { type: "text_delta", text: "Hel" },
		},
		{
			type: "content_block_delta",
			index: 0,
			delta: { type: "text_delta", text: "lo" },
		},
		{ type: "content_block_stop", index: 0 },
		{
			type: "content_block_start",
			index: 1,
			content_block: { type: "tool_use", id: "toolu-1", name: "bash" },
		},
		{
			type: "content_block_delta",
			index: 1,
			delta: { type: "input_json_delta", partial_json: '{"cmd":' },
		},
		{
			type: "content_block_delta",
			index: 1,
			delta: { type: "input_json_delta", partial_json: '"ls"}' },
		},
		{ type: "content_block_stop", index: 1 },
		{
			type: "message_delta",
			delta: { stop_reason: "tool_use" },
			usage: { output_tokens: 7 },
		},
		{ type: "message_stop" },
	];
	const chunks = await anthropicChunks(events);
	assert.deepEqual(chunks, [
		{ type: "block-start", index: 0, blockType: "text" },
		{ type: "text-delta", index: 0, text: "Hel" },
		{ type: "text-delta", index: 0, text: "lo" },
		{ type: "block-end", index: 0, block: { type: "text", text: "Hello" } },
		{ type: "block-start", index: 1, blockType: "tool-call" },
		{
			type: "tool-call-delta",
			index: 1,
			id: "toolu-1",
			name: "bash",
			argumentsDelta: "",
		},
		{
			type: "tool-call-delta",
			index: 1,
			id: "toolu-1",
			name: "bash",
			argumentsDelta: '{"cmd":',
		},
		{
			type: "tool-call-delta",
			index: 1,
			id: "toolu-1",
			name: "bash",
			argumentsDelta: '"ls"}',
		},
		{
			type: "block-end",
			index: 1,
			block: {
				type: "tool-call",
				id: "toolu-1",
				name: "bash",
				arguments: '{"cmd":"ls"}',
			},
		},
		{
			type: "usage",
			usage: { inputTokens: 50, outputTokens: 7, cacheReadTokens: 10 },
		},
		{ type: "finish", reason: { kind: "tool-calls" } },
	]);
});

void test("Anthropic translator: stop reasons and empty completion", async () => {
	const maxed = await anthropicChunks([
		{ type: "message_start", message: { usage: { input_tokens: 5 } } },
		{ type: "content_block_start", index: 0, content_block: { type: "text" } },
		{
			type: "content_block_delta",
			index: 0,
			delta: { type: "text_delta", text: "x" },
		},
		{ type: "content_block_stop", index: 0 },
		{
			type: "message_delta",
			delta: { stop_reason: "max_tokens" },
			usage: { output_tokens: 1 },
		},
		{ type: "message_stop" },
	]);
	assert.deepEqual(maxed.at(-1), {
		type: "finish",
		reason: { kind: "max-tokens" },
	});

	const empty = await anthropicChunks([
		{ type: "message_start", message: { usage: { input_tokens: 5 } } },
		{
			type: "message_delta",
			delta: { stop_reason: "end_turn" },
			usage: { output_tokens: 0 },
		},
		{ type: "message_stop" },
	]);
	assert.deepEqual(empty.at(-1), {
		type: "finish",
		reason: {
			kind: "error",
			failure: {
				message: "model returned a completed response with no content",
				code: "EMPTY_RESPONSE",
			},
		},
	});
	const usageIndex = empty.findIndex((chunk) => chunk.type === "usage");
	assert.ok(
		usageIndex >= 0 && usageIndex < empty.length - 1,
		"usage comes before finish",
	);
});

void test("Anthropic stream: EOF before message_stop is not a successful finish", async () => {
	await assert.rejects(
		anthropicChunks([
			{
				type: "content_block_start",
				index: 0,
				content_block: { type: "text" },
			},
			{ type: "content_block_stop", index: 0 },
			{ type: "message_delta", delta: { stop_reason: "end_turn" } },
		]),
		(error: unknown) =>
			error instanceof LlmError && error.code === "STREAM_CLOSED",
	);
});

void test("Anthropic translator: error event mapping", async () => {
	for (const [type, message, code] of [
		[
			"invalid_request_error",
			"prompt is too long: 300000 tokens",
			"CONTEXT_WINDOW_EXCEEDED",
		],
		["rate_limit_error", "slow down", "RATE_LIMIT"],
		["overloaded_error", "busy", "SERVER"],
		["authentication_error", "bad token", "AUTH"],
	] as const) {
		await assert.rejects(
			anthropicChunks([{ type: "error", error: { type, message } }]),
			(error: unknown) =>
				error instanceof LlmError &&
				error.code === code &&
				error.message === message,
		);
	}
});
