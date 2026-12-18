import assert from "node:assert/strict";
import { test } from "node:test";
import { Context } from "@deepseek-ai/cordis";
import type {
	CredentialProvider,
	CredentialRecord,
} from "@deepseek-ai/dsh-credentials";
import { LlmRuntime } from "@deepseek-ai/dsh-llm";
import * as plugin from "../../../src/index.js";
import { accountHome } from "../../support/accounts.js";
import { createFakeConnection } from "../../support/fake-connection.js";

const provider = "google-ai-ultra";
const envId = "host-fixture.apps.googleusercontent.com";
const yamlId = "yaml-fixture.apps.googleusercontent.com";
const settingsId = "settings-fixture.apps.googleusercontent.com";
const settingsSecret = "settings-secret-fixture";
const yamlSecret = "yaml-secret-fixture";
const envSecret = "env-secret-fixture";

function fixtureStore() {
	let record: CredentialRecord | undefined;
	const store: Pick<
		CredentialProvider,
		| "readRecord"
		| "describeRecord"
		| "modifyRecord"
		| "deleteRecord"
		| "resolve"
	> = {
		readRecord: async () => record,
		describeRecord: async () => ({
			configured: record !== undefined,
			writable: true,
		}),
		modifyRecord: async (_key, modify) => {
			record = await modify(record);
			return record;
		},
		deleteRecord: async () => {
			record = undefined;
		},
		resolve: async (ref) =>
			ref === "FIXTURE_GOOGLE_CLIENT_SECRET"
				? { value: yamlSecret, source: "fixture" }
				: undefined,
	};
	return store;
}

void test("Google OAuth settings are write-only, override YAML on reload, and can be cleared", async (t) => {
	accountHome();
	t.mock.method(globalThis, "fetch", async () => {
		throw new Error("Unexpected network call");
	});
	const environment = {
		GOOGLE_AI_ULTRA_APPROVED_CLIENT: "1",
		GOOGLE_AI_ULTRA_CLIENT_ID: envId,
		GOOGLE_AI_ULTRA_CLIENT_SECRET: envSecret,
	};
	for (const [key, value] of Object.entries(environment)) {
		const previous = process.env[key];
		process.env[key] = value;
		t.after(() => {
			if (previous === undefined) {
				delete process.env[key];
			} else {
				process.env[key] = previous;
			}
		});
	}
	const store = fixtureStore();
	const config: plugin.Config = {
		providers: [provider],
		googleAiUltra: {
			clientId: yamlId,
			clientSecretEnv: "FIXTURE_GOOGLE_CLIENT_SECRET",
		},
	};
	const mount = async (options: plugin.Config) => {
		const ctx = new Context();
		new LlmRuntime(ctx);
		const connection = createFakeConnection();
		ctx.provide("credentials", store);
		ctx.provide("connection", connection.connection);
		const runtime = ctx.plugin(plugin, options);
		t.after(() => runtime.dispose());
		await t.waitFor(() => assert.ok(connection.registered()), {
			timeout: 1000,
		});
		const call = async (method: string, payload: unknown = {}) => {
			const result = await connection.handler(method, payload, t.signal);
			const wire = JSON.stringify(result);
			for (const secret of [settingsSecret, yamlSecret, envSecret]) {
				assert.ok(!wire.includes(secret));
			}
			return result;
		};
		return { call, dispose: () => runtime.dispose() };
	};
	const first = await mount(config);
	assert.deepEqual(await first.call("googleOAuthGet"), {
		ok: true,
		value: {
			source: "yaml",
			configured: true,
			writable: true,
			overrideSaved: false,
			reloadRequired: false,
		},
	});
	assert.equal(
		(await first.call("googleOAuthSet", { clientId: settingsId })).ok,
		false,
	);
	assert.deepEqual(
		await first.call("googleOAuthSet", {
			clientId: settingsId,
			clientSecret: settingsSecret,
		}),
		{
			ok: true,
			value: {
				source: "settings",
				configured: true,
				writable: true,
				overrideSaved: true,
				reloadRequired: true,
			},
		},
	);
	await first.dispose();

	const reloaded = await mount(config);
	assert.deepEqual(await reloaded.call("googleOAuthGet"), {
		ok: true,
		value: {
			source: "settings",
			configured: true,
			writable: true,
			overrideSaved: true,
			reloadRequired: false,
		},
	});
	assert.deepEqual(await reloaded.call("googleOAuthSet", { clear: true }), {
		ok: true,
		value: {
			source: "yaml",
			configured: true,
			writable: true,
			overrideSaved: false,
			reloadRequired: true,
		},
	});
	await reloaded.dispose();

	const partial = await mount({
		providers: [provider],
		googleAiUltra: { clientId: yamlId },
	});
	assert.deepEqual(await partial.call("googleOAuthGet"), {
		ok: true,
		value: {
			source: "yaml",
			configured: false,
			writable: true,
			overrideSaved: false,
			reloadRequired: false,
		},
	});
	const status = await partial.call("status");
	assert.ok(
		status.ok &&
			typeof status.value === "object" &&
			status.value !== null &&
			"providers" in status.value,
	);
	assert.ok(!Object.hasOwn(status.value.providers as object, provider));
	await partial.dispose();

	delete process.env.GOOGLE_AI_ULTRA_APPROVED_CLIENT;
	const unapproved = await mount(config);
	assert.equal((await unapproved.call("googleOAuthGet")).ok, false);
	assert.equal(
		(
			await unapproved.call("googleOAuthSet", {
				clientId: settingsId,
				clientSecret: settingsSecret,
			})
		).ok,
		false,
	);
});
