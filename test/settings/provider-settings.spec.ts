import assert from "node:assert/strict";
import { mkdir, readFile, rm } from "node:fs/promises";
import { join } from "node:path";
import { test } from "node:test";
import { defined } from "../../src/core/defined.js";
import { validatePreferences } from "../../src/settings/preferences-validate.js";
import { ProviderSettingsStore } from "../../src/settings/provider-settings.js";
import { accountHome } from "../support/accounts.js";

function settingsPath(): string {
	return join(
		accountHome(),
		"plugins",
		"subscriptions",
		"provider-settings.json",
	);
}

void test("display names persist per provider, trim whitespace and clear back to defaults", async () => {
	accountHome();
	const store = new ProviderSettingsStore();
	await store.set("grok", {
		displayName: "  我的 Grok  ",
		modelDisplayNames: { shared: "主力模型", gone: "暂不可用" },
	});
	await store.set("codex", { modelDisplayNames: { shared: "工作模型" } });
	const reload = new ProviderSettingsStore();
	assert.equal(reload.get("grok").displayName, "我的 Grok");
	assert.equal(reload.get("grok").modelDisplayNames?.shared, "主力模型");
	assert.equal(reload.get("codex").modelDisplayNames?.shared, "工作模型");
	assert.equal(reload.get("grok").modelDisplayNames?.gone, "暂不可用");
	await reload.set("grok", {
		displayName: "  ",
		modelDisplayNames: { shared: "" },
	});
	assert.equal(reload.get("grok").displayName, undefined);
	assert.equal(reload.get("grok").modelDisplayNames?.shared, undefined);
	for (const input of [
		{ displayName: 7 },
		{ displayName: "x".repeat(81) },
		{ modelDisplayNames: [] },
		{ modelDisplayNames: { m: false } },
	]) {
		assert.throws(() => validatePreferences("grok", input));
	}
	const safe = validatePreferences(
		"grok",
		JSON.parse(
			'{"modelDisplayNames":{"__proto__":"Safe","toString":"Also safe"}}',
		),
	);
	assert.equal(
		Object.getOwnPropertyDescriptor(safe.modelDisplayNames ?? {}, "__proto__")
			?.value,
		"Safe",
	);
});

void test("Codex global budgets validate, persist, and clear independently of per-model settings", async () => {
	accountHome();
	const store = new ProviderSettingsStore();
	await store.set("codex", {
		contextWindow: 240000,
		defaultMaxTokens: 32768,
		contextWindows: { m: 180000 },
	});
	const reload = new ProviderSettingsStore();
	assert.deepEqual(reload.get("codex"), {
		contextWindow: 240000,
		defaultMaxTokens: 32768,
		contextWindows: { m: 180000 },
	});
	for (const field of ["contextWindow", "defaultMaxTokens"]) {
		for (const invalid of [
			0,
			-1,
			1.5,
			Number.MAX_SAFE_INTEGER + 1,
			Infinity,
			NaN,
			null,
			"5",
			true,
		]) {
			assert.throws(
				() => validatePreferences("codex", { [field]: invalid }),
				/positive safe integer/,
			);
		}
		for (const provider of [
			"claude",
			"grok",
			"copilot",
			"antigravity",
		] as const) {
			assert.throws(
				() => validatePreferences(provider, { [field]: 100 }),
				/only for Codex/,
			);
		}
	}
	await reload.set("codex", { contextWindows: { m: 180000 } });
	assert.equal(
		new ProviderSettingsStore().get("codex").contextWindow,
		undefined,
	);
	assert.equal(
		new ProviderSettingsStore().get("codex").defaultMaxTokens,
		undefined,
	);
	assert.equal(reload.contextWindow("codex", "m"), 180000);
});

void test("the Claude prompt-cache TTL is a Claude-only preference that persists and clears", async () => {
	accountHome();
	const store = new ProviderSettingsStore();
	assert.equal(
		store.promptCacheTtl(),
		undefined,
		"absent follows the plugin config",
	);
	await store.set("claude", { promptCacheTtl: "1h" });
	assert.equal(store.promptCacheTtl(), "1h");
	assert.equal(
		new ProviderSettingsStore().promptCacheTtl(),
		"1h",
		"survives a reload",
	);
	await store.set("claude", { displayName: "Work Claude" });
	assert.equal(
		store.promptCacheTtl(),
		undefined,
		"a save without the field clears it",
	);
	for (const invalid of ["2h", "5M", 5, "", null, true]) {
		assert.throws(
			() => validatePreferences("claude", { promptCacheTtl: invalid }),
			/promptCacheTtl/,
			`rejects ${JSON.stringify(invalid)}`,
		);
	}
	assert.throws(
		() => validatePreferences("codex", { promptCacheTtl: "1h" }),
		/only for Claude/,
	);
});

void test("provider selections survive refresh-independent reloads and concurrent provider saves", async () => {
	accountHome();
	const store = new ProviderSettingsStore();
	assert.equal(store.visible("codex", "future-model"), true);
	await Promise.all([
		store.set("codex", {
			visibleModels: ["gpt-6-astra"],
			contextWindows: { "gpt-6-astra": 512000 },
		}),
		store.set("grok", {
			visibleModels: [],
			contextWindows: { "grok-4.7": 500000 },
		}),
	]);
	const reload = new ProviderSettingsStore();
	assert.equal(reload.visible("codex", "gpt-6-astra"), true);
	assert.equal(reload.visible("codex", "future-model"), false);
	assert.equal(reload.visible("grok", "grok-4"), false);
	assert.equal(reload.contextWindow("codex", "gpt-6-astra"), 512000);
	assert.equal(reload.contextWindow("grok", "grok-4.7"), 500000);
	assert.equal(reload.contextWindow("grok", "grok-4.6"), undefined);
	assert.equal(reload.contextWindow("codex", "grok-4.7"), undefined);
	await reload.set("codex", {});
	assert.equal(reload.visible("codex", "future-model"), true);
	assert.equal(reload.contextWindow("codex", "gpt-6-astra"), undefined);
	assert.equal(reload.contextWindow("grok", "grok-4.7"), 500000);
});

void test("Antigravity visibility matches exact saved IDs without rewriting preferences", async () => {
	const path = settingsPath();
	const store = new ProviderSettingsStore();
	const selected = ["gemini-4-argon-medium", "claude-opus-5-5"];
	await store.set("antigravity", { visibleModels: selected });
	const before = await readFile(path, "utf8");
	const reload = new ProviderSettingsStore();
	assert.equal(reload.visible("antigravity", "gemini-4-argon"), false);
	assert.equal(reload.visible("antigravity", "gemini-4-argon-medium"), true);
	assert.equal(reload.visible("antigravity", "claude-opus-5-5"), true);
	assert.equal(reload.visible("antigravity", "claude-sonnet-5-5"), false);
	assert.equal(reload.visible("antigravity", "gemini-4-argon-high"), false);
	assert.deepEqual(reload.get("antigravity").visibleModels, selected);
	assert.equal(await readFile(path, "utf8"), before);
});

void test("tool policies retain old-session settings across changes and restarts", async () => {
	const path = settingsPath();
	const store = new ProviderSettingsStore();
	await store.set("codex", {
		tools: { image_generate: false, web_search: false },
	});
	const doc = JSON.parse(await readFile(path, "utf8"));
	const at = doc.toolHistory[0].at as number;
	const reload = new ProviderSettingsStore();
	assert.equal(reload.toolEnabled("codex", "image_generate", at - 1), true);
	assert.equal(reload.toolEnabled("codex", "image_generate", at + 1), false);
	assert.equal(reload.toolEnabled("codex", "web_search", at + 1), false);
	assert.equal(reload.toolEnabled("grok", "image_generate", at + 1), true);
	assert.equal(reload.toolEnabled("grok", "x_search", at + 1), true);
	await new Promise((resolve) => setTimeout(resolve, 5));
	await reload.set("codex", {
		tools: { image_generate: true, web_search: true },
	});
	const again = new ProviderSettingsStore();
	assert.equal(again.toolEnabled("codex", "image_generate", at + 1), false);
	assert.equal(
		again.toolEnabled("codex", "image_generate", Date.now() + 1),
		true,
	);
	assert.equal(again.toolEnabled("codex", "web_search", Date.now() + 1), true);
});

void test("provider settings reject invalid contexts and unsupported tools; ids are safe object keys", () => {
	for (const value of [0, -1, 1.2, Infinity, NaN, "500000"]) {
		assert.throws(() =>
			validatePreferences("codex", { contextWindows: { model: value } }),
		);
	}
	assert.equal(
		validatePreferences("grok", { contextWindows: { "grok-4.7": 500000 } })
			.contextWindows?.["grok-4.7"],
		500000,
	);
	for (const value of [0, -1, 1.2, Infinity, NaN, "500000"]) {
		assert.throws(() =>
			validatePreferences("grok", { contextWindows: { model: value } }),
		);
	}
	assert.throws(
		() => validatePreferences("claude", { contextWindows: { model: 500000 } }),
		/only for Codex and Grok/,
	);
	assert.throws(() =>
		validatePreferences("claude", { tools: { image_generate: false } }),
	);
	assert.throws(() =>
		validatePreferences("codex", { tools: { video_generate: true } }),
	);
	assert.throws(() => validatePreferences("codex", { visibleModels: [null] }));
	const prefs = validatePreferences(
		"codex",
		JSON.parse('{"contextWindows":{"__proto__":512000,"toString":123}}'),
	);
	assert.equal(
		Object.getOwnPropertyDescriptor(prefs.contextWindows ?? {}, "__proto__")
			?.value,
		512000,
	);
	assert.equal(
		Object.getOwnPropertyDescriptor(prefs.contextWindows ?? {}, "toString")
			?.value,
		123,
	);
});

void test("failed persistence leaves live settings unchanged and permits a later retry", async () => {
	const path = settingsPath();
	const store = new ProviderSettingsStore();
	await mkdir(path, { recursive: true });
	await assert.rejects(store.set("codex", { visibleModels: [] }));
	assert.equal(store.visible("codex", "m"), true);
	await rm(path, { recursive: true });
	await store.set("codex", { visibleModels: [] });
	assert.equal(store.visible("codex", "m"), false);
});

void test("Codex subagent speed defaults persist independently and validate model keys and tiers", async () => {
	accountHome();
	const store = new ProviderSettingsStore();
	assert.equal(store.subagentSpeed("m"), "standard");
	await store.set("codex", {
		subagentSpeeds: { m: "fast", other: "standard" },
		contextWindows: { m: 512000 },
	});
	const restored = new ProviderSettingsStore();
	assert.equal(restored.subagentSpeed("m"), "fast");
	assert.equal(restored.subagentSpeed("other"), "standard");
	assert.equal(restored.subagentSpeed("missing"), "standard");
	assert.equal(restored.contextWindow("codex", "m"), 512000);
	const copy = restored.get("codex");
	defined(copy.subagentSpeeds, "subagentSpeeds is missing").m = "standard";
	assert.equal(restored.subagentSpeed("m"), "fast");
	await restored.set("codex", {
		subagentSpeeds: JSON.parse('{"__proto__":"fast","toString":"standard"}'),
	});
	const safe = new ProviderSettingsStore();
	assert.equal(safe.subagentSpeed("__proto__"), "fast");
	assert.equal(safe.subagentSpeed("toString"), "standard");
	assert.equal(safe.subagentSpeed("constructor"), "standard");
	await safe.set("codex", {});
	assert.equal(safe.subagentSpeed("__proto__"), "standard");
	for (const subagentSpeeds of [
		null,
		[],
		"fast",
		{ m: true },
		{ m: "priority" },
		{ "": "fast" },
	]) {
		assert.throws(
			() => validatePreferences("codex", { subagentSpeeds }),
			/subagent speeds/,
		);
	}
	assert.throws(
		() => validatePreferences("claude", { subagentSpeeds: { m: "fast" } }),
		/only for Codex/,
	);
});

void test("Antigravity defaults to disabled and setProviderEnabled preserves other preferences", async () => {
	accountHome();
	const store = new ProviderSettingsStore();
	assert.equal(store.providerEnabled("antigravity"), false);
	for (const provider of ["codex", "claude", "grok", "copilot"] as const) {
		assert.equal(store.providerEnabled(provider), true);
	}
	await store.set("antigravity", {
		displayName: "AGY",
		visibleModels: ["gemini-4-argon"],
		accounts: { alice: { alias: "Work" } },
	});
	assert.equal(store.providerEnabled("antigravity"), false);
	await store.setProviderEnabled("antigravity", true);
	assert.equal(store.providerEnabled("antigravity"), true);
	const reloaded = new ProviderSettingsStore();
	assert.equal(reloaded.providerEnabled("antigravity"), true);
	assert.equal(reloaded.get("antigravity").displayName, "AGY");
	assert.deepEqual(reloaded.get("antigravity").visibleModels, [
		"gemini-4-argon",
	]);
	assert.equal(reloaded.get("antigravity").accounts?.alice?.alias, "Work");
	await reloaded.setProviderEnabled("antigravity", false);
	assert.equal(
		new ProviderSettingsStore().providerEnabled("antigravity"),
		false,
	);
	assert.equal(
		new ProviderSettingsStore().get("antigravity").displayName,
		"AGY",
	);
	assert.throws(
		() => validatePreferences("codex", { enabled: true }),
		/only for Antigravity/,
	);
	assert.throws(
		() => validatePreferences("antigravity", { enabled: "yes" }),
		/boolean/,
	);
});
