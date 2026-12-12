import assert from "node:assert/strict";
import {
	mkdirSync,
	mkdtempSync,
	readFileSync,
	rmdirSync,
	rmSync,
	statSync,
	writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { type TestContext, test } from "node:test";
import { ReasoningEffortId } from "@deepseek-ai/dsh-llm";

import {
	effortDisplayName,
	mergeReasoning,
} from "../../src/providers/base/models.js";

async function fresh(t: TestContext, contents?: string) {
	const prior = process.env.DSH_HOME;
	const home = mkdtempSync(join(tmpdir(), "model-defaults-test-"));
	process.env.DSH_HOME = home;
	t.after(() => {
		if (prior === undefined) {
			delete process.env.DSH_HOME;
		} else {
			process.env.DSH_HOME = prior;
		}
		rmSync(home, { recursive: true, force: true });
	});
	const dir = join(home, "plugins", "subscriptions");
	const path = join(dir, "model-defaults.json");
	if (contents !== undefined) {
		mkdirSync(dir, { recursive: true });
		writeFileSync(path, contents);
	}
	const url = new URL("../../src/settings/model-defaults.ts", import.meta.url);
	url.searchParams.set("home", home);
	const store: typeof import("../../src/settings/model-defaults.js") =
		await import(url.href);
	const warning = await store.loadModelDefaults();
	return { ...store, path, warning };
}

void test("an absent file reads as empty: no model has a configured default", async (t) => {
	const { defaultEffortOf } = await fresh(t);
	assert.equal(defaultEffortOf("claude", "claude-sonnet-5"), undefined);
});

void test("setDefaultEffort persists the override and serves it from memory", async (t) => {
	const { defaultEffortOf, setDefaultEffort, path } = await fresh(t);
	await setDefaultEffort("claude", "claude-sonnet-5", "high");
	assert.equal(defaultEffortOf("claude", "claude-sonnet-5"), "high");
	assert.equal(defaultEffortOf("codex", "gpt-5.6-sol"), undefined);

	assert.ok(statSync(path).isFile(), "the file exists after a write");
	assert.equal(
		JSON.parse(readFileSync(path, "utf8")).claude["claude-sonnet-5"],
		"high",
	);
	if (process.platform !== "win32") {
		assert.equal(statSync(path).mode & 0o777, 0o600);
	}
});

void test("clearing the last override drops the provider section", async (t) => {
	const { defaultEffortOf, setDefaultEffort, path } = await fresh(t);
	await setDefaultEffort("grok", "grok-4", "medium");
	await setDefaultEffort("grok", "grok-4", undefined);
	assert.equal(defaultEffortOf("grok", "grok-4"), undefined);
	assert.deepEqual(JSON.parse(readFileSync(path, "utf8")), {});
});

void test("a malformed file reads as empty and is rewritten by the next save", async (t) => {
	const { defaultEffortOf, setDefaultEffort, warning } = await fresh(
		t,
		"{ not json",
	);
	assert.match(String(warning), /not valid JSON/);
	assert.equal(defaultEffortOf("claude", "claude-sonnet-5"), undefined);
	await setDefaultEffort("claude", "claude-sonnet-5", "max");
	assert.equal(defaultEffortOf("claude", "claude-sonnet-5"), "max");
});

void test("a malformed entry is skipped, the rest of its section survives", async (t) => {
	const { defaultEffortOf, warning } = await fresh(
		t,
		JSON.stringify({
			claude: { "claude-sonnet-5": "high", broken: 42 },
			codex: { "gpt-5.6-sol": "low" },
			unknown: { x: "y" },
		}),
	);
	assert.equal(defaultEffortOf("claude", "claude-sonnet-5"), "high");
	assert.equal(defaultEffortOf("codex", "gpt-5.6-sol"), "low");
	assert.match(String(warning), /malformed/);
	assert.match(String(warning), /broken/);
	assert.equal(defaultEffortOf("claude", "broken"), undefined);
});

void test("effortDisplayName spells xhigh out", () => {
	assert.equal(effortDisplayName("xhigh"), "Extra High");
	assert.equal(effortDisplayName("low"), "Low");
});

void test("mergeReasoning: a configured default wins over the advertised one", () => {
	const base = {
		efforts: [
			{ id: ReasoningEffortId("low"), name: "Low" },
			{ id: ReasoningEffortId("high"), name: "High" },
		],
		defaultEffort: ReasoningEffortId("low"),
	};
	const merged = mergeReasoning("high", base);
	assert.equal(merged?.defaultEffort, "high");
	assert.deepEqual(
		merged?.efforts.map((effort) => effort.id),
		["low", "high"],
	);
});

void test("mergeReasoning: a configured default outside a discovered set is dropped", () => {
	const base = {
		efforts: [
			{ id: ReasoningEffortId("low"), name: "Low" },
			{ id: ReasoningEffortId("high"), name: "High" },
		],
		defaultEffort: ReasoningEffortId("low"),
	};
	const merged = mergeReasoning("max", base);
	assert.deepEqual(
		merged?.efforts.map((effort) => effort.id),
		["low", "high"],
	);
	assert.equal(
		merged?.defaultEffort,
		"low",
		"falls back to the advertised default",
	);
});

void test("mergeReasoning: an extendable base accepts a configured level it omits", () => {
	const base = {
		efforts: [
			{ id: ReasoningEffortId("low"), name: "Low" },
			{ id: ReasoningEffortId("high"), name: "High" },
		],
	};
	const merged = mergeReasoning("max", base, { extendable: true });
	assert.equal(merged?.defaultEffort, "max");
	assert.deepEqual(
		merged?.efforts.map((effort) => effort.id),
		["low", "high", "max"],
	);
	assert.equal(merged?.efforts[2]?.name, "Max");
});

void test("mergeReasoning: a configured default that the set already lists becomes the default", () => {
	const base = {
		efforts: [
			{ id: ReasoningEffortId("low"), name: "Low" },
			{ id: ReasoningEffortId("high"), name: "High" },
		],
		defaultEffort: ReasoningEffortId("low"),
	};
	assert.equal(mergeReasoning("high", base)?.defaultEffort, "high");
});

void test("mergeReasoning: no configured default returns the advertised block (fresh copy)", () => {
	const base = {
		efforts: [{ id: ReasoningEffortId("low"), name: "Low" }],
		defaultEffort: ReasoningEffortId("low"),
	};
	const merged = mergeReasoning(undefined, base);
	assert.deepEqual(merged, base);
	assert.notEqual(
		merged,
		base,
		"returns a detached block, not the caller object",
	);
});

void test("mergeReasoning: without a base, a configured default claims no capability", () => {
	assert.equal(mergeReasoning("high", undefined), undefined);
	const extended = mergeReasoning("high", undefined, { extendable: true });
	assert.equal(extended?.defaultEffort, "high");
	assert.deepEqual(
		extended?.efforts.map((effort) => effort.id),
		["high"],
	);
});

void test("mergeReasoning: nothing configured, nothing discovered, nothing returned", () => {
	assert.equal(mergeReasoning(undefined, undefined), undefined);
});

void test("a model named after an Object.prototype member has no configured default", async (t) => {
	const { defaultEffortOf, setDefaultEffort } = await fresh(t);
	await setDefaultEffort("codex", "gpt-5.6-sol", "high");
	for (const inherited of [
		"toString",
		"valueOf",
		"hasOwnProperty",
		"constructor",
	]) {
		assert.equal(
			defaultEffortOf("codex", inherited),
			undefined,
			`${inherited} must not resolve`,
		);
		assert.doesNotThrow(() =>
			mergeReasoning(defaultEffortOf("codex", inherited), {
				efforts: [{ id: ReasoningEffortId("low"), name: "Low" }],
			}),
		);
	}
	assert.equal(
		defaultEffortOf("codex", "gpt-5.6-sol"),
		"high",
		"real overrides still resolve",
	);
});

void test("mergeReasoning keeps defaultEffort ∈ efforts through the pool intersection", () => {
	const intersect = (
		members: readonly ReturnType<typeof mergeReasoning>[],
	): ReturnType<typeof mergeReasoning> => {
		const [first, ...rest] = members;
		if (first === undefined) {
			return undefined;
		}
		const efforts = first.efforts.filter((effort) =>
			rest.every(
				(other) =>
					other?.efforts.some((entry) => entry.id === effort.id) === true,
			),
		);
		if (efforts.length === 0) {
			return undefined;
		}
		const keep =
			first.defaultEffort !== undefined &&
			efforts.some((effort) => effort.id === first.defaultEffort);
		return { efforts, ...(keep ? { defaultEffort: first.defaultEffort } : {}) };
	};
	const levels = (ids: string[]) => ({
		efforts: ids.map((id) => ({ id: ReasoningEffortId(id), name: id })),
	});
	const legal = (block: ReturnType<typeof mergeReasoning>): boolean =>
		block === undefined ||
		block.defaultEffort === undefined ||
		block.efforts.some((effort) => effort.id === block.defaultEffort);

	for (const configured of [undefined, "ultra", "low", "nonexistent"]) {
		for (const first of [["low", "high", "ultra"], ["low", "high"], ["x"]]) {
			for (const second of [
				["low", "high", "ultra"],
				["low", "medium"],
				["x"],
			]) {
				const a = mergeReasoning(configured, levels(first));
				const b = mergeReasoning(configured, levels(second));
				for (const [label, block] of [
					["a", a],
					["b", b],
					["pool", intersect([a, b])],
					["rev", intersect([b, a])],
				] as const) {
					assert.ok(
						legal(block),
						`${label}: configured=${String(configured)} ${first.join("/")} vs ${second.join("/")}`,
					);
				}
			}
		}
	}
});

void test("a hostile file cannot pollute Object.prototype or smuggle in a provider", async (t) => {
	const { defaultEffortOf, setDefaultEffort, path } = await fresh(
		t,
		'{"__proto__":{"polluted":"yes"},"evil":{"x":"high"},"codex":{"__proto__":"high","real-model":"low"}}',
	);
	assert.equal("polluted" in {}, false, "Object.prototype is untouched");
	assert.equal(defaultEffortOf("codex", "__proto__"), undefined);
	assert.equal(defaultEffortOf("codex", "real-model"), "low");
	await setDefaultEffort("codex", "missing", undefined);
	assert.deepEqual(
		JSON.parse(readFileSync(path, "utf8")),
		{ codex: { "real-model": "low" } },
		"unknown providers and inherited keys are dropped, real entries survive",
	);
});

void test("overlapping saves do not lose either update", async (t) => {
	const { defaultEffortOf, setDefaultEffort, path } = await fresh(t);
	await Promise.all([
		setDefaultEffort("codex", "model-a", "high"),
		setDefaultEffort("codex", "model-b", "low"),
		setDefaultEffort("claude", "model-c", "max"),
	]);
	assert.equal(defaultEffortOf("codex", "model-a"), "high");
	assert.equal(defaultEffortOf("codex", "model-b"), "low");
	assert.equal(defaultEffortOf("claude", "model-c"), "max");
	assert.deepEqual(JSON.parse(readFileSync(path, "utf8")), {
		codex: { "model-a": "high", "model-b": "low" },
		claude: { "model-c": "max" },
	});
});

void test("a failed save propagates and does not wedge later saves", async (t) => {
	const { defaultEffortOf, setDefaultEffort, path } = await fresh(t);
	mkdirSync(path, { recursive: true });
	await assert.rejects(() => setDefaultEffort("codex", "x", "high"), {
		syscall: "rename",
	});
	assert.equal(defaultEffortOf("codex", "x"), undefined);
	rmdirSync(path);
	await setDefaultEffort("codex", "model-a", "high");
	assert.equal(defaultEffortOf("codex", "model-a"), "high");
	assert.deepEqual(JSON.parse(readFileSync(path, "utf8")), {
		codex: { "model-a": "high" },
	});
});
