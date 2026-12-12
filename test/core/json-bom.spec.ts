import assert from "node:assert/strict";
import { mkdir, mkdtemp, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { test } from "node:test";
import { loadStore } from "../../src/auth/store-read.js";
import { proxyGetConfig } from "../../src/core/http.js";
import { catalogStore } from "../../src/providers/base/catalog-store.js";
import {
	defaultEffortOf,
	loadModelDefaults,
} from "../../src/settings/model-defaults.js";
import { ProviderSettingsStore } from "../../src/settings/provider-settings.js";

void test("BOM-bearing JSON loads through all five stores; malformed JSON still follows each store’s error path", async () => {
	const dir = await mkdtemp(join(tmpdir(), "subscriptions-bom-"));
	const prior = process.env.DSH_HOME;
	process.env.DSH_HOME = dir;
	const write = async (file: string, text: string) => {
		await mkdir(dirname(file), { recursive: true });
		await writeFile(file, `\uFEFF${text}`);
	};
	try {
		const auth = join(dir, "auth.json");
		await write(
			auth,
			JSON.stringify({
				codex: {
					default: "a",
					accounts: {
						a: {
							accessToken: "dummy",
							refreshToken: "dummy",
							accountId: "a",
							expiresAt: 1,
						},
					},
				},
			}),
		);
		assert.ok((await loadStore(auth)).codex?.accounts.a);
		await write(auth, "{");
		await assert.rejects(loadStore(auth));

		const settings = join(dir, "settings.json");
		await write(
			settings,
			JSON.stringify({
				providers: { grok: { displayName: "sample" } },
				toolHistory: [],
			}),
		);
		assert.equal(
			new ProviderSettingsStore(settings).get("grok").displayName,
			"sample",
		);
		await write(settings, "{");
		assert.throws(() => new ProviderSettingsStore(settings));

		const catalog = join(dir, "catalog.json");
		await write(
			catalog,
			JSON.stringify({ codex: { at: 1, models: [{ id: "m", name: "M" }] } }),
		);
		assert.equal(
			(await catalogStore("codex", catalog).load())?.models[0]?.id,
			"m",
		);
		await write(catalog, "{");
		assert.equal(await catalogStore("codex", catalog).load(), undefined);

		const root = join(dir, "plugins", "subscriptions");
		const defaults = join(root, "model-defaults.json");
		await write(defaults, JSON.stringify({ codex: { m: "high" } }));
		assert.equal(await loadModelDefaults(), undefined);
		assert.equal(defaultEffortOf("codex", "m"), "high");
		await write(defaults, "{");
		const reloaded: typeof import("../../src/settings/model-defaults.js") =
			await import(
				new URL(
					"../../src/settings/model-defaults.ts?malformed",
					import.meta.url,
				).href
			);
		assert.match(String(await reloaded.loadModelDefaults()), /not valid JSON/);

		const proxy = join(root, "proxy.json");
		await write(
			proxy,
			JSON.stringify({ enabled: false, url: "", bypass: ["example.invalid"] }),
		);
		assert.deepEqual((await proxyGetConfig()).bypass, ["example.invalid"]);
		await write(proxy, "{");
		const restarted: typeof import("../../src/core/http.js") = await import(
			new URL("../../src/core/http.ts?malformed", import.meta.url).href
		);
		assert.ok((await restarted.proxyGetConfig()).error);
	} finally {
		if (prior === undefined) {
			delete process.env.DSH_HOME;
		} else {
			process.env.DSH_HOME = prior;
		}
		await rm(dir, { recursive: true, force: true });
	}
});
