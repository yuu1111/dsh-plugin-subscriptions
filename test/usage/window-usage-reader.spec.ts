import assert from "node:assert/strict";
import fs, { writeFile } from "node:fs/promises";
import { syncBuiltinESMExports } from "node:module";
import { join } from "node:path";
import test, { type TestContext } from "node:test";
import { UsageService } from "../../src/usage/service.js";
import { WindowStore } from "../../src/usage/store/window-store.js";
import {
	PreTracking,
	type PreTrackingStatus,
} from "../../src/usage/tracking/pre-tracking.js";
import {
	createUsageHistoryController,
	UsageQueryRejected,
} from "../../src/usage/usage-rpc.js";
import type { WindowUsageEntry } from "../../src/usage/windows/window-types.js";
import { buildUsageView } from "../../src/usage/windows/window-view.js";
import { noop } from "../support/noop.js";
import { usageHome } from "./usage-home.js";

const started = Date.UTC(2026, 10, 20, 19);
const reset = Date.UTC(2026, 10, 21, 0);
const tokens = (inputTokens: number) => ({
	inputTokens,
	outputTokens: 0,
	cacheReadTokens: 0,
	cacheWriteTokens: 0,
	reasoningTokens: 0,
});
const row = (
	id: string,
	change: Partial<WindowUsageEntry> = {},
): WindowUsageEntry => ({
	v: 1,
	id,
	provider: "codex",
	account: "fixture",
	kind: "5h",
	status: "open",
	startSource: "nominal",
	startsAt: started,
	countedFrom: started,
	resetsAt: reset,
	models: { "fixture-model": tokens(5) },
	...change,
});
const makeView = (entries: WindowUsageEntry[]) => ({
	provider: "codex" as const,
	account: "fixture",
	observed: [],
	entries,
	trackingStartedAt: started,
	preTracking: { state: "not-computed" as const },
});

async function reader(
	t: TestContext,
	entries: WindowStore["entries"],
	status?: () => Promise<PreTrackingStatus>,
) {
	t.mock.timers.enable({ apis: ["Date"], now: started });
	const dir = await usageHome(t, async () => {
		service.dispose();
		await store.dispose();
	});
	const store = new WindowStore({ onWarn: noop });
	await store.ready;
	t.mock.method(store, "entries", entries);
	const preTracking = new PreTracking({
		trackingStartedAt: async () => store.trackingStartedAt,
		onWarn: noop,
	});
	if (status) {
		t.mock.method(preTracking, "status", status);
	}
	const service = new UsageService({ store, preTracking });
	return { dir, service };
}

void test("retry transparently leaves pending after first quota snapshot, without accepting arbitrary kinds or scopes", async (t) => {
	let entries = [
		row("pending", { kind: "pending", window0: "tracking-start" }),
	];
	const { service } = await reader(t, () => entries);
	const controller = createUsageHistoryController(service, async () => [
		{ key: "fixture" },
	]);
	const payload = {
		provider: "codex" as const,
		account: "fixture",
		kind: "pending" as const,
	};
	assert.equal(
		(await controller.accountUsage(payload)).view.selected?.kind,
		"pending",
	);
	entries = [row("classified")];
	const view = (await controller.accountUsage({ ...payload, at: started - 1 }))
		.view;
	assert.deepEqual(view.selected, { kind: "5h" });
	assert.deepEqual(view.window?.entryIds, ["classified"]);
	await assert.rejects(
		controller.accountUsage({ ...payload, kind: "monthly" }),
		UsageQueryRejected,
	);
	await assert.rejects(
		controller.accountUsage({ ...payload, kind: "5h", scope: "not-reported" }),
		UsageQueryRejected,
	);
	await assert.rejects(
		controller.accountUsage({ ...payload, scope: "invalid" }),
		UsageQueryRejected,
	);
});

void test("another process clear marker invalidates previously shown provider totals and local memory rows before purge", async (t) => {
	let reads = 0;
	const { dir, service } = await reader(
		t,
		() => [row("old")],
		async () => {
			reads++;
			return {
				state: "stored",
				total: {
					v: 2,
					trackingStartedAt: started,
					days: { "2026-11-20": { history: tokens(13) } },
					models: { history: tokens(13) },
				},
			};
		},
	);
	const controller = createUsageHistoryController(service, async () => []);
	const query = { provider: "codex" as const, account: "fixture" };
	const prior = await controller.accountUsage(query);
	assert.equal(prior.view.providerTotal.state, "stored");
	assert.equal(prior.view.window?.models["fixture-model"]?.inputTokens, 5);
	const repeated = await controller.accountUsage(query);
	assert.equal(repeated.stored.earlierHistory, true);
	assert.equal(reads, 1, "pre-clear provider total was reused");
	const cutoff = started + 200;
	await writeFile(
		join(dir, "meta.json"),
		JSON.stringify({
			v: 1,
			trackingStartedAt: started,
			clearedAt: { codex: cutoff },
		}),
	);
	const { view, accounts, stored } = await controller.accountUsage(query);
	assert.deepEqual(view.providerTotal, { state: "cleared" });
	assert.equal(view.clearedAt, cutoff);
	assert.equal(view.window, undefined);
	assert.equal(view.empty, "cleared");
	assert.deepEqual(accounts, []);
	assert.deepEqual(stored, {
		accounts: 0,
		earlierHistory: false,
	});
});

void test("selected window merges day buckets by model, excluding repeated IDs and overlapping kinds", () => {
	const a = row("first", {
		days: { "2026-11-20": { "fixture-model": tokens(5) } },
	});
	const stale = row("second", {
		models: { "fixture-model": tokens(999) },
		days: { "2026-11-20": { "fixture-model": tokens(999) } },
	});
	const b = row("second", {
		status: "closed",
		models: { "fixture-model": tokens(3) },
		days: { "2026-11-21": { "fixture-model": tokens(3) } },
	});
	const weekly = row("parallel", {
		kind: "weekly",
		days: { "2026-11-20": { "fixture-model": tokens(5) } },
	});
	const legacy = row("legacy", { models: { "fixture-model": tokens(2) } });
	const { window } = buildUsageView(makeView([a, stale, b, weekly, legacy]), {
		kind: "5h",
	});
	assert.equal(window?.models["fixture-model"]?.inputTokens, 10);
	assert.deepEqual(
		Object.fromEntries(
			Object.entries(window?.days ?? {}).map(([day, models]) => [
				day,
				models["fixture-model"]?.inputTokens,
			]),
		),
		{
			"2026-11-20": 5,
			"2026-11-21": 3,
		},
	);
});

void test("accountUsage uses single snapshot load and falls back to default account when a removed account disappears", async (t) => {
	let entries = [row("active", { account: "logged-in" })];
	const { dir, service } = await reader(t, () => entries);
	const readdir = t.mock.method(fs, "readdir");
	syncBuiltinESMExports();
	t.after(() => {
		readdir.mock.restore();
		syncBuiltinESMExports();
	});
	const load = service.snapshot.bind(service);
	const snapshots = t.mock.method(
		service,
		"snapshot",
		async (provider: Parameters<typeof load>[0]) => {
			const current = await load(provider);
			entries = [];
			return current;
		},
	);
	const controller = createUsageHistoryController(service, async () => [
		{ key: "logged-in", label: "in@example.com" },
	]);
	const res = await controller.accountUsage({
		provider: "codex",
		account: "removed-after-clear",
	});
	assert.equal(
		readdir.mock.calls.filter(
			({ arguments: [path] }) => path === join(dir, "codex"),
		).length,
		1,
		"a snapshot must scan the requested provider directory only once",
	);
	assert.equal(
		snapshots.mock.callCount(),
		1,
		"accountUsage must load provider data only once per request",
	);
	assert.equal(
		res.account,
		"logged-in",
		"removed account falls back to default logged-in account",
	);
	assert.equal(res.view.account, "logged-in");
	assert.deepEqual(res.view.window?.entryIds, ["active"]);
});

void test("a newly computed before-tracking total appears without a restart", async (t) => {
	let total: PreTrackingStatus = { state: "not-computed" };
	const { service } = await reader(
		t,
		() => [],
		async () => total,
	);

	assert.equal((await service.snapshot("codex")).total.state, "not-computed");
	total = {
		state: "stored",
		total: {
			v: 2,
			trackingStartedAt: started,
			days: { "2026-11-20": { history: tokens(13) } },
			models: { history: tokens(13) },
		},
	};
	const upgraded = await service.snapshot("codex");
	assert.equal(upgraded.total.state, "stored");
	if (upgraded.total.state !== "stored") {
		return;
	}
	assert.equal(upgraded.total.total.v, 2);
	assert.deepEqual(upgraded.total.total.days, {
		"2026-11-20": { history: tokens(13) },
	});
});
