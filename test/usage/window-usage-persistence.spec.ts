import assert from "node:assert/strict";
import fs, { readdir, readFile, stat, writeFile } from "node:fs/promises";
import { syncBuiltinESMExports } from "node:module";
import { dirname, join } from "node:path";
import test, { type TestContext } from "node:test";
import { defined } from "../../src/core/defined.js";
import { parseClosed } from "../../src/usage/store/closed-lines.js";
import { parseOpenFile } from "../../src/usage/store/schema-parse.js";
import { WindowStore } from "../../src/usage/store/window-store.js";
import type { WindowUsageEntry } from "../../src/usage/windows/window-types.js";
import { noop } from "../support/noop.js";
import { usageHome } from "./usage-home.js";

const t0 = Date.UTC(2026, 0, 1, 22);
const hour = 3_600_000;
const model = "gpt-test";
const account = "fixture-account";
const provider = "codex";

class TestWindowStore extends WindowStore {
	override flush(): Promise<void> {
		return super.flush();
	}

	tickSave(t: TestContext): Promise<void> {
		t.mock.timers.tick(5_000);
		return this.queue;
	}
}

function observe(store: WindowStore, at: number, resetsAt: number): void {
	store.observe(
		provider,
		account,
		{
			supported: true,
			windows: [
				{ kind: "session", durationMs: 5 * hour, usedPercent: 10, resetsAt },
			],
		},
		at,
	);
}

function record(store: WindowStore, at: number, inputTokens: number): void {
	store.recordRequest({
		provider,
		account,
		model,
		finishedAt: at,
		chunk: { type: "usage", usage: { inputTokens, outputTokens: 0 } },
	});
}

async function failOpenRewrite(
	t: TestContext,
	path: string,
	save: () => Promise<void>,
) {
	let failed = false;
	const rename = fs.rename;
	const failing = t.mock.method(
		fs,
		"rename",
		async (...[from, to]: Parameters<typeof rename>) => {
			if (to === path) {
				failed = true;
				throw Object.assign(new Error("disk full"), { code: "ENOSPC" });
			}
			await rename(from, to);
		},
	);
	syncBuiltinESMExports();
	try {
		await save();
	} finally {
		failing.mock.restore();
		syncBuiltinESMExports();
	}
	assert.ok(failed, "the open file rewrite hit the simulated disk failure");
	assert.deepEqual(
		(await readdir(dirname(path))).filter((name) => name.includes(".tmp-")),
		[],
	);
}

async function fixture(t: TestContext) {
	const stores: WindowStore[] = [];
	const dir = await usageHome(t, async () => {
		for (const store of stores.reverse()) {
			await store.dispose();
		}
	});
	const openPath = join(dir, provider, "open.json");
	const closedPath = join(dir, provider, "closed-2026.jsonl");
	let now = t0;
	t.mock.method(Date, "now", () => now);
	t.mock.timers.enable({ apis: ["setTimeout", "setInterval"] });
	async function open(): Promise<TestWindowStore> {
		const store = new TestWindowStore({ onWarn: noop });
		stores.push(store);
		await store.ready;
		assert.ok(store.tracker, "tracking is ready");
		return store;
	}

	async function openFile() {
		const parsed = parseOpenFile(
			provider,
			JSON.parse(await readFile(openPath, "utf8")),
		);
		assert.ok(parsed);
		assert.equal(
			parsed.dropped,
			0,
			"usage file validates without dropping entries",
		);
		return parsed.file;
	}

	async function closed(): Promise<WindowUsageEntry[]> {
		const lines = parseClosed(provider, await readFile(closedPath, "utf8"));
		return lines.map((line) => {
			assert.ok(line.entry);
			return line.entry;
		});
	}
	return {
		open,
		openFile,
		closed,
		openPath,
		setNow: (at: number) => {
			now = at;
		},
	};
}

void test("a peer lock protects unsaved counts through its expiry boundary", async (t) => {
	const f = await fixture(t);
	const store = await f.open();
	observe(store, t0, t0 + 5 * hour);
	record(store, t0 + 1, 42);
	const lock = join(store.dir, "codex.lock");
	const peer = JSON.stringify({ pid: 9999, at: t0, token: "peer" });
	await writeFile(lock, peer);
	f.setNow(t0 + 10_000);
	await store.flush();
	assert.equal(await readFile(lock, "utf8"), peer);
	await assert.rejects(stat(f.openPath), { code: "ENOENT" });
	f.setNow(t0 + 10_001);
	await store.flush();
	assert.equal((await f.openFile()).entries[0]?.models[model]?.inputTokens, 42);
	await assert.rejects(stat(lock), { code: "ENOENT" });
});

void test("an open window retries a failed save without another request", async (t) => {
	const f = await fixture(t);
	const store = await f.open();
	observe(store, t0, t0 + 5 * hour);
	record(store, t0 + 1, 100);
	await store.flush();
	record(store, t0 + 2, 10);
	await failOpenRewrite(t, f.openPath, () => store.tickSave(t));
	assert.equal(
		(await f.openFile()).entries[0]?.models[model]?.inputTokens,
		100,
	);
	await store.tickSave(t);
	assert.equal(
		(await f.openFile()).entries[0]?.models[model]?.inputTokens,
		110,
	);
});

for (const bCloses of [false, true]) {
	void test(`closed window wins over a stale open copy when second process ${bCloses ? "closes it" : "still considers it open"}`, async (t) => {
		const f = await fixture(t);
		const reset = t0 + 5 * hour;
		const seed = await f.open();
		observe(seed, t0, reset);
		record(seed, t0 + 1, 100);
		await seed.dispose();
		const id = (await f.openFile()).entries[0]?.id;
		assert.ok(id);
		const a = await f.open();
		const b = await f.open();
		record(a, t0 + 2, 10);
		observe(a, reset, reset + 5 * hour);
		await failOpenRewrite(t, f.openPath, () => a.flush());
		assert.equal(
			(await f.openFile()).entries.find((entry) => entry.id === id)?.models[
				model
			]?.inputTokens,
			100,
		);
		assert.equal(
			(await f.closed()).find((entry) => entry.id === id)?.models[model]
				?.inputTokens,
			110,
		);

		record(b, t0 + 3 * hour, 20);
		if (bCloses) {
			observe(b, reset, reset + 5 * hour);
		}
		await b.flush();
		await a.flush();
		await b.flush();
		f.setNow(reset);
		const restarted = await f.open();
		const persisted = (await f.closed()).filter((entry) => entry.id === id);
		assert.equal(persisted.length, 1);
		assert.equal(persisted[0]?.models[model]?.inputTokens, 130);
		assert.equal(persisted[0]?.days?.["2026-01-01"]?.[model]?.inputTokens, 110);
		assert.equal(persisted[0]?.days?.["2026-01-02"]?.[model]?.inputTokens, 20);
		assert.ok(!(await f.openFile()).entries.some((entry) => entry.id === id));
		assert.ok(!restarted.entries(provider).some((entry) => entry.id === id));
	});
}

for (const bSavesBeforePromotion of [true, false]) {
	void test(`concurrent held deltas survive staggered promotion (B ${bSavesBeforePromotion ? "already saved" : "still dirty"})`, async (t) => {
		const f = await fixture(t);
		const reset = t0 + 5 * hour;
		const gap = reset + 5 * hour;
		const seed = await f.open();
		observe(seed, t0, reset);
		record(seed, gap + 1, 50);
		await seed.dispose();
		assert.equal(
			(await f.openFile()).accounts[0]?.series[0]?.held?.models[model]
				?.inputTokens,
			50,
		);

		f.setNow(gap + 1);
		const a = await f.open();
		const b = await f.open();
		record(a, gap + 2, 100);
		record(b, gap + 3, 200);
		await a.flush();
		if (bSavesBeforePromotion) {
			await b.flush();
		}
		const held = (await f.openFile()).accounts[0]?.series[0]?.held;
		assert.equal(
			held?.models[model]?.inputTokens,
			bSavesBeforePromotion ? 350 : 150,
		);
		assert.equal(
			held?.days?.["2026-01-02"]?.[model]?.inputTokens,
			bSavesBeforePromotion ? 350 : 150,
		);

		observe(a, gap + hour, gap + 5 * hour);
		await a.flush();
		record(b, gap + 5, 10);
		await b.flush();
		assert.equal((await f.openFile()).accounts[0]?.series[0]?.held, undefined);
		assert.equal(
			(await f.openFile()).entries.reduce(
				(sum, entry) => sum + (entry.models[model]?.inputTokens ?? 0),
				0,
			),
			360,
		);
		observe(b, gap + hour + 1, gap + 5 * hour);
		await b.flush();
		await a.flush();

		f.setNow(gap + hour + 1);
		const restarted = await f.open();
		const file = await f.openFile();
		const total = file.entries.reduce(
			(sum, entry) => sum + (entry.models[model]?.inputTokens ?? 0),
			0,
		);
		assert.equal(total, 360);
		assert.equal(
			file.entries.reduce(
				(sum, entry) =>
					sum + (entry.days?.["2026-01-02"]?.[model]?.inputTokens ?? 0),
				0,
			),
			360,
		);
		assert.equal(file.accounts[0]?.series[0]?.held, undefined);
		assert.ok(restarted.tracker);
	});
}

void test("pending counts are allocated by actual UTC request day when sorted into a reported window", async (t) => {
	const f = await fixture(t);
	const store = await f.open();
	record(store, t0 + 3 * hour, 20);
	record(store, t0 + 1, 10);
	observe(store, t0 + 3 * hour + 1, t0 + 5 * hour);
	await store.flush();
	const entries = [...(await f.openFile()).entries, ...(await f.closed())];
	const allocated = entries.find(
		(entry) => entry.window0 && entry.kind === "5h",
	);
	assert.equal(allocated?.models[model]?.inputTokens, 30);
	assert.equal(allocated?.days?.["2026-01-01"]?.[model]?.inputTokens, 10);
	assert.equal(allocated?.days?.["2026-01-02"]?.[model]?.inputTokens, 20);
	if (process.platform !== "win32") {
		assert.equal((await stat(f.openPath)).mode & 0o777, 0o600);
		assert.equal(
			(await stat(join(store.dir, provider, "closed-2026.jsonl"))).mode & 0o777,
			0o600,
		);
	}
});

void test("unflushed peer merges late delta into closed file for independently derived deterministic window id (Major #1)", async (t) => {
	const f = await fixture(t);
	const reset = t0 + 5 * hour;
	const a = await f.open();
	const b = await f.open();
	observe(a, t0, reset);
	record(a, t0 + 10, 100);
	observe(b, t0, reset);
	record(b, t0 + 20, 40);

	f.setNow(reset);
	observe(a, reset, reset + 5 * hour);
	await a.flush();
	const closedBefore = await f.closed();
	assert.equal(closedBefore.length, 1);
	const id = closedBefore[0]?.id;
	assert.equal(closedBefore[0]?.startSource, "length");
	assert.equal(closedBefore[0]?.models[model]?.inputTokens, 100);
	assert.ok(!(await f.openFile()).entries.some((entry) => entry.id === id));

	f.setNow(t0 + 30);
	await b.flush();

	const closedAfter = (await f.closed()).filter((entry) => entry.id === id);
	assert.equal(closedAfter.length, 1);
	assert.equal(closedAfter[0]?.models[model]?.inputTokens, 140);
	assert.ok(
		!(await f.openFile()).entries.some((entry) => entry.id === id),
		"must not re-write closed id into open.json",
	);
});

void test("held promotion closing before flush does not corrupt successor window with negative counts (Major #2)", async (t) => {
	const f = await fixture(t);
	const reset = t0 + 5 * hour;
	const gap = reset + 5 * hour;
	const seed = await f.open();
	observe(seed, t0, reset);
	record(seed, gap + 1, 50);
	await seed.dispose();
	assert.equal(
		(await f.openFile()).accounts[0]?.series[0]?.held?.models[model]
			?.inputTokens,
		50,
	);

	f.setNow(gap + 1);
	const a = await f.open();
	const b = await f.open();

	const e1Reset = gap + 5 * hour;
	observe(a, gap + hour, e1Reset);
	await a.flush();
	assert.equal((await f.openFile()).accounts[0]?.series[0]?.held, undefined);

	observe(b, gap + hour, e1Reset);
	record(b, gap + 2 * hour, 15);
	f.setNow(e1Reset + 10);
	observe(b, e1Reset + 10, e1Reset + 5 * hour);
	record(b, e1Reset + 20, 7);
	await b.flush();

	const openAfter = await f.openFile();
	assert.equal(openAfter.accounts[0]?.series[0]?.held, undefined);
	const e2 = openAfter.entries.find(
		(entry) => entry.resetsAt === e1Reset + 5 * hour,
	);
	assert.ok(e2, "successor window e2 survived flush without negative counts");
	assert.equal(e2.models[model]?.inputTokens, 7);

	const closedAfter = await f.closed();
	const e1Total = closedAfter
		.filter((entry) => entry.resetsAt === e1Reset)
		.reduce((sum, entry) => sum + (entry.models[model]?.inputTokens ?? 0), 0);
	assert.equal(e1Total, 65);
});

void test("consecutive clearProvider calls within the same millisecond remain monotonic (Minor #3)", async (t) => {
	const f = await fixture(t);
	const store = await f.open();
	observe(store, t0, t0 + 5 * hour);
	record(store, t0 + 1, 25);
	await store.flush();

	await store.clearProvider(provider);
	const firstClear = store.clearedAt(provider);
	assert.equal(firstClear, t0);

	await store.clearProvider(provider);
	const secondClear = store.clearedAt(provider);
	assert.ok(
		secondClear !== undefined &&
			secondClear > defined(firstClear, "firstClear is missing"),
	);
});

void test("quotaUsedPercent and quotaPeakPercent persist across open/closed files and reconcile across peers", async (t) => {
	const f = await fixture(t);
	const reset = t0 + 5 * hour;
	const a = await f.open();
	const b = await f.open();

	a.observe(
		provider,
		account,
		{
			supported: true,
			windows: [
				{
					kind: "session",
					durationMs: 5 * hour,
					usedPercent: 42,
					resetsAt: reset,
				},
			],
		},
		t0,
	);
	a.observe(
		provider,
		account,
		{
			supported: true,
			windows: [
				{
					kind: "session",
					durationMs: 5 * hour,
					usedPercent: 68,
					resetsAt: reset,
				},
			],
		},
		t0 + hour,
	);
	a.observe(
		provider,
		account,
		{
			supported: true,
			windows: [
				{
					kind: "session",
					durationMs: 5 * hour,
					usedPercent: 55,
					resetsAt: reset,
				},
			],
		},
		t0 + 2 * hour,
	);
	record(a, t0 + 10, 100);
	await a.flush();

	b.observe(
		provider,
		account,
		{
			supported: true,
			windows: [
				{
					kind: "session",
					durationMs: 5 * hour,
					usedPercent: 74,
					resetsAt: reset,
				},
			],
		},
		t0 + 3 * hour,
	);
	record(b, t0 + 20, 50);
	await b.flush();

	const openAfter = await f.openFile();
	assert.equal(openAfter.entries[0]?.quotaUsedPercent, 74);
	assert.equal(openAfter.entries[0]?.quotaPeakPercent, 74);

	a.observe(
		provider,
		account,
		{
			supported: true,
			windows: [
				{
					kind: "session",
					durationMs: 5 * hour,
					usedPercent: 60,
					resetsAt: reset,
				},
			],
		},
		t0 + 4 * hour,
	);
	await a.flush();
	const openReconciled = await f.openFile();
	assert.equal(openReconciled.entries[0]?.quotaUsedPercent, 60);
	assert.equal(openReconciled.entries[0]?.quotaPeakPercent, 74);

	f.setNow(reset);
	a.observe(
		provider,
		account,
		{
			supported: true,
			windows: [
				{
					kind: "session",
					durationMs: 5 * hour,
					usedPercent: 5,
					resetsAt: reset + 5 * hour,
				},
			],
		},
		reset,
	);
	await a.flush();

	const closedAfter = await f.closed();
	assert.equal(closedAfter.length, 1);
	assert.equal(closedAfter[0]?.quotaUsedPercent, 60);
	assert.equal(closedAfter[0]?.quotaPeakPercent, 74);

	const nextOpen = await f.openFile();
	assert.equal(nextOpen.entries[0]?.quotaUsedPercent, 5);
	assert.equal(nextOpen.entries[0]?.quotaPeakPercent, 5);
});

void test("sanitizeEntry remains backwards-compatible without quota % and rejects out-of-range percentages", async () => {
	const { sanitizeEntry } = await import(
		"../../src/usage/store/schema-sanitize.js"
	);
	const base = {
		v: 1,
		id: "legacy-1",
		provider: "codex",
		account: "acct",
		kind: "5h",
		startSource: "nominal",
		status: "closed",
		countedFrom: t0,
		models: {
			"gpt-5.4": {
				inputTokens: 10,
				outputTokens: 2,
				cacheReadTokens: 0,
				cacheWriteTokens: 0,
				reasoningTokens: 0,
			},
		},
	};
	const legacy = sanitizeEntry("codex", base);
	assert.ok(legacy);
	assert.equal(legacy.quotaUsedPercent, undefined);
	assert.equal(legacy.quotaPeakPercent, undefined);

	const valid = sanitizeEntry("codex", {
		...base,
		quotaUsedPercent: 48.5,
		quotaPeakPercent: 91,
		quotaObservedAt: t0 + 1000,
	});
	assert.ok(valid);
	assert.equal(valid.quotaUsedPercent, 48.5);
	assert.equal(valid.quotaPeakPercent, 91);

	assert.equal(
		sanitizeEntry("codex", { ...base, quotaUsedPercent: -1 }),
		undefined,
	);
	assert.equal(
		sanitizeEntry("codex", { ...base, quotaPeakPercent: 101 }),
		undefined,
	);
	assert.equal(
		sanitizeEntry("codex", { ...base, quotaUsedPercent: Number.NaN }),
		undefined,
	);
});
