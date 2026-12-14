import assert from "node:assert/strict";
import { test } from "node:test";
import { en } from "../../src/client/i18n/en.js";
import { zh } from "../../src/client/i18n/zh.js";
import {
	contextWindowChoice,
	formatWindowLabel,
	modelEditorState,
	pruneDefaultContextOverrides,
	savedModelIds,
} from "../../src/client/lib/accounts/model-filter.js";

void test("matches render rows, including the single-match and all-match cases", () => {
	assert.equal(
		modelEditorState({ discovered: 3, saved: 0, matched: 1, accounts: [] })
			.listState,
		"rows",
	);
	assert.equal(
		modelEditorState({ discovered: 3, saved: 0, matched: 3, accounts: [] })
			.listState,
		"rows",
	);
});

void test("saved visibility and display names are rows too, so they are never swallowed", () => {
	assert.deepEqual(savedModelIds(["a"], { b: "Bee" }, undefined), ["a", "b"]);
	assert.deepEqual(savedModelIds(["a", "a"], undefined, undefined), ["a"]);
	assert.deepEqual(savedModelIds(undefined, undefined, undefined), []);
	const discovered: string[] = [];
	const saved = savedModelIds(["saved-model"], undefined, undefined);
	assert.equal(
		modelEditorState({
			discovered: discovered.length,
			saved: saved.length,
			matched: saved.length,
			accounts: [],
		}).listState,
		"rows",
	);
	assert.equal(
		modelEditorState({
			discovered: discovered.length,
			saved: saved.length,
			matched: 0,
			accounts: [],
		}).listState,
		"filter-empty",
	);
});

void test("the notice distinguishes partial and complete discovery failures", () => {
	assert.equal(
		modelEditorState({
			discovered: 0,
			saved: 0,
			matched: 0,
			accounts: [
				{ key: "a", label: "A", models: [], unavailable: true },
				{ key: "b", label: "B", models: [], unavailable: true },
			],
		}).noticeKey,
		"modelDefaultsDiscoveryFailed",
	);
	assert.equal(
		modelEditorState({
			discovered: 0,
			saved: 0,
			matched: 0,
			accounts: [{ key: "a", label: "A", models: [] }],
		}).noticeKey,
		"modelDefaultsNoModels",
	);
	assert.equal(
		modelEditorState({
			discovered: 0,
			saved: 0,
			matched: 0,
			accounts: [
				{ key: "a", label: "A", models: [], unavailable: true },
				{ key: "b", label: "B", models: [] },
			],
		}).noticeKey,
		"modelDefaultsNoModels",
	);
});

void test("saved subagent speeds keep undiscovered models editable without duplicating rows", () => {
	const saved = savedModelIds(undefined, undefined, { "saved-codex": "fast" });
	assert.deepEqual(saved, ["saved-codex"]);
	assert.equal(
		modelEditorState({
			discovered: 0,
			saved: saved.length,
			matched: saved.length,
			accounts: [],
		}).listState,
		"rows",
	);
	assert.deepEqual(
		savedModelIds(
			["shared"],
			{ shared: "Shared" },
			{ shared: "standard", extra: "fast" },
		),
		["shared", "extra"],
	);
});

void test("the combined decision counts saved rows and picks the honest notice", () => {
	assert.deepEqual(
		modelEditorState({ discovered: 0, saved: 0, matched: 0, accounts: [] }),
		{
			listState: "provider-empty",
			noticeKey: "modelDefaultsNoAccount",
		},
	);
	assert.deepEqual(
		modelEditorState({ discovered: 0, saved: 2, matched: 2, accounts: [] }),
		{
			listState: "rows",
			noticeKey: "modelDefaultsNoAccount",
		},
	);
	assert.deepEqual(
		modelEditorState({
			discovered: 3,
			saved: 0,
			matched: 0,
			accounts: [{ key: "a", label: "A", models: [] }],
		}),
		{
			listState: "filter-empty",
			noticeKey: "modelDefaultsNoModels",
		},
	);
	assert.deepEqual(
		modelEditorState({
			discovered: 0,
			saved: 0,
			matched: 0,
			accounts: [{ key: "a", label: "A", models: [], unavailable: true }],
		}),
		{ listState: "provider-empty", noticeKey: "modelDefaultsDiscoveryFailed" },
	);
});
void test("every notice has copy in both dictionaries, and the Chinese one is Chinese", () => {
	const keys = [
		"modelDefaultsNoModels",
		"modelDefaultsNoAccount",
		"modelDefaultsDiscoveryFailed",
	] as const;
	for (const key of keys) {
		assert.ok(en[key].length > 0, key);
		assert.ok(zh[key].length > 0, key);
		assert.match(
			zh[key],
			/[\u4e00-\u9fff]/,
			`${key} must be translated, not left in English`,
		);
	}
	assert.match(en.modelDefaultsNoAccount, /account/i);
	assert.match(en.modelDefaultsDiscoveryFailed, /refresh/i);
});

void test("window labels stay compact and exact", () => {
	assert.equal(formatWindowLabel(256_000), "256K");
	assert.equal(formatWindowLabel(500_000), "500K");
	assert.equal(formatWindowLabel(1_000_000), "1M");
	assert.equal(formatWindowLabel(872_500), "872500");
	assert.equal(formatWindowLabel(undefined), "");
});

void test("the grok window picker offers catalog tiers minus the followed default", () => {
	assert.deepEqual(
		contextWindowChoice("", {
			defaultContextWindow: 256_000,
			contextWindowOptions: [256_000, 500_000],
		}).tiers,
		[500_000],
	);
	assert.deepEqual(
		contextWindowChoice("", { defaultContextWindow: 256_000 }).tiers,
		[],
	);
});

void test("the window picker keeps an unoffered saved tier visible instead of rewriting it", () => {
	const model = {
		defaultContextWindow: 256_000,
		contextWindowOptions: [256_000, 500_000],
	};
	assert.deepEqual(contextWindowChoice("", model), {
		value: "",
		tiers: [500_000],
	});
	assert.deepEqual(contextWindowChoice("500000", model), {
		value: "500000",
		tiers: [500_000],
	});
	assert.deepEqual(contextWindowChoice("256000", model), {
		value: "",
		tiers: [500_000],
	});
	assert.deepEqual(
		contextWindowChoice("500000", { defaultContextWindow: 256_000 }),
		{
			value: "500000",
			tiers: [],
			unavailable: 500_000,
		},
	);
	for (const bad of ["-1", "1.5", "abc", "  "]) {
		assert.deepEqual(
			contextWindowChoice(bad, model),
			{ value: "", tiers: [500_000] },
			bad,
		);
	}
});

void test("the grok window picker copy exists in both languages", () => {
	for (const key of [
		"modelsContextWindow",
		"modelsContextFollow",
		"modelsContextUnavailableOption",
		"modelsContextGrokHint",
	] as const) {
		assert.ok(en[key].length > 0, `en.${key}`);
		assert.ok(zh[key].length > 0, `zh.${key}`);
	}
	assert.match(en.modelsContextFollow, /\{default\}/);
	assert.match(zh.modelsContextUnavailableOption, /\{value\}/);
});

void test("an explicit override equal to the advertised default is not persisted", () => {
	const models = [
		{ id: "grok-4.7", defaultContextWindow: 500_000 },
		{ id: "codex-model", defaultContextWindow: 400_000 },
	];
	const kept = pruneDefaultContextOverrides(
		{ "grok-4.7": 500_000, "codex-model": 872_000, missing: 123 },
		models,
	);
	assert.equal(Object.getPrototypeOf(kept), null);
	assert.deepEqual({ ...kept }, { "codex-model": 872_000, missing: 123 });
	assert.deepEqual({ ...pruneDefaultContextOverrides({}, models) }, {});
	const protoInput: Record<string, number> = JSON.parse(
		'{"__proto__":500000,"toString":256000}',
	);
	const protoKept = pruneDefaultContextOverrides(protoInput, models);
	assert.equal(Object.hasOwn(protoKept, "__proto__"), true);
	assert.equal(
		Object.getOwnPropertyDescriptor(protoKept, "__proto__")?.value,
		500_000,
	);
	assert.equal(
		Object.getOwnPropertyDescriptor(protoKept, "toString")?.value,
		256_000,
	);
});
