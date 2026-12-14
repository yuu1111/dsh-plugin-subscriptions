import assert from "node:assert/strict";
import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { test } from "node:test";
import { Context } from "@deepseek-ai/cordis";
import { LlmRuntime } from "@deepseek-ai/dsh-llm";
import { saveAccountSession } from "../../src/auth/store.js";
import * as plugin from "../../src/index.js";
import { AccountCatalogSet } from "../../src/providers/base/account-catalogs.js";
import { ModelCatalogCache } from "../../src/providers/base/catalog-cache.js";
import { startCatalogRefresh } from "../../src/providers/base/catalog-refresh.js";
import { catalogStore } from "../../src/providers/base/catalog-store.js";
import { adapterDefaults } from "../support/adapter.js";
import { createFakeConnection } from "../support/fake-connection.js";
import { noop, noopAsync } from "../support/noop.js";
import { requestUrl } from "../support/request-info.js";

const settle = () => new Promise((resolve) => setImmediate(resolve));
const oneHour = 3_600_000;
const now = 1_800_000_000_000;

/**
 * `Date` と `setTimeout` を偽のタイマーに置き換えたまま、libuv による実際のファイル I/O
 * （認証情報やカタログの保存）に依存する条件を待つ
 *
 * 負荷の高い CI では、固定回数の `setImmediate` が 2 ミリ秒未満で終わり、I/O の完了が間に合わないことがあるため、単調時計で測った実経過時間で待機の上限を決める
 */
async function waitUntil(
	predicate: () => boolean,
	maxWaitMs = 5_000,
): Promise<void> {
	const deadline = performance.now() + maxWaitMs;
	while (!predicate() && performance.now() < deadline) {
		await settle();
	}
}

function saved(ageMs: number) {
	const models = [{ id: "cached", name: "Cached" }];
	return new ModelCatalogCache(
		{
			load: async () => ({ at: now - ageMs, models }),
			save: noopAsync,
			clear: noopAsync,
		},
		noop,
	);
}

void test("opening and resolving stale cached models does not trigger automatic discovery", async () => {
	const models = [{ id: "cached", name: "Cached" }];
	const cache = new ModelCatalogCache(
		{
			load: async () => ({ at: 1, models }),
			save: noopAsync,
			clear: noopAsync,
		},
		noop,
	);
	let requests = 0;
	const fetcher = async () => {
		requests++;
		return models;
	};
	for (let i = 0; i < 20; i++) {
		assert.deepEqual(await cache.get(fetcher, true), models);
		assert.deepEqual(await cache.resolve(fetcher), models);
	}
	assert.equal(
		requests,
		0,
		"menu and capability reads must not start a refresh between scheduled runs",
	);
});

void test("startup skips a catalog younger than five minutes, then refreshes after one hour", async (t) => {
	t.mock.timers.enable({ apis: ["Date", "setTimeout"], now });
	const cache = saved(5 * 60_000 - 1);
	let requests = 0;
	const fetcher = async () => {
		requests++;
		return [{ id: "new", name: "New" }];
	};
	const stop = startCatalogRefresh(
		() => cache.get(fetcher, false),
		() => assert.fail("unexpected catalog refresh failure"),
	);
	try {
		await settle();
		assert.equal(requests, 0);
		t.mock.timers.tick(59 * 60_000);
		for (let i = 0; i < 20; i++) {
			await cache.get(fetcher, true);
		}
		assert.equal(requests, 0);
		t.mock.timers.tick(60_000);
		await settle();
		assert.equal(requests, 1);
		assert.equal((await cache.resolve(fetcher))?.[0]?.id, "new");
	} finally {
		stop();
	}
});

void test("stale startup refreshes immediately and disposal stops future network work", async (t) => {
	t.mock.timers.enable({ apis: ["Date", "setTimeout"], now });
	const cache = saved(5 * 60_000);
	let requests = 0;
	let signal!: AbortSignal;
	const stop = startCatalogRefresh(
		async (next) => {
			signal = next;
			return cache.get(async () => {
				requests++;
				return [{ id: "fresh", name: "Fresh" }];
			}, false);
		},
		() => assert.fail("unexpected catalog refresh failure"),
	);
	await settle();
	assert.equal(requests, 1);
	stop();
	assert.equal(signal.aborted, true);
	t.mock.timers.tick(2 * oneHour);
	await settle();
	assert.equal(requests, 1);
});

void test("failed background refresh preserves cached selection and waits an hour before retrying", async (t) => {
	t.mock.timers.enable({ apis: ["Date", "setTimeout"], now });
	const cache = saved(6 * 60_000);
	let requests = 0;
	const onError = t.mock.fn();
	const offline = new Error("offline");
	const fetcher = async () => {
		requests++;
		throw offline;
	};
	const stop = startCatalogRefresh(() => cache.get(fetcher, false), onError);
	try {
		await settle();
		assert.equal(requests, 1);
		assert.equal(onError.mock.callCount(), 1);
		t.mock.timers.tick(oneHour - 1);
		for (let i = 0; i < 20; i++) {
			assert.equal((await cache.resolve(fetcher))?.[0]?.id, "cached");
		}
		assert.equal(requests, 1);
		t.mock.timers.tick(1);
		await settle();
		assert.equal(requests, 2);
		assert.equal(onError.mock.callCount(), 2);
		assert.equal((await cache.get(fetcher, true))[0]?.id, "cached");
		cache.invalidate();
		await cache.get(async () => {
			requests++;
			return [{ id: "manual", name: "Manual" }];
		}, false);
		assert.equal(
			requests,
			3,
			"manual refresh is immediate instead of waiting for the timer",
		);
	} finally {
		stop();
	}
});

void test("slow refresh runs never overlap and the next interval starts after completion", async (t) => {
	t.mock.timers.enable({ apis: ["Date", "setTimeout"], now });
	let release!: () => void;
	const gate = new Promise<void>((resolve) => {
		release = resolve;
	});
	let runs = 0;
	const stop = startCatalogRefresh(
		async () => {
			runs++;
			await gate;
		},
		() => assert.fail("unexpected catalog refresh failure"),
	);
	try {
		t.mock.timers.tick(2 * oneHour);
		await settle();
		assert.equal(runs, 1);
		release();
		await settle();
		t.mock.timers.tick(oneHour - 1);
		await settle();
		assert.equal(runs, 1);
		t.mock.timers.tick(1);
		await settle();
		assert.equal(runs, 2);
	} finally {
		release();
		stop();
	}
});

void test("registered plugin refreshes at startup and hourly, while menus and disposal add no requests", async (t) => {
	t.mock.timers.enable({ apis: ["Date", "setTimeout"], now });
	const home = await mkdtemp(join(tmpdir(), "hourly-catalog-"));
	const previous = process.env.DSH_HOME;
	process.env.DSH_HOME = home;
	const originalFetch = globalThis.fetch;
	let requests = 0;
	globalThis.fetch = (async (input: RequestInfo | URL) => {
		if (!requestUrl(input).includes("/codex/models")) {
			throw new Error(`Unexpected outbound request: ${requestUrl(input)}`);
		}
		requests++;
		return new Response(
			JSON.stringify({
				models: [
					{ slug: "cached", display_name: "Refreshed", context_window: 1000 },
				],
			}),
		);
	}) as typeof globalThis.fetch;
	const ctx = new Context();
	const llm = new LlmRuntime(ctx);
	const connection = createFakeConnection();
	ctx.provide("connection", connection.connection);
	let runtime: ReturnType<Context["plugin"]> | undefined;
	try {
		await saveAccountSession("codex", "c", {
			accessToken: "c",
			refreshToken: "c",
			expiresAt: now + 86_400_000,
			accountId: "c",
		});
		await catalogStore("codex").save({
			at: now - 360_000,
			models: [{ id: "cached", name: "Cached", contextWindow: 1000 }],
		});
		runtime = ctx.plugin(plugin, { providers: ["codex"] });
		await waitUntil(() => requests >= 1);
		assert.equal(
			requests,
			1,
			"plugin startup must schedule discovery without opening a menu",
		);
		for (let i = 0; i < 30; i++) {
			await settle();
		}
		t.mock.timers.tick(6 * 60_000);
		for (let i = 0; i < 10; i++) {
			assert.equal((await llm.listModels("codex"))[0]?.id, "cached");
			await llm.resolveModelInfo("codex", "cached");
		}
		assert.equal(requests, 1, "six-minute-old cached menu reads do not fetch");
		t.mock.timers.tick(54 * 60_000);
		await waitUntil(() => requests >= 2, 5_000);
		for (let extra = 0; extra < 10 && requests < 2; extra++) {
			t.mock.timers.tick(60_000);
			await waitUntil(() => requests >= 2, 500);
		}
		assert.equal(
			requests,
			2,
			"the hourly job must actually be registered by the plugin",
		);
		await runtime.dispose();
		t.mock.timers.tick(oneHour);
		await settle();
		assert.equal(requests, 2);
	} finally {
		await runtime?.dispose();
		globalThis.fetch = originalFetch;
		if (previous === undefined) {
			delete process.env.DSH_HOME;
		} else {
			process.env.DSH_HOME = previous;
		}
		await rm(home, { recursive: true, force: true });
	}
});

void test("background discovery notifies on the first catalog and subsequent changes, but not identical snapshots", async (t) => {
	t.mock.timers.enable({ apis: ["Date", "setTimeout"], now });
	let notifications = 0;
	const catalogs = new AccountCatalogSet({
		...adapterDefaults,
		defaultAccount: async () => "default",
		onCatalogChanged: () => {
			notifications++;
		},
	});
	const cache = await catalogs.catalogFor(undefined);
	let requests = 0;
	const stop = startCatalogRefresh(
		() =>
			cache.get(async () => {
				requests++;
				return requests < 3
					? [{ id: "first", name: "First" }]
					: [{ id: "second", name: "Second" }];
			}, false),
		() => assert.fail("unexpected catalog refresh failure"),
	);
	try {
		await settle();
		assert.equal(
			notifications,
			1,
			"a previously empty picker must learn about the first successful catalog",
		);
		t.mock.timers.tick(oneHour);
		await settle();
		assert.equal(requests, 2);
		assert.equal(
			notifications,
			1,
			"timestamp-only refreshes need no picker invalidation",
		);
		t.mock.timers.tick(oneHour);
		await settle();
		assert.equal(notifications, 2);
	} finally {
		stop();
	}
});
