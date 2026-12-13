import assert from "node:assert/strict";
import { mkdtemp, readdir } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import { pathToFileURL } from "node:url";
import type { ConnectionRpcResult } from "@deepseek-ai/dsh-client-connection";
import type { SubscriptionsAuthController as AuthControllerType } from "../../src/auth/controller.js";
import type { ProviderStatus } from "../../src/auth/rpc-types.js";
import { isRecord } from "../../src/core/is-record.js";
import type { ProviderId } from "../../src/core/provider-id.js";
import type { ProviderUsage } from "../../src/core/usage-types.js";

interface Locator {
	locator(selector: string): Locator;
	filter(options: { hasText: string }): Locator;
	getByText(text: string, options?: { exact?: boolean }): Locator;
	getByRole(
		role: string,
		options?: { name?: string; exact?: boolean },
	): Locator;
	waitFor(options?: { state?: "visible" | "hidden" }): Promise<void>;
	click(): Promise<void>;
	textContent(): Promise<string | null>;
}

interface Page {
	locator(selector: string): Locator;
	getByRole(
		role: string,
		options?: { name?: string; exact?: boolean },
	): Locator;
	getByText(text: string, options?: { exact?: boolean }): Locator;
	setDefaultTimeout(timeout: number): void;
	on(event: "pageerror", listener: (error: Error) => void): unknown;
	goto(url: string): Promise<unknown>;
	waitForFunction(fn: () => boolean): Promise<unknown>;
	waitForTimeout(timeout: number): Promise<void>;
	keyboard: { press(key: string): Promise<void> };
}

interface Route {
	request(): { url(): string; postDataJSON(): unknown };
	fulfill(response: {
		json?: unknown;
		contentType?: string;
		body?: string;
	}): Promise<void>;
}

interface BrowserContext {
	route(url: string, handler: (route: Route) => Promise<void>): Promise<void>;
	newPage(): Promise<Page>;
	close(): Promise<void>;
}

interface Browser {
	newContext(): Promise<BrowserContext>;
	close(): Promise<void>;
}

interface PlaywrightModule {
	chromium: { launch(options: { headless: boolean }): Promise<Browser> };
}

type BuildFile = { type: "chunk"; code: string } | { type: "asset" };

interface BuildOptions {
	input: string;
	resolve: { alias: Record<string, string> };
	transform: { define: Record<string, string> };
	plugins: { name: string; load(id: string): string | null }[];
	output: { format: "iife" };
	write: false;
}

interface RolldownModule {
	build: (options: BuildOptions) => Promise<{ output: BuildFile[] }>;
}

interface UsageRequest {
	force: boolean;
	account: unknown;
	provider: unknown;
	result: ConnectionRpcResult<unknown>;
}

function isProviderUsage(value: unknown): value is ProviderUsage {
	return isRecord(value) && typeof value.supported === "boolean";
}

function usageOf(request: UsageRequest): ProviderUsage {
	const { result } = request;
	if (!result.ok || !isProviderUsage(result.value)) {
		throw new Error("usage request did not return a usage snapshot");
	}
	return result.value;
}

function lastOf(requests: UsageRequest[]): UsageRequest {
	const last = requests.at(-1);
	if (last === undefined) {
		throw new Error("no usage request was recorded");
	}
	return last;
}

function parseCall(value: unknown): { method: string; payload: unknown } {
	if (!isRecord(value) || typeof value.method !== "string") {
		throw new Error("invalid client-request envelope");
	}
	return { method: value.method, payload: value.payload };
}

async function textOf(locator: Locator): Promise<string> {
	const text = await locator.textContent();
	if (text === null) {
		throw new Error("element has no text content");
	}
	return text;
}

process.env.DSH_HOME = await mkdtemp(
	join(tmpdir(), "subscriptions-freshness-home-"),
);
delete process.env.DSH_PROFILE_DIR;
const { Context } = await import("@deepseek-ai/cordis");
const { SubscriptionsAuthController } = await import(
	"../../src/auth/controller.js"
);
const { PoolUsageTracker } = await import("../../src/providers/pool/usage.js");
const { OAuthEndpointError } = await import("../../src/core/oauth-error.js");
const { OAuthFlowManager } = await import("../../src/auth/oauth-flow.js");
const { DeviceFlowManager } = await import("../../src/auth/device-flow.js");
const { registerAuthRpc } = await import("../../src/auth/rpc.js");
const { noop } = await import("../support/noop.js");
const {
	createModelDefaultsController,
	createResetRedemption,
	createSpeedController,
} = await import("../../src/plugin/controllers.js");
const { createProviderSettingsController } = await import(
	"../../src/plugin/provider-settings.js"
);
const { createPool } = await import("../../src/plugin/pool.js");
const { createRuntime } = await import("../../src/plugin/runtime.js");
const { createSpeedState } = await import("../../src/plugin/speed.js");
const { resolveConfig } = await import("../../src/plugin/resolve-config.js");
const { createUsageTracking } = await import("../../src/plugin/usage.js");
const { createUsageHistoryController } = await import(
	"../../src/usage/usage-rpc.js"
);
const { ProviderSettingsStore } = await import(
	"../../src/settings/provider-settings.js"
);
const { createFakeConnection } = await import("../support/fake-connection.js");
const dependencies = await readdir("node_modules/.pnpm");
const packagePath = (name: string): string => {
	const entry = dependencies.find((item) => item.startsWith(`${name}@`));
	if (entry === undefined) {
		throw new Error(`Missing dependency: ${name}`);
	}
	return resolve("node_modules/.pnpm", entry, "node_modules", name);
};
const { build }: RolldownModule = await import(
	pathToFileURL(`${packagePath("rolldown")}/dist/index.mjs`).href
);
const { chromium }: PlaywrightModule = await import(
	pathToFileURL(`${process.env.PLAYWRIGHT_PATH}/index.mjs`).href
);
const result = await build({
	input: "test/browser/freshness-browser.fixture.tsx",
	resolve: {
		alias: { "react-dom/client": `${packagePath("react-dom")}/client.js` },
	},
	transform: {
		define: { "process.env.NODE_ENV": '"production"', "import.meta.env": "{}" },
	},
	plugins: [
		{
			name: "test-css",
			load(id) {
				return id.endsWith(".css") ? "export default {}" : null;
			},
		},
	],
	output: { format: "iife" },
	write: false,
});
const chunk = result.output.find((file) => file.type === "chunk");
if (chunk?.type !== "chunk") {
	throw new Error("rolldown produced no chunk");
}
const code = chunk.code;
const browser = await chromium.launch({ headless: true });
const evidence: unknown[] = [];
const usage = createUsageTracking(new Context(), noop);
try {
	for (const scenario of [
		"modern",
		"no-pool",
		"legacy",
		"unsupported",
		"empty-legacy",
		"failure",
		"legacy-cache",
		"stale-recovery",
		"multiple",
	]) {
		let fetches = 0;
		let failNow = false;
		const requests: UsageRequest[] = [];
		const fetchUsage = async (account: string): Promise<ProviderUsage> => {
			assert.ok(["account-a", "account-b"].includes(account));
			fetches++;
			if (scenario === "failure" || failNow) {
				throw new OAuthEndpointError(
					"Synthetic offline failure",
					429,
					undefined,
					scenario === "stale-recovery" ? 2000 : 60_000,
				);
			}
			return {
				supported: true,
				windows:
					scenario === "empty-legacy"
						? []
						: [
								{
									kind: "weekly",
									usedPercent: account === "account-a" ? 28 : 73,
								},
							],
			};
		};
		const tracker = new PoolUsageTracker((provider, account) =>
			provider === "codex" && scenario !== "unsupported"
				? () => fetchUsage(account)
				: undefined,
		);

		class Controller extends SubscriptionsAuthController {
			async status(provider: ProviderId): Promise<ProviderStatus> {
				return {
					busy: false,
					accounts:
						provider === "codex"
							? [
									{
										key: "account-a",
										account: "A (synthetic)",
										isDefault: true,
									},
									...(scenario === "multiple"
										? [
												{
													key: "account-b",
													account: "B (synthetic)",
													isDefault: false,
												},
											]
										: []),
								]
							: [],
				};
			}

			async usage(
				...args: Parameters<AuthControllerType["usage"]>
			): Promise<ProviderUsage> {
				const usage = await super.usage(...args);
				if (scenario.endsWith("legacy") || scenario.startsWith("legacy")) {
					const {
						fetchedAt: _fetchedAt,
						staleAt: _staleAt,
						stale: _stale,
						refreshFailed: _refreshFailed,
						retryAt: _retryAt,
						...legacy
					} = usage;
					return legacy;
				}
				return usage;
			}
		}

		const fake = createFakeConnection();
		const ctx = new Context();
		ctx.provide("connection", fake.connection);
		const preferences = new ProviderSettingsStore();
		const speed = createSpeedState(ctx, preferences);
		const runtime = createRuntime(
			ctx,
			{},
			resolveConfig({}),
			preferences,
			speed,
			usage,
		);
		const pool = createPool(runtime, usage);
		if (scenario !== "no-pool") {
			runtime.poolUsage = tracker;
		}
		runtime.usageFetchers.codex = fetchUsage;
		const flows = new OAuthFlowManager();
		const controller = new Controller(
			flows,
			new DeviceFlowManager(),
			runtime.authChanged,
			runtime.resolveAttachments,
			runtime.usageFetchers,
			runtime.poolUsage,
			undefined,
			{},
			createResetRedemption(runtime, usage),
			(provider, account) => runtime.poolHealth?.clear(provider, account),
			(provider) => preferences.providerEnabled(provider),
		);
		registerAuthRpc(
			ctx,
			controller,
			createSpeedController(runtime, speed),
			{
				get: async () => ({
					enabled: false,
					url: "",
					bypass: [],
					passwordSet: false,
				}),
				set: () => Promise.reject(new Error("proxy is not used here")),
				test: () => Promise.reject(new Error("proxy is not used here")),
			},
			createModelDefaultsController(runtime, pool.poolTierIds),
			createProviderSettingsController(runtime, { flows, ...pool }),
			createUsageHistoryController(usage.usageService, async () => []),
		);
		const context = await browser.newContext();
		const errors: string[] = [];
		await context.route("**/*", async (route) => {
			const path = new URL(route.request().url()).pathname;
			if (path.startsWith("/api/")) {
				const { method, payload } = parseCall(route.request().postDataJSON());
				const result = await fake.handler(
					method.replace("subscriptions-auth.", ""),
					payload,
					new AbortController().signal,
				);
				if (method.endsWith(".usage")) {
					const body = isRecord(payload) ? payload : {};
					requests.push({
						force: body.force === true,
						account: body.account,
						provider: body.provider,
						result,
					});
				}
				await route.fulfill({
					json: { type: "server-response", rpcId: "browser-test", result },
				});
			} else {
				await route.fulfill({
					contentType: path === "/app.js" ? "text/javascript" : "text/html",
					body:
						path === "/app.js"
							? code
							: '<meta charset="utf-8"><div id="root"></div><script src="/app.js"></script>',
				});
			}
		});
		const page = await context.newPage();
		page.setDefaultTimeout(10000);
		page.on("pageerror", (error) => errors.push(error.message));
		await page.goto("http://freshness.test/");
		const card = page
			.getByRole("tabpanel")
			.filter({ hasText: "Codex (ChatGPT)" });
		await page.getByText("A (synthetic)", { exact: true }).waitFor();
		await page.waitForFunction(
			() => !document.querySelector('[role="tabpanel"] button[disabled]'),
		);
		const accountA = card
			.getByText("A (synthetic)", { exact: true })
			.locator("xpath=../..");
		const refresh = accountA.getByRole("button", {
			name: "Refresh",
			exact: true,
		});
		if (scenario === "legacy-cache" || scenario === "stale-recovery") {
			failNow = true;
		}
		if (scenario !== "unsupported") {
			await refresh.waitFor();
			const count = requests.length;
			await refresh.click();
			await page.waitForFunction(
				() => !document.querySelector('[role="tabpanel"] button[disabled]'),
			);
			assert.ok(
				requests
					.slice(count)
					.some(
						(request) =>
							request.force === true &&
							request.account === "account-a" &&
							request.provider === "codex",
					),
			);
		}
		const badge = page.locator("[data-composer-stats] button");
		await badge.click();
		const panel = page.getByRole("dialog", {
			name: "Subscription usage",
			exact: true,
		});
		await panel.waitFor();
		const cardText = await textOf(card);
		const panelText = await textOf(panel);
		const lastRequest = lastOf(requests);
		const last = lastRequest.result;
		const lastUsage = usageOf(lastRequest);
		evidence.push({
			scenario,
			fetches,
			forced: requests.filter((x) => x.force).length,
			response: last,
			settingsUnknown: cardText.includes("Freshness unknown"),
			badgeUnknown: panelText.includes("Freshness unknown"),
			settingsText: cardText,
			badgeText: panelText,
		});
		if (scenario === "modern" || scenario === "no-pool") {
			assert.ok((lastUsage.fetchedAt ?? 0) > 0);
			assert.match(cardText, /Fetched:/);
			assert.match(panelText, /Fetched:/);
			assert.doesNotMatch(cardText + panelText, /Freshness unknown/);
			assert.ok(fetches >= 2, "manual refresh reaches synthetic upstream");
		} else if (scenario === "failure") {
			assert.equal(fetches, 1, "force never bypasses endpoint cooldown");
			assert.match(cardText, /Usage lookup failed/);
			assert.match(panelText, /Quota refresh failed; no previous quota data/);
		} else if (scenario.startsWith("legacy")) {
			assert.match(cardText, /Response received:/);
			assert.match(panelText, /Response received:/);
			assert.match(cardText + panelText, /quota update time was not provided/);
			assert.doesNotMatch(cardText + panelText, /Fetched:|Freshness unknown/);
			assert.equal(
				lastUsage.fetchedAt,
				undefined,
				"do not invent server timestamps",
			);
			if (scenario === "legacy-cache") {
				assert.equal(
					fetches,
					2,
					"old backend silently returns last snapshot during cooldown",
				);
			}
		} else if (scenario === "unsupported") {
			assert.equal(fetches, 0);
			assert.match(cardText, /Quota queries are not supported/);
			assert.match(panelText, /Quota queries are not supported/);
			assert.doesNotMatch(
				cardText + panelText,
				/Freshness unknown|Response received:/,
			);
		} else if (scenario === "empty-legacy") {
			assert.match(cardText, /No usage windows reported/);
			assert.match(panelText, /No usage windows reported/);
			assert.doesNotMatch(
				cardText + panelText,
				/Freshness unknown|Response received:/,
			);
		} else if (scenario === "stale-recovery") {
			assert.equal(fetches, 2);
			const firstRequest = requests.find((request) => request.result.ok);
			assert.ok(firstRequest !== undefined, "an earlier request succeeded");
			const first = usageOf(firstRequest);
			assert.equal(lastUsage.fetchedAt, first.fetchedAt);
			assert.equal(lastUsage.refreshFailed, true);
			assert.match(
				cardText + panelText,
				/Last known usage; refresh unavailable/,
			);
			await page.keyboard.press("Escape");
			const before = fetches;
			await refresh.click();
			await page.waitForFunction(
				() => !document.querySelector('[role="tabpanel"] button[disabled]'),
			);
			assert.equal(
				fetches,
				before,
				"second force cannot bypass failure cooldown",
			);
			failNow = false;
			await page.waitForTimeout(
				Math.max(0, (lastUsage.retryAt ?? 0) - Date.now()) + 20,
			);
			await refresh.click();
			await page.waitForFunction(
				() => !document.querySelector('[role="tabpanel"] button[disabled]'),
			);
			await badge.click();
			await panel.waitFor();
			assert.doesNotMatch(
				await textOf(panel),
				/refresh unavailable|Freshness unknown/,
			);
			assert.ok(
				(usageOf(lastOf(requests)).fetchedAt ?? 0) > (first.fetchedAt ?? 0),
			);
		} else if (scenario === "multiple") {
			assert.match(await textOf(badge), /2 signed-in accounts/);
			assert.match(panelText, /A \(synthetic\)/);
			assert.match(panelText, /B \(synthetic\)/);
			assert.match(panelText, /28% used/);
			assert.match(panelText, /73% used/);
			assert.equal(requests.filter((request) => request.force).length, 1);
			assert.equal(
				requests.find((request) => request.force)?.account,
				"account-a",
			);
		}
		assert.deepEqual(errors, []);
		await context.close();
	}
	console.log(JSON.stringify(evidence, null, 2));
} finally {
	await browser.close();
	usage.usageService.dispose();
	await usage.usageStore.dispose();
}
