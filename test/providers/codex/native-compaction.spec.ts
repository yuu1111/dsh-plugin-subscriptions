import assert from "node:assert/strict";
import { test } from "node:test";
import type { GenerateOptions, StreamChunk } from "@deepseek-ai/dsh-llm";
import { LlmError, MessageId } from "@deepseek-ai/dsh-llm";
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

function user(
	text: string,
	index: number,
): GenerateOptions["messages"][number] {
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
	"replay-failed",
	"replay-truncated",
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
		const adapter = new CodexAdapter({
			...adapterDefaults,
			tokens,
			models: [],
			discovery: false,
			streamIdleTimeoutMs: 1000,
			resolveClientVersion: async () => "0.153.4",
			nativeCompaction: () => mode !== "disabled",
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
				if (
					mode === "replay-truncated" &&
					input.some((part) => part.type === "compaction")
				) {
					return sse({
						type: "response.output_text.delta",
						item_id: "m",
						delta: "Incomplete summary",
					});
				}
				if (
					mode === "replay-failed" &&
					input.some((part) => part.type === "compaction")
				) {
					return sse(completed(5, 0));
				}
				return summaryResponse();
			},
		);
		const request: GenerateOptions<string> = {
			provider: "codex",
			model: "test-model",
			purpose: "compaction",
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
			"replay-failed": "CODEX_COMPACTION_UNCERTAIN",
			"replay-truncated": "CODEX_COMPACTION_UNCERTAIN",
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
			...(["accepted", "replay-failed", "replay-truncated"].includes(mode)
				? [[previous, item, instruction]]
				: []),
			...(["disabled", "rejected"].includes(mode)
				? [[previous, instruction]]
				: []),
		]);
		assert.deepEqual(
			chunks
				.filter((chunk) => chunk.type === "block-end")
				.map((chunk) => chunk.block),
			expectedFailure === undefined
				? [{ type: "text", text: "Portable summary" }]
				: [],
		);
		assert.deepEqual(
			chunks
				.filter((chunk) => chunk.type === "usage")
				.map((chunk) => chunk.usage),
			{
				accepted: [{ inputTokens: 28, outputTokens: 7 }],
				rejected: [{ inputTokens: 8, outputTokens: 4 }],
				disabled: [{ inputTokens: 8, outputTokens: 4 }],
				"replay-failed": [{ inputTokens: 25, outputTokens: 3 }],
				"replay-truncated": [{ inputTokens: 20, outputTokens: 3 }],
				"native-failed": [{ inputTokens: 9, outputTokens: 2 }],
				"native-unavailable": [],
				"rate-limited": [],
			}[mode],
		);
	});
}
