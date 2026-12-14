import assert from "node:assert/strict";
import { test } from "node:test";
import { createElement } from "react";
import { renderToStaticMarkup } from "react-dom/server";
import { AntigravityQuotaSummary } from "../../src/client/components/common/AntigravityQuotaSummary.js";
import { en } from "../../src/client/i18n/en.js";
import { ja } from "../../src/client/i18n/ja.js";
import { zh } from "../../src/client/i18n/zh.js";
import { fetchAntigravityUsage } from "../../src/providers/antigravity/usage.js";
import { antigravityQuotaSummary } from "../fixtures/antigravity-quota-summary.js";
import { interpolate } from "../support/interpolate.js";
import { requestUrl } from "../support/request-info.js";

void test("quota bars use the same horizontal track and follow used/remaining display mode and warning colors", () => {
	const windows = [
		{ kind: "weekly" as const, scope: "Gemini Models", usedPercent: 27 },
		{ kind: "session" as const, scope: "Gemini Models", usedPercent: 7 },
		{
			kind: "weekly" as const,
			scope: "Claude and GPT models",
			usedPercent: 85,
		},
		{
			kind: "session" as const,
			scope: "Claude and GPT models",
			usedPercent: 0,
		},
	];
	const t = (key: keyof typeof en, params?: Record<string, unknown>) =>
		interpolate(en[key], params);

	const usedHtml = renderToStaticMarkup(
		createElement(AntigravityQuotaSummary, { windows, t, mode: "used" }),
	);
	for (const percent of [27, 7, 85, 0]) {
		assert.ok(usedHtml.includes(`width:${percent}%`));
		assert.ok(usedHtml.includes(t("quotaUsedPercent", { percent })));
	}
	assert.ok(usedHtml.includes("var(--dsw-alias-state-warn-label)"));

	const remainingHtml = renderToStaticMarkup(
		createElement(AntigravityQuotaSummary, { windows, t, mode: "remaining" }),
	);
	for (const percent of [73, 93, 15, 100]) {
		assert.ok(remainingHtml.includes(`width:${percent}%`));
		assert.ok(remainingHtml.includes(t("quotaRemainingPercent", { percent })));
	}
	assert.ok(
		remainingHtml.includes("var(--dsw-alias-state-warn-label)"),
		"warning color still reflects high usage in remaining mode",
	);
	assert.equal((remainingHtml.match(/role="progressbar"/g) ?? []).length, 4);
	assert.ok(
		remainingHtml.includes("height:4px") &&
			remainingHtml.includes("border-radius:2px"),
	);
	assert.ok(
		!remainingHtml.includes("<svg") && !remainingHtml.includes("<circle"),
	);
});

void test("mixed summary keeps explicit model quotas visible without inventing a weekly window in both modes", () => {
	for (const dictionary of [en, zh, ja]) {
		const t = (key: keyof typeof en, params?: Record<string, unknown>) =>
			interpolate(dictionary[key], params);
		const windows = [
			{
				kind: "weekly" as const,
				scope: "Claude and GPT models",
				usedPercent: 75,
			},
			{ kind: "other" as const, scope: "gemini-4-argon-high", usedPercent: 4 },
		];
		const usedHtml = renderToStaticMarkup(
			createElement(AntigravityQuotaSummary, { windows, t, mode: "used" }),
		);
		assert.ok(usedHtml.includes("gemini-4-argon-high"));
		assert.ok(
			usedHtml.includes(dictionary.quotaUsedPercent.replace("{percent}", "4")),
		);

		const remainingHtml = renderToStaticMarkup(
			createElement(AntigravityQuotaSummary, { windows, t, mode: "remaining" }),
		);
		assert.ok(remainingHtml.includes("gemini-4-argon-high"));
		assert.ok(
			remainingHtml.includes(
				dictionary.quotaRemainingPercent.replace("{percent}", "96"),
			),
		);
		assert.equal((remainingHtml.match(/role="progressbar"/g) ?? []).length, 2);
		assert.equal(
			(remainingHtml.match(new RegExp(dictionary.usageWeeklyLimit, "g")) ?? [])
				.length,
			2,
			"only the explicitly weekly shared row and its accessible label are weekly",
		);
	}
});

void test("summary renders the three provider groups with accessible indicators for both used and remaining modes", async (context) => {
	context.mock.method(globalThis, "fetch", async (input: RequestInfo | URL) =>
		Response.json(
			requestUrl(input).endsWith(":retrieveUserQuotaSummary")
				? antigravityQuotaSummary()
				: {},
		),
	);
	const { windows } = await fetchAntigravityUsage(
		{
			accessToken: "access",
			refreshToken: "refresh",
			expiresAt: Date.now() + 3_600_000,
			projectId: "project",
		},
		{},
		context.signal,
	);
	assert.ok(windows);
	for (const dictionary of [en, zh, ja]) {
		const t = (key: keyof typeof en, params?: Record<string, unknown>) =>
			interpolate(dictionary[key], params);
		const usedHtml = renderToStaticMarkup(
			createElement(AntigravityQuotaSummary, { windows, t, mode: "used" }),
		);
		for (const title of [
			dictionary.usageGeminiModels,
			dictionary.usageClaudeGptModels,
			dictionary.usageArgon,
		]) {
			assert.ok(usedHtml.includes(title));
		}
		assert.equal((usedHtml.match(/aria-valuenow="1"/g) ?? []).length, 2);
		assert.equal((usedHtml.match(/aria-valuenow="0"/g) ?? []).length, 2);
		assert.equal((usedHtml.match(/aria-valuenow="33"/g) ?? []).length, 1);

		const remainingHtml = renderToStaticMarkup(
			createElement(AntigravityQuotaSummary, { windows, t, mode: "remaining" }),
		);
		assert.equal((remainingHtml.match(/role="progressbar"/g) ?? []).length, 5);
		assert.equal((remainingHtml.match(/aria-valuenow="99"/g) ?? []).length, 2);
		assert.equal((remainingHtml.match(/aria-valuenow="100"/g) ?? []).length, 2);
		assert.equal((remainingHtml.match(/aria-valuenow="67"/g) ?? []).length, 1);
		assert.ok(
			!remainingHtml.includes("chat_") && !remainingHtml.includes("tab_"),
		);
	}
});
