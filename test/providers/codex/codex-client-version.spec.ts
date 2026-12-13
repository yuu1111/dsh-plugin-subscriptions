import assert from "node:assert/strict";
import { test } from "node:test";
import { CodexClientVersionCache } from "../../../src/providers/codex/client-version.js";
import { CODEX_CLIENT_VERSION } from "../../../src/providers/codex/constants.js";

void test("Codex version lookup deduplicates, caches and refreshes public metadata without credentials", async (t) => {
	t.mock.timers.enable({ apis: ["Date"], now: 1000 });
	const cache = new CodexClientVersionCache();
	const registry = t.mock.method(globalThis, "fetch", async () =>
		Response.json({ version: "0.155.0" }),
	);
	assert.deepEqual(await Promise.all([cache.resolve(), cache.resolve()]), [
		"0.155.0",
		"0.155.0",
	]);
	assert.deepEqual(cache.current(), { version: "0.155.0", source: "npm" });
	await cache.resolve();
	assert.equal(registry.mock.callCount(), 1);
	t.mock.timers.tick(6 * 60 * 60_000 - 1);
	await cache.resolve();
	assert.equal(registry.mock.callCount(), 1);
	t.mock.timers.tick(1);
	await cache.resolve();
	assert.equal(registry.mock.callCount(), 2);
	cache.invalidate();
	await cache.resolve();
	assert.equal(registry.mock.callCount(), 3);
	for (const {
		arguments: [url, init],
	} of registry.mock.calls) {
		assert.equal(url, "https://registry.npmjs.org/@openai%2fcodex/latest");
		assert.deepEqual(init?.headers, { accept: "application/json" });
		assert.equal(init?.redirect, "error");
	}
});

void test("Codex version lookup rejects invalid, prerelease and regressed versions with retry cooldown", async (t) => {
	for (const version of [
		undefined,
		null,
		123,
		"0.155.0-alpha.1",
		"0.155.0-linux-x64",
		"0.1.0",
		"oops",
	]) {
		let calls = 0;
		const cache = new CodexClientVersionCache();
		const fetchMock = t.mock.method(globalThis, "fetch", async () => {
			calls++;
			return Response.json({ version });
		});
		assert.equal(await cache.resolve(), CODEX_CLIENT_VERSION);
		assert.equal(await cache.resolve(), CODEX_CLIENT_VERSION);
		assert.equal(calls, 1);
		assert.deepEqual(cache.current(), {
			version: CODEX_CLIENT_VERSION,
			source: "fallback",
		});
		fetchMock.mock.restore();
	}
});

void test("Codex version lookup preserves last good version after failure and retries after cooldown", async (t) => {
	t.mock.timers.enable({ apis: ["Date"], now: 1000 });
	let calls = 0;
	const cache = new CodexClientVersionCache();
	t.mock.method(globalThis, "fetch", async () => {
		calls++;
		if (calls === 2) {
			return new Response("", { status: 503 });
		}
		return Response.json({ version: calls === 1 ? "0.155.0" : "0.156.0" });
	});
	assert.equal(await cache.resolve(), "0.155.0");
	t.mock.timers.tick(6 * 60 * 60_000);
	assert.equal(await cache.resolve(), "0.155.0");
	assert.equal(await cache.resolve(), "0.155.0");
	assert.equal(calls, 2);
	t.mock.timers.tick(5 * 60_000 - 1);
	assert.equal(await cache.resolve(), "0.155.0");
	assert.equal(calls, 2);
	t.mock.timers.tick(1);
	assert.equal(await cache.resolve(), "0.156.0");
});

void test("Codex version lookup bounds stalled transports and does not accept late results", async (t) => {
	t.mock.timers.enable({ apis: ["setTimeout"] });
	let finish!: (response: Response) => void;
	let signal: AbortSignal | null | undefined;
	const cache = new CodexClientVersionCache();
	t.mock.method(
		globalThis,
		"fetch",
		(_url: RequestInfo | URL, init?: RequestInit) => {
			signal = init?.signal;
			return new Promise<Response>((resolve) => {
				finish = resolve;
			});
		},
	);
	const pending = cache.resolve();
	await t.waitFor(() => assert.ok(signal));
	t.mock.timers.tick(4_999);
	assert.equal(signal?.aborted, false);
	t.mock.timers.tick(1);
	assert.equal(await pending, CODEX_CLIENT_VERSION);
	assert.equal(signal?.aborted, true);
	finish(Response.json({ version: "0.199.0" }));
	await new Promise<void>((resolve) => setImmediate(resolve));
	assert.equal(await cache.resolve(), CODEX_CLIENT_VERSION);
});
