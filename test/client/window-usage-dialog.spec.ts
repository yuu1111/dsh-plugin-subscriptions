import assert from "node:assert/strict";
import test from "node:test";
import { act, createElement } from "react";
import { renderToStaticMarkup } from "react-dom/server";
import { UsageNavIcon } from "../../src/client/components/common/UsageNavIcon.js";
import { ActiveWindowsPanel } from "../../src/client/components/usage/ActiveWindowsPanel.js";
import { ClearUsageHistoryDialog } from "../../src/client/components/usage/ClearUsageHistoryDialog.js";
import { UsageDashboardView } from "../../src/client/components/usage/UsageDashboardView.js";
import { en } from "../../src/client/i18n/en.js";
import type { SubscriptionsKey } from "../../src/client/i18n/locales.js";
import { zh } from "../../src/client/i18n/zh.js";
import {
	buildHeatmapWeeks,
	computeNiceTicks,
	formatCompactTokens,
	formatCycleAxisLabel,
	formatCycleTimeRange,
	formatPercent,
	formatRelativeDuration,
	quotaProgressTone,
} from "../../src/client/lib/usage/usage-format.js";
import {
	CLEAR_CONFIRM_OPEN,
	clearConfirmReducer,
	initialUsageDashboardState,
	usageDashboardReducer as reduce,
} from "../../src/client/state/usage-dashboard-state.js";
import type { UsageDashboardResponse } from "../../src/usage/dashboard/dashboard-types.js";
import { mount } from "../support/dom.js";
import { interpolate } from "../support/interpolate.js";
import { noop } from "../support/noop.js";

const { SubscriptionsPage } = await import(
	"../../src/client/pages/SubscriptionsPage.js"
);
const { SubscriptionsSection } = await import(
	"../../src/client/pages/SubscriptionsSection.js"
);

const tEn = (key: SubscriptionsKey, params: Record<string, unknown> = {}) =>
	interpolate(en[key], params);

const tZh = (key: SubscriptionsKey, params: Record<string, unknown> = {}) =>
	interpolate(zh[key], params);

async function clickButton(container: HTMLElement, name: string) {
	const button = Array.from(container.querySelectorAll("button")).find(
		(el) => (el.getAttribute("aria-label") ?? el.textContent) === name,
	);
	assert.ok(button, name);
	await act(async () => button.click());
}

function sampleResponse(
	overrides: Partial<UsageDashboardResponse> = {},
): UsageDashboardResponse {
	const now = Date.UTC(2026, 10, 23, 2, 0);
	const daily = [
		{
			date: "2026-11-21",
			totalTokens: 1_250_000,
			inputTokens: 200_000,
			outputTokens: 50_000,
			cacheReadTokens: 900_000,
			cacheWriteTokens: 100_000,
			reasoningTokens: 18_000,
			byProvider: { codex: 800_000, claude: 450_000 },
			byModel: [
				{
					provider: "codex" as const,
					model: "gpt-5.3-codex",
					totalTokens: 800_000,
					inputTokens: 120_000,
					outputTokens: 30_000,
					cacheReadTokens: 600_000,
					cacheWriteTokens: 50_000,
					reasoningTokens: 12_000,
				},
				{
					provider: "claude" as const,
					model: "claude-sonnet-4-6",
					totalTokens: 450_000,
					inputTokens: 80_000,
					outputTokens: 20_000,
					cacheReadTokens: 300_000,
					cacheWriteTokens: 50_000,
					reasoningTokens: 6_000,
				},
			],
		},
		{
			date: "2026-11-22",
			totalTokens: 0,
			inputTokens: 0,
			outputTokens: 0,
			cacheReadTokens: 0,
			cacheWriteTokens: 0,
			reasoningTokens: 0,
			byProvider: {},
			byModel: [],
		},
		{
			date: "2026-11-23",
			totalTokens: 2_500_000,
			inputTokens: 400_000,
			outputTokens: 100_000,
			cacheReadTokens: 1_800_000,
			cacheWriteTokens: 200_000,
			reasoningTokens: 42_000,
			byProvider: { claude: 2_500_000 },
			byModel: [
				{
					provider: "claude" as const,
					model: "claude-opus-4-6",
					totalTokens: 2_500_000,
					inputTokens: 400_000,
					outputTokens: 100_000,
					cacheReadTokens: 1_800_000,
					cacheWriteTokens: 200_000,
					reasoningTokens: 42_000,
				},
			],
		},
	];

	return {
		generatedAt: now,
		range: "30d",
		filters: { provider: "all", account: "all" },
		providers: [
			{
				provider: "codex",
				totalTokens: 800_000,
				accounts: [
					{
						key: "alice@example.com",
						label: "alice@example.com",
						loggedIn: true,
						isDefault: true,
						totalTokens: 800_000,
					},
				],
			},
			{
				provider: "claude",
				totalTokens: 2_950_000,
				accounts: [
					{
						key: "work",
						label: "work@corp.dev",
						loggedIn: true,
						isDefault: true,
						totalTokens: 2_500_000,
					},
					{
						key: "old",
						label: "old@corp.dev",
						loggedIn: false,
						isDefault: false,
						totalTokens: 450_000,
					},
				],
			},
			{ provider: "grok", totalTokens: 0, accounts: [] },
			{ provider: "antigravity", totalTokens: 0, accounts: [] },
		],
		summary: {
			totalTokens: 3_750_000,
			inputTokens: 600_000,
			outputTokens: 150_000,
			cacheReadTokens: 2_700_000,
			cacheWriteTokens: 300_000,
			reasoningTokens: 60_000,
			activeModels: 3,
			activeDays: 2,
			activeAccounts: 3,
		},
		daily,
		heatmap: daily,
		models: [
			{
				provider: "claude",
				model: "claude-opus-4-6",
				totalTokens: 2_500_000,
				inputTokens: 400_000,
				outputTokens: 100_000,
				cacheReadTokens: 1_800_000,
				cacheWriteTokens: 200_000,
				reasoningTokens: 42_000,
				share: 2_500_000 / 3_750_000,
			},
			{
				provider: "codex",
				model: "gpt-5.3-codex",
				totalTokens: 800_000,
				inputTokens: 120_000,
				outputTokens: 30_000,
				cacheReadTokens: 600_000,
				cacheWriteTokens: 50_000,
				reasoningTokens: 12_000,
				share: 800_000 / 3_750_000,
			},
		],
		providerBreakdown: [
			{
				provider: "claude",
				totalTokens: 2_950_000,
				inputTokens: 480_000,
				outputTokens: 120_000,
				cacheReadTokens: 2_100_000,
				cacheWriteTokens: 250_000,
				reasoningTokens: 48_000,
				share: 2_950_000 / 3_750_000,
				activeModels: 2,
				activeAccounts: 2,
			},
			{
				provider: "codex",
				totalTokens: 800_000,
				inputTokens: 120_000,
				outputTokens: 30_000,
				cacheReadTokens: 600_000,
				cacheWriteTokens: 50_000,
				reasoningTokens: 12_000,
				share: 800_000 / 3_750_000,
				activeModels: 1,
				activeAccounts: 1,
			},
		],
		activeWindows: [
			{
				id: `claude:work:5h::${now - 3_600_000}`,
				provider: "claude",
				account: "work",
				accountLabel: "work@corp.dev",
				loggedIn: true,
				kind: "5h",
				window0: false,
				isCurrent: true,
				startsAt: now - 3_600_000,
				countedFrom: now - 3_600_000,
				endsAt: now + 14_400_000,
				resetAt: now + 14_400_000,
				status: "open",
				quotaUsedPercent: 68,
				quotaPeakPercent: 72,
				markers: [],
				totalTokens: 2_500_000,
				inputTokens: 400_000,
				outputTokens: 100_000,
				cacheReadTokens: 1_800_000,
				cacheWriteTokens: 200_000,
				reasoningTokens: 42_000,
				models: [
					{
						model: "claude-opus-4-6",
						totalTokens: 2_500_000,
						inputTokens: 400_000,
						outputTokens: 100_000,
						cacheReadTokens: 1_800_000,
						cacheWriteTokens: 200_000,
						reasoningTokens: 42_000,
						share: 1,
					},
				],
			},
		],
		quotaCycles: [
			{
				id: `claude:work:5h::${now - 3_600_000}`,
				provider: "claude",
				account: "work",
				accountLabel: "work@corp.dev",
				loggedIn: true,
				kind: "5h",
				window0: false,
				isCurrent: true,
				startsAt: now - 3_600_000,
				countedFrom: now - 3_600_000,
				endsAt: now + 14_400_000,
				resetAt: now + 14_400_000,
				status: "open",
				quotaUsedPercent: 68,
				quotaPeakPercent: 72,
				markers: [],
				totalTokens: 2_500_000,
				inputTokens: 400_000,
				outputTokens: 100_000,
				cacheReadTokens: 1_800_000,
				cacheWriteTokens: 200_000,
				reasoningTokens: 42_000,
				models: [
					{
						model: "claude-opus-4-6",
						totalTokens: 2_500_000,
						inputTokens: 400_000,
						outputTokens: 100_000,
						cacheReadTokens: 1_800_000,
						cacheWriteTokens: 200_000,
						reasoningTokens: 42_000,
						share: 1,
					},
				],
			},
			{
				id: `codex:alice@example.com:weekly::${now - 86_400_000 * 8}`,
				provider: "codex",
				account: "alice@example.com",
				accountLabel: "alice@example.com",
				loggedIn: true,
				kind: "weekly",
				window0: false,
				isCurrent: false,
				startsAt: now - 86_400_000 * 8,
				countedFrom: now - 86_400_000 * 8,
				endsAt: now - 86_400_000,
				status: "closed",
				markers: [],
				totalTokens: 800_000,
				inputTokens: 120_000,
				outputTokens: 30_000,
				cacheReadTokens: 600_000,
				cacheWriteTokens: 50_000,
				reasoningTokens: 12_000,
				models: [
					{
						model: "gpt-5.3-codex",
						totalTokens: 800_000,
						inputTokens: 120_000,
						outputTokens: 30_000,
						cacheReadTokens: 600_000,
						cacheWriteTokens: 50_000,
						reasoningTokens: 12_000,
						share: 1,
					},
				],
			},
		],
		clearInfo: {
			codex: {
				provider: "codex",
				accounts: 1,
				from: now - 86_400_000,
				to: now,
				earlierHistory: false,
			},
			claude: {
				provider: "claude",
				accounts: 2,
				from: now - 172_800_000,
				to: now,
				earlierHistory: true,
			},
			grok: { provider: "grok", accounts: 0, earlierHistory: false },
			kimi: { provider: "kimi", accounts: 0, earlierHistory: false },
			glm: { provider: "glm", accounts: 0, earlierHistory: false },
			qwen: { provider: "qwen", accounts: 0, earlierHistory: false },
			"google-ai-ultra": {
				provider: "google-ai-ultra",
				accounts: 0,
				earlierHistory: false,
			},
			antigravity: {
				provider: "antigravity",
				accounts: 0,
				earlierHistory: false,
			},
		},
		cleared: false,
		trackingStartedAt: now - 86_400_000 * 30,
		errors: [],
		...overrides,
	};
}

void test("formatCompactTokens, formatPercent, computeNiceTicks, and heatmap helpers", () => {
	assert.equal(formatCompactTokens(0), "0");
	assert.equal(formatCompactTokens(842), "842");
	assert.equal(formatCompactTokens(12_400), "12.4K");
	assert.equal(formatCompactTokens(3_750_000), "3.75M");
	assert.equal(formatCompactTokens(14_600_000), "14.6M");
	assert.equal(formatCompactTokens(1_250_000_000), "1.25B");

	assert.equal(formatPercent(0), "0%");
	assert.equal(formatPercent(0.0004), "<0.1%");
	assert.equal(formatPercent(0.423), "42.3%");
	assert.equal(formatPercent(1), "100%");

	const ticks = computeNiceTicks(2_500_000, 4);
	assert.equal(ticks[0], 0);
	const topTick = ticks[ticks.length - 1];
	assert.ok(topTick !== undefined && topTick >= 2_500_000);
	assert.ok(ticks.length >= 4 && ticks.length <= 6);

	const [sample] = sampleResponse().heatmap;
	assert.ok(sample);
	const levels = buildHeatmapWeeks(
		[0, 50, 100, 400, 1000].map((totalTokens, i) => ({
			...sample,
			date: `2026-11-0${String(i + 1)}`,
			totalTokens,
		})),
	)
		.weeks.flat()
		.filter((cell) => cell.bucket)
		.map((cell) => cell.level);
	assert.deepEqual(levels, [0, 1, 2, 3, 4]);

	const grid = buildHeatmapWeeks(sampleResponse().heatmap);
	assert.ok(grid.weeks.length >= 1);
	assert.equal(grid.maxTokens, 2_500_000);
	assert.equal(grid.weeks[0]?.length, 7);
});

void test("usageDashboardReducer transitions filters, date selection, and clear state cleanly", () => {
	const s0 = initialUsageDashboardState();
	assert.equal(s0.phase, "loading");
	assert.deepEqual(s0.request, {
		provider: "all",
		account: "all",
		range: "30d",
	});

	const s1 = reduce(s0, { type: "loaded", response: sampleResponse() });
	assert.equal(s1.phase, "shown");

	const s2 = reduce(s1, { type: "selectDate", date: "2026-11-23" });
	assert.equal(s2.selectedDate, "2026-11-23");
	const s3 = reduce(s2, { type: "selectDate", date: "2026-11-23" });
	assert.equal(s3.selectedDate, undefined);

	const sProvMode = reduce(s1, { type: "distribution", mode: "provider" });
	const sClaude = reduce(sProvMode, { type: "provider", provider: "claude" });
	assert.equal(sClaude.request.provider, "claude");
	assert.equal(sClaude.request.account, "all");
	assert.equal(sClaude.distributionMode, "model");
	assert.equal(sClaude.load, sProvMode.load + 1);

	const sAcct = reduce(s1, {
		type: "providerAccount",
		provider: "claude",
		account: "work",
	});
	assert.deepEqual(sAcct.request, {
		provider: "claude",
		account: "work",
		range: "30d",
	});

	const c1 = clearConfirmReducer(CLEAR_CONFIRM_OPEN, { type: "confirm" });
	assert.equal(c1.phase, "clearing");
	assert.strictEqual(clearConfirmReducer(c1, { type: "confirm" }), c1);
	const c2 = clearConfirmReducer(c1, { type: "failed", message: "disk busy" });
	assert.deepEqual(c2, { phase: "failed", error: "disk busy" });
});

void test("UsageNavIcon renders a bare <svg> element matching sidebar.panellist slot contract", () => {
	const html = renderToStaticMarkup(
		createElement(UsageNavIcon, { size: 18, active: true }),
	);
	assert.match(html, /^<svg[^>]*width="18"[^>]*height="18"/);
	assert.doesNotMatch(html, /^<span/);
});

void test("UsageDashboardView renders KPIs, heatmap, charts, selected day breakdown, active windows, and zh locale", () => {
	const loaded = reduce(
		reduce(initialUsageDashboardState(), {
			type: "loaded",
			response: sampleResponse(),
		}),
		{ type: "selectDate", date: "2026-11-23" },
	);

	const htmlEn = renderToStaticMarkup(
		createElement(UsageDashboardView, {
			state: loaded,
			t: tEn,
			onAction: noop,
			onOpenClear: noop,
			embedded: false,
		}),
	);
	assert.match(htmlEn, /Subscription Usage/);
	assert.match(htmlEn, /3\.75M/);
	assert.match(htmlEn, /Activity heatmap/);
	assert.match(htmlEn, /2026-11-23 \(UTC\)/);
	assert.match(htmlEn, /Daily token trend/);
	assert.match(htmlEn, /claude-opus-4-6/);
	assert.match(htmlEn, /Quota cycles/);
	assert.match(htmlEn, /dsh-usage-combo-svg/);
	assert.match(htmlEn, /68%/);
	assert.match(htmlEn, /old@corp\.dev · Logged out/);
	assert.doesNotMatch(htmlEn, /estimated cost|\bUSD\b/i);

	const htmlZh = renderToStaticMarkup(
		createElement(UsageDashboardView, {
			state: loaded,
			t: tZh,
			onAction: noop,
			onOpenClear: noop,
			embedded: false,
		}),
	);
	assert.match(htmlZh, /订阅用量/);
	assert.match(htmlZh, /活跃热力图/);
	assert.match(htmlZh, /每日 Token 趋势/);
	assert.match(htmlZh, /额度周期统计/);
	assert.match(htmlZh, /68%/);
	assert.match(htmlZh, /已退出登录/);
});

void test("UsageDashboardView renders empty, cleared, and RPC error states cleanly", () => {
	const emptyRes = sampleResponse({
		providers: [
			{ provider: "codex", totalTokens: 0, accounts: [] },
			{ provider: "claude", totalTokens: 0, accounts: [] },
			{ provider: "grok", totalTokens: 0, accounts: [] },
			{ provider: "antigravity", totalTokens: 0, accounts: [] },
		],
		summary: {
			totalTokens: 0,
			inputTokens: 0,
			outputTokens: 0,
			cacheReadTokens: 0,
			cacheWriteTokens: 0,
			reasoningTokens: 0,
			activeModels: 0,
			activeDays: 0,
			activeAccounts: 0,
		},
		daily: [],
		heatmap: [],
		models: [],
		providerBreakdown: [],
		activeWindows: [],
		quotaCycles: [],
		cleared: true,
		errors: ["corrupt.json"],
	});
	const clearedState = reduce(initialUsageDashboardState(), {
		type: "loaded",
		response: emptyRes,
	});
	const clearedHtml = renderToStaticMarkup(
		createElement(UsageDashboardView, {
			state: clearedState,
			t: tEn,
			onAction: noop,
			onOpenClear: noop,
			embedded: false,
		}),
	);
	assert.match(clearedHtml, /Usage history was cleared/);
	assert.match(clearedHtml, /corrupt\.json/);

	const errState = reduce(initialUsageDashboardState(), {
		type: "failed",
		message: "timeout",
	});
	const errHtml = renderToStaticMarkup(
		createElement(UsageDashboardView, {
			state: errState,
			t: tEn,
			onAction: noop,
			onOpenClear: noop,
			embedded: false,
		}),
	);
	assert.match(errHtml, /Could not load usage: timeout/);
	assert.match(errHtml, /Retry/);
});

void test("SubscriptionsPage renders unified top tabs (default usage, initial settings without redundant hint)", () => {
	const fakeRpc = {
		call: async () => ({ ok: false as const, error: { message: "stub" } }),
	} as never;

	const usageHtml = renderToStaticMarkup(
		createElement(SubscriptionsPage, { rpc: fakeRpc, t: tEn }),
	);
	assert.match(usageHtml, /role="tablist"/);
	assert.match(usageHtml, /role="tab"[^>]*aria-selected="true"[^>]*>.*Usage/);
	assert.match(
		usageHtml,
		/role="tab"[^>]*aria-selected="false"[^>]*>.*Settings/,
	);
	assert.match(usageHtml, /dsh-usage-dashboard-embedded/);
	assert.doesNotMatch(usageHtml, /class="dsh-subscriptions-settings/);

	const settingsHtml = renderToStaticMarkup(
		createElement(SubscriptionsPage, {
			rpc: fakeRpc,
			t: tZh,
			initialTab: "settings",
		}),
	);
	assert.match(
		settingsHtml,
		/role="tab"[^>]*aria-selected="false"[^>]*>.*用量/,
	);
	assert.match(settingsHtml, /role="tab"[^>]*aria-selected="true"[^>]*>.*设置/);
	assert.match(settingsHtml, /dsh-subscriptions-settings-embedded/);
	assert.match(settingsHtml, /dsh-subscriptions-embedded-grid/);
	assert.match(settingsHtml, /dsh-subscriptions-embedded-aside/);
	assert.match(settingsHtml, /dsh-subscription-select-chevron/);
	assert.doesNotMatch(settingsHtml, /dsh-subscriptions-page-settings-wrap/);
	assert.doesNotMatch(settingsHtml, /在用量看板中查看/);

	const standaloneHtml = renderToStaticMarkup(
		createElement(SubscriptionsSection, { rpc: fakeRpc, t: tZh }),
	);
	assert.match(standaloneHtml, /在用量看板中查看/);
	assert.doesNotMatch(standaloneHtml, /dsh-subscriptions-embedded-grid/);
	assert.doesNotMatch(standaloneHtml, /打开用量看板/);
	const openableHtml = renderToStaticMarkup(
		createElement(SubscriptionsSection, {
			rpc: fakeRpc,
			t: tZh,
			openUsageDashboard: noop,
			close: noop,
		}),
	);
	assert.match(openableHtml, /打开用量看板/);
});

void test("SubscriptionsPage switches the visible panel when Settings is clicked", async (ctx) => {
	const page = await mount(ctx, createElement(SubscriptionsPage, { t: tEn }));
	await clickButton(page, "Settings");
	const selected = page.querySelector('[role="tab"][aria-selected="true"]');
	assert.equal(selected?.textContent, "Settings");
	const visible = page.querySelectorAll('[role="tabpanel"]:not([hidden])');
	assert.equal(visible.length, 1);
	assert.equal(visible[0]?.id, selected?.getAttribute("aria-controls"));
});

void test("ClearUsageHistoryDialog renders scope selector and Cancel button cleanly", () => {
	const res = sampleResponse();
	const html = renderToStaticMarkup(
		createElement(ClearUsageHistoryDialog, {
			target: "all",
			clearInfo: res.clearInfo,
			state: CLEAR_CONFIRM_OPEN,
			t: tEn,
			onTargetChange: noop,
			onCancel: noop,
			onConfirm: noop,
		}),
	);
	assert.match(html, /Clear All providers usage history\?/);
	assert.match(html, /<select[^>]*>/);
	assert.match(html, />Cancel<\/button>/);
	assert.match(html, />Clear history<\/button>/);
});

void test("Quota cycle time ranges, axis labels, durations and progress tones", () => {
	const startSameDay = Date.UTC(2026, 10, 22, 14, 0);
	const endSameDay = Date.UTC(2026, 10, 22, 19, 0);
	assert.equal(
		formatCycleTimeRange(tEn, {
			startsAt: startSameDay,
			countedFrom: startSameDay,
			endsAt: endSameDay,
		}),
		"11-22 14:00 – 19:00 UTC",
	);
	const endCrossDay = Date.UTC(2026, 10, 29, 0, 0);
	assert.equal(
		formatCycleTimeRange(tEn, {
			startsAt: startSameDay,
			countedFrom: startSameDay,
			endsAt: endCrossDay,
		}),
		"11-22 14:00 – 11-29 00:00 UTC",
	);
	assert.equal(
		formatCycleAxisLabel({
			kind: "5h",
			startsAt: startSameDay,
			countedFrom: startSameDay,
		}),
		"11-22 14h",
	);
	assert.equal(
		formatCycleAxisLabel({
			kind: "weekly",
			startsAt: startSameDay,
			countedFrom: startSameDay,
		}),
		"11-22",
	);
	assert.equal(formatRelativeDuration(2 * 3_600_000 + 15 * 60_000), "2h 15m");
	assert.equal(formatRelativeDuration(3 * 86_400_000 + 4 * 3_600_000), "3d 4h");
	assert.equal(formatRelativeDuration(20_000), "<1m");
	assert.equal(quotaProgressTone(42), "ok");
	assert.equal(quotaProgressTone(75), "warn");
	assert.equal(quotaProgressTone(92), "danger");
});

void test("Quota cycle chart distinguishes missing quota from 0% and pins the selected cycle", async (ctx) => {
	const res = sampleResponse();
	const element = createElement(ActiveWindowsPanel, {
		windows: res.quotaCycles,
		now: res.generatedAt,
		t: tEn,
	});
	const html = renderToStaticMarkup(element);
	assert.match(html, /dsh-usage-combo-svg/);
	assert.match(html, /data-quota-point="true"/);
	assert.match(html, /data-quota-na="true"/);
	assert.match(html, /5h \(1\)/);
	assert.match(html, /Weekly \(1\)/);

	const panel = await mount(ctx, element);
	assert.equal(panel.querySelectorAll("aside").length, 0);
	await clickButton(panel, "Claude · work@corp.dev · 5h");
	const current = panel.querySelector("aside");
	assert.ok(current);
	assert.match(current.textContent, /68% used/);
	assert.match(current.textContent, /Peak 72%/);
	assert.match(current.textContent, /Resets in 4h/);

	await clickButton(panel, "Weekly (1)");
	assert.equal(panel.querySelectorAll("aside").length, 0);
	assert.equal(panel.querySelectorAll('[data-quota-point="true"]').length, 0);
	assert.ok(panel.querySelector('[data-quota-na="true"]'));
	await clickButton(panel, "Codex · alice@example.com · Weekly");
	const weekly = panel.querySelector("aside");
	assert.ok(weekly);
	assert.match(weekly.textContent, /alice@example\.com/);
	assert.match(weekly.textContent, /Quota % n\/a/);
	assert.doesNotMatch(panel.innerHTML, /0% used/);
	assert.match(weekly.textContent, /gpt-5\.3-codex/);
	assert.match(weekly.textContent, /\(100%\)/);
	assert.equal(panel.querySelectorAll("polyline").length, 0);
	await clickButton(panel, "Clear");
	assert.equal(panel.querySelectorAll("aside").length, 0);
});
