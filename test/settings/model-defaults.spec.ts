import assert from "node:assert/strict";
import {
	mkdtempSync,
	readFileSync,
	rmSync,
	statSync,
	writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { test } from "node:test";
import { ReasoningEffortId } from "@deepseek-ai/dsh-llm";

const HOME = mkdtempSync(join(tmpdir(), "model-defaults-test-"));

const {
	defaultEffortOf,
	loadModelDefaults,
	modelDefaultsFilePath,
	modelDefaultsLoadError,
	modelDefaultsSnapshot,
	resetModelDefaultsForTests,
	setDefaultEffort,
} = await import("../../src/settings/model-defaults.js");
const { effortDisplayName, mergeReasoning } = await import(
	"../../src/providers/base/models.js"
);

/**
 * Wipe the module state and the file, with DSH_HOME pointed at this spec's
 * own temp home for the duration of the call.
 *
 * The override has to be per call, not a top-level assignment: every spec in
 * the aggregate run shares one process, and ESM evaluates all top-level bodies
 * before any test callback, so the last importer's home would win for
 * everyone. This suite used to write into another spec's home that way, and
 * only passed because the leftover keys happened not to collide.
 */
async function fresh(): Promise<void> {
	process.env.DSH_HOME = HOME;
	assert.ok(
		modelDefaultsFilePath().startsWith(HOME),
		"the store resolves inside this spec's temp home",
	);
	await resetModelDefaultsForTests();
	rmSync(modelDefaultsFilePath(), { force: true });
	await loadModelDefaults();
}

/**
 * The snapshot as plain data. Sections are deliberately prototype-less, so a
 * model id like `toString` cannot resolve to an inherited function; that shows
 * up as a difference under deepStrictEqual against a literal, so compare the
 * structure through JSON and assert the missing prototype on its own.
 */
function plainSnapshot(): unknown {
	return JSON.parse(JSON.stringify(modelDefaultsSnapshot()));
}

void test("an absent file reads as empty: no model has a configured default", async () => {
	await fresh();
	assert.equal(defaultEffortOf("claude", "claude-sonnet-5"), undefined);
	assert.deepEqual(plainSnapshot(), {});
});

void test("setDefaultEffort persists the override and serves it from memory", async () => {
	await fresh();
	await setDefaultEffort("claude", "claude-sonnet-5", "high");
	assert.equal(defaultEffortOf("claude", "claude-sonnet-5"), "high");
	assert.equal(defaultEffortOf("codex", "gpt-5.6-sol"), undefined);
	assert.deepEqual(plainSnapshot(), { claude: { "claude-sonnet-5": "high" } });
	assert.equal(
		Object.getPrototypeOf(modelDefaultsSnapshot().claude),
		null,
		"sections are prototype-less so a model id cannot inherit from Object.prototype",
	);
	const path = modelDefaultsFilePath();
	assert.ok(statSync(path).isFile(), "the file exists after a write");
	assert.equal(
		JSON.parse(readFileSync(path, "utf8")).claude["claude-sonnet-5"],
		"high",
	);
	if (process.platform !== "win32") {
		assert.equal(statSync(path).mode & 0o777, 0o600);
	}
});

void test("clearing the last override drops the provider section", async () => {
	await fresh();
	await setDefaultEffort("grok", "grok-4", "medium");
	await setDefaultEffort("grok", "grok-4", undefined);
	assert.equal(defaultEffortOf("grok", "grok-4"), undefined);
	assert.deepEqual(plainSnapshot(), {});
	assert.deepEqual(
		JSON.parse(readFileSync(modelDefaultsFilePath(), "utf8")),
		{},
	);
});

void test("a malformed file reads as empty and is rewritten by the next save", async () => {
	await fresh();
	writeFileSync(modelDefaultsFilePath(), "{ not json", "utf8");
	await resetModelDefaultsForTests();
	await loadModelDefaults();
	assert.equal(defaultEffortOf("claude", "claude-sonnet-5"), undefined);
	await setDefaultEffort("claude", "claude-sonnet-5", "max");
	assert.equal(defaultEffortOf("claude", "claude-sonnet-5"), "max");
});

void test("a malformed entry is skipped, the rest of its section survives", async () => {
	await fresh();
	writeFileSync(
		modelDefaultsFilePath(),
		JSON.stringify({
			claude: { "claude-sonnet-5": "high", broken: 42 },
			codex: { "gpt-5.6-sol": "low" },
			unknown: { x: "y" },
		}),
		"utf8",
	);
	await resetModelDefaultsForTests();
	await loadModelDefaults();
	assert.equal(defaultEffortOf("claude", "claude-sonnet-5"), "high");
	assert.equal(defaultEffortOf("codex", "gpt-5.6-sol"), "low");
	assert.match(String(modelDefaultsLoadError()), /malformed/);
	assert.match(String(modelDefaultsLoadError()), /broken/);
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

void test("a model named after an Object.prototype member has no configured default", async () => {
	await fresh();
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

void test("a hostile file cannot pollute Object.prototype or smuggle in a provider", async () => {
	await fresh();
	writeFileSync(
		modelDefaultsFilePath(),
		JSON.stringify({
			__proto__: { polluted: "yes" },
			evil: { x: "high" },
			codex: { __proto__: "high", "real-model": "low" },
		}),
		"utf8",
	);
	await resetModelDefaultsForTests();
	await loadModelDefaults();
	assert.equal("polluted" in {}, false, "Object.prototype is untouched");
	assert.deepEqual(
		plainSnapshot(),
		{ codex: { "real-model": "low" } },
		"unknown providers and inherited keys are dropped, real entries survive",
	);
});

void test("overlapping saves do not lose either update", async () => {
	await fresh();
	await Promise.all([
		setDefaultEffort("codex", "model-a", "high"),
		setDefaultEffort("codex", "model-b", "low"),
		setDefaultEffort("claude", "model-c", "max"),
	]);
	assert.deepEqual(plainSnapshot(), {
		codex: { "model-a": "high", "model-b": "low" },
		claude: { "model-c": "max" },
	});
	assert.deepEqual(JSON.parse(readFileSync(modelDefaultsFilePath(), "utf8")), {
		codex: { "model-a": "high", "model-b": "low" },
		claude: { "model-c": "max" },
	});
});

void test("a failed save propagates and does not wedge later saves", async () => {
	await fresh();
	const { overridePersistForTests } = await import(
		"../../src/settings/model-defaults.js"
	);
	overridePersistForTests(() =>
		Promise.reject(new Error("injected persist failure")),
	);
	await assert.rejects(
		() => setDefaultEffort("codex", "x", "high"),
		/injected persist failure/,
	);
	assert.equal(defaultEffortOf("codex", "x"), undefined);
	await fresh();
	await setDefaultEffort("codex", "model-a", "high");
	assert.equal(defaultEffortOf("codex", "model-a"), "high");
});
