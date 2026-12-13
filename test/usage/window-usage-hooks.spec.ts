import assert from "node:assert/strict";
import { test } from "node:test";
import type { GenerateOptions, StreamChunk } from "@deepseek-ai/dsh-llm";
import type { RequestEnd } from "../../src/core/request-end.js";
import { streamAccountWithReplay } from "../../src/providers/base/replay.js";
import { requestCounts } from "../../src/usage/tracking/request-counts.js";
import {
	observeUsageFetchers,
	type UsageFetchers,
} from "../../src/usage/tracking/snapshot-hook.js";

const opts: GenerateOptions = {
	provider: "codex",
	model: "model-alias",
	messages: [],
};
const chunk = (outputTokens: number): StreamChunk => ({
	type: "usage",
	usage: {
		inputTokens: 11,
		outputTokens,
		totalTokens: 11 + outputTokens + 5,
		cacheReadTokens: 5,
	},
});

void test("account capture receives the final token chunk once and does not affect a failed stream", async () => {
	const ended: RequestEnd[] = [];
	const failure = new Error("synthetic provider failure");
	const adapter = {
		async *streamAccount() {
			yield chunk(1);
			yield chunk(3);
			throw failure;
		},
	};
	await assert.rejects(
		async () => {
			for await (const _ of streamAccountWithReplay(
				adapter,
				opts,
				"acct",
				"actual-model",
				(end) => {
					ended.push(end);
					throw new Error("synthetic observer failure");
				},
			)) {
				/* drain */
			}
		},
		(error) => error === failure,
	);
	assert.equal(ended.length, 1);
	assert.equal(ended[0]?.account, "acct");
	assert.equal(ended[0]?.model, "actual-model");
	assert.deepEqual(requestCounts(ended[0]?.chunk), {
		inputTokens: 11,
		outputTokens: 3,
		cacheReadTokens: 5,
		cacheWriteTokens: 0,
		reasoningTokens: 0,
	});
});

void test("quota capture reports successful fetches but adds no extra fetch or failure", async (t) => {
	let now = 0;
	t.mock.method(Date, "now", () => now);
	let fetched = 0;
	const seen: unknown[][] = [];
	const snapshot = { supported: true } as const;
	const rejected = new Error("synthetic rejected lookup");
	const fetchers: UsageFetchers = {
		codex: async (account) => {
			fetched += 1;
			if (account === "failed") {
				throw rejected;
			}
			now = 123;
			return snapshot;
		},
	};
	observeUsageFetchers(fetchers, (...args) => {
		seen.push(args);
		if (args[1] === "observer-fails") {
			throw new Error("synthetic observer failure");
		}
	});
	const signal = new AbortController().signal;
	const codex = fetchers.codex;
	assert.ok(codex);
	assert.equal(await codex("acct", signal), snapshot);
	await assert.rejects(
		() => codex("failed", signal),
		(error) => error === rejected,
	);
	assert.equal(fetched, 2);
	assert.deepEqual(seen, [["codex", "acct", snapshot, 123]]);
	assert.equal(await codex("observer-fails", signal), snapshot);
	assert.deepEqual(seen[1], ["codex", "observer-fails", snapshot, 123]);
});
