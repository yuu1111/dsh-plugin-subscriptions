import assert from "node:assert/strict";
import { mkdir, readFile, writeFile } from "node:fs/promises";
import { dirname, join } from "node:path";
import { test } from "node:test";
import { ReasoningEffortId } from "@deepseek-ai/dsh-llm";
import {
	accountCatalogStore,
	catalogStore,
} from "../../../src/providers/base/catalog-store.js";
import { accountHome } from "../../support/accounts.js";

function catalogPath(): string {
	return join(accountHome(), "plugins", "subscriptions", "models.json");
}

async function seedCatalog(text: string): Promise<void> {
	const path = catalogPath();
	await mkdir(dirname(path), { recursive: true });
	await writeFile(path, text);
}

/**
 * 保存ファイルを読み戻し、このテストが参照する部分の構造だけを検証する
 */
async function readCatalogFile(): Promise<{
	codex: unknown;
	accounts: { codex: Record<string, unknown> };
}> {
	const parsed: unknown = JSON.parse(await readFile(catalogPath(), "utf8"));
	assert.ok(
		typeof parsed === "object" &&
			parsed !== null &&
			"codex" in parsed &&
			"accounts" in parsed,
	);
	const { codex, accounts } = parsed;
	assert.ok(
		typeof accounts === "object" && accounts !== null && "codex" in accounts,
	);
	const section = accounts.codex;
	assert.ok(typeof section === "object" && section !== null);
	return {
		codex,
		accounts: { codex: Object.fromEntries(Object.entries(section)) },
	};
}

void test("catalog store round-trips per-provider snapshots in one file", async () => {
	accountHome();
	const grok = catalogStore("grok");
	const codex = catalogStore("codex");
	await grok.save({
		at: 123,
		models: [
			{
				id: "grok-4.6",
				name: "Grok 4.6",
				contextWindow: 500_000,
				reasoning: {
					efforts: [
						{
							id: ReasoningEffortId("high"),
							name: "High Effort",
							description: "extensive",
						},
					],
					defaultEffort: ReasoningEffortId("high"),
				},
			},
		],
	});
	await codex.save({
		at: 456,
		models: [
			{ id: "gpt-5.2-codex", name: "GPT-5.2 Codex", maxContextWindow: 872000 },
		],
	});

	const loaded = await grok.load();
	assert.equal(loaded?.at, 123);
	assert.equal(loaded?.models[0]?.reasoning?.defaultEffort, "high");
	assert.equal(
		loaded?.models[0]?.reasoning?.efforts[0]?.description,
		"extensive",
	);
	assert.equal((await codex.load())?.models[0]?.name, "GPT-5.2 Codex");
	assert.equal((await codex.load())?.models[0]?.maxContextWindow, 872000);

	await grok.clear();
	assert.equal(await grok.load(), undefined);
	assert.equal((await codex.load())?.at, 456);
	JSON.parse(await readFile(catalogPath(), "utf8"));
});

void test("catalog store round-trips output token limits", async () => {
	accountHome();
	const snapshot = {
		at: 123,
		models: [
			{ id: "g", name: "G", maxOutputTokens: 32_768 },
			{ id: "min", name: "Minimum", maxOutputTokens: 1 },
			{ id: "max", name: "Maximum", maxOutputTokens: Number.MAX_SAFE_INTEGER },
		],
	};
	await catalogStore("grok").save(snapshot);
	assert.deepEqual(
		JSON.parse(await readFile(catalogPath(), "utf8")).grok,
		snapshot,
	);
	assert.deepEqual(await catalogStore("grok").load(), snapshot);
});

void test("catalog store accepts old caches without output token limits", async () => {
	const snapshot = {
		at: 123,
		models: [{ id: "g", name: "G", contextWindow: 500_000 }],
	};
	await seedCatalog(JSON.stringify({ grok: snapshot }));
	const loaded = await catalogStore("grok").load();
	assert.deepEqual(loaded, snapshot);
	assert.ok(loaded);
	const [loadedModel] = loaded.models;
	assert.ok(loadedModel);
	assert.equal(Object.hasOwn(loadedModel, "maxOutputTokens"), false);
});

void test("catalog store rejects invalid output token limits", async () => {
	for (const maxOutputTokens of [
		0,
		-1,
		1.5,
		"32768",
		null,
		Number.MAX_SAFE_INTEGER + 1,
		true,
		{},
		[],
	]) {
		await seedCatalog(
			JSON.stringify({
				grok: {
					at: 123,
					models: [
						{ id: "valid", name: "Valid" },
						{ id: "invalid", name: "Invalid", maxOutputTokens },
					],
				},
			}),
		);
		assert.equal(
			await catalogStore("grok").load(),
			undefined,
			`Invalid maxOutputTokens: ${JSON.stringify(maxOutputTokens)}`,
		);
	}
	for (const limit of ["1e999", "-1e999"]) {
		await seedCatalog(
			`{"grok":{"at":123,"models":[{"id":"g","name":"G","maxOutputTokens":${limit}}]}}`,
		);
		assert.equal(await catalogStore("grok").load(), undefined, limit);
	}
});

void test("catalog store tolerates missing and corrupt files", async () => {
	accountHome();
	const store = catalogStore("grok");
	assert.equal(await store.load(), undefined);
	await store.clear();
	await seedCatalog("not json");
	assert.equal(await store.load(), undefined);
	await store.save({ at: 2, models: [{ id: "g", name: "G" }] });
	assert.equal((await store.load())?.at, 2);
});

void test("catalog store drops malformed snapshots wholesale", async () => {
	const model = { id: "g", name: "G" };
	const efforts = [{ id: "high", name: "High" }];
	const snapshot = {
		at: 1,
		models: [
			model,
			{ id: "fast", name: "Fast", fastTier: true },
			{ id: "vision", name: "Vision", inputModalities: ["text", "image"] },
			{ id: "wire", name: "Wire", copilotWire: "responses" },
			{ id: "responses", name: "Responses", copilotResponses: true },
			{
				id: "full",
				name: "Full",
				reasoning: { efforts, defaultEffort: "high" },
				fastTier: true,
				inputModalities: ["text", "image"],
				copilotWire: "responses",
				copilotResponses: true,
			},
		],
	};
	await seedCatalog(JSON.stringify({ grok: snapshot }));
	const store = catalogStore("grok");
	assert.deepEqual(await store.load(), snapshot);
	for (const malformed of [
		{ at: 1, models: [{ ...model, fastTier: "yes" }] },
		{ at: 1, models: [{ ...model, inputModalities: [] }] },
		{ at: 1, models: [{ ...model, inputModalities: ["video"] }] },
		{ at: 1, models: [{ ...model, copilotWire: "grpc" }] },
		{ at: 1, models: [{ ...model, copilotResponses: "yes" }] },
		undefined,
		null,
		"text",
		{ at: "soon", models: [model] },
		{ at: 1, models: [] },
		{ at: 1, models: [{ id: "", name: "G" }] },
		{ at: 1, models: [{ id: "g", name: "" }] },
		{ at: 1, models: [model, model] },
		{ at: 1, models: [{ ...model, contextWindow: -5 }] },
		{ at: 1, models: [{ ...model, description: 42 }] },
		{ at: 1, models: [{ ...model, reasoning: { efforts: [] } }] },
		{
			at: 1,
			models: [
				{ ...model, reasoning: { efforts: [{ id: "high", name: "" }] } },
			],
		},
		{
			at: 1,
			models: [
				{ ...model, reasoning: { efforts: [{ id: "", name: "High" }] } },
			],
		},
		{
			at: 1,
			models: [{ ...model, reasoning: { efforts, defaultEffort: "unknown" } }],
		},
		{
			at: 1,
			models: [{ ...model, reasoning: { efforts: [...efforts, ...efforts] } }],
		},
	]) {
		await seedCatalog(JSON.stringify({ grok: malformed }));
		assert.equal(await store.load(), undefined, JSON.stringify(malformed));
	}
});

void test("account catalog store keeps per-account snapshots apart from the provider entry", async () => {
	accountHome();
	const provider = catalogStore("codex");
	const key = '["379d","user","user-m09"]';
	const account = accountCatalogStore("codex", key);
	const other = accountCatalogStore("codex", "other");
	await provider.save({ at: 1, models: [{ id: "gpt-5.1", name: "GPT-5.1" }] });
	await account.save({
		at: 2,
		models: [{ id: "gpt-6-astra", name: "GPT-6 Astra", priority: 1 }],
	});
	await other.save({ at: 3, models: [{ id: "gpt-5.5", name: "GPT-5.5" }] });

	assert.deepEqual(
		(await provider.load())?.models.map((model) => model.id),
		["gpt-5.1"],
	);
	assert.deepEqual(
		(await account.load())?.models.map((model) => model.id),
		["gpt-6-astra"],
	);
	assert.deepEqual(
		(await other.load())?.models.map((model) => model.id),
		["gpt-5.5"],
	);
	assert.equal(await accountCatalogStore("grok", key).load(), undefined);

	await account.clear();
	assert.equal(await account.load(), undefined);
	assert.deepEqual(
		(await other.load())?.models.map((model) => model.id),
		["gpt-5.5"],
		"clearing one account keeps its siblings",
	);
	assert.deepEqual(
		(await provider.load())?.models.map((model) => model.id),
		["gpt-5.1"],
	);
	await provider.clear();
	assert.deepEqual(
		(await other.load())?.models.map((model) => model.id),
		["gpt-5.5"],
		"clearing the provider entry keeps account snapshots",
	);
});

void test("concurrent provider and account saves on one file never lose a sibling snapshot (issue #129)", async () => {
	const snapshot = { at: 1, models: [{ id: "gpt-x", name: "GPT X" }] };
	const accounts = ["acc1", "acc2", "acc3", "acc4", "acc5"];
	for (let round = 0; round < 10; round++) {
		await seedCatalog(
			JSON.stringify({
				codex: snapshot,
				accounts: { codex: { seed: snapshot } },
			}),
		);
		await Promise.all([
			catalogStore("codex").save(snapshot),
			...accounts.map((account) =>
				accountCatalogStore("codex", account).save(snapshot),
			),
		]);
		const file = await readCatalogFile();
		assert.notEqual(file.codex, undefined);
		assert.deepEqual(
			Object.keys(file.accounts.codex).sort(),
			["seed", ...accounts].sort(),
			`round ${round}`,
		);
	}
});

void test("account catalog store treats a malformed accounts section as absent", async () => {
	await seedCatalog(
		JSON.stringify({
			codex: { at: 1, models: [{ id: "a", name: "A" }] },
			accounts: [],
		}),
	);
	const account = accountCatalogStore("codex", "x");
	assert.equal(await account.load(), undefined);
	await account.clear();
	await account.save({ at: 2, models: [{ id: "b", name: "B" }] });
	const file = await readCatalogFile();
	assert.deepEqual(Object.keys(file.accounts.codex), ["x"]);
	assert.notEqual(
		file.codex,
		undefined,
		"the provider entry survives the rewrite",
	);
});

void test("Antigravity roster metadata survives disk and rejects malformed variant profiles", async () => {
	accountHome();
	const store = catalogStore("antigravity");
	const model = {
		id: "gemini-4-argon-low",
		name: "Argon Low",
		antigravity: {
			visible: true,
			thinkingLevel: "LOW" as const,
			thinkingBudget: 1000,
		},
	};
	await store.save({ at: 1, models: [model] });
	assert.deepEqual((await store.load())?.models[0], model);
	for (const antigravity of [
		null,
		[],
		{ visible: "yes" },
		{ visible: true, thinkingLevel: "MAX" },
		{ visible: true, thinkingBudget: -2 },
		{ visible: true, thinkingBudget: 1.5 },
	]) {
		await seedCatalog(
			JSON.stringify({
				antigravity: { at: 1, models: [{ ...model, antigravity }] },
			}),
		);
		assert.equal(await store.load(), undefined);
	}
});

void test("Grok contextWindowOptions survive disk and reject malformed tier lists", async () => {
	accountHome();
	const store = catalogStore("grok");
	const model = {
		id: "grok-4.7",
		name: "Grok 4.7",
		contextWindow: 256_000,
		contextWindowOptions: [256_000, 500_000],
	};
	await store.save({ at: 1, models: [model] });
	assert.deepEqual((await store.load())?.models[0], model);
	for (const contextWindowOptions of [
		null,
		[],
		[0],
		[-1],
		[1.5],
		["500000"],
		[256_000, Number.MAX_SAFE_INTEGER + 1],
		500_000,
	]) {
		await seedCatalog(
			JSON.stringify({
				grok: { at: 1, models: [{ ...model, contextWindowOptions }] },
			}),
		);
		assert.equal(
			await store.load(),
			undefined,
			`Invalid contextWindowOptions: ${JSON.stringify(contextWindowOptions)}`,
		);
	}
});
