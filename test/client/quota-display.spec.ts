import assert from "node:assert/strict";
import { test } from "node:test";
import type { ConnectionHandle } from "@deepseek-ai/dsh-api-remotes/client";
import { type ComponentProps, createElement } from "react";
import { renderToStaticMarkup } from "react-dom/server";
import {
	creditBalanceText,
	quotaPercent,
	quotaText,
	UsageFreshness,
} from "../../src/client/components/common/quota-display.js";
import { en } from "../../src/client/i18n/en.js";
import { ja } from "../../src/client/i18n/ja.js";
import { zh } from "../../src/client/i18n/zh.js";
import { callSubscriptionsAuth } from "../../src/client/lib/subscriptions-rpc.js";
import {
	readUsageCache,
	subscribeUsage,
} from "../../src/client/lib/usage/usage-cache.js";
import { defined } from "../../src/core/defined.js";
import { interpolate } from "../support/interpolate.js";

void test("used/remaining handles bounds and unknown telemetry without inventing allowance", () => {
	for (const [used, remaining] of [
		[0, 100],
		[100, 0],
		[120, 0],
		[-20, 100],
		[28, 72],
		[99.9, 0],
	]) {
		assert.equal(quotaPercent(used, "remaining"), remaining);
		assert.equal(
			quotaPercent(used, "used"),
			Math.round(Math.min(100, Math.max(0, defined(used, "used is missing")))),
		);
	}
	for (const value of [undefined, null, NaN, Infinity, -Infinity, "0", false]) {
		assert.equal(quotaPercent(value, "used"), undefined);
		assert.equal(quotaPercent(value, "remaining"), undefined);
		for (const dictionary of [en, zh, ja]) {
			assert.equal(
				quotaText(value, "remaining", (key) => dictionary[key]),
				dictionary.quotaUnknown,
			);
		}
	}
});

void test("credit balance formatting stays separate from reset cards and both locales", () => {
	for (const dictionary of [en, zh, ja]) {
		const t = (key: keyof typeof en, params?: Record<string, unknown>) =>
			interpolate(dictionary[key], params);
		assert.equal(creditBalanceText(undefined, t), undefined);
		for (const [balance, expected] of [
			["13677.112136", "13,677.11"],
			["12.00", "12"],
			["not-a-number", undefined],
		] as const) {
			assert.equal(
				creditBalanceText({ hasCredits: true, unlimited: false, balance }, t),
				expected === undefined
					? undefined
					: t("creditsBalance", { balance: expected }),
			);
		}
		assert.equal(
			creditBalanceText(
				{ hasCredits: true, unlimited: false, balance: "12.5" },
				t,
			),
			t("creditsBalance", { balance: "12.5" }),
		);
		assert.equal(
			creditBalanceText(
				{ hasCredits: true, unlimited: false, balance: "0" },
				t,
			),
			undefined,
		);
		assert.equal(
			creditBalanceText(
				{ hasCredits: false, unlimited: false, balance: "0" },
				t,
			),
			undefined,
		);
		assert.equal(
			creditBalanceText(
				{ hasCredits: true, unlimited: false, balance: "0.00" },
				t,
			),
			undefined,
		);
		assert.equal(
			creditBalanceText(
				{ hasCredits: true, unlimited: false, balance: "-5" },
				t,
			),
			undefined,
		);
		assert.equal(
			creditBalanceText({ hasCredits: true, unlimited: false, balance: "" }, t),
			undefined,
		);
		assert.equal(
			creditBalanceText(
				{ hasCredits: true, unlimited: false, balance: "not-a-number" },
				t,
			),
			undefined,
		);
		assert.equal(
			creditBalanceText(
				{ hasCredits: true, unlimited: false, balance: "Infinity" },
				t,
			),
			undefined,
		);
		assert.equal(
			creditBalanceText({ hasCredits: true, unlimited: true }, t),
			t("creditsUnlimited"),
		);
		assert.equal(
			creditBalanceText({ hasCredits: true, unlimited: true, balance: "0" }, t),
			t("creditsUnlimited"),
		);
		assert.equal(
			creditBalanceText(
				{ hasCredits: true, unlimited: false, overageLimitReached: true },
				t,
			),
			t("creditsOverage"),
		);
		assert.equal(
			creditBalanceText(
				{
					hasCredits: true,
					unlimited: false,
					overageLimitReached: true,
					balance: "0",
				},
				t,
			),
			t("creditsOverage"),
		);
		assert.equal(
			creditBalanceText({ hasCredits: true, unlimited: false }, t),
			t("creditsAvailableUnknown"),
		);
		assert.equal(
			creditBalanceText({ hasCredits: false, unlimited: false }, t),
			undefined,
		);
	}
});

type FreshnessProps = ComponentProps<typeof UsageFreshness>;

function freshness(
	usage: FreshnessProps["usage"],
	failed: boolean,
	t: FreshnessProps["t"],
): string {
	return renderToStaticMarkup(
		createElement(UsageFreshness, { usage, failed, t }),
	).replace(/^<p[^>]*>|<\/p>$/g, "");
}

void test("freshness expires independently of display mode", (ctx) => {
	ctx.mock.timers.enable({ apis: ["Date"], now: 19 });
	const usage = {
		supported: true,
		windows: [{ kind: "weekly" as const, usedPercent: 28 }],
		staleAt: 20,
	};
	const t: FreshnessProps["t"] = (key) => en[key];
	assert.ok(!freshness(usage, false, t).includes(en.quotaStale));
	ctx.mock.timers.tick(1);
	assert.ok(freshness(usage, false, t).includes(en.quotaStale));
	assert.ok(
		freshness({ ...usage, refreshFailed: true }, false, t).includes(
			en.quotaRefreshFailed,
		),
	);
});

void test("shared usage reads and notifications do not issue RPCs; failures retain metadata, recovery replaces it, logout prunes", async () => {
	let calls = 0;
	let failed = false;
	const rpc: ConnectionHandle["rpc"] = {
		call: async (_channel: string, endpoint: string) => {
			calls++;
			if (failed) {
				throw new Error("offline");
			}
			return {
				ok: true,
				value: endpoint.endsWith(".status")
					? { providers: { codex: { accounts: [] } } }
					: {
							supported: true,
							windows: [{ kind: "weekly", usedPercent: 28 }],
							fetchedAt: 10,
							staleAt: 20,
						},
			};
		},
	};
	let updates = 0;
	const unsubscribe = subscribeUsage(rpc, () => {
		updates++;
	});
	const request = { provider: "codex", account: "synthetic" };
	await callSubscriptionsAuth(rpc, "usage", request);
	assert.equal(updates, 1);
	const cached = defined(
		readUsageCache(rpc, "codex:synthetic"),
		"readUsageCache(rpc, 'codex:synthetic') is missing",
	);
	assert.equal(cached.windows?.[0]?.usedPercent, 28);
	assert.equal(calls, 1);
	failed = true;
	await assert.rejects(callSubscriptionsAuth(rpc, "usage", request), /offline/);
	const stale = defined(
		readUsageCache(rpc, "codex:synthetic"),
		"readUsageCache(rpc, 'codex:synthetic') is missing",
	);
	assert.equal(stale.fetchedAt, 10);
	assert.equal(stale.refreshFailed, true);
	assert.equal(stale.windows, cached.windows);
	failed = false;
	await callSubscriptionsAuth(rpc, "usage", request);
	assert.equal(
		readUsageCache(rpc, "codex:synthetic")?.refreshFailed,
		undefined,
	);
	await callSubscriptionsAuth(rpc, "status", {});
	assert.equal(readUsageCache(rpc, "codex:synthetic"), undefined);
	assert.equal(calls, 4);
	unsubscribe();
});

void test("freshness messages distinguish unsupported, empty, failed and legacy data in both locales", (ctx) => {
	ctx.mock.timers.enable({ apis: ["Date"], now: 2000 });
	const windows = [{ kind: "weekly" as const, usedPercent: 28 }];
	for (const dictionary of [en, zh, ja]) {
		const t = (key: keyof typeof en, params?: Record<string, unknown>) =>
			interpolate(dictionary[key], params);
		assert.equal(
			freshness({ supported: false }, false, t),
			t("quotaUnsupported"),
		);
		assert.equal(
			freshness({ supported: true, windows: [] }, false, t),
			t("usageEmpty"),
		);
		assert.equal(freshness(undefined, true, t), t("quotaFailedNoData"));
		const legacy = { supported: true, windows, receivedAt: 1000 };
		assert.equal(
			freshness(legacy, false, t),
			t("quotaReceivedAt", { date: new Date(1000).toLocaleString() }),
		);
		assert.equal(
			freshness({ ...legacy, fetchedAt: 200 }, false, t),
			t("quotaFetchedAt", { date: new Date(200).toLocaleString() }),
		);
		for (const invalid of [null, NaN, Infinity, -1]) {
			assert.equal(
				freshness({ ...legacy, fetchedAt: invalid as number }, false, t),
				freshness(legacy, false, t),
			);
		}
		assert.ok(
			freshness({ ...legacy, staleAt: 1 }, false, t).includes(t("quotaStale")),
			"known expiry is used even without fetchedAt",
		);
		assert.ok(freshness(legacy, true, t).includes(t("quotaRefreshFailed")));
		assert.equal(
			freshness({ supported: true, windows }, false, t),
			t("quotaUpdateTimeMissing"),
		);
	}
});

void test("receipt times cannot masquerade as quota fetch times; cache remains account and connection scoped", async () => {
	const raw = {
		supported: true,
		windows: [{ kind: "weekly", usedPercent: 28 }],
	};
	let reject = false;
	const rpc: ConnectionHandle["rpc"] = {
		call: async () => {
			if (reject) {
				throw new Error("offline");
			}
			return { ok: true, value: raw };
		},
	};
	const request = { provider: "codex", account: "a" };
	const response = await callSubscriptionsAuth<
		import("../../src/client/types.js").ProviderUsage
	>(rpc, "usage", { ...request, force: true });
	assert.ok(defined(response.receivedAt, "response.receivedAt is missing") > 0);
	assert.equal(response.fetchedAt, undefined);
	assert.equal(response.staleAt, undefined);
	assert.equal("receivedAt" in raw, false);
	assert.equal(readUsageCache(rpc, "codex:a"), response);
	assert.equal(readUsageCache(rpc, "codex:b"), undefined);
	const otherConnection = { ...rpc };
	assert.equal(readUsageCache(otherConnection, "codex:a"), undefined);
	reject = true;
	await assert.rejects(callSubscriptionsAuth(rpc, "usage", request), /offline/);
	assert.equal(readUsageCache(rpc, "codex:a")?.receivedAt, response.receivedAt);
	assert.equal(readUsageCache(rpc, "codex:a")?.refreshFailed, true);
});
