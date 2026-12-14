import assert from "node:assert/strict";
import { type TestContext, test } from "node:test";
import { resolveConfig } from "../../src/plugin/resolve-config.js";
import { AccountPreferencesAdapter } from "../../src/providers/pool/account-preferences.js";
import { ProviderSettingsStore } from "../../src/settings/provider-settings.js";
import { adapterDefaults } from "../support/adapter.js";
import "../support/keep-alive.js";
import type { Message } from "@deepseek-ai/dsh-llm";
import { MessageId, ReasoningEffortId, ToolCallId } from "@deepseek-ai/dsh-llm";
import type {
	ClaudeSession,
	CodexSession,
	CopilotSession,
	GrokSession,
} from "../../src/auth/session-types.js";
import { withTimeout } from "../../src/core/async.js";
import { oauthEndpointError } from "../../src/core/oauth-error.js";
import { Config } from "../../src/index.js";
import type {
	CatalogPersistence,
	CatalogSnapshot,
} from "../../src/providers/base/catalog-cache.js";
import { ModelCatalogCache } from "../../src/providers/base/catalog-cache.js";
import { ClaudeAdapter } from "../../src/providers/claude/adapter.js";
import { fetchClaudeModels } from "../../src/providers/claude/catalog.js";
import { claudeRequest } from "../../src/providers/claude/request.js";
import { CodexAdapter } from "../../src/providers/codex/adapter.js";
import { fetchCodexModels } from "../../src/providers/codex/catalog.js";
import { CODEX_CLIENT_VERSION } from "../../src/providers/codex/constants.js";
import { isCodexPermanentRefreshError } from "../../src/providers/codex/oauth.js";
import { codexRequestBody } from "../../src/providers/codex/request.js";
import { CopilotAdapter } from "../../src/providers/copilot/adapter.js";
import { fetchCopilotModels } from "../../src/providers/copilot/catalog.js";
import { VSCODE_RELEASES_URL } from "../../src/providers/copilot/constants.js";
import { GrokAdapter } from "../../src/providers/grok/adapter.js";
import { PoolAdapter } from "../../src/providers/pool/adapter.js";
import { poolKey } from "../../src/providers/pool/family.js";
import { PoolHealthRegistry } from "../../src/providers/pool/health.js";
import { PoolUsageTracker } from "../../src/providers/pool/usage.js";
import { toResponsesInput } from "../../src/translate/openai/responses.js";
import {
	resolveImages,
	type TranslatableMessage,
} from "../../src/translate/resolved.js";
import { fixtureAccounts } from "../support/accounts.js";
import { noop } from "../support/noop.js";
import { requestUrl } from "../support/request-info.js";

const resolveClientVersion = async () => CODEX_CLIENT_VERSION;
const STATIC_CODEX = [{ id: "gpt-5.1-codex", name: "GPT-5.1 Codex" }];
const STATIC_CLAUDE = [{ id: "claude-opus-4-5", name: "Claude Opus 4.5" }];
const STATIC_GROK = [{ id: "grok-4", name: "Grok 4" }];

void test("Codex projects current harness tool messages into correlated Responses outputs", async () => {
	const messages = await resolveImages(
		[
			{
				id: MessageId("tool-message"),
				role: "tool",
				toolCallId: ToolCallId("call-current"),
				source: { kind: "tool", callId: ToolCallId("call-current") },
				content: [{ type: "text", text: "done" }],
				isError: false,
			},
		],
		undefined,
		new AbortController().signal,
	);
	assert.deepEqual(toResponsesInput(messages, undefined).input, [
		{ type: "function_call_output", call_id: "call-current", output: "done" },
	]);
});

void test("Codex context overrides clamp per account, restore defaults, and distrust missing maxima", async (t) => {
	let requested: number | undefined = 512_000;
	const sessions = {
		pro: {
			accessToken: "pro",
			refreshToken: "r",
			accountId: "pro",
			expiresAt: Date.now() + 3600000,
		},
		plus: {
			accessToken: "plus",
			refreshToken: "r",
			accountId: "plus",
			expiresAt: Date.now() + 3600000,
		},
	};
	t.mock.method(
		globalThis,
		"fetch",
		(async (_url, init) =>
			new Response(
				JSON.stringify({
					models: [
						{
							slug: "m",
							context_window: 272000,
							max_context_window:
								new Headers(init?.headers).get("chatgpt-account-id") === "pro"
									? 872000
									: 300000,
						},
						{ slug: "unknown-max", context_window: 272000 },
					],
				}),
			)) as typeof fetch,
	);
	const adapter = new CodexAdapter({
		...adapterDefaults,
		resolveClientVersion,
		models: [],
		discovery: true,
		tokens: fixtureAccounts("codex", sessions),
		streamIdleTimeoutMs: 1000,
		contextWindowOf: () => requested,
	});
	assert.equal(
		(await adapter.resolveOwnModel("codex", "m", "pro")).context?.contextWindow,
		512000,
	);
	assert.equal(
		(await adapter.resolveOwnModel("codex", "m", "plus")).context
			?.contextWindow,
		300000,
	);
	assert.equal(
		(await adapter.resolveOwnModel("codex", "unknown-max", "pro")).context
			?.contextWindow,
		272000,
	);
	requested = undefined;
	assert.equal(
		(await adapter.resolveOwnModel("codex", "m", "pro")).context?.contextWindow,
		272000,
	);
	requested = 128000;
	assert.equal(
		(await adapter.resolveOwnModel("codex", "m", "pro")).context?.contextWindow,
		128000,
	);
});

void test("Codex provider budgets preserve saved context and static output overrides without disabling discovery", async (t) => {
	let globalWindow: number | undefined = 350000;
	let globalOutput: number | undefined = 32768;
	let perModel: number | undefined;
	const session = {
		accessToken: "p",
		refreshToken: "r",
		accountId: "p",
		expiresAt: Date.now() + 3600000,
	};
	t.mock.method(
		globalThis,
		"fetch",
		(async () =>
			new Response(
				JSON.stringify({
					models: [
						{
							slug: "static",
							context_window: 272000,
							max_context_window: 300000,
						},
						{ slug: "new", context_window: 272000, max_context_window: 300000 },
						{ slug: "unknown-max", context_window: 200000 },
					],
				}),
			)) as typeof fetch,
	);
	const adapter = new CodexAdapter({
		...adapterDefaults,
		resolveClientVersion,
		models: [{ id: "static", contextWindow: 230000, maxTokens: 8192 }],
		discovery: true,
		tokens: fixtureAccounts("codex", { p: session }),
		streamIdleTimeoutMs: 1000,
		defaultContextWindow: () => globalWindow,
		defaultMaxTokens: () => globalOutput,
		contextWindowOf: (model) => (model === "static" ? perModel : undefined),
	});
	assert.deepEqual(
		(await adapter.listOwnModels("codex", "p", undefined, false)).map(
			(row) => row.id,
		),
		["static", "new", "unknown-max"],
	);
	assert.equal(
		(await adapter.resolveOwnModel("codex", "new", "p")).context?.contextWindow,
		300000,
	);
	assert.equal(
		(await adapter.resolveOwnModel("codex", "new", "p")).defaultMaxTokens,
		32768,
	);
	assert.equal(
		(await adapter.resolveOwnModel("codex", "unknown-max", "p")).context
			?.contextWindow,
		200000,
	);
	assert.equal(
		(await adapter.resolveOwnModel("codex", "static", "p")).context
			?.contextWindow,
		300000,
	);
	assert.equal(
		(await adapter.resolveOwnModel("codex", "static", "p")).defaultMaxTokens,
		8192,
	);
	perModel = 150000;
	assert.equal(
		(await adapter.resolveOwnModel("codex", "static", "p")).context
			?.contextWindow,
		150000,
	);
	perModel = undefined;
	globalWindow = undefined;
	globalOutput = undefined;
	assert.equal(
		(await adapter.resolveOwnModel("codex", "static", "p")).context
			?.contextWindow,
		272000,
		"unset preserves discovery precedence",
	);
	assert.equal(
		(await adapter.resolveOwnModel("codex", "new", "p")).defaultMaxTokens,
		8_192,
	);
});

void test("Codex pool budgets intersect per-account limits and mixed-provider members", async (t) => {
	const session = {
		accessToken: "token",
		refreshToken: "r",
		accountId: "pro",
		expiresAt: Date.now() + 3600000,
	};
	let globalWindow = 500000;
	t.mock.method(
		globalThis,
		"fetch",
		(async (_url, init) =>
			new Response(
				JSON.stringify({
					models: [
						{
							slug: "m",
							context_window: 272000,
							max_context_window:
								new Headers(init?.headers).get("chatgpt-account-id") === "pro"
									? 800000
									: 300000,
						},
					],
				}),
			)) as typeof fetch,
	);
	const codex = new CodexAdapter({
		...adapterDefaults,
		resolveClientVersion,
		models: [],
		discovery: true,
		tokens: fixtureAccounts("codex", {
			pro: session,
			plus: { ...session, accountId: "plus" },
		}),
		streamIdleTimeoutMs: 1000,
		defaultContextWindow: () => globalWindow,
		defaultMaxTokens: () => 32000,
	});
	const claude = new ClaudeAdapter({
		...adapterDefaults,
		resolveCliVersion: async () => "2.1.99",
		models: [{ id: "other", contextWindow: 250000, maxTokens: 16000 }],
		discovery: false,
		tokens: fixtureAccounts("claude", { pro: claudeSession }),
		streamIdleTimeoutMs: 1000,
	});
	const pool = new PoolAdapter({
		adapters: { codex, claude },
		health: new PoolHealthRegistry(),
		usage: new PoolUsageTracker(() => undefined),
		strategy: "priority",
		switchMargin: 2,
		defaultAccount: async () => "pro",
		resolveAccount: async (_provider, account) => account,
		tiers: {},
		onWarn: noop,
		onRequestEnd: noop,
		families: async () =>
			new Map([
				[
					poolKey("codex", "m"),
					{
						members: [
							{ provider: "codex", model: "m", account: "pro" },
							{ provider: "codex", model: "m", account: "plus" },
						],
					},
				],
				[
					poolKey("codex", "tier"),
					{
						members: [
							{ provider: "codex", model: "m", account: "pro" },
							{ provider: "claude", model: "other", account: "pro" },
						],
						extra: true,
					},
				],
			]),
	});
	const pooled = await pool.resolveModel("codex", "m");
	assert.equal(pooled.context?.contextWindow, 300000);
	assert.equal(pooled.defaultMaxTokens, 32000);
	const mixed = await pool.resolveModel("codex", "tier");
	assert.equal(mixed.context?.contextWindow, 250000);
	assert.equal(mixed.defaultMaxTokens, 16000);
	globalWindow = 200000;
	assert.equal(
		(await pool.resolveModel("codex", "m")).context?.contextWindow,
		200000,
	);
});

const codexSession: CodexSession = {
	accessToken: "at",
	refreshToken: "rt",
	expiresAt: Date.now() + 3_600_000,
	accountId: "acct-1",
};
const claudeSession: ClaudeSession = {
	accessToken: "at",
	refreshToken: "rt",
	expiresAt: Date.now() + 3_600_000,
	scopes: "scope",
};
const grokSession: GrokSession = {
	accessToken: "at",
	refreshToken: "rt",
	expiresAt: Date.now() + 3_600_000,
	tokenEndpoint: "https://auth.x.ai/token",
};
const copilotSession: CopilotSession = {
	accessToken: "copilot-at",
	refreshToken: "gh-token",
	expiresAt: Date.now() + 3_600_000,
};

function mockJson(t: TestContext, payload: unknown, status = 200) {
	return t.mock.method(globalThis, "fetch", async (input: RequestInfo | URL) =>
		requestUrl(input) === VSCODE_RELEASES_URL
			? Response.json(["1.100.0"])
			: Response.json(payload, { status }),
	);
}

function codexAdapter(overrides: {
	session?: CodexSession;
	discovery?: boolean;
	warnings?: string[];
	defaultEffortOf?: (model: string) => string | undefined;
}): CodexAdapter {
	return new CodexAdapter({
		...adapterDefaults,
		resolveClientVersion,
		models: STATIC_CODEX,
		streamIdleTimeoutMs: 1000,
		tokens: fixtureAccounts<CodexSession>(
			"codex",
			overrides.session ? { acct: overrides.session } : {},
		),
		discovery: overrides.discovery ?? true,
		...(overrides.warnings === undefined
			? {}
			: {
					onWarn: (message: string) => {
						overrides.warnings?.push(message);
					},
				}),
		...(overrides.defaultEffortOf === undefined
			? {}
			: { defaultEffortOf: overrides.defaultEffortOf }),
	});
}

const CODEX_MODELS_PAYLOAD = {
	models: [
		{
			slug: "gpt-5.2-codex",
			display_name: "GPT-5.2 Codex",
			description: "newest",
			context_window: 500_000,
			supported_reasoning_levels: [
				{ effort: "low", description: "fast" },
				{ effort: "high", description: "thorough" },
				{ effort: "ultra", description: "client-side delegation mode" },
			],
			default_reasoning_level: "high",
			visibility: "list",
			priority: 2,
		},
		{
			slug: "gpt-5.1-codex",
			display_name: "GPT-5.1 Codex",
			visibility: "list",
			priority: 1,
		},
		{
			slug: "gpt-hidden",
			display_name: "Hidden",
			visibility: "hide",
			priority: 0,
		},
		{ slug: "gpt-none", display_name: "None", visibility: "none", priority: 0 },
	],
};

void test("listModels returns [] when logged out (codex, claude, grok)", async (t) => {
	const codex = codexAdapter({});
	assert.deepEqual(await codex.listModels("codex"), []);
	const claude = new ClaudeAdapter({
		...adapterDefaults,
		resolveCliVersion: async () => "2.1.99",
		models: STATIC_CLAUDE,
		streamIdleTimeoutMs: 1000,
		tokens: fixtureAccounts<ClaudeSession>("claude", {}),
		discovery: false,
	});
	assert.deepEqual(await claude.listModels("claude"), []);
	mockJson(t, { data: [{ id: "grok-9" }] });
	const grok = new GrokAdapter({
		...adapterDefaults,
		models: STATIC_GROK,
		streamIdleTimeoutMs: 1000,
		tokens: fixtureAccounts<GrokSession>("grok", {}),
		discovery: true,
	});
	assert.deepEqual(await grok.listModels("grok"), []);
});

void test("codex catalog version gates GPT-6 and supports an explicit compatibility override", async (t) => {
	const seen: string[] = [];
	const fetchFn: typeof fetch = async (input) => {
		const version =
			new URL(requestUrl(input)).searchParams.get("client_version") ?? "";
		seen.push(version);
		return new Response(
			JSON.stringify({
				models:
					version === "0.147.0"
						? [{ slug: "gpt-5.6-sol" }]
						: [
								{
									slug: "gpt-6-astra",
									visibility: "list",
									supported_reasoning_levels: [{ effort: "max" }],
								},
								{ slug: "hidden", visibility: "hide" },
							],
			}),
		);
	};
	t.mock.method(globalThis, "fetch", fetchFn);
	assert.deepEqual(
		(await fetchCodexModels(codexSession, CODEX_CLIENT_VERSION, undefined)).map(
			(model) => model.id,
		),
		["gpt-6-astra"],
	);
	assert.deepEqual(
		(await fetchCodexModels(codexSession, "0.147.0", undefined)).map(
			(model) => model.id,
		),
		["gpt-5.6-sol"],
	);
	assert.deepEqual(seen, ["0.153.4", "0.147.0"]);
	await assert.rejects(
		() => fetchCodexModels(codexSession, "0.153.4&bad=1", undefined),
		/codexClientVersion/,
	);
	assert.equal(seen.length, 2, "invalid versions must not reach the network");
});

void test("codex catalog refresh invalidates all accounts and preserves configured version", async (t) => {
	let fresh = false;
	const calls: string[] = [];
	t.mock.method(globalThis, "fetch", async (input: RequestInfo | URL) => {
		assert.equal(
			new URL(requestUrl(input)).searchParams.get("client_version"),
			"0.154.0-alpha.3",
		);
		calls.push(requestUrl(input));
		return new Response(
			JSON.stringify({
				models: [{ slug: fresh ? "gpt-6-astra" : "gpt-5.6-sol" }],
			}),
		);
	});
	const adapter = new CodexAdapter({
		...adapterDefaults,
		models: STATIC_CODEX,
		streamIdleTimeoutMs: 1000,
		discovery: true,
		clientVersion: "0.154.0-alpha.3",
		resolveClientVersion: async () => {
			throw new Error("explicit version must bypass lookup");
		},
		tokens: fixtureAccounts("codex", {
			first: codexSession,
			second: { ...codexSession, accountId: "second" },
		}),
	});
	assert.deepEqual(
		(await adapter.listModels("codex")).map((model) => model.id),
		["gpt-5.6-sol"],
	);
	fresh = true;
	assert.deepEqual(
		(await adapter.listModels("codex")).map((model) => model.id),
		["gpt-5.6-sol"],
	);
	assert.equal(calls.length, 2);
	adapter.clearAccountCatalog();
	assert.deepEqual(
		(await adapter.listModels("codex")).map((model) => model.id),
		["gpt-6-astra"],
	);
	assert.equal(
		calls.length,
		4,
		"both accounts are fetched again within the TTL",
	);
});

void test("codex adapter uses the automatic compatibility version for catalog requests", async (t) => {
	let lookups = 0;
	t.mock.method(globalThis, "fetch", async (input: RequestInfo | URL) => {
		assert.equal(
			new URL(requestUrl(input)).searchParams.get("client_version"),
			"0.155.0",
		);
		return Response.json({ models: [{ slug: "gpt-6-astra" }] });
	});
	const adapter = new CodexAdapter({
		...adapterDefaults,
		models: STATIC_CODEX,
		streamIdleTimeoutMs: 1000,
		discovery: true,
		tokens: fixtureAccounts("codex", { acct: codexSession }),
		resolveClientVersion: async () => {
			lookups++;
			return "0.155.0";
		},
	});
	assert.deepEqual(
		(await adapter.listModels("codex")).map((model) => model.id),
		["gpt-6-astra"],
	);
	await adapter.listModels("codex");
	assert.equal(lookups, 1, "a cached model list needs no version lookup");
});

void test("codex discovery maps, filters hidden entries, and sorts by priority", async (t) => {
	const wire = mockJson(t, CODEX_MODELS_PAYLOAD);
	const adapter = codexAdapter({ session: codexSession });
	const models = await adapter.listModels("codex");
	assert.deepEqual(
		models.map((model) => model.id),
		["gpt-5.1-codex", "gpt-5.2-codex"],
	);
	assert.equal(models[1]?.name, "GPT-5.2 Codex");
	assert.equal(models[1]?.description, "newest");
	await adapter.listModels("codex");
	assert.equal(wire.mock.callCount(), 1);
});

void test("resolveModel prefers discovered context window and reasoning efforts", async (t) => {
	mockJson(t, CODEX_MODELS_PAYLOAD);
	const adapter = codexAdapter({ session: codexSession });
	await adapter.listModels("codex");
	const resolved = await adapter.resolveModel("codex", "gpt-5.2-codex");
	assert.equal(resolved.context?.contextWindow, 500_000);
	assert.deepEqual(
		resolved.reasoning?.efforts.map((effort) => effort.id),
		["low", "high"],
		"the client-only ultra mode is dropped",
	);
	assert.equal(resolved.reasoning?.defaultEffort, "high");
	const fallback = await adapter.resolveModel("codex", "gpt-unknown");
	assert.equal(fallback.context?.contextWindow, 400_000);
	assert.equal(fallback.reasoning?.efforts.length, 5);
});

void test("a configured default effort wins over the discovered one (codex)", async (t) => {
	mockJson(t, CODEX_MODELS_PAYLOAD);
	const adapter = codexAdapter({
		session: codexSession,
		defaultEffortOf: (model) => (model === "gpt-5.2-codex" ? "low" : undefined),
	});
	await adapter.listModels("codex");
	const resolved = await adapter.resolveModel("codex", "gpt-5.2-codex");
	assert.equal(resolved.reasoning?.defaultEffort, "low");
	assert.deepEqual(
		resolved.reasoning?.efforts.map((effort) => effort.id),
		["low", "high"],
	);
	const other = await adapter.resolveModel("codex", "gpt-5.1-codex");
	assert.equal(other.reasoning?.defaultEffort, "high");
});

void test("a configured default the discovered catalog dropped does not reach the wire (codex)", async (t) => {
	mockJson(t, CODEX_MODELS_PAYLOAD);
	const adapter = codexAdapter({
		session: codexSession,
		defaultEffortOf: () => "max",
	});
	await adapter.listModels("codex");
	const resolved = await adapter.resolveModel("codex", "gpt-5.2-codex");
	assert.deepEqual(
		resolved.reasoning?.efforts.map((effort) => effort.id),
		["low", "high"],
		"an unadvertised level is not invented into the capability set",
	);
	assert.equal(
		resolved.reasoning?.defaultEffort,
		"high",
		"the discovered default stands",
	);
});

void test("a configured default extends only the built-in fallback list (codex)", async (t) => {
	mockJson(t, CODEX_MODELS_PAYLOAD);
	const adapter = codexAdapter({
		session: codexSession,
		discovery: false,
		defaultEffortOf: () => "ultra",
	});
	const resolved = await adapter.resolveModel("codex", "gpt-5.2-codex");
	const ids: string[] = (resolved.reasoning?.efforts ?? []).map((effort) =>
		String(effort.id),
	);
	assert.ok(
		ids.includes("ultra"),
		"the configured level joins the fallback set",
	);
	assert.equal(resolved.reasoning?.defaultEffort, "ultra");
	assert.ok(ids.includes("high"), "the fallback levels survive alongside it");
});

void test("a configured default cannot invent a reasoning block for claude", async () => {
	const claude = new ClaudeAdapter({
		...adapterDefaults,
		resolveCliVersion: async () => "2.1.99",
		models: STATIC_CLAUDE,
		streamIdleTimeoutMs: 1000,
		tokens: fixtureAccounts("claude", { acct: claudeSession }),
		discovery: false,
		defaultEffortOf: () => "high",
	});
	assert.equal(
		(await claude.resolveModel("claude", "claude-opus-4-5")).reasoning,
		undefined,
	);
	const plain = new ClaudeAdapter({
		...adapterDefaults,
		resolveCliVersion: async () => "2.1.99",
		models: STATIC_CLAUDE,
		streamIdleTimeoutMs: 1000,
		tokens: fixtureAccounts("claude", { acct: claudeSession }),
		discovery: false,
	});
	assert.equal(
		(await plain.resolveModel("claude", "claude-opus-4-5")).reasoning,
		undefined,
	);
});

void test("codex discovery failure falls back to the static catalog with a warning", async (t) => {
	const warnings: string[] = [];
	mockJson(t, { error: "boom" }, 500);
	const adapter = codexAdapter({ session: codexSession, warnings });
	const models = await adapter.listModels("codex");
	assert.deepEqual(
		models.map((model) => model.id),
		["gpt-5.1-codex"],
	);
	assert.equal(warnings.length, 1);
	const [warning] = warnings;
	assert.ok(warning);
	assert.match(warning, /codex model discovery failed/);
});

void test("codex config override wins over discovery entirely", async (t) => {
	const wire = mockJson(t, CODEX_MODELS_PAYLOAD);
	const adapter = codexAdapter({
		session: codexSession,
		discovery: false,
	});
	const models = await adapter.listModels("codex");
	assert.deepEqual(
		models.map((model) => model.id),
		["gpt-5.1-codex"],
	);
	assert.equal(wire.mock.callCount(), 0);
});

void test("grok discovery maps the data array", async (t) => {
	mockJson(t, {
		data: [{ id: "grok-4-1" }, { id: "grok-code-2" }, { nope: true }],
	});
	const adapter = new GrokAdapter({
		...adapterDefaults,
		models: STATIC_GROK,
		streamIdleTimeoutMs: 1000,
		tokens: fixtureAccounts("grok", { acct: grokSession }),
		discovery: true,
	});
	const models = await adapter.listModels("grok");
	assert.deepEqual(
		models.map((model) => model.id),
		["grok-4-1", "grok-code-2"],
	);
});

void test("grok discovery exposes catalog context tiers and clamps the requested window", async (t) => {
	const payload = {
		data: [
			{
				id: "grok-4.7",
				name: "Grok 4.7",
				context_window: 256_000,
				context_windows: [500_000, 256_000, 500_000, 0, -1, 1.5],
			},
			{
				id: "grok-4.6",
				name: "Grok 4.6",
				context_window: 256_000,
				context_windows: [500_000],
			},
			{ id: "grok-4.3", name: "Grok 4.3", context_window: 256_000 },
		],
	};
	let requested: number | undefined = 872_000;
	mockJson(t, payload);
	const adapter = new GrokAdapter({
		...adapterDefaults,
		models: STATIC_GROK,
		streamIdleTimeoutMs: 1000,
		tokens: fixtureAccounts("grok", { acct: grokSession }),
		discovery: true,
		contextWindowOf: () => requested,
	});
	const models = await adapter.listModels("grok");
	assert.deepEqual(
		models.map((model) => model.id),
		["grok-4.7", "grok-4.6", "grok-4.3"],
	);
	assert.deepEqual(await adapter.contextLimits("grok-4.7", "acct"), {
		default: 256_000,
		max: 500_000,
		options: [256_000, 500_000],
	});
	assert.deepEqual(await adapter.contextLimits("grok-4.6", "acct"), {
		default: 256_000,
		max: 500_000,
		options: [256_000, 500_000],
	});
	assert.deepEqual(await adapter.contextLimits("grok-4.3", "acct"), {
		default: 256_000,
		max: 256_000,
	});
	assert.equal(
		(await adapter.resolveModel("grok", "grok-4.7")).context?.contextWindow,
		500_000,
	);
	assert.equal(
		(await adapter.resolveModel("grok", "grok-4.3")).context?.contextWindow,
		256_000,
	);
	requested = undefined;
	assert.equal(
		(await adapter.resolveModel("grok", "grok-4.7")).context?.contextWindow,
		256_000,
	);
	requested = 500_000;
	assert.equal(
		(await adapter.resolveModel("grok", "grok-4.7")).context?.contextWindow,
		500_000,
	);
	requested = 128_000;
	assert.equal(
		(await adapter.resolveModel("grok", "grok-4.7")).context?.contextWindow,
		128_000,
	);
});

void test("grok contextLimits and resolveOwnModel scope lookups to the named account", async (t) => {
	const tokens = fixtureAccounts<GrokSession>("grok", {
		alice: {
			...grokSession,
			accessToken: "tok-alice",
			account: "alice@example.com",
		},
		bob: { ...grokSession, accessToken: "tok-bob", account: "bob@example.com" },
	});
	const fetchFn: typeof fetch = async (_url, init) => {
		const auth = (init?.headers as Record<string, string> | undefined)
			?.authorization;
		const data =
			auth === "Bearer tok-alice"
				? [{ id: "grok-4.7", name: "Grok 4.7", context_window: 256_000 }]
				: [
						{
							id: "grok-4.7",
							name: "Grok 4.7",
							context_window: 256_000,
							context_windows: [256_000, 500_000],
						},
					];
		return new Response(JSON.stringify({ data }), {
			status: 200,
			headers: { "content-type": "application/json" },
		});
	};
	t.mock.method(globalThis, "fetch", fetchFn);
	const adapter = new GrokAdapter({
		...adapterDefaults,
		models: STATIC_GROK,
		streamIdleTimeoutMs: 1000,
		tokens,
		discovery: true,
		contextWindowOf: () => 500_000,
	});
	assert.deepEqual(await adapter.contextLimits("grok-4.7", "alice"), {
		default: 256_000,
		max: 256_000,
	});
	assert.deepEqual(await adapter.contextLimits("grok-4.7", "bob"), {
		default: 256_000,
		max: 500_000,
		options: [256_000, 500_000],
	});
	assert.equal(
		(await adapter.resolveOwnModel("grok", "grok-4.7", "alice")).context
			?.contextWindow,
		256_000,
	);
	assert.equal(
		(await adapter.resolveOwnModel("grok", "grok-4.7", "bob")).context
			?.contextWindow,
		500_000,
	);
});

void test("claude logged in returns the static catalog", async () => {
	const claude = new ClaudeAdapter({
		...adapterDefaults,
		resolveCliVersion: async () => "2.1.99",
		models: STATIC_CLAUDE,
		streamIdleTimeoutMs: 1000,
		tokens: fixtureAccounts("claude", { acct: claudeSession }),
		discovery: false,
	});
	const models = await claude.listModels("claude");
	assert.deepEqual(
		models.map((model) => model.id),
		["claude-opus-4-5"],
	);
});

const CLAUDE_MODELS_PAYLOAD = {
	data: [
		{
			type: "model",
			id: "claude-opus-5-5",
			display_name: "Claude Opus 5.5",
			max_input_tokens: 1_000_000,
			max_tokens: 128_000,
		},
		{
			type: "model",
			id: "claude-opus-4-5",
			display_name: "Claude Opus 4.5",
			max_input_tokens: 200_000,
			max_tokens: 64_000,
		},
		{ type: "model", id: "claude-bare", display_name: "Bare" },
		{
			type: "model",
			id: "claude-odd",
			display_name: "Odd",
			max_input_tokens: "1e6",
			max_tokens: -5,
		},
	],
};

void test("fetchClaudeModels carries the advertised context window and output cap", async (t) => {
	mockJson(t, CLAUDE_MODELS_PAYLOAD);
	const models = await fetchClaudeModels(
		claudeSession,
		undefined,
		async () => "2.1.99",
	);
	assert.deepEqual(models, [
		{
			id: "claude-opus-5-5",
			name: "Claude Opus 5.5",
			contextWindow: 1_000_000,
			maxOutputTokens: 128_000,
		},
		{
			id: "claude-opus-4-5",
			name: "Claude Opus 4.5",
			contextWindow: 200_000,
			maxOutputTokens: 64_000,
		},
		{ id: "claude-bare", name: "Bare" },
		{ id: "claude-odd", name: "Odd" },
	]);
});

void test("claude resolveModel serves discovered limits for models newer than the bundled catalog", async (t) => {
	mockJson(t, CLAUDE_MODELS_PAYLOAD);
	const claude = new ClaudeAdapter({
		...adapterDefaults,
		resolveCliVersion: async () => "2.1.99",
		models: STATIC_CLAUDE,
		streamIdleTimeoutMs: 1000,
		tokens: fixtureAccounts("claude", { acct: claudeSession }),
		discovery: true,
	});
	const fresh = await claude.resolveModel("claude", "claude-opus-5-5");
	assert.equal(fresh.context?.contextWindow, 1_000_000);
	assert.equal(fresh.defaultMaxTokens, 128_000);
	const bare = await claude.resolveModel("claude", "claude-bare");
	assert.equal(bare.context?.contextWindow, 200_000);
	assert.equal(bare.defaultMaxTokens, 32_000);
	const unknown = await claude.resolveModel("claude", "claude-unknown");
	assert.equal(unknown.context?.contextWindow, 200_000);
	assert.equal(unknown.defaultMaxTokens, 32_000);
});

void test("claude configured output cap may lower but never exceed the discovered ceiling", async (t) => {
	const configured = [
		{ id: "claude-opus-4-5", name: "Claude Opus 4.5", maxTokens: 16_000 },
		{
			id: "claude-opus-5-5",
			name: "Claude Opus 5.5",
			maxTokens: 256_000,
			contextWindow: 400_000,
		},
	];
	mockJson(t, CLAUDE_MODELS_PAYLOAD);
	const claude = new ClaudeAdapter({
		...adapterDefaults,
		resolveCliVersion: async () => "2.1.99",
		models: configured,
		streamIdleTimeoutMs: 1000,
		tokens: fixtureAccounts("claude", { acct: claudeSession }),
		discovery: true,
	});
	assert.equal(
		(await claude.resolveModel("claude", "claude-opus-4-5")).defaultMaxTokens,
		16_000,
	);
	const capped = await claude.resolveModel("claude", "claude-opus-5-5");
	assert.equal(capped.defaultMaxTokens, 128_000);
	assert.equal(
		capped.context?.contextWindow,
		1_000_000,
		"discovery outranks a stale configured window",
	);
});

void test("fetchCodexModels tolerates entries without visibility or priority", async (t) => {
	mockJson(t, {
		models: [{ slug: "bare", display_name: "Bare" }],
	});
	const models = await fetchCodexModels(
		codexSession,
		CODEX_CLIENT_VERSION,
		undefined,
	);
	assert.deepEqual(models, [{ id: "bare", name: "Bare" }]);
});

void test("codex discovery flags models whose catalog advertises a fast service tier", async (t) => {
	mockJson(t, {
		models: [
			{
				slug: "gpt-5.2-codex",
				display_name: "GPT-5.2 Codex",
				service_tiers: [
					{
						id: "priority",
						name: "Fast",
						description: "Priority processing.",
					},
				],
				priority: 1,
			},
			{
				slug: "gpt-5.2-codex-spark",
				display_name: "Spark",
				additional_speed_tiers: ["fast"],
				priority: 2,
			},
			{ slug: "gpt-5.1-codex", display_name: "GPT-5.1 Codex", priority: 3 },
		],
	});
	const models = await fetchCodexModels(
		codexSession,
		CODEX_CLIENT_VERSION,
		undefined,
	);
	assert.deepEqual(
		models.map((model) => model.id),
		["gpt-5.2-codex", "gpt-5.2-codex-spark", "gpt-5.1-codex"],
	);
	assert.deepEqual(
		models.map((model) => model.fastTier ?? false),
		[true, true, false],
	);

	mockJson(t, {
		models: [
			{
				slug: "gpt-5.2-codex",
				service_tiers: [{ id: "priority" }],
				priority: 1,
			},
			{ slug: "gpt-5.1-codex", priority: 2 },
		],
	});
	const adapter = codexAdapter({ session: codexSession });
	assert.deepEqual(await adapter.fastCapableModels(), ["gpt-5.2-codex"]);
	assert.equal(await adapter.supportsFastTier("gpt-5.2-codex"), true);
	assert.equal(await adapter.supportsFastTier("gpt-5.1-codex"), false);
	const staticAdapter = codexAdapter({
		session: codexSession,
		discovery: false,
	});
	assert.deepEqual(await staticAdapter.fastCapableModels(), []);
	assert.equal(await staticAdapter.supportsFastTier("gpt-5.1-codex"), false);
	const loggedOut = codexAdapter({});
	assert.deepEqual(await loggedOut.fastCapableModels(), []);
});

void test("codexRequestBody sends service_tier priority only on the fast tier", () => {
	const base = codexRequestBody(
		{ provider: "codex", model: "gpt-5.1-codex", messages: [] },
		{ input: [] },
		false,
	);
	assert.equal(base.model, "gpt-5.1-codex");
	assert.equal("service_tier" in base, false);
	const withReservation = codexRequestBody(
		{
			provider: "codex",
			model: "gpt-5.1-codex",
			messages: [],
			maxTokens: 32768,
		},
		{ input: [] },
		false,
	);
	assert.equal(
		"max_output_tokens" in withReservation,
		false,
		"the local reservation is not a Codex wire limit",
	);

	const fast = codexRequestBody(
		{
			provider: "codex",
			model: "gpt-5.1-codex",
			messages: [],
			reasoningEffort: ReasoningEffortId("high"),
		},
		{ input: [] },
		true,
	);
	assert.equal(fast.model, "gpt-5.1-codex");
	assert.equal(fast.service_tier, "priority");
	assert.deepEqual(fast.reasoning, { effort: "high", summary: "auto" });
});

void test('codexRequestBody lowers the client-only "ultra" effort to "max" on the wire', () => {
	const ultra = codexRequestBody(
		{
			provider: "codex",
			model: "gpt-6-sol",
			messages: [],
			reasoningEffort: ReasoningEffortId("ultra"),
		},
		{ input: [] },
		false,
	);
	assert.deepEqual(ultra.reasoning, { effort: "max", summary: "auto" });
	for (const effort of ["low", "medium", "high", "xhigh", "max"]) {
		const body = codexRequestBody(
			{
				provider: "codex",
				model: "gpt-6-sol",
				messages: [],
				reasoningEffort: ReasoningEffortId(effort),
			},
			{ input: [] },
			false,
		);
		assert.deepEqual(body.reasoning, { effort, summary: "auto" });
	}
});

void test("codexRequestBody reconciles orphaned tool calls before dispatch", () => {
	const missing = codexRequestBody(
		{ provider: "codex", model: "gpt-5.6-sol", messages: [] },
		{
			input: [
				{
					type: "function_call",
					call_id: "call-missing",
					name: "lookup",
					arguments: "{}",
				},
				{
					type: "function_call_output",
					call_id: "call-orphan",
					output: "stale",
				},
				{
					type: "function_call",
					call_id: "call-ok",
					name: "read",
					arguments: "{}",
				},
				{ type: "function_call_output", call_id: "call-ok", output: "done" },
			],
		},
		false,
	);
	const input = missing.input as Record<string, unknown>[];
	assert.equal(input.length, 4);
	assert.equal(input[0]?.type, "function_call");
	assert.equal(input[0]?.call_id, "call-missing");
	assert.equal(input[1]?.type, "function_call_output");
	assert.equal(input[1]?.call_id, "call-missing");
	assert.match(String(input[1]?.output), /outcome is unknown/);
	assert.equal(input[2]?.call_id, "call-ok");
	assert.equal(input[3]?.type, "function_call_output");
	assert.equal(input[3]?.call_id, "call-ok");

	const balanced = codexRequestBody(
		{ provider: "codex", model: "gpt-5.6-sol", messages: [] },
		{
			input: [
				{
					type: "function_call",
					call_id: "call-1",
					name: "lookup",
					arguments: "{}",
				},
				{ type: "function_call_output", call_id: "call-1", output: "done" },
			],
		},
		false,
	);
	assert.equal((balanced.input as Record<string, unknown>[]).length, 2);
});

void test("codexRequestBody bounds tool-call ids without losing their pairings", () => {
	const short = "call-short";
	const sharedPrefix = `call_${"x".repeat(60)}`;
	const longA = `${sharedPrefix}-a`;
	const longB = `${sharedPrefix}-b`;
	const resolved = {
		input: [
			{ type: "function_call", call_id: short, name: "short", arguments: "{}" },
			{ type: "function_call_output", call_id: short, output: "short result" },
			{
				type: "function_call",
				call_id: longA,
				name: "long_a",
				arguments: "{}",
			},
			{ type: "function_call_output", call_id: longA, output: "long A result" },
			{
				type: "function_call",
				call_id: longB,
				name: "long_b",
				arguments: "{}",
			},
			{ type: "function_call_output", call_id: longB, output: "long B result" },
		],
	};
	const options = { provider: "codex", model: "gpt-5.1-codex", messages: [] };
	const first = codexRequestBody(options, resolved, false);
	const second = codexRequestBody(options, resolved, false);
	const ids = (first.input as Record<string, unknown>[]).map((item) =>
		String(item.call_id),
	);

	assert.equal(ids[0], short);
	assert.equal(ids[1], short);
	assert.ok(ids.every((id) => id.length <= 64));
	assert.equal(ids[2], ids[3]);
	assert.equal(ids[4], ids[5]);
	assert.notEqual(ids[2], ids[4]);
	assert.deepEqual(second.input, first.input);

	const reserved = ids[2];
	const collision = codexRequestBody(
		options,
		{
			input: [
				{
					type: "function_call",
					call_id: reserved,
					name: "reserved",
					arguments: "{}",
				},
				{
					type: "function_call",
					call_id: longA,
					name: "long_a",
					arguments: "{}",
				},
				{
					type: "function_call_output",
					call_id: longA,
					output: "long A result",
				},
			],
		},
		false,
	);
	const collisionIds = (collision.input as Record<string, unknown>[]).map(
		(item) => String(item.call_id),
	);
	assert.equal(collisionIds[0], reserved);
	assert.equal(collisionIds[1], reserved);
	assert.equal(collisionIds[2], collisionIds[3]);
	assert.notEqual(collisionIds[0], collisionIds[2]);
});

/**
 * リクエスト本文の組み立てに使う、任意のロールのテキストメッセージ 1 件
 */
function claudeMessage(
	id: string,
	role: Exclude<Message["role"], "tool">,
	text: string,
): Message & TranslatableMessage {
	const content = [{ type: "text" as const, text }];
	if (role === "assistant") {
		return {
			id: MessageId(id),
			role,
			content,
			source: { kind: "model", provider: "claude", model: "claude-opus-5" },
		};
	}
	if (role === "system") {
		return {
			id: MessageId(id),
			role,
			content,
			source: { kind: "system-prompt" },
		};
	}
	return { id: MessageId(id), role, content, source: { kind: "user" } };
}

void test("claudeRequest ships the cache breakpoints and never exceeds four", () => {
	const history: (Message & TranslatableMessage)[] = [
		claudeMessage("s0", "system", "opening"),
	];
	for (let turn = 0; turn < 16; turn++) {
		history.push(claudeMessage(`u${turn}`, "user", `q${turn}`));
		history.push(claudeMessage(`a${turn}`, "assistant", `r${turn}`));
	}
	const body = claudeRequest(
		{
			provider: "claude",
			model: "claude-opus-5",
			messages: history,
			system: "explicit",
			tools: [
				{
					name: "write",
					description: "write a file",
					parameters: { type: "object" },
				},
				{ name: "bash", description: "run", parameters: { type: "object" } },
			],
		},
		history,
		32_000,
		{ type: "adaptive", display: "summarized" },
		"high",
		"5m",
		true,
		[],
	).body;
	const system = body.system as Record<string, unknown>[];
	const messages = body.messages as { content: Record<string, unknown>[] }[];
	const marked = [
		...system,
		...messages.flatMap((entry) => entry.content),
	].filter((block) => block.cache_control !== undefined);
	assert.equal(
		marked.length,
		4,
		"one on system plus three across the history is Anthropic's maximum",
	);
	assert.deepEqual(
		system.at(-1)?.cache_control,
		{ type: "ephemeral" },
		"the tools+system prefix is cached",
	);
	assert.deepEqual(
		(body.tools as { name: string }[]).map((tool) => tool.name),
		["bash", "write"],
		"tools ride in name order",
	);
	assert.deepEqual(body.thinking, { type: "adaptive", display: "summarized" });
	assert.deepEqual(body.output_config, { effort: "high" });
	assert.equal(body.stream, true);
});

/**
 * リクエストにブレークポイントを 4 つすべて配置できる長さの会話履歴
 */
function claudeHistory(turns: number): (Message & TranslatableMessage)[] {
	const history: (Message & TranslatableMessage)[] = [
		claudeMessage("s0", "system", "opening"),
	];
	for (let turn = 0; turn < turns; turn++) {
		history.push(claudeMessage(`u${turn}`, "user", `q${turn}`));
		history.push(claudeMessage(`a${turn}`, "assistant", `r${turn}`));
	}
	return history;
}

/**
 * リクエスト本文の全 `cache_control` マーカー
 *
 * 送信時の順序（ツール、システム、メッセージ）で並べる
 */
function cacheMarkers(body: Record<string, unknown>): unknown[] {
	const system = body.system as Record<string, unknown>[];
	const messages = body.messages as { content: Record<string, unknown>[] }[];
	return [...system, ...messages.flatMap((entry) => entry.content)]
		.filter((block) => block.cache_control !== undefined)
		.map((block) => block.cache_control);
}

void test("the default Claude configuration is byte-identical to the five-minute request", () => {
	const history = claudeHistory(16);
	const options = {
		provider: "claude",
		model: "claude-opus-5",
		messages: history,
		system: "explicit",
	};
	const implicit = claudeRequest(
		options,
		history,
		32_000,
		undefined,
		undefined,
		resolveConfig({}).claudePromptCacheTtl,
		true,
		[],
	).body;
	const explicit = claudeRequest(
		options,
		history,
		32_000,
		undefined,
		undefined,
		"5m",
		true,
		[],
	).body;
	assert.equal(
		JSON.stringify(explicit),
		JSON.stringify(implicit),
		"opting in to 5m changes nothing on the wire",
	);
	assert.deepEqual(
		cacheMarkers(implicit),
		Array(4).fill({ type: "ephemeral" }),
	);
	assert.equal(
		JSON.stringify(implicit).includes('"ttl"'),
		false,
		"no ttl field is sent by default",
	);
});

void test("claudeRequest marks every breakpoint one-hour when asked, and only the marker changes", () => {
	const history = claudeHistory(16);
	const options = {
		provider: "claude",
		model: "claude-opus-5",
		messages: history,
		system: "explicit",
	};
	const short = claudeRequest(
		options,
		history,
		32_000,
		undefined,
		undefined,
		"5m",
		true,
		[],
	).body;
	const long = claudeRequest(
		options,
		history,
		32_000,
		undefined,
		undefined,
		"1h",
		true,
		[],
	).body;
	assert.deepEqual(
		cacheMarkers(long),
		Array(4).fill({ type: "ephemeral", ttl: "1h" }),
	);
	assert.equal(
		JSON.stringify(long).replaceAll(',"ttl":"1h"', ""),
		JSON.stringify(short),
	);
});

void test("claudeRequest never puts a one-hour mark after a five-minute one", () => {
	for (const ttl of ["5m", "1h"] as const) {
		const history = claudeHistory(16);
		const body = claudeRequest(
			{
				provider: "claude",
				model: "claude-opus-5",
				messages: history,
				system: "explicit",
			},
			history,
			32_000,
			undefined,
			undefined,
			ttl,
			true,
			[],
		).body;
		const ttls = new Set(
			cacheMarkers(body).map(
				(marker) => (marker as { ttl?: string }).ttl ?? "5m",
			),
		);
		assert.deepEqual([...ttls], [ttl]);
	}
});

void test("claudeRequest keeps auxiliary calls (compaction, session titles) on five minutes even when 1h is set", () => {
	for (const purpose of ["compaction", "session-title"] as const) {
		const history = claudeHistory(16);
		const body = claudeRequest(
			{
				provider: "claude",
				model: "claude-opus-5",
				messages: history,
				system: "explicit",
				purpose,
			},
			history,
			32_000,
			undefined,
			undefined,
			"1h",
			true,
			[],
		).body;
		assert.deepEqual(
			cacheMarkers(body),
			Array(4).fill({ type: "ephemeral" }),
			purpose,
		);
	}
	const history = claudeHistory(16);
	const ordinary = claudeRequest(
		{
			provider: "claude",
			model: "claude-opus-5",
			messages: history,
			system: "explicit",
		},
		history,
		32_000,
		undefined,
		undefined,
		"1h",
		true,
		[],
	).body;
	assert.deepEqual(
		cacheMarkers(ordinary),
		Array(4).fill({ type: "ephemeral", ttl: "1h" }),
		"ordinary requests still get 1h",
	);
});

void test("the plugin Config accepts 5m and 1h for claudePromptCacheTtl, defaults to 5m, and rejects the rest", () => {
	const parse = (value: unknown): { claudePromptCacheTtl?: string } => {
		const result = Config["~standard"].validate(value);
		if (result instanceof Promise) {
			throw new Error("Config validation must be synchronous");
		}
		if (result.issues !== undefined) {
			throw new Error(
				result.issues
					.map(
						(issue) =>
							`${(issue.path ?? []).map((segment) => (typeof segment === "object" ? segment.key : segment)).join(".")} ${issue.message}`,
					)
					.join("; "),
			);
		}
		const parsed = result.value;
		if (typeof parsed !== "object" || parsed === null) {
			throw new Error("Config validation returned a non-object");
		}
		const ttl =
			"claudePromptCacheTtl" in parsed
				? parsed.claudePromptCacheTtl
				: undefined;
		return typeof ttl === "string" ? { claudePromptCacheTtl: ttl } : {};
	};
	assert.equal(parse({}).claudePromptCacheTtl, "5m");
	assert.equal(
		parse({ claudePromptCacheTtl: "5m" }).claudePromptCacheTtl,
		"5m",
	);
	assert.equal(
		parse({ claudePromptCacheTtl: "1h" }).claudePromptCacheTtl,
		"1h",
	);
	for (const invalid of ["2h", "1H", "60m", "", 3600, true]) {
		assert.throws(
			() => parse({ claudePromptCacheTtl: invalid }),
			/claudePromptCacheTtl/,
			`rejects ${JSON.stringify(invalid)}`,
		);
	}
});

void test("claudeRequest omits tools, thinking and effort when the request carries none", () => {
	const history: (Message & TranslatableMessage)[] = [
		claudeMessage("u0", "user", "hi"),
	];
	const body = claudeRequest(
		{ provider: "claude", model: "claude-opus-5", messages: history },
		history,
		32_000,
		undefined,
		undefined,
		"5m",
		true,
		[],
	).body;
	assert.equal("tools" in body, false);
	assert.equal("thinking" in body, false);
	assert.equal("output_config" in body, false);
	assert.equal("metadata" in body, false);
	assert.equal(body.max_tokens, 32_000);
});

void test("modalities: codex and claude declare image input; grok gates text-only models", async () => {
	const codex = codexAdapter({ session: codexSession, discovery: false });
	const codexModels = await codex.listModels("codex");
	assert.deepEqual(codexModels[0]?.inputModalities, ["text", "image"]);
	const codexResolved = await codex.resolveModel("codex", "gpt-5.1-codex");
	assert.deepEqual(codexResolved.inputModalities, ["text", "image"]);

	const claude = new ClaudeAdapter({
		...adapterDefaults,
		resolveCliVersion: async () => "2.1.99",
		models: STATIC_CLAUDE,
		streamIdleTimeoutMs: 1000,
		tokens: fixtureAccounts("claude", { acct: claudeSession }),
		discovery: false,
	});
	assert.deepEqual((await claude.listModels("claude"))[0]?.inputModalities, [
		"text",
		"image",
	]);

	const grok = new GrokAdapter({
		...adapterDefaults,
		models: [
			{ id: "grok-4" },
			{ id: "grok-code-fast-1" },
			{ id: "grok-embedding-1" },
		],
		streamIdleTimeoutMs: 1000,
		tokens: fixtureAccounts("grok", { acct: grokSession }),
		discovery: false,
	});
	const grokModels = await grok.listModels("grok");
	assert.deepEqual(grokModels[0]?.inputModalities, ["text", "image"]);
	assert.deepEqual(grokModels[1]?.inputModalities, ["text"]);
	assert.deepEqual(grokModels[2]?.inputModalities, ["text"]);
	assert.deepEqual(
		(await grok.resolveModel("grok", "grok-4.6")).inputModalities,
		["text", "image"],
	);
	assert.deepEqual(
		(await grok.resolveModel("grok", "grok-code-fast-1")).inputModalities,
		["text"],
	);
});

void test("modalities: config entry inputModalities win over the provider default", async () => {
	const adapter = new CodexAdapter({
		...adapterDefaults,
		resolveClientVersion,
		models: [{ id: "gpt-5.1-codex", inputModalities: ["text"] }],
		streamIdleTimeoutMs: 1000,
		tokens: fixtureAccounts("codex", { acct: codexSession }),
		discovery: false,
	});
	assert.deepEqual((await adapter.listModels("codex"))[0]?.inputModalities, [
		"text",
	]);
	assert.deepEqual(
		(await adapter.resolveModel("codex", "gpt-5.1-codex")).inputModalities,
		["text"],
	);
});

void test("grok discovery drops generation and embedding models", async (t) => {
	mockJson(t, {
		data: [
			{ id: "grok-4.6" },
			{ id: "grok-build-0.1" },
			{ id: "grok-imagine-image" },
			{ id: "grok-imagine-image-2.0" },
			{ id: "grok-imagine-video-1.5" },
			{ id: "grok-embedding-1" },
		],
	});
	const adapter = new GrokAdapter({
		...adapterDefaults,
		models: STATIC_GROK,
		streamIdleTimeoutMs: 1000,
		tokens: fixtureAccounts("grok", { acct: grokSession }),
		discovery: true,
	});
	const models = await adapter.listModels("grok");
	assert.deepEqual(
		models.map((model) => model.id),
		["grok-4.6", "grok-build-0.1"],
	);
});

/**
 * モデルの有無を判定する基準となる api.x.ai のモデル一覧
 */
const GROK_API_PAYLOAD = {
	data: [{ id: "grok-4.6" }, { id: "grok-4.5" }, { id: "grok-build-0.1" }],
};

/**
 * 各モデルの推論レベル、名前、コンテキスト長を補う CLI カタログ
 *
 * 実際のペイロードと同様に grok-4.6 の 2 つのレベルを `default: true` とし、トップレベルの `reasoning_effort` フィールドが優先されることを検証する
 */
const GROK_CLI_PAYLOAD = {
	data: [
		{
			id: "grok-4.6",
			name: "Grok 4.6",
			description: "frontier",
			context_window: 500_000,
			supports_reasoning_effort: true,
			reasoning_effort: "high",
			reasoning_efforts: [
				{ value: "xhigh", label: "Extra High Effort", default: true },
				{
					value: "high",
					label: "High Effort",
					description: "extensive reasoning",
					default: true,
				},
				{ value: "medium", label: "Medium Effort" },
				{ value: "low", label: "Low Effort" },
			],
		},
		{
			id: "grok-4.5",
			name: "Grok 4.5",
			context_window: 500_000,
			supports_reasoning_effort: true,
			reasoning_effort: "high",
			reasoning_efforts: [
				{ value: "high", label: "High Effort", default: true },
				{ value: "medium", label: "Medium Effort" },
				{ value: "low", label: "Low Effort" },
			],
		},
	],
};

/**
 * URL に応じて CLI カタログと api.x.ai のモデル一覧の応答を切り替える fetch
 */
function grokDualFetch(
	cliPayload: unknown = GROK_CLI_PAYLOAD,
	cliStatus = 200,
): typeof fetch {
	return ((url: unknown) => {
		const isCliCatalog = String(url).includes("cli-chat-proxy");
		return Promise.resolve(
			new Response(
				JSON.stringify(isCliCatalog ? cliPayload : GROK_API_PAYLOAD),
				{ status: isCliCatalog ? cliStatus : 200 },
			),
		);
	}) as typeof fetch;
}

void test("grok discovery merges CLI-catalog reasoning metadata by model id", async (t) => {
	t.mock.method(globalThis, "fetch", grokDualFetch());
	const adapter = new GrokAdapter({
		...adapterDefaults,
		models: STATIC_GROK,
		streamIdleTimeoutMs: 1000,
		tokens: fixtureAccounts("grok", { acct: grokSession }),
		discovery: true,
	});
	const models = await adapter.listModels("grok");
	assert.deepEqual(
		models.map((model) => model.name),
		["Grok 4.6", "Grok 4.5", "grok-build-0.1"],
	);
	assert.equal(models[0]?.description, "frontier");

	const g46 = await adapter.resolveModel("grok", "grok-4.6");
	assert.deepEqual(
		g46.reasoning?.efforts.map((effort) => effort.id),
		["low", "medium", "high", "xhigh"],
	);
	assert.equal(g46.reasoning?.efforts[2]?.name, "High Effort");
	assert.equal(g46.reasoning?.efforts[2].description, "extensive reasoning");
	assert.equal(g46.reasoning?.defaultEffort, "high");
	assert.equal(g46.context?.contextWindow, 500_000);

	const g45 = await adapter.resolveModel("grok", "grok-4.5");
	assert.deepEqual(
		g45.reasoning?.efforts.map((effort) => effort.id),
		["low", "medium", "high"],
	);

	const build = await adapter.resolveModel("grok", "grok-build-0.1");
	assert.equal(build.reasoning, undefined);
	assert.equal(build.context?.contextWindow, 256_000);
});

void test("grok discovery orders CLI efforts weakest-first and keeps unknown ids last", async (t) => {
	t.mock.method(
		globalThis,
		"fetch",
		grokDualFetch({
			data: [
				{
					id: "grok-4.6",
					supports_reasoning_effort: true,
					reasoning_effort: "high",
					reasoning_efforts: [
						{ value: "turbo" },
						{ value: "max" },
						{ value: "constructor" },
						{ value: "xhigh" },
						{ value: "high" },
						{ value: "minimal" },
						{ value: "medium" },
						{ value: "low" },
					],
				},
			],
		}),
	);
	const adapter = new GrokAdapter({
		...adapterDefaults,
		models: STATIC_GROK,
		streamIdleTimeoutMs: 1000,
		tokens: fixtureAccounts("grok", { acct: grokSession }),
		discovery: true,
	});
	await adapter.listModels("grok");
	const g46 = await adapter.resolveModel("grok", "grok-4.6");
	assert.deepEqual(
		g46.reasoning?.efforts.map((effort) => effort.id),
		[
			"minimal",
			"low",
			"medium",
			"high",
			"xhigh",
			"max",
			"turbo",
			"constructor",
		],
	);
	assert.equal(g46.reasoning?.defaultEffort, "high");
});

void test("grok discovery survives a CLI catalog failure with a warning", async (t) => {
	const warnings: string[] = [];
	t.mock.method(globalThis, "fetch", grokDualFetch({ error: "boom" }, 500));
	const adapter = new GrokAdapter({
		...adapterDefaults,
		models: STATIC_GROK,
		streamIdleTimeoutMs: 1000,
		tokens: fixtureAccounts("grok", { acct: grokSession }),
		discovery: true,
		onWarn: (message) => warnings.push(message),
	});
	const models = await adapter.listModels("grok");
	assert.deepEqual(
		models.map((model) => model.id),
		["grok-4.6", "grok-4.5", "grok-build-0.1"],
	);
	assert.equal(warnings.length, 1);
	const [warning] = warnings;
	assert.ok(warning);
	assert.match(warning, /CLI catalog fetch failed/);
	assert.equal(
		(await adapter.resolveModel("grok", "grok-4.6")).reasoning,
		undefined,
	);
});

void test("grok discovery keeps last-known reasoning when the CLI catalog fails", async (t) => {
	const warnings: string[] = [];
	const store = memoryCatalogStore({
		at: Date.now() - 3_600_000,
		models: [
			{
				id: "grok-4.6",
				name: "Grok 4.6",
				contextWindow: 500_000,
				reasoning: {
					efforts: [
						{ id: ReasoningEffortId("xhigh"), name: "Extra High Effort" },
						{ id: ReasoningEffortId("high"), name: "High Effort" },
					],
					defaultEffort: ReasoningEffortId("high"),
				},
			},
		],
	});
	t.mock.method(globalThis, "fetch", grokDualFetch({ error: "boom" }, 500));
	const adapter = new GrokAdapter({
		...adapterDefaults,
		models: STATIC_GROK,
		streamIdleTimeoutMs: 1000,
		tokens: fixtureAccounts("grok", { acct: grokSession }),
		discovery: true,
		onWarn: (message) => warnings.push(message),
		catalogStore: store,
	});
	await adapter.listOwnModels("grok", undefined, undefined, false);
	const resolved = await adapter.resolveModel("grok", "grok-4.6");
	assert.deepEqual(
		resolved.reasoning?.efforts.map((effort) => effort.id),
		["xhigh", "high"],
	);
	assert.equal(resolved.reasoning?.defaultEffort, "high");
	assert.equal(resolved.context?.contextWindow, 500_000);
	const [warning] = warnings;
	assert.ok(warning);
	assert.match(warning, /keeping last-known reasoning efforts/);
	await settle();
	assert.equal(
		store.saved()?.models.find((model) => model.id === "grok-4.6")?.reasoning
			?.defaultEffort,
		"high",
	);
});

void test("grok discovery keeps last-known reasoning when the CLI catalog omits a model", async (t) => {
	const store = memoryCatalogStore({
		at: Date.now() - 3_600_000,
		models: [
			{
				id: "grok-4.6",
				name: "Grok 4.6",
				reasoning: {
					efforts: [
						{ id: ReasoningEffortId("xhigh"), name: "Extra High Effort" },
						{ id: ReasoningEffortId("high"), name: "High Effort" },
					],
					defaultEffort: ReasoningEffortId("high"),
				},
			},
		],
	});
	t.mock.method(
		globalThis,
		"fetch",
		grokDualFetch({
			data: GROK_CLI_PAYLOAD.data.filter((entry) => entry.id === "grok-4.5"),
		}),
	);
	const adapter = new GrokAdapter({
		...adapterDefaults,
		models: STATIC_GROK,
		streamIdleTimeoutMs: 1000,
		tokens: fixtureAccounts("grok", { acct: grokSession }),
		discovery: true,
		catalogStore: store,
	});
	await adapter.listOwnModels("grok", undefined, undefined, false);
	const g46 = await adapter.resolveModel("grok", "grok-4.6");
	assert.deepEqual(
		g46.reasoning?.efforts.map((effort) => effort.id),
		["xhigh", "high"],
	);
	const g45 = await adapter.resolveModel("grok", "grok-4.5");
	assert.deepEqual(
		g45.reasoning?.efforts.map((effort) => effort.id),
		["low", "medium", "high"],
	);
});

void test("grok entries without reasoning support expose no efforts", async (t) => {
	const cliPayload = {
		data: [
			{ id: "grok-4.6", supports_reasoning_effort: false },
			{
				id: "grok-4.5",
				supports_reasoning_effort: true,
				reasoning_efforts: [],
			},
		],
	};
	t.mock.method(globalThis, "fetch", grokDualFetch(cliPayload));
	const adapter = new GrokAdapter({
		...adapterDefaults,
		models: STATIC_GROK,
		streamIdleTimeoutMs: 1000,
		tokens: fixtureAccounts("grok", { acct: grokSession }),
		discovery: true,
	});
	await adapter.listModels("grok");
	assert.equal(
		(await adapter.resolveModel("grok", "grok-4.6")).reasoning,
		undefined,
	);
	assert.equal(
		(await adapter.resolveModel("grok", "grok-4.5")).reasoning,
		undefined,
	);
});

void test("empty discovery payload falls back to the static catalog with a warning", async (t) => {
	const warnings: string[] = [];
	mockJson(t, { models: [] });
	const adapter = codexAdapter({ session: codexSession, warnings });
	const models = await adapter.listModels("codex");
	assert.deepEqual(
		models.map((model) => model.id),
		["gpt-5.1-codex"],
	);
	assert.equal(warnings.length, 1);
	const [warning] = warnings;
	assert.ok(warning);
	assert.match(warning, /empty catalog/);
});

/**
 * 保存したスナップショットを参照できる、メモリ上のテスト用 `CatalogPersistence`
 */
function memoryCatalogStore(initial?: CatalogSnapshot): CatalogPersistence & {
	saved: () => CatalogSnapshot | undefined;
} {
	let stored = initial;
	return {
		load: () => Promise.resolve(stored),
		save: (snapshot) => {
			stored = snapshot;
			return Promise.resolve();
		},
		clear: () => {
			stored = undefined;
			return Promise.resolve();
		},
		saved: () => stored,
	};
}

/**
 * 呼び出し元が待機しない Promise チェーン（バックグラウンド更新、更新時の書き込み）の完了を待つ
 */
function settle(): Promise<void> {
	return new Promise((resolve) => setImmediate(resolve));
}

void test("ModelCatalogCache keeps expired metadata after a failed refresh and retries immediately on demand", async (t) => {
	t.mock.timers.enable({ apis: ["Date"] });
	const cache = new ModelCatalogCache(adapterDefaults.catalogStore, noop);
	const original = [{ id: "a", name: "A", contextWindow: 500_000 }];
	const updated = [{ id: "b", name: "B" }];
	const fetcher = t.mock.fn(async () => structuredClone(updated));
	assert.deepEqual(
		await cache.resolve(async () => structuredClone(original)),
		original,
	);
	t.mock.timers.tick(5 * 60_000);
	assert.deepEqual(await cache.resolve(fetcher), original);
	assert.equal(fetcher.mock.callCount(), 0);

	const offline = new Error("offline");
	await assert.rejects(
		cache.get(() => Promise.reject(offline), false),
		(error) => error === offline,
	);
	assert.deepEqual(cache.lastKnown(), original);
	assert.deepEqual(await cache.resolve(fetcher), original);
	assert.deepEqual(await cache.get(fetcher, true), original);
	assert.equal(fetcher.mock.callCount(), 0);

	assert.deepEqual(await cache.get(fetcher, false), updated);
	assert.deepEqual(await cache.resolve(fetcher), updated);
	assert.equal(fetcher.mock.callCount(), 1);
});

void test("ModelCatalogCache resolve on a cold cache without persistence awaits one fetch", async () => {
	const cache = new ModelCatalogCache(adapterDefaults.catalogStore, noop);
	assert.equal(
		await cache.resolve(() => Promise.reject(new Error("offline"))),
		undefined,
	);
	const models = await cache.resolve(() =>
		Promise.resolve([{ id: "a", name: "A" }]),
	);
	assert.deepEqual(
		models?.map((model) => model.id),
		["a"],
	);
});

void test("Codex refreshes at exactly five minutes without expiring the last-known catalog", async (t) => {
	t.mock.timers.enable({ apis: ["Date"] });
	const adapter = codexAdapter({ session: codexSession });
	const wire = mockJson(t, { models: [{ slug: "a" }] });
	const list = async () =>
		(await adapter.listOwnModels("codex", "acct", undefined, false)).map(
			(model) => model.id,
		);
	assert.equal(await adapter.lastKnownOwnModels("codex", "acct"), undefined);
	assert.deepEqual(await list(), ["a"]);
	wire.mock.mockImplementation(async () =>
		Response.json({ models: [{ slug: "b" }] }),
	);
	t.mock.timers.tick(5 * 60_000 - 1);
	assert.deepEqual(await list(), ["a"]);
	assert.equal(wire.mock.callCount(), 1);
	t.mock.timers.tick(1);
	const known = await adapter.lastKnownOwnModels("codex", "acct");
	assert.deepEqual(
		known?.map((model) => model.id),
		["a"],
	);
	assert.deepEqual(await list(), ["b"]);
	assert.equal(wire.mock.callCount(), 2);
});

void test("ModelCatalogCache invalidate drops in-flight work so it cannot write back", async () => {
	const cache = new ModelCatalogCache(adapterDefaults.catalogStore, noop);
	let finishFirst!: (models: { id: string; name: string }[]) => void;
	const first = cache.get(
		() =>
			new Promise((resolve) => {
				finishFirst = resolve;
			}),
		false,
	);
	await settle();
	cache.invalidate();
	const second = cache.get(
		() => Promise.resolve([{ id: "good", name: "Good" }]),
		false,
	);
	finishFirst([{ id: "expired", name: "Expired" }]);
	assert.deepEqual(
		(await first).map((model) => model.id),
		["expired"],
	);
	assert.deepEqual(
		(await second).map((model) => model.id),
		["good"],
	);
	assert.deepEqual(
		cache.lastKnown()?.map((model) => model.id),
		["good"],
	);
});

void test("grok resolveModel on a cold cache fetches the catalog itself", async (t) => {
	t.mock.method(globalThis, "fetch", grokDualFetch());
	const adapter = new GrokAdapter({
		...adapterDefaults,
		models: STATIC_GROK,
		streamIdleTimeoutMs: 1000,
		tokens: fixtureAccounts("grok", { acct: grokSession }),
		discovery: true,
	});
	const resolved = await adapter.resolveModel("grok", "grok-4.6");
	assert.deepEqual(
		resolved.reasoning?.efforts.map((effort) => effort.id),
		["low", "medium", "high", "xhigh"],
	);
	assert.equal(resolved.reasoning?.defaultEffort, "high");
});

void test("grok resolveModel falls back to the persisted catalog when discovery fails", async (t) => {
	const store = memoryCatalogStore({
		at: Date.now() - 3_600_000,
		models: [
			{
				id: "grok-4.6",
				name: "Grok 4.6",
				contextWindow: 500_000,
				reasoning: {
					efforts: [
						{ id: ReasoningEffortId("high"), name: "High Effort" },
						{ id: ReasoningEffortId("low"), name: "Low Effort" },
					],
					defaultEffort: ReasoningEffortId("high"),
				},
			},
		],
	});
	const failing: typeof fetch = () => Promise.reject(new Error("offline"));
	t.mock.method(globalThis, "fetch", failing);
	const adapter = new GrokAdapter({
		...adapterDefaults,
		models: STATIC_GROK,
		streamIdleTimeoutMs: 1000,
		tokens: fixtureAccounts("grok", { acct: grokSession }),
		discovery: true,
		catalogStore: store,
	});
	const resolved = await adapter.resolveModel("grok", "grok-4.6");
	assert.deepEqual(
		resolved.reasoning?.efforts.map((effort) => effort.id),
		["high", "low"],
	);
	assert.equal(resolved.context?.contextWindow, 500_000);
});

void test("grok resolveModel survives discovery failure with no persisted catalog", async (t) => {
	const failing: typeof fetch = () => Promise.reject(new Error("offline"));
	t.mock.method(globalThis, "fetch", failing);
	const adapter = new GrokAdapter({
		...adapterDefaults,
		models: STATIC_GROK,
		streamIdleTimeoutMs: 1000,
		tokens: fixtureAccounts("grok", { acct: grokSession }),
		discovery: true,
	});
	const resolved = await adapter.resolveModel("grok", "grok-4.6");
	assert.equal(resolved.reasoning, undefined);
	assert.equal(resolved.context?.contextWindow, 256_000);
});

void test("grok discovery writes the fetched catalog through to the store", async (t) => {
	const store = memoryCatalogStore();
	t.mock.method(globalThis, "fetch", grokDualFetch());
	const adapter = new GrokAdapter({
		...adapterDefaults,
		models: STATIC_GROK,
		streamIdleTimeoutMs: 1000,
		tokens: fixtureAccounts("grok", { acct: grokSession }),
		discovery: true,
		catalogStore: store,
	});
	await adapter.listModels("grok");
	await settle();
	const snapshot = store.saved();
	assert.notEqual(snapshot, undefined);
	const g46 = snapshot?.models.find((model) => model.id === "grok-4.6");
	assert.equal(g46?.reasoning?.defaultEffort, "high");
});

void test("grok scheduled discovery retries a 401 after a forced refresh before invalidating", async (t) => {
	const store = memoryCatalogStore({
		at: Date.now() - 3_600_000,
		models: [
			{
				id: "grok-4.6",
				name: "Grok 4.6",
				reasoning: {
					efforts: [{ id: ReasoningEffortId("high"), name: "High Effort" }],
					defaultEffort: ReasoningEffortId("high"),
				},
			},
		],
	});
	let modelsCalls = 0;
	const fetchFn: typeof fetch = ((url: unknown) => {
		const isCli = String(url).includes("cli-chat-proxy");
		if (isCli) {
			return Promise.resolve(
				new Response(JSON.stringify(GROK_CLI_PAYLOAD), { status: 200 }),
			);
		}
		modelsCalls += 1;
		if (modelsCalls === 1) {
			return Promise.resolve(new Response("{}", { status: 401 }));
		}
		return Promise.resolve(
			new Response(JSON.stringify(GROK_API_PAYLOAD), { status: 200 }),
		);
	}) as typeof fetch;
	t.mock.method(globalThis, "fetch", fetchFn);
	const adapter = new GrokAdapter({
		...adapterDefaults,
		models: STATIC_GROK,
		streamIdleTimeoutMs: 1000,
		tokens: fixtureAccounts("grok", { acct: grokSession }),
		discovery: true,
		catalogStore: store,
	});
	const models = await adapter.listOwnModels(
		"grok",
		undefined,
		undefined,
		false,
	);
	assert.deepEqual(
		models.map((model) => model.id),
		["grok-4.6", "grok-4.5", "grok-build-0.1"],
	);
	assert.equal(modelsCalls, 2);
	await settle();
	assert.notEqual(store.saved(), undefined);
	assert.equal(
		(await adapter.resolveModel("grok", "grok-4.6")).reasoning?.defaultEffort,
		"high",
	);
});

void test("grok scheduled discovery invalidates the catalog after a 401 that survives forced refresh", async (t) => {
	const store = memoryCatalogStore({
		at: Date.now() - 3_600_000,
		models: [
			{
				id: "grok-4.6",
				name: "Grok 4.6",
				reasoning: {
					efforts: [{ id: ReasoningEffortId("high"), name: "High Effort" }],
					defaultEffort: ReasoningEffortId("high"),
				},
			},
		],
	});
	const fetchFn: typeof fetch = ((url: unknown) => {
		const isCli = String(url).includes("cli-chat-proxy");
		return Promise.resolve(
			new Response(JSON.stringify(isCli ? GROK_CLI_PAYLOAD : {}), {
				status: isCli ? 200 : 401,
			}),
		);
	}) as typeof fetch;
	t.mock.method(globalThis, "fetch", fetchFn);
	const adapter = new GrokAdapter({
		...adapterDefaults,
		models: STATIC_GROK,
		streamIdleTimeoutMs: 1000,
		tokens: fixtureAccounts("grok", { acct: grokSession }),
		discovery: true,
		catalogStore: store,
	});
	const models = await adapter.listOwnModels(
		"grok",
		undefined,
		undefined,
		false,
	);
	assert.deepEqual(
		models.map((model) => model.id),
		["grok-4"],
	);
	await settle();
	assert.equal(store.saved(), undefined);
});

void test("codex resolveModel on a cold cache fetches the catalog itself", async (t) => {
	mockJson(t, CODEX_MODELS_PAYLOAD);
	const adapter = codexAdapter({ session: codexSession });
	const resolved = await adapter.resolveModel("codex", "gpt-5.2-codex");
	assert.deepEqual(
		resolved.reasoning?.efforts.map((effort) => effort.id),
		["low", "high"],
	);
	assert.equal(resolved.context?.contextWindow, 500_000);
});

const STATIC_COPILOT = [
	{
		id: "gpt-4o",
		name: "GPT-4o",
		inputModalities: ["text", "image"] as ("text" | "image")[],
	},
];

function copilotAdapter(overrides: {
	session?: CopilotSession;
	discovery?: boolean;
	warnings?: string[];
}): CopilotAdapter {
	return new CopilotAdapter({
		...adapterDefaults,
		models: STATIC_COPILOT,
		streamIdleTimeoutMs: 1000,
		tokens: fixtureAccounts<CopilotSession>(
			"copilot",
			overrides.session ? { acct: overrides.session } : {},
		),
		discovery: overrides.discovery ?? true,
		...(overrides.warnings === undefined
			? {}
			: {
					onWarn: (message: string) => {
						overrides.warnings?.push(message);
					},
				}),
	});
}

const COPILOT_MODELS_PAYLOAD = {
	data: [
		{
			id: "gpt-4.1",
			name: "GPT-4.1",
			model_picker_enabled: true,
			policy: { state: "enabled" },
			supported_endpoints: ["/chat/completions"],
			capabilities: {
				supports: { vision: true, tool_calls: true },
				limits: { max_context_window_tokens: 1_000_000 },
			},
		},
		{
			id: "o4-mini",
			name: "o4 Mini",
			model_picker_enabled: true,
			policy: { state: "enabled" },
			supported_endpoints: ["/chat/completions", "/responses"],
			capabilities: {
				supports: {
					vision: false,
					reasoning_effort: ["low", "medium", "high"],
				},
			},
		},
		{
			id: "gpt-5.6-sol",
			name: "GPT-5.6 Sol",
			model_picker_enabled: true,
			policy: { state: "enabled" },
			supported_endpoints: ["/responses", "ws:/responses"],
			capabilities: {
				supports: {
					vision: true,
					reasoning_effort: ["low", "medium", "high", "xhigh"],
				},
				limits: { max_context_window_tokens: 1_050_000 },
			},
		},
		{
			id: "picker-hidden",
			model_picker_enabled: false,
			policy: { state: "enabled" },
		},
		{
			id: "policy-disabled",
			model_picker_enabled: true,
			policy: { state: "disabled" },
		},
		{
			id: "ws-only",
			model_picker_enabled: true,
			policy: { state: "enabled" },
			supported_endpoints: ["ws:/responses"],
		},
	],
};

void test("copilot listModels returns [] when logged out", async () => {
	const adapter = copilotAdapter({});
	assert.deepEqual(await adapter.listModels("copilot"), []);
});

void test("copilot listModels maps the discovered catalog and filters unusable entries", async (t) => {
	mockJson(t, COPILOT_MODELS_PAYLOAD);
	const adapter = copilotAdapter({ session: copilotSession });
	const models = await adapter.listModels("copilot");
	assert.deepEqual(
		models.map((model) => model.id),
		["gpt-4.1", "o4-mini", "gpt-5.6-sol"],
	);
	assert.deepEqual(models[0]?.inputModalities, ["text", "image"]);
	assert.deepEqual(models[1]?.inputModalities, ["text"]);
	assert.deepEqual(models[2]?.inputModalities, ["text", "image"]);
	assert.equal(models[0]?.name, "GPT-4.1");
});

void test("copilot discovery records the wire protocol per model", async (t) => {
	mockJson(t, COPILOT_MODELS_PAYLOAD);
	const discovered = await fetchCopilotModels(copilotSession, undefined);
	assert.deepEqual(
		discovered.map((model) => [
			model.id,
			model.copilotWire ?? "chat-completions",
		]),
		[
			["gpt-4.1", "chat-completions"],
			["o4-mini", "chat-completions"],
			["gpt-5.6-sol", "responses"],
		],
	);
	assert.equal(discovered[0]?.copilotResponses, undefined);
	assert.equal(discovered[1]?.copilotResponses, true);
	assert.equal(discovered[2]?.copilotResponses, true);
	assert.equal(discovered[2]?.contextWindow, 1_050_000);
});

void test("copilot discovery maps the supports.reasoning_effort array into efforts", async (t) => {
	mockJson(t, COPILOT_MODELS_PAYLOAD);
	const discovered = await fetchCopilotModels(copilotSession, undefined);
	assert.equal(discovered[0]?.reasoning, undefined);
	const o4 = discovered[1]?.reasoning;
	assert.deepEqual(
		o4?.efforts.map((effort) => [effort.id, effort.name]),
		[
			["low", "Low"],
			["medium", "Medium"],
			["high", "High"],
		],
	);
	assert.equal(o4?.defaultEffort, undefined);
	const sol = discovered[2]?.reasoning;
	assert.equal(sol?.efforts[3]?.name, "Extra High");
});

void test("copilot discovery tolerates duplicate, empty, and null effort entries", async (t) => {
	mockJson(t, {
		data: [
			{
				id: "gpt-5.1",
				name: "GPT-5.1",
				model_picker_enabled: true,
				policy: { state: "enabled" },
				supported_endpoints: ["/chat/completions"],
				capabilities: {
					supports: { reasoning_effort: ["high", "high", "", "max"] },
				},
			},
			{
				id: "claude-opus-4-5",
				name: "Claude Opus 4.5",
				model_picker_enabled: true,
				policy: { state: "enabled" },
				supported_endpoints: ["/chat/completions"],
				capabilities: { supports: { reasoning_effort: null } },
			},
		],
	});
	const models = await fetchCopilotModels(copilotSession, undefined);
	assert.deepEqual(
		models[0]?.reasoning?.efforts.map((effort) => [effort.id, effort.name]),
		[
			["high", "High"],
			["max", "Max"],
		],
	);
	assert.equal(models[1]?.reasoning, undefined);
});

void test("copilot resolveModel serves discovered reasoning efforts", async (t) => {
	mockJson(t, COPILOT_MODELS_PAYLOAD);
	const adapter = copilotAdapter({ session: copilotSession });
	await adapter.listModels("copilot");
	const resolved = await adapter.resolveModel("copilot", "o4-mini");
	assert.deepEqual(
		resolved.reasoning?.efforts.map((effort) => effort.id),
		["low", "medium", "high"],
	);
	const sol = await adapter.resolveModel("copilot", "gpt-5.6-sol");
	assert.deepEqual(
		sol.reasoning?.efforts.map((effort) => effort.id),
		["low", "medium", "high", "xhigh"],
	);
	assert.equal(
		(await adapter.resolveModel("copilot", "gpt-4.1")).reasoning,
		undefined,
	);
	assert.equal(
		(await adapter.resolveModel("copilot", "policy-disabled")).reasoning,
		undefined,
	);
});

void test("copilot resolveModel serves discovered context windows and modalities", async (t) => {
	mockJson(t, COPILOT_MODELS_PAYLOAD);
	const adapter = copilotAdapter({ session: copilotSession });
	const resolved = await adapter.resolveModel("copilot", "gpt-4.1");
	assert.equal(resolved.context?.contextWindow, 1_000_000);
	assert.deepEqual(resolved.inputModalities, ["text", "image"]);
	assert.equal(resolved.defaultMaxTokens, 16_000);
	const missing = await adapter.resolveModel("copilot", "policy-disabled");
	assert.equal(missing.context?.contextWindow, 128_000);
	assert.deepEqual(missing.inputModalities, ["text"]);
	assert.equal(missing.defaultMaxTokens, 16_000);
});

void test("copilot discovery reads max_output_tokens and clamps defaultMaxTokens", async (t) => {
	const payload = {
		data: [
			{
				id: "gemini-4-hydrogen",
				name: "Gemini 4 Hydrogen",
				model_picker_enabled: true,
				policy: { state: "enabled" },
				supported_endpoints: ["/chat/completions"],
				capabilities: {
					supports: { vision: true },
					limits: {
						max_context_window_tokens: 1_000_000,
						max_output_tokens: 8_192,
					},
				},
			},
			{
				id: "claude-sonnet-5.5",
				name: "Claude Sonnet 5.5",
				model_picker_enabled: true,
				policy: { state: "enabled" },
				supported_endpoints: ["/chat/completions"],
				capabilities: {
					supports: { vision: true },
					limits: {
						max_context_window_tokens: 200_000,
						max_output_tokens: 64_000,
					},
				},
			},
			{
				id: "odd-cap",
				name: "Odd Cap",
				model_picker_enabled: true,
				policy: { state: "enabled" },
				supported_endpoints: ["/chat/completions"],
				capabilities: {
					limits: { max_output_tokens: -10 },
				},
			},
		],
	};
	mockJson(t, payload);
	const discovered = await fetchCopilotModels(copilotSession, undefined);
	assert.equal(discovered[0]?.maxOutputTokens, 8_192);
	assert.equal(discovered[1]?.maxOutputTokens, 64_000);
	assert.equal(discovered[2]?.maxOutputTokens, undefined);

	const adapter = new CopilotAdapter({
		...adapterDefaults,
		models: [
			{ id: "gemini-4-hydrogen", maxTokens: 32_000 },
			{ id: "claude-sonnet-5.5", maxTokens: 12_000 },
		],
		streamIdleTimeoutMs: 1000,
		tokens: fixtureAccounts("copilot", { acct: copilotSession }),
		discovery: true,
	});
	assert.equal(
		(await adapter.resolveModel("copilot", "gemini-4-hydrogen"))
			.defaultMaxTokens,
		8_192,
		"discovered max_output_tokens clamps a higher configured cap",
	);
	assert.equal(
		(await adapter.resolveModel("copilot", "claude-sonnet-5.5"))
			.defaultMaxTokens,
		12_000,
		"configured maxTokens may lower below discovered max_output_tokens",
	);
	assert.equal(
		(await adapter.resolveModel("copilot", "odd-cap")).defaultMaxTokens,
		16_000,
		"invalid/missing max_output_tokens falls back to default",
	);
});

void test("copilot listModels falls back to the static catalog on discovery failure", async (t) => {
	mockJson(t, { message: "boom" }, 500);
	const warnings: string[] = [];
	const adapter = copilotAdapter({
		session: copilotSession,
		warnings,
	});
	const models = await adapter.listModels("copilot");
	assert.deepEqual(
		models.map((model) => model.id),
		["gpt-4o"],
	);
	assert.deepEqual(models[0]?.inputModalities, ["text", "image"]);
	assert.equal(warnings.length, 1);
});

void test("copilot listModels treats an empty discovered catalog as a failure", async (t) => {
	mockJson(t, { data: [] });
	const warnings: string[] = [];
	const adapter = copilotAdapter({
		session: copilotSession,
		warnings,
	});
	const models = await adapter.listModels("copilot");
	assert.deepEqual(
		models.map((model) => model.id),
		["gpt-4o"],
	);
	assert.equal(warnings.length, 1);
	const [warning] = warnings;
	assert.ok(warning);
	assert.match(warning, /empty catalog/);
});

void test("copilot listModels without discovery serves the static catalog", async () => {
	const adapter = copilotAdapter({ session: copilotSession, discovery: false });
	const models = await adapter.listModels("copilot");
	assert.deepEqual(
		models.map((model) => model.id),
		["gpt-4o"],
	);
});

void test("a member adapter keeps catalog rows and delegates pooled / extra ids", async () => {
	const delegated: string[] = [];
	const fakePool = {
		modelsForProvider: (provider: string) =>
			Promise.resolve([{ provider, id: "smart", name: "smart" }]),
		owns: (_provider: string, model: string) =>
			Promise.resolve(model === "smart" || model === "gpt-5.1-codex"),
		resolveModel: (provider: string, model: string) => {
			delegated.push(`resolve:${model}`);
			return Promise.resolve({
				provider,
				id: model,
				name: model,
				context: { contextWindow: 1000 },
			});
		},
		prepareCall: async (provider: string, model: string) => ({
			model: { provider, id: model, name: model },
			stream: (options: { model: string }) => {
				delegated.push(`stream:${options.model}`);
				return (async function* () {
					yield { type: "text-delta", index: 0, text: "pooled" } as const;
				})();
			},
		}),
	};
	const adapter = new CodexAdapter({
		...adapterDefaults,
		resolveClientVersion,
		models: STATIC_CODEX,
		streamIdleTimeoutMs: 1000,
		tokens: fixtureAccounts("codex", { acct: codexSession }),
		discovery: false,
		pool: () => fakePool as never,
	});
	const models = await adapter.listModels("codex");
	assert.deepEqual(
		models.map((model) => model.id),
		["gpt-5.1-codex", "smart"],
	);
	const resolved = await adapter.resolveModel("codex", "gpt-5.1-codex");
	assert.equal(resolved.context?.contextWindow, 1000);
	const chunks: { type: string }[] = [];
	const route = new AccountPreferencesAdapter({
		provider: "codex",
		adapter,
		settings: new ProviderSettingsStore(),
		accounts: async () => [{ key: "acct", label: "acct" }],
		pool: () => fakePool as never,
		enabled: () => true,
		onRequestEnd: noop,
	});
	const prepared = await route.prepareCall("codex", "smart");
	for await (const chunk of prepared.stream({
		provider: "codex",
		model: "smart",
		messages: [],
	})) {
		chunks.push(chunk);
	}
	assert.deepEqual(chunks, [{ type: "text-delta", index: 0, text: "pooled" }]);
	assert.deepEqual(delegated, ["resolve:gpt-5.1-codex", "stream:smart"]);
});

function mockHangingFetch(t: TestContext) {
	const started = Promise.withResolvers<AbortSignal | null | undefined>();
	const wire = t.mock.method(
		globalThis,
		"fetch",
		async (_url: RequestInfo | URL, init?: RequestInit) => {
			const signal = init?.signal;
			started.resolve(signal);
			assert.ok(signal);
			signal.throwIfAborted();
			return new Promise<Response>((_resolve, reject) => {
				signal.addEventListener("abort", () => reject(signal.reason), {
					once: true,
				});
			});
		},
	);
	return { wire, started: started.promise };
}

void test("listModels keeps a healthy account catalog when the default account is expired", async (t) => {
	const expired = {
		...codexSession,
		accountId: "expired",
		expiresAt: Date.now() - 1_000,
	};
	const good = { ...codexSession, accountId: "good" };
	const solPayload = {
		models: [
			{
				slug: "gpt-5.6-sol",
				display_name: "GPT-5.6 Sol",
				visibility: "list",
				priority: 1,
			},
		],
	};
	const fetchFn = ((_url: string, init?: RequestInit) => {
		const accountId = new Headers(init?.headers).get("chatgpt-account-id");
		if (accountId === "expired") {
			return Promise.reject(new Error("refresh failed"));
		}
		return Promise.resolve(
			new Response(JSON.stringify(solPayload), { status: 200 }),
		);
	}) as typeof fetch;
	t.mock.method(globalThis, "fetch", fetchFn);
	const adapter = new CodexAdapter({
		...adapterDefaults,
		resolveClientVersion,
		models: STATIC_CODEX,
		streamIdleTimeoutMs: 1000,
		tokens: fixtureAccounts("codex", { expired, good }),
		discovery: true,
	});
	const models = await adapter.listModels("codex");
	assert.ok(
		models.some((model) => model.id === "gpt-5.6-sol"),
		models.map((model) => model.id).join(","),
	);
});

void test("listModels orders the account union by catalog priority", async (t) => {
	const plus = { ...codexSession, accountId: "plus" };
	const pro = { ...codexSession, accountId: "pro" };
	const plusPayload = {
		models: [
			{
				slug: "gpt-5.6-terra",
				display_name: "Terra",
				visibility: "list",
				priority: 2,
			},
			{
				slug: "gpt-5.6-luna",
				display_name: "Luna",
				visibility: "list",
				priority: 3,
			},
			{
				slug: "gpt-5.5",
				display_name: "GPT-5.5",
				visibility: "list",
				priority: 7,
			},
			{
				slug: "gpt-5.4-mini",
				display_name: "Mini",
				visibility: "list",
				priority: 23,
			},
		],
	};
	const proPayload = {
		models: [
			{
				slug: "gpt-5.6-sol",
				display_name: "Sol",
				visibility: "list",
				priority: 1,
			},
			{
				slug: "gpt-5.6-terra",
				display_name: "Terra",
				visibility: "list",
				priority: 2,
			},
			{
				slug: "gpt-5.4",
				display_name: "GPT-5.4",
				visibility: "list",
				priority: 8,
			},
		],
	};
	const fetchFn = ((_url: string, init?: RequestInit) => {
		const accountId = new Headers(init?.headers).get("chatgpt-account-id");
		const payload = accountId === "pro" ? proPayload : plusPayload;
		return Promise.resolve(
			new Response(JSON.stringify(payload), { status: 200 }),
		);
	}) as typeof fetch;
	t.mock.method(globalThis, "fetch", fetchFn);
	const adapter = new CodexAdapter({
		...adapterDefaults,
		resolveClientVersion,
		models: STATIC_CODEX,
		streamIdleTimeoutMs: 1000,
		tokens: fixtureAccounts("codex", { plus, pro }),
		discovery: true,
	});
	const models = await adapter.listModels("codex");
	assert.deepEqual(
		models.map((model) => model.id),
		[
			"gpt-5.6-sol",
			"gpt-5.6-terra",
			"gpt-5.6-luna",
			"gpt-5.5",
			"gpt-5.4",
			"gpt-5.4-mini",
		],
	);
});

void test("resolveModel and Speed use a non-default account catalog for a model only that account lists", async (t) => {
	const plus = { ...codexSession, accountId: "plus" };
	const pro = { ...codexSession, accountId: "pro" };
	const plusPayload = {
		models: [
			{
				slug: "gpt-5.6-terra",
				display_name: "Terra",
				visibility: "list",
				priority: 2,
				supported_reasoning_levels: [{ effort: "low" }, { effort: "high" }],
				default_reasoning_level: "high",
			},
		],
	};
	const proPayload = {
		models: [
			{
				slug: "gpt-5.6-sol",
				display_name: "Sol",
				visibility: "list",
				priority: 1,
				supported_reasoning_levels: [
					{ effort: "low" },
					{ effort: "medium" },
					{ effort: "high" },
					{ effort: "xhigh" },
					{ effort: "max" },
				],
				default_reasoning_level: "medium",
				service_tiers: [{ id: "priority" }],
			},
		],
	};
	const fetchFn = ((_url: string, init?: RequestInit) => {
		const accountId = new Headers(init?.headers).get("chatgpt-account-id");
		const payload = accountId === "pro" ? proPayload : plusPayload;
		return Promise.resolve(
			new Response(JSON.stringify(payload), { status: 200 }),
		);
	}) as typeof fetch;
	t.mock.method(globalThis, "fetch", fetchFn);
	const adapter = new CodexAdapter({
		...adapterDefaults,
		resolveClientVersion,
		models: STATIC_CODEX,
		streamIdleTimeoutMs: 1000,
		tokens: fixtureAccounts("codex", { plus, pro }),
		discovery: true,
	});
	const resolved = await adapter.resolveModel("codex", "gpt-5.6-sol");
	assert.deepEqual(
		resolved.reasoning?.efforts.map((effort) => effort.id),
		["low", "medium", "high", "xhigh", "max"],
	);
	assert.equal(await adapter.supportsFastTier("gpt-5.6-sol"), true);
	assert.equal(await adapter.supportsFastTier("gpt-5.6-sol", "pro"), true);
	assert.equal(await adapter.supportsFastTier("gpt-5.6-sol", "plus"), false);
	assert.deepEqual(await adapter.fastCapableModels(), ["gpt-5.6-sol"]);
});

void test("listModels sits out a hanging non-default account instead of blocking the picker", async (t) => {
	const timeout = AbortSignal.timeout.bind(AbortSignal);
	t.mock.method(AbortSignal, "timeout", (ms: number) =>
		timeout(ms === 10_000 ? 20 : ms),
	);
	const plus = { ...codexSession, accountId: "plus" };
	const max = { ...codexSession, accountId: "max" };
	const fetchFn = ((_url: string, init?: RequestInit) => {
		const accountId = new Headers(init?.headers).get("chatgpt-account-id");
		if (accountId === "max") {
			const signal = init?.signal ?? undefined;
			return new Promise<Response>((_resolve, reject) => {
				if (signal === undefined) {
					return;
				}
				if (signal.aborted) {
					reject(signal.reason ?? new DOMException("Aborted", "AbortError"));
					return;
				}
				signal.addEventListener(
					"abort",
					() => {
						reject(signal.reason ?? new DOMException("Aborted", "AbortError"));
					},
					{ once: true },
				);
			});
		}
		return Promise.resolve(
			new Response(JSON.stringify(CODEX_MODELS_PAYLOAD), { status: 200 }),
		);
	}) as typeof fetch;
	t.mock.method(globalThis, "fetch", fetchFn);
	const adapter = new CodexAdapter({
		...adapterDefaults,
		resolveClientVersion,
		models: STATIC_CODEX,
		streamIdleTimeoutMs: 1000,
		tokens: fixtureAccounts("codex", { plus, max }),
		discovery: true,
	});
	const started = Date.now();
	const models = await adapter.listModels("codex");
	assert.deepEqual(
		models.map((model) => model.id),
		["gpt-5.1-codex", "gpt-5.2-codex"],
	);
	assert.ok(Date.now() - started < 500);
});

void test("clearAccountCatalog drops a non-default account cache so the next list refetches", async (t) => {
	const plus = { ...codexSession, accountId: "plus" };
	const max = { ...codexSession, accountId: "max" };
	const wire = mockJson(t, CODEX_MODELS_PAYLOAD);
	const adapter = new CodexAdapter({
		...adapterDefaults,
		resolveClientVersion,
		models: STATIC_CODEX,
		streamIdleTimeoutMs: 1000,
		tokens: fixtureAccounts("codex", { plus, max }),
		discovery: true,
	});
	const first = await adapter.listOwnModels("codex", "max", undefined, false);
	assert.deepEqual(
		first.map((model) => model.id),
		["gpt-5.1-codex", "gpt-5.2-codex"],
	);
	await adapter.listOwnModels("codex", "max", undefined, false);
	assert.equal(wire.mock.callCount(), 1);
	adapter.clearAccountCatalog("max");
	await adapter.listOwnModels("codex", "max", undefined, false);
	assert.equal(wire.mock.callCount(), 2);
});

void test("clearAccountCatalog invalidates the default persisted catalog", async (t) => {
	const wire = mockJson(t, CODEX_MODELS_PAYLOAD);
	const adapter = codexAdapter({ session: codexSession });
	await adapter.listOwnModels("codex", "acct", undefined, false);
	await adapter.listOwnModels("codex", "acct", undefined, false);
	assert.equal(wire.mock.callCount(), 1);
	adapter.clearAccountCatalog("acct");
	await adapter.listOwnModels("codex", "acct", undefined, false);
	assert.equal(wire.mock.callCount(), 2);
});

void test("fetchCodexModels forwards the abort signal and rejects when it fires", async (t) => {
	const { wire, started } = mockHangingFetch(t);
	const controller = new AbortController();
	const pending = fetchCodexModels(
		codexSession,
		CODEX_CLIENT_VERSION,
		controller.signal,
	);
	const signal = await started;
	assert.equal(signal, controller.signal);
	controller.abort();
	await assert.rejects(pending, { name: "AbortError" });
	assert.equal(wire.mock.callCount(), 1);
	assert.equal(signal?.aborted, true);
});

void test("listOwnModels rethrows abort instead of falling back to the static catalog", async (t) => {
	const warnings: string[] = [];
	mockHangingFetch(t);
	const adapter = codexAdapter({ session: codexSession, warnings });
	const controller = new AbortController();
	const pending = adapter.listOwnModels(
		"codex",
		"acct",
		controller.signal,
		false,
	);
	controller.abort();
	await assert.rejects(pending);
	assert.deepEqual(warnings, []);
});

void test("withTimeout returns undefined and aborts a hanging catalog fetch", async (t) => {
	const { wire, started } = mockHangingFetch(t);
	const adapter = codexAdapter({ session: codexSession });
	const deadline = new AbortController();
	t.mock.method(AbortSignal, "timeout", (ms: number) => {
		assert.equal(ms, 20);
		return deadline.signal;
	});
	const pending = withTimeout(
		(signal) => adapter.listOwnModels("codex", "acct", signal, false),
		20,
	);
	const signal = await started;
	assert.equal(signal?.aborted, false);
	deadline.abort();
	assert.equal(await pending, undefined);
	assert.equal(wire.mock.callCount(), 1);
	assert.equal(signal?.aborted, true);
});

void test("withTimeout still settles when work ignores the abort signal", async () => {
	const models = await withTimeout(
		() => new Promise<string>(() => undefined),
		20,
	);
	assert.equal(models, undefined);
});

void test("withTimeout returns the value when work finishes in time", async () => {
	const models = await withTimeout(async () => ["ok"], 50);
	assert.deepEqual(models, ["ok"]);
});

const STALE_CODEX_SNAPSHOT: CatalogSnapshot = {
	at: 1,
	models: [
		{ id: "gpt-6-astra", name: "GPT-6 Astra", priority: 1 },
		{ id: "gpt-5.5", name: "GPT-5.5", priority: 12 },
	],
};

void test("codex discovery failure serves the last discovered catalog instead of the built-in one", async (t) => {
	const warnings: string[] = [];
	mockJson(t, { error: "boom" }, 500);
	const adapter = new CodexAdapter({
		...adapterDefaults,
		resolveClientVersion,
		models: STATIC_CODEX,
		streamIdleTimeoutMs: 1000,
		tokens: fixtureAccounts("codex", { acct: codexSession }),
		discovery: true,
		catalogStore: memoryCatalogStore(STALE_CODEX_SNAPSHOT),
		onWarn: (message) => {
			warnings.push(message);
		},
	});
	const models = await adapter.listOwnModels("codex", "acct", undefined, false);
	assert.deepEqual(
		models.map((model) => model.id),
		["gpt-6-astra", "gpt-5.5"],
	);
	assert.equal(warnings.length, 1);
	const [warning] = warnings;
	assert.ok(warning);
	assert.match(warning, /using the last discovered catalog/);
	assert.deepEqual(
		await adapter
			.lastKnownOwnModels("codex", "acct")
			.then((known) => known?.map((model) => model.id)),
		["gpt-6-astra", "gpt-5.5"],
	);
});

void test("codex hides an account whose token is rejected again after a forced refresh", async (t) => {
	const warnings: string[] = [];
	const wire = mockJson(t, { error: { code: "token_revoked" } }, 401);
	const store = memoryCatalogStore(STALE_CODEX_SNAPSHOT);
	const adapter = new CodexAdapter({
		...adapterDefaults,
		resolveClientVersion,
		models: STATIC_CODEX,
		streamIdleTimeoutMs: 1000,
		tokens: fixtureAccounts("codex", { acct: codexSession }),
		discovery: true,
		catalogStore: store,
		onWarn: (message) => {
			warnings.push(message);
		},
	});
	assert.deepEqual(
		await adapter.listOwnModels("codex", "acct", undefined, false),
		[],
	);
	assert.equal(
		wire.mock.callCount(),
		2,
		"one attempt, one retry after the forced refresh",
	);
	assert.equal(warnings.length, 1);
	const [warning] = warnings;
	assert.ok(warning);
	assert.match(warning, /rejected the login/);
	assert.equal(
		store.saved(),
		undefined,
		"the invalidated catalog is dropped from disk too",
	);
	assert.equal(await adapter.lastKnownOwnModels("codex", "acct"), undefined);
});

void test("codex persists a non-default account catalog and reads it back when discovery fails", async (t) => {
	const stores = new Map<string, ReturnType<typeof memoryCatalogStore>>();
	const storeFor = (account: string): ReturnType<typeof memoryCatalogStore> => {
		const existing = stores.get(account);
		if (existing !== undefined) {
			return existing;
		}
		const store = memoryCatalogStore();
		stores.set(account, store);
		return store;
	};
	const accounts = {
		acct: codexSession,
		other: { ...codexSession, accountId: "other", accessToken: "other-token" },
	};
	let sent: Headers | undefined;
	const wire = t.mock.method(
		globalThis,
		"fetch",
		async (_url: RequestInfo | URL, init?: RequestInit) => {
			sent = new Headers(init?.headers);
			return Response.json(CODEX_MODELS_PAYLOAD);
		},
	);
	const live = new CodexAdapter({
		...adapterDefaults,
		resolveClientVersion,
		models: STATIC_CODEX,
		streamIdleTimeoutMs: 1000,
		tokens: fixtureAccounts("codex", accounts),
		discovery: true,
		catalogStore: memoryCatalogStore(),
		accountCatalogStore: storeFor,
	});
	const discovered = await live.listOwnModels(
		"codex",
		"other",
		undefined,
		false,
	);
	assert.equal(sent?.get("chatgpt-account-id"), "other");
	assert.equal(sent?.get("authorization"), "Bearer other-token");
	assert.ok(discovered.length > 0);
	assert.deepEqual(
		stores
			.get("other")
			?.saved()
			?.models.map((model) => model.id),
		discovered.map((model) => model.id),
	);
	assert.equal(
		stores.has("acct"),
		false,
		"the default account keeps using the provider entry",
	);

	const warnings: string[] = [];
	const otherStore = stores.get("other");
	assert.ok(otherStore);
	const otherSnapshot = otherStore.saved();
	assert.ok(otherSnapshot);
	await otherStore.save({ ...otherSnapshot, at: 1 });
	wire.mock.mockImplementation(async () =>
		Response.json({ error: "boom" }, { status: 500 }),
	);
	const restarted = new CodexAdapter({
		...adapterDefaults,
		resolveClientVersion,
		models: STATIC_CODEX,
		streamIdleTimeoutMs: 1000,
		tokens: fixtureAccounts("codex", accounts),
		discovery: true,
		catalogStore: memoryCatalogStore(),
		accountCatalogStore: storeFor,
		onWarn: (message) => {
			warnings.push(message);
		},
	});
	assert.deepEqual(
		(await restarted.listOwnModels("codex", "other", undefined, false)).map(
			(model) => model.id,
		),
		discovered.map((model) => model.id),
	);
	const [warning] = warnings;
	assert.ok(warning);
	assert.match(warning, /last discovered catalog/);

	restarted.clearAccountCatalog("other");
	await new Promise((resolve) => setImmediate(resolve));
	assert.equal(stores.get("other")?.saved(), undefined);
});

void test("codex lastKnownOwnModels is empty before any discovery and after logout", async (t) => {
	mockJson(t, CODEX_MODELS_PAYLOAD);
	const adapter = codexAdapter({
		session: codexSession,
	});
	assert.equal(await adapter.lastKnownOwnModels("codex", "acct"), undefined);
	await adapter.listOwnModels("codex", "acct", undefined, false);
	const known = await adapter.lastKnownOwnModels("codex", "acct");
	assert.ok(known);
	assert.ok(known.length > 0);
	const loggedOut = codexAdapter({});
	assert.equal(await loggedOut.lastKnownOwnModels("codex", "acct"), undefined);
});

void test("oauthEndpointError reads the code from both the RFC 6749 and the OpenAI envelope shapes", async () => {
	const rfc = await oauthEndpointError(
		new Response(
			JSON.stringify({ error: "invalid_grant", error_description: "gone" }),
			{ status: 400 },
		),
		"codex",
	);
	assert.equal(rfc.oauthCode, "invalid_grant");
	assert.match(rfc.message, /HTTP 400\): gone/);
	assert.equal(isCodexPermanentRefreshError(rfc), true);

	const envelope = await oauthEndpointError(
		new Response(
			JSON.stringify({
				error: {
					message:
						"Your refresh token has already been used to generate a new access token. Please try signing in again.",
					type: "invalid_request_error",
					param: null,
					code: "refresh_token_reused",
				},
			}),
			{ status: 401 },
		),
		"codex",
	);
	assert.equal(envelope.oauthCode, "refresh_token_reused");
	assert.match(envelope.message, /already been used/);
	assert.equal(isCodexPermanentRefreshError(envelope), true);

	const ended = await oauthEndpointError(
		new Response(
			JSON.stringify({
				error: {
					message: "Your session has ended. Please log in again.",
					code: "refresh_token_invalidated",
				},
			}),
			{ status: 401 },
		),
		"codex",
	);
	assert.equal(isCodexPermanentRefreshError(ended), true);

	const transient = await oauthEndpointError(
		new Response(JSON.stringify({ error: { code: "token_expired" } }), {
			status: 401,
		}),
		"codex",
	);
	assert.equal(transient.oauthCode, "token_expired");
	assert.equal(isCodexPermanentRefreshError(transient), false);
	const garbage = await oauthEndpointError(
		new Response("<html>", { status: 502 }),
		"codex",
	);
	assert.equal(garbage.oauthCode, undefined);
	assert.match(garbage.message, /HTTP 502\)$/);
});
