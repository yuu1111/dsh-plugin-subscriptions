// Optional offline UI check: PLAYWRIGHT_PATH=/path/to/playwright node --import tsx test/browser/subscription-usage-browser.ts
// No running DSH server, real accounts, credentials, screenshots or model writes.
import assert from "node:assert/strict";
import { readdir } from "node:fs/promises";
import { resolve } from "node:path";
import { pathToFileURL } from "node:url";

interface OutputChunk {
	type: string;
	code: string;
}

interface BuildOptions {
	input: string;
	resolve: { alias: Record<string, string> };
	transform: { define: Record<string, string> };
	plugins: { name: string; load(id: string): string | null }[];
	output: { format: "iife" };
	write: false;
}

interface BuildResult {
	output: OutputChunk[];
}

interface LaunchOptions {
	headless: boolean;
	executablePath?: string;
}

interface Size {
	width: number;
	height: number;
}

interface RoleOptions {
	name?: string;
	exact?: boolean;
	selected?: boolean;
}

interface TextOptions {
	exact?: boolean;
}

interface Box {
	x: number;
	y: number;
	width: number;
	height: number;
}

interface Locator {
	all(): Promise<Locator[]>;
	allTextContents(): Promise<string[]>;
	boundingBox(): Promise<Box | null>;
	click(): Promise<void>;
	count(): Promise<number>;
	filter(options: { hasText: string | RegExp }): Locator;
	first(): Locator;
	getByRole(role: string, options?: RoleOptions): Locator;
	getByText(text: string | RegExp, options?: TextOptions): Locator;
	inputValue(): Promise<string>;
	locator(selector: string): Locator;
	selectOption(value: string): Promise<void>;
	textContent(): Promise<string>;
	waitFor(options?: { state: "detached" }): Promise<void>;
}

interface Route {
	fulfill(response: {
		status: number;
		contentType: string;
		body: string;
	}): Promise<void>;
	request(): { url(): string };
}

interface Page {
	evaluate<R>(fn: () => R): Promise<Awaited<R>>;
	getByRole(role: string, options?: RoleOptions): Locator;
	goto(url: string): Promise<void>;
	keyboard: { press(key: string): Promise<void> };
	locator(selector: string): Locator;
	on(event: "pageerror", listener: (error: Error) => void): void;
	reload(): Promise<void>;
	setDefaultTimeout(timeout: number): void;
	setViewportSize(size: Size): Promise<void>;
	viewportSize(): Size | null;
	waitForFunction(fn: () => unknown): Promise<void>;
	waitForFunction<A>(fn: (arg: A) => unknown, arg: A): Promise<void>;
}

interface BrowserContext {
	newPage(): Promise<Page>;
	route(url: string, handler: (route: Route) => Promise<void>): Promise<void>;
}

interface Browser {
	close(): Promise<void>;
	newContext(options: { viewport: Size }): Promise<BrowserContext>;
}

declare global {
	interface Window {
		savedSetItem: Storage["setItem"];
	}
}

const dependencies = await readdir("node_modules/.pnpm");
const packagePath = (name: string) =>
	resolve(
		"node_modules/.pnpm",
		dependencies.find((entry) => entry.startsWith(`${name}@`)) as string,
		"node_modules",
		name,
	);
const { build }: { build: (options: BuildOptions) => Promise<BuildResult> } =
	await import(pathToFileURL(`${packagePath("rolldown")}/dist/index.mjs`).href);
const {
	chromium,
}: { chromium: { launch: (options: LaunchOptions) => Promise<Browser> } } =
	await import(pathToFileURL(`${process.env.PLAYWRIGHT_PATH}/index.mjs`).href);
const result = await build({
	input: "test/browser/subscription-usage-browser.fixture.tsx",
	resolve: {
		alias: { "react-dom/client": `${packagePath("react-dom")}/client.js` },
	},
	transform: { define: { "process.env.NODE_ENV": '"production"' } },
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
const code = (
	result.output.find((file) => file.type === "chunk") as OutputChunk
).code;
const browser = await chromium.launch({
	headless: true,
	...(process.env.PLAYWRIGHT_CHROMIUM_EXECUTABLE
		? { executablePath: process.env.PLAYWRIGHT_CHROMIUM_EXECUTABLE }
		: {}),
});
try {
	const context = await browser.newContext({
		viewport: { width: 900, height: 900 },
	});
	await context.route("**/*", (route) =>
		route.fulfill({
			status: 200,
			contentType: route.request().url().endsWith("/app.js")
				? "text/javascript; charset=utf-8"
				: "text/html; charset=utf-8",
			body: route.request().url().endsWith("/app.js")
				? code
				: '<!doctype html><meta charset="utf-8"><div id="root"></div><script src="/app.js"></script>',
		}),
	);
	const page = await context.newPage();
	const errors: string[] = [];
	page.on("pageerror", (error) => {
		errors.push(error.message);
		console.error(error.message);
	});
	await page.goto("http://subscription-usage.test/");
	const control = page.getByRole("combobox", {
		name: "Status-bar quota display",
		exact: true,
	});
	const badge = page.locator("[data-composer-stats] button");
	const title = "Subscription usage";
	const panel = page.getByRole("dialog", { name: title, exact: true });
	await control.waitFor();
	await page.waitForFunction(
		() => Number(document.documentElement.dataset.modelReads) >= 2,
	);
	assert.equal(
		await badge.count(),
		0,
		"no unrelated provider without view history",
	);
	const choose = async (name: string, provider: string) => {
		const reads = await page.evaluate(() =>
			Number(document.documentElement.dataset.modelReads),
		);
		await page.getByRole("button", { name, exact: true }).click();
		await page.waitForFunction(
			({ reads, provider }: { reads: number; provider: string }) =>
				Number(document.documentElement.dataset.modelReads) > reads &&
				document.documentElement.dataset.lastRead === provider,
			{ reads, provider },
		);
	};
	for (const [name, provider, expected] of [
		["codex", "codex", "Codex"],
		["grok", "grok", "Grok"],
		["antigravity", "antigravity", "Antigravity"],
	] as [string, string, string][]) {
		await choose(name, provider);
		await badge.waitFor();
		assert.equal(await badge.count(), 1);
		assert.match(await badge.textContent(), new RegExp(`^${expected} .*%`));
		assert.equal((await badge.textContent()).includes("|"), false);
		// A non-subscription model hides the pill instead of keeping the last subscription.
		await choose("api", "deepseek");
		await badge.waitFor({ state: "detached" });
		assert.equal(
			await badge.count(),
			0,
			`${expected} is not left on screen after an API model`,
		);
	}
	await choose("grok", "grok");
	await page.getByRole("button", { name: "Rename Grok", exact: true }).click();
	assert.match(await badge.textContent(), /^我的 Grok /);
	await badge.click();
	await panel.waitFor();
	const assertPanelInsideViewport = async () => {
		const box = await panel.boundingBox();
		const viewport = page.viewportSize();
		assert.ok(
			box &&
				viewport &&
				box.x >= 11 &&
				box.y >= 11 &&
				box.x + box.width <= viewport.width - 11 &&
				box.y + box.height <= viewport.height - 11,
		);
	};
	await assertPanelInsideViewport();
	await page.setViewportSize({ width: 360, height: 720 });
	await page.waitForFunction(() => {
		const box = document
			.querySelector("[role=dialog]")
			?.getBoundingClientRect();
		return (
			box &&
			box.left >= 11 &&
			box.top >= 11 &&
			box.right <= innerWidth - 11 &&
			box.bottom <= innerHeight - 11
		);
	});
	await assertPanelInsideViewport();
	await page.setViewportSize({ width: 900, height: 900 });
	assert.match(
		await panel.locator("section").first().textContent(),
		/^我的 Grok/,
	);
	await page.keyboard.press("Escape");
	await page.getByRole("button", { name: "Reset Grok", exact: true }).click();
	assert.match(await badge.textContent(), /^Grok /);
	await choose("antigravity", "antigravity");
	console.log(
		"40%: single-provider selection and non-subscription hiding verified",
	);
	await badge.click();
	await panel.waitFor();
	const anti = panel.locator("section").filter({ hasText: "Antigravity" });
	// The dialog follows the subscription the badge shows: first, with its model previewed.
	assert.match(
		await panel.locator("section").first().textContent(),
		/^Antigravity/,
	);
	assert.equal(await anti.getByText("current", { exact: true }).count(), 1);
	assert.equal(await anti.locator("dt:visible").count(), 1);
	assert.match(
		await anti.locator("dt:visible").textContent(),
		/gemini-model-29/,
	);
	await anti.locator("summary").click();
	assert.equal(await anti.locator("dt:visible").count(), 30);
	await page.keyboard.press("Escape");
	await panel.waitFor({ state: "detached" });
	await badge.click();
	await panel.waitFor();
	assert.equal(await anti.locator("dt:visible").count(), 1);
	assert.match(
		await anti.locator("dt:visible").textContent(),
		/gemini-model-29/,
	);
	// Opening the dialog rereads visibility; both accounts and disclosure counts
	// must use filtered windows, even when quota requests fall back to cached data.
	const reopenAfter = async (name: string) => {
		await page.keyboard.press("Escape");
		await panel.waitFor({ state: "detached" });
		await page.getByRole("button", { name, exact: true }).click();
		await badge.click();
		await panel.waitFor();
	};
	const waitGoogleRows = async (count: number) => {
		await page.waitForFunction((count: number) => {
			const section = Array.from(
				document.querySelectorAll('[role="dialog"] section'),
			).find((node) => node.textContent.startsWith("Antigravity"));
			return section?.querySelectorAll("dt").length === count;
		}, count);
	};
	await reopenAfter("Select Google models");
	await waitGoogleRows(4);
	assert.equal(
		await anti.locator("dt:visible").count(),
		2,
		"each account previews only the selected current model",
	);
	assert.equal(await anti.locator("summary").count(), 2);
	for (const summary of await anti.locator("summary").all()) {
		await summary.click();
	}
	assert.equal(await anti.locator("dt:visible").count(), 4);
	assert.ok(
		(await anti.locator("dt").allTextContents()).every((text) =>
			/gemini-model-(29|2)(?: ·|$)/.test(text),
		),
	);
	assert.equal(
		await panel
			.locator("section")
			.filter({ hasText: "Codex" })
			.locator("dt")
			.count(),
		1,
	);
	await reopenAfter("Hide current Google model");
	await waitGoogleRows(2);
	assert.equal(
		await anti.locator("dt:visible").count(),
		0,
		"hidden current model must not bypass the filter",
	);
	assert.match(await badge.textContent(), /2 signed-in accounts/);
	await reopenAfter("Clear Google models");
	await waitGoogleRows(0);
	assert.equal(
		await anti
			.getByText("No quota windows match the selected models.", { exact: true })
			.count(),
		2,
	);
	assert.equal(await anti.locator("summary").count(), 0);
	await page.keyboard.press("Escape");
	await page
		.getByRole("button", { name: "Fail Google usage", exact: true })
		.click();
	await page
		.getByRole("button", { name: "Show all Google models", exact: true })
		.click();
	await badge.click();
	await waitGoogleRows(60);
	assert.match(await badge.textContent(), /2 signed-in accounts/);
	assert.match(
		await anti.textContent(),
		/29% used/,
		"raw cached quotas survive hiding and can be restored after a failed fetch",
	);
	assert.match(
		await anti.textContent(),
		/Last known usage; refresh unavailable/,
	);
	console.log(
		"Google visibility: previews, expanded counts, multiple accounts, empty selection and raw-cache recovery verified",
	);
	// Change the preference from a second tab while the quota dialog is open.
	const other = await context.newPage();
	await other.goto("http://subscription-usage.test/");
	const otherControl = other.getByRole("combobox", {
		name: "Status-bar quota display",
		exact: true,
	});
	await otherControl.selectOption("hidden");
	await badge.waitFor({ state: "detached" });
	await panel.waitFor({ state: "detached" });
	assert.equal(await control.inputValue(), "hidden");
	await page.reload();
	await control.waitFor();
	assert.equal(await control.inputValue(), "hidden");
	await choose("codex", "codex");
	assert.equal(await badge.count(), 0);
	// A page that loads hidden never asks for usage; showing it refreshes at once.
	assert.equal(
		await page.evaluate(() => document.documentElement.dataset.statusCalls),
		undefined,
	);
	await control.selectOption("recent");
	await badge.waitFor();
	assert.equal(
		await page.getByRole("dialog").count(),
		0,
		"unhiding does not reopen the previous dialog",
	);
	await page.waitForFunction(
		() => localStorage.getItem("dsh.subscriptions.usageBadgeMode") === "recent",
	);
	console.log(
		"70%: compact Antigravity, cross-tab hiding and persisted preference verified",
	);
	await page.evaluate(() => {
		window.savedSetItem = (
			Object.getOwnPropertyDescriptor(
				Storage.prototype,
				"setItem",
			) as PropertyDescriptor
		).value;
		Storage.prototype.setItem = function (key, value) {
			if (key === "dsh.subscriptions.usageBadgeMode") {
				throw new DOMException("full", "QuotaExceededError");
			}
			return window.savedSetItem.call(this, key, value);
		};
	});
	await control.selectOption("hidden");
	await page.getByRole("alert").waitFor();
	assert.equal(await control.inputValue(), "recent");
	assert.equal(await badge.count(), 1);
	await page.evaluate(() => {
		Storage.prototype.setItem = window.savedSetItem;
	});
	await control.selectOption("hidden");
	await page.getByRole("alert").waitFor({ state: "detached" });
	await page.getByRole("button", { name: "Locale", exact: true }).click();
	await page
		.getByRole("combobox", { name: "状态栏额度显示", exact: true })
		.waitFor();
	await page.setViewportSize({ width: 360, height: 720 });
	assert.equal(
		await page.evaluate(
			() => document.documentElement.scrollWidth <= innerWidth,
		),
		true,
	);
	assert.deepEqual(errors, []);
	console.log(
		"100%: offline badge browser checks passed, including storage errors and bilingual setting",
	);
} finally {
	await browser.close();
}
