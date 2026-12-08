import assert from "node:assert/strict";
import { test } from "node:test";
import { createElement } from "react";
import { renderToStaticMarkup } from "react-dom/server";
import { UsageBadgeDisplaySetting } from "../../src/client/components/badge/UsageBadgeDisplaySetting.js";
import { en } from "../../src/client/i18n/en.js";
import { ja } from "../../src/client/i18n/ja.js";
import { zh } from "../../src/client/i18n/zh.js";
import {
	readQuotaDisplayMode,
	readSidebarEntry,
	readUsageBadgeMode,
	setQuotaDisplayMode,
	setSidebarEntry,
	setUsageBadgeMode,
	subscribeQuotaDisplayMode,
	subscribeSidebarEntry,
	subscribeUsageBadgeMode,
} from "../../src/client/state/usage-badge-preferences.js";
import { noop } from "../../src/core/noop.js";

const key = "dsh.subscriptions.usageBadgeMode";

/** Reflect.apply and a cast both hide the call target from the checker; a bivariant method type keeps the setters themselves checked. */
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
	assert.equal(readUsageBadgeMode(), "recent");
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
		// Two options per control: badge, quota, and the sidebar launcher.
		assert.equal((html.match(/<option /g) ?? []).length, 6);
		// The dashboard button belongs to the Settings host, which injects it.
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

void test("saving persists only the display mode and notifies same-tab subscribers", () =>
	withBrowser((browser) => {
		let updates = 0;
		const unsubscribe = subscribeUsageBadgeMode(() => {
			updates++;
		});
		assert.equal(readUsageBadgeMode(), "recent");
		setUsageBadgeMode("hidden");
		assert.equal(readUsageBadgeMode(), "hidden");
		assert.deepEqual([...browser.values], [[key, "hidden"]]);
		assert.equal(updates, 1);
		setUsageBadgeMode("recent");
		assert.equal(readUsageBadgeMode(), "recent");
		assert.equal(updates, 2);
		unsubscribe();
		setUsageBadgeMode("hidden");
		assert.equal(updates, 2);
	}));

void test("cross-tab changes and clear notify; unrelated storage writes do not", () =>
	withBrowser((browser) => {
		let updates = 0;
		const unsubscribe = subscribeUsageBadgeMode(() => {
			updates++;
		});
		const storageEvent = (name: string | null): void => {
			const event = new Event("storage");
			Object.defineProperty(event, "key", { value: name });
			browser.dispatchEvent(event);
		};
		storageEvent("unrelated");
		assert.equal(updates, 0);
		browser.values.set(key, "hidden");
		storageEvent(key);
		assert.equal(updates, 1);
		assert.equal(readUsageBadgeMode(), "hidden");
		browser.values.clear();
		storageEvent(null);
		assert.equal(updates, 2);
		assert.equal(readUsageBadgeMode(), "recent");
		unsubscribe();
		storageEvent(key);
		assert.equal(updates, 2);
	}));

void test("unknown stored modes default to recent; invalid writes are rejected", () =>
	withBrowser((browser) => {
		browser.values.set(key, "all");
		assert.equal(readUsageBadgeMode(), "recent");
		assert.throws(() => uncheckedUsageBadge("all"), TypeError);
		assert.equal(browser.values.get(key), "all");
	}));

void test("blocked storage reads fall back; failed writes do not announce false success", () =>
	withBrowser((browser) => {
		browser.localStorage.getItem = () => {
			throw new DOMException("denied", "SecurityError");
		};
		assert.equal(readUsageBadgeMode(), "recent");
		let updates = 0;
		const unsubscribe = subscribeUsageBadgeMode(() => {
			updates++;
		});
		browser.localStorage.setItem = () => {
			throw new DOMException("full", "QuotaExceededError");
		};
		assert.throws(() => setUsageBadgeMode("hidden"), {
			name: "QuotaExceededError",
		});
		assert.equal(updates, 0);
		browser.localStorage.getItem = () => {
			throw new Error("unexpected");
		};
		assert.throws(() => readUsageBadgeMode(), /unexpected/);
		unsubscribe();
	}));

const quotaKey = "dsh.subscriptions.quotaDisplayMode";
void test("quota mode defaults to used and remains independent from legacy hiding", () =>
	withBrowser((browser) => {
		assert.equal(readQuotaDisplayMode(), "used");
		setUsageBadgeMode("hidden");
		let updates = 0;
		const unsubscribe = subscribeQuotaDisplayMode(() => {
			updates++;
		});
		setQuotaDisplayMode("remaining");
		assert.equal(readQuotaDisplayMode(), "remaining");
		assert.equal(readUsageBadgeMode(), "hidden");
		assert.equal(updates, 1);
		setUsageBadgeMode("recent");
		assert.equal(readQuotaDisplayMode(), "remaining");
		browser.values.set(quotaKey, "invalid");
		assert.equal(readQuotaDisplayMode(), "used");
		assert.throws(() => uncheckedQuota("invalid"), TypeError);
		const storage = new Event("storage");
		Object.defineProperty(storage, "key", { value: quotaKey });
		browser.dispatchEvent(storage);
		assert.equal(updates, 2);
		browser.localStorage.setItem = () => {
			throw new DOMException("full", "QuotaExceededError");
		};
		assert.throws(() => setQuotaDisplayMode("remaining"), {
			name: "QuotaExceededError",
		});
		assert.equal(updates, 2);
		unsubscribe();
	}));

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
		assert.equal(readUsageBadgeMode(), "recent");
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
