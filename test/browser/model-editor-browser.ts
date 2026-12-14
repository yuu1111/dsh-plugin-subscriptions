import assert from "node:assert/strict";
import { readdir, readFile } from "node:fs/promises";
import { resolve } from "node:path";
import { pathToFileURL } from "node:url";

interface Locator {
	first(): Locator;
	locator(selector: string): Locator;
	count(): Promise<number>;
	waitFor(options?: { state?: "visible" | "hidden" }): Promise<void>;
	click(): Promise<void>;
	focus(): Promise<void>;
	fill(value: string): Promise<void>;
	uncheck(): Promise<void>;
	isChecked(): Promise<boolean>;
	selectOption(value: string): Promise<unknown>;
	inputValue(): Promise<string>;
	textContent(): Promise<string | null>;
	allTextContents(): Promise<string[]>;
	getAttribute(name: string): Promise<string | null>;
	evaluate<R>(fn: (element: HTMLElement) => R): Promise<R>;
	evaluateAll<R>(fn: (elements: HTMLElement[]) => R): Promise<R>;
}

interface Page {
	locator(selector: string): Locator;
	getByRole(
		role: string,
		options?: { name?: string; exact?: boolean },
	): Locator;
	getByLabel(text: string, options?: { exact?: boolean }): Locator;
	on(event: "pageerror", listener: (error: Error) => void): unknown;
	setContent(html: string): Promise<void>;
	addStyleTag(options: { content: string }): Promise<unknown>;
	addScriptTag(options: { content: string }): Promise<unknown>;
	setViewportSize(size: { width: number; height: number }): Promise<void>;
	evaluate<R>(fn: () => R): Promise<R>;
	keyboard: { press(key: string): Promise<void> };
}

interface Browser {
	newPage(): Promise<Page>;
	close(): Promise<void>;
}

interface PlaywrightModule {
	chromium: {
		launch: (options: {
			headless: boolean;
			executablePath?: string;
		}) => Promise<Browser>;
	};
}

type BuildFile = { type: "chunk"; code: string } | { type: "asset" };

interface BuildOptions {
	input: string;
	plugins: { name: string; load(id: string): string | null }[];
	resolve: { alias: Record<string, string> };
	transform: { define: Record<string, string> };
	output: { format: "iife" };
	write: false;
}

interface RolldownModule {
	build: (options: BuildOptions) => Promise<{ output: BuildFile[] }>;
}

interface CollectResult {
	settings: {
		visibleModels: string[];
		contextWindows: Record<string, number>;
		tools: Record<string, boolean>;
		subagentSpeeds: Record<string, string>;
		modelDisplayNames: Record<string, string>;
	};
	efforts: { model: string; effort: string }[];
}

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

async function textOf(locator: Locator): Promise<string> {
	const text = await locator.textContent();
	if (text === null) {
		throw new Error("element has no text content");
	}
	return text;
}

function collect(page: Page): Promise<CollectResult | undefined> {
	return page.evaluate(() => {
		const state: Window & { collect?: () => CollectResult | undefined } =
			window;
		if (state.collect === undefined) {
			throw new Error("window.collect is not installed");
		}
		return state.collect();
	});
}

const bundle = await build({
	input: "test/browser/model-editor-browser.fixture.tsx",
	plugins: [
		{
			name: "test-css",
			load(id) {
				if (id.endsWith("Tooltip.module.css")) {
					return 'export default { bubble: "bubble", label: "label" }';
				}
				return id.endsWith(".css") ? "export default {}" : null;
			},
		},
	],
	resolve: {
		alias: { "react-dom/client": `${packagePath("react-dom")}/client.js` },
	},
	transform: { define: { "process.env.NODE_ENV": '"production"' } },
	output: { format: "iife" },
	write: false,
});
const chunk = bundle.output.find((file) => file.type === "chunk");
if (chunk?.type !== "chunk") {
	throw new Error("rolldown produced no chunk");
}
const browser = await chromium.launch({
	headless: true,
	...(process.env.PLAYWRIGHT_CHROMIUM_EXECUTABLE
		? { executablePath: process.env.PLAYWRIGHT_CHROMIUM_EXECUTABLE }
		: {}),
});
try {
	const page = await browser.newPage();
	const errors: string[] = [];
	page.on("pageerror", (error) => errors.push(error.message));
	await page.setContent('<div id="root"></div>');
	await page.addStyleTag({
		content: await readFile(
			"node_modules/@deepseek-ai/dsh-client-ui-primitives/lib/Tooltip.module.css",
			"utf8",
		),
	});
	await page.addScriptTag({
		content: chunk.code,
	});
	const heading = page.getByRole("heading", { name: "Edit model list" });
	const refresh = page.getByRole("button", { name: "Refresh", exact: true });
	assert.equal(await refresh.locator('svg[aria-hidden="true"]').count(), 1);
	assert.equal(
		await heading.evaluate(
			(el) =>
				el.parentElement ===
				document.querySelector("button.dsh-subscription-quiet")?.parentElement,
		),
		true,
		"refresh shares the heading row",
	);
	const buttons = page.locator("button[aria-expanded]");
	await buttons.first().waitFor();
	assert.deepEqual(
		await buttons.locator(".dsh-subscription-model-name").allTextContents(),
		["gone (Currently unavailable)", "Alpha", "Aardvark"],
	);
	assert.deepEqual(
		await buttons.locator(".dsh-subscription-model-id").allTextContents(),
		["ID: gone", "ID: alpha", "ID: beta"],
	);
	assert.deepEqual(
		await buttons.locator(".dsh-subscription-model-action").allTextContents(),
		["Expand", "Expand", "Expand"],
	);
	const rows = await buttons.evaluateAll((els) =>
		els.map((el) => {
			const row = el.parentElement;
			if (row === null) {
				throw new Error("model button has no row");
			}
			return row.getBoundingClientRect().top;
		}),
	);
	const [firstTop, secondTop] = rows;
	assert.ok(firstTop !== undefined && secondTop !== undefined);
	assert.ok(secondTop - firstTop <= 40, "collapsed rows remain compact");
	assert.deepEqual(
		await buttons.evaluateAll((els) =>
			els.map((el) => {
				const wrapper = el.parentElement?.parentElement;
				if (!wrapper) {
					throw new Error("model button has no wrapper");
				}
				return getComputedStyle(wrapper).borderBottomStyle;
			}),
		),
		["none", "none", "none"],
	);
	const visual = await buttons.first().evaluate((el) => {
		const css = getComputedStyle(el);
		const reference = document.createElement("div");
		reference.style.cssText = "display:flex;justify-content:flex-start";
		document.body.append(reference);
		const start = getComputedStyle(reference).justifyContent;
		reference.remove();
		return {
			startsAtLeft: css.justifyContent === start,
			border: css.borderTopWidth,
			align: css.textAlign,
		};
	});
	assert.deepEqual(visual, {
		startsAtLeft: true,
		border: "0px",
		align: "left",
	});
	const modelHelp = page.getByRole("button", { name: "About Edit model list" });
	await modelHelp.click();
	const modelTip = page.getByRole("tooltip");
	await modelTip.waitFor({ state: "visible" });
	assert.match(
		await textOf(modelTip),
		/Configure model visibility, default reasoning effort/,
	);
	assert.equal(
		await modelTip.evaluate((el) => !!el.closest("dialog:modal")),
		true,
	);
	assert.equal(
		await modelTip.evaluate((el) => {
			const r = el.getBoundingClientRect();
			const hit = document.elementFromPoint(
				r.x + r.width / 2,
				r.y + r.height / 2,
			);
			return hit === el || el.contains(hit);
		}),
		true,
	);
	await page.keyboard.press("Escape");
	await modelTip.waitFor({ state: "hidden" });
	const help = page.getByRole("button", { name: "About Provider tools" });
	await help.click();
	const tooltip = page.getByRole("tooltip");
	await tooltip.waitFor({ state: "visible" });
	assert.match(
		await textOf(tooltip),
		/Changes apply only to sessions created after saving/,
	);
	assert.equal(
		await tooltip.evaluate((el) => !!el.closest("dialog:modal")),
		true,
	);
	assert.equal(
		await tooltip.evaluate((el) => {
			const r = el.getBoundingClientRect();
			const hit = document.elementFromPoint(
				r.x + r.width / 2,
				r.y + r.height / 2,
			);
			return hit === el || el.contains(hit);
		}),
		true,
		"tooltip is visible and hit-testable above the modal",
	);
	await page.keyboard.press("Escape");
	const tools = page.locator(".dsh-subscription-tools");
	assert.equal(await tools.locator('label svg[aria-hidden="true"]').count(), 4);
	const toolLabels = [
		"Image generation",
		"Video generation",
		"Web search",
		"X search",
	];
	for (const label of toolLabels) {
		assert.equal(
			await page.getByRole("checkbox", { name: label }).isChecked(),
			true,
		);
	}
	await page.getByRole("checkbox", { name: "Video generation" }).uncheck();
	await page.setViewportSize({ width: 320, height: 800 });
	assert.equal(
		await tools.evaluate((el) => el.scrollWidth <= el.clientWidth),
		true,
	);
	const tops = await tools
		.locator("label")
		.evaluateAll((els) => els.map((el) => el.getBoundingClientRect().top));
	assert.ok(new Set(tops).size > 1, "tools wrap at narrow widths");
	await page.setViewportSize({ width: 1280, height: 720 });
	assert.equal(await page.getByLabel("Alpha Context (tokens)").count(), 0);
	const alpha = page.getByRole("button", { name: "Alpha", exact: true });
	assert.equal(
		await alpha.getAttribute("aria-describedby"),
		await alpha.locator(".dsh-subscription-model-id").getAttribute("id"),
	);
	assert.equal(
		await page
			.getByRole("checkbox", { name: "Alpha", exact: true })
			.getAttribute("aria-describedby"),
		await alpha.getAttribute("aria-describedby"),
	);
	await alpha.focus();
	await page.keyboard.press("Enter");
	assert.equal(await alpha.getAttribute("aria-expanded"), "true");
	assert.equal(
		await alpha.locator(".dsh-subscription-model-action").textContent(),
		"Collapse",
	);
	assert.equal(
		await alpha.locator(".dsh-subscription-model-id").textContent(),
		"ID: alpha",
	);
	assert.notEqual(
		await alpha.evaluate((el) => {
			const wrapper = el.parentElement?.parentElement;
			if (!wrapper) {
				throw new Error("model button has no wrapper");
			}
			return getComputedStyle(wrapper).borderBottomStyle;
		}),
		"none",
	);
	await page.getByLabel("Alpha Default reasoning effort").selectOption("high");
	await page.getByLabel("Alpha Context (tokens)").fill("invalid");
	const speedHelp = page.getByRole("button", {
		name: "About Alpha Subagent default speed",
		exact: true,
	});
	await speedHelp.click();
	const speedTip = page.getByRole("tooltip");
	await speedTip.waitFor({ state: "visible" });
	assert.match(
		await textOf(speedTip),
		/Applies to subsequent subagent requests/,
	);
	assert.equal(
		await speedTip.evaluate((el) => !!el.closest("dialog:modal")),
		true,
	);
	await speedHelp.click();
	await speedTip.waitFor({ state: "hidden" });
	await page
		.getByLabel("Alpha Subagent default speed", { exact: true })
		.selectOption("fast");
	await page.getByRole("checkbox", { name: "Alpha", exact: true }).uncheck();
	assert.equal(await alpha.getAttribute("aria-expanded"), "true");
	await alpha.click();
	await page.getByLabel("Filter models").fill("beta");
	await page
		.getByRole("button", { name: "Clear selection", exact: true })
		.click();
	assert.equal(
		await page
			.getByRole("checkbox", { name: "Aardvark", exact: true })
			.isChecked(),
		false,
	);
	await page.getByRole("button", { name: "Select all", exact: true }).click();
	await page.getByLabel("Filter models").fill("");
	assert.equal(
		await page
			.getByRole("checkbox", { name: "Alpha", exact: true })
			.isChecked(),
		true,
	);
	assert.equal(await alpha.getAttribute("aria-expanded"), "false");
	await page.getByLabel("Filter models").fill("beta");
	assert.equal(await collect(page), undefined);
	await alpha.waitFor();
	assert.equal(await page.getByLabel("Filter models").inputValue(), "beta");
	assert.equal(await alpha.getAttribute("aria-expanded"), "true");
	assert.equal(await page.getByRole("alert").count(), 1);
	assert.equal(
		await page.getByLabel("Alpha Context (tokens)").inputValue(),
		"invalid",
	);
	assert.equal(
		await page.getByLabel("Alpha Default reasoning effort").inputValue(),
		"high",
	);
	assert.equal(
		await page
			.getByLabel("Alpha Subagent default speed", { exact: true })
			.inputValue(),
		"fast",
	);
	await page.getByLabel("Filter models").fill("");
	await page.getByLabel("Alpha Context (tokens)").fill("150");
	await page.getByLabel("Alpha Model display name").fill("Zed");
	assert.deepEqual(
		await buttons.locator(".dsh-subscription-model-name").allTextContents(),
		["Zed", "Aardvark"],
	);
	await page.getByLabel("Filter models").fill("Zed");
	const rename = page.getByLabel("Alpha Model display name");
	await rename.fill("Omega");
	assert.equal(
		await rename.evaluate((el) => el === document.activeElement),
		true,
		"editing a filtered alias keeps focus",
	);
	assert.equal(await rename.inputValue(), "Omega");
	await rename.fill("Zed");
	await page.getByLabel("Filter models").fill("Aardvark");
	await page.getByLabel("Filter models").fill("");
	assert.equal(
		await page
			.getByRole("button", { name: "Zed", exact: true })
			.getAttribute("aria-expanded"),
		"true",
	);
	assert.equal(await page.evaluate(() => document.body.dataset.dirty), "true");
	const result = await collect(page);
	assert.ok(result !== undefined, "collect returns the validated settings");
	assert.deepEqual(result.settings.visibleModels, ["beta", "alpha"]);
	assert.deepEqual(result.settings.contextWindows, { alpha: 150 });
	assert.deepEqual(result.settings.tools, { video_generate: false });
	assert.deepEqual(result.settings.subagentSpeeds, { alpha: "fast" });
	assert.equal(result.settings.modelDisplayNames.alpha, "Zed");
	assert.deepEqual(result.efforts, [{ model: "alpha", effort: "high" }]);
	assert.deepEqual(errors, []);
	console.log("Model editor browser checks passed");
} finally {
	await browser.close();
}
