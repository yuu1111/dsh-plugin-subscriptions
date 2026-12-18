import assert from "node:assert/strict";
import { test } from "node:test";
import { en } from "../../src/client/i18n/en.js";
import { zh } from "../../src/client/i18n/zh.js";
import { sortedSubscriptionProviders } from "../../src/client/lib/section/providers.js";
import type { ProviderStatus } from "../../src/client/types.js";

const connected = (displayName?: string): ProviderStatus => ({
	busy: false,
	accounts: [{ key: "account", isDefault: true }],
	...(displayName === undefined ? {} : { displayName }),
});
const disconnected = (displayName?: string): ProviderStatus => ({
	busy: false,
	accounts: [],
	...(displayName === undefined ? {} : { displayName }),
});
const ids = (statuses: Parameters<typeof sortedSubscriptionProviders>[0]) =>
	sortedSubscriptionProviders(statuses).map((provider) => provider.id);

void test("tabs are alphabetic when no account is connected", () => {
	assert.deepEqual(ids({}), [
		"claude",
		"codex",
		"copilot",
		"glm",
		"grok",
		"kimi",
		"qwen",
	]);
});

void test("connected tabs precede disconnected tabs and sort by displayed name", () => {
	assert.deepEqual(
		ids({
			grok: connected(),
			copilot: connected("Alpha"),
			claude: disconnected("Zulu"),
			codex: disconnected(),
		}),
		["copilot", "grok", "codex", "glm", "kimi", "qwen", "claude"],
	);
});

void test("busy without an account remains disconnected; an empty alias uses the brand name", () => {
	assert.deepEqual(
		ids({
			grok: { ...disconnected(""), busy: true },
			kimi: connected(),
		}),
		["kimi", "claude", "codex", "copilot", "glm", "grok", "qwen"],
	);
});

void test("tab list has localized accessible labels", () => {
	assert.ok(en.providerTabs);
	assert.ok(zh.providerTabs);
});

void test("legacy Antigravity status does not create a settings tab", () => {
	assert.deepEqual(
		ids({
			antigravity: { ...connected(), enabled: false },
			grok: connected(),
			codex: disconnected(),
		}),
		["grok", "claude", "codex", "copilot", "glm", "kimi", "qwen"],
	);
});
