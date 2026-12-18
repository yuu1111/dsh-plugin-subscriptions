import assert from "node:assert/strict";
import { test } from "node:test";
import { act, createElement } from "react";
import { renderToStaticMarkup } from "react-dom/server";
import { UsageBadgeDisplaySetting } from "../../src/client/components/badge/UsageBadgeDisplaySetting.js";
import { en } from "../../src/client/i18n/en.js";
import { ja } from "../../src/client/i18n/ja.js";
import { zh } from "../../src/client/i18n/zh.js";
import {
	readSidebarEntry,
	setQuotaDisplayMode,
	setSidebarEntry,
	setUsageBadgeMode,
	subscribeSidebarEntry,
	useQuotaDisplayMode,
	useUsageBadgeMode,
} from "../../src/client/state/usage-badge-preferences.js";
import { setupDom } from "../support/dom.js";
import { noop } from "../support/noop.js";

const key = "dsh.subscriptions.usageBadgeMode";

/**
 * `Reflect.apply` も型アサーションも呼び出し先の型を検査できなくするため、設定メソッド自体を検査できる双変のメソッド型を使う
 */
interface UncheckedSetter {
	call(mode: string): void;
}

const uncheckedUsageBadge: UncheckedSetter["call"] = setUsageBadgeMode;
const uncheckedQuota: UncheckedSetter["call"] = setQuotaDisplayMode;
const uncheckedSidebar: UncheckedSetter["call"] = setSidebarEntry;

class Browser extends EventTarget {
	values = new Map<string, string>();
	localStorage = {
		getItem: (name: string): string | null => this.values.get(name) ?? null,
		setItem: (name: string, value: string): void => {
			this.values.set(name, value);
		},
	};
}

function withBrowser(run: (browser: Browser) => void): void {
	const original = Object.getOwnPropertyDescriptor(globalThis, "window");
	const browser = new Browser();
	Object.defineProperty(globalThis, "window", {
		configurable: true,
		value: browser,
	});
	try {
		run(browser);
	} finally {
		if (original === undefined) {
			Reflect.deleteProperty(globalThis, "window");
		} else {
			Object.defineProperty(globalThis, "window", original);
		}
	}
}

void test("display preference defaults safely without a browser and renders bilingual settings", () => {
	assert.equal(
		renderToStaticMarkup(createElement(Modes)),
		"<output>recent:used</output>",
	);
	assert.equal(readSidebarEntry(), "shown");
	for (const dictionary of [en, zh, ja]) {
		const html = renderToStaticMarkup(
			createElement(UsageBadgeDisplaySetting, { t: (key) => dictionary[key] }),
		);
		assert.ok(html.includes(dictionary.usageBadgeDisplay));
		assert.ok(html.includes(dictionary.usageBadgeDisplayHidden));
		assert.ok(html.includes(dictionary.usageBadgeDisplayRecent));
		assert.ok(html.includes(dictionary.sidebarEntry));
		assert.ok(html.includes(dictionary.sidebarEntryShown));
		assert.ok(html.includes(dictionary.sidebarEntryHidden));
		assert.ok(html.includes(dictionary.usageBadgeStyle));
		assert.ok(html.includes(dictionary.usageBadgeStyleCompact));
		assert.ok(
			html.includes(
				`<option value="text" selected="">${dictionary.usageBadgeStyleText}</option>`,
			),
		);
		assert.ok(!html.includes(dictionary.usageBadgeBudget));
		assert.ok(!html.includes(dictionary.openUsageDashboard));
		assert.ok(html.includes("<label"));
	}
	for (const dictionary of [en, zh, ja]) {
		const html = renderToStaticMarkup(
			createElement(UsageBadgeDisplaySetting, {
				t: (key) => dictionary[key],
				onOpenUsageDashboard: noop,
			}),
		);
		assert.ok(html.includes(dictionary.openUsageDashboard));
		assert.ok(html.includes('type="button"'));
	}
});

const quotaKey = "dsh.subscriptions.quotaDisplayMode";

function Modes() {
	const badge = useUsageBadgeMode();
	const quota = useQuotaDisplayMode();
	return createElement("output", null, `${badge}:${quota}`);
}

void test("same-tab preference changes update mounted badges independently and unsubscribe on unmount", async (t) => {
	const { container, render } = setupDom(t);
	const storage = new Browser();
	Object.defineProperty(window, "localStorage", {
		value: storage.localStorage,
	});
	const reads = t.mock.method(storage.localStorage, "getItem");
	const notifications: string[] = [];
	for (const type of [
		"dsh:subscriptions:usage-badge-mode",
		"dsh:subscriptions:quota-display-mode",
	]) {
		window.addEventListener(type, () => notifications.push(type));
	}
	await render(createElement(Modes));
	assert.equal(container.textContent, "recent:used");
	await act(async () => setUsageBadgeMode("hidden"));
	assert.equal(container.textContent, "hidden:used");
	assert.deepEqual([...storage.values], [[key, "hidden"]]);
	await act(async () => setQuotaDisplayMode("remaining"));
	assert.equal(container.textContent, "hidden:remaining");
	assert.equal(storage.values.get(quotaKey), "remaining");
	await act(async () => setUsageBadgeMode("recent"));
	assert.equal(container.textContent, "recent:remaining");
	assert.deepEqual(notifications, [
		"dsh:subscriptions:usage-badge-mode",
		"dsh:subscriptions:quota-display-mode",
		"dsh:subscriptions:usage-badge-mode",
	]);
	await render(null);
	const count = reads.mock.callCount();
	await act(async () => setUsageBadgeMode("hidden"));
	assert.equal(reads.mock.callCount(), count);
});

void test("storage events refresh matching preferences and clear, not unrelated writes", async (t) => {
	const { container, render } = setupDom(t);
	const storage = new Browser();
	Object.defineProperty(window, "localStorage", {
		value: storage.localStorage,
	});
	const reads = t.mock.method(storage.localStorage, "getItem");
	const dispatch = async (name: string | null) => {
		await act(async () => {
			window.dispatchEvent(new StorageEvent("storage", { key: name }));
		});
	};
	await render(createElement(Modes));
	storage.values.set(key, "hidden");
	const before = reads.mock.callCount();
	await dispatch("unrelated");
	assert.equal(reads.mock.callCount(), before);
	assert.equal(container.textContent, "recent:used");
	await dispatch(key);
	assert.equal(container.textContent, "hidden:used");
	storage.values.set(quotaKey, "remaining");
	await dispatch(quotaKey);
	assert.equal(container.textContent, "hidden:remaining");
	storage.values.set(quotaKey, "invalid");
	await dispatch(quotaKey);
	assert.equal(container.textContent, "hidden:used");
	storage.values.clear();
	await dispatch(null);
	assert.equal(container.textContent, "recent:used");
	await render(null);
	const after = reads.mock.callCount();
	await dispatch(key);
	await dispatch(quotaKey);
	assert.equal(reads.mock.callCount(), after);
});

void test("unknown stored modes use defaults and invalid writes are rejected", async (t) => {
	const { container, render } = setupDom(t);
	window.localStorage.setItem(key, "all");
	window.localStorage.setItem(quotaKey, "other");
	await render(createElement(Modes));
	assert.equal(container.textContent, "recent:used");
	assert.throws(() => uncheckedUsageBadge("all"), TypeError);
	assert.throws(() => uncheckedQuota("invalid"), TypeError);
	assert.equal(window.localStorage.getItem(key), "all");
	assert.equal(window.localStorage.getItem(quotaKey), "other");
});

void test("blocked reads use defaults, failed writes never announce success, unexpected errors propagate", async (t) => {
	const { container, render } = setupDom(t);
	const storage = new Browser();
	Object.defineProperty(window, "localStorage", {
		value: storage.localStorage,
	});
	storage.localStorage.getItem = () => {
		throw new DOMException("denied", "SecurityError");
	};
	await render(createElement(Modes));
	assert.equal(container.textContent, "recent:used");
	storage.localStorage.setItem = () => {
		throw new DOMException("full", "QuotaExceededError");
	};
	const events = t.mock.method(window, "dispatchEvent");
	assert.throws(() => setUsageBadgeMode("hidden"), {
		name: "QuotaExceededError",
	});
	assert.throws(() => setQuotaDisplayMode("remaining"), {
		name: "QuotaExceededError",
	});
	assert.equal(events.mock.callCount(), 0);
	storage.localStorage.getItem = () => {
		throw new Error("unexpected");
	};
	await assert.rejects(render(createElement(Modes)), /unexpected/);
});

const sidebarKey = "dsh.subscriptions.sidebarEntry";
void test("sidebar launcher defaults to shown and toggles independently of the badge", () =>
	withBrowser((browser) => {
		assert.equal(readSidebarEntry(), "shown");
		let updates = 0;
		const unsubscribe = subscribeSidebarEntry(() => {
			updates++;
		});
		setSidebarEntry("hidden");
		assert.equal(readSidebarEntry(), "hidden");
		assert.equal(browser.values.get(sidebarKey), "hidden");
		assert.equal(browser.values.has(key), false);
		assert.equal(updates, 1);
		setUsageBadgeMode("hidden");
		assert.equal(readSidebarEntry(), "hidden");
		assert.equal(updates, 1);
		browser.values.set(sidebarKey, "collapsed");
		assert.equal(readSidebarEntry(), "shown");
		assert.throws(() => uncheckedSidebar("collapsed"), TypeError);
		const storage = new Event("storage");
		Object.defineProperty(storage, "key", { value: sidebarKey });
		browser.dispatchEvent(storage);
		assert.equal(updates, 2);
		unsubscribe();
	}));

void test("sidebar launcher reads fall back to shown when storage is blocked", () =>
	withBrowser((browser) => {
		browser.localStorage.getItem = () => {
			throw new DOMException("denied", "SecurityError");
		};
		assert.equal(readSidebarEntry(), "shown");
		browser.localStorage.setItem = () => {
			throw new DOMException("full", "QuotaExceededError");
		};
		assert.throws(() => setSidebarEntry("hidden"), {
			name: "QuotaExceededError",
		});
	}));
