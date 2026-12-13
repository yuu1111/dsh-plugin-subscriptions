import assert from "node:assert/strict";
import { beforeEach, test } from "node:test";
import { setImmediate } from "node:timers/promises";
import { Context } from "@deepseek-ai/cordis";
import type { WebRuntimeConfig } from "@deepseek-ai/dsh-web";
import { WebRuntime } from "@deepseek-ai/dsh-web";
import type { CodexSession } from "../../../src/auth/session-types.js";
import { proxyGetConfig } from "../../../src/core/http.js";
import { isRecord } from "../../../src/core/is-record.js";
import { CodexWebSearchProvider } from "../../../src/providers/codex/search.js";
import { accountHome } from "../../support/accounts.js";
import { requestBody, requestUrl } from "../../support/request-info.js";

beforeEach(async () => {
	accountHome();
	await proxyGetConfig();
});

const session: CodexSession = {
	accessToken: "secret",
	refreshToken: "refresh",
	expiresAt: Date.now() + 60_000,
	accountId: "acct-1",
};

/**
 * DSH 0.2.1-rc.2 では、実行時のプロバイダー上書き設定を `Volatile` 参照で受け取る
 * 両方が `undefined` を返すとプロバイダーを固定せず、自動選択に任せる
 * 利用可能なプロバイダーが 1 つなら選び、複数なら特定できないことを検証する
 */
function autoSelectConfig(): WebRuntimeConfig {
	return {
		searchProvider: { get: () => undefined },
		fetchProvider: { get: () => undefined },
	};
}

function searchRequest(init: RequestInit | undefined) {
	const value: unknown = JSON.parse(requestBody(init));
	assert.ok(isRecord(value));
	const { id, ...body } = value;
	assert.ok(typeof id === "string");
	return { id, body };
}

function provider(sessionFn = async () => session) {
	return new CodexWebSearchProvider({
		tokens: { session: sessionFn },
		enabled: () => true,
	});
}

void test("Codex Web Search sends the standalone contract and normalizes citations", async (t) => {
	let endpoint: string | undefined;
	let captured: RequestInit | undefined;
	t.mock.method(
		globalThis,
		"fetch",
		async (url: RequestInfo | URL, init?: RequestInit) => {
			endpoint = requestUrl(url);
			captured = init;
			return new Response(
				JSON.stringify({
					output: "Summary",
					results: [
						{ url: "https://example.com/a", title: " A ", snippet: "Snippet" },
						{ url: "https://example.com/a", title: "duplicate" },
						{
							source_url: "https://example.com/b",
							source_title: "B",
							text: "Text",
						},
						{ url: "ftp://example.com/nope" },
					],
				}),
			);
		},
	);
	const result = await provider().search({ query: "DeepSeek Harness" });
	assert.equal(endpoint, "https://chatgpt.com/backend-api/codex/alpha/search");
	assert.equal(captured?.method, "POST");
	const headers = new Headers(captured?.headers);
	assert.equal(headers.get("authorization"), "Bearer secret");
	assert.equal(headers.get("chatgpt-account-id"), "acct-1");
	assert.equal(headers.get("originator"), "codex_cli_rs");
	assert.match(String(headers.get("user-agent")), /\S/);
	const { id, body } = searchRequest(captured);
	assert.match(
		id,
		/^[0-9a-f]{8}-[0-9a-f]{4}-4[0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/,
	);
	assert.deepEqual(body, {
		model: "gpt-5.6-terra",
		input: "DeepSeek Harness",
		commands: { search_query: [{ q: "DeepSeek Harness" }] },
		settings: {
			search_context_size: "medium",
			allowed_callers: ["direct"],
			external_web_access: "live",
		},
		max_output_tokens: 2048,
	});
	assert.deepEqual(result, {
		content: "Summary",
		sources: [
			{ url: "https://example.com/a", title: "A", snippet: "Snippet" },
			{ url: "https://example.com/b", title: "B", snippet: "Text" },
		],
		truncated: false,
	});
});

void test("DSH WebRuntime caps Codex sources for the native web_search tool", async (t) => {
	const ctx = new Context();
	const web = new WebRuntime(ctx, autoSelectConfig());
	t.mock.method(
		globalThis,
		"fetch",
		async () =>
			new Response(
				JSON.stringify({
					output: "ok",
					results: [
						{ url: "https://example.com/1" },
						{ url: "https://example.com/2" },
					],
				}),
			),
	);
	web.registerSearchProvider(provider());
	assert.deepEqual(await web.search({ query: "q", maxResults: 1 }), {
		content: "ok",
		sources: [{ url: "https://example.com/1" }],
		truncated: true,
	});
	await ctx.fiber.dispose();
});

void test("Codex Web Search retries transient failures but not rate limits", async (t) => {
	t.mock.timers.enable({ apis: ["setTimeout"] });
	const requests: (RequestInit | undefined)[] = [];
	const transient = provider();
	const transport = t.mock.method(
		globalThis,
		"fetch",
		async (_url: RequestInfo | URL, init?: RequestInit) => {
			requests.push(init);
			if (requests.length === 1) {
				throw new TypeError("network");
			}
			if (requests.length === 2) {
				return new Response("temporary", { status: 503 });
			}
			return new Response(JSON.stringify({ output: "recovered", results: [] }));
		},
	);
	const result = transient.search({ query: "q" });
	await setImmediate();
	for (const [attempt, delay] of [
		[1, 100],
		[2, 200],
	] as const) {
		t.mock.timers.tick(delay - 1);
		await setImmediate();
		assert.equal(requests.length, attempt);
		t.mock.timers.tick(1);
		await setImmediate();
		assert.equal(requests.length, attempt + 1);
	}
	assert.equal((await result).content, "recovered");
	const first = searchRequest(requests[0]);
	assert.deepEqual(searchRequest(requests[1]), first);
	assert.deepEqual(searchRequest(requests[2]), first);
	await transient.search({ query: "q" });
	assert.notEqual(searchRequest(requests[3]).id, first.id);

	transport.mock.mockImplementation(
		async () => new Response("", { status: 429 }),
	);
	transport.mock.resetCalls();
	const limited = transient.search({ query: "q" });
	await assert.rejects(Promise.race([limited, setImmediate()]), {
		code: "CODEX_SEARCH_RATE_LIMIT",
	});
	assert.equal(transport.mock.callCount(), 1);
});

void test("Codex Web Search forwards cancellation to an in-flight request without retrying", async (t) => {
	const reason = new Error("cancelled by caller");
	t.mock.timers.enable({ apis: ["setTimeout"] });
	const controller = new AbortController();
	const transport = t.mock.method(
		globalThis,
		"fetch",
		async (_url: RequestInfo | URL, init?: RequestInit) => {
			controller.abort(reason);
			init?.signal?.throwIfAborted();
			return Response.json({ output: "unexpected" });
		},
	);
	const pending = provider().search({ query: "q" }, controller.signal);
	await assert.rejects(Promise.race([pending, setImmediate()]), {
		code: "CODEX_SEARCH_CANCELLED",
		cause: reason,
	});
	assert.equal(transport.mock.callCount(), 1);
});

void test("Codex Web Search cancels during backoff without waiting for the next attempt", async (t) => {
	t.mock.timers.enable({ apis: ["setTimeout"] });
	const controller = new AbortController();
	const transport = t.mock.method(
		globalThis,
		"fetch",
		async () => new Response("", { status: 503 }),
	);
	const pending = provider().search({ query: "q" }, controller.signal);
	await setImmediate();
	controller.abort();
	await assert.rejects(Promise.race([pending, setImmediate()]), {
		code: "CODEX_SEARCH_CANCELLED",
	});
	t.mock.timers.tick(100);
	await setImmediate();
	assert.equal(transport.mock.callCount(), 1);
});

void test("Codex Web Search fails before dispatch without authentication", async (t) => {
	const transport = t.mock.method(
		globalThis,
		"fetch",
		async () => new Response(),
	);
	const search = provider(async () => {
		throw new Error("logged out");
	});
	await assert.rejects(
		search.search({ query: "q" }),
		(error: unknown) =>
			(error as { code?: string }).code === "CODEX_AUTH_REQUIRED",
	);
	assert.equal(transport.mock.callCount(), 0);
});

void test("Codex Web Search rejects missing output and filters unsafe sources", async (t) => {
	const search = provider();
	const transport = t.mock.method(globalThis, "fetch", async () =>
		Response.json({ results: [] }),
	);
	await assert.rejects(search.search({ query: "q" }), {
		code: "CODEX_SEARCH_RESPONSE",
	});
	transport.mock.mockImplementation(async () =>
		Response.json({
			output: "ok",
			results: [
				{ url: "javascript:alert(1)" },
				{ url: "https://example.com", title: "bad\ncontrol" },
			],
		}),
	);
	assert.deepEqual(await search.search({ query: "q" }), {
		content: "ok",
		sources: [{ url: "https://example.com/" }],
		truncated: false,
	});
});

void test("the Codex web_search switch drives provider availability, not the host tool", () => {
	let enabled = true;
	const gated = new CodexWebSearchProvider({
		tokens: { session: async () => session },
		enabled: () => enabled,
	});
	assert.equal(gated.available(), true);
	enabled = false;
	assert.equal(gated.available(), false);
});

void test("a disabled Codex provider releases the seam instead of holding it", async (t) => {
	t.mock.method(globalThis, "fetch", async () =>
		Response.json({ output: "codex", results: [] }),
	);
	const ctx = new Context();
	const web = new WebRuntime(ctx, autoSelectConfig());
	let enabled = false;
	web.registerSearchProvider(
		new CodexWebSearchProvider({
			tokens: { session: async () => session },
			enabled: () => enabled,
		}),
	);
	await assert.rejects(
		web.search({ query: "q" }),
		(error: unknown) =>
			(error as { code?: string }).code === "WEB_PROVIDER_UNAVAILABLE",
	);

	web.registerSearchProvider({
		id: "other",
		available: () => true,
		search: async () => ({ content: "other", sources: [], truncated: false }),
	});
	assert.equal((await web.search({ query: "q" })).content, "other");
	enabled = true;
	await assert.rejects(
		web.search({ query: "q" }),
		(error: unknown) =>
			(error as { code?: string }).code === "WEB_PROVIDER_AMBIGUOUS",
	);
	await ctx.fiber.dispose();
});
