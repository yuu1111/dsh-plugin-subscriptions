import assert from "node:assert/strict";
import { test } from "node:test";
import { LlmError } from "@deepseek-ai/dsh-llm";
import { deleteAccountSession } from "../../../src/auth/store.js";
import { codexRateLimitReset } from "../../../src/providers/codex/errors.js";
import { ImageAccountPool } from "../../../src/providers/pool/image.js";
import { fixtureAccounts } from "../../support/accounts.js";

function fixture() {
	const entries = Object.fromEntries(
		["first", "second"].map((key) => [
			key,
			{
				accountId: key,
				accessToken: key,
				refreshToken: key,
				expiresAt: Date.now() + 2 * 3_600_000,
			},
		]),
	);
	let refreshes = 0;
	const tokens = fixtureAccounts("codex", entries, async (session) => {
		refreshes++;
		return { ...session, accessToken: `${session.accessToken}-fresh` };
	});
	const warnings: string[] = [];
	const pool = new ImageAccountPool({
		enabled: true,
		onWarn: (message) => warnings.push(message),
	});
	return { tokens, refreshes: () => refreshes, pool, warnings };
}

const signal = new AbortController().signal;
const quota = () =>
	new Response(
		JSON.stringify({
			error: { type: "usage_limit_reached", resets_in_seconds: 3600 },
		}),
		{ status: 429 },
	);

void test("image pool: 429 cooldown is shared, affinity lasts per session until auth changes", async (t) => {
	t.mock.timers.enable({ apis: ["Date"], now: Date.now() });
	const { tokens, pool, warnings } = fixture();
	const attempts: string[] = [];
	const owner = {};
	const options = {
		provider: "codex" as const,
		tokens,
		owner,
		signal,
		rateLimitReset: codexRateLimitReset,
		send: async (session: { accessToken: string }) => {
			attempts.push(session.accessToken);
			return session.accessToken === "first" ? quota() : new Response("ok");
		},
	};
	assert.equal(await (await pool.request(options)).text(), "ok");
	assert.deepEqual(attempts, ["first", "second"]);
	assert.equal(warnings.length, 1);
	const [warning] = warnings;
	assert.ok(warning !== undefined, "a warning was logged");
	assert.ok(
		!warning.includes("first"),
		"logs do not expose account keys or tokens",
	);
	await pool.request(options);
	await pool.request({ ...options, owner: {} });
	assert.deepEqual(attempts, ["first", "second", "second", "second"]);
	attempts.length = 0;
	t.mock.timers.tick(61 * 60_000);
	await pool.request(options);
	await pool.request({ ...options, owner: {} });
	assert.deepEqual(attempts, ["second", "first", "second"]);
	attempts.length = 0;
	pool.clear("codex", "first");
	await pool.request(options);
	assert.deepEqual(attempts, ["first", "second"]);
});

void test("image pool: all accounts exhausted is bounded and later calls respect provider reset", async () => {
	const { tokens, pool } = fixture();
	let attempts = 0;
	const options = {
		provider: "codex" as const,
		tokens,
		owner: undefined,
		signal,
		rateLimitReset: codexRateLimitReset,
		send: async () => {
			attempts++;
			return quota();
		},
	};
	for (let i = 0; i < 2; i++) {
		await assert.rejects(
			() => pool.request(options),
			(e: unknown) =>
				e instanceof LlmError &&
				e.code === "RATE_LIMIT" &&
				(e.failure.providerRetryAfterMs ?? 0) > 3500000,
		);
	}
	assert.equal(attempts, 2);
});

void test("image cooldown toggle clears earlier parks without disabling bounded failover", async () => {
	const { tokens, pool } = fixture();
	const attempts: string[] = [];
	const options = {
		provider: "codex" as const,
		tokens,
		owner: undefined,
		signal,
		rateLimitReset: codexRateLimitReset,
		send: async (session: { accessToken: string }) => {
			attempts.push(session.accessToken);
			return quota();
		},
	};
	for (const enabled of [true, false, false, true, true]) {
		pool.setCooldown(enabled);
		await assert.rejects(
			() => pool.request(options),
			(error: unknown) =>
				error instanceof LlmError &&
				(error.failure.providerRetryAfterMs ?? 0) > 3_500_000,
		);
	}
	assert.deepEqual(attempts, [
		"first",
		"second",
		"first",
		"second",
		"first",
		"second",
		"first",
		"second",
	]);
});

void test("image pool: a 401 refreshes once, then switches if the account remains unauthorized", async () => {
	const { tokens, refreshes, pool } = fixture();
	const attempts: string[] = [];
	await pool.request({
		provider: "codex",
		tokens,
		owner: undefined,
		signal,
		rateLimitReset: codexRateLimitReset,
		send: async (session) => {
			attempts.push(session.accessToken);
			return new Response("", {
				status: session.accessToken.startsWith("first") ? 401 : 200,
			});
		},
	});
	assert.deepEqual(attempts, ["first", "first-fresh", "second"]);
	assert.equal(refreshes(), 1);
});

void test("image pool: recovered 401 uses refreshed credentials without another account", async () => {
	const { tokens, refreshes, pool } = fixture();
	const attempts: string[] = [];
	await pool.request({
		provider: "codex",
		tokens,
		owner: undefined,
		signal,
		rateLimitReset: codexRateLimitReset,
		send: async (session) => {
			attempts.push(session.accessToken);
			return new Response("", {
				status: session.accessToken === "first" ? 401 : 200,
			});
		},
	});
	assert.deepEqual(attempts, ["first", "first-fresh"]);
	assert.equal(refreshes(), 1);
});

for (const status of [400, 408, 500, 504]) {
	void test(`image pool: HTTP ${status} does not risk duplicate image generation`, async () => {
		const { tokens, pool } = fixture();
		let attempts = 0;
		await assert.rejects(() =>
			pool.request({
				provider: "codex",
				tokens,
				owner: undefined,
				signal,
				rateLimitReset: codexRateLimitReset,
				send: async () => {
					attempts++;
					return new Response("failure", { status });
				},
			}),
		);
		assert.equal(attempts, 1);
	});
}

void test("image pool: transport failures and cancellation do not switch accounts", async () => {
	const { tokens, pool } = fixture();
	let attempts = 0;
	const options = {
		provider: "codex" as const,
		tokens,
		owner: undefined,
		signal,
		rateLimitReset: codexRateLimitReset,
		send: async () => {
			attempts++;
			throw new TypeError("connection lost");
		},
	};
	await assert.rejects(() => pool.request(options), /connection lost/);
	await assert.rejects(() =>
		pool.request({ ...options, signal: AbortSignal.abort() }),
	);
	assert.equal(attempts, 1);
});

void test("image pool: disabled pooling uses only default; removed sticky accounts are not reused", async () => {
	const { tokens, pool, warnings } = fixture();
	const disabled = new ImageAccountPool({
		enabled: false,
		onWarn: (message) => warnings.push(message),
	});
	let attempts = 0;
	await assert.rejects(
		() =>
			disabled.request({
				provider: "codex",
				tokens,
				owner: undefined,
				signal,
				rateLimitReset: codexRateLimitReset,
				send: async () => {
					attempts++;
					return quota();
				},
			}),
		{ code: "RATE_LIMIT" },
	);
	assert.equal(attempts, 1);
	assert.deepEqual(warnings, []);
	const owner = {};
	const tried: string[] = [];
	const options = {
		provider: "codex" as const,
		tokens,
		owner,
		signal,
		rateLimitReset: codexRateLimitReset,
		send: async (session: { accessToken: string }) => {
			tried.push(session.accessToken);
			return new Response("ok");
		},
	};
	await pool.request(options);
	await deleteAccountSession("codex", "first");
	await pool.request(options);
	assert.deepEqual(tried, ["first", "second"]);
});

void test("image pool: independent provider cooldowns; empty account list has login hint", async () => {
	const { tokens, pool } = fixture();
	await assert.rejects(() =>
		pool.request({
			provider: "codex",
			tokens,
			owner: undefined,
			signal,
			rateLimitReset: codexRateLimitReset,
			send: async () => quota(),
		}),
	);
	assert.equal(
		(
			await pool.request({
				provider: "grok",
				tokens,
				owner: undefined,
				signal,
				rateLimitReset: codexRateLimitReset,
				send: async () => new Response("ok"),
			})
		).ok,
		true,
	);
	await deleteAccountSession("codex", "first");
	await deleteAccountSession("codex", "second");
	await assert.rejects(
		() =>
			pool.request({
				provider: "codex",
				tokens,
				owner: undefined,
				signal,
				rateLimitReset: codexRateLimitReset,
				send: async () => {
					throw new Error("unreachable");
				},
			}),
		/not logged in/,
	);
});
