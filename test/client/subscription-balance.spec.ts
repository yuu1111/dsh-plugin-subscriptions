import assert from "node:assert/strict";
import { test } from "node:test";
import { createElement } from "react";
import { renderToStaticMarkup } from "react-dom/server";
import type { AccountRowProps } from "../../src/client/components/section/AccountRow.js";
import { AccountUsage } from "../../src/client/components/section/AccountUsage.js";
import { ProviderPills } from "../../src/client/components/usage/DashboardFilters.js";
import { fallbackTranslate } from "../../src/client/lib/section/section-helpers.js";
import { initialUsageDashboardState } from "../../src/client/state/usage-dashboard-state.js";
import { noop } from "../support/noop.js";

function accountUsage(
	providerId: AccountRowProps["providerId"],
	usage: NonNullable<AccountRowProps["usage"]>,
) {
	return renderToStaticMarkup(
		createElement(AccountUsage, {
			providerId,
			usage,
			account: { key: "default", isDefault: true },
			visibleModels: undefined,
			usageError: undefined,
			usageLoading: false,
			quotaMode: "used",
			quotaNow: Date.now(),
			resetBusy: false,
			resetAccount: undefined,
			resetMessage: "",
			t: fallbackTranslate,
			onRefreshUsage: noop,
			onPrepareReset: noop,
			onSetDefault: noop,
			onLogout: noop,
		}),
	);
}

void test("Kimi settings distinguish the monthly Code share and display the cash wallet", () => {
	const month = 30 * 24 * 60 * 60_000;
	const shared = { kind: "other", durationMs: month, usedPercent: 20 } as const;
	const code = { ...shared, label: "Code", usedPercent: 40 };
	const credits = {
		hasCredits: true,
		unlimited: false,
		balance: "1210.25",
		unit: "currency",
		currency: "CNY",
	} as const;
	const html = accountUsage("kimi", {
		supported: true,
		windows: [shared, code],
		credits,
	});
	assert.match(html, /Monthly · Code/);
	assert.match(html, /CNY 1,210\.25/);
});

void test("GLM reset cards are disclosed without a Codex redeem button", () => {
	const html = accountUsage("glm", {
		supported: true,
		resetCredits: [{ id: "card" }],
	});
	assert.match(html, /1 available reset/);
	assert.match(html, /Expiry date unavailable/);
	assert.doesNotMatch(html, /Use full reset/);
});

void test("Qwen shows both balance types, and explains when console quota login is required", () => {
	const cash = {
		hasCredits: true,
		unlimited: false,
		balance: "12.5",
		unit: "currency",
		currency: "CNY",
	} as const;
	const spend = accountUsage("qwen", { supported: true, credits: cash });
	assert.match(spend, /CNY 12\.5/);
	assert.doesNotMatch(spend, /No usage windows/);
	const plan = accountUsage("qwen", {
		supported: true,
		credits: { ...cash, unit: "credit", balance: "900" },
	});
	assert.match(plan, /Credits: 900/);
	assert.match(
		accountUsage("qwen", { supported: false }),
		/Console login required/,
	);
});

void test("dashboard filter exposes the three providers without removing Antigravity", () => {
	const html = renderToStaticMarkup(
		createElement(ProviderPills, {
			request: initialUsageDashboardState().request,
			busy: false,
			providerTotals: new Map(),
			allProviderTotal: 0,
			t: fallbackTranslate,
			onAction: noop,
		}),
	);
	for (const name of ["Kimi", "GLM", "Qwen", "Antigravity"]) {
		assert.ok(html.includes(`>${name}</span>`), name);
	}
});
