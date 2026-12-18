import assert from "node:assert/strict";
import { test } from "node:test";
import type { GenerateOptions } from "@deepseek-ai/dsh-llm";
import { MessageId } from "@deepseek-ai/dsh-llm";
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

for (const mode of [
	"accepted",
	"rejected",
	"replay-failed",
	"disabled",
] as const) {
	void test(`Codex compaction (${mode}) preserves a text checkpoint`, async (t) => {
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
					if (mode === "rejected") {
						return new Response(null, { status: 400 });
					}
					return sse(
						{ type: "response.output_item.done", item },
						{
							type: "response.completed",
							response: { usage: { input_tokens: 20, output_tokens: 3 } },
						},
					);
				}
				if (
					mode === "replay-failed" &&
					input.some((part) => part.type === "compaction")
				) {
					return sse({
						type: "response.completed",
						response: { usage: { input_tokens: 5, output_tokens: 0 } },
					});
				}
				return sse(
					{
						type: "response.output_text.delta",
						item_id: "m",
						delta: "Portable summary",
					},
					{
						type: "response.completed",
						response: { usage: { input_tokens: 8, output_tokens: 4 } },
					},
				);
			},
		);
		const request: GenerateOptions<string> = {
			provider: "codex",
			model: "test-model",
			purpose: "compaction",
			messages: [user("Existing user request", 0), user(prompt, 1)],
		};
		const chunks = await Array.fromAsync(
			adapter.streamAccount(request, "acct"),
		);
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
			...(mode === "accepted" || mode === "replay-failed"
				? [[previous, item, instruction]]
				: []),
			...(mode === "accepted" ? [] : [[previous, instruction]]),
		]);
		assert.deepEqual(
			chunks
				.filter((chunk) => chunk.type === "block-end")
				.map((chunk) => chunk.block),
			[{ type: "text", text: "Portable summary" }],
		);
		assert.deepEqual(
			chunks
				.filter((chunk) => chunk.type === "usage")
				.map((chunk) => chunk.usage),
			[
				{
					inputTokens: {
						accepted: 28,
						"replay-failed": 33,
						rejected: 8,
						disabled: 8,
					}[mode],
					outputTokens: mode === "accepted" || mode === "replay-failed" ? 7 : 4,
				},
			],
		);
	});
}
