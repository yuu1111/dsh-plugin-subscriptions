/**
 * Claude に送るツール呼び出し ID の検証
 *
 * セッションの途中でプロバイダーを切り替えると、
 * 別の経路で生成した呼び出しが Claude のリクエストに含まれる
 *
 * OpenAI Codex が記録する
 * `call_…|fc_…` 形式の ID は Messages API に拒否される
 * （HTTP 400、"tool_use.id: String should match pattern '^[a-zA-Z0-9_-]+$'"）
 * リクエストを組み立てる際は、受理可能な形式に直して ID の衝突を避け、
 * `tool_result` と `tool_use` の対応を保つ
 *
 * 有効な ID は変更せず、変換した ID も
 * 毎回同じ形式で送信し、キャッシュ済みの接頭部と Claude の思考ブロックの再送を維持する
 * ネットワークは使わない
 */

import assert from "node:assert/strict";
import { test } from "node:test";
import type { GenerateOptions, ToolSchema } from "@deepseek-ai/dsh-llm";
import { BlockAssembler } from "@deepseek-ai/dsh-llm";
import { ToolCallId } from "../../../src/core/compat.js";
import { claudeRequest } from "../../../src/providers/claude/request.js";
import { toAnthropicMessages } from "../../../src/translate/anthropic-messages.js";
import { AnthropicStreamTranslator } from "../../../src/translate/anthropic-stream.js";
import type { AnthropicStreamEvent } from "../../../src/translate/anthropic-stream-events.js";
import type {
	AnthropicMessage,
	ThinkingBinding,
} from "../../../src/translate/anthropic-types.js";
import type {
	TranslatableBlock,
	TranslatableMessage,
} from "../../../src/translate/resolved.js";

/** Messages API の 400 応答が示す、`tool_use.id` と `tool_result.tool_use_id` に使える形式 */
const ACCEPTED_ID = /^[a-zA-Z0-9_-]+$/;
const MODEL = "claude-opus-5-5";
const ADAPTIVE = { type: "adaptive", display: "summarized" };
const TOOLS: ToolSchema[] = [
	{
		name: "bash",
		description: "run a command",
		parameters: { type: "object", properties: { cmd: { type: "string" } } },
	},
];
const CODEX = {
	kind: "model" as const,
	provider: "openai-codex",
	model: "gpt-6.1-sol",
};

/**
 * OpenAI Codex が記録する形式の ID
 *
 * `call_<32>|fc_<50>` の 91 文字
 */
function codexCallId(n: number): string {
	return `call_${`Ab${n}`.padEnd(32, "x")}|fc_${`68ac${n}`.padEnd(50, "0")}`;
}

function user(text: string): TranslatableMessage {
	return {
		role: "user",
		content: [{ type: "text", text }],
		source: { kind: "user" },
	};
}

function codexTurn(content: TranslatableBlock[]): TranslatableMessage {
	return { role: "assistant", content, source: CODEX };
}

function call(id: string, args = '{"cmd":"ls"}'): TranslatableBlock {
	return {
		type: "tool-call",
		id: ToolCallId(id),
		name: "bash",
		arguments: args,
	};
}

/**
 * 現在の DSH が保存する形式のツール結果
 *
 * ツールロールのメッセージ内の 2 箇所に呼び出し ID を持つ
 */
function toolMessage(id: string, text: string): TranslatableMessage {
	return {
		role: "tool",
		toolCallId: id,
		content: [{ type: "text", text }],
		source: { kind: "tool", callId: ToolCallId(id) },
	};
}

function options(): GenerateOptions {
	return {
		provider: "claude",
		model: MODEL,
		messages: [],
		system: "You are a coding agent.",
		tools: TOOLS,
	};
}

/** この会話履歴を Claude（サブスクリプション）に送るリクエストと、思考ブロックの対応情報 */
function claude(messages: readonly TranslatableMessage[]) {
	return claudeRequest(options(), messages, 32_000, ADAPTIVE);
}

function wire(body: Record<string, unknown>): AnthropicMessage[] {
	return body.messages as AnthropicMessage[];
}

/** リクエストの `tool_use` ID と `tool_result` の参照を送信順に並べた一覧 */
function toolIds(messages: readonly AnthropicMessage[]): {
	uses: string[];
	results: string[];
} {
	const uses: string[] = [];
	const results: string[] = [];
	for (const message of messages) {
		for (const block of message.content) {
			if (block.type === "tool_use") {
				uses.push(String(block.id));
			}
			if (block.type === "tool_result") {
				results.push(String(block.tool_use_id));
			}
		}
	}
	return { uses, results };
}

function assertAccepted(messages: readonly AnthropicMessage[]): void {
	const { uses, results } = toolIds(messages);
	for (const id of [...uses, ...results]) {
		assert.match(id, ACCEPTED_ID);
		assert.ok(id.length <= 64, `${id} is longer than 64 characters`);
	}
}

/**
 * API が要求する対応関係
 *
 * ユーザーメッセージの `tool_result` は直前のアシスタントメッセージ内の `tool_use` に応答する
 */
function assertPaired(messages: readonly AnthropicMessage[]): void {
	for (const [index, message] of messages.entries()) {
		const answered = message.content
			.filter((block) => block.type === "tool_result")
			.map((block) => String(block.tool_use_id));
		if (answered.length === 0) {
			continue;
		}
		const previous = messages[index - 1];
		assert.equal(
			previous?.role,
			"assistant",
			`messages.${index} answers tool calls without an assistant message before it`,
		);
		const calls = previous.content
			.filter((block) => block.type === "tool_use")
			.map((block) => String(block.id));
		for (const id of answered) {
			assert.ok(
				calls.includes(id),
				`messages.${index}: tool_result ${id} answers no tool_use of messages.${index - 1}`,
			);
		}
	}
}

/**
 * 会話が進むとキャッシュマーカーの位置が変わる
 *
 * 接頭部の検証とキャッシュの読み出しでは、マーカーを除いた部分を比較する
 */
function withoutCacheMarks(
	messages: readonly AnthropicMessage[],
): AnthropicMessage[] {
	return messages.map((message) => ({
		role: message.role,
		content: message.content.map(({ cache_control: _mark, ...block }) => block),
	}));
}

/** Claude の応答 1 件（署名付きの思考ブロックに続くツール呼び出し）をストリームで処理し、Harness と同じ方法で保存する */
function claudeAnswer(
	binding: ThinkingBinding,
	callId: string,
): TranslatableMessage {
	const events: AnthropicStreamEvent[] = [
		{ type: "message_start", message: { usage: { input_tokens: 10 } } },
		{
			type: "content_block_start",
			index: 0,
			content_block: { type: "thinking", thinking: "", signature: "" },
		},
		{
			type: "content_block_delta",
			index: 0,
			delta: { type: "thinking_delta", thinking: "check where we are" },
		},
		{
			type: "content_block_delta",
			index: 0,
			delta: { type: "signature_delta", signature: "sig-tool-call-ids-1" },
		},
		{ type: "content_block_stop", index: 0 },
		{
			type: "content_block_start",
			index: 1,
			content_block: { type: "tool_use", id: callId, name: "bash" },
		},
		{
			type: "content_block_delta",
			index: 1,
			delta: { type: "input_json_delta", partial_json: '{"cmd":"pwd"}' },
		},
		{ type: "content_block_stop", index: 1 },
		{
			type: "message_delta",
			delta: { stop_reason: "tool_use" },
			usage: { output_tokens: 5 },
		},
		{ type: "message_stop" },
	];
	const translator = new AnthropicStreamTranslator(binding);
	const assembler = new BlockAssembler();
	for (const event of events) {
		for (const chunk of translator.push(event)) {
			assembler.push(chunk);
		}
	}
	const replayState = assembler.replayState;
	assert.ok(
		replayState !== undefined,
		"the answer records its signed thinking",
	);
	return {
		role: "assistant",
		content: assembler.blocks() as TranslatableBlock[],
		source: {
			kind: "model",
			provider: "claude",
			model: MODEL,
			replayState: structuredClone(replayState),
		},
	};
}

void test('switching from OpenAI Codex to Claude: a "|" tool-call id goes out as a valid tool_use id, still paired', () => {
	const id = codexCallId(1);
	const history = [
		user("list files"),
		codexTurn([{ type: "text", text: "running ls" }, call(id)]),
		toolMessage(id, "a\nb"),
		codexTurn([{ type: "text", text: "two files" }]),
		user("continue with Claude"),
	];
	const stored = structuredClone(history);
	const messages = wire(claude(history).body);

	// The block the API refused: messages.1.content.1.tool_use.id.
	const use = messages[1]?.content[1];
	assert.ok(use, "the assistant turn must carry the tool_use block");
	assert.equal(use.type, "tool_use");
	assert.match(String(use.id), ACCEPTED_ID);
	assert.ok(String(use.id).length <= 64);
	// Pinned: sessions that already switched were sent exactly this id. Any other
	// form (a new rule, a per-process salt) rewrites their cached prefix and
	// drops their recorded thinking, so it must be a deliberate change.
	assert.equal(
		use.id,
		"call_Ab1xxxxxxxxxxxxxxxxxxxxxxxxxxxxx_fc_68ac10_cWHdAeHUGHonL-O0",
	);
	assert.deepEqual(withoutCacheMarks(messages)[2]?.content[0], {
		type: "tool_result",
		tool_use_id: use.id,
		content: "a\nb",
	});
	assertAccepted(messages);
	assertPaired(messages);

	// Only the request changes: the stored history keeps its original ids.
	assert.deepEqual(history, stored);
	// The same history always produces the same request.
	assert.deepEqual(claude(history).body, claude(history).body);
});

void test("every tool-result history format answers its normalized tool_use", () => {
	const ids = [
		codexCallId(1),
		codexCallId(2),
		codexCallId(3),
		codexCallId(4),
		codexCallId(5),
	] as const;
	const history: TranslatableMessage[] = [
		user("go"),
		// Parallel calls whose results arrive as separate messages.
		codexTurn([call(ids[0]), call(ids[1])]),
		// Current DSH: a tool-role message with toolCallId and the same source.callId.
		toolMessage(ids[0], "first"),
		// Imported Chat Completions history: only tool_call_id.
		{
			role: "tool",
			tool_call_id: ids[1],
			content: [{ type: "text", text: "second" }],
		},
		codexTurn([call(ids[2])]),
		// Only the message source names the call.
		{
			role: "tool",
			content: [{ type: "text", text: "third" }],
			source: { kind: "tool", callId: ToolCallId(ids[2]) },
		},
		codexTurn([call(ids[3])]),
		// Older hosts: a tool-result block nested in a user message.
		{
			role: "user",
			content: [
				{
					type: "tool-result",
					toolCallId: ToolCallId(ids[3]),
					content: [{ type: "text", text: "fourth" }],
					isError: true,
				},
			],
			source: { kind: "tool", callId: ToolCallId(ids[3]) },
		},
		codexTurn([call(ids[4])]),
		toolMessage(ids[4], "fifth"),
		user("summarize"),
	];
	const messages = withoutCacheMarks(wire(claude(history).body));
	assertAccepted(messages);
	assertPaired(messages);
	const { uses, results } = toolIds(messages);
	assert.equal(
		new Set(uses).size,
		ids.length,
		"every call keeps an id of its own",
	);
	assert.deepEqual(results, uses, "each call is answered once, in call order");
	// Each result still answers the call it answered in the history.
	const answers = new Map(
		messages
			.flatMap((message) => message.content)
			.filter((block) => block.type === "tool_result")
			.map((block) => [String(block.tool_use_id), block.content]),
	);
	assert.deepEqual(
		uses.map((id) => answers.get(id)),
		["first", "second", "third", "fourth", "fifth"],
	);
	assert.equal(
		messages
			.flatMap((message) => message.content)
			.find((block) => block.content === "fourth")?.is_error,
		true,
	);
});

void test("tool-call ids the API accepts are sent verbatim next to normalized ones", () => {
	const plain = "call_abc-123_DEF";
	const foreign = codexCallId(7);
	const claudeId = "toolu_01A09q90qw90lq917835lq9";
	const history: TranslatableMessage[] = [
		user("go"),
		codexTurn([call(plain), call(foreign)]),
		toolMessage(plain, "one"),
		toolMessage(foreign, "two"),
		{
			role: "assistant",
			content: [call(claudeId)],
			source: { kind: "model", provider: "claude", model: MODEL },
		},
		toolMessage(claudeId, "three"),
		user("next"),
	];
	const messages = wire(claude(history).body);
	const { uses, results } = toolIds(messages);
	assert.equal(uses[0], plain);
	assert.equal(uses[2], claudeId);
	assert.notEqual(uses[1], foreign);
	assert.deepEqual(results, uses);
	assertAccepted(messages);
	assertPaired(messages);
});

void test("a normalized id never takes an id another call of the request already has", () => {
	const foreign = "call_x|fc_y";
	// What the foreign id becomes on its own …
	const [alone] = toolIds(
		toAnthropicMessages([
			codexTurn([call(foreign)]),
			toolMessage(foreign, "r"),
		]),
	).uses;
	assert.equal(alone, "call_x_fc_y_GBNlpy9_LWOX42zM");
	// … is a genuine call's id here: the genuine call keeps it and the foreign id moves elsewhere.
	const messages = toAnthropicMessages([
		codexTurn([call(alone), call(foreign)]),
		toolMessage(alone, "genuine"),
		toolMessage(foreign, "foreign"),
	]);
	const { uses } = toolIds(messages);
	assert.equal(uses[0], alone);
	assert.equal(
		uses[1],
		"call_x_fc_y_0qg745CdcD-FHQCU",
		"derived again, deterministically",
	);
	assert.deepEqual(
		messages[1]?.content.map((block) => [block.tool_use_id, block.content]),
		[
			[alone, "genuine"],
			[uses[1], "foreign"],
		],
	);
	assertAccepted(messages);
	assertPaired(messages);
});

void test("ids that differ only in refused characters or past the length cut stay distinct", () => {
	const ids = [
		"a|b",
		"a.b",
		"a b",
		"a_b",
		"|",
		"",
		`${"x".repeat(100)}|1`,
		`${"x".repeat(100)}|2`,
	];
	const messages = toAnthropicMessages([
		codexTurn(ids.map((id) => call(id))),
		...ids.map((id, index) => toolMessage(id, `result ${index}`)),
	]);
	const { uses, results } = toolIds(messages);
	assert.equal(new Set(uses).size, ids.length);
	assert.equal(
		uses[3],
		"a_b",
		"an accepted id stays verbatim next to refused ids with the same sanitized stem",
	);
	assert.deepEqual(results, uses);
	assertAccepted(messages);
	assertPaired(messages);
});

void test("normalized ids repeat on every request, so the cached prefix and Claude thinking replay survive the switch", () => {
	const id = codexCallId(9);
	const history = [
		user("list files"),
		codexTurn([{ type: "text", text: "running ls" }, call(id)]),
		toolMessage(id, "a\nb"),
		user("continue with Claude"),
	];
	const first = claude(history);
	const next = [
		...history,
		claudeAnswer(first.binding, "toolu_01NextCall"),
		toolMessage("toolu_01NextCall", "/tmp"),
	];
	const second = claude(next);

	const before = withoutCacheMarks(wire(first.body));
	const after = withoutCacheMarks(wire(second.body));
	// The turns already sent go out byte-for-byte again, cache markers aside …
	assert.deepEqual(after.slice(0, before.length), before);
	// … so the thinking Claude produced against that prefix is replayed.
	assert.equal(second.replayedThinking, 1);
	assertAccepted(after);
	assertPaired(after);
});

void test("a text block with nothing in it never reaches the wire", () => {
	const id = codexCallId(1);
	const body = claude([
		user("run it"),
		codexTurn([{ type: "text", text: "" }, call(id)]),
		toolMessage(id, "ok"),
		codexTurn([{ type: "text", text: "  \n" }]),
		user("next"),
	]);
	const messages = wire(body.body);
	for (const message of messages) {
		for (const block of message.content) {
			if (block.type === "text") {
				assert.notEqual(String(block.text).trim(), "");
			}
		}
	}
	assertPaired(messages);
});
