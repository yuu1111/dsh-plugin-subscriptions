import assert from "node:assert/strict";
import { test } from "node:test";
import type { ConnectionHandle } from "@deepseek-ai/dsh-api-remotes/client";

const { createSpeedLoader, createSpeedSetter } = await import(
	"../../src/client/components/badge/SpeedSelect.js"
);

void test("Speed selector resolves a child default for the current model and rechecks model switches", async () => {
	const requests: unknown[] = [];
	const connection: Pick<ConnectionHandle, "rpc"> = {
		rpc: {
			call: async (
				_channel: string,
				_endpoint: string,
				payload: { model?: string },
			) => {
				requests.push(payload);
				return {
					ok: true,
					value: {
						tier: payload.model === "fast-model" ? "fast" : "standard",
						fastModels: ["fast-model"],
					},
				};
			},
		},
	};
	let current = { provider: "codex", model: "fast-model" };
	const load = createSpeedLoader(
		connection,
		() => ({
			directoryFor: (id) => {
				assert.equal(id, "child");
				return { load: async () => ({ current }) };
			},
		}),
		"child",
	);
	assert.deepEqual(await load(), {
		visible: true,
		tier: "fast",
		model: "fast-model",
		provider: "codex",
	});
	current = { provider: "codex", model: "plain-model" };
	assert.deepEqual(await load(), { visible: false, tier: "standard" });
	current = { provider: "claude", model: "fast-model" };
	assert.deepEqual(await load(), {
		visible: true,
		tier: "fast",
		model: "fast-model",
		provider: "claude",
	});
	current = { provider: "other", model: "fast-model" };
	assert.deepEqual(await load(), { visible: false, tier: "standard" });
	assert.deepEqual(requests, [
		{ sessionId: "child", model: "fast-model" },
		{ sessionId: "child", model: "plain-model" },
		{ sessionId: "child", model: "fast-model" },
		{ sessionId: "child" },
	]);
	assert.deepEqual(
		await createSpeedLoader(connection, () => undefined, "unknown")(),
		{ visible: false, tier: "standard" },
	);
});

void test("Speed setter captures the selected Codex model for durable per-model choices", async () => {
	const requests: unknown[] = [];
	const connection: Pick<ConnectionHandle, "rpc"> = {
		rpc: {
			call: async (_channel: string, _endpoint: string, payload: unknown) => {
				requests.push(payload);
				return { ok: true, value: { ok: true } };
			},
		},
	};
	let current = { provider: "codex", model: "first" };
	const set = createSpeedSetter(connection, "session", () => ({
		directoryFor: () => ({ load: async () => ({ current }) }),
	}));
	assert.equal(await set("fast"), true);
	current = { provider: "codex", model: "second" };
	assert.equal(await set("fast", "first"), false);
	assert.equal(await set("standard"), true);
	current = { provider: "claude", model: "first" };
	assert.equal(await set("fast", "first", "codex"), false);
	assert.equal(await set("fast", "first", "claude"), true);
	assert.deepEqual(requests, [
		{ sessionId: "session", tier: "fast", model: "first" },
		{ sessionId: "session", tier: "standard", model: "second" },
		{ sessionId: "session", tier: "fast", model: "first" },
	]);
});

void test("Speed loader rejects a stale model result rather than publishing it after a switch", async () => {
	let current = { provider: "codex", model: "a" };
	let release!: () => void;
	const started = new Promise<void>((done) => {
		release = done;
	});
	let respond!: () => void;
	const response = new Promise<void>((done) => {
		respond = done;
	});
	const connection: Pick<ConnectionHandle, "rpc"> = {
		rpc: {
			call: async () => {
				release();
				await response;
				return { ok: true, value: { tier: "fast", fastModels: ["a", "b"] } };
			},
		},
	};
	const load = createSpeedLoader(
		connection,
		() => ({ directoryFor: () => ({ load: async () => ({ current }) }) }),
		"session",
	);
	const pending = load();
	await started;
	current = { provider: "codex", model: "b" };
	respond();
	await assert.rejects(pending, /Model changed/);
});
