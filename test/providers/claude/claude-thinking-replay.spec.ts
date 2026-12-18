import assert from "node:assert/strict";
import { test } from "node:test";
import { Context } from "@deepseek-ai/cordis";
import type {
	GenerateOptions,
	Message,
	ReplayEnvelope,
	StreamChunk,
	ToolSchema,
} from "@deepseek-ai/dsh-llm";
import {
	BlockAssembler,
	LlmAdapter,
	LlmError,
	LlmRuntime,
	MessageId,
	ToolCallId,
} from "@deepseek-ai/dsh-llm";
import type { ClaudeSession } from "../../../src/auth/session-types.js";
import { accountModelId } from "../../../src/core/account-model-id.js";
import { defined } from "../../../src/core/defined.js";
import { isRecord } from "../../../src/core/is-record.js";
import { ClaudeAdapter } from "../../../src/providers/claude/adapter.js";
import { CLAUDE_API_URL } from "../../../src/providers/claude/constants.js";
import { claudeRequest } from "../../../src/providers/claude/request.js";
import { AccountPreferencesAdapter } from "../../../src/providers/pool/account-preferences.js";
import { PoolAdapter } from "../../../src/providers/pool/adapter.js";
import { poolKey } from "../../../src/providers/pool/family.js";
import { PoolHealthRegistry } from "../../../src/providers/pool/health.js";
import { PoolUsageTracker } from "../../../src/providers/pool/usage.js";
import { ProviderSettingsStore } from "../../../src/settings/provider-settings.js";
import { REDACTED_THINKING_TEXT } from "../../../src/translate/anthropic/digest.js";
import { markMessageCache } from "../../../src/translate/anthropic/messages.js";
import { streamAnthropic } from "../../../src/translate/anthropic/stream.js";
import type { AnthropicStreamEvent } from "../../../src/translate/anthropic/stream-events.js";
import { isRefusedThinkingError } from "../../../src/translate/anthropic/thinking.js";
import type {
	AnthropicMessage,
	ThinkingBinding,
} from "../../../src/translate/anthropic/types.js";
import { resolveImages } from "../../../src/translate/resolved.js";
import { accountHome, fixtureAccounts } from "../../support/accounts.js";
import { adapterDefaults } from "../../support/adapter.js";
import { drain } from "../../support/drain.js";
import { noop } from "../../support/noop.js";
import { requestBody, requestUrl } from "../../support/request-info.js";

const MODEL = "claude-opus-5-5";
const ADAPTIVE = { type: "adaptive", display: "summarized" };
const TOOLS: ToolSchema[] = [
	{
		name: "bash",
		description: "run a command",
		parameters: { type: "object", properties: { cmd: { type: "string" } } },
	},
	{
		name: "read",
		description: "read a file",
		parameters: { type: "object", properties: { path: { type: "string" } } },
	},
];

/**
 * 会話の 1 ステップと、送信時に使ったシステムプロンプトおよびツール
 */
interface Shape {
	system?: string;
	tools?: ToolSchema[];
	model?: string;
	provider?: string;
	cacheTtl?: "5m" | "1h";
	deferToolPatterns?: readonly string[];
}

function options(messages: Message[], shape: Shape = {}): GenerateOptions {
	return {
		provider: shape.provider ?? "claude",
		model: shape.model ?? MODEL,
		messages,
		system: shape.system ?? "You are a coding agent.",
		tools: shape.tools ?? TOOLS,
	};
}

/**
 * この会話履歴からプラグインが送るリクエストと、その対応情報
 */
async function build(
	messages: Message[],
	shape: Shape = {},
	replayThinking = true,
) {
	return claudeRequest(
		options(messages, shape),
		await resolveImages(messages, undefined, new AbortController().signal),
		32_000,
		ADAPTIVE,
		undefined,
		shape.cacheTtl ?? "5m",
		replayThinking,
		shape.deferToolPatterns ?? [],
	);
}

let signatureCounter = 0;

/**
 * 応答 1 件の SSE イベント
 *
 * 署名付きの思考ブロックは任意で、その後にテキストかツール呼び出しが続く
 */
function responseEvents(opts: {
	thinking?: string[];
	text?: string;
	tool?: { id: string; input: string };
	redacted?: string;
}): {
	events: AnthropicStreamEvent[];
	signatures: string[];
} {
	const events: AnthropicStreamEvent[] = [
		{ type: "message_start", message: { usage: { input_tokens: 10 } } },
	];
	const signatures: string[] = [];
	let index = 0;
	if (opts.redacted !== undefined) {
		events.push({
			type: "content_block_start",
			index,
			content_block: { type: "redacted_thinking", data: opts.redacted },
		});
		events.push({ type: "content_block_stop", index: index++ });
	}
	for (const thought of opts.thinking ?? []) {
		const signature = `sig-${++signatureCounter}-${"x".repeat(8)}`;
		signatures.push(signature);
		events.push({
			type: "content_block_start",
			index,
			content_block: { type: "thinking", thinking: "", signature: "" },
		});
		events.push({
			type: "content_block_delta",
			index,
			delta: { type: "thinking_delta", thinking: thought.slice(0, 3) },
		});
		events.push({
			type: "content_block_delta",
			index,
			delta: { type: "thinking_delta", thinking: thought.slice(3) },
		});
		events.push({
			type: "content_block_delta",
			index,
			delta: { type: "signature_delta", signature: signature.slice(0, 4) },
		});
		events.push({
			type: "content_block_delta",
			index,
			delta: { type: "signature_delta", signature: signature.slice(4) },
		});
		events.push({ type: "content_block_stop", index: index++ });
	}
	if (opts.text !== undefined) {
		events.push({
			type: "content_block_start",
			index,
			content_block: { type: "text" },
		});
		events.push({
			type: "content_block_delta",
			index,
			delta: { type: "text_delta", text: opts.text },
		});
		events.push({ type: "content_block_stop", index: index++ });
	}
	if (opts.tool !== undefined) {
		events.push({
			type: "content_block_start",
			index,
			content_block: { type: "tool_use", id: opts.tool.id, name: "bash" },
		});
		events.push({
			type: "content_block_delta",
			index,
			delta: { type: "input_json_delta", partial_json: opts.tool.input },
		});
		events.push({ type: "content_block_stop", index: index++ });
	}
	events.push({
		type: "message_delta",
		delta: { stop_reason: opts.tool === undefined ? "end_turn" : "tool_use" },
		usage: { output_tokens: 5 },
	});
	events.push({ type: "message_stop" });
	return { events, signatures };
}

function responseStream(
	events: AnthropicStreamEvent[],
	binding: ThinkingBinding,
) {
	const stream = new Blob(
		events.map((event) => `data: ${JSON.stringify(event)}\n\n`),
	).stream();
	return streamAnthropic(stream, noop, binding);
}

/**
 * アダプターと同じように応答をストリームで処理し、Harness と同じ方法で保存する
 */
async function respond(
	binding: ThinkingBinding,
	events: AnthropicStreamEvent[],
	model = MODEL,
): Promise<Message> {
	const assembler = new BlockAssembler();
	for await (const chunk of responseStream(events, binding)) {
		assembler.push(chunk);
	}
	const replayState = assembler.replayState;
	return {
		id: MessageId(`a-${Math.random()}`),
		role: "assistant",
		content: assembler.blocks(),
		source: {
			kind: "model",
			provider: "claude",
			model,
			...(replayState === undefined
				? {}
				: { replayState: structuredClone(replayState) }),
		},
	};
}

function user(text: string): Message {
	return {
		id: MessageId(`u-${Math.random()}`),
		role: "user",
		content: [{ type: "text", text }],
		source: { kind: "user" },
	};
}

function toolResult(callId: string, text: string): Message {
	return {
		id: MessageId(`t-${Math.random()}`),
		role: "tool",
		content: [{ type: "text", text }],
		toolCallId: ToolCallId(callId),
		source: { kind: "tool", callId: ToolCallId(callId) },
	};
}

function wireOf(body: Record<string, unknown>): AnthropicMessage[] {
	return body.messages as AnthropicMessage[];
}

/**
 * リクエストで再送する思考ブロックの署名または伏せられたペイロードを、送信順に並べた一覧
 */
function sentThinking(body: Record<string, unknown>): string[] {
	return wireOf(body)
		.flatMap((message) => message.content)
		.filter(
			(block) =>
				block.type === "thinking" || block.type === "redacted_thinking",
		)
		.map((block) =>
			String(block.type === "thinking" ? block.signature : block.data),
		);
}

/**
 * 会話履歴に追記するツールループで実際のリクエスト組み立て処理を使い、各ステップの応答をそのリクエストとの対応情報付きで生成する
 * @returns 会話履歴、各ステップの署名、最後のリクエスト
 */
async function toolLoop(steps: number, shape: Shape = {}) {
	const history: Message[] = [user("fix the failing test")];
	const signatures: string[][] = [];
	let request = await build(history, shape);
	for (let step = 0; step < steps; step++) {
		const { events, signatures: produced } = responseEvents({
			thinking: [`step ${step}: I will run check ${step}`],
			text: `Running check ${step}.`,
			tool: { id: `toolu_${step}`, input: `{"cmd":"check ${step}"}` },
		});
		signatures.push(produced);
		history.push(
			await respond(request.binding, events, shape.model ?? MODEL),
			toolResult(`toolu_${step}`, `ok ${step}`),
		);
		request = await build(history, shape);
	}
	return { history, signatures, request };
}

void test("translator: a signed thinking block keeps its signature and the request binding in the envelope", async () => {
	const binding: ThinkingBinding = { prefix: "p", prev: null };
	const { events, signatures } = responseEvents({
		thinking: ["I should list the files first."],
		text: "Listing.",
		tool: { id: "toolu_1", input: '{"cmd":"ls"}' },
	});
	const all = await Array.fromAsync(responseStream(events, binding));
	assert.deepEqual(all[0], {
		type: "block-start",
		index: 0,
		blockType: "reasoning",
	});
	assert.equal(
		all.some(
			(chunk) =>
				chunk.type !== "finish" &&
				JSON.stringify(chunk).includes(
					defined(signatures[0], "signatures[0] is missing"),
				),
		),
		false,
	);
	const finish = all.at(-1);
	assert.equal(finish?.type, "finish");
	const envelope = finish?.type === "finish" ? finish.replayState : undefined;
	assert.deepEqual(envelope?.blocks, [{ signature: signatures[0] }, {}, {}]);
	const response = envelope?.response;
	assert.ok(isRecord(response));
	assert.equal(response.kind, "anthropic");
	assert.equal(response.version, 2);
	assert.equal(response.prefix, "p");
	assert.equal(response.prev, null);
	assert.equal(typeof response.content, "string");
});

void test("translator: a response without signed thinking carries no envelope, as before", async () => {
	const chunks = await Array.fromAsync(
		responseStream(responseEvents({ text: "hi" }).events, {
			prefix: "p",
			prev: null,
		}),
	);
	assert.deepEqual(chunks.at(-1), { type: "finish", reason: { kind: "stop" } });
});

void test("translator: redacted_thinking keeps its payload and shows a placeholder", async () => {
	const { events } = responseEvents({ redacted: "ENCRYPTED", text: "done" });
	const chunks = await Array.fromAsync(
		responseStream(events, { prefix: "p", prev: null }),
	);
	const reasoning = chunks.find(
		(chunk) => chunk.type === "block-end" && chunk.block.type === "reasoning",
	);
	assert.deepEqual(
		reasoning?.type === "block-end" ? reasoning.block : undefined,
		{ type: "reasoning", text: REDACTED_THINKING_TEXT },
	);
	const finish = chunks.at(-1);
	assert.deepEqual(
		finish?.type === "finish" ? finish.replayState?.blocks : undefined,
		[{ redactedData: "ENCRYPTED" }, {}],
	);
});

void test("translator: thinking and signature fragments extend the initial block values", async () => {
	const answer = await respond({ prefix: "p", prev: null }, [
		{
			type: "content_block_start",
			index: 0,
			content_block: { type: "thinking", thinking: "first", signature: "sig-" },
		},
		{
			type: "content_block_delta",
			index: 0,
			delta: { type: "thinking_delta", thinking: " step" },
		},
		{
			type: "content_block_delta",
			index: 0,
			delta: { type: "signature_delta", signature: "part" },
		},
		{ type: "content_block_stop", index: 0 },
		{ type: "message_stop" },
	]);
	assert.deepEqual(answer.content, [{ type: "reasoning", text: "first step" }]);
	assert.ok(answer.source?.kind === "model");
	assert.ok(isRecord(answer.source.replayState));
	assert.deepEqual(answer.source.replayState.blocks, [
		{ signature: "sig-part" },
	]);
});

void test("translator: a thinking block closed by message_stop still records its signature", async () => {
	const { events, signatures } = responseEvents({
		thinking: ["late"],
		text: "x",
	});
	const withoutStop = events.filter(
		(event, position) =>
			!(
				event.type === "content_block_stop" &&
				events[position - 1]?.delta?.type === "signature_delta"
			),
	);
	const finish = (
		await Array.fromAsync(
			responseStream(withoutStop, { prefix: "p", prev: null }),
		)
	).at(-1);
	const blocks =
		finish?.type === "finish" ? finish.replayState?.blocks : undefined;
	assert.ok(
		blocks?.some(
			(entry) => (entry as { signature?: string }).signature === signatures[0],
		),
	);
});

void test("append-only tool loop: every step replays the whole unbroken run of signed thinking, in place", async () => {
	const { signatures, request, history } = await toolLoop(4);
	assert.deepEqual(sentThinking(request.body), signatures.flat());
	assert.equal(request.replayedThinking, 4);
	const assistant = defined(
		wireOf(request.body)[1],
		"wireOf(request.body)[1] is missing",
	);
	assert.deepEqual(
		assistant.content.map((block) => block.type),
		["thinking", "text", "tool_use"],
	);
	assert.deepEqual(assistant.content[0], {
		type: "thinking",
		thinking: "step 0: I will run check 0",
		signature: signatures[0]?.[0],
	});
	history.push(user("now also update the docs"));
	assert.deepEqual(
		sentThinking((await build(history)).body),
		signatures.flat(),
	);
});

void test("cache marks never change what is replayed (they are not part of the prefix)", async () => {
	const { history, signatures } = await toolLoop(3);
	const fiveMinutes = await build(history);
	const oneHour = await build(history, { cacheTtl: "1h" });
	assert.deepEqual(sentThinking(fiveMinutes.body), signatures.flat());
	assert.deepEqual(sentThinking(oneHour.body), signatures.flat());
});

void test("reordering tools does not invalidate thinking (the API compares tools as a set)", async () => {
	const { history, signatures } = await toolLoop(2);
	assert.deepEqual(
		sentThinking((await build(history, { tools: [...TOOLS].reverse() })).body),
		signatures.flat(),
	);
});

void test("a changed system prompt drops all replayed thinking but keeps the history", async () => {
	const { history } = await toolLoop(3);
	const request = await build(history, {
		system: "You are a careful coding agent.",
	});
	assert.deepEqual(sentThinking(request.body), []);
	assert.equal(request.replayedThinking, 0);
	const blocks = wireOf(request.body).flatMap((message) => message.content);
	assert.equal(
		blocks.filter((block) => block.type === "tool_use").length,
		3,
		"tool calls still replay",
	);
	assert.equal(
		blocks.filter((block) => block.type === "tool_result").length,
		3,
		"tool results still replay",
	);
});

void test("adding, removing or editing a tool drops all replayed thinking", async () => {
	const { history } = await toolLoop(2);
	const added = [
		...TOOLS,
		{
			name: "write",
			description: "write a file",
			parameters: { type: "object" },
		},
	];
	const edited = TOOLS.map((tool) =>
		tool.name === "bash"
			? { ...tool, description: "run a shell command" }
			: tool,
	);
	const schema = TOOLS.map((tool) =>
		tool.name === "read"
			? {
					...tool,
					parameters: {
						type: "object",
						properties: { file: { type: "string" } },
					},
				}
			: tool,
	);
	for (const tools of [added, TOOLS.slice(1), edited, schema]) {
		assert.deepEqual(sentThinking((await build(history, { tools })).body), []);
	}
});

void test("replacing an earlier user message drops every thinking block after it", async () => {
	const { history } = await toolLoop(3);
	const changed = structuredClone(history);
	changed[0] = user("replacement summary");
	assert.deepEqual(sentThinking((await build(changed)).body), []);
});

void test("the reviewer reproduction: an edited first message no longer carries the old signature", async () => {
	const first = await build([user("original prompt")]);
	const assistant = await respond(
		first.binding,
		responseEvents({ thinking: ["summary"], text: "answer" }).events,
	);
	const history = [user("original prompt"), assistant];
	const body = (await build(history)).body;
	assert.equal(sentThinking(body).length, 1, "unchanged history replays");
	const changed = structuredClone(history);
	const [firstChanged] = changed;
	assert.ok(firstChanged);
	(firstChanged.content[0] as { text: string }).text = "replacement summary";
	const edited = (await build(changed)).body;
	assert.deepEqual(sentThinking(edited), []);
});

void test("a shortened earlier tool result (pruning) keeps the thinking before it and drops the thinking after it", async () => {
	const { history, signatures } = await toolLoop(4);
	const pruned = structuredClone(history);
	pruned[4] = toolResult("toolu_1", "ok [... tool result middle pruned ...]");
	assert.deepEqual(sentThinking((await build(pruned)).body), [
		signatures[0]?.[0],
		signatures[1]?.[0],
	]);
});

void test("compaction: a rewritten head drops the thinking of the retained tail", async () => {
	const { history } = await toolLoop(4);
	const compacted: Message[] = [
		user("<compacted-summary>ran checks 0-2</compacted-summary>"),
		...history.slice(7),
	];
	assert.deepEqual(sentThinking((await build(compacted)).body), []);
	const request = await build(compacted);
	const { events, signatures } = responseEvents({
		thinking: ["after compaction"],
		text: "Continuing.",
		tool: { id: "toolu_9", input: "{}" },
	});
	compacted.push(
		await respond(request.binding, events),
		toolResult("toolu_9", "ok"),
	);
	assert.deepEqual(sentThinking((await build(compacted)).body), signatures);
});

void test("a stored response whose own content changed is not replayed", async () => {
	const { history, signatures } = await toolLoop(3);
	const edited = structuredClone(history);
	const content = edited[5]?.content as { type: string; text?: string }[];
	const text = defined(
		content.find((block) => block.type === "text"),
		"text block is missing",
	);
	text.text = "Running something else.";
	assert.deepEqual(sentThinking((await build(edited)).body), [
		signatures[0]?.[0],
		signatures[1]?.[0],
	]);
});

void test("an unsigned block ends the run: only the blocks after it are replayed", async () => {
	const { history, signatures } = await toolLoop(4);
	const gapped = structuredClone(history);
	const source = gapped[3]?.source as { replayState?: unknown };
	delete source.replayState;
	assert.deepEqual(sentThinking((await build(gapped)).body), [
		signatures[2]?.[0],
		signatures[3]?.[0],
	]);
});

void test("new thinking produced while an old block was left out is never followed by that old block again", async () => {
	const { history, signatures } = await toolLoop(2);
	const withoutNewest = structuredClone(history);
	const kept = withoutNewest[3]?.source as { replayState?: unknown };
	const savedState = kept.replayState;
	delete kept.replayState;
	const request = await build(withoutNewest);
	assert.deepEqual(sentThinking(request.body), [signatures[0]?.[0]]);
	const { events, signatures: fresh } = responseEvents({
		thinking: ["step 2 after a gap"],
		text: "Next.",
		tool: { id: "toolu_2", input: "{}" },
	});
	withoutNewest.push(
		await respond(request.binding, events),
		toolResult("toolu_2", "ok"),
	);
	kept.replayState = savedState;
	const restored = sentThinking((await build(withoutNewest)).body);
	assert.deepEqual(
		restored,
		[signatures[0]?.[0], fresh[0]],
		"step 1 stays out; step 2 follows step 0",
	);
});

void test("several thinking blocks in one response replay together, in order", async () => {
	const request = await build([user("q")]);
	const { events, signatures } = responseEvents({
		thinking: ["first thought", "second thought"],
		text: "Done.",
		tool: { id: "toolu_1", input: "{}" },
	});
	const history = [
		user("q"),
		await respond(request.binding, events),
		toolResult("toolu_1", "ok"),
	];
	assert.deepEqual(sentThinking((await build(history)).body), signatures);
});

void test("redacted thinking goes back verbatim and takes part in the run", async () => {
	const request = await build([user("q")]);
	const { events } = responseEvents({
		redacted: "ENCRYPTED",
		text: "Done.",
		tool: { id: "toolu_9", input: "{}" },
	});
	const history = [
		user("q"),
		await respond(request.binding, events),
		toolResult("toolu_9", "ok"),
	];
	const body = (await build(history)).body;
	assert.deepEqual(wireOf(body)[1]?.content[0], {
		type: "redacted_thinking",
		data: "ENCRYPTED",
	});
	assert.deepEqual(
		sentThinking((await build(history, { system: "changed" })).body),
		[],
	);
});

void test("thinking from another model or route is never sent", async () => {
	const { history } = await toolLoop(2);
	for (const shape of [
		{ model: "claude-sonnet-5-5" },
		{ provider: "antigravity" },
	] satisfies Shape[]) {
		const body = (await build(history, shape)).body;
		assert.deepEqual(sentThinking(body), [], JSON.stringify(shape));
		assert.ok(
			wireOf(body)
				.flatMap((message) => message.content)
				.some((block) => block.type === "tool_use"),
		);
	}
});

void test("history from earlier builds (no binding) and foreign envelopes replay nothing", async () => {
	const legacy: Message = {
		id: MessageId("legacy"),
		role: "assistant",
		content: [
			{ type: "reasoning", text: "old" },
			{ type: "text", text: "answer" },
		],
		source: {
			kind: "model",
			provider: "claude",
			model: MODEL,
			replayState: {
				response: { kind: "anthropic", version: 1 },
				blocks: [{ signature: "s" }, {}],
			},
		},
	};
	const foreign: Message = {
		...legacy,
		id: MessageId("foreign"),
		source: {
			kind: "model",
			provider: "claude",
			model: MODEL,
			replayState: {
				response: { kind: "antigravity", version: 1 },
				blocks: [{ signature: "s" }, {}],
			},
		},
	};
	const misaligned: Message = {
		...legacy,
		id: MessageId("misaligned"),
		source: {
			kind: "model",
			provider: "claude",
			model: MODEL,
			replayState: {
				response: { kind: "anthropic", version: 2, prefix: "x", prev: null },
				blocks: [{ signature: "s" }],
			},
		},
	};
	for (const message of [legacy, foreign, misaligned]) {
		assert.deepEqual(
			sentThinking((await build([user("q"), message, user("more")])).body),
			[],
		);
	}
});

void test("after a refused replay, the response records the reset and older thinking is never resent", async () => {
	const { history, signatures, request } = await toolLoop(3);
	assert.deepEqual(sentThinking(request.body), signatures.flat());
	const fallback = await build(history, {}, false);
	assert.deepEqual(sentThinking(fallback.body), []);
	assert.equal(fallback.replayedThinking, 0);
	assert.equal(fallback.binding.prev, null);
	assert.equal(fallback.binding.reset, true);
	const { events, signatures: fresh } = responseEvents({
		thinking: ["after the refusal"],
		text: "Next.",
		tool: { id: "toolu_7", input: "{}" },
	});
	history.push(
		await respond(fallback.binding, events),
		toolResult("toolu_7", "ok"),
	);
	assert.deepEqual(sentThinking((await build(history)).body), fresh);
	assert.equal(signatures.length, 3);
	const quiet = await toolLoop(2);
	const quietFallback = await build(quiet.history, {}, false);
	quiet.history.push(
		await respond(
			quietFallback.binding,
			responseEvents({ text: "plain" }).events,
		),
	);
	const quietSource = quiet.history.at(-1)?.source;
	assert.ok(quietSource);
	assert.ok(
		quietSource.kind === "model" && quietSource.replayState !== undefined,
		"the reset is recorded",
	);
	assert.deepEqual(sentThinking((await build(quiet.history)).body), []);
});

void test("Fast and thinking fallbacks compose in both orders without affecting other accounts or auxiliary calls", async (t) => {
	const session: ClaudeSession = {
		accessToken: "at",
		refreshToken: "rt",
		expiresAt: Date.now() + 3600000,
		scopes: "scope",
	};
	const adapter = new ClaudeAdapter({
		...adapterDefaults,
		models: [{ id: MODEL }],
		streamIdleTimeoutMs: 1000,
		tokens: fixtureAccounts("claude", { a: session, b: session, c: session }),
		discovery: false,
		resolveCliVersion: async () => "2.1.999",
		speedFor: () => true,
	});
	const replayRefusal = () =>
		new Response("Invalid `signature` in `thinking` block", { status: 400 });
	const fastRefusal = () =>
		new Response(
			' {"error":{"type":"credits_required","message":"No usage credits"}}',
			{ status: 402 },
		);
	const events = responseEvents({ text: "OK" }).events;
	const success = () =>
		new Response(events.map((e) => `data: ${JSON.stringify(e)}\n\n`).join(""));
	const unrelated = () =>
		new Response("max_tokens: too large", { status: 400 });
	const replies = [
		fastRefusal,
		replayRefusal,
		success,
		success,
		success,
		replayRefusal,
		fastRefusal,
		success,
		success,
		success,
		unrelated,
	];
	const sent: { fast: unknown; beta: boolean; thinking: boolean }[] = [];
	t.mock.method(
		globalThis,
		"fetch",
		async (input: RequestInfo | URL, init?: RequestInit) => {
			assert.equal(requestUrl(input), CLAUDE_API_URL);
			const body: unknown = JSON.parse(requestBody(init));
			assert.ok(isRecord(body));
			sent.push({
				fast: body.speed,
				beta:
					new Headers(init?.headers)
						.get("anthropic-beta")
						?.split(",")
						.includes("fast-mode-2026-02-01") ?? false,
				thinking: sentThinking(body).length > 0,
			});
			return defined(replies.shift(), "unexpected Claude request")();
		},
	);
	const { history } = await toolLoop(1);
	const base = {
		...options(history),
		sessionId: "session" as NonNullable<GenerateOptions["sessionId"]>,
	};
	await drain(adapter.streamAccount(base, "a"));
	await drain(adapter.streamAccount(base, "a"));
	await drain(
		adapter.streamAccount(
			{
				...base,
				model: "claude-opus-5-5-20260901",
				messages: [user("snapshot")],
			},
			"a",
		),
	);
	await drain(adapter.streamAccount(base, "b"));
	const auxiliary = { ...base, purpose: "compaction" };
	await drain(adapter.streamAccount(auxiliary as GenerateOptions, "c"));
	await drain(
		adapter.streamAccount(
			{ ...base, model: "claude-sonnet-5-5", messages: [user("plain")] },
			"c",
		),
	);
	await assert.rejects(
		() => drain(adapter.streamAccount(base, "c")),
		/max_tokens: too large/,
	);
	assert.deepEqual(sent, [
		{ fast: "fast", beta: true, thinking: true },
		{ fast: undefined, beta: false, thinking: true },
		{ fast: undefined, beta: false, thinking: false },
		{ fast: undefined, beta: false, thinking: true },
		{ fast: "fast", beta: true, thinking: false },
		{ fast: "fast", beta: true, thinking: true },
		{ fast: "fast", beta: true, thinking: false },
		{ fast: undefined, beta: false, thinking: false },
		{ fast: undefined, beta: false, thinking: true },
		{ fast: undefined, beta: false, thinking: false },
		{ fast: "fast", beta: true, thinking: true },
	]);
});

void test("isRefusedThinkingError recognises signature and prefix refusals only", () => {
	const refusal = (message: string, status = 400) =>
		new LlmError(message, `HTTP_${status}`, { status });
	assert.equal(
		isRefusedThinkingError(
			refusal(
				'claude API error (HTTP 400): {"type":"error","error":{"type":"invalid_request_error","message":"messages.1.content.0: Invalid `signature` in `thinking` block"}}',
			),
		),
		true,
	);
	assert.equal(
		isRefusedThinkingError(
			refusal(
				"claude API error (HTTP 400): messages.3.content.0: Invalid `signature` in `thinking` block. The block is bound to a different conversation.",
			),
		),
		true,
	);
	assert.equal(
		isRefusedThinkingError(
			refusal(
				"claude API error (HTTP 400): messages.1.content.0: Invalid `data` in `redacted_thinking` block",
			),
		),
		true,
	);
	assert.equal(
		isRefusedThinkingError(
			refusal("claude API error (HTTP 400): prompt is too long"),
		),
		false,
	);
	assert.equal(
		isRefusedThinkingError(
			refusal("Invalid `signature` in `thinking` block", 500),
		),
		false,
	);
});

void test("block_binding drop_block rides only on adaptive thinking for models that run the prefix check", async () => {
	const messages = [user("hello")];
	for (const model of [MODEL, "claude-fable-5-1", "claude-opus-6"]) {
		const { body } = await build(messages, { model });
		assert.deepEqual(
			body.thinking,
			{
				...ADAPTIVE,
				block_binding: { prefix_mismatch_behavior: "drop_block" },
			},
			model,
		);
	}
	for (const model of [
		"claude-opus-5",
		"claude-sonnet-5",
		"claude-opus-5-20251001",
		"claude-opus-4-8",
		"claude-sonnet-4-6",
		"claude-haiku-4-5-20251001",
		"unknown",
	]) {
		const { body } = await build(messages, { model });
		assert.deepEqual(body.thinking, ADAPTIVE, model);
	}
	const enabled = {
		type: "enabled",
		budget_tokens: 2048,
		display: "summarized",
	};
	const resolved = await resolveImages(
		messages,
		undefined,
		new AbortController().signal,
	);
	assert.deepEqual(
		claudeRequest(
			options(messages),
			resolved,
			32_000,
			enabled,
			undefined,
			"5m",
			true,
			[],
		).body.thinking,
		enabled,
	);
	assert.equal(
		"thinking" in
			claudeRequest(
				options(messages),
				resolved,
				32_000,
				undefined,
				undefined,
				"5m",
				true,
				[],
			).body,
		false,
	);
});

void test("cache marks never land on a thinking block", () => {
	const messages: AnthropicMessage[] = [
		{ role: "user", content: [{ type: "text", text: "q" }] },
		{
			role: "assistant",
			content: [
				{ type: "thinking", thinking: "t", signature: "s" },
				{ type: "redacted_thinking", data: "d" },
			],
		},
	];
	markMessageCache(messages, "5m");
	assert.equal(
		messages[1]?.content.some((block) => block.cache_control !== undefined),
		false,
	);
	assert.deepEqual(messages[0]?.content[0]?.cache_control, {
		type: "ephemeral",
	});
	const long: AnthropicMessage[] = [];
	for (let step = 0; step < 30; step++) {
		long.push({
			role: "assistant",
			content: [
				{ type: "thinking", thinking: `t${step}`, signature: `s${step}` },
				{ type: "tool_use", id: `toolu_${step}`, name: "bash", input: {} },
			],
		});
		long.push({
			role: "user",
			content: [
				{ type: "tool_result", tool_use_id: `toolu_${step}`, content: "ok" },
			],
		});
	}
	markMessageCache(long, "5m");
	const marked = long
		.flatMap((message) => message.content)
		.filter((block) => block.cache_control !== undefined);
	assert.equal(marked.length, 3);
	assert.equal(
		marked.some(
			(block) =>
				block.type === "thinking" || block.type === "redacted_thinking",
		),
		false,
	);
});

for (const mode of ["independent", "pool"] as const) {
	void test(`${mode} route: signed thinking round-trips to the same account, model and prefix only`, async () => {
		accountHome();
		let wire: AnthropicMessage[] = [];
		let produced: string[] = [];

		class Raw extends LlmAdapter {
			listOwnModels = async (provider: string) => [
				{ provider, id: MODEL, name: MODEL },
			];
			resolveOwnModel = async (provider: string, id: string) => ({
				provider,
				id,
				name: id,
			});

			clearAccountCatalog = noop;

			stream(): AsyncIterable<StreamChunk> {
				throw new Error("use account seam");
			}

			async *streamAccount(
				request: GenerateOptions,
				account: string,
			): AsyncIterable<StreamChunk> {
				const built = claudeRequest(
					request,
					await resolveImages(
						request.messages,
						undefined,
						new AbortController().signal,
					),
					32_000,
					ADAPTIVE,
					undefined,
					"5m",
					true,
					[],
				);
				wire = built.body.messages as AnthropicMessage[];
				const { events, signatures } = responseEvents({
					thinking: [`thought of ${account}`],
					text: "Listing.",
					tool: { id: `toolu_${account}`, input: '{"cmd":"ls"}' },
				});
				produced = signatures;
				yield* responseStream(events, built.binding);
			}
		}

		const raw = new Raw();
		const settings = new ProviderSettingsStore();
		await settings.set("claude", {
			accounts: {
				a: { independentEntry: true },
				b: { independentEntry: true },
			},
		});
		let member = "a";
		const pool = new PoolAdapter({
			onRequestEnd: noop,
			adapters: { claude: raw },
			health: new PoolHealthRegistry(),
			usage: new PoolUsageTracker(() => undefined),
			strategy: "priority",
			switchMargin: 2,
			defaultAccount: async () => "a",
			resolveAccount: async (_provider, account) => account,
			families: async () =>
				new Map([
					[
						poolKey("claude", "tier"),
						{
							members: [{ provider: "claude", account: member, model: MODEL }],
						},
					],
				]),
			tiers: {},
			onWarn: noop,
		});
		const route = new AccountPreferencesAdapter({
			onRequestEnd: noop,
			enabled: () => true,
			provider: "claude",
			adapter: raw,
			settings,
			accounts: async () => ["a", "b"].map((key) => ({ key, label: key })),
			pool: () => (mode === "pool" ? pool : undefined),
		});
		const llm = new LlmRuntime(new Context());
		const dispose = llm.registerAdapter(["claude"], route);
		const selected = mode === "pool" ? "tier" : accountModelId("a", MODEL);
		const thinkingSent = () =>
			wire
				.flatMap((message) => message.content)
				.filter((block) => block.type === "thinking")
				.map((block) => block.signature);
		try {
			const content: Message["content"][number][] = [];
			let replayState: ReplayEnvelope | undefined;
			for await (const chunk of llm.stream({
				provider: "claude",
				model: selected,
				messages: [user("list")],
				system: "sys",
				tools: TOOLS,
			})) {
				if (chunk.type === "block-end") {
					content.push(chunk.block);
				}
				if (chunk.type === "finish") {
					replayState = chunk.replayState;
				}
			}
			assert.ok(replayState, "the finish chunk carries the thinking envelope");
			const firstSignature = produced[0];
			const history: Message[] = [
				user("list"),
				{
					role: "assistant",
					id: MessageId("signed"),
					source: {
						kind: "model",
						provider: "claude",
						model: selected,
						replayState: structuredClone(replayState),
					},
					content,
				},
				toolResult("toolu_a", "a.py"),
			];
			for await (const _ of llm.stream({
				provider: "claude",
				model: selected,
				messages: history,
				system: "sys",
				tools: TOOLS,
			})) {
				/* drain */
			}
			assert.deepEqual(
				thinkingSent(),
				[firstSignature],
				"same account, model and prefix: replayed",
			);

			for await (const _ of llm.stream({
				provider: "claude",
				model: selected,
				messages: history,
				system: "changed sys",
				tools: TOOLS,
			})) {
				/* drain */
			}
			assert.deepEqual(
				thinkingSent(),
				[],
				"changed system prompt: not replayed",
			);

			member = "b";
			pool.invalidate();
			const next = mode === "pool" ? "tier" : accountModelId("b", MODEL);
			for await (const _ of llm.stream({
				provider: "claude",
				model: next,
				messages: history,
				system: "sys",
				tools: TOOLS,
			})) {
				/* drain */
			}
			assert.deepEqual(
				thinkingSent(),
				[],
				"another account must not receive this signature",
			);
			assert.ok(
				wire
					.flatMap((message) => message.content)
					.some((block) => block.type === "tool_use"),
				"the rest of the turn still replays",
			);
		} finally {
			dispose();
		}
	});
}

void test("dropping a thinking-only assistant message omits empty content and keeps role alternation valid", async () => {
	const first = await build([user("first question")]);
	const thinkingOnly = await respond(
		first.binding,
		responseEvents({ thinking: ["ran out of tokens before answering"] }).events,
	);
	const history: Message[] = [
		user("first question"),
		thinkingOnly,
		user("try again"),
	];
	const changed = await build(history, { system: "changed system prompt" });
	assert.deepEqual(sentThinking(changed.body), []);
	const wire = wireOf(changed.body);
	assert.equal(
		wire.some((message) => message.content.length === 0),
		false,
	);
	assert.equal(wire.length, 1);
	assert.equal(wire[0]?.role, "user");
	assert.equal(wire[0]?.content.length, 2);
	const { events, signatures } = responseEvents({
		thinking: ["fresh reasoning"],
		text: "Answer.",
	});
	history.push(await respond(changed.binding, events), user("follow-up"));
	assert.deepEqual(
		sentThinking(
			(await build(history, { system: "changed system prompt" })).body,
		),
		signatures,
	);
});

void test("deferred tools and thinking replay compose cleanly", async () => {
	const deferredTools: ToolSchema[] = [
		...TOOLS,
		{
			name: "mcp__docs__search",
			description: "search docs",
			parameters: { type: "object" },
		},
	];
	const shape = { tools: deferredTools, deferToolPatterns: ["mcp__*"] };
	const first = await build([user("check docs")], shape);
	assert.equal(
		(first.body.tools as Record<string, unknown>[]).some(
			(tool) => tool.defer_loading === true,
		),
		true,
	);
	const { events, signatures } = responseEvents({
		thinking: ["use docs tool"],
		text: "Searching.",
		tool: { id: "toolu_1", input: "{}" },
	});
	const history = [
		user("check docs"),
		await respond(first.binding, events),
		toolResult("toolu_1", "found"),
	];
	const same = await build(history, shape);
	assert.deepEqual(sentThinking(same.body), signatures);
	const changed = await build(history, { tools: deferredTools });
	assert.deepEqual(sentThinking(changed.body), []);
});
