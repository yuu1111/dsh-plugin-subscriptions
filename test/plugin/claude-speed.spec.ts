import assert from "node:assert/strict";
import { test } from "node:test";
import { Context } from "@deepseek-ai/cordis";
import type { Agent } from "@deepseek-ai/dsh-agent";
import AgentRegistry from "@deepseek-ai/dsh-agent";
import type { GenerateOptions, LlmAdapter } from "@deepseek-ai/dsh-llm";
import type { ClaudeSession } from "../../src/auth/session-types.js";
import { accountModelId } from "../../src/core/account-model-id.js";
import { isRecord } from "../../src/core/is-record.js";
import * as plugin from "../../src/index.js";
import { CLAUDE_API_URL } from "../../src/providers/claude/constants.js";
import { fixtureAccounts } from "../support/accounts.js";
import { drain } from "../support/drain.js";
import { createFakeConnection } from "../support/fake-connection.js";
import { noop } from "../support/noop.js";
import { requestBody, requestUrl } from "../support/request-info.js";

void test("Claude Speed remembers model choices and clearing an independent cooldown requires re-enabling Fast", async (t) => {
	const model = "claude-opus-5-5";
	const unsupported = "claude-sonnet-5-5";
	const independent = accountModelId("b", model);
	const account: ClaudeSession = {
		accessToken: "synthetic-a",
		refreshToken: "rt",
		expiresAt: Date.now() + 86400000,
		scopes: "scope",
	};
	fixtureAccounts("claude", {
		a: account,
		b: { ...account, accessToken: "synthetic-b" },
	});
	const sent: { speed: unknown; auth: string | null }[] = [];
	let refuseFast = false;
	t.mock.method(
		globalThis,
		"fetch",
		async (input: RequestInfo | URL, init?: RequestInit) => {
			const url = requestUrl(input);
			if (url.startsWith("https://registry.npmjs.org/")) {
				return Response.json({ version: "2.1.999" });
			}
			assert.equal(url, CLAUDE_API_URL);
			const body: unknown = JSON.parse(requestBody(init));
			assert.ok(isRecord(body));
			sent.push({
				speed: body.speed,
				auth: new Headers(init?.headers).get("authorization"),
			});
			if (refuseFast && body.speed === "fast") {
				refuseFast = false;
				return new Response("Fast mode is unavailable", { status: 403 });
			}
			return new Response(
				'data: {"type":"content_block_start","index":0,"content_block":{"type":"text","text":"OK"}}\n\ndata: {"type":"message_stop"}\n\n',
			);
		},
	);
	const ctx = new Context();
	const agents = new AgentRegistry(ctx);
	let adapter: LlmAdapter | undefined;
	ctx.provide("llm", {
		registerAdapter: (_routes: string[], registered: LlmAdapter) => {
			adapter = registered;
			return Object.assign(noop, { replace: noop });
		},
	});
	const connection = createFakeConnection();
	ctx.provide("connection", connection.connection);
	const runtime = ctx.plugin(plugin, {
		providers: ["claude"],
		models: {
			claude: [
				{ id: model, inputModalities: ["text"] },
				{ id: unsupported, inputModalities: ["text"] },
			],
		},
		pool: { enabled: false },
	});
	t.after(() => runtime.dispose());
	await new Promise((resolve) => setTimeout(resolve, 50));
	assert.ok(connection.registered());
	const route = adapter;
	assert.ok(route);
	agents.enter({
		id: "child",
		ctx,
		options: { provider: "claude" },
		session: { id: "child", header: { id: "child", origin: "subagent" } },
	} as Agent);
	const call = (endpoint: string, payload: unknown) =>
		connection.handler(endpoint, payload, new AbortController().signal);
	const set = (tier: string) =>
		call("setSpeed", { sessionId: "main", model: independent, tier });
	const stream = (selected: string, session: string) =>
		drain(
			route.stream({
				provider: "claude",
				model: selected,
				messages: [],
				sessionId: session as NonNullable<GenerateOptions["sessionId"]>,
			}),
		);
	assert.ok(
		(
			await call("setProviderSettings", {
				provider: "claude",
				settings: { accounts: { b: { independentEntry: true } } },
			})
		).ok,
	);
	assert.deepEqual(
		await call("speed", { sessionId: "main", model: independent }),
		{ ok: true, value: { tier: "standard", fastModels: [model, independent] } },
	);
	assert.ok((await set("fast")).ok);
	assert.deepEqual(await call("speed", { sessionId: "fresh", model }), {
		ok: true,
		value: { tier: "fast", fastModels: [model, independent] },
	});
	await stream(model, "child");
	refuseFast = true;
	await stream(independent, "main");
	await stream(independent, "main");
	assert.ok((await set("fast")).ok);
	await stream(independent, "main");
	assert.deepEqual(sent, [
		{ speed: undefined, auth: "Bearer synthetic-a" },
		{ speed: "fast", auth: "Bearer synthetic-b" },
		{ speed: undefined, auth: "Bearer synthetic-b" },
		{ speed: undefined, auth: "Bearer synthetic-b" },
		{ speed: "fast", auth: "Bearer synthetic-b" },
	]);
});
