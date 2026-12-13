import assert from "node:assert/strict";
import { afterEach, test } from "node:test";
import type {
	GenerateOptions,
	Message,
	StreamChunk,
} from "@deepseek-ai/dsh-llm";
import { MessageId, ToolCallId } from "@deepseek-ai/dsh-llm";
import type { AntigravitySession } from "../../../src/auth/session-types.js";
import {
	deleteAccountSession,
	saveAccountSession,
} from "../../../src/auth/store.js";
import type { CompatibleMessage } from "../../../src/core/compat.js";
import { defined } from "../../../src/core/defined.js";
import { AntigravityAdapter } from "../../../src/providers/antigravity/adapter.js";
import { fetchAntigravityModels } from "../../../src/providers/antigravity/catalog.js";
import {
	ANTIGRAVITY_AUTHORIZE_URL,
	ANTIGRAVITY_TOKEN_URL,
	ANTIGRAVITY_USERINFO_URL,
} from "../../../src/providers/antigravity/config.js";
import {
	antigravityFlow,
	exchangeAntigravityCode,
	refreshAntigravity,
} from "../../../src/providers/antigravity/oauth.js";
import { requestAntigravityContent } from "../../../src/providers/antigravity/request.js";
import { fetchAntigravityUsage } from "../../../src/providers/antigravity/usage.js";
import type { CatalogSnapshot } from "../../../src/providers/base/catalog-cache.js";
import { streamAntigravity } from "../../../src/translate/antigravity/stream.js";
import { toAntigravityRequest } from "../../../src/translate/antigravity/translate.js";
import {
	resolveImages,
	type TranslatableBlock,
	type TranslatableMessage,
} from "../../../src/translate/resolved.js";
import { fixtureAccounts } from "../../support/accounts.js";
import { adapterDefaults } from "../../support/adapter.js";
import { drain as drainStream } from "../../support/drain.js";
import { noop, noopAsync } from "../../support/noop.js";
import { requestBody, requestUrl } from "../../support/request-info.js";

const originalFetch = globalThis.fetch;
afterEach(() => {
	globalThis.fetch = originalFetch;
});

const oauth = {
	clientId: "test-client.apps.example.invalid",
	clientSecret: "test-secret",
};
const runtime = {
	baseURL: "https://antigravity.example.invalid",
	onboard: false,
};
const session: AntigravitySession = {
	accessToken: "access-token",
	refreshToken: "refresh-token",
	expiresAt: Date.now() + 3_600_000,
	projectId: "project-123",
	account: "user@example.invalid",
	plan: "AI Pro",
};

interface RecordedCall {
	url: string;
	init?: RequestInit;
}

/**
 * URL ごとに応答を切り替え、呼び出しを記録するテスト用の fetch
 */
function routed(
	routes: Record<string, unknown>,
	calls: RecordedCall[] = [],
): typeof fetch {
	return async (input, init) => {
		const url = requestUrl(input);
		calls.push({ url, ...(init === undefined ? {} : { init }) });
		const value = routes[url];
		if (value instanceof Response) {
			return value;
		}
		if (value === undefined) {
			throw new Error(`unexpected fetch ${url}`);
		}
		return new Response(JSON.stringify(value), {
			status: 200,
			headers: { "content-type": "application/json" },
		});
	};
}

function dictOf(value: unknown): Record<string, unknown> {
	assert.ok(
		typeof value === "object" && value !== null && !Array.isArray(value),
	);
	return Object.fromEntries(Object.entries(value));
}

function firstDeclaration(payload: ReturnType<typeof toAntigravityRequest>) {
	const declaration = payload.request.tools?.[0]?.functionDeclarations[0];
	assert.ok(declaration);
	return declaration;
}

function message(
	role: TranslatableMessage["role"],
	content: TranslatableBlock[],
	source?: Message["source"],
): TranslatableMessage {
	return {
		id: MessageId(`m-${Math.random().toString(36).slice(2)}`),
		role,
		content,
		source:
			source ??
			(role === "assistant"
				? { kind: "model", provider: "antigravity", model: "gemini-3-flash" }
				: { kind: "user" }),
	};
}

function options(messages: Message[]): GenerateOptions {
	return {
		provider: "antigravity",
		model: "gemini-3-flash",
		messages,
		system: "Be useful.",
		maxTokens: 2048,
		temperature: 0.2,
		tools: [
			{
				name: "bash",
				description: "run a command",
				parameters: { type: "object", properties: { cmd: { type: "string" } } },
			},
		],
	};
}

void test("Antigravity OAuth URL uses Google PKCE, offline access, and distinct Antigravity scopes", () => {
	const flow = antigravityFlow(oauth);
	const url = new URL(
		flow.buildAuthorizeUrl({
			redirectUri: "http://localhost:51121/oauth-callback",
			state: "state-1",
			nonce: "nonce-1",
			pkce: { verifier: "verifier", challenge: "challenge" },
		}),
	);
	assert.equal(url.origin + url.pathname, ANTIGRAVITY_AUTHORIZE_URL);
	assert.equal(url.searchParams.get("client_id"), oauth.clientId);
	assert.equal(url.searchParams.get("access_type"), "offline");
	assert.equal(url.searchParams.get("code_challenge_method"), "S256");
	assert.match(url.searchParams.get("scope") ?? "", /experimentsandconfigs/);
	assert.doesNotMatch(url.searchParams.get("scope") ?? "", /gemini-cli/i);
});

void test("exchangeAntigravityCode stores tokens, project, account, and plan without real credentials", async () => {
	const calls: RecordedCall[] = [];
	globalThis.fetch = routed(
		{
			[ANTIGRAVITY_TOKEN_URL]: {
				access_token: "fresh-access",
				refresh_token: "fresh-refresh",
				expires_in: 3600,
				scope: "scope-a",
			},
			[`${runtime.baseURL}/v1internal:loadCodeAssist`]: {
				cloudaicompanionProject: "project-live",
				paidTier: { name: "Google AI Pro" },
			},
			[ANTIGRAVITY_USERINFO_URL]: { email: "person@example.invalid" },
		},
		calls,
	);

	const result = await exchangeAntigravityCode(
		"code-1",
		"verifier-1",
		"http://localhost:51121/oauth-callback",
		oauth,
		runtime,
	);
	assert.equal(result.accessToken, "fresh-access");
	assert.equal(result.refreshToken, "fresh-refresh");
	assert.equal(result.projectId, "project-live");
	assert.equal(result.account, "person@example.invalid");
	assert.equal(result.plan, "Google AI Pro");
	const [tokenCall] = calls;
	assert.ok(tokenCall);
	const tokenForm = new URLSearchParams(requestBody(tokenCall.init));
	assert.equal(tokenForm.get("client_id"), oauth.clientId);
	assert.equal(tokenForm.get("client_secret"), oauth.clientSecret);
	assert.equal(tokenForm.get("code_verifier"), "verifier-1");
});

void test("refreshAntigravity preserves a rotating-token omission and account metadata", async () => {
	const calls: RecordedCall[] = [];
	globalThis.fetch = routed(
		{
			[ANTIGRAVITY_TOKEN_URL]: { access_token: "renewed", expires_in: 1800 },
		},
		calls,
	);
	const result = await refreshAntigravity(session, oauth);
	assert.equal(result.accessToken, "renewed");
	assert.equal(result.refreshToken, session.refreshToken);
	assert.equal(result.projectId, session.projectId);
	assert.equal(result.account, session.account);
	const [refreshCall] = calls;
	assert.ok(refreshCall);
	const form = new URLSearchParams(requestBody(refreshCall.init));
	assert.equal(form.get("grant_type"), "refresh_token");
	assert.equal(form.get("refresh_token"), session.refreshToken);
});

void test("discovery corrects a stale Gemini label without adding, hiding or rewriting any service ID", async () => {
	const listed = {
		"gemini-2.5-flash-lite": {
			displayName: "Gemini 3.5 Flash Lite",
			model: "MODEL_GOOGLE_GEMINI_2_5_FLASH_LITE",
		},
		"gemini-3.8-flash-tiered": {
			displayName: "Tiered",
			model: "MODEL_PLACEHOLDER_M322",
		},
		"gemini-3-flash": {
			displayName: "Keep upstream label",
			model: "MODEL_GOOGLE_GEMINI_2_5_FLASH",
		},
	};
	globalThis.fetch = routed({
		[`${runtime.baseURL}/v1internal:fetchAvailableModels`]: {
			models: listed,
		},
	});
	const result = await fetchAntigravityModels(session, runtime);
	assert.deepEqual(
		result.map((m) => m.id),
		Object.keys(listed),
	);
	assert.deepEqual(
		result.map((m) => m.name),
		["Gemini 2.5 Flash Lite", "Tiered", "Keep upstream label"],
	);
});

void test("model discovery and quota display map fetchAvailableModels data", async () => {
	const modelsURL = `${runtime.baseURL}/v1internal:fetchAvailableModels`;
	const loadURL = `${runtime.baseURL}/v1internal:loadCodeAssist`;
	const modelsPayload = {
		models: {
			"gemini-3-flash": {
				displayName: "Gemini 3 Flash",
				inputTokenLimit: 500_000,
				quotaInfo: {
					remainingFraction: 0.7,
					resetTime: "2026-08-24T00:00:00Z",
				},
				weeklyQuotaInfo: {
					remainingFraction: 0.4,
					resetTime: "2026-08-30T00:00:00Z",
				},
			},
		},
	};
	globalThis.fetch = routed({
		[modelsURL]: modelsPayload,
		[loadURL]: {
			paidTier: { name: "AI Ultra", availableCredits: [{ creditAmount: 42 }] },
		},
	});
	const models = await fetchAntigravityModels(session, runtime);
	assert.deepEqual(models, [
		{
			id: "gemini-3-flash",
			antigravity: { visible: true },
			name: "Gemini 3 Flash",
			contextWindow: 500_000,
			inputModalities: ["text", "image"],
		},
	]);
	const usage = await fetchAntigravityUsage(session, runtime);
	assert.equal(usage.supported, true);
	assert.equal(usage.plan, "AI Ultra · 42 credits");
	assert.deepEqual(
		usage.windows?.map((window) => [
			window.kind,
			window.scope,
			Math.round(window.usedPercent),
		]),
		[
			["other", "gemini-3-flash", 30],
			["weekly", "gemini-3-flash", 60],
		],
	);
});

void test("request conversion carries system, images, tools, tool results, and signed tool replay", () => {
	const assistantSource = {
		kind: "model" as const,
		provider: "antigravity",
		model: "gemini-3-flash",
		replayState: {
			response: { kind: "antigravity", version: 1 },
			blocks: [{}, { thoughtSignature: "signed-thought" }],
		},
	};
	const messages: TranslatableMessage[] = [
		message("user", [{ type: "text", text: "inspect" }]),
		message(
			"assistant",
			[
				{ type: "text", text: "running" },
				{
					type: "tool-call",
					id: ToolCallId("call-1"),
					name: "bash",
					arguments: '{"cmd":"ls"}',
				},
			],
			assistantSource,
		),
		message(
			"user",
			[
				{
					type: "tool-result",
					toolCallId: ToolCallId("call-1"),
					content: [{ type: "text", text: '{"ok":true}' }],
				},
			],
			{ kind: "tool", callId: ToolCallId("call-1") },
		),
		{
			role: "user",
			content: [
				{ type: "image", mediaType: "image/png", dataBase64: "aGVsbG8=" },
			],
		},
	];
	const payload = toAntigravityRequest(
		options([]),
		messages,
		"project-123",
		false,
		"gemini-3-flash",
	);
	assert.equal(payload.project, "project-123");
	assert.equal(payload.request.systemInstruction?.parts[0]?.text, "Be useful.");
	assert.equal(
		payload.request.tools?.[0]?.functionDeclarations[0]?.name,
		"bash",
	);
	const modelParts =
		payload.request.contents.find((content) => content.role === "model")
			?.parts ?? [];
	assert.equal(modelParts[1]?.functionCall?.name, "bash");
	assert.equal(modelParts[1]?.thoughtSignature, "signed-thought");
	const result = payload.request.contents
		.flatMap((content) => content.parts)
		.find((part) => part.functionResponse);
	assert.deepEqual(result?.functionResponse?.response, { ok: true });

	for (const [content, expected] of [
		['["one","two"]', { output: ["one", "two"] }],
		["null", { output: null }],
		["42", { output: 42 }],
	] as const) {
		const resultPayload = toAntigravityRequest(
			options([]),
			[
				message("assistant", [
					{
						type: "tool-call",
						id: ToolCallId("array-call"),
						name: "bash",
						arguments: "{}",
					},
				]),
				message("user", [
					{
						type: "tool-result",
						toolCallId: ToolCallId("array-call"),
						content: [{ type: "text", text: content }],
					},
				]),
			],
			"project-123",
			false,
			"gemini-3-flash",
		);
		const resultPart = resultPayload.request.contents
			.flatMap((entry) => entry.parts)
			.find((part) => part.functionResponse);
		assert.deepEqual(resultPart?.functionResponse?.response, expected);
	}
	const image = payload.request.contents
		.flatMap((content) => content.parts)
		.find((part) => part.inlineData);
	assert.equal(image?.inlineData?.data, "aGVsbG8=");
});

void test("first-class harness tool messages become correlated function responses", async () => {
	const messages = await resolveImages(
		[
			message("assistant", [
				{
					type: "tool-call",
					id: ToolCallId("current-call"),
					name: "bash",
					arguments: "{}",
				},
			]),
			{
				role: "tool",
				toolCallId: "current-call",
				content: [{ type: "text", text: "done" }],
			},
		],
		undefined,
	);
	const parts = toAntigravityRequest(
		options([]),
		messages,
		"project-123",
		false,
		"gemini-3-flash",
	).request.contents.flatMap((entry) => entry.parts);
	assert.deepEqual(parts[1]?.functionResponse, {
		id: "current-call",
		name: "bash",
		response: { output: "done" },
	});
});

void test("failed tool results preserve their error flag in current and legacy histories", async () => {
	for (const text of [
		"permission denied",
		'{"error":"denied","isError":false}',
		'["denied"]',
	]) {
		const content = [{ type: "text" as const, text }];
		const results: CompatibleMessage[] = [
			{ role: "tool", toolCallId: "failed-call", isError: true, content },
			{
				role: "user",
				content: [
					{
						type: "tool-result",
						toolCallId: ToolCallId("failed-call"),
						isError: true,
						content,
					},
				],
			},
		];
		for (const result of results) {
			const history = [
				message("assistant", [
					{
						type: "tool-call",
						id: ToolCallId("failed-call"),
						name: "bash",
						arguments: "{}",
					},
				]),
				result,
			];
			const messages = await resolveImages(history, undefined);
			const parts = toAntigravityRequest(
				options([]),
				messages,
				"project-123",
				false,
				"gemini-3-flash",
			).request.contents.flatMap((entry) => entry.parts);
			assert.equal(
				parts[1]?.functionResponse?.response.isError,
				true,
				`${result.role}: ${text}`,
			);
		}
	}
});

void test("stream translator emits reasoning, text, tool call, usage, finish, and replay signature", async () => {
	const frame = {
		response: {
			candidates: [
				{
					content: {
						parts: [
							{ thought: true, text: "think", thoughtSignature: "sig-1" },
							{ text: "answer" },
							{
								functionCall: {
									id: "call-7",
									name: "bash",
									args: { cmd: "pwd" },
								},
								thoughtSignature: "sig-2",
							},
						],
					},
					finishReason: "STOP",
				},
			],
			usageMetadata: {
				promptTokenCount: 10,
				cachedContentTokenCount: 2,
				candidatesTokenCount: 4,
				thoughtsTokenCount: 1,
			},
		},
	};
	const chunks = await Array.fromAsync(
		streamAntigravity(byteStream(`data: ${JSON.stringify(frame)}\n\n`), noop),
	);
	assert.deepEqual(
		chunks.map((chunk) => chunk.type),
		[
			"block-start",
			"reasoning-delta",
			"block-start",
			"text-delta",
			"block-start",
			"tool-call-delta",
			"block-end",
			"block-end",
			"block-end",
			"usage",
			"finish",
		],
	);
	const usage = chunks.find((chunk) => chunk.type === "usage");
	assert.deepEqual(usage?.usage, {
		inputTokens: 8,
		outputTokens: 4,
		cacheReadTokens: 2,
		reasoningTokens: 1,
	});
	const finish = chunks.find((chunk) => chunk.type === "finish");
	assert.equal(finish?.reason.kind, "tool-calls");
	const replay =
		finish?.type === "finish"
			? (finish.replayState as { blocks?: unknown[] } | undefined)
			: undefined;
	assert.deepEqual(replay?.blocks, [
		{ thoughtSignature: "sig-1" },
		{},
		{ thoughtSignature: "sig-2" },
	]);
});

function byteStream(text: string): ReadableStream<Uint8Array> {
	return new ReadableStream({
		start(controller) {
			controller.enqueue(new TextEncoder().encode(text));
			controller.close();
		},
	});
}

void test("streamGenerateContent SSE and generateContent URL/forwarding are both supported", async () => {
	const streamed: StreamChunk[] = [];
	const frame = {
		response: {
			candidates: [
				{ content: { parts: [{ text: "ok" }] }, finishReason: "STOP" },
			],
		},
	};
	for await (const chunk of streamAntigravity(
		byteStream(`data: ${JSON.stringify(frame)}\n\n`),
		noop,
	)) {
		streamed.push(chunk);
	}
	assert.deepEqual(
		streamed.map((chunk) => chunk.type),
		["block-start", "text-delta", "block-end", "finish"],
	);

	const payload = toAntigravityRequest(
		options([]),
		[message("user", [{ type: "text", text: "hi" }])],
		session.projectId,
		false,
		"gemini-3-flash",
	);
	for (const [stream, endpoint] of [
		[true, "streamGenerateContent?alt=sse"],
		[false, "generateContent"],
	] as const) {
		const url = `${runtime.baseURL}/v1internal:${endpoint}`;
		const calls: RecordedCall[] = [];
		globalThis.fetch = routed({ [url]: { response: {} } }, calls);
		await requestAntigravityContent(session, payload, stream, runtime);
		assert.equal(calls[0]?.url, url);
		assert.equal(calls[0]?.init?.method, "POST");
		assert.equal(
			new Headers(calls[0]?.init?.headers).get("authorization"),
			"Bearer access-token",
		);
	}
});

void test("local merge preserves explicit Hub UA for catalog, usage and generation", async () => {
	const { antigravityQuotaSummary } = await import(
		"../../fixtures/antigravity-quota-summary.js"
	);
	const hubRuntime = { ...runtime, userAgent: "antigravity/hub/2.29.0" };
	const calls: RecordedCall[] = [];
	globalThis.fetch = routed(
		{
			[`${runtime.baseURL}/v1internal:fetchAvailableModels`]: {
				models: { "gemini-4-argon-high": {} },
			},
			[`${runtime.baseURL}/v1internal:retrieveUserQuotaSummary`]:
				antigravityQuotaSummary(),
			[`${runtime.baseURL}/v1internal:loadCodeAssist`]: {},
			[`${runtime.baseURL}/v1internal:generateContent`]: { response: {} },
		},
		calls,
	);
	await fetchAntigravityModels(session, hubRuntime);
	await fetchAntigravityUsage(session, hubRuntime);
	await requestAntigravityContent(
		session,
		toAntigravityRequest(
			options([]),
			[message("user", [{ type: "text", text: "hi" }])],
			session.projectId,
			false,
			"gemini-3-flash",
		),
		false,
		hubRuntime,
	);
	assert.equal(calls.length, 4);
	for (const call of calls) {
		assert.equal(
			new Headers(call.init?.headers).get("user-agent"),
			hubRuntime.userAgent,
		);
	}
});

/**
 * OAuth、実際のサブスクリプション API に接続しないテスト用アカウント
 */
function accountTokens(
	refresh: (value: AntigravitySession) => Promise<AntigravitySession> = async (
		value,
	) => value,
) {
	const accounts = new Map<string, AntigravitySession>([
		[
			"alice",
			{
				...session,
				account: "alice",
				accessToken: "alice",
				projectId: "project-alice",
			},
		],
		[
			"bob",
			{
				...session,
				account: "bob",
				accessToken: "bob",
				projectId: "project-bob",
			},
		],
	]);
	return fixtureAccounts("antigravity", Object.fromEntries(accounts), refresh);
}

void test("Antigravity discovery retains valid output caps without confusing maxTokens with output tokens", async () => {
	const invalid = [
		undefined,
		null,
		0,
		-1,
		1.5,
		"65535",
		Number.MAX_SAFE_INTEGER + 1,
	];
	globalThis.fetch = routed({
		[`${runtime.baseURL}/v1internal:fetchAvailableModels`]: {
			models: {
				"gemini-3.1-pro-low": { maxTokens: 1048576, maxOutputTokens: 65535 },
				"gpt-oss-120b-medium": { maxTokens: 131072, maxOutputTokens: 32768 },
				...Object.fromEntries(
					invalid.map((value, index) => [
						`invalid-${index}`,
						{ maxTokens: 131072, maxOutputTokens: value },
					]),
				),
			},
		},
	});
	const models = await fetchAntigravityModels(session, runtime);
	assert.equal(models[0]?.maxOutputTokens, 65535);
	assert.equal(models[1]?.maxOutputTokens, 32768);
	for (const model of models.slice(2)) {
		assert.equal(Object.hasOwn(model, "maxOutputTokens"), false);
	}
});

void test("Antigravity resolves per-model output defaults and bounds configured defaults to the catalog", async () => {
	const tokens = accountTokens();
	const limits: Record<string, number> = {
		"gemini-3.1-pro-low": 65535,
		"gpt-oss-120b-medium": 32768,
		"claude-sonnet-4-6": 64000,
		"gemini-3-flash": 65536,
		"gemini-3.1-flash-lite": 4096,
	};
	let fetches = 0;
	globalThis.fetch = async () => {
		fetches++;
		return Response.json({
			models: Object.fromEntries(
				Object.entries(limits).map(([id, maxOutputTokens]) => [
					id,
					{ maxOutputTokens },
				]),
			),
		});
	};
	const adapter = new AntigravityAdapter({
		...adapterDefaults,
		tokens,
		models: [],
		discovery: true,
		streamIdleTimeoutMs: 1000,
		runtime,
	});
	for (const [model, limit] of Object.entries(limits)) {
		const info = await adapter.resolveOwnModel("antigravity", model, "alice");
		assert.equal(info.defaultMaxTokens, limit);
		const payload = toAntigravityRequest(
			{ ...options([]), model, maxTokens: info.defaultMaxTokens },
			[],
			session.projectId,
			true,
			model,
		);
		assert.equal(payload.request.generationConfig?.maxOutputTokens, limit);
	}
	assert.equal(fetches, 1, "successive model resolutions reuse the catalog");
	const configured = new AntigravityAdapter({
		...adapterDefaults,
		tokens,
		discovery: true,
		streamIdleTimeoutMs: 1000,
		runtime,
		models: [
			{ id: "gemini-3.1-pro-low", maxTokens: 8192 },
			{ id: "gpt-oss-120b-medium", maxTokens: 65536 },
		],
	});
	assert.equal(
		(
			await configured.resolveOwnModel(
				"antigravity",
				"gemini-3.1-pro-low",
				"alice",
			)
		).defaultMaxTokens,
		8192,
	);
	assert.equal(
		(
			await configured.resolveOwnModel(
				"antigravity",
				"gpt-oss-120b-medium",
				"alice",
			)
		).defaultMaxTokens,
		32768,
	);
});

void test("Antigravity output defaults remain account-scoped", async () => {
	const tokens = accountTokens();
	globalThis.fetch = async (_input, init) =>
		Response.json({
			models: {
				shared: {
					maxOutputTokens:
						new Headers(init?.headers).get("authorization") === "Bearer alice"
							? 65535
							: 32768,
				},
			},
		});
	const adapter = new AntigravityAdapter({
		...adapterDefaults,
		tokens,
		models: [],
		discovery: true,
		streamIdleTimeoutMs: 1000,
		runtime,
	});
	assert.equal(
		(await adapter.resolveOwnModel("antigravity", "shared", "alice"))
			.defaultMaxTokens,
		65535,
	);
	assert.equal(
		(await adapter.resolveOwnModel("antigravity", "shared", "bob"))
			.defaultMaxTokens,
		32768,
	);
});

void test("Antigravity uses persisted output limits after restart without a network request", async () => {
	const tokens = accountTokens();
	let saved: CatalogSnapshot | undefined;
	const catalogStore = {
		load: async () => saved,
		save: async (snapshot: CatalogSnapshot) => {
			saved = structuredClone(snapshot);
		},
		clear: async () => {
			saved = undefined;
		},
	};
	globalThis.fetch = async () =>
		Response.json({
			models: { "gemini-3.1-pro-low": { maxOutputTokens: 65535 } },
		});
	const initial = new AntigravityAdapter({
		...adapterDefaults,
		tokens,
		models: [],
		discovery: true,
		streamIdleTimeoutMs: 1000,
		runtime,
		catalogStore,
	});
	assert.equal(
		(
			await initial.resolveOwnModel(
				"antigravity",
				"gemini-3.1-pro-low",
				"alice",
			)
		).defaultMaxTokens,
		65535,
	);
	assert.equal(saved?.models[0]?.maxOutputTokens, 65535);
	let fetches = 0;
	globalThis.fetch = async () => {
		fetches++;
		throw new Error("offline");
	};
	const restarted = new AntigravityAdapter({
		...adapterDefaults,
		tokens,
		models: [],
		discovery: true,
		streamIdleTimeoutMs: 1000,
		runtime,
		catalogStore,
	});
	assert.equal(
		(
			await restarted.resolveOwnModel(
				"antigravity",
				"gemini-3.1-pro-low",
				"alice",
			)
		).defaultMaxTokens,
		65535,
	);
	assert.equal(fetches, 0);
});

void test("Antigravity falls back for legacy caches, absent caps, failed discovery and discovery disabled", async () => {
	const tokens = accountTokens();
	const model = "gemini-3.1-pro-low";
	for (const mode of [
		"legacy-cache",
		"missing-cap",
		"offline",
		"disabled",
	] as const) {
		globalThis.fetch = async () => {
			if (mode !== "missing-cap") {
				throw new Error("offline");
			}
			return Response.json({ models: { [model]: {} } });
		};
		const adapter = new AntigravityAdapter({
			...adapterDefaults,
			tokens,
			models: [],
			discovery: mode !== "disabled",
			streamIdleTimeoutMs: 1000,
			runtime,
			...(mode === "legacy-cache"
				? {
						catalogStore: {
							load: async () => ({
								at: Date.now(),
								models: [{ id: model, name: model }],
							}),
							save: noopAsync,
							clear: noopAsync,
						},
					}
				: {}),
		});
		assert.equal(
			(await adapter.resolveOwnModel("antigravity", model, "alice"))
				.defaultMaxTokens,
			32768,
			mode,
		);
	}
	const configured = new AntigravityAdapter({
		...adapterDefaults,
		tokens,
		models: [{ id: model, maxTokens: 8192 }],
		discovery: false,
		streamIdleTimeoutMs: 1000,
	});
	assert.equal(
		(await configured.resolveOwnModel("antigravity", model, "alice"))
			.defaultMaxTokens,
		8192,
	);
});

void test("Antigravity catalogs stay account-scoped and invalidate after account changes", async () => {
	const tokens = accountTokens();
	const reads: string[] = [];
	globalThis.fetch = async (_input, init) => {
		const token = new Headers(init?.headers).get("authorization")?.slice(7);
		assert.ok(token);
		reads.push(token);
		return Response.json({
			models: {
				[token]: {
					displayName: token,
					inputTokenLimit: token === "alice" ? 100 : 200,
				},
			},
		});
	};
	const adapter = new AntigravityAdapter({
		...adapterDefaults,
		tokens,
		models: [],
		discovery: true,
		streamIdleTimeoutMs: 1000,
		runtime,
	});
	assert.deepEqual(
		(await adapter.listModels("antigravity")).map((model) => model.id),
		["alice", "bob"],
	);
	assert.equal(
		(await adapter.resolveOwnModel("antigravity", "bob", "bob")).context
			?.contextWindow,
		200,
	);
	assert.deepEqual(
		(await adapter.listOwnModels("antigravity", "alice")).map(
			(model) => model.id,
		),
		["alice"],
	);
	assert.deepEqual(reads.sort(), ["alice", "bob"]);
	await saveAccountSession("antigravity", "bob", {
		...defined(await tokens.peek("bob"), "missing bob"),
		accessToken: "bob-new",
	});
	adapter.clearAccountCatalog("bob");
	assert.deepEqual(
		(await adapter.listModels("antigravity")).map((model) => model.id),
		["alice", "bob-new"],
	);
	await deleteAccountSession("antigravity", "alice");
	adapter.clearAccountCatalog("alice");
	assert.deepEqual(
		(await adapter.listModels("antigravity")).map((model) => model.id),
		["bob-new"],
	);
});

void test("Antigravity retries a 401 with the selected account and refreshed project", async () => {
	const refreshed: string[] = [];
	const tokens = accountTokens(async (value) => {
		refreshed.push(defined(value.account, "value.account is missing"));
		return {
			...value,
			accessToken: "bob-refreshed",
			projectId: "project-refreshed",
		};
	});
	const calls: { token: string | null; project: string }[] = [];
	globalThis.fetch = async (_input, init) => {
		calls.push({
			token: new Headers(init?.headers).get("authorization"),
			project: JSON.parse(requestBody(init)).project,
		});
		if (calls.length === 1) {
			return new Response("", { status: 401 });
		}
		return new Response(
			byteStream(
				`data: ${JSON.stringify({ response: { candidates: [{ content: { parts: [{ text: "ok" }] }, finishReason: "STOP" }] } })}\n\n`,
			),
		);
	};
	const adapter = new AntigravityAdapter({
		...adapterDefaults,
		tokens,
		models: [],
		discovery: false,
		streamIdleTimeoutMs: 1000,
		runtime,
	});
	const chunks: StreamChunk[] = [];
	for await (const chunk of adapter.streamAccount(options([]), "bob")) {
		chunks.push(chunk);
	}
	assert.deepEqual(refreshed, ["bob"]);
	assert.deepEqual(calls, [
		{ token: "Bearer bob", project: "project-bob" },
		{ token: "Bearer bob-refreshed", project: "project-refreshed" },
	]);
	assert.equal((await tokens.peek("alice"))?.accessToken, "alice");
	assert.equal(chunks.at(-1)?.type, "finish");
});

void test("Antigravity discovery propagates cancellation instead of serving a fallback catalog", async () => {
	const tokens = accountTokens();
	const controller = new AbortController();
	controller.abort();
	globalThis.fetch = async (_input, init) => {
		init?.signal?.throwIfAborted();
		throw new Error("missing signal");
	};
	const adapter = new AntigravityAdapter({
		...adapterDefaults,
		tokens,
		models: [{ id: "fallback" }],
		discovery: true,
		streamIdleTimeoutMs: 1000,
		runtime,
	});
	await assert.rejects(
		adapter.listOwnModels("antigravity", "alice", controller.signal),
		{ name: "AbortError" },
	);
});

void test("Antigravity preserves tool-result images after parallel tool responses", () => {
	const id = ToolCallId("image-call");
	const messages: TranslatableMessage[] = [
		{
			role: "assistant",
			content: [{ type: "tool-call", id, name: "inspect", arguments: "{}" }],
		},
		{
			role: "user",
			content: [
				{
					type: "tool-result",
					toolCallId: id,
					content: [
						{ type: "text", text: "screenshot" },
						{ type: "image", mediaType: "image/png", dataBase64: "aW1hZ2U=" },
					],
				},
			],
		},
	];
	const parts = toAntigravityRequest(
		options([]),
		messages,
		session.projectId,
		false,
		"gemini-3-flash",
	).request.contents.flatMap((content) => content.parts);
	const responseIndex = parts.findIndex((part) => part.functionResponse);
	const imageIndex = parts.findIndex((part) => part.inlineData);
	assert.ok(responseIndex >= 0 && imageIndex > responseIndex);
	assert.equal(parts[imageIndex]?.inlineData?.data, "aW1hZ2U=");
});

void test("Antigravity fails over between accounts through the shared pool before emitting content", async () => {
	const tokens = accountTokens();
	const { PoolAdapter } = await import(
		"../../../src/providers/pool/adapter.js"
	);
	const { PoolHealthRegistry } = await import(
		"../../../src/providers/pool/health.js"
	);
	const { PoolUsageTracker } = await import(
		"../../../src/providers/pool/usage.js"
	);
	const { poolKey } = await import("../../../src/providers/pool/family.js");
	const visited: string[] = [];
	let pool: InstanceType<typeof PoolAdapter> | undefined;
	globalThis.fetch = async (_input, init) => {
		const token = defined(
			new Headers(init?.headers).get("authorization"),
			"authorization header is missing",
		);
		visited.push(token);
		if (token === "Bearer alice") {
			return new Response("quota limited", {
				status: 429,
				headers: { "retry-after": "60" },
			});
		}
		return new Response(
			byteStream(
				`data: ${JSON.stringify({ response: { candidates: [{ content: { parts: [{ text: "ok" }] }, finishReason: "STOP" }] } })}\n\n`,
			),
		);
	};
	const adapter = new AntigravityAdapter({
		...adapterDefaults,
		tokens,
		models: [{ id: "gemini-3-flash" }],
		discovery: false,
		streamIdleTimeoutMs: 1000,
		runtime,
		pool: () => pool,
	});
	pool = new PoolAdapter({
		onRequestEnd: noop,
		adapters: { antigravity: adapter },
		health: new PoolHealthRegistry(),
		usage: new PoolUsageTracker(() => undefined),
		strategy: "priority",
		switchMargin: 2,
		defaultAccount: () => tokens.defaultAccount(),
		resolveAccount: async (_provider, account) => account,
		onWarn: noop,
		tiers: {},
		families: async () =>
			new Map([
				[
					poolKey("antigravity", "gemini-3-flash"),
					{
						members: [
							{
								provider: "antigravity",
								model: "gemini-3-flash",
								account: "alice",
							},
							{
								provider: "antigravity",
								model: "gemini-3-flash",
								account: "bob",
							},
						],
					},
				],
			]),
	});
	assert.equal(
		(await adapter.resolveModel("antigravity", "gemini-3-flash")).id,
		"gemini-3-flash",
	);
	const chunks: StreamChunk[] = [];
	for await (const chunk of adapter.stream(options([]))) {
		chunks.push(chunk);
	}
	assert.deepEqual(visited, ["Bearer alice", "Bearer bob"]);
	assert.equal(chunks.at(-1)?.type, "finish");
});

void test("Antigravity uses JSON Schema for Gemini and a detached custom-tool subset for Claude", () => {
	const input = options([]);
	input.tools = [
		{
			name: "inspect",
			description: "inspect",
			parameters: {
				$schema: "https://json-schema.org/draft/2020-12/schema",
				type: "object",
				$defs: {
					path: { type: ["string", "null"], description: "path", minLength: 1 },
				},
				properties: {
					path: { $ref: "#/$defs/path" },
					sandbox_permissions: { type: "string", enum: ["danger-full-access"] },
				},
				required: ["path"],
				additionalProperties: false,
			},
		},
	];
	const original = structuredClone(input.tools);
	const gemini = firstDeclaration(
		toAntigravityRequest(input, [], session.projectId, false, input.model),
	);
	assert.equal(gemini.parameters, undefined);
	const json = dictOf(gemini.parametersJsonSchema);
	assert.equal(json.$schema, undefined);
	assert.equal(json.$defs, undefined);
	assert.deepEqual(dictOf(json.properties).path, {
		type: ["string", "null"],
		description: "path",
		minLength: 1,
	});
	const claude = firstDeclaration(
		toAntigravityRequest(
			{ ...input, model: "claude-sonnet-4-6" },
			[],
			session.projectId,
			false,
			"claude-sonnet-4-6",
		),
	);
	assert.equal(claude.parametersJsonSchema, undefined);
	const legacy = dictOf(claude.parameters);
	assert.deepEqual(legacy.required, ["path"]);
	assert.equal(legacy.additionalProperties, undefined);
	assert.deepEqual(dictOf(legacy.properties).path, {
		type: "string",
		description: "path",
	});
	assert.deepEqual(input.tools, original, "do not mutate DSH registry schemas");
});

void test("Antigravity custom tools widen alternatives instead of rejecting the request (#93)", () => {
	const parameters = {
		type: "object",
		properties: {
			cell: {
				description: "value",
				oneOf: [
					{ type: "string" },
					{ type: "number" },
					{ type: "boolean" },
					{ type: "null" },
				],
			},
			count: { anyOf: [{ type: "integer" }, { type: "number" }] },
			loose: { type: ["string", "number"] },
			label: { oneOf: [{ type: "string" }, { type: "null" }] },
			ids: {
				anyOf: [
					{ type: "array", items: { type: "string" } },
					{ type: "array", items: { type: "integer" } },
				],
			},
			source: {
				oneOf: [
					{
						type: "object",
						properties: {
							kind: { type: "string", const: "url" },
							url: { type: "string" },
						},
						required: ["kind", "url"],
					},
					{
						type: "object",
						properties: {
							kind: { type: "string", const: "path" },
							path: { oneOf: [{ type: "string" }, { type: "null" }] },
						},
						required: ["kind"],
					},
				],
			},
			range: {
				allOf: [
					{
						type: "object",
						properties: { start: { type: "integer" } },
						required: ["start"],
					},
					{ properties: { end: { type: "integer" } }, required: ["end"] },
				],
			},
		},
		required: ["cell"],
	};
	const original = structuredClone(parameters);
	for (const model of [
		"claude-sonnet-4-6",
		"claude-opus-4-6-thinking",
		"gpt-oss-120b-medium",
	]) {
		const input = {
			...options([]),
			model,
			tools: [{ name: "sheet", description: "", parameters }],
		};
		const declaration = firstDeclaration(
			toAntigravityRequest(input, [], session.projectId, false, input.model),
		);
		const properties = (
			declaration.parameters as { properties: Record<string, unknown> }
		).properties;
		assert.deepEqual(properties.cell, { description: "value" });
		assert.deepEqual(properties.count, { type: "number" });
		assert.deepEqual(properties.loose, {});
		assert.deepEqual(properties.label, { type: "string" });
		assert.deepEqual(properties.ids, { type: "array", items: {} });
		assert.deepEqual(properties.source, {
			type: "object",
			properties: {
				kind: { type: "string", enum: ["url", "path"] },
				url: { type: "string" },
				path: { type: "string" },
			},
			required: ["kind"],
		});
		assert.deepEqual(properties.range, {
			type: "object",
			properties: { start: { type: "integer" }, end: { type: "integer" } },
			required: ["start", "end"],
		});
	}
	assert.deepEqual(parameters, original, "do not mutate DSH registry schemas");
});

void test("Antigravity rejects unresolved and recursive tool references before provider I/O", () => {
	for (const parameters of [
		{ type: "object", properties: { path: { $ref: "#/$defs/missing" } } },
		{
			type: "object",
			$defs: { node: { $ref: "#/$defs/node" } },
			properties: { node: { $ref: "#/$defs/node" } },
		},
	]) {
		assert.throws(
			() =>
				toAntigravityRequest(
					{
						...options([]),
						tools: [{ name: "test", description: "", parameters }],
					},
					[],
					session.projectId,
					false,
					"gemini-3-flash",
				),
			/reference/,
		);
	}
});

void test("Antigravity reasoning uses supported runtime budgets and rejects unsupported effort or token limits", async () => {
	const { ReasoningEffortId } = await import("@deepseek-ai/dsh-llm");
	for (const [model, effort, budget] of [
		["gemini-3-flash", "high", -1],
		["gemini-3.1-pro-high", "high", 10001],
		["claude-sonnet-4-6", "high", 1024],
		["gpt-oss-120b", "medium", 8192],
	] as const) {
		const payload = toAntigravityRequest(
			{
				...options([]),
				model,
				reasoningEffort: ReasoningEffortId(effort),
				maxTokens: 20000,
			},
			[],
			session.projectId,
			false,
			model,
		);
		assert.deepEqual(payload.request.generationConfig?.thinkingConfig, {
			includeThoughts: true,
			thinkingBudget: budget,
		});
	}
	assert.throws(
		() =>
			toAntigravityRequest(
				{
					...options([]),
					model: "claude-sonnet-4-6",
					reasoningEffort: ReasoningEffortId("high"),
					maxTokens: 512,
				},
				[],
				session.projectId,
				false,
				"claude-sonnet-4-6",
			),
		/thinking budget/,
	);
	assert.throws(
		() =>
			toAntigravityRequest(
				{ ...options([]), reasoningEffort: ReasoningEffortId("ultra") },
				[],
				session.projectId,
				false,
				"gemini-3-flash",
			),
		/does not support/,
	);
	const tokens = accountTokens();
	const adapter = new AntigravityAdapter({
		...adapterDefaults,
		tokens,
		models: [],
		discovery: false,
		streamIdleTimeoutMs: 1000,
		defaultEffortOf: () => "high",
	});
	const info = await adapter.resolveModel("antigravity", "gemini-3-flash");
	assert.deepEqual(
		info.reasoning?.efforts.map((entry) => entry.id),
		["low", "medium", "high"],
	);
	assert.equal(info.reasoning?.defaultEffort, "high");
});

void test("Claude streaming caps maxOutputTokens at 64000 to avoid INVALID_ARGUMENT on high limits", () => {
	const claudeStream = toAntigravityRequest(
		{ ...options([]), model: "claude-opus-4-6-thinking", maxTokens: 65536 },
		[],
		session.projectId,
		true,
		"claude-opus-4-6-thinking",
	);
	assert.equal(claudeStream.request.generationConfig?.maxOutputTokens, 64000);
	const claudeNonStream = toAntigravityRequest(
		{ ...options([]), model: "claude-opus-4-6-thinking", maxTokens: 65536 },
		[],
		session.projectId,
		false,
		"claude-opus-4-6-thinking",
	);
	assert.equal(
		claudeNonStream.request.generationConfig?.maxOutputTokens,
		65536,
	);
	const geminiStream = toAntigravityRequest(
		{ ...options([]), model: "gemini-3-flash", maxTokens: 65536 },
		[],
		session.projectId,
		true,
		"gemini-3-flash",
	);
	assert.equal(geminiStream.request.generationConfig?.maxOutputTokens, 65536);
	const claudeStreamLow = toAntigravityRequest(
		{ ...options([]), model: "claude-sonnet-4-6", maxTokens: 2048 },
		[],
		session.projectId,
		true,
		"claude-sonnet-4-6",
	);
	assert.equal(claudeStreamLow.request.generationConfig?.maxOutputTokens, 2048);
});

void test("Gemini 3 marks unsigned foreign tool-call steps during a model switch", () => {
	const foreignSource = {
		kind: "model" as const,
		provider: "codex",
		model: "gpt-5.6",
	};
	const first = ToolCallId("foreign-1");
	const second = ToolCallId("foreign-2");
	const messages: TranslatableMessage[] = [
		message(
			"assistant",
			[
				{ type: "tool-call", id: first, name: "run_code", arguments: "{}" },
				{ type: "tool-call", id: second, name: "read", arguments: "{}" },
			],
			foreignSource,
		),
		message("user", [
			{
				type: "tool-result",
				toolCallId: first,
				content: [{ type: "text", text: '{"ok":true}' }],
			},
			{
				type: "tool-result",
				toolCallId: second,
				content: [{ type: "text", text: '{"ok":true}' }],
			},
		]),
		message(
			"assistant",
			[
				{
					type: "tool-call",
					id: ToolCallId("foreign-3"),
					name: "run_code",
					arguments: "{}",
				},
			],
			foreignSource,
		),
	];
	const calls = toAntigravityRequest(
		options([]),
		messages,
		session.projectId,
		false,
		"gemini-3-flash",
	)
		.request.contents.flatMap((content) => content.parts)
		.filter((part) => part.functionCall);
	const [firstCall, secondCall, thirdCall] = calls;
	assert.ok(firstCall);
	assert.ok(secondCall);
	assert.ok(thirdCall);
	assert.equal(firstCall.thoughtSignature, "skip_thought_signature_validator");
	assert.equal(secondCall.thoughtSignature, undefined);
	assert.equal(thirdCall.thoughtSignature, "skip_thought_signature_validator");
	const gemini2 = toAntigravityRequest(
		{ ...options([]), model: "gemini-2.5-pro" },
		messages,
		session.projectId,
		false,
		"gemini-2.5-pro",
	);
	assert.equal(
		gemini2.request.contents
			.flatMap((content) => content.parts)
			.find((part) => part.functionCall)?.thoughtSignature,
		undefined,
	);
});

void test("Antigravity replays signed text and reasoning only for the same provider and model", () => {
	const source = {
		kind: "model" as const,
		provider: "antigravity",
		model: "gemini-3-flash",
		replayState: {
			response: { kind: "antigravity", version: 1 },
			blocks: [
				{ thoughtSignature: "reasoning-signature" },
				{ thoughtSignature: "text-signature" },
			],
		},
	};
	const messages = [
		message(
			"assistant",
			[
				{ type: "reasoning", text: "thought" },
				{ type: "text", text: "answer" },
			],
			source,
		),
	];
	const payload = toAntigravityRequest(
		options([]),
		messages,
		session.projectId,
		false,
		"gemini-3-flash",
	);
	assert.deepEqual(payload.request.contents[0]?.parts, [
		{ thought: true, text: "thought", thoughtSignature: "reasoning-signature" },
		{ text: "answer", thoughtSignature: "text-signature" },
	]);
	const changed = toAntigravityRequest(
		{ ...options([]), model: "claude-sonnet-4-6" },
		messages,
		session.projectId,
		false,
		"claude-sonnet-4-6",
	);
	assert.deepEqual(changed.request.contents[0]?.parts, [{ text: "answer" }]);
});

void test("Antigravity falls back from daily to production before streaming on endpoint failure", async () => {
	const calls: string[] = [];
	const payload = toAntigravityRequest(
		options([]),
		[],
		session.projectId,
		true,
		"gemini-3-flash",
	);
	globalThis.fetch = async (input, init) => {
		calls.push(requestUrl(input));
		assert.deepEqual(JSON.parse(requestBody(init)), payload);
		return calls.length === 1
			? new Response("unavailable", { status: 503 })
			: new Response("ok");
	};
	const response = await requestAntigravityContent(session, payload, true, {});
	assert.equal(response.status, 200);
	assert.deepEqual(calls, [
		"https://daily-cloudcode-pa.googleapis.com/v1internal:streamGenerateContent?alt=sse",
		"https://cloudcode-pa.googleapis.com/v1internal:streamGenerateContent?alt=sse",
	]);
});

void test("Antigravity does not route around auth, quota, explicit endpoints, or cancellation", async () => {
	const payload = toAntigravityRequest(
		options([]),
		[],
		session.projectId,
		false,
		"gemini-3-flash",
	);
	for (const status of [400, 401, 403, 429]) {
		let calls = 0;
		globalThis.fetch = async () => {
			calls++;
			return new Response("", { status });
		};
		const response = await requestAntigravityContent(
			session,
			payload,
			false,
			{},
		);
		assert.equal(response.status, status);
		assert.equal(calls, 1);
	}
	let calls = 0;
	globalThis.fetch = async (input) => {
		calls++;
		assert.ok(requestUrl(input).startsWith(runtime.baseURL));
		return new Response("", { status: 503 });
	};
	await requestAntigravityContent(session, payload, false, runtime);
	assert.equal(calls, 1);
	const controller = new AbortController();
	controller.abort();
	globalThis.fetch = async () => {
		assert.fail("cancelled request must not reach any endpoint");
	};
	await assert.rejects(
		requestAntigravityContent(session, payload, true, {}, controller.signal),
		{ name: "AbortError" },
	);
});

void test("Antigravity catalog discovery shares endpoint fallback", async () => {
	const calls: string[] = [];
	globalThis.fetch = async (input) => {
		calls.push(requestUrl(input));
		if (calls.length === 1) {
			throw new TypeError("network failure");
		}
		return Response.json({
			models: { "gemini-3-flash": { displayName: "Gemini" } },
		});
	};
	const models = await fetchAntigravityModels(session, {});
	assert.equal(models[0]?.id, "gemini-3-flash");
	assert.equal(calls.length, 2);
	assert.ok(calls[1]?.startsWith("https://cloudcode-pa.googleapis.com/"));
});

void test("Antigravity OAuth selects defaults or one complete override source without mixing secrets", async () => {
	const { resolveAntigravityOAuthConfig } = await import(
		"../../../src/providers/antigravity/config.js"
	);
	const clientId = process.env.ANTIGRAVITY_CLIENT_ID;
	const clientSecret = process.env.ANTIGRAVITY_CLIENT_SECRET;
	try {
		delete process.env.ANTIGRAVITY_CLIENT_ID;
		delete process.env.ANTIGRAVITY_CLIENT_SECRET;
		const defaults = resolveAntigravityOAuthConfig();
		assert.match(defaults.clientId, /\.apps\.googleusercontent\.com$/);
		assert.ok(defaults.clientSecret && defaults.clientSecret.length > 10);
		assert.deepEqual(
			resolveAntigravityOAuthConfig({ clientId: "  ", clientSecret: " " }),
			defaults,
		);
		assert.deepEqual(resolveAntigravityOAuthConfig(oauth), oauth);
		assert.deepEqual(
			resolveAntigravityOAuthConfig({ clientId: "pkce-client" }),
			{ clientId: "pkce-client" },
		);
		process.env.ANTIGRAVITY_CLIENT_ID = " env-client ";
		process.env.ANTIGRAVITY_CLIENT_SECRET = " env-secret ";
		assert.deepEqual(resolveAntigravityOAuthConfig(), {
			clientId: "env-client",
			clientSecret: "env-secret",
		});
		assert.deepEqual(resolveAntigravityOAuthConfig(oauth), oauth);
		assert.deepEqual(
			resolveAntigravityOAuthConfig({ clientId: "pkce-client" }),
			{ clientId: "pkce-client" },
		);
		delete process.env.ANTIGRAVITY_CLIENT_SECRET;
		assert.deepEqual(resolveAntigravityOAuthConfig(), {
			clientId: "env-client",
		});
		assert.throws(
			() => resolveAntigravityOAuthConfig({ clientSecret: "unpaired" }),
			/requires config.antigravity.clientId/,
		);
		delete process.env.ANTIGRAVITY_CLIENT_ID;
		process.env.ANTIGRAVITY_CLIENT_SECRET = "unpaired";
		assert.throws(
			() => resolveAntigravityOAuthConfig(),
			/requires ANTIGRAVITY_CLIENT_ID/,
		);
	} finally {
		if (clientId === undefined) {
			delete process.env.ANTIGRAVITY_CLIENT_ID;
		} else {
			process.env.ANTIGRAVITY_CLIENT_ID = clientId;
		}
		if (clientSecret === undefined) {
			delete process.env.ANTIGRAVITY_CLIENT_SECRET;
		} else {
			process.env.ANTIGRAVITY_CLIENT_SECRET = clientSecret;
		}
	}
});

void test("replaying a tool call from another model to Gemini 4 carries the signature placeholder (issue #148)", () => {
	const foreign = {
		kind: "model" as const,
		provider: "claude",
		model: "claude-sonnet-4",
	};
	const messages: TranslatableMessage[] = [
		message("user", [{ type: "text", text: "inspect" }]),
		message(
			"assistant",
			[
				{ type: "text", text: "running" },
				{
					type: "tool-call",
					id: ToolCallId("call-1"),
					name: "bash",
					arguments: '{"cmd":"ls"}',
				},
				{
					type: "tool-call",
					id: ToolCallId("call-2"),
					name: "bash",
					arguments: '{"cmd":"pwd"}',
				},
			],
			foreign,
		),
	];
	const payload = toAntigravityRequest(
		{ ...options([]), model: "gemini-4-argon-low" },
		messages,
		"project-123",
		false,
		"gemini-4-argon-low",
	);
	const parts =
		payload.request.contents.find((content) => content.role === "model")
			?.parts ?? [];
	const calls = parts.filter((part) => part.functionCall !== undefined);
	assert.equal(calls.length, 2);
	const [firstCall, secondCall] = calls;
	assert.ok(firstCall);
	assert.ok(secondCall);
	assert.equal(firstCall.thoughtSignature, "skip_thought_signature_validator");
	assert.equal(secondCall.thoughtSignature, undefined);
});

void test("the placeholder follows the model version, not the block shape", () => {
	const foreign = {
		kind: "model" as const,
		provider: "claude",
		model: "claude-sonnet-4",
	};
	const messages: TranslatableMessage[] = [
		message("user", [{ type: "text", text: "inspect" }]),
		message(
			"assistant",
			[
				{
					type: "tool-call",
					id: ToolCallId("call-1"),
					name: "bash",
					arguments: "{}",
				},
			],
			foreign,
		),
	];
	const signatureFor = (model: string) => {
		const payload = toAntigravityRequest(
			{ ...options([]), model },
			messages,
			"project-123",
			false,
			model,
		);
		const parts =
			payload.request.contents.find((content) => content.role === "model")
				?.parts ?? [];
		return parts.find((part) => part.functionCall !== undefined)
			?.thoughtSignature;
	};
	assert.equal(
		signatureFor("gemini-4-argon-low"),
		"skip_thought_signature_validator",
	);
	assert.equal(
		signatureFor("gemini-4-argon-high"),
		"skip_thought_signature_validator",
	);
	assert.equal(
		signatureFor("gemini-4.5-pro"),
		"skip_thought_signature_validator",
	);
	assert.equal(signatureFor("gemini-5-pro"), undefined);
	assert.equal(signatureFor("gemini-10-pro"), undefined);
	assert.equal(signatureFor("gemini-30-pro"), undefined);
	assert.equal(signatureFor("gemini-40-pro"), undefined);
	assert.equal(
		signatureFor("gemini-3-pro-preview"),
		"skip_thought_signature_validator",
	);
	assert.equal(signatureFor("gemini-2.5-flash"), undefined);
	assert.equal(signatureFor("gemini-pro"), undefined);
});

void test("the model match is case-insensitive and ignores surrounding space", () => {
	const foreign = {
		kind: "model" as const,
		provider: "claude",
		model: "claude-sonnet-4",
	};
	const messages: TranslatableMessage[] = [
		message("user", [{ type: "text", text: "inspect" }]),
		message(
			"assistant",
			[
				{
					type: "tool-call",
					id: ToolCallId("call-1"),
					name: "bash",
					arguments: "{}",
				},
			],
			foreign,
		),
	];
	const signatureFor = (model: string) => {
		const payload = toAntigravityRequest(
			{ ...options([]), model },
			messages,
			"project-123",
			false,
			model,
		);
		const parts =
			payload.request.contents.find((content) => content.role === "model")
				?.parts ?? [];
		return parts.find((part) => part.functionCall !== undefined)
			?.thoughtSignature;
	};
	assert.equal(
		signatureFor("GEMINI-4-ARGON-LOW"),
		"skip_thought_signature_validator",
	);
	assert.equal(
		signatureFor("Gemini-4-Pro"),
		"skip_thought_signature_validator",
	);
	assert.equal(
		signatureFor("GEMINI-3-PRO-PREVIEW"),
		"skip_thought_signature_validator",
	);
	assert.equal(
		signatureFor(" gemini-4-pro"),
		"skip_thought_signature_validator",
	);
	assert.equal(
		signatureFor("gemini-4-pro "),
		"skip_thought_signature_validator",
	);
	assert.equal(signatureFor("gemini-4x"), undefined);
	assert.equal(signatureFor("gemini-2.5-pro"), undefined);
	assert.equal(signatureFor("GEMINI-2.5-PRO"), undefined);
});
void test("Gemini 4 reuses a real signature only for the same provider and model", () => {
	const source = {
		kind: "model" as const,
		provider: "antigravity",
		model: "gemini-4-argon-low",
		replayState: {
			response: { kind: "antigravity", version: 1 },
			blocks: [{}, { thoughtSignature: "real-signature" }],
		},
	};
	const messages: TranslatableMessage[] = [
		message("user", [{ type: "text", text: "inspect" }]),
		message(
			"assistant",
			[
				{ type: "text", text: "running" },
				{
					type: "tool-call",
					id: ToolCallId("call-1"),
					name: "bash",
					arguments: "{}",
				},
			],
			source,
		),
	];
	const payload = toAntigravityRequest(
		{ ...options([]), model: "gemini-4-argon-low" },
		messages,
		"project-123",
		false,
		"gemini-4-argon-low",
	);
	const parts =
		payload.request.contents.find((content) => content.role === "model")
			?.parts ?? [];
	assert.equal(
		parts.find((part) => part.functionCall !== undefined)?.thoughtSignature,
		"real-signature",
	);
	for (const previous of [
		{ provider: "antigravity", model: "gemini-3-flash" },
		{ provider: "claude", model: "gemini-4-argon-low" },
	]) {
		const foreign = messages.map((entry) =>
			entry.role === "assistant"
				? { ...entry, source: { ...source, ...previous } }
				: entry,
		);
		const switched = toAntigravityRequest(
			{ ...options([]), model: "gemini-4-argon-low" },
			foreign,
			"project-123",
			false,
			"gemini-4-argon-low",
		);
		const call = switched.request.contents
			.flatMap((content) => content.parts)
			.find((part) => part.functionCall);
		assert.equal(call?.thoughtSignature, "skip_thought_signature_validator");
	}
});

void test("Antigravity uses the selectable roster, tier associations and native effort metadata", async () => {
	const { antigravityCatalog } = await import(
		"../../fixtures/antigravity-catalog.js"
	);
	const tokens = accountTokens();
	await deleteAccountSession("antigravity", "bob");
	globalThis.fetch = async () => Response.json(antigravityCatalog());
	const adapter = new AntigravityAdapter({
		...adapterDefaults,
		tokens,
		models: [],
		discovery: true,
		streamIdleTimeoutMs: 1000,
		runtime,
	});
	const models = await adapter.listModels("antigravity");
	assert.deepEqual(
		models.map((model) => model.name),
		[
			"Gemini 4 Argon",
			"Gemini 3.8 Flash",
			"Claude Opus 5.5",
			"Claude Sonnet 5.5",
			"GPT-OSS 120B",
		],
	);
	for (const model of models.slice(0, 4)) {
		const info = await adapter.resolveModel("antigravity", model.id);
		assert.deepEqual(
			info.reasoning?.efforts.map((effort) => effort.id),
			["low", "medium", "high"],
		);
		assert.equal(info.reasoning?.defaultEffort, "high");
	}
	assert.deepEqual(
		(
			await adapter.resolveModel("antigravity", "gpt-oss-120b")
		).reasoning?.efforts.map((effort) => effort.id),
		["medium"],
	);
});

void test("group selections send the actual variant and advertised thinking config in both generation paths", async () => {
	const { antigravityCatalog } = await import(
		"../../fixtures/antigravity-catalog.js"
	);
	const { ReasoningEffortId } = await import("@deepseek-ai/dsh-llm");
	const tokens = accountTokens();
	await deleteAccountSession("antigravity", "bob");
	const sent: ReturnType<typeof toAntigravityRequest>[] = [];
	const event = {
		response: {
			candidates: [
				{
					content: { parts: [{ text: "ok", thoughtSignature: "signed" }] },
					finishReason: "STOP",
				},
			],
		},
	};
	globalThis.fetch = async (url, init) => {
		if (requestUrl(url).endsWith("fetchAvailableModels")) {
			return Response.json(antigravityCatalog());
		}
		sent.push(JSON.parse(requestBody(init)));
		return requestUrl(url).includes("streamGenerateContent")
			? new Response(byteStream(`data: ${JSON.stringify(event)}\n\n`))
			: Response.json(event);
	};
	const adapter = new AntigravityAdapter({
		...adapterDefaults,
		tokens,
		models: [],
		discovery: true,
		streamIdleTimeoutMs: 1000,
		runtime,
		defaultEffortOf: () => "medium",
	});
	for (const effort of ["low", "medium", "high"]) {
		const chunks: StreamChunk[] = [];
		for await (const chunk of adapter.streamAccount(
			{
				...options([]),
				model: "claude-opus-5-5",
				reasoningEffort: ReasoningEffortId(effort),
			},
			"alice",
		)) {
			chunks.push(chunk);
		}
		assert.equal(sent.at(-1)?.model, `claude-opus-5-5-${effort}`);
		assert.deepEqual(sent.at(-1)?.request.generationConfig?.thinkingConfig, {
			includeThoughts: true,
			thinkingLevel: effort.toUpperCase(),
		});
		const finish = chunks.at(-1);
		assert.equal(finish?.type, "finish");
		if (finish?.type === "finish") {
			assert.equal(
				dictOf(dictOf(finish.replayState).response).wireModel,
				`claude-opus-5-5-${effort}`,
			);
		}
	}
	await adapter.generate({ ...options([]), model: "claude-opus-5-5" });
	assert.equal(
		sent.at(-1)?.model,
		"claude-opus-5-5-medium",
		"saved default applies without an explicit choice",
	);
	await adapter.generate({
		...options([]),
		model: "claude-opus-5-5",
		reasoningEffort: ReasoningEffortId("high"),
	});
	assert.equal(
		sent.at(-1)?.model,
		"claude-opus-5-5-high",
		"explicit choice overrides saved default",
	);
	const count = sent.length;
	await assert.rejects(
		adapter.generate({
			...options([]),
			model: "claude-opus-5-5",
			reasoningEffort: ReasoningEffortId("max"),
		}),
		/does not support/,
	);
	assert.equal(sent.length, count, "invalid efforts fail before generation");
	await adapter.generate({
		...options([]),
		model: "claude-opus-5-5-low",
		reasoningEffort: ReasoningEffortId("low"),
	});
	assert.equal(
		sent.at(-1)?.model,
		"claude-opus-5-5-low",
		"old concrete ids remain callable",
	);
});

void test("grouped catalogs survive restart and do not route missing effort variants across accounts", async () => {
	const { antigravityCatalog } = await import(
		"../../fixtures/antigravity-catalog.js"
	);
	const { catalogStore, accountCatalogStore } = await import(
		"../../../src/providers/base/catalog-store.js"
	);
	const { ReasoningEffortId } = await import("@deepseek-ai/dsh-llm");
	const tokens = accountTokens();
	globalThis.fetch = async () => Response.json(antigravityCatalog());
	const raw = await fetchAntigravityModels(session, runtime);
	const at = Date.now();
	await catalogStore("antigravity").save({ at, models: raw });
	await accountCatalogStore("antigravity", "bob").save({
		at,
		models: raw.filter((model) => !model.id.endsWith("-low")),
	});
	let generated = 0;
	globalThis.fetch = async () => {
		generated++;
		throw new Error("network must not be used");
	};
	const adapter = new AntigravityAdapter({
		...adapterDefaults,
		tokens,
		models: [],
		discovery: true,
		streamIdleTimeoutMs: 1000,
		runtime,
		catalogStore: catalogStore("antigravity"),
		accountCatalogStore: (account) =>
			accountCatalogStore("antigravity", account),
	});
	assert.ok(
		(await adapter.listModels("antigravity")).some(
			(model) => model.id === "claude-opus-5-5",
		),
	);
	assert.deepEqual(
		(
			await adapter.resolveOwnModel("antigravity", "claude-opus-5-5", "bob")
		).reasoning?.efforts.map((effort) => effort.id),
		["medium", "high"],
	);
	const consume = async () => {
		await drainStream(
			adapter.streamAccount(
				{
					...options([]),
					model: "claude-opus-5-5",
					reasoningEffort: ReasoningEffortId("low"),
				},
				"bob",
			),
		);
	};
	await assert.rejects(consume(), /does not support/);
	assert.equal(generated, 0);
});

void test("replay signatures follow the actual variant within a presentation group", () => {
	const source = {
		kind: "model" as const,
		provider: "antigravity",
		model: "claude-opus-5-5",
		replayState: {
			response: {
				kind: "antigravity",
				version: 1,
				wireModel: "claude-opus-5-5-low",
			},
			blocks: [{ thoughtSignature: "low-signature" }],
		},
	};
	const messages = [
		message(
			"assistant",
			[{ type: "reasoning", text: "private thought" }],
			source,
		),
	];
	const input = { ...options([]), model: "claude-opus-5-5" };
	const same = toAntigravityRequest(
		input,
		messages,
		session.projectId,
		false,
		"claude-opus-5-5-low",
	);
	const changed = toAntigravityRequest(
		input,
		messages,
		session.projectId,
		false,
		"claude-opus-5-5-high",
	);
	assert.ok(JSON.stringify(same).includes("low-signature"));
	assert.ok(!JSON.stringify(changed).includes("low-signature"));
});

void test("Antigravity has no fabricated picker fallback when discovery has no verified catalog", async () => {
	const tokens = accountTokens();
	globalThis.fetch = async () => {
		throw new Error("offline");
	};
	const adapter = new AntigravityAdapter({
		...adapterDefaults,
		tokens,
		models: [{ id: "made-up-model" }],
		discovery: true,
		streamIdleTimeoutMs: 1000,
		runtime,
	});
	assert.deepEqual(await adapter.listModels("antigravity"), []);
});

void test("refresh removes unavailable efforts without silently substituting a new selection", async () => {
	const { ReasoningEffortId } = await import("@deepseek-ai/dsh-llm");
	const tokens = accountTokens();
	await deleteAccountSession("antigravity", "bob");
	let removed = false;
	let generated = 0;
	globalThis.fetch = async (url) => {
		if (!requestUrl(url).endsWith("fetchAvailableModels")) {
			generated++;
			return Response.json({});
		}
		return Response.json({
			models: {
				...(removed
					? {}
					: {
							"claude-opus-5-5-low": { displayName: "Claude Opus 5.5 Low" },
						}),
				"claude-opus-5-5-high": { displayName: "Claude Opus 5.5 High" },
			},
		});
	};
	const adapter = new AntigravityAdapter({
		...adapterDefaults,
		tokens,
		models: [],
		discovery: true,
		streamIdleTimeoutMs: 1000,
		runtime,
		defaultEffortOf: () => "low",
	});
	assert.deepEqual(
		(
			await adapter.resolveModel("antigravity", "claude-opus-5-5")
		).reasoning?.efforts.map((effort) => effort.id),
		["low", "high"],
	);
	removed = true;
	adapter.clearAccountCatalog();
	const info = await adapter.resolveModel("antigravity", "claude-opus-5-5");
	assert.deepEqual(
		info.reasoning?.efforts.map((effort) => effort.id),
		["high"],
	);
	assert.equal(
		info.reasoning?.defaultEffort,
		"high",
		"a stale configured default cannot add an unavailable effort",
	);
	await assert.rejects(
		adapter.generate({
			...options([]),
			model: "claude-opus-5-5",
			reasoningEffort: ReasoningEffortId("low"),
		}),
		/does not support/,
	);
	assert.equal(generated, 0);
});

void test("failed catalog refresh retains the last verified roster instead of static model entries", async () => {
	const tokens = accountTokens();
	await deleteAccountSession("antigravity", "bob");
	globalThis.fetch = async () => {
		throw new Error("offline");
	};
	const adapter = new AntigravityAdapter({
		...adapterDefaults,
		tokens,
		models: [{ id: "static-only" }],
		discovery: true,
		streamIdleTimeoutMs: 1000,
		runtime,
		catalogStore: {
			load: async () => ({
				at: 0,
				models: [{ id: "claude-opus-5-5-high", name: "Claude Opus 5.5 High" }],
			}),
			save: noopAsync,
			clear: noopAsync,
		},
	});
	assert.deepEqual(
		(await adapter.listOwnModels("antigravity", "alice")).map(
			(model) => model.id,
		),
		["claude-opus-5-5"],
	);
});

void test("usage prefers shared summary over model-by-model quota enumeration", async () => {
	const { antigravityQuotaSummary } = await import(
		"../../fixtures/antigravity-quota-summary.js"
	);
	const calls: RecordedCall[] = [];
	globalThis.fetch = routed(
		{
			[`${runtime.baseURL}/v1internal:retrieveUserQuotaSummary`]:
				antigravityQuotaSummary(),
			[`${runtime.baseURL}/v1internal:loadCodeAssist`]: {
				paidTier: { name: "Google AI Pro" },
			},
		},
		calls,
	);
	const usage = await fetchAntigravityUsage(session, runtime);
	assert.equal(usage.plan, "Google AI Pro");
	assert.equal(usage.windows?.length, 5);
	assert.ok(!calls.some((call) => call.url.includes("fetchAvailableModels")));
});

void test("native two-group summary covers Argon without fetching duplicate effort quotas", async () => {
	const calls: RecordedCall[] = [];
	globalThis.fetch = routed(
		{
			[`${runtime.baseURL}/v1internal:retrieveUserQuotaSummary`]: {
				groups: [
					{
						displayName: "Gemini Models",
						buckets: [
							{ window: "weekly", remainingFraction: 0.73 },
							{ window: "5h", remainingFraction: 0.93 },
						],
					},
					{
						displayName: "Claude and GPT models",
						buckets: [
							{ window: "weekly", remainingFraction: 0.23 },
							{ window: "5h", remainingFraction: 1 },
						],
					},
				],
			},
			[`${runtime.baseURL}/v1internal:loadCodeAssist`]: {},
		},
		calls,
	);
	const usage = await fetchAntigravityUsage(session, runtime);
	assert.equal(usage.windows?.length, 4);
	assert.ok(!calls.some((call) => call.url.includes("fetchAvailableModels")));
	assert.deepEqual(
		usage.windows?.map((window) => Math.round(window.usedPercent)),
		[27, 7, 77, 0],
	);
});

void test("partial shared summary supplements only uncovered selectable model quotas", async () => {
	const { antigravityQuotaSummary } = await import(
		"../../fixtures/antigravity-quota-summary.js"
	);
	const summary = antigravityQuotaSummary();
	summary.groups = summary.groups.filter(
		(group) => group.displayName === "Claude and GPT models",
	);
	const calls: RecordedCall[] = [];
	globalThis.fetch = routed(
		{
			[`${runtime.baseURL}/v1internal:retrieveUserQuotaSummary`]: summary,
			[`${runtime.baseURL}/v1internal:loadCodeAssist`]: {},
			[`${runtime.baseURL}/v1internal:fetchAvailableModels`]: {
				agentModelSorts: [
					{
						groups: [
							{ modelIds: ["gemini-4-argon-high", "gemini-3.8-flash-high"] },
						],
					},
				],
				models: {
					"gemini-4-argon-high": {
						quotaInfo: {
							remainingFraction: 0.96,
							resetTime: "2026-11-06T19:04:45Z",
						},
					},
					"gemini-3.8-flash-high": { quotaInfo: { remainingFraction: 0.96 } },
					chat_23310: {
						isInternal: true,
						quotaInfo: { remainingFraction: 1 },
					},
				},
			},
		},
		calls,
	);
	const usage = await fetchAntigravityUsage(session, runtime);
	const fallback = usage.windows?.filter(
		(window) => window.scope === "gemini-4-argon-high",
	);
	assert.equal(fallback?.length, 1);
	const [fallbackWindow] = fallback ?? [];
	assert.ok(fallbackWindow);
	assert.equal(
		fallbackWindow.kind,
		"other",
		"reset proximity does not prove a 5h or weekly cadence",
	);
	assert.ok(Math.abs(fallbackWindow.usedPercent - 4) < 0.001);
	assert.ok(
		usage.windows?.some((window) => window.scope === "gemini-3.8-flash-high"),
	);
	assert.equal(usage.windows?.length, 4);
	assert.equal(
		calls.filter((call) => call.url.includes("fetchAvailableModels")).length,
		1,
	);
});

void test("partial summary survives supplemental quota fetch failure without retrying auth or throttling", async () => {
	for (const status of [401, 403, 429, 503]) {
		const calls: RecordedCall[] = [];
		globalThis.fetch = routed(
			{
				[`${runtime.baseURL}/v1internal:retrieveUserQuotaSummary`]: {
					groups: [
						{
							displayName: "Gemini Models",
							buckets: [{ window: "weekly", remainingFraction: 0.8 }],
						},
					],
				},
				[`${runtime.baseURL}/v1internal:loadCodeAssist`]: {},
				[`${runtime.baseURL}/v1internal:fetchAvailableModels`]: new Response(
					"",
					{ status },
				),
			},
			calls,
		);
		const usage = await fetchAntigravityUsage(session, runtime);
		assert.equal(usage.windows?.length, 1);
		assert.equal(
			calls.filter((call) => call.url.includes("fetchAvailableModels")).length,
			1,
		);
	}
});

void test("usage summary fallback excludes internal and non-selectable model quota windows", async () => {
	globalThis.fetch = routed({
		[`${runtime.baseURL}/v1internal:retrieveUserQuotaSummary`]: new Response(
			"",
			{ status: 404 },
		),
		[`${runtime.baseURL}/v1internal:loadCodeAssist`]: {},
		[`${runtime.baseURL}/v1internal:fetchAvailableModels`]: {
			agentModelSorts: [{ groups: [{ modelIds: ["gemini-4-argon-high"] }] }],
			models: {
				"gemini-4-argon-high": { quotaInfo: { remainingFraction: 0.67 } },
				chat_23310: { isInternal: true, quotaInfo: { remainingFraction: 1 } },
				"gemini-2.5-pro": { quotaInfo: { remainingFraction: 0.99 } },
			},
		},
	});
	const usage = await fetchAntigravityUsage(session, runtime);
	assert.deepEqual(
		usage.windows?.map((window) => window.scope),
		["gemini-4-argon-high"],
	);
	assert.equal(
		usage.windows?.[0]?.kind,
		"other",
		"fallback must not claim an unreported 5h or weekly limit",
	);
});

void test("usage cancellation and throttling do not trigger legacy fallback requests", async () => {
	for (const status of [401, 403, 429]) {
		const calls: RecordedCall[] = [];
		globalThis.fetch = routed(
			{
				[`${runtime.baseURL}/v1internal:retrieveUserQuotaSummary`]:
					new Response("", { status }),
				[`${runtime.baseURL}/v1internal:loadCodeAssist`]: {},
			},
			calls,
		);
		await assert.rejects(fetchAntigravityUsage(session, runtime));
		assert.ok(!calls.some((call) => call.url.includes("fetchAvailableModels")));
	}
	const controller = new AbortController();
	controller.abort();
	globalThis.fetch = async (_url, init) => {
		init?.signal?.throwIfAborted();
		throw new Error("unexpected");
	};
	await assert.rejects(
		fetchAntigravityUsage(session, runtime, controller.signal),
		{ name: "AbortError" },
	);
});
