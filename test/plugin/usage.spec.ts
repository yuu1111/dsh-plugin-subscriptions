import assert from "node:assert/strict";
import { mkdtempSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { type TestContext, test } from "node:test";
import { Context } from "@deepseek-ai/cordis";
import type { SubscriptionsRpcHandler as ConnectionRpcHandler } from "../../src/auth/rpc-types.js";
import type {
	ClaudeSession,
	CodexSession,
	GrokSession,
} from "../../src/auth/session-types.js";
import { OAuthEndpointError } from "../../src/core/oauth-error.js";
import type { ProviderId } from "../../src/core/provider-id.js";
import type { ProviderUsage } from "../../src/core/usage-types.js";
import type { UsageFetchers } from "../../src/usage/tracking/snapshot-hook.js";
import { createFakeConnection } from "../support/fake-connection.js";
import { noop } from "../support/noop.js";
import { requestUrl } from "../support/request-info.js";

process.env.DSH_HOME ??= mkdtempSync(join(tmpdir(), "router-usage-test-"));

const { fetchCodexUsage, fetchCodexResetCredits } = await import(
	"../../src/providers/codex/usage.js"
);
const { fetchClaudeUsage } = await import(
	"../../src/providers/claude/usage.js"
);
const { grokTierName } = await import("../../src/providers/grok/oauth.js");
const { fetchGrokUsage } = await import("../../src/providers/grok/usage.js");
const plugin = await import("../../src/index.js");
const { SubscriptionsAuthController } = await import(
	"../../src/auth/controller.js"
);
const { OAuthFlowManager } = await import("../../src/auth/oauth-flow.js");
const { DeviceFlowManager } = await import("../../src/auth/device-flow.js");
const { ResetRedemption } = await import(
	"../../src/providers/codex/reset-redemption.js"
);
const { ProviderSettingsStore } = await import(
	"../../src/settings/provider-settings.js"
);
const { PoolUsageTracker } = await import("../../src/providers/pool/usage.js");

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

function mockUsage(t: TestContext, payload: unknown, init?: ResponseInit) {
	const requests: {
		url: string;
		headers: Headers;
		signal: RequestInit["signal"];
	}[] = [];
	let response = Response.json(payload, init);
	t.mock.method(
		globalThis,
		"fetch",
		async (url: RequestInfo | URL, options?: RequestInit) => {
			requests.push({
				url: requestUrl(url),
				headers: new Headers(options?.headers),
				signal: options?.signal,
			});
			return response;
		},
	);
	return {
		requests,
		respond: (body: unknown, status = 200) => {
			response = Response.json(body, { status });
		},
	};
}

void test("fetchCodexUsage maps purchased credits separately from reset cards", async (t) => {
	mockUsage(t, {
		plan_type: "pro",
		rate_limit: {
			primary_window: {
				used_percent: 100,
				limit_window_seconds: 604800,
				reset_at: 1_794_553_515,
			},
		},
		credits: {
			has_credits: true,
			unlimited: false,
			balance: "13677.1121360000",
			overage_limit_reached: false,
		},
	});
	const usage = await fetchCodexUsage(codexSession, t.signal);
	assert.deepEqual(usage.credits, {
		hasCredits: true,
		unlimited: false,
		balance: "13677.1121360000",
	});
	assert.equal(usage.windows?.[0]?.usedPercent, 100);
});

void test("fetchCodexUsage keeps a missing or unusable credits object undisclosed", async (t) => {
	const { respond } = mockUsage(t, {
		plan_type: "plus",
		credits: { balance: "not-a-number" },
	});
	assert.equal(
		(await fetchCodexUsage(codexSession, t.signal)).credits,
		undefined,
	);
	respond({ plan_type: "plus" });
	assert.equal(
		(await fetchCodexUsage(codexSession, t.signal)).credits,
		undefined,
	);
	respond({ credits: { unlimited: true } });
	assert.deepEqual((await fetchCodexUsage(codexSession, t.signal)).credits, {
		hasCredits: true,
		unlimited: true,
	});
});

void test("fetchCodexUsage maps windows, plan, and reset timestamps", async (t) => {
	const { requests } = mockUsage(t, {
		plan_type: "plus",
		rate_limit: {
			primary_window: {
				used_percent: 27,
				limit_window_seconds: 18000,
				reset_at: 1_782_770_922,
			},
			secondary_window: {
				used_percent: 4,
				limit_window_seconds: 604800,
				reset_at: 1_783_357_722,
			},
		},
	});
	const { signal } = new AbortController();
	const usage = await fetchCodexUsage(codexSession, signal);
	assert.deepEqual(usage, {
		supported: true,
		plan: "plus",
		windows: [
			{
				kind: "session",
				usedPercent: 27,
				durationMs: 18000000,
				resetsAt: 1_782_770_922_000,
			},
			{
				kind: "weekly",
				usedPercent: 4,
				durationMs: 604800000,
				resetsAt: 1_783_357_722_000,
			},
		],
	});
	assert.equal(requests.length, 1);
	const [usageRequest] = requests;
	assert.ok(usageRequest);
	assert.equal(usageRequest.signal, signal);
	assert.equal(usageRequest.url, "https://chatgpt.com/backend-api/wham/usage");
	assert.equal(usageRequest.headers.get("chatgpt-account-id"), "acct-1");
	assert.equal(usageRequest.headers.get("authorization"), "Bearer at");
});

void test("fetchCodexResetCredits maps only available Codex reset credits", async (t) => {
	const { requests } = mockUsage(t, {
		credits: [
			{
				id: "credit-1",
				reset_type: "codex_rate_limits",
				status: "available",
				granted_at: "2026-09-20T00:00:00Z",
				expires_at: "2026-10-20T00:00:00Z",
			},
			{ id: "credit-2", reset_type: "codex_rate_limits", status: "redeemed" },
			{ id: "credit-3", reset_type: "other", status: "available" },
			{
				id: "credit-4",
				reset_type: "codex_rate_limits",
				status: "available",
				expires_at: null,
			},
		],
	});
	const { signal } = new AbortController();
	const credits = await fetchCodexResetCredits(codexSession, signal);
	assert.deepEqual(credits, [
		{
			id: "credit-1",
			grantedAt: Date.parse("2026-09-20T00:00:00Z"),
			expiresAt: Date.parse("2026-10-20T00:00:00Z"),
		},
		{ id: "credit-4" },
	]);
	assert.equal(requests.length, 1);
	const [creditsRequest] = requests;
	assert.ok(creditsRequest);
	assert.equal(creditsRequest.signal, signal);
	assert.equal(
		creditsRequest.url,
		"https://chatgpt.com/backend-api/wham/rate-limit-reset-credits",
	);
	assert.equal(creditsRequest.headers.get("authorization"), "Bearer at");
	assert.equal(creditsRequest.headers.get("chatgpt-account-id"), "acct-1");
});

void test("fetchCodexResetCredits reports malformed payloads and endpoint errors", async (t) => {
	const { respond } = mockUsage(t, { available_count: 0 });
	await assert.rejects(
		fetchCodexResetCredits(codexSession, t.signal),
		/missing credits array/,
	);
	respond({ credits: [] });
	assert.deepEqual(await fetchCodexResetCredits(codexSession, t.signal), []);
	respond({ error: "nope" }, 500);
	await assert.rejects(
		fetchCodexResetCredits(codexSession, t.signal),
		/codex reset credits/,
	);
});

void test("fetchCodexUsage classifies a weekly primary window by duration", async (t) => {
	mockUsage(t, {
		plan_type: "plus",
		rate_limit: {
			primary_window: {
				used_percent: 39,
				limit_window_seconds: 604800,
				reset_at: 1_783_357_722,
			},
		},
	});
	const usage = await fetchCodexUsage(codexSession, t.signal);
	assert.deepEqual(usage.windows, [
		{
			kind: "weekly",
			usedPercent: 39,
			durationMs: 604800000,
			resetsAt: 1_783_357_722_000,
		},
	]);
});

void test("fetchCodexUsage maps unrecognized durations to other, not a fixed label", async (t) => {
	mockUsage(t, {
		rate_limit: {
			primary_window: { used_percent: 10, limit_window_seconds: 18000 },
			secondary_window: { used_percent: 5, limit_window_seconds: 10800 },
		},
	});
	const usage = await fetchCodexUsage(codexSession, t.signal);
	assert.deepEqual(usage.windows, [
		{ kind: "session", usedPercent: 10, durationMs: 18000000 },
		{ kind: "other", usedPercent: 5, durationMs: 10800000 },
	]);
});

void test("fetchCodexUsage falls back to slot-based kind when duration is absent", async (t) => {
	mockUsage(t, {
		rate_limit: {
			primary_window: { used_percent: 10 },
			secondary_window: { used_percent: 4 },
		},
	});
	const usage = await fetchCodexUsage(codexSession, t.signal);
	assert.deepEqual(usage.windows, [
		{ kind: "session", usedPercent: 10 },
		{ kind: "weekly", usedPercent: 4 },
	]);
});

void test("fetchCodexUsage falls back to reset_after_seconds and tolerates missing windows", async (t) => {
	const before = Date.now();
	mockUsage(t, {
		rate_limit: {
			primary_window: { used_percent: 10, reset_after_seconds: 100 },
		},
	});
	const usage = await fetchCodexUsage(codexSession, t.signal);
	assert.equal(usage.supported, true);
	assert.equal(usage.plan, undefined);
	assert.equal(usage.windows?.length, 1);
	const [window] = usage.windows ?? [];
	assert.ok(window);
	assert.equal(window.kind, "session");
	assert.equal(window.usedPercent, 10);
	assert.ok(
		window.resetsAt !== undefined && window.resetsAt >= before + 100_000,
	);
});

void test("fetchCodexUsage: non-2xx response throws", async (t) => {
	mockUsage(t, { error: "nope" }, { status: 500 });
	await assert.rejects(fetchCodexUsage(codexSession, t.signal), /codex usage/);
});

void test("fetchClaudeUsage maps legacy buckets and skips null ones", async (t) => {
	const { requests } = mockUsage(t, {
		five_hour: { utilization: 6, resets_at: "2026-04-08T18:59:59Z" },
		seven_day: { utilization: 35, resets_at: "2026-04-14T16:59:59Z" },
		seven_day_opus: null,
		seven_day_sonnet: { utilization: 21, resets_at: null },
	});
	const { signal } = new AbortController();
	const usage = await fetchClaudeUsage(
		claudeSession,
		signal,
		async () => "2.1.99",
	);
	assert.deepEqual(usage, {
		supported: true,
		windows: [
			{
				kind: "session",
				usedPercent: 6,
				durationMs: 18000000,
				resetsAt: Date.parse("2026-04-08T18:59:59Z"),
			},
			{
				kind: "weekly",
				usedPercent: 35,
				durationMs: 604800000,
				resetsAt: Date.parse("2026-04-14T16:59:59Z"),
			},
			{
				kind: "weekly",
				scope: "Sonnet",
				usedPercent: 21,
				durationMs: 604800000,
			},
		],
	});
	const [claudeRequest] = requests;
	assert.ok(claudeRequest);
	assert.equal(claudeRequest.signal, signal);
	assert.equal(claudeRequest.url, "https://api.anthropic.com/api/oauth/usage");
	assert.equal(claudeRequest.headers.get("anthropic-beta"), "oauth-2025-04-20");
	assert.equal(claudeRequest.headers.get("authorization"), "Bearer at");
});

void test("fetchClaudeUsage: a 429 carries the retry-after header as retryAfterMs (issue #46)", async (t) => {
	mockUsage(t, {}, { status: 429, headers: { "retry-after": "462" } });
	await assert.rejects(
		fetchClaudeUsage(claudeSession, t.signal, async () => "2.1.99"),
		(error: unknown) => {
			assert.ok(error instanceof OAuthEndpointError);
			assert.equal(error.status, 429);
			assert.equal(error.retryAfterMs, 462_000);
			return true;
		},
	);
});

void test("fetchClaudeUsage prefers the modern limits array when present", async (t) => {
	mockUsage(t, {
		five_hour: null,
		seven_day: null,
		limits: [
			{ kind: "session", percent: 12, resets_at: "2026-04-08T18:59:59Z" },
			{ kind: "weekly_all", percent: 40, resets_at: "2026-04-14T16:59:59Z" },
			{
				kind: "weekly_scoped",
				percent: 7,
				resets_at: "2026-04-14T16:59:59Z",
				scope: { model: { display_name: "Opus" } },
			},
			{ kind: "weekly_scoped" },
		],
	});
	const usage = await fetchClaudeUsage(
		claudeSession,
		t.signal,
		async () => "2.1.99",
	);
	assert.deepEqual(usage.windows, [
		{
			kind: "session",
			usedPercent: 12,
			resetsAt: Date.parse("2026-04-08T18:59:59Z"),
		},
		{
			kind: "weekly",
			usedPercent: 40,
			durationMs: 604800000,
			resetsAt: Date.parse("2026-04-14T16:59:59Z"),
		},
		{
			kind: "weekly",
			scope: "Opus",
			usedPercent: 7,
			durationMs: 604800000,
			resetsAt: Date.parse("2026-04-14T16:59:59Z"),
		},
	]);
});

void test("fetchGrokUsage maps the credits-config shape (weekly percent + reset)", async (t) => {
	const { requests } = mockUsage(t, {
		config: {
			creditUsagePercent: 2,
			currentPeriod: {
				type: "USAGE_PERIOD_TYPE_WEEKLY",
				start: "2026-08-11T10:14:00Z",
				end: "2026-08-18T10:14:00Z",
			},
		},
		subscriptionTier: "SuperGrok Heavy",
	});
	const { signal } = new AbortController();
	const usage = await fetchGrokUsage(grokSession, signal);
	assert.deepEqual(usage, {
		supported: true,
		plan: "SuperGrok Heavy",
		windows: [
			{
				kind: "weekly",
				usedPercent: 2,
				durationMs: 604800000,
				resetsAt: Date.parse("2026-08-18T10:14:00Z"),
			},
		],
	});
	const [grokRequest] = requests;
	assert.ok(grokRequest);
	assert.equal(grokRequest.signal, signal);
	assert.match(
		grokRequest.url,
		/cli-chat-proxy\.grok\.com\/v1\/billing\?format=credits/,
	);
	assert.equal(grokRequest.headers.get("x-xai-token-auth"), "xai-grok-cli");
	assert.equal(grokRequest.headers.get("authorization"), "Bearer at");
});

void test("fetchGrokUsage derives the percent from the legacy cent-valued shape", async (t) => {
	mockUsage(t, {
		config: {
			monthlyLimit: { val: 2000 },
			used: { val: 500 },
			billingPeriodEnd: "2026-09-01T00:00:00Z",
		},
	});
	const usage = await fetchGrokUsage(grokSession, t.signal);
	assert.deepEqual(usage.windows, [
		{
			kind: "other",
			usedPercent: 25,
			resetsAt: Date.parse("2026-09-01T00:00:00Z"),
		},
	]);
});

/**
 * 指定されたペイロードを含む署名なし JWT を作る（header.payload.sig、base64url）
 */
function unsignedJwt(payload: Record<string, unknown>): string {
	const encode = (value: unknown): string =>
		Buffer.from(JSON.stringify(value)).toString("base64url");
	return `${encode({ alg: "none" })}.${encode(payload)}.sig`;
}

void test("grokTierName maps the JWT tier claim to display names", () => {
	assert.equal(grokTierName(unsignedJwt({ tier: 0 })), "Free");
	assert.equal(grokTierName(unsignedJwt({ tier: 1 })), "SuperGrok");
	assert.equal(grokTierName(unsignedJwt({ tier: 3 })), "X Premium");
	assert.equal(grokTierName(unsignedJwt({ tier: 5 })), "SuperGrok Heavy");
	assert.equal(grokTierName(unsignedJwt({ tier: 42 })), "42");
	assert.equal(grokTierName(unsignedJwt({})), undefined);
	assert.equal(grokTierName(unsignedJwt({ tier: "pro" })), undefined);
	assert.equal(grokTierName("opaque-token"), undefined);
});

void test("fetchGrokUsage falls back to the access-token tier when billing omits subscriptionTier", async (t) => {
	const session: GrokSession = {
		...grokSession,
		accessToken: unsignedJwt({ tier: 5 }),
	};
	mockUsage(t, {
		config: {
			creditUsagePercent: 2,
			currentPeriod: {
				type: "USAGE_PERIOD_TYPE_WEEKLY",
				end: "2026-08-18T10:14:00Z",
			},
		},
	});
	const usage = await fetchGrokUsage(session, t.signal);
	assert.equal(usage.plan, "SuperGrok Heavy");
});

void test("fetchGrokUsage tolerates a null config and non-2xx responses", async (t) => {
	const { respond } = mockUsage(t, { config: null });
	const usage = await fetchGrokUsage(grokSession, t.signal);
	assert.deepEqual(usage, { supported: true, windows: [] });
	respond({ error: "nope" }, 403);
	await assert.rejects(fetchGrokUsage(grokSession, t.signal), /grok billing/);
});

void test("fetchGrokUsage extracts reset window when creditUsagePercent is absent but currentPeriod is present", async (t) => {
	mockUsage(t, {
		config: {
			currentPeriod: {
				type: "USAGE_PERIOD_TYPE_WEEKLY",
				end: "2026-09-10T12:00:00Z",
			},
		},
	});
	const usage = await fetchGrokUsage(grokSession, t.signal);
	assert.ok(usage.windows);
	assert.equal(usage.windows.length, 1);
	assert.equal(usage.windows[0]?.kind, "weekly");
	assert.equal(usage.windows[0]?.usedPercent, 0);
	assert.equal(usage.windows[0]?.resetsAt, Date.parse("2026-09-10T12:00:00Z"));
});

/**
 * テスト用の llm と接続でプラグインをマウントし、RPC ハンドラーを返す
 */
async function mount(): Promise<ConnectionRpcHandler> {
	const ctx = new Context();
	ctx.provide("llm", {
		registerAdapter: () => Object.assign(noop, { replace: noop }),
	});
	const fake = createFakeConnection();
	ctx.provide("connection", fake.connection);
	ctx.plugin(plugin, { providers: ["codex"] });
	await new Promise((resolve) => setTimeout(resolve, 50));
	assert.ok(fake.registered(), "the subscriptions-auth routes were registered");
	return fake.handler;
}

void test("usage endpoint: provider without a usage fetcher answers supported:false", async () => {
	const handler = await mount();
	const result = await handler(
		"usage",
		{ provider: "grok", account: "a1" },
		new AbortController().signal,
	);
	assert.deepEqual(result, { ok: true, value: { supported: false } });
});

void test("usage endpoint: logged-out provider answers an error result", async () => {
	const handler = await mount();
	const result = await handler(
		"usage",
		{ provider: "codex", account: "a1" },
		new AbortController().signal,
	);
	assert.equal(result.ok, false);
	if (!result.ok) {
		assert.equal(result.error.code, "internal");
		assert.match(result.error.message, /not logged in/);
	}
});

void test("usage endpoint: payload validation rejects unknown providers", async () => {
	const handler = await mount();
	const result = await handler(
		"usage",
		{ provider: "gemini" },
		new AbortController().signal,
	);
	assert.equal(result.ok, false);
	if (!result.ok) {
		assert.equal(result.error.code, "bad-request");
	}
});

void test("usage endpoint: payload validation rejects a non-boolean force flag", async () => {
	const handler = await mount();
	const result = await handler(
		"usage",
		{ provider: "codex", account: "a1", force: "yes" },
		new AbortController().signal,
	);
	assert.equal(result.ok, false);
	if (!result.ok) {
		assert.equal(result.error.code, "bad-request");
	}
});

/**
 * プールのトラッカーを接続すると利用状況の取得が委譲されるため、呼ばれないことを検証する取得関数
 */
function unreachableFetcher(): Promise<ProviderUsage> {
	throw new Error(
		"the raw fetcher must not be called once the pool usage cache is wired in",
	);
}

function usageController(
	fetchers: Required<Pick<UsageFetchers, "codex">>,
	poolUsage: InstanceType<typeof PoolUsageTracker> | undefined,
	onUsageForced: (provider: ProviderId, account: string) => void = noop,
) {
	const preferences = new ProviderSettingsStore();
	return new SubscriptionsAuthController(
		new OAuthFlowManager(),
		new DeviceFlowManager(),
		noop,
		() => undefined,
		fetchers,
		poolUsage,
		undefined,
		{},
		new ResetRedemption(
			fetchers.codex,
			async () => assert.fail(),
			(account) => poolUsage?.invalidate("codex", account),
			noop,
		),
		onUsageForced,
		(provider) => preferences.providerEnabled(provider),
	);
}

void test("usage(): delegates to the pool usage cache, which withholds retries through a 429 cooldown", async () => {
	let calls = 0;
	const error = new OAuthEndpointError(
		"claude usage token endpoint error (HTTP 429)",
		429,
		undefined,
		60_000,
	);
	const poolUsage = new PoolUsageTracker((provider, account) =>
		provider === "codex" && account === "a1"
			? () => {
					calls += 1;
					return Promise.reject(error);
				}
			: undefined,
	);
	const controller = usageController({ codex: unreachableFetcher }, poolUsage);
	await assert.rejects(
		controller.usage("codex", "a1", new AbortController().signal, false),
		error,
	);
	assert.equal(calls, 1);
	await assert.rejects(
		controller.usage("codex", "a1", new AbortController().signal, false),
		error,
	);
	assert.equal(
		calls,
		1,
		"a second call inside the retry-after window must not hit the network again",
	);
});

void test("usage(): a manual (forced) refresh bypasses a fresh cached snapshot, not a live cooldown", async () => {
	let calls = 0;
	const usage: ProviderUsage = { supported: true, windows: [] };
	const poolUsage = new PoolUsageTracker((provider, account) =>
		provider === "codex" && account === "a1"
			? () => {
					calls += 1;
					return Promise.resolve(usage);
				}
			: undefined,
	);
	const controller = usageController({ codex: unreachableFetcher }, poolUsage);
	await controller.usage("codex", "a1", new AbortController().signal, false);
	await controller.usage("codex", "a1", new AbortController().signal, false);
	assert.equal(calls, 1, "a plain call reuses the fresh cache");
	await controller.usage("codex", "a1", new AbortController().signal, true);
	assert.equal(calls, 2, "a forced call re-checks despite the fresh cache");
});

void test('usage(): a manual (forced) refresh is the "retry now" that clears the account\'s pool cooldowns (issue #139)', async () => {
	const recovered: string[] = [];
	const poolUsage = new PoolUsageTracker(
		() => () => Promise.resolve({ supported: true, windows: [] }),
	);
	const controller = usageController(
		{ codex: unreachableFetcher },
		poolUsage,
		(provider, account) => {
			recovered.push(`${provider}/${account}`);
		},
	);
	await controller.usage("codex", "a1", new AbortController().signal, false);
	assert.deepEqual(
		recovered,
		[],
		"a background poll must not disturb live cooldowns",
	);
	await controller.usage("codex", "a1", new AbortController().signal, true);
	assert.deepEqual(recovered, ["codex/a1"]);
});

void test("usage(): pool cache and RPC preserve reset credits and optional errors", async () => {
	let snapshot: ProviderUsage = {
		supported: true,
		windows: [],
		resetCredits: [{ expiresAt: 1791152194306 }],
	};
	const tracker = new PoolUsageTracker(() => async () => snapshot);
	const controller = usageController({ codex: unreachableFetcher }, tracker);
	const signal = new AbortController().signal;
	assert.deepEqual(
		(await controller.usage("codex", "a1", signal, false)).resetCredits,
		snapshot.resetCredits,
	);
	assert.deepEqual(
		(await controller.usage("codex", "a1", signal, false)).resetCredits,
		snapshot.resetCredits,
	);
	snapshot = {
		supported: true,
		windows: [],
		resetCreditsError: "HTTP 403",
		credits: { hasCredits: true, unlimited: false, balance: "12.5" },
	};
	const refreshed = await controller.usage("codex", "a1", signal, true);
	assert.equal(refreshed.resetCreditsError, "HTTP 403");
	assert.deepEqual(refreshed.credits, snapshot.credits);
});

void test("usage(): with no pool tracker (pool disabled), every call hits the raw fetcher directly", async () => {
	let calls = 0;
	const controller = usageController(
		{
			codex: async () => {
				calls += 1;
				return { supported: true, windows: [] };
			},
		},
		undefined,
	);
	await controller.usage("codex", "a1", new AbortController().signal, false);
	await controller.usage("codex", "a1", new AbortController().signal, false);
	assert.equal(
		calls,
		2,
		"unchanged prior behavior when the pool usage cache is unavailable",
	);
});
