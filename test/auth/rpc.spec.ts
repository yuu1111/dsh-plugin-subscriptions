import assert from "node:assert/strict";
import {
	mkdirSync,
	mkdtempSync,
	readFileSync,
	rmSync,
	writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { type TestContext, test } from "node:test";
import { Context } from "@deepseek-ai/cordis";
import type { ConnectionRpcResult } from "@deepseek-ai/dsh-client-connection";
import type { SubscriptionsRpcHandler as ConnectionRpcHandler } from "../../src/auth/rpc-types.js";
import { createFakeConnection } from "../support/fake-connection.js";
import { noop } from "../support/noop.js";

process.env.DSH_HOME = mkdtempSync(join(tmpdir(), "router-rpc-test-"));

const plugin = await import("../../src/index.js");

/**
 * fetch の第 1 引数からリクエスト URL を取り出す
 *
 * @param input - fetch に渡された入力
 * @returns URL 文字列
 */
function requestUrl(input: RequestInfo | URL): string {
	if (typeof input === "string") {
		return input;
	}
	if (input instanceof URL) {
		return input.href;
	}
	return input.url;
}

interface FakeStore {
	readImage(
		ref: unknown,
		signal?: AbortSignal,
	): Promise<{ ref: unknown; data: Uint8Array }>;
}

/**
 * テスト用の llm と接続（必要に応じて添付サービスも）でプラグインをマウントし、RPC ハンドラーを返す
 */
async function mount(
	t: TestContext,
	attachments?: FakeStore,
	config: import("../../src/index.js").Config = { providers: ["codex"] },
	registeredProviders: string[] = [],
): Promise<ConnectionRpcHandler> {
	const ctx = new Context();
	ctx.provide("llm", {
		registerAdapter: (providers: string[]) => {
			registeredProviders.push(...providers);
			return Object.assign(noop, { replace: noop });
		},
	});
	const fake = createFakeConnection();
	ctx.provide("connection", fake.connection);
	if (attachments !== undefined) {
		ctx.provide("attachments", attachments);
	}
	const originalFetch = globalThis.fetch;
	const unexpectedRequests: string[] = [];
	globalThis.fetch = async (input, init) => {
		const url = requestUrl(input);
		const method =
			init?.method ?? (input instanceof Request ? input.method : "GET");
		if (
			method === "GET" &&
			(url === "https://registry.npmjs.org/@openai%2fcodex/latest" ||
				/^https:\/\/chatgpt\.com\/backend-api\/codex\/models\?client_version=\d+\.\d+\.\d+$/.test(
					url,
				))
		) {
			return new Response(null, { status: 503 });
		}
		unexpectedRequests.push(`${method} ${url}`);
		throw new Error("Unexpected request in RPC fixture");
	};
	const runtime = ctx.plugin(plugin, config);
	t.after(async () => {
		try {
			await runtime.dispose();
		} finally {
			globalThis.fetch = originalFetch;
			assert.deepEqual(
				unexpectedRequests,
				[],
				"RPC fixture must not attempt unspecified external requests",
			);
		}
	});
	await new Promise((resolve) => setTimeout(resolve, 50));
	assert.ok(fake.registered(), "the subscriptions-auth routes were registered");
	return fake.handler;
}

const REF = {
	attachmentId: "att-1",
	mediaType: "image/png",
	bytes: 2,
	width: 1,
	height: 1,
};

void test("GLM login status exposes the YAML default, and an explicit login selection overrides it", async (t) => {
	const handler = await mount(t, undefined, {
		providers: ["glm"],
		glm: { station: "zai" },
	});
	const signal = new AbortController().signal;
	const status = await handler("status", {}, signal);
	assert.ok(status.ok);
	assert.equal(
		(status.value as { providers: { glm: { glmStation?: string } } }).providers
			.glm.glmStation,
		"zai",
	);
	const requests: unknown[] = [];
	t.mock.method(
		globalThis,
		"fetch",
		async (input: RequestInfo | URL, init?: RequestInit) => {
			assert.equal(
				new URL(requestUrl(input)).pathname,
				"/api/v1/oauth/cli/init",
			);
			requests.push(JSON.parse(String(init?.body)));
			return Response.json({
				code: 0,
				data: {
					flow_id: "glm-fixture",
					authorize_url: "https://example.invalid/glm",
					poll_interval_sec: 60,
				},
			});
		},
	);
	for (const input of [undefined, "bigmodel"]) {
		const result = await handler(
			"login",
			{ provider: "glm", ...(input === undefined ? {} : { input }) },
			signal,
		);
		assert.equal(result.ok, true, JSON.stringify(result));
		assert.equal(
			(await handler("cancel", { provider: "glm" }, signal)).ok,
			true,
		);
	}
	assert.deepEqual(requests, [{ provider: "zai" }, { provider: "bigmodel" }]);
});

void test("legacy Antigravity configuration does not expose an active provider", async (t) => {
	const routes: string[] = [];
	const handler = await mount(
		t,
		undefined,
		{
			providers: ["antigravity", "codex"],
			antigravity: { onboard: false },
		},
		routes,
	);
	const signal = new AbortController().signal;
	assert.deepEqual(routes, ["codex"]);
	const status = await handler("status", {}, signal);
	assert.ok(status.ok);
	assert.ok(
		status.value &&
			typeof status.value === "object" &&
			"providers" in status.value,
	);
	assert.ok(
		status.value.providers && typeof status.value.providers === "object",
	);
	assert.equal(Object.hasOwn(status.value.providers, "antigravity"), false);
	for (const [endpoint, extra] of [
		["login", {}],
		["setProviderEnabled", { enabled: true }],
	] as const) {
		const result = await handler(
			endpoint,
			{ provider: "antigravity", ...extra },
			signal,
		);
		assert.equal(result.ok, false);
		assert.equal(result.error.code, "bad-request");
	}
});

void test("pool cooldown only changes after the override is saved", async (t) => {
	const path = join(
		process.env.DSH_HOME as string,
		"plugins",
		"subscriptions",
		"pool-cooldown.json",
	);
	const handler = await mount(t);
	const signal = new AbortController().signal;
	const status = async () => {
		const result = await handler("status", {}, signal);
		assert.ok(result.ok);
		return (result.value as { poolCooldown: boolean }).poolCooldown;
	};
	assert.equal(await status(), true);
	mkdirSync(path, { recursive: true });
	t.after(() => rmSync(path, { recursive: true, force: true }));
	const failed = await handler("setPoolCooldown", { enabled: false }, signal);
	assert.equal(failed.ok, false);
	if (!failed.ok) {
		assert.equal(failed.error.code, "internal");
	}
	assert.equal(await status(), true);
	rmSync(path, { recursive: true });
	assert.deepEqual(
		await handler("setPoolCooldown", { enabled: false }, signal),
		{
			ok: true,
			value: { ok: true, cooldown: false },
		},
	);
	assert.equal(await status(), false);
	assert.deepEqual(JSON.parse(readFileSync(path, "utf8")), { cooldown: false });
});

async function call(
	handler: ConnectionRpcHandler,
	payload: unknown,
): Promise<ConnectionRpcResult<unknown>> {
	return handler("image", payload, new AbortController().signal);
}

void test("image endpoint: base64 round trip through the attachment store", async (t) => {
	const seen: unknown[] = [];
	const handler = await mount(t, {
		readImage: (ref) => {
			seen.push(ref);
			return Promise.resolve({ ref, data: new Uint8Array([104, 105]) });
		},
	});
	const result = await call(handler, REF);
	assert.deepEqual(result, {
		ok: true,
		value: { mediaType: "image/png", dataBase64: "aGk=" },
	});
	assert.deepEqual(
		seen,
		[REF],
		"the full validated reference reaches readImage",
	);
});

void test("image endpoint: no attachment service → internal error result", async (t) => {
	const handler = await mount(t);
	const result = await call(handler, REF);
	assert.equal(result.ok, false);
	if (!result.ok) {
		assert.equal(result.error.code, "internal");
		assert.match(result.error.message, /no attachment service/);
	}
});

void test("image endpoint: read failure → internal error result with the message", async (t) => {
	const handler = await mount(t, {
		readImage: () => Promise.reject(new Error("digest mismatch")),
	});
	const result = await call(handler, REF);
	assert.equal(result.ok, false);
	if (!result.ok) {
		assert.equal(result.error.code, "internal");
		assert.match(result.error.message, /digest mismatch/);
	}
});

void test("image endpoint: payload validation", async (t) => {
	const handler = await mount(t, {
		readImage: () => Promise.reject(new Error("unused")),
	});
	const bad = [
		[{}, /attachmentId/],
		[{ ...REF, attachmentId: "" }, /attachmentId/],
		[{ ...REF, mediaType: "image/tiff" }, /mediaType/],
		[{ ...REF, bytes: 0 }, /bytes/],
		[{ ...REF, width: 1.5 }, /width/],
		[{ ...REF, name: 7 }, /name/],
		["nope", /object/],
	] as const;
	for (const [payload, pattern] of bad) {
		const result = await call(handler, payload);
		assert.equal(result.ok, false, JSON.stringify(payload));
		if (!result.ok) {
			assert.equal(result.error.code, "bad-request");
			assert.match(result.error.message, pattern);
		}
	}
});

void test("video endpoint: base64 round trip from the videos directory", async (t) => {
	const videosDir = join(
		process.env.DSH_HOME as string,
		"plugins",
		"subscriptions",
		"videos",
	);
	mkdirSync(videosDir, { recursive: true });
	writeFileSync(join(videosDir, "clip.mp4"), Buffer.from("hi"));
	const handler = await mount(t);
	const result = await handler(
		"video",
		{ name: "clip.mp4" },
		new AbortController().signal,
	);
	assert.deepEqual(result, {
		ok: true,
		value: { mediaType: "video/mp4", dataBase64: "aGk=" },
	});
});

void test("video endpoint: name validation and missing file", async (t) => {
	const handler = await mount(t);
	const bad = [
		{},
		{ name: "" },
		{ name: "clip.webm" },
		{ name: "../escape.mp4" },
		{ name: "a/b.mp4" },
		"nope",
	];
	for (const payload of bad) {
		const result = await handler(
			"video",
			payload,
			new AbortController().signal,
		);
		assert.equal(result.ok, false, JSON.stringify(payload));
		if (!result.ok) {
			assert.equal(result.error.code, "bad-request");
		}
	}
	const missing = await handler(
		"video",
		{ name: "absent.mp4" },
		new AbortController().signal,
	);
	assert.equal(missing.ok, false);
	if (!missing.ok) {
		assert.equal(missing.error.code, "internal");
	}
});

void test("speed endpoints: per-session tier round trip and payload validation", async (t) => {
	const handler = await mount(t);
	const signal = new AbortController().signal;
	assert.deepEqual(await handler("speed", { sessionId: "s1" }, signal), {
		ok: true,
		value: { tier: "standard", fastModels: [] },
	});
	assert.deepEqual(
		await handler("setSpeed", { sessionId: "s1", tier: "fast" }, signal),
		{
			ok: true,
			value: { ok: true },
		},
	);
	assert.deepEqual(await handler("speed", { sessionId: "s1" }, signal), {
		ok: true,
		value: { tier: "fast", fastModels: [] },
	});
	assert.deepEqual(await handler("speed", { sessionId: "s2" }, signal), {
		ok: true,
		value: { tier: "standard", fastModels: [] },
	});
	await handler("setSpeed", { sessionId: "s1", tier: "standard" }, signal);
	assert.deepEqual(await handler("speed", { sessionId: "s1" }, signal), {
		ok: true,
		value: { tier: "standard", fastModels: [] },
	});

	const bad = [
		["speed", {}, /sessionId/],
		["speed", "nope", /object/],
		["setSpeed", { sessionId: "s1" }, /tier/],
		["setSpeed", { sessionId: "s1", tier: "ludicrous" }, /tier/],
	] as const;
	for (const [endpoint, payload, pattern] of bad) {
		const result = await handler(endpoint, payload, signal);
		assert.equal(result.ok, false, JSON.stringify(payload));
		if (!result.ok) {
			assert.equal(result.error.code, "bad-request");
			assert.match(result.error.message, pattern);
		}
	}
});

void test("status endpoint: one corrupt provider entry degrades alone, others still report", async (t) => {
	const { mkdirSync: mkDir } = await import("node:fs");
	const home = process.env.DSH_HOME as string;
	mkDir(join(home, "plugins", "subscriptions"), { recursive: true });
	writeFileSync(
		join(home, "plugins", "subscriptions", "auth.json"),
		JSON.stringify({
			codex: {
				default: "acct-1",
				accounts: {
					"acct-1": {
						accessToken: "at",
						refreshToken: "rt",
						expiresAt: Date.now() + 3600_000,
						accountId: "acct-1",
					},
				},
			},
			claude: {
				default: "corrupt",
				accounts: {
					corrupt: { accessToken: "", refreshToken: "", expiresAt: 0 },
				},
			},
		}),
		{ mode: 0o600 },
	);
	const handler = await mount(t);
	const result = await handler("status", {}, new AbortController().signal);
	assert.ok(result.ok, "the status call itself must succeed");
	if (!result.ok) {
		return;
	}
	const providers = (
		result.value as {
			providers: Record<string, { accounts: unknown[]; detail?: string }>;
		}
	).providers;
	assert.ok(providers.codex, "codex is reported");
	assert.ok(providers.claude, "claude is reported");
	assert.equal(
		providers.codex.accounts.length,
		1,
		"codex still reports its account",
	);
	assert.equal(
		providers.claude.accounts.length,
		0,
		"the corrupt claude entry is skipped",
	);
});
