import assert from "node:assert/strict";
import { test } from "node:test";
import { setImmediate as nextTurn } from "node:timers/promises";
import { GoogleAiUltraAdapter } from "../../../src/providers/google-ai-ultra/adapter.js";
import { GOOGLE_ALLOWANCE_LIMIT_CODE } from "../../../src/providers/google-ai-ultra/errors.js";
import { GOOGLE_AI_ULTRA_FALLBACK } from "../../../src/providers/google-ai-ultra/models.js";
import type { GoogleAiUltraSession } from "../../../src/providers/google-ai-ultra/session.js";

const request = {
	provider: "google-ai-ultra",
	model: "gemini-4-neon",
	messages: [],
};
const session: GoogleAiUltraSession = {
	clientId: "fixture-client",
	sub: "fixture-account",
	accessToken: "fixture-access",
	refreshToken: "fixture-refresh",
	expiresAt: Number.MAX_SAFE_INTEGER,
	scopes: "fixture-scope",
	dpopKey: {
		kty: "EC",
		crv: "P-256",
		x: "fixture",
		y: "fixture",
		d: "fixture",
	},
};

function setup(replies: Response[]) {
	const requests: (string | null)[] = [];
	const adapter = new GoogleAiUltraAdapter({
		clientId: session.clientId,
		models: GOOGLE_AI_ULTRA_FALLBACK,
		streamIdleTimeoutMs: 1_000,
		tokens: {
			defaultAccount: async () => session.sub,
			hasSession: async () => true,
			resolveAccount: async (key) => key,
			session: async (key) => {
				assert.equal(key, session.sub);
				return session;
			},
		},
		fetchFn: async (_url, init) => {
			requests.push(new Headers(init?.headers).get("Authorization"));
			const reply = replies.shift();
			assert.ok(reply, "unexpected retry");
			return reply;
		},
	});
	return { adapter, requests };
}

function sse(...events: object[]): Response {
	return new Response(
		events
			.map(
				(event) => `data: ${JSON.stringify(event)}

`,
			)
			.join(""),
	);
}

const output = {
	event_type: "step.start",
	index: 0,
	step: { type: "model_output", content: [{ text: "fixture" }] },
};

test("Google honors short Retry-After and independent transient backoffs on the same account", async (t) => {
	t.mock.timers.enable({ apis: ["setTimeout"] });
	t.mock.method(Math, "random", () => 0.25);
	const { adapter, requests } = setup([
		new Response("rate limited", {
			status: 429,
			headers: { "retry-after": "3" },
		}),
		new Response("unavailable", { status: 503 }),
		new Response("unavailable", { status: 503 }),
		sse(output, {
			event_type: "interaction.completed",
			interaction: { status: "completed" },
		}),
	]);
	const pending = Array.fromAsync(adapter.stream(request));
	void pending.catch(() => undefined);
	await nextTurn();
	for (const [index, delay] of [3500, 2000, 4000].entries()) {
		assert.equal(requests.length, index + 1);
		t.mock.timers.tick(delay - 1);
		await nextTurn();
		assert.equal(requests.length, index + 1);
		t.mock.timers.tick(1);
		await nextTurn();
	}
	const chunks = await pending;
	assert.equal(requests.length, 4);
	assert.ok(
		requests.every(
			(authorization) => authorization === "Bearer fixture-access",
		),
	);
	assert.ok(
		chunks.some(
			(chunk) => chunk.type === "text-delta" && chunk.text === "fixture",
		),
	);
});

test("Google stops waiting on caller cancellation without sending another request", async (t) => {
	t.mock.timers.enable({ apis: ["setTimeout"] });
	const { adapter, requests } = setup([
		new Response("unavailable", { status: 503 }),
	]);
	const caller = new AbortController();
	const pending = assert.rejects(
		Array.fromAsync(adapter.stream({ ...request, signal: caller.signal })),
		{ code: "ABORTED" },
	);
	await nextTurn();
	caller.abort();
	await pending;
	assert.equal(requests.length, 1);
});

for (const [status, code, waits] of [
	[429, "RATE_LIMIT", [1000, 1000]],
	[503, "SERVER", [2000, 4000]],
] as const) {
	test(`Google exposes HTTP ${status} after two unsuccessful retries`, async (t) => {
		t.mock.timers.enable({ apis: ["setTimeout"] });
		t.mock.method(Math, "random", () => 0);
		const { adapter, requests } = setup(
			Array.from(
				{ length: 3 },
				() => new Response(null, { status, headers: { "retry-after": "1" } }),
			),
		);
		const pending = assert.rejects(Array.fromAsync(adapter.stream(request)), {
			code,
		});
		void pending.catch(() => undefined);
		for (const wait of waits) {
			await nextTurn();
			t.mock.timers.tick(wait);
		}
		await pending;
		assert.equal(requests.length, 3);
	});
}

for (const { name, reply, code } of [
	{
		name: "after output",
		reply: () => sse(output, { event_type: "error", error: { code: 503 } }),
		code: "SERVER",
	},
	{
		name: "after monthly allowance exhaustion",
		reply: () =>
			new Response("monthly allowance", {
				status: 429,
				headers: { "retry-after": "7200" },
			}),
		code: GOOGLE_ALLOWANCE_LIMIT_CODE,
	},
]) {
	test(`Google does not retry ${name}`, async () => {
		const { adapter, requests } = setup([reply()]);
		await assert.rejects(Array.fromAsync(adapter.stream(request)), { code });
		assert.equal(requests.length, 1);
	});
}
