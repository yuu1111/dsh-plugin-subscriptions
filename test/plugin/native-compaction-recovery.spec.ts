import assert from "node:assert/strict";
import { test } from "node:test";
import { Context } from "@deepseek-ai/cordis";
import type {
	GenerateOptions,
	Message,
	StreamChunk,
} from "@deepseek-ai/dsh-llm";
import { createUserMessage } from "@deepseek-ai/dsh-llm";
import { SessionId } from "@deepseek-ai/dsh-session";
import { recoverNativeHistory } from "../../src/plugin/native-compaction-recovery.js";
import { CODEX_COMPACTION_UNCERTAIN } from "../../src/providers/codex/errors.js";

function fixture(originals: Message[]) {
	const ctx = new Context();
	const checkpoint = {
		...createUserMessage({
			source: { kind: "user" },
			content: [{ type: "text", text: "[Codex native compaction checkpoint]" }],
		}),
	};
	Object.assign(checkpoint, {
		source: { kind: "compact-checkpoint", compactionId: "test-compaction" },
	});
	const resolve = async () => ({
		binding: "original",
		items: [{ type: "compaction" }],
		originals,
	});
	const options: GenerateOptions<string> = {
		provider: "target",
		model: "test",
		sessionId: SessionId("test"),
		messages: [checkpoint],
		maxTokens: 64,
	};
	return { ctx, checkpoint, resolve, options };
}

void test("restores plain history on a different route without calling a summarizer if it fits", async () => {
	const original = createUserMessage({
		source: { kind: "user" },
		content: [{ type: "text", text: "the user’s original request" }],
	});
	const { ctx, checkpoint, resolve, options } = fixture([original]);
	assert.equal(
		await recoverNativeHistory(ctx, options, { binding: "original", resolve }),
		options,
	);
	const recovered = await recoverNativeHistory(ctx, options, {
		binding: "target",
		resolve,
		contextWindow: 4000,
	});
	assert.deepEqual(recovered.messages, [original]);
	assert.deepEqual(options.messages, [checkpoint]);
});

void test("caches a completed compatibility summary for the same route and budget", async () => {
	const { ctx, resolve, options } = fixture([
		createUserMessage({
			source: { kind: "user" },
			content: [{ type: "text", text: "x".repeat(2500) }],
		}),
	]);
	const next = {
		role: "user",
		content: [{ type: "text", text: "y".repeat(1800) }],
	} as const;
	const request = { ...options, messages: [...options.messages, next] };
	let attempts = 0;
	async function* summarize(): AsyncGenerator<StreamChunk> {
		attempts++;
		yield { type: "block-start", blockType: "text", index: 0 };
		yield {
			type: "block-end",
			index: 0,
			block: { type: "text", text: "prior requirements" },
		};
		yield { type: "finish", reason: { kind: "stop" } };
	}
	const target = {
		resolve,
		summarize,
		contextWindow: 4000,
		cacheScope: "account-a",
	};
	const expected = [
		{
			role: "user",
			content: [
				{
					type: "text",
					text: "[Summary of earlier conversation]\nprior requirements",
				},
			],
		},
		next,
	];
	assert.deepEqual(
		(await recoverNativeHistory(ctx, request, target)).messages,
		expected,
	);
	assert.deepEqual(
		(await recoverNativeHistory(ctx, request, target)).messages,
		expected,
	);
	assert.equal(attempts, 1);
	assert.deepEqual(
		(
			await recoverNativeHistory(ctx, request, {
				...target,
				cacheScope: "account-b",
			})
		).messages,
		expected,
	);
	assert.equal(attempts, 2);
});

void test("reports an uncertain summary failure instead of dispatching recovered history", async () => {
	const { ctx, resolve, options } = fixture([
		createUserMessage({
			source: { kind: "user" },
			content: [{ type: "text", text: "x".repeat(2500) }],
		}),
	]);
	const next = {
		role: "user",
		content: [{ type: "text", text: "y".repeat(1800) }],
	} as const;
	let attempts = 0;
	async function* summarize(): AsyncGenerator<StreamChunk> {
		attempts++;
		yield {
			type: "finish",
			reason: {
				kind: "error",
				failure: { code: "TRANSPORT", message: "connection lost" },
			},
		};
	}
	await assert.rejects(
		recoverNativeHistory(
			ctx,
			{ ...options, messages: [...options.messages, next] },
			{ resolve, summarize, contextWindow: 4000 },
		),
		{ code: CODEX_COMPACTION_UNCERTAIN },
	);
	assert.equal(attempts, 1);
});
