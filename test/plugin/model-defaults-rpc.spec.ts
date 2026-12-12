import assert from "node:assert/strict";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { test } from "node:test";
import { Context } from "@deepseek-ai/cordis";
import type { ConnectionRpcResult } from "@deepseek-ai/dsh-client-connection";
import { ReasoningEffortId } from "@deepseek-ai/dsh-llm";
import type { SubscriptionsRpcHandler as ConnectionRpcHandler } from "../../src/auth/rpc-types.js";
import { noop } from "../../src/core/noop.js";
import { CodexAdapter } from "../../src/providers/codex/adapter.js";
import { createFakeConnection } from "../support/fake-connection.js";

const clearCodexCatalog = Object.getOwnPropertyDescriptor(
	CodexAdapter.prototype,
	"clearAccountCatalog",
)?.value as (this: CodexAdapter, account?: string) => void;

const HOME = mkdtempSync(join(tmpdir(), "model-defaults-rpc-test-"));

const plugin = await import("../../src/index.js");
const { modelDefaultsFilePath, resetModelDefaultsForTests } = await import(
	"../../src/settings/model-defaults.js"
);

interface FakeLlm {
	registered: string[];
	replaced: string[];
	catalogClears: number;
}

/**
 * テスト用の llm カタログでプラグインをマウントし、RPC ハンドラーを返す
 *
 * 各テストファイルはプロセスを共有し、テストの実行前に ESM が各モジュールのトップレベルを評価する
 *
 * 読み込み時に `DSH_HOME` を設定すると最後に読み込んだ
 * ファイルの設定が全体に適用されるため、マウントごとに設定する
 *
 * 保存状態も毎回
 * リセットしてファイルを削除するので、記述順に依存せず各ケースを実行できる
 */
async function mount(
	options: { tier?: string } = {},
): Promise<{ handler: ConnectionRpcHandler; fake: FakeLlm }> {
	process.env.DSH_HOME = HOME;
	assert.ok(
		modelDefaultsFilePath().startsWith(HOME),
		"the store resolves inside this spec's temp home",
	);
	await resetModelDefaultsForTests();
	rmSync(modelDefaultsFilePath(), { force: true });
	const fake: FakeLlm = { registered: [], replaced: [], catalogClears: 0 };
	CodexAdapter.prototype.clearAccountCatalog = function (account?: string) {
		fake.catalogClears++;
		clearCodexCatalog.call(this, account);
	};
	const ctx = new Context();
	const listed = [{ id: "gpt-5.6-sol", name: "GPT-5.6-Sol" }];
	if (options.tier !== undefined) {
		listed.push({ id: options.tier, name: options.tier });
	}
	const fakeLlm = {
		listProviders: (): { id: string; name: string }[] => [
			{ id: "codex", name: "Codex (ChatGPT)" },
		],
		listModels: async (): Promise<{ id: string; name: string }[]> => listed,
		resolveModelInfo: async (provider: string, model: string) => ({
			provider,
			id: model,
			name: "GPT-5.6-Sol",
			reasoning: {
				efforts: [
					{ id: ReasoningEffortId("low"), name: "Low" },
					{ id: ReasoningEffortId("high"), name: "High" },
				],
				defaultEffort: ReasoningEffortId("low"),
			},
		}),
		registerAdapter: (providers: string[]) => {
			fake.registered.push(...providers);
			return Object.assign(noop, {
				replace: (next: string[]) => {
					fake.replaced.push(...next);
				},
			});
		},
	};
	ctx.provide("llm", fakeLlm);
	const connection = createFakeConnection();
	ctx.provide("connection", connection.connection);
	ctx.plugin(plugin, {
		providers: ["codex"],
		...(options.tier === undefined
			? {}
			: {
					pool: {
						tiers: {
							[options.tier]: [{ provider: "codex", model: "gpt-5.6-sol" }],
						},
					},
				}),
	});
	await new Promise((resolve) => setTimeout(resolve, 50));
	assert.ok(
		connection.registered(),
		"the subscriptions-auth routes were registered",
	);
	return { handler: connection.handler, fake };
}

async function call(
	handler: ConnectionRpcHandler,
	endpoint: string,
	payload: unknown,
): Promise<ConnectionRpcResult<unknown>> {
	return handler(endpoint, payload, new AbortController().signal);
}

void test("modelDefaults serves the listed models with their advertised efforts", async () => {
	const { handler } = await mount();
	const result = await call(handler, "modelDefaults", {});
	assert.equal(result.ok, true);
	if (!result.ok) {
		return;
	}
	const value = result.value as {
		provider: string;
		models: {
			id: string;
			name: string;
			efforts: { id: string }[];
			configured?: string;
		}[];
	}[];
	assert.equal(value.length, 1);
	assert.equal(value[0]?.provider, "codex");
	assert.deepEqual(value[0]?.models[0], {
		id: "gpt-5.6-sol",
		name: "GPT-5.6-Sol",
		efforts: [
			{ id: "low", name: "Low" },
			{ id: "high", name: "High" },
		],
	});
});

void test("modelDefaults refresh validates force and re-announces the picker only on explicit refresh", async () => {
	const { handler, fake } = await mount();
	await call(handler, "modelDefaults", {});
	await call(handler, "modelDefaults", { force: false });
	assert.deepEqual(fake.replaced, []);
	assert.equal(fake.catalogClears, 0);
	assert.equal(
		(await call(handler, "modelDefaults", { force: "true" })).ok,
		false,
	);
	assert.deepEqual(fake.replaced, []);
	assert.equal(
		(await call(handler, "modelDefaults", { force: true })).ok,
		true,
	);
	assert.deepEqual(fake.replaced, ["codex"]);
	assert.equal(fake.catalogClears, 1);
});

void test("setModelDefault persists and the next modelDefaults reports it", async () => {
	const { handler, fake } = await mount();
	const set = await call(handler, "setModelDefault", {
		provider: "codex",
		model: "gpt-5.6-sol",
		effort: "high",
	});
	assert.deepEqual(set, { ok: true, value: { ok: true } });
	assert.deepEqual(fake.replaced, ["codex"]);
	const view = await call(handler, "modelDefaults", {});
	assert.equal(view.ok, true);
	if (!view.ok) {
		return;
	}
	const model = (
		view.value as { provider: string; models: { configured?: string }[] }[]
	)[0]?.models[0];
	assert.equal(model?.configured, "high");
});

void test("setModelDefault without effort clears the override", async () => {
	const { handler } = await mount();
	await call(handler, "setModelDefault", {
		provider: "codex",
		model: "gpt-5.6-sol",
		effort: "high",
	});
	await call(handler, "setModelDefault", {
		provider: "codex",
		model: "gpt-5.6-sol",
	});
	const view = await call(handler, "modelDefaults", {});
	assert.equal(view.ok, true);
	if (!view.ok) {
		return;
	}
	const model = (
		view.value as { provider: string; models: { configured?: string }[] }[]
	)[0]?.models[0];
	assert.equal(model?.configured, undefined);
});

void test("setModelDefault rejects unknown providers and empty efforts", async () => {
	const { handler } = await mount();
	const badProvider = await call(handler, "setModelDefault", {
		provider: "nope",
		model: "gpt-5.6-sol",
		effort: "high",
	});
	assert.equal(badProvider.ok, false);
	if (!badProvider.ok) {
		assert.match(badProvider.error.message, /payload.provider must be one of/);
	}
	const badEffort = await call(handler, "setModelDefault", {
		provider: "codex",
		model: "gpt-5.6-sol",
		effort: "",
	});
	assert.equal(badEffort.ok, false);
	if (!badEffort.ok) {
		assert.match(
			badEffort.error.message,
			/payload.effort must be a non-empty string/,
		);
	}
});

void test("setModelDefault rejects an effort the model catalog does not advertise", async () => {
	const { handler } = await mount();
	const result = await call(handler, "setModelDefault", {
		provider: "codex",
		model: "gpt-5.6-sol",
		effort: "max",
	});
	assert.equal(result.ok, false);
	if (!result.ok) {
		assert.match(
			result.error.message,
			/does not advertise a "max" reasoning effort/,
		);
	}
	const view = await call(handler, "modelDefaults", {});
	assert.equal(view.ok, true);
	if (!view.ok) {
		return;
	}
	const model = (
		view.value as { provider: string; models: { configured?: string }[] }[]
	)[0]?.models[0];
	assert.equal(model?.configured, undefined);
});

void test("setModelDefault accepts an advertised effort and clears with no effort", async () => {
	const { handler } = await mount();
	const ok = await call(handler, "setModelDefault", {
		provider: "codex",
		model: "gpt-5.6-sol",
		effort: "low",
	});
	assert.equal(ok.ok, true);
	const cleared = await call(handler, "setModelDefault", {
		provider: "codex",
		model: "gpt-5.6-sol",
	});
	assert.equal(cleared.ok, true, "clearing always passes the whitelist");
});

void test("modelDefaults leaves out configured tier rows", async () => {
	const { handler } = await mount({ tier: "smart-tier" });
	const result = await call(handler, "modelDefaults", {});
	assert.equal(result.ok, true);
	if (!result.ok) {
		return;
	}
	const value = result.value as {
		provider: string;
		models: { id: string }[];
	}[];
	const ids = value[0]?.models.map((model) => model.id) ?? [];
	assert.deepEqual(
		ids,
		["gpt-5.6-sol"],
		"the tier row is skipped, the real model stays",
	);
});
