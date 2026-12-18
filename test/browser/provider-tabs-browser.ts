import assert from "node:assert/strict";
import { readdir } from "node:fs/promises";
import { createRequire } from "node:module";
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
	plugins: {
		name: string;
		load(id: string): { code: string; moduleType: "js" } | null;
	}[];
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
	allTextContents(): Promise<string[]>;
	boundingBox(): Promise<Box>;
	check(): Promise<void>;
	click(): Promise<void>;
	count(): Promise<number>;
	evaluate<R>(fn: (element: HTMLElement) => R): Promise<Awaited<R>>;
	evaluate<R, A>(
		fn: (element: HTMLElement, arg: A) => R,
		arg: A,
	): Promise<Awaited<R>>;
	evaluateAll<R>(fn: (elements: HTMLElement[]) => R): Promise<Awaited<R>>;
	filter(options: { hasText?: string | RegExp; visible?: boolean }): Locator;
	first(): Locator;
	focus(): Promise<void>;
	getAttribute(name: string): Promise<string>;
	getByRole(role: string, options?: RoleOptions): Locator;
	getByText(text: string | RegExp, options?: TextOptions): Locator;
	hover(): Promise<void>;
	isDisabled(): Promise<boolean>;
	isEnabled(): Promise<boolean>;
	isVisible(): Promise<boolean>;
	locator(selector: string): Locator;
	press(key: string): Promise<void>;
	textContent(): Promise<string>;
	waitFor(options?: { state: "visible" | "hidden" }): Promise<void>;
}

interface Page {
	addScriptTag(options: { content: string }): Promise<void>;
	close(): Promise<void>;
	evaluate<R>(fn: () => R): Promise<Awaited<R>>;
	getByLabel(text: string, options?: TextOptions): Locator;
	getByRole(role: string, options?: RoleOptions): Locator;
	getByText(text: string | RegExp, options?: TextOptions): Locator;
	keyboard: { press(key: string): Promise<void> };
	locator(selector: string): Locator;
	mouse: { wheel(deltaX: number, deltaY: number): Promise<void> };
	on(event: "pageerror", listener: (error: Error) => void): void;
	once(
		event: "dialog",
		listener: (dialog: { accept(): Promise<void> }) => void,
	): void;
	setContent(html: string): Promise<void>;
	setDefaultTimeout(timeout: number): void;
	setViewportSize(size: Size): Promise<void>;
	waitForFunction(fn: () => unknown): Promise<void>;
	waitForFunction<A>(fn: (arg: A) => unknown, arg: A): Promise<void>;
}

interface Browser {
	close(): Promise<void>;
	newPage(options: { viewport: Size; reducedMotion: string }): Promise<Page>;
}

declare global {
	interface Window {
		releaseStatus: () => void;
		reopenSettings: () => void;
		settleStatus: (fail?: boolean) => void;
		releaseProxy: () => void;
		preparedReset?: unknown;
		consumedReset?: { ticket?: string };
		forcedRefresh?: { provider?: string; account?: string };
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
	input: "test/browser/provider-tabs-browser.fixture.tsx",
	resolve: {
		alias: {
			"react-dom/client": `${packagePath("react-dom")}/client.js`,
			"@deepseek-ai/dsh-client-ui-primitives/client": resolve(
				createRequire(import.meta.url).resolve(
					"@deepseek-ai/dsh-client-ui-primitives/package.json",
				),
				"../src/client/index.ts",
			),
		},
	},
	transform: {
		define: { "process.env.NODE_ENV": '"production"', "import.meta.env": "{}" },
	},
	plugins: [
		{
			name: "test-css",
			load(id) {
				return id.endsWith(".css")
					? { code: "export default {}", moduleType: "js" }
					: null;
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
	const errors: string[] = [];

	async function setup(
		width = 900,
		reducedMotion = "reduce",
		embedded = false,
	) {
		const page = await browser.newPage({
			viewport: { width, height: 900 },
			reducedMotion,
		});
		page.setDefaultTimeout(5000);
		page.on("pageerror", (error) => errors.push(error.message));
		await page.setContent(
			`<meta charset="utf-8"><style>body{margin:0;font:14px system-ui;--dsw-alias-label-primary:#111;--dsw-alias-bg-layer-3:#ddd;--dsw-alias-state-business-primary:#2455aa;--dsw-focus-ring-color:#2455aa}</style><div id="root"${embedded ? " data-embedded" : ""}></div>`,
		);
		await page.addScriptTag({ content: code });
		await page.getByRole("tablist").waitFor();
		return page;
	}

	const tab = (page: Page, name: string) =>
		page.getByRole("tab").filter({ hasText: name });
	const names = (page: Page) => page.getByRole("tab").allTextContents();

	async function selected(page: Page, name: string) {
		const active = tab(page, name);
		assert.equal(
			await active.getAttribute("aria-selected"),
			"true",
			`${name} is selected`,
		);
		assert.equal(await page.getByRole("tab", { selected: true }).count(), 1);
		const panelId = await active.getAttribute("aria-controls");
		assert.ok(panelId, "selected tab references a panel");
		const panel = page.locator('[role="tabpanel"]').filter({ visible: true });
		assert.equal(await panel.count(), 1, "exactly one panel is visible");
		assert.equal(await panel.getAttribute("id"), panelId);
		assert.equal(
			await panel.getAttribute("aria-labelledby"),
			await active.getAttribute("id"),
		);
		return panel;
	}

	async function settingsVisible(page: Page) {
		assert.equal(
			await page
				.getByLabel("Status-bar quota display", { exact: true })
				.isVisible(),
			true,
		);
		assert.equal(
			await page.getByLabel("Quota percentages", { exact: true }).isVisible(),
			true,
		);
		assert.equal(
			await page.getByText("Proxy", { exact: true }).isVisible(),
			true,
		);
		assert.equal(
			await page.getByRole("button", { name: "Configure…" }).isVisible(),
			true,
		);
	}

	const expected = [
		"Alpha",
		"Zulu",
		"GitHub Copilot",
		"GLM Coding Plan",
		"Google Antigravity",
		"Grok (X Premium)",
		"Kimi Code",
		"Qwen",
	];
	const reopenPage = await setup();
	const configure = reopenPage.getByRole("button", { name: "Configure…" });
	const visiblePanel = reopenPage.getByRole("tabpanel");
	const actionsDisabled = () =>
		visiblePanel.getByRole("button").first().isDisabled();
	assert.equal(
		await actionsDisabled(),
		true,
		"cold load blocks provider actions",
	);
	await reopenPage.evaluate(() => window.releaseStatus());
	await tab(reopenPage, "Alpha").waitFor();
	await reopenPage.getByText("claude@example.test", { exact: true }).waitFor();
	await reopenPage.evaluate(() => window.reopenSettings());
	await visiblePanel.getByText(/Checking…/).waitFor();
	assert.equal(
		await reopenPage
			.getByText("claude@example.test", { exact: true })
			.isVisible(),
		true,
	);
	assert.equal(
		await actionsDisabled(),
		true,
		"preview never enables provider actions",
	);
	assert.equal(
		await configure.isDisabled(),
		true,
		"proxy preview cannot open the editor",
	);
	assert.equal(
		await reopenPage.getByText(/proxy[.]example[.]test/).isVisible(),
		true,
	);
	await reopenPage.evaluate(() => window.releaseProxy());
	await reopenPage.waitForFunction(() =>
		[...document.querySelectorAll("button")].some(
			(button) => button.textContent === "Configure…" && !button.disabled,
		),
	);
	assert.equal(
		await actionsDisabled(),
		true,
		"proxy success does not unblock provider actions",
	);
	await reopenPage.evaluate(() => window.settleStatus(true));
	await reopenPage
		.getByText("Settings status unavailable", { exact: true })
		.filter({ visible: true })
		.waitFor();
	assert.equal(
		await actionsDisabled(),
		true,
		"failed reopen keeps provider actions disabled",
	);
	assert.equal(
		await reopenPage.getByText("claude@example.test", { exact: true }).count(),
		0,
	);
	await reopenPage.evaluate(() => window.reopenSettings());
	await reopenPage.evaluate(() => window.settleStatus());
	await tab(reopenPage, "Alpha").waitFor();
	assert.equal(
		await actionsDisabled(),
		false,
		"successful status enables provider actions",
	);
	assert.equal(
		await configure.isDisabled(),
		true,
		"provider success does not unblock the proxy editor",
	);
	await reopenPage.close();

	const page = await setup();
	await page.evaluate(() => window.releaseStatus());
	await tab(page, "Alpha").waitFor();
	assert.deepEqual(
		await names(page),
		expected,
		"connected first; names alphabetic within both groups",
	);
	await selected(page, "Alpha");
	await settingsVisible(page);
	const order = await page.evaluate(() => {
		const tabs = document.querySelector('[role="tablist"]');
		const quota = document.querySelector(
			'select[aria-label="Status-bar quota display"]',
		);
		const proxy = Array.from(document.querySelectorAll("button")).find(
			(el) => el.textContent.trim() === "Configure…",
		);
		return !!(
			tabs &&
			quota &&
			proxy &&
			tabs.compareDocumentPosition(quota) & Node.DOCUMENT_POSITION_FOLLOWING &&
			quota.compareDocumentPosition(proxy) & Node.DOCUMENT_POSITION_FOLLOWING
		);
	});
	assert.equal(
		order,
		true,
		"providers and accounts precede quota preferences; proxy is last",
	);
	await tab(page, "Zulu").click();
	const codex = await selected(page, "Zulu");
	const balance = codex.getByText("Credits: 12.5", { exact: true });
	const disclosure = codex
		.locator("summary")
		.filter({ hasText: "3 available resets" });
	await disclosure.waitFor();
	assert.match(await disclosure.textContent(), /Expand/);
	assert.ok(
		(await balance.boundingBox()).x <
			(
				await disclosure
					.getByText("3 available resets", { exact: true })
					.boundingBox()
			).x,
	);
	assert.equal(
		await codex
			.getByText(/^Expires /)
			.first()
			.isVisible(),
		false,
	);
	await disclosure.press("Enter");
	assert.match(await disclosure.textContent(), /Collapse/);
	const rows = codex.locator(".subscriptions-reset-row");
	assert.equal(await rows.count(), 3);
	const use = codex.getByRole("button", {
		name: "Use full reset…",
		exact: true,
	});
	assert.equal(await rows.first().getByRole("button").count(), 1);
	assert.equal(await use.isDisabled(), true);
	const expiry = await rows
		.first()
		.getByText(/^Expires /)
		.boundingBox();
	assert.equal(
		expiry.x,
		(await balance.boundingBox()).x,
		"expanded dates align with Credits",
	);
	assert.ok(
		expiry.x + expiry.width < (await use.boundingBox()).x,
		"action follows the expiry date",
	);
	await codex.getByRole("button", { name: "Refresh", exact: true }).click();
	await page.waitForFunction(
		() =>
			document
				.querySelector(".subscriptions-reset-row button")
				?.getAttribute("aria-disabled") === "false",
	);
	await use.click();
	const confirm = page
		.getByRole("dialog")
		.filter({ hasText: "Confirm full reset" });
	await confirm.waitFor();
	assert.deepEqual(await page.evaluate(() => window.preparedReset), {
		account: "codex",
	});
	const consume = confirm.getByRole("button", { name: "Consume 1 reset" });
	assert.equal(await consume.isDisabled(), true);
	assert.equal(await page.evaluate(() => window.consumedReset), undefined);
	await confirm.getByRole("checkbox").check();
	await consume.click();
	await page.waitForFunction(
		() => window.consumedReset?.ticket === "test-ticket",
	);
	await confirm.waitFor({ state: "hidden" });
	await disclosure.click();
	assert.match(await disclosure.textContent(), /Expand/);
	await tab(page, "Grok (X Premium)").click();
	let panel = await selected(page, "Grok (X Premium)");
	await settingsVisible(page);
	await panel.getByRole("button", { name: "Log in", exact: true }).click();
	await page.waitForFunction(
		() =>
			document.querySelector("[role=tab]")?.textContent?.includes("Alpha") &&
			document.querySelectorAll("[role=tab]")[1]?.textContent?.includes("Grok"),
	);
	assert.deepEqual(await names(page), [
		"Alpha",
		"Grok (X Premium)",
		"Zulu",
		"GitHub Copilot",
		"GLM Coding Plan",
		"Google Antigravity",
		"Kimi Code",
		"Qwen",
	]);
	panel = await selected(page, "Grok (X Premium)");
	const account = panel.getByText("grok@example.test");
	await account.waitFor();
	const header = panel.locator(".dsh-subscription-provider-header");
	const add = header.getByRole("button", { name: "Add account", exact: true });
	const manage = header.getByRole("button", { name: "Manage", exact: true });
	assert.equal(await add.locator("svg").count(), 1);
	assert.equal(await manage.locator("svg").count(), 1);
	assert.ok((await manage.boundingBox()).y < (await account.boundingBox()).y);
	const help = header.getByRole("button", {
		name: "About Add account",
		exact: true,
	});
	await help.click();
	const tip = page.getByRole("tooltip");
	await tip.waitFor({ state: "visible" });
	assert.match(await tip.textContent(), /Browser authorization signs in/);
	await page.keyboard.press("Escape");
	const refresh = panel.getByRole("button", { name: "Refresh", exact: true });
	assert.equal(await refresh.textContent(), "Refresh");
	assert.equal(await refresh.locator("svg").count(), 1);
	assert.equal(
		await refresh.evaluate((el) => getComputedStyle(el).borderTopColor),
		"rgba(0, 0, 0, 0)",
	);
	await refresh.click();
	await page.waitForFunction(
		() =>
			window.forcedRefresh?.provider === "grok" &&
			window.forcedRefresh?.account === "grok",
	);
	page.once("dialog", (dialog) => dialog.accept());
	await panel.getByRole("button", { name: "Log out", exact: true }).click();
	await page.waitForFunction(() =>
		document.querySelectorAll("[role=tab]")[1]?.textContent?.includes("Zulu"),
	);
	assert.deepEqual(await names(page), expected);
	await selected(page, "Grok (X Premium)");
	await settingsVisible(page);
	await page.close();

	const early = await setup();
	await tab(early, "Grok (X Premium)").click();
	await early.evaluate(() => window.releaseStatus());
	await tab(early, "Alpha").waitFor();
	assert.deepEqual(await names(early), expected);
	await selected(early, "Grok (X Premium)");
	await early.close();

	const narrow = await setup(280, "reduce", true);
	await narrow.evaluate(() => window.releaseStatus());
	await tab(narrow, "Alpha").waitFor();
	const list = narrow.getByRole("tablist");
	const left = narrow.getByRole("button", {
		name: "Scroll providers left",
		exact: true,
	});
	const right = narrow.getByRole("button", {
		name: "Scroll providers right",
		exact: true,
	});

	async function available(control: Locator) {
		return (await control.isVisible()) && (await control.isEnabled());
	}

	async function waitState(wantLeft: boolean, wantRight: boolean) {
		await narrow.waitForFunction(
			([l, r]) => {
				const buttons = Array.from(document.querySelectorAll("button"));
				const [leftOk, rightOk] = [
					"Scroll providers left",
					"Scroll providers right",
				].map((name) => {
					const el = buttons.find(
						(button) => button.getAttribute("aria-label") === name,
					);
					if (!el) {
						return false;
					}
					const style = getComputedStyle(el);
					const rect = el.getBoundingClientRect();
					return (
						style.visibility !== "hidden" &&
						style.display !== "none" &&
						rect.width > 0 &&
						rect.height > 0 &&
						!el.disabled &&
						el.getAttribute("aria-disabled") !== "true"
					);
				});
				return leftOk === l && rightOk === r;
			},
			[wantLeft, wantRight],
		);
		assert.equal(await available(left), wantLeft);
		assert.equal(await available(right), wantRight);
	}

	async function scrollToFraction(fraction: number) {
		await list.evaluate((el, value) => {
			el.scrollLeft = (el.scrollWidth - el.clientWidth) * value;
		}, fraction);
	}

	async function fullyVisible(name: string, focused = false) {
		const target = tab(narrow, name);
		await narrow.waitForFunction((label) => {
			const strip = document.querySelector('[role="tablist"]') as HTMLElement;
			const item = Array.from(strip.querySelectorAll('[role="tab"]')).find(
				(el) => el.textContent.trim() === label,
			) as Element;
			const a = strip.getBoundingClientRect();
			const b = item.getBoundingClientRect();
			return b.left >= a.left - 1 && b.right <= a.right + 1;
		}, name);
		const details = await target.evaluate((el) => {
			const style = getComputedStyle(el);
			const range = document.createRange();
			range.selectNodeContents(el);
			const box = el.getBoundingClientRect();
			const text = range.getBoundingClientRect();
			const strip = (
				el.closest('[role="tablist"]') as Element
			).getBoundingClientRect();
			const outset = Math.max(
				0,
				parseFloat(style.outlineOffset) + parseFloat(style.outlineWidth),
			);
			return {
				focused: el === document.activeElement,
				focusVisible: el.matches(":focus-visible"),
				ring:
					style.outlineStyle !== "none" &&
					parseFloat(style.outlineWidth) > 0 &&
					style.outlineColor !== "rgba(0, 0, 0, 0)",
				ringFits:
					box.left - outset >= strip.left - 1 &&
					box.right + outset <= strip.right + 1 &&
					box.top - outset >= strip.top - 1 &&
					box.bottom + outset <= strip.bottom + 1,
				textFits: text.left >= box.left - 1 && text.right <= box.right + 1,
				noEllipsis: style.textOverflow !== "ellipsis",
				noWrap: style.whiteSpace === "nowrap",
			};
		});
		assert.ok(
			details.textFits && details.noEllipsis && details.noWrap,
			`${name} label is not truncated or wrapped`,
		);
		if (focused) {
			assert.ok(
				details.focused &&
					details.focusVisible &&
					details.ring &&
					details.ringFits,
				`${name} has an unclipped visible keyboard focus ring`,
			);
		}
		await selected(narrow, name);
		const styles = await narrow.getByRole("tab").evaluateAll((els) =>
			els.map((el) => {
				const css = getComputedStyle(el);
				return {
					selected: el.getAttribute("aria-selected") === "true",
					background: css.backgroundColor,
					border: css.borderColor,
					weight: css.fontWeight,
				};
			}),
		);
		const active = styles.find(
			(style) => style.selected,
		) as (typeof styles)[number];
		const other = styles.find(
			(style) => !style.selected,
		) as (typeof styles)[number];
		assert.ok(
			active.background !== other.background ||
				active.border !== other.border ||
				active.weight !== other.weight,
			`${name} has a visible selected style`,
		);
	}

	const sizes = await list.evaluate((el) => ({
		scroll: el.scrollWidth,
		client: el.clientWidth,
	}));
	assert.ok(sizes.scroll > sizes.client, "narrow provider strip overflows");
	await scrollToFraction(0);
	await waitState(false, true);
	assert.equal(
		await right.evaluate((el) => el.tagName),
		"BUTTON",
		"right chevron is a native button",
	);
	await right.click();
	await narrow.waitForFunction(
		() =>
			(document.querySelector('[role="tablist"]') as HTMLElement).scrollLeft >
			0,
	);
	await selected(narrow, "Alpha");
	await scrollToFraction(0.5);
	await waitState(true, true);
	assert.equal(
		await left.evaluate((el) => el.tagName),
		"BUTTON",
		"left chevron is a native button",
	);
	await scrollToFraction(1);
	await waitState(true, false);
	await left.focus();
	await narrow.keyboard.press("Enter");
	await narrow.waitForFunction(() => {
		const el = document.querySelector('[role="tablist"]') as HTMLElement;
		return el.scrollLeft < el.scrollWidth - el.clientWidth - 1;
	});
	await selected(narrow, "Alpha");

	await scrollToFraction(0);
	await waitState(false, true);
	await list.hover();
	await narrow.mouse.wheel(100, 0);
	await narrow.waitForFunction(
		() =>
			(document.querySelector('[role="tablist"]') as HTMLElement).scrollLeft >
			0,
	);
	await waitState(true, true);
	await selected(narrow, "Alpha");

	await left.focus();
	await narrow.keyboard.press("Tab");
	assert.equal(
		await tab(narrow, "Alpha").evaluate((el) => el === document.activeElement),
		true,
		"Tab reaches the selected roving tab from the preceding chevron",
	);
	assert.equal(
		await narrow
			.getByRole("tab")
			.evaluateAll((els) => els.filter((el) => el.tabIndex === 0).length),
		1,
	);
	await narrow.keyboard.press("End");
	await fullyVisible("Qwen", true);
	await waitState(true, false);
	await narrow.keyboard.press("ArrowRight");
	await fullyVisible("Alpha", true);
	await narrow.keyboard.press("ArrowLeft");
	await fullyVisible("Qwen", true);
	await narrow.keyboard.press("Home");
	await fullyVisible("Alpha", true);
	await narrow.keyboard.press("ArrowRight");
	await fullyVisible("Zulu", true);
	for (const name of [
		"GitHub Copilot",
		"GLM Coding Plan",
		"Google Antigravity",
		"Grok (X Premium)",
		"Kimi Code",
		"Qwen",
	]) {
		await narrow.keyboard.press("ArrowRight");
		await fullyVisible(name, true);
	}
	await narrow.keyboard.press("Home");
	await narrow.keyboard.press("ArrowRight");
	await fullyVisible("Zulu", true);
	await settingsVisible(narrow);

	await narrow.setViewportSize({ width: 1440, height: 900 });
	await waitState(false, false);
	assert.equal(
		await list.evaluate((el) => el.scrollWidth <= el.clientWidth + 1),
		true,
		"wide provider strip fits",
	);
	await fullyVisible("Zulu", true);
	await tab(narrow, "Grok (X Premium)").click();
	await narrow.setViewportSize({ width: 280, height: 900 });
	await narrow.waitForFunction(() => {
		const el = document.querySelector('[role="tablist"]') as HTMLElement;
		return el.scrollWidth > el.clientWidth;
	});
	await fullyVisible("Grok (X Premium)");
	await scrollToFraction(0);
	await waitState(false, true);
	for (let steps = 0; steps < 10; steps++) {
		const { scrollLeft, maxScroll } = await list.evaluate((el) => ({
			scrollLeft: el.scrollLeft,
			maxScroll: el.scrollWidth - el.clientWidth,
		}));
		if (maxScroll - scrollLeft <= 1) {
			break;
		}
		await right.click();
		await narrow.waitForFunction(
			(prev: number) =>
				(document.querySelector('[role="tablist"]') as HTMLElement).scrollLeft >
				prev,
			scrollLeft,
		);
	}
	await waitState(true, false);
	for (let steps = 0; steps < 10; steps++) {
		const scrollLeft = await list.evaluate((el) => el.scrollLeft);
		if (scrollLeft <= 1) {
			break;
		}
		await left.click();
		await narrow.waitForFunction(
			(prev: number) =>
				(document.querySelector('[role="tablist"]') as HTMLElement).scrollLeft <
				prev,
			scrollLeft,
		);
	}
	await waitState(false, true);
	await tab(narrow, "Grok (X Premium)").click();
	await fullyVisible("Grok (X Premium)");
	await narrow
		.locator('[role="tabpanel"]')
		.filter({ visible: true })
		.getByRole("button", { name: "Log in", exact: true })
		.click();
	await narrow.waitForFunction(() =>
		document.querySelectorAll("[role=tab]")[1]?.textContent?.includes("Grok"),
	);
	await fullyVisible("Grok (X Premium)");
	await narrow.close();
	assert.deepEqual(errors, []);
	console.log("Provider tabs browser checks passed");
} finally {
	await browser.close();
}
