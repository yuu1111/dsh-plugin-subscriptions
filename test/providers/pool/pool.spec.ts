import assert from "node:assert/strict";
import { test } from "node:test";
import "../../support/keep-alive.js";
import type {
	GenerateOptions,
	LlmModelInfo,
	LlmResolvedModelInfo,
	StreamChunk,
} from "@deepseek-ai/dsh-llm";
import { LlmAdapter, LlmError, ReasoningEffortId } from "@deepseek-ai/dsh-llm";
import { OAuthEndpointError } from "../../../src/core/oauth-error.js";
import type { ProviderId } from "../../../src/core/provider-id.js";
import type { ProviderUsage } from "../../../src/core/usage-types.js";
import type { AccountAwareAdapter } from "../../../src/providers/base/accounts.js";
import { unionAccountCatalogs } from "../../../src/providers/base/accounts.js";
import {
	CODEX_COMPACTION_UNCERTAIN,
	CODEX_WEBSOCKET_UNCERTAIN,
} from "../../../src/providers/codex/errors.js";
import { GOOGLE_ALLOWANCE_LIMIT_CODE } from "../../../src/providers/google-ai-ultra/errors.js";
import { PoolAdapter } from "../../../src/providers/pool/adapter.js";
import type {
	PoolDefinition,
	PoolMemberRef,
} from "../../../src/providers/pool/family.js";
import {
	buildAccountPools,
	poolKey,
} from "../../../src/providers/pool/family.js";
import {
	accountKey,
	memberKey,
	PoolHealthRegistry,
} from "../../../src/providers/pool/health.js";
import { PoolUsageTracker } from "../../../src/providers/pool/usage.js";
import { noop } from "../../support/noop.js";

/**
 * 文字列を `GenerateOptions` の `sessionId` 型にする（ループが付与するセッション識別子）
 */
const SessionId = (id: string): NonNullable<GenerateOptions["sessionId"]> =>
	id as NonNullable<GenerateOptions["sessionId"]>;

const OPTIONS: GenerateOptions = {
	provider: "codex",
	model: "m",
	messages: [],
};

for (const code of [CODEX_WEBSOCKET_UNCERTAIN, CODEX_COMPACTION_UNCERTAIN]) {
	void test(`pool does not resend when ${code} leaves the attempt uncertain`, async () => {
		const adapter = new FakeAdapter((_options, account) => {
			if (account === "a1") {
				throw LlmError.fromFailure({
					message: "result could not be recovered",
					code,
				});
			}
			return serveOk();
		});
		const { pool } = makePool({ codex: adapter });
		await assert.rejects(collectPool(pool), { code });
		assert.deepEqual(adapter.accounts, ["a1"]);
	});
}

void test("a fresh quota snapshot can release a misleading long account cooldown", async () => {
	const adapter = new FakeAdapter((_options, account) => {
		if (account === "a1" && adapter.accounts.length === 1) {
			throw LlmError.fromFailure({
				code: "RATE_LIMIT",
				message: "weekly limit",
				providerRetryAfterMs: 4 * 60 * 60_000,
			});
		}
		return serveOk();
	});
	const { pool } = makePool(
		{ codex: adapter },
		{
			usage: () => async () => ({
				supported: true,
				windows: [{ kind: "weekly", usedPercent: 35 }],
			}),
		},
	);
	await collectPool(pool);
	await collectPool(pool);
	assert.deepEqual(adapter.accounts, ["a1", "a2", "a1"]);
});

void test("a long account cooldown keeps the provider deadline until the internal re-probe", async (t) => {
	const hour = 60 * 60_000;
	t.mock.timers.enable({ apis: ["Date"], now: 1_000 });
	const adapter = new FakeAdapter(() => {
		if (adapter.accounts.length === 1) {
			throw LlmError.fromFailure({
				code: "RATE_LIMIT",
				message: "weekly limit",
				providerRetryAfterMs: 4 * hour,
			});
		}
		return serveOk();
	});
	const { pool } = makePool(
		{ codex: adapter },
		{
			families: new Map([
				[
					poolKey("codex", "m"),
					{ members: [{ provider: "codex", account: "a1", model: "m" }] },
				],
			]),
		},
	);
	const hasDeadline = (error: unknown) =>
		error instanceof LlmError &&
		error.failure.providerRetryAfterMs === 4 * hour;
	await assert.rejects(collectPool(pool), hasDeadline);
	await assert.rejects(collectPool(pool), hasDeadline);
	assert.deepEqual(adapter.accounts, ["a1"]);
	t.mock.timers.tick(hour);
	await collectPool(pool);
	assert.deepEqual(adapter.accounts, ["a1", "a1"]);
});

void test("a later short 429 survives quota reconciliation already in flight", async () => {
	const pending = Promise.withResolvers<ProviderUsage>();
	const started = Promise.withResolvers<void>();
	const quota: ProviderUsage = {
		supported: true,
		windows: [{ kind: "weekly", usedPercent: 35 }],
	};
	let reads = 0;
	const adapter = new FakeAdapter((_options, account) => {
		if (account === "a1" && adapter.accounts.length === 1) {
			throw LlmError.fromFailure({
				code: "RATE_LIMIT",
				message: "weekly limit",
				providerRetryAfterMs: 4 * 60 * 60_000,
			});
		}
		return serveOk();
	});
	const { pool, health } = makePool(
		{ codex: adapter },
		{
			usage: (_provider, account) => async () => {
				if (account === "a1" && ++reads === 2) {
					started.resolve();
					return pending.promise;
				}
				return quota;
			},
		},
	);
	await collectPool(pool);
	const next = collectPool(pool);
	await started.promise;
	health.markUnavailable(accountKey("codex", "a1"), 60_000, "RATE_LIMIT");
	pending.resolve(quota);
	await next;
	assert.deepEqual(adapter.accounts, ["a1", "a2", "a2"]);
});

void test("prepared pools dispatch only members whose capabilities were resolved", async () => {
	const adapter = new FakeAdapter(() => serveOk());
	adapter.resolveOwnModel = async (provider, model, account?: string) => {
		if (account === "a1") {
			throw new Error("capabilities unavailable");
		}
		return {
			provider,
			id: model,
			name: model,
			context: { contextWindow: 100 },
		};
	};
	let families = freshAccounts();
	const { pool } = makePool(
		{ codex: adapter },
		{ familiesFn: async () => families },
	);
	const prepared = await pool.prepareCall("codex", "m", undefined);
	families = new Map([
		[
			poolKey("codex", "m"),
			{ members: [{ provider: "codex", account: "new", model: "m" }] },
		],
	]);
	pool.invalidate();
	await Array.fromAsync(prepared.stream(OPTIONS));
	assert.deepEqual(adapter.accounts, ["a2"]);
});

for (const withUsage of [false, true]) {
	void test(`pool handles terminal failure before content (usage=${withUsage}) like a thrown failure`, async () => {
		const adapter = new FakeAdapter(async function* (_options, account) {
			if (account === "a1") {
				if (withUsage) {
					yield { type: "usage", usage: { inputTokens: 1, outputTokens: 0 } };
				}
				yield {
					type: "finish",
					reason: {
						kind: "error",
						failure: { code: "EMPTY_RESPONSE", message: "empty" },
					},
				};
			} else {
				yield* serveOk();
			}
		});
		const { pool, endedAccounts } = makePool({ codex: adapter });
		const chunks = await collectPool(pool);
		assert.deepEqual(endedAccounts, withUsage ? ["a1"] : []);
		assert.deepEqual(adapter.accounts, ["a1", "a2"]);
		assert.equal(chunks.at(-1)?.type, "finish");
		assert.ok(
			chunks.some(
				(chunk) => chunk.type === "text-delta" && chunk.text === "hi",
			),
		);
	});
}

void test("pool preserves external terminal failure code and provider facts", async () => {
	const adapter = new FakeAdapter(async function* () {
		yield {
			type: "finish",
			reason: {
				kind: "error",
				failure: {
					code: "EXTERNAL_PROVIDER_FAILURE",
					message: "provider failed",
					status: 418,
					providerRetryAfterMs: 1234,
				},
			},
		};
	});
	const { pool } = makePool({ codex: adapter });
	await assert.rejects(collectPool(pool), (error: unknown) => {
		assert.ok(error instanceof LlmError);
		assert.equal(error.code, "EXTERNAL_PROVIDER_FAILURE");
		assert.equal(error.failure.status, 418);
		assert.equal(error.failure.providerRetryAfterMs, 1234);
		return true;
	});
	assert.deepEqual(adapter.accounts, ["a1"]);
});

void test("pool canonicalizes legacy aliases before deduplication", async () => {
	const adapter = new FakeAdapter(() => serveOk());
	const pool = new PoolAdapter({
		adapters: { codex: adapter },
		health: new PoolHealthRegistry(),
		usage: new PoolUsageTracker(() => undefined),
		strategy: "priority",
		switchMargin: 2,
		defaultAccount: async () => "canonical",
		resolveAccount: async (_provider, account) =>
			account === "legacy" ? "canonical" : account,
		families: async () =>
			new Map([
				[
					poolKey("codex", "m"),
					{
						members: [
							{ provider: "codex", model: "m", account: "legacy" },
							{ provider: "codex", model: "m", account: "canonical" },
						],
					},
				],
			]),
		tiers: {},
		onWarn: noop,
		onRequestEnd: noop,
	});
	await collectPool(pool);
	assert.deepEqual(adapter.accounts, ["canonical"]);
});

void test("pool context intersects each account and each model, including same-provider tiers", async () => {
	const adapter = new FakeAdapter(() => serveOk());
	const visited: string[] = [];
	adapter.resolveOwnModel = async (
		provider: string,
		model: string,
		account?: string,
	) => {
		visited.push(`${model}/${account}`);
		return {
			provider,
			id: model,
			name: model,
			context: { contextWindow: account === "small" ? 300000 : 872000 },
		};
	};
	const pool = new PoolAdapter({
		adapters: { codex: adapter },
		health: new PoolHealthRegistry(),
		usage: new PoolUsageTracker(() => undefined),
		strategy: "priority",
		switchMargin: 2,
		defaultAccount: async () => "large",
		resolveAccount: async (_provider, account) => account,
		onWarn: noop,
		onRequestEnd: noop,
		families: async () =>
			new Map([
				[
					poolKey("codex", "m"),
					{
						members: [
							{ provider: "codex", model: "m", account: "large" },
							{ provider: "codex", model: "m", account: "small" },
						],
					},
				],
			]),
		tiers: {},
	});
	assert.equal(
		(await pool.resolveModel("codex", "m")).context?.contextWindow,
		300000,
	);
	assert.deepEqual(visited, ["m/large", "m/small"]);
});

/**
 * `serve` のチャンクを返し、呼び出し回数と使用アカウントを記録するテスト用アダプター
 */
class FakeAdapter extends LlmAdapter implements AccountAwareAdapter {
	calls = 0;
	readonly accounts: string[] = [];
	directResolves = 0;

	constructor(
		private readonly serve: (
			options: GenerateOptions,
			account: string,
		) => AsyncIterable<StreamChunk>,
		private readonly resolved: Partial<LlmResolvedModelInfo> = {},
	) {
		super();
	}

	override resolveModel(
		provider: string,
		model: string,
	): Promise<LlmResolvedModelInfo> {
		this.directResolves += 1;
		return this.resolveOwnModel(provider, model);
	}

	resolveOwnModel(
		provider: string,
		model: string,
	): Promise<LlmResolvedModelInfo> {
		return Promise.resolve({
			provider,
			id: model,
			name: model,
			...this.resolved,
		});
	}

	listOwnModels(): Promise<readonly LlmModelInfo[]> {
		return Promise.resolve([]);
	}

	clearAccountCatalog = noop;

	async *stream(options: GenerateOptions): AsyncIterable<StreamChunk> {
		yield* this.streamCore(options, "default");
	}

	streamAccount(
		options: GenerateOptions,
		account: string,
	): AsyncIterable<StreamChunk> {
		return this.streamCore(options, account);
	}

	private async *streamCore(
		options: GenerateOptions,
		account: string,
	): AsyncIterable<StreamChunk> {
		this.calls += 1;
		this.accounts.push(account);
		yield* this.serve(options, account);
	}
}

async function* serveOk(text = "hi"): AsyncIterable<StreamChunk> {
	yield { type: "text-delta", index: 0, text };
	yield { type: "finish", reason: { kind: "stop" } };
}

/**
 * 最初の `yield` の前に例外を投げるジェネレーターと同じく、初回の読み取りで失敗する
 */
function serveThrowing(run: () => void): AsyncIterable<StreamChunk> {
	return {
		[Symbol.asyncIterator]: () => ({
			next: async () => {
				run();
				return { done: true, value: undefined };
			},
		}),
	};
}

function serveFail(error: LlmError): AsyncIterable<StreamChunk> {
	return serveThrowing(() => {
		throw error;
	});
}

async function* servePartial(error: LlmError): AsyncIterable<StreamChunk> {
	yield { type: "text-delta", index: 0, text: "partial" };
	throw error;
}

async function* serveEmpty(): AsyncIterable<StreamChunk> {
	/* 最初のチャンクを返さずに終了するメンバーを再現する */
}

async function collectPool(
	pool: PoolAdapter,
	options: GenerateOptions = OPTIONS,
): Promise<StreamChunk[]> {
	const prepared = await pool.prepareCall(
		options.provider,
		options.model,
		options.signal,
	);
	return Array.fromAsync(prepared.stream(options));
}

/**
 * カタログの同じモデルを使う 2 つの Codex アカウント（既定のアカウントプール構成）
 */
for (const [locale, notice] of [
	["ja-JP", /利用上限/],
	["zh-CN", /订阅额度/],
] as const) {
	void test(`${locale} Claude quota notice omits Codex billing`, async () => {
		const { pool } = makePool(
			{ claude: new FakeAdapter(() => serveOk("unexpected")) },
			{
				locale,
				families: new Map([
					[
						poolKey("claude", "m"),
						{ members: [{ provider: "claude", account: "a1", model: "m" }] },
					],
				]),
				usage: usageFetchers({ "claude/a1": windowUsage(100, 60000) }),
			},
		);
		await assert.rejects(
			collectPool(pool, { ...OPTIONS, provider: "claude" }),
			(error: unknown) => {
				assert.ok(error instanceof LlmError);
				assert.match(error.message, notice);
				assert.doesNotMatch(error.message, /Codex|subscription quota/);
				return true;
			},
		);
	});
}

const freshAccounts = (): Map<string, PoolDefinition> =>
	new Map([
		[
			poolKey("codex", "m"),
			{
				members: [
					{ provider: "codex", account: "a1", model: "m" },
					{ provider: "codex", account: "a2", model: "m" },
				],
			},
		],
	]);

interface PoolHarness {
	pool: PoolAdapter;
	health: PoolHealthRegistry;
	usage: PoolUsageTracker;
	warnings: string[];
	endedAccounts: string[];
}

function makePool(
	adapters: Partial<Record<ProviderId, FakeAdapter>>,
	options: {
		strategy?: "priority" | "quota_aware" | "quota_normalized";
		locale?: string;
		switchMargin?: number;
		usage?: (
			provider: ProviderId,
			account: string,
		) => (() => Promise<ProviderUsage>) | undefined;
		families?: Map<string, PoolDefinition>;
		tiers?: Record<string, PoolMemberRef[]>;
		defaultAccount?: string;
		familiesFn?: () => Promise<Map<string, PoolDefinition>>;
	} = {},
): PoolHarness {
	const health = new PoolHealthRegistry();
	const usage = new PoolUsageTracker(options.usage ?? (() => undefined));
	const warnings: string[] = [];
	const endedAccounts: string[] = [];
	const pool = new PoolAdapter({
		onRequestEnd: ({ account }) => {
			endedAccounts.push(account);
		},
		adapters,
		health,
		usage,
		locale: options.locale ?? "en",
		strategy: options.strategy ?? "priority",
		switchMargin: options.switchMargin ?? 2,
		defaultAccount: () => Promise.resolve(options.defaultAccount ?? "a1"),
		resolveAccount: async (_provider, account) => account,
		families:
			options.familiesFn ??
			(() => Promise.resolve(options.families ?? freshAccounts())),
		tiers: options.tiers ?? {},
		onWarn: (message) => {
			warnings.push(message);
		},
	});
	return { pool, health, usage, warnings, endedAccounts };
}

/**
 * 1 件以上のアカウントを持ち、すべてのアカウントで同じカタログを使うプールの供給元
 */
function source(
	provider: ProviderId,
	ids: string[],
	accounts: readonly string[] = ["a1"],
) {
	const models = ids.map((id) => ({ provider, id, name: id }));
	return { catalogs: accounts.map((account) => ({ account, models })) };
}

void test("unionAccountCatalogs keeps the first account's row and appends unique ids", async () => {
	const models = await unionAccountCatalogs(
		["plus", "max"],
		(account) =>
			Promise.resolve(
				account === "plus"
					? [{ provider: "claude", id: "sonnet", name: "Sonnet" }]
					: [
							{ provider: "claude", id: "sonnet", name: "Sonnet from Max" },
							{ provider: "claude", id: "opus", name: "Opus" },
						],
			),
		undefined,
	);
	assert.deepEqual(
		models.map((model) => model.id),
		["sonnet", "opus"],
	);
	assert.equal(models[0]?.name, "Sonnet");
});

void test("unionAccountCatalogs reorders by catalog priority after the merge", async () => {
	const models = await unionAccountCatalogs(
		["plus", "pro"],
		(account) =>
			Promise.resolve(
				account === "plus"
					? [
							{
								provider: "codex",
								id: "gpt-5.6-terra",
								name: "Terra",
								priority: 2,
							} as LlmModelInfo,
							{
								provider: "codex",
								id: "gpt-5.6-luna",
								name: "Luna",
								priority: 3,
							} as LlmModelInfo,
							{
								provider: "codex",
								id: "gpt-5.5",
								name: "GPT-5.5",
								priority: 7,
							} as LlmModelInfo,
							{
								provider: "codex",
								id: "gpt-5.4-mini",
								name: "Mini",
								priority: 23,
							} as LlmModelInfo,
						]
					: [
							{
								provider: "codex",
								id: "gpt-5.6-sol",
								name: "Sol",
								priority: 1,
							} as LlmModelInfo,
							{
								provider: "codex",
								id: "gpt-5.6-terra",
								name: "Terra",
								priority: 2,
							} as LlmModelInfo,
							{
								provider: "codex",
								id: "gpt-5.4",
								name: "GPT-5.4",
								priority: 8,
							} as LlmModelInfo,
						],
			),
		undefined,
	);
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

void test("unionAccountCatalogs sits out an account that throws so siblings still list", async () => {
	const models = await unionAccountCatalogs(
		["expired", "ok"],
		(account) =>
			account === "ok"
				? Promise.resolve([
						{ provider: "codex", id: "gpt-5.6-sol", name: "GPT-5.6 Sol" },
					])
				: Promise.reject(new Error("refresh failed")),
		undefined,
	);
	assert.deepEqual(
		models.map((model) => model.id),
		["gpt-5.6-sol"],
	);
});

void test("unionAccountCatalogs propagates caller cancellation instead of returning a partial catalog", async () => {
	const caller = new AbortController();
	const reason = new Error("cancel discovery");
	const pending = unionAccountCatalogs(
		["plus", "max"],
		async (account, signal) => {
			if (account === "max") {
				caller.abort(reason);
				signal.throwIfAborted();
			}
			return [{ provider: "claude", id: "sonnet", name: "Sonnet" }];
		},
		caller.signal,
	);
	await assert.rejects(pending, (error) => error === reason);
});

void test("unionAccountCatalogs stops waiting for a slow account after ten seconds", async (t) => {
	t.mock.timers.enable({ apis: ["setTimeout"] });
	t.mock.method(AbortSignal, "timeout", (ms: number) => {
		const controller = new AbortController();
		setTimeout(() => controller.abort(), ms);
		return controller.signal;
	});
	let slow: AbortSignal | undefined;
	const pending = unionAccountCatalogs(
		["plus", "max"],
		(account, signal) => {
			if (account === "plus") {
				return Promise.resolve([
					{ provider: "claude", id: "sonnet", name: "Sonnet" },
				]);
			}
			slow = signal;
			return new Promise<never>(noop);
		},
		undefined,
	);
	await new Promise<void>((resolve) => setImmediate(resolve));
	assert.ok(slow);
	t.mock.timers.tick(9_999);
	assert.equal(slow.aborted, false);
	t.mock.timers.tick(1);
	assert.equal(slow.aborted, true);
	assert.deepEqual(
		(await pending).map((model) => model.id),
		["sonnet"],
	);
});

void test("buildAccountPools pools two accounts of one provider under the wire id", () => {
	const pools = buildAccountPools({
		claude: source("claude", ["claude-sonnet-4-5-20250929"], ["alice", "bob"]),
	});
	assert.deepEqual(
		pools.get(poolKey("claude", "claude-sonnet-4-5-20250929"))?.members,
		[
			{
				provider: "claude",
				account: "alice",
				model: "claude-sonnet-4-5-20250929",
			},
			{
				provider: "claude",
				account: "bob",
				model: "claude-sonnet-4-5-20250929",
			},
		],
	);
});

void test("buildAccountPools does not cross providers or invent a family key", () => {
	const pools = buildAccountPools({
		copilot: source("copilot", ["gpt-5.4", "claude-sonnet-4.5"]),
		codex: source("codex", ["gpt-5.4"]),
		claude: source("claude", ["claude-sonnet-4-5-20250929"]),
	});
	assert.deepEqual(
		pools
			.get(poolKey("codex", "gpt-5.4"))
			?.members.map((member) => member.provider),
		["codex"],
	);
	assert.deepEqual(
		pools
			.get(poolKey("copilot", "gpt-5.4"))
			?.members.map((member) => member.provider),
		["copilot"],
	);
	assert.equal(pools.has(poolKey("claude", "claude-sonnet-4.5")), false);
	assert.equal(
		pools.has(poolKey("claude", "claude-sonnet-4-5-20250929")),
		true,
	);
});

void test("buildAccountPools only pools accounts whose catalog lists the model", () => {
	const pools = buildAccountPools({
		claude: {
			catalogs: [
				{
					account: "plus",
					models: [{ provider: "claude", id: "sonnet", name: "Sonnet" }],
				},
				{
					account: "max",
					models: [
						{ provider: "claude", id: "sonnet", name: "Sonnet" },
						{ provider: "claude", id: "opus", name: "Opus" },
					],
				},
			],
		},
	});
	assert.deepEqual(pools.get(poolKey("claude", "sonnet"))?.members, [
		{ provider: "claude", account: "plus", model: "sonnet" },
		{ provider: "claude", account: "max", model: "sonnet" },
	]);
	assert.deepEqual(pools.get(poolKey("claude", "opus"))?.members, [
		{ provider: "claude", account: "max", model: "opus" },
	]);
});

void test("buildAccountPools records a single-account model as a one-member route", () => {
	const pools = buildAccountPools({
		claude: source("claude", ["claude-sonnet-5"], ["alice"]),
		codex: source("codex", ["gpt-5.4"], ["a1", "a2"]),
	});
	assert.deepEqual(pools.get(poolKey("claude", "claude-sonnet-5"))?.members, [
		{ provider: "claude", account: "alice", model: "claude-sonnet-5" },
	]);
	assert.equal(pools.get(poolKey("codex", "gpt-5.4"))?.members.length, 2);
});

void test("modelsForProvider lists only extra tiers, not account pools", async () => {
	const { pool } = makePool(
		{ codex: new FakeAdapter(() => serveOk()) },
		{
			tiers: { smart: [{ provider: "codex", account: "a1", model: "other" }] },
		},
	);
	const extras = await pool.modelsForProvider("codex");
	assert.deepEqual(
		extras.map((model) => model.id),
		["smart"],
	);
	assert.equal(extras[0]?.provider, "codex");
	assert.equal(
		extras.some((model) => model.id === "m"),
		false,
	);
	assert.deepEqual(await pool.modelsForProvider("claude"), []);
});

for (const delay of [undefined, 3 * 60 * 60_000]) {
	void test(`Google AI Ultra tier skips exhausted account across sibling models (delay=${delay})`, async (t) => {
		t.mock.timers.enable({ apis: ["Date"], now: 1000 });
		const provider = "google-ai-ultra";
		const ultra = new FakeAdapter((_options, account) => {
			if (account === "a2" && ultra.accounts.length === 2) {
				return serveOk("second account");
			}
			throw LlmError.fromFailure({
				code: GOOGLE_ALLOWANCE_LIMIT_CODE,
				message: "fixture allowance exhausted",
				status: 429,
				...(delay === undefined ? {} : { providerRetryAfterMs: delay }),
			});
		});
		const member = (account: string, model: string): PoolMemberRef => ({
			provider,
			account,
			model,
		});
		const { pool } = makePool(
			{ [provider]: ultra },
			{
				tiers: {
					"google-tier": [
						member("a1", "one"),
						member("a1", "two"),
						member("a2", "one"),
					],
				},
			},
		);
		const options = { ...OPTIONS, provider, model: "google-tier" };
		assert.equal(await pool.owns(provider, options.model), true);
		await collectPool(pool, options);
		assert.deepEqual(ultra.accounts, ["a1", "a2"]);
		if (delay !== undefined) {
			t.mock.timers.tick(60 * 60_000);
			await assert.rejects(collectPool(pool, options), {
				code: GOOGLE_ALLOWANCE_LIMIT_CODE,
			});
			assert.deepEqual(ultra.accounts, ["a1", "a2", "a2"]);
			await assert.rejects(collectPool(pool, options), (error: unknown) => {
				assert.ok(error instanceof LlmError);
				assert.equal(error.code, GOOGLE_ALLOWANCE_LIMIT_CODE);
				assert.equal(error.failure.status, 429);
				assert.equal(error.failure.providerRetryAfterMs, 2 * 60 * 60_000);
				assert.match(error.message, /monthly Google AI Ultra allowance/);
				return true;
			});
			assert.deepEqual(ultra.accounts, ["a1", "a2", "a2"]);
		}
	});
}

void test("a model listed by one account is pinned to that account", async () => {
	const family = new Map<string, PoolDefinition>([
		[
			poolKey("codex", "pro-only"),
			{
				members: [{ provider: "codex", account: "max", model: "pro-only" }],
			},
		],
	]);
	const codex = new FakeAdapter((_options, account) => serveOk(account));
	const { pool } = makePool({ codex }, { families: family });
	assert.equal(await pool.owns("codex", "pro-only"), true);
	const chunks = await collectPool(pool, {
		provider: "codex",
		model: "pro-only",
		messages: [],
	});
	assert.equal((chunks[0] as { text: string }).text, "max");
	assert.deepEqual(codex.accounts, ["max"]);
});

void test("owns recognizes the account pool on its provider and catalog id", async () => {
	const { pool } = makePool({ codex: new FakeAdapter(() => serveOk()) });
	assert.equal(await pool.owns("codex", "m"), true);
	assert.equal(await pool.owns("claude", "m"), false);
	assert.equal(await pool.owns("codex", "unknown"), false);
});

void test("a tier overriding an account-pool id wins with a single warning", async () => {
	const { pool, warnings } = makePool(
		{
			codex: new FakeAdapter(() => serveOk()),
			claude: new FakeAdapter(() => serveOk()),
		},
		{ tiers: { m: [{ provider: "codex", account: "a1", model: "other" }] } },
	);
	const extras = await pool.modelsForProvider("codex");
	assert.deepEqual(
		extras.map((model) => model.id),
		["m"],
	);
	await pool.modelsForProvider("codex");
	assert.equal(
		warnings.filter((message) => message.includes("overrides")).length,
		1,
	);
});

void test("invalidate drops the pools snapshot so the next read reassembles", async () => {
	let reads = 0;
	const familiesFn = async (): Promise<Map<string, PoolDefinition>> => {
		reads += 1;
		return freshAccounts();
	};
	const { pool } = makePool(
		{ codex: new FakeAdapter(() => serveOk()) },
		{ familiesFn },
	);
	await pool.owns("codex", "m");
	await pool.owns("codex", "m");
	assert.equal(reads, 1);
	pool.invalidate();
	await pool.owns("codex", "m");
	assert.equal(reads, 2);
});

void test("priority: the first healthy account serves", async () => {
	const codex = new FakeAdapter((_options, account) => serveOk(account));
	const { pool } = makePool({ codex });
	const chunks = await collectPool(pool);
	assert.equal((chunks[0] as { text: string }).text, "a1");
	assert.deepEqual(codex.accounts, ["a1"]);
	assert.equal(codex.calls, 1);
});

void test("priority: a configured member without an account uses the default account", async () => {
	const codex = new FakeAdapter(() => serveOk("codex"));
	const family = new Map<string, PoolDefinition>([
		[
			poolKey("codex", "m"),
			{
				members: [
					{ provider: "codex", model: "m" },
					{ provider: "codex", account: "bob", model: "m" },
				],
			},
		],
	]);
	const { pool } = makePool(
		{ codex },
		{ families: family, defaultAccount: "alice" },
	);
	await collectPool(pool);
	assert.deepEqual(codex.accounts, ["alice"]);
});

void test("priority: a cooling account is skipped", async () => {
	const codex = new FakeAdapter((_options, account) => serveOk(account));
	const { pool, health } = makePool({ codex });
	health.markUnavailable(memberKey("codex", "a1", "m"), 60_000, "QUOTA");
	const chunks = await collectPool(pool);
	assert.equal((chunks[0] as { text: string }).text, "a2");
	assert.deepEqual(codex.accounts, ["a2"]);
});

void test("priority: a sticky session keeps its account after the leader recovers", async () => {
	const codex = new FakeAdapter((_options, account) => serveOk(account));
	const { pool, health } = makePool({ codex });
	const options = { ...OPTIONS, sessionId: SessionId("s1") };
	health.markUnavailable(memberKey("codex", "a1", "m"), 60_000, "QUOTA");
	await collectPool(pool, options);
	assert.deepEqual(codex.accounts, ["a2"]);
	health.clear("codex", "a1");
	const chunks = await collectPool(pool, options);
	assert.equal((chunks[0] as { text: string }).text, "a2");
	assert.deepEqual(codex.accounts, ["a2", "a2"]);
});

/**
 * プロバイダーまたはプロバイダーとアカウントの組で引ける、更新可能な利用状況のスナップショットを読む取得関数
 */
function usageFetchers(data: Record<string, ProviderUsage>) {
	return (
		provider: ProviderId,
		account: string,
	): (() => Promise<ProviderUsage>) | undefined => {
		const snapshot = data[`${provider}/${account}`] ?? data[provider];
		return snapshot === undefined ? undefined : () => Promise.resolve(snapshot);
	};
}

/**
 * 使用率 `usedPercent` のセッション利用枠を 1 つ持ち、`horizonMs` 後にリセットされる利用状況のスナップショット
 */
function windowUsage(usedPercent: number, horizonMs: number): ProviderUsage {
	return {
		supported: true,
		windows: [
			{ kind: "session", usedPercent, resetsAt: Date.now() + horizonMs },
		],
	};
}

void test("quota_aware: the most urgent window (soon reset, plenty left) wins", async () => {
	const codex = new FakeAdapter((_options, account) => serveOk(account));
	const { pool } = makePool(
		{ codex },
		{
			strategy: "quota_aware",
			usage: usageFetchers({
				"codex/a1": windowUsage(50, 5 * 60 * 60_000),
				"codex/a2": windowUsage(10, 30 * 60_000),
			}),
		},
	);
	const chunks = await collectPool(pool);
	assert.equal((chunks[0] as { text: string }).text, "a2");
});

for (const strategy of ["quota_aware", "quota_normalized"] as const) {
	void test(`${strategy}: independently selects across mixed session and weekly windows`, async () => {
		const codex = new FakeAdapter((_options, account) => serveOk(account));
		const { pool } = makePool(
			{ codex },
			{
				strategy,
				usage: usageFetchers({
					"codex/a1": {
						supported: true,
						windows: [
							{
								kind: "session",
								durationMs: 18000000,
								usedPercent: 20,
								resetsAt: Date.now() + 3 * 60 * 60_000,
							},
							{
								kind: "weekly",
								durationMs: 604800000,
								usedPercent: 10,
								resetsAt: Date.now() + 6 * 24 * 60 * 60_000,
							},
						],
					},
					"codex/a2": {
						supported: true,
						windows: [
							{
								kind: "session",
								durationMs: 18000000,
								usedPercent: 0,
								resetsAt: Date.now() + 5 * 60 * 60_000,
							},
							{
								kind: "weekly",
								durationMs: 604800000,
								usedPercent: 5,
								resetsAt: Date.now() + 36 * 60 * 60_000,
							},
						],
					},
				}),
			},
		);
		const chunks = await collectPool(pool);
		assert.equal(
			(chunks[0] as { text: string }).text,
			strategy === "quota_aware" ? "a1" : "a2",
		);
	});
}

for (const strategy of ["quota_aware", "quota_normalized"] as const) {
	void test(`${strategy}: a near-full account is deferred behind a healthy account`, async () => {
		const codex = new FakeAdapter((_options, account) => serveOk(account));
		const { pool } = makePool(
			{ codex },
			{
				strategy,
				usage: usageFetchers({
					"codex/a1": windowUsage(50, 5 * 60 * 60_000),
					"codex/a2": windowUsage(96, 30 * 60_000),
				}),
			},
		);
		await collectPool(pool);
		assert.deepEqual(codex.accounts, ["a1"]);
	});
}

for (const strategy of [
	"priority",
	"quota_aware",
	"quota_normalized",
] as const) {
	for (const full of [100, 105]) {
		void test(`${strategy}: ${full}% never spends credits ahead of 95%`, async () => {
			const codex = new FakeAdapter((_options, account) => serveOk(account));
			const { pool } = makePool(
				{ codex },
				{
					strategy,
					usage: usageFetchers({
						"codex/a1": windowUsage(full, 60_000),
						"codex/a2": windowUsage(95, 86_400_000),
					}),
				},
			);
			for (let i = 0; i < 3; i++) {
				await collectPool(pool, {
					...OPTIONS,
					sessionId: SessionId("credits"),
				});
			}
			assert.deepEqual(codex.accounts, ["a2", "a2", "a2"]);
		});
	}

	void test(`${strategy}: all exhausted accounts stop with actionable quota notice, without requests`, async () => {
		const codex = new FakeAdapter(() => serveOk("would spend credits"));
		const { pool, warnings } = makePool(
			{ codex },
			{
				strategy,
				usage: usageFetchers({
					"codex/a1": windowUsage(100, 60_000),
					"codex/a2": windowUsage(105, 120_000),
				}),
			},
		);
		await assert.rejects(collectPool(pool), (error: unknown) => {
			assert.ok(error instanceof LlmError);
			assert.equal(error.code, "QUOTA");
			assert.match(
				error.message,
				/all currently usable accounts.*exhausted subscription quota/,
			);
			assert.match(error.message, /no remaining Codex credits/);
			assert.match(error.message, /Settings > Subscriptions/);
			assert.doesNotMatch(error.message, /订阅/);
			return true;
		});
		assert.deepEqual(codex.accounts, []);
		assert.ok(
			warnings.some((message) =>
				message.includes("exhausted subscription quota"),
			),
		);
	});

	void test(`${strategy}: remaining credits keep a fully used account available after included quota`, async () => {
		const codex = new FakeAdapter((_options, account) => serveOk(account));
		const funded = {
			...windowUsage(100, 60_000),
			credits: { hasCredits: true, unlimited: false, balance: "13677.11" },
		};
		const { pool } = makePool(
			{ codex },
			{
				strategy,
				usage: usageFetchers({
					"codex/a1": funded,
					"codex/a2": windowUsage(100, 120_000),
				}),
			},
		);
		await collectPool(pool);
		assert.deepEqual(codex.accounts, ["a1"]);
	});

	void test(`${strategy}: included quota is spent before a credit-funded account`, async () => {
		const codex = new FakeAdapter((_options, account) => serveOk(account));
		const funded = {
			...windowUsage(100, 60_000),
			credits: { hasCredits: true, unlimited: false, balance: "9" },
		};
		const { pool } = makePool(
			{ codex },
			{
				strategy,
				usage: usageFetchers({
					"codex/a1": funded,
					"codex/a2": windowUsage(50, 86_400_000),
				}),
			},
		);
		await collectPool(pool);
		assert.deepEqual(codex.accounts, ["a2"]);
	});

	void test(`${strategy}: sticky credit-funded account yields when another account still has near-full included quota`, async () => {
		const funded = {
			...windowUsage(100, 60_000),
			credits: { hasCredits: true, unlimited: false, balance: "12.5" },
		};
		const data: Record<string, ProviderUsage> = {
			"codex/a1": funded,
			"codex/a2": windowUsage(100, 60_000),
		};
		const codex = new FakeAdapter((_options, account) => serveOk(account));
		const { pool, usage } = makePool(
			{ codex },
			{ strategy, usage: usageFetchers(data) },
		);
		const options = {
			...OPTIONS,
			sessionId: SessionId("sticky-credits-yields"),
		};
		await collectPool(pool, options);
		data["codex/a2"] = windowUsage(96, 60_000);
		usage.invalidate("codex", "a2");
		await collectPool(pool, options);
		assert.deepEqual(codex.accounts, ["a1", "a2"]);
	});

	void test(`${strategy}: sticky credit-funded account holds when all included quota is exhausted`, async () => {
		const funded = {
			...windowUsage(100, 60_000),
			credits: { hasCredits: true, unlimited: false, balance: "12.5" },
		};
		const data: Record<string, ProviderUsage> = {
			"codex/a1": windowUsage(100, 60_000),
			"codex/a2": funded,
			"codex/a3": windowUsage(100, 60_000),
		};
		const family = new Map<string, PoolDefinition>([
			[
				poolKey("codex", "m"),
				{
					members: [
						{ provider: "codex", account: "a1", model: "m" },
						{ provider: "codex", account: "a2", model: "m" },
						{ provider: "codex", account: "a3", model: "m" },
					],
				},
			],
		]);
		const codex = new FakeAdapter((_options, account) => serveOk(account));
		const { pool, usage } = makePool(
			{ codex },
			{ strategy, families: family, usage: usageFetchers(data) },
		);
		const options = {
			...OPTIONS,
			sessionId: SessionId("sticky-credits-holds"),
		};
		await collectPool(pool, options);
		data["codex/a1"] = funded;
		usage.invalidate("codex", "a1");
		await collectPool(pool, options);
		await collectPool(pool, {
			...OPTIONS,
			sessionId: SessionId("fresh-credits"),
		});
		assert.deepEqual(codex.accounts, ["a2", "a2", "a1"]);
	});

	void test(`${strategy}: sticky account loses eligibility once exhausted and returns after reset`, async () => {
		let firstUsed = 10;
		const codex = new FakeAdapter((_options, account) => serveOk(account));
		const { pool, usage } = makePool(
			{ codex },
			{
				strategy,
				usage: (_provider, account) => async () =>
					windowUsage(account === "a1" ? firstUsed : 96, 60_000),
			},
		);
		const options = { ...OPTIONS, sessionId: SessionId("sticky-reset") };
		await collectPool(pool, options);
		firstUsed = 100;
		usage.invalidate("codex", "a1");
		await collectPool(pool, options);
		assert.deepEqual(codex.accounts, ["a1", "a2"]);
		firstUsed = 0;
		usage.invalidate("codex", "a1");
		await collectPool(pool, {
			...OPTIONS,
			sessionId: SessionId("after-reset"),
		});
		assert.equal(codex.accounts.at(-1), "a1");
	});
}

void test("quota_aware: near-full accounts rank by remaining quota rather than pool order", async () => {
	const codex = new FakeAdapter((_options, account) => serveOk(account));
	const { pool } = makePool(
		{ codex },
		{
			strategy: "quota_aware",
			usage: usageFetchers({
				"codex/a1": windowUsage(99, 86_400_000),
				"codex/a2": windowUsage(95, 86_400_000),
			}),
		},
	);
	await collectPool(pool);
	assert.deepEqual(codex.accounts, ["a2"]);
});

void test("quota_aware: fallback failure never falls through to a known exhausted account", async () => {
	const codex = new FakeAdapter((_options, account) =>
		account === "a1"
			? serveOk("would spend credits")
			: serveFail(new LlmError("offline", "TRANSPORT")),
	);
	const { pool } = makePool(
		{ codex },
		{
			strategy: "quota_aware",
			usage: usageFetchers({
				"codex/a1": windowUsage(100, 60_000),
				"codex/a2": windowUsage(95, 60_000),
			}),
		},
	);
	await assert.rejects(collectPool(pool));
	assert.deepEqual(codex.accounts, ["a2"]);
});

void test("quota_aware: an account without telemetry sinks behind a measured one", async () => {
	const copilot = new FakeAdapter((_options, account) => serveOk(account));
	const family = new Map<string, PoolDefinition>([
		[
			poolKey("copilot", "m"),
			{
				members: [
					{ provider: "copilot", account: "a1", model: "m" },
					{ provider: "copilot", account: "a2", model: "m" },
				],
			},
		],
	]);
	const { pool } = makePool(
		{ copilot },
		{
			strategy: "quota_aware",
			families: family,
			usage: usageFetchers({ "copilot/a2": windowUsage(90, 60 * 60_000) }),
		},
	);
	await collectPool(pool, { ...OPTIONS, provider: "copilot" });
	assert.deepEqual(copilot.accounts, ["a2"]);
});

void test("quota_aware: hysteresis holds the sticky account until the margin is beaten", async () => {
	const data: Record<string, ProviderUsage> = {
		"codex/a1": windowUsage(0, 100 * 60_000),
		"codex/a2": windowUsage(0, 10 * 60_000),
	};
	const usage = usageFetchers(data);
	const codex = new FakeAdapter((_options, account) => serveOk(account));
	const { pool, usage: tracker } = makePool(
		{ codex },
		{ strategy: "quota_aware", switchMargin: 2, usage },
	);
	const options = { ...OPTIONS, sessionId: SessionId("s1") };

	await collectPool(pool, options);
	assert.deepEqual(codex.accounts, ["a2"]);

	data["codex/a2"] = windowUsage(0, 100 * 60_000);
	data["codex/a1"] = windowUsage(0, 60 * 60_000);
	tracker.invalidate("codex", "a2");
	tracker.invalidate("codex", "a1");
	const chunks = await collectPool(pool, options);
	assert.equal((chunks[0] as { text: string }).text, "a2");

	data["codex/a1"] = windowUsage(0, 30 * 60_000);
	tracker.invalidate("codex", "a1");
	const switched = await collectPool(pool, options);
	assert.equal((switched[0] as { text: string }).text, "a1");
});

void test("stream: a pre-chunk quota failure cools the whole account and fails over", async () => {
	const usageCalls: string[] = [];
	const codex = new FakeAdapter((_options, account) =>
		account === "a1"
			? serveFail(
					new LlmError("limited", "RATE_LIMIT", {
						providerRetryAfterMs: 42_000,
					}),
				)
			: serveOk("a2"),
	);
	const { pool, health, usage, warnings } = makePool(
		{ codex },
		{
			usage: (provider, account) => {
				if (provider !== "codex" || account !== "a1") {
					return undefined;
				}
				return () => {
					usageCalls.push(account);
					return Promise.resolve(windowUsage(10, 60 * 60_000));
				};
			},
		},
	);
	const member = { provider: "codex" as const, account: "a1", model: "m" };
	await usage.quotaFor(member, false);
	assert.equal(usageCalls.length, 1);
	const chunks = await collectPool(pool);
	assert.equal((chunks[0] as { text: string }).text, "a2");
	assert.deepEqual(codex.accounts, ["a1", "a2"]);
	assert.equal(health.isMemberAvailable("codex", "a1", "m"), false);
	assert.equal(health.isMemberAvailable("codex", "a1", "other-model"), false);
	assert.equal(health.isMemberAvailable("codex", "a2", "m"), true);
	assert.equal(
		warnings.some((message) => message.includes("trying the next member")),
		true,
	);
	await usage.quotaFor(member, false);
	assert.equal(usageCalls.length, 2);
});

void test("stream: a claude quota failure cools only the failing member", async () => {
	const claude = new FakeAdapter((_options, account) =>
		account === "a1"
			? serveFail(new LlmError("lane full", "QUOTA"))
			: serveOk("a2"),
	);
	const family = new Map<string, PoolDefinition>([
		[
			poolKey("claude", "claude-opus-5"),
			{
				members: [
					{ provider: "claude", account: "a1", model: "claude-opus-5" },
					{ provider: "claude", account: "a2", model: "claude-opus-5" },
				],
			},
		],
	]);
	const { pool, health } = makePool({ claude }, { families: family });
	await collectPool(pool, {
		provider: "claude",
		model: "claude-opus-5",
		messages: [],
	});
	assert.equal(
		health.isMemberAvailable("claude", "a1", "claude-opus-5"),
		false,
	);
	assert.equal(
		health.isMemberAvailable("claude", "a1", "claude-sonnet-5"),
		true,
	);
});

void test("stream: a transient failure does not invalidate the usage snapshot", async () => {
	const usageCalls: string[] = [];
	const codex = new FakeAdapter((_options, account) =>
		account === "a1"
			? serveFail(new LlmError("boom", "SERVER"))
			: serveOk("a2"),
	);
	const { pool, usage } = makePool(
		{ codex },
		{
			usage: (provider, account) => {
				if (provider !== "codex" || account !== "a1") {
					return undefined;
				}
				return () => {
					usageCalls.push(account);
					return Promise.resolve(windowUsage(10, 60 * 60_000));
				};
			},
		},
	);
	const member = { provider: "codex" as const, account: "a1", model: "m" };
	await usage.quotaFor(member, false);
	assert.equal(usageCalls.length, 1);
	await collectPool(pool);
	await usage.quotaFor(member, false);
	assert.equal(usageCalls.length, 1);
});

void test("stream: quota_aware selection never re-hits a usage endpoint still cooling down from a 429 (issue #46)", async () => {
	const usageCalls: string[] = [];
	const error = new OAuthEndpointError(
		"claude usage token endpoint error (HTTP 429)",
		429,
		undefined,
		60_000,
	);
	const codex = new FakeAdapter((_options, account) => serveOk(account));
	const { pool } = makePool(
		{ codex },
		{
			strategy: "quota_aware",
			usage: (provider, account) => {
				if (provider !== "codex" || account !== "a1") {
					return undefined;
				}
				return () => {
					usageCalls.push(account);
					return Promise.reject(error);
				};
			},
		},
	);
	await collectPool(pool);
	await collectPool(pool);
	await collectPool(pool);
	assert.equal(
		usageCalls.length,
		1,
		"three requests in a row must cost at most one usage-endpoint hit",
	);
});

void test("stream: a caller abandoning the stream closes the member stream", async () => {
	let closed = false;

	async function* longServe(): AsyncIterable<StreamChunk> {
		try {
			yield { type: "text-delta", index: 0, text: "a" };
			yield { type: "text-delta", index: 0, text: "b" };
			yield { type: "finish", reason: { kind: "stop" } };
		} finally {
			closed = true;
		}
	}

	const { pool } = makePool({ codex: new FakeAdapter(() => longServe()) });
	const prepared = await pool.prepareCall(
		OPTIONS.provider,
		OPTIONS.model,
		OPTIONS.signal,
	);
	const iterator = prepared.stream(OPTIONS)[Symbol.asyncIterator]();
	await iterator.next();
	await iterator.return?.();
	assert.equal(closed, true);
});

void test("stream: a post-chunk failure propagates without switching accounts", async () => {
	const codex = new FakeAdapter((_options, account) =>
		account === "a1"
			? servePartial(new LlmError("boom", "SERVER"))
			: serveOk("a2"),
	);
	const { pool } = makePool({ codex });
	await assert.rejects(
		collectPool(pool),
		(error: unknown) => error instanceof LlmError && error.code === "SERVER",
	);
	assert.deepEqual(codex.accounts, ["a1"]);
});

void test("stream: request-fault failures rethrow without trying other accounts", async () => {
	const codex = new FakeAdapter((_options, account) =>
		account === "a1"
			? serveFail(new LlmError("too long", "CONTEXT_WINDOW_EXCEEDED"))
			: serveOk("a2"),
	);
	const { pool, health } = makePool({ codex });
	await assert.rejects(
		collectPool(pool),
		(error: unknown) =>
			error instanceof LlmError && error.code === "CONTEXT_WINDOW_EXCEEDED",
	);
	assert.deepEqual(codex.accounts, ["a1"]);
	assert.equal(health.isAvailable(memberKey("codex", "a1", "m")), true);
});

void test("stream: an empty completion fails over without parking the member", async () => {
	const codex = new FakeAdapter((_options, account) =>
		account === "a1"
			? serveFail(
					new LlmError(
						"model returned a completed response with no content",
						"EMPTY_RESPONSE",
					),
				)
			: serveOk("a2"),
	);
	const { pool, health } = makePool({ codex });
	const chunks = await collectPool(pool);
	assert.equal((chunks[0] as { text: string }).text, "a2");
	assert.equal(health.isMemberAvailable("codex", "a1", "m"), true);
});

void test("stream: empty completions in one session do not stall another session", async () => {
	const codex = new FakeAdapter((options, account) =>
		options.sessionId === SessionId("poison")
			? serveFail(
					new LlmError(
						"model returned a completed response with no content",
						"EMPTY_RESPONSE",
					),
				)
			: serveOk(account),
	);
	const { pool } = makePool({ codex });
	await assert.rejects(
		collectPool(pool, { ...OPTIONS, sessionId: SessionId("poison") }),
		(error: unknown) => {
			assert.ok(error instanceof LlmError);
			assert.equal(error.code, "EMPTY_RESPONSE");
			assert.equal(error.failure.providerRetryAfterMs, undefined);
			return true;
		},
	);
	const chunks = await collectPool(pool, {
		...OPTIONS,
		sessionId: SessionId("healthy"),
	});
	assert.equal((chunks[0] as { text: string }).text, "a1");
	assert.deepEqual(codex.accounts, ["a1", "a2", "a1"]);
});

for (const strategy of [
	"priority",
	"quota_aware",
	"quota_normalized",
] as const) {
	void test(`stream: ${strategy} gives no wait when the member with an empty completion can retry at once`, async () => {
		for (const limitMs of [60 * 60_000, 3 * 24 * 60 * 60_000]) {
			let empties = 0;
			const codex = new FakeAdapter((_options, account) => {
				if (account === "a1") {
					return serveFail(
						new LlmError("usage limit", "RATE_LIMIT", {
							providerRetryAfterMs: limitMs,
						}),
					);
				}
				return empties++ === 0
					? serveFail(
							new LlmError(
								"model returned a completed response with no content",
								"EMPTY_RESPONSE",
							),
						)
					: serveOk(account);
			});
			const { pool, health } = makePool({ codex }, { strategy });
			await assert.rejects(collectPool(pool), (error: unknown) => {
				assert.ok(error instanceof LlmError);
				assert.equal(error.code, "EMPTY_RESPONSE");
				assert.equal(
					error.failure.providerRetryAfterMs,
					undefined,
					`a1's ${limitMs} ms limit must not set the wait`,
				);
				return true;
			});
			assert.equal(health.isMemberAvailable("codex", "a2", "m"), true);
			const chunks = await collectPool(pool);
			assert.equal((chunks[0] as { text: string }).text, "a2");
			assert.deepEqual(codex.accounts, ["a1", "a2", "a2"]);
		}
	});
}

void test("stream: an empty first stream counts as a transient failure", async () => {
	const codex = new FakeAdapter((_options, account) =>
		account === "a1" ? serveEmpty() : serveOk("a2"),
	);
	const { pool } = makePool({ codex });
	const chunks = await collectPool(pool);
	assert.equal((chunks[0] as { text: string }).text, "a2");
});

void test("stream: an exhausted pool throws RATE_LIMIT with the earliest recovery hint", async () => {
	const codex = new FakeAdapter((_options, account) =>
		serveFail(
			new LlmError(account, "RATE_LIMIT", {
				providerRetryAfterMs: account === "a1" ? 42_000 : 90_000,
			}),
		),
	);
	const { pool } = makePool({ codex });
	await assert.rejects(collectPool(pool), (error: unknown) => {
		assert.ok(error instanceof LlmError);
		assert.equal(error.code, "RATE_LIMIT");
		const retryAfter = error.failure.providerRetryAfterMs;
		assert.ok(
			retryAfter !== undefined && retryAfter > 0 && retryAfter <= 42_000,
		);
		assert.match(
			error.message,
			/2 of 2 member\(s\) failed; last codex\/a2\/m \(RATE_LIMIT: a2\)/,
		);
		assert.match(error.message, /earliest member recovers in \d+s/);
		return true;
	});
});

void test("Codex stream overload preserves the reported seconds through pool exhaustion", async (t) => {
	const now = Date.now();
	t.mock.timers.enable({ apis: ["Date"], now });
	const { streamResponses } = await import(
		"../../../src/translate/openai/responses-stream.js"
	);
	const event = {
		type: "response.failed",
		response: {
			error: {
				code: "server_is_overloaded",
				message: "busy",
				headers: { "retry-after-ms": null, "retry-after": "120" },
			},
		},
	};
	const codex = new FakeAdapter(() =>
		streamResponses(
			new Blob([`data: ${JSON.stringify(event)}\n\n`]).stream(),
			noop,
		),
	);
	const { pool } = makePool({ codex });
	for (const expected of [120000, 30000]) {
		await assert.rejects(collectPool(pool), (error: unknown) => {
			assert.ok(error instanceof LlmError);
			assert.equal(error.code, "SERVER");
			assert.equal(error.failure.providerRetryAfterMs, expected);
			return true;
		});
		assert.deepEqual(codex.accounts, ["a1", "a2"]);
		t.mock.timers.tick(90000);
	}
});

void test("stream: a transport failure on a single-member pool is reported as TRANSPORT, not RATE_LIMIT (issue #139)", async () => {
	const transport = new LlmError(
		"codex API request failed: ECONNRESET",
		"TRANSPORT",
	);
	const codex = new FakeAdapter(() => serveFail(transport));
	const single = new Map<string, PoolDefinition>([
		[
			poolKey("codex", "m"),
			{ members: [{ provider: "codex", account: "only", model: "m" }] },
		],
	]);
	const { pool, health, warnings } = makePool({ codex }, { families: single });
	await assert.rejects(collectPool(pool), (error: unknown) => {
		assert.equal(error, transport);
		return true;
	});
	assert.equal(
		health.isMemberAvailable("codex", "only", "m"),
		true,
		"a transport blip records no cooldown",
	);
	assert.ok(
		warnings.some((message) => message.includes("codex/only/m failed")),
		"the provider failure is logged",
	);
});

void test("disabled cooldown keeps retry delays and rejects sibling models only within each request", async (t) => {
	t.mock.timers.enable({ apis: ["Date"], now: 1_000 });
	const codex = new FakeAdapter(() =>
		serveFail(
			new LlmError("upstream quota", "RATE_LIMIT", {
				providerRetryAfterMs: 42_000,
			}),
		),
	);
	const { pool, health } = makePool(
		{ codex },
		{
			families: new Map([
				[
					poolKey("codex", "m"),
					{
						members: [
							{ provider: "codex", account: "only", model: "m" },
							{ provider: "codex", account: "only", model: "sibling" },
						],
					},
				],
			]),
		},
	);
	for (const enabled of [true, false, false, true, true]) {
		health.setEnabled(enabled);
		await assert.rejects(
			collectPool(pool),
			(error: unknown) =>
				error instanceof LlmError &&
				error.failure.providerRetryAfterMs === 42_000,
		);
	}
	assert.deepEqual(codex.accounts, ["only", "only", "only", "only"]);
});

void test("stream: a pool whose every member is already cooling reports the cooling reason (issue #139)", async (t) => {
	t.mock.timers.enable({ apis: ["Date"], now: 1_000 });
	const codex = new FakeAdapter(() => serveOk());
	const { pool, health } = makePool({ codex });
	health.markUnavailable(memberKey("codex", "a1", "m"), 90_000, "SERVER");
	health.markUnavailable(accountKey("codex", "a2"), 24 * 3_600_000, "AUTH");
	await assert.rejects(collectPool(pool), (error: unknown) => {
		assert.ok(error instanceof LlmError);
		assert.equal(
			error.code,
			"SERVER",
			"the earliest-recovering record names the code",
		);
		assert.equal(error.failure.providerRetryAfterMs, 90_000);
		assert.equal(
			error.message,
			'pool "m" exhausted: every member is cooling down; codex/a1/m (SERVER) recovers in 1m30s',
		);
		return true;
	});
	assert.equal(codex.calls, 0);
});

void test("stream: a mixed failover keeps the last member's code with the cooling member's recovery hint", async () => {
	const codex = new FakeAdapter((_options, account) =>
		serveFail(
			account === "a1"
				? new LlmError("quota", "QUOTA", { providerRetryAfterMs: 300_000 })
				: new LlmError("socket hang up", "TRANSPORT"),
		),
	);
	const { pool } = makePool({ codex });
	await assert.rejects(collectPool(pool), (error: unknown) => {
		assert.ok(error instanceof LlmError);
		assert.equal(error.code, "TRANSPORT");
		assert.ok(
			(error.failure.providerRetryAfterMs ?? 0) > 0,
			"a1's quota cooldown still yields the hint",
		);
		assert.match(
			error.message,
			/last codex\/a2\/m \(TRANSPORT: socket hang up\); earliest member recovers in (5m00s|4m5\ds)/,
		);
		return true;
	});
});

void test("resolveModel uses the pool display name", async () => {
	const family = new Map<string, PoolDefinition>([
		[
			poolKey("codex", "m"),
			{
				members: [
					{ provider: "codex", account: "a1", model: "m" },
					{ provider: "codex", account: "a2", model: "m" },
				],
				name: "GPT-5.4",
				description: "Latest frontier model.",
			},
		],
	]);
	const { pool } = makePool(
		{ codex: new FakeAdapter(() => serveOk()) },
		{ families: family },
	);
	const resolved = await pool.resolveModel("codex", "m");
	assert.equal(resolved.name, "GPT-5.4");
	assert.equal(resolved.description, "Latest frontier model.");
});

void test("resolveModel intersects member capabilities conservatively", async () => {
	const first = new FakeAdapter(() => serveOk(), {
		context: { contextWindow: 200_000 },
		defaultMaxTokens: 128_000,
		reasoning: {
			efforts: [
				{ id: ReasoningEffortId("low"), name: "Low" },
				{ id: ReasoningEffortId("medium"), name: "Medium" },
				{ id: ReasoningEffortId("high"), name: "High" },
			],
			defaultEffort: ReasoningEffortId("high"),
		},
		inputModalities: ["text", "image"],
	});
	const second = new FakeAdapter(() => serveOk(), {
		context: { contextWindow: 100_000 },
		defaultMaxTokens: 64_000,
		reasoning: {
			efforts: [
				{ id: ReasoningEffortId("medium"), name: "Medium" },
				{ id: ReasoningEffortId("high"), name: "High" },
			],
			defaultEffort: ReasoningEffortId("medium"),
		},
		inputModalities: ["text"],
	});
	const family = new Map<string, PoolDefinition>([
		[
			poolKey("codex", "smart"),
			{
				members: [
					{ provider: "codex", account: "a1", model: "big" },
					{ provider: "claude", account: "a1", model: "small" },
				],
				extra: true,
			},
		],
	]);
	const { pool } = makePool(
		{ codex: first, claude: second },
		{ families: family },
	);
	const resolved = await pool.resolveModel("codex", "smart");
	assert.equal(resolved.context?.contextWindow, 100_000);
	assert.equal(resolved.defaultMaxTokens, 64_000);
	assert.deepEqual(
		resolved.reasoning?.efforts.map((effort) => effort.id),
		["medium", "high"],
	);
	assert.equal(resolved.reasoning?.defaultEffort, "high");
	assert.deepEqual(resolved.inputModalities, ["text"]);
});

/**
 * 設定された ID が不正か未ログインで、`resolveModel` が常に失敗するメンバー
 */
class FailingResolveAdapter extends FakeAdapter {
	constructor() {
		super(() => serveOk());
	}

	override resolveOwnModel(): Promise<LlmResolvedModelInfo> {
		return Promise.reject(new LlmError("logged out", "AUTH"));
	}
}

void test("resolveModel skips a member that fails to resolve and warns once", async () => {
	const ok = new FakeAdapter(() => serveOk(), {
		context: { contextWindow: 200_000 },
	});
	const family = new Map<string, PoolDefinition>([
		[
			poolKey("codex", "smart"),
			{
				members: [
					{ provider: "codex", account: "a1", model: "m" },
					{ provider: "claude", account: "a1", model: "m" },
				],
			},
		],
	]);
	const { pool, warnings } = makePool(
		{ codex: ok, claude: new FailingResolveAdapter() },
		{ families: family },
	);
	const resolved = await pool.resolveModel("codex", "smart");
	assert.equal(resolved.context?.contextWindow, 200_000);
	await pool.resolveModel("codex", "smart");
	assert.equal(
		warnings.filter((message) => message.includes("failed to resolve")).length,
		1,
	);
});

void test("resolveModel throws NO_ADAPTER only when every member fails to resolve", async () => {
	const { pool } = makePool({
		codex: new FailingResolveAdapter(),
	});
	await assert.rejects(
		pool.resolveModel("codex", "m"),
		(error: unknown) =>
			error instanceof LlmError && error.code === "NO_ADAPTER",
	);
});

void test("resolveModel reports unknown modalities when members share none", async () => {
	const family = new Map<string, PoolDefinition>([
		[
			poolKey("codex", "smart"),
			{
				members: [
					{ provider: "codex", account: "a1", model: "vision" },
					{ provider: "claude", account: "a1", model: "text" },
				],
			},
		],
	]);
	const { pool } = makePool(
		{
			codex: new FakeAdapter(() => serveOk(), { inputModalities: ["image"] }),
			claude: new FakeAdapter(() => serveOk(), { inputModalities: ["text"] }),
		},
		{ families: family },
	);
	const resolved = await pool.resolveModel("codex", "smart");
	assert.equal(resolved.inputModalities, undefined);
});

void test("resolveModel: a pool id equal to the catalog wire id cannot recurse", async () => {
	const codex = new FakeAdapter(() => serveOk(), {
		context: { contextWindow: 100_000 },
	});
	const { pool } = makePool({ codex });
	const resolved = await pool.resolveModel("codex", "m");
	assert.equal(resolved.context?.contextWindow, 100_000);
	assert.equal(
		codex.directResolves,
		0,
		"member resolution went through resolveOwnModel",
	);
});
