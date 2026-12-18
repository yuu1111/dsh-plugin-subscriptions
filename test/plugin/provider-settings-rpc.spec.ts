import assert from "node:assert/strict";
import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { test } from "node:test";
import { Context } from "@deepseek-ai/cordis";
import type { LlmAdapter } from "@deepseek-ai/dsh-llm";
import { LlmRuntime, ReasoningEffortId } from "@deepseek-ai/dsh-llm";
import { saveAccountSession } from "../../src/auth/store.js";
import { defined } from "../../src/core/defined.js";
import * as plugin from "../../src/index.js";
import { CodexAdapter } from "../../src/providers/codex/adapter.js";
import { ProviderSettingsStore } from "../../src/settings/provider-settings.js";
import { createFakeConnection } from "../support/fake-connection.js";
import { noop } from "../support/noop.js";

void test("provider settings RPC edits picker visibility without losing the editor catalog or existing sessions", async () => {
	const home = await mkdtemp(join(tmpdir(), "settings-rpc-"));
	const previous = process.env.DSH_HOME;
	process.env.DSH_HOME = home;
	const ctx = new Context();
	const adapters = new Map<string, LlmAdapter>();
	const adapterOf = (route: string) => {
		const adapter = adapters.get(route);
		assert.ok(adapter);
		return adapter;
	};
	const tools = new Set<string>();
	const llm = new LlmRuntime(ctx);
	const registerAdapter = llm.registerAdapter.bind(llm);
	llm.registerAdapter = (routes: string[], adapter: LlmAdapter) => {
		const [route] = routes;
		assert.ok(route);
		adapters.set(route, adapter);
		return registerAdapter(routes, adapter);
	};
	const connection = createFakeConnection();
	ctx.provide("connection", connection.connection);
	ctx.provide("tools", {
		register: (definition: { name: string }) => {
			tools.add(definition.name);
			return noop;
		},
	});
	const resolveDescriptor = Object.getOwnPropertyDescriptor(
		CodexAdapter.prototype,
		"resolveOwnModel",
	);
	const originalResolve =
		resolveDescriptor?.value as CodexAdapter["resolveOwnModel"];
	let unavailable = false;
	CodexAdapter.prototype.resolveOwnModel = async (provider, model) => {
		if (unavailable && model === "m2") {
			throw new Error("capabilities unavailable");
		}
		return {
			provider,
			id: model,
			name: model,
			reasoning: { efforts: [{ id: ReasoningEffortId("high"), name: "High" }] },
		};
	};
	const originalFetch = globalThis.fetch;
	const unexpectedRequests: string[] = [];
	globalThis.fetch = async (input, init) => {
		let url: string;
		if (typeof input === "string") {
			url = input;
		} else {
			url = input instanceof URL ? input.href : input.url;
		}
		const method =
			init?.method ?? (input instanceof Request ? input.method : "GET");
		if (
			method === "GET" &&
			url === "https://registry.npmjs.org/@openai%2fcodex/latest"
		) {
			return new Response(null, { status: 503 });
		}
		unexpectedRequests.push(`${method} ${url}`);
		throw new Error("Unexpected request in provider settings RPC fixture");
	};
	const runtime = ctx.plugin(plugin, {
		providers: ["codex", "grok"],
		pool: { enabled: false },
		models: {
			codex: [
				{ id: "m1", name: "Model 1", inputModalities: ["text"] },
				{ id: "m2", name: "Model 2", inputModalities: ["text"] },
			],
		},
	});
	try {
		await new Promise((resolve) => setTimeout(resolve, 50));
		if (!connection.registered()) {
			await runtime;
		}
		assert.ok(connection.registered());
		assert.deepEqual(llm.listProviders(), [
			{ id: "codex", name: "ChatGPT (Codex)" },
			{ id: "grok", name: "Grok (Subscription)" },
		]);
		await saveAccountSession("codex", "account", {
			accessToken: "token",
			refreshToken: "refresh",
			expiresAt: Date.now() + 3600_000,
			accountId: "account",
			idToken: "",
		});
		const call = (endpoint: string, payload: unknown) =>
			connection.handler(endpoint, payload, new AbortController().signal);
		assert.deepEqual(await call("codexNativeCompaction", {}), {
			ok: true,
			value: { enabled: false },
		});
		assert.deepEqual(await call("codexNativeCompaction", { enabled: true }), {
			ok: true,
			value: { enabled: true },
		});
		assert.equal(
			(
				await call("setProviderSettings", {
					provider: "codex",
					settings: {
						visibleModels: ["m1"],
						tools: { image_generate: false, web_search: false },
					},
				})
			).ok,
			true,
		);
		assert.deepEqual(
			(await adapterOf("codex").listModels("codex")).map((model) => model.id),
			["m1"],
		);
		assert.deepEqual(await call("codexNativeCompaction", {}), {
			ok: true,
			value: { enabled: true },
		});
		assert.equal(
			new ProviderSettingsStore().codexNativeCompaction(false),
			true,
		);
		assert.equal(
			(await call("codexNativeCompaction", { enabled: "no" })).ok,
			false,
		);
		assert.deepEqual(await call("codexNativeCompaction", { enabled: false }), {
			ok: true,
			value: { enabled: false },
		});
		assert.equal(
			new ProviderSettingsStore().codexNativeCompaction(true),
			false,
		);
		assert.equal(
			(await adapterOf("codex").resolveModel("codex", "m2")).id,
			"m2",
		);
		unavailable = true;
		const catalog = await call("providerSettings", {
			provider: "codex",
			force: true,
		});
		assert.ok(catalog.ok);
		assert.deepEqual(
			(catalog.value as { models: { id: string }[] }).models.map(
				(model) => model.id,
			),
			["m1", "m2"],
		);
		const rows = (
			catalog.value as {
				models: {
					id: string;
					efforts: { id: string }[];
					configured?: string;
				}[];
			}
		).models;
		assert.deepEqual(
			rows[0]?.efforts.map((effort) => effort.id),
			["high"],
		);
		assert.deepEqual(rows[1]?.efforts, []);
		assert.equal(
			(
				await call("setModelDefault", {
					provider: "codex",
					model: "m1",
					effort: "high",
				})
			).ok,
			true,
		);
		const updated = await call("providerSettings", { provider: "codex" });
		assert.ok(updated.ok);
		assert.equal(
			(updated.value as { models: { configured?: string }[] }).models[0]
				?.configured,
			"high",
		);
		assert.equal(
			(await call("providerSettings", { provider: "codex", force: "yes" })).ok,
			false,
		);
		assert.equal(
			(
				await call("setProviderSettings", {
					provider: "codex",
					settings: { contextWindows: { m1: 0 } },
				})
			).ok,
			false,
		);
		assert.equal(
			(await call("setProviderSettings", { provider: "claude", settings: {} }))
				.ok,
			false,
		);

		const names = {
			displayName: "我的 Codex",
			modelDisplayNames: { m1: "主力模型" },
			visibleModels: ["m1"],
			tools: { image_generate: false, web_search: false },
		};
		assert.equal(
			(
				await call("setProviderSettings", {
					provider: "codex",
					settings: names,
				})
			).ok,
			true,
		);
		const status = await call("status", {});
		assert.ok(status.ok);
		assert.equal(
			(status.value as { providers: { codex: { displayName?: string } } })
				.providers.codex.displayName,
			"我的 Codex",
		);
		assert.equal(
			llm.listProviders().find((provider) => provider.id === "codex")?.name,
			"我的 Codex",
		);
		assert.equal(
			(await adapterOf("codex").listModels("codex"))[0]?.name,
			"主力模型",
		);
		const fresh = await call("providerSettings", {
			provider: "codex",
			force: true,
		});
		assert.ok(fresh.ok);
		assert.equal(
			(fresh.value as { settings: { displayName: string } }).settings
				.displayName,
			"我的 Codex",
		);
		assert.equal(
			(fresh.value as { models: { name: string }[] }).models[0]?.name,
			"Model 1",
		);
		assert.equal(
			llm.listProviders().find((provider) => provider.id === "codex")?.name,
			"我的 Codex",
		);
		const renamed = await adapterOf("codex").resolveModel("codex", "m1");
		assert.equal(renamed.id, "m1");
		assert.equal(renamed.name, "主力模型");
		assert.deepEqual(
			renamed.reasoning?.efforts.map((e) => e.id),
			["high"],
		);

		const create = (at: number) => {
			const denied: string[] = [];
			const agent = {
				session: { header: { createdAt: at } },
				ctx: {
					tools: {
						restrict: ({ deny }: { deny: string[] }) => {
							denied.push(...deny);
						},
					},
				},
			};
			ctx.emit("agent/created", { agent: agent as never, source: "startup" });
			return denied;
		};
		const old = create(Date.now() - 1000);
		assert.deepEqual(old, []);
		assert.deepEqual(create(Date.now() + 1000), []);
		assert.equal(
			(
				await call("setProviderSettings", {
					provider: "grok",
					settings: {
						displayName: "MiniMax",
						tools: { image_generate: false, video_generate: false },
					},
				})
			).ok,
			true,
		);
		assert.equal(
			llm.listProviders().find((provider) => provider.id === "grok")?.name,
			"MiniMax",
		);
		assert.deepEqual(old, []);
		assert.deepEqual(create(Date.now() + 1000).sort(), [
			"image_generate",
			"video_generate",
		]);
		assert.deepEqual([...tools].sort(), [
			"image_generate",
			"video_generate",
			"x_search",
		]);
		assert.equal(
			(await call("setProviderSettings", { provider: "codex", settings: {} }))
				.ok,
			true,
		);
		assert.equal(
			llm.listProviders().find((provider) => provider.id === "codex")?.name,
			"ChatGPT (Codex)",
		);
		assert.equal((await adapterOf("codex").listModels("codex")).length, 2);
	} finally {
		try {
			await runtime.dispose();
		} finally {
			globalThis.fetch = originalFetch;
			CodexAdapter.prototype.resolveOwnModel = originalResolve;
			if (previous === undefined) {
				delete process.env.DSH_HOME;
			} else {
				process.env.DSH_HOME = previous;
			}
			await rm(home, { recursive: true, force: true });
			assert.deepEqual(
				unexpectedRequests,
				[],
				"RPC fixture must not attempt unspecified external requests",
			);
		}
	}
});

void test("Codex RPC saves live global budgets and rejects invalid values", async () => {
	const home = await mkdtemp(join(tmpdir(), "codex-budget-rpc-"));
	const previous = process.env.DSH_HOME;
	process.env.DSH_HOME = home;
	const ctx = new Context();
	const llm = new LlmRuntime(ctx);
	const adapters = new Map<string, LlmAdapter>();
	const register = llm.registerAdapter.bind(llm);
	llm.registerAdapter = (routes: string[], adapter: LlmAdapter) => {
		const [route] = routes;
		assert.ok(route);
		adapters.set(route, adapter);
		return register(routes, adapter);
	};
	const connection = createFakeConnection();
	ctx.provide("connection", connection.connection);
	ctx.provide("tools", { register: () => noop });
	const runtime = ctx.plugin(plugin, {
		providers: ["codex"],
		pool: { enabled: false },
		models: { codex: [{ id: "m", name: "Model", inputModalities: ["text"] }] },
	});
	try {
		await saveAccountSession("codex", "account", {
			accessToken: "t",
			refreshToken: "r",
			expiresAt: Date.now() + 3600000,
			accountId: "account",
		});
		await new Promise((resolve) => setTimeout(resolve, 50));
		const call = (endpoint: string, payload: unknown) =>
			connection.handler(endpoint, payload, new AbortController().signal);
		const adapter = defined(
			adapters.get("codex"),
			"adapters.get('codex') is missing",
		);
		assert.equal(
			(await adapter.resolveModel("codex", "m")).defaultMaxTokens,
			8_192,
		);
		assert.ok(
			(
				await call("setProviderSettings", {
					provider: "codex",
					settings: { contextWindow: 200000, defaultMaxTokens: 32768 },
				})
			).ok,
		);
		const resolved = await adapter.resolveModel("codex", "m");
		assert.equal(resolved.context?.contextWindow, 200000);
		assert.equal(resolved.defaultMaxTokens, 32768);
		const catalog = await call("providerSettings", { provider: "codex" });
		assert.ok(catalog.ok);
		assert.deepEqual((catalog.value as { settings: unknown }).settings, {
			contextWindow: 200000,
			defaultMaxTokens: 32768,
		});
		assert.equal(
			(
				await call("setProviderSettings", {
					provider: "codex",
					settings: { defaultMaxTokens: 0 },
				})
			).ok,
			false,
		);
		assert.equal(
			(await adapter.resolveModel("codex", "m")).defaultMaxTokens,
			32768,
		);
		assert.ok(
			(await call("setProviderSettings", { provider: "codex", settings: {} }))
				.ok,
		);
		assert.equal(
			(await adapter.resolveModel("codex", "m")).defaultMaxTokens,
			8_192,
		);
	} finally {
		await runtime.dispose();
		if (previous === undefined) {
			delete process.env.DSH_HOME;
		} else {
			process.env.DSH_HOME = previous;
		}
		await rm(home, { recursive: true, force: true });
	}
});

void test("Grok RPC exposes catalog context tiers and applies saved contextWindows overrides", async () => {
	const { catalogStore } = await import(
		"../../src/providers/base/catalog-store.js"
	);
	const home = await mkdtemp(join(tmpdir(), "grok-context-rpc-"));
	const previous = process.env.DSH_HOME;
	process.env.DSH_HOME = home;
	const ctx = new Context();
	const llm = new LlmRuntime(ctx);
	const adapters = new Map<string, LlmAdapter>();
	const register = llm.registerAdapter.bind(llm);
	llm.registerAdapter = (routes: string[], adapter: LlmAdapter) => {
		const [route] = routes;
		assert.ok(route);
		adapters.set(route, adapter);
		return register(routes, adapter);
	};
	const connection = createFakeConnection();
	ctx.provide("connection", connection.connection);
	ctx.provide("tools", { register: () => noop });
	let runtime: ReturnType<typeof ctx.plugin> | undefined;
	try {
		await saveAccountSession("grok", "grok-user", {
			accessToken: "tok",
			refreshToken: "ref",
			expiresAt: Date.now() + 3600_000,
			tokenEndpoint: "https://auth.x.ai/oauth2/token",
			account: "grok-user@example.com",
		});
		await catalogStore("grok").save({
			at: Date.now(),
			models: [
				{
					id: "grok-4.7",
					name: "Grok 4.7",
					contextWindow: 256_000,
					contextWindowOptions: [256_000, 500_000],
				},
				{ id: "grok-4.3", name: "Grok 4.3", contextWindow: 256_000 },
			],
		});
		runtime = ctx.plugin(plugin, {
			providers: ["grok"],
			pool: { enabled: false },
		});
		await new Promise((resolve) => setTimeout(resolve, 50));
		const call = (endpoint: string, payload: unknown) =>
			connection.handler(endpoint, payload, new AbortController().signal);
		const adapter = defined(
			adapters.get("grok"),
			"adapters.get('grok') is missing",
		);

		const initial = await call("providerSettings", { provider: "grok" });
		assert.ok(initial.ok);
		const rows = (
			initial.value as {
				models: {
					id: string;
					defaultContextWindow?: number;
					maxContextWindow?: number;
					contextWindowOptions?: number[];
				}[];
			}
		).models;
		const g47 = rows.find((row) => row.id === "grok-4.7");
		const g43 = rows.find((row) => row.id === "grok-4.3");
		assert.deepEqual(
			g47 && {
				default: g47.defaultContextWindow,
				max: g47.maxContextWindow,
				options: g47.contextWindowOptions,
			},
			{
				default: 256_000,
				max: 500_000,
				options: [256_000, 500_000],
			},
		);
		assert.deepEqual(
			g43 && {
				default: g43.defaultContextWindow,
				max: g43.maxContextWindow,
				options: g43.contextWindowOptions,
			},
			{
				default: 256_000,
				max: 256_000,
				options: undefined,
			},
		);
		assert.equal(
			(await adapter.resolveModel("grok", "grok-4.7")).context?.contextWindow,
			256_000,
		);

		assert.equal(
			(
				await call("setProviderSettings", {
					provider: "grok",
					settings: { contextWindows: { "grok-4.7": 500_000 } },
				})
			).ok,
			true,
		);
		assert.equal(
			(await adapter.resolveModel("grok", "grok-4.7")).context?.contextWindow,
			500_000,
		);
		assert.equal(
			(
				await call("setProviderSettings", {
					provider: "grok",
					settings: { contextWindows: { "grok-4.7": 0 } },
				})
			).ok,
			false,
		);
		assert.equal(
			(await call("setProviderSettings", { provider: "grok", settings: {} }))
				.ok,
			true,
		);
		assert.equal(
			(await adapter.resolveModel("grok", "grok-4.7")).context?.contextWindow,
			256_000,
		);
	} finally {
		await runtime?.dispose();
		if (previous === undefined) {
			delete process.env.DSH_HOME;
		} else {
			process.env.DSH_HOME = previous;
		}
		await rm(home, { recursive: true, force: true });
	}
});
