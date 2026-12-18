import assert from "node:assert/strict";
import { test } from "node:test";
import type {
	GenerateOptions,
	StreamChunk,
	UserMessage,
} from "@deepseek-ai/dsh-llm";
import { LlmError, MessageId } from "@deepseek-ai/dsh-llm";
import type { SessionEvent } from "@deepseek-ai/dsh-session";
import {
	deriveEventMessage,
	SessionId,
	SessionSeq,
} from "@deepseek-ai/dsh-session";
import { isRecord } from "../../../src/core/is-record.js";
import { CodexAdapter } from "../../../src/providers/codex/adapter.js";
import { fixtureAccounts } from "../../support/accounts.js";
import { adapterDefaults } from "../../support/adapter.js";
import { requestBody } from "../../support/request-info.js";

const prompt = [
	"You are performing a CONTEXT CHECKPOINT COMPACTION. Create a handoff summary for another LLM that will resume the task.",
	"",
	"Include:",
	"- Current progress and key decisions made",
	"- Important context, constraints, or user preferences",
	"- What remains to be done (clear next steps)",
	"- Any critical data, examples, or references needed to continue",
	"",
	"Be concise, structured, and focused on helping the next LLM seamlessly continue the work.",
	"",
	"- Output only the checkpoint text: do not call any tool.",
	"- If the conversation contains an earlier <compacted-summary> block, preserve facts that are still true and merge newer information into this summary instead of copying it forward.",
	"",
].join("\n");

function user(text: string, index: number): UserMessage {
	return {
		id: MessageId(String(index)),
		role: "user",
		source: { kind: "user" },
		content: [{ type: "text", text }],
	};
}

function sse(...events: unknown[]): Response {
	return new Response(
		events.map((event) => `data: ${JSON.stringify(event)}\n\n`).join(""),
	);
}

function completed(input_tokens: number, output_tokens: number) {
	return {
		type: "response.completed",
		response: { usage: { input_tokens, output_tokens } },
	};
}

function summaryResponse() {
	return sse(
		{
			type: "response.output_text.delta",
			item_id: "m",
			delta: "Portable summary",
		},
		completed(8, 4),
	);
}

for (const mode of [
	"accepted",
	"rejected",
	"native-failed",
	"native-unavailable",
	"rate-limited",
	"disabled",
] as const) {
	void test(`Codex compaction (${mode}) preserves the checkpoint or reports failure without another paid request`, async (t) => {
		const item = {
			type: "compaction",
			id: "compact_1",
			encrypted_content: "synthetic-ciphertext",
		};
		const tokens = fixtureAccounts("codex", {
			acct: {
				accessToken: "synthetic-access",
				refreshToken: "synthetic-refresh",
				expiresAt: Date.now() + 3_600_000,
				accountId: "synthetic-account",
			},
		});
		let events: SessionEvent[] = [];
		const log = { readEvents: async () => events, deriveEventMessage };
		const adapter = new CodexAdapter({
			...adapterDefaults,
			tokens,
			models: [],
			discovery: false,
			streamIdleTimeoutMs: 1000,
			resolveClientVersion: async () => "0.153.4",
			nativeCompaction: () => mode !== "disabled",
			getSession: () => log,
		});
		const inputs: unknown[][] = [];
		t.mock.method(
			globalThis,
			"fetch",
			async (_url: RequestInfo | URL, init?: RequestInit) => {
				const payload: unknown = JSON.parse(requestBody(init));
				assert.ok(isRecord(payload));
				const { input } = payload;
				assert.ok(Array.isArray(input) && input.every(isRecord));
				inputs.push(input);
				if (input.at(-1)?.type === "compaction_trigger") {
					switch (mode) {
						case "rejected":
							return new Response(null, { status: 400 });
						case "native-unavailable":
							return new Response(null, { status: 503 });
						case "rate-limited":
							return new Response(null, { status: 429 });
						case "native-failed":
							return sse({
								type: "response.failed",
								response: {
									error: { message: "Codex native execution failed" },
									usage: { input_tokens: 9, output_tokens: 2 },
								},
							});
						default:
							return sse(
								{ type: "response.output_item.done", item },
								completed(20, 3),
							);
					}
				}
				return summaryResponse();
			},
		);
		const request: GenerateOptions<string> = {
			provider: "codex",
			model: "test-model",
			purpose: "compaction",
			sessionId: SessionId("fixture-session"),
			messages: [user("Existing user request", 0), user(prompt, 1)],
		};
		const chunks: StreamChunk[] = [];
		const collect = async () => {
			for await (const chunk of adapter.streamAccount(request, "acct")) {
				chunks.push(chunk);
			}
		};
		const expectedFailure = {
			accepted: undefined,
			rejected: undefined,
			disabled: undefined,
			"native-failed": "CODEX_COMPACTION_UNCERTAIN",
			"native-unavailable": "CODEX_COMPACTION_UNCERTAIN",
			"rate-limited": "RATE_LIMIT",
		}[mode];
		if (expectedFailure === undefined) {
			await collect();
		} else {
			await assert.rejects(
				collect,
				(error) =>
					error instanceof LlmError && error.failure.code === expectedFailure,
			);
		}
		const previous = {
			type: "message",
			role: "user",
			content: [{ type: "input_text", text: "Existing user request" }],
		};
		const instruction = {
			type: "message",
			role: "user",
			content: [{ type: "input_text", text: prompt }],
		};
		assert.deepEqual(inputs, [
			...(mode === "disabled"
				? []
				: [[previous, { type: "compaction_trigger" }]]),
			...(["disabled", "rejected"].includes(mode)
				? [[previous, instruction]]
				: []),
		]);
		const blocks = chunks.flatMap((chunk) =>
			chunk.type === "block-end" ? [chunk.block] : [],
		);
		if (mode === "accepted") {
			assert.deepEqual(
				blocks.map((block) => block.type),
				["text", "reasoning"],
			);
			assert.match(JSON.stringify(blocks[1]), /synthetic-ciphertext/);
			const checkpoint = {
				...user("", 2),
				content: blocks.filter((block) => block.type === "text"),
			};
			Object.assign(checkpoint, {
				source: { kind: "compact-checkpoint", compactionId: "compact-1" },
			});
			events = [
				{
					type: "user/message",
					seq: SessionSeq(0),
					time: 0,
					data: user("Existing user request", 0),
					surfaceOp: "append",
				},
				{
					type: "compaction/start",
					seq: SessionSeq(1),
					time: 0,
					data: { compactionId: "compact-1" },
				},
				{
					type: "compaction/summary",
					seq: SessionSeq(2),
					time: 0,
					data: {
						compactionId: "compact-1",
						shadowedSeqs: [0],
						rawOutput: blocks,
					},
				},
				{
					type: "user/message",
					seq: SessionSeq(3),
					time: 0,
					data: checkpoint,
					surfaceOp: {
						op: "replace",
						startSeq: SessionSeq(0),
						endSeq: SessionSeq(0),
					},
					sourceEventSeqs: [1, 2, 0].map(SessionSeq),
				},
			] as SessionEvent[];
			await Array.fromAsync(
				adapter.streamAccount(
					{
						provider: request.provider,
						model: request.model,
						sessionId: SessionId("fixture-session"),
						messages: [checkpoint, user("Continue", 3)],
					},
					"acct",
				),
			);
			assert.deepEqual(inputs.at(-1), [
				previous,
				item,
				{
					type: "message",
					role: "user",
					content: [{ type: "input_text", text: "Continue" }],
				},
			]);
		} else {
			assert.deepEqual(
				blocks,
				expectedFailure === undefined
					? [{ type: "text", text: "Portable summary" }]
					: [],
			);
		}
		assert.deepEqual(
			chunks
				.filter((chunk) => chunk.type === "usage")
				.map((chunk) => chunk.usage),
			{
				accepted: [{ inputTokens: 20, outputTokens: 3 }],
				rejected: [{ inputTokens: 8, outputTokens: 4 }],
				disabled: [{ inputTokens: 8, outputTokens: 4 }],
				"native-failed": [{ inputTokens: 9, outputTokens: 2 }],
				"native-unavailable": [],
				"rate-limited": [],
			}[mode],
		);
	});
}
