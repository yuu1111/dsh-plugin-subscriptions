import assert from "node:assert/strict";
import { afterEach, test } from "node:test";
import { antigravityQuotaApplies } from "../../../src/core/antigravity-model-id.js";
import { fetchAntigravityUsage } from "../../../src/providers/antigravity/usage.js";
import { antigravityQuotaSummary } from "../../fixtures/antigravity-quota-summary.js";
import { requestUrl } from "../../support/request-info.js";

const originalFetch = globalThis.fetch;
afterEach(() => {
	globalThis.fetch = originalFetch;
});

async function summaryWindows(summary: unknown) {
	globalThis.fetch = async (input) => {
		switch (requestUrl(input).split(":").at(-1)) {
			case "retrieveUserQuotaSummary":
				return Response.json(summary);
			case "fetchAvailableModels":
				return Response.json({ models: {} });
			case "loadCodeAssist":
				return Response.json({});
			default:
				throw new Error(`Unexpected request: ${requestUrl(input)}`);
		}
	};
	const { windows } = await fetchAntigravityUsage(
		{
			accessToken: "access",
			refreshToken: "refresh",
			expiresAt: Date.now() + 3_600_000,
			projectId: "project",
		},
		{},
		new AbortController().signal,
	);
	assert.ok(windows);
	return windows;
}

void test("provider summary yields exactly the shared weekly/5h groups and Argon weekly limit", async () => {
	const windows = await summaryWindows(antigravityQuotaSummary());
	assert.deepEqual(
		windows.map((window) => [
			window.scope,
			window.kind,
			Math.round(window.usedPercent),
		]),
		[
			["Gemini Models", "weekly", 1],
			["Gemini Models", "session", 1],
			["Claude and GPT models", "weekly", 0],
			["Claude and GPT models", "session", 0],
			["Gemini 4 Argon", "weekly", 33],
		],
	);
	assert.ok(windows.every((window) => Number.isFinite(window.resetsAt)));
});

void test("summary tolerates snake case and percent strings but never invents a window or fraction", async () => {
	const windows = await summaryWindows({
		groups: [
			{
				display_name: "Gemini Models",
				buckets: [
					{
						display_name: "5-hour limit",
						remaining_fraction: "99%",
						reset_time: "invalid",
					},
					{ window: "WEEKLY", remainingFraction: "0.5" },
					{ window: "WEEKLY", remainingFraction: "garbage" },
					{ window: "WEEKLY", remainingFraction: "" },
					{ window: "WEEKLY", remainingFraction: "50garbage" },
					{ window: "WEEKLY", remainingFraction: 2 },
					{ window: "WEEKLY", remainingFraction: -0.1 },
					{ window: "UNKNOWN", remainingFraction: 1 },
					null,
				],
			},
		],
	});
	assert.deepEqual(
		windows.map((window) => [window.kind, Math.round(window.usedPercent)]),
		[
			["session", 1],
			["weekly", 50],
		],
	);
	const [firstWindow] = windows;
	assert.ok(firstWindow);
	assert.equal(firstWindow.resetsAt, undefined);
	for (const malformed of [
		null,
		[],
		{},
		{ groups: {} },
		{ groups: [null, {}, { displayName: "Unknown", buckets: [] }] },
	]) {
		assert.deepEqual(await summaryWindows(malformed), []);
	}
});

void test("native Gemini shared quotas include Argon and Claude/GPT stays separate", () => {
	assert.equal(
		antigravityQuotaApplies("Gemini Models", "gemini-3.8-flash"),
		true,
	);
	assert.equal(
		antigravityQuotaApplies("Gemini Models", "gemini-4-argon"),
		true,
	);
	assert.equal(
		antigravityQuotaApplies("Gemini Models", "gemini-4-argon-high"),
		true,
	);
	assert.equal(
		antigravityQuotaApplies("Gemini 4 Argon", "gemini-3.8-flash"),
		false,
	);
	assert.equal(
		antigravityQuotaApplies("Gemini 4 Argon", "gemini-4-argon-high"),
		true,
	);
	for (const model of [
		"claude-opus-5-5",
		"claude-sonnet-5-5-low",
		"gpt-oss-120b",
	]) {
		assert.equal(antigravityQuotaApplies("Claude and GPT models", model), true);
		assert.equal(antigravityQuotaApplies("Gemini Models", model), false);
	}
});
